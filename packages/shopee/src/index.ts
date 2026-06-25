// @divulga/shopee — o mecanismo Shopee.
//
// "Como falar com a Shopee": dado de produto (chave central, só-leitura) +
// conversão em link de afiliado (opcional, chaves da PRÓPRIA conta). Quem decide
// QUANDO usar cada um é a campanha (domain) — aqui mora só o mecanismo.
//
// Mapa dos módulos:
//  - types       : ParCanonico, ProdutoCanonico, DesfechoResolucao (3 desfechos),
//                  ChavesConta/ChaveCentral, SubIds, ShopeeError.
//  - url         : par canônico (shopId,itemId) — parse/reconstrução do link LIMPO.
//  - client      : ShopeeClient + ClienteCentral(só-leitura) + ClienteConta(gera link).
//  - real-client : cliente REAL — assinatura SHA256 + GraphQL + token-bucket +
//                  separação central/conta (REAL-ONLY, sem fake).
//  - from-env    : criarShopeeDoEnv — a fábrica REAL-ONLY de runtime (api/workers).
//  - assinatura  : SHA256(AppId+Timestamp+Payload+Secret) — REAL.
//  - graphql     : payloads productOfferV2 / generateShortLink — estrutura REAL.
//  - token-bucket: quota da chave central (global + teto por conta).
//  - anti-ssrf   : fetch seguro da thumbnail (bloqueia IP privado/metadata, ...).
//  - repos       : caches duráveis (@divulga/db + withConta).
//  - hash        : hash do link cru (chave de resolucao_cache).

export const PACKAGE_NAME = "@divulga/shopee";

export * from "./types.js";
export * from "./url.js";
export * from "./client.js";
export * from "./signature.js";
export * from "./graphql.js";
export * from "./health.js";
export * from "./token-bucket.js";
export * from "./anti-ssrf.js";
export * from "./hash.js";

// thumbnail : composição da imagem do card (sharp) a partir da imagem segura.
//             REUSA o fetch anti-SSRF de rede.ts (NÃO cria GET cru); devolve a
//             thumb 192px pronta p/ o jpegThumbnail do card.
export {
  composeHero,
  composeThumbnail,
  parseImageRef,
  type ComposedHero,
  type ThumbnailMode,
  type ParsedImageRef,
} from "./thumbnail.js";

export {
  createRealShopeeClient,
  type RealClientDeps,
  type Transport,
  type HttpResponse,
  type ShortlinkResolver,
} from "./real-client.js";

// from-env : a fábrica REAL-ONLY de runtime — constrói o ShopeeClient real a
//            partir do ambiente (chave central + I/O de rede real). É o que
//            api/workers usam; NÃO há mais caminho fake.
export {
  createShopeeFromEnv,
  centralKeyFromEnv,
  defaultCentralTokenBucket,
  type CreateShopeeFromEnvOpts,
} from "./from-env.js";

// rede : implementações REAIS de rede dos limites injetáveis (fetch nativo +
//        node:dns). É o que produção pluga em criarRealShopeeClient — a outra
//        metade do // VALIDAR-E2E (a chamada de rede de fato).
export {
  transportFetch,
  type TransportFetchOpts,
  dnsResolverNode,
  imageFetcher,
  secureImageFetcher,
  type FetcherOpts,
  secureShortlinkResolver,
  fetchRealThumbnail,
} from "./network.js";

export {
  getOrCreateCanonicalProduct,
  readResolution,
  saveResolution,
  getOrCreateAffiliateLink,
  registerSubidMap,
  readSubidMap,
  registerSubidCampaignMap,
  readSubidCampaignMap,
  isUniqueConflict,
  type ResolutionRecord,
  type ResolutionOutcomeDb,
  type AffiliateLinkKey,
} from "./repos.js";
