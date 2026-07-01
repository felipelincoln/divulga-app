import { useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Trash2,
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
import {
  Avatar,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarImage,
} from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EditCampaignDialogById } from '../campaign-form'
import { type CampaignRow, formatCadence } from '../data/types'

// Group avatar — the WhatsApp photo (fetched once per group, cached), rendered as a
// bare Avatar (data-slot=avatar) so AvatarGroup's ring/overlap styles apply. Falls
// back to the two-people group icon while loading / when there's no photo.
function GroupPhotoAvatar({ groupId, name }: { groupId: string; name: string }) {
  const trpc = useTRPC()
  const { data } = useQuery(
    trpc.groups.photo.queryOptions(
      { groupId },
      { staleTime: Infinity, gcTime: Infinity, retry: false }
    )
  )
  return (
    <Avatar className='size-8 rounded-full'>
      {data?.url ? <AvatarImage src={data.url} alt={name} /> : null}
      <AvatarFallback className='rounded-full'>
        <Users className='size-1/2 text-muted-foreground' aria-label={name} />
      </AvatarFallback>
    </Avatar>
  )
}

// Stacked exit-group avatars that fit as many as the available width allows, with a
// "+N" overflow bubble for the rest. Measures its own (flex-1) width via a
// ResizeObserver: an avatar is 32px and each extra one overlaps to +24px (-space-x-2);
// when not all fit, reserve one slot for the +N bubble.
const AVATAR_PX = 32
const STEP_PX = 24
function ExitAvatars({ groups }: { groups: { id: string; subject: string }[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const [maxVisible, setMaxVisible] = useState(groups.length)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const compute = () => {
      const w = el.clientWidth
      if (w <= 0) return
      // avatars that fit ALONGSIDE a +N bubble; +1 = capacity with no bubble needed.
      const withBubble = Math.floor((w - AVATAR_PX) / STEP_PX)
      const capacityNoBubble = withBubble + 1
      setMaxVisible(
        groups.length <= capacityNoBubble ? groups.length : Math.max(1, withBubble)
      )
    }
    compute()
    const ro = new ResizeObserver(compute)
    ro.observe(el)
    return () => ro.disconnect()
  }, [groups.length])

  const shown = groups.slice(0, maxVisible)
  const extra = groups.length - shown.length
  return (
    <div ref={ref} className='min-w-0 flex-1'>
      <AvatarGroup>
        {shown.map((g) => (
          <GroupPhotoAvatar key={g.id} groupId={g.id} name={g.subject} />
        ))}
        {extra > 0 ? (
          <AvatarGroupCount className='size-8 text-xs'>+{extra}</AvatarGroupCount>
        ) : null}
      </AvatarGroup>
    </div>
  )
}

// Enabled → pulsating green dot; disabled → static gray dot.
function StatusDot({ enabled }: { enabled: boolean }) {
  if (!enabled) {
    return (
      <span
        className='size-2 shrink-0 rounded-full bg-muted-foreground/60'
        aria-hidden
      />
    )
  }
  return (
    <span className='relative flex size-2 shrink-0' aria-hidden>
      <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-green-500 opacity-75' />
      <span className='relative inline-flex size-2 rounded-full bg-green-500' />
    </span>
  )
}

export function CampaignCard({ campaign }: { campaign: CampaignRow }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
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
        toast.success('Campanha excluída')
        invalidate()
      },
      onError: (e) =>
        toast.error(e instanceof Error ? e.message : 'Não foi possível excluir'),
    })
  )
  const pending = pause.isPending || resume.isPending

  const exitGroups = (campaign.groups ?? []).map((g) => g.group)

  return (
    <>
      <div
        role='button'
        tabIndex={0}
        onClick={() => setEditOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setEditOpen(true)
          }
        }}
        className='flex h-full cursor-pointer flex-col gap-3 rounded-lg border bg-card p-4 transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
      >
        {/* name + status dot · cadence (or "Desabilitado" when paused) */}
        <div className='flex items-start justify-between gap-2'>
          <div className='min-w-0'>
            <div className='truncate font-medium'>{campaign.name}</div>
            <div className='flex items-center gap-1.5 text-xs text-muted-foreground'>
              <StatusDot enabled={active} />
              <span className='truncate'>
                {active
                  ? formatCadence(
                      campaign.intervalMs,
                      campaign.intervalUnit,
                      campaign.window
                    )
                  : 'Desabilitado'}
              </span>
            </div>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant='ghost'
                size='icon'
                onClick={(e) => e.stopPropagation()}
                className='-me-1 -mt-1 size-7 shrink-0 text-muted-foreground'
              >
                <MoreHorizontal className='size-4' />
                <span className='sr-only'>Ações</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align='end'
              className='w-44'
              onClick={(e) => e.stopPropagation()}
            >
              {active ? (
                <DropdownMenuItem
                  disabled={pending}
                  onClick={() => pause.mutate({ id: campaign.id })}
                >
                  <Pause className='size-3.5 text-muted-foreground' />
                  Desabilitar
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  disabled={pending || campaign.status === 'archived'}
                  onClick={() => resume.mutate({ id: campaign.id })}
                >
                  <Play className='size-3.5 text-muted-foreground' />
                  Habilitar
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setEditOpen(true)}>
                <Pencil className='size-3.5 text-muted-foreground' />
                Editar
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant='destructive'
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className='size-3.5' />
                Excluir
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* entry → exit avatars */}
        <div className='flex items-center gap-2'>
          {campaign.entryGroup ? (
            <GroupPhotoAvatar
              groupId={campaign.entryGroup.id}
              name={campaign.entryGroup.subject}
            />
          ) : (
            <Avatar className='size-8 rounded-full opacity-60'>
              <AvatarFallback className='rounded-full'>
                <Users className='size-1/2 text-muted-foreground' />
              </AvatarFallback>
            </Avatar>
          )}
          <ArrowRight className='size-4 shrink-0 text-muted-foreground' />
          {exitGroups.length > 0 ? (
            <ExitAvatars groups={exitGroups} />
          ) : (
            <span className='text-xs text-muted-foreground'>
              nenhum grupo de saída
            </span>
          )}
        </div>
      </div>

      <EditCampaignDialogById
        id={editOpen ? campaign.id : null}
        open={editOpen}
        onOpenChange={setEditOpen}
      />

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir “{campaign.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              A campanha sai da lista e para de disparar. Os envios já feitos não
              são afetados.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => archive.mutate({ id: campaign.id })}>
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
