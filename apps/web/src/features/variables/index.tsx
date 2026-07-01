import { useState } from 'react'
import {
  type ColumnDef,
  type ColumnFiltersState,
  type SortingState,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  Braces,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  X,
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
import { BadgeOverflow } from '@/components/ui/badge-overflow'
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
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

type Variable = {
  id: string
  name: string
  values: string[]
}

// Mirrors @divulga/contracts normalizeVariableName: drop the leading `$`, lowercase.
const normalizeName = (raw: string): string =>
  raw.trim().replace(/^\$+/, '').toLowerCase()
const NAME_RE = /^[a-z][a-z0-9_]*$/

// ── Values chip input ─────────────────────────────────────────────────────────
function ValuesInput({
  values,
  onChange,
}: {
  values: string[]
  onChange: (v: string[]) => void
}) {
  const [draft, setDraft] = useState('')
  const add = () => {
    const v = draft.trim()
    setDraft('')
    if (!v || values.includes(v)) return
    onChange([...values, v])
  }
  const removeAt = (i: number) => onChange(values.filter((_, idx) => idx !== i))

  return (
    <div className='space-y-2'>
      {values.length > 0 ? (
        <div className='flex flex-wrap gap-1.5'>
          {values.map((v, i) => (
            <Badge key={`${v}-${i}`} variant='secondary' className='gap-1 pe-1 font-normal'>
              {v}
              <button
                type='button'
                onClick={() => removeAt(i)}
                className='rounded-sm text-muted-foreground hover:text-foreground'
                aria-label={`Remover ${v}`}
              >
                <X className='size-3' />
              </button>
            </Badge>
          ))}
        </div>
      ) : null}
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault()
            add()
          } else if (e.key === 'Backspace' && draft === '' && values.length > 0) {
            removeAt(values.length - 1)
          }
        }}
        onBlur={add}
        placeholder='Digite um valor e tecle Enter'
      />
    </div>
  )
}

// ── Create / edit dialog (variable=null → create) ─────────────────────────────
function VariableDialog({
  variable,
  open,
  onOpenChange,
}: {
  variable: Variable | null
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const editing = variable !== null

  const [name, setName] = useState(variable?.name ?? '')
  const [values, setValues] = useState<string[]>(variable?.values ?? [])
  // NOTE: no prefill effect — the parent remounts this dialog per open
  // (key=`${id ?? 'new'}-${openSeq}`), so the useState initializers re-seed on open.

  const normalized = normalizeName(name)
  const nameValid = NAME_RE.test(normalized)
  const nameDirty = name.trim().length > 0
  const valid = nameValid && values.length > 0

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.variables.list.queryKey() })

  const create = useMutation(
    trpc.variables.create.mutationOptions({
      onSuccess: () => {
        invalidate()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const update = useMutation(
    trpc.variables.update.mutationOptions({
      onSuccess: () => {
        invalidate()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const pending = create.isPending || update.isPending

  const submit = () => {
    const payload = { name: normalized, values }
    if (editing) update.mutate({ id: variable.id, ...payload })
    else create.mutate(payload)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{editing ? 'Editar variável' : 'Nova variável'}</DialogTitle>
          <DialogDescription>
            Textos alternados. No envio, um valor é sorteado por mensagem — use{' '}
            <code className='rounded bg-muted px-1 py-0.5 text-xs'>$nome</code> no template.
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='var-nome'>Nome</Label>
            <div className='relative'>
              <span className='pointer-events-none absolute inset-y-0 start-3 flex items-center text-muted-foreground'>
                $
              </span>
              <Input
                id='var-nome'
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder='saudacao'
                className='ps-6 font-mono'
                autoComplete='off'
              />
            </div>
            {nameDirty && !nameValid ? (
              <p className='text-xs text-destructive'>
                Use apenas letras minúsculas, números e _ (começando por letra). Ex.: $saudacao
              </p>
            ) : (
              <p className='text-xs text-muted-foreground'>
                No template vira{' '}
                <code className='rounded bg-muted px-1 py-0.5'>
                  ${nameValid ? normalized : 'nome'}
                </code>
              </p>
            )}
          </div>

          <div className='space-y-2'>
            <Label>Valores</Label>
            <ValuesInput values={values} onChange={setValues} />
            <p className='text-xs text-muted-foreground'>
              {values.length > 0
                ? `${values.length} valor${values.length > 1 ? 'es' : ''} — sorteia 1 por envio.`
                : 'Adicione ao menos um valor.'}
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button disabled={!valid || pending} onClick={submit}>
            {pending ? 'Salvando…' : editing ? 'Salvar' : 'Criar variável'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Row actions ───────────────────────────────────────────────────────────────
function RowActions({
  variable,
  onEdit,
}: {
  variable: Variable
  onEdit: (v: Variable) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const remove = useMutation(
    trpc.variables.remove.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: trpc.variables.list.queryKey() })
        toast.success('Variável arquivada.')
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
          <DropdownMenuItem onClick={() => onEdit(variable)}>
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
            <AlertDialogTitle>Arquivar “${variable.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              A variável sai da biblioteca. Os dados são preservados (arquivamento, não
              exclusão).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => remove.mutate({ id: variable.id })}>
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function Variables() {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.variables.list.queryOptions({})
  )
  const variables = (data?.items ?? []) as Variable[]

  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
  const [sorting, setSorting] = useState<SortingState>([])

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<Variable | null>(null)
  const [openSeq, setOpenSeq] = useState(0)

  const openCreate = () => {
    setEditing(null)
    setOpenSeq((s) => s + 1)
    setDialogOpen(true)
  }
  const openEdit = (v: Variable) => {
    setEditing(v)
    setOpenSeq((s) => s + 1)
    setDialogOpen(true)
  }

  const columns: ColumnDef<Variable>[] = [
    {
      id: 'name',
      accessorFn: (row) => row.name,
      header: ({ column }) => <DataTableColumnHeader column={column} title='Nome' />,
      cell: ({ row }) => (
        <span className='font-mono font-medium'>${row.original.name}</span>
      ),
      enableHiding: false,
    },
    {
      id: 'values',
      header: 'Valores',
      cell: ({ row }) => (
        <BadgeOverflow
          items={row.original.values}
          lineCount={1}
          className='max-w-md'
          renderBadge={(v) => (
            <Badge variant='secondary' className='font-normal'>
              {v}
            </Badge>
          )}
        />
      ),
      enableSorting: false,
    },
    {
      id: 'count',
      accessorFn: (row) => row.values.length,
      header: ({ column }) => <DataTableColumnHeader column={column} title='Qtd.' />,
      cell: ({ row }) => (
        <span className='tabular-nums text-muted-foreground'>
          {row.original.values.length}
        </span>
      ),
    },
    {
      id: 'actions',
      cell: ({ row }) => <RowActions variable={row.original} onEdit={openEdit} />,
      enableSorting: false,
      enableHiding: false,
      meta: { className: 'text-end' },
    },
  ]

  const table = useReactTable({
    data: variables,
    columns,
    state: { sorting, columnFilters },
    getRowId: (row) => row.id,
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageSize: 20 } },
  })

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main>
        <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
          <div className='space-y-1'>
            <h1 className='text-2xl font-bold tracking-tight'>Variáveis</h1>
            <p className='text-sm text-muted-foreground'>
              Textos alternados ($nome) — um valor sorteado por envio.
            </p>
          </div>
          <Button onClick={openCreate}>
            <Plus />
            Nova variável
          </Button>
        </div>

        {isError ? (
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>Não foi possível carregar as variáveis</p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='flex flex-1 flex-col gap-4'>
            <DataTableToolbar
              table={table}
              searchKey='name'
              searchPlaceholder='Buscar variável…'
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
                          <Braces className='size-8 text-muted-foreground' />
                          <div>
                            <p className='text-sm font-medium'>Nenhuma variável ainda</p>
                            <p className='text-xs text-muted-foreground'>
                              Crie uma variável para alternar textos nas suas campanhas.
                            </p>
                          </div>
                          <Button onClick={openCreate}>
                            <Plus />
                            Nova variável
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

        <VariableDialog
          key={`${editing?.id ?? 'new'}-${openSeq}`}
          variable={editing}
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
