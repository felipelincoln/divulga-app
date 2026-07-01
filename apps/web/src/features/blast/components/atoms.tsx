import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { STATUS_META } from '../data/types'

export function StateBadge({ state }: { state: string }) {
  const m = STATUS_META[state] ?? { label: state, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary' className='font-normal'>
      <span className={cn('me-1 size-2 rounded-full', m.dot)} />
      {m.label}
    </Badge>
  )
}

// N/M cell: fetches the aggregated per-blast status (trpc.blast.get) and shows the
// progress { n, m }. Polls every 4s WHILE the blast is still `sending` so the count
// advances live, then stops (FIX B). Discreet loading via "—".
export function ProgressCell({ blastId }: { blastId: string }) {
  const trpc = useTRPC()
  const { data, isLoading } = useQuery({
    ...trpc.blast.get.queryOptions({ blastId }),
    refetchInterval: (q) => (q.state.data?.state === 'sending' ? 4000 : false),
  })
  if (isLoading || !data) {
    return <span className='text-muted-foreground'>—</span>
  }
  return (
    <span className='tabular-nums'>
      {data.progress.n}/{data.progress.m}
    </span>
  )
}
