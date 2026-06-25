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
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

// ── backend types (Prisma Cupom serialized via tRPC) ─────────────────────────
// type: "fixed_reais" | "percentage"; status: "active" | "inactive".
// value/discountCap/minPurchase are Decimal → string on the wire; shopIdRestriction
// is BigInt → string. valid* are ISO-string | null.
type CouponType = 'fixed_reais' | 'percentage'

type CouponRow = {
  id: string
  code: string
  type: CouponType
  value: string | number
  discountCap: string | number | null
  shopIdRestriction: string | number | null
  minPurchase: string | number | null
  validFrom: string | null
  validUntil: string | null
  status: string
  state: string
}

const statusInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativo', dot: 'bg-green-500' },
  inactive: { label: 'Inativo', dot: 'bg-muted-foreground' },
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

function formatValue(c: Pick<CouponRow, 'type' | 'value'>): string {
  const n = Number(c.value)
  if (Number.isNaN(n)) return '—'
  return c.type === 'percentage'
    ? `${n}%`
    : `R$ ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
}

function formatValidity(c: Pick<CouponRow, 'validUntil'>): string {
  if (!c.validUntil) return 'Sem validade'
  const d = new Date(c.validUntil)
  if (Number.isNaN(d.getTime())) return '—'
  return `até ${d.toLocaleDateString('pt-BR')}`
}

// ─────────────────────────────────────────────────────────────────────────────
// Form (create/edit). datetime-local <-> ISO. Percentage REQUIRES discountCap
// (domain rule mirrored in the router: a percentage coupon requires teto_desconto).
// ─────────────────────────────────────────────────────────────────────────────
type FormState = {
  code: string
  type: CouponType
  value: string
  discountCap: string
  shopIdRestriction: string
  validUntil: string // datetime-local
}

function emptyForm(): FormState {
  return {
    code: '',
    type: 'fixed_reais',
    value: '',
    discountCap: '',
    shopIdRestriction: '',
    validUntil: '',
  }
}

function rowToForm(c: CouponRow): FormState {
  return {
    code: c.code,
    type: c.type,
    value: String(c.value ?? ''),
    discountCap: c.discountCap != null ? String(c.discountCap) : '',
    shopIdRestriction:
      c.shopIdRestriction != null ? String(c.shopIdRestriction) : '',
    // ISO -> value of <input type=datetime-local> (YYYY-MM-DDTHH:mm)
    validUntil: c.validUntil
      ? new Date(c.validUntil).toISOString().slice(0, 16)
      : '',
  }
}

function CouponDialog({
  open,
  onOpenChange,
  initial,
  onSubmit,
  saving,
  mode,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  initial: FormState
  onSubmit: (f: FormState) => void
  saving: boolean
  mode: 'create' | 'edit'
}) {
  const [form, setForm] = useState<FormState>(initial)

  // re-seeds the form whenever it reopens / the target changes
  function handleOpenChange(v: boolean) {
    if (v) setForm(initial)
    onOpenChange(v)
  }

  const percentageWithoutCap =
    form.type === 'percentage' && form.discountCap.trim() === ''
  const canSave =
    form.code.trim() !== '' &&
    form.value.trim() !== '' &&
    !percentageWithoutCap &&
    !saving

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? 'Novo cupom' : 'Editar cupom'}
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
              value={form.code}
              onChange={(e) => setForm({ ...form, code: e.target.value })}
              placeholder='ACHADINHO10'
              autoFocus
            />
          </div>

          <div className='grid grid-cols-2 gap-4'>
            <div className='grid gap-2'>
              <Label htmlFor='tipo'>Tipo</Label>
              <Select
                value={form.type}
                onValueChange={(v) =>
                  setForm({ ...form, type: v as CouponType })
                }
              >
                <SelectTrigger id='tipo'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='fixed_reais'>Fixo (R$)</SelectItem>
                  <SelectItem value='percentage'>Percentual (%)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className='grid gap-2'>
              <Label htmlFor='valor'>
                Valor {form.type === 'percentage' ? '(%)' : '(R$)'}
              </Label>
              <Input
                id='valor'
                type='number'
                min='0'
                step='0.01'
                value={form.value}
                onChange={(e) => setForm({ ...form, value: e.target.value })}
                placeholder={form.type === 'percentage' ? '10' : '10.00'}
              />
            </div>
          </div>

          {form.type === 'percentage' && (
            <div className='grid gap-2'>
              <Label htmlFor='teto'>Teto de desconto (R$)</Label>
              <Input
                id='teto'
                type='number'
                min='0'
                step='0.01'
                value={form.discountCap}
                onChange={(e) =>
                  setForm({ ...form, discountCap: e.target.value })
                }
                placeholder='50.00'
              />
              <p className='text-xs text-muted-foreground'>
                Cupom percentual exige um teto de desconto.
              </p>
            </div>
          )}

          <div className='grid gap-2'>
            {/* WIRE: the backend has no "store" — the closest field is
                shopIdRestriction (restricts the coupon to one Shopee store by shop_id).
                We keep it as an optional numeric input. */}
            <Label htmlFor='loja'>Loja (shop_id) — opcional</Label>
            <Input
              id='loja'
              value={form.shopIdRestriction}
              onChange={(e) =>
                setForm({ ...form, shopIdRestriction: e.target.value })
              }
              placeholder='Todas as lojas'
            />
          </div>

          <div className='grid gap-2'>
            <Label htmlFor='validade'>Validade (fim) — opcional</Label>
            <Input
              id='validade'
              type='datetime-local'
              value={form.validUntil}
              onChange={(e) =>
                setForm({ ...form, validUntil: e.target.value })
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
          <Button onClick={() => onSubmit(form)} disabled={!canSave}>
            {saving ? 'Salvando…' : 'Salvar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function Coupons() {
  // ── tRPC + TanStack Query (v5). list → { items, nextCursor } ───────────────
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const couponsList = trpc.library.coupons.list
  const { data, isLoading, isError, error } = useQuery(
    couponsList.queryOptions({})
  )
  const items = (data?.items ?? []) as CouponRow[]

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: couponsList.queryKey() })
  }

  // ── mutations ──────────────────────────────────────────────────────────────
  const create = useMutation(
    trpc.library.coupons.create.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom criado')
        setCreateOpen(false)
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const update = useMutation(
    trpc.library.coupons.update.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom atualizado')
        setEditing(null)
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const archive = useMutation(
    trpc.library.coupons.remove.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom arquivado')
        setDeleting(null)
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const enable = useMutation(
    trpc.library.coupons.enable.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom ativado')
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const disable = useMutation(
    trpc.library.coupons.disable.mutationOptions({
      onSuccess: () => {
        toast.success('Cupom desativado')
        invalidate()
      },
      onError: (e) => toast.error(e.message),
    })
  )

  // ── UI state ───────────────────────────────────────────────────────────────
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<CouponRow | null>(null)
  const [deleting, setDeleting] = useState<CouponRow | null>(null)

  // Converts the form into the router's input (empty string → null/omitted).
  function formToInput(f: FormState) {
    return {
      code: f.code.trim(),
      type: f.type,
      value: Number(f.value),
      discountCap:
        f.discountCap.trim() === '' ? null : Number(f.discountCap),
      shopIdRestriction:
        f.shopIdRestriction.trim() === ''
          ? null
          : f.shopIdRestriction.trim(),
      validUntil:
        f.validUntil.trim() === ''
          ? null
          : new Date(f.validUntil).toISOString(),
    }
  }

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Cupons</h1>
          <Button onClick={() => setCreateOpen(true)}>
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
                        <Button onClick={() => setCreateOpen(true)}>
                          <Plus />
                          Novo cupom
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className='font-mono'>{c.code}</TableCell>
                      <TableCell>
                        {c.type === 'percentage' ? 'Percentual' : 'Fixo'}
                      </TableCell>
                      <TableCell>{formatValue(c)}</TableCell>
                      <TableCell className='text-muted-foreground'>
                        {formatValidity(c)}
                      </TableCell>
                      <TableCell className='text-muted-foreground'>
                        {c.shopIdRestriction != null
                          ? String(c.shopIdRestriction)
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
                            <DropdownMenuItem onClick={() => setEditing(c)}>
                              Editar
                            </DropdownMenuItem>
                            {c.status === 'active' ? (
                              <DropdownMenuItem
                                onClick={() => disable.mutate({ id: c.id })}
                              >
                                Desativar
                              </DropdownMenuItem>
                            ) : (
                              <DropdownMenuItem
                                onClick={() => enable.mutate({ id: c.id })}
                              >
                                Ativar
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              onClick={() => setDeleting(c)}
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

      {/* ── Create ─────────────────────────────────────────────────────────── */}
      <CouponDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        initial={emptyForm()}
        mode='create'
        saving={create.isPending}
        onSubmit={(f) => create.mutate(formToInput(f))}
      />

      {/* ── Edit ───────────────────────────────────────────────────────────── */}
      {editing && (
        <CouponDialog
          open={!!editing}
          onOpenChange={(v) => !v && setEditing(null)}
          initial={rowToForm(editing)}
          mode='edit'
          saving={update.isPending}
          onSubmit={(f) =>
            update.mutate({ id: editing.id, ...formToInput(f) })
          }
        />
      )}

      {/* ── Archive (confirm) ──────────────────────────────────────────────── */}
      <AlertDialog
        open={!!deleting}
        onOpenChange={(v) => !v && setDeleting(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar cupom?</AlertDialogTitle>
            <AlertDialogDescription>
              O cupom{' '}
              <span className='font-mono font-medium'>
                {deleting?.code}
              </span>{' '}
              será arquivado e deixará de aparecer na lista. Esta ação não pode
              ser desfeita por aqui.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={archive.isPending}>
              Cancelar
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                if (deleting) archive.mutate({ id: deleting.id })
              }}
              disabled={archive.isPending}
            >
              {archive.isPending ? 'Arquivando…' : 'Arquivar'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
