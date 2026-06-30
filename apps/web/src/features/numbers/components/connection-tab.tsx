import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'framer-motion'
import {
  AlertCircle,
  Loader2,
  MoreHorizontal,
  Plus,
  QrCode,
  Settings2,
  Trash2,
  Unplug,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { type ChipRecord, type Health } from '../data/types'
import { ChipStatusAvatar } from './atoms'
import { ChipConfigModal } from './chip-config-modal'

const num = (n: number) => n.toLocaleString('pt-BR')
const isConnected = (s: string) => s === 'open'

// Brazilian phone formatting: 5515988390907 → +55 (15) 98839-0907.
function formatPhone(raw: string | null): string {
  if (!raw) return 'Não pareado'
  const d = raw.replace(/\D/g, '')
  if (d.startsWith('55') && (d.length === 13 || d.length === 12)) {
    const ddd = d.slice(2, 4)
    const rest = d.slice(4)
    const mid = rest.length === 9 ? rest.slice(0, 5) : rest.slice(0, 4)
    const end = rest.length === 9 ? rest.slice(5) : rest.slice(4)
    return `+55 (${ddd}) ${mid}-${end}`
  }
  return raw
}

// ── One number as a card: avatar+badge · name · phone · "…" actions menu +
//    the daily-send bar. ────────────────────────────────────────────────────────
function ChipCard({
  chip,
  health,
  onConfigure,
  onChanged,
}: {
  chip: ChipRecord
  health: Health | undefined
  onConfigure: () => void
  onChanged: () => void
}) {
  const trpc = useTRPC()
  const connected = isConnected(chip.sessionState)
  const paired = chip.phone !== null // a brand-new number has never paired
  const [confirmDelete, setConfirmDelete] = useState(false)

  // Real WhatsApp avatar (on-demand via the live socket; only meaningful when connected).
  const { data: photo } = useQuery({
    ...trpc.chips.photo.queryOptions({ id: chip.id }),
    enabled: connected,
    staleTime: 5 * 60 * 1000,
  })

  const logout = useMutation(
    trpc.chips.logout.mutationOptions({
      onSuccess: () => {
        toast.success('Número desconectado')
        onChanged()
      },
      onError: (e) => toast.error(e.message),
    })
  )
  const del = useMutation(
    trpc.chips.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Número excluído')
        onChanged()
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const effectiveLimit = health?.effectiveLimit ?? chip.effectiveLimitToday
  const sentToday = health ? Math.max(effectiveLimit - health.balance, 0) : 0
  const usedPct = Math.min(100, Math.round((sentToday / Math.max(effectiveLimit, 1)) * 100))

  return (
    <div className='flex h-full min-h-[8rem] flex-col gap-4 rounded-lg border p-4'>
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
              {formatPhone(chip.phone)}
            </div>
          </div>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant='ghost'
              size='icon'
              className='size-8 shrink-0 text-muted-foreground'
            >
              <MoreHorizontal className='size-4' />
              <span className='sr-only'>Ações</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end' className='w-44'>
            {paired ? (
              <>
                <DropdownMenuItem onClick={onConfigure}>
                  <Settings2 className='size-3.5 text-muted-foreground' />
                  Configurar
                </DropdownMenuItem>
                {connected ? (
                  <DropdownMenuItem
                    disabled={logout.isPending}
                    onClick={() => logout.mutate({ id: chip.id })}
                  >
                    <Unplug className='size-3.5 text-muted-foreground' />
                    Desconectar
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onClick={onConfigure}>
                    <QrCode className='size-3.5 text-muted-foreground' />
                    Conectar
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant='destructive'
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className='size-3.5' />
                  Excluir
                </DropdownMenuItem>
              </>
            ) : (
              <>
                <DropdownMenuItem onClick={onConfigure}>
                  <QrCode className='size-3.5 text-muted-foreground' />
                  Conectar
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant='destructive'
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className='size-3.5' />
                  Excluir
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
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

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir “{chip.label}”?</AlertDialogTitle>
            <AlertDialogDescription>
              O número e seus registros (envios, cobertura, histórico) são removidos
              permanentemente. Esta ação não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => del.mutate({ id: chip.id })}
              className='bg-destructive text-white hover:bg-destructive/90'
            >
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
        'flex h-full min-h-[8rem] w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed text-muted-foreground transition-colors',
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
        {isLoading ? (
          Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className='h-[140px] rounded-lg' />
          ))
        ) : (
          <AnimatePresence mode='popLayout' initial={false}>
            {chips.map((chip) => (
              <motion.div
                key={chip.id}
                layout
                initial={{ opacity: 0, scale: 0.92 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.92 }}
                transition={{ duration: 0.2, ease: 'easeOut' }}
              >
                <ChipCard
                  chip={chip}
                  health={healthById.get(chip.id)}
                  onConfigure={() => setConfigId(chip.id)}
                  onChanged={refetch}
                />
              </motion.div>
            ))}
            <motion.div key='__add__' layout transition={{ duration: 0.2 }}>
              <AddChipCard
                onAdd={() => create.mutate({ label: 'Novo número' })}
                pending={create.isPending}
              />
            </motion.div>
          </AnimatePresence>
        )}
      </div>

      <ChipConfigModal
        key={configId ?? 'closed'}
        chip={configChip}
        open={configId !== null}
        onOpenChange={(o) => {
          if (!o) setConfigId(null)
        }}
        onChanged={refetch}
      />
    </>
  )
}
