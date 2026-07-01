import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, ListChecks, Package } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Skeleton } from '@/components/ui/skeleton'

type QueueItem = {
  id: string
  productName: string | null
  thumbUrl: string | null
  status: string // 'sending' | 'queued'
  eta: string | null
}
type QueueColumn = {
  campaignId: string
  campaignName: string
  items: QueueItem[]
}

// Projected dispatch estimate ("em ~2 min" / "hoje 14:32" / "amanhã 09:00" / "12/07 14:32").
function formatEta(iso: string): string {
  const d = new Date(iso)
  const mins = Math.round((d.getTime() - Date.now()) / 60000)
  if (mins <= 0) return 'em instantes'
  if (mins < 60) return `em ~${mins} min`
  const now = new Date()
  const hhmm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay(d, now)) return `hoje ${hhmm}`
  if (sameDay(d, tomorrow)) return `amanhã ${hhmm}`
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hhmm}`
}

function QueueCard({ item }: { item: QueueItem }) {
  const sending = item.status === 'sending'
  return (
    <div className='flex items-center gap-2.5 rounded-md border bg-card p-2'>
      <Avatar className='size-9 shrink-0 rounded-md'>
        {item.thumbUrl ? (
          <AvatarImage
            src={item.thumbUrl}
            alt={item.productName ?? ''}
            className='rounded-md object-cover'
          />
        ) : null}
        <AvatarFallback className='rounded-md bg-muted'>
          <Package className='size-4 text-muted-foreground' />
        </AvatarFallback>
      </Avatar>
      <div className='min-w-0 flex-1'>
        <div
          className={cn(
            'truncate text-sm font-medium',
            !item.productName && 'italic text-muted-foreground'
          )}
        >
          {item.productName ?? 'Processando link…'}
        </div>
        {sending ? (
          <span className='inline-flex items-center gap-1.5 text-xs font-medium text-amber-500'>
            <span className='size-1.5 animate-pulse rounded-full bg-amber-500' />
            Enviando…
          </span>
        ) : (
          <span className='text-xs text-muted-foreground'>
            Na fila{item.eta ? ` · ${formatEta(item.eta)}` : ''}
          </span>
        )}
      </div>
    </div>
  )
}

function QueueColumnView({ column }: { column: QueueColumn }) {
  return (
    <div className='flex w-72 shrink-0 flex-col gap-2'>
      <div className='flex items-center justify-between gap-2 px-1'>
        <span className='truncate text-sm font-medium'>{column.campaignName}</span>
        <span className='shrink-0 text-xs tabular-nums text-muted-foreground'>
          {column.items.length}
        </span>
      </div>
      <div className='space-y-2'>
        {column.items.map((item) => (
          <QueueCard key={item.id} item={item} />
        ))}
      </div>
    </div>
  )
}

export function QueueTab() {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery({
    ...trpc.campaigns.queue.queryOptions(),
    // Live view: the queue drains as rounds dispatch.
    refetchInterval: 8000,
  })

  const columns = useMemo(
    () => (data?.columns ?? []) as QueueColumn[],
    [data]
  )

  if (isError) {
    return (
      <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
        <AlertCircle className='size-8 text-destructive' />
        <p className='text-sm font-medium'>Não foi possível carregar a fila</p>
        <p className='max-w-sm text-xs text-muted-foreground'>
          {error instanceof Error ? error.message : 'Tente novamente.'}
        </p>
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className='flex gap-4'>
        {Array.from({ length: 2 }).map((_, i) => (
          <div key={i} className='flex w-72 shrink-0 flex-col gap-2'>
            <Skeleton className='h-5 w-40' />
            {Array.from({ length: 4 }).map((_, j) => (
              <Skeleton key={j} className='h-[52px] w-full rounded-md' />
            ))}
          </div>
        ))}
      </div>
    )
  }

  if (columns.length === 0) {
    return (
      <div className='flex flex-1 flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
        <ListChecks className='size-8 text-muted-foreground' />
        <p className='text-sm font-medium'>A fila está vazia</p>
        <p className='max-w-sm text-xs text-muted-foreground'>
          Os produtos captados aparecem aqui enquanto aguardam o disparo, na ordem
          em que serão enviados.
        </p>
      </div>
    )
  }

  return (
    <div className={cn('flex flex-1 gap-4 overflow-x-auto pb-2')}>
      {columns.map((column) => (
        <QueueColumnView key={column.campaignId} column={column} />
      ))}
    </div>
  )
}
