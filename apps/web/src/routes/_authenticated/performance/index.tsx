import { createFileRoute } from '@tanstack/react-router'
import { Performance } from '@/features/performance'

export const Route = createFileRoute('/_authenticated/performance/')({
  component: Performance,
})
