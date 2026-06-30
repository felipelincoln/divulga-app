import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { GroupMultiselect } from './group-multiselect'

/**
 * Controlled edit dialog (opened from the table's row action). Fetches the link's
 * detail (name + current groupIds) on open and re-syncs the group set via
 * invites.update — which preserves the estimated_space of the groups that stay.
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
  const queryClient = useQueryClient()

  const detailQuery = useQuery({
    ...trpc.invites.get.queryOptions({ id: id ?? '' }),
    enabled: open && id !== null,
  })
  const detail = detailQuery.data

  const [name, setName] = useState('')
  const [groupIds, setGroupIds] = useState<string[]>([])
  const [landingMode, setLandingMode] = useState(false)

  // Prefill once the detail arrives (and whenever a different link is opened).
  useEffect(() => {
    if (detail) {
      setName(detail.name)
      setGroupIds(detail.groupIds)
      setLandingMode(detail.landingMode)
    }
  }, [detail])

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

  const canSave = name.trim().length > 0 && !update.isPending

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Editar link de convite</DialogTitle>
          <DialogDescription>
            Renomeie ou ajuste os grupos atendidos. O slug e a URL pública não mudam.
          </DialogDescription>
        </DialogHeader>

        {detailQuery.isLoading ? (
          <div className='space-y-4 py-2'>
            <Skeleton className='h-9 w-full' />
            <Skeleton className='h-32 w-full' />
          </div>
        ) : detailQuery.isError ? (
          <p className='py-4 text-sm text-destructive'>
            Não foi possível carregar o link.
          </p>
        ) : (
          <div className='space-y-4 py-2'>
            <div className='space-y-2'>
              <Label htmlFor='convite-edit-nome'>Nome</Label>
              <Input
                id='convite-edit-nome'
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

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
        )}

        <DialogFooter>
          <Button
            disabled={!canSave || detailQuery.isLoading || detailQuery.isError}
            onClick={() =>
              id &&
              update.mutate({ id, name: name.trim(), groupIds, landingMode })
            }
          >
            {update.isPending ? 'Salvando…' : 'Salvar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
