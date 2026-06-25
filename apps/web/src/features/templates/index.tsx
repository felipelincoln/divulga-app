import { useState } from 'react'
import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  FileText,
  Pencil,
  Plus,
  Trash2,
  Variable,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

// ─────────────────────────────────────────────────────────────────────────────
// Templates SCREEN — message template library (trpc.library.templates).
//
// Table + CRUD. The editor (Sheet) has a body Textarea (variables prefixed with
// $ — $nome_produto / $preco — and {{cupom}}..{{/cupom}} / {{^cupom}} blocks), a
// "Validate" button (templates.validate) and "Preview" (templates.preview with a
// sample product from the backend → renders the text). The "Variables" tab lists
// the system tags + the user's $variables (templates.tags).
//
// PATTERN: useTRPC() → queryOptions/mutationOptions; lists = { items, nextCursor };
// invalidation via trpc.<...>.pathFilter() in onSuccess.
// ─────────────────────────────────────────────────────────────────────────────

type TemplateRow = {
  id: string
  name: string
  body: string
  validated: boolean
  version: number
  state: string
}

// Backend states (mirrors the library: active | disabled | archived).
// The list never brings "archived" (filtered in the router).
const stateInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativo', dot: 'bg-green-500' },
  disabled: { label: 'Desabilitado', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivado', dot: 'bg-muted-foreground' },
}

function StateBadge({ state }: { state: string }) {
  const info = stateInfo[state] ?? {
    label: state,
    dot: 'bg-muted-foreground',
  }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// ═════════════════════════════════════════════════════════════════════════════
// "Variables" tab — system tags + the user's $variables (templates.tags).
// ═════════════════════════════════════════════════════════════════════════════
function VariablesTab({ onInsert }: { onInsert: (tag: string) => void }) {
  const trpc = useTRPC()
  const { data, isLoading, isError } = useQuery(
    trpc.library.templates.tags.queryOptions()
  )

  if (isLoading) {
    return (
      <div className='space-y-2'>
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className='h-8 w-full' />
        ))}
      </div>
    )
  }

  if (isError) {
    return (
      <p className='text-sm text-destructive'>
        Não foi possível carregar as variáveis.
      </p>
    )
  }

  const system = data?.system ?? []
  const variables = data?.variables ?? []

  const Chip = ({ tag }: { tag: string }) => (
    <button
      type='button'
      onClick={() => onInsert(tag)}
      className='rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs hover:bg-muted'
      title='Inserir no corpo'
    >
      {tag}
    </button>
  )

  return (
    <div className='space-y-4 text-sm'>
      <div>
        <p className='mb-2 font-medium'>Tags do sistema</p>
        <div className='flex flex-wrap gap-2'>
          {system.map((t) => (
            <Chip key={t} tag={t} />
          ))}
        </div>
      </div>
      <Separator />
      <div>
        <p className='mb-2 font-medium'>Suas variáveis</p>
        {variables.length === 0 ? (
          <p className='text-xs text-muted-foreground'>
            Nenhuma variável cadastrada ainda.
          </p>
        ) : (
          <div className='flex flex-wrap gap-2'>
            {variables.map((t) => (
              <Chip key={t} tag={t} />
            ))}
          </div>
        )}
      </div>
      <Separator />
      <div className='space-y-1 text-xs text-muted-foreground'>
        <p>
          Variáveis usam o prefixo{' '}
          <code className='font-mono'>$</code> (ex.:{' '}
          <code className='font-mono'>$nome_produto</code>,{' '}
          <code className='font-mono'>$preco</code>).
        </p>
        <p>
          Use blocos de cupom:{' '}
          <code className='font-mono'>{'{{cupom}}...{{/cupom}}'}</code> (quando
          há cupom) e{' '}
          <code className='font-mono'>{'{{^cupom}}...{{/cupom}}'}</code> (quando
          não há).
        </p>
        <p>Clique numa tag para inseri-la no corpo.</p>
      </div>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════════════════════
// Editor (Sheet) — create/edit a template. Validate + Preview + Variables.
// ═════════════════════════════════════════════════════════════════════════════
function TemplateEditor({
  open,
  onOpenChange,
  template,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  template: TemplateRow | null // null = creating
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [name, setName] = useState('')
  const [body, setBody] = useState('')
  // validation result: null = not validated yet
  const [validation, setValidation] = useState<{
    ok: boolean
    errors: Array<{ row: number; msg: string }>
  } | null>(null)
  const [preview, setPreview] = useState<string | null>(null)

  const editing = template !== null

  // Syncs the form when (re)opening the sheet.
  // Uses a key on <Sheet content> via the `template?.id` prop to reset — see render.
  function resetForm() {
    setName(template?.name ?? '')
    setBody(template?.body ?? '')
    setValidation(null)
    setPreview(null)
  }

  const invalidateList = () =>
    queryClient.invalidateQueries(
      trpc.library.templates.list.pathFilter()
    )

  const validate = useMutation(
    trpc.library.templates.validate.mutationOptions({
      onSuccess: (res) => {
        setValidation(res)
        if (res.ok) toast.success('Template válido.')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const previewMutation = useMutation(
    trpc.library.templates.preview.mutationOptions({
      onSuccess: (res) => {
        // buildPost returns { post, templateVersion }. `post` is the rendered
        // object; the text lives in post.texto (WIRE: confirm the exact shape of
        // `post` in the buildPost domain — we use texto/legenda as fallback).
        const p = res.post as unknown as Record<string, unknown>
        const text =
          (typeof p?.texto === 'string' && p.texto) ||
          (typeof p?.legenda === 'string' && p.legenda) ||
          (typeof p?.mensagem === 'string' && p.mensagem) ||
          JSON.stringify(res.post, null, 2)
        setPreview(text)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const create = useMutation(
    trpc.library.templates.create.mutationOptions({
      onSuccess: () => {
        toast.success('Template criado.')
        invalidateList()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const update = useMutation(
    trpc.library.templates.update.mutationOptions({
      onSuccess: () => {
        toast.success('Template atualizado.')
        invalidateList()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const saving = create.isPending || update.isPending

  function handleSave() {
    if (!name.trim()) {
      toast.error('Dê um nome ao template.')
      return
    }
    if (editing) {
      update.mutate({ id: template!.id, name, body })
    } else {
      create.mutate({ name, body })
    }
  }

  function insertTag(tag: string) {
    setBody((c) => (c ? `${c} ${tag}` : tag))
    setValidation(null)
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(v) => {
        if (v) resetForm()
        onOpenChange(v)
      }}
    >
      <SheetContent
        className='flex w-full flex-col gap-0 sm:max-w-2xl'
        // remounts the content per template → form always fresh
        key={template?.id ?? 'novo'}
      >
        <SheetHeader>
          <SheetTitle>
            {editing ? 'Editar template' : 'Novo template'}
          </SheetTitle>
          <SheetDescription>
            Use $nome_produto, $preco… e blocos {'{{cupom}}'}..{'{{/cupom}}'}.
            Valide e veja a prévia antes de salvar.
          </SheetDescription>
        </SheetHeader>

        <div className='flex-1 space-y-4 overflow-y-auto px-4'>
          <div className='space-y-1.5'>
            <Label htmlFor='tpl-nome'>Nome</Label>
            <Input
              id='tpl-nome'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder='Ex.: Oferta padrão'
            />
          </div>

          <Tabs defaultValue='editor'>
            <TabsList>
              <TabsTrigger value='editor'>
                <FileText className='size-4' />
                Corpo
              </TabsTrigger>
              <TabsTrigger value='preview'>
                <Eye className='size-4' />
                Prévia
              </TabsTrigger>
              <TabsTrigger value='variables'>
                <Variable className='size-4' />
                Variáveis
              </TabsTrigger>
            </TabsList>

            {/* ── BODY ─────────────────────────────────────────────────────── */}
            <TabsContent value='editor' className='space-y-3'>
              <Textarea
                value={body}
                onChange={(e) => {
                  setBody(e.target.value)
                  setValidation(null)
                }}
                placeholder={
                  '🔥 *$nome_produto*\n{{cupom}}De ~R$ $preco~ Por *R$ $preco_com_cupom* 🎟️ $cupom{{/cupom}}{{^cupom}}💰 R$ $preco{{/cupom}}\n🛒 $link_produto'
                }
                className='min-h-56 font-mono text-sm'
              />

              <div className='flex flex-wrap gap-2'>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() => validate.mutate({ body })}
                  disabled={validate.isPending}
                >
                  <CheckCircle2 className='size-4' />
                  Validar
                </Button>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() =>
                    previewMutation.mutate({
                      body,
                      // sample product/coupon: the backend uses its own defaults
                      // when we don't send any. WIRE: offer the user to pick a
                      // real product in a future phase.
                    })
                  }
                  disabled={previewMutation.isPending}
                >
                  <Eye className='size-4' />
                  Prévia
                </Button>
              </div>

              {validation && (
                <div
                  className={cn(
                    'flex items-start gap-2 rounded-md border p-3 text-sm',
                    validation.ok
                      ? 'border-green-500/30 text-green-600 dark:text-green-400'
                      : 'border-destructive/30 text-destructive'
                  )}
                >
                  {validation.ok ? (
                    <CheckCircle2 className='mt-0.5 size-4 shrink-0' />
                  ) : (
                    <XCircle className='mt-0.5 size-4 shrink-0' />
                  )}
                  <div className='space-y-0.5'>
                    {validation.ok ? (
                      <span>Template válido.</span>
                    ) : (
                      validation.errors.map((er, i) => (
                        <div key={i}>
                          Linha {er.row}: {er.msg}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </TabsContent>

            {/* ── PREVIEW ──────────────────────────────────────────────────── */}
            <TabsContent value='preview'>
              {previewMutation.isPending ? (
                <Skeleton className='h-40 w-full' />
              ) : preview ? (
                <div className='rounded-md border bg-muted/40 p-4'>
                  <p className='mb-2 text-xs text-muted-foreground'>
                    Como vai aparecer (produto de exemplo):
                  </p>
                  <pre className='whitespace-pre-wrap font-sans text-sm'>
                    {preview}
                  </pre>
                </div>
              ) : (
                <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-12 text-center'>
                  <Eye className='size-6 text-muted-foreground' />
                  <p className='text-sm text-muted-foreground'>
                    Clique em "Prévia" na aba Corpo para renderizar.
                  </p>
                </div>
              )}
            </TabsContent>

            {/* ── VARIABLES ────────────────────────────────────────────────── */}
            <TabsContent value='variables'>
              <VariablesTab onInsert={insertTag} />
            </TabsContent>
          </Tabs>
        </div>

        <SheetFooter>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? 'Salvando…' : 'Salvar'}
          </Button>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

// ═════════════════════════════════════════════════════════════════════════════
// Page
// ═════════════════════════════════════════════════════════════════════════════
export function Templates() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.library.templates.list.queryOptions({})
  )
  const items = (data?.items ?? []) as TemplateRow[]

  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<TemplateRow | null>(null)
  const [toRemove, setToRemove] = useState<TemplateRow | null>(null)

  const invalidateList = () =>
    queryClient.invalidateQueries(trpc.library.templates.list.pathFilter())

  const remove = useMutation(
    trpc.library.templates.remove.mutationOptions({
      onSuccess: () => {
        toast.success('Template arquivado.')
        invalidateList()
        setToRemove(null)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  function openNew() {
    setEditing(null)
    setEditorOpen(true)
  }

  function openEdit(t: TemplateRow) {
    setEditing(t)
    setEditorOpen(true)
  }

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Templates</h1>
          <Button onClick={openNew}>
            <Plus />
            Novo template
          </Button>
        </div>

        {isError ? (
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os templates
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='rounded-md border'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nome</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className='text-end'>Versão</TableHead>
                  <TableHead className='w-24 text-end'>Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-48' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-20 rounded-full' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-8' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-8 w-16' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <FileText className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            Nenhum template ainda
                          </p>
                          <p className='text-xs text-muted-foreground'>
                            Crie seu primeiro template de mensagem.
                          </p>
                        </div>
                        <Button onClick={openNew}>
                          <Plus />
                          Novo template
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell>
                        <div className='font-medium'>{t.name}</div>
                        <div className='line-clamp-1 max-w-md text-xs text-muted-foreground'>
                          {t.body || '—'}
                        </div>
                      </TableCell>
                      <TableCell>
                        <StateBadge state={t.state} />
                      </TableCell>
                      <TableCell className='text-end tabular-nums text-muted-foreground'>
                        v{t.version}
                      </TableCell>
                      <TableCell className='text-end'>
                        <div className='flex justify-end gap-1'>
                          <Button
                            variant='ghost'
                            size='icon'
                            onClick={() => openEdit(t)}
                            title='Editar'
                          >
                            <Pencil className='size-4' />
                          </Button>
                          <Button
                            variant='ghost'
                            size='icon'
                            onClick={() => setToRemove(t)}
                            title='Arquivar'
                          >
                            <Trash2 className='size-4' />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>

      {/* Editor (create/edit) */}
      <TemplateEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        template={editing}
      />

      {/* Confirm archival */}
      <AlertDialog
        open={toRemove !== null}
        onOpenChange={(v) => !v && setToRemove(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar template?</AlertDialogTitle>
            <AlertDialogDescription>
              {toRemove ? `"${toRemove.name}" ` : ''}será arquivado e deixará de
              aparecer na lista. Esta ação não apaga o histórico.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                toRemove && remove.mutate({ id: toRemove.id })
              }
              disabled={remove.isPending}
            >
              {remove.isPending ? 'Arquivando…' : 'Arquivar'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
