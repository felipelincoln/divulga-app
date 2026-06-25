// ShopeeClient — a interface pública do mecanismo Shopee.
//
// SEPARAÇÃO FÍSICA DE CAPACIDADES (a invariante central do doc):
//   - `ClienteCentral` (chave central, só-leitura) expõe SÓ `resolver` e
//     `buscarThumbnail`. NÃO tem método de gerar link. A impossibilidade de a
//     chave central gerar link de afiliado é garantida pelo TIPO (não há método
//     a chamar) E reforçada em runtime pelo flag `geraLink: false`.
//   - `ClienteConta` (chaves da PRÓPRIA conta) é o ÚNICO que expõe
//     `gerarLinkAfiliado`. Só existe quando há chaves da conta.
//   - `ShopeeClient` é a fachada: sempre tem o `central`; tem `conta` só quando
//     a conta cadastrou chaves (caso contrário, link genérico).
//
// (integracao-shopee §Dado do produto "A instância da chave central não expõe
// geração de link — separação física de capacidades" + §Garantias "teste falha
// se a central chamar generateShortLink".)

import type { SecureThumbnail } from "./anti-ssrf.js";
import type { ResolutionOutcome, CanonicalPair, SubIds } from "./types.js";

/**
 * Uma conversion do relatório Shopee (conversionReport / validatedReport),
 * normalizada. `utmContent` traz os subIds concatenados por hífen
 * (subId1-subId2-…); a reconciliação (@divulga/domain) faz o parse posicional.
 * `receitaValidada` presente ⇒ a Shopee VALIDOU; ausente/null ⇒ projeção ao-vivo.
 *
 * Estruturalmente idêntico ao `ConversionShopee` que `reconciliarComissao`
 * consome (metricas) — fechamento limpo sem acoplar domínio↔shopee por tipo.
 */
export interface ShopeeConversion {
  readonly conversionId: string;
  readonly utmContent: string;
  readonly liveRevenue: number;
  readonly validatedRevenue?: number | null;
}

/** Modo da puxada de relatório: ao-vivo (projeção) ou validado (confirmado). */
export type CommissionReportMode = "ao_vivo" | "validado";

/**
 * Cliente da CHAVE CENTRAL — só-leitura. Resolve/valida produto e busca a
 * thumbnail segura. NÃO tem `gerarLinkAfiliado`: a separação é física, não
 * convencional. O flag `geraLink` é SEMPRE `false` aqui (assertível em runtime).
 */
export interface CentralClient {
  /** Discriminador físico: a central NUNCA gera link. */
  readonly generatesLink: false;

  /**
   * Resolve um link cru → produto canônico OU um dos 3 desfechos. É essa
   * resolução que VALIDA o link (resolveu → válido; inválido_definitivo →
   * recusado; falha_transitoria → a campanha reagenda).
   */
  resolve(rawLink: string, accountId: string): Promise<ResolutionOutcome>;

  /**
   * Busca a thumbnail do produto via chave central, com defesa anti-SSRF
   * completa. Independe do auto-unfurl da Shopee e das chaves da conta.
   */
  fetchThumbnail(imageUrl: string): Promise<SecureThumbnail>;
}

/**
 * Cliente das CHAVES DA CONTA — o ÚNICO portador da capacidade de gerar link de
 * afiliado. Existe só quando a conta cadastrou chaves Shopee próprias.
 */
export interface AccountClient {
  /** Discriminador físico: só este gera link. */
  readonly generatesLink: true;

  /**
   * Converte o produto em link de afiliado SOB a conta (`generateShortLink`),
   * injetando `subId1`=campanha e `subId2`=grupo. Comissão cai na conta.
   * Reassina a cada chamada (timestamp fresco). Lança `chaves_invalidas` se as
   * chaves da conta falharam (→ a campanha pausa e notifica, nunca cai pra
   * genérico em silêncio).
   */
  generateAffiliateLink(product: CanonicalPair, subIds: SubIds): Promise<string>;

  /**
   * Puxa o relatório de comissão DA CONTA (`conversionReport` ao-vivo /
   * `validatedReport` confirmado), paginado por `scrollId`, assinado com as
   * chaves da conta. Devolve a lista normalizada que `reconciliarComissao`
   * consome. Janela ≤ 90d (integracao-shopee §Comissão).
   */
  pullCommissionReport(p: {
    readonly since: Date;
    readonly until: Date;
    readonly mode: CommissionReportMode;
  }): Promise<readonly ShopeeConversion[]>;
}

/**
 * Fachada do mecanismo Shopee p/ uma conta. `central` sempre presente (dado de
 * produto). `conta` presente só quando há chaves da conta (conversão opcional).
 * Quem decide CONVERTER ou não é a campanha (domain) — aqui mora só o mecanismo.
 */
export interface ShopeeClient {
  readonly kind: "real";
  readonly central: CentralClient;
  /** Só quando a conta tem chaves Shopee próprias (estado `ativa`). */
  readonly account?: AccountClient;
}
