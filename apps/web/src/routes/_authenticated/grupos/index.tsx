import { createFileRoute } from '@tanstack/react-router'
import { Grupos } from '@/features/grupos'

export const Route = createFileRoute('/_authenticated/grupos/')({
  component: Grupos,
})
