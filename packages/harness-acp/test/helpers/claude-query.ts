/** The Claude Agent SDK's `query()` for tests, driven by the messages a test sends as `claude`: no process and no model. */
import { tmpdir } from 'node:os'
import { ClaudeWire, type ClaudeQuery, type ClaudeQueryFunction } from '../../src/wires/claude.ts'
import type { ExitInfo, SpawnSpec } from '../../src/wires/process.ts'
import type { OwnTurn, WireHandlers } from '../../src/wires/types.ts'

export const SESSION = '0b7c3f2e-5d1a-4c8e-9f60-1a2b3c4d5e6f'
/** Shaped like Latch's gateway token, and built here so the file holds none. */
export const TOKEN = ['lmg1', 'x'.repeat(40)].join('.')
export const MODELS = [
  {
    value: 'default',
    displayName: 'Default',
    resolvedModel: 'claude-opus-5',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
  },
  {
    value: 'sonnet',
    displayName: 'Sonnet',
    resolvedModel: 'claude-sonnet-5',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high'],
    supportsAutoMode: true,
  },
]

/** A queue the fake reads from and writes to, as the SDK's streams would. */
class Channel<T> implements AsyncIterable<T> {
  private items: T[] = []
  private waiting: Array<(result: IteratorResult<T>) => void> = []
  private done = false
  push(item: T): void {
    const next = this.waiting.shift()
    if (next) next({ value: item, done: false })
    else this.items.push(item)
  }
  end(): void {
    this.done = true
    for (const next of this.waiting.splice(0)) next({ value: undefined, done: true })
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () =>
        this.items.length
          ? Promise.resolve({ value: this.items.shift()!, done: false })
          : this.done
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise(resolve => this.waiting.push(resolve)),
    }
  }
}

/** The SDK's `query()`, as far as the wire uses it: what it was given, and messages the test sends as `claude`. */
export class FakeQuery implements ClaudeQuery {
  readonly out = new Channel<unknown>()
  readonly prompts: Array<Record<string, unknown>> = []
  readonly calls: Array<[string, ...unknown[]]> = []
  interruptAck?: (receipt?: unknown) => void
  /** What each interrupt asked for beyond stopping the turn. */
  readonly interrupts: unknown[] = []
  /** What Claude says is in force, whatever set it. */
  applied: { model: string; effort: string | null } = { model: 'claude-opus-5', effort: 'medium' }
  closed = false
  constructor(
    readonly options: Record<string, unknown>,
    prompt: AsyncIterable<unknown>,
  ) {
    void (async () => {
      for await (const item of prompt) this.prompts.push(item as Record<string, unknown>)
    })()
  }
  [Symbol.asyncIterator]() {
    return this.out[Symbol.asyncIterator]()
  }
  interrupt(options?: { cancelQueued: true }): Promise<unknown> {
    this.calls.push(['interrupt'])
    this.interrupts.push(options)
    return new Promise(resolve => {
      this.interruptAck = (receipt = { still_queued: [] }) => resolve(receipt)
    })
  }
  async getSettings() {
    this.calls.push(['getSettings'])
    return { applied: this.applied }
  }
  async renameSession(title: string, sessionId: string): Promise<unknown> {
    this.calls.push(['renameSession', title, sessionId])
    return undefined
  }
  async setPermissionMode(mode: string) {
    this.calls.push(['setPermissionMode', mode])
  }
  async setModel(model?: string) {
    this.calls.push(['setModel', model])
  }
  async applyFlagSettings(settings: Record<string, unknown>) {
    this.calls.push(['applyFlagSettings', settings])
  }
  async stopTask(taskId: string) {
    this.calls.push(['stopTask', taskId])
  }
  async initializationResult() {
    return {
      models: MODELS,
      commands: [{ name: 'review', description: 'Review a change', argumentHint: '<ref>' }],
      account: { email: 'someone@example.com', organization: 'Org', subscriptionType: 'max', apiProvider: 'firstParty' },
    }
  }
  async supportedCommands() {
    return []
  }
  async getContextUsage() {
    return { totalTokens: 4321, maxTokens: 200_000, model: 'claude-opus-5' }
  }
  close() {
    this.closed = true
    this.out.end()
  }
  canUseTool(tool: string, input: Record<string, unknown>, toolUseID: string, extra: Record<string, unknown> = {}) {
    const ask = this.options.canUseTool as (tool: string, input: Record<string, unknown>, context: unknown) => Promise<unknown>
    return ask(tool, input, { signal: new AbortController().signal, toolUseID, ...extra })
  }
}

export interface Harness {
  wire: ClaudeWire
  queries: FakeQuery[]
  notifications: Array<Record<string, unknown>>
  /** Every notification with the session it was sent on. */
  sent: Array<{ method: string; sessionId?: string; update?: Record<string, unknown>; params: unknown }>
  asked: Array<{ method: string; params: Record<string, unknown>; id?: string | number }>
  exits: ExitInfo[]
  /** Turns Claude began by itself, with the session they were offered for; `takes` answers each. */
  own: Array<OwnTurn & { sessionId: string }>
  takes: () => boolean | Promise<boolean>
  answer: (params: Record<string, unknown>) => unknown
}

export const SPEC: SpawnSpec = {
  command: '/opt/people/bin/claude',
  args: [],
  cwd: tmpdir(),
  env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/home/someone', TMPDIR: tmpdir(), ANTHROPIC_AUTH_TOKEN: TOKEN },
  maxLineBytes: 1024 * 1024,
  redact: text => text.split(TOKEN).join('[redacted]'),
}

export function harness(route?: { model: string; models: string[] }, spec: SpawnSpec = SPEC, store = false): Harness {
  const queries: FakeQuery[] = []
  const query: ClaudeQueryFunction = ({ prompt, options }) => {
    const made = new FakeQuery(options, prompt)
    queries.push(made)
    return made
  }
  const h: Harness = {
    queries,
    notifications: [],
    sent: [],
    asked: [],
    exits: [],
    own: [],
    takes: () => true,
    answer: () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } }),
    wire: undefined!,
  }
  const handlers: WireHandlers = {
    request: async (method, params, id) => {
      h.asked.push({ method, params: params as Record<string, unknown>, ...(id !== undefined ? { id } : {}) })
      return h.answer(params as Record<string, unknown>)
    },
    notification: (method, params) => {
      const { sessionId, update } = params as { sessionId?: string; update?: Record<string, unknown> }
      h.sent.push({ method, ...(sessionId ? { sessionId } : {}), ...(update ? { update } : {}), params })
      if (method === 'session/update' && update) h.notifications.push(update)
    },
    ownTurn: async (sessionId, turn) => {
      h.own.push({ sessionId, ...turn })
      return h.takes()
    },
    exit: info => h.exits.push(info),
  }
  h.wire = ClaudeWire.spawn(spec, handlers, route ? ({ ...route, modelCapabilities: {}, setThinking: () => {} } as never) : undefined, {
    query,
    ...(store ? { store: true } : {}),
  })
  return h
}

export const updates = (h: Harness, kind: string) => h.notifications.filter(update => update.sessionUpdate === kind)
export const optionValue = (options: unknown, id: string) =>
  (options as Array<{ id: string; currentValue: string }>).find(option => option.id === id)?.currentValue
export const tick = () => new Promise(resolve => setImmediate(resolve))
