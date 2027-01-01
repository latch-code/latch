/**
 * Grok Build's own methods for adding to a running turn, forking a session and naming it, and the turns it begins by
 * itself. It has none of ACP's methods for them (-32601) and announces none of its own, so its version decides. Checked
 * on 1.0.100 against a local model, and read in its published source.
 */
import { randomUUID } from 'node:crypto'
import type { OwnTurnCause } from '@latch-code/protocol'
import { z } from 'zod'
import { BACKGROUND_UPDATE, RPC, RpcError, type ReportedWork } from '../../protocol.ts'
import { compareVersions } from '../../semver.ts'
import { isRecord } from '../process.ts'
import { ForkRefused } from '../types.ts'
import type { AcpDialectFactory, DialectIo, SteerInput, SteerOutcomeWord } from '../dialect.ts'

const CHECKED_VERSION = '1.0.100'
const VERSION_META = z.object({ _meta: z.object({ agentVersion: z.string().max(64) }) })
const ID = z.string().min(1).max(512)

const queueChanged = z.object({
  sessionId: ID,
  entries: z.array(z.object({ id: ID })).catch([]),
  runningPromptId: ID.optional().catch(undefined),
  runningText: z.string().optional().catch(undefined),
})
const queued = z.object({ result: z.object({ status: z.literal('queued') }) })
const content = z.array(
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('image'), mimeType: z.string(), data: z.string() }),
  ]),
)
/** One of its own commands: a turn of one takes nothing in, and one added to a turn is words to its model. */
const COMMAND = /^\s*\/[^\s/]+(?:\s|$)/u
const GOAL_COMMAND = /^\s*\/goal(?:\s|$)/iu
/** `/goal` with an objective or `resume` runs the goal's work in the command's own turn, which takes additions. */
const GOAL_WORK = /^\s*\/goal\s+(?!(?:pause|clear|status)\s*$)\S/iu

const TOKENS = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedReadTokens', 'cacheCreationTokens', 'reasoningTokens'] as const
const tokenCount = z.number().int().nonnegative().optional().catch(undefined)
/** What else it says there, such as each model's share, is not added up. */
const tokens = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  totalTokens: tokenCount,
  cachedReadTokens: tokenCount,
  cacheCreationTokens: tokenCount,
  reasoningTokens: tokenCount,
})
type Tokens = z.infer<typeof tokens>
const answer = z.looseObject({
  stopReason: z.string().optional().catch(undefined),
  _meta: z
    .looseObject({ usage: tokens.optional().catch(undefined) })
    .optional()
    .catch(undefined),
})

/** Its notifications about a session beside ACP's. What it replays of a session it opens comes by other methods. */
const said = z.object({ sessionId: ID, update: z.looseObject({}) })
const backgroundTask = z.looseObject({
  status: z.string().optional(),
  task_id: ID.optional().catch(undefined),
  kind: z.string().optional().catch(undefined),
  command: z.string().optional().catch(undefined),
  description: z.string().optional().catch(undefined),
  started_at: z.string().optional().catch(undefined),
})
const killed = z.object({ result: z.object({ outcome: z.literal('killed') }) })
const deleted = z.object({ result: z.object({ deleted: z.literal(true) }) })
const updates = z.discriminatedUnion('sessionUpdate', [
  z.object({
    sessionUpdate: z.literal('turn_completed'),
    prompt_id: ID,
    stop_reason: z.string().max(64),
    agent_result: z.string().optional().catch(undefined),
    error: z.object({ code: z.number(), message: z.string(), data: z.unknown() }).optional().catch(undefined),
    usage: tokens.optional().catch(undefined),
  }),
  z.object({ sessionUpdate: z.literal('goal_updated'), status: z.string() }),
  z.object({ sessionUpdate: z.literal('subagent_spawned'), child_session_id: ID }),
  z.object({
    sessionUpdate: z.literal('subagent_finished'),
    subagent_id: ID,
    child_session_id: ID,
    will_wake: z.boolean().catch(false),
  }),
  z.object({ sessionUpdate: z.literal('background_tasks'), tasks: z.array(backgroundTask) }),
  z.object({ sessionUpdate: z.literal('task_backgrounded'), tool_call_id: ID, task_id: ID.optional().catch(undefined) }),
  z.object({ sessionUpdate: z.literal('scheduled_task_created'), task_id: ID, prompt: z.string().catch('') }),
  z.object({ sessionUpdate: z.literal('scheduled_task_deleted'), task_id: ID }),
  z.object({
    sessionUpdate: z.literal('scheduled_task_fired'),
    task_id: ID,
    subagent_id: ID.optional().catch(undefined),
    next_fire_at: z.string().nullish().catch(undefined),
  }),
])
type Update = z.infer<typeof updates>
const UPDATES: ReadonlySet<string> = new Set([
  '_x.ai/session_notification',
  '_x.ai/task_backgrounded',
  '_x.ai/scheduled_task_created',
  '_x.ai/scheduled_task_deleted',
  '_x.ai/scheduled_task_fired',
])

const FALLBACK = 'interject-fallback-'
const SUBAGENT_WAKE = 'subagent-completed-'
/** Why it began a turn, by the ID it gives the turn. */
const CAUSES: ReadonlyArray<[prefix: string, cause: OwnTurnCause]> = [
  ['goal-', 'goal'],
  ['scheduler-fired-', 'timer'],
  ['task-completed-', 'background'],
  [SUBAGENT_WAKE, 'background'],
  ['workflow-completed-', 'background'],
  ['notifications-', 'background'],
]
/** Any word of a client's own: with one, nothing in the background begins a turn until the next prompt. */
const CANCEL_TRIGGER = 'client_stop'

/** How long the next of several turns that are one run may be on its way. It says so in the same moment as a rule. */
const NEXT_TURN_MS = 2_000
/** The same where only an addition that came too late could begin one. */
const LATE_ADDITION_MS = 500
/** What it can have of one kind in a session at once, so that its reports do not fill the memory. */
const MOST = 1_000

const STOP_MS = 10_000

function reportedTask(task: z.infer<typeof backgroundTask>, index: number): ReportedWork {
  const { task_id, kind, command, description = '', started_at = '' } = task
  const since = Date.parse(started_at)
  return {
    id: task_id ?? `unnamed-${index}`,
    ...(kind === 'bash' && command !== undefined ? { kind: 'command', label: command } : { kind: 'task', label: description }),
    ...(Number.isNaN(since) ? {} : { since: new Date(since).toISOString() }),
    ...(task_id === undefined ? {} : { stoppable: true }),
  }
}

function remember(known: Set<string>, id: string): void {
  if (known.size < MOST) known.add(id)
}

/** What Latch has open while Grok runs turns of its own: a run of theirs, or a prompt's that goes on after its answer. */
interface Span {
  /** The prompt's answer; empty for a run of its own. */
  answer: Record<string, unknown>
  usage?: Tokens | undefined
  stopReason: string
  cancelled: boolean
  /** A timer's work began it: it lasts until its subagent and the turn that follows are over. */
  timed: boolean
  /** Whether Latch shows it; undefined until it is known. */
  shown: boolean | undefined
  settle(result: unknown): void
  waits?: NodeJS.Timeout | undefined
}

/** A subagent that works: the session it works for, and the run it was started in, where Grok began that by itself. */
interface Child {
  readonly session: string
  readonly span: Span | undefined
}

interface Session {
  readonly id: string
  /** The turn that runs there, whoever began it, and whether it takes additions. */
  turn?: { id: string; takes: boolean } | undefined
  /** It said that nothing runs, but not that this turn ended. */
  lost?: NodeJS.Timeout | undefined
  /** Latch's prompt, until the wire says it is over. */
  prompt?: string | undefined
  /** That prompt was stopped while another turn still ran before it. */
  stopLater?: true | undefined
  span?: Span | undefined
  /** Its commands sent as prompts of their own into a run, and what tells that Grok has them. */
  readonly commands: Map<string, () => void>
  goal: boolean
  /** Timers that are set, each with its prompt. */
  readonly timers: Map<string, string>
  /** Subagents that do a timer's work, and those done whose result is about to begin a turn. */
  readonly timed: Set<string>
  readonly woken: Set<string>
  /** Commands that go on in the background, and the calls that began such, by the command's ID. */
  tasks: ReportedWork[]
  readonly calls: Map<string, string>
  /** How many runs it had, and in which one a call left its command in the background. */
  runs: number
  readonly left: Map<string, number>
  /** Additions on their way; one was taken in the running turn; one was taken when no turn ran any more. */
  adding: number
  added: boolean
  late: boolean
  /** Latch sent it a prompt. After a stop nothing it does by itself is wanted until the next one. */
  prompted: boolean
  stopped: boolean
}

/**
 * The turns of each session of a process. Grok runs one at a time and says which by its ID; the ID of a prompt is the
 * client's to give, so any other is a turn it began itself. The next one is announced before a prompt is answered.
 */
class GrokTurns {
  private readonly sessions = new Map<string, Session>()
  /** The subagents that work, by their sessions. They report turns too. */
  readonly children = new Map<string, Child>()

  constructor(private readonly io: DialectIo) {}

  get working(): boolean {
    const own = new Set([...this.children.values()].map(child => child.session))
    return [...this.sessions.values()].some(s => s.prompted && !s.stopped && (s.tasks.length > 0 || s.timers.size > 0 || own.has(s.id)))
  }

  prompt(params: Record<string, unknown>): Record<string, unknown> {
    const s = this.session(String(params.sessionId))
    s.prompt = `latch-${randomUUID()}`
    s.runs++
    s.prompted = true
    s.stopped = false
    // The wire waited for the end of a run Latch did not take, or gave up waiting.
    if (s.span) this.forget(s)
    return { ...params, _meta: { ...(isRecord(params._meta) ? params._meta : {}), promptId: s.prompt } }
  }

  cancel(params: Record<string, unknown>): Record<string, unknown> {
    const s = this.sessions.get(String(params.sessionId))
    if (s) {
      s.stopped = true
      s.woken.clear()
      if (s.span) {
        s.span.cancelled = true
        // Between two turns nothing runs that would report its end.
        if (!s.turn && !s.timed.size) this.wait(s, LATE_ADDITION_MS)
      } else if (s.prompt !== undefined && s.turn && s.turn.id !== s.prompt) s.stopLater = true
    }
    return { ...params, _meta: { ...(isRecord(params._meta) ? params._meta : {}), cancelTrigger: CANCEL_TRIGGER } }
  }

  /** `true`: it is of a run that Latch does not show, or was handed over as of one that Latch may not show. */
  observe(method: string, params: unknown): boolean {
    if (method === 'session/update') return this.agentSaid(params)
    if (method === '_x.ai/queue/changed') {
      const { data } = queueChanged.safeParse(params)
      if (data && !this.children.has(data.sessionId)) this.queue(this.session(data.sessionId), data)
    } else if (UPDATES.has(method)) {
      const envelope = said.safeParse(params).data
      const update = envelope && updates.safeParse(envelope.update).data
      if (envelope && update) return this.update(envelope.sessionId, update, ofTurn => this.io.report(method, params, ofTurn))
    }
    return false
  }

  async steer({ sessionId, prompt, timeoutMs }: SteerInput): Promise<SteerOutcomeWord> {
    const s = this.sessions.get(sessionId)
    const blocks = content.safeParse(prompt)
    if (!s || !blocks.success) return 'promptRequired'
    const text = blocks.data.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
    // Between two rounds of the goal too: the run that a prompt would wait for lasts as long as the goal.
    if (GOAL_COMMAND.test(text) && s.goal && (s.turn || s.span)) return this.command(s, prompt, timeoutMs)
    if (!s.turn?.takes || COMMAND.test(text)) return 'promptRequired'
    const attached = blocks.data.some(block => block.type !== 'text')
    s.adding++
    try {
      const taken = await this.io.request(
        '_x.ai/interject',
        { sessionId, text, interjectionId: randomUUID(), ...(attached ? { content: blocks.data } : {}) },
        timeoutMs,
      )
      if (!queued.safeParse(taken).success) return 'unknown'
      if (s.turn?.takes) s.added = true
      else s.late = true
      return 'injected'
    } finally {
      s.adding--
      this.next(s)
    }
  }

  goesOn(sessionId: string, result: unknown): Promise<unknown> | undefined {
    const s = this.sessions.get(sessionId)
    const { data } = answer.safeParse(result)
    if (!s || !data) return undefined
    if (s.turn?.id === s.prompt) this.over(s)
    const cancelled = data.stopReason === 'cancelled' || s.stopped
    const goesOn = s.turn
      ? s.commands.has(s.turn.id) || (!cancelled && this.continues(s, s.turn.id))
      : s.commands.size > 0 || (!cancelled && (s.adding > 0 || s.late))
    if (!goesOn) return undefined
    return new Promise((resolve, reject) => {
      s.span = {
        answer: data,
        usage: data._meta?.usage,
        stopReason: data.stopReason ?? 'end_turn',
        cancelled,
        timed: false,
        shown: true,
        settle: end => (end instanceof Error ? reject(end) : resolve(end)),
      }
      this.next(s)
    })
  }

  ended(sessionId: string): void {
    const s = this.sessions.get(sessionId)
    if (!s) return
    // Still open only where the wire gave the prompt up.
    clearTimeout(s.span?.waits)
    s.span = undefined
    if (s.turn?.id === s.prompt) this.over(s)
    s.prompt = undefined
    s.stopLater = undefined
    s.late = false
    this.follow(s)
  }

  private session(id: string): Session {
    let s = this.sessions.get(id)
    if (!s) {
      s = {
        id,
        commands: new Map(),
        goal: false,
        timers: new Map(),
        timed: new Set(),
        woken: new Set(),
        tasks: [],
        calls: new Map(),
        runs: 0,
        left: new Map(),
        adding: 0,
        added: false,
        late: false,
        prompted: false,
        stopped: false,
      }
      // What it still says of a subagent's session that is over leaves one behind.
      const spare = this.sessions.size < MOST ? undefined : [...this.sessions.values()].find(known => !known.prompted)
      if (spare) this.sessions.delete(spare.id)
      this.sessions.set(id, s)
    }
    return s
  }

  private queue(s: Session, { entries, runningPromptId: id, runningText }: z.infer<typeof queueChanged>): void {
    for (const entry of entries) s.commands.get(entry.id)?.()
    clearTimeout(s.lost)
    if (id === undefined) {
      if (!s.turn) return
      s.turn.takes = false
      if (s.turn.id === s.prompt) return
      s.lost = setTimeout(() => {
        this.over(s)
        this.next(s)
      }, NEXT_TURN_MS)
      s.lost.unref()
      return
    }
    const known = s.turn?.id === id
    const text = runningText ?? ''
    s.turn = { id, takes: !COMMAND.test(text) || GOAL_WORK.test(text) }
    if (known) return
    s.added = s.late = false
    s.commands.get(id)?.()
    if (id === s.prompt) {
      if (s.stopLater) {
        s.stopLater = undefined
        this.io.notify('session/cancel', this.cancel({ sessionId: s.id }))
      }
    } else if (!s.span) this.follow(s)
    else if (this.continues(s, id)) clearTimeout(s.span.waits)
    else this.close(s)
  }

  private report(s: Session): void {
    const work: ReportedWork[] = [
      ...s.tasks.map(task => ({ ...task, toolCallId: s.calls.get(task.id) })),
      ...[...s.timers].map(([id, label]) => ({ id, kind: 'timer' as const, label, stoppable: true as const })),
    ]
    this.io.report(BACKGROUND_UPDATE, { sessionId: s.id, work })
  }

  /** Its next report of the list says whether it ended. */
  async stopWork(sessionId: string, taskId: string): Promise<void> {
    const timer = this.sessions.get(sessionId)?.timers.has(taskId)
    const answer = await this.io.request(timer ? '_x.ai/scheduler/delete' : '_x.ai/task/kill', { sessionId, taskId }, STOP_MS)
    if (!(timer ? deleted : killed).safeParse(answer).success) throw new RpcError(RPC.internal, 'Grok did not stop it')
  }

  private update(sessionId: string, update: Update, report: (ofTurn: true) => void): boolean {
    const parent = this.children.get(sessionId)
    const s = parent ? undefined : this.session(sessionId)
    const here: Child = parent ?? { session: sessionId, span: s?.span }
    switch (update.sessionUpdate) {
      case 'subagent_spawned':
        if (this.children.size < MOST) this.children.set(update.child_session_id, here)
        return this.ofRun(here, report)
      case 'turn_completed':
        if (s?.turn?.id === update.prompt_id) this.completed(s, update)
        break
      case 'goal_updated':
        if (!s) break
        s.goal = update.status === 'active'
        // A run that waited for the goal's next turn may be over.
        if (!s.goal) this.next(s)
        break
      case 'subagent_finished': {
        // Handed over before the run it ends is closed.
        const told = this.ofRun(this.children.get(update.child_session_id) ?? here, report)
        this.children.delete(update.child_session_id)
        if (s?.timed.delete(update.subagent_id)) {
          if (update.will_wake) remember(s.woken, update.subagent_id)
          this.next(s)
        }
        return told
      }
      case 'background_tasks':
        if (!s) break
        s.tasks = update.tasks.filter(task => task.status === 'running').map(reportedTask)
        this.report(s)
        break
      case 'task_backgrounded':
        if (!s) break
        if (s.left.size >= MOST) s.left.delete(s.left.keys().next().value!)
        s.left.set(update.tool_call_id, s.runs)
        if (update.task_id === undefined) break
        if (s.calls.size >= MOST) s.calls.delete(s.calls.keys().next().value!)
        s.calls.set(update.task_id, update.tool_call_id)
        break
      case 'scheduled_task_created':
        if (!s || (s.timers.size >= MOST && !s.timers.has(update.task_id))) break
        s.timers.set(update.task_id, update.prompt)
        this.report(s)
        break
      case 'scheduled_task_deleted':
        if (s?.timers.delete(update.task_id)) this.report(s)
        break
      case 'scheduled_task_fired':
        if (!s) break
        if (update.next_fire_at === null && s.timers.delete(update.task_id)) this.report(s)
        if (update.subagent_id === undefined) break
        remember(s.timed, update.subagent_id)
        s.stopped = false
        this.follow(s)
    }
    return false
  }

  private agentSaid(params: unknown): boolean {
    if (!isRecord(params) || !isRecord(params.update)) return false
    const { update } = params
    const child = this.children.get(String(params.sessionId))
    if (child) return this.ofRun(child, ofTurn => this.io.report('session/update', params, ofTurn))
    const s = this.sessions.get(String(params.sessionId))
    const { promptId: turn, streamStartMs, chunkId, eventId } = isRecord(params._meta) ? params._meta : {}
    // Its text names no message, so that of a goal's rounds would be one: each reply of the model is a message of its own,
    // and so is a line of Grok's own, which is no chunk of a reply.
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      if (turn !== undefined && turn === s?.turn?.id)
        update.messageId ??= `${turn as string}-${String(chunkId === undefined ? (eventId ?? streamStartMs) : streamStartMs)}`
      return false
    }
    if (update.sessionUpdate !== 'tool_call_update' || turn !== undefined || typeof update.toolCallId !== 'string') return false
    // What a command printed in the background, said of the call that began it: no call of a later run.
    const run = s?.left.get(update.toolCallId)
    return run !== undefined && run !== s?.runs
  }

  /** `true`: what is said of a subagent goes no further, since Latch does not show its run, or was handed over as that run's. */
  private ofRun({ span }: Child, report: (ofTurn: true) => void): boolean {
    if (!span || span.shown) return false
    if (span.shown === undefined) report(true)
    return true
  }

  private completed(s: Session, { stop_reason, agent_result, error, usage }: Extract<Update, { sessionUpdate: 'turn_completed' }>): void {
    this.over(s)
    const { span } = s
    // The answer to Latch's prompt says the same of its turn.
    if (!span) return
    for (const key of TOKENS) if (usage?.[key] !== undefined) (span.usage ??= {})[key] = (span.usage[key] ?? 0) + usage[key]
    if (stop_reason === 'error') {
      const { code, message, data } = error ?? { code: RPC.internal, message: agent_result ?? 'Agent error', data: undefined }
      return this.close(s, new RpcError(code, message.slice(0, 4000), data))
    }
    span.stopReason = stop_reason
    if (stop_reason === 'cancelled') span.cancelled = true
    this.next(s)
  }

  private over(s: Session): void {
    clearTimeout(s.lost)
    if (s.turn?.id.startsWith(SUBAGENT_WAKE)) s.woken.delete(s.turn.id.slice(SUBAGENT_WAKE.length))
    s.turn = undefined
  }

  /** Whether a turn it began belongs to the run that is open: a goal's, or what an addition that came too late became. */
  private continues(s: Session, id: string): boolean {
    return (
      s.goal || id.startsWith('goal-') || id.startsWith(FALLBACK) || s.commands.has(id) || (s.span?.timed === true && this.ofTimer(s, id))
    )
  }

  private ofTimer(s: Session, id: string): boolean {
    const subagent = id.startsWith(SUBAGENT_WAKE) ? id.slice(SUBAGENT_WAKE.length) : ''
    return s.woken.has(subagent) || s.timed.has(subagent)
  }

  /** No turn of the open run runs: it is over, or waits a moment for its next. */
  private next(s: Session): void {
    const { span } = s
    if (!span || s.turn || (span.timed && s.timed.size > 0)) return
    if (s.commands.size) this.wait(s, NEXT_TURN_MS)
    else if (span.cancelled) this.close(s)
    else if (s.goal || s.adding || (span.timed && s.woken.size)) this.wait(s, NEXT_TURN_MS)
    else if (s.added || s.late) this.wait(s, LATE_ADDITION_MS)
    else this.close(s)
  }

  private wait(s: Session, ms: number): void {
    clearTimeout(s.span!.waits)
    s.span!.waits = setTimeout(() => {
      s.woken.clear()
      this.close(s)
    }, ms)
    s.span!.waits.unref()
  }

  private close(s: Session, error?: Error): void {
    const { span } = s
    if (!span) return
    clearTimeout(span.waits)
    s.span = undefined
    s.added = s.late = false
    span.settle(
      error ?? {
        ...span.answer,
        stopReason: span.cancelled ? 'cancelled' : span.stopReason,
        ...(span.usage ? { _meta: { ...(isRecord(span.answer._meta) ? span.answer._meta : {}), usage: span.usage } } : {}),
      },
    )
    this.follow(s)
  }

  /** A run that Latch did not take, and whose end Grok never reported. */
  private forget(s: Session): void {
    this.over(s)
    s.timed.clear()
    this.close(s)
  }

  /** Opens a run for the turn Grok began by itself, or for a timer's work, once no prompt and no other run is open. */
  private follow(s: Session): void {
    if (s.prompt !== undefined || s.span || (!s.turn && (!s.timed.size || s.stopped))) return
    const id = s.turn?.id ?? ''
    const timed = !s.turn || this.ofTimer(s, id)
    const span: Span = {
      answer: {},
      stopReason: 'end_turn',
      cancelled: false,
      timed,
      shown: undefined,
      settle: result => this.io.endTurn(s.id, result),
    }
    s.span = span
    s.runs++
    const cause = timed ? 'timer' : (CAUSES.find(([prefix]) => id.startsWith(prefix))?.[1] ?? 'other')
    void this.io.beginTurn(s.id, cause).then(taken => {
      span.shown = taken
    })
  }

  /** One of `/goal`'s own for the goal that runs: a prompt of its own, which Grok runs as the goal's round ends. */
  private async command(s: Session, prompt: unknown[], timeoutMs: number): Promise<SteerOutcomeWord> {
    const promptId = `latch-${randomUUID()}`
    const known = new Promise<SteerOutcomeWord>(resolve => s.commands.set(promptId, () => resolve('injected')))
    this.next(s)
    const over = this.io.request('session/prompt', { sessionId: s.id, prompt, _meta: { promptId } }).then(
      (): SteerOutcomeWord => 'injected',
      (error: unknown): SteerOutcomeWord => (error instanceof RpcError ? 'failed' : 'unknown'),
    )
    void over.then(() => {
      s.commands.delete(promptId)
      if (s.turn?.id === promptId) this.over(s)
      this.next(s)
    })
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<SteerOutcomeWord>(resolve => (timer = setTimeout(() => resolve('unknown'), timeoutMs)))
    return Promise.race([known, over, late]).finally(() => clearTimeout(timer))
  }
}

/**
 * It marks every call it asks about with the session that makes it, the asking session's own ones too. Without that mark
 * such a call is the session's; one marked with any other session stays a subagent's.
 */
function ownCallUnmarked(method: string, params: unknown): undefined {
  if (method !== 'session/request_permission' || !isRecord(params) || !isRecord(params.toolCall)) return
  const { _meta } = params.toolCall
  if (isRecord(_meta) && _meta['x.ai/requestingSessionId'] === params.sessionId) delete _meta['x.ai/requestingSessionId']
}

const forkParams = z.object({
  sessionId: ID,
  cwd: z.string().min(1),
  before: z.string().datetime({ offset: true }),
  whole: z.literal(true).optional(),
  mcpServers: z.array(z.unknown()),
})
const forked = z.object({ newSessionId: ID })
const count = z.number().int().nonnegative()
/** One recorded update. The first of a message to it that opened a turn carries that turn's `promptIndex`. */
const line = z.object({
  params: z.object({
    update: z.object({
      sessionUpdate: z.string(),
      _meta: z
        .object({ promptIndex: count.optional().catch(undefined) })
        .optional()
        .catch(undefined),
    }),
    _meta: z.object({ agentTimestampMs: z.number() }),
  }),
})
type Line = z.infer<typeof line>
const page = z.object({ updates: z.array(line), totalCount: count, promptStarts: z.array(count) })
/** Tool output is in the record too, so it is read in pieces. */
const PAGE = 200
/** Grok records a compaction as both. It writes with a delay, and the second can still be missing when the first is there. */
const COMPACTED = new Set(['compaction_checkpoint', 'auto_compact_completed'])

const UNREADABLE = '它的会话记录读不出来'

/** The turn to fork after, as Grok counts them from 0; undefined keeps every turn. */
async function lastKept(
  read: (offset: number, limit: number) => Promise<z.infer<typeof page>>,
  before: number,
): Promise<number | undefined> {
  const at = (item: Line) => item.params._meta.agentTimestampMs
  const one = async (index: number): Promise<Line> => {
    const found = (await read(index, 1)).updates[0]
    if (!found) throw new ForkRefused(UNREADABLE)
    return found
  }
  const { promptStarts, totalCount } = await read(0, 0)
  let low = 0
  for (let high = promptStarts.length; low < high;) {
    const middle = (low + high) >> 1
    if (at(await one(promptStarts[middle]!)) >= before) high = middle
    else low = middle + 1
  }
  // A compaction replaces the history the model gets, so a fork before one would hold a summary of the later turns.
  for (let offset = low ? promptStarts[low - 1]! : 0; offset < totalCount;) {
    const { updates } = await read(offset, PAGE)
    if (!updates.length) throw new ForkRefused(UNREADABLE)
    offset += updates.length
    if (updates.some(item => COMPACTED.has(item.params.update.sessionUpdate) && at(item) >= before))
      throw new ForkRefused('来源会话在这一轮之后压缩过上下文')
  }
  const next = promptStarts[low]
  if (next === undefined) return undefined
  // Its own commands and additions to a turn are recorded without an index: they belong to the turn before them, and a
  // fork can only keep a turn whole.
  const index = (await one(next)).params.update._meta?.promptIndex
  if (index === undefined) throw new ForkRefused('它分不开这一轮之后的命令或补充')
  if (index === 0) throw new ForkRefused('它的记录里没有这一轮')
  return index - 1
}

export const grokDialect: AcpDialectFactory = io => {
  let turns: GrokTurns | undefined
  return {
    support(initialized) {
      const version = VERSION_META.safeParse(initialized).data?._meta.agentVersion
      if (!version || (compareVersions(version, CHECKED_VERSION) ?? -1) < 0) return {}
      turns = new GrokTurns(io)
      return { steer: true, steerAttachments: true, fork: true, rename: true }
    },
    get working() {
      return turns?.working ?? false
    },
    activeSubagent: sessionId => turns?.children.has(sessionId) ?? false,
    stopWork: async (sessionId, workId) => turns?.stopWork(sessionId, workId),
    steerCommands: new Set(['goal']),
    prompt: params => turns?.prompt(params) ?? params,
    cancel: params => turns?.cancel(params) ?? params,
    observe: (method, params) => turns?.observe(method, params),
    answer: ownCallUnmarked,
    steer: async input => (await turns?.steer(input)) ?? 'promptRequired',
    goesOn: (sessionId, result) => turns?.goesOn(sessionId, result),
    ended: sessionId => turns?.ended(sessionId),
    async fork(params, timeoutMs = 60_000) {
      const { sessionId, cwd, before, whole, mcpServers } = forkParams.parse(params)
      const deadline = Date.now() + timeoutMs
      const request = (method: string, asked: unknown) => io.request(method, asked, Math.max(1, deadline - Date.now()))
      const read = async (offset: number, limit: number) => {
        const answer = page.safeParse(await request('_x.ai/session/updates', { sessionId, cwd, offset, limit }))
        if (!answer.success) throw new ForkRefused(UNREADABLE)
        return answer.data
      }
      const last = whole ? undefined : await lastKept(read, Date.parse(before))
      const answer = forked.safeParse(
        await request('_x.ai/session/fork', {
          sourceSessionId: sessionId,
          sourceCwd: cwd,
          newCwd: cwd,
          ...(last === undefined ? {} : { targetPromptIndex: last }),
        }),
      )
      if (!answer.success) throw new ForkRefused('它没有说出新会话')
      // A fork is only a record until a process opens it. Resuming does not replay it.
      const opened = await request('session/resume', { sessionId: answer.data.newSessionId, cwd, mcpServers })
      return { ...z.looseObject({}).catch({}).parse(opened), sessionId: answer.data.newSessionId }
    },
    async rename(sessionId, title, timeoutMs) {
      return z.object({ success: z.literal(true) }).parse(await io.request('_x.ai/session/rename', { sessionId, title }, timeoutMs))
    },
  }
}
