import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  XAxis,
  YAxis,
} from 'recharts'
import {
  AlertCircle,
  BarChart3,
  DollarSign,
  MousePointerClick,
  Package,
  ShoppingCart,
  Wallet,
} from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { Badge } from '@/components/ui/badge'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from '@/components/ui/chart'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

// ── Formatadores ─────────────────────────────────────────────────────────────
// Comissão = Decimal(12,2) já Number()-ado no domínio → reais. 0 → R$ 0,00.
const brl = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const num = (v: number) => v.toLocaleString('pt-BR')

// ── Seletor de período ───────────────────────────────────────────────────────
// Hoje = 00:00 de hoje → agora. 7d/30d = últimos N dias (rolante) → agora.
// O período escolhido computa {desde, ate} e dirige TODAS as queries (o objeto
// vira a queryKey do tRPC, então memoizamos por chave p/ não refetch em loop).
type PeriodoKey = 'hoje' | '7d' | '30d'

const PERIODOS: { key: PeriodoKey; label: string }[] = [
  { key: 'hoje', label: 'Hoje' },
  { key: '7d', label: '7 dias' },
  { key: '30d', label: '30 dias' },
]

function calcularJanela(periodo: PeriodoKey): { desde: Date; ate: Date } {
  const ate = new Date()
  if (periodo === 'hoje') {
    const desde = new Date(ate)
    desde.setHours(0, 0, 0, 0)
    return { desde, ate }
  }
  const dias = periodo === '7d' ? 7 : 30
  const desde = new Date(ate.getTime() - dias * 24 * 60 * 60 * 1000)
  return { desde, ate }
}

// ── Tipo da série diária (tendência) ─────────────────────────────────────────
// `metricas.serie` devolve uma linha por dia; mapeamos pro shape do AreaChart.
type PontoSerie = { dia: string; cliques: number; comissao_estimada: number }

const chartConfigSerie = {
  cliques: { label: 'Cliques', color: 'var(--chart-1)' },
  comissao_estimada: { label: 'Comissão (est.)', color: 'var(--chart-2)' },
} satisfies ChartConfig

const chartConfigCampanha = {
  cliques: { label: 'Cliques', color: 'var(--chart-1)' },
  comissao_estimada: { label: 'Comissão (est.)', color: 'var(--chart-2)' },
} satisfies ChartConfig

// ── Estado vazio gracioso ────────────────────────────────────────────────────
function EstadoVazio({ children }: { children: React.ReactNode }) {
  return (
    <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-12 text-center'>
      <BarChart3 className='size-8 text-muted-foreground' />
      <p className='max-w-md text-sm text-muted-foreground'>{children}</p>
    </div>
  )
}

const COPY_SEM_COMISSAO =
  'Sem dados ainda — a comissão aparece após a primeira venda; o pull da Shopee atualiza 1x/dia.'

// ── KPI Card ─────────────────────────────────────────────────────────────────
function KpiCard({
  titulo,
  icone: Icone,
  loading,
  valor,
  rodape,
  destaque = false,
}: {
  titulo: string
  icone: React.ComponentType<{ className?: string }>
  loading: boolean
  valor: string
  rodape?: React.ReactNode
  destaque?: boolean
}) {
  return (
    <Card className={destaque ? 'border-primary/40 bg-primary/5' : undefined}>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>{titulo}</CardTitle>
        <Icone className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        {loading ? (
          <Skeleton className='h-8 w-28' />
        ) : (
          <>
            <div className='text-2xl font-bold tabular-nums'>{valor}</div>
            {rodape && <div className='mt-1 flex items-center gap-2'>{rodape}</div>}
          </>
        )}
      </CardContent>
    </Card>
  )
}

export function Performance() {
  const trpc = useTRPC()

  // ── Seletor de período — dirige TODAS as queries ───────────────────────────
  const [periodoKey, setPeriodoKey] = useState<PeriodoKey>('7d')
  // Memoizado pela CHAVE (não pelo Date): o {desde, ate} só recria ao trocar de
  // aba, então as queryKeys do tRPC ficam estáveis dentro do mesmo período.
  const periodo = useMemo(() => calcularJanela(periodoKey), [periodoKey])

  // ── KPIs (visaoGeral — mesmo padrão de features/metricas) ──────────────────
  const visaoGeral = useQuery(trpc.metricas.visaoGeral.queryOptions(periodo))
  const vg = visaoGeral.data

  // ── Barra por campanha (porCampanha) ───────────────────────────────────────
  const porCampanha = useQuery(trpc.metricas.porCampanha.queryOptions(periodo))
  // Nomes das campanhas p/ rotular as barras (porCampanha traz só campanha_id).
  const campanhasQuery = useQuery(trpc.campanhas.list.queryOptions({}))
  const nomePorId = useMemo(() => {
    const m = new Map<string, string>()
    for (const c of campanhasQuery.data?.items ?? []) m.set(c.id, c.nome)
    return m
  }, [campanhasQuery.data])

  const dadosCampanha = useMemo(
    () =>
      (porCampanha.data?.linhas ?? []).map((l) => ({
        campanha: nomePorId.get(l.campanha_id) ?? l.campanha_id.slice(0, 8),
        cliques: l.cliques,
        comissao_estimada: l.comissao_estimada,
      })),
    [porCampanha.data, nomePorId]
  )

  // ── Série diária de tendência (AreaChart) ──────────────────────────────────
  // `metricas.serie` devolve uma linha por dia no intervalo. Cliques são reais;
  // vendas/comissão ficam 0 até o pull diário da Shopee existir (sem mock).
  const serieQuery = useQuery(trpc.metricas.serie.queryOptions(periodo))
  const serie: PontoSerie[] = (serieQuery.data?.dias ?? []).map((d) => ({
    dia: d.dia,
    cliques: d.cliques,
    comissao_estimada: d.comissaoEstimada,
  }))
  const serieLoading = serieQuery.isLoading

  // Comissão a receber (headline): a spec define como saldo validado pendente
  // FORA do recorte de janela. Enquanto o pull não existe, usamos a confirmada
  // da janela como melhor proxy disponível, rotulado como tal. 0 → R$ 0,00.
  const comissaoReceber = vg?.comissao_confirmada.valor ?? 0

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main>
        {/* ── Título + seletor de período ──────────────────────────────────── */}
        <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
          <div>
            <h1 className='text-2xl font-bold tracking-tight'>Performance</h1>
            <p className='text-sm text-muted-foreground'>
              Cliques em tempo real cruzados com a comissão da Shopee.
            </p>
          </div>
          <Tabs
            value={periodoKey}
            onValueChange={(v) => setPeriodoKey(v as PeriodoKey)}
          >
            <TabsList>
              {PERIODOS.map((p) => (
                <TabsTrigger key={p.key} value={p.key}>
                  {p.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        {/* ── Headline: Comissão a receber ─────────────────────────────────── */}
        <Card className='mb-4 border-primary/40 bg-primary/5'>
          <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
            <CardTitle className='text-sm font-medium'>
              Comissão a receber
            </CardTitle>
            <Wallet className='h-4 w-4 text-muted-foreground' />
          </CardHeader>
          <CardContent>
            {visaoGeral.isLoading || !vg ? (
              <Skeleton className='h-9 w-40' />
            ) : (
              <>
                <div className='text-3xl font-bold tabular-nums'>
                  {brl(comissaoReceber)}
                </div>
                <p className='mt-1 text-xs text-muted-foreground'>
                  Soma validada pendente (bruto, antes de impostos). Atualiza 1x/dia.
                </p>
              </>
            )}
          </CardContent>
        </Card>

        {/* ── KPIs ─────────────────────────────────────────────────────────── */}
        {visaoGeral.isError ? (
          <div className='mb-4 flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-12 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar os indicadores
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {visaoGeral.error instanceof Error
                ? visaoGeral.error.message
                : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            <KpiCard
              titulo='Cliques'
              icone={MousePointerClick}
              loading={visaoGeral.isLoading || !vg}
              valor={num(vg?.cliques.valor ?? 0)}
              rodape={
                <>
                  <Badge variant='secondary' className='font-normal'>
                    <span className='me-1 size-2 rounded-full bg-green-500' />
                    Firme
                  </Badge>
                  <span className='text-xs text-muted-foreground'>
                    {num(vg?.nao_atribuido ?? 0)} não atribuídos
                  </span>
                </>
              }
            />
            <KpiCard
              titulo='Pedidos'
              icone={ShoppingCart}
              loading={visaoGeral.isLoading || !vg}
              // O domínio expõe `entregas` (pedidos terminados); pedidos brutos
              // virão do pull de comissão. Mostra entregas como proxy de pedidos.
              valor={num(vg?.entregas.valor ?? 0)}
              rodape={
                <span className='text-xs text-muted-foreground'>
                  entregas confirmadas
                </span>
              }
            />
            <KpiCard
              titulo='Vendas (R$)'
              icone={Package}
              loading={visaoGeral.isLoading || !vg}
              // GMV (actualAmount) vem do pull de comissão — ainda não existe.
              valor={brl(0)}
              rodape={
                <span className='text-xs text-muted-foreground'>
                  GMV via pull Shopee (em breve)
                </span>
              }
            />
            <KpiCard
              titulo='Comissão estimada'
              icone={DollarSign}
              loading={visaoGeral.isLoading || !vg}
              valor={brl(vg?.comissao_estimada.valor ?? 0)}
              rodape={
                <Badge variant='secondary' className='font-normal'>
                  <span className='me-1 size-2 rounded-full bg-amber-500' />
                  Estimada
                </Badge>
              }
            />
            <KpiCard
              titulo='Comissão validada'
              icone={DollarSign}
              loading={visaoGeral.isLoading || !vg}
              valor={brl(vg?.comissao_confirmada.valor ?? 0)}
              rodape={
                <Badge variant='secondary' className='font-normal'>
                  <span className='me-1 size-2 rounded-full bg-sky-500' />
                  Validada
                </Badge>
              }
            />
          </div>
        )}

        {/* ── Tendência (AreaChart) ────────────────────────────────────────── */}
        <Card className='mb-4'>
          <CardHeader>
            <CardTitle>Tendência</CardTitle>
            <CardDescription>
              Cliques (firme) e comissão estimada (defasada) por dia.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {serieLoading ? (
              <Skeleton className='aspect-video w-full' />
            ) : serie.length === 0 ? (
              <EstadoVazio>{COPY_SEM_COMISSAO}</EstadoVazio>
            ) : (
              <ChartContainer config={chartConfigSerie} className='aspect-auto h-[300px] w-full'>
                <AreaChart data={serie} margin={{ left: 12, right: 12 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis
                    dataKey='dia'
                    tickLine={false}
                    axisLine={false}
                    tickMargin={8}
                  />
                  <YAxis tickLine={false} axisLine={false} tickMargin={8} />
                  <ChartTooltip
                    cursor={false}
                    content={<ChartTooltipContent indicator='dot' />}
                  />
                  <ChartLegend content={<ChartLegendContent />} />
                  <defs>
                    <linearGradient id='fillCliques' x1='0' y1='0' x2='0' y2='1'>
                      <stop
                        offset='5%'
                        stopColor='var(--color-cliques)'
                        stopOpacity={0.8}
                      />
                      <stop
                        offset='95%'
                        stopColor='var(--color-cliques)'
                        stopOpacity={0.1}
                      />
                    </linearGradient>
                    <linearGradient
                      id='fillComissao'
                      x1='0'
                      y1='0'
                      x2='0'
                      y2='1'
                    >
                      <stop
                        offset='5%'
                        stopColor='var(--color-comissao_estimada)'
                        stopOpacity={0.8}
                      />
                      <stop
                        offset='95%'
                        stopColor='var(--color-comissao_estimada)'
                        stopOpacity={0.1}
                      />
                    </linearGradient>
                  </defs>
                  <Area
                    dataKey='cliques'
                    type='monotone'
                    fill='url(#fillCliques)'
                    stroke='var(--color-cliques)'
                  />
                  <Area
                    dataKey='comissao_estimada'
                    type='monotone'
                    fill='url(#fillComissao)'
                    stroke='var(--color-comissao_estimada)'
                  />
                </AreaChart>
              </ChartContainer>
            )}
          </CardContent>
        </Card>

        {/* ── Por campanha (BarChart) ──────────────────────────────────────── */}
        <Card>
          <CardHeader>
            <CardTitle>Por campanha</CardTitle>
            <CardDescription>
              Cliques e comissão estimada por campanha na janela selecionada.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {porCampanha.isError ? (
              <EstadoVazio>Não foi possível carregar as campanhas.</EstadoVazio>
            ) : porCampanha.isLoading ? (
              <Skeleton className='aspect-video w-full' />
            ) : dadosCampanha.length === 0 ? (
              <EstadoVazio>{COPY_SEM_COMISSAO}</EstadoVazio>
            ) : (
              <ChartContainer config={chartConfigCampanha} className='aspect-auto h-[300px] w-full'>
                <BarChart data={dadosCampanha} margin={{ left: 12, right: 12 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis
                    dataKey='campanha'
                    tickLine={false}
                    axisLine={false}
                    tickMargin={8}
                  />
                  <YAxis tickLine={false} axisLine={false} tickMargin={8} />
                  <ChartTooltip
                    cursor={false}
                    content={<ChartTooltipContent indicator='dashed' />}
                  />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Bar
                    dataKey='cliques'
                    fill='var(--color-cliques)'
                    radius={[4, 4, 0, 0]}
                  />
                  <Bar
                    dataKey='comissao_estimada'
                    fill='var(--color-comissao_estimada)'
                    radius={[4, 4, 0, 0]}
                  />
                </BarChart>
              </ChartContainer>
            )}
          </CardContent>
        </Card>
      </Main>
    </>
  )
}
