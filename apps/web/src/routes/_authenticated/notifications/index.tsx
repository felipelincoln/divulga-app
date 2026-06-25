import { createFileRoute } from '@tanstack/react-router'
import { Notificacoes } from '@/features/notifications'

export const Route = createFileRoute('/_authenticated/notifications/')({
  component: Notificacoes,
})
