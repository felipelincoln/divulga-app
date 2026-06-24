# design

Aqui está o design acionável, ancorado no que já existe no repo.

---

# Orquestração do runtime — DESIGN (não implementar)

## Mapa do que JÁ existe (âncora)

| peça | arquivo | estado |
|---|---|---|
| `iniciarChip` (ChipRunner+SessaoChip+Transport+Heartbeat) | `apps/workers/src/index.ts:93` | esqueleto pronto; **bug**: chama `criarTransporte` sem `fakeConfig` (factory lança p/ `kind=fake`, `factory.ts:58`) e sem `kind` |
| `iniciarReaper` / `iniciarRelayOutbox` | `apps/workers/src/index.ts:238,261` | prontos (loops por relógio) |
| `main()` worker | `apps/workers/src/index.ts:279` | sobe chips `estado:"ativo"` no boot; **não detecta `qr_pendente`** |
| `SseBus` + `sseBus` singleton + `Topicos` | `apps/api/src/sse.ts:33,70,73` | barramento in-memory pronto; tópicos chip/disparo abertos sem fonte (`// WIRE-RUNTIME`) |
| `createServer({bus})` | `apps/api/src/server.ts:44` | aceita `bus` injetável |
| `SessaoChip` (hooks Transport→estado) | `packages/domain/src/chips/sessao.ts` | publica via callbacks `publicarQr/notificar/persistirEstado/reconciliarMembership` |
| `FakeTransport` | `packages/transport/src/fake.ts` | `connect()` já emite `onQr`(se `qr_antes_de_abrir`)→`onOpen`→`onGroups` (`fake.ts:141-155`) |
| `Fila.onTerminal(cb)` | `packages/queue/src/types.ts:173` | fonte do status N/M de disparo |

A lógica está completa. Falta **fiação de runtime**: (a) processo único em dev p/ compartilhar o `SseBus`, (b) detecção de `qr_pendente`→subir runner, (c) ligar os callbacks da `SessaoChip`/`Fila.onTerminal` ao `bus.publicar(...)`.

---

## 1) TOPOLOGIA

### Princípio
O `SseBus` é **in-memory** (`sse.ts:34` — `Map<string, Set<conexão>>`). Para o worker publicar e a conexão SSE (aberta no Fastify) receber, **os dois têm de viver no mesmo heap**. Logo:

- **DEV** → um único processo "all-in-one": Fastify + loops dos workers, compartilhando a *mesma instância* de `SseBus`.
- **PROD** → processos separados (api escala horizontal; workers são singletons). O `SseBus` deixa de bastar; vira um adaptador sobre Redis pub/sub. **Marcar `// WIRE-PROD`, não implementar agora.**

### Entry all-in-one — onde mora
Novo arquivo **`apps/api/src/dev.ts`** (a api é quem detém o `SseBus` e o Fastify; o worker passa a *exportar loops parametrizáveis* em vez de só `main()`).

Motivo de ser na api e não no worker: o `bus` nasce em `apps/api/src/sse.ts`; a api já tem `createServer({bus})`. O worker importa de `@divulga/api`? Não — **inverte-se**: `dev.ts` (em api) importa os loops de `@divulga/workers`. Isso exige `@divulga/workers` na lista de deps de `apps/api/package.json` **só em dev** (já é workspace; adicionar `"@divulga/workers": "workspace:*"`).

```ts
// apps/api/src/dev.ts  — ENTRY DEV all-in-one. NÃO importado em prod.
// Sobe Fastify + loops dos workers no MESMO processo → SseBus compartilhado
// em memória (sem Redis). Em prod estes são 2+ processos (ver server.ts /
// workers/index.ts) e o bus vira adaptador Redis (// WIRE-PROD).
import { createServer } from "./server.js";
import { SseBus } from "./sse.js";
import { iniciarOrquestracao } from "@divulga/workers"; // novo export (ver §boot)

async function main() {
  const bus = new SseBus();                 // a MESMA instância p/ api e workers
  const ac = new AbortController();

  const app = await createServer({ bus, logger: true });
  await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });

  // publicadorSse = ponte fina que o worker usa p/ empurrar nos tópicos do bus.
  const orq = await iniciarOrquestracao({
    sinal: ac.signal,
    publicador: criarPublicadorSse(bus),    // ver §3
  });

  const desligar = async () => { ac.abort(); await orq.parar(); await app.close(); };
  process.on("SIGINT", desligar);
  process.on("SIGTERM", desligar);
}
```

`package.json` da api ganha `"dev": "tsx watch src/dev.ts"` (o `index.ts` continua sendo o entry **só-api** de prod).

### PROD (// WIRE-PROD, não implementar)
- `apps/api/src/index.ts` sobe **só** Fastify (N réplicas).
- `apps/workers/src/index.ts` sobe **só** os loops (`iniciarOrquestracao`), 1 réplica (singleton por conta — Reaper/Atribuidor/Relay não podem duplicar).
- O `SseBus` ganha uma subclasse `SseBusRedis extends SseBus` cujo `publicar()` faz `redis.publish(topico, {evento,dados})` e que, na construção, faz `redis.subscribe('*')`→`super.publicar(...)` p/ reentregar local. `assinar()` continua local. Assim `registrarSse` e os publicadores do worker **não mudam** — só a instância injetada. Marcar nos pontos: `dev.ts` (escolhe `new SseBus()` vs `new SseBusRedis()` por `process.env.REDIS_URL`).

---

## 2) CICLO DE VIDA DO CHIP (connect → runner → pareamento fake)

### Hoje
`api.chips.connect` (`routers/chips.ts:180`) já marca `chip.estadoSessao = "qr_pendente"` e devolve `{iniciado}`. **Não sobe socket** (correto: o router não é dono do runtime). Falta: o worker **detectar** esse slot e subir o `ChipRunner`.

### Mecanismo de detecção: **poll do DB** (dev) com sinal opcional
Adicionar um loop **supervisor de chips** ao lado de Reaper/Relay. Sem Redis em dev, o caminho honesto é poll:

```ts
// apps/workers/src/index.ts — NOVO supervisor (refina main(), não recomeça).
export function iniciarSupervisorChips(opts: {
  contaId: string; fusoConta: string; keys: KeyProvider;
  intervaloMs: number; sinal: AbortSignal;
  publicador: PublicadorSse;            // §3
}): { parar: () => Promise<void> } {
  const ativos = new Map<string, RunnerHandle>();   // chipId → handle
  const loop = async () => {
    while (!opts.sinal.aborted) {
      // chips que PRECISAM de runner: ativo OU em pareamento.
      const querem = await prisma.chip.findMany({
        where: { contaId: opts.contaId,
                 OR: [{ estado: "ativo" },
                      { estadoSessao: "qr_pendente" }] },
      });
      const querSet = new Set(querem.map(c => c.id));

      // SOBE os que faltam.
      for (const c of querem) {
        if (ativos.has(c.id)) continue;
        ativos.set(c.id, await iniciarChip({
          contaId: opts.contaId, chipId: c.id as ChipId,
          fusoConta: opts.fusoConta, keys: opts.keys,
          sinal: opts.sinal, publicador: opts.publicador, // §3
        }));
      }
      // DESCE os que saíram (disable/archive/logout terminal).
      for (const [id, h] of ativos) {
        if (!querSet.has(id)) { h.parar(); ativos.delete(id); }
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: async () => { for (const h of ativos.values()) h.parar(); } };
}
```

> `intervaloMs` ~2–3 s em dev (latência aceitável do QR aparecer). PROD: trocar o poll por `LISTEN chip_runtime` / sinal do `connect` — **`// WIRE-PROD`**.

### O pareamento fake automático
`FakeTransport.connect()` **já** faz QR→open→groups (`fake.ts:141-155`), **desde que** receba `fakeConfig` com `qr_antes_de_abrir:true` e `grupos:[...]`. Hoje `iniciarChip` **não passa `fakeConfig`** → corrigir `iniciarChip` (`apps/workers/src/index.ts:113`):

```ts
const kind = (process.env.TRANSPORT ?? "fake") as "fake" | "baileys";
const transport = criarTransporte({
  authStore: criarAuthStore(chipId, keys),
  config: { jitter_min_ms: 1000, jitter_max_ms: 5000 },
  leaseGuard, chip_id: chipId as never, echoGuard,
  kind,
  ...(kind === "fake" ? { fakeConfig: fakeConfigDev(chipId) } : {}),
});

// fakeConfigDev: QR fake → open(telefone fake) → grupos fake (discovery).
function fakeConfigDev(chipId: ChipId): FakeConfig {
  return {
    telefone: `55119${chipId.slice(0, 8)}`,
    qr_antes_de_abrir: true,                 // emite onQr antes do onOpen
    grupos: [
      { jid: `fake-grupo-1@g.us` as Jid, subject: "Grupo Fake 1" },
      { jid: `fake-grupo-2@g.us` as Jid, subject: "Grupo Fake 2" },
    ],
  };
}
```

Sequência efetiva no boot do runner (já é o que `sessao.iniciar()`→`transport.connect()` dispara, `sessao.ts:107-114`):

```
iniciarChip → sessao.iniciar() → transport.connect()
  → onQr   → SessaoChip.onQr   → setEstado("qr_pendente") + publicarQr(qr)
  → onOpen → SessaoChip.onOpen → setEstado("aberto", telefone) + acordarConsumo()
  → onGroups → reconciliarMembership(grupos) → atribuidor.recalcular + raias
```

Cada transição já persiste (`persistirEstado`) **e** deve publicar no `bus` (§3). Em dev o pareamento é instantâneo (síncrono dentro de `connect()`); o front que abriu `/stream/chips/:id/session` antes do connect vê `qr` → `open` em sequência.

> **Detalhe de corrida**: o supervisor sobe o runner *depois* do `connect` ter marcado `qr_pendente`. O `connect()` síncrono do fake já terá emitido `open` antes do front assinar? Em dev, abrir o stream e *depois* clicar "conectar" evita a corrida. Para robustez, `publicarQr` pode reemitir o último QR a quem assina tarde (cache de 1 evento por chip no publicador — **opcional**, `// WIRE-RUNTIME` leve).

---

## 3) TRANSPORT → SSE + INGESTÃO

### A ponte: `PublicadorSse`
Os callbacks da `SessaoChip` hoje só fazem `console.log` (`apps/workers/src/index.ts:161-169`). Substituí-los por chamadas a um publicador injetado, que é o **único ponto** que conhece `bus`+`Topicos`:

```ts
// contrato fino — workers dependem disto, não de @divulga/api.
export interface PublicadorSse {
  sessao(chipId: string, evento: "qr"|"open"|"logged_out"|"estacionado", dados: unknown): void;
  saldo(chipId: string, restante: number, dia: string): void;
  disparoTerminal(disparoId: string, grupoId: string, status: "entregue"|"nao_entregue"): void;
}
```

```ts
// apps/api/src/dev.ts — implementação concreta sobre o bus.
function criarPublicadorSse(bus: SseBus): PublicadorSse {
  return {
    sessao(chipId, evento, dados) {
      bus.publicar(Topicos.chipSession(chipId), evento, dados);   // /stream/chips/:id/session
      bus.publicar(Topicos.chipsTodos(), "sessao", { chipId, evento, dados }); // /stream/chips
    },
    saldo(chipId, restante, dia) {
      bus.publicar(Topicos.chipsTodos(), "saldo", { chipId, restante, dia });
    },
    disparoTerminal(disparoId, grupoId, status) {
      bus.publicar(Topicos.disparo(disparoId), "grupo", { grupoId, status });
    },
  };
}
```

### Fiação na `SessaoChip` (callbacks → publicador)
Em `iniciarChip`, trocar os logs por:

| callback `SessaoChipDeps` | publica |
|---|---|
| `publicarQr(qr)` | `pub.sessao(chipId, "qr", { qr })` (+ persiste `qr_pendente`, já feito) |
| `acordarConsumo()` (chamado no `onOpen`) | `pub.sessao(chipId, "open", { telefone })` |
| `descartarCredencial(e)` (logout terminal) | `pub.sessao(chipId, "logged_out", e)` |
| `notificar("chip_estacionado")` | `pub.sessao(chipId, "estacionado", {})` |

`onLoggedOut`/`onOpen` já roteiam tudo isso dentro da `SessaoChip` (`sessao.ts:126-208`) — só os callbacks mudam de `console.log` p/ `pub.*`. **Nada na máquina de estados muda.**

### Saldo → tópico `saldo`
O débito vive no seam atômico `despacharNaTx` (chamado pelo `ChipRunner` em `runner.ts:124`). O ponto natural de publicar é **logo após o ack** no `ChipRunner.enviar` (`runner.ts:155-162`) — mas o runner é domínio puro e não conhece `bus`. Duas opções:

- **(escolhida, mínima)** após `cadencia.registrarEnvio` o runner expõe um hook opcional `onEnvioOk?(chipId, dia)`; `iniciarChip` o liga a `pub.saldo(chipId, await saldoRestante(...), dia)`. Adicionar `onEnvioOk?` a `ChipRunnerDeps` (`runner.ts:30`) — um callback aditivo, sem tocar a lógica.
- alternativa PROD: trigger no `saldo_diario` → NOTIFY (`// WIRE-PROD`).

### `onInbound` → pipeline de ingestão
`FakeTransport` não chama `onInbound` sozinho — é dirigido por `simularInbound` (`fake.ts:230`). A `SessaoChip` **não** liga `onInbound` (ela só liga qr/open/groups/loggedOut, `sessao.ts:109-112`). Logo, a fiação de ingestão é **separada**, feita em `iniciarChip`:

```ts
transport.onInbound((e) => void onInbound(ingestaoDeps, mapInbound(e, chipId)));
```

onde `ingestaoDeps` (`IngestaoDeps`, `ingestao.ts:43`) monta: `db`, `carregarCampanhaPorGrupoEntrada` (query Prisma), `aplicarReact` (→ `transport.react`), `ehEco` (→ `echoGuard.ehNosso`). Em dev, um endpoint/driver chama `transport.simularInbound(...)` p/ exercitar. Em prod o Baileys chama `onInbound` real.

### `onGroups` → reconciliação
Já ligado pela `SessaoChip` → `reconciliarMembership` (`apps/workers/src/index.ts:138`), que faz upsert grupo+chip_grupo, `atribuidor.recalcular` e atualiza `raias`. **Pronto**, só herda do refactor acima.

### Status de disparo (N/M) → tópico `disparo`
Fonte = `Fila.onTerminal(cb)` (`types.ts:173`). Registrar **uma vez por processo** (singleton, no `iniciarOrquestracao`, não por chip):

```ts
const fila = criarFila({ db: prisma });
fila.onTerminal((f) => {
  // f traz id_pedido + terminal; resolver disparoId via batch_id do pedido.
  // batch_id === disparo_id p/ origem disparo_rapido (disparo.ts:85).
  // mapear terminal "entregue"/"nao_entregue" → status por grupo.
  void resolverEpublicarDisparo(prisma, pub, f);
});
```

`resolverEpublicarDisparo`: lê `pedido.batch_id`+`grupo_id`, e se `origem=disparo_rapido` chama `pub.disparoTerminal(batchId, grupoId, status)`. O front em `/stream/disparos/:id` recebe `grupo {grupoId,status}` e agrega N/M no cliente (a web já mostra "enviando N/M" — `disparo-rapido.md:30`). Opcional: o publicador agrega e emite também `progresso {n,m}`/`fim`.

---

## 4) OS LOOPS — boot, shutdown gracioso (AbortSignal)

### `iniciarOrquestracao` (novo export de `@divulga/workers`)
Refina o `main()` atual (`apps/workers/src/index.ts:279`): em vez de rodar direto, vira função que recebe `sinal` + `publicador` e devolve `{parar}`. O `main()` antigo passa a só chamá-la com um `AbortController` próprio + um publicador no-op (quando o worker roda sozinho em prod, sem SSE local — `// WIRE-PROD`: nesse caso o publicador é o adaptador Redis).

```ts
export async function iniciarOrquestracao(opts: {
  sinal: AbortSignal; publicador: PublicadorSse;
}): Promise<{ parar: () => Promise<void> }> {
  const contaId = CONTA_PADRAO;
  const conta = await prisma.conta.findUnique({ where: { id: contaId } });
  const fusoConta = conta?.fuso ?? "America/Sao_Paulo";
  const keys = keyProviderFromEnv();
  const { sinal, publicador } = opts;

  // ORDEM DE BOOT (deps ↓):
  // 1. RELAY  — outbox→fila. Sobe 1º: pedidos já gravados pela api fluem p/ a fila.
  const pararRelay = iniciarRelayOutbox({ contaId, intervaloMs: 1_000 });

  // 2. FEEDBACK de disparo — registra onTerminal ANTES de qualquer envio.
  const pararFeedback = iniciarFeedbackDisparo({ contaId, publicador });

  // 3. REAPER — recupera leases órfãos / fecha incertos. Independe dos runners.
  iniciarReaper({ contaId, fusoConta, intervaloMs: 5_000, sinal });

  // 4. SUPERVISOR de chips — sobe/derruba ChipRunners (que rodam consumo+cadência+
  //    sessão+heartbeat). Por último: depende de relay (fila cheia) e feedback.
  const sup = iniciarSupervisorChips({
    contaId, fusoConta, keys, intervaloMs: 2_500, sinal, publicador,
  });

  return {
    parar: async () => {
      // sinal.abort() já está disparado pelo dev.ts; aqui garante a ordem inversa.
      await sup.parar();          // para consumo: runners + sessões + heartbeats
      pararFeedback();            // desliga onTerminal
      pararRelay();               // por fim o relay (nada mais deposita)
    },
  };
}
```

### Tabela de loops e seu desligamento

| loop | cadência | sobe via | desce via |
|---|---|---|---|
| **relay** (`drenarOutbox` por tick) | `setInterval` 1 s | `iniciarRelayOutbox` (`workers/index.ts:261`) | função de parada retornada (`relay.ts:106`) — **bug atual**: `iniciarRelayOutbox` ignora `sinal`; passar a propagar `parado` ou ligar `sinal.addEventListener("abort", parar)` |
| **reaper** (`tick` periódico) | `while(!sinal.aborted)` 5 s | `iniciarReaper` (`workers/index.ts:238`) | já respeita `sinal.aborted` (`workers/index.ts:247`) ✓ |
| **atribuidor** (em mudança durável) | event-driven (debounce) | hoje chamado *inline* em `reconciliarMembership` (`workers/index.ts:158`) | sem loop próprio — vive junto da `SessaoChip`; descer = parar a sessão. PROD: extrair p/ singleton com fila de invalidação debounced (**`// WIRE-PROD`**) |
| **chip runner** (consumo c/ cadência) | `while(!sinal.aborted)` (`runner.ts:86`) | `iniciarChip`→`runner.run(sinal)` (`workers/index.ts:221`) | `sinal.abort()` encerra o `while`; `handle.parar()` desliga `heartbeat`+`sessao` (`workers/index.ts:228`) ✓ |
| **heartbeat de raia** | interno | `heartbeat.iniciar()` (`workers/index.ts:220`) | `heartbeat.parar()` em `handle.parar()` ✓ |
| **supervisor de chips** | `while(!sinal.aborted)` 2.5 s | novo, §2 | `sinal.abort()` + `sup.parar()` derruba todos os handles |
| **feedback disparo** | event (`onTerminal`) | novo, §3 | `Unsubscribe` de `onTerminal` |

### Shutdown gracioso (um `AbortController` raiz)
- `dev.ts` detém o `AbortController` **raiz**; `SIGINT/SIGTERM` → `ac.abort()` → todos os `while(!sinal.aborted)` e os `sleep` cancelam (o `defaultSleep` do runner já escuta `abort`, `runner.ts:58-68`). Depois `orq.parar()` (ordem inversa) e `app.close()`.
- O `ChipRunner.run` sai do loop no próximo gate; um envio **em andamento** completa (não há cancelamento mid-send — correto: send é idempotente por `messageId`, retomável).
- **Faltas a corrigir** p/ o shutdown ser limpo: (a) `iniciarRelayOutbox` aceitar/observar `sinal`; (b) `iniciarChip` aceitar `publicador` e ligar os callbacks; (c) `main()` passar `sinal` real (hoje cria um `AbortController().signal` que **nunca** aborta — `workers/index.ts:284`).

---

## Ordem de boot (resumo executável)

```
dev.ts
 1. bus = new SseBus()                         // 1 instância compartilhada
 2. ac  = new AbortController()
 3. app = createServer({ bus }); app.listen()  // SSE handlers ligados ao bus
 4. iniciarOrquestracao({ sinal: ac.signal, publicador: criarPublicadorSse(bus) })
      a. relay (outbox→fila)
      b. feedback disparo (fila.onTerminal → pub.disparoTerminal)
      c. reaper
      d. supervisor de chips
           └─ por chip que pede runner: iniciarChip
                ├─ criarTransporte({ kind, fakeConfig })   // FIX: passar fakeConfig
                ├─ sessao.iniciar() → connect()
                │     → onQr → pub.sessao(qr)   → /stream/chips/:id/session
                │     → onOpen → pub.sessao(open) + pub.saldo
                │     → onGroups → reconciliar + atribuidor.recalcular
                ├─ heartbeat.iniciar()
                ├─ transport.onInbound → onInbound(ingestaoDeps)
                └─ runner.run(sinal)            // consumo c/ cadência+jitter
 5. SIGINT/SIGTERM → ac.abort() → orq.parar() (ordem inversa) → app.close()
```

---

## Arquivos a tocar (todos escrita, sem install/docker)

1. **`apps/api/src/dev.ts`** (novo) — entry all-in-one; cria `SseBus`, `AbortController`, `criarPublicadorSse`, chama `iniciarOrquestracao`.
2. **`apps/api/package.json`** — `"dev": "tsx watch src/dev.ts"`; dep `"@divulga/workers": "workspace:*"`.
3. **`apps/workers/src/index.ts`** — (a) `iniciarChip`: passar `kind`+`fakeConfig` (corrige o throw da factory) e aceitar `publicador`, ligando os callbacks da `SessaoChip` a `pub.*`; (b) novo `iniciarSupervisorChips`; (c) novo `iniciarFeedbackDisparo` (`fila.onTerminal`); (d) `iniciarOrquestracao` (refina `main`); (e) `iniciarRelayOutbox`/`main` honrarem `sinal`.
4. **`packages/domain/src/chips/runner.ts`** — `ChipRunnerDeps.onEnvioOk?(chipId, dia)` opcional (publicação de saldo), aditivo.
5. **(PROD, marcar `// WIRE-PROD`, não implementar)** `SseBusRedis` em `sse.ts`; supervisor por `LISTEN/NOTIFY`; atribuidor singleton debounced; publicador Redis no worker standalone.

### Contrato `PublicadorSse`
Definir em `@divulga/workers` (ou `@divulga/contracts`) p/ o worker **não** importar `@divulga/api`. A api implementa-o sobre `bus`+`Topicos`. Mantém a dependência num sentido só (api→workers em dev), espelhando a regra do `factory.ts`/`transport`.

### Riscos/decisões já resolvidos pelo design
- **Bug do fake sem `fakeConfig`**: corrigido em `iniciarChip` (`#3`) — sem isso o runner lança no boot.
- **`sinal` morto no `main()`**: substituído pelo `AbortController` raiz do `dev.ts`.
- **Corrida QR vs assinatura tardia**: mitigável com cache de 1 evento por chip no publicador (opcional).
- **Atribuidor inline**: aceitável em dev (roda dentro de `reconciliarMembership`); extração p/ singleton fica como `// WIRE-PROD`.

# impl

All green. The runtime orchestration is fully wired, typechecks clean across the monorepo, and the e2e proves the pipeline end-to-end.

## Summary

### Arquivos criados
- **`apps/api/src/dev.ts`** — entry DEV all-in-one. Cria UMA instância de `SseBus` + `AbortController` raiz, sobe Fastify (`createServer({bus})`), depois `iniciarOrquestracao({sinal, publicador: criarPublicadorSse(bus)})`. `criarPublicadorSse` é a ponte fina `PublicadorSse → bus.publicar(Topicos.*)` (único ponto que conhece `bus`+`Topicos`). SIGINT/SIGTERM → `ac.abort()` → `orq.parar()` (ordem inversa) → `app.close()`. PROD (split + `SseBusRedis`) marcado `// WIRE-PROD`.
- **`apps/workers/vitest.config.ts`** — config de integração serializada (single fork), timeouts de 30s.
- **`apps/workers/src/orquestracao.e2e.test.ts`** — o e2e fake/fake contra o Postgres real.

### Arquivos alterados
- **`apps/workers/src/index.ts`** — reescrito/refinado: exporta o contrato `PublicadorSse` (+ `PUBLICADOR_NOOP`) no próprio pacote (dependência num sentido só: api→workers); `iniciarChip` agora passa `kind`+`fakeConfig` (corrige o throw da factory p/ kind=fake) e liga os callbacks da `SessaoChip` ao publicador (`qr`/`open`/`logged_out`/`estacionado` + saldo via novo `onEnvioOk`); novos `iniciarSupervisorChips` (poll do DB por `estado:ativo` OU `qr_pendente`), `iniciarFeedbackDisparo` (`fila.onTerminal` → resolve grupoId pelo pedido → `pub.disparoTerminal`) e `iniciarOrquestracao` (boot relay→feedback→reaper→supervisor com 1 `AbortSignal` + 1 **`Fila` compartilhada** + 1 publicador; `parar()` em ordem inversa). `iniciarRelayOutbox`/`iniciarReaper` agora honram o `sinal`. `main()` standalone usa um `AbortController` real (antes o sinal nunca abortava).
- **`packages/domain/src/chips/runner.ts`** — `ChipRunnerDeps.onEnvioOk?(chipId)` opcional/aditivo, chamado pós-ack (publica saldo ao vivo; no-op se não fiado).
- **`apps/api/package.json`** — `"dev": "tsx watch src/dev.ts"` (+ `dev:api` p/ o entry só-api); deps `@divulga/workers` e `@divulga/transport`.
- **`apps/api/tsconfig.json`** — referência a `../workers`.
- **`apps/workers/package.json`** — `types`+`exports` (p/ a api importar `@divulga/workers`).
- Symlinks pnpm criados à mão (sem `pnpm install`): `apps/api/node_modules/@divulga/{workers,transport}`.

**Decisão de design chave:** `Fila.onTerminal` é in-memory por instância, então o ack do `ChipRunner` e o listener de feedback de disparo precisam compartilhar a **mesma** `Fila` — por isso `iniciarOrquestracao` cria uma e a injeta em todos os loops (antes cada `iniciarChip`/relay/reaper criava a sua, e o feedback nunca dispararia).

### Como rodar o all-in-one
```
docker compose up -d            # Postgres + Redis (já no ar)
pnpm --filter @divulga/api dev  # = tsx watch src/dev.ts → api + loops, SseBus compartilhado, TRANSPORT=fake
```
Os chips `ativo`/`qr_pendente` sobem via supervisor; o FakeTransport emite onQr→onOpen→onGroups automático (pareamento simulado). Worker standalone (sem SSE local, publicador no-op): `pnpm --filter @divulga/workers dev`.

### O que o teste e2e cobre
Orquestra `@divulga/*` (não reimplementa) e prova ponta-a-ponta:
- **(a)** `iniciarChip` (fake, 1 grupo) → `SessaoChip` chega a `aberto` via onOpen (`operavel()===true`, `chip.estadoSessao="aberto"`, telefone gravado), borda vê `qr`→`open`, grupos reconciliados (discovery → `atribuidor.recalcular` → `chip_preferido_id` = chip → raia);
- **(b)** `dispararRapido` p/ o grupo descoberto → `aceitos===1`, 1 linha em `outbox` + `pedido`;
- **(c)** `drenarOutbox` → `entregues===1`, `outbox.entregueAFila=true` (pedido na fila);
- **(d)** o loop de fundo do `ChipRunner` reserva + despacho atômico + fake send + ack;
- **(e)** asserta: `pedido.estado="entregue"`; `despacho` gravado (`chipId`, `sendChamado` e `ackRecebido` true); `saldo_diario.consumido===1` (débito); e o **N/M (1/1)** exposto pela borda — `PublicadorSse.disparoTerminal(disparoId, grupoId, "entregue")` mais o `saldo` ao vivo pós-ack.

Verificação: `tsc -b` limpo no monorepo; e2e passa; suites de `chips` (50), `queue` (22), `producers` (49) e smoke da `api` (3) seguem verdes.