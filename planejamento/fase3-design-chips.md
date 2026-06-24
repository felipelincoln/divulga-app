I now have a complete and precise picture. The critical finding for the transactional seam: `reservarProximo` opens and commits its own `withConta` transaction internally — it does **not** accept a callback. This is the key design constraint I must resolve. Here is the design.

---

# Módulo CHIPS — design (ancorado nos substratos prontos)

## 0. Onde o módulo se encaixa

`packages/chips` (novo). Domínio que **consome** `@divulga/queue`, **usa** `@divulga/transport`, e escreve as tabelas de chip via `@divulga/db`. Um processo roda **N ChipRunners** (um por chip ativo). Cada ChipRunner é dono de: 1 `Transport` (1 socket), 1 conjunto de raias (grupos atribuídos), 1 loop de consumo, 1 máquina de sessão. Workers de fundo singleton por conta: **Reaper**, **Atribuidor**, **TickGating** (este último já existe na fila — o chips só o agenda).

Identidade de owner para a fila: `owner: ChipId = chip.id`. O **mesmo** `chip_id` é o `leaseGuard` do socket (factory já recebe `leaseGuard: () => Promise<boolean>`) e o `owner` do `reservarProximo`. Single-owner do socket e exclusividade-de-raia compartilham o mesmo lease físico (`lease_raia`).

---

## 1. LOOP DE CONSUMO do chip

Um loop **assíncrono, dirigido por relógio** (nunca busy-wait). Pseudo-assinatura:

```ts
class ChipRunner {
  constructor(deps: {
    chip: ChipSnapshot;            // id, conta_id, limite, jitter, janela, rampa
    fila: Fila;                    // @divulga/queue
    transport: TransporteEtiquetado;
    db: PrismaClient;
    despachoStore: DespachoStore;  // ver §2 (mesma TX da reserva)
    cadencia: Cadencia;            // ver §6
    raias: () => GrupoId[];        // membership × atribuição AGORA (lido do atribuidor)
    now: () => Date;
  }) {}

  async run(sinal: AbortSignal): Promise<void>;
}
```

Caminho feliz de uma iteração (`tickConsumo`):

1. **Gate de sessão**: se `estadoSessao !== "aberto"` → dorme até `onOpen` (ver §8). Sem socket aberto não há envio.
2. **Gate de cadência**: `espera = cadencia.proximoEnvioPermitidoEm(chip_id) - now()`. Se `> 0` → `await sleep(espera, sinal)` e re-loop. (não puxa antes da hora; segura a raia o mínimo).
3. **Gate de saldo**: se saldo do dia == 0 → o chip está **lotado**; solta todas as raias por overflow (`liberarLeaseRaia` em cada, ver §6/§7) e dorme até o reset diário (fuso da conta). Não fica puxando para falhar no débito.
4. **Reservar+Despachar (SEAM, §2)**: `reservaEDespacha(raias())` — uma transação que sai com `{reserva, registroDespacho}` já commitada, OU `null` (nada elegível / saldo zerou na corrida).
5. Se `null` → curto backoff (ex. 200–500ms jitter) e re-loop (raia vazia ou disputada por SKIP LOCKED).
6. **send_chamado + envio (§3, §4)**: marca `send_chamado=true` (commit curto), chama `transport.send`, trata ack/erro.
7. **ack/nack** à fila conforme desfecho.
8. **Agenda próximo**: `cadencia.registrarEnvio(chip_id, now())` define `proximo_envio_permitido_em = now + piso + jitter`. Re-loop.

**Heartbeat do lease de raia**: o `reservarProximo` adquire/renova o lease das raias detidas a cada pull (`adquirir_lease: true`). Mas o piso de cadência pode deixar o chip **sem puxar** por minutos — o lease de raia expiraria e outro chip roubaria a raia no meio. Por isso um **heartbeat separado** roda em paralelo ao loop:

```ts
// a cada lease_raia_ttl_ms/3, para cada raia detida:
fila.renovarLeaseRaia(conta_id, grupo_id, chip_id, epoch, lease_raia_ttl_ms)
```

O `epoch` vem do `adquirirLeaseRaia`/da última renovação; se `renovarLeaseRaia` devolve `false` (perdi o lease — failover já ocorreu), o runner **larga essa raia** (não a serve mais até readquirir). Isso implementa "1 chip por grupo" em runtime apoiado na garantia de interface da fila. TTL sugerido do lease de raia ≥ 3–4× o piso de cadência, para o piso não derrubar a posse.

---

## 2. O SEAM TRANSACIONAL CRÍTICO

**Problema concreto descoberto no código**: `FilaImpl.reservarProximo` abre **seu próprio** `withConta(...)` e **commita** ao retornar a `Reserva`. O despacho (INSERT `despacho` + UPDATE `saldo_diario` + UPDATE `pedido.sub_estado`) precisa commitar **na MESMA transação** que segura o pedido `FOR UPDATE` e o marca `em_lease` — senão abre-se a janela: reserva commitada, crash antes do despacho, lease expira, outro número puxa o mesmo pedido **não-despachado** e ele conta/sai duas vezes (bug-door #1).

A interface atual **não compõe**. Resolução (decisão de design): **estender `reservarProximo` com um hook transacional `aoReservar`** rodado **dentro** da TX, depois do UPDATE `em_lease`, **antes** do commit. Assinatura nova (aditiva, retrocompatível — campo opcional):

```ts
// types.ts (@divulga/queue) — adição:
export interface ReservaReq {
  // ...campos atuais...
  /**
   * Callback rodado DENTRO da TX de reserva, após marcar em_lease e ANTES do
   * commit. Recebe o tx Prisma e a reserva. O que ele gravar commita ATOMICAMENTE
   * com a reserva. Lançar aborta a TX inteira (reserva NÃO acontece). Devolver
   * `{ abortar: true }` faz rollback sem erro (ex.: saldo zerou) → o pull não
   * reserva e a raia segue intacta.
   */
  aoReservar?: (
    tx: Prisma.TransactionClient,
    reserva: Reserva,
  ) => Promise<{ abortar?: boolean } | void>;
}
```

Na `FilaImpl.reservarProximo`, logo após o `UPDATE pedido SET sub_estado='em_lease'` e antes de `return rowToReserva(...)`:

```ts
if (req.aoReservar) {
  const r = await req.aoReservar(tx, rowToReserva(row, leaseId, leaseExpira));
  if (r?.abortar) throw new RollbackSemErro();   // sentinela: rollback limpo → null
}
```

(o `throw` de sentinela é capturado fora e vira `null`; outros throws propagam e abortam.)

O **chips** fornece esse callback — é o **passo de despacho**, idempotente e atômico:

```ts
// packages/chips — DespachoStore.despacharNaTx
async function despacharNaTx(
  tx: Prisma.TransactionClient,
  reserva: Reserva,
  chip_id: ChipId,
  dia: Date,            // dia no fuso da conta
  now: Date,
): Promise<{ abortar?: boolean }> {
  const messageId = derivarMessageId(reserva.id_pedido);   // §3

  // (a) DÉBITO atômico do saldo — falha (0 linhas) se sem saldo. UPDATE
  //     condicional consumido < limite_efetivo. NUNCA estoura.
  const deb = await tx.$executeRaw`
    UPDATE saldo_diario
    SET consumido = consumido + 1, atualizado_em = ${now}
    WHERE chip_id = ${chip_id} AND dia = ${dia}
      AND consumido < limite_efetivo
  `;
  if (deb === 0) return { abortar: true };   // lotou na corrida → rollback limpo

  // (b) REGISTRO de despacho — idempotente pelo id_pedido (ON CONFLICT DO NOTHING).
  //     send_chamado começa false; ack_recebido false.
  await tx.$executeRaw`
    INSERT INTO despacho
      (id_pedido, conta_id, chip_id, message_id, batch_id, send_chamado, ack_recebido, despachado_em, criado_em, atualizado_em)
    VALUES (${reserva.id_pedido}, ${reserva.pedido.conta_id}, ${chip_id},
            ${messageId}, ${reserva.pedido.batch_id}, false, false, ${now}, ${now}, ${now})
    ON CONFLICT (id_pedido) DO NOTHING
  `;
  // não retorna abortar: se já existia (retentativa do MESMO número), o débito
  // acima também não deveria repetir — ver NB idempotência abaixo.
}
```

**NB idempotência do débito sob retentativa preso-ao-número**: um pedido já despachado que reaparece (lease de pedido expirou pós-crash, mesmo número retenta) **não pode debitar de novo**. Duas defesas, ambas necessárias:
- O **reaper NÃO reapresenta pedidos despachados a outro número** (§5): só o próprio número retenta, e ele detecta o despacho já gravado (lê `despacho` por `id_pedido`) **antes** de chamar `reserva` → pula o caminho de débito, vai direto ao `send_chamado`/`send` com o `messageId` gravado.
- Como a retentativa do mesmo número não passa por `despacharNaTx`, o `UPDATE saldo` só roda no **primeiro** despacho. O `ON CONFLICT DO NOTHING` do INSERT é a rede de segurança; o débito-uma-vez é garantido por **não reentrar no caminho de despacho** para pedido já registrado.

Por fim, dentro da mesma TX o `reservarProximo` já marcou `pedido.sub_estado='em_lease'` (com `lease_id` no `terminal_motivo` — anti-ABA) e `disponivel_em = leaseExpira`. Logo o trio **{débito, registro de despacho, sub_estado do pedido} commita junto com a reserva**. Ordem dentro da TX: `FOR UPDATE SKIP LOCKED` (pega 1) → `UPDATE em_lease` → `aoReservar` (débito + insert despacho) → commit. Tudo antes do `send`.

---

## 3. `messageId = f(id_pedido)` determinístico

`id_pedido` é uma string opaca (o producer é dono da gênese). O `messageId` do Baileys é o `key.id` da `WAMessageKey` — historicamente uppercase hex/base64-ish, comprimento ~16–32 chars. Função:

```ts
// SUPOSIÇÃO até validar no e2e (formato aceito pelo Baileys sendMessage{messageId}).
export function derivarMessageId(idPedido: IdPedido): MessageId {
  // SHA-256(id_pedido) → primeiros 16 bytes → HEX UPPERCASE (32 chars).
  // Determinístico, estável entre reenvios do MESMO pedido → WhatsApp deduplica.
  const h = createHash("sha256").update(`divulga:msgid:${idPedido}`).digest("hex");
  return h.slice(0, 32).toUpperCase() as MessageId;
}
```

- **Por que hash e não o `id_pedido` cru**: o `id_pedido` pode exceder/violar o charset que o Baileys aceita em `key.id`; o hash dá comprimento/charset fixos e seguros.
- **Prefixo namespacing** (`divulga:msgid:`) evita colisão acidental com outros usos de hash do `id_pedido`.
- **MARCAR COMO SUPOSIÇÃO**: o comprimento/charset exato que o Baileys aceita em `sendMessage(jid, content, { messageId })` e que sobrevive ao dedup do servidor **não está validado**. Validar no e2e (enviar duas vezes o mesmo `messageId` e confirmar 1 mensagem no grupo). Se o Baileys exigir formato específico (ex. `3EB0...` style), ajustar o encoder mantendo o determinismo.

---

## 4. `send_chamado` — a barreira pré/pós-envio

Sequência do caminho de envio **depois** da reserva+despacho commitada:

1. **Marca `send_chamado`** (commit curto, isolado):
   ```ts
   await withConta(conta_id, (tx) => tx.$executeRaw`
     UPDATE despacho SET send_chamado = true, atualizado_em = ${now}
     WHERE id_pedido = ${id_pedido}
   `);
   ```
   Este commit é a **barreira**. Só depois dele o transporte é tocado.
2. `try { ack = await transport.send(jid, post, messageId) }`.
3. Desfechos:
   - **SendAck** → `UPDATE despacho SET ack_recebido=true` + `fila.ack(conta_id, {tipo:"ack", id_pedido, terminal:"entregue"})`. Terminal **entregue**.
   - **SendErroResultado `NotConnected`** → socket caiu entre o gate e o send. **Não é nack** e **não é falha definitiva**. Larga: deixa o lease de pedido expirar (ou solta a raia) → o **reaper** decide pelo `send_chamado`. Aqui `send_chamado=true` mas o transporte recusou **síncrono sem tocar o wire** — caso especial: como o send comprovadamente **não** saiu (erro síncrono pré-wire), é seguro tratar como **pré-envio**. Decisão: ao receber `NotConnected` **síncrono**, reverter `send_chamado=false` no mesmo número se ainda vivo, OU deixar para o reaper. Conservador e simples: **reverter `send_chamado=false`** (o wire não foi tocado) e re-loop; se o número morrer agora, o reaper vê `despachado` sem `send_chamado` → reabre failover. (Isto preserva o invariante "send_chamado ⇒ wire possivelmente tocado".)
   - **`NotParticipant`** → membership apodreceu. **Não invalida na 1ª** (§7): incrementa `chip_grupo.falhas_membership`; se confirmado (N falhas ou revalidação), perde o grupo. Para **este pedido**: nack terminal? Não — o pedido pode sair por outro chip que participa. Mas ele já está **despachado preso a este número**. Decisão coerente com o doc: como o despacho é preso e este número **não consegue** entregar, é **falha definitiva deste número para este pedido** → `nack` terminal `nao_entregue` motivo "nao_participante". (O `messageId` fica registrado; não houve envio.) Alternativa mais branda (estorno + failover) exigiria limpar o despacho como o reaper faz no pré-envio; como `send` foi chamado e recusado, fica no terreno conservador do nack.
   - **`SendFailed`** / exceção → falha de envio. `send_chamado=true` e o wire **pode** ter sido tocado. **Não reenviar por outro número.** Deixar para o reaper/retentativa do mesmo número: re-loop; se persistir além de um teto de tentativas do mesmo número, `nack` terminal com motivo.

**Crash real entre passo 1 e passo 2/3** (número morre): o registro tem `send_chamado=true`, sem ack. → reaper fecha **despacho_incerto → entregue** (§5). Nunca reenviado por outro número (sem duplicata). Crash **antes** do passo 1 (despachado, send_chamado=false): reaper **reabre para failover** (§5).

---

## 5. REAPER

Worker singleton por conta, roda a cada poucos segundos. Reusa os primitivos da fila + lê `lease_raia`/`despacho`. Passos:

```ts
async function reaperTick(conta_id: ContaId) {
  // A. LEASES DE RAIA órfãos → libera a raia (a fila já marca expira_em<now adquirível).
  const raiasLivres = await fila.reapStaleLeases(conta_id);
  // emite invalidação p/ o atribuidor: essas raias podem trocar de dono (fallback assume).

  // B. PEDIDOS com lease de pedido expirado (consumidor caiu sem ack/nack).
  //    Aqui ramifica por DESPACHO. NÃO chamar fila.reapStalePedidos cegamente,
  //    porque ele reapresenta TUDO (volta elegivel) — e pedido DESPACHADO não pode
  //    voltar p/ failover de outro número. Reimplementa a ramificação:

  await withConta(conta_id, async (tx) => {
    const expirados = await tx.$queryRaw<{id_pedido, grupo_id}[]>`
      SELECT id_pedido, grupo_id FROM pedido
      WHERE conta_id = ${conta_id} AND estado='pendente' AND sub_estado='em_lease'
        AND disponivel_em IS NOT NULL AND disponivel_em < ${now}
      FOR UPDATE SKIP LOCKED
    `;
    for (const p of expirados) {
      const d = await tx.despacho.findUnique({ where: { idPedido: p.id_pedido }});

      if (!d) {
        // NÃO-DESPACHADO: o número caiu antes de despachar → livre p/ failover.
        // Volta elegivel (igual fila.reapStalePedidos faz). Reserva de cooldown
        // a montante fica de pé; nada órfão.
        await tx.$executeRaw`UPDATE pedido SET sub_estado='elegivel',
          disponivel_em=NULL, terminal_motivo=NULL WHERE id_pedido=${p.id_pedido}`;

      } else if (!d.sendChamado) {
        // DESPACHADO, PRÉ-ENVIO: send NÃO foi chamado → o wire não foi tocado.
        // ESTORNA o débito, LIMPA o despacho, REABRE p/ failover. Reserva de pé.
        await tx.$executeRaw`UPDATE saldo_diario SET consumido = consumido - 1
          WHERE chip_id=${d.chipId} AND dia=${diaDoFuso(conta_id, now)} AND consumido > 0`;
        await tx.despacho.delete({ where: { idPedido: p.id_pedido }});
        await tx.$executeRaw`UPDATE pedido SET sub_estado='elegivel',
          disponivel_em=NULL, terminal_motivo=NULL WHERE id_pedido=${p.id_pedido}`;

      } else {
        // DESPACHADO, PÓS-ENVIO (send_chamado, sem ack): despacho_incerto.
        // Provavelmente entregue → fecha ENTREGUE no lugar do número morto.
        // NUNCA reabre p/ outro número (evita duplicata). Notifica o usuário.
        await tx.$executeRaw`UPDATE pedido SET estado='entregue', sub_estado=NULL,
          terminal_motivo='despacho_incerto', disponivel_em=NULL WHERE id_pedido=${p.id_pedido}`;
        await tx.pedidoTombstone.create({ data: { idPedido: p.id_pedido, contaId: conta_id,
          estadoFinal: 'entregue', terminalizadoEm: now }});
        // enfileira FeedbackTerminal{causa:'despacho_incerto', estado:'entregue'} ao producer
        // + Notificacao{tipo:'despacho_incerto'}.
      }
    }
  });
}
```

**Importante sobre o número que volta**: se o número que despachou um pedido `despachado`(pré ou pós) **volta** antes do reaper agir, ele mesmo retenta (lê seu `despacho`, reusa `messageId`). O reaper só age quando o número está **morto** (lease de raia + lease de pedido expirados). Para o caso pós-envio, o reaper fecha conservador como entregue — se o número voltar **depois** disso, o pedido já é terminal+tombstone, sua retentativa falha o CAS naturalmente (no-op). Sem duplicata, sem double-count (o débito ficou de pé só no pós-envio; no pré-envio foi estornado).

A função `fila.reapStalePedidos` existente **continua válida só para o caso sem despacho** — mas como ela não distingue, o reaper do chips usa a query ramificada acima e **não** chama `reapStalePedidos` diretamente. (Anotar: ou estender a fila com `reapStalePedidos` que aceite um predicado "só não-despachados"; mas o JOIN com `despacho` é estado do domínio chips, então a ramificação mora no chips.)

---

## 6. CADÊNCIA (piso + jitter, sem busy-wait)

Estado por chip em memória do runner (espelhado/derivável do `saldo_diario.limite_efetivo` + `chip` config):

```ts
piso_ms(chip) = ceil( janela_ativa_horas * 3600 / limite_efetivo_do_dia ) * 1000
```

- `janela_ativa_horas` = da conta (`Conta.janelaAtivaChips {hora_ini, hora_fim}`; ausência → 24h).
- `limite_efetivo_do_dia` = `saldo_diario.limite_efetivo` (NÃO o saldo restante — saldo parcial não comprime o espaçamento, conforme doc). Durante o warmup é o limite reduzido da rampa (§8).
- Recomputa quando o limite muda: **passo da rampa** e **reset diário**.

```ts
class Cadencia {
  registrarEnvio(chip_id, now) {
    const jitter = randInt(chip.jitterMinMs, chip.jitterMaxMs);
    this.proximo[chip_id] = now.getTime() + this.piso_ms(chip_id) + jitter;
  }
  proximoEnvioPermitidoEm(chip_id): number { return this.proximo[chip_id] ?? 0; }
}
```

O loop **respeita esperando**: passo 2 do §1 faz `await sleep(proximo - now)`. Nunca busy-wait. O jitter (`chip.jitterMinMs/MaxMs`) é somado **em volta** do piso (anti-fingerprint), não substitui o piso. Crash-safety: `proximo_envio_permitido_em` é estado de runtime; após restart o chip simplesmente recomeça respeitando o piso a partir do próximo envio (no pior caso, envia um pouco mais cedo após restart — aceitável, o piso ainda diluí o volume do dia).

---

## 7. ATRIBUIÇÃO grupo → chip (guloso least-loaded, incremental, estável)

Worker singleton por conta (`Atribuidor`), **dirigido por evento de invalidação** com debounce — recalcula **só em mudança durável** (chip entra/sai/bane, membership muda, volume desloca). Grava em `atribuicao_grupo {chip_preferido_id, chip_fallback_id, recalculado_em}` e espelha `grupo.chip_preferido_id`.

Algoritmo (≈50 linhas, sem solver):

```
1. Elegibilidade: para cada grupo G, candidatos = chips com
   chip_grupo(participa=true, pode_enviar=true) AND chip.estado=ativo AND
   estadoSessao operável. (a regra fixa: só envia a grupo que participa.)
2. FORÇADOS primeiro: G com 1 único candidato → vai obrigatoriamente p/ ele.
3. RESTO least-loaded: ordena os G restantes; cada G → candidato com menor
   carga ACUMULADA, dentro do limite. carga = grupo.volume_medio_dia (volume,
   não contagem). Empate → mantém a atribuição ATUAL do G (estabilidade).
4. INCREMENTAL/ESTÁVEL: parte da atribuição vigente; só remaneja o necessário
   (espelha cooperative-sticky/KIP-925). Mantém o máximo das atuais.
5. FALLBACK: 2º melhor candidato elegível de cada G (preferência de runtime —
   HRW/rendezvous serve só p/ ordenar preferido→fallback). NÃO recalcula em
   queda momentânea: o fallback assume via LEASE quando o preferido solta.
```

**Atribuição é preferência, não trava**: define quem **tenta puxar primeiro** (`raias()` do ChipRunner = grupos onde ele é preferido **e** detém/pode-adquirir o lease). A exclusividade dura é o `lease_raia`. A **invalidação nunca encurta lease ativo** — o novo preferido só puxa depois que o lease vigente expira/é cedido. `reapStaleLeases` + heartbeat fazem o handoff sem dois chips na mesma raia.

**Membership apodrece (§4 `NotParticipant`)**: não invalida na 1ª falha — `chip_grupo.falhas_membership++`; confirma via re-`groupMetadata` no próximo `open` (`onGroups`) ou N falhas → então marca `participa=false`, emite invalidação, refaz failover/recálculo. Evita oscilação por falso-negativo transitório.

**Overflow (saldo zerado, vivo)**: não é mudança de atribuição — o chip lotado **solta o lease** das raias; o próximo chip elegível assume o excedente **sequencialmente** (ainda 1 por vez). No reset diário ele readquire e re-puxa as raias largadas.

---

## 8. MÁQUINA DE SESSÃO do chip

Estados = `EstadoSessao` do contrato/enum Postgres: `desconectado · qr_pendente · aberto · deslogado · estacionado`. Wiring dos hooks do `Transport` (que a factory já entrega com `leaseGuard` + `echoGuard`):

```
            connect()
desconectado ───────► (socket subindo)
   │                      │ onQr
   │                      ▼
   │                  qr_pendente ──(usuário escaneia)──► onOpen(phone) ──► ABERTO
   │                                                          │  + onGroups → discovery
   │  onLoggedOut (terminal 401/403/device_removed)           │  → curadoria chip_grupo
   ▼                                                          │
deslogado ◄───────────────────────────────────────────────────┘
   (descarta cred cifrada, pede QR novo, notifica)

ABERTO ──close transitorio/restart/replaced──► reconecta (backoff)──► ABERTO
ABERTO ──teto de reconexões estourado──► ESTACIONADO (alerta; sai do pool)
```

Wiring concreto:

- `transport.onQr(e => setEstado('qr_pendente'); publicarQrAoFront(e.qr))`.
- `transport.onOpen(e => { chip.telefone = e.telefone; setEstado('aberto'); acordarLoopConsumo(); })`.
- `transport.onGroups(gs => reconciliarMembership(gs))` → upsert `grupo` + `chip_grupo.participa` (snapshot do discovery); dispara invalidação de cobertura ao Atribuidor.
- `transport.onLoggedOut(e => { setEstado('deslogado'); descartarCredEEmitir(e); reaper trata presos; notifica tipo 'chip_deslogado'; })`. O transporte já serializa "deixa de aceitar saveAuth → fecha socket → descarta cred" (não regravar cred morta).
- `onInbound`/`onReceipts` **não** são do chips — vão a ingestão/métricas (o chips só os repassa/ignora; o transporte não sabe quem consome).

**Auth load/save via crypto**: o `AuthStore` passado à factory delega a `@divulga/crypto` (`loadAuth` decifra `chip_auth.{blob_cifrado,key_id,iv,tag}` AES-256-GCM → `{creds,keys}`; `saveAuth` cifra e grava). Cripto/PG ficam **fora** do transporte.

**Reconexão com teto** (classes de `ClasseDesconexao`, já no enum):
- `terminal` → `deslogado`, **não reconecta** (descarta cred, pede QR).
- `replaced` (440) → reconecta **≤1×**; loop → alarme (bug de orquestração, resolve no lease).
- `restart` (515) → reconecta já.
- `transitorio` (408/428/503/500) → backoff exponencial (teto 60s) + jitter; reset do backoff **só após STABLE_MS≈30s** de socket aberto.
- **Teto de reconexões consecutivas estourado** → `estacionado` (sai do pool, notifica tipo `chip_estacionado`).

**Lease ↔ socket (single-owner)**: o `leaseGuard` da factory é `() => fila.renovarLeaseRaia(...)` agregado / "ainda detenho ≥1 lease?" — na prática, "este runner ainda é o dono vivo deste chip". Perdeu o lease → `transport.destroy()` **imediato** (janela lease-expirado/socket-vivo ~0, evita split-brain 440). O mesmo lease dá exclusividade de raia (§1).

---

## Resumo das assinaturas-chave a criar

| Assinatura | Pacote | Papel |
|---|---|---|
| `ReservaReq.aoReservar?(tx, reserva) => Promise<{abortar?}|void>` | `@divulga/queue` (**aditivo**) | abre o seam transacional §2 |
| `despacharNaTx(tx, reserva, chip_id, dia, now)` | `@divulga/chips` | débito atômico + INSERT despacho ON CONFLICT §2 |
| `derivarMessageId(idPedido): MessageId` (SHA-256→16B hex upper) | `@divulga/chips` | §3, **SUPOSIÇÃO até e2e** |
| `ChipRunner.run(sinal)` + `tickConsumo` | `@divulga/chips` | §1 loop |
| `Cadencia.piso_ms / registrarEnvio / proximoEnvioPermitidoEm` | `@divulga/chips` | §6 |
| `reaperTick(conta_id)` (ramifica por `despacho.send_chamado`) | `@divulga/chips` | §5 |
| `Atribuidor.recalcular(conta_id)` guloso least-loaded incremental | `@divulga/chips` | §7 |
| `SessaoChip` (wiring dos hooks `Transport` + `EstadoSessao`) | `@divulga/chips` | §8 |

## Ordem canônica (caminho feliz)
gate sessão → gate cadência → gate saldo → **[TX: FOR UPDATE SKIP LOCKED → em_lease → débito+INSERT despacho → commit]** → `send_chamado=true` (commit) → `transport.send` → `ack_recebido=true` + `fila.ack` → `registrarEnvio` (piso+jitter).

## Ordem nos caminhos de falha
- saldo zerou na corrida → `aoReservar` devolve `{abortar:true}` → rollback limpo → loop (lota → solta raias).
- crash **antes** de `send_chamado` → reaper: despacho sem send_chamado → **estorna débito + apaga despacho + reabre failover** (reserva de pé).
- crash **depois** de `send_chamado` sem ack → reaper: **despacho_incerto → entregue conservador + notifica**, nunca outro número reenvia.
- número volta antes do reaper → **ele mesmo** retenta com o mesmo `messageId` (WhatsApp deduplica).
- `NotConnected` síncrono → wire não tocado → reverte `send_chamado=false`, re-loop.
- `NotParticipant` → `falhas_membership++`; nack terminal deste pedido; perde grupo só após confirmação (não na 1ª).
- perda de lease → `transport.destroy()` imediato (anti split-brain).

## A única mudança de substrato exigida
`@divulga/queue` precisa do campo opcional **`aoReservar`** em `ReservaReq` e do hook correspondente dentro de `FilaImpl.reservarProximo` (após `em_lease`, antes do commit, com sentinela de rollback-limpo). É a chave que faz reserva + despacho commitarem na **mesma** transação Postgres — fecha o bug-door #1. Todo o resto do despacho (débito/INSERT/`send_chamado`/reaper) vive no módulo chips, pois depende de `despacho`/`saldo_diario` que são estado do domínio chips, não da fila.