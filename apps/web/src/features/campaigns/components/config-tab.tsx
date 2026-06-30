import { useQuery } from '@tanstack/react-query'
import { AlertCircle, Megaphone, Plus } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { NewCampaignDialog } from '../campaign-form'
import { type CampaignRow } from '../data/types'
import { CampaignCard } from './campaign-card'

export function ConfigTab() {
  const trpc = useTRPC()
  const { data, isLoading, isError, error } = useQuery(
    trpc.campaigns.list.queryOptions({})
  )
  const rows = (data?.items ?? []) as CampaignRow[]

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

  if (isLoading) {
    return (
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className='h-[148px] rounded-lg' />
        ))}
      </div>
    )
  }

  if (rows.length === 0) {
    return (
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
    )
  }

  return (
    <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
      {rows.map((c) => (
        <CampaignCard key={c.id} campaign={c} />
      ))}
    </div>
  )
}
