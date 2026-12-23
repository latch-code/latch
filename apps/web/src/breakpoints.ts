import { useSyncExternalStore } from 'react'

/**
 * Layout breakpoints in CSS pixels. The stylesheets under `styles/` use the same
 * numbers in their media queries (CSS cannot read these constants).
 */
export const BREAKPOINTS = { md: 768, lg: 1024, xl: 1280 } as const

/** phone < 768 ≤ tablet < 1024 ≤ laptop < 1280 ≤ desktop */
export type Viewport = 'phone' | 'tablet' | 'laptop' | 'desktop'

export function viewportFor(width: number): Viewport {
  if (width < BREAKPOINTS.md) return 'phone'
  if (width < BREAKPOINTS.lg) return 'tablet'
  if (width < BREAKPOINTS.xl) return 'laptop'
  return 'desktop'
}

/** On tablets the session list slides over from the rail; phones open it as their root page instead. */
export const usesDrawer = (viewport: Viewport) => viewport === 'tablet'

const queries = [`(min-width: ${BREAKPOINTS.md}px)`, `(min-width: ${BREAKPOINTS.lg}px)`, `(min-width: ${BREAKPOINTS.xl}px)`]

const lists = new Map<string, MediaQueryList>()
let matcher: typeof window.matchMedia | undefined
/** One live list per query, shared by every control: each asks again whenever it is drawn. */
function mediaList(query: string): MediaQueryList {
  if (matcher !== window.matchMedia) {
    matcher = window.matchMedia
    lists.clear()
  }
  const known = lists.get(query)
  if (known) return known
  const made = window.matchMedia(query)
  lists.set(query, made)
  return made
}

function subscribeTo(list: string[]) {
  return (changed: () => void) => {
    if (typeof window === 'undefined' || !window.matchMedia) return () => {}
    const media = list.map(mediaList)
    for (const item of media) item.addEventListener('change', changed)
    return () => {
      for (const item of media) item.removeEventListener('change', changed)
    }
  }
}

const subscribeViewport = subscribeTo(queries)
function currentViewport(): Viewport {
  if (typeof window === 'undefined' || !window.matchMedia) return 'desktop'
  const [md, lg, xl] = queries.map(query => mediaList(query).matches)
  return xl ? 'desktop' : lg ? 'laptop' : md ? 'tablet' : 'phone'
}

export function useViewport(): Viewport {
  return useSyncExternalStore(subscribeViewport, currentViewport, () => 'desktop')
}

const coarseQuery = '(pointer: coarse)'
const subscribeCoarse = subscribeTo([coarseQuery])
const currentCoarse = () => typeof window !== 'undefined' && !!window.matchMedia && mediaList(coarseQuery).matches

/** Touch-first devices: Enter inserts a newline and hover-only controls stay visible. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarse, currentCoarse, () => false)
}

function subscribeSize(changed: () => void) {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('resize', changed)
  return () => {
    window.removeEventListener('resize', changed)
  }
}

/** The window's width in CSS pixels, for layouts that clamp a column against it. */
export function useWindowWidth(): number {
  return useSyncExternalStore(
    subscribeSize,
    () => (typeof window === 'undefined' ? 1440 : window.innerWidth),
    () => 1440,
  )
}

export function useWindowHeight(): number {
  return useSyncExternalStore(
    subscribeSize,
    () => (typeof window === 'undefined' ? 900 : window.innerHeight),
    () => 900,
  )
}
