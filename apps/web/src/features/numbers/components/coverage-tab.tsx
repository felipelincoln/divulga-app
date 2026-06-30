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
import { AlertCircle, MoreHorizontal, Pin, PinOff, Star } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { BadgeOverflow } from '@/components/ui/badge-overflow'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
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
import { InitialsAvatar } from './atoms'

type CoverageStatus = 'covered' | 'at-risk' | 'no-network'

type CoverageRow = {
  groupId: string
  groupName: string | null
  primaryChipId: string | null
  primaryChipLabel: string | null
  pinnedChipId: string | null
  status: CoverageStatus
  members: Array<{ id: string; label: string; connected: boolean }>
}

const STATUS_META: Record<CoverageStatus, { label: string; cls: string }> = {
  covered: {
    label: 'Coberto',
    cls: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  },
  'at-risk': {
    label: 'Em risco',
    cls: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  },
  'no-network': {
    label: 'Sem cobertura',
    cls: 'bg-red-500/10 text-red-600 dark:text-red-400',
  },
}

// Group avatar: the real WhatsApp group picture (on-demand via groups.photo), else
// deterministic initials.
function GroupAvatar({ groupId, name }: { groupId: string; name: string }) {
  const trpc = useTRPC()
  const { data } = useQuery({
    ...trpc.groups.photo.queryOptions({ groupId }),
    staleTime: 5 * 60 * 1000,
  })
  return <InitialsAvatar name={name} avatarUrl={data?.url} className='size-8' />
}

export function CoverageTab() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({})
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
  const [sorting, setSorting] = useState<SortingState>([])

  const { data, isLoading, isError, error } = useQuery(
    trpc.chips.coverage.queryOptions()
  )
  const rows = (data?.items ?? []) as CoverageRow[]

  const setPrimary = useMutation(
    trpc.chips.setPrimary.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.chips.coverage.queryKey(),
        })
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const pin = (groupId: string, chipId: string | null, label?: string) => {
    setPrimary.mutate(
      { groupId, chipId },
      {
        onSuccess: () =>
          toast.success(
            chipId ? `Primário fixado: ${label}` : 'Primário liberado (automático)'
          ),
      }
    )
  }

  // Faceted "Chip" filter — the primary chips currently in use (by id, label shown).
  const chipOptions = Array.from(
    new Map(
      rows
        .filter((r) => r.primaryChipId && r.primaryChipLabel)
        .map((r) => [r.primaryChipId!, r.primaryChipLabel!])
    ).entries()
  ).map(([value, label]) => ({ value, label }))

  const columns: ColumnDef<CoverageRow>[] = [
    {
      id: 'group',
      accessorFn: (row) => row.groupName ?? '',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Grupo' />
      ),
      cell: ({ row }) => (
        <div className='flex items-center gap-3'>
          <GroupAvatar
            groupId={row.original.groupId}
            name={row.original.groupName ?? '?'}
          />
          <span className='font-medium'>{row.original.groupName ?? '—'}</span>
        </div>
      ),
      enableHiding: false,
    },
    {
      id: 'primary',
      accessorFn: (row) => row.primaryChipId ?? '',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Chip primário' />
      ),
      cell: ({ row }) =>
        row.original.primaryChipLabel ? (
          <Badge variant='secondary' className='gap-1 font-normal'>
            {row.original.pinnedChipId ? <Pin className='size-3' /> : null}
            {row.original.primaryChipLabel}
          </Badge>
        ) : (
          <span className='text-sm text-muted-foreground'>— sem primário</span>
        ),
      filterFn: (row, _id, value: string[]) =>
        value.includes(row.original.primaryChipId ?? ''),
    },
    {
      id: 'status',
      accessorKey: 'status',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Cobertura' />
      ),
      cell: ({ row }) => {
        const meta = STATUS_META[row.original.status]
        return (
          <Badge
            variant='outline'
            className={cn('font-normal border-transparent', meta.cls)}
          >
            {meta.label}
          </Badge>
        )
      },
      filterFn: (row, id, value: string[]) => value.includes(row.getValue(id)),
    },
    {
      id: 'chips',
      header: 'Números',
      cell: ({ row }) => (
        <BadgeOverflow
          items={row.original.members.map((m) => m.label)}
          renderBadge={(label) => (
            <Badge variant='outline' className='font-normal'>
              {label}
            </Badge>
          )}
          renderOverflow={(count) => (
            <Badge variant='outline' className='font-normal text-muted-foreground'>
              +{count}
            </Badge>
          )}
        />
      ),
      enableSorting: false,
    },
    {
      id: 'actions',
      cell: ({ row }) => {
        const connectedMembers = row.original.members.filter((m) => m.connected)
        return (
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
            <DropdownMenuContent align='end' className='w-52'>
              <DropdownMenuLabel>Fixar primário</DropdownMenuLabel>
              {connectedMembers.length ? (
                connectedMembers.map((m) => (
                  <DropdownMenuItem
                    key={m.id}
                    onClick={() => pin(row.original.groupId, m.id, m.label)}
                    disabled={m.id === row.original.pinnedChipId}
                  >
                    <Star className='size-3.5 text-muted-foreground' />
                    {m.label}
                  </DropdownMenuItem>
                ))
              ) : (
                <DropdownMenuItem disabled>
                  Nenhum número conectado neste grupo
                </DropdownMenuItem>
              )}
              {row.original.pinnedChipId ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => pin(row.original.groupId, null)}
                  >
                    <PinOff className='size-3.5 text-muted-foreground' />
                    Liberar (automático)
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        )
      },
      enableSorting: false,
      enableHiding: false,
    },
  ]

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting, columnVisibility, columnFilters },
    getRowId: (row) => row.groupId,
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
        searchKey='group'
        searchPlaceholder='Buscar grupo…'
        filters={[{ columnId: 'primary', title: 'Chip', options: chipOptions }]}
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
                  {error?.message ?? 'Erro ao carregar a cobertura.'}
                </TableCell>
              </TableRow>
            ) : table.getRowModel().rows.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  data-state={row.getIsSelected() && 'selected'}
                >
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
                <TableCell
                  colSpan={columns.length}
                  className='h-24 text-center text-muted-foreground'
                >
                  Nenhum grupo coberto ainda.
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
