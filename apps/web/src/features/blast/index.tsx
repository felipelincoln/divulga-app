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
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

// blast.create is an externalEffectProcedure: the server REQUIRES the
// `Idempotency-Key` header (= blast_id) — generated ON THE CLIENT before the 1st
// POST. The global trpcClient (src/lib/trpc.ts) doesn't inject this header, so
// here we create an ephemeral per-blast client with the key fixed in the
// httpBatchLink. Real idempotency (effect dedup) is guaranteed in the server domain.
function createClientWithKey(idempotencyKey: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: '/trpc',
        headers: () => ({ 'Idempotency-Key': idempotencyKey }),
      }),
    ],
  })
}

// aggregated blast state → PT-BR label + status-dot color.
const stateInfo: Record<string, { label: string; dot: string }> = {
  sending: { label: 'Enviando', dot: 'bg-amber-500' },
  completed: { label: 'Concluído', dot: 'bg-green-500' },
  partial: { label: 'Parcial', dot: 'bg-amber-500' },
  failed: { label: 'Falhou', dot: 'bg-red-500' },
}

function StateBadge({ state }: { state: string }) {
  const info = stateInfo[state] ?? { label: state, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// N/M cell: fetches the aggregated per-blast status (trpc.blast.get) and shows
// the progress { n, m }. Discreet loading via "—".
function ProgressCell({ blastId }: { blastId: string }) {
  const trpc = useTRPC()
  const { data, isLoading } = useQuery(
    trpc.blast.get.queryOptions({ blastId })
  )
  if (isLoading || !data) {
    return <span className='text-muted-foreground'>—</span>
  }
  return (
    <span className='tabular-nums'>
      {data.progress.n}/{data.progress.m}
    </span>
  )
}

export function QuickBlast() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [message, setMessage] = useState('')
  const [selected, setSelected] = useState<string[]>([])

  // ── Groups (multiselect) — reconciled global view (groups.list) ─────────────
  const {
    data: groupsData,
    isLoading: groupsLoading,
    isError: groupsError,
    error: groupsErr,
  } = useQuery(trpc.groups.list.queryOptions({}))
  const groups = groupsData?.items ?? []

  // ── Recent history (blast.list → { items, nextCursor }) ─────────────────────
  const {
    data: histData,
    isLoading: histLoading,
    isError: histError,
    error: histErr,
  } = useQuery(trpc.blast.list.queryOptions({}))
  const history = histData?.items ?? []

  // ── Blast now — generates blast_id (= Idempotency-Key) on the client ────────
  const blast = useMutation({
    mutationFn: async (vars: { message: string; groupIds: string[] }) => {
      const blastId = crypto.randomUUID()
      const client = createClientWithKey(blastId)
      return client.blast.create.mutate(vars)
    },
    onSuccess: (res) => {
      toast.success('Disparo enviado!', {
        description: `${res.accepted} de ${res.totalGroups} grupos aceitos.`,
      })
      setMessage('')
      setSelected([])
      void queryClient.invalidateQueries({
        queryKey: trpc.blast.list.queryKey(),
      })
    },
    onError: (err) => {
      toast.error('Não foi possível disparar', {
        description: err instanceof Error ? err.message : 'Tente novamente.',
      })
    },
  })

  function toggle(groupId: string) {
    setSelected((current) =>
      current.includes(groupId)
        ? current.filter((g) => g !== groupId)
        : [...current, groupId]
    )
  }

  const messageEmpty = message.trim().length === 0
  const canBlast =
    !messageEmpty && selected.length > 0 && !blast.isPending

  function handleBlast() {
    if (messageEmpty) {
      toast.error('Escreva uma mensagem antes de disparar.')
      return
    }
    if (selected.length === 0) return
    blast.mutate({ message: message.trim(), groupIds: selected })
  }

  return (
    <>
      <Header>
        <Search />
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
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder='Ex: Em 10 minutos começam os cupons do dia, fica ligado!'
              />
              {messageEmpty && (
                <p className='text-xs text-muted-foreground'>
                  A mensagem não pode ficar vazia.
                </p>
              )}
            </div>

            <div className='space-y-3'>
              <Label>Grupos</Label>

              {groupsError ? (
                <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-10 text-center'>
                  <AlertCircle className='size-7 text-destructive' />
                  <p className='text-sm font-medium'>
                    Não foi possível carregar os grupos
                  </p>
                  <p className='max-w-sm text-xs text-muted-foreground'>
                    {groupsErr instanceof Error
                      ? groupsErr.message
                      : 'Tente novamente.'}
                  </p>
                </div>
              ) : groupsLoading ? (
                <div className='grid gap-3 sm:grid-cols-2'>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <Skeleton key={i} className='h-5 w-40' />
                  ))}
                </div>
              ) : groups.length === 0 ? (
                <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-10 text-center'>
                  <Users className='size-7 text-muted-foreground' />
                  <p className='text-sm font-medium'>Nenhum grupo disponível</p>
                  <p className='max-w-sm text-xs text-muted-foreground'>
                    Conecte um chip e rode o discovery para enxergar seus grupos.
                  </p>
                </div>
              ) : (
                <div className='grid gap-3 sm:grid-cols-2'>
                  {groups.map((group) => (
                    <div key={group.id} className='flex items-center gap-2'>
                      <Checkbox
                        id={group.id}
                        checked={selected.includes(group.id)}
                        onCheckedChange={() => toggle(group.id)}
                      />
                      <Label htmlFor={group.id} className='font-normal'>
                        {group.subject ?? group.jid}
                      </Label>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className='flex items-center justify-between border-t pt-4'>
              <span className='text-sm text-muted-foreground'>
                {selected.length} grupos selecionados
              </span>
              <Button disabled={!canBlast} onClick={handleBlast}>
                <Send />
                {blast.isPending ? 'Disparando…' : 'Disparar agora'}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* ===== Recent history ===== */}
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
                ) : history.length === 0 ? (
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
                  history.map((d) => (
                    <TableRow key={d.blastId}>
                      <TableCell>
                        <div className='max-w-md truncate font-medium'>
                          {d.message || (
                            <span className='text-muted-foreground'>
                              (sem texto)
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <StateBadge state={d.state} />
                      </TableCell>
                      <TableCell className='text-end text-muted-foreground'>
                        <ProgressCell blastId={d.blastId} />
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
