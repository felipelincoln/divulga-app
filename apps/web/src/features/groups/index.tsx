import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  MoreHorizontal,
  Power,
  PowerOff,
  RefreshCw,
  Users2,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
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

// ── ESTADO (EstadoCiclo — ciclo de vida do usuário) ──────────────────────────
// ativo | desabilitado | arquivado. A lista esconde arquivados por padrão; o
// filtro explícito sobrepõe (grupos.list aceita { estado }).
const estadoInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativo', dot: 'bg-green-500' },
  disabled: { label: 'Desabilitado', dot: 'bg-amber-500' },
  archived: { label: 'Arquivado', dot: 'bg-muted-foreground' },
}

// ── MEMBERSHIP (GrupoMembership — dirigido pelo discovery) ───────────────────
const membershipInfo: Record<string, { label: string; dot: string }> = {
  discovered: { label: 'Descoberto', dot: 'bg-sky-500' },
  active: { label: 'Ativo', dot: 'bg-green-500' },
  left: { label: 'Saiu', dot: 'bg-red-500' },
  full: { label: 'Cheio', dot: 'bg-amber-500' },
  curated: { label: 'Curado', dot: 'bg-violet-500' },
  ineligible: { label: 'Inelegível', dot: 'bg-muted-foreground' },
}

function DotBadge({
  info,
  raw,
}: {
  info?: { label: string; dot: string }
  raw: string
}) {
  const resolved = info ?? { label: raw, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', resolved.dot)} />
      {resolved.label}
    </Badge>
  )
}

const STATE_FILTERS = ['active', 'disabled', 'archived'] as const

export function Groups() {
  // ── PADRÃO tRPC + TanStack Query (v5) ──────────────────────────────────────
  // grupos.list → { items, nextCursor }. items = Grupo[] (linhas cruas do
  // schema): id, jid, subject, membership, estado, chipPreferidoId, habilitado.
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  // 'todos' = sem filtro (router esconde arquivados por padrão).
  const [state, setState] = useState<string>('todos')

  const listInput = state === 'todos' ? {} : { state: state as any }

  const { data, isLoading, isError, error } = useQuery(
    trpc.groups.list.queryOptions(listInput)
  )
  const items = data?.items ?? []

  // Revalida a lista após qualquer ação (estado/membership podem mudar e sair
  // do filtro atual). Invalida TODA a família groups.list p/ simplicidade.
  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.groups.list.queryKey(),
    })

  const markCurated = useMutation(
    trpc.groups.markCurated.mutationOptions({ onSuccess: invalidate })
  )
  const archive = useMutation(
    trpc.groups.archive.mutationOptions({ onSuccess: invalidate })
  )
  const enable = useMutation(
    trpc.groups.enable.mutationOptions({ onSuccess: invalidate })
  )
  const disable = useMutation(
    trpc.groups.disable.mutationOptions({ onSuccess: invalidate })
  )
  // Botão "Atualizar": re-fetch grupos+membros (pega grupo novo, atualiza
  // contagem, reapa grupo que o chip deixou).
  const resync = useMutation(
    trpc.groups.resync.mutationOptions({
      onSuccess: (r) => {
        invalidate()
        if (r.chips === 0) {
          toast.warning('Nenhum chip conectado para atualizar')
          return
        }
        toast.success(
          `Sincronizado: ${r.groups} grupo(s) em ${r.chips} chip(s)` +
            (r.reaped > 0 ? ` · ${r.reaped} removido(s)` : '')
        )
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const anyPending =
    markCurated.isPending ||
    archive.isPending ||
    enable.isPending ||
    disable.isPending

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between gap-2 space-y-2'>
          <div>
            <h1 className='text-2xl font-bold tracking-tight'>Grupos</h1>
            <p className='text-sm text-muted-foreground'>
              Visão global reconciliada pelo discovery dos chips.
            </p>
          </div>
          <div className='flex items-center gap-2'>
            {/* ── ATUALIZAR — re-fetch grupos+membros (reaper + pega grupo novo) ── */}
            <Button
              variant='outline'
              size='sm'
              onClick={() => resync.mutate()}
              disabled={resync.isPending}
            >
              <RefreshCw
                className={cn(
                  'size-4',
                  resync.isPending && 'animate-spin'
                )}
              />
              Atualizar
            </Button>
            {/* ── FILTRO POR ESTADO ─────────────────────────────────────────── */}
            <Select value={state} onValueChange={setState}>
              <SelectTrigger className='w-44'>
                <SelectValue placeholder='Estado' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='todos'>Todos (ativos)</SelectItem>
                {STATE_FILTERS.map((e) => (
                  <SelectItem key={e} value={e}>
                    {estadoInfo[e]?.label ?? e}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {isError ? (
          // ── ERRO ────────────────────────────────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os grupos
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
                  <TableHead>Grupo</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead>Membership</TableHead>
                  <TableHead>Chip preferido</TableHead>
                  <TableHead className='w-12' />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  // ── LOADING (skeleton rows) ────────────────────────────────
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-56' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-24 rounded-full' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-24 rounded-full' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-4 w-20' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='size-8 rounded-md' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  // ── EMPTY ──────────────────────────────────────────────────
                  <TableRow>
                    <TableCell colSpan={5} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <Users2 className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            {state === 'todos'
                              ? 'Nenhum grupo descoberto ainda'
                              : 'Nenhum grupo neste estado'}
                          </p>
                          <p className='max-w-sm text-xs text-muted-foreground'>
                            {state === 'todos'
                              ? 'Conecte um chip e rode o discovery para reconciliar os grupos participantes.'
                              : 'Ajuste o filtro de estado para ver outros grupos.'}
                          </p>
                        </div>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  // ── DADOS REAIS ────────────────────────────────────────────
                  items.map((g) => (
                    <TableRow key={g.id}>
                      <TableCell>
                        <div className='font-medium'>{g.subject || '—'}</div>
                        <div className='text-xs text-muted-foreground tabular-nums'>
                          {g.jid}
                        </div>
                      </TableCell>
                      <TableCell>
                        <DotBadge info={estadoInfo[g.state]} raw={g.state} />
                      </TableCell>
                      <TableCell>
                        <DotBadge
                          info={membershipInfo[g.membership]}
                          raw={g.membership}
                        />
                      </TableCell>
                      <TableCell className='text-muted-foreground'>
                        {/* WIRE: grupos.list devolve só chipPreferidoId, não o
                            nome do chip (sem include). Quando o router expor o
                            chip (ou um chips.list p/ resolver id→nome), trocar
                            por <Badge> com o apelido do chip. */}
                        {g.preferredChipId ? 'Definido' : '—'}
                      </TableCell>
                      <TableCell className='text-end'>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon'
                              disabled={anyPending}
                            >
                              <MoreHorizontal className='size-4' />
                              <span className='sr-only'>Ações</span>
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end'>
                            <DropdownMenuItem
                              disabled={g.membership === 'curated'}
                              onClick={() =>
                                markCurated.mutate({ id: g.id })
                              }
                            >
                              <CheckCircle2 className='size-4' />
                              Marcar curado
                            </DropdownMenuItem>
                            {g.state === 'disabled' ? (
                              <DropdownMenuItem
                                onClick={() => enable.mutate({ id: g.id })}
                              >
                                <Power className='size-4' />
                                Habilitar
                              </DropdownMenuItem>
                            ) : (
                              <DropdownMenuItem
                                disabled={g.state === 'archived'}
                                onClick={() => disable.mutate({ id: g.id })}
                              >
                                <PowerOff className='size-4' />
                                Desabilitar
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              disabled={g.state === 'archived'}
                              onClick={() => archive.mutate({ id: g.id })}
                            >
                              <Archive className='size-4' />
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
    </>
  )
}
