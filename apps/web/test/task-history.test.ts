import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  emptyHistoryFacts,
  type Message,
  type TaskDetail,
  type TaskHistory,
  type TaskMessagesEvent,
  type TaskStateEvent,
} from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { MAX_SINGLE_DETAIL_COST, ProjectionGuard } from '../src/core/projection.ts'
import { bodyOnlyChange } from '../src/core/liveDetail.ts'
import { TaskStreamProjection } from '../src/core/taskStream.ts'
import {
  awaitingHistory,
  holdsMessage,
  loadAllHistory,
  loadOlderHistory,
  registerHistoryLoader,
  wholeDetail,
  type HistoryLoader,
} from '../src/core/sessionHistory.ts'
import { ReadingPositionController, type ReadingViewport } from '../src/core/useReadingPosition.ts'

/** A page that joined on, not one refused or found stale. */
function joinedOf<T>(shown: T | 'stale' | undefined): T {
  if (shown === undefined || shown === 'stale') throw new Error(`page did not join: ${String(shown)}`)
  return shown
}

const time = '2026-12-01T00:00:00.000Z'
const SESSION = 'session-a'
const ids = (messages: readonly Message[]) => messages.map(message => message.id)

/** A session of `count` rows, a user prompt every second row. */
const rows = (count: number, from = 0): Message[] =>
  Array.from({ length: count }, (_, index) => {
    const at = from + index
    return { id: `m${at}`, role: at % 2 === 0 ? 'user' : 'assistant', text: `row ${at}` }
  })

function history(total: number, start: number, all: readonly Message[], earlierSince = 0): TaskHistory {
  return {
    earlierSince,
    total,
    start,
    hasOlder: start > 0,
    ...(start > 0 ? { cursor: `${start}.cursor`, previousId: all[start - 1].id } : {}),
    earlier: { ...emptyHistoryFacts(), turns: Math.ceil(start / 2), steps: Math.floor(start / 2) },
  }
}

/** The newest rows of `all` from `start`, as the Host's tail is shaped. */
function tail(all: readonly Message[], start: number, revision: number, earlierSince = 0): TaskDetail {
  return {
    summary: { harnessId: 'standard', id: SESSION, title: 'A', status: 'running', updatedAt: time },
    messages: all.slice(start),
    approvals: [],
    liveText: '',
    cursor: 1,
    history: history(all.length, start, all, earlierSince),
    sync: { instanceId: 'host', revision },
  }
}

function page(all: readonly Message[], start: number, end: number, revision = 1) {
  return {
    sessionId: SESSION,
    messages: all.slice(start, end),
    history: history(all.length, start, all),
    sync: { instanceId: 'host', revision },
  }
}

let unregister = () => {}
afterEach(() => {
  unregister()
  vi.unstubAllGlobals()
})

describe('paged history in the projection', () => {
  it('opens with the tail, puts older pages before it and keeps them through newer tail frames', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    const opened = tail(all, 8, 5)
    expect(guard.admit(ticket, opened)).toBe(opened)

    // A page that does not end where the shown rows start is refused.
    expect(guard.prepend(ticket, page(all, 2, 6))).toBeUndefined()
    const second = joinedOf(guard.prepend(ticket, page(all, 4, 8)))
    expect(ids(second.messages)).toEqual(ids(all.slice(4)))
    expect(second.history).toMatchObject({ start: 4, hasOlder: true, total: 12, previousId: 'm3' })
    const first = joinedOf(guard.prepend(ticket, page(all, 0, 4)))
    expect(ids(first.messages)).toEqual(ids(all))
    expect(first.history?.hasOlder).toBe(false)

    // The stream's next state is again only the newest turns: what is held before it stays, as the same objects.
    const grown = [...all, ...rows(2, 12)]
    const joined = guard.admit(ticket, tail(grown, 10, 6), 'stream')!
    expect(ids(joined.messages)).toEqual(ids(grown))
    expect(joined.messages[0]).toBe(first.messages[0])
    expect(joined.history).toMatchObject({ start: 0, hasOlder: false, total: 14 })
    // A frame that changes only the live text keeps the joined array itself.
    const sameRows = { ...tail(grown, 10, 7), messages: joined.messages.slice(10) }
    const next = guard.admit(ticket, sameRows, 'stream')!
    expect(next.messages.slice(0, 10)).toEqual(joined.messages.slice(0, 10))
    expect(guard.shown(ticket)).toBe(next)
  })

  it('lets a newer page stand alone when it no longer joins on what is held, or once the stream distrusts it', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    guard.admit(ticket, tail(all, 8, 1))
    guard.prepend(ticket, page(all, 4, 8))
    // The rows before the new tail changed under what is held (a rewind, a compaction): no join.
    const rewritten = all.map((message, index) => (index === 7 ? { ...message, id: 'other' } : message))
    const alone = guard.admit(ticket, tail(rewritten, 8, 2), 'stream')!
    expect(alone.history?.start).toBe(8)
    expect(alone.messages).toHaveLength(4)

    guard.prepend(ticket, page(rewritten, 4, 8))
    guard.distrustHistory()
    const fresh = guard.admit(ticket, tail(all, 8, 3), 'stream')!
    expect(fresh.history?.start).toBe(8)
    // Only the next one: after it, joining resumes.
    guard.prepend(ticket, page(all, 4, 8))
    expect(guard.admit(ticket, tail(all, 8, 4), 'stream')?.history?.start).toBe(4)
  })

  it('keeps older rows across a reconnect only when the Host tells none of them changed since they were held', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    guard.admit(ticket, tail(all, 8, 5))
    guard.prepend(ticket, page(all, 4, 8, 5))
    // Only rows appended since: the older rows held are still the session's.
    const grown = [...all, ...rows(2, 12)]
    expect(guard.admit(ticket, tail(grown, 10, 9, 5))?.history?.start).toBe(4)
    // A row held changed in place while the connection was gone (same ID, new content): the tail stands alone.
    const changed = grown.map((message, index) => (index === 5 ? { ...message, text: 'changed' } : message))
    const alone = guard.admit(ticket, tail(changed, 10, 12, 11))!
    expect(alone.history?.start).toBe(10)
    expect(alone.messages.some(message => message.text === 'row 5')).toBe(false)
    // A Host that does not tell can never prove them.
    guard.prepend(ticket, page(changed, 6, 10, 12))
    const { earlierSince: _since, ...untold } = tail(changed, 10, 13).history!
    expect(guard.admit(ticket, { ...tail(changed, 10, 13), history: untold })?.history?.start).toBe(10)
  })

  it('keeps older rows through the stream’s own frames, which keep them current', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    guard.admit(ticket, tail(all, 8, 5, 5), 'stream')
    guard.prepend(ticket, page(all, 4, 8, 6))
    // The subscription's baseline told 5; a frame at 7 is applied on it, not read after a gap.
    expect(guard.admit(ticket, tail(all, 8, 7, 5), 'stream', [], true)?.history?.start).toBe(4)
  })

  it('keeps text-only streaming on the transcript path after prepending history', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    const first = { ...tail(all, 8, 5), liveText: 'a' }
    guard.admit(ticket, first, 'stream')
    guard.prepend(ticket, page(all, 4, 8, 5))
    const before = joinedOf(guard.prepend(ticket, page(all, 0, 4, 5)))
    let after = before
    for (let revision = 6; revision < 106; revision++) {
      const updated = { ...first, liveText: after.liveText + 'b', sync: { instanceId: 'host', revision } }
      after = guard.admit(ticket, updated, 'stream', [], true)!
      expect(after.messages).toBe(before.messages)
      expect(bodyOnlyChange(before, after)).toBe(true)
    }
    const changed = { ...all[1]!, text: 'new output' }
    const correction = guard.admit(
      ticket,
      { ...first, liveText: after.liveText, sync: { instanceId: 'host', revision: 106 } },
      'stream',
      [{ index: 1, message: changed }],
      true,
    )!
    expect(correction.messages[1]).toBe(changed)
    expect(bodyOnlyChange(after, correction)).toBe(false)
  })

  it('refuses a page that brings a row it already holds, on the first page read and on later ones', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    guard.admit(ticket, tail(all, 8, 5))
    const repeat = (start: number, end: number, id: string) => ({
      ...page(all, start, end),
      messages: all.slice(start, end).map((row, index) => (index === 0 ? { ...row, id } : row)),
    })
    expect(guard.prepend(ticket, repeat(4, 8, 'm9'))).toBeUndefined()
    joinedOf(guard.prepend(ticket, page(all, 4, 8)))
    expect(guard.prepend(ticket, repeat(0, 4, 'm6'))).toBeUndefined()
    expect(guard.prepend(ticket, repeat(0, 4, 'm2'))).toBeUndefined()
    expect(joinedOf(guard.prepend(ticket, page(all, 0, 4))).messages.map(row => row.id)).toEqual(all.map(row => row.id))
  })

  it('refuses an older page that a change after its read covers, so it is read again', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    guard.admit(ticket, tail(all, 8, 5), 'stream')
    // The stream changed row 5 at revision 7, while a page of rows 4 to 8 read at revision 6 was on its way.
    const changed = { ...all[5]!, text: 'changed' }
    guard.admit(ticket, tail(all, 8, 7), 'stream', [{ index: 5, message: changed }], true)
    expect(guard.prepend(ticket, page(all, 4, 8, 6))).toBe('stale')
    const again = guard.prepend(
      ticket,
      page(
        all.map((row, index) => (index === 5 ? changed : row)),
        4,
        8,
        7,
      ),
    )
    expect(again).not.toBe('stale')
    expect((again as TaskDetail).messages[1]!.text).toBe('changed')
    // A complete state that tells of a change before what it holds refuses a page read before that change.
    expect(guard.admit(ticket, tail(all, 8, 9, 9))?.history?.start).toBe(8)
    expect(guard.prepend(ticket, page(all, 4, 8, 8))).toBe('stale')
  })

  it('reopens a warm session with the older pages it had read', () => {
    const all = rows(12)
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select(SESSION)
    const ticket = guard.capture()
    guard.admit(ticket, tail(all, 8, 1))
    const read = joinedOf(guard.prepend(ticket, page(all, 4, 8)))
    guard.select('session-b')
    expect(guard.select(SESSION, true)).toBe(read)
  })

  it.each(['filled', 'oversized', 'advanced', 'revalidated'] as const)(
    'keeps the verified %s tail when older pages exceed the cache limit',
    mode => {
      const all = rows(12)
      all[mode === 'oversized' ? 5 : 1].text = 'x'.repeat(MAX_SINGLE_DETAIL_COST / 2)
      const guard = new ProjectionGuard()
      guard.bind('host')
      guard.select(SESSION)
      const ticket = guard.capture()
      const opened = tail(all, 8, 1)
      guard.admit(ticket, opened)
      joinedOf(guard.prepend(ticket, page(all, 4, 8)))
      const whole = joinedOf(guard.prepend(ticket, page(all, 0, 4)))
      let expected = mode === 'oversized' ? opened : tail(all, 4, 1)
      if (mode === 'advanced') {
        all.push(...rows(2, 12))
        expected = tail(all, 10, 2)
        guard.admit(ticket, expected, 'stream')
      } else if (mode === 'revalidated') {
        // A 304 reuses the displayed rows, including the pages prepended since the HTTP response.
        expected = tail(all, 4, 2)
        guard.admit(ticket, { ...whole, sync: expected.sync })
      }
      const start = expected.history!.start
      guard.select('session-b')
      const cached = guard.select(SESSION, true)
      expect(cached?.history).toEqual(expected.history)
      expect(cached?.messages.length).toBe(expected.messages.length)
      expect(cached?.sync).toEqual(expected.sync)
      expect(cached?.messages).toEqual(expected.messages)
      const older = joinedOf(guard.prepend(guard.capture(), page(all, start - 2, start, 2)))
      expect(ids(older.messages)).toEqual(ids(all.slice(start - 2)))
      guard.select('session-b')
      guard.invalidate()
      expect(guard.select(SESSION, true)).toBeNull()
    },
  )
})

function state(detail: TaskDetail, stateSeq = 1): string {
  const event: TaskStateEvent = {
    type: 'task-state',
    instanceId: 'host',
    sessionId: SESSION,
    revision: detail.sync!.revision,
    hostTime: time,
    stream: { protocol: 'delta-v2', subscriptionId: 'subscription-a', stateSeq },
    detail,
  }
  return JSON.stringify(event)
}

function changes(messages: TaskMessagesEvent['messages'], stateSeq = 2, revision = 10): string {
  const event: TaskMessagesEvent = {
    type: 'task-messages',
    instanceId: 'host',
    sessionId: SESSION,
    revision,
    hostTime: time,
    stream: { protocol: 'delta-v2', subscriptionId: 'subscription-a', stateSeq },
    baseSeq: stateSeq - 1,
    set: {},
    unset: [],
    messages,
  }
  return JSON.stringify(event)
}

describe('task-messages frames over a tail', () => {
  const all = rows(2001)
  const opened = () => {
    const stream = new TaskStreamProjection('host', SESSION)
    const result = stream.receive({ event: 'task-state', data: state(tail(all, 1981, 9)) })
    expect(result.kind).toBe('detail')
    return stream
  }

  it('applies changes at the session’s own indexes and passes on updates before the held rows', () => {
    const stream = opened()
    const edited = { ...all[1990], text: 'edited' }
    const older = { ...all[3], text: 'older edit' }
    const result = stream.receive({
      event: 'task-messages',
      data: changes({
        from: 2001,
        keep: 2001,
        update: [
          { index: 3, message: older },
          { index: 1990, message: edited },
        ],
        append: rows(1, 2001),
      }),
    })
    if (result.kind !== 'detail') throw new Error(result.kind)
    expect(result.detail.messages).toHaveLength(21)
    expect(result.detail.messages[9]).toEqual(edited)
    expect(result.detail.messages.at(-1)!.id).toBe('m2001')
    expect(result.detail.history).toMatchObject({ start: 1981, total: 2002 })
    expect(result.outside).toEqual([{ index: 3, message: older }])
  })

  it('refuses a frame based on a full baseline, and asks for a paged resync when it drops rows before the tail', () => {
    expect(opened().receive({ event: 'task-messages', data: changes({ from: 20, keep: 20, update: [], append: rows(1, 20) }) }).kind).toBe(
      'repair',
    )
    const dropped = opened().receive({ event: 'task-messages', data: changes({ from: 2001, keep: 1500, update: [], append: [] }) })
    expect(dropped).toEqual({ kind: 'repair', history: true })
    // Within the held rows a rewind is an ordinary change.
    const rewound = opened().receive({ event: 'task-messages', data: changes({ from: 2001, keep: 1995, update: [], append: [] }) })
    if (rewound.kind !== 'detail') throw new Error(rewound.kind)
    expect(rewound.detail.messages).toHaveLength(14)
    expect(rewound.detail.history?.total).toBe(1995)
  })

  it('never takes a frame that would move the revision back', () => {
    const stream = opened()
    expect(stream.receive({ event: 'task-messages', data: changes({ from: 2001, keep: 2001, update: [], append: [] }, 2, 8) }).kind).toBe(
      'repair',
    )
  })
})

describe('rows wanted before they are read', () => {
  it('recognizes an already loaded nested member when opened from its approval', () => {
    const leaf: Message = { id: 'leaf', role: 'tool', text: '', subagent: { title: 'Helper', steps: [] } }
    const child = { ...leaf, id: 'child', subagent: { title: 'Helper', steps: [leaf] } }
    const root = { ...leaf, id: 'root', subagent: { title: 'Helper', steps: [child] } }
    expect(holdsMessage({ messages: [root] }, 'leaf')).toBe(true)
    expect(holdsMessage({ messages: [root] }, 'absent')).toBe(false)
  })

  it('reads older pages until a row to reveal is held, and every page for find or print', async () => {
    const all = rows(12)
    let held = tail(all, 8, 1)
    const until = vi.fn(async (_sessionId: string, target: string) => {
      held = { ...held, messages: target === 'all' ? all : all.slice(2), history: history(12, target === 'all' ? 0 : 2, all) }
      return true
    })
    const loader: HistoryLoader = { older: vi.fn(async () => false), until }
    unregister = registerHistoryLoader(loader)
    expect(awaitingHistory(held, ['m9'])).toBe(false)
    expect(awaitingHistory(held, [undefined, 'm2'])).toBe(true)
    expect(until).toHaveBeenCalledWith(SESSION, 'm2')
    await Promise.resolve()
    expect(holdsMessage(held, 'm2')).toBe(true)
    expect(awaitingHistory(held, ['m2'])).toBe(false)
    await loadAllHistory(SESSION)
    expect(held.messages).toHaveLength(12)
    expect(awaitingHistory(held, ['m0'])).toBe(false)
  })

  it('asks every connection’s loader, each answering only for the session it has open', async () => {
    const held = new Map<HistoryLoader, string[]>()
    const loaderOf = (own: string) => {
      const answered: string[] = []
      const answer = async (sessionId: string) => {
        if (sessionId !== own) return false
        answered.push(sessionId)
        return true
      }
      const loader: HistoryLoader = { older: vi.fn(answer), until: vi.fn(answer) }
      held.set(loader, answered)
      return loader
    }
    const [first, second] = [loaderOf('on-first'), loaderOf('on-second')]
    const disposeFirst = registerHistoryLoader(first)
    const disposeSecond = registerHistoryLoader(second)
    try {
      expect(await loadOlderHistory('on-first')).toBe(true)
      expect(await loadOlderHistory('on-second')).toBe(true)
      expect(await loadAllHistory('on-first')).toBe(true)
      expect(await loadOlderHistory('elsewhere')).toBe(false)
      expect([held.get(first), held.get(second)]).toEqual([['on-first', 'on-first'], ['on-second']])
      disposeSecond()
      expect(await loadOlderHistory('on-second')).toBe(false)
      expect(await loadOlderHistory('on-first')).toBe(true)
      expect(held.get(second)).toEqual(['on-second'])
    } finally {
      disposeFirst()
      disposeSecond()
    }
    expect(await loadOlderHistory('on-first')).toBe(false)
  })

  it('reads the whole detail for what is made from all of it, and nothing when it is already held', async () => {
    const all = rows(12)
    const whole = { ...tail(all, 0, 2), history: undefined }
    const fetch = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify(whole), { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', fetch)
    const held = tail(all, 0, 2)
    expect(await wholeDetail(pageApi, held)).toBe(held)
    expect(fetch).not.toHaveBeenCalled()
    const read = await wholeDetail(pageApi, tail(all, 8, 2))
    expect(read.messages).toHaveLength(12)
    expect(fetch.mock.calls[0][0]).not.toContain('history=')
  })
})

it('keeps the row read in place while older rows go in above it, even mid-scroll', () => {
  let now = 1000
  const geometry = { top: 0, height: 200, extent: 1000 }
  const shown = Array.from({ length: 10 }, (_, index) => ({ id: `m${index + 10}`, top: index * 100, height: 100 }))
  const viewport: ReadingViewport = {
    measure: () => ({ ...geometry }),
    write: (top: number) => {
      geometry.top = Math.max(0, Math.min(top, geometry.extent - geometry.height))
    },
    anchor: () => {
      const seen = shown.find(row => row.top + row.height > geometry.top && row.top < geometry.top + geometry.height)
      return seen ? { messageId: seen.id, offset: seen.top - geometry.top } : null
    },
    positionFor: anchor => {
      const found = shown.find(row => row.id === anchor.messageId)
      return found ? found.top - anchor.offset : null
    },
  }
  const controller = new ReadingPositionController(
    () => {},
    () => now,
  )
  controller.sync(SESSION, true, viewport)
  controller.input(-1, viewport)
  geometry.top = 130 // The reader is near the top, still scrolling.
  controller.scroll(viewport)
  now += 100
  controller.holdAnchor(viewport)
  // A wheel delta that lands before the commit updates the anchor it needs to preserve.
  controller.input(1, viewport)
  geometry.top += 20
  controller.scroll(viewport)
  // Ten older rows go in above.
  for (const row of shown) row.top += 1000
  shown.unshift(...Array.from({ length: 10 }, (_, index) => ({ id: `m${index}`, top: index * 100, height: 100 })))
  geometry.extent = 2000
  controller.sync(SESSION, true, viewport, true)
  controller.layout(viewport)
  expect(geometry.top).toBe(1150)
  expect(viewport.anchor()).toEqual({ messageId: 'm11', offset: -50 })

  // A new downward wheel reaches the compositor before its scroll event reaches React. A layout in between
  // must keep the reader's new place, including when the previous prepend happened less than a second ago.
  controller.input(1, viewport)
  geometry.top += 220
  controller.layout(viewport)
  expect(geometry.top).toBe(1370)
  controller.scroll(viewport)
  expect(viewport.anchor()).toEqual({ messageId: 'm13', offset: -70 })
})
