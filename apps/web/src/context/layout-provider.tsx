import { createContext, useContext } from 'react'

export type Collapsible = 'offcanvas' | 'icon' | 'none'
type Variant = 'inset' | 'sidebar' | 'floating'

// FIXED values (the toggle was removed from the UI):
// - Sidebar = inset
// - Layout  = Default (expanded sidebar; default collapsible 'icon')
const FIXED_VARIANT: Variant = 'inset'
const FIXED_COLLAPSIBLE: Collapsible = 'icon'

type LayoutContextType = {
  collapsible: Collapsible
  variant: Variant
}

const LayoutContext = createContext<LayoutContextType | null>(null)

type LayoutProviderProps = {
  children: React.ReactNode
}

export function LayoutProvider({ children }: LayoutProviderProps) {
  const contextValue: LayoutContextType = {
    collapsible: FIXED_COLLAPSIBLE,
    variant: FIXED_VARIANT,
  }

  return <LayoutContext value={contextValue}>{children}</LayoutContext>
}

// Define the hook for the provider
// eslint-disable-next-line react-refresh/only-export-components
export function useLayout() {
  const context = useContext(LayoutContext)
  if (!context) {
    throw new Error('useLayout must be used within a LayoutProvider')
  }
  return context
}
