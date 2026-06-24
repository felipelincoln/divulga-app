# design

I have everything needed. The `ChipGrupo.isAdmin` flag exists but I should confirm it's never set anywhere (the reconciliarMembership in workers only sets `participa: true`). I have confirmed that. Let me produce the design.

---

# Design acionável — Roteador de convite REAL (A17 / C14a / C14b / dev wiring)

## Achados de base (confirmados no código)

- `Roteador` (`packages/domain/src/roteador/roteador.ts`) está **completo e testado**: reserva otimista (`reservarMelhorGrupo` com `FOR UPDATE SKIP LOCKED` + decremento), re-rota (`excluidos` loop), `reconciliarEspaco`, `obterInviteCode` (lê cache `grupo_invite_cache`, fallback `transporte.lerInviteCode`, marca tombstone `valido=false`), `registrarClique`. **Nunca instanciado fora de testes.**
- O redirector usa `conviteAdapter().escolherConvite` (`apps/redirector/src/adapters.ts:72`) — `findMany` read-only ordenado por `espacoEstimado desc`, **sem decremento, sem reserva**. O handler de domínio `registrarCliqueConvite` (`packages/domain/src/redirect/clique.ts:96`) é a borda pura atual.
- `grupo_invite_cache` (schema `:1197`) existe mas **ninguém popula** (`grep` por `grupoInviteCache.upsert/create` só acha o próprio Roteador).
- `LeitorConviteTransporte` (`tipos.ts:65`) **não tem impl** — `lerInviteCode` / `lerContagemMembros`.
- `BaileysTransport` (`packages/transport/src/baileys.ts:405`) tem `this.sock: WASocket` e `this.aberto`. O sock Baileys expõe `groupInviteCode(jid)` e `groupMetadata(jid)`. Discovery já usa `sock.groupFetchAllParticipating()` (`:697`) — mesmo padrão.
- `ChipGrupo.isAdmin` (schema `:448`) **já existe** mas `reconciliarMembership` no worker (`apps/workers/src/index.ts:419`) só grava `participa:true` — **nunca seta `isAdmin`**. É um gap a preencher em C14a.
- O registry de chips vivos: `RegistryChips` (`apps/workers/src/index.ts:257`) → `transporteDe(chipId): Transport | null`, `todos()`, `handle(chipId)`. É como o admin é resolvido p/ um transporte vivo.
- **Dev:** `apps/api/src/dev.ts` sobe Fastify + `iniciarOrquestracao` (loops) no mesmo heap, mas **não** sobe o redirector. `apps/redirector` é app separado (`src/index.ts`, porta 8080). O e2e de convite hoje não tem redirector no all-in-one.

---

## 1) A17 — LEITURAS DE GRUPO no BaileysTransport

**Onde pluga:** novo port no contrato + métodos na `BaileysTransport`. NÃO no `interface Transport` principal (mantém o transporte de envio burro/coeso); criar um port irmão `LeitorGrupoTransport` que o `BaileysTransport` também cumpre — espelha como `LeitorConviteTransporte` já é um port à parte no domínio.

**Adicionar em `packages/contracts/src/transport.ts`:**
```ts
/** Metadata de grupo lida via chip ADMIN (groupMetadata). */
export interface GrupoMetadata {
  jid: Jid;
  /** Contagem de membros atual (participants.length). */
  membros: number;
  /** true se ESTE número é admin/superadmin no grupo. */
  souAdmin: boolean;
  /** announce:true = só admin posta (revalidação pré-send / Direção). */
  somenteAdmin: boolean;
}

/**
 * Leituras de grupo p/ o roteador de convite. Só o chip ADMIN do grupo
 * obtém invite code; chip não-admin REJEITA (NotAdmin) — o roteador trata
 * como inelegível. Port irmão do Transport (mesma impl Baileys o cumpre).
 */
export interface LeitorGrupoTransport {
  /** sock.groupInviteCode(jid). Rejeita NotConnected/NotAdmin/SemCodigo. */
  lerCodigoConvite(jid: Jid): Promise<string>;
  /** sock.groupMetadata(jid) → contagem + flags. Rejeita NotConnected. */
  lerMetadataGrupo(jid: Jid): Promise<GrupoMetadata>;
}
```

**Implementar em `BaileysTransport` (`packages/transport/src/baileys.ts`), seguindo o padrão de `descobrirGrupos`/`send`:**
```ts
async lerMetadataGrupo(jid: Jid): Promise<GrupoMetadata> {
  if (!this.aberto || !this.sock || this.terminouTerminal)
    throw this.erro("NotConnected", "socket não está open");
  const md = await this.sock.groupMetadata(jid as string);   // GroupMetadata
  const meuLid = this.sock.user?.id;                          // jid do número
  const eu = md.participants.find(p => areJidsSameUser(p.id, meuLid));
  const souAdmin = eu?.admin === "admin" || eu?.admin === "superadmin";
  return {
    jid,
    membros: md.participants.length,
    souAdmin,
    somenteAdmin: md.announce === true,
  };
}

async lerCodigoConvite(jid: Jid): Promise<string> {
  if (!this.aberto || !this.sock || this.terminouTerminal)
    throw this.erro("NotConnected", "socket não está open");
  // groupInviteCode SÓ funciona p/ admin — Baileys rejeita p/ não-admin.
  // Deixamos o erro cru subir; o chamador (C14a) trata como "este chip não serve".
  const code = await this.sock.groupInviteCode(jid as string);  // string | undefined
  if (!code) throw this.erro("SemCodigo", "groupInviteCode vazio");  // WIRE-PROD: confirmar
  return code;
}
```
Notas:
- `souAdmin` por `md.participants[].admin` é a forma robusta (independe do flag persistido). `// WIRE-PROD`: validar o shape de `admin` ("admin"|"superadmin"|null) contra a versão pinada da lib (mesma ressalva versão-sensível de integracao-zap.md §Gaps).
- Adicionar `SemCodigo`/`NotAdmin` ao enum `SendErro` ou a um enum próprio de leitura.
- Exportar `LeitorGrupoTransport`/`GrupoMetadata` no barrel de contracts e re-exportar em `@divulga/transport`.

---

## 2) C14a — POPULAR invite-cache (scheduler no worker)

**Onde pluga:** novo loop `iniciarSchedulerInviteCache` em `apps/workers/src/index.ts`, irmão de `iniciarHealthCheckShopee`/`iniciarSchedulerComissao`, ligado dentro de `iniciarOrquestracao` (passo ~9), recebendo o `registry: RegistryChips` do supervisor (igual rampa/reset).

**Assinatura:**
```ts
export function iniciarSchedulerInviteCache(opts: {
  contaId: string;
  intervaloMs: number;            // tick ~5min (debounce real é por-grupo via TTL)
  inviteTtlMs?: number;           // default 24h (revalida code)
  membrosTtlMs?: number;          // default 5min (revalida contagem)
  sinal: AbortSignal;
  registryChips: RegistryChips;
}): { parar: () => void }
```

**Lógica do `tick` (best-effort, por grupo):**
1. **Universo:** grupos que algum `convite_link_grupo` referencia (só esses importam p/ o roteador) E `grupo.estado='ativo'` E `membership NOT IN ('saiu','inelegivel')`:
   ```ts
   const grupos = await prisma.grupo.findMany({
     where: { contaId, estado: "ativo", conviteLinkGrupos: { some: {} } },
     select: { id: true, jid: true, inviteCache: { select: { lidoEm: true, valido: true } },
               membrosCountLidoEm: true },
   });
   ```
2. **Debounce/TTL por grupo:** pula se `inviteCache.valido && inviteCache.lidoEm >= now-inviteTtlMs` E `membrosCountLidoEm >= now-membrosTtlMs`. (Evita martelar `groupMetadata` — anti-ban: leitura também é tráfego de socket.)
3. **Resolver chip admin vivo** (ver “resolução do admin” abaixo) → se nenhum, marca `membership='grupo_sem_chip_admin'`/cache `valido=false` (tombstone) e emite notif `grupo_sem_chip_admin` (enum já existe, schema `:228`); continua.
4. **Ler via transporte admin:**
   ```ts
   const md = await leitor.lerMetadataGrupo(jid);
   if (!md.souAdmin) { /* tenta próximo chip admin candidato; senão tombstone */ }
   const code = await leitor.lerCodigoConvite(jid);
   ```
5. **Gravar (withConta):**
   - `grupoInviteCache.upsert({ inviteCode: code, lidoEm: now, valido: true })`
   - `grupo.update({ membrosCount: md.membros, membrosCountLidoEm: now })`
   - **espaço estimado:** chamar `roteador.reconciliarEspaco(contaId, conviteLinkId)` para cada link que serve o grupo — OU inline o `UPDATE convite_link_grupo SET espaco_estimado = max(0, limite - membrosCount)` p/ os links desse grupo. Reusar `Roteador.reconciliarEspaco` é o caminho limpo (ele já filtra por `membrosCountLidoEm` fresco e é idempotente). Instanciar UM `Roteador` no scheduler com o mesmo `LeitorConviteTransporte` (item 3).
6. Erros por grupo isolados em try/catch (um grupo quebrado não trava o tick); honra `AbortSignal`.

**Resolução do chip admin (registry):**
```ts
async function resolverLeitorAdmin(
  contaId: string, grupoId: string, registry: RegistryChips
): Promise<LeitorGrupoTransport | null> {
  // chips marcados admin no grupo, com runner VIVO e socket operável
  const cands = await prisma.chipGrupo.findMany({
    where: { grupoId, isAdmin: true, podeEnviar: true },
    select: { chipId: true },
  });
  for (const { chipId } of cands) {
    const t = registry.transporteDe(chipId);          // Transport vivo
    if (t && isLeitorGrupo(t)) return t as LeitorGrupoTransport;  // BaileysTransport cumpre ambos
  }
  return null;
}
```
- `BaileysTransport` cumpre `Transport` E `LeitorGrupoTransport` — `registry.transporteDe` devolve o mesmo objeto; basta um type-guard (`"lerCodigoConvite" in t`) ou estreitar o tipo de `RegistryChips.transporteDe` p/ `Transport & LeitorGrupoTransport`.
- **Preencher `isAdmin`** (gap atual): no `tick`, quando `lerMetadataGrupo` devolve `souAdmin`, gravar `chipGrupo.update({ isAdmin: md.souAdmin })` p/ esse (chip,grupo). Assim a `falhasMembership`/`isAdmin` ficam vivas a partir da leitura real, em vez de depender de `reconciliarMembership` (que hoje nunca seta). Bootstrap: na 1ª passada sem `isAdmin` conhecido, iterar os chips que `participa:true` no grupo e testar `souAdmin` via `lerMetadataGrupo` até achar um admin.

**`LeitorConviteTransporte` (port do domínio) — impl no worker** que casa o domínio ao registry:
```ts
function criarLeitorConvite(contaId: string, registry: RegistryChips): LeitorConviteTransporte {
  return {
    async lerInviteCode(grupoId) {
      const { jid } = await prisma.grupo.findUniqueOrThrow({ where: { id: grupoId }, select: { jid: true }});
      const leitor = await resolverLeitorAdmin(contaId, grupoId, registry);
      if (!leitor) throw new Error("sem chip admin vivo");   // → roteador marca inelegível
      const md = await leitor.lerMetadataGrupo(jid as Jid);
      if (!md.souAdmin) throw new Error("chip não-admin");
      return leitor.lerCodigoConvite(jid as Jid);
    },
    async lerContagemMembros(grupoId) {
      const { jid } = await prisma.grupo.findUniqueOrThrow({ where: { id: grupoId }, select: { jid: true }});
      const leitor = await resolverLeitorAdmin(contaId, grupoId, registry);
      if (!leitor) throw new Error("sem chip admin vivo");
      return (await leitor.lerMetadataGrupo(jid as Jid)).membros;
    },
  };
}
```

---

## 3) C14b — ROTEADOR no REDIRECTOR

**Problema:** o roteador faz reserva otimista com `transporte.lerInviteCode` (que exige chip admin VIVO). Mas o redirector é um processo público stateless (`apps/redirector`), **sem registry de chips vivos** — não pode abrir sockets Baileys. Por isso o roteador no redirector deve operar **só sobre o cache** (`grupo_invite_cache` populado por C14a), nunca chamar transporte ao vivo.

**Decisão:** instanciar o `Roteador` REAL no redirector com um `LeitorConviteTransporte` **cache-only** (sem chip admin no processo público):
```ts
// adapters.ts — leitor que NÃO fala com zap (redirector é público, sem registry).
const leitorCacheOnly: LeitorConviteTransporte = {
  async lerInviteCode() { throw new Error("redirector é cache-only"); },  // força inelegível
  async lerContagemMembros() { throw new Error("redirector é cache-only"); },
};
```
Como `Roteador.obterInviteCode` usa o cache primeiro e só cai no transporte quando o cache está ausente/expirado/inválido, com `inviteTtlMs` alinhado ao TTL do scheduler C14a (24h) o caminho do clique normalmente acerta o cache e nunca chama o leitor. Quando o cache falha, o `lerInviteCode` rejeita → o grupo é excluído da rodada e re-rota (comportamento correto: grupo sem code fresco é inelegível até C14a repopular).

**Substituir o `escolherConvite` read-only por uma chamada ao Roteador.** Duas formas; a mais limpa preserva o handler puro `registrarCliqueConvite` e troca o `ConvitePort`:

**Opção escolhida — `conviteAdapter` delega ao Roteador, que já grava o clique.** Reescrever o `ConvitePort` p/ chamar `roteador.rotear` (que faz reserva otimista + decremento + re-rota + `registrarClique`). Como o `Roteador.rotear` já grava `convite_clique_evento` e devolve `DesfechoRoteamento`, o handler de domínio fica redundante p/ convite. Encaminhamento mais simples: o redirector chama o roteador direto na rota `/c/:convite_link`:

```ts
// adapters.ts
import { Roteador } from "@divulga/domain/roteador";

export function criarRoteador(db = prisma): Roteador {
  return new Roteador({
    db,
    transporte: leitorCacheOnly,    // cache-only no redirector
    inviteTtlMs: 24*60*60*1000,     // alinhado ao scheduler C14a
  });
}
```
```ts
// server.ts — rota /c já resolve a conta via roteador.rotear (que carrega o link)
const r = await roteador.rotear(/* contaId resolvido */ , convite_link, origem ?? null);
switch (r.tipo) {
  case "roteado":      return reply.header("cache-control","no-store").redirect(r.url, 302);
  case "sem_grupo":    return reply.header("cache-control","no-store").redirect(paginaEspera, 302);
  case "link_invalido":return reply.code(404).send({ erro: "nao_encontrado" });
}
```

**Atenção RLS (load-bearing):** `Roteador.rotear` recebe `contaId` e usa `withConta(contaId, ...)`. O redirector é público — o clicante não traz conta. Hoje `conviteAdapter.resolverLink` resolve a conta com **prisma cru** (sem `withConta`), conforme o comentário em `adapters.ts:1-11`. Então: **resolver a conta primeiro com prisma cru** (`conviteLink.findUnique → contaId,estado`), e só então chamar `roteador.rotear(contaId, ...)`. O `Roteador` por dentro abre `withConta(contaId)` corretamente p/ a reserva e o INSERT do clique. `// WIRE-PROD`: confirmar que a policy de `convite_link_grupo`/`grupo_invite_cache` permite o `SELECT ... FOR UPDATE` sob `app.conta_id=contaId` (a reserva otimista depende do row-lock funcionar sob RLS).

**`reconciliarEspaco` NÃO roda no redirector** (é fora-de-banda, dirigido pelo C14a no worker) — o redirector só decrementa. Isso preserva a reserva otimista exatamente como o docstring de `roteador.ts:192` exige.

---

## 4) Onde o redirector roda + dev wiring

**Hoje:** `apps/redirector` é app separado (Fastify próprio, porta `REDIRECTOR_PORT ?? 8080`). O dev all-in-one (`apps/api/src/dev.ts`) sobe **api + loops**, mas **não** o redirector. Logo o e2e de convite (clicar `/c/:slug` → 302) não tem servidor no all-in-one.

**Para o e2e de convite funcionar no dev**, duas opções (marcar a escolhida `// WIRE-PROD` onde diverge de prod):

- **(A) Montar o redirector no Fastify do dev** — em `apps/api/src/dev.ts`, depois de `createServer`, registrar as rotas `/c/*` e `/r/*` do redirector como plugin no mesmo `app` (ou `app.register`), no mesmo heap/porta 3000. Vantagem: o e2e fala só com `localhost:3000`. `// WIRE-PROD`: em prod o redirector é processo/replica própria (alto RPS, stateless, escala horizontal) — esse merge é **só dev**.
- **(B) Subir `apps/redirector` como 2º processo no dev** (script `pnpm --filter @divulga/redirector dev` em paralelo, porta 8080) e o front/e2e aponta `REDIRECTOR_BASE_URL=http://localhost:8080`. Mais fiel a prod, custa um processo a mais.

Recomendo **(A)** p/ o e2e (menor atrito, um endpoint), deixando o redirector standalone como o alvo de prod. Em ambos, o redirector precisa do banco populado por C14a — então o **worker (loops) tem de estar rodando** (já está, via `iniciarOrquestracao` no dev) p/ o `grupo_invite_cache` existir antes do clique. Sem C14a tendo rodado ao menos uma vez (chip admin online + leitura), todo clique cai em `sem_grupo` → página de espera (que é o comportamento honesto de “capacidade esgotada”, não um bug).

---

## Resumo dos pontos de plugue

| Item | Arquivo | Ação |
|---|---|---|
| A17 contrato | `packages/contracts/src/transport.ts` | + `LeitorGrupoTransport`, `GrupoMetadata` |
| A17 impl | `packages/transport/src/baileys.ts` (`BaileysTransport :405`) | + `lerCodigoConvite`, `lerMetadataGrupo` |
| C14a scheduler | `apps/workers/src/index.ts` | + `iniciarSchedulerInviteCache` (irmão de `iniciarHealthCheckShopee`), ligado em `iniciarOrquestracao :1152` |
| C14a admin resolve | `apps/workers/src/index.ts` (`RegistryChips :257`) | `resolverLeitorAdmin` via `registry.transporteDe` + `chipGrupo.isAdmin`; preencher `isAdmin` na leitura |
| C14a port domínio | worker | `criarLeitorConvite` cumprindo `LeitorConviteTransporte` |
| C14b roteador real | `apps/redirector/src/adapters.ts :72` | trocar `escolherConvite` read-only por `Roteador` (cache-only leitor) |
| C14b rota | `apps/redirector/src/server.ts :88` | rota `/c` chama `roteador.rotear` (conta resolvida via prisma cru, RLS por dentro) |
| dev wiring | `apps/api/src/dev.ts` | montar rotas do redirector no Fastify dev `// WIRE-PROD` (prod = processo próprio) |

**Gaps marcados `// WIRE-PROD`:** shape de `participant.admin` na versão pinada do Baileys; `groupInviteCode` vazio vs. erro; RLS sob `FOR UPDATE` no `convite_link_grupo`; redirector merge no dev é só-dev (prod = réplica própria). Notif `captacao_sem_grupo` continua deferida (já anotada em `roteador.ts:98` — falta o tipo no catálogo dos 12).

# impl

`tsc -b` is green (exit 0, 0 errors). All work complete.

## Resumo

`tsc -b` verde (0 erros). 20 testes do transport e 20 do domain/redirect passando, incluindo 8 testes PUROS novos.

### Arquivos

**A17 — leituras de grupo no transporte**
- `packages/contracts/src/enums.ts` — novo enum `GRUPO_LEITURA_ERRO` (NotConnected/NotAdmin/SemCodigo/ReadFailed) + schema/tipo.
- `packages/contracts/src/transport.ts` — novos `LeitorGrupoTransport`, `GrupoMetadata`, `GrupoLeituraErroResultado` (port irmão do `Transport`). `GrupoMetadata.jid` é o `Jid` manual de `ids.ts` (não o brand do Zod) p/ casar sem cast.
- `packages/transport/src/baileys.ts` — `BaileysTransport implements Transport, LeitorGrupoTransport`; novos métodos `lerMetadataGrupo` (groupMetadata → membros + souAdmin via participants + announce) e `lerCodigoConvite` (groupInviteCode, mapeia not-authorized→NotAdmin). Lógica núcleo extraída p/ helpers PUROS exportados `derivarSouAdmin` e `classificarErroConvite`.
- `packages/transport/src/index.ts` — re-exporta os tipos novos.
- `packages/transport/src/leitura-grupo.test.ts` — 8 testes puros (souAdmin: superadmin/admin/membro/ausente/sem-meuId; classificação de erro).

**C14a — scheduler que popula o invite-cache (worker)**
- `apps/workers/src/index.ts` — `iniciarSchedulerInviteCache` (irmão de `iniciarHealthCheckShopee`), ligado em `iniciarOrquestracao` (passo 9, ~5min) + teardown. Helpers: `isLeitorGrupo` (type-guard), `resolverLeitorAdmin` (chips `isAdmin` vivos; bootstrap pelos que `participa` testando souAdmin e **gravando `isAdmin`** — preenche o gap), `criarLeitorConvite` (cumpre `LeitorConviteTransporte` via registry). Tick: universo = grupos referenciados por algum link, ativos, ainda membros; debounce por TTL (invite 24h / membros 5min); lê via chip admin → upsert `grupo_invite_cache` + `grupo.membrosCount/membrosCountLidoEm`, reconcilia `espaco_estimado` via `Roteador.reconciliarEspaco`; sem chip admin → tombstone `valido=false` + notif `grupo_sem_chip_admin`; erros por-grupo isolados; honra `AbortSignal`.

**C14b — Roteador real no redirector**
- `apps/redirector/src/adapters.ts` — `criarRoteador` (cache-only: `leitorCacheOnly` sempre rejeita; `inviteTtlMs` 24h alinhado ao C14a) + `resolverContaDoLink` (prisma cru, sem withConta). Removido o `conviteAdapter` read-only (substituído).
- `apps/redirector/src/server.ts` — rota `/c` agora resolve a conta com prisma cru e chama `roteador.rotear(contaId, slug, origem)` (reserva otimista + re-rota + registro do clique por dentro, sob `withConta`). `ServerOpts.roteador` injetável p/ testes.

**Dev wiring**
- `package.json` — novo script `dev` que sobe `@divulga/api` (api + loops) e `@divulga/redirector` em paralelo (`pnpm --parallel`), sem novo dep nem install (opção B do design, fiel a prod).
- `apps/api/src/dev.ts` — documenta que o redirector roda como processo próprio (8080) e que o `grupo_invite_cache` é populado pelos loops C14a deste processo.

### O que ligou (fluxo de convite, fim-a-fim)
Worker (loops) → `iniciarSchedulerInviteCache` resolve um chip admin vivo pelo registry → BaileysTransport lê groupInviteCode/groupMetadata → grava `grupo_invite_cache` + membros + reconcilia espaço. Redirector (cache-only) → clique `/c/:slug` resolve a conta → `Roteador.rotear` faz reserva otimista atômica sobre o cache (sem falar com zap), re-rota se o grupo virou inelegível, registra o clique, e devolve 302 pro convite (ou página de espera em `sem_grupo`, 404 em `link_invalido`).

### Como testar
- Unit puro: `pnpm --filter @divulga/transport exec vitest run src/leitura-grupo.test.ts`.
- Build: `pnpm exec tsc -b` (0).
- E2E manual: `pnpm dev` (raiz) sobe api+loops e redirector. Com ≥1 chip admin online, o C14a popula o cache em ≤5min; então `GET http://localhost:8080/c/<slug>` → 302 `chat.whatsapp.com/<code>` (grupo menos cheio), cliques concorrentes distribuem via decremento. Sem cache populado ainda → 302 página de espera (`sem_grupo`). 

Gaps marcados `// WIRE-PROD` no código: shape de `participant.admin` e string de not-authorized na versão pinada do Baileys; RLS sob `SELECT ... FOR UPDATE` em `convite_link_grupo`/`grupo_invite_cache`; merge redirector é só-dev (prod = réplica própria). A notif `captacao_sem_grupo` segue deferida (sem tipo no catálogo, já anotado em `roteador.ts`).