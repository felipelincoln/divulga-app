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
//  - fake-client : FakeShopeeClient — determinístico, sem rede (dev/testes).
//  - real-client : cliente REAL — assinatura SHA256 + GraphQL + token-bucket +
//                  separação central/conta (rede marcada // VALIDAR-E2E).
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
export * from "./assinatura.js";
export * from "./graphql.js";
export * from "./token-bucket.js";
export * from "./anti-ssrf.js";
export * from "./hash.js";

export { criarFakeShopeeClient } from "./fake-client.js";
export {
  criarRealShopeeClient,
  type RealClientDeps,
  type Transporte,
  type RespostaHttp,
  type ResolvedorEncurtado,
} from "./real-client.js";

// rede : implementações REAIS de rede dos limites injetáveis (fetch nativo +
//        node:dns). É o que produção pluga em criarRealShopeeClient — a outra
//        metade do // VALIDAR-E2E (a chamada de rede de fato).
export {
  transporteFetch,
  type TransporteFetchOpts,
  dnsResolverNode,
  fetcherImagem,
  fetcherImagemSeguro,
  type FetcherOpts,
  resolvedorEncurtadoSeguro,
  buscarThumbnailReal,
} from "./rede.js";

export {
  getOrCreateProdutoCanonico,
  lerResolucao,
  gravarResolucao,
  getOrCreateLinkAfiliado,
  registrarSubidMapa,
  lerSubidMapa,
  ehConflitoUnico,
  type RegistroResolucao,
  type ResolucaoDesfechoDb,
  type ChaveLinkAfiliado,
} from "./repos.js";
