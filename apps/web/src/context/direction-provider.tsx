import { createContext, useContext, useEffect } from 'react'
import { DirectionProvider as RdxDirProvider } from '@radix-ui/react-direction'

export type Direction = 'ltr' | 'rtl'

// FIXED direction: LTR (the toggle was removed from the UI).
const FIXED_DIRECTION: Direction = 'ltr'

type DirectionContextType = {
  dir: Direction
}

const DirectionContext = createContext<DirectionContextType | null>(null)

export function DirectionProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    document.documentElement.setAttribute('dir', FIXED_DIRECTION)
  }, [])

  return (
    <DirectionContext value={{ dir: FIXED_DIRECTION }}>
      <RdxDirProvider dir={FIXED_DIRECTION}>{children}</RdxDirProvider>
    </DirectionContext>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDirection() {
  const context = useContext(DirectionContext)
  if (!context) {
    throw new Error('useDirection must be used within a DirectionProvider')
  }
  return context
}
