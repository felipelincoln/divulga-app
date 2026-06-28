import { useEffect, useRef, useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import {
  AlertCircle,
  BadgeCheck,
  Loader2,
  Package,
  Search as SearchIcon,
  Store,
  Zap,
} from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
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

  // Debounced SERVER-side search (spans the whole catalog, not just loaded pages).
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 300)
    return () => clearTimeout(t)
  }, [q])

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
      { search: search || undefined, limit: 40 },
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

          <div className='relative mb-4 max-w-sm'>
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
            ) : items.length === 0 ? (
              <div className='flex flex-col items-center gap-2 py-16 text-center text-muted-foreground'>
                <Package className='size-8' />
                <p className='text-sm'>
                  {search
                    ? 'Nenhum produto encontrado.'
                    : 'Nenhum produto ainda. Envie um link e ele aparece aqui.'}
                </p>
              </div>
            ) : (
              <>
                <div className='grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5'>
                  {items.map((p) => (
                    <a
                      key={p.id}
                      href={`https://shopee.com.br/product/${p.shopId}/${p.itemId}`}
                      target='_blank'
                      rel='noreferrer'
                      className='group flex flex-col overflow-hidden rounded-lg border transition-colors hover:border-primary/50 hover:bg-accent/40'
                    >
                      <div className='relative'>
                        <ProductThumb product={p} />
                        {p.isOfficial ? (
                          <span className='absolute left-1.5 top-1.5 flex items-center gap-0.5 rounded bg-orange-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm'>
                            <BadgeCheck className='size-3' />
                            Oficial
                          </span>
                        ) : null}
                        {p.sellerCommissionRate && p.sellerCommissionRate > 0 ? (
                          <span className='absolute end-1.5 top-1.5 flex items-center gap-0.5 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm'>
                            <Zap className='size-3' />
                            Extra
                          </span>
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
                        <div className='text-[11px] text-muted-foreground'>
                          Enviado {p.timesSent}×
                        </div>
                      </div>
                    </a>
                  ))}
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
