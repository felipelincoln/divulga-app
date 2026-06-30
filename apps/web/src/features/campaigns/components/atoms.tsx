import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { STATUS_META } from '../data/types'

/** Production-status badge (ativa / pausada / rascunho / arquivada) with a dot. */
export function StatusBadge({ status }: { status: string }) {
  const info = STATUS_META[status] ?? { label: status, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary' className='font-normal'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}
