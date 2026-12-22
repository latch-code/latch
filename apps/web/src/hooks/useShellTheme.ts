import { useEffect, useState } from 'react'
import type { AppFrameAppearance } from '@latch-code/protocol'

/** The page's theme: the shell's own choice, else the system's. */
export function shellTheme(): 'light' | 'dark' {
  // Rendered to markup there is no page and no choice yet; a mounted page always has both.
  if (typeof document === 'undefined') return 'light'
  const chosen = document.documentElement.dataset.theme
  if (chosen === 'light' || chosen === 'dark') return chosen
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** The shell's theme as it changes (the system's, or the one chosen in 设置). */
export function useShellTheme(): 'light' | 'dark' {
  const [theme, setTheme] = useState(shellTheme)
  useEffect(() => {
    const update = () => {
      setTheme(shellTheme())
    }
    const media = matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', update)
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      media.removeEventListener('change', update)
      observer.disconnect()
    }
  }, [])
  return theme
}

const PALETTES = new Set<NonNullable<AppFrameAppearance['palette']>>(['mono', 'graphite', 'cool', 'warm'])
const ACCENTS = new Set<NonNullable<AppFrameAppearance['accent']>>(['workbench', 'navy', 'teal', 'iris'])

export function shellAppearance(workbench: boolean, placement?: AppFrameAppearance['placement']): AppFrameAppearance {
  if (typeof document === 'undefined') {
    return { ...(workbench ? { workbench: true } : {}), ...(placement ? { placement } : {}) }
  }
  const { dataset } = document.documentElement
  const palette = dataset.palette as AppFrameAppearance['palette']
  const accent = dataset.deviceAccent as AppFrameAppearance['accent']
  return {
    ...(palette && PALETTES.has(palette) ? { palette } : {}),
    ...(accent && ACCENTS.has(accent) ? { accent } : {}),
    ...(dataset.density === 'compact' ? { density: 'compact' as const } : {}),
    ...(dataset.motion === 'reduce' ? { motion: 'reduce' as const } : {}),
    ...(workbench ? { workbench: true } : {}),
    ...(placement ? { placement } : {}),
  }
}

/** The shell's palette, accent, density and motion attributes as they change, so a page frame blends into its surface. */
export function useShellAppearance(workbench = false, placement?: AppFrameAppearance['placement']): AppFrameAppearance {
  const [appearance, setAppearance] = useState(() => shellAppearance(workbench, placement))
  useEffect(() => {
    const update = () => {
      setAppearance(shellAppearance(workbench, placement))
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-palette', 'data-device-accent', 'data-density', 'data-motion'],
    })
    return () => {
      observer.disconnect()
    }
  }, [workbench, placement])
  return appearance
}
