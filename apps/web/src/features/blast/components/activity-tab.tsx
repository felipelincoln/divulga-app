import { useMemo, useState } from 'react'
import {
  type ColumnDef,
  type ColumnFiltersState,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, Send } from 'lucide-react'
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
import { DataTablePagination, DataTableToolbar } from '@/components/data-table'
import { type BlastRow, STATUS_OPTIONS } from '../data/types'
import { ProgressCell, StateBadge } from './atoms'

function rel(ts: string | Date): string {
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

  const { data, isLoading, isError, error } = useQuery({
    ...trpc.blast.list.queryOptions({ limit: 200 }),
    // keep the table live while any blast is still sending (FIX B), then stop.
    refetchInterval: (q) =>
      (q.state.data?.items ?? []).some((b) => b.state === 'sending') ? 4000 : false,
  })

  const rows = useMemo(() => (data?.items ?? []) as BlastRow[], [data])

  const columns: ColumnDef<BlastRow>[] = [
    {
      id: 'message',
      header: 'Mensagem',
      cell: ({ row }) => (
        <div className='max-w-md truncate font-medium'>
          {row.original.message || (
            <span className='text-muted-foreground'>(sem texto)</span>
          )}
        </div>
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
      meta: { className: 'w-40' },
    },
    {
      id: 'progress',
      header: () => <span className='block text-end'>Progresso</span>,
      cell: ({ row }) => (
        <div className='text-end text-muted-foreground'>
          <ProgressCell blastId={row.original.blastId} />
        </div>
      ),
      enableSorting: false,
      meta: { className: 'w-28' },
    },
    {
      id: 'when',
      header: () => <span className='block text-end'>Quando</span>,
      cell: ({ row }) => (
        <span className='block whitespace-nowrap text-end text-sm text-muted-foreground'>
          {rel(row.original.createdAt)}
        </span>
      ),
      enableSorting: false,
      meta: { className: 'w-28' },
    },
  ]

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnFilters },
    getRowId: (row) => row.blastId,
    onColumnFiltersChange: setColumnFilters,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    initialState: { pagination: { pageSize: 20 } },
  })

  return (
    <div className='flex flex-1 flex-col gap-4'>
      <DataTableToolbar
        table={table}
        filters={[{ columnId: 'state', title: 'Estado', options: STATUS_OPTIONS }]}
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
                      : flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={columns.length}>
                    <Skeleton className='h-5 w-full' />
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
                  {error instanceof Error ? error.message : 'Erro ao carregar os disparos.'}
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
                <TableCell colSpan={columns.length} className='py-12'>
                  <div className='flex flex-col items-center justify-center gap-2 text-center'>
                    <Send className='size-7 text-muted-foreground' />
                    <p className='text-sm font-medium'>Nenhum disparo ainda</p>
                    <p className='text-xs text-muted-foreground'>
                      Seu primeiro disparo aparece aqui assim que for enviado.
                    </p>
                  </div>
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
