/**
 * What DeepSeek Harness does beyond its ACP server, which answers a stopped prompt while the subagents of it go on, and
 * says nothing of subagents, of the turns it begins by itself, or of its goal. Latch's own plugin in its process
 * (`profiles/dsh-activity.ts`) tells those, and takes notifications of Latch's on the same pipe, which the ACP server
 * passes over. Checked on 0.4.0-rc.2; where a version has no such plugin at work, a stop closes the session instead.
 */
import { OWN_TURN_CAUSES } from '@latch-code/protocol'
import { z } from 'zod'
import { BACKGROUND_UPDATE, RPC, RpcError } from '../../protocol.ts'
import type { AcpDialectFactory, SteerOutcomeWord } from '../dialect.ts'
import { isRecord, RequestTimeout } from '../process.ts'

/** The plugin says these. */
export const DSH_ACTIVITY_METHOD = '_latch/activity'
export const DSH_GOAL_METHOD = '_latch/goal'
export const DSH_ANSWER_METHOD = '_latch/answer'
/** Latch says these; each begins with the same letters, which is how the plugin tells them from ACP's. */
export const DSH_STOP_METHOD = '_latch/stop'
export const DSH_ADD_METHOD = '_latch/add'
export const DSH_WITHDRAW_METHOD = '_latch/withdraw'
export const DSH_RENAME_METHOD = '_latch/rename'
/** The longest line the plugin reads. */
export const DSH_LINE_BYTES = 1024 * 1024

/** How long what a stop ends has to say so before its session is closed, which ends it. */
const REST_MS = 10_000
const CLOSE_MS = 5_000
/** How long the plugin has to say what became of a text it is asked to give back. */
const WITHDRAW_MS = 1_000
/** How long after the person's last message a command in the background keeps the process. */
const KEPT_MS = 7 * 24 * 60 * 60_000
/** The most of each that is kept. The IDs are the agent's. */
const SESSIONS = 32
const SUBAGENTS = 500

const idField = z.string().min(1).max(256)
const flag = z.boolean().catch(false)
/** Where a session stands. `cause`: a turn begins. The one with which everything rests says how the last turn ended. */
const activity = z.object({
  sessionId: idField,
  running: z.boolean(),
  /** A goal goes on by itself, a command runs in the background, one of DSH's own commands is to run or runs. */
  goal: flag,
  jobs: flag,
  command: flag,
  /** It hears Latch. */
  hears: flag,
  cause: z
    .enum([...OWN_TURN_CAUSES, 'user'])
    .optional()
    .catch('other'),
  stopReason: z.enum(['end_turn', 'max_tokens', 'cancelled']).optional().catch(undefined),
  error: z.string().optional().catch(undefined),
})
type Activity = z.infer<typeof activity>
const answer = z.object({
  requestId: z.number().int(),
  outcome: z.enum(['injected', 'promptRequired', 'renamed']).optional().catch(undefined),
  error: z.string().optional().catch(undefined),
})
type Answer = z.infer<typeof answer>
const updateParams = z.object({ sessionId: idField, update: z.looseObject({ sessionUpdate: z.string() }) })
const subagentState = z.object({ sessionId: idField, state: z.object({ state: z.string() }) })
const textBlocks = z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1)

/** A prompt of Latch's, or work DSH began by itself (`own`): a turn, and what its subagents, goal and commands go on with. */
interface Run {
  own?: true
  /** Whether Latch shows it; undefined until it is known. */
  shown: boolean | undefined
  stopped?: true
  waits?: NodeJS.Timeout
  /** A prompt that was answered, and waits for the rest. */
  over?: () => void
}

interface Session {
  readonly id: string
  /** When Latch sent the last prompt; 0 before the first. */
  promptedAt: number
  run?: Run | undefined
  /** What the plugin said last. */
  said?: Activity
  /** Whether each subagent is at work, by its session's ID. */
  readonly subagents: Map<string, boolean>
}

/** Adds to a map that keeps `most`: past it the first that may go does, or nothing is added. Whether it was. */
function keep<T>(map: Map<string, T>, id: string, value: T, most: number, spare: (value: T) => boolean): boolean {
  if (!map.has(id) && map.size >= most) {
    const gone = [...map].find(([, item]) => spare(item))
    if (!gone) return false
    map.delete(gone[0])
  }
  map.set(id, value)
  return true
}

export const dshDialect: AcpDialectFactory = io => {
  const sessions = new Map<string, Session>()
  const answers = new Map<number, (said: Answer) => void>()
  let requests = 0

  const sessionOf = (id: string): Session => {
    const session: Session = sessions.get(id) ?? { id, promptedAt: 0, subagents: new Map() }
    keep(sessions, id, session, SESSIONS, ({ run, said }) => !run && !said?.jobs)
    return session
  }
  const atWork = ({ subagents }: Session) => [...subagents.values()].some(Boolean)
  /** Whose subagent it is. */
  const owner = (subagent: string) => [...sessions.values()].find(({ subagents }) => subagents.has(subagent))

  /** Hands on what is said of a run: nothing of one that Latch does not show. */
  const say = (run: Run | undefined, params: { sessionId: string; update: Record<string, unknown> }) => {
    if (run?.shown !== false) io.report('session/update', params, run && run.shown === undefined ? true : undefined)
  }

  /** What `session/prompt` answers for a run that rests, or the error its last turn ended with. */
  const outcome = ({ said }: Session, run: Run, answered?: unknown): unknown => {
    const result = isRecord(answered) ? answered : {}
    if (run.stopped) return { ...result, stopReason: 'cancelled' }
    // In the words of its ACP server.
    if (said?.error !== undefined) return new RpcError(RPC.internal, `turn failed: ${said.error}`)
    return { ...result, stopReason: said?.stopReason ?? result.stopReason ?? 'end_turn' }
  }

  const end = (session: Session, run: Run) => {
    // The answer to a prompt ends it, unless it was answered.
    if (!run.own && !run.over) return
    clearTimeout(run.waits)
    session.run = undefined
    if (run.own) io.endTurn(session.id, outcome(session, run))
    else run.over?.()
  }

  /**
   * What a stop left behind does not end, or nobody says whether it does. Closing the session ends it; the next prompt
   * opens it in another process. Where that fails nothing says that it ended, so the run stays open, and the process is
   * ended once the stop takes too long.
   */
  const shut = async (session: Session, run: Run) => {
    try {
      await io.request('session/close', { sessionId: session.id }, CLOSE_MS)
    } catch {
      return
    }
    for (const [sessionId, working] of session.subagents) {
      session.subagents.set(sessionId, false)
      const state = { state: 'idle', stopReason: 'cancelled' }
      if (working) say(run, { sessionId: session.id, update: { sessionUpdate: 'subagent_update', sessionId, state } })
    }
    io.quit()
    if (session.run === run) end(session, run)
  }
  const limit = (session: Session, run: Run) => {
    clearTimeout(run.waits)
    run.waits = setTimeout(() => void shut(session, run), session.said?.hears ? REST_MS : 0)
    run.waits.unref()
  }

  const onActivity = (session: Session, said: Activity) => {
    // It says that something goes on in the background, and nothing of what.
    if (said.jobs !== (session.said?.jobs ?? false))
      io.report(BACKGROUND_UPDATE, { sessionId: session.id, work: said.jobs ? [{ id: 'jobs', kind: 'task', label: '' }] : [] })
    session.said = said
    if (said.cause !== undefined && !session.run) {
      const run: Run = { own: true, shown: undefined }
      session.run = run
      void io.beginTurn(session.id, said.cause === 'user' ? 'other' : said.cause).then(shown => {
        run.shown = shown
      })
    }
    if (!said.running && session.run) end(session, session.run)
  }

  /** The answer to a request of Latch's to the plugin, or undefined where none came in time. */
  const answered = (requestId: number, ms: number) =>
    new Promise<Answer | undefined>(resolve => {
      const timer = setTimeout(() => resolve(undefined), Math.max(1, ms))
      timer.unref()
      answers.set(requestId, said => {
        clearTimeout(timer)
        answers.delete(requestId)
        resolve(said)
      })
    })

  return {
    support: () => ({ steer: true, rename: true }),
    get working() {
      const since = Date.now() - KEPT_MS
      return [...sessions.values()].some(({ promptedAt, said }) => promptedAt > since && (said?.running || said?.goal || said?.jobs))
    },
    activeSubagent: id => owner(id)?.subagents.get(id) === true,
    stopSubagent(sessionId) {
      if (!owner(sessionId)) return false
      io.notify(DSH_STOP_METHOD, { sessionId })
      return true
    },
    prompt(params) {
      const session = sessionOf(String(params.sessionId))
      clearTimeout(session.run?.waits)
      session.promptedAt = Date.now()
      session.run = { shown: true }
      return params
    },
    cancel(params) {
      io.notify(DSH_STOP_METHOD, { sessionId: params.sessionId })
      return params
    },
    cancelled(sessionId) {
      const session = sessions.get(sessionId)
      const run = session?.run
      if (!run) return
      run.stopped = true
      if (run.own || run.over) limit(session, run)
    },
    goesOn(sessionId, result) {
      const session = sessions.get(sessionId)
      const run = session?.run
      if (!run) return undefined
      const { said } = session
      // What it began goes on, or may: the rest is told, a moment after the last of it.
      const waits = run.stopped ? !said || said.running || atWork(session) : said?.running && (said.goal || said.command || atWork(session))
      if (!waits) return undefined
      return new Promise<void>(resolve => {
        run.over = resolve
        if (run.stopped) limit(session, run)
      }).then(() => {
        const how = outcome(session, run, result)
        if (how instanceof Error) throw how
        return how
      })
    },
    ended(sessionId) {
      const session = sessions.get(sessionId)
      // What it began by itself right after is another.
      if (!session?.run || session.run.own) return
      clearTimeout(session.run.waits)
      session.run = undefined
    },
    // It pauses, resumes and changes the goal of the turn that runs.
    steerCommands: new Set(['goal']),
    async steer({ sessionId, prompt, timeoutMs, delivery }) {
      const session = sessions.get(sessionId)
      if (!session?.run || !session.said?.hears) return 'promptRequired'
      const blocks = textBlocks.safeParse(prompt).data
      if (!blocks) throw new RpcError(RPC.invalidParams, 'DeepSeek Harness takes only text')
      const text = blocks.map(block => block.text).join('\n\n')
      // Beyond that the plugin does not read it; escaped it is longer.
      if (Buffer.byteLength(JSON.stringify(text)) > DSH_LINE_BYTES - 1_024) return 'promptRequired'
      const requestId = ++requests
      const said = answered(requestId, timeoutMs)
      io.notify(DSH_ADD_METHOD, { sessionId, requestId, text })
      const outcomeOf = (known: Answer | undefined): SteerOutcomeWord =>
        known?.outcome === 'injected' || known?.outcome === 'promptRequired' ? known.outcome : 'unknown'
      const known = await said
      if (known) return outcomeOf(known)
      // Its model reads it with the next step: after a call that runs longer.
      if (delivery) {
        delivery('pending')
        answers.set(requestId, late => {
          answers.delete(requestId)
          const became = outcomeOf(late)
          delivery(became === 'injected' ? 'consumed' : became === 'promptRequired' ? 'not-delivered' : 'unknown')
        })
        return 'injected'
      }
      const taken = answered(requestId, WITHDRAW_MS)
      io.notify(DSH_WITHDRAW_METHOD, { sessionId, requestId })
      return outcomeOf(await taken)
    },
    async rename(sessionId, title, timeoutMs = 10_000) {
      const requestId = ++requests
      const said = answered(requestId, timeoutMs)
      io.notify(DSH_RENAME_METHOD, { sessionId, requestId, title })
      const known = await said
      if (!known) throw new RequestTimeout(DSH_RENAME_METHOD)
      if (known.error !== undefined) throw new RpcError(RPC.internal, known.error)
      return {}
    },
    observe(method, params) {
      if (method === DSH_ACTIVITY_METHOD) {
        const said = activity.safeParse(params).data
        if (said) onActivity(sessionOf(said.sessionId), said)
        return true
      }
      if (method === DSH_ANSWER_METHOD) {
        const said = answer.safeParse(params).data
        if (said) answers.get(said.requestId)?.(said)
        return true
      }
      const said = method === 'session/update' ? updateParams.safeParse(params).data : undefined
      if (!said) return
      const { sessionId, update } = said
      const session = sessions.get(sessionId) ?? owner(sessionId)
      if (!session) return
      if (update.sessionUpdate === 'subagent_update') {
        const { sessionId: id, state } = subagentState.safeParse(update).data ?? {}
        if (id === undefined || !keep(session.subagents, id, state?.state === 'running', SUBAGENTS, working => !working)) return true
      } else if (sessionId === session.id && update.sessionUpdate !== 'compaction_update') return
      say(session.run, said)
      return true
    },
  }
}
