import { Link } from '@tanstack/react-router'
import { Bell } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

// Sino global do header. Lê trpc.notificacoes.unreadCount.total e mostra um badge
// com a contagem de não-lidas; o botão linka p/ a central em /notificacoes.
// A query do unreadCount é invalidada pela tela de notificações ao marcar lida(s),
// então o badge atualiza sem trabalho extra aqui.
export function NotificationBell() {
  const trpc = useTRPC()
  const { data } = useQuery(trpc.notificacoes.unreadCount.queryOptions())
  const total = data?.total ?? 0
  const temNaoLidas = total > 0

  return (
    <Button
      asChild
      variant='ghost'
      size='icon'
      className='relative scale-95 rounded-full'
    >
      <Link to='/notifications' aria-label='Notificações'>
        <Bell className='size-[1.2rem]' />
        {temNaoLidas && (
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
          {temNaoLidas
            ? `${total} notificações não lidas`
            : 'Notificações'}
        </span>
      </Link>
    </Button>
  )
}
