import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Skeleton } from '@/components/ui/skeleton'

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '#'
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase()
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase()
}

// Lazy, browser-cached group avatar. The WhatsApp photo URL is fetched on-demand
// (one `groups.photo` call → one profilePictureUrl read on a live chip) ONLY when
// the avatar scrolls into view — never in bulk on sync — and react-query caches it
// for the session (no DB persistence: an expired URL just re-fetches next session,
// and Radix's AvatarImage falls back to initials if the URL ever fails to load).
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
  const ref = useRef<HTMLSpanElement>(null)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    if (inView) return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true)
          io.disconnect()
        }
      },
      { rootMargin: '150px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [inView])

  const { data, isLoading } = useQuery(
    trpc.groups.photo.queryOptions(
      { groupId },
      { enabled: inView, staleTime: Infinity, gcTime: Infinity, retry: false }
    )
  )

  const url = data?.url ?? null

  return (
    <span ref={ref} className='inline-flex shrink-0'>
      <Avatar className={cn('size-9 rounded-md', className)}>
        {url ? <AvatarImage src={url} alt={name} /> : null}
        <AvatarFallback className='rounded-md text-xs'>
          {inView && isLoading && !url ? (
            <Skeleton className='size-full rounded-md' />
          ) : (
            initials(name)
          )}
        </AvatarFallback>
      </Avatar>
    </span>
  )
}
