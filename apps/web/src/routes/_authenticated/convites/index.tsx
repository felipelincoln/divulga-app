import { createFileRoute } from '@tanstack/react-router'
import { Convites } from '@/features/convites'

export const Route = createFileRoute('/_authenticated/convites/')({
  component: Convites,
})
