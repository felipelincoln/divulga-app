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

import { buscarThumbnailSegura } from "./anti-ssrf.js";
import type { ThumbnailSegura, DnsResolver, Fetcher } from "./anti-ssrf.js";
import { assinarRequisicao } from "./assinatura.js";
import type { MaterialAssinatura } from "./assinatura.js";
import type {
  ClienteCentral,
  ClienteConta,
  ConversionShopee,
  ModoRelatorioComissao,
  ShopeeClient,
} from "./client.js";
import {
  bodyConversionReport,
  bodyGenerateShortLink,
  bodyProductOffer,
  bodyValidatedReport,
  codigoErro,
  ENDPOINT_BR,
  ERRO_RATE_LIMIT,
  ERRO_SEM_ACESSO,
  ERRO_SUBID,
  ERROS_INVALID_SIGN,
} from "./graphql.js";
import type {
  ProductOfferNode,
  RelatorioRespostaGraphQL,
  RespostaGraphQL,
} from "./graphql.js";
import type { TokenBucket } from "./token-bucket.js";
import { assertSubIdValido, ShopeeError } from "./types.js";
import type {
  ChaveCentral,
  ChavesConta,
  DesfechoResolucao,
  ParCanonico,
  ProdutoCanonico,
  SubIds,
} from "./types.js";
import { ehEncurtado, extrairParCanonico, reconstruirLinkProduto } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// Transporte HTTP injetável (a fronteira // VALIDAR-E2E)
// ────────────────────────────────────────────────────────────────────────────

export interface RespostaHttp {
  readonly status: number;
  readonly json: unknown;
}

/**
 * Faz o POST GraphQL com os headers JÁ assinados, enviando o `payload`
 * byte-a-byte (sem re-serializar). Em produção: fetch(ENDPOINT_BR, {method:POST,
 * headers, body: payload}). // VALIDAR-E2E o comportamento real do endpoint BR.
 */
export type Transporte = (
  endpoint: string,
  headers: Record<string, string>,
  payload: string,
) => Promise<RespostaHttp>;

/** Resolve um link cru → par canônico, seguindo encurtado via anti-SSRF. */
export type ResolvedorEncurtado = (linkCru: string) => Promise<ParCanonico | null>;

export interface RealClientDeps {
  /** Material da chave CENTRAL (só-leitura). */
  readonly central: ChaveCentral;
  /** Chaves da conta (opcional) — habilita a conversão de afiliado. */
  readonly chavesConta?: ChavesConta;
  /** Estado das chaves da conta — se não for `ativa`, a conversão lança. */
  readonly estadoChavesConta?: "ativa" | "invalida" | "revogada" | "sem_acesso";
  readonly transporte: Transporte;
  readonly tokenBucket: TokenBucket;
  /** Anti-SSRF: DNS + fetch de imagem injetados. */
  readonly dns: DnsResolver;
  readonly fetchImagem: Fetcher;
  /** Segue link encurtado → par (anti-SSRF). Default: extrai do formato longo. */
  readonly resolverEncurtado?: ResolvedorEncurtado;
  readonly agoraMs?: () => number;
  /** Backoff p/ 10030: tentativas e base (ms). */
  readonly backoff?: { tentativas: number; baseMs: number; sleep?: (ms: number) => Promise<void> };
}

// ────────────────────────────────────────────────────────────────────────────
// Central (só-leitura) — resolver + thumbnail
// ────────────────────────────────────────────────────────────────────────────

class RealCentral implements ClienteCentral {
  readonly geraLink = false as const;

  constructor(private readonly d: RealClientDeps) {}

  private agora(): number {
    return (this.d.agoraMs ?? Date.now)();
  }

  async resolver(linkCru: string, contaId: string): Promise<DesfechoResolucao> {
    // 1. extrai o par canônico (seguindo encurtado se preciso).
    let par = extrairParCanonico(linkCru);
    if (!par && ehEncurtado(linkCru) && this.d.resolverEncurtado) {
      try {
        par = await this.d.resolverEncurtado(linkCru);
      } catch (e) {
        // erro de rede/SSRF ao seguir → transitória (a campanha reagenda).
        return { tipo: "falha_transitoria", motivo: `seguir encurtado: ${(e as Error).message}` };
      }
    }
    if (!par) {
      return { tipo: "invalido_definitivo", motivo: "link não é um produto Shopee resolvível" };
    }

    // 2. token-bucket da chave central (teto global + por conta).
    if (!this.d.tokenBucket.tentarConsumir(contaId)) {
      // central degrada pra "sem dado de produto" → card só com link (resolvido
      // degradado), NUNCA aborta a divulgação. (integracao-shopee §Quota.)
      return { tipo: "resolvido", produto: degradadoDe(par) };
    }

    // 3. chama productOfferV2 com a chave CENTRAL, com backoff no 10030.
    const material: MaterialAssinatura = this.d.central;
    const body = bodyProductOffer(par);

    const desfecho = await this.comBackoff10030(async () => {
      const ass = assinarRequisicao(material, body, this.agora());
      // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
      const resp = await this.d.transporte(ENDPOINT_BR, ass.headers, ass.payload);
      return resp;
    });

    if (desfecho.tipo === "transitoria") {
      return { tipo: "falha_transitoria", motivo: desfecho.motivo };
    }
    if (desfecho.tipo === "rate_limit_esgotado") {
      // central: degrada pra card só com link (nunca aborta).
      return { tipo: "resolvido", produto: degradadoDe(par) };
    }

    const resp = desfecho.resp;
    if (resp.status >= 500) {
      return { tipo: "falha_transitoria", motivo: `5xx Shopee (${resp.status})` };
    }
    const gql = resp.json as RespostaGraphQL<{ productOfferV2?: { nodes?: ProductOfferNode[] } }>;

    const nodes = gql.data?.productOfferV2?.nodes;
    if (!nodes || nodes.length === 0) {
      // "sem node" = item fora do programa → DEGRADA (card sem nome/preço),
      // segue enviando. NÃO é erro fatal. (integracao-shopee §Dado do produto.)
      return { tipo: "resolvido", produto: degradadoDe(par) };
    }

    return { tipo: "resolvido", produto: produtoDeNode(par, nodes[0]!) };
  }

  async buscarThumbnail(imagemUrl: string): Promise<ThumbnailSegura> {
    return buscarThumbnailSegura(imagemUrl, { dns: this.d.dns, fetch: this.d.fetchImagem });
  }

  /** Backoff exponencial + jitter no 10030; demais erros classificam direto. */
  private async comBackoff10030(
    fazer: () => Promise<RespostaHttp>,
  ): Promise<
    | { tipo: "ok"; resp: RespostaHttp }
    | { tipo: "transitoria"; motivo: string }
    | { tipo: "rate_limit_esgotado"; motivo: string }
  > {
    const cfg = this.d.backoff ?? { tentativas: 3, baseMs: 200 };
    const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    for (let tent = 0; tent <= cfg.tentativas; tent++) {
      let resp: RespostaHttp;
      try {
        resp = await fazer();
      } catch (e) {
        return { tipo: "transitoria", motivo: `rede: ${(e as Error).message}` };
      }
      const gql = resp.json as RespostaGraphQL<unknown>;
      if (codigoErro(gql) === ERRO_RATE_LIMIT) {
        if (tent < cfg.tentativas) {
          const espera = cfg.baseMs * 2 ** tent + Math.floor(Math.random() * cfg.baseMs);
          await sleep(espera);
          continue;
        }
        return { tipo: "rate_limit_esgotado", motivo: "10030 esgotou o backoff" };
      }
      return { tipo: "ok", resp };
    }
    return { tipo: "rate_limit_esgotado", motivo: "10030 esgotou o backoff" };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Conta — gerarLinkAfiliado (ÚNICO portador da capacidade)
// ────────────────────────────────────────────────────────────────────────────

class RealConta implements ClienteConta {
  readonly geraLink = true as const;

  constructor(
    private readonly chaves: ChavesConta,
    private readonly transporte: Transporte,
    private readonly agora: () => number,
  ) {}

  async gerarLinkAfiliado(produto: ParCanonico, subIds: SubIds): Promise<string> {
    assertSubIdValido(subIds.campanha, "campanha (subId1)");
    assertSubIdValido(subIds.grupo, "grupo (subId2)");

    // originUrl = link LIMPO reconstruído do par (NUNCA o originUrl colado).
    const originUrl = reconstruirLinkProduto(produto);
    const body = bodyGenerateShortLink(originUrl, subIds);

    // Reassina IMEDIATAMENTE antes de enviar (timestamp fresco; nunca reusa
    // assinatura entre chamadas). Assina com as chaves DA CONTA.
    const material: MaterialAssinatura = this.chaves;
    const ass = assinarRequisicao(material, body, this.agora());

    // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
    const resp = await this.transporte(ENDPOINT_BR, ass.headers, ass.payload);

    // 5xx do gateway = falha transitória de rede, NÃO falha de chave — não
    // pausa a conta por um soluço do endpoint. Vira erro_transitorio (a campanha
    // reagenda), à parte do sinal de chaves.
    if (resp.status >= 500) {
      throw new ShopeeError("erro_transitorio", `generateShortLink 5xx (${resp.status})`);
    }

    const gql = resp.json as RespostaGraphQL<{ generateShortLink?: { shortLink?: string } }>;
    const code = codigoErro(gql);
    if (code != null) {
      throw erroDeCodigoConversao(code);
    }
    const short = gql.data?.generateShortLink?.shortLink;
    if (!short) {
      throw new ShopeeError("chaves_invalidas", "generateShortLink sem shortLink na resposta");
    }
    return short;
  }

  async puxarRelatorioComissao(p: {
    desde: Date;
    ate: Date;
    modo: ModoRelatorioComissao;
  }): Promise<readonly ConversionShopee[]> {
    const out: ConversionShopee[] = [];
    let scrollId: string | undefined;

    do {
      // ao-vivo: janela [desde,ate] em segundos. validado: SEM janela — o
      // validatedReport não aceita args de tempo e varre TODO o conjunto validado
      // por scrollId (desde/ate são ignorados aqui; a reconciliação é idempotente
      // por conversionId).
      const body =
        p.modo === "validado"
          ? bodyValidatedReport(scrollId)
          : bodyConversionReport(unixSeg(p.desde), unixSeg(p.ate), scrollId);

      // Reassina a CADA página (timestamp fresco). Assina com as chaves DA CONTA.
      const material: MaterialAssinatura = this.chaves;
      const ass = assinarRequisicao(material, body, this.agora());

      // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
      const resp = await this.transporte(ENDPOINT_BR, ass.headers, ass.payload);

      // 5xx do gateway = transitório (a campanha/scheduler reagenda), NÃO falha de
      // chave — não pausa a conta por um soluço do endpoint.
      if (resp.status >= 500) {
        throw new ShopeeError("erro_transitorio", `relatório de comissão 5xx (${resp.status})`);
      }

      const gql = resp.json as RespostaGraphQL<RelatorioRespostaGraphQL>;
      const code = codigoErro(gql);
      if (code != null) {
        // erros de auth/sem-acesso → sinal de chaves (chaves_invalidas).
        throw erroDeCodigoConversao(code);
      }

      const pg = gql.data?.conversionReport ?? gql.data?.validatedReport;
      for (const n of pg?.nodes ?? []) {
        out.push({
          conversionId: n.conversionId,
          utmContent: n.utmContent ?? "",
          receitaAoVivo: numReais(n.totalCommission),
          // No validatedReport `totalCommission` JÁ É a comissão validada (o
          // relatório inteiro é o conjunto validado); não existe campo
          // `validatedCommission`. Ao-vivo não tem receita validada.
          receitaValidada:
            p.modo === "validado" ? numReais(n.totalCommission) : null,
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
function unixSeg(d: Date): number {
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
function erroDeCodigoConversao(code: number): ShopeeError {
  if (code === ERRO_RATE_LIMIT) {
    return new ShopeeError("chaves_invalidas", `Shopee rate-limit (10030) nas chaves da conta`);
  }
  if (code === ERRO_SEM_ACESSO) {
    return new ShopeeError("chaves_invalidas", `Shopee sem acesso à Open API (10035)`);
  }
  if (ERROS_INVALID_SIGN.includes(code)) {
    return new ShopeeError("chaves_invalidas", `Shopee assinatura inválida (${code})`);
  }
  if (code === ERRO_SUBID) {
    return new ShopeeError("subid_invalido", `Shopee rejeitou o subId (11001)`);
  }
  return new ShopeeError("chaves_invalidas", `Shopee falhou (código ${code})`);
}

function degradadoDe(par: ParCanonico): ProdutoCanonico {
  return {
    shopId: par.shopId,
    itemId: par.itemId,
    nome: null,
    precoMin: null,
    imagemUrl: null,
    comissaoRate: null,
    shopName: null,
    degradado: true,
  };
}

function produtoDeNode(par: ParCanonico, node: ProductOfferNode): ProdutoCanonico {
  const precoMin = node.priceMin != null ? Number.parseFloat(node.priceMin) : null;
  const comissao = node.commissionRate != null ? Number.parseFloat(node.commissionRate) : null;
  return {
    shopId: par.shopId,
    itemId: par.itemId,
    nome: node.productName ?? null,
    precoMin: precoMin != null && Number.isFinite(precoMin) ? precoMin : null,
    imagemUrl: node.imageUrl ?? null,
    comissaoRate: comissao != null && Number.isFinite(comissao) ? comissao : null,
    shopName: node.shopName ?? null,
    degradado: false,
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
export function criarRealShopeeClient(deps: RealClientDeps): ShopeeClient {
  const central = new RealCentral(deps);
  const agora = deps.agoraMs ?? Date.now;

  let conta: ClienteConta | undefined;
  if (deps.chavesConta && (deps.estadoChavesConta ?? "sem_acesso") === "ativa") {
    conta = new RealConta(deps.chavesConta, deps.transporte, agora);
  }

  return {
    kind: "real",
    central,
    ...(conta ? { conta } : {}),
  };
}
