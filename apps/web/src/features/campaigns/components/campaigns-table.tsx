import { useState } from 'react'
import {
  type ColumnDef,
  type ColumnFiltersState,
  type SortingState,
  type VisibilityState,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  Archive,
  Clock,
  Megaphone,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Tag,
  Users,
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
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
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
import { CampaignDetailSheet } from '../campaign-detail'
import { NewCampaignDialog } from '../campaign-form'
import {
  type CampaignRow,
  formatInterval,
  formatWindow,
} from '../data/types'
import { StatusBadge } from './atoms'

const STATUS_OPTIONS = [
  { value: 'active', label: 'Ativa' },
  { value: 'paused', label: 'Pausada' },
  { value: 'draft', label: 'Rascunho' },
]

// ── Row actions (pause / resume · archive) ────────────────────────────────────
function RowActions({ row }: { row: CampaignRow }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirmArchive, setConfirmArchive] = useState(false)
  const active = row.status === 'active'

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.campaigns.list.queryKey() })

  const pause = useMutation(
    trpc.campaigns.pause.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha pausada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível pausar'),
    })
  )
  const resume = useMutation(
    trpc.campaigns.resume.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha retomada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível retomar'),
    })
  )
  const archive = useMutation(
    trpc.campaigns.archive.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha arquivada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível arquivar'),
    })
  )
  const pending = pause.isPending || resume.isPending

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant='ghost'
            size='icon'
            className='size-8 text-muted-foreground'
          >
            <MoreHorizontal className='size-4' />
            <span className='sr-only'>Ações</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' className='w-44'>
          {active ? (
            <DropdownMenuItem
              disabled={pending}
              onClick={() => pause.mutate({ id: row.id })}
            >
              <Pause className='size-3.5 text-muted-foreground' />
              Pausar
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              disabled={pending || row.status === 'archived'}
              onClick={() => resume.mutate({ id: row.id })}
            >
              <Play className='size-3.5 text-emerald-500' />
              Retomar
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant='destructive'
            onClick={() => setConfirmArchive(true)}
          >
            <Archive className='size-3.5' />
            Arquivar
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar “{row.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              A campanha sai da lista e para de disparar. Os envios já feitos não
              são afetados — o arquivamento não exclui os dados.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => archive.mutate({ id: row.id })}>
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function CampaignsTable() {
  const trpc = useTRPC()

  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({})
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
  const [sorting, setSorting] = useState<SortingState>([])

  // Detail opens in a Sheet (no new route) — same as the previous list.
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const openDetail = (id: string) => {
    setDetailId(id)
    setDetailOpen(true)
  }

  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.list.queryOptions({})
  )
  const rows = (data?.items ?? []) as CampaignRow[]

  const columns: ColumnDef<CampaignRow>[] = [
    {
      id: 'name',
      accessorKey: 'name',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Campanha' />
      ),
      cell: ({ row }) => (
        <div className='flex flex-col'>
          <span className='font-medium'>{row.original.name}</span>
          <span className='flex items-center gap-1 text-xs text-muted-foreground'>
            <Clock className='size-3' />
            {formatInterval(row.original.intervalMs, row.original.intervalUnit)}
          </span>
        </div>
      ),
      enableHiding: false,
    },
    {
      id: 'status',
      accessorKey: 'status',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Status' />
      ),
      cell: ({ row }) => <StatusBadge status={row.original.status} />,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
    },
    {
      id: 'window',
      header: 'Janela',
      cell: ({ row }) => (
        <span className='text-xs text-muted-foreground'>
          {formatWindow(row.original.window, row.original.daysOfWeek)}
        </span>
      ),
      enableSorting: false,
    },
    {
      id: 'groups',
      accessorFn: (row) => row._count?.groups ?? 0,
      header: ({ column }) => (
        <DataTableColumnHeader
          column={column}
          title='Grupos'
          className='justify-end'
        />
      ),
      cell: ({ row }) => (
        <span className='flex items-center justify-end gap-1 tabular-nums text-muted-foreground'>
          <Users className='size-3.5' />
          {row.original._count?.groups ?? 0}
        </span>
      ),
      meta: { className: 'text-end' },
    },
    {
      id: 'coupons',
      accessorFn: (row) => row._count?.couponV2s ?? 0,
      header: ({ column }) => (
        <DataTableColumnHeader
          column={column}
          title='Cupons'
          className='justify-end'
        />
      ),
      cell: ({ row }) => (
        <span className='flex items-center justify-end gap-1 tabular-nums text-muted-foreground'>
          <Tag className='size-3.5' />
          {row.original._count?.couponV2s ?? 0}
        </span>
      ),
      meta: { className: 'text-end' },
    },
    {
      id: 'actions',
      cell: ({ row }) => <RowActions row={row.original} />,
      enableSorting: false,
      enableHiding: false,
      meta: { className: 'text-end' },
    },
  ]

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting, columnVisibility, columnFilters },
    getRowId: (row) => row.id,
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    initialState: { pagination: { pageSize: 20 } },
  })

  return (
    <div className='flex flex-1 flex-col gap-4'>
      <DataTableToolbar
        table={table}
        searchKey='name'
        searchPlaceholder='Buscar campanha…'
        filters={[
          { columnId: 'status', title: 'Status', options: STATUS_OPTIONS },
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
                    className={cn(
                      header.column.columnDef.meta?.className,
                      header.column.columnDef.meta?.thClassName
                    )}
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
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={columns.length}>
                    <Skeleton className='h-8 w-full' />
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
                  {error?.message ?? 'Erro ao carregar as campanhas.'}
                </TableCell>
              </TableRow>
            ) : table.getRowModel().rows.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  className='cursor-pointer'
                  onClick={() => openDetail(row.original.id)}
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell
                      key={cell.id}
                      className={cn(
                        cell.column.columnDef.meta?.className,
                        cell.column.columnDef.meta?.tdClassName
                      )}
                      // the actions cell has its own menu — don't open the sheet.
                      onClick={
                        cell.column.id === 'actions'
                          ? (e) => e.stopPropagation()
                          : undefined
                      }
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={columns.length} className='py-16'>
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
                    <NewCampaignDialog
                      trigger={
                        <Button>
                          <Plus />
                          Nova campanha
                        </Button>
                      }
                    />
                  </div>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {table.getPageCount() > 1 ? <DataTablePagination table={table} /> : null}

      <CampaignDetailSheet
        campaignId={detailId}
        open={detailOpen}
        onOpenChange={setDetailOpen}
      />
    </div>
  )
}
