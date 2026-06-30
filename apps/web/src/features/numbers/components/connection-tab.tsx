import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { QRCodeSVG } from 'qrcode.react'
import { AlertCircle, Loader2, QrCode, Unplug } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button, buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { ChipStatusAvatar } from './atoms'
import { useChipSession } from '../use-chip-session'

const num = (n: number) => n.toLocaleString('pt-BR')

type ChipRecord = {
  id: string
  label: string
  phone: string | null
  sessionState: string
  dailyLimit: number
  effectiveLimitToday: number
  jitterMinMs: number
  jitterMaxMs: number
}

type Health = { id: string; balance: number; effectiveLimit: number }

const isConnected = (s: string) => s === 'open'

// ── Left: the number nav (ghost buttons, à la settings SidebarNav) ───────────
function NavButton({
  chip,
  selected,
  onSelect,
}: {
  chip: ChipRecord
  selected: boolean
  onSelect: (id: string) => void
}) {
  return (
    <button
      type='button'
      onClick={() => onSelect(chip.id)}
      className={cn(
        buttonVariants({ variant: 'ghost' }),
        'h-auto justify-start gap-3 py-2',
        selected ? 'bg-muted hover:bg-accent' : 'hover:bg-accent'
      )}
    >
      <ChipStatusAvatar
        label={chip.label}
        status={isConnected(chip.sessionState) ? 'connected' : 'disconnected'}
        className='size-8'
      />
      <span className='flex min-w-0 flex-col items-start'>
        <span className='truncate text-sm font-medium'>{chip.label}</span>
        <span className='truncate text-xs font-normal text-muted-foreground'>
          {chip.phone ?? 'Não pareado'}
        </span>
      </span>
    </button>
  )
}

function ChipDetail({
  chip,
  health,
  onChanged,
}: {
  chip: ChipRecord
  health: Health | undefined
  onChanged: () => void
}) {
  const trpc = useTRPC()
  const connected = isConnected(chip.sessionState)

  // Controlled form (remounts per chip via key → re-seeds from props).
  const [label, setLabel] = useState(chip.label)
  const [dailyLimit, setDailyLimit] = useState(String(chip.dailyLimit))
  const [jitterMin, setJitterMin] = useState(String(chip.jitterMinMs / 1000))
  const [jitterMax, setJitterMax] = useState(String(chip.jitterMaxMs / 1000))

  // QR / live session for THIS chip (best-effort; refetches the list on pairing).
  const session = useChipSession(connected ? null : chip.id, onChanged)

  const update = useMutation(
    trpc.chips.update.mutationOptions({
      onSuccess: () => {
        toast.success('Número salvo')
        onChanged()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const connect = useMutation(
    trpc.chips.connect.mutationOptions({
      onSuccess: () => onChanged(),
      onError: (e) => toast.error(e.message),
    })
  )
  const logout = useMutation(
    trpc.chips.logout.mutationOptions({
      onSuccess: () => {
        toast.success('Número desconectado')
        onChanged()
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const effectiveLimit = health?.effectiveLimit ?? chip.effectiveLimitToday
  const sentToday = health ? Math.max(effectiveLimit - health.balance, 0) : 0
  const usedPct = Math.min(100, Math.round((sentToday / Math.max(effectiveLimit, 1)) * 100))

  const save = () =>
    update.mutate({
      id: chip.id,
      label,
      dailyLimit: Math.max(1, Number(dailyLimit) || chip.dailyLimit),
      jitter: {
        minMs: Math.round((Number(jitterMin) || 0) * 1000),
        maxMs: Math.round((Number(jitterMax) || 0) * 1000),
      },
    })

  return (
    <div className='flex flex-1 flex-col'>
      <div className='flex flex-none items-end justify-between gap-3'>
        <div className='min-w-0'>
          <h3 className='text-lg font-medium'>{chip.label}</h3>
          <p className='text-sm text-muted-foreground'>
            {chip.phone ?? 'Não pareado'}
          </p>
        </div>
        {connected ? (
          <Button
            variant='outline'
            size='sm'
            className='shrink-0 text-destructive hover:text-destructive'
            disabled={logout.isPending}
            onClick={() => logout.mutate({ id: chip.id })}
          >
            <Unplug />
            Desconectar
          </Button>
        ) : (
          <Button
            size='sm'
            className='shrink-0'
            disabled={connect.isPending}
            onClick={() => connect.mutate({ id: chip.id })}
          >
            <QrCode />
            Conectar
          </Button>
        )}
      </div>

      <Separator className='my-4 flex-none' />

      <div className='space-y-6 lg:max-w-xl'>
        {/* Pairing: show the QR while connecting (from the live session stream). */}
        {!connected && (session.status === 'qr' || connect.isPending) ? (
          <div className='flex flex-col items-center gap-3 rounded-md border bg-muted/30 p-6'>
            {session.qr ? (
              <>
                <div className='rounded-md bg-white p-3'>
                  <QRCodeSVG value={session.qr} size={184} />
                </div>
                <p className='text-sm text-muted-foreground'>
                  Abra o WhatsApp → Aparelhos conectados → Conectar aparelho
                </p>
                {session.pairingCode ? (
                  <p className='text-sm'>
                    ou use o código: <span className='font-mono font-medium'>{session.pairingCode}</span>
                  </p>
                ) : null}
              </>
            ) : (
              <div className='flex items-center gap-2 text-sm text-muted-foreground'>
                <Loader2 className='size-4 animate-spin' />
                Gerando QR…
              </div>
            )}
          </div>
        ) : null}

        <div className='space-y-2'>
          <div className='flex justify-between text-sm'>
            <span>Envios hoje</span>
            <span className='text-muted-foreground'>
              {num(sentToday)} / {num(effectiveLimit)}
            </span>
          </div>
          <Progress
            value={usedPct}
            aria-label='Envios hoje'
            aria-valuetext={`${num(sentToday)} de ${num(effectiveLimit)}`}
          />
        </div>

        <div className='grid gap-2'>
          <Label htmlFor='chip-name'>Nome</Label>
          <Input
            id='chip-name'
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>

        <div className='grid gap-2'>
          <Label htmlFor='chip-limit'>Limite diário</Label>
          <Input
            id='chip-limit'
            type='number'
            value={dailyLimit}
            onChange={(e) => setDailyLimit(e.target.value)}
          />
          <p className='text-xs text-muted-foreground'>
            Teto de envios por dia. O aquecimento sobe esse teto aos poucos.
          </p>
        </div>

        <div className='grid gap-2'>
          <Label>Intervalo entre envios</Label>
          <div className='flex items-center gap-2'>
            <Input
              type='number'
              value={jitterMin}
              onChange={(e) => setJitterMin(e.target.value)}
              className='w-24'
              aria-label='Intervalo mínimo (segundos)'
            />
            <span className='text-sm text-muted-foreground'>até</span>
            <Input
              type='number'
              value={jitterMax}
              onChange={(e) => setJitterMax(e.target.value)}
              className='w-24'
              aria-label='Intervalo máximo (segundos)'
            />
            <span className='text-sm text-muted-foreground'>segundos</span>
          </div>
          <p className='text-xs text-muted-foreground'>
            Piso de cadência por chip — o sorteio dentro da faixa evita padrão.
          </p>
        </div>

        <Button onClick={save} disabled={update.isPending}>
          {update.isPending ? <Loader2 className='animate-spin' /> : null}
          Salvar
        </Button>
      </div>
    </div>
  )
}

export function ConnectionTab() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const { data, isLoading, isError, error } = useQuery(
    trpc.chips.list.queryOptions()
  )
  const { data: healthData } = useQuery(trpc.chips.health.queryOptions())
  const chips = (data?.items ?? []) as ChipRecord[]
  const healthById = new Map<string, Health>(
    (healthData?.perChip ?? []).map((h) => [h.id, h])
  )

  useEffect(() => {
    // Auto-select the first chip — and re-select if the current selection vanishes
    // (archived elsewhere / list refetch), so the detail pane never goes blank.
    if (chips.length && !chips.some((c) => c.id === selectedId)) {
      setSelectedId(chips[0]!.id)
    }
  }, [chips, selectedId])
  const selected = chips.find((c) => c.id === selectedId) ?? null

  const refetch = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.chips.list.queryKey() })
    void queryClient.invalidateQueries({ queryKey: trpc.chips.health.queryKey() })
  }

  if (isError) {
    return (
      <div className='flex h-40 items-center justify-center text-sm text-destructive'>
        <AlertCircle className='mr-2 size-4' />
        {error?.message ?? 'Erro ao carregar os números.'}
      </div>
    )
  }

  return (
    <div className='flex flex-col space-y-2 md:space-y-2 lg:flex-row lg:space-y-0 lg:space-x-12'>
      <aside className='top-0 lg:sticky lg:w-1/5'>
        <nav className='flex max-h-[60vh] flex-col space-y-1 overflow-y-auto pe-1 lg:max-h-[calc(100vh-12rem)]'>
          {isLoading ? (
            Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className='h-12 w-full' />
            ))
          ) : chips.length ? (
            chips.map((chip) => (
              <NavButton
                key={chip.id}
                chip={chip}
                selected={chip.id === selectedId}
                onSelect={setSelectedId}
              />
            ))
          ) : (
            <p className='px-2 py-4 text-sm text-muted-foreground'>
              Nenhum número ainda. Clique em “Novo número”.
            </p>
          )}
        </nav>
      </aside>
      <div className='flex w-full p-1'>
        {selected ? (
          <ChipDetail
            key={selected.id}
            chip={selected}
            health={healthById.get(selected.id)}
            onChanged={refetch}
          />
        ) : null}
      </div>
    </div>
  )
}
