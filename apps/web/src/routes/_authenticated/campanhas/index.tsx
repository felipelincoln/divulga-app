import { createFileRoute } from '@tanstack/react-router'
import { Campanhas } from '@/features/campanhas'

export const Route = createFileRoute('/_authenticated/campanhas/')({
  component: Campanhas,
})
