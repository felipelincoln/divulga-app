# design

All logic confirmed present. Here is the actionable wiring design.

---

# DESIGN: ligar os call-sites mortos em `apps/workers/src/index.ts`

Tudo é fiação no worker. Confirmei lendo: **toda a lógica de domínio já existe** e está exportada. As únicas exceções (lógica a escrever, não reimplementar domínio) são: (a) a query `carregarCampanhaPorGrupoEntrada` (C1, hoje nem existe), (b) o scheduler de rampa (C5, não há função de curva no domínio — é nova), (c) exportar `prismaEchoStore` do `@divulga/transport` (C2).

## Confirmação por item — ONDE a lógica já existe

| Item | Lógica pronta em | Estado do call-site |
|---|---|---|
| C1 ingestão | `onInbound()` — `packages/domain/src/producers/ingestao.ts:67` (exportado em producers/index.ts:49). `transport.onInbound` existe (`baileys.ts:394`, contrato `contracts/src/transport.ts:147`) | `iniciarChip` só liga `onReceipts` (index.ts:242). `onInbound` **nunca assinado**; `carregarCampanhaPorGrupoEntrada` **não existe** |
| C2 echo durável | `prismaEchoStore` — `packages/transport/src/echo-guard-prisma.ts:20` (implementa `OutboundStore`) | worker usa `new InMemoryOutboundStore()` (index.ts:205). `prismaEchoStore` **não é exportado** do transport index.ts |
| C3 tickGating | `fila.tickGating` — `packages/queue/src/fila.ts:519` (promove `aguardando_janela→elegivel`) | **sem chamador** |
| C5 rampa | **não há função de curva**. Substrato no schema: `chip.{aquecimentoLigado,estadoRampa,rampaInicio,limiteEfetivoHoje}` (schema.prisma:322-325); `garantirSaldoDia(...,limiteEfetivo)` atualiza `saldo_diario.limite_efetivo` (saldo.ts:35) | worker usa `?? 200` estático (index.ts:318) |
| C6 reset diário | `garantirSaldoDia` (saldo.ts:35) + `diaNoFuso` (saldo.ts:16) | só roda no boot (index.ts:327) |
| C12 revogarAoConfirmar | `revogarAoConfirmar(deps,contaId,idPedido)` — `controles/reverter.ts:237` | **sem chamador**. Ponto de ACK: `runner.ts:174` (`marcarAckRecebido`) |
| A6 aplicarReacao | `iniciarFeedbackCampanha` já aceita `aplicarReacao?` e o invoca quando `fechou` (index.ts:546). `transport.react` existe (baileys.ts:871) | chamado **sem** `aplicarReacao` (index.ts:668) → react nunca sai |
| A7 recompute cadência | `Cadencia.configurar` (cadencia.ts:64) recomputa o piso pelo limite | só roda no boot (index.ts:319) |
| A5 grupo_descoberto | `varrerCobertura` (cobertura.ts) + `notif.emitir({tipo:'grupo_descoberto'})` — **já emitido dentro de `reaper.tick`** (reaper.ts:167-173), e `iniciarReaper` já roda `reaper.tick` em loop (index.ts:420) | **JÁ LIGADO. Nada a fazer** — ver nota A5 abaixo |

---

## 1) Topologia FINAL de `iniciarOrquestracao`

Mantém o AbortSignal raiz único e a Fila única. Acrescenta **3 schedulers por relógio** (gating, rampa, reset), todos no mesmo padrão `while(!sinal.aborted){ tick; await sleep(intervalo,sinal) }` já usado pelo reaper. Boot em ordem de deps; shutdown inverso.

```
iniciarOrquestracao({sinal, publicador, contaId}):
  conta → fusoConta, keys
  fila = criarFila({db})

  // adaptador de REAÇÃO compartilhado (A6): linkStatusId → key → react do chip dono
  aplicarReacao = criarAplicadorReacao(contaId, registryChips)   // ver §4

  1. pararRelay            = iniciarRelayOutbox(...)                    // inalterado
  2. pararFeedback         = iniciarFeedbackDisparo(...)                // inalterado
  2b.pararFeedbackCampanha = iniciarFeedbackCampanha({contaId, fila, aplicarReacao})  // A6: passa o adaptador
  3. reaper                = iniciarReaper(...)                         // inalterado (A5 já dentro de reaper.tick)
  -- NOVOS LOOPS --
  4. pararGating  = iniciarGating({contaId, fila, intervaloMs:1_000, sinal})         // C3
  5. pararRampa   = iniciarRampaAquecimento({contaId, fusoConta, intervaloMs:60_000, sinal, registryChips})  // C5/A7
  6. pararReset   = iniciarResetDiario({contaId, fusoConta, intervaloMs:60_000, sinal, registryChips})       // C6/A7
  7. sup          = iniciarSupervisorChips({..., registryChips})        // expõe registry p/ rampa/reset/reação

  parar (ordem inversa): sup → pararReset → pararRampa → pararGating → reaper → feedbackCampanha → feedback → relay
```

**`registryChips`**: hoje o `Map<chipId,RunnerHandle>` vive privado no supervisor (index.ts:573). Para que rampa/reset/reação alcancem um chip vivo (recomputar cadência, acordar consumo, resolver `transport`), o supervisor passa a expor esse Map (ou um pequeno port `{ handle(chipId), transportDe(chipId), todos() }`). Os schedulers operam o DB; o efeito no runtime do chip vivo passa por esse registry.

Todos os loops cancelam pelo `sleep(ms, sinal)` já existente (index.ts:127). Nenhum `parar()` próprio precisa de mais que o AbortSignal raiz (igual ao reaper, que retorna `parar:()=>{}`).

---

## 2) Wiring dos eventos do chip em `iniciarChip`

Três mudanças no corpo de `iniciarChip`, todas best-effort (um callback nunca derruba o runner):

**C2 — echo durável.** Trocar a linha 205:
```
// antes: const echoGuard = criarEchoGuard(new InMemoryOutboundStore());
const echoGuard = criarEchoGuard(prismaEchoStore({ db: prisma, contaId }));
```
Pré-requisito: **exportar `prismaEchoStore` e o tipo `PrismaOutboundStoreDeps` de `packages/transport/src/index.ts`** (hoje não consta — só `InMemoryOutboundStore` é exportado). `marcar` é idempotente por PK `[chip_id,message_id]`, então o reenvio determinístico continua no-op.

**C1 — assinar `onInbound`.** Logo após `unsubRecibos` (index.ts:246), registrar o handler espelhando o padrão recibos. O echo-guard durável já vira o `ehEco` da ingestão; o adaptador de react usa a `key` opaca do inbound:
```
const unsubInbound = transport.onInbound((e: InboundEvento) => {
  const msg: InboundMsg = {
    contaId,
    grupoEntradaJid: e.group_jid as string,
    messageId: e.message_id as string,
    key: e.key,
    texto: e.text,
    chipId,
  };
  void onInbound(
    {
      db: prisma,
      // ...PipelineDeps já montados p/ a colagem (mesmo conjunto de deps do pipeline)
      carregarCampanhaPorGrupoEntrada,                          // ver §3 (NOVA query)
      ehEco: (cid, mid) => echoGuard.ehNosso(cid as ChipId, mid as MessageId),
      aplicarReact: async (m, reacao) => {
        await transport.react(
          m.grupoEntradaJid as Jid,
          m.messageId as MessageId,
          EMOJI[reacao],            // ampulheta→⌛  check→✅  warn→⚠️  x→❌
        );
      },
    },
    msg,
  ).catch((err) => console.error(`[${APP_NAME}] inbound chip ${chipId}`, err));
});
```
- O **react de ingestão** (⌛ na chegada e o fechamento síncrono quando 0 grupos) sai pelo `transport` **deste mesmo chip** que recebeu o inbound — correto, pois é o dono do socket no grupo de entrada.
- Adicionar `unsubInbound()` no teardown `parar` (junto de `unsubRecibos()`, index.ts:389).
- `onInbound` precisa do conjunto `PipelineDeps` (o mesmo que `apps/api/src/acionar.ts` já monta para a colagem). Reusar esse builder — é a mesma `IngestaoDeps extends PipelineDeps`.

**C12 — ack → revogar.** No runner, no ramo de sucesso após `marcarAckRecebido` (`runner.ts:174`). O `ChipRunner` recebe deps por construtor (index.ts:348); adicionar um hook opcional aditivo (padrão idêntico a `onEnvioOk`), fiado em `iniciarChip`:
```
// no ChipRunner deps:
aoConfirmarAck?: (idPedido: IdPedido) => void;
// em enviar(), logo após marcarAckRecebido + fila.ack:
this.d.aoConfirmarAck?.(idPedido);

// fiação em iniciarChip (runner deps):
aoConfirmarAck: (idPedido) =>
  void revogarAoConfirmar(reverterDeps, contaId, idPedido as string)
    .catch((e) => console.error(`[${APP_NAME}] revogar-ao-confirmar ${idPedido}`, e)),
```
`reverterDeps: ReverterDeps` (reverter.ts:32) precisa de `{ db, fila:{cancelar}, transportePorChip, jidDoGrupo, notif }`. `transportePorChip` resolve pelo `registryChips` (o número que despachou é o dono do `RunnerHandle.transport`); `jidDoGrupo` reusa o `jidCache`/`jidDoGrupo` já existente (index.ts:310). Idempotente: sem item `revogacao_pendente` → no-op.

---

## 3) `carregarCampanhaPorGrupoEntrada` (nova — única query a escrever)

Espelha `carregarCampanhaSnapshot` de `apps/api/src/acionar.ts:26` (que já monta o `CampanhaSnapshot` completo). A diferença é o **lookup**: em vez de `campanhaId`, resolve a campanha ATIVA cuja fonte casa o `grupoEntradaJid` do inbound. Colocar em `@divulga/domain` (producers) ou no worker; recomendo no domínio ao lado de `carregarCampanhaSnapshot` para reaproveitar a montagem.

```
async function carregarCampanhaPorGrupoEntrada(contaId, grupoEntradaJid): Promise<CampanhaSnapshot|null>
  // 1. acha a campanha-alvo:
  //    where: { contaId, status:'ativa', estado:'ativo', fonte:'grupo_entrada' }
  //    e cujo grupo de entrada casa grupoEntradaJid:
  //      - conta.grupoEntradaJid === grupoEntradaJid  (modelo central de 1 grupo)  OU
  //      - campanha.fonteConfig.grupo_entrada_jid === grupoEntradaJid  (por-campanha; fonteConfig é Json)
  //    Se >1 ativa casar, escolher determinístico (mais recente) — doc: 1 campanha ativa por grupo de entrada.
  // 2. com a campanha encontrada → delega a carregarCampanhaSnapshot(contaId, campanha.id)
  //    (reusa template/cupom/variáveis/grupos elegíveis/preview/cooldown — já testado).
  // 3. nenhuma → null  → onInbound devolve desfecho 'ignorado_sem_campanha'.
```
Schema confirma os campos: `conta.grupoEntradaJid` (schema.prisma:253), `campanha.fonte`/`campanha.fonteConfig` (schema.prisma:493-494), enum `CampanhaFonte.grupo_entrada` (schema.prisma:78). Conta única `CONTA_PADRAO`, então na prática casa por `conta.grupoEntradaJid`; manter o ramo `fonteConfig` para multi-grupo futuro.

---

## 4) Assinaturas dos schedulers novos

```ts
// C3 — GATING: promove aguardando_janela → elegivel quando a janela/espaçamento abre.
function iniciarGating(opts: {
  contaId: string;
  fila: Fila;
  intervaloMs: number;   // ~1_000 (latência baixa p/ destravar envio)
  sinal: AbortSignal;
}): { parar: () => void }
// tick: await fila.tickGating(contaId as ContaId);  (fila.ts:519) — best-effort try/catch.
```

```ts
// C5/A7 — RAMPA DE AQUECIMENTO: avança a curva (~7 dias aquecendo→aquecido),
// recomputa limiteEfetivoHoje, persiste no saldo do dia, reconfigura a cadência.
function iniciarRampaAquecimento(opts: {
  contaId: string;
  fusoConta: string;
  intervaloMs: number;   // ~60_000 (a curva avança no máx. 1×/dia; barato)
  sinal: AbortSignal;
  registryChips: RegistryChips;   // p/ recomputar cadência + acordar consumo do chip vivo
}): { parar: () => void }
```
Tick (lógica nova de curva — não existe no domínio; mantém-na pura e pequena, testável):
- Para cada `chip` da conta com `aquecimentoLigado=true`:
  - `dias = floor((now - rampaInicio)/1d)` no `fusoConta`.
  - `limiteNovo = curva(dias, limiteDiario)` — rampa linear/degraus de `rampaInicio` até `limiteDiario` em ~7 dias (a curva é a única regra a escrever; defini-la num helper puro `curvaAquecimento(diasDecorridos, limiteAlvo): number`).
  - Se `dias >= 7`: `estadoRampa='aquecido'`, `limiteNovo = limiteDiario`.
  - Se `limiteNovo !== chip.limiteEfetivoHoje`: `UPDATE chip SET limiteEfetivoHoje, estadoRampa`; **`garantirSaldoDia(deps, contaId, chipId, diaNoFuso(now,fuso), limiteNovo)`** (idempotente: só atualiza `limite_efetivo`, preserva `consumido` — saldo.ts:35); **A7** → recomputar `cadencia.configurar(chipId, {janelaAtivaHoras, limiteEfetivoDia: limiteNovo, jitter...})` no handle vivo (registry) e **disparar A7** (recompute) sempre que o limite mudar.
- Best-effort; chip sem rampa ligada é ignorado (default `aquecido`/`limiteEfetivoHoje=200`).

```ts
// C6/A7 — RESET DIÁRIO: detecta a virada do dia no FUSO da conta; cria a linha
// de saldo do novo dia, acorda consumo, reconfigura cadência.
function iniciarResetDiario(opts: {
  contaId: string;
  fusoConta: string;
  intervaloMs: number;   // ~60_000; granularidade de minuto basta p/ pegar a virada
  sinal: AbortSignal;
  registryChips: RegistryChips;
}): { parar: () => void }
```
Tick:
- `diaAtual = diaNoFuso(now, fusoConta)` (saldo.ts:16). Guarda `ultimoDia` em memória; enquanto `diaAtual === ultimoDia`, no-op.
- Na virada (`diaAtual !== ultimoDia`): para cada `chip` ativo da conta:
  - `limite = chip.limiteEfetivoHoje` (já refletindo a rampa do dia anterior, ou o passo recomputado pela rampa no mesmo tick — ordem: o reset usa o `limiteEfetivoHoje` corrente).
  - **`garantirSaldoDia(deps, contaId, chipId, diaAtual, limite)`** → cria a linha `consumido:0` do novo dia (saldo.ts:35).
  - **Acordar consumo**: o loop do runner reavalia saldo a cada tick (`saldoRestante`), então basta a linha existir; opcionalmente chamar o hook de acordar do handle vivo (registry) para tirar o chip de espera por saldo zerado.
  - **A7**: `cadencia.configurar(chipId, {..., limiteEfetivoDia: limite})` no handle vivo (o piso depende do limite do dia — cadencia.ts:24,46).
  - `ultimoDia = diaAtual`.

Observação A7: a recomputação de cadência é o **mesmo efeito** disparado por rampa e por reset — extrair um helper `reconfigurarCadencia(handle, chipRow, janelaConta)` reusado pelos dois schedulers e pelo boot (index.ts:319), evitando divergência.

---

## Nota sobre A5 (grupo_descoberto)

A auditoria diz "falta emitir", mas **o código já emite**: `reaper.tick` chama `varrerCobertura` e, para cada grupo recém-`aguardando_cobertura`, faz `notif.emitir({tipo:'grupo_descoberto', entidadeRef:grupoId})` (reaper.ts:167-173). O `iniciarReaper` já injeta `criarNotifPort(contaId)` e roda `reaper.tick` em loop (index.ts:411-427). **Nenhuma fiação nova** — apenas confirmar (a auditoria provavelmente é anterior a esse commit). Se quiser robustez, garantir que o intervalo do reaper (5s) é aceitável para a latência de descoberta; nada além disso.

---

## Resumo das edições (arquivos)

- `apps/workers/src/index.ts`: assinar `onInbound` + teardown (C1); `prismaEchoStore` no lugar de `InMemoryOutboundStore` (C2); `iniciarGating`/`iniciarRampaAquecimento`/`iniciarResetDiario` + wiring em `iniciarOrquestracao` (C3/C5/C6); expor `registryChips` do supervisor; passar `aplicarReacao` a `iniciarFeedbackCampanha` (A6); fiar `aoConfirmarAck`→`revogarAoConfirmar` nos deps do runner (C12); helper `reconfigurarCadencia` (A7).
- `packages/transport/src/index.ts`: **exportar `prismaEchoStore`** (+ `PrismaOutboundStoreDeps`) — hoje ausente (C2).
- `packages/domain/src/chips/runner.ts`: hook opcional aditivo `aoConfirmarAck?` invocado em `enviar()` após `marcarAckRecebido` (runner.ts:174) (C12).
- `packages/domain/src/producers/` (ou worker): **nova** `carregarCampanhaPorGrupoEntrada` reusando `carregarCampanhaSnapshot` (C1); **novo** helper puro `curvaAquecimento(diasDecorridos, limiteAlvo)` (C5).
- A5: **nenhuma edição** (já ligado).

`tsc` segue verde: todas as funções de domínio já existem e estão exportadas; o único novo export entre pacotes é `prismaEchoStore` (já implementado, só não re-exportado).

# impl

Workers has no test files (expected — it's pure wiring; the domain logic is tested in the domain package). Transport tests pass. tsc is green with exit 0.

Everything is wired and verified. Here is the final report.

---

## Resultado

### tsc
`pnpm exec tsc -b` → **0 erros**. Suítes puras: domain **124/124** (inclui 13 novos de rampa), transport **5/5**. Workers não tem testes (é só fiação; a lógica vive testada no domínio).

### Arquivos alterados
- **`apps/workers/src/index.ts`** — núcleo da fiação (C1, C2, C3, C5, C6, C12, A6, A7).
- **`packages/transport/src/index.ts`** — exporta `prismaEchoStore` + `PrismaOutboundStoreDeps` (C2).
- **`packages/domain/src/chips/runner.ts`** — hook opcional `aoConfirmarAck?` invocado após `marcarAckRecebido` (C12).
- **`packages/domain/src/chips/rampa.ts`** (novo) — `curvaAquecimento` + `diasDecorridos` puros (C5).
- **`packages/domain/src/chips/rampa.test.ts`** (novo) — 13 testes puros (curva monotônica, teto, virada de dia via `diaNoFuso`).
- **`packages/domain/src/producers/snapshot.ts`** (novo) — `carregarCampanhaSnapshot` (movido da api) + `carregarCampanhaPorGrupoEntrada` (C1), compartilhando uma montagem única.
- **`packages/domain/src/chips/index.ts`**, **`producers/index.ts`** — exports.
- **`apps/api/src/acionar.ts`** — `carregarCampanhaSnapshot` agora delega ao domínio (removida a montagem duplicada e imports órfãos).

### Topologia final de `iniciarOrquestracao`
Boot em ordem de deps; `parar` em ordem inversa. AbortSignal raiz único + uma Fila.

1. **supervisor** (criado primeiro — expõe `registry` p/ rampa/reset/reação)
2. `aplicarReacao` — adaptador A6 ligado ao `registry`
3. **relay** (outbox→fila)
4. **feedbackDisparo** (`onTerminal`)
5. **feedbackCampanha** (`onTerminal`, origem=campanha) — agora recebe `aplicarReacao` (A6)
6. **reaper** (5s; A5 grupo_descoberto já dentro de `reaper.tick` — nada novo)
7. **gating** (1s) — C3
8. **rampa** (60s) — C5/A7
9. **resetDiario** (60s) — C6/A7

`parar`: sup → reset → rampa → gating → reaper → feedbackCampanha → feedbackDisparo → relay.

### O que cada item ligou
- **C1 (ingestão):** `iniciarChip` agora assina `transport.onInbound` e chama `onInbound` do domínio com `carregarCampanhaPorGrupoEntrada` (nova query — casa por `conta.grupoEntradaJid` central ou `fonteConfig.grupo_entrada_jid`, desempate mais-recente), `ehEco` durável, e `aplicarReact` (⌛/✅/⚠️/❌ pelo transporte do próprio chip). Teardown via `unsubInbound()`.
- **C2 (echo durável):** `prismaEchoStore({db, contaId})` no lugar de `InMemoryOutboundStore` → sobrevive a restart, idempotente por PK.
- **C3 (gating):** `iniciarGating` roda `fila.tickGating(contaId)` em loop.
- **C5 (rampa):** `iniciarRampaAquecimento` avança a curva pura, persiste `chip.{limiteEfetivoHoje,estadoRampa}`, chama `garantirSaldoDia` e recomputa cadência do chip vivo (A7).
- **C6 (reset diário):** `iniciarResetDiario` detecta virada via `diaNoFuso` (estado `ultimoDia` em memória), cria a linha de saldo do novo dia e recomputa cadência (A7).
- **C12 (revogar-ao-confirmar):** runner chama `aoConfirmarAck(idPedido)` → `revogarAoConfirmar(reverterDeps,…)`; `transportePorChip` resolve pelo `registry` (número que despachou), `jidDoGrupo` lê do banco.
- **A6 (react final):** `iniciarFeedbackCampanha` recebe `aplicarReacao`; quando um link fecha, `aplicarReacaoFinal` resolve messageId/key/jid de entrada e reage por qualquer chip vivo.
- **A7 (recompute cadência):** helper `cadenciaConfigDeChip` reusado por boot, rampa e reset, via `RunnerHandle.reconfigurarCadencia` exposto pelo registry.
- **A5:** nenhuma edição — já emitido em `reaper.tick`.

Nota: o `registry` do supervisor passou a ser exposto (`{handle, transporteDe, todos}`) para que os schedulers e o adaptador de reação alcancem chips vivos; os schedulers operam o DB e refletem no runtime via esse registry.