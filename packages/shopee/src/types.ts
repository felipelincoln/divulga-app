// @divulga/shopee — tipos do domínio Shopee.
//
// Fonte de comportamento: /Users/felipe/Repos/divulga/integracao-shopee.md +
// planejamento/01-data-model.md §4-5.
//
// Aqui mora SÓ "como falar com a Shopee": o dado de produto (via chave central,
// só-leitura) e a conversão em link de afiliado (opcional, sob as chaves da
// PRÓPRIA conta). Quem decide QUANDO usar cada um é a campanha (domain) — este
// pacote expõe só o mecanismo.

import { z } from "zod";

// ────────────────────────────────────────────────────────────────────────────
// Par canônico do produto
// ────────────────────────────────────────────────────────────────────────────

/**
 * Par canônico `(shopId, itemId)` — a identidade estável de um produto Shopee.
 * O link postado é SEMPRE reconstruído deste par (link limpo), NUNCA o
 * `originUrl` colado — assim nenhum subId/afiliado de terceiro embutido no link
 * de entrada vaza pro post. (integracao-shopee §Conversão "reconstruído a
 * partir do par canônico").
 *
 * `shopId`/`itemId` são `bigint`: a Shopee BR usa ids de 64 bits (a coluna no
 * schema é `bigint`). Vão inline como `Int` na query GraphQL (variável Int64 é
 * rejeitada — erro 10010).
 */
export interface CanonicalPair {
  readonly shopId: bigint;
  readonly itemId: bigint;
}

export const canonicalPairSchema = z.object({
  shopId: z.bigint(),
  itemId: z.bigint(),
});

// ────────────────────────────────────────────────────────────────────────────
// Produto canônico (dado resolvido pela chave central)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Dado de produto resolvido via chave central (`productOfferV2`). Campos podem
 * vir nulos quando o item está fora do programa de afiliados (`degradado`):
 * card só com link, segue enviando — o clique não depende do nome.
 * (integracao-shopee §Dado do produto "Item fora do programa = inválido-
 * definitivo de DADOS, nunca erro fatal. Degrada pra card sem nome/preço").
 */
export interface CanonicalProduct {
  readonly shopId: bigint;
  readonly itemId: bigint;
  readonly name: string | null;
  /** Preço mínimo em reais (string crua "12.34" → number). */
  readonly priceMin: number | null;
  readonly imageUrl: string | null;
  /** Taxa de comissão (fração, ex. 0.05). */
  readonly commissionRate: number | null;
  readonly shopName: string | null;
  /** Item fora do programa → card genérico (sem nome/preço). */
  readonly degraded: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Os 3 DESFECHOS da resolução (consumidos pela campanha)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Resolver um link tem EXATAMENTE 3 desfechos, que a campanha consome:
 *  - `resolvido`          → produto válido {nome, preço, imagem, comissão};
 *                           inclui o caso degradado (item fora do programa, mas
 *                           o par canônico resolveu → segue enviando).
 *  - `invalido_definitivo`→ link recusado (não é produto / par não resolve).
 *  - `falha_transitoria`  → timeout/5xx/rede. O módulo CLASSIFICA e DEVOLVE sem
 *                           retentar; quem reagenda a retentativa é a campanha.
 *                           (Exceção: 10030 rate-limit tem backoff interno antes
 *                           de degradar — ver token-bucket.)
 * (integracao-shopee §Dado do produto "Classifica o resultado em 3 desfechos".)
 */
export type ResolutionOutcome =
  | { readonly type: "resolvido"; readonly product: CanonicalProduct }
  | { readonly type: "invalido_definitivo"; readonly reason: string }
  | { readonly type: "falha_transitoria"; readonly reason: string };

// ────────────────────────────────────────────────────────────────────────────
// Chaves da conta (geram link de afiliado) vs chave central (só-leitura)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Chaves Shopee da PRÓPRIA conta — o ÚNICO portador da capacidade de gerar link
 * de afiliado. O `appSecret` chega DECIFRADO (em memória, pelo worker de
 * assinatura) — nunca persistido decifrado, nunca logado junto do payload.
 * (integracao-shopee §Segredos / §Direção "SHA256(AppId+Timestamp+Payload+Secret)".)
 */
export interface AccountKeys {
  readonly appId: string;
  /** appSecret DECIFRADO em memória (do envelope KMS). Nunca logar c/ payload. */
  readonly appSecret: string;
}

/**
 * Chave CENTRAL — credencial da plataforma, compartilhada, usada SÓ pra ler
 * produto. Marcada nominalmente como só-leitura; a separação FÍSICA de
 * capacidades (não-geração de link) é garantida pelo `ClienteCentral` não
 * expor `gerarLinkAfiliado` (ver client.ts). Aqui guardamos só o material de
 * assinatura.
 */
export interface CentralKey {
  readonly appId: string;
  readonly appSecret: string;
}

// ────────────────────────────────────────────────────────────────────────────
// subId — atribuição por campanha × grupo
// ────────────────────────────────────────────────────────────────────────────

/**
 * `subId1` = campanha, `subId2` = grupo. Voltam concatenados num `utmContent`
 * único separados por HÍFEN no relatório → recupera por parse posicional. Por
 * isso cada valor é alfanumérico SEM hífen/underscore (a Shopee rejeita `-`/`_`
 * no subId — erro 11001), ≤50 chars, namespaced. (integracao-shopee §subId.)
 */
export interface SubIds {
  /** subId1 = campanha. */
  readonly campaign: string;
  /** subId2 = grupo. */
  readonly group: string;
}

/** Separador posicional do utmContent no relatório Shopee. */
export const UTM_SEP = "-";
/** Charset/limite que o subId aceita (alfanum, sem `-`/`_`, ≤50). */
export const SUBID_RE = /^[A-Za-z0-9]{1,50}$/;

/** Lança se um subId viola a regra da Shopee (erro 11001 / parse posicional). */
export function assertSubIdValid(value: string, label: string): void {
  if (!SUBID_RE.test(value)) {
    throw new ShopeeError(
      "subid_invalido",
      `subId ${label} inválido: "${value}" — precisa ser alfanumérico, sem "-"/"_", 1..50 chars (Shopee erro 11001)`,
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Erros tipados
// ────────────────────────────────────────────────────────────────────────────

export type ShopeeErrorKind =
  | "subid_invalido"
  | "link_invalido"
  | "erro_transitorio"
  | "ssrf_bloqueado"
  | "central_nao_gera_link" // INVARIANTE física: chave central nunca gera link
  | "quota_esgotada"
  | "chaves_invalidas";

/** Erro de domínio do pacote Shopee — `kind` discrimina o caso. */
export class ShopeeError extends Error {
  constructor(
    readonly kind: ShopeeErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ShopeeError";
  }
}
