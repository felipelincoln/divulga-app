import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '@divulga/api'
import { AlertCircle, History, Send, Users } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

// disparo.create é uma efeitoExternoProcedure: o servidor EXIGE o header
// `Idempotency-Key` (= disparo_id) — gerado NO CLIENTE antes do 1º POST. O
// trpcClient global (src/lib/trpc.ts) não injeta esse header, então criamos
// aqui um cliente efêmero por disparo com a chave fixada no httpBatchLink. A
// idempotência real (dedup do efeito) é garantida no domínio do servidor.
function criarClienteComChave(idempotencyKey: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: '/trpc',
        headers: () => ({ 'Idempotency-Key': idempotencyKey }),
      }),
    ],
  })
}

// estado agregado do disparo → rótulo PT-BR + cor da bolinha de status.
const estadoInfo: Record<string, { label: string; dot: string }> = {
  enviando: { label: 'Enviando', dot: 'bg-amber-500' },
  concluido: { label: 'Concluído', dot: 'bg-green-500' },
  concluído: { label: 'Concluído', dot: 'bg-green-500' },
  parcial: { label: 'Parcial', dot: 'bg-amber-500' },
  cancelado: { label: 'Cancelado', dot: 'bg-muted-foreground' },
  pendente: { label: 'Pendente', dot: 'bg-muted-foreground' },
}

function EstadoBadge({ estado }: { estado: string }) {
  const info = estadoInfo[estado] ?? { label: estado, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// Célula N/M: busca o status agregado por disparo (trpc.disparo.get) e mostra
// o progresso { n, m }. Loading discreto via "—".
function ProgressoCell({ disparoId }: { disparoId: string }) {
  const trpc = useTRPC()
  const { data, isLoading } = useQuery(
    trpc.disparo.get.queryOptions({ disparoId })
  )
  if (isLoading || !data) {
    return <span className='text-muted-foreground'>—</span>
  }
  return (
    <span className='tabular-nums'>
      {data.progresso.n}/{data.progresso.m}
    </span>
  )
}

export function DisparoRapido() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [mensagem, setMensagem] = useState('')
  const [selecionados, setSelecionados] = useState<string[]>([])

  // ── Grupos (multiselect) — visão global reconciliada (grupos.list) ──────────
  const {
    data: gruposData,
    isLoading: gruposLoading,
    isError: gruposError,
    error: gruposErr,
  } = useQuery(trpc.grupos.list.queryOptions({}))
  const grupos = gruposData?.items ?? []

  // ── Histórico recente (disparo.list → { items, nextCursor }) ────────────────
  const {
    data: histData,
    isLoading: histLoading,
    isError: histError,
    error: histErr,
  } = useQuery(trpc.disparo.list.queryOptions({}))
  const historico = histData?.items ?? []

  // ── Disparar agora — gera disparo_id (= Idempotency-Key) no cliente ─────────
  const disparar = useMutation({
    mutationFn: async (vars: { mensagem: string; gruposIds: string[] }) => {
      const disparoId = crypto.randomUUID()
      const client = criarClienteComChave(disparoId)
      return client.disparo.create.mutate(vars)
    },
    onSuccess: (res) => {
      toast.success('Disparo enviado!', {
        description: `${res.aceitos} de ${res.totalGrupos} grupos aceitos.`,
      })
      setMensagem('')
      setSelecionados([])
      void queryClient.invalidateQueries({
        queryKey: trpc.disparo.list.queryKey(),
      })
    },
    onError: (err) => {
      toast.error('Não foi possível disparar', {
        description: err instanceof Error ? err.message : 'Tente novamente.',
      })
    },
  })

  function alternar(grupoId: string) {
    setSelecionados((atual) =>
      atual.includes(grupoId)
        ? atual.filter((g) => g !== grupoId)
        : [...atual, grupoId]
    )
  }

  const mensagemVazia = mensagem.trim().length === 0
  const podeDisparar =
    !mensagemVazia && selecionados.length > 0 && !disparar.isPending

  function handleDisparar() {
    if (mensagemVazia) {
      toast.error('Escreva uma mensagem antes de disparar.')
      return
    }
    if (selecionados.length === 0) return
    disparar.mutate({ mensagem: mensagem.trim(), gruposIds: selecionados })
  }

  return (
    <>
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      <Main>
        <div className='mb-4 space-y-1'>
          <h1 className='text-2xl font-bold tracking-tight'>Disparo rápido</h1>
          <p className='text-sm text-muted-foreground'>
            Mande um recado na hora pros grupos que escolher — sem montar
            promoção.
          </p>
        </div>

        <Card>
          <CardContent className='space-y-6'>
            <div className='space-y-2'>
              <Label htmlFor='mensagem'>Mensagem</Label>
              <Textarea
                id='mensagem'
                value={mensagem}
                onChange={(e) => setMensagem(e.target.value)}
                placeholder='Ex: Em 10 minutos começam os cupons do dia, fica ligado!'
              />
              {mensagemVazia && (
                <p className='text-xs text-muted-foreground'>
                  A mensagem não pode ficar vazia.
                </p>
              )}
            </div>

            <div className='space-y-3'>
              <Label>Grupos</Label>

              {gruposError ? (
                <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-10 text-center'>
                  <AlertCircle className='size-7 text-destructive' />
                  <p className='text-sm font-medium'>
                    Não foi possível carregar os grupos
                  </p>
                  <p className='max-w-sm text-xs text-muted-foreground'>
                    {gruposErr instanceof Error
                      ? gruposErr.message
                      : 'Tente novamente.'}
                  </p>
                </div>
              ) : gruposLoading ? (
                <div className='grid gap-3 sm:grid-cols-2'>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <Skeleton key={i} className='h-5 w-40' />
                  ))}
                </div>
              ) : grupos.length === 0 ? (
                <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-10 text-center'>
                  <Users className='size-7 text-muted-foreground' />
                  <p className='text-sm font-medium'>Nenhum grupo disponível</p>
                  <p className='max-w-sm text-xs text-muted-foreground'>
                    Conecte um chip e rode o discovery para enxergar seus grupos.
                  </p>
                </div>
              ) : (
                <div className='grid gap-3 sm:grid-cols-2'>
                  {grupos.map((grupo) => (
                    <div key={grupo.id} className='flex items-center gap-2'>
                      <Checkbox
                        id={grupo.id}
                        checked={selecionados.includes(grupo.id)}
                        onCheckedChange={() => alternar(grupo.id)}
                      />
                      <Label htmlFor={grupo.id} className='font-normal'>
                        {grupo.subject ?? grupo.jid}
                      </Label>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className='flex items-center justify-between border-t pt-4'>
              <span className='text-sm text-muted-foreground'>
                {selecionados.length} grupos selecionados
              </span>
              <Button disabled={!podeDisparar} onClick={handleDisparar}>
                <Send />
                {disparar.isPending ? 'Disparando…' : 'Disparar agora'}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* ===== Histórico recente ===== */}
        <div className='mt-8 mb-3 flex items-center gap-2'>
          <History className='size-4 text-muted-foreground' />
          <h2 className='text-lg font-semibold tracking-tight'>
            Disparos recentes
          </h2>
        </div>

        {histError ? (
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-12 text-center'>
            <AlertCircle className='size-7 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar o histórico
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {histErr instanceof Error ? histErr.message : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='rounded-md border'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Mensagem</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead className='text-end'>Progresso</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {histLoading ? (
                  Array.from({ length: 4 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-64' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-20 rounded-full' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-10' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : historico.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className='py-12'>
                      <div className='flex flex-col items-center justify-center gap-2 text-center'>
                        <Send className='size-7 text-muted-foreground' />
                        <p className='text-sm font-medium'>
                          Nenhum disparo ainda
                        </p>
                        <p className='text-xs text-muted-foreground'>
                          Seu primeiro disparo aparece aqui assim que for enviado.
                        </p>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  historico.map((d) => (
                    <TableRow key={d.disparoId}>
                      <TableCell>
                        <div className='max-w-md truncate font-medium'>
                          {d.mensagem || (
                            <span className='text-muted-foreground'>
                              (sem texto)
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <EstadoBadge estado={d.estado} />
                      </TableCell>
                      <TableCell className='text-end text-muted-foreground'>
                        <ProgressoCell disparoId={d.disparoId} />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>
    </>
  )
}
