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
import { ForceDialog } from './force-dialog'
import { createClientWithKey } from './idempotency-client'
import {
  pasteStatusInfo,
  linkStatusInfo,
  jobStateInfo,
  campaignStatusInfo,
} from './status'

// Minimal shape used by the Sheet (status + name + template/coupon). The real
// `get` returns much more (groups, window, preview…), but re-anchoring only needs
// what the UI reads — avoids tRPC inference's `() => never` without recreating the type.
type CampaignDetail = {
  name: string
  status: string
  template: { name: string } | null
  coupon: { code: string } | null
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

// Per-line report of the last paste (kept in local session memory).
type PasteLine = {
  link: string
  status: string
  productId?: string
  firedGroups?: number
  reason?: string
}

// ── Panel: PASTE LINKS (campaign.links → per-line report) ─────────────────────
function PasteLinksPanel({ campaignId }: { campaignId: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [text, setText] = useState('')
  const [report, setReport] = useState<PasteLine[] | null>(null)

  const paste = useMutation(
    trpc.campaigns.links.mutationOptions({
      onSuccess: (res) => {
        setReport(res.resultPerLine)
        setText('')
        const ok = res.resultPerLine.filter(
          (l) => l.status === 'valid'
        ).length
        toast.success(
          ok > 0
            ? `${ok} de ${res.resultPerLine.length} link(s) disparado(s)`
            : 'Nenhum link pôde ser disparado'
        )
        // the per-group log changes when links resolve → revalidate.
        void queryClient.invalidateQueries({
          queryKey: trpc.campaigns.log.queryKey({ id: campaignId }),
        })
      },
      onError: (e) => {
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível processar os links'
        )
      },
    })
  )

  // 1 link per line; ignores blank lines.
  const links = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  function submit() {
    if (links.length === 0) return
    paste.mutate({ id: campaignId, links })
  }

  return (
    <div className='space-y-3'>
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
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
          disabled={links.length === 0 || paste.isPending}
          onClick={submit}
        >
          {paste.isPending ? (
            <Loader2 className='animate-spin' />
          ) : (
            <ClipboardPaste />
          )}
          {paste.isPending ? 'Processando…' : 'Colar e disparar'}
        </Button>
      </div>

      {/* per-line report (3 outcomes) */}
      {report && report.length > 0 ? (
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
              {report.map((l, i) => (
                <TableRow key={`${l.link}-${i}`}>
                  <TableCell>
                    <div className='max-w-[16rem] truncate text-xs'>
                      {l.link}
                    </div>
                    {l.reason ? (
                      <div className='text-xs text-muted-foreground'>
                        {l.reason}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <DotBadge info={pasteStatusInfo[l.status]} raw={l.status} />
                  </TableCell>
                  <TableCell className='text-end tabular-nums text-muted-foreground'>
                    {l.firedGroups ?? '—'}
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

// ── Tab: LOG by group/link (campaign.log) ─────────────────────────────────────
function LogTab({ campaignId }: { campaignId: string }) {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.log.queryOptions({ id: campaignId })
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
                  {l.reason ? (
                    <div className='text-xs text-muted-foreground'>
                      {l.reason}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>
                  <DotBadge info={linkStatusInfo[l.status]} raw={l.status} />
                </TableCell>
                <TableCell className='text-end tabular-nums text-muted-foreground'>
                  {l.terminalGroups}/{l.expectedGroups}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  )
}

// ── Tab: BATCHES + REVERT (campaign.batches / campaign.revert) ────────────────
function BatchesTab({ campaignId }: { campaignId: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.batches.queryOptions({ id: campaignId })
  )
  const batches = data?.items ?? []

  // revert = externalEffectProcedure → needs an Idempotency-Key. Idempotent per
  // batch_id on the server, so we fix the key = batchId (safe re-fire).
  const revert = useMutation({
    mutationFn: async (batchId: string) => {
      const client = createClientWithKey(batchId)
      return client.campaigns.revert.mutate({ batchId })
    },
    onSuccess: () => {
      toast.success('Reversão disparada', {
        description: 'O lote foi acionado para revogação.',
      })
      void queryClient.invalidateQueries({
        queryKey: trpc.campaigns.batches.queryKey({ id: campaignId }),
      })
      void queryClient.invalidateQueries({
        queryKey: trpc.campaigns.log.queryKey({ id: campaignId }),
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

  const revertibles = batches.filter((l) => l.revertible)
  if (revertibles.length === 0) {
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
      {revertibles.map((batch) => (
        <div
          key={batch.batchId}
          className='space-y-3 rounded-md border p-3'
        >
          <div className='flex flex-wrap items-center gap-2'>
            {Object.entries(batch.perState).map(([state, n]) => (
              <span key={state} className='inline-flex items-center gap-1'>
                <DotBadge info={jobStateInfo[state]} raw={state} />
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
              disabled={revert.isPending}
              onClick={() => revert.mutate(batch.batchId)}
            >
              {revert.isPending ? (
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

// ── Campaign DETAIL Sheet ─────────────────────────────────────────────────────
export function CampaignDetailSheet({
  campaignId,
  open,
  onOpenChange,
}: {
  campaignId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  // identity `select` re-anchors the type: without it, tRPC inference yields
  // `() => never` for this procedure (same pattern as shopee.get).
  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.get.queryOptions(
      { id: campaignId ?? '' },
      {
        enabled: open && !!campaignId,
        select: (d): CampaignDetail => d as unknown as CampaignDetail,
      }
    )
  )

  function invalidate() {
    void queryClient.invalidateQueries({
      queryKey: trpc.campaigns.list.queryKey(),
    })
    if (campaignId) {
      void queryClient.invalidateQueries({
        queryKey: trpc.campaigns.get.queryKey({ id: campaignId }),
      })
    }
  }

  const pause = useMutation(
    trpc.campaigns.pause.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha pausada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível pausar'),
    })
  )

  const resume = useMutation(
    trpc.campaigns.resume.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha retomada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível retomar'),
    })
  )

  const status = data?.status ?? 'draft'
  const active = status === 'active'

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className='flex w-full flex-col gap-0 overflow-y-auto sm:max-w-xl'>
        <SheetHeader>
          <SheetTitle className='flex items-center gap-2'>
            {isLoading ? (
              <Skeleton className='h-6 w-40' />
            ) : (
              <>
                <span className='truncate'>{data?.name ?? 'Campanha'}</span>
                <DotBadge info={campaignStatusInfo[status]} raw={status} />
              </>
            )}
          </SheetTitle>
          <SheetDescription>
            {data?.template?.name
              ? `Template: ${data.template.name}`
              : 'Sem template'}
            {data?.coupon?.code ? ` · Cupom: ${data.coupon.code}` : ''}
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
            {/* ── Lifecycle actions ── */}
            <div className='flex flex-wrap gap-2'>
              {active ? (
                <Button
                  variant='outline'
                  size='sm'
                  disabled={!campaignId || pause.isPending}
                  onClick={() => campaignId && pause.mutate({ id: campaignId })}
                >
                  <Pause />
                  Pausar
                </Button>
              ) : (
                <Button
                  variant='outline'
                  size='sm'
                  disabled={
                    !campaignId ||
                    resume.isPending ||
                    status === 'archived'
                  }
                  onClick={() =>
                    campaignId && resume.mutate({ id: campaignId })
                  }
                >
                  <Play />
                  Retomar
                </Button>
              )}
              {campaignId ? <ForceDialog campaignId={campaignId} /> : null}
            </div>

            {/* ── Tabs: Paste links / Log / Batches ── */}
            {campaignId ? (
              <Tabs defaultValue='colar'>
                <TabsList>
                  <TabsTrigger value='colar'>Colar links</TabsTrigger>
                  <TabsTrigger value='log'>Log</TabsTrigger>
                  <TabsTrigger value='lotes'>Reverter</TabsTrigger>
                </TabsList>
                <TabsContent value='colar' className='mt-4'>
                  <PasteLinksPanel campaignId={campaignId} />
                </TabsContent>
                <TabsContent value='log' className='mt-4'>
                  <LogTab campaignId={campaignId} />
                </TabsContent>
                <TabsContent value='lotes' className='mt-4'>
                  <BatchesTab campaignId={campaignId} />
                </TabsContent>
              </Tabs>
            ) : null}
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
