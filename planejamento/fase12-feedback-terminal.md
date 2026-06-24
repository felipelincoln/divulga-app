# design

I now have the complete picture. The `transport` is etiquetado (per-chip), exposes `onReceipts`/`onInbound`, and is created inside `iniciarChip` — so receipt wiring belongs there (per-chip), while feedback aggregation belongs at the orchestration level (singleton, on the shared Fila). Here is the design.

---

# Design: Fechamento do loop de feedback terminal da CAMPANHA

Quatro peças, fiadas como `iniciarFeedbackDisparo` (listener singleton na MESMA `fila.onTerminal` + 1 wire per-chip para recibos). Tudo em `apps/workers/src/index.ts`, lógica pura nos producers de `@divulga/domain`.

## Achado de bloqueio (ler primeiro)

`sub_estado = 'aguardando_cobertura'` está **definido nos enums mas NUNCA é escrito** em runtime. O fluxo de envio é PULL: o chip chama `fila.reservarProximo({ raias })` e só puxa pedidos das raias que detém. Um pedido de campanha num grupo sem chip curado nasce `elegivel`, **ninguém o puxa, e ele fica `elegivel` para sempre** — não vira `aguardando_cobertura`. Logo:
- O item §1 (link-status nascendo `em_andamento` com contagem esperada) **não pode fechar** se esses pedidos nunca terminam.
- O item §4 (`grupo_descoberto`) tem o gate `pedidoEsperandoCobertura` consultando `sub_estado='aguardando_cobertura'`, que hoje **sempre retorna false** → a notificação nunca dispara.

Por isso o §4 do design inclui **quem escreve `aguardando_cobertura`** (um varredor de cobertura), que também alimenta a contabilidade terminal do §1.

---

## §1 — STATUS DA DIVULGAÇÃO: nasce em-andamento, fecha por agregação no terminal

### Mudança no producer (deslocar o fechamento do DEPÓSITO para o TERMINAL)

`packages/domain/src/producers/link-status.ts` + `pipeline.ts`:

1. **`abrirLinkStatus`** já nasce `recebido`/`ampulheta` — mantém. Quando o pipeline termina o fan-out, em vez de `fecharLinkStatusFanout` fixar `✅/⚠️/❌`, ele só **semeia a contagem esperada** e marca `em_andamento`:

```ts
// link-status.ts — substitui o fechamento precoce
export async function semearContagemLinkStatus(
  deps: LinkStatusDeps,
  linkStatusId: string,
  contaId: string,
  r: ProcessarLinkResultado,
): Promise<void>
```
- `gruposEsperados = r.gruposDisparados` (os que GERARAM pedido — só esses têm terminal; grupos em cooldown não geram pedido e portanto não entram na contagem terminal).
- `gruposTerminais = 0`, `status = em_andamento`, `reacao_aplicada = ampulheta` (segue ⌛).
- **Borda de fechamento imediato** (sem nada para esperar): se `r.gruposDisparados === 0` → fixa terminal já aqui via o mapa atual (`transicaoFanout`): `link_invalido`/sem cobertura → ❌; todos em cooldown → ⚠️. (Não há pedido terminal vindo, então o handler do terminal nunca tocaria essa linha.)
- A linha precisa ser **endereçável pelo terminal**. Hoje `FeedbackTerminal` carrega `batch_id` (= campanha_id) mas **não o link_status_id nem o message_id**. Solução sem corrida e sem novo campo no envelope: ancorar pelo par **(campanha_id, produto_canonico_id)** — todo pedido de um link compartilha o mesmo `produto_canonico_id`, e o `id_pedido` é `idPedidoCampanha({contaId, produtoCanonicoId, grupoId, ciclo})`. Grave `produto_canonico_id` e `ciclo` na linha `campanha_link_status` (já há `produtoCanonicoId` no model; **adicionar `ciclo BigInt`**). O handler resolve a linha por `(campanhaId, produtoCanonicoId, ciclo)`.

### Migração de schema (`campanha_link_status`)

```prisma
model CampanhaLinkStatus {
  // ...
  cicloCooldown BigInt? @map("ciclo_cooldown")   // NOVO — casa o terminal à linha
  // gruposEsperados/gruposTerminais já existem
  @@index([campanhaId, produtoCanonicoId, cicloCooldown]) // NOVO — lookup do handler
}
```
Adicionar `em_andamento` já existe no enum `LinkStatus`. ✅

### Agregação SEM corrida — contador atômico no DB (não projeção)

O risco de corrida é N terminais concorrentes (vários chips) incrementando a mesma linha. Resolve-se com **UPDATE atômico incremental + CAS de fechamento**, tudo numa TX `withConta`, sem ler-modificar-escrever na app:

```ts
// novo: packages/domain/src/producers/campanha-terminal.ts
export type ReacaoFinal = "check" | "warn" | "x";

export async function contabilizarTerminalCampanha(
  deps: LinkStatusDeps,
  args: {
    contaId: string;
    campanhaId: string;
    produtoCanonicoId: string;
    ciclo: bigint;
    entregue: boolean;          // estado === "entregue"
  },
): Promise<{ fechou: ReacaoFinal | null }>
```

Ordem das operações (1 TX):

```sql
-- (1) incremento atômico: +1 terminal, +1 entregue se aplicável.
UPDATE campanha_link_status
SET grupos_terminais = grupos_terminais + 1,
    grupos_entregues = grupos_entregues + (CASE WHEN $entregue THEN 1 ELSE 0 END),
    atualizado_em = now()
WHERE campanha_id = $campanhaId
  AND produto_canonico_id = $produtoCanonicoId
  AND ciclo_cooldown = $ciclo
  AND status = 'em_andamento'              -- só enquanto aberta
RETURNING grupos_esperados, grupos_terminais, grupos_entregues, id;

-- (2) se grupos_terminais === grupos_esperados → fecha MONOTÓNICO (CAS em ampulheta):
UPDATE campanha_link_status
SET status = (CASE WHEN grupos_entregues = grupos_esperados THEN 'concluido'
                   WHEN grupos_entregues = 0                THEN 'nao_disparou'
                   ELSE 'parcial' END)::"LinkStatus",
    reacao_aplicada = (CASE WHEN grupos_entregues = grupos_esperados THEN 'check'
                            WHEN grupos_entregues = 0                THEN 'x'
                            ELSE 'warn' END)::"ReacaoAplicada",
    atualizado_em = now()
WHERE id = $id
  AND reacao_aplicada = 'ampulheta'        -- CAS: só sai de ⌛ uma vez
RETURNING reacao_aplicada;
```

- **Sem corrida**: o `+1` é atômico no Postgres; o fechamento dispara só quando `terminais === esperados`, e a guarda `reacao_aplicada='ampulheta'` garante que **exatamente um** terminal (o último) faz a transição. Reentregas/replay do mesmo `id_pedido` não recontam porque o terminal só é emitido uma vez por pedido (tombstone na fila).
- **Monotônico**: nunca regride de terminal; o CAS é idempotente.
- **Adicionar coluna** `grupos_entregues Int @default(0) @map("grupos_entregues")` ao model (hoje só há `gruposTerminais`; preciso separar "terminaram" de "entregues" para decidir ✅/⚠️/❌).
- Retorna `ReacaoFinal | null` → a borda aplica o `react` no WhatsApp (best-effort, igual ao padrão atual).

### Handler na borda (`apps/workers`, estilo `iniciarFeedbackDisparo`)

```ts
export function iniciarFeedbackCampanha(opts: {
  contaId: string;
  fila: Fila;
  aplicarReacao?: (linkStatusId: string, reacao: ReacaoFinal) => void; // react no zap (best-effort)
}): Unsubscribe {
  return opts.fila.onTerminal((f: FeedbackTerminal) => {
    void reagirTerminalCampanha(opts, f);
  });
}

async function reagirTerminalCampanha(opts, f: FeedbackTerminal): Promise<void> {
  if (f.origem.tipo !== "campanha") return;          // disparo rápido tem outro handler
  // resolve produto_canonico_id + ciclo a partir do id_pedido (que os codifica) OU
  // de uma leitura de reserva_cooldown por id_pedido (que já tem produto+ciclo):
  const reserva = await prisma.reservaCooldown.findFirst({
    where: { idPedido: f.id_pedido as string },
    select: { produtoCanonicoId: true, cicloCooldown: true },
  });
  if (!reserva) return;
  await contabilizarTerminalCampanha({ db: prisma }, {
    contaId: f.conta_id as string,
    campanhaId: f.batch_id as string,
    produtoCanonicoId: reserva.produtoCanonicoId,
    ciclo: reserva.cicloCooldown,
    entregue: f.estado === "entregue",
  });
  // §2 acontece no MESMO handler (abaixo).
}
```

> Casamento pelo `id_pedido → reserva_cooldown` (que já carrega produto+ciclo) evita ter de parsear o `id_pedido` ou estender o envelope `FeedbackTerminal`. O índice `@@index([idPedido])` da `reserva_cooldown` já existe.

---

## §2 — CICLO DA RESERVA_COOLDOWN: tentativa → definitiva | liberada (mesmo handler)

A reserva nasce `tentativa` no pipeline (já visto). No terminal, casando por `id_pedido` (idempotente):

```ts
// campanha-terminal.ts
export async function resolverReservaTerminal(
  deps: { db: PrismaClient },
  args: { contaId: string; idPedido: string; entregue: boolean },
): Promise<void>
```
```sql
UPDATE reserva_cooldown
SET estado = (CASE WHEN $entregue THEN 'definitiva' ELSE 'liberada' END)::"ReservaCooldownEstado",
    atualizado_em = now()
WHERE conta_id = $contaId
  AND id_pedido = $idPedido
  AND estado = 'tentativa';              -- CAS: só transiciona uma vez (idempotente)
```

- **entregue → `definitiva`**: o cooldown segura o ciclo (não re-dispara o produto naquele grupo até o próximo ciclo).
- **nao_entregue/falha/cancelado → `liberada`**: libera para re-tentar no MESMO ciclo. Coerente com "nada se perde calado" — a próxima passada do pipeline re-reserva (o `INSERT ON CONFLICT DO NOTHING` re-insere porque… **atenção**: a PK composta `(conta,produto,grupo,ciclo,forcado_seq)` ainda existe com estado `liberada`, então o `ON CONFLICT DO NOTHING` recairia em no-op). **Decisão**: o re-disparo no mesmo ciclo deve tratar `estado='liberada'` como "vaga livre" — o `INSERT` do pipeline vira `ON CONFLICT (...) DO UPDATE SET estado='tentativa', id_pedido=excluded.id_pedido WHERE reserva_cooldown.estado='liberada'`. Isso é uma mudança pontual no SQL de reserva do `pipeline.ts` (linha 242-251), necessária para que "liberada" realmente permita a re-tentativa. Sem ela, `liberada` é um beco sem saída.

- **CAS `estado='tentativa'`** torna idempotente: replay do terminal ou terminal duplicado não regride uma `definitiva`/`liberada`.

Ordem no handler: **(a) `resolverReservaTerminal` PRIMEIRO**, depois **(b) `contabilizarTerminalCampanha`**. Motivo: a contabilização lê `reserva_cooldown` para resolver produto+ciclo; manter a leitura e o UPDATE coerentes; ambos são CAS idempotentes, então a ordem só importa para não ler uma reserva já mutada — leia produto+ciclo no início (são imutáveis), resolva a reserva, depois contabilize.

---

## §3 — onReceipts → recibo_leitura (wire per-chip em `iniciarChip`)

O `transport` é **etiquetado e per-chip**, criado dentro de `iniciarChip` (linha ~214). Lá já se ligam `onQr/onOpen/onGroups` via `SessaoChip`. O `onReceipts` deve ser ligado **no mesmo escopo**, direto no `transport` (não é responsabilidade da `SessaoChip` — recibo não muda estado de sessão).

```ts
// dentro de iniciarChip, após criar `transport`:
const unsubRecibos = transport.onReceipts((recibos: ReceiptsEvento) => {
  void persistirRecibos({ db: prisma }, contaId, recibos);
});
// e no parar(): unsubRecibos();
```

Consumidor (novo, em `@divulga/domain/producers` ou um `recibos.ts` na borda — prefiro producer puro testável):

```ts
// packages/domain/src/producers/recibos.ts
export async function persistirRecibos(
  deps: { db: PrismaClient },
  contaId: string,
  recibos: ReceiptsEvento,    // array de {message_id, user_jid(LID), delivered_at?, read_at?}
): Promise<void>
```
- **Upsert por (conta, message_id, user_lid)** — recibos são parciais/repetidos; um participante pode disparar delivered e depois read. Precisa de **UNIQUE(conta_id, message_id, user_lid)** no model (hoje só há `@@index([contaId, messageId])`). Migração:
```prisma
model ReciboLeitura {
  // ...
  @@unique([contaId, messageId, userLid])   // NOVO — idempotência do upsert
}
```
```sql
INSERT INTO recibo_leitura (id, conta_id, message_id, user_lid, delivered_at, read_at, cobertura, criado_em)
VALUES (gen_random_uuid(), $conta, $mid, $lid, $deliveredAt, $readAt, 'normal', now())
ON CONFLICT (conta_id, message_id, user_lid) DO UPDATE SET
  delivered_at = COALESCE(EXCLUDED.delivered_at, recibo_leitura.delivered_at),
  read_at      = COALESCE(EXCLUDED.read_at,      recibo_leitura.read_at);
```
- **Piso pseudônimo / LID**: persiste o `user_jid` como `user_lid` cru (já é pseudônimo estável). O "piso de alcance ≥N" e a `cobertura=baixa` (socket instável) são interpretação a jusante (métricas), fora deste wire. `COALESCE` preserva o primeiro timestamp não-nulo (delivered não some quando chega read).
- **Best-effort**: try/catch no callback; recibo nunca derruba o runner (igual aos demais callbacks de borda).

---

## §4 — grupo_descoberto: detectar `aguardando_cobertura` e emitir (com o gate)

Como apontado no achado: hoje **ninguém escreve `aguardando_cobertura`**, então o gate de `emitir('grupo_descoberto')` nunca passa. Há duas frentes:

### (a) Quem MARCA `aguardando_cobertura`

O modelo é PULL: um pedido `elegivel` num grupo sem chip curado fica órfão. Preciso de um **varredor de cobertura** que detecte "pedido elegível há tempo sem nenhum chip detendo a raia". O lugar natural é o **Reaper** (já é o loop por-relógio que fecha incertos e recupera leases órfãos — `packages/domain/src/chips/reaper.ts`), ou um tick irmão. Lógica:

```sql
-- pedidos elegíveis cuja raia (grupo) não está em nenhuma atribuicao_grupo ativa
-- (= sem chip curado) → marca aguardando_cobertura.
UPDATE pedido p
SET sub_estado = 'aguardando_cobertura', atualizado_em = now()
WHERE p.conta_id = $conta
  AND p.estado = 'pendente'
  AND p.sub_estado = 'elegivel'
  AND p.origem = 'campanha'
  AND NOT EXISTS (
    SELECT 1 FROM atribuicao_grupo a
    WHERE a.conta_id = p.conta_id AND a.grupo_id = p.grupo_id /* AND a.ativa */
  )
RETURNING p.id_pedido, p.grupo_id;
```
E o caminho de volta (cobertura voltou): quando uma atribuição passa a cobrir o grupo, `aguardando_cobertura → elegivel` (para o chip poder puxar) **e** `resolver({tipo:'grupo_descoberto', entidadeRef: grupoId})` (auto-resolução do estado oposto). Esse retorno cabe no `recalcular` do `Atribuidor` (que já roda no discovery, `reconciliarMembership`).

### (b) Onde EMITIR no runtime

No mesmo varredor (Reaper tick), para cada `(id_pedido, grupo_id)` que **passou** a `aguardando_cobertura` agora, chamar a porta:

```ts
// na borda do reaper/varredor (apps/workers monta o NotificacoesPort):
for (const { grupoId } of recemDescobertos) {
  await notif.emitir({ tipo: "grupo_descoberto", entidadeRef: grupoId });
  // emitir() reconfere o gate (haPedidoEsperandoCobertura) — agora retorna true.
}
```
- **Gate respeitado**: o `emitir` interno reconsulta `sub_estado='aguardando_cobertura'`; como o varredor acabou de marcar, o gate passa. Coalescência por `dedup_key` evita flood se vários pedidos do mesmo grupo descobrirem juntos.
- **Fiação do `NotificacoesPort`** em `apps/workers`: hoje o runner não monta a porta real. Adicionar um adaptador `notifPort(contaId)` que fecha sobre `emitir`/`resolver` de `@divulga/domain/notificacoes` com `{ db: prisma }`, injetado no Reaper. (Mesma porta serve o `chaves_shopee_falharam` do pipeline.)

### Interação com §1

Pedidos em `aguardando_cobertura` **não foram contados** em `gruposEsperados` do link-status (porque `gruposEsperados = r.gruposDisparados`, e esses geraram pedido `elegivel`/depois `aguardando_cobertura`). **Refinamento**: se um pedido vira `aguardando_cobertura`, ele NUNCA terminará por ack/nack enquanto sem chip → travaria o fechamento do link-status. Duas opções:
- **Simples (recomendada)**: `aguardando_cobertura` **conta como terminal não-entregue** para fins de agregação do link-status — emitir um `FeedbackTerminal` sintético `nao_entregue/causa=cancelado`? Não. Melhor: o varredor, ao marcar `aguardando_cobertura`, **decrementa o esperado** do link-status correspondente (`grupos_esperados -= 1`) e re-checa o CAS de fechamento. Assim o link fecha ⚠️/❌ sem esperar o impossível, e quando a cobertura chegar o pedido entra como um **novo ciclo** (re-reserva). Isso mantém "nada se perde calado": o grupo aparece como `descoberto` na UI via a notificação, não como ⌛ eterno.

---

## Ordem de boot (em `iniciarOrquestracao`, espelhando o atual)

```
1. relay
2. feedback DISPARO   (iniciarFeedbackDisparo)   — onTerminal, origem=disparo_rapido
2b. feedback CAMPANHA (iniciarFeedbackCampanha)  — onTerminal, origem=campanha   ← NOVO
3. reaper (+ varredor de cobertura + NotificacoesPort)                          ← AMPLIADO
4. supervisor → iniciarChip (+ onReceipts wire)                                 ← AMPLIADO
```
Desligamento em ordem inversa; `pararFeedbackCampanha()` ao lado de `pararFeedback()`.

Ambos os feedbacks escutam a MESMA `fila.onTerminal` e filtram por `f.origem.tipo` — exatamente como `resolverEpublicarDisparo` faz hoje (`if (f.origem.tipo !== "disparo_rapido") return`).

---

## Resumo de novos arquivos / mudanças

| Item | Arquivo | Tipo |
|---|---|---|
| §1+§2 lógica pura | `packages/domain/src/producers/campanha-terminal.ts` (`contabilizarTerminalCampanha`, `resolverReservaTerminal`) | NOVO |
| §1 semear contagem | `packages/domain/src/producers/link-status.ts` (`semearContagemLinkStatus`, substitui fechamento precoce) | EDIT |
| §2 reserva re-tentável | `packages/domain/src/producers/pipeline.ts` (reserva `ON CONFLICT DO UPDATE` quando `liberada`) | EDIT |
| §3 lógica pura | `packages/domain/src/producers/recibos.ts` (`persistirRecibos`) | NOVO |
| §4 varredor cobertura | `packages/domain/src/chips/reaper.ts` (tick de cobertura) ou novo `cobertura.ts` | EDIT/NOVO |
| §1 handler runtime | `apps/workers/src/index.ts` (`iniciarFeedbackCampanha`) | NOVO |
| §3 wire runtime | `apps/workers/src/index.ts` (`transport.onReceipts` em `iniciarChip`; `unsub` no `parar`) | EDIT |
| §4 wire runtime | `apps/workers/src/index.ts` (adaptador `NotificacoesPort` injetado no reaper) | EDIT |
| boot | `apps/workers/src/index.ts` (`iniciarOrquestracao` passo 2b) | EDIT |
| schema | `campanha_link_status`: +`ciclo_cooldown`, +`grupos_entregues`, índice; `recibo_leitura`: +`@@unique` | MIGRATION |

**Riscos sinalizados** (decisões que o design força, não cosméticas): (1) `aguardando_cobertura` é estado morto hoje — sem o varredor §4(a) o gate de `grupo_descoberto` é inalcançável; (2) `reserva_cooldown` estado `liberada` é beco sem saída sem a mudança do `ON CONFLICT DO UPDATE` no pipeline; (3) link-status travaria em ⌛ eterno se um pedido cair em `aguardando_cobertura` — daí o decremento de `grupos_esperados` no varredor.

# impl

Everything passes. Let me do a final review of the workers file to confirm `criarNotifPort` doesn't trigger an unused-import lint for `resolve` (it's used) and that the whole thing is coherent. Let me also confirm no leftover unused import (`NotificacoesPort` is used in the adapter return type).

All checks pass: `tsc -b` exits 0, and I used `emitir`, `resolver`, `NotificacoesPort`, `ReceiptsEvento`, `persistirRecibos`, `contabilizarTerminalCampanha`, `resolverReservaTerminal` all in the file. The build would have failed on unused imports if `noUnusedLocals` were on and any were unused — it passed.

Let me give a final summary.

## Resultado

Implementei o fechamento do loop de feedback terminal da CAMPANHA conforme o DESIGN. `tsc -b` = **0**; **todos os testes afetados verdes** (domain 254/254, workers e2e 1/1, api smoke 4/4).

### Arquivos

**Schema/migração**
- `packages/db/prisma/schema.prisma` — `CampanhaLinkStatus`: +`gruposEntregues`, +`cicloCooldown`, +índice `(campanhaId, produtoCanonicoId, cicloCooldown)`; `ReciboLeitura`: +`@@unique([contaId, messageId, userLid])`.
- `packages/db/prisma/migrations/20260624030000_campanha_feedback_loop/migration.sql` — NOVO. **Aplicada** (`prisma migrate deploy`) + client regenerado.

**Lógica pura (testável) — @divulga/domain**
- `producers/campanha-terminal.ts` — NOVO. `contabilizarTerminalCampanha` (incremento atômico +1 terminal/+1 entregue, CAS de fechamento monotônico em `reacao_aplicada='ampulheta'`) e `resolverReservaTerminal` (CAS `tentativa`→`definitiva|liberada`).
- `producers/link-status.ts` — EDIT. `semearContagemLinkStatus`: nasce `em_andamento` semeando `gruposEsperados=gruposDisparados`+produto+ciclo; borda de fechamento imediato (0 disparados → reusa `fecharLinkStatusFanout`). `fecharLinkStatusFanout`/`transicaoFanout` mantidos.
- `producers/pipeline.ts` — EDIT. Reserva vira `ON CONFLICT DO UPDATE ... WHERE estado='liberada'` (re-tentável no mesmo ciclo); retorna `ciclo`.
- `producers/ingestao.ts` — EDIT. `onInbound` agora chama `semearContagemLinkStatus` (não fecha no depósito).
- `producers/recibos.ts` — NOVO. `persistirRecibos`: upsert idempotente por `(conta×message×lid)` com `COALESCE`.
- `chips/cobertura.ts` — NOVO. `varrerCobertura`: marca `aguardando_cobertura` em pedidos de campanha `elegivel` sem chip preferido, decrementa `gruposEsperados` do link e re-checa o fechamento.
- `chips/reaper.ts` — EDIT. Tick chama `varrerCobertura` e emite `grupo_descoberto` pós-commit; +`semCobertura` no resultado.
- `producers/tipos.ts`, `producers/index.ts`, `chips/index.ts` — exports/tipo `ciclo`.

**Runtime (só orquestra) — apps/workers/src/index.ts**
- `iniciarFeedbackCampanha` (listener na MESMA `fila.onTerminal`, filtra `origem=campanha`; casa produto+ciclo via `reserva_cooldown` por `id_pedido`; ordem: resolve reserva → contabiliza terminal).
- `transport.onReceipts` ligado per-chip em `iniciarChip` (`persistirRecibos`, best-effort) + `unsubRecibos()` no `parar()`.
- `criarNotifPort` (adaptador `NotificacoesPort` sobre `emitir`/`resolver`) injetado no Reaper.
- `iniciarOrquestracao`: passo **2b** (feedback campanha) + teardown inverso.

**Testes existentes ajustados**
- `producers.integration.test.ts` — o "caminho feliz" do `onInbound` agora asserta `reacao=null`, `status=em_andamento`, `reacaoAplicada=ampulheta`, `gruposEsperados=1` (comportamento novo: fecha por agregação, não no depósito).

### Cobertura do novo teste (`producers/campanha-terminal.integration.test.ts`, 13 testes, Postgres real)
- **§1**: status fecha ✅ **só após TODOS (2/2) entregarem** (não no depósito; verifica `em_andamento` após semeio e após 1/2); ⚠️ parcial (1 de 2); ❌ nenhum (2 não-entregues); monotonicidade/idempotência (terminal extra pós-fechado não regride nem reconta); borda 0-disparados fecha ❌ já no semeio.
- **§2**: reserva → `definitiva` em entregue; → `liberada` em não-entregue; CAS idempotente (replay não regride `definitiva`).
- **§4**: pedido campanha `elegivel` em grupo sem cobertura → `aguardando_cobertura` (gate de `grupo_descoberto` passa); grupo com chip preferido → não marca; destrava o link (decrementa esperado e fecha sem esperar o órfão).
- **§3**: `recibo_leitura` persistido em `onReceipts` — delivered+read coalescem na mesma linha; participantes distintos = linhas distintas; lote vazio = no-op.

Notas: a migração foi aplicada de fato no banco local (não só schema); os índices/unique exigidos pelos handlers já existem em runtime.