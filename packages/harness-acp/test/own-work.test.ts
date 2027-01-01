import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import type { AcpDialect, AcpDialectFactory, DialectIo } from '../src/wires/dialect.ts'
import { OwnWork } from '../src/wires/own-work.ts'
import { RpcError } from '../src/protocol.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const SESSION = '$SESSION'
const begin = { notify: { method: 'own/begin', params: { sessionId: SESSION } } }
const end = { notify: { method: 'own/end', params: { sessionId: SESSION, stopReason: 'end_turn' } } }
/** A turn that says `ok`; after it is answered the agent does `later`. */
const then = (later: unknown[], after = 30) => `steps ${JSON.stringify([{ say: 'ok' }, { later, after }])}`

/** Grok's profile with a harness's own notifications around the turns it begins itself, for this test only. */
function speaks(more: (io: DialectIo) => Partial<AcpDialect> = () => ({})) {
  const answers: boolean[] = []
  const dialect: AcpDialectFactory = io => {
    const base: AcpDialect = {
      support: () => ({}),
      observe(method, params) {
        const { sessionId, stopReason } = params as { sessionId: string; stopReason?: string }
        if (method === 'own/begin') void io.beginTurn(sessionId, 'timer').then(taken => answers.push(taken))
        if (method === 'own/end') io.endTurn(sessionId, { stopReason })
      },
    }
    return Object.defineProperties(base, Object.getOwnPropertyDescriptors(more(io))) as AcpDialect
  }
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  const before = profiles.get('grok')!
  profiles.set('grok', { ...before, dialect })
  onTestFinished(() => void profiles.set('grok', before))
  return answers
}

async function open(env: Record<string, string> = {}, options: Parameters<typeof fakeAgent>[1] = {}) {
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', ...env }, options, { presetId: 'grok' })
  const bridge = await fixture.open()
  const received = async () =>
    (await fixture.log())
      .filter(entry => entry.event === 'recv' && (entry.method === 'session/cancel' || entry.method === 'session/prompt'))
      .map(entry => entry.method)
  return { ...fixture, bridge, received }
}
const OWN = { ownTurns: true } as const
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
const opened = (bridge: Bridge, id: string) =>
  until(bridge, id, detail => detail.summary.status !== 'running' && detail.messages.some(message => message.ownTurn !== undefined))

describe('a turn a harness begins by itself over ACP', () => {
  it('is a turn of the session, begun and ended where the harness says so', async () => {
    const answers = speaks()
    const { bridge, start, received } = await open()
    const id = await start(bridge, then([begin, { say: 'by itself' }, end]), OWN)
    const detail = await opened(bridge, id)
    expect(answers).toEqual([true])
    const row = detail.messages.findIndex(message => message.ownTurn)
    expect(detail.messages[row]!.ownTurn).toMatchObject({ cause: 'timer' })
    expect(detail.messages.slice(row + 1).map(message => message.text)).toEqual(['by itself'])
    expect(await received()).toEqual(['session/prompt'])
  })

  it('is stopped when Latch does not take it, says nothing more, and a prompt waits for its end', async () => {
    const answers = speaks()
    const { bridge, start, prompt, received } = await open()
    // No person's own message came before it. It says something, is cancelled, and says more before it ends.
    const later = [begin, { say: 'one' }, { wait: 5_000 }]
    const id = await start(bridge, then(later))
    await settled(bridge, id)
    await vi.waitFor(async () => expect(await received()).toEqual(['session/prompt', 'session/cancel']))
    expect(answers).toEqual([false])
    // The scripted steps stop with the cancel, so its end is sent by the next prompt's own steps.
    await prompt(bridge, id, `steps ${JSON.stringify([{ say: 'two' }])}`)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await received()).toEqual(['session/prompt', 'session/cancel'])
    expect((await bridge.detail(id)).summary.status).toBe('running')
    await bridge.cancel(id)
    const detail = await settled(bridge, id)
    // Stopped while it waited, the prompt was never sent.
    expect((await received()).filter(method => method === 'session/prompt')).toHaveLength(1)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(assistantText(detail)).toBe('ok')
  })

  it('belongs to the prompt that is running', async () => {
    const answers = speaks()
    const { bridge, start, received } = await open()
    const id = await start(bridge, `steps ${JSON.stringify([begin, { say: 'inside' }, end, { say: ' the turn' }])}`, OWN)
    const detail = await settled(bridge, id)
    expect(answers).toEqual([false])
    expect(assistantText(detail)).toBe('inside the turn')
    expect(detail.messages.some(message => message.ownTurn)).toBe(false)
    expect(await received()).toEqual(['session/prompt'])
  })

  it('is offered after the prompt before it, though it begins in the same read as the answer', async () => {
    const answers = speaks()
    const { bridge, start } = await open()
    const id = await start(bridge, then([begin, { say: 'at once' }, end], 0), OWN)
    const detail = await opened(bridge, id)
    expect(answers).toEqual([true])
    expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['ok', 'at once'])
  })

  it('takes its process with it when Latch does not take it and the agent does not end it', async () => {
    speaks()
    const { bridge, start, prompt, received, log } = await open()
    const id = await start(bridge, 'echo first')
    await settled(bridge, id)
    const pid = Number((await log()).at(-1)!.pid)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    await prompt(bridge, id, then([begin, { say: 'one' }, { wait: 60_000 }]))
    await vi.waitFor(async () => expect(await received()).toEqual(['session/prompt', 'session/prompt', 'session/cancel']))
    await vi.advanceTimersByTimeAsync(9_000)
    expect(alive(pid)).toBe(true)
    await vi.advanceTimersByTimeAsync(1_500)
    await vi.waitFor(() => expect(alive(pid)).toBe(false))
    vi.useRealTimers()
    // The next message goes to a new one.
    await prompt(bridge, id, 'echo next')
    expect(assistantText(await settled(bridge, id))).toContain('next')
  })

  it('that the harness asks for first is neither begun nor stopped when it is refused', async () => {
    speaks(io => ({
      observe: () => {},
      answer: (method, params) =>
        method === 'own/ask'
          ? io.beginTurn((params as { sessionId: string }).sessionId, 'background', { asked: true }).then(accepted => ({ accepted }))
          : undefined,
    }))
    const { bridge, start, prompt, received, log } = await open()
    const ask = { request: { method: 'own/ask', params: { sessionId: SESSION } } }
    const id = await start(bridge, then([ask]))
    const answered = async () =>
      (await log()).filter(entry => entry.event === 'recv' && entry.result !== undefined).map(entry => entry.result)
    await vi.waitFor(async () => expect(await answered()).toEqual([{ accepted: false }]))
    await prompt(bridge, id, 'echo next')
    await settled(bridge, id)
    expect(await received()).toEqual(['session/prompt', 'session/prompt'])
  })

  it('on a session that Latch did not open is left alone', async () => {
    const answers = speaks()
    const { bridge, start, received } = await open()
    const id = await start(bridge, then([{ notify: { method: 'own/begin', params: { sessionId: 'a-subagent' } } }]), OWN)
    await settled(bridge, id)
    await vi.waitFor(() => expect(answers).toEqual([false]))
    expect(await received()).toEqual(['session/prompt'])
  })

  it('may still come while the harness works on, so its process is kept', async () => {
    let working = true
    speaks(() => ({
      get working() {
        return working
      },
    }))
    const { bridge, start, log } = await open({}, { idleMs: 40 })
    const id = await start(bridge, 'echo hello', OWN)
    await settled(bridge, id)
    const over = async () => (await log()).some(entry => entry.event === 'exit' || entry.event === 'signal')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(await over()).toBe(false)
    working = false
    await bridge.prompt(id, 'echo again', 'own-work-idle')
    await settled(bridge, id)
    await vi.waitFor(async () => expect(await over()).toBe(true), { timeout: 5_000 })
  })
})

describe('what an agent asks while no turn runs', () => {
  const ask = (toolCallId: string) => ({
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: SESSION,
        toolCall: { toolCallId, title: `Run ${toolCallId}`, kind: 'execute', status: 'pending' },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    },
  })
  const call = (toolCallId: string, status: string) => ({ update: { sessionUpdate: 'tool_call_update', toolCallId, status } })
  const answers = async (log: Awaited<ReturnType<typeof open>>['log']) =>
    (await log()).filter(entry => entry.event === 'recv' && entry.result !== undefined).map(entry => entry.result)
  const asked = (bridge: Bridge, id: string, count = 1) => until(bridge, id, detail => detail.approvals.length === count)

  it('is a turn of the session, which lasts as long as the call it was allowed', async () => {
    speaks()
    const { bridge, start, log, received } = await open()
    const id = await start(bridge, then([ask('c1'), call('c1', 'in_progress'), { wait: 150 }, call('c1', 'completed')]), OWN)
    const waiting = await asked(bridge, id)
    expect(waiting.summary.status).toBe('waiting-approval')
    expect(waiting.messages.find(message => message.ownTurn)!.ownTurn).toMatchObject({ cause: 'other' })
    await bridge.decide(waiting.approvals[0]!.id, 'allow')
    await new Promise(resolve => setTimeout(resolve, 60))
    expect((await bridge.detail(id)).summary.status).toBe('running')
    const detail = await opened(bridge, id)
    expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
    expect(detail.summary.runEnd).toBeUndefined()
    expect(detail.messages.find(message => message.tool?.title === 'Run c1')).toMatchObject({ state: 'completed' })
    await vi.waitFor(async () => expect(await answers(log)).toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }]))
    expect(await received()).toEqual(['session/prompt'])
  })

  it('is over with the answer when nothing is allowed, and two at once are one turn', async () => {
    speaks()
    const { bridge, start, log } = await open()
    const id = await start(bridge, then([{ later: [ask('c1')], after: 0 }, ask('c2')]), OWN)
    const [first, second] = (await asked(bridge, id, 2)).approvals
    await bridge.decide(first!.id, 'reject')
    expect((await bridge.detail(id)).summary.status).toBe('waiting-approval')
    await bridge.decide(second!.id, 'reject')
    const detail = await opened(bridge, id)
    expect(detail.summary.runOutcome).toBe('completed')
    expect(detail.messages.filter(message => message.ownTurn)).toHaveLength(1)
    await vi.waitFor(async () =>
      expect(await answers(log)).toEqual([
        { outcome: { outcome: 'selected', optionId: 'no' } },
        { outcome: { outcome: 'selected', optionId: 'no' } },
      ]),
    )
  })

  it('may be a question of ACP’s', async () => {
    speaks()
    const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume' }, {}, { presetId: 'grok' })
    const bridge = await fixture.open({
      askUser: async () => ({
        text: JSON.stringify({
          kind: 'latch.question-result',
          requestId: 'r',
          answers: [{ questionId: 'q0', label: '', optionIds: ['o1'], choices: [] }],
        }),
      }),
    })
    const requestedSchema = { type: 'object', properties: { how: { type: 'string', enum: ['fast', 'careful'] } }, required: ['how'] }
    const question = {
      request: { method: 'elicitation/create', params: { mode: 'form', sessionId: SESSION, message: 'How?', requestedSchema } },
    }
    const id = await fixture.start(bridge, then([question]), OWN)
    expect((await opened(bridge, id)).summary.runOutcome).toBe('completed')
    await vi.waitFor(async () => expect(await answers(fixture.log)).toEqual([{ action: 'accept', content: { how: 'careful' } }]))
  })

  it('is answered for nobody where Latch takes no such turn, and nothing is stopped for it', async () => {
    speaks()
    const { bridge, start, prompt, log, received } = await open()
    const id = await start(bridge, then([ask('c1')]))
    await vi.waitFor(async () => expect(await answers(log)).toEqual([{ outcome: { outcome: 'cancelled' } }]))
    const detail = await bridge.detail(id)
    expect(detail.messages.some(message => message.ownTurn)).toBe(false)
    expect(detail.summary.status).toBe('idle')
    await prompt(bridge, id, 'echo next')
    await settled(bridge, id)
    expect(await received()).toEqual(['session/prompt', 'session/prompt'])
  })

  it('ends with a stop, and asks nobody after it', async () => {
    speaks()
    const { bridge, start, log, received } = await open()
    const id = await start(bridge, then([ask('c1'), ask('c2')]), OWN)
    await asked(bridge, id)
    await bridge.cancel(id)
    const detail = await opened(bridge, id)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(systemText(detail)).not.toContain('已请求取消')
    expect(await received()).toEqual(['session/prompt', 'session/cancel'])
    await vi.waitFor(async () => expect(await answers(log)).toEqual([{ outcome: { outcome: 'cancelled' } }]))
    expect((await bridge.detail(id)).approvals).toEqual([])
  })

  it('is part of a turn the harness then begins, which ends where the harness says', async () => {
    const answered = speaks()
    const { bridge, start } = await open()
    const id = await start(bridge, then([begin, ask('c1'), { say: 'by itself' }, { wait: 60 }, end]), OWN)
    await bridge.decide((await asked(bridge, id)).approvals[0]!.id, 'reject')
    const detail = await opened(bridge, id)
    expect(answered).toEqual([true])
    expect(detail.messages.filter(message => message.ownTurn).map(message => message.ownTurn!.cause)).toEqual(['timer'])
    expect(assistantText(detail)).toContain('by itself')
  })

  describe('and what comes of it', () => {
    afterEach(() => void vi.useRealTimers())
    const params = {
      sessionId: 's',
      toolCall: { toolCallId: 'c1' },
      options: [{ optionId: 'yes', kind: 'allow_once' }],
    }
    const allowed = { outcome: { outcome: 'selected', optionId: 'yes' } }
    const question = { ask: async () => allowed as unknown, nobody: 'nobody', subagent: false }
    function work(takes = true) {
      vi.useFakeTimers()
      const ends: unknown[] = []
      const own = new OwnWork(
        (_sessionId, turn) => {
          void turn.done.then(result => ends.push(result))
          return Promise.resolve(takes)
        },
        () => ends.push('stopped'),
        () => ends.push('abandoned'),
      )
      const heard = (status?: string) => own.heard('session/update', { sessionId: 's', update: { toolCallId: 'c1', status } })
      return { own, ends, heard }
    }

    it('waits for the last word of a call it was allowed, and not for ever', async () => {
      const { own, ends, heard } = work()
      await own.asking('s', params, question)
      await vi.advanceTimersByTimeAsync(100_000)
      heard()
      heard('in_progress')
      await vi.advanceTimersByTimeAsync(119_000)
      expect(ends).toEqual([])
      expect(own.running).toBe(true)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(ends).toEqual([{ stopReason: 'end_turn' }])
      heard('completed')
      expect(own.running).toBe(false)
    })

    it('leaves the end to the harness once it goes on by itself', async () => {
      const { own, ends, heard } = work()
      await own.asking('s', params, question)
      await expect(own.begin('s', 'background')).resolves.toBe(true)
      heard('completed')
      await vi.advanceTimersByTimeAsync(600_000)
      expect(ends).toEqual([])
      own.end('s', { stopReason: 'end_turn' })
      await vi.advanceTimersByTimeAsync(0)
      expect(ends).toHaveLength(1)
    })

    it('opens no turn for a subagent, and a turn that a question opened does not wait for it', async () => {
      const { own, ends } = work()
      const ofSubagent = { ...question, subagent: true }
      expect(await own.asking('s', params, ofSubagent)).toBe(allowed)
      expect(own.running).toBe(false)
      let answer!: (value: unknown) => void
      const asked = own.asking('s', params, { ...question, ask: () => new Promise(resolve => (answer = resolve)) })
      void own.asking('s', params, { ...ofSubagent, ask: () => new Promise(() => {}) })
      answer({ outcome: { outcome: 'cancelled' } })
      await asked
      await vi.advanceTimersByTimeAsync(0)
      expect(ends).toEqual([{ stopReason: 'cancelled' }])
    })

    it('is asked of nobody in a turn that Latch does not take, nor what its subagents ask', async () => {
      for (const subagent of [false, true]) {
        const { own } = work(false)
        const taken = own.begin('s', 'background')
        // Before that is known, and after.
        const early = own.asking('s', params, { ...question, subagent })
        expect(await taken).toBe(false)
        expect([await early, await own.asking('s', params, { ...question, subagent })]).toEqual(['nobody', 'nobody'])
      }
      const { own } = work()
      void own.begin('s', 'background')
      expect(await own.asking('s', params, question)).toBe(allowed)
      expect(await own.asking('s', params, question)).toBe(allowed)
    })
  })
})

describe('a turn the harness goes on with after its answer', () => {
  it('stays the same turn until the dialect says it is over, and takes the harness’s next turns in', async () => {
    let release: ((result: unknown) => void) | undefined
    const ended: string[] = []
    const answers = speaks(io => ({
      goesOn: () => new Promise(resolve => (release = resolve)),
      observe(method, params) {
        const { sessionId, stopReason } = params as { sessionId: string; stopReason?: string }
        if (method === 'own/begin') void io.beginTurn(sessionId, 'goal').then(taken => answers.push(taken))
        if (method === 'own/end') release?.({ stopReason })
      },
      ended: sessionId => void ended.push(sessionId),
    }))
    const { bridge, start, received } = await open()
    const id = await start(bridge, then([begin, { say: ' and more' }, { wait: 60 }, end], 60), OWN)
    await until(bridge, id, detail => assistantText(detail).includes('and more') || detail.liveText?.includes('and more') === true)
    expect((await bridge.detail(id)).summary.status).toBe('running')
    expect(ended).toEqual([])
    const detail = await settled(bridge, id)
    expect(assistantText(detail)).toBe('ok and more')
    expect(detail.messages.filter(message => message.ownTurn || message.role === 'user')).toHaveLength(1)
    expect(answers).toEqual([false])
    expect(ended).toHaveLength(1)
    // It was the prompt's own turn, so nothing of it was stopped.
    expect(await received()).toEqual(['session/prompt'])
  })

  it('can be stopped, also when the harness says nothing more', async () => {
    speaks(() => ({ goesOn: () => new Promise(() => {}) }))
    const { bridge, start, received } = await open()
    const id = await start(bridge, then([]), OWN)
    await until(bridge, id, detail => detail.liveText === 'ok' || assistantText(detail) === 'ok')
    await bridge.cancel(id)
    expect((await settled(bridge, id)).summary).toMatchObject({ runOutcome: 'interrupted' })
    expect(await received()).toEqual(['session/prompt', 'session/cancel'])
  })
})

describe('what a dialect adds to ACP’s own requests', () => {
  it('goes with the handshake and with each prompt, and it hears when a prompt is over', async () => {
    const heard: string[] = []
    speaks(() => ({
      initialize: params => ({ ...params, _meta: { heartbeat: true } }),
      prompt(params) {
        heard.push('sent')
        return { ...params, _meta: { promptId: 'latch-1' } }
      },
      observe: (_method, params) => {
        if ((params as { own?: true }).own) heard.push('next')
      },
      ended: () => void heard.push('over'),
    }))
    const { bridge, start, log } = await open()
    await settled(bridge, await start(bridge, then([{ notify: { method: 'own/next', params: { own: true } } }], 0)))
    await vi.waitFor(() => expect(heard).toEqual(['sent', 'over', 'next']))
    const sent = async (method: string) =>
      (await log()).find(entry => entry.event === 'recv' && entry.method === method)!.params as Record<string, unknown>
    expect(await sent('initialize')).toMatchObject({ protocolVersion: 1, _meta: { heartbeat: true } })
    expect(await sent('session/prompt')).toMatchObject({ _meta: { promptId: 'latch-1' } })
  })
})

describe('a command the harness runs by a request of its own', () => {
  const runs = (): Partial<AcpDialect> => ({
    command({ sessionId, prompt }) {
      const [first] = prompt as Array<{ text?: string }>
      if (first?.text === '/never') throw new RpcError(-32602, 'Not in this version.')
      if (first?.text !== '/compact') return undefined
      return {
        method: 'own/compact',
        params: { sessionId },
        result(answer) {
          if ((answer as { success?: boolean }).success !== true) throw new RpcError(-32603, 'It could not.')
          return { stopReason: 'end_turn' }
        },
      }
    },
  })

  it.each([
    [true, 'idle'],
    [false, 'failed'],
  ])('is sent as that request, whose answer (%s) ends the turn', async (success, status) => {
    speaks(runs)
    const { bridge, start, log } = await open({ FAKE_ACP_ANSWERS: JSON.stringify({ 'own/compact': { result: { success } } }) })
    const id = await start(bridge, '/compact')
    expect((await settled(bridge, id)).summary.status).toBe(status)
    const methods = (await log()).filter(entry => entry.event === 'recv').map(entry => entry.method)
    expect(methods).toContain('own/compact')
    expect(methods).not.toContain('session/prompt')
  })

  it('fails without reaching the model where this version has no such request', async () => {
    speaks(runs)
    const { bridge, start, received } = await open()
    const detail = await settled(bridge, await start(bridge, '/never'))
    expect(detail.summary.status).toBe('failed')
    expect(systemText(detail)).toContain('Not in this version.')
    expect(await received()).toEqual([])
  })
})

describe('what a dialect deals with itself', () => {
  it('goes no further, and what it reports instead is hidden with a turn that is not shown', async () => {
    speaks(io => ({
      observe(method, params) {
        const { sessionId, stopReason } = params as { sessionId: string; stopReason?: string }
        const says = (text: string) =>
          io.report('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
        if (method === 'own/begin') void io.beginTurn(sessionId, 'timer')
        if (method === 'own/end') io.endTurn(sessionId, { stopReason })
        if (method !== 'own/said') return false
        says(' translated')
        return true
      },
    }))
    const said = { notify: { method: 'own/said', params: { sessionId: SESSION } } }
    const { bridge, start } = await open()
    // Started without `OWN`: the turn it begins is not taken.
    const id = await start(bridge, `steps ${JSON.stringify([{ say: 'ok' }, said, { later: [begin, { wait: 50 }, said, end], after: 30 }])}`)
    const detail = await settled(bridge, id)
    expect(assistantText(detail)).toBe('ok translated')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(assistantText(await bridge.detail(id))).toBe('ok translated')
    expect(systemText(detail)).not.toContain('own/said')
  })
})

describe('an error that says nobody is signed in', () => {
  it('leads to the login, whatever code the harness gives it', async () => {
    const answers = async (notSignedIn: HarnessProfile['notSignedIn']) => {
      const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
      const before = profiles.get('grok')!
      profiles.set('grok', { ...before, ...(notSignedIn ? { notSignedIn } : {}) })
      onTestFinished(() => void profiles.set('grok', before))
      const { bridge, start } = await open({
        FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'fails', description: 'x' }]),
        FAKE_ACP_COMMAND_STEPS: JSON.stringify({ fails: [{ error: { code: -32603, message: 'no key', data: 'route' } }] }),
      })
      const { runOutcome, runEnd } = (await settled(bridge, await start(bridge, '/fails'))).summary
      return [runOutcome, runEnd?.reason]
    }
    expect(await answers(undefined)).toEqual(['failed', undefined])
    expect(await answers(({ message, data }) => message === 'no key' && data === 'route')).toEqual(['failed', 'login-required'])
  })
})

describe('the order of prompts and turns nobody asked for', () => {
  afterEach(() => void vi.useRealTimers())
  function work(take: () => Promise<boolean> = async () => false) {
    const cancelled: string[] = []
    const abandon = vi.fn()
    const own = new OwnWork(take, sessionId => void cancelled.push(sessionId), abandon)
    return { own, cancelled, abandon }
  }

  it('sends a waiting prompt first when another one begins in the same read', async () => {
    const offer = vi.fn(async () => false)
    const { own, cancelled } = work(offer)
    await own.begin('s', 'timer')
    const over = own.over('s')
    own.end('s', { stopReason: 'cancelled' })
    void own.begin('s', 'timer')
    const sent = vi.fn()
    void over.then(sent)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(offer).toHaveBeenCalledTimes(1)
    expect(cancelled).toEqual(['s', 's'])
    expect(sent).not.toHaveBeenCalled()
    own.end('s', undefined)
    expect(await over).toBe(true)
  })

  it('gives up on a refused turn that never ends, and shows what it says from then on', async () => {
    vi.useFakeTimers()
    const { own, abandon } = work()
    await own.begin('s', 'timer')
    const said = ['session/update', { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk' } }] as const
    expect(own.hides(...said)).toBe(true)
    // What the session costs and offers is not the turn's to say.
    expect(own.hides('session/update', { sessionId: 's', update: { sessionUpdate: 'usage_update' } })).toBe(false)
    const over = own.over('s')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await over).toBe(true)
    expect(own.hides(...said)).toBe(false)
    expect(own.running).toBe(false)
    // The prompt has what is left of it.
    expect(abandon).not.toHaveBeenCalled()
  })

  it('ends the process of a refused turn that goes on with no prompt to show it, and of no other', async () => {
    vi.useFakeTimers()
    const { own, abandon } = work()
    await own.begin('s', 'timer')
    await vi.advanceTimersByTimeAsync(9_000)
    own.end('s', undefined)
    await own.begin('s', 'timer')
    await vi.advanceTimersByTimeAsync(9_000)
    expect(abandon).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(abandon).toHaveBeenCalledTimes(1)
  })

  it('settles a turn with what ended it, also when that came before the answer', async () => {
    let answer!: (taken: boolean) => void
    const ends: Array<Promise<unknown>> = []
    const own = new OwnWork(
      (_sessionId, turn) => {
        ends.push(turn.done)
        return new Promise(resolve => (answer = resolve))
      },
      () => {},
      () => {},
    )
    const taken = own.begin('s', 'goal')
    // The same turn, said twice.
    expect(own.begin('s', 'goal')).toBe(taken)
    own.end('s', { stopReason: 'end_turn' })
    answer(true)
    expect(await taken).toBe(true)
    expect(await ends[0]).toEqual({ stopReason: 'end_turn' })
    void own.begin('s', 'goal')
    own.close(new Error('gone'))
    await expect(ends[1]).rejects.toThrow('gone')
  })
})
