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

// Estado das chaves Shopee (config.shopee.get → estado).
// sem_acesso = ainda não configurado ou aguardando health-check;
// ativa = health-check confirmou; invalida/revogada = falha. dot = cor do
// indicador; label = rótulo PT-BR.
const estadoInfo: Record<string, { label: string; dot: string }> = {
  ativa: { label: 'Ativa', dot: 'bg-green-500' },
  sem_acesso: { label: 'Sem acesso', dot: 'bg-muted-foreground' },
  invalida: { label: 'Inválida', dot: 'bg-destructive' },
  revogada: { label: 'Revogada', dot: 'bg-destructive' },
}

// Forma serializada (JSON) do output de `config.shopee.get`. O contrato real é
// `{ estado, appId, ultimaVerificacao }` (datas viram string no transporte).
// Precisamos declará-la à mão porque a inferência ponta-a-ponta do tRPC degrada
// o ramo "com chave" (estado = enum Prisma $Enums.ChaveShopeeEstado) para um
// index-signature `{ [x: string]: any }` ao aplicar Serialize<> no cliente — o
// que colapsa o useQuery para `() => never`. O `select` abaixo é identidade em
// runtime; só reancora o TIPO no shape correto sem tocar no backend.
type ShopeeStatus = {
  estado: string
  appId: string | null
  ultimaVerificacao: string | null
}

function EstadoBadge({ estado }: { estado: string }) {
  const info = estadoInfo[estado] ?? {
    label: estado,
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

  // ── STATUS DAS CHAVES (config.shopee.get) ─────────────────────────────────
  // { estado, appId, ultimaVerificacao }. O app_secret NUNCA volta (write-only).
  const {
    data: shopee,
    isLoading: shopeeLoading,
    isError: shopeeError,
    error: shopeeErr,
  } = useQuery(
    trpc.config.shopee.get.queryOptions(undefined, {
      // `select` identidade: só reancora o tipo (ver ShopeeStatus). Sem isto, a
      // inferência do tRPC entrega `() => never` p/ este procedure específico.
      select: (data): ShopeeStatus => data as unknown as ShopeeStatus,
    })
  )

  const invalidarShopee = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.config.shopee.get.queryKey(),
    })

  const temChave = !!shopee && shopee.estado !== 'sem_acesso'

  // ── FORM (write-only) ─────────────────────────────────────────────────────
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')

  // Pré-preenche o app_id (não é segredo) quando o status carrega.
  useEffect(() => {
    if (shopee?.appId) setAppId(shopee.appId)
  }, [shopee?.appId])

  const salvar = useMutation(
    trpc.config.shopee.put.mutationOptions({
      onSuccess: () => {
        void invalidarShopee()
        setAppSecret('')
        toast.success('Chaves Shopee salvas. Use "Testar" para validar.')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const testar = useMutation(
    trpc.config.shopee.healthCheck.mutationOptions({
      onSuccess: (res) => {
        void invalidarShopee()
        const ok = res.estado === 'ativa'
        if (ok) toast.success('Chaves Shopee validadas')
        else
          toast.warning(
            `Verificação concluída — estado: ${
              estadoInfo[res.estado]?.label ?? res.estado
            }`
          )
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const excluir = useMutation(
    trpc.config.shopee.remove.mutationOptions({
      onSuccess: () => {
        void invalidarShopee()
        setAppId('')
        setAppSecret('')
        toast.success('Chaves Shopee removidas')
      },
      onError: (e) => toast.error(e.message),
    })
  )

  const onSalvar = (e: React.FormEvent) => {
    e.preventDefault()
    if (!appId.trim() || !appSecret.trim()) {
      toast.error('Informe o App ID e o App Secret')
      return
    }
    salvar.mutate({ appId: appId.trim(), appSecret: appSecret.trim() })
  }

  return (
    <div className='space-y-6'>
      {/* ── CARD: STATUS + AÇÕES ──────────────────────────────────────────── */}
      <Card>
        <CardHeader>
          <div className='flex items-center justify-between'>
            <div className='space-y-1'>
              <CardTitle className='flex items-center gap-2 text-base'>
                <KeyRound className='size-4' />
                Credenciais Shopee
              </CardTitle>
              <CardDescription>
                {temChave
                  ? 'Há um par de chaves salvo nesta conta.'
                  : 'Nenhuma chave configurada ainda.'}
              </CardDescription>
            </div>
            {shopeeLoading ? (
              <Skeleton className='h-5 w-24 rounded-full' />
            ) : shopeeError ? (
              <Badge variant='destructive'>Erro</Badge>
            ) : (
              <EstadoBadge estado={shopee?.estado ?? 'sem_acesso'} />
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
              ) : shopee?.ultimaVerificacao ? (
                new Date(shopee.ultimaVerificacao).toLocaleString('pt-BR')
              ) : (
                'nunca'
              )}
            </p>
          )}

          <form onSubmit={onSalvar} className='space-y-4'>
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
                  temChave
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
              <Button type='submit' disabled={salvar.isPending}>
                {salvar.isPending && (
                  <Loader2 className='size-4 animate-spin' />
                )}
                Salvar
              </Button>

              <Button
                type='button'
                variant='outline'
                disabled={!temChave || testar.isPending}
                onClick={() => testar.mutate()}
              >
                {testar.isPending ? (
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
                    disabled={!temChave || excluir.isPending}
                  >
                    {excluir.isPending ? (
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
                      onClick={() => excluir.mutate()}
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

      {/* ── CARD: CONFIG DA CONTA (fuso / cooldown / janela) ──────────────── */}
      <ContaConfigCard />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG DA CONTA (opcional na tela): fuso horário, cooldown e janela ativa.
// config.get → { fusoHorario, cooldownDuracaoSeg, janelaAtivaPadrao?, ... }
// config.update → PATCH dos mesmos campos.
// ─────────────────────────────────────────────────────────────────────────────
function ContaConfigCard() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const { data, isLoading, isError, error } = useQuery(
    trpc.config.get.queryOptions()
  )

  const [fuso, setFuso] = useState('')
  const [cooldown, setCooldown] = useState('')
  const [janelaInicio, setJanelaInicio] = useState('')
  const [janelaFim, setJanelaFim] = useState('')

  useEffect(() => {
    if (!data) return
    setFuso(data.fusoHorario ?? '')
    setCooldown(
      data.cooldownDuracaoSeg != null ? String(data.cooldownDuracaoSeg) : ''
    )
    setJanelaInicio(data.janelaAtivaPadrao?.inicio ?? '')
    setJanelaFim(data.janelaAtivaPadrao?.fim ?? '')
  }, [data])

  const salvar = useMutation(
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

  const onSalvar = (e: React.FormEvent) => {
    e.preventDefault()
    const cd = cooldown.trim() === '' ? undefined : Number(cooldown)
    if (cd !== undefined && (!Number.isInteger(cd) || cd < 0)) {
      toast.error('Cooldown deve ser um número de segundos (≥ 0)')
      return
    }
    // janela só é enviada se ambos os campos HH:MM estiverem preenchidos.
    const janela =
      janelaInicio && janelaFim
        ? { inicio: janelaInicio, fim: janelaFim }
        : undefined
    salvar.mutate({
      ...(fuso.trim() ? { fusoHorario: fuso.trim() } : {}),
      ...(cd !== undefined ? { cooldownDuracaoSeg: cd } : {}),
      ...(janela ? { janelaAtivaPadrao: janela } : {}),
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
          <form onSubmit={onSalvar} className='space-y-4'>
            <div className='space-y-2'>
              <Label htmlFor='cfg-fuso'>Fuso horário</Label>
              <Input
                id='cfg-fuso'
                value={fuso}
                onChange={(e) => setFuso(e.target.value)}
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
                  value={janelaInicio}
                  onChange={(e) => setJanelaInicio(e.target.value)}
                />
                <span className='text-muted-foreground'>até</span>
                <Input
                  aria-label='Fim da janela'
                  type='time'
                  value={janelaFim}
                  onChange={(e) => setJanelaFim(e.target.value)}
                />
              </div>
              {/* WIRE: o backend guarda a janela em HORAS inteiras
                  (hora_ini/hora_fim) — os minutos do time picker são truncados
                  no router (janelaParaContrato/horaDe). */}
              <p className='text-xs text-muted-foreground'>
                A janela é gravada em horas inteiras; os minutos são ignorados.
              </p>
            </div>

            <Button type='submit' disabled={salvar.isPending}>
              {salvar.isPending && <Loader2 className='size-4 animate-spin' />}
              Salvar configurações
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
