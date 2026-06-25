import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  Check,
  Copy,
  Link2,
  Plus,
  Power,
  PowerOff,
} from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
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

// InviteLink states (LifecycleState): active | disabled | archived. The list
// never includes "archived" (filtered in the router), but we map it for robustness.
const stateInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativo', dot: 'bg-green-500' },
  disabled: { label: 'Desabilitado', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivado', dot: 'bg-muted-foreground' },
}

function StateBadge({ state }: { state: string }) {
  const info = stateInfo[state] ?? { label: state, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// "copy URL" button — copies the publicUrl that already comes in each list item.
function CopyUrlButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant='ghost'
      size='icon'
      title='Copiar URL'
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(url)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          // clipboard unavailable — silent no-op.
        }
      }}
    >
      {copied ? (
        <Check className='size-4 text-green-500' />
      ) : (
        <Copy className='size-4' />
      )}
      <span className='sr-only'>Copiar URL</span>
    </Button>
  )
}

function NewLinkDialog() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [groupIds, setGroupIds] = useState<string[]>([])

  // Multiselect of groups the link serves (trpc.groups.list). Lists the account's
  // groups; the label is `subject` (discovery snapshot).
  const groupsQuery = useQuery(trpc.groups.list.queryOptions({}))
  const groups = groupsQuery.data?.items ?? []

  const create = useMutation(
    trpc.invites.create.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.invites.list.queryKey(),
        })
        setOpen(false)
        setName('')
        setSlug('')
        setGroupIds([])
      },
    })
  )

  const slugValid = /^[a-z0-9][a-z0-9-]*$/.test(slug)
  const canSave =
    name.trim().length > 0 && slug.length > 0 && slugValid && !create.isPending

  function toggleGroup(id: string, checked: boolean) {
    setGroupIds((prev) =>
      checked ? [...prev, id] : prev.filter((g) => g !== id)
    )
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>
          <Plus />
          Novo link
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Novo link de convite</DialogTitle>
          <DialogDescription>
            Crie um link de captação. O slug compõe a URL pública e os grupos
            selecionados definem para onde ele roteia.
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='convite-nome'>Nome</Label>
            <Input
              id='convite-nome'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder='Ex.: Instagram bio'
            />
          </div>

          <div className='space-y-2'>
            <Label htmlFor='convite-slug'>Slug</Label>
            <Input
              id='convite-slug'
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              placeholder='instagram-bio'
            />
            {slug.length > 0 && !slugValid ? (
              <p className='text-xs text-destructive'>
                Use minúsculas, dígitos e hífens (sem hífen inicial).
              </p>
            ) : (
              <p className='text-xs text-muted-foreground'>
                Compõe a URL pública do link.
              </p>
            )}
          </div>

          <div className='space-y-2'>
            <Label>Grupos atendidos</Label>
            <div className='max-h-48 space-y-1 overflow-y-auto rounded-md border p-2'>
              {groupsQuery.isLoading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className='h-6 w-full' />
                ))
              ) : groupsQuery.isError ? (
                <p className='px-1 py-2 text-xs text-destructive'>
                  Não foi possível carregar os grupos.
                </p>
              ) : groups.length === 0 ? (
                <p className='px-1 py-2 text-xs text-muted-foreground'>
                  Nenhum grupo disponível.
                </p>
              ) : (
                groups.map((g) => {
                  const checked = groupIds.includes(g.id)
                  return (
                    <label
                      key={g.id}
                      className='flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 hover:bg-accent'
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleGroup(g.id, v === true)}
                      />
                      <span className='truncate text-sm'>{g.subject}</span>
                    </label>
                  )
                })
              )}
            </div>
            {groupIds.length > 0 ? (
              <p className='text-xs text-muted-foreground'>
                {groupIds.length} grupo(s) selecionado(s).
              </p>
            ) : null}
          </div>

          {create.isError ? (
            <p className='text-xs text-destructive'>
              {create.error instanceof Error
                ? create.error.message
                : 'Não foi possível criar o link.'}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            disabled={!canSave}
            onClick={() =>
              create.mutate({
                name: name.trim(),
                slug,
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

// enable/disable button — toggles the link state via invites.enable/disable.
function ToggleStateButton({ id, state }: { id: string; state: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const active = state === 'active'

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.invites.list.queryKey() })

  const enable = useMutation(
    trpc.invites.enable.mutationOptions({ onSuccess: invalidate })
  )
  const disable = useMutation(
    trpc.invites.disable.mutationOptions({ onSuccess: invalidate })
  )
  const pending = enable.isPending || disable.isPending

  return (
    <Button
      variant='ghost'
      size='icon'
      title={active ? 'Desabilitar' : 'Habilitar'}
      disabled={pending}
      onClick={() =>
        active ? disable.mutate({ id }) : enable.mutate({ id })
      }
    >
      {active ? (
        <PowerOff className='size-4' />
      ) : (
        <Power className='size-4 text-green-500' />
      )}
      <span className='sr-only'>{active ? 'Desabilitar' : 'Habilitar'}</span>
    </Button>
  )
}

export function Invites() {
  // ── tRPC + TanStack Query (v5) PATTERN ─────────────────────────────────────
  // trpc.invites.list → { items, nextCursor }. Each item carries publicUrl,
  // groupsCount and clicksTotal (see router invites.ts).
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.invites.list.queryOptions({})
  )
  const items = data?.items ?? []

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Convites</h1>
          <NewLinkDialog />
        </div>

        {isError ? (
          // ── ERROR ───────────────────────────────────────────────────────────
          <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os links de convite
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
                  <TableHead>Nome</TableHead>
                  <TableHead>URL</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead className='text-end'>Grupos</TableHead>
                  <TableHead className='text-end'>Cliques</TableHead>
                  <TableHead className='w-24 text-end'>Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  // ── LOADING (skeleton rows) ────────────────────────────────
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-40' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-4 w-48' />
                      </TableCell>
                      <TableCell>
                        <Skeleton className='h-5 w-20 rounded-full' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-8' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-8' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-8 w-16' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : items.length === 0 ? (
                  // ── EMPTY (CTA "New link") ─────────────────────────────────
                  <TableRow>
                    <TableCell colSpan={6} className='py-16'>
                      <div className='flex flex-col items-center justify-center gap-3 text-center'>
                        <Link2 className='size-8 text-muted-foreground' />
                        <div>
                          <p className='text-sm font-medium'>
                            Nenhum link de convite ainda
                          </p>
                          <p className='text-xs text-muted-foreground'>
                            Crie um link de captação para começar a receber
                            entradas.
                          </p>
                        </div>
                        <NewLinkDialog />
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  // ── REAL DATA ──────────────────────────────────────────────
                  items.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <div className='font-medium'>{c.name}</div>
                        <div className='text-xs text-muted-foreground'>
                          {c.id}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className='flex items-center gap-1'>
                          <span className='max-w-[16rem] truncate text-xs text-muted-foreground'>
                            {c.publicUrl}
                          </span>
                          <CopyUrlButton url={c.publicUrl} />
                        </div>
                      </TableCell>
                      <TableCell>
                        <StateBadge state={c.state} />
                      </TableCell>
                      <TableCell className='text-end tabular-nums text-muted-foreground'>
                        {c.groupsCount}
                      </TableCell>
                      <TableCell className='text-end tabular-nums text-muted-foreground'>
                        {c.clicksTotal}
                      </TableCell>
                      <TableCell className='text-end'>
                        <ToggleStateButton id={c.id} state={c.state} />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>
    </>
  )
}
