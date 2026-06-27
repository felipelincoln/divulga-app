import { useEffect, useRef } from 'react'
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
}

const num = (n: number) => n.toLocaleString('pt-BR')

const time = (d: Date) =>
  d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

function dayLabel(d: Date): string {
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()
  if (sameDay(d, today)) return 'Hoje'
  if (sameDay(d, yesterday)) return 'Ontem'
  return d.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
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
      { groupId: group.id },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  // Pages arrive newest-first → flatten + reverse to chronological (oldest top).
  const sends: Send[] = (data?.pages ?? [])
    .flatMap((p) => (p as { items: Send[] }).items)
    .slice()
    .reverse()

  // Jump to the newest send when the group changes / first load.
  const bottomRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [group.id, isLoading])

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
            {group.membersCount != null
              ? `${num(group.membersCount)} membros`
              : '—'}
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
      <div className='min-h-0 flex-1 space-y-2 overflow-y-auto p-4'>
        {hasNextPage ? (
          <div className='flex justify-center'>
            <Button
              variant='ghost'
              size='sm'
              disabled={isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage ? <Loader2 className='animate-spin' /> : null}
              Carregar mais antigas
            </Button>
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
          sends.map((s, i) => {
            const at = new Date(s.occurredAt)
            const prev = i > 0 ? new Date(sends[i - 1]!.occurredAt) : null
            const showDay = !prev || prev.toDateString() !== at.toDateString()
            return (
              <div key={`${s.linkStatusId}-${i}`} className='space-y-2'>
                {showDay ? (
                  <div className='flex justify-center py-1'>
                    <span className='whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground'>
                      {dayLabel(at)}
                    </span>
                  </div>
                ) : null}
                <div className='flex justify-end'>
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
                      <span className='min-w-0 truncate'>
                        {s.campaignName}
                        {s.chipLabel ? ` · ${s.chipLabel}` : ''}
                      </span>
                      <span className='whitespace-nowrap'>· {time(at)}</span>
                      {s.delivered ? (
                        <CheckCheck className='size-3 shrink-0' />
                      ) : (
                        <Clock className='size-3 shrink-0' />
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )
          })
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  )
}
