import { createFileRoute } from '@tanstack/react-router'
import { Variables } from '@/features/variables'

export const Route = createFileRoute('/_authenticated/variables/')({
  component: Variables,
})
