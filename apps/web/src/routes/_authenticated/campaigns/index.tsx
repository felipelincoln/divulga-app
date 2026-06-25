import { createFileRoute } from '@tanstack/react-router'
import { Campanhas } from '@/features/campaigns'

export const Route = createFileRoute('/_authenticated/campaigns/')({
  component: Campanhas,
})
