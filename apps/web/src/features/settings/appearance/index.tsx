import { ContentSection } from '../components/content-section'
import { AppearanceForm } from './appearance-form'

export function SettingsAppearance() {
  return (
    <ContentSection
      title='Aparência'
      desc='Personalize a aparência do painel: tema (claro/escuro) e fonte.'
    >
      <AppearanceForm />
    </ContentSection>
  )
}
