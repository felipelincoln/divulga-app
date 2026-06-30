import { useEffect, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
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
import type { ChipEventType } from '../data/types'
import { EventBadge, EVENT_META } from './atoms'

const ALL = '__all__'

type EventRow = {
  id: string
  chipId: string
  chipLabel: string
  type: ChipEventType
  detail: string | null
  groupId: string | null
  groupName: string | null
  ts: string | Date
}

// Relative time ("há 2 min"), pt-BR, from a real timestamp.
function rel(ts: string | Date): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000))
  if (mins < 1) return 'agora'
  if (mins < 60) return `há ${mins} min`
  const h = Math.floor(mins / 60)
  if (h < 24) return `há ${h} h`
  return `há ${Math.floor(h / 24)} d`
}

function detailOf(e: EventRow): string {
  if (e.type === 'send' && e.groupName) return `Enviou para ${e.groupName}`
  if (e.groupName) return `${e.detail ?? ''} · ${e.groupName}`.trim()
  return e.detail ?? '—'
}

export function LogsTab() {
  const trpc = useTRPC()
  const [chipId, setChipId] = useState<string>(ALL)
  const [type, setType] = useState<string>(ALL)

  const { data: chipsData } = useQuery(trpc.chips.list.queryOptions())
  const chips = (chipsData?.items ?? []) as Array<{ id: string; label: string }>

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(
    trpc.chips.events.infiniteQueryOptions(
      {
        limit: 50,
        ...(chipId !== ALL && { chipId }),
        ...(type !== ALL && { type: type as ChipEventType }),
      },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  const rows = (data?.pages ?? []).flatMap(
    (p) => (p as { items: EventRow[] }).items
  )

  // Infinite scroll: load more as the sentinel nears the viewport.
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) void fetchNextPage()
      },
      { rootMargin: '200px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  return (
    <div className='flex flex-1 flex-col gap-4'>
      <div className='flex flex-wrap gap-2'>
        <Select value={chipId} onValueChange={setChipId}>
          <SelectTrigger className='w-56'>
            <SelectValue placeholder='Todos os números' />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Todos os números</SelectItem>
            {chips.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={type} onValueChange={setType}>
          <SelectTrigger className='w-48'>
            <SelectValue placeholder='Todos os eventos' />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Todos os eventos</SelectItem>
            {Object.entries(EVENT_META).map(([t, meta]) => (
              <SelectItem key={t} value={t}>
                {meta.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className='overflow-hidden rounded-md border'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className='w-28'>Quando</TableHead>
              <TableHead className='w-40'>Número</TableHead>
              <TableHead className='w-40'>Evento</TableHead>
              <TableHead>Detalhe</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 8 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={4}>
                    <Skeleton className='h-6 w-full' />
                  </TableCell>
                </TableRow>
              ))
            ) : isError ? (
              <TableRow>
                <TableCell colSpan={4} className='h-24 text-center text-destructive'>
                  <AlertCircle className='mr-2 inline size-4' />
                  {error?.message ?? 'Erro ao carregar os registros.'}
                </TableCell>
              </TableRow>
            ) : rows.length ? (
              rows.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className='whitespace-nowrap text-sm text-muted-foreground'>
                    {rel(e.ts)}
                  </TableCell>
                  <TableCell className='whitespace-nowrap text-sm font-medium'>
                    {e.chipLabel}
                  </TableCell>
                  <TableCell>
                    <EventBadge type={e.type} />
                  </TableCell>
                  <TableCell className='text-sm'>{detailOf(e)}</TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={4} className='h-24 text-center text-muted-foreground'>
                  Nenhum registro ainda.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {/* Infinite-scroll sentinel + spinner. */}
      <div ref={sentinelRef} className='flex justify-center py-2'>
        {isFetchingNextPage ? (
          <Loader2 className='size-4 animate-spin text-muted-foreground' />
        ) : null}
      </div>
    </div>
  )
}
