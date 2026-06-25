import {
  LayoutDashboard,
  Megaphone,
  Zap,
  Bell,
  TrendingUp,
  Smartphone,
  Users,
  Ticket,
  FileText,
  Link2,
  Settings,
  UserCog,
  KeyRound,
  Palette,
  Send,
} from 'lucide-react'
import { type SidebarData } from '../types'

export const sidebarData: SidebarData = {
  user: {
    name: 'Felipe',
    email: 'felipe@divulga.app',
    avatar: '/avatars/shadcn.jpg',
  },
  teams: [
    {
      name: 'divulga',
      logo: Send,
      plan: 'Afiliado Shopee',
    },
  ],
  navGroups: [
    {
      title: 'Geral',
      items: [
        { title: 'Início', url: '/', icon: LayoutDashboard },
        { title: 'Campanhas', url: '/campaigns', icon: Megaphone },
        { title: 'Disparo rápido', url: '/blast', icon: Zap },
        { title: 'Notificações', url: '/notifications', icon: Bell },
        { title: 'Métricas', url: '/metrics', icon: TrendingUp },
      ],
    },
    {
      title: 'Catálogo & envio',
      items: [
        { title: 'Números', url: '/numbers', icon: Smartphone },
        { title: 'Grupos', url: '/groups', icon: Users },
        { title: 'Cupons', url: '/coupons', icon: Ticket },
        { title: 'Templates', url: '/templates', icon: FileText },
        { title: 'Convites', url: '/invites', icon: Link2 },
      ],
    },
    {
      title: 'Conta',
      items: [
        {
          title: 'Configurações',
          icon: Settings,
          items: [
            { title: 'Perfil', url: '/settings', icon: UserCog },
            { title: 'Chaves Shopee', url: '/settings/shopee', icon: KeyRound },
            { title: 'Aparência', url: '/settings/appearance', icon: Palette },
          ],
        },
      ],
    },
  ],
}
