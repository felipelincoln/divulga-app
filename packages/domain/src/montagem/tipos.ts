// MONTAGEM — tipos de entrada/saída (TS puro, ZERO I/O). montagem-do-post.md.
//
// A montagem é uma função pura: recebe os ingredientes JÁ resolvidos pela
// camada de cima (produto canônico, link pronto, cupom?, template, variáveis)
// e devolve o `Post` de @divulga/contracts. Não toca banco, não valida link,
// não decide afiliação, não re-comprime imagem — só calcula valores e preenche
// o template.
//
// Preços são `number` (reais, ex. 99.9) — a aritmética de cupom mora aqui e é
// arredondada a 2 casas (centavos). A camada de persistência traduz de/para
// Prisma `Decimal` na borda; a montagem permanece pura e determinística.

import type { Post } from "@divulga/contracts";

// ───────────────────────────────────────────────────────────────────────────
// PRODUTO CANÔNICO (snapshot já resolvido pela Integração Shopee).
// `imagemSegura` é a fonte normalizada/comprimida entregue por ela; a montagem
// só COMPÕE o quadro do card sobre ela (não re-comprime/re-valida).
// `degradado` = item fora do programa → card genérico (decidido na resolução).
// ───────────────────────────────────────────────────────────────────────────
export interface ProdutoCanonico {
  /** par canônico (shop × item) — identidade do produto. */
  readonly shopId: bigint | number;
  readonly itemId: bigint | number;
  readonly nome: string | null;
  /** preço base em reais; null = sem preço (não calcula desconto). */
  readonly preco: number | null;
  /** ref/URL opaca da imagem segura já normalizada; null = sem card. */
  readonly imagemSegura: string | null;
  /** item fora do programa → card cai pro genérico (resolução decide). */
  readonly degradado: boolean;
}

// ───────────────────────────────────────────────────────────────────────────
// CUPOM (biblioteca manual; entra só se aplicável). Campos = data-model §6.
// `validade` é o par início/fim (null = sem limite daquele lado).
// ───────────────────────────────────────────────────────────────────────────
export type CupomTipo = "fixo_reais" | "percentual";

export interface Cupom {
  readonly tipo: CupomTipo;
  /** R$ no fixo; pontos percentuais (0–100) no percentual. */
  readonly valor: number;
  /** teto de desconto em R$ — OBRIGATÓRIO no percentual. */
  readonly tetoDesconto: number | null;
  readonly codigo: string;
  /** restrição de loja: só aplica se casar com o shopId do produto. */
  readonly shopIdRestricao: bigint | number | null;
  /** mínimo de compra em R$ — preço deve alcançar. */
  readonly minimoCompra: number | null;
  readonly validadeInicio: Date | null;
  readonly validadeFim: Date | null;
  /** status manual (ativo/inativo) — inativo não entra. */
  readonly ativo: boolean;
}

// ───────────────────────────────────────────────────────────────────────────
// VARIÁVEIS — biblioteca por-tenant de textos alternados. Cada slug tem N
// valores; UM é sorteado por post de forma DETERMINÍSTICA por id_pedido.
// Lista vazia → resolve vazio (o sorteio nunca falha).
// O `slug` é sem o `$` (ex. "saudacao"); o template usa `$saudacao`.
// ───────────────────────────────────────────────────────────────────────────
export interface VariavelLib {
  readonly slug: string;
  readonly valores: readonly string[];
}

// ───────────────────────────────────────────────────────────────────────────
// CONTROLES DE PRÉVIA do card (config da campanha). campanha.md / data-model §3.
// Defaults: título on · descrição on · imagem original · fundo #ffffff.
// ───────────────────────────────────────────────────────────────────────────
export type PreviaImagem = "original" | "paisagem";

export interface PreviewConfig {
  /** card mostra o nome do produto. */
  readonly titulo: boolean;
  /** card mostra o preço. */
  readonly descricao: boolean;
  /** original (proporção nativa) ou paisagem (quadro 1200×630 → card grande). */
  readonly imagem: PreviaImagem;
  /** cor de fundo do quadro paisagem, hex #rrggbb (só usada em paisagem). */
  readonly corFundo: string;
}

export const PREVIEW_DEFAULT: PreviewConfig = {
  titulo: true,
  descricao: true,
  imagem: "original",
  corFundo: "#ffffff",
};

// ───────────────────────────────────────────────────────────────────────────
// ENTRADA da montagem — o que a campanha junta e passa.
//   - `idPedido`  : semente determinística do sorteio de variável (render 1×).
//   - `template`  : corpo + version (já validado na edição; aqui revalidamos).
//   - `link`      : JÁ pronto/validado pela camada de cima (genérico/afiliado).
//   - `modo`      : card (preview de link) vs mídia (arquivo de imagem).
// ───────────────────────────────────────────────────────────────────────────
export interface TemplateRef {
  readonly corpo: string;
  readonly version: number;
}

export type ModoPost = "card" | "midia";

export interface MontagemEntrada {
  readonly idPedido: string;
  readonly produto: ProdutoCanonico;
  /** link de produto JÁ resolvido (genérico ou afiliado) — só é inserido. */
  readonly link: string;
  readonly template: TemplateRef;
  readonly variaveis: readonly VariavelLib[];
  readonly cupom?: Cupom | null;
  readonly preview: PreviewConfig;
  readonly modo: ModoPost;
}

// ───────────────────────────────────────────────────────────────────────────
// SAÍDA — o Post de contracts + o template_version que viaja no pedido.
// ───────────────────────────────────────────────────────────────────────────
export interface MontagemResultado {
  readonly post: Post;
  readonly templateVersion: number;
}

// Ramo degradado: produto inválido → a montagem RECUSA montar (bloqueia, não
// renderiza link vazio). Lançada por `montarPost`.
export class ProdutoInvalidoError extends Error {
  constructor(motivo: string) {
    super(`montagem recusada: ${motivo}`);
    this.name = "ProdutoInvalidoError";
  }
}

// Template mal-formado (bloco não-balanceado). Lançada pelo parser.
export class TemplateMalFormadoError extends Error {
  constructor(motivo: string) {
    super(`template mal-formado: ${motivo}`);
    this.name = "TemplateMalFormadoError";
  }
}
