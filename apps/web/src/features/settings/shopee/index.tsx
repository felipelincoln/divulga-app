import { ContentSection } from '../components/content-section'
import { ShopeeForm } from './shopee-form'

export function SettingsShopee() {
  return (
    <ContentSection
      title='Chaves Shopee'
      desc='Configure as credenciais do app Shopee da sua conta. O app_secret é
          write-only — depois de salvo, nunca é exibido de volta.'
    >
      <ShopeeForm />
    </ContentSection>
  )
}
