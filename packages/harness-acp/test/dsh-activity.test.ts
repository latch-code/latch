import { EventEmitter } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { prepareDshMode } from '../src/profiles/dsh-mode.ts'

type Listener = (...said: never[]) => unknown
type Update = Record<string, unknown> & { sessionUpdate: string }
interface Message {
  id: string
  content: Array<{ type: string; text?: string }>
  source: { kind: string; [key: string]: unknown }
}
interface Decision {
  kind: string
  messages: Message[]
}

let ids = 0
const from = (kind: string, text: string, ...more: Message['content']): Message => ({
  id: `${kind}-${++ids}`,
  content: [{ type: 'text', text }, ...more],
  source: { kind },
})

/** As much of an agent of dsh 0.4.0-rc.2 as the plugin leans on: turns that claim an inbox, and what they tell. */
class Agent {
  status: string | undefined = 'idle'
  turn = 0
  /** What its model was given, turn by turn. */
  readonly read: string[][] = []
  /** What its model does in a turn, up to the reason the turn ends for. */
  model: (agent: Agent) => Promise<{ kind: string; error?: { message: string } } | void> = async () => {}
  abort = new AbortController()
  readonly session: { header: { id: string; origin?: string } }
  readonly inbox = {
    nextStep: [] as Message[],
    nextTurn: [] as Message[],
    prepend: (_target: string, message: Message) => void this.inbox.nextStep.unshift(message),
    remove: (id: string) => {
      const at = this.inbox.nextStep.findIndex(message => message.id === id)
      return at >= 0 && this.inbox.nextStep.splice(at, 1).length > 0
    },
  }
  constructor(
    private readonly dsh: Dsh,
    id: string,
    origin?: string,
  ) {
    this.session = { header: { id, ...(origin ? { origin } : {}) } }
  }
  get pending() {
    return this.inbox.nextStep.length + this.inbox.nextTurn.length > 0
  }
  followup(message: Message) {
    this.inbox.nextTurn.push(message)
    this.wake()
  }
  steer(message: Message) {
    this.inbox.nextStep.push(message)
    this.wake()
  }
  wake() {
    if (this.pending && this.status === 'idle') void this.run()
  }
  cancel() {
    for (const message of [...this.inbox.nextStep.splice(0), ...this.inbox.nextTurn.splice(0)])
      this.dsh.emit('agent/inbox/discarded', { agent: this, message })
    this.abort.abort()
  }
  tell(type: string, data: unknown) {
    this.dsh.emit('session/event', this.session, { type, data })
  }
  says(text: string, usage?: Record<string, number>) {
    this.tell('assistant/message', { message: { id: `m${++ids}`, content: [{ type: 'text', text }] }, usage })
  }
  claim(next = 0) {
    const messages = [...this.inbox.nextStep.splice(0), ...this.inbox.nextTurn.splice(0, next)]
    for (const message of messages) this.dsh.emit('agent/inbox/claimed', { agent: this, message, turn: this.turn })
    return messages
  }
  private async run() {
    this.status = 'running'
    this.abort = new AbortController()
    this.dsh.emit('agent/status', { agent: this, status: 'running' })
    while (this.pending && (await this.takeTurn()));
    this.status = 'idle'
    this.dsh.emit('agent/status', { agent: this, status: 'idle' })
  }
  private async takeTurn() {
    const turn = ++this.turn
    const { signal } = this.abort
    const messages = this.claim(1)
    const decision = await this.dsh.preStep({ agent: this, messages, turn, step: 1, signal })
    if (!decision.messages.length) {
      this.tell('turn/end', { turn, reason: { kind: 'completed' } })
      return false
    }
    this.read.push(decision.messages.map(message => message.content.map(({ text }) => text).join('|')))
    this.tell('step/start', { turn, step: 1 })
    const reason = await this.model(this)
    this.tell('turn/end', { turn, reason: signal.aborted ? { kind: 'aborted' } : (reason ?? { kind: 'completed' }) })
    return true
  }
}

/** Its event bus and services, with Latch's plugin at work, and the two pipes. */
class Dsh {
  readonly stdin = new EventEmitter()
  readonly services: Record<string, unknown> = {}
  readonly halted: string[][] = []
  private readonly handlers = new Map<string, Listener[]>()
  private readonly lines: Array<{ method: string; params: Record<string, unknown> }> = []

  static async open(config?: { commands: string }) {
    const root = await mkdtemp(join(tmpdir(), 'latch-dsh-activity-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await prepareDshMode(root)
    const file = join(root, 'latch-activity.mjs')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const { apply } = (await import(pathToFileURL(file).href)) as { apply(context: unknown, config?: unknown): void }
    const dsh = new Dsh()
    // The ACP server reads the pipe first.
    dsh.stdin.on('data', () => {})
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(dsh.stdin as unknown as typeof process.stdin)
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      dsh.lines.push(
        ...String(chunk)
          .trim()
          .split('\n')
          .map(line => JSON.parse(line) as (typeof dsh.lines)[number]),
      )
      return true
    })
    apply(
      {
        get: (name: string) => dsh.services[name],
        on: (name: string, handler: Listener, options?: { prepend: boolean }) => {
          const list = dsh.handlers.get(name) ?? []
          dsh.handlers.set(name, options?.prepend ? [handler, ...list] : [...list, handler])
        },
        parallel: async (name: string, { sessionIds }: { sessionIds: string[] }) => {
          expect(name).toBe('workspace/session-stop')
          dsh.halted.push(sessionIds)
        },
      },
      config,
    )
    return dsh
  }

  /** One with a session a client opened. */
  static async session(services: Record<string, unknown> = {}, config?: { commands: string }) {
    const dsh = await Dsh.open(config)
    Object.assign(dsh.services, services)
    const agent = dsh.created('s')
    dsh.stdin.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n'))
    dsh.said()
    return { dsh, agent }
  }

  emit(name: string, ...said: unknown[]) {
    for (const handler of this.handlers.get(name) ?? []) handler(...(said as never[]))
  }
  async preStep(step: { messages: Message[]; [key: string]: unknown }): Promise<Decision> {
    const [handler] = this.handlers.get('agent/pre-step')!
    return (await handler!(step as never, (async () => ({ kind: 'enter', messages: step.messages })) as never)) as Decision
  }
  created(id: string, more: { origin?: string; source?: string } = {}) {
    const agent = new Agent(this, id, more.origin)
    this.emit('agent/created', { agent, source: more.source ?? 'startup' })
    return agent
  }
  /** A subagent begins, as the call with this description asked. */
  begins(id: string, description?: string, parentSessionId = 's') {
    const kid = new Agent(this, id, 'subagent')
    if (description !== undefined) kid.tell('subagent/descriptor', { label: description })
    this.emit('subagent/start', { id, parentSessionId, local: true })
    return kid
  }
  latch(method: string, params: Record<string, unknown>) {
    this.stdin.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: `_latch/${method}`, params })}\n`))
  }
  /** What it wrote since the last look: an update as `[session, update]`, any other line as `[method, params]`. */
  said() {
    return this.lines
      .splice(0)
      .map(({ method, params: { sessionId, update, ...params } }) =>
        method === 'session/update' ? [sessionId, update as Update] : [method.replace('_latch/', ''), params],
      )
  }
  /** That, without the whole snapshots: of each only what a turn begins or ends with. */
  told() {
    return this.said().flatMap(([what, said]) => {
      if (what !== 'activity') return [[what, said]]
      const { cause, stopReason, error, running } = said as Record<string, unknown>
      if (cause !== undefined) return [['begins', cause]]
      return running ? [] : [['rests', error ?? stopReason]]
    })
  }
}

const quiet = () => vi.advanceTimersByTimeAsync(60)
const text = (value: string, more = {}) => ({ sessionUpdate: 'agent_message_chunk', ...more, content: { type: 'text', text: value } })
const delegates = (agent: Agent, callId: string, description: string) =>
  agent.tell('tool/call', { callId, name: 'subagent', arguments: JSON.stringify({ description, prompt: `${description} around` }) })

describe('Latch’s plugin in DeepSeek Harness', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('tells when a turn begins, what each model call used, and when all of it rests', async () => {
    const { dsh, agent } = await Dsh.session()
    agent.model = async () => agent.says('Hello', { inputTokens: 10, outputTokens: 2, cacheReadTokens: 30, reasoningTokens: 1 })
    const stands = { goal: false, jobs: false, command: false, hears: true }
    agent.followup(from('user', 'hi'))
    await vi.advanceTimersByTimeAsync(40)
    const usage = { inputTokens: 40, outputTokens: 2, cachedReadTokens: 30, cachedWriteTokens: 0, thoughtTokens: 1 }
    expect(dsh.said()).toEqual([
      ['activity', { ...stands, running: true, cause: 'user' }],
      ['s', text('', { _meta: { usage } })],
    ])
    await vi.advanceTimersByTimeAsync(20)
    expect(dsh.said()).toEqual([['activity', { ...stands, running: false, stopReason: 'end_turn' }]])
  })

  it.each([
    [{ kind: 'error', error: { message: 'no key' } }, 'no key'],
    [{ kind: 'max-tokens' }, 'max_tokens'],
    [{ kind: 'interrupted' }, 'cancelled'],
  ])('says how the last turn ended: %j', async (reason, said) => {
    const { dsh, agent } = await Dsh.session()
    agent.model = async () => reason
    agent.followup(from('user', 'hi'))
    await quiet()
    expect(dsh.told()).toEqual([
      ['begins', 'user'],
      ['rests', said],
    ])
  })

  it.each([
    ['tool-jobs', 'background'],
    ['subagent-settled', 'background'],
    ['goal', 'goal'],
    ['schedule', 'timer'],
    ['new-in-a-later-version', 'other'],
  ])('tells of a turn that dsh begins with a message of the kind %s', async (kind, cause) => {
    const { dsh, agent } = await Dsh.session()
    agent.followup(from(kind, 'go on'))
    await quiet()
    expect(dsh.told()).toEqual([
      ['begins', cause],
      ['rests', 'end_turn'],
    ])
  })

  it('tells a subagent under the call that began it, with what it was given, does and says, and rests only after it', async () => {
    const { dsh, agent } = await Dsh.session()
    let kid!: Agent
    agent.model = async () => {
      delegates(agent, 'c1', 'Look')
      delegates(agent, 'c2', 'Read')
      kid = dsh.begins('kid', 'Read')
    }
    agent.followup(from('user', 'hi'))
    await quiet()
    const state = { sessionUpdate: 'subagent_update', sessionId: 'kid' }
    expect(dsh.told()).toEqual([
      ['begins', 'user'],
      ['s', { ...state, toolCallId: 'c2', title: 'Read', async: true, state: { state: 'running' }, capabilities: { cancel: {} } }],
    ])
    kid.tell('user/message', {
      ...from(
        'agent-message',
        'Agent main sent a message: ',
        { type: 'text', text: 'Read around' },
        {
          type: 'text',
          text: 'Your final answer is delivered automatically if your parent is still online.',
        },
      ),
      id: 'brief',
      source: { kind: 'agent-message', senderSessionId: 's' },
    })
    kid.says('Reading')
    kid.tell('tool/call', { callId: 'k1', name: 'bash', arguments: '{"command":"ls"}' })
    kid.tell('tool/result', { message: { toolCallId: 'k1', isError: true, content: [{ type: 'text', text: 'denied' }] } })
    kid.tell('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(dsh.told()).toEqual([
      [
        'kid',
        {
          sessionUpdate: 'session_message',
          messageId: 'brief',
          senderSessionId: 's',
          recipientSessionId: 'kid',
          content: [{ type: 'text', text: 'Read around' }],
        },
      ],
      ['kid', text('Reading', { messageId: expect.any(String) as string })],
      ['kid', expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'k1', title: 'bash', rawInput: { command: 'ls' } })],
      [
        'kid',
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'k1',
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'denied' } }],
        },
      ],
    ])
    dsh.emit('subagent/end', { id: 'kid', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'All read' }] })
    await quiet()
    expect(dsh.told()).toEqual([
      ['s', { ...state, state: { state: 'idle', stopReason: 'end_turn' }, result: 'All read' }],
      ['rests', 'end_turn'],
    ])
    // Written to again it works anew: the same subagent, begun by no call.
    dsh.begins('kid')
    expect(dsh.said()).toEqual([['s', { ...state, async: true, state: { state: 'running' }, capabilities: { cancel: {} } }]])
    kid.tell('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'no key' } } })
    dsh.emit('subagent/end', { id: 'kid', stopReason: 'error', lastAssistantMessage: [{ type: 'text', text: 'Half' }] })
    expect(dsh.said()).toEqual([['s', { ...state, state: { state: 'idle', error: { message: 'no key' } } }]])
  })

  it('ends a stopped turn’s subagents by dsh’s own event, a nested one too, and one alone where Latch names it', async () => {
    const { dsh, agent } = await Dsh.session()
    agent.model = async () => {
      dsh.begins('one', 'One')
      dsh.begins('two', 'Two', 'one')
      dsh.begins('done', 'Done')
      dsh.emit('subagent/end', { id: 'done', stopReason: 'completed' })
    }
    agent.followup(from('user', 'hi'))
    await quiet()
    dsh.latch('stop', { sessionId: 'two' })
    dsh.latch('stop', { sessionId: 'done' })
    dsh.latch('stop', { sessionId: 'unknown' })
    expect(dsh.halted).toEqual([['two']])
    dsh.latch('stop', { sessionId: 's' })
    // Not the session itself, whose own commands in the background go on.
    expect(dsh.halted).toEqual([['two'], ['one', 'two']])
    // One that begins now, as its parent had asked before the stop, does not go on either.
    dsh.begins('late', 'Late')
    expect(dsh.halted.at(-1)).toEqual(['late'])
    dsh.told()
    for (const id of ['one', 'two', 'late']) dsh.emit('subagent/end', { id, stopReason: 'aborted' })
    await quiet()
    const over = (sessionId: string) => ({ sessionUpdate: 'subagent_update', sessionId, state: { state: 'idle', stopReason: 'cancelled' } })
    expect(dsh.told()).toEqual([
      ['s', over('one')],
      ['one', over('two')],
      ['s', over('late')],
      ['rests', 'end_turn'],
    ])
  })

  it('begins nothing with what comes in after a stop, and hands it over with the person’s next message', async () => {
    const { dsh, agent } = await Dsh.session()
    agent.model = async () => new Promise(resolve => agent.abort.signal.addEventListener('abort', () => resolve()))
    agent.followup(from('user', 'hi'))
    await quiet()
    dsh.latch('stop', { sessionId: 's' })
    agent.cancel()
    await quiet()
    expect(dsh.told()).toEqual([
      ['begins', 'user'],
      ['rests', 'cancelled'],
    ])
    agent.model = async () => {}
    agent.followup(from('tool-jobs', 'job one is over'))
    await quiet()
    agent.followup(from('tool-jobs', 'job two is over'))
    await quiet()
    expect(dsh.told()).toEqual([])
    expect(agent.read).toEqual([['hi']])
    agent.followup(from('user', 'go on'))
    await quiet()
    expect(agent.read.at(-1)).toEqual(['job one is over', 'job two is over', 'go on'])
    expect(dsh.told()).toEqual([
      ['begins', 'user'],
      ['rests', 'end_turn'],
    ])
  })

  it('does not leave a message of the person behind that came while such a turn ended', async () => {
    const { dsh, agent } = await Dsh.session()
    dsh.latch('stop', { sessionId: 's' })
    const late = from('user', 'and this')
    const preStep = dsh.preStep.bind(dsh)
    vi.spyOn(dsh, 'preStep').mockImplementationOnce(async step => {
      const decision = await preStep(step)
      agent.inbox.nextTurn.push(late)
      return decision
    })
    agent.followup(from('tool-jobs', 'job over'))
    await quiet()
    expect(agent.read).toEqual([['job over', 'and this']])
  })

  describe('with dsh’s own commands', () => {
    const commands = (execute: (line: string, signal: AbortSignal) => unknown = () => ({ result: { text: 'Compacted' } })) => {
      const lines: string[] = []
      const listed = ['compact', 'goal', 'plan'].map(name => ({ name, description: '' }))
      return {
        lines,
        services: {
          commands: {
            list: () => listed,
            execute: async (agent: Agent, line: string, attachments: unknown[], signal: AbortSignal) => {
              expect(attachments).toEqual([])
              lines.push(`${line} (${agent.status})`)
              return execute(line, signal)
            },
          },
          agents: { withoutInitiator: (run: () => unknown) => run() },
        },
      }
    }

    it('runs one the person typed once the agent is idle, tells its answer, and keeps it from the model', async () => {
      const { lines, services } = commands()
      const { dsh, agent } = await Dsh.session(services)
      agent.followup(from('user', '/compact'))
      await quiet()
      expect(lines).toEqual(['/compact (idle)'])
      expect(agent.read).toEqual([])
      expect(dsh.told()).toEqual([
        ['begins', 'user'],
        ['s', text('Compacted', { messageId: expect.any(String) as string })],
        ['rests', 'end_turn'],
      ])
      // Its model reads what is no command of it, and what Latch does not run.
      for (const words of ['/nosuch', '/plan', 'compact', '/compact-it']) agent.followup(from('user', words))
      await quiet()
      expect(agent.read).toEqual([['/nosuch'], ['/plan'], ['compact'], ['/compact-it']])
      expect(lines).toHaveLength(1)
    })

    it('says that one takes no attachments, and why one failed', async () => {
      const { dsh, agent } = await Dsh.session(commands(() => Promise.reject(new Error('corrupt'))).services)
      agent.followup(from('user', '/compact', { type: 'image' }))
      await quiet()
      agent.followup(from('user', '/compact'))
      await quiet()
      expect(dsh.told().flatMap(([what, said]) => (what === 's' ? [(said as { content: { text: string } }).content.text] : []))).toEqual([
        '/compact does not accept attachments',
        'corrupt',
      ])
      expect(agent.read).toEqual([])
    })

    it('stops one that runs, without its last words, and rests only then', async () => {
      const end = vi.fn()
      const { services } = commands(
        (_line, signal) =>
          new Promise(resolve =>
            signal.addEventListener('abort', () => end.mockImplementation(() => resolve({ result: { text: 'Cancelled' } }))),
          ),
      )
      const { dsh, agent } = await Dsh.session(services)
      agent.followup(from('user', '/compact'))
      await quiet()
      dsh.latch('stop', { sessionId: 's' })
      await quiet()
      expect(dsh.told()).toEqual([['begins', 'user']])
      end()
      await quiet()
      expect(dsh.told()).toEqual([['rests', 'end_turn']])
    })

    it('hands another Agent’s words to the model as they are', async () => {
      const { lines, services } = commands()
      const { agent } = await Dsh.session(services, { commands: 'off' })
      agent.followup(from('user', '/compact'))
      await quiet()
      expect(agent.read).toEqual([['/compact']])
      expect(lines).toEqual([])
    })

    it('runs one that is added to a running turn at once', async () => {
      const { lines, services } = commands(() => ({ result: { text: 'Goal paused' } }))
      const { dsh, agent } = await Dsh.session(services)
      agent.model = () => new Promise(resolve => setTimeout(resolve, 1_000))
      agent.followup(from('user', 'hi'))
      await quiet()
      dsh.told()
      dsh.latch('add', { sessionId: 's', requestId: 1, text: '/goal pause' })
      await quiet()
      expect(lines).toEqual(['/goal pause (running)'])
      expect(dsh.told()).toEqual([
        ['answer', { requestId: 1, outcome: 'injected' }],
        ['s', text('Goal paused', { messageId: expect.any(String) as string })],
      ])
    })
  })

  it('adds the person’s words to a running turn, says when they are read, and gives them back until then', async () => {
    const { dsh, agent } = await Dsh.session()
    const add = (requestId: number, words: string) => dsh.latch('add', { sessionId: 's', requestId, text: words })
    add(1, 'too early')
    agent.model = async () => {
      await new Promise(resolve => setTimeout(resolve, 1_000))
      agent.read.push(agent.claim().map(message => message.content[0]!.text!))
    }
    agent.followup(from('user', 'hi'))
    await quiet()
    for (const [id, words] of [
      [2, '更多 🙂'],
      [3, 'taken back'],
      [4, 'more'],
    ] as const)
      add(id, words)
    dsh.latch('withdraw', { sessionId: 's', requestId: 3 })
    expect(dsh.told()).toEqual([
      ['answer', { requestId: 1, outcome: 'promptRequired' }],
      ['begins', 'user'],
      ['answer', { requestId: 3, outcome: 'promptRequired' }],
    ])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(agent.read).toEqual([['hi'], ['更多 🙂', 'more']])
    expect(dsh.told()).toEqual([
      ['answer', { requestId: 2, outcome: 'injected' }],
      ['answer', { requestId: 4, outcome: 'injected' }],
      ['rests', 'end_turn'],
    ])
    // A stop drops what was not read.
    agent.model = () => new Promise(resolve => agent.abort.signal.addEventListener('abort', () => resolve()))
    agent.followup(from('user', 'again'))
    await quiet()
    add(5, 'dropped')
    dsh.latch('stop', { sessionId: 's' })
    agent.cancel()
    expect(dsh.told()).toContainEqual(['answer', { requestId: 5, outcome: 'promptRequired' }])
  })

  describe('with a goal', () => {
    const goals = () => {
      const goal = { id: 'g', revision: 3, objective: 'Ship it', phase: 'active', activation: 'armed' } as Record<string, unknown>
      const kept: { goal?: Record<string, unknown> | undefined } = { goal }
      const pause = vi.fn()
      return { kept, pause, services: { goals: { get: () => kept.goal, pause } } }
    }

    it('tells it and each change of it, and waits for its next round', async () => {
      const { kept, services } = goals()
      kept.goal = undefined
      const { dsh, agent } = await Dsh.session(services)
      agent.model = async () => {
        kept.goal = goals().kept.goal
        dsh.emit('goal/changed', { agent })
      }
      agent.followup(from('user', 'hi'))
      await vi.advanceTimersByTimeAsync(1_900)
      agent.model = async () => {}
      agent.followup(from('goal', 'round 1'))
      await vi.advanceTimersByTimeAsync(1_900)
      const said = { objective: 'Ship it' }
      expect(dsh.told()).toEqual([
        ['begins', 'user'],
        ['goal', { goal: { ...said, status: 'active' } }],
        ['begins', 'goal'],
      ])
      await vi.advanceTimersByTimeAsync(200)
      expect(dsh.told()).toEqual([['rests', 'end_turn']])
      kept.goal!.activation = 'disarmed'
      dsh.emit('goal/activation-changed', { sessionId: 's' })
      dsh.emit('goal/activation-changed', { sessionId: 's' })
      Object.assign(kept.goal!, { phase: 'blocked', blockedReason: { message: 'No access' } })
      dsh.emit('goal/changed', { agent })
      kept.goal = undefined
      dsh.emit('goal/changed', { agent })
      expect(dsh.told().filter(([what]) => what === 'goal')).toEqual([
        ['goal', { goal: { ...said, status: 'paused' } }],
        ['goal', { goal: { ...said, status: 'blocked', reason: 'No access' } }],
        ['goal', { goal: null }],
      ])
    })

    it('pauses it with a stop, exactly the one there is', async () => {
      const { pause, services } = goals()
      const { dsh, agent } = await Dsh.session(services)
      dsh.latch('stop', { sessionId: 's' })
      expect(pause).toHaveBeenCalledExactlyOnceWith(agent, { id: 'g', revision: 3 })
    })

    it('says of a session it resumes that it has none', async () => {
      const dsh = await Dsh.open()
      dsh.created('old', { source: 'resume' })
      expect(dsh.said()).toContainEqual(['goal', { goal: null }])
      dsh.created('new')
      expect(dsh.said().filter(([what]) => what === 'goal')).toEqual([])
    })
  })

  it('tells a command in the background, but not one its agent waits for or a subagent’s', async () => {
    let listener!: (event: unknown) => void
    const list = [
      { owner: 's', status: 'running', attached: true },
      { owner: 'kid', status: 'running' },
    ]
    const jobs = { events: { subscribe: (_filter: unknown, heard: typeof listener) => (listener = heard) }, list: () => list }
    const { dsh } = await Dsh.session({ jobs })
    const now = () => (dsh.said() as Array<[string, { jobs: boolean }]>).map(([, said]) => said.jobs)
    listener({ type: 'registered', job: { owner: 's' } })
    expect(now()).toEqual([false])
    delete list[0]!.attached
    listener({ type: 'detached', job: { owner: 's' } })
    expect(now()).toEqual([true])
    list[0]!.status = 'completed'
    listener({ type: 'output', id: 'j' })
    listener({ type: 'settled', job: { owner: 's' } })
    expect(now()).toEqual([false])
  })

  it('tells compactions and names, but not the name of the first words nor one Latch gave', async () => {
    const names: string[] = []
    const sessionTitle = {
      rename: (session: Agent['session'], title: string) => {
        if (!title) throw new Error('empty')
        names.push(title)
        dsh.emit('session/event', session, { type: 'session/title', data: { title, source: { kind: 'user' } } })
      },
    }
    const { dsh, agent } = await Dsh.session({ sessionTitle })
    dsh.latch('rename', { sessionId: 's', requestId: 1, title: '我的' })
    dsh.latch('rename', { sessionId: 's', requestId: 2, title: '' })
    agent.tell('session/title', { title: 'First words', source: { kind: 'fallback' } })
    agent.tell('session/title', { title: 'A good name', source: { kind: 'llm' } })
    agent.tell('compaction/start', { compactionId: 'k' })
    agent.tell('compaction/summary', { compactionId: 'k', usage: { inputTokens: 5, outputTokens: 1 } })
    agent.tell('compaction/end', { compactionId: 'k' })
    agent.tell('compaction/end', { compactionId: 'l', error: 'too long' })
    expect(names).toEqual(['我的'])
    expect(dsh.told()).toEqual([
      ['answer', { requestId: 1, outcome: 'renamed' }],
      ['answer', { requestId: 2, error: 'empty' }],
      ['s', { sessionUpdate: 'session_info_update', title: 'A good name' }],
      ['s', { sessionUpdate: 'compaction_update', compactionId: 'k' }],
      ['s', expect.objectContaining({ _meta: { usage: expect.objectContaining({ inputTokens: 5, outputTokens: 1 }) as object } })],
      ['s', { sessionUpdate: 'compaction_update', compactionId: 'k', status: 'completed' }],
      ['s', { sessionUpdate: 'compaction_update', compactionId: 'l', status: 'failed', error: 'too long' }],
    ])
  })

  it('reads its own lines however the pipe cuts them, and passes over every other', async () => {
    const { dsh } = await Dsh.session()
    const line = (method: string, words: string) =>
      JSON.stringify({ jsonrpc: '2.0', method, params: { sessionId: 's', requestId: 1, text: words } })
    const ours = Buffer.from(`${line('_latch/add', '更多 🙂')}\n`)
    for (const byte of ours) dsh.stdin.emit('data', Buffer.from([byte]))
    expect(dsh.said()).toEqual([['answer', { requestId: 1, outcome: 'promptRequired' }]])
    const others = [
      line('session/cancel', '_latch/add'),
      '{"jsonrpc":"2.0","id":3,"method":"_latch/add"}',
      '',
      '{',
      line('_latch/toString', ''),
    ]
    dsh.stdin.emit('data', Buffer.from(`${others.join('\n')}\n${ours.toString()}${line('session/prompt', 'x'.repeat(200_000))}`))
    dsh.stdin.emit('data', Buffer.from(`\n${line('_latch/add', 'x'.repeat(1024 * 1024))}\n`))
    expect(dsh.said()).toEqual([['answer', { requestId: 1, outcome: 'promptRequired' }]])
  })

  it('says nothing where a version does not tell whether an agent is idle, and fails nothing of dsh', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dsh = await Dsh.open()
    const old = Object.assign(new Agent(dsh, 'old'), { status: undefined })
    dsh.emit('agent/created', { agent: old, source: 'startup' })
    await expect(
      dsh.preStep({ agent: old, messages: [from('user', 'hi')], turn: 1, step: 1, signal: old.abort.signal }),
    ).resolves.toMatchObject({
      messages: [{ content: [{ text: 'hi' }] }],
    })
    dsh.emit('session/event', 'another shape')
    dsh.emit('subagent/start')
    await expect(dsh.preStep({ messages: [], step: 1 })).resolves.toEqual({ kind: 'enter', messages: [] })
    dsh.latch('rename', { sessionId: 'old', requestId: 1, title: 'x' })
    expect(dsh.said()).toEqual([])
    expect(errors).toHaveBeenCalled()
  })
})
