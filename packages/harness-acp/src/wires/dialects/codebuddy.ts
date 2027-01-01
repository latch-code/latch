/**
 * What CodeBuddy Code puts beside ACP in the `_meta` of its session updates: the turns it begins by itself and the
 * members of its agent teams, written from its ACP documentation (docs/cli/acp, 2026-12). Text added to a turn
 * (2.134.0) is not in there and is sent as other clients of it do. Nothing here has been checked against a running program.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { LatchError, RPC, RpcError } from '../../protocol.ts'
import { ELICITATION_METHOD } from '../../questions.ts'
import type { AcpDialectFactory } from '../dialect.ts'
import { isRecord } from '../process.ts'
import { saysOfTurn } from '../types.ts'

const TURN = 'codebuddy.ai/unsolicitedTurn'
const REQUEST = 'codebuddy.ai/requestId'
const TEAM = 'codebuddy.ai/teamUpdate'
const MEMBER = 'codebuddy.ai/memberEvent'
/** The documentation names the end of a turn `session_end` without showing the message, so both places it can stand are read. */
const END = 'session_end'
const END_KEYS = [END, `codebuddy.ai/${END}`]
const STEER_METHOD = 'session/steer'
/** How long CodeBuddy has to say whether it knows that method. */
const PROBE_MS = 2_000

/** How long a turn or a member may say nothing before Latch stops waiting for it. A long command may print nothing. */
const SILENT_MS = 30 * 60_000
/** Members kept for one session, those of teams that are gone included. */
const MEMBERS = 64
/** Sessions kept. A process runs one of Latch's; the IDs are the agent's. */
const SESSIONS = 32

const idField = z.string().min(1).max(256)
const nameField = z.string().trim().min(1).max(200)
const updateParams = z.object({ sessionId: idField, update: z.object({ sessionUpdate: z.string() }).loose() })
const beginning = z.object({ requestId: idField })
const teamUpdate = z.discriminatedUnion('type', [
  z.object({ type: z.literal('member_status_change'), teamName: nameField, members: z.array(z.unknown()) }),
  z.object({ type: z.enum(['team_created', 'team_deleted']), teamName: nameField }),
])
const memberStatus = z.object({ name: nameField, status: z.string().max(64), description: z.string().optional().catch(undefined) })
const steered = z.object({ steered: z.boolean() })

interface Turn {
  requestId: string
  refused?: true
  timer?: NodeJS.Timeout
}

interface Member {
  /** The session ID its row and what it does are known by; CodeBuddy sends them on the session of the team. */
  id: string
  name: string
  /** Unknown while only its own words were seen. */
  team?: string
  description?: string
  running: boolean
  /** Its team is gone: a member of that name in a later team is another one. */
  gone?: true
  /** What its row was last told. Forgotten for one still at work when a turn ends: the runtime no longer shows it so. */
  told?: string
  timer?: NodeJS.Timeout
}

interface Session {
  /** Latch sent it a prompt. Before that, what a member says or is said to do comes with the history of a session just opened. */
  used: boolean
  /** A prompt is running. */
  prompted: boolean
  /** What it asks the person and has no answer to yet. */
  asking: number
  turn?: Turn
  /** The last turn Latch did not take or stopped waiting for: whatever else it says is dropped. */
  dropped?: string
  members: Member[]
}

/** Only `running` is documented. The rest are read as the words they are; any other says that the member no longer works. */
function memberState(status: string): Record<string, unknown> {
  if (status === 'running') return { state: 'running' }
  if (status === 'failed' || status === 'error') return { state: 'idle', error: 'failed' }
  if (status === 'cancelled' || status === 'canceled' || status === 'stopped') return { state: 'idle', stopReason: 'cancelled' }
  return { state: 'idle', stopReason: 'end_turn' }
}

export const codebuddyDialect: AcpDialectFactory = io => {
  const sessions = new Map<string, Session>()
  let made = 0

  const open = (sessionId: string): Session | undefined => {
    let session = sessions.get(sessionId)
    if (session) return session
    if (sessions.size >= SESSIONS) {
      const still = [...sessions].find(
        ([, item]) => !item.prompted && !item.turn && !item.asking && !item.members.some(member => member.running),
      )
      if (!still) return undefined
      sessions.delete(still[0])
    }
    session = { used: false, prompted: false, asking: 0, members: [] }
    sessions.set(sessionId, session)
    return session
  }

  const forgetTold = (session: Session) => {
    for (const member of session.members) if (member.running) delete member.told
  }

  const endTurn = (sessionId: string, session: Session, result: unknown) => {
    clearTimeout(session.turn?.timer)
    delete session.turn
    forgetTold(session)
    io.endTurn(sessionId, result)
  }

  /**
   * Waits for the next word of a turn that is shown, or of a member, whose work the turn may wait for. Not while the
   * person is asked, however long they take.
   */
  const listen = (sessionId: string, session: Session) => {
    const { turn } = session
    if (!turn || turn.refused) return
    clearTimeout(turn.timer)
    if (session.asking > 0) return
    turn.timer = setTimeout(() => {
      if (session.turn !== turn) return
      session.dropped = turn.requestId
      // It may still be at work, where nobody would see it.
      io.notify('session/cancel', { sessionId })
      const minutes = SILENT_MS / 60_000
      endTurn(sessionId, session, new LatchError(`CodeBuddy 自己开始的这一轮 ${minutes} 分钟没有消息，Latch 已停止它。`, RPC.internal))
    }, SILENT_MS)
    turn.timer.unref()
  }

  const beginTurn = (sessionId: string, session: Session, requestId: string) => {
    // One that begins while a prompt runs is part of that prompt's turn.
    if (session.prompted || session.turn?.requestId === requestId) return
    if (session.turn) endTurn(sessionId, session, { stopReason: 'end_turn' })
    const turn: Turn = { requestId }
    session.turn = turn
    void io.beginTurn(sessionId, 'background').then(taken => {
      if (taken || session.turn !== turn) return
      clearTimeout(turn.timer)
      turn.refused = true
      session.dropped = requestId
    })
    listen(sessionId, session)
  }

  const tell = (sessionId: string, member: Member, state: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const { id, name, description } = member
    const update = { sessionUpdate: 'subagent_update', sessionId: id, title: name, ...(description ? { description } : {}), state, ...more }
    const said = JSON.stringify(update)
    if (member.told === said) return
    member.told = said
    io.report('session/update', { sessionId, update })
  }

  /** Follows a member while it works; its process is kept that long. */
  const follow = (sessionId: string, member: Member) => {
    clearTimeout(member.timer)
    if (!member.running) return
    member.timer = setTimeout(() => {
      member.running = false
      tell(sessionId, member, { state: 'idle', error: 'failed' }, { error: `${SILENT_MS / 60_000} 分钟没有它的消息，Latch 不再等它。` })
    }, SILENT_MS)
    member.timer.unref()
  }

  const add = (session: Session, name: string, team?: string): Member | undefined => {
    if (session.members.length >= MEMBERS) {
      const over = session.members.findIndex(member => !member.running)
      if (over < 0) return undefined
      session.members.splice(over, 1)
    }
    const member: Member = { id: `codebuddy-member-${++made}`, name, running: true, ...(team ? { team } : {}) }
    session.members.push(member)
    return member
  }

  const setMember = (sessionId: string, session: Session, team: string, raw: unknown) => {
    const status = memberStatus.safeParse(raw).data
    if (!status) return
    const running = status.status === 'running'
    let member = session.members.findLast(item => !item.gone && item.name === status.name && (item.team ?? team) === team)
    // A team is reported whole, with those whose work was over before Latch heard of them.
    if (!member && running) member = add(session, status.name, team)
    if (!member) return
    member.team = team
    if (status.description) member.description = status.description.slice(0, 500)
    member.running = running
    tell(sessionId, member, memberState(status.status))
    follow(sessionId, member)
  }

  const onTeam = (sessionId: string, session: Session, raw: unknown) => {
    const team = teamUpdate.safeParse(raw).data
    if (!team) return
    if (team.type === 'member_status_change') {
      for (const member of team.members.slice(0, MEMBERS)) setMember(sessionId, session, team.teamName, member)
      return
    }
    for (const member of session.members) {
      if (member.team !== team.teamName) continue
      member.gone = true
      if (!member.running) continue
      member.running = false
      tell(sessionId, member, { state: 'idle', stopReason: 'cancelled' })
      follow(sessionId, member)
    }
  }

  /** What a member says or does, on a session of its own as the runtime knows a subagent's. */
  const onMember = (sessionId: string, session: Session, name: string, update: Record<string, unknown>) => {
    const member =
      session.members.findLast(item => item.name === name && item.running)
      ?? session.members.findLast(item => item.name === name)
      ?? add(session, name)
    if (!member) return
    if (member.running) {
      if (member.told === undefined) tell(sessionId, member, { state: 'running' })
      follow(sessionId, member)
    }
    io.report('session/update', { sessionId: member.id, update })
  }

  const atWork = (is: (member: Member) => boolean) => {
    for (const session of sessions.values()) if (session.members.some(member => member.running && is(member))) return true
    return false
  }

  /** `by`: one more thing it asks the person, or one less. */
  const asks = (method: string, params: unknown, by: 1 | -1) => {
    const sessionId = isRecord(params) ? String(params.sessionId) : ''
    const session = sessions.get(sessionId)
    if (!session) return
    if (method === 'session/request_permission' || method === ELICITATION_METHOD) session.asking = Math.max(0, session.asking + by)
    listen(sessionId, session)
  }

  return {
    // `initialize` says nothing of it. Without parameters nothing is added: a version that has the method refuses them.
    async support() {
      try {
        await io.request(STEER_METHOD, {}, PROBE_MS)
      } catch (error) {
        if (error instanceof RpcError && error.code === RPC.invalidParams) return { steer: true }
      }
      return {}
    },
    async steer({ sessionId, prompt, timeoutMs }) {
      let answer: unknown
      try {
        answer = await io.request(STEER_METHOD, { sessionId, contentBlocks: prompt, clientUserMessageId: randomUUID() }, timeoutMs)
      } catch (error) {
        // Refused: no turn runs any more, or it takes nothing now.
        if (error instanceof RpcError) return 'promptRequired'
        throw error
      }
      const said = steered.safeParse(answer).data
      // It takes no command, and nothing while it compacts.
      return said ? (said.steered ? 'injected' : 'promptRequired') : 'unknown'
    },
    get working() {
      return atWork(() => true)
    },
    activeSubagent: sessionId => atWork(member => member.id === sessionId),
    prompt(params) {
      const session = open(String(params.sessionId))
      if (session) session.used = session.prompted = true
      return params
    },
    ended(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      session.prompted = false
      forgetTold(session)
    },
    answer(method, params) {
      asks(method, params, 1)
      return undefined
    },
    answered: (method, params) => asks(method, params, -1),
    observe(method, params) {
      if (method !== 'session/update') return
      const parsed = updateParams.safeParse(params)
      if (!parsed.success) return
      const { sessionId, update } = parsed.data
      const meta = isRecord(update._meta) ? update._meta : {}
      if (meta[MEMBER] !== undefined) {
        // Never the session's own words, whoever they are of.
        const name = nameField.safeParse(meta[MEMBER]).data
        const session = sessions.get(sessionId)
        if (name !== undefined && session?.used) {
          onMember(sessionId, session, name, update)
          listen(sessionId, session)
        }
        return true
      }
      const begins = beginning.safeParse(meta[TURN]).data
      const session = begins ? open(sessionId) : sessions.get(sessionId)
      if (!session) return
      if (begins) beginTurn(sessionId, session, begins.requestId)
      if (meta[TEAM] !== undefined && session.used) onTeam(sessionId, session, meta[TEAM])
      const { turn } = session
      const marks = update.sessionUpdate === END ? update : END_KEYS.map(key => meta[key]).find(value => value != null && value !== false)
      const of = [isRecord(marks) ? marks.requestId : undefined, meta[REQUEST]].find(id => typeof id === 'string')
      if (turn && marks !== undefined && (of === undefined || of === turn.requestId))
        endTurn(sessionId, session, { stopReason: 'end_turn' })
      else if (!begins) listen(sessionId, session)
      return of !== undefined && of === session.dropped && saysOfTurn(sessionId, method, params)
    },
  }
}
