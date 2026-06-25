import { createFileRoute } from '@tanstack/react-router'
import { Metrics } from '@/features/metrics'

export const Route = createFileRoute('/_authenticated/metrics/')({
  component: Metrics,
})
