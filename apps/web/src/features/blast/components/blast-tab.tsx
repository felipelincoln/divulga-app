import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '@divulga/api'
import { Loader2, Send, Users } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { MultiSelect } from '@/components/ui/multi-select'
import { WhatsAppText } from '@/components/whatsapp-text'

// blast.create is an externalEffectProcedure: the server REQUIRES the
// `Idempotency-Key` header (= blast_id) — generated ON THE CLIENT before the 1st
// POST. The global trpcClient (src/lib/trpc.ts) doesn't inject this header, so
// here we create an ephemeral per-blast client with the key fixed in the
// httpBatchLink. Real idempotency (effect dedup) is guaranteed in the server domain.
function createClientWithKey(idempotencyKey: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: '/trpc',
        headers: () => ({ 'Idempotency-Key': idempotencyKey }),
      }),
    ],
  })
}

export function BlastTab() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [message, setMessage] = useState('')
  const [selected, setSelected] = useState<string[]>([])

  // Only DISPATCHABLE groups (membership active) — the producer drops anything the
  // claimer can't reach, so don't offer them here in the first place.
  const { data: groupsData, isLoading: groupsLoading } = useQuery(
    trpc.groups.list.queryOptions({ membership: 'active' })
  )
  const groupOptions = useMemo(
    () =>
      (groupsData?.items ?? []).map((g) => ({
        value: g.id,
        label: g.subject ?? g.jid,
      })),
    [groupsData]
  )

  const blast = useMutation({
    mutationFn: async (vars: { message: string; groupIds: string[] }) => {
      const blastId = crypto.randomUUID()
      const client = createClientWithKey(blastId)
      return client.blast.create.mutate(vars)
    },
    onSuccess: (res) => {
      toast.success('Disparo enviado!', {
        description: `${res.accepted} de ${res.totalGroups} grupos aceitos.`,
      })
      if (res.skipped.length > 0) {
        toast.warning(
          `${res.skipped.length} grupo(s) ignorado(s) — sem cobertura de chip no momento.`
        )
      }
      setMessage('')
      setSelected([])
      void queryClient.invalidateQueries({ queryKey: trpc.blast.list.queryKey() })
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : ''
      toast.error('Não foi possível disparar', {
        description: msg.includes('no eligible group')
          ? 'Nenhum grupo selecionado está disponível para disparo.'
          : msg || 'Tente novamente.',
      })
    },
  })

  const messageEmpty = message.trim().length === 0
  const canBlast = !messageEmpty && selected.length > 0 && !blast.isPending

  function handleBlast() {
    if (messageEmpty || selected.length === 0) return
    blast.mutate({ message: message.trim(), groupIds: selected })
  }

  const now = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  })

  return (
    <Card className='overflow-hidden py-0'>
      <CardContent className='grid gap-6 p-6 lg:grid-cols-2'>
        {/* LEFT — compose */}
        <div className='space-y-4'>
          <div className='space-y-2'>
            <Label htmlFor='mensagem'>Mensagem</Label>
            <Textarea
              id='mensagem'
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder='Ex: Em 10 minutos começam os cupons do dia, fica ligado!'
              className='min-h-40 resize-none'
            />
            <p className='text-xs text-muted-foreground'>
              Suporta a formatação do WhatsApp: *negrito*, _itálico_, ~tachado~,
              listas e mais.
            </p>
          </div>

          <div className='space-y-2'>
            <Label>Grupos</Label>
            <div>
              <MultiSelect
                options={groupOptions}
                value={selected}
                onValueChange={setSelected}
                noun={{ one: 'grupo', many: 'grupos' }}
                icon={Users}
                placeholder={groupsLoading ? 'Carregando…' : 'Selecionar grupos…'}
                searchPlaceholder='Buscar grupo…'
                emptyText='Nenhum grupo disponível.'
                disabled={groupsLoading}
                className='w-full'
              />
            </div>
          </div>
        </div>

        {/* RIGHT — live WhatsApp preview */}
        <div className='space-y-2'>
          <Label className='text-muted-foreground'>Prévia</Label>
          <div className='rounded-lg border bg-muted/30 p-4'>
            {messageEmpty ? (
              <p className='py-8 text-center text-xs text-muted-foreground'>
                Escreva a mensagem para ver a prévia.
              </p>
            ) : (
              <div className='max-w-sm rounded-lg rounded-tl-none bg-background p-2 shadow-sm ring-1 ring-border'>
                <WhatsAppText
                  className='text-sm leading-snug [&_p]:min-h-[1em]'
                  text={message}
                />
                {/* WhatsApp shows the message time bottom-right of the bubble. */}
                <div className='mt-0.5 text-end text-[10px] text-muted-foreground'>
                  {now}
                </div>
              </div>
            )}
          </div>
        </div>
      </CardContent>

      <div className='flex items-center justify-between gap-3 border-t px-6 py-4'>
        <span className='text-sm text-muted-foreground'>
          {selected.length} {selected.length === 1 ? 'grupo' : 'grupos'} selecionado
          {selected.length === 1 ? '' : 's'}
        </span>
        <Button disabled={!canBlast} onClick={handleBlast}>
          {blast.isPending ? <Loader2 className='animate-spin' /> : <Send />}
          {blast.isPending ? 'Disparando…' : 'Disparar agora'}
        </Button>
      </div>
    </Card>
  )
}
