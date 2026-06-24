import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  Archive,
  Megaphone,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { CampanhaDetalheSheet } from './campanha-detalhe'
import { statusCampanhaInfo } from './status'

function StatusBadge({ status }: { status: string }) {
  const info =
    statusCampanhaInfo[status] ?? { label: status, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// Valor sentinela do Select p/ "nenhum" (Radix Select não aceita value="").
const NENHUM = '__nenhum__'

// Form REAL de criação de campanha. Liga em trpc.campanhas.create (LEIA
// apps/api/src/routers/campanhas.ts → criarCampanhaInput). Só `nome` é
// obrigatório; expomos os campos diretos mais úteis (fonte, template, cupom,
// grupos-alvo, converterAfiliado). janela/diasSemana/intervalo/preview ficam
// fora deste form simples — ajustáveis depois via update. // WIRE
function NovaCampanhaDialog() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [open, setOpen] = useState(false)
  const [nome, setNome] = useState('')
  const [fonte, setFonte] = useState<'grupo_entrada' | 'colagem'>('grupo_entrada')
  const [templateId, setTemplateId] = useState<string>(NENHUM)
  const [cupomId, setCupomId] = useState<string>(NENHUM)
  const [gruposAlvoIds, setGruposAlvoIds] = useState<string[]>([])
  const [converterAfiliado, setConverterAfiliado] = useState(false)

  // ── Prévia do post ── (vai no campo `preview` do trpc.campanhas.create)
  const [previewTitulo, setPreviewTitulo] = useState(true)
  const [previewDescricao, setPreviewDescricao] = useState(true)
  const [previewImagem, setPreviewImagem] = useState<'original' | 'paisagem'>(
    'original'
  )
  const [previewCorFundo, setPreviewCorFundo] = useState('#ffffff')

  // Selects/multiselect alimentados por listas reais do backend.
  const gruposQuery = useQuery(trpc.grupos.list.queryOptions({}))
  const grupos = gruposQuery.data?.items ?? []
  const templatesQuery = useQuery(trpc.biblioteca.templates.list.queryOptions({}))
  const templates = templatesQuery.data?.items ?? []
  const cuponsQuery = useQuery(trpc.biblioteca.cupons.list.queryOptions({}))
  const cupons = cuponsQuery.data?.items ?? []

  function reset() {
    setNome('')
    setFonte('grupo_entrada')
    setTemplateId(NENHUM)
    setCupomId(NENHUM)
    setGruposAlvoIds([])
    setConverterAfiliado(false)
    setPreviewTitulo(true)
    setPreviewDescricao(true)
    setPreviewImagem('original')
    setPreviewCorFundo('#ffffff')
  }

  const criar = useMutation(
    trpc.campanhas.create.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.campanhas.list.queryKey(),
        })
        toast.success('Campanha criada')
        setOpen(false)
        reset()
      },
      onError: (e) => {
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível criar a campanha'
        )
      },
    })
  )

  const podeSalvar = nome.trim().length > 0 && !criar.isPending

  function toggleGrupo(id: string, checked: boolean) {
    setGruposAlvoIds((prev) =>
      checked ? [...prev, id] : prev.filter((g) => g !== id)
    )
  }

  function submit() {
    criar.mutate({
      nome: nome.trim(),
      fonte,
      converterAfiliado,
      preview: {
        titulo: previewTitulo,
        descricao: previewDescricao,
        imagem: previewImagem,
        // cor de fundo só faz sentido no modo paisagem.
        ...(previewImagem === 'paisagem' ? { corFundo: previewCorFundo } : {}),
      },
      ...(templateId !== NENHUM ? { templateId } : {}),
      ...(cupomId !== NENHUM ? { cupomId } : {}),
      ...(gruposAlvoIds.length > 0 ? { gruposAlvoIds } : {}),
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) reset()
      }}
    >
      <DialogTrigger asChild>
        <Button>
          <Plus />
          Nova campanha
        </Button>
      </DialogTrigger>
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>Nova campanha</DialogTitle>
          <DialogDescription>
            Defina o nome e a configuração base. Os demais ajustes (janela,
            cadência, preview) podem ser editados depois.
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-4 py-2'>
          {/* ── Nome (obrigatório) ── */}
          <div className='space-y-2'>
            <Label htmlFor='campanha-nome'>Nome</Label>
            <Input
              id='campanha-nome'
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              placeholder='Ex.: Ofertas do dia'
            />
          </div>

          {/* ── Fonte ── */}
          <div className='space-y-2'>
            <Label>Fonte</Label>
            <Select
              value={fonte}
              onValueChange={(v) => setFonte(v as 'grupo_entrada' | 'colagem')}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='grupo_entrada'>Grupo de entrada</SelectItem>
                <SelectItem value='colagem'>Colagem (links manuais)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* ── Template (opcional) ── */}
          <div className='space-y-2'>
            <Label>Template</Label>
            <Select value={templateId} onValueChange={setTemplateId}>
              <SelectTrigger>
                <SelectValue
                  placeholder={
                    templatesQuery.isLoading ? 'Carregando…' : 'Sem template'
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NENHUM}>Sem template</SelectItem>
                {templates.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.nome}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* ── Cupom (opcional) ── */}
          <div className='space-y-2'>
            <Label>Cupom</Label>
            <Select value={cupomId} onValueChange={setCupomId}>
              <SelectTrigger>
                <SelectValue
                  placeholder={
                    cuponsQuery.isLoading ? 'Carregando…' : 'Sem cupom'
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NENHUM}>Sem cupom</SelectItem>
                {cupons.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.codigo}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* ── Grupos-alvo (multiselect opcional) ── */}
          <div className='space-y-2'>
            <Label>Grupos-alvo</Label>
            <div className='max-h-48 space-y-1 overflow-y-auto rounded-md border p-2'>
              {gruposQuery.isLoading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className='h-6 w-full' />
                ))
              ) : gruposQuery.isError ? (
                <p className='px-1 py-2 text-xs text-destructive'>
                  Não foi possível carregar os grupos.
                </p>
              ) : grupos.length === 0 ? (
                <p className='px-1 py-2 text-xs text-muted-foreground'>
                  Nenhum grupo disponível.
                </p>
              ) : (
                grupos.map((g) => {
                  const checked = gruposAlvoIds.includes(g.id)
                  return (
                    <label
                      key={g.id}
                      className='flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 hover:bg-accent'
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleGrupo(g.id, v === true)}
                      />
                      <span className='truncate text-sm'>{g.subject}</span>
                    </label>
                  )
                })
              )}
            </div>
            {gruposAlvoIds.length > 0 ? (
              <p className='text-xs text-muted-foreground'>
                {gruposAlvoIds.length} grupo(s) selecionado(s).
              </p>
            ) : null}
          </div>

          {/* ── Converter afiliado ── */}
          <div className='flex items-center justify-between rounded-md border p-3'>
            <div className='space-y-0.5'>
              <Label htmlFor='campanha-converter'>Converter afiliado</Label>
              <p className='text-xs text-muted-foreground'>
                Reescreve links para o seu identificador de afiliado.
              </p>
            </div>
            <Switch
              id='campanha-converter'
              checked={converterAfiliado}
              onCheckedChange={setConverterAfiliado}
            />
          </div>

          {/* ── Prévia do post ── */}
          <div className='space-y-3 rounded-md border p-3'>
            <div className='space-y-0.5'>
              <Label>Prévia do post</Label>
              <p className='text-xs text-muted-foreground'>
                O que aparece na mensagem enviada para os grupos.
              </p>
            </div>

            {/* Título on/off */}
            <div className='flex items-center justify-between'>
              <Label
                htmlFor='preview-titulo'
                className='font-normal text-muted-foreground'
              >
                Título
              </Label>
              <Switch
                id='preview-titulo'
                checked={previewTitulo}
                onCheckedChange={setPreviewTitulo}
              />
            </div>

            {/* Descrição/preço on/off */}
            <div className='flex items-center justify-between'>
              <Label
                htmlFor='preview-descricao'
                className='font-normal text-muted-foreground'
              >
                Descrição / preço
              </Label>
              <Switch
                id='preview-descricao'
                checked={previewDescricao}
                onCheckedChange={setPreviewDescricao}
              />
            </div>

            {/* Imagem: original | paisagem */}
            <div className='space-y-2'>
              <Label className='font-normal text-muted-foreground'>Imagem</Label>
              <RadioGroup
                value={previewImagem}
                onValueChange={(v) =>
                  setPreviewImagem(v as 'original' | 'paisagem')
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
                  <RadioGroupItem value='paisagem' id='preview-img-paisagem' />
                  <Label htmlFor='preview-img-paisagem' className='font-normal'>
                    Paisagem
                  </Label>
                </div>
              </RadioGroup>
            </div>

            {/* Cor de fundo — só no modo paisagem */}
            {previewImagem === 'paisagem' ? (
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
                  value={previewCorFundo}
                  onChange={(e) => setPreviewCorFundo(e.target.value)}
                  className='h-8 w-14 cursor-pointer p-1'
                />
              </div>
            ) : null}
          </div>

          {criar.isError ? (
            <p className='text-xs text-destructive'>
              {criar.error instanceof Error
                ? criar.error.message
                : 'Não foi possível criar a campanha.'}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button disabled={!podeSalvar} onClick={submit}>
            {criar.isPending ? 'Criando…' : 'Criar campanha'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Linha da tabela + ações (abrir detalhe / pausar / retomar / arquivar) ──────
function LinhaCampanha({
  campanha,
  onAbrir,
}: {
  campanha: { id: string; nome: string; status: string }
  onAbrir: (id: string) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirmarArquivar, setConfirmarArquivar] = useState(false)

  function invalidate() {
    void queryClient.invalidateQueries({
      queryKey: trpc.campanhas.list.queryKey(),
    })
  }

  const pausar = useMutation(
    trpc.campanhas.pause.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha pausada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível pausar'),
    })
  )
  const retomar = useMutation(
    trpc.campanhas.resume.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha retomada')
        invalidate()
      },
      onError: (e) =>
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível retomar'
        ),
    })
  )
  const arquivar = useMutation(
    trpc.campanhas.archive.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha arquivada')
        invalidate()
      },
      onError: (e) =>
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível arquivar'
        ),
    })
  )

  const ativa = campanha.status === 'ativa'

  return (
    <>
      <TableRow
        className='cursor-pointer'
        onClick={() => onAbrir(campanha.id)}
      >
        <TableCell>
          <div className='font-medium'>{campanha.nome}</div>
        </TableCell>
        <TableCell>
          <StatusBadge status={campanha.status} />
        </TableCell>
        <TableCell className='text-end' onClick={(e) => e.stopPropagation()}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant='ghost' size='icon' className='size-8'>
                <MoreHorizontal />
                <span className='sr-only'>Ações</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end'>
              {ativa ? (
                <DropdownMenuItem
                  onClick={() => pausar.mutate({ id: campanha.id })}
                >
                  <Pause />
                  Pausar
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  disabled={campanha.status === 'arquivada'}
                  onClick={() => retomar.mutate({ id: campanha.id })}
                >
                  <Play />
                  Retomar
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant='destructive'
                onClick={() => setConfirmarArquivar(true)}
              >
                <Archive />
                Arquivar
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </TableCell>
      </TableRow>

      <AlertDialog open={confirmarArquivar} onOpenChange={setConfirmarArquivar}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar campanha?</AlertDialogTitle>
            <AlertDialogDescription>
              A campanha “{campanha.nome}” deixa de aparecer na lista. Os envios
              já feitos não são afetados. Esta ação não exclui os dados.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => arquivar.mutate({ id: campanha.id })}
            >
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function Campanhas() {
  // ── PADRÃO tRPC + TanStack Query (v5) ──────────────────────────────────────
  // `useTRPC()` devolve proxies de queryOptions tipados pelo AppRouter; passe o
  // resultado p/ `useQuery`. A query bate em /trpc/campanhas.list (proxy do
  // Vite → apps/api) e devolve { items, nextCursor }.
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campanhas.list.queryOptions({})
  )
  const items = data?.items ?? []

  // Detalhe abre num Sheet (mantém o routeTree intacto — sem rota nova).
  const [detalheId, setDetalheId] = useState<string | null>(null)
  const [detalheAberto, setDetalheAberto] = useState(false)

  function abrirDetalhe(id: string) {
    setDetalheId(id)
    setDetalheAberto(true)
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
          <h1 className='text-2xl font-bold tracking-tight'>Campanhas</h1>
          <NovaCampanhaDialog />
        </div>

        {isError ? (
          // ── ERRO ────────────────────────────────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar as campanhas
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
                  <TableHead>Campanha</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className='w-12 text-end'>
                    <span className='sr-only'>Ações</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  // ── LOADING (skeleton rows) ────────────────────────────────
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-48' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-20 rounded-full' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-12' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  // ── EMPTY (CTA "Nova campanha") ────────────────────────────
                  <TableRow>
                    <TableCell colSpan={3} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <Megaphone className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            Nenhuma campanha ainda
                          </p>
                          <p className='text-xs text-muted-foreground'>
                            Crie sua primeira campanha para começar a divulgar.
                          </p>
                        </div>
                        <NovaCampanhaDialog />
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  // ── DADOS REAIS ────────────────────────────────────────────
                  items.map((c) => (
                    <LinhaCampanha
                      key={c.id}
                      campanha={{ id: c.id, nome: c.nome, status: c.status }}
                      onAbrir={abrirDetalhe}
                    />
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>

      <CampanhaDetalheSheet
        campanhaId={detalheId}
        open={detalheAberto}
        onOpenChange={setDetalheAberto}
      />
    </>
  )
}
