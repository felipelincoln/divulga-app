import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { GroupMultiselect } from './group-multiselect'
import { LandingPreviewPanel } from './landing-preview-card'

type InviteDetail = { id: string; groupIds: string[]; landingMode: boolean }

function Header() {
  return (
    <DialogHeader>
      <DialogTitle>Editar link de convite</DialogTitle>
      <DialogDescription>
        Ajuste os grupos atendidos. O slug e a URL pública não mudam.
      </DialogDescription>
    </DialogHeader>
  )
}

/**
 * The editable form — seeded synchronously from `detail` (it is mounted only once
 * the detail has loaded, keyed by the link id), so there is no prefill effect.
 */
function EditLinkForm({
  id,
  detail,
  onOpenChange,
}: {
  id: string
  detail: InviteDetail
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [groupIds, setGroupIds] = useState<string[]>(detail.groupIds)
  const [landingMode, setLandingMode] = useState(detail.landingMode)

  const update = useMutation(
    trpc.invites.update.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.invites.list.queryKey(),
        })
        onOpenChange(false)
      },
    })
  )

  return (
    <DialogContent className={cn(landingMode && 'sm:max-w-4xl')}>
      <Header />

      <div className={cn(landingMode && 'grid gap-6 md:grid-cols-2')}>
        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label>Grupos atendidos</Label>
            <GroupMultiselect value={groupIds} onChange={setGroupIds} />
          </div>

          <div className='flex items-center justify-between gap-4 rounded-md border p-3'>
            <div className='space-y-0.5'>
              <Label htmlFor='convite-edit-landing'>Modo landing page</Label>
              <p className='text-xs text-muted-foreground'>
                Página intermediária antes do WhatsApp — para anúncios.
              </p>
            </div>
            <Switch
              id='convite-edit-landing'
              checked={landingMode}
              onCheckedChange={setLandingMode}
            />
          </div>

          {update.isError ? (
            <p className='text-xs text-destructive'>
              {update.error instanceof Error
                ? update.error.message
                : 'Não foi possível salvar.'}
            </p>
          ) : null}
        </div>

        {landingMode ? (
          <LandingPreviewPanel slug={id} groupIds={groupIds} />
        ) : null}
      </div>

      <DialogFooter>
        <Button
          disabled={update.isPending}
          onClick={() => update.mutate({ id, groupIds, landingMode })}
        >
          {update.isPending ? 'Salvando…' : 'Salvar'}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

/**
 * Controlled edit dialog (opened from the table's row action). Fetches the link's
 * detail (groupIds + landingMode) on open, then mounts EditLinkForm seeded from it.
 * invites.update re-syncs the group set, preserving estimated_space for groups that
 * stay.
 */
export function EditLinkDialog({
  id,
  open,
  onOpenChange,
}: {
  id: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  const detailQuery = useQuery({
    ...trpc.invites.get.queryOptions({ id: id ?? '' }),
    enabled: open && id !== null,
  })
  const detail = detailQuery.data

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {id !== null && detail ? (
        <EditLinkForm
          key={detail.id}
          id={id}
          detail={detail}
          onOpenChange={onOpenChange}
        />
      ) : (
        <DialogContent>
          <Header />
          {detailQuery.isError ? (
            <p className='py-4 text-sm text-destructive'>
              Não foi possível carregar o link.
            </p>
          ) : (
            <div className='space-y-4 py-2'>
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-32 w-full' />
            </div>
          )}
        </DialogContent>
      )}
    </Dialog>
  )
}
