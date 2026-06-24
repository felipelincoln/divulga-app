# design

`assinatura.js` is re-exported (`export * from "./assinatura.js"`), so `assinarRequisicao`, `MaterialAssinatura`, `Transporte`, `transporteFetch` are all reachable. I have a complete, grounded picture. Here is the actionable design.

---

# DESIGN — Conversão Shopee fim-a-fim (C7/C8/C9/C4/A15)

Tudo abaixo é **design**, não implementação. Assinaturas concretas + ponto exato de plug. Mantém `tsc` verde (sem `pnpm install`/migrations rodadas — onde há coluna nova marco a migration como passo separado).

## Estado atual confirmado (a doença)

- `acionar.ts:35` e `context.ts:96` chamam `criarShopeeDoEnv()` **sem `chavesConta`** → `criarRealShopeeClient` (real-client.ts:317-319) só monta `conta` quando `chavesConta && estado==="ativa"` → **`deps.shopee.conta` é sempre `undefined`** → pipeline.ts:156 cai no ramo genérico. `converterAfiliado=true` nunca gera link real.
- `config.ts:217-249` (healthCheck) só grava `healthCheckEm`; nunca decifra nem sonda → estado nunca sai de `sem_acesso` → mesmo cadastrando chaves, nunca vira `ativa`.
- `reconciliarComissao` (reconciliacao.ts:128) existe e é idempotente, mas **ninguém produz `RelatorioComissao`** nem o chama. `graphql.ts` não tem corpo de relatório.
- `tickGating` (fila.ts:519) promove 1 pedido por `rate_key` por tick, mas **não persiste a última liberação** → `intervalo_seg` é ignorado (a coluna existe no contrato `politica_disparo` mas órfã no gating).
- `baileys.ts:858` `montarConteudoWA` para card devolve só `{ text: content.texto }` → `previa` do Post é descartada.

---

## C7/C8 — Construir o `ClienteConta` REAL e injetar no pipeline

### 1. Nova fábrica das chaves da conta (decifrar + montar material) — `packages/shopee`

O `ClienteConta` real **já existe** (`RealConta`, real-client.ts:199). O que falta é (a) decifrar o `appSecretRef` e (b) fazer `criarShopeeDoEnv` aceitar isso por conta. Como `@divulga/crypto` não pode entrar em `@divulga/shopee` sem inverter a direção de deps, **a decifragem mora na borda** (api/workers, que já importam crypto) e o resultado (`ChavesConta` em claro) é passado para `criarShopeeDoEnv({ chavesConta, estadoChavesConta })` — que **já tem esses params** (from-env.ts:45-47). Logo C7 é fiação de borda, sem mexer no pacote shopee.

Novo helper de borda (sugiro `apps/api/src/shopee-conta.ts`, reusado por workers):

```ts
// apps/api/src/shopee-conta.ts
import { prisma, withConta } from "@divulga/db";
import { decrypt, keyProviderFromEnv } from "@divulga/crypto";
import type { EncryptedBlob } from "@divulga/crypto";
import { criarShopeeDoEnv, type ShopeeClient, type ChavesConta } from "@divulga/shopee";

/** Estado de vida da chave Shopee da conta (mapeia ChaveShopeeEstado do schema). */
type EstadoChave = "ativa" | "invalida" | "revogada" | "sem_acesso";

/** Decifra o appSecret de uma ChaveShopeeConta (em memória — nunca persistido/logado). */
export async function chavesContaDecifradas(
  contaId: string,
  client = prisma,
): Promise<{ chaves: ChavesConta; estado: EstadoChave } | null> {
  const row = await withConta(
    contaId,
    (tx) => tx.chaveShopeeConta.findFirst({
      where: { contaId },
      orderBy: { criadoEm: "desc" },
    }),
    client,
  );
  if (!row) return null;
  const blob = JSON.parse(row.appSecretRef) as EncryptedBlob;
  const appSecret = decrypt(blob, keyProviderFromEnv()).toString("utf8");
  return {
    chaves: { appId: row.appId, appSecret },
    estado: row.estado as EstadoChave,
  };
}

/**
 * Constrói o ShopeeClient REAL JÁ com as chaves da conta (quando existem e
 * estado=ativa, `conta` fica exposto → converterAfiliado gera link real).
 * Sem chaves / estado != ativa → fachada só-central (link genérico). MEMOIZA
 * por contaId num WeakMap/Map com TTL curto p/ não decifrar a cada link.
 */
export async function shopeeDaConta(contaId: string, client = prisma): Promise<ShopeeClient> {
  const cc = await chavesContaDecifradas(contaId, client);
  if (!cc) return criarShopeeDoEnv();
  return criarShopeeDoEnv({ chavesConta: cc.chaves, estadoChavesConta: cc.estado });
}
```

### 2. Plug nos producers

- **`acionar.ts:35`** — `depsPadrao` hoje força central-only. Trocar a montagem de deps por-conta:

```ts
// acionar.ts — depsPadrao deixa de ser síncrono "central only"; passa a aceitar o
// shopee já resolvido p/ a conta. acionarColagem resolve ANTES de processar:
export async function depsPadraoDaConta(contaId: string): Promise<PipelineDeps> {
  return { shopee: await shopeeDaConta(contaId), db: prisma };
}

export async function acionarColagem(contaId, campanhaId, linkCru, deps?) {
  const d = deps ?? await depsPadraoDaConta(contaId);   // ← chaves da conta injetadas
  const campanha = await carregarCampanhaSnapshot(contaId, campanhaId);
  if (!campanha) throw new Error(`campanha ${campanhaId} não encontrada`);
  return processarLink(d, { contaId: contaId as ContaId, campanha, linkCru });
}
```

  (idem `acionarDisparoRapido` — disparo rápido não converte, mas o shopee por-conta é inócuo ali.)

- **`apps/workers/src/index.ts:227`** — `criarPipelineDeps()` é chamado UMA vez por chip e fixa `criarShopeeDoEnv()` central-only. A ingestão (onInbound, index.ts:330-356) precisa do shopee **da conta**. Trocar `criarPipelineDeps()` por uma resolução por-conta no momento do inbound (ou memoizada por conta no boot do runner, com invalidação no health-check):

```ts
// no onInbound (index.ts:331): em vez de pipelineDeps fixo,
const deps = { ...(await depsShopeeDaConta(contaId)), db: prisma, notif: criarNotifPort(contaId) };
void onInbound({ ...deps, carregarCampanhaPorGrupoEntrada, ehEco, aplicarReact }, msg)
```

  Memoizar `shopeeDaConta(contaId)` num cache de processo (TTL ~60s ou invalidação por evento do health-check) para não decifrar/montar a cada mensagem.

### 3. `context.ts:96` (tRPC)

`createContext` é por-request síncrono e `criarDepsDominio` monta `shopee` uma vez no boot. A conversão não é usada por nenhum router de leitura — só pelos **acionadores** (que recebem deps próprias via `acionarColagem`). Recomendo: **deixar `ctx.shopee` como a fachada central** (leitura de produto/preview na UI), e fazer os acionadores resolverem `shopeeDaConta` por conta (acima). Assim o contexto não precisa decifrar segredo em toda request (princípio: secret só decifra quando vai assinar).

> Resultado: com chaves cadastradas + estado `ativa`, `deps.shopee.conta` deixa de ser `undefined`; pipeline.ts:159-181 executa `gerarLinkAfiliado` REAL (subId1=campanha, subId2=grupo, já cabeado), registra `subid_mapa`, cacheia o link.

---

## C8 — Health-check REAL (sonda assinada) — `config.ts:217-249` + `packages/shopee`

### 1. Novo método de sonda no pacote shopee

Adicionar uma **sonda barata assinada** que usa as chaves DA CONTA. A query mais barata e segura é uma `productOfferV2` trivial OU — melhor para validar credencial de conta — uma chamada que exige autenticação de afiliado. Como `productOfferV2` também funciona com central, para provar a **chave da conta** uso a mesma mecânica de assinatura com o material da conta. Assinatura nova em `real-client.ts` (ou um helper standalone em novo `health.ts`):

```ts
// packages/shopee/src/health.ts (novo)
import { assinarRequisicao, type MaterialAssinatura } from "./assinatura.js";
import { ENDPOINT_BR, codigoErro, ERRO_SEM_ACESSO, ERROS_INVALID_SIGN, type RespostaGraphQL } from "./graphql.js";
import type { Transporte } from "./real-client.js";
import type { ChavesConta } from "./types.js";

export type EstadoChaveSonda = "ativa" | "invalida" | "revogada" | "sem_acesso";

/** Body leve p/ sonda: query mínima que exige credencial válida da conta. */
export function bodyHealthProbe(): string {
  // VALIDAR-E2E: a query exata mais barata que falha com 10035 sem acesso e
  // 10020/10024 com assinatura/credencial inválida. shopeeOfferV2 com 1 item
  // conhecido OU um endpoint "self"/quota serve. Mantém o body fixo (assinável).
  return JSON.stringify({ query: `{shopeeOfferV2(page:0,limit:1){nodes{commissionRate}}}` });
}

/**
 * SONDA REAL assinada com as chaves DA CONTA. Deriva o estado real da credencial:
 *  - 200 + data            → "ativa";
 *  - 10035                 → "sem_acesso" (Open API não aprovada);
 *  - 10020/10024 (sign)    → "invalida" (assinatura/credencial recusada);
 *  - 5xx/rede              → null (transitório: NÃO rebaixa — mantém estado).
 */
export async function sondarChavesConta(
  chaves: ChavesConta,
  transporte: Transporte,
  agoraMs: number = Date.now(),
): Promise<EstadoChaveSonda | null> {
  const body = bodyHealthProbe();
  const material: MaterialAssinatura = chaves;
  const ass = assinarRequisicao(material, body, agoraMs);
  let resp;
  try {
    resp = await transporte(ENDPOINT_BR, ass.headers, ass.payload); // VALIDAR-E2E
  } catch { return null; }              // rede → transitório, não rebaixa
  if (resp.status >= 500) return null;  // 5xx → transitório
  const gql = resp.json as RespostaGraphQL<unknown>;
  const code = codigoErro(gql);
  if (code == null) return "ativa";
  if (code === ERRO_SEM_ACESSO) return "sem_acesso";
  if (ERROS_INVALID_SIGN.includes(code)) return "invalida";
  return "invalida";                    // demais códigos auth → invalida
}
```

Exportar de `index.ts`: `sondarChavesConta`, `bodyHealthProbe`, `EstadoChaveSonda`.

### 2. Plug no router `config.ts` healthCheck (substitui o `// WIRE-RUNTIME`)

```ts
healthCheck: publicProcedure.mutation(async ({ ctx }) => {
  const chave = await withConta(/* findFirst — como hoje */);
  if (!chave) throw new TRPCError({ code: "NOT_FOUND", ... });

  // (1) DECIFRA o secret em memória (nunca persistido/logado).
  const blob = JSON.parse(chave.appSecretRef) as EncryptedBlob;
  const appSecret = decrypt(blob, keyProvider()).toString("utf8");

  // (2) SONDA real assinada com as chaves da conta.
  const estadoReal = await sondarChavesConta(
    { appId: chave.appId, appSecret },
    transporteFetch(),            // de @divulga/shopee/rede
  );

  // (3) transitório (null) → mantém estado e só carimba a verificação.
  const novoEstado = estadoReal ?? chave.estado;

  const atualizada = await withConta(ctx.contaId, (tx) =>
    tx.chaveShopeeConta.update({
      where: { id: chave.id },
      data: { estado: novoEstado, healthCheckEm: new Date() },
    }), ctx.db);

  // (4) TRANSIÇÃO em operação ativa→invalida/sem_acesso → pausa+notifica
  //     (integracao-shopee §Ciclo de vida: "perdeu acesso em operação").
  if (chave.estado === "ativa" && novoEstado !== "ativa") {
    await ctx.notif.emitir({ tipo: "chaves_shopee_falharam", entidadeRef: ctx.contaId });
  }
  return { estado: atualizada.estado, ultimaVerificacao: atualizada.healthCheckEm };
}),
```

**Distinção sem-acesso-desde-sempre vs perdeu-em-operação** (doc §Ciclo de vida): só notifica/pausa quando `chave.estado === "ativa"` antes da sonda. `sem_acesso → sem_acesso` é silencioso (caminho default genérico).

### 3. Scheduler periódico de health-check (opcional, recomendado)

O doc pede health-check "ao conectar **e** periodicamente". Espelhar o padrão `iniciarGating`/`iniciarRampaAquecimento` em `apps/workers/src/index.ts`: `iniciarHealthCheckShopee({ contaId, intervaloMs: ~6h, sinal })` que chama a mesma lógica de sonda + atualização para cada `chaveShopeeConta` ativa/sem_acesso, invalidando o cache de `shopeeDaConta`. Adicionar à ordem de boot em `iniciarOrquestracao`.

---

## C9 — Comissão: query de relatório + scheduler + reconciliação

### 1. Corpo GraphQL do relatório — `graphql.ts`

```ts
// graphql.ts (acrescentar)
/**
 * conversionReport (ao vivo, projeção) / validatedReport (confirmado/pagável).
 * Janela <=90d; paginação por scrollId (~30s de vida). // VALIDAR-E2E os nomes
 * exatos dos campos do relatório BR (corpo + cursor).
 */
export function bodyConversionReport(
  desdeSeg: number, ateSeg: number, scrollId?: string,
): string {
  const args = `purchaseTimeStart:${desdeSeg},purchaseTimeEnd:${ateSeg},limit:500`
    + (scrollId ? `,scrollId:"${scrollId}"` : "");
  return JSON.stringify({
    query:
      `{conversionReport(${args}){`
      + `nodes{conversionId utmContent totalCommission}`
      + `pageInfo{hasNextPage scrollId}}}`,
  });
}
// idem bodyValidatedReport — campo validatedCommission no node.

export interface ConversionReportNode {
  conversionId: string;
  utmContent?: string | null;
  totalCommission?: string | null;     // ao vivo (reais string)
  validatedCommission?: string | null; // confirmado
}
export interface RelatorioPagina {
  nodes: ConversionReportNode[];
  hasNextPage: boolean;
  scrollId?: string | null;
}
```

### 2. Método no cliente da conta — `real-client.ts` (estende `ClienteConta`)

Adicionar à interface `ClienteConta` (client.ts) + impl `RealConta` (real-client.ts), assinando com as chaves DA CONTA, paginado por scrollId:

```ts
// client.ts — ClienteConta ganha:
puxarRelatorioComissao(p: {
  desde: Date; ate: Date; modo: "ao_vivo" | "validado";
}): Promise<readonly ConversionShopee[]>;   // ConversionShopee = forma que reconciliarComissao já consome
```

```ts
// real-client.ts — RealConta (esboço):
async puxarRelatorioComissao({ desde, ate, modo }): Promise<ConversionShopee[]> {
  const out: ConversionShopee[] = [];
  let scrollId: string | undefined;
  do {
    const body = modo === "validado"
      ? bodyValidatedReport(unixSeg(desde), unixSeg(ate), scrollId)
      : bodyConversionReport(unixSeg(desde), unixSeg(ate), scrollId);
    const ass = assinarRequisicao(this.chaves, body, this.agora());
    const resp = await this.transporte(ENDPOINT_BR, ass.headers, ass.payload); // VALIDAR-E2E
    if (resp.status >= 500) throw new ShopeeError("erro_transitorio", `relatório 5xx`);
    const gql = resp.json as RespostaGraphQL<{ conversionReport?: { nodes: ConversionReportNode[]; pageInfo: { hasNextPage: boolean; scrollId?: string } } }>;
    const code = codigoErro(gql);
    if (code != null) throw erroDeCodigoConversao(code); // 10035/sign → chaves_invalidas
    const pg = gql.data?.conversionReport ?? gql.data?.validatedReport;
    for (const n of pg?.nodes ?? []) {
      out.push({
        conversionId: n.conversionId,
        utmContent: n.utmContent ?? "",
        receitaAoVivo: num(n.totalCommission),
        receitaValidada: modo === "validado" ? num(n.validatedCommission) : null,
      });
    }
    scrollId = pg?.pageInfo.hasNextPage ? pg.pageInfo.scrollId ?? undefined : undefined;
  } while (scrollId);
  return out;
}
```

`ConversionShopee` já é o tipo de entrada de `reconciliarComissao` (reconciliacao.ts:43) — fechamento limpo.

### 3. Scheduler de comissão — `apps/workers/src/index.ts`

Novo loop singleton por conta, espelhando `iniciarRampaAquecimento`:

```ts
export function iniciarSchedulerComissao(opts: {
  contaId: string; intervaloMs: number; sinal: AbortSignal;
}): { parar: () => void } {
  const tick = async () => {
    const cc = await chavesContaDecifradas(opts.contaId);    // borda decifra
    if (!cc || cc.estado !== "ativa") return;                // sem chaves ativas → sem relatório
    const shopee = criarShopeeDoEnv({ chavesConta: cc.chaves, estadoChavesConta: "ativa" });
    if (!shopee.conta?.puxarRelatorioComissao) return;
    const ate = new Date();
    const desde = new Date(ate.getTime() - 7 * 86_400_000);  // janela móvel <=90d (7d cobre last-click)
    for (const modo of ["ao_vivo", "validado"] as const) {
      const conversions = await shopee.conta.puxarRelatorioComissao({ desde, ate, modo });
      await reconciliarComissao(opts.contaId, { desde, ate, conversions }, {
        campanhaIdResolver: (subId1) => /* desfazer subIdSeguro → campanha_id */,
        onAnomalia: (i) => console.warn(`[comissao] anomalia atribuição`, i),
      });
    }
    // balde fora-da-plataforma: registrarComissaoForaPlataforma com total do validatedReport.
  };
  // loop while(!sinal.aborted) { tick(); sleep(intervaloMs ~ 30min) } — igual aos demais.
}
```

Plugar em `iniciarOrquestracao` (passo 7). **Atenção ao `campanhaIdResolver`**: o pipeline grava o subId1 via `subIdSeguro(campanhaId)` (pipeline.ts:177) — namespaced, não é o uuid. Precisa de um mapa inverso `subId1 → campanha_id` (análogo ao `subid_mapa` que já existe para grupo). **Hoje não há `subid1_mapa`**; recomendo um `subid_campanha_mapa` append-only por conta (mesma mecânica de repos.ts:registrarSubidMapa), gravado junto com o link afiliado em pipeline.ts:166. Sem ele, `parseUtmContent` recupera o subId1 mas `reconciliarComissao` não resolve o `campanha_id` interno (cairia em atribuição por subId cru). // VALIDAR-E2E o formato do utmContent contra o relatório real (já marcado em reconciliacao.ts:86).

---

## C4 — `intervalo_seg` por campanha (MANTER) no gating

### Problema de corrida

`tickGating` (fila.ts:519) promove "no máx. 1 pedido por rate_key por tick", mas como o gating roda a cada 1s (index.ts:994), isso já espaça por ~1s, **não pelo `intervalo_seg`**. Falta registrar **a última liberação por rate_key** e só promover se `ultima_liberacao + intervalo_seg <= agora`.

### Onde guardar a última liberação (sem corrida)

Nova tabela dedicada `rate_key_liberacao` (uma linha por `(conta, rate_key)`), atualizada **na mesma query** que promove — UPSERT com guarda temporal, sob `FOR UPDATE`/`ON CONFLICT`:

```prisma
/// Última liberação por chave de ritmo — enforce do intervalo_seg por campanha.
model RateKeyLiberacao {
  contaId       String   @map("conta_id")
  rateKey       String   @map("rate_key")
  ultimaEm      DateTime @map("ultima_em")
  @@id([contaId, rateKey])
  @@map("rate_key_liberacao")
}
```

### Lógica em `tickGating` (substitui o CTE atual)

O `intervalo_seg` viaja em `politica_disparo` (jsonb do pedido). Reescrever o `WITH travados/eleitos` para juntar a última liberação e filtrar:

```sql
WITH candidatos AS (
  SELECT p.id_pedido, p.rate_key, p.disponivel_em, p.depositado_em,
         COALESCE((p.politica_disparo->>'intervalo_seg')::int, 0) AS intervalo_seg
  FROM pedido p
  WHERE p.conta_id = $conta
    AND p.estado = 'pendente' AND p.sub_estado = 'aguardando_janela'
    AND (p.disponivel_em IS NULL OR p.disponivel_em <= $agora)
  FOR UPDATE SKIP LOCKED
),
eleitos AS (
  SELECT DISTINCT ON (c.rate_key) c.id_pedido, c.rate_key, c.intervalo_seg
  FROM candidatos c
  LEFT JOIN rate_key_liberacao l
    ON l.conta_id = $conta AND l.rate_key = c.rate_key
  -- ENFORCE: só promove se passou o intervalo desde a última liberação da rate_key
  WHERE l.ultima_em IS NULL
     OR l.ultima_em + (c.intervalo_seg || ' seconds')::interval <= $agora
  ORDER BY c.rate_key, c.disponivel_em ASC NULLS FIRST, c.depositado_em ASC
),
promovidos AS (
  UPDATE pedido p SET sub_estado='elegivel', atualizado_em=$agora
  FROM eleitos e WHERE p.id_pedido = e.id_pedido
  RETURNING p.id_pedido, p.rate_key
)
INSERT INTO rate_key_liberacao (conta_id, rate_key, ultima_em)
SELECT $conta, rate_key, $agora FROM promovidos
ON CONFLICT (conta_id, rate_key)
  DO UPDATE SET ultima_em = EXCLUDED.ultima_em;
```

E `tickGating` retorna `promovidos.id_pedido`. **Sem corrida porque**: (a) `FOR UPDATE SKIP LOCKED` em `candidatos` serializa os pedidos da raia entre ticks concorrentes; (b) `DISTINCT ON (rate_key)` garante ≤1 por chave por tick; (c) o UPSERT em `rate_key_liberacao` é atômico na mesma transação do UPDATE — duas instâncias de gating concorrentes não conseguem ambas promover dentro do mesmo `intervalo_seg` (a 2ª vê `ultima_em` já bumpado ou trava no lock da linha). `disparo_rapido` tem `intervalo_seg`=0 (e nasce elegível no depósito, gatingInicial fila.ts:586), então não entra aqui.

**Assinatura inalterada**: `tickGating(conta_id: ContaId): Promise<IdPedido[]>` — só muda o corpo SQL + nova tabela. Migration nova (`rate_key_liberacao`) — passo de schema separado (não rodar agora).

---

## A15 — Prévia nativa no envio Baileys (sem compositor) — `baileys.ts:841-859`

O `Post.previa` (post.ts:12, `{titulo?, descricao?, imagem?}`) já viaja como carga opaca: `runner.ts:169` faz `reserva.pedido.post as SendContent` e chama `transport.send`. O único ponto que precisa mudar é `montarConteudoWA` para o ramo card.

### Plug exato

`SendContent === Post` (transport.ts:82), então `content.previa` já está disponível dentro de `montarConteudoWA`. Substituir baileys.ts:856-858:

```ts
// Card: texto + PRÉVIA NATIVA do link (link preview do WhatsApp). Sem compositor
// de imagem (decisão do dono: prévia nativa, não hero). Honra os controles da
// previa: título/descrição/imagem ON/OFF conforme o que a montagem populou.
const text = content.texto;
const previa = content.previa;
if (!previa || (!previa.titulo && !previa.descricao && !previa.imagem)) {
  // sem previa configurada → texto puro (sem unfurl forçado).
  return { text };
}
// linkPreview manual: passa o card pronto p/ o Baileys SEM gerar via fetch pesado
// (generateHighQualityLinkPreview continua OFF — anti-ban). O WhatsApp renderiza
// o card nativo a partir destes campos. // VALIDAR-E2E o shape exato aceito pelo
// Baileys (WAUrlInfo): { 'canonical-url', title, description, jpegThumbnail }.
return {
  text,
  linkPreview: {
    "canonical-url": primeiroLink(text),        // o link de produto do post
    title: previa.titulo,
    description: previa.descricao,
    ...(previa.imagem ? { jpegThumbnail: bufferDe(previa.imagem) } : {}),
  },
} as AnyMessageContent;
```

### Notas de ligação

- **`previa.imagem`** é "URL/ref opaca" (post.ts:16). O `jpegThumbnail` do Baileys quer um `Buffer`. A thumbnail segura já é produzida por `buscarThumbnailReal`/`buscarThumbnailSegura` (@divulga/shopee, anti-SSRF) na **montagem** — recomendo a montagem gravar o thumbnail já como buffer/base64 em `previa.imagem` (ou um campo dedicado), para o transporte não fazer I/O de rede (mantém o transporte burro). Se `previa.imagem` for URL, o transporte teria de baixar — evitar; manter o fetch na montagem, atrás do anti-SSRF.
- **Alternativa mais simples** (sem thumbnail próprio): ligar `generateHighQualityLinkPreview: true` no `sendMessage` (baileys.ts:819 options) só para posts card. Mas isso faz o Baileys buscar o preview na hora (custo de rede + risco anti-ban que o comentário 429 menciona). A decisão do dono ("prévia nativa do link, sem compor imagem") é compatível com **ambos**; recomendo o `linkPreview` manual populado pela montagem (controle fino + sem fetch no envio).
- **Controles da prévia** (titulo/descricao/imagem on/off) já são respeitados: a montagem decide o que popular em `previa` conforme `PreviewConfig` (snapshot.preview), e o transporte só repassa o que veio. Campo ausente = desligado.

---

## Resumo dos pontos de plug

| Item | Arquivo:linha | Mudança |
|---|---|---|
| C7 | `apps/api/src/acionar.ts:35,49` + `apps/workers/src/index.ts:227,330` | resolver `shopeeDaConta(contaId)` (decifra appSecret na borda) e injetar em `PipelineDeps`; novo `apps/api/src/shopee-conta.ts` |
| C8 | `apps/api/src/routers/config.ts:217-249` | substituir `// WIRE-RUNTIME` por `decrypt` + `sondarChavesConta`; novo `packages/shopee/src/health.ts` (`sondarChavesConta`, `bodyHealthProbe`); notifica em ativa→não-ativa |
| C9 | `packages/shopee/src/graphql.ts` (+`bodyConversionReport`/`bodyValidatedReport`), `client.ts`/`real-client.ts` (`puxarRelatorioComissao` no `ClienteConta`), `apps/workers/src/index.ts` (`iniciarSchedulerComissao`→`reconciliarComissao` existente); **falta** `subid_campanha_mapa` (subId1→campanha_id) gravado em `pipeline.ts:166` |
| C4 | `packages/queue/src/fila.ts:519` (`tickGating` SQL) + nova tabela `rate_key_liberacao` no schema | enforce `ultima_em + intervalo_seg <= agora` por rate_key, UPSERT atômico na mesma TX |
| A15 | `packages/transport/src/baileys.ts:856-858` (`montarConteudoWA`) | ramo card devolve `{ text, linkPreview:{...} }` a partir de `content.previa`; thumbnail (buffer) vem da montagem, não do transporte |

## Pendências `// VALIDAR-E2E` (chamada REAL, formato a confirmar)
- Corpo/campos exatos de `conversionReport`/`validatedReport` BR + cursor `scrollId` (C9).
- Query mínima da sonda de health-check que distingue 10035 vs sign-error (C8).
- Formato do `utmContent` com 2 subIds no relatório real (já marcado em `reconciliacao.ts:86`) — e a necessidade do mapa inverso `subId1→campanha_id`.
- Shape do `linkPreview`/`WAUrlInfo` aceito pelo Baileys e se `jpegThumbnail` exige Buffer (A15).

Nenhuma das mudanças quebra assinaturas públicas existentes; `tickGating` e `montarConteudoWA` mantêm a mesma assinatura. Duas migrations novas (`rate_key_liberacao`, `subid_campanha_mapa`) e um campo possivelmente novo para o thumbnail-buffer na previa — todos passos de schema separados, fora do `tsc`.

# impl

All green. `tsc -b` = 0; new pure tests pass (29 total: 17 shopee + 7 transport + 5 queue); existing suites unbroken (69 shopee, 12 transport, 57 domain montagem).

## Resumo

Liguei a conversão de afiliado Shopee fim-a-fim conforme o DESIGN, mais health-check real, comissão (cliente + scheduler), `intervalo_seg` no gating e prévia nativa no envio. `pnpm exec tsc -b` → **0**.

### C7 — Chaves-conta decifradas + injetadas (conversão real)
- **Novo** `apps/workers/src/shopee-conta.ts`: `chavesContaDecifradas` (decrypt do `appSecretRef` na borda, em memória), `shopeeDaConta` (monta o `ShopeeClient` real já com as chaves da conta, memoizado por contaId/TTL 60s), `invalidarShopeeConta`. Re-exportado pelo índice de `@divulga/workers`.
- `apps/api/src/acionar.ts`: novo `depsPadraoDaConta`; `acionarColagem`/`acionarDisparoRapido` resolvem deps por-conta quando `deps` é omitido.
- `apps/api/src/routers/campanhas.ts`: a colagem deixa de passar a fachada só-central → usa as chaves da conta.
- `apps/workers/src/index.ts`: a ingestão (`onInbound`) resolve `pipelineDepsDaConta` no momento do inbound (shopee da conta + notif).

### C8 — Health-check real (sonda assinada)
- **Novo** `packages/shopee/src/health.ts`: `sondarChavesConta` (assina com as chaves da conta; 200→ativa, 10035→sem_acesso, 10020/10024→invalida, 5xx/rede→null=transitório não rebaixa) + `bodyHealthProbe`. Exportado pelo índice.
- `apps/api/src/routers/config.ts`: substituí o `// WIRE-RUNTIME` por decrypt + sonda + transição `ativa→não-ativa` (emite `chaves_shopee_falharam`) + `invalidarShopeeConta`.
- `apps/workers/src/index.ts`: `iniciarHealthCheckShopee` (scheduler ~6h) plugado em `iniciarOrquestracao`.

### C9 — Comissão (relatório + scheduler + reconciliação)
- `packages/shopee/src/graphql.ts`: `bodyConversionReport`/`bodyValidatedReport` (janela em seg, paginação `scrollId`) + tipos de node/página.
- `packages/shopee/src/client.ts` + `real-client.ts`: `ClienteConta.puxarRelatorioComissao` (paginado, assinado com as chaves da conta, normaliza p/ `ConversionShopee` que `reconciliarComissao` já consome).
- **Mapa inverso `subId1→campanha`** (gap do design): novo model `SubidCampanhaMapa` + `registrarSubidCampanhaMapa`/`lerSubidCampanhaMapa`; o pipeline (`pipeline.ts`) grava o mapa ao gerar o link afiliado.
- `apps/workers/src/index.ts`: `iniciarSchedulerComissao` (~30min) → `reconciliarComissao` + `registrarComissaoForaPlataforma`, plugado na orquestração.

### C4 — `intervalo_seg` por campanha no gating
- Novo model `RateKeyLiberacao`. `packages/queue/src/fila.ts` `tickGating`: CTE reescrito com `LEFT JOIN rate_key_liberacao` + filtro `ultima_em + intervalo_seg <= agora` e UPSERT atômico na mesma TX (assinatura inalterada). Helper puro `intervaloLiberado` exportado.

### A15 — Prévia nativa no envio
- `packages/transport/src/baileys.ts`: extraí `montarConteudoCard` (puro) — card devolve `{ text, linkPreview:{canonical-url, matched-text, title, description} }` a partir de `content.previa`, honrando os controles ON/OFF; sem compositor de imagem, sem I/O no transporte. Helper `primeiroLink`.

### Migrations (orquestrador roda `migrate`)
- **`packages/db/prisma/migrations/20260624120000_shopee_conversao/migration.sql`** — cria `rate_key_liberacao` e `subid_campanha_mapa` (FKs + índice + policies RLS). Rodei `prisma generate` (sem DB) p/ os tipos do client.

### `// VALIDAR-E2E` remanescentes (formato exato da Shopee, chamada já real)
- **C8**: query mínima da sonda (`bodyHealthProbe`) que distingue 10035 vs sign-error (`health.ts`).
- **C9**: nomes exatos dos campos de `conversionReport`/`validatedReport` BR + cursor `scrollId` + formato do `utmContent` com 2 subIds (`graphql.ts`, `real-client.ts`, e o já-existente em `reconciliacao.ts`).
- **A15**: shape exato do `WAUrlInfo`/`linkPreview` aceito pelo Baileys e se `jpegThumbnail` exige Buffer (`baileys.ts` `montarConteudoCard`).
- Transporte real do POST (`transporteFetch`) — já marcado em `real-client.ts`/`rede.ts`.

Nota: o thumbnail-buffer da prévia fica como TODO de montagem (o transporte permanece burro, sem fetch no envio) — quando a montagem gravar a thumbnail já como Buffer/base64, basta ligar `jpegThumbnail` no `montarConteudoCard`.