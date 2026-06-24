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
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

// ─────────────────────────────────────────────────────────────────────────────
// Status da SESSÃO do chip (EstadoSessao no backend): desconectado | qr_pendente
// | aberto | deslogado | estacionado. Mapeamos os 5 -> rótulo PT-BR + cor do dot.
// Para o card mostramos a sessão como status principal (é o que o operador age).
// ─────────────────────────────────────────────────────────────────────────────
const sessaoInfo: Record<string, { label: string; dot: string }> = {
  aberto: { label: 'Conectado', dot: 'bg-green-500' },
  qr_pendente: { label: 'Aguardando QR', dot: 'bg-amber-500' },
  estacionado: { label: 'Estacionado', dot: 'bg-amber-500' },
  desconectado: { label: 'Desconectado', dot: 'bg-muted-foreground' },
  deslogado: { label: 'Deslogado', dot: 'bg-red-500' },
}

// Estado de VIDA do chip (EstadoCiclo): ativo | desabilitado | arquivado.
// A lista nunca traz "arquivado" (filtrado no router).
function vidaLabel(estado: string) {
  return estado === 'desabilitado' ? 'Desabilitado' : 'Ativo'
}

type Chip = {
  id: string
  label: string
  telefone: string | null
  estado: string
  estadoSessao: string
  estadoRampa: string
  limiteDiario: number
  limiteEfetivoHoje: number
}

function SessaoBadge({ chip }: { chip: Chip }) {
  const info =
    sessaoInfo[chip.estadoSessao] ?? {
      label: chip.estadoSessao,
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
// STREAM SSE da sessão do chip — /stream/chips/:id/session.
//
// O QR NÃO vem do tRPC: chips.connect só marca o slot como `qr_pendente` e
// retorna { chipId }. O QR cru (e depois o `open`) chegam pelo canal SSE que a
// camada de transporte publica via sseBus.publicar(Topicos.chipSession(id), ...)
// (apps/api/src/sse.ts). Aqui abrimos um EventSource nativo no caminho RELATIVO
// — o proxy do Vite (/stream → :3000) encaminha — e escutamos os eventos
// nomeados: `qr` { qr } | `open` { telefone } | `logged_out` { … }.
//
// Os nomes/payloads são o CONTRATO de @divulga/contracts (transport.ts):
//   qrEventoSchema     = { qr: string }       → string crua p/ pintar o QR
//   openEventoSchema   = { telefone: string } → sessão abriu
//   loggedOutEvento    = { classe, … }        → terminal (pede QR novo)
// ─────────────────────────────────────────────────────────────────────────────
type EstadoSessaoStream =
  | { fase: 'conectando' }
  | { fase: 'qr'; qr: string }
  | { fase: 'aberto'; telefone: string | null }
  | { fase: 'deslogado'; motivo?: string }
  | { fase: 'erro' }

function useChipSessionStream(chipId: string | null): EstadoSessaoStream {
  const [estado, setEstado] = useState<EstadoSessaoStream>({
    fase: 'conectando',
  })
  // mantém o último estado entre renders sem reabrir o stream.
  const esRef = useRef<EventSource | null>(null)

  useEffect(() => {
    if (!chipId) return
    setEstado({ fase: 'conectando' })

    // caminho RELATIVO: o proxy do Vite encaminha p/ a API (evita CORS).
    const es = new EventSource(`/stream/chips/${chipId}/session`)
    esRef.current = es

    es.addEventListener('qr', (ev) => {
      try {
        const { qr } = JSON.parse((ev as MessageEvent).data) as { qr: string }
        setEstado({ fase: 'qr', qr })
      } catch {
        /* payload malformado: ignora, mantém estado atual */
      }
    })

    es.addEventListener('open', (ev) => {
      // OBS: `open` aqui é o EVENTO DE DOMÍNIO (sessão abriu), nomeado pelo
      // backend — não confundir com EventSource.onopen (handshake do transporte).
      try {
        const { telefone } = JSON.parse((ev as MessageEvent).data) as {
          telefone: string
        }
        setEstado({ fase: 'aberto', telefone: telefone ?? null })
      } catch {
        setEstado({ fase: 'aberto', telefone: null })
      }
    })

    es.addEventListener('logged_out', (ev) => {
      try {
        const { motivo } = JSON.parse((ev as MessageEvent).data) as {
          motivo?: string
        }
        setEstado({ fase: 'deslogado', motivo })
      } catch {
        setEstado({ fase: 'deslogado' })
      }
    })

    // erro de transporte (rede/proxy). O browser reconecta sozinho; só
    // sinalizamos visualmente se ainda não temos QR/aberto.
    es.onerror = () => {
      setEstado((prev) =>
        prev.fase === 'qr' || prev.fase === 'aberto' ? prev : { fase: 'erro' }
      )
    }

    return () => {
      es.close()
      esRef.current = null
    }
  }, [chipId])

  return estado
}

// Conteúdo do QR no Dialog — reage ao estado do stream. Compartilhado pelo
// fluxo "Conectar número" (cria + conecta) e pela ação "Conectar" do card.
function QrConteudo({
  chipId,
  onAberto,
}: {
  chipId: string | null
  onAberto: () => void
}) {
  const sessao = useChipSessionStream(chipId)

  // ao abrir a sessão, avisa o pai (invalida lista + fecha em seguida).
  useEffect(() => {
    if (sessao.fase === 'aberto') onAberto()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessao.fase])

  if (sessao.fase === 'aberto') {
    return (
      <div className='flex flex-col items-center justify-center gap-3 py-6'>
        <CheckCircle2 className='size-12 text-green-500' />
        <p className='text-sm font-medium'>Número conectado</p>
        {sessao.telefone ? (
          <p className='text-xs text-muted-foreground'>{sessao.telefone}</p>
        ) : null}
      </div>
    )
  }

  if (sessao.fase === 'deslogado') {
    return (
      <div className='flex flex-col items-center justify-center gap-3 py-6'>
        <AlertCircle className='size-10 text-destructive' />
        <p className='text-sm font-medium'>Sessão encerrada</p>
        <p className='max-w-xs text-center text-xs text-muted-foreground'>
          {sessao.motivo ?? 'O número foi deslogado. Tente conectar de novo.'}
        </p>
      </div>
    )
  }

  return (
    <div className='flex flex-col items-center justify-center gap-3 py-6'>
      {sessao.fase === 'qr' ? (
        // QR REAL: string crua do evento `qr` → SVG (alto contraste p/ leitura).
        <div className='rounded-md bg-white p-3'>
          <QRCodeSVG value={sessao.qr} size={192} level='M' />
        </div>
      ) : (
        <div className='flex size-48 items-center justify-center rounded-md border border-dashed'>
          <QrCode className='size-10 text-muted-foreground' />
        </div>
      )}
      <div className='flex items-center gap-2 text-sm text-muted-foreground'>
        <Loader2 className='size-4 animate-spin' />
        {sessao.fase === 'qr'
          ? 'Escaneie o QR Code…'
          : sessao.fase === 'erro'
            ? 'Reconectando ao servidor…'
            : 'Aguardando QR Code…'}
      </div>
    </div>
  )
}

export function Numeros() {
  // ── PADRÃO tRPC + TanStack Query (v5) ──────────────────────────────────────
  // useTRPC() devolve proxies tipados pelo AppRouter. A lista bate em
  // /trpc/chips.list e devolve { items: Chip[] }. As ações são mutations que,
  // ao concluir, invalidam a lista p/ refletir o novo estado.
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.chips.list.queryOptions()
  )
  const items = (data?.items ?? []) as Chip[]

  const invalidarLista = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.chips.list.queryKey(),
    })

  // chip cuja SESSÃO está em pareamento (assina o stream + pinta o QR). Pode vir
  // do fluxo "Conectar número" (chip recém-criado) ou da ação "Conectar" do card.
  const [conectandoId, setConectandoId] = useState<string | null>(null)

  // Dialog de CRIAÇÃO ("Conectar número"): cria o slot e dispara o connect.
  const [criarOpen, setCriarOpen] = useState(false)
  const [novoLabel, setNovoLabel] = useState('')

  const enable = useMutation(
    trpc.chips.enable.mutationOptions({
      onSuccess: () => {
        void invalidarLista()
        toast.success('Número ativado')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const disable = useMutation(
    trpc.chips.disable.mutationOptions({
      onSuccess: () => {
        void invalidarLista()
        toast.success('Número desabilitado')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const connect = useMutation(
    trpc.chips.connect.mutationOptions({
      onSuccess: (res) => {
        void invalidarLista()
        setConectandoId(res.chipId)
      },
      onError: (e) => toast.error(e.message),
    })
  )

  // CREATE → CONNECT encadeados: cria o slot e, no sucesso, marca-o como
  // pareando (connect) e abre o Dialog de QR sobre ele.
  const create = useMutation(
    trpc.chips.create.mutationOptions({
      onSuccess: (chip) => {
        void invalidarLista()
        setCriarOpen(false)
        setNovoLabel('')
        connect.mutate({ id: chip.id })
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const logout = useMutation(
    trpc.chips.logout.mutationOptions({
      onSuccess: () => {
        void invalidarLista()
        toast.success('Número desconectado')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const chipConectando = items.find((c) => c.id === conectandoId) ?? null
  const criando = create.isPending || connect.isPending

  function submitCriar() {
    const label = novoLabel.trim()
    if (!label) return
    create.mutate({ label })
  }

  // QR aberto com sucesso: refaz a lista e fecha o Dialog logo em seguida.
  function aoAbrirSessao() {
    void invalidarLista()
    toast.success('Número conectado')
    setTimeout(() => setConectandoId(null), 1200)
  }

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Números</h1>
          {items.length > 0 ? (
            <Button onClick={() => setCriarOpen(true)}>
              <Plus />
              Conectar número
            </Button>
          ) : null}
        </div>

        {isError ? (
          // ── ERRO ──────────────────────────────────────────────────────────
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
          // ── EMPTY (CTA "Conectar número") ─────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-3 rounded-md border border-dashed py-16 text-center'>
            <Smartphone className='size-8 text-muted-foreground' />
            <div>
              <p className='text-sm font-medium'>Nenhum número ainda</p>
              <p className='text-xs text-muted-foreground'>
                Conecte seu primeiro número para começar a disparar.
              </p>
            </div>
            <Button onClick={() => setCriarOpen(true)}>
              <Plus />
              Conectar número
            </Button>
          </div>
        ) : (
          // ── DADOS REAIS (grid de cards) ───────────────────────────────────
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {items.map((chip) => {
              const conectado = chip.estadoSessao === 'aberto'
              const desabilitado = chip.estado === 'desabilitado'
              return (
                <Card key={chip.id} className={cn(desabilitado && 'opacity-60')}>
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
                          {chip.telefone ?? 'Sem número'}
                        </p>
                      </div>
                    </div>
                    <SessaoBadge chip={chip} />
                  </CardHeader>

                  <CardContent className='space-y-3'>
                    <div className='flex items-center gap-2 text-sm text-muted-foreground'>
                      <span>{vidaLabel(chip.estado)}</span>
                      {chip.estadoRampa === 'aquecendo' && (
                        <Badge variant='outline' className='text-amber-600'>
                          Aquecendo
                        </Badge>
                      )}
                    </div>

                    {/* WIRE: a lista (chips.list) NÃO traz nº de grupos nem o
                        saldo consumido do dia — isso vive em chips.health
                        (porChip: { saldo, limiteEfetivo }). Quando essa query
                        for ligada, mapear envios/grupos aqui. */}
                    <div className='flex items-baseline justify-between'>
                      <span className='text-xs text-muted-foreground'>
                        Limite do dia
                      </span>
                      <span className='text-lg font-semibold tabular-nums'>
                        {chip.limiteEfetivoHoje}
                        <span className='ms-1 text-xs font-normal text-muted-foreground'>
                          envios
                        </span>
                      </span>
                    </div>

                    <div className='flex items-center justify-between pt-1'>
                      <span className='text-xs text-muted-foreground'>
                        {/* WIRE: contagem de grupos (chips.health / grupos). */}
                        — grupos
                      </span>

                      <div className='flex items-center gap-1'>
                        {!conectado && (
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
                            {desabilitado ? (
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
                              disabled={chip.estadoSessao === 'deslogado'}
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

      {/* ── DIALOG "CONECTAR NÚMERO" (criar slot) ──────────────────────────────
          Passo 1: nomeia o número e cria o slot (chips.create). No sucesso,
          dispara chips.connect e abre o Dialog de QR (conectandoId). */}
      <Dialog
        open={criarOpen}
        onOpenChange={(o) => {
          if (criando) return // não fecha no meio da criação.
          setCriarOpen(o)
          if (!o) setNovoLabel('')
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
              value={novoLabel}
              onChange={(e) => setNovoLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitCriar()
              }}
              placeholder='Ex.: Número principal'
              autoFocus
            />
          </div>

          <DialogFooter>
            <Button
              variant='outline'
              onClick={() => setCriarOpen(false)}
              disabled={criando}
            >
              Cancelar
            </Button>
            <Button disabled={!novoLabel.trim() || criando} onClick={submitCriar}>
              {criando ? <Loader2 className='animate-spin' /> : null}
              {criando ? 'Conectando…' : 'Conectar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── DIALOG DE QR (pareamento) ──────────────────────────────────────────
          Assina /stream/chips/:id/session via EventSource e pinta o QR real
          quando chega `qr`; ao chegar `open`, mostra "conectado", invalida a
          lista e fecha. Aberto quando há um chip em pareamento (conectandoId). */}
      <Dialog
        open={conectandoId !== null}
        onOpenChange={(o) => !o && setConectandoId(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Conectar número</DialogTitle>
            <DialogDescription>
              Abra o WhatsApp no celular, vá em Aparelhos conectados e escaneie
              o QR Code para parear {chipConectando?.label ?? 'o número'}.
            </DialogDescription>
          </DialogHeader>

          <QrConteudo chipId={conectandoId} onAberto={aoAbrirSessao} />

          <DialogFooter>
            <Button variant='outline' onClick={() => setConectandoId(null)}>
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
