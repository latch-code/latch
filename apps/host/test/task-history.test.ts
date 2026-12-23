import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessPlugin } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import {
  HISTORY_PAGE_TURNS,
  HISTORY_TAIL_BYTES,
  HISTORY_TAIL_TURNS,
  opensTurn,
  taskMessages,
  type Message,
  type TaskDetail,
  type TaskHistoryPage,
  type TaskStateEvent,
} from '@latch-code/protocol'
import { startTestHost } from './helpers/host.ts'
import { forgetObservedHistory, historyCursor, historyFacts, historyPage, historyTail, observeHistory } from '../src/task-history.ts'
import { allTaskContent, workTaskContent } from '../src/task-content.ts'

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}
const edit = (id: string, content: string): Message =>
  freeze({
    id,
    role: 'tool',
    toolName: 'write_file',
    text: 'saved',
    tool: { kind: 'edit', title: 'Edit', input: JSON.stringify({ path: 'a.txt', content }), output: 'saved', outputWithoutFiles: '' },
  })
/** One turn: the person's message, the agent's answer, a file edit and a closing answer. */
const turn = (index: number, size = 40): Message[] => [
  freeze({
    id: `u${index}`,
    role: 'user',
    text: `问题 ${index}`,
    turn: { activeMs: 1000, endedAt: '2026-12-01T00:00:00.000Z' },
  }) as Message,
  freeze({ id: `a${index}`, role: 'assistant', text: `回答 ${index} ${'x'.repeat(size)}` }) as Message,
  edit(`t${index}`, `private-file-bytes-${index}`),
  freeze({ id: `b${index}`, role: 'assistant', text: `完成 ${index}` }) as Message,
]
const lead = freeze({ id: 'lead', role: 'assistant', text: '开场' }) as Message
/** 1 + 4 × turns messages; 500 turns make the 2,001-message session. */
const session = (turns: number, size?: number): Message[] => [lead, ...Array.from({ length: turns }, (_, i) => turn(i, size)).flat()]
const detailOf = (messages: Message[]): TaskDetail => ({
  summary: { id: 'long', harnessId: 'standard', title: 'Long', status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z' },
  messages,
  approvals: [],
  liveText: '',
  cursor: 7,
})
const sync = { instanceId: 'instance', revision: 3 }
const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown
const startsTurn = (messages: readonly Message[], index: number) => index === 0 || opensTurn(messages[index]!)

/** Every page, newest first, read by following cursors from the newest page. */
function chain(detail: TaskDetail, project: (detail: TaskDetail) => TaskDetail = allTaskContent) {
  const tail = historyTail(detail, project)
  const pages: Array<{ messages: Message[]; start: number }> = [{ messages: tail.messages, start: tail.history!.start }]
  let history = tail.history!
  while (history.hasOlder) {
    const page = historyPage(detail, project, history.cursor!, sync)
    expect(page.messages.at(-1)!.id).toBe(history.previousId)
    pages.push({ messages: page.messages, start: page.history.start })
    history = page.history
  }
  return { tail, pages }
}

describe('paged history', () => {
  it('tells the newest revision at which a row before the page changed, so a reader can tell whether its rows still hold', () => {
    const messages = session(40)
    const id = `rewrites-${randomUUID()}`
    const read = (rows: Message[], revision: number) =>
      historyTail({ ...detailOf(rows), summary: { ...detailOf(rows).summary, id } }, detail => detail, { revision })
    // First seen at revision 10: nothing is known of before it.
    expect(read(messages, 10).history?.earlierSince).toBe(10)
    // Rows only appended: unchanged.
    const grown = [...messages, ...turn(40)]
    expect(read(grown, 14).history?.earlierSince).toBe(10)
    // A row inside the newest page changes: the rows before it are still as they were.
    const live = grown.map((row, index) => (index === grown.length - 2 ? freeze({ ...row, text: 'edited' }) : row))
    expect(read(live, 15).history?.earlierSince).toBe(10)
    // A row before the newest page changes in place (same ID): every reader that held it from before 18 reads again.
    const changed = live.map((row, index) => (index === 5 ? freeze({ ...row, text: 'edited' }) : row))
    const told = read(changed, 18)
    expect(told.history?.earlierSince).toBe(18)
    // The older page holds the changed row itself: before it, only what was known when the session was first seen.
    const older = historyPage(
      { ...detailOf(changed), summary: { ...detailOf(changed).summary, id } },
      detail => detail,
      told.history!.cursor!,
      sync,
      {
        revision: 19,
      },
    )
    expect(older.history).toMatchObject({ start: 0, earlierSince: 10 })
    observeHistory(id, changed, 19)
    expect(read(changed, 20).history?.earlierSince).toBe(18)
    // A row that is not frozen may have changed under the same object: it counts as changed.
    const open = changed.slice()
    open[3] = { ...open[3]! }
    read(open, 21)
    expect(read(open, 22).history?.earlierSince).toBe(22)
  })

  it('counts a session anew for a Host started again in the same process, whose revisions restart', () => {
    const detail = detailOf(session(40))
    detail.summary.id = `restarted-history-${randomUUID()}`
    const read = (revision: number) => historyTail(detail, allTaskContent, { revision }).history!.earlierSince
    expect(read(139)).toBe(139)
    forgetObservedHistory()
    expect(read(0)).toBe(0)
  })

  it('lets go of the oldest sessions once the rows a driver copied for it hold too much text, and of a deleted one', () => {
    const run = randomUUID()
    const rows = session(40)
    const seen = (name: string, revision: number, messages: Message[] = rows) => observeHistory(`${name}-${run}`, messages, revision).floor
    const heavy = [freeze<Message>({ id: 'heavy', role: 'user', text: 'x'.repeat(20 * 1024 * 1024) })]
    seen('deleted', 1)
    seen('first', 1)
    expect(seen('first', 2)).toBe(1)
    seen('heavy-a', 1, heavy)
    expect(seen('first', 3)).toBe(1)
    seen('heavy-b', 1, heavy)
    // The first of the two heavy ones went, and what was looked at after it stayed.
    expect(seen('first', 4)).toBe(1)
    expect(seen('heavy-b', 5, heavy)).toBe(1)
    expect(seen('heavy-a', 6, heavy)).toBe(6)
    seen('deleted', 7)
    forgetObservedHistory(`deleted-${run}`)
    expect(seen('deleted', 8)).toBe(8)
  })

  it('preserves the previous row order when a driver replaces a frozen row in its own array', () => {
    const messages = session(40)
    const detail = detailOf(messages)
    detail.summary.id = `mutable-history-${randomUUID()}`
    const read = (revision: number) => historyTail(detail, allTaskContent, { revision }).history!
    const before = read(10)
    const row = messages[1]!
    messages[1] = freeze({ ...row, turn: { ...row.turn!, activeMs: 1150 } })
    expect(read(11)).toMatchObject({ earlierSince: 11, earlier: { activeMs: before.earlier.activeMs + 150 } })
  })

  it('recounts an earlier turn when a shallow-frozen row still holds mutable facts', () => {
    const messages = session(40)
    const turn = { ...messages[1]!.turn! }
    messages[1] = Object.freeze({ ...messages[1]!, turn })
    Object.freeze(messages)
    const detail = detailOf(messages)
    detail.summary.id = `shallow-history-${randomUUID()}`
    const read = (revision: number) => historyTail(detail, allTaskContent, { revision }).history!
    const first = read(10)
    expect(read(11).earlier.activeMs).toBe(first.earlier.activeMs)
    turn.activeMs = 1150
    expect(read(12)).toMatchObject({ earlierSince: 12, earlier: { activeMs: first.earlier.activeMs + 150 } })
  })

  it('opens on the newest ten whole turns with what the earlier ones add', () => {
    const messages = session(30)
    const tail = historyTail(detailOf(messages), allTaskContent)
    const start = 1 + 20 * 4
    expect(tail.messages.map(message => message.id)).toEqual(messages.slice(start).map(message => message.id))
    expect(tail.history).toEqual({
      total: messages.length,
      start,
      hasOlder: true,
      cursor: historyCursor(messages, start),
      previousId: 'b19',
      earlier: { turns: 20, steps: 20, subagents: 0, timedTurns: 20, activeMs: 20_000 },
    })
    expect(tail.messages.filter(opensTurn)).toHaveLength(HISTORY_TAIL_TURNS)
    // Everything but the messages is the complete detail's.
    expect(tail.cursor).toBe(7)
  })

  it('counts the subagents started before the page, so a reader that lists them knows whether to read on', () => {
    const helper = (id: string): Message =>
      freeze({ id, role: 'tool', text: '', subagent: { title: 'Helper', steps: [edit(`${id}-step`, 'x')] } })
    const messages = session(30).toSpliced(5, 0, helper('early')).toSpliced(100, 0, helper('late'))
    const { history } = historyTail(detailOf(messages), allTaskContent)
    // The second one is on the page itself. A subagent's own steps are not the agent's.
    expect(history!.start).toBeLessThan(100)
    expect(history!.earlier).toMatchObject({ subagents: 1, steps: 20 })
  })

  it('keeps a short session whole, leading rows included, and says nothing is older', () => {
    const messages = session(5)
    const tail = historyTail(detailOf(messages), allTaskContent)
    expect(tail.messages).toHaveLength(messages.length)
    expect(tail.history).toEqual({
      total: messages.length,
      start: 0,
      hasOlder: false,
      earlier: { turns: 0, steps: 0, subagents: 0, timedTurns: 0, activeMs: 0 },
    })
    expect(historyTail(detailOf([]), allTaskContent).history).toMatchObject({ total: 0, start: 0, hasOlder: false })
  })

  it('brings the rows before the first turn with the oldest page instead of leaving them a page alone', () => {
    const messages = session(HISTORY_TAIL_TURNS)
    expect(historyTail(detailOf(messages), allTaskContent).history).toMatchObject({ start: 0, hasOlder: false })
  })

  it('a steered message stays in its turn', () => {
    const messages = session(12)
    const steered = freeze({ id: 'steer', role: 'user', text: '补充', steered: true }) as Message
    const withSteer = [...messages.slice(0, 1 + 3 * 4 + 2), steered, ...messages.slice(1 + 3 * 4 + 2)]
    const tail = historyTail(detailOf(withSteer), allTaskContent)
    expect(tail.messages[0]!.id).toBe('u2')
    expect(tail.messages.some(message => message.id === 'steer')).toBe(true)
  })

  it('holds the page to its size by whole turns and never cuts the newest turn, however large', () => {
    const big = session(6, 400_000)
    const tail = historyTail(detailOf(big), allTaskContent)
    expect(tail.messages[0]!.role).toBe('user')
    expect(Buffer.byteLength(JSON.stringify(tail.messages))).toBeLessThanOrEqual(HISTORY_TAIL_BYTES)
    expect(tail.messages.filter(opensTurn).length).toBe(2)
    const huge = [...session(3), ...turn(3, 1_500_000).map(message => freeze({ ...message, id: `h${message.id}` }))]
    const alone = historyTail(detailOf(huge), allTaskContent)
    expect(alone.messages.map(message => message.id)).toEqual(['hu3', 'ha3', 'ht3', 'hb3'])
    expect(alone.messages[1]!.text.length).toBeGreaterThan(1_500_000)
  })

  it('reads back to the first message by cursor with no gap or repeat, every page whole turns', () => {
    const messages = session(500)
    expect(messages).toHaveLength(2001)
    const { pages } = chain(detailOf(messages))
    const joined = pages.toReversed().flatMap(page => page.messages)
    expect(joined.map(message => message.id)).toEqual(messages.map(message => message.id))
    expect(new Set(joined.map(message => message.id)).size).toBe(messages.length)
    for (const page of pages) {
      expect(startsTurn(messages, page.start)).toBe(true)
      expect(page.messages.filter(opensTurn).length).toBeLessThanOrEqual(HISTORY_PAGE_TURNS)
    }
    expect(pages.at(-1)!.start).toBe(0)
    expect(pages.length).toBe(1 + Math.ceil((500 - HISTORY_TAIL_TURNS) / HISTORY_PAGE_TURNS))
  })

  it('tells each page the same earlier facts as counting from the first row, while rows are appended and changed', () => {
    const id = `facts-${randomUUID()}`
    let messages = session(300)
    const detail = () => ({ ...detailOf(messages), summary: { ...detailOf(messages).summary, id } })
    let revision = 1
    const walk = () => {
      const tail = historyTail(detail(), allTaskContent, { revision })
      expect(tail.history!.earlier).toEqual(historyFacts(messages, tail.history!.start))
      let history = tail.history!
      while (history.hasOlder) {
        const page = historyPage(detail(), allTaskContent, history.cursor!, sync, { revision })
        expect(page.history.earlier).toEqual(historyFacts(messages, page.history.start))
        history = page.history
      }
    }
    walk()
    walk()
    // Appended turns keep what was counted over the rows before them.
    messages = [...messages, ...turn(300), ...turn(301)]
    revision++
    walk()
    // A row changed in place, early in the session, is counted again from there on.
    const changed = freeze({ ...messages[9]!, turn: { activeMs: 99_000, endedAt: '2026-12-01T00:00:00.000Z' } }) as Message
    messages = messages.map((message, index) => (index === 9 ? changed : message))
    revision++
    walk()
    // A row that is not frozen may change inside the same array: it is never taken as counted.
    messages = [...messages]
    messages[600] = { ...messages[600]!, outputs: [{ root: '/w', path: 'a.txt', change: 'modified' }] } as Message
    revision++
    walk()
    ;(messages[600] as { outputs?: unknown }).outputs = undefined
    walk()
  })

  it('refuses a malformed cursor and one the history no longer matches', () => {
    const messages = session(30)
    const detail = detailOf(messages)
    const cursor = historyTail(detail, allTaskContent).history!.cursor!
    for (const bad of [null, '', 'abc', '01.AAAAAAAAAAAAAAAA', `${cursor}x`, '5.short'])
      expect(() => historyPage(detail, allTaskContent, bad, sync)).toThrow(expect.objectContaining({ status: 400 }))
    const changed = detailOf(messages.map((message, index) => (index === 81 ? freeze({ ...message, id: 'other' }) : message)))
    expect(() => historyPage(changed, allTaskContent, cursor, sync)).toThrow(
      expect.objectContaining({ status: 409, code: 'history-cursor-stale' }),
    )
    for (const gone of ['0.AAAAAAAAAAAAAAAA', `${messages.length + 5}.AAAAAAAAAAAAAAAA`])
      expect(() => historyPage(detail, allTaskContent, gone, sync)).toThrow(expect.objectContaining({ status: 409 }))
  })

  it('shows each page exactly as the complete detail shows the same rows to that data scope', () => {
    const detail = detailOf(session(80))
    const full = workTaskContent(detail)
    const { pages } = chain(detail, workTaskContent)
    expect(wire(pages.toReversed().flatMap(page => page.messages))).toEqual(wire(full.messages))
    expect(JSON.stringify(pages)).not.toMatch(/private-file-bytes/u)
    expect(JSON.stringify(chain(detail).pages)).toMatch(/private-file-bytes/u)
  })

  it('stops projecting older turns once a page reaches its byte budget', () => {
    const detail = detailOf(session(50, 900_000))
    const seenTail: string[] = []
    const tail = historyTail(detail, input => {
      for (const message of input.messages) if (opensTurn(message)) seenTail.push(message.id)
      return workTaskContent(input)
    })
    expect(tail.messages.filter(opensTurn)).toHaveLength(1)
    expect(seenTail).toEqual(['u49', 'u48'])

    const seenPage: string[] = []
    const page = historyPage(
      detail,
      input => {
        for (const message of input.messages) if (opensTurn(message)) seenPage.push(message.id)
        return workTaskContent(input)
      },
      tail.history!.cursor!,
      sync,
    )
    expect(page.messages.filter(opensTurn)).toHaveLength(2)
    expect(seenPage).toEqual(['u48', 'u47', 'u46'])
  })
})

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => {
    release = resolve
  })
  return { waiting, release }
}

async function reader(device: TestDevice, query: string, header?: string) {
  const controller = new AbortController()
  const response = await device.request(`events${query}`, {
    signal: controller.signal,
    ...(header ? { headers: { 'x-latch-state': header } } : {}),
  })
  expect(response.status).toBe(200)
  const stream = response.body!.getReader(),
    decoder = new TextDecoder()
  const frames: Array<Record<string, unknown>> = []
  const consume = (async () => {
    let pending = ''
    for (;;) {
      const next = await stream.read()
      if (next.done) return
      pending += decoder.decode(next.value, { stream: true })
      let end: number
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const block = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const data = block
          .split('\n')
          .find(line => line.startsWith('data: '))
          ?.slice(6)
        if (data) frames.push(JSON.parse(data) as Record<string, unknown>)
      }
    }
  })().catch(error => {
    if (!controller.signal.aborted) throw error
  })
  return {
    frames,
    async close() {
      controller.abort()
      await consume
    },
  }
}

describe('paged history over HTTP and the event stream', () => {
  it('tells a page that no earlier turn of a built-in session changed when a message is sent', async () => {
    const provider: HarnessPlugin = {
      id: 'history-send-fixture',
      name: 'History send fixture',
      version: '1',
      description: '',
      activate(context) {
        context.registerProvider({
          id: 'history-send-fixture',
          name: 'History send fixture',
          model: 'fixture',
          async *stream() {
            yield { type: 'text', text: '回答' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({ plugins: [provider] })
    try {
      const device = await host.enroll({ listener: 'unix' })
      const model = { providerId: 'history-send-fixture', model: 'fixture' }
      const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: '问题 0', harnessId: 'standard', mode: 'chat', model },
      })
      const path = `tasks/${encodeURIComponent(sessionId)}`
      const settledTail = async () => {
        await expect.poll(async () => (await device.json<TaskDetail>(path)).summary.status, { interval: 10 }).toBe('idle')
        return device.json<TaskDetail>(`${path}?history=tail`)
      }
      const send = async (prompt: string) => {
        const answer = await device.request(`${path}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
        expect(answer.ok).toBe(true)
        return settledTail()
      }
      let held = await settledTail()
      for (let index = 1; index <= HISTORY_TAIL_TURNS + 1; index++) held = await send(`问题 ${index}`)
      expect(held.history).toMatchObject({ hasOlder: true })
      const next = await send('再问一句')
      expect(next.history!.start).toBeGreaterThan(held.history!.start)
      // At most the revision it holds: the page keeps the older turns it has read (apps/web/src/core/projection.ts).
      expect(next.history!.earlierSince).toBeLessThanOrEqual(held.sync!.revision)
    } finally {
      await host.close()
    }
  })

  it('serves the newest page and older pages under the same checks, and everyone else the complete detail', async () => {
    const steps = [gate(), gate(), gate()]
    const provider: HarnessPlugin = {
      id: 'history-fixture',
      name: 'History fixture',
      version: '1',
      description: '',
      activate(context) {
        context.registerProvider({
          id: 'history-fixture',
          name: 'History fixture',
          model: 'fixture',
          async *stream() {
            await steps[0]!.waiting
            yield { type: 'text', text: '第一段' }
            await steps[1]!.waiting
            yield { type: 'text', text: '第二段' }
            await steps[2]!.waiting
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({ plugins: [provider] })
    const readers: Array<Awaited<ReturnType<typeof reader>>> = []
    try {
      const device = await host.enroll({ listener: 'unix' })
      const work = await host.enroll({ dataScope: 'work' })
      const earlier = session(500).slice(0, 2000)
      let agentPrivate = false
      const detail = host.host.bridge.detail.bind(host.host.bridge)
      vi.spyOn(host.host.bridge, 'detail').mockImplementation(async id => {
        const current = await detail(id)
        return {
          ...current,
          summary: agentPrivate ? { ...current.summary, agentPrivate: true } : current.summary,
          messages: [...earlier, ...current.messages],
        }
      })
      const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          prompt: 'Stream',
          harnessId: 'standard',
          mode: 'chat',
          model: { providerId: 'history-fixture', model: 'fixture' },
        },
      })
      const path = `tasks/${encodeURIComponent(sessionId)}`
      // Even the all-scope projection strips outputWithoutFiles. Alternating HTTP and SSE must not look like an edit.
      const initial = await device.json<TaskDetail>(`${path}?history=tail`)
      const since = initial.history!.earlierSince!
      expect(since).toBeDefined()
      readers.push(await reader(device, `?sessionId=${encodeURIComponent(sessionId)}&history=tail`, 'delta-v2'))
      readers.push(await reader(work, `?sessionId=${encodeURIComponent(sessionId)}&history=tail`))
      readers.push(await reader(device, `?sessionId=${encodeURIComponent(sessionId)}`, 'delta-v2'))
      const [paged, pagedWork, complete] = readers as [(typeof readers)[number], (typeof readers)[number], (typeof readers)[number]]
      steps[0]!.release()
      for (const stream of readers) await expect.poll(() => stream.frames.some(frame => frame.type === 'task-state')).toBe(true)
      steps[1]!.release()
      steps[2]!.release()
      await expect.poll(async () => (await device.json<TaskDetail>(path)).summary.status, { timeout: 10_000 }).toBe('idle')
      await expect.poll(() => pagedWork.frames.some(frame => frame.type === 'task-state' && Number(frame.revision) > since)).toBe(true)

      // No opt-in: exactly the complete detail, as before.
      const full = await device.json<TaskDetail>(path)
      expect(full.messages.length).toBeGreaterThan(2000)
      expect(full).not.toHaveProperty('history')

      // The newest page, then older pages until the first message: together the complete detail.
      for (const [who, label] of [
        [device, 'all'],
        [work, 'work'],
      ] as const) {
        const whole = await who.json<TaskDetail>(path)
        const response = await who.request(`${path}?history=tail`)
        expect(response.status).toBe(200)
        const tail = (await response.json()) as TaskDetail
        expect(tail.history).toMatchObject({ total: whole.messages.length, hasOlder: true, earlierSince: since })
        expect(tail.messages.length).toBeLessThan(60)
        expect(tail.summary).toEqual(whole.summary)
        // Conditional reads keep working, apart from the complete detail's.
        const etag = response.headers.get('etag')!
        expect(etag).not.toBe((await who.request(path)).headers.get('etag'))
        expect((await who.request(`${path}?history=tail`, { headers: { 'if-none-match': etag } })).status).toBe(304)
        const pages: Message[][] = [tail.messages]
        let history = tail.history!
        while (history.hasOlder) {
          const page = await who.json<TaskHistoryPage>(`${path}/history?before=${encodeURIComponent(history.cursor!)}`)
          expect(page.sessionId).toBe(sessionId)
          expect(page.sync.instanceId).toBe(tail.sync!.instanceId)
          pages.push(page.messages)
          history = page.history
        }
        expect(pages.toReversed().flat(), label).toEqual(whole.messages)
        const json = JSON.stringify(pages)
        expect(json).not.toContain('outputWithoutFiles')
        if (label === 'work') expect(json).not.toMatch(/private-file-bytes/u)
        else expect(json).toMatch(/private-file-bytes/u)
      }

      // Bad and stale cursors.
      expect((await device.request(`${path}/history?before=nope`)).status).toBe(400)
      expect((await device.request(`${path}/history`)).status).toBe(400)
      expect((await device.request(`${path}/history?before=1.AAAAAAAAAAAAAAAA`)).status).toBe(409)

      // A paged reader's stream: complete states carry the newest page, changes the session's own indexes.
      const states = paged.frames.filter(frame => frame.type === 'task-state') as unknown as TaskStateEvent[]
      for (const state of states) {
        expect(state.detail.history?.earlierSince).toBe(since)
        expect(state.detail.messages.length).toBeLessThan(60)
      }
      const changes = paged.frames.filter(frame => frame.type === 'task-messages').map(frame => taskMessages(frame)!)
      expect(changes.length).toBeGreaterThan(0)
      for (const change of changes) expect(change.messages.from).toBeGreaterThan(2000)
      // Rebuilt from its frames with an offset, it ends as the newest rows of the complete detail.
      let held = states[0]!.detail.messages
      let start = states[0]!.detail.history!.start
      for (const frame of paged.frames) {
        if (frame.type === 'task-state') {
          held = (frame as unknown as TaskStateEvent).detail.messages
          start = (frame as unknown as TaskStateEvent).detail.history!.start
        } else if (frame.type === 'task-messages') {
          const { messages } = taskMessages(frame)!
          expect(messages.from).toBe(start + held.length)
          expect(messages.keep).toBeGreaterThan(start)
          const next = held.slice(0, messages.keep - start)
          for (const { index, message } of messages.update) if (index >= start) next[index - start] = message
          next.push(...messages.append)
          held = next
        }
      }
      expect(wire(held)).toEqual(wire(full.messages.slice(start)))
      for (const state of pagedWork.frames.filter(frame => frame.type === 'task-state') as unknown as TaskStateEvent[]) {
        expect(state.detail.history?.earlierSince).toBe(since)
        expect(state.detail.history!.earlier).toEqual(historyFacts(earlier, state.detail.history!.start))
        expect(JSON.stringify(state)).not.toMatch(/private-file-bytes/u)
      }
      // A reader that did not ask holds everything.
      const completeStates = complete.frames.filter(frame => frame.type === 'task-state') as unknown as TaskStateEvent[]
      expect(completeStates[0]!.detail).not.toHaveProperty('history')
      expect(completeStates[0]!.detail.messages.length).toBeGreaterThan(2000)

      // A real correction under the same message ID still invalidates previously read pages.
      earlier[1] = freeze({ ...earlier[1]!, text: '更正前一轮提问' })
      expect((await device.json<TaskDetail>(`${path}?history=tail`)).history?.earlierSince).toBeGreaterThan(since)

      // A write that asks for the newest page inline gets it, under the same checks.
      const prompted = await device.request(`${path}/prompt`, {
        method: 'POST',
        headers: { 'x-latch-include': 'detail-tail' },
        body: { requestId: randomUUID(), prompt: 'again' },
      })
      if (prompted.ok) {
        const answer = (await prompted.json()) as { detail?: TaskDetail }
        if (answer.detail) expect(answer.detail.history).toMatchObject({ hasOlder: true })
      }

      // A private session: a work device reads neither its newest page nor an older one.
      agentPrivate = true
      const cursor = (await device.json<TaskDetail>(`${path}?history=tail`)).history!.cursor!
      expect((await work.request(`${path}?history=tail`)).status).toBe(403)
      expect((await work.request(`${path}/history?before=${encodeURIComponent(cursor)}`)).status).toBe(403)
      expect((await device.request(`${path}/history?before=${encodeURIComponent(cursor)}`)).status).toBe(200)
    } finally {
      for (const step of steps) step.release()
      for (const stream of readers) await stream.close()
      await host.close()
    }
  }, 60_000)
})
