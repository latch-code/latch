/**
 * Qwen Code's own methods beside ACP (0.26.8 and 0.27.4, `acpAgent.ts` and `Session.ts`). It pulls text added to a turn
 * instead of being sent it, and forks a session only in a process that has it open.
 */
import { AppError } from '@latch-code/sdk'
import { z } from 'zod'
import { compareVersions } from '../../semver.ts'
import type { AcpDialectFactory, DialectIo } from '../dialect.ts'
import { isRecord } from '../process.ts'
import { ForkRefused } from '../types.ts'
import { QwenAgents } from './qwen-agents.ts'
import { QwenWork } from './qwen-work.ts'

/** Its request for the text a person added; only an answer to every one keeps it asking for the rest of the session. */
const PULL_METHOD = 'craft/drainMidTurnQueue'
const TRANSCRIPT_METHOD = 'qwen/status/session/transcript'
const BRANCH_METHOD = 'qwen/control/session/branch'
const CLOSE_METHOD = 'qwen/control/session/close'
const RENAME_METHOD = 'renameSession'
/** The oldest version these were run on. */
const MINIMUM = '0.26.8'
/** Records of one page, its own maximum. */
const PAGE_RECORDS = 500
const FORK_TIMEOUT_MS = 60_000

const sessionIdField = z.string().min(1).max(256)
const initialized = z.object({ agentInfo: z.object({ name: z.literal('qwen-code'), version: z.string().max(64) }) })
const transcriptPage = z.object({
  events: z.array(z.unknown()).max(200_000),
  nextCursor: z.string().max(16_384).optional(),
  hasMore: z.boolean().optional(),
})
const recorded = z.object({
  data: z.object({
    sessionUpdate: z.string(),
    _meta: z.object({
      timestamp: z.number().optional().catch(undefined),
      goalState: z
        .object({ goal: z.object({ status: z.string() }).nullish() })
        .optional()
        .catch(undefined),
      qwenTranscript: z
        .object({ branchRecordId: sessionIdField.optional().catch(undefined) })
        .optional()
        .catch(undefined),
    }),
  }),
})

/**
 * Where the session's own record is to be cut for the turns before `before`: the checkpoint it wrote after the last of
 * them, or undefined for the whole of it. Read from the file, without opening the session: opened, it goes on with an
 * active goal by itself, in the source while another process may be running it, and so would the fork.
 */
async function branchPoint(
  read: (params: Record<string, unknown>) => Promise<unknown>,
  before: number | undefined,
): Promise<string | undefined> {
  let point: string | undefined
  let cursor: string | undefined
  let goalNow = false
  let goalThen = before === undefined
  do {
    const page = transcriptPage.safeParse(await read(cursor === undefined ? { direction: 'backward' } : { cursor }))
    if (!page.success) throw new ForkRefused('它的记录读不懂')
    for (const event of page.data.events.toReversed()) {
      const parsed = recorded.safeParse(event)
      if (!parsed.success) continue
      const { sessionUpdate, _meta: meta } = parsed.data.data
      const kept = before === undefined || (meta.timestamp !== undefined && meta.timestamp < before)
      if (meta.goalState && (!goalNow || (kept && !goalThen))) {
        if (meta.goalState.goal?.status === 'active') throw new ForkRefused('来源会话有正在推进的目标，打开它就会继续执行')
        goalNow = true
        goalThen ||= kept
      }
      if (before === undefined || !kept || point !== undefined) continue
      point = meta.qwenTranscript?.branchRecordId
      // A turn that was stopped, or a command, has no checkpoint; the one before it would lose that turn.
      if (point === undefined && sessionUpdate === 'user_message_chunk') throw new ForkRefused('它没有为这一轮留下可以分叉的位置')
    }
    const next = page.data.hasMore ? page.data.nextCursor : undefined
    if (next === cursor) break
    cursor = next
  } while (cursor !== undefined && !(goalNow && goalThen && (before === undefined || point !== undefined)))
  if (before !== undefined && point === undefined) throw new ForkRefused('它的记录里找不到这一轮')
  return point
}

async function fork(io: DialectIo, params: Record<string, unknown>, timeoutMs = FORK_TIMEOUT_MS): Promise<unknown> {
  const { sessionId, cwd, mcpServers, additionalDirectories } = params
  const deadline = Date.now() + timeoutMs
  const request = (method: string, own: Record<string, unknown>) => io.request(method, own, Math.max(1, deadline - Date.now()))
  const before = params.whole === true ? undefined : Date.parse(String(params.before))
  if (Number.isNaN(before)) throw new ForkRefused('来源会话没有记下下一轮开始的时间')
  const atRecordId = await branchPoint(more => request(TRANSCRIPT_METHOD, { sessionId, cwd, limit: PAGE_RECORDS, ...more }), before)
  // Opening the source writes nothing to its record, and the process that runs it goes on with it.
  await request('session/resume', { sessionId, cwd, mcpServers: [] })
  let branched: unknown
  try {
    branched = await request(BRANCH_METHOD, { sessionId, ...(atRecordId === undefined ? {} : { atRecordId }) })
  } finally {
    // Left open, this process would write to the source's record beside its own.
    await request(CLOSE_METHOD, { sessionId }).catch(() => {})
  }
  const copy = isRecord(branched) ? sessionIdField.safeParse(branched.newSessionId).data : undefined
  if (copy === undefined || copy === sessionId) throw new ForkRefused('它没有为分叉新建会话')
  const opened = await request('session/resume', {
    sessionId: copy,
    cwd,
    mcpServers,
    ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
  })
  // Its answer to a resume names no session.
  return { ...(isRecord(opened) ? opened : {}), sessionId: copy }
}

/** `/goal` alone says what the goal is, and any other word sets or changes one: those wait for a turn of their own. */
const GOAL_WORDS: ReadonlyMap<string, 'pause' | 'clear'> = new Map([
  ['pause', 'pause'],
  ...['clear', 'stop', 'off', 'reset', 'none', 'cancel'].map(word => [word, 'clear'] as const),
])
const firstText = z.tuple([z.object({ type: z.literal('text'), text: z.string() })]).rest(z.unknown())

/** The words after `/goal` in a prompt that is one. */
function goalWords(prompt: unknown): string | undefined {
  const typed = /^\s*\/goal(?:\s([\s\S]*))?$/u.exec(firstText.safeParse(prompt).data?.[0].text ?? '')
  return typed ? (typed[1] ?? '').trim().toLowerCase() : undefined
}

export const qwenDialect: AcpDialectFactory = io => {
  const work = new QwenWork(io)
  const agents = new QwenAgents(io)
  let supported = false
  return {
    support(answer) {
      const parsed = initialized.safeParse(answer)
      supported = parsed.success && (compareVersions(parsed.data.agentInfo.version, MINIMUM) ?? -1) >= 0
      work.answered(answer, supported)
      return supported ? { steer: true, steerAttachments: true, fork: true, rename: true } : {}
    },
    initialize: params => QwenWork.asks(params),
    prompt(params) {
      const words = goalWords(params.prompt)
      // Its turns would go on with nobody to see or stop them.
      if (!supported && words && !GOAL_WORDS.has(words))
        throw new AppError(409, 'harness-version-unsupported', `Qwen Code 升级到 ${MINIMUM} 或更高版本后才能使用目标。`)
      work.prompted(String(params.sessionId))
      return params
    },
    get working() {
      return work.working
    },
    observe: (method, params) => (supported && agents.observe(method, params)) || work.observe(method, params),
    activeSubagent: sessionId => agents.working(sessionId),
    asker: (_method, params) => agents.asker(params),
    stopSubagent: sessionId => agents.stop(sessionId),
    answer(method, params) {
      if (method !== PULL_METHOD) return work.admit(method, params)
      const taken = isRecord(params) && typeof params.sessionId === 'string' ? work.pull(params.sessionId) : []
      return Promise.resolve({ items: taken.map(content => ({ content })), hasQueuedPrompt: false })
    },
    steerCommands: new Set(['goal']),
    steer(input) {
      const words = goalWords(input.prompt)
      if (words === undefined) return work.steer(input)
      const action = input.prompt.length > 1 ? undefined : GOAL_WORDS.get(words)
      return action ? work.control(input, action) : Promise.resolve('promptRequired')
    },
    cancelled: sessionId => work.cancelled(sessionId),
    goesOn: (sessionId, result) => work.goesOn(sessionId, result),
    ended: sessionId => work.ended(sessionId),
    fork: (params, timeoutMs) => fork(io, params, timeoutMs),
    rename: (sessionId, title, timeoutMs) => io.request(RENAME_METHOD, { sessionId, title }, timeoutMs),
  }
}
