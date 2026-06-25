import { createFileRoute } from '@tanstack/react-router'
import { Grupos } from '@/features/groups'

export const Route = createFileRoute('/_authenticated/groups/')({
  component: Grupos,
})
