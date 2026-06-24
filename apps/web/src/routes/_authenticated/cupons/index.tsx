import { createFileRoute } from '@tanstack/react-router'
import { Cupons } from '@/features/cupons'

export const Route = createFileRoute('/_authenticated/cupons/')({
  component: Cupons,
})
