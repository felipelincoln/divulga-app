import { useMemo, useState } from 'react'
import {
  type ColumnDef,
  type ColumnFiltersState,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getPaginationRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { useQuery } from '@tanstack/react-query'
import {
  AlertCircle,
  AlertTriangle,
  Clock,
  MessageSquare,
  Package,
} from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { DataTablePagination, DataTableToolbar } from '@/components/data-table'

type ActivityRow = {
  id: string
  ts: string
  campaignId: string
  campaignName: string
  productName: string | null
  thumbUrl: string | null
  status: string
  views: number
  clicks: number
  /** projected next-round dispatch time (in_progress rows only); null otherwise. */
  eta: string | null
}

type ActivityStatus =
  | 'delivered'
  | 'partial'
  | 'duplicate'
  | 'no_product'
  | 'no_coverage'
  | 'no_link'
  | 'in_progress'

// label + dot + the fallback icon shown when there's no product thumbnail.
const STATUS_META: Record<
  string,
  { label: string; dot: string; icon: typeof Package }
> = {
  delivered: { label: 'Enviado', dot: 'bg-green-500', icon: Package },
  partial: { label: 'Parcial', dot: 'bg-amber-500', icon: Package },
  duplicate: { label: 'Duplicado', dot: 'bg-sky-500', icon: Package },
  no_product: { label: 'Sem produto', dot: 'bg-red-500', icon: AlertTriangle },
  no_coverage: { label: 'Sem cobertura', dot: 'bg-red-500', icon: AlertTriangle },
  no_link: { label: 'Não era link', dot: 'bg-muted-foreground', icon: MessageSquare },
  in_progress: { label: 'Em andamento', dot: 'bg-amber-500', icon: Clock },
}
const STATUS_OPTIONS = Object.entries(STATUS_META).map(([value, m]) => ({
  value,
  label: m.label,
}))

function StatusBadge({ status }: { status: string }) {
  const m = STATUS_META[status] ?? {
    label: status,
    dot: 'bg-muted-foreground',
    icon: Package,
  }
  return (
    <Badge variant='secondary' className='font-normal'>
      <span className={cn('me-1 size-2 rounded-full', m.dot)} />
      {m.label}
    </Badge>
  )
}

// The product thumbnail (or a status icon when there's no product) + the name (product
// name, or the failure label for non-sends).
function ProductCell({ row }: { row: ActivityRow }) {
  const meta = STATUS_META[row.status]
  const Icon = meta?.icon ?? Package
  const name = row.productName ?? meta?.label ?? '—'
  return (
    <div className='flex items-center gap-3'>
      <Avatar className='size-9 shrink-0 rounded-md'>
        {row.thumbUrl ? (
          <AvatarImage src={row.thumbUrl} alt={name} className='rounded-md object-cover' />
        ) : null}
        <AvatarFallback className='rounded-md bg-muted'>
          <Icon className='size-4 text-muted-foreground' />
        </AvatarFallback>
      </Avatar>
      <div className='flex min-w-0 flex-col'>
        <span className='truncate text-sm font-medium'>{name}</span>
        <span className='truncate text-xs text-muted-foreground'>
          {row.campaignName}
        </span>
      </div>
    </div>
  )
}

function rel(ts: string): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000))
  if (mins < 1) return 'agora'
  if (mins < 60) return `há ${mins} min`
  const h = Math.floor(mins / 60)
  if (h < 24) return `há ${h} h`
  return `há ${Math.floor(h / 24)} d`
}

// Future dispatch estimate ("em ~2 min" / "hoje 14:32" / "amanhã 09:00" / "12/07 14:32").
function formatEta(iso: string): string {
  const d = new Date(iso)
  const mins = Math.round((d.getTime() - Date.now()) / 60000)
  if (mins <= 0) return 'em instantes'
  if (mins < 60) return `em ~${mins} min`
  const now = new Date()
  const hhmm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay(d, now)) return `hoje ${hhmm}`
  if (sameDay(d, tomorrow)) return `amanhã ${hhmm}`
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hhmm}`
}

// "há X min" for terminal rows; the projected dispatch ("em ~X min") while in progress.
function whenLabel(row: ActivityRow): string {
  if (row.status === 'in_progress' && row.eta) return formatEta(row.eta)
  return rel(row.ts)
}

export function ActivityTab() {
  const trpc = useTRPC()
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])

  const { data: campaignsData } = useQuery(trpc.campaigns.list.queryOptions({}))
  const campaigns = (campaignsData?.items ?? []) as Array<{ id: string; name: string }>

  const campaignIds =
    (columnFilters.find((f) => f.id === 'campaignId')?.value as string[] | undefined) ?? []
  const statuses =
    (columnFilters.find((f) => f.id === 'status')?.value as string[] | undefined) ?? []

  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.activity.queryOptions({
      limit: 200,
      ...(campaignIds.length ? { campaignIds } : {}),
      ...(statuses.length ? { statuses: statuses as ActivityStatus[] } : {}),
    })
  )

  const rows = useMemo(() => (data?.items ?? []) as ActivityRow[], [data])

  const campaignOptions = campaigns.map((c) => ({ value: c.id, label: c.name }))

  const columns: ColumnDef<ActivityRow>[] = [
    {
      id: 'product',
      header: 'Produto',
      cell: ({ row }) => <ProductCell row={row.original} />,
      enableSorting: false,
    },
    {
      // hidden helper column so the Campanha faceted filter has a column to bind to.
      id: 'campaignId',
      accessorFn: (row) => row.campaignId,
      header: () => null,
      cell: () => null,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
      meta: { className: 'hidden', thClassName: 'hidden', tdClassName: 'hidden' },
    },
    {
      id: 'status',
      accessorFn: (row) => row.status,
      header: 'Status',
      cell: ({ row }) => <StatusBadge status={row.original.status} />,
      enableSorting: false,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
      meta: { className: 'w-40' },
    },
    {
      id: 'views',
      header: 'Views',
      cell: ({ row }) => (
        <span className='tabular-nums text-muted-foreground'>
          {row.original.views}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-24' },
    },
    {
      id: 'clicks',
      header: 'Clicks',
      cell: ({ row }) => (
        <span className='tabular-nums text-muted-foreground'>
          {row.original.clicks}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-24' },
    },
    {
      id: 'when',
      header: 'Quando',
      cell: ({ row }) => (
        <span
          className={cn(
            'whitespace-nowrap text-sm',
            row.original.status === 'in_progress' && row.original.eta
              ? 'text-foreground'
              : 'text-muted-foreground'
          )}
        >
          {whenLabel(row.original)}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-24 text-end' },
    },
  ]

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnFilters },
    getRowId: (row) => row.id,
    manualFiltering: true, // the server applies the campaign/status filters
    onColumnFiltersChange: setColumnFilters,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    initialState: {
      pagination: { pageSize: 20 },
      columnVisibility: { campaignId: false },
    },
  })

  return (
    <div className='flex flex-1 flex-col gap-4'>
      <DataTableToolbar
        table={table}
        filters={[
          { columnId: 'campaignId', title: 'Campanha', options: campaignOptions },
          { columnId: 'status', title: 'Status', options: STATUS_OPTIONS },
        ]}
      />

      <div className='overflow-hidden rounded-md border'>
        <Table className='table-fixed'>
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
              Array.from({ length: 8 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={columns.length}>
                    <Skeleton className='h-9 w-full' />
                  </TableCell>
                </TableRow>
              ))
            ) : isError ? (
              <TableRow>
                <TableCell
                  colSpan={columns.length}
                  className='h-24 text-center text-destructive'
                >
                  <AlertCircle className='mr-2 inline size-4' />
                  {error?.message ?? 'Erro ao carregar a atividade.'}
                </TableCell>
              </TableRow>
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
                <TableCell
                  colSpan={columns.length}
                  className='h-24 text-center text-muted-foreground'
                >
                  Nenhuma atividade ainda.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {table.getPageCount() > 1 ? <DataTablePagination table={table} /> : null}
    </div>
  )
}
