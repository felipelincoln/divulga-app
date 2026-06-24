// MONTAGEM §2 — engine de cupom. montagem-do-post.md §Cupom / §Preço com desconto.
//
// Casa o cupom ANTES de aplicar (shopId × produto, preço × mínimo, validade,
// status). Cupom morto/inaplicável NÃO entra — degrada gracioso: o bloco
// {{cupom}} é omitido (sem De/Por sem economia). Calcula `preco_com_cupom`:
//   - fixo:       max(0, preço − valor)
//   - percentual: preço × (1 − valor/100), limitado ao TETO de desconto
// Nunca negativo. "Desconto efetivo zero" (preço_com_cupom == preço, p.ex.
// teto 0) também NÃO entra — sem economia, divulga sem cupom.

import type { Cupom, ProdutoCanonico } from "./tipos.js";

/** Arredonda a 2 casas (centavos) de forma estável. */
function arred2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

function mesmoShop(a: bigint | number, b: bigint | number): boolean {
  return BigInt(a) === BigInt(b);
}

/** Resultado da aplicação do cupom: aplicável + preço com desconto, ou não. */
export type CupomAplicado =
  | {
      readonly aplicavel: true;
      readonly codigo: string;
      readonly precoComCupom: number;
      readonly desconto: number;
    }
  | { readonly aplicavel: false; readonly motivo: string };

const NAO = (motivo: string): CupomAplicado => ({ aplicavel: false, motivo });

/**
 * Aplica o cupom ao produto, com todas as guardas de elegibilidade.
 * `agora` é injetado p/ determinismo (default: relógio real).
 */
export function aplicarCupom(
  produto: ProdutoCanonico,
  cupom: Cupom | null | undefined,
  agora: Date = new Date(),
): CupomAplicado {
  if (!cupom) return NAO("sem cupom");
  if (!cupom.ativo) return NAO("cupom inativo/desabilitado");

  const preco = produto.preco;
  if (preco === null || preco <= 0) return NAO("produto sem preço");

  // Validade (início/fim opcionais).
  if (cupom.validadeInicio && agora < cupom.validadeInicio) return NAO("fora da validade (antes do início)");
  if (cupom.validadeFim && agora > cupom.validadeFim) return NAO("vencido");

  // Restrição de loja.
  if (
    cupom.shopIdRestricao !== null &&
    cupom.shopIdRestricao !== undefined &&
    !mesmoShop(cupom.shopIdRestricao, produto.shopId)
  ) {
    return NAO("loja não casa com a restrição do cupom");
  }

  // Mínimo de compra.
  if (cupom.minimoCompra !== null && cupom.minimoCompra !== undefined && preco < cupom.minimoCompra) {
    return NAO("preço abaixo do mínimo de compra");
  }

  // Cálculo do desconto.
  let desconto: number;
  if (cupom.tipo === "fixo_reais") {
    desconto = cupom.valor;
  } else {
    // percentual — teto OBRIGATÓRIO.
    if (cupom.tetoDesconto === null || cupom.tetoDesconto === undefined) {
      return NAO("cupom percentual sem teto de desconto");
    }
    const bruto = preco * (cupom.valor / 100);
    desconto = Math.min(bruto, cupom.tetoDesconto);
  }

  desconto = arred2(Math.max(0, desconto));
  const precoComCupom = arred2(Math.max(0, preco - desconto));

  // fixo ≥ preço (preço zeraria) → não entra: não sobra produto pra divulgar.
  if (desconto >= preco) {
    return NAO("desconto ≥ preço (fixo ≥ preço)");
  }
  // Desconto efetivo zero (teto 0, sem economia) → não entra.
  if (precoComCupom >= preco || desconto <= 0) {
    return NAO("desconto efetivo zero");
  }

  return {
    aplicavel: true,
    codigo: cupom.codigo,
    precoComCupom,
    desconto: arred2(preco - precoComCupom),
  };
}
