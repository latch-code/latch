import {
  useCallback,
  useLayoutEffect,
  useRef,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
  type TransitionEvent,
  type UIEvent,
} from 'react'
import { isKeyboardFocusVisible, useScrollHover } from '@latch-code/ui'
import type { OtherComputerList } from '../core/computers.ts'
import { useListMotion } from '../hooks/useListMotion.ts'
import { computerShelfKey, remoteProjectKey, shelfMoreKey } from '../sessions.ts'
import { shellComputers } from '../core/shell.ts'

/** What a person can reach now: not leaving, not inside a folded shelf. */
const reachable = (element: Element) =>
  element.closest('[data-leaving]') === null && element.closest(".ui-collapse:not([data-state='open'])") === null

/** What the arrow keys move between: device headers, project/shelf toggles, session rows and 展开显示, in screen order. */
const STOP =
  'button.device-fold, button.device-select, button.shelf-toggle, button.session-item-main, button.session-more, button.project-child'
const VERTICAL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End'])
export const listStops = (list: Element): HTMLElement[] => [...list.querySelectorAll<HTMLElement>(STOP)].filter(reachable)

/** The nearest collapsible parent (Level-2 project/shelf or Level-1 device) a control sits inside. */
const shelfOf = (row: Element): HTMLElement | null => {
  const remoteProject = row
    .closest('.other-computer-project')
    ?.querySelector<HTMLElement>(':scope > .other-project-head button.shelf-toggle')
  if (remoteProject && remoteProject !== row) return remoteProject
  const localShelf = row.closest('.session-group')?.querySelector<HTMLElement>(':scope > .shelf-head button.shelf-toggle')
  if (localShelf && localShelf !== row) return localShelf
  const device = row.closest('.device-section')?.querySelector<HTMLElement>(':scope > .device-head button.device-fold')
  return device && device !== row ? device : null
}

/**
 * What an arrow key does in the 3-level tree (Device → Project → Session): ↑/↓ step through reachable stops, Home/End
 * go to the ends, → opens a folded node or steps into an open one, ← shuts an open node or climbs up to its parent
 * project or device. Null where the key has nothing to do there (Enter stays the button's).
 */
export function arrowMove(
  from: HTMLElement,
  key: string,
): { kind: 'focus'; to: HTMLElement } | { kind: 'fold'; toggle: HTMLElement } | null {
  if (!VERTICAL_KEYS.has(key) && key !== 'ArrowLeft' && key !== 'ArrowRight') return null
  const list = from.closest('.session-list')
  if (!list || !from.matches(STOP)) return null
  const stops = listStops(list)
  const at = stops.indexOf(from)
  if (at < 0) return null
  const focus = (to: HTMLElement | undefined) => (to && to !== from ? { kind: 'focus' as const, to } : null)
  const trigger = from.matches('.project-open') ? (from.parentElement?.querySelector<HTMLElement>('.project-fold') ?? from) : from
  const collapsible = from.matches('.shelf-toggle, .device-fold, .project-workers')
  const open = collapsible && trigger.getAttribute('aria-expanded') === 'true'
  switch (key) {
    case 'ArrowDown':
      return focus(stops[at + 1])
    case 'ArrowUp':
      return focus(stops[at - 1])
    case 'Home':
      return focus(stops[0])
    case 'End':
      return focus(stops.at(-1))
    case 'ArrowRight': {
      if (!collapsible) return null
      if (!open) return { kind: 'fold', toggle: trigger }
      const next = stops[at + 1]
      if (!next) return null
      if (from.matches('.device-fold')) {
        const section = from.closest('.device-section')
        return section && section.contains(next) ? focus(next) : null
      }
      if (from.matches('.project-workers')) return next.matches('.project-worker, [data-work-item]') ? focus(next) : null
      return next.matches('.session-item-main,.project-child') && shelfOf(next) === from ? focus(next) : null
    }
    case 'ArrowLeft':
      if (open) return { kind: 'fold', toggle: trigger }
      return focus(shelfOf(from) ?? undefined)
    default:
      return null
  }
}

const sessionId = (row: HTMLElement) => row.dataset.taskId ?? row.dataset.dispatchSession
const localRow = '.session-item-main:is([data-task-id], [data-dispatch-session])'

/**
 * A pin can move a session across the shelf cut or replace a dispatch with an ordinary row.
 * A permission change can also remove a shortcut while its row stays. Leave any new focus alone.
 */
export function useSessionFocus() {
  const last = useRef<{ list: HTMLElement; main: HTMLElement; control: HTMLElement; id: string } | null>(null)
  useLayoutEffect(() => {
    const previous = last.current
    if (!previous) return
    const { list, main, control, id } = previous
    if (main.isConnected && reachable(main)) {
      if (control.isConnected) return
      last.current = null
      if (document.activeElement === document.body) main.focus({ preventScroll: true })
      return
    }
    last.current = null
    if (document.activeElement !== document.body && !main.closest('.session-item')?.contains(document.activeElement)) return
    const replacement = [...list.querySelectorAll<HTMLElement>(localRow)].find(row => sessionId(row) === id && reachable(row))
    const archive = list.querySelector<HTMLElement>('.archived-back')
    const target = replacement ?? archive ?? listStops(list).find(stop => !stop.closest('[data-shelf="pinned"]'))
    target?.focus()
  })
  return {
    onFocusCapture(event: FocusEvent<HTMLElement>) {
      const main = event.target.closest('.session-item')?.querySelector<HTMLElement>(localRow)
      const id = main && sessionId(main)
      const list = event.currentTarget.closest<HTMLElement>('.archive-shelf') ?? event.currentTarget
      last.current = main && id && isKeyboardFocusVisible(event.target) ? { main, id, list, control: event.target } : null
    },
    onBlurCapture(event: FocusEvent<HTMLElement>) {
      if (event.relatedTarget) last.current = null
    },
  }
}

/** Unpinning removes just one copy. Archiving removes all copies, so only another session can take focus. */
export function neighbourRow(from: Element, action: 'archive' | 'unpin' = 'archive'): HTMLElement | null {
  const list = from.closest('.session-list')
  const own = from.closest('.session-item')
  if (!list || !own) return null
  const rows = [...list.querySelectorAll<HTMLElement>(localRow)].filter(reachable)
  const at = rows.findIndex(row => own.contains(row))
  const current = rows[at]
  if (!current) return null
  const id = sessionId(current)
  if (action === 'unpin') {
    const original = rows.find(row => row !== current && sessionId(row) === id)
    if (original) return original
  }
  const next = rows.find((row, i) => i > at && sessionId(row) !== id) ?? rows.findLast((row, i) => i < at && sessionId(row) !== id)
  if (next || action === 'archive') return next ?? null
  // The project's rows can all be folded. Keep the user's fold and focus a surviving tree control.
  return listStops(list).find(stop => !stop.closest('[data-shelf="pinned"]')) ?? null
}

/**
 * Where to scroll a list so a row shows: null while one of the session's rows (a pinned one has two) is already in view,
 * else the scroll position that brings the first one just inside the nearer edge. The list's foot fades out, so a row
 * there counts as in view only above the fade; at the top, a row's `inset` is what its shelf's name, held at the top
 * while the shelf scrolls, covers.
 */
export function revealScroll(
  view: { top: number; bottom: number },
  rows: ReadonlyArray<{ top: number; bottom: number; inset?: number }>,
  scrollTop: number,
  fade = 20,
): number | null {
  const bottom = view.bottom - fade
  const top = (row: { inset?: number }) => view.top + (row.inset ?? 0)
  const row = rows[0]
  if (!row || rows.some(item => item.top >= top(item) && item.bottom <= bottom)) return null
  return Math.max(0, row.top < top(row) ? scrollTop - (top(row) - row.top) : scrollTop + (row.bottom - bottom))
}

/** Where a row or shelf name sits for {@link revealScroll}; a row's top scroll margin is its shelf's name above it. */
const revealBox = (element: HTMLElement) => {
  const { top, bottom } = element.getBoundingClientRect()
  return { top, bottom, inset: Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0 }
}

/** What changes a shelf's or device's height as it folds: its body, and the sessions past its cut. */
const SHELF_BODY = ':is(.session-group > .ui-collapse, .device-section > .ui-collapse, .other-project-collapse, .session-rest)'
const shelfLayoutMoving = (list: HTMLElement) =>
  list.querySelector(`${SHELF_BODY}:is([data-state='closing'], [data-state='open']:not([data-settled]))`) !== null

export function remoteShelfSignature(computers: readonly OtherComputerList[], folded: ReadonlySet<string>): string {
  return computers
    .map(({ hostId, projects }) => {
      if (folded.has(computerShelfKey(hostId))) return `|${hostId}:`
      const visible = projects.map(({ id, sessions }) => {
        const key = remoteProjectKey(hostId, id)
        if (folded.has(key)) return key
        return `${key}:${sessions.length}:${folded.has(shelfMoreKey(key)) ? '1' : '0'}`
      })
      return `|${hostId}:${visible.join(',')}`
    })
    .join('')
}

/** A fold moves its own rows. Measure once it settles so the next reorder starts at the actual positions. */
export function useSidebarMotion(list: RefObject<HTMLElement | null>, context: string, signature: string) {
  useScrollHover(list)
  const padding = useRef<number | null>(null)
  const remeasure = useListMotion(list, context, signature, shelfLayoutMoving)
  const onScroll = (event: UIEvent<HTMLElement>) => {
    // Shelf names paint only when rows have started to pass underneath them.
    const scroller = event.currentTarget
    padding.current ??= Number.parseFloat(getComputedStyle(scroller).paddingTop) || 0
    scroller.toggleAttribute('data-shelf-held', scroller.scrollTop > padding.current)
  }
  const onTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (
      event.propertyName === 'grid-template-rows'
      && event.elapsedTime > 0
      && event.target instanceof Element
      && event.target.matches(SHELF_BODY)
    )
      remeasure()
  }
  return { remeasure, onScroll, onTransitionEnd }
}

export function listKey(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.nativeEvent.isComposing || !(event.target instanceof HTMLElement)) return
  const move = arrowMove(event.target, event.key)
  if (move?.kind === 'fold') move.toggle.click()
  else if (move) {
    move.to.focus({ preventScroll: true })
    const scroller = event.currentTarget
    const top = revealScroll(scroller.getBoundingClientRect(), [revealBox(move.to)], scroller.scrollTop)
    if (top !== null) scroller.scrollTo({ top })
  } else if (!(VERTICAL_KEYS.has(event.key) && event.target.matches(STOP))) return
  // ↑/↓ at either end stay put rather than scroll the list away from the focus.
  event.preventDefault()
}

type RemoteSession = { hostId: string; taskId: string }

/** A pointer selection stays at its current scroll position. A destination from a shortcut, search or
 * the running list is revealed if necessary, using the same fold and duplicate rules as arrow keys. */
export function useSidebarSelection(
  list: RefObject<HTMLElement | null>,
  selectedId: string | null,
  remote: RemoteSession | null | undefined,
  onSelect: (id: string) => void,
  onOpenRemote: ((hostId: string, taskId: string, separateWindow?: boolean) => void) | undefined,
) {
  const picked = useRef<{ hostId?: string; taskId: string } | null>(null)
  const pick = useCallback(
    (taskId: string) => {
      picked.current = { taskId }
      onSelect(taskId)
    },
    [onSelect],
  )
  const pickRemote = useCallback(
    (hostId: string, taskId: string, separateWindow?: boolean) => {
      if (!separateWindow) picked.current = { hostId, taskId }
      if (onOpenRemote) onOpenRemote(hostId, taskId, separateWindow)
      else void shellComputers()?.open(hostId, taskId)
    },
    [onOpenRemote],
  )

  const hostId = remote?.hostId
  const taskId = remote?.taskId ?? selectedId
  useLayoutEffect(() => {
    const from = picked.current
    picked.current = null
    const element = list.current
    if (!element || !taskId || (from?.taskId === taskId && from.hostId === hostId)) return
    const view = element.getBoundingClientRect()
    if (view.height === 0) return
    const id = CSS.escape(taskId)
    const target = hostId
      ? `[data-other-computer="${CSS.escape(hostId)}"] .session-item-main[data-other-task="${id}"]`
      : `.session-item-main:is([data-task-id="${id}"], [data-dispatch-session="${id}"])`
    const rows = [...element.querySelectorAll<HTMLElement>(target)].filter(reachable).map(revealBox)
    const top = revealScroll(view, rows, element.scrollTop)
    if (top !== null) element.scrollTo({ top, behavior: 'instant' })
  }, [list, hostId, taskId])
  return { pick, pickRemote }
}
