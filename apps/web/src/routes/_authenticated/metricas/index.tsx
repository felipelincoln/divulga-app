import { createFileRoute } from '@tanstack/react-router'
import { Metricas } from '@/features/metricas'

export const Route = createFileRoute('/_authenticated/metricas/')({
  component: Metricas,
})
