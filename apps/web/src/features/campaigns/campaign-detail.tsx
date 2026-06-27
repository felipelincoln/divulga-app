import { useState } from 'react'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { AlertCircle, Inbox, Loader2, Pause, Pencil, Play, Undo2, Zap } from 'lucide-react'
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
import { EditCampaignDialog, type EditableCampaign } from './campaign-form'
import { createClientWithKey } from './idempotency-client'
import { campaignStatusInfo, jobStateInfo } from './status'

// Full campaign shape from campaigns.get (raw Prisma row + groups + coupon). The
// tRPC inference degrades to `() => never` for this procedure, so we re-anchor
// the type with an identity `select` (same pattern as shopee.get).
type CampaignDetail = EditableCampaign & {
  status: string
  coupon: { code: string } | null
}

// One per-dispatch row from campaigns.dispatches.
type DispatchRow = {
  linkStatusId: string
  rawLink: string
  groupId: string
  groupSubject: string
  jobId: string | null
  state: string | null
  messageId: string | null
  chipId: string | null
  action: 'revert' | 'force' | 'none'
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

// ── Per-row action cell (revert / force / none) ───────────────────────────────
function DispatchAction({
  campaignId,
  row,
  onDone,
}: {
  campaignId: string
  row: DispatchRow
  onDone: () => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  function invalidateDispatches() {
    // infiniteQueryKey (not queryKey) — campaigns.dispatches is an INFINITE query;
    // queryKey's {type:'query'} wouldn't match the {type:'infinite'} cache entry,
    // so force/revert didn't refresh the thread without a manual reload.
    void queryClient.invalidateQueries({
      queryKey: trpc.campaigns.dispatches.infiniteQueryKey({ campaignId }),
    })
    onDone()
  }

  // revertDispatch / forceDispatch are externalEffectProcedure → require the
  // Idempotency-Key header. We use a per-action ephemeral client (idempotency
  // dedup is enforced server-side; re-firing the same key is a safe no-op).
  const revert = useMutation({
    mutationFn: async (jobId: string) => {
      const client = createClientWithKey(crypto.randomUUID())
      return client.campaigns.revertDispatch.mutate({ jobId })
    },
    onSuccess: () => {
      toast.success('Disparo revertido')
      invalidateDispatches()
    },
    onError: (e) =>
      toast.error(
        e instanceof Error ? e.message : 'Não foi possível reverter o disparo'
      ),
  })

  const force = useMutation({
    mutationFn: async () => {
      const client = createClientWithKey(crypto.randomUUID())
      return client.campaigns.forceDispatch.mutate({
        campaignId,
        rawLink: row.rawLink,
        groupId: row.groupId,
      })
    },
    onSuccess: () => {
      toast.success('Envio forçado')
      invalidateDispatches()
    },
    onError: (e) =>
      toast.error(
        e instanceof Error ? e.message : 'Não foi possível forçar o envio'
      ),
  })

  if (row.action === 'revert') {
    return (
      <Button
        variant='outline'
        size='sm'
        disabled={!row.jobId || revert.isPending}
        onClick={() => row.jobId && revert.mutate(row.jobId)}
      >
        {revert.isPending ? (
          <Loader2 className='animate-spin' />
        ) : (
          <Undo2 />
        )}
        Reverter
      </Button>
    )
  }

  if (row.action === 'force') {
    return (
      <Button
        variant='outline'
        size='sm'
        disabled={force.isPending}
        onClick={() => force.mutate()}
      >
        {force.isPending ? <Loader2 className='animate-spin' /> : <Zap />}
        Forçar envio
      </Button>
    )
  }

  return <span className='text-xs text-muted-foreground'>—</span>
}

// ── Per-dispatch LOG (campaigns.dispatches, keyset "carregar mais") ───────────
function DispatchLog({ campaignId }: { campaignId: string }) {
  const trpc = useTRPC()

  const { data, isLoading, isError, error, fetchNextPage, hasNextPage, isFetchingNextPage, refetch } =
    useInfiniteQuery(
      trpc.campaigns.dispatches.infiniteQueryOptions(
        { campaignId },
        {
          getNextPageParam: (lastPage: { nextCursor?: string }) =>
            lastPage.nextCursor,
        }
      )
    )

  const rows: DispatchRow[] = (data?.pages ?? []).flatMap(
    (p) => (p as { items: DispatchRow[] }).items
  )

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
    <div className='space-y-3'>
      <div className='rounded-md border'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Link / grupo</TableHead>
              <TableHead>Estado</TableHead>
              <TableHead className='text-end'>Ação</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 4 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <Skeleton className='h-4 w-48' />
                  </TableCell>
                  <TableCell>
                    <Skeleton className='h-5 w-24 rounded-full' />
                  </TableCell>
                  <TableCell className='text-end'>
                    <Skeleton className='ms-auto h-8 w-20' />
                  </TableCell>
                </TableRow>
              ))
            ) : rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className='py-10'>
                  <div className='flex flex-col items-center gap-2 text-center'>
                    <Inbox className='size-6 text-muted-foreground' />
                    <p className='text-sm font-medium'>Nenhum disparo ainda</p>
                    <p className='text-xs text-muted-foreground'>
                      Os disparos aparecem aqui conforme a campanha roda.
                    </p>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r) => (
                <TableRow key={`${r.linkStatusId}-${r.groupId}`}>
                  <TableCell>
                    <div className='max-w-[16rem] truncate text-xs'>
                      {r.rawLink}
                    </div>
                    <div className='truncate text-xs text-muted-foreground'>
                      {r.groupSubject}
                    </div>
                  </TableCell>
                  <TableCell>
                    {r.state ? (
                      <DotBadge info={jobStateInfo[r.state]} raw={r.state} />
                    ) : (
                      <span className='text-xs text-muted-foreground'>—</span>
                    )}
                  </TableCell>
                  <TableCell className='text-end'>
                    <DispatchAction
                      campaignId={campaignId}
                      row={r}
                      onDone={() => void refetch()}
                    />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {hasNextPage ? (
        <div className='flex justify-center'>
          <Button
            variant='outline'
            size='sm'
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
          >
            {isFetchingNextPage ? (
              <Loader2 className='animate-spin' />
            ) : null}
            Carregar mais
          </Button>
        </div>
      ) : null}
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
  const [editOpen, setEditOpen] = useState(false)

  // identity `select` re-anchors the type (tRPC inference yields `() => never`).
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
      <SheetContent className='flex w-full flex-col gap-0 overflow-y-auto sm:max-w-2xl'>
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
            {data?.coupon?.code ? `Cupom: ${data.coupon.code}` : 'Sem cupom'}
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
            {/* ── Lifecycle + edit actions ── */}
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
                    !campaignId || resume.isPending || status === 'archived'
                  }
                  onClick={() =>
                    campaignId && resume.mutate({ id: campaignId })
                  }
                >
                  <Play />
                  Retomar
                </Button>
              )}
              <Button
                variant='outline'
                size='sm'
                disabled={!data}
                onClick={() => setEditOpen(true)}
              >
                <Pencil />
                Editar
              </Button>
            </div>

            {/* ── Per-dispatch log ── */}
            {campaignId ? <DispatchLog campaignId={campaignId} /> : null}
          </div>
        )}
      </SheetContent>

      {data && campaignId ? (
        <EditCampaignDialog
          campaign={{ ...data, id: campaignId }}
          open={editOpen}
          onOpenChange={setEditOpen}
        />
      ) : null}
    </Sheet>
  )
}
