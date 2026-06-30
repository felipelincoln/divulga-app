import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Archive,
  Clock,
  MoreHorizontal,
  Pause,
  Play,
  Tag,
  Users,
} from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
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
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { type CampaignRow, formatInterval, formatWindow } from '../data/types'
import { StatusBadge } from './atoms'

// "hoje 14:30" / "amanhã 09:00" / "12/07 14:30" from an ISO instant in the user's tz.
function formatNextDispatch(iso: string): string {
  const d = new Date(iso)
  const now = new Date()
  const hhmm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay(d, now)) return `hoje ${hhmm}`
  if (sameDay(d, tomorrow)) return `amanhã ${hhmm}`
  const dm = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
  return `${dm} ${hhmm}`
}

function NextDispatch({ id, active }: { id: string; active: boolean }) {
  const trpc = useTRPC()
  const { data, isLoading } = useQuery(
    trpc.campaigns.nextDispatches.queryOptions(
      { id, count: 1 },
      { enabled: active }
    )
  )
  if (!active) {
    return <span className='text-muted-foreground/70'>pausada</span>
  }
  if (isLoading) return <span className='text-muted-foreground/70'>…</span>
  const next = (data as string[] | undefined)?.[0]
  return (
    <span className='text-foreground'>
      {next ? formatNextDispatch(next) : 'sem janela ativa'}
    </span>
  )
}

export function CampaignCard({
  campaign,
  onOpen,
}: {
  campaign: CampaignRow
  onOpen: (id: string) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirmArchive, setConfirmArchive] = useState(false)
  const active = campaign.status === 'active'

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.campaigns.list.queryKey() })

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
  const archive = useMutation(
    trpc.campaigns.archive.mutationOptions({
      onSuccess: () => {
        toast.success('Campanha arquivada')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível arquivar'),
    })
  )
  const pending = pause.isPending || resume.isPending

  return (
    <>
      {/* role=button (not a <button>) so the actions dropdown's own <button> isn't
          nested inside a button — invalid HTML / hydration error. */}
      <div
        role='button'
        tabIndex={0}
        onClick={() => onOpen(campaign.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onOpen(campaign.id)
          }
        }}
        className='flex cursor-pointer flex-col gap-2 rounded-lg border bg-card p-4 text-start transition-colors hover:border-border hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
      >
        {/* name + status + actions */}
        <div className='flex items-start justify-between gap-2'>
          <span className='line-clamp-1 font-medium'>{campaign.name}</span>
          <div className='flex shrink-0 items-center gap-1'>
            <StatusBadge status={campaign.status} />
            <span onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant='ghost'
                    size='icon'
                    className='size-7 text-muted-foreground'
                  >
                    <MoreHorizontal className='size-4' />
                    <span className='sr-only'>Ações</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end' className='w-44'>
                  {active ? (
                    <DropdownMenuItem
                      disabled={pending}
                      onClick={() => pause.mutate({ id: campaign.id })}
                    >
                      <Pause className='size-3.5 text-muted-foreground' />
                      Pausar
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      disabled={pending || campaign.status === 'archived'}
                      onClick={() => resume.mutate({ id: campaign.id })}
                    >
                      <Play className='size-3.5 text-emerald-500' />
                      Retomar
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onClick={() => onOpen(campaign.id)}>
                    Ver detalhes
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant='destructive'
                    onClick={() => setConfirmArchive(true)}
                  >
                    <Archive className='size-3.5' />
                    Arquivar
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          </div>
        </div>

        {/* cadence + window */}
        <div className='space-y-0.5 text-sm text-muted-foreground'>
          <div className='flex items-center gap-1.5'>
            <Clock className='size-3.5 shrink-0' />
            {formatInterval(campaign.intervalMs, campaign.intervalUnit)}
          </div>
          <div className='ps-[1.25rem] text-xs'>
            {formatWindow(campaign.window, campaign.daysOfWeek)}
          </div>
        </div>

        {/* counters */}
        <div className='flex items-center gap-4 text-sm text-muted-foreground'>
          <span className='flex items-center gap-1.5'>
            <Users className='size-3.5' />
            {campaign._count?.groups ?? 0} grupos
          </span>
          <span className='flex items-center gap-1.5'>
            <Tag className='size-3.5' />
            {campaign._count?.couponV2s ?? 0} cupons
          </span>
        </div>

        {/* next dispatch */}
        <div className='mt-1 border-t pt-2 text-xs text-muted-foreground'>
          próximo disparo: <NextDispatch id={campaign.id} active={active} />
        </div>
      </div>

      <AlertDialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar “{campaign.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              A campanha sai da lista e para de disparar. Os envios já feitos não
              são afetados — o arquivamento não exclui os dados.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => archive.mutate({ id: campaign.id })}>
              Arquivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
