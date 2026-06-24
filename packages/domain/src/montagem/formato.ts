// MONTAGEM — formatação de preço (BRL). A formatação de TEXTO (negrito *, riscado
// ~, etc.) é autoria do USUÁRIO no template — a montagem NÃO a injeta nem a
// transforma: ela viaja literal no corpo e o WhatsApp a interpreta no cliente.
// Aqui só formatamos o VALOR numérico do preço de forma estável/determinística.
//
// O caso "De: ~$preco~ / Por: *$preco_com_cupom*" é puro template: o usuário põe
// os marcadores ~ e * em volta das tags; a montagem só substitui $preco e
// $preco_com_cupom pelos números formatados.

/** Formata um preço em reais como "R$ 99,90" (pt-BR, 2 casas, vírgula). */
export function formatarPreco(v: number): string {
  const fixed = v.toFixed(2); // "99.90"
  const [inteiro, centavos] = fixed.split(".");
  // separador de milhar com ponto.
  const comMilhar = inteiro!.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${comMilhar},${centavos}`;
}
