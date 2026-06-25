import { createFileRoute } from '@tanstack/react-router'
import { DisparoRapido } from '@/features/blast'

export const Route = createFileRoute('/_authenticated/blast/')({
  component: DisparoRapido,
})
