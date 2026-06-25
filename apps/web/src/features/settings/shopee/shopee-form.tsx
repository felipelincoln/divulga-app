import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, KeyRound, Loader2, Trash2 } from 'lucide-react'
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
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'

// Shopee key state (config.shopee.get → state).
// no_access = not configured yet or awaiting health-check;
// active = health-check confirmed; invalid/revoked = failure. dot = indicator
// color; label = PT-BR label.
const stateInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativa', dot: 'bg-green-500' },
  no_access: { label: 'Sem acesso', dot: 'bg-muted-foreground' },
  invalid: { label: 'Inválida', dot: 'bg-destructive' },
  revoked: { label: 'Revogada', dot: 'bg-destructive' },
}

// Serialized (JSON) shape of `config.shopee.get`'s output. The real contract is
// `{ estado, appId, ultimaVerificacao }` (dates become strings on the transport).
// We must declare it by hand because tRPC's end-to-end inference degrades the
// "with key" branch (estado = Prisma enum $Enums.ChaveShopeeEstado) to an
// index-signature `{ [x: string]: any }` when applying Serialize<> on the client —
// which collapses the useQuery to `() => never`. The `select` below is identity at
// runtime; it only re-anchors the TYPE to the correct shape without touching the backend.
type ShopeeStatus = {
  state: string
  appId: string | null
  lastVerification: string | null
}

function StateBadge({ state }: { state: string }) {
  const info = stateInfo[state] ?? {
    label: state,
    dot: 'bg-muted-foreground',
  }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

export function ShopeeForm() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  // ── KEY STATUS (config.shopee.get) ────────────────────────────────────────
  // { estado, appId, ultimaVerificacao }. The app_secret NEVER comes back (write-only).
  const {
    data: shopee,
    isLoading: shopeeLoading,
    isError: shopeeError,
    error: shopeeErr,
  } = useQuery(
    trpc.config.shopee.get.queryOptions(undefined, {
      // identity `select`: only re-anchors the type (see ShopeeStatus). Without it,
      // tRPC's inference hands back `() => never` for this specific procedure.
      select: (data): ShopeeStatus => data as unknown as ShopeeStatus,
    })
  )

  const invalidateShopee = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.config.shopee.get.queryKey(),
    })

  const hasKey = !!shopee && shopee.state !== 'no_access'

  // ── FORM (write-only) ─────────────────────────────────────────────────────
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')

  // Pre-fills the app_id (not a secret) when the status loads.
  useEffect(() => {
    if (shopee?.appId) setAppId(shopee.appId)
  }, [shopee?.appId])

  const save = useMutation(
    trpc.config.shopee.put.mutationOptions({
      onSuccess: () => {
        void invalidateShopee()
        setAppSecret('')
        toast.success('Chaves Shopee salvas. Use "Testar" para validar.')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const test = useMutation(
    trpc.config.shopee.healthCheck.mutationOptions({
      onSuccess: (res) => {
        void invalidateShopee()
        const ok = res.state === 'active'
        if (ok) toast.success('Chaves Shopee validadas')
        else
          toast.warning(
            `Verificação concluída — estado: ${
              stateInfo[res.state]?.label ?? res.state
            }`
          )
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const remove = useMutation(
    trpc.config.shopee.remove.mutationOptions({
      onSuccess: () => {
        void invalidateShopee()
        setAppId('')
        setAppSecret('')
        toast.success('Chaves Shopee removidas')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const onSave = (e: React.FormEvent) => {
    e.preventDefault()
    if (!appId.trim() || !appSecret.trim()) {
      toast.error('Informe o App ID e o App Secret')
      return
    }
    save.mutate({ appId: appId.trim(), appSecret: appSecret.trim() })
  }

  return (
    <div className='space-y-6'>
      {/* ── CARD: STATUS + ACTIONS ────────────────────────────────────────── */}
      <Card>
        <CardHeader>
          <div className='flex items-center justify-between'>
            <div className='space-y-1'>
              <CardTitle className='flex items-center gap-2 text-base'>
                <KeyRound className='size-4' />
                Credenciais Shopee
              </CardTitle>
              <CardDescription>
                {hasKey
                  ? 'Há um par de chaves salvo nesta conta.'
                  : 'Nenhuma chave configurada ainda.'}
              </CardDescription>
            </div>
            {shopeeLoading ? (
              <Skeleton className='h-5 w-24 rounded-full' />
            ) : shopeeError ? (
              <Badge variant='destructive'>Erro</Badge>
            ) : (
              <StateBadge state={shopee?.state ?? 'no_access'} />
            )}
          </div>
        </CardHeader>

        <CardContent className='space-y-4'>
          {shopeeError ? (
            <p className='text-sm text-destructive'>
              {shopeeErr instanceof Error
                ? shopeeErr.message
                : 'Não foi possível carregar o status das chaves.'}
            </p>
          ) : (
            <p className='text-sm text-muted-foreground'>
              Última verificação:{' '}
              {shopeeLoading ? (
                '—'
              ) : shopee?.lastVerification ? (
                new Date(shopee.lastVerification).toLocaleString('pt-BR')
              ) : (
                'nunca'
              )}
            </p>
          )}

          <form onSubmit={onSave} className='space-y-4'>
            <div className='space-y-2'>
              <Label htmlFor='shopee-app-id'>App ID</Label>
              <Input
                id='shopee-app-id'
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                placeholder='ID público do app Shopee'
                autoComplete='off'
              />
            </div>

            <div className='space-y-2'>
              <Label htmlFor='shopee-app-secret'>App Secret</Label>
              <Input
                id='shopee-app-secret'
                type='password'
                value={appSecret}
                onChange={(e) => setAppSecret(e.target.value)}
                placeholder={
                  hasKey
                    ? '•••••••• (preencha para substituir)'
                    : 'Segredo do app'
                }
                autoComplete='off'
              />
              <p className='text-xs text-muted-foreground'>
                Write-only: o segredo é cifrado no servidor e nunca é exibido de
                volta.
              </p>
            </div>

            <div className='flex flex-wrap items-center gap-2'>
              <Button type='submit' disabled={save.isPending}>
                {save.isPending && (
                  <Loader2 className='size-4 animate-spin' />
                )}
                Salvar
              </Button>

              <Button
                type='button'
                variant='outline'
                disabled={!hasKey || test.isPending}
                onClick={() => test.mutate()}
              >
                {test.isPending ? (
                  <Loader2 className='size-4 animate-spin' />
                ) : (
                  <Activity className='size-4' />
                )}
                Testar
              </Button>

              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type='button'
                    variant='ghost'
                    className='text-destructive hover:text-destructive'
                    disabled={!hasKey || remove.isPending}
                  >
                    {remove.isPending ? (
                      <Loader2 className='size-4 animate-spin' />
                    ) : (
                      <Trash2 className='size-4' />
                    )}
                    Excluir
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Excluir chaves Shopee?</AlertDialogTitle>
                    <AlertDialogDescription>
                      O par de credenciais será descartado e o acesso da conta à
                      Shopee será zerado. Esta ação não pode ser desfeita.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancelar</AlertDialogCancel>
                    <AlertDialogAction
                      className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
                      onClick={() => remove.mutate()}
                    >
                      Excluir
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </form>
        </CardContent>
      </Card>

      <Separator />

      {/* ── CARD: ACCOUNT CONFIG (timezone / cooldown / window) ───────────── */}
      <AccountConfigCard />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// ACCOUNT CONFIG (optional on the screen): timezone, cooldown and active window.
// config.get → { timezone, cooldownDurationSec, defaultActiveWindow?, ... }
// config.update → PATCH of the same fields.
// ─────────────────────────────────────────────────────────────────────────────
function AccountConfigCard() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.config.get.queryOptions()
  )

  const [timezone, setTimezone] = useState('')
  const [cooldown, setCooldown] = useState('')
  const [windowStart, setWindowStart] = useState('')
  const [windowEnd, setWindowEnd] = useState('')

  useEffect(() => {
    if (!data) return
    setTimezone(data.timezone ?? '')
    setCooldown(
      data.cooldownDurationSec != null ? String(data.cooldownDurationSec) : ''
    )
    setWindowStart(data.defaultActiveWindow?.start ?? '')
    setWindowEnd(data.defaultActiveWindow?.end ?? '')
  }, [data])

  const save = useMutation(
    trpc.config.update.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.config.get.queryKey(),
        })
        toast.success('Configurações da conta salvas')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const onSave = (e: React.FormEvent) => {
    e.preventDefault()
    const cd = cooldown.trim() === '' ? undefined : Number(cooldown)
    if (cd !== undefined && (!Number.isInteger(cd) || cd < 0)) {
      toast.error('Cooldown deve ser um número de segundos (≥ 0)')
      return
    }
    // the window is only sent if both HH:MM fields are filled in.
    const window =
      windowStart && windowEnd
        ? { start: windowStart, end: windowEnd }
        : undefined
    save.mutate({
      ...(timezone.trim() ? { timezone: timezone.trim() } : {}),
      ...(cd !== undefined ? { cooldownDurationSec: cd } : {}),
      ...(window ? { defaultActiveWindow: window } : {}),
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Configurações da conta</CardTitle>
        <CardDescription>
          Fuso horário (reset diário dos limites), cooldown entre disparos e
          janela ativa padrão dos chips.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isError ? (
          <p className='text-sm text-destructive'>
            {error instanceof Error
              ? error.message
              : 'Não foi possível carregar a configuração.'}
          </p>
        ) : isLoading ? (
          <div className='space-y-4'>
            <Skeleton className='h-9 w-full' />
            <Skeleton className='h-9 w-full' />
            <Skeleton className='h-9 w-full' />
          </div>
        ) : (
          <form onSubmit={onSave} className='space-y-4'>
            <div className='space-y-2'>
              <Label htmlFor='cfg-timezone'>Fuso horário</Label>
              <Input
                id='cfg-timezone'
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                placeholder='America/Sao_Paulo'
                autoComplete='off'
              />
            </div>

            <div className='space-y-2'>
              <Label htmlFor='cfg-cooldown'>Cooldown (segundos)</Label>
              <Input
                id='cfg-cooldown'
                type='number'
                min={0}
                value={cooldown}
                onChange={(e) => setCooldown(e.target.value)}
                placeholder='0'
              />
            </div>

            <div className='space-y-2'>
              <Label>Janela ativa padrão</Label>
              <div className='flex items-center gap-2'>
                <Input
                  aria-label='Início da janela'
                  type='time'
                  value={windowStart}
                  onChange={(e) => setWindowStart(e.target.value)}
                />
                <span className='text-muted-foreground'>até</span>
                <Input
                  aria-label='Fim da janela'
                  type='time'
                  value={windowEnd}
                  onChange={(e) => setWindowEnd(e.target.value)}
                />
              </div>
              {/* WIRE: the backend stores the window in whole HOURS
                  (hora_ini/hora_fim) — the time picker's minutes are truncated
                  in the router (janelaParaContrato/horaDe). */}
              <p className='text-xs text-muted-foreground'>
                A janela é gravada em horas inteiras; os minutos são ignorados.
              </p>
            </div>

            <Button type='submit' disabled={save.isPending}>
              {save.isPending && <Loader2 className='size-4 animate-spin' />}
              Salvar configurações
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
