import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { type ChipRecord, type Health } from '../data/types'
import { ChipStatusAvatar } from './atoms'
import { ChipConfigModal } from './chip-config-modal'

const num = (n: number) => n.toLocaleString('pt-BR')
const isConnected = (s: string) => s === 'open'

// ── One number as a card: avatar+badge · name · phone · "Conectar/Configurar" +
//    the daily-send bar. ────────────────────────────────────────────────────────
function ChipCard({
  chip,
  health,
  onConfigure,
}: {
  chip: ChipRecord
  health: Health | undefined
  onConfigure: () => void
}) {
  const trpc = useTRPC()
  const connected = isConnected(chip.sessionState)
  // Real WhatsApp avatar (on-demand via the live socket; only meaningful when connected).
  const { data: photo } = useQuery({
    ...trpc.chips.photo.queryOptions({ id: chip.id }),
    enabled: connected,
    staleTime: 5 * 60 * 1000,
  })
  const effectiveLimit = health?.effectiveLimit ?? chip.effectiveLimitToday
  const sentToday = health ? Math.max(effectiveLimit - health.balance, 0) : 0
  const usedPct = Math.min(100, Math.round((sentToday / Math.max(effectiveLimit, 1)) * 100))

  return (
    <div className='flex flex-col gap-4 rounded-lg border p-4'>
      <div className='flex items-start justify-between gap-2'>
        <div className='flex min-w-0 items-center gap-3'>
          <ChipStatusAvatar
            label={chip.label}
            avatarUrl={photo?.url}
            status={connected ? 'connected' : 'disconnected'}
            className='size-10'
          />
          <div className='min-w-0'>
            <div className='truncate font-medium'>{chip.label}</div>
            <div className='truncate text-xs text-muted-foreground'>
              {chip.phone ?? 'Não pareado'}
            </div>
          </div>
        </div>
        <Button
          size='sm'
          variant={connected ? 'outline' : 'default'}
          className='shrink-0'
          onClick={onConfigure}
        >
          {connected ? 'Configurar' : 'Conectar'}
        </Button>
      </div>

      <div className='space-y-1.5'>
        <div className='flex justify-between text-sm'>
          <span className='text-muted-foreground'>Envios hoje</span>
          <span className='tabular-nums text-muted-foreground'>
            {num(sentToday)}/{num(effectiveLimit)}
          </span>
        </div>
        <Progress
          value={usedPct}
          aria-label='Envios hoje'
          aria-valuetext={`${num(sentToday)} de ${num(effectiveLimit)}`}
        />
      </div>
    </div>
  )
}

// ── Dashed "add" card (replaces the old header CTA). ──────────────────────────
function AddChipCard({ onAdd, pending }: { onAdd: () => void; pending: boolean }) {
  return (
    <button
      type='button'
      onClick={onAdd}
      disabled={pending}
      className={cn(
        'flex min-h-[140px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed text-muted-foreground transition-colors',
        'hover:border-foreground/30 hover:bg-accent/40 disabled:opacity-60'
      )}
    >
      {pending ? (
        <Loader2 className='size-6 animate-spin' />
      ) : (
        <Plus className='size-6' />
      )}
      <span className='text-sm font-medium'>Novo número</span>
    </button>
  )
}

export function ConnectionTab() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [configId, setConfigId] = useState<string | null>(null)

  const { data, isLoading, isError, error } = useQuery(
    trpc.chips.list.queryOptions()
  )
  const { data: healthData } = useQuery(trpc.chips.health.queryOptions())
  const chips = (data?.items ?? []) as ChipRecord[]
  const healthById = new Map<string, Health>(
    (healthData?.perChip ?? []).map((h) => [h.id, h])
  )

  const refetch = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.chips.list.queryKey() })
    void queryClient.invalidateQueries({ queryKey: trpc.chips.health.queryKey() })
  }

  const create = useMutation(
    trpc.chips.create.mutationOptions({
      onSuccess: () => {
        toast.success('Número criado — clique em Conectar para parear')
        refetch()
      },
      onError: (e) => toast.error(e.message),
    })
  )

  if (isError) {
    return (
      <div className='flex h-40 items-center justify-center text-sm text-destructive'>
        <AlertCircle className='mr-2 size-4' />
        {error?.message ?? 'Erro ao carregar os números.'}
      </div>
    )
  }

  const configChip = configId ? chips.find((c) => c.id === configId) ?? null : null

  return (
    <>
      <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
        {isLoading
          ? Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className='h-[140px] rounded-lg' />
            ))
          : chips.map((chip) => (
              <ChipCard
                key={chip.id}
                chip={chip}
                health={healthById.get(chip.id)}
                onConfigure={() => setConfigId(chip.id)}
              />
            ))}
        {!isLoading ? (
          <AddChipCard
            onAdd={() => create.mutate({ label: 'Novo número' })}
            pending={create.isPending}
          />
        ) : null}
      </div>

      <ChipConfigModal
        key={configId ?? 'closed'}
        chip={configChip}
        health={configId ? healthById.get(configId) : undefined}
        open={configId !== null}
        onOpenChange={(o) => {
          if (!o) setConfigId(null)
        }}
        onChanged={refetch}
      />
    </>
  )
}
