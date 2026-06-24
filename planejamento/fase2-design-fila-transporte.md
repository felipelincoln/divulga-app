I have all the context I need. Here is the design document.

---

# DESIGN — Os dois substratos: `packages/queue` e `packages/transport`

Documento de design ancorado em `fila-de-envios.md`, `integracao-zap.md`, `orquestracao-chips.md`, `arquitetura.md`, no schema Prisma real (`packages/db`) e nos contratos reais (`@divulga/contracts`). **Não implementa** — especifica.

---

## Parte 0 — Princípio de fronteira (vale pros dois substratos)

A fila é **passiva e puxada**: guarda / entrega-uma-vez / consumo-exclusivo-por-raia. **Não empurra. Não conhece chip/produto/campanha** (carga opaca). O consumo (puxar com jitter/cadência, despachar, ack) é dos **chips** (Fase 3); a fila só oferece os **primitivos**: `depositar`, `cancelar`, `reservarProximo`, `ack`, `nack`, + ciclo de lease. O transporte é **burro por número**: send/hooks crus, nenhum domínio.

---

## Parte 1 — A DECISÃO CENTRAL: Postgres `SKIP LOCKED`, não BullMQ/Redis

### 1.1 Recomendação

**Realizar a fila com Postgres + `SELECT ... FOR UPDATE SKIP LOCKED`**, com a tabela `pedido` (que já existe no schema) como substrato durável. **Redis fica fora do caminho da fila** — usado, se tanto, só para fan-out de notificações/SSE e para o token-bucket da Shopee (que não é a fila de envios). **Esta é uma reversão fundamentada da inclinação do PLANO/`02-arquitetura.md` por BullMQ.**

### 1.2 Por que reverter o PLANO

O `02-arquitetura.md §3` mapeou os requisitos da fila para BullMQ, mas ao fazê-lo **vazou metade da fila de volta pro Postgres** e contornou as primitivas do BullMQ em quase todos os pontos. Lendo o próprio mapeamento:

- **Exclusividade por raia** → o doc não usa BullMQ Groups; usa **um lease de raia em Redis** (`SET grupo_lock NX PX`) por fora. Ou seja, a primitiva-chave da fila **não é do BullMQ**.
- **Tombstone durável** → o doc admite que "BullMQ sozinho não dá tombstone que sobreviva à remoção do job" e move para `pedido_tombstone` no **Postgres**.
- **Outbox + relay** → reserva+pedido+outbox numa transação **Postgres**; o relay só copia para o BullMQ. O pedido **já nasce no Postgres**.
- **Cancelamento `pendente → cancelado`** com compare-and-set e cancel em lote por `batch_id` → trivial em SQL (`UPDATE ... WHERE estado='pendente'`); no BullMQ exige varrer e remover jobs por um índice secundário que ele não tem.

Quando a maioria dos requisitos da fila já mora no Postgres e as primitivas do BullMQ são contornadas, **o BullMQ vira um cache redundante do Postgres** — duas cópias da verdade do pedido que precisam ser mantidas em sincronia, com o replay da outbox tendo que ser idempotente contra **as duas**.

### 1.3 O modelo PUXADO casa exatamente com `SKIP LOCKED`

`reservarProximo(raias, owner)` é, ipsis litteris, um **pull com predicados de elegibilidade**:

```sql
SELECT * FROM pedido
WHERE conta_id = $conta
  AND grupo_id = ANY($raias_cobertas_por_este_chip)   -- cobertura
  AND estado = 'pendente'
  AND sub_estado = 'elegivel'
  AND disponivel_em <= now()                            -- janela/intervalo já liberou
  AND grupo_id IN (raias cujo lease_raia é deste owner) -- exclusividade por raia
ORDER BY depositado_em ASC                              -- FIFO entre elegíveis
FOR UPDATE SKIP LOCKED
LIMIT 1;
```

Os **predicados de elegibilidade** (janela/`disponivel_em`, cobertura por membership, cooldown a montante) são **cláusulas `WHERE` num índice** — expressivas, compostas, baratas. No BullMQ eles teriam que virar uma combinação de delayed-jobs + rate-limiter + group-locks que **não compõe**: não dá pra dizer "o próximo job *elegível* desta raia respeitando *esta* `rate_key`, *deste* subconjunto de grupos" numa chamada. `SKIP LOCKED` faz exatamente isso e ainda pula linhas travadas por outros consumidores concorrentes sem bloquear — que é o comportamento de **consumo exclusivo** que a fila promete.

### 1.4 O acoplamento transacional FUTURO (Fase 3) é o argumento decisivo

`orquestracao-chips.md §Consumo` e `arquitetura.md §Despacho` exigem que o **despacho seja atômico**: gravar `despacho(id_pedido → {chip, messageId})` **+** debitar `saldo_diario` **+** mover o pedido **na MESMA transação**, antes do envio. As três tabelas — `pedido`, `despacho`, `saldo_diario` — **já estão no Postgres** (schema confirmado, linhas 804/936/963).

Com Postgres-fila, esse commit é **uma `BEGIN ... COMMIT`**:

```
BEGIN;
  -- reservarProximo já segurou o pedido com FOR UPDATE
  INSERT INTO despacho (...) ON CONFLICT (id_pedido) DO NOTHING;     -- idempotente
  UPDATE saldo_diario SET consumido = consumido + 1
    WHERE chip_id=$chip AND dia=$dia AND consumido < limite_efetivo; -- débito atômico, falha se 0
  UPDATE pedido SET sub_estado='em_lease' WHERE id_pedido=$id;
COMMIT;
```

Com BullMQ, o débito e o despacho estão no Postgres mas o estado-do-job está no Redis: **dois sistemas, sem transação que os una** → janelas de inconsistência (job consumido no Redis mas débito não-commitado no PG, ou vice-versa) que o reaper de despacho-incerto teria que reconciliar entre dois stores. Com Postgres-fila, o reaper lê **uma verdade**.

### 1.5 A verdade do pedido/tombstone já mora no Postgres

`id_pedido` é a chave de idempotência **e** o token de débito de saldo. O tombstone tem que sobreviver ao terminal. A checagem de tombstone no depósito é um `LEFT JOIN`/`NOT EXISTS` contra `pedido_tombstone`. Tudo isso é **uma query local** quando a fila é Postgres; é **cross-store** quando é BullMQ.

### 1.6 O papel (residual) do Redis

- **Delay/agendamento** (`disponivel_em` futuro): **não precisa de Redis**. `disponivel_em` é uma coluna `timestamptz`; o gating é `WHERE disponivel_em <= now()`. Um **tick** periódico (ou o próprio predicado no pull) promove `aguardando_janela → elegivel`. Não há "delayed queue" — há uma data e um índice `(rate_key, disponivel_em)` que já existe (schema linha 834).
- **Locks de raia**: o `lease_raia` (schema linha 982) é **uma tabela Postgres** com `expira_em` + `epoch`, renovada por heartbeat e recuperada por reaper. Coerente com o lease do socket do transporte (mesmo lease, single-owner). **Não é lock Redis.** Isso elimina o split-brain "lease Redis expirou mas a verdade do pedido está no PG".
- **Redis permanece** para o que **não é a fila de envios**: token-bucket da Shopee, fan-out SSE de notificações. Nenhum desses está no caminho `depositar→reservar→ack`.

> **Conclusão:** a inclinação do PLANO por BullMQ otimiza para "comprar substrato de fila pronto", mas no nosso modelo (puxado + exclusividade-por-raia + predicados ricos + commit transacional com despacho/saldo + verdade já no PG) o BullMQ vira uma **segunda cópia da verdade** que precisa ser sincronizada. **Postgres `SKIP LOCKED` é menos código, uma só verdade, e composição transacional nativa com a Fase 3.** Mantém-se a outbox+relay (já especificada), mas o relay drena **para a tabela `pedido` via upsert idempotente**, não para o BullMQ. Os deps `bullmq`/`ioredis` no `package.json` de `packages/queue` devem ser **removidos** (ou mantidos só se Redis for usado para SSE noutro package).

**Ação de schema:** nenhuma mudança necessária — `pedido`, `pedido_tombstone`, `outbox`, `lease_raia`, `despacho`, `saldo_diario` já existem e suportam este design. O `@@index([grupoId, depositadoEm])` serve o FIFO; `@@index([rateKey, disponivelEm])` serve o gating. Sugerir um índice parcial `(conta_id, grupo_id, depositado_em) WHERE estado='pendente' AND sub_estado='elegivel'` para o hot-path do pull.

---

## Parte 2 — API pública de `packages/queue`

Tipos importados de `@divulga/contracts`: `Pedido`, `IdPedido`, `BatchId`, `ContaId`, `GrupoId`, `ChipId`, `RateKey`, `FeedbackChipFila` (`ChipAck`/`ChipNack`), `FeedbackTerminal`, `Cancelamento`, `PedidoSubEstado`, `EstadoTerminal`. Persistência via `withConta` de `@divulga/db` (RLS por `conta_id`).

A fila NÃO conhece chip/produto/campanha. As assinaturas abaixo só recebem o que a fila enxerga (identidade/roteamento/raia/rate_key/política); o `post` viaja como carga opaca dentro do `Pedido`.

### 2.1 `depositar(envelope: Pedido): Promise<DepositoResultado>`

Idempotente + tombstone-check + delay por `disponivel_em`.

```ts
type DepositoResultado =
  | { resultado: "depositado"; id_pedido: IdPedido }
  | { resultado: "duplicado"; id_pedido: IdPedido }    // upsert no-op (replay)
  | { resultado: "tombstoned"; id_pedido: IdPedido };  // terminal/cancelado — não ressuscita
```

Semântica (uma transação):
1. **Tombstone-check:** se existe `pedido_tombstone(id_pedido)` → retorna `tombstoned`, **no-op** (replay do relay não recria pedido cancelado/terminal). `fila §Entrega exatamente uma vez`.
2. **Upsert por `id_pedido`:** `INSERT ... ON CONFLICT (id_pedido) DO NOTHING`. Conflito → `duplicado` (replay at-least-once não duplica).
3. **Gating inicial:** calcula `disponivel_em` e `sub_estado`:
   - **Sem `politica_disparo`** (disparo rápido, `intervalo_seg=0`) → `disponivel_em = now()`, `sub_estado = 'elegivel'`. Nasce disponível. **Não fura a ordem** da raia entre elegíveis — só não espera gating.
   - **Com política** → se dentro da janela/dia e o intervalo da `rate_key` permite, `elegivel`; senão `aguardando_janela` com `disponivel_em` = próxima abertura. **Espaçamento por `rate_key` é global por chave** (ver §2.7 tick).
4. `depositado_em = now()` (default do schema) fixa a ordem FIFO entre elegíveis.

> A fila **não interpreta `origem`** aqui — só a persiste para rotear o feedback terminal depois.

### 2.2 `cancelar(alvo: Cancelamento): Promise<CancelResultado>`

`alvo` é a união `{tipo:'id_pedido', id_pedido}` | `{tipo:'batch_id', batch_id}` de `@divulga/contracts`.

```ts
type CancelResultado = { cancelados: IdPedido[]; ignorados: IdPedido[] };
```

Semântica (compare-and-set, `fila §Cancelamento`):
1. `UPDATE pedido SET estado='cancelado', sub_estado=NULL, terminal_motivo='cancelado pelo producer' WHERE estado='pendente' AND (id_pedido=$x | batch_id=$b) RETURNING id_pedido`. **Só afeta `pendente`** (visível, fora de lease). Cancela inclusive `aguardando_cobertura`.
2. **Corrida cancel vs. consumo:** pedido em `em_lease` ou já terminal **não casa o `WHERE`** → vai pra `ignorados` (decisão fica com o consumidor; ack/nack decide).
3. **Grava tombstone** `pedido_tombstone(id_pedido, estado_final='cancelado')` para cada cancelado → replay vira no-op.
4. **Transição → terminal `nao_entregue`** e **emite `FeedbackTerminal`** (`causa='cancelado'`, `estado='nao_entregue'`) ao producer pela `origem` (ver §2.8).

### 2.3 `reservarProximo(req: ReservaReq): Promise<Reserva | null>`

O primitivo PUXAR. **A fila não escolhe o chip** — o chip passa `owner` (seu `ChipId`) e o subconjunto de raias que atende agora. A fila só serve o próximo elegível **das raias cujo lease é deste owner**.

```ts
interface ReservaReq {
  conta_id: ContaId;
  owner: ChipId;          // quem está puxando (consumidor)
  raias: GrupoId[];       // grupos que o chip cobre AGORA (membership × atribuição)
  lease_ttl_ms: number;   // visibility-timeout deste pull
}
interface Reserva {
  pedido: Pedido;         // envelope completo (post opaco incluso)
  id_pedido: IdPedido;
  grupo_id: GrupoId;      // a raia
  lease_id: string;       // token do lease deste pedido (p/ ack/nack/heartbeat)
  lease_expira_em: Date;
}
```

Semântica (uma transação, `fila §Raias / §Entrega-uma-vez`):
1. **Exclusividade por raia:** filtra `raias` para as que este `owner` **detém no `lease_raia`** com `expira_em > now()`. Se o owner não detém o lease de uma raia, ele tenta **adquirir** o lease primeiro via `adquirirLeaseRaia` (§2.6); se outro chip o detém, essa raia é pulada (o preferido tem o lease; fallback só puxa depois). **Nunca dois consumidores na mesma raia.**
2. **Pull FIFO entre elegíveis** com o `SELECT ... FOR UPDATE SKIP LOCKED` da §1.3, sobre as raias detidas, `ORDER BY depositado_em`. `SKIP LOCKED` garante que pulls concorrentes nunca colidem no mesmo pedido.
3. Marca o pedido `sub_estado='em_lease'`, grava `lease_expira_em = now()+lease_ttl_ms` e um `lease_id` (token oponente a ABA — ver §2.6). Pedido fica **invisível** aos demais durante o lease.
4. Retorna `Reserva` com o envelope. `null` se nada elegível/coberto.

> **O disparo NÃO fura campanha:** disparo rápido é `elegivel` na hora, mas entra na fila FIFO entre elegíveis pela sua `depositado_em` — não pula a frente de uma campanha já elegível. Só **não espera** o gating de janela/intervalo. (`fila §Gating`)

### 2.4 `ack(ack: ChipAck): Promise<void>`

`ChipAck` = `{tipo:'ack', id_pedido, terminal:'entregue'}` de `@divulga/contracts`. (`fila §Estado terminal`)
1. Compare-and-set: só se o pedido está `em_lease` deste `lease_id` (rejeita ack de lease expirado/roubado — usa `epoch`/`lease_id`).
2. `pedido.estado='entregue'`; grava `pedido_tombstone(estado_final='entregue')`.
3. **Emite `FeedbackTerminal`** (`causa='ack_consumidor'`, `estado='entregue'`) ao producer pela `origem`.
4. (Fase 3: o `ack` vem **depois** do envio confirmado; a fila não envia.)

### 2.5 `nack(nack: ChipNack): Promise<void>`

`ChipNack` = `{tipo:'nack', id_pedido, terminal:'nao_entregue', motivo}`. **Feedback terminal chip↔fila.** (`fila §Conversa`)
1. Compare-and-set sobre o lease (idem §2.4).
2. `pedido.estado='nao_entregue'`, `terminal_motivo=motivo`; grava tombstone.
3. **Emite `FeedbackTerminal`** (`causa='nack_consumidor'`, `estado='nao_entregue'`, `motivo`).

> **Largar grupo (overflow/membership inválida) NÃO é nack:** isso é o consumidor liberando o lease (§2.6 `liberarLeaseRaia` / lease expira) sem terminalizar — o pedido **volta à raia** (`sub_estado` volta a `elegivel`) para outro chip. A fila distingue: nack = terminal definitivo; soltar lease = reapresenta.

### 2.6 Ciclo do lease de raia (heartbeat / expiração / reaper)

O `lease_raia` (schema linha 982) dá **consumo exclusivo por raia** e é o **mesmo lease** que dá single-owner ao socket do transporte (Parte 3, §3.2).

```ts
adquirirLeaseRaia(conta_id, grupo_id, owner: ChipId, ttl_ms): Promise<LeaseRaia | null>;
renovarLeaseRaia(grupo_id, owner, epoch, ttl_ms): Promise<boolean>;   // heartbeat
liberarLeaseRaia(grupo_id, owner, epoch): Promise<void>;             // soltar (overflow/handoff)
reapStaleLeases(conta_id): Promise<GrupoId[]>;                        // reaper
```

- **Adquirir:** `INSERT ... ON CONFLICT (grupo_id) DO UPDATE SET chip_id=$owner, expira_em=now()+ttl, epoch=epoch+1 WHERE lease_raia.expira_em < now()`. Só rouba lease **expirado**. Bump de `epoch` invalida heartbeats do dono antigo (anti-ABA).
- **Heartbeat:** `renovarLeaseRaia` estende `expira_em` **só se** ainda for o dono com o `epoch` esperado. Loop curto (alinhado ao loop do socket no transporte). Perdeu o lease (epoch mudou) → consumidor **para de puxar** aquela raia na hora.
- **Liberar:** overflow (saldo zerado) ou handoff de atribuição → solta o lease; o próximo chip elegível adquire **depois** (nunca dois ao mesmo tempo). A invalidação **nunca encurta lease ativo** (`chips §Resiliência`).
- **Reaper (`reapStaleLeases`):** varre `lease_raia WHERE expira_em < now()`; libera a raia (chip morto/caiu) → outro chip assume os pedidos **ainda não despachados**. Também o lease expirado de um **pedido** (não da raia) volta o pedido a `elegivel` (reapresentação sem affinity). **Lease expirado sozinho não é terminal** — reapresenta indefinidamente até entrega/nack/cancel.

> O reaper de **despacho-incerto** (pedido despachado por chip morto: `send_chamado=true` → fecha entregue; `false` → estorna saldo + reabre) é **da Fase 3 (chips)**, não da fila — usa `despacho.send_chamado` (schema linha 948). A fila só expõe o primitivo de reapresentação e o `FeedbackTerminal` com `causa='despacho_incerto'` quando os chips mandarem fechar.

### 2.7 Tick de gating (promoção `aguardando_janela → elegivel`)

Não é Redis-delay; é um **worker periódico** (ou inline no pull):
- Promove pedidos cujo `disponivel_em <= now()` para `elegivel`.
- **Espaçamento global por `rate_key`:** ao promover, garante que **no máximo um** pedido por `rate_key` vira elegível por `intervalo_seg` — serializa liberações da mesma chave **entre raias e consumidores** (campanha espaça por grupo; disparo rápido tem `rate_key` disjunta com intervalo 0, não atrasa). Implementado com `SELECT DISTINCT ON (rate_key) ... ORDER BY rate_key, disponivel_em FOR UPDATE SKIP LOCKED` + avanço do `disponivel_em` do próximo da mesma chave em `+intervalo_seg`.

### 2.8 Roteamento de feedback (fila → producer)

A fila emite `FeedbackTerminal` (de `@divulga/contracts`) por `id_pedido`, carregando `batch_id` + `origem` para o producer rotear/agregar. **Mecanismo:** a fila escreve numa **outbox de feedback** (mesma transação do terminal) drenada para os producers — ou um callback injetável `onTerminal(cb)`. A campanha usa para fechar cooldown; o disparo rápido agrega por `disparo_id`. A fila **não sabe** o que o producer faz.

### 2.9 Superfície pública (resumo de `src/index.ts`)

```ts
export interface Fila {
  depositar(envelope: Pedido): Promise<DepositoResultado>;
  cancelar(alvo: Cancelamento): Promise<CancelResultado>;
  reservarProximo(req: ReservaReq): Promise<Reserva | null>;
  ack(ack: ChipAck): Promise<void>;
  nack(nack: ChipNack): Promise<void>;
  // lease de raia (consumo exclusivo) — mesmo lease do transporte
  adquirirLeaseRaia(...): Promise<LeaseRaia | null>;
  renovarLeaseRaia(...): Promise<boolean>;
  liberarLeaseRaia(...): Promise<void>;
  // manutenção (workers internos)
  reapStaleLeases(conta_id: ContaId): Promise<GrupoId[]>;
  tickGating(conta_id: ContaId): Promise<void>;
  // feedback
  onTerminal(cb: (f: FeedbackTerminal) => void): Unsubscribe;
}
export function criarFila(deps: { db: PrismaClient }): Fila;  // Postgres-backed
```

---

## Parte 3 — API pública de `packages/transport`

A interface `Transport` **já existe** em `@divulga/contracts` (transport.ts) — `packages/transport` só **implementa** e expõe a **factory**. Importa `Transport`, `AuthStore`, todos os payloads de hook e `TransportConfig`.

### 3.1 Instanciação via `TRANSPORT=fake|baileys`

```ts
export interface CriarTransporteDeps {
  authStore: AuthStore;        // loadAuth/saveAuth — cripto+PG FORA do transporte
  config: TransportConfig;     // jitter_min_ms/jitter_max_ms — recebido, nunca inventado
  leaseGuard: () => Promise<boolean>; // "ainda sou dono do número?" (mesmo lease da fila)
  chip_id: ChipId;
  fakeConfig?: FakeConfig;     // só quando TRANSPORT=fake (ver §3.3)
}

export function criarTransporte(deps: CriarTransporteDeps): Transport {
  switch (process.env.TRANSPORT ?? "fake") {
    case "baileys": return new BaileysTransport(deps);
    case "fake":    return new FakeTransport(deps);
    default: throw new Error(`TRANSPORT inválido: ${process.env.TRANSPORT}`);
  }
}
```

- A seleção é por **env** (default `fake` em dev, `02-arquitetura.md`). Nenhuma camada acima sabe qual impl (dependência num sentido só).
- `leaseGuard` é o **mesmo lease** da fila (`lease_raia` / single-owner por número): o runner amarra a vida do socket ao lease; perdeu → `destroy()` imediato (janela lease-expirado/socket-vivo ~0, anti-split-brain). O **algoritmo** do lease é da fila/orquestração; o transporte só o **consome**.

### 3.2 `BaileysTransport` (real — esboço de contrato, impl na frente)

Implementa `Transport` sobre Baileys conforme `integracao-zap.md`: config anti-ban fixa por chip (`markOnlineOnConnect:false`, `syncFullHistory:false`, browser estável, logger silent), versão **pinada** (buscada ≤1× na subida, fallback conhecido-bom logado), `loadAuth/saveAuth` via `AuthStore` (cripto fora), classificação de close em baldes (`terminal`/`replaced`/`restart`/`transitorio`), backoff com reset só após `STABLE_MS≈30s`, teto de reconexões → estaciona. Ingestão filtrada na borda (notify/append, só `@g.us`, anti-replay 90s, echo-guard, dedup `seen` por-conexão). **Detalhado em fase futura** — aqui só fixamos que cumpre a interface.

### 3.3 `FakeTransport` (mock para dev/testes)

Implementa `Transport` integralmente, dirigido por config + um **painel/driver de simulação** (o endpoint dev do `02-arquitetura.md`). Determinístico e sem rede.

```ts
export interface FakeConfig {
  telefone: string;                 // emitido no onOpen
  grupos: GrupoDescoberto[];        // emitidos no onGroups após "open"
  qr_antes_de_abrir?: boolean;      // emite onQr antes de onOpen (simula pareamento)
  // simulação de falhas:
  send_falha?: { erro: SendErro; quando: "sempre" | "n_vezes"; n?: number };
  ban_apos_n_envios?: number;       // dispara onLoggedOut(classe='terminal') após N sends
  queda_transitoria?: { apos_ms: number; classe: ClasseDesconexao };
  latencia_ack_ms?: number;
}
```

Comportamento:
- **`connect()`** → se `qr_antes_de_abrir`, emite `onQr({qr:"FAKE-QR-..."})`; depois emite `onOpen({telefone})` e `onGroups(grupos)` (discovery no open). Respeita `leaseGuard`: se perdeu o lease, não abre.
- **`send(jid, content, messageId)`** →
  - Se `send_falha` casa → **rejeita síncrono** com `SendErroResultado` (`NotConnected` | `NotParticipant` | `SendFailed`) **sem ack, sem consumir** — exercita o reaper/failover dos chips.
  - Caso contrário → **registra `messageId` no echo-guard durável** (§3.4) **antes** de "enviar", depois resolve `SendAck({message_id, aceito_em})` após `latencia_ack_ms`. **Idempotente por `messageId`:** reenvio com o mesmo id devolve ack normalmente, não distingue dedup de entrega.
  - Se `ban_apos_n_envios` atingido → emite `onLoggedOut({classe:'terminal'})` e passa a rejeitar sends com `NotConnected`.
- **Simulação de quedas/ban/desconexão:** `queda_transitoria` agenda `onLoggedOut`/reconexão conforme a classe; `ban_apos_n_envios` simula terminal (descarta cred, pede QR). Tudo dirigido por config — **nada inventado**.
- **`onInbound`/`onReceipts` para dev:** expõe métodos de driver `simularInbound(InboundEvento)` e `simularReceipts(ReceiptsEvento)` (chamados pelo painel/endpoint dev) que disparam os hooks crus — para exercitar ingestão e métricas sem WhatsApp real. O inbound `fromMe` simulado é **filtrado pelo echo-guard durável** (§3.4) se o `messageId` foi nosso.
- **`react`/`revoke`/`logout`/`destroy`** → no-ops registráveis (gravam a chamada para asserção em teste); `revoke` best-effort só do "mesmo número".

### 3.4 Echo-guard DURÁVEL (`chip_outbound_durable`)

`integracao-zap.md §Direção` marca como **requisito antes de produção**: o `sent`/`seen` em memória não sobrevive a restart, e um echo do nosso próprio outbound dentro da janela pode reentrar como inbound `fromMe`. Solução (schema `ChipOutboundDurable`, linha 364, PK `[chip_id, message_id]`):

```ts
export interface EchoGuard {
  registrar(chip_id: ChipId, message_id: MessageId): Promise<void>; // ANTES do send
  ehNosso(chip_id: ChipId, message_id: MessageId): Promise<boolean>; // consultado na ingestão
}
```

- **No `send`** (real e fake): grava `chip_outbound_durable(chip_id, message_id)` **antes** de chamar `sendMessage` — nunca após o ack (o inbound `fromMe` pode voltar antes do ack; o guard precisa já ter o id). Como `messageId` é **determinístico do `id_pedido`**, o reenvio reusa o mesmo id e o guard absorve.
- **Na ingestão**, antes da redução do inbound `fromMe`: `if (await echoGuard.ehNosso(chip_id, messageId)) descarta`. O número conectado é o mesmo que cola os links → `fromMe=true` ainda dispara; **só o echo dos NOSSOS ids é pulado** (não se ignora `fromMe` em bloco).
- **Camadas:** o `seen`/`sent` em memória continua como atalho local por-conexão; o echo-guard durável é a rede de segurança que **sobrevive a restart/reconnect**. O dedup cross-chip e por-produto canônico ficam **a jusante** (ingestão), fora do transporte.

> O echo-guard durável vive na borda **ingestão/chips**, mas o **write** (`registrar`) é gatilhado no `send` do transporte. Decisão: expor `EchoGuard` como dep injetada no transporte (igual `AuthStore`) — cripto/PG ficam fora do transporte; ele só chama `registrar` antes do wire. A **consulta** (`ehNosso`) é da ingestão a jusante.

### 3.5 Superfície pública (resumo de `src/index.ts`)

```ts
export { criarTransporte } from "./factory.js";
export type { CriarTransporteDeps, FakeConfig } from "./factory.js";
export { FakeTransport } from "./fake.js";       // exportado p/ drivers de teste (simularInbound/Receipts)
export { BaileysTransport } from "./baileys.js";
export type { EchoGuard } from "./echo-guard.js";
// re-exporta a interface Transport de @divulga/contracts por conveniência
export type { Transport, AuthStore, TransportConfig } from "@divulga/contracts";
```

---

## Resumo executável

- **Decisão central:** **Postgres `SELECT ... FOR UPDATE SKIP LOCKED`** para a fila, **revertendo** a inclinação do PLANO por BullMQ. Razões: modelo puxado = pull com `WHERE`; predicados de elegibilidade compõem em SQL e não em BullMQ; exclusividade-por-raia já é `lease_raia` (Postgres, não lock Redis); depósito idempotente + tombstone-check são query local; **commit transacional único** com `despacho`+`saldo_diario` na Fase 3; a verdade do pedido/tombstone **já mora no Postgres**. BullMQ viraria segunda-cópia-da-verdade. **Redis sai do caminho da fila** (fica só p/ Shopee token-bucket / SSE). Remover `bullmq`/`ioredis` de `packages/queue`. **Sem mudança de schema** — as tabelas necessárias já existem.
- **`packages/queue`:** `Fila` com `depositar` (idempotente+tombstone+delay via `disponivel_em`), `cancelar` (CAS pendente + tombstone + lote por `batch_id`), `reservarProximo` (pull `SKIP LOCKED`, FIFO-entre-elegíveis, exclusivo por `lease_raia`, disparo não fura campanha), `ack`/`nack` (feedback terminal + tombstone + roteamento por `origem`), ciclo de `lease_raia` (heartbeat/epoch/reaper), tick de gating com espaçamento global por `rate_key`, `onTerminal`. Tudo importa tipos de `@divulga/contracts`.
- **`packages/transport`:** `criarTransporte` via `TRANSPORT=fake|baileys`; `FakeTransport` completo (onQr/onOpen/onGroups, send→SendAck idempotente, simula falhas/ban/quedas por `FakeConfig`, drivers `simularInbound`/`simularReceipts`); **echo-guard durável** via `chip_outbound_durable` (`registrar` antes do send, `ehNosso` na ingestão, sobrevive a restart). Lease do socket = mesmo lease da fila (single-owner).

Arquivos-fonte relevantes (absolutos): `/Users/felipe/Repos/divulga-app/packages/contracts/src/{transport,feedback,pedido,enums,politica,ids}.ts`; `/Users/felipe/Repos/divulga-app/packages/db/prisma/schema.prisma` (models `Pedido` L804, `PedidoTombstone` L843, `Outbox` L854, `Despacho` L936, `SaldoDiario` L963, `LeaseRaia` L982, `ChipOutboundDurable` L364); skeletons a preencher em `/Users/felipe/Repos/divulga-app/packages/{queue,transport}/src/index.ts`; nota a corrigir em `/Users/felipe/Repos/divulga-app/planejamento/02-arquitetura.md §3` (decisão BullMQ→Postgres) e nos deps de `/Users/felipe/Repos/divulga-app/packages/queue/package.json`.