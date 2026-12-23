import { afterEach, describe, expect, it } from 'vitest'
import { frozenRows } from '@latch-code/core/node-kit'
import {
  TASK_DELTA_PROTOCOL,
  TASK_MESSAGES_PROTOCOL,
  type Message,
  type TaskDetail,
  type TaskStateEvent,
  type TaskStreamProtocol,
} from '@latch-code/protocol'
import { allTaskContent, workTaskContent } from '../src/task-content.ts'
import { TaskDeltaCache, TaskDeltaStream, type RowView } from '../src/task-delta.ts'
import { forgetObservedHistory, historyTail, observeHistory } from '../src/task-history.ts'
import { shapeNativeTaskDetail, transcriptResponse } from '../src/transcript-page.ts'

const AT = '2026-12-24T00:00:00.000Z'
afterEach(() => forgetObservedHistory())

/** Repeatable, so a failing run is the same run again. */
function random(seed: number): (below: number) => number {
  let state = seed
  return below => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 8) % below
  }
}

const tool = (id: string, output: string): Message => ({
  id,
  role: 'tool',
  toolName: 'edit',
  text: output,
  createdAt: AT,
  state: 'completed',
  // An edit shows a `work` reader its path alone: a new output is a new row that shows the same.
  tool: { title: id, kind: 'edit', locations: ['a.ts'], output },
})
const row = (id: string, turn = false): Message =>
  turn ? { id, role: 'user', text: `ask ${id}`, createdAt: AT } : { id, role: 'assistant', text: `say ${id}`, createdAt: AT }
const worker = (id: string, steps: number, last = ''): Message => ({
  ...tool(id, ''),
  toolName: 'task',
  tool: { title: id, kind: 'other' },
  subagent: {
    id,
    title: 'worker',
    status: 'running',
    steps: Array.from({ length: steps }, (_, step) => row(`${id}-${step}${step === steps - 1 ? last : ''}`)),
  } as unknown as NonNullable<Message['subagent']>,
})

const detailOf = (messages: readonly Message[], more: Partial<TaskDetail> = {}): TaskDetail =>
  ({
    summary: { id: 'session', status: 'running', runId: 'run', updatedAt: AT },
    messages,
    approvals: [],
    liveText: '',
    liveMessageId: 'live',
    cursor: 1,
    ...more,
  }) as unknown as TaskDetail

function viewOf(messages: readonly Message[], seen: number[] = []): RowView {
  return {
    source: messages,
    scope: 'work',
    row: index => {
      seen.push(index)
      return workTaskContent(detailOf([messages[index]!])).messages[0]!
    },
  }
}

const eventOf = (detail: TaskDetail, revision: number): TaskStateEvent => ({
  type: 'task-state',
  instanceId: 'host',
  revision,
  sessionId: 'session',
  detail,
  hostTime: AT,
})

describe('a view of rows the driver keeps frozen', () => {
  it.each<TaskStreamProtocol>([TASK_DELTA_PROTOCOL, TASK_MESSAGES_PROTOCOL])(
    'gives the frames of %s that the projected rows give',
    protocol => {
      const kinds = new Set<string>()
      for (let seed = 1; seed <= 12; seed++) {
        const pick = random(seed)
        const whole = new TaskDeltaCache()
        const viewed = new TaskDeltaCache()
        const a = new TaskDeltaStream('subscription-a', whole, protocol, true)
        const b = new TaskDeltaStream('subscription-a', viewed, protocol, true)
        let rows: Message[] = Array.from({ length: 30 }, (_, index) =>
          index % 9 === 0 ? row(`m${index}`, true) : index % 4 ? tool(`m${index}`, 'one') : worker(`m${index}`, 3),
        )
        let shown = frozenRows(rows)
        let liveText = ''
        for (let step = 1; step <= 60; step++) {
          rows = [...rows]
          const at = pick(rows.length)
          const change = pick(12)
          if (change < 4) liveText += ` word ${step}`
          else if (change === 4) rows.push(row(`n${seed}-${step}`))
          else if (change === 5) rows[at] = structuredClone(rows[at]!)
          else if (change === 6) rows[at] = tool(rows[at]!.id, `other ${step}`)
          else if (change === 7) rows[at] = worker(rows[at]!.id, 2 + pick(4), `-${step}`)
          else if (change === 8) rows.splice(at, 1)
          else if (change === 9) rows[at] = { ...rows[at]!, text: `edited ${step}` }
          else if (change === 10) liveText = `again ${step}`
          shown = frozenRows(rows, shown)
          const more = { liveText, ...(change === 11 ? { liveMessageId: rows[at]!.id } : {}) }
          const full = a.encode(eventOf(workTaskContent(detailOf(shown, more)), step), new Map())
          const paged = b.encode(eventOf(detailOf([], more), step), new Map(), viewOf(shown))
          kinds.add(full.type)
          if (paged.type === 'task-state') paged.detail = { ...paged.detail, messages: workTaskContent(detailOf(shown)).messages }
          expect(paged).toEqual(full)
          expect(viewed.bytes).toBe(whole.bytes)
        }
      }
      expect([...kinds].toSorted()).toEqual(
        protocol === TASK_MESSAGES_PROTOCOL ? ['task-delta', 'task-messages', 'task-state'] : ['task-delta', 'task-state'],
      )
    },
  )

  it('projects only the rows that changed, however many there are', () => {
    const rows = Array.from({ length: 20_000 }, (_, index) => tool(`m${index}`, 'one'))
    let shown = frozenRows(rows)
    const stream = new TaskDeltaStream('subscription-a', new TaskDeltaCache(), TASK_MESSAGES_PROTOCOL, true)
    const seen: number[] = []
    stream.encode(eventOf(detailOf([]), 1), new Map(), viewOf(shown, seen))
    expect(seen).toEqual([])
    rows[19_990] = { ...rows[19_990]!, tool: { ...rows[19_990]!.tool!, title: 'renamed' } }
    rows.push(row('last'))
    shown = frozenRows(rows, shown)
    const frame = stream.encode(eventOf(detailOf([]), 2), new Map(), viewOf(shown, seen))
    expect(frame).toMatchObject({ type: 'task-messages', messages: { from: 20_000, keep: 20_000, update: [{ index: 19_990 }] } })
    expect(new Set(seen)).toEqual(new Set([19_990, 20_000]))
  })

  it('shows a narrower reader its own rows of a session a wider reader was shown first', () => {
    const bytes = (step: number) => `file bytes ${step}`
    const scoped = (messages: readonly Message[], scope: 'all' | 'work'): RowView => ({
      source: messages,
      scope,
      row: index => (scope === 'all' ? allTaskContent : workTaskContent)(detailOf([messages[index]!])).messages[0]!,
    })
    let rows = [row('ask', true), tool('edit', bytes(1)), ...Array.from({ length: 30 }, (_, index) => row(`m${index}`))]
    let shown = frozenRows(rows)
    const cache = new TaskDeltaCache()
    const wide = new TaskDeltaStream('subscription-wide', cache, TASK_MESSAGES_PROTOCOL, true)
    const narrow = new TaskDeltaStream('subscription-narrow', cache, TASK_MESSAGES_PROTOCOL, true)
    // The device of this one is narrowed while it reads: the same rows, another scope.
    const narrowed = new TaskDeltaStream('subscription-narrowed', cache, TASK_MESSAGES_PROTOCOL, true)
    const told: Array<{ wide: unknown; narrow: unknown; narrowed: unknown }> = []
    for (let step = 1; step <= 3; step++) {
      // The wider reader comes first each time, as in one broadcast.
      told.push({
        wide: wide.encode(eventOf(detailOf([]), step), new Map(), scoped(shown, 'all')),
        narrow: narrow.encode(eventOf(detailOf([]), step), new Map(), scoped(shown, 'work')),
        narrowed: narrowed.encode(eventOf(detailOf([]), step), new Map(), scoped(shown, step === 1 ? 'all' : 'work')),
      })
      rows = [rows[0]!, tool('edit', bytes(step + 1)), ...rows.slice(2), row(`n${step}`)]
      shown = frozenRows(rows, shown)
    }
    // The wider reader is sent the edit's new bytes; the narrower ones are sent the row without them, and the new row.
    expect(told[1]!.wide).toMatchObject({ type: 'task-messages', messages: { update: [{ index: 1 }], append: [{ id: 'n1' }] } })
    expect(JSON.stringify(told[1]!.wide)).toContain(bytes(2))
    expect(told[2]!.narrow).toMatchObject({ type: 'task-messages', messages: { update: [], append: [{ id: 'n2' }] } })
    expect(told[1]!.narrowed).toMatchObject({ type: 'task-messages', messages: { update: [{ index: 1 }], append: [{ id: 'n1' }] } })
    expect(JSON.stringify(told.flatMap(step => [step.narrow, step.narrowed]))).not.toContain('file bytes')
  })
})

describe('the newest page of a long session', () => {
  it('projects the page and little of the turn that does not fit, and leaves the rest alone', () => {
    const heavy = 'x'.repeat(4_000)
    const rows = [row('old', true), ...Array.from({ length: 20_000 }, (_, index) => ({ ...row(`o${index}`), text: heavy }))]
    rows.push(row('new', true), ...Array.from({ length: 20 }, (_, index) => ({ ...row(`n${index}`), text: heavy })))
    let projected = 0
    const tail = historyTail(
      detailOf(frozenRows(rows)),
      detail => {
        projected += detail.messages.length
        return detail
      },
      { revision: 1 },
    )
    expect(tail.messages).toHaveLength(21)
    expect(tail.history).toMatchObject({ start: 20_001, total: 20_022, earlier: { turns: 1 } })
    // A mebibyte of such rows is about 260 of them.
    expect(projected).toBeLessThan(400)
  })

  it('notices the same changes in rows that are known to be frozen as in any others', () => {
    const pick = random(7)
    let rows = Array.from({ length: 200 }, (_, index) => row(`m${index}`, index % 10 === 0))
    let shown = frozenRows(rows)
    for (let step = 1; step <= 150; step++) {
      rows = [...rows]
      const change = pick(4)
      if (change === 0) rows[pick(rows.length)] = row(`c${step}`)
      else if (change === 1) rows.push(row(`p${step}`, step % 3 === 0))
      else if (change === 2) rows.splice(150 + pick(rows.length - 150), 1)
      shown = frozenRows(rows, shown)
      const known = observeHistory('known', shown, step)
      // A copy of the array is one `frozenRows` did not make.
      const any = observeHistory('any', shown.slice(), step)
      expect({ floor: known.floor, entries: known.entries }).toEqual({ floor: any.floor, entries: any.entries })
      const tail = (id: string, messages: readonly Message[]) =>
        historyTail({ ...detailOf(messages), summary: { id } } as unknown as TaskDetail, detail => detail, { revision: step }).history
      expect(tail('known', shown)).toEqual(tail('any', shown.slice()))
    }
  })
})

describe("the phone's window of a long session", () => {
  const sync = { instanceId: 'host', revision: 3 }
  const rows = frozenRows(
    Array.from({ length: 9_000 }, (_, index) => ({ ...row(`m${index}`, index % 50 === 0), text: 'words '.repeat(200) })),
  )

  it('is the window of the projected rows, built from the rows it reaches', () => {
    const seen: number[] = []
    const shown = shapeNativeTaskDetail(workTaskContent(detailOf(rows)), sync, 'whole')!
    const viewed = shapeNativeTaskDetail(detailOf([]), sync, 'view', viewOf(rows, seen))!
    expect(viewed).toEqual(shown)
    expect(seen.length).toBeLessThan(shown.messages.length + 2)
    // The next live words find the same window without projecting a row.
    seen.length = 0
    const next = shapeNativeTaskDetail(detailOf([], { liveText: 'more' }), sync, 'view', viewOf(rows, seen))!
    expect(next.messages).toBe(viewed.messages)
    expect(seen).toEqual([])
    const longer = frozenRows([...rows, row('last')], rows)
    expect(shapeNativeTaskDetail(detailOf([]), sync, 'view', viewOf(longer))).toEqual(
      shapeNativeTaskDetail(workTaskContent(detailOf(longer)), sync, 'other'),
    )
  })

  it('is read without projecting the whole session', () => {
    let projected = 0
    const project = (detail: TaskDetail) => {
      projected += detail.messages.length
      return workTaskContent(detail)
    }
    for (const query of ['', 'window=tail']) {
      projected = 0
      const body = JSON.parse(
        transcriptResponse(detailOf(rows), project, 'host', 3, new URLSearchParams(query), undefined),
      ) as TaskDetail & {
        messageWindow: { start: number; total: number }
      }
      expect(body.messageWindow).toEqual({ start: 9_000 - body.messages.length, total: 9_000 })
      expect(body.messages.at(-1)!.id).toBe('m8999')
      // The rows measured until the session is known not to fit, and those of the window.
      expect(projected).toBeLessThan(2_500)
    }
  })
})
