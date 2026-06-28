import { useEffect, useLayoutEffect, useRef } from 'react'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ArrowLeft,
  CheckCheck,
  Clock,
  Inbox,
  Loader2,
  MoreHorizontal,
  Power,
  PowerOff,
  Users2,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { GroupAvatar } from './group-avatar'

export type GroupRow = {
  id: string
  subject: string
  jid: string
  state: string
  membership: string
  membersCount: number | null
}

type Send = {
  linkStatusId: string
  rawLink: string
  campaignName: string
  chipLabel: string | null
  occurredAt: string
  delivered: boolean
  state: string | null
  estimatedAt: string | null
}

const num = (n: number) => n.toLocaleString('pt-BR')

const time = (d: Date) =>
  d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

// Relative day label for the section dividers — past AND future (queued items are
// sectioned by their ESTIMATED delivery day): Hoje / Ontem / Amanhã / a date.
function dayLabel(d: Date): string {
  const startOfDay = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate())
  const today = new Date()
  const diff = Math.round(
    (startOfDay(d).getTime() - startOfDay(today).getTime()) / 86_400_000
  )
  if (diff === 0) return 'Hoje'
  if (diff === -1) return 'Ontem'
  if (diff === 1) return 'Amanhã'
  return d.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: 'short',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  })
}

// The bot's sends to a group, rendered as a one-sided chat thread (outgoing
// bubbles, grouped by day). NOT the members' conversation — only what we sent.
export function GroupDetail({
  group,
  onClose,
}: {
  group: GroupRow
  onClose?: () => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  // pathKey() — NOT queryKey(). The groups.list is an INFINITE query; queryKey()
  // carries {type:'query'} and won't match the {type:'infinite'} cache entry, so
  // the list never refetched after enable/disable (needed a manual refresh).
  // pathKey() is the path-level filter that matches BOTH active + disabled lists.
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.groups.list.pathKey() })
    // The photo is cached forever (staleTime/gcTime Infinity, anti-ban). Its
    // availability flips with the group's state (a disabled group's photo is
    // null), so drop the cached entry — else a re-enabled group keeps showing the
    // stale null avatar (from the Desabilitados view) until a hard reload.
    void queryClient.invalidateQueries({
      queryKey: trpc.groups.photo.queryKey({ groupId: group.id }),
    })
  }

  const enable = useMutation(
    trpc.groups.enable.mutationOptions({
      onSuccess: () => {
        toast.success('Grupo habilitado')
        invalidate()
        // The group left the current (disabled) list → clear the selection so
        // the pane doesn't dead-end on "não encontrado".
        onClose?.()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const disable = useMutation(
    trpc.groups.disable.mutationOptions({
      onSuccess: () => {
        toast.success('Grupo desabilitado')
        invalidate()
        onClose?.()
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(
    trpc.groups.dispatches.infiniteQueryOptions(
      { groupId: group.id, limit: 30 },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  // Pages arrive newest-first → flatten + reverse to chronological (oldest top).
  const sends: Send[] = (data?.pages ?? [])
    .flatMap((p) => (p as unknown as { items: Send[] }).items)
    .slice()
    .reverse()

  // The participating chips repeat per page; the first page is enough.
  const chips: string[] =
    (data?.pages?.[0] as { chips?: string[] } | undefined)?.chips ?? []

  // "Felipe, business + 1 membro" — the group's chips + the OTHER (human) members.
  const otherMembers = Math.max(0, (group.membersCount ?? 0) - chips.length)
  const headerLine =
    chips.length > 0
      ? `${chips.join(', ')}${
          otherMembers > 0
            ? ` + ${otherMembers} ${otherMembers === 1 ? 'membro' : 'membros'}`
            : ''
        }`
      : group.membersCount != null
        ? `${num(group.membersCount)} membros`
        : '—'

  // Each send's EFFECTIVE instant: when it WAS sent (delivered) or is ESTIMATED to
  // be (queued). Drives both the day section AND the footer time.
  const effOf = (s: Send): Date =>
    !s.delivered && s.estimatedAt ? new Date(s.estimatedAt) : new Date(s.occurredAt)

  // Day sections (sorted by effective instant: delivered in the past, queued in the
  // future), each with a STICKY date divider — a queued item for tomorrow lands in
  // an "Amanhã" section, not under "Hoje".
  const dayGroups: { key: string; label: string; items: { s: Send; eff: Date }[] }[] =
    []
  for (const it of [...sends]
    .map((s) => ({ s, eff: effOf(s) }))
    .sort((a, b) => a.eff.getTime() - b.eff.getTime())) {
    const key = it.eff.toDateString()
    const last = dayGroups[dayGroups.length - 1]
    if (last && last.key === key) last.items.push(it)
    else dayGroups.push({ key, label: dayLabel(it.eff), items: [it] })
  }

  // Open the thread already pinned to the newest message (and re-pin on group
  // change / first load). useLayoutEffect + scrollTop = scrollHeight avoids a
  // top-flash and is reliable once the day sections + bubbles have laid out.
  const scrollRef = useRef<HTMLDivElement>(null)
  // While loading OLDER messages, remember the distance from the bottom: it's
  // invariant under a top prepend, so restoring it keeps the same message under the
  // cursor (no jump). null = no older-load in flight.
  const pinnedFromBottomRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (isLoading) return
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    pinnedFromBottomRef.current = null // a fresh (re)load cancels any pending older-anchor
  }, [group.id, isLoading])

  // Reverse infinite scroll: nearing the TOP auto-loads OLDER sends. A plain scroll
  // listener (not IntersectionObserver) — it fires on programmatic scroll too and is a
  // cheap passive scrollTop check.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => {
      if (el.scrollTop < 120 && hasNextPage && !isFetchingNextPage) {
        // Anchor to the bottom BEFORE the prepend so the viewport doesn't jump.
        pinnedFromBottomRef.current = el.scrollHeight - el.scrollTop
        void fetchNextPage()
      }
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  // After older messages prepend, restore the bottom-anchored position (before paint).
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || pinnedFromBottomRef.current == null) return
    el.scrollTop = el.scrollHeight - pinnedFromBottomRef.current
    pinnedFromBottomRef.current = null
  }, [sends.length])

  return (
    <div className='flex h-full flex-col'>
      {/* ── Header ── */}
      <div className='flex items-center gap-2 border-b px-4 py-3'>
        {onClose ? (
          <Button
            variant='ghost'
            size='icon'
            className='sm:hidden'
            onClick={onClose}
          >
            <ArrowLeft />
            <span className='sr-only'>Voltar</span>
          </Button>
        ) : null}
        <GroupAvatar
          groupId={group.id}
          name={group.subject || '—'}
          className='size-10'
        />
        <div className='min-w-0 flex-1'>
          <div className='truncate font-semibold'>{group.subject || '—'}</div>
          <div className='flex items-center gap-1.5 text-xs text-muted-foreground'>
            <Users2 className='size-3' />
            {headerLine}
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant='ghost' size='icon' className='size-8'>
              <MoreHorizontal />
              <span className='sr-only'>Ações do grupo</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            {group.state === 'disabled' ? (
              <DropdownMenuItem
                disabled={enable.isPending}
                onClick={() => enable.mutate({ id: group.id })}
              >
                <Power />
                Habilitar
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                disabled={disable.isPending}
                onClick={() => disable.mutate({ id: group.id })}
              >
                <PowerOff />
                Desabilitar
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* ── Thread: the bot's sends to this group ── */}
      <div
        ref={scrollRef}
        className='min-h-0 flex-1 space-y-2 overflow-y-auto px-4 pt-4 pb-6'
      >
        {hasNextPage ? (
          // "Loading older" indicator. Fixed height so toggling the spinner never
          // shifts the thread.
          <div className='flex h-6 items-center justify-center'>
            {isFetchingNextPage ? (
              <Loader2 className='size-4 animate-spin text-muted-foreground' />
            ) : null}
          </div>
        ) : null}

        {isLoading ? (
          <div className='space-y-2'>
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className='flex justify-end'>
                <Skeleton className='h-12 w-2/3 rounded-2xl' />
              </div>
            ))}
          </div>
        ) : isError ? (
          <div className='flex flex-col items-center gap-2 py-16 text-center'>
            <AlertCircle className='size-6 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os envios
            </p>
            <p className='max-w-xs text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : sends.length === 0 ? (
          <div className='flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground'>
            <Inbox className='size-8' />
            <p className='text-sm'>Nenhum envio neste grupo ainda</p>
          </div>
        ) : (
          dayGroups.map((g) => (
            <div key={g.key}>
              {/* STICKY date divider — the current day stays pinned at the top while
                  you scroll its messages; the next day's divider pushes it out. */}
              <div className='sticky top-1 z-10 flex justify-center py-1'>
                <span className='whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground shadow-sm'>
                  {g.label}
                </span>
              </div>
              <div className='space-y-2'>
                {g.items.map(({ s, eff }) => (
                  <div key={s.linkStatusId} className='flex justify-end'>
                    <div className='max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-primary-foreground shadow-sm'>
                      <a
                        href={s.rawLink}
                        target='_blank'
                        rel='noreferrer'
                        className='block break-all text-sm underline-offset-2 hover:underline'
                      >
                        {s.rawLink}
                      </a>
                      <div className='mt-1 flex items-center justify-end gap-1 text-[10px] text-primary-foreground/70'>
                        {s.delivered ? (
                          <>
                            <span className='min-w-0 truncate'>{s.chipLabel}</span>
                            <span className='whitespace-nowrap'>· {time(eff)}</span>
                            <CheckCheck className='size-3 shrink-0' />
                          </>
                        ) : (
                          <>
                            <span className='min-w-0 truncate'>
                              Na fila{s.estimatedAt ? ` · ${time(eff)}` : ''}
                            </span>
                            <Clock className='size-3 shrink-0' />
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
