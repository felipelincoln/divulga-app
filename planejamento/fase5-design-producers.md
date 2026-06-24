I now have full, precise anchors. Here is the design.

---

# PRODUCERS — design da camada (ancorado nos docs e no código existente)

A camada **producers** é a ponte entre os mecanismos prontos (`@divulga/shopee`, `@divulga/domain`, `@divulga/db`) e o substrato `@divulga/queue`. Ela **só escreve** (resolve, reserva, monta, grava pedido+outbox) — nunca puxa da fila. Pacote sugerido: `@divulga/producers`.

Invariantes herdadas (travadas):
- `id_pedido` **determinístico** ⇒ replay/double-click são no-op naturais (a fila já faz upsert idempotente + tombstone-check em `depositar`).
- Toda escrita de domínio roda sob `withConta(conta_id, tx => …)` (RLS).
- **Reserva de cooldown** é o gate de fan-out da campanha; **disparo rápido** é passagem-livre (sem reserva).
- Reação no grupo de entrada é **monotônica** (⌛ → ✅/⚠️/❌, nunca regride).

---

## 0. Tipos e helpers compartilhados

```ts
// id_pedido determinístico — hash hex estável (SHA-256), branded.
// Campanha:       hash("campanha"  | conta | produtoCanonicoId | grupo | ciclo)
// Disparo rápido: hash("rapido"    | conta | disparo_id         | grupo)
// Forçado:        + forcado_seq como sufixo extra (não coberto nesta tarefa).
function idPedidoCampanha(p: {
  contaId: string; produtoCanonicoId: string; grupoId: string; ciclo: bigint;
}): IdPedido {
  return sha256Hex(["campanha", p.contaId, p.produtoCanonicoId, p.grupoId, String(p.ciclo)].join("\u0000")) as IdPedido;
}

function idPedidoDisparo(p: {
  contaId: string; disparoId: string; grupoId: string;
}): IdPedido {
  return sha256Hex(["rapido", p.contaId, p.disparoId, p.grupoId].join("\u0000")) as IdPedido;
}

// Ciclo/época de cooldown — DONA = campanha. floor(agora_ms / duracao_ms).
// duracao = campanha.cooldownDuracaoOverrideMs ?? conta.cooldownDuracaoMs.
function cicloCooldown(agoraMs: number, duracaoMs: number): bigint {
  return BigInt(Math.floor(agoraMs / duracaoMs));
}
```

Notas de design:
- O separador `\u0000` (NUL, impossível nos ids) evita colisão por concatenação ambígua.
- `ciclo` é `bigint` para casar com a coluna `reserva_cooldown.ciclo_cooldown BigInt`.
- `forcado_seq` entra na PK de `reserva_cooldown` como `""` no caminho normal — então o `id_pedido` normal **não** inclui `forcado_seq`; a ação forçada (fora de escopo aqui) usa um sufixo distinto, garantindo um `id_pedido` distinto.

---

## 1. PIPELINE de 1 link (compartilhado: ingestão ↔ colagem)

Núcleo reutilizado por ambas as fontes (`CampanhaFonte.grupo_entrada` e `.colagem`). Entrada: `(contaId, campanha, linkCru, ctxLinkStatus?)`. Saída: contadores para a reação.

### Assinatura

```ts
interface PipelineDeps {
  shopee: ShopeeClient;          // @divulga/shopee (central + conta?)
  db: PrismaClient;              // @divulga/db
  now?: () => Date;
}

interface ProcessarLinkEntrada {
  contaId: ContaId;
  campanha: CampanhaSnapshot;    // carregada do banco: grupos-alvo, template,
                                 // variáveis, cupom, preview, política, override
  linkCru: string;
  linkStatusId?: string;         // se veio da ingestão (p/ reação) — opcional
}

interface ProcessarLinkResultado {
  desfecho: "resolvido" | "link_invalido" | "erro_transitorio";
  produtoCanonicoId?: string;
  gruposEsperados: number;       // alvos elegíveis (membership/curadoria ok)
  gruposDisparados: number;      // efetivamente viraram pedido+outbox
  gruposEmCooldown: number;      // pulados por reserva já existente no ciclo
  jaProcessado: boolean;         // dedup por produto canônico (no-op)
}

async function processarLink(
  deps: PipelineDeps,
  e: ProcessarLinkEntrada,
): Promise<ProcessarLinkResultado>;
```

### Ordem das operações

**Etapa A — Resolver (rede; cache-first, fora de TX).**
1. `lerResolucao(contaId, linkCru)` (de `@divulga/shopee/repos`). Se HIT recente, usa o desfecho cacheado.
2. Miss/expirado → `deps.shopee.central.resolver(linkCru, contaId)` → `DesfechoResolucao` (3 desfechos):
   - `resolvido` → segue. `getOrCreateProdutoCanonico(produto)` → `produtoCanonicoId` (cross-conta, sem RLS). `gravarResolucao(…, { desfecho:"resolvido", produtoCanonicoId })`.
   - `invalido_definitivo` → `gravarResolucao(…, "invalido_definitivo")`; retorna `{ desfecho:"link_invalido", gruposEsperados:0, gruposDisparados:0 }`. **(reação ❌)**
   - `falha_transitoria` → `gravarResolucao(…, { desfecho:"falha_transitoria", tentativas+1, proximaTentativaEm })`; retorna `{ desfecho:"erro_transitorio" }`. **Não** vira ❌ — o link fica reagendável (⌛ permanece). **(reação fica ⌛)**

**Etapa B — Dedup por PRODUTO CANÔNICO (mesma campanha não re-fan-out).**
3. Chave de dedup = `(campanha_id, produto_canonico_id)`. Implementação: contar `campanha_link_status` já **concluídos** para esse par dentro do ciclo, ou — mais barato e suficiente — usar a própria **reserva de cooldown** como dedup natural (Etapa D): se todas as reservas do ciclo já existem, nenhum grupo dispara e `jaProcessado=true`. Não há tabela extra; a idempotência por produto **emerge** das reservas por `(produto × grupo × ciclo)`. Mesmo produto colado 2× no mesmo ciclo ⇒ 2ª passagem encontra todas as reservas tomadas ⇒ 0 disparos.

**Etapa C — Selecionar grupos-alvo elegíveis.**
4. `grupos = campanha.grupos` filtrados por: `Grupo.estado=ativo`, `membership ∈ {ativo,curado}`, `habilitado=true`, e existência de chip que cubra a raia (`ChipGrupo.podeEnviar` — opcional, ou deixar a fila segurar como `aguardando_cobertura`). `gruposEsperados = grupos.length`. Se `0` → `{ desfecho:"resolvido", gruposEsperados:0 }` ⇒ **(reação ❌)** "sem cobertura".

**Etapa D — Por grupo: RESERVA → MONTA → PEDIDO+OUTBOX (uma TX por grupo).**

Para cada `grupo` em `grupos`, dentro de **uma** `withConta(contaId, tx => …)`:

```ts
const ciclo = cicloCooldown(agora.getTime(), duracaoMs);
const idPedido = idPedidoCampanha({ contaId, produtoCanonicoId, grupoId, ciclo });

// (1) RESERVA ATÔMICA — INSERT ... ON CONFLICT DO NOTHING.
const reservou = await tx.$executeRaw`
  INSERT INTO reserva_cooldown
    (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq,
     id_pedido, estado, criado_em, atualizado_em)
  VALUES (${contaId}, ${produtoCanonicoId}, ${grupoId}, ${ciclo}, '',
          ${idPedido}, 'tentativa', ${agora}, ${agora})
  ON CONFLICT (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq)
  DO NOTHING
`;
if (reservou === 0) { gruposEmCooldown++; return; } // já reservado neste ciclo → PULA

// (2) MONTA — função pura (zero I/O).
const link = campanha.converterAfiliado && deps.shopee.conta
  ? (await getOrCreateLinkAfiliado({ contaId, produtoCanonicoId, campanhaId, grupoId },
       () => deps.shopee.conta!.gerarLinkAfiliado(par, subIds))).shortLink
  : linkGenericoDoPar(par);   // reconstruído do par canônico (NUNCA o originUrl colado)

const { post, templateVersion } = montarPost({
  idPedido, produto, link, template: campanha.template,
  variaveis: campanha.variaveis, cupom: campanha.cupom,
  preview: campanha.preview, modo: campanha.previewModo === "midia" ? "midia" : "card",
});

// (3) PEDIDO + OUTBOX na MESMA TX.
const envelope: Pedido = {
  id_pedido: idPedido, conta_id: contaId, grupo_id: grupoId,
  origem: { tipo: "campanha", campanha_id: campanhaId },
  batch_id: campanhaId, rate_key: grupoId,    // campanha: rate_key = grupo
  post, template_version: templateVersion,
  politica_disparo: campanha.politica,        // {janela,dias_semana,intervalo_seg}
};
await tx.pedido.createMany({ data: [pedidoRow(envelope, agora)], skipDuplicates: true });
await tx.outbox.createMany({
  data: [{ contaId, idPedido, payload: envelope, entregueAFila: false }],
  skipDuplicates: true,
});
gruposDisparados++;
```

Pontos críticos:
- **Reserva e gravação do pedido na MESMA TX** ⇒ nunca existe reserva-fantasma sem pedido nem pedido sem reserva. Se a montagem lançar (`ProdutoInvalidoError`/`TemplateMalFormadoError`), a TX faz rollback **incluindo a reserva** — o grupo continua livre para retry.
- A geração de link de afiliado (`getOrCreateLinkAfiliado`) faz I/O de rede; ela é **idempotente por (conta×produto×campanha×grupo)** e por isso pode rodar antes/dentro sem duplicar. Para manter a TX curta, gere o link **antes** de abrir a TX do grupo (o cache cobre replay) e só insira reserva+pedido+outbox dentro da TX.
- O **pedido não vai à fila aqui** — só à outbox. O RELAY (seção 4) o deposita.

**Saída.** Acumula `gruposEsperados/Disparados/EmCooldown` → entrega à seção 2 para o status/reação.

---

## 2. CAMPANHA_LINK_STATUS + reação (monotônica)

`campanha_link_status` é o log por **link de entrada** (1 mensagem do grupo de entrada). Já tem `gruposEsperados`, `gruposTerminais`, `status: LinkStatus`, `reacaoAplicada: ReacaoAplicada`.

### Ciclo

```ts
// Ao receber o link (ingestão), ANTES do pipeline:
async function abrirLinkStatus(contaId, campanhaId, messageId, key, linkCru): Promise<string>;
// cria linha {status: recebido, reacaoAplicada: ampulheta}; aplica react ⌛.

// Após o pipeline (seção 1) terminar a fase de fan-out:
async function fecharLinkStatusFanout(linkStatusId, r: ProcessarLinkResultado): Promise<void>;
```

### Regra de transição (no fechamento do fan-out)

| Situação | `status` | `reacaoAplicada` | reação |
|---|---|---|---|
| `link_invalido` **ou** `gruposEsperados==0` | `nao_disparou` | `x` | ❌ |
| `gruposDisparados == gruposEsperados` (>0) | `concluido` | `check` | ✅ |
| `0 < gruposDisparados < gruposEsperados` | `parcial` | `warn` | ⚠️ |
| `gruposDisparados == 0` mas havia esperados (todos em cooldown) | `parcial` ou `nao_disparou` | `warn`/`x` | ⚠️/❌ |
| `erro_transitorio` | `recebido` (mantém) | `ampulheta` | ⌛ |

**Monotonicidade — implementação:** todo `UPDATE` da reação só sobe de rank, via CAS no `UPDATE`:

```ts
const RANK = { ampulheta: 0, warn: 1, x: 1, check: 2 }; // final ≥ ⌛
await tx.$executeRaw`
  UPDATE campanha_link_status
  SET status = ${novoStatus}, reacao_aplicada = ${novaReacao}, motivo = ${motivo},
      grupos_esperados = ${esp}, grupos_terminais = ${terminais}, atualizado_em = ${agora}
  WHERE id = ${linkStatusId}
    AND reacao_aplicada = 'ampulheta'   -- só sai de ⌛ uma vez
`;
```

Como ✅/⚠️/❌ são todos terminais e mutuamente exclusivos para um mesmo link, a guarda `reacao_aplicada = 'ampulheta'` garante que o **primeiro** desfecho terminal vence e nunca regride. O `apply react` do WhatsApp é chamado **depois** do commit (best-effort; retryável), espelhando o padrão de `emitTerminais` (pós-commit) já usado na fila.

Observação: o status acima é fixado **no fim do fan-out** (decisão de cobertura: disparou/cooldown/inválido). Os terminais por-pedido (ack/nack da fila) atualizam `gruposTerminais` para telemetria, mas **não** mexem na reação já fixada — coerente com `CampanhaLinkStatus` não ter `grupo_id` (agrega o fan-out, não rastreia cada envio).

---

## 3. DISPARO RÁPIDO (passagem-livre)

Rota 2: mensagem **crua** (web) + grupos ad-hoc. Sem produto, sem montagem, sem cooldown, sem agenda. Mesma fila/chips.

### Assinatura

```ts
interface DisparoRapidoEntrada {
  contaId: ContaId;
  disparoId: DisparoId;          // idempotency-key gerada NO CLIENTE (cobre double-click/replay)
  mensagem: string;              // crua → vira post.texto
  midia?: PostMidia;             // opcional (imagem/vídeo/doc)
  grupos: GrupoId[];             // ad-hoc
}
async function dispararRapido(deps, e: DisparoRapidoEntrada): Promise<{ aceitos: number }>;
```

### Ordem

1. **Validação.** `mensagem` não-vazia (ou `midia` presente); `grupos` não-vazio; grupos pertencem à conta e estão `ativo/habilitado`. Falha → 400, nada gravado.
2. **Idempotência do lote.** `tx.disparo.createMany({ data:[{ disparoId, contaId, mensagem, statusAgregado:"enviando" }], skipDuplicates:true })`. Se já existia (double-click/replay) → segue mesmo assim; os `id_pedido` determinísticos garantem no-op por grupo.
3. **Fan-out (uma TX, sem reserva de cooldown — PASSAGEM-LIVRE):**

```ts
for (const grupoId of grupos) {
  const idPedido = idPedidoDisparo({ contaId, disparoId, grupoId });
  const post: Post = e.midia
    ? { tipo: "midia", texto: e.mensagem, midia: e.midia }
    : { tipo: "card",  texto: e.mensagem };   // raw, sem prévia/montagem
  const envelope: Pedido = {
    id_pedido: idPedido, conta_id: contaId, grupo_id: grupoId,
    origem: { tipo: "disparo_rapido", disparo_id: disparoId },
    batch_id: disparoId,
    rate_key: `rapido:${disparoId}`,   // chave DISJUNTA, intervalo 0
    post,                              // SEM template_version
    // politica_disparo AUSENTE → gatingInicial() nasce 'elegivel' (passagem-livre)
  };
  await tx.disparoGrupo.createMany({ data:[{ disparoId, grupoId }], skipDuplicates:true });
  await tx.pedido.createMany({ data:[pedidoRow(envelope, agora)], skipDuplicates:true });
  await tx.outbox.createMany({ data:[{ contaId, idPedido, payload: envelope, entregueAFila:false }], skipDuplicates:true });
}
```

Pontos:
- **Sem `reserva_cooldown`, sem `politica_disparo`** → a fila (`gatingInicial`, fila.ts:574) faz o pedido **nascer `elegivel`**; a cadência fina vira o piso do chip. Confirmado: `if (!pol) return { sub_estado: "elegivel" }`.
- `rate_key` disjunto (`rapido:<disparoId>`) impede que o disparo rápido seja serializado junto com tráfego de campanha no `tickGating`.
- `id_pedido` determinístico por `(conta×rota×disparo_id×grupo)` ⇒ replay do mesmo `disparoId` é no-op via `skipDuplicates` + tombstone-check no `depositar`.

---

## 4. RELAY outbox → fila (at-least-once, exactly-once efetivo)

Drena `outbox` chamando `Fila.depositar`. A idempotência **vive na fila** (`depositar`: tombstone-check + `createMany skipDuplicates`), então o relay pode ser at-least-once sem duplicar.

### Assinatura

```ts
interface RelayDeps { db: PrismaClient; fila: Fila; now?: () => Date; }
async function drenarOutbox(deps: RelayDeps, contaId: ContaId, lote = 100): Promise<number>;
function iniciarRelay(deps: RelayDeps, opts: { intervaloMs: number; contas: () => Promise<ContaId[]> }): () => void;
```

### Loop (por conta, sob RLS)

```ts
// 1. LÊ um lote de não-entregues (claim com SKIP LOCKED p/ múltiplos workers).
const linhas = await withConta(contaId, (tx) => tx.$queryRaw`
  SELECT id, id_pedido, payload FROM outbox
  WHERE conta_id = ${contaId} AND entregue_a_fila = false
  ORDER BY criado_em ASC
  FOR UPDATE SKIP LOCKED
  LIMIT ${lote}
`, db);

for (const linha of linhas) {
  // 2. DEPOSITA primeiro (idempotente; respeita tombstone).
  const r = await deps.fila.depositar(linha.payload as Pedido);
  // r ∈ {depositado, duplicado, tombstoned} — TODOS são "entregue com sucesso"
  //   do ponto de vista do relay (a fila assumiu a verdade do id_pedido).

  // 3. SÓ DEPOIS marca a outbox como entregue.
  await withConta(contaId, (tx) => tx.outbox.update({
    where: { id: linha.id }, data: { entregueAFila: true },
  }), db);
}
```

### Por que não perde nem duplica sob crash

- **Ordem de commit:** `depositar` commita (na sua própria TX, dentro da fila) **antes** de marcarmos `entregue_a_fila=true`. Crash entre os dois passos → na próxima volta a linha ainda está `false`, re-deposita → `duplicado`/`tombstoned` (no-op) → então marca entregue. **At-least-once no relay, exactly-once no efeito** (graças ao `id_pedido` determinístico).
- **Nunca perde:** a linha só sai do conjunto "pendente" após o `depositar` ter retornado sucesso E o `update` ter commitado.
- **Concorrência:** `FOR UPDATE SKIP LOCKED` no claim permite N workers sem processar a mesma linha 2×; mesmo se dois pegassem a mesma linha (não acontece com SKIP LOCKED), o segundo `depositar` seria `duplicado`.
- **Tombstone:** se o pedido foi cancelado entre a gravação na outbox e o relay, `depositar` retorna `tombstoned` e o pedido **não ressuscita** — o relay ainda marca a linha entregue (trabalho concluído).

Worker: um loop por tick (`setInterval(intervaloMs)`), ou um listener `LISTEN/NOTIFY` no `INSERT` da outbox para latência baixa, com o tick como rede de segurança.

---

## 5. INGESTÃO (handler `onInbound` do grupo de entrada)

Borda do transporte. Dois chips no **mesmo** grupo de entrada não podem processar a mesma mensagem 2×.

### Assinatura

```ts
interface InboundMsg {
  contaId: ContaId;
  grupoEntradaJid: string;       // @g.us do grupo de entrada
  messageId: string;             // id do wire WhatsApp
  key: unknown;                  // p/ aplicar react depois
  texto: string;                 // corpo da mensagem (contém o link)
  chipId: ChipId;                // qual chip recebeu (cross-chip dedup)
}
async function onInbound(deps: PipelineDeps, m: InboundMsg): Promise<void>;
```

### Ordem

1. **Echo-guard.** Se a msg é `fromMe` e bate em `chip_outbound_durable` (por `messageId`) → ignora (não processa o próprio envio). (Já existe a tabela.)
2. **Extrai o link** do `texto` (regex de URL Shopee / shortlink). Sem link → ignora silenciosamente (não cria status, não reage).
3. **DEDUP DURÁVEL cross-chip** — `ingestao_dedup` por `(conta × grupo_entrada × messageId)`:

```ts
const venceu = await withConta(contaId, (tx) => tx.$executeRaw`
  INSERT INTO ingestao_dedup
    (conta_id, grupo_entrada_jid, message_id, vencedor_key, entregue_campanha, criado_em)
  VALUES (${contaId}, ${grupoEntradaJid}, ${messageId}, ${keyJson}, false, ${agora})
  ON CONFLICT (conta_id, grupo_entrada_jid, message_id) DO NOTHING
`, db);
if (venceu === 0) return;   // outro chip já processou esta mensagem → no-op
```

   `ON CONFLICT DO NOTHING` ⇒ exatamente **um** chip vence; os demais saem. Durável ⇒ sobrevive a restart.

4. **Resolve a campanha-alvo.** Pelo `grupoEntradaJid` → a campanha cujo `fonte=grupo_entrada` escuta esse grupo (via `Conta.grupoEntradaJid` / `fonteConfig`). Carrega o `CampanhaSnapshot`.
5. **Abre o link status + react ⌛** (seção 2: `abrirLinkStatus`).
6. **Dispara o pipeline (seção 1)** `processarLink({ contaId, campanha, linkCru, linkStatusId })`.
7. **Fecha o status/reação** (seção 2: `fecharLinkStatusFanout`) com os contadores retornados → ✅/⚠️/❌.
8. Marca `ingestao_dedup.entregue_campanha = true` (telemetria de que o vencedor concluiu o handoff ao pipeline).

A **colagem** (`CampanhaFonte.colagem`) pula os passos 1–4 (não há `onInbound`/dedup de wire): a UI chama direto `processarLink` (e opcionalmente abre um `campanha_link_status` sem `messageId`/react). O **pipeline (seção 1) é idêntico** nas duas fontes — é o ponto de reúso central.

---

## Resumo dos caminhos de falha

| Falha | Comportamento |
|---|---|
| Resolução `falha_transitoria` | grava cache reagendável; reação fica ⌛; sem fan-out; retry posterior |
| Resolução `invalido_definitivo` | reação ❌ (`nao_disparou`); sem fan-out |
| 0 grupos elegíveis | reação ❌ "sem cobertura" |
| grupo já reservado no ciclo | pula o grupo (`gruposEmCooldown++`); se sobrar ≥1 disparado → ⚠️, senão ⚠️/❌ |
| montagem lança (`ProdutoInvalido`/`TemplateMalFormado`) | rollback da TX do grupo (reserva incluída) → grupo livre p/ retry |
| crash entre `depositar` e marcar outbox | re-deposita no próximo tick → `duplicado`/`tombstoned` no-op |
| pedido cancelado antes do relay | `depositar` → `tombstoned`; não ressuscita; linha marcada entregue |
| 2º chip no mesmo grupo de entrada | `ingestao_dedup` ON CONFLICT DO NOTHING → no-op |
| double-click do disparo rápido | mesmo `disparo_id` → mesmos `id_pedido` → `skipDuplicates`/tombstone no-op |

## Arquivos lidos (anchors)
- `/Users/felipe/Repos/divulga-app/packages/shopee/src/index.ts`, `types.ts`, `client.ts`, `repos.ts`
- `/Users/felipe/Repos/divulga-app/packages/domain/src/montagem/index.ts`, `tipos.ts`
- `/Users/felipe/Repos/divulga-app/packages/queue/src/fila.ts` (`depositar`, `gatingInicial`), `types.ts`
- `/Users/felipe/Repos/divulga-app/packages/contracts/src/pedido.ts`, `origem.ts`, `ids.ts`, `politica.ts`, `post.ts`
- `/Users/felipe/Repos/divulga-app/packages/db/prisma/schema.prisma` (`reserva_cooldown`, `outbox`, `campanha_link_status`, `ingestao_dedup`, `disparo`/`disparo_grupo`, `pedido`)

Design only — nenhum arquivo foi escrito, conforme a tarefa.