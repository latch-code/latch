import { z } from 'zod'
import { dirname } from 'node:path'
import { QUOTA_READ_METHOD } from '../protocol.ts'
import { opencodeQuota } from '../quota.ts'
import { bareVersion } from '../version-line.ts'
import { openCodeFailure } from './failure-codes.ts'
import { prefixedModels } from './gateway-model.ts'
import type { CommandRule, HarnessProfile, LoginStatus, ProjectedChild, ReleaseSource, RetryReport, SessionUpdate } from './types.ts'
import { routeContextTokens } from './route-window.ts'
import { readOpenCodeSubagentCall } from './subagent-calls.ts'

const count = z.number().int().nonnegative().optional().catch(undefined)
/** Its `attempt` counts the first send too (2.7.0), and it names no maximum. The error's `response` is left unread. */
const openCodeRetry = z.object({
  'opencode/retry': z.object({
    attempt: count,
    nextRetryAt: z.string().optional().catch(undefined),
    error: z.object({ message: z.string().optional() }).optional().catch(undefined),
  }),
})

function readOpenCodeRetry(update: SessionUpdate): RetryReport | undefined {
  const retry = update.sessionUpdate === 'session_info_update' ? openCodeRetry.safeParse(update._meta).data?.['opencode/retry'] : undefined
  if (!retry) return undefined
  const waitMs = Date.parse(retry.nextRetryAt ?? '') - Date.now()
  return {
    ...(retry.attempt ? { attempt: Math.max(1, retry.attempt - 1) } : {}),
    ...(waitMs > 0 ? { waitMs } : {}),
    ...(retry.error?.message ? { reason: retry.error.message } : {}),
  }
}

/**
 * Every tool asks except reading, which skips `.env` files. Subagents: 1.x's ACP drops a subagent's requests unanswered,
 * so `task` stays off there; 2.x reads `task` as `subagent` and then the later `subagent` rule, so starting one asks,
 * and its requests reach the session that started it. 1.x has no `subagent` permission, so it ignores that key.
 */
/** The agents Latch adds as OpenCode's own modes; OpenCode shows these IDs as their names. */
const EDIT_AGENT = 'auto-edit'
const YOLO_AGENT = 'yolo'

const ASK_FIRST = {
  '*': 'ask',
  read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' },
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  external_directory: 'ask',
  task: 'deny',
  subagent: 'ask',
}

/**
 * Repeated per agent because an agent's own `permission` block would otherwise replace the global one. OpenCode applies
 * the last matching rule, so `plan` refuses edits (its write and patch tools included) and commands after `'*': 'ask'`,
 * and starts no subagent: a subagent works under its own agent's rules and these global ones, not under `plan`'s.
 */
/** Latch's rules as OpenCode must receive them; the wire refuses to start a server whose configuration lacks any. */
export const OPENCODE_RULES = {
  permission: ASK_FIRST,
  agent: {
    build: { permission: ASK_FIRST },
    plan: { permission: { ...ASK_FIRST, edit: 'deny', bash: 'deny', subagent: 'deny' } },
    // Two more primary agents with no prompt of their own, so they work like `build` under other rules. `mode` is named
    // because 1.x makes an agent the configuration adds `all`, which a subagent could also be started as. Spreading
    // ASK_FIRST keeps its order, so `'*'` is still the first rule and the narrower ones after it still apply.
    [EDIT_AGENT]: {
      mode: 'primary',
      description: 'Edits files without asking; asks before commands and outside the folder (set by Latch)',
      permission: { ...ASK_FIRST, edit: 'allow' },
    },
    // Everything runs unasked but `.env` reads. 1.x keeps `task` off as everywhere; in 2.x a subagent starts unasked
    // and then works under its own agent and the global rules above, so its own calls still ask.
    [YOLO_AGENT]: {
      mode: 'primary',
      description: 'Runs every tool without asking, except reading .env files (set by Latch)',
      permission: { ...ASK_FIRST, '*': 'allow', external_directory: 'allow', subagent: 'allow' },
    },
  },
} as const

const CONFIG = JSON.stringify(OPENCODE_RULES)

const GATEWAY_MODELS = prefixedModels('latch')
const GATEWAY_ENV_PLUGIN = 'index.ts'
const GATEWAY_PACKAGES = {
  'chat-completions': '@opencode/ai/providers/openai-compatible',
  responses: '@opencode/ai/providers/openai-compatible/responses',
  'anthropic-messages': '@opencode/ai/providers/anthropic-compatible',
} as const

/** 2.2.6's spawner overlays its environment: an empty entry also clears a token inherited from the Agent process. */
const GATEWAY_PLUGIN = `export default {
  id: 'latch.gateway-environment',
  async setup(context) {
    const registration = await context.shell.hook('create.before', invocation => {
      for (const name of Object.keys(invocation.env)) {
        if (name.toLowerCase() === 'lmg_token') invocation.env[name] = ''
      }
    });
    return () => registration.dispose();
  },
};\n`

/** What 2.x adds to a subagent's update or request it sends on the session that started the subagent. */
const CHILD_SESSION = 'opencode/child-session'
const childSession = z.object({
  id: z.string().min(1).max(512),
  parentID: z.string().min(1).max(512),
  title: z.string().max(2000).optional().catch(undefined),
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 2.x prefixes the subagent's call IDs with its session ID and its call titles with its title; these come off. */
function projectedChild(value: Record<string, unknown>): { child: ProjectedChild; value: Record<string, unknown> } | undefined {
  const meta = value._meta
  if (!isRecord(meta) || !Object.hasOwn(meta, CHILD_SESSION)) return undefined
  const parsed = childSession.safeParse(meta[CHILD_SESSION])
  if (!parsed.success) return undefined
  const { id, parentID, title } = parsed.data
  const own: Record<string, unknown> = { ...value }
  const { [CHILD_SESSION]: _child, ...rest } = meta
  if (Object.keys(rest).length) own._meta = rest
  else delete own._meta
  if (typeof own.toolCallId === 'string' && own.toolCallId.startsWith(`${id}:`)) own.toolCallId = own.toolCallId.slice(id.length + 1)
  if (title && typeof own.title === 'string') {
    // A request with no title of its own carries the subagent's title alone.
    if (own.title === title) delete own.title
    else if (own.title.startsWith(`${title}: `)) own.title = own.title.slice(title.length + 2)
  }
  return { child: { sessionId: id, parentSessionId: parentID, ...(title ? { title } : {}) }, value: own }
}

/**
 * The `subagent` call ends with the subagent's session in its metadata: `status` `completed` when it finished, `running`
 * when it goes on in the background. A failed call carries the session from the call's progress.
 */
function childEnd(update: Record<string, unknown>): { sessionId: string; outcome: 'done' | 'failed' } | undefined {
  if (update.sessionUpdate !== 'tool_call_update') return undefined
  const output = update.rawOutput
  const metadata = isRecord(output) ? output.metadata : undefined
  const sessionId = isRecord(metadata) ? metadata.sessionID : undefined
  if (typeof sessionId !== 'string' || !sessionId) return undefined
  if (update.status === 'failed') return { sessionId, outcome: 'failed' }
  if (update.status === 'completed' && isRecord(metadata) && metadata.status === 'completed') return { sessionId, outcome: 'done' }
  return undefined
}

const OWN_PLUGIN = '@opencode-ai/plugin'

/** OpenCode creates `.opencode/package.json` when it is missing and adds its own plugin package at every start. */
function withoutOwnPlugin(text: string): unknown {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return text
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return text
  const rest: Record<string, unknown> = { ...value }
  const dependencies = rest.dependencies
  if (typeof dependencies === 'object' && dependencies !== null && !Array.isArray(dependencies)) {
    const others: Record<string, unknown> = { ...dependencies }
    delete others[OWN_PLUGIN]
    if (Object.keys(others).length) rest.dependencies = others
    else delete rest.dependencies
  }
  return Object.keys(rest).length ? rest : undefined
}

const OPENCODE_SOURCE: ReleaseSource = {
  npm: '@opencode/cli',
  brew: ['opencode'],
  native: {
    matches: file => /\/\.opencode\/bin\/opencode(?:\.exe)?$/iu.test(file),
    command: 'opencode upgrade',
  },
}

/**
 * `opencode auth list --format json` (checked on 2.x in temporary XDG homes): lists connected integrations and
 * environment-key providers without printing secrets. An empty list stays `unknown` rather than `unauthenticated`,
 * since OpenCode also offers free built-in models and custom local providers in `opencode.json` without `auth login`.
 */
export function readOpenCodeAuthList({ code, stdout, output }: { code: number | null; stdout?: string; output?: string }): LoginStatus {
  if (code !== 0) return 'unknown'
  const text = stdout ?? output ?? ''
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end < start) return 'unknown'
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return 'unknown'
  }
  if (!Array.isArray(parsed)) return 'unknown'
  const connected = parsed.some(
    item =>
      item !== null
      && typeof item === 'object'
      && !Array.isArray(item)
      && Array.isArray((item as { connections?: unknown }).connections)
      && (item as { connections: unknown[] }).connections.length > 0,
  )
  return connected ? 'authenticated' : 'unknown'
}

/**
 * `opencode acp`: definitions saved with it, and OpenCode before 2.2.6, which a draft saves on it. Unchanged from when it
 * was the preset's only route, so its sessions keep their launch fingerprint.
 */
export const opencodeAcpProfile: HarnessProfile = {
  failureCode: openCodeFailure,
  presetId: 'opencode',
  version: 7,
  // It lists `effort` only for a model with variants (2.x `config-option.ts`).
  thinkingPerModel: true,
  // 2.7.0 runs the model it reports; the versions before 2.2.6 that still come this way are unchecked.
  reportedModelMayDiffer: true,
  // An empty session runs no turn and calls no model.
  catalogueRead: { when: 'select' },
  // Checked 2026-11-16: each prompt answer counts its own turn, cached input beside the input rather than in it.
  usageScope: 'turn',
  inputExcludesCache: true,
  // 2.x lists its sessions page by page and replays one on `session/load` (2.2.6 `acp/service.ts`, `acp/replay.ts`); 1.x
  // has no `session/list`. Its load and resume store the folders they are given as the session's grants
  // (`acp/directories.ts`), and Latch gives OpenCode none, so a session that holds some is left alone.
  historyImport: { version: '^2\\.', grants: 'refuse', useUnknown: true },
  gateway: {
    via: 'launch',
    wires: ['chat-completions', 'responses', 'anthropic-messages'],
    tokenEnv: 'LMG_TOKEN',
    envNames: ['OPENCODE_CONFIG_CONTENT'],
    templates: { files: 1 },
    models: GATEWAY_MODELS,
    minimumVersion: {
      args: ['--version'],
      read: bareVersion,
      minimum: '2.2.6',
      upgrade: 'npm i -g @opencode/cli@latest',
      source: OPENCODE_SOURCE,
    },
    deliver(place, route) {
      const model = GATEWAY_MODELS.value(route.model)
      const baseURL = `${place.baseURL}${route.wire === 'anthropic-messages' ? '/v1' : ''}`
      const config = {
        ...(JSON.parse(CONFIG) as Record<string, unknown>),
        model,
        small_model: model,
        plugins: [dirname(place.file(GATEWAY_ENV_PLUGIN))],
        providers: {
          latch: {
            name: 'Latch',
            env: ['LMG_TOKEN'],
            package: GATEWAY_PACKAGES[route.wire],
            settings: { baseURL, encoding: 'none' },
            models: Object.fromEntries(
              place.models.map(({ id, capabilities }) => [
                id,
                {
                  name: id,
                  capabilities: {
                    input: capabilities?.vision ? ['text', 'image'] : ['text'],
                    output: ['text'],
                    reasoning: capabilities?.thinking?.length ? { supported: true, effort: capabilities.thinking } : { supported: false },
                  },
                  // 2.x `Config.Model.Limit`: the window its compaction works against for a model it has no catalogue entry for,
                  // the service's when it names one, else Latch's default for the ID.
                  limit: { context: routeContextTokens(id, capabilities?.contextTokens) },
                },
              ]),
            ),
          },
        },
      }
      return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, files: { [GATEWAY_ENV_PLUGIN]: GATEWAY_PLUGIN } }
    },
  },
  permission: {
    approvals: 'prompts',
    defaultEnv: { OPENCODE_CONFIG_CONTENT: CONFIG },
    expectedMode: 'build',
    modeLadder: ['plan', 'build', EDIT_AGENT, YOLO_AGENT],
    modeTiers: {
      plan: { tier: 'plan', name: 'Plan', line: '只看和规划，不改文件' },
      build: { tier: 'ask', name: 'Build', line: '读文件不问，其余问你' },
      [EDIT_AGENT]: { tier: 'rule', line: '直接改文件，命令和目录外问你', sets: "permission: { '*': ask, edit: allow }" },
      [YOLO_AGENT]: {
        tier: 'never',
        line: '直接改文件和运行命令，.env 不读',
        sets: "permission: { '*': allow, external_directory: allow, subagent: allow }",
      },
    },
    readback: 'mode',
    // The configuration keys above are those of OpenCode 1.x, which 2.x still reads as the same ordered rules (`task` as
    // `subagent`, `bash` as `shell`); another major version may read them differently.
    versionRule: { pattern: '^[12]\\.', message: 'OpenCode 仅支持 1.x 与 2.x' },
    // The user configuration, agents and plugins live under the XDG directories (or the home directory), loaded after
    // OPENCODE_CONFIG_CONTENT; the remaining OPENCODE_* switches have not been checked against the rules above.
    configEnv: ['XDG_*', 'OPENCODE_*', 'USERPROFILE'],
    // OpenCode merges project and user configuration around OPENCODE_CONFIG_CONTENT, some of it later, and Latch
    // cannot turn that off; the rules above are a default, not a guarantee.
    inheritEnv: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'],
    notes: [
      '项目或用户的 OpenCode 配置（opencode.json、.opencode 目录中的配置与 Agent 定义）可以覆盖 Latch 设置的询问规则，此时 OpenCode 可能不经询问就执行命令或修改文件',
      'OpenCode 启动时会加载项目 .opencode 目录中的插件；在不信任的项目中使用会运行其中的代码',
      '「直接改文件」「不再询问」是 Latch 加给 OpenCode 的 auto-edit、yolo 两个 Agent；OpenCode 2.x 的子 Agent 按它自己的 Agent 工作，在这两档里仍先问你',
      'OpenCode 2.x 的子 Agent 可以在后台运行，本轮结束或停止后仍可能继续；Latch 不能单独停止它，它之后的请求照常出现在这个会话里。在后来的一轮里被继续的子 Agent 例外：OpenCode 不转发它的请求，它要批准时这一轮会一直运行，只能停止',
    ],
  },
  // Latch passes no other folders (1.x takes none over ACP); `external_directory: 'ask'` above asks before it leaves the
  // session directory, which 2.x would otherwise allow.
  folderAccess: 'primary-asks',
  // Searched from the session directory upwards, like OpenCode; `.opencode` loads after the rules above.
  projectConfigPaths: ['opencode.json', 'opencode.jsonc', '.opencode'],
  // At every start OpenCode 1.x installs its plugin package into each `.opencode` directory (package.json, bun.lock,
  // node_modules, .gitignore); its plan agent writes plans under `.opencode/plans` (2.x under the home directory).
  // None of these is configuration.
  projectConfigManaged: {
    skip: ['.opencode/node_modules', '.opencode/bun.lock', '.opencode/bun.lockb', '.opencode/.gitignore', '.opencode/plans'],
    reduce: { '.opencode/package.json': withoutOwnPlugin },
  },
  // OpenCode sends a reply's thinking under the ID of its reasoning part, not of the message, which would split one reply
  // in two; without an ID the thinking joins the reply it belongs to.
  normalizeUpdate(update) {
    if (update.sessionUpdate !== 'agent_thought_chunk' || update.messageId === undefined) return update
    const { messageId: _part, ...rest } = update
    return rest as typeof update
  },
  readRetry: readOpenCodeRetry,
  // 1.4 to 1.14 read a model back as `<provider>/<id>/<level>` after a pick of `<provider>/<id>`.
  configValueMatches: (configId, asked, reported) =>
    configId === 'model' && reported.startsWith(`${asked}/`) && !reported.slice(asked.length + 1).includes('/'),
  readProjectedChild: projectedChild,
  readChildEnd: childEnd,
  readSubagentCall: fields => readOpenCodeSubagentCall(fields),
  loginStatus: {
    args: ['auth', 'list', '--format', 'json'],
    read: readOpenCodeAuthList,
  },
}

/**
 * Commands of OpenCode's terminal, aliases included, that its server does not list (2.7.0): typed, they would reach the
 * model as words. Those that would also change something Latch does not hand on say that instead.
 */
const REFUSED: readonly CommandRule[] = [
  { names: ['cd', 'worktrees'], why: 'folders', instead: 'folders' },
  { names: ['connect', 'login', 'auth'], why: 'login', instead: 'account' },
  { names: ['pair', 'web'], why: 'publish' },
  { names: ['settings'], why: 'settings' },
  { names: ['plugins'], why: 'extensions' },
  { names: ['update', 'restart'], why: 'program' },
  { names: ['undo', 'redo', 'fork'], why: 'terminal', instead: 'fork' },
  { names: ['sessions', 'resume', 'continue'], why: 'terminal', instead: 'history' },
  { names: ['new', 'clear'], why: 'terminal', instead: 'new-session' },
  { names: ['models', 'variants', 'thinking', 'effort'], why: 'terminal', instead: 'model' },
  { names: ['agents'], why: 'terminal', instead: 'permission' },
  { names: ['usage', 'stats'], why: 'terminal', instead: 'usage' },
  { names: ['mcps'], why: 'terminal', instead: 'mcp' },
  { names: ['btw', 'side'], why: 'terminal', instead: 'ask' },
  { names: ['diff'], why: 'terminal', instead: 'changes' },
  { names: ['copy'], why: 'terminal', instead: 'copy' },
  {
    names: [
      ...['open', 'projects', 'project', 'export', 'reload', 'status', 'debug', 'highlights', 'terminal', 'exit', 'quit', 'q'],
      ...['timeline', 'find', 'editor', 'skills', 'themes', 'help'],
    ],
    why: 'terminal',
  },
]

/** `opencode --version` prints `opencode v2.2.6`; a bare version is read as well. Anything else is no answer. */
function opencodeVersion(stdout: string): string | undefined {
  const first = stdout.split(/\r?\n/u).find(line => line.trim()) ?? ''
  return /^\s*(?:opencode\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\s*$/u.exec(first)?.[1]
}

/** The oldest OpenCode whose own server this wire was built and checked against (`wires/opencode.ts`). */
export const OPENCODE_DIRECT_MINIMUM = '2.2.6'

/**
 * OpenCode's own server (`opencode serve`, `wires/opencode.ts`). The wire translates the server's API the way `opencode
 * acp` does, so the modes, option IDs, session IDs, configuration, rules and the gateway's delivery are those above.
 */
export const opencodeProfile: HarnessProfile = {
  ...opencodeAcpProfile,
  // 2: `serve --stdio` with its warnings on stderr, leftover claims of Latch's sessions released (`wires/opencode.ts`).
  version: 2,
  wire: 'opencode',
  commands: { renames: ['rename'], refused: REFUSED },
  quota: {
    request: {
      method: QUOTA_READ_METHOD,
      read: opencodeQuota,
    },
  },
  minimumVersion: {
    args: ['--version'],
    read: opencodeVersion,
    minimum: OPENCODE_DIRECT_MINIMUM,
    upgrade: 'npm i -g @opencode/cli@latest',
    source: OPENCODE_SOURCE,
  },
  permission: {
    ...opencodeAcpProfile.permission,
    // 2.2.6 reads OPENCODE_CONFIG_CONTENT after the global and project configuration (`config.ts`, checked with
    // `GET /api/agent`): their allows come before Latch's asks and lose to them. What still decides past Latch is below.
    notes: [
      'OpenCode 先读你的全局与项目配置，再读 Latch 的询问规则，那些配置里的放行不会越过它；仍能让 OpenCode 不问就执行的是系统托管设置、插件的权限钩子，以及你在 OpenCode 里对这个项目点过的「总是允许」（列在下方）',
      ...opencodeAcpProfile.permission.notes.slice(1, 3),
      'OpenCode 的子 Agent 可以在后台运行，本轮结束或停止后仍可能继续；Latch 不能单独停止它，它之后的请求照常出现在这个会话里',
    ],
  },
}
