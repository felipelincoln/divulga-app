// Template helpers shared by the campaign create/edit form: the system-tag
// palette and the balanced-block validation. Templates are now INLINE on the
// campaign (no standalone Template entity / no backend validate endpoint), so
// the `{{ }}` balance check runs client-side here.

// System tags inserted by the palette (montagem-do-post.md). The user's own
// $variables come from trpc.variables.list (`name` is the bare token; UI prefixes `$`).
export const SYSTEM_TAGS = [
  '$nome_produto',
  '$preco',
  '$preco_com_cupom',
  '$cupom',
  '$link_produto',
] as const

// Coupon blocks: {{cupom}}…{{/cupom}} (when there is a coupon) and
// {{^cupom}}…{{/cupom}} (when there isn't). Offered as ready-to-insert snippets.
export const COUPON_BLOCKS = [
  { label: '{{cupom}}…{{/cupom}}', snippet: '{{cupom}}{{/cupom}}' },
  { label: '{{^cupom}}…{{/cupom}}', snippet: '{{^cupom}}{{/cupom}}' },
] as const

export type TemplateValidation =
  | { ok: true }
  | { ok: false; message: string }

// Balanced-block validation: every {{cupom}} / {{^cupom}} must be matched by a
// {{/cupom}}, properly nested, and no stray closing tag. Mirrors the domain
// parser's contract without calling the backend.
//
// NO internal whitespace allowed: the domain parser (packages/domain/src/
// assembly/template-parse.ts RE_OPEN/RE_CLOSE) has no `\s*`, so `{{ cupom }}`
// is rendered as LITERAL text there. Tolerating it here would let a template
// "validate" yet leak raw braces into the WhatsApp message (audit #2).
export function validateTemplateBody(body: string): TemplateValidation {
  const tokenRe = /\{\{(\^?cupom|\/cupom)\}\}/g
  const stack: string[] = []
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(body)) !== null) {
    const tag = match[1]
    if (tag === '/cupom') {
      if (stack.length === 0) {
        return {
          ok: false,
          message: 'Bloco {{/cupom}} sem abertura correspondente.',
        }
      }
      stack.pop()
    } else {
      // '^cupom' or 'cupom' → opening tag.
      stack.push(tag)
    }
  }
  if (stack.length > 0) {
    return {
      ok: false,
      message: 'Bloco de cupom aberto sem o {{/cupom}} correspondente.',
    }
  }
  return { ok: true }
}
