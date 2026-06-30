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
  Eye,
  Link2,
  MoreHorizontal,
  Pencil,
  Power,
  PowerOff,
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
import { type InviteRow } from '../data/types'
import { StateBadge, CopyUrlButton } from './atoms'
import { EditLinkDialog } from './edit-link-dialog'
import { LandingPreviewDialog } from './landing-preview-dialog'
import { NewLinkDialog } from './new-link-dialog'

const STATE_OPTIONS = [
  { value: 'active', label: 'Ativo' },
  { value: 'disabled', label: 'Desabilitado' },
]

// ── Row actions (edit · enable/disable · archive) ────────────────────────────
function RowActions({
  row,
  onEdit,
  onPreview,
}: {
  row: InviteRow
  onEdit: (id: string) => void
  onPreview: (id: string) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirmArchive, setConfirmArchive] = useState(false)
  const active = row.state === 'active'

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.invites.list.queryKey() })

  const enable = useMutation(
    trpc.invites.enable.mutationOptions({
      onSuccess: invalidate,
      onError: (e) => toast.error(e.message),
    })
  )
  const disable = useMutation(
    trpc.invites.disable.mutationOptions({
      onSuccess: invalidate,
      onError: (e) => toast.error(e.message),
    })
  )
  const remove = useMutation(
    trpc.invites.remove.mutationOptions({
      onSuccess: () => {
        invalidate()
        toast.success('Link arquivado.')
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const pending = enable.isPending || disable.isPending

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant='ghost' size='icon' className='size-8 text-muted-foreground'>
            <MoreHorizontal className='size-4' />
            <span className='sr-only'>Ações</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' className='w-44'>
          <DropdownMenuItem onClick={() => onEdit(row.id)}>
            <Pencil className='size-3.5 text-muted-foreground' />
            Editar
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onPreview(row.id)}>
            <Eye className='size-3.5 text-muted-foreground' />
            Pré-visualizar
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={pending}
            onClick={() =>
              active ? disable.mutate({ id: row.id }) : enable.mutate({ id: row.id })
            }
          >
            {active ? (
              <PowerOff className='size-3.5 text-muted-foreground' />
            ) : (
              <Power className='size-3.5 text-emerald-500' />
            )}
            {active ? 'Desabilitar' : 'Habilitar'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant='destructive'
            onClick={() => setConfirmArchive(true)}
          >
            <Trash2 className='size-3.5' />
            Arquivar
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar “{row.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              O link para de rotear e sai da lista. Os dados (cliques) são
              preservados — o arquivamento é reversível no banco.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => remove.mutate({ id: row.id })}>
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function InvitesTable() {
  const trpc = useTRPC()

  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({})
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
  const [sorting, setSorting] = useState<SortingState>([])
  const [editId, setEditId] = useState<string | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)

  const { data, isLoading, isError, error } = useQuery(
    trpc.invites.list.queryOptions({})
  )
  const rows = (data?.items ?? []) as InviteRow[]

  const columns: ColumnDef<InviteRow>[] = [
    {
      id: 'name',
      accessorFn: (row) => row.name,
      header: ({ column }) => <DataTableColumnHeader column={column} title='Nome' />,
      cell: ({ row }) => (
        <div>
          <div className='flex items-center gap-2'>
            <span className='font-medium'>{row.original.name}</span>
            {row.original.landingMode ? (
              <Badge
                variant='outline'
                className='gap-1 font-normal text-muted-foreground'
              >
                <Eye className='size-3' />
                Landing
              </Badge>
            ) : null}
          </div>
          <div className='text-xs text-muted-foreground'>{row.original.id}</div>
        </div>
      ),
      enableHiding: false,
    },
    {
      id: 'url',
      header: 'URL',
      cell: ({ row }) => (
        <div className='flex items-center gap-1'>
          <span className='max-w-[16rem] truncate text-xs text-muted-foreground'>
            {row.original.publicUrl}
          </span>
          <CopyUrlButton url={row.original.publicUrl} />
        </div>
      ),
      enableSorting: false,
    },
    {
      id: 'state',
      accessorKey: 'state',
      header: ({ column }) => <DataTableColumnHeader column={column} title='Estado' />,
      cell: ({ row }) => <StateBadge state={row.original.state} />,
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
    },
    {
      id: 'groups',
      accessorFn: (row) => row.groupsCount,
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Grupos' />
      ),
      cell: ({ row }) => (
        <span className='tabular-nums text-muted-foreground'>
          {row.original.groupsCount}
        </span>
      ),
      meta: { className: 'text-end' },
    },
    {
      id: 'clicks',
      accessorFn: (row) => row.clicksTotal,
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Cliques' />
      ),
      cell: ({ row }) => (
        <span className='tabular-nums text-muted-foreground'>
          {row.original.clicksTotal}
        </span>
      ),
      meta: { className: 'text-end' },
    },
    {
      id: 'actions',
      cell: ({ row }) => (
        <RowActions row={row.original} onEdit={setEditId} onPreview={setPreviewId} />
      ),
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
        searchPlaceholder='Buscar link…'
        filters={[{ columnId: 'state', title: 'Estado', options: STATE_OPTIONS }]}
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
                  {error?.message ?? 'Erro ao carregar os links.'}
                </TableCell>
              </TableRow>
            ) : table.getRowModel().rows.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell
                      key={cell.id}
                      className={cn(
                        cell.column.columnDef.meta?.className,
                        cell.column.columnDef.meta?.tdClassName
                      )}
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
                    <Link2 className='size-8 text-muted-foreground' />
                    <div>
                      <p className='text-sm font-medium'>
                        Nenhum link de convite ainda
                      </p>
                      <p className='text-xs text-muted-foreground'>
                        Crie um link de captação para começar a receber entradas.
                      </p>
                    </div>
                    <NewLinkDialog />
                  </div>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <DataTablePagination table={table} className='mt-auto' />

      <EditLinkDialog
        key={editId ?? 'closed'}
        id={editId}
        open={editId !== null}
        onOpenChange={(open) => {
          if (!open) setEditId(null)
        }}
      />

      <LandingPreviewDialog
        key={previewId ?? 'preview-closed'}
        id={previewId}
        open={previewId !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewId(null)
        }}
      />
    </div>
  )
}
