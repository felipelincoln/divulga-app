import { createFileRoute } from '@tanstack/react-router'
import { Cupons } from '@/features/coupons'

export const Route = createFileRoute('/_authenticated/coupons/')({
  component: Cupons,
})
