import { useEffect, useMemo, useRef, useState } from 'react'
import {
  type ColumnDef,
  type ColumnFiltersState,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  useReactTable,
} from '@tanstack/react-table'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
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
import { DataTableToolbar } from '@/components/data-table'

type ActivityRow = {
  id: string
  ts: string
  campaignId: string
  campaignName: string
  rawLink: string
  groupSubject: string
  state: string
  chipLabel: string | null
}

// Display meta for the per-dispatch state (job states + the no-job cooldown case).
const STATE_META: Record<string, { label: string; dot: string }> = {
  delivered: { label: 'Entregue', dot: 'bg-green-500' },
  pending: { label: 'Pendente', dot: 'bg-amber-500' },
  cooldown: { label: 'Cooldown', dot: 'bg-sky-500' },
  not_delivered: { label: 'Não entregue', dot: 'bg-muted-foreground' },
  cancelled: { label: 'Cancelado', dot: 'bg-muted-foreground' },
  revoked: { label: 'Revogado', dot: 'bg-red-500' },
}
const STATE_OPTIONS = Object.entries(STATE_META).map(([value, m]) => ({
  value,
  label: m.label,
}))

function StateBadge({ state }: { state: string }) {
  const m = STATE_META[state] ?? { label: state, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary' className='font-normal'>
      <span className={cn('me-1 size-2 rounded-full', m.dot)} />
      {m.label}
    </Badge>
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

export function ActivityTab() {
  const trpc = useTRPC()
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])

  const { data: campaignsData } = useQuery(trpc.campaigns.list.queryOptions({}))
  const campaigns = (campaignsData?.items ?? []) as Array<{ id: string; name: string }>

  // Faceted-filter selections drive the SERVER query (manual filtering).
  const campaignIds =
    (columnFilters.find((f) => f.id === 'campaignId')?.value as string[] | undefined) ?? []
  const states =
    (columnFilters.find((f) => f.id === 'state')?.value as string[] | undefined) ?? []

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(
    trpc.campaigns.activity.infiniteQueryOptions(
      {
        limit: 50,
        ...(campaignIds.length ? { campaignIds } : {}),
        ...(states.length
          ? {
              states: states as (
                | 'delivered'
                | 'pending'
                | 'cooldown'
                | 'cancelled'
                | 'revoked'
                | 'not_delivered'
              )[],
            }
          : {}),
      },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  const rows = useMemo(
    () => (data?.pages ?? []).flatMap((p) => (p as { items: ActivityRow[] }).items),
    [data]
  )

  const campaignOptions = campaigns.map((c) => ({ value: c.id, label: c.name }))

  const columns: ColumnDef<ActivityRow>[] = [
    {
      id: 'when',
      header: 'Quando',
      cell: ({ row }) => (
        <span className='whitespace-nowrap text-sm text-muted-foreground'>
          {rel(row.original.ts)}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-24' },
    },
    {
      id: 'campaignId',
      accessorFn: (row) => row.campaignId,
      header: 'Campanha',
      cell: ({ row }) => (
        <span className='whitespace-nowrap text-sm font-medium'>
          {row.original.campaignName}
        </span>
      ),
      enableSorting: false,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
      meta: { className: 'w-44' },
    },
    {
      id: 'group',
      header: 'Grupo',
      cell: ({ row }) => (
        <span className='line-clamp-1 text-sm'>{row.original.groupSubject || '—'}</span>
      ),
      enableSorting: false,
      meta: { className: 'w-44' },
    },
    {
      id: 'link',
      header: 'Link',
      cell: ({ row }) => (
        <span className='line-clamp-1 max-w-[16rem] text-xs text-muted-foreground'>
          {row.original.rawLink}
        </span>
      ),
      enableSorting: false,
    },
    {
      id: 'state',
      accessorFn: (row) => row.state,
      header: 'Estado',
      cell: ({ row }) => <StateBadge state={row.original.state} />,
      enableSorting: false,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
      meta: { className: 'w-32' },
    },
    {
      id: 'chip',
      header: 'Número',
      cell: ({ row }) => (
        <span className='whitespace-nowrap text-sm text-muted-foreground'>
          {row.original.chipLabel ?? '—'}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-32' },
    },
  ]

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnFilters },
    getRowId: (row) => row.id,
    manualFiltering: true, // the server applies the campaign/state filters
    onColumnFiltersChange: setColumnFilters,
    getCoreRowModel: getCoreRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
  })

  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) void fetchNextPage()
      },
      { rootMargin: '200px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  return (
    <div className='flex flex-1 flex-col gap-4'>
      <DataTableToolbar
        table={table}
        filters={[
          { columnId: 'campaignId', title: 'Campanha', options: campaignOptions },
          { columnId: 'state', title: 'Estado', options: STATE_OPTIONS },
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
              Array.from({ length: 8 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={columns.length}>
                    <Skeleton className='h-6 w-full' />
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
                  Nenhum disparo ainda.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <div ref={sentinelRef} className='flex justify-center py-2'>
        {isFetchingNextPage ? (
          <Loader2 className='size-4 animate-spin text-muted-foreground' />
        ) : null}
      </div>
    </div>
  )
}
