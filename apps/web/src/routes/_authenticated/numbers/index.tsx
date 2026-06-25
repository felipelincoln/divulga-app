import { createFileRoute } from '@tanstack/react-router'
import { Numeros } from '@/features/numbers'

export const Route = createFileRoute('/_authenticated/numbers/')({
  component: Numeros,
})
