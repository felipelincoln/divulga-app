import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { type InviteState, STATE_META } from '../data/types'

/** Lifecycle badge (active / disabled / archived) with a status dot. */
export function StateBadge({ state }: { state: InviteState | string }) {
  const info =
    STATE_META[state as InviteState] ?? { label: state, dot: 'bg-muted-foreground' }
  return (
    <Badge variant='secondary' className='font-normal'>
      <span className={cn('me-1 size-2 rounded-full', info.dot)} />
      {info.label}
    </Badge>
  )
}

/** Copies the link's public URL to the clipboard (transient check feedback). */
export function CopyUrlButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant='ghost'
      size='icon'
      className='size-7 text-muted-foreground'
      title='Copiar URL'
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(url)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          // clipboard unavailable — silent no-op.
        }
      }}
    >
      {copied ? (
        <Check className='size-4 text-emerald-500' />
      ) : (
        <Copy className='size-4' />
      )}
      <span className='sr-only'>Copiar URL</span>
    </Button>
  )
}
