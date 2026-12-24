/**
 * Runs in the page for `browser.ts`: reads, on every frame, what is drawn and where it stands, and keeps what the browser
 * itself reports (layout shifts, long tasks, requests). A layout shift is only reported for what is in both of two frames,
 * so a placeholder that gives way to content elsewhere, or a scroll position written late, is told by the frames alone.
 */

/** `[left, top, width, height]` in CSS pixels, inside the pane the element belongs to: a pane that slides moves only itself. */
export type Box = [left: number, top: number, width: number, height: number]

export interface SampledFrame {
  /** Milliseconds since the page's time origin. */
  at: number
  /** What the conversation shows: turns of the session entered, the placeholder, what was there before, or nothing. */
  shows: 'content' | 'placeholder' | 'before' | 'empty'
  /** By element: an element keeps its number for as long as it is the same one. */
  boxes: Record<string, Box>
}

export interface PageRecord {
  /** When the row was clicked. */
  clickedAt: number
  frames: SampledFrame[]
  /** What each number stands for. */
  names: Record<string, string>
  shifts: Array<{ at: number; value: number; recentInput: boolean; sources: Array<{ node: string; from: Box; to: Box }> }>
  longTasks: Array<{ at: number; ms: number }>
  requests: Array<{ at: number; end: number; path: string }>
}

declare global {
  interface Window {
    openPerf: { start(clickOn: string | null): void; contentAt(): number | null; stop(): PageRecord }
  }
}

/** Set in the page's session storage before a reload that is to be read from its first frame. */
export const READ_THE_LOAD = 'perf:open:load'

export function installSampler(readTheLoad: string): void {
  const CONVERSATION = 'main.workspace:not([inert]) .transcript'
  const TRACKED = [
    // The transcript: rows, the blocks in them, and the placeholders.
    '[data-message-id]',
    '.transcript :is(p, li, pre, table, h1, h2, h3, h4, .process-row, .plan-card, .tool-card, .turn-changes, .assistant-meta)',
    '.transcript .ui-skeleton',
    '.transcript .older-history',
    // Around it: the heads, the notices, the input with each of its controls, and the lists.
    '.app-shell :is(button, textarea, h1, h2, [contenteditable="true"], [role="textbox"], [role="status"], [role="alert"])',
    '.banner-region',
    '.composer-dock',
    '.composer-dock > *',
    '.conversation-rail',
    '.session-group',
    '.right-panel',
  ].join(',')
  const PANES = 'main.workspace, .phone-list, #session-navigation, dialog, .right-panel'

  type Area = { top: number; left: number; bottom: number; right: number }

  const numbers = new WeakMap<Element, string>()
  let last = 0
  let names: Record<string, string> = {}
  let frames: SampledFrame[] = []
  let shifts: PageRecord['shifts'] = []
  let longTasks: PageRecord['longTasks'] = []
  let requests: PageRecord['requests'] = []
  let clickedAt = 0
  let startedAt = 0
  let running = false
  let before = new Set<string>()

  const describe = (element: Element): string => {
    const classes = (element.getAttribute('class') ?? '').trim().split(/\s+/u).slice(0, 2).join('.')
    const label = element.getAttribute('aria-label') ?? (element.childElementCount < 3 ? (element.textContent ?? '') : '')
    const row = element.closest('[data-message-id]')
    const within = row ? ' in the transcript' : element.closest('.composer-dock') ? ' in the composer' : ''
    return `${element.tagName.toLowerCase()}${classes ? `.${classes}` : ''}${label ? ` 「${label.trim().slice(0, 24)}」` : ''}${within}`
  }
  const numberOf = (element: Element): string => {
    let number = numbers.get(element)
    if (number === undefined) {
      number = String(++last)
      numbers.set(element, number)
    }
    names[number] ??= describe(element)
    return number
  }
  const round = (value: number) => Math.round(value * 10) / 10
  const boxOf = (rect: DOMRect, from: { left: number; top: number }): Box => [
    round(rect.left - from.left),
    round(rect.top - from.top),
    round(rect.width),
    round(rect.height),
  ]
  const drawn = (element: Element) =>
    element.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true })

  const sample = (): void => {
    if (!running) return
    if (!document.body) return void next()
    const boxes: SampledFrame['boxes'] = {}
    const origins = new Map<Element | null, { left: number; top: number }>([[null, { left: 0, top: 0 }]])
    for (const pane of document.querySelectorAll(PANES)) {
      const rect = pane.getBoundingClientRect()
      origins.set(pane, rect)
      if (rect.width > 0 && rect.right > 0 && rect.left < innerWidth && drawn(pane)) {
        const number = numberOf(pane)
        names[number] = `pane ${describe(pane)}`
        boxes[number] = boxOf(rect, { left: 0, top: 0 })
      }
    }
    const scroller = document.querySelector(CONVERSATION)
    let content = false
    let old = false
    let placeholder = false
    const read = (element: Element, rect: DOMRect, pane: Element | null, inTranscript: boolean) => {
      if (inTranscript) {
        // A turn's plan or changes stand in it beside its rows, and can fill the pane on their own.
        const turn = element.closest('[data-turn]')?.getAttribute('data-turn')
        if (element.closest('.transcript-loading')) placeholder = true
        else if (turn && before.has(turn)) old = true
        else if (turn) content = true
      }
      boxes[numberOf(element)] = boxOf(rect, origins.get(pane)!)
    }
    // Only into what is on screen: a size read inside a turn or a fold the page skips would lay all of it out.
    const walk = (parent: Element, area: Area, pane: Element | null, inTranscript: boolean): void => {
      for (const element of parent.children) {
        if (element.hasAttribute('hidden') || element instanceof SVGElement) continue
        const rect = element.getBoundingClientRect()
        const bare = rect.width === 0 && rect.height === 0
        if (!bare && (rect.bottom <= area.top || rect.top >= area.bottom || rect.right <= area.left || rect.left >= area.right)) continue
        if (!bare && element.matches(TRACKED) && drawn(element)) read(element, rect, pane, inTranscript)
        if (element === scroller) walk(element, rect, pane, true)
        else walk(element, area, origins.has(element) ? element : pane, inTranscript)
      }
    }
    walk(document.body, { top: 0, left: 0, bottom: innerHeight, right: innerWidth }, null, false)
    frames.push({
      at: performance.now(),
      shows: content ? 'content' : placeholder ? 'placeholder' : old ? 'before' : 'empty',
      boxes,
    })
    next()
  }
  const tasks = (window as { scheduler?: { postTask?: (run: () => void, options: { priority: 'user-blocking' }) => Promise<void> } })
    .scheduler
  // Read right after the frame was drawn and ahead of the page's own queued work, so that nothing no frame showed is read.
  const next = () => requestAnimationFrame(() => void tasks!.postTask!(sample, { priority: 'user-blocking' }))

  const observe = (type: string, take: (entry: PerformanceEntry) => void) => {
    new PerformanceObserver(list => {
      if (running) for (const entry of list.getEntries()) take(entry)
    }).observe({ type, buffered: true })
  }
  observe('layout-shift', entry => {
    const shift = entry as PerformanceEntry & {
      value: number
      hadRecentInput: boolean
      sources: Array<{ node: Node | null; previousRect: DOMRect; currentRect: DOMRect }>
    }
    const origin = { left: 0, top: 0 }
    shifts.push({
      at: shift.startTime,
      value: shift.value,
      recentInput: shift.hadRecentInput,
      sources: shift.sources.map(({ node, previousRect, currentRect }) => ({
        node: node instanceof Element ? describe(node) : (node?.nodeName ?? 'gone'),
        from: boxOf(previousRect, origin),
        to: boxOf(currentRect, origin),
      })),
    })
  })
  observe('longtask', entry => longTasks.push({ at: entry.startTime, ms: entry.duration }))
  performance.setResourceTimingBufferSize(10_000)
  observe('resource', entry => {
    const { startTime, responseEnd, name } = entry as PerformanceResourceTiming
    const url = new URL(name)
    requests.push({ at: startTime, end: responseEnd, path: url.pathname.replace('/link/api/', '') + url.search })
  })

  window.openPerf = {
    start(clickOn) {
      names = {}
      frames = []
      shifts = []
      longTasks = []
      requests = []
      startedAt = performance.now()
      clickedAt = clickOn === null ? startedAt : 0
      before = new Set(Array.from(document.querySelectorAll('.transcript [data-turn]'), turn => turn.getAttribute('data-turn')!))
      if (clickOn !== null) {
        const heard = (event: Event) => {
          if (!(event.target instanceof Element) || !event.target.closest(`[data-task-id="${clickOn}"]`)) return
          clickedAt = event.timeStamp
          window.removeEventListener('click', heard, true)
        }
        window.addEventListener('click', heard, true)
      }
      running = true
      next()
    },
    contentAt: () => (clickedAt === 0 ? null : (frames.find(frame => frame.at >= clickedAt && frame.shows === 'content')?.at ?? null)),
    stop() {
      running = false
      const kept = <T extends { at: number }>(items: T[], since = clickedAt) => items.filter(item => item.at >= since)
      return {
        clickedAt,
        // The last frame before the click too: what the first one after it is compared with.
        frames: [...frames.filter(frame => frame.at < clickedAt).slice(-1), ...kept(frames)],
        names,
        shifts: kept(shifts),
        longTasks: longTasks.filter(task => task.at + task.ms >= clickedAt),
        requests: kept(requests, startedAt),
      }
    },
  }
  if (sessionStorage.getItem(readTheLoad) !== null) {
    sessionStorage.removeItem(readTheLoad)
    window.openPerf.start(null)
  }
}
