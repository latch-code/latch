import { describe, expect, it, onTestFinished } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import { RpcError } from '../src/protocol.ts'
import type { AcpDialectFactory, SteerInput } from '../src/wires/dialect.ts'
import { ForkRefused } from '../src/wires/types.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

type Fixture = Awaited<ReturnType<typeof fakeAgent>>

/** Grok's profile speaking this dialect, for this test only. */
function speaks(dialect: AcpDialectFactory | undefined): void {
  const { dialect: _own, ...grok } = HARNESS_PROFILES.get('grok')!
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  const before = profiles.get('grok')!
  profiles.set('grok', { ...grok, ...(dialect ? { dialect } : {}) })
  onTestFinished(() => void profiles.set('grok', before))
}

const fake = (env: Record<string, string> = {}) =>
  fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', ...env }, {}, { presetId: 'grok' })

const received = async (fixture: Fixture, method: string) =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && entry.method === method)
    .map(entry => entry.params as Record<string, unknown>)

const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
let requests = 0
const steer = (bridge: Bridge, id: string, text: string) => bridge.steer!(id, text, `dialect-${++requests}`)

/** A turn that waits for the dialect's `own/steer`, then says it. */
async function running(fixture: Fixture, bridge: Bridge) {
  const id = await fixture.start(bridge, steps({ say: 'working' }, { await: 'own/steer' }, { say: ' and done' }))
  await until(bridge, id, detail => detail.liveText?.includes('working') === true || assistantText(detail).includes('working'))
  return id
}

describe('adding to a turn in a harness’s own way', () => {
  it('sends what the dialect sends, and splits the turn where the harness took it', async () => {
    const asked: SteerInput[] = []
    speaks(io => ({
      support: () => ({ steer: true }),
      async steer(input) {
        asked.push(input)
        await io.request('own/steer', { sessionId: input.sessionId, text: (input.prompt[0] as { text: string }).text })
        return 'injected'
      },
    }))
    const fixture = await fake({ FAKE_ACP_ANSWERS: JSON.stringify({ 'own/steer': { result: { ok: true } } }) })
    const bridge = await fixture.open()
    const id = await running(fixture, bridge)
    expect((await bridge.detail(id)).steer).toBe(true)
    expect(await steer(bridge, id, 'also this')).toBe('injected')
    const detail = await settled(bridge, id)
    expect(detail.messages.filter(message => message.role === 'user').map(({ text, steered }) => [text, steered])).toEqual([
      [expect.stringContaining('steps'), undefined],
      ['also this', true],
    ])
    expect(await received(fixture, 'own/steer')).toEqual([expect.objectContaining({ text: 'also this' })])
    // ACP's own method for it is not sent to a harness that has none.
    expect(await received(fixture, '_session/steering')).toEqual([])
    expect(asked[0]!.timeoutMs).toBeGreaterThan(0)
  })

  it('leaves the text for a turn of its own when the harness did not take it, and says when it refused', async () => {
    const outcomes: Array<'promptRequired' | 'refuse'> = ['promptRequired', 'refuse']
    speaks(io => ({
      support: () => ({ steer: true }),
      async steer({ sessionId }) {
        const outcome = outcomes.shift()!
        if (outcome === 'refuse') {
          await io.request('own/steer', { sessionId })
          throw new RpcError(-32602, 'no such run')
        }
        return outcome
      },
    }))
    const fixture = await fake({ FAKE_ACP_ANSWERS: JSON.stringify({ 'own/steer': {} }) })
    const bridge = await fixture.open()
    const id = await running(fixture, bridge)
    expect(await steer(bridge, id, 'later')).toBe('prompt-required')
    await expect(steer(bridge, id, 'refused')).rejects.toMatchObject({ code: 'steer-failed' })
    expect((await settled(bridge, id)).messages.filter(message => message.steered)).toEqual([])
  })

  it('is offered only where this version of the harness has it', async () => {
    speaks(() => ({
      support: initialized => ((initialized as { newer?: true }).newer ? { steer: true } : {}),
      steer: async () => 'injected',
    }))
    const fixture = await fake()
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, steps({ say: 'working' }, { wait: 300 }))
    await until(bridge, id, detail => detail.summary.status === 'running')
    expect((await bridge.detail(id)).steer).toBeFalsy()
    expect(await steer(bridge, id, 'x')).toBe('prompt-required')
    await settled(bridge, id)
  })
})

describe('what a dialect hears and answers', () => {
  it('sees every notification and the end of each prompt, and answers the requests that are its own', async () => {
    const heard: string[] = []
    const ended: string[] = []
    speaks(() => ({
      support: () => ({}),
      observe(method) {
        heard.push(method)
        throw new Error('a dialect that fails does not keep the message from the session')
      },
      answer: method => (method === 'own/pull' ? Promise.resolve({ messages: ['one more'] }) : undefined),
      ended: sessionId => void ended.push(sessionId),
    }))
    const fixture = await fake()
    const bridge = await fixture.open()
    const id = await fixture.start(
      bridge,
      steps({ request: { method: 'own/pull', params: { sessionId: '$SESSION' } } }, { request: { method: 'other/pull', params: {} } }),
    )
    const detail = await settled(bridge, id)
    expect(assistantText(detail)).toContain('{"messages":["one more"]}')
    expect(assistantText(detail)).toContain('-32601')
    expect(heard).toContain('session/update')
    const [prompt] = await received(fixture, 'session/prompt')
    expect(ended).toEqual([prompt!.sessionId])
  })
})

describe('a subagent that goes on after its turn', () => {
  const KID = '$SESSION:kid'
  const does = (update: Record<string, unknown>) => ({ notify: { method: 'session/update', params: { sessionId: KID, update } } })
  const is = (state: Record<string, unknown>) => ({
    update: { sessionUpdate: 'subagent_update', sessionId: KID, title: 'Runner', async: true, state },
  })
  const toolCall = { toolCallId: 'k1', title: 'npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } }
  const options = [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ]
  const asks = { quiet: true, request: { method: 'session/request_permission', params: { sessionId: KID, toolCall, options } } }

  /** Its turn is over, and the person has allowed what it asked since. */
  async function allowed() {
    const working = new Set<string>()
    speaks(() => ({
      support: () => ({}),
      observe(_method, params) {
        const { update } = params as { update?: { sessionId?: string; state?: { state?: string } } }
        if (update?.state?.state === 'running') working.add(update.sessionId!)
        else if (update?.state) working.delete(update.sessionId!)
        return false
      },
      activeSubagent: sessionId => working.has(sessionId),
    }))
    const fixture = await fake()
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, steps(is({ state: 'running' }), { say: 'It goes on.' }, { later: [asks], after: 10 }))
    const [asked] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
    expect(asked).toMatchObject({ subagent: 'Runner' })
    expect(await bridge.decide(asked!.id, 'allow')).toBe(true)
    const step = async () => {
      const { subagent } = (await bridge.detail(id)).messages.find(message => message.subagent)!
      return [subagent!.status, subagent!.steps[0]!.state, subagent!.steps[0]!.text]
    }
    return { fixture, bridge, id, step }
  }

  it('says itself how a call the person allowed went', async () => {
    const { fixture, bridge, id, step } = await allowed()
    expect(await step()).toEqual(['running', 'queued', expect.any(String)])
    const content = [{ type: 'content', content: { type: 'text', text: '3 passing' } }]
    const passed = does({ sessionUpdate: 'tool_call_update', toolCallId: 'k1', status: 'completed', content })
    await fixture.prompt(bridge, id, steps(passed, is({ state: 'idle', stopReason: 'end_turn' })))
    await settled(bridge, id)
    expect(await step()).toEqual(['done', 'completed', '3 passing'])
  })

  it('leaves a call unknown that it never spoke of again, whether it ended or its process did', async () => {
    const ended = await allowed()
    await ended.fixture.prompt(ended.bridge, ended.id, steps(is({ state: 'idle', stopReason: 'end_turn' })))
    await settled(ended.bridge, ended.id)
    expect(await ended.step()).toEqual(['done', 'failed', expect.stringContaining('TOOL_OUTCOME_UNKNOWN')])

    const { fixture, bridge, id } = await allowed()
    await bridge.close()
    const { subagent } = (await (await fixture.open()).detail(id)).messages.find(message => message.subagent)!
    expect(subagent).toMatchObject({ status: 'unknown', steps: [{ state: 'failed' }] })
  })
})

describe('forking a harness’s own record', () => {
  const PREFIX = 'RECORD OF THE SOURCE\n'

  /** A session of two turns, forked after one of them with this first message. */
  async function forked(fixture: Fixture, turn: 0 | 1) {
    const bridge = await fixture.open()
    const source = await fixture.start(bridge, 'one')
    await settled(bridge, source)
    await fixture.prompt(bridge, source, 'two')
    const replies = (await settled(bridge, source)).messages.filter(message => message.role === 'assistant')
    const id = await fixture.start(bridge, `${PREFIX}recall`, {
      fork: { taskId: source, upToMessageId: replies[turn]!.id, prefixLength: PREFIX.length },
    })
    return { detail: await settled(bridge, id), prompts: await received(fixture, 'session/prompt') }
  }
  const sent = (prompt: Record<string, unknown>) => (prompt.prompt as Array<{ text: string }>).map(block => block.text).join('')

  it('uses ACP’s own fork at the end of the session, and the text record anywhere before it', async () => {
    speaks(undefined)
    const end = await forked(await fake({ FAKE_ACP_CAPS: 'resume,fork' }), 1)
    expect(assistantText(end.detail)).toContain('recall: 2 earlier')
    expect(sent(end.prompts.at(-1)!)).toBe('recall')
    expect(end.detail.messages[0]).toMatchObject({ role: 'user', nativeFork: true })

    const middle = await fake({ FAKE_ACP_CAPS: 'resume,fork' })
    const before = await forked(middle, 0)
    expect(await received(middle, 'session/fork')).toEqual([])
    expect(sent(before.prompts.at(-1)!)).toContain(PREFIX)
    expect(systemText(before.detail)).toContain('它只能从会话末尾分叉')
  })

  it('leaves the rest to the text record: an agent that refuses, and one that never offered it', async () => {
    speaks(undefined)
    const refuses = await fake({ FAKE_ACP_CAPS_FILE: '/dev/null', FAKE_ACP_ANSWERS: '{}' })
    const { detail, prompts } = await forked(refuses, 1)
    expect(sent(prompts.at(-1)!)).toContain(PREFIX)
    expect(systemText(detail)).toContain('它不能分叉自己的会话')
  })

  it('uses the harness’s own method wherever it can fork', async () => {
    const asked: Array<Record<string, unknown>> = []
    let refuse = false
    speaks(io => ({
      support: () => ({ fork: true }),
      async fork(params) {
        asked.push(params)
        if (refuse) throw new ForkRefused('no turn there')
        const { sessionId, cwd, mcpServers } = params
        return io.request('session/fork', { sessionId, cwd, mcpServers })
      },
    }))
    const taken = await forked(await fake({ FAKE_ACP_CAPS: 'resume,fork' }), 0)
    expect(asked[0]).toMatchObject({ through: expect.any(String), before: expect.any(String) })
    expect(asked[0]).not.toHaveProperty('whole')
    expect(sent(taken.prompts.at(-1)!)).toBe('recall')
    refuse = true
    const left = await forked(await fake({ FAKE_ACP_CAPS: 'resume,fork' }), 1)
    expect(asked[1]).toMatchObject({ whole: true })
    expect(systemText(left.detail)).toContain('no turn there')
  })
})
