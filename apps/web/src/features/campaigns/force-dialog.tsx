import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { createClientWithKey } from './idempotency-client'

// FORCE SEND — explicit, audited override, per LINK (controles.md). Punches
// through the campaign's cooldown/dedup for a specific link, optionally restricted
// to a subset of groups. It's an externalEffectProcedure: requires an
// Idempotency-Key (the force action). Double-click on the same key = same
// forced_seq (no-op).
export function ForceDialog({ campaignId }: { campaignId: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [open, setOpen] = useState(false)
  const [link, setLink] = useState('')
  const [groupIds, setGroupIds] = useState<string[]>([])

  const groupsQuery = useQuery(trpc.groups.list.queryOptions({}))
  const groups = groupsQuery.data?.items ?? []

  function reset() {
    setLink('')
    setGroupIds([])
  }

  const force = useMutation({
    mutationFn: async (vars: {
      link: string
      groupIds?: string[]
    }) => {
      // new key per Force click (distinct audit trail per action).
      const client = createClientWithKey(crypto.randomUUID())
      return client.campaigns.force.mutate({
        id: campaignId,
        link: vars.link,
        ...(vars.groupIds && vars.groupIds.length > 0
          ? { groupIds: vars.groupIds }
          : {}),
      })
    },
    onSuccess: () => {
      toast.success('Envio forçado', {
        description: 'O link foi forçado, furando cooldown/dedup.',
      })
      void queryClient.invalidateQueries({
        queryKey: trpc.campaigns.log.queryKey({ id: campaignId }),
      })
      setOpen(false)
      reset()
    },
    onError: (e) => {
      toast.error(
        e instanceof Error ? e.message : 'Não foi possível forçar o envio'
      )
    },
  })

  function toggleGroup(id: string, checked: boolean) {
    setGroupIds((prev) =>
      checked ? [...prev, id] : prev.filter((g) => g !== id)
    )
  }

  const canForce = link.trim().length > 0 && !force.isPending

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) reset()
      }}
    >
      <DialogTrigger asChild>
        <Button variant='outline' size='sm'>
          <Zap />
          Forçar envio
        </Button>
      </DialogTrigger>
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>Forçar envio</DialogTitle>
          <DialogDescription>
            Divulga um link mesmo que ele seria barrado por cooldown ou
            deduplicação. Override explícito e auditado.
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='forcar-link'>Link do produto</Label>
            <Input
              id='forcar-link'
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder='https://…'
            />
          </div>

          <div className='space-y-2'>
            <Label>Grupos (opcional — vazio = todos os alvos)</Label>
            <div className='max-h-44 space-y-1 overflow-y-auto rounded-md border p-2'>
              {groupsQuery.isLoading ? (
                Array.from({ length: 3 }).map((_, i) => (
                  <Skeleton key={i} className='h-6 w-full' />
                ))
              ) : groups.length === 0 ? (
                <p className='px-1 py-2 text-xs text-muted-foreground'>
                  Nenhum grupo disponível.
                </p>
              ) : (
                groups.map((g) => (
                  <label
                    key={g.id}
                    className='flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 hover:bg-accent'
                  >
                    <Checkbox
                      checked={groupIds.includes(g.id)}
                      onCheckedChange={(v) => toggleGroup(g.id, v === true)}
                    />
                    <span className='truncate text-sm'>
                      {g.subject ?? g.jid}
                    </span>
                  </label>
                ))
              )}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button
            disabled={!canForce}
            onClick={() =>
              force.mutate({ link: link.trim(), groupIds })
            }
          >
            {force.isPending ? <Loader2 className='animate-spin' /> : <Zap />}
            {force.isPending ? 'Forçando…' : 'Forçar envio'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
