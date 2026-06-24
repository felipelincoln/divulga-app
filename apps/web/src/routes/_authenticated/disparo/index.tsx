import { createFileRoute } from '@tanstack/react-router'
import { DisparoRapido } from '@/features/disparo'

export const Route = createFileRoute('/_authenticated/disparo/')({
  component: DisparoRapido,
})
