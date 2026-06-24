import { createFileRoute } from '@tanstack/react-router'
import { Numeros } from '@/features/numeros'

export const Route = createFileRoute('/_authenticated/numeros/')({
  component: Numeros,
})
