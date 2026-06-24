import { createFileRoute } from '@tanstack/react-router'
import { SettingsShopee } from '@/features/settings/shopee'

export const Route = createFileRoute('/_authenticated/settings/shopee')({
  component: SettingsShopee,
})
