import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Bell, CheckCheck } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

// Severidade real do backend (NotificacaoSeveridade): info | aviso | erro.
// dot = cor do indicador; label = rótulo PT-BR; variant = estilo do Badge.
const severidadeInfo: Record<
  string,
  { label: string; dot: string; variant: 'secondary' | 'destructive' }
> = {
  info: { label: 'Info', dot: 'bg-sky-500', variant: 'secondary' },
  aviso: { label: 'Aviso', dot: 'bg-amber-500', variant: 'secondary' },
  erro: { label: 'Erro', dot: 'bg-red-500', variant: 'destructive' },
}

function SeveridadeBadge({ severidade }: { severidade: string }) {
  const info = severidadeInfo[severidade] ?? {
    label: severidade,
    dot: 'bg-muted-foreground',
    variant: 'secondary' as const,
  }
  return (
    <Badge variant={info.variant}>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// "quando" relativo curto em PT-BR a partir de criadoEm (ISO/Date do backend).
function quando(criadoEm: string | Date): string {
  const d = criadoEm instanceof Date ? criadoEm : new Date(criadoEm)
  const diffMs = Date.now() - d.getTime()
  const min = Math.floor(diffMs / 60000)
  if (min < 1) return 'agora'
  if (min < 60) return `há ${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return `há ${h} h`
  const dias = Math.floor(h / 24)
  if (dias < 7) return `há ${dias} d`
  return d.toLocaleDateString('pt-BR')
}

export function Notificacoes() {
  // ── PADRÃO tRPC + TanStack Query (v5) ──────────────────────────────────────
  // Lista paginada por cursor (criadoEm desc), filtrável por `lida`. Aqui trazemos
  // TODAS (sem filtro) e marcamos as não-lidas com destaque. Ações: read (uma) e
  // readAll (todas) → invalidam list + unreadCount p/ refletir no sino do header.
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.notificacoes.list.queryOptions({})
  )
  const items = data?.items ?? []

  const invalidar = () => {
    // Invalida a lista e o contador do sino (header) após mutações.
    queryClient.invalidateQueries({
      queryKey: trpc.notificacoes.list.queryKey(),
    })
    queryClient.invalidateQueries({
      queryKey: trpc.notificacoes.unreadCount.queryKey(),
    })
  }

  const readM = useMutation(
    trpc.notificacoes.read.mutationOptions({ onSuccess: invalidar })
  )
  const readAllM = useMutation(
    trpc.notificacoes.readAll.mutationOptions({ onSuccess: invalidar })
  )

  const algumaNaoLida = items.some((n) => !n.lida)

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Notificações</h1>
          <Button
            variant='outline'
            disabled={!algumaNaoLida || readAllM.isPending}
            onClick={() => readAllM.mutate()}
          >
            <CheckCheck />
            Marcar todas como lidas
          </Button>
        </div>

        {isError ? (
          // ── ERRO ────────────────────────────────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar as notificações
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
                  <TableHead>Severidade</TableHead>
                  <TableHead>Notificação</TableHead>
                  <TableHead>Quando</TableHead>
                  <TableHead className='text-end'>Ação</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  // ── LOADING (skeleton rows) ────────────────────────────────
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-5 w-16 rounded-full' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-4 w-64' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-4 w-16' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-20' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  // ── EMPTY ──────────────────────────────────────────────────
                  <TableRow>
                    <TableCell colSpan={4} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <Bell className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            Nenhuma notificação
                          </p>
                          <p className='text-xs text-muted-foreground'>
                            Você está em dia — avisos do sistema aparecem aqui.
                          </p>
                        </div>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  // ── DADOS REAIS ────────────────────────────────────────────
                  items.map((n) => (
                    <TableRow
                      key={n.id}
                      className={cn(!n.lida && 'bg-muted/40')}
                    >
                      <TableCell>
                        <SeveridadeBadge severidade={n.severidade} />
                      </TableCell>
                      <TableCell>
                        <div className='flex items-center gap-2'>
                          {!n.lida && (
                            <span className='size-2 shrink-0 rounded-full bg-primary' />
                          )}
                          <div>
                            <div
                              className={cn(
                                'text-sm',
                                !n.lida ? 'font-semibold' : 'font-medium'
                              )}
                            >
                              {n.titulo}
                              {n.contador > 1 && (
                                <span className='ms-2 text-xs text-muted-foreground'>
                                  ×{n.contador}
                                </span>
                              )}
                            </div>
                            {n.corpo && (
                              <div className='text-xs text-muted-foreground'>
                                {n.corpo}
                              </div>
                            )}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className='whitespace-nowrap text-xs text-muted-foreground'>
                        {quando(n.criadoEm)}
                      </TableCell>
                      <TableCell className='text-end'>
                        {n.lida ? (
                          <span className='text-xs text-muted-foreground'>
                            Lida
                          </span>
                        ) : (
                          <Button
                            variant='ghost'
                            size='sm'
                            disabled={readM.isPending}
                            onClick={() => readM.mutate({ id: n.id })}
                          >
                            Marcar lida
                          </Button>
                        )}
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
