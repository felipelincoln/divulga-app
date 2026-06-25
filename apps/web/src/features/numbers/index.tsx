import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  LogOut,
  MoreVertical,
  Plus,
  Power,
  PowerOff,
  QrCode,
  Smartphone,
} from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

// ─────────────────────────────────────────────────────────────────────────────
// Chip SESSION status (SessionState in the backend): disconnected | qr_pending |
// open | logged_out | parked. We map the 5 → PT-BR label + dot color.
// On the card we show the session as the primary status (it's what the operator acts on).
// ─────────────────────────────────────────────────────────────────────────────
const sessionInfo: Record<string, { label: string; dot: string }> = {
  open: { label: 'Conectado', dot: 'bg-green-500' },
  qr_pending: { label: 'Aguardando QR', dot: 'bg-amber-500' },
  parked: { label: 'Estacionado', dot: 'bg-amber-500' },
  disconnected: { label: 'Desconectado', dot: 'bg-muted-foreground' },
  logged_out: { label: 'Deslogado', dot: 'bg-red-500' },
}

// Chip LIFE state (LifecycleState): active | disabled | archived.
// The list never includes "archived" (filtered in the router).
function lifeLabel(state: string) {
  return state === 'disabled' ? 'Desabilitado' : 'Ativo'
}

type Chip = {
  id: string
  label: string
  phone: string | null
  state: string
  sessionState: string
  rampState: string
  dailyLimit: number
  effectiveLimitToday: number
}

function SessionBadge({ chip }: { chip: Chip }) {
  const info =
    sessionInfo[chip.sessionState] ?? {
      label: chip.sessionState,
      dot: 'bg-muted-foreground',
    }
  return (
    <Badge variant='secondary' className='gap-1.5'>
      <span className={cn('size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Chip session SSE STREAM — /stream/chips/:id/session.
//
// The QR does NOT come from tRPC: chips.connect only marks the slot as
// `qr_pending` and returns { chipId }. The raw QR (and later the `open`) arrive on
// the SSE channel the transport layer publishes via sseBus.publicar(Topicos.chipSession(id), ...)
// (apps/api/src/sse.ts). Here we open a native EventSource on the RELATIVE path
// — the Vite proxy (/stream → :3000) forwards it — and listen for the named
// events: `qr` { qr } | `open` { phone } | `logged_out` { … }.
//
// The names/payloads are the CONTRACT from @divulga/contracts (transport.ts):
//   qrEventSchema           = { qr: string }    → raw string for rendering the QR
//   pairingCodeEventSchema  = { code: string }  → 8-char code typed on the phone
//   openEventSchema         = { phone: string } → session opened
//   loggedOutEvent          = { klass, … }      → terminal (request a fresh QR)
//
// The QR and the pairing code arrive on the SAME channel and are INDEPENDENT (the
// backend offers both). `pairingCode` is tracked SEPARATELY from `phase` so it
// stays visible no matter the order the two events land. (mirrors the QR handling)
// ─────────────────────────────────────────────────────────────────────────────
type SessionStreamState =
  | { phase: 'connecting' }
  | { phase: 'qr'; qr: string }
  | { phase: 'open'; phone: string | null }
  | { phase: 'logged_out'; reason?: string }
  | { phase: 'error' }

// Formats the raw 8-char code as `ABCD-EFGH` for readability.
function formatPairingCode(code: string): string {
  const c = code.replace(/\s|-/g, '')
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c
}

interface ChipSessionStream {
  state: SessionStreamState
  /** 8-char pairing code, when offered (independent of `state.phase`). */
  pairingCode: string | null
}

function useChipSessionStream(chipId: string | null): ChipSessionStream {
  const [state, setState] = useState<SessionStreamState>({
    phase: 'connecting',
  })
  // Pairing code is independent of the phase: it can arrive before/after the QR
  // and must persist while the QR is shown. Cleared on `open`/`logged_out`.
  const [pairingCode, setPairingCode] = useState<string | null>(null)
  // keeps the last state across renders without reopening the stream.
  const esRef = useRef<EventSource | null>(null)

  useEffect(() => {
    if (!chipId) return
    setState({ phase: 'connecting' })
    setPairingCode(null)

    // RELATIVE path: the Vite proxy forwards to the API (avoids CORS).
    const es = new EventSource(`/stream/chips/${chipId}/session`)
    esRef.current = es

    es.addEventListener('qr', (ev) => {
      try {
        const { qr } = JSON.parse((ev as MessageEvent).data) as { qr: string }
        setState({ phase: 'qr', qr })
      } catch {
        /* malformed payload: ignore, keep current state */
      }
    })

    es.addEventListener('pairing_code', (ev) => {
      try {
        const { code } = JSON.parse((ev as MessageEvent).data) as {
          code: string
        }
        setPairingCode(code)
      } catch {
        /* malformed payload: ignore */
      }
    })

    es.addEventListener('open', (ev) => {
      // NOTE: `open` here is the DOMAIN EVENT (session opened), named by the
      // backend — not to be confused with EventSource.onopen (transport handshake).
      try {
        const { phone } = JSON.parse((ev as MessageEvent).data) as {
          phone: string
        }
        setState({ phase: 'open', phone: phone ?? null })
      } catch {
        setState({ phase: 'open', phone: null })
      }
      setPairingCode(null) // paired → the code is moot
    })

    es.addEventListener('logged_out', (ev) => {
      try {
        const { reason } = JSON.parse((ev as MessageEvent).data) as {
          reason?: string
        }
        setState({ phase: 'logged_out', reason })
      } catch {
        setState({ phase: 'logged_out' })
      }
      setPairingCode(null)
    })

    // transport error (network/proxy). The browser reconnects on its own; we
    // only signal it visually if we don't yet have a QR/open.
    es.onerror = () => {
      setState((prev) =>
        prev.phase === 'qr' || prev.phase === 'open' ? prev : { phase: 'error' }
      )
    }

    return () => {
      es.close()
      esRef.current = null
    }
  }, [chipId])

  return { state, pairingCode }
}

// QR content in the Dialog — reacts to the stream state. Shared by the "Connect
// number" flow (create + connect) and by the card's "Connect" action.
function QrContent({
  chipId,
  onOpen,
}: {
  chipId: string | null
  onOpen: () => void
}) {
  const { state: session, pairingCode } = useChipSessionStream(chipId)

  // when the session opens, notify the parent (invalidates list + closes after).
  useEffect(() => {
    if (session.phase === 'open') onOpen()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.phase])

  if (session.phase === 'open') {
    return (
      <div className='flex flex-col items-center justify-center gap-3 py-6'>
        <CheckCircle2 className='size-12 text-green-500' />
        <p className='text-sm font-medium'>Número conectado</p>
        {session.phone ? (
          <p className='text-xs text-muted-foreground'>{session.phone}</p>
        ) : null}
      </div>
    )
  }

  if (session.phase === 'logged_out') {
    return (
      <div className='flex flex-col items-center justify-center gap-3 py-6'>
        <AlertCircle className='size-10 text-destructive' />
        <p className='text-sm font-medium'>Sessão encerrada</p>
        <p className='max-w-xs text-center text-xs text-muted-foreground'>
          {session.reason ?? 'O número foi deslogado. Tente conectar de novo.'}
        </p>
      </div>
    )
  }

  return (
    <div className='flex flex-col items-center justify-center gap-3 py-6'>
      {session.phase === 'qr' ? (
        // REAL QR: raw string from the `qr` event → SVG (high contrast for scanning).
        <div className='rounded-md bg-white p-3'>
          <QRCodeSVG value={session.qr} size={192} level='M' />
        </div>
      ) : (
        <div className='flex size-48 items-center justify-center rounded-md border border-dashed'>
          <QrCode className='size-10 text-muted-foreground' />
        </div>
      )}
      <div className='flex items-center gap-2 text-sm text-muted-foreground'>
        <Loader2 className='size-4 animate-spin' />
        {session.phase === 'qr'
          ? 'Escaneie o QR Code…'
          : session.phase === 'error'
            ? 'Reconectando ao servidor…'
            : 'Aguardando QR Code…'}
      </div>

      {/* ── ALTERNATIVE: pairing by CODE (shown alongside the QR when offered) ── */}
      {pairingCode ? (
        <div className='mt-2 w-full max-w-xs space-y-2 border-t pt-4 text-center'>
          <p className='text-sm font-medium'>Ou conecte com código</p>
          <p className='font-mono text-2xl font-semibold tracking-widest tabular-nums'>
            {formatPairingCode(pairingCode)}
          </p>
          <p className='text-xs text-muted-foreground'>
            No WhatsApp do celular: Aparelhos conectados → Conectar um aparelho →
            Conectar com número de telefone → digite o código.
          </p>
        </div>
      ) : null}
    </div>
  )
}

export function Numbers() {
  // ── tRPC + TanStack Query (v5) PATTERN ─────────────────────────────────────
  // useTRPC() returns proxies typed by the AppRouter. The list hits
  // /trpc/chips.list and returns { items: Chip[] }. The actions are mutations
  // that, on completion, invalidate the list to reflect the new state.
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.chips.list.queryOptions()
  )
  const items = (data?.items ?? []) as Chip[]

  const invalidateList = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.chips.list.queryKey(),
    })

  // chip whose SESSION is pairing (subscribes the stream + renders the QR). Can
  // come from the "Connect number" flow (freshly created chip) or the card's
  // "Connect" action.
  const [connectingId, setConnectingId] = useState<string | null>(null)

  // CREATE Dialog ("Connect number"): creates the slot and fires the connect.
  const [createOpen, setCreateOpen] = useState(false)
  const [newLabel, setNewLabel] = useState('')

  const enable = useMutation(
    trpc.chips.enable.mutationOptions({
      onSuccess: () => {
        void invalidateList()
        toast.success('Número ativado')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const disable = useMutation(
    trpc.chips.disable.mutationOptions({
      onSuccess: () => {
        void invalidateList()
        toast.success('Número desabilitado')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const connect = useMutation(
    trpc.chips.connect.mutationOptions({
      onSuccess: (res) => {
        void invalidateList()
        setConnectingId(res.chipId)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  // CREATE → CONNECT chained: creates the slot and, on success, marks it as
  // pairing (connect) and opens the QR Dialog over it.
  const create = useMutation(
    trpc.chips.create.mutationOptions({
      onSuccess: (chip) => {
        void invalidateList()
        setCreateOpen(false)
        setNewLabel('')
        connect.mutate({ id: chip.id })
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const logout = useMutation(
    trpc.chips.logout.mutationOptions({
      onSuccess: () => {
        void invalidateList()
        toast.success('Número desconectado')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const connectingChip = items.find((c) => c.id === connectingId) ?? null
  const creating = create.isPending || connect.isPending

  function submitCreate() {
    const label = newLabel.trim()
    if (!label) return
    create.mutate({ label })
  }

  // QR opened successfully: refreshes the list and closes the Dialog right after.
  function onSessionOpen() {
    void invalidateList()
    toast.success('Número conectado')
    setTimeout(() => setConnectingId(null), 1200)
  }

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Números</h1>
          {items.length > 0 ? (
            <Button onClick={() => setCreateOpen(true)}>
              <Plus />
              Conectar número
            </Button>
          ) : null}
        </div>

        {isError ? (
          // ── ERROR ─────────────────────────────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os números
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : isLoading ? (
          // ── LOADING (skeleton cards) ──────────────────────────────────────
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {Array.from({ length: 6 }).map((_, i) => (
              <Card key={i}>
                <CardHeader className='flex flex-row items-center justify-between space-y-0'>
                  <div className='flex items-center gap-3'>
                    <Skeleton className='size-10 rounded-full' />
                    <Skeleton className='h-4 w-24' />
                  </div>
                  <Skeleton className='h-5 w-24 rounded-full' />
                </CardHeader>
                <CardContent className='space-y-3'>
                  <Skeleton className='h-4 w-20' />
                  <div className='flex items-center justify-between'>
                    <Skeleton className='h-3 w-16' />
                    <Skeleton className='h-5 w-20' />
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        ) : items.length === 0 ? (
          // ── EMPTY (CTA "Connect number") ──────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-3 rounded-md border border-dashed py-16 text-center'>
            <Smartphone className='size-8 text-muted-foreground' />
            <div>
              <p className='text-sm font-medium'>Nenhum número ainda</p>
              <p className='text-xs text-muted-foreground'>
                Conecte seu primeiro número para começar a disparar.
              </p>
            </div>
            <Button onClick={() => setCreateOpen(true)}>
              <Plus />
              Conectar número
            </Button>
          </div>
        ) : (
          // ── REAL DATA (card grid) ─────────────────────────────────────────
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {items.map((chip) => {
              const connected = chip.sessionState === 'open'
              const disabled = chip.state === 'disabled'
              return (
                <Card key={chip.id} className={cn(disabled && 'opacity-60')}>
                  <CardHeader className='flex flex-row items-center justify-between space-y-0'>
                    <div className='flex items-center gap-3'>
                      <Avatar>
                        <AvatarFallback>
                          <Smartphone className='h-4 w-4 text-muted-foreground' />
                        </AvatarFallback>
                      </Avatar>
                      <div className='leading-tight'>
                        <CardTitle className='text-base'>
                          {chip.label}
                        </CardTitle>
                        <p className='text-xs text-muted-foreground'>
                          {chip.phone ?? 'Sem número'}
                        </p>
                      </div>
                    </div>
                    <SessionBadge chip={chip} />
                  </CardHeader>

                  <CardContent className='space-y-3'>
                    <div className='flex items-center gap-2 text-sm text-muted-foreground'>
                      <span>{lifeLabel(chip.state)}</span>
                      {chip.rampState === 'warming' && (
                        <Badge variant='outline' className='text-amber-600'>
                          Aquecendo
                        </Badge>
                      )}
                    </div>

                    {/* WIRE: the list (chips.list) does NOT carry the group
                        count nor the day's consumed balance — that lives in
                        chips.health (perChip: { balance, effectiveLimit }). When
                        that query is wired up, map sends/groups here. */}
                    <div className='flex items-baseline justify-between'>
                      <span className='text-xs text-muted-foreground'>
                        Limite do dia
                      </span>
                      <span className='text-lg font-semibold tabular-nums'>
                        {chip.effectiveLimitToday}
                        <span className='ms-1 text-xs font-normal text-muted-foreground'>
                          envios
                        </span>
                      </span>
                    </div>

                    <div className='flex items-center justify-between pt-1'>
                      <span className='text-xs text-muted-foreground'>
                        {/* WIRE: group count (chips.health / groups). */}
                        — grupos
                      </span>

                      <div className='flex items-center gap-1'>
                        {!connected && (
                          <Button
                            size='sm'
                            variant='outline'
                            onClick={() => connect.mutate({ id: chip.id })}
                            disabled={
                              connect.isPending &&
                              connect.variables?.id === chip.id
                            }
                          >
                            {connect.isPending &&
                            connect.variables?.id === chip.id ? (
                              <Loader2 className='animate-spin' />
                            ) : (
                              <QrCode />
                            )}
                            Conectar
                          </Button>
                        )}

                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size='icon' variant='ghost'>
                              <MoreVertical />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end'>
                            {disabled ? (
                              <DropdownMenuItem
                                onClick={() => enable.mutate({ id: chip.id })}
                              >
                                <Power />
                                Ativar
                              </DropdownMenuItem>
                            ) : (
                              <DropdownMenuItem
                                onClick={() => disable.mutate({ id: chip.id })}
                              >
                                <PowerOff />
                                Desabilitar
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              disabled={chip.sessionState === 'logged_out'}
                              onClick={() => logout.mutate({ id: chip.id })}
                            >
                              <LogOut />
                              Desconectar
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}
      </Main>

      {/* ── "CONNECT NUMBER" DIALOG (create slot) ──────────────────────────────
          Step 1: name the number and create the slot (chips.create). On success,
          fires chips.connect and opens the QR Dialog (connectingId). */}
      <Dialog
        open={createOpen}
        onOpenChange={(o) => {
          if (creating) return // don't close mid-creation.
          setCreateOpen(o)
          if (!o) setNewLabel('')
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Conectar número</DialogTitle>
            <DialogDescription>
              Dê um nome ao número para identificá-lo. Em seguida você escaneia o
              QR Code para parear.
            </DialogDescription>
          </DialogHeader>

          <div className='space-y-2 py-2'>
            <Label htmlFor='novo-chip-label'>Nome</Label>
            <Input
              id='novo-chip-label'
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitCreate()
              }}
              placeholder='Ex.: Número principal'
              autoFocus
            />
          </div>

          <DialogFooter>
            <Button
              variant='outline'
              onClick={() => setCreateOpen(false)}
              disabled={creating}
            >
              Cancelar
            </Button>
            <Button disabled={!newLabel.trim() || creating} onClick={submitCreate}>
              {creating ? <Loader2 className='animate-spin' /> : null}
              {creating ? 'Conectando…' : 'Conectar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── QR DIALOG (pairing) ────────────────────────────────────────────────
          Subscribes /stream/chips/:id/session via EventSource and renders the real
          QR when `qr` arrives; on `open`, shows "connected", invalidates the list
          and closes. Open whenever a chip is pairing (connectingId). */}
      <Dialog
        open={connectingId !== null}
        onOpenChange={(o) => !o && setConnectingId(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Conectar número</DialogTitle>
            <DialogDescription>
              Abra o WhatsApp no celular, vá em Aparelhos conectados e escaneie
              o QR Code para parear {connectingChip?.label ?? 'o número'}.
            </DialogDescription>
          </DialogHeader>

          <QrContent chipId={connectingId} onOpen={onSessionOpen} />

          <DialogFooter>
            <Button variant='outline' onClick={() => setConnectingId(null)}>
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
