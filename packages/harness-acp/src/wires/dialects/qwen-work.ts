/**
 * What Qwen Code goes on with by itself (0.26.8 and 0.27.4, `Session.ts`): the turns of a `/goal`, prompts it set a time
 * for, and the results of work it left in the background. It says each in its own way. Here they become the turn that a
 * prompt keeps open, or a turn of Latch's own.
 */
import { randomUUID } from 'node:crypto'
import type { OwnTurnCause } from '@latch-code/protocol'
import { z } from 'zod'
import { RpcError } from '../../protocol.ts'
import type { DialectIo, SteerInput, SteerOutcomeWord } from '../dialect.ts'
import { isRecord } from '../process.ts'

/** Latch's own name for a goal it read out of Qwen Code's updates, which the profile makes a report of. */
export const QWEN_GOAL_METHOD = '_latch/qwen/goal'
const START_METHOD = '_qwencode/start_turn'
const END_METHOD = '_qwencode/end_turn'
export const ACTIVE_WORK_METHOD = 'qwen/notify/channel/active-work'
const ACTIVE_WORK_META = 'qwen.daemon.activeWorkHeartbeat'
const GOAL_CONTROL_METHOD = 'qwen/control/session/goal/control'
/** Asks it to pull at once: a reply still being written is cut short, a running tool is not. */
const PULL_NOW_METHOD = 'craft/midTurnSendNow'

/** What it takes of one pull (`MAX_MID_TURN_DRAIN_ITEMS`); more would be dropped. */
const PULL_LIMIT = 10
/** The next turn of a goal begins right after the one before it; without it by then the goal rests. */
const GOAL_WAIT_MS = 2_000
/** It takes no answer to a background result it asked about for longer than 2 s as a refusal. */
const ADMIT_MS = 1_500
const CONTROL_MS = 5_000
/** It says what goes on with every change, and this often without one. */
const HEARTBEAT_MS = 10_000
const SESSION_LIMIT = 64
const TIMER_LIMIT = 64
/**
 * How long its process is kept for a timer: as long as one that recurs lives by default, and the longest wait of a
 * wakeup. It says nothing of one that is gone.
 */
const TIMER_KEPT_MS = { recurring: 7 * 86_400_000, once: 7 * 86_400_000, wakeup: 3_700_000 }

/** Said when a result of background work was refused over and over, in a session that takes no such turns. */
const RETAINED = 'Background result retained after repeated start failures.'

const id = z.string().min(1).max(256)
/** Longer than anything shown of it, so that what is cut off cannot be the half of a secret that would be hidden. */
const TEXT_LIMIT = 8_000
const words = z
  .string()
  .min(1)
  .transform(value => value.slice(0, TEXT_LIMIT))
const goalState = z.object({
  goal: z
    .object({
      goalId: id,
      revision: z.number().int(),
      objective: words,
      status: z.enum(['active', 'paused', 'blocked', 'usage_limited', 'complete']),
      lastReason: words.optional().catch(undefined),
    })
    .nullable(),
})
export type QwenGoal = NonNullable<z.infer<typeof goalState>['goal']>

const goalTurn = z.object({ sessionId: id, source: z.literal('goal'), reason: z.string().optional().catch(undefined) })
const backgroundTurn = z.object({
  sessionId: id,
  source: z.literal('background_notification'),
  turnId: z.string().min(1).max(1_024),
  reason: z.string().optional().catch(undefined),
})
export const activeWork = z.object({
  sessions: z.array(
    z.object({
      sessionId: z.string(),
      hasRunningBackgroundTasks: z.boolean().optional().catch(undefined),
      finishedBackgroundTurnId: z.string().optional().catch(undefined),
      holds: z.array(z.object({ category: z.string() })),
    }),
  ),
})
const conflict = z.object({ current: goalState })
const TIMER_TOOLS: ReadonlySet<unknown> = new Set(['cron_create', 'cron_delete', 'loop_wakeup'])
const timerCall = z.object({
  toolCallId: id,
  status: z.string().optional().catch(undefined),
  rawInput: z
    .object({ prompt: words.optional().catch(undefined), id: id.optional().catch(undefined) })
    .optional()
    .catch(undefined),
  content: z
    .array(z.object({ content: z.object({ text: z.string() }) }))
    .optional()
    .catch(undefined),
})
const SCHEDULED = /^Scheduled (recurring job|one-shot task|loop wakeup) ([\w-]{1,64})/u
const STOP_REASONS: ReadonlySet<unknown> = new Set(['cancelled', 'max_tokens', 'max_turn_requests', 'refusal'])

interface Queued {
  prompt: unknown[]
  taken(): void
  left(): void
}
interface Timer {
  kind: 'recurring' | 'once' | 'wakeup'
  prompt: string | undefined
  until: number
}
/** A turn of Latch's that this work belongs to: one opened for it, or the prompt it goes on from. */
interface Run {
  /** Whether Latch shows it. */
  taken: Promise<boolean>
  /** The prompt it goes on from is answered already. */
  held?: true
  end(stopReason: string | undefined): void
}
interface Session {
  /** Null once it said that there is none. */
  goal?: QwenGoal | null
  /** A prompt of Latch's is on its way or runs. */
  prompting: boolean
  /** The person stopped it, or Latch did not take a turn of it: nothing goes on until the next prompt. */
  stopped: boolean
  pausing: boolean
  /** What it does now: `goal`, `timer`, or a background result's turn by ID. */
  turns: Map<string, OwnTurnCause>
  run?: Run
  rests?: NodeJS.Timeout
  stopReason?: string
  /** Its last report said a turn goes on that is no prompt's. */
  held: boolean
  /** Reports in a row that none does. */
  quiet: number
  /** Work goes on in the background. */
  busy: boolean
  /** It has reported on the session: it does so for as long as it has it open. */
  listed: boolean
  timers: Map<string, Timer>
  /** What the calls that set or cancel a timer were asked, by call. */
  asked: Map<string, string | undefined>
  queue: Queued[]
  /** Names the message being written: it gives none, and one goal turn's words would run into the next one's. */
  message: string
  /** The last word on finished background work that was shown. */
  notice?: string
}

const live = (session: Session) => session.goal?.status === 'active' && !session.stopped

export class QwenWork {
  private readonly sessions = new Map<string, Session>()
  private supported = false
  private reports = false

  constructor(private readonly io: DialectIo) {}

  static asks(params: Record<string, unknown>): Record<string, unknown> {
    const wanted = { v: 1, intervalMs: HEARTBEAT_MS, categories: ['session', 'agent', 'notification', 'shell', 'workflow'] }
    return { ...params, _meta: { ...(isRecord(params._meta) ? params._meta : {}), [ACTIVE_WORK_META]: wanted } }
  }

  /** An older version is left to itself, as nobody has seen what it says. */
  answered(initialized: Record<string, unknown>, supported: boolean): void {
    this.supported = supported
    this.reports = isRecord(initialized._meta) && isRecord(initialized._meta[ACTIVE_WORK_META])
  }

  get working(): boolean {
    const now = Date.now()
    for (const { stopped, busy, timers } of this.sessions.values())
      // A stop ends its timers with the turn, and leaves what runs in the background alone.
      if (busy || (!stopped && [...timers.values()].some(({ until }) => until > now))) return true
    return false
  }

  prompted(sessionId: string): void {
    const session = this.open(sessionId)
    if (!session) return
    clearTimeout(session.rests)
    delete session.rests
    delete session.run
    delete session.stopReason
    session.prompting = true
    session.stopped = false
    session.message = randomUUID()
    // What it said while the session was being opened reached nobody.
    this.show(sessionId, session)
  }

  /** The prompt is over, or its process is. */
  ended(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.prompting = false
    if (session.run?.held) {
      clearTimeout(session.rests)
      delete session.rests
      delete session.run
    }
    this.leave(session)
  }

  /** It answers a prompt while its goal, or work it began meanwhile, goes on. */
  goesOn(sessionId: string, result: unknown): Promise<unknown> | undefined {
    const session = this.sessions.get(sessionId)
    if (!session || (!session.turns.size && !live(session))) return undefined
    session.prompting = false
    delete session.stopReason
    return new Promise(resolve => {
      const end = (stopReason?: string) => resolve(stopReason === undefined ? result : { ...(isRecord(result) ? result : {}), stopReason })
      session.run = { taken: Promise.resolve(true), held: true, end }
      this.rest(sessionId, session)
    })
  }

  cancelled(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.stopped = true
    // It drops the wakeup of a loop, and what is due and waits behind a timer's turn. The rest goes on with the next message.
    for (const [timer, { kind }] of session.timers)
      if (kind === 'wakeup' || (kind === 'once' && session.turns.has('timer'))) session.timers.delete(timer)
    this.pause(sessionId, session)
    this.rest(sessionId, session)
  }

  /** `true`: the notification goes no further. */
  observe(method: string, params: unknown): boolean {
    if (!this.supported) return false
    if (method === 'session/update') return this.updated(params)
    if (method === ACTIVE_WORK_METHOD) this.report(params)
    else if (method === START_METHOD) {
      const { data } = goalTurn.safeParse(params)
      if (data) this.goalBegins(data.sessionId)
    } else if (method === END_METHOD) {
      const goal = goalTurn.safeParse(params).data
      const { sessionId, reason, ...turn } = goal ?? backgroundTurn.safeParse(params).data ?? {}
      if (sessionId !== undefined) this.over(sessionId, 'turnId' in turn ? turn.turnId : 'goal', reason)
    } else return false
    return true
  }

  /** It asks before it begins a turn with a background result; refused, it asks a few times more. */
  admit(method: string, params: unknown): Promise<{ accepted: boolean }> | undefined {
    if (method !== START_METHOD || !this.supported) return undefined
    const { data } = backgroundTurn.safeParse(params)
    const session = data && this.open(data.sessionId)
    if (!session || session.prompting || session.stopped) return Promise.resolve({ accepted: false })
    return this.takeIn(data.sessionId, session, data.turnId)
  }

  private async takeIn(sessionId: string, session: Session, turnId: string): Promise<{ accepted: boolean }> {
    clearTimeout(session.rests)
    delete session.rests
    session.turns.set(turnId, 'background')
    session.quiet = 0
    const taken = session.run?.taken ?? this.begin(sessionId, session, 'background', { asked: true })
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), ADMIT_MS)
    })
    const accepted = await Promise.race([taken, late])
    clearTimeout(timer)
    if (!accepted) this.over(sessionId, turnId)
    return { accepted }
  }

  pull(sessionId: string): unknown[][] {
    const session = this.sessions.get(sessionId)
    // What a stopped turn takes in is never answered.
    if (!session || session.stopped) return []
    const items = session.queue.splice(0, PULL_LIMIT)
    for (const item of items) item.taken()
    return items.map(item => item.prompt)
  }

  steer({ sessionId, prompt, timeoutMs, delivery }: SteerInput): Promise<SteerOutcomeWord> {
    const session = this.open(sessionId)
    if (!session) return Promise.resolve('promptRequired')
    return new Promise(resolve => {
      let holds = false
      const entry: Queued = {
        prompt,
        taken: () => settle('injected', 'consumed'),
        left: () => settle('promptRequired', 'not-delivered'),
      }
      const settle = (outcome: SteerOutcomeWord, delivered: 'consumed' | 'not-delivered') => {
        clearTimeout(timer)
        if (holds) delivery?.(delivered)
        else resolve(outcome)
      }
      const timer = setTimeout(() => {
        // A goal can go on for hours, and takes it in with its next step: it need not wait for the end.
        if (delivery && live(session)) {
          holds = true
          delivery('pending')
          return resolve('injected')
        }
        // Not pulled by then, it is taken back here, so it cannot reach the turn later as well.
        session.queue = session.queue.filter(item => item !== entry)
        entry.left()
      }, timeoutMs)
      timer.unref()
      session.queue.push(entry)
      this.pullNow(sessionId, timeoutMs)
    })
  }

  /** `/goal pause` and `/goal clear` while something runs, where a prompt could only wait. */
  async control({ sessionId, timeoutMs, delivery }: SteerInput, action: 'pause' | 'clear'): Promise<SteerOutcomeWord> {
    const goal = this.sessions.get(sessionId)?.goal
    if (!goal || (action === 'pause' && goal.status !== 'active')) return 'promptRequired'
    // Said before its answer, in whose read the turn may end.
    delivery?.('consumed')
    await this.act(sessionId, goal, action, timeoutMs)
    return 'injected'
  }

  // Without it added text waits for the tools that are running, after which it pulls by itself.
  private pullNow(sessionId: string, timeoutMs: number): void {
    this.io.request(PULL_NOW_METHOD, { sessionId }, timeoutMs).catch(() => {})
  }

  private open(sessionId: string): Session | undefined {
    const known = this.sessions.get(sessionId)
    if (known || !id.safeParse(sessionId).success) return known
    if (this.sessions.size >= SESSION_LIMIT) {
      const idle = [...this.sessions].find(
        ([, { prompting, run, busy, goal, queue, timers }]) => !prompting && !run && !busy && !goal && !queue.length && !timers.size,
      )
      if (!idle) return undefined
      this.sessions.delete(idle[0])
    }
    const session: Session = {
      prompting: false,
      stopped: false,
      pausing: false,
      turns: new Map(),
      held: false,
      quiet: 0,
      busy: false,
      listed: false,
      timers: new Map(),
      asked: new Map(),
      queue: [],
      message: randomUUID(),
    }
    this.sessions.set(sessionId, session)
    return session
  }

  private begin(sessionId: string, session: Session, cause: OwnTurnCause, options?: { asked: true }): Promise<boolean> {
    delete session.stopReason
    const taken = this.io.beginTurn(sessionId, cause, options)
    const run: Run = { taken, end: stopReason => this.io.endTurn(sessionId, { stopReason: stopReason ?? 'end_turn' }) }
    session.run = run
    void taken.then(shown => {
      if (shown || session.run !== run) return
      if (options) return void delete session.run
      // The wire has cancelled it. That pauses a goal only while its model runs, and a check of the goal is not that.
      session.stopped = true
      this.pause(sessionId, session)
      this.rest(sessionId, session)
    })
    return taken
  }

  private starts(sessionId: string, session: Session, turn: 'goal' | 'timer'): void {
    clearTimeout(session.rests)
    delete session.rests
    session.turns.set(turn, turn)
    session.quiet = 0
    session.message = randomUUID()
    if (!session.prompting && !session.run) void this.begin(sessionId, session, turn)
  }

  private goalBegins(sessionId: string): void {
    const session = this.open(sessionId)
    if (!session) return
    const known = session.prompting || session.run !== undefined
    this.starts(sessionId, session, 'goal')
    if (session.stopped && known) {
      // The stop came while nothing ran that it could stop.
      this.io.notify('session/cancel', { sessionId })
      this.pause(sessionId, session)
    } else if (session.queue.length) this.pullNow(sessionId, CONTROL_MS)
  }

  private over(sessionId: string, turn: string, reason?: string): void {
    const session = this.sessions.get(sessionId)
    if (!session?.turns.delete(turn)) return
    if (STOP_REASONS.has(reason)) session.stopReason = reason!
    else delete session.stopReason
    this.rest(sessionId, session)
  }

  /** Ends the turn once nothing of it goes on, after a moment for the next turn of a goal. */
  private rest(sessionId: string, session: Session): void {
    if (!session.run || session.turns.size) return
    if (live(session) && !session.rests) {
      session.rests = setTimeout(() => this.end(session), GOAL_WAIT_MS)
      session.rests.unref()
    } else if (!live(session)) this.end(session)
  }

  private end(session: Session): void {
    const { run } = session
    clearTimeout(session.rests)
    delete session.rests
    delete session.run
    this.leave(session)
    // The wire tells of the prompt's end in a moment, and what comes before that is still the prompt's.
    if (run?.held) session.prompting = true
    run?.end(session.stopped ? 'cancelled' : session.stopReason)
  }

  private leave(session: Session): void {
    for (const item of session.queue.splice(0)) item.left()
  }

  private pause(sessionId: string, session: Session): void {
    if (session.goal?.status !== 'active' || session.pausing) return
    session.pausing = true
    this.act(sessionId, session.goal, 'pause', CONTROL_MS)
      // Mostly it is paused by then: `session/cancel` does that too.
      .catch(() => {})
      .finally(() => (session.pausing = false))
  }

  private async act(sessionId: string, goal: QwenGoal, action: 'pause' | 'clear', timeoutMs: number): Promise<void> {
    const ask = ({ goalId, revision }: QwenGoal) =>
      this.io.request(
        GOAL_CONTROL_METHOD,
        { sessionId, request: { action, expectedGoalId: goalId, expectedRevision: revision } },
        timeoutMs,
      )
    try {
      await ask(goal)
    } catch (error) {
      const now = error instanceof RpcError ? conflict.safeParse(error.data).data?.current.goal : undefined
      if (!now || (now.goalId === goal.goalId && now.revision === goal.revision)) throw error
      await ask(now)
    }
  }

  private show(sessionId: string, session: Session): void {
    if (session.goal !== undefined) this.io.report(QWEN_GOAL_METHOD, { sessionId, goal: session.goal })
  }

  private updated(params: unknown): boolean {
    if (!isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) return false
    const { sessionId, update } = params
    const text = isRecord(update.content) && typeof update.content.text === 'string' ? update.content.text : ''
    const meta = isRecord(update._meta) ? update._meta : {}
    const speaks = update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk'
    // It tells a session's record again as it opens it, with the time of each.
    if (meta.timestamp !== undefined) {
      if (speaks && meta.goalState !== undefined) this.goalIs(sessionId, meta.goalState)
      return false
    }
    if (update.sessionUpdate === 'user_message_chunk') {
      if (meta.source === 'cron' || meta.source === 'loop') this.timeCame(sessionId, meta.source, text.slice(0, TEXT_LIMIT))
      return false
    }
    const known = this.sessions.get(sessionId)
    // The prompt it began in failed, and it goes on.
    if (known?.turns.size && !known.prompting && !known.run) void this.begin(sessionId, known, [...known.turns.values()][0]!)
    if (speaks) {
      if (meta.goalState !== undefined) this.goalIs(sessionId, meta.goalState)
      // One of these follows each call of its model.
      if (text === '' && known && meta.usage !== undefined && meta.parentToolCallId === undefined) known.message = randomUUID()
      return text !== '' && this.says(sessionId, params, update, meta, text)
    }
    if (update.sessionUpdate === 'tool_call_update' && TIMER_TOOLS.has(meta.toolName))
      this.timerCalled(sessionId, String(meta.toolName), update)
    return false
  }

  /** Passes on what it says under a name for each message. */
  private says(
    sessionId: string,
    params: Record<string, unknown>,
    update: Record<string, unknown>,
    meta: Record<string, unknown>,
    text: string,
  ): boolean {
    const session = this.open(sessionId)
    if (!session || typeof update.messageId === 'string' || meta.parentToolCallId !== undefined) return false
    const idle = !session.prompting && !session.run
    const line = text.slice(0, TEXT_LIMIT)
    const whole = meta.qwenDiscreteMessage === true
    // It says that background work is done as that ends, and once more in the turn with its result.
    if (whole && meta.source === 'background_task_completed') {
      if (idle) return true
      session.notice = line
    }
    if (whole && meta.source === 'background_notification' && line === session.notice) {
      delete session.notice
      return true
    }
    if (idle && text.startsWith(RETAINED)) return true
    if (whole) session.message = randomUUID()
    this.io.report('session/update', { ...params, update: { ...update, messageId: session.message } })
    if (whole) session.message = randomUUID()
    return true
  }

  private goalIs(sessionId: string, reported: unknown): void {
    const { data } = goalState.safeParse(reported)
    const session = data && this.open(sessionId)
    if (!session) return
    session.goal = data.goal
    this.show(sessionId, session)
    if (session.stopped) this.pause(sessionId, session)
    this.rest(sessionId, session)
  }

  private timeCame(sessionId: string, source: 'cron' | 'loop', prompt: string): void {
    const session = this.open(sessionId)
    if (!session) return
    const due = [...session.timers].filter(([, timer]) => timer.kind !== 'recurring')
    const found = due.find(([, timer]) => timer.prompt === prompt)
    const recurs = [...session.timers.values()].some(timer => timer.kind === 'recurring' && timer.prompt === prompt)
    const spent = found ?? (recurs ? undefined : (due.find(([, timer]) => source === 'loop' && timer.kind === 'wakeup') ?? due[0]))
    if (spent) session.timers.delete(spent[0])
    if (!this.reports) {
      // Its end could not be told.
      this.io.notify('session/cancel', { sessionId })
      return
    }
    // Several that are due follow each other with no word of an end in between.
    this.over(sessionId, 'timer')
    this.starts(sessionId, session, 'timer')
  }

  private timerCalled(sessionId: string, tool: string, update: Record<string, unknown>): void {
    const { data } = timerCall.safeParse(update)
    const session = data && this.open(sessionId)
    if (!session) return
    if (data.rawInput && session.asked.size < TIMER_LIMIT)
      session.asked.set(data.toolCallId, tool === 'cron_delete' ? data.rawInput.id : data.rawInput.prompt)
    if (data.status !== 'completed' && data.status !== 'failed') return
    const asked = session.asked.get(data.toolCallId)
    session.asked.delete(data.toolCallId)
    if (data.status === 'failed') return
    if (tool === 'cron_delete') {
      if (asked !== undefined) session.timers.delete(asked)
      return
    }
    const [, what, timer] = SCHEDULED.exec(data.content?.[0]?.content.text ?? '') ?? []
    if (what === undefined || timer === undefined || session.timers.size >= TIMER_LIMIT) return
    const kind = what === 'recurring job' ? 'recurring' : what === 'loop wakeup' ? 'wakeup' : 'once'
    // A session has one wakeup, and the next one takes its place.
    if (kind === 'wakeup') for (const [other, { kind: was }] of session.timers) if (was === 'wakeup') session.timers.delete(other)
    session.timers.set(timer, { kind, prompt: asked, until: Date.now() + TIMER_KEPT_MS[kind] })
  }

  private report(params: unknown): void {
    const { data } = activeWork.safeParse(params)
    if (!data) return
    const reported = new Map(data.sessions.map(session => [session.sessionId, session]))
    for (const [sessionId, session] of this.sessions) {
      const now = reported.get(sessionId)
      const held = now?.holds.some(hold => hold.category === 'session') === true
      session.busy = now?.hasRunningBackgroundTasks === true
      session.quiet = held ? 0 : session.quiet + 1
      if (now?.finishedBackgroundTurnId !== undefined) this.over(sessionId, now.finishedBackgroundTurnId)
      // Only this tells the end of a timer's turn. For the others it stands in for a word that never came.
      if (session.held && !held) this.over(sessionId, 'timer')
      if (session.quiet > 1)
        for (const [turn, cause] of session.turns) if (cause !== 'background' || !now?.holds.length) this.over(sessionId, turn)
      session.held = held
      if (now) session.listed = true
      else if (session.listed) {
        session.timers.clear()
        if (!session.prompting && !session.run && !session.queue.length) this.sessions.delete(sessionId)
      }
    }
  }
}
