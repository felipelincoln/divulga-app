import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Tag,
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
import { Badge } from '@/components/ui/badge'
import { BadgeOverflow } from '@/components/ui/badge-overflow'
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

const MAX_AVATARS = 4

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
  const shownExit = exitGroups.slice(0, MAX_AVATARS)
  const extraExit = exitGroups.length - shownExit.length
  const coupons = (campaign.couponV2s ?? []).map((c) => c.couponV2)

  return (
    <>
      <div className='flex flex-col gap-3 rounded-lg border bg-card p-4'>
        {/* name + actions */}
        <div className='flex items-start justify-between gap-2'>
          <span className='line-clamp-1 font-medium'>{campaign.name}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant='ghost'
                size='icon'
                className='-me-1 -mt-1 size-7 shrink-0 text-muted-foreground'
              >
                <MoreHorizontal className='size-4' />
                <span className='sr-only'>Ações</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end' className='w-44'>
              <DropdownMenuItem onClick={() => setEditOpen(true)}>
                <Pencil className='size-3.5 text-muted-foreground' />
                Editar
              </DropdownMenuItem>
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

        {/* cadence line */}
        <p className='-mt-1 text-sm text-muted-foreground'>
          {formatCadence(campaign.intervalMs, campaign.intervalUnit, campaign.window)}
        </p>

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
            <AvatarGroup>
              {shownExit.map((g) => (
                <GroupPhotoAvatar key={g.id} groupId={g.id} name={g.subject} />
              ))}
              {extraExit > 0 ? (
                <AvatarGroupCount className='size-8 text-xs'>
                  +{extraExit}
                </AvatarGroupCount>
              ) : null}
            </AvatarGroup>
          ) : (
            <span className='text-xs text-muted-foreground'>
              nenhum grupo de saída
            </span>
          )}
        </div>

        {/* coupons */}
        {coupons.length > 0 ? (
          <BadgeOverflow
            items={coupons}
            getBadgeLabel={(c) => c.name}
            renderBadge={(_c, label) => (
              <Badge variant='secondary' className='gap-1 font-normal'>
                <Tag className='size-3' />
                {label}
              </Badge>
            )}
            renderOverflow={(count) => (
              <Badge variant='secondary' className='font-normal text-muted-foreground'>
                +{count}
              </Badge>
            )}
          />
        ) : (
          <span className='text-xs text-muted-foreground'>Sem cupons</span>
        )}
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
