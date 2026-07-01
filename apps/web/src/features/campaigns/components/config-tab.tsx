import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertCircle, Plus } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'
import { NewCampaignDialog } from '../campaign-form'
import { type CampaignRow } from '../data/types'
import { CampaignCard } from './campaign-card'

// Dashed "add" card (replaces the old header CTA) — the trigger for the create modal.
const AddCampaignCard = React.forwardRef<
  HTMLButtonElement,
  React.ComponentProps<'button'>
>(({ className, ...props }, ref) => (
  <button
    ref={ref}
    type='button'
    {...props}
    className={cn(
      'flex h-full min-h-[8rem] w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed text-muted-foreground transition-colors',
      'hover:border-foreground/30 hover:bg-accent/40',
      className
    )}
  >
    <Plus className='size-6' />
    <span className='text-sm font-medium'>Nova campanha</span>
  </button>
))
AddCampaignCard.displayName = 'AddCampaignCard'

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

  return (
    <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
      {isLoading ? (
        Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className='h-[148px] rounded-lg' />
        ))
      ) : (
        <AnimatePresence mode='popLayout' initial={false}>
          {rows.map((c) => (
            <motion.div
              key={c.id}
              layout
              initial={{ opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.92 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
            >
              <CampaignCard campaign={c} />
            </motion.div>
          ))}
          <motion.div key='__add__' layout transition={{ duration: 0.2 }}>
            <NewCampaignDialog trigger={<AddCampaignCard />} />
          </motion.div>
        </AnimatePresence>
      )}
    </div>
  )
}
