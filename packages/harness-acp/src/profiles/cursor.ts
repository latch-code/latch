import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { AgentAsk } from '../questions.ts'
import { cursorDialect } from '../wires/dialects/cursor.ts'
import { isRecord } from '../wires/process.ts'
import type { HarnessProfile, LoginCheck, SessionUpdate, TerminatedReply } from './types.ts'
import { readStandardSubagentCall } from './subagent-calls.ts'

/** `acp-sessions/<id>/meta.json` (schema 1): the folder the session was started in. */
const cursorSessionMeta = z.object({ schemaVersion: z.literal(1), cwd: z.string().min(1).max(4096) })

const text = z.string().max(4000)
const todo = z.object({
  id: z.string().max(256).optional(),
  content: text.optional(),
  title: text.optional(),
  status: z.string().max(32).optional(),
})
const todos = z.array(todo)
const plan = z.object({
  toolCallId: z.string().min(1).max(256),
  name: text.optional(),
  overview: text.optional(),
  plan: z.string().max(64 * 1024),
  todos: todos.optional(),
})
const todoUpdate = z.object({ todos, merge: z.boolean().optional() })

const STATUS = new Set(['pending', 'in_progress', 'completed'])

type Todo = z.infer<typeof todo>
// Keep insertion order when updating by ID. An anonymous entry is never the target of a merge.
const lists = new Map<string, Map<string | symbol, Todo>>()

function planUpdate(sessionKey: string, items: Todo[], merge: boolean): SessionUpdate {
  const next = (merge ? lists.get(sessionKey) : undefined) ?? new Map<string | symbol, Todo>()
  for (const item of items) {
    const key = item.id ?? Symbol('anonymous')
    const before = next.get(key)
    next.set(key, before ? { ...before, ...item } : item)
  }
  lists.delete(sessionKey)
  if (lists.size >= 256) lists.delete(lists.keys().next().value!)
  lists.set(sessionKey, next)
  const entries = []
  for (const item of next.values()) {
    // ACP has no cancelled step, and one is no longer part of the plan.
    const content = item.content ?? item.title
    if (!content || item.status === 'cancelled') continue
    entries.push({ content, status: STATUS.has(item.status ?? '') ? item.status : 'pending' })
  }
  return { sessionUpdate: 'plan', entries }
}

/** The answer that leaves a question unanswered, which only a question asked this way has. */
const SKIP = '__ask_question_skip__'
const fallbackCall = z.object({
  toolCallId: z.string().min(1).max(256),
  title: text.nullish().catch(undefined),
  content: z.array(z.unknown()).nullish().catch(undefined),
})
const fallbackText = z.object({ type: z.literal('content'), content: z.object({ type: z.literal('text'), text }) })
const fallbackOptions = z
  .array(z.object({ optionId: z.string().min(1).max(256), name: text.refine(name => name.trim() !== ''), kind: z.literal('allow_once') }))
  .min(2)
  .max(21)

/**
 * A question Cursor asks as a permission once its own request for one was refused: every answer an option that allows,
 * and one that skips. Anything else about it unexpected, and it stays a permission.
 */
export function readFallbackQuestion(toolCall: unknown, options: unknown): AgentAsk | undefined {
  const call = fallbackCall.safeParse(toolCall)
  const offered = fallbackOptions.safeParse(options)
  if (!call.success || !offered.success || !offered.data.some(option => option.optionId === SKIP)) return undefined
  const answers = offered.data.filter(option => option.optionId !== SKIP)
  // Two that read the same could not be told apart by the person, nor two of one ID by Cursor.
  const distinct = (key: 'optionId' | 'name') => new Set(answers.map(option => option[key].trim())).size === answers.length
  if (!answers.length || !distinct('optionId') || !distinct('name')) return undefined
  // The question is the call's words; its title names the whole group of questions.
  const words = call.data.content?.map(block => fallbackText.safeParse(block)).find(block => block.success)
  const prompt = (words?.data?.content.text ?? call.data.title ?? '').trim()
  if (!prompt) return undefined
  const long = prompt.length > 1000 || answers.some(option => option.name.length > 500)
  const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })
  return {
    toolCallId: call.data.toolCallId,
    ...(long ? { unshown: 'long' as const } : {}),
    prompt,
    questions: [
      {
        id: 'q0',
        label: prompt,
        multiple: false,
        // Its answer is one of these IDs: there is nowhere to put the person's own words.
        input: 'options',
        options: answers.map((option, at) => ({ id: `o${at}`, label: option.name.trim() })),
      },
    ],
    reply(result) {
      if (result?.declined) return selected(SKIP)
      const picked = result?.answers.find(answer => answer.questionId === 'q0')?.optionIds?.[0]
      const answer = answers.find((_, at) => picked === `o${at}`)
      return answer ? selected(answer.optionId) : { outcome: { outcome: 'cancelled' } }
    },
  }
}

/**
 * `cursor-agent status --format json` (checked on 2026.11.22 in its bundle and in a temporary HOME): exits 0 with
 * `status: "authenticated"` and `isAuthenticated: true` when logged in, `status: "unauthenticated"` and
 * `isAuthenticated: false` when not. `userInfo` and `message` stay inside this function and never leave it.
 */
export function readCursorStatus(output: string): LoginCheck {
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  let parsed: unknown
  try {
    parsed = start >= 0 && end > start ? JSON.parse(output.slice(start, end + 1)) : undefined
  } catch {
    return { status: 'unknown' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'unknown' }
  const { status, isAuthenticated } = parsed as Record<string, unknown>
  if (status === 'authenticated' && isAuthenticated === true) return { status: 'authenticated' }
  if (status === 'unauthenticated' && isAuthenticated === false) return { status: 'unauthenticated' }
  return { status: 'unknown' }
}

/** What `cursor-agent acp` writes below the reply it breaks off, before an `end_turn`. */
function terminatedReply(paragraph: string): TerminatedReply | undefined {
  if (/^Error: RetriableError: .+$/u.test(paragraph)) return { kind: 'service' }
  return /^(?:Upgrade your plan|Add a payment method) to continue$/u.test(paragraph) ? { kind: 'quota' } : undefined
}

export const CURSOR_PROJECT_SKIP = ['.cursor/plans'] as const

export const cursorProfile: HarnessProfile = {
  presetId: 'cursor',
  version: 4,
  terminatedReply,
  processMode: {
    prepare(_directory, mode) {
      const args = mode === 'agent-force' ? ['--force'] : mode === 'ask' || mode === 'plan' ? ['--mode', mode] : []
      return Promise.resolve({ args, env: {} })
    },
    unread: true,
    agentMode: mode => (mode === 'agent-force' ? 'agent' : mode),
    fromMode(option, launchMode) {
      const force = launchMode === 'agent-force' && option.currentValue === 'agent'
      return {
        ...option,
        ...(force ? { source: 'launch' as const } : {}),
        currentValue: force ? 'agent-force' : option.currentValue,
        options: [
          ...option.options.filter(item => item.value !== 'agent-force'),
          {
            value: 'agent-force',
            name: 'Agent --force',
            description: '启动参数；显式拒绝的命令仍拒绝，ACP 不独立报告 force。',
          },
        ],
      }
    },
  },
  // Its ACP has no session/delete or close: each session it serves stays in `acp-sessions/<id>/` (`meta.json` with the
  // session's `cwd`, and `store.db`) below `CURSOR_CONFIG_DIR`, else `$XDG_CONFIG_HOME/cursor`, else `~/.cursor`
  // (`acp-storage` and `cursor-config/dist/paths.js` of cursor-agent 2026.11.19, read in its bundle, not run).
  sessionFolders: {
    root: env =>
      env.CURSOR_CONFIG_DIR
        ? join(env.CURSOR_CONFIG_DIR, 'acp-sessions')
        : env.XDG_CONFIG_HOME
          ? join(env.XDG_CONFIG_HOME, 'cursor', 'acp-sessions')
          : env.HOME
            ? join(env.HOME, '.cursor', 'acp-sessions')
            : undefined,
    async owns(folder, cwd) {
      const meta = cursorSessionMeta.safeParse(JSON.parse(await readFile(join(folder, 'meta.json'), 'utf8')))
      return meta.success && meta.data.cwd === cwd
    },
  },
  ownModelsOnly: true,
  thinkingInModel: true,
  // An empty session runs no turn and calls no model.
  catalogueRead: { when: 'select' },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    expectedMode: 'agent',
    // Ask and plan are documented as read-only.
    modeLadder: ['ask', 'plan', 'agent', 'agent-force'],
    modeTiers: {
      ask: { tier: 'plan', name: 'Ask', line: '问答，只读。', sets: '--mode ask' },
      plan: { tier: 'plan', name: 'Plan', line: '制定计划，只读。', sets: '--mode plan' },
      agent: { tier: 'ask', name: 'Agent', line: '完整工具能力，按 Cursor 权限规则询问。' },
      'agent-force': { tier: 'never', line: '直接允许未被明确拒绝的命令。', sets: '--force' },
    },
    // Both read only: Ask answers questions, Plan writes a plan.
    modeGlyphs: { ask: 'question', plan: 'plan' },
    // Cursor's documented option IDs; the one that stores a rule is hidden whatever kind it reports.
    hiddenOptionIds: ['allow-always'],
    readback: 'mode',
    configEnv: ['CURSOR_CONFIG_DIR', 'CURSOR_DATA_DIR', 'XDG_*'],
    notes: ['Cursor 的 --sandbox 与权限规则在 ACP 模式下的边界没有官方说明，Latch 不把它当作隔离'],
  },
  // `cursor/create_plan` arrives as an ask of its own (below), its plan the call's input.
  planAnswers: ['accept'],
  readPlan: (toolCall, options) =>
    toolCall.name === 'create_plan' && typeof toolCall.rawInput === 'string' && options.some(option => option.optionId === 'accept')
      ? toolCall.rawInput
      : undefined,
  // Over ACP it says yes by itself when its model asks to switch the mode, and reports no mode; the next prompt goes out in
  // the one set over ACP (`utils/interaction-responses` and `acp/session` of 2026.12.02, read in its bundle, not run).
  readModeSwitch({ kind, rawInput }) {
    const target = kind === 'switch_mode' && isRecord(rawInput) ? rawInput.targetModeId : undefined
    if (typeof target !== 'string') return undefined
    return target === 'plan' ? 'plan' : ['ask', 'chat', 'search'].includes(target) ? 'ask' : 'agent'
  },
  // Project rules, CLI permissions and MCP servers; plans written during planning are not configuration.
  projectConfigPaths: ['.cursor', '.cursorrules'],
  projectConfigManaged: { skip: CURSOR_PROJECT_SKIP },
  // Its `--trust` would record the folder as trusted for good, which is for the person to say in Cursor itself.
  startRefusal: stderr =>
    /Workspace Trust Required|Do you trust the contents of this directory/u.test(stderr)
      ? 'Cursor 还没有信任这个文件夹。在终端进入该文件夹，运行一次 cursor-agent 并选择信任，然后重试。'
      : undefined,
  loginStatus: {
    args: ['status', '--format', 'json'],
    read: ({ stdout, output }) => readCursorStatus(stdout || output),
  },
  readSubagentCall: fields => readStandardSubagentCall(fields),
  readQuestion: readFallbackQuestion,
  // Its commands and skills come in one list, and a skill's description ends with whose it is.
  readCommand({ description }) {
    const owner = typeof description === 'string' ? /\((project|user) skill\)$/u.exec(description)?.[1] : undefined
    return owner ? { scope: owner as 'project' | 'user' } : undefined
  },
  dialect: cursorDialect,
  extensions: {
    requests: {
      // A plan Cursor wants approved before it builds: the person accepts or not, like any other ask in the session.
      // `cursor/ask_question` is read for every harness that sends it (questions.ts).
      'cursor/create_plan': {
        ask(params) {
          const parsed = plan.safeParse(params)
          if (!parsed.success) return undefined
          const { toolCallId, name, overview, plan: body } = parsed.data
          return {
            toolCall: {
              toolCallId,
              title: name ? `计划：${name}` : '计划',
              name: 'create_plan',
              kind: 'other',
              rawInput: overview ? `${overview}\n\n${body}` : body,
            },
            options: [
              { optionId: 'accept', name: '接受计划', kind: 'allow_once' },
              { optionId: 'reject', name: '不接受', kind: 'reject_once' },
            ],
          }
        },
        answer: optionId =>
          optionId === 'accept'
            ? { outcome: { outcome: 'accepted' } }
            : optionId === 'reject'
              ? { outcome: { outcome: 'rejected' } }
              : { outcome: { outcome: 'cancelled' } },
      },
    },
    notifications: {
      'cursor/update_todos'(params, sessionKey) {
        const parsed = todoUpdate.safeParse(params)
        if (!parsed.success) return undefined
        return planUpdate(sessionKey, parsed.data.todos, parsed.data.merge === true)
      },
    },
  },
}
