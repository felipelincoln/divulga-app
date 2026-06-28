import { useEffect, useRef, useState } from 'react'
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Loader2,
  PowerOff,
  RefreshCw,
  Search as SearchIcon,
  Users2,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { GroupAvatar } from './group-avatar'
import { GroupDetail, type GroupRow } from './group-detail'

const num = (n: number) => n.toLocaleString('pt-BR')

// Grupos — master/detail "inbox" (à la shadcn-admin Chats): a searchable, infinite
// list of groups on the left (with lazy avatars), and on the right the bot's SENDS
// to the selected group. Selection is URL-driven (`?group=<id>`).
export function Groups() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { group: selectedId, disabled: disabledView } = useSearch({
    from: '/_authenticated/groups/',
  })

  // Debounced SERVER-side search (spans all groups, not just the loaded pages).
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 300)
    return () => clearTimeout(t)
  }, [q])

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(
    trpc.groups.list.infiniteQueryOptions(
      // Small page size → the avatar fetch burst is bounded to one page (each row
      // fetches its photo on mount); more pages load (and fetch) only as you scroll.
      {
        search: disabledView ? undefined : search || undefined,
        limit: 25,
        // Active groups by default; the "Desabilitados" view shows disabled ones.
        state: disabledView ? 'disabled' : 'active',
      },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  const items = (data?.pages ?? []).flatMap(
    (p) => (p as { items: GroupRow[] }).items
  )
  const selected = items.find((g) => g.id === selectedId)

  const select = (id: string) =>
    navigate({ to: '/groups', search: (prev) => ({ ...prev, group: id }) })
  const clear = () =>
    navigate({ to: '/groups', search: (prev) => ({ ...prev, group: undefined }) })
  // "Desabilitados" view (à la WhatsApp's Archived): swaps the left list to the
  // disabled groups. Selecting/closing keeps it; the back arrow returns to active.
  const openDisabled = () =>
    navigate({ to: '/groups', search: { disabled: true } })
  const backToActive = () => navigate({ to: '/groups', search: {} })

  // Infinite scroll: load more as the sentinel nears the viewport.
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) {
          void fetchNextPage()
        }
      },
      { rootMargin: '200px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  const resync = useMutation(
    trpc.groups.resync.mutationOptions({
      onSuccess: (r) => {
        // pathKey() (not queryKey()) — groups.list is an INFINITE query; the
        // {type:'query'} key wouldn't match the {type:'infinite'} cache entry.
        void queryClient.invalidateQueries({
          queryKey: trpc.groups.list.pathKey(),
        })
        if (r.chips === 0) {
          toast.warning('Nenhum chip conectado para sincronizar')
          return
        }
        toast.success('Grupos sincronizados')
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
            {disabledView ? (
              <div className='mb-1 flex items-center gap-2'>
                <Button
                  variant='ghost'
                  size='icon'
                  className='size-8'
                  onClick={backToActive}
                >
                  <ArrowLeft />
                  <span className='sr-only'>Voltar</span>
                </Button>
                <h1 className='text-lg font-semibold tracking-tight'>
                  Desabilitados
                </h1>
              </div>
            ) : (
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
                  Sincronizar
                </Button>
              </div>
            )}

            {disabledView ? (
              <p className='mb-6 ps-1 pe-3 text-xs text-muted-foreground'>
                Nenhum chip tem permissão de leitura ou escrita em grupos
                desabilitados.
              </p>
            ) : (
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
            )}

            <div className='-mx-1 flex-1 overflow-y-auto px-1'>
              {!disabledView ? (
                <>
                  <button
                    type='button'
                    onClick={openDisabled}
                    className='flex w-full items-center gap-3 rounded-md px-3 py-2 text-start transition-colors hover:bg-accent'
                  >
                    <span className='flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground'>
                      <PowerOff className='size-4' />
                    </span>
                    <span className='flex-1 text-sm font-medium'>
                      Desabilitados
                    </span>
                    <ChevronRight className='size-4 shrink-0 text-muted-foreground' />
                  </button>
                  <Separator className='my-1' />
                </>
              ) : null}
              {isLoading ? (
                <div className='space-y-1'>
                  {Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className='flex items-center gap-3 px-3 py-2'>
                      <Skeleton className='size-9 rounded-full' />
                      <div className='flex-1'>
                        <Skeleton className='mb-1.5 h-4 w-40' />
                        <Skeleton className='h-3 w-24' />
                      </div>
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
              ) : (
                <>
                  <ul>
                    {items.map((g) => (
                      <li key={g.id}>
                        <button
                          type='button'
                          onClick={() => select(g.id)}
                          aria-current={selectedId === g.id ? 'true' : undefined}
                          className={cn(
                            'flex w-full items-center gap-3 rounded-md px-3 py-2 text-start transition-colors hover:bg-accent',
                            selectedId === g.id && 'bg-accent'
                          )}
                        >
                          <GroupAvatar groupId={g.id} name={g.subject || '—'} />
                          <div className='min-w-0 flex-1'>
                            <div className='truncate text-sm font-medium'>
                              {g.subject || '—'}
                            </div>
                            <div className='truncate text-xs text-muted-foreground'>
                              {g.membersCount != null
                                ? `${num(g.membersCount)} membros`
                                : g.jid}
                            </div>
                          </div>
                        </button>
                        <Separator className='my-1' />
                      </li>
                    ))}
                  </ul>

                  {/* Infinite-scroll sentinel. Empty search stays blank (satnaing). */}
                  <div ref={sentinelRef} />
                  {isFetchingNextPage ? (
                    <div className='flex justify-center py-3'>
                      <Loader2 className='size-4 animate-spin text-muted-foreground' />
                    </div>
                  ) : null}
                  {!search && items.length === 0 ? (
                    <p className='px-3 py-8 text-center text-xs text-muted-foreground'>
                      {disabledView
                        ? 'Nenhum grupo desabilitado.'
                        : 'Nenhum grupo. Conecte um chip e toque em Sincronizar.'}
                    </p>
                  ) : null}
                </>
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
