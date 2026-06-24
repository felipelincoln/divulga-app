import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Bell, DollarSign, MousePointerClick, Send } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

export function Dashboard() {
  const trpc = useTRPC()

  // Janela de 30 dias p/ os KPIs de métricas (metricas.visaoGeral exige
  // { desde, ate }). useMemo p/ não recriar as datas a cada render (evita
  // refetch infinito por mudança de input).
  const janela = useMemo(() => {
    const ate = new Date()
    const desde = new Date(ate.getTime() - 30 * 24 * 60 * 60 * 1000)
    // O input do procedure é `{ desde: Date; ate: Date }` (server usa
    // z.coerce.date). Passamos Date direto — o httpBatchLink serializa p/ ISO no
    // transporte e o z.coerce.date reconstrói a Date no servidor.
    return { desde, ate }
  }, [])

  // ── CARDS REAIS (tRPC) ──────────────────────────────────────────────────────
  // Contagem de campanhas (deriva de campanhas.list), badge de avisos não-lidos
  // e a visão geral de métricas (cliques + comissão estimada).
  const campanhasQ = useQuery(trpc.campanhas.list.queryOptions({}))
  const avisosQ = useQuery(trpc.notificacoes.unreadCount.queryOptions())
  const metricasQ = useQuery(trpc.metricas.visaoGeral.queryOptions(janela))

  const totalCampanhas = campanhasQ.data?.items.length
  const avisosNaoLidos = avisosQ.data?.total
  // visaoGeral devolve cada métrica como { valor, fonte_confiabilidade, janela }.
  const cliques = metricasQ.data?.cliques.valor
  const comissao = metricasQ.data?.comissao_estimada.valor

  const brl = (v: number) =>
    v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search className='me-auto' />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Início</h1>
        </div>
        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
              {/* REAL: comissão estimada (30d) via metricas.visaoGeral. */}
              <Card>
                <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                  <CardTitle className='text-sm font-medium'>
                    Comissão (30d)
                  </CardTitle>
                  <DollarSign className='h-4 w-4 text-muted-foreground' />
                </CardHeader>
                <CardContent>
                  {metricasQ.isLoading ? (
                    <Skeleton className='h-8 w-28' />
                  ) : (
                    <div className='text-2xl font-bold'>
                      {comissao !== undefined ? brl(comissao) : '—'}
                    </div>
                  )}
                  <p className='text-xs text-muted-foreground'>
                    estimada · últimos 30 dias
                  </p>
                </CardContent>
              </Card>
              {/* REAL: cliques atribuídos (30d) via metricas.visaoGeral. */}
              <Card>
                <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                  <CardTitle className='text-sm font-medium'>
                    Cliques (30d)
                  </CardTitle>
                  <MousePointerClick className='h-4 w-4 text-muted-foreground' />
                </CardHeader>
                <CardContent>
                  {metricasQ.isLoading ? (
                    <Skeleton className='h-8 w-20' />
                  ) : (
                    <div className='text-2xl font-bold'>
                      {cliques !== undefined
                        ? cliques.toLocaleString('pt-BR')
                        : '—'}
                    </div>
                  )}
                  <p className='text-xs text-muted-foreground'>
                    atribuídos · últimos 30 dias
                  </p>
                </CardContent>
              </Card>
              {/* REAL: contagem de campanhas via campanhas.list. */}
              <Card>
                <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                  <CardTitle className='text-sm font-medium'>
                    Campanhas
                  </CardTitle>
                  <Send className='h-4 w-4 text-muted-foreground' />
                </CardHeader>
                <CardContent>
                  {campanhasQ.isLoading ? (
                    <Skeleton className='h-8 w-12' />
                  ) : (
                    <div className='text-2xl font-bold'>
                      {totalCampanhas ?? '—'}
                    </div>
                  )}
                  <p className='text-xs text-muted-foreground'>
                    ativas e em rascunho
                  </p>
                </CardContent>
              </Card>
              {/* REAL: avisos não-lidos via notificacoes.unreadCount. */}
              <Card>
                <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                  <CardTitle className='text-sm font-medium'>
                    Avisos não lidos
                  </CardTitle>
                  <Bell className='h-4 w-4 text-muted-foreground' />
                </CardHeader>
                <CardContent>
                  {avisosQ.isLoading ? (
                    <Skeleton className='h-8 w-12' />
                  ) : (
                    <div className='text-2xl font-bold'>
                      {avisosNaoLidos ?? '—'}
                    </div>
                  )}
                  <p className='text-xs text-muted-foreground'>
                    notificações pendentes
                  </p>
                </CardContent>
              </Card>
        </div>
      </Main>
    </>
  )
}
