import { describe, expect, it, vi } from 'vitest'
import { RpcError } from '../src/protocol.ts'
import type { AcpDialect } from '../src/wires/dialect.ts'
import { qwenDialect } from '../src/wires/dialects/qwen.ts'
import { ForkRefused } from '../src/wires/types.ts'
import { dialectIo } from './helpers/dialect-io.ts'

type Answers = Record<string, unknown>
const PULL = 'craft/drainMidTurnQueue'
const RESUME = 'session/resume'
const TRANSCRIPT = 'qwen/status/session/transcript'
const BRANCH = 'qwen/control/session/branch'
const CLOSE = 'qwen/control/session/close'

/** The dialect in front of an agent that gives these answers: a value, an error, or what a function makes of the params. */
function speaking(answers: Answers = {}) {
  const sent: Array<[string, Record<string, unknown>]> = []
  const dialect = qwenDialect(
    dialectIo({
      async request(method, params) {
        sent.push([method, params as Record<string, unknown>])
        const answer = answers[method]
        const result: unknown = typeof answer === 'function' ? (answer as (params: unknown) => unknown)(params) : answer
        if (result instanceof Error) throw result
        return result ?? {}
      },
    }),
  )
  return { dialect, sent, methods: () => sent.map(([method]) => method) }
}
const pull = (dialect: AcpDialect, sessionId: unknown) => dialect.answer!(PULL, { sessionId }) as Promise<{ items: unknown[] }>
const text = (value: string) => [{ type: 'text', text: value }]

describe('what Qwen Code offers beside ACP', () => {
  it('is taken from the versions it was run on, and from no other program', () => {
    const support = (agentInfo: unknown) => speaking().dialect.support({ agentInfo })
    expect(support({ name: 'qwen-code', version: '0.27.4' })).toEqual({ steer: true, steerAttachments: true, fork: true, rename: true })
    for (const other of [{ name: 'qwen-code', version: '0.26.7' }, { name: 'qwen-code' }, { name: 'other', version: '0.27.4' }, undefined])
      expect(support(other)).toEqual({})
  })
})

describe('text added to a turn of Qwen Code', () => {
  it('waits to be pulled, asks for that at once, and counts as taken only then', async () => {
    const { dialect, sent } = speaking()
    const outcome = dialect.steer!({ sessionId: 's', prompt: text('also this'), timeoutMs: 5_000 })
    const settled = vi.fn()
    void outcome.then(settled)
    expect(sent).toEqual([['craft/midTurnSendNow', { sessionId: 's' }]])
    expect(await pull(dialect, 'another')).toEqual({ items: [], hasQueuedPrompt: false })
    expect(settled).not.toHaveBeenCalled()
    expect(await pull(dialect, 's')).toEqual({ items: [{ content: text('also this') }], hasQueuedPrompt: false })
    expect(await outcome).toBe('injected')
    expect(await pull(dialect, 's')).toEqual({ items: [], hasQueuedPrompt: false })
  })

  it('answers every pull, whatever it says, and leaves other requests alone', async () => {
    const { dialect } = speaking()
    for (const params of [undefined, null, {}, { sessionId: 7 }])
      expect(await dialect.answer!(PULL, params)).toEqual({ items: [], hasQueuedPrompt: false })
    expect(dialect.answer!('session/request_permission', {})).toBeUndefined()
  })

  it('hands over no more than one answer may hold, and the rest with the next', async () => {
    const { dialect } = speaking()
    const outcomes = Array.from({ length: 12 }, (_, index) =>
      dialect.steer!({ sessionId: 's', prompt: text(String(index)), timeoutMs: 5_000 }),
    )
    expect((await pull(dialect, 's')).items).toHaveLength(10)
    expect((await pull(dialect, 's')).items).toEqual([{ content: text('10') }, { content: text('11') }])
    expect(new Set(await Promise.all(outcomes))).toEqual(new Set(['injected']))
  })

  it('is taken back when the time is up or the turn ends, so that no later pull gets it', async () => {
    // A version that does not take the hint still pulls after its tools.
    const { dialect } = speaking({ 'craft/midTurnSendNow': new RpcError(-32601, 'no such method') })
    const late = dialect.steer!({ sessionId: 's', prompt: text('late'), timeoutMs: 20 })
    const kept = dialect.steer!({ sessionId: 's', prompt: text('kept'), timeoutMs: 5_000 })
    expect(await late).toBe('promptRequired')
    dialect.ended!('another')
    expect((await pull(dialect, 's')).items).toEqual([{ content: text('kept') }])
    expect(await kept).toBe('injected')
    const left = dialect.steer!({ sessionId: 's', prompt: text('left'), timeoutMs: 5_000 })
    dialect.ended!('s')
    expect(await left).toBe('promptRequired')
    expect((await pull(dialect, 's')).items).toEqual([])
  })
})

describe('a fork of Qwen Code’s own record', () => {
  const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute)
  const event = (sessionUpdate: string, timestamp: number, meta: Record<string, unknown> = {}) => ({
    type: 'session_update',
    data: { sessionUpdate, content: { type: 'text', text: '' }, _meta: { timestamp, ...meta } },
  })
  const turn = (minute: number, checkpoint?: string) => [
    event('user_message_chunk', at(minute)),
    event('agent_message_chunk', at(minute) + 10, checkpoint ? { qwenTranscript: { branchRecordId: checkpoint } } : {}),
    event('agent_message_chunk', at(minute) + 10),
  ]
  const goal = (minute: number, status?: string) =>
    event('agent_message_chunk', at(minute), { goalState: { v: 2, goal: status ? { status } : null } })
  const page = (events: unknown[]) => ({ v: 1, events, hasMore: false })
  const params = { sessionId: 'source', cwd: '/work', before: new Date(at(3)).toISOString(), mcpServers: [{ name: 'latch' }] }
  const forks = (events: unknown[], more: Answers = {}) =>
    speaking({ [TRANSCRIPT]: page(events), [BRANCH]: { newSessionId: 'copy' }, [RESUME]: { modes: { currentModeId: 'default' } }, ...more })

  it('ends at the checkpoint of the last turn to keep, and closes the source before it opens the copy', async () => {
    const { dialect, sent } = forks([...turn(1, 'one'), ...turn(2, 'two'), ...turn(3, 'three')])
    expect(await dialect.fork!(params)).toEqual({ sessionId: 'copy', modes: { currentModeId: 'default' } })
    expect(sent.slice(1)).toEqual([
      [RESUME, { sessionId: 'source', cwd: '/work', mcpServers: [] }],
      [BRANCH, { sessionId: 'source', atRecordId: 'two' }],
      [CLOSE, { sessionId: 'source' }],
      [RESUME, { sessionId: 'copy', cwd: '/work', mcpServers: params.mcpServers }],
    ])
  })

  it('takes the whole record at the end of the session', async () => {
    const { dialect, sent } = forks([...turn(1, 'one'), ...turn(2)])
    await dialect.fork!({ ...params, whole: true })
    expect(sent.find(([method]) => method === BRANCH)).toEqual([BRANCH, { sessionId: 'source' }])
  })

  it('reads back page by page until it has the turn', async () => {
    const pages: Record<string, unknown> = {
      first: { ...page(turn(4, 'four')), hasMore: true, nextCursor: 'older' },
      older: page([...turn(1, 'one'), ...turn(2, 'two'), ...turn(3, 'three')]),
    }
    const { dialect, sent } = forks([], { [TRANSCRIPT]: ({ cursor }: { cursor?: string }) => pages[cursor ?? 'first'] })
    await dialect.fork!(params)
    expect(sent.slice(0, 2).map(([, asked]) => [asked.direction, asked.cursor])).toEqual([
      ['backward', undefined],
      [undefined, 'older'],
    ])
    expect(sent.find(([method]) => method === BRANCH)?.[1]).toEqual({ sessionId: 'source', atRecordId: 'two' })
  })

  it('is refused, with nothing opened, where the turn left no checkpoint or the record cannot be read', async () => {
    for (const events of [[...turn(1, 'one'), ...turn(2), ...turn(3, 'three')], turn(3, 'three'), []]) {
      const { dialect, methods } = forks(events)
      await expect(dialect.fork!(params)).rejects.toBeInstanceOf(ForkRefused)
      expect(methods()).toEqual([TRANSCRIPT])
    }
    await expect(forks([], { [TRANSCRIPT]: { events: 'none' } }).dialect.fork!(params)).rejects.toBeInstanceOf(ForkRefused)
  })

  it('does not open a session whose goal would go on by itself, there or in the copy', async () => {
    const running = forks([...turn(1, 'one'), ...turn(2, 'two'), ...turn(3), goal(4, 'active')])
    await expect(running.dialect.fork!(params)).rejects.toThrow('目标')
    await expect(running.dialect.fork!({ ...params, whole: true })).rejects.toThrow('目标')
    expect(running.methods()).not.toContain(RESUME)
    // Over by now, but active where the copy would end.
    const then = forks([goal(0, 'active'), ...turn(2, 'two'), ...turn(3), goal(4)])
    await expect(then.dialect.fork!(params)).rejects.toThrow('目标')
    await then.dialect.fork!({ ...params, whole: true })
    const over = forks([goal(0, 'active'), goal(1, 'paused'), ...turn(2, 'two'), ...turn(3)])
    expect(await over.dialect.fork!(params)).toMatchObject({ sessionId: 'copy' })
  })

  it('closes the source though it could not be forked, and never takes the source for the copy', async () => {
    const busy = forks(turn(2, 'two'), { [BRANCH]: new RpcError(-32602, 'busy') })
    await expect(busy.dialect.fork!(params)).rejects.toThrow('busy')
    expect(busy.methods().at(-1)).toBe(CLOSE)
    for (const newSessionId of ['source', '', undefined]) {
      const { dialect } = forks(turn(2, 'two'), { [BRANCH]: { newSessionId } })
      await expect(dialect.fork!(params)).rejects.toBeInstanceOf(ForkRefused)
    }
  })
})
