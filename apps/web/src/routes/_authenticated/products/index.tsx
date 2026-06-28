import { createFileRoute } from '@tanstack/react-router'
import { Products } from '@/features/products'

type ProductsSearch = { official?: boolean; extra?: boolean }

export const Route = createFileRoute('/_authenticated/products/')({
  // Badge filters live in the URL (shareable): `?official=true` / `?extra=true`.
  validateSearch: (search: Record<string, unknown>): ProductsSearch => ({
    official:
      search.official === true || search.official === 'true' ? true : undefined,
    extra: search.extra === true || search.extra === 'true' ? true : undefined,
  }),
  component: Products,
})
