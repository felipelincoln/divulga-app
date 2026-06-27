import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Users } from 'lucide-react'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Skeleton } from '@/components/ui/skeleton'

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
    // Fetch as soon as the avatar is near the viewport. The IntersectionObserver's
    // first callback is unreliable for elements already on-screen at mount (the top
    // of the list would never load), so check synchronously first, then observe for
    // scroll.
    const near = () => {
      const r = el.getBoundingClientRect()
      return r.top < window.innerHeight + 150 && r.bottom > -150
    }
    if (near()) {
      setInView(true)
      return
    }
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
      <Avatar className={cn('size-9 rounded-full', className)}>
        {url ? <AvatarImage src={url} alt={name} /> : null}
        <AvatarFallback className='rounded-full'>
          {inView && isLoading && !url ? (
            <Skeleton className='size-full rounded-full' />
          ) : (
            <Users className='size-1/2 text-muted-foreground' aria-label={name} />
          )}
        </AvatarFallback>
      </Avatar>
    </span>
  )
}
