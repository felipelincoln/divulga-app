import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { AlertCircle, GripVertical, ListChecks, Package } from 'lucide-react'
import { toast } from 'sonner'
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
  reorderable: boolean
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

function CardBody({ item, handle }: { item: QueueItem; handle?: React.ReactNode }) {
  const sending = item.status === 'sending'
  return (
    <div className='flex items-center gap-2 rounded-md border bg-card p-2'>
      {handle}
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

function SortableCard({ item }: { item: QueueItem }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: item.id })
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(isDragging && 'relative z-10 opacity-80')}
    >
      <CardBody
        item={item}
        handle={
          <button
            type='button'
            className='shrink-0 cursor-grab touch-none text-muted-foreground/60 hover:text-muted-foreground active:cursor-grabbing'
            aria-label='Arrastar para reordenar'
            {...attributes}
            {...listeners}
          >
            <GripVertical className='size-4' />
          </button>
        }
      />
    </div>
  )
}

function QueueColumnView({
  column,
  onReorder,
}: {
  column: QueueColumn
  onReorder: (campaignId: string, movedId: string, beforeId: string | null) => void
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  const head = column.items.find((i) => i.status === 'sending') ?? null
  const sortable = column.items.filter((i) => i.reorderable)
  const trailing = column.items.filter((i) => !i.reorderable && i.status !== 'sending')
  const sortableIds = sortable.map((i) => i.id)

  function onDragEnd(e: DragEndEvent) {
    const { active, over } = e
    if (!over || active.id === over.id) return
    const oldIndex = sortableIds.indexOf(String(active.id))
    const newIndex = sortableIds.indexOf(String(over.id))
    if (oldIndex < 0 || newIndex < 0) return
    const next = arrayMove(sortable, oldIndex, newIndex)
    // beforeId = the item now AFTER the moved one (null → moved to the end).
    const pos = next.findIndex((i) => i.id === active.id)
    const beforeId = pos + 1 < next.length ? next[pos + 1]!.id : null
    onReorder(column.campaignId, String(active.id), beforeId)
  }

  return (
    <div className='flex w-72 shrink-0 flex-col gap-2'>
      <div className='flex items-center justify-between gap-2 px-1'>
        <span className='truncate text-sm font-medium'>{column.campaignName}</span>
        <span className='shrink-0 text-xs tabular-nums text-muted-foreground'>
          {column.items.length}
        </span>
      </div>

      {head ? (
        <div className='px-0'>
          <CardBody item={head} />
        </div>
      ) : null}

      {sortable.length > 0 ? (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={onDragEnd}
        >
          <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
            <div className='space-y-2'>
              {sortable.map((item) => (
                <SortableCard key={item.id} item={item} />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      ) : null}

      {trailing.length > 0 ? (
        <div className='space-y-2'>
          {trailing.map((item) => (
            <CardBody key={item.id} item={item} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function QueueTab() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const queueKey = trpc.campaigns.queue.queryKey()

  const { data, isLoading, isError, error } = useQuery({
    ...trpc.campaigns.queue.queryOptions(),
    refetchInterval: 8000,
  })

  const reorder = useMutation(
    trpc.campaigns.reorderQueue.mutationOptions({
      onError: () => {
        toast.error('Não foi possível reordenar a fila')
        void queryClient.invalidateQueries({ queryKey: queueKey })
      },
      onSettled: () => {
        void queryClient.invalidateQueries({ queryKey: queueKey })
      },
    })
  )

  // Optimistic: reorder the cached column immediately, then persist.
  function handleReorder(campaignId: string, movedId: string, beforeId: string | null) {
    queryClient.setQueryData(queueKey, (old: typeof data) => {
      if (!old) return old
      return {
        ...old,
        columns: old.columns.map((col) => {
          if (col.campaignId !== campaignId) return col
          const items = [...col.items]
          const from = items.findIndex((i) => i.id === movedId)
          if (from < 0) return col
          const [moved] = items.splice(from, 1)
          const to =
            beforeId === null
              ? items.length
              : (() => {
                  const bi = items.findIndex((i) => i.id === beforeId)
                  return bi < 0 ? items.length : bi
                })()
          items.splice(to, 0, moved!)
          return { ...col, items }
        }),
      }
    })
    reorder.mutate({ campaignId, movedId, beforeId })
  }

  const columns = useMemo(() => (data?.columns ?? []) as QueueColumn[], [data])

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
          em que serão enviados. Arraste para reordenar.
        </p>
      </div>
    )
  }

  return (
    <div className='flex flex-1 gap-4 overflow-x-auto pb-2'>
      {columns.map((column) => (
        <QueueColumnView
          key={column.campaignId}
          column={column}
          onReorder={handleReorder}
        />
      ))}
    </div>
  )
}
