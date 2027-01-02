/**
 * OpenCode's own server (`opencode serve`): HTTP and one event stream on a loopback port the server picks, behind HTTP
 * Basic authentication with a password made for this process. The runtime keeps speaking ACP; this wire answers its
 * methods with the server's API and turns the server's events into ACP session updates the way `opencode acp` does
 * (OpenCode 2.2.6's `packages/cli/src/acp/`, which is itself a client of this API), so modes, option IDs, session IDs and
 * the profile's readings are those of the ACP route. Shapes are checked against the OpenAPI document of a running 2.2.6
 * (`/openapi.json`) and its recorded events.
 */
import { randomBytes, randomInt } from 'node:crypto'
import { chmodSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { isAbsolute, join, resolve } from 'node:path'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { boundSessionSkills, type OwnTurnCause, type SessionSkill } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { clip, clipOutput } from '../mapping.ts'
import {
  LatchError,
  CONTEXT_STEP_UPDATE,
  GOAL_META,
  GOAL_UPDATE,
  PERMISSION_FACTS,
  QUOTA_READ_METHOD,
  RELEASE_CLAIM,
  RPC,
  RpcError,
  SESSION_SKILLS_UPDATE,
  SET_TITLE_METHOD,
  STEER_METHOD,
} from '../protocol.ts'
import { OPENCODE_DIRECT_MINIMUM, OPENCODE_RULES } from '../profiles/opencode.ts'
import { compareVersions } from '../semver.ts'
import { eventStreamReader } from './event-stream.ts'
import {
  commandAsk,
  describeCommands,
  namedSkills,
  ownGoal,
  readCommandDefinitions,
  readSkills,
  type CommandDefinitions,
  type ListedCommand,
} from './opencode-commands.ts'
import {
  addTokens,
  canonicalName,
  childMeta,
  childTitle,
  childToolCallId,
  compactionEnded,
  compactionFailed,
  compactionStarted,
  completedToolUpdate,
  errorToolUpdate,
  fileDiffs,
  formAnswer,
  formSchema,
  pendingToolCall,
  permissionLocations,
  permissionTitle,
  preparePrompt,
  projectChild,
  promptUsage,
  readSessionTokens,
  readTokens,
  rebase,
  reasoningMessageId,
  replayUpdates,
  runningToolUpdate,
  todoPlan,
  totalTokens,
  uncounted,
  UNSHOWN_QUESTION,
  type Child,
  type Compaction,
  type Json,
  type Spend,
  type Tokens,
  type Update,
} from './opencode-events.ts'
import { goalControl, sessionGoalOf } from './opencode-goal.ts'
import { AgentProcess, ConnectionClosed, ConnectionStopping, isRecord, RequestTimeout, type ExitInfo, type SpawnSpec } from './process.ts'
import { saysOfTurn, type AgentWire, type PromptContext, type WireHandlers } from './types.ts'

/**
 * Appended to the definition's arguments: the server, on loopback, on a port it picks itself, in its `--stdio` mode
 * (2.2.6 `server-process.ts`), the one OpenCode's own private servers use: it says where it listens as one JSON line,
 * drops the password from its own environment once read, so no tool, MCP server or language server it starts inherits
 * it, and ends when its standard input closes, so a Host that dies leaves no server behind. Its warnings go to stderr,
 * where a failed start's reasons are read.
 */
export const OPENCODE_SERVE_ARGS: readonly string[] = [
  'serve',
  '--stdio',
  '--hostname',
  '127.0.0.1',
  '--port',
  '0',
  '--print-logs',
  '--log-level',
  'warn',
]
/** The logging flags above, which a definition may set itself. */
const LOG_FLAGS = new Set(['--print-logs', '--log-level'])
/** Server flags that would make it listen elsewhere or serve another way, and global flags that end it: this wire decides them. */
const RESERVED = new Set([
  '--hostname',
  '--port',
  '--stdio',
  '--service',
  '--cors',
  '--server',
  '--standalone',
  '--wizard',
  '--completions',
  '--help',
  '-h',
  '--version',
  '-v',
])
/** Global flags that take the next argument as their value. */
const VALUE_FLAGS = new Set(['--log-level'])

/**
 * `opencode … serve …` after the definition's arguments; refused when they set what this wire must. A word that is no
 * flag's value would be read as the subcommand (`acp`, `run`, …), so only flags are taken.
 */
export function opencodeArgs(args: readonly string[]): string[] {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    const flag = arg.split('=')[0]!
    if (RESERVED.has(flag) || !arg.startsWith('-')) throw new Error(`参数 ${clip(arg, 64)} 由 Latch 设置，不能写在 OpenCode 的定义里`)
    if (VALUE_FLAGS.has(arg)) index++
  }
  const named = new Set(args.map(arg => arg.split('=')[0]!))
  const serve: string[] = []
  for (let index = 0; index < OPENCODE_SERVE_ARGS.length; index++) {
    const arg = OPENCODE_SERVE_ARGS[index]!
    const value = VALUE_FLAGS.has(arg)
    if (LOG_FLAGS.has(arg) && named.has(arg)) {
      if (value) index++
      continue
    }
    serve.push(arg)
  }
  return [...args, ...serve]
}

/** The variables 2.x reads its server password from (`OPENCODE_PASSWORD` first, the documented legacy name after it). */
const PASSWORD_ENV = ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD']
/** Gateway token environment variable that OpenCode's Latch provider reads (`profiles/opencode.ts`). */
const GATEWAY_TOKEN_ENV = 'LMG_TOKEN'
/**
 * A plugin of Latch's own that blanks the password in the environment of the commands OpenCode's shell tool runs: 2.2.6
 * passes its whole environment to them, password included, although its own clients' code means to leave it out. A
 * command could otherwise answer the server's permission requests itself. Same mechanism as the gateway's plugin.
 */
const PASSWORD_PLUGIN_DIR = 'latch-opencode-server'
const PASSWORD_PLUGIN = `export default {
  id: 'latch.server-password',
  async setup(context) {
    const registration = await context.shell.hook('create.before', invocation => {
      for (const name of Object.keys(invocation.env)) {
        const upper = name.toUpperCase()
        if (upper === 'OPENCODE_PASSWORD' || upper === 'OPENCODE_SERVER_PASSWORD') invocation.env[name] = ''
      }
    });
    return () => registration.dispose();
  },
};\n`

/**
 * What this server gets beside the profile's rules. The plugin is written into the process's own temporary directory,
 * afresh, and named in the configuration given: without either the server does not start, as its commands would see the
 * password. OpenCode's own schedules are off: every server runs whichever is due, and this one would do so unseen (2.7.0).
 */
function withServerConfig(env: NodeJS.ProcessEnv): void {
  const tmp = env.TMPDIR
  if (!tmp) throw new Error('OpenCode 的进程没有自己的临时目录，Latch 无法让它运行的命令看不到服务口令')
  const config = latchConfig(env.OPENCODE_CONFIG_CONTENT)
  const directory = join(realpathSync(tmp), PASSWORD_PLUGIN_DIR)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'index.ts')
  const partial = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(partial, PASSWORD_PLUGIN, { mode: 0o600 })
  chmodSync(partial, 0o600)
  renameSync(partial, path)
  const plugins = Array.isArray(config.plugins) ? config.plugins : []
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, automations: false, plugins: [...plugins, directory] })
}

/**
 * The configuration Latch hands OpenCode, parsed, when it holds Latch's rules exactly as the profile writes them; else
 * the server does not start. OpenCode 2.2.6 starts on content it cannot parse and then asks nothing at all (its own
 * `* allow`), and skips a value it does not take while the rest still loads: only JSON that carries every rule goes.
 */
export function latchConfig(content: string | undefined): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = content === undefined ? undefined : JSON.parse(content)
  } catch {
    parsed = undefined
  }
  if (!isRecord(parsed)) throw new Error('OPENCODE_CONFIG_CONTENT 不是 JSON 对象，Latch 设置的询问规则不会生效，没有启动 OpenCode')
  const agents = isRecord(parsed.agent) ? parsed.agent : {}
  const holds =
    isDeepStrictEqual(parsed.permission, OPENCODE_RULES.permission)
    && Object.entries(OPENCODE_RULES.agent).every(
      ([id, agent]) => isRecord(agents[id]) && isDeepStrictEqual((agents[id] as Record<string, unknown>).permission, agent.permission),
    )
  if (!holds) throw new Error('OPENCODE_CONFIG_CONTENT 缺少 Latch 设置的询问规则，没有启动 OpenCode')
  return parsed
}

/** The user name 2.x's own clients send; 1.x let `OPENCODE_SERVER_USERNAME` change it, which 2.x does not read. */
const USER = 'opencode'
/** `opencode serve --stdio` says where it listens as `{"url": …}`; only the loopback address it was told to use is taken. */
const LISTENING = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/u
const RESPONSE_LIMIT = 64 * 1024 * 1024
const RETRY_META = 'opencode/retry'
const COMPACTION_META = 'opencode/compaction'
const DIRECTORIES_KEY = 'opencode.acp.additionalDirectories'
const AUTH_METHOD = 'opencode-login'
/** OpenCode's built-in `/compact`, which its server runs as a compaction rather than a command. */
const BUILTIN_COMMANDS = new Map([['compact', 'Compact the session']])
/** OpenCode's terminal names a session with it; over its API that is a request of its own. */
const RENAME_COMMAND = 'rename'
const PERMISSION_OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
]
const COMMAND_OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
]
/** `metadata.source` of the notices by which work in the background wakes the session. */
const BACKGROUND_SOURCES = new Set(['shell', 'subagent', 'image', 'video', 'codemode'])
/** How long a run of OpenCode's own that Latch did not take has to end after its stop. */
const REFUSED_TURN_MS = 10_000
/** How long OpenCode then has to stop by itself once it is told to. */
const ABANDON_MS = 2000
/** After background work ends, how long the notice that wakes a waiting goal may take. */
const GOAL_WAKE_MS = 3_000
/** Bound the request that pauses a goal with a stop. */
const GOAL_PAUSE_MS = 5_000
/** How far back a command's own message is looked for right after the command answered. */
const RECENT_MESSAGES = 50
const MAX_SESSION_TREE = 100
/** Bound inbox cleanup so a stalled local server cannot hold a stop or terminal event open. */
const WITHDRAW_STEER_MS = 5_000
/** Default steering deadline when the caller passes no timeout. */
const DEFAULT_STEER_TIMEOUT_MS = 30_000
/** A count must not hold a prompt back: without the session's total the turn's is its steps and what is reported after. */
const SPEND_TIMEOUT_MS = 500
/** Bound usage/cost reads on settle so a stalled local HTTP call cannot hold a turn open. */
const USAGE_TIMEOUT_MS = 2_000
/** Bound parent lookup for a continued child session on a resumed process. */
const CHILD_LOOKUP_MS = 5_000
const MAX_CHILD_DEPTH = 8
const MAX_CHILD_LOOKUPS = 64
const MAX_PENDING_CHILD_EVENTS = 256
const MAX_FOREIGN_SESSIONS = 512
/** A location's catalog may be empty while it starts its plugins and providers. */
const CATALOG_POLL_MS = 25
const CATALOG_WAIT_MS = 5_000
const DEFAULT_VARIANT = 'default'
/** How long a stop waits for the server's runs to end after interrupting them, at most. */
const STOP_INTERRUPT_MS = 2_000
/** How long releasing a leftover claim waits for the session to read as idle. */
const CLAIM_RELEASE_MS = 3_000
/** How long it waits for the session to wake at all: 2.7.0 wakes one only for work that is waiting. */
const CLAIM_WAKE_MS = 500
/** How much later than this server's own run another one of the same session has to begin to be told apart from it. */
const ELSEWHERE_MS = 1_000
/** How long the event of this server's own next run may still be on its way. */
const ELSEWHERE_CHECK_MS = 250
const SAVED_RULES_MAX = 20
/** The provider the gateway's configuration adds (`profiles/opencode.ts`). */
const GATEWAY_PROVIDER = 'latch'

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const rec = (value: unknown): Json => (isRecord(value) ? value : {})

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolvePromise => {
    const onAbort = () => {
      clearTimeout(timer)
      resolvePromise()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new RpcError(RPC.cancelled, 'Request cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(error)
      },
    )
  })
}

/** OpenCode's own IDs: 48 bits of time and a counter, then random base62, so they sort by when they were made. */
let idTime = 0
let idCount = 0
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
export function messageId(now = Date.now()): string {
  if (now !== idTime) {
    idTime = now
    idCount = 0
  }
  idCount++
  const value = BigInt(now) * 0x1000n + BigInt(idCount)
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, '0'),
  ).join('')
  return `msg_${time}${Array.from({ length: 14 }, () => BASE62[randomInt(62)]).join('')}`
}

interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

interface ModelInfo {
  providerID: string
  id: string
  name: string
  variants: string[]
  context?: number
}

interface Catalog {
  models: ModelInfo[]
  defaultModel: ModelRef
  modes: Array<{ id: string; name: string; description?: string }>
  defaultModeID: string
  commands: ListedCommand[]
  definitions: CommandDefinitions
  /** `/goal` is OpenCode's own rather than a command of that name someone wrote. */
  ownGoal: boolean
  /** Undefined when this OpenCode does not list them. */
  skills?: SessionSkill[]
}

interface Attached {
  id: string
  cwd: string
  selection: { model?: ModelRef; modeID?: string }
  /** Commands reported on attach. Options are tracked for changes once the first turn has started. */
  shownCommands: string
  shownOptions?: string
  shownSkills?: string
  shownGoal?: string
  mcp: Map<string, string>
  /** What waits in the session's inbox, or was taken by the run under way, that Latch did not put there: ID to source. */
  notices: Map<string, { source?: string; delivered?: true }>
  /** When this server last began a run of the session, by OpenCode's own clock (its `time.busy`). */
  began?: number
  /** Unknown until a prompt reads the session's total, or the first report of it. */
  spend?: Spend
  /** The context its last model call used, until a compaction replaces that context. */
  context?: number
}

interface Tool {
  sessionID: string
  id: string
  name: string
  input: Json
  metadata: unknown
  running?: true
  output?: string
  childId?: string
  progressTimer?: ReturnType<typeof setTimeout>
}

/** A terminal event without text must not erase the complete, redacted lines already shown for this shell. */
function settledContent(tool: Tool, content: unknown): unknown {
  if (!tool.output) return content
  const parts = Array.isArray(content) ? content : []
  if (parts.some(part => rec(part).type === 'text' && str(rec(part).text))) return parts
  return [{ type: 'text', text: tool.output }, ...parts]
}

type Terminal = 'succeeded' | 'failed' | 'interrupted'

type Withdrawal = 'withdrawn' | 'delivered' | 'unknown'

interface SteerItem {
  id: string
  type: 'user' | 'synthetic'
  delivered: boolean
  onDelivered?: () => void
}

interface InjectedSteer {
  items: SteerItem[]
  report?: PromptContext['steerDelivery']
}

interface SessionEvents {
  sessionId: string
  cwd: string
  tools: Map<string, Tool>
  compactions: Map<string, Compaction>
  retries: Map<string, Json>
  /** What of each open text and thought was shown as it came, so that its end adds only the rest. */
  streamed: Map<string, string>
  stepToolCalls?: number
}

interface Turn extends SessionEvents {
  /** A child may finish while a later turn is active. Only its original owner can count its steps. */
  scope: symbol
  /** The inbox item that starts the run: Latch's own ID, or for a command the one the server queued for it. */
  startId?: string
  /** The embedded context sent ahead of a prompt, which starts nothing. */
  contextId?: string
  /** A turn OpenCode began by itself: whether the runtime took it. */
  own?: { answered: Promise<boolean>; refused?: true }
  /** Ends what a stop need not wait for: an open question about a command, or the command's own shell. */
  stopping?: AbortController
  /** The run ended with a goal still active. `held`: something in the background will wake it, so the turn goes on. */
  rest?: { held?: true; timer?: ReturnType<typeof setTimeout> }
  /** Track delivery events even when they arrive before the HTTP reply. */
  steerItems?: Map<string, SteerItem>
  /** Each accepted addition includes its synthetic context. In-flight writes settle their own receipt. */
  injectedSteers?: InjectedSteer[]
  sendingSteers?: Set<Promise<unknown>>
  ending?: boolean
  withdrawal?: Promise<void>
  started: boolean
  cancelled: boolean
  interrupted: boolean
  /** Settles once the requests that hand the prompt to the server have been answered, and `startId` is final. */
  submitted: Promise<void>
  done: Promise<unknown>
  finish?: string
  usage?: { turn: Tokens; last?: Tokens }
  stepStartedAt?: number
  stepCount?: number
  stepError?: Json
  executionError?: Json
  resolve(result: unknown): void
  reject(error: Error): void
}

/** Which work of OpenCode's own an inbox item comes from. */
const sourceOf = (item: Json): string | undefined => str(rec(rec(item.payload).metadata).source)

function clearProgress(state: SessionEvents | undefined): void {
  if (!state) return
  for (const tool of state.tools.values()) clearTimeout(tool.progressTimer)
  state.tools.clear()
}

function reportDelivery(steer: InjectedSteer, result: Withdrawal): void {
  for (const item of steer.items) delete item.onDelivered
  steer.report?.(result === 'delivered' ? 'consumed' : result === 'withdrawn' ? 'not-delivered' : 'unknown')
  delete steer.report
}

interface Ask {
  root: string
  sessionID: string
  kind: 'permission' | 'form'
  settled: boolean
}

function modelRef(value: unknown): ModelRef | undefined {
  const model = rec(value)
  if (typeof model.providerID !== 'string' || typeof model.id !== 'string') return undefined
  return { providerID: model.providerID, id: model.id, ...(typeof model.variant === 'string' ? { variant: model.variant } : {}) }
}

const advertised = (model: { providerID: string; id: string }): string => `${model.providerID}/${model.id}`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return resolve(path)
    }
  }
  return real(a) === real(b)
}

/** Grants for the other folders a session may use, as `opencode acp` stores them, so the routes read each other's. */
function directoryRules(directories: readonly string[]): Json[] {
  const both = directories.flatMap(directory => {
    let real = directory
    try {
      real = realpathSync(directory)
    } catch {
      /* A folder not there yet is granted as written. */
    }
    return [directory, real]
  })
  return [...new Set(both)].map(directory => ({ action: 'external_directory', resource: join(directory, '*'), effect: 'allow' }))
}

function parseDirectories(cwd: string, directories: unknown): string[] {
  if (!isAbsolute(cwd)) throw new RpcError(RPC.invalidParams, 'cwd must be an absolute path')
  const list = Array.isArray(directories) ? directories : []
  const invalid = list.find(directory => typeof directory !== 'string' || !isAbsolute(directory) || /[*?]/u.test(directory))
  if (invalid !== undefined) throw new RpcError(RPC.invalidParams, 'additional directory must be an absolute path without glob characters')
  return [...new Set((list as string[]).map(directory => resolve(directory)))].filter(directory => !sameDirectory(directory, cwd))
}

function storedDirectories(session: Json): string[] {
  const stored = rec(session.metadata)[DIRECTORIES_KEY]
  return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : []
}

function mcpConfig(server: Json, blanked: readonly string[] = [...PASSWORD_ENV, GATEWAY_TOKEN_ENV]): Json {
  if (server.type === 'http') {
    const headers = Array.isArray(server.headers) ? server.headers.filter(isRecord) : []
    return {
      type: 'remote',
      url: server.url,
      headers: Object.fromEntries(headers.map(header => [header.name, header.value])),
      oauth: false,
    }
  }
  if (server.type !== undefined) throw new RpcError(RPC.invalidParams, 'Only stdio and HTTP MCP servers are supported')
  const env = Array.isArray(server.env) ? server.env.filter(isRecord) : []
  const args = Array.isArray(server.args) ? server.args : []
  const blocked = new Set(blanked.map(name => name.toUpperCase()))
  // The server starts these with its own environment underneath: the password and gateway token are blanked for them too.
  return {
    type: 'local',
    command: [server.command, ...args],
    environment: {
      ...Object.fromEntries(
        env
          .filter(entry => typeof entry.name === 'string' && !blocked.has(entry.name.toUpperCase()))
          .map(entry => [entry.name, entry.value]),
      ),
      ...Object.fromEntries(blanked.map(name => [name, ''])),
    },
  }
}

function configOptions(catalog: Catalog, selection: Attached['selection']): Json[] {
  const model = selection.model ?? catalog.defaultModel
  const variants = catalog.models.find(item => item.providerID === model.providerID && item.id === model.id)?.variants ?? []
  const effort =
    !model.variant || model.variant === DEFAULT_VARIANT
      ? DEFAULT_VARIANT
      : variants.includes(model.variant)
        ? model.variant
        : variants.includes(DEFAULT_VARIANT)
          ? DEFAULT_VARIANT
          : (variants[0] ?? DEFAULT_VARIANT)
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: advertised(model),
      options: catalog.models
        .toSorted((a, b) => (a.providerID < b.providerID ? -1 : a.providerID > b.providerID ? 1 : a.name.localeCompare(b.name)))
        .map(item => ({ value: advertised(item), name: `${item.providerID}/${item.name}` })),
    },
    ...(variants.length
      ? [
          {
            id: 'effort',
            name: 'Effort',
            description: 'Available effort levels for this model',
            category: 'thought_level',
            type: 'select',
            currentValue: effort,
            options: [...new Set([...variants, DEFAULT_VARIANT])].map(variant => ({
              value: variant,
              name: variant
                .split(/[_-]/u)
                .map(part => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
                .join(' '),
            })),
          },
        ]
      : []),
    {
      id: 'mode',
      name: 'Session Mode',
      category: 'mode',
      type: 'select',
      currentValue: selection.modeID ?? catalog.defaultModeID,
      options: catalog.modes.map(mode => ({
        value: mode.id,
        name: mode.name,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    },
  ]
}

function availableCommands(catalog: Catalog): Json[] {
  return [
    ...catalog.commands.map(({ name, description, scope, hint }) => ({
      name,
      description: description ?? '',
      ...(scope ? { scope } : {}),
      ...(hint ? { input: { hint } } : {}),
    })),
    ...Array.from(BUILTIN_COMMANDS, ([name, description]) => ({ name, description })),
    ...(catalog.commands.some(command => command.name === RENAME_COMMAND)
      ? []
      : [{ name: RENAME_COMMAND, description: 'Rename the session', input: { hint: '新名称' } }]),
  ]
}

/** A change of one option as the server takes it: a model (with its effort) or an agent. */
function resolveChange(
  catalog: Catalog,
  selection: Attached['selection'],
  configId: string,
  value: string,
): { model: ModelRef } | { modeID: string } {
  const current = selection.model ?? catalog.defaultModel
  const find = (ref: { providerID: string; id: string }) =>
    catalog.models.find(item => item.providerID === ref.providerID && item.id === ref.id)
  switch (configId) {
    case 'model': {
      let picked: ModelRef | undefined
      const exact = catalog.models.find(item => advertised(item) === value)
      if (exact) picked = { providerID: exact.providerID, id: exact.id }
      else {
        const separator = value.lastIndexOf('/')
        const variant = value.slice(separator + 1)
        const base = catalog.models.find(item => advertised(item) === value.slice(0, separator) && item.variants.includes(variant))
        if (base) picked = { providerID: base.providerID, id: base.id, variant }
      }
      const model = picked && find(picked)
      if (!picked || !model) throw new RpcError(RPC.invalidParams, `model not found: ${clip(value, 200)}`)
      const variant =
        picked.variant
        ?? (current.providerID === model.providerID
        && current.id === model.id
        && (current.variant === DEFAULT_VARIANT || (current.variant !== undefined && model.variants.includes(current.variant)))
          ? current.variant
          : undefined)
      return { model: { providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) } }
    }
    case 'effort': {
      const model = find(current)
      if (!model || (value !== DEFAULT_VARIANT && !model.variants.includes(value)))
        throw new RpcError(RPC.invalidParams, `effort not found: ${clip(value, 64)}`)
      return { model: { ...current, variant: value } }
    }
    case 'mode': {
      const mode = catalog.modes.find(item => item.id === value)
      if (!mode) throw new RpcError(RPC.invalidParams, `mode not found: ${clip(value, 200)}`)
      return { modeID: mode.id }
    }
    default:
      throw new RpcError(RPC.invalidParams, `unknown config option: ${clip(configId, 200)}`)
  }
}

/** An answer of the server that is not a success, as an error the runtime reads like an agent's. */
class ServerAnswer extends RpcError {
  constructor(
    readonly status: number,
    readonly tag: string | undefined,
    code: number,
    message: string,
  ) {
    super(code, message)
  }
}

export class OpencodeWire implements AgentWire {
  readonly exited: Promise<ExitInfo>
  readonly idleCommands = new Set<string>([...BUILTIN_COMMANDS.keys(), RENAME_COMMAND])
  readonly commandsWithoutContext = new Set<string>(this.idleCommands)
  /** `/goal pause` and `/goal clear` act on a goal that runs; other words after it wait (`steer`). */
  readonly steerCommands = new Set<string>()
  readonly renames = true
  private readonly process: AgentProcess
  private readonly password = randomBytes(32).toString('base64url')
  private readonly authorization: string
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 32 })
  private readonly redact: (text: string) => string
  private readonly maxLineBytes: number
  private readonly blankedMcpEnv: readonly string[]
  /** The server's environment, which says where its command files are. */
  private readonly env: NodeJS.ProcessEnv
  /** On Latch's model service: the configuration adds its provider. */
  private readonly routed: boolean
  private resolveExited!: (info: ExitInfo) => void
  private exitInfo?: ExitInfo
  private draining = false
  private stoppingPromise?: Promise<ExitInfo>
  private killPromise?: Promise<ExitInfo>
  private stopReason?: 'stop' | 'kill'
  private stopCause?: string
  private streamLoss?: 'lost' | 'overflow'
  private interruptAbort?: AbortController
  private port?: number
  private readonly listening: Promise<number>
  private onListening!: (port: number) => void
  private events?: http.ClientRequest
  private connected?: Promise<void>
  private onConnected?: () => void
  private initialized = false
  private formElicitation = false
  private standardCompaction = false
  private readonly catalogs = new Map<string, Promise<Catalog>>()
  private readonly catalogCommands = new Map<string, { names: string[]; ownGoal: boolean }>()
  private readonly sessions = new Map<string, Attached>()
  private readonly unprompted = new Set<string>()
  private readonly children = new Map<string, Child>()
  private readonly childEvents = new Map<string, SessionEvents & { scope?: symbol }>()
  private readonly pendingChildEvents = new Map<string, Json[]>()
  private readonly foreignSessions = new Set<string>()
  private readonly turns = new Map<string, Turn>()
  /** Prompts not yet handed over; a stop that comes this early still holds. */
  private readonly opening = new Map<string, { cancelled?: true }>()
  /** OpenCode's own goal of each session, as it last told it. */
  private readonly goals = new Map<string, Json>()
  /** Work OpenCode runs in the background for a session, by job ID: it wakes the session when it ends. */
  private readonly jobs = new Map<string, string>()
  private readonly asks = new Map<string, Ask>()
  /** Sessions the server is running, by its execution events. */
  private readonly running = new Set<string>()

  private constructor(
    spec: SpawnSpec,
    private readonly handlers: WireHandlers,
  ) {
    const password = this.password
    const basicToken = Buffer.from(`${USER}:${password}`).toString('base64')
    this.redact = (text: string) => spec.redact(text.split(password).join('[redacted]').split(basicToken).join('[redacted]'))
    this.maxLineBytes = spec.maxLineBytes
    this.authorization = `Basic ${basicToken}`
    const blanked = new Set<string>([...PASSWORD_ENV, GATEWAY_TOKEN_ENV])
    for (const [name, value] of Object.entries(spec.env)) {
      if (name.toUpperCase() === GATEWAY_TOKEN_ENV || (typeof value === 'string' && value.startsWith('lmg1.'))) blanked.add(name)
    }
    this.blankedMcpEnv = [...blanked]
    this.exited = new Promise(resolvePromise => {
      this.resolveExited = resolvePromise
    })
    this.listening = new Promise(resolvePromise => {
      this.onListening = resolvePromise
    })
    const env: NodeJS.ProcessEnv = {}
    for (const [name, value] of Object.entries(spec.env)) {
      const upper = name.toUpperCase()
      if (PASSWORD_ENV.includes(upper) || upper === 'OPENCODE_SERVER_USERNAME') continue
      env[name] = value
    }
    // Only in the server's environment: never an argument, a file, a URL or a log line; the plugin keeps it from the
    // commands its shell tool runs.
    for (const name of PASSWORD_ENV) env[name] = password
    withServerConfig(env)
    this.env = env
    const providers = rec(rec(JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as unknown).providers)
    this.routed = isRecord(providers[GATEWAY_PROVIDER])
    this.process = AgentProcess.spawn(
      { ...spec, args: opencodeArgs(spec.args), env, redact: this.redact },
      {
        record: record => this.onReady(record),
        closed: info => this.onClosed(info),
      },
      // `--stdio` ends with its standard input: a stop closes it first, and SIGTERM only follows the grace.
      { endsWithStdin: true },
    )
  }

  /** Throws for arguments OpenCode must not get; launch failures such as ENOENT arrive as an exit with `reason: 'spawn'`. */
  static spawn(spec: SpawnSpec, handlers: WireHandlers): OpencodeWire {
    return new OpencodeWire(spec, handlers)
  }

  get closed(): boolean {
    return this.exitInfo !== undefined || this.process.closed
  }
  get stopping(): boolean {
    return this.draining || this.process.stopping
  }
  get hasRunningExecution(): boolean {
    return !this.closed && (this.running.size > 0 || this.jobs.size > 0)
  }
  hasActiveSubagent(sessionId?: string): boolean {
    if (this.closed) return false
    if (sessionId !== undefined) return this.children.has(sessionId) && this.running.has(sessionId)
    for (const id of this.children.keys()) if (this.running.has(id)) return true
    return false
  }

  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
    context?: PromptContext,
  ): Promise<unknown> {
    const exit = this.exitInfo ?? this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    if (this.stopping) return Promise.reject(new ConnectionStopping())
    if (signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    const controller = method === 'session/prompt' ? undefined : new AbortController()
    const requestSignal = controller?.signal
    let settled = false
    const guardedOnResult = onResult
      ? (result: unknown) => {
          if (!settled) onResult(result)
        }
      : undefined
    const run = (): Promise<unknown> => {
      const p = rec(params)
      switch (method) {
        case 'initialize':
          return this.initialize(p, requestSignal)
        case 'authenticate':
          if (p.methodId !== AUTH_METHOD) throw new RpcError(RPC.invalidParams, 'unknown auth method')
          return Promise.resolve({})
        case 'session/new':
          return this.newSession(p, requestSignal)
        case 'session/resume':
          return this.resume(p, false, requestSignal)
        case 'session/load':
          return this.resume(p, true, requestSignal)
        case 'session/list':
          return this.list(p, requestSignal)
        case 'session/close':
          return this.close(p, requestSignal)
        case 'session/delete':
          return this.remove(p, requestSignal)
        case 'session/set_config_option':
          return this.setOption(p, requestSignal)
        case 'session/set_mode':
          return this.setOption({ sessionId: p.sessionId, configId: 'mode', value: p.modeId }, requestSignal).then(() => ({}))
        case SET_TITLE_METHOD:
          return this.rename(this.require(p.sessionId).id, str(p.title) ?? '', requestSignal)
        case 'session/prompt':
          return this.prompt(p, context)
        case STEER_METHOD:
          return this.steer(p, guardedOnResult, requestSignal, timeoutMs !== undefined, context?.steerDelivery, context?.userText)
        case QUOTA_READ_METHOD:
          return this.readQuota(requestSignal)
        default:
          throw new RpcError(RPC.methodNotFound, `Method not found: ${clip(method, 200)}`)
      }
    }
    let operation: Promise<unknown>
    try {
      operation = run()
    } catch (error) {
      return Promise.reject(error)
    }
    // A prompt runs until the server ends its run; the others are bounded by the caller.
    if (!timeoutMs && !signal) return operation
    return new Promise((resolvePromise, rejectPromise) => {
      let timer: NodeJS.Timeout | undefined
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        done()
        controller?.abort()
        rejectPromise(new RpcError(RPC.cancelled, 'Request cancelled'))
      }
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          done()
          controller?.abort()
          rejectPromise(new RequestTimeout(method))
        }, timeoutMs)
        timer.unref()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      operation.then(
        value => {
          if (settled) return
          settled = true
          done()
          resolvePromise(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          done()
          rejectPromise(error)
        },
      )
    })
  }

  notify(method: string, params: unknown): void {
    if (method !== 'session/cancel') return
    const sessionId = str(rec(params).sessionId)
    if (sessionId) void this.cancel(sessionId)
  }

  stop(reason: 'stop' | 'kill', graceMs: number, cause?: string): Promise<ExitInfo> {
    if (this.exitInfo) return Promise.resolve(this.exitInfo)
    this.draining = true
    if (!this.stopReason || reason === 'kill') this.stopReason = reason
    if (cause && !this.stopCause) this.stopCause = cause
    if (reason === 'kill') {
      this.interruptAbort?.abort()
      this.events?.destroy()
      if (!this.killPromise) {
        this.killPromise = this.process.stop('kill', graceMs, this.stopCause).then(() => {
          this.agent.destroy()
          return this.exited
        })
        this.stoppingPromise ??= this.killPromise
      }
      return this.killPromise
    }
    if (this.stoppingPromise) return this.stoppingPromise
    const stopping = (async () => {
      // A run the server is still in when it shuts down keeps its claim on purpose, and the person's background service
      // (`opencode serve --service`) carries such a run on at its next start, unseen. Interrupted by Latch first, it ends
      // as a person's stop, which lets the claim go.
      if (this.running.size && this.port !== undefined && !this.process.exit) {
        const abort = new AbortController()
        this.interruptAbort = abort
        try {
          await this.interruptAll(Math.min(graceMs, STOP_INTERRUPT_MS), abort.signal)
        } finally {
          if (this.interruptAbort === abort) this.interruptAbort = undefined
        }
      }
      if (this.killPromise) return this.killPromise
      this.events?.destroy()
      await this.process.stop(this.stopReason ?? reason, graceMs, this.stopCause)
      this.agent.destroy()
      return this.exited
    })()
    this.stoppingPromise = stopping
    return stopping
  }

  stderrTail(limit?: number): string {
    return this.process.stderrTail(limit)
  }

  /** Every session the server runs, interrupted; settled once its events say so, or after `ms`. */
  private async interruptAll(ms: number, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + ms
    await Promise.race([
      Promise.allSettled([...this.running].map(id => this.post(`/api/session/${encodeURIComponent(id)}/interrupt`, {}, signal))),
      sleep(ms, signal),
    ])
    while (this.running.size && Date.now() < deadline && !this.process.exit && !signal.aborted) await sleep(CATALOG_POLL_MS, signal)
  }

  /**
   * A session of Latch's whose last run never ended (busy after idle: a run cut off by a kill, a timeout or a crash)
   * still holds OpenCode's claim, and the person's background service would carry that run on at its next start. With
   * nothing queued and no revert staged, waking it through OpenCode's own revert route (`DELETE …/revert`, which only
   * wakes the session then) finds nothing to do and ends the run as succeeded, which lets the claim go; no model is
   * asked. 2.7.0 wakes no session without work, on this route or any other that asks no model: there the claim goes with
   * the end of the next turn. Anything else is left as it is.
   */
  private async releaseClaim(session: Json, signal?: AbortSignal): Promise<void> {
    const id = str(session.id)
    const time = rec(session.time)
    const busy = typeof time.busy === 'number' ? time.busy : undefined
    const idle = typeof time.idle === 'number' ? time.idle : undefined
    if (!id || busy === undefined || (idle !== undefined && idle >= busy) || session.revert != null || this.running.has(id)) return
    const path = `/api/session/${encodeURIComponent(id)}`
    try {
      const inbox = rec(await this.get(`${path}/inbox`, signal)).data
      if (!Array.isArray(inbox) || inbox.length) return
      await this.call('DELETE', `${path}/revert`, undefined, signal)
      const asked = Date.now()
      while (Date.now() - asked < CLAIM_RELEASE_MS && !signal?.aborted) {
        const now = rec(rec(rec(await this.get(path, signal)).data).time)
        if (typeof now.idle === 'number' && typeof now.busy === 'number' && now.idle >= now.busy) return
        if (now.busy === busy && Date.now() - asked >= CLAIM_WAKE_MS) return
        await sleep(CATALOG_POLL_MS, signal)
      }
    } catch {
      /* Left as it was; the session itself still opens. */
    }
  }

  /**
   * On Latch's model service: the agents the person's configuration pins to a model of another provider (2.2.6 lets
   * every agent, the hidden `compaction`, `summary` and `title` among them, name its own), whose requests do not go
   * through Latch. Said, not changed.
   */
  private async pinnedElsewhere(cwd: string, signal?: AbortSignal): Promise<string[]> {
    const listed = rec(await this.get(`/api/agent?${OpencodeWire.location(cwd)}`, signal).catch(() => undefined)).data
    if (!Array.isArray(listed)) return []
    return listed
      .flatMap(item => {
        const agent = rec(item)
        const model = modelRef(agent.model)
        return typeof agent.id === 'string' && model && model.providerID !== GATEWAY_PROVIDER
          ? [clip(this.redact(`不经 Latch 的模型服务 · ${agent.id} 用 ${advertised(model)}`), 200)]
          : []
      })
      .slice(0, SAVED_RULES_MAX)
  }

  /**
   * The project's 「总是允许」 OpenCode saved (its TUI's Always), which it adds after every rule as allow, so they are
   * not asked here either unless the mode denies them. Read for display only; nothing is changed.
   */
  private async savedRules(cwd: string, signal?: AbortSignal): Promise<string[]> {
    const listed = rec(await this.get(`/api/permission/saved?${OpencodeWire.location(cwd)}`, signal).catch(() => undefined)).data
    if (!Array.isArray(listed)) return []
    return listed
      .flatMap(item => {
        const rule = rec(item)
        return typeof rule.action === 'string' && typeof rule.resource === 'string'
          ? [clip(this.redact(`总是允许 · ${rule.action} ${rule.resource}`), 200)]
          : []
      })
      .slice(0, SAVED_RULES_MAX)
  }

  // --- The server and its stream ---

  private onReady(record: Record<string, unknown>): void {
    if (this.port !== undefined || typeof record.url !== 'string') return
    const match = LISTENING.exec(record.url)
    const port = match ? Number(match[1]) : NaN
    if (Number.isInteger(port) && port > 0 && port < 65536) {
      this.port = port
      this.onListening(port)
    }
  }

  /** One request to the server; its answer's JSON, or an error that never carries the password. */
  private call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const exit = this.exitInfo ?? this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    if (signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    const port = this.port
    if (port === undefined) return Promise.reject(new RpcError(RPC.internal, 'OpenCode server is not listening yet'))
    // Half a character, as a cut between two halves leaves it, makes a request that a model service may refuse.
    const whole = (_key: string, value: unknown) => (typeof value === 'string' ? value.replace(/\p{Surrogate}/gu, '\ufffd') : value)
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body, whole))
    return new Promise((resolvePromise, rejectPromise) => {
      const onError = () => rejectPromise(signal?.aborted ? new RpcError(RPC.cancelled, 'Request cancelled') : this.unavailable())
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          signal,
          agent: this.agent,
          headers: {
            authorization: this.authorization,
            accept: 'application/json',
            ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
          },
        },
        response => {
          const parts: Buffer[] = []
          let length = 0
          response.on('data', (chunk: Buffer) => {
            length += chunk.length
            if (length > RESPONSE_LIMIT) {
              response.destroy()
              rejectPromise(new RpcError(RPC.internal, 'OpenCode answered with more than Latch reads'))
              return
            }
            parts.push(chunk)
          })
          response.on('error', onError)
          response.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8')
            let value: unknown
            try {
              value = text ? JSON.parse(text) : undefined
            } catch {
              value = undefined
            }
            const status = response.statusCode ?? 0
            if (status >= 200 && status < 300) resolvePromise(value)
            else rejectPromise(this.answerError(status, value))
          })
        },
      )
      request.on('error', onError)
      request.end(payload)
    })
  }

  private unavailable(): Error {
    const exit = this.exitInfo ?? this.process.exit
    return exit ? new ConnectionClosed(exit) : new RpcError(RPC.internal, 'OpenCode server is unavailable')
  }

  private answerError(status: number, value: unknown): ServerAnswer {
    const body = rec(value)
    const tag = str(body._tag)
    const said = clip(this.redact(redactKnownSecrets(str(body.message) ?? '')), 2000)
    if (status === 401) return new ServerAnswer(status, tag, RPC.internal, 'OpenCode refused the password Latch set for this process')
    if (tag === 'SessionNotFoundError') return new ServerAnswer(status, tag, RPC.notFound, 'Session not found')
    // A command's own words on why it did not run, such as `/goal pause` without a goal.
    if (tag === 'CommandExecutionError' && said) return new ServerAnswer(status, tag, RPC.invalidParams, said)
    if (status === 400) return new ServerAnswer(status, tag, RPC.invalidParams, said || 'OpenCode refused the request')
    return new ServerAnswer(status, tag, RPC.internal, said ? `OpenCode answered ${status}: ${said}` : `OpenCode answered ${status}`)
  }

  private get = (path: string, signal?: AbortSignal) => this.call('GET', path, undefined, signal)
  private post = (path: string, body: unknown = {}, signal?: AbortSignal) => this.call('POST', path, body, signal)

  private static location(cwd: string): string {
    return `location%5Bdirectory%5D=${encodeURIComponent(cwd)}`
  }

  /** The event stream, open from the handshake on; losing it while the server runs leaves every result unknown. */
  private openEvents(): Promise<void> {
    const connected = new Promise<void>(resolvePromise => {
      this.onConnected = resolvePromise
    })
    let overflowed = false
    const request = http.request(
      {
        host: '127.0.0.1',
        port: this.port,
        method: 'GET',
        path: '/api/event',
        headers: { authorization: this.authorization, accept: 'text/event-stream' },
      },
      response => {
        if (response.statusCode !== 200) {
          response.resume()
          this.streamLost('lost')
          return
        }
        const read = eventStreamReader({
          maxLineBytes: this.maxLineBytes,
          onEvent: text => this.onEventText(text),
          onOverflow: () => {
            overflowed = true
            response.destroy()
            this.streamLost('overflow')
          },
        })
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => read(chunk))
        response.on('end', () => {
          if (!overflowed) this.streamLost('lost')
        })
        response.on('error', () => {
          if (!overflowed) this.streamLost('lost')
        })
      },
    )
    request.on('error', () => {
      if (!overflowed) this.streamLost('lost')
    })
    request.end()
    this.events = request
    return connected
  }

  private streamLost(kind: 'lost' | 'overflow' = 'lost'): void {
    this.interruptAbort?.abort()
    if (this.draining || this.process.stopping || this.process.closed) return
    this.draining = true
    this.streamLoss = kind
    this.events?.destroy()
    // Without its events nothing that runs can be read or answered: the server is ended, and the runtime sees the exit.
    this.killPromise = this.process.stop('kill', 0, undefined).then(() => {
      this.agent.destroy()
      return this.exited
    })
    this.stoppingPromise ??= this.killPromise
  }

  private onEventText(text: string): void {
    let event: unknown
    try {
      event = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(event) || typeof event.type !== 'string') return
    try {
      this.onEvent(event)
    } catch {
      this.process.noise++
    }
  }

  private async initialize(params: Json, signal?: AbortSignal): Promise<unknown> {
    const exit = this.exited.then(info => {
      throw new ConnectionClosed(info)
    })
    exit.catch(() => {})
    await raceAbort(Promise.race([this.listening, exit]), signal)
    // 1.x has no `/api` routes: it is answered as a version this wire does not speak.
    const info = rec(
      await this.get('/api/info', signal).catch((error: unknown) => {
        if (error instanceof ServerAnswer && error.status === 404) return {}
        throw error
      }),
    )
    const version = str(info.version) ?? ''
    const compared = compareVersions(version, OPENCODE_DIRECT_MINIMUM)
    if (!/^2\./u.test(version) || compared === undefined || compared < 0)
      throw new AppError(
        409,
        'harness-version-unsupported',
        `OpenCode ${clip(version || '未知版本', 40)} 的服务接口不是 Latch 直接连接核对过的版本（需要 2.x 中的 ${OPENCODE_DIRECT_MINIMUM} 或更高）。升级：npm i -g @opencode/cli@latest；或在设置里改用 opencode acp。`,
      )
    // The server on that port must be the one this wire started.
    if (this.process.pid !== undefined && info.pid !== this.process.pid)
      throw new RpcError(RPC.internal, 'Another program answered on the port OpenCode reported')
    this.connected ??= this.openEvents()
    await raceAbort(Promise.race([this.connected, exit]), signal)
    const client = rec(params.clientCapabilities)
    this.formElicitation = isRecord(rec(client.elicitation).form)
    this.standardCompaction = isRecord(rec(client.session).compaction)
    this.initialized = true
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
        promptCapabilities: { embeddedContext: true, image: true },
        sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, list: {}, resume: {} },
      },
      authMethods: [{ id: AUTH_METHOD, name: 'Login with opencode', description: 'Run `opencode auth login` in the terminal' }],
      agentInfo: { name: 'OpenCode', version },
      _meta: { steering: { supported: true, attachments: true } },
    }
  }

  // --- Catalog ---

  private async readQuota(signal?: AbortSignal): Promise<unknown> {
    if (this.routed) return { data: null }
    try {
      return await this.get('/api/experimental/usage/limits', signal)
    } catch (error) {
      if (error instanceof ServerAnswer) {
        if (error.status === 404 || error.status === 501) throw new RpcError(RPC.methodNotFound, 'Usage limits unsupported')
        if (error.status === 401 || error.status === 403) throw new RpcError(RPC.authRequired, 'Authentication required')
      }
      throw error
    }
  }

  private catalog(cwd: string, signal?: AbortSignal): Promise<Catalog> {
    const key = resolve(cwd)
    let known = this.catalogs.get(key)
    if (!known) {
      const loading = this.loadCatalog(cwd).then(
        catalog => {
          if (this.catalogs.get(key) === loading) this.syncCommands(key, catalog)
          return catalog
        },
        (error: unknown) => {
          if (this.catalogs.get(key) === loading) this.catalogs.delete(key)
          throw error
        },
      )
      loading.catch(() => {})
      known = loading
      this.catalogs.set(key, loading)
    }
    return raceAbort(known, signal)
  }

  private async loadCatalog(cwd: string): Promise<Catalog> {
    const location = OpencodeWire.location(cwd)
    const deadline = Date.now() + CATALOG_WAIT_MS
    // A location that has just started lists no plugins until they are active; providers may add models after that.
    while (Date.now() < deadline) {
      const plugins = rec(await this.get(`/api/plugin?${location}`).catch(() => undefined)).data
      if (Array.isArray(plugins) && plugins.length) break
      await sleep(CATALOG_POLL_MS)
    }
    for (;;) {
      const [models, preferred, agents, commands, definitions, skills] = await Promise.all([
        this.get(`/api/model?${location}`),
        this.get(`/api/model/default?${location}`),
        this.get(`/api/agent?${location}`),
        this.get(`/api/command?${location}`),
        this.commandDefinitions(cwd),
        this.get(`/api/skill?${location}`).catch(() => undefined),
      ])
      const list: ModelInfo[] = (Array.isArray(rec(models).data) ? (rec(models).data as unknown[]) : []).flatMap(item => {
        const model = rec(item)
        if (model.enabled !== true || typeof model.providerID !== 'string' || typeof model.id !== 'string') return []
        const variants = (Array.isArray(model.variants) ? model.variants : []).flatMap(variant => {
          const id = rec(variant).id
          return typeof id === 'string' ? [id] : []
        })
        const context = rec(model.limit).context
        return [
          {
            providerID: model.providerID,
            id: model.id,
            name: str(model.name) ?? model.id,
            variants,
            ...(typeof context === 'number' && context > 0 ? { context } : {}),
          },
        ]
      })
      const wanted = modelRef(rec(preferred).data)
      const found = (wanted ? list.find(item => item.providerID === wanted.providerID && item.id === wanted.id) : undefined) ?? list[0]
      const modes = (Array.isArray(rec(agents).data) ? (rec(agents).data as unknown[]) : []).flatMap(item => {
        const agent = rec(item)
        if (typeof agent.id !== 'string' || agent.mode === 'subagent' || agent.hidden === true) return []
        return [
          {
            id: agent.id,
            name: str(agent.name) ?? agent.id,
            ...(typeof agent.description === 'string' ? { description: agent.description } : {}),
          },
        ]
      })
      const listed = (Array.isArray(rec(commands).data) ? (rec(commands).data as unknown[]) : []).flatMap(item => {
        const command = rec(item)
        if (typeof command.name !== 'string' || BUILTIN_COMMANDS.has(command.name)) return []
        return [{ name: command.name, ...(typeof command.description === 'string' ? { description: command.description } : {}) }]
      })
      if (found && modes[0])
        return {
          models: list,
          defaultModel: {
            providerID: found.providerID,
            id: found.id,
            ...(found.variants.includes(DEFAULT_VARIANT) ? { variant: DEFAULT_VARIANT } : {}),
          },
          modes,
          defaultModeID: modes[0].id,
          commands: describeCommands(listed, definitions, new Set(modes.map(mode => mode.id))),
          definitions,
          ownGoal: ownGoal(listed, definitions),
          ...(Array.isArray(rec(skills).data) ? { skills: readSkills(rec(skills).data, cwd) } : {}),
        }
      if (Date.now() >= deadline)
        throw new RpcError(RPC.internal, found ? 'OpenCode lists no primary agents' : 'OpenCode lists no models it can use')
      await sleep(CATALOG_POLL_MS)
    }
  }

  /** The answer may hold the person's keys: only what its commands are is read from it, and it is not kept. */
  private async commandDefinitions(cwd: string, signal?: AbortSignal): Promise<CommandDefinitions> {
    const entries = await this.get(`/api/config?${OpencodeWire.location(cwd)}`, signal).catch(() => undefined)
    return readCommandDefinitions(entries, this.env, cwd)
  }

  /** A location's models, agents, commands or skills changed: read again, and tell the sessions there what changed. */
  private reloadCatalog(directory: string | undefined): void {
    const keys = directory === undefined ? [...this.catalogs.keys()] : [resolve(directory)].filter(key => this.catalogs.has(key))
    for (const key of keys) {
      const loading = this.loadCatalog(key)
      this.catalogs.set(key, loading)
      loading.then(
        catalog => {
          if (this.catalogs.get(key) !== loading) return
          this.syncCommands(key, catalog)
          for (const attached of this.sessions.values()) if (resolve(attached.cwd) === key) this.showChanges(attached, catalog)
        },
        () => {
          if (this.catalogs.get(key) !== loading) return
          this.catalogs.delete(key)
        },
      )
    }
  }

  private syncCommands(cwd: string, catalog: Catalog): void {
    this.catalogCommands.set(resolve(cwd), { names: catalog.commands.map(command => command.name), ownGoal: catalog.ownGoal })
    const known = [...this.catalogCommands.values()]
    const goal = known.some(item => item.ownGoal) && known.every(item => item.ownGoal || !item.names.includes('goal'))
    this.commandsWithoutContext.clear()
    this.idleCommands.clear()
    this.steerCommands.clear()
    if (goal) this.steerCommands.add('goal')
    for (const name of [...BUILTIN_COMMANDS.keys(), RENAME_COMMAND, ...known.flatMap(item => item.names)]) {
      this.commandsWithoutContext.add(name)
      if (!this.steerCommands.has(name)) this.idleCommands.add(name)
    }
  }

  /** Command changes from attach onward, and option changes after the first turn. */
  private showChanges(attached: Attached, catalog: Catalog): void {
    const options = JSON.stringify(configOptions(catalog, attached.selection))
    const commands = availableCommands(catalog)
    if (attached.shownOptions !== undefined && options !== attached.shownOptions) {
      attached.shownOptions = options
      this.send(attached.id, { sessionUpdate: 'config_option_update', configOptions: JSON.parse(options) as unknown[] })
    }
    const reported = JSON.stringify(commands)
    if (reported !== attached.shownCommands) {
      attached.shownCommands = reported
      this.send(attached.id, { sessionUpdate: 'available_commands_update', availableCommands: commands })
    }
    this.showSkills(attached, catalog)
    // Whether `/goal` can be offered as buttons follows the commands.
    const goal = this.goals.get(attached.id)
    if (goal) this.showGoal(attached, goal, catalog)
  }

  private showSkills(attached: Attached, catalog: Catalog): void {
    const bounded = catalog.skills && boundSessionSkills(catalog.skills)
    const shown = JSON.stringify(bounded ?? null)
    if (shown === attached.shownSkills) return
    attached.shownSkills = shown
    this.send(attached.id, { sessionUpdate: SESSION_SKILLS_UPDATE, ...(bounded ?? { skills: null }) })
  }

  // --- Sessions ---

  private require(sessionId: unknown): Attached {
    const attached = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
    if (!attached) throw new RpcError(RPC.notFound, 'Session not found')
    return attached
  }

  private async attach(
    session: Json,
    cwd: string,
    mcpServers: unknown,
    signal?: AbortSignal,
  ): Promise<{ attached: Attached; configOptions: Json[] }> {
    const id = String(session.id)
    const catalog = await this.catalog(cwd, signal)
    const servers = (Array.isArray(mcpServers) ? mcpServers : []).filter(isRecord)
    const configs = servers.map(server => [String(server.name), mcpConfig(server, this.blankedMcpEnv)] as const)
    const previous = this.sessions.get(id)
    const commands = availableCommands(catalog)
    this.syncCommands(cwd, catalog)
    this.foreignSessions.clear()
    const attached: Attached = {
      id,
      cwd,
      shownCommands: JSON.stringify(commands),
      selection: {
        ...(modelRef(session.model) ? { model: modelRef(session.model) } : {}),
        ...(typeof session.agent === 'string' ? { modeID: session.agent } : {}),
      },
      mcp: previous?.mcp ?? new Map(),
      notices: previous?.notices ?? new Map(),
    }
    this.sessions.set(id, attached)
    this.send(id, { sessionUpdate: 'available_commands_update', availableCommands: commands })
    this.showSkills(attached, catalog)
    for (const [name, config] of configs) {
      const text = JSON.stringify(config)
      if (attached.mcp.get(name) === text) continue
      await this.call('PUT', `/api/experimental/mcp/${encodeURIComponent(name)}?${OpencodeWire.location(cwd)}`, { config }, signal)
      attached.mcp.set(name, text)
    }
    return { attached, configOptions: configOptions(catalog, attached.selection) }
  }

  private async newSession(params: Json, signal?: AbortSignal): Promise<unknown> {
    const cwd = str(params.cwd) ?? ''
    const directories = parseDirectories(cwd, params.additionalDirectories)
    // A catalog that cannot be read leaves no session behind.
    await this.catalog(cwd, signal)
    const created = rec(
      rec(
        await this.post(
          '/api/session',
          {
            location: { directory: cwd },
            ...(directories.length ? { permissions: directoryRules(directories), metadata: { [DIRECTORIES_KEY]: directories } } : {}),
          },
          signal,
        ),
      ).data,
    )
    if (typeof created.id !== 'string') throw new RpcError(RPC.internal, 'OpenCode did not name the new session')
    const { attached, configOptions: options } = await this.attach(created, cwd, params.mcpServers, signal)
    this.unprompted.add(attached.id)
    return { sessionId: attached.id, configOptions: options, ...(await this.facts(cwd, signal)) }
  }

  /** What OpenCode's own settings decide beside the mode, for the setup answer (`PERMISSION_FACTS`). */
  private async facts(cwd: string, signal?: AbortSignal): Promise<{ _meta?: Record<string, unknown> }> {
    const lines = [...(await this.savedRules(cwd, signal)), ...(this.routed ? await this.pinnedElsewhere(cwd, signal) : [])]
    return lines.length ? { _meta: { [PERMISSION_FACTS]: lines } } : {}
  }

  private async session(sessionId: unknown, cwd: string, signal?: AbortSignal): Promise<Json> {
    if (typeof sessionId !== 'string' || !sessionId.startsWith('ses')) throw new RpcError(RPC.notFound, 'Session not found')
    const session = rec(rec(await this.get(`/api/session/${encodeURIComponent(sessionId)}`, signal)).data)
    const directory = str(rec(session.location).directory)
    if (!directory || !sameDirectory(directory, cwd)) throw new RpcError(RPC.invalidParams, `session ${sessionId} does not belong to cwd`)
    return session
  }

  /** The session's grants for other folders become the ones asked for now, as `opencode acp` keeps them. */
  private async activate(session: Json, directories: string[], signal?: AbortSignal): Promise<void> {
    const previous = storedDirectories(session)
    const owned = directoryRules(previous).map(rule => JSON.stringify(rule))
    const current = Array.isArray(session.permissions) ? session.permissions.filter(isRecord) : []
    const permissions = [...directoryRules(directories), ...current.filter(rule => !owned.includes(JSON.stringify(rule)))]
    const metadata = {
      ...Object.fromEntries(Object.entries(rec(session.metadata)).filter(([name]) => name !== DIRECTORIES_KEY)),
      ...(directories.length ? { [DIRECTORIES_KEY]: directories } : {}),
    }
    const permissionsChanged = JSON.stringify(permissions) !== JSON.stringify(current)
    const metadataChanged = JSON.stringify(previous) !== JSON.stringify(directories)
    if (!permissionsChanged && !metadataChanged) return
    await this.call(
      'PATCH',
      `/api/session/${encodeURIComponent(String(session.id))}`,
      {
        ...(permissionsChanged ? { permissions } : {}),
        ...(metadataChanged ? { metadata } : {}),
      },
      signal,
    )
  }

  private async resume(params: Json, replay: boolean, signal?: AbortSignal): Promise<unknown> {
    const cwd = str(params.cwd) ?? ''
    const directories = parseDirectories(cwd, params.additionalDirectories)
    const session = await this.session(params.sessionId, cwd, signal)
    // Only for a session Latch started (the runtime says so): one brought in, or read for a preview, may be running in
    // the person's own OpenCode right now, and is left as it is.
    if (!replay && params[RELEASE_CLAIM] === true) await this.releaseClaim(session, signal)
    await this.activate(session, directories, signal)
    const directory = str(rec(session.location).directory) ?? cwd
    const { attached, configOptions: options } = await this.attach(session, directory, params.mcpServers, signal)
    if (!replay) {
      const { _meta: facts } = await this.facts(directory, signal)
      const goal = await this.readGoal(attached, signal)
      return { configOptions: options, ...(facts || goal ? { _meta: { ...facts, ...(goal ? { [GOAL_META]: goal } : {}) } } : {}) }
    }
    try {
      let cursor: string | undefined
      for (;;) {
        const path = `/api/session/${encodeURIComponent(attached.id)}/message?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : '&order=asc'}`
        const page = rec(await this.get(path, signal))
        if (signal?.aborted) throw new RpcError(RPC.cancelled, 'Request cancelled')
        for (const message of Array.isArray(page.data) ? page.data : [])
          for (const update of replayUpdates(rec(message), directory)) this.send(attached.id, update)
        cursor = str(rec(page.cursor).next)
        if (!cursor || !Array.isArray(page.data) || !page.data.length) break
      }
    } catch (error) {
      this.sessions.delete(attached.id)
      throw error
    }
    return { configOptions: configOptions(await this.catalog(attached.cwd, signal), attached.selection) }
  }

  private async list(params: Json, signal?: AbortSignal): Promise<unknown> {
    const cwd = str(params.cwd)
    if (cwd !== undefined && !isAbsolute(cwd)) throw new RpcError(RPC.invalidParams, 'cwd must be an absolute path')
    const query = [
      ...(cwd !== undefined ? [`directory=${encodeURIComponent(cwd)}`] : []),
      'order=desc',
      'limit=100',
      ...(typeof params.cursor === 'string' && params.cursor ? [`cursor=${encodeURIComponent(params.cursor)}`] : []),
    ].join('&')
    const page = rec(await this.get(`/api/session?${query}`, signal))
    const rows = (Array.isArray(page.data) ? page.data : []).filter(isRecord)
    const next = str(rec(page.cursor).next)
    return {
      sessions: rows.flatMap(session => {
        if (typeof session.id !== 'string') return []
        const time = rec(session.time)
        const created = typeof time.created === 'number' ? time.created : 0
        const updated = typeof time.updated === 'number' ? time.updated : created
        const additionalDirectories = storedDirectories(session)
        return [
          {
            sessionId: session.id,
            cwd: str(rec(session.location).directory) ?? '',
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
            title: str(session.title) || `New session - ${new Date(created).toISOString()}`,
            updatedAt: new Date(updated).toISOString(),
          },
        ]
      }),
      // A page that ends the list still names a cursor; an empty page ends it.
      ...(next && rows.length ? { nextCursor: next } : {}),
    }
  }

  private async close(params: Json, signal?: AbortSignal): Promise<unknown> {
    const sessionId = str(params.sessionId)
    if (!sessionId) return {}
    // Work the server goes on with after a turn, such as a background subagent, stops with the session.
    if (this.turns.has(sessionId)) await this.cancel(sessionId)
    else if (sessionId.startsWith('ses'))
      await this.post(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, signal).catch(() => {})
    await this.cleanupChildren(sessionId, signal)
    this.forget(sessionId)
    // Opened and closed without a prompt: removed rather than kept as an empty session, unless another client used it.
    if (this.unprompted.delete(sessionId)) {
      const messages = rec(
        await this.get(`/api/session/${encodeURIComponent(sessionId)}/message?limit=1`, signal).catch(() => undefined),
      ).data
      if (Array.isArray(messages) && !messages.length)
        await this.call('DELETE', `/api/session/${encodeURIComponent(sessionId)}`, undefined, signal).catch(() => {})
    }
    return {}
  }

  private async remove(params: Json, signal?: AbortSignal): Promise<unknown> {
    const sessionId = str(params.sessionId)
    if (!sessionId) return {}
    this.unprompted.delete(sessionId)
    if (this.turns.has(sessionId)) await this.cancel(sessionId)
    await this.cleanupChildren(sessionId, signal)
    if (sessionId.startsWith('ses'))
      await this.call('DELETE', `/api/session/${encodeURIComponent(sessionId)}`, undefined, signal).catch((error: unknown) => {
        if (error instanceof ServerAnswer && (error.status === 404 || error.status === 400)) return
        throw error
      })
    this.forget(sessionId)
    return {}
  }

  private forget(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.goals.delete(sessionId)
    this.dropJobs(sessionId)
  }

  /** A stop, and the end of the session, are for what its background work would wake it for as well. */
  private dropJobs(sessionId: string): void {
    for (const [id, root] of this.jobs) if (root === sessionId) this.jobs.delete(id)
  }

  private async rename(sessionId: string, title: string, signal?: AbortSignal): Promise<unknown> {
    const name = title.trim()
    // OpenCode takes an empty title as a request to have its model write one.
    if (!name) throw new LatchError('请在 /rename 后写上新名称。')
    await this.call('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { title: name }, signal)
    return {}
  }

  // --- The goal OpenCode keeps ---

  private showGoal(attached: Attached, goal: Json | null, catalog: Catalog | undefined): void {
    const read = sessionGoalOf(goal, { controlled: catalog?.ownGoal === true })
    if (read === undefined) return
    const shown = JSON.stringify(read)
    if (shown === attached.shownGoal) return
    attached.shownGoal = shown
    this.send(attached.id, { sessionUpdate: GOAL_UPDATE, goal: read })
  }

  private goalActive(sessionId: string): boolean {
    return this.goals.get(sessionId)?.status === 'active'
  }

  /** The goal the session was opened with; an OpenCode without goals answers with an error, which is none. */
  private async readGoal(attached: Attached, signal?: AbortSignal): Promise<unknown> {
    const answer = await this.post(
      `/api/rpc/opencode.goal/get?${OpencodeWire.location(attached.cwd)}`,
      { input: { sessionID: attached.id } },
      signal,
    ).catch(() => undefined)
    const goal = rec(answer).output
    const catalog = await this.catalog(attached.cwd, signal)
    const resting = !this.running.has(attached.id) && ![...this.jobs.values()].includes(attached.id)
    const read = sessionGoalOf(goal, { controlled: catalog.ownGoal, resting })
    if (!read || !isRecord(goal)) return undefined
    this.goals.set(attached.id, resting && goal.status === 'active' ? { ...goal, status: 'paused' } : goal)
    attached.shownGoal = JSON.stringify(read)
    return read
  }

  private async onGoal(sessionId: string, goal: unknown): Promise<void> {
    const attached = this.sessions.get(sessionId)
    if (!attached || (goal !== null && !isRecord(goal))) return
    if (goal) this.goals.set(sessionId, goal)
    else this.goals.delete(sessionId)
    const turn = this.turns.get(sessionId)
    if (turn?.rest?.held && !this.goalActive(sessionId)) void this.settle(turn, turn.cancelled ? 'interrupted' : 'succeeded')
    const catalog = await this.catalog(attached.cwd).catch(() => undefined)
    if (this.sessions.get(sessionId) === attached && (this.goals.get(sessionId) ?? null) === goal) this.showGoal(attached, goal, catalog)
  }

  /** `/goal pause`, only where that is OpenCode's own command. */
  private async pauseGoal(sessionId: string): Promise<void> {
    if (!this.goalActive(sessionId) || !this.steerCommands.has('goal')) return
    await this.post(
      `/api/session/${encodeURIComponent(sessionId)}/command`,
      { name: 'goal', text: 'pause', delivery: 'steer' },
      AbortSignal.timeout(GOAL_PAUSE_MS),
    ).catch(() => {})
  }

  /**
   * The run ended well. With its goal still active OpenCode waits for work of the session's own in the background and
   * goes on by itself then: that is the same turn. Without such work, nothing would come.
   */
  private async rest(turn: Turn): Promise<void> {
    clearTimeout(turn.rest?.timer)
    if (turn.cancelled || !this.goalActive(turn.sessionId)) return this.settle(turn, 'succeeded')
    const rest: NonNullable<Turn['rest']> = {}
    turn.rest = rest
    const waits = await this.goalWaits(turn.sessionId)
    // It went on meanwhile.
    if (turn.rest !== rest || turn.ending) return
    if (waits && !turn.cancelled && this.goalActive(turn.sessionId)) rest.held = true
    else await this.settle(turn, turn.cancelled ? 'interrupted' : 'succeeded')
  }

  private async goalWaits(sessionId: string): Promise<boolean> {
    const id = encodeURIComponent(sessionId)
    const signal = AbortSignal.timeout(USAGE_TIMEOUT_MS)
    const [jobs, inbox] = await Promise.all(
      [`/api/experimental/job?sessionID=${id}&status=running`, `/api/session/${id}/inbox`].map(async path => {
        const { data } = rec(await this.get(path, signal).catch(() => undefined))
        return Array.isArray(data) ? data.map(rec) : []
      }),
    )
    return (
      jobs!.some(job => job.sessionID === sessionId && job.status === 'running')
      || inbox!.some(item => item.type === 'synthetic' && BACKGROUND_SOURCES.has(sourceOf(item) ?? ''))
    )
  }

  private onJob(info: Json): void {
    const id = str(info.id)
    const sessionID = str(info.sessionID)
    const owner = this.rootOf(sessionID)
    if (!id || !owner) return
    if (info.status === 'running') {
      // A process the person asked to keep outlives this server and holds nothing here.
      if (info.persistent !== true && this.jobs.size < MAX_FOREIGN_SESSIONS) this.jobs.set(id, owner.root)
      return
    }
    this.jobs.delete(id)
    const turn = this.turns.get(owner.root)
    const rest = turn?.rest
    if (!turn || !rest?.held || owner.child) return
    clearTimeout(rest.timer)
    rest.timer = setTimeout(() => {
      if (turn.rest === rest && !turn.ending) void this.rest(turn)
    }, GOAL_WAKE_MS)
    rest.timer.unref()
  }

  private async cleanupChildren(rootSessionId: string, signal?: AbortSignal): Promise<void> {
    const owned: string[] = []
    for (const [id, child] of this.children) {
      if (child.root !== rootSessionId) continue
      owned.push(id)
      this.children.delete(id)
      clearProgress(this.childEvents.get(id))
      this.childEvents.delete(id)
      this.pendingChildEvents.delete(id)
      this.noteForeignSession(id)
    }
    for (const [askId, ask] of this.asks) {
      if (ask.root !== rootSessionId || ask.settled) continue
      ask.settled = true
      this.asks.delete(askId)
      void this.settleAsk(askId, ask, undefined)
    }
    const running = owned.filter(id => this.running.has(id))
    if (running.length) {
      await Promise.allSettled(running.map(id => this.post(`/api/session/${encodeURIComponent(id)}/interrupt`, {}, signal).catch(() => {})))
    }
  }

  private async setOption(params: Json, signal?: AbortSignal): Promise<unknown> {
    const attached = this.require(params.sessionId)
    const configId = str(params.configId) ?? ''
    if (typeof params.value !== 'string') throw new RpcError(RPC.invalidParams, `unknown config option: ${clip(configId, 200)}`)
    const value = params.value
    let catalog = await this.catalog(attached.cwd, signal)
    let change: ReturnType<typeof resolveChange>
    try {
      change = resolveChange(catalog, attached.selection, configId, value)
    } catch (error) {
      // A model, agent or effort the cached catalog does not know yet may be in a fresh read.
      if (!(error instanceof RpcError) || !/^(model|effort|mode) not found/u.test(error.message)) throw error
      this.catalogs.delete(resolve(attached.cwd))
      catalog = await this.catalog(attached.cwd, signal)
      change = resolveChange(catalog, attached.selection, configId, value)
    }
    if ('model' in change) await this.post(`/api/session/${encodeURIComponent(attached.id)}/model`, { model: change.model }, signal)
    else await this.post(`/api/session/${encodeURIComponent(attached.id)}/agent`, { agent: change.modeID }, signal)
    attached.selection = { ...attached.selection, ...change }
    const options = configOptions(catalog, attached.selection)
    if (attached.shownOptions !== undefined) attached.shownOptions = JSON.stringify(options)
    return { configOptions: options }
  }

  // --- Turns ---

  private async prompt(params: Json, context?: PromptContext): Promise<unknown> {
    const attached = this.require(params.sessionId)
    const busy = () => new RpcError(RPC.internal, `Session already has an active prompt: ${attached.id}`)
    if (this.opening.has(attached.id)) throw busy()
    const blocks = (Array.isArray(params.prompt) ? params.prompt : []).filter(isRecord)
    if (blocks.some(block => block.type === 'image' && !block.data && !block.uri))
      throw new RpcError(RPC.invalidParams, 'image content has no data or uri')
    const prepared = preparePrompt(blocks)
    const compaction = prepared.slash?.name === 'compact'
    if (compaction && (prepared.slash!.args.trim() || prepared.files.length || prepared.synthetic.length))
      throw new LatchError('OpenCode 的 /compact 不支持参数或附件，请单独发送 /compact。')
    const opening: { cancelled?: true } = {}
    this.opening.set(attached.id, opening)
    let catalog: Catalog
    try {
      await this.refusedTurnEnded(attached.id)
      if (this.turns.has(attached.id)) throw busy()
      ;[catalog] = await Promise.all([this.catalog(attached.cwd), this.readSpend(attached)])
      // A run of OpenCode's own may have begun meanwhile.
      await this.refusedTurnEnded(attached.id)
      if (this.turns.has(attached.id)) throw busy()
    } finally {
      this.opening.delete(attached.id)
    }
    if (opening.cancelled) return { stopReason: 'cancelled', _meta: {} }
    this.unprompted.delete(attached.id)
    attached.shownOptions ??= JSON.stringify(configOptions(catalog, attached.selection))
    const command = !compaction && prepared.slash ? catalog.commands.find(item => item.name === prepared.slash!.name) : undefined
    if (!command && prepared.slash?.name === RENAME_COMMAND) {
      await this.rename(attached.id, prepared.slash.args)
      return { stopReason: 'end_turn', _meta: {} }
    }
    const skills = namedSkills(context?.userText, catalog.skills ?? [])
    const startId = command ? undefined : messageId()
    let submitted!: () => void
    const turn = this.newTurn(attached, new Promise<void>(resolvePromise => (submitted = resolvePromise)))
    if (startId) turn.startId = startId
    const path = `/api/session/${encodeURIComponent(attached.id)}`
    try {
      if (command) {
        const ran = await this.runCommand(turn, command.name, prepared, skills)
        if (this.turns.get(attached.id) === turn && turn.startId === undefined) {
          // It ran, but queued nothing: no run follows.
          await this.finishSteers(turn)
          turn.resolve({ stopReason: ran && !turn.cancelled ? 'end_turn' : 'cancelled', _meta: {} })
        }
      } else {
        if (prepared.synthetic.length) await this.postContext(turn, prepared.synthetic)
        if (compaction) await this.post(`${path}/compact`, { id: startId, delivery: 'steer' })
        else
          await this.post(`${path}/prompt`, {
            id: startId,
            text: prepared.text,
            files: prepared.files,
            ...(skills.length ? { skills } : {}),
            delivery: 'steer',
          })
      }
    } catch (error) {
      if (this.turns.get(attached.id) === turn) this.turns.delete(attached.id)
      throw error
    } finally {
      submitted()
    }
    return turn.done
  }

  /** The session's total before the turn: the person may have used the session in their own OpenCode since the last one. */
  private async readSpend(attached: Attached): Promise<void> {
    const path = `/api/session/${encodeURIComponent(attached.id)}`
    const read = await this.get(path, AbortSignal.timeout(SPEND_TIMEOUT_MS)).catch(() => undefined)
    const total = readSessionTokens(rec(rec(read).data).tokens)
    attached.spend = total && rebase(attached.spend, total)
  }

  private newTurn(attached: Attached, submitted: Promise<void>): Turn {
    let resolveTurn!: (result: unknown) => void
    let rejectTurn!: (error: Error) => void
    const done = new Promise<unknown>((resolvePromise, rejectPromise) => {
      resolveTurn = resolvePromise
      rejectTurn = rejectPromise
    })
    done.catch(() => {})
    const turn: Turn = {
      scope: Symbol(),
      submitted,
      done,
      sessionId: attached.id,
      cwd: attached.cwd,
      started: false,
      cancelled: false,
      interrupted: false,
      tools: new Map(),
      compactions: new Map(),
      retries: new Map(),
      streamed: new Map(),
      resolve: resolveTurn,
      reject: rejectTurn,
    }
    this.turns.set(attached.id, turn)
    return turn
  }

  private async postContext(turn: Turn, texts: readonly string[]): Promise<void> {
    turn.contextId = messageId()
    await this.post(`/api/session/${encodeURIComponent(turn.sessionId)}/synthetic`, {
      id: turn.contextId,
      text: texts.join('\n\n'),
      description: 'ACP embedded context',
      delivery: 'steer',
      resume: false,
    })
  }

  /**
   * Runs one of OpenCode's commands and learns what it started. The server answers once the command has run, its own
   * shell included, and by then whatever it queued is in the inbox or already taken: that item starts the turn
   * (`startId`), and without one no run follows. False when the person did not let it run.
   */
  private async runCommand(
    turn: Turn,
    name: string,
    prepared: ReturnType<typeof preparePrompt>,
    skills: ReturnType<typeof namedSkills>,
  ): Promise<boolean> {
    const stopping = new AbortController()
    turn.stopping = stopping
    const args = prepared.slash?.args ?? ''
    // Read again: OpenCode announces a change of a command's name or description, not of what it runs.
    const ask = commandAsk(name, args, await this.commandDefinitions(turn.cwd))
    if (turn.cancelled) return false
    const callId = ask && `latch-command-${messageId()}`
    const settled = (status: 'completed' | 'failed') => {
      if (callId) this.send(turn.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: callId, status })
    }
    if (ask && !(await this.allowed(turn, callId!, ask))) return false
    if (turn.cancelled) return false
    const path = `/api/session/${encodeURIComponent(turn.sessionId)}`
    const before = await this.recentItems(path)
    if (prepared.synthetic.length) await this.postContext(turn, prepared.synthetic)
    try {
      await this.post(
        `${path}/command`,
        { name, text: args, files: prepared.files, ...(skills.length ? { skills } : {}), delivery: 'steer' },
        stopping.signal,
      )
      settled('completed')
    } catch (error) {
      settled('failed')
      await this.withdrawContext(path, turn)
      // Stopped while it ran: the server ends the command with the request, unless it was just done.
      if (!turn.cancelled) throw error
    }
    if (turn.startId === undefined) {
      const known = new Set(before.map(item => item.id))
      const started = (await this.recentItems(path)).find(item => !known.has(item.id) && this.startsTurn(turn, item))
      turn.startId ??= started?.id
    }
    if (turn.startId === undefined) await this.withdrawContext(path, turn)
    return true
  }

  private async withdrawContext(path: string, turn: Turn): Promise<void> {
    if (turn.contextId) await this.call('DELETE', `${path}/inbox/${encodeURIComponent(turn.contextId)}`).catch(() => {})
  }

  /** What the session's inbox holds and what it took last. */
  private async recentItems(path: string): Promise<Array<{ id: string; type?: string; source?: string }>> {
    const [inbox, messages] = await Promise.all([
      this.get(`${path}/inbox`),
      this.get(`${path}/message?limit=${RECENT_MESSAGES}&order=desc`),
    ])
    const list = (value: unknown) => {
      const { data } = rec(value)
      return Array.isArray(data) ? data.filter(isRecord) : []
    }
    return [
      ...list(inbox).map(item => ({ item, source: sourceOf(item) })),
      ...list(messages).map(item => ({ item, source: str(rec(item.metadata).source) })),
    ].flatMap(({ item, source }) => (typeof item.id === 'string' ? [{ id: item.id, type: str(item.type), source }] : []))
  }

  /** Whether an item that appeared while a command ran is what the command queued, not a notice of other work. */
  private startsTurn(turn: Turn, item: { id?: string; type?: string; source?: string }): boolean {
    if (!item.id || item.id === turn.contextId || turn.steerItems?.has(item.id)) return false
    return item.type === 'user' || item.type === 'compaction' || (item.type === 'synthetic' && !BACKGROUND_SOURCES.has(item.source ?? ''))
  }

  /** Asks the person about a command that runs a shell by itself, which OpenCode asks nobody about, under any mode. */
  private async allowed(turn: Turn, callId: string, ask: NonNullable<ReturnType<typeof commandAsk>>): Promise<boolean> {
    const requestId = `opencode-${callId}`
    const signal = turn.stopping!.signal
    const answer = this.handlers.request(
      'session/request_permission',
      {
        sessionId: turn.sessionId,
        toolCall: { toolCallId: callId, title: ask.title, kind: 'execute', rawInput: ask.input },
        options: COMMAND_OPTIONS,
      },
      requestId,
    )
    const result = await Promise.race([raceAbort(answer, signal), turn.done]).catch((error: unknown) => {
      if (error instanceof ConnectionClosed) throw error
      return undefined
    })
    if (signal.aborted) this.withdrawAsk(requestId)
    const outcome = rec(rec(result).outcome)
    const allowed = outcome.outcome === 'selected' && outcome.optionId === 'once'
    if (!allowed) this.send(turn.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'failed' })
    return allowed
  }

  /** `answered`: the answer came too late to count. */
  private withdrawAsk(requestId: string, answered = false): void {
    try {
      this.handlers.notification('$/cancel_request', { requestId, ...(answered ? { answered } : {}) })
    } catch {
      this.process.noise++
    }
  }

  /** OpenCode began to work with no prompt of Latch's: a turn like any other when the runtime takes it, stopped when not. */
  private beginOwn(attached: Attached): Turn {
    const sources = [...attached.notices.values()].map(notice => notice.source)
    const cause: OwnTurnCause =
      this.goalActive(attached.id) || sources.includes('goal')
        ? 'goal'
        : sources.some(source => source !== undefined && BACKGROUND_SOURCES.has(source))
          ? 'background'
          : 'other'
    const turn = this.newTurn(attached, Promise.resolve())
    turn.started = true
    const asked = (async () => (await this.handlers.ownTurn?.(attached.id, { cause, done: turn.done })) === true)()
    const own: NonNullable<Turn['own']> = {
      answered: asked
        .catch(() => false)
        .then(taken => {
          if (!taken) {
            own.refused = true
            if (this.turns.get(attached.id) === turn) {
              void this.cancel(attached.id)
              setTimeout(() => void this.limitRefused(turn), REFUSED_TURN_MS).unref()
            }
          }
          return taken
        }),
    }
    turn.own = own
    return turn
  }

  /** A run that Latch did not take and OpenCode does not end is ended with its process: nobody would see what it does. */
  private async limitRefused(turn: Turn): Promise<void> {
    const over = () => this.turns.get(turn.sessionId) !== turn
    if (over()) return
    const active = await this.get('/api/session/active').then(
      answer => rec(rec(answer).data),
      () => undefined,
    )
    if (over()) return
    if (active && !Object.hasOwn(active, turn.sessionId)) await this.settle(turn, 'interrupted')
    else await this.process.stop('kill', ABANDON_MS)
  }

  /** A prompt sent while OpenCode still ends a run Latch did not take would join that run. */
  private async refusedTurnEnded(sessionId: string): Promise<void> {
    const turn = this.turns.get(sessionId)
    if (turn?.own && !(await turn.own.answered)) await turn.done.catch(() => {})
  }

  /**
   * Adds input to a running turn (`delivery: 'steer', resume: false`), as `opencode acp` does: when the server reports no
   * active run, or every submitted item was confirmed withdrawn, the caller can queue the input (`promptRequired`).
   */
  private async steer(
    params: Json,
    onResult?: (result: unknown) => void,
    signal?: AbortSignal,
    hasTimeout = false,
    report?: PromptContext['steerDelivery'],
    userText?: string,
  ): Promise<unknown> {
    const attached = this.require(params.sessionId)
    const idleBehavior = rec(rec(params._meta).steering).idleBehavior
    if (idleBehavior !== undefined && idleBehavior !== 'promptRequired')
      throw new RpcError(RPC.invalidParams, 'unsupported steering idleBehavior')
    if (!Array.isArray(params.prompt)) throw new RpcError(RPC.invalidParams, 'prompt must be an array')
    const blocks = params.prompt.filter(isRecord)
    if (blocks.some(block => block.type === 'image' && !block.data && !block.uri))
      throw new RpcError(RPC.invalidParams, 'image content has no data or uri')
    const prepared = preparePrompt(blocks)
    if (prepared.slash && this.idleCommands.has(prepared.slash.name))
      throw new RpcError(RPC.invalidParams, `/${prepared.slash.name} runs only between turns`)
    const turn = this.turns.get(attached.id)
    if (!turn || turn.cancelled || turn.ending) return { outcome: 'promptRequired' }
    const steerSignal =
      hasTimeout && signal
        ? signal
        : signal
          ? AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_STEER_TIMEOUT_MS)])
          : AbortSignal.timeout(DEFAULT_STEER_TIMEOUT_MS)
    if (prepared.slash && this.steerCommands.has(prepared.slash.name)) {
      const control = goalControl(prepared.slash.args)
      // A new objective, and going on with a paused one, start a run of their own.
      if (control !== 'pause' && control !== 'clear') return { outcome: 'promptRequired' }
      try {
        await this.post(
          `/api/session/${encodeURIComponent(attached.id)}/command`,
          { name: prepared.slash.name, text: control, delivery: 'steer' },
          steerSignal,
        )
      } catch (error) {
        if (error instanceof ServerAnswer) throw error
        return { outcome: 'unknown' }
      }
      const answer = { outcome: 'injected' as const }
      report?.('consumed')
      onResult?.(answer)
      return answer
    }
    const active = rec(rec(await this.get('/api/session/active', steerSignal)).data)
    // With its goal waiting for work in the background nothing runs, and what is added sets the session going again.
    const waiting = turn.rest?.held === true
    if (this.turns.get(attached.id) !== turn || turn.cancelled || turn.ending || (!waiting && !Object.hasOwn(active, attached.id)))
      return { outcome: 'promptRequired' }
    const skills = namedSkills(userText, (await this.catalog(attached.cwd, steerSignal)).skills ?? [])
    const sending = (turn.sendingSteers ??= new Set())
    const operation = this.submitSteer(turn, prepared, skills, waiting, steerSignal, onResult, report)
    sending.add(operation)
    try {
      return await operation
    } finally {
      sending.delete(operation)
    }
  }

  private async submitSteer(
    turn: Turn,
    prepared: ReturnType<typeof preparePrompt>,
    skills: ReturnType<typeof namedSkills>,
    wakes: boolean,
    signal: AbortSignal,
    onResult?: (result: unknown) => void,
    report?: PromptContext['steerDelivery'],
  ): Promise<unknown> {
    const path = `/api/session/${encodeURIComponent(turn.sessionId)}`
    const ended = () => turn.ending || turn.cancelled || this.turns.get(turn.sessionId) !== turn
    const items: SteerItem[] = []
    const postItem = async (type: SteerItem['type'], body: Json) => {
      const item: SteerItem = { type, id: messageId(), delivered: false }
      items.push(item)
      ;(turn.steerItems ??= new Map()).set(item.id, item)
      await this.call(
        'POST',
        `${path}/${type === 'user' ? 'prompt' : 'synthetic'}`,
        { ...body, id: item.id, delivery: 'steer', resume: type === 'user' && wakes },
        signal,
      )
    }
    try {
      if (prepared.synthetic.length) {
        await postItem('synthetic', { text: prepared.synthetic.join('\n\n'), description: 'ACP embedded context' })
        if (ended() || signal.aborted) {
          const context = await this.withdrawSteer(path, items)
          return { outcome: !signal.aborted && context === 'withdrawn' ? 'promptRequired' : 'unknown' }
        }
      }
      await postItem('user', { text: prepared.text, files: prepared.files, ...(skills.length ? { skills } : {}) })
    } catch (error) {
      if (items.length === 1 && error instanceof ServerAnswer && error.status >= 400 && error.status < 500 && error.status !== 408)
        throw error
      // The write may still complete after its reply was lost. An empty inbox now cannot authorize another copy.
      await this.withdrawSteer(path, items)
      return { outcome: 'unknown' }
    }
    if (ended()) {
      const outcome = await this.withdrawSteer(path, items)
      if (outcome !== 'delivered') return { outcome: outcome === 'withdrawn' ? 'promptRequired' : 'unknown' }
      if (!signal.aborted) report?.('consumed')
    } else {
      const steer: InjectedSteer = { items, report: signal.aborted ? undefined : report }
      ;(turn.injectedSteers ??= []).push(steer)
      if (items.every(item => item.delivered)) reportDelivery(steer, 'delivered')
      else if (steer.report) {
        steer.report('pending')
        const check = () => {
          if (items.every(item => item.delivered)) reportDelivery(steer, 'delivered')
        }
        for (const item of items) if (!item.delivered) item.onDelivered = check
      }
    }
    if (signal.aborted) return { outcome: 'unknown' }
    const answer = { outcome: 'injected' as const }
    onResult?.(answer)
    return answer
  }

  /**
   * Stops the session's turn: open asks are refused, a prompt not yet taken is withdrawn, and the run is interrupted. The
   * turn ends only when the server reports that the run ended, or that none runs.
   */
  private async cancel(sessionId: string): Promise<void> {
    const opening = this.opening.get(sessionId)
    if (opening) opening.cancelled = true
    const turn = this.turns.get(sessionId)
    if (!turn || turn.cancelled || turn.ending) return
    turn.cancelled = true
    this.dropJobs(sessionId)
    turn.stopping?.abort()
    for (const [id, ask] of this.asks)
      if (ask.root === sessionId && !ask.settled) {
        ask.settled = true
        this.asks.delete(id)
        void this.settleAsk(id, ask, undefined)
      }
    // A prompt still being handed over would otherwise be queued after the stop.
    await turn.submitted
    if (this.turns.get(sessionId) !== turn) return this.pauseLeft(sessionId)
    const path = `/api/session/${encodeURIComponent(sessionId)}`
    if (!turn.started && turn.startId) await this.call('DELETE', `${path}/inbox/${encodeURIComponent(turn.startId)}`).catch(() => {})
    // Additions not yet taken would otherwise run in the next turn; the runtime tells the person the stop may have beaten them.
    await this.withdrawSteers(turn)
    if (turn.ending || this.turns.get(sessionId) !== turn) return this.pauseLeft(sessionId, turn)
    await this.interrupt(turn)
    // An interrupted run pauses its goal; one that was only waiting, or had just ended, would go on by itself later.
    await this.pauseGoal(sessionId)
    if (turn.rest) return this.settle(turn, 'interrupted')
    await this.confirmCancel(turn)
  }

  /** The run ended before the stop reached it: its goal stops too, unless the session has a later turn already. */
  private async pauseLeft(sessionId: string, turn?: Turn): Promise<void> {
    const current = this.turns.get(sessionId)
    if (!current || current === turn) await this.pauseGoal(sessionId)
  }

  /** The run's own end settles a stopped turn. One that never began, or that the server has lost, has none to come. */
  private async confirmCancel(turn: Turn): Promise<void> {
    const began = turn.started
    if (began) await sleep(ABANDON_MS)
    const over = () => turn.ending || this.turns.get(turn.sessionId) !== turn
    if (over()) return
    let active: unknown
    try {
      active = rec(await this.get('/api/session/active')).data
    } catch {
      return
    }
    if (!isRecord(active) || turn.started !== began || over() || Object.hasOwn(active, turn.sessionId)) return
    if (began) {
      this.running.delete(turn.sessionId)
      return this.settle(turn, 'interrupted')
    }
    if (this.running.has(turn.sessionId)) return
    await this.finishSteers(turn)
    turn.resolve({ stopReason: 'cancelled', _meta: {} })
  }

  private async withdrawSteer(path: string, items: SteerItem[]): Promise<Withdrawal> {
    const results = await Promise.all(items.map(item => this.withdrawItem(path, item)))
    if (results.every(result => result === 'withdrawn')) return 'withdrawn'
    if (results.every(result => result === 'delivered')) return 'delivered'
    return 'unknown'
  }

  private async withdrawItem(path: string, item: SteerItem): Promise<Withdrawal> {
    if (item.delivered) return 'delivered'
    const id = encodeURIComponent(item.id)
    const signal = AbortSignal.timeout(WITHDRAW_STEER_MS)
    try {
      await this.call('DELETE', `${path}/inbox/${id}`, undefined, signal)
    } catch {
      return item.delivered ? 'delivered' : 'unknown'
    }
    // DELETE also returns 204 for an already delivered item. Its original ID moves to message history on delivery.
    try {
      const message = rec(rec(await this.call('GET', `${path}/message/${id}`, undefined, signal)).data)
      return message.id === item.id && message.type === item.type ? 'delivered' : 'unknown'
    } catch (error) {
      if (item.delivered) return 'delivered'
      return error instanceof ServerAnswer && error.status === 404 && error.tag === 'MessageNotFoundError' ? 'withdrawn' : 'unknown'
    }
  }

  /** A stop and the terminal event can race. Both wait for the same cleanup of already acknowledged additions. */
  private withdrawSteers(turn: Turn): Promise<void> {
    return (turn.withdrawal ??= this.withdrawInjectedSteers(turn))
  }

  private async withdrawInjectedSteers(turn: Turn): Promise<void> {
    const path = `/api/session/${encodeURIComponent(turn.sessionId)}`
    const results = await Promise.all(
      (turn.injectedSteers ?? []).map(async steer => {
        const result = await this.withdrawSteer(path, steer.items)
        reportDelivery(steer, result)
        return result
      }),
    )
    const unknown = results.includes('unknown')
    if (unknown || (!turn.cancelled && results.includes('withdrawn')))
      this.send(turn.sessionId, {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: unknown
          ? '无法确认 OpenCode 是否已撤回追加的内容，请核对会话记录。'
          : '本轮结束前 OpenCode 没有读到最后追加的内容，已撤回；需要的话请重新发送',
      })
  }

  private async interrupt(turn: Turn): Promise<void> {
    turn.interrupted = true
    await this.post(`/api/session/${encodeURIComponent(turn.sessionId)}/interrupt`).catch(() => {})
  }

  /** Keep the session occupied until its pending writes have answered or timed out and their cleanup has settled. */
  private async finishSteers(turn: Turn): Promise<void> {
    turn.ending = true
    clearTimeout(turn.rest?.timer)
    clearProgress(turn)
    for (const [id, state] of this.childEvents) {
      if (state.scope !== turn.scope || this.running.has(id)) continue
      clearProgress(state)
      this.childEvents.delete(id)
    }
    await Promise.allSettled(turn.sendingSteers ?? [])
    await this.withdrawSteers(turn)
    if (this.turns.get(turn.sessionId) === turn) this.turns.delete(turn.sessionId)
  }

  private async settle(turn: Turn, terminal: Terminal): Promise<void> {
    if (turn.ending) return
    await this.finishSteers(turn)
    const error = turn.stepError ?? turn.executionError
    const type = str(error?.type)
    if (terminal !== 'interrupted' && type === 'provider.auth')
      return turn.reject(new RpcError(RPC.authRequired, 'provider authentication required'))
    this.countOutside(turn)
    await this.noteRunElsewhere(turn).catch(() => {})
    if (terminal !== 'interrupted' && error && type !== 'aborted' && type !== 'provider.content-filter') {
      await this.sendUsage(turn).catch(() => {})
      const usage = turn.usage?.turn && totalTokens(turn.usage.turn) > 0 ? promptUsage(turn.usage.turn) : undefined
      return turn.reject(
        new RpcError(RPC.internal, clip(this.redact(redactKnownSecrets(str(error.message) || 'OpenCode prompt failed')), 4000), {
          ...(usage ? { usage } : {}),
          ...(type ? { errorName: type } : {}),
        }),
      )
    }
    await this.sendUsage(turn).catch(() => {})
    const stopReason =
      terminal === 'interrupted' || type === 'aborted'
        ? 'cancelled'
        : turn.finish === 'length'
          ? 'max_tokens'
          : turn.finish === 'content-filter' || type === 'provider.content-filter'
            ? 'refusal'
            : 'end_turn'
    const usage = promptUsage(turn.usage?.turn)
    const retry = turn.retries.get(turn.sessionId)
    turn.resolve({ stopReason, ...(usage ? { usage } : {}), _meta: retry ? { [RETRY_META]: retry } : {} })
  }

  /**
   * OpenCode's background service, as it starts, carries on every session whose run it does not hold itself, taking it
   * for one a crash cut off: a turn of Latch's under way is run a second time, by the person's own settings. Latch can
   * neither see nor stop that run, so the person is told; the session's `busy` time is then not that of a run begun here.
   */
  private async noteRunElsewhere(turn: Turn): Promise<void> {
    const attached = this.sessions.get(turn.sessionId)
    if (attached?.began === undefined) return
    const read = await this.get(`/api/session/${encodeURIComponent(turn.sessionId)}`, AbortSignal.timeout(USAGE_TIMEOUT_MS))
    const { busy } = rec(rec(rec(read).data).time)
    const elsewhere = () => typeof busy === 'number' && busy - (attached.began ?? busy) > ELSEWHERE_MS
    if (!elsewhere()) return
    await sleep(ELSEWHERE_CHECK_MS)
    if (!elsewhere()) return
    this.send(turn.sessionId, {
      sessionUpdate: 'notice',
      severity: 'warning',
      title:
        '本轮运行期间，另一个 OpenCode 进程（通常是它的后台服务）也运行了这个会话：它按你自己的 OpenCode 设置执行，不经过 Latch 的审批，Latch 也停不了它。请在 OpenCode 里查看或停止，并核对改动。',
    })
  }

  /**
   * Adds to the turn what the session used beside its steps. A title written after the run ended goes with the next turn,
   * as its cost does.
   */
  private countOutside(turn: Turn): void {
    const spend = this.sessions.get(turn.sessionId)?.spend
    if (!spend) return
    const outside = uncounted(spend)
    if (totalTokens(outside) === 0) return
    spend.counted = addTokens(spend.counted, outside)
    turn.usage = { ...turn.usage, turn: addTokens(turn.usage?.turn, outside) }
  }

  /** The context the last model call used, its window, and the session's cost, as the ACP route reports them. */
  private async sendUsage(turn: Turn): Promise<void> {
    const attached = this.sessions.get(turn.sessionId)
    if (!attached || !turn.usage) return
    // A turn with no step of its own, such as a compaction, still has its cost to report.
    const used = turn.usage.last ? totalTokens(turn.usage.last) : attached.context
    const signal = AbortSignal.timeout(USAGE_TIMEOUT_MS)
    const catalog = await this.catalog(attached.cwd, signal).catch(() => undefined)
    const current = attached.selection.model ?? catalog?.defaultModel
    const size =
      current && catalog
        ? catalog.models.find(item => item.providerID === current.providerID && item.id === current.id)?.context
        : undefined
    const cost = await this.treeCost(turn.sessionId, signal).catch(() => undefined)
    if (used === undefined && cost === undefined) return
    this.send(turn.sessionId, {
      sessionUpdate: 'usage_update',
      ...(used !== undefined ? { used } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(cost !== undefined ? { cost: { amount: cost, currency: 'USD' } } : {}),
    })
  }

  /** What the session and its subagents cost: OpenCode keeps each one's own, and none includes another's. */
  private async treeCost(sessionId: string, signal: AbortSignal): Promise<number | undefined> {
    const costOf = (session: Json) => {
      const { cost } = session
      return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined
    }
    let total = costOf(rec(rec(await this.get(`/api/session/${encodeURIComponent(sessionId)}`, signal)).data))
    if (total === undefined) return undefined
    const seen = new Set([sessionId])
    let parents = [sessionId]
    while (parents.length) {
      const pages = await Promise.all(
        parents.map(async parent => {
          const listed = this.get(`/api/session?parentID=${encodeURIComponent(parent)}&limit=${MAX_SESSION_TREE}`, signal)
          // An OpenCode that cannot list them has the session's own figure.
          const { data } = rec(
            await listed.catch((error: unknown) => {
              if (error instanceof ServerAnswer && error.status < 500) return undefined
              throw error
            }),
          )
          return (Array.isArray(data) ? data.filter(isRecord) : []).filter(child => child.parentID === parent)
        }),
      )
      parents = []
      for (const child of pages.flat()) {
        if (typeof child.id !== 'string' || seen.has(child.id)) continue
        seen.add(child.id)
        parents.push(child.id)
        total += costOf(child) ?? 0
      }
      // More than Latch adds up: no figure rather than one that leaves some out.
      if (seen.size >= MAX_SESSION_TREE) return undefined
    }
    return total
  }

  // --- Events ---

  private send(sessionId: string, update: Update): void {
    const params = { sessionId, update }
    if (this.turns.get(sessionId)?.own?.refused && saysOfTurn(sessionId, 'session/update', params)) return
    try {
      this.handlers.notification('session/update', params)
    } catch {
      this.process.noise++
    }
  }

  private rootOf(sessionID: string | undefined): { root: string; child?: Child } | undefined {
    if (!sessionID) return undefined
    // A session being closed or removed still has its turn to end.
    if (this.sessions.has(sessionID) || this.turns.has(sessionID)) return { root: sessionID }
    const child = this.children.get(sessionID)
    return child ? { root: child.root, child } : undefined
  }

  private onEvent(event: Json): void {
    this.dispatchEvent(event, false)
  }

  private dispatchEvent(event: Json, replayed: boolean): void {
    const type = String(event.type)
    const data = rec(event.data)
    switch (type) {
      case 'server.connected':
        this.onConnected?.()
        return
      case 'provider.updated':
      case 'model.updated':
      case 'agent.updated':
      case 'command.updated':
      case 'skill.updated':
        if (this.initialized) this.reloadCatalog(str(rec(event.location).directory))
        return
      case 'session.model.selected':
      case 'session.agent.selected': {
        const attached = this.sessions.get(str(data.sessionID) ?? '')
        if (!attached) return
        const model = modelRef(data.model)
        if (type === 'session.model.selected' && model) attached.selection = { ...attached.selection, model }
        else if (type === 'session.agent.selected' && typeof data.agent === 'string')
          attached.selection = { ...attached.selection, modeID: data.agent }
        void this.catalog(attached.cwd).then(
          catalog => this.showChanges(attached, catalog),
          () => {},
        )
        return
      }
      case 'session.created': {
        const parentID = str(data.parentID)
        const id = str(data.sessionID)
        if (!id || !parentID) return
        const parent = this.rootOf(parentID)
        if (!parent) {
          if (!replayed) this.queueUnknownChild(parentID, event)
          return
        }
        this.children.set(id, {
          id,
          parentID,
          depth: parent.child ? parent.child.depth + 1 : 1,
          ...(typeof data.title === 'string' ? { title: data.title } : {}),
          root: parent.root,
        })
        const pending = this.pendingChildEvents.get(id)
        if (pending) {
          this.pendingChildEvents.delete(id)
          for (const queued of pending) this.dispatchEvent(queued, true)
        }
        return
      }
      case 'session.renamed':
        if (this.sessions.has(str(data.sessionID) ?? '') && str(data.title)?.trim())
          this.send(String(data.sessionID), { sessionUpdate: 'session_info_update', title: data.title })
        return
      case 'rpc.opencode.goal.changed':
        void this.onGoal(str(data.sessionID) ?? '', data.goal)
        return
      case 'experimental.job.updated':
        this.onJob(rec(data.info))
        return
      case 'permission.asked': {
        const sessionID = str(data.sessionID)
        if (sessionID && !this.rootOf(sessionID)) {
          if (!replayed) this.queueUnknownChild(sessionID, event)
          return
        }
        this.onPermission(data)
        return
      }
      case 'form.created': {
        const form = rec(data.form)
        const sessionID = str(form.sessionID)
        if (sessionID && !this.rootOf(sessionID)) {
          if (!replayed) this.queueUnknownChild(sessionID, event)
          return
        }
        this.onForm(form)
        return
      }
      case 'permission.replied':
      case 'form.replied':
      case 'form.cancelled': {
        const id = str(type === 'permission.replied' ? data.requestID : data.id) ?? ''
        const ask = this.asks.get(id)
        if (!ask || ask.settled) {
          const sessionID = str(data.sessionID) ?? str(rec(data.form).sessionID)
          if (!replayed && sessionID && this.pendingChildEvents.has(sessionID)) this.queueUnknownChild(sessionID, event)
          return
        }
        // Answered elsewhere, or no longer asked: the card the person sees is withdrawn.
        ask.settled = true
        this.asks.delete(id)
        this.withdrawAsk(`opencode-${id}`)
        return
      }
      default:
        break
    }
    const sessionID = str(data.sessionID)
    if (!replayed) {
      if (sessionID && type === 'session.execution.started') {
        this.running.add(sessionID)
        const attached = this.sessions.get(sessionID)
        if (attached && typeof event.created === 'number') attached.began = event.created
      }
      if (sessionID && type.startsWith('session.execution.') && type !== 'session.execution.started') this.running.delete(sessionID)
    }
    const owner = this.rootOf(sessionID)
    if (!owner) {
      if (!replayed && sessionID) this.queueUnknownChild(sessionID, event)
      return
    }
    let turn = this.turns.get(owner.root)
    if (owner.child) {
      this.childEvent(owner.child, turn, type, event, data)
      return
    }
    const attached = this.sessions.get(owner.root)
    if (type === 'session.usage.updated') {
      const total = readSessionTokens(data.tokens)
      if (!attached || !total) return
      const known = attached.spend
      // The first report, and a total that went back, only say where to count from.
      if (known && totalTokens(uncounted({ reported: known.reported, counted: total })) === 0) known.reported = total
      else attached.spend = rebase(undefined, total)
      return
    }
    if (attached && type === 'session.compaction.ended') delete attached.context
    if (attached?.spend && (type === 'session.step.ended' || type === 'session.step.failed')) {
      const tokens = readTokens(data.tokens)
      if (tokens) attached.spend.counted = addTokens(attached.spend.counted, tokens)
    }
    if (attached) {
      this.noteInbox(attached, turn, type, data)
      if ((!turn || turn.ending) && this.beganItself(attached, type)) turn = this.beginOwn(attached)
    }
    if (!turn) return
    if (type === 'session.inbox.delivered' && typeof data.inboxID === 'string') {
      const item = turn.steerItems?.get(data.inboxID)
      if (item) {
        item.delivered = true
        item.onDelivered?.()
        return
      }
    }
    if (turn.ending) return
    if (type === 'session.inbox.enqueued') {
      const item = rec(data.item)
      const id = str(data.inboxID)
      if (!turn.own && turn.startId === undefined && this.startsTurn(turn, { id, type: str(item.type), source: sourceOf(item) }))
        turn.startId = id
      return
    }
    if (type === 'session.execution.started') delete turn.rest
    if (type === 'session.inbox.delivered' && turn.startId !== undefined && data.inboxID === turn.startId) {
      turn.started = true
      // A stop asked before the run began reaches it now.
      if (turn.cancelled) void this.interrupt(turn)
      return
    }
    if (!turn.started) {
      if (type === 'session.execution.started' && turn.cancelled) {
        void this.interrupt(turn)
      } else if (type === 'session.execution.failed') {
        turn.executionError = rec(data.error)
        void this.settle(turn, 'failed')
      } else if (type === 'session.execution.interrupted' || (type === 'session.execution.succeeded' && turn.cancelled)) {
        void this.settle(turn, 'interrupted')
      }
      return
    }
    switch (type) {
      case 'session.step.started':
        turn.stepError = undefined
        turn.stepStartedAt = Date.now()
        turn.stepToolCalls = 0
        this.sessionEvent(turn, type, event, data, undefined)
        return
      case 'session.step.ended':
        this.stepUsage(turn, data)
        turn.finish = str(data.finish)
        return
      case 'session.step.failed':
        this.stepUsage(turn, data)
        turn.stepError = rec(data.error)
        return
      case 'session.execution.succeeded':
        void this.rest(turn)
        return
      case 'session.execution.interrupted':
        void this.settle(turn, 'interrupted')
        return
      case 'session.execution.failed':
        turn.executionError = rec(data.error)
        void this.settle(turn, 'failed')
        return
      default:
        this.sessionEvent(turn, type, event, data, undefined)
    }
  }

  /** What a step of the model used. One that broke off says zero for everything, which is no reading of the context. */
  private stepUsage(turn: Turn, data: Json): void {
    const tokens = readTokens(data.tokens)
    const toolCalls = turn.stepToolCalls ?? 0
    turn.stepToolCalls = 0
    if (!tokens || totalTokens(tokens) === 0) return
    turn.usage = { turn: addTokens(turn.usage?.turn, tokens), last: tokens }
    const attached = this.sessions.get(turn.sessionId)
    if (attached) attached.context = totalTokens(tokens)
    const durationMs = turn.stepStartedAt !== undefined ? Math.max(0, Date.now() - turn.stepStartedAt) : undefined
    turn.stepStartedAt = undefined
    this.send(turn.sessionId, {
      sessionUpdate: CONTEXT_STEP_UPDATE,
      stepKey: `step-${(turn.stepCount = (turn.stepCount ?? 0) + 1)}`,
      used: totalTokens(tokens),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(toolCalls > 0 ? { toolCalls } : {}),
      usage: promptUsage(tokens),
    })
  }

  /** Keeps what wakes the session that Latch did not send, to tell what a run of OpenCode's own is for. */
  private noteInbox(attached: Attached, turn: Turn | undefined, type: string, data: Json): void {
    const { notices } = attached
    const id = str(data.inboxID)
    if (type === 'session.inbox.enqueued' && id) {
      const item = rec(data.item)
      const source = sourceOf(item)
      const mine = id === turn?.startId || id === turn?.contextId || turn?.steerItems?.has(id)
      if (!mine && notices.size < MAX_PENDING_CHILD_EVENTS) notices.set(id, source === undefined ? {} : { source })
    } else if (type === 'session.inbox.delivered' && id) {
      const notice = notices.get(id)
      if (notice) notice.delivered = true
    } else if (type === 'session.inbox.cancelled' && id) notices.delete(id)
    else if (type.startsWith('session.execution.') && type !== 'session.execution.started')
      for (const [key, notice] of notices) if (notice.delivered) notices.delete(key)
  }

  /**
   * Whether a root session with no turn began a run. A run with nothing in the inbox counts only once it does something:
   * `releaseClaim` starts one that finds nothing to do.
   */
  private beganItself(attached: Attached, type: string): boolean {
    if (type === 'session.execution.started') return attached.notices.size > 0
    return (type === 'session.step.started' || type === 'session.compaction.started') && this.running.has(attached.id)
  }

  private childEvent(child: Child, turn: Turn | undefined, type: string, event: Json, data: Json): void {
    let state = this.childEvents.get(child.id)
    if (type === 'session.execution.succeeded' || type === 'session.execution.failed' || type === 'session.execution.interrupted') {
      clearProgress(state)
      this.childEvents.delete(child.id)
      this.emitChildEnded(child.root, child, type, data)
      return
    }
    const active = turn?.started && !turn.ending ? turn : undefined
    if (!state) {
      const attached = this.sessions.get(child.root)
      if (!attached || (!active && !this.running.has(child.id) && type !== 'session.execution.started')) return
      // Keep only event state, never the parent's pending requests or closures, while the child continues.
      state = {
        sessionId: child.root,
        cwd: attached.cwd,
        scope: active?.scope,
        tools: new Map(),
        compactions: new Map(),
        retries: new Map(),
        streamed: new Map(),
      }
      this.childEvents.set(child.id, state)
    }
    if (type === 'session.step.ended' || type === 'session.step.failed') {
      if (active && state.scope === active.scope) {
        const tokens = readTokens(data.tokens)
        if (tokens) active.usage = { turn: addTokens(active.usage?.turn, tokens), last: active.usage?.last }
      }
      return
    }
    if (!type.startsWith('session.execution.')) this.sessionEvent(state, type, event, data, child)
  }

  private sessionEvent(turn: SessionEvents, type: string, event: Json, data: Json, child: Child | undefined): void {
    const sessionID = child?.id ?? turn.sessionId
    const send = (update: Update) => this.send(turn.sessionId, projectChild(update, child))
    const key = `${sessionID}:${str(data.id) ?? ''}`
    const tool = (name?: string): Tool =>
      turn.tools.get(key) ?? { sessionID, id: str(data.id) ?? '', name: name ?? 'tool', input: {}, metadata: {} }
    switch (type) {
      case 'session.step.started':
        if (!turn.retries.has(sessionID)) return
        turn.retries.delete(sessionID)
        send({ sessionUpdate: 'session_info_update', _meta: { [RETRY_META]: null } })
        return
      case 'session.retry.scheduled': {
        const retry = {
          attempt: data.attempt,
          nextRetryAt: typeof data.at === 'number' ? new Date(data.at).toISOString() : undefined,
          error: data.error,
        }
        turn.retries.set(sessionID, retry)
        send({ sessionUpdate: 'session_info_update', _meta: { [RETRY_META]: retry } })
        return
      }
      case 'session.compaction.started':
      case 'session.compaction.ended':
      case 'session.compaction.failed': {
        const reason = str(data.reason) ?? 'auto'
        const standard = this.standardCompaction && !child
        const opened = (): Compaction => ({
          messageId: str(data.inputID) ?? `msg_${String(event.id ?? '').replace(/^evt_/u, '')}`,
          reason,
          startedAt: Date.now(),
        })
        const show = (update: Update, status: string, extra: Json = {}) =>
          send(
            standard
              ? update
              : {
                  sessionUpdate: 'session_info_update',
                  _meta: { [COMPACTION_META]: { status, messageId: update.compactionId, reason, ...extra } },
                },
          )
        if (type === 'session.compaction.started') {
          const started = opened()
          turn.compactions.set(sessionID, started)
          show(compactionStarted(started), 'started')
          return
        }
        const current = turn.compactions.get(sessionID)
        turn.compactions.delete(sessionID)
        if (type === 'session.compaction.ended') {
          if (current) show(compactionEnded(current, str(data.text) ?? ''), 'completed')
          return
        }
        const started = current ?? opened()
        if (!current && standard) show(compactionStarted(started), 'started')
        show(compactionFailed(started, data.error), 'failed', { error: data.error })
        return
      }
      case 'session.compaction.delta': {
        const started = turn.compactions.get(sessionID)
        if (!started || !this.standardCompaction || child) return
        send({
          sessionUpdate: 'compaction_summary_chunk',
          compactionId: started.messageId,
          content: { type: 'text', text: str(data.text) ?? '' },
        })
        return
      }
      case 'session.text.delta':
      case 'session.text.ended':
      case 'session.reasoning.delta':
      case 'session.reasoning.ended': {
        const spoken = type.startsWith('session.text.')
        const id = str(data.assistantMessageID) ?? ''
        const ordinal = typeof data.ordinal === 'number' ? data.ordinal : 0
        const part = `${sessionID}:${id}:${spoken ? 'text' : 'reasoning'}:${ordinal}`
        const streamed = turn.streamed.get(part) ?? ''
        let text = str(data.delta) ?? ''
        if (type.endsWith('.delta')) turn.streamed.set(part, streamed + text)
        else {
          // The end holds the whole text, and a model may say it only there. What was shown cannot be taken back.
          turn.streamed.delete(part)
          const whole = str(data.text) ?? ''
          if (whole.length <= streamed.length || !whole.startsWith(streamed)) return
          text = whole.slice(streamed.length)
        }
        send({
          sessionUpdate: spoken ? 'agent_message_chunk' : 'agent_thought_chunk',
          messageId: spoken ? data.assistantMessageID : reasoningMessageId(id, ordinal),
          content: { type: 'text', text },
        })
        return
      }
      case 'session.tool.input.started': {
        if (!child && !turn.tools.has(key)) turn.stepToolCalls = (turn.stepToolCalls ?? 0) + 1
        clearTimeout(turn.tools.get(key)?.progressTimer)
        const started = { sessionID, id: str(data.id) ?? '', name: str(data.name) ?? 'tool', input: {}, metadata: {} }
        turn.tools.set(key, started)
        send({ sessionUpdate: 'tool_call', ...pendingToolCall(started.id, started.name, {}, turn.cwd) })
        return
      }
      case 'session.tool.called': {
        if (!child && !turn.tools.has(key)) turn.stepToolCalls = (turn.stepToolCalls ?? 0) + 1
        const called = tool(str(data.name))
        called.input = rec(data.input)
        called.running = true
        turn.tools.set(key, called)
        send({ sessionUpdate: 'tool_call_update', ...runningToolUpdate(called.id, called.name, called.input, turn.cwd) })
        return
      }
      case 'session.tool.progress': {
        const current = turn.tools.get(key)
        if (!current) return
        current.metadata = data.metadata
        if (!current.running) {
          current.running = true
          send({ sessionUpdate: 'tool_call_update', ...runningToolUpdate(current.id, current.name, current.input, turn.cwd) })
        }
        const kind = canonicalName(current.name)
        if (kind === 'subagent') {
          const id = str(rec(data.metadata).sessionID)
          const owned = id ? this.children.get(id) : undefined
          if (owned?.parentID === sessionID && owned.root === turn.sessionId && current.childId !== id) {
            current.childId = id
            send({
              sessionUpdate: 'tool_call_update',
              toolCallId: current.id,
              status: 'in_progress',
              rawOutput: { metadata: { sessionID: id } },
            })
          }
        }
        if (kind !== 'shell' || current.progressTimer || typeof rec(data.metadata).output !== 'string') return
        const publish = () => {
          delete current.progressTimer
          if (turn.tools.get(key) !== current) return
          // These are snapshots, not deltas. Keep incomplete lines private until they can be redacted in full.
          const raw = str(rec(current.metadata).output) ?? ''
          const lines = raw.slice(0, raw.lastIndexOf('\n') + 1)
          if (!lines) return
          const text = clipOutput(this.redact(redactKnownSecrets(lines)), true)
          if (text === current.output) return
          current.output = text
          send({
            sessionUpdate: 'tool_call_update',
            toolCallId: current.id,
            status: 'in_progress',
            content: [{ type: 'content', content: { type: 'text', text } }],
          })
        }
        if (current.output === undefined) publish()
        else current.progressTimer = setTimeout(publish, 80).unref()
        return
      }
      case 'session.tool.success': {
        const ended = tool()
        clearTimeout(ended.progressTimer)
        turn.tools.delete(key)
        send({
          sessionUpdate: 'tool_call_update',
          ...completedToolUpdate(ended.id, ended.name, ended.input, settledContent(ended, data.content), data.metadata, turn.cwd),
        })
        const plan = child ? undefined : todoPlan(ended.name, data.metadata)
        if (plan) send(plan)
        return
      }
      case 'session.tool.failed': {
        const ended = tool()
        clearTimeout(ended.progressTimer)
        turn.tools.delete(key)
        send({
          sessionUpdate: 'tool_call_update',
          ...errorToolUpdate(
            ended.id,
            ended.name,
            ended.input,
            settledContent(ended, data.content),
            data.metadata ?? ended.metadata,
            clip(this.redact(str(rec(data.error).message) ?? 'Tool failed'), 4000),
            turn.cwd,
          ),
        })
        return
      }
      default:
        return
    }
  }

  private emitChildEnded(
    root: string,
    child: Child,
    type: 'session.execution.succeeded' | 'session.execution.failed' | 'session.execution.interrupted',
    data: Json,
  ): void {
    const error = type === 'session.execution.failed' ? rec(data.error) : undefined
    const errorType = str(error?.type)
    const errorMessage = error && str(error.message) ? clip(this.redact(redactKnownSecrets(str(error.message)!)), 2000) : undefined
    const state =
      type === 'session.execution.interrupted' || errorType === 'aborted'
        ? { state: 'idle', stopReason: 'cancelled' }
        : type === 'session.execution.failed'
          ? { state: 'idle', stopReason: 'end_turn', error: errorMessage ? { message: errorMessage } : 'failed' }
          : { state: 'idle', stopReason: 'end_turn' }
    const update: Update = {
      sessionUpdate: 'subagent_update',
      sessionId: child.id,
      ...(child.title ? { title: child.title } : {}),
      state,
      ...(type === 'session.execution.failed' && errorType !== 'aborted' && errorMessage ? { error: errorMessage } : {}),
    }
    const parentChild = child.parentID === root ? undefined : this.children.get(child.parentID)
    this.send(root, projectChild(update, parentChild))
  }

  private queueUnknownChild(sessionID: string, event: Json): void {
    if (!this.sessions.size || !sessionID.startsWith('ses') || this.foreignSessions.has(sessionID) || this.draining || this.closed) return
    let queue = this.pendingChildEvents.get(sessionID)
    if (!queue) {
      if (this.pendingChildEvents.size >= MAX_CHILD_LOOKUPS) return
      queue = []
      this.pendingChildEvents.set(sessionID, queue)
      void this.resolveChild(sessionID)
    }
    const type = String(event.type)
    const critical =
      type === 'permission.asked'
      || type === 'form.created'
      || type === 'permission.replied'
      || type === 'form.replied'
      || type === 'form.cancelled'
      || type.startsWith('session.execution.')
    if (queue.length < MAX_PENDING_CHILD_EVENTS || critical) queue.push(event)
  }

  private async resolveChild(sessionID: string): Promise<void> {
    try {
      const child = await this.lookupChild(sessionID)
      const queued = this.pendingChildEvents.get(sessionID)
      this.pendingChildEvents.delete(sessionID)
      if (!child || !queued?.length || this.draining || this.closed) return
      for (const event of queued) this.dispatchEvent(event, true)
    } catch {
      this.pendingChildEvents.delete(sessionID)
    }
  }

  private async lookupChild(sessionID: string): Promise<Child | undefined> {
    const existing = this.children.get(sessionID)
    if (existing) return existing
    const chain: Array<{ id: string; parentID: string; title?: string }> = []
    const visited = new Set<string>()
    let current = sessionID
    for (let hop = 0; hop < MAX_CHILD_DEPTH; hop++) {
      if (visited.has(current)) return undefined
      visited.add(current)
      let data: Json
      try {
        data = rec(
          rec(await this.call('GET', `/api/session/${encodeURIComponent(current)}`, undefined, AbortSignal.timeout(CHILD_LOOKUP_MS))).data,
        )
      } catch (error) {
        if (error instanceof ServerAnswer && error.status === 404) this.noteForeignSession(sessionID)
        return undefined
      }
      const parentID = str(data.parentID)
      if (!parentID) {
        this.noteForeignSession(sessionID)
        return undefined
      }
      const title = typeof data.title === 'string' ? data.title : undefined
      chain.push({ id: current, parentID, ...(title ? { title } : {}) })
      const parent = this.rootOf(parentID)
      if (parent) {
        let depth = parent.child ? parent.child.depth : 0
        for (let index = chain.length - 1; index >= 0; index--) {
          const link = chain[index]!
          depth++
          this.children.set(link.id, {
            id: link.id,
            parentID: link.parentID,
            depth,
            ...(link.title ? { title: link.title } : {}),
            root: parent.root,
          })
        }
        return this.children.get(sessionID)
      }
      if (this.foreignSessions.has(parentID)) {
        this.noteForeignSession(sessionID)
        return undefined
      }
      current = parentID
    }
    this.noteForeignSession(sessionID)
    return undefined
  }

  private noteForeignSession(sessionID: string): void {
    if (this.foreignSessions.size >= MAX_FOREIGN_SESSIONS) {
      const oldest = this.foreignSessions.values().next().value
      if (oldest !== undefined) this.foreignSessions.delete(oldest)
    }
    this.foreignSessions.add(sessionID)
  }

  /** An approval OpenCode asks for, put to the person on the session it belongs to; the answer goes back as given. */
  private onPermission(data: Json): void {
    const id = str(data.id)
    const sessionID = str(data.sessionID)
    const owner = this.rootOf(sessionID)
    if (!id || !sessionID || !owner || this.asks.has(id)) return
    const ask: Ask = { root: owner.root, sessionID, kind: 'permission', settled: false }
    const turn = this.turns.get(owner.root)
    if (turn?.cancelled) {
      ask.settled = true
      void this.settleAsk(id, ask, undefined)
      return
    }
    this.asks.set(id, ask)
    const attached = this.sessions.get(owner.root)
    const cwd = turn?.cwd ?? attached?.cwd ?? ''
    const source = rec(data.source)
    const events = owner.child ? this.childEvents.get(sessionID) : turn
    const tool = typeof source.id === 'string' ? events?.tools.get(`${sessionID}:${source.id}`) : undefined
    const action = str(data.action) ?? 'permission'
    const toolName = tool?.name ?? action
    const toolInput = tool?.input ?? rec(data.metadata)
    const previews = canonicalName(toolName) === 'patch' ? [] : fileDiffs(data.metadata, cwd)
    const title = permissionTitle(toolName, toolInput, previews.length)
    const call = pendingToolCall(
      childToolCallId(owner.child, tool?.id ?? id),
      toolName,
      toolInput,
      cwd,
      title ? childTitle(owner.child, title) : owner.child?.title,
    )
    const { name: _name, rawInput, ...rest } = call
    const toolCall: Json = {
      ...rest,
      ...(tool ? { name: tool.name, rawInput } : {}),
      locations: permissionLocations(toolName, toolInput, action, data.resources, cwd),
      ...(previews.length ? { content: previews } : {}),
      ...(owner.child ? { _meta: childMeta(owner.child) } : {}),
    }
    let answer: Promise<unknown>
    try {
      answer = this.handlers.request(
        'session/request_permission',
        { sessionId: owner.root, toolCall, options: PERMISSION_OPTIONS },
        `opencode-${id}`,
      )
    } catch (error) {
      answer = Promise.reject(error)
    }
    answer.then(
      result => {
        const outcome = rec(rec(result).outcome)
        const chosen = outcome.outcome === 'selected' ? outcome.optionId : undefined
        if (ask.settled) return
        ask.settled = true
        this.asks.delete(id)
        void this.settleAsk(id, ask, chosen === 'once' || chosen === 'always' ? chosen : 'reject')
      },
      () => {
        if (ask.settled) return
        ask.settled = true
        this.asks.delete(id)
        void this.settleAsk(id, ask, 'reject')
      },
    )
  }

  /** A question OpenCode asks; a form with no card it can be shown on is cancelled, as on the ACP route. */
  private onForm(form: Json): void {
    const id = str(form.id)
    const sessionID = str(form.sessionID)
    const owner = this.rootOf(sessionID)
    if (!id || !sessionID || !owner || this.asks.has(id)) return
    const schema = this.formElicitation ? formSchema(form) : undefined
    const turn = this.turns.get(owner.root)
    if (!schema || turn?.cancelled) {
      const skipped = rec(form.metadata).kind === 'question' && !turn?.cancelled
      if (skipped)
        this.send(owner.root, {
          sessionUpdate: 'notice',
          severity: 'warning',
          title: '已跳过一组可能含敏感信息或格式不支持的 OpenCode 提问。可在下一条消息中补充非敏感信息。',
        })
      void this.cancelForm(sessionID, id, skipped ? UNSHOWN_QUESTION : undefined)
      return
    }
    const ask: Ask = { root: owner.root, sessionID, kind: 'form', settled: false }
    this.asks.set(id, ask)
    const toolId = str(rec(rec(form.metadata).tool).id)
    let answer: Promise<unknown>
    try {
      answer = this.handlers.request(
        'elicitation/create',
        {
          mode: 'form',
          sessionId: owner.root,
          ...(toolId && !owner.child ? { toolCallId: toolId } : {}),
          message: childTitle(owner.child, str(form.title) ?? ''),
          requestedSchema: schema,
        },
        `opencode-${id}`,
      )
    } catch (error) {
      answer = Promise.reject(error)
    }
    answer.then(
      result => {
        if (ask.settled) return
        ask.settled = true
        this.asks.delete(id)
        const reply = formAnswer(form, result)
        if (!reply) return void this.cancelForm(sessionID, id)
        void this.post(`/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(id)}/reply`, { answer: reply }).catch(() =>
          this.cancelForm(sessionID, id),
        )
      },
      () => {
        if (ask.settled) return
        ask.settled = true
        this.asks.delete(id)
        void this.cancelForm(sessionID, id)
      },
    )
  }

  private async settleAsk(id: string, ask: Ask, decision: 'once' | 'always' | 'reject' | undefined): Promise<void> {
    if (ask.kind === 'form') return this.cancelForm(ask.sessionID, id)
    await this.post(`/api/session/${encodeURIComponent(ask.sessionID)}/permission/${encodeURIComponent(id)}/reply`, {
      decision: decision ?? 'reject',
    }).catch((error: unknown) => {
      // The call was over and OpenCode had dropped the question without a word: nobody allowed anything.
      if (decision && decision !== 'reject' && error instanceof ServerAnswer && error.status === 404)
        this.withdrawAsk(`opencode-${id}`, true)
    })
  }

  private async cancelForm(sessionID: string, formID: string, message?: string): Promise<void> {
    const path = `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}${message ? `?message=${encodeURIComponent(message)}` : ''}`
    await this.call('DELETE', path).catch(async (error: unknown) => {
      // A form that cannot be cancelled would hold the run: it is stopped instead, as the ACP route does.
      if (error instanceof ServerAnswer && error.status === 404) return
      await this.post(`/api/session/${encodeURIComponent(sessionID)}/interrupt`).catch(() => {})
    })
  }

  private adjustedExit(raw: ExitInfo): ExitInfo {
    if (this.exitInfo) return this.exitInfo
    const info: ExitInfo = { ...raw }
    if (this.stopReason && (this.streamLoss !== 'overflow' || this.stopCause)) {
      info.reason = this.stopReason
      if (this.stopCause) info.cause = this.stopCause
    } else if (this.streamLoss === 'overflow') {
      info.reason = 'overflow'
    } else if (this.streamLoss === 'lost') {
      delete info.reason
      delete info.cause
    }
    this.exitInfo = info
    return info
  }

  private onClosed(raw: ExitInfo): void {
    const info = this.adjustedExit(raw)
    this.interruptAbort?.abort()
    this.events?.destroy()
    this.agent.destroy()
    this.running.clear()
    this.pendingChildEvents.clear()
    this.foreignSessions.clear()
    for (const ask of this.asks.values()) ask.settled = true
    this.asks.clear()
    const closed = new ConnectionClosed(info)
    for (const state of this.childEvents.values()) clearProgress(state)
    this.childEvents.clear()
    for (const turn of this.turns.values()) {
      clearProgress(turn)
      clearTimeout(turn.rest?.timer)
      for (const steer of turn.injectedSteers ?? []) reportDelivery(steer, 'unknown')
      turn.reject(closed)
    }
    this.turns.clear()
    this.jobs.clear()
    try {
      this.handlers.exit(info)
    } finally {
      this.resolveExited(info)
    }
  }
}
