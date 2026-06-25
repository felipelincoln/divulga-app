// ASSEMBLY — price formatting (BRL). TEXT formatting (bold *, strikethrough ~,
// etc.) is the USER's authorship in the template — assembly does NOT inject or
// transform it: it travels literally in the body and WhatsApp interprets it on
// the client. Here we only format the numeric price VALUE stably/deterministically.
//
// The "De: ~$preco~ / Por: *$preco_com_cupom*" case is pure template: the user
// puts the ~ and * markers around the tags; assembly only substitutes $preco and
// $preco_com_cupom with the formatted numbers.

/** Formats a price in reais as "R$ 99,90" (pt-BR, 2 decimals, comma). */
export function formatPrice(v: number): string {
  const fixed = v.toFixed(2); // "99.90"
  const [integer, cents] = fixed.split(".");
  // thousands separator with a dot.
  const withThousands = integer!.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${withThousands},${cents}`;
}
