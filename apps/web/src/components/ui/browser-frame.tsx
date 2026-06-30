import { Lock } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * A lightweight browser-window mockup: a chrome bar (traffic-light dots + an
 * address pill) above arbitrary content. Presentational only — used to frame a
 * live preview so it reads as a real web page.
 */
export function BrowserFrame({
  url,
  children,
  className,
}: {
  url: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex h-full flex-col overflow-hidden rounded-xl border bg-card shadow-sm',
        className
      )}
    >
      <div className='flex shrink-0 items-center gap-2 border-b bg-muted/50 px-3 py-2'>
        <div className='flex gap-1.5'>
          <span className='size-2.5 rounded-full bg-[#ff5f57]' />
          <span className='size-2.5 rounded-full bg-[#febc2e]' />
          <span className='size-2.5 rounded-full bg-[#28c840]' />
        </div>
        <div className='ms-1 flex min-w-0 flex-1 items-center gap-1.5 rounded-md bg-background px-2.5 py-1 text-xs text-muted-foreground'>
          <Lock className='size-3 shrink-0' />
          <span className='truncate'>{url}</span>
        </div>
      </div>
      <div className='min-h-0 flex-1'>{children}</div>
    </div>
  )
}
