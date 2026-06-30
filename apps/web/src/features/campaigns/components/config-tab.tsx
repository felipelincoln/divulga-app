import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, Megaphone, Plus, Search as SearchIcon } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { CampaignDetailSheet } from '../campaign-detail'
import { NewCampaignDialog } from '../campaign-form'
import { type CampaignRow } from '../data/types'
import { CampaignCard } from './campaign-card'

const STATUS_FILTERS = [
  { value: 'all', label: 'Todos os status' },
  { value: 'active', label: 'Ativas' },
  { value: 'paused', label: 'Pausadas' },
  { value: 'draft', label: 'Rascunhos' },
]

export function ConfigTab() {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.list.queryOptions({})
  )
  const rows = (data?.items ?? []) as CampaignRow[]

  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const openDetail = (id: string) => {
    setDetailId(id)
    setDetailOpen(true)
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(
      (c) =>
        (status === 'all' || c.status === status) &&
        (q === '' || c.name.toLowerCase().includes(q))
    )
  }, [rows, search, status])

  if (isError) {
    return (
      <div className='flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-center'>
        <AlertCircle className='size-8 text-destructive' />
        <p className='text-sm font-medium'>
          Não foi possível carregar as campanhas
        </p>
        <p className='max-w-sm text-xs text-muted-foreground'>
          {error instanceof Error ? error.message : 'Tente novamente.'}
        </p>
      </div>
    )
  }

  return (
    <div className='flex flex-1 flex-col gap-4'>
      {/* toolbar */}
      <div className='flex flex-wrap items-center gap-2'>
        <div className='relative max-w-xs flex-1'>
          <SearchIcon className='pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground' />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder='Buscar campanha…'
            className='ps-8'
          />
        </div>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className='w-[180px]'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_FILTERS.map((s) => (
              <SelectItem key={s.value} value={s.value}>
                {s.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* grid */}
      {isLoading ? (
        <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className='h-[148px] rounded-lg' />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className='flex flex-col items-center justify-center gap-3 rounded-md border border-dashed py-16 text-center'>
          <Megaphone className='size-8 text-muted-foreground' />
          <div>
            <p className='text-sm font-medium'>Nenhuma campanha ainda</p>
            <p className='text-xs text-muted-foreground'>
              Crie sua primeira campanha para começar a divulgar.
            </p>
          </div>
          <NewCampaignDialog
            trigger={
              <Button>
                <Plus />
                Nova campanha
              </Button>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className='rounded-md border border-dashed py-16 text-center text-sm text-muted-foreground'>
          Nenhuma campanha corresponde ao filtro.
        </div>
      ) : (
        <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
          {filtered.map((c) => (
            <CampaignCard key={c.id} campaign={c} onOpen={openDetail} />
          ))}
        </div>
      )}

      <CampaignDetailSheet
        campaignId={detailId}
        open={detailOpen}
        onOpenChange={setDetailOpen}
      />
    </div>
  )
}
