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
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

// ─────────────────────────────────────────────────────────────────────────────
// TELA Templates — biblioteca de templates de mensagem (trpc.biblioteca.templates).
//
// Tabela + CRUD. O editor (Sheet) tem um Textarea do corpo (variáveis com prefixo
// $ — $nome_produto / $preco — e blocos {{cupom}}..{{/cupom}} / {{^cupom}}),
// botão "Validar"
// (templates.validar) e "Prévia" (templates.preview com produto exemplo do
// backend → renderiza o texto). Aba "Variáveis" lista as tags do sistema +
// $variáveis do user (templates.tags).
//
// PADRÃO: useTRPC() → queryOptions/mutationOptions; listas = { items, nextCursor };
// invalidação via trpc.<...>.pathFilter() no onSuccess.
// ─────────────────────────────────────────────────────────────────────────────

type TemplateRow = {
  id: string
  nome: string
  corpo: string
  validado: boolean
  version: number
  estado: string
}

// Estados do backend (espelha biblioteca: ativo | desabilitado | arquivado).
// A lista nunca traz "arquivado" (filtrado no router).
const estadoInfo: Record<string, { label: string; dot: string }> = {
  ativo: { label: 'Ativo', dot: 'bg-green-500' },
  desabilitado: { label: 'Desabilitado', dot: 'bg-muted-foreground' },
  arquivado: { label: 'Arquivado', dot: 'bg-muted-foreground' },
}

function EstadoBadge({ estado }: { estado: string }) {
  const info = estadoInfo[estado] ?? {
    label: estado,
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
// Aba "Variáveis" — tags do sistema + $variáveis do user (templates.tags).
// ═════════════════════════════════════════════════════════════════════════════
function VariaveisTab({ onInsert }: { onInsert: (tag: string) => void }) {
  const trpc = useTRPC()
  const { data, isLoading, isError } = useQuery(
    trpc.biblioteca.templates.tags.queryOptions()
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

  const sistema = data?.sistema ?? []
  const variaveis = data?.variaveis ?? []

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
          {sistema.map((t) => (
            <Chip key={t} tag={t} />
          ))}
        </div>
      </div>
      <Separator />
      <div>
        <p className='mb-2 font-medium'>Suas variáveis</p>
        {variaveis.length === 0 ? (
          <p className='text-xs text-muted-foreground'>
            Nenhuma variável cadastrada ainda.
          </p>
        ) : (
          <div className='flex flex-wrap gap-2'>
            {variaveis.map((t) => (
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
// Editor (Sheet) — criar/editar template. Validar + Prévia + Variáveis.
// ═════════════════════════════════════════════════════════════════════════════
function TemplateEditor({
  open,
  onOpenChange,
  template,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  template: TemplateRow | null // null = criando
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [nome, setNome] = useState('')
  const [corpo, setCorpo] = useState('')
  // resultado de validar: null = não validado ainda
  const [validacao, setValidacao] = useState<{
    ok: boolean
    erros: Array<{ linha: number; msg: string }>
  } | null>(null)
  const [previa, setPrevia] = useState<string | null>(null)

  const editando = template !== null

  // Sincroniza o form ao (re)abrir o sheet.
  // Usa key no <Sheet content> via prop `template?.id` para resetar — ver render.
  function resetForm() {
    setNome(template?.nome ?? '')
    setCorpo(template?.corpo ?? '')
    setValidacao(null)
    setPrevia(null)
  }

  const invalidarLista = () =>
    queryClient.invalidateQueries(
      trpc.biblioteca.templates.list.pathFilter()
    )

  const validar = useMutation(
    trpc.biblioteca.templates.validar.mutationOptions({
      onSuccess: (res) => {
        setValidacao(res)
        if (res.ok) toast.success('Template válido.')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const preview = useMutation(
    trpc.biblioteca.templates.preview.mutationOptions({
      onSuccess: (res) => {
        // montarPost devolve { post, templateVersion }. `post` é o objeto
        // renderizado; o texto fica em post.texto (WIRE: confirmar shape exato
        // de `post` no domínio montarPost — usamos texto/legenda como fallback).
        const p = res.post as unknown as Record<string, unknown>
        const texto =
          (typeof p?.texto === 'string' && p.texto) ||
          (typeof p?.legenda === 'string' && p.legenda) ||
          (typeof p?.mensagem === 'string' && p.mensagem) ||
          JSON.stringify(res.post, null, 2)
        setPrevia(texto)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const criar = useMutation(
    trpc.biblioteca.templates.create.mutationOptions({
      onSuccess: () => {
        toast.success('Template criado.')
        invalidarLista()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const atualizar = useMutation(
    trpc.biblioteca.templates.update.mutationOptions({
      onSuccess: () => {
        toast.success('Template atualizado.')
        invalidarLista()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const salvando = criar.isPending || atualizar.isPending

  function handleSalvar() {
    if (!nome.trim()) {
      toast.error('Dê um nome ao template.')
      return
    }
    if (editando) {
      atualizar.mutate({ id: template!.id, nome, corpo })
    } else {
      criar.mutate({ nome, corpo })
    }
  }

  function inserirTag(tag: string) {
    setCorpo((c) => (c ? `${c} ${tag}` : tag))
    setValidacao(null)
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
        // remonta o conteúdo por template → form sempre fresco
        key={template?.id ?? 'novo'}
      >
        <SheetHeader>
          <SheetTitle>
            {editando ? 'Editar template' : 'Novo template'}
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
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              placeholder='Ex.: Oferta padrão'
            />
          </div>

          <Tabs defaultValue='editor'>
            <TabsList>
              <TabsTrigger value='editor'>
                <FileText className='size-4' />
                Corpo
              </TabsTrigger>
              <TabsTrigger value='previa'>
                <Eye className='size-4' />
                Prévia
              </TabsTrigger>
              <TabsTrigger value='variaveis'>
                <Variable className='size-4' />
                Variáveis
              </TabsTrigger>
            </TabsList>

            {/* ── CORPO ────────────────────────────────────────────────────── */}
            <TabsContent value='editor' className='space-y-3'>
              <Textarea
                value={corpo}
                onChange={(e) => {
                  setCorpo(e.target.value)
                  setValidacao(null)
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
                  onClick={() => validar.mutate({ corpo })}
                  disabled={validar.isPending}
                >
                  <CheckCircle2 className='size-4' />
                  Validar
                </Button>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() =>
                    preview.mutate({
                      corpo,
                      // produto/cupom de exemplo: o backend usa defaults
                      // próprios quando não enviamos. WIRE: oferecer ao user
                      // escolher um produto real numa fase futura.
                    })
                  }
                  disabled={preview.isPending}
                >
                  <Eye className='size-4' />
                  Prévia
                </Button>
              </div>

              {validacao && (
                <div
                  className={cn(
                    'flex items-start gap-2 rounded-md border p-3 text-sm',
                    validacao.ok
                      ? 'border-green-500/30 text-green-600 dark:text-green-400'
                      : 'border-destructive/30 text-destructive'
                  )}
                >
                  {validacao.ok ? (
                    <CheckCircle2 className='mt-0.5 size-4 shrink-0' />
                  ) : (
                    <XCircle className='mt-0.5 size-4 shrink-0' />
                  )}
                  <div className='space-y-0.5'>
                    {validacao.ok ? (
                      <span>Template válido.</span>
                    ) : (
                      validacao.erros.map((er, i) => (
                        <div key={i}>
                          Linha {er.linha}: {er.msg}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </TabsContent>

            {/* ── PRÉVIA ───────────────────────────────────────────────────── */}
            <TabsContent value='previa'>
              {preview.isPending ? (
                <Skeleton className='h-40 w-full' />
              ) : previa ? (
                <div className='rounded-md border bg-muted/40 p-4'>
                  <p className='mb-2 text-xs text-muted-foreground'>
                    Como vai aparecer (produto de exemplo):
                  </p>
                  <pre className='whitespace-pre-wrap font-sans text-sm'>
                    {previa}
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

            {/* ── VARIÁVEIS ────────────────────────────────────────────────── */}
            <TabsContent value='variaveis'>
              <VariaveisTab onInsert={inserirTag} />
            </TabsContent>
          </Tabs>
        </div>

        <SheetFooter>
          <Button onClick={handleSalvar} disabled={salvando}>
            {salvando ? 'Salvando…' : 'Salvar'}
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
// Página
// ═════════════════════════════════════════════════════════════════════════════
export function Templates() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.biblioteca.templates.list.queryOptions({})
  )
  const items = (data?.items ?? []) as TemplateRow[]

  const [editorOpen, setEditorOpen] = useState(false)
  const [editando, setEditando] = useState<TemplateRow | null>(null)
  const [aRemover, setARemover] = useState<TemplateRow | null>(null)

  const invalidarLista = () =>
    queryClient.invalidateQueries(trpc.biblioteca.templates.list.pathFilter())

  const remover = useMutation(
    trpc.biblioteca.templates.remove.mutationOptions({
      onSuccess: () => {
        toast.success('Template arquivado.')
        invalidarLista()
        setARemover(null)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  function abrirNovo() {
    setEditando(null)
    setEditorOpen(true)
  }

  function abrirEdicao(t: TemplateRow) {
    setEditando(t)
    setEditorOpen(true)
  }

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Templates</h1>
          <Button onClick={abrirNovo}>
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
                        <Button onClick={abrirNovo}>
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
                        <div className='font-medium'>{t.nome}</div>
                        <div className='line-clamp-1 max-w-md text-xs text-muted-foreground'>
                          {t.corpo || '—'}
                        </div>
                      </TableCell>
                      <TableCell>
                        <EstadoBadge estado={t.estado} />
                      </TableCell>
                      <TableCell className='text-end tabular-nums text-muted-foreground'>
                        v{t.version}
                      </TableCell>
                      <TableCell className='text-end'>
                        <div className='flex justify-end gap-1'>
                          <Button
                            variant='ghost'
                            size='icon'
                            onClick={() => abrirEdicao(t)}
                            title='Editar'
                          >
                            <Pencil className='size-4' />
                          </Button>
                          <Button
                            variant='ghost'
                            size='icon'
                            onClick={() => setARemover(t)}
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

      {/* Editor (criar/editar) */}
      <TemplateEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        template={editando}
      />

      {/* Confirmar arquivamento */}
      <AlertDialog
        open={aRemover !== null}
        onOpenChange={(v) => !v && setARemover(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar template?</AlertDialogTitle>
            <AlertDialogDescription>
              {aRemover ? `"${aRemover.nome}" ` : ''}será arquivado e deixará de
              aparecer na lista. Esta ação não apaga o histórico.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                aRemover && remover.mutate({ id: aRemover.id })
              }
              disabled={remover.isPending}
            >
              {remover.isPending ? 'Arquivando…' : 'Arquivar'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
