import { z } from 'zod'
import { GOAL_UPDATE } from '../protocol.ts'
import {
  DSH_ACTIVITY_METHOD,
  DSH_ADD_METHOD,
  DSH_ANSWER_METHOD,
  DSH_GOAL_METHOD,
  DSH_LINE_BYTES,
  DSH_RENAME_METHOD,
  DSH_STOP_METHOD,
  DSH_WITHDRAW_METHOD,
} from '../wires/dialects/dsh.ts'
import type { SessionUpdate } from './types.ts'

/** dsh's own commands that Latch does not run: their parts of the interface are its web page's. */
export const DSH_HIDDEN_COMMANDS = ['export', 'feedback', 'permission', 'plan'] as const

/** A moment without anything new before the work of a session counts as over, and as long as a goal may take for its next round. */
const QUIET_MS = 50
const ROUND_MS = 2_000
/** What a row of a subagent keeps of one text at most, and of a call's input. */
const TEXT_CHARS = 64 * 1024
const INPUT_CHARS = 256 * 1024
const SUBAGENTS = 500

// dsh's ACP server passes on what its own agent says and does, answers a stopped prompt while the subagents of it go on,
// and tells nothing of subagents, of a goal, or of the turns it begins by itself (0.4.0-rc.2 `dsh-acp/src/session.ts`).
// This plugin tells `wires/dialects/dsh.ts` those from the events every plugin gets, and does what that asks: it reads
// the same pipe beside the ACP server, which passes over notifications it does not know. Nothing it does widens what the
// session may do. A service that a version does not have leaves only its own part out.
export const ACTIVITY_SOURCE = `import { randomUUID } from 'node:crypto'
export const name = 'latch-activity'
export function apply(ctx, config = {}) {
  /** Sessions a client opened, and the subagents under them, by the ID of each. */
  const roots = new Map()
  const subagents = new Map()
  const labels = new Map()
  /** Per session, its calls that start a subagent and have not. */
  const delegations = new Map()
  const hidden = new Set(${JSON.stringify(DSH_HIDDEN_COMMANDS)})
  let hears = false

  const write = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n')
  const update = (sessionId, update) => write('session/update', { sessionId, update })
  const service = name => {
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }
  /** What a version of dsh does otherwise is left out: nothing here may fail what dsh does. */
  const guarded = (what, work) => {
    try {
      return work()
    } catch (error) {
      console.error('latch-activity', what, error)
    }
  }
  const on = (event, listener) => ctx.on(event, (...said) => void guarded(event, () => listener(...said)))
  const clip = text => String(text).slice(0, ${TEXT_CHARS})
  const words = error => clip(error?.message ?? error)
  const texts = blocks => (Array.isArray(blocks) ? blocks : []).filter(block => block?.type === 'text' && block.text).map(block => clip(block.text))
  const kindOf = message => message.source?.kind
  const rootOf = agent => {
    const root = roots.get(agent?.session?.header?.id)
    return root?.agent === agent ? root : undefined
  }

  // ---- where a session stands

  const atWork = root => [...subagents.values()].filter(subagent => subagent.root === root && subagent.atWork)
  const commanded = root => root.line !== undefined || root.command !== undefined
  const busy = root => root.agent.status !== 'idle' || commanded(root) || atWork(root).length > 0
  const say = (root, more) => {
    const now = { running: root.running, goal: root.armed, jobs: root.jobs, command: commanded(root), hears }
    const said = JSON.stringify(now)
    if (!more && said === root.said) return
    root.said = said
    write(${JSON.stringify(DSH_ACTIVITY_METHOD)}, { sessionId: root.id, ...now, ...more })
  }
  /** Tells that a session rests once nothing of it went on for a moment, and what it wrote is out. */
  const look = root => {
    clearTimeout(root.timer)
    if (!root.running || busy(root)) return
    root.timer = setTimeout(() => {
      if (busy(root)) return
      if (process.stdout.writableLength > 0) return look(root)
      root.running = false
      say(root, root.end ?? { stopReason: 'end_turn' })
    }, root.armed ? ${ROUND_MS} : ${QUIET_MS})
    root.timer.unref()
  }
  const begin = (root, turn, cause) => {
    if (root.turn === turn) return
    clearTimeout(root.timer)
    if (!root.running) root.end = undefined
    root.turn = turn
    root.running = true
    say(root, { cause })
  }
  const ended = ({ kind, error }) =>
    kind === 'error'
      ? { error: words(error) }
      : { stopReason: kind === 'max-tokens' ? 'max_tokens' : kind === 'completed' || kind === 'blocked' ? 'end_turn' : 'cancelled' }

  // ---- its goal and its commands in the background

  const goalOf = root => {
    try {
      return service('goals')?.get(root.agent)
    } catch {
      return undefined
    }
  }
  const tellGoal = (root, always) => {
    const goal = goalOf(root)
    root.armed = goal?.phase === 'active' && goal.activation === 'armed'
    const reason = goal?.blockedReason?.message
    const status = goal?.phase === 'active' && !root.armed ? 'paused' : goal?.phase
    const told = goal ? { objective: goal.objective, status, ...(reason ? { reason } : {}) } : null
    const said = JSON.stringify(told)
    if (said !== root.goal && (told || root.goal !== undefined || always)) write(${JSON.stringify(DSH_GOAL_METHOD)}, { sessionId: root.id, goal: told })
    root.goal = said
    say(root)
    look(root)
  }
  let watched = false
  const watchJobs = () => {
    const jobs = watched ? undefined : service('jobs')
    if (!jobs?.events) return
    watched = true
    jobs.events.subscribe({ owners: 'all' }, ({ type, job }) => {
      const root = type === 'output' || type === 'progress' ? undefined : roots.get(job.owner)
      if (!root) return
      root.jobs = jobs
        .list(root.id)
        .some(({ owner, attached, status }) => owner === root.id && !attached && (status === 'running' || status === 'stopping'))
      say(root)
    })
  }

  // ---- dsh's own commands, which its ACP server hands its model as words

  const commandOf = (root, text) => {
    const name = config.commands === 'off' ? undefined : /^\\/([a-z][a-z0-9_-]*)(?=$|[\\t\\n\\r ])/.exec(text)?.[1]
    if (name === undefined || hidden.has(name)) return undefined
    return service('commands')?.list(root.agent).find(command => command.name === name)?.name
  }
  /** Runs one as a person's, not as the agent's that is at work, and tells what it answers. */
  const execute = async (root, { text, name, attached }, signal) => {
    let said
    try {
      const run = () => service('commands').execute(root.agent, text, [], signal)
      const agents = service('agents')
      said = attached
        ? '/' + name + ' does not accept attachments'
        : (await (agents?.withoutInitiator ? agents.withoutInitiator(run) : run()))?.result?.text
    } catch (error) {
      said = words(error)
    }
    if (said && !signal.aborted)
      update(root.id, { sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text: clip(said) } })
  }
  /** What waits for the next message of the person: it is put back, and begins nothing until then. */
  const later = (root, messages) => {
    for (const message of [...messages].reverse()) {
      root.kept.add(message.id)
      root.agent.inbox.prepend('next-step', message)
    }
  }
  /** Something came while the agent ended a turn without its model, which begins no turn then. */
  const waits = root =>
    [...root.agent.inbox.nextStep, ...root.agent.inbox.nextTurn].some(
      message =>
        !root.kept.has(message.id)
        && (kindOf(message) === 'user' || kindOf(message) === 'goal' || (!root.stopped && WAKES.has(kindOf(message)))),
    )
  const WAKES = new Set(['agent-message', 'schedule', 'subagent-settled', 'team-message', 'tool-jobs'])
  const wake = root => {
    if (waits(root)) root.agent.wake?.()
  }

  const causeOf = kinds => {
    if (kinds.includes('user')) return 'user'
    if (kinds.includes('goal')) return 'goal'
    if (kinds.includes('schedule')) return 'timer'
    return kinds.some(kind => WAKES.has(kind)) ? 'background' : 'other'
  }
  /** What a turn begins with. Whether it ends there, before the model reads any of it. */
  const endsEarly = ({ agent, messages, turn, step, signal }) => {
    const root = step === 1 && messages.length && !signal.aborted ? rootOf(agent) : undefined
    if (!root) return false
    const cause = causeOf(messages.map(kindOf))
    if (cause === 'user') root.stopped = false
    else if (root.stopped && cause !== 'goal') {
      // What was under way when the person stopped it is over: nothing begins with that by itself.
      later(root, messages)
      root.quiet = turn
      root.hushed = true
      return true
    }
    begin(root, turn, cause)
    const typed = messages.filter(message => kindOf(message) === 'user')
    const [text] = typed.length === 1 ? texts(typed[0].content) : []
    const command = text === undefined ? undefined : commandOf(root, text)
    if (command === undefined) {
      root.kept.clear()
      return false
    }
    // It runs once the agent is idle, as some need it to be, and its model reads none of it.
    later(root, messages.filter(message => message !== typed[0]))
    root.quiet = turn
    root.line = { text, name: command, attached: typed[0].content.length > 1 }
    say(root)
    return true
  }
  ctx.on(
    'agent/pre-step',
    async (step, next) => (guarded('agent/pre-step', () => endsEarly(step)) ? { kind: 'enter', messages: [] } : next()),
    { prepend: true },
  )
  on('agent/status', ({ agent, status }) => {
    const root = rootOf(agent)
    if (!root || status !== 'idle') return
    const { line, hushed } = root
    root.hushed = false
    if (line === undefined) {
      if (hushed) wake(root)
    } else {
      root.line = undefined
      root.command = new AbortController()
      void execute(root, line, root.command.signal).then(() => {
        root.command = undefined
        say(root)
        wake(root)
        look(root)
      })
    }
    look(root)
  })

  // ---- what Latch asks

  const answer = (sessionId, requestId, said) => write(${JSON.stringify(DSH_ANSWER_METHOD)}, { sessionId, requestId, ...said })
  /** dsh's own way to end the work of the sessions named: each resident subagent is stopped, saved and closed. */
  const halt = sessionIds => {
    if (sessionIds.length) void Promise.resolve(ctx.parallel('workspace/session-stop', { sessionIds })).catch(() => {})
  }
  const settle = (agent, message, outcome) => {
    const root = rootOf(agent)
    const requestId = root?.added.get(message.id)
    if (requestId === undefined) return
    root.added.delete(message.id)
    answer(root.id, requestId, { outcome })
  }
  const asked = {
    ${JSON.stringify(DSH_STOP_METHOD)}({ sessionId }) {
      const root = roots.get(sessionId)
      if (!root) return halt(subagents.get(sessionId)?.atWork ? [sessionId] : [])
      root.stopped = true
      root.line = undefined
      root.command?.abort()
      halt(atWork(root).map(({ id }) => id))
      look(root)
      const goal = root.armed ? goalOf(root) : undefined
      if (goal) service('goals').pause(root.agent, { id: goal.id, revision: goal.revision })
    },
    ${JSON.stringify(DSH_ADD_METHOD)}({ sessionId, requestId, text }) {
      const root = roots.get(sessionId)
      if (!root?.running || (!busy(root) && !root.armed)) return answer(sessionId, requestId, { outcome: 'promptRequired' })
      const command = commandOf(root, text)
      if (command !== undefined) {
        answer(sessionId, requestId, { outcome: 'injected' })
        return void execute(root, { text, name: command }, new AbortController().signal)
      }
      const message = Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text })]),
        source: Object.freeze({ kind: 'user' }),
      })
      root.added.set(message.id, requestId)
      root.agent.steer(message)
    },
    ${JSON.stringify(DSH_WITHDRAW_METHOD)}({ sessionId, requestId }) {
      const root = roots.get(sessionId)
      const [id] = [...(root?.added ?? [])].find(([, asked]) => asked === requestId) ?? []
      if (id !== undefined && root.agent.inbox.remove(id)) settle(root.agent, { id }, 'promptRequired')
    },
    ${JSON.stringify(DSH_RENAME_METHOD)}({ sessionId, requestId, title }) {
      const root = roots.get(sessionId)
      try {
        root.naming = true
        service('sessionTitle').rename(root.agent.session, title)
        answer(sessionId, requestId, { outcome: 'renamed' })
      } catch (error) {
        answer(sessionId, requestId, { error: words(error) })
      }
      if (root) root.naming = false
    },
  }
  on('agent/inbox/claimed', ({ agent, message }) => settle(agent, message, 'injected'))
  on('agent/inbox/discarded', ({ agent, message }) => settle(agent, message, 'promptRequired'))

  /** The beginning of the line being read, one character per byte, or undefined once it is none of Latch's. */
  let line = ''
  const OURS = '{"jsonrpc":"2.0","method":"_latch/'
  const read = chunk => {
    hears = true
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    for (let from = 0; from < bytes.length; ) {
      const found = bytes.indexOf(10, from)
      const to = found < 0 ? bytes.length : found
      if (line !== undefined) {
        line += bytes.toString('latin1', from, to)
        if (line.length > ${DSH_LINE_BYTES} || !(line.length < OURS.length ? OURS.startsWith(line) : line.startsWith(OURS))) line = undefined
      }
      if (found < 0) return
      if (line) {
        const whole = Buffer.from(line, 'latin1').toString('utf8')
        guarded('what Latch asks', () => {
          const { method, params } = JSON.parse(whole)
          if (Object.hasOwn(asked, method)) asked[method](params)
        })
      }
      line = ''
      from = found + 1
    }
  }
  let listening = false
  /** Not before the ACP server reads: what a first listener makes the pipe send would be lost to it. */
  const listen = () => {
    const { stdin } = process
    if (listening || stdin.listenerCount('data') + stdin.listenerCount('readable') === 0) return
    listening = true
    stdin.on('data', read)
  }

  // ---- subagents, and what a session's own events say

  const count = (root, usage) => {
    if (!usage) return
    const { inputTokens, outputTokens, cacheReadTokens: cachedReadTokens = 0, cacheWriteTokens: cachedWriteTokens = 0, reasoningTokens: thoughtTokens } = usage
    // dsh counts what came from the cache beside the input.
    const counted = { inputTokens: inputTokens + cachedReadTokens + cachedWriteTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens }
    update(root.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' }, _meta: { usage: counted } })
  }
  const parse = text => {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const onCall = (sessionId, { callId, arguments: input }) => {
    const { description, prompt } = Object(parse(input))
    if (typeof prompt !== 'string' || typeof description !== 'string') return
    if (!delegations.has(sessionId)) delegations.set(sessionId, new Map())
    delegations.get(sessionId).set(callId, description)
  }
  const onRoot = (root, type, data) => {
    if (type === 'step/start') begin(root, data.turn, 'other')
    else if (type === 'turn/end') {
      if (root.quiet !== data.turn) root.end = ended(data.reason)
    } else if (type === 'compaction/start') update(root.id, { sessionUpdate: 'compaction_update', compactionId: data.compactionId })
    else if (type === 'compaction/end') {
      const status = !data.error ? 'completed' : root.stopped ? 'cancelled' : 'failed'
      update(root.id, { sessionUpdate: 'compaction_update', compactionId: data.compactionId, status, ...(data.error ? { error: words(data.error) } : {}) })
    } else if (type === 'session/title' && !root.naming && data.source?.kind !== 'fallback')
      update(root.id, { sessionUpdate: 'session_info_update', title: clip(data.title) })
  }
  const onSubagent = (subagent, type, data) => {
    const { id } = subagent
    if (type === 'assistant/message') {
      for (const text of texts(data.message.content))
        update(id, { sessionUpdate: 'agent_message_chunk', messageId: data.message.id, content: { type: 'text', text } })
    } else if (type === 'tool/call') {
      const input = data.arguments.length > ${INPUT_CHARS} ? {} : { rawInput: parse(data.arguments) }
      update(id, { sessionUpdate: 'tool_call', toolCallId: data.callId, title: data.name, kind: 'other', status: 'in_progress', ...input })
    } else if (type === 'tool/result') {
      const { toolCallId, isError, content } = data.message
      const said = texts(content).map(text => ({ type: 'content', content: { type: 'text', text } }))
      update(id, { sessionUpdate: 'tool_call_update', toolCallId, status: isError ? 'failed' : 'completed', content: said })
    } else if (type === 'user/message' && kindOf(data) === 'agent-message') {
      // dsh's own words around it: who sent it, and after a task how the answer reaches the parent.
      const content = texts(data.content)
        .slice(1)
        .filter(text => !/^Your final answer is delivered automatically\\b/.test(text))
        .map(text => ({ type: 'text', text }))
      update(id, { sessionUpdate: 'session_message', messageId: data.id, senderSessionId: data.source.senderSessionId, recipientSessionId: id, content })
    } else if (type === 'turn/end') subagent.error = data.reason.kind === 'error' ? words(data.reason.error) : undefined
  }
  on('session/event', (session, { type, data }) => {
    const { id } = session.header
    if (type === 'subagent/descriptor') return void labels.set(id, data.label)
    const subagent = subagents.get(id)
    const root = roots.get(id) ?? subagent?.root
    if (!root) return
    if (type === 'assistant/message' || type === 'compaction/summary') count(root, data.usage)
    if (type === 'tool/call') onCall(id, data)
    if (type === 'tool/result') delegations.get(id)?.delete(data.message.toolCallId)
    if (subagent) onSubagent(subagent, type, data)
    else onRoot(root, type, data)
  })
  const tell = (subagent, more) => update(subagent.parent, { sessionUpdate: 'subagent_update', sessionId: subagent.id, ...more })
  // Told of each time it works: one that is written to again begins anew.
  on('subagent/start', ({ id, parentSessionId, local }) => {
    const root = roots.get(parentSessionId) ?? subagents.get(parentSessionId)?.root
    if (!root) return
    const label = labels.get(id)
    labels.delete(id)
    const calls = subagents.has(id) ? [] : [...(delegations.get(parentSessionId) ?? [])]
    // dsh does not say which call began it: they have the same description.
    const [toolCallId] = calls.find(([, description]) => description === label) ?? []
    if (toolCallId !== undefined) delegations.get(parentSessionId).delete(toolCallId)
    if (subagents.size >= ${SUBAGENTS}) for (const [old, { atWork }] of subagents) if (!atWork && subagents.delete(old)) break
    const subagent = { id, parent: parentSessionId, root, atWork: true, error: undefined }
    subagents.set(id, subagent)
    tell(subagent, {
      toolCallId,
      title: label,
      async: true,
      state: { state: 'running' },
      capabilities: hears ? { cancel: {} } : {},
      ...(local === false ? { observability: 'envelope' } : {}),
    })
    if (root.stopped) halt([id])
  })
  on('subagent/end', ({ id, stopReason, lastAssistantMessage }) => {
    const subagent = subagents.get(id)
    if (!subagent) return
    subagent.atWork = false
    const result = clip(texts(lastAssistantMessage).join('\\n'))
    const reasons = { completed: 'end_turn', aborted: 'cancelled', 'max-tokens': 'max_tokens' }
    const state = stopReason === 'error' ? { error: { message: subagent.error ?? result } } : { stopReason: reasons[stopReason] ?? stopReason }
    tell(subagent, { state: { state: 'idle', ...state }, ...(result && stopReason !== 'error' ? { result } : {}) })
    look(subagent.root)
  })

  // ---- the sessions

  on('agent/created', ({ agent, source }) => {
    const { id, origin } = agent.session.header
    // Where a version does not say whether an agent is idle nothing is told, and a stop closes the session.
    if (origin === 'subagent' || agent.status === undefined) return
    const root = { id, agent, running: false, stopped: false, armed: false, jobs: false, kept: new Set(), added: new Map() }
    roots.set(id, root)
    listen()
    tellGoal(root, source === 'resume')
    watchJobs()
  })
  on('agent/disposed', ({ agent }) => {
    delegations.delete(agent.session.header.id)
    const root = rootOf(agent)
    if (!root) return
    clearTimeout(root.timer)
    roots.delete(root.id)
    for (const { id } of [...subagents.values()].filter(subagent => subagent.root === root)) subagents.delete(id)
  })
  on('goal/changed', ({ agent }) => {
    const root = rootOf(agent)
    if (root) tellGoal(root)
  })
  on('goal/activation-changed', ({ sessionId }) => {
    const root = roots.get(sessionId)
    if (root) tellGoal(root)
  })
}
`

const GOAL_COMMANDS = { pause: '/goal pause', resume: '/goal resume', clear: '/goal clear' }
/** dsh's own words for a goal it stopped (0.4.0-rc.2 `dsh-goal-round-driver`). Its model's are shown as they are. */
const ROUND_LIMIT = /^Goal reached its configured limit of (\d+) rounds?\.$/u
const goalReport = z.object({
  sessionId: z.string(),
  goal: z
    .object({
      objective: z.string(),
      status: z.enum(['active', 'paused', 'blocked', 'complete']),
      reason: z.string().optional().catch(undefined),
    })
    .nullable(),
})

export function readDshGoal(params: unknown, sessionKey: string): SessionUpdate | undefined {
  const { data } = goalReport.safeParse(params)
  if (!data || (JSON.parse(sessionKey) as unknown[])[1] !== data.sessionId) return undefined
  if (!data.goal) return { sessionUpdate: GOAL_UPDATE, goal: null }
  const { objective, status, reason } = data.goal
  return {
    sessionUpdate: GOAL_UPDATE,
    goal: {
      objective,
      status,
      ...(reason ? { reason: reason.replace(ROUND_LIMIT, '已到 $1 轮上限') } : {}),
      commands: GOAL_COMMANDS,
    },
  }
}
