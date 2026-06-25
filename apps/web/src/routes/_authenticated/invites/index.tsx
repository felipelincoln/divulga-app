import { createFileRoute } from '@tanstack/react-router'
import { Convites } from '@/features/invites'

export const Route = createFileRoute('/_authenticated/invites/')({
  component: Convites,
})
