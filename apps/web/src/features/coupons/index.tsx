import { useState } from 'react'
import {
  type ColumnDef,
  type ColumnFiltersState,
  type SortingState,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { useEffect } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  MoreHorizontal,
  Pencil,
  Plus,
  Ticket,
  Trash2,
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
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  DataTableColumnHeader,
  DataTablePagination,
  DataTableToolbar,
} from '@/components/data-table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

type CouponType = 'fixed' | 'percentage'
type Coupon = {
  id: string
  name: string
  type: CouponType
  value: number
  maxDiscount: number | null
  minPurchase: number | null
  validUntil: string | Date | null
  onlyOfficialStore: boolean
}

const brl = (n: number) =>
  n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

function discountLabel(c: Coupon): string {
  if (c.type === 'percentage')
    return c.maxDiscount ? `${c.value}% (máx ${brl(c.maxDiscount)})` : `${c.value}%`
  return brl(c.value)
}
function dateLabel(d: string | Date | null): string {
  if (!d) return 'Sem validade'
  return new Date(d).toLocaleDateString('pt-BR')
}
function toDateInput(d: string | Date | null): string {
  if (!d) return ''
  return new Date(d).toISOString().slice(0, 10)
}
const numOrNull = (s: string): number | null => {
  const n = Number(s)
  return s.trim() && Number.isFinite(n) && n > 0 ? n : null
}

const TYPE_OPTIONS = [
  { value: 'fixed', label: 'Valor fixo' },
  { value: 'percentage', label: 'Percentual' },
]

const STORE_OPTIONS = [
  { value: 'official', label: 'Oficial' },
  { value: 'regular', label: 'Não oficial' },
]

// ── Create / edit dialog (coupon=null → create) ───────────────────────────────
function CouponDialog({
  coupon,
  open,
  onOpenChange,
}: {
  coupon: Coupon | null
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const editing = coupon !== null

  const [name, setName] = useState(coupon?.name ?? '')
  const [type, setType] = useState<CouponType>(coupon?.type ?? 'fixed')
  const [value, setValue] = useState(coupon ? String(coupon.value) : '')
  const [maxDiscount, setMaxDiscount] = useState(
    coupon?.maxDiscount != null ? String(coupon.maxDiscount) : ''
  )
  const [minPurchase, setMinPurchase] = useState(
    coupon?.minPurchase != null ? String(coupon.minPurchase) : ''
  )
  const [validUntil, setValidUntil] = useState(toDateInput(coupon?.validUntil ?? null))
  const [onlyOfficial, setOnlyOfficial] = useState(coupon?.onlyOfficialStore ?? false)

  useEffect(() => {
    setName(coupon?.name ?? '')
    setType(coupon?.type ?? 'fixed')
    setValue(coupon ? String(coupon.value) : '')
    setMaxDiscount(coupon?.maxDiscount != null ? String(coupon.maxDiscount) : '')
    setMinPurchase(coupon?.minPurchase != null ? String(coupon.minPurchase) : '')
    setValidUntil(toDateInput(coupon?.validUntil ?? null))
    setOnlyOfficial(coupon?.onlyOfficialStore ?? false)
  }, [coupon])

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.coupons.list.queryKey() })

  const create = useMutation(
    trpc.coupons.create.mutationOptions({
      onSuccess: () => {
        invalidate()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const update = useMutation(
    trpc.coupons.update.mutationOptions({
      onSuccess: () => {
        invalidate()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const pending = create.isPending || update.isPending

  const valueNum = Number(value)
  const valid =
    name.trim().length > 0 &&
    Number.isFinite(valueNum) &&
    valueNum > 0 &&
    (type !== 'percentage' || valueNum <= 100)

  const submit = () => {
    const payload = {
      name: name.trim(),
      type,
      value: valueNum,
      maxDiscount: numOrNull(maxDiscount),
      minPurchase: numOrNull(minPurchase),
      validUntil: validUntil ? new Date(validUntil) : null,
      onlyOfficialStore: onlyOfficial,
    }
    if (editing) update.mutate({ id: coupon.id, ...payload })
    else create.mutate(payload)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{editing ? 'Editar cupom' : 'Novo cupom'}</DialogTitle>
          <DialogDescription>
            Cupom da sua biblioteca. Os templates de campanha vão poder escolher o
            melhor cupom por produto.
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='cupom-nome'>Nome</Label>
            <Input
              id='cupom-nome'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder='Ex.: FRETE10'
            />
          </div>

          <div className='grid grid-cols-2 gap-3'>
            <div className='space-y-2'>
              <Label>Tipo</Label>
              <Select value={type} onValueChange={(v) => setType(v as CouponType)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='fixed'>Valor fixo (R$)</SelectItem>
                  <SelectItem value='percentage'>Percentual (%)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className='space-y-2'>
              <Label htmlFor='cupom-valor'>
                {type === 'percentage' ? 'Percentual' : 'Valor'}
              </Label>
              <Input
                id='cupom-valor'
                type='number'
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={type === 'percentage' ? '10' : '10,00'}
              />
            </div>
          </div>

          {type === 'percentage' ? (
            <div className='space-y-2'>
              <Label htmlFor='cupom-max'>Desconto máximo (opcional)</Label>
              <Input
                id='cupom-max'
                type='number'
                value={maxDiscount}
                onChange={(e) => setMaxDiscount(e.target.value)}
                placeholder='Teto em R$'
              />
            </div>
          ) : null}

          <div className='grid grid-cols-2 gap-3'>
            <div className='space-y-2'>
              <Label htmlFor='cupom-min'>Compra mínima (opcional)</Label>
              <Input
                id='cupom-min'
                type='number'
                value={minPurchase}
                onChange={(e) => setMinPurchase(e.target.value)}
                placeholder='R$'
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='cupom-validade'>Validade (opcional)</Label>
              <Input
                id='cupom-validade'
                type='date'
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
              />
            </div>
          </div>

          <div className='flex items-center justify-between gap-4 rounded-md border p-3'>
            <div className='space-y-0.5'>
              <Label htmlFor='cupom-oficial'>Só loja oficial</Label>
              <p className='text-xs text-muted-foreground'>
                Aplica só em produtos da Loja Oficial (Shopee Mall).
              </p>
            </div>
            <Switch
              id='cupom-oficial'
              checked={onlyOfficial}
              onCheckedChange={setOnlyOfficial}
            />
          </div>
        </div>

        <DialogFooter>
          <Button disabled={!valid || pending} onClick={submit}>
            {pending ? 'Salvando…' : editing ? 'Salvar' : 'Criar cupom'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Row actions ───────────────────────────────────────────────────────────────
function RowActions({
  coupon,
  onEdit,
}: {
  coupon: Coupon
  onEdit: (c: Coupon) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const remove = useMutation(
    trpc.coupons.remove.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: trpc.coupons.list.queryKey() })
        toast.success('Cupom arquivado.')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant='ghost' size='icon' className='size-8 text-muted-foreground'>
            <MoreHorizontal className='size-4' />
            <span className='sr-only'>Ações</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' className='w-40'>
          <DropdownMenuItem onClick={() => onEdit(coupon)}>
            <Pencil className='size-3.5 text-muted-foreground' />
            Editar
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant='destructive' onClick={() => setConfirm(true)}>
            <Trash2 className='size-3.5' />
            Arquivar
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar “{coupon.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              O cupom sai da biblioteca. Os dados são preservados (arquivamento, não
              exclusão).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => remove.mutate({ id: coupon.id })}>
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function Coupons() {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.coupons.list.queryOptions({})
  )
  const coupons = (data?.items ?? []) as Coupon[]

  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
  const [sorting, setSorting] = useState<SortingState>([])

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<Coupon | null>(null)
  const [openSeq, setOpenSeq] = useState(0)

  const openCreate = () => {
    setEditing(null)
    setOpenSeq((s) => s + 1)
    setDialogOpen(true)
  }
  const openEdit = (c: Coupon) => {
    setEditing(c)
    setOpenSeq((s) => s + 1)
    setDialogOpen(true)
  }

  const columns: ColumnDef<Coupon>[] = [
    {
      id: 'name',
      accessorFn: (row) => row.name,
      header: ({ column }) => <DataTableColumnHeader column={column} title='Nome' />,
      cell: ({ row }) => (
        <div className='flex items-center gap-2'>
          <span className='font-medium'>{row.original.name}</span>
          {row.original.onlyOfficialStore ? (
            <Badge variant='secondary' className='font-normal'>
              Loja oficial
            </Badge>
          ) : null}
        </div>
      ),
      enableHiding: false,
    },
    {
      id: 'type',
      accessorKey: 'type',
      header: 'Desconto',
      cell: ({ row }) => (
        <span className='tabular-nums'>{discountLabel(row.original)}</span>
      ),
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
    },
    {
      id: 'minPurchase',
      accessorFn: (row) => row.minPurchase ?? 0,
      header: 'Compra mínima',
      cell: ({ row }) => (
        <span className='tabular-nums text-muted-foreground'>
          {row.original.minPurchase != null ? brl(row.original.minPurchase) : '—'}
        </span>
      ),
    },
    {
      id: 'validity',
      header: 'Validade',
      cell: ({ row }) => (
        <span className='text-muted-foreground'>{dateLabel(row.original.validUntil)}</span>
      ),
      enableSorting: false,
    },
    {
      // Hidden column — drives the "Loja" faceted filter only.
      id: 'official',
      accessorFn: (row) => (row.onlyOfficialStore ? 'official' : 'regular'),
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
    },
    {
      id: 'actions',
      cell: ({ row }) => <RowActions coupon={row.original} onEdit={openEdit} />,
      enableSorting: false,
      enableHiding: false,
      meta: { className: 'text-end' },
    },
  ]

  const table = useReactTable({
    data: coupons,
    columns,
    state: { sorting, columnFilters },
    getRowId: (row) => row.id,
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    initialState: {
      pagination: { pageSize: 20 },
      columnVisibility: { official: false }, // filter-only column
    },
  })

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main>
        <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
          <div className='space-y-1'>
            <h1 className='text-2xl font-bold tracking-tight'>Cupons</h1>
            <p className='text-sm text-muted-foreground'>
              Sua biblioteca de cupons de desconto.
            </p>
          </div>
          <Button onClick={openCreate}>
            <Plus />
            Novo cupom
          </Button>
        </div>

        {isError ? (
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>Não foi possível carregar os cupons</p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='flex flex-1 flex-col gap-4'>
            <DataTableToolbar
              table={table}
              searchKey='name'
              searchPlaceholder='Buscar cupom…'
              filters={[
                { columnId: 'type', title: 'Tipo', options: TYPE_OPTIONS },
                { columnId: 'official', title: 'Loja', options: STORE_OPTIONS },
              ]}
            />

            <div className='overflow-hidden rounded-md border'>
              <Table>
                <TableHeader>
                  {table.getHeaderGroups().map((hg) => (
                    <TableRow key={hg.id}>
                      {hg.headers.map((header) => (
                        <TableHead
                          key={header.id}
                          colSpan={header.colSpan}
                          className={cn(header.column.columnDef.meta?.className)}
                        >
                          {header.isPlaceholder
                            ? null
                            : flexRender(
                                header.column.columnDef.header,
                                header.getContext()
                              )}
                        </TableHead>
                      ))}
                    </TableRow>
                  ))}
                </TableHeader>
                <TableBody>
                  {isLoading ? (
                    Array.from({ length: 4 }).map((_, i) => (
                      <TableRow key={i}>
                        <TableCell colSpan={table.getVisibleLeafColumns().length}>
                          <Skeleton className='h-6 w-full' />
                        </TableCell>
                      </TableRow>
                    ))
                  ) : table.getRowModel().rows.length ? (
                    table.getRowModel().rows.map((row) => (
                      <TableRow key={row.id}>
                        {row.getVisibleCells().map((cell) => (
                          <TableCell
                            key={cell.id}
                            className={cn(cell.column.columnDef.meta?.className)}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))
                  ) : (
                    <TableRow>
                      <TableCell colSpan={table.getVisibleLeafColumns().length} className='py-16'>
                        <div className='flex flex-col items-center justify-center gap-3 text-center'>
                          <Ticket className='size-8 text-muted-foreground' />
                          <div>
                            <p className='text-sm font-medium'>Nenhum cupom ainda</p>
                            <p className='text-xs text-muted-foreground'>
                              Crie um cupom para usar nas suas campanhas.
                            </p>
                          </div>
                          <Button onClick={openCreate}>
                            <Plus />
                            Novo cupom
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>

            {table.getPageCount() > 1 ? <DataTablePagination table={table} /> : null}
          </div>
        )}

        <CouponDialog
          key={`${editing?.id ?? 'new'}-${openSeq}`}
          coupon={editing}
          open={dialogOpen}
          onOpenChange={(o) => {
            setDialogOpen(o)
            if (!o) setEditing(null)
          }}
        />
      </Main>
    </>
  )
}
