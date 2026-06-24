import { useQuery } from '@tanstack/react-query'
import { Smartphone, Users, UsersRound } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

export function Dashboard() {
  const trpc = useTRPC()

  // Resumo do painel inicial: chips conectados, grupos cobertos ativos e total
  // de membros — agregados no servidor (inicio.resumo), sob RLS por conta.
  const resumoQ = useQuery(trpc.inicio.resumo.queryOptions())
  const r = resumoQ.data

  const num = (v: number) => v.toLocaleString('pt-BR')

  const cards = [
    {
      titulo: 'Chips conectados',
      icone: Smartphone,
      valor: r?.chipsConectados,
      rodape: 'sessões WhatsApp abertas',
    },
    {
      titulo: 'Grupos cobertos ativos',
      icone: Users,
      valor: r?.gruposCobertosAtivos,
      rodape: 'ativos e atendidos por um chip',
    },
    {
      titulo: 'Total de membros',
      icone: UsersRound,
      valor: r?.totalMembros,
      rodape: 'somados nos grupos cobertos',
    },
  ]

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search className='me-auto' />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Início</h1>
        </div>
        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
          {cards.map((c) => (
            <Card key={c.titulo}>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>
                  {c.titulo}
                </CardTitle>
                <c.icone className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {resumoQ.isLoading ? (
                  <Skeleton className='h-8 w-16' />
                ) : (
                  <div className='text-2xl font-bold tabular-nums'>
                    {c.valor !== undefined ? num(c.valor) : '—'}
                  </div>
                )}
                <p className='text-xs text-muted-foreground'>{c.rodape}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </Main>
    </>
  )
}
