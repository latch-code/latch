/**
 * What GitHub Copilot CLI tells a client that asks for its events beside ACP (`copilot help acp`): which subagent does
 * what, the turns it begins by itself, and when nothing goes on any more. Over ACP alone a subagent's words are the
 * session's own, and a stopped prompt is answered while a subagent it waited for goes on. Measured on 1.0.120 against a
 * local model.
 */
import { z } from 'zod'
import { addTurnTokens, RPC, RpcError, type TurnTokens } from '../../protocol.ts'
import type { AcpDialectFactory } from '../dialect.ts'
import { isRecord } from '../process.ts'

const EXTENSION = 'github.com/copilot'
const EVENT_METHOD = `${EXTENSION}/sessionEvent`

/** How long what a stop ends has to say so. Background subagents did within 5 ms; one the turn waits for never does. */
const REST_MS = 300
/** How long it may take to close a session, or to answer a command of its own. */
const ANSWER_MS = 3_000
/** A turn still open this long after its reply waits only for a command left in the background. */
const ATTACHED_MS = 1_000
/** How long after the person's last message a timer or such a command keeps the process. */
const KEPT_MS = 7 * 24 * 60 * 60_000
/** The most of each that is kept. The IDs are the agent's. */
const SESSIONS = 32
const AGENTS = 200
const CALLS = 1_000
const TIMERS = 200

const idField = z.string().min(1).max(256)
const words = z.string().optional().catch(undefined)
const flag = z.boolean().optional().catch(undefined)
const count = z.number().nonnegative().finite().catch(0)
const timer = z.object({ id: z.number().int() })
const envelope = z.object({ sessionId: idField, agentId: idField.optional() })
/** Each event Latch asks for, as far as it is read. */
const events = z.discriminatedUnion('type', [
  z.object({ type: z.literal('assistant.turn_start') }),
  z.object({ type: z.literal('assistant.idle'), data: z.object({ aborted: flag }) }),
  z.object({ type: z.literal('session.idle') }),
  z.object({ type: z.literal('session.error'), data: z.object({ errorType: words, message: z.string() }) }),
  z.object({
    type: z.literal('assistant.usage'),
    data: z.object({ inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count, reasoningTokens: count }),
  }),
  z.object({
    type: z.literal('subagent.started'),
    data: z.object({
      toolCallId: idField,
      agentName: words,
      agentDisplayName: words,
      agentDescription: words,
      model: words,
      executionMode: words,
      parentId: words,
    }),
  }),
  z.object({ type: z.literal('subagent.completed'), data: z.object({ cancelled: flag }) }),
  z.object({ type: z.literal('subagent.failed'), data: z.object({ error: z.string().catch('') }) }),
  z.object({ type: z.literal('system.notification'), data: z.object({ kind: z.object({ type: z.string(), agentId: words }) }) }),
  z.object({ type: z.literal('session.schedule_created'), data: timer }),
  z.object({ type: z.literal('session.schedule_cancelled'), data: timer }),
  z.object({ type: z.literal('session.compaction_start'), data: z.object({ compactionAttemptId: idField }) }),
  z.object({
    type: z.literal('session.compaction_complete'),
    data: z.object({ compactionAttemptId: idField, success: z.boolean(), outcome: words, error: words }),
  }),
])
type Event = z.infer<typeof events>
const EVENTS = events.options.map(option => option.shape.type.value)
/** What it is notified of that its model then goes on with. */
const RESULTS: ReadonlySet<string> = new Set([
  'agent_completed',
  'agent_idle',
  'shell_completed',
  'shell_detached_completed',
  'workflow_completed',
])

const updateParams = z.object({ sessionId: idField, update: z.looseObject({ sessionUpdate: z.string() }) })
const permission = z.object({ sessionId: idField, toolCall: z.object({ toolCallId: idField }) })
/** A line of Copilot's own comes as a chunk of the reply that names no message. */
const unnamed = z.object({
  sessionUpdate: z.literal('agent_message_chunk'),
  messageId: z.null().optional(),
  content: z.object({ text: z.string() }),
})
const LINE = /^(Info|Warning|Error): (.+)$/su
/** Said of every stop, which Latch says itself. */
const STOPPED_LINE = 'Operation cancelled by user'

/** A prompt of Latch's, or a turn Copilot began by itself (`own`). */
interface Turn {
  own?: true
  /** Whether Latch shows it; undefined until it is known. */
  shown: boolean | undefined
  /** The person stopped it, or Latch does because it does not show it. */
  stopped?: true
  aborted?: boolean | undefined
  /** Its model was asked. A command may be over without that. */
  asked?: true
  error?: { message: string; login: boolean }
  tokens?: TurnTokens | undefined
  /** The last line of Copilot's own: it repeats one for every try of a request. */
  line?: string
  waits?: NodeJS.Timeout
}

interface Agent {
  readonly id: string
  /** The session its row is under. */
  readonly parent: string
  /** The turn it works in. */
  turn: Turn | undefined
  atWork: boolean
}

/** One that Latch sent a prompt: what comes before the first is the history of a session just opened. */
interface Session {
  readonly id: string
  promptedAt: number
  turn?: Turn | undefined
  /** Its own agent is at work. */
  running: boolean
  /** Something goes on, a command in the background included. */
  busy: boolean
  /** Something in the background ended while no turn ran. */
  told: boolean
  /** The person stopped it: what its timers begin is not wanted until the next prompt. */
  stopped: boolean
  readonly timers: Set<number>
  readonly agents: Map<string, Agent>
  /** Which subagent made a call, for when it asks about it. */
  readonly calls: Map<string, string>
  /** Something ended: whoever waits for the rest looks again. */
  changed?: () => void
}

const opened = (id: string): Session => ({
  id,
  promptedAt: 0,
  running: false,
  busy: false,
  told: false,
  stopped: false,
  timers: new Set(),
  agents: new Map(),
  calls: new Map(),
})

const atWork = (session: Session) => [...session.agents.values()].some(agent => agent.atWork)

/** Adds to a map that keeps `most`: past it the first that may go does, or nothing is added. */
function keep<T>(map: Map<string, T>, id: string, value: T, most: number, spare: (value: T) => boolean = () => true): T | undefined {
  if (map.size >= most) {
    const gone = [...map].find(([, item]) => spare(item))
    if (!gone) return undefined
    map.delete(gone[0])
  }
  map.set(id, value)
  return value
}

/** How a turn ended: as its prompt was `answered`, else as Copilot's events tell. */
function outcome(turn: Turn, answered?: unknown): unknown {
  const { error, tokens } = turn
  // It answers a prompt that failed as one that is done, with the error for a reply.
  if (error && !turn.stopped)
    return new RpcError(error.login ? RPC.authRequired : RPC.internal, error.message, tokens ? { usage: tokens } : undefined)
  const result = isRecord(answered) ? answered : { stopReason: turn.stopped || turn.aborted ? 'cancelled' : 'end_turn' }
  // The count in an answer is of all the process did in the session.
  return { ...result, usage: tokens }
}

export const copilotDialect: AcpDialectFactory = io => {
  const sessions = new Map<string, Session>()

  /** Hands on what is said of a turn: nothing of one that Latch does not show. */
  const say = (turn: Turn | undefined, sessionId: string, update: Record<string, unknown>) => {
    if (turn?.shown !== false) io.report('session/update', { sessionId, update }, turn && turn.shown === undefined ? true : undefined)
  }
  const tell = (agent: Agent, update: Record<string, unknown>) =>
    say(agent.turn, agent.parent, { sessionUpdate: 'subagent_update', sessionId: agent.id, ...update })

  const rest = (session: Session, agent: Agent, state: Record<string, unknown> = { stopReason: 'end_turn' }) => {
    if (!agent.atWork) return
    agent.atWork = false
    // Whatever ends after the stop of its turn ends because of it, which Copilot does not always say.
    tell(agent, { state: { state: 'idle', ...(agent.turn?.stopped ? { stopReason: 'cancelled' } : state) } })
    session.changed?.()
  }

  /** The subagent, at work from now on. */
  const works = (session: Session, id: string, more: Record<string, unknown> = {}, parent = session.id): Agent | undefined => {
    const agent =
      session.agents.get(id)
      ?? keep(session.agents, id, { id, parent, turn: undefined, atWork: false }, AGENTS, ({ atWork: busy }) => !busy)
    if (!agent || agent.atWork) return agent
    agent.atWork = true
    agent.turn = session.turn
    tell(agent, { ...more, state: { state: 'running' } })
    return agent
  }

  /** Whether its own agent and its subagents are at rest, now or within a moment. */
  const rests = (session: Session) =>
    new Promise<boolean>(resolve => {
      const done = (rested: boolean) => {
        clearTimeout(waits)
        delete session.changed
        resolve(rested)
      }
      const waits = setTimeout(done, REST_MS, false)
      waits.unref()
      session.changed = () => {
        if (!session.running && !atWork(session)) done(true)
      }
      session.changed()
    })

  /**
   * After a stop, until nothing it should end goes on. Only closing the session ends a subagent that the turn waited for,
   * and its timers and background commands too; the next prompt opens it in another process. Where that fails nothing
   * says that the subagent ended, so this never resolves, and the process is ended once the stop takes too long.
   */
  const settled = async (session: Session): Promise<void> => {
    if (await rests(session)) return
    try {
      await io.request('session/close', { sessionId: session.id }, ANSWER_MS)
    } catch {
      return new Promise(() => {})
    }
    for (const agent of session.agents.values()) rest(session, agent)
    io.quit()
  }

  /** `session/cancel` does not reach a turn it began by itself. A prompt does, and this one asks its model nothing. */
  const halt = async (session: Session, turn: Turn) => {
    if (turn.stopped) return
    turn.stopped = true
    const prompt = [{ type: 'text', text: '/usage' }]
    await io.request('session/prompt', { sessionId: session.id, prompt }, ANSWER_MS).catch(() => {})
    await settled(session)
    if (session.turn !== turn) return
    session.turn = undefined
    io.endTurn(session.id, turn.shown ? outcome(turn) : undefined)
  }

  const begin = (session: Session): Turn => {
    const turn: Turn = { own: true, shown: undefined }
    const cause = session.told ? 'background' : session.timers.size ? 'timer' : 'other'
    Object.assign(session, { turn, running: true, busy: true, told: false })
    void io.beginTurn(session.id, cause).then(shown => {
      turn.shown = shown
      if (!shown && session.turn === turn) void halt(session, turn)
    })
    return turn
  }

  const end = (session: Session, turn: Turn) => {
    if (!turn.own) return io.endPrompt(session.id, outcome(turn))
    session.turn = undefined
    io.endTurn(session.id, outcome(turn))
  }

  const onAgentEvent = (session: Session, id: string, event: Event) => {
    if (event.type === 'subagent.started') {
      const { toolCallId, agentName, agentDisplayName, agentDescription, model, executionMode, parentId } = event.data
      const parent = parentId !== undefined && session.agents.has(parentId) ? parentId : session.id
      const named = { title: agentDescription ?? agentDisplayName, role: agentName, model }
      works(session, id, { toolCallId, ...named, ...(executionMode === 'background' ? { async: true } : {}) }, parent)
    } else if (event.type === 'assistant.turn_start') works(session, id)
    else {
      const agent = session.agents.get(id)
      if (!agent) return
      if (event.type === 'subagent.completed') rest(session, agent, { stopReason: event.data.cancelled ? 'cancelled' : 'end_turn' })
      if (event.type === 'subagent.failed') rest(session, agent, { error: { message: event.data.error } })
    }
  }

  const onEvent = (session: Session, event: Event) => {
    const { turn } = session
    switch (event.type) {
      case 'assistant.turn_start':
        clearTimeout(turn?.waits)
        // It went on after that error.
        if (turn?.error) say(turn, session.id, { sessionUpdate: 'notice', severity: 'warning', title: turn.error.message })
        delete turn?.error
        ;(turn ?? begin(session)).asked = true
        session.running = session.busy = true
        break
      case 'assistant.idle':
        session.running = false
        session.changed?.()
        if (!turn) break
        turn.aborted = event.data.aborted
        clearTimeout(turn.waits)
        // What still goes on begins another round with its result, unless it is a command that runs on.
        if (!turn.asked || turn.stopped || turn.aborted) break
        turn.waits = setTimeout(() => {
          if (!atWork(session)) end(session, turn)
        }, ATTACHED_MS)
        turn.waits.unref()
        break
      case 'session.idle':
        session.running = session.busy = false
        clearTimeout(turn?.waits)
        // One written to again tells its end only as a notification, and not always.
        for (const agent of session.agents.values()) rest(session, agent)
        session.changed?.()
        if (turn?.own && !turn.stopped) end(session, turn)
        break
      case 'session.error':
        if (turn) turn.error = { message: event.data.message, login: event.data.errorType === 'authentication' }
        break
      case 'system.notification': {
        const { type, agentId } = event.data.kind
        if (!RESULTS.has(type)) break
        const agent = agentId === undefined ? undefined : session.agents.get(agentId)
        if (agent) rest(session, agent)
        clearTimeout(turn?.waits)
        session.told = !turn
        break
      }
      case 'session.schedule_created':
        if (session.timers.size < TIMERS) session.timers.add(event.data.id)
        break
      case 'session.schedule_cancelled':
        session.timers.delete(event.data.id)
        break
      case 'session.compaction_start':
        say(turn, session.id, { sessionUpdate: 'compaction_update', compactionId: event.data.compactionAttemptId })
        break
      case 'session.compaction_complete': {
        const { compactionAttemptId: compactionId, success, outcome: made = 'applied', error } = event.data
        const status = !success ? 'failed' : made === 'applied' ? 'completed' : 'cancelled'
        say(turn, session.id, { sessionUpdate: 'compaction_update', compactionId, status, ...(error ? { error } : {}) })
        break
      }
      default:
    }
  }

  const onAgentUpdate = (session: Session, id: string, update: Record<string, unknown>) => {
    const agent = session.agents.get(id) ?? works(session, id)
    if (!agent) return
    const call = idField.safeParse(update.toolCallId).data
    if (update.sessionUpdate === 'tool_call' && call !== undefined) keep(session.calls, call, id, CALLS)
    say(agent.turn, id, update)
  }

  /** What is the session's own. `true`: it goes no further. */
  const onUpdate = (session: Session, update: Record<string, unknown>): boolean => {
    // It reads what a command left behind before it asks its model.
    if (!session.turn && session.told && update.sessionUpdate === 'tool_call') begin(session)
    const { turn } = session
    const text = unnamed.safeParse(update).data?.content.text
    if (!turn || text === undefined) return false
    // What `halt` asked for.
    if (turn.own && turn.stopped) return true
    const [, kind, line] = LINE.exec(text) ?? []
    if (!kind || !line) return false
    // The error is what the turn ends with.
    if (line === STOPPED_LINE || line === turn.error?.message || line === turn.line) return true
    turn.line = line
    say(turn, session.id, { sessionUpdate: 'notice', severity: kind.toLowerCase(), title: line })
    return true
  }

  return {
    support: () => ({}),
    initialize(params) {
      const known = isRecord(params.clientCapabilities) ? params.clientCapabilities : {}
      const _meta = { ...(isRecord(known._meta) ? known._meta : {}), [EXTENSION]: { interactive: !io.unattended, events: EVENTS } }
      return { ...params, clientCapabilities: { ...known, _meta } }
    },
    get working() {
      const since = Date.now() - KEPT_MS
      return [...sessions.values()].some(
        session => session.promptedAt > since && (session.busy || atWork(session) || (session.timers.size > 0 && !session.stopped)),
      )
    },
    activeSubagent: id => [...sessions.values()].some(session => session.agents.get(id)?.atWork === true),
    prompt(params) {
      const id = String(params.sessionId)
      const session = sessions.get(id) ?? keep(sessions, id, opened(id), SESSIONS, ({ busy, turn }) => !busy && !turn)
      if (session) Object.assign(session, { promptedAt: Date.now(), told: false, stopped: false, turn: { shown: true } })
      return params
    },
    cancelled(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      session.stopped = true
      const { turn } = session
      if (turn?.own) void halt(session, turn)
      else if (turn) turn.stopped = true
      clearTimeout(turn?.waits)
    },
    goesOn(sessionId, result) {
      const session = sessions.get(sessionId)
      const turn = session?.turn
      if (!session || !turn) return undefined
      clearTimeout(turn.waits)
      return (turn.stopped ? settled(session) : Promise.resolve()).then(() => {
        const how = outcome(turn, result)
        if (how instanceof Error) throw how
        return how
      })
    },
    ended(sessionId) {
      const session = sessions.get(sessionId)
      clearTimeout(session?.turn?.waits)
      if (session) session.turn = undefined
    },
    asker(method, params) {
      const asks = method === 'session/request_permission' ? permission.safeParse(params).data : undefined
      const sessionId = asks && sessions.get(asks.sessionId)?.calls.get(asks.toolCall.toolCallId)
      return sessionId === undefined ? undefined : { sessionId }
    },
    observe(method, params) {
      if (method === EVENT_METHOD) {
        const { sessionId = '', agentId } = envelope.safeParse(params).data ?? {}
        const session = sessions.get(sessionId)
        const event = events.safeParse(params).data
        if (!session || !event) return true
        if (event.type === 'assistant.usage' && session.turn) {
          const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = event.data
          const cached = { cachedReadTokens: cacheReadTokens, cachedWriteTokens: cacheWriteTokens }
          const used = { inputTokens, outputTokens, ...cached, thoughtTokens: reasoningTokens }
          session.turn.tokens = addTurnTokens(session.turn.tokens, used)
        } else if (agentId === undefined) onEvent(session, event)
        else onAgentEvent(session, agentId, event)
        return true
      }
      const said = method === 'session/update' ? updateParams.safeParse(params).data : undefined
      if (!said) return
      const session = sessions.get(said.sessionId)
      const mark = isRecord(said.update._meta) ? said.update._meta[EXTENSION] : undefined
      if (!isRecord(mark) || mark.agentId === undefined) return session !== undefined && onUpdate(session, said.update)
      // Never the session's own words, whoever they are of.
      const id = idField.safeParse(mark.agentId).data
      if (session && id !== undefined) onAgentUpdate(session, id, said.update)
      return true
    },
  }
}
