import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { HarnessProfile, LoginCheck, SessionUpdate } from './types.ts'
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

export const CURSOR_PROJECT_SKIP = ['.cursor/plans'] as const

export const cursorProfile: HarnessProfile = {
  presetId: 'cursor',
  version: 4,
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
  // Project rules, CLI permissions and MCP servers; plans written during planning are not configuration.
  projectConfigPaths: ['.cursor', '.cursorrules'],
  projectConfigManaged: { skip: CURSOR_PROJECT_SKIP },
  loginStatus: {
    args: ['status', '--format', 'json'],
    read: ({ stdout, output }) => readCursorStatus(stdout || output),
  },
  readSubagentCall: fields => readStandardSubagentCall(fields),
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
