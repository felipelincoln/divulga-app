import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { useTRPC } from '@/lib/trpc'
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
  ChartTooltip,
  ChartTooltipContent,
} from '@/components/ui/chart'
import { Skeleton } from '@/components/ui/skeleton'

// Monochrome — tones of the template's neutral slate gray (hue ~257, low
// chroma), light/dark adaptive via the shadcn `theme` key. The order is
// INTERLEAVED, not a smooth ramp: consecutive chips land at far-apart
// lightness (index 0 = darkest, index 1 = lightest usable, then the gaps
// fill in). A smooth ramp made adjacent chips only ~0.11 L apart, which the
// gradient fill (faded to 10% opacity) washed into "the same gray". Wide
// spread + a 2px stroke keeps even 2 chips clearly distinct.
const CHART_GRAYS = [
  { light: 'oklch(0.40 0.03 257)', dark: 'oklch(0.86 0.02 257)' },
  { light: 'oklch(0.68 0.025 257)', dark: 'oklch(0.56 0.03 257)' },
  { light: 'oklch(0.53 0.03 257)', dark: 'oklch(0.72 0.025 257)' },
  { light: 'oklch(0.46 0.03 257)', dark: 'oklch(0.80 0.02 257)' },
  { light: 'oklch(0.61 0.028 257)', dark: 'oklch(0.64 0.03 257)' },
]

export function ChipActivityChart() {
  const trpc = useTRPC()

  // Per-chip, per-hour delivered sends for today (in the account tz) — the
  // stacked-area source. Account-scoped on the server (start.chipActivityToday).
  const activityQ = useQuery(trpc.start.chipActivityToday.queryOptions())
  const data = activityQ.data

  const chartConfig = useMemo<ChartConfig>(() => {
    const config: ChartConfig = {}
    data?.chips.forEach((chip, i) => {
      config[chip.id] = {
        label: chip.label,
        theme: CHART_GRAYS[i % CHART_GRAYS.length],
      }
    })
    return config
  }, [data])

  const hasSends = useMemo(
    () =>
      (data?.data ?? []).some((row) =>
        (data?.chips ?? []).some((c) => Number(row[c.id] ?? 0) > 0)
      ),
    [data]
  )

  return (
    <Card>
      <CardHeader>
        <CardTitle>Atividade dos chips hoje</CardTitle>
        <CardDescription>envios por hora</CardDescription>
      </CardHeader>
      <CardContent>
        {activityQ.isLoading ? (
          <Skeleton className='h-[250px] w-full' />
        ) : !hasSends ? (
          <div className='flex h-[250px] w-full items-center justify-center text-sm text-muted-foreground'>
            Nenhum envio hoje ainda.
          </div>
        ) : (
          <ChartContainer config={chartConfig} className='aspect-auto h-[250px] w-full'>
            <AreaChart accessibilityLayer data={data?.data ?? []}>
              <defs>
                {(data?.chips ?? []).map((chip) => (
                  <linearGradient
                    key={chip.id}
                    id={`fill-${chip.id}`}
                    x1='0'
                    y1='0'
                    x2='0'
                    y2='1'
                  >
                    <stop
                      offset='5%'
                      stopColor={`var(--color-${chip.id})`}
                      stopOpacity={0.95}
                    />
                    <stop
                      offset='95%'
                      stopColor={`var(--color-${chip.id})`}
                      stopOpacity={0.25}
                    />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid vertical={false} />
              <XAxis dataKey='hour' tickLine={false} axisLine={false} />
              <YAxis allowDecimals={false} tickLine={false} axisLine={false} />
              <ChartTooltip content={<ChartTooltipContent />} />
              {(data?.chips ?? []).map((chip) => (
                <Area
                  key={chip.id}
                  dataKey={chip.id}
                  type='monotone'
                  stackId='a'
                  stroke={`var(--color-${chip.id})`}
                  strokeWidth={2}
                  fill={`url(#fill-${chip.id})`}
                  fillOpacity={0.6}
                />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  )
}
