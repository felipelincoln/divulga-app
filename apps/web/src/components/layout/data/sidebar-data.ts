import {
  LayoutDashboard,
  Megaphone,
  Zap,
  Smartphone,
  Users,
  Ticket,
  Braces,
  Package,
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
      ],
    },
    {
      title: 'Catálogo & envio',
      items: [
        { title: 'Números', url: '/numbers', icon: Smartphone },
        { title: 'Grupos', url: '/groups', icon: Users },
        { title: 'Produtos', url: '/products', icon: Package },
        { title: 'Cupons', url: '/coupons', icon: Ticket },
        { title: 'Variáveis', url: '/variables', icon: Braces },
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
