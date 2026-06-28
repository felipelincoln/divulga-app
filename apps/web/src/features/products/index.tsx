import { useEffect, useRef, useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import {
  AlertCircle,
  BadgeCheck,
  Check,
  Copy,
  ExternalLink,
  ListFilter,
  Loader2,
  Package,
  Search as SearchIcon,
  Store,
  X,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { useTRPC } from '@/lib/trpc'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

type Product = {
  id: string
  name: string | null
  priceMin: number | null
  commissionRate: number | null
  sellerCommissionRate: number | null
  shopName: string | null
  shopId: string
  itemId: string
  isOfficial: boolean
  imageUrl: string | null
  thumbUrl: string | null
  timesSent: number
  firstSeenAt: string
  lastSentAt: string | null
}

const brl = (n: number) =>
  n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

const pct = (fraction: number) =>
  `${(fraction * 100).toFixed(1).replace('.', ',')}%`

const copyLink = (url: string) => {
  void navigator.clipboard.writeText(url).then(
    () => toast.success('Link copiado'),
    () => toast.error('Não foi possível copiar')
  )
}

const FILTER_OPTIONS = [
  { value: 'official' as const, label: 'Loja Oficial', icon: BadgeCheck },
  { value: 'extra' as const, label: 'Comissão Extra', icon: Zap },
]

// Standalone multi-select (Popover + Command + checkboxes) — same shape as the
// data-table faceted filter, but driven by our URL state instead of a TanStack column.
function BadgeFilter({
  official,
  extra,
  onToggle,
}: {
  official: boolean
  extra: boolean
  onToggle: (key: 'official' | 'extra') => void
}) {
  const selected = new Set<string>(
    [official ? 'official' : null, extra ? 'extra' : null].filter(
      (x): x is string => x != null
    )
  )
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant='outline' size='sm' className='h-9 border-dashed'>
          <ListFilter className='size-4' />
          Filtros
          {selected.size > 0 ? (
            <>
              <Separator orientation='vertical' className='mx-1 h-4' />
              {FILTER_OPTIONS.filter((o) => selected.has(o.value)).map((o) => (
                <Badge
                  key={o.value}
                  variant='secondary'
                  className='rounded-sm px-1 font-normal'
                >
                  {o.label}
                </Badge>
              ))}
            </>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-52 p-0' align='start'>
        <Command>
          <CommandList>
            <CommandGroup>
              {FILTER_OPTIONS.map((o) => {
                const isSelected = selected.has(o.value)
                return (
                  <CommandItem
                    key={o.value}
                    onSelect={() => onToggle(o.value)}
                  >
                    <div
                      className={cn(
                        'flex size-4 items-center justify-center rounded-sm border border-primary',
                        isSelected
                          ? 'bg-primary text-primary-foreground'
                          : 'opacity-50 [&_svg]:invisible'
                      )}
                    >
                      <Check className='size-3.5' />
                    </div>
                    <o.icon className='size-4 text-muted-foreground' />
                    <span>{o.label}</span>
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

// Thumb served from storage (MinIO); falls back to the Shopee CDN URL, then to a
// placeholder icon if both fail to load.
function ProductThumb({ product }: { product: Product }) {
  const [failed, setFailed] = useState(false)
  const src = failed ? null : (product.thumbUrl ?? product.imageUrl)
  if (!src) {
    return (
      <div className='flex aspect-square w-full items-center justify-center bg-muted text-muted-foreground'>
        <Package className='size-8' />
      </div>
    )
  }
  return (
    <img
      src={src}
      alt={product.name ?? 'Produto'}
      loading='lazy'
      onError={() => setFailed(true)}
      className='aspect-square w-full bg-muted object-cover'
    />
  )
}

// Produtos — the per-account product CATALOG. Every link sent is captured into the
// inventory (name/price/shop + thumbnail), shown here as a searchable, infinite grid.
// Each card deep-links to the product on Shopee.
export function Products() {
  const trpc = useTRPC()
  const navigate = useNavigate()
  const { official, extra } = useSearch({ from: '/_authenticated/products/' })

  // Badge filters live in the URL (shareable); each active filter ANDs into the query.
  const toggle = (key: 'official' | 'extra') =>
    navigate({
      to: '/products',
      search: (prev) => ({ ...prev, [key]: prev[key] ? undefined : true }),
    })

  // Debounced SERVER-side search (spans the whole catalog, not just loaded pages).
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 300)
    return () => clearTimeout(t)
  }, [q])

  // Any search text or active badge filter → show the ghost "Limpar" reset.
  const isFiltered = q.trim().length > 0 || !!official || !!extra
  const clearAll = () => {
    setQ('')
    setSearch('')
    if (official || extra) navigate({ to: '/products', search: {} })
  }

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(
    trpc.products.list.infiniteQueryOptions(
      {
        search: search || undefined,
        limit: 40,
        official: official || undefined,
        extra: extra || undefined,
      },
      { getNextPageParam: (last: { nextCursor?: string }) => last.nextCursor }
    )
  )

  const items = (data?.pages ?? []).flatMap(
    (p) => (p as { items: Product[] }).items
  )

  // Infinite scroll: load more as the sentinel nears the viewport.
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) void fetchNextPage()
      },
      { rootMargin: '300px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main fixed>
        <div className='flex min-h-0 flex-1 flex-col'>
          <div className='mb-1 flex items-center justify-between gap-2'>
            <h1 className='text-2xl font-bold tracking-tight'>Produtos</h1>
          </div>
          <p className='mb-4 text-sm text-muted-foreground'>
            Todo produto que você já divulgou — capturado a cada link enviado.
          </p>

          {/* Control bar — search + multi-select badge filter. */}
          <div className='mb-4 flex flex-wrap items-center gap-2'>
            <div className='relative w-full max-w-xs'>
              <label htmlFor='product-search' className='sr-only'>
                Buscar produto
              </label>
              <SearchIcon className='pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground' />
              <Input
                id='product-search'
                placeholder='Buscar produto…'
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className='ps-8'
              />
            </div>
            <BadgeFilter
              official={!!official}
              extra={!!extra}
              onToggle={toggle}
            />
            {isFiltered ? (
              <Button
                variant='ghost'
                size='sm'
                className='h-9 px-2 lg:px-3'
                onClick={clearAll}
              >
                Limpar
                <X className='size-4' />
              </Button>
            ) : null}
          </div>

          <Separator className='mb-4 shadow-sm' />

          <div className='-mx-1 min-h-0 flex-1 overflow-y-auto px-1'>
            {isLoading ? (
              <div className='grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5'>
                {Array.from({ length: 10 }).map((_, i) => (
                  <div key={i} className='overflow-hidden rounded-lg border'>
                    <Skeleton className='aspect-square w-full rounded-none' />
                    <div className='space-y-2 p-3'>
                      <Skeleton className='h-4 w-full' />
                      <Skeleton className='h-4 w-1/2' />
                    </div>
                  </div>
                ))}
              </div>
            ) : isError ? (
              <div className='flex flex-col items-center gap-2 rounded-md border border-dashed py-16 text-center'>
                <AlertCircle className='size-6 text-destructive' />
                <p className='text-sm font-medium'>
                  Não foi possível carregar os produtos
                </p>
                <p className='max-w-xs text-xs text-muted-foreground'>
                  {error instanceof Error ? error.message : 'Tente novamente.'}
                </p>
              </div>
            ) : (
              <>
                <div className='grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5'>
                  {items.map((p) => {
                    const url = `https://shopee.com.br/product/${p.shopId}/${p.itemId}`
                    return (
                    <div
                      key={p.id}
                      className='flex flex-col overflow-hidden rounded-lg border transition-shadow hover:shadow-md'
                    >
                      <div className='relative'>
                        <ProductThumb product={p} />
                        {p.isOfficial ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className='absolute left-1.5 top-1.5 flex items-center gap-0.5 rounded bg-[#d0011b] px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm'>
                                <BadgeCheck className='size-3' />
                                Oficial
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>Loja Oficial</TooltipContent>
                          </Tooltip>
                        ) : null}
                        {p.sellerCommissionRate && p.sellerCommissionRate > 0 ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className='absolute end-1.5 top-1.5 flex items-center gap-0.5 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm'>
                                <Zap className='size-3' />
                                Extra
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              Comissão extra {pct(p.sellerCommissionRate)}
                            </TooltipContent>
                          </Tooltip>
                        ) : null}
                      </div>
                      <div className='flex flex-1 flex-col gap-1 p-3'>
                        <div className='line-clamp-2 text-sm font-medium'>
                          {p.name ?? 'Produto sem nome'}
                        </div>
                        <div className='mt-auto pt-1'>
                          <div className='font-semibold'>
                            {p.priceMin != null ? brl(p.priceMin) : '—'}
                          </div>
                          {p.commissionRate != null ? (
                            <div className='text-xs font-medium text-emerald-600 dark:text-emerald-500'>
                              {p.priceMin != null
                                ? `${brl(p.priceMin * p.commissionRate)} comissão`
                                : `${pct(p.commissionRate)} comissão`}
                              <span className='font-normal text-muted-foreground'>
                                {' · '}
                                {pct(p.commissionRate)}
                              </span>
                            </div>
                          ) : null}
                        </div>
                        {p.shopName ? (
                          <div className='flex items-center gap-1 text-xs text-muted-foreground'>
                            <Store className='size-3 shrink-0' />
                            <span className='truncate'>{p.shopName}</span>
                          </div>
                        ) : null}

                        {/* Link do produto + ações (navegar / copiar). */}
                        <div className='mt-1 flex items-center gap-1'>
                          <span className='min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground'>
                            {url.replace('https://', '')}
                          </span>
                          <a
                            href={url}
                            target='_blank'
                            rel='noreferrer'
                            title='Abrir na Shopee'
                            className='inline-flex size-7 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
                          >
                            <ExternalLink className='size-3.5' />
                            <span className='sr-only'>Abrir na Shopee</span>
                          </a>
                          <button
                            type='button'
                            onClick={() => copyLink(url)}
                            title='Copiar link'
                            className='inline-flex size-7 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
                          >
                            <Copy className='size-3.5' />
                            <span className='sr-only'>Copiar link</span>
                          </button>
                        </div>
                      </div>
                    </div>
                    )
                  })}
                </div>

                <div ref={sentinelRef} />
                {isFetchingNextPage ? (
                  <div className='flex justify-center py-4'>
                    <Loader2 className='size-4 animate-spin text-muted-foreground' />
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </Main>
    </>
  )
}
