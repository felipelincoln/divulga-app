import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import {
  AlertCircle,
  Loader2,
  RefreshCw,
  Search as SearchIcon,
  Users2,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { GroupDetail, type GroupRow } from './group-detail'

const num = (n: number) => n.toLocaleString('pt-BR')

// Grupos — master/detail "inbox" (à la shadcn-admin Chats): a searchable list of
// groups on the left, and on the right the bot's SENDS to the selected group
// rendered as a one-sided chat thread. Selection is URL-driven (`?group=<id>`).
export function Groups() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { group: selectedId } = useSearch({ from: '/_authenticated/groups/' })

  const { data, isLoading, isError, error } = useQuery(
    trpc.groups.list.queryOptions({})
  )
  const items = data?.items ?? []

  const [q, setQ] = useState('')
  const term = q.trim().toLowerCase()
  const filtered = term
    ? items.filter((g) => (g.subject ?? '').toLowerCase().includes(term))
    : items

  const selected = items.find((g) => g.id === selectedId) as
    | GroupRow
    | undefined

  const select = (id: string) =>
    navigate({ to: '/groups', search: { group: id } })
  const clear = () => navigate({ to: '/groups', search: {} })

  // "Atualizar": re-fetch groups+members from the connected chips (discovery).
  const resync = useMutation(
    trpc.groups.resync.mutationOptions({
      onSuccess: (r) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.groups.list.queryKey(),
        })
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

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main fixed>
        <section className='flex min-h-0 flex-1 gap-4 overflow-hidden'>
          {/* ── LEFT: group list ── */}
          <div
            className={cn(
              'flex min-h-0 w-full flex-col sm:w-72 lg:w-80',
              selectedId && 'hidden sm:flex'
            )}
          >
            <div className='mb-3 flex items-center justify-between gap-2'>
              <h1 className='text-2xl font-bold tracking-tight'>Grupos</h1>
              <Button
                variant='outline'
                size='sm'
                onClick={() => resync.mutate()}
                disabled={resync.isPending}
              >
                <RefreshCw
                  aria-hidden='true'
                  className={cn(resync.isPending && 'animate-spin')}
                />
                Atualizar
              </Button>
            </div>

            <div className='relative mb-3'>
              <label htmlFor='group-search' className='sr-only'>
                Buscar grupo
              </label>
              <SearchIcon className='pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground' />
              <Input
                id='group-search'
                placeholder='Buscar grupo…'
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className='ps-8'
              />
            </div>

            <div className='-mx-1 flex-1 overflow-y-auto px-1'>
              {isLoading ? (
                <div className='space-y-1'>
                  {Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className='rounded-md px-3 py-2'>
                      <Skeleton className='mb-1.5 h-4 w-44' />
                      <Skeleton className='h-3 w-24' />
                    </div>
                  ))}
                </div>
              ) : isError ? (
                <div className='flex flex-col items-center gap-2 rounded-md border border-dashed py-12 text-center'>
                  <AlertCircle className='size-6 text-destructive' />
                  <p className='text-sm font-medium'>Não foi possível carregar</p>
                  <p className='max-w-[14rem] text-xs text-muted-foreground'>
                    {error instanceof Error ? error.message : 'Tente novamente.'}
                  </p>
                </div>
              ) : filtered.length === 0 ? (
                <div className='flex flex-col items-center gap-2 rounded-md border border-dashed py-12 text-center'>
                  <Users2 className='size-6 text-muted-foreground' />
                  <p className='text-sm font-medium'>
                    {term ? 'Nenhum grupo encontrado' : 'Nenhum grupo ainda'}
                  </p>
                  {!term ? (
                    <p className='max-w-[14rem] text-xs text-muted-foreground'>
                      Conecte um chip e toque em Atualizar para descobrir os
                      grupos.
                    </p>
                  ) : null}
                </div>
              ) : (
                <ul className='space-y-1'>
                  {filtered.map((g) => (
                    <li key={g.id}>
                      <button
                        type='button'
                        onClick={() => select(g.id)}
                        aria-current={selectedId === g.id ? 'true' : undefined}
                        className={cn(
                          'w-full rounded-md px-3 py-2 text-start transition-colors hover:bg-accent',
                          selectedId === g.id && 'bg-accent'
                        )}
                      >
                        <div className='truncate text-sm font-medium'>
                          {g.subject || '—'}
                        </div>
                        <div className='truncate text-xs text-muted-foreground'>
                          {g.membersCount != null
                            ? `${num(g.membersCount)} membros`
                            : g.jid}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* ── RIGHT: the selected group's send thread ── */}
          <div
            className={cn(
              'flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border',
              !selectedId && 'hidden sm:flex'
            )}
          >
            {selected ? (
              <GroupDetail group={selected} onClose={clear} />
            ) : selectedId ? (
              <div className='flex h-full flex-col items-center justify-center gap-3 text-center text-muted-foreground'>
                {isLoading ? (
                  <Loader2 className='size-6 animate-spin' />
                ) : (
                  <>
                    <p className='text-sm'>Grupo não encontrado</p>
                    <Button variant='outline' size='sm' onClick={clear}>
                      Voltar
                    </Button>
                  </>
                )}
              </div>
            ) : (
              <div className='flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground'>
                <Users2 className='size-8' />
                <p className='text-sm'>Selecione um grupo</p>
              </div>
            )}
          </div>
        </section>
      </Main>
    </>
  )
}
