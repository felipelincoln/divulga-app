import { useQuery } from '@tanstack/react-query'
import { Users } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'

// Group avatar — the WhatsApp photo URL is fetched once per group, browser-cached
// (`staleTime/gcTime: Infinity`) and NOT persisted: an expired URL just re-fetches
// next session, and Radix's AvatarImage falls back to the group icon if a URL ever
// fails to load. The fetch is bounded by the list's INFINITE SCROLL — only the rows
// of LOADED pages mount + fetch, so the burst is one page (~25), never all 300 at
// once. A connected MEMBER chip resolves the photo (worker side); null → the
// WhatsApp-style two-people group icon.
export function GroupAvatar({
  groupId,
  name,
  className,
}: {
  groupId: string
  name: string
  className?: string
}) {
  const trpc = useTRPC()
  const { data } = useQuery(
    trpc.groups.photo.queryOptions(
      { groupId },
      { staleTime: Infinity, gcTime: Infinity, retry: false }
    )
  )
  const url = data?.url ?? null

  return (
    <span className='inline-flex shrink-0'>
      <Avatar className={cn('size-9 rounded-full', className)}>
        {url ? <AvatarImage src={url} alt={name} /> : null}
        {/* The two-people group icon is the DEFAULT (shown immediately + while
            loading); the photo overlays it once/if a URL resolves. No empty
            skeleton flash. */}
        <AvatarFallback className='rounded-full'>
          <Users className='size-1/2 text-muted-foreground' aria-label={name} />
        </AvatarFallback>
      </Avatar>
    </span>
  )
}
