import { ContentSection } from '../components/content-section'
import { AppearanceForm } from './appearance-form'

export function SettingsAppearance() {
  return (
    <ContentSection
      title='Aparência'
      desc='Selecione o tema (claro/escuro) do painel.'
    >
      <AppearanceForm />
    </ContentSection>
  )
}
