import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  emptyHistoryFacts,
  type AppSnapshot,
  type CurrentDevice,
  type CustomAgent,
  type HostView,
  type Message,
  type TaskDetail,
} from '@latch-code/protocol'
import { ApiTimeoutError, pageApi as api } from '../src/core/api.ts'
import {
  AHEAD_LIMIT,
  detailOwnsSummary,
  MAX_DETAIL_SLOTS,
  MAX_SINGLE_DETAIL_COST,
  mergeCustomAgentSnapshot,
  mergeTaskSnapshot,
  needsChatPreview,
  parseTaskState,
  ProjectionGuard,
  RECENT_DETAIL_BUDGET,
  RECENT_DETAILS,
  shareSnapshot,
} from '../src/core/projection.ts'
import { sameJson, structuralShare } from '../src/core/structuralShare.ts'

const device: CurrentDevice = {
  id: 'dev_owner',
  name: 'Owner',
  status: 'active',
  listener: 'loopback-tcp',
  scopes: ['view', 'run', 'approve:standard', 'admin'],
  dataScope: 'work',
  fingerprint: 'ABCD EFGH IJKL MNOP QRST',
  createdAt: '',
  lastSeenAt: '',
  credentialExpiresAt: '',
  pairedBy: { method: 'lpc' },
  current: true,
  renewAfter: '',
}
const host: HostView = {
  hostId: 'h',
  devMode: true,
  presence: { status: 'available' },
  tls: null,
}

function detail(id: string, revision: number, instanceId = 'host'): TaskDetail {
  return {
    summary: { harnessId: 'standard', id, title: id, status: 'running', updatedAt: '2026-01-01' },
    messages: [],
    approvals: [],
    liveText: `${revision}`,
    cursor: 1,
    sync: { instanceId, revision },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('authoritative stream projection', () => {
  it('warms three recent sessions in selection order without accepting old HTTP responses or stream frames', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    const a = detail('A', 22)
    const b = detail('B', 25)
    const c = detail('C', 27)
    guard.select('A')
    const oldA = guard.capture()
    expect(guard.accept(oldA, a, 'stream')).toBe(true)
    guard.select('B')
    const oldB = guard.capture()
    expect(guard.accept(oldB, b)).toBe(true)
    guard.select('C')
    expect(guard.accept(guard.capture(), c)).toBe(true)
    expect(guard.select('A', true)).toBe(a)
    expect(guard.accept(oldA, detail('A', 51))).toBe(false)
    expect(guard.accept(guard.capture(), detail('A', 21))).toBe(false)
    expect(guard.accept(guard.capture(), detail('A', 22))).toBe(false)
    const fresh = detail('A', 28)
    expect(guard.accept(guard.capture(), fresh)).toBe(true)
    expect(guard.select('B', true)).toBe(b)
    expect(guard.accept(oldB, detail('B', 52), 'stream')).toBe(false)
    expect(guard.select('C', true)).toBe(c)
    expect(guard.select('A', true)).toBe(fresh)
  })

  it('retains recent details up to the warm cache limit by recent use and removes them on deletion or a change of authority', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    const details = Array.from({ length: RECENT_DETAILS + 1 }, (_, index) => detail(String(index), 2))
    for (const row of details.slice(0, RECENT_DETAILS)) {
      expect(guard.select(row.summary.id, true)).toBeNull()
      expect(guard.accept(guard.capture(), row)).toBe(true)
    }
    expect(guard.select('0', true)).toBe(details[0])
    expect(guard.select(String(RECENT_DETAILS), true)).toBeNull()
    expect(guard.accept(guard.capture(), details[RECENT_DETAILS]!)).toBe(true)
    expect(guard.select('1', true)).toBeNull()
    guard.retain({ tasks: [], revision: 3 }) // A partial listing does not remove anything.
    expect(guard.select('0', true)).toBe(details[0])
    const deleted = guard.capture()
    guard.forget('0')
    expect(guard.accept(deleted, detail('0', 3), 'stream')).toBe(false)
    guard.retain({ tasks: [details[3]!.summary], tasksComplete: true, revision: 3 })
    expect(guard.select('2', true)).toBeNull()
    expect(guard.select('3', true)).toBe(details[3])
    expect(guard.select('0', true)).toBeNull()
    guard.invalidate() // Scope changes and sign-out use the same invalidation.
    expect(guard.select('3', true)).toBeNull()
    expect(guard.accept(guard.capture(), details[3]!)).toBe(true)
    guard.bind('another-host')
    guard.select('0')
    expect(guard.select('3', true)).toBeNull()
  })

  it('keeps a selection through older or partial listings, then rejects late replies when a complete list drops it', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('A')
    const ticket = guard.capture()
    expect(guard.accept(ticket, detail('A', 20), 'stream')).toBe(true)
    expect(guard.retain({ tasks: [], tasksComplete: true })).toBeNull()
    expect(guard.retain({ tasks: [], tasksComplete: true, revision: 19 })).toBeNull()
    expect(guard.current(ticket)).toBe(true)
    expect(guard.retain({ tasks: [], revision: 21 })).toBeNull()
    expect(guard.current(ticket)).toBe(true)
    expect(guard.retain({ tasks: [], tasksComplete: true, revision: 20 })).toBe('A')
    expect(guard.sessionId).toBeNull()
    expect(guard.current(ticket)).toBe(false)
    expect(guard.accept(ticket, detail('A', 21), 'stream')).toBe(false)
    expect(guard.accept(ticket, detail('A', 21))).toBe(false)
    expect(guard.select('A', true)).toBeNull()
  })

  it('accepts very large details, keeps their visibility checks, and fetches them cold when selected again', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    const long = detail('large-text', 8)
    long.messages = [{ id: 'reply', role: 'assistant', text: 'a'.repeat(Math.floor(MAX_SINGLE_DETAIL_COST / 2) + 1024) }]
    const nested = detail('large-tool', 9)
    nested.messages = [
      {
        id: 'tool',
        role: 'tool',
        text: '',
        tool: { actions: Array.from({ length: Math.ceil(MAX_DETAIL_SLOTS / 3) + 10 }, () => ({ kind: 'read', path: 'file.txt' })) },
      },
    ]
    for (const large of [long, nested]) {
      expect(guard.select(large.summary.id, true)).toBeNull()
      expect(guard.accept(guard.capture(), large, 'stream')).toBe(true)
      guard.select('other')
      expect(guard.select(large.summary.id, true) === null).toBe(true)
      const selected = guard.capture()
      expect(guard.accept(selected, large)).toBe(true)
      expect(guard.retain({ tasks: [], tasksComplete: true, revision: large.sync!.revision })).toBe(large.summary.id)
      expect(guard.current(selected)).toBe(false)
      expect(guard.select(large.summary.id, true)).toBeNull()
    }
  })

  it('keeps heavy multi-step details warm within the shared budget and releases the oldest warm entry first', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    const heavy = detail('heavy-305', 1)
    heavy.messages = Array.from({ length: 305 }, (_, i) => ({
      id: `tool:${i}`,
      role: 'tool',
      text: 'ok',
      state: 'completed',
      toolName: 'exec_command',
      tool: { kind: 'execute', input: '{"command":"ls"}', output: 'line\n'.repeat(100) },
    }))
    guard.select('heavy-305')
    expect(guard.accept(guard.capture(), heavy)).toBe(true)
    guard.select('other')
    expect(guard.select('heavy-305', true)).toBe(heavy)

    const budgetGuard = new ProjectionGuard()
    budgetGuard.bind('host')
    const quarterChars = Math.floor(RECENT_DETAIL_BUDGET / 6)
    const batch = ['first', 'second', 'third', 'fourth'].map((id, index) => {
      const value = detail(id, index + 1)
      value.messages = [{ id: 'reply', role: 'assistant', text: id[0]!.repeat(quarterChars) }]
      return value
    })
    for (const item of batch) {
      budgetGuard.select(item.summary.id)
      expect(budgetGuard.accept(budgetGuard.capture(), item)).toBe(true)
    }
    budgetGuard.select('other')
    expect(budgetGuard.select('first', true)).toBeNull()
    expect(budgetGuard.select('fourth', true)).toBe(batch[3])
  })

  it('keeps bounded read-ahead sessions in LRU order, draws them on opening, and never lets them displace opened ones', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('open')
    expect(guard.accept(guard.capture(), detail('open', 1))).toBe(true)
    expect(guard.wantsAhead('open')).toBe(false)
    expect(guard.wantsAhead('next')).toBe(true)
    const next = detail('next', 2)
    expect(guard.keepAhead(guard.aheadTicket(), next)).toBe(true)
    expect(guard.wantsAhead('next')).toBe(false)
    // What is held is as new as a read of the same or an earlier revision, and only of the same Host instance.
    expect(guard.holdsRevision(next)).toBe(true)
    expect(guard.holdsRevision(detail('next', 1))).toBe(true)
    expect(guard.holdsRevision(detail('next', 3))).toBe(false)
    expect(guard.holdsRevision(detail('next', 2, 'other-host'))).toBe(false)
    expect(guard.holdsRevision(detail('unread', 1))).toBe(false)
    // Additional reads ahead stay in the LRU up to AHEAD_LIMIT, evicting the oldest once full.
    const extras = Array.from({ length: AHEAD_LIMIT }, (_, index) => detail(`extra-${index}`, index + 3))
    for (const item of extras) expect(guard.keepAhead(guard.aheadTicket(), item)).toBe(true)
    expect(guard.wantsAhead('next')).toBe(true)
    const other = extras.at(-1)!
    expect(guard.select(other.summary.id, true)).toBe(other)
    // Opened, it is a recent one like any other.
    expect(guard.wantsAhead(other.summary.id)).toBe(false)
    expect(guard.select('open', true)?.summary.id).toBe('open')
    expect(guard.select(other.summary.id, true)).toBe(other)
    // Unopened it is never drawn for a session the listing does not hold (`warm` false), and it is gone after that.
    expect(guard.keepAhead(guard.aheadTicket(), next)).toBe(true)
    expect(guard.select('next', false)).toBeNull()
    expect(guard.wantsAhead('next')).toBe(false)
    guard.select('open', true)
    expect(guard.select('next', true)).toBeNull()
  })

  it('refuses a read ahead begun before a change of authority or Host, one that opened meanwhile, and one that does not fit', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('open')
    const before = guard.aheadTicket()
    guard.invalidate()
    expect(guard.keepAhead(before, detail('next', 2))).toBe(false)
    expect(guard.keepAhead(guard.aheadTicket(), detail('next', 2, 'other-host'))).toBe(false)
    const unsynced = detail('next', 2)
    delete unsynced.sync
    expect(guard.keepAhead(guard.aheadTicket(), unsynced)).toBe(false)
    const ticket = guard.aheadTicket()
    guard.select('next')
    expect(guard.keepAhead(ticket, detail('next', 2))).toBe(false)
    // The opened sessions' budget comes first: a read ahead too large beside them is not kept, and a later one pushes it out.
    const thirdChars = Math.floor(RECENT_DETAIL_BUDGET / 5)
    const large = (id: string) => {
      const value = detail(id, 4)
      value.messages = [{ id: 'reply', role: 'assistant', text: id[0]!.repeat(thirdChars) }]
      return value
    }
    for (const id of ['a', 'b', 'c']) {
      guard.select(id)
      expect(guard.accept(guard.capture(), large(id))).toBe(true)
    }
    guard.select('d')
    expect(guard.keepAhead(guard.aheadTicket(), large('e'))).toBe(false)
    expect(guard.keepAhead(guard.aheadTicket(), detail('f', 5))).toBe(true)
    // A whole listing without it, a deletion, or a change of authority drops it.
    expect(guard.retain({ tasks: [], tasksComplete: true, revision: 6 })).toBeNull()
    expect(guard.wantsAhead('f')).toBe(true)
    expect(guard.keepAhead(guard.aheadTicket(), detail('f', 5))).toBe(true)
    guard.forget('f')
    expect(guard.wantsAhead('f')).toBe(true)
    expect(guard.keepAhead(guard.aheadTicket(), detail('f', 5))).toBe(true)
    guard.invalidate()
    expect(guard.wantsAhead('f')).toBe(true)
  })

  it('opens a held session on a newer read made as its row was pressed, and drops that read with any other selection', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('left')
    expect(guard.accept(guard.capture(), detail('left', 1))).toBe(true)
    guard.rememberEtag('left', 'left-1')
    guard.select('open')
    expect(guard.accept(guard.capture(), detail('open', 2))).toBe(true)
    // A held session is read again, conditionally on what is held; the same or an older revision adds nothing.
    expect(guard.wantsAhead('left')).toBe(true)
    expect(guard.conditionalOf('left')).toEqual({ detail: detail('left', 1), etag: 'left-1' })
    expect(guard.keepAhead(guard.aheadTicket(), detail('left', 1))).toBe(false)
    const newer = detail('left', 5)
    expect(guard.keepAhead(guard.aheadTicket(), newer)).toBe(true)
    guard.rememberEtag('left', 'left-5')
    expect(guard.conditionalOf('left')).toEqual({ detail: newer, etag: 'left-5' })
    // Opened, it is drawn as the newer read has it, and an older reply cannot undo that.
    expect(guard.select('left', true)).toBe(newer)
    expect(guard.conditionalOf('left')).toEqual({ detail: newer, etag: 'left-5' })
    expect(guard.accept(guard.capture(), detail('left', 4))).toBe(false)

    // Not opened: another selection ends it together with its ETag, and the session opens as it was held, under its own.
    guard.select('open', true)
    const later = detail('left', 9)
    expect(guard.keepAhead(guard.aheadTicket(), later)).toBe(true)
    guard.rememberEtag('left', 'left-9')
    guard.select('other')
    expect(guard.conditionalOf('left')).toEqual({ detail: newer, etag: 'left-5' })
    expect(guard.select('left', true)).toBe(newer)

    // An unlisted opening draws nothing and ends it; a whole listing without the session and a new authority drop it.
    guard.select('open', true)
    expect(guard.keepAhead(guard.aheadTicket(), later)).toBe(true)
    expect(guard.select('left', false)).toBeNull()
    guard.select('open', true)
    expect(guard.select('left', true)).toBe(newer)
    guard.select('open', true)
    expect(guard.keepAhead(guard.aheadTicket(), later)).toBe(true)
    guard.rememberEtag('left', 'left-9')
    expect(guard.retain({ tasks: [detail('open', 10).summary], tasksComplete: true, revision: 10 })).toBeNull()
    expect(guard.conditionalOf('left')).toBeUndefined()
    expect(guard.select('left', true)).toBeNull()
    const before = guard.aheadTicket()
    guard.invalidate()
    expect(guard.keepAhead(before, later)).toBe(false)
  })

  describe('an ETag is stored exactly while the body it names is held', () => {
    /** What `readTaskDetail` answers on 304: the held body itself under the Host's newer revision. */
    const unchanged = (guard: ProjectionGuard, id: string, revision: number): TaskDetail => {
      const held = guard.conditionalOf(id)!.detail
      return { ...held, sync: { ...held.sync!, revision } }
    }
    const large = (id: string, revision: number, chars: number): TaskDetail => ({
      ...detail(id, revision),
      messages: [{ id: 'reply', role: 'assistant', text: 'x'.repeat(chars) }],
    })
    const open = (guard: ProjectionGuard, value: TaskDetail) => {
      guard.select(value.summary.id, true)
      guard.rememberEtag(value.summary.id, `${value.summary.id}-${value.sync!.revision}`)
      expect(guard.accept(guard.capture(), value)).toBe(true)
    }
    const holding = () => {
      const guard = new ProjectionGuard()
      guard.bind('host')
      for (const value of [detail('a', 1), detail('b', 2), detail('c', 3)]) open(guard, value)
      return guard
    }

    it('keeps it for unchanged sessions read ahead one after another and not opened', () => {
      const guard = holding()
      expect(guard.keepAhead(guard.aheadTicket(), unchanged(guard, 'a', 10))).toBe(true)
      guard.rememberEtag('a', 'a-1')
      expect(guard.keepAhead(guard.aheadTicket(), unchanged(guard, 'b', 11))).toBe(true)
      guard.rememberEtag('b', 'b-2')
      expect(guard.conditionalOf('a')).toMatchObject({ etag: 'a-1', detail: { sync: { revision: 10 } } })
      guard.select('other')
      expect(guard.conditionalOf('a')?.etag).toBe('a-1')
      expect(guard.conditionalOf('b')).toMatchObject({ etag: 'b-2', detail: { sync: { revision: 11 } } })
      // Opened at the confirmed revision: an older reply is refused, and a streamed state at that revision is not.
      expect(guard.select('a', true)?.sync?.revision).toBe(10)
      expect(guard.accept(guard.capture(), detail('a', 9))).toBe(false)
      expect(guard.accept(guard.capture(), detail('a', 10), 'stream')).toBe(true)
    })

    it('gives the held body its own back when a newer one read ahead is refused or goes', () => {
      const guard = holding()
      const confirmed = unchanged(guard, 'a', 14)
      expect(guard.keepAhead(guard.aheadTicket(), detail('a', 10))).toBe(true)
      // The newer body is what a read would be conditional on, and nothing has named it yet.
      expect(guard.conditionalOf('a')).toBeUndefined()
      guard.rememberEtag('a', 'a-10')
      expect(guard.keepAhead(guard.aheadTicket(), unchanged(guard, 'a', 12))).toBe(true)
      guard.rememberEtag('a', 'a-10')
      expect(guard.conditionalOf('a')).toMatchObject({ etag: 'a-10', detail: { sync: { revision: 12 } } })
      expect(guard.keepAhead(guard.aheadTicket(), large('a', 13, MAX_SINGLE_DETAIL_COST))).toBe(false)
      expect(guard.conditionalOf('a')).toEqual({ detail: detail('a', 1), etag: 'a-1' })
      // Nor does a newer body outlast the Host's word that the held one is the current one.
      expect(guard.keepAhead(guard.aheadTicket(), detail('a', 13))).toBe(true)
      guard.rememberEtag('a', 'a-13')
      expect(guard.keepAhead(guard.aheadTicket(), confirmed)).toBe(true)
      guard.rememberEtag('a', 'a-1')
      expect(guard.conditionalOf('a')).toEqual({ detail: confirmed, etag: 'a-1' })
    })

    it('drops it with a body pushed out of memory or too large to keep', () => {
      const guard = holding()
      for (const id of ['ahead', ...Array.from({ length: AHEAD_LIMIT }, (_, index) => `extra-${index}`)]) {
        expect(guard.keepAhead(guard.aheadTicket(), detail(id, 4))).toBe(true)
        guard.rememberEtag(id, `${id}-4`)
      }
      for (const id of ['x', 'y', 'z']) open(guard, large(id, 20, Math.floor(RECENT_DETAIL_BUDGET / 5)))
      open(guard, large('huge', 30, MAX_SINGLE_DETAIL_COST))
      guard.select('other')
      for (const id of ['a', 'ahead', 'huge']) {
        expect(guard.held(id)).toBeUndefined()
        guard.select(id)
        // A streamed body comes without a tag: the one of the body that went must not name it.
        expect(guard.accept(guard.capture(), detail(id, 40), 'stream')).toBe(true)
        expect(guard.conditionalOf(id)).toBeUndefined()
      }
    })

    it('drops it when the stream replaces the body, so a content that came back is not confirmed over the one shown', () => {
      const guard = new ProjectionGuard()
      guard.bind('host')
      guard.select('a')
      const ticket = guard.capture()
      expect(guard.admitRead(ticket, { detail: detail('a', 1), etag: 'a-1' })).toBeDefined()
      // A refused frame replaces nothing.
      expect(guard.admit(ticket, detail('a', 0), 'stream')).toBeUndefined()
      expect(guard.conditionalOf('a')?.etag).toBe('a-1')
      const streamed = detail('a', 2)
      expect(guard.admit(ticket, streamed, 'stream')).toBe(streamed)
      expect(guard.conditionalOf('a')).toBeUndefined()
      // Nor does it come back with the body kept as recent and opened again.
      guard.select('b')
      expect(guard.conditionalOf('a')).toBeUndefined()
      expect(guard.select('a', true)).toBe(streamed)
      expect(guard.conditionalOf('a')).toBeUndefined()
    })

    it('leaves none of a refused read, and none of a body that came without one', () => {
      const guard = new ProjectionGuard()
      guard.bind('host')
      guard.select('a')
      const ticket = guard.capture()
      const streamed = detail('a', 5)
      expect(guard.admit(ticket, streamed, 'stream')).toBe(streamed)
      for (const revision of [4, 5]) {
        expect(guard.admitRead(ticket, { detail: detail('a', revision), etag: `a-${revision}` })).toBeUndefined()
        expect(guard.conditionalOf('a')).toBeUndefined()
      }
      const read = detail('a', 6)
      expect(guard.admitRead(ticket, { detail: read, etag: 'a-6' })).toBe(read)
      expect(guard.admitRead(ticket, { detail: detail('a', 5), etag: 'a-5' })).toBeUndefined()
      expect(guard.conditionalOf('a')).toEqual({ detail: read, etag: 'a-6' })
      // The body a write answered with has no tag.
      expect(guard.admitRead(ticket, { detail: detail('a', 7) })).toBeDefined()
      expect(guard.conditionalOf('a')).toBeUndefined()
    })

    it('keeps it through a 304, which stands the same body at the newer revision', () => {
      const guard = new ProjectionGuard()
      guard.bind('host')
      guard.select('a')
      const ticket = guard.capture()
      const read = detail('a', 1)
      expect(guard.admitRead(ticket, { detail: read, etag: 'a-1' })).toBe(read)
      const confirmed = unchanged(guard, 'a', 3)
      expect(guard.admitRead(ticket, { detail: confirmed, etag: 'a-1' })).toBe(confirmed)
      expect(guard.conditionalOf('a')).toEqual({ detail: confirmed, etag: 'a-1' })
      expect(guard.conditionalOf('a')!.detail.messages).toBe(read.messages)
    })

    it('keeps the one of a newer read opened over a body the stream left', () => {
      const guard = new ProjectionGuard()
      guard.bind('host')
      guard.select('a')
      expect(guard.accept(guard.capture(), detail('a', 1), 'stream')).toBe(true)
      guard.select('b')
      const newer = detail('a', 5)
      expect(guard.keepAhead(guard.aheadTicket(), newer)).toBe(true)
      guard.rememberEtag('a', 'a-5')
      expect(guard.select('a', true)).toBe(newer)
      expect(guard.conditionalOf('a')).toEqual({ detail: newer, etag: 'a-5' })
    })
  })

  it('joins a newer read of a held session after its older rows only when the Host says they stand', () => {
    const rows = (from: number, to: number): Message[] =>
      Array.from({ length: to - from }, (_, index) => ({
        id: `m${from + index}`,
        role: 'assistant' as const,
        text: `row ${from + index}`,
        createdAt: '2026-01-01',
      }))
    // The session's last rows from `start`, as a read of its tail answers them.
    const tail = (revision: number, start: number, total: number, earlierSince?: number): TaskDetail => ({
      ...detail('left', revision),
      messages: rows(start, total),
      history: {
        total,
        start,
        hasOlder: start > 0,
        ...(start > 0 ? { cursor: `c${start}`, previousId: `m${start - 1}` } : {}),
        earlier: emptyHistoryFacts(),
        ...(earlierSince === undefined ? {} : { earlierSince }),
      },
    })
    const held = () => {
      const guard = new ProjectionGuard()
      guard.bind('host')
      guard.select('left')
      expect(guard.accept(guard.capture(), tail(10, 0, 4))).toBe(true)
      guard.select('open')
      expect(guard.accept(guard.capture(), detail('open', 11))).toBe(true)
      return guard
    }
    const ids = (shown: TaskDetail | null) => shown?.messages.map(message => message.id)

    // The newer page starts where the held rows go on, and none before it changed since they were read: one history.
    let guard = held()
    expect(guard.keepAhead(guard.aheadTicket(), tail(12, 2, 6, 9))).toBe(true)
    let shown = guard.select('left', true)
    expect(ids(shown)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
    expect(shown?.messages.map(message => message.text)).toEqual(rows(0, 6).map(message => message.text))
    expect(shown?.history).toMatchObject({ total: 6, start: 0, hasOlder: false })
    expect(shown?.sync?.revision).toBe(12)

    // It starts beyond where they end: nothing held joins on, and the session is drawn as that read alone.
    guard = held()
    expect(guard.keepAhead(guard.aheadTicket(), tail(12, 6, 9, 9))).toBe(true)
    shown = guard.select('left', true)
    expect(ids(shown)).toEqual(['m6', 'm7', 'm8'])
    expect(shown?.history).toMatchObject({ total: 9, start: 6, hasOlder: true })

    // A row before the page changed after the held ones were read, or the Host does not tell: they are not kept.
    for (const earlierSince of [11, undefined]) {
      guard = held()
      expect(guard.keepAhead(guard.aheadTicket(), tail(12, 2, 6, earlierSince))).toBe(true)
      shown = guard.select('left', true)
      expect(ids(shown)).toEqual(['m2', 'm3', 'm4', 'm5'])
      expect(shown?.history).toMatchObject({ total: 6, start: 2, hasOlder: true })
    }
  })

  it('rejects older revisions, old Host instances and old selection generations, including A → B → A', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('A')
    const original = guard.capture()
    expect(guard.accept(original, detail('A', 20))).toBe(true)
    expect(guard.accept(original, detail('A', 19))).toBe(false)
    expect(guard.accept(original, detail('B', 30))).toBe(false)
    guard.select('B')
    guard.select('A')
    expect(guard.accept(original, detail('A', 40))).toBe(false)
    const current = guard.capture()
    expect(guard.accept(current, detail('A', 40))).toBe(true)
    guard.bind('restarted')
    expect(guard.accept(current, detail('A', 50))).toBe(false)
    expect(guard.accept(guard.capture(), detail('A', 50))).toBe(false)
    expect(guard.accept(guard.capture(), detail('A', 1, 'restarted'))).toBe(true)
  })

  it('preserves the newer selected summary and approvals when an older full snapshot arrives', () => {
    const newest = detail('A', 20)
    newest.summary.status = 'waiting-approval'
    newest.approvals = [{ id: 'approval', sessionId: 'A', toolName: 'write', reason: 'write', requestedAt: 'today' }]
    const snapshot: AppSnapshot = {
      instanceId: 'host',
      revision: 10,
      device,
      host,
      tasks: [detail('A', 10).summary, detail('B', 10).summary],
      approvals: [],
      demo: false,
      hostName: 'node',
    }
    const merged = mergeTaskSnapshot(snapshot, newest)
    expect(merged.tasks.find(task => task.id === 'A')?.status).toBe('waiting-approval')
    expect(merged.tasks.find(task => task.id === 'B')).toEqual(snapshot.tasks[1])
    expect(merged.approvals).toEqual(newest.approvals)
    expect(mergeTaskSnapshot({ ...snapshot, revision: 30 }, newest).approvals).toEqual([])
  })

  it('requests the redacted list preview once when a selected personal chat settles, never on deltas or a late state', () => {
    const active = detail('chat', 10)
    active.summary.agent = { customAgentId: 'person' }
    active.summary.runId = 'first'
    const listing: AppSnapshot = {
      instanceId: 'host',
      revision: 10,
      device: { ...device, dataScope: 'all' },
      host,
      hostName: 'node',
      demo: false,
      approvals: [],
      tasks: [active.summary],
      agentChats: { person: { state: 'ready', sessionId: 'chat' } },
    }
    const settled = detail('chat', 11)
    settled.summary = { ...active.summary, status: 'idle', runOutcome: 'completed' }
    expect(needsChatPreview(listing, active)).toBe(false)
    expect(needsChatPreview(listing, { ...active, summary: { ...active.summary, status: 'waiting-approval' } })).toBe(false)
    expect(needsChatPreview(listing, settled)).toBe(true)
    const updated = mergeTaskSnapshot(listing, settled)
    expect(needsChatPreview(updated, settled)).toBe(false)
    expect(needsChatPreview(updated, { ...settled, summary: { ...settled.summary, runId: 'next' } })).toBe(true)
    expect(needsChatPreview(listing, { ...settled, summary: { ...settled.summary, updatedAt: '2025-12-31' } })).toBe(false)
    expect(needsChatPreview({ ...listing, revision: 12 }, settled)).toBe(false)
    expect(needsChatPreview({ ...listing, device }, settled)).toBe(false)
    expect(needsChatPreview({ ...listing, agentChats: {} }, settled)).toBe(false)
    expect(needsChatPreview({ ...listing, agentChats: { person: { state: 'ready', sessionId: 'elsewhere' } } }, settled)).toBe(false)
    expect(needsChatPreview(listing, { ...settled, summary: { ...settled.summary, agent: undefined } })).toBe(false)
    const general = { ...settled, summary: { ...settled.summary, agent: undefined, generalChat: true as const } }
    expect(needsChatPreview({ ...listing, agentChats: { general: { state: 'ready', sessionId: 'chat' } } }, general)).toBe(true)
  })

  it('keeps the listed summary, approvals and lists that a detail does not change', () => {
    const approval = { id: 'approval', sessionId: 'A', toolName: 'write', reason: 'write', requestedAt: 'today' }
    const other = { id: 'other', sessionId: 'B', toolName: 'write', reason: 'write', requestedAt: 'today' }
    const snapshot: AppSnapshot = {
      instanceId: 'host',
      revision: 10,
      device,
      host,
      tasks: [{ ...detail('A', 10).summary, updatedAt: '2026-01-02' }, detail('B', 10).summary],
      approvals: [approval, other],
      demo: false,
      hostName: 'node',
    }
    const same = { ...detail('A', 10), approvals: [{ ...approval }] }
    same.summary = { ...same.summary, updatedAt: '2026-01-02' }
    const merged = mergeTaskSnapshot(snapshot, same)
    expect(merged).not.toBe(snapshot)
    expect(merged.tasks).toBe(snapshot.tasks)
    // The order of equal entities follows the merge, as before; only the objects are kept.
    expect(merged.approvals).toEqual([other, approval])
    expect(merged.approvals[0]).toBe(other)
    expect(merged.approvals[1]).toBe(approval)
    const moved = detail('A', 11)
    moved.summary = { ...moved.summary, status: 'idle', updatedAt: '2026-01-02' }
    const next = mergeTaskSnapshot(snapshot, moved)
    expect(next.tasks).not.toBe(snapshot.tasks)
    expect(next.tasks.find(task => task.id === 'A')?.status).toBe('idle')
    expect(next.tasks.find(task => task.id === 'B')).toBe(snapshot.tasks[1])
    expect(next.approvals).toEqual([other])
    expect(next.approvals[0]).toBe(other)
  })

  it('keeps the listed row and approvals over a detail published later whose summary is older', () => {
    const approval = { id: 'approval', sessionId: 'A', toolName: 'write', reason: 'write', requestedAt: 'today' }
    const listed = { ...detail('A', 10).summary, status: 'waiting-approval' as const, updatedAt: '2026-01-02' }
    const snapshot: AppSnapshot = {
      instanceId: 'host',
      revision: 10,
      device,
      host,
      tasks: [listed, detail('B', 10).summary],
      approvals: [approval],
      demo: false,
      hostName: 'node',
    }
    const at = (updatedAt: string): TaskDetail => {
      const read = detail('A', 11)
      return { ...read, summary: { ...read.summary, status: 'idle', updatedAt } }
    }
    const late = mergeTaskSnapshot(snapshot, at('2026-01-01'))
    expect(late.tasks).toEqual(snapshot.tasks)
    expect(late.approvals).toEqual([approval])
    for (const updatedAt of ['2026-01-02', '2026-01-03']) {
      const next = mergeTaskSnapshot(snapshot, at(updatedAt))
      expect(next.tasks.find(task => task.id === 'A')).toMatchObject({ status: 'idle', updatedAt })
      expect(next.approvals).toEqual([])
    }
  })

  it('places a merged summary where a full newest-first sort would, ties after the tasks already there', () => {
    const at = (id: string, updatedAt: string) => ({ ...detail(id, 10).summary, updatedAt })
    const snapshot: AppSnapshot = {
      instanceId: 'host',
      revision: 10,
      device,
      host,
      tasks: [at('A', '2026-01-04'), at('B', '2026-01-03'), at('C', '2026-01-02'), at('D', '2026-01-01')],
      approvals: [],
      demo: false,
      hostName: 'node',
    }
    const ids = (next: AppSnapshot) => next.tasks.map(task => task.id).join('')
    const withSummary = (id: string, updatedAt: string) => ({ ...detail(id, 11), summary: at(id, updatedAt) })
    expect(ids(mergeTaskSnapshot(snapshot, withSummary('C', '2026-01-05')))).toBe('CABD')
    expect(ids(mergeTaskSnapshot(snapshot, withSummary('D', '2026-01-03')))).toBe('ABDC')
    expect(ids(mergeTaskSnapshot(snapshot, withSummary('E', '2026-01-02')))).toBe('ABCED')
    // A delta that leaves the summary as listed leaves the list itself.
    expect(mergeTaskSnapshot(snapshot, withSummary('B', '2026-01-03')).tasks).toBe(snapshot.tasks)
    // A listing out of order is sorted as a whole.
    expect(ids(mergeTaskSnapshot({ ...snapshot, tasks: snapshot.tasks.toReversed() }, withSummary('B', '2026-01-03')))).toBe('ABCD')
  })

  it('keeps what an equal listing repeats, and still publishes a new listing', () => {
    const previous: AppSnapshot = {
      instanceId: 'host',
      revision: 10,
      device,
      host,
      tasks: [detail('A', 10).summary, detail('B', 10).summary],
      approvals: [],
      demo: false,
      hostName: 'node',
    }
    const copy = structuredClone(previous)
    const shared = shareSnapshot(previous, copy)
    expect(shared).not.toBe(previous)
    expect(shared).toEqual(copy)
    expect(shared.tasks).toBe(previous.tasks)
    expect(shared.device).toBe(previous.device)
    // B moved to the top with a new time: A stays the same object, B and the list are new.
    const moved = structuredClone(previous)
    moved.tasks = [{ ...moved.tasks[1], updatedAt: '2026-02-01' }, moved.tasks[0]]
    moved.revision = 11
    const next = shareSnapshot(previous, moved)
    expect(next).toEqual(moved)
    expect(next.tasks).not.toBe(previous.tasks)
    expect(next.tasks[1]).toBe(previous.tasks[0])
    expect(next.tasks[0]).not.toBe(previous.tasks[1])
    expect(next.host).toBe(previous.host)
    expect(shareSnapshot(null, moved)).toBe(moved)
  })

  it('shares only parts that are equal, by id where every item has one', () => {
    const before = {
      list: [
        { id: 'a', n: 1 },
        { id: 'b', n: 2 },
      ],
      plain: [1, 2],
      optional: undefined as number | undefined,
    }
    expect(structuralShare(before, structuredClone(before))).toBe(before)
    const changed = structuralShare(before, {
      list: [
        { id: 'b', n: 3 },
        { id: 'a', n: 1 },
      ],
      plain: [1, 2],
      optional: 1,
    })
    expect(changed).toEqual({
      list: [
        { id: 'b', n: 3 },
        { id: 'a', n: 1 },
      ],
      plain: [1, 2],
      optional: 1,
    })
    expect(changed.list[1]).toBe(before.list[0])
    expect(changed.plain).toBe(before.plain)
    // A key that appears or goes away is a change.
    expect(structuralShare<Record<string, unknown>>({ a: 1 }, { a: 1, b: undefined })).toEqual({ a: 1, b: undefined })
    expect(structuralShare<Record<string, unknown>>({ a: 1, b: undefined }, { a: 1 })).toEqual({ a: 1 })
    // Duplicate or missing ids fall back to positions.
    const dup = [
      { id: 'a', n: 1 },
      { id: 'a', n: 2 },
    ]
    expect(
      structuralShare(dup, [
        { id: 'a', n: 1 },
        { id: 'a', n: 3 },
      ])[0],
    ).toBe(dup[0])
  })

  it('tells equal JSON-like values part for part, whatever the key order', () => {
    const list = { scope: 'turn', files: [{ path: 'a.ts', add: 1 }], totals: { files: 1 } }
    expect(sameJson(list, structuredClone(list))).toBe(true)
    expect(sameJson({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(true)
    expect(sameJson(list, { ...list, files: [{ path: 'a.ts', add: 2 }] })).toBe(false)
    expect(sameJson(list, { ...list, running: true })).toBe(false)
    expect(sameJson([1, 2], [1, 2, 3])).toBe(false)
    expect(sameJson([], {})).toBe(false)
    expect(sameJson(null, {})).toBe(false)
  })

  it('never revives stale approval summaries when delayed SSE trails a newer HTTP snapshot', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('A')
    const ticket = guard.capture()
    expect(guard.accept(ticket, detail('A', 19))).toBe(true)
    const delayed = detail('A', 20)
    delayed.summary.status = 'waiting-approval'
    delayed.approvals = [{ id: 'old', sessionId: 'A', toolName: 'write', reason: 'write', requestedAt: 'today' }]
    const summary = { ...detail('A', 30).summary, status: 'idle' as const }
    const snapshot: AppSnapshot = {
      instanceId: 'host',
      revision: 30,
      device,
      host,
      tasks: [summary],
      approvals: [],
      demo: false,
      hostName: 'node',
    }
    // The detail is newer than the previous detail, but older than the summary.
    expect(guard.accept(ticket, delayed, 'stream')).toBe(true)
    expect(detailOwnsSummary(snapshot, delayed)).toBe(false)
    expect(mergeTaskSnapshot(snapshot, delayed)).toEqual(snapshot)
  })

  it('lets a streamed detail win equal-revision ties without a late HTTP snapshot or detail undoing it', () => {
    const guard = new ProjectionGuard()
    guard.bind('host')
    guard.select('A')
    const ticket = guard.capture()
    const earlier = detail('A', 20)
    expect(guard.accept(ticket, earlier, 'http')).toBe(true)
    const streamed = { ...earlier, liveText: 'new streamed text' }
    streamed.approvals = [{ id: 'approval', sessionId: 'A', toolName: 'write', reason: 'write', requestedAt: 'today' }]
    expect(guard.accept(ticket, streamed, 'stream')).toBe(true)
    expect(guard.accept(ticket, earlier, 'http')).toBe(false)
    expect(guard.accept(ticket, earlier, 'stream')).toBe(false)
    const snapshot: AppSnapshot = {
      instanceId: 'host',
      revision: 20,
      device,
      host,
      tasks: [earlier.summary],
      approvals: [],
      demo: false,
      hostName: 'node',
    }
    expect(mergeTaskSnapshot(snapshot, streamed).approvals).toEqual(streamed.approvals)
    expect(mergeTaskSnapshot({ ...snapshot, revision: 21 }, streamed).approvals).toEqual([])
    guard.invalidate()
    expect(guard.accept(guard.capture(), earlier, 'http')).toBe(true)
    expect(guard.accept(ticket, streamed, 'stream')).toBe(false)
  })

  it('uses envelope revisions and rejects malformed or misrouted task-state payloads', () => {
    const event = { type: 'task-state', instanceId: 'host', revision: 12, sessionId: 'A', detail: detail('A', 2) }
    expect(parseTaskState(JSON.stringify(event))?.detail.sync?.revision).toBe(12)
    expect(parseTaskState(JSON.stringify({ ...event, sessionId: 'B' }))).toBeUndefined()
    expect(parseTaskState(JSON.stringify({ ...event, revision: -1 }))).toBeUndefined()
    expect(parseTaskState('broken')).toBeUndefined()
  })

  it('bounds API response-body waits and keeps a timed-out mutation outcome explicitly uncertain', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal!
        return {
          ok: true,
          status: 200,
          json: () => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })),
        }
      }),
    )
    const pending = api('tasks/A/cancel', { method: 'POST', timeoutMs: 200 })
    const rejected = expect(pending).rejects.toBeInstanceOf(ApiTimeoutError)
    await vi.advanceTimersByTimeAsync(200)
    await rejected
    expect(signal?.aborted).toBe(true)
    expect(new ApiTimeoutError().message).toContain('Latch 可能仍在处理')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('folds a newly created Agent and its empty personal chat into the snapshot without overriding withheld or already-listed entries', () => {
    const created: CustomAgent = {
      id: 'agt_new',
      name: '新助手',
      description: '帮我整理文档',
      instructions: '保持简洁',
      harnessId: 'standard',
      mode: 'agent',
      skills: ['skill-a'],
      ownSkills: [{ id: 'own-1', name: 'Own', description: 'own', content: 'body' }],
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const base: AppSnapshot = {
      instanceId: 'host',
      revision: 5,
      device,
      host,
      tasks: [],
      approvals: [],
      demo: false,
      hostName: 'node',
      customAgents: [],
      agentChats: {},
      catalog: {
        harnesses: [],
        providers: [],
        workspaces: [],
        defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
        features: { singleAgentChat: true },
      },
    }
    const merged = mergeCustomAgentSnapshot(base, created)
    expect(merged.customAgents).toEqual([
      {
        id: 'agt_new',
        name: '新助手',
        description: '帮我整理文档',
        harnessId: 'standard',
        mode: 'agent',
        avatar: created.avatar,
        revision: 1,
        skillCount: 2,
        memoryCount: 0,
        sessionCount: 0,
        available: true,
        canAutomate: true,
      },
    ])
    expect(merged.agentChats?.agt_new).toEqual({ state: 'empty' })
    // Idempotent once listed and chat slot exists.
    expect(mergeCustomAgentSnapshot(merged, created)).toBe(merged)
    // Leaves withheld agent lists untouched while Host is confirming writes.
    const withheld: AppSnapshot = { ...base, customAgents: undefined }
    expect(mergeCustomAgentSnapshot(withheld, created)).toBe(withheld)
    // Remote work-computer Agents are marked unavailable locally.
    const remote = mergeCustomAgentSnapshot(base, {
      ...created,
      id: 'agt_remote',
      workComputer: { hostId: 'host-b', agentId: 'agt_b' },
    })
    expect(remote.customAgents?.[0]).toMatchObject({ id: 'agt_remote', available: false, canAutomate: false })
  })
})
