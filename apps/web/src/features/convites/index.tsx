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
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

// Estados do ConviteLink (EstadoCiclo): ativo | desabilitado | arquivado. A
// lista nunca traz "arquivado" (filtrado no router), mas mapeamos p/ robustez.
const estadoInfo: Record<string, { label: string; dot: string }> = {
  ativo: { label: 'Ativo', dot: 'bg-green-500' },
  desabilitado: { label: 'Desabilitado', dot: 'bg-muted-foreground' },
  arquivado: { label: 'Arquivado', dot: 'bg-muted-foreground' },
}

function EstadoBadge({ estado }: { estado: string }) {
  const info = estadoInfo[estado] ?? { label: estado, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// Botão "copiar URL" — copia a urlPublica que já vem em cada item da lista.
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
          // clipboard indisponível — sem-op silencioso.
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

function NovoLinkDialog() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const [open, setOpen] = useState(false)
  const [nome, setNome] = useState('')
  const [slug, setSlug] = useState('')
  const [gruposIds, setGruposIds] = useState<string[]>([])

  // Multiselect de grupos que o link atende (trpc.grupos.list). Lista os
  // grupos da conta; o label é `subject` (snapshot do discovery).
  const gruposQuery = useQuery(trpc.grupos.list.queryOptions({}))
  const grupos = gruposQuery.data?.items ?? []

  const criar = useMutation(
    trpc.convites.create.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.convites.list.queryKey(),
        })
        setOpen(false)
        setNome('')
        setSlug('')
        setGruposIds([])
      },
    })
  )

  const slugValido = /^[a-z0-9][a-z0-9-]*$/.test(slug)
  const podeSalvar =
    nome.trim().length > 0 && slug.length > 0 && slugValido && !criar.isPending

  function toggleGrupo(id: string, checked: boolean) {
    setGruposIds((prev) =>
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
              value={nome}
              onChange={(e) => setNome(e.target.value)}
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
            {slug.length > 0 && !slugValido ? (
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
              {gruposQuery.isLoading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className='h-6 w-full' />
                ))
              ) : gruposQuery.isError ? (
                <p className='px-1 py-2 text-xs text-destructive'>
                  Não foi possível carregar os grupos.
                </p>
              ) : grupos.length === 0 ? (
                <p className='px-1 py-2 text-xs text-muted-foreground'>
                  Nenhum grupo disponível.
                </p>
              ) : (
                grupos.map((g) => {
                  const checked = gruposIds.includes(g.id)
                  return (
                    <label
                      key={g.id}
                      className='flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 hover:bg-accent'
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleGrupo(g.id, v === true)}
                      />
                      <span className='truncate text-sm'>{g.subject}</span>
                    </label>
                  )
                })
              )}
            </div>
            {gruposIds.length > 0 ? (
              <p className='text-xs text-muted-foreground'>
                {gruposIds.length} grupo(s) selecionado(s).
              </p>
            ) : null}
          </div>

          {criar.isError ? (
            <p className='text-xs text-destructive'>
              {criar.error instanceof Error
                ? criar.error.message
                : 'Não foi possível criar o link.'}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            disabled={!podeSalvar}
            onClick={() =>
              criar.mutate({
                nome: nome.trim(),
                slug,
                ...(gruposIds.length > 0 ? { gruposIds } : {}),
              })
            }
          >
            {criar.isPending ? 'Criando…' : 'Criar link'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// Botão enable/disable — alterna o estado do link via convites.enable/disable.
function ToggleEstadoButton({ id, estado }: { id: string; estado: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const ativo = estado === 'ativo'

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.convites.list.queryKey() })

  const enable = useMutation(
    trpc.convites.enable.mutationOptions({ onSuccess: invalidate })
  )
  const disable = useMutation(
    trpc.convites.disable.mutationOptions({ onSuccess: invalidate })
  )
  const pending = enable.isPending || disable.isPending

  return (
    <Button
      variant='ghost'
      size='icon'
      title={ativo ? 'Desabilitar' : 'Habilitar'}
      disabled={pending}
      onClick={() =>
        ativo ? disable.mutate({ id }) : enable.mutate({ id })
      }
    >
      {ativo ? (
        <PowerOff className='size-4' />
      ) : (
        <Power className='size-4 text-green-500' />
      )}
      <span className='sr-only'>{ativo ? 'Desabilitar' : 'Habilitar'}</span>
    </Button>
  )
}

export function Convites() {
  // ── PADRÃO tRPC + TanStack Query (v5) ──────────────────────────────────────
  // trpc.convites.list → { items, nextCursor }. Cada item traz urlPublica,
  // gruposCount e cliquesTotal (ver router convites.ts).
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.convites.list.queryOptions({})
  )
  const items = data?.items ?? []

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Convites</h1>
          <NovoLinkDialog />
        </div>

        {isError ? (
          // ── ERRO ────────────────────────────────────────────────────────────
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
                  // ── EMPTY (CTA "Novo link") ────────────────────────────────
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
                        <NovoLinkDialog />
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  // ── DADOS REAIS ────────────────────────────────────────────
                  items.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <div className='font-medium'>{c.nome}</div>
                        <div className='text-xs text-muted-foreground'>
                          {c.id}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className='flex items-center gap-1'>
                          <span className='max-w-[16rem] truncate text-xs text-muted-foreground'>
                            {c.urlPublica}
                          </span>
                          <CopyUrlButton url={c.urlPublica} />
                        </div>
                      </TableCell>
                      <TableCell>
                        <EstadoBadge estado={c.estado} />
                      </TableCell>
                      <TableCell className='text-end tabular-nums text-muted-foreground'>
                        {c.gruposCount}
                      </TableCell>
                      <TableCell className='text-end tabular-nums text-muted-foreground'>
                        {c.cliquesTotal}
                      </TableCell>
                      <TableCell className='text-end'>
                        <ToggleEstadoButton id={c.id} estado={c.estado} />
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
