import { createFileRoute } from '@tanstack/react-router'
import { Notificacoes } from '@/features/notificacoes'

export const Route = createFileRoute('/_authenticated/notificacoes/')({
  component: Notificacoes,
})
