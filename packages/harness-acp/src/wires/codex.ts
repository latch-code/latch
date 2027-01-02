/**
 * Codex's own app-server (`codex app-server`): JSON-RPC over stdio, the protocol Codex's own clients use, so Codex runs
 * without an adapter. The runtime keeps speaking ACP; this wire answers its methods with Codex's thread and turn
 * requests and turns Codex's item notifications into ACP session updates, so every check of the runtime applies to it
 * unchanged. Types follow `codex app-server generate-ts` of Codex 0.167.
 */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  CONVERSATION_REFERENCE_ERRORS,
  CONVERSATION_REFERENCE_TOOL_NAME,
  escapeSecurityText,
  RENDER_UI_TOOL_NAME,
  readSessionSkills,
  boundSessionSkills,
  simulatorInputName,
  type HarnessMcpServer,
  type HarnessMcpState,
  type QuotaResetOutcome,
  type SessionSkill,
} from '@latch-code/protocol'
import { isAbsolute } from 'node:path'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import {
  CODEX_COLLABORATION_ID,
  CODEX_EFFORT_ID,
  CODEX_MODEL_ID,
  CODEX_TIER_ID,
  codexModel,
  codexCollaboration,
  codexOptions,
  fastTierOf,
  speedOption,
  GATEWAY_DEFAULT_EFFORT,
  gatewayEffortOption,
  tierValue,
  type CodexModels,
} from '../codex-models.ts'
import { sessionBusy } from '../history.ts'
import { appendOutput, clip, clipOutput, truncateUnits } from '../mapping.ts'
import { privateQuestion, suggestedQuestions } from '../questions.ts'
import { generatedImage, generatedImageNote, savedImagePath } from './codex-images.ts'
import { codexHooks, hooksReport, type CodexHooks } from './codex-hooks.ts'
import { CODEX_GATEWAY_PROVIDER, CODEX_MODES, type CodexMode } from '../profiles/codex.ts'
import { codexGatewayEnvironment } from '../profiles/codex-environment.ts'
import { codexGatewayClash, codexModeRefusal, codexPolicy, codexProviderRefusal, type CodexPolicy } from '../profiles/codex-policy.ts'
import {
  LatchError,
  CARRY_METHOD,
  CONTEXT_STEP_UPDATE,
  FORK_METHOD,
  IMAGE_GENERATION_META,
  MCP_STATUS_METHOD,
  QUOTA_READ_METHOD,
  QUOTA_RESET_METHOD,
  GOAL_META,
  BACKGROUND_UPDATE,
  GOAL_UPDATE,
  MCP_STATUS_UPDATE,
  MESSAGE_REPLACED_UPDATE,
  RPC,
  RpcError,
  SET_TITLE_METHOD,
  STEER_METHOD,
  SESSION_SKILLS_UPDATE,
  TOKENS_UPDATE,
  UNAVAILABLE_META,
  type RpcId,
  type TurnTokens,
} from '../protocol.ts'
import { QUOTA_UPDATE, codexQuota, codexQuotaUpdate } from '../quota.ts'
import {
  AgentProcess,
  ConnectionClosed,
  ConnectionStopping,
  descendants,
  groupsSince,
  groupAlive,
  isRecord,
  killProcess,
  RequestTimeout,
  type ExitInfo,
  type SpawnSpec,
} from './process.ts'
import { ForkRefused, saysOfTurn, type AgentWire, type PromptContext, type WireHandlers, type WireModelRoute } from './types.ts'
import {
  codexCommand,
  CODEX_COMMANDS,
  INIT_PROMPT,
  RUNNING_COMMANDS,
  terminalCommands,
  terminalsLine,
  TURN_COMMANDS,
  type CodexCommand,
} from './codex-commands.ts'
import { commandKey, LeftCommands, type RunningCommand } from './codex-background.ts'
import { CodexGoal, OBJECTIVE_LIMIT, unsupported } from './codex-goal.ts'
import { codexNotice, CodexNotices, hookPrompt, LEFT_OUT, typedText, type CodexNotice } from './codex-notices.ts'
import { commandOutput, type CommandOutput } from './codex-output.ts'
import {
  CodexTeam,
  codexTeamFeatures,
  codexTeamHistory,
  codexTeamHistoryItems,
  codexTeamItem,
  codexTeamThread,
  codexTeamThreadPage,
  codexTeamTurn,
  teamHistoryResult,
  type CodexTeamItem,
} from './codex-team.ts'

/** Appended to the definition's arguments: the protocol this wire speaks. */
export const CODEX_APP_SERVER_ARGS: readonly string[] = ['app-server']
/** Arguments that would make `codex` something other than its app-server, which this wire decides. */
const RESERVED = new Set([
  'app-server',
  'exec',
  'e',
  'login',
  'logout',
  'resume',
  'fork',
  'review',
  'apply',
  'a',
  '--help',
  '-h',
  '--version',
  '-V',
])
export const CODEX_MODE_ID = 'mode'
const MAX_MODEL_PAGES = 5
const MAX_THREADS = 50
/** Only the parentage reads in flight compete with the active session's requests. */
const CHILD_READ_CONCURRENCY = 8
/** Progress buffered before the thread proves its parent. Terminal reports get separate room. */
const UNVERIFIED_PROGRESS = 12
/** Items that are what a model call wrote, rather than a tool it called. */
const TEXT_ITEMS = new Set(['agentMessage', 'plan', 'reasoning', 'userMessage', 'hookPrompt', 'contextCompaction'])
const MODES = CODEX_MODES
type Mode = CodexMode
const isMode = (value: string): value is Mode => Object.hasOwn(MODES, value)
/** Where a subagent's work is marked when it reaches the session that started it (`profiles/codex.ts` reads it). */
export const CODEX_CHILD_META = 'latch/codexChild'
/** Codex's own words for a thread it has no record of; any other refusal keeps its reason. */
const NOT_FOUND = /^(?:no rollout found for thread id|invalid session id)\b/u
/** `turn/steer` refusals that specifically mean the targeted turn ended or changed before the steer arrived. */
const STEER_TURN_ENDED =
  /\b(?:no (?:running|active|in[- ]progress) turn|expected (?:active )?turn|expectedTurnId|turn(?: id)? mismatch|turn (?:is )?not (?:active|running)|turn (?:has |already )?(?:ended|completed|finished|interrupted)|not an active turn|does not match(?: the)? active turn)\b/iu
/** Notifications that prove Codex recovered and moved forward after a `systemError` (not trailing completions/output of a dying item). */
const SYSTEM_ERROR_RECOVERY = new Set([
  'turn/started',
  'item/started',
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/reasoning/summaryPartAdded',
])
/** A thread `thread/delete` or `thread/read` no longer finds: already gone, as far as a deletion is concerned. */
const GONE = /^(?:no rollout found for thread id|invalid session id|thread not found|thread not loaded)\b|\bnot found\b/iu
/**
 * A thread ID Codex names its pictures' folder by unchanged (`generated_images/<id>/`, its `artifact.rs` keeps ASCII
 * letters, digits, `-` and `_`): anything else is not deleted by path.
 */
const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/u
/** A picture Codex's image tool saved: `<call id>.<png|gif>` (0.170), JPEG and WebP for a later one. */
const SAVED_IMAGE = /^[A-Za-z0-9_-]{1,200}\.(?:png|gif|jpe?g|webp)$/iu
const DELETE_MS = 10_000
/** How many of the model's inputs to a running command its row shows. */
const TYPED = 10
/** One-time answers only: Codex's `acceptForSession` and policy amendments would outlive the person's choice. */
const ASK_OPTIONS = [
  { optionId: 'accept', name: '允许', kind: 'allow_once' },
  { optionId: 'decline', name: '拒绝', kind: 'reject_once' },
]

const text = z.string()
/** The first Codex whose turns were checked to keep Latch's message ID (`clientUserMessageId`). */
const MARKED_TURNS = [0, 169, 0]
/** Whether `version` (`x.y.z`, a pre-release suffix ignored) is at least `floor`. */
function atLeast(version: string, floor: readonly number[]): boolean {
  const parts = version.split(/[.-]/u).slice(0, 3).map(Number)
  for (let index = 0; index < floor.length; index++) {
    const part = parts[index] ?? 0
    if (!Number.isFinite(part)) return false
    if (part !== floor[index]) return part > floor[index]!
  }
  return true
}
/** Codex's `item/tool/requestUserInput` (0.169, experimental): questions with labelled options, or free text. */
const userInputParams = z.object({
  isBlocking: z.boolean().optional(),
  questions: z
    .array(
      z.object({
        id: text.min(1).max(256),
        header: text.max(4000).nullish(),
        question: text.max(4000),
        isOther: z.boolean().nullish(),
        isSecret: z.boolean().nullish(),
        options: z
          .array(z.object({ label: text.max(4000), description: text.max(4000).nullish() }))
          .max(20)
          .nullish(),
      }),
    )
    .min(1)
    .max(10),
})
const NO_ANSWERS = { answers: {} }
const thread = z.object({
  id: text.min(1).max(512),
  cwd: text.max(4096).nullish().catch(undefined),
  name: text.nullish().catch(undefined),
  preview: text.nullish().catch(undefined),
  updatedAt: z.number().nullish().catch(undefined),
  turns: z.array(z.unknown()).nullish().catch(undefined),
})
const opened = z.object({
  thread,
  model: text.max(256).nullish().catch(undefined),
  reasoningEffort: text.max(64).nullish().catch(undefined),
  serviceTier: text.max(64).nullish().catch(undefined),
})
const account = z.object({ account: z.unknown().nullish(), requiresOpenaiAuth: z.boolean().nullish() })
const listing = z.object({ data: z.array(z.unknown()), nextCursor: text.max(4096).nullish() })
const modelPage = z.object({ data: z.array(z.unknown()), nextCursor: text.max(1024).nullish() })
const started = z.object({ turn: z.object({ id: text.min(1).max(512) }) })
const promptParams = z.object({
  sessionId: text,
  prompt: z.array(z.object({ type: text, text: text.optional(), data: text.optional(), mimeType: text.optional() })),
})
const titleParams = z.object({ sessionId: text, title: z.string().trim().min(1).max(1_000) })
const optionParams = z.object({ sessionId: text, configId: text, value: text.max(1024) })
/** What one MCP server argument may hold: Latch's own servers pass their whole source as one (`skillsServer`). */
export const CODEX_MCP_ARG_CHARS = 64 * 1024
const mcpServer = z.object({
  name: text.min(1).max(128),
  command: text.min(1).max(4096),
  // Latch's own servers pass their source to `node -e` as one argument (`latch-skills` about 36 KiB with the team's tools).
  args: z.array(text.max(CODEX_MCP_ARG_CHARS)).max(64).default([]),
  env: z
    .array(z.object({ name: text.min(1).max(256), value: text.max(16384) }))
    .max(64)
    .default([]),
})
const forkParams = z.object({
  sessionId: text,
  cwd: text,
  through: text.max(256).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  additionalDirectories: z.array(text.max(4096)).max(64).optional(),
})
/** The servers of Codex's effective configuration (`config/read`), for their names and kinds. */
const configuredServers = z.object({ config: z.object({ mcp_servers: z.record(z.string(), z.unknown()) }) })
const sessionParams = z.object({
  sessionId: text.optional(),
  collaboration: z.enum(['plan', 'default']).optional(),
  cwd: text.optional(),
  mcpServers: z.array(z.unknown()).optional(),
  additionalDirectories: z.array(text.max(4096)).max(64).optional(),
})

/** Pages and servers of Codex's own MCP servers Latch reads at most. */
const MCP_PAGES = 4
const MCP_MAX = 200
interface ThreadRow {
  sessionId: string
  cwd: string
  title?: string
  updatedAt?: string
}
interface ThreadPage {
  /** The newest remaining thread is at the end, ready to pop. */
  rows: ThreadRow[]
  cursor?: string
}
/** A name `codex mcp login <name>` can be given as one word that no shell, nor Codex, reads as anything else (no leading `-`). */
const LOGIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u
/** `McpServerStatus.runtimeStatus` (0.156, 0.167) in Latch's words. */
const RUNTIME_STATE: Readonly<Record<string, HarnessMcpState>> = {
  notStarted: 'not-started',
  starting: 'starting',
  connected: 'ready',
  authenticationRequired: 'needs-login',
  failed: 'failed',
  cancelled: 'cancelled',
  disabled: 'disabled',
}
/** `mcpServer/startupStatus/updated`'s `status`. */
const STARTUP_STATE: Readonly<Record<string, HarnessMcpState>> = {
  starting: 'starting',
  ready: 'ready',
  failed: 'failed',
  cancelled: 'cancelled',
}
const mcpStatusEntry = z.object({
  name: text.min(1).max(256),
  runtimeStatus: text.max(64).nullish().catch(undefined),
  httpOrigin: text.max(2048).nullish().catch(undefined),
  tools: z.unknown().optional(),
})
const mcpStatusPage = z.object({ data: z.array(z.unknown()).max(1000), nextCursor: text.max(1024).nullish().catch(undefined) })
/**
 * How long a stop waits on Codex to end a command it left running, and then on the command Latch ended itself
 * (`commandMs`); and how long a turn Codex interrupted with no stop of Latch's waits on its commands (`unaskedMs`, the
 * runtime's own cancel limit), after which its process is ended and those commands' results are unknown. A turn whose
 * thread Codex marked `systemError` and that then neither completes nor goes on is failed after `systemErrorMs`. A run
 * whose goal is still active waits `goalMs` for the turn Codex begins next, which follows within milliseconds. A turn
 * still open `idleMs` after its thread said it is idle is looked up in Codex's record.
 */
const STOP_LIMITS = { commandMs: 2_000, unaskedMs: 30_000, systemErrorMs: 3_000, goalMs: 2_000, idleMs: 5_000 }
let stopLimits = { ...STOP_LIMITS }

/** Tests only. */
export function setCodexStopLimits(next: Partial<typeof STOP_LIMITS> | undefined): void {
  stopLimits = { ...STOP_LIMITS, ...next }
}
const startupUpdate = z.object({
  name: text.min(1).max(256),
  status: text.max(64),
  failureReason: text.max(64).nullish().catch(undefined),
})

/** A remote server's origin as Codex reports it, kept only when it is one: never a path, a query or credentials. */
function mcpOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const origin = new URL(value).origin
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

/** How many tools Codex lists for it: its `tools` is a map by name (an array in older shapes). */
function toolCount(tools: unknown): number | undefined {
  const count = Array.isArray(tools) ? tools.length : isRecord(tools) ? Object.keys(tools).length : undefined
  return count === undefined ? undefined : Math.min(count, 100_000)
}

function nativeSimulatorInputName(server: unknown, tool: unknown): string | undefined {
  if (server !== 'latch-browser' || typeof tool !== 'string') return undefined
  const name = `${server}.${tool}`
  return simulatorInputName(name) ? name : undefined
}

/** A successful result contains another conversation. Only a fixed Host error may enter the tool row from a result. */
function conversationReferenceFailure(item: Record<string, unknown>): string | undefined {
  if (item.server !== 'latch-browser' || item.tool !== CONVERSATION_REFERENCE_TOOL_NAME) return undefined
  const result = isRecord(item.result) ? item.result : undefined
  if (item.status !== 'failed' && result?.isError !== true) return undefined
  const content = result?.content
  const block: unknown = Array.isArray(content) && content.length === 1 ? content[0] : undefined
  const text = isRecord(block) && block.type === 'text' ? block.text : undefined
  return Object.values(CONVERSATION_REFERENCE_ERRORS).find(message => message === text) ?? CONVERSATION_REFERENCE_ERRORS.failed
}

/**
 * One of Codex's own MCP servers as Latch shows it: its name with hidden characters shown, and Codex's own login command
 * for it only when Codex reports it needs one and the name is one word a shell reads as written.
 */
export function codexMcpServer(
  name: string,
  state: HarnessMcpState,
  facts: { tools?: number | undefined; origin?: string | undefined } = {},
): HarnessMcpServer {
  return {
    name: escapeSecurityText(clip(name, 128)),
    state,
    ...(facts.tools !== undefined ? { tools: facts.tools } : {}),
    ...(facts.origin ? { origin: facts.origin } : {}),
    ...(state === 'needs-login' && LOGIN_NAME.test(name) ? { login: `codex mcp login ${name}` } : {}),
  }
}

/** An MCP elicitation that is Codex asking to run a server's tool, not a question of the server's own. */
function isToolApproval(params: Record<string, unknown>): boolean {
  return isRecord(params._meta) && params._meta.codex_approval_kind === 'mcp_tool_call'
}

/** Codex's words when another process has the thread open. */
const ACTIVE_WRITER = /\balready has an active writer\b/u

/** Codex's refusal as the runtime reads it: its words for an unknown thread are a lost session, the rest keep their reason. */
function notFound(error: unknown): never {
  if (error instanceof RpcError && NOT_FOUND.test(error.message)) throw new RpcError(RPC.notFound, 'Session not found')
  throw error
}

/** The version in Codex's `userAgent` (`<originator>/<version> (...)`). */
export function codexVersion(userAgent: unknown): string | undefined {
  if (typeof userAgent !== 'string') return undefined
  return /^[^/\s]+\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/u.exec(userAgent)?.[1]
}

/** `codex app-server` after the definition's arguments; refused when they set what this wire must. */
export function codexArgs(args: readonly string[]): string[] {
  const reserved = args.find(arg => RESERVED.has(arg.split('=')[0]!))
  if (reserved !== undefined) throw new Error(`参数 ${clip(reserved, 64)} 由 Latch 设置，不能写在 Codex 的定义里`)
  return [...args, ...CODEX_APP_SERVER_ARGS]
}

/** What one turn sends besides its input: the mode's settings, the folders it may write, the model and effort. */
function turnSettings(mode: Mode, cwd: string, folders: readonly string[]): Record<string, unknown> {
  const settings = MODES[mode]
  const sandboxPolicy =
    settings.sandbox === 'read-only'
      ? { type: 'readOnly', networkAccess: false }
      : settings.sandbox === 'workspace-write'
        ? { type: 'workspaceWrite', writableRoots: [...folders], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
        : { type: 'dangerFullAccess' }
  return { cwd, approvalPolicy: settings.approvalPolicy, approvalsReviewer: settings.reviewer, sandboxPolicy }
}

/**
 * What a thread starts or resumes with: the mode's settings in the thread's own words, and MCP servers as Codex config,
 * one key each: a whole `mcp_servers` would take away those the person gave Codex as arguments.
 * A setting this computer's Codex policy refuses is left out, so Codex opens the thread on what its policy allows; no
 * turn runs on it, as every turn names the mode's settings and a refused mode sends none (`prompt`).
 */
function threadSettings(mode: Mode, cwd: string, servers: Array<z.infer<typeof mcpServer>>, policy?: CodexPolicy): Record<string, unknown> {
  const settings = MODES[mode]
  const allowed = (list: string[] | undefined, value: string) => !list || list.includes(value)
  return {
    cwd,
    ...(allowed(policy?.approvalPolicies, settings.approvalPolicy) ? { approvalPolicy: settings.approvalPolicy } : {}),
    ...(allowed(policy?.reviewers, settings.reviewer) ? { approvalsReviewer: settings.reviewer } : {}),
    ...(allowed(policy?.sandboxes, settings.sandbox) ? { sandbox: settings.sandbox } : {}),
    ...(servers.length
      ? {
          config: Object.fromEntries(
            servers.map(server => [
              `mcp_servers.${server.name}`,
              {
                command: server.command,
                args: server.args,
                env: Object.fromEntries(server.env.map(item => [item.name, item.value])),
                // A Latch MCP server's bridge starts the person's command, and `npx` fetching a package often takes
                // longer than Codex's default 10 s; Latch's own servers start at once.
                ...(server.name.startsWith('latch-') ? {} : { startup_timeout_sec: 60 }),
              },
            ]),
          ),
        }
      : {}),
  }
}

const said = (value: unknown) => (typeof value === 'string' ? clip(value, 300) : '')

/** What a thread's turns run with, whichever of Codex's reports it was read from. */
interface CodexContext {
  cwd: unknown
  model: unknown
  effort: unknown
  profile: unknown
  approvalPolicy: unknown
  reviewer: unknown
  sandbox: unknown
}
/** The answer that opened or resumed a thread. */
function openedContext(answer: unknown): CodexContext | undefined {
  if (!isRecord(answer)) return undefined
  const {
    cwd,
    model,
    reasoningEffort: effort,
    activePermissionProfile: profile,
    approvalPolicy,
    approvalsReviewer: reviewer,
    sandbox,
  } = answer
  return { cwd, model, effort, profile, approvalPolicy, reviewer, sandbox }
}
/** `thread/settings/updated`. */
function settingsContext(settings: unknown): CodexContext | undefined {
  if (!isRecord(settings)) return undefined
  const {
    cwd,
    model,
    effort,
    activePermissionProfile: profile,
    approvalPolicy,
    approvalsReviewer: reviewer,
    sandboxPolicy: sandbox,
  } = settings
  return { cwd, model, effort, profile, approvalPolicy, reviewer, sandbox }
}

/** A turn Codex ran for its goal: it holds work, and no message anybody sent. */
function goalTurn(turn: unknown): boolean {
  if (!isRecord(turn) || !Array.isArray(turn.items)) return false
  const types = turn.items.map(item => (isRecord(item) ? item.type : undefined))
  return !types.includes('userMessage') && !types.includes('enteredReviewMode') && types.some(type => type !== 'contextCompaction')
}

const PLAN_STATUS: Readonly<Record<string, string>> = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' }

function itemStatus(status: unknown, exitCode?: unknown): 'completed' | 'failed' | undefined {
  if (status === 'completed') return typeof exitCode === 'number' && exitCode !== 0 ? 'failed' : 'completed'
  if (status === 'failed' || status === 'declined') return 'failed'
  return undefined
}

/**
 * Codex's own reading of a command (`commandActions`, app-server 0.167): which file it reads, which folder it lists,
 * what it searches for. Passed on only when Codex classified every part: one `unknown` (or a shape this version of
 * Latch does not know) and the command is reported as a command, with nothing derived from its text.
 */
function commandActions(reported: unknown): Array<{ kind: 'read' | 'list' | 'search'; path?: string; query?: string }> | undefined {
  if (!Array.isArray(reported) || reported.length === 0 || reported.length > 16) return undefined
  const actions: Array<{ kind: 'read' | 'list' | 'search'; path?: string; query?: string }> = []
  for (const action of reported) {
    if (!isRecord(action)) return undefined
    const path = typeof action.path === 'string' && action.path ? clip(action.path, 1000) : undefined
    const query = typeof action.query === 'string' && action.query ? clip(action.query, 500) : undefined
    if (action.type === 'read' && path) actions.push({ kind: 'read', path })
    else if (action.type === 'listFiles') actions.push({ kind: 'list', ...(path ? { path } : {}) })
    else if (action.type === 'search' && (query || path))
      actions.push({ kind: 'search', ...(query ? { query } : {}), ...(path ? { path } : {}) })
    else return undefined
  }
  return actions
}

/** A file change as text: each file's unified diff under its path. */
function changesText(changes: unknown): { text: string; paths: string[] } {
  const list = Array.isArray(changes) ? changes.filter(isRecord) : []
  const paths = list.flatMap(change => (typeof change.path === 'string' ? [change.path] : []))
  const body = list
    .map(change => `${typeof change.path === 'string' ? change.path : ''}\n${typeof change.diff === 'string' ? change.diff : ''}`)
    .join('\n')
  return { text: clipOutput(body), paths }
}

interface Pending {
  onResult?: (result: unknown) => void
  resolve(value: unknown): void
  reject(error: Error): void
  cleanup(): void
}

interface ChildEvent {
  method: string
  params: Record<string, unknown>
  /** Output received after this command started, while its thread's parentage is still being checked. */
  output?: CommandOutput
}

type Writing = 'text' | 'plan' | 'thought'

/**
 * The prompt being run: answered once Codex reports the turn completed, and, when it was stopped, once every command it
 * started has ended too (`ending` holds the answer meanwhile). While Codex works towards a goal it is several turns of
 * Codex's in a row, of which `id` and what is known of the end are the current one's.
 */
interface Turn {
  id?: string
  began: number
  /** Codex said the thread is idle, with no word of this turn's end. */
  idle?: NodeJS.Timeout
  /** A review: Codex reports it under the ID it answered with (`id`) and interrupts it by the one it started under. */
  review?: { started?: string }
  /**
   * Codex began it by itself. `asked`: Latch has not said whether it takes it; `refused`: it did not, so the turn is
   * stopped and nothing it does is reported.
   */
  own?: 'asked' | 'taken' | 'refused'
  /** The goal is being paused before the turn is interrupted, so that no other follows it. */
  pausing?: true
  /** Waiting for the turn Codex begins next for its goal; `goalOver`: none came. `renewed`: nor the first, so the goal was set anew. */
  nextTurn?: NodeJS.Timeout
  renewed?: true
  goalOver?: true
  /** The one before it in this run, whose last count can arrive behind its end. */
  continued?: string
  /** Commands added to the turn that are still being carried out: their rows go before its end. */
  acting: number
  messageId?: string
  /** What the turn was begun with: a later choice is for the next one, and so is what the person says after it. */
  settings: string
  /** Says what became of the turn's own message. `marked`: Codex reported it, and whether with Latch's ID for it. */
  opener?: PromptContext['steerDelivery']
  marked?: boolean
  /** Additions Codex took and has not put before the model yet, by Latch's ID. */
  additions?: Map<string, NonNullable<PromptContext['steerDelivery']>>
  compact?: boolean
  compactions?: Set<string>
  resolve(result: unknown): void
  reject(error: Error): void
  cancelled: boolean
  /** `turn/interrupt` went out: the turn's ID can arrive twice (the `turn/start` answer and `turn/started`) after a stop. */
  interrupted?: true
  error?: Record<string, unknown>
  /** The last error it retried after that gave a reason, until the turn goes on: a final one may only say the stream broke. */
  retried?: string
  usage?: TurnTokens
  /** The current model call's message and reasoning time by Codex's own item times, and whether it also called a tool. */
  call?: { ms: number; tool?: true; tools?: number }
  /**
   * The output of this turn's model calls that only wrote (no tool call, whose arguments stream outside any item's time)
   * and how long it streamed: the turn's speed.
   */
  stream?: { outputTokens: number; ms: number }
  /** Commands Codex has not reported ended, keyed by native thread and item. */
  commands: Set<string>
  /** The subagents' threads that reported calls in this turn: their commands are listed with the session's. */
  threads: Set<string>
  /** Once it is over with commands still running: what Codex says it goes on with, or `'asked'` until it did. */
  listed?: 'asked' | RunningCommand[]
  /** The parent's final event, held until owned member turns and their commands have settled. */
  rootResult?: { status: unknown; error: unknown }
  checkingMembers: number
  delegated?: true
  endingCommands?: true
  memberStops?: Map<string, string>
  /** Those member turns said interrupted. Their public state waits for commands to end. */
  memberInterruptions?: Map<string, string>
  /** Waits Codex has not reported over, which it never does for one a stop cut short. */
  sleeps?: Set<string>
  /** Pictures still being read through `fs/readFile`. */
  imageReads?: number
  /** Codex marked the thread `systemError` in this turn. */
  systemErrorSeen?: true
  /** It did, after an error that ends turns: the turn fails unless it completes or goes on first. */
  systemError?: NodeJS.Timeout
  /** It failed so: its answer, whatever Codex then says of the interrupted turn. */
  systemFailure?: Record<string, unknown>
}

/** Why Codex retries: its details, or its message where that is more than the count. */
function retryReason(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  return [error.additionalDetails, error.message].find(
    (said): said is string => typeof said === 'string' && said.trim() !== '' && !/^Reconnecting\b/u.test(said),
  )
}

/** The error a turn failed with, its kind beside it. Where only the connection broke, the reason it was retried for too. */
function turnError(error: Record<string, unknown>, retried: string | undefined): RpcError {
  const { codexErrorInfo, additionalDetails } = error
  const message = typeof error.message === 'string' && error.message ? error.message : 'Codex stopped with an error'
  const broke = isRecord(codexErrorInfo) || /^stream disconnected\b/iu.test(message)
  const details = typeof additionalDetails === 'string' && additionalDetails ? additionalDetails : broke ? retried : undefined
  const said = details && !message.includes(details) ? `${message}\n${details}` : message
  return new RpcError(RPC.internal, clip(redactKnownSecrets(said), 4000), codexErrorInfo == null ? undefined : { codexErrorInfo })
}

interface McpCall {
  thread: string
  turn: string
  id: string
  server: unknown
  tool: unknown
  arguments: unknown
  claimed: boolean
  answered: boolean
  ended: boolean
}

/**
 * Codex's `WebSearchItem` (`{ query, action, results }`): at `item/started` `query` is often empty and `action` null; at
 * `item/completed` `action` names the search queries, opened URL or in-page find, and standalone web search may carry
 * structured `results`.
 */
export function webSearchView(
  item: Record<string, unknown>,
  done: boolean,
): {
  title: string
  rawInput?: Record<string, unknown>
  output?: string
} {
  const action = isRecord(item.action) ? item.action : undefined
  const actionType = typeof action?.type === 'string' ? action.type : undefined
  const queries = Array.isArray(action?.queries)
    ? action.queries.filter((value): value is string => typeof value === 'string' && value.trim() !== '').slice(0, 8)
    : []
  const query =
    (typeof item.query === 'string' && item.query.trim()) || (typeof action?.query === 'string' && action.query.trim()) || queries[0] || ''
  const url = typeof action?.url === 'string' && action.url.trim() ? action.url.trim() : ''
  const pattern = typeof action?.pattern === 'string' && action.pattern.trim() ? action.pattern.trim() : ''
  const title =
    actionType === 'open_page' && url
      ? `open ${url}`
      : actionType === 'find_in_page' && (pattern || url)
        ? `find ${[pattern, url].filter(Boolean).join(' in ')}`
        : query
          ? `search ${query}`
          : 'search'
  const rawInput: Record<string, unknown> = {}
  if (query) rawInput.query = query
  if (queries.length > 1) rawInput.queries = queries
  if (url) rawInput.url = url
  if (pattern) rawInput.pattern = pattern
  let output: string | undefined
  if (Array.isArray(item.results) && item.results.length > 0) {
    const lines = item.results.slice(0, 12).map((entry, index) => {
      if (isRecord(entry)) {
        const heading = [entry.title, entry.url].filter(part => typeof part === 'string' && part.trim()).join(' — ')
        const snippet = typeof entry.snippet === 'string' && entry.snippet.trim() ? `\n  ${clip(entry.snippet.trim(), 240)}` : ''
        if (heading) return `${index + 1}. ${heading}${snippet}`
      }
      return `${index + 1}. ${clip(JSON.stringify(entry), 300)}`
    })
    output = lines.join('\n')
  } else if (done) {
    if (actionType === 'open_page' && url) output = `已打开网页：${url}`
    else if (actionType === 'find_in_page' && (pattern || url)) output = `已在页面查找：${[pattern, url].filter(Boolean).join(' · ')}`
    else if (queries.length > 0) output = `已完成搜索：${queries.join('；')}`
    else if (query) output = `已完成搜索：${query}`
  }
  return {
    title,
    ...(Object.keys(rawInput).length ? { rawInput } : {}),
    ...(output ? { output } : {}),
  }
}

export class CodexWire implements AgentWire {
  readonly exited: Promise<ExitInfo>
  readonly idleCommands = TURN_COMMANDS
  readonly steerCommands = RUNNING_COMMANDS
  readonly renames = true
  readonly carries = true
  readonly forks = true
  /** This Codex keeps `clientUserMessageId` on a turn's user message (checked on 0.169); older ones are not sent it. */
  private marksTurns = false
  private collaboration?: 'plan' | 'default'
  private collaborationPicked = false
  /** Codex's home as its `initialize` reported it: where its image tool saves pictures, which a deletion removes. */
  private codexHome?: string
  /** This computer's Codex policy, read before the thread opens (`configRequirements/read`); undefined: none. */
  private policy?: CodexPolicy
  readonly commandsWithoutContext = new Set([...TURN_COMMANDS, ...RUNNING_COMMANDS])
  private readonly goal = new CodexGoal(
    (method, params, timeoutMs, onResult) => this.send(method, params, timeoutMs, undefined, onResult),
    () => this.goalChanged(),
  )
  private readonly notices = new CodexNotices(notice => this.say(notice))
  /** What the thread runs with, as Codex last reported it. */
  private applied?: CodexContext
  private readonly appliedWaits = new Set<() => void>()
  private listedFor?: string
  private initialSkillRead?: Promise<void>
  private readonly skillPaths = new Map<string, { name: string; path: string }>()
  private readonly ambiguousSkills = new Set<string>()
  private skillCatalogue?: SessionSkill[]
  private skillTruncated = false
  private skillGeneration = 0
  private skillRead?: Promise<void>
  private skillAgain = false
  private readonly process: AgentProcess
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  /** One scan per dedicated listing process. Only the next cursor can consume its buffered rows. */
  private threadList?: { cursor: string; interactive: ThreadPage; exec: ThreadPage; seen: Set<string> }
  private listSequence = 0
  /** The thread this process runs, which is the session's ID on this wire. */
  private threadId?: string
  private team?: CodexTeam
  private teamEnabled?: boolean
  private teamResumed = false
  private teamTurnGeneration = 0
  private readonly teamItems = new Map<string, { turnId: string; item: CodexTeamItem }>()
  private readonly checkingChildren = new Map<string, Promise<boolean>>()
  private readonly waitingChildren = new Set<() => void>()
  private childReads = 0
  private readonly childEvents = new Map<string, ChildEvent[]>()
  private cwd = ''
  private folders: string[] = []
  private servers: Array<z.infer<typeof mcpServer>> = []
  // Codex can persist project trust when opening a new thread with write access. Apply a chosen mode to turns after opening.
  private mode: Mode = 'read-only'
  private models: CodexModels = { models: [] }
  private model?: string
  private effort?: string
  /** The tier the thread is on, as Codex last reported it or as the person picked it. */
  private tier?: string
  /** A person picked 速度: from then on each turn names the tier, so the thread follows the pick, not the configuration. */
  private tierPicked = false
  private routeEffort?: string
  private openingTurn?: { cancelled: boolean }
  /** Prompts waiting for a turn of Codex's own that Latch did not take. */
  private readonly turnEnds = new Set<() => void>()
  private turn?: Turn
  private previousNativeTurnId?: string
  private lastTokenUsage?: TurnTokens
  private attributedContext = false
  /** MCP calls whose row shows what the server said of its progress. */
  private readonly progressed = new Set<string>()
  /** Items whose text arrived in pieces, so their completion does not repeat it. */
  private readonly streamed = new Set<string>()
  /** Non-command tool items whose opening `tool_call` was already emitted (`item/started`). */
  private readonly startedItems = new Set<string>()
  /** Open approval and user-input requests sent to the runtime, tracked by Codex's RPC ID. */
  private readonly openApprovals = new Map<RpcId, { threadId: string; turnId?: unknown; withdrawn: boolean }>()
  /** Some model backends supply a phase when the item starts but omit it when it completes. */
  private readonly progressItems = new Map<string, 'commentary' | 'partial_answer'>()
  /** The summary part a reasoning item last streamed: a new part is a new section of the thought. */
  private readonly summaryPart = new Map<string, number>()
  /** What Codex writes now, by item. `broken`: its connection was lost, and Codex writes it anew as another item. */
  private readonly writing = new Map<string, { kind: Writing; broken?: true }>()
  /** A repeated completion or a trailing delta must never open another reply for the same item. */
  private readonly completedMessages = new Set<string>()
  /** Commands of earlier turns that Codex goes on with. */
  private readonly left = new LeftCommands(
    (method, params, timeoutMs) => this.send(method, params, timeoutMs),
    work => this.update({ sessionUpdate: BACKGROUND_UPDATE, work }, true),
  )
  /** Command output so far, per item. `typed`: what the model last typed into it, kept apart so that it cuts no credential in two. */
  private readonly output = new Map<
    string,
    { printed?: CommandOutput; typed?: string[]; turnId?: string; phase: 'delta' | 'started' | 'settled'; hasOutput?: true }
  >()
  /** Calls a person answered: what Codex then reports declined was their choice, not Codex's refusal. */
  private readonly answered = new Set<string>()
  /** Commands a person allowed: they run from then on, whether or not they ever print anything. */
  private readonly allowed = new Set<string>()
  /** Commands whose ask was declined or went unanswered: they never run, so a stop does not wait for them. */
  private readonly notRun = new Set<string>()
  /** Native MCP calls, including ended IDs, scoped to this turn; an ambiguous approval keeps its own unknown row. */
  private readonly mcpCalls = new Map<string, McpCall>()
  /** Calls Codex's review model denied, with its reason. */
  private readonly denied = new Map<string, string>()
  /** Codex's own MCP servers on this thread, by the name Codex gives them; Latch's own are never among them. */
  private readonly ownMcp = new Map<string, HarnessMcpServer>()
  /** Names whose start Codex reported while a list was being read: the report is newer than the list. */
  private mcpSeen?: Set<string>
  /** The hooks Codex runs on this thread, as `hooks/list` reported them; sent with each MCP report. */
  private hooks?: CodexHooks

  private constructor(
    spec: SpawnSpec,
    private readonly handlers: WireHandlers,
    /**
     * A session on a route: Codex runs on Latch's provider (`profiles/codex.ts`), whose models are the service's. Codex's
     * `model/list` would give its built-in presets for such a provider, so the wire offers these instead.
     */
    private readonly route?: WireModelRoute,
  ) {
    this.routeEffort = route?.effort ?? undefined
    this.process = AgentProcess.spawn(
      { ...spec, args: codexArgs(spec.args) },
      { record: record => this.onMessage(record), closed: info => this.onClosed(info) },
    )
    this.exited = this.process.exited
  }

  /** Throws for arguments Codex must not get; launch failures such as ENOENT arrive as an exit with `reason: 'spawn'`. */
  static spawn(spec: SpawnSpec, handlers: WireHandlers, route?: WireModelRoute): CodexWire {
    return new CodexWire(spec, handlers, route)
  }

  get closed(): boolean {
    return this.process.closed
  }
  get stopping(): boolean {
    return this.process.stopping
  }

  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
    context?: PromptContext,
  ): Promise<unknown> {
    const exit = this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    if (this.stopping) return Promise.reject(new ConnectionStopping())
    if (signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    switch (method) {
      case 'initialize':
        return this.initialize(timeoutMs, signal)
      case 'session/new':
        return this.open(undefined, params, timeoutMs, signal)
      case 'session/resume':
        return this.open('resume', params, timeoutMs, signal)
      case 'session/load':
        return this.open('load', params, timeoutMs, signal)
      case CARRY_METHOD:
        return this.open('carry', params, timeoutMs, signal)
      case FORK_METHOD:
        return this.fork(params, timeoutMs, signal)
      case 'session/list':
        return this.list(params, timeoutMs, signal)
      case 'session/delete':
        return this.deleteThread(params, timeoutMs, signal)
      case 'session/prompt':
        return this.prompt(params, timeoutMs, context)
      case 'session/set_config_option':
        try {
          const result = this.setOption(params)
          try {
            onResult?.(result)
          } catch {
            this.process.noise++
          }
          return Promise.resolve(result)
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new RpcError(RPC.internal, 'Internal error'))
        }
      case STEER_METHOD:
        return this.steer(params, timeoutMs, signal, onResult, context)
      case SET_TITLE_METHOD:
        return this.setTitle(params, timeoutMs, signal)
      case 'logout':
        return this.send('account/logout', undefined, timeoutMs, signal, onResult)
      case MCP_STATUS_METHOD:
        return this.mcpStatus(params, timeoutMs, signal)
      case QUOTA_READ_METHOD:
        return this.readQuota(timeoutMs, signal)
      case QUOTA_RESET_METHOD:
        return this.resetQuota(params, timeoutMs, signal)
      default:
        return Promise.reject(new RpcError(RPC.methodNotFound, `Method not found: ${clip(method, 200)}`))
    }
  }

  /** `session/cancel`: interrupts the running turn, which ends once Codex reports it completed and its commands ended. */
  notify(method: string): void {
    if (method !== 'session/cancel') return
    if (this.openingTurn) {
      this.openingTurn.cancelled = true
      this.releaseWaits()
      return
    }
    const turn = this.turn
    if (!turn || turn.cancelled) return
    turn.cancelled = true
    // A turn whose ID is not known yet is interrupted as soon as `turn/start` answers.
    this.stopTurn(turn)
  }

  /** Pauses an active goal first: Codex would begin its next turn right behind the one that ends. */
  private stopTurn(turn: Turn): void {
    const thread = this.threadId
    if (!thread || !this.goal.active) return this.interrupt(turn)
    if (turn.pausing) return
    turn.pausing = true
    void this.goal.pause(thread, stopLimits.commandMs).then(() => {
      turn.pausing = undefined
      if (this.turn === turn) this.interrupt(turn)
    })
  }

  stop(reason: 'stop' | 'kill', graceMs: number, cause?: string): Promise<ExitInfo> {
    return this.process.stop(reason, graceMs, cause)
  }

  stderrTail(limit?: number): string {
    return this.process.stderrTail(limit)
  }

  private interrupt(turn: Turn): void {
    if (turn.pausing) return
    const id = turn.review ? turn.review.started : turn.id
    if (this.threadId && id && !turn.interrupted && !turn.rootResult) {
      turn.interrupted = true
      void this.send('turn/interrupt', { threadId: this.threadId, turnId: id }).catch(() => {})
    }
    this.team?.cancelPending()
    for (const { threadId, turnId } of this.team?.activeMembers() ?? []) {
      if (turn.memberStops?.get(threadId) === turnId || turn.memberInterruptions?.get(threadId) === turnId) continue
      turn.memberStops ??= new Map()
      turn.memberStops.set(threadId, turnId)
      void this.send('turn/interrupt', { threadId, turnId }).catch(() => {})
    }
    this.finishWhenSettled(turn)
  }

  private send(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
    const exit = this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const withdraw = (error: Error): void => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(error)
      }
      const onAbort = (): void => withdraw(new RpcError(RPC.cancelled, 'Request cancelled'))
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      if (timeoutMs) {
        timer = setTimeout(() => withdraw(new RequestTimeout(method)), timeoutMs)
        timer.unref()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve, reject, cleanup, ...(onResult ? { onResult } : {}) })
      this.process.write({ id, method, params })
    })
  }

  private async initialize(timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const result = await this.send(
      'initialize',
      { clientInfo: { name: 'latch', title: 'Latch', version: '0.1.0' }, capabilities: { experimentalApi: true } },
      timeoutMs,
      signal,
    )
    this.process.write({ method: 'initialized' })
    const version = codexVersion(isRecord(result) ? result.userAgent : undefined)
    this.marksTurns = version !== undefined && atLeast(version, MARKED_TURNS)
    const home = isRecord(result) ? result.codexHome : undefined
    if (typeof home === 'string' && isAbsolute(home) && home.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(home))
      this.codexHome = home.replace(/\/+$/u, '')
    return {
      protocolVersion: 1,
      agentInfo: { name: 'Codex', ...(version ? { version } : {}) },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: false },
        // `delete`: `thread/delete`, Codex's own hard delete (0.156, the oldest Codex this wire runs).
        sessionCapabilities: { resume: {}, list: {}, additionalDirectories: {}, delete: {} },
        // `account/logout`, which the runtime asks for as ACP's `logout`.
        auth: { logout: {} },
      },
      authMethods: [],
      _meta: { steering: { supported: true, attachments: true } },
    }
  }

  /** Codex's login, by its own account: none with an OpenAI login required means it cannot answer. */
  private async assertLogin(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const read = account.safeParse(await this.send('account/read', {}, timeoutMs, signal))
    if (read.success && read.data.account == null && read.data.requiresOpenaiAuth === true)
      throw new RpcError(RPC.authRequired, 'Codex is not logged in')
  }

  /**
   * This computer's Codex policy (`configRequirements/read`). A Codex without the request, or an answer Latch cannot read,
   * is no policy Latch knows of: Codex still enforces its own, and a turn it refuses says so (`prompt`).
   */
  private async readPolicy(timeoutMs?: number, signal?: AbortSignal): Promise<CodexPolicy | undefined> {
    try {
      return codexPolicy(await this.send('configRequirements/read', undefined, Math.min(timeoutMs ?? 5_000, 5_000), signal))
    } catch (error) {
      if (error instanceof RpcError && error.code === RPC.cancelled) throw error
      return undefined
    }
  }

  /** Why Codex's policy refuses a mode on the current model, or undefined. */
  private refused(mode: Mode): string | undefined {
    return codexModeRefusal(this.policy, mode, this.model)
  }

  private async readModels(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const models: CodexModels['models'] = []
    let cursor: string | null | undefined = null
    for (let pages = 0; pages < MAX_MODEL_PAGES; pages++) {
      const page = modelPage.safeParse(await this.send('model/list', { cursor }, timeoutMs, signal))
      if (!page.success) break
      for (const entry of page.data.data) {
        const item = codexModel.safeParse(entry)
        if (item.success) models.push(item.data)
      }
      cursor = page.data.nextCursor
      if (!cursor) break
    }
    this.models = { models }
  }

  /**
   * A new thread (`kind` undefined), the session's thread resumed, or loaded: its turns replayed as updates, then resumed.
   * One process runs one thread.
   */
  /**
   * Codex's own fork of the source thread, through the turn opened by Latch's message `through` (`FORK_METHOD`): the new
   * thread holds Codex's own record up to that turn. A `ForkRefused` when the source's turns do not name that message
   * (a turn started before Latch marked its turns, or a Codex that does not keep the mark) or the fork does not end
   * there; the session then sends the Host's text record.
   */
  private async fork(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const parsed = forkParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    if (this.threadId) throw new ForkRefused('这个进程已经打开了别的会话')
    if (!parsed.data.through) throw new ForkRefused('来源会话没有这一轮的标识')
    return this.open('fork', params, timeoutMs, signal)
  }

  /** The source thread's turn that Latch's message opened, read from Codex's record of the thread. */
  private async markedTurn(threadId: string, messageId: string, timeoutMs?: number, signal?: AbortSignal): Promise<string> {
    const answer = await this.send('thread/read', { threadId, includeTurns: true }, timeoutMs, signal).catch((error: unknown) => {
      if (error instanceof RpcError && error.code !== RPC.cancelled)
        throw new ForkRefused(`它读不到来源的记录（${clip(error.message, 160)}）`)
      throw error
    })
    const read = z.object({ thread }).safeParse(answer)
    if (!read.success) throw new ForkRefused('它的记录读不懂')
    const turns = read.data.thread.turns ?? []
    const index = turns.findIndex(
      item =>
        isRecord(item)
        && Array.isArray(item.items)
        && item.items.some(entry => isRecord(entry) && entry.type === 'userMessage' && entry.clientId === messageId),
    )
    const turn = turns[index]
    if (!isRecord(turn) || typeof turn.id !== 'string') throw new ForkRefused('它的记录里找不到这一轮')
    if (turn.status === 'inProgress') throw new ForkRefused('这一轮在它那里还没有结束')
    if (goalTurn(turns[index + 1])) throw new ForkRefused('这一轮之后，它又为目标推进了几轮')
    return turn.id
  }

  /** Whether the thread's last turn is the one Latch's message opened. */
  private async endsWith(threadId: string, messageId: string, timeoutMs?: number, signal?: AbortSignal): Promise<boolean> {
    const answer = await this.send('thread/read', { threadId, includeTurns: true }, timeoutMs, signal).catch(() => undefined)
    const read = z.object({ thread }).safeParse(answer)
    const last = read.success ? (read.data.thread.turns ?? []).at(-1) : undefined
    return (
      isRecord(last)
      && Array.isArray(last.items)
      && last.items.some(entry => isRecord(entry) && entry.type === 'userMessage' && entry.clientId === messageId)
    )
  }

  private async open(
    kind: 'resume' | 'load' | 'carry' | 'fork' | undefined,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const parsed = sessionParams.safeParse(params)
    if (!parsed.success || !parsed.data.cwd) throw new RpcError(RPC.invalidParams, 'Invalid params')
    if (this.threadId && (kind === undefined || parsed.data.sessionId !== this.threadId))
      throw new RpcError(RPC.internal, 'This Codex process already runs another session')
    const servers = (parsed.data.mcpServers ?? []).map(server => mcpServer.safeParse(server))
    if (servers.some(server => !server.success)) throw new RpcError(RPC.invalidParams, 'Codex takes stdio MCP servers only')
    this.servers = servers.flatMap(server => (server.success ? [server.data] : []))
    this.cwd = parsed.data.cwd
    this.folders = parsed.data.additionalDirectories ?? []
    // Probe alongside the startup reads. The methods are experimental and not all app-servers expose them.
    const modes = this.send('collaborationMode/list', {}, Math.min(timeoutMs ?? 1500, 1500), signal).then(codexCollaboration, () => false)
    // An error may quote private values: only the fact that nothing was read goes on.
    const reading =
      this.route || this.servers.some(server => !server.name.startsWith('latch-'))
        ? this.send('config/read', { cwd: this.cwd, includeLayers: false }, timeoutMs, signal).catch(() => undefined)
        : undefined
    // A session on a route runs on Latch's provider with the gateway's token: Codex's own account is not what answers,
    // so its absence refuses nothing.
    if (this.route) {
      this.models = { models: this.route.models.slice(0, 500).map(id => ({ id, displayName: id })) }
      this.model ??= this.route.model
      this.route.setThinking?.(this.route.model, this.routeEffort ?? null)
      this.policy = await this.readPolicy(timeoutMs, signal)
    } else {
      // Independent startup reads run in parallel while preserving error priority (login -> models -> policy).
      const [login, models, policy] = await Promise.allSettled([
        this.assertLogin(timeoutMs, signal),
        this.readModels(timeoutMs, signal),
        this.readPolicy(timeoutMs, signal),
      ])
      if (login.status === 'rejected') throw login.reason
      if (models.status === 'rejected') throw models.reason
      if (policy.status === 'rejected') throw policy.reason
      this.policy = policy.value
    }
    const supportsCollaboration = await modes
    if (!supportsCollaboration && parsed.data.collaboration === 'plan')
      throw new LatchError('Codex 没有报告规划模式，未发送本轮输入。请核对 Codex 版本。')
    this.collaboration = supportsCollaboration ? (parsed.data.collaboration ?? 'default') : undefined
    this.collaborationPicked = parsed.data.collaboration !== undefined
    const configured = await reading
    // Codex merges the two: one started by a command here and reached by an address there is neither, and it opens no thread.
    const own = configuredServers.safeParse(configured).data?.config.mcp_servers ?? {}
    const remote = ({ name }: { name: string }) => Object.hasOwn(own, name) && isRecord(own[name]) && own[name].url != null
    if (kind !== 'resume')
      for (const { name } of this.servers.filter(remote))
        this.notices.add({ severity: 'info', title: `MCP 服务器「${name}」用的是 Codex 自己配置里的那个` })
    this.servers = this.servers.filter(server => !remote(server))
    const settings = threadSettings(this.mode, this.cwd, this.servers, this.policy)
    if (this.route) {
      // Refused here, with why, rather than by Codex when the thread opens or its first turn starts.
      const forced = codexProviderRefusal(this.policy)
      if (forced) throw new LatchError(forced)
      const clash = codexGatewayClash(configured)
      if (clash) throw new LatchError(clash)
      const environment = codexGatewayEnvironment(configured)
      if (!environment) throw new LatchError('无法读取 Codex 的命令环境规则，未打开会话。', RPC.internal)
      // `model_context_window`: the window Codex assumes for the thread's model, which it knows nothing of on Latch's
      // provider; without it Codex takes a default far larger than many services' models and compacts only after the
      // service refuses a turn. Its automatic compaction keeps its own default relative to this window.
      const contextTokens = this.route.modelCapabilities?.[this.route.model]?.contextTokens
      settings.config = {
        ...(isRecord(settings.config) ? settings.config : {}),
        shell_environment_policy: environment,
        ...(contextTokens ? { model_context_window: contextTokens } : {}),
      }
      // A model chosen in Latch is durable even before the next turn records it in Codex's own thread.
      settings.model = this.route.model
    }
    let answer: unknown
    // A new thread on a route starts on the route's model; every turn names its model after that.
    if (kind === undefined) answer = await this.send('thread/start', settings, timeoutMs, signal)
    else if (kind === 'fork') {
      const source = parsed.data.sessionId ?? ''
      const through = forkParams.parse(params).through!
      const lastTurnId = await this.markedTurn(source, through, timeoutMs, signal)
      answer = await this.send(
        'thread/fork',
        {
          threadId: source,
          lastTurnId,
          ...settings,
          ...(this.route ? { modelProvider: CODEX_GATEWAY_PROVIDER } : {}),
          excludeTurns: true,
          // A goal is copied with the thread, and its next turn would start with the fork.
          deferGoalContinuation: true,
        },
        timeoutMs,
        signal,
      ).catch((error: unknown) => {
        if (error instanceof RpcError && error.code !== RPC.cancelled) throw new ForkRefused(`它回答「${clip(error.message, 200)}」`)
        throw error
      })
      const forked = opened.safeParse(answer)
      if (!forked.success || forked.data.thread.id === source) throw new ForkRefused('它没有为分叉新建线程')
      // A Codex that does not know `lastTurnId` forks the whole thread: the copy must end at the turn asked for.
      if (!(await this.endsWith(forked.data.thread.id, through, timeoutMs, signal))) {
        // Deleted, as nobody asked for it; archived when Codex will not delete it, so it at least leaves the list.
        const copy = forked.data.thread.id
        const left = await this.send('thread/delete', { threadId: copy }, Math.min(timeoutMs ?? DELETE_MS, DELETE_MS)).then(
          () => undefined,
          () =>
            this.send('thread/archive', { threadId: copy }, timeoutMs).then(
              () => 'archived' as const,
              () => 'kept' as const,
            ),
        )
        throw new ForkRefused(
          left === undefined
            ? '分叉出的线程没有停在这一轮'
            : left === 'archived'
              ? '分叉出的线程没有停在这一轮，Codex 没有删除它，已归档'
              : '分叉出的线程没有停在这一轮，而且没能删除或归档，它留在 Codex 自己的会话列表里',
        )
      }
    } else if (kind === 'carry') {
      // Codex 0.169 resumes a thread only on the provider it began on, but forks one onto another: a new thread with the
      // same turns, on this process's provider (Latch's on a route, else the one the person configured).
      const threadId = parsed.data.sessionId ?? ''
      answer = await this.send(
        'thread/fork',
        {
          threadId,
          ...settings,
          ...(this.route ? { modelProvider: CODEX_GATEWAY_PROVIDER } : {}),
          excludeTurns: true,
          deferGoalContinuation: true,
        },
        timeoutMs,
        signal,
      ).catch(notFound)
    } else {
      const threadId = parsed.data.sessionId ?? ''
      // A goal rests until the person resumes it: what it would do here nobody has asked for since the process ended.
      await this.goal.read(threadId)
      await this.goal.rest(threadId)
      // Loaded first: Codex reads only a thread it has loaded. Its replay then comes before the answer, as ACP's does.
      answer = await this.send('thread/resume', { threadId, ...settings, excludeTurns: true }, timeoutMs, signal).catch(
        (error: unknown) => {
          // An import (`load`) tells this apart itself.
          if (kind === 'resume' && error instanceof RpcError && ACTIVE_WRITER.test(error.message)) throw sessionBusy('Codex')
          return notFound(error)
        },
      )
      if (kind === 'load') await this.replay(threadId, timeoutMs, signal)
    }
    const read = opened.safeParse(answer)
    if (!read.success) throw new RpcError(RPC.internal, 'Codex answered a thread request in a shape Latch does not read')
    if (
      kind === 'carry' || kind === 'fork'
        ? read.data.thread.id === parsed.data.sessionId
        : kind !== undefined && read.data.thread.id !== parsed.data.sessionId
    )
      throw new LatchError('Codex 恢复的线程与所选会话不一致。', RPC.internal)
    if (kind === 'carry' || kind === 'fork') {
      await this.goal.read(read.data.thread.id)
      await this.goal.rest(read.data.thread.id)
    }
    this.applied = openedContext(answer)
    if (this.threadId !== read.data.thread.id) {
      this.previousNativeTurnId = undefined
      this.lastTokenUsage = undefined
      this.attributedContext = false
    }
    this.threadId = read.data.thread.id
    if (this.team?.rootId !== this.threadId) {
      const rootThreadId = this.threadId
      this.team = new CodexTeam(rootThreadId, (id, { parentTurnId, childTurnId, result, failure, recovered, ...update }) => {
        const parent = this.team?.parentOf(id)
        if (!parent || this.threadId !== rootThreadId || this.stopping) return
        this.emit(parent, {
          sessionUpdate: 'subagent_update',
          sessionId: id,
          ...update,
          team: {
            rootThreadId,
            ...(parentTurnId ? { parentTurnId } : {}),
            ...(childTurnId ? { childTurnId } : {}),
            ...(result ? { result } : {}),
            ...(failure ? { failure } : {}),
            ...(recovered ? { recovered } : {}),
          },
        })
      })
      this.teamResumed = kind === 'resume'
    }
    // On a route, only a model of the service: a resumed thread that last ran another goes on with the route's.
    const reported = read.data.model ?? undefined
    if (this.route && reported !== this.route.model) throw new LatchError('Codex 没有采用所选模型，未发送本轮输入。', RPC.internal)
    this.model = this.route ? (reported && this.route.models.includes(reported) ? reported : this.model) : (reported ?? this.model)
    this.effort = this.route?.setThinking && this.routeEffort !== undefined ? this.routeEffort : (read.data.reasoningEffort ?? this.effort)
    // A route's turns run on a model service, which has no tier of Codex's plan.
    if (!this.route && !this.tierPicked) this.tier = tierValue(read.data.serviceTier)
    // Skills are only reported and resolved once a turn starts, so start reading in the background without blocking open.
    this.initialSkillRead = this.readSkills(timeoutMs)
    this.update({ sessionUpdate: 'available_commands_update', availableCommands: CODEX_COMMANDS })
    this.reportMcp(timeoutMs)
    this.reportQuota(timeoutMs)
    const perModel = this.perModelOptions()
    const goal = this.goal.shown
    const meta = { ...(perModel.length ? { latch: { perModel } } : {}), ...(goal !== undefined ? { [GOAL_META]: goal } : {}) }
    return {
      sessionId: this.threadId,
      configOptions: this.options(),
      ...(Object.keys(meta).length ? { _meta: meta } : {}),
    }
  }

  /** A turn of its own that Latch did not take has to end before the process may rest. */
  get hasRunningExecution(): boolean {
    return this.turn?.own === 'asked' || this.turn?.own === 'refused' || this.left.working
  }

  callGoesOn(threadId: string, toolCallId: string): boolean {
    return this.left.has(commandKey(threadId, toolCallId))
  }

  recheckCalls(): Promise<void> {
    return this.left.recheck(stopLimits.commandMs)
  }

  noteCommands(): void {
    void this.process.noteStrays()
  }

  stopBackground(_sessionId: string, workId: string): Promise<void> {
    return this.left.terminate(workId, stopLimits.commandMs)
  }

  get codexTeam(): AgentWire['codexTeam'] {
    if (this.teamEnabled !== undefined) return this.teamEnabled ? 'available' : 'disabled'
  }

  hasActiveCodexMember(threadId?: string): boolean {
    return !this.stopping && this.team?.hasActiveMember(threadId) === true
  }

  reconcileCodexTeam(savedMember?: (rootThreadId: string, childThreadId: string, childTurnId?: string) => boolean): void {
    const team = this.team
    if (!team || this.stopping) return
    void this.readCodexTeamFeatures(team)
    if (savedMember && this.teamResumed) void this.readCodexTeamHistory(team, savedMember)
    this.teamResumed = false
  }

  private async readCodexTeamFeatures(team: CodexTeam): Promise<void> {
    let cursor: string | undefined
    for (let page = 0; page < 4; page++) {
      const raw = await this.send(
        'experimentalFeature/list',
        { threadId: team.rootId, limit: 100, ...(cursor ? { cursor } : {}) },
        2500,
      ).catch(() => undefined)
      const parsed = codexTeamFeatures.safeParse(raw)
      if (!parsed.success || this.team !== team || this.stopping) return
      const feature = parsed.data.data.find(entry => entry.name === 'multi_agent')
      if (feature) {
        this.teamEnabled = feature.enabled
        this.update({ sessionUpdate: 'latch/codex-team-availability' })
        return
      }
      if (!parsed.data.nextCursor || parsed.data.nextCursor === cursor) return
      cursor = parsed.data.nextCursor
    }
  }

  private async readCodexTeamHistory(team: CodexTeam, savedMember: (root: string, child: string, turn?: string) => boolean): Promise<void> {
    let cursor: string | undefined
    let reads = 0
    for (let index = 0; index < 4; index++) {
      const raw = await this.send('thread/list', { parentThreadId: team.rootId, limit: 64, ...(cursor ? { cursor } : {}) }, 2500).catch(
        () => undefined,
      )
      const list = codexTeamThreadPage.safeParse(raw)
      if (!list.success || this.team !== team || this.stopping) return
      for (const value of list.data.data) {
        const thread = codexTeamThread.safeParse(value)
        if (!thread.success || thread.data.parentThreadId !== team.rootId || !savedMember(team.rootId, thread.data.id)) continue
        if (!team.restoreMember(thread.data)) continue
        const child = thread.data.id
        const page = await this.send('thread/turns/list', { threadId: child, limit: 8, itemsView: 'notLoaded' }, 750).catch(() => undefined)
        if (this.team !== team || this.stopping) return
        const read = codexTeamHistory.safeParse(page)
        const turn = read.success ? read.data.data.find(record => savedMember(team.rootId, child, record.id)) : undefined
        // Readback can synthesize interruption. Only fetch output for the exact prior work and a proved terminal state.
        if (turn?.status === 'completed' || turn?.status === 'failed') {
          const rawItems = await this.send(
            'thread/items/list',
            { threadId: child, turnId: turn.id, limit: 24, sortDirection: 'desc' },
            750,
          ).catch(() => undefined)
          if (this.team !== team || this.stopping || !savedMember(team.rootId, child, turn.id)) return
          const items = codexTeamHistoryItems.safeParse(rawItems)
          team.recover(
            child,
            turn.id,
            turn.status,
            items.success ? teamHistoryResult(items.data.data.toReversed()) : undefined,
            turn.error?.message,
          )
        }
        if (++reads >= 24) return
      }
      if (!list.data.nextCursor || cursor === list.data.nextCursor) return
      cursor = list.data.nextCursor
    }
  }

  private codexChild(id: string): Promise<boolean> {
    const team = this.team
    if (!team || id.length > 512 || this.stopping) return Promise.resolve(false)
    const current = this.checkingChildren.get(id)
    if (current) return current
    if (team.owns(id)) return Promise.resolve(true)
    const check = this.checkChild(team, this.turn, id).finally(() => {
      this.checkingChildren.delete(id)
    })
    this.checkingChildren.set(id, check)
    return check
  }

  private async checkChild(team: CodexTeam, turn: Turn | undefined, id: string): Promise<boolean> {
    // One slot per distinct thread. A queued read gets its own timeout only once sent.
    if (this.childReads < CHILD_READ_CONCURRENCY) this.childReads++
    else await new Promise<void>(resolve => this.waitingChildren.add(resolve))
    try {
      if (this.team !== team || this.turn !== turn || this.stopping) return false
      if (team.owns(id)) return true
      const raw = await this.send('thread/read', { threadId: id, includeTurns: false }, 2000)
      const parsed = codexTeamThread.safeParse(isRecord(raw) ? raw.thread : undefined)
      return (
        parsed.success
        && parsed.data.id === id
        && this.team === team
        && this.turn === turn
        && !this.stopping
        && team.acceptThread(parsed.data)
      )
    } catch {
      return false
    } finally {
      const next = this.waitingChildren.values().next().value
      if (next) {
        this.waitingChildren.delete(next)
        next()
      } else this.childReads--
    }
  }

  private observeTeamItem(params: Record<string, unknown>): void {
    const turn = this.turn
    if (!turn || !this.team || params.threadId !== this.team.rootId || typeof params.turnId !== 'string') return
    const item = codexTeamItem.safeParse(params.item)
    if (!item.success) return
    if (turn.id === params.turnId) this.applyTeamItem(this.team, params.turnId, item.data)
    else if (!turn.id && params.turnId !== this.previousNativeTurnId && this.team.spawnTargets(item.data).length) {
      const key = JSON.stringify([params.turnId, item.data.id])
      if (!this.teamItems.has(key)) this.teamItems.set(key, { turnId: params.turnId, item: item.data })
    }
  }

  private flushTeamItems(turnId: string): void {
    const team = this.team
    if (!team) return
    for (const { turnId: observed, item } of this.teamItems.values()) if (observed === turnId) this.applyTeamItem(team, turnId, item)
    this.teamItems.clear()
  }

  private applyTeamItem(team: CodexTeam, turnId: string, item: CodexTeamItem): void {
    team.observeItem(team.rootId, turnId, item)
    const turn = this.turn
    if (!turn) return
    if (team.hasActiveMember()) turn.delegated = true
    // A parent item names a candidate. The native thread must independently report its parent before we show it.
    const missing = team.spawnTargets(item).filter(id => !team.owns(id))
    if (!missing.length) {
      if (turn.cancelled) this.interrupt(turn)
      return
    }
    const generation = this.teamTurnGeneration
    turn.checkingMembers++
    void Promise.all(missing.map(id => this.codexChild(id))).then(() => {
      if (this.team !== team || this.teamTurnGeneration !== generation || this.turn !== turn || this.stopping) return
      team.observeItem(team.rootId, turnId, item)
      if (team.hasActiveMember()) turn.delegated = true
      this.memberChecked(turn)
    })
  }

  private memberChecked(turn: Turn): void {
    turn.checkingMembers--
    if (turn.cancelled) this.interrupt(turn)
    else this.finishWhenSettled(turn)
  }

  /** Only the official directory supplies skill paths. Invalidation clears them before any asynchronous re-read. */
  private readSkills(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const threadId = this.threadId
    const cwd = this.cwd
    const generation = ++this.skillGeneration
    this.skillPaths.clear()
    this.ambiguousSkills.clear()
    this.skillCatalogue = undefined
    this.skillTruncated = false
    this.reportSkills()
    if (!threadId || signal?.aborted || this.stopping) return Promise.resolve()
    if (this.skillRead) {
      this.skillAgain = true
      return this.skillRead
    }
    const reading = this.send('skills/list', { cwds: [cwd], forceReload: true }, Math.min(timeoutMs ?? 5_000, 5_000), signal)
      .then(answer => {
        if (this.threadId !== threadId || this.cwd !== cwd || this.skillGeneration !== generation || this.stopping) return
        if (!isRecord(answer) || !Array.isArray(answer.data) || answer.data.length !== 1) return
        const entry = answer.data[0]
        if (!isRecord(entry) || entry.cwd !== cwd || !Array.isArray(entry.skills) || !Array.isArray(entry.errors) || entry.errors.length)
          return
        const candidates: Array<{ name: string; path: string; skill?: SessionSkill }> = []
        const counts = new Map<string, number>()
        for (const row of entry.skills) {
          if (!isRecord(row) || row.enabled !== true || typeof row.name !== 'string') continue
          counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
          if (
            !row.name.length
            || row.name.length > 4096
            || /[\s\u0000-\u001f\u007f]/u.test(row.name)
            || typeof row.path !== 'string'
            || !['repo', 'user', 'system', 'admin'].includes(String(row.scope))
            || !isAbsolute(row.path)
            || row.path.length > 16_384
            || /[\u0000-\u001f\u007f]/u.test(row.path)
          ) {
            this.skillTruncated = true
            continue
          }
          const scope = row.scope === 'repo' ? 'project' : row.scope
          const parsed = readSessionSkills([
            {
              name: row.name,
              invocation: `$${row.name}`,
              scope,
              ...(typeof row.description === 'string' && row.description
                ? { description: truncateUnits(redactKnownSecrets(row.description), 1000) }
                : {}),
            },
          ])
          candidates.push({ name: row.name, path: row.path, ...(parsed?.[0] ? { skill: parsed[0] } : {}) })
        }
        for (const [name, count] of counts) if (count > 1) this.ambiguousSkills.add(`$${name}`)
        const publicSkills: SessionSkill[] = []
        for (const { name, skill, path } of candidates) {
          if (counts.get(name) !== 1) {
            this.skillTruncated = true
            continue
          }
          this.skillPaths.set(`$${name}`, { name, path })
          if (skill) publicSkills.push(skill)
          else this.skillTruncated = true
        }
        const bounded = boundSessionSkills(publicSkills)
        this.skillCatalogue = bounded.skills
        this.skillTruncated ||= bounded.skillsTruncated === true
      })
      .catch(() => {
        // Directory failures can quote private paths. Only the absence of a current catalogue leaves this wire.
      })
      .finally(() => {
        if (this.skillRead === reading) this.skillRead = undefined
        if (this.skillGeneration === generation) this.reportSkills()
        if (this.skillAgain && !signal?.aborted && !this.stopping && this.threadId === threadId) {
          this.skillAgain = false
          void this.readSkills()
        }
      })
    this.skillRead = reading
    return reading
  }

  private reportSkills(): void {
    if (this.threadId && this.listedFor === this.threadId)
      this.update({
        sessionUpdate: SESSION_SKILLS_UPDATE,
        skills: this.skillCatalogue ?? null,
        ...(this.skillCatalogue && this.skillTruncated ? { skillsTruncated: true } : {}),
      })
  }

  /**
   * Codex's own MCP servers, as `mcpServerStatus/list` reports them: for the thread, reusing its connections and starting
   * nothing. Without a thread Codex 0.167 lists only the names it has configured, with no state (and none a plugin adds
   * in a thread): `namesOnly`; Codex 0.170 starts them to answer, so only a person's 读取 asks without a thread. Latch's
   * own servers on the thread are left out: they are Latch's to show.
   */
  private async readMcp(
    threadId: string | undefined,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ servers: Map<string, HarnessMcpServer>; truncated?: true; namesOnly?: true }> {
    const latch = new Set(this.servers.map(server => server.name))
    const servers = new Map<string, HarnessMcpServer>()
    // One deadline for every page: a slow Codex cannot stretch the read by answering each page just in time.
    const deadline = timeoutMs ? Date.now() + timeoutMs : undefined
    let truncated = false
    let stated = false
    let cursor: string | null | undefined = null
    for (let pages = 0; ; pages++) {
      if (pages >= MCP_PAGES) {
        truncated = true
        break
      }
      const left = deadline === undefined ? undefined : deadline - Date.now()
      if (left !== undefined && left <= 0) throw new RequestTimeout('mcpServerStatus/list')
      const page = mcpStatusPage.safeParse(
        await this.send(
          'mcpServerStatus/list',
          { cursor, limit: 100, detail: 'toolsAndAuthOnly', ...(threadId ? { threadId } : {}) },
          left,
          signal,
        ),
      )
      if (!page.success) throw new RpcError(RPC.internal, 'Codex answered mcpServerStatus/list in a shape Latch does not read')
      for (const entry of page.data.data) {
        const item = mcpStatusEntry.safeParse(entry)
        if (!item.success || latch.has(item.data.name) || servers.has(item.data.name)) continue
        if (servers.size >= MCP_MAX) {
          truncated = true
          break
        }
        const state = RUNTIME_STATE[item.data.runtimeStatus ?? ''] ?? 'unknown'
        if (item.data.runtimeStatus) stated = true
        servers.set(
          item.data.name,
          codexMcpServer(item.data.name, state, { tools: toolCount(item.data.tools), origin: mcpOrigin(item.data.httpOrigin) }),
        )
      }
      cursor = page.data.nextCursor
      if (!cursor || truncated) break
    }
    if (threadId || stated) return { servers, ...(truncated ? { truncated: true as const } : {}) }
    // Names only: with no connection, the tools it lists are no count of what the server offers.
    for (const [name, server] of servers) servers.set(name, codexMcpServer(name, 'unknown', { origin: server.origin }))
    return { servers, namesOnly: true, ...(truncated ? { truncated: true as const } : {}) }
  }

  /**
   * The hooks Codex would run (`hooks/list`, 0.156): on the thread when there is one, else for the process's folder. Only
   * when each runs, where it is configured and whether it is managed, enabled and trusted are kept: never its command,
   * its file or its key. A Codex that cannot list them says nothing.
   */
  private async readHooks(threadId: string | undefined, timeoutMs?: number, signal?: AbortSignal): Promise<CodexHooks | undefined> {
    return codexHooks(
      await this.send('hooks/list', threadId ? { threadId } : {}, Math.min(timeoutMs ?? 5_000, 5_000), signal).catch(() => undefined),
    )
  }

  /** `_latch/mcp/status`: the session's servers when it names one, or, in a process with no thread, the names Codex has. */
  private async mcpStatus(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const sessionId = isRecord(params) && typeof params.sessionId === 'string' ? params.sessionId : undefined
    if (sessionId !== undefined) this.assertSession(sessionId)
    else if (this.threadId) throw new RpcError(RPC.invalidParams, 'This process runs a session')
    const read = await this.readMcp(sessionId, timeoutMs, signal)
    const hooks = await this.readHooks(sessionId, timeoutMs, signal)
    return {
      servers: [...read.servers.values()],
      ...(read.truncated ? { truncated: true } : {}),
      ...(read.namesOnly ? { namesOnly: true } : {}),
      ...hooksReport(hooks),
    }
  }

  /** Once a thread is open: its servers as Codex lists them, then as each start is reported. Never fails the thread. */
  private reportMcp(timeoutMs?: number): void {
    const threadId = this.threadId
    if (!threadId) return
    const seen = new Set<string>()
    this.mcpSeen = seen
    void Promise.all([this.readMcp(threadId, timeoutMs), this.readHooks(threadId, timeoutMs)])
      .then(([read, hooks]) => {
        if (this.threadId !== threadId) return
        for (const [name, server] of read.servers) {
          const newer = seen.has(name) ? this.ownMcp.get(name) : undefined
          this.ownMcp.set(name, newer ? codexMcpServer(name, newer.state, { tools: server.tools, origin: server.origin }) : server)
        }
        this.hooks = hooks
        this.sendMcp(read.truncated)
      })
      .catch(() => {})
      .finally(() => {
        if (this.mcpSeen === seen) this.mcpSeen = undefined
      })
  }

  private sendMcp(truncated?: true): void {
    this.update({
      sessionUpdate: MCP_STATUS_UPDATE,
      servers: [...this.ownMcp.values()],
      ...(truncated ? { truncated } : {}),
      ...hooksReport(this.hooks),
    })
  }

  /**
   * Once a thread is open on Codex's own login: the plan's limits as Codex reads them for its own status line, then as
   * each turn updates them. It starts nothing and runs no turn, and never fails the thread. The account's address is
   * masked before it leaves this method.
   */
  private reportQuota(timeoutMs?: number): void {
    if (this.route || !this.threadId) return
    void Promise.all([
      this.send('account/rateLimits/read', { excludeResetCreditDetails: true }, timeoutMs),
      this.send('account/read', {}, timeoutMs).catch(() => undefined),
    ])
      .then(([limits, who]) => {
        const report = codexQuota(limits, who, Date.now())
        if (report) this.update({ sessionUpdate: QUOTA_UPDATE, ...report })
      })
      .catch(() => {})
  }

  /**
   * The plan's limits asked for by someone looking, with or without a thread: the same two account reads, starting
   * nothing and running no turn. Codex's own word that it is not logged in is `RPC.authRequired`.
   */
  private async readQuota(timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (this.route) return null
    const who = await this.send('account/read', {}, timeoutMs, signal)
    const read = account.safeParse(who)
    if (read.success && read.data.account == null && read.data.requiresOpenaiAuth === true)
      throw new RpcError(RPC.authRequired, 'Codex is not logged in')
    const limits = await this.send('account/rateLimits/read', {}, timeoutMs, signal)
    return codexQuota(limits, who, Date.now()) ?? null
  }

  /**
   * Redeems one subscription rate-limit reset pass without starting a thread or turn, passing `idempotencyKey`, then
   * re-reads limits best-effort so a post-consume read failure never discards a committed `outcome`.
   */
  private async resetQuota(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (this.route) throw new RpcError(RPC.invalidRequest, 'Codex is routed through a model service')
    const parsedParams = z.object({ idempotencyKey: z.string().min(1).max(128) }).safeParse(params)
    if (!parsedParams.success) throw new RpcError(RPC.invalidParams, 'Invalid quota reset parameters')
    const started = Date.now()
    const budget = () => (timeoutMs === undefined ? undefined : Math.max(1, timeoutMs - (Date.now() - started)))
    const who = await this.send('account/read', {}, budget(), signal)
    const read = account.safeParse(who)
    if (read.success && read.data.account == null && read.data.requiresOpenaiAuth === true)
      throw new RpcError(RPC.authRequired, 'Codex is not logged in')
    if (timeoutMs !== undefined && Date.now() - started >= timeoutMs) throw new RequestTimeout('account/rateLimitResetCredit/consume')
    const consumed = await this.send(
      'account/rateLimitResetCredit/consume',
      { idempotencyKey: parsedParams.data.idempotencyKey },
      budget(),
      signal,
    )
    const parsedOutcome = z.object({ outcome: z.enum(['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed']) }).safeParse(consumed)
    if (!parsedOutcome.success)
      throw new RpcError(RPC.internal, 'Codex answered account/rateLimitResetCredit/consume in a shape Latch does not read')
    const outcomeMap: Record<'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed', QuotaResetOutcome> = {
      reset: 'reset',
      nothingToReset: 'nothing-to-reset',
      noCredit: 'no-credit',
      alreadyRedeemed: 'already-redeemed',
    }
    const outcome = outcomeMap[parsedOutcome.data.outcome]
    const remaining = timeoutMs === undefined ? undefined : timeoutMs - (Date.now() - started)
    const limits =
      remaining === undefined || remaining > 0
        ? await this.send('account/rateLimits/read', {}, remaining, signal).catch(() => undefined)
        : undefined
    const report = limits ? codexQuota(limits, who, Date.now()) : undefined
    if (this.threadId && report) this.update({ sessionUpdate: QUOTA_UPDATE, ...report })
    return { outcome, ...(report ? { report } : {}) }
  }

  /** A thread's turns as the updates a session would have had: what the person said, Codex's replies and its calls. */
  private async replay(threadId: string, timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const answer = await this.send('thread/read', { threadId, includeTurns: true }, timeoutMs, signal).catch(notFound)
    const read = z.object({ thread }).safeParse(answer)
    if (!read.success) throw new RpcError(RPC.internal, 'Codex answered thread/read in a shape Latch does not read')
    let inputs = 0
    for (const turn of read.data.thread.turns ?? []) {
      const items = isRecord(turn) && Array.isArray(turn.items) ? turn.items.filter(isRecord) : []
      for (const item of items) {
        if (item.type === 'userMessage') {
          const said = (Array.isArray(item.content) ? item.content : [])
            .flatMap(part => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
            .join('\n')
          // Every item is a complete input, including consecutive ones after an interruption or without native IDs.
          if (said)
            this.emit(threadId, {
              sessionUpdate: 'user_message_chunk',
              messageId: `user-${++inputs}`,
              content: { type: 'text', text: said },
            })
        } else this.item(threadId, item, 'completed')
      }
    }
  }

  /**
   * Codex's threads, newest update first, in two queries merged by ID: the interactive sources Codex lists by default
   * (its terminal, editors and app-server clients, Latch among them, and the `atlas`/`chatgpt` ones a named `sourceKinds`
   * would leave out) and `codex exec` runs, which only a named `sourceKinds: ["exec"]` lists. Every provider's: Codex
   * lists only the process's provider's by default, so those started through Latch and those on the person's own login
   * both show. Fetch at most one page per source per call so the runtime controls the deadline and scan limit.
   */
  private async list(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const given = isRecord(params) && typeof params.cursor === 'string' ? params.cursor : undefined
    const previous = given === undefined ? undefined : this.threadList
    if (given !== previous?.cursor) throw new RpcError(RPC.invalidParams, 'Invalid cursor')
    this.threadList = undefined
    const [interactive, exec] = await Promise.all([
      this.threadPage('interactive', previous?.interactive, timeoutMs, signal),
      this.threadPage('exec', previous?.exec, timeoutMs, signal),
    ])
    const seen = previous?.seen ?? new Set<string>()
    const sessions: ThreadRow[] = []
    while (sessions.length < MAX_THREADS) {
      const a = interactive.rows.at(-1)
      const b = exec.rows.at(-1)
      // The next page of a depleted source may still precede the other source's newest remaining thread.
      if ((!a && interactive.cursor) || (!b && exec.cursor) || (!a && !b)) break
      const page = !b || (a && (a.updatedAt ?? '') >= (b.updatedAt ?? '')) ? interactive : exec
      const row = page.rows.pop()!
      if (seen.has(row.sessionId)) continue
      seen.add(row.sessionId)
      sessions.push(row)
    }
    if (!interactive.cursor && !exec.cursor && !interactive.rows.length && !exec.rows.length) return { sessions }
    const nextCursor = `latch-list:${++this.listSequence}`
    this.threadList = { cursor: nextCursor, interactive, exec, seen }
    return { sessions, nextCursor }
  }

  private async threadPage(
    kind: 'interactive' | 'exec',
    previous?: ThreadPage,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<ThreadPage> {
    if (previous && (previous.rows.length || !previous.cursor)) return previous
    const cursor = previous?.cursor
    const extra = kind === 'exec' ? { sourceKinds: ['exec'] } : {}
    const answer = await this.send(
      'thread/list',
      { ...(cursor ? { cursor } : {}), limit: MAX_THREADS, modelProviders: [], sortKey: 'updated_at', ...extra },
      timeoutMs,
      signal,
    ).catch((error: unknown) => {
      // Older Codex versions reject the initial exec query. Once it works, failures must not silently drop a page.
      if (kind === 'exec' && !cursor && error instanceof RpcError && error.code !== RPC.cancelled) return { data: [] }
      throw error
    })
    const page = listing.safeParse(answer)
    if (!page.success || page.data.data.length > MAX_THREADS || (cursor && cursor === page.data.nextCursor))
      throw new RpcError(RPC.internal, 'Codex answered thread/list in a shape Latch does not read')
    const rows = page.data.data
      .flatMap(row => {
        const parsed = thread.safeParse(row)
        if (!parsed.success || !parsed.data.cwd) return []
        const { id, cwd, name, preview, updatedAt } = parsed.data
        const title = (name || preview || '').trim()
        // Codex counts seconds since the epoch.
        const at = typeof updatedAt === 'number' ? new Date(updatedAt < 1e12 ? updatedAt * 1000 : updatedAt) : undefined
        return [
          {
            sessionId: id,
            cwd,
            ...(title ? { title: clip(title, 200) } : {}),
            ...(at && Number.isFinite(at.getTime()) ? { updatedAt: at.toISOString() } : {}),
          },
        ]
      })
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .reverse()
    return { rows, cursor: page.data.nextCursor ?? undefined }
  }

  /**
   * `session/delete`: Codex's own hard delete (`thread/delete`), which takes the thread's subagent threads with it, then
   * the pictures its image tool saved for each of them in Codex's home, through Codex's own file requests. Codex
   * refuses while another process writes the thread or a fork's history still refers to it; that refusal is the answer,
   * so the runtime can say what was left. A thread Codex no longer finds is already gone. Done once Codex's own read no
   * longer finds it.
   */
  private async deleteThread(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const id = isRecord(params) && typeof params.sessionId === 'string' ? params.sessionId : ''
    if (!THREAD_ID.test(id)) throw new RpcError(RPC.invalidParams, 'Invalid params')
    const limit = Math.min(timeoutMs ?? DELETE_MS, DELETE_MS)
    const children = await this.childThreads(id, limit)
    await this.send('thread/delete', { threadId: id }, limit, signal).catch((error: unknown) => {
      if (error instanceof RpcError && error.code !== RPC.cancelled && GONE.test(error.message)) return
      if (error instanceof RpcError && error.code !== RPC.cancelled)
        throw new LatchError(`Codex 没有删除它保存的会话：${clip(redactKnownSecrets(error.message), 300)}`, RPC.internal)
      throw error
    })
    for (const thread of [id, ...children]) await this.removePictures(thread, limit)
    const found = await this.send('thread/read', { threadId: id, includeTurns: false }, limit).then(
      () => true,
      () => false,
    )
    if (found) throw new LatchError('Codex 删除后仍能读到这个会话', RPC.internal)
    return {}
  }

  /** The subagent threads Codex lists under this one (one page): `thread/delete` removes them, and their pictures go too. */
  private async childThreads(threadId: string, timeoutMs: number): Promise<string[]> {
    const raw = await this.send('thread/list', { parentThreadId: threadId, limit: 64, modelProviders: [] }, timeoutMs).catch(
      () => undefined,
    )
    const read = listing.safeParse(raw)
    if (!read.success) return []
    return read.data.data.flatMap(row => {
      const child = codexTeamThread.safeParse(row)
      return child.success && child.data.parentThreadId === threadId && THREAD_ID.test(child.data.id) ? [child.data.id] : []
    })
  }

  /**
   * The pictures Codex's image tool saved for a thread, `<CODEX_HOME>/generated_images/<thread>/<call>.<ext>`, removed
   * through `fs/remove` one file at a time (never recursively), then the folder once it is empty. Only names in Codex's own
   * shape are removed; anything else stays, and so does the folder. Best effort: a Codex without these requests keeps them.
   */
  private async removePictures(threadId: string, timeoutMs: number): Promise<void> {
    if (!this.codexHome || !THREAD_ID.test(threadId)) return
    const folder = `${this.codexHome}/generated_images/${threadId}`
    const listed = await this.send('fs/readDirectory', { path: folder }, timeoutMs).catch(() => undefined)
    const entries = isRecord(listed) && Array.isArray(listed.entries) ? listed.entries.slice(0, 1000) : []
    for (const entry of entries) {
      if (!isRecord(entry) || entry.isFile !== true || typeof entry.fileName !== 'string' || !SAVED_IMAGE.test(entry.fileName)) continue
      await this.send('fs/remove', { path: `${folder}/${entry.fileName}`, recursive: false, force: true }, timeoutMs).catch(() => {})
    }
    if (entries.length) await this.send('fs/remove', { path: folder, recursive: false, force: true }, timeoutMs).catch(() => {})
  }

  private perModelOptions(): Array<{ model: string; options: unknown[] }> {
    if (this.route) return []
    const listed = codexOptions(
      {
        models: this.models.models,
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(this.tier ? { tier: this.tier } : {}),
      },
      true,
    )
    const byModel = new Map(listed.perModel.map(entry => [entry.model, entry.options]))
    return this.models.models
      .filter(entry => !entry.hidden)
      .slice(0, 32)
      .map(entry => ({
        model: entry.id,
        options: (byModel.get(entry.id) ?? []).map(option => ({ type: 'select', ...option })),
      }))
  }

  private options(): unknown[] {
    const listed = codexOptions(
      {
        models: this.models.models,
        ...(this.collaboration && this.model ? { collaboration: this.collaboration } : {}),
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(this.tier ? { tier: this.tier } : {}),
      },
      !this.route,
    ).options
    if (this.route?.setThinking && this.model) {
      const thinking = gatewayEffortOption(this.route.modelCapabilities?.[this.model]?.thinking, this.routeEffort)
      if (thinking) listed.push(thinking)
    }
    return [
      {
        type: 'select',
        id: CODEX_MODE_ID,
        category: 'mode',
        name: 'Mode',
        currentValue: this.mode,
        // A mode Codex's policy refuses stays in the list, greyed with why (`latch/unavailable`); it is never sent.
        options: Object.entries(MODES).map(([value, mode]) => {
          const refused = isMode(value) ? this.refused(value) : undefined
          return { value, name: mode.name, ...(refused ? { _meta: { [UNAVAILABLE_META]: refused } } : {}) }
        }),
      },
      ...listed.map(option => ({ type: 'select', ...option })),
    ]
  }

  /** Model, effort and mode are sent with every turn, so a change is held here and applies from the next one. */
  private setOption(params: unknown): unknown {
    const parsed = optionParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    const { configId, value } = parsed.data
    if (configId === CODEX_MODE_ID) {
      if (!isMode(value)) throw new RpcError(RPC.invalidParams, 'Unknown mode')
      const refused = this.refused(value)
      if (refused) throw new LatchError(`${refused}。`)
      this.mode = value
    } else if (configId === CODEX_COLLABORATION_ID) {
      if (!this.collaboration || !this.model || (value !== 'default' && value !== 'plan'))
        throw new LatchError('Codex 没有报告该协作模式。')
      this.collaboration = value
      this.collaborationPicked = true
    } else if (configId === CODEX_MODEL_ID) {
      if (!this.models.models.some(entry => entry.id === value) && value !== this.model)
        throw new RpcError(RPC.invalidParams, 'Codex does not offer this model')
      if (this.route?.setThinking) {
        this.routeEffort = undefined
      }
      this.model = value
      const entry = this.models.models.find(item => item.id === value)
      const efforts = entry?.supportedReasoningEfforts?.map(item => item.reasoningEffort) ?? []
      if (!efforts.length || (this.effort && !efforts.includes(this.effort))) this.effort = undefined
    } else if (configId === CODEX_TIER_ID) {
      const entry = this.route ? undefined : this.models.models.find(item => item.id === this.model)
      const offered = entry && speedOption(entry, this.tier)
      if (!offered?.options.some(item => item.value === value))
        throw new RpcError(RPC.invalidParams, 'Codex does not offer this speed for the model')
      this.tier = value
      this.tierPicked = true
    } else if (configId === CODEX_EFFORT_ID) {
      if (this.route?.setThinking) {
        if (!this.model) throw new RpcError(RPC.invalidParams, 'No selected gateway model')
        const effort = value === GATEWAY_DEFAULT_EFFORT ? null : value
        if (effort !== null && !this.route.modelCapabilities?.[this.model]?.thinking?.includes(effort))
          throw new LatchError('这个模型服务没有声明所请求的思考档位')
        this.routeEffort = effort ?? undefined
        this.effort = effort ?? undefined
      } else this.effort = value
    } else throw new RpcError(RPC.invalidParams, 'Unknown option')
    if (this.goal.active) this.followSettings()
    return { configOptions: this.options() }
  }

  /**
   * The tier a turn names: only once a person picked 速度, only on Codex's own login and only for a model that takes the
   * Fast tier. Otherwise the turn inherits the thread's tier, which is the person's own configuration.
   */
  private tierSetting(): { serviceTier?: string } {
    if (this.route || !this.tierPicked || !this.tier) return {}
    if (!fastTierOf(this.models.models.find(item => item.id === this.model))) return {}
    return { serviceTier: this.tier }
  }

  private assertSession(sessionId: string): void {
    if (!this.threadId || sessionId !== this.threadId) throw new RpcError(RPC.notFound, 'Session not found')
  }

  private input(blocks: z.infer<typeof promptParams>['prompt'], context?: PromptContext): unknown[] {
    const input: unknown[] = blocks.map(block => {
      if (block.type === 'text' && block.text !== undefined) return { type: 'text', text: block.text, text_elements: [] }
      if (block.type === 'image' && block.data && block.mimeType)
        return { type: 'image', url: `data:${block.mimeType};base64,${block.data}` }
      throw new RpcError(RPC.invalidParams, `Codex takes no ${clip(block.type, 64)} content here`)
    })
    const added = new Set<string>()
    for (const match of context?.userText?.matchAll(/(?:^|\s)(\$\S+)/gu) ?? []) {
      const invocation = match[1]!
      if (this.ambiguousSkills.has(invocation)) throw new LatchError('技能名称不唯一，请先在 Codex 中消除重复名称。')
      const skill = this.skillPaths.get(invocation)
      if (!skill || added.has(invocation)) continue
      added.add(invocation)
      input.push({ type: 'skill', name: skill.name, path: skill.path })
    }
    return input
  }

  private async prompt(params: unknown, timeoutMs?: number, context?: PromptContext): Promise<unknown> {
    const parsed = promptParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    const own = this.turn?.own && this.turn.own !== 'taken' ? this.turn : undefined
    if ((this.turn && !own) || this.openingTurn) throw new RpcError(RPC.internal, 'A turn is already running')
    const unlisted = this.listedFor !== this.threadId
    if (unlisted || own) {
      const opening = { cancelled: false }
      this.openingTurn = opening
      try {
        if (unlisted) await this.initialSkillRead
        // A message sent while Codex still ends a turn Latch did not take would join that turn.
        while (this.turn?.own && this.turn.own !== 'taken' && !opening.cancelled)
          await new Promise<void>(resolve => this.turnEnds.add(resolve))
      } finally {
        if (this.openingTurn === opening) this.openingTurn = undefined
      }
      if (this.stopping) throw new ConnectionStopping()
      this.assertSession(parsed.data.sessionId)
      if (opening.cancelled && this.turn) return { stopReason: 'cancelled' }
      if (this.turn) throw new RpcError(RPC.internal, 'A turn is already running')
      if (unlisted) {
        this.listedFor = this.threadId
        this.reportSkills()
      }
      if (opening.cancelled) return { stopReason: 'cancelled' }
    }
    const command = codexCommand(parsed.data.prompt)
    if (command && this.actsAtOnce(command)) return this.carryOut(command, timeoutMs)
    // A mode the policy refuses (on this model) never reaches Codex, which would refuse the turn; nothing is narrowed.
    const refused = this.refused(this.mode)
    if (refused) throw new LatchError(`${refused}，请在「权限」里换一档再发送。`)
    let blocks = parsed.data.prompt
    if (command) {
      this.assertRuns(command)
      if (command.name === 'plan') {
        this.collaborate('plan')
        if (!command.args) return { stopReason: 'end_turn' }
        blocks = blocks.map(block => (block.type === 'text' ? { ...block, text: command.args } : block))
      } else if (command.name === 'init') blocks = [{ type: 'text', text: INIT_PROMPT }]
    }
    const native = command && command.name !== 'plan' && command.name !== 'init' ? command : undefined
    const input = native ? [] : this.input(blocks, context)
    const { turn, done } = this.beginTurn({
      messageId: context?.messageId,
      ...(!native && this.marksTurns && context?.messageId ? { opener: context.steerDelivery } : {}),
      ...(native?.name === 'compact' ? { compact: true } : {}),
      ...(native?.name === 'review' ? { review: {} } : {}),
    })
    let answer: unknown
    try {
      // Changes selected during a run belong to its successor, never to the current tool loop's requests.
      this.routeThinking()
      if (native) {
        await this.runNative(native, turn, timeoutMs).catch(error => this.refuseUnsupported(native, error))
        return done
      }
      answer = await this.send(
        'turn/start',
        {
          threadId: this.threadId,
          input,
          // Codex keeps it on the turn's user message: a later fork finds the turn by Latch's message.
          ...(context?.messageId && this.marksTurns ? { clientUserMessageId: context.messageId } : {}),
          ...this.settings(),
        },
        timeoutMs,
      )
    } catch (error) {
      if (this.turn === turn) this.resetTurnState(turn)
      // A policy Latch could not read refused the settings: said as Codex's policy, the turn never started.
      if (error instanceof RpcError && /^invalid thread settings override\b/iu.test(error.message))
        throw new LatchError(`这台电脑的 Codex 管理策略不允许当前的权限档，这一轮没有开始：${clip(redactKnownSecrets(error.message), 300)}`)
      throw error
    }
    const read = started.safeParse(answer)
    if (!read.success) {
      if (this.turn === turn) this.resetTurnState(turn)
      throw new RpcError(RPC.internal, 'Codex answered turn/start in a shape Latch does not read')
    }
    // A completion may have arrived before this answer was read; it named the turn then.
    if (this.turn === turn) {
      turn.id ??= read.data.turn.id
      this.flushTeamItems(turn.id)
      if (turn.cancelled) this.stopTurn(turn)
    }
    return done
  }

  /** What a turn names besides its input. */
  private settings(): Record<string, unknown> {
    return {
      ...turnSettings(this.mode, this.cwd, this.folders),
      ...(this.collaborationPicked && this.collaboration && this.model
        ? {
            collaborationMode: {
              mode: this.collaboration,
              settings: { model: this.model, reasoning_effort: this.effort ?? null, developer_instructions: null },
            },
          }
        : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      ...this.tierSetting(),
      summary: 'auto',
    }
  }

  private routeThinking(): void {
    if (this.route?.setThinking && this.model) this.route.setThinking(this.model, this.routeEffort ?? null)
  }

  private beginTurn(fields: Partial<Turn>): { turn: Turn; done: Promise<unknown> } {
    let turn!: Turn
    const done = new Promise<unknown>((resolve, reject) => {
      turn = {
        resolve,
        reject,
        began: Date.now(),
        settings: JSON.stringify(this.settings()),
        cancelled: false,
        checkingMembers: 0,
        acting: 0,
        commands: new Set(),
        threads: new Set(),
        ...fields,
      }
    })
    done.catch(() => {})
    this.teamItems.clear()
    this.teamTurnGeneration++
    this.turn = turn
    if (!turn.own) this.notices.turnBegan()
    return { turn, done }
  }

  /**
   * Codex went on with its goal while no prompt of Latch's runs. Latch takes the turn or it is stopped, the goal first; a
   * turn Codex will not end takes the process with it, since nobody can see what it does.
   */
  private beginOwnTurn(id: string): void {
    const thread = this.threadId
    if (!thread) return
    const { turn, done } = this.beginTurn({ id, own: 'asked' })
    this.routeThinking()
    void Promise.resolve(this.goal.active && this.handlers.ownTurn?.(thread, { cause: 'goal', done }))
      .catch(() => false)
      .then(taken => {
        if (this.turn !== turn) return
        if (taken) {
          turn.own = 'taken'
          this.notices.turnBegan()
          return
        }
        turn.own = 'refused'
        turn.cancelled = true
        this.stopTurn(turn)
        setTimeout(() => {
          if (this.turn === turn) void this.process.stop('kill', stopLimits.commandMs)
        }, stopLimits.unaskedMs).unref()
      })
  }

  /** The next of the turns Codex runs for its goal, in the run that is already open. */
  private continueTurn(turn: Turn, id: string): void {
    this.previousNativeTurnId = turn.id
    turn.continued = turn.id
    clearTimeout(turn.nextTurn)
    clearTimeout(turn.systemError)
    turn.id = id
    turn.settings = JSON.stringify(this.settings())
    for (const key of [
      'nextTurn',
      'goalOver',
      'review',
      'interrupted',
      'rootResult',
      'error',
      'call',
      'delegated',
      'endingCommands',
      'listed',
      'systemError',
      'systemErrorSeen',
      'systemFailure',
      'retried',
    ] as const)
      delete turn[key]
    this.routeThinking()
    this.flushTeamItems(id)
    if (turn.cancelled) this.stopTurn(turn)
  }

  /** The goal was reported with another state: a run that waited for its next turn may be over. */
  private goalChanged(): void {
    const goal = this.goal.shown
    if (goal !== undefined) this.update({ sessionUpdate: GOAL_UPDATE, goal })
    if (this.turn && !this.goal.active) this.finishWhenSettled(this.turn)
  }

  private say(notice: CodexNotice): void {
    if (this.turn?.own !== 'refused') this.update({ sessionUpdate: 'notice', ...notice })
  }

  private collaborate(mode: 'plan' | 'default'): void {
    this.collaboration = mode
    this.collaborationPicked = true
    this.update({ sessionUpdate: 'config_option_update', configOptions: this.options() })
  }

  /** The turns a goal goes on with run on the thread's own settings: a change reaches them, or the goal rests. */
  private followSettings(): void {
    const thread = this.threadId
    if (!thread) return
    void this.send('thread/settings/update', { threadId: thread, ...this.settings() }, stopLimits.commandMs).catch(() =>
      this.goal.pause(thread),
    )
  }

  /** Whether a command acts by itself, in a running turn as well as between turns. */
  private actsAtOnce({ name, args }: CodexCommand): boolean {
    return name === 'goal' ? args === '' || args === 'pause' || args === 'clear' : RUNNING_COMMANDS.has(name)
  }

  private async carryOut(command: CodexCommand, timeoutMs?: number): Promise<unknown> {
    const opening = { cancelled: false }
    this.openingTurn = opening
    try {
      const notice = await this.act(command, timeoutMs).catch(error => this.refuseUnsupported(command, error))
      if (notice) this.say(notice)
    } finally {
      if (this.openingTurn === opening) this.openingTurn = undefined
    }
    return { stopReason: opening.cancelled ? 'cancelled' : 'end_turn' }
  }

  /** Runs it and gives the line it answers with, where the session does not show what it did. */
  private async act({ name, args }: CodexCommand, timeoutMs?: number): Promise<CodexNotice | undefined> {
    const threadId = this.threadId!
    switch (name) {
      case 'goal': {
        const status = this.goal.status
        if (args === 'pause' && status) {
          if (status !== 'active') return { severity: 'info', ...this.goal.line }
          await this.goal.pause(threadId)
          if (this.goal.active) throw new LatchError('Codex 没有暂停目标。', RPC.internal)
          return undefined
        }
        if (args === 'clear' && status) {
          await this.goal.clear(threadId)
          return undefined
        }
        await this.goal.check(threadId)
        return { severity: 'info', ...this.goal.line }
      }
      case 'rename': {
        if (!args) throw new LatchError('请在 /rename 后写上新名称。')
        const title = clip(args.replace(/\s+/gu, ' '), 200)
        await this.send('thread/name/set', { threadId, name: title }, timeoutMs)
        // Codex reports the name behind its answer, when the turn that renamed may be over.
        this.update({ sessionUpdate: 'session_info_update', title })
        return undefined
      }
      case 'ps':
        return terminalsLine(await this.send('thread/backgroundTerminals/list', { threadId, limit: 100 }, timeoutMs))
      case 'stop': {
        const running = terminalCommands(await this.send('thread/backgroundTerminals/list', { threadId, limit: 100 }, timeoutMs)).length
        if (!running) return { severity: 'info', title: '没有后台命令' }
        await this.send('thread/backgroundTerminals/clean', { threadId }, timeoutMs)
        return { severity: 'info', title: `已结束 ${running} 个后台命令` }
      }
      default:
        return undefined
    }
  }

  private refuseUnsupported({ name }: CodexCommand, error: unknown): never {
    throw unsupported(error) ? new LatchError(`这个 Codex 不支持 /${name}。`) : error
  }

  /** Refuses a command that cannot run as the session stands, before anything of it starts. */
  private assertRuns({ name, args }: CodexCommand): void {
    const refuse = (why: string) => new LatchError(why)
    if (name === 'plan' && (!this.collaboration || !this.model)) throw refuse('这个 Codex 没有规划模式。')
    if (name === 'review' && MODES[this.mode].sandbox !== 'read-only')
      throw refuse(`Codex 审阅时不会询问，只能在「${MODES['read-only'].name}」权限下运行。请在「权限」里换过去再发送。`)
    if (name !== 'goal') return
    if (this.collaboration === 'plan') throw refuse('规划模式下 Codex 不推进目标。请先关闭规划模式。')
    if (args === 'edit') throw refuse('请在 /goal 后写上新的目标。')
    if ([...args].length > OBJECTIVE_LIMIT) throw refuse(`目标最多 ${OBJECTIVE_LIMIT} 字。`)
    if (args === 'resume' && !this.goal.status) throw refuse('没有目标可以继续。')
  }

  /** A command Codex runs as a turn, or turns, of its own, which take no settings: they are matched first. */
  private async runNative(command: CodexCommand, turn: Turn, timeoutMs?: number): Promise<void> {
    const threadId = this.threadId!
    await this.assertCommandContext(command.name, timeoutMs)
    if (this.turn !== turn) return
    // A cancellation while reading settings never starts a native operation.
    if (turn.cancelled) return this.finish(turn, () => turn.resolve({ stopReason: 'cancelled' }))
    if (command.name === 'compact') {
      await this.send('thread/compact/start', { threadId }, timeoutMs)
      return
    }
    if (command.name === 'review') {
      const target = command.args ? { type: 'custom', instructions: command.args } : { type: 'uncommittedChanges' }
      const answer = await this.send('review/start', { threadId, target }, timeoutMs, undefined, result => {
        const read = started.safeParse(result)
        if (read.success && this.turn === turn) turn.id ??= read.data.turn.id
      })
      if (!started.safeParse(answer).success) throw new RpcError(RPC.internal, 'Codex answered review/start in a shape Latch does not read')
      return
    }
    if (command.args === 'resume') await this.goal.resume(threadId)
    else await this.goal.begin(threadId, command.args)
    if (this.turn !== turn) return
    // The run waits for the turn the goal begins as it does between two of them.
    if (!turn.id) this.settle('completed', null)
    else if (turn.cancelled) this.stopTurn(turn)
  }

  /**
   * Native operations have no per-turn overrides. Rejoining only reads the loaded thread's effective context. A goal rests
   * first, as rejoining a thread would set it going; `/compact` leaves what a turn applied as it is, the others apply it.
   */
  private async assertCommandContext(command: string, timeoutMs?: number): Promise<void> {
    const threadId = this.threadId!
    await this.goal.rest(threadId)
    if (command !== 'compact')
      await this.send('thread/settings/update', { threadId, ...this.settings() }, timeoutMs).catch((error: unknown) => {
        if (!unsupported(error)) throw error
      })
    const answer = await this.send('thread/resume', { threadId, excludeTurns: true }, timeoutMs).catch((error: unknown) => {
      // A thread is on record from its first message on. Before it, what Codex said when it opened and since stands.
      if (error instanceof RpcError && NOT_FOUND.test(error.message)) return undefined
      throw error
    })
    if (answer === undefined) {
      if (await this.appliedMatches()) return
    } else if (isRecord(answer) && isRecord(answer.thread) && answer.thread.id === threadId && this.matches(openedContext(answer))) return
    throw new LatchError(
      command === 'compact'
        ? 'Codex 当前上下文的模型、思考或权限与选择不一致。请先发送普通消息应用设置，再运行 /compact。'
        : `Codex 当前的模型、思考或权限与选择不一致，没有运行 /${command}。`,
    )
  }

  private matches(actual: CodexContext | undefined): boolean {
    const expected = turnSettings(this.mode, this.cwd, this.folders)
    return (
      actual !== undefined
      && actual.cwd === this.cwd
      && typeof actual.model === 'string'
      && actual.model === this.model
      && actual.effort !== undefined
      && actual.profile == null
      // None is chosen after a change of model: the thread's own then stands.
      && (this.effort === undefined || actual.effort === this.effort)
      && actual.approvalPolicy === expected.approvalPolicy
      && actual.reviewer === expected.approvalsReviewer
      && isDeepStrictEqual(actual.sandbox, expected.sandboxPolicy)
    )
  }

  /** `thread/settings/updated` follows the answer to the update it reports. */
  private async appliedMatches(): Promise<boolean> {
    for (const until = Date.now() + stopLimits.commandMs; !this.matches(this.applied);) {
      const left = until - Date.now()
      if (left <= 0 || this.stopping) return false
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          this.appliedWaits.delete(done)
          resolve()
        }
        const timer = setTimeout(done, left)
        this.appliedWaits.add(done)
      })
    }
    return true
  }

  private async setTitle(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const parsed = titleParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    await this.send('thread/name/set', { threadId: this.threadId, name: parsed.data.title }, timeoutMs, signal)
    return {}
  }

  private async steer(
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
    context?: PromptContext,
  ): Promise<unknown> {
    const parsed = promptParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    const command = codexCommand(parsed.data.prompt)
    const turn = this.turn
    const injected = { outcome: 'injected' }
    if (command) {
      if (!turn || turn.cancelled || !this.actsAtOnce(command)) return { outcome: 'promptRequired' }
      turn.acting++
      try {
        const notice = await this.act(command, timeoutMs).catch(error => this.refuseUnsupported(command, error))
        onResult?.(injected)
        if (notice) this.say(notice)
      } finally {
        turn.acting--
        this.finishWhenSettled(turn)
      }
      return injected
    }
    if (!turn?.id || turn.cancelled || turn.rootResult || turn.compact || turn.review) return { outcome: 'promptRequired' }
    if (turn.settings !== JSON.stringify(this.settings())) return { outcome: 'promptRequired' }
    const input = this.input(parsed.data.prompt, context)
    // Codex reads a skill only at the start of a turn.
    if (input.some(part => isRecord(part) && part.type === 'skill')) return { outcome: 'promptRequired' }
    const report = this.marksTurns && turn.marked !== false ? context?.steerDelivery : undefined
    const messageId = report && context?.messageId
    if (messageId) {
      ;(turn.additions ??= new Map()).set(messageId, report)
      report('pending')
    }
    try {
      await this.send(
        'turn/steer',
        { threadId: this.threadId, expectedTurnId: turn.id, input, ...(messageId ? { clientUserMessageId: messageId } : {}) },
        timeoutMs,
        signal,
        onResult ? () => onResult(injected) : undefined,
      )
    } catch (error) {
      if (messageId) turn.additions?.delete(messageId)
      // Only turn-ended / turn-mismatch refusals become the next prompt; auth, unsupported, or input errors stay errors.
      if (
        error instanceof RpcError
        && (error.code === RPC.invalidRequest || error.code === RPC.invalidParams)
        && STEER_TURN_ENDED.test(error.message)
      )
        return { outcome: 'promptRequired' }
      throw error
    }
    return injected
  }

  /** The turn is over for Codex: its answer, kept back while a command a stop left running has not ended. */
  private settle(status: unknown, error: unknown): void {
    const turn = this.turn
    if (!turn || turn.rootResult) return
    turn.rootResult = { status, error }
    if (turn.cancelled || status === 'interrupted') {
      // Codex drops what it had not put before the model yet, the turn's own message among it.
      if (turn.marked === undefined) turn.opener?.('not-delivered')
      for (const delivery of turn.additions?.values() ?? []) delivery('not-delivered')
    }
    for (const id of turn.compactions ?? [])
      this.update({
        sessionUpdate: 'compaction_update',
        compactionId: id,
        // Only a dedicated manual compaction owns the whole turn's outcome.
        status: !turn.compact
          ? 'unknown'
          : turn.cancelled || status === 'interrupted'
            ? 'cancelled'
            : status === 'completed'
              ? 'completed'
              : 'failed',
        ...(isRecord(error) && typeof error.message === 'string' ? { error: error.message } : {}),
      })
    // Of a turn that failed or was stopped, the reply it broke off in says so itself.
    if (status === 'completed' && [...this.writing.values()].some(entry => entry.broken && entry.kind !== 'thought'))
      this.update({ sessionUpdate: 'notice', severity: 'warning', title: '有一段回复没有写完' })
    this.writing.clear()
    for (const id of turn.sleeps ?? []) this.update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'cancelled' })
    if (this.team?.hasActiveMember()) turn.delegated = true
    if (status === 'completed' && (turn.delegated || turn.checkingMembers))
      this.update({ sessionUpdate: 'latch/codex-team-root-completed' })
    if (turn.cancelled) this.stopTurn(turn)
    else this.finishWhenSettled(turn)
  }

  private finishWhenSettled(turn: Turn): void {
    const root = turn.rootResult
    // A picture still being read is shown in this turn, not dropped after it.
    if (this.turn !== turn || !root || turn.checkingMembers || turn.imageReads || turn.pausing || turn.acting) return
    for (const { threadId, turnId } of this.team?.activeMembers() ?? []) {
      turn.delegated = true
      if (turn.memberInterruptions?.get(threadId) !== turnId) return
    }
    const stopping = turn.cancelled || root.status === 'interrupted' || Boolean(turn.memberInterruptions?.size)
    if (turn.commands.size && stopping) {
      if (!turn.endingCommands) {
        turn.endingCommands = true
        void this.endCommands(turn)
      }
      return
    }
    // In plan mode Codex leaves a goal where it is.
    if (this.goal.active && this.collaboration !== 'plan' && root.status === 'completed' && !stopping && !turn.goalOver) {
      turn.nextTurn ??= setTimeout(() => {
        turn.nextTurn = undefined
        const thread = this.threadId
        if (!turn.id && !turn.renewed && thread) {
          turn.renewed = true
          this.goal.renew(thread).then(
            () => this.finishWhenSettled(turn),
            error => {
              if (this.turn === turn) this.finish(turn, () => turn.reject(error as Error))
            },
          )
          return
        }
        turn.goalOver = true
        this.finishWhenSettled(turn)
      }, stopLimits.goalMs)
      return
    }
    if (turn.commands.size && !Array.isArray(turn.listed)) {
      if (!turn.listed) {
        turn.listed = 'asked'
        void this.left.list([...(this.threadId ? [this.threadId] : []), ...turn.threads], stopLimits.commandMs).then(listed => {
          // Codex may have gone on with the turn meanwhile; its next end asks again.
          if (!turn.listed) return
          turn.listed = [...listed.values()].flat()
          this.finishWhenSettled(turn)
        })
      }
      return
    }
    const usage = turn.usage ? { usage: turn.usage } : {}
    this.finish(turn, () => {
      if (turn.systemFailure && !turn.cancelled) this.answer(turn, 'failed', turn.systemFailure)
      else if (root.status === 'interrupted' || (turn.cancelled && root.status !== 'failed'))
        turn.resolve({ stopReason: 'cancelled', ...usage })
      else this.answer(turn, root.status, root.error)
    })
  }

  private resetTurnState(turn: Turn): void {
    clearTimeout(turn.systemError)
    turn.systemError = undefined
    clearTimeout(turn.idle)
    clearTimeout(turn.nextTurn)
    turn.nextTurn = undefined
    if (this.turn === turn) this.turn = undefined
    this.notices.turnEnded()
    this.progressed.clear()
    this.teamItems.clear()
    this.streamed.clear()
    this.startedItems.clear()
    this.progressItems.clear()
    this.summaryPart.clear()
    this.completedMessages.clear()
    for (const key of [...this.output.keys()]) if (!this.left.has(key)) this.output.delete(key)
    this.answered.clear()
    this.allowed.clear()
    this.notRun.clear()
    this.mcpCalls.clear()
    this.denied.clear()
  }

  private clearThreadState(threadId: string): void {
    const prefix = `[${JSON.stringify(threadId)},`
    for (const key of [...this.output.keys()]) if (key.startsWith(prefix) && !this.left.has(key)) this.output.delete(key)
    for (const key of [...this.startedItems]) if (key.startsWith(prefix)) this.startedItems.delete(key)
    for (const key of [...this.answered]) if (key.startsWith(prefix)) this.answered.delete(key)
    for (const key of [...this.allowed]) if (key.startsWith(prefix)) this.allowed.delete(key)
    for (const key of [...this.notRun]) if (key.startsWith(prefix)) this.notRun.delete(key)
    for (const key of [...this.denied.keys()]) if (key.startsWith(prefix)) this.denied.delete(key)
    for (const [key, call] of [...this.mcpCalls]) if (call.thread === threadId) this.mcpCalls.delete(key)
  }

  private finish(turn: Turn, answer: () => void): void {
    // A turn Latch is ending by force ends with the process (`onClosed`), interrupted, whatever settled meanwhile.
    if (this.turn !== turn || this.process.killing) return
    if (!turn.commands.size && turn.memberInterruptions)
      for (const [child, childTurnId] of turn.memberInterruptions) this.team?.finish(child, childTurnId, 'interrupted')
    if (turn.id !== undefined) this.previousNativeTurnId = turn.id
    const listed = Array.isArray(turn.listed) ? turn.listed : []
    this.left.keep(
      listed.map(command => [commandKey(command.thread, command.itemId), command] as const).filter(([key]) => turn.commands.has(key)),
    )
    this.resetTurnState(turn)
    answer()
    this.releaseWaits()
  }

  private releaseWaits(): void {
    for (const release of this.turnEnds) release()
    this.turnEnds.clear()
  }

  /** A command of the turn ended; a stopped turn that waited only on it is answered now. */
  private commandEnded(id: string): void {
    this.left.ended(id)
    const turn = this.turn
    if (!turn?.commands.delete(id)) return
    this.finishWhenSettled(turn)
  }

  /**
   * Codex answers a stop once its turn is interrupted, but a command it started keeps running (an allowed one outside
   * the sandbox among them). The stop is answered only once each has ended: Latch asks Codex to end the ones it lists
   * for the session's thread and its subagents', then ends any it still runs itself, by the process Codex named, while
   * that is still one of this process's and leads its own group, and answers once each group is gone. Anything less
   * (the process list unreadable, a process that is not this one's, a group whose leader exited) is left to the
   * runtime's cancel limit, which ends the whole process and what it started; a turn Codex interrupted with no stop of
   * Latch's has no such limit, so it gets one of its own (`unaskedMs`).
   */
  private async endCommands(turn: Turn): Promise<void> {
    const pids = new Map<string, number>()
    const threads = this.threadId ? [this.threadId, ...turn.threads] : []
    // An older Codex without the request: the command is found below or left to the limit.
    const listed = await this.left.list(threads, stopLimits.commandMs)
    for (const { thread, itemId, processId, osPid } of [...listed.values()].flat()) {
      const key = commandKey(thread, itemId)
      if (!turn.commands.has(key)) continue
      if (osPid) pids.set(key, osPid)
      await this.send('thread/backgroundTerminals/terminate', { threadId: thread, processId }, stopLimits.commandMs).catch(() => {})
    }
    if (await this.ended(turn, stopLimits.commandMs)) return
    const leader = this.process.pid
    if (await this.neverRan(turn, threads, listed)) return
    const below = leader === undefined ? undefined : await descendants(leader)
    if (this.turn !== turn || this.process.stopping) return
    if (below) {
      let all = true
      const ended = new Map<string, number>()
      for (const id of turn.commands) {
        const pid = pids.get(id)
        const group = pid === undefined ? undefined : below.get(pid)
        if (pid === undefined || group === undefined) {
          all = false
          continue
        }
        killProcess(pid, group)
        // Only a command that leads its own group can be seen to be gone with everything it started.
        if (group === pid) ended.set(id, pid)
        else all = false
      }
      if (await this.ended(turn, stopLimits.commandMs)) return
      // Each command Latch ended is gone with its group, though Codex never said how it went: its result is unknown.
      if (all && [...ended.values()].every(pid => !groupAlive(pid))) {
        for (const id of ended.keys()) turn.commands.delete(id)
        this.finishWhenSettled(turn)
        if (this.turn !== turn) return
      }
    }
    if (turn.cancelled || (await this.ended(turn, stopLimits.unaskedMs)) || turn.cancelled) return
    // An interrupted notification alone cannot end a command. Without a runtime cancel timer, stop the process here
    // so the runtime records an interrupted turn and unknown tool results instead of claiming a completed stop.
    if (this.turn === turn) await this.process.stop('kill', stopLimits.commandMs)
  }

  /**
   * Codex can report a command begun that it then never ran. One absent from two lists in a row, while nothing that
   * began since the turn runs in a group of its own below Codex, holds up no stop. Whether the turn was answered by it.
   */
  private async neverRan(turn: Turn, threads: string[], before: Map<string, RunningCommand[]>): Promise<boolean> {
    const lists = [before, await this.left.list(threads, stopLimits.commandMs)]
    const groups = this.process.pid === undefined ? undefined : await groupsSince(this.process.pid, turn.began)
    if (this.turn === turn && groups?.length === 0 && lists.every(list => list.size === threads.length)) {
      const running = new Set(lists.flatMap(list => [...list.values()].flat()).map(command => commandKey(command.thread, command.itemId)))
      for (const id of turn.commands) if (!running.has(id)) turn.commands.delete(id)
      this.finishWhenSettled(turn)
    }
    return this.turn !== turn
  }

  /** Whether the stopped turn was answered within `ms`. */
  private async ended(turn: Turn, ms: number): Promise<boolean> {
    for (const until = Date.now() + ms; Date.now() < until;) {
      if (this.turn !== turn) return true
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return this.turn !== turn
  }

  private answer(turn: Turn, status: unknown, error: unknown): void {
    const usage = turn.usage ? { usage: turn.usage } : {}
    if (status === 'failed') {
      // Codex's own word for a login the service no longer takes: the session asks for a login, as ACP's refusal does.
      if (isRecord(error) && error.codexErrorInfo === 'unauthorized')
        return turn.reject(new RpcError(RPC.authRequired, 'Codex is not logged in'))
      return turn.reject(turnError(isRecord(error) && typeof error.message === 'string' ? error : (turn.error ?? {}), turn.retried))
    }
    turn.resolve({ stopReason: 'end_turn', ...usage })
  }

  /** `earlier`: of a command that an earlier turn left, whatever turn runs now. */
  private emit(sessionId: string, update: Record<string, unknown> & { sessionUpdate: string }, earlier = false): void {
    if (this.turn?.own === 'refused' && !earlier && saysOfTurn(sessionId, 'session/update', { sessionId, update })) return
    try {
      this.handlers.notification('session/update', { sessionId, update })
    } catch {
      this.process.noise++
    }
  }

  private update(update: Record<string, unknown> & { sessionUpdate: string }, earlier = false): void {
    if (this.threadId) this.emit(this.threadId, update, earlier)
  }

  /** An item is being written: what a lost connection left unfinished of its kind gives way to it. */
  private writes(id: string, kind: Writing): void {
    if (this.writing.has(id)) return
    for (const [other, entry] of this.writing) {
      if (!entry.broken || entry.kind !== kind) continue
      this.writing.delete(other)
      this.update({ sessionUpdate: MESSAGE_REPLACED_UPDATE, messageId: other, [kind === 'thought' ? 'thought' : 'text']: '' })
    }
    this.writing.set(id, { kind })
  }

  /**
   * More of a running command's row: a piece of its output, or what the model typed into it (`typed`), under the output.
   * `held`: what was printed while the thread's parentage was being checked, in place of a delta.
   */
  private commandOutput(params: Record<string, unknown>, child?: string, held?: CommandOutput, typed?: string): void {
    const delta = typed === undefined ? params.delta : ''
    if (typeof delta !== 'string' || typeof params.itemId !== 'string') return
    const toolCallId = clip(params.itemId, 512)
    const call = commandKey(child ?? this.threadId, toolCallId)
    const previous = this.output.get(call)
    const turnId = typeof params.turnId === 'string' ? params.turnId : undefined
    const activeChild = child !== undefined && this.team?.hasActiveMember(child) === true
    const left = this.left.has(call)
    if ((!this.turn && !activeChild && !left) || previous?.phase === 'settled' || ((child || typed) && !previous)) return
    const current = child ? previous?.turnId : this.turn?.id
    if (!left && turnId && (turnId === this.previousNativeTurnId || (current && turnId !== current))) return
    const hasOutput = previous?.hasOutput || delta.length > 0 ? (true as const) : undefined
    const printed = held ?? commandOutput(delta, previous?.printed)
    const entries = typed ? [...(previous?.typed ?? []), typed].slice(-TYPED) : previous?.typed
    // Cut as one text with the output, so that what is left out of a long one is counted once.
    const gap = !printed.shown || printed.shown.endsWith('\n') ? '' : '\n'
    const shown = entries
      ? appendOutput(printed.kept, `${redactKnownSecrets(printed.open)}${gap}${entries.join('\n')}`).text
      : printed.shown
    this.output.set(call, {
      printed,
      ...(entries ? { typed: entries } : {}),
      turnId: previous?.turnId ?? turnId,
      phase: previous?.phase ?? 'delta',
      ...(hasOutput ? { hasOutput } : {}),
    })
    this.update(
      this.marked(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: shown } }],
        },
        child,
      ),
      left,
    )
  }

  /** Codex reports it with the command's own item, after what the command printed in answer. */
  private commandTyped(params: Record<string, unknown>, child?: string): void {
    const typed = typedText(params.stdin)
    if (typed) this.commandOutput(params, child, undefined, typed)
  }

  /** A subagent's update or ask, marked so that the runtime shows it as the subagent's (`profiles/codex.ts`). */
  private marked<T extends Record<string, unknown>>(value: T, child: string | undefined): T {
    if (!child || !this.threadId) return value
    const meta = isRecord(value._meta) ? value._meta : {}
    return { ...value, _meta: { ...meta, [CODEX_CHILD_META]: { id: child, parentID: this.team?.parentOf(child) ?? this.threadId } } }
  }

  /** What an MCP server says of a running call, on the call's row until its result. */
  private mcpProgress(params: Record<string, unknown>, child?: string): void {
    const message = typeof params.message === 'string' ? params.message.trim() : ''
    const id = typeof params.itemId === 'string' ? clip(params.itemId, 512) : ''
    const call = commandKey(child ?? this.threadId, id)
    if (!message || !this.startedItems.has(call)) return
    this.progressed.add(call)
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: clip(redactKnownSecrets(message), 2_000) } }],
    }
    this.update(this.marked(update, child))
  }

  /**
   * One of Codex's items as ACP tool calls: started, or completed (with what it produced). Messages are text; a
   * subagent's (`child`) are left out, its calls shown as its. A command is pending until it is seen running or a person
   * allows it: one Codex refuses first (its review model, its rules) never ran, and its refusal says so
   * (`latch/codexDenied`). Every command started in a turn is waited for when the turn is stopped (`endCommands`).
   */
  private item(
    sessionId: string,
    item: Record<string, unknown>,
    phase: 'started' | 'completed',
    child?: string,
    mcp?: McpCall,
    nativeTurn?: unknown,
  ): void {
    const id = typeof item.id === 'string' ? clip(item.id, 512) : undefined
    if (!id) return
    const done = phase === 'completed'
    const call = commandKey(child ?? sessionId, id)
    const left = this.left.has(call)
    const emit = (update: Record<string, unknown> & { sessionUpdate: string }) => this.emit(sessionId, this.marked(update, child), left)
    if (!child && this.turn && !done && !TEXT_ITEMS.has(String(item.type))) {
      const isToolItem = item.type !== 'contextCompaction'
      this.turn.call = {
        ...this.turn.call,
        ms: this.turn.call?.ms ?? 0,
        tool: true,
        ...(isToolItem ? { tools: (this.turn.call?.tools ?? 0) + 1 } : {}),
      }
    }
    switch (item.type) {
      case 'contextCompaction': {
        if (child || !this.turn) return
        const compactionId = clip(id, 256)
        this.turn.compactions ??= new Set()
        this.turn.compactions.add(compactionId)
        // Manual compaction is one operation: its turn, not its item's lifecycle, supplies the outcome.
        if (!done || !this.turn.compact)
          emit({ sessionUpdate: 'compaction_update', compactionId, status: done ? 'completed' : 'in_progress' })
        if (done && !this.turn.compact) this.turn.compactions.delete(compactionId)
        return
      }
      case 'userMessage': {
        const turn = this.turn
        if (child || !turn || nativeTurn !== turn.id) return
        const added = turn.additions?.get(String(item.clientId))
        if (added) {
          turn.additions!.delete(String(item.clientId))
          added('consumed')
        } else turn.marked ??= item.clientId === turn.messageId
        return
      }
      case 'plan': {
        if (!done || child || typeof item.text !== 'string' || !item.text.trim() || id.length > 200) return
        if (!this.turn?.id || nativeTurn !== this.turn.id || this.completedMessages.has(id)) return
        this.completedMessages.add(id)
        this.writes(id, 'plan')
        this.writing.delete(id)
        if (!this.streamed.has(id))
          emit({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text: item.text } })
        // Codex explicitly permits the final Markdown to differ from concatenated deltas.
        emit({ sessionUpdate: 'latch/codex-message-completed', messageId: id, phase: 'commentary', text: item.text, proposedPlan: true })
        return
      }
      case 'agentMessage':
      case 'reasoning': {
        // Codex answers a stopped review with a request to run it again.
        if (!child && this.turn?.review && this.turn.cancelled) return
        if (!child && item.type === 'agentMessage' && this.turn?.id && nativeTurn === this.turn.id) {
          if (this.completedMessages.has(id)) return
          if (done) this.completedMessages.add(id)
        }
        // Codex's own times for the item: how long its output streamed, for the turn's speed.
        if (done && !child && this.turn && typeof item.startedAtMs === 'number' && typeof item.completedAtMs === 'number') {
          const ms = item.completedAtMs - item.startedAtMs
          if (Number.isFinite(ms) && ms > 0 && ms < 86_400_000) this.turn.call = { ...this.turn.call, ms: (this.turn.call?.ms ?? 0) + ms }
        }
        if (child) return
        const progress = item.phase === 'commentary' || item.phase === 'partial_answer' ? item.phase : undefined
        if (!done) {
          if (item.type === 'agentMessage' && progress && this.turn && nativeTurn === this.turn.id) this.progressItems.set(id, progress)
          return
        }
        const questions =
          item.type === 'agentMessage' && this.turn?.id && nativeTurn === this.turn.id && item.questions && !privateQuestion(item)
            ? suggestedQuestions.safeParse(item.questions).data
            : undefined
        const text =
          item.type === 'agentMessage'
            ? typeof item.text === 'string' && item.text.trim()
              ? item.text
              : (questions?.map(question => question.title).join('\n') ?? '')
            : // Each part of a summary is a section of its own: a title line and what was thought under it.
              (Array.isArray(item.summary) ? item.summary : []).filter(part => typeof part === 'string').join('\n\n')
        if (text) this.writes(id, item.type === 'agentMessage' ? 'text' : 'thought')
        this.writing.delete(id)
        if (text && !this.streamed.has(id))
          emit({
            sessionUpdate: item.type === 'agentMessage' ? 'agent_message_chunk' : 'agent_thought_chunk',
            messageId: id,
            content: { type: 'text', text },
          })
        if (item.type === 'agentMessage' && this.turn?.id && nativeTurn === this.turn.id) {
          const reported = progress ?? this.progressItems.get(id) ?? (item.phase === 'final_answer' ? 'final_answer' : 'unknown')
          this.progressItems.delete(id)
          emit({
            sessionUpdate: 'latch/codex-message-completed',
            messageId: id,
            phase: questions || item.delivery === 'async' ? 'commentary' : reported,
            text,
            ...(questions ? { questions } : {}),
          })
        }
        return
      }
      case 'commandExecution': {
        const turnId = typeof nativeTurn === 'string' ? nativeTurn : undefined
        const cached = this.output.get(call)
        const sameTurn = !cached?.turnId || !turnId || cached.turnId === turnId
        if (done && !sameTurn) return
        const prior = sameTurn ? cached : undefined
        if (!done && prior?.phase === 'settled') return
        const command = typeof item.command === 'string' ? item.command : 'command'
        const actions = commandActions(item.commandActions)
        if (!done && item.status === 'inProgress' && !this.notRun.has(call)) this.turn?.commands.add(call)
        if (child) this.turn?.threads.add(child)
        if (!done || ((!prior || prior.phase === 'delta') && !left))
          emit({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: clip(command, 500),
            kind: 'execute',
            status: prior?.phase === 'delta' || this.allowed.has(call) ? 'in_progress' : 'pending',
            rawInput: { command, ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}) },
            ...(actions ? { actions } : {}),
          })
        if (!done) {
          this.output.set(call, {
            ...(prior?.printed ? { printed: prior.printed } : {}),
            ...(prior?.typed ? { typed: prior.typed } : {}),
            ...(prior?.hasOutput ? { hasOutput: true } : {}),
            turnId: turnId ?? prior?.turnId,
            phase: 'started',
          })
          return
        }
        const reported =
          typeof item.aggregatedOutput === 'string' && item.aggregatedOutput ? item.aggregatedOutput : (prior?.printed?.shown ?? '')
        const output = clipOutput(redactKnownSecrets(reported))
        if (this.turn)
          this.output.set(call, {
            ...(prior?.hasOutput ? { hasOutput: true } : {}),
            turnId: turnId ?? prior?.turnId,
            phase: 'settled',
          })
        else this.output.delete(call)
        const exitCode = typeof item.exitCode === 'number' && Number.isSafeInteger(item.exitCode) ? item.exitCode : undefined
        const status = itemStatus(item.status, exitCode) ?? 'completed'
        if (item.status === 'completed' || (item.status === 'failed' && (output || exitCode !== undefined)))
          emit({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress' })
        emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status,
          ...(exitCode !== undefined ? { exitCode } : {}),
          content: output ? [{ type: 'content', content: { type: 'text', text: output } }] : [],
          // The finished item's parse is the last word: an empty list clears what its start reported.
          actions: actions ?? [],
          ...this.refusal(call, item.status),
        })
        this.commandEnded(call)
        return
      }
      case 'fileChange': {
        const { text: diff, paths } = changesText(item.changes)
        const content = diff ? [{ type: 'content', content: { type: 'text', text: diff } }] : []
        const started = this.startedItems.has(call)
        if (!done || !started)
          emit({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: clip(paths.length ? `edit ${paths.join(', ')}` : 'edit', 500),
            kind: 'edit',
            status: 'pending',
            locations: paths.slice(0, 32).map(path => ({ path })),
            content,
            outputWithoutFiles: '',
          })
        if (!done) {
          if (this.turn || child) this.startedItems.add(call)
          return
        }
        this.startedItems.delete(call)
        if (item.status === 'completed') emit({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress' })
        return emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: itemStatus(item.status) ?? 'completed',
          ...(content.length ? { content } : {}),
          ...(content.length ? { outputWithoutFiles: '' } : {}),
          ...this.refusal(call, item.status),
        })
      }
      case 'mcpToolCall': {
        const title = `${typeof item.server === 'string' ? item.server : 'mcp'}.${typeof item.tool === 'string' ? item.tool : 'tool'}`
        // Codex starts an MCP call before it asks about it: pending until it is seen to have run.
        const input = nativeSimulatorInputName(item.server, item.tool)
        const started = this.startedItems.has(call)
        if (!done || !started)
          emit({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: clip(title, 500),
            ...(input ? { name: input } : {}),
            kind: 'other',
            status: 'pending',
            ...(item.arguments !== undefined ? { rawInput: item.arguments } : {}),
          })
        if (!done) {
          if (this.turn || child) this.startedItems.add(call)
          return
        }
        this.startedItems.delete(call)
        const ran = item.result != null || (item.error != null && item.status !== 'declined')
        if (ran && item.status !== 'declined') emit({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress' })
        const asked = mcp?.answered
        // The bounded, escaped approval preview replaced the original input. Restore only the complete,
        // matching call for rendering, never a preview or another call's arguments.
        const renderUi = mcp?.server === 'latch-skills' && mcp.tool === RENDER_UI_TOOL_NAME
        const uiRefused = renderUi && isRecord(item.result) && item.result.isError === true
        const referenceFailure = conversationReferenceFailure(item)
        const reportedError =
          typeof item.error === 'string'
            ? item.error
            : isRecord(item.error) && typeof item.error.message === 'string'
              ? item.error.message
              : undefined
        const mcpText = referenceFailure && !reportedError?.trim() ? referenceFailure : reportedError
        return emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: item.error || uiRefused || referenceFailure ? 'failed' : (itemStatus(item.status) ?? 'completed'),
          ...(renderUi && !uiRefused && item.status === 'completed' ? { title, rawInput: mcp.arguments } : {}),
          ...(mcpText
            ? { content: [{ type: 'content', content: { type: 'text', text: clipOutput(mcpText) } }] }
            : // What it said of its progress is not its result.
              this.progressed.has(call)
              ? { content: [] }
              : {}),
          ...(asked ? {} : this.refusal(call, item.status)),
        })
      }
      case 'webSearch': {
        const view = webSearchView(item, done)
        const started = this.startedItems.has(call)
        if (!done || !started)
          emit({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: clip(view.title, 500),
            kind: 'fetch',
            status: 'pending',
            ...(view.rawInput ? { rawInput: view.rawInput } : {}),
          })
        if (!done) {
          if (this.turn || child) this.startedItems.add(call)
          return
        }
        this.startedItems.delete(call)
        if (item.status !== 'declined') emit({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress' })
        return emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          title: clip(view.title, 500),
          status: item.error ? 'failed' : (itemStatus(item.status) ?? 'completed'),
          ...(view.rawInput ? { rawInput: view.rawInput } : {}),
          ...(view.output ? { content: [{ type: 'content', content: { type: 'text', text: clipOutput(view.output) } }] } : {}),
          ...this.refusal(call, item.status),
        })
      }
      case 'imageGeneration':
        return this.imageItem(item, id, done, child, emit)
      case 'sleep': {
        if (child) return
        const ms = typeof item.durationMs === 'number' && item.durationMs > 0 ? item.durationMs : 0
        const title = ms < 120_000 ? `等待 ${Math.ceil(ms / 1000)} 秒` : `等待 ${Math.ceil(ms / 60_000)} 分钟`
        if (!done || !this.turn?.sleeps?.delete(id))
          emit({ sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'other', status: 'in_progress' })
        if (done) return emit({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' })
        if (this.turn) (this.turn.sleeps ??= new Set()).add(id)
        return
      }
      case 'hookPrompt': {
        // A thread read back (`replay`) has no turn to say it in.
        const notice = done && !child && this.turn ? hookPrompt(item) : undefined
        if (notice) this.notices.add(notice)
        return
      }
      default:
        return
    }
  }

  /**
   * Codex's image tool: a row marked as the picture's place while it runs, which settles with the picture as an image
   * block in its content; the runtime keeps that as the row's attachment, so the picture is where the row was in any
   * order of the turn's updates. The bytes come from the item (`result`), else from Codex itself (`fs/readFile` on the
   * path it reported), which finds it wherever CODEX_HOME points. A failure, or a picture that is not passed on, is a
   * short line on the row.
   */
  private imageItem(
    item: Record<string, unknown>,
    id: string,
    done: boolean,
    child: string | undefined,
    emit: (update: Record<string, unknown> & { sessionUpdate: string }) => void,
  ): void {
    if (child) return
    const row = { toolCallId: id, title: '生成图片', kind: 'other', _meta: { [IMAGE_GENERATION_META]: true } }
    if (!done) return emit({ sessionUpdate: 'tool_call', ...row, status: 'in_progress' })
    const settled = (status: 'completed' | 'failed', note?: string) =>
      emit({
        sessionUpdate: 'tool_call_update',
        ...row,
        status,
        content: note ? [{ type: 'content', content: { type: 'text', text: note } }] : [],
      })
    if (item.failure != null || item.status === 'failed')
      return settled(
        'failed',
        generatedImageNote(isRecord(item.failure) && item.failure.type === 'usageLimitExceeded' ? 'usage-limit' : 'failed'),
      )
    // A thread read back (`replay`) has no turn: its pictures were shown when it ran, or never.
    const turn = this.turn
    if (!turn) return settled('completed')
    const pass = (base64: string) => {
      const image = generatedImage(base64)
      if ('refused' in image) return settled('completed', generatedImageNote(image.refused))
      emit({
        sessionUpdate: 'tool_call_update',
        ...row,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'image', data: image.data, mimeType: image.mimeType } }],
      })
    }
    if (typeof item.result === 'string' && item.result) return pass(item.result)
    const path = savedImagePath(item.savedPath)
    if (!path) return settled('completed', generatedImageNote('unread'))
    turn.imageReads = (turn.imageReads ?? 0) + 1
    void this.send('fs/readFile', { path }, 30_000)
      .then(
        answer => {
          if (this.turn !== turn) return
          const data = isRecord(answer) && typeof answer.dataBase64 === 'string' ? answer.dataBase64 : undefined
          if (data) pass(data)
          else settled('completed', generatedImageNote('unread'))
        },
        () => {
          if (this.turn === turn) settled('completed', generatedImageNote('unread'))
        },
      )
      .finally(() => {
        turn.imageReads = Math.max(0, (turn.imageReads ?? 1) - 1)
        this.finishWhenSettled(turn)
      })
  }

  /**
   * Why a call Codex reports declined never ran, when no person declined it: its review model's verdict, else its own
   * rules. A call the person was asked about carries their answer instead.
   */
  private refusal(id: string, status: unknown): Record<string, unknown> {
    if (status !== 'declined' || this.answered.has(id)) return {}
    const review = this.denied.get(id)
    return {
      _meta: {
        'latch/codexDenied': this.denied.has(id)
          ? { source: 'model', ...(review ? { reason: clip(review, 1000) } : {}) }
          : { source: 'rule', reason: 'Codex 自己的规则或沙箱没有放行' },
      },
    }
  }

  /** Codex's review model deciding a request in `agent` mode: a row of its own, with its verdict as Latch records it. */
  private review(params: Record<string, unknown>, done: boolean, child?: string): void {
    if (typeof params.reviewId !== 'string') return
    const id = `guardian_assessment:${clip(params.reviewId, 400)}`
    const review = isRecord(params.review) ? params.review : {}
    const action = isRecord(params.action) ? params.action : {}
    const input = action.type === 'mcpToolCall' ? nativeSimulatorInputName(action.server, action.toolName) : undefined
    const subject =
      action.type === 'command'
        ? `运行 ${said(action.command)}`
        : action.type === 'execve'
          ? `运行 ${said(action.program)}`
          : action.type === 'applyPatch'
            ? `修改 ${
                Array.isArray(action.files)
                  ? action.files
                      .filter(file => typeof file === 'string')
                      .slice(0, 3)
                      .join('、')
                  : '文件'
              }`
            : action.type === 'networkAccess'
              ? `联网访问 ${said(action.host)}`
              : action.type === 'mcpToolCall'
                ? `调用 ${said(action.server)}.${said(action.toolName)}`
                : '一项请求'
    const update = (value: Record<string, unknown> & { sessionUpdate: string }) => this.update(this.marked(value, child))
    if (!done) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: clip(subject, 500),
        ...(input ? { name: input } : {}),
        kind: 'think',
        status: 'in_progress',
      })
      return
    }
    const status = typeof review.status === 'string' ? review.status : 'aborted'
    const rationale = typeof review.rationale === 'string' ? review.rationale : undefined
    if (status === 'denied' && typeof params.targetItemId === 'string')
      this.denied.set(commandKey(child ?? this.threadId, params.targetItemId), rationale ?? '')
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: status === 'approved' ? 'completed' : 'failed',
      rawOutput: { review: { status, ...(rationale ? { rationale: clip(rationale, 1000) } : {}) } },
    })
  }

  private trackMcp(method: string, params: Record<string, unknown>): McpCall | undefined {
    if (method !== 'item/started' && method !== 'item/completed') return undefined
    const item = params.item
    if (!isRecord(item) || item.type !== 'mcpToolCall') return undefined
    if (typeof item.server !== 'string' || !item.server || typeof item.tool !== 'string' || !item.tool || !isRecord(item.arguments))
      return undefined
    const thread = params.threadId,
      turn = params.turnId,
      id = item.id
    if ([thread, turn, id].some(value => typeof value !== 'string' || !value || value.length > 512)) return undefined
    if (thread === this.threadId) {
      if (!this.turn || turn !== this.turn.id) return undefined
    } else if (!this.turn && !this.team?.hasActiveMember(thread as string)) {
      return undefined
    }
    const key = JSON.stringify([thread, turn, id])
    const known = this.mcpCalls.get(key)
    if (method === 'item/started') {
      if (known) known.ended = true
      if (!known && this.mcpCalls.size < 1024)
        this.mcpCalls.set(key, {
          thread: thread as string,
          turn: turn as string,
          id: id as string,
          server: item.server,
          tool: item.tool,
          arguments: item.arguments,
          claimed: false,
          answered: false,
          ended: false,
        })
      return undefined
    }
    if (!known || known.ended) return undefined
    known.ended = true
    return known.server === item.server && known.tool === item.tool && isDeepStrictEqual(known.arguments, item.arguments)
      ? known
      : undefined
  }

  /** The cumulative count belongs to the thread. Only a matching native turn owns its last call or its stream timing. */
  private reportTokenUsage(params: Record<string, unknown>): void {
    const turn = this.turn
    const nativeTurnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : undefined
    const owner = nativeTurnId !== undefined && (nativeTurnId === turn?.id || nativeTurnId === turn?.continued) ? turn : undefined
    const previous = nativeTurnId !== undefined && nativeTurnId === this.previousNativeTurnId

    const usage = isRecord(params.tokenUsage) ? params.tokenUsage : {}
    const last = isRecord(usage.last) ? usage.last : {}
    const total = isRecord(usage.total) ? usage.total : {}
    const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
    const stepDurationMs = owner?.call?.ms && owner.call.ms > 0 ? Math.round(owner.call.ms) : undefined
    const stepToolCalls = owner?.call?.tools && owner.call.tools > 0 ? owner.call.tools : undefined
    const lastInput = count(last.inputTokens)
    const lastOutput = count(last.outputTokens)
    const lastCached = count(last.cachedInputTokens)
    const lastWritten = this.route ? undefined : count(last.cacheWriteInputTokens)
    const lastThought = count(last.reasoningOutputTokens)
    const stepUsage: TurnTokens | undefined =
      lastInput !== undefined && lastOutput !== undefined
        ? {
            inputTokens: lastInput,
            outputTokens: lastOutput,
            ...(lastCached !== undefined ? { cachedReadTokens: lastCached } : {}),
            ...(lastWritten !== undefined ? { cachedWriteTokens: lastWritten } : {}),
            ...(lastThought !== undefined ? { thoughtTokens: lastThought } : {}),
          }
        : undefined
    const input = count(total.inputTokens)
    const output = count(total.outputTokens)
    if (input !== undefined && output !== undefined) {
      const before = this.lastTokenUsage
      const older = before && (input < before.inputTokens || output < before.outputTokens)
      const beforeTurnId = previous ? turn?.messageId : undefined
      if (older && (!beforeTurnId || this.route)) return
      const cached = count(total.cachedInputTokens)
      const written = this.route ? undefined : count(total.cacheWriteInputTokens)
      const thought = count(total.reasoningOutputTokens)
      const report: TurnTokens = {
        inputTokens: input,
        outputTokens: output,
        ...(cached !== undefined ? { cachedReadTokens: cached } : {}),
        ...(written !== undefined ? { cachedWriteTokens: written } : {}),
        ...(thought !== undefined ? { thoughtTokens: thought } : {}),
      }
      if (!older) this.lastTokenUsage = report
      if (owner) owner.usage = report
      // The gateway owns the count on a route; Codex's total there only adds the cache and thinking evidence to its reply.
      if (!this.route) {
        if (owner) {
          const written = count(last.outputTokens)
          if (owner.call && !owner.call.tool && owner.call.ms > 0 && written)
            owner.stream = { outputTokens: (owner.stream?.outputTokens ?? 0) + written, ms: (owner.stream?.ms ?? 0) + owner.call.ms }
          owner.call = undefined
        }
        this.update({
          sessionUpdate: TOKENS_UPDATE,
          scope: 'session',
          ...report,
          ...(owner?.messageId ? { turnId: owner.messageId } : {}),
          ...(owner?.stream ? { stream: owner.stream } : {}),
          ...(beforeTurnId ? { beforeTurnId } : {}),
        })
      }
      if (older) return
    }
    const used = count(last.totalTokens)
    const size = count(usage.modelContextWindow)
    const currentWindow = owner || (previous && !turn) || (nativeTurnId === undefined && !this.attributedContext)
    if (currentWindow && (used !== undefined || size)) {
      if (owner || previous) this.attributedContext = true
      this.update({
        sessionUpdate: 'usage_update',
        ...(used !== undefined ? { used } : {}),
        ...(size ? { size } : {}),
        _meta: { latchCodexContext: { turnId: owner?.messageId } },
      })
    }
    if (owner && (used !== undefined || (!this.route && stepUsage))) {
      if (this.route) owner.call = undefined
      this.update({
        sessionUpdate: CONTEXT_STEP_UPDATE,
        ...(owner.messageId ? { turnId: owner.messageId } : {}),
        ...(used !== undefined ? { used } : {}),
        ...(size ? { size } : {}),
        ...(stepDurationMs !== undefined ? { durationMs: stepDurationMs } : {}),
        ...(stepToolCalls !== undefined ? { toolCalls: stepToolCalls } : {}),
        ...(!this.route && stepUsage ? { usage: stepUsage } : {}),
      })
    }
  }

  /** A queued notification is replayed only on the same turn and after Codex proves the thread belongs here. */
  private deferChildEvent(team: CodexTeam, source: string, method: string, params: Record<string, unknown>): void {
    const queued = this.childEvents.get(source)
    if (method === 'item/commandExecution/outputDelta') {
      if (typeof params.delta !== 'string' || typeof params.itemId !== 'string') return
      // A burst of output cannot evict the command or turn's completion from the bounded event queue.
      const command = queued?.findLast(
        ({ params: event }) =>
          event.turnId === params.turnId
          && isRecord(event.item)
          && event.item.type === 'commandExecution'
          && event.item.id === params.itemId,
      )
      if (command?.method === 'item/started') command.output = commandOutput(params.delta, command.output)
      return
    }
    if (
      method !== 'item/started'
      && method !== 'item/completed'
      && method !== 'turn/started'
      && method !== 'turn/completed'
      && method !== 'item/autoApprovalReview/started'
      && method !== 'item/autoApprovalReview/completed'
    )
      return
    if (!queued) {
      if (source.length > 512) return
      const events: ChildEvent[] = [{ method, params }]
      this.childEvents.set(source, events)
      const turn = this.turn
      // The parent's completion can arrive before thread/read. Keep this turn until its queued events have replayed.
      if (turn) turn.checkingMembers++
      void this.codexChild(source).then(accepted => {
        this.childEvents.delete(source)
        if (this.team !== team || this.turn !== turn || this.stopping) return
        if (accepted || team.owns(source)) {
          for (const event of events) {
            try {
              this.onNotification(event.method, event.params)
              if (event.output && isRecord(event.params.item))
                this.commandOutput(
                  { itemId: event.params.item.id, turnId: event.params.turnId, delta: event.output.shown },
                  source,
                  event.output,
                )
            } catch {
              this.process.noise++
            }
          }
        }
        if (turn) this.memberChecked(turn)
      })
      return
    }
    if (queued.length >= UNVERIFIED_PROGRESS) {
      // Keep the latest lifecycle and result, and settle every command or review whose start was kept.
      const item = isRecord(params.item) ? params.item : undefined
      if (method === 'turn/started' || method === 'turn/completed') {
        const prior = queued.findLastIndex(event => event.method === method)
        if (prior !== -1) queued.splice(prior, 1)
      } else if (method === 'item/completed' && item?.type === 'agentMessage' && item.phase !== 'commentary') {
        const prior = queued.findLastIndex(
          event => event.method === method && isRecord(event.params.item) && event.params.item.type === 'agentMessage',
        )
        if (prior !== -1) queued.splice(prior, 1)
      } else if (method === 'item/completed' && item?.type === 'commandExecution') {
        const command = queued.findLast(
          ({ params: event }) => event.turnId === params.turnId && isRecord(event.item) && event.item.id === item.id,
        )
        if (command?.method !== 'item/started') return
      } else if (method === 'item/autoApprovalReview/completed') {
        const started = queued.findLast(
          event => event.method === 'item/autoApprovalReview/started' && event.params.reviewId === params.reviewId,
        )
        if (!started) return
      } else return
    }
    queued.push({ method, params })
  }

  private withdrawApproval(requestId: RpcId): void {
    const open = this.openApprovals.get(requestId)
    if (!open) return
    open.withdrawn = true
    this.openApprovals.delete(requestId)
    try {
      this.handlers.notification('$/cancel_request', { requestId })
    } catch {
      this.process.noise++
    }
  }

  private withdrawThreadApprovals(threadId: string, turnId?: string): void {
    for (const [requestId, open] of [...this.openApprovals]) {
      if (open.threadId !== threadId) continue
      if (turnId !== undefined && open.turnId !== undefined && open.turnId !== turnId) continue
      this.withdrawApproval(requestId)
    }
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    // Once Latch is ending the process by force, a command it reports ended may be one the kill ended: its result stays
    // unknown, as for every call the forced end leaves.
    if (this.process.killing) return
    if (method === 'serverRequest/resolved' || method === '$/cancel_request') {
      const requestId = params.requestId
      if (typeof requestId === 'string' || typeof requestId === 'number') this.withdrawApproval(requestId)
      return
    }
    if (method === 'skills/changed') {
      void this.readSkills()
      return
    }
    if (method === 'thread/started') {
      const parsed = codexTeamThread.safeParse(params.thread)
      if (parsed.success) this.team?.acceptThread(parsed.data)
      return
    }
    if (method === 'item/completed') this.observeTeamItem(params)
    const source = typeof params.threadId === 'string' ? params.threadId : undefined
    if (source && source !== this.threadId && this.team && (!this.team.owns(source) || this.childEvents.has(source))) {
      this.deferChildEvent(this.team, source, method, params)
      return
    }
    const mcp = this.trackMcp(method, params)
    // Codex may run its subagents' threads in this process: their calls reach the session marked as theirs.
    const thread = typeof params.threadId === 'string' ? params.threadId : undefined
    const child = thread !== undefined && thread !== this.threadId ? thread : undefined
    if (child) {
      if (!this.threadId) return
      if (method === 'turn/started' && isRecord(params.turn) && typeof params.turn.id === 'string') {
        const shouldInterrupt = this.team?.consumePendingCancel(child) === true
        this.team?.start(child, params.turn.id)
        if (shouldInterrupt) {
          if (this.turn) {
            this.turn.memberStops ??= new Map()
            this.turn.memberStops.set(child, params.turn.id)
          }
          void this.send('turn/interrupt', { threadId: child, turnId: params.turn.id }).catch(() => {})
        } else {
          if (this.turn && this.team?.hasActiveMember(child)) this.turn.delegated = true
          if (this.turn?.cancelled) this.interrupt(this.turn)
        }
      }
      if (method === 'turn/completed') {
        const parsed = codexTeamTurn.safeParse(params.turn)
        if (parsed.success) {
          this.withdrawThreadApprovals(child, parsed.data.id)
          const result = isRecord(params.turn) && Array.isArray(params.turn.items) ? teamHistoryResult(params.turn.items) : undefined
          if (result) this.team?.output(child, parsed.data.id, result)
          const { id, status, error } = parsed.data
          if (status !== 'interrupted') this.team?.finish(child, id, status, error?.message)
          else if (this.turn) {
            if (!this.turn.commands.size) this.team?.finish(child, id, status)
            else {
              this.turn.memberInterruptions ??= new Map()
              this.turn.memberInterruptions.set(child, id)
            }
          } else this.team?.finish(child, id, 'unknown')
          if (!this.turn) this.clearThreadState(child)
          if (this.turn) this.finishWhenSettled(this.turn)
        }
      }
      if (
        method === 'item/completed'
        && typeof params.turnId === 'string'
        && isRecord(params.item)
        && params.item.type === 'agentMessage'
        && params.item.phase !== 'commentary'
        && typeof params.item.text === 'string'
      )
        this.team?.output(child, params.turnId, params.item.text)
      if ((method === 'item/started' || method === 'item/completed') && isRecord(params.item))
        this.item(this.threadId, params.item, method === 'item/started' ? 'started' : 'completed', child, mcp, params.turnId)
      if (method === 'item/commandExecution/outputDelta') this.commandOutput(params, child)
      if (method === 'item/commandExecution/terminalInteraction') this.commandTyped(params, child)
      // Its review model's decisions on the subagent's calls are rows of the subagent's, recorded as any review is.
      if (method === 'item/autoApprovalReview/started' || method === 'item/autoApprovalReview/completed')
        this.review(params, method.endsWith('completed'), child)
      if (method === 'item/mcpToolCall/progress') this.mcpProgress(params, child)
      return
    }
    const turn = this.turn
    // Work on the turn after a `systemError`: Codex went on with it, so it is not failed for that.
    if (turn && SYSTEM_ERROR_RECOVERY.has(method)) {
      clearTimeout(turn.systemError)
      turn.systemError = undefined
      turn.retried = undefined
    }
    switch (method) {
      case 'thread/status/changed': {
        // Codex marks a thread `systemError` on any error event; one that ends turns also reaches this turn as an
        // `error`, after which Codex may never complete it (`systemErrorFailure`).
        const status = isRecord(params.status) ? params.status.type : undefined
        if (turn && params.threadId === this.threadId) this.idle(turn, status === 'idle')
        if (status !== 'systemError' || params.threadId !== this.threadId || !turn || turn.rootResult) return
        turn.systemErrorSeen = true
        this.systemErrorFailure(turn)
        return
      }
      case 'turn/started':
        if (isRecord(params.turn) && typeof params.turn.id === 'string' && params.turn.id !== this.previousNativeTurnId) {
          const id = params.turn.id
          if (!turn) {
            // A goal that was just paused can still have one turn on its way.
            if (this.goal.active || this.goal.paused) this.beginOwnTurn(id)
          } else if (turn.rootResult) {
            if (turn.id !== id && this.goal.status) this.continueTurn(turn, id)
          } else if (turn.review) {
            turn.review.started = id
            if (turn.cancelled) this.stopTurn(turn)
          } else {
            turn.id ??= id
            this.flushTeamItems(turn.id)
            if (turn.cancelled) this.stopTurn(turn)
          }
        }
        return
      case 'turn/completed': {
        const done = isRecord(params.turn) ? params.turn : {}
        if (
          turn
          && (turn.id === undefined || turn.id === done.id || (turn.review?.started !== undefined && turn.review.started === done.id))
          && (typeof done.id !== 'string' || done.id !== this.previousNativeTurnId)
        ) {
          if (typeof done.id === 'string' && !turn.id) {
            turn.id = done.id
            this.flushTeamItems(turn.id)
          }
          if (this.threadId) this.withdrawThreadApprovals(this.threadId, typeof done.id === 'string' && !turn.review ? done.id : undefined)
          this.settle(done.status, done.error)
        }
        return
      }
      case 'item/plan/delta':
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        if (typeof params.delta !== 'string' || !params.delta || typeof params.itemId !== 'string') return
        const planDelta = method === 'item/plan/delta'
        if (planDelta && (!turn?.id || params.turnId !== turn.id || !params.itemId || params.itemId.length > 200)) return
        if ((planDelta || method === 'item/agentMessage/delta') && this.completedMessages.has(params.itemId)) return
        this.streamed.add(params.itemId)
        this.writes(params.itemId, planDelta ? 'plan' : method === 'item/agentMessage/delta' ? 'text' : 'thought')
        let text = params.delta
        if (method === 'item/reasoning/summaryTextDelta' && typeof params.summaryIndex === 'number') {
          // Codex streams a summary part by part without a break between them; a blank line keeps the sections apart.
          const part = this.summaryPart.get(params.itemId)
          if (part !== undefined && part !== params.summaryIndex) text = `\n\n${text}`
          this.summaryPart.set(params.itemId, params.summaryIndex)
        }
        this.update({
          sessionUpdate: method === 'item/agentMessage/delta' || planDelta ? 'agent_message_chunk' : 'agent_thought_chunk',
          ...(planDelta ? { latchPlanDelta: true } : {}),
          messageId: clip(params.itemId, 512),
          content: { type: 'text', text },
        })
        return
      }
      case 'item/commandExecution/outputDelta':
        this.commandOutput(params)
        return
      case 'item/commandExecution/terminalInteraction':
        this.commandTyped(params)
        return
      case 'model/safetyBuffering/updated':
      case 'model/verification':
      case 'autoApprovalReview/strictReviewRequired': {
        const ours = typeof params.turnId === 'string' && (params.turnId === turn?.id || params.turnId === turn?.review?.started)
        const notice = ours ? codexNotice(method, params) : undefined
        if (notice) this.notices.add(notice, method)
        return
      }
      case 'item/started':
      case 'item/completed':
        if (isRecord(params.item) && params.item.type === 'contextCompaction' && (!turn?.id || params.turnId !== turn.id)) return
        if (isRecord(params.item) && this.threadId)
          this.item(this.threadId, params.item, method === 'item/started' ? 'started' : 'completed', undefined, mcp, params.turnId)
        return
      case 'item/autoApprovalReview/started':
      case 'item/autoApprovalReview/completed':
        this.review(params, method.endsWith('completed'))
        return
      case 'turn/plan/updated': {
        const plan = Array.isArray(params.plan) ? params.plan.filter(isRecord) : []
        this.update({
          sessionUpdate: 'plan',
          entries: plan.map(step => ({
            content: clip(typeof step.step === 'string' ? step.step : '', 1000),
            status: PLAN_STATUS[typeof step.status === 'string' ? step.status : ''] ?? 'pending',
            priority: 'medium',
          })),
        })
        return
      }
      case 'thread/tokenUsage/updated':
        this.reportTokenUsage(params)
        return
      case 'mcpServer/startupStatus/updated': {
        const read = startupUpdate.safeParse(params)
        if (!read.success || !this.threadId || this.servers.some(server => server.name === read.data.name)) return
        const before = this.ownMcp.get(read.data.name)
        if (!before && this.ownMcp.size >= MCP_MAX) return
        const state =
          read.data.failureReason === 'reauthenticationRequired' ? 'needs-login' : (STARTUP_STATE[read.data.status] ?? 'unknown')
        this.ownMcp.set(read.data.name, codexMcpServer(read.data.name, state, { tools: before?.tools, origin: before?.origin }))
        this.mcpSeen?.add(read.data.name)
        this.sendMcp()
        return
      }
      case 'account/rateLimits/updated': {
        // On a route the turns run on a model service, and the plan's limits are not theirs.
        const report = this.route ? undefined : codexQuotaUpdate(params, Date.now())
        if (report) this.update({ sessionUpdate: QUOTA_UPDATE, ...report })
        return
      }
      case 'error': {
        const message = isRecord(params.error) && typeof params.error.message === 'string' ? params.error.message : ''
        if (params.willRetry === true) {
          for (const entry of this.writing.values()) entry.broken = true
          if (turn) turn.retried = retryReason(params.error) ?? turn.retried
          if (message)
            this.update({
              sessionUpdate: 'notice',
              severity: 'warning',
              title: clip(redactKnownSecrets(message), 300),
              description: 'Codex 正在重试',
            })
        } else if (turn) {
          turn.error = isRecord(params.error) ? params.error : {}
          this.systemErrorFailure(turn)
        }
        return
      }
      case 'item/mcpToolCall/progress':
        return this.mcpProgress(params)
      case 'thread/goal/updated':
        if (params.threadId === this.threadId) this.goal.take(params)
        return
      case 'thread/goal/cleared':
        if (params.threadId === this.threadId) this.goal.cleared()
        return
      case 'thread/settings/updated': {
        const context = params.threadId === this.threadId ? settingsContext(params.threadSettings) : undefined
        if (!context) return
        this.applied = context
        for (const release of [...this.appliedWaits]) release()
        return
      }
      case 'thread/name/updated': {
        const title = typeof params.threadName === 'string' ? redactKnownSecrets(params.threadName).trim() : ''
        if (title && params.threadId === this.threadId) this.update({ sessionUpdate: 'session_info_update', title: clip(title, 200) })
        return
      }
      default: {
        const notice = codexNotice(method, params)
        if (notice) this.notices.add(notice)
        // The runtime logs the name of one nobody knows, once.
        else if (!LEFT_OUT.has(method)) this.handlers.notification(method, params)
      }
    }
  }

  /** Codex says a thread is idle just before its turn's end. Where that never comes, its record says how the turn ended. */
  private idle(turn: Turn, idle: boolean): void {
    clearTimeout(turn.idle)
    const { id } = turn
    if (!idle || !id || turn.rootResult) return
    turn.idle = setTimeout(() => {
      void this.send('thread/read', { threadId: this.threadId, includeTurns: true }, stopLimits.unaskedMs).then(
        answer => {
          if (this.turn !== turn || turn.id !== id || turn.rootResult) return
          const turns = z.object({ thread }).safeParse(answer).data?.thread.turns ?? []
          const ended = turns.find(item => isRecord(item) && (item.id === id || item.id === turn.review?.started))
          if (isRecord(ended) && ended.status !== 'inProgress')
            this.onNotification('turn/completed', { threadId: this.threadId, turn: ended })
        },
        () => {},
      )
    }, stopLimits.idleMs)
    turn.idle.unref()
  }

  /**
   * A turn whose thread Codex marked `systemError` after an error that ends turns (an `error` without `willRetry`) may
   * never complete: unless it completes or goes on within `systemErrorMs`, it is asked to stop (for as long as a command's
   * stop, so the next turn is not refused as one already running) and fails with Codex's own error. An error Codex does
   * not end turns for (a failed rollback, a steer it refused) sends no `error`, and its turn runs on untouched.
   */
  private systemErrorFailure(turn: Turn): void {
    if (!turn.systemErrorSeen || turn.error === undefined || turn.systemError || turn.rootResult || this.turn !== turn) return
    turn.systemError = setTimeout(() => {
      turn.systemError = undefined
      if (this.turn !== turn || turn.rootResult) return
      const thread = this.threadId
      turn.systemFailure = turn.error?.message ? turn.error : { message: 'Codex 报告这个会话出了内部错误，这一轮没有结束' }
      void (
        thread && turn.id
          ? this.send('turn/interrupt', { threadId: thread, turnId: turn.id }, stopLimits.commandMs).catch(() => {})
          : Promise.resolve()
      ).then(() => {
        if (this.turn === turn && !turn.rootResult) this.settle('failed', turn.systemFailure)
      })
    }, stopLimits.systemErrorMs)
    turn.systemError.unref()
  }

  /**
   * What an approval asks and what 允许 grants, in the person's words: network access to a host, writing below a folder,
   * or a command run outside the sandbox the mode gives.
   */
  private asked(command: boolean, params: Record<string, unknown>): { title: string; rawInput: Record<string, unknown> } {
    // What the agent wrote reaches every client's card: hidden and direction-changing characters are shown, not obeyed.
    const safe = (value: unknown, limit: number) =>
      typeof value === 'string' && value ? escapeSecurityText(clip(value, limit)) : undefined
    const network = isRecord(params.networkApprovalContext) ? params.networkApprovalContext : undefined
    const host = network ? safe(network.host, 300) : undefined
    const protocol = network ? safe(network.protocol, 40) : undefined
    const shown = command ? safe(params.command, 4000) : undefined
    const reason = safe(params.reason, 2000)
    const root = safe(params.grantRoot, 2000)
    const grants: string[] = []
    let title: string
    if (host) {
      title = `联网：${host}`
      grants.push(`允许后，${shown ? '这条命令' : 'Codex'}可以访问 ${host}${protocol ? `（${protocol}）` : ''}`)
    } else if (command && params.kind === 'writeStdin') {
      title = '向运行中的命令输入'
      grants.push('允许后，Codex 向这个正在运行的命令写入内容')
    } else if (command) {
      title = shown ?? '运行命令'
      grants.push(MODES[this.mode].sandbox === 'danger-full-access' ? '允许后运行这条命令' : '允许后，这条命令在沙箱之外运行')
    } else {
      title = root ? `修改 ${root} 下的文件` : '修改文件'
      grants.push(root ? `允许后，Codex 可以写入 ${root}` : '允许后，Codex 改这些文件')
    }
    return {
      title: clip(title, 500),
      rawInput: {
        grants,
        ...(shown ? { command: shown } : {}),
        ...(safe(params.cwd, 2000) ? { cwd: safe(params.cwd, 2000) } : {}),
        ...(host ? { network: { host, ...(protocol ? { protocol } : {}) } } : {}),
        ...(reason ? { reason } : {}),
        ...(root ? { grantRoot: root } : {}),
      },
    }
  }

  /**
   * Codex's requests. An approval is put to the person with one-time answers: accept, or decline (Codex goes on without
   * it); no answer, as on a stop, is cancel, which ends the turn. A subagent's approval is marked as its, so the runtime
   * asks the person only within the session's own mode. Every other request goes to the runtime, whose profile answers
   * the ones it knows (`profiles/codex.ts`) and says so in the session; the rest are unknown there, and said so too.
   */
  /**
   * Codex's questions to the person, put as ACP's form elicitation so they reach the same question card: each question a
   * field, its options the choices (the card's 其他 is the free answer). Answered by question ID with the chosen label or
   * the words written. A question marked secret is never asked through Latch, whose answers stay in the session's record:
   * Codex gets no answers and the session says why. No answer (stopped, or a card Latch cannot show) is no answers.
   */
  private async userInput(
    params: Record<string, unknown>,
    id: RpcId,
    approval: { threadId: string; turnId?: unknown; withdrawn: boolean } | undefined,
    active: Turn | undefined,
    child: string | undefined,
  ): Promise<unknown> {
    // Read before the shape is checked: a request Latch cannot read is written into the session as an unknown one, and a
    // secret question's words must never be.
    const secret = privateQuestion(params)
    const parsed = userInputParams.safeParse(params)
    if (!secret && !parsed.success)
      return this.handlers.request('item/tool/requestUserInput', { ...params, ...(this.threadId ? { sessionId: this.threadId } : {}) }, id)
    if (secret || !parsed.success) {
      this.update({
        sessionUpdate: 'notice',
        severity: 'warning',
        title: 'Codex 要的回答可能是密码或密钥。Latch 不代收这类回答，已告诉它没有回答；需要时在终端里直接交给 Codex。',
      })
      return NO_ANSWERS
    }
    const { questions } = parsed.data
    if (new Set(questions.map(item => item.id)).size !== questions.length) {
      this.update({ sessionUpdate: 'notice', severity: 'warning', title: 'Codex 的提问标识重复，无法对应回答，已跳过。' })
      return NO_ANSWERS
    }
    const title = (item: (typeof questions)[number]) => (item.header?.trim() ? `${item.header.trim()}：${item.question}` : item.question)
    const properties = Object.fromEntries(
      questions.map((item, index) => [
        `q${index}`,
        {
          type: 'string',
          title: title(item),
          ...(item.isOther !== false && item.options?.length ? { isOther: true } : {}),
          ...(item.options?.length
            ? {
                oneOf: item.options.map(option => ({
                  const: option.label,
                  title: option.label,
                  ...(option.description ? { description: option.description } : {}),
                })),
              }
            : {}),
        },
      ]),
    )
    const answer = await this.handlers
      .request(
        'elicitation/create',
        {
          ...(this.threadId ? { sessionId: this.threadId } : {}),
          ...(typeof params.itemId === 'string' && params.itemId ? { toolCallId: truncateUnits(params.itemId, 256) } : {}),
          ...(parsed.data.isBlocking === false ? { nonBlocking: true } : {}),
          mode: 'form',
          message: questions.length === 1 ? title(questions[0]!) : 'Codex 有几个问题',
          requestedSchema: { type: 'object', properties, required: Object.keys(properties) },
        },
        id,
      )
      .catch(() => undefined)
    if (
      approval?.withdrawn
      || this.process.stopping
      || this.closed
      || (child === undefined
        ? active !== undefined && (active.cancelled || this.turn !== active)
        : (active !== undefined && (active.cancelled || this.turn !== active)) || !this.team?.acceptsTurn(child, params.turnId))
    )
      return NO_ANSWERS
    if (!isRecord(answer) || answer.action !== 'accept' || !isRecord(answer.content)) return NO_ANSWERS
    const content = answer.content
    return {
      answers: Object.fromEntries(
        questions.flatMap((item, index) => {
          const value = content[`q${index}`]
          return typeof value === 'string' && value ? [[item.id, { answers: [value] }]] : []
        }),
      ),
    }
  }

  private async onRequest(method: string, params: Record<string, unknown>, id: RpcId): Promise<unknown> {
    // Nothing is asked for a turn Latch did not take, and nothing in it goes ahead.
    if (this.turn?.own === 'refused') {
      if (method === 'mcpServer/elicitation/request') return { action: 'cancel' }
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') return { decision: 'cancel' }
      throw new RpcError(RPC.cancelled, 'The turn is being stopped')
    }
    if (method === 'mcpServer/elicitation/request' && isToolApproval(params)) return this.toolApproval(params, id)
    const active = this.turn
    const thread = typeof params.threadId === 'string' ? params.threadId : undefined
    const child = thread !== undefined && thread !== this.threadId ? thread : undefined
    const permission = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
    const tracked = permission || method === 'item/tool/requestUserInput'
    const approval = tracked ? { threadId: thread ?? this.threadId ?? '', turnId: params.turnId, withdrawn: false } : undefined
    if (approval) this.openApprovals.set(id, approval)
    try {
      if (
        child
        && (!(await this.codexChild(child))
          || approval?.withdrawn
          || this.process.stopping
          || this.closed
          || (active !== undefined && (active.cancelled || this.turn !== active))
          || !this.team?.acceptsTurn(child, params.turnId))
      ) {
        if (permission) return { decision: 'cancel' }
        throw new RpcError(RPC.invalidParams, 'Codex 请求没有可确认的会话来源。')
      }
      if (method === 'item/tool/requestUserInput') return await this.userInput(params, id, approval, active, child)
      if (!permission) return await this.handlers.request(method, { ...params, ...(this.threadId ? { sessionId: this.threadId } : {}) }, id)
      const command = method === 'item/commandExecution/requestApproval'
      const itemId = typeof params.itemId === 'string' ? clip(params.itemId, 512) : `ask-${String(id)}`
      const { title, rawInput } = this.asked(command, params)
      const answer = await this.handlers
        .request(
          'session/request_permission',
          {
            sessionId: this.threadId,
            toolCall: this.marked({ toolCallId: itemId, title, kind: command ? 'execute' : 'edit', status: 'pending', rawInput }, child),
            options: ASK_OPTIONS,
          },
          id,
        )
        .catch(() => undefined)
      const outcome = isRecord(answer) && isRecord(answer.outcome) ? answer.outcome : {}
      const chosen = outcome.outcome === 'selected' ? outcome.optionId : undefined
      const call = commandKey(thread ?? this.threadId, itemId)
      const sameActiveTurn = active !== undefined && this.turn === active
      const alreadyRunning =
        this.allowed.has(call) || this.output.get(call)?.hasOutput === true || params.networkApprovalContext !== undefined
      const stale =
        approval?.withdrawn === true
        || this.process.stopping
        || this.closed
        || (child === undefined
          ? !sameActiveTurn || active.cancelled
          : (active !== undefined && (!sameActiveTurn || active.cancelled)) || !this.team?.acceptsTurn(child, params.turnId))
      if (stale) {
        if (command && params.kind !== 'writeStdin' && sameActiveTurn && active.cancelled && !alreadyRunning) {
          this.notRun.add(call)
          this.commandEnded(call)
        }
        return { decision: 'cancel' }
      }
      if (chosen === 'accept' || chosen === 'decline') this.answered.add(call)
      if (chosen === 'accept' && command && params.kind !== 'writeStdin') {
        this.allowed.add(call)
        this.notRun.delete(call)
        // An accepted quiet command can run without item/started or any output. It belongs to the turn's stop either way.
        if (sameActiveTurn) {
          active.commands.add(call)
          if (child) active.threads.add(child)
        }
        this.update(this.marked({ sessionUpdate: 'tool_call_update', toolCallId: itemId, status: 'in_progress' }, child))
      } else if (command && params.kind !== 'writeStdin' && !alreadyRunning) {
        // Declined or unanswered before starting, it never runs, whether or not Codex reports it ended.
        this.notRun.add(call)
        this.commandEnded(call)
      }
      return { decision: chosen === 'accept' ? 'accept' : chosen === 'decline' ? 'decline' : 'cancel' }
    } finally {
      if (approval && this.openApprovals.get(id) === approval) this.openApprovals.delete(id)
    }
  }

  /**
   * Codex asking whether to run an MCP server's tool, which it sends as that server's elicitation marked
   * `codex_approval_kind: mcp_tool_call`: a card like any approval, answered `accept`, `decline` or, with no answer, `cancel`.
   */
  private async toolApproval(params: Record<string, unknown>, id: RpcId): Promise<unknown> {
    const active = this.turn
    const meta = isRecord(params._meta) ? params._meta : {}
    const thread = typeof params.threadId === 'string' ? params.threadId : undefined
    const child = thread !== undefined && thread !== this.threadId ? thread : undefined
    const approval = { threadId: thread ?? this.threadId ?? '', turnId: params.turnId, withdrawn: false }
    this.openApprovals.set(id, approval)
    try {
      if (
        child
        && (!(await this.codexChild(child))
          || approval.withdrawn
          || this.process.stopping
          || this.closed
          || (active !== undefined && (active.cancelled || this.turn !== active))
          || !this.team?.acceptsTurn(child, params.turnId))
      )
        return { action: 'cancel' }
      // App-server 0.167 omits the native call ID here. Reuse only one complete, unclaimed in-flight match;
      // neither server/tool alone nor the end of a model turn proves which parallel call the person answered.
      const matches =
        meta.tool_params === undefined
          ? []
          : [...this.mcpCalls.values()].filter(
              call =>
                !call.ended
                && !call.claimed
                && call.thread === thread
                && call.turn === params.turnId
                && call.server === params.serverName
                && call.tool === meta.tool_name
                && isDeepStrictEqual(call.arguments, meta.tool_params),
            )
      const call = matches.length === 1 ? matches[0] : undefined
      if (call) call.claimed = true
      const safe = (value: unknown, limit: number) =>
        typeof value === 'string' && value ? escapeSecurityText(clip(value, limit)) : undefined
      const server = safe(params.serverName, 200) ?? 'MCP'
      const tool = safe(meta.tool_name, 200) ?? '工具'
      const input = nativeSimulatorInputName(params.serverName, meta.tool_name)
      const args = meta.tool_params === undefined ? undefined : escapeSecurityText(clip(JSON.stringify(meta.tool_params), 2000))
      const answer = await this.handlers
        .request(
          'session/request_permission',
          {
            sessionId: this.threadId,
            toolCall: this.marked(
              {
                toolCallId: call?.id ?? `mcp-approval-${String(id)}`,
                title: clip(`调用 ${server}.${tool}`, 500),
                ...(input ? { name: input } : {}),
                kind: 'other',
                status: 'pending',
                rawInput: {
                  grants: [`允许后，Codex 调用 MCP 服务器「${server}」的工具「${tool}」一次`],
                  server,
                  tool,
                  ...(args ? { arguments: args } : {}),
                  ...(safe(params.message, 1000) ? { reason: safe(params.message, 1000) } : {}),
                },
              },
              child,
            ),
            options: ASK_OPTIONS,
          },
          id,
        )
        .catch(() => undefined)
      if (
        approval.withdrawn
        || this.process.stopping
        || this.closed
        || (child === undefined
          ? !active || active.cancelled || this.turn !== active
          : (active !== undefined && (active.cancelled || this.turn !== active)) || !this.team?.acceptsTurn(child, params.turnId))
      )
        return { action: 'cancel' }
      const outcome = isRecord(answer) && isRecord(answer.outcome) ? answer.outcome : {}
      const chosen = outcome.outcome === 'selected' ? outcome.optionId : undefined
      if (call && (chosen === 'accept' || chosen === 'decline')) call.answered = true
      return chosen === 'accept' ? { action: 'accept', content: {} } : { action: chosen === 'decline' ? 'decline' : 'cancel' }
    } finally {
      if (this.openApprovals.get(id) === approval) this.openApprovals.delete(id)
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    const id = message.id
    if (typeof message.method === 'string') {
      const params = isRecord(message.params) ? message.params : {}
      if (id === undefined || id === null) {
        try {
          this.onNotification(message.method, params)
        } catch {
          this.process.noise++
        }
        return
      }
      if (typeof id !== 'string' && typeof id !== 'number') {
        this.process.noise++
        return
      }
      this.onRequest(message.method, params, id).then(
        result => this.process.write({ id, result: result ?? {} }),
        error =>
          this.process.write({
            id,
            error:
              error instanceof RpcError ? { code: error.code, message: error.message } : { code: RPC.internal, message: 'Internal error' },
          }),
      )
      return
    }
    if (typeof id !== 'number') {
      this.process.noise++
      return
    }
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    entry.cleanup()
    if (isRecord(message.error)) {
      const code = typeof message.error.code === 'number' ? message.error.code : RPC.internal
      const said = typeof message.error.message === 'string' ? message.error.message : 'Codex error'
      entry.reject(new RpcError(code, clip(said, 4000)))
    } else {
      try {
        entry.onResult?.(message.result)
      } catch {
        this.process.noise++
      }
      entry.resolve(message.result)
    }
  }

  private onClosed(info: ExitInfo): void {
    this.skillGeneration++
    this.skillPaths.clear()
    this.ambiguousSkills.clear()
    this.skillCatalogue = undefined
    this.openingTurn = undefined
    this.openApprovals.clear()
    this.left.clear()
    const closed = new ConnectionClosed(info)
    for (const entry of this.pending.values()) {
      entry.cleanup()
      entry.reject(closed)
    }
    this.pending.clear()
    const turn = this.turn
    if (turn) this.resetTurnState(turn)
    else {
      this.startedItems.clear()
      this.output.clear()
      this.mcpCalls.clear()
    }
    turn?.reject(closed)
    this.releaseWaits()
    for (const release of [...this.appliedWaits]) release()
    this.handlers.exit(info)
  }
}
