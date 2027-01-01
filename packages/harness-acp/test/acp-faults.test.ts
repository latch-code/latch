import { afterEach, expect, it, vi } from 'vitest'
import { setWriteQueueLimit } from '../src/wires/process.ts'
import { alive, assistantText, fakeAgent, settled, systemText } from './helpers/fake-bridge.ts'

// What an agent's process can do wrong, through the real driver: each test says what the person then sees.

afterEach(() => setWriteQueueLimit(undefined))

const assistants = (detail: Awaited<ReturnType<typeof settled>>) => detail.messages.filter(message => message.role === 'assistant')

it('keeps the last message of an agent that exits without ending its line', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'partial')
  const detail = await settled(bridge, sessionId)
  // The piece after the last newline was a whole message, and is part of the reply.
  expect(assistantText(detail)).toBe('head tail')
  expect(detail.summary).toMatchObject({ status: 'failed', runOutcome: 'interrupted', runEnd: { reason: 'process-exited' } })
  expect(systemText(detail)).toContain('进程意外退出')
  expect(fixture.diagnostics.join('\n')).not.toContain('没能按协议消息处理')
})

it('reads on past bytes that are no UTF-8, in a line of their own and inside a reply', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'garbage')
  const detail = await settled(bridge, sessionId)
  expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  // The bytes inside the reply's text become the replacement character; nothing after them is lost or shifted.
  expect(assistantText(detail)).toBe('bad \uFFFD( bytes still fine')
  expect(assistants(detail)).toHaveLength(1)
  expect(systemText(detail)).toBe('')
  // The same process takes the next turn.
  await fixture.prompt(bridge, sessionId, 'echo after')
  expect(assistantText(await settled(bridge, sessionId))).toContain('echo: echo after')
  expect((await fixture.log()).filter(entry => entry.event === 'start')).toHaveLength(1)
})

it('takes the first answer to a request and drops a second one for the same ID', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_DUPLICATE_REPLY: 'session/prompt' })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'echo one')
  const first = await settled(bridge, sessionId)
  expect(first.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  // The second answer to the first turn is read before the second turn has any of its own: that turn still runs to
  // its end, and its own second answer ends nothing either.
  await fixture.prompt(bridge, sessionId, 'count 5')
  const second = await settled(bridge, sessionId)
  expect(second.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(assistants(second).map(message => message.text)).toEqual(['echo: echo one', '0 1 2 3 4 '])
  expect(systemText(second)).toBe('')
  expect(second.messages.filter(message => message.role === 'user')).toHaveLength(2)
})

it('closes the approval of an agent that died after asking, and says the process exited', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'ask-die')
  const detail = await settled(bridge, sessionId)
  expect(detail.summary).toMatchObject({ status: 'failed', runOutcome: 'interrupted', runEnd: { reason: 'process-exited' } })
  // Nothing is left to answer, in the session or in the list of everything waiting.
  expect(detail.approvals).toEqual([])
  expect(bridge.approvals()).toEqual([])
  const call = detail.messages.find(message => message.id === 'tool:1:call_1')!
  expect(call.state).not.toBe('awaiting-approval')
  expect(call).toMatchObject({ state: 'cancelled', tool: { decision: { outcome: 'cancelled' } } })
  expect(systemText(detail)).toContain('进程意外退出')
  expect(systemText(detail)).toContain('本轮失败')
})

it('ends an agent that stopped reading once what it left unread passes the limit, and says why', async () => {
  // The real limit is 64 MiB; the rest is the same path.
  setWriteQueueLimit(32 * 1024)
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'deaf')
  const detail = await settled(bridge, sessionId)
  expect(detail.summary).toMatchObject({ status: 'failed', runOutcome: 'interrupted', runEnd: { reason: 'process-exited' } })
  expect(systemText(detail)).toContain('不再读取 Latch 发给它的消息，进程已被结束；本轮失败')
  expect(systemText(detail)).not.toContain('意外退出')
  expect(assistantText(detail)).toBe('not listening')
  const { pid } = (await fixture.log()).find(entry => entry.event === 'start')!
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 3_000, interval: 10 })
})

it('keeps ten thousand small pieces of one reply whole and in order, in a few writes of the session', { timeout: 30_000 }, async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const first = await fixture.start(bridge, 'echo warm')
  await settled(bridge, first)
  const store = (bridge as unknown as { store: { commit(...args: unknown[]): Promise<number> } }).store
  const writes = vi.spyOn(store, 'commit')
  const began = performance.now()
  await fixture.prompt(bridge, first, 'burst 10000')
  const detail = await settled(bridge, first, 20_000)
  const elapsed = performance.now() - began
  const count = writes.mock.calls.length
  writes.mockRestore()
  expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  const reply = assistants(detail).at(-1)!
  expect(assistants(detail)).toHaveLength(2)
  expect(reply.text).toBe(Array.from({ length: 10_000 }, (_, index) => `${index} `).join(''))
  // Writes follow the clock (one per 150 ms of ordinary changes), never the number of pieces.
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThanOrEqual(Math.ceil(elapsed / 150) + 4)
})

it('ends on the last value of a setting the agent reported two thousand times in one turn', { timeout: 30_000 }, async () => {
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options' })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'echo first')
  const before = await settled(bridge, sessionId)
  const model = (detail: typeof before) => detail.config?.find(option => option.category === 'model')?.currentValue
  expect(model(before)).toBe('small')
  await fixture.prompt(bridge, sessionId, 'config-storm 2001')
  const detail = await settled(bridge, sessionId, 20_000)
  expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(model(detail)).toBe('large')
  expect(assistants(detail).at(-1)!.text).toBe('settled on large')
  // The reports are no part of the conversation: one more turn's rows and nothing else.
  expect(detail.messages.length - before.messages.length).toBe(2)
  // And the next turn runs on what the agent said last.
  await fixture.prompt(bridge, sessionId, 'echo again')
  const next = await settled(bridge, sessionId)
  expect(next.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(model(next)).toBe('large')
})
