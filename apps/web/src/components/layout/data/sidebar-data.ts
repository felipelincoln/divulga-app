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
  Monitor,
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
        { title: 'Campanhas', url: '/campanhas', icon: Megaphone },
        { title: 'Disparo rápido', url: '/disparo', icon: Zap },
        { title: 'Notificações', url: '/notificacoes', icon: Bell },
        { title: 'Métricas', url: '/metricas', icon: TrendingUp },
      ],
    },
    {
      title: 'Catálogo & envio',
      items: [
        { title: 'Números', url: '/numeros', icon: Smartphone },
        { title: 'Grupos', url: '/grupos', icon: Users },
        { title: 'Cupons', url: '/cupons', icon: Ticket },
        { title: 'Templates', url: '/templates', icon: FileText },
        { title: 'Convites', url: '/convites', icon: Link2 },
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
            { title: 'Exibição', url: '/settings/display', icon: Monitor },
          ],
        },
      ],
    },
  ],
}
