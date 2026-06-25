import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertCircle,
  DollarSign,
  MousePointerClick,
  Users,
} from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'

// ── Formatadores ─────────────────────────────────────────────────────────────
// Comissão = Decimal(12,2) já Number()-ado no domínio → reais (ex.: 38.5).
// 0 deve aparecer como R$ 0,00, nunca "—".
const brl = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
// Inteiros (cliques, leitores, entregas) → 0 aparece como 0.
const num = (v: number) => v.toLocaleString('pt-BR')

// ── Selo de confiabilidade ───────────────────────────────────────────────────
// Cada KPI carrega `fonte_confiabilidade`: firme (clique, tempo real) |
// defasada (comissão Shopee, ~D+1) | piso (recibo de leitura, cota inferior).
type SourceReliability = 'firm' | 'lagged' | 'floor'
const reliabilityInfo: Record<SourceReliability, { label: string; dot: string }> = {
  firm: { label: 'Firme', dot: 'bg-green-500' },
  lagged: { label: 'Defasada', dot: 'bg-amber-500' },
  floor: { label: 'Piso', dot: 'bg-sky-500' },
}

function ReliabilityBadge({ source }: { source: string }) {
  const info = reliabilityInfo[source as SourceReliability] ?? {
    label: source,
    dot: 'bg-muted-foreground',
  }
  return (
    <Badge variant='secondary' className='font-normal'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

// Janela padrão: últimos 30 dias.
function window30d() {
  const until = new Date()
  const since = new Date(until.getTime() - 30 * 24 * 60 * 60 * 1000)
  return { since, until }
}

export function Metrics() {
  const trpc = useTRPC()

  // date-range default 30d — memoizado p/ não recriar Date a cada render
  // (evita refetch em loop, já que o input vira a queryKey).
  const period = useMemo(() => window30d(), [])

  // ── VISÃO GERAL (cards de resumo) ──────────────────────────────────────────
  const overview = useQuery(trpc.metrics.overview.queryOptions(period))

  // ── Campanha-alvo p/ por-grupo e funnel (ambos exigem campaignId) ────────────
  // por-grupo e funnel são por-campanha; selecionamos uma campanha (default =
  // a primeira da lista) p/ alimentar as duas consultas.
  const campaignsQuery = useQuery(trpc.campaigns.list.queryOptions({}))
  const campaigns = campaignsQuery.data?.items ?? []
  const [campaignId, setCampaignId] = useState<string | undefined>(undefined)
  const selectedCampaign = campaignId ?? campaigns[0]?.id

  const byGroup = useQuery(
    trpc.metrics.byGroup.queryOptions(
      { campaignId: selectedCampaign!, ...period },
      { enabled: !!selectedCampaign }
    )
  )

  const funnel = useQuery(
    trpc.metrics.funnel.queryOptions(
      { campaignId: selectedCampaign!, ...period },
      { enabled: !!selectedCampaign }
    )
  )

  const ov = overview.data
  const groupRows = byGroup.data?.rows ?? []

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-2 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Métricas</h1>
          <span className='text-xs text-muted-foreground'>Últimos 30 dias</span>
        </div>

        {/* ── CARDS DE RESUMO (overview) ──────────────────────────────────── */}
        {overview.isError ? (
          <div className='mb-4 flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-12 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar o resumo
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {overview.error instanceof Error
                ? overview.error.message
                : 'Tente novamente.'}
            </p>
          </div>
        ) : (
          <div className='mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {/* Cliques — FIRME */}
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Cliques</CardTitle>
                <MousePointerClick className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {overview.isLoading || !ov ? (
                  <Skeleton className='h-8 w-24' />
                ) : (
                  <>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(ov.clicks.value)}
                    </div>
                    <div className='mt-1 flex items-center gap-2'>
                      <ReliabilityBadge
                        source={ov.clicks.source_reliability}
                      />
                      <span className='text-xs text-muted-foreground'>
                        {num(ov.unattributed)} não atribuídos
                      </span>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>

            {/* Comissão confirmada — DEFASADA */}
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>
                  Comissão confirmada
                </CardTitle>
                <DollarSign className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {overview.isLoading || !ov ? (
                  <Skeleton className='h-8 w-32' />
                ) : (
                  <>
                    <div className='text-2xl font-bold tabular-nums'>
                      {brl(ov.confirmed_commission.value)}
                    </div>
                    <div className='mt-1 flex items-center gap-2'>
                      <ReliabilityBadge
                        source={ov.confirmed_commission.source_reliability}
                      />
                      <span className='text-xs text-muted-foreground'>
                        est. {brl(ov.estimated_commission.value)}
                      </span>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>

            {/* Leitores distintos — PISO */}
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>
                  Leitores distintos
                </CardTitle>
                <Users className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {overview.isLoading || !ov ? (
                  <Skeleton className='h-8 w-24' />
                ) : (
                  <>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(ov.distinct_readers.value)}
                    </div>
                    <div className='mt-1 flex items-center gap-2'>
                      <ReliabilityBadge
                        source={ov.distinct_readers.source_reliability}
                      />
                      <span className='text-xs text-muted-foreground'>
                        {num(ov.deliveries.value)} entregas
                      </span>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </div>
        )}

        {/* ── FUNIL (envio → clique → conversão) ────────────────────────────── */}
        <Card className='mb-4'>
          <CardHeader className='flex flex-row items-center justify-between space-y-0'>
            <CardTitle>Funil</CardTitle>
            {/* Seletor de campanha — alimenta funil + por-grupo (ambos exigem
                campaignId). */}
            <Select
              value={selectedCampaign ?? ''}
              onValueChange={setCampaignId}
              disabled={campaigns.length === 0}
            >
              <SelectTrigger className='w-[220px]'>
                <SelectValue placeholder='Selecione uma campanha' />
              </SelectTrigger>
              <SelectContent>
                {campaigns.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </CardHeader>
          <CardContent>
            {!selectedCampaign ? (
              <p className='py-8 text-center text-sm text-muted-foreground'>
                {campaignsQuery.isLoading
                  ? 'Carregando campanhas…'
                  : 'Crie uma campanha para ver o funil.'}
              </p>
            ) : funnel.isError ? (
              <p className='py-8 text-center text-sm text-muted-foreground'>
                Não foi possível carregar o funil.
              </p>
            ) : funnel.isLoading || !funnel.data ? (
              <div className='grid gap-4 sm:grid-cols-3'>
                {Array.from({ length: 3 }).map((_, i) => (
                  <Skeleton key={i} className='h-16' />
                ))}
              </div>
            ) : (
              <>
                <div className='grid gap-4 sm:grid-cols-3'>
                  <div>
                    <div className='text-xs text-muted-foreground'>Envios</div>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(funnel.data.send)}
                    </div>
                  </div>
                  <div>
                    <div className='flex items-center gap-2 text-xs text-muted-foreground'>
                      Cliques <ReliabilityBadge source='firme' />
                    </div>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(funnel.data.click)}
                    </div>
                  </div>
                  <div>
                    <div className='flex items-center gap-2 text-xs text-muted-foreground'>
                      Conversões <ReliabilityBadge source='defasada' />
                    </div>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(funnel.data.conversion)}
                    </div>
                    <div className='text-xs text-muted-foreground'>
                      {brl(funnel.data.confirmed_commission)} confirmada
                    </div>
                  </div>
                </div>
                {funnel.data.no_affiliate && (
                  <p className='mt-4 text-xs text-muted-foreground'>
                    Conta sem chaves Shopee: o funnel para no clique (sem
                    afiliado = sem comissão).
                  </p>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* ── POR GRUPO (byGroup da campanha selecionada) ──────────────────── */}
        <Card>
          <CardHeader>
            <CardTitle>Desempenho por grupo</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Grupo</TableHead>
                  <TableHead className='text-end'>Cliques</TableHead>
                  <TableHead className='text-end'>Conversões</TableHead>
                  <TableHead className='text-end'>Comissão</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!selectedCampaign ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className='py-12 text-center text-sm text-muted-foreground'
                    >
                      {campaignsQuery.isLoading
                        ? 'Carregando campanhas…'
                        : 'Crie uma campanha para ver o desempenho por grupo.'}
                    </TableCell>
                  </TableRow>
                ) : byGroup.isError ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className='py-12 text-center text-sm text-muted-foreground'
                    >
                      Não foi possível carregar os grupos.
                    </TableCell>
                  </TableRow>
                ) : byGroup.isLoading ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className='h-4 w-40' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-12' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-12' />
                      </TableCell>
                      <TableCell className='text-end'>
                        <Skeleton className='ms-auto h-4 w-16' />
                      </TableCell>
                    </TableRow>
                  ))
                ) : groupRows.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className='py-12 text-center text-sm text-muted-foreground'
                    >
                      Sem dados para esta campanha na janela de 30 dias.
                    </TableCell>
                  </TableRow>
                ) : (
                  groupRows.map((g) => (
                    <TableRow
                      key={g.group_id}
                      className={cn(g.dead_group && 'text-muted-foreground')}
                    >
                      <TableCell className='font-medium'>
                        <div className='flex items-center gap-2'>
                          {/* WIRE: byGroup traz group_id, não o nome do grupo.
                              Exibimos o id até o router expor um rótulo. */}
                          <span className='font-mono text-xs'>{g.group_id}</span>
                          {g.dead_group && (
                            <Badge variant='secondary'>
                              <span className='me-1 size-2 rounded-full bg-muted-foreground' />
                              Parado
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {num(g.clicks)}
                      </TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {num(g.conversions)}
                      </TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {brl(g.confirmed_commission)}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </Main>
    </>
  )
}
