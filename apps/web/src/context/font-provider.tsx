import { createContext, useContext, useEffect } from 'react'
import { fonts } from '@/config/fonts'

type Font = (typeof fonts)[number]

// FIXED font: Inter. Font selection was removed from the UI; the provider just
// applies the `font-inter` class to <html> (and exposes a static value).
const FIXED_FONT: Font = 'inter'

type FontContextType = {
  font: Font
}

const FontContext = createContext<FontContextType | null>(null)

export function FontProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const root = document.documentElement
    root.classList.forEach((cls) => {
      if (cls.startsWith('font-')) root.classList.remove(cls)
    })
    root.classList.add(`font-${FIXED_FONT}`)
  }, [])

  return (
    <FontContext value={{ font: FIXED_FONT }}>{children}</FontContext>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useFont = () => {
  const context = useContext(FontContext)
  if (!context) {
    throw new Error('useFont must be used within a FontProvider')
  }
  return context
}
