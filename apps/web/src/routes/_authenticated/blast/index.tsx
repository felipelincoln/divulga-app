import { createFileRoute } from '@tanstack/react-router'
import { QuickBlast } from '@/features/blast'

export const Route = createFileRoute('/_authenticated/blast/')({
  component: QuickBlast,
})
