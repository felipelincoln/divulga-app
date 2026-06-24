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

import type { ThumbnailSegura } from "./anti-ssrf.js";
import type { DesfechoResolucao, ParCanonico, SubIds } from "./types.js";

/**
 * Cliente da CHAVE CENTRAL — só-leitura. Resolve/valida produto e busca a
 * thumbnail segura. NÃO tem `gerarLinkAfiliado`: a separação é física, não
 * convencional. O flag `geraLink` é SEMPRE `false` aqui (assertível em runtime).
 */
export interface ClienteCentral {
  /** Discriminador físico: a central NUNCA gera link. */
  readonly geraLink: false;

  /**
   * Resolve um link cru → produto canônico OU um dos 3 desfechos. É essa
   * resolução que VALIDA o link (resolveu → válido; inválido_definitivo →
   * recusado; falha_transitoria → a campanha reagenda).
   */
  resolver(linkCru: string, contaId: string): Promise<DesfechoResolucao>;

  /**
   * Busca a thumbnail do produto via chave central, com defesa anti-SSRF
   * completa. Independe do auto-unfurl da Shopee e das chaves da conta.
   */
  buscarThumbnail(imagemUrl: string): Promise<ThumbnailSegura>;
}

/**
 * Cliente das CHAVES DA CONTA — o ÚNICO portador da capacidade de gerar link de
 * afiliado. Existe só quando a conta cadastrou chaves Shopee próprias.
 */
export interface ClienteConta {
  /** Discriminador físico: só este gera link. */
  readonly geraLink: true;

  /**
   * Converte o produto em link de afiliado SOB a conta (`generateShortLink`),
   * injetando `subId1`=campanha e `subId2`=grupo. Comissão cai na conta.
   * Reassina a cada chamada (timestamp fresco). Lança `chaves_invalidas` se as
   * chaves da conta falharam (→ a campanha pausa e notifica, nunca cai pra
   * genérico em silêncio).
   */
  gerarLinkAfiliado(produto: ParCanonico, subIds: SubIds): Promise<string>;
}

/**
 * Fachada do mecanismo Shopee p/ uma conta. `central` sempre presente (dado de
 * produto). `conta` presente só quando há chaves da conta (conversão opcional).
 * Quem decide CONVERTER ou não é a campanha (domain) — aqui mora só o mecanismo.
 */
export interface ShopeeClient {
  readonly kind: "fake" | "real";
  readonly central: ClienteCentral;
  /** Só quando a conta tem chaves Shopee próprias (estado `ativa`). */
  readonly conta?: ClienteConta;
}
