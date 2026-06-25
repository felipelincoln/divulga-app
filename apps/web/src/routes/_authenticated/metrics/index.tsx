import { createFileRoute } from '@tanstack/react-router'
import { Metricas } from '@/features/metrics'

export const Route = createFileRoute('/_authenticated/metrics/')({
  component: Metricas,
})
