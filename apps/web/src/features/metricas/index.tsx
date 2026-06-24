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
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'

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
type Fonte = 'firme' | 'defasada' | 'piso'
const fonteInfo: Record<Fonte, { label: string; dot: string }> = {
  firme: { label: 'Firme', dot: 'bg-green-500' },
  defasada: { label: 'Defasada', dot: 'bg-amber-500' },
  piso: { label: 'Piso', dot: 'bg-sky-500' },
}

function SeloConfiabilidade({ fonte }: { fonte: string }) {
  const info = fonteInfo[fonte as Fonte] ?? {
    label: fonte,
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
function janela30d() {
  const ate = new Date()
  const desde = new Date(ate.getTime() - 30 * 24 * 60 * 60 * 1000)
  return { desde, ate }
}

export function Metricas() {
  const trpc = useTRPC()

  // date-range default 30d — memoizado p/ não recriar Date a cada render
  // (evita refetch em loop, já que o input vira a queryKey).
  const periodo = useMemo(() => janela30d(), [])

  // ── VISÃO GERAL (cards de resumo) ──────────────────────────────────────────
  const visaoGeral = useQuery(trpc.metricas.visaoGeral.queryOptions(periodo))

  // ── Campanha-alvo p/ por-grupo e funil (ambos exigem campanhaId) ────────────
  // por-grupo e funil são por-campanha; selecionamos uma campanha (default =
  // a primeira da lista) p/ alimentar as duas consultas.
  const campanhasQuery = useQuery(trpc.campanhas.list.queryOptions({}))
  const campanhas = campanhasQuery.data?.items ?? []
  const [campanhaId, setCampanhaId] = useState<string | undefined>(undefined)
  const campanhaSelecionada = campanhaId ?? campanhas[0]?.id

  const porGrupo = useQuery(
    trpc.metricas.porGrupo.queryOptions(
      { campanhaId: campanhaSelecionada!, ...periodo },
      { enabled: !!campanhaSelecionada }
    )
  )

  const funil = useQuery(
    trpc.metricas.funil.queryOptions(
      { campanhaId: campanhaSelecionada!, ...periodo },
      { enabled: !!campanhaSelecionada }
    )
  )

  const vg = visaoGeral.data
  const linhasGrupo = porGrupo.data?.linhas ?? []

  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
        <ThemeSwitch />
        <ConfigDrawer />
        <ProfileDropdown />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-2 flex items-center justify-between space-y-2'>
          <h1 className='text-2xl font-bold tracking-tight'>Métricas</h1>
          <span className='text-xs text-muted-foreground'>Últimos 30 dias</span>
        </div>

        {/* ── CARDS DE RESUMO (visaoGeral) ──────────────────────────────────── */}
        {visaoGeral.isError ? (
          <div className='mb-4 flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-12 text-center'>
            <AlertCircle className='size-8 text-destructive' />
            <p className='text-sm font-medium'>
              Não foi possível carregar o resumo
            </p>
            <p className='max-w-sm text-xs text-muted-foreground'>
              {visaoGeral.error instanceof Error
                ? visaoGeral.error.message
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
                {visaoGeral.isLoading || !vg ? (
                  <Skeleton className='h-8 w-24' />
                ) : (
                  <>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(vg.cliques.valor)}
                    </div>
                    <div className='mt-1 flex items-center gap-2'>
                      <SeloConfiabilidade
                        fonte={vg.cliques.fonte_confiabilidade}
                      />
                      <span className='text-xs text-muted-foreground'>
                        {num(vg.nao_atribuido)} não atribuídos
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
                {visaoGeral.isLoading || !vg ? (
                  <Skeleton className='h-8 w-32' />
                ) : (
                  <>
                    <div className='text-2xl font-bold tabular-nums'>
                      {brl(vg.comissao_confirmada.valor)}
                    </div>
                    <div className='mt-1 flex items-center gap-2'>
                      <SeloConfiabilidade
                        fonte={vg.comissao_confirmada.fonte_confiabilidade}
                      />
                      <span className='text-xs text-muted-foreground'>
                        est. {brl(vg.comissao_estimada.valor)}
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
                {visaoGeral.isLoading || !vg ? (
                  <Skeleton className='h-8 w-24' />
                ) : (
                  <>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(vg.leitores_distintos.valor)}
                    </div>
                    <div className='mt-1 flex items-center gap-2'>
                      <SeloConfiabilidade
                        fonte={vg.leitores_distintos.fonte_confiabilidade}
                      />
                      <span className='text-xs text-muted-foreground'>
                        {num(vg.entregas.valor)} entregas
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
                campanhaId). */}
            <Select
              value={campanhaSelecionada ?? ''}
              onValueChange={setCampanhaId}
              disabled={campanhas.length === 0}
            >
              <SelectTrigger className='w-[220px]'>
                <SelectValue placeholder='Selecione uma campanha' />
              </SelectTrigger>
              <SelectContent>
                {campanhas.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.nome}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </CardHeader>
          <CardContent>
            {!campanhaSelecionada ? (
              <p className='py-8 text-center text-sm text-muted-foreground'>
                {campanhasQuery.isLoading
                  ? 'Carregando campanhas…'
                  : 'Crie uma campanha para ver o funil.'}
              </p>
            ) : funil.isError ? (
              <p className='py-8 text-center text-sm text-muted-foreground'>
                Não foi possível carregar o funil.
              </p>
            ) : funil.isLoading || !funil.data ? (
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
                      {num(funil.data.envio)}
                    </div>
                  </div>
                  <div>
                    <div className='flex items-center gap-2 text-xs text-muted-foreground'>
                      Cliques <SeloConfiabilidade fonte='firme' />
                    </div>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(funil.data.clique)}
                    </div>
                  </div>
                  <div>
                    <div className='flex items-center gap-2 text-xs text-muted-foreground'>
                      Conversões <SeloConfiabilidade fonte='defasada' />
                    </div>
                    <div className='text-2xl font-bold tabular-nums'>
                      {num(funil.data.conversao)}
                    </div>
                    <div className='text-xs text-muted-foreground'>
                      {brl(funil.data.comissao_confirmada)} confirmada
                    </div>
                  </div>
                </div>
                {funil.data.sem_afiliado && (
                  <p className='mt-4 text-xs text-muted-foreground'>
                    Conta sem chaves Shopee: o funil para no clique (sem
                    afiliado = sem comissão).
                  </p>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* ── POR GRUPO (porGrupo da campanha selecionada) ──────────────────── */}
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
                {!campanhaSelecionada ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className='py-12 text-center text-sm text-muted-foreground'
                    >
                      {campanhasQuery.isLoading
                        ? 'Carregando campanhas…'
                        : 'Crie uma campanha para ver o desempenho por grupo.'}
                    </TableCell>
                  </TableRow>
                ) : porGrupo.isError ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className='py-12 text-center text-sm text-muted-foreground'
                    >
                      Não foi possível carregar os grupos.
                    </TableCell>
                  </TableRow>
                ) : porGrupo.isLoading ? (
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
                ) : linhasGrupo.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className='py-12 text-center text-sm text-muted-foreground'
                    >
                      Sem dados para esta campanha na janela de 30 dias.
                    </TableCell>
                  </TableRow>
                ) : (
                  linhasGrupo.map((g) => (
                    <TableRow
                      key={g.grupo_id}
                      className={cn(g.grupo_morto && 'text-muted-foreground')}
                    >
                      <TableCell className='font-medium'>
                        <div className='flex items-center gap-2'>
                          {/* WIRE: porGrupo traz grupo_id, não o nome do grupo.
                              Exibimos o id até o router expor um rótulo. */}
                          <span className='font-mono text-xs'>{g.grupo_id}</span>
                          {g.grupo_morto && (
                            <Badge variant='secondary'>
                              <span className='me-1 size-2 rounded-full bg-muted-foreground' />
                              Parado
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {num(g.cliques)}
                      </TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {num(g.conversoes)}
                      </TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {brl(g.comissao_confirmada)}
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
