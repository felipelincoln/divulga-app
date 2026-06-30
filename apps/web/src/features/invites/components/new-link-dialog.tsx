import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Loader2, Plus, X } from 'lucide-react'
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
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { BrowserFrame } from '@/components/ui/browser-frame'
import { GroupMultiselect } from './group-multiselect'
import { LandingPreviewCard } from './landing-preview-card'

// Display-only prefix for the slug input (matches the API's publicUrl base).
const PUBLIC_BASE = 'https://r.divulga.app/c/'

export function NewLinkDialog({ trigger }: { trigger?: React.ReactNode }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [open, setOpen] = useState(false)
  const [slug, setSlug] = useState('')
  const [groupIds, setGroupIds] = useState<string[]>([])
  const [landingMode, setLandingMode] = useState(false)

  // Resolve the first selected group (in list order) to feed the landing preview.
  const groupsQuery = useQuery(trpc.groups.list.queryOptions({}))
  const groups = (groupsQuery.data?.items ?? []) as Array<{
    id: string
    subject: string
    membersCount: number | null
  }>
  const previewGroup = groups.find((g) => groupIds.includes(g.id)) ?? null

  const create = useMutation(
    trpc.invites.create.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.invites.list.queryKey(),
        })
        setOpen(false)
        setSlug('')
        setGroupIds([])
        setLandingMode(false)
      },
    })
  )

  const slugValid = /^[a-z0-9][a-z0-9-]*$/.test(slug)

  // Live availability check (debounced): the slug is the PK, so a taken slug
  // (even archived) can't be reused — warn before submit.
  const [debouncedSlug, setDebouncedSlug] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSlug(slug), 400)
    return () => clearTimeout(t)
  }, [slug])
  const slugCheck = useQuery({
    ...trpc.invites.slugAvailable.queryOptions({ slug: debouncedSlug }),
    enabled: debouncedSlug.length > 0 && /^[a-z0-9][a-z0-9-]*$/.test(debouncedSlug),
  })
  const slugTaken =
    slugValid && debouncedSlug === slug && slugCheck.data?.available === false

  const canSave =
    slug.length > 0 && slugValid && !slugTaken && !create.isPending

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button>
            <Plus />
            Novo link
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className={cn(landingMode && 'sm:max-w-3xl')}>
        <DialogHeader>
          <DialogTitle>Novo link de convite</DialogTitle>
          <DialogDescription>
            Crie um link de captação. O slug compõe a URL pública e os grupos
            selecionados definem para onde ele roteia.
          </DialogDescription>
        </DialogHeader>

        <div className={cn(landingMode && 'grid gap-6 md:grid-cols-2')}>
        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='convite-slug'>Link</Label>
            <div className='flex h-9 items-center overflow-hidden rounded-md border border-input ps-3 text-sm focus-within:ring-1 focus-within:ring-ring'>
              <span className='shrink-0 select-none whitespace-nowrap text-muted-foreground'>
                {PUBLIC_BASE}
              </span>
              <Input
                id='convite-slug'
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase())}
                placeholder='instagram-bio'
                className='h-8 min-w-0 flex-1 border-0 bg-transparent ps-1 shadow-none focus-visible:ring-0'
              />
              {slug.length > 0 && slugValid ? (
                slugCheck.isFetching || debouncedSlug !== slug ? (
                  <Loader2 className='me-2 size-4 shrink-0 animate-spin text-muted-foreground' />
                ) : slugCheck.data?.available === true ? (
                  <Check className='me-2 size-4 shrink-0 text-emerald-500' />
                ) : slugCheck.data?.available === false ? (
                  <X className='me-2 size-4 shrink-0 text-destructive' />
                ) : null
              ) : null}
            </div>
            {slug.length > 0 && !slugValid ? (
              <p className='text-xs text-destructive'>
                Use minúsculas, dígitos e hífens (sem hífen inicial).
              </p>
            ) : slugTaken ? (
              <p className='text-xs text-destructive'>
                Esse slug já está em uso, escolha outro.
              </p>
            ) : null}
          </div>

          <div className='space-y-2'>
            <Label>Grupos atendidos</Label>
            <GroupMultiselect value={groupIds} onChange={setGroupIds} />
          </div>

          <div className='flex items-center justify-between gap-4 rounded-md border p-3'>
            <div className='space-y-0.5'>
              <Label htmlFor='convite-landing'>Modo landing page</Label>
              <p className='text-xs text-muted-foreground'>
                Abre uma página intermediária (info do grupo + botão) antes de ir pro
                WhatsApp — necessário para usar o link em anúncios.
              </p>
            </div>
            <Switch
              id='convite-landing'
              checked={landingMode}
              onCheckedChange={setLandingMode}
            />
          </div>

          {create.isError ? (
            <p className='text-xs text-destructive'>
              {create.error instanceof Error
                ? create.error.message
                : 'Não foi possível criar o link.'}
            </p>
          ) : null}
        </div>

        {landingMode ? (
          <BrowserFrame url={`r.divulga.app/c/${slug || 'seu-link'}`}>
            <LandingPreviewCard
              groupId={previewGroup?.id ?? null}
              name={previewGroup?.subject ?? null}
              members={previewGroup?.membersCount ?? null}
            />
          </BrowserFrame>
        ) : null}
        </div>

        <DialogFooter>
          <Button
            disabled={!canSave}
            onClick={() =>
              create.mutate({
                name: slug,
                slug,
                landingMode,
                ...(groupIds.length > 0 ? { groupIds } : {}),
              })
            }
          >
            {create.isPending ? 'Criando…' : 'Criar link'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
