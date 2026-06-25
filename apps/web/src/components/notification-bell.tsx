import { Link } from '@tanstack/react-router'
import { Bell } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

// Global header bell. Reads trpc.notifications.unreadCount.total and shows a badge
// with the unread count; the button links to the center at /notifications.
// The unreadCount query is invalidated by the notifications screen when marking
// read, so the badge updates with no extra work here.
export function NotificationBell() {
  const trpc = useTRPC()
  const { data } = useQuery(trpc.notifications.unreadCount.queryOptions())
  const total = data?.total ?? 0
  const hasUnread = total > 0

  return (
    <Button
      asChild
      variant='ghost'
      size='icon'
      className='relative scale-95 rounded-full'
    >
      <Link to='/notifications' aria-label='Notificações'>
        <Bell className='size-[1.2rem]' />
        {hasUnread && (
          <span
            className={cn(
              'absolute -end-0.5 -top-0.5 flex min-w-4 items-center justify-center',
              'rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-white'
            )}
          >
            {total > 99 ? '99+' : total}
          </span>
        )}
        <span className='sr-only'>
          {hasUnread
            ? `${total} notificações não lidas`
            : 'Notificações'}
        </span>
      </Link>
    </Button>
  )
}
