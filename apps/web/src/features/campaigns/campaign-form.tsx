import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, CheckCircle2, Loader2, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC, useTRPCClient } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
import { Button } from '@/components/ui/button'
import { WhatsAppText } from '@/components/whatsapp-text'
import {
  Combobox,
  ComboboxAnchor,
  ComboboxBadgeItem,
  ComboboxBadgeList,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxTrigger,
} from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Mention,
  MentionContent,
  MentionInput,
  MentionItem,
} from '@/components/ui/mention'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  COUPON_BLOCKS,
  SYSTEM_TAGS,
  validateTemplateBody,
} from './template-tags'

// Radix Select can't use value="" — sentinel for the "none" option.
const NONE = '__nenhum__'

// Days-of-week picker labels (0 = Sunday … 6 = Saturday).
const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Dom' },
  { value: 1, label: 'Seg' },
  { value: 2, label: 'Ter' },
  { value: 3, label: 'Qua' },
  { value: 4, label: 'Qui' },
  { value: 5, label: 'Sex' },
  { value: 6, label: 'Sáb' },
]

// Rendered Post shape (from @divulga/contracts via campaigns.preview → { post }).
type RenderedPost = {
  type: 'card' | 'media'
  text: string
  media?: { type: string; ref: string; caption?: string }
  preview?: { title?: string; description?: string; image?: string }
}

// Interval unit for the cadence between dispatches.
export type IntervalUnit = 'minutes' | 'seconds'

// Editable form state shared by create + edit.
export type CampaignFormValues = {
  name: string
  templateBody: string
  couponV2Ids: string[] // CouponV2 library ids (multi)
  targetGroupIds: string[]
  noWindow: boolean // true = 24/7 (window: null)
  windowStart: string // "HH:MM"
  windowEnd: string // "HH:MM"
  interval: string // numeric value (in `intervalUnit`), as a string for the number input
  intervalUnit: IntervalUnit
  daysOfWeek: number[]
  entryGroupJid: string
  convertAffiliate: boolean
  previewTitle: boolean
  previewDescription: boolean
  previewImage: 'original' | 'landscape'
  previewBackgroundColor: string
  previewMode: 'card' | 'media'
}

export function emptyFormValues(): CampaignFormValues {
  return {
    name: '',
    templateBody: '',
    couponV2Ids: [],
    targetGroupIds: [],
    noWindow: false,
    windowStart: '08:00',
    windowEnd: '23:00',
    interval: '10',
    intervalUnit: 'minutes',
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    entryGroupJid: '',
    convertAffiliate: false,
    previewTitle: true,
    previewDescription: true,
    previewImage: 'original',
    previewBackgroundColor: '#ffffff',
    previewMode: 'card',
  }
}

// Converts a value+unit into milliseconds (the backend's canonical interval).
function intervalToMs(value: number, unit: IntervalUnit): number {
  return Math.round(unit === 'seconds' ? value * 1000 : value * 60_000)
}

// ═════════════════════════════════════════════════════════════════════════════
// LIVE PREVIEW — faux-WhatsApp bubble, debounced + race-guarded.
//
// Debounces ~400ms over {templateBody, couponV2Ids, preview}, calls
// trpc.campaigns.preview imperatively, and guards against out-of-order responses
// with a monotonic request-id ref: a slow stale response can't overwrite newer
// text (we drop any response whose id is not the latest one fired).
// ═════════════════════════════════════════════════════════════════════════════
function LivePreview({
  templateBody,
  couponV2Ids,
  preview,
}: {
  templateBody: string
  couponV2Ids: string[]
  preview: {
    title: boolean
    description: boolean
    image: 'original' | 'landscape'
    backgroundColor: string
    mode: 'card' | 'media'
  }
}) {
  const client = useTRPCClient()
  const [post, setPost] = useState<RenderedPost | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  // Monotonic id: only the latest request is allowed to write state.
  const reqIdRef = useRef(0)

  // Stable key over the inputs that affect the rendered post.
  const depsKey = JSON.stringify({ templateBody, couponV2Ids, preview })

  useEffect(() => {
    if (!templateBody.trim()) {
      setPost(null)
      setError(null)
      setLoading(false)
      return
    }
    const myId = ++reqIdRef.current
    setLoading(true)
    const handle = setTimeout(() => {
      client.campaigns.preview
        .query({
          templateBody,
          ...(couponV2Ids.length > 0 ? { couponV2Ids } : {}),
          preview: {
            title: preview.title,
            description: preview.description,
            image: preview.image,
            backgroundColor: preview.backgroundColor,
            mode: preview.mode,
          },
        })
        .then((res) => {
          // RACE GUARD: ignore stale responses (a newer request was fired).
          if (myId !== reqIdRef.current) return
          setPost(res.post as RenderedPost)
          setError(null)
          setLoading(false)
        })
        .catch((e: unknown) => {
          if (myId !== reqIdRef.current) return
          setPost(null)
          setError(e instanceof Error ? e.message : 'Falha ao renderizar a prévia')
          setLoading(false)
        })
    }, 400)
    return () => clearTimeout(handle)
    // depsKey captures all rendering inputs; client is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depsKey])

  return (
    <div className='space-y-2'>
      <Label className='text-muted-foreground'>Prévia ao vivo</Label>
      <div className='rounded-lg border bg-muted/30 p-3'>
        {!templateBody.trim() ? (
          <p className='py-8 text-center text-xs text-muted-foreground'>
            Escreva o template para ver a prévia.
          </p>
        ) : error ? (
          <div className='flex items-start gap-2 py-4 text-xs text-destructive'>
            <AlertCircle className='mt-0.5 size-4 shrink-0' />
            <span>{error}</span>
          </div>
        ) : (
          <div className='relative'>
            {loading ? (
              <div className='absolute end-1 top-1'>
                <Loader2 className='size-3 animate-spin text-muted-foreground' />
              </div>
            ) : null}
            {/* faux WhatsApp bubble */}
            <div className='max-w-sm rounded-lg rounded-tl-none bg-background p-2 shadow-sm ring-1 ring-border'>
              {post?.preview?.image ? (
                <img
                  src={post.preview.image}
                  alt=''
                  className='mb-2 max-h-40 w-full rounded-md object-cover'
                  onError={(e) => {
                    e.currentTarget.style.display = 'none'
                  }}
                />
              ) : null}
              {post?.media?.ref ? (
                <img
                  src={post.media.ref}
                  alt=''
                  className='mb-2 max-h-40 w-full rounded-md object-cover'
                  onError={(e) => {
                    e.currentTarget.style.display = 'none'
                  }}
                />
              ) : null}
              {post?.preview?.title || post?.preview?.description ? (
                <div className='mb-2 rounded-md border-s-2 border-primary bg-muted/40 px-2 py-1'>
                  {post.preview.title ? (
                    <p className='text-xs font-medium'>{post.preview.title}</p>
                  ) : null}
                  {post.preview.description ? (
                    <p className='text-xs text-muted-foreground'>
                      {post.preview.description}
                    </p>
                  ) : null}
                </div>
              ) : null}
              <WhatsAppText
                className='text-sm leading-snug [&_p]:min-h-[1em]'
                text={post?.text ?? post?.media?.caption ?? ''}
              />
              {/* WhatsApp shows the message time bottom-right of the bubble. */}
              <div className='mt-0.5 text-end text-[10px] text-muted-foreground'>
                {new Date().toLocaleTimeString('pt-BR', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════════════════════
// Inline TEMPLATE editor — diceUI Mention (`$`-trigger inserts a `$name` token at
// the caret) over a multi-line textarea, + a system-tag palette + live {{ }}
// balance validation. The body is bound to `value`/`onChange` (templateBody).
//
// Mention API used: <Mention trigger="$" inputValue onInputValueChange> drives the
// text; selecting a <MentionItem value="name"> inserts `$name` (trigger+value) at
// the caret. We DON'T track `value`/`onValueChange` (the list of inserted tokens)
// since the template is free text — only the rendered string matters.
// ═════════════════════════════════════════════════════════════════════════════
function TemplateEditor({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  const trpc = useTRPC()
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // User's $variables (VariableV2 library — `name` is the bare token, e.g. "cta").
  const variablesQuery = useQuery(trpc.variables.list.queryOptions({}))
  const userVariables = variablesQuery.data?.items ?? []

  const validation = useMemo(() => validateTemplateBody(value), [value])

  // Inserts a literal token (system tag / coupon block) at the caret of the
  // Mention textarea (falls back to append). $variables go through the Mention
  // `$`-trigger picker instead.
  function insert(token: string) {
    const el = textareaRef.current
    if (!el) {
      onChange(value ? `${value} ${token}` : token)
      return
    }
    const start = el.selectionStart ?? value.length
    const end = el.selectionEnd ?? value.length
    const next = value.slice(0, start) + token + value.slice(end)
    onChange(next)
    // restore caret just after the inserted token.
    requestAnimationFrame(() => {
      el.focus()
      const pos = start + token.length
      el.setSelectionRange(pos, pos)
    })
  }

  return (
    <div className='space-y-3'>
      <div className='space-y-2'>
        <Label htmlFor='campanha-template'>Template da mensagem</Label>
        <Mention
          trigger='$'
          inputValue={value}
          onInputValueChange={onChange}
        >
          <MentionInput
            asChild
            id='campanha-template'
            placeholder={
              '🔥 *$nome_produto*\n{{cupom}}De ~R$ $preco~ Por *R$ $preco_com_cupom* 🎟️ $cupom{{/cupom}}{{^cupom}}💰 R$ $preco{{/cupom}}\n🛒 $link_produto'
            }
          >
            <textarea ref={textareaRef} className='min-h-40 font-mono text-sm' />
          </MentionInput>
          <MentionContent>
            {/* SYSTEM variables (always available) — resolved at send time. */}
            {SYSTEM_TAGS.map((t) => {
              const name = t.replace(/^\$/, '')
              return (
                <MentionItem key={t} value={name} label={name}>
                  <span className='font-mono text-xs'>${name}</span>
                  <span className='ml-2 text-[10px] text-muted-foreground'>sistema</span>
                </MentionItem>
              )
            })}
            {/* USER variables (variable_v2). */}
            {userVariables.map((v) => (
              <MentionItem key={v.id} value={v.name} label={v.name}>
                <span className='font-mono text-xs'>${v.name}</span>
              </MentionItem>
            ))}
          </MentionContent>
        </Mention>
        <p className='text-xs text-muted-foreground'>
          Digite <span className='font-mono'>$</span> para inserir uma variável.
        </p>
      </div>

      {/* validation feedback */}
      {value.trim() ? (
        <div
          className={cn(
            'flex items-center gap-2 text-xs',
            validation.ok ? 'text-green-600 dark:text-green-400' : 'text-destructive'
          )}
        >
          {validation.ok ? (
            <>
              <CheckCircle2 className='size-4' />
              <span>Blocos de cupom balanceados.</span>
            </>
          ) : (
            <>
              <XCircle className='size-4' />
              <span>{validation.message}</span>
            </>
          )}
        </div>
      ) : null}

      {/* coupon BLOCKS — {{cupom}}…{{/cupom}} conditional syntax (not a $variable,
          so it can't go in the $ mention picker). */}
      <div className='space-y-2'>
        <p className='text-xs font-medium text-muted-foreground'>Blocos de cupom</p>
        <div className='flex flex-wrap gap-2'>
          {COUPON_BLOCKS.map((b) => (
            <button
              key={b.label}
              type='button'
              onClick={() => insert(b.snippet)}
              className='rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs hover:bg-muted'
              title='Inserir bloco'
            >
              {b.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════════════════════
// The shared CAMPAIGN FORM body (create + edit). Returns the controlled fields
// and a `buildPayload` for the mutation. The parent owns open/submit wiring.
// ═════════════════════════════════════════════════════════════════════════════
export function CampaignFormFields({
  values,
  setValues,
}: {
  values: CampaignFormValues
  setValues: React.Dispatch<React.SetStateAction<CampaignFormValues>>
}) {
  const trpc = useTRPC()

  const groupsQuery = useQuery(trpc.groups.list.queryOptions({}))
  const groups = groupsQuery.data?.items ?? []
  // CouponV2 library — items are { id, name, ... }.
  const couponsQuery = useQuery(trpc.coupons.list.queryOptions({}))
  const coupons = couponsQuery.data?.items ?? []
  const shopeeQuery = useQuery(
    trpc.config.shopee.get.queryOptions(undefined, {
      // identity select re-anchors the type (same pattern as shopee-form.tsx).
      select: (d): { state: string } => d as unknown as { state: string },
    })
  )
  // Only trust active/inactive once the query has SETTLED — during the initial
  // fetch `data` is undefined, so `shopeeActive` would be a false negative and
  // wrongly force-off a persisted convertAffiliate on edit (see audit #1).
  const shopeeResolved = shopeeQuery.isSuccess
  const shopeeActive = shopeeResolved && shopeeQuery.data?.state === 'active'

  // Force convertAffiliate off only once we KNOW Shopee isn't active.
  useEffect(() => {
    if (shopeeResolved && !shopeeActive && values.convertAffiliate) {
      setValues((v) => ({ ...v, convertAffiliate: false }))
    }
  }, [shopeeResolved, shopeeActive, values.convertAffiliate, setValues])

  function patch(p: Partial<CampaignFormValues>) {
    setValues((v) => ({ ...v, ...p }))
  }

  function toggleDay(day: number) {
    setValues((v) => ({
      ...v,
      daysOfWeek: v.daysOfWeek.includes(day)
        ? v.daysOfWeek.filter((d) => d !== day)
        : [...v.daysOfWeek, day].sort((a, b) => a - b),
    }))
  }

  return (
    <div className='grid gap-6 lg:grid-cols-2'>
      {/* ── LEFT: settings grouped into collapsible accordions ── */}
      <Accordion type='multiple' defaultValue={['mensagem']} className='space-y-2'>
        <AccordionItem value='mensagem' className='rounded-md border px-3'>
          <AccordionTrigger className='py-3 text-sm font-medium'>
            Mensagem &amp; variáveis
          </AccordionTrigger>
          <AccordionContent className='space-y-4 pb-4'>
        {/* Name */}
        <div className='space-y-2'>
          <Label htmlFor='campanha-nome'>Nome</Label>
          <Input
            id='campanha-nome'
            value={values.name}
            onChange={(e) => patch({ name: e.target.value })}
            placeholder='Ex.: Ofertas do dia'
          />
        </div>

        {/* Inline template editor */}
        <TemplateEditor
          value={values.templateBody}
          onChange={(templateBody) => patch({ templateBody })}
        />
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value='publico' className='rounded-md border px-3'>
          <AccordionTrigger className='py-3 text-sm font-medium'>
            Público
          </AccordionTrigger>
          <AccordionContent className='space-y-4 pb-4'>
        {/* Entry group */}
        <div className='space-y-2'>
          <Label>Grupo de entrada</Label>
          <Select
            value={values.entryGroupJid || NONE}
            onValueChange={(v) =>
              patch({ entryGroupJid: v === NONE ? '' : v })
            }
          >
            <SelectTrigger>
              <SelectValue
                placeholder={
                  groupsQuery.isLoading ? 'Carregando…' : 'Sem grupo de entrada'
                }
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>Sem grupo de entrada</SelectItem>
              {groups.map((g) => (
                <SelectItem key={g.id} value={g.jid}>
                  {g.subject ?? g.jid}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className='text-xs text-muted-foreground'>
            Os links postados neste grupo alimentam a campanha.
          </p>
        </div>

        {/* Target output groups (multi, searchable) — the exit groups */}
        <div className='space-y-2'>
          <Label>Grupos de saída</Label>
          {groupsQuery.isError ? (
            <p className='text-xs text-destructive'>
              Não foi possível carregar os grupos.
            </p>
          ) : (
            <Combobox
              multiple
              value={values.targetGroupIds}
              onValueChange={(ids) => patch({ targetGroupIds: ids })}
            >
              <ComboboxAnchor className='h-auto min-h-9 flex-wrap py-1.5'>
                <ComboboxBadgeList>
                  {values.targetGroupIds.map((id) => {
                    const g = groups.find((x) => x.id === id)
                    return (
                      <ComboboxBadgeItem key={id} value={id}>
                        {g?.subject ?? g?.jid ?? id}
                      </ComboboxBadgeItem>
                    )
                  })}
                </ComboboxBadgeList>
                <ComboboxInput
                  placeholder={
                    groupsQuery.isLoading ? 'Carregando…' : 'Buscar grupo…'
                  }
                />
                <ComboboxTrigger />
              </ComboboxAnchor>
              <ComboboxContent>
                <ComboboxEmpty>Nenhum grupo encontrado.</ComboboxEmpty>
                {groups.map((g) => (
                  <ComboboxItem key={g.id} value={g.id} label={g.subject ?? g.jid}>
                    {g.subject ?? g.jid}
                  </ComboboxItem>
                ))}
              </ComboboxContent>
            </Combobox>
          )}
          {values.targetGroupIds.length > 0 ? (
            <p className='text-xs text-muted-foreground'>
              {values.targetGroupIds.length} grupo(s) de saída selecionado(s).
            </p>
          ) : null}
        </div>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value='cupons' className='rounded-md border px-3'>
          <AccordionTrigger className='py-3 text-sm font-medium'>
            Cupons
          </AccordionTrigger>
          <AccordionContent className='space-y-4 pb-4'>
        {/* Coupons (CouponV2, multi) */}
        <div className='space-y-2'>
          <Label>Cupons</Label>
          <Combobox
            multiple
            value={values.couponV2Ids}
            onValueChange={(ids) => patch({ couponV2Ids: ids })}
          >
            <ComboboxAnchor className='h-auto min-h-9 flex-wrap py-1.5'>
              <ComboboxBadgeList>
                {values.couponV2Ids.map((id) => {
                  const c = coupons.find((x) => x.id === id)
                  return (
                    <ComboboxBadgeItem key={id} value={id}>
                      {c?.name ?? id}
                    </ComboboxBadgeItem>
                  )
                })}
              </ComboboxBadgeList>
              <ComboboxInput
                placeholder={
                  couponsQuery.isLoading ? 'Carregando…' : 'Buscar cupom…'
                }
              />
              <ComboboxTrigger />
            </ComboboxAnchor>
            <ComboboxContent>
              <ComboboxEmpty>Nenhum cupom encontrado.</ComboboxEmpty>
              {coupons.map((c) => (
                <ComboboxItem key={c.id} value={c.id}>
                  {c.name}
                </ComboboxItem>
              ))}
            </ComboboxContent>
          </Combobox>
        </div>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value='agenda' className='rounded-md border px-3'>
          <AccordionTrigger className='py-3 text-sm font-medium'>
            Agenda
          </AccordionTrigger>
          <AccordionContent className='space-y-4 pb-4'>
        {/* Cadence: window + interval + days */}
        <div className='space-y-3 rounded-md border p-3'>
          <Label>Cadência</Label>
          <div className='space-y-2'>
            <div className='flex items-center justify-between'>
              <Label className='font-normal text-muted-foreground'>Janela</Label>
              <label className='flex cursor-pointer items-center gap-2'>
                <span className='text-xs text-muted-foreground'>
                  Sem janela (24/7)
                </span>
                <Switch
                  aria-label='Sem janela (24/7)'
                  checked={values.noWindow}
                  onCheckedChange={(checked) => patch({ noWindow: checked })}
                />
              </label>
            </div>
            {values.noWindow ? (
              <p className='text-xs text-muted-foreground'>
                Envia a qualquer hora do dia.
              </p>
            ) : (
              <>
                <div className='flex items-center gap-2'>
                  <Input
                    aria-label='Início da janela'
                    type='time'
                    value={values.windowStart}
                    onChange={(e) => patch({ windowStart: e.target.value })}
                  />
                  <span className='text-muted-foreground'>até</span>
                  <Input
                    aria-label='Fim da janela'
                    type='time'
                    value={values.windowEnd}
                    onChange={(e) => patch({ windowEnd: e.target.value })}
                  />
                </div>
                <p className='text-xs text-muted-foreground'>
                  Fim antes do início = janela que vira a madrugada.
                </p>
              </>
            )}
          </div>
          <div className='space-y-2'>
            <Label
              htmlFor='campanha-intervalo'
              className='font-normal text-muted-foreground'
            >
              Intervalo entre disparos
            </Label>
            <div className='flex items-center gap-2'>
              <Input
                id='campanha-intervalo'
                type='number'
                min={1}
                value={values.interval}
                onChange={(e) => patch({ interval: e.target.value })}
                className='flex-1'
              />
              <Select
                value={values.intervalUnit}
                onValueChange={(v) =>
                  patch({ intervalUnit: v as IntervalUnit })
                }
              >
                <SelectTrigger className='w-24'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='minutes'>min</SelectItem>
                  <SelectItem value='seconds'>seg</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className='space-y-2'>
            <Label className='font-normal text-muted-foreground'>
              Dias da semana
            </Label>
            <div className='flex flex-wrap gap-1'>
              {WEEKDAYS.map((d) => {
                const on = values.daysOfWeek.includes(d.value)
                return (
                  <Button
                    key={d.value}
                    type='button'
                    size='sm'
                    variant={on ? 'default' : 'outline'}
                    className='h-8 w-12'
                    onClick={() => toggleDay(d.value)}
                  >
                    {d.label}
                  </Button>
                )
              })}
            </div>
            <p className='text-xs text-muted-foreground'>
              Nenhum dia selecionado = todos os dias.
            </p>
          </div>
        </div>

          </AccordionContent>
        </AccordionItem>

        <AccordionItem value='avancado' className='rounded-md border px-3'>
          <AccordionTrigger className='py-3 text-sm font-medium'>
            Avançado
          </AccordionTrigger>
          <AccordionContent className='space-y-4 pb-4'>
        {/* Convert affiliate (gated on Shopee active) */}
        <div className='flex items-center justify-between rounded-md border p-3'>
          <div className='space-y-0.5'>
            <Label htmlFor='campanha-converter'>Converter afiliado</Label>
            <p className='text-xs text-muted-foreground'>
              {!shopeeResolved
                ? 'Verificando suas credenciais Shopee…'
                : shopeeActive
                  ? 'Reescreve links para o seu identificador de afiliado.'
                  : 'Cadastre e valide suas credenciais Shopee para ativar'}
            </p>
          </div>
          <Switch
            id='campanha-converter'
            checked={values.convertAffiliate}
            disabled={!shopeeResolved || !shopeeActive}
            onCheckedChange={(checked) =>
              patch({ convertAffiliate: shopeeActive ? checked : false })
            }
          />
        </div>

        {/* Preview flags */}
        <div className='space-y-3 rounded-md border p-3'>
          <div className='space-y-0.5'>
            <Label>Prévia do post</Label>
            <p className='text-xs text-muted-foreground'>
              O que aparece na mensagem enviada para os grupos.
            </p>
          </div>

          <div className='flex items-center justify-between'>
            <Label
              htmlFor='preview-titulo'
              className='font-normal text-muted-foreground'
            >
              Título
            </Label>
            <Switch
              id='preview-titulo'
              checked={values.previewTitle}
              onCheckedChange={(v) => patch({ previewTitle: v })}
            />
          </div>

          <div className='flex items-center justify-between'>
            <Label
              htmlFor='preview-descricao'
              className='font-normal text-muted-foreground'
            >
              Descrição / preço
            </Label>
            <Switch
              id='preview-descricao'
              checked={values.previewDescription}
              onCheckedChange={(v) => patch({ previewDescription: v })}
            />
          </div>

          <div className='space-y-2'>
            <Label className='font-normal text-muted-foreground'>Imagem</Label>
            <RadioGroup
              value={values.previewImage}
              onValueChange={(v) =>
                patch({ previewImage: v as 'original' | 'landscape' })
              }
              className='flex gap-4'
            >
              <div className='flex items-center gap-2'>
                <RadioGroupItem value='original' id='preview-img-original' />
                <Label htmlFor='preview-img-original' className='font-normal'>
                  Original
                </Label>
              </div>
              <div className='flex items-center gap-2'>
                <RadioGroupItem value='landscape' id='preview-img-paisagem' />
                <Label htmlFor='preview-img-paisagem' className='font-normal'>
                  Paisagem
                </Label>
              </div>
            </RadioGroup>
          </div>

          {values.previewImage === 'landscape' ? (
            <div className='flex items-center justify-between'>
              <Label
                htmlFor='preview-cor-fundo'
                className='font-normal text-muted-foreground'
              >
                Cor de fundo
              </Label>
              <Input
                id='preview-cor-fundo'
                type='color'
                value={values.previewBackgroundColor}
                onChange={(e) =>
                  patch({ previewBackgroundColor: e.target.value })
                }
                className='h-8 w-14 cursor-pointer p-1'
              />
            </div>
          ) : null}

          <div className='space-y-2'>
            <Label className='font-normal text-muted-foreground'>Modo</Label>
            <RadioGroup
              value={values.previewMode}
              onValueChange={(v) => patch({ previewMode: v as 'card' | 'media' })}
              className='flex gap-4'
            >
              <div className='flex items-center gap-2'>
                <RadioGroupItem value='card' id='preview-mode-card' />
                <Label htmlFor='preview-mode-card' className='font-normal'>
                  Card (prévia de link)
                </Label>
              </div>
              <div className='flex items-center gap-2'>
                <RadioGroupItem value='media' id='preview-mode-media' />
                <Label htmlFor='preview-mode-media' className='font-normal'>
                  Mídia (imagem)
                </Label>
              </div>
            </RadioGroup>
          </div>
        </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>

      {/* ── RIGHT: live preview (sticky on wide screens) ── */}
      <div className='lg:sticky lg:top-2 lg:self-start'>
        <LivePreview
          templateBody={values.templateBody}
          couponV2Ids={values.couponV2Ids}
          preview={{
            title: values.previewTitle,
            description: values.previewDescription,
            image: values.previewImage,
            backgroundColor: values.previewBackgroundColor,
            mode: values.previewMode,
          }}
        />
      </div>
    </div>
  )
}

// ── Validation + payload builders shared by create/edit ───────────────────────

export type CampaignSaveError = { ok: false; message: string }

// Builds the create/update payload from the form, validating required fields.
// Returns null + a toast-able message when invalid.
export function buildCampaignPayload(
  values: CampaignFormValues
):
  | {
      ok: true
      payload: {
        name: string
        templateBody: string
        templateValidated: boolean
        couponV2Ids: string[]
        targetGroupIds?: string[]
        window: { start: string; end: string } | null
        daysOfWeek?: number[]
        intervalMs: number
        intervalUnit: IntervalUnit
        entryGroupJid?: string
        convertAffiliate: boolean
        preview: {
          title: boolean
          description: boolean
          image: 'original' | 'landscape'
          backgroundColor: string
          mode: 'card' | 'media'
        }
      }
    }
  | CampaignSaveError {
  if (!values.name.trim()) {
    return { ok: false, message: 'Dê um nome à campanha.' }
  }
  if (!values.templateBody.trim()) {
    return { ok: false, message: 'Escreva o template da mensagem.' }
  }
  const validation = validateTemplateBody(values.templateBody)
  if (!validation.ok) {
    return { ok: false, message: validation.message }
  }
  // Window is OPTIONAL — `noWindow` ⇒ 24/7 (window: null). When a window IS set,
  // overnight is valid (start > end), only an empty window (start === end) is
  // rejected.
  if (!values.noWindow) {
    if (!values.windowStart || !values.windowEnd) {
      return { ok: false, message: 'Defina a janela de envio.' }
    }
    if (values.windowStart === values.windowEnd) {
      return {
        ok: false,
        message: 'A janela não pode começar e terminar no mesmo horário.',
      }
    }
  }
  const intervalValue = Number(values.interval)
  if (!Number.isFinite(intervalValue) || intervalValue <= 0) {
    return { ok: false, message: 'Intervalo deve ser maior que zero.' }
  }
  // A campaign with no output groups makes no sense — and the backend only
  // re-syncs groups when targetGroupIds is present, so clearing all of them on
  // edit would silently no-op and keep blasting the old set (audit #3).
  if (values.targetGroupIds.length === 0) {
    return { ok: false, message: 'Selecione ao menos um grupo de saída.' }
  }

  return {
    ok: true,
    payload: {
      name: values.name.trim(),
      templateBody: values.templateBody,
      templateValidated: validation.ok,
      couponV2Ids: values.couponV2Ids,
      targetGroupIds: values.targetGroupIds,
      window: values.noWindow
        ? null
        : { start: values.windowStart, end: values.windowEnd },
      ...(values.daysOfWeek.length > 0 ? { daysOfWeek: values.daysOfWeek } : {}),
      intervalMs: intervalToMs(intervalValue, values.intervalUnit),
      intervalUnit: values.intervalUnit,
      ...(values.entryGroupJid ? { entryGroupJid: values.entryGroupJid } : {}),
      convertAffiliate: values.convertAffiliate,
      preview: {
        title: values.previewTitle,
        description: values.previewDescription,
        image: values.previewImage,
        backgroundColor: values.previewBackgroundColor,
        mode: values.previewMode,
      },
    },
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// CREATE dialog (wraps the shared fields).
// ═════════════════════════════════════════════════════════════════════════════
export function NewCampaignDialog({ trigger }: { trigger: React.ReactNode }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [values, setValues] = useState<CampaignFormValues>(emptyFormValues)

  const create = useMutation(
    trpc.campaigns.create.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.campaigns.list.queryKey(),
        })
        toast.success('Campanha criada')
        setOpen(false)
        setValues(emptyFormValues())
      },
      onError: (e) => {
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível criar a campanha'
        )
      },
    })
  )

  function submit() {
    const built = buildCampaignPayload(values)
    if (!built.ok) {
      toast.error(built.message)
      return
    }
    create.mutate(built.payload)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setValues(emptyFormValues())
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-4xl'>
        <DialogHeader>
          <DialogTitle>Nova campanha</DialogTitle>
          <DialogDescription>
            Configure o template, a cadência e os grupos-alvo. A prévia ao lado
            atualiza enquanto você edita.
          </DialogDescription>
        </DialogHeader>

        <CampaignFormFields values={values} setValues={setValues} />

        <DialogFooter>
          <Button disabled={create.isPending} onClick={submit}>
            {create.isPending ? (
              <Loader2 className='animate-spin' />
            ) : null}
            {create.isPending ? 'Criando…' : 'Criar campanha'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// Maps a loaded campaign (campaigns.get) into editable form values.
function valuesFromCampaign(c: {
  name: string
  templateBody: string
  couponV2s?: Array<{ couponV2Id: string }>
  groups?: Array<{ groupId: string }>
  window?: { start?: string; end?: string } | null
  daysOfWeek?: number[]
  intervalMs?: number
  intervalUnit?: IntervalUnit
  entryGroupJid: string | null
  convertAffiliate: boolean
  previewTitle: boolean
  previewDescription: boolean
  previewImage: 'original' | 'landscape'
  previewBackgroundColor: string
  previewMode: 'card' | 'media'
}): CampaignFormValues {
  // null window ⇒ 24/7. Derive the displayed interval from ms + the stored unit.
  const noWindow = c.window == null
  const unit: IntervalUnit = c.intervalUnit ?? 'minutes'
  const divisor = unit === 'seconds' ? 1000 : 60_000
  return {
    name: c.name,
    templateBody: c.templateBody,
    couponV2Ids: (c.couponV2s ?? []).map((x) => x.couponV2Id),
    targetGroupIds: (c.groups ?? []).map((g) => g.groupId),
    noWindow,
    windowStart: c.window?.start ?? '08:00',
    windowEnd: c.window?.end ?? '23:00',
    interval: c.intervalMs ? String(Math.round(c.intervalMs / divisor)) : '10',
    intervalUnit: unit,
    daysOfWeek: c.daysOfWeek ?? [0, 1, 2, 3, 4, 5, 6],
    entryGroupJid: c.entryGroupJid ?? '',
    convertAffiliate: c.convertAffiliate,
    previewTitle: c.previewTitle,
    previewDescription: c.previewDescription,
    previewImage: c.previewImage,
    previewBackgroundColor: c.previewBackgroundColor,
    previewMode: c.previewMode,
  }
}

// Loaded-campaign shape the edit dialog reads (a subset of campaigns.get).
export type EditableCampaign = Parameters<typeof valuesFromCampaign>[0] & {
  id: string
}

// ═════════════════════════════════════════════════════════════════════════════
// EDIT dialog — same fields, pre-filled from campaigns.get.
// ═════════════════════════════════════════════════════════════════════════════
export function EditCampaignDialog({
  campaign,
  open,
  onOpenChange,
}: {
  campaign: EditableCampaign
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [values, setValues] = useState<CampaignFormValues>(() =>
    valuesFromCampaign(campaign)
  )

  // Re-seed the form whenever a fresh campaign is opened for editing.
  useEffect(() => {
    if (open) setValues(valuesFromCampaign(campaign))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, campaign.id])

  const update = useMutation(
    trpc.campaigns.update.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.campaigns.list.queryKey(),
          }),
          queryClient.invalidateQueries({
            queryKey: trpc.campaigns.get.queryKey({ id: campaign.id }),
          }),
        ])
        toast.success('Campanha atualizada')
        onOpenChange(false)
      },
      onError: (e) => {
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível atualizar a campanha'
        )
      },
    })
  )

  function submit() {
    const built = buildCampaignPayload(values)
    if (!built.ok) {
      toast.error(built.message)
      return
    }
    update.mutate({ id: campaign.id, ...built.payload })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-4xl'>
        <DialogHeader>
          <DialogTitle>Editar campanha</DialogTitle>
          <DialogDescription>
            Alterar a cadência re-agenda a fila pendente com a nova configuração.
          </DialogDescription>
        </DialogHeader>

        <CampaignFormFields values={values} setValues={setValues} />

        <DialogFooter>
          <Button disabled={update.isPending} onClick={submit}>
            {update.isPending ? <Loader2 className='animate-spin' /> : null}
            {update.isPending ? 'Salvando…' : 'Salvar alterações'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ═════════════════════════════════════════════════════════════════════════════
// EDIT dialog BY ID — fetches the full campaign (campaigns.get) then renders the
// edit dialog. Lets a list/card open "Editar" without holding the full record.
// ═════════════════════════════════════════════════════════════════════════════
export function EditCampaignDialogById({
  id,
  open,
  onOpenChange,
}: {
  id: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  // identity select re-anchors the type (tRPC inference yields `() => never`).
  const { data } = useQuery(
    trpc.campaigns.get.queryOptions(
      { id: id ?? '' },
      {
        enabled: open && !!id,
        select: (d): EditableCampaign => d as unknown as EditableCampaign,
      }
    )
  )
  // Only mount the dialog once the record is loaded (the form seeds from it).
  if (!open || !id || !data) return null
  return (
    <EditCampaignDialog
      campaign={{ ...data, id }}
      open={open}
      onOpenChange={onOpenChange}
    />
  )
}
