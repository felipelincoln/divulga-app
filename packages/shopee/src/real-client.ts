// Cliente REAL da Shopee Affiliate API.
//
// O que é REAL aqui (e testável sem rede):
//  - A assinatura SHA256(AppId+Timestamp+Payload+Secret) das requisições (real).
//  - A estrutura GraphQL dos payloads (productOfferV2 / generateShortLink).
//  - A SEPARAÇÃO física central(só-leitura) vs conta(gera link): a central NÃO
//    tem método de gerar link e injeta SEMPRE o material da chave CENTRAL; só o
//    cliente da conta injeta o material das chaves DA CONTA e chama
//    generateShortLink.
//  - O token-bucket na frente das chamadas da chave central (teto global + conta).
//  - A classificação nos 3 desfechos + o backoff do 10030.
//
// O que é // VALIDAR-E2E: o transporte HTTP de fato (o `Transporte` é INJETADO).
// Em produção, o transporte usa fetch/undici contra ENDPOINT_BR. Aqui ele é uma
// interface, então os testes exercitam assinatura+classificação sem rede, e a
// chamada de rede real é um detalhe trocável marcado abaixo.

import { fetchSecureThumbnail } from "./anti-ssrf.js";
import type { SecureThumbnail, DnsResolver, Fetcher } from "./anti-ssrf.js";
import { signRequest } from "./assinatura.js";
import type { SigningMaterial } from "./assinatura.js";
import type {
  CentralClient,
  AccountClient,
  ShopeeConversion,
  CommissionReportMode,
  ShopeeClient,
} from "./client.js";
import {
  bodyConversionReport,
  bodyGenerateShortLink,
  bodyProductOffer,
  bodyValidatedReport,
  errorCode,
  ENDPOINT_BR,
  ERR_RATE_LIMIT,
  ERR_NO_ACCESS,
  ERR_SUBID,
  ERRS_INVALID_SIGN,
} from "./graphql.js";
import type {
  ProductOfferNode,
  ReportResponseGraphQL,
  GraphQLResponse,
} from "./graphql.js";
import type { TokenBucket } from "./token-bucket.js";
import { assertSubIdValid, ShopeeError } from "./types.js";
import type {
  CentralKey,
  AccountKeys,
  ResolutionOutcome,
  CanonicalPair,
  CanonicalProduct,
  SubIds,
} from "./types.js";
import { isShortlink, extractCanonicalPair, rebuildProductLink } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// Transporte HTTP injetável (a fronteira // VALIDAR-E2E)
// ────────────────────────────────────────────────────────────────────────────

export interface HttpResponse {
  readonly status: number;
  readonly json: unknown;
}

/**
 * Faz o POST GraphQL com os headers JÁ assinados, enviando o `payload`
 * byte-a-byte (sem re-serializar). Em produção: fetch(ENDPOINT_BR, {method:POST,
 * headers, body: payload}). // VALIDAR-E2E o comportamento real do endpoint BR.
 */
export type Transport = (
  endpoint: string,
  headers: Record<string, string>,
  payload: string,
) => Promise<HttpResponse>;

/** Resolve um link cru → par canônico, seguindo encurtado via anti-SSRF. */
export type ShortlinkResolver = (rawLink: string) => Promise<CanonicalPair | null>;

export interface RealClientDeps {
  /** Material da chave CENTRAL (só-leitura). */
  readonly central: CentralKey;
  /** Chaves da conta (opcional) — habilita a conversão de afiliado. */
  readonly accountKeys?: AccountKeys;
  /** Estado das chaves da conta — se não for `ativa`, a conversão lança. */
  readonly accountKeysState?: "ativa" | "invalida" | "revogada" | "sem_acesso";
  readonly transport: Transport;
  readonly tokenBucket: TokenBucket;
  /** Anti-SSRF: DNS + fetch de imagem injetados. */
  readonly dns: DnsResolver;
  readonly fetchImage: Fetcher;
  /** Segue link encurtado → par (anti-SSRF). Default: extrai do formato longo. */
  readonly resolveShortlink?: ShortlinkResolver;
  readonly nowMs?: () => number;
  /** Backoff p/ 10030: tentativas e base (ms). */
  readonly backoff?: { attempts: number; baseMs: number; sleep?: (ms: number) => Promise<void> };
}

// ────────────────────────────────────────────────────────────────────────────
// Central (só-leitura) — resolver + thumbnail
// ────────────────────────────────────────────────────────────────────────────

class RealCentral implements CentralClient {
  readonly generatesLink = false as const;

  constructor(private readonly d: RealClientDeps) {}

  private now(): number {
    return (this.d.nowMs ?? Date.now)();
  }

  async resolve(rawLink: string, accountId: string): Promise<ResolutionOutcome> {
    // 1. extrai o par canônico (seguindo encurtado se preciso).
    let pair = extractCanonicalPair(rawLink);
    if (!pair && isShortlink(rawLink) && this.d.resolveShortlink) {
      try {
        pair = await this.d.resolveShortlink(rawLink);
      } catch (e) {
        // erro de rede/SSRF ao seguir → transitória (a campanha reagenda).
        return { type: "falha_transitoria", reason: `seguir encurtado: ${(e as Error).message}` };
      }
    }
    if (!pair) {
      return { type: "invalido_definitivo", reason: "link não é um produto Shopee resolvível" };
    }

    // 2. token-bucket da chave central (teto global + por conta).
    if (!this.d.tokenBucket.tryConsume(accountId)) {
      // central degrada pra "sem dado de produto" → card só com link (resolvido
      // degradado), NUNCA aborta a divulgação. (integracao-shopee §Quota.)
      return { type: "resolvido", product: degradedFrom(pair) };
    }

    // 3. chama productOfferV2 com a chave CENTRAL, com backoff no 10030.
    const material: SigningMaterial = this.d.central;
    const body = bodyProductOffer(pair);

    const outcome = await this.withBackoff10030(async () => {
      const ass = signRequest(material, body, this.now());
      // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
      const resp = await this.d.transport(ENDPOINT_BR, ass.headers, ass.payload);
      return resp;
    });

    if (outcome.type === "transitoria") {
      return { type: "falha_transitoria", reason: outcome.reason };
    }
    if (outcome.type === "rate_limit_esgotado") {
      // central: degrada pra card só com link (nunca aborta).
      return { type: "resolvido", product: degradedFrom(pair) };
    }

    const resp = outcome.resp;
    if (resp.status >= 500) {
      return { type: "falha_transitoria", reason: `5xx Shopee (${resp.status})` };
    }
    const gql = resp.json as GraphQLResponse<{ productOfferV2?: { nodes?: ProductOfferNode[] } }>;

    const nodes = gql.data?.productOfferV2?.nodes;
    if (!nodes || nodes.length === 0) {
      // "sem node" = item fora do programa → DEGRADA (card sem nome/preço),
      // segue enviando. NÃO é erro fatal. (integracao-shopee §Dado do produto.)
      return { type: "resolvido", product: degradedFrom(pair) };
    }

    return { type: "resolvido", product: productFromNode(pair, nodes[0]!) };
  }

  async fetchThumbnail(imageUrl: string): Promise<SecureThumbnail> {
    return fetchSecureThumbnail(imageUrl, { dns: this.d.dns, fetch: this.d.fetchImage });
  }

  /** Backoff exponencial + jitter no 10030; demais erros classificam direto. */
  private async withBackoff10030(
    perform: () => Promise<HttpResponse>,
  ): Promise<
    | { type: "ok"; resp: HttpResponse }
    | { type: "transitoria"; reason: string }
    | { type: "rate_limit_esgotado"; reason: string }
  > {
    const cfg = this.d.backoff ?? { attempts: 3, baseMs: 200 };
    const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    for (let attempt = 0; attempt <= cfg.attempts; attempt++) {
      let resp: HttpResponse;
      try {
        resp = await perform();
      } catch (e) {
        return { type: "transitoria", reason: `rede: ${(e as Error).message}` };
      }
      const gql = resp.json as GraphQLResponse<unknown>;
      if (errorCode(gql) === ERR_RATE_LIMIT) {
        if (attempt < cfg.attempts) {
          const wait = cfg.baseMs * 2 ** attempt + Math.floor(Math.random() * cfg.baseMs);
          await sleep(wait);
          continue;
        }
        return { type: "rate_limit_esgotado", reason: "10030 esgotou o backoff" };
      }
      return { type: "ok", resp };
    }
    return { type: "rate_limit_esgotado", reason: "10030 esgotou o backoff" };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Conta — gerarLinkAfiliado (ÚNICO portador da capacidade)
// ────────────────────────────────────────────────────────────────────────────

class RealAccount implements AccountClient {
  readonly generatesLink = true as const;

  constructor(
    private readonly keys: AccountKeys,
    private readonly transport: Transport,
    private readonly now: () => number,
  ) {}

  async generateAffiliateLink(product: CanonicalPair, subIds: SubIds): Promise<string> {
    assertSubIdValid(subIds.campaign, "campanha (subId1)");
    assertSubIdValid(subIds.group, "grupo (subId2)");

    // originUrl = link LIMPO reconstruído do par (NUNCA o originUrl colado).
    const originUrl = rebuildProductLink(product);
    const body = bodyGenerateShortLink(originUrl, subIds);

    // Reassina IMEDIATAMENTE antes de enviar (timestamp fresco; nunca reusa
    // assinatura entre chamadas). Assina com as chaves DA CONTA.
    const material: SigningMaterial = this.keys;
    const ass = signRequest(material, body, this.now());

    // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
    const resp = await this.transport(ENDPOINT_BR, ass.headers, ass.payload);

    // 5xx do gateway = falha transitória de rede, NÃO falha de chave — não
    // pausa a conta por um soluço do endpoint. Vira erro_transitorio (a campanha
    // reagenda), à parte do sinal de chaves.
    if (resp.status >= 500) {
      throw new ShopeeError("erro_transitorio", `generateShortLink 5xx (${resp.status})`);
    }

    const gql = resp.json as GraphQLResponse<{ generateShortLink?: { shortLink?: string } }>;
    const code = errorCode(gql);
    if (code != null) {
      throw errorFromConversionCode(code);
    }
    const short = gql.data?.generateShortLink?.shortLink;
    if (!short) {
      throw new ShopeeError("chaves_invalidas", "generateShortLink sem shortLink na resposta");
    }
    return short;
  }

  async pullCommissionReport(p: {
    since: Date;
    until: Date;
    mode: CommissionReportMode;
  }): Promise<readonly ShopeeConversion[]> {
    const out: ShopeeConversion[] = [];
    let scrollId: string | undefined;

    do {
      // ao-vivo: janela [desde,ate] em segundos. validado: SEM janela — o
      // validatedReport não aceita args de tempo e varre TODO o conjunto validado
      // por scrollId (desde/ate são ignorados aqui; a reconciliação é idempotente
      // por conversionId).
      const body =
        p.mode === "validado"
          ? bodyValidatedReport(scrollId)
          : bodyConversionReport(unixSec(p.since), unixSec(p.until), scrollId);

      // Reassina a CADA página (timestamp fresco). Assina com as chaves DA CONTA.
      const material: SigningMaterial = this.keys;
      const ass = signRequest(material, body, this.now());

      // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
      const resp = await this.transport(ENDPOINT_BR, ass.headers, ass.payload);

      // 5xx do gateway = transitório (a campanha/scheduler reagenda), NÃO falha de
      // chave — não pausa a conta por um soluço do endpoint.
      if (resp.status >= 500) {
        throw new ShopeeError("erro_transitorio", `relatório de comissão 5xx (${resp.status})`);
      }

      const gql = resp.json as GraphQLResponse<ReportResponseGraphQL>;
      const code = errorCode(gql);
      if (code != null) {
        // erros de auth/sem-acesso → sinal de chaves (chaves_invalidas).
        throw errorFromConversionCode(code);
      }

      const pg = gql.data?.conversionReport ?? gql.data?.validatedReport;
      for (const n of pg?.nodes ?? []) {
        out.push({
          conversionId: n.conversionId,
          utmContent: n.utmContent ?? "",
          liveRevenue: numReais(n.totalCommission),
          // No validatedReport `totalCommission` JÁ É a comissão validada (o
          // relatório inteiro é o conjunto validado); não existe campo
          // `validatedCommission`. Ao-vivo não tem receita validada.
          validatedRevenue:
            p.mode === "validado" ? numReais(n.totalCommission) : null,
        });
      }
      scrollId =
        pg?.pageInfo.hasNextPage && pg.pageInfo.scrollId
          ? pg.pageInfo.scrollId
          : undefined;
    } while (scrollId);

    return out;
  }
}

/** Unix em SEGUNDOS (a Shopee usa segundos; a janela do relatório é em seg). */
function unixSec(d: Date): number {
  return Math.floor(d.getTime() / 1000);
}

/** Reais (string "12.34") → number; ausente/NaN → 0. */
function numReais(v: string | null | undefined): number {
  if (v == null) return 0;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers de mapeamento
// ────────────────────────────────────────────────────────────────────────────

/**
 * Mapeia o código de erro da `generateShortLink` (conversão de afiliado, chaves
 * DA CONTA) pro `ShopeeError` certo. Toda falha de conversão é classificada À
 * PARTE dos 3 desfechos de produto — é o "sinal de chaves" que o producer
 * consome separado (integracao-shopee §Conversão / §Ciclo de vida):
 *  - 10030 rate-limit nas chaves DA CONTA = falha de chave → pausar+notificar
 *    (NÃO cai pra genérico em silêncio; senão tiraria a comissão da conta).
 *  - 10035 sem-acesso = Open API não aprovada → chaves inválidas (pausa).
 *  - 10020/10024 invalid sign = assinatura → chaves inválidas (pausa).
 *  - 11001 subId = bug nosso de namespacing (não deveria passar do assert).
 *  - default = chave inválida.
 */
function errorFromConversionCode(code: number): ShopeeError {
  if (code === ERR_RATE_LIMIT) {
    return new ShopeeError("chaves_invalidas", `Shopee rate-limit (10030) nas chaves da conta`);
  }
  if (code === ERR_NO_ACCESS) {
    return new ShopeeError("chaves_invalidas", `Shopee sem acesso à Open API (10035)`);
  }
  if (ERRS_INVALID_SIGN.includes(code)) {
    return new ShopeeError("chaves_invalidas", `Shopee assinatura inválida (${code})`);
  }
  if (code === ERR_SUBID) {
    return new ShopeeError("subid_invalido", `Shopee rejeitou o subId (11001)`);
  }
  return new ShopeeError("chaves_invalidas", `Shopee falhou (código ${code})`);
}

function degradedFrom(pair: CanonicalPair): CanonicalProduct {
  return {
    shopId: pair.shopId,
    itemId: pair.itemId,
    name: null,
    priceMin: null,
    imageUrl: null,
    commissionRate: null,
    shopName: null,
    degraded: true,
  };
}

function productFromNode(pair: CanonicalPair, node: ProductOfferNode): CanonicalProduct {
  const priceMin = node.priceMin != null ? Number.parseFloat(node.priceMin) : null;
  const commission = node.commissionRate != null ? Number.parseFloat(node.commissionRate) : null;
  return {
    shopId: pair.shopId,
    itemId: pair.itemId,
    name: node.productName ?? null,
    priceMin: priceMin != null && Number.isFinite(priceMin) ? priceMin : null,
    imageUrl: node.imageUrl ?? null,
    commissionRate: commission != null && Number.isFinite(commission) ? commission : null,
    shopName: node.shopName ?? null,
    degraded: false,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Fábrica
// ────────────────────────────────────────────────────────────────────────────

/**
 * Constrói o ShopeeClient REAL. O cliente da conta (`conta`) só é exposto quando
 * há `chavesConta` E o estado é `ativa` — caso contrário, link genérico (a
 * fachada não expõe conversão). A central é sempre só-leitura.
 */
export function createRealShopeeClient(deps: RealClientDeps): ShopeeClient {
  const central = new RealCentral(deps);
  const now = deps.nowMs ?? Date.now;

  let account: AccountClient | undefined;
  if (deps.accountKeys && (deps.accountKeysState ?? "sem_acesso") === "ativa") {
    account = new RealAccount(deps.accountKeys, deps.transport, now);
  }

  return {
    kind: "real",
    central,
    ...(account ? { account } : {}),
  };
}
