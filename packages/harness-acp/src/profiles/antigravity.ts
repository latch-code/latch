import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { AntigravityReleasePlatform } from '../update-command.ts'
import { antigravityOwnMcpCommand, antigravityPluginCommand } from './antigravity-extensions.ts'
import { antigravityQuotaCommand } from './antigravity-quota.ts'
import { readAntigravitySubagentCall } from './subagent-calls.ts'
import type { HarnessProfile, ProjectedChild, ReleaseSource, TerminatedReply } from './types.ts'

const MAX_CONFIG_BYTES = 1024 * 1024
const HOOK_DIRS = ['.agents', '.agent', '_agents', '_agent'] as const
const TOOL_PERMISSIONS: Readonly<Record<string, string>> = {
  'always-proceed': 'always-proceed（工具自动放行）',
  'proceed-in-sandbox': 'proceed-in-sandbox',
  strict: 'strict',
}

/**
 * agy 1.6.7 writes an error as a reply of its own after 「⚠ 」. The texts are those of its binary; the executor's own, with
 * the service's answer behind it, was seen for a 400, a 429, a 503 and a refused key.
 */
const ERROR_FRAME =
  /^(?:agent executor error|failed to construct executor|[A-Z_]{2,40} \(code \d+\)|request failed(?: with empty body)? \(code \d+\))(?::|$)/u
const ERROR_SENTENCE =
  /^(?:Agent execution terminated due to error\.|There was a network issue connecting to the server, please try again\.)$|^Verify your account to continue/u
const QUOTA =
  /\b(?:(?:individual|third-party) quota|usage limit|quota limit) reached\b|\bexhausted your (?:quota|capacity) on this model\b|\bcredits balance is too low\b/iu
/** In this order; an error none of them knows is still one. */
const ERRORS: readonly (readonly [RegExp, TerminatedReply])[] = [
  [QUOTA, { kind: 'quota' }],
  [/unknown model key \S+: model not found|expected tool step at index \d+, got/u, { kind: 'model-list', endsProcess: true }],
  [/request inline media budget exceeded/u, { kind: 'history' }],
  [/input token count \(\d+\) exceeds the maximum/u, { kind: 'context' }],
  [/\bAPI_KEY_INVALID\b|API key not valid|\bUNAUTHENTICATED\b|authentication expired; please sign in again/u, { kind: 'login' }],
  [
    /\b(?:RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b|\b(?:Error|code) (?:429|5\d\d)\b|network issue connecting/u,
    { kind: 'service' },
  ],
]
/** The sentences about a limit, which also come alone. */
const QUOTA_SENTENCE =
  /^(?:individual|third-party|quota limit|(?:5-hour )?(?:third-party )?usage limit|you have exhausted|your AI credits)\b/iu

function terminatedReply(paragraph: string): TerminatedReply | undefined {
  if (!paragraph.startsWith('⚠ ')) return undefined
  const said = paragraph.slice(2)
  if (!ERROR_FRAME.test(said) && !ERROR_SENTENCE.test(said) && !(QUOTA_SENTENCE.test(said) && QUOTA.test(said))) return undefined
  return ERRORS.find(([pattern]) => pattern.test(said))?.[1] ?? { kind: 'other' }
}

async function readSafeJson(path: string): Promise<Record<string, unknown> | undefined> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return undefined
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0 || info.size > MAX_CONFIG_BYTES) return undefined
    const parsed: unknown = JSON.parse(await handle.readFile('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  } finally {
    await handle.close().catch(() => {})
  }
}

function hasConfiguredHooks(doc: Record<string, unknown> | undefined): boolean {
  const hooks = doc?.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false
  return Object.values(hooks as Record<string, unknown>).some(entry => Array.isArray(entry) && entry.length > 0)
}

/**
 * Reads Antigravity's own user permission settings (`~/.gemini/antigravity-cli/settings.json`) and whether user or
 * project hooks (`hooks.json`) are configured for `cwd`: counts and fixed enum names only, never rule patterns, commands
 * or paths.
 */
export async function antigravitySavedRules(cwd: string, env: Readonly<Record<string, string>>): Promise<string[]> {
  const notes: string[] = []
  const home = env.HOME
  if (home && isAbsolute(home)) {
    const settings = await readSafeJson(join(home, '.gemini', 'antigravity-cli', 'settings.json'))
    if (settings) {
      const parts: string[] = []
      const tp =
        typeof settings.toolPermission === 'string' && Object.hasOwn(TOOL_PERMISSIONS, settings.toolPermission)
          ? TOOL_PERMISSIONS[settings.toolPermission]
          : undefined
      if (tp) parts.push(`toolPermission: ${tp}`)
      if (settings.allowNonWorkspaceAccess === true) parts.push('允许访问工作区外文件')
      const permissions =
        settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
          ? (settings.permissions as Record<string, unknown>)
          : undefined
      const allowCount = Array.isArray(permissions?.allow) ? permissions.allow.length : 0
      if (allowCount > 0) parts.push(`${allowCount} 条允许规则`)
      if (parts.length > 0) {
        notes.push(`Antigravity 本机设置已启用：${parts.join('、')}，在 Latch 的会话里同样生效。`)
      }
    }
  }
  const hookScopes: string[] = []
  if (home && isAbsolute(home) && hasConfiguredHooks(await readSafeJson(join(home, '.gemini', 'config', 'hooks.json')))) {
    hookScopes.push('用户')
  }
  if (isAbsolute(cwd)) {
    let projectHook = false
    for (let at = cwd; !projectHook; at = dirname(at)) {
      for (const dir of HOOK_DIRS) {
        if (hasConfiguredHooks(await readSafeJson(join(at, dir, 'hooks.json')))) {
          projectHook = true
          break
        }
      }
      if (dirname(at) === at) break
    }
    if (projectHook) hookScopes.push('项目')
  }
  if (hookScopes.length > 0) {
    notes.push(`Antigravity 在${hookScopes.join('与')}配置中定义了钩子（hooks.json），会在会话里运行；Latch 不改也不显示其命令。`)
  }
  return notes
}

export function antigravityPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): AntigravityReleasePlatform | undefined {
  const os = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : undefined
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : undefined
  return os && cpu ? `${os}_${cpu}` : undefined
}

export function antigravityReleaseSource(platform = antigravityPlatform()): ReleaseSource {
  return {
    native: {
      // `install.sh` installs the standalone `agy` binary into `~/.local/bin/agy`, which `agy update` updates in place.
      matches: file => file.includes('/.local/bin/agy'),
      command: 'agy update',
      ...(platform ? { release: { registry: 'antigravity', platform } } : {}),
    },
  }
}

const CUSTOMIZATIONS = ['.agents', '.agent', '_agents', '_agent', '.gemini/config.json'] as const
const SKIP = '--dangerously-skip-permissions'
const AGY_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
/**
 * 1.5.20+: 1.5.15 fixed `session/load` replay truncation and missing-session `-32002`; 1.5.19 fixed MCP/read tool
 * output replay and added `agy conversations clean --yes <id>`; 1.5.20 fixed `session/list` hiding non-CLI desktop
 * conversations and rejects loading them upfront with `-32002`.
 */
const AGY_HISTORY_IMPORT_VERSION =
  '^(?:1\\.(?:5\\.(?:[2-9]\\d|[1-9]\\d{2,})|(?:[6-9]|[1-9]\\d+)\\.\\d+)|(?:[2-9]|[1-9]\\d+)\\.\\d+\\.\\d+)(?:[-+].*)?$'

/** Names of its terminal with no control of Latch's for them (its CLI reference, 1.6.6). */
const TERMINAL_ONLY = [
  ...['agents', 'artifact', 'boost', 'changelog', 'context', 'detach', 'exit', 'help', 'keybindings'],
  ...['open', 'projects', 'quit', 'record', 'rewind', 'skills', 'statusline', 'tasks'],
  ...['teamwork', 'theme', 'thinking', 'title', 'undo', 'voice'],
]

/**
 * A subagent's call that needs a permission comes on the session, asked about there, its ID led by that of the subagent's
 * conversation (1.6.6). Which subagent has that conversation, only Antigravity's own record of the session says.
 */
function askingChild(value: Record<string, unknown>): { child: ProjectedChild; value: Record<string, unknown> } | undefined {
  const { toolCallId } = value
  const sessionId = typeof toolCallId === 'string' ? toolCallId.slice(0, 36).toLowerCase() : ''
  if (typeof toolCallId !== 'string' || toolCallId[36] !== ':' || !AGY_SESSION_UUID.test(sessionId)) return undefined
  return { child: { sessionId, parentSessionId: sessionId, callId: toolCallId }, value }
}

const OTHER_AUTH = ['GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_LLM_GATEWAY_API_KEY']

export const antigravityProfile: HarnessProfile = {
  presetId: 'antigravity',
  version: 7,
  // It takes a name in lower case only, and any it does not know as words for its model (1.6.6).
  commands: {
    refused: [
      { names: ['logout', 'credentials', 'creds'], why: 'login', instead: 'account' },
      { names: ['add-dir'], why: 'folders', instead: 'folders' },
      { names: ['mcp'], why: 'extensions', instead: 'mcp' },
      { names: ['plugin', 'plugins', 'hooks'], why: 'extensions' },
      { names: ['remote-control', 'feedback'], why: 'publish' },
      { names: ['config', 'settings', 'migrate-agent-settings'], why: 'settings' },
      { names: ['model', 'effort'], why: 'terminal', instead: 'model' },
      { names: ['permissions'], why: 'terminal', instead: 'permission' },
      { names: ['clear', 'new'], why: 'terminal', instead: 'new-session' },
      { names: ['resume', 'switch', 'conversation'], why: 'terminal', instead: 'history' },
      { names: ['rename'], why: 'terminal', instead: 'rename' },
      { names: ['fork', 'branch'], why: 'terminal', instead: 'fork' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['diff'], why: 'terminal', instead: 'changes' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['quota', 'credits'], why: 'terminal', instead: 'usage' },
      { names: TERMINAL_ONLY, why: 'terminal' },
    ],
  },
  processMode: {
    only: 'turbo',
    prepare: (_directory, mode) => Promise.resolve({ args: mode === 'turbo' ? [SKIP] : [], env: {} }),
    unread: true,
    agentMode: mode => (mode === 'turbo' ? 'default' : mode),
    fromMode(option, launchMode) {
      // The skip flag applies to the process. ACP still reports its ordinary session mode (1.5.17).
      return {
        ...option,
        ...(launchMode === 'turbo' ? { currentValue: 'turbo', source: 'launch' as const } : {}),
        options: [...option.options.filter(item => item.value !== 'turbo'), { value: 'turbo', name: '不再询问' }],
      }
    },
  },
  // Its own `/usage`, run in headless mode beside a session: it starts no turn (checked on 1.5.8–1.5.20) and nothing waits for it.
  quota: { command: antigravityQuotaCommand },
  // Opening a session can load the person's hooks, plugins and own MCP servers even in the read's empty folder (which can
  // exceed 20s when heavy local stdio MCP servers start); a draft still prefetches once per definition up to session setup.
  catalogueRead: { when: 'select', timeoutMs: 60_000 },
  commandsWithoutContext: ['compact', 'usage'],
  idleCommands: ['compact', 'usage'],
  silentCompactCommand: 'compact',
  commandInputHints: {
    goal: '目标',
    schedule: '时间与任务',
    browser: '网页任务',
    plan: '要规划的任务',
    'grill-me': '[主题或方案]',
    teamwork: '项目任务',
    learn: '[经验或纠正]',
    boost: '任务',
    swarm: '并行任务',
  },
  keepLeadingSlashCommand: true,
  // Checked on 1.6.7: `/goal` after other words on its line, on a line of its own and in a quoted line began a goal, and
  // did not with a zero-width space behind the slash; `/usage` after other words got the model's reply, not the usage.
  // It lists none of the names refused above for a login, folders, extensions, sending out or settings, and `/add-dir`
  // on a line of its own after other words added no folder. Only a prompt's first word is asked about: a listed command
  // of such a name that a project or plugin adds is not refused after other words.
  commandsAnywhere: [
    'agy-customizations',
    'antigravity-guide',
    'boost',
    'browser',
    'compact',
    'goal',
    'grill-me',
    'learn',
    'plan',
    'run-workflow',
    'schedule',
    'swarm',
    'teamwork',
    'usage',
  ],
  permission: {
    approvals: 'prompts',
    defaultEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    expectedMode: 'default',
    // Plan adds instructions, not a tool boundary. It is deliberately not ordered as a stricter permission mode.
    modeLadder: ['default', 'accept-edits', 'auto', 'turbo'],
    modeTiers: {
      default: { tier: 'ask', name: 'Default', line: '沿用 Antigravity 的工具权限规则' },
      'accept-edits': { tier: 'rule', name: 'Accept edits', line: '直接修改目录内文件，命令按自身规则询问' },
      auto: { tier: 'model', name: 'Auto', line: '自动改文件和评估命令，风险操作询问' },
      turbo: {
        tier: 'never',
        line: '自动批准这个会话的工具调用，包括终端命令和工作目录外的文件访问。',
        sets: SKIP,
      },
    },
    // Plan is drawn as writing a plan, neither a second 默认 nor read-only (its docs: modes, planning).
    modeGlyphs: { plan: 'plan' },
    readback: 'mode',
    notes: ['Antigravity 的允许规则与 toolPermission 设置仍然生效；规划模式不保证只读'],
  },
  // 1.5.28 added a non-interactive check for the CLI's own Google login. Never forward its account details.
  loginStatus: {
    args: ['login', '--status'],
    sinceVersion: '1.5.28',
    unlessEnv: OTHER_AUTH,
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    read: ({ code }) => (code === 0 ? 'authenticated' : code === 1 ? 'unauthenticated' : 'unknown'),
  },
  // Without a login its session/list is `-32000 Authentication required`; with one it lists, opening no session and
  // running no turn (1.5.11, checked 2026-11-19 in a temporary HOME, the login side with a Gemini API key).
  loginRequest: 'session/list',
  sessionAuth: true,
  // Latch points it at no model service of another's. It has a Gemini API key route (`modelProvider: "gemini"`,
  // `GEMINI_API_KEY`, and `GOOGLE_GEMINI_BASE_URL` for another address, which its requests do reach on 1.6.6), and the
  // gateway has no Gemini protocol. Display only.
  ownModelsOnly: true,
  folders: { via: 'acp', configPaths: CUSTOMIZATIONS },
  projectConfigPaths: CUSTOMIZATIONS,
  // `session/load` holds no cross-process lock, so a terminal or IDE may open the conversation too (`useUnknown`).
  historyImport: { version: AGY_HISTORY_IMPORT_VERSION, useUnknown: true, deletes: true },
  // `agy acp` offers no `session/delete`, and `agy conversations clean` matches ID prefixes: only a full UUID is passed.
  deleteCommand: {
    args: sessionId => (AGY_SESSION_UUID.test(sessionId) ? ['conversations', 'clean', '--yes', sessionId] : undefined),
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    timeoutMs: 15_000,
  },
  ownMcpCommand: antigravityOwnMcpCommand,
  pluginCommand: antigravityPluginCommand,
  savedRules: antigravitySavedRules,
  // 1.5.8 answers session/resume with its default model and thinking level (recorded 2026-11-15).
  resumeResetsOptions: true,
  // Sending session/prompt during an active turn steers that turn and supersedes the prior session/prompt (1.5.8 docs, 1.5.17 binary).
  promptSteer: true,
  readSubagentCall: fields => readAntigravitySubagentCall(fields),
  readProjectedChild: askingChild,
  reactiveSubagentWakeup: true,
  // 1.5.20+ keeps `session/prompt` open across background subagents and non-daemon background tasks until they settle.
  promptWaitsSubagentsSince: '1.5.20',
  // agy sums step usage since the turn's start and clears it when session/prompt ends; TotalTokens = input + cachedRead + cachedWrite + output (1.5.8 fixture, 1.5.17 binary).
  usageScope: 'turn',
  inputExcludesCache: true,
  terminatedReply,
  minimumVersion: {
    args: ['--version'],
    read: output => /^\s*(\d+\.\d+\.\d+)\s*$/u.exec(output)?.[1],
    minimum: '1.5.8',
    upgrade: 'agy update',
    source: antigravityReleaseSource(),
  },
}

/** Enterprise ADC has no personal plan /usage or keyring login/logout. Its minimum version predates our ACP minimum (1.5.8). */
export const antigravityAdcProfile: HarnessProfile = { ...antigravityProfile, version: 7, quota: undefined }

// agy uses file storage in SSH terminals, but a systemd user service otherwise checks the desktop keyring.
// Match that terminal for the personal preset, including ACP, login checks, history and quota reads.
const sshProfile: HarnessProfile = {
  ...antigravityProfile,
  version: 8,
  permission: {
    ...antigravityProfile.permission,
    defaultEnv: { ...antigravityProfile.permission.defaultEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' },
  },
}

export function antigravitySshProfile(env: Readonly<Record<string, string>>): HarnessProfile {
  const explicit = Object.keys(env).some(key => key === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE' || OTHER_AUTH.includes(key))
  return explicit ? antigravityProfile : sshProfile
}

/** agy's Go boolean flag: the last occurrence before the end of options wins. An invalid value is refused by agy. */
export function antigravitySkipsPermissions(args: readonly string[]): boolean {
  let skip = false
  for (const arg of args) {
    if (arg === '--') break
    const match = /^--?dangerously-skip-permissions(?:=(.*))?$/u.exec(arg)
    if (match) skip = match[1] === undefined || ['1', 't', 'T', 'true', 'True', 'TRUE'].includes(match[1])
  }
  return skip
}

// A definition can already enable the flag itself. Its native modes still control how the agent works.
const fixedMode = (name: string) => ({ tier: 'never' as const, name, line: '启动参数已固定为不再询问，切换模式仍自动批准工具调用。' })
export const antigravityFixedPermissions: HarnessProfile = {
  ...antigravityProfile,
  processMode: undefined,
  permission: {
    ...antigravityProfile.permission,
    approvals: 'none',
    modeLadder: ['default', 'accept-edits', 'auto'],
    modeTiers: {
      default: fixedMode('Default'),
      'accept-edits': fixedMode('Accept edits'),
      auto: fixedMode('Auto'),
      plan: fixedMode('Plan'),
    },
    notes: [`定义已设置 ${SKIP}。要恢复工具询问，请修改启动参数。`],
  },
}
