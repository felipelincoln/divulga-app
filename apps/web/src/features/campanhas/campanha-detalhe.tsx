import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ClipboardPaste,
  Inbox,
  Loader2,
  Pause,
  Play,
  Undo2,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { ForcarDialog } from './forcar-dialog'
import { criarClienteComChave } from './idempotency-client'
import {
  colagemStatusInfo,
  linkStatusInfo,
  pedidoEstadoInfo,
  statusCampanhaInfo,
} from './status'

// Forma mínima usada pelo Sheet (status + nome + template/cupom). O `get` real
// traz muito mais (grupos, janela, preview…), mas o reanchoramento só precisa do
// que a UI lê — evita o `() => never` da inferência do tRPC sem recriar o type.
type CampanhaDetalhe = {
  nome: string
  status: string
  template: { nome: string } | null
  cupom: { codigo: string } | null
}

function DotBadge({
  info,
  raw,
}: {
  info?: { label: string; dot: string }
  raw: string
}) {
  const resolved = info ?? { label: raw, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', resolved.dot)} />
      {resolved.label}
    </Badge>
  )
}

// Relatório por linha da última colagem (mantido em memória local da sessão).
type ColagemLinha = {
  link: string
  status: string
  produtoId?: string
  gruposDisparados?: number
  motivo?: string
}

// ── Painel: COLAR LINKS (campanha.links → relatório por linha) ────────────────
function ColarLinksPanel({ campanhaId }: { campanhaId: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [texto, setTexto] = useState('')
  const [relatorio, setRelatorio] = useState<ColagemLinha[] | null>(null)

  const colar = useMutation(
    trpc.campanhas.links.mutationOptions({
      onSuccess: (res) => {
        setRelatorio(res.resultadoPorLinha)
        setTexto('')
        const ok = res.resultadoPorLinha.filter(
          (l) => l.status === 'valido'
        ).length
        toast.success(
          ok > 0
            ? `${ok} de ${res.resultadoPorLinha.length} link(s) disparado(s)`
            : 'Nenhum link pôde ser disparado'
        )
        // o log por grupo muda quando links resolvem → revalida.
        void queryClient.invalidateQueries({
          queryKey: trpc.campanhas.log.queryKey({ id: campanhaId }),
        })
      },
      onError: (e) => {
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível processar os links'
        )
      },
    })
  )

  // 1 link por linha; ignora linhas em branco.
  const links = texto
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  function submit() {
    if (links.length === 0) return
    colar.mutate({ id: campanhaId, links })
  }

  return (
    <div className='space-y-3'>
      <Textarea
        value={texto}
        onChange={(e) => setTexto(e.target.value)}
        placeholder={'Cole um ou mais links de produto (um por linha)…'}
        rows={4}
      />
      <div className='flex items-center justify-between'>
        <span className='text-xs text-muted-foreground'>
          {links.length > 0
            ? `${links.length} link(s) prontos`
            : 'Um link por linha'}
        </span>
        <Button
          size='sm'
          disabled={links.length === 0 || colar.isPending}
          onClick={submit}
        >
          {colar.isPending ? (
            <Loader2 className='animate-spin' />
          ) : (
            <ClipboardPaste />
          )}
          {colar.isPending ? 'Processando…' : 'Colar e disparar'}
        </Button>
      </div>

      {/* relatório por linha (3 desfechos) */}
      {relatorio && relatorio.length > 0 ? (
        <div className='rounded-md border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Link</TableHead>
                <TableHead>Desfecho</TableHead>
                <TableHead className='text-end'>Grupos</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {relatorio.map((l, i) => (
                <TableRow key={`${l.link}-${i}`}>
                  <TableCell>
                    <div className='max-w-[16rem] truncate text-xs'>
                      {l.link}
                    </div>
                    {l.motivo ? (
                      <div className='text-xs text-muted-foreground'>
                        {l.motivo}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <DotBadge info={colagemStatusInfo[l.status]} raw={l.status} />
                  </TableCell>
                  <TableCell className='text-end tabular-nums text-muted-foreground'>
                    {l.gruposDisparados ?? '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </div>
  )
}

// ── Aba: LOG por grupo/link (campanha.log) ────────────────────────────────────
function LogTab({ campanhaId }: { campanhaId: string }) {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campanhas.log.queryOptions({ id: campanhaId })
  )
  const items = data?.items ?? []

  if (isError) {
    return (
      <div className='flex flex-col items-center gap-2 rounded-md border border-dashed py-10 text-center'>
        <AlertCircle className='size-6 text-destructive' />
        <p className='text-sm font-medium'>Não foi possível carregar o log</p>
        <p className='max-w-xs text-xs text-muted-foreground'>
          {error instanceof Error ? error.message : 'Tente novamente.'}
        </p>
      </div>
    )
  }

  return (
    <div className='rounded-md border'>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Link</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className='text-end'>Cobertura</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {isLoading ? (
            Array.from({ length: 4 }).map((_, i) => (
              <TableRow key={i}>
                <TableCell>
                  <Skeleton className='h-4 w-44' />
                </TableCell>
                <TableCell>
                  <Skeleton className='h-5 w-24 rounded-full' />
                </TableCell>
                <TableCell className='text-end'>
                  <Skeleton className='ms-auto h-4 w-10' />
                </TableCell>
              </TableRow>
            ))
          ) : items.length === 0 ? (
            <TableRow>
              <TableCell colSpan={3} className='py-10'>
                <div className='flex flex-col items-center gap-2 text-center'>
                  <Inbox className='size-6 text-muted-foreground' />
                  <p className='text-sm font-medium'>Nenhum link registrado</p>
                  <p className='text-xs text-muted-foreground'>
                    Cole links na aba ao lado para começar a divulgar.
                  </p>
                </div>
              </TableCell>
            </TableRow>
          ) : (
            items.map((l) => (
              <TableRow key={l.linkId}>
                <TableCell>
                  <div className='max-w-[16rem] truncate text-xs'>{l.link}</div>
                  {l.motivo ? (
                    <div className='text-xs text-muted-foreground'>
                      {l.motivo}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>
                  <DotBadge info={linkStatusInfo[l.status]} raw={l.status} />
                </TableCell>
                <TableCell className='text-end tabular-nums text-muted-foreground'>
                  {l.gruposTerminais}/{l.gruposEsperados}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  )
}

// ── Aba: LOTES + REVERTER (campanha.lotes / campanha.reverter) ────────────────
function LotesTab({ campanhaId }: { campanhaId: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campanhas.lotes.queryOptions({ id: campanhaId })
  )
  const lotes = data?.items ?? []

  // reverter = efeitoExternoProcedure → precisa de Idempotency-Key. Idempotente
  // por batch_id no servidor, então fixamos a chave = batchId (re-disparo seguro).
  const reverter = useMutation({
    mutationFn: async (batchId: string) => {
      const client = criarClienteComChave(batchId)
      return client.campanhas.reverter.mutate({ batchId })
    },
    onSuccess: () => {
      toast.success('Reversão disparada', {
        description: 'O lote foi acionado para revogação.',
      })
      void queryClient.invalidateQueries({
        queryKey: trpc.campanhas.lotes.queryKey({ id: campanhaId }),
      })
      void queryClient.invalidateQueries({
        queryKey: trpc.campanhas.log.queryKey({ id: campanhaId }),
      })
    },
    onError: (e) => {
      toast.error(
        e instanceof Error ? e.message : 'Não foi possível reverter o lote'
      )
    },
  })

  if (isError) {
    return (
      <div className='flex flex-col items-center gap-2 rounded-md border border-dashed py-10 text-center'>
        <AlertCircle className='size-6 text-destructive' />
        <p className='text-sm font-medium'>Não foi possível carregar os lotes</p>
        <p className='max-w-xs text-xs text-muted-foreground'>
          {error instanceof Error ? error.message : 'Tente novamente.'}
        </p>
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className='space-y-2'>
        {Array.from({ length: 2 }).map((_, i) => (
          <Skeleton key={i} className='h-20 w-full rounded-md' />
        ))}
      </div>
    )
  }

  const revertiveis = lotes.filter((l) => l.revertivel)
  if (revertiveis.length === 0) {
    return (
      <div className='flex flex-col items-center gap-2 rounded-md border border-dashed py-10 text-center'>
        <Undo2 className='size-6 text-muted-foreground' />
        <p className='text-sm font-medium'>Nada a reverter</p>
        <p className='max-w-xs text-xs text-muted-foreground'>
          Não há lote com pedidos pendentes ou entregues passíveis de reversão.
        </p>
      </div>
    )
  }

  return (
    <div className='space-y-3'>
      {revertiveis.map((lote) => (
        <div
          key={lote.batchId}
          className='space-y-3 rounded-md border p-3'
        >
          <div className='flex flex-wrap items-center gap-2'>
            {Object.entries(lote.porEstado).map(([estado, n]) => (
              <span key={estado} className='inline-flex items-center gap-1'>
                <DotBadge info={pedidoEstadoInfo[estado]} raw={estado} />
                <span className='text-xs tabular-nums text-muted-foreground'>
                  {n as number}
                </span>
              </span>
            ))}
          </div>
          <div className='flex items-center justify-between border-t pt-3'>
            <p className='text-xs text-muted-foreground'>
              Reverter cancela o que não saiu e tenta apagar o já enviado
              (best-effort).
            </p>
            <Button
              variant='destructive'
              size='sm'
              disabled={reverter.isPending}
              onClick={() => reverter.mutate(lote.batchId)}
            >
              {reverter.isPending ? (
                <Loader2 className='animate-spin' />
              ) : (
                <Undo2 />
              )}
              Reverter lote
            </Button>
          </div>
        </div>
      ))}
    </div>
  )
}

// ── Sheet de DETALHE da campanha ──────────────────────────────────────────────
export function CampanhaDetalheSheet({
  campanhaId,
  open,
  onOpenChange,
}: {
  campanhaId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  // `select` identidade reancora o tipo: sem isto, a inferência do tRPC entrega
  // `() => never` p/ este procedure (mesmo padrão de shopee.get).
  const { data, isLoading, isError, error } = useQuery(
    trpc.campanhas.get.queryOptions(
      { id: campanhaId ?? '' },
      {
        enabled: open && !!campanhaId,
        select: (d): CampanhaDetalhe => d as unknown as CampanhaDetalhe,
      }
    )
  )

  function invalidate() {
    void queryClient.invalidateQueries({
      queryKey: trpc.campanhas.list.queryKey(),
    })
    if (campanhaId) {
      void queryClient.invalidateQueries({
        queryKey: trpc.campanhas.get.queryKey({ id: campanhaId }),
      })
    }
  }

  const pausar = useMutation(
    trpc.campanhas.pause.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha pausada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível pausar'),
    })
  )

  const retomar = useMutation(
    trpc.campanhas.resume.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha retomada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível retomar'),
    })
  )

  const status = data?.status ?? 'rascunho'
  const ativa = status === 'ativa'

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className='flex w-full flex-col gap-0 overflow-y-auto sm:max-w-xl'>
        <SheetHeader>
          <SheetTitle className='flex items-center gap-2'>
            {isLoading ? (
              <Skeleton className='h-6 w-40' />
            ) : (
              <>
                <span className='truncate'>{data?.nome ?? 'Campanha'}</span>
                <DotBadge info={statusCampanhaInfo[status]} raw={status} />
              </>
            )}
          </SheetTitle>
          <SheetDescription>
            {data?.template?.nome
              ? `Template: ${data.template.nome}`
              : 'Sem template'}
            {data?.cupom?.codigo ? ` · Cupom: ${data.cupom.codigo}` : ''}
          </SheetDescription>
        </SheetHeader>

        {isError ? (
          <div className='flex flex-col items-center gap-2 px-4 py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar a campanha
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='space-y-6 px-4 pb-6'>
            {/* ── Ações de ciclo ── */}
            <div className='flex flex-wrap gap-2'>
              {ativa ? (
                <Button
                  variant='outline'
                  size='sm'
                  disabled={!campanhaId || pausar.isPending}
                  onClick={() => campanhaId && pausar.mutate({ id: campanhaId })}
                >
                  <Pause />
                  Pausar
                </Button>
              ) : (
                <Button
                  variant='outline'
                  size='sm'
                  disabled={
                    !campanhaId ||
                    retomar.isPending ||
                    status === 'arquivada'
                  }
                  onClick={() =>
                    campanhaId && retomar.mutate({ id: campanhaId })
                  }
                >
                  <Play />
                  Retomar
                </Button>
              )}
              {campanhaId ? <ForcarDialog campanhaId={campanhaId} /> : null}
            </div>

            {/* ── Tabs: Colar links / Log / Lotes ── */}
            {campanhaId ? (
              <Tabs defaultValue='colar'>
                <TabsList>
                  <TabsTrigger value='colar'>Colar links</TabsTrigger>
                  <TabsTrigger value='log'>Log</TabsTrigger>
                  <TabsTrigger value='lotes'>Reverter</TabsTrigger>
                </TabsList>
                <TabsContent value='colar' className='mt-4'>
                  <ColarLinksPanel campanhaId={campanhaId} />
                </TabsContent>
                <TabsContent value='log' className='mt-4'>
                  <LogTab campanhaId={campanhaId} />
                </TabsContent>
                <TabsContent value='lotes' className='mt-4'>
                  <LotesTab campanhaId={campanhaId} />
                </TabsContent>
              </Tabs>
            ) : null}
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
