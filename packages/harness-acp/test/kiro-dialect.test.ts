import { describe, expect, it, vi } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import { RequestTimeout } from '../src/wires/process.ts'
import { RPC, RpcError } from '../src/protocol.ts'
import { kiroDialect } from '../src/wires/dialects/kiro.ts'
import type { SteerInput } from '../src/wires/dialect.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const COMPACT = '_kiro/session/compact'
const STEER = '_session/steer'
const ALL = ['_kiro/session/context', COMPACT, STEER]
const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`

/** Kiro's fake, which announces `methods`. */
async function open(methods: string[] | undefined, env: Record<string, string> = {}) {
  const fixture = await fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_CAPS: 'resume',
      ...(methods ? { FAKE_ACP_CAPS_META: JSON.stringify({ kiro: { extensionMethods: methods, sessionSources: ['cli'] } }) } : {}),
      ...env,
    },
    {},
    { presetId: 'kiro' },
  )
  const bridge = await fixture.open()
  const received = async (...names: string[]) =>
    (await fixture.log()).filter(entry => entry.event === 'recv' && names.includes(entry.method ?? ''))
  return { ...fixture, bridge, received }
}
const listing = { FAKE_ACP_SETUP_COMMANDS: '1', FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'review', description: 'Review' }]) }
const answers = (value: Record<string, unknown>) => ({ FAKE_ACP_ANSWERS: JSON.stringify(value) })
const names = async (bridge: Bridge, id: string) => (await bridge.detail(id)).commands?.map(item => item.name)

describe('/compact', () => {
  it('is among Kiro’s commands and is run by its request, never as a prompt', async () => {
    const { bridge, start, prompt, received } = await open(ALL, { ...listing, ...answers({ [COMPACT]: { result: { success: true } } }) })
    const id = await start(bridge, 'echo hello')
    await settled(bridge, id)
    expect(await names(bridge, id)).toEqual(['compact', 'review'])
    await prompt(bridge, id, '/compact')
    expect((await settled(bridge, id)).summary.runOutcome).toBe('completed')
    expect((await received(COMPACT)).map(entry => entry.params)).toEqual([{ sessionId: expect.any(String) }])
    expect(await received('session/prompt')).toHaveLength(1)
  })

  it.each([
    ['Kiro says it did not', '/compact', { result: { success: false } }, 'Kiro 没有完成压缩。', 1],
    ['its answer says nothing', '/compact', { result: {} }, 'Kiro 没有完成压缩。', 1],
    ['words go with it, which the request has no place for', '/compact keep the plan', { result: { success: true } }, '请只写 /compact', 0],
  ])('fails, and reaches no model, where %s', async (_name, text, answer, said, sent) => {
    const { bridge, start, received } = await open(ALL, answers({ [COMPACT]: answer }))
    const detail = await settled(bridge, await start(bridge, text))
    expect(detail.summary.status).toBe('failed')
    expect(systemText(detail)).toContain(said)
    expect(await received(COMPACT)).toHaveLength(sent)
    expect(await received('session/prompt')).toEqual([])
  })

  it.each([
    ['says nothing of its methods', undefined],
    ['has another list', ['_kiro/session/context', 'kiro/session/compact']],
  ])('is not listed, and not sent, to a Kiro that %s', async (_name, methods) => {
    const { bridge, start, prompt, received } = await open(methods, listing)
    const id = await start(bridge, 'echo hello')
    await settled(bridge, id)
    expect(await names(bridge, id)).toEqual(['review'])
    await prompt(bridge, id, '/compact')
    const detail = await settled(bridge, id)
    expect(detail.summary.status).toBe('failed')
    expect(systemText(detail)).toContain('这个版本的 Kiro 没有提供压缩')
    expect(await received(COMPACT)).toEqual([])
    expect(await received('session/prompt')).toHaveLength(1)
  })

  it('that Kiro lists itself is sent as Kiro takes its commands', async () => {
    const own = { FAKE_ACP_SETUP_COMMANDS: '1', FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'compact', description: 'Kiro’s own' }]) }
    const { bridge, start, prompt, received } = await open(ALL, own)
    const id = await start(bridge, 'echo hello')
    await settled(bridge, id)
    expect((await bridge.detail(id)).commands).toEqual([{ name: 'compact', description: 'Kiro’s own' }])
    await prompt(bridge, id, '/compact keep the plan')
    await settled(bridge, id)
    expect(await received(COMPACT)).toEqual([])
    expect(await received('session/prompt')).toHaveLength(2)
  })
})

it('/compact with an attachment is refused, in whichever order they come, and a message about it is a message', () => {
  const made = kiroDialect(dialectIo())
  made.support({ agentCapabilities: { _meta: { kiro: { extensionMethods: ALL } } } })
  const command = (...prompt: unknown[]) => made.command!({ sessionId: 's', prompt })
  const text = { type: 'text', text: '/compact' }
  const image = { type: 'image', data: '', mimeType: 'image/png' }
  expect(command(text)).toMatchObject({ method: COMPACT, params: { sessionId: 's' } })
  expect(() => command(text, image)).toThrow('附件')
  expect(() => command(image, text)).toThrow('附件')
  expect(command({ type: 'text', text: 'what does /compact do?' }, image)).toBeUndefined()
  expect(command({ type: 'text', text: '/compactor' })).toBeUndefined()
})

describe('text added to a turn', () => {
  const said = (kind: string, messageId: string) => ({
    update: { sessionUpdate: 'session_info_update', _meta: { kiro: { kind, messageId } } },
  })
  const queues = answers({ [STEER]: { result: { queued: true, messageId: 'm1' } } })

  it('is sent as a message, and is part of the turn once Kiro gave it to its model', async () => {
    const { bridge, start, received } = await open(ALL, queues)
    const id = await start(
      bridge,
      steps(
        { say: 'one' },
        { await: STEER },
        said('steering_queued', 'm1'),
        { wait: 60 },
        said('steering_injected', 'm1'),
        { say: ' two' },
        { wait: 50 },
      ),
    )
    await until(bridge, id, detail => detail.liveText === 'one')
    expect(await bridge.steer!(id, 'use the other file', 'steer-1')).toBe('injected')
    const detail = await settled(bridge, id)
    expect((await received(STEER)).map(entry => entry.params)).toEqual([{ sessionId: expect.any(String), message: 'use the other file' }])
    expect(detail.messages.filter(item => item.role === 'user').map(item => item.text)).toContain('use the other file')
    expect(assistantText(detail)).toContain('two')
  })

  it('is not offered by a Kiro that does not announce it', async () => {
    const { bridge, start, received } = await open([COMPACT], queues)
    const id = await start(bridge, steps({ say: 'one' }, { wait: 300 }))
    await until(bridge, id, detail => detail.liveText === 'one')
    expect(await bridge.steer!(id, 'more', 'steer-2')).toBe('prompt-required')
    await settled(bridge, id)
    expect(await received(STEER)).toEqual([])
  })

  /** The dialect with a prompt running, and a request that `reply` answers. */
  function running(reply: () => Promise<unknown>) {
    const sent: unknown[] = []
    const made = kiroDialect(
      dialectIo({
        request(method, params) {
          sent.push([method, params])
          return reply()
        },
      }),
    )
    expect(made.support({ agentCapabilities: { _meta: { kiro: { extensionMethods: ALL } } } })).toEqual({ steer: true })
    made.prompt!({ sessionId: 's' })
    const says = (kind: string, messageId = 'm1') => made.observe!('session/update', { sessionId: 's', ...said(kind, messageId) })
    const deliveries: string[] = []
    const steer = (more: Partial<SteerInput> = {}) =>
      made.steer!({
        sessionId: 's',
        prompt: [{ type: 'text', text: 'more' }],
        timeoutMs: 40,
        delivery: state => void deliveries.push(state),
        ...more,
      })
    return { made, sent, says, steer, deliveries }
  }
  const taken = () => Promise.resolve({ queued: true, messageId: 'm1' })
  const soon = () => new Promise(resolve => setTimeout(resolve, 5))

  it.each([
    ['steering_injected', 'injected', 'consumed'],
    ['steering_cleared', 'promptRequired', 'not-delivered'],
  ])('%s: said before the answer, after it, or once it was called pending', async (kind, outcome, delivered) => {
    const before = running(async () => {
      before.says(kind)
      return taken()
    })
    expect(await before.steer()).toBe(outcome)

    const after = running(taken)
    const waits = after.steer()
    await soon()
    after.says(kind, 'another')
    after.says(kind)
    expect(await waits).toBe(outcome)
    expect(after.deliveries).toEqual([])

    const late = running(taken)
    expect(await late.steer()).toBe('injected')
    expect(late.deliveries).toEqual(['pending'])
    late.says(kind)
    late.says(kind)
    expect(late.deliveries).toEqual(['pending', delivered])
  })

  it('whose turn ends has a moment to be accounted for, and is not sent twice when nothing is said', async () => {
    const cleared = running(taken)
    const waits = cleared.steer({ timeoutMs: 5_000 })
    await soon()
    cleared.made.ended!('s')
    cleared.made.prompt!({ sessionId: 's' })
    cleared.says('steering_cleared')
    expect(await waits).toBe('promptRequired')

    const silent = running(taken)
    const never = silent.steer({ timeoutMs: 5_000 })
    await soon()
    silent.made.ended!('s')
    expect(await never).toBe('unknown')
    // The turn ended before the answer: the same.
    const crossed = running(async () => {
      crossed.made.ended!('s')
      return taken()
    })
    expect(await crossed.steer({ timeoutMs: 5_000 })).toBe('unknown')
  })

  it('is refused as a message of its own is due', async () => {
    expect(await running(() => Promise.resolve({ queued: false })).steer()).toBe('promptRequired')
    const idle = running(taken)
    idle.made.ended!('s')
    expect(await idle.steer()).toBe('promptRequired')
    expect(idle.sent).toEqual([])
    const crossed = running(async () => {
      crossed.made.ended!('s')
      throw new RpcError(RPC.internal, 'No active turn')
    })
    expect(await crossed.steer()).toBe('promptRequired')
  })

  it('that Kiro refuses, or does not answer, says so', async () => {
    await expect(running(() => Promise.reject(new RpcError(RPC.internal, 'no'))).steer()).rejects.toBeInstanceOf(RpcError)
    await expect(running(() => Promise.reject(new RequestTimeout(STEER))).steer()).rejects.toBeInstanceOf(RequestTimeout)
    expect(await running(() => Promise.resolve({ queued: true })).steer()).toBe('unknown')
    const picture = running(taken)
    await expect(picture.steer({ prompt: [{ type: 'image', data: '' }] })).rejects.toBeInstanceOf(RpcError)
    expect(picture.sent).toEqual([])
  })

  it('keeps nothing once it is settled', async () => {
    vi.useFakeTimers()
    try {
      const run = running(taken)
      const waits = run.steer()
      await vi.advanceTimersByTimeAsync(50)
      expect(await waits).toBe('injected')
      run.made.ended!('s')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(run.deliveries).toEqual(['pending', 'unknown'])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
