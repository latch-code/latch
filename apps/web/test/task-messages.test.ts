import { describe, expect, it } from 'vitest'
import type { Message, TaskDetail, TaskMessagesEvent, TaskStateEvent } from '@latch-code/protocol'
import { TaskStreamProjection } from '../src/core/taskStream.ts'
import { projectTurns } from '../src/conversation.ts'

const time = '2026-11-14T00:00:00.000Z'
const stamp = (stateSeq: number, protocol: 'delta-v1' | 'delta-v2' = 'delta-v2') => ({
  protocol,
  subscriptionId: 'subscription-a',
  stateSeq,
})
function turnRows(count: number): Message[] {
  return Array.from({ length: count }, (_, index) => [
    { id: `u${index}`, role: 'user' as const, text: `问题 ${index}` },
    { id: `t${index}`, role: 'tool' as const, text: `tool ${index}`, toolName: 'read', tool: { kind: 'read' as const, title: 'Read' } },
    { id: `a${index}`, role: 'assistant' as const, text: `回答 ${index}` },
  ]).flat()
}
function full(messages: Message[], stateSeq = 1, protocol: 'delta-v1' | 'delta-v2' = 'delta-v2'): TaskStateEvent {
  return {
    type: 'task-state',
    instanceId: 'host-a',
    sessionId: 'session-a',
    revision: 10,
    hostTime: time,
    stream: stamp(stateSeq, protocol),
    detail: {
      summary: { harnessId: 'standard', id: 'session-a', title: 'A', status: 'running', runId: 'run-a', updatedAt: time },
      messages,
      approvals: [],
      liveText: '',
      cursor: 1,
      plan: [{ content: 'Step', status: 'pending' }],
    },
  }
}
function change(baseSeq: number, messages: Partial<TaskMessagesEvent['messages']>, extra: Partial<TaskMessagesEvent> = {}) {
  return {
    type: 'task-messages',
    instanceId: 'host-a',
    sessionId: 'session-a',
    revision: 10 + baseSeq,
    hostTime: time,
    stream: stamp(baseSeq + 1),
    baseSeq,
    set: {},
    unset: [],
    messages: { from: 0, keep: 0, update: [], append: [], ...messages },
    ...extra,
  } as TaskMessagesEvent
}
const message = (value: unknown) => ({ event: (value as { type: string }).type, data: JSON.stringify(value) })
const shadow = () => new TaskStreamProjection('host-a', 'session-a')
function detail(value: ReturnType<TaskStreamProjection['receive']>): TaskDetail {
  expect(value.kind).toBe('detail')
  if (value.kind !== 'detail') throw new Error('Missing test detail')
  return value.detail
}

describe('message-level changes on the stream shadow', () => {
  it('checks the step prefix before replacing the suffix and keeps the old shadow intact on repair', () => {
    const stream = shadow()
    const [first, second, third] = turnRows(1)
    const child = (steps: Message[]): Message => ({ id: 'child', role: 'tool', text: '', subagent: { title: 'worker', steps } })
    const initial = detail(stream.receive(message(full([child([first!, second!])]))))
    const prefix = { from: 2, keep: 1, lastId: first!.id }
    const update = (steps: typeof prefix) =>
      message(
        change(1, {
          from: 1,
          keep: 1,
          update: [{ index: 0, message: child([third!]), steps }],
        }),
      )
    for (const invalid of [{ from: 1 }, { keep: 0 }, { keep: 3 }, { keep: 1.5 }, { lastId: 'other' }, { unknown: true }])
      expect(stream.receive(update({ ...prefix, ...invalid }))).toEqual({ kind: 'repair' })
    const result = detail(stream.receive(update(prefix)))
    expect(result.messages).toEqual([child([first!, third!])])
    expect(result.messages[0]!.subagent!.steps[0]).toBe(initial.messages[0]!.subagent!.steps[0])
    expect(initial.messages).toEqual([child([first!, second!])])
  })

  it('appends and updates in place, keeping every unchanged message, field and earlier turn as the same object', () => {
    const stream = shadow()
    const initial = detail(stream.receive(message(full(turnRows(40)))))
    const before = structuredClone(initial)
    const first = projectTurns(initial.messages)
    const tool = { id: 't39', role: 'tool' as const, text: 'tool done', toolName: 'read', tool: { kind: 'read' as const, title: 'Read' } }
    const reply = { id: 'a40', role: 'assistant' as const, text: '新的' }
    const next = detail(
      stream.receive(
        message(
          change(
            1,
            { from: 120, keep: 120, update: [{ index: 118, message: tool }], append: [reply] },
            {
              set: { summary: { ...initial.summary, status: 'idle', updatedAt: time } },
              unset: ['plan'],
            },
          ),
        ),
      ),
    )
    expect(initial).toEqual(before)
    expect(next.messages).toHaveLength(121)
    expect(next.messages[118]).toEqual(tool)
    expect(next.messages[120]).toEqual(reply)
    for (let index = 0; index < 118; index++) expect(next.messages[index]).toBe(initial.messages[index])
    expect(next.messages[119]).toBe(initial.messages[119])
    expect(next.approvals).toBe(initial.approvals)
    expect(next).not.toHaveProperty('plan')
    expect(next.summary.status).toBe('idle')
    expect(next.sync).toEqual({ instanceId: 'host-a', revision: 11, hostTime: time })
    // The projection reuses every turn the change did not touch, so rendering skips them.
    const second = projectTurns(next.messages, first.turns)
    expect(second.turns.slice(0, 39).every((turn, index) => turn === first.turns[index])).toBe(true)
    expect(second.turns[39]).not.toBe(first.turns[39])
    // A change of fields alone keeps the messages array itself.
    const third = detail(stream.receive(message(change(2, { from: 121, keep: 121 }, { set: { cursor: 3 } }))))
    expect(third.messages).toBe(next.messages)
    expect(third.cursor).toBe(3)
  })

  it('drops and resends a tail in exact order', () => {
    const stream = shadow()
    const initial = detail(stream.receive(message(full(turnRows(3)))))
    const moved = [initial.messages[7]!, initial.messages[6]!]
    const next = detail(stream.receive(message(change(1, { from: 9, keep: 6, append: moved }))))
    expect(next.messages.map(row => row.id)).toEqual(['u0', 't0', 'a0', 'u1', 't1', 'a1', 't2', 'u2'])
  })

  it.each([
    ['a gap in the sequence', (frame: TaskMessagesEvent) => Object.assign(frame, { baseSeq: 2, stream: stamp(3) })],
    ['another baseline count', (frame: TaskMessagesEvent) => Object.assign(frame.messages, { from: 8 })],
    [
      'an update of another ID',
      (frame: TaskMessagesEvent) =>
        Object.assign(frame.messages, { update: [{ index: 1, message: { id: 'other', role: 'tool', text: '' } }] }),
    ],
    ['an update past what is kept', (frame: TaskMessagesEvent) => Object.assign(frame.messages, { keep: 1 })],
    ['another subscription', (frame: TaskMessagesEvent) => Object.assign(frame.stream, { subscriptionId: 'subscription-b' })],
    ['a delta-v1 stamp', (frame: TaskMessagesEvent) => Object.assign(frame.stream, { protocol: 'delta-v1' })],
    ['an older revision', (frame: TaskMessagesEvent) => Object.assign(frame, { revision: 9 })],
    ['messages in `set`', (frame: TaskMessagesEvent) => Object.assign(frame, { set: { messages: [] } })],
    ['`sync` in `unset`', (frame: TaskMessagesEvent) => Object.assign(frame, { unset: ['sync'] })],
    ['a field both set and unset', (frame: TaskMessagesEvent) => Object.assign(frame, { set: { plan: [] }, unset: ['plan'] })],
    ['a summary of another session', (frame: TaskMessagesEvent) => Object.assign(frame, { set: { summary: { id: 'session-b' } } })],
    ['an unknown field', (frame: TaskMessagesEvent) => Reflect.set(frame, 'patch', [])],
    ['an unknown change field', (frame: TaskMessagesEvent) => Reflect.set(frame.messages, 'remove', [0])],
  ])('repairs on %s without touching the baseline', (_name, mutate) => {
    const stream = shadow()
    const initial = detail(stream.receive(message(full(turnRows(3)))))
    const before = structuredClone(initial)
    const frame = change(1, {
      from: 9,
      keep: 9,
      update: [{ index: 1, message: { id: 't0', role: 'tool', text: 'done' } }],
    })
    mutate(frame)
    expect(stream.receive(message(frame))).toEqual({ kind: 'repair' })
    expect(initial).toEqual(before)
  })

  it('needs a delta-v2 baseline: none, a delta-v1 one, or an unstamped state means a repair', () => {
    const frame = change(1, { from: 9, keep: 9 })
    expect(shadow().receive(message(frame))).toEqual({ kind: 'repair' })
    const v1 = shadow()
    v1.receive(message(full(turnRows(3), 1, 'delta-v1')))
    expect(v1.receive(message(frame))).toEqual({ kind: 'repair' })
    const legacy = shadow()
    const { stream: _stream, ...unstamped } = full(turnRows(3))
    legacy.receive(message(unstamped))
    expect(legacy.receive(message(frame))).toEqual({ kind: 'repair' })
  })

  it('ignores a repeated frame and another selection, and takes a new complete state as the baseline', () => {
    const stream = shadow()
    stream.receive(message(full(turnRows(3))))
    detail(stream.receive(message(change(1, { from: 9, keep: 9 }))))
    expect(stream.receive(message(change(1, { from: 9, keep: 9 })))).toEqual({ kind: 'ignore' })
    expect(stream.receive(message({ ...change(2, { from: 9, keep: 9 }), sessionId: 'session-b' }))).toEqual({ kind: 'ignore' })
    detail(stream.receive(message({ ...full(turnRows(1), 3), revision: 12 })))
    expect(detail(stream.receive(message(change(3, { from: 3, keep: 3 })))).messages).toHaveLength(3)
  })

  it('appends live text after a message change from the byte count of the text it set', () => {
    const stream = shadow()
    stream.receive(message({ ...full(turnRows(1)), detail: { ...full(turnRows(1)).detail, liveText: '旧', liveMessageId: 'live' } }))
    detail(stream.receive(message(change(1, { from: 3, keep: 3 }, { set: { liveText: '新🙂' } }))))
    const appended = detail(
      stream.receive(
        message({
          type: 'task-delta',
          instanceId: 'host-a',
          sessionId: 'session-a',
          revision: 12,
          hostTime: time,
          stream: stamp(3),
          baseSeq: 2,
          runId: 'run-a',
          liveMessageId: 'live',
          text: { offset: 7, append: '文' },
          reasoning: null,
          cursor: 2,
          updatedAt: time,
          lastOutputAt: null,
          live: null,
        }),
      ),
    )
    expect(appended.liveText).toBe('新🙂文')
  })
})
