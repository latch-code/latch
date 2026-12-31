// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { cleanNotificationExcerpt, type Approval, type ChangeList, type CurrentDevice, type TurnChanges } from '@latch-code/protocol'
import type { SyntaxToken } from '../src/preview/highlight-protocol.ts'
import { createLineTokenSlicer, tokensMatchText } from '../src/components/DiffView.tsx'
import {
  createPinMark,
  drawPinMarks,
  formatPinNotes,
  freePinPoint,
  movePinMark,
  pinBadgeCenter,
  pinBadgeRadius,
  pinMarkAt,
  type PinCanvasContext,
} from '../src/composer/ImagePinAnnotate.tsx'
import type { Turn } from '../src/conversation.ts'
import { ChangesLinkContext } from '../src/conversation/changesLink.ts'
import { TurnSummaryOptions } from '../src/conversation/summaryOptions.ts'
import { pillLabels, TurnCards } from '../src/conversation/TurnCards.tsx'
import { buildNotificationCenter, emptyNotificationLedger } from '../src/core/notificationCenter.ts'
import { approvalActions } from '../src/core/permissions.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { fakeHostApi } from './host-api.ts'
import { bindSessionCacheAuthority, changeListCache } from '../src/core/sessionCache.ts'
import { diffCounts, diffLines } from '../src/diff.ts'
import { createStreamingMarkdown } from '../src/markdown/renderBlocks.tsx'
import { splitStreamBlocks, streamSource } from '../src/markdown/streamBlocks.ts'
import { carriedStartDraft, START_DRAFT_LIMIT } from '../src/newSession/StartComputer.tsx'
import { freezePaletteEntries } from '../src/palette/CommandPalette.tsx'
import type { PaletteEntry } from '../src/palette/model.ts'
import {
  carriedImages,
  heldImageDigests,
  rasterComparisonSides,
  safeSvgComparisonSide,
  VisualImageDiff,
} from '../src/panel/changes/VisualDiff.tsx'
import { focusSlotAfterLeave, resolveInlineApproval } from '../src/shell/NotificationCenter.tsx'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

function mount(element: ReturnType<typeof createElement>) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  act(() => {
    root.render(element)
  })
  return {
    container,
    rerender(next: ReturnType<typeof createElement>) {
      act(() => {
        root.render(next)
      })
    },
    unmount() {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

function makeTurnRecord(turnId: string, count: number): TurnChanges {
  return {
    turnId,
    startedAt: '2026-04-01T00:00:00.000Z',
    settledAt: '2026-04-01T00:00:01.000Z',
    state: 'settled',
    files: count,
  }
}

function makeChangeList(turnId: string, count: number): ChangeList {
  return {
    scope: 'turn',
    turnId,
    files: Array.from({ length: count }, (_, index) => ({
      root: 'main',
      path: `src/module-${index + 1}.ts`,
      status: 'M' as const,
      add: index + 1,
      del: 0,
    })),
    totals: { files: count, add: count, del: 0 },
    undo: { available: true },
  }
}

const emptyTurn: Turn = { key: 'u1', replies: [] }

function turnCardsWithRecords({ revision, active, ...props }: ComponentProps<typeof TurnCards> & { revision: string; active: boolean }) {
  return createElement(
    TurnSummaryOptions.Provider,
    { value: { undo: 'open', records: { revision, active }, refresh: vi.fn() } },
    createElement(TurnCards, props),
  )
}

describe('TurnCards flat file chips for <= 3 changed files', () => {
  it('withdraws an undo confirmation when the session starts work or the change list is refreshed', () => {
    bindSessionCacheAuthority('host-2:dev-1:all')
    const sessionId = 'sess-confirm'
    const turnId = 'turn-confirm'
    const record = makeTurnRecord(turnId, 2)
    const key = sessionId + '\0' + new URLSearchParams({ scope: 'turn', turn: turnId }).toString()
    changeListCache.set(key, { ...makeChangeList(turnId, 2), notCovered: ['generated.txt'] })
    const draw = (active: boolean, revision: string) =>
      turnCardsWithRecords({ sessionId, turn: emptyTurn, record, active, revision, engine: 'Test', outputs: undefined })
    const view = mount(draw(false, 'one'))
    try {
      const ask = () => {
        const button = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.changed-files-head button')).find(
          b => b.textContent === '撤销本轮',
        )
        if (!button) throw new Error('Missing undo control')
        act(() => button.click())
      }
      const canConfirm = () =>
        Array.from(view.container.querySelectorAll<HTMLButtonElement>('.changed-files-confirm button')).some(
          button => !button.disabled && !button.closest('[inert],[hidden]') && button.textContent === '撤销本轮',
        )
      ask()
      expect(canConfirm()).toBe(true)
      view.rerender(draw(true, 'one'))
      expect(view.container.querySelector('.changed-files-why')).not.toBeNull()
      expect(canConfirm()).toBe(false)
      view.rerender(draw(false, 'one'))
      expect(canConfirm()).toBe(false)
      ask()
      expect(canConfirm()).toBe(true)
      view.rerender(draw(false, 'two'))
      expect(canConfirm()).toBe(false)
    } finally {
      view.unmount()
      bindSessionCacheAuthority(null)
    }
  })

  it('renders 1-click inline file pills when 1 to 3 files changed while preserving 显示文件 disclosure, and folds when >= 4 files', () => {
    const openChanges = vi.fn()
    bindSessionCacheAuthority('host-1:dev-1:all')
    changeListCache.set(`sess-1\0${new URLSearchParams({ scope: 'turn', turn: 'turn-1' }).toString()}`, makeChangeList('turn-1', 2))
    changeListCache.set(`sess-1\0${new URLSearchParams({ scope: 'turn', turn: 'turn-2' }).toString()}`, makeChangeList('turn-2', 4))
    const twoFiles = mount(
      createElement(
        ChangesLinkContext.Provider,
        { value: { open: openChanges } },
        turnCardsWithRecords({
          sessionId: 'sess-1',
          turn: emptyTurn,
          record: makeTurnRecord('turn-1', 2),
          revision: 'r1',
          engine: 'Claude Code',
          active: false,
          outputs: undefined,
        }),
      ),
    )
    try {
      const pills = [...twoFiles.container.querySelectorAll<HTMLButtonElement>('.changed-file-pill')]
      expect(pills.map(button => button.textContent)).toEqual(['module-1.ts', 'module-2.ts'])
      const toggle = twoFiles.container.querySelector<HTMLButtonElement>('.changed-files-toggle')!
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        pills[1]!.click()
      })
      expect(openChanges).toHaveBeenCalledWith({
        turnId: 'turn-1',
        root: 'main',
        path: 'src/module-2.ts',
      })

      // Expanding switches from inline pills to the full `.summary-file` list.
      act(() => {
        toggle.click()
      })
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(twoFiles.container.querySelectorAll('.changed-file-pill')).toHaveLength(0)
      expect(twoFiles.container.querySelectorAll('.summary-file')).toHaveLength(2)

      // Collapse again, then verify 4 changed files omit inline pills when collapsed.
      act(() => {
        toggle.click()
      })
      twoFiles.rerender(
        createElement(
          ChangesLinkContext.Provider,
          { value: { open: openChanges } },
          turnCardsWithRecords({
            sessionId: 'sess-1',
            turn: emptyTurn,
            record: makeTurnRecord('turn-2', 4),
            revision: 'r2',
            engine: 'Claude Code',
            active: false,
            outputs: undefined,
          }),
        ),
      )
      expect(twoFiles.container.querySelector<HTMLButtonElement>('.changed-files-toggle')?.getAttribute('aria-expanded')).toBe('false')
      expect(twoFiles.container.querySelectorAll('.changed-file-pill')).toHaveLength(0)
    } finally {
      twoFiles.unmount()
      bindSessionCacheAuthority(null)
    }
  })
})

describe('a turn card whose files are still being read', () => {
  it('keeps its place until the list comes, and gives it up when the list cannot be read', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    bindSessionCacheAuthority('host-1:dev-1:all')
    let answer!: (list: ChangeList) => void
    let refuse!: (error: Error) => void
    const api = fakeHostApi()
    api.mockImplementation(
      () =>
        new Promise<ChangeList>((resolve, reject) => {
          answer = resolve
          refuse = reject
        }) as Promise<never>,
    )
    const card = (turnId: string, files: number) =>
      createElement(HostScope, {
        api,
        children: createElement(
          ChangesLinkContext.Provider,
          { value: { open: vi.fn() } },
          turnCardsWithRecords({
            sessionId: 'sess-2',
            turn: emptyTurn,
            record: makeTurnRecord(turnId, files),
            revision: 'r1',
            engine: 'Claude Code',
            active: false,
            outputs: undefined,
          }),
        ),
      })
    const view = mount(card('turn-7', 2))
    try {
      expect(view.container.querySelector('.turn-cards[data-awaited]')).not.toBeNull()
      expect(view.container.querySelector('.changed-files')).toBeNull()
      await act(async () => {
        answer(makeChangeList('turn-7', 2))
      })
      expect(view.container.querySelector('[data-awaited]')).toBeNull()
      expect(view.container.querySelector('.turn-cards .changed-files')).not.toBeNull()
      // A turn that changed nothing has no card to wait for, nor an empty wrapper adding block spacing.
      view.rerender(card('turn-8', 0))
      expect(view.container.querySelector('[data-awaited]')).toBeNull()
      expect(view.container.firstChild).toBeNull()
      view.rerender(card('turn-9', 3))
      expect(view.container.querySelector('.turn-cards[data-awaited]')).not.toBeNull()
      await act(async () => {
        refuse(new Error('offline'))
      })
      expect(view.container.querySelector('[data-awaited]')).toBeNull()
      expect(view.container.firstChild).toBeNull()
    } finally {
      view.unmount()
      bindSessionCacheAuthority(null)
      vi.unstubAllGlobals()
    }
  })

  it('mounts a zero-margin probe to revalidate when an earlier running read cached an empty file list', async () => {
    let intersect: ((isIntersecting: boolean) => void) | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly callback: IntersectionObserverCallback
        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback
        }
        observe(target: Element) {
          intersect = isIntersecting => {
            this.callback([{ isIntersecting, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
          }
        }
        disconnect() {}
      },
    )
    bindSessionCacheAuthority('host-1:dev-1:all')
    const sessionId = 'sess-stale'
    const turnId = 'turn-stale'
    const key = `${sessionId}\0${new URLSearchParams({ scope: 'turn', turn: turnId }).toString()}`
    changeListCache.set(key, makeChangeList(turnId, 0))
    const api = fakeHostApi()
    api.mockImplementation(async () => makeChangeList(turnId, 2) as never)
    const view = mount(
      createElement(HostScope, {
        api,
        children: createElement(
          ChangesLinkContext.Provider,
          { value: { open: vi.fn() } },
          turnCardsWithRecords({
            sessionId,
            turn: emptyTurn,
            record: makeTurnRecord(turnId, 2),
            revision: 'r2',
            engine: 'Claude Code',
            active: false,
            outputs: undefined,
          }),
        ),
      }),
    )
    try {
      expect(view.container.querySelector('.turn-cards-probe')).not.toBeNull()
      expect(api).not.toHaveBeenCalled()
      await act(async () => {
        intersect?.(true)
      })
      expect(api).toHaveBeenCalledTimes(1)
      expect(view.container.querySelector('.turn-cards .changed-files')).not.toBeNull()
    } finally {
      view.unmount()
      bindSessionCacheAuthority(null)
      vi.unstubAllGlobals()
    }
  })
})

describe('file chip labels on a turn card', () => {
  it('shows the bare name, and only as many folders as tell two files of one name apart', () => {
    expect(pillLabels([{ path: 'src/a.ts' }, { path: 'README.md' }])).toEqual([
      { folder: '', name: 'a.ts' },
      { folder: '', name: 'README.md' },
    ])
    expect(pillLabels([{ path: 'apps/web/src/index.ts' }, { path: 'apps/host/src/index.ts' }, { path: 'index.ts' }])).toEqual([
      { folder: 'web/src/', name: 'index.ts' },
      { folder: 'host/src/', name: 'index.ts' },
      { folder: '', name: 'index.ts' },
    ])
    // The same path in two folders of the session cannot be told apart by its folders: the whole path, and no loop.
    expect(
      pillLabels([
        { root: 'a', path: 'src/x.ts' },
        { root: 'b', path: 'src/x.ts' },
      ]),
    ).toEqual([
      { folder: 'src/', name: 'x.ts' },
      { folder: 'src/', name: 'x.ts' },
    ])
  })
})

describe('safeSvgComparisonSide and VisualImageDiff', () => {
  it('normalizes safe drawing SVGs and rejects scripts, event handlers, foreignObject, and external references', () => {
    const valid = safeSvgComparisonSide('<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#000"/></svg>')
    expect(valid).toBeDefined()
    expect(valid!.url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    const decoded = decodeURIComponent(valid!.url.slice('data:image/svg+xml;charset=utf-8,'.length))
    expect(decoded).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(decoded).toContain('width="24"')
    expect(decoded).toContain('height="24"')

    for (const unsafe of [
      '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>',
      '<svg viewBox="0 0 10 10" onload="alert(1)"><rect width="10" height="10"/></svg>',
      '<svg viewBox="0 0 10 10"><foreignObject><div>html</div></foreignObject></svg>',
      '<svg viewBox="0 0 10 10"><image href="https://evil.example/x.png"/></svg>',
      '<svg viewBox="0 0 10 10"><style>@import url(https://evil.example/x.css);</style></svg>',
    ]) {
      expect(safeSvgComparisonSide(unsafe)).toBeUndefined()
    }
  })

  it('switches between side-by-side and keyboard-accessible swipe comparison', () => {
    const before = safeSvgComparisonSide('<svg viewBox="0 0 16 16"><rect width="8" height="8"/></svg>')!
    const after = safeSvgComparisonSide('<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>')!
    const view = mount(createElement(VisualImageDiff, { before, after }))
    try {
      expect(view.container.querySelector('.visual-diff-grid')).toBeTruthy()
      const swipeTab = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('滑动对比'))!
      act(() => {
        swipeTab.click()
      })
      const slider = view.container.querySelector<HTMLElement>('[role="slider"]')!
      expect(slider.getAttribute('aria-valuenow')).toBe('50')
      act(() => {
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('55')
      act(() => {
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('0')
      expect(slider.getAttribute('aria-valuetext')).toBe('修改前 0%，修改后 100%')
      act(() => {
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('25')
    } finally {
      view.unmount()
    }
  })

  it('opens the next image the way the last one was compared, and offers each side large from side by side', () => {
    const before = safeSvgComparisonSide('<svg viewBox="0 0 16 16"><rect width="8" height="8"/></svg>')!
    const after = safeSvgComparisonSide('<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>')!
    // The test above left the page on the swipe.
    const view = mount(createElement(VisualImageDiff, { before, after }))
    try {
      expect(view.container.querySelector('[role="slider"]')).toBeTruthy()
      const sideTab = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('并排对比'))!
      act(() => {
        sideTab.click()
      })
      const frames = [...view.container.querySelectorAll<HTMLButtonElement>('button.visual-diff-frame')]
      expect(frames.map(frame => frame.getAttribute('aria-label'))).toEqual(['放大查看修改前', '放大查看修改后'])
    } finally {
      view.unmount()
    }
    // A file with one side has nothing to swipe, whatever was chosen last.
    const single = mount(createElement(VisualImageDiff, { after }))
    try {
      expect(single.container.querySelectorAll('button.visual-diff-frame')).toHaveLength(1)
      expect(single.container.querySelector('[role="slider"]')).toBeNull()
    } finally {
      single.unmount()
    }
  })
})

describe('image sides carried between reads of one changed file', () => {
  const side = (digest: string, base64?: string) => ({
    mime: 'image/png' as const,
    bytes: 3,
    digest,
    ...(base64 === undefined ? {} : { base64 }),
  })

  it('names only the sides it holds bytes for, and fills a side the Host left out from them', () => {
    const held = { before: side('a'.repeat(64), 'AAAA'), after: side('b'.repeat(64), 'BBBB') }
    expect(heldImageDigests(undefined)).toBeUndefined()
    expect(heldImageDigests({ before: { mime: 'image/png', bytes: 3, base64: 'AAAA' } })).toBeUndefined()
    expect(heldImageDigests(held)).toEqual(['a'.repeat(64), 'b'.repeat(64)])

    // Nothing changed: the pair is the very object held, so its data URLs are not built again.
    expect(carriedImages({ before: side('a'.repeat(64)), after: side('b'.repeat(64)) }, held)).toBe(held)
    // A Host that sends the bytes anyway still leaves the held objects in place.
    expect(carriedImages({ before: side('a'.repeat(64), 'AAAA'), after: side('b'.repeat(64), 'BBBB') }, held)).toBe(held)

    // The file changed again: the old 'after' is the new 'before', and only the new side came with bytes.
    const next = carriedImages({ before: side('b'.repeat(64)), after: side('c'.repeat(64), 'CCCC') }, held)
    expect(next).toEqual({ before: held.after, after: side('c'.repeat(64), 'CCCC') })
    expect((next as { before: unknown }).before).toBe(held.after)
    expect(rasterComparisonSides(next as typeof held)).toEqual({
      before: { url: 'data:image/png;base64,BBBB', bytes: 3 },
      after: { url: 'data:image/png;base64,CCCC', bytes: 3 },
    })
  })

  it('asks again when a side came without bytes that are no longer held, and passes a first read through', () => {
    const first = { after: side('c'.repeat(64), 'CCCC') }
    expect(carriedImages(first, undefined)).toBe(first)
    expect(carriedImages(undefined, first)).toBeUndefined()
    expect(carriedImages({ after: side('d'.repeat(64)) }, first)).toBe('missing')
    // With nothing held there is nothing to ask again with: the row shows no picture rather than a broken one.
    expect(carriedImages({ after: side('d'.repeat(64)) }, undefined)).toBeUndefined()
    expect(rasterComparisonSides({ after: side('d'.repeat(64)) })).toEqual({})
  })
})

describe('ImagePinAnnotate geometry, note formatting, and canvas drawing', () => {
  it('distinguishes click pins from dragged boxes, numbers notes sequentially, and clamps edge badges inside the canvas', () => {
    const pin = createPinMark('k1', [100, 120], [103, 122])
    expect(pin).toEqual({ key: 'k1', point: [103, 122], note: '' })

    const box = createPinMark('k2', [80, 90], [20, 40])
    expect(box).toEqual({
      key: 'k2',
      point: [20, 40],
      box: { from: [80, 90], to: [20, 40] },
      note: '',
    })

    expect(formatPinNotes([{ note: '顶部间距收紧 8px' }, { note: '   ' }, { note: '按钮改成次级样式' }])).toBe(
      '1. 顶部间距收紧 8px\n3. 按钮改成次级样式',
    )

    const calls: string[] = []
    const ctx: PinCanvasContext = {
      lineWidth: 1,
      strokeStyle: '',
      fillStyle: '',
      font: '',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      beginPath: () => void calls.push('beginPath'),
      arc: (x, y, r) => void calls.push(`arc:${x},${y},${r}`),
      fill: () => void calls.push('fill'),
      stroke: () => void calls.push('stroke'),
      strokeRect: (x, y, w, h) => void calls.push(`rect:${x},${y},${w},${h}`),
      fillText: (text, x, y) => void calls.push(`text:${text}@${x},${y}`),
    }
    const natural = { width: 400, height: 300 }
    const radius = pinBadgeRadius(natural)
    drawPinMarks(
      ctx,
      [{ point: [0, 0] }, { point: [20, 40], box: { from: [80, 90], to: [20, 40] } }],
      { fill: '#111', ink: '#fff', ring: '#fff' },
      natural,
    )
    // Edge click at (0, 0) is clamped inward by at least `radius + 2` so the circle never clips.
    const firstArc = calls.find(entry => entry.startsWith('arc:'))!
    const [cx, cy] = firstArc.slice(4).split(',').map(Number)
    expect(cx).toBeGreaterThanOrEqual(radius + 2)
    expect(cy).toBeGreaterThanOrEqual(radius + 2)
    expect(calls.filter(entry => entry.startsWith('rect:'))).toHaveLength(2)
    expect(calls.some(entry => entry.startsWith('text:1@'))).toBe(true)
    expect(calls.some(entry => entry.startsWith('text:2@'))).toBe(true)

    // The chosen mark gets one more ring and its box the accent; the saved picture, drawn with no choice, gets neither.
    const arcs = calls.filter(entry => entry.startsWith('arc:')).length
    calls.length = 0
    const strokes: string[] = []
    const watched: PinCanvasContext = {
      ...ctx,
      strokeRect: (x, y, w, h) => {
        strokes.push(String(watched.strokeStyle))
        ctx.strokeRect(x, y, w, h)
      },
    }
    drawPinMarks(
      watched,
      [{ point: [0, 0] }, { point: [20, 40], box: { from: [80, 90], to: [20, 40] } }],
      { fill: '#111', ink: '#fff', ring: '#fff', accent: '#06f' },
      natural,
      1,
    )
    expect(calls.filter(entry => entry.startsWith('arc:'))).toHaveLength(arcs + 1)
    expect(strokes).toEqual(['#fff', '#06f'])
  })

  it('finds the mark under a press, moves a mark inside the picture, and places a keyboard pin clear of the others', () => {
    const natural = { width: 400, height: 300 }
    const radius = pinBadgeRadius(natural)
    const edge = pinBadgeCenter([0, 0], natural)
    expect(edge[0]).toBeGreaterThanOrEqual(radius + 2)
    expect(pinBadgeCenter([200, 150], natural)).toEqual([200, 150])

    const marks = [{ point: [0, 0] as const }, { point: [200, 150] as const }, { point: [204, 150] as const }]
    // A pin at the edge is found where its number is drawn, not at the corner it was pressed at.
    expect(pinMarkAt(marks, edge, natural)).toBe(0)
    // Two numbers overlap: the later one is drawn on top, so it is the one pressed.
    expect(pinMarkAt(marks, [202, 150], natural)).toBe(2)
    expect(pinMarkAt(marks, [300, 60], natural)).toBe(-1)
    expect(pinMarkAt(marks, [200 + radius + 6, 150], natural)).toBe(-1)
    // A finger reaches further than the number's own circle.
    expect(pinMarkAt([{ point: [200, 150] }], [200 + radius + 6, 150], natural, radius + 10)).toBe(0)

    // A pin follows the pointer from where its number is drawn and stops at the picture's edge.
    expect(movePinMark({ point: [0, 0] as const }, 10, 5, natural).point).toEqual([edge[0] + 10, edge[1] + 5])
    expect(movePinMark({ point: [200, 150] as const }, 9000, -9000, natural).point).toEqual(pinBadgeCenter([400, 0], natural))
    // A box moves whole: its size is kept when it reaches an edge.
    const box = { point: [20, 40] as const, box: { from: [80, 90] as const, to: [20, 40] as const } }
    expect(movePinMark(box, 10, -10, natural)).toEqual({ point: [30, 30], box: { from: [90, 80], to: [30, 30] } })
    expect(movePinMark(box, -500, 500, natural)).toEqual({ point: [0, 250], box: { from: [60, 300], to: [0, 250] } })

    expect(freePinPoint([], natural)).toEqual([200, 150])
    const second = freePinPoint([{ point: [200, 150] }], natural)
    expect(second).not.toEqual([200, 150])
    expect(pinMarkAt([{ point: [200, 150] }], second, natural)).toBe(-1)
  })
})

describe('focus after a notification row leaves', () => {
  it('goes to the row that took its place, the last row when it was last, and nowhere while the row is still listed', () => {
    expect(focusSlotAfterLeave(['a', 'b', 'c'], undefined)).toBeUndefined()
    expect(focusSlotAfterLeave(['a', 'b', 'c'], { eventId: 'b', slot: 1 })).toBeUndefined()
    expect(focusSlotAfterLeave(['a', 'c'], { eventId: 'b', slot: 1 })).toBe(1)
    expect(focusSlotAfterLeave(['a', 'b'], { eventId: 'c', slot: 2 })).toBe(1)
    expect(focusSlotAfterLeave([], { eventId: 'a', slot: 0 })).toBe(-1)
  })
})

describe('NotificationCenter excerpt cleaning, O(1) hydration, and inline approval safety gates', () => {
  const fullDevice: CurrentDevice = {
    id: 'dev_1111111111111111111111',
    name: 'Mac',
    status: 'active',
    listener: 'unix',
    dataScope: 'all',
    scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
    fingerprint: 'AAAA BBBB CCCC DDDD EEEE',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-17T00:00:00.000Z',
    credentialExpiresAt: '2027-01-01T00:00:00.000Z',
    pairedBy: { method: 'lpc' },
    current: true,
    renewAfter: '2026-12-25T00:00:00.000Z',
  }

  it('strips markdown formatting and control characters from notification excerpts', () => {
    expect(
      cleanNotificationExcerpt('### 完成\n已更新 `TurnCards.tsx` 与 **[链接](https://example.com)**\u202E\n```sh\nrm -rf /\n```'),
    ).toBe('完成 已更新 TurnCards.tsx 与 链接')
  })

  it('allows inline decisions only on ordinary single-line non-diff approvals without hidden characters', () => {
    const baseApproval: Approval = {
      id: 'ap-1',
      sessionId: 'sess-1',
      toolName: 'bash',
      reason: 'Run unit tests',
      requestedAt: '2026-12-17T06:00:00.000Z',
      risk: 'R1',
      tool: { kind: 'execute', input: JSON.stringify({ command: 'pnpm test' }) },
    }
    const r1View = resolveInlineApproval(baseApproval, approvalActions(baseApproval, { ...fullDevice, scopes: [...fullDevice.scopes] }))
    expect(r1View).toMatchObject({ subject: 'pnpm test', mono: true, inlineEligible: true })

    // A command near the limit stays whole: the row wraps it instead of cutting it, so nothing 允许 covers is hidden.
    const longCommand = `pnpm exec vitest run --config vitest.config.ts ${'apps/web/test/a-long-file-name.test.ts'.padEnd(48, 'x')}`
    const long: Approval = { ...baseApproval, tool: { kind: 'execute', input: JSON.stringify({ command: longCommand }) } }
    expect(longCommand.length).toBeGreaterThan(70)
    expect(resolveInlineApproval(long, approvalActions(long, { ...fullDevice, scopes: [...fullDevice.scopes] }))).toMatchObject({
      subject: longCommand,
      inlineEligible: true,
    })

    // A call without a command shows its arguments too: the heading alone may name only the tool.
    const fetchCall: Approval = {
      ...baseApproval,
      toolName: 'web_fetch',
      tool: { kind: 'fetch', input: JSON.stringify({ url: 'https://example.com/install.sh' }) },
    }
    expect(resolveInlineApproval(fetchCall, approvalActions(fetchCall, { ...fullDevice, scopes: [...fullDevice.scopes] }))).toMatchObject({
      inlineEligible: true,
      detail: '{"url":"https://example.com/install.sh"}',
    })
    const longArgs: Approval = {
      ...baseApproval,
      toolName: 'web_fetch',
      tool: { kind: 'fetch', input: JSON.stringify({ url: `https://example.com/${'a'.repeat(160)}` }) },
    }
    const longArgsView = resolveInlineApproval(longArgs, approvalActions(longArgs, { ...fullDevice, scopes: [...fullDevice.scopes] }))
    expect(longArgsView?.inlineEligible).toBe(false)
    expect(longArgsView?.detail).toBeUndefined()

    // Elevated R2 must NEVER allow inline approval.
    const r2Approval: Approval = { ...baseApproval, risk: 'R2' }
    const r2View = resolveInlineApproval(r2Approval, approvalActions(r2Approval, { ...fullDevice, scopes: [...fullDevice.scopes] }))
    expect(r2View?.inlineEligible).toBe(false)

    // Multi-line commands must NEVER allow inline approval (second line would be hidden).
    const multiLine: Approval = {
      ...baseApproval,
      tool: { kind: 'execute', input: JSON.stringify({ command: 'echo safe\nrm -rf build' }) },
    }
    expect(
      resolveInlineApproval(multiLine, approvalActions(multiLine, { ...fullDevice, scopes: [...fullDevice.scopes] }))?.inlineEligible,
    ).toBe(false)

    // Hidden bidi characters must NEVER allow inline approval.
    const bidi: Approval = {
      ...baseApproval,
      tool: { kind: 'execute', input: JSON.stringify({ command: 'pnpm test \u202E' }) },
    }
    expect(resolveInlineApproval(bidi, approvalActions(bidi, { ...fullDevice, scopes: [...fullDevice.scopes] }))?.inlineEligible).toBe(
      false,
    )

    // Approvals carrying file diffs must open the drawer rather than allowing unseen edits inline.
    const withDiff: Approval = {
      ...baseApproval,
      toolName: 'write_file',
      tool: {
        kind: 'edit',
        input: JSON.stringify({ path: 'src/a.ts' }),
        diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b', previous: 'text' }],
      },
    }
    expect(
      resolveInlineApproval(withDiff, approvalActions(withDiff, { ...fullDevice, scopes: [...fullDevice.scopes] }))?.inlineEligible,
    ).toBe(false)
  })

  it('hydrates 400 sessions and notifications in O(N) without duplicate session-category rows', () => {
    const tasks = Array.from({ length: 400 }, (_, i) => ({
      id: `sess-${i}`,
      harnessId: 'standard',
      title: `Session ${i}`,
      status: 'idle' as const,
      updatedAt: '2026-12-17T06:00:00.000Z',
    }))
    const started = performance.now()
    const summary = buildNotificationCenter(
      {
        tasks,
        approvals: [],
        notifications: {
          sequence: 1,
          activeIds: ['rdy:sess-0:run-1'],
          items: [
            {
              seq: 1,
              eventId: 'rdy:sess-0:run-1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-17T06:00:05.000Z',
              active: true,
              sessionId: 'sess-0',
              excerpt: '全部 18 项样式测试已通过。',
              private: false,
            },
          ],
        },
      },
      { ledger: emptyNotificationLedger(), isSessionUnread: () => true },
    )
    expect(performance.now() - started).toBeLessThan(150)
    const sess0Rows = summary.entries.filter(entry => entry.sessionId === 'sess-0')
    expect(sess0Rows).toHaveLength(1)
    expect(sess0Rows[0]?.excerpt).toBe('全部 18 项样式测试已通过。')
  })
})

describe('CommandPalette frozen order and extreme hot-path performance primitives', () => {
  it('freezes open palette order while keeping live entry callbacks and appending newly created entries', () => {
    const mk = (id: string, label: string): PaletteEntry => ({ id, label, icon: null, run: () => {} })
    const initial = [mk('s1', 'One'), mk('s2', 'Two'), mk('s3', 'Three')]
    const frozenIds = initial.map(e => e.id)

    // Reordered update with fresh object for s2 and brand-new s4:
    const s2Updated = mk('s2', 'Two (running)')
    const reordered = [s2Updated, mk('s4', 'Four'), mk('s3', 'Three'), mk('s1', 'One')]
    const stabilized = freezePaletteEntries(reordered, frozenIds)
    expect(stabilized.map(e => e.id)).toEqual(['s1', 's2', 's3', 's4'])
    expect(stabilized[1]).toBe(s2Updated)
  })

  it('computes diffCounts in O(min(m, n)) rolling space identically to full diffLines across edge cases', () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'a\nb\nc\n'],
      ['a\nb\nc\n', ''],
      ['same\nline\n', 'same\nline\n'],
      ['head\na\nb\nc\ntail\n', 'head\na\nX\nc\nY\ntail\n'],
      [
        Array.from({ length: 300 }, (_, i) => `line-${i}`).join('\n'),
        Array.from({ length: 300 }, (_, i) => (i % 7 === 0 ? `changed-${i}` : `line-${i}`)).join('\n'),
      ],
    ]
    const started = performance.now()
    for (const [oldText, newText] of cases) {
      const fast = diffCounts({ path: 'x.ts', ...(oldText !== undefined ? { oldText } : {}), newText })
      const full = diffLines(oldText, newText)
      expect(fast).toEqual({ added: full.added, removed: full.removed })
    }
    expect(performance.now() - started).toBeLessThan(200)
  })

  it('slices syntax tokens in a single forward pass and reuses whole token objects without allocations', () => {
    const t0: SyntaxToken = { text: 'const ', role: 'keyword' }
    const t1: SyntaxToken = { text: 'count', role: 'plain' }
    const t2: SyntaxToken = { text: ' = ', role: 'punctuation' }
    const t3: SyntaxToken = { text: '42', role: 'number' }
    const tokens = [t0, t1, t2, t3]
    expect(tokensMatchText(tokens, 'const count = 42')).toBe(true)
    expect(tokensMatchText(tokens, 'const count = 43')).toBe(false)

    const slice = createLineTokenSlicer(tokens)
    const first = slice(0, 6)!
    expect(first).toHaveLength(1)
    expect(first[0]).toBe(t0) // Exact token reference reused!
    const middle = slice(6, 14)!
    expect(middle).toEqual([t1, t2])
    expect(middle[0]).toBe(t1)
    expect(middle[1]).toBe(t2)
    const partial = slice(14, 15)!
    expect(partial).toEqual([{ text: '4', role: 'number' }])
  })

  it('splits streaming Markdown incrementally with 100% identical block output to full resplitting', () => {
    const paragraphs = [
      '# Heading\n\nFirst paragraph with **bold** and `code`.',
      '- list item 1\n- list item 2\n  ```ts\n  const x = 1\n  ```',
      '$$\na^2 + b^2 = c^2\n$$',
      '[docs]: https://example.com\n\nParagraph referencing [docs].',
      'Final streaming paragraph growing token by token with numbers 1 2 3 4 5.',
    ].join('\n\n')

    const incrementalRenders: string[] = []
    const fullRenders: string[] = []
    const inc = createStreamingMarkdown(
      source => source,
      (_src, child, index) => `${index}:${String(child)}`,
    )
    for (let cursor = 12; cursor <= paragraphs.length; cursor += 17) {
      const prefix = paragraphs.slice(0, cursor)
      const incOut = inc(prefix, true)
      const fullBlocks = splitStreamBlocks(streamSource(prefix))
      const freshFull = createStreamingMarkdown(
        source => source,
        (_src, child, index) => `${index}:${String(child)}`,
      )(prefix, true)
      expect(incOut).toEqual(freshFull)
      if (fullBlocks) incrementalRenders.push(String(fullBlocks.length))
      if (fullBlocks) fullRenders.push(String(fullBlocks.length))
    }
    expect(incrementalRenders.length).toBeGreaterThan(10)
    expect(incrementalRenders).toEqual(fullRenders)
  })
})

describe('the draft carried to another computer', () => {
  it('carries a draft whole up to the limit and nothing of a longer one', () => {
    expect(carriedStartDraft(undefined)).toEqual({ kept: false })
    expect(carriedStartDraft('  \n')).toEqual({ kept: false })
    expect(carriedStartDraft('fix the flaky test')).toEqual({ carried: 'fix the flaky test', kept: false })
    const atLimit = 'a'.repeat(START_DRAFT_LIMIT)
    expect(carriedStartDraft(atLimit)).toEqual({ carried: atLimit, kept: false })
    expect(carriedStartDraft(`${atLimit}b`)).toEqual({ kept: true })
  })
})
