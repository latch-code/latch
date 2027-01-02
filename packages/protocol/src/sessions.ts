import type { TaskHistory } from './task-history.ts'
import type { LatchUiDocument, McpAppMeta } from './generative-ui-types.ts'
import type { SessionOrigin } from './apps.ts'
import type { FileChange, FileObservationReason } from './files.ts'
import type { FileMention } from './file-refs.ts'
import type { AttachmentRef } from './attachments.ts'
import type { PromptQueueItem } from './features.ts'
import type { AgentQuestion, QuestionResult } from './questions.ts'
import type { ScheduleResult } from './automations.ts'
import type { AgentBrief, SessionAgentRef } from './custom-agents.ts'
import type { GatewayLoss } from './gateway-translations.ts'
import type { TurnSpend } from './model-usage.ts'
import type { BoardPlace, BoardPriority } from './board.ts'
import type { AgentRoomMembership } from './agent-rooms.ts'
import type { ProjectCoordinatorMembership } from './project-coordinators.ts'
import type { SessionReviewMembership } from './session-reviews.ts'
import type { TeamMembership } from './teams.ts'
import type { SessionWake } from './github.ts'

/** The Host measures a trimmed session prompt in UTF-16 code units, including inline reference source text. */
export const SESSION_PROMPT_CHARS = 16_000
/** Upper bound on grants in the Host's reference journal, including unbound drafts. */
export const MAX_CONVERSATION_REFS = 1024
export const CONVERSATION_REFERENCE_TOOL_NAME = 'read_conversation_reference'
/** Only these fixed failure messages may be copied from the MCP result into a Codex tool row. */
export const CONVERSATION_REFERENCE_ERRORS = {
  invalid: '读取参数有误。请先只传 reference，值为本轮消息里的一个 [conversation-ref:UUID] 或其中的 UUID。',
  missing: '本轮消息里没有这条引用。请核对本轮的引用标记，缺少时请让用户重新引用会话。',
  query: '搜索词过长。请将 query 缩短到 160 个字符以内。',
  pagination: '分页参数有误。首次读取请省略 cursor 和 offset，续读请将上次的 nextCursor 传给 cursor。仅旧版 nextOffset 可用作 offset。',
  unavailable: '这条引用不可用，请重新选择可读取的会话。',
  verification: '引用设备的验证已过期。请在原设备重新验证并引用会话。',
  index: '引用索引无法读取，请重新选择会话。',
  failed: '未能读取引用的会话，请稍后重试。',
} as const

/** Where a command a Harness lists comes from. */
export type SessionCommandScope = 'project' | 'user' | 'plugin' | 'mcp'

export interface SessionCommand {
  name: string
  description?: string
  inputHint?: string
  /**
   * Latch runs it through the harness's own protocol rather than sending its text, and only while no turn runs: sent
   * meanwhile, it waits in the queue for the turn to end.
   */
  idleOnly?: true
  /** Other names the Harness takes for the same command. */
  aliases?: string[]
  /** Absent: the Harness's own. */
  scope?: SessionCommandScope
  /**
   * The Harness carries it out wherever it stands alone in a message. Absent: only as the message's first word, so a
   * client that takes it after other words puts it there.
   */
  inline?: true
}

/** Public skill suggestions. Native paths and contents stay inside the owning wire. */
export interface SessionSkill {
  name: string
  description?: string
  /** `$name`, `/skill:name` or `/name`, as the Harness takes it. */
  invocation: string
  scope?: 'project' | 'user' | 'system' | 'admin' | 'temporary'
}

/**
 * Why a command of the Harness's own is not sent (`command-refused`). It would change something Latch could not follow
 * or its permissions would no longer hold: the permission mode, the folders, the login, the Harness's own settings, the
 * extensions it trusts, what leaves this computer, what is kept as a plain file (`secrets`), the session underneath, the
 * program itself, or paid cloud work.
 * `terminal`: only the Harness's terminal has it; over its machine interface it would reach the model as words.
 */
export const COMMAND_REFUSALS = [
  'mode',
  'folders',
  'login',
  'settings',
  'extensions',
  'publish',
  'secrets',
  'session',
  'program',
  'cloud',
  'terminal',
] as const
export type CommandRefusal = (typeof COMMAND_REFUSALS)[number]
/** The control of Latch's that does what a refused command does. */
export const COMMAND_CONTROLS = [
  'model',
  'permission',
  'new-session',
  'account',
  'folders',
  'rename',
  'fork',
  'ask',
  'review',
  'changes',
  'usage',
  'mcp',
  'history',
  'copy',
  'stop',
  'delete',
] as const
export type CommandControl = (typeof COMMAND_CONTROLS)[number]

/** Browser-safe product state, independent of a particular harness driver. */
export type TaskStatus = 'idle' | 'running' | 'waiting-approval' | 'cancelled' | 'failed' | 'interrupted'
export type TaskMode = 'chat' | 'agent'

/**
 * Tokens a model step used. `inputTokens` counts all input (cached input included) and `outputTokens` all output
 * (reasoning included), so older clients still compare them; the optional parts say how much of each was a cache read,
 * a cache write or reasoning, when the provider reported it.
 */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  /** Part of `inputTokens` read from the provider's prompt cache. */
  cacheReadTokens?: number
  /** Part of `inputTokens` written to the provider's prompt cache. */
  cacheWriteTokens?: number
  /** Part of `outputTokens` spent on reasoning. */
  reasoningTokens?: number
}

/** What a turn took, recorded by the Host on the user message that opened it. Times are ISO strings. */
export interface TurnStats {
  /** Last measured context size in use during this turn, and the capacity when the same report supplied it. */
  contextWindow?: {
    at: string
    used: number
    size?: number
    source?: ContextWindowSource
    epoch?: number
    breakdown?: ContextWindowBreakdown
  }
  /** When the turn settled; absent when it never did (a Host restart interrupted it). */
  endedAt?: string
  /** Working time: from the prompt to `endedAt`, without the time spent waiting for approvals. */
  activeMs?: number
  /** Time during the turn when at least one approval waited for a person. */
  waitMs?: number
  /** A session on a model route: what the turn sent through Latch, as the gateway counted it. */
  routed?: RoutedTurn
  /** The built-in harness: what the turn's model requests cost, when known, and a budget that is nearly used. */
  spend?: TurnSpend
  /** What the Harness reported this turn used, updated while it runs when the Harness reports as it goes. */
  usage?: TokenUsage
  /**
   * The output of the turn's model calls that only wrote text and reasoning, and how long it streamed by the Harness's
   * own times: the turn's speed. Absent when the Harness reports no such times.
   */
  stream?: { outputTokens: number; ms: number }
  /** Latest checklist or plan reported during this turn, updated while it runs and retained once settled. */
  plan?: PlanEntry[]
}

/**
 * A turn's model requests through Latch, counted by the gateway itself rather than reported by the harness. Absent when
 * none reached it.
 */
export interface RoutedTurn {
  /** Model requests that reached the gateway during the turn, refused ones included, reading the model list aside. */
  requests: number
  /** The model the session had chosen for the turn, as the service names it. */
  chosen?: string
  /** By the model the requests named, in the order they first came; at most 16. */
  models: RoutedModel[]
  /** Closed diagnostic names only; no request, response or tool contents. */
  dropped?: GatewayLoss[]
  /**
   * The built-in harness, which calls services without the gateway: only the steps a 「出错时改用」 service answered are
   * counted here, and nothing else of the turn.
   */
  direct?: true
  /** What the turn's requests cost, when known, and a budget that is nearly used. */
  spend?: TurnSpend
}

export interface RoutedModel {
  /** The model the requests named. */
  model: string
  /** The model the service's latest reply said answered them, when it named one. */
  used?: string
  requests: number
  /** Of `requests`, those with no complete reply: Latch refused it, the service failed, or the harness gave up waiting. */
  failed?: number
  /**
   * Of `requests`, those whose reply reported tokens; `usage` sums those, and what a failed request's reply reported
   * before it broke off (the service bills it).
   */
  measured?: number
  /** Of `requests`, those still under way when the turn ended: their results are not counted. */
  open?: number
  usage?: TokenUsage
  /** With `fallback`: the 「出错时改用」 service whose reply came back last, by ID. Absent: the session's own service answered. */
  provider?: string
  /** Of `requests`, those a 「出错时改用」 service answered. */
  fallback?: number
}

export const CONTEXT_WINDOW_CATEGORY_IDS = [
  'system_prompt',
  'system_tools',
  'mcp_tools',
  'mcp_instructions',
  'mcp_tools_deferred',
  'system_tools_deferred',
  'custom_agents',
  'memory_files',
  'skills',
  'messages',
  'autocompact_buffer',
  'compact_buffer',
  'free_space',
] as const

export type ContextWindowSource = 'claude-sdk' | 'acp'

export interface ContextWindowCategory {
  kind: 'used' | 'free' | 'buffer' | 'deferred'
  /** A stable SDK ID. Unrecognized rows are grouped by kind and carry no ID or title. */
  id?: (typeof CONTEXT_WINDOW_CATEGORY_IDS)[number]
  tokens: number
}

/** Nested counts within the reported Messages row, in tokens. */
export interface ContextMessageBreakdown {
  toolCalls?: number
  toolResults?: number
  attachments?: number
  assistantMessages?: number
  userMessages?: number
  redirectedContext?: number
  unattributed?: number
}

export interface ContextWindowBreakdown {
  /** The Claude SDK's full breakdown, from the same query as this window estimate. */
  measurement: 'full'
  categories: ContextWindowCategory[]
  messageBreakdown?: ContextMessageBreakdown
  /** Token usage from the last provider response, on a different basis from the current window estimate. */
  providerUsage?: TokenUsage
}

export const CONTEXT_EVENT_LIMIT = 32
export const CONTEXT_WINDOW_HISTORY_LIMIT = 32

export interface ContextCompactionEvent {
  /** Latch-generated identifier. */
  id: string
  /** When this explicit compaction was first reported to Latch. */
  at: string
  /** Message.id of the user input whose turn was running when the event arrived, when known. */
  turnId?: string
  source: ContextWindowSource
  status: 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  trigger?: 'auto' | 'manual'
  beforeTokens?: number
  afterTokens?: number
  durationMs?: number
}

/** What an agent reported about its context window and cost. */
export interface UsageReport {
  contextUsed?: number
  contextSize?: number
  contextSource?: ContextWindowSource
  /** Window samples with different epochs include an explicit compaction or a fresh context between them. */
  contextEpoch?: number
  breakdown?: ContextWindowBreakdown
  /** Latch filled in the routed model's configured capacity when the Harness supplied no reliable size. */
  configuredContextSize?: true
  cost?: { amount: number; currency: string }
  /** When the agent last reported it. */
  at: string
}

/** A session as a driver reports it; the Host adds which harness owns it (`TaskSummary`). */
export interface DriverTaskSummary {
  /** Plugins whose tools the session's agent may use. */
  pluginIds?: string[]
  /** A session of an assistant or of a group chat, which Latch no longer runs: private, and it only opens to be read. */
  personal?: { assistantId: string; groupId?: string }
  /** One of 我的 Agent; absent on a Code session and on a chat with a kept 通用 (`generalChat`). Fixed once it starts. */
  agent?: SessionAgentRef
  /** It received private context with no agent named, such as a kept 通用's chat, an automation's run or a fork of a private session: reading it takes the same scope as an agent. */
  agentPrivate?: true
  /** The automation this session is a run of. */
  automationId?: string
  /**
   * A conversation with a kept 通用 in 我的 Agent (started with `customAgentId: 'general'`): it names no `agent`, but it
   * belongs to 我的 Agent rather than Code. Host metadata; a driver's claim is dropped.
   */
  generalChat?: true
  /** GitHub started this session for an Agent (docs/ARCHITECTURE.md#按事件自动开始). Host metadata; a driver's claim is dropped. */
  wake?: SessionWake
  /** The plugin page that started this session (Host metadata; a driver's claim is dropped). */
  origin?: SessionOrigin
  /** Host-derived count only; question bodies remain in gated detail. Absent on older Hosts. */
  pendingQuestions?: number
  /** Opaque previous-command report version; ordinary message updates do not change it. Not a capability claim. */
  commandsVersion?: string
  id: string
  title: string
  status: TaskStatus
  updatedAt: string
  /** When the session was created; absent on sessions created before the Host recorded it. */
  createdAt?: string
  cwd?: string
  model?: string
  /** Built-in harness: the thinking level `model` runs with; absent, the model's own default. */
  effort?: string
  /** Missing on historical tasks; those retain the original Agent behavior. */
  mode?: TaskMode
  /**
   * The definition (`harnessId` of another account of the same preset) the session now runs as, when it is not the one
   * that owns it. Absent: the owner.
   */
  account?: string
  /** Provider of `model` when the harness runs on the Host's model providers. */
  providerId?: string
  /**
   * A harness with its own models whose requests Latch forwards to one of its model services, fixed when the session
   * started: the service and the model chosen then. `bypassed`: a turn had a reply without a request through Latch.
   * `name`: the service's name in 设置 › 模型, absent once it is deleted; `off`: it is turned off there. `fallbacks`: what
   * the chosen model falls back to, fixed with the route, each with its service's name while it exists.
   */
  modelRoute?: {
    providerId: string
    model: string
    bypassed?: true
    name?: string
    off?: true
    fallbacks?: Array<{ providerId: string; model: string; name?: string }>
  }
  /** Host-level session metadata; it applies to every harness. */
  pinned?: boolean
  archived?: boolean
  /** Free labels the person gave; filters only, they never trigger anything. Host metadata; a driver's claim is dropped. */
  tags?: string[]
  /** 高 or 低; absent is 中. Set by a person only. Host metadata; a driver's claim is dropped. */
  priority?: BoardPriority
  /** One line on its board card (`CARD_NOTE_CHARS`), set by a person; display only, never sent to the session. */
  note?: string
  /** The Host's group for this session, which rows, counts and the board read. Host-derived; a driver's claim is dropped. */
  board?: BoardPlace
  /**
   * The 待办 this session belongs to (`AppSnapshot.items`). Host-derived; a driver's claim is dropped. Left out on a
   * session that is not private in a private 待办, so a device that may not read the 待办 never learns of it.
   */
  itemId?: string
  /** The team this session is a member of. Host-derived; a driver's claim is dropped. */
  teamOf?: TeamMembership
  /** The cross-agent review this session runs for. Host-derived; a driver's claim is dropped. */
  reviewOf?: SessionReviewMembership
  /** The Agent Chat Room this backing session belongs to. Host-derived; a driver's claim is dropped. */
  roomOf?: AgentRoomMembership
  /** A project conversation, separate from both ordinary Code and the Agent's fixed chat. Host-derived. */
  projectCoordinatorOf?: ProjectCoordinatorMembership
  /** Accumulated model usage reported by the provider or agent. */
  usage?: TokenUsage
  /** L1: Latch asks before each risky tool call. L3: the harness runs unsandboxed (full access). */
  level?: 'L1' | 'L3'
  /** The harness changed its own permission mode; the session no longer accepts input. */
  permissionDrift?: true
  /** The project the session was started in (`default` for the start directory). Absent on sessions from before projects had several folders. */
  workspaceId?: string
  /** The session's folders, frozen when it was created; `[0]` is `cwd`. Absent: the session uses `cwd` only. */
  folders?: Array<{ id: string; path: string }>
  /** Whether the harness received every folder of the project or only the primary one. */
  folderAccess?: 'all' | 'primary'
  /** Host-read, display-only Git branch or detached HEAD label; omitted when metadata cannot be verified. */
  branch?: string
  /**
   * The Host made `cwd` for this session alone, inside its default start directory (`workspaceId` is `default`). The
   * desktop may save it as a project's primary folder. Shared private helper homes do not expose this flag.
   */
  sessionFolder?: true
  /** This session was explicitly started in 创造模式 on the Host. */
  pluginCreation?: true
  /**
   * The Host made `cwd` for this session as a Git worktree of the project's folder, on a branch of its own. Files are
   * separate from the project folder's; ports, processes and local permissions are not. `unfiltered`: tracked files left
   * as Git stores them because their filter (Git LFS, for one) was not run. `removed`: the worktree was removed; the
   * session stays readable, its files are gone.
   */
  worktree?: { branch: string; unfiltered?: number; removed?: true }
  /**
   * Per-repository worktrees when a multi-folder project started with a worktree bundle. Each entry maps to a project
   * folder ID; `worktree` stays populated with the primary/summary entry for older clients.
   */
  worktrees?: TaskWorktreeEntry[]
  /** The first start of this launch in this project, the one the system sheet asks about: the timeline says what it can do. */
  firstStart?: true
  /**
   * The session's current or latest run: a new value each time `createTask` or a prompt starts one. A cancel names it,
   * so a cancel that arrives late cannot stop a run that began afterwards. Drivers that do not track runs omit it.
   */
  runId?: string
  /** Explicit driver settlement; absent for older or third-party drivers. Only completed permits automatic follow-ups. */
  runOutcome?: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  /**
   * Host-generated provenance; files remain shared with the chosen project. `moved`: the person went on with the same
   * conversation on another Harness (`from` is the one it left): the page shows the source's record above this session's
   * and lists the two as one conversation.
   */
  forkOf?: {
    taskId: string
    upToMessageId: string
    title: string
    turn: number
    prefixLength: number
    truncated?: true
    /** Only a note the Harness being left wrote for the next went across, not the record. */
    brief?: true
    moved?: { from: string }
  }
  /**
   * Host-recorded: the session was brought in from a session the harness `from` had before Latch (docs/HARNESSES.md#接入已有会话).
   * `native`: bound to that session and continued by the same harness with its own record. `text`: rebuilt from the
   * message text only (按文字重建，不是原样恢复); `prefixLength` characters of its first prompt are that text. Always private.
   */
  imported?: {
    from: string
    mode: 'native' | 'text'
    prefixLength?: number
    truncated?: true
    /** A text rebuild of this Latch session, brought in as it was, after its harness lost it. */
    fromTaskId?: string
  }
  /** Skills snapshotted for the current or latest Standard run. */
  skills?: string[]
  /** While a run is live: what it is really doing. Never stored; absent on older Hosts and from drivers that do not report it. */
  live?: RunLive
  /** What the Harness goes on with beside or after the turn (`TaskDetail.background`), counted. Never stored; absent when there is none. */
  background?: BackgroundCount
  /** How the latest run ended when that took more than a plain answer. Cleared when the next run starts. */
  runEnd?: RunEnd
}

/**
 * The live run as the Host reads it. The driver reports what the engine is doing and when it last did anything; the
 * Host adds `silenceThresholdMs` and `silent`. A silent run keeps running without user input.
 */
export interface RunLive {
  runId: string
  /**
   * `starting`: the engine's process and session are being prepared. `model`: waiting on the model. `command`: a command
   * runs. `tool`: another tool runs. `approval`: waiting on a person. `cancelling`: a stop waits for the engine to settle.
   */
  activity: 'starting' | 'model' | 'command' | 'tool' | 'approval' | 'cancelling'
  /** With `command` and `tool`, session detail only: the list can be read without opening a session's content. */
  commandName?: string
  /** Session detail only: background subagents this run still waits on after the parent prompt returned. */
  awaitingSubagents?: number
  /** When this activity began. */
  since: string
  /** A model request of this run waits for a free place. Set by the Host, never a driver. */
  queued?: true
  /** With `queued`, when it waits for a place of one service: that service, by name. Absent while it waits for the Host's own limit. */
  queuedFor?: string
  /**
   * The Harness says the person waits in its service's queue, where its plugin's offer declares it reports that
   * (`PluginHarnessOffer.queue`). Set by the driver; gone once the turn writes anything, ends or is stopped. `position`
   * from 0, when it says one. `message`: the program's own words, plain and clipped; session detail only.
   */
  harnessQueue?: { position?: number; message?: string }
  /**
   * When the run began, with the time it has spent waiting on a person: `since` restarts with each activity, so a clock
   * for the whole run reads these. Absent from drivers that do not report them.
   */
  runStartedAt?: string
  runWaitMs?: number
  runWaitingSince?: string
  /** The engine's last sign of life for this run: any update, request or result, or the start of this activity. */
  lastEventAt: string
  /** The last change of visible output. */
  lastOutputAt?: string
  /** How long this activity may stay quiet before the Host says so; absent while waiting on a person or a stop. */
  silenceThresholdMs?: number
  /** `lastEventAt` is older than the threshold. The Host announces the crossing once, as an ordinary session change. */
  silent?: true
  /** The engine sent requests Latch does not recognise; each was answered as unsupported. Absent when none. */
  unrecognized?: UnrecognizedRequests
}

/**
 * Requests of this run Latch does not recognise. While `at` is not older than `RunLive.lastEventAt` the engine has done
 * nothing since the latest one and may have stopped on it; the list is read again the moment that changes.
 */
export interface UnrecognizedRequests {
  count: number
  /** When the latest arrived. */
  at: string
  /** Session detail only: the latest request's method. */
  method?: string
  /** Session detail only: the system message that records it and what it asked. */
  messageId?: string
}

/**
 * Work in the background, counted: what ends by itself, and commands, which may run for as long as they are left (a
 * development server). Timers are in neither: nothing runs until one is due.
 */
export interface BackgroundCount {
  tasks: number
  commands: number
}

/**
 * Something a session's Harness goes on with beside or after its turn: a command it left running, a subagent, another
 * task of its own, or a timer it set. As its process last reported it: gone with the process, and never stored.
 */
export interface BackgroundWork {
  /** Names it for `POST /tasks/:id/stop-background`, while it is listed. */
  id: string
  kind: 'command' | 'agent' | 'task' | 'timer'
  /** The command line, or what the Harness calls it. */
  label: string
  since?: string
  /** The row that started it, when the session has one. */
  messageId?: string
  /** It can be stopped alone. */
  stoppable?: true
  /** A stop was sent, and the Harness has not said yet that it ended. */
  stopping?: true
}

/** A command or other tool whose result nobody can vouch for. */
export interface UnknownResult {
  /** The `Message.id` of its tool row. */
  messageId: string
  name: string
}

/**
 * `process-exited`: the engine's process ended by itself or broke its protocol limits. `forced-stop`: a stop did not
 * settle in time and Latch ended the process. `host-stopped`: the Host stopped or restarted during the run. `turn-ended`:
 * the engine ended its turn and left calls unfinished.
 */
export interface RunEnd {
  reason: 'process-exited' | 'forced-stop' | 'host-stopped' | 'turn-ended' | 'login-required'
  at: string
  /** Session detail only: what was running when it ended. These may or may not have taken effect. */
  unknownResults?: UnknownResult[]
  /** In the list and a cancel receipt, which can be read without opening a session's content: how many `unknownResults` there are. */
  unknownResultCount?: number
  /** More than the Host keeps were unknown. */
  unknownResultsTruncated?: true
}

/** The Host's answer to `POST /tasks/:id/keep-waiting`. */
export interface KeepWaitingResult {
  /**
   * `extended`: the threshold the request saw was doubled. `unchanged`: it had already moved, by a retry or another device.
   * `not-silent`: the run is not silent now. `ended`: the named run is no longer live.
   */
  outcome: 'extended' | 'unchanged' | 'not-silent' | 'ended'
  /** The threshold now in force. */
  thresholdMs?: number
}

/**
 * What a cancel did. `stopped`: this request stopped the run it named, and the run has settled. `ended`: that run had
 * already ended (or a later run had begun), so nothing was stopped.
 */
export type CancelOutcome = 'stopped' | 'ended'

/** The Host's answer to `POST /tasks/:id/cancel`, kept with the session so a retry gets the same answer. */
export interface CancelReceipt {
  sessionId: string
  /** Absent for a request sent without one; such a request has no stored receipt. */
  requestId?: string
  /** The run the request named. */
  runId?: string
  outcome: CancelOutcome
  /** The named run's final status, when the Host knows it: absent when a later run had begun. */
  status?: TaskStatus
  /** ISO time at which the Host settled the request. */
  at: string
  /** How the named run ended, when it took more than a plain answer: a forced stop names the results left unknown. */
  runEnd?: RunEnd
  /** A retry of a request the Host had already answered. */
  replay?: true
}

/** The Host's answer to `POST /approvals/:id`. */
export interface ApprovalReceipt {
  approvalId: string
  decision: 'allow' | 'reject'
  optionId?: string
  at: string
  replay?: true
}

export type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other'
export interface FileDiff {
  path: string
  oldText?: string
  newText: string
  /** Whether the file existed before: `none` is a new file; `unavailable` means it existed but its text is not shown (too large or binary). */
  previous?: 'none' | 'text' | 'unavailable'
}

/**
 * How the approval of a tool call ended, as the Host recorded it. `allowed` and `rejected` are a person's choice, made
 * on the Host computer's desktop app (`this-mac`) or on another device; `expired` and `cancelled` are answers nobody gave
 * (a time limit, the session stopping) and carry no `via`. Device names and ids stay in the audit.
 */
export interface ToolDecision {
  outcome: 'allowed' | 'rejected' | 'expired' | 'cancelled'
  /** When it was decided (ISO). */
  at: string
  via?: 'this-mac' | 'other-device'
  /** `cancelled` because the subagent that asked was stopped alone, while the session went on. */
  subagentStopped?: true
}

/**
 * One thing a command does, as the Harness that ran it classified it (Codex's parsed command actions): reading a file,
 * listing a folder or searching. Latch never derives these from a command's text.
 */
export interface ToolAction {
  kind: 'read' | 'list' | 'search'
  path?: string
  query?: string
}

/** How outside content reached a user's turn (`Message.origin`). */
export type MessageOrigin = 'mcp-prompt' | 'conversation-reference' | 'agent-mention' | 'personal-chat-history' | 'project-session-lookup'

/** The Host's result envelope keeps personal-chat excerpts labeled as past material. */
export const CHAT_HISTORY_RESULT_SOURCE = 'Current personal chat: historical material'

/** Structured presentation of one tool call. `Message.text` keeps the plain-text form. */
export interface ToolDetail {
  kind?: ToolKind
  /** Short human summary, for example "读取 src/app.ts". */
  title?: string
  /**
   * The tool's own title from its definition (Latch 内置: 「读取文件」, 「写入文件」), escaped by the Host; rows and approval
   * cards show it with the call's object. Agents' tools have none and are described by `kind` and `title`.
   */
  toolTitle?: string
  /** Formatted call arguments. */
  input?: string
  /** Result text, when the call produced one. */
  output?: string
  /** Process exit code reported by the Harness for a finished command, independent of its output. */
  exitCode?: number
  /** Host-only producer result without file contents; empty means file-only output. Removed from every device response. */
  outputWithoutFiles?: string
  locations?: string[]
  /**
   * What the Harness says this command does, only when it classified every part of it as a read, a listing or a
   * search; absent otherwise, and from Harnesses that report no such thing.
   */
  actions?: ToolAction[]
  diffs?: FileDiff[]
  /** How the call's approval ended; absent for calls that needed none, from older Hosts and from plugin drivers. */
  decision?: ToolDecision
  /** Decided without asking the person, in a mode where the harness's own model decides. */
  judged?: ToolJudgement
  /** The harness refused the call itself before it ran, without asking the person. */
  blocked?: ToolBlock
  /**
   * The plan this call asked the person to approve before the harness went on (Claude's ExitPlanMode, Cursor's plan),
   * in full, as the harness wrote it (Markdown). `decision` says how it was answered.
   */
  plan?: string
  /**
   * The call is the Harness's image tool (Codex's `imageGeneration`), as Latch's own wire reports it: clients draw it
   * where the picture will be, and the picture it made is the row's `Message.attachments`.
   */
  imageGeneration?: true
  /** Validated inline Generative UI document emitted by `render_ui`. */
  ui?: LatchUiDocument
  /** Host-verified SEP-1865 MCP App view metadata attached to an MCP tool call. */
  mcpApp?: McpAppMeta
}

/**
 * A call the harness stopped on its own before it ran: its model reviewed the call (`model`; in a mode where that model
 * decides, `judged` says `denied` too) or its own rules and modes refused it (`rule`). `reason` is the harness's own
 * untrusted text, cut by the Host. Never a person's decision.
 */
export interface ToolBlock {
  /** The harness, as its definition names it. */
  by: string
  source: 'model' | 'rule'
  reason?: string
}

/**
 * A call no person was asked about, in a mode where the harness's own model decides. `approved`, `denied` and `none`:
 * this row is that model reviewing a request, with its verdict (`none`: it reached none, it timed out or stopped), or,
 * with `ToolDetail.blocked`, the call it denied.
 * `unasked`: the call ran without an ask, and the harness does not say whether a rule or its model let it through.
 * Never a person's approval, and never a decision record.
 */
export interface ToolJudgement {
  /** The harness, as its definition names it. */
  by: string
  /** `referred`: Latch 内置's model left the call to the person, who was then asked. */
  outcome: 'approved' | 'denied' | 'none' | 'unasked' | 'referred'
  /**
   * Latch 内置's 由模型判断: the verdict is on this row's own call, judged before it ran, not a separate review row. The
   * model's answer is never a person's approval; anything but `approved` asked the person.
   */
  own?: true
  /** With `own`: the model's one-line reason, untrusted text the Host cut to 300 characters. */
  reason?: string
}

/**
 * Why a Harness began a turn nobody sent: a timer it set, background work of its own that ended, a goal it goes on with,
 * or a reason it did not give.
 */
export const OWN_TURN_CAUSES = ['timer', 'background', 'goal', 'other'] as const
export type OwnTurnCause = (typeof OWN_TURN_CAUSES)[number]

export interface Message {
  /** Changes observed during this run, including other writers; never attributed to the agent alone. */
  outputs?: FileChange[]
  outputsTruncated?: true
  outputsReason?: FileObservationReason
  outputsPending?: true
  outputsUnavailable?: true
  fileRefs?: FileMention[]
  attachments?: AttachmentRef[]
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  /** Codex assistant item provenance. An unconfirmed stream has no matching completed item; older records omit this. */
  codexPhase?: 'commentary' | 'partial_answer' | 'final_answer' | 'unknown' | 'unconfirmed'
  /** Native async questions are answered by a user message, never a pending RPC or approval. */
  suggestedItemId?: string
  /** Assistant message answered by this user input. Only a validated question submission sets it. */
  questionReplyTo?: string
  /** Projected by the Host after accepting an async reply or an explicit dismissal. */
  suggestedAnswer?: Pick<QuestionResult, 'answers' | 'declined'>
  suggestedQuestions?: Array<{ title: string; options: string[] }>
  /** A completed native plan, independent of the turn's execution checklist. */
  proposedPlan?: true
  /** User input request identity, kept across retries and restarts. */
  requestId?: string
  /** Host-recorded source of a personal chat turn. Older rows may have no evidence of the source. */
  personalChatInput?: 'direct' | 'other'
  /**
   * User: outside content was allowed into this turn by a way the message itself does not show. `mcp-prompt`: the local
   * `latch-mcp` bridge was allowed to fetch an MCP prompt (来自 MCP 提示). `conversation-reference`: the Host was about
   * to hand over a referenced conversation's messages (读取了引用的会话). `personal-chat-history`: the Host searched
   * earlier messages in this same chat. `project-session-lookup`: the Host read saved Code session summaries. The
   * context's proposals are marked external until it starts over.
   */
  origin?: MessageOrigin
  /** When this input entered the Host queue, before it was actually sent. */
  queuedAt?: string
  /** User: this turn was submitted from the team panel to the Harness's own subagents. */
  teamRequest?: true
  /**
   * User: added to a turn that was already running. The agent took it into that turn; whether it read it before the turn
   * ended is not known. It opens no turn of its own.
   */
  steered?: true
  /** Per-message evidence from a wire that can distinguish queueing from consumption. Never inferred from unrelated output. */
  steerDelivery?: 'pending' | 'consumed' | 'not-delivered' | 'unknown'
  /** With `pending`: the turn waits for a command, which `POST /tasks/:id/background-command` lets go on beside it. */
  steerWaitsFor?: 'command'
  /** User: this turn began a new context. The agent saw none of the messages before it; they stay in the history. */
  freshContext?: true
  /**
   * User, the first message of a fork (`forkContext`): the harness forked its own record of the source session at that
   * turn, so the agent has that history and the text record before the person's words was not sent to it.
   */
  nativeFork?: true
  /** Host-only provenance for the first user message. */
  forkContext?: NonNullable<TaskSummary['forkOf']>
  /**
   * User: the session moved to an account that could not resume its native session, and its first `prefixLength`
   * characters are the Host's text record of the earlier turns sent with it (from the account named `from`), not the
   * person's words.
   */
  accountSeed?: { from: string; prefixLength: number }
  /** Replayed from the harness's own record when the session was brought in (`TaskSummary.imported`), not run in Latch. */
  imported?: true
  /**
   * Host-only, on the first user message of a session rebuilt as text (`TaskSummary.imported.mode` `text`): its first
   * `prefixLength` characters are the rebuilt conversation of the harness `from`, not the person's words.
   */
  importContext?: { from: string; prefixLength: number; truncated?: true }
  toolName?: string
  /** Host-generated identity of a built-in tool row, used to resolve context observations. */
  contextToolId?: string
  state?: 'queued' | 'awaiting-approval' | 'running' | 'completed' | 'failed' | 'cancelled'
  /**
   * The Host stopped or restarted while this turn ran. Tool: it had not reported a result; with `failed` it had started and
   * nobody can say what it did, with `cancelled` it never started. Assistant: the reply stopped there. System: the note
   * that says so.
   */
  interrupted?: true
  /**
   * System, on the note that says why a turn failed: the Host's or the harness's error code (`model-unavailable`,
   * `agent-start-failed`, `http-401`…), so a client can offer the one next step that fits. The note's text is the reason.
   * From an external Harness also: `usage-limited` (the account's limit is used up), `context-full` (the conversation no
   * longer fits) and `service-busy` (its service is overloaded or failed; the same turn may work later).
   */
  errorCode?: string
  /** With `usage-limited`: when the Harness says the limit ends (ISO). Absent: it did not say. */
  resetsAt?: string
  /** Assistant reasoning that the model or agent actually reported; never synthesized. */
  reasoning?: string
  tool?: ToolDetail
  usage?: TokenUsage
  /**
   * Host-recorded times, all optional (older Hosts, plugin drivers and history recorded before them have none). User:
   * when the prompt was accepted. Assistant: when the step began. Tool: when the call was recorded. System: when it was
   * written.
   */
  createdAt?: string
  /** Tool only: when it began to run, after any approval. */
  startedAt?: string
  /** Assistant: when the step finished. Tool: when it settled. */
  completedAt?: string
  /** Assistant: how long the model reasoned in this step, from its first reasoning to its first text or the step's end. */
  reasoningMs?: number
  /** Assistant: the model that answered this step, as the harness names it. */
  model?: string
  /** Assistant: the thinking level of this step, as the harness names it; the built-in harness gives its effort ID. */
  thinking?: string
  /** Assistant, built-in harness: the model service of `model`. */
  providerId?: string
  /** User, or a row with `ownTurn`: what the turn this message opened took. */
  turn?: TurnStats
  /** User, external engines: the agent context sent with this first turn, shown as 「Agent 指令」. */
  agentBrief?: AgentBrief
  /** User, or a row with `ownTurn`: the turn it opened in the changes record (`TurnChanges.turnId`); absent when the run reached no folder, or from before this field. */
  turnId?: string
  /**
   * System: the Harness began a turn by itself, and this row opens it as a user message opens a person's. `after`: the
   * run it came after, when that one had completed. Nobody wrote it, so it is never taken for the person's words.
   */
  ownTurn?: { cause: OwnTurnCause; after?: string }
  /** Tool row: a subagent the harness started for this turn, as it reported it. */
  subagent?: Subagent
  /**
   * Response-only, never stored: a native reader's window sent a stand-in of this message with the same identity and
   * times. The named fields are shortened (head and tail kept), `details` means structured fields were left out. The
   * whole message stays readable by row.
   */
  clipped?: MessageClip[]
}

export type MessageClip = 'text' | 'reasoning' | 'input' | 'output' | 'details'

export type SubagentWorkspaceMode = 'inherit' | 'branch' | 'share' | 'worktree'

/** One repository worktree entry in a multi-folder session's worktree bundle (client-safe; no absolute paths). */
export interface TaskWorktreeEntry {
  folderId: string
  folderName: string
  branch: string
  bundleId?: string
  unfiltered?: number
  removed?: true
}
export type SubagentObservability = 'streamed' | 'envelope'

export interface SubagentStats {
  /** Tool calls recorded for this subagent, when known. */
  toolCount?: number
  /** When the subagent began (ISO). */
  startedAt?: string
  /** When the subagent settled (ISO). */
  completedAt?: string
  /** Tokens reported for this subagent, when known. */
  usage?: TokenUsage
}

/**
 * A session the harness started and runs on its own, shown where it began. It takes no messages from a person; its
 * requests for approval come to the session that started it.
 */
export interface Subagent {
  title: string
  /** The subagent's role or type identifier (for example `research`, `Explore`, `reviewer`), when distinct from `title`. */
  role?: string
  /** The model the subagent ran on, when its harness reported one. */
  model?: string
  /** How the subagent's workspace was isolated, when its harness reported one. */
  workspaceMode?: SubagentWorkspaceMode
  /**
   * `streamed`: the harness reported the subagent's own inner stream (or a verified local store did).
   * `envelope`: only the parent call that started or messaged the subagent was observed.
   */
  observability?: SubagentObservability
  /** Started asynchronously in the background: the parent call's completion does not settle it. */
  async?: true
  description?: string
  /** The delegated prompt or instructions given to the subagent. */
  prompt?: string
  /** The final report or summary the subagent returned to the parent session. */
  result?: string
  /** Why the subagent failed, when it ended in failure. */
  error?: string
  /** Measured counts and times from the Host or harness; never estimated on clients. */
  stats?: SubagentStats
  /** In a later turn that messaged or resumed an earlier subagent: the `Message.id` of the original subagent row. */
  continuationOf?: string
  /** Evidence from an actual Codex delegation. Both IDs belong to the enclosing Latch conversation. */
  team?: {
    id: string
    memberId: string
    userMessageId?: string
    result?: string
    failure?: string
  }
  /**
   * What it last said of itself. `unknown`: it said it cannot tell, or the turn that started it ended without its saying
   * it stopped. Absent: it has not said.
   */
  status?: 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'unknown'
  /** What it said and did, in order, without its reasoning; `role: 'user'` marks follow-up instructions from the parent agent. */
  steps: Message[]
  /** It did more than the steps kept. */
  truncated?: true
  /** It is working and its harness says it can be stopped alone, without stopping the session's turn. */
  stoppable?: true
  /** A stop was sent and it has not yet said it stopped: never shown as stopped before it does. */
  stopping?: true
}

export type ApprovalOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
export interface ApprovalOption {
  id: string
  label: string
  kind: ApprovalOptionKind
}

/**
 * Why the Host classed a built-in harness's request as high risk (R2): the session's folder overlaps Latch's program
 * folder, the target is a protected path, the target leaves the session's folder (`..`), the target is not a relative
 * path the Host can judge (absolute, empty or not text), the tool is not one the Host lists, the arguments do not
 * parse, the browser would type into a password, one-time-code, card or hidden field (or one never read), or the tool is
 * a remote MCP server's (`mcp-tool`). An enum only: it never carries a path. Its words are `RISK_REASON_TEXT`.
 */
export type ApprovalRiskReason =
  | 'code-root'
  | 'protected-path'
  | 'outside-workspace'
  | 'unresolved-path'
  | 'unlisted-tool'
  | 'unparsable-arguments'
  | 'sensitive-field'
  | 'mcp-tool'
  | 'web-fetch'
  | 'github-read'

export interface Approval {
  id: string
  sessionId: string
  toolName: string
  toolCallId?: string
  reason: string
  arguments?: string
  requestedAt: string
  /** Choices beyond plain allow/reject. Absent means allow once or reject once. */
  options?: ApprovalOption[]
  /** Preview of the operation, such as the diff a write would apply. */
  tool?: ToolDetail
  /** Host classification. R2 can only be allowed on the Host's own desktop with local confirmation. */
  risk?: 'R1' | 'R2'
  /** Set by the Host on an R2 request of the built-in harness when its classifier names the reason. */
  riskReason?: ApprovalRiskReason
  /** Third-party plugin owning this tool when its per-tool approval trust can be configured in Latch. */
  plugin?: { id: string; name: string }
  /** Asked by an L3 harness: a prompt, not a security boundary. */
  advisory?: true
  /** Asked by a subagent of the session (`Message.subagent`), by its name. */
  subagent?: string
  /** The subagent row in this Latch session, when the Host has one for the asking child. */
  subagentId?: string
  /**
   * The harness asks to go on with this plan (Markdown, in full); its own options answer it: allow is going on with
   * the plan, reject is planning on. Only from harnesses that present plans for approval.
   */
  plan?: string
}

export type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed'

export interface PlanEntry {
  content: string
  status: PlanStepStatus
  priority?: 'high' | 'medium' | 'low'
  /** Optional short status or progress note reported for this step. */
  note?: string
}

/** Where a goal stands: `blocked` needs the person, `limited` met a limit on tokens, time or turns. */
export const GOAL_STATUSES = ['active', 'paused', 'blocked', 'limited', 'complete'] as const
export type GoalStatus = (typeof GOAL_STATUSES)[number]
/** The most background work a session lists; `BackgroundCount` counts what is listed. */
export const BACKGROUND_LIMIT = 64

/** What a person may do to a goal, as the name of the Harness's command for it. */
export const GOAL_ACTIONS = ['pause', 'resume', 'clear'] as const
export type GoalAction = (typeof GOAL_ACTIONS)[number]

/**
 * The goal a Harness keeps for the session and goes on working towards by itself, as it last reported it. Latch sets
 * none of its own: the person states it with the Harness's own command, and `commands` are the ones that change it, each
 * sent as the person's message.
 */
export interface SessionGoal {
  objective: string
  status: GoalStatus
  /** Why it is blocked, limited or complete, in the Harness's words. */
  reason?: string
  commands?: Partial<Record<GoalAction, string>>
}

/** The one rule every end uses: a message that opens a turn. */
export const opensTurn = (message: Pick<Message, 'role' | 'steered' | 'ownTurn'>): boolean =>
  message.ownTurn !== undefined || (message.role === 'user' && !message.steered)

/**
 * The checklist belonging to the session's latest turn, never carried over from an earlier turn.
 * Reads `turn.plan` from the row that opened it when present, and falls back to the top-level
 * `sessionPlan` only when no message in `messages` owns a per-turn plan (for example a legacy record,
 * a headless windowed tail, or a driver that reports only `TaskDetail.plan`).
 */
export function currentTurnPlan(
  messages: readonly Pick<Message, 'role' | 'steered' | 'ownTurn' | 'turn'>[],
  sessionPlan?: readonly PlanEntry[],
): PlanEntry[] | undefined {
  const latest = messages.findLast(opensTurn)
  if (latest?.turn?.plan?.length) return latest.turn.plan
  if (!sessionPlan?.length) return undefined
  if (latest && messages.some(message => opensTurn(message) && message.turn?.plan?.length)) return undefined
  return sessionPlan as PlanEntry[]
}

/** A per-session option that the harness exposes, such as an agent's model or mode. */
export interface SessionConfigOption {
  id: string
  name: string
  /** `boolean` for an on/off toggle (`currentValue` is `'true'` or `'false'`); `'select'` when omitted. */
  kind?: 'select' | 'boolean'
  category?: string
  description?: string
  /** A Host-owned startup setting, not an independent effective-value report from the Harness. */
  source?: 'launch'
  currentValue: string
  /**
   * `unavailable`: why this value cannot be chosen now (a Harness's own policy forbids it), shown greyed with that line.
   * `group`: the heading the Harness lists it under; values of one group follow each other.
   */
  options: Array<{ value: string; name: string; description?: string; unavailable?: string; group?: string }>
}

/** A session as clients read it. Every one has a harness: the Host fills it in for every driver. */
export interface TaskSummary extends DriverTaskSummary {
  harnessId: string
}

/** One pending start choice (`TaskDetail.startChoices`): an option of the Harness by ID, or `LADDER_MODE`, and its value. */
export interface StartChoiceView {
  configId: string
  value: string
  category?: string
  label?: string
}

export interface DriverTaskDetail extends Omit<TaskDetail, 'summary'> {
  summary: DriverTaskSummary
}

/** Latest input the built-in runtime submitted to its Provider. Counts are post-filter; no prompt or file contents. */
export interface RequestContext {
  at: string
  userMessages: number
  assistantMessages: number
  toolResults: number
  tools: number
  skills: number
  images: number
  /** Input tokens reported for this request, when measured by the Provider. Never a session total. */
  inputTokens?: number
  creator?: true
}

/** UTF-8 bytes at the built-in Provider boundary. Excludes media, opaque signatures and wire framing. */
export interface RequestContextBytes {
  instructions: number
  skills: number
  toolSchemas: number
  user: number
  assistant: number
  toolResults: number
}

export const AUTO_CONTINUE_CONFIG_ID = '~auto_continue'
export const RESEED_CONFIG_ID = '~reseed'
/** How far ahead a queued message may wait for its time (`PromptQueueItem.sendAt`): a weekly limit, and a day. */
export const SEND_LATER_MAX_MS = 8 * 24 * 60 * 60 * 1000
export const CONTINUATION_PROMPT = '请紧接上一条输出截断处继续完成，不要重复已经输出的内容。'

export const CONTEXT_STEP_LIMIT = 32
export const CONTEXT_WINDOW_STEP_LIMIT = 96
export const CONTEXT_TOOL_CONTRIBUTION_LIMIT = 5

export interface ContextWindowStep {
  /** Monotonic 1-based step sequence within this session. */
  sequence: number
  at: string
  /** Message.id of the user turn that ran this step, when known. */
  turnId?: string
  /** Context tokens in use after or during this model step. */
  used?: number
  /** Context window capacity when reported or configured on this step. */
  size?: number
  configuredSize?: true
  source?: ContextWindowSource
  epoch?: number
  /** Per-step model token usage when the wire reported step-level figures. */
  usage?: TokenUsage
  /** Wall time of the model call step when measured by the wire. */
  durationMs?: number
  /** Tool calls initiated after this model step before the next step, when known. */
  toolCalls?: number
  /** True when this step is the first after a freshContext reset. */
  freshContext?: true
}

export interface RequestContextToolContribution {
  bytes: number
  /** First observed input carrying this result, a later input, or history without recorded provenance. */
  inclusion: 'new' | 'replayed' | 'unknown'
  /** Host-owned row and turn identities, never the Provider's tool call ID or result content. */
  source?: { resultId: string; turnId: string }
}

export interface RequestContextStep extends RequestContext {
  /** Monotonic across turns and fresh contexts; the first instrumented request starts at 1. */
  sequence: number
  /** Message.id of the user input that started the turn. */
  turnId: string
  bytes: RequestContextBytes
  /** Largest results in this input and largest first inclusions, each ordered by submitted UTF-8 bytes. */
  toolContributions?: { largest: RequestContextToolContribution[]; added: RequestContextToolContribution[] }
  /** Number of tool definitions whose schema the custom Provider accepted but JSON could not represent. */
  unmeasuredTools?: number
  /** Calls proposed by this response, including those that still require approval. */
  toolCalls: number
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  /** Wall time of the model step; an abrupt restart has no known completion time. */
  durationMs?: number
  freshContext?: true
}

export interface TaskDetail {
  /** This session has a tool for reading the message references a person attaches. */
  canReferenceConversation?: true
  requestContext?: RequestContext
  /** Newest CONTEXT_STEP_LIMIT instrumented requests in order. Older sessions may only have requestContext. */
  contextSteps?: RequestContextStep[]
  /** Newest CONTEXT_WINDOW_STEP_LIMIT per-step window and token observations from native harness wires. */
  windowSteps?: ContextWindowStep[]
  /** Latest explicit compaction events in report order. Only present when the driver can record them. */
  contextEvents?: ContextCompactionEvent[]
  /** Actual availability on this conversation's local Codex process, when known. */
  codexTeam?: 'available' | 'disabled'
  /** Authorized detail projection only, never an unverified list/status snapshot. */
  fileChanges?: {
    runId: string
    files: FileChange[]
    state: 'watching' | 'settling'
    truncated?: true
    unavailable?: true
    reason?: FileObservationReason
  }
  summary: TaskSummary
  messages: Message[]
  /**
   * Only on a native reader's read of a detail it cannot hold whole: `messages` holds the newest ones, after `start`
   * earlier messages of `total`, read on demand. Present even with `start` 0: some message or field was shaped, and the
   * detail is not the complete one. `clipped` names the other fields left out or shortened.
   */
  messageWindow?: { start: number; total: number; clipped?: string[] }
  /**
   * Only on a paged read (`?history=tail`, a paged stream, an older page): `messages` are whole turns from `start` of
   * `total`, every message whole and unchanged. Absent: `messages` is the complete history.
   */
  history?: TaskHistory
  queue?: PromptQueueItem[]
  questions?: AgentQuestion[]
  /** The person's 「记住…」 in this session that the Host did not keep, by the message's request, with why; never the text. */
  memoryRefusals?: Array<{ requestId: string; reason: string }>
  /** A topic of 我的 Agent: the schedule results delivered into it, oldest first. Host records, never messages. */
  results?: ScheduleResult[]
  approvals: Approval[]
  liveText: string
  cursor: number
  /**
   * Optional live projection; external HarnessDrivers may omit it. `tracking`: the project folders' state is being recorded
   * before the turn, so its file changes can be shown; nothing has been sent yet. `starting`: an agent's process and session
   * are being prepared and nothing has been sent yet. `since`: when this phase began.
   */
  activity?: { phase: 'tracking' | 'starting' | 'model' | 'tool' | 'approval' | 'cancelling'; toolName?: string; since?: string }
  /** Retained as the assistant message ID when this streamed reply settles. */
  liveMessageId?: string
  /** Reasoning streamed for the live reply; settles into `Message.reasoning`. */
  liveReasoning?: string
  /** When the live reply's reasoning began; with `liveReasoningMs` once its text has started. */
  liveReasoningStartedAt?: string
  liveReasoningMs?: number
  /** While a run is live: when it began and the approval wait it has accumulated; `runWaitingSince` while one is open. */
  runStartedAt?: string
  runWaitMs?: number
  runWaitingSince?: string
  /** While a run is live: the last change of visible output (text, reasoning, a tool, the plan, a new message). */
  lastOutputAt?: string
  /** The agent's latest report of its context window and cost. */
  usageReport?: UsageReport
  /** Commands currently advertised by this session; selecting one only edits the draft. */
  commands?: SessionCommand[]
  /** The session's current native skill catalogue; distinct from legacy slash commands. */
  skills?: SessionSkill[]
  /** The public skill catalogue omitted entries; explicit native lookup still belongs to the current wire. */
  skillsTruncated?: true
  /** Latest plan reported for the current/latest turn; cleared when a new turn starts while earlier turns keep `Message.turn.plan`. */
  plan?: PlanEntry[]
  /** Absent: the Harness keeps no goal for this session, or does not report it. */
  goal?: SessionGoal
  /** What the Harness goes on with in the background, oldest first, at most `BACKGROUND_LIMIT`. Absent: nothing that is known. */
  background?: BackgroundWork[]
  /** Options the harness lets the user change for this session. */
  config?: SessionConfigOption[]
  /**
   * What the person chose when starting the session that the Host has not set on the agent yet, such as after the first
   * turn was stopped: the next send sets it first, so it is what that send runs on. Gone once set or replaced in the
   * session. `category` and `label` are what the Harness's list said at the start.
   */
  startChoices?: StartChoiceView[]
  /**
   * Transport version within one Host lifetime, not a durable replay cursor. `hostTime`: the Host's clock when it sent
   * a streamed state, which the client uses to measure live times on the Host's clock.
   */
  sync?: { instanceId: string; revision: number; hostTime?: string }
  /** Who enforces this session's permissions and what Latch could verify. */
  permission?: SessionPermission
  /** The running turn takes more text now (`steer` on a prompt). Absent: what is sent meanwhile waits in the queue. */
  steer?: true
  /** The running turn also accepts the session's supported attachments, including without a caption. */
  steerAttachments?: true
  /** The next prompt may start a new context (`freshContext`). Absent: the driver cannot. */
  clearContext?: true
  /**
   * The agent's earlier context is already gone, because a prompt that asked for a new one was refused or did not
   * start: the next prompt starts a new context whether or not it asks.
   */
  contextCleared?: true
  /** When enabled on an ACP session, `max_tokens` output truncation automatically continues up to 3 times per turn. */
  autoContinue?: true
  /**
   * 「操控这台 Mac」 is in use: this session's agent holds a bridge to that server now; 停 ends it. `stopping`: 停 ended
   * the bridge while a call it sent may still be running in the driver's daemon, which closing the bridge does not cancel.
   */
  computer?: { serverId: string; stopping?: true }
}

/**
 * How much a mode lets a harness do without asking the person, strictest first: only reading (`plan`), asking first
 * (`ask`), letting what its own rules allow through (`rule`), leaving the decision to its own model (`model`), or never
 * asking (`never`).
 */
export type PermissionTier = 'plan' | 'ask' | 'rule' | 'model' | 'never'

/**
 * What a harness documents a mode does, for the mode's glyph where its tier would draw it like another or it has no tier:
 * it writes a plan first (`plan`, which promises nothing about reading only), or it only answers questions (`question`).
 */
export type ModeGlyph = 'plan' | 'question'

/**
 * One of a harness's own modes as Latch states it: its tier (icon, amber and order only) and one Chinese line on what the
 * harness really does there. The row's title is the harness's own name for the mode: the one it reports, else `name`.
 */
export interface ModeTier {
  tier: PermissionTier
  line: string
  /** The harness's own name for the mode, as it documents and reports it. Absent on a mode it has no name for: the tier's. */
  name?: string
  /**
   * A mode Latch itself puts the harness in: what it hands the program for it (a variable, a flag, or a short form of the
   * configuration it writes), shown with the row. A mode of this kind with no `name` is titled by its tier.
   */
  sets?: string
}

export interface SessionPermission {
  level: 'L1' | 'L3'
  enforcer: 'LATCH' | 'NONE'
  readback?: 'mode' | 'none'
  verifiedDefinition?: boolean
  approvals?: 'prompts' | 'none'
  expectedMode?: string
  /** The mode a session of this harness starts in; `expectedMode` follows later changes. */
  defaultMode?: string
  /** Latch's word for each of the harness's own modes it knows; a mode left out shows under the harness's own name. */
  modeTiers?: Record<string, ModeTier>
  /** Display only: a glyph for a mode, tiered or not, from what the harness documents it does (`ModeGlyph`). */
  modeGlyphs?: Record<string, ModeGlyph>
  /**
   * Every mode Latch's profile of the harness knows. A mode the harness reports outside it is 未归类: listed last under
   * its own name, amber, and counted as the widest. Absent: Latch has no profile, so no mode is unclassified.
   */
  knownModes?: string[]
  drift?: { at: string; observed: string }
  /** Display-only Chinese notes on how far the harness's own permissions go. */
  notes: string[]
  /**
   * Display only: what the harness's own settings decide for this session beside the mode, read as it was last bound
   * (OpenCode's saved 「总是允许」 of the project, whether pi trusts the project's `.pi`). Short lines, at most 24.
   */
  inEffect?: string[]
}
