/**
 * goose's own methods beside ACP, and the `session/fork` it answers without announcing it (1.57.0
 * `crates/goose/src/acp/server/`). A subagent of its `delegate` has a session of its own, of which goose passes on only
 * what it asks the person, as if the session asked: its work is read from that session's record.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { RPC, RpcError } from '../../protocol.ts'
import { compareVersions } from '../../semver.ts'
import type { AcpDialectFactory, Asker, DialectIo, SteerOutcomeWord } from '../dialect.ts'
import { isRecord } from '../process.ts'
import { ForkRefused } from '../types.ts'

const STEER_METHOD = '_goose/unstable/session/steer'
const EXPORT_METHOD = '_goose/unstable/session/export'
const RENAME_METHOD = '_goose/unstable/session/rename'
/** What goose tells a client that asks for it: lines of its own, and when a subagent is over. */
const NEWS_METHOD = '_goose/unstable/session/update'
/** The oldest version these were run on. */
const MINIMUM = '1.57.0'
const FORK_TIMEOUT_MS = 60_000
/** How long reading a subagent's record may take, and how long after one reading the next is while it works. */
const READ_TIMEOUT_MS = 5_000
const READ_AGAIN_MS = 2_000
/** A record comes as one line, and whole each time: past this it is not read again, for a line has a limit too. */
const RECORD_CHARS = 8 * 1024 * 1024
/** The most calls of one turn that are told apart from a subagent's. */
const CALLS = 2_000

const idField = z.string().min(1).max(256)
const initialized = z.object({ agentInfo: z.object({ name: z.literal('goose'), version: z.string().max(64) }) })
const update = z.object({ sessionId: idField, update: z.object({ sessionUpdate: z.string() }).loose() })
/** The turn that is running, `null` once it is over; other reports of a session leave the field out. */
const runReport = z.object({ _meta: z.object({ goose: z.object({ activeRunId: idField.nullable() }) }) })
const taken = z.object({ messageId: idField, _meta: z.object({ goose: z.object({ steer: z.literal(true) }) }) })
const steered = z.object({ messageId: idField })
const exported = z.object({ data: z.string() })
const conversation = z.object({
  conversation: z.array(
    z.object({
      role: z.string(),
      /** In whole seconds. */
      created: z.number().int(),
      content: z.array(z.object({ type: z.string() })),
      metadata: z.object({ userVisible: z.boolean().optional(), steer: z.unknown().optional() }).optional(),
    }),
  ),
})

const announced = z.object({ sessionUpdate: z.literal('tool_call'), toolCallId: idField })
const delegated = z.object({ _meta: z.object({ goose: z.object({ subagentSessionId: idField }) }) })
const news = z.object({
  sessionId: idField,
  update: z.object({ status: z.object({ type: z.literal('notice'), message: z.string().trim().min(1) }) }),
})
const permission = z.object({
  sessionId: idField,
  toolCall: z.object({ toolCallId: idField, title: z.string().catch(''), rawInput: z.unknown() }),
})
const inputs = z.record(z.string(), z.unknown()).catch({})
const record = z.object({
  conversation: z.array(
    z.object({
      role: z.string(),
      content: z.array(z.unknown()),
      metadata: z.object({ userVisible: z.boolean().optional() }).optional(),
    }),
  ),
})
/** What a record holds of a session's work, as far as Latch shows a subagent's. */
const work = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('toolRequest'),
    id: idField,
    toolCall: z.object({ value: z.object({ name: z.string(), arguments: inputs }) }),
  }),
  z.object({
    type: z.literal('actionRequired'),
    data: z.object({ actionType: z.string(), id: idField, permission: z.string().optional() }),
  }),
  z.object({
    type: z.literal('toolResponse'),
    id: idField,
    toolResult: z.object({
      error: z.string().optional(),
      value: z.object({ content: z.array(z.unknown()), isError: z.boolean().optional() }).optional(),
    }),
  }),
])

/** A subagent, from the moment goose starts it until the turn is over. */
interface Agent {
  readonly id: string
  /** How many messages of its record were told. */
  told: number
  /** What was told last is text. */
  text: boolean
  /** Its calls without a result, by their ID in the record. */
  readonly open: Map<string, { name: string; input: Record<string, unknown>; asked?: true }>
  /** What it handed back. */
  result?: string
  /** The readings of its record so far, one after the other. */
  read: Promise<void>
  again?: NodeJS.Timeout
  /** Its record is too long to be read again. */
  unread?: true
  over?: true
}

/** What a prompt of Latch's has going on in its session. */
interface Work {
  /** The calls that goose announced: any other it asks about is a subagent's. */
  readonly calls: Set<string>
  readonly agents: Map<string, Agent>
  /** The compaction that is under way. */
  compaction?: string
  stopped?: true
}

/** goose's name for a tool in its titles, and what it says there of the call: the first of these that it was given. */
const toolWords = (name: string) => name.replace('__', ': ').replaceAll('_', ' ')
const TITLED_BY = ['path', 'file', 'command', 'query', 'url', 'uri', 'name', 'pattern', 'source']

function titleOf(name: string, input: Record<string, unknown>): string {
  const about = TITLED_BY.map(key => input[key]).find(value => typeof value === 'string' && value.trim() !== '')
  const [line = ''] = typeof about === 'string' ? about.trim().split('\n') : []
  return line ? `${toolWords(name)} · ${line.length > 60 ? `${line.slice(0, 59)}…` : line}` : toolWords(name)
}

/** A subagent answers through a tool, whose usual input is one `summary`. */
const ANSWERS = /(?:^|__)final_output$/u
const answerOf = (input: Record<string, unknown>): string => {
  const [[key, value] = [], ...more] = Object.entries(input)
  return key === 'summary' && typeof value === 'string' && !more.length ? value : JSON.stringify(input)
}

/** One session's turn: its run, the additions goose has said it took, and those still waiting for that. */
interface Turn {
  runId: string
  taken: Set<string>
  waiting: Map<string, (taken: boolean) => void>
}

/**
 * The time to cut the source's record at, which removes every message from that second on (`truncate_conversation`): the
 * second in which its first turn after `before` began. goose keeps whole seconds, so a cut is refused where one second
 * holds both sides of it.
 */
function cutAt(data: string, before: number): number {
  let raw: unknown
  try {
    raw = JSON.parse(data)
  } catch {
    // Refused below, as any other record that cannot be read.
  }
  const parsed = conversation.safeParse(raw)
  if (!parsed.success) throw new ForkRefused('它的记录读不懂')
  const messages = parsed.data.conversation
  const opens = ({ role, content, metadata }: (typeof messages)[number]) =>
    role === 'user' && metadata?.userVisible !== false && !metadata?.steer && content.some(block => block.type !== 'toolResponse')
  const second = Math.floor(before / 1000)
  const first = messages.findIndex(message => message.created >= second && opens(message))
  if (first < 0) throw new ForkRefused('它的记录里找不到下一轮')
  const cut = messages[first]!.created
  const next = messages.findIndex((message, index) => index > first && opens(message))
  // A whole turn within the second of `before` may be the last one to keep as well as the first to leave out.
  const unsure = cut === second && next > 0 && messages.slice(first, next).every(message => message.created === cut)
  if (unsure || messages.slice(0, first).some(message => message.created >= cut))
    throw new ForkRefused('前后两轮在同一秒里，它的记录分不开')
  return cut
}

async function fork(io: DialectIo, params: Record<string, unknown>, timeoutMs = FORK_TIMEOUT_MS): Promise<unknown> {
  const { sessionId, cwd, mcpServers } = params
  const deadline = Date.now() + timeoutMs
  let conversationBefore: number | undefined
  if (params.whole !== true) {
    const before = Date.parse(String(params.before))
    if (Number.isNaN(before)) throw new ForkRefused('来源会话没有记下下一轮开始的时间')
    const record = exported.safeParse(await io.request(EXPORT_METHOD, { sessionId }, timeoutMs))
    if (!record.success) throw new ForkRefused('它的记录读不懂')
    conversationBefore = cutAt(record.data.data, before)
  }
  return io.request(
    'session/fork',
    { sessionId, cwd, mcpServers, ...(conversationBefore === undefined ? {} : { _meta: { conversationBefore } }) },
    Math.max(1, deadline - Date.now()),
  )
}

export const gooseDialect: AcpDialectFactory = io => {
  const turns = new Map<string, Turn>()
  const works = new Map<string, Work>()

  /** Tells what the record of a subagent holds beyond what was told. */
  const tell = (agent: Agent, data: string) => {
    const { conversation: messages } = record.parse(JSON.parse(data))
    const say = (update: Record<string, unknown>) => io.report('session/update', { sessionId: agent.id, update })
    // A compaction may leave a shorter one, all of it old.
    const fresh = messages.slice(agent.told).map(({ role, content, metadata }) => ({
      spoken: role === 'assistant' && metadata?.userVisible !== false,
      items: content.flatMap(item => work.safeParse(item).data ?? []),
    }))
    agent.told = messages.length
    const asks = new Set(
      fresh.flatMap(({ items }) =>
        items.flatMap(item => (item.type === 'actionRequired' && item.data.permission === undefined ? [item.data.id] : [])),
      ),
    )
    for (const { spoken, items } of fresh)
      for (const item of items) {
        if (item.type === 'text') {
          // Its answer once more, as text.
          if (!spoken || !item.text || agent.result !== undefined) continue
          say({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: agent.text ? `\n\n${item.text}` : item.text } })
          agent.text = true
          continue
        }
        agent.text = false
        if (item.type === 'toolRequest') {
          const { name, arguments: input } = item.toolCall.value
          agent.open.set(item.id, { name, input })
          const status = asks.has(item.id) ? 'pending' : 'in_progress'
          say({ sessionUpdate: 'tool_call', toolCallId: item.id, name, title: titleOf(name, input), rawInput: input, status })
        } else if (item.type === 'actionRequired') {
          const { id: toolCallId, permission: allowed } = item.data
          if (allowed?.startsWith('allow') && agent.open.has(toolCallId))
            say({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' })
        } else {
          const call = agent.open.get(item.id)
          if (!call) continue
          agent.open.delete(item.id)
          const { error, value } = item.toolResult
          const failed = !value || value.isError === true
          if (!failed && ANSWERS.test(call.name)) agent.result = answerOf(call.input)
          const content = (value?.content ?? [{ type: 'text', text: error ?? '' }]).map(block => ({ type: 'content', content: block }))
          say({ sessionUpdate: 'tool_call_update', toolCallId: item.id, status: failed ? 'failed' : 'completed', content })
        }
      }
  }

  const read = (agent: Agent): Promise<void> => {
    agent.read = agent.read.then(async () => {
      clearTimeout(agent.again)
      if (agent.unread) return
      try {
        const { data } = exported.parse(await io.request(EXPORT_METHOD, { sessionId: agent.id }, READ_TIMEOUT_MS))
        if (data.length > RECORD_CHARS) agent.unread = true
        tell(agent, data)
        if (agent.over || agent.unread) return
        // The longer it is, the rarer.
        agent.again = setTimeout(read, READ_AGAIN_MS + data.length / 500, agent)
        agent.again.unref()
      } catch {
        // Read again when it asks something, and when it is over.
      }
    })
    return agent.read
  }

  /** A subagent is over: what its record holds comes first. `said`: the answer goose told, for when that does not have it. */
  const rest = (sessionId: string, agent: Agent, state: Record<string, unknown>, said?: string) => {
    if (agent.over) return
    agent.over = true
    agent.read = read(agent).then(() => {
      const result = agent.result ?? said
      const update = {
        sessionUpdate: 'subagent_update',
        sessionId: agent.id,
        state: { state: 'idle', ...state },
        ...(result ? { result } : {}),
      }
      io.report('session/update', { sessionId, update })
    })
  }

  /** With the turn its subagents are over, of which goose does not say it for one that was stopped. */
  const settled = (sessionId: string, { agents, stopped }: Work, failed?: true): Promise<unknown> => {
    for (const agent of agents.values()) rest(sessionId, agent, { stopReason: stopped || failed ? 'cancelled' : 'end_turn' })
    return Promise.all([...agents.values()].map(agent => agent.read))
  }

  const compacts = (sessionId: string, turn: Work, status: 'in_progress' | 'completed' | 'failed') => {
    const compactionId = (turn.compaction ??= randomUUID())
    if (status !== 'in_progress') delete turn.compaction
    io.report('session/update', { sessionId, update: { sessionUpdate: 'compaction_update', compactionId, status } })
  }

  const onNotice = (sessionId: string, message: string) => {
    const turn = works.get(sessionId)
    const [, id, how, said = ''] = /^Subagent (\S+) (completed|failed):?\s*(.*)$/su.exec(message) ?? []
    const agent = id === undefined ? undefined : turn?.agents.get(id)
    if (agent && how === 'failed') rest(sessionId, agent, { error: { message: said } })
    else if (agent) rest(sessionId, agent, { stopReason: 'end_turn' }, said)
    else if (/^(?:Running subagent|Subagent) /u.test(message) || message.startsWith('Context compacted')) return
    else if (turn && message.startsWith('Exceeded auto-compact threshold')) compacts(sessionId, turn, 'in_progress')
    else if (message === 'Compaction complete') {
      if (turn?.compaction !== undefined) compacts(sessionId, turn, 'completed')
    } else {
      const [title = '', ...more] = message.split('\n')
      const description = more.join('\n').trim()
      io.report('session/update', { sessionId, update: { sessionUpdate: 'notice', title, ...(description ? { description } : {}) } })
    }
  }

  const onUpdate = (turn: Work, report: Record<string, unknown>) => {
    const call = announced.safeParse(report).data?.toolCallId
    if (call !== undefined && turn.calls.size < CALLS) turn.calls.add(call)
    const id = report.sessionUpdate === 'tool_call_update' ? delegated.safeParse(report).data?._meta.goose.subagentSessionId : undefined
    if (id === undefined || turn.agents.has(id)) return
    const agent: Agent = { id, told: 0, text: false, open: new Map(), read: Promise.resolve() }
    turn.agents.set(id, agent)
    void read(agent)
  }

  /** The subagent that has such a call open and was not asked about it yet, once their records tell. */
  const askerOf = async (agents: Agent[], { title, rawInput }: z.infer<typeof permission>['toolCall']): Promise<Asker | undefined> => {
    await Promise.all(agents.map(read))
    for (const { id: sessionId, open } of agents)
      for (const [toolCallId, call] of open) {
        if (call.asked || !title.startsWith(toolWords(call.name)) || !isDeepStrictEqual(call.input, inputs.parse(rawInput))) continue
        call.asked = true
        return { sessionId, toolCallId }
      }
    return agents.length === 1 ? { sessionId: agents[0]!.id } : undefined
  }

  /** What was not taken when a turn ends is dropped with it, and never reaches the model. */
  const end = (sessionId: string) => {
    const turn = turns.get(sessionId)
    turns.delete(sessionId)
    for (const settle of turn?.waiting.values() ?? []) settle(false)
  }
  return {
    support(answer) {
      const parsed = initialized.safeParse(answer)
      if (!parsed.success || (compareVersions(parsed.data.agentInfo.version, MINIMUM) ?? -1) < 0) return {}
      return { steer: true, steerAttachments: true, fork: true, rename: true }
    },
    initialize(params) {
      const known = isRecord(params.clientCapabilities) ? params.clientCapabilities : {}
      const _meta = { ...(isRecord(known._meta) ? known._meta : {}), goose: { customNotifications: true } }
      return { ...params, clientCapabilities: { ...known, _meta } }
    },
    prompt(params) {
      works.set(String(params.sessionId), { calls: new Set(), agents: new Map() })
      return params
    },
    cancelled(sessionId) {
      const turn = works.get(sessionId)
      if (turn) turn.stopped = true
    },
    goesOn(sessionId, result) {
      const turn = works.get(sessionId)
      return turn?.agents.size ? settled(sessionId, turn).then(() => result) : undefined
    },
    asker(method, params) {
      const asks = method === 'session/request_permission' ? permission.safeParse(params).data : undefined
      const turn = asks && works.get(asks.sessionId)
      if (!turn || turn.calls.has(asks.toolCall.toolCallId)) return undefined
      const agents = [...turn.agents.values()].filter(agent => !agent.over)
      return agents.length ? askerOf(agents, asks.toolCall) : undefined
    },
    observe(method, params) {
      if (method === NEWS_METHOD) {
        const said = news.safeParse(params).data
        if (said) onNotice(said.sessionId, said.update.status.message)
        return true
      }
      if (method !== 'session/update') return
      const parsed = update.safeParse(params)
      if (!parsed.success) return
      const { sessionId, update: report } = parsed.data
      const turn = works.get(sessionId)
      if (turn) onUpdate(turn, report)
      if (report.sessionUpdate === 'session_info_update') {
        const run = runReport.safeParse(report).data?._meta.goose.activeRunId
        if (run === undefined || run === turns.get(sessionId)?.runId) return
        end(sessionId)
        if (run !== null) turns.set(sessionId, { runId: run, taken: new Set(), waiting: new Map() })
      } else if (report.sessionUpdate === 'user_message_chunk') {
        const messageId = taken.safeParse(report).data?.messageId
        const turn = turns.get(sessionId)
        if (messageId === undefined || !turn) return
        turn.taken.add(messageId)
        turn.waiting.get(messageId)?.(true)
      }
    },
    async steer({ sessionId, prompt, timeoutMs, delivery }) {
      const turn = turns.get(sessionId)
      if (!turn) return 'promptRequired'
      const deadline = Date.now() + timeoutMs
      let answer: unknown
      try {
        answer = await io.request(STEER_METHOD, { sessionId, prompt, expectedRunId: turn.runId }, timeoutMs)
      } catch (error) {
        // The turn ended before the text arrived, or another began.
        if (error instanceof RpcError && error.code === RPC.invalidParams) return 'promptRequired'
        throw error
      }
      const messageId = steered.safeParse(answer).data?.messageId
      if (messageId === undefined) return 'unknown'
      // goose only queues it: the model has it once it comes back as a message of the conversation.
      if (turn.taken.has(messageId)) return 'injected'
      if (turns.get(sessionId) !== turn) return 'promptRequired'
      return new Promise<SteerOutcomeWord>(resolve => {
        // It cannot be taken back: a tool that runs longer leaves it queued, to be read after.
        const timer = setTimeout(
          () => {
            delivery?.('pending')
            resolve(delivery ? 'injected' : 'unknown')
            turn.waiting.set(messageId, taken => {
              turn.waiting.delete(messageId)
              delivery?.(taken ? 'consumed' : 'not-delivered')
            })
          },
          Math.max(1, deadline - Date.now()),
        )
        timer.unref()
        turn.waiting.set(messageId, taken => {
          clearTimeout(timer)
          turn.waiting.delete(messageId)
          resolve(taken ? 'injected' : 'promptRequired')
        })
      })
    },
    ended(sessionId) {
      end(sessionId)
      const turn = works.get(sessionId)
      if (!turn) return
      works.delete(sessionId)
      if (turn.compaction !== undefined) compacts(sessionId, turn, 'failed')
      void settled(sessionId, turn, true)
    },
    fork: (params, timeoutMs) => fork(io, params, timeoutMs),
    rename: (sessionId, title, timeoutMs) => io.request(RENAME_METHOD, { sessionId, title }, timeoutMs),
  }
}
