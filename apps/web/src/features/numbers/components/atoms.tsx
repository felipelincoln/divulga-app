import {
  Ban,
  Flame,
  Gauge,
  LogIn,
  LogOut,
  ParkingCircle,
  Plug,
  Power,
  QrCode,
  RefreshCw,
  Send,
  Settings2,
  User,
  UserMinus,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarImage,
} from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import type { ChipStatus, ChipEventType } from '../data/types'

/** Chip avatar (real WA picture or a single-person icon) with a connected/disconnected dot badge. */
export function ChipStatusAvatar({
  label,
  status,
  avatarUrl,
  className,
}: {
  label: string
  status: ChipStatus
  avatarUrl?: string | null
  className?: string
}) {
  return (
    <Avatar size='lg' className={cn('size-10 rounded-full', className)}>
      {avatarUrl ? <AvatarImage src={avatarUrl} alt={label} /> : null}
      {/* Default = a single-person icon (a number is one person), unlike the
          two-people group icon. The photo overlays it once/if a URL resolves. */}
      <AvatarFallback className='rounded-full'>
        <User className='size-1/2 text-muted-foreground' aria-label={label} />
      </AvatarFallback>
      <AvatarBadge
        className={cn(
          status === 'connected' ? 'bg-emerald-500' : 'bg-muted-foreground/50'
        )}
        aria-label={status === 'connected' ? 'Conectado' : 'Desconectado'}
      />
    </Avatar>
  )
}

// ── Event badge (chip event types — the Registros log) ───────────────────────
const RED = 'bg-red-500/10 text-red-600 dark:text-red-400'
const AMBER = 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
const EMERALD = 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
const SKY = 'bg-sky-500/10 text-sky-600 dark:text-sky-400'

export const EVENT_META: Record<
  ChipEventType,
  { label: string; Icon: typeof Send; cls: string }
> = {
  send: { label: 'Envio', Icon: Send, cls: EMERALD },
  session_open: { label: 'Conectou', Icon: Plug, cls: EMERALD },
  session_qr: { label: 'QR', Icon: QrCode, cls: SKY },
  session_reconnect: { label: 'Reconectou', Icon: RefreshCw, cls: SKY },
  session_drop: { label: 'Queda', Icon: Plug, cls: RED },
  session_logged_out: { label: 'Logout', Icon: LogOut, cls: RED },
  session_parked: { label: 'Estacionado', Icon: ParkingCircle, cls: RED },
  membership_sync: { label: 'Sincronizou', Icon: RefreshCw, cls: 'bg-muted text-muted-foreground' },
  group_left: { label: 'Saiu do grupo', Icon: UserMinus, cls: AMBER },
  warmup_step: { label: 'Aquecimento', Icon: Flame, cls: 'bg-orange-500/10 text-orange-600 dark:text-orange-400' },
  limit_reached: { label: 'Teto atingido', Icon: Gauge, cls: AMBER },
  config_change: { label: 'Config', Icon: Settings2, cls: 'bg-muted text-muted-foreground' },
  enabled: { label: 'Reativado', Icon: LogIn, cls: EMERALD },
  disabled: { label: 'Desabilitado', Icon: Power, cls: 'bg-muted text-muted-foreground' },
}

// Fallback for any unmapped/unknown type (defensive — keeps the table rendering).
const UNKNOWN_META = { label: 'Evento', Icon: Ban, cls: 'bg-muted text-muted-foreground' }

export function EventBadge({ type }: { type: ChipEventType }) {
  const { label, Icon, cls } = EVENT_META[type] ?? UNKNOWN_META
  return (
    <Badge variant='outline' className={cn('gap-1.5 border-transparent', cls)}>
      <Icon className='size-3.5' />
      {label}
    </Badge>
  )
}
