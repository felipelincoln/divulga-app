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
import { type ChipEventType } from '../data/types'
import { EventBadge, EVENT_META } from './atoms'

type EventRow = {
  id: string
  chipId: string
  chipLabel: string
  type: ChipEventType
  detail: string | null
  groupId: string | null
  groupName: string | null
  ts: string | Date
}

function rel(ts: string | Date): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000))
  if (mins < 1) return 'agora'
  if (mins < 60) return `há ${mins} min`
  const h = Math.floor(mins / 60)
  if (h < 24) return `há ${h} h`
  return `há ${Math.floor(h / 24)} d`
}

function detailOf(e: EventRow): string {
  if (e.type === 'send' && e.groupName) return `Enviou para ${e.groupName}`
  if (e.groupName) return `${e.detail ?? ''} · ${e.groupName}`.trim()
  return e.detail ?? '—'
}

export function LogsTab() {
  const trpc = useTRPC()
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])

  const { data: chipsData } = useQuery(trpc.chips.list.queryOptions())
  const chips = (chipsData?.items ?? []) as Array<{ id: string; label: string }>

  // Faceted-filter selections drive the SERVER query (manual filtering).
  const chipIds =
    (columnFilters.find((f) => f.id === 'chipId')?.value as string[] | undefined) ?? []
  const types =
    (columnFilters.find((f) => f.id === 'type')?.value as string[] | undefined) ?? []

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(
    trpc.chips.events.infiniteQueryOptions(
      {
        limit: 50,
        ...(chipIds.length ? { chipIds } : {}),
        ...(types.length ? { types: types as ChipEventType[] } : {}),
      },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  const rows = useMemo(
    () => (data?.pages ?? []).flatMap((p) => (p as { items: EventRow[] }).items),
    [data]
  )

  const chipOptions = chips.map((c) => ({ value: c.id, label: c.label }))
  const eventOptions = Object.entries(EVENT_META).map(([value, meta]) => ({
    value,
    label: meta.label,
  }))

  const columns: ColumnDef<EventRow>[] = [
    {
      id: 'when',
      header: 'Quando',
      cell: ({ row }) => (
        <span className='whitespace-nowrap text-sm text-muted-foreground'>
          {rel(row.original.ts)}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-28' },
    },
    {
      id: 'chipId',
      accessorFn: (row) => row.chipId,
      header: 'Número',
      cell: ({ row }) => (
        <span className='whitespace-nowrap text-sm font-medium'>
          {row.original.chipLabel}
        </span>
      ),
      enableSorting: false,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
      meta: { className: 'w-40' },
    },
    {
      id: 'type',
      accessorFn: (row) => row.type,
      header: 'Evento',
      cell: ({ row }) => <EventBadge type={row.original.type} />,
      enableSorting: false,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
      meta: { className: 'w-40' },
    },
    {
      id: 'detail',
      header: 'Detalhe',
      cell: ({ row }) => <span className='text-sm'>{detailOf(row.original)}</span>,
      enableSorting: false,
    },
  ]

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnFilters },
    getRowId: (row) => row.id,
    manualFiltering: true, // the server applies the chip/event filters
    onColumnFiltersChange: setColumnFilters,
    getCoreRowModel: getCoreRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
  })

  // Infinite scroll: load more as the sentinel nears the viewport.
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
          { columnId: 'chipId', title: 'Número', options: chipOptions },
          { columnId: 'type', title: 'Evento', options: eventOptions },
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
                  {error?.message ?? 'Erro ao carregar os registros.'}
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
                  Nenhum registro ainda.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {/* Infinite-scroll sentinel + spinner. */}
      <div ref={sentinelRef} className='flex justify-center py-2'>
        {isFetchingNextPage ? (
          <Loader2 className='size-4 animate-spin text-muted-foreground' />
        ) : null}
      </div>
    </div>
  )
}
