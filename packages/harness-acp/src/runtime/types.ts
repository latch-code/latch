/** The constants and the in-memory shapes the ACP runtime (`../runtime.ts`) and its parts share. */
import type { ReasoningTimer, RunClock } from '@latch-code/core/node-kit'
import type {
  Approval,
  AttachmentRef,
  DriverTaskDetail,
  HarnessPluginReport,
  Message,
  RunEnd,
  SessionCommand,
  SessionSkill,
  TaskStatus,
  TokenUsage,
  BackgroundWork,
  UnrecognizedRequests,
} from '@latch-code/protocol'
import type {
  CreateTaskInput,
  ExternalSessionLoad,
  ExternalSessionPlace,
  McpServerLease,
  McpStartFailure,
  ModelGatewayLease,
  ModelRoute,
  ProjectFolder,
  ToolGatewayLease,
} from '@latch-code/sdk'
import type { AntigravityParentTurnProgress, AntigravityStorePlace } from '../antigravity-store.ts'
import type { Capture } from '../history.ts'
import type { ToolState } from '../mapping.ts'
import type { ReportedCommand } from './command-policy.ts'
import type { LaunchFolders } from '../permission.ts'
import { CARRY_METHOD, FORK_METHOD, type PermissionOption, type RpcId, type TurnTokens } from '../protocol.ts'
import type { StoredRow } from '../rows.ts'
import type { AcpState as AcpStateOf, AcpTask as AcpTaskOf } from '../store.ts'
import type { Child } from '../subagents.ts'
import type { SessionOpening } from '../telemetry.ts'
import { GENERATED_IMAGE_BYTES } from '../wires/codex-images.ts'
import type { ProtocolTrace } from '../wires/trace.ts'
import type { AgentWire } from '../wires/types.ts'
import type { ProcessOrigin } from './process-origin.ts'

export interface RowSnapshot {
  revision: number
  /** The stored rows, and as readers see them: the same array unless a live subagent can be stopped (`stopsKey`). */
  rows: readonly StoredRow[]
  stopsKey: string
  shown: readonly StoredRow[]
}

/** What `detail` keeps between reads until the session's static revision moves. */
export type DetailStaticFields = Pick<
  DriverTaskDetail,
  | 'usageReport'
  | 'windowSteps'
  | 'contextEvents'
  | 'commands'
  | 'skills'
  | 'skillsTruncated'
  | 'plan'
  | 'goal'
  | 'config'
  | 'startChoices'
  | 'contextCleared'
  | 'autoContinue'
>

export type AcpTask = AcpTaskOf<StoredRow>
export type AcpState = AcpStateOf<StoredRow>

export const CLIENT_VERSION = '0.1.0'
export const CANCELLED_OUTCOME = { outcome: { outcome: 'cancelled' } }
/** The requests that put an agent session on a process, as the log names them. */
export const SESSION_OPENINGS: Readonly<Record<string, SessionOpening>> = {
  'session/new': 'new',
  'session/resume': 'resumed',
  'session/load': 'loaded',
  [FORK_METHOD]: 'forked',
  [CARRY_METHOD]: 'carried',
}
/** A read of the catalogue says nothing worth a long wait: it fails as 「没查到」 and the draft can still start. */
export const READ_TIMEOUT_MS = 20_000
/** Adding to a turn is answered at once or not at all: past this its result is unknown. */
export const STEER_TIMEOUT_MS = 30_000
/** A read of the harness's own configured start mode holds up a start: past this the start keeps the strictest mode. */
export const CLI_START_MODE_TIMEOUT_MS = 5_000
// An idle pool target, never a reason to reject or interrupt a turn.
export const PROCESS_POOL_TARGET = 8
export const MAX_CUSTOM_MODELS = 32
export const MAX_CUSTOM_MODEL = 256
export const COMMAND_NAME_LIMIT = 200
export const QUEUE_MESSAGE_LIMIT = 200
/** Updates that are the turn's output: the request they answer has left the Harness's queue. */
export const QUEUE_ENDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update'])
export const UNRECOGNIZED_METHOD_LIMIT = 200
/** Plans an agent may name by ID in one turn (`plan_update`); one past them is not taken. */
export const PLANS_PER_TURN = 16
/**
 * How often a running call's output alone moves the session's revision and notifies the Host: a notice has the whole
 * output sent to everyone who watches, so it waits this long for every `OUTPUT_NOTIFY_UNITS` of it.
 */
export const OUTPUT_NOTIFY_MS = 125
export const OUTPUT_NOTIFY_UNITS = 8 * 1024
export const OUTPUT_NOTIFY_MOST_MS = 1_000
/** Fields of a tool update that only carry its output (and its running status). */
export const OUTPUT_FIELDS: ReadonlySet<string> = new Set(['sessionUpdate', 'toolCallId', 'status', 'content', 'rawOutput'])
export const UNRECOGNIZED_METHODS = 8
export const UNRECOGNIZED_PARAMS_LIMIT = 2000

/** What a process reports from the moment its agent begins a turn by itself until the runtime says whether it takes it. */
export interface HeldTurn {
  reports: Array<{ method: string; params: unknown; ofTurn?: true | undefined }>
  /** Once the reports are applied, or dropped with the turn: what the agent asks meanwhile waits for it. Never rejects. */
  answered: Promise<void>
}

/** The agent process of one session (or of a removed session being deleted) and what `initialize` reported. */
export interface Live {
  /** Latch task this process serves; also names its private temporary directory. */
  key: string
  /**
   * The definition this process runs as when it is not this one (`AcpRecord.account`): what it reports of a login or
   * limits is that account's, never this definition's.
   */
  account?: string
  /** Started by `warm` and not yet used by a turn: its failures do not count toward the Harness's crash pause. */
  warmOnly?: true
  /**
   * It has said how its own login stands in ACP's way, in a state Latch can read (an answer to `auth/status` or an
   * `auth/status_update`): from then on nothing is inferred from what its sessions do. Announcing the query is not
   * that, since the answer may be a state Latch does not know, an error or nothing.
   */
  statedLogin?: true
  /** The ACP session that actually received render_ui when it bound on this process. */
  uiSession?: string
  wire: AgentWire
  commandCache?: { directory: string; confirmed: Confirmed; ordinal: number; plugins?: HarnessPluginReport }
  initialized: boolean
  /** When its start began, in clock milliseconds, and how long it took to the end of its handshake. */
  startedAt: number
  handshakeMs?: number
  origin: ProcessOrigin
  /** Its protocol trace, where the owner turned tracing on (`AcpAgentOptions.protocolTrace`). */
  trace?: ProtocolTrace
  /** Attachment input went to the wire, even if its acknowledgment was lost and no message records it. */
  receivedAttachments?: true
  /** What the agent's answer to initialize said beside ACP's fields, for a profile that reads it (Grok's models). */
  startMeta?: unknown
  capabilities: {
    resume: boolean
    /** `session/list`, which only bringing in an earlier session uses. */
    list: boolean
    load: boolean
    delete: boolean
    close: boolean
    additionalDirectories: boolean
    images: boolean
    embeddedContext: boolean
    /** `_session/steering` adds text to a running turn. */
    steer: boolean
    steerAttachments: boolean
    /** The agent logs out when asked. */
    logout: boolean
    /** The agent announced that it pushes `_auth/status_update` (`_meta.authStatus`). */
    authStatus: boolean
    /** The agent announced ACP's `agentCapabilities.quota` (`quota/status` and `quota/status_update`). */
    quota: boolean
  }
  authMethods: Array<{ name: string; description?: string }>
  agentVersion?: string
  /**
   * ACP session → Latch task. Updates for unbound sessions, including the replay of a session's own load, are discarded,
   * except an in-flight bind's command report and the replay of an earlier session being brought in (`capture`).
   */
  sessions: Map<string, string>
  /** Only during a bind. A new session's ACP ID is known only when its setup request answers. */
  openingCommands?: {
    sessionId?: string
    reports: Map<string, SessionCommand[]>
    skills?: Map<string, { skills?: SessionSkill[]; skillsTruncated?: true; plugins?: HarnessPluginReport }>
    onReport?: (sessionId: string) => void
  }
  /**
   * By ACP session, every name its last report gave a command, aliases included, with the hidden ones and those past the
   * display limit. A prompt that starts with one goes alone: an agent takes a command only at the start of a message.
   */
  commandNames?: Map<string, ReadonlyMap<string, ReportedCommand>>
  /** Reports from the process-local permission service, including sessions not yet bound by their ACP response. */
  processModes?: Map<string, string>
  /** The last turn sent to it was a person's own (`CreateTaskInput.ownTurns`): it may begin turns by itself until one is stopped. */
  ownTurns?: true
  heldTurn?: HeldTurn
  /** Dedicated to exactly one text-only consultation; its successor must spawn again. */
  consultationRun?: string
  consultationExecution?: string
  consultationSessions?: Set<string>
  launchMode?: string
  launchThinking?: { model: string; value: string }
  /** Metadata digest of the harness CLI's user configuration when this process started. */
  configHash?: string
  /** The `session/load` of an agent's earlier session, whose replay is kept while it runs. */
  capture?: Capture
  /** Subagent sessions the agent announced on a bound session, by their ACP session. */
  children: Map<string, Child>
  /** Nested Antigravity subagent UUIDs observed in child transcripts, mapped to their top-level parent `Child` and title. */
  nestedAntigravityChildren?: Map<string, { parent: Child; title: string }>
  /** Active standing background tasks (e.g. Antigravity `/schedule` cron jobs or daemons) that keep `live` from passive eviction, by their ID. */
  standingBackgroundTasks?: Map<string, BackgroundWork>
  /** What the harness last reported to go on with in the background (`BACKGROUND_UPDATE`), without its subagents that have rows. */
  backgroundWork?: readonly BackgroundWork[]
  /** The MCP servers of Latch's each session was given, by ACP session, for a profile that removes them (`mcpRemoval`). */
  latchMcp?: Map<string, string[]>
  idleTimer?: NodeJS.Timeout
  /** For choosing which idle process to stop when the process limit is reached. */
  lastUsed: number
  /** Methods already recorded in the transcript while no turn was running. */
  unrecognizedMethods?: Set<string>
  /** Lines of requests the profile answered before the process's session was recorded, written in once it is. */
  heldNotes?: string[]
  /** The process's token to the Host's gateway, for a session on a route; revoked when the process ends. */
  gateway?: ModelGatewayLease
  gatewayMeta?: Record<string, unknown>
  /**
   * The token of the session's `latch-browser` server to the Host's tool gateway: a fresh one each time the session is
   * opened, resumed, loaded or forked on a process; revoked when the next is issued, when the process ends and when the
   * turn is stopped its calls end.
   */
  tools?: ToolGatewayLease
  /** The tokens of the session's own MCP servers' `latch-mcp` bridges on this process, renewed as `tools` is. */
  mcp?: McpServerLease[]
  /** Last parent transcript progress observed at turn settlement (`reactiveSubagentWakeup`), used as baseline for late wakeups. */
  lastParentTurn?: AntigravityParentTurnProgress
}

/** How long 读取 of a harness's own MCP servers waits: the harness starts each one, `npx` downloads included. */
export const MCP_READ_MS = 60_000
/** A harness is asked for its limits no more often than this, however many sessions open or turns end. */
export const QUOTA_ASK_FLOOR_MS = 5 * 60_000
export const QUOTA_ASK_TIMEOUT_MS = 15_000
/** What someone looking finds known this recently is not asked again. */
export const QUOTA_FRESH_MS = 5 * 60_000
/** Reads for someone looking start no more often than this; a person's 重试 no more often than the second. */
export const QUOTA_LOOK_FLOOR_MS = 60_000
export const QUOTA_RETRY_FLOOR_MS = 10_000
/** One read for someone looking, a process's start included. */
export const QUOTA_LOOK_MS = 30_000
/** After the harness said no plan limits apply (or that it cannot say), someone looking does not ask again this soon. */
export const QUOTA_NONE_MS = 30 * 60_000

/** Why a Latch MCP server did not start, as the session says it. */
export const MCP_FAILURE_TEXT: Readonly<Record<McpStartFailure, string>> = {
  'spawn-failed': '命令无法启动',
  exited: '进程已退出',
  timeout: '30 秒内没有完成初始化',
  protocol: '它的回答不是 MCP',
  'list-failed': '没有列出工具',
  'output-too-large': '输出过大',
  'auth-required': '需要登录（尚未实现）',
  unreachable: '无法连接',
  refused: 'Latch 没有连接这个地址',
}

interface Segment {
  codexPhase?: Message['codexPhase']
  id: string
  text: string
  reasoning: string
  acpMessageId?: string
  /** When its first chunk arrived, in clock milliseconds. */
  createdAt: number
  reasoningTimer: ReasoningTimer
}

/** Keep at most the base64 payload of eight full-size pictures awaiting the Host's serial writer. */
export const PENDING_IMAGE_BYTES = 8 * Math.ceil(GENERATED_IMAGE_BYTES / 3) * 4
export const IMAGE_BACKLOG = '图片未保存：等待写入的图片过多，请稍后重试'

export interface Run {
  /** This first prompt depends on the Host's conversation reference tool. */
  needsToolGateway?: true
  /** Host reauthorization for this one delegated turn. Never saved or inherited by the next prompt. */
  authorizeConsultation?: () => void
  recordConsultationGuard?: CreateTaskInput['recordConsultationGuard']
  /** `TaskSummary.runId` once the turn is recorded; a cancel naming another run leaves this one alone. */
  id: string
  /** `finishTurn` has written how this turn ended into the session (status, outcome and notes): nothing may end it again. */
  outcomeRecorded?: true
  /** The turn's end has been counted and given its `turn-end` line, by `finishTurn` or by the guard: never twice. */
  endReported?: true
  taskId: string
  seq: number
  prompt: string
  /** Host-proven current user text, before file references, seed and brief; absent after unproven SDK input. */
  userText?: string
  /** With it: how much of the end of `prompt` is the person's message and its file references; Latch added the rest. */
  ownLength?: number
  /** Host execution-side guide for this turn only. */
  turnGuide?: string
  /** The process may begin turns by itself after this one (`CreateTaskInput.ownTurns`). */
  ownTurns?: true
  /** Nobody pressed anything for it: a schedule, or what another Agent sent. */
  unattended?: true
  /** The prompt is one of the harness's commands, sent alone. */
  nativeCommand?: true
  /** With it: after the command the harness's model sees none of the conversation (`CommandPolicy.clears`). */
  clearsContext?: true
  /** With it: by the command the person names the session (`CommandPolicy.renames`); the name, once it was reported. */
  renames?: true | string
  /**
   * The person let the harness leave its plan or switch its mode, by an answer that names no mode: the next change it
   * reports is the one they allowed (`next`), or that change was reported (`reported`).
   */
  modeAllowed?: 'next' | 'reported'
  /** A turn the harness began by itself, until its record is written: what it asks waits for this. Never rejects. */
  admission?: Promise<void>
  attachments?: AttachmentRef[]
  attachmentController?: AbortController
  sensitiveOutput?: boolean
  pendingImageBytes?: number
  imageChain?: Promise<void>
  live?: Live
  acpSessionId?: string
  /** session/prompt was written; updates from now on belong to this turn. */
  sent: boolean
  cancelRequested: boolean
  /** When the stop was first asked for, in clock milliseconds. */
  cancelledAt?: number
  activity: NonNullable<DriverTaskDetail['activity']>
  /** From the prompt to the turn's end, with the approval wait. */
  clock: RunClock
  /** The user message of this turn, once recorded; it carries the turn's times when the turn ends. */
  userMessageId?: string
  /** The last change of visible output, in clock milliseconds. */
  lastOutputAt?: number
  /** The first one. */
  firstOutputAt?: number
  /** Asks this turn has put to the person. */
  approvalsAsked?: number
  /** The last sign of life: anything the agent sent about this session, or the start of a phase. */
  lastEventAt: number
  /** The call the `tool` phase names. */
  runningTool?: ToolState
  /** Why the turn ended, when its process did. */
  end?: RunEnd['reason']
  /** Questions this turn has put to the person and still waits on: a stop, cancel_request, or the turn's end withdraws them. */
  asking?: Set<{ controller: AbortController; rpcId?: RpcId; nonBlocking?: boolean }>
  /** The note that says why the turn failed, and the error's code, so a client offers the next step that fits; `Message.resetsAt`. */
  failure?: { note: string; code: string; resetsAt?: string }
  /** The session's goal and mode when the prompt went out. */
  before?: { goal: AcpTask['goal']; mode: string | undefined }
  /** Notices that came while a reply was being written: they go after that piece. */
  heldNotices?: Message[]
  unrecognized?: UnrecognizedRequests
  /** Methods already recorded in the transcript for this turn. */
  unrecognizedMethods?: Set<string>
  segment?: Segment
  /** A tool or another item can settle the visible row before Codex finishes that item. Scoped to this turn. */
  openCodexRows?: Map<string, { index: number; id: string }>
  /** Per-step sequence numbers recorded in `task.windowSteps` during this turn, keyed by the wire's step identifier. */
  stepSequences?: Map<string, number>
  stepFreshRecorded?: true
  graceTimer?: NodeJS.Timeout
  /** System notes appended once the turn settles, after its last reply. */
  notes: string[]
  /** Background subagents still running while `session/prompt` waits or after `end_turn` (`reactiveSubagentWakeup`). */
  awaitingSubagents?: number
  /** Non-subagent background tools (`run_workflow`, backgrounded `run_command`, `swarm add`) launched per wakeup wave. */
  awaitingBackgroundTools?: Map<string, { wave: number; label: string }>
  /** Byte size of the parent Antigravity transcript before this turn, scoping `invoke_subagent` recovery to this turn. */
  parentLogStartOffset?: number
  /** Per-run Antigravity store cache shared across in-prompt polling, settlement and reactive waits. */
  subagentPlace?: AntigravityStorePlace
  /** Active in-prompt poller syncing Antigravity subagent transcripts while `session/prompt` stays open. */
  subagentPollTimer?: NodeJS.Timeout
  subagentPollInFlight?: boolean
  /** Last time the parent emitted visible output or a non-subagent tool call while `session/prompt` was open. */
  subagentLastParentAt?: number
  /** True once the turn's `session/prompt` request has resolved, stopping in-prompt subagent polling. */
  promptSettled?: boolean
  reactivePhase?: boolean
  /** True when this run was re-entered automatically from an unsolicited reactive wakeup after an idle gap. */
  reactiveOnly?: boolean
  reactiveBaselineMs?: number
  wakeupEventAt?: number
  wakeupWave?: number
  lastWakeupKind?: 'thought' | 'tool' | 'text'
  wakeupTurnEnded?: boolean
  wakeReactiveWait?: () => void
  /** In-flight or accepted additions sent since the last visible output, without commands carried out. A definite refusal removes only its own ID. */
  steersSinceOutput?: Set<string>
  /** Active `session/prompt` handoff state for harnesses whose concurrent `session/prompt` steers the turn (`promptSteer`). */
  promptTurn?: PromptTurn
  /** Usage observed on earlier `max_tokens` continuation sub-prompts within this turn. */
  continuationUsage?: TurnTokens
  /** Gateway requests of the process when the prompt was sent, for a session on a route. */
  gatewayMark?: number
  /** The row that says the Harness asks its model's service again: gone at the next output. */
  retryRow?: string
  /** Of an unattended run, as long as it says so. */
  retryTimer?: NodeJS.Timeout
  /** The Harness says the person waits in its service's queue (`RunLive.harnessQueue`); gone at the turn's first output. */
  queue?: { position?: number; message?: string }
  /** The session's tokens before this turn, and this turn's as the Harness reported them (`TurnStats.usage`). */
  tokens?: {
    base?: TokenUsage
    sessionBase?: TokenUsage
    startedAtZero?: boolean
    total?: TokenUsage
    turn?: TokenUsage
    stream?: { outputTokens: number; ms: number }
    scope?: 'session' | 'turn'
  }
  /** The model calls of this turn that the agent reported one by one (`HarnessProfile.callUsage`), summed; `unknown` once a sum is not exact. */
  calls?: TurnTokens | 'unknown'
  /** What the Harness said the session's login had cost when the turn began, for the turn's own part. */
  costBase?: { amount: number; currency: string }
  /** The latest session cost actually reported during this prompt. Silence and an explicit zero differ. */
  costReport?: { amount: number; currency: string }
  /** Ended because the Host itself is stopping (before `close()` runs), never a person's cancel. */
  hostStopped?: true
  done: Promise<void>
  resolveDone(): void
}

export interface Permission {
  approval: Approval
  /** When it was asked, in clock milliseconds. */
  askedAt: number
  live: Live
  rpcId: RpcId
  taskId: string
  tool: ToolState
  /** Asked by this subagent: its call is a step of the subagent's row. */
  child?: Child
  /** The name of a subagent that `child` started, when that one asks: it has no row of the session's. */
  nested?: string
  /** Asked after its turn ended: the session's status once nothing waits. */
  statusAfter?: TaskStatus
  /** Everything the agent offered; only `visible` options can be chosen. */
  options: PermissionOption[]
  visible: PermissionOption[]
  /** Allowing it lets the harness switch its mode. */
  switches?: true
  claimed: boolean
  answer(result: unknown): void
  fail(error: Error): void
}

/**
 * A turn of a harness whose concurrent `session/prompt` steers it (`promptSteer`): the request that owns the rest of the
 * turn, and the handoff to the next one while it is pending.
 */
export interface PromptTurn {
  current: Promise<unknown>
  /** Called by the wire with an owning request's answer, before it handles anything the agent wrote after it. */
  superseded?: (result: unknown) => void
  /** Settles once a pending handoff decided which request owns the turn; a later addition waits for it. */
  handoff?: Promise<void>
  /** What the superseded requests reported, counted with the turn's own answer. */
  usage?: TurnTokens
  settled?: boolean
}

export type Settled = { ok: true; value: unknown } | { ok: false; error: unknown }

export interface Binding {
  live: Live
  acpSessionId: string
}

/**
 * What a new process would launch: `hash` covers the project configuration, `definitionHash` only the definition. The
 * session's own parts the hash also covers come with it, so a process started from it is checked against all of them.
 */
export interface Launch {
  command: string
  hash: string
  definitionHash: string
  bindingHash: string
  launchMode?: string
  folders?: LaunchFolders
  route?: ModelRoute
  /** The other account's ID; absent for this definition. */
  account?: string
}

/** The launch on record for a session, stored with it when it started. */
export interface Confirmed {
  launchHash?: string
  definitionHash?: string
  bindingHash?: string
  launchMode?: string
  /** The definition the session runs as when it is not the owner (`AcpRecord.account`), which the launch covers. */
  account?: string
  /** The other folders the agent receives, which the launch covers. */
  folders?: LaunchFolders
  /** The gateway route the launch covers. */
  route?: ModelRoute
}

/** A previewed launch: its definition part, and the folders it passes (`''` for none). */
export interface Previewed {
  definitionHash: string
  folders: string
}

/** The project a new session works in, as it records it. */
export interface Scope {
  workspaceId: string
  /** Every folder of the session in order, as the Host registered them; `[0]` is at `cwd`. */
  folders: ProjectFolder[]
  /** The folders the agent receives besides `cwd`; absent when there are none. */
  passed?: LaunchFolders
}

/** A mode change Latch requested and is waiting on; the agent's reports meanwhile are measured against `allowed`. */
export interface ModeChange {
  /** The mode being left and the one requested. */
  allowed: Array<string | undefined>
  /** Last mode the agent reported while the change was open, including in its response. */
  reported?: string
}

/** An earlier session of the agent, loaded on a process of its own for a preview or an adoption. */
export interface ExternalLoad {
  /** The process's key. */
  key: string
  place: ExternalSessionPlace
  scope: Scope
  launch: Launch
  load: ExternalSessionLoad
}

export interface Adopted {
  sessionId: string
  launchHash: string
  messageCount: number
  droppedBefore: number
}

export const TASK_ID = /^task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** Recorded, and shown, as the observed mode when the agent stops reporting a mode it reported before. */
export const UNREPORTED_MODE = '未报告'
/**
 * The ACP tool kinds that only look: in 只看不改 these are all a subagent may be allowed. Any other kind, `other`, a
 * missing one or one Latch does not know may change something, so it is refused as edits and commands are.
 */
export const LOOKING_KINDS = new Set(['read', 'search', 'think', 'fetch'])
/** How long a turn waits for its browser calls to settle: the broker's 5 s for the desktop app, and a margin. */
export const TOOL_SETTLE_MS = 7_000
/** How long after the person asked for a stop they may end the process instead (`CancelOptions.force`). */
export const FORCE_STOP_AFTER_MS = 2_000
/** Past this many, a notice no longer waits for the reply being written. */
export const HELD_NOTICES = 20

/** Recently previewed launch fingerprints kept to tell, at start, which part of a refused one changed. */
export const PREVIEWS = 64
export const DEFINITION_LOOKUP_MS = 5_000
