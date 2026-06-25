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
import { criarClienteComChave } from './idempotency-client'

// FORÇAR ENVIO — override explícito e auditado, por LINK (controles.md). Fura o
// cooldown/dedup da campanha p/ um link específico, opcionalmente restrito a um
// subconjunto de grupos. É efeitoExternoProcedure: precisa de Idempotency-Key
// (a ação de forçar). Double-click na mesma chave = mesmo forçado_seq (no-op).
export function ForcarDialog({ campanhaId }: { campanhaId: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [open, setOpen] = useState(false)
  const [link, setLink] = useState('')
  const [gruposIds, setGruposIds] = useState<string[]>([])

  const gruposQuery = useQuery(trpc.grupos.list.queryOptions({}))
  const grupos = gruposQuery.data?.items ?? []

  function reset() {
    setLink('')
    setGruposIds([])
  }

  const forcar = useMutation({
    mutationFn: async (vars: {
      link: string
      gruposIds?: string[]
    }) => {
      // chave nova por clique de Forçar (auditoria distinta por ação).
      const client = criarClienteComChave(crypto.randomUUID())
      return client.campanhas.forcar.mutate({
        id: campanhaId,
        link: vars.link,
        ...(vars.gruposIds && vars.gruposIds.length > 0
          ? { gruposIds: vars.gruposIds }
          : {}),
      })
    },
    onSuccess: () => {
      toast.success('Envio forçado', {
        description: 'O link foi forçado, furando cooldown/dedup.',
      })
      void queryClient.invalidateQueries({
        queryKey: trpc.campanhas.log.queryKey({ id: campanhaId }),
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

  function toggleGrupo(id: string, checked: boolean) {
    setGruposIds((prev) =>
      checked ? [...prev, id] : prev.filter((g) => g !== id)
    )
  }

  const podeForcar = link.trim().length > 0 && !forcar.isPending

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
              {gruposQuery.isLoading ? (
                Array.from({ length: 3 }).map((_, i) => (
                  <Skeleton key={i} className='h-6 w-full' />
                ))
              ) : grupos.length === 0 ? (
                <p className='px-1 py-2 text-xs text-muted-foreground'>
                  Nenhum grupo disponível.
                </p>
              ) : (
                grupos.map((g) => (
                  <label
                    key={g.id}
                    className='flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 hover:bg-accent'
                  >
                    <Checkbox
                      checked={gruposIds.includes(g.id)}
                      onCheckedChange={(v) => toggleGrupo(g.id, v === true)}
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
            disabled={!podeForcar}
            onClick={() =>
              forcar.mutate({ link: link.trim(), gruposIds })
            }
          >
            {forcar.isPending ? <Loader2 className='animate-spin' /> : <Zap />}
            {forcar.isPending ? 'Forçando…' : 'Forçar envio'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
