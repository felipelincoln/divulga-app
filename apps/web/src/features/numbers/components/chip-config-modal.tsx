import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { QRCodeSVG } from 'qrcode.react'
import { Loader2, QrCode, Trash2, Unplug } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { type ChipRecord, type Health } from '../data/types'
import { useChipSession } from '../use-chip-session'

const num = (n: number) => n.toLocaleString('pt-BR')
const isConnected = (s: string) => s === 'open'

/**
 * Configure a number: pairing (QR) when disconnected, settings (label, daily limit,
 * cadence), disconnect, and HARD delete. Controlled + remounted per chip (key) so it
 * re-seeds from props.
 */
export function ChipConfigModal({
  chip,
  health,
  open,
  onOpenChange,
  onChanged,
}: {
  chip: ChipRecord | null
  health: Health | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  onChanged: () => void
}) {
  const trpc = useTRPC()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const connected = chip ? isConnected(chip.sessionState) : false

  const [label, setLabel] = useState(chip?.label ?? '')
  const [dailyLimit, setDailyLimit] = useState(String(chip?.dailyLimit ?? 200))
  const [jitterMin, setJitterMin] = useState(String((chip?.jitterMinMs ?? 1000) / 1000))
  const [jitterMax, setJitterMax] = useState(String((chip?.jitterMaxMs ?? 1000) / 1000))

  // Live pairing session while the modal is open + the chip is disconnected.
  const session = useChipSession(open && chip && !connected ? chip.id : null, onChanged)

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
  const del = useMutation(
    trpc.chips.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Número excluído')
        onChanged()
        onOpenChange(false)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  if (!chip) return null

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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[90vh] gap-4 overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{chip.label}</DialogTitle>
          <DialogDescription>{chip.phone ?? 'Não pareado'}</DialogDescription>
        </DialogHeader>

        <div className='flex justify-end'>
          {connected ? (
            <Button
              variant='outline'
              size='sm'
              className='text-destructive hover:text-destructive'
              disabled={logout.isPending}
              onClick={() => logout.mutate({ id: chip.id })}
            >
              <Unplug />
              Desconectar
            </Button>
          ) : (
            <Button
              size='sm'
              disabled={connect.isPending}
              onClick={() => connect.mutate({ id: chip.id })}
            >
              <QrCode />
              Conectar
            </Button>
          )}
        </div>

        {!connected && (session.status === 'qr' || connect.isPending) ? (
          <div className='flex flex-col items-center gap-3 rounded-md border bg-muted/30 p-6'>
            {session.qr ? (
              <>
                <div className='rounded-md bg-white p-3'>
                  <QRCodeSVG value={session.qr} size={184} />
                </div>
                <p className='text-center text-sm text-muted-foreground'>
                  Abra o WhatsApp → Aparelhos conectados → Conectar aparelho
                </p>
                {session.pairingCode ? (
                  <p className='text-sm'>
                    ou use o código:{' '}
                    <span className='font-mono font-medium'>{session.pairingCode}</span>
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
          <Progress value={usedPct} aria-label='Envios hoje' />
        </div>

        <div className='grid gap-2'>
          <Label htmlFor='chip-name'>Nome</Label>
          <Input id='chip-name' value={label} onChange={(e) => setLabel(e.target.value)} />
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

        <Separator />

        <div className='flex items-center justify-between'>
          <Button
            variant='ghost'
            size='sm'
            className='text-destructive hover:text-destructive'
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 />
            Excluir número
          </Button>
          <Button onClick={save} disabled={update.isPending}>
            {update.isPending ? <Loader2 className='animate-spin' /> : null}
            Salvar
          </Button>
        </div>
      </DialogContent>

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
    </Dialog>
  )
}
