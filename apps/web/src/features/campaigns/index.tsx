import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  Archive,
  Megaphone,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
} from 'lucide-react'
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
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { CampaignDetailSheet } from './campaign-detail'
import { NewCampaignDialog } from './campaign-form'
import { campaignStatusInfo } from './status'

function StatusBadge({ status }: { status: string }) {
  const info =
    campaignStatusInfo[status] ?? { label: status, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// ── Table row + actions (open detail / pause / resume / archive) ──────────────
function CampaignRow({
  campaign,
  onOpen,
}: {
  campaign: { id: string; name: string; status: string }
  onOpen: (id: string) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirmArchive, setConfirmArchive] = useState(false)

  function invalidate() {
    void queryClient.invalidateQueries({
      queryKey: trpc.campaigns.list.queryKey(),
    })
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
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível retomar'
        ),
    })
  )
  const archive = useMutation(
    trpc.campaigns.archive.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha arquivada')
        invalidate()
      },
      onError: (e) =>
        toast.error(
          e instanceof Error ? e.message : 'Não foi possível arquivar'
        ),
    })
  )

  const active = campaign.status === 'active'

  return (
    <>
      <TableRow
        className='cursor-pointer'
        onClick={() => onOpen(campaign.id)}
      >
        <TableCell>
          <div className='font-medium'>{campaign.name}</div>
        </TableCell>
        <TableCell>
          <StatusBadge status={campaign.status} />
        </TableCell>
        <TableCell className='text-end' onClick={(e) => e.stopPropagation()}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant='ghost' size='icon' className='size-8'>
                <MoreHorizontal />
                <span className='sr-only'>Ações</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end'>
              {active ? (
                <DropdownMenuItem
                  onClick={() => pause.mutate({ id: campaign.id })}
                >
                  <Pause />
                  Pausar
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  disabled={campaign.status === 'archived'}
                  onClick={() => resume.mutate({ id: campaign.id })}
                >
                  <Play />
                  Retomar
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant='destructive'
                onClick={() => setConfirmArchive(true)}
              >
                <Archive />
                Arquivar
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </TableCell>
      </TableRow>

      <AlertDialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar campanha?</AlertDialogTitle>
            <AlertDialogDescription>
              A campanha “{campaign.name}” deixa de aparecer na lista. Os envios
              já feitos não são afetados. Esta ação não exclui os dados.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => archive.mutate({ id: campaign.id })}
            >
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function Campaigns() {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.list.queryOptions({})
  )
  const items = data?.items ?? []

  // Detail opens in a Sheet (keeps the routeTree intact — no new route).
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)

  function openDetail(id: string) {
    setDetailId(id)
    setDetailOpen(true)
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
          <h1 className='text-2xl font-bold tracking-tight'>Campanhas</h1>
          <NewCampaignDialog
            trigger={
              <Button>
                <Plus />
                Nova campanha
              </Button>
            }
          />
        </div>

        {isError ? (
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar as campanhas
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {error instanceof Error ? error.message : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='rounded-md border'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Campanha</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className='w-12 text-end'>
                    <span className='sr-only'>Ações</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-48' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-20 rounded-full' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-12' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <Megaphone className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            Nenhuma campanha ainda
                          </p>
                          <p className='text-xs text-muted-foreground'>
                            Crie sua primeira campanha para começar a divulgar.
                          </p>
                        </div>
                        <NewCampaignDialog
                          trigger={
                            <Button>
                              <Plus />
                              Nova campanha
                            </Button>
                          }
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((c) => (
                    <CampaignRow
                      key={c.id}
                      campaign={{ id: c.id, name: c.name, status: c.status }}
                      onOpen={openDetail}
                    />
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>

      <CampaignDetailSheet
        campaignId={detailId}
        open={detailOpen}
        onOpenChange={setDetailOpen}
      />
    </>
  )
}
