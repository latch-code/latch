import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { IconButton, MOTION, ChevronLeftGlyph } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { BackLink } from './common.tsx'
import type { SectionMemory } from './sectionMemory.ts'

/**
 * How a section shows the pages inside it (an agent's page, a list of the projects other devices may use). From
 * 768px a page replaces the section's content in place, with a way back above it. On phones each page is a level of
 * its own that slides in over the section with its own bar, exactly as a section slides in over the section list.
 */
export interface SettingsNavigation {
  phone: boolean
  /** The open section's name: the way back from its first page names it. */
  section: string
  /** Where subpage levels are drawn inside `.settings-layout` across all viewports. */
  layers: HTMLElement | null
  /** True when `SettingsPage` owns a `.settings-levels` layer container, keeping subpages mounted across breakpoint changes. */
  layered?: boolean
  /** `aria-labelledby` id of the active section tab so the desktop top subpage stays the active ARIA tabpanel. */
  panelLabelledBy?: string | undefined
  /**
   * How many pages the section has open, and the way back from the top one (on a phone, the bar's back and Escape). A
   * wide window names the section above its content only while none is open: a page names itself under its way back.
   */
  setDepth: (depth: number, back: (() => void) | undefined) => void
  /** What each section last read in this visit (`useSectionRead`). */
  memory?: SectionMemory
}

export const NavigationContext = createContext<SettingsNavigation>({
  phone: false,
  section: '',
  layers: null,
  setDepth: () => {},
})
export const SettingsNavigationProvider = NavigationContext.Provider

/** A dialog shared by the list and its pages must stay outside both inert subtrees. */
export function SettingsDialogs({ children }: { children: ReactNode }) {
  const layout = useContext(NavigationContext).layers?.parentElement
  return layout ? createPortal(children, layout) : children
}

/** One page inside a section: its title (the phone bar's, and the next page's way back) and the way back from it. */
export interface SettingsLevel {
  key: string
  title: string
  content: ReactNode
  onBack: () => void
}

/** A phone page's place in the browser's history: going back there returns one level. */
function LevelEntry({ onBack }: { onBack: () => void }) {
  useBackLayer(true, onBack)
  return null
}

/** How long a phone page takes to slide away before it is dropped: --m-push, plus a frame. */
const LEAVE_MS = MOTION.push + 20
const COPY = defineCopy({ back: (page: string) => `返回${page}` }, { back: (page: string) => `Back to ${page}` })

/**
 * A section's main content and the pages open inside it, the last one on top. Going back to the main content plays the
 * page entrance again, the same as opening a page does. When `navigation.layered` is active, subpages always portal into
 * the shared `.settings-levels` container at every viewport width so crossing the 768px desktop/phone breakpoint never
 * unmounts React state or reloads sandboxed `latch-frame://` plugin settings iframes.
 */
export function SettingsPages({ main, levels }: { main: ReactNode; levels: SettingsLevel[] }) {
  const navigation = useContext(NavigationContext)
  const top = levels.at(-1)
  // A return to the main content draws it again, so it fades in as a page that was just opened.
  const [returns, setReturns] = useState(0)
  const [depth, setSeenDepth] = useState(levels.length)
  if (depth !== levels.length) {
    setSeenDepth(levels.length)
    if (levels.length === 0) setReturns(count => count + 1)
  }
  const { phone, layered, panelLabelledBy, setDepth } = navigation
  const back = top?.onBack
  const topKey = top?.key
  const subpageRef = useRef<HTMLDivElement>(null)
  const previousTopKey = useRef<string | undefined>(topKey)
  useLayoutEffect(() => {
    setDepth(levels.length, back)
  }, [setDepth, levels.length, back])
  useLayoutEffect(() => {
    const prior = previousTopKey.current
    previousTopKey.current = topKey
    if (!layered && !phone && topKey !== undefined && topKey !== prior) {
      subpageRef.current?.closest('.settings-scroll')?.scrollTo({ top: 0 })
    }
  }, [layered, phone, topKey])
  useLayoutEffect(
    () => () => {
      setDepth(0, undefined)
    },
    [setDepth],
  )

  if (!phone && !layered && top)
    return (
      <div ref={subpageRef} key={top.key} className="settings-subpage settings-enter">
        <BackLink label={levels.at(-2)?.title ?? navigation.section} onClick={top.onBack} />
        {top.content}
      </div>
    )

  return (
    <>
      <div className={!phone && returns > 0 && !top ? 'settings-subpage settings-enter' : 'settings-subpage'}>{main}</div>
      {phone && levels.map(level => <LevelEntry key={level.key} onBack={level.onBack} />)}
      {(phone || layered)
        && navigation.layers
        && createPortal(
          <SettingsLevels levels={levels} section={navigation.section} phone={phone} panelLabelledBy={panelLabelledBy} />,
          navigation.layers,
        )}
    </>
  )
}

/**
 * Stacked subpage levels inside `.settings-levels`.
 * - On phones (< 768px): top level in place with its own `.settings-bar`, covered levels shifted 24% left, and a
 *   leaving level sliding out to the right over `LEAVE_MS` (240ms + frame).
 * - On desktop/tablet (>= 768px): top level fills the content column with an inline `BackLink` and its own scroll
 *   container, while covered levels stay hidden without unmounting.
 */
function SettingsLevels({
  levels,
  section,
  phone,
  panelLabelledBy,
}: {
  levels: SettingsLevel[]
  section: string
  phone: boolean
  panelLabelledBy?: string | undefined
}) {
  const [leaving, setLeaving] = useState<Array<{ level: SettingsLevel; index: number }>>([])
  const [shown, setShown] = useState(levels)
  if (shown !== levels) {
    const keys = new Set(levels.map(level => level.key))
    const gone = phone ? shown.flatMap((level, index) => (keys.has(level.key) ? [] : [{ level, index }])) : []
    setShown(levels)
    setLeaving(previous => (phone ? [...previous.filter(entry => !keys.has(entry.level.key)), ...gone] : []))
  }
  if (!phone && leaving.length > 0) {
    setLeaving([])
  }
  useEffect(() => {
    if (!phone || leaving.length === 0) return undefined
    const timer = setTimeout(() => {
      setLeaving([])
    }, LEAVE_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [leaving, phone])

  // What had focus when each level opened, to give it back when the person returns from that level.
  const openers = useRef(new Map<string, HTMLElement | null>())
  const backs = useRef(new Map<string, HTMLButtonElement | null>())
  const topKey = levels.at(-1)?.key
  const previousTop = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const before = previousTop.current
    previousTop.current = topKey
    if (topKey === before) return
    const deeper = topKey !== undefined && !openers.current.has(topKey)
    if (deeper) {
      openers.current.set(topKey, document.activeElement instanceof HTMLElement ? document.activeElement : null)
      backs.current.get(topKey)?.focus({ preventScroll: true })
      return
    }
    // Back: focus returns to what opened the level that was left.
    if (before !== undefined) {
      const opener = openers.current.get(before)
      openers.current.delete(before)
      // The parent unlocks the section after it receives the new depth. Focus it once that render commits.
      const frame = requestAnimationFrame(() => {
        const target = opener?.isConnected ? opener : topKey === undefined ? null : backs.current.get(topKey)
        target?.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [phone, topKey])

  const entries = levels.map((level, index) => ({ level, index, gone: false }))
  if (phone) {
    for (const entry of leaving.toSorted((a, b) => a.index - b.index))
      entries.splice(Math.min(entry.index, entries.length), 0, { ...entry, gone: true })
  }
  return entries.map(({ level, index, gone }) => {
    const state = gone ? 'leaving' : index === levels.length - 1 ? 'top' : 'under'
    const previous = index === 0 ? section : (levels[index - 1]?.title ?? section)
    const desktopTop = !phone && state === 'top'
    const rememberBack = (element: HTMLButtonElement | null) => {
      if (element) backs.current.set(level.key, element)
      else backs.current.delete(level.key)
    }
    return (
      <section
        key={level.key}
        className="settings-level"
        data-state={state}
        role={desktopTop && panelLabelledBy ? 'tabpanel' : undefined}
        id={desktopTop && panelLabelledBy ? 'settings-panel' : undefined}
        aria-labelledby={desktopTop ? panelLabelledBy : undefined}
        aria-label={phone || !desktopTop || !panelLabelledBy ? level.title : undefined}
        inert={state !== 'top' || undefined}>
        {phone && (
          <header className="settings-bar">
            <IconButton ref={rememberBack} label={COPY.back(previous)} icon={ChevronLeftGlyph} onClick={level.onBack} />
            <h2>{level.title}</h2>
          </header>
        )}
        <div className="settings-scroll">
          <div className="settings-content">
            <div className={!phone ? 'settings-subpage settings-enter' : 'settings-subpage'}>
              {desktopTop && <BackLink ref={rememberBack} label={previous} onClick={level.onBack} />}
              {level.content}
            </div>
          </div>
        </div>
      </section>
    )
  })
}
