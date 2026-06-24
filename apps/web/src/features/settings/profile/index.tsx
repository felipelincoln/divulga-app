import { sidebarData } from '@/components/layout/data/sidebar-data'
import { ContentSection } from '../components/content-section'

export function SettingsProfile() {
  const { user } = sidebarData

  return (
    <ContentSection title='Perfil' desc='Os dados da conta usada no painel.'>
      <dl className='space-y-4'>
        <div className='space-y-1'>
          <dt className='text-sm font-medium'>Nome</dt>
          <dd className='text-sm text-muted-foreground'>{user.name}</dd>
        </div>
        <div className='space-y-1'>
          <dt className='text-sm font-medium'>E-mail</dt>
          <dd className='text-sm text-muted-foreground'>{user.email}</dd>
        </div>
      </dl>
    </ContentSection>
  )
}
