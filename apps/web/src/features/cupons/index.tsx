import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  MoreHorizontal,
  Plus,
  Ticket,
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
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

// ── tipos do backend (Prisma Cupom serializado via tRPC) ─────────────────────
// tipo: "fixo_reais" | "percentual"; status: "ativo" | "inativo".
// valor/tetoDesconto/minimoCompra são Decimal → string no fio; shopIdRestricao
// é BigInt → string. validade* são ISO-string | null.
type TipoCupom = 'fixo_reais' | 'percentual'

type CupomRow = {
  id: string
  codigo: string
  tipo: TipoCupom
  valor: string | number
  tetoDesconto: string | number | null
  shopIdRestricao: string | number | null
  minimoCompra: string | number | null
  validadeInicio: string | null
  validadeFim: string | null
  status: string
  estado: string
}

const statusInfo: Record<string, { label: string; dot: string }> = {
  ativo: { label: 'Ativo', dot: 'bg-green-500' },
  inativo: { label: 'Inativo', dot: 'bg-muted-foreground' },
}

function StatusBadge({ status }: { status: string }) {
  const info = statusInfo[status] ?? { label: status, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

function formatValor(c: Pick<CupomRow, 'tipo' | 'valor'>): string {
  const n = Number(c.valor)
  if (Number.isNaN(n)) return '—'
  return c.tipo === 'percentual'
    ? `${n}%`
    : `R$ ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
}

function formatValidade(c: Pick<CupomRow, 'validadeFim'>): string {
  if (!c.validadeFim) return 'Sem validade'
  const d = new Date(c.validadeFim)
  if (Number.isNaN(d.getTime())) return '—'
  return `até ${d.toLocaleDateString('pt-BR')}`
}

// ─────────────────────────────────────────────────────────────────────────────
// Form (criar/editar). datetime-local <-> ISO. Percentual EXIGE tetoDesconto
// (regra de domínio espelhada no router: cupom percentual exige teto_desconto).
// ─────────────────────────────────────────────────────────────────────────────
type FormState = {
  codigo: string
  tipo: TipoCupom
  valor: string
  tetoDesconto: string
  shopIdRestricao: string
  validadeFim: string // datetime-local
}

function emptyForm(): FormState {
  return {
    codigo: '',
    tipo: 'fixo_reais',
    valor: '',
    tetoDesconto: '',
    shopIdRestricao: '',
    validadeFim: '',
  }
}

function rowToForm(c: CupomRow): FormState {
  return {
    codigo: c.codigo,
    tipo: c.tipo,
    valor: String(c.valor ?? ''),
    tetoDesconto: c.tetoDesconto != null ? String(c.tetoDesconto) : '',
    shopIdRestricao: c.shopIdRestricao != null ? String(c.shopIdRestricao) : '',
    // ISO -> value de <input type=datetime-local> (YYYY-MM-DDTHH:mm)
    validadeFim: c.validadeFim
      ? new Date(c.validadeFim).toISOString().slice(0, 16)
      : '',
  }
}

function CupomDialog({
  open,
  onOpenChange,
  inicial,
  onSubmit,
  saving,
  modo,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  inicial: FormState
  onSubmit: (f: FormState) => void
  saving: boolean
  modo: 'criar' | 'editar'
}) {
  const [form, setForm] = useState<FormState>(inicial)

  // re-semeia o form sempre que reabre / troca o alvo
  function handleOpenChange(v: boolean) {
    if (v) setForm(inicial)
    onOpenChange(v)
  }

  const percentualSemTeto =
    form.tipo === 'percentual' && form.tetoDesconto.trim() === ''
  const podeSalvar =
    form.codigo.trim() !== '' &&
    form.valor.trim() !== '' &&
    !percentualSemTeto &&
    !saving

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>
            {modo === 'criar' ? 'Novo cupom' : 'Editar cupom'}
          </DialogTitle>
          <DialogDescription>
            Cupons disponíveis para suas campanhas e disparos.
          </DialogDescription>
        </DialogHeader>

        <div className='grid gap-4 py-2'>
          <div className='grid gap-2'>
            <Label htmlFor='codigo'>Código</Label>
            <Input
              id='codigo'
              value={form.codigo}
              onChange={(e) => setForm({ ...form, codigo: e.target.value })}
              placeholder='ACHADINHO10'
              autoFocus
            />
          </div>

          <div className='grid grid-cols-2 gap-4'>
            <div className='grid gap-2'>
              <Label htmlFor='tipo'>Tipo</Label>
              <Select
                value={form.tipo}
                onValueChange={(v) =>
                  setForm({ ...form, tipo: v as TipoCupom })
                }
              >
                <SelectTrigger id='tipo'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='fixo_reais'>Fixo (R$)</SelectItem>
                  <SelectItem value='percentual'>Percentual (%)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className='grid gap-2'>
              <Label htmlFor='valor'>
                Valor {form.tipo === 'percentual' ? '(%)' : '(R$)'}
              </Label>
              <Input
                id='valor'
                type='number'
                min='0'
                step='0.01'
                value={form.valor}
                onChange={(e) => setForm({ ...form, valor: e.target.value })}
                placeholder={form.tipo === 'percentual' ? '10' : '10.00'}
              />
            </div>
          </div>

          {form.tipo === 'percentual' && (
            <div className='grid gap-2'>
              <Label htmlFor='teto'>Teto de desconto (R$)</Label>
              <Input
                id='teto'
                type='number'
                min='0'
                step='0.01'
                value={form.tetoDesconto}
                onChange={(e) =>
                  setForm({ ...form, tetoDesconto: e.target.value })
                }
                placeholder='50.00'
              />
              <p className='text-xs text-muted-foreground'>
                Cupom percentual exige um teto de desconto.
              </p>
            </div>
          )}

          <div className='grid gap-2'>
            {/* WIRE: o backend não tem "loja" — o campo mais próximo é
                shopIdRestricao (restringe o cupom a uma loja Shopee por shop_id).
                Mantemos como entrada numérica opcional. */}
            <Label htmlFor='loja'>Loja (shop_id) — opcional</Label>
            <Input
              id='loja'
              value={form.shopIdRestricao}
              onChange={(e) =>
                setForm({ ...form, shopIdRestricao: e.target.value })
              }
              placeholder='Todas as lojas'
            />
          </div>

          <div className='grid gap-2'>
            <Label htmlFor='validade'>Validade (fim) — opcional</Label>
            <Input
              id='validade'
              type='datetime-local'
              value={form.validadeFim}
              onChange={(e) =>
                setForm({ ...form, validadeFim: e.target.value })
              }
            />
          </div>
        </div>

        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Cancelar
          </Button>
          <Button onClick={() => onSubmit(form)} disabled={!podeSalvar}>
            {saving ? 'Salvando…' : 'Salvar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function Cupons() {
  // ── tRPC + TanStack Query (v5). list → { items, nextCursor } ───────────────
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const cuponsList = trpc.biblioteca.cupons.list
  const { data, isLoading, isError, error } = useQuery(
    cuponsList.queryOptions({})
  )
  const items = (data?.items ?? []) as CupomRow[]

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: cuponsList.queryKey() })
  }

  // ── mutations ──────────────────────────────────────────────────────────────
  const criar = useMutation(
    trpc.biblioteca.cupons.create.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom criado')
        setCriarOpen(false)
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const atualizar = useMutation(
    trpc.biblioteca.cupons.update.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom atualizado')
        setEditando(null)
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const arquivar = useMutation(
    trpc.biblioteca.cupons.remove.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom arquivado')
        setExcluindo(null)
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const habilitar = useMutation(
    trpc.biblioteca.cupons.enable.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom ativado')
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const desabilitar = useMutation(
    trpc.biblioteca.cupons.disable.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom desativado')
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )

  // ── estado de UI ─────────────────────────────────────────────────────────
  const [criarOpen, setCriarOpen] = useState(false)
  const [editando, setEditando] = useState<CupomRow | null>(null)
  const [excluindo, setExcluindo] = useState<CupomRow | null>(null)

  // Converte o form em input do router (string vazia → null/omitido).
  function formToInput(f: FormState) {
    return {
      codigo: f.codigo.trim(),
      tipo: f.tipo,
      valor: Number(f.valor),
      tetoDesconto:
        f.tetoDesconto.trim() === '' ? null : Number(f.tetoDesconto),
      shopIdRestricao:
        f.shopIdRestricao.trim() === '' ? null : f.shopIdRestricao.trim(),
      validadeFim:
        f.validadeFim.trim() === ''
          ? null
          : new Date(f.validadeFim).toISOString(),
    }
  }

  return (
    <>
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Cupons</h1>
          <Button onClick={() => setCriarOpen(true)}>
            <Plus />
            Novo cupom
          </Button>
        </div>

        {isError ? (
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os cupons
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
                  <TableHead>Código</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead>Valor</TableHead>
                  <TableHead>Validade</TableHead>
                  <TableHead>Loja</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className='w-[1%]' />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      {Array.from({ length: 6 }).map((__, j) => (
                        <TableCell key={j}>
                          <Skeleton className='h-4 w-20' />
                        </TableCell>
                      ))}
                      <TableCell>
                        <Skeleton className='size-8 rounded-md' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <Ticket className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            Nenhum cupom ainda
                          </p>
                          <p className='text-xs text-muted-foreground'>
                            Cadastre um cupom para usar nas suas campanhas.
                          </p>
                        </div>
                        <Button onClick={() => setCriarOpen(true)}>
                          <Plus />
                          Novo cupom
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className='font-mono'>{c.codigo}</TableCell>
                      <TableCell>
                        {c.tipo === 'percentual' ? 'Percentual' : 'Fixo'}
                      </TableCell>
                      <TableCell>{formatValor(c)}</TableCell>
                      <TableCell className='text-muted-foreground'>
                        {formatValidade(c)}
                      </TableCell>
                      <TableCell className='text-muted-foreground'>
                        {c.shopIdRestricao != null
                          ? String(c.shopIdRestricao)
                          : 'Todas'}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={c.status} />
                      </TableCell>
                      <TableCell className='text-end'>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant='ghost' size='icon'>
                              <MoreHorizontal className='size-4' />
                              <span className='sr-only'>Ações</span>
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end'>
                            <DropdownMenuItem onClick={() => setEditando(c)}>
                              Editar
                            </DropdownMenuItem>
                            {c.status === 'ativo' ? (
                              <DropdownMenuItem
                                onClick={() => desabilitar.mutate({ id: c.id })}
                              >
                                Desativar
                              </DropdownMenuItem>
                            ) : (
                              <DropdownMenuItem
                                onClick={() => habilitar.mutate({ id: c.id })}
                              >
                                Ativar
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              onClick={() => setExcluindo(c)}
                            >
                              Arquivar
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>

      {/* ── Criar ──────────────────────────────────────────────────────────── */}
      <CupomDialog
        open={criarOpen}
        onOpenChange={setCriarOpen}
        inicial={emptyForm()}
        modo='criar'
        saving={criar.isPending}
        onSubmit={(f) => criar.mutate(formToInput(f))}
      />

      {/* ── Editar ─────────────────────────────────────────────────────────── */}
      {editando && (
        <CupomDialog
          open={!!editando}
          onOpenChange={(v) => !v && setEditando(null)}
          inicial={rowToForm(editando)}
          modo='editar'
          saving={atualizar.isPending}
          onSubmit={(f) =>
            atualizar.mutate({ id: editando.id, ...formToInput(f) })
          }
        />
      )}

      {/* ── Arquivar (confirm) ─────────────────────────────────────────────── */}
      <AlertDialog
        open={!!excluindo}
        onOpenChange={(v) => !v && setExcluindo(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar cupom?</AlertDialogTitle>
            <AlertDialogDescription>
              O cupom{' '}
              <span className='font-mono font-medium'>
                {excluindo?.codigo}
              </span>{' '}
              será arquivado e deixará de aparecer na lista. Esta ação não pode
              ser desfeita por aqui.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={arquivar.isPending}>
              Cancelar
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                if (excluindo) arquivar.mutate({ id: excluindo.id })
              }}
              disabled={arquivar.isPending}
            >
              {arquivar.isPending ? 'Arquivando…' : 'Arquivar'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
