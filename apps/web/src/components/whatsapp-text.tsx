import { Fragment, type ReactNode } from 'react'

// WHATSAPP TEXT — renders the WhatsApp markdown subset faithfully, so the campaign
// preview shows exactly what lands in the chat. Supported (per WhatsApp's formatting
// rules): *bold*, _italic_, ~strikethrough~, `inline code`, ```monospace``` (no inner
// formatting), bulleted lists (`- ` / `* `), numbered lists (`1. `), block quotes
// (`> `), auto-linked URLs, and preserved line breaks. Markers must touch the text
// (`*x*`, not `* x *`); bold/italic/strike nest, monospace/code do not.

// ── Inline parsing (recursive over the formatting markers) ────────────────────
type InlineRule = { re: RegExp; wrap: (inner: ReactNode, key: string) => ReactNode; recurse: boolean }

// Ordered: code/monospace first (they swallow markers literally), then the nestable
// emphasis markers. Inner of an emphasis marker may not re-contain its OWN marker
// (prevents greedy mismatches) but may contain the others → nesting via recursion.
const INLINE_RULES: InlineRule[] = [
  { re: /```([\s\S]+?)```/, recurse: false, wrap: (inner, k) => (
    <code key={k} className='whitespace-pre-wrap rounded bg-black/10 px-1 font-mono text-[0.9em] dark:bg-white/10'>{inner}</code>
  ) },
  { re: /`([^`\n]+?)`/, recurse: false, wrap: (inner, k) => (
    <code key={k} className='rounded bg-black/10 px-1 font-mono text-[0.9em] dark:bg-white/10'>{inner}</code>
  ) },
  { re: /\*(\S(?:[^*]*?\S)?)\*/, recurse: true, wrap: (inner, k) => <strong key={k} className='font-semibold'>{inner}</strong> },
  { re: /_(\S(?:[^_]*?\S)?)_/, recurse: true, wrap: (inner, k) => <em key={k}>{inner}</em> },
  { re: /~(\S(?:[^~]*?\S)?)~/, recurse: true, wrap: (inner, k) => <s key={k}>{inner}</s> },
]

const URL_SPLIT_RE = /(https?:\/\/[^\s]+)/g
const URL_TEST_RE = /^https?:\/\/[^\s]+$/

/** Auto-links bare URLs inside a plain-text run (no formatting markers left). */
function linkify(text: string, key: string): ReactNode {
  const parts = text.split(URL_SPLIT_RE)
  if (parts.length === 1) return text
  return (
    <Fragment key={key}>
      {parts.map((p, i) =>
        URL_TEST_RE.test(p) ? (
          <a
            key={i}
            href={p}
            target='_blank'
            rel='noopener noreferrer'
            className='text-sky-600 underline underline-offset-2 dark:text-sky-400'
          >
            {p}
          </a>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        )
      )}
    </Fragment>
  )
}

/** Recursively renders one line of inline-formatted text to React nodes. */
function renderInline(text: string, key: string): ReactNode[] {
  if (!text) return []
  // Find the earliest-matching rule across the string.
  let best: { rule: InlineRule; m: RegExpMatchArray; idx: number } | null = null
  for (const rule of INLINE_RULES) {
    const m = rule.re.exec(text)
    if (m && (best === null || m.index! < best.idx)) {
      best = { rule, m, idx: m.index! }
    }
  }
  if (!best) return [linkify(text, key)]

  const { rule, m, idx } = best
  const before = text.slice(0, idx)
  const after = text.slice(idx + m[0].length)
  const inner = m[1]
  const out: ReactNode[] = []
  if (before) out.push(linkify(before, `${key}b`))
  out.push(rule.wrap(rule.recurse ? renderInline(inner, `${key}i`) : inner, `${key}w`))
  if (after) out.push(...renderInline(after, `${key}a`))
  return out
}

// ── Block parsing (line-based: quote / bullet / numbered / paragraph) ─────────
type Block =
  | { kind: 'quote'; lines: string[] }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'ordered'; items: { n: string; text: string }[] }
  | { kind: 'lines'; lines: string[] }

const QUOTE_RE = /^>\s(.*)$/
const BULLET_RE = /^[-*]\s(.+)$/
const NUMBER_RE = /^(\d{1,2})\.\s(.+)$/

function parseBlocks(text: string): Block[] {
  const lines = text.split('\n')
  const blocks: Block[] = []
  for (const line of lines) {
    const q = QUOTE_RE.exec(line)
    const b = BULLET_RE.exec(line)
    const n = NUMBER_RE.exec(line)
    const last = blocks[blocks.length - 1]
    if (q) {
      if (last?.kind === 'quote') last.lines.push(q[1])
      else blocks.push({ kind: 'quote', lines: [q[1]] })
    } else if (b) {
      if (last?.kind === 'bullets') last.items.push(b[1])
      else blocks.push({ kind: 'bullets', items: [b[1]] })
    } else if (n) {
      if (last?.kind === 'ordered') last.items.push({ n: n[1], text: n[2] })
      else blocks.push({ kind: 'ordered', items: [{ n: n[1], text: n[2] }] })
    } else {
      if (last?.kind === 'lines') last.lines.push(line)
      else blocks.push({ kind: 'lines', lines: [line] })
    }
  }
  return blocks
}

/** Renders WhatsApp-formatted text. Block + inline faithful to the chat rendering. */
export function WhatsAppText({ text, className }: { text: string; className?: string }) {
  const blocks = parseBlocks(text)
  return (
    <div className={className}>
      {blocks.map((blk, i) => {
        if (blk.kind === 'quote') {
          return (
            <blockquote key={i} className='my-0.5 border-s-[3px] border-black/25 ps-2 text-current/90 dark:border-white/30'>
              {blk.lines.map((l, j) => (
                <div key={j}>{renderInline(l, `${i}-${j}`)}</div>
              ))}
            </blockquote>
          )
        }
        if (blk.kind === 'bullets') {
          return (
            <ul key={i} className='my-0.5 list-disc ps-5'>
              {blk.items.map((it, j) => (
                <li key={j}>{renderInline(it, `${i}-${j}`)}</li>
              ))}
            </ul>
          )
        }
        if (blk.kind === 'ordered') {
          return (
            <ol key={i} className='my-0.5 ps-5'>
              {blk.items.map((it, j) => (
                <li key={j} className='list-item' style={{ listStyle: 'none' }}>
                  <span className='me-1 tabular-nums text-current/70'>{it.n}.</span>
                  {renderInline(it.text, `${i}-${j}`)}
                </li>
              ))}
            </ol>
          )
        }
        // paragraph run of plain lines (preserve blank lines as spacing)
        return (
          <p key={i} className='whitespace-pre-wrap'>
            {blk.lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 ? <br /> : null}
                {l ? renderInline(l, `${i}-${j}`) : null}
              </Fragment>
            ))}
          </p>
        )
      })}
    </div>
  )
}
