// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { Transcript } from '../src/components/Transcript.tsx'
import { ALWAYS_MOUNTED, MAX_WINDOW_TURNS, requestTranscriptRow } from '../src/components/transcriptWindow.ts'
import { useReadingPosition } from '../src/core/useReadingPosition.ts'
import { pageApi } from '../src/core/api.ts'
import { useWindowedReading } from '../src/hooks/useWindowedReading.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

const TIME = '2026-12-08T00:00:00.000Z'
/** Every turn, and every slot, is this tall in the layout below; the viewport shows three of them. */
const TURN = 300
const VIEW = 900

/** A browser's ResizeObserver, delivering only when told: happy-dom lays nothing out. */
const observers = new Set<FakeResizeObserver>()
class FakeResizeObserver {
  readonly targets = new Set<Element>()
  constructor(readonly callback: ResizeObserverCallback) {
    observers.add(this)
  }
  observe(target: Element) {
    this.targets.add(target)
  }
  unobserve(target: Element) {
    this.targets.delete(target)
  }
  disconnect() {
    this.targets.clear()
    observers.delete(this)
  }
}
function deliverSizes() {
  for (const observer of [...observers]) {
    const entries = [...observer.targets]
      .filter(target => target.isConnected)
      .map(
        target =>
          ({
            target,
            borderBoxSize: [{ blockSize: TURN, inlineSize: 600 }],
            contentBoxSize: [{ blockSize: TURN - 32, inlineSize: 600 }],
            contentRect: { height: TURN - 32 },
          }) as unknown as ResizeObserverEntry,
      )
    if (entries.length) observer.callback(entries, observer as unknown as ResizeObserver)
  }
}

let scroller: HTMLDivElement
let extraHeight = 0
const turnsIn = () => [...scroller.querySelectorAll('.turn')]
/** The layout a browser would give: each turn or slot one under another, the scroller a viewport tall at the top. */
function layOut(element: HTMLDivElement) {
  scroller = element
  let top = 0
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: VIEW })
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => turnsIn().length * TURN + extraHeight })
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, element.scrollHeight - VIEW))
    },
  })
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    let top = 0,
      height = 0
    const turn = scroller?.contains(this) ? this.closest('.turn') : null
    if (turn) {
      // A row sits at the top of its turn.
      top = turnsIn().indexOf(turn) * TURN - scroller.scrollTop
      height = turn === this ? TURN : TURN / 2
    } else if (this === scroller) height = VIEW
    return { top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
  })
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
afterEach(() => {
  api.mockReset()
  extraHeight = 0
  document.getSelection()?.removeAllRanges()
})

function longDetail(turns: number, extra: Partial<TaskDetail> = {}): TaskDetail {
  const messages: Message[] = []
  for (let index = 0; index < turns; index++)
    messages.push(
      { id: `u${index}`, role: 'user', text: `Question ${index}`, createdAt: TIME },
      { id: `a${index}`, role: 'assistant', text: `Answer ${index}`, createdAt: TIME },
    )
  return {
    summary: { id: 'long', harnessId: 'claude', title: 'Long', status: 'idle', updatedAt: TIME },
    messages,
    approvals: [],
    liveText: '',
    cursor: messages.length,
    sync: { instanceId: 'host', revision: 1 },
    ...extra,
  }
}

const frames = () => act(async () => new Promise(resolve => setTimeout(resolve, 40)))
const mountedTurns = () => [...scroller.querySelectorAll('[data-turn]')].map(turn => turn.getAttribute('data-turn')!)
const isMountedTurn = (key: string) => scroller.querySelector(`[data-turn="${key}"]`) !== null
const mountedTurn = (index: number) => scroller.querySelector<HTMLElement>(`[data-turn="u${index}"]`)!
const scrollTo = (top: number) =>
  act(async () => {
    scroller.scrollTop = top
    scroller.dispatchEvent(new Event('scroll'))
  })

type Props = Partial<ComponentProps<typeof Transcript>>

/** A transcript in a scroller of its own, as ConversationView gives it, at `top`. */
async function open(detail: TaskDetail, props: Props = {}, top = Number.POSITIVE_INFINITY) {
  const element = document.createElement('div')
  element.className = 'transcript'
  document.body.append(element)
  layOut(element)
  const root = createRoot(element)
  const viewport = { current: element }
  const draw = async (next: TaskDetail, more: Props = {}) => {
    await act(async () => {
      root.render(
        createElement(Transcript, { detail: next, approvals: [], harnessName: 'Claude', replyViewport: viewport, ...props, ...more }),
      )
    })
    await frames()
  }
  await act(async () => {
    root.render(createElement(Transcript, { detail, approvals: [], harnessName: 'Claude', replyViewport: viewport, ...props }))
  })
  // The reading position's first write, which the browser follows with a scroll event.
  await scrollTo(top)
  await frames()
  return { root, draw, close: () => close(root, element) }
}
async function close(root: Root, element: HTMLElement) {
  await act(async () => root.unmount())
  element.remove()
}

describe('a long transcript mounts only the turns near the viewport', () => {
  it('opens a 1,000-turn session with a bounded number of turns, the newest among them, and slots for the rest', async () => {
    const view = await open(longDetail(1000))
    try {
      const mounted = mountedTurns()
      expect(mounted.length).toBeGreaterThanOrEqual(ALWAYS_MOUNTED + 1)
      expect(mounted.length).toBeLessThanOrEqual(MAX_WINDOW_TURNS + ALWAYS_MOUNTED + 1)
      expect(mounted).toContain('u999')
      expect(mounted).toContain('u995')
      expect(scroller.querySelectorAll('[data-message-id]').length).toBeLessThan(2 * (MAX_WINDOW_TURNS + ALWAYS_MOUNTED + 1))
      const slots = [...scroller.querySelectorAll<HTMLElement>('[data-turn-slot]')]
      expect(slots.length + mounted.length).toBe(1000)
      expect(slots[0]!.getAttribute('data-turn-slot')).toBe('u0')
      expect(slots[0]!.getAttribute('aria-hidden')).toBe('true')
      expect(slots[0]!.style.blockSize).toMatch(/px$/)
      expect(scroller.textContent).not.toContain('Question 0')
    } finally {
      await view.close()
    }
  })

  it('moves the window with the scroll position, and not for a scroll that stays within it', async () => {
    const view = await open(longDetail(1000))
    try {
      await scrollTo(500 * TURN)
      expect(isMountedTurn('u500')).toBe(true)
      expect(isMountedTurn('u0')).toBe(false)
      expect(isMountedTurn('u990')).toBe(false)
      expect(isMountedTurn('u999')).toBe(true)
      const before = mountedTurns()
      const row = scroller.querySelector('[data-turn="u500"]')
      await scrollTo(500 * TURN + 2 * TURN)
      expect(mountedTurns()).toEqual(before)
      expect(scroller.querySelector('[data-turn="u500"]')).toBe(row)
      await scrollTo(0)
      expect(isMountedTurn('u0')).toBe(true)
      expect(isMountedTurn('u500')).toBe(false)
      expect(scroller.textContent).toContain('Question 0')
    } finally {
      await view.close()
    }
  })

  it('mounts every turn while in-session find is open, so it finds text in all of them, and windows again once it closes', async () => {
    const detail = longDetail(120)
    const view = await open(detail)
    try {
      expect(mountedTurns().length).toBeLessThan(120)
      await view.draw(detail, { findOpen: true })
      expect(mountedTurns()).toHaveLength(120)
      expect(scroller.querySelectorAll('[data-turn-slot]')).toHaveLength(0)
      expect(scroller.textContent).toContain('Answer 0')
      await view.draw(detail, { findOpen: false })
      expect(mountedTurns().length).toBeLessThan(120)
      expect(isMountedTurn('u119')).toBe(true)
    } finally {
      await view.close()
    }
  })

  it('keeps the active plan step visible, expands by batch and restores the reader’s range after find', async () => {
    const plan = Array.from({ length: 137 }, (_, i) => ({
      content: 'Task ' + i,
      status: i === 83 ? ('in_progress' as const) : ('pending' as const),
    }))
    const detail = longDetail(1, { plan })
    const view = await open(detail)
    try {
      const count = () => scroller.querySelectorAll('.plan-entry').length
      const select = (text: string) =>
        act(() =>
          [...scroller.querySelectorAll<HTMLButtonElement>('.plan-card-body button')].find(button => button.textContent === text)!.click(),
        )
      expect(scroller.querySelector('.plan-card-count')?.textContent).toBe('0/137')
      expect(scroller.querySelector('.plan-in_progress .plan-text')?.textContent).toBe('Task 83')
      expect(scroller.querySelector('.plan-in_progress')?.getAttribute('aria-posinset')).toBe('84')
      expect(count()).toBe(24)
      select('查看前面的 24 步')
      select('查看后面的 24 步')
      expect(count()).toBe(72)
      await view.draw(detail, { findOpen: true })
      expect(count()).toBe(plan.length)
      expect(scroller.querySelector('.plan-text')?.textContent).toBe('Task 0')
      await view.draw(detail, { findOpen: false })
      expect(count()).toBe(72)
      select('显示全部 137 步')
      expect(count()).toBe(plan.length)
      select('收起更多步骤')
      expect(count()).toBe(24)
    } finally {
      await view.close()
    }
  })

  it('keeps the previous turn checklist open in place without jumping when a new turn starts, and folds it on fresh mount', async () => {
    const turn1Plan = [
      { content: 'Audit', status: 'completed' as const },
      { content: 'Ship', status: 'completed' as const },
    ]
    const firstTurn: TaskDetail = {
      summary: { id: 'plan-turns', harnessId: 'claude', title: 'Plan turns', status: 'idle', updatedAt: TIME },
      messages: [
        { id: 'u0', role: 'user', text: 'First turn', createdAt: TIME, turn: { endedAt: TIME, activeMs: 100, plan: turn1Plan } },
        { id: 'a0', role: 'assistant', text: 'Done.', createdAt: TIME },
      ],
      plan: turn1Plan,
      approvals: [],
      liveText: '',
      cursor: 1,
      sync: { instanceId: 'host', revision: 1 },
    }
    const view = await open(firstTurn)
    try {
      const turn0Head = () => scroller.querySelector('[data-turn="u0"] .plan-card-head')
      expect(turn0Head()?.getAttribute('aria-expanded')).toBe('true')
      expect(scroller.querySelectorAll('.plan-card')).toHaveLength(1)

      // Start Turn 2: Turn 1 keeps its already-open checklist in place (no layout jump), and Turn 2 gets no ghost checklist.
      const secondTurn: TaskDetail = {
        ...firstTurn,
        summary: { ...firstTurn.summary, status: 'running', runId: 'r2' },
        messages: [...firstTurn.messages, { id: 'u1', role: 'user', text: 'Second turn', createdAt: TIME, turnId: 'r2' }],
        plan: undefined,
        cursor: 2,
        sync: { instanceId: 'host', revision: 2 },
      }
      await view.draw(secondTurn, { active: true })
      expect(scroller.querySelectorAll('.plan-card')).toHaveLength(1)
      expect(turn0Head()?.getAttribute('aria-expanded')).toBe('true')
      expect(scroller.querySelector('[data-turn="u1"] .plan-card')).toBeNull()

      // Even if a stale detail.plan lingers from an older Host, Turn 2 still renders no ghost checklist.
      await view.draw({ ...secondTurn, plan: turn1Plan }, { active: true })
      expect(scroller.querySelectorAll('.plan-card')).toHaveLength(1)
      expect(scroller.querySelector('[data-turn="u1"] .plan-card')).toBeNull()
    } finally {
      await view.close()
    }

    // Reopening the 2-turn conversation mounts Turn 1 folded by default while keeping Turn 2 clear.
    const reopened = await open({
      ...firstTurn,
      messages: [...firstTurn.messages, { id: 'u1', role: 'user', text: 'Second turn', createdAt: TIME }],
      plan: undefined,
      cursor: 2,
    })
    try {
      expect(scroller.querySelectorAll('.plan-card')).toHaveLength(1)
      expect(scroller.querySelector('[data-turn="u0"] .plan-card-head')?.getAttribute('aria-expanded')).toBe('false')
      expect(scroller.querySelector('[data-turn="u1"] .plan-card')).toBeNull()
    } finally {
      await reopened.close()
    }
  })

  it('mounts the turn of a row being revealed, and of a row asked for by ID', async () => {
    const detail = longDetail(1000)
    const view = await open(detail)
    try {
      expect(scroller.querySelector('[data-message-id="a10"]')).toBeNull()
      await view.draw(detail, { revealMessageId: 'a10' })
      expect(scroller.querySelector('[data-message-id="a10"]')).not.toBeNull()
      expect(isMountedTurn('u11')).toBe(false)

      let mounts = false
      await act(async () => {
        mounts = requestTranscriptRow('a20')
      })
      expect(mounts).toBe(true)
      expect(scroller.querySelector('[data-message-id="a20"]')).not.toBeNull()
      // Already there: nothing to mount.
      expect(requestTranscriptRow('a999')).toBe(false)
    } finally {
      await view.close()
    }
  })

  it('keeps the turn that holds focus mounted when the view moves away from it', async () => {
    const view = await open(longDetail(1000))
    try {
      await scrollTo(500 * TURN)
      const row = scroller.querySelector<HTMLElement>('[data-message-id="a500"]')!
      row.tabIndex = -1
      await act(async () => {
        row.focus()
        row.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      })
      await scrollTo(Number.POSITIVE_INFINITY)
      expect(isMountedTurn('u500')).toBe(true)
      expect(isMountedTurn('u499')).toBe(false)
      expect(row.isConnected).toBe(true)
      expect(document.activeElement).toBe(row)
    } finally {
      await view.close()
    }
  })

  it('keeps a turn the reader clicked in mounted, so what they unfolded there stays unfolded', async () => {
    const view = await open(longDetail(1000))
    try {
      await scrollTo(500 * TURN)
      const row = scroller.querySelector<HTMLElement>('[data-message-id="a500"]')!
      await act(async () => {
        row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      // Focus moves elsewhere, so only the click holds the turn.
      await act(async () => {
        document.body.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      })
      await scrollTo(Number.POSITIVE_INFINITY)
      expect(isMountedTurn('u500')).toBe(true)
      expect(isMountedTurn('u499')).toBe(false)
      expect(row.isConnected).toBe(true)
    } finally {
      await view.close()
    }
  })

  it('keeps every turn a selection spans mounted, and lets them go once it is cleared', async () => {
    const view = await open(longDetail(1000))
    try {
      await scrollTo(500 * TURN)
      const range = document.createRange()
      range.setStart(scroller.querySelector('[data-message-id="a500"]')!, 0)
      range.setEnd(scroller.querySelector('[data-message-id="a503"]')!, 0)
      await act(async () => {
        document.getSelection()!.removeAllRanges()
        document.getSelection()!.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await scrollTo(Number.POSITIVE_INFINITY)
      expect(['u500', 'u501', 'u502', 'u503'].map(isMountedTurn)).toEqual([true, true, true, true])
      expect(isMountedTurn('u504')).toBe(false)
      await act(async () => {
        document.getSelection()!.removeAllRanges()
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(isMountedTurn('u500')).toBe(false)
    } finally {
      await view.close()
    }
  })

  it('mounts every turn before printing and windows again after', async () => {
    const view = await open(longDetail(120))
    try {
      await act(async () => {
        window.dispatchEvent(new Event('beforeprint'))
      })
      expect(mountedTurns()).toHaveLength(120)
      await act(async () => {
        window.dispatchEvent(new Event('afterprint'))
      })
      await frames()
      expect(mountedTurns().length).toBeLessThan(120)
    } finally {
      await view.close()
    }
  })
})

describe('jumping to a far row', () => {
  it('mounts the row’s turn before the reading position reveals it, and asks ahead for a session not yet shown', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    layOut(element)
    const root = createRoot(element)
    const viewport = { current: element }
    const found: Array<[string, boolean]> = []
    const reveal = vi.fn((id: string, _offset?: number, _hold?: boolean) => {
      found.push([id, element.querySelector(`[data-message-id="${id}"]`) !== null])
    })
    const show = vi.fn((_session: string, id?: string) => {
      found.push([`show:${id}`, id !== undefined && element.querySelector(`[data-message-id="${id}"]`) !== null])
    })
    let reading!: ReturnType<typeof useWindowedReading<{ contentRef: typeof viewport; reveal: typeof reveal; show: typeof show }>>
    function Page() {
      reading = useWindowedReading({ contentRef: viewport, reveal, show })
      return createElement(Transcript, { detail: longDetail(1000), approvals: [], harnessName: 'Claude', replyViewport: viewport })
    }
    try {
      await act(async () => {
        root.render(createElement(Page))
      })
      await scrollTo(Number.POSITIVE_INFINITY)
      await frames()
      await act(async () => {
        reading.reveal('a30', 12, true)
        reading.reveal('a999')
        reading.show('long', 'u40')
        reading.show('elsewhere', 'a5000')
      })
      expect(found).toEqual([
        ['a999', true],
        ['show:a5000', false],
        ['a30', true],
        ['show:u40', true],
      ])
      expect(reveal).toHaveBeenCalledWith('a30', 12, true)
    } finally {
      await close(root, element)
    }
  })
})

describe('revealing a far row with the reading position', () => {
  it('mounts the saved reading row on the first layout after history grows or shrinks above it', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    layOut(element)
    const root = createRoot(element)
    const detail = longDetail(120)
    let reading!: ReturnType<typeof useReadingPosition>
    function Page({ detail }: { detail: TaskDetail }) {
      reading = useReadingPosition({ sessionId: detail.summary.id, ready: true, contentVersion: detail.cursor })
      reading.containerRef.current = element
      return createElement(
        'div',
        { ref: reading.contentRef },
        createElement(Transcript, {
          detail,
          approvals: [],
          harnessName: 'Claude',
          replyViewport: reading.containerRef,
          getReadingMessageId: reading.getReadingMessageId,
        }),
      )
    }
    const draw = (next: TaskDetail) => act(async () => root.render(createElement(Page, { detail: next })))
    try {
      await draw(detail)
      await scrollTo(32 * TURN)
      await act(async () => reading.reveal('u32', -20))
      expect(element.scrollTop).toBe(32 * TURN + 20)
      await draw(longDetail(100, { summary: { ...detail.summary, id: 'other' } }))
      const older = longDetail(3).messages.map(message => ({ ...message, id: `older-${message.id}` }))
      await draw({ ...detail, messages: [...older, ...detail.messages], cursor: detail.cursor + older.length })
      expect(isMountedTurn('u32')).toBe(true)
      expect(element.scrollTop).toBe(35 * TURN + 20)
      // Revalidation reads back to the anchor, leaving older pages out of the refreshed window.
      await draw({ ...detail, messages: detail.messages.slice(20 * 2), cursor: detail.cursor + 7 })
      expect(isMountedTurn('u32')).toBe(true)
      expect(element.scrollTop).toBe(12 * TURN + 20)
      // Even the old window's first key is gone. The reader's own row is still present.
      await draw({ ...detail, messages: detail.messages.slice(31 * 2), cursor: detail.cursor + 8 })
      expect(isMountedTurn('u32')).toBe(true)
      expect(element.scrollTop).toBe(TURN + 20)
    } finally {
      await close(root, element)
    }
  })

  it('mounts the row’s turn and scrolls to it', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    layOut(element)
    const root = createRoot(element)
    const detail = longDetail(1000)
    let reading!: ReturnType<typeof useReadingPosition>
    function Page() {
      reading = useWindowedReading(useReadingPosition({ sessionId: 'long', ready: true, contentVersion: String(detail.cursor) }))
      reading.containerRef.current = element
      return createElement(
        'div',
        { ref: reading.contentRef, className: 'transcript-content' },
        createElement(Transcript, { detail, approvals: [], harnessName: 'Claude', replyViewport: reading.containerRef, active: true }),
      )
    }
    try {
      await act(async () => {
        root.render(createElement(Page))
      })
      await scrollTo(Number.POSITIVE_INFINITY)
      await frames()
      expect(element.querySelector('[data-message-id="a10"]')).toBeNull()
      await act(async () => {
        reading.reveal('a10')
      })
      await frames()
      expect(element.querySelector('[data-message-id="a10"]')).not.toBeNull()
      const top = element.scrollTop
      expect(top).toBeGreaterThan(10 * TURN - VIEW)
      expect(top).toBeLessThanOrEqual(10 * TURN)
      await act(async () => {
        element.dispatchEvent(new Event('scroll'))
      })
      expect(isMountedTurn('u10')).toBe(true)
    } finally {
      await close(root, element)
    }
  })
})

describe('a long transcript while a reply streams', () => {
  it('estimates skipped turns but takes the newest turn’s real size from the observer', async () => {
    const detail = longDetail(80, {
      summary: { id: 'first-size', harnessId: 'claude', title: 'Long', status: 'running', updatedAt: TIME },
    })
    const first = await open(detail)
    try {
      expect(mountedTurn(78).style.containIntrinsicBlockSize).toMatch(/^auto \d+px$/)
      expect(mountedTurn(79).style.containIntrinsicBlockSize).toBeFalsy()
      await act(async () => {
        deliverSizes()
      })
    } finally {
      await first.close()
    }
    const next = await open(longDetail(81, { summary: detail.summary }))
    try {
      expect(mountedTurn(79).style.containIntrinsicBlockSize).toBe(`auto ${TURN - 32}px`)
      expect(mountedTurn(80).style.containIntrinsicBlockSize).toBeFalsy()
    } finally {
      await next.close()
    }
  })

  it('keeps the view at the bottom and the newest turns mounted as the reply grows', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    layOut(element)
    const root = createRoot(element)
    let detail = longDetail(1000, {
      summary: { id: 'long', harnessId: 'claude', title: 'Long', status: 'running', updatedAt: TIME },
      liveText: '',
    })
    function Page({ detail: shown }: { detail: TaskDetail }) {
      const reading = useReadingPosition({
        sessionId: shown.summary.id,
        ready: true,
        contentVersion: `${shown.cursor}:${shown.liveText.length}`,
      })
      reading.containerRef.current = element
      return createElement(
        'div',
        { ref: reading.contentRef, className: 'transcript-content' },
        createElement(Transcript, {
          detail: shown,
          approvals: [],
          harnessName: 'Claude',
          replyViewport: reading.containerRef,
          active: true,
        }),
      )
    }
    try {
      await act(async () => {
        root.render(createElement(Page, { detail }))
      })
      await act(async () => {
        deliverSizes()
      })
      await frames()
      const bottom = () => element.scrollHeight - VIEW
      expect(element.scrollTop).toBe(bottom())
      const newest = element.querySelector('[data-turn="u995"]')
      expect(newest).not.toBeNull()
      const window = mountedTurns()
      for (let frame = 1; frame <= 5; frame++) {
        detail = { ...detail, liveText: `${detail.liveText}token ${frame} `.repeat(2) }
        extraHeight = frame * 120
        await act(async () => {
          root.render(createElement(Page, { detail }))
        })
        await act(async () => {
          deliverSizes()
        })
        await frames()
        expect(element.scrollTop).toBe(bottom())
        expect(mountedTurns()).toEqual(window)
        expect(element.querySelector('[data-turn="u995"]')).toBe(newest)
      }
      expect(element.textContent).toContain('token 5')
    } finally {
      await close(root, element)
    }
  })
})
