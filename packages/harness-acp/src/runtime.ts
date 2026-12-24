import { RunFileTracking, recordFileOutputs } from '@latch-code/core/file-tracking'
import {
  CONTEXT_EVENT_LIMIT,
  CONTEXT_WINDOW_HISTORY_LIMIT,
  currentTurnPlan,
  fileMentionContext,
  GENERATIVE_UI_EXAMPLES,
  GENERATIVE_UI_FENCE_HINT,
  GENERATIVE_UI_GUIDE,
  PLUGIN_CREATION_GUIDE,
  LADDER_MODE,
  MAX_MODEL_FALLBACKS,
  MODEL_WIRES,
  isRetiredAgentPreset,
  modelIdKey,
  onModelChoice,
  parseModelChoice,
  promptTitle,
  type ModelChoice,
  readHarnessPluginReport,
  readSessionSkills,
  rejectionNote,
  boundSessionSkills,
  type FileMention,
  QUOTA_RESET_OUTCOMES,
  type QuotaResetOutcome,
  simulatorInputOptions,
} from '@latch-code/protocol'
import { checkedAttachments, promptBlocks } from './attachments.ts'
import {
  clearTakenProposals,
  ensureSessionSkills,
  readProposals,
  removeSessionSkills,
  skillsDirectory,
  skillsServer,
  writeAnswer,
  readRounds,
  writeRoundAnswer,
  writeTeamRoster,
  clearTakenRounds,
  writeSessionGuides,
  writeSessionSkills,
} from './skills-server.ts'
import { browserServer } from './browser-server.ts'
import { mcpBridgeServer } from './mcp-bridge.ts'
import type { AttachmentRef, ModelCapabilities, PlanEntry, QuestionResult } from '@latch-code/protocol'
import {
  CURSOR_DECLINE_REPLY,
  CURSOR_QUESTION_METHOD,
  ELICITATION_METHOD,
  cursorAsk,
  cursorDeclineNote,
  elicitationAsk,
  privateQuestion,
  suggestedQuestions,
  type AgentAsk,
} from './questions.ts'
import { createHash, randomUUID } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { CommandCache, commandDirectory, commandDirectoryNow, commandScope, type CommandCacheEntry } from './command-cache.ts'
import { harnessPromptSource } from './prompt-source.ts'
import { terminalResumeCommand, terminalResumeSupported } from './terminal-resume.ts'
import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type {
  AgentBrief,
  AgentNote,
  AgentExecutionContext,
  Approval,
  ApprovalOptionKind,
  ContextCompactionEvent,
  Message,
  MessageOrigin,
  SessionCommand,
  SessionConfigOption,
  SessionSkill,
  RunEnd,
  RunLive,
  RoutedTurn,
  SessionPermission,
  DriverTaskDetail,
  TaskStatus,
  DriverTaskSummary,
  HarnessCatalogue,
  HarnessCommandCatalogue,
  HarnessMcpReport,
  HarnessPluginReport,
  ServiceModelOptions,
  HarnessOwnMcp,
  HarnessQuota,
  HarnessQuotaRead,
  QuotaReadFailure,
  TokenUsage,
  CatalogueRead,
  ToolDecision,
  UnknownResult,
  UnrecognizedRequests,
} from '@latch-code/protocol'
import {
  AppError,
  selectConversationText,
  selectRows,
  type ConversationSelection,
  type DriverTaskHead,
  type RowSelection,
  type SelectedRows,
  type HarnessHostOptions,
  type HarnessSecurityEvent,
  type Bridge,
  type CancelOptions,
  type ConfigChangeClass,
  type ConfigReading,
  type ConfigRefusal,
  type CreateTaskInput,
  type DecideOptions,
  type ExternalSessionAdopt,
  type ExternalSessionList,
  type ExternalSessionLoad,
  type ExternalSessionPlace,
  type FileTrackingResult,
  type HarnessTurnRecord,
  type LaunchPreview,
  type ModelGatewayLease,
  type ToolGatewayCallContext,
  type ToolGatewayLease,
  type McpServerLease,
  type McpStartFailure,
  type ModelRoute,
  type ProjectFolder,
  type PromptOptions,
  type QueuedSteerOptions,
  type ServiceDeclaration,
  type SetConfigOptions,
  type SteerOptions,
  type SteerOutcome,
} from '@latch-code/sdk'
import {
  blockingSection,
  canonicalJson,
  deepFreeze,
  freezeLoadedRows,
  frozenRows,
  isoTime,
  largestSessions,
  maskKnownSecrets,
  maskKnownSecretsIn,
  ReasoningTimer,
  RowSnapshots,
  SessionNotifications,
  redactKnownSecrets,
  RunClock,
  sha256Hex,
  timedSync,
  writeFileAtomic,
  type SessionSize,
  type SizedBridge,
} from '@latch-code/core/node-kit'
import { errorCodeOf, interruptedNote, runEndRecord } from '@latch-code/core/run-end'
import {
  catalogueReadOf,
  declaredThinking,
  gatewayThinkingLevels,
  MAX_START_CHOICES,
  modelListCatalogue,
  serviceDeclarationHash,
  shownCatalogue,
  shownServiceOptions,
  START_ORDER,
  startCatalogue,
  startChoices,
  withModelOptions,
  withServiceOptions,
} from './catalogue.ts'
import { authFacts, CURSOR_SDK_SIGN_IN, reportedLogin, statusLogin, terminalLogins, type AuthFacts } from './auth.ts'
import { QUOTA_UPDATE, QuotaFacts, quotaReport, type QuotaReport } from './quota.ts'
import {
  CODEX_COLLABORATION_ID,
  CODEX_EFFORT_ID,
  CODEX_TIER_ID,
  codexOptions,
  GATEWAY_DEFAULT_EFFORT,
  gatewayEffortOption,
  readCodexModels,
  type CodexModels,
} from './codex-models.ts'
import { hooksReport } from './wires/codex-hooks.ts'
import { GENERATED_IMAGE_BYTES } from './wires/codex-images.ts'
import { COMPACT as CODEX_COMPACT } from './wires/codex.ts'
import { buildGatewayCatalog } from './gateway-catalog.ts'
import { locateProgram, readQuotaCommand, runPresetProgram } from './login.ts'
import type { QuotaCommandOutcome } from './profiles/index.ts'
import { commandMoved, commandUnconfirmed, harnessRetired, redactor, resolveCommand } from './command.ts'
import { openWire, wireLaunch } from './wires/index.ts'
import { ConnectionClosed, ConnectionStopping, isRecord, RequestTimeout, type ExitInfo } from './wires/process.ts'
import { ForkRefused, type AgentWire } from './wires/types.ts'
import { accountEnvironment, agentEnvironment, assertAccountWorkspace, inheritedValues, programPaths } from './environment.ts'
import { loginShellValues } from './login-shell.ts'
import { ClaudeStore, claudeConfigDir } from './claude-store.ts'
import {
  append,
  blockText,
  clip,
  configFromOptions,
  foldConfig,
  mergeSelectors,
  truncateUnits,
  mergeTool,
  reportedToolFields,
  modelName,
  thinkingName,
  markdownPlanEntries,
  planEntries,
  toolPlanEntries,
  pretty,
  mayHaveRun,
  settleAskedTool,
  settleTool,
  settleToolMessage,
  toolRowMayHaveRun,
  TOOL_TEXT_LIMIT,
  toolDetail,
  commandName,
  toolKind,
  toolLabel,
  toolMessage,
  type ToolState,
} from './mapping.ts'
import {
  classifyMode,
  filterPermissionOptions,
  isVisibleOption,
  knownModes,
  launchHash,
  selectProfile,
  type LaunchFolders,
  type LaunchRoute,
  type ProfileSelection,
} from './permission.ts'
import { claudeStartMode, startModeOf } from './start-mode.ts'
import {
  DSH_CONSULTATION_GUARD_VERSION,
  DSH_CONSULTATION_METHOD,
  DSH_CONSULTATION_MINIMUM,
  DSH_MODES,
  guardedDshSession,
} from './profiles/dsh-mode.ts'
import type {
  AcpPermissionProfile,
  ExtensionRequest,
  ProjectedChild,
  RetryReport,
  SubagentCallAction,
  ToolDenial,
} from './profiles/index.ts'
import type { GatewayModelValues, GatewayPlace, HarnessProfile, HistoryImportRule } from './profiles/types.ts'
import { fingerprintProjectConfig, type ProjectConfig } from './project-config.ts'
import {
  AUTH_STATUS_METHOD,
  AUTH_STATUS_REQUEST,
  AUTH_STATUS_UPDATE,
  cancelRequest,
  chunkUpdate,
  clientCapabilities,
  compactionChunk,
  compactionUpdate,
  configUpdate,
  contentBlock,
  availableCommand,
  SESSION_COMMAND_LIMIT,
  harnessQueueStatus,
  infoUpdate,
  initializeResult,
  modeUpdate,
  noticeUpdate,
  usageUpdate,
  permissionRequest,
  planIdEntry,
  planIdUpdate,
  planRemoved,
  planUpdate,
  promptResult,
  addTurnTokens,
  TOKENS_UPDATE,
  tokensUpdate,
  type TurnTokens,
  providersList,
  PROTOCOL_VERSION,
  sessionList,
  RPC,
  RpcError,
  sessionMessage,
  sessionMessageChunk,
  sessionState,
  CARRY_METHOD,
  FORK_METHOD,
  IMAGE_GENERATION_META,
  MCP_STATUS_METHOD,
  QUOTA_READ_METHOD,
  QUOTA_RESET_METHOD,
  MCP_STATUS_UPDATE,
  ownMcpStatus,
  STEER_METHOD,
  steerResult,
  toolContent,
  toolFields,
  updateEnvelope,
  SESSION_SKILLS_UPDATE,
  PERMISSION_FACTS,
  RELEASE_CLAIM,
  type ContentBlock,
  type PermissionOption,
  type RpcId,
  type ToolFields,
} from './protocol.ts'
import { compactionStatus } from './context-telemetry.ts'
import {
  childText,
  childMessage,
  editableSteps,
  childCall,
  findStep,
  MAX_DEPTH,
  namedSessionReferences,
  patchSubagent,
  settleSubagent,
  unsettled,
  subagentRow,
  subagentTitle,
  subagentUpdate,
  upsertStep,
  type Child,
  type SubagentUpdate,
} from './subagents.ts'
import {
  adoptedMessages,
  captured,
  captureUpdate,
  historyNotSupported,
  historyVersionUnchecked,
  rowGranted,
  sessionGranted,
  sessionUnlisted,
  isBusy,
  LIST_MAX,
  LIST_MS,
  LOAD_MS,
  newCapture,
  sessionBusy,
  type Capture,
} from './history.ts'
import { listPiSessions, piProjectTrust, readPiHeader, readPiSession, type PiPlace } from './pi-store.ts'
import {
  readAntigravityParentSize,
  readAntigravityParentSubagents,
  readAntigravityParentTurnProgress,
  readAntigravitySubagent,
  type AntigravityParentTurnProgress,
  type AntigravityStorePlace,
} from './antigravity-store.ts'
import { isAntigravityBackgroundToolCall } from './profiles/subagent-calls.ts'
import {
  createAcpStore,
  emptyAcpState,
  type AcpReceipt,
  type AcpRecord,
  type AcpState as AcpStateOf,
  type AcpStore,
  type AcpTask as AcpTaskOf,
  type StartChoice,
} from './store.ts'
import { editableRow, editableSubagent, type RowDraft, type StoredRow } from './rows.ts'
import type { AccountBindingRecord, AgentHealth, AgentRecord, ResolvedOptions } from './types.ts'
import { Telemetry, type ProcessPurpose, type SessionOpening } from './telemetry.ts'
import { ProtocolTrace } from './wires/trace.ts'
import { assertVersion, compareVersions, knownVersion } from './version.ts'

interface RowSnapshot {
  revision: number
  /** The stored rows, and as readers see them: the same array unless a live subagent can be stopped (`stopsKey`). */
  rows: readonly StoredRow[]
  stopsKey: string
  shown: readonly StoredRow[]
}

/** What `detail` keeps between reads until the session's static revision moves. */
type DetailStaticFields = Pick<
  DriverTaskDetail,
  'usageReport' | 'contextEvents' | 'commands' | 'skills' | 'skillsTruncated' | 'plan' | 'config' | 'startChoices' | 'contextCleared'
>

type AcpTask = AcpTaskOf<StoredRow>
type AcpState = AcpStateOf<StoredRow>

export const CLIENT_VERSION = '0.1.0'
const CANCELLED_OUTCOME = { outcome: { outcome: 'cancelled' } }
/** The requests that put an agent session on a process, as the log names them. */
const SESSION_OPENINGS: Readonly<Record<string, SessionOpening>> = {
  'session/new': 'new',
  'session/resume': 'resumed',
  'session/load': 'loaded',
  [FORK_METHOD]: 'forked',
  [CARRY_METHOD]: 'carried',
}
/** A read of the catalogue says nothing worth a long wait: it fails as 「没查到」 and the draft can still start. */
const READ_TIMEOUT_MS = 20_000
/** Adding to a turn is answered at once or not at all: past this its result is unknown. */
const STEER_TIMEOUT_MS = 30_000
/** A read of the harness's own configured start mode holds up a start: past this the start keeps the strictest mode. */
const CLI_START_MODE_TIMEOUT_MS = 5_000
// An idle pool target, never a reason to reject or interrupt a turn.
const PROCESS_POOL_TARGET = 8
const MAX_CUSTOM_MODELS = 32
const MAX_CUSTOM_MODEL = 256
const COMMAND_NAME_LIMIT = 200
const QUEUE_MESSAGE_LIMIT = 200
/** Updates that are the turn's output: the request they answer has left the Harness's queue. */
const QUEUE_ENDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update'])
const UNRECOGNIZED_METHOD_LIMIT = 200
/** Snapshot delay after any change other than a running call's output. */
const WRITE_DELAY_MS = 150
/** Snapshot delay while only running calls' output changed: a restart marks such a call's result unknown either way. */
const PROGRESS_WRITE_DELAY_MS = 2_000
/**
 * How long an open reply may wait for the write that saves it, at least: longer when the last write was slow, so
 * saving a reply never takes more than about a twentieth of the time it streams, and never longer than the most.
 */
const DRAFT_WRITE_DELAY_MS = 2_000
const DRAFT_WRITE_DELAY_MOST_MS = 30_000
/** Plans an agent may name by ID in one turn (`plan_update`); one past them is not taken. */
const PLANS_PER_TURN = 16
/** How often a running call's output alone moves the session's revision and notifies the Host. */
const OUTPUT_NOTIFY_MS = 125
/** Fields of a tool update that only carry its output (and its running status). */
const OUTPUT_FIELDS: ReadonlySet<string> = new Set(['sessionUpdate', 'toolCallId', 'status', 'content', 'rawOutput'])
const UNRECOGNIZED_METHODS = 8
const UNRECOGNIZED_PARAMS_LIMIT = 2000

/** The agent process of one session (or of a removed session being deleted) and what `initialize` reported. */
interface Live {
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
  /** Reports from the process-local permission service, including sessions not yet bound by their ACP response. */
  processModes?: Map<string, string>
  /** Dedicated to exactly one text-only consultation; its successor must spawn again. */
  consultationRun?: string
  consultationExecution?: string
  consultationSessions?: Set<string>
  launchMode?: string
  /** The `session/load` of an agent's earlier session, whose replay is kept while it runs. */
  capture?: Capture
  /** Subagent sessions the agent announced on a bound session, by their ACP session. */
  children: Map<string, Child>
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
const MCP_READ_MS = 60_000
/** A harness is asked for its limits no more often than this, however many sessions open or turns end. */
const QUOTA_ASK_FLOOR_MS = 5 * 60_000
const QUOTA_ASK_TIMEOUT_MS = 15_000
/** What someone looking finds known this recently is not asked again. */
const QUOTA_FRESH_MS = 5 * 60_000
/** Reads for someone looking start no more often than this; a person's 重试 no more often than the second. */
const QUOTA_LOOK_FLOOR_MS = 60_000
const QUOTA_RETRY_FLOOR_MS = 10_000
/** One read for someone looking, a process's start included. */
const QUOTA_LOOK_MS = 30_000
/** After the harness said no plan limits apply (or that it cannot say), someone looking does not ask again this soon. */
const QUOTA_NONE_MS = 30 * 60_000

/** Why a Latch MCP server did not start, as the session says it. */
const MCP_FAILURE_TEXT: Readonly<Record<McpStartFailure, string>> = {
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
const PENDING_IMAGE_BYTES = 8 * Math.ceil(GENERATED_IMAGE_BYTES / 3) * 4
const IMAGE_BACKLOG = '图片未保存：等待写入的图片过多，请稍后重试'

interface Run {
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
  /** Host execution-side guide for this turn only. */
  turnGuide?: string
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
  /** The note that says why the turn failed, and the error's code, so a client offers the next step that fits. */
  failure?: { note: string; code: string }
  unrecognized?: UnrecognizedRequests
  /** Methods already recorded in the transcript for this turn. */
  unrecognizedMethods?: Set<string>
  segment?: Segment
  /** A tool or another item can settle the visible row before Codex finishes that item. Scoped to this turn. */
  openCodexRows?: Map<string, { index: number; id: string }>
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
  /** In-flight or accepted additions sent since the last visible output. A definite refusal removes only its own ID. */
  steersSinceOutput?: Set<string>
  /** Active `session/prompt` handoff state for harnesses whose concurrent `session/prompt` steers the turn (`promptSteer`). */
  promptTurn?: PromptTurn
  /** Gateway requests of the process when the prompt was sent, for a session on a route. */
  gatewayMark?: number
  /**
   * The row that reports the agent retrying a model call, and what it says. `pending` while the reply it cut off is still
   * live: the row goes after that reply, once the agent drops it to generate it again or it settles.
   */
  retry?: { id: string; interrupted: boolean; pending?: boolean; reason?: string; attempt?: { attempt: number; of: number } }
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
  /** Ended because the Host itself is stopping (before `close()` runs), never a person's cancel. */
  hostStopped?: true
  done: Promise<void>
  resolveDone(): void
}

interface Permission {
  approval: Approval
  /** When it was asked, in clock milliseconds. */
  askedAt: number
  live: Live
  rpcId: RpcId
  taskId: string
  tool: ToolState
  /** Asked by this subagent: its call is a step of the subagent's row. */
  child?: Child
  /** Asked after its turn ended: the session's status once nothing waits. */
  statusAfter?: TaskStatus
  /** Everything the agent offered; only `visible` options can be chosen. */
  options: PermissionOption[]
  visible: PermissionOption[]
  claimed: boolean
  answer(result: unknown): void
  fail(error: Error): void
}

/**
 * A turn of a harness whose concurrent `session/prompt` steers it (`promptSteer`): the request that owns the rest of the
 * turn, and the handoff to the next one while it is pending.
 */
interface PromptTurn {
  current: Promise<unknown>
  /** Called by the wire with an owning request's answer, before it handles anything the agent wrote after it. */
  superseded?: (result: unknown) => void
  /** Settles once a pending handoff decided which request owns the turn; a later addition waits for it. */
  handoff?: Promise<void>
  /** What the superseded requests reported, counted with the turn's own answer. */
  usage?: TurnTokens
  settled?: boolean
}

type Settled = { ok: true; value: unknown } | { ok: false; error: unknown }

interface Binding {
  live: Live
  acpSessionId: string
}

/**
 * What a new process would launch: `hash` covers the project configuration, `definitionHash` only the definition. The
 * session's own parts the hash also covers come with it, so a process started from it is checked against all of them.
 */
interface Launch {
  command: string
  hash: string
  definitionHash: string
  launchMode?: string
  folders?: LaunchFolders
  route?: ModelRoute
  /** The other account's ID; absent for this definition. */
  account?: string
}

/** The launch on record for a session, stored with it when it started. */
interface Confirmed {
  launchHash?: string
  definitionHash?: string
  launchMode?: string
  /** The definition the session runs as when it is not the owner (`AcpRecord.account`), which the launch covers. */
  account?: string
  /** The other folders the agent receives, which the launch covers. */
  folders?: LaunchFolders
  /** The gateway route the launch covers. */
  route?: ModelRoute
}

/** A previewed launch: its definition part, and the folders it passes (`''` for none). */
interface Previewed {
  definitionHash: string
  folders: string
}

/** The project a new session works in, as it records it. */
interface Scope {
  workspaceId: string
  /** Every folder of the session in order, as the Host registered them; `[0]` is at `cwd`. */
  folders: ProjectFolder[]
  /** The folders the agent receives besides `cwd`; absent when there are none. */
  passed?: LaunchFolders
}

/** A mode change Latch requested and is waiting on; the agent's reports meanwhile are measured against `allowed`. */
interface ModeChange {
  /** The mode being left and the one requested. */
  allowed: Array<string | undefined>
  /** Last mode the agent reported while the change was open, including in its response. */
  reported?: string
}

/** An earlier session of the agent, loaded on a process of its own for a preview or an adoption. */
interface ExternalLoad {
  /** The process's key. */
  key: string
  place: ExternalSessionPlace
  scope: Scope
  launch: Launch
  load: ExternalSessionLoad
}

interface Adopted {
  sessionId: string
  launchHash: string
  messageCount: number
  droppedBefore: number
}

const TASK_ID = /^task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** Recorded, and shown, as the observed mode when the agent stops reporting a mode it reported before. */
const UNREPORTED_MODE = '未报告'
/**
 * The ACP tool kinds that only look: in 只看不改 these are all a subagent may be allowed. Any other kind, `other`, a
 * missing one or one Latch does not know may change something, so it is refused as edits and commands are.
 */
const LOOKING_KINDS = new Set(['read', 'search', 'think', 'fetch'])

/** ACP's names for the parts as `TokenUsage` names them; a part that was not reported stays out. */
function tokenUsage(reported: TurnTokens): TokenUsage {
  return {
    inputTokens: reported.inputTokens,
    outputTokens: reported.outputTokens,
    ...(typeof reported.cachedReadTokens === 'number' ? { cacheReadTokens: reported.cachedReadTokens } : {}),
    ...(typeof reported.cachedWriteTokens === 'number' ? { cacheWriteTokens: reported.cachedWriteTokens } : {}),
    ...(typeof reported.thoughtTokens === 'number' ? { reasoningTokens: reported.thoughtTokens } : {}),
  }
}

/** Two model calls' counts as one: a part is kept only when both reported it. Undefined when a sum is not exact. */
function addCallTokens(a: TurnTokens | undefined, b: TurnTokens): TurnTokens | undefined {
  if (!a) return exactTokens(b) ? b : undefined
  const both = (x: number | null | undefined, y: number | null | undefined) =>
    typeof x === 'number' && typeof y === 'number' ? { value: x + y } : undefined
  const read = both(a.cachedReadTokens, b.cachedReadTokens)
  const write = both(a.cachedWriteTokens, b.cachedWriteTokens)
  const thought = both(a.thoughtTokens, b.thoughtTokens)
  const sum: TurnTokens = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(read ? { cachedReadTokens: read.value } : {}),
    ...(write ? { cachedWriteTokens: write.value } : {}),
    ...(thought ? { thoughtTokens: thought.value } : {}),
  }
  return exactTokens(sum) ? sum : undefined
}

/** Every count whole and within what a number holds exactly, so a sum of them survives the store's schema. */
function exactTokens(tokens: TurnTokens): boolean {
  const parts = [tokens.inputTokens, tokens.outputTokens, tokens.cachedReadTokens, tokens.cachedWriteTokens, tokens.thoughtTokens]
  return parts.every(value => value == null || (Number.isSafeInteger(value) && value >= 0))
}

const TOKEN_PARTS = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const

function precedesTokens(earlier: TokenUsage, later: TokenUsage): boolean {
  return (
    earlier.inputTokens <= later.inputTokens
    && earlier.outputTokens <= later.outputTokens
    && TOKEN_PARTS.every(part => earlier[part] === undefined || later[part] === undefined || earlier[part] <= later[part])
  )
}

function combineTokens(a: TokenUsage, b: TokenUsage | undefined, sign: 1 | -1): TokenUsage {
  // Counts stay whole and finite whatever an agent said: a session total of Infinity would be stored as null, which the
  // store's schema then refuses, and the Harness's sessions would no longer open.
  const at = (value: number) => (Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value))) : 0)
  const usage: TokenUsage = {
    inputTokens: at(a.inputTokens + sign * (b?.inputTokens ?? 0)),
    outputTokens: at(a.outputTokens + sign * (b?.outputTokens ?? 0)),
  }
  // A part is known only when both sides reported it (or there is no other side).
  for (const part of TOKEN_PARTS)
    if (a[part] !== undefined && (!b || b[part] !== undefined)) usage[part] = at(a[part] + sign * (b?.[part] ?? 0))
  return usage
}

const addTokens = (base: TokenUsage | undefined, turn: TokenUsage) => combineTokens(turn, base, 1)
const subtractTokens = (total: TokenUsage, base: TokenUsage | undefined) => combineTokens(total, base, -1)

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
/** How long a turn waits for its browser calls to settle: the broker's 5 s for the desktop app, and a margin. */
const TOOL_SETTLE_MS = 7_000

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/** An agent's error as it said it, without the JSON-RPC class every internal error starts with: 「Internal error: …」. */
function agentErrorText(error: RpcError): string {
  if (error.code !== RPC.internal) return error.message
  const rest = /^Internal error:\s*(\S[\s\S]*)$/u.exec(error.message)?.[1]
  return rest ?? error.message
}

/**
 * The agent's service refused the session's own record, as it does for one written under another login: Codex's
 * encrypted reasoning (`invalid_encrypted_content`), Claude's thinking signatures. Read from the raw error, before
 * redaction or clipping.
 */
const NATIVE_HISTORY_REJECTED = /invalid_encrypted_content|invalid [`'"]?signature[`'"]? in [`'"]?thinking[`'"]? block/iu

function nativeHistoryRejected(error: RpcError): boolean {
  const data = isObject(error.data) ? (error.data as Record<string, unknown>) : undefined
  return [error.message, data?.message, data?.details].some(
    text => typeof text === 'string' && NATIVE_HISTORY_REJECTED.test(text.slice(0, 20_000)),
  )
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

const REVIEW_STATUS: Record<string, 'approved' | 'denied' | 'timed-out' | 'aborted'> = {
  approved: 'approved',
  denied: 'denied',
  timedOut: 'timed-out',
  aborted: 'aborted',
}

/**
 * The verdict of a review the harness reported: the status in the event it attached, else what a completed report says
 * (failed says only that it was not approved). Undefined while it runs.
 */
function reviewVerdict(state: ToolState): 'approved' | 'denied' | 'timed-out' | 'aborted' | 'unknown' | undefined {
  for (const raw of [state.rawOutput, state.rawInput]) {
    const review = typeof raw === 'object' && raw !== null ? (raw as { review?: unknown }).review : undefined
    const status = typeof review === 'object' && review !== null ? (review as { status?: unknown }).status : undefined
    if (typeof status === 'string' && Object.hasOwn(REVIEW_STATUS, status)) return REVIEW_STATUS[status]
  }
  if (state.status === 'completed') return 'approved'
  return state.status === 'failed' ? 'unknown' : undefined
}

/** A draft's choices as a start may carry them: each option once, IDs and values as a session's `config` bounds them. */
function checkedStartConfig(config: unknown): Array<{ configId: string; value: string }> {
  if (config === undefined) return []
  const invalid = () => new AppError(400, 'config-value-invalid', '开始前选的设置无效')
  if (!Array.isArray(config) || config.length > MAX_START_CHOICES) throw invalid()
  const seen = new Set<string>()
  return config.map((entry: unknown) => {
    const { configId, value } = (entry ?? {}) as Record<string, unknown>
    if (typeof configId !== 'string' || !configId || configId.length > 128 || typeof value !== 'string' || value.length > 1024)
      throw invalid()
    if (seen.has(configId)) throw invalid()
    seen.add(configId)
    return { configId, value }
  })
}

const WIRES = new Set<unknown>(MODEL_WIRES)
/** How many of a service's models may each name what they fall back to in one session's route. */
const MAX_ROUTE_FALLBACK_MODELS = 64

/** The value of `option` that is `model`: the same ID, else the same model under the agent's spelling of it. */
function listedModel(option: SessionConfigOption, model: string): string | undefined {
  return (
    option.options.find(item => item.value === model)?.value
    ?? option.options.find(item => modelIdKey(item.value) === modelIdKey(model) || modelIdKey(item.name) === modelIdKey(model))?.value
  )
}

/**
 * The model choices of a session on a route: only models the gateway forwards. An agent given its model by name at
 * launch (`launch`) takes any of the service's models, whatever it lists itself; one that narrows its own list to the
 * gateway's (`providers`) keeps those of its options the service has, under its own values.
 */
function routedOptions(
  options: SessionConfigOption[],
  served: readonly string[],
  via: 'launch' | 'providers',
  values?: GatewayModelValues,
  wire?: ModelRoute['wire'],
): SessionConfigOption[] {
  const keys = new Set(served.map(modelIdKey))
  return options.map(option => {
    if (option.category !== 'model') return option
    const kept =
      via === 'launch'
        ? served.slice(0, 500).flatMap(id => {
            const value = values?.value(id, wire) ?? id
            const reported = option.options.find(item => item.value === value)
            return values?.reportedOnly && !reported ? [] : [{ ...reported, value, name: clip(id, 200) }]
          })
        : option.options.filter(item => keys.has(modelIdKey(item.value)) || keys.has(modelIdKey(item.name)))
    return { ...option, options: kept }
  })
}

/** The variable a `launch` route's token goes in for a session speaking `wire`. */
function tokenEnvOf(gateway: Extract<NonNullable<HarnessProfile['gateway']>, { via: 'launch' }>, wire: ModelRoute['wire']): string {
  return gateway.tokenEnvByWire?.[wire] ?? gateway.tokenEnv
}

/** The Host's route as a driver keeps it: only routing fields, each bounded. */
function checkedRoute(route: unknown): ModelRoute | undefined {
  if (route === undefined) return undefined
  const { providerId, model, wire, upstream, origin, fallbacks } = (route ?? {}) as Record<string, unknown>
  const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max
  const invalid = () => new AppError(400, 'model-route-invalid', '模型服务的转发设置无效')
  if (
    !text(providerId, 128)
    || !text(model, 200)
    || !WIRES.has(wire)
    || (upstream !== undefined && !WIRES.has(upstream))
    || !text(origin, 300)
  )
    throw invalid()
  // 「出错时改用」 as the Host fixed it for this session: bounded, and only routing fields.
  let checked: NonNullable<ModelRoute['fallbacks']> | undefined
  if (fallbacks !== undefined) {
    if (typeof fallbacks !== 'object' || fallbacks === null || Array.isArray(fallbacks)) throw invalid()
    const entries = Object.entries(fallbacks as Record<string, unknown>)
    if (entries.length > MAX_ROUTE_FALLBACK_MODELS) throw invalid()
    checked = {}
    for (const [name, list] of entries) {
      if (!text(name, 200) || !Array.isArray(list) || list.length === 0 || list.length > MAX_MODEL_FALLBACKS) throw invalid()
      checked[name] = list.map(item => {
        const candidate = (item ?? {}) as Record<string, unknown>
        if (
          !text(candidate.providerId, 128)
          || !text(candidate.model, 200)
          || !WIRES.has(candidate.upstream)
          || !text(candidate.origin, 300)
        )
          throw invalid()
        return {
          providerId: candidate.providerId,
          model: candidate.model,
          upstream: candidate.upstream as ModelRoute['wire'],
          origin: candidate.origin,
        }
      })
    }
  }
  return {
    providerId,
    model,
    wire: wire as ModelRoute['wire'],
    origin,
    ...(upstream !== undefined ? { upstream: upstream as ModelRoute['wire'] } : {}),
    ...(checked && Object.keys(checked).length ? { fallbacks: checked } : {}),
  }
}

/** A session's route as its summary shows it: the service and model chosen, and what that model falls back to. */
function routeSummary(route: ModelRoute): NonNullable<DriverTaskSummary['modelRoute']> {
  const fallbacks = route.fallbacks?.[route.model]
  return {
    providerId: route.providerId,
    model: route.model,
    ...(fallbacks?.length ? { fallbacks: fallbacks.map(item => ({ providerId: item.providerId, model: item.model })) } : {}),
  }
}

/** A fork's position, as a creation's payload names it. */
function codexMemberTurnHash(memberId: string, childTurnId: string): string {
  return sha256Hex(JSON.stringify([memberId, childTurnId]))
}

/** The Host's name for a new session, when it gives one (`CreateTaskInput.title`), at most as long as its own record keeps. */
function hostTitle(input: { title?: unknown }): string | undefined {
  return typeof input.title === 'string' && input.title.trim() ? input.title.slice(0, 120) : undefined
}

function forkKey(fork: unknown): { taskId: unknown; upToMessageId: unknown } {
  const { taskId, upToMessageId } = (fork ?? {}) as Record<string, unknown>
  return { taskId, upToMessageId }
}

/** What is sent in place of the text record is a text record of fewer turns; twice the Host's cap on one. */
const MAX_FORK_INSTEAD = 400_000

/** The Host's fork as a driver keeps it: the source and position bounded, the text record a part of the prompt. */
function checkedFork(fork: unknown, prompt: string): NonNullable<AcpRecord['fork']> {
  const { taskId, upToMessageId, prefixLength, instead } = (fork ?? {}) as Record<string, unknown>
  const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128
  if (
    !id(taskId)
    || !id(upToMessageId)
    || !Number.isSafeInteger(prefixLength)
    || (prefixLength as number) < 0
    || (prefixLength as number) > prompt.length
    || (instead !== undefined && (typeof instead !== 'string' || instead.length > MAX_FORK_INSTEAD))
  )
    throw new AppError(400, 'fork-invalid', '分叉的位置无效')
  return { taskId, upToMessageId, prefixLength: prefixLength as number, ...(typeof instead === 'string' ? { instead } : {}) }
}

/** A choice made in the session replaces what the draft chose for that option. True when there was one. */
function forgetStartChoice(task: AcpTask, configId: string, mode = false): boolean {
  const chosen = task.acp.startConfig
  const matches = (choice: StartChoice) => choice.configId === configId || (mode && choice.configId === LADDER_MODE)
  if (!chosen?.some(matches)) return false
  const left = chosen.filter(choice => !matches(choice))
  if (left.length) task.acp.startConfig = left
  else delete task.acp.startConfig
  return true
}

function assertPrompt(prompt: unknown, requestId: unknown, attachments?: AttachmentRef[]): void {
  if (typeof prompt !== 'string' || (!prompt.trim() && !attachments?.length) || prompt.length > 1_000_000)
    throw new AppError(400, 'invalid-prompt', '请输入不超过 1 MB 的任务内容')
  if (typeof requestId !== 'string' || !requestId || requestId.length > 256)
    throw new AppError(400, 'invalid-request-id', '缺少有效的请求标识')
}

/** A start's prompt, or with a seed an empty one: the seed waits for the first message. */
function assertStart(input: CreateTaskInput): void {
  if (input.seed !== undefined) {
    if (
      typeof input.seed !== 'string'
      || !input.seed.trim()
      || input.seed.length > 1_000_000
      || input.prompt !== ''
      || input.attachments?.length
      || input.fork
    )
      throw new AppError(400, 'invalid-prompt', '请输入不超过 1 MB 的任务内容')
    assertPrompt(input.seed, input.requestId)
    return
  }
  assertPrompt(input.prompt, input.requestId, input.attachments)
}

function steerUnknown(): AppError {
  return new AppError(409, 'steer-unknown', '这条追加是否送达无法确认，没有重发；本轮结束后看回复再决定是否重发')
}

function cancelledBeforeSend(): AppError {
  return new AppError(409, 'cancelled-before-send', '已在发送给 Harness 之前取消')
}

function definitionChanged(): AppError {
  return new AppError(409, 'agent-definition-changed', 'Agent 定义已变化，该会话不能继续。请新建会话。')
}

function accountUnavailable(): AppError {
  return new AppError(409, 'harness-account-unavailable', '这个会话所用的账号已移除或停用，请在模型菜单里换一个账号后再发送。')
}

function permissionDrift(): AppError {
  return new AppError(409, 'permission-drift', '该会话检测到权限模式漂移，已停止接收输入。请新建会话。')
}

function outsideProject(): AppError {
  return new AppError(409, 'history-outside-project', '这个会话不在所选项目的主文件夹里。')
}

function workspaceChanged(): AppError {
  return new AppError(409, 'workspace-changed', '这个会话使用的文件夹已不在项目中或找不到了，不能继续。请新建会话。')
}

function scopeUnavailable(): AppError {
  return new AppError(400, 'workspace-unavailable', '所选项目的文件夹与这台电脑记录的不一致')
}

/** How the folders a launch passes are compared: in order, with how they are passed. */
function foldersKey(folders: LaunchFolders | undefined): string {
  return folders?.paths.length ? JSON.stringify([folders.via, folders.paths]) : ''
}

/** The folders a session's stored launch passes, as `Confirmed` carries them. */
function storedFolders(acp: AcpRecord): LaunchFolders | undefined {
  return acp.folderVia && acp.folders?.length ? { via: acp.folderVia, paths: [...acp.folders] } : undefined
}

/**
 * The record a process started from `launch` is checked against. Taken whole from the launch: a part left out is
 * computed again without it, and the fingerprint no longer matches.
 */
function confirmedLaunch(launch: Launch): Confirmed {
  return {
    launchHash: launch.hash,
    definitionHash: launch.definitionHash,
    ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
    ...(launch.folders ? { folders: launch.folders } : {}),
    ...(launch.route ? { route: launch.route } : {}),
    ...(launch.account ? { account: launch.account } : {}),
  }
}

/** The launch on record for a session, from its stored record. */
function confirmedOf(acp: AcpRecord): Confirmed {
  const folders = storedFolders(acp)
  return {
    launchHash: acp.launchHash,
    definitionHash: acp.definitionHash,
    ...(acp.launchMode ? { launchMode: acp.launchMode } : {}),
    ...(folders ? { folders } : {}),
    ...(acp.route ? { route: acp.route } : {}),
    ...(acp.account ? { account: acp.account } : {}),
  }
}

/** A call reported running that nothing else holds: no ask, no result, no refusal, no row of another kind. */
function streaming(state: ToolState): boolean {
  return (
    state.status === 'in_progress'
    && !state.final
    && state.awaiting === 0
    && !state.blocked
    && !state.coalescedSubagent
    && !state.imageGeneration
  )
}

/** An update that carries only a call's output, and at most that it is running. */
function outputOnly(fields: ToolFields, raw: Record<string, unknown> | undefined): boolean {
  if (!raw || (fields.status != null && fields.status !== 'in_progress')) return false
  for (const key of Object.keys(raw)) if (!OUTPUT_FIELDS.has(key)) return false
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && !OUTPUT_FIELDS.has(key)) return false
  return true
}

function isActive(summary: DriverTaskSummary): boolean {
  return summary.status === 'running' || summary.status === 'waiting-approval'
}
function isObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Stops waiting on `promise` once `signal` aborts; the work itself continues for other waiters. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function describeExit(info: ExitInfo): string {
  if (info.error) return info.error
  if (info.signal) return `信号 ${info.signal}`
  return `退出码 ${info.code ?? '未知'}`
}

/** Recently previewed launch fingerprints kept to tell, at start, which part of a refused one changed. */
const PREVIEWS = 64
const DEFINITION_LOOKUP_MS = 5_000

function selected(optionId: string, note?: string): unknown {
  return { outcome: { outcome: 'selected', optionId, ...(note ? { note } : {}) } }
}

/** The option a permission answer selected; undefined when it was cancelled. */
function chosenOption(result: unknown): string | undefined {
  const outcome = isObject(result) ? (result as { outcome?: unknown }).outcome : undefined
  if (!isObject(outcome)) return undefined
  const { outcome: kind, optionId } = outcome as { outcome?: unknown; optionId?: unknown }
  return kind === 'selected' && typeof optionId === 'string' ? optionId : undefined
}

/**
 * One agent process per Latch task, each with its own working directory, environment and temporary directory;
 * Latch task ↔ ACP session is 1:1. Every session is full access (L3): the agent's own permission mode and questions
 * are advisory, and Latch only refuses to continue when it cannot confirm that mode.
 */
/** The process went away or stopped answering while the session was being reattached, before a turn existed. */
const START_ERRORS = new Set(['agent-exited', 'agent-timeout'])
/** The agent answered with an error then (a thread in use elsewhere, a malformed answer). */
const REFUSED_ERRORS = new Set(['agent-error', 'agent-protocol'])

/**
 * A prompt refused while its session was being reattached: nothing was recorded, so the answer says so with a code of
 * `NOT_ACCEPTED_5XX` (`agent-start-failed`, `agent-refused`) instead of a 5xx a client must treat as result unknown.
 */
function notAccepted(error: unknown): unknown {
  if (!(error instanceof AppError)) return error
  if (START_ERRORS.has(error.code)) return new AppError(503, 'agent-start-failed', error.message)
  return REFUSED_ERRORS.has(error.code) ? new AppError(502, 'agent-refused', error.message) : error
}

/** An unanswered child may still be working even if its parent already finished. */
function hasUnsettledChildren(live: Live | undefined, taskId: string): boolean {
  if (live) for (const child of live.children.values()) if (child.taskId === taskId && !child.ended) return true
  return false
}

/**
 * Settles every subagent row that still says it is working, with its unfinished calls, once the process that ran it is
 * gone: nobody can say what it did. Returns how many rows it settled.
 */
function settleLostSubagents(task: AcpTask, at: string): number {
  let changed = 0
  for (const [index, message] of task.messages.entries())
    if (message.subagent && unsettled(message, true) && settleSubagent(editableRow(task.messages, index), at, true)) changed++
  return changed
}

export class AgentRuntime implements Bridge, SizedBridge {
  /** Sessions whose options on a service model were kept already (`noteServiceOptions`). */
  private readonly servicesNoted = new WeakSet<AcpTask>()
  private state: AcpState = emptyAcpState()
  private readonly fileTracking: RunFileTracking
  private readonly store: AcpStore
  private readonly commandCache: CommandCache
  /** `HarnessProfile.savedRules` notes per session, read when it binds. */
  private readonly savedRules = new Map<string, string[]>()
  private readonly extensionReports: CommandCache
  private readonly pendingReportSources = new Map<string, Promise<void>>()
  private readonly workspaceRoot: string
  private readonly redact: (text: string) => string
  /** The lines for the ordinary life of this definition's processes and turns. */
  private readonly telemetry: Telemetry
  /** Traces still being written, for `close` to wait on. */
  private readonly traces = new Set<ProtocolTrace>()
  /** Every gateway token a process of this runtime was given, so that none is repeated in what it says. */
  private readonly tokens = new Set<string>()
  private readonly permanentTokens = new Set<string>()
  private readonly recentEphemeralTokens: string[] = []
  private tokenRegex: RegExp | null | undefined = undefined
  private readonly selection: ProfileSelection
  /** What this definition's processes say about logging in, shared with the driver that shows it. */
  private readonly auth: AuthFacts
  private readonly profile?: AcpPermissionProfile
  private readonly clock: () => number
  private readonly runs = new Map<string, Run>()
  private readonly permissions = new Map<string, Permission>()
  /**
   * Each session's calls of its current turn (`seq`), by the agent's ID. `left`: the calls the turn before left
   * unfinished, which Latch closed when that turn ended; a late report of one still goes to its own row (`lateToolReport`).
   */
  private readonly tools = new Map<string, { seq: number; calls: Map<string, ToolState>; left?: Map<string, ToolState> }>()
  /** Each session's read of its proposals file, one at a time. */
  private readonly proposalReads = new Map<string, Promise<void>>()
  private readonly roundReads = new Map<string, Promise<void>>()
  /** Sessions whose board proposal is in flight: their file is read until it ends (`watchProposals`). */
  private readonly proposalWatches = new Map<string, ReturnType<typeof setTimeout>>()
  /** Assistant text that arrived outside a turn and is being appended to a settled message. */
  private readonly stray = new Map<string, { id: string; acpMessageId?: string }>()
  /** What each compaction row says so far, by session and compaction ID; the row itself is the record. */
  private readonly compactions = new Map<string, { status: string; summary: string; error?: string }>()
  /** Setup of a task's ACP session; a cancel before session/prompt aborts it instead of killing the process. */
  private readonly attaching = new Map<string, { promise: Promise<Binding>; controller: AbortController }>()
  /** Earlier agent sessions loaded for a preview, by load ID, each on a process held for it. */
  private readonly external = new Map<string, ExternalLoad>()
  /** Adoptions in progress, by the session ID the Host chose. */
  private readonly adopting = new Map<string, { agentSessionId: string; promise: Promise<Adopted> }>()
  /** Background cleanup of removed tasks: session/delete, process stop, temporary directory. */
  private readonly forgetting = new Map<string, Promise<void>>()
  private readonly inflight = new Map<string, { payloadHash: string; promise: Promise<void> }>()
  private readonly steering = new Map<string, { payloadHash: string; promise: Promise<SteerOutcome> }>()
  private readonly notifications = new SessionNotifications()
  private readonly lifetime = new AbortController()
  private readonly lives = new Map<string, Live>()
  /** Detached processes stopping in the background (separate-store account moves); awaited on `close()`. */
  private readonly stoppingLives = new Set<Live>()
  private readonly spawning = new Map<string, Promise<Live>>()
  /** Sessions whose process `warm` is starting: they take no other session's place. */
  private readonly warming = new Set<string>()
  /**
   * Sessions handed to their CLI in the terminal. `warm` starts no process for one, so nothing but the person's next
   * turn here brings a second driver to the native session.
   */
  private readonly terminalHandoffs = new Set<string>()
  /** Requests on a task's process outside a turn or setup, such as a config change; its process must not be stopped. */
  private readonly holds = new Map<string, number>()
  /** Sessions whose agent 核对 is reading: nothing else may reach their process meanwhile. */
  private readonly checking = new Set<string>()
  /** A new turn must not use the old mode while its replacement is being prepared or applied. */
  private readonly modeWrites = new Set<string>()
  /** A mode change owns this session through stop, resume and service read-back. */
  private readonly processModeChanges = new Map<string, { value: string; authorize?: () => void }>()
  private readonly launchThinkingChanges = new Map<string, { selected: { model: string; value: string }; authorize?: () => void }>()
  /** A move to another route owns this session through stop, the new route's start, resume and the model's read-back. */
  private readonly routeChanges = new Map<string, { authorize?: () => void; carry?: true; done: Promise<void> }>()
  /** How many times each session's agent has reported its options, from a response or a notification. */
  private readonly configReports = new Map<string, number>()
  /** Per session, what the harness's own settings do that its approvals do not show, as its process last said. */
  private readonly settingsNotes = new Map<string, string[]>()
  /** Tasks whose ACP session is being set up and first checked; mode reports then are its starting point, not drift. */
  private readonly quiet = new Map<string, number>()
  /** Mode changes Latch has requested per task and not yet seen answered. */
  private readonly changes = new Map<string, Set<ModeChange>>()
  /** Tasks whose recorded mode dates from an earlier process and has not been reported by the current one. */
  private readonly unconfirmed = new Set<string>()
  /** Launch fingerprint → its definition part and folders, for launches recently previewed. */
  private readonly previews = new Map<string, Previewed>()
  /** New sessions whose agent is started, to learn whether it takes their folders, before they are recorded. */
  private readonly creating = new Map<string, { payloadHash: string; promise: Promise<{ sessionId: string }> }>()
  /** The store sees these for the first commit. Readers must not open them or send a turn until it succeeds. */
  private readonly unpublishedImports = new Set<string>()
  private definitionLookup?: { at: number; hash: string | undefined }
  /** The catalogue read in progress; every request while it runs shares it. */
  private reading?: Promise<{ ran: boolean }>
  private readingModel?: string
  private readingNow = false
  /** Models a read was asked for, by definition: a selection reads each once, even when that read failed. */
  private readonly modelReads = new Set<string>()
  /** The harness's own MCP servers as it last reported them, for the definition it reported them under. Memory only. */
  private ownMcpState?: { definitionHash: string; last?: HarnessMcpReport; failed?: { at: string; message: string } }
  /** 读取 of the harness's own MCP servers in progress; a second request shares it. */
  private mcpReading?: Promise<void>
  /** The subscription's limits as this definition's processes said them. Memory only. */
  private readonly quotaFacts = new QuotaFacts()
  private quotaDefinition?: string
  /** When the harness was last asked for its limits, by a request or by its command; one floor for both. */
  private quotaAskedAt?: number
  /** Who said what the Host's own read reported: not a process, so it never goes away with one. */
  private readonly hostQuotaSource = {}
  /** Who said what a read for someone looking reported; its next read replaces it. */
  private readonly lookQuotaSource = {}
  /** A read for someone looking in progress; a second request shares it. */
  private quotaLooking?: Promise<void>
  /** Serializes resetQuota calls on this runtime instance. */
  private quotaResetQueue: Promise<unknown> = Promise.resolve()
  /** When the last read for someone looking started. Memory only: a restarted Host may ask at once. */
  private quotaLookedAt?: number
  /** How the last read for someone looking ended with nothing, for the definition it was made under. Memory only. */
  private quotaLookFailed?: { definitionHash: string; at: string; reason: QuotaReadFailure }
  /**
   * When a read for someone looking was answered with nothing to report outside a turn (no plan limits for this login,
   * or a program without the request), for the definition it was made under. Memory only.
   */
  private quotaLookNone?: { definitionHash: string; at: number }
  private started?: Promise<void>
  private closing?: Promise<void>
  private closed = false
  /** Turn records waiting on the Host's read of their tokens (`readTurnUsage`). */
  private readonly usageReads = new Set<Promise<void>>()
  private loaded = false
  private storageFailure?: unknown
  /** Sessions whose open reply waits for a write of its own (`markDraft`). */
  private draftWrites = new Map<string, NodeJS.Timeout>()
  /** How long the last write to the store took, serialising included. */
  private lastWriteMs = 0
  /** The plans an agent named by ID in a session's current turn (`plan_update`), in the order it first sent them. */
  private plansById = new Map<string, Map<string, PlanEntry[]>>()
  private writing?: Promise<void>
  private writeTimer?: ReturnType<typeof setTimeout>
  /** Pending output-only changes enter the write queue at their deadline or when that session is flushed. */
  private readonly progressWrites = new Map<string, ReturnType<typeof setTimeout>>()
  private version = 0
  private durable = 0
  private waiters: Array<{ version: number; resolve(): void; reject(error: unknown): void }> = []
  /** Sessions changed since the last write began; each has its own file (`createAcpStore`). */
  private readonly unwritten = new Set<string>()
  /** A change that names no session (`mark()`): every session is compared with its file at the next write. */
  private allUnwritten = false
  /** Top-level catalogue, quota, or other metadata changed. */
  private headerUnwritten = false
  /** Receipt key to task ID, including receipts removed since the last write began. */
  private readonly receiptsUnwritten = new Map<string, string>()
  /**
   * Sessions whose rows took running output in place: their revision, snapshot and notice wait for `OUTPUT_NOTIFY_MS`.
   * `dirty` is false when the output changed nothing (the notice still reports the session alive).
   */
  private readonly lagging = new Map<string, { task: AcpTask; timer: ReturnType<typeof setTimeout>; dirty: boolean }>()
  /** Per-session message and static revisions, so an update that says so leaves the rows or the other fields as last read. */
  private readonly messagesRevisions = new Map<string, number>()
  private readonly staticRevisions = new Map<string, number>()
  private readonly rowSnapshots = new RowSnapshots<RowSnapshot>()
  /** Stored rows of subagents that can be stopped, as `withRowStops` shows them. */
  private readonly markedRows = new WeakMap<StoredRow, { stopsKey: string; row: StoredRow }>()
  private readonly detailStaticCache = new Map<string, { staticRevision: number; fields: DetailStaticFields }>()

  readonly resetQuota?: Bridge['resetQuota']

  constructor(
    private readonly agent: AgentRecord,
    private readonly options: HarnessHostOptions,
    private readonly health: AgentHealth,
    private readonly limits: ResolvedOptions,
    private readonly onClosed?: () => void,
  ) {
    if (selectProfile(agent).profile?.wire === 'codex') {
      this.resetQuota = input => this.enqueueQuotaReset(input)
    }
    this.store = createAcpStore(options.dataDir, { log: text => limits.log(text) })
    this.telemetry = new Telemetry(agent.id, limits.log, health.counters)
    this.commandCache = new CommandCache(options.dataDir)
    this.extensionReports = new CommandCache(options.dataDir, 'extensions')
    this.fileTracking = new RunFileTracking({
      track: options.trackFiles,
      current: (id, runId) => this.state.tasks[id]?.summary.runId === runId,
      notify: id => this.notify(id),
    })
    this.workspaceRoot = resolve(options.workspaceRoot)
    const own = redactor({
      ...agent.env,
      ...(agent.accountDirectory ? { accountDirectory: agent.accountDirectory } : {}),
      ...(agent.sharedSessions ? { sharedHome: agent.sharedSessions.home } : {}),
      ...(agent.sharedSessions?.sqliteHome ? { sharedSqliteHome: agent.sharedSessions.sqliteHome } : {}),
    })
    // An agent's error may echo the gateway token it was given, or part of a key from its own configuration.
    this.redact = text => {
      const cleaned = own(text)
      const pattern = this.compiledTokenRegex()
      const masked = pattern ? cleaned.replace(pattern, '[redacted]') : cleaned
      return redactKnownSecrets(masked)
    }
    this.selection = selectProfile(agent)
    this.auth = authFacts(agent, true)
    this.profile = this.selection.profile?.permission
    this.clock = options.clock ?? Date.now
  }

  private now(): string {
    return isoTime(this.clock())
  }

  private recordOutput(run: Run): void {
    run.lastOutputAt = this.clock()
    run.firstOutputAt ??= run.lastOutputAt
    run.steersSinceOutput?.clear()
  }

  /** Moves a turn to a phase; `since` changes only when the phase or its tool does. */
  private phase(run: Run, phase: NonNullable<DriverTaskDetail['activity']>['phase'], toolName?: string, since?: string): void {
    if (run.activity.phase === phase && run.activity.toolName === toolName && run.activity.since) return
    run.activity = { phase, ...(toolName !== undefined ? { toolName } : {}), since: since ?? this.now() }
    run.lastEventAt = this.clock()
  }

  /** Back to work after a call, a reply or an answer: a call still running is what the turn is doing. */
  private working(run: Run): void {
    const calls = this.tools.get(run.taskId)
    // The last one still running, read in place: this runs for every chunk of a reply.
    let running: ToolState | undefined
    if (calls?.seq === run.seq)
      for (const state of calls.calls.values()) if (state.status === 'in_progress' && !state.final) running = state
    run.runningTool = running
    if (running) this.phase(run, 'tool', toolLabel(running))
    else this.phase(run, 'model')
  }

  /** What a live turn is doing, for its summary; the Host adds the silence thresholds. */
  private liveOf(run: Run): RunLive {
    const { phase, since } = run.activity
    const tool = phase === 'tool' ? run.runningTool : undefined
    return {
      runId: run.id,
      // The summary's activity has no phase of its own for recording the folders: still starting.
      activity: phase === 'tool' ? (tool?.kind === 'execute' ? 'command' : 'tool') : phase === 'tracking' ? 'starting' : phase,
      ...(tool ? { commandName: clip(this.redact(commandName(tool)), COMMAND_NAME_LIMIT) } : {}),
      since: since ?? isoTime(run.clock.startedAt),
      ...run.clock.live(),
      lastEventAt: isoTime(Math.max(run.lastEventAt, run.lastOutputAt ?? 0)),
      ...(run.lastOutputAt !== undefined ? { lastOutputAt: isoTime(run.lastOutputAt) } : {}),
      ...(run.unrecognized ? { unrecognized: run.unrecognized } : {}),
      ...(run.queue ? { harnessQueue: { ...run.queue } } : {}),
      ...(run.awaitingSubagents && run.wakeupEventAt === undefined ? { awaitingSubagents: run.awaitingSubagents } : {}),
    }
  }

  /** The stored summary with what only the live turn knows, which is never stored. */
  private projected(task: AcpTask): DriverTaskSummary {
    const run = this.runs.get(task.summary.id)
    if (run && this.preparing(task, run)) {
      // The new run's ID, so a stop that names it reaches it; the last run's outcome is no longer this one's.
      const { runOutcome: _outcome, runEnd: _end, ...summary } = task.summary
      return { ...summary, status: 'running', runId: run.id, live: this.liveOf(run) }
    }
    return run && isActive(task.summary) ? { ...task.summary, live: this.liveOf(run) } : task.summary
  }

  /**
   * A prompt to a session whose process is still being started, resumed and checked: not recorded until then, but shown
   * as starting at once, so its stop button is there; never stored.
   */
  private preparing(task: AcpTask, run: Run): boolean {
    return !isActive(task.summary) && run.userMessageId === undefined && !run.sent
  }

  private rememberToken(token: string, permanent = false): void {
    if (!token) return
    if (permanent) {
      if (this.permanentTokens.has(token)) return
      this.permanentTokens.add(token)
      this.tokens.add(token)
      this.tokenRegex = undefined
      return
    }
    if (this.tokens.has(token)) return
    this.tokens.add(token)
    this.recentEphemeralTokens.push(token)
    // Bound ephemeral token history so long-running Hosts stay O(1) while retaining recent tokens for late stderr.
    while (this.recentEphemeralTokens.length > 64) {
      const evicted = this.recentEphemeralTokens.shift()!
      if (!this.permanentTokens.has(evicted)) this.tokens.delete(evicted)
    }
    this.tokenRegex = undefined
  }

  private compiledTokenRegex(): RegExp | null {
    if (this.tokenRegex !== undefined) return this.tokenRegex
    if (this.tokens.size === 0) {
      this.tokenRegex = null
      return null
    }
    const escaped = [...this.tokens].sort((a, b) => b.length - a.length).map(token => token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    this.tokenRegex = new RegExp(escaped.join('|'), 'gu')
    return this.tokenRegex
  }

  liveRuns(): Array<{ sessionId: string; live: RunLive }> {
    const found: Array<{ sessionId: string; live: RunLive }> = []
    for (const [sessionId, run] of this.runs) {
      const task = this.state.tasks[sessionId]
      if (task && isActive(task.summary)) found.push({ sessionId, live: this.liveOf(run) })
    }
    return found
  }

  heldTaskIds(): readonly string[] {
    return this.store.held()
  }

  largestSessions(limit: number): SessionSize[] {
    return largestSessions(this.store.sizes(), this.state.tasks, limit)
  }

  activityCounts(): { running: number; waiting: number } {
    let running = 0
    let waiting = 0
    for (const task of Object.values(this.state.tasks)) {
      if (task.summary.status === 'running') running++
      else if (task.summary.status === 'waiting-approval') waiting++
    }
    return { running, waiting }
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new AppError(503, 'runtime-closed', '运行节点已关闭'))
    return (this.started ??= (async () => {
      this.state = await this.store.load()
      if (this.state.quota) {
        this.quotaDefinition = this.state.quota.definitionHash
        this.quotaFacts.restore(this.state.quota.value)
      }
      await Promise.all([this.commandCache.load(), this.extensionReports.load()])
      this.loaded = true
      const scanned = blockingSection('recovery.scan')
      const changed = new Set<string>()
      const recovered = { interrupted: 0, unknownTools: 0, drafts: 0, subagents: 0 }
      for (const task of Object.values(this.state.tasks)) {
        // A restart can interrupt a flag change after ACP reported but before the chosen launch was committed.
        if (this.restoreLaunchFlag(task)) {
          this.touch(task)
          changed.add(task.summary.id)
        }
        if (task.acp.accountMove) {
          this.unfinishedAccountMove(task)
          changed.add(task.summary.id)
        }
        if (task.acp.routeMove) {
          this.unfinishedMove(task)
          changed.add(task.summary.id)
        }
        for (const [index, stored] of task.messages.entries()) {
          if (stored.steerDelivery !== 'pending' && !stored.outputsPending) continue
          const row = editableRow(task.messages, index)
          if (row.steerDelivery === 'pending') {
            row.steerDelivery = 'unknown'
            task.revision++
            changed.add(task.summary.id)
          }
          if (row.outputsPending) {
            delete row.outputsPending
            row.outputsTruncated = true
            row.outputsReason ??= 'interrupted'
            task.revision++
            changed.add(task.summary.id)
          }
        }
        for (const event of task.contextEvents ?? []) {
          if (event.status !== 'in_progress') continue
          event.status = 'unknown'
          task.revision++
          changed.add(task.summary.id)
        }
        const draft = task.acp.liveDraft
        if (draft) {
          delete task.acp.liveDraft
          changed.add(task.summary.id)
          const interrupted = task.summary.status === 'running' || task.summary.status === 'waiting-approval'
          // The reply a stopped Host was still streaming keeps its ID; one that settled meanwhile is already a row. The
          // turn did not settle, so the row gets no end time, as its user message gets none below.
          if (interrupted && (draft.text || draft.reasoning) && !task.messages.some(item => item.id === draft.id)) {
            const model = modelName(task.config)
            const thinking = thinkingName(task.config)
            recovered.drafts++
            task.messages.push({
              id: draft.id,
              role: 'assistant',
              text: draft.text,
              state: 'failed',
              ...(draft.codexPhase ? { codexPhase: draft.codexPhase } : {}),
              ...(draft.reasoning ? { reasoning: draft.reasoning } : {}),
              createdAt: draft.createdAt,
              ...(model ? { model: clip(model, 200) } : {}),
              ...(thinking ? { thinking: clip(thinking, 200) } : {}),
            })
          }
        }
        if (task.summary.status !== 'running' && task.summary.status !== 'waiting-approval') {
          // A turn that went idle leaves a subagent that is still working as it is (`finishTurn`), for the exit of its
          // process to settle (`onExit`). No process outlives the Host, so one that was stopped without seeing that
          // exit settles the rows here. The session's own turn had ended: its status and its place in the list stay.
          const settledRows = settleLostSubagents(task, this.now())
          if (settledRows) {
            recovered.subagents += settledRows
            task.revision++
            changed.add(task.summary.id)
          }
          continue
        }
        const at = this.now()
        const unknown = task.messages.flatMap(item =>
          toolRowMayHaveRun(item) ? [{ messageId: item.id, name: item.tool?.title ?? item.toolName ?? 'tool' }] : [],
        )
        for (const [index, stored] of task.messages.entries()) {
          if (!unsettled(stored, true)) continue
          const row = editableRow(task.messages, index)
          if (row.subagent) recovered.subagents += settleSubagent(row, at, true) ? 1 : 0
          else if (settleToolMessage(row, at)) row.interrupted = true
        }
        recovered.interrupted++
        recovered.unknownTools += unknown.length
        task.summary.status = 'interrupted'
        task.summary.runOutcome = 'interrupted'
        task.summary.runEnd = runEndRecord('host-stopped', at, unknown)
        // The turn did not settle, so its user message gets no times: its duration is unknown.
        task.messages.push(interruptedNote(this.now()))
        this.touch(task)
        changed.add(task.summary.id)
      }
      scanned(() => Object.values(this.state.tasks).reduce((rows, task) => rows + task.messages.length, 0))
      this.telemetry.recovery(recovered)
      if (changed.size) {
        // Only the sessions recovery changed are written again.
        for (const id of changed) this.invalidateCaches(id)
        this.markWrite()
        await this.flush()
      }
      await freezeLoadedRows(Object.values(this.state.tasks))
    })())
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.closed = true
      this.lifetime.abort()
      for (const timer of this.proposalWatches.values()) clearTimeout(timer)
      this.proposalWatches.clear()
      await this.started?.catch(() => {})
      this.fileTracking.dispose()
      const runs = [...this.runs.values()]
      for (const run of runs) this.requestCancel(run, false)
      if (runs.length)
        await this.within(Promise.all(runs.map(run => run.done)), Math.min(this.limits.cancelGraceMs, this.limits.stopGraceMs))
      // Stopping the processes settles every remaining turn and setup request as interrupted.
      await this.stopAll()
      await Promise.allSettled([...this.spawning.values()])
      await this.stopAll()
      // What the stopped processes last said is on disk before the driver is closed.
      await Promise.all([...this.traces].map(trace => trace.settled()))
      await Promise.allSettled([...this.creating.values()].map(entry => entry.promise))
      await Promise.allSettled([...this.forgetting.values()])
      await Promise.all(runs.map(run => run.done))
      await Promise.allSettled([...this.inflight.values()].map(entry => entry.promise))
      await Promise.all([...this.runs.values()].map(run => run.done))
      await this.fileTracking.close()
      // Turns whose tokens the Host is still reading are recorded before the driver is gone.
      await Promise.allSettled([...this.usageReads])
      for (const taskId of [...this.lagging.keys()]) this.catchUp(taskId)
      if (this.writeTimer !== undefined) {
        clearTimeout(this.writeTimer)
        this.writeTimer = undefined
      }
      if (this.loaded) await this.flush().catch(() => {})
      await Promise.all([this.commandCache.close(), this.extensionReports.close()])
      try {
        await this.store.close()
      } finally {
        this.auth.forgetReports()
        this.notifications.clear()
        this.onClosed?.()
      }
    })())
  }

  async listTasks(): Promise<DriverTaskSummary[]> {
    await this.ready()
    const tasks = Object.values(this.state.tasks)
    return timedSync(
      'driver.list',
      () =>
        structuredClone(
          (this.unpublishedImports.size ? tasks.filter(task => !this.unpublishedImports.has(task.summary.id)) : tasks)
            .map(task => this.projected(task))
            .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0)),
        ),
      tasks.length,
    )
  }

  async taskSummary(sessionId: string): Promise<DriverTaskSummary | undefined> {
    await this.ready()
    if (this.unpublishedImports.has(sessionId)) return undefined
    const task = Object.hasOwn(this.state.tasks, sessionId) ? this.state.tasks[sessionId] : undefined
    return task && structuredClone(this.projected(task))
  }

  async conversationText(sessionId: string, selection: ConversationSelection, includeToolOutputs = false) {
    await this.ready()
    const task = this.task(sessionId)
    return {
      summary: structuredClone(this.projected(task)),
      messages: selectConversationText(task.messages as Message[], selection, includeToolOutputs),
    }
  }

  async taskMessage(
    sessionId: string,
    index: number | 'latest',
  ): Promise<{ summary: DriverTaskSummary; count: number; message?: Message }> {
    await this.ready()
    const task = this.task(sessionId)
    const count = task.messages.length
    const row = task.messages[index === 'latest' ? count - 1 : index]
    const message = row && (structuredClone(this.withRowStops(sessionId, row, this.stopsKey(sessionId))) as Message)
    return { summary: structuredClone(this.projected(task)), count, ...(message ? { message } : {}) }
  }

  /** Everything `detail` says but the rows. Nothing it reads is kept, so a pass over many sessions leaves the caches alone. */
  async taskHead(sessionId: string): Promise<DriverTaskHead> {
    await this.ready()
    const task = this.task(sessionId)
    const known = this.detailStaticCache.get(sessionId)
    const fields =
      known?.staticRevision === (this.staticRevisions.get(sessionId) ?? 0)
        ? known.fields
        : this.staticFields(task, this.readRows(task) as readonly Message[])
    return { ...this.head(task), ...fields }
  }

  /** The rows `detail` would show, one by one: what it last showed of the session stays as it is. */
  async taskRows(sessionId: string, selection: RowSelection): Promise<{ summary: DriverTaskSummary } & SelectedRows> {
    await this.ready()
    const task = this.task(sessionId)
    const rows = this.readRows(task)
    const stopsKey = this.stopsKey(sessionId)
    const earlier = this.rowSnapshots.get(sessionId)?.rows
    const { firstUser, rows: selected } = selectRows(rows as readonly Message[], selection)
    return {
      summary: structuredClone(this.projected(task)),
      firstUser,
      rows: selected.map(({ index }) => {
        const row = rows === task.messages ? this.settledRow(task.messages, index, earlier?.[index]) : rows[index]!
        return { index, message: this.withRowStops(sessionId, row, stopsKey) as Message }
      }),
    }
  }

  /** Where `detail` takes the rows from: as last read until an edit is announced (`lagging`), else as they are stored. */
  private readRows(task: AcpTask): readonly StoredRow[] {
    const known = this.rowSnapshots.get(task.summary.id)
    return known?.revision === (this.messagesRevisions.get(task.summary.id) ?? 0) ? known.rows : task.messages
  }

  async detail(sessionId: string): Promise<DriverTaskDetail> {
    await this.ready()
    const done = blockingSection('driver.detail')
    const task = this.task(sessionId)
    const messages = this.shownRows(task)
    const staticRevision = this.staticRevisions.get(sessionId) ?? 0
    let cached = this.detailStaticCache.get(sessionId)
    if (cached?.staticRevision !== staticRevision) cached = { staticRevision, fields: this.staticFields(task, messages) }
    this.detailStaticCache.delete(sessionId)
    this.detailStaticCache.set(sessionId, cached)
    while (this.detailStaticCache.size > 128) this.detailStaticCache.delete(this.detailStaticCache.keys().next().value!)
    const detail: DriverTaskDetail = { ...this.head(task), ...cached.fields, messages }
    done(messages.length)
    return detail
  }

  /** The fields of `detail` that change rarely, frozen. */
  private staticFields(task: AcpTask, rows: readonly Message[]): DetailStaticFields {
    const plan = currentTurnPlan(rows, task.plan)
    return deepFreeze(
      structuredClone({
        ...(task.usageReport ? { usageReport: task.usageReport } : {}),
        ...(task.contextEvents?.length ? { contextEvents: task.contextEvents } : {}),
        ...(task.commands ? { commands: task.commands } : {}),
        ...(task.skills ? { skills: task.skills } : {}),
        ...(task.skills && task.skillsTruncated ? { skillsTruncated: true as const } : {}),
        ...(plan?.length ? { plan } : {}),
        ...(task.config?.length ? { config: task.config } : {}),
        ...(task.acp.startConfig?.length ? { startChoices: task.acp.startConfig } : {}),
        ...(task.acp.contextCleared ? { contextCleared: true as const } : {}),
      }),
    )
  }

  /** The other fields of `detail`: the run, its approvals and what the session may do now. */
  private head(task: AcpTask): DriverTaskHead {
    const sessionId = task.summary.id
    const run = this.runs.get(sessionId)
    const active = isActive(task.summary) || (run !== undefined && this.preparing(task, run))
    const segment = active ? run?.segment : undefined
    const wire = this.lives.get(sessionId)?.wire
    const codexTeam = this.selection.profile?.wire === 'codex' && !wire?.stopping ? wire?.codexTeam : undefined
    const fileChanges = this.fileTracking.projection(sessionId, task.summary.runId)
    return structuredClone({
      summary: this.projected(task),
      approvals: this.openApprovals(sessionId),
      liveText: segment?.text ?? '',
      cursor: task.revision,
      ...(fileChanges ? { fileChanges } : {}),
      ...(segment ? { liveMessageId: segment.id } : {}),
      ...(segment?.reasoning ? { liveReasoning: segment.reasoning, ...segment.reasoningTimer.live() } : {}),
      ...(active && run ? { activity: run.activity, ...run.clock.live() } : {}),
      ...(active && run?.lastOutputAt !== undefined ? { lastOutputAt: isoTime(run.lastOutputAt) } : {}),
      permission: this.permissionView(task),
      ...(active && run && this.steerable(run)
        ? { steer: true as const, ...(run.live?.capabilities.steerAttachments ? { steerAttachments: true as const } : {}) }
        : {}),
      clearContext: true,
      ...(codexTeam ? { codexTeam } : {}),
    })
  }

  /**
   * The session's rows as readers see them: the stored rows themselves, frozen, in a frozen array that stays the same
   * until one of them changes. Freezing an edited row is all a read does to it; `editableRow` copies it for the next edit.
   */
  private shownRows(task: AcpTask): Message[] {
    const id = task.summary.id
    const revision = this.messagesRevisions.get(id) ?? 0
    const stopsKey = this.stopsKey(id)
    const known = this.rowSnapshots.get(id)
    let snapshot = known
    if (!snapshot || snapshot.revision !== revision || snapshot.stopsKey !== stopsKey) {
      const rows = known?.revision === revision ? known.rows : this.settledRows(task.messages, known?.rows)
      snapshot = { revision, rows, stopsKey, shown: stopsKey ? this.withStops(task, rows, stopsKey, known?.shown) : rows }
    }
    this.rowSnapshots.set(id, snapshot)
    return snapshot.shown as Message[]
  }

  /** The stored rows, frozen. An edit that left a row as it was gets the object back that readers already know. */
  private settledRows(stored: StoredRow[], earlier: readonly StoredRow[] | undefined): readonly StoredRow[] {
    // By index: every read of a long session passes over all its rows here.
    for (let index = 0; index < stored.length; index++) this.settledRow(stored, index, earlier?.[index])
    return frozenRows(stored, earlier)
  }

  private settledRow(stored: StoredRow[], index: number, kept: StoredRow | undefined): StoredRow {
    const row = stored[index]!
    if (row === kept || Object.isFrozen(row)) return row
    // Frozen even when it is not kept: whoever still holds it must fail to edit it, not edit what is stored nowhere.
    deepFreeze(row)
    if (kept?.id === row.id && isDeepStrictEqual(row, kept)) stored[index] = kept
    return stored[index]!
  }

  /**
   * Lets go of the agent's session so that the next bind opens a new one: what the person chose for the model, thinking
   * and the rest is set on it again, the mode is set and read back as for any session, and an agent's instructions go
   * with its first turn as they did with the session's first. Until a user message is recorded on the new session, the
   * task says its context was cleared, so the message that is (whether or not it asked) shows the boundary.
   */
  private clearContext(task: AcpTask): void {
    // A seed is for the first message of the session's context: a new context starts without it.
    delete task.acp.seed
    delete task.acp.seedFrom
    if (task.acp.contextCleared) return
    task.acp.contextCleared = true
    task.acp.contextEpoch = (task.acp.contextEpoch ?? 0) + 1
    for (const event of task.contextEvents ?? []) if (event.status === 'in_progress') event.status = 'unknown'
    // The old session's context window, cumulative session counters and cost say nothing about the new one; `summary.usage` stays as the task's total.
    if (task.summary.usage) task.acp.priorContextsUsage = structuredClone(task.summary.usage)
    delete task.acp.sessionUsage
    delete task.acp.sessionOriginUsage
    delete task.acp.sessionUnmeasuredOrigin
    delete task.acp.sessionCost
    delete task.acp.turnSessionTotals
    delete task.usageReport
    const live = this.lives.get(task.summary.id)
    if (live?.mcp) {
      for (const lease of live.mcp) lease.close()
      delete live.mcp
    }
    // Reset before attaching: the new session can read a prompt through its bridge during session/new.
    delete task.acp.outsideRead
    // A new context has seen no digest yet.
    delete task.acp.noteSent
    const prior = task.acp.acpSessionId
    if (prior !== undefined) {
      const chosen = task.acp.startConfig ?? []
      const carried = (task.config ?? [])
        .filter(option => !this.isModeOption(task, option) && !chosen.some(choice => choice.configId === option.id))
        .map(option => ({
          configId: option.id,
          value: option.currentValue,
          ...(option.category ? { category: option.category } : {}),
          label: option.options.find(item => item.value === option.currentValue)?.name ?? option.currentValue,
        }))
      if (carried.length) task.acp.startConfig = [...chosen, ...carried]
      delete task.acp.acpSessionId
      this.retireSession(task.acp, prior, task.acp.account)
      this.preserveLegacyPlan(task)
      delete task.plan
      const brief = task.messages.find(message => message.role === 'user' && message.agentBrief)?.agentBrief
      if (brief && !task.acp.brief) task.acp.brief = brief as AgentBrief
      if (live?.sessions.get(prior) === task.summary.id) {
        live.sessions.delete(prior)
        if (live.capabilities.close && !live.wire.stopping)
          void live.wire.request('session/close', { sessionId: prior }, this.limits.requestTimeoutMs).catch(() => {})
      }
    }
    this.touch(task)
    this.mark(task.summary.id)
  }

  async launchPreview(input: {
    cwd: string
    workspaceId?: string
    folders?: ReadonlyArray<ProjectFolder>
    startFolderId?: string
    modelRoute?: ModelRoute
    config?: ReadonlyArray<{ configId: string; value: string }>
  }): Promise<LaunchPreview> {
    await this.ready()
    const { cwd, passed, launch } = await this.draftLaunch(input)
    this.previews.delete(launch.hash)
    this.previews.set(launch.hash, { definitionHash: launch.definitionHash, folders: foldersKey(passed) })
    for (const [hash] of this.previews) {
      if (this.previews.size <= PREVIEWS) break
      this.previews.delete(hash)
    }
    const materializedEnv = await this.selection.profile?.materialize?.({ dataDir: this.options.dataDir })
    const env = agentEnvironment({
      resolvedCommand: launch.command,
      profile: this.profile,
      materializedEnv,
      definitionEnv: this.agent.env,
      account: this.agent,
      sessionTmpDir: this.tmpRoot(),
      ...(input.modelRoute ? { gatewayEnv: this.gatewayNames(input.modelRoute.wire) } : {}),
    })
    return {
      launchHash: launch.hash,
      definitionHash: launch.definitionHash,
      ...wireLaunch(this.selection.profile?.wire, launch.command, this.agent.args),
      envNames: Object.keys(env).sort(),
      definitionEnvNames: Object.keys(this.agent.env).sort(),
      cwd,
      ...(passed ? { folders: [...passed.paths] } : {}),
      ...(this.selection.preset ? { presetId: this.selection.preset.id } : {}),
      // Looked up again for every start: whether the command is the preset's own depends on where the Host finds it now.
      verified: selectProfile(this.agent).verified,
      approvals: this.profile?.approvals ?? 'prompts',
      readback: this.profile?.readback ?? 'none',
    }
  }

  private async draftLaunch(input: Parameters<AgentRuntime['launchPreview']>[0]) {
    // The agent is given the registered path; configuration is looked up along it and along its real path.
    const given = await this.workspace(input.cwd)
    const cwd = await realpath(given)
    const passed = (await this.scopeOf(input, given))?.passed
    const project = await this.projectConfig(given, passed)
    const launch = this.currentLaunch(project, passed, input.modelRoute, this.startProcessMode(input.config))
    return { cwd, passed, launch }
  }

  commandCatalogueState(): { checked?: true; reportedAt?: string } | undefined {
    if (!this.loaded) return undefined
    const stored = this.state.ownCommands
    const definitionHash = this.definitionNow()
    if (!stored || !definitionHash || stored.definitionHash !== definitionHash) return undefined
    return { checked: true, ...(stored.commands !== null ? { reportedAt: stored.reportedAt } : {}) }
  }

  private ownCommandCatalogue(definitionHash = this.definitionNow(true)): { catalogue: HarnessCommandCatalogue } | undefined {
    const stored = this.state.ownCommands
    if (!stored || !definitionHash || stored.definitionHash !== definitionHash || stored.commands === null) return undefined
    return {
      catalogue: {
        commands: structuredClone(stored.commands),
        ...(stored.skills
          ? { skills: structuredClone(stored.skills), ...(stored.skillsTruncated ? { skillsTruncated: true as const } : {}) }
          : {}),
        reportedAt: stored.reportedAt,
        source: 'harness',
      },
    }
  }

  async commandCatalogue(
    input: Parameters<NonNullable<Bridge['commandCatalogue']>>[0],
  ): Promise<{ sourceSessionId?: string; catalogue: HarnessCommandCatalogue } | undefined> {
    await this.ready()
    this.assertOpen()
    if (input.ownOnly || input.cwd === undefined) return this.ownCommandCatalogue()
    const projectInput = { ...input, cwd: input.cwd }
    const { cwd, launch } = await this.draftLaunch(projectInput)
    const directory = await commandDirectory(cwd)
    if (!directory) return undefined
    // Directory validation yields: neither a moved command nor changed project configuration may reuse the earlier key.
    const current = await this.draftLaunch(projectInput)
    const currentDirectory = await commandDirectory(cwd)
    this.assertOpen()
    if (
      current.cwd !== cwd
      || current.launch.hash !== launch.hash
      || currentDirectory !== directory
      || this.definitionNow(true) !== launch.definitionHash
    )
      return undefined
    this.commandCache.retainDefinition(launch.definitionHash)
    const record = this.commandCache.read(commandScope(directory, input.workspaceId), launch.hash, launch.definitionHash)
    if (!record) return this.ownCommandCatalogue(launch.definitionHash)
    const source = this.state.tasks[record.sourceSessionId]
    if (
      !source?.acp.commandContext
      || source.acp.commandContext.workspaceId !== input.workspaceId
      || source.acp.launchHash !== record.launchHash
      || !isDeepStrictEqual(source.commands, record.commands)
      || !isDeepStrictEqual(source.skills, record.skills)
      || source.skillsTruncated !== record.skillsTruncated
    )
      return this.ownCommandCatalogue(launch.definitionHash)
    return {
      sourceSessionId: record.sourceSessionId,
      catalogue: {
        commands: record.commands,
        ...(record.skills ? { skills: record.skills, ...(record.skillsTruncated ? { skillsTruncated: true } : {}) } : {}),
        reportedAt: record.reportedAt,
        source: 'previous-session',
      },
    }
  }

  /**
   * The newest cached report of the current definition across folders, including plugin names, for 设置 › 扩展.
   * The report still has to match the session that supplied it. This neither starts nor probes a program.
   */
  async latestCommandReport(
    accept: (sourceSessionId: string) => boolean = () => true,
    verifySource?: (sourceSessionId: string) => Promise<boolean>,
  ): ReturnType<NonNullable<Bridge['latestCommandReport']>> {
    await this.ready()
    this.assertOpen()
    const definitionHash = this.definitionNow(true)
    if (!definitionHash) return undefined
    for (const record of this.extensionReports.reportsOf(definitionHash)) {
      const source = this.state.tasks[record.sourceSessionId]
      const workspaceId = this.options.extensionReportProject?.(record.sourceSessionId)
      if (!source?.acp.commandContext || workspaceId === undefined) continue
      const { cwd, commandContext } = source.acp
      const reportMatches = () =>
        !this.closed
        && this.state.tasks[record.sourceSessionId] === source
        && this.extensionReports.isCurrent(record)
        && source.acp.cwd === cwd
        && source.acp.commandContext === commandContext
        && source.acp.launchHash === record.launchHash
        && this.options.extensionReportProject?.(record.sourceSessionId) === workspaceId
        && accept(record.sourceSessionId)
        && isDeepStrictEqual(source.commands, record.commands)
        && isDeepStrictEqual(source.skills, record.skills)
        && source.skillsTruncated === record.skillsTruncated
        && this.definitionNow(true) === definitionHash
      if (!reportMatches()) continue
      const directory = await commandDirectory(cwd)
      if (directory === undefined || commandScope(directory, workspaceId) !== record.scope || !reportMatches()) continue
      if (verifySource && (!(await verifySource(record.sourceSessionId)) || !reportMatches())) continue
      return {
        sourceSessionId: record.sourceSessionId,
        workspaceId,
        ...(record.plugins ? { plugins: record.plugins } : {}),
        catalogue: {
          commands: record.commands,
          ...(record.skills ? { skills: record.skills, ...(record.skillsTruncated ? { skillsTruncated: true } : {}) } : {}),
          reportedAt: record.reportedAt,
          source: 'previous-session',
        },
        current: () => reportMatches() && commandDirectoryNow(cwd) === directory,
      }
    }
    return undefined
  }

  catalogue(): HarnessCatalogue | undefined {
    const stored = this.state.catalogue
    if (!this.loaded || !stored || this.definitionNow() !== stored.definitionHash) return undefined
    return shownCatalogue(stored)
  }

  serviceOptions(services: readonly ServiceDeclaration[]): ServiceModelOptions[] {
    if (!this.loaded) return []
    const definitionHash = this.definitionNow()
    const kept = definitionHash ? (this.state.serviceOptions ?? []).filter(entry => entry.definitionHash === definitionHash) : []
    return (
      shownServiceOptions(
        services.flatMap(service =>
          service.models.flatMap((model): ServiceModelOptions[] => {
            const capabilities = service.modelCapabilities?.[model]
            const declared = this.declaredServiceOptions(service, model)
            if (declared) return [{ providerId: service.providerId, model, options: declared, source: 'declared' }]
            // Nothing kept for this definition: no model of any service has options to show, so none is hashed.
            if (!kept.length) return []
            const declarationHash = serviceDeclarationHash({
              entry: service.entry,
              upstream: service.upstream,
              ...(capabilities ? { capabilities } : {}),
            })
            const found = kept.find(
              entry => entry.providerId === service.providerId && entry.model === model && entry.declarationHash === declarationHash,
            )
            if (!found) return []
            // Kept before the levels were filtered, or reported on another of its levels: a draft is offered what a session is.
            const fallback = this.selection.profile?.gateway?.via === 'launch' ? this.selection.profile.gateway.defaultThinking : undefined
            const levels = gatewayThinkingLevels({
              entry: service.entry,
              ...(service.upstream ? { upstream: service.upstream } : {}),
              ...(capabilities?.thinking ? { levels: capabilities.thinking } : {}),
            })
            const options = structuredClone(found.options).flatMap(option =>
              fallback && levels && option.category === 'thought_level' ? (declaredThinking(option, levels, fallback) ?? []) : [option],
            )
            return [{ providerId: service.providerId, model, options, source: 'session' }]
          }),
        ),
      ) ?? []
    )
  }

  /**
   * What a session on this model of the service offers that follows from the declaration alone: Codex's own wire offers
   * thinking as the service's declared levels (`gatewayEffortOption`) on the Responses entry, where the gateway sets it.
   */
  private declaredServiceOptions(service: ServiceDeclaration, model: string): SessionConfigOption[] | undefined {
    if (this.selection.profile?.wire !== 'codex' || service.entry !== 'responses') return undefined
    const thinking = gatewayEffortOption(service.modelCapabilities?.[model]?.thinking)
    return thinking ? [thinking] : undefined
  }

  /**
   * What a start on a route names its choices by: what a session on that pair last reported, and on Codex's own wire its
   * thinking, whose levels only the lease knows yet. Naming only: the session's own answer decides what applies.
   */
  private routedOptions(route: ModelRoute): SessionConfigOption[] {
    const definitionHash = this.definitionNow()
    const kept =
      this.state.serviceOptions?.find(
        entry => entry.definitionHash === definitionHash && entry.providerId === route.providerId && entry.model === route.model,
      )?.options ?? []
    const thinking =
      this.selection.profile?.wire === 'codex' && route.wire === 'responses'
        ? [{ id: CODEX_EFFORT_ID, name: '思考', category: 'thought_level', currentValue: GATEWAY_DEFAULT_EFFORT, options: [] }]
        : []
    return [...thinking, ...kept]
  }

  /**
   * What a new session on a model of a service reported that follows the model, for drafts on the same pair: once per
   * session, from the first report on the route's own model, before the draft's other choices or the person's change it.
   */
  /** The context window the person declared for the routed model the session runs now, if they declared one. */
  private declaredContext(task: AcpTask, live: Live): number | undefined {
    return this.routedCapabilities(task, live)?.contextTokens
  }
  /** What the person declared for the routed model the session runs now, if anything. */
  private routedCapabilities(task: AcpTask, live: Live): ModelCapabilities | undefined {
    const route = task.acp.route
    const lease = live.gateway
    if (!route || !lease?.modelCapabilities) return undefined
    const gateway = this.selection.profile?.gateway
    const current = task.config?.find(item => item.category === 'model')?.currentValue
    const valueOf = (id: string) => (gateway?.via === 'launch' && gateway.models ? gateway.models.value(id, route.wire) : id)
    const model = (current === undefined ? undefined : lease.models.find(id => id === current || valueOf(id) === current)) ?? route.model
    return lease.modelCapabilities[model]
  }

  private noteServiceOptions(task: AcpTask, options: SessionConfigOption[], lease: ModelGatewayLease | undefined): void {
    const route = task.acp.route
    const definitionHash = task.acp.definitionHash ?? task.acp.launchHash
    if (!route || !lease || !definitionHash || this.servicesNoted.has(task)) return
    // Only what it reported on the route's own model: an agent that opens on another and is switched after
    // (`routeModel`) reported that one's options.
    const option = options.find(item => item.category === 'model')
    const gateway = this.selection.profile?.gateway
    const expected =
      option === undefined
        ? undefined
        : gateway?.via === 'providers'
          ? listedModel(option, route.model)
          : gateway?.via === 'launch' && gateway.models
            ? gateway.models.value(route.model, route.wire)
            : route.model
    if (option && option.currentValue !== expected) return
    this.servicesNoted.add(task)
    const capabilities = lease.modelCapabilities?.[route.model]
    this.state.serviceOptions = withServiceOptions(this.state.serviceOptions, {
      definitionHash,
      providerId: route.providerId,
      model: route.model,
      declarationHash: serviceDeclarationHash({
        entry: route.wire,
        ...(route.upstream ? { upstream: route.upstream } : {}),
        ...(capabilities ? { capabilities } : {}),
      }),
      options,
      reportedAt: this.now(),
    })
    this.headerUnwritten = true
  }

  promptCapabilities(): { images: boolean; text: boolean } | undefined {
    const known = this.state.promptCapabilities
    if (!this.loaded || !known || known.definitionHash !== this.definitionNow()) return undefined
    return { images: known.images, text: known.embeddedContext }
  }

  catalogueRead(): CatalogueRead | undefined {
    if (!this.loaded) return undefined
    const last = this.state.catalogueRead
    const current = last && last.definitionHash === this.definitionNow() ? last : undefined
    return {
      ...catalogueReadOf(this.selection.profile),
      ...(this.readingNow ? { running: true as const } : {}),
      ...(current
        ? {
            last: {
              at: current.at,
              ok: current.ok,
              ...(current.message ? { message: current.message } : {}),
              ...(current.code === 'agent-auth-required' ? { loginRequired: true as const } : {}),
            },
          }
        : {}),
    }
  }

  /**
   * Reads what a new session would offer without running a turn, and keeps it as the catalogue. Never on a timer: a
   * draft's selection asks with `auto`, which reads a `select` harness missing its catalogue or a first check for
   * its own commands, only if it may launch now; a person asks without it to replace the list. The last read keeps
   * failures, so a selection does not try again.
   */
  readCatalogue(options: { auto: boolean; model?: string; before?: () => Promise<void> }): Promise<{ ran: boolean }> {
    if (this.reading) {
      if (this.readingModel === options.model) return this.reading
      // A model picked while the initial list or another model is being read needs its own result, in sequence.
      return this.reading.then(
        () => this.readCatalogue(options),
        () => this.readCatalogue(options),
      )
    }
    this.readingModel = options.model
    if (options.model !== undefined) return this.readModelOptions(options.model, options)
    const reading = (async () => {
      await this.ready()
      this.assertOpen()
      if (options.auto) {
        const read = this.catalogueRead()
        if (read?.when !== 'select' || read.last?.ok === false) return { ran: false }
        const missingCommands = this.selection.profile?.wire !== 'cursor' && this.commandCatalogueState()?.checked !== true
        if (!missingCommands && (read.last || this.catalogue())) return { ran: false }
        // A selection never runs a definition this Mac has not confirmed, or one whose command now names another
        // program; a person who asks is told why.
        try {
          this.currentLaunch()
        } catch {
          return { ran: false }
        }
      }
      const { definitionHash } = this.currentLaunch()
      await options.before?.()
      this.readingNow = true
      this.notify()
      let failure: { message: string; code: string } | undefined
      let observedAuth = false
      try {
        observedAuth = await this.readOnce(definitionHash)
      } catch (error) {
        const shown = this.publicError(error, undefined)
        failure = { message: clip(shown.message, 300), code: shown.code }
      }
      if (this.definitionNow(true) === definitionHash) {
        this.state.catalogueRead = { definitionHash, at: this.now(), ok: !failure, ...failure }
        if (failure?.code === 'agent-auth-required') this.observeOwnLogin(undefined, 'unauthenticated', false)
        else if (!failure && observedAuth) this.observeOwnLogin(undefined, 'authenticated', false)
        this.markMeta()
        await this.flush()
      }
      return { ran: true }
    })().finally(() => {
      if (this.reading === reading) this.reading = undefined
      this.readingNow = false
      this.notify()
    })
    this.reading = reading
    return reading
  }

  /**
   * What the harness offers for one model of its list, such as thinking: the empty session of a read is switched to it,
   * which runs no turn and calls no model, and its answer is kept with the catalogue's other models. Only an ACP harness
   * whose list came from such a session; Codex's list already holds every model. With `auto`, only a `select` harness,
   * for a model nothing is known of yet, once per definition, and only one it may launch now.
   */
  private readModelOptions(model: string, options: { auto: boolean; before?: () => Promise<void> }): Promise<{ ran: boolean }> {
    const reading = (async () => {
      await this.ready()
      this.assertOpen()
      const stored = this.state.catalogue
      const configured = this.selection.profile?.catalogueRead
      const listed = this.catalogue()
      const option = listed?.options.find(item => item.category === 'model')
      if (
        !stored
        || !option
        || (configured && ('codexModels' in configured || 'fromInitialize' in configured))
        || this.selection.profile?.wire === 'codex'
      )
        throw new AppError(409, 'catalogue-model-unsupported', `${this.agent.name} 不能在开始前读取这个模型的选项。`)
      if (!option.options.some(item => item.value === model) && !this.state.customModels?.includes(model))
        throw new AppError(400, 'catalogue-model-unknown', `${this.agent.name} 没有列出这个模型。`)
      const tried = `${stored.definitionHash}\n${model}`
      if (options.auto) {
        if (catalogueReadOf(this.selection.profile).when !== 'select') return { ran: false }
        if (model === option.currentValue || stored.perModel.some(entry => entry.model === model) || this.modelReads.has(tried))
          return { ran: false }
        try {
          this.currentLaunch()
        } catch {
          return { ran: false }
        }
      }
      this.modelReads.add(tried)
      if (this.modelReads.size > 256) this.modelReads.delete(this.modelReads.values().next().value!)
      const { definitionHash } = this.currentLaunch()
      await options.before?.()
      this.readingNow = true
      this.notify()
      try {
        await this.readOnce(definitionHash, model)
      } catch (error) {
        throw this.publicError(error, undefined)
      }
      return { ran: true }
    })().finally(() => {
      if (this.reading === reading) this.reading = undefined
      this.readingNow = false
      this.notify()
    })
    this.reading = reading
    return reading
  }

  /** Its options come from a wire of Latch's own, whose `latch/…` marks (a greyed mode) Latch shows. */
  private latchMarks(): boolean {
    return this.selection.profile?.wire === 'codex'
  }

  /** Options of the harness's own that Latch never reads, offers or sets (`HarnessProfile.hiddenConfig`). */
  private hiddenConfig(): readonly string[] {
    return this.selection.profile?.hiddenConfig ?? []
  }

  /** Whether this harness reports its own MCP servers over its protocol or a read-only CLI list (`ownMcpCommand`). */
  private reportsOwnMcp(): boolean {
    // Codex's app-server, Claude's SDK (`mcpServerStatus`), and CLI-listed servers (`agy mcp list`).
    return (
      this.selection.profile?.wire === 'codex'
      || this.selection.profile?.wire === 'claude'
      || this.selection.profile?.ownMcpCommand !== undefined
    )
  }

  /** Its own MCP servers as it last reported them for its current definition; undefined when it never reports them. */
  ownMcp(): HarnessOwnMcp | undefined {
    if (!this.reportsOwnMcp()) return undefined
    const known = this.ownMcpState && this.ownMcpState.definitionHash === this.definitionNow() ? this.ownMcpState : undefined
    return {
      ...(this.mcpReading ? { running: true as const } : {}),
      ...(known?.last ? { last: structuredClone(known.last) } : {}),
      ...(known?.failed ? { failed: { ...known.failed } } : {}),
    }
  }

  /** The subscription's limits as the harness's own program last said them; see `HarnessInfo.quota`. */
  quota(): HarnessQuota | undefined {
    if (this.quotaDefinition === undefined || this.quotaDefinition !== this.definitionNow()) return undefined
    return this.quotaFacts.snapshot(this.clock())
  }

  /** `source`: the process that said it. Clients hear of it only when what they would be shown changes. */
  private noteQuota(source: object, report: QuotaReport | null | undefined): void {
    const definitionHash = this.definitionNow()
    if (!report || !definitionHash) return
    // A process running as another account reports that account's limits; its own driver reads them (`turnEnded`).
    if ((source as Partial<Live>).account !== undefined) return
    // Another command, variable or home may be another account.
    if (this.quotaDefinition !== definitionHash) this.quotaFacts.clear()
    this.quotaDefinition = definitionHash
    const shown = (quota: HarnessQuota | undefined) => JSON.stringify(quota && { ...quota, observedAt: '' })
    const now = this.clock()
    const before = shown(this.quotaFacts.snapshot(now))
    this.quotaFacts.note(source, report, now)
    delete this.quotaLookFailed
    delete this.quotaLookNone
    const after = this.quotaFacts.snapshot(now)
    // Kept with the sessions, so the last word and its time are there after a restart.
    if (after) this.state.quota = { definitionHash, value: after }
    else delete this.state.quota
    this.markMeta()
    if (shown(after) !== before) this.notify()
  }

  /**
   * Asks the harness for its limits where its profile names a way that runs no turn: a request on `live`, a process that
   * already runs a session, the program's own command, or the Host's own read. At most once in `QUOTA_ASK_FLOOR_MS`, and
   * never on a timer: only as a session opens and as a turn ends. A failure says nothing and is not reported.
   */
  private askQuota(live: Live | undefined, turnEnded = false): void {
    const quota = this.selection.profile?.quota
    // The Host's own read (`readQuota`) is asked only as a turn ends, never as a session opens.
    const hostRead = !quota?.request && !quota?.command && turnEnded ? this.limits.readQuota : undefined
    if (!quota?.request && !quota?.command && !hostRead) return
    if (!live?.initialized || live.wire.stopping || this.lives.get(live.key) !== live || this.closed) return
    if (live.account !== undefined) return
    // A session on a model service runs without the harness's own login: there is no subscription to ask about.
    const task = this.state.tasks[live.key]
    if (task?.acp.route) return
    const now = this.clock()
    if (this.quotaAskedAt !== undefined && now - this.quotaAskedAt < QUOTA_ASK_FLOOR_MS) return
    this.quotaAskedAt = now
    if (hostRead) {
      if (!task) return
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(QUOTA_ASK_TIMEOUT_MS)])
      void hostRead({ cwd: task.acp.cwd, signal }).then(
        report => {
          if (this.closed) return
          if (report === null) this.forgetQuota()
          else this.noteQuota(this.hostQuotaSource, report)
        },
        () => {},
      )
      return
    }
    const { request, command } = quota!
    const asked = request
      ? live.wire.request(request.method, {}, QUOTA_ASK_TIMEOUT_MS, this.lifetime.signal).then(result => request.read(result, this.clock()))
      : readQuotaCommand(this.agent, command!, this.clock(), { signal: this.lifetime.signal, version: live.agentVersion })
    void asked.then(
      report => {
        if (this.closed) return
        if (report === null && command) this.forgetQuota()
        else if (report && report !== 'login') this.noteQuota(live, report)
      },
      () => {},
    )
  }

  /**
   * How someone looking can have the limits asked for without a model turn: `request` on a process of the harness (a
   * session's, or one started for it), `command` its own program's command, or `host` the Host's own read. Undefined:
   * none, so they arrive only as its turns run, or never.
   */
  private quotaLookRoute(): 'request' | 'command' | 'host' | undefined {
    const profile = this.selection.profile
    if (profile?.wire === 'codex' || (profile?.quota?.request && !profile.quota.request.openOnly)) return 'request'
    if (profile?.quota?.command) return 'command'
    return this.limits.readQuota ? 'host' : undefined
  }

  /** See `HarnessInfo.quotaRead`. */
  quotaRead(): HarnessQuotaRead | undefined {
    if (!this.quotaLookRoute()) return this.selection.profile?.quota ? { afterTurn: true } : undefined
    const definitionHash = this.definitionNow()
    const failed = this.quotaLookFailed?.definitionHash === definitionHash ? this.quotaLookFailed : undefined
    // Asked, and the harness has nothing to say outside a turn: as for one that is never asked.
    const none = !failed && this.quotaLookNone?.definitionHash === definitionHash
    if (!this.quotaLooking && !failed && !none) return undefined
    return {
      ...(this.quotaLooking ? { running: true as const } : {}),
      ...(failed ? { failed: { at: failed.at, reason: failed.reason } } : {}),
      ...(none ? { afterTurn: true as const } : {}),
    }
  }

  /**
   * Someone looks at the limits: they are asked for on the cheapest way that runs no model turn, when what is known is
   * missing or older than `QUOTA_FRESH_MS`. One read at a time, at most one start in `QUOTA_LOOK_FLOOR_MS`
   * (`QUOTA_RETRY_FLOOR_MS` for 重试), within `QUOTA_LOOK_MS`. The Host's own read keeps its own five-minute floor.
   * Never on a timer; a failure is kept as a fixed word, never the program's text.
   */
  refreshQuota(options: { retry?: boolean; before?: () => Promise<void> } = {}): Promise<void> {
    if (this.quotaLooking) return this.quotaLooking
    const route = this.quotaLookRoute()
    if (!route || this.closed) return Promise.resolve()
    const now = this.clock()
    const known = this.quota()
    if (!options.retry && known && now - Date.parse(known.observedAt) < QUOTA_FRESH_MS) return Promise.resolve()
    const floor = options.retry ? QUOTA_RETRY_FLOOR_MS : QUOTA_LOOK_FLOOR_MS
    if (this.quotaLookedAt !== undefined && now - this.quotaLookedAt < floor) return Promise.resolve()
    const none = this.quotaLookNone
    if (!options.retry && none && none.definitionHash === this.definitionNow() && now - none.at < QUOTA_NONE_MS) return Promise.resolve()
    // A vendor asked with a key the Host read: no more often than as turns end, whoever asks.
    if (route === 'host' && this.quotaAskedAt !== undefined && now - this.quotaAskedAt < QUOTA_ASK_FLOOR_MS) return Promise.resolve()
    this.quotaLookedAt = now
    const looking = (async () => {
      await this.ready()
      const definitionHash = this.definitionNow()
      if (!definitionHash) return
      await options.before?.()
      this.assertOpen()
      this.quotaAskedAt = this.clock()
      this.notify()
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.quotaLookMs())])
      let report: QuotaReport | null | undefined
      let reason: QuotaReadFailure = 'failed'
      try {
        const outcome = await this.lookForQuota(route, definitionHash, signal)
        if (outcome === 'login') reason = 'login'
        else report = outcome
      } catch (error) {
        if (error instanceof RpcError && error.code === RPC.authRequired) reason = 'login'
        // A program without the request has nothing to say outside a turn: not a failure.
        else if (route === 'request' && error instanceof RpcError && error.code === RPC.methodNotFound) report = null
      }
      if (this.closed || this.definitionNow() !== definitionHash) return
      if (report) return this.noteQuota(this.lookQuotaSource, report)
      if (report === null && (route === 'request' || route === 'command')) {
        if (route === 'command') this.forgetQuota()
        delete this.quotaLookFailed
        this.quotaLookNone = { definitionHash, at: this.clock() }
        return
      }
      if (report === null && route === 'host') {
        this.forgetQuota()
        reason = 'no-key'
      }
      this.quotaLookFailed = { definitionHash, at: this.now(), reason }
    })()
      .catch(() => {})
      .finally(() => {
        if (this.quotaLooking === looking) this.quotaLooking = undefined
        this.notify()
      })
    this.quotaLooking = looking
    return looking
  }

  private quotaLookMs(): number {
    return Math.min(QUOTA_LOOK_MS, this.limits.requestTimeoutMs)
  }

  private enqueueQuotaReset(input: {
    idempotencyKey: string
    before?: () => Promise<void>
  }): Promise<{ outcome: QuotaResetOutcome; quota?: HarnessQuota }> {
    const run = this.quotaResetQueue.then(() => this.performQuotaReset(input))
    this.quotaResetQueue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private async performQuotaReset(input: {
    idempotencyKey: string
    before?: () => Promise<void>
  }): Promise<{ outcome: QuotaResetOutcome; quota?: HarnessQuota }> {
    await this.ready()
    const definitionHash = this.definitionNow(true)
    if (!definitionHash || this.closed) throw new AppError(409, 'harness-unavailable', 'Harness 当前不可用')
    await input.before?.()
    this.assertOpen()
    if (this.definitionNow(true) !== definitionHash) throw new AppError(409, 'harness-unavailable', 'Harness 当前不可用')
    if (this.agent.accountDirectory !== undefined) accountEnvironment(this.agent)
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.quotaLookMs())])
    const deadline = Date.now() + this.quotaLookMs()
    const ask = async (live: Live): Promise<unknown> => {
      const left = deadline - Date.now()
      if (left <= 0) throw new RequestTimeout(QUOTA_RESET_METHOD)
      return live.wire.request(QUOTA_RESET_METHOD, { idempotencyKey: input.idempotencyKey }, left, signal)
    }
    const isTimeout = (error: unknown): boolean =>
      error instanceof RequestTimeout
      || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
      || (error instanceof RpcError && error.code === RPC.cancelled && signal.aborted)
    let rawAnswer: unknown
    let askedLive: Live | undefined
    try {
      const running = [...this.lives.values()].find(
        live =>
          live.initialized
          && !live.wire.stopping
          && !live.gateway
          && live.account === undefined
          && this.state.tasks[live.key]?.acp.route === undefined,
      )
      if (running) {
        askedLive = running
        rawAnswer = await ask(running)
      } else {
        const key = `quota-reset-${randomUUID()}`
        const cwd = await this.makeTemporaryDirectory('quota-')
        try {
          const launch = this.currentLaunch(await this.projectConfig(cwd))
          if (launch.definitionHash !== definitionHash) throw new AppError(409, 'harness-unavailable', 'Harness 当前不可用')
          const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
          askedLive = live
          this.enter(this.holds, key)
          try {
            rawAnswer = await ask(live)
          } finally {
            this.leave(this.holds, key)
          }
        } finally {
          await this.discardProcess(key)
          await this.removeTemporaryDirectory(cwd).catch(() => {})
        }
      }
    } catch (error) {
      if (this.closed || this.lifetime.signal.aborted) throw new AppError(503, 'runtime-closed', '运行节点已关闭')
      if (isTimeout(error)) throw new AppError(504, 'agent-timeout', 'Harness 重置额度超时，请稍后重试')
      if (error instanceof RpcError) {
        if (error.code === RPC.authRequired) {
          this.forgetProcessAfterAuth(askedLive)
          throw new AppError(409, 'agent-auth-required', 'Harness 尚未登录，请先登录后重试')
        }
        if (error.code === RPC.methodNotFound) {
          throw new AppError(501, 'quota-reset-unsupported', '当前版本的 Harness 不支持重置额度')
        }
      }
      throw this.publicError(error, askedLive)
    }
    const parsed = z.object({ outcome: z.enum(QUOTA_RESET_OUTCOMES), report: quotaReport.optional() }).safeParse(rawAnswer)
    if (!parsed.success) throw new AppError(502, 'agent-protocol', `${this.agent.name} 返回了无效的额度重置结果`)
    const { outcome, report } = parsed.data
    if (report && !this.closed && this.definitionNow() === definitionHash) {
      if (outcome === 'reset' || outcome === 'already-redeemed') this.quotaFacts.clear()
      this.noteQuota(this.lookQuotaSource, report as QuotaReport)
    } else if (!report && (outcome === 'reset' || outcome === 'already-redeemed')) {
      void this.refreshQuota({ retry: true }).catch(() => {})
    }
    const quota = this.quota()
    return { outcome, ...(quota ? { quota } : {}) }
  }

  /**
   * One read for someone looking. `undefined`: it did not finish; `null`: nothing to report (the Host's read: no key it
   * may use; a request or command: no plan limits apply to this login); `'login'`: a command refused for want of login.
   */
  private async lookForQuota(
    route: 'request' | 'command' | 'host',
    definitionHash: string,
    signal: AbortSignal,
  ): Promise<QuotaCommandOutcome> {
    if (this.agent.accountDirectory !== undefined) accountEnvironment(this.agent)
    const quota = this.selection.profile?.quota
    if (route === 'host') return this.limits.readQuota!({ signal })
    if (route === 'command') {
      const running = [...this.lives.values()].find(live => live.initialized && !live.wire.stopping && live.agentVersion)
      const presetCommand = this.selection.preset?.command
      const located = presetCommand ? locateProgram(presetCommand) : undefined
      const version = running?.agentVersion ?? (located ? knownVersion(this.agent, located)?.version : undefined)
      return readQuotaCommand(this.agent, quota!.command!, this.clock(), {
        signal,
        ...(version ? { version } : {}),
      })
    }
    const codex = this.selection.profile?.wire === 'codex'
    const method = codex ? QUOTA_READ_METHOD : quota!.request!.method
    const read = (answer: unknown): QuotaReport | null | undefined => {
      if (!codex) return quota!.request!.read(answer, this.clock())
      const parsed = quotaReport.safeParse(answer)
      return parsed.success ? (parsed.data as QuotaReport) : undefined
    }
    const deadline = Date.now() + this.quotaLookMs()
    const ask = async (live: Live) => {
      const left = deadline - Date.now()
      if (left <= 0) throw new RequestTimeout(method)
      return read(await live.wire.request(method, {}, left, signal))
    }
    // A process already running on the harness's own login answers for the same account; one on a model service not.
    const running = [...this.lives.values()].find(
      live =>
        live.initialized
        && !live.wire.stopping
        && !live.gateway
        && live.account === undefined
        && this.state.tasks[live.key]?.acp.route === undefined,
    )
    if (running) return ask(running)
    const key = `quota-${randomUUID()}`
    const cwd = await this.makeTemporaryDirectory('quota-')
    try {
      const launch = this.currentLaunch(await this.projectConfig(cwd))
      if (launch.definitionHash !== definitionHash) return undefined
      const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.enter(this.holds, key)
      try {
        return await ask(live)
      } finally {
        this.leave(this.holds, key)
      }
    } finally {
      await this.discardProcess(key)
      await this.removeTemporaryDirectory(cwd).catch(() => {})
    }
  }

  /** Nothing more to report from the Host's own read: what was shown of it (and kept from before a restart) goes. */
  private forgetQuota(): void {
    if (!this.state.quota && !this.quotaFacts.snapshot(this.clock())) return
    this.quotaFacts.clear()
    delete this.state.quota
    this.markMeta()
    this.notify()
  }

  private noteOwnMcp(reported: unknown, via: HarnessMcpReport['via']): void {
    const parsed = ownMcpStatus.safeParse(reported)
    const definitionHash = this.definitionNow()
    if (!parsed.success || !definitionHash) return
    const before = this.ownMcpState?.definitionHash === definitionHash ? this.ownMcpState.last : undefined
    // Names alone say less than a session's report: that stays, with its states, until a session reports again.
    if (via === 'read' && parsed.data.namesOnly && before?.via === 'session') {
      delete this.ownMcpState!.failed
      this.notify()
      return
    }
    this.ownMcpState = {
      definitionHash,
      last: {
        servers: parsed.data.servers.map(server => ({ ...server, name: clip(this.redact(server.name), 128) })),
        at: this.now(),
        via,
        ...(parsed.data.truncated ? { truncated: true as const } : {}),
        ...(via === 'read' && parsed.data.namesOnly ? { namesOnly: true as const } : {}),
        ...(parsed.data.hooks ? { hooks: parsed.data.hooks.map(hook => ({ ...hook })) } : {}),
        ...(parsed.data.hooksTruncated ? { hooksTruncated: true as const } : {}),
      },
    }
    this.notify()
  }

  /**
   * 读取: the harness's own MCP servers from a process with no session, in a private empty folder, so that no project's
   * configuration is read. The harness may then start the servers it has configured, which is why only a person asks.
   */
  readOwnMcp(options: { before?: () => Promise<void> } = {}): Promise<void> {
    if (this.mcpReading) return this.mcpReading
    const reading = (async () => {
      await this.ready()
      this.assertOpen()
      if (!this.reportsOwnMcp()) throw new AppError(409, 'mcp-not-reported', `${this.agent.name} 不报告自己的 MCP`)
      const { definitionHash } = this.currentLaunch()
      const ownCommand = this.selection.profile?.ownMcpCommand
      if (ownCommand) {
        await options.before?.()
        this.notify()
        try {
          const result = await runPresetProgram(this.agent, ownCommand.args, {
            timeoutMs: Math.min(MCP_READ_MS, ownCommand.timeoutMs),
            maxOutput: 256 * 1024,
            ...(ownCommand.env ? { env: ownCommand.env } : {}),
            signal: this.lifetime.signal,
          })
          const parsed = result?.code === 0 ? ownCommand.read(result.stdout) : undefined
          if (!parsed || !ownMcpStatus.safeParse(parsed).success)
            throw new AppError(502, 'agent-protocol', `${this.agent.name} 的 MCP 状态无效`)
          if (this.definitionNow(true) !== definitionHash) return
          this.noteOwnMcp(parsed, 'read')
        } catch (error) {
          if (this.definitionNow(true) === definitionHash)
            this.ownMcpState = {
              ...(this.ownMcpState?.definitionHash === definitionHash ? this.ownMcpState : {}),
              definitionHash,
              failed: { at: this.now(), message: clip(this.publicError(error, undefined).message, 300) },
            }
          throw error
        }
        return
      }
      await options.before?.()
      // One deadline for the whole read, the process's start included.
      const deadline = Date.now() + MCP_READ_MS
      this.notify()
      const key = `mcp-read-${randomUUID()}`
      const cwd = await this.makeTemporaryDirectory('mcp-')
      let answer: unknown
      try {
        const launch = this.currentLaunch(await this.projectConfig(cwd))
        const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
        this.enter(this.holds, key)
        try {
          const left = deadline - Date.now()
          if (left <= 0) throw new RequestTimeout(MCP_STATUS_METHOD)
          answer = await live.wire.request(MCP_STATUS_METHOD, {}, left, this.lifetime.signal)
        } catch (error) {
          throw this.publicError(error, live)
        } finally {
          this.leave(this.holds, key)
        }
      } catch (error) {
        if (this.definitionNow(true) === definitionHash)
          this.ownMcpState = {
            ...(this.ownMcpState?.definitionHash === definitionHash ? this.ownMcpState : {}),
            definitionHash,
            failed: { at: this.now(), message: clip(this.publicError(error, undefined).message, 300) },
          }
        throw error
      } finally {
        await this.discardProcess(key)
        await this.removeTemporaryDirectory(cwd).catch(() => {})
      }
      if (this.definitionNow(true) !== definitionHash) return
      if (!ownMcpStatus.safeParse(answer).success) throw new AppError(502, 'agent-protocol', `${this.agent.name} 的 MCP 状态无效`)
      this.noteOwnMcp(answer, 'read')
    })().finally(() => {
      if (this.mcpReading === reading) this.mcpReading = undefined
      this.notify()
    })
    this.mcpReading = reading
    return reading
  }

  /**
   * Asks the agent to log out, in a process started for it in a private empty folder, when the agent says it can. Refused
   * while a session runs, since what logging out does to a running turn is the agent's choice. Afterwards idle processes
   * stop, so that the next turn starts one that reads the login as it is now.
   */
  async logout(): Promise<void> {
    await this.ready()
    this.assertOpen()
    const name = this.agent.name
    if (this.selection.profile?.wire === 'cursor') throw new AppError(409, 'logout-unsupported', CURSOR_SDK_SIGN_IN)
    if (this.agent.presetId === 'antigravity' && this.agent.accountDirectory !== undefined)
      throw new AppError(409, 'logout-unsupported', '请在 Host 电脑上管理这个账号的 ADC 凭据。')
    const running = () => [...this.runs.keys(), ...this.attaching.keys()].some(key => this.state.tasks[key] !== undefined)
    if (running()) throw new AppError(409, 'harness-busy', `${name} 有会话正在运行，等它结束后再退出登录。`)
    const key = `logout-${randomUUID()}`
    const cwd = await this.makeTemporaryDirectory('logout-')
    try {
      const launch = this.currentLaunch(await this.projectConfig(cwd))
      const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.enter(this.holds, key)
      try {
        if (!live.capabilities.logout) throw new AppError(409, 'logout-unsupported', `${name} 不支持从 Latch 退出登录。`)
        if (running()) throw new AppError(409, 'harness-busy', `${name} 有会话正在运行，等它结束后再退出登录。`)
        await live.wire.request('logout', {}, Math.min(this.limits.requestTimeoutMs, 30_000), this.lifetime.signal)
      } catch (error) {
        throw this.publicError(error, undefined)
      } finally {
        this.leave(this.holds, key)
      }
    } finally {
      await this.discardProcess(key)
      await this.removeTemporaryDirectory(cwd).catch(() => {})
    }
    this.auth.forgetReports()
    this.quotaFacts.clear()
    delete this.state.quota
    this.markMeta()
    // Only processes whose sessions can be restored; another keeps its session, with the login it read when it started.
    for (const live of [...this.lives.values()])
      if (live.initialized && (live.capabilities.resume || live.capabilities.load) && !this.busy(live.key) && !live.wire.stopping)
        void live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
    this.notify()
  }

  // ---- earlier sessions of the agent ------------------------------------------------------------------------------

  private assertHistoryImport(): void {
    const profile = this.selection.profile
    // pi's wire answers no session/list or session/load: Latch reads pi's files, only where the Host lets it. Claude's
    // direct wire reads Claude's store only where the Host lets it.
    if (!profile?.historyImport || (profile.wire === 'pi' && !this.piPlace()) || (profile.wire === 'claude' && !this.limits.claudeStore))
      throw historyNotSupported(this.agent.name)
  }

  /**
   * What pi reads its agent directory and session store from in a process Latch starts (`agentEnvironment`), with the
   * home the start script named; undefined in a Host that may not read CLI stores, or for another wire.
   */
  private piPlace(): PiPlace | undefined {
    const home = this.limits.cliStore?.home
    const uid = process.getuid?.()
    if (this.selection.profile?.wire !== 'pi' || !home || uid === undefined) return undefined
    const env = agentEnvironment({
      resolvedCommand: resolveCommand(this.agent.command) ?? this.agent.command,
      profile: this.profile,
      definitionEnv: this.agent.env,
      account: this.agent,
      sessionTmpDir: this.tmpRoot(),
    })
    return { env, home, uid }
  }

  private antigravityPlace(task: AcpTask): AntigravityStorePlace | undefined {
    const home = this.limits.cliStore?.home
    const uid = process.getuid?.()
    if (this.selection.profile?.presetId !== 'antigravity' || task.acp.route || !home || uid === undefined) return undefined
    return { home, uid, args: this.agent.args, redact: this.redact }
  }

  /** pi's sessions in the projects the Host lists, from Latch's own reads of pi's files: no pi process runs. */
  private async listPiExternal(place: PiPlace): Promise<ExternalSessionList> {
    const roots = (this.options.projects?.() ?? []).flatMap(project => (project.folders[0] ? [project.folders[0].path] : []))
    const listed = await listPiSessions(place, roots, LIST_MAX)
    return {
      sessions: listed.sessions.map(row => ({
        agentSessionId: row.path,
        cwd: row.cwd,
        ...(row.title ? { title: clip(this.redact(row.title.replace(/\s+/gu, ' ').trim()), 200) } : {}),
        updatedAt: row.updatedAt,
      })),
      truncated: listed.truncated,
    }
  }

  /**
   * One pi session read from its file for its preview, without pi: the file must be pi's, of this folder, and the
   * replay is what pi's branch holds. Opening it in pi waits for the session's first turn, after its adoption.
   */
  private async loadPiExternal(place: PiPlace, input: ExternalSessionPlace): Promise<ExternalSessionLoad> {
    const { real: cwd, scope } = await this.externalScope(input)
    const read = await readPiHeader(input.agentSessionId, place.uid)
    if (!read || resolve(read.cwd) !== resolve(input.cwd)) throw sessionUnlisted(this.harnessName())
    const replay = await readPiSession(input.agentSessionId, place.uid, read.cwd)
    if (!replay) throw new AppError(409, 'history-session-changed', `${this.harnessName()} 的这个会话文件读不懂或太大，Latch 没有加载。`)
    const launch = this.currentLaunch(await this.projectConfig(cwd, scope.passed), scope.passed)
    const capture = newCapture(input.agentSessionId)
    for (const item of replay.updates) captureUpdate(capture, item.update, item.at, this.redact)
    const loadId = `load-${randomUUID()}`
    const load: ExternalSessionLoad = {
      loadId,
      ...captured(capture, this.now(), this.redact),
      ...(replay.model ? { model: clip(this.redact(replay.model), 200) } : {}),
      useUnknown: true,
    }
    this.external.set(loadId, { key: `history-${loadId}`, place: structuredClone(input), scope, launch, load })
    return structuredClone(load)
  }

  /** The profile's own conditions on bringing sessions in, when it has any. */
  private historyRule(): HistoryImportRule | undefined {
    const rule = this.selection.profile?.historyImport
    return typeof rule === 'object' ? rule : undefined
  }

  /** A process that may list and load: it advertises both, in a version the profile's rule covers. */
  private assertHistoryProcess(live: Live): void {
    if (!live.capabilities.list || !live.capabilities.load) throw historyNotSupported(this.agent.name)
    const rule = this.historyRule()
    if (rule?.version !== undefined && !(live.agentVersion && new RegExp(rule.version, 'u').test(live.agentVersion)))
      throw historyVersionUnchecked(this.agent.name, live.agentVersion && clip(this.redact(live.agentVersion), 64))
  }

  /**
   * For a harness whose load stores the folders it is given as the session's own grants: the session's row read again,
   * by its directory, on the process about to load it. Refused when it holds grants or is not listed any more, so the
   * load that follows changes nothing the session stores.
   */
  private async assertUngranted(live: Live, place: ExternalSessionPlace): Promise<void> {
    if (this.historyRule()?.grants !== 'refuse') return
    const deadline = Date.now() + LIST_MS
    let cursor: string | undefined
    for (let seen = 0, pages = 0; seen < LIST_MAX && pages < LIST_MAX; pages++) {
      const left = deadline - Date.now()
      if (left <= 0) break
      const page = sessionList.safeParse(
        await live.wire.request(
          'session/list',
          { cwd: place.cwd, ...(cursor ? { cursor } : {}) },
          Math.min(left, this.limits.requestTimeoutMs),
          this.lifetime.signal,
        ),
      )
      if (!page.success) throw new AppError(502, 'agent-protocol', `${this.agent.name} 的会话列表无效`)
      const row = page.data.sessions.find(item => item.sessionId === place.agentSessionId)
      if (row) {
        if (rowGranted(row.additionalDirectories)) throw sessionGranted(this.harnessName())
        return
      }
      seen += page.data.sessions.length
      if (!page.data.nextCursor || cursor === page.data.nextCursor) break
      cursor = page.data.nextCursor
    }
    throw sessionUnlisted(this.harnessName())
  }

  /** The agent's sessions with what it reports of them, from a process in a private empty folder that only lists. */
  async listExternalSessions(): Promise<ExternalSessionList> {
    await this.ready()
    this.assertOpen()
    this.assertHistoryImport()
    const pi = this.piPlace()
    if (pi) return this.listPiExternal(pi)
    const key = `history-list-${randomUUID()}`
    const cwd = await this.makeTemporaryDirectory('history-')
    try {
      const launch = this.currentLaunch(await this.projectConfig(cwd))
      const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.enter(this.holds, key)
      try {
        this.assertHistoryProcess(live)
        const skipGranted = this.historyRule()?.grants === 'refuse'
        const deadline = Date.now() + LIST_MS
        const sessions: ExternalSessionList['sessions'] = []
        const withheld: NonNullable<ExternalSessionList['withheld']> = []
        let cursor: string | undefined
        let truncated = false
        // Even pages containing only unreadable rows must not let a broken cursor spin until the deadline.
        for (let pages = 1; ; pages++) {
          const left = deadline - Date.now()
          if (left <= 0) {
            truncated = true
            break
          }
          let result: unknown
          try {
            // No `cwd`: an agent may match it exactly, and the Host filters by the project's folders itself.
            result = await live.wire.request(
              'session/list',
              cursor ? { cursor } : {},
              Math.min(left, this.limits.requestTimeoutMs),
              this.lifetime.signal,
            )
          } catch (error) {
            if (error instanceof RequestTimeout && sessions.length) {
              truncated = true
              break
            }
            throw error
          }
          const page = sessionList.safeParse(result)
          if (!page.success) throw new AppError(502, 'agent-protocol', `${this.agent.name} 的会话列表无效`)
          for (const row of page.data.sessions) {
            if (sessions.length >= LIST_MAX) {
              truncated = true
              break
            }
            // Not offered: loading it would rewrite the grants it stores.
            if (skipGranted && rowGranted(row.additionalDirectories)) {
              if (withheld.length < LIST_MAX) withheld.push({ cwd: row.cwd })
              continue
            }
            sessions.push({
              agentSessionId: row.sessionId,
              cwd: row.cwd,
              ...(row.title ? { title: clip(this.redact(row.title), 200) } : {}),
              ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
            })
          }
          if (!page.data.nextCursor) break
          if (sessions.length >= LIST_MAX || pages >= LIST_MAX || page.data.nextCursor === cursor) {
            truncated = true
            break
          }
          cursor = page.data.nextCursor
        }
        return { sessions, truncated, ...(withheld.length ? { withheld } : {}) }
      } catch (error) {
        throw this.publicError(error, live)
      } finally {
        this.leave(this.holds, key)
      }
    } finally {
      await this.discardProcess(key)
      await this.removeTemporaryDirectory(cwd).catch(() => {})
    }
  }

  /**
   * Where an earlier session may be loaded: its directory at or below the primary folder of a project the Host lists,
   * with the project's other folders as a new session of that project would pass them.
   */
  private async externalScope(place: ExternalSessionPlace): Promise<{ cwd: string; real: string; scope: Scope }> {
    if (typeof place.cwd !== 'string' || !isAbsolute(place.cwd) || place.cwd.includes('\0')) throw outsideProject()
    const project = this.options.projects?.().find(item => item.id === place.workspaceId)
    const primary = project?.folders[0]
    if (!project || !primary) throw scopeUnavailable()
    const scope = (await this.scopeOf(place, primary.path)) ?? {
      workspaceId: project.id,
      folders: [{ id: primary.id, path: primary.path }],
    }
    const root = await realpath(primary.path).catch(() => undefined)
    const real = await realpath(place.cwd).catch(() => undefined)
    if (!root || !real || (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))) throw outsideProject()
    return { cwd: place.cwd, real, scope }
  }

  /**
   * Loads an earlier session of the agent and keeps its replay, on a process of its own in the session's directory. The
   * project configuration there is checked as for any start; nothing is prompted, so no tool runs. A refusal because the
   * session is open elsewhere is `history-session-busy`, never retried and never taken over.
   */
  async loadExternalSession(place: ExternalSessionPlace): Promise<ExternalSessionLoad> {
    await this.ready()
    this.assertOpen()
    this.assertHistoryImport()
    const pi = this.piPlace()
    if (pi) return this.loadPiExternal(pi, place)
    // The checked real path, never one through a link: the agent works where the check looked.
    const { real: cwd, scope } = await this.externalScope(place)
    const launch = this.currentLaunch(await this.projectConfig(cwd, scope.passed), scope.passed)
    const loadId = `load-${randomUUID()}`
    const key = `history-${loadId}`
    this.enter(this.holds, key)
    try {
      const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.assertHistoryProcess(live)
      if (scope.passed?.via === 'acp' && !live.capabilities.additionalDirectories) throw this.foldersUnsupported(true)
      try {
        await this.assertUngranted(live, place)
      } catch (error) {
        throw this.publicError(error, live)
      }
      await this.assertLoadSafe(place.agentSessionId)
      const capture = newCapture(place.agentSessionId)
      live.capture = capture
      let result: unknown
      try {
        result = await live.wire.request(
          'session/load',
          {
            sessionId: place.agentSessionId,
            cwd,
            mcpServers: [],
            ...(scope.passed?.via === 'acp' ? { additionalDirectories: [...scope.passed.paths] } : {}),
          },
          LOAD_MS,
          this.lifetime.signal,
        )
      } catch (error) {
        if (error instanceof RpcError && error.code !== RPC.authRequired && error.code !== RPC.notFound && isBusy(error.message))
          throw sessionBusy(this.harnessName())
        throw this.publicError(error, live)
      } finally {
        live.capture = undefined
      }
      const state = sessionState.safeParse(result)
      const folded = state.success ? foldConfig(state.data, this.latchMarks(), this.hiddenConfig()) : undefined
      const model = modelName(folded?.options)
      const load: ExternalSessionLoad = {
        loadId,
        ...captured(capture, this.now(), this.redact),
        ...(model ? { model: clip(this.redact(model), 200) } : {}),
        ...(this.historyRule()?.useUnknown ? { useUnknown: true as const } : {}),
      }
      this.external.set(loadId, { key, place: structuredClone(place), scope, launch, load })
      return structuredClone(load)
    } catch (error) {
      this.leave(this.holds, key)
      await this.discardProcess(key)
      throw error
    }
  }

  /** Closes a load: `session/close` when the agent offers it, then its process stops. */
  async closeExternalSession(loadId: string): Promise<void> {
    const entry = this.external.get(loadId)
    if (!entry) return
    this.external.delete(loadId)
    const live = this.lives.get(entry.key)
    if (live?.initialized && !live.wire.stopping && live.capabilities.close)
      await live.wire
        .request('session/close', { sessionId: entry.place.agentSessionId }, Math.min(this.limits.requestTimeoutMs, 10_000))
        .catch(() => {})
    this.leave(this.holds, entry.key)
    await this.discardProcess(entry.key)
  }

  /**
   * The store the adapter lists from. ACP does not name it, so definitions running the same command (by its real path,
   * through links) count as one: they read the same store unless their environment points elsewhere, and then a second
   * import is refused, never doubled. A reinstall to another path is another key.
   */
  historyStore(): string {
    // Claude keeps its sessions in its configuration directory, which the adapter and the direct wire read alike: one
    // store for both routes, wherever the variable that names it comes from (as `agentEnvironment` takes it).
    // An account that keeps its history in the default account's home reads that store: one key with it, so a session
    // of either is never listed as the other's, nor brought in twice.
    const shared = this.agent.sharedSessions
    if (this.selection.profile?.presetId === 'claude-agent') {
      if (shared) return `claude-config:${sha256Hex(shared.home)}`
      if (this.agent.accountDirectory !== undefined) return `claude-config:${sha256Hex(this.agent.accountDirectory)}`
      let place = claudeConfigDir(homedir())
      try {
        place = realpathSync(place)
      } catch {
        /* A directory not made yet keeps its name. */
      }
      return `claude-config:${sha256Hex(place)}`
    }
    if (this.agent.accountDirectory !== undefined && !shared)
      return `acp-account:${sha256Hex(canonicalJson([this.agent.presetId, this.agent.accountDirectory]))}`
    const command = resolveCommand(this.agent.command) ?? this.agent.command
    let resolved = command
    try {
      resolved = realpathSync(command)
    } catch {
      /* A command not found now keeps its name. */
    }
    return `acp-command:${sha256Hex(resolved)}`
  }

  /** The agent's sessions behind this driver's own sessions, past and present; not those brought in. */
  agentSessionIds(): string[] {
    return Object.values(this.state.tasks).flatMap(task =>
      [...(task.acp.earlierSessionIds ?? []), ...(task.acp.acpSessionId ? [task.acp.acpSessionId] : [])].filter(
        id => id !== task.acp.imported?.agentSessionId,
      ),
    )
  }

  /**
   * Records a session bound to the agent's earlier session, with the replay as its history. Its next turn resumes that
   * session (or loads it, discarding the replay) as for any session whose process ended, and sets Latch's expected mode
   * and reads it back before the prompt: the session's own mode is not carried over.
   */
  async adoptExternalSession(input: ExternalSessionAdopt): Promise<Adopted> {
    await this.ready()
    this.assertHistoryImport()
    if (typeof input.sessionId !== 'string' || !TASK_ID.test(input.sessionId)) throw new AppError(400, 'invalid-input', '会话标识无效。')
    const pending = this.adopting.get(input.sessionId)
    if (pending) {
      if (pending.agentSessionId !== input.agentSessionId) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      return pending.promise
    }
    const existing = this.state.tasks[input.sessionId]
    if (existing) {
      if (existing.acp.imported?.agentSessionId !== input.agentSessionId)
        throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      return {
        sessionId: input.sessionId,
        launchHash: existing.acp.launchHash!,
        messageCount: existing.messages.filter(message => message.imported).length,
        droppedBefore: 0,
      }
    }
    const promise = this.adoptOnce(input).finally(() => this.adopting.delete(input.sessionId))
    this.adopting.set(input.sessionId, { agentSessionId: input.agentSessionId, promise })
    return promise
  }

  private async adoptOnce(input: ExternalSessionAdopt): Promise<Adopted> {
    this.assertOpen()
    let entry = input.loadId ? this.external.get(input.loadId) : undefined
    if (entry && (entry.place.agentSessionId !== input.agentSessionId || entry.place.cwd !== input.cwd)) entry = undefined
    if (!entry) {
      const load = await this.loadExternalSession(input)
      entry = this.external.get(load.loadId)!
    }
    try {
      // Checked again now: a preview's folders and configuration say nothing about this moment.
      // The session works in the checked real path from now on, so a link swapped later cannot move it.
      const { real, scope } = await this.externalScope(input)
      const cwd = real
      // pi runs a session in the folder its file names, whatever folder it was started in: they must be the same.
      const pi = this.piPlace()
      if (pi) {
        const read = await readPiHeader(input.agentSessionId, pi.uid)
        if (!read || (await realpath(read.cwd).catch(() => undefined)) !== cwd) throw sessionUnlisted(this.harnessName())
      }
      const launch = this.currentLaunch(await this.projectConfig(cwd, scope.passed), scope.passed)
      if (launch.hash !== entry.launch.hash) throw this.projectConfigChanged()
      this.assertOpen()
      if (this.state.tasks[input.sessionId]) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      // One Latch session per agent session: neither one Latch started nor one brought in already.
      if (
        Object.values(this.state.tasks).some(
          task =>
            task.acp.acpSessionId === input.agentSessionId
            || task.acp.earlierSessionIds?.includes(input.agentSessionId)
            || task.acp.imported?.agentSessionId === input.agentSessionId,
        )
      )
        throw new AppError(409, 'history-already-imported', '这个会话已经在 Latch 里了。')
      const kept = adoptedMessages(entry.load.messages, entry.load.droppedBefore)
      const at = this.now()
      const messages: Message[] = [
        ...(kept.droppedBefore
          ? [
              {
                id: randomUUID(),
                role: 'system' as const,
                text: `更早的 ${kept.droppedBefore} 条消息只在 ${this.harnessName()} 里。`,
                imported: true as const,
                createdAt: at,
              },
            ]
          : []),
        ...kept.messages,
      ]
      // The agent holds the session while a load has it open: its own process lets go before the session is recorded.
      await this.closeExternalSession(entry.load.loadId)
      this.assertOpen()
      await this.commitImport({
        summary: {
          id: input.sessionId,
          title: clip(input.title.replace(/\s+/gu, ' ').trim() || this.harnessName(), 80),
          status: 'idle',
          updatedAt: at,
          createdAt: at,
          cwd,
          mode: 'agent',
          workspaceId: scope.workspaceId,
          folders: scope.folders.map(({ id, path }) => ({ id, path })),
          ...(scope.passed ? { folderAccess: 'all' as const } : {}),
          // The model the agent's session reports on load (Codex's thread), shown before the first turn.
          ...(entry.load.model ? { model: entry.load.model } : {}),
        },
        messages,
        revision: 1,
        acp: {
          acpSessionId: input.agentSessionId,
          cwd,
          turnSeq: 0,
          launchHash: launch.hash,
          definitionHash: launch.definitionHash,
          deletable: false,
          ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
          ...(scope.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
          imported: { agentSessionId: input.agentSessionId, cwd: real },
          sessionUnmeasuredOrigin: true,
        },
      })
      return { sessionId: input.sessionId, launchHash: launch.hash, messageCount: kept.messages.length, droppedBefore: kept.droppedBefore }
    } finally {
      await this.closeExternalSession(entry.load.loadId)
    }
  }

  /** One read in a private empty folder that is removed afterwards, with the process started for it. */
  private async readOnce(definitionHash: string, model?: string): Promise<boolean> {
    const key = `catalogue-${randomUUID()}`
    const cwd = await this.makeTemporaryDirectory('catalogue-')
    let sessionId: string | undefined
    let observedAuth = false
    try {
      const configured = this.selection.profile?.catalogueRead
      if (configured && 'codexModels' in configured) {
        const { own, ...listed } = await this.readCodexModels(key, cwd, configured.codexModels)
        if (!listed.options.length) throw new AppError(502, 'catalogue-empty', `${this.agent.name} 没有列出可选的模型。`)
        const at = this.now()
        this.state.catalogue = modelListCatalogue(this.state.catalogue, {
          ...listed,
          definitionHash,
          at,
          ...(this.selection.profile?.wire === 'codex' ? { replaces: [CODEX_TIER_ID, CODEX_COLLABORATION_ID] } : {}),
        })
        this.state.ownCommands = {
          definitionHash,
          reportedAt: at,
          commands: this.selection.profile?.wire === 'codex' ? [{ ...CODEX_COMPACT, idleOnly: true }] : null,
        }
        // Before any session: its MCP servers by name and its hooks, from the same read, starting none of them. What a
        // session or a 读取 reported stays.
        if (own && this.reportsOwnMcp() && this.definitionNow(true) === definitionHash && !this.ownMcp()?.last)
          this.noteOwnMcp(
            { servers: own.servers, namesOnly: true, ...(own.truncated ? { truncated: true } : {}), ...hooksReport(own.hooks) },
            'read',
          )
        return false
      }
      const launch = this.currentLaunch(await this.projectConfig(cwd))
      const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
      if (configured && 'fromInitialize' in configured) {
        // The process opened no session: its answer to initialize is the list.
        const listed = configured.fromInitialize(live.startMeta)
        const commands =
          isRecord(live.startMeta) && live.startMeta.availableCommands !== undefined
            ? this.readCommands(live, live.startMeta.availableCommands)
            : undefined
        const at = this.now()
        this.state.ownCommands = { definitionHash: launch.definitionHash, reportedAt: at, commands: commands ?? null }
        if (!listed?.options.length) throw new AppError(502, 'catalogue-empty', `${this.agent.name} 没有列出可选的模型。`)
        this.state.catalogue = modelListCatalogue(this.state.catalogue, {
          ...listed,
          definitionHash: launch.definitionHash,
          at,
        })
        return false
      }
      this.enter(this.holds, key)
      let result: unknown
      let switched: SessionConfigOption[] | undefined
      let openingCommands: Live['openingCommands']
      try {
        if (model === undefined) {
          openingCommands = { reports: new Map() }
          live.openingCommands = openingCommands
        }
        // No MCP servers and no prompt: the session exists only to say what it offers.
        result = await live.wire.request('session/new', { cwd, mcpServers: [] }, this.readTimeout(), this.lifetime.signal)
        const created = sessionState.safeParse(result)
        sessionId = created.data?.sessionId
        observedAuth = Boolean(sessionId && this.selection.profile?.sessionAuth && !this.reportsLogin(live))
        try {
          if (model !== undefined) switched = await this.switchReadModel(live, sessionId, result, model)
          else if (
            sessionId
            && openingCommands
            && !openingCommands.reports.has(sessionId)
            && created.data?.availableCommands === undefined
            && this.selection.profile?.presetId !== 'dsh'
            && this.selection.profile?.wire !== 'cursor'
          ) {
            // Several ACP adapters push `available_commands_update` on the next turn of the event loop after `session/new`.
            const signal = this.lifetime.signal
            await new Promise<void>(resolve => {
              const timer = setTimeout(done, 250)
              function done() {
                clearTimeout(timer)
                signal.removeEventListener('abort', done)
                if (openingCommands) delete openingCommands.onReport
                resolve()
              }
              if (openingCommands!.reports.has(sessionId!) || signal.aborted) {
                done()
                return
              }
              openingCommands!.onReport = reportedId => {
                if (reportedId === sessionId) done()
              }
              signal.addEventListener('abort', done, { once: true })
            })
          }
        } finally {
          delete live.openingCommands
          const end = live.capabilities.delete ? this.deleteMethod() : live.capabilities.close ? 'session/close' : undefined
          if (sessionId && end)
            await live.wire.request(end, this.deleteParams(end, sessionId, cwd), Math.min(this.readTimeout(), 10_000)).catch(() => {})
        }
      } catch (error) {
        throw this.publicError(error, live)
      } finally {
        delete live.openingCommands
        this.leave(this.holds, key)
      }
      if (model !== undefined) {
        const stored = this.state.catalogue
        if (!switched || stored?.definitionHash !== launch.definitionHash) return observedAuth
        stored.perModel = withModelOptions(stored.perModel, this.withLaunchThinking(switched))
        // What the model offers is known now, even when it offers nothing that follows it.
        if (!stored.perModel.some(entry => entry.model === model)) return observedAuth
        this.markMeta()
        await this.flush()
        return observedAuth
      }
      const parsed = sessionState.safeParse(result)
      const commands =
        (sessionId ? openingCommands?.reports.get(sessionId) : undefined)
        ?? (parsed.success && parsed.data.availableCommands !== undefined
          ? this.readCommands(live, parsed.data.availableCommands)
          : undefined)
      const openingSkills = sessionId ? openingCommands?.skills?.get(sessionId) : undefined
      const at = this.now()
      this.state.ownCommands = {
        definitionHash: launch.definitionHash,
        reportedAt: at,
        commands: commands ?? null,
        ...(openingSkills?.skills
          ? { skills: openingSkills.skills, ...(openingSkills.skillsTruncated ? { skillsTruncated: true as const } : {}) }
          : {}),
      }
      const folded = parsed.success ? foldConfig(parsed.data, this.latchMarks(), this.hiddenConfig()) : undefined
      if (!folded?.options.length) throw new AppError(502, 'catalogue-empty', `${this.agent.name} 没有报告可选的模型和设置。`)
      // Read in this empty folder, so no project's own settings widen what a draft is told it will start in.
      const ownStartMode = await this.cliStartMode(cwd)
      this.state.catalogue = this.withWirePerModel(
        startCatalogue(this.state.catalogue, {
          options: this.withLaunchThinking(this.withProcessMode(live, parsed.data?.sessionId, folded.options)),
          isMode: option => option.category === 'mode' || (folded.source === 'legacy' && option.id === 'mode'),
          startMode: this.profile?.expectedMode,
          ...(ownStartMode ? { cliStartMode: ownStartMode.mode } : {}),
          definitionHash: launch.definitionHash,
          launchHash: launch.hash,
          ...(live.agentVersion ? { agentVersion: live.agentVersion } : {}),
          at,
          source: 'check',
        }),
        result,
      )
      return observedAuth
    } finally {
      await this.discardProcess(key)
      // A harness that cannot delete one over ACP keeps even this empty session in its history: remove it after exit.
      if (sessionId) {
        await this.removeOwnSessions([sessionId], cwd).catch(() => {})
        await this.deleteByCommand([sessionId], undefined, true).catch(() => {})
      }
      await this.removeTemporaryDirectory(cwd).catch(() => {})
    }
  }

  /**
   * The empty session of a read switched to `model`, and the options the agent answers with; undefined when it did not
   * switch. A legacy agent's `session/set_model` answers with nothing to read, so it is not asked.
   */
  private async switchReadModel(
    live: Live,
    sessionId: string | undefined,
    created: unknown,
    model: string,
  ): Promise<SessionConfigOption[] | undefined> {
    const parsed = sessionState.safeParse(created)
    const folded = parsed.success ? foldConfig(parsed.data, this.latchMarks(), this.hiddenConfig()) : undefined
    const option =
      folded?.source === 'legacy' || folded?.legacySelectors?.includes('model')
        ? undefined
        : folded?.options.find(item => item.category === 'model')
    if (!sessionId || !option) throw new AppError(502, 'catalogue-empty', `${this.agent.name} 不能在开始前换模型。`)
    if (option.currentValue === model) return folded!.options
    const answer = await live.wire.request(
      'session/set_config_option',
      {
        sessionId,
        configId: option.id,
        value: model,
        ...(this.selection.profile?.modelSetMeta ? { _meta: { ...this.selection.profile.modelSetMeta } } : {}),
      },
      this.readTimeout(),
      this.lifetime.signal,
    )
    const options = configUpdate.safeParse(answer)
    const now = options.success ? configFromOptions(options.data.configOptions, this.latchMarks(), this.hiddenConfig()) : undefined
    return now?.find(item => item.category === 'model')?.currentValue === model ? now : undefined
  }

  /** Codex's list from its app-server, with the environment and program its sessions get. */
  private async readCodexModels(
    key: string,
    cwd: string,
    args: readonly string[],
  ): Promise<ReturnType<typeof codexOptions> & Pick<CodexModels, 'own'>> {
    const { command } = this.currentLaunch()
    const materializedEnv = await this.selection.profile?.materialize?.({ dataDir: this.options.dataDir })
    const env = agentEnvironment({
      resolvedCommand: command,
      profile: this.profile,
      materializedEnv,
      definitionEnv: this.agent.env,
      account: this.agent,
      sessionTmpDir: await this.prepareTmpDir(key),
    })
    this.assertOpen()
    const listed = await readCodexModels(
      { command, args: [...this.agent.args, ...args], cwd, env, redact: this.redact },
      {
        timeoutMs: this.readTimeout(),
        signal: this.lifetime.signal,
        own: this.reportsOwnMcp(),
        collaboration: this.selection.profile?.wire === 'codex',
      },
    ).catch((error: unknown) => {
      throw this.publicError(error, undefined)
    })
    // Speed is offered only where the session's wire sends it: Codex's own app-server, not the adapter.
    return { ...codexOptions(listed, this.selection.profile?.wire === 'codex'), ...(listed.own ? { own: listed.own } : {}) }
  }

  private readTimeout(): number {
    return Math.min(this.limits.requestTimeoutMs, READ_TIMEOUT_MS)
  }

  customModels(): string[] {
    return this.loaded ? [...(this.state.customModels ?? [])] : []
  }

  async setCustomModels(models: readonly string[]): Promise<void> {
    await this.ready()
    const kept: string[] = []
    for (const entry of models) {
      const model = typeof entry === 'string' ? entry.trim() : ''
      if (!model || model.length > MAX_CUSTOM_MODEL || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(model))
        throw new AppError(400, 'model-id-invalid', `模型 ID 不能为空，不能换行，最多 ${MAX_CUSTOM_MODEL} 个字符。`)
      if (!kept.includes(model)) kept.push(model)
    }
    if (kept.length > MAX_CUSTOM_MODELS) throw new AppError(400, 'model-id-invalid', `最多填写 ${MAX_CUSTOM_MODELS} 个模型 ID。`)
    if (kept.length) this.state.customModels = kept
    else delete this.state.customModels
    this.markMeta()
    await this.flush()
    this.notify()
  }

  /** A model ID typed for the running account's login; never one for a session on a route, whose gateway would refuse it. */
  private isCustomModel(task: AcpTask, option: SessionConfigOption, value: string): boolean {
    if (task.acp.route || option.category !== 'model') return false
    return this.accountCatalogue(task.acp.account).customModels?.includes(value) === true
  }

  /** The current definition's fingerprint, looked up at most every few seconds: every catalog asks. */
  private definitionNow(fresh = false): string | undefined {
    const at = Date.now()
    if (!fresh && this.definitionLookup && at - this.definitionLookup.at < DEFINITION_LOOKUP_MS) return this.definitionLookup.hash
    let hash: string | undefined
    try {
      hash = this.currentLaunch().definitionHash
    } catch {
      hash = undefined
    }
    this.definitionLookup = { at, hash }
    return hash
  }

  canReceiveConsultation(sessionId?: string): boolean {
    if (this.closed || !this.selection.verified || this.selection.profile?.presetId !== 'dsh' || !this.agent.confirmedCommand) return false
    const seen = knownVersion(this.agent, this.agent.confirmedCommand)?.version
    if (seen && (compareVersions(seen, DSH_CONSULTATION_MINIMUM) ?? -1) < 0) return false
    if (sessionId === undefined) return true
    const task = this.state.tasks[sessionId]
    return !!task?.summary.agent?.customAgentId && !task.acp.drift && !task.summary.archived && !this.busy(sessionId)
  }

  private consultationRefusal(): AppError {
    return new AppError(409, 'agent-consultation-guard', '无法确认这次委托只能回复文字，未发送问题。')
  }

  async createTask(raw: CreateTaskInput): Promise<{ sessionId: string }> {
    await this.ready()
    const input = this.withCliStartMode(raw)
    assertStart(input)
    this.assertNoModeCommand(input.prompt)
    const userText = harnessPromptSource({ method: 'create', requestId: input.requestId }, input.prompt)
    const attachments = checkedAttachments(input.attachments)
    const fileRefs = input.fileRefs ?? []
    const config = checkedStartConfig(input.config)
    const key = digest(['create', input.requestId])
    const payloadHash = digest({
      prompt: input.prompt,
      ...(input.firstStartGuard ? { firstStartGuard: input.firstStartGuard.hash } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(fileRefs.length ? { fileRefs } : {}),
      mode: input.mode ?? 'agent',
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.modelRoute ? { modelRoute: input.modelRoute } : {}),
      ...(config.length ? { config } : {}),
      ...(Array.isArray(input.folders) && input.folders.length > 1 ? { folders: input.folders.map(({ id, path }) => ({ id, path })) } : {}),
      ...(input.fork ? { fork: forkKey(input.fork) } : {}),
      ...(input.seed ? { seed: digest(input.seed) } : {}),
      ...(input.turnGuide ? { turnGuide: digest(input.turnGuide) } : {}),
      ...(input.outsideContent ? { outsideContent: true } : {}),
      ...(input.teamLeadWait ? { teamLeadWait: true } : {}),
      ...(input.pluginCreation ? { pluginCreation: true } : {}),
      ...(input.consultation ? { consultation: true } : {}),
    })
    const pending = this.creating.get(key)
    if (pending) {
      if (pending.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      return pending.promise
    }
    // Reserve before filesystem checks: another body with this ID cannot overtake a slow first check.
    const promise = this.createTaskOnce(input, userText).finally(() => this.creating.delete(key))
    this.creating.set(key, { payloadHash, promise })
    return promise
  }

  /**
   * The start's choices with the mode the Host read back from the harness's own settings (`cliStartMode`): from here it
   * is the session's chosen mode, set and read back as a draft's own pick is. A draft that picked a mode keeps it.
   */
  private withCliStartMode(input: CreateTaskInput): CreateTaskInput {
    const mode = input.cliStartMode
    if (mode === undefined) return input
    const picked = input.config?.find(item => item.configId === LADDER_MODE || item.configId === 'mode')
    // A draft that picked a mode of its own outranks the harness's settings, and nothing is recorded for them. The Host
    // carries the configured mode as that pick as well, so the same mode in both is still the harness's own.
    if (picked && picked.value !== mode) {
      const { cliStartMode: _configured, ...rest } = input
      return rest
    }
    return picked ? input : { ...input, config: [...(input.config ?? []), { configId: LADDER_MODE, value: mode }] }
  }

  /**
   * A start in the mode the harness's own settings name, when that is wider than the strictest mode of the profile that
   * asks: on record with the device that started it before the session exists, as a draft's own widening is.
   */
  private async auditCliStartMode(input: CreateTaskInput, sessionId: string): Promise<void> {
    const mode = input.cliStartMode
    if (mode === undefined || classifyMode(this.profile, this.profile?.expectedMode, mode) !== 'wider') return
    if (!this.options.modeWidened) throw new AppError(400, 'config-unsupported', '这个会话开始前只能选权限档位。')
    await this.options.modeWidened({ sessionId, mode, requestId: input.requestId, source: 'cli-default' })
  }

  private async createTaskOnce(input: CreateTaskInput, userText?: string): Promise<{ sessionId: string }> {
    await this.ready()
    assertStart(input)
    const mode = input.mode ?? 'agent'
    if (mode === 'chat') throw new AppError(400, 'mode-unsupported', `${this.agent.name} 只支持 Agent 模式`)
    if (mode !== 'agent') throw new AppError(400, 'invalid-mode', '对话模式必须是 chat 或 agent')
    if (typeof input.expectedLaunchHash !== 'string' || !input.expectedLaunchHash) {
      throw new AppError(409, 'l3-confirmation-missing', '此会话缺少启动记录，不能启动。')
    }
    const cwd = await this.workspace(input.cwd)
    const scope = await this.scopeOf(input, cwd)
    // Read before the receipt check: nothing may wait between that check and the reservation below, except for a start
    // that `creating` keeps to one per request.
    const project = await this.projectConfig(cwd, scope?.passed)
    this.assertOpen()
    const attachments = checkedAttachments(input.attachments)
    const fileRefs = input.fileRefs ?? []
    const config = checkedStartConfig(input.config)
    const key = digest(['create', input.requestId])
    // Folders join the hash only when there are several, so receipts written before they existed still match.
    const payloadHash = digest({
      prompt: input.prompt,
      ...(input.firstStartGuard ? { firstStartGuard: input.firstStartGuard.hash } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(fileRefs.length ? { fileRefs } : {}),
      mode,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.modelRoute ? { modelRoute: input.modelRoute } : {}),
      ...(config.length ? { config } : {}),
      ...(scope && scope.folders.length > 1 ? { folders: (input.folders ?? []).map(({ id, path }) => ({ id, path })) } : {}),
      ...(input.fork ? { fork: forkKey(input.fork) } : {}),
      ...(input.seed ? { seed: digest(input.seed) } : {}),
      ...(input.turnGuide ? { turnGuide: digest(input.turnGuide) } : {}),
      ...(input.outsideContent ? { outsideContent: true } : {}),
      ...(input.teamLeadWait ? { teamLeadWait: true } : {}),
      ...(input.pluginCreation ? { pluginCreation: true } : {}),
      ...(input.consultation ? { consultation: true } : {}),
    })
    const receipt = this.state.receipts[key]
    if (receipt) {
      if (receipt.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      if (receipt.deleted) throw new AppError(410, 'task-deleted', '该任务已删除')
      await this.flush(receipt.taskId)
      return { sessionId: receipt.taskId }
    }
    if (
      input.firstStartGuard
      && (input.seed !== undefined || input.teamLeadWait || input.consultation || !this.options.toolGateway || !this.takesMcpServers())
    )
      throw new AppError(409, 'conversation-reference-unavailable', '当前会话不能在首条消息中引用会话。')
    if (
      input.consultation
      && (!this.canReceiveConsultation()
        || !input.agentContext?.agent?.customAgentId
        || !input.authorizeConsultation
        || !input.recordConsultationGuard
        || input.seed !== undefined
        || input.fork
        || attachments.length
        || fileRefs.length)
    )
      throw this.consultationRefusal()
    const route = checkedRoute(input.modelRoute)
    this.assertAskableMode(config)
    const launch = this.currentLaunch(project, scope?.passed, route, this.startProcessMode(config))
    if (launch.hash !== input.expectedLaunchHash) throw this.launchRefusal(input.expectedLaunchHash, launch, scope?.passed)
    const sessionId = `task-${randomUUID()}`
    // On record before anything starts: a session whose widening could not be written is not created.
    await this.auditCliStartMode(input, sessionId)
    if (input.extensionReportReady) {
      this.pendingReportSources.set(sessionId, input.extensionReportReady)
      const settled = () => this.pendingReportSources.delete(sessionId)
      void input.extensionReportReady.then(settled, settled)
    }
    // Profiles without folder support previously ignored malformed optional SDK scope values; do not persist them.
    const commandContext =
      input.workspaceId === undefined
        ? {}
        : typeof input.workspaceId === 'string' && input.workspaceId.length > 0 && input.workspaceId.length <= 256
          ? { workspaceId: input.workspaceId }
          : undefined
    const fork = input.fork ? checkedFork(input.fork, input.prompt) : undefined
    // Only this start's validated prefix identifies a textual fork's history. It is not current user input.
    const sourceText = fork ? (userText === input.prompt ? userText.slice(fork.prefixLength) : undefined) : userText
    const title = hostTitle(input)
    const create = {
      sessionId,
      prompt: input.prompt,
      ...(sourceText === undefined ? {} : { userText: sourceText }),
      ...(title ? { title } : {}),
      attachments,
      fileRefs,
      requestId: input.requestId,
      personalChatInput: input.personalChatInput,
      key,
      payloadHash,
      cwd,
      launch,
      ...(commandContext ? { commandContext } : {}),
      ...(scope ? { scope } : {}),
      ...(input.agentContext ? { agentContext: input.agentContext } : {}),
      authorizeConsultation: input.authorizeConsultation,
      ...(input.consultation ? { recordConsultationGuard: input.recordConsultationGuard } : {}),
      ...(config.length
        ? {
            startConfig: startChoices(config, this.state.catalogue, route ? this.routedOptions(route) : undefined),
          }
        : {}),
      ...(route ? { route } : {}),
      ...(fork ? { fork } : {}),
      ...(input.seed ? { seed: input.seed, beforeSeededStart: input.beforeSeededStart } : {}),
      ...(input.firstStartGuard ? { firstStartGuard: input.firstStartGuard } : {}),
      ...(input.turnGuide ? { turnGuide: input.turnGuide } : {}),
      ...(input.outsideContent ? { outsideContent: true as const } : {}),
      ...(input.teamLeadWait ? { teamLeadWait: true as const } : {}),
      ...(input.pluginCreation ? { pluginCreation: true as const } : {}),
      ...(input.workProposals && this.options.proposeWork ? { workProposals: true as const } : {}),
      ...(input.workProposals && input.teamMember && this.options.proposeWork ? { teamMember: true as const } : {}),
      ...(input.generativeUi ? { generativeUi: true as const } : {}),
    }
    if (scope?.passed?.via !== 'acp') return this.record(create)
    // Whether the agent takes the other folders is known only once it has started, so it starts before the session
    // exists; held, so that no other start stops it as idle meanwhile.
    this.enter(this.holds, sessionId)
    return (async () => {
      try {
        // The launch as checked above, its mode among it: a process started without that mode would not match it.
        const live = await this.ensureProcess(sessionId, cwd, confirmedLaunch(launch))
        if (!live.capabilities.additionalDirectories) throw this.foldersUnsupported(true)
        return await this.record(create)
      } catch (error) {
        if (!Object.hasOwn(this.state.tasks, sessionId)) await this.discardProcess(sessionId)
        throw error
      } finally {
        this.leave(this.holds, sessionId)
      }
    })()
  }

  /** Records a new session with its creation receipt and starts its first turn. */
  private async record(create: {
    sessionId: string
    prompt: string
    userText?: string
    /** The Host's name for the session (`CreateTaskInput.title`), else one from the prompt. */
    title?: string
    attachments?: AttachmentRef[]
    fileRefs?: FileMention[]
    key: string
    payloadHash: string
    requestId: string
    personalChatInput: CreateTaskInput['personalChatInput']
    cwd: string
    launch: Launch
    commandContext?: NonNullable<AcpRecord['commandContext']>
    scope?: Scope
    agentContext?: AgentExecutionContext
    authorizeConsultation?: () => void
    recordConsultationGuard?: CreateTaskInput['recordConsultationGuard']
    startConfig?: StartChoice[]
    route?: ModelRoute
    fork?: NonNullable<AcpRecord['fork']>
    seed?: string
    beforeSeededStart?: CreateTaskInput['beforeSeededStart']
    firstStartGuard?: CreateTaskInput['firstStartGuard']
    turnGuide?: string
    outsideContent?: true
    teamLeadWait?: true
    /** The Host lets this session's agent propose for the board (`CreateTaskInput.workProposals`). */
    workProposals?: true
    /** With it: started as a member of a team (`CreateTaskInput.teamMember`). */
    teamMember?: true
    generativeUi?: true
    pluginCreation?: true
  }): Promise<{ sessionId: string }> {
    const { sessionId, prompt, cwd, launch, scope, attachments, fileRefs = [], agentContext, startConfig, route, fork } = create
    this.assertOpen()
    if (create.seed !== undefined) return this.recordSeeded({ ...create, seed: create.seed })
    let context: string
    try {
      context = fileMentionContext(prompt, fileRefs, scope?.folders ?? [{ id: 'default', path: cwd }])
    } catch {
      throw new AppError(400, 'file-reference-invalid', '文件引用无效。')
    }
    const skills =
      this.takesMcpServers()
      && (agentContext?.skillBodies?.length || this.proposing(agentContext) || create.workProposals || create.generativeUi)
        ? skillsDirectory(this.options.dataDir, sessionId)
        : undefined
    if (skills) await writeSessionSkills(skills, agentContext?.skillBodies ?? [])
    if (create.firstStartGuard) {
      try {
        await create.firstStartGuard.prepare(sessionId)
        this.assertOpen()
      } catch (error) {
        if (skills) await removeSessionSkills(skills).catch(() => {})
        throw error
      }
    }
    if (create.teamLeadWait) {
      const at = this.now()
      this.state.tasks[sessionId] = {
        summary: {
          id: sessionId,
          title: create.title ?? (promptTitle(prompt) || attachments?.[0]?.name || '附件').slice(0, 80),
          status: 'idle',
          updatedAt: at,
          createdAt: at,
          cwd,
          mode: 'agent',
          ...(scope
            ? { workspaceId: scope.workspaceId, folders: scope.folders.map(({ id, path }) => ({ id, path })), folderAccess: 'all' as const }
            : {}),
          ...(agentContext?.agent ? { agent: agentContext.agent } : {}),
          ...(agentContext && !agentContext.agent ? { agentPrivate: true as const } : {}),
          ...(route ? { modelRoute: routeSummary(route) } : {}),
        },
        messages: [
          {
            id: randomUUID(),
            role: 'user',
            text: prompt,
            requestId: create.requestId,
            createdAt: at,
            ...(attachments?.length ? { attachments } : {}),
            ...(fileRefs.length ? { fileRefs } : {}),
          },
        ],
        revision: 1,
        acp: {
          cwd,
          commandContext: create.commandContext,
          turnSeq: 0,
          ...(create.outsideContent ? { outsideRead: true as const } : {}),
          launchHash: launch.hash,
          definitionHash: launch.definitionHash,
          ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
          ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
          ...(scope?.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
          ...(agentContext?.skillBodies?.length ? { skills: true as const } : {}),
          ...(this.proposing(agentContext) ? { proposals: true as const } : {}),
          ...(create.workProposals ? { workProposals: true as const } : {}),
          ...(create.workProposals && create.teamMember ? { teamMember: true as const } : {}),
          ...(create.generativeUi ? { generativeUi: true as const } : {}),
          ...(agentContext?.unattended ? { unattended: true as const } : {}),
          ...(agentContext?.brief ? { brief: agentContext.brief } : {}),
          ...(agentContext?.note ? { note: agentContext.note } : {}),
          ...(startConfig ? { startConfig } : {}),
          ...(this.startLaunchThinking(startConfig, route?.model)
            ? { launchThinking: this.startLaunchThinking(startConfig, route?.model)! }
            : {}),
          ...(route ? { route } : {}),
          leadContext: context,
          ...(attachments?.length ? { leadAttachments: attachments } : {}),
        },
      }
      this.changeReceipt(create.key, { taskId: sessionId, payloadHash: create.payloadHash, kind: 'create' })
      this.tools.set(sessionId, { seq: 0, calls: new Map() })
      this.mark(sessionId)
      this.notify(sessionId)
      try {
        await this.flush()
      } catch (error) {
        delete this.state.tasks[sessionId]
        this.changeReceipt(create.key)
        this.tools.delete(sessionId)
        this.mark(sessionId)
        throw error
      }
      this.scheduleIdle(sessionId)
      return { sessionId }
    }
    create.authorizeConsultation?.()
    const run = this.reserve(sessionId, 1, context, create.userText)
    if (create.firstStartGuard) run.needsToolGateway = true
    if (create.turnGuide) run.turnGuide = create.turnGuide
    if (create.authorizeConsultation) {
      run.authorizeConsultation = create.authorizeConsultation
      run.recordConsultationGuard = create.recordConsultationGuard
    }
    run.attachments = attachments
    const at = isoTime(run.clock.startedAt)
    run.userMessageId = randomUUID()
    this.state.tasks[sessionId] = {
      summary: {
        id: sessionId,
        title: create.title ?? (promptTitle(prompt) || attachments?.[0]?.name || '附件').slice(0, 80),
        status: 'running',
        updatedAt: at,
        createdAt: at,
        cwd,
        mode: 'agent',
        ...(scope
          ? { workspaceId: scope.workspaceId, folders: scope.folders.map(({ id, path }) => ({ id, path })), folderAccess: 'all' as const }
          : {}),
        runId: run.id,
        ...(agentContext?.agent ? { agent: agentContext.agent } : {}),
        ...(agentContext && !agentContext.agent ? { agentPrivate: true as const } : {}),
        ...(route ? { modelRoute: routeSummary(route) } : {}),
      },
      messages: [
        {
          id: run.userMessageId,
          role: 'user',
          text: prompt,
          turnId: run.id,
          requestId: create.requestId,
          ...(create.personalChatInput ? { personalChatInput: create.personalChatInput } : {}),
          createdAt: at,
          ...(attachments?.length ? { attachments } : {}),
          ...(fileRefs.length ? { fileRefs } : {}),
        },
      ],
      revision: 1,
      acp: {
        cwd,
        commandContext: create.commandContext,
        turnSeq: 1,
        ...(create.outsideContent ? { outsideRead: true as const } : {}),
        launchHash: launch.hash,
        definitionHash: launch.definitionHash,
        ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
        ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
        ...(scope?.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
        ...(agentContext?.skillBodies?.length ? { skills: true as const } : {}),
        ...(this.proposing(agentContext) ? { proposals: true as const } : {}),
        ...(create.workProposals ? { workProposals: true as const } : {}),
        ...(create.workProposals && create.teamMember ? { teamMember: true as const } : {}),
        ...(create.generativeUi ? { generativeUi: true as const } : {}),
        ...(create.pluginCreation ? { pluginCreation: true as const } : {}),
        // Whether or not it may propose: an unattended run also keeps Code's idle reclaim (`idleFor`).
        ...(agentContext?.unattended ? { unattended: true as const } : {}),
        ...(agentContext?.brief ? { brief: agentContext.brief } : {}),
        ...(agentContext?.note ? { note: agentContext.note } : {}),
        ...(startConfig ? { startConfig } : {}),
        ...(this.startLaunchThinking(startConfig, route?.model)
          ? { launchThinking: this.startLaunchThinking(startConfig, route?.model)! }
          : {}),
        ...(route ? { route } : {}),
        ...(fork ? { fork } : {}),
      },
    }
    this.changeReceipt(create.key, { taskId: sessionId, payloadHash: create.payloadHash, kind: 'create' })
    this.tools.set(sessionId, { seq: 1, calls: new Map() })
    this.mark(sessionId)
    this.notify(sessionId)
    try {
      await this.flush()
    } catch (error) {
      this.release(run)
      throw error
    }
    this.begin(run)
    return { sessionId }
  }

  /** A session recorded with no turn: its seed waits for the first message, so nothing is sent until the person sends. */
  private async recordSeeded(create: Parameters<AgentRuntime['record']>[0] & { seed: string }): Promise<{ sessionId: string }> {
    const { sessionId, cwd, launch, scope, agentContext, startConfig, route } = create
    if (create.beforeSeededStart) {
      await create.beforeSeededStart(sessionId)
      this.assertOpen()
    }
    const skills =
      this.takesMcpServers()
      && (agentContext?.skillBodies?.length || this.proposing(agentContext) || create.workProposals || create.generativeUi)
        ? skillsDirectory(this.options.dataDir, sessionId)
        : undefined
    const at = this.now()
    const task: AcpTask = {
      summary: {
        id: sessionId,
        title: create.title ?? (promptTitle(create.seed) || this.agent.name).slice(0, 80),
        status: 'idle',
        updatedAt: at,
        createdAt: at,
        cwd,
        mode: 'agent',
        ...(scope
          ? { workspaceId: scope.workspaceId, folders: scope.folders.map(({ id, path }) => ({ id, path })), folderAccess: 'all' as const }
          : {}),
        ...(agentContext?.agent ? { agent: agentContext.agent } : {}),
        ...(agentContext && !agentContext.agent ? { agentPrivate: true as const } : {}),
        ...(route ? { modelRoute: routeSummary(route) } : {}),
      },
      messages: [],
      revision: 1,
      acp: {
        cwd,
        commandContext: create.commandContext,
        turnSeq: 0,
        launchHash: launch.hash,
        definitionHash: launch.definitionHash,
        ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
        ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
        ...(scope?.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
        ...(agentContext?.skillBodies?.length ? { skills: true as const } : {}),
        ...(this.proposing(agentContext) ? { proposals: true as const } : {}),
        ...(create.workProposals ? { workProposals: true as const } : {}),
        ...(create.workProposals && create.teamMember ? { teamMember: true as const } : {}),
        ...(create.generativeUi ? { generativeUi: true as const } : {}),
        // Whether or not it may propose: an unattended run also keeps Code's idle reclaim (`idleFor`).
        ...(agentContext?.unattended ? { unattended: true as const } : {}),
        ...(agentContext?.brief ? { brief: agentContext.brief } : {}),
        ...(agentContext?.note ? { note: agentContext.note } : {}),
        ...(startConfig ? { startConfig } : {}),
        ...(this.startLaunchThinking(startConfig, route?.model)
          ? { launchThinking: this.startLaunchThinking(startConfig, route?.model)! }
          : {}),
        ...(route ? { route } : {}),
        seed: create.seed,
      },
    }
    try {
      if (skills) {
        await writeSessionSkills(skills, agentContext?.skillBodies ?? [])
        this.assertOpen()
      }
      await this.commitImport(task, create)
    } catch (error) {
      if (skills) await removeSessionSkills(skills).catch(() => {})
      throw error
    }
    // A process started to learn whether it takes the folders is let go while the session waits.
    this.scheduleIdle(sessionId)
    return { sessionId }
  }

  /** Both kinds of import first become visible with a durable session. */
  private async commitImport(task: AcpTask, create?: { key: string; payloadHash: string }): Promise<void> {
    const id = task.summary.id
    this.unpublishedImports.add(id)
    this.state.tasks[id] = task
    if (create) this.changeReceipt(create.key, { taskId: id, payloadHash: create.payloadHash, kind: 'create' })
    this.mark(id)
    try {
      await this.flush(id)
    } catch (error) {
      delete this.state.tasks[id]
      if (create) this.changeReceipt(create.key)
      this.mark(id)
      throw error
    } finally {
      this.unpublishedImports.delete(id)
    }
    this.tools.set(id, { seq: 0, calls: new Map() })
    this.notify(id)
  }

  async prompt(sessionId: string, prompt: string, requestId: string, options: PromptOptions = {}): Promise<void> {
    await this.ready()
    assertPrompt(prompt, requestId, options.attachments)
    this.assertNoModeCommand(prompt)
    const userText = harnessPromptSource({ method: 'prompt', sessionId, requestId }, prompt)
    const key = digest(['prompt', sessionId, requestId])
    const attachments = checkedAttachments(options.attachments)
    const fileRefs = options.fileRefs ?? []
    const fresh = options.freshContext === true
    // The new context joins the hash only when asked, so receipts written before it existed still match.
    const payloadHash = digest(
      attachments.length || fileRefs.length || fresh || options.teamRequest || options.consultation || options.turnGuide
        ? {
            prompt,
            ...(options.consultation ? { consultation: true } : {}),
            ...(options.model ? { model: options.model } : {}),
            ...(attachments.length ? { attachments } : {}),
            ...(fileRefs.length ? { fileRefs } : {}),
            ...(fresh ? { freshContext: true } : {}),
            ...(options.teamRequest ? { teamRequest: true } : {}),
            ...(options.turnGuide ? { turnGuide: digest(options.turnGuide) } : {}),
          }
        : options.model
          ? { prompt, model: options.model }
          : prompt,
    )
    const repeated = (): Promise<void> | undefined => {
      // Only an explicit prompt-required answer lets a steer with this ID become a new turn.
      const steered = this.state.receipts[digest(['steer', sessionId, requestId])]?.steer
      if (steered === 'sending') throw steerUnknown()
      if (steered === 'injected') throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
      const receipt = this.state.receipts[key]
      if (receipt) {
        if (receipt.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
        return this.flush(sessionId)
      }
      const pending = this.inflight.get(key)
      if (pending) {
        if (pending.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
        return pending.promise
      }
      return undefined
    }
    let answered = repeated()
    if (!answered) {
      const task = this.task(sessionId)
      this.assertUsable(task)
      await this.assertWorkspace(task)
      await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
      this.assertOpen()
      answered = repeated()
    }
    if (answered) return answered
    const task = this.task(sessionId)
    if (this.runs.has(sessionId) || task.summary.status === 'running' || task.summary.status === 'waiting-approval') {
      throw new AppError(409, 'task-running', '任务仍在运行，请等待完成或先取消')
    }
    this.assertNotChecking(sessionId)
    if (
      options.consultation
      && (!this.canReceiveConsultation(sessionId)
        || !options.authorizeConsultation
        || !options.recordConsultationGuard
        || attachments.length
        || fileRefs.length
        || fresh)
    )
      throw this.consultationRefusal()
    let context: string
    try {
      context = fileMentionContext(prompt, fileRefs, task.summary.folders ?? [{ id: 'default', path: task.acp.cwd }])
    } catch {
      throw new AppError(400, 'file-reference-invalid', '文件引用无效。')
    }
    // A seeded session's first message carries its seed: sending it is what sends the seed.
    const seed = fresh ? '' : (task.acp.seed ?? '')
    const seedFrom = seed ? task.acp.seedFrom : undefined
    const waitingLead = fresh ? undefined : task.acp.leadContext
    const leadAttachments = fresh ? undefined : task.acp.leadAttachments
    context = seed + (waitingLead ? `用户开始团队时的总任务：\n${waitingLead}\n\n` : '') + context
    options.authorizeConsultation?.()
    const run = this.reserve(sessionId, task.acp.turnSeq + 1, context, userText)
    if (options.turnGuide) run.turnGuide = options.turnGuide
    run.authorizeConsultation = options.authorizeConsultation
    if (options.consultation) run.recordConsultationGuard = options.recordConsultationGuard
    run.attachments = leadAttachments?.length ? [...leadAttachments, ...attachments] : attachments
    // Shown as starting from now on (`preparing`), while the process starts.
    this.notify(sessionId)
    const promise = (async () => {
      try {
        if (fresh) {
          // A bind already under way (a setting changed a moment ago) would put the old session back once it finished.
          for (let binding = this.attaching.get(sessionId); binding; binding = this.attaching.get(sessionId))
            await binding.promise.catch(() => {})
          const current = this.task(sessionId)
          this.clearContext(current)
          // Both runners bind one native session per process. A fresh context needs a fresh process.
          const oldLive = this.lives.get(sessionId)
          const wire = this.selection.profile?.wire
          if (oldLive && (wire === 'codex' || wire === 'cursor')) await oldLive.wire.stop('stop', this.limits.stopGraceMs)
          const agent = options.agentContext?.agent
          if (agent && agent.customAgentId === current.summary.agent?.customAgentId && options.agentContext?.brief)
            current.acp.brief = options.agentContext.brief
        }
        if (options.generativeUi && !options.consultation) await this.enableGenerativeUi(sessionId)
        // The digest as it stands now; a turn sends it only when it differs from the last one this context carried.
        const owner = options.agentContext?.agent
        if (owner && owner.customAgentId === this.state.tasks[sessionId]?.summary.agent?.customAgentId && options.agentContext?.note)
          this.task(sessionId).acp.note = options.agentContext.note
        // Reattach and confirm the mode before recording, so a refused turn leaves no side effects. A stop meanwhile is no
        // refusal: the prompt is recorded as sent and stopped before it reached the agent, as a new session's is.
        await this.attach(sessionId).catch((error: unknown) => {
          if (!run.cancelRequested || this.closed || !(error instanceof AppError && error.code === 'cancelled-before-send')) throw error
        })
        this.assertOpen()
        const current = this.task(sessionId)
        this.assertUsable(current)
        current.acp.turnSeq = run.seq
        run.userMessageId = randomUUID()
        const freshContext = current.acp.contextCleared === true
        delete current.acp.contextCleared
        delete current.acp.seed
        delete current.acp.seedFrom
        delete current.acp.leadContext
        delete current.acp.leadAttachments
        // With the turn's own record: nothing between can clear it, and it marks no other turn.
        if (options.outsideContent) current.acp.outsideRead = true
        // Each turn owns its own checklist: preserve any legacy session-only plan on the prior turn, then clear `task.plan`.
        this.preserveLegacyPlan(current)
        delete current.plan
        current.messages.push({
          id: run.userMessageId,
          role: 'user',
          text: seed + prompt,
          ...(freshContext ? { freshContext: true as const } : {}),
          ...(seedFrom !== undefined ? { accountSeed: { from: seedFrom, prefixLength: seed.length } } : {}),
          ...(options.teamRequest ? { teamRequest: true } : {}),
          turnId: run.id,
          requestId,
          ...(options.personalChatInput ? { personalChatInput: options.personalChatInput } : {}),
          ...(options.queuedAt ? { queuedAt: options.queuedAt } : {}),
          ...(fileRefs.length ? { fileRefs } : {}),
          createdAt: isoTime(run.clock.startedAt),
          ...(attachments.length ? { attachments } : {}),
        })
        let count = 0
        const expired = current.messages.findLastIndex(
          message => message.role === 'user' && !message.steered && ++count > CONTEXT_WINDOW_HISTORY_LIMIT,
        )
        if (current.messages[expired]?.turn?.contextWindow?.breakdown) {
          const row = editableRow(current.messages, expired)
          const { breakdown: _breakdown, ...window } = row.turn!.contextWindow!
          row.turn = { ...row.turn, contextWindow: window }
        }
        current.summary.status = 'running'
        current.summary.runId = run.id
        delete current.summary.runOutcome
        delete current.summary.runEnd
        this.touch(current)
        this.changeReceipt(key, { taskId: sessionId, payloadHash, kind: 'prompt' })
        this.tools.set(sessionId, { seq: run.seq, calls: new Map(), ...this.leftTools(sessionId, run.seq) })
        this.stray.delete(sessionId)
        this.plansById.delete(sessionId)
        this.mark(sessionId, { keepCaches: true })
        this.notify(sessionId)
        await this.flush(sessionId)
      } catch (error) {
        this.release(run)
        this.notify(sessionId)
        throw run.userMessageId === undefined ? notAccepted(error) : error
      }
      this.begin(run)
    })().finally(() => this.inflight.delete(key))
    this.inflight.set(key, { payloadHash, promise })
    return promise
  }

  /**
   * What the session's agent reads of its team, beside its server, as the Host has it now: a lead's roster while its
   * agent may send work, a member's view while its team is at work; removed otherwise.
   */
  async teamChanged(sessionId: string): Promise<void> {
    const task = this.state.tasks[sessionId]
    if (!task?.acp.workProposals || !this.teamTools()) return
    await writeTeamRoster(
      skillsDirectory(this.options.dataDir, sessionId),
      this.options.teamRoster?.(sessionId),
      this.options.teamMember?.(sessionId),
    )
  }

  /** Whether the Host gives sessions with the board's channel the team tools: a lead's, a member's, or both. */
  private teamTools(): boolean {
    return (
      (this.options.teamRoster !== undefined && this.options.dispatchTeam !== undefined)
      || (this.options.teamMember !== undefined && this.options.noteTeam !== undefined)
    )
  }

  async markOutsideContent(sessionId: string, origin: MessageOrigin = 'mcp-prompt'): Promise<void> {
    await this.ready()
    const task = this.task(sessionId)
    const turn = isActive(task.summary) ? this.runs.get(sessionId)?.userMessageId : undefined
    const index = turn ? task.messages.findIndex(item => item.id === turn && item.role === 'user') : -1
    const message = task.messages[index]
    const lookup = origin === 'personal-chat-history' || origin === 'project-session-lookup'
    // Keep an MCP prompt's label, and any existing label when reading the chat or the project list.
    const markMessage = message && message.origin !== 'mcp-prompt' && message.origin !== origin && (!lookup || !message.origin)
    if (!task.acp.outsideRead || markMessage) {
      task.acp.outsideRead = true
      if (markMessage) editableRow(task.messages, index).origin = origin
      this.touch(task)
      this.mark(task.summary.id)
      this.notify(sessionId)
    }
    // An earlier call can have changed the in-memory mark while its first write is still pending.
    await this.flush(sessionId)
  }

  async cancel(sessionId: string, options: CancelOptions = {}): Promise<boolean> {
    await this.ready()
    const task = this.task(sessionId)
    const run = this.runs.get(sessionId)
    if (!run) {
      // Subagents that went on after the turn: their open requests are what stopping can still answer.
      const asked = [...this.permissions.values()].filter(permission => permission.taskId === sessionId && permission.statusAfter)
      if (!asked.length || (options.runId !== undefined && task.summary.runId !== options.runId)) return false
      for (const permission of asked) this.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
      await this.flush(sessionId).catch(() => {})
      if (this.storageFailure) throw new AppError(503, 'storage-unavailable', '执行已停止，但取消状态未能持久化')
      return true
    }
    // Checked before anything awaits, so a turn that starts after this point is never the one cancelled.
    if (options.runId !== undefined && run.id !== options.runId) return false
    const hostStopping = options.reason === 'host-stopping'
    if (hostStopping && !run.cancelRequested) run.hostStopped = true
    this.requestCancel(run, !hostStopping)
    // Acknowledged only once the agent settled the turn, or its process was stopped.
    await run.done
    if (this.storageFailure) throw new AppError(503, 'storage-unavailable', '执行已停止，但取消状态未能持久化')
    return true
  }

  /**
   * Stops one subagent that said it can be stopped alone (ACP subagents draft: `session/cancel` with its session), while it
   * works; the session's turn goes on. Its own open requests are answered as cancelled, as a stop of the session answers
   * the session's. Its row says it is stopping until it reports how it ended: a stop sent is not a stop that took effect.
   */
  async cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
    await this.ready()
    const task = this.task(sessionId)
    const live = this.lives.get(sessionId)
    if (!live || live.wire.stopping || this.closed) return false
    const child = [...live.children.values()].find(item => item.taskId === sessionId && item.messageId === subagentId)
    if (!child) return false
    if (child.stopping) return true
    const status = this.childRow(task, child)?.subagent?.status
    if (!child.cancellable || (status !== 'running' && status !== 'waiting')) return false
    child.stopping = true
    live.wire.notify('session/cancel', { sessionId: child.acpSessionId })
    for (const permission of [...this.permissions.values()])
      if (permission.child === child) this.closePermission(permission, CANCELLED_OUTCOME, { ...this.unanswered(), subagentStopped: true })
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(sessionId)
    return true
  }

  /** Compact key describing live subagent stoppability for `sessionId`, so unchanged rows are shown as they were. */
  private stopsKey(sessionId: string): string {
    const live = this.lives.get(sessionId)
    if (!live || live.wire.stopping || !live.children.size) return ''
    let key = ''
    for (const child of live.children.values()) {
      if (child.taskId !== sessionId || !child.messageId || (!child.cancellable && !child.stopping)) continue
      key += `${child.messageId}:${child.stopping ? 's' : 'c'}|`
    }
    return key
  }

  /**
   * The rows with what only this process knows of its subagents, never stored: which can be stopped alone now, and which
   * are being stopped. A row that says so is a copy, the same one for as long as the stored row and what it says stay.
   */
  private withStops(task: AcpTask, rows: readonly StoredRow[], stopsKey: string, earlier?: readonly StoredRow[]): readonly StoredRow[] {
    const shown = rows.slice()
    for (const child of this.lives.get(task.summary.id)?.children.values() ?? []) {
      if (child.taskId !== task.summary.id || (!child.cancellable && !child.stopping)) continue
      const index = this.topChildIndex(task, child)
      if (index !== undefined && rows[index]) shown[index] = this.withRowStops(task.summary.id, rows[index], stopsKey)
    }
    return frozenRows(shown, earlier)
  }

  private withRowStops(sessionId: string, stored: StoredRow, stopsKey: string): StoredRow {
    if (!stopsKey) return stored
    const known = this.markedRows.get(stored)
    if (known?.stopsKey === stopsKey) return known.row
    const children = new Map<string, Child>()
    for (const child of this.lives.get(sessionId)?.children.values() ?? [])
      if (child.taskId === sessionId && child.messageId && (child.cancellable || child.stopping)) children.set(child.messageId, child)
    const marked = (row: StoredRow): StoredRow => {
      const { subagent } = row
      if (!subagent) return row
      const child = children.get(row.id)
      const mark = child?.stopping
        ? { stopping: true as const }
        : child && (subagent.status === 'running' || subagent.status === 'waiting')
          ? { stoppable: true as const }
          : undefined
      const steps = subagent.steps.map(marked)
      const nested = steps.some((step, index) => step !== subagent.steps[index])
      return mark || nested ? { ...row, subagent: { ...subagent, ...(nested ? { steps } : {}), ...mark } } : row
    }
    const next = marked(stored)
    if (next === stored) return stored
    const row = known && isDeepStrictEqual(next, known.row) ? known.row : deepFreeze(next)
    this.markedRows.set(stored, { stopsKey, row })
    return row
  }

  /**
   * Text added to the running turn, never a turn of its own: `idleBehavior: "promptRequired"` keeps an agent from starting
   * one, so completion and failure stay with the turn the prompt began. The receipt is written before the request, so a
   * retry after a lost answer is refused instead of sending the text twice; the agent mints its own message for each
   * request and cannot tell a resend from a new one.
   */
  steerQueued(sessionId: string, prompt: string, requestId: string, options: QueuedSteerOptions): Promise<SteerOutcome> {
    return this.steerWithAttachments(sessionId, prompt, requestId, [], options)
  }

  steer(sessionId: string, prompt: string, requestId: string, options?: SteerOptions): Promise<SteerOutcome> {
    return this.steerWithAttachments(sessionId, prompt, requestId, [], options)
  }

  async steerWithAttachments(
    sessionId: string,
    prompt: string,
    requestId: string,
    refs: AttachmentRef[],
    options?: QueuedSteerOptions | SteerOptions,
  ): Promise<SteerOutcome> {
    await this.ready()
    const attachments = checkedAttachments(refs)
    assertPrompt(prompt, requestId, attachments)
    this.assertNoModeCommand(prompt)
    const userText = harnessPromptSource({ method: 'steer', sessionId, requestId }, prompt)
    const key = digest(['steer', sessionId, requestId])
    const input = attachments.length ? { prompt, attachments } : prompt
    const queued = options && 'runId' in options ? options : undefined
    // Metadata may come back from storage in a different key order. Old text-only receipts hash the same JSON.
    const payloadHash = sha256Hex(canonicalJson(queued ? [input, queued.runId, queued.queuedAt] : input))
    const receipt = this.state.receipts[key]
    const pending = this.steering.get(key)
    if (receipt || pending) {
      if ((receipt ?? pending)!.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
      if (pending) return pending.promise
      if (receipt!.steer === 'injected' || receipt!.steer === 'prompt-required') {
        await this.flush(sessionId)
        if (receipt.steer === 'injected') {
          const row = this.task(sessionId).messages.findLast(item => item.steered && item.requestId === requestId)
          if (row?.steerDelivery === 'not-delivered')
            throw new AppError(409, 'steer-failed', '这条追加已被撤回或拒绝。若仍需要，请重新发送。')
          if (row?.steerDelivery === 'unknown') throw steerUnknown()
        }
        return receipt!.steer
      }
      throw steerUnknown()
    }
    const promptKey = digest(['prompt', sessionId, requestId])
    if (this.state.receipts[promptKey] || this.inflight.has(promptKey))
      throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
    const task = this.task(sessionId)
    this.assertUsable(task)
    this.assertNotChecking(sessionId)
    const run = this.runs.get(sessionId)
    if (
      !run
      || !this.steerable(run)
      || (attachments.length && !run.live?.capabilities.steerAttachments)
      || (queued && run.id !== queued.runId)
    ) {
      // The caller now sends or queues the text as a turn; a retry must get that answer, not steer it into the turn.
      this.changeReceipt(key, { taskId: sessionId, payloadHash, kind: 'steer', steer: 'prompt-required' })
      this.markWrite()
      await this.flush(sessionId)
      return 'prompt-required'
    }
    const promise = this.steerOnce(run, key, payloadHash, prompt, requestId, attachments, userText, options).finally(() =>
      this.steering.delete(key),
    )
    this.steering.set(key, { payloadHash, promise })
    return promise
  }

  private waitingForAnswer(run: Run): boolean {
    for (const ask of run.asking ?? []) if (!ask.nonBlocking) return true
    return false
  }

  private hasOpenInteraction(run: Run): boolean {
    if (this.waitingForAnswer(run)) return true
    for (const permission of this.permissions.values()) {
      if (permission.taskId === run.taskId && !permission.claimed) return true
    }
    return false
  }

  private steerable(run: Run): boolean {
    return (
      run.sent
      && !run.authorizeConsultation
      && !run.cancelRequested
      && run.live?.initialized === true
      && run.live.capabilities.steer
      && !!run.acpSessionId
      && (!this.selection.profile?.promptSteer || (!run.promptTurn?.settled && !run.reactivePhase && !this.hasOpenInteraction(run)))
    )
  }

  private inputBlocks(run: Run, live: Live, prompt: string, attachments: AttachmentRef[]): Promise<unknown[]> {
    const task = this.state.tasks[run.taskId]
    const routed = task && this.routedCapabilities(task, live)
    return promptBlocks(
      prompt,
      attachments,
      { ...live.capabilities, images: live.capabilities.images && routed?.vision !== false },
      this.options.readAttachment,
      this.options.attachmentPath
        && (ref => {
          if (run.cancelRequested) throw cancelledBeforeSend()
          const controller = (run.attachmentController ??= new AbortController())
          return this.options.attachmentPath!(ref, run.taskId, controller.signal)
        }),
    )
  }

  private async steerOnce(
    run: Run,
    key: string,
    payloadHash: string,
    prompt: string,
    requestId: string,
    attachments: AttachmentRef[],
    userText?: string,
    options?: QueuedSteerOptions | SteerOptions,
  ): Promise<SteerOutcome> {
    const live = run.live!
    const queued = options && 'runId' in options ? options : undefined
    this.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'sending' })
    this.markWrite()
    await this.flush(run.taskId)
    let blocks: unknown[] | undefined
    try {
      blocks = await this.inputBlocks(run, live, prompt, attachments).catch((error: unknown) => {
        // A cancelled copy missed the turn, just like one that finished after the turn ended.
        if (run.cancelRequested && error instanceof AppError && error.code === 'cancelled-before-send') return undefined
        throw error
      })
      await options?.authorize?.()
      this.assertNotChecking(run.taskId)
    } catch (error) {
      this.changeReceipt(key)
      this.markWrite()
      await this.flush(run.taskId)
      throw error
    }
    // Writing the receipt and rechecking the devices may outlast the turn the person saw.
    if (!blocks || this.runs.get(run.taskId) !== run || !this.steerable(run)) {
      this.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'prompt-required' })
      this.markWrite()
      await this.flush(run.taskId)
      return 'prompt-required'
    }
    let outcome = 'unknown'
    let added = false
    const steersSinceOutput = (run.steersSinceOutput ??= new Set())
    steersSinceOutput.add(requestId)
    const finishAuthority = options?.beforeSteer?.(run.id)
    const messageId = randomUUID()
    let rowIndex = -1
    let delivery: Message['steerDelivery']
    const steerDelivery = (status: NonNullable<Message['steerDelivery']>) => {
      if (delivery !== undefined && delivery !== 'pending') return
      delivery = status
      // For wires reporting a native receipt, later output from a different step is not evidence of consumption.
      steersSinceOutput.delete(requestId)
      if (!added || this.runs.get(run.taskId) !== run) return
      const task = this.state.tasks[run.taskId]
      if (!task) return
      if (task.messages[rowIndex]?.id !== messageId) return
      task.messages[rowIndex] = { ...task.messages[rowIndex], steerDelivery: status }
      this.touch(task, 'soon', { staticUnchanged: true })
      this.mark(task.summary.id, { keepCaches: true })
      this.notify(task.summary.id)
    }
    // The agent may stream its reply to the text right behind its answer, in the same read: the turn splits before it.
    const add = (result: unknown): void => {
      if (added || steerResult.safeParse(result).data?.outcome !== 'injected') return
      added = true
      finishAuthority?.(true)
      const task = this.state.tasks[run.taskId]
      if (!task) return
      const active = this.runs.get(run.taskId) === run
      if (active && run.segment) this.settleSegment(run, task, 'completed')
      if (!active && delivery === 'pending') delivery = 'unknown'
      rowIndex = task.messages.length
      task.messages.push({
        id: messageId,
        role: 'user',
        text: prompt,
        requestId,
        steered: true,
        ...(delivery ? { steerDelivery: delivery } : {}),
        ...(attachments.length ? { attachments } : {}),
        createdAt: this.now(),
        ...(queued ? { queuedAt: queued.queuedAt } : {}),
      })
      this.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'injected' })
      this.touch(task, 'soon', { staticUnchanged: true })
      this.mark(task.summary.id, { keepCaches: true })
    }
    // A refusal known only after the answer timed out: nothing reached the turn, so the same request may send it again.
    const refused = (): void => {
      if (added || this.state.receipts[key]?.steer !== 'sending') return
      this.changeReceipt(key)
      steersSinceOutput.delete(requestId)
      this.markWrite()
      void this.flush(run.taskId).catch(() => {})
    }
    try {
      if (attachments.length) {
        run.sensitiveOutput = true
        this.attachmentsReach(live)
      }
      const timeoutMs = Math.min(this.limits.requestTimeoutMs, STEER_TIMEOUT_MS)
      const result = this.selection.profile?.promptSteer
        ? await this.steerPromptTurn(run, live, blocks, timeoutMs, add, refused, userText)
        : await live.wire.request(
            STEER_METHOD,
            {
              sessionId: run.acpSessionId,
              prompt: blocks,
              _meta: { steering: { idleBehavior: 'promptRequired' } },
            },
            timeoutMs,
            undefined,
            add,
            { userText, steerDelivery },
          )
      const answer = steerResult.safeParse(result)
      outcome = answer.success ? answer.data.outcome : 'unknown'
      if (outcome === 'injected') add(result)
    } catch (error) {
      // No answer, or the process went away: the agent may have taken it. The receipt stays `sending`.
      if (error instanceof RequestTimeout || error instanceof ConnectionClosed || error instanceof ConnectionStopping) throw steerUnknown()
      outcome = 'failed'
      this.limits.log(
        run.sensitiveOutput || run.attachments?.length
          ? `${this.agent.name} 没有接受追加，含附件的错误输出未写入日志。`
          : `${this.agent.name} 没有接受追加：${clip(this.redact(message(error)), 300)}`,
      )
    } finally {
      finishAuthority?.(added || outcome === 'unknown')
    }
    if (outcome === 'unknown') throw steerUnknown()
    if (outcome !== 'injected') {
      steersSinceOutput.delete(requestId)
      if (outcome === 'promptRequired')
        this.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'prompt-required' })
      else this.changeReceipt(key)
    }
    this.markWrite()
    await this.flush(run.taskId)
    this.notify(run.taskId)
    if (outcome === 'injected') return 'injected'
    if (outcome === 'promptRequired') return 'prompt-required'
    throw new AppError(409, 'steer-failed', `${this.accountName(live.account)} 没有接受这条追加，内容没有发出；可以等本轮结束后再发送`)
  }

  approvals(): Approval[] {
    return [...this.permissions.values()].filter(item => !item.claimed).map(item => structuredClone(item.approval))
  }

  async decide(approvalId: string, decision: 'allow' | 'reject', options: DecideOptions = {}): Promise<boolean> {
    if (decision !== 'allow' && decision !== 'reject') throw new AppError(400, 'invalid-decision', '无效的审批决定')
    const permission = this.permissions.get(approvalId)
    if (!permission || permission.claimed || this.closed) return false
    const option = this.chooseOption(permission, decision, options.optionId)
    let note: string | undefined
    if (options.note !== undefined && this.selection.profile?.wire === 'claude') {
      if (decision !== 'reject') throw new AppError(400, 'invalid-note', '只有拒绝时可以附上说明')
      const checked = rejectionNote(options.note)
      if (checked === null) throw new AppError(400, 'invalid-note', '说明最多 500 个字，不能包含控制字符、不可见字符或改变文字方向的字符')
      note = checked
    }
    const via = options.via === 'this-mac' || options.via === 'other-device' ? options.via : undefined
    if (option && decision === 'allow' && !permission.child) this.answerMovesMode(permission, option.optionId)
    // Claim synchronously. Only the direct SDK's denial can carry text, never an ACP reply or a stored decision.
    this.closePermission(permission, option ? selected(option.optionId, note) : CANCELLED_OUTCOME, {
      outcome: decision === 'allow' ? 'allowed' : 'rejected',
      at: this.now(),
      ...(via ? { via } : {}),
    })
    return true
  }

  /**
   * An answer that switches the harness's mode is the person choosing that mode: it becomes the session's expected mode
   * before the answer reaches the harness, so the switch it reports next is not taken as the agent widening its own.
   */
  /** Whether `optionId` may answer a plan with 「按计划执行」 (`HarnessProfile.planAnswers`). */
  private planAnswer(optionId: string, kind: string | undefined): boolean {
    if (!this.selection.profile?.planAnswers?.includes(optionId)) return false
    const mode = this.profile?.modeAnswers?.find(
      entry => entry.optionId === optionId && (entry.toolKind === undefined || entry.toolKind === kind),
    )?.mode
    return mode === undefined || classifyMode(this.profile, this.profile?.expectedMode, mode) !== 'wider'
  }

  private answerMovesMode(permission: Permission, optionId: string): void {
    const kind = permission.tool.kind
    const mode = this.profile?.modeAnswers?.find(
      entry => entry.optionId === optionId && (entry.toolKind === undefined || entry.toolKind === kind),
    )?.mode
    const task = this.state.tasks[permission.taskId]
    if (!mode || !task || task.acp.drift || !this.profile?.modeLadder?.includes(mode)) return
    if (this.expectedMode(task) === mode) return
    task.acp.expectedMode = mode
    this.touch(task)
    this.mark(task.summary.id)
  }

  subscribe(listener: (sessionId?: string) => void): () => void {
    return this.notifications.subscribe(listener)
  }

  /**
   * `original`: the session was brought in from the harness's own record, and the person chose to delete that record
   * too; the Host audited the choice before asking. Otherwise an imported session's original stays.
   */
  async remove(sessionId: string, options: { original?: boolean } = {}): Promise<void> {
    await this.ready()
    // A move to another route settles first (done or put back), so that nothing writes to a removed session.
    for (let move = this.routeChanges.get(sessionId); move; move = this.routeChanges.get(sessionId)) await move.done
    const task = this.task(sessionId)
    if (
      this.runs.has(sessionId)
      || this.attaching.has(sessionId)
      || task.summary.status === 'running'
      || task.summary.status === 'waiting-approval'
    ) {
      throw new AppError(409, 'task-running', '任务仍在运行，请等待完成或先取消')
    }
    const { acpSessionId, earlierSessionIds = [], cwd, deletable } = task.acp
    const recorded = structuredClone(task)
    this.fileTracking.dispose(sessionId)
    if (task.acp.skills || task.acp.proposals || task.acp.workProposals || task.acp.generativeUi)
      await removeSessionSkills(skillsDirectory(this.options.dataDir, sessionId))
    delete this.state.tasks[sessionId]
    this.terminalHandoffs.delete(sessionId)
    this.commandCache.forget(sessionId)
    this.extensionReports.forget(sessionId)
    for (const [key, receipt] of Object.entries(this.state.receipts)) {
      if (receipt.taskId !== sessionId) continue
      if (receipt.kind === 'create') this.changeReceipt(key, { ...receipt, deleted: true })
      else this.changeReceipt(key)
    }
    this.tools.delete(sessionId)
    this.stray.delete(sessionId)
    this.plansById.delete(sessionId)
    this.unconfirmed.delete(sessionId)
    this.configReports.delete(sessionId)
    this.settingsNotes.delete(sessionId)
    const compactionPrefix = `${sessionId}\0`
    for (const key of this.compactions.keys()) if (key.startsWith(compactionPrefix)) this.compactions.delete(key)
    this.rowSnapshots.delete(sessionId)
    this.detailStaticCache.delete(sessionId)
    this.messagesRevisions.delete(sessionId)
    this.staticRevisions.delete(sessionId)
    this.mark(sessionId)
    await this.flush()
    this.notify(sessionId)
    // A session brought in from the agent's own record stays the agent's unless the person chose otherwise: only those
    // Latch opened after it go. Newest first: a fork's history can refer to the session it came from, and the agent may
    // then refuse to delete that one.
    const original = options.original === true && this.deletesOriginal()
    const kept = original ? undefined : task.acp.imported?.agentSessionId
    const agentSessionIds = (acpSessionId === undefined ? earlierSessionIds : [...earlierSessionIds, acpSessionId])
      .filter(id => id !== kept)
      .toReversed()
    // Codex's own app-server deletes a thread with no thread open and no project read (`thread/delete`), so a process of
    // the current definition in a private empty folder does it, as 读取 and 接入 start one: for a session recorded before
    // the wire offered deletion, or whose project, launch or profile has changed since. A thread that Codex (another home,
    // say) does not know is not found, and nothing else can match its ID.
    const privately = this.selection.profile?.wire === 'codex'
    // Deletable as recorded at its start, or by the harness alone: Claude's direct wire deletes without starting
    // anything, and a harness with its own delete method (Grok's) deletes sessions recorded before Latch knew it, so
    // those are deleted too; a chosen original is asked of a process that says it can. One whose record lives in the
    // private home of its gateway route goes with that home: nothing is started for it.
    const profile = this.selection.profile
    const privateHome = task.acp.route !== undefined && profile?.gateway?.recordInPrivateHome === true
    this.forget(
      sessionId,
      agentSessionIds,
      cwd,
      !privateHome
        && (deletable === true
          || profile?.deleteMethod !== undefined
          || profile?.deleteCommand !== undefined
          || this.deletesWithoutStart()
          || (original && task.acp.imported !== undefined)),
      confirmedOf(recorded.acp),
      () => this.stillListed(recorded),
      privately,
      // Each native session is deleted in the store of the account it ran as.
      sessionId => (sessionId === acpSessionId ? recorded.acp.account : recorded.acp.sessionAccounts?.[sessionId]),
    )
  }

  /** The environment a Claude session of this definition gets, as far as where Claude keeps its store goes. */
  private claudeEnvironment(key: string, account?: AccountBindingRecord): Record<string, string> {
    const command = resolveCommand(this.agent.command) ?? this.agent.command
    return agentEnvironment({
      resolvedCommand: command,
      ...(this.profile ? { profile: this.profile } : {}),
      definitionEnv: this.agent.env,
      account: account ?? this.agent,
      sessionTmpDir: this.tmpDirFor(key),
    })
  }

  /** Claude's direct wire, allowed to read its store: it deletes a session's record in a reader process, not in `claude`. */
  private deletesWithoutStart(): boolean {
    return this.selection.profile?.wire === 'claude' && this.limits.claudeStore
  }

  /**
   * The mode this harness's own CLI is configured to start a session in `cwd` in, read from that CLI's own settings in a
   * reader process that starts no session. Undefined when Latch has no reader for this harness, the read fails or takes
   * too long, or what it says is no mode this computer would run: the start then keeps the strictest mode of the profile
   * that asks. Claude's own settings are the only ones read today (docs/HARNESSES.md#起始档).
   */
  async cliStartMode(cwd: string): Promise<{ mode: string; wider: boolean } | undefined> {
    if (!this.deletesWithoutStart() || !cwd.startsWith('/')) return undefined
    const store = new ClaudeStore(this.claudeEnvironment('start-mode'), CLI_START_MODE_TIMEOUT_MS)
    const settings = await store.settings(cwd).catch(() => undefined)
    return startModeOf(claudeStartMode(settings, this.profile), this.profile)
  }

  /** An imported session's original can be deleted with it, on request (`HistoryImportRule.deletes`). */
  deletesOriginal(): boolean {
    const rule = this.historyRule()
    return rule?.deletes === true && (this.selection.profile?.wire !== 'claude' || this.limits.claudeStore)
  }

  async classifyConfigChange(sessionId: string, configId: string, value: string): Promise<ConfigChangeClass> {
    await this.ready()
    const task = this.task(sessionId)
    const option = task.config?.find(item => item.id === configId)
    if (!option) throw new AppError(404, 'config-not-found', '该会话没有这个设置项')
    if (!this.isModeOption(task, option)) return 'neutral'
    return classifyMode(this.profile, this.expectedMode(task) ?? option.currentValue, value)
  }

  async setConfig(sessionId: string, configId: string, value: string, options: SetConfigOptions = {}): Promise<void> {
    // Whether the change request has left for the agent: a refusal before that certainly did not apply.
    const reach = { sent: false }
    let mode = false
    try {
      await this.ready()
      this.assertNotChecking(sessionId)
      const task = this.task(sessionId)
      const option = task.config?.find(item => item.id === configId)
      if (!option) throw new AppError(404, 'config-not-found', '该会话没有这个设置项')
      mode = this.isModeOption(task, option)
      if (mode) this.modeWrites.add(sessionId)
      await this.writeConfig(task, option, value, options, reach, mode)
    } catch (error) {
      if (!reach.sent) throw refusedConfig(error, 'not-sent')
      throw error
    } finally {
      if (mode) {
        this.modeWrites.delete(sessionId)
        this.scheduleIdle(sessionId)
      }
    }
  }

  private async writeConfig(
    task: AcpTask,
    option: SessionConfigOption,
    value: string,
    options: SetConfigOptions,
    reach: { sent: boolean },
    mode: boolean,
  ): Promise<void> {
    const sessionId = task.summary.id
    const configId = option.id
    if (options.account) return this.writeAccount(task, option, value, options, reach)
    const choice = option.category === 'model' && typeof value === 'string' ? parseModelChoice(value) : undefined
    if (choice) return this.writeRoute(task, option, choice, options, reach)
    if (typeof value !== 'string' || !(option.options.some(item => item.value === value) || this.isCustomModel(task, option, value)))
      throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    this.assertUsable(task)
    const checkThinking = () => {
      if (option.category === 'model' || option.category === 'thought_level')
        this.assertGatewayThinking(
          task,
          option.category === 'model' ? value : undefined,
          option.category === 'thought_level' ? value : undefined,
        )
    }
    checkThinking()
    await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
    this.assertNotChecking(sessionId, mode)
    options.authorize?.()
    if (mode && this.changesProcessMode(task, value)) {
      await this.assertWorkspace(task)
      this.assertNotChecking(sessionId, mode)
      return this.writeProcessMode(task, value, options, reach)
    }
    if (!mode && option.source === 'launch') {
      await this.assertWorkspace(task)
      this.assertNotChecking(sessionId)
      return this.writeLaunchThinking(task, option, value, options, reach)
    }
    if (option.currentValue === value) {
      // Keep a pending start choice that already asks for this same value (e.g., after a deferred account move or
      // detached change): only a different draft choice is dropped when the person picks what the option already shows.
      const pendingSame = task.acp.startConfig?.some(
        choice => (choice.configId === configId || (mode && choice.configId === LADDER_MODE)) && choice.value === value,
      )
      const replaced = pendingSame ? false : forgetStartChoice(task, configId, mode)
      const thinkingReplaced =
        option.category === 'thought_level' && task.acp.routeThinking !== undefined && task.acp.routeThinking !== value
      if (thinkingReplaced) task.acp.routeThinking = value
      if ((mode && task.acp.expectedMode !== value) || replaced || thinkingReplaced) {
        if (mode) task.acp.expectedMode = value
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(sessionId)
        await this.flush()
      }
      return
    }
    const run = this.runs.get(sessionId)
    if (run && !run.sent) throw new AppError(409, 'task-running', '会话正在启动，请稍后再修改设置')
    await this.assertWorkspace(task)
    // Preparation can yield to a config check; reserve the write only while its process is still free.
    this.assertNotChecking(sessionId, mode)
    this.enter(this.holds, sessionId)
    try {
      options.authorize?.()
      const live = this.lives.get(sessionId)
      const liveAttached =
        live?.initialized === true
        && !live.wire.stopping
        && task.acp.acpSessionId !== undefined
        && live.sessions.get(task.acp.acpSessionId) === sessionId
      if (
        !mode
        && !task.acp.route
        && option.source !== 'launch'
        && this.selection.profile?.accountSwitch === true
        && !liveAttached
        && !this.runs.has(sessionId)
        && !this.attaching.has(sessionId)
        && !this.spawning.has(sessionId)
        && !this.routeChanges.has(sessionId)
        && this.applyDetachedConfig(task, option, value)
      ) {
        reach.sent = true
        this.applyModel(task)
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(sessionId)
        await this.flush()
        return
      }
      // Before the session is opened, which would set the draft's choice for this option first, or refuse on it.
      await this.dropStartChoice(sessionId, configId, mode)
      options.authorize?.()
      const binding = await this.attach(sessionId)
      const legacy = this.legacySelector(task, option)
      const { method, params } =
        legacy && option.category !== 'model'
          ? { method: 'session/set_mode', params: { sessionId: binding.acpSessionId, modeId: value } }
          : this.configWrite(task, binding.acpSessionId, option, value)
      const apply = async (change?: ModeChange): Promise<void> => {
        let result: unknown
        options.authorize?.()
        checkThinking()
        reach.sent = true
        try {
          result = await binding.live.wire.request(method, params, this.limits.configTimeoutMs)
        } catch (error) {
          if (this.state.tasks[sessionId]?.acp.drift) throw permissionDrift()
          if (error instanceof RpcError && error.code === RPC.methodNotFound)
            throw refusedConfig(new AppError(501, 'not-supported', `${this.agent.name} 不支持修改该设置`), 'refused')
          const failure = this.publicError(error, binding.live)
          // Only an answer that refuses before acting is a refusal. Any other error may come after the agent took the
          // value (OpenCode 2.x records the selection before its server switches), so it stays unknown until 核对.
          if (error instanceof RpcError && (error.code === RPC.notFound || error.code === RPC.authRequired))
            throw refusedConfig(failure, 'refused')
          throw failure
        }
        const current = this.state.tasks[sessionId]
        if (!current) return
        const parsed = configUpdate.safeParse(result)
        if (!legacy && parsed.success) this.reportConfig(current, parsed.data.configOptions)
        else if (!mode) {
          const target = current.config?.find(item => item.id === configId)
          if (target) target.currentValue = value
        }
        if (mode && !current.acp.drift) current.acp.expectedMode = value
        if (
          option.category === 'thought_level'
          && current.acp.routeThinking !== undefined
          && current.config?.find(item => item.id === configId)?.currentValue === value
        )
          current.acp.routeThinking = value
        this.applyModel(current)
        this.touch(current)
        this.mark(current.summary.id)
        this.notify(sessionId)
        await this.flush()
        if (current.acp.drift) throw permissionDrift()
        // A legacy agent that has not reported yet is checked again before the next prompt. One that reports a mode
        // wider than the requested one did not take it, and a turn must not go on in the mode the owner moved away from.
        const answered = change?.reported === undefined ? 'neutral' : classifyMode(this.profile, value, change.reported)
        if (answered === 'wider') this.unverifiedChange(current, value)
      }
      if (!mode) await apply()
      else await this.changeMode(sessionId, [this.expectedMode(task) ?? this.modeOption(task)?.currentValue, value], apply)
    } finally {
      this.leave(this.holds, sessionId)
      this.scheduleIdle(sessionId)
    }
  }

  async readConfig(sessionId: string, configId: string, value: string): Promise<ConfigReading> {
    await this.ready()
    const task = this.task(sessionId)
    const choice = parseModelChoice(value)
    const chosen = choice && task.config?.find(option => option.id === configId && option.category === 'model')
    if (choice && chosen) return this.readRoute(task, chosen, choice)
    // The private file records what Latch configured. It cannot prove the effective value of the agent's own overrides.
    if (task.config?.find(option => option.id === configId)?.source === 'launch') return { kind: 'unread' }
    // Opened again, the session would report the agent's defaults: neither the value asked for nor the one before it.
    if (
      this.selection.profile?.resumeResetsOptions
      && task.config?.some(option => option.id === configId && !this.isModeOption(task, option))
    )
      return { kind: 'unread' }
    if (
      this.selection.profile?.processMode?.unread
      && task.config?.some(option => option.id === configId && this.isModeOption(task, option))
      && this.changesProcessMode(task, value)
    )
      return { kind: 'unread' }
    const busy = (): ConfigReading | undefined => {
      const current = this.state.tasks[sessionId]
      if (!current || this.checking.has(sessionId) || this.busy(sessionId) || this.openApprovals(sessionId).length)
        return { kind: 'busy', reason: 'running' }
      if (current.summary.status === 'running' || current.summary.status === 'waiting-approval') return { kind: 'busy', reason: 'running' }
      // A subagent that went on after its turn would end with the process.
      if (hasUnsettledChildren(this.lives.get(sessionId), sessionId)) return { kind: 'busy', reason: 'subagents' }
      return undefined
    }
    const refused = busy()
    if (refused) return refused
    if (!task.acp.acpSessionId) return { kind: 'unread' }
    this.checking.add(sessionId)
    try {
      this.assertUsable(task)
      await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
      // Again after the wait, in the same step as the stop: a turn reserved meanwhile keeps its process.
      this.checking.delete(sessionId)
      const late = busy()
      this.checking.add(sessionId)
      if (late) return late
      const live = this.lives.get(sessionId)
      if (live) {
        if (live.initialized && !live.capabilities.resume && !live.capabilities.load) return { kind: 'unread' }
        // The process an unanswered change went to ends first: that change can no longer land after this reading, and
        // the next process reports what the session really runs on when it opens the session again.
        await live.wire.stop('stop', this.limits.stopGraceMs)
      }
      const before = this.configReports.get(sessionId) ?? 0
      await this.attach(sessionId)
      if ((this.configReports.get(sessionId) ?? 0) === before) return { kind: 'unread' }
      const current = this.state.tasks[sessionId]
      const option = current?.config?.find(item => item.id === configId)
      if (!current || !option || (this.isModeOption(current, option) && this.unconfirmed.has(sessionId))) return { kind: 'unread' }
      if (this.isModeOption(current, option) && this.changesProcessMode(current, option.currentValue))
        await this.rememberProcessMode(current, option.currentValue)
      const asked =
        option.currentValue === value || this.selection.profile?.configValueMatches?.(configId, value, option.currentValue) === true
      // The person chose this mode and the agent runs in it: the next turn keeps it instead of setting the old one back.
      const modeRead = asked && this.isModeOption(current, option) && !current.acp.drift
      const thinkingRead =
        asked
        && option.category === 'thought_level'
        && current.acp.routeThinking !== undefined
        && this.gatewayThinkingAllowed(current, undefined, value)
      if (modeRead || thinkingRead) {
        if (modeRead) current.acp.expectedMode = value
        if (thinkingRead) current.acp.routeThinking = value
        this.touch(current)
        this.mark(current.summary.id)
        await this.flush()
      }
      return { kind: 'read', currentValue: option.currentValue, asked }
    } catch (error) {
      this.limits.log(`${this.agent.name} 会话 ${sessionId} 读取设置失败：${clip(this.redact(message(error)), 200)}`)
      return { kind: 'unread' }
    } finally {
      this.checking.delete(sessionId)
      this.scheduleIdle(sessionId)
    }
  }

  private assertNotChecking(sessionId: string, ownsModeWrite = false): void {
    if (
      this.checking.has(sessionId)
      || (!ownsModeWrite && this.modeWrites.has(sessionId))
      || this.processModeChanges.has(sessionId)
      || this.launchThinkingChanges.has(sessionId)
      || this.routeChanges.has(sessionId)
    )
      throw new AppError(409, 'config-check-running', '正在确认设置，结束后再试。')
  }

  private changesProcessMode(task: AcpTask, value: string): boolean {
    const processMode = this.selection.profile?.processMode
    if (!processMode) return false
    const only = processMode.only
    return !only || value === only || task.acp.launchMode === only || this.lives.get(task.summary.id)?.launchMode === only
  }

  private restoreLaunchFlag(task: AcpTask): boolean {
    const flag = this.selection.profile?.processMode?.only
    const option = this.modeOption(task)
    if (!flag || !option) return false
    if (task.acp.launchMode === flag) {
      if (option.currentValue === flag && option.source === 'launch') return false
      option.currentValue = flag
      option.source = 'launch'
    } else {
      if (option.currentValue !== flag && option.source !== 'launch') return false
      const ordinary = this.expectedMode(task)
      if (ordinary === undefined) return false
      option.currentValue = ordinary
      delete option.source
    }
    return true
  }

  /** The process setting is changed only while idle. A flag the agent cannot attest is shown as a launch setting. */
  private async writeProcessMode(task: AcpTask, value: string, options: SetConfigOptions, reach: { sent: boolean }): Promise<void> {
    const id = task.summary.id
    const live = this.lives.get(id)
    if (
      this.busy(id, true)
      || task.summary.status === 'running'
      || task.summary.status === 'waiting-approval'
      || hasUnsettledChildren(live, id)
    )
      throw new AppError(409, 'task-running', '会话空闲后才能切换这个权限档位。')
    if (live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', '这个 Harness 不能恢复会话，请在新会话中选择权限。')
    const beforeConfig = structuredClone(task.config)
    this.processModeChanges.set(id, { value, ...(options.authorize ? { authorize: options.authorize } : {}) })
    this.enter(this.holds, id)
    try {
      options.authorize?.()
      await this.dropStartChoice(id, this.modeOption(task)?.id ?? LADDER_MODE, true)
      options.authorize?.()
      if (live) await live.wire.stop('stop', this.limits.stopGraceMs)
      options.authorize?.()
      reach.sent = true
      const binding = await this.attach(id)
      options.authorize?.()
      const agentMode = this.selection.profile?.processMode?.agentMode
      if (agentMode && this.modeOption(task)?.currentValue !== value) {
        const option = this.modeOption(task)
        if (option) await this.applyMode(id, binding, option, value, this.lifetime.signal)
      }
      if (this.modeOption(task)?.currentValue !== value) throw new AppError(503, 'config-outcome-unknown', '没有读到所选权限档位，请核对。')
      await this.rememberProcessMode(task, value, options)
      this.notify(id)
    } catch (error) {
      // A failed restart must not leave an uncommitted flag or mutated config option running for the next prompt.
      const replacement = this.lives.get(id)
      if (replacement && replacement !== live) await replacement.wire.stop('stop', this.limits.stopGraceMs)
      const restored = this.restoreLaunchFlag(task)
      const configChanged = !restored && !isDeepStrictEqual(task.config, beforeConfig)
      if (configChanged) task.config = beforeConfig
      if (restored || configChanged) {
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(id)
        await this.flush()
      }
      throw error
    } finally {
      this.processModeChanges.delete(id)
      this.leave(this.holds, id)
      this.scheduleIdle(id)
    }
  }

  /**
   * A harness that never asks (`approvals: 'none'`, the Cursor SDK route) starts only in a mode of its own: a session
   * that asks for any other (a draft or fork carrying another route's 「先问你」) is refused, never run unasked on a mode
   * that stands in for it.
   */
  private assertAskableMode(config: ReadonlyArray<{ configId: string; value: string }>): void {
    const ladder = this.profile?.modeLadder
    if (this.profile?.approvals !== 'none' || !ladder) return
    const asked = config.find(item => item.configId === LADDER_MODE || item.configId === 'mode')?.value
    if (asked !== undefined && !ladder.includes(asked) && this.profile.modeTiers?.[asked]?.tier !== 'never')
      throw new AppError(
        409,
        'permission-ask-unavailable',
        `${this.agent.name} 在这条路线上不会逐次问你，没有「${clip(asked, 64)}」这一档；请从它自己的档位里选。`,
      )
  }

  private startProcessMode(config?: ReadonlyArray<{ configId: string; value: string }>): string | undefined {
    const processMode = this.selection.profile?.processMode
    if (!processMode) return undefined
    const chosen = config?.find(item => item.configId === LADDER_MODE || item.configId === 'mode')?.value ?? this.profile?.expectedMode
    if (processMode.only && chosen !== processMode.only) return undefined
    if (!chosen || !this.profile?.modeLadder?.includes(chosen)) throw new AppError(400, 'config-value-invalid', '权限档位不在可选范围内。')
    return chosen
  }

  private startLaunchThinking(
    config?: ReadonlyArray<{ configId: string; value: string }>,
    routedModel?: string,
  ): AcpRecord['launchThinking'] {
    const declared = this.selection.profile?.launchThinking
    if (!declared) return undefined
    const known = this.state.catalogue?.options.find(option => option.category === 'model')
    const model = routedModel ?? config?.find(item => item.configId === (known?.id ?? 'model'))?.value ?? known?.currentValue
    const option = declared(model)
    const picked = option && config?.find(item => item.configId === option.id)?.value
    return model && picked && option.options.some(item => item.value === picked) ? { model, value: picked } : undefined
  }

  private withLaunchThinking(options: SessionConfigOption[], selected?: AcpRecord['launchThinking']): SessionConfigOption[] {
    if (options.some(option => option.category === 'thought_level' && option.source !== 'launch')) return options
    const remaining = options.filter(option => option.category !== 'thought_level' || option.source !== 'launch')
    const model = remaining.find(option => option.category === 'model')?.currentValue
    const thinking = this.selection.profile?.launchThinking?.(model, selected)
    return thinking ? [...remaining, thinking] : remaining
  }

  private async writeLaunchThinking(
    task: AcpTask,
    option: SessionConfigOption,
    value: string,
    options: SetConfigOptions,
    reach: { sent: boolean },
  ): Promise<void> {
    const id = task.summary.id
    const live = this.lives.get(id)
    if (this.busy(id) || task.summary.status === 'running' || task.summary.status === 'waiting-approval' || hasUnsettledChildren(live, id))
      throw new AppError(409, 'task-running', '会话空闲后才能修改这个启动设置。')
    if (live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', '这个 Harness 不能恢复会话，请在新会话中选择思考。')
    const model = task.config?.find(item => item.category === 'model')?.currentValue
    if (!model || !this.selection.profile?.launchThinking?.(model)?.options.some(item => item.value === value))
      throw new AppError(400, 'config-value-invalid', '这个模型不支持所选思考设置。')
    const selected = { model, value }
    this.launchThinkingChanges.set(id, { selected, ...(options.authorize ? { authorize: options.authorize } : {}) })
    this.enter(this.holds, id)
    try {
      options.authorize?.()
      await this.dropStartChoice(id, option.id)
      options.authorize?.()
      if (live) await live.wire.stop('stop', this.limits.stopGraceMs)
      options.authorize?.()
      reach.sent = true
      const binding = await this.attach(id)
      options.authorize?.()
      await this.verifyMode(id, binding, this.lifetime.signal)
      if (task.config?.find(item => item.id === option.id)?.currentValue !== value)
        throw new AppError(503, 'config-outcome-unknown', '启动设置没有完成，请核对。')
      task.acp.launchThinking = selected
      this.touch(task)
      this.mark(task.summary.id)
      await this.flush()
      this.notify(id)
    } finally {
      this.launchThinkingChanges.delete(id)
      this.leave(this.holds, id)
      this.scheduleIdle(id)
    }
  }

  /**
   * Moves an idle session to a model of another service, or between a service and the harness's own login. The route is
   * fixed for a process (its token, variables, arguments and files), so the process ends, its token with it, and a new
   * one starts on the new route and resumes the same session; its model is then set and read back as a draft's is. A
   * move that does not complete leaves the session on its previous route: the new process ends, and the next one starts
   * on the old route with the old model set again.
   */
  private async writeRoute(
    task: AcpTask,
    option: SessionConfigOption,
    choice: ModelChoice,
    options: SetConfigOptions,
    reach: { sent: boolean },
  ): Promise<void> {
    const id = task.summary.id
    const name = this.agent.name
    const gateway = this.selection.profile?.gateway
    if (!gateway) throw new AppError(409, 'model-route-locked', `${name} 只用它自己的模型。`)
    const from = task.acp.route
    const target = choice.kind === 'service' ? checkedRoute(options.route) : undefined
    if (choice.kind === 'service' && (target?.providerId !== choice.providerId || target.model !== choice.model))
      throw new AppError(400, 'model-route-invalid', '模型服务的转发设置无效')
    if (choice.kind === 'own' && !from) throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    if (gateway.sessionBoundToRoute && (from === undefined) !== (target === undefined))
      throw new AppError(
        409,
        'model-route-locked',
        from
          ? `${name} 的会话开始时经 Latch，不能换到它自己的登录。新开一个会话用它自己的模型。`
          : `${name} 的会话开始时用它自己的登录，不能换到经 Latch 的模型服务。新开一个会话用这个服务。`,
      )
    this.assertUsable(task)
    if (onModelChoice(choice, task.summary.modelRoute, option.currentValue)) return
    await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
    await this.assertWorkspace(task)
    // What the next process launches, the new route in its fingerprint; refused here when the harness cannot take it.
    const folders = storedFolders(task.acp)
    const project = await this.projectConfig(task.acp.cwd, folders)
    const launch = this.currentLaunch(project, folders, target, task.acp.launchMode, task.acp.account)
    // A session running as another account keeps the owner's launch beside it (`accountBase`).
    const base = task.acp.account ? this.currentLaunch(project, folders, target, task.acp.launchMode) : undefined
    // From here to the reservation below nothing awaits: a turn that began meanwhile is seen, and none can begin after.
    this.assertNotChecking(id)
    const live = this.lives.get(id)
    if (this.busy(id) || task.summary.status === 'running' || task.summary.status === 'waiting-approval' || hasUnsettledChildren(live, id))
      throw new AppError(409, 'task-running', '会话空闲后才能换到这个模型。')
    if (live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', `${name} 不能恢复会话，在新会话中选这个模型。`)
    const own = choice.kind === 'own' ? (this.state.catalogue?.options.find(item => item.category === 'model') ?? option) : undefined
    if (own && choice.kind === 'own' && choice.value && !own.options.some(item => item.value === choice.value))
      if (!this.isCustomModel(task, own, choice.value)) throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    const before = {
      route: task.acp.route,
      launchHash: task.acp.launchHash,
      definitionHash: task.acp.definitionHash,
      routeModelSet: task.acp.routeModelSet,
      routeThinking: task.acp.routeThinking,
      launchThinking: task.acp.launchThinking,
      startConfig: task.acp.startConfig,
      modelRoute: task.summary.modelRoute,
      model: task.summary.model,
      config: task.config,
      acpSessionId: task.acp.acpSessionId,
      earlierSessionIds: task.acp.earlierSessionIds,
      accountBase: task.acp.accountBase,
    }
    // Between the harness's login and a service, one that resumes a session only where it began carries it instead.
    const carry = gateway.carriesAcrossLogin === true && (from === undefined) !== (target === undefined)
    let settled!: () => void
    const done = new Promise<void>(resolve => {
      settled = resolve
    })
    this.routeChanges.set(id, {
      ...(options.authorize ? { authorize: options.authorize } : {}),
      ...(carry ? { carry: true as const } : {}),
      done,
    })
    this.enter(this.holds, id)
    let moved = false
    try {
      options.authorize?.()
      if (live) {
        await live.wire.stop('stop', this.limits.stopGraceMs)
        // The token of the route being left ends with its process, and certainly before the next one is issued.
        live.gateway?.close()
      }
      options.authorize?.()
      moved = true
      const acp = task.acp
      // The route left, in the same write as the new one: a Host that stops before the move is done goes back to it.
      const leftModel = before.config?.find(item => item.category === 'model')?.currentValue
      acp.routeMove = {
        ...(before.route ? { route: before.route } : {}),
        launchHash: before.launchHash!,
        ...(before.routeModelSet ? { routeModelSet: true as const } : {}),
        ...(leftModel !== undefined ? { model: leftModel.slice(0, 1024) } : {}),
        ...(before.modelRoute ? { serviceModel: before.modelRoute.model } : {}),
      }
      if (target) acp.route = target
      else delete acp.route
      acp.definitionHash ??= launch.definitionHash
      acp.launchHash = launch.hash
      if (base) acp.accountBase = base.hash
      delete acp.routeModelSet
      delete acp.routeThinking
      delete acp.launchThinking
      // A choice left from before is for the route being left; thinking follows the new model's own default.
      const kept = (acp.startConfig ?? []).filter(
        item => item.category !== 'model' && item.category !== 'thought_level' && item.configId !== option.id,
      )
      const ownChoice =
        own && choice.kind === 'own' && choice.value
          ? [
              {
                configId: own.id,
                value: choice.value,
                category: 'model' as const,
                label: own.options.find(item => item.value === choice.value)?.name ?? choice.value,
              },
            ]
          : []
      if (kept.length + ownChoice.length) acp.startConfig = [...kept, ...ownChoice]
      else delete acp.startConfig
      this.mark(id)
      reach.sent = true
      await this.attach(id)
      options.authorize?.()
      const current = this.task(id)
      const now = current.config?.find(item => item.category === 'model')
      // On its own default, a session that still reports the service's model did not reach the harness's own login.
      const leftValue = before.config?.find(item => item.category === 'model')?.currentValue
      const landed = target
        ? now === undefined || this.serviceModelOf(current, now.currentValue) === target.model
        : choice.kind !== 'own' || (choice.value ? now?.currentValue === choice.value : now === undefined || now.currentValue !== leftValue)
      if (!landed) throw new AppError(409, 'model-unverified', `${name} 没有换到所选模型。`)
      if (target) current.summary.modelRoute = routeSummary(current.acp.route ?? target)
      else delete current.summary.modelRoute
      this.applyModel(current)
      const shown = target
        ? (current.acp.route?.model ?? target.model)
        : (now?.options.find(item => item.value === now.currentValue)?.name ?? now?.currentValue)
      const service = target && options.routeName ? ` · ${clip(this.redact(options.routeName), 64)}` : ''
      current.messages.push({
        id: randomUUID(),
        role: 'system',
        text: `模型改为 ${clip(this.redact(shown ?? '默认模型'), 200)}${target ? ` · 经 Latch${service}` : ''}`,
        createdAt: this.now(),
      })
      delete current.acp.routeMove
      this.touch(current)
      this.mark(current.summary.id)
      await this.flush()
      this.notify(id)
    } catch (error) {
      if (!moved) throw error
      const restored = await this.restoreRoute(id, before, option.id).then(
        () => true,
        (failure: unknown) => {
          this.limits.log(`${name} 会话 ${id} 没能退回原来的模型：${clip(this.redact(message(failure)), 200)}`)
          return false
        },
      )
      // Back on the previous route, the move certainly did not apply; not back, what the session runs on is unknown.
      if (!restored) throw new AppError(503, 'config-outcome-unknown', `${name} 换模型没有完成，也没能退回原来的模型，请核对。`)
      throw refusedConfig(error instanceof AppError ? error : this.publicError(error, this.lives.get(id)), 'refused')
    } finally {
      this.routeChanges.delete(id)
      this.leave(this.holds, id)
      this.scheduleIdle(id)
      settled()
    }
  }

  /**
   * A move that did not complete: the process on the new route ends, and the session's record is the old route's again,
   * with its model set again before the next prompt, since the new process may have changed what the agent keeps.
   */
  private async restoreRoute(
    id: string,
    before: {
      route: AcpRecord['route']
      launchHash: AcpRecord['launchHash']
      definitionHash: AcpRecord['definitionHash']
      routeModelSet: AcpRecord['routeModelSet']
      routeThinking: AcpRecord['routeThinking']
      launchThinking: AcpRecord['launchThinking']
      startConfig: AcpRecord['startConfig']
      modelRoute: AcpTask['summary']['modelRoute']
      model: AcpTask['summary']['model']
      config: AcpTask['config']
      acpSessionId: AcpRecord['acpSessionId']
      earlierSessionIds: AcpRecord['earlierSessionIds']
      accountBase: AcpRecord['accountBase']
    },
    modelId: string,
  ): Promise<void> {
    const live = this.lives.get(id)
    if (live) {
      await live.wire.stop('stop', this.limits.stopGraceMs)
      live.gateway?.close()
    }
    const task = this.state.tasks[id]
    if (!task) return
    const acp = task.acp
    const put = <K extends keyof AcpRecord>(key: K, value: AcpRecord[K] | undefined) => {
      if (value === undefined) delete acp[key]
      else acp[key] = value
    }
    put('route', before.route)
    put('accountBase', before.accountBase)
    put('launchHash', before.launchHash)
    put('definitionHash', before.definitionHash)
    put('routeModelSet', before.routeModelSet)
    put('routeThinking', before.routeThinking)
    put('launchThinking', before.launchThinking)
    delete acp.routeMove
    // A session carried onto the new route is the agent's new one: the old one is the session's again, the new one goes
    // with the session's earlier ones.
    if (acp.acpSessionId !== before.acpSessionId) {
      const carried = acp.acpSessionId
      put('acpSessionId', before.acpSessionId)
      const earlier = (before.earlierSessionIds ?? []).concat(carried ? [carried] : [])
      put('earlierSessionIds', earlier.length ? earlier : undefined)
    }
    if (before.modelRoute) task.summary.modelRoute = before.modelRoute
    else delete task.summary.modelRoute
    if (before.model !== undefined) task.summary.model = before.model
    if (before.config) task.config = before.config
    const previous = before.config?.find(item => item.category === 'model')
    const others = (before.startConfig ?? []).filter(item => item.configId !== modelId)
    acp.startConfig = previous
      ? [
          ...others,
          {
            configId: previous.id,
            value: previous.currentValue,
            category: 'model',
            label: previous.options.find(item => item.value === previous.currentValue)?.name ?? previous.currentValue,
          },
        ]
      : others
    if (!acp.startConfig.length) delete acp.startConfig
    this.touch(task)
    this.mark(task.summary.id)
    await this.flush()
    this.notify(id)
  }

  /**
   * Moves an idle session to another account of this preset (`SetConfigOptions.account`), in `writeRoute`'s sequence:
   * the process ends and a new one starts as that account. In one store it resumes the same native session; otherwise,
   * or when asked to start over, a new native session opens there and the Host's text record goes before the next
   * message. A move back to the harness's own login from a service is the same operation. A move that does not complete
   * leaves the session as it was: account, route, native session and seed.
   */
  private async writeAccount(
    task: AcpTask,
    option: SessionConfigOption,
    value: string,
    options: SetConfigOptions,
    reach: { sent: boolean },
  ): Promise<void> {
    const id = task.summary.id
    const name = this.accountName()
    const move = options.account!
    // The SDK has only an ephemeral store. Starting anew on this identity grants no account or model change.
    const recoverHere =
      this.selection.profile?.wire === 'cursor'
      && move.reseed === true
      && !move.sameStore
      && move.id === this.agent.id
      && !task.acp.account
      && !task.acp.route
      && option.currentValue === value
      && !!move.seed
    if (!this.selection.profile?.accountSwitch && !recoverHere)
      throw new AppError(409, 'account-switch-unsupported', `${name} 的会话不能换账号，新开一个会话。`)
    if (option.category !== 'model') throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    const fromAccount = task.acp.account
    const toAccount = move.id === this.agent.id ? undefined : move.id
    const binding = this.bindingOf(toAccount)
    const toName = binding?.name ?? name
    const choice = parseModelChoice(value)
    if (choice?.kind === 'service') throw new AppError(400, 'config-value-invalid', '换账号时只能选这个账号自己的模型。')
    const from = task.acp.route
    if (choice?.kind === 'own' ? !from : from !== undefined) throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    const gateway = this.selection.profile?.gateway
    const leaving = from !== undefined
    if (leaving && gateway?.sessionBoundToRoute)
      throw new AppError(409, 'model-route-locked', `${name} 的会话开始时经 Latch，不能换到账号自己的登录。新开一个会话。`)
    const reseed = move.reseed === true
    const sameStore = move.sameStore && !reseed
    if (fromAccount === toAccount && !reseed && !leaving) {
      const { account: _account, ...rest } = options
      return this.writeConfig(task, option, value, rest, reach, false)
    }
    // A seed of a fork or an import still waits for the first message, which is what carries it.
    if (task.acp.seed !== undefined && task.acp.seedFrom === undefined)
      throw new AppError(409, 'task-seed-pending', '会话的第一条消息发出后才能换账号。')
    const wanted = choice?.kind === 'own' ? choice.value : value
    const own = leaving ? (this.state.catalogue?.options.find(item => item.category === 'model') ?? option) : option
    // Another account can offer models this one does not: the Host checks them against that account's list, and the
    // move is refused and undone below when the new process does not land on the model.
    if (
      wanted
      && fromAccount === toAccount
      && !own.options.some(item => item.value === wanted)
      && !option.options.some(item => item.value === wanted)
      && !this.isCustomModel(task, own, wanted)
    )
      throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    this.assertUsable(task)
    const folders = storedFolders(task.acp)
    const project = await this.projectConfig(task.acp.cwd, folders)
    try {
      await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp), undefined, project)
    } catch (error) {
      // The account it runs as is gone: what the owner's launch was when it moved must still be what it is now.
      if (!(error instanceof AppError && error.code === 'harness-account-unavailable') || !task.acp.accountBase) throw error
      const base = this.currentLaunch(project, folders, from, task.acp.launchMode)
      if (base.hash !== task.acp.accountBase)
        throw base.definitionHash === (task.acp.definitionHash ?? task.acp.launchHash) ? this.projectConfigChanged() : definitionChanged()
    }
    await this.assertWorkspace(task)
    const route = leaving ? undefined : from
    // What the next process launches, as the target account; refused here when that account is unavailable.
    const launch = this.currentLaunch(project, folders, route, task.acp.launchMode, toAccount)
    const base = toAccount ? this.currentLaunch(project, folders, route, task.acp.launchMode) : undefined
    const targetEnv = this.envAccount(toAccount)
    if (targetEnv.accountDirectory !== undefined) {
      accountEnvironment(targetEnv)
      assertAccountWorkspace(targetEnv, task.acp.cwd, folders?.paths)
    }
    await assertVersion(this.agent, launch.command)
    // From here to the reservation below nothing awaits: a turn that began meanwhile is seen, and none can begin after.
    this.assertNotChecking(id)
    const live = this.lives.get(id)
    if (this.busy(id) || task.summary.status === 'running' || task.summary.status === 'waiting-approval' || hasUnsettledChildren(live, id))
      throw new AppError(409, 'task-running', '会话空闲后才能换账号。')
    if (sameStore && live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', `${name} 不能恢复会话，在新会话中选这个账号。`)
    const acp = task.acp
    const before = {
      route: acp.route,
      launchHash: acp.launchHash,
      definitionHash: acp.definitionHash,
      routeModelSet: acp.routeModelSet,
      routeThinking: acp.routeThinking,
      launchThinking: acp.launchThinking,
      startConfig: acp.startConfig,
      modelRoute: task.summary.modelRoute,
      model: task.summary.model,
      config: task.config,
      acpSessionId: acp.acpSessionId,
      earlierSessionIds: acp.earlierSessionIds,
      account: acp.account,
      sessionAccounts: acp.sessionAccounts,
      accountBase: acp.accountBase,
      seed: acp.seed,
      seedFrom: acp.seedFrom,
      outsideRead: acp.outsideRead,
      sessionUsage: acp.sessionUsage,
      sessionOriginUsage: acp.sessionOriginUsage,
      sessionUnmeasuredOrigin: acp.sessionUnmeasuredOrigin,
      sessionCost: acp.sessionCost,
      turnSessionTotals: acp.turnSessionTotals,
      noteSent: acp.noteSent,
      brief: acp.brief,
      plan: task.plan,
    }
    // Between the harness's login and a service, one that resumes a session only where it began carries it instead; a
    // session that opens anew needs no carry.
    const carry = sameStore && leaving && gateway?.carriesAcrossLogin === true
    const targetAccount = this.accountCatalogue(toAccount)
    const deferred =
      !carry && targetAccount.catalogue
        ? this.resolveAccountConfig(task, targetAccount.catalogue, wanted, {
            toName,
            customModels: targetAccount.customModels,
            sameStore,
            leaving,
          })
        : undefined
    if (deferred) {
      let moved = false
      this.enter(this.holds, id)
      try {
        options.authorize?.()
        moved = true
        if (live) {
          live.gateway?.close()
          if (sameStore) {
            // Same store: keep the stopping process indexed so `ensureProcess` awaits its exit before resuming there.
            void live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
          } else {
            if (this.lives.get(id) === live) this.lives.delete(id)
            this.stoppingLives.add(live)
            void live.wire
              .stop('stop', this.limits.stopGraceMs)
              .catch(() => {})
              .finally(() => this.stoppingLives.delete(live))
          }
        }
        if (leaving) {
          delete acp.route
          delete acp.routeModelSet
          delete acp.routeThinking
          delete task.summary.modelRoute
        }
        if (toAccount) acp.account = toAccount
        else delete acp.account
        if (base) acp.accountBase = base.hash
        else delete acp.accountBase
        acp.definitionHash ??= launch.definitionHash
        acp.launchHash = launch.hash
        if (leaving || wanted !== option.currentValue) delete acp.launchThinking
        if (!sameStore) {
          if (acp.acpSessionId !== undefined) {
            const left = acp.acpSessionId
            if (live?.sessions.get(left) === id) live.sessions.delete(left)
            this.retireSession(acp, left, before.account)
            delete acp.acpSessionId
          }
          delete acp.sessionUsage
          delete acp.sessionOriginUsage
          delete acp.sessionUnmeasuredOrigin
          delete acp.sessionCost
          delete acp.turnSessionTotals
          delete acp.noteSent
          delete task.plan
          const brief = task.messages.find(message => message.role === 'user' && message.agentBrief)?.agentBrief
          if (brief && !acp.brief) acp.brief = brief as AgentBrief
          if (before.acpSessionId === undefined && before.seed !== undefined && !reseed) {
            acp.seed = before.seed
            if (before.seedFrom !== undefined) acp.seedFrom = before.seedFrom
            if (before.outsideRead) acp.outsideRead = true
          } else if (move.seed) {
            acp.seed = move.seed
            acp.seedFrom = this.accountName(before.account)
            if (move.seedOutside) acp.outsideRead = true
          } else {
            delete acp.seed
            delete acp.seedFrom
          }
        }
        task.config = deferred.config
        if (deferred.startConfig.length) acp.startConfig = deferred.startConfig
        else delete acp.startConfig
        this.unconfirmed.add(id)
        if (toAccount) task.summary.account = toAccount
        else delete task.summary.account
        this.applyModel(task)
        const seeded = !sameStore && acp.seed !== undefined ? ' · 带文字记录' : ''
        task.messages.push({
          id: randomUUID(),
          role: 'system',
          text: `账号改为 ${clip(this.redact(toName), 80)}${seeded}`,
          createdAt: this.now(),
        })
        reach.sent = true
        this.touch(task)
        this.mark(task.summary.id)
        await this.flush()
        this.notify(id)
        return
      } catch (error) {
        if (!moved) throw error
        const restored = await this.restoreAccount(id, before, option.id).then(
          () => true,
          (failure: unknown) => {
            this.limits.log(`${name} 会话 ${id} 没能退回原来的账号：${clip(this.redact(message(failure)), 200)}`)
            return false
          },
        )
        if (!restored) throw new AppError(503, 'config-outcome-unknown', `${name} 换账号没有完成，也没能退回原来的账号，请核对。`)
        throw refusedConfig(error instanceof AppError ? error : this.publicError(error, this.lives.get(id)), 'refused')
      } finally {
        this.leave(this.holds, id)
        this.scheduleIdle(id)
      }
    }
    let settled!: () => void
    const done = new Promise<void>(resolve => {
      settled = resolve
    })
    this.routeChanges.set(id, {
      ...(options.authorize ? { authorize: options.authorize } : {}),
      ...(carry ? { carry: true as const } : {}),
      done,
    })
    this.enter(this.holds, id)
    let moved = false
    try {
      options.authorize?.()
      if (live) {
        await live.wire.stop('stop', this.limits.stopGraceMs)
        live.gateway?.close()
      }
      options.authorize?.()
      moved = true
      // What it ran as, in the same write as the new account: a Host that stops before the move is done goes back to it.
      acp.accountMove = {
        ...(before.account ? { account: before.account } : {}),
        ...(before.acpSessionId ? { acpSessionId: before.acpSessionId } : {}),
        launchHash: before.launchHash!,
        ...(before.accountBase ? { accountBase: before.accountBase } : {}),
        ...(before.seed !== undefined ? { seed: before.seed } : {}),
        ...(before.seedFrom !== undefined ? { seedFrom: before.seedFrom } : {}),
      }
      if (leaving) {
        const leftModel = before.config?.find(item => item.category === 'model')?.currentValue
        acp.routeMove = {
          route: before.route!,
          launchHash: before.launchHash!,
          ...(before.routeModelSet ? { routeModelSet: true as const } : {}),
          ...(leftModel !== undefined ? { model: leftModel.slice(0, 1024) } : {}),
          ...(before.modelRoute ? { serviceModel: before.modelRoute.model } : {}),
        }
        delete acp.route
        delete acp.routeModelSet
        delete acp.routeThinking
      }
      if (toAccount) acp.account = toAccount
      else delete acp.account
      if (base) acp.accountBase = base.hash
      else delete acp.accountBase
      acp.definitionHash ??= launch.definitionHash
      acp.launchHash = launch.hash
      // Thinking set for the model stays with it; another model, or the harness's own login, has its own default.
      if (leaving || wanted !== option.currentValue) delete acp.launchThinking
      const kept = (acp.startConfig ?? []).filter(item => item.category !== 'model' && item.configId !== option.id)
      if (!sameStore) {
        // A new native session gets what the person chose on the old one, as a new context does.
        const chosen = new Set(kept.map(item => item.configId))
        for (const current of task.config ?? []) {
          if (current.category === 'model' || this.isModeOption(task, current) || chosen.has(current.id)) continue
          kept.push({
            configId: current.id,
            value: current.currentValue,
            ...(current.category ? { category: current.category } : {}),
            label: current.options.find(item => item.value === current.currentValue)?.name ?? current.currentValue,
          })
        }
        if (acp.acpSessionId !== undefined) {
          const left = acp.acpSessionId
          if (live?.sessions.get(left) === id) live.sessions.delete(left)
          this.retireSession(acp, left, before.account)
          delete acp.acpSessionId
        }
        delete acp.sessionUsage
        delete acp.sessionOriginUsage
        delete acp.sessionUnmeasuredOrigin
        delete acp.sessionCost
        delete acp.turnSessionTotals
        delete acp.noteSent
        delete task.plan
        const brief = task.messages.find(message => message.role === 'user' && message.agentBrief)?.agentBrief
        if (brief && !acp.brief) acp.brief = brief as AgentBrief
        if (before.acpSessionId === undefined && before.seed !== undefined && !reseed) {
          acp.seed = before.seed
          if (before.seedFrom !== undefined) acp.seedFrom = before.seedFrom
          if (before.outsideRead) acp.outsideRead = true
        } else if (move.seed) {
          acp.seed = move.seed
          acp.seedFrom = this.accountName(before.account)
          if (move.seedOutside) acp.outsideRead = true
        } else {
          delete acp.seed
          delete acp.seedFrom
        }
      }
      const modelOption = leaving ? own : option
      const modelChoice = wanted
        ? [
            {
              configId: modelOption.id,
              value: wanted,
              category: 'model' as const,
              label: modelOption.options.find(item => item.value === wanted)?.name ?? wanted,
            },
          ]
        : []
      if (kept.length + modelChoice.length) acp.startConfig = [...kept, ...modelChoice]
      else delete acp.startConfig
      this.mark(id)
      reach.sent = true
      await this.attach(id)
      options.authorize?.()
      const current = this.task(id)
      const now = current.config?.find(item => item.category === 'model')
      const leftValue = before.config?.find(item => item.category === 'model')?.currentValue
      const landed = wanted ? now?.currentValue === wanted : !leaving || now === undefined || now.currentValue !== leftValue
      if (!landed) throw new AppError(409, 'model-unverified', `${toName} 没有换到所选模型。`)
      if (sameStore && !carry && before.acpSessionId !== undefined && current.acp.acpSessionId !== before.acpSessionId)
        throw new AppError(409, 'harness-session-lost', `${toName} 没有接上原来的会话。`)
      if (leaving) delete current.summary.modelRoute
      if (toAccount) current.summary.account = toAccount
      else delete current.summary.account
      this.applyModel(current)
      const seeded = !sameStore && move.seed ? ' · 带文字记录' : ''
      current.messages.push({
        id: randomUUID(),
        role: 'system',
        text: `账号改为 ${clip(this.redact(toName), 80)}${seeded}`,
        createdAt: this.now(),
      })
      delete current.acp.accountMove
      delete current.acp.routeMove
      this.touch(current)
      this.mark(current.summary.id)
      await this.flush()
      this.notify(id)
    } catch (error) {
      if (!moved) throw error
      const restored = await this.restoreAccount(id, before, option.id).then(
        () => true,
        (failure: unknown) => {
          this.limits.log(`${name} 会话 ${id} 没能退回原来的账号：${clip(this.redact(message(failure)), 200)}`)
          return false
        },
      )
      if (!restored) throw new AppError(503, 'config-outcome-unknown', `${name} 换账号没有完成，也没能退回原来的账号，请核对。`)
      throw refusedConfig(error instanceof AppError ? error : this.publicError(error, this.lives.get(id)), 'refused')
    } finally {
      this.routeChanges.delete(id)
      this.leave(this.holds, id)
      this.scheduleIdle(id)
      settled()
    }
  }

  /** Names can change without restarting the process. Never attribute a removed account's messages to the owner. */
  private accountName(id = this.agent.id): string {
    const name = this.limits.accounts?.binding(id)?.name ?? (id === this.agent.id ? this.agent.name : this.harnessName())
    return clip(this.redact(name), 80)
  }

  /** Cached options and typed models of the account a session runs as (owner or peer). */
  private accountCatalogue(id: string | undefined): { catalogue?: HarnessCatalogue; customModels?: readonly string[] } {
    if (id === undefined || id === this.agent.id) {
      const catalogue = this.catalogue()
      return {
        ...(catalogue ? { catalogue } : {}),
        ...(this.state.customModels?.length ? { customModels: this.state.customModels } : {}),
      }
    }
    return this.limits.accounts?.catalogue?.(id) ?? {}
  }

  /**
   * Builds the session's next option list and `startConfig` from an account's cached catalogue for `wantedModel`,
   * keeping the session's existing permission mode. Returns undefined when the catalogue lacks the model's dependent
   * options (or when `wantedModel` is a typed custom model), so the caller falls back to attaching the process.
   */
  private resolveAccountConfig(
    task: AcpTask,
    catalogue: HarnessCatalogue,
    wantedModel: string,
    context: { toName: string; customModels?: readonly string[]; sameStore: boolean; leaving: boolean },
  ): { config: SessionConfigOption[]; startConfig: StartChoice[] } | undefined {
    const baseModel = catalogue.options.find(item => item.category === 'model')
    if (!baseModel) return undefined
    const chosenModel = wantedModel || baseModel.currentValue
    if (!baseModel.options.some(item => item.value === chosenModel)) {
      if (wantedModel && !context.customModels?.includes(wantedModel))
        throw new AppError(400, 'config-value-invalid', `${context.toName} 没有这个模型。`)
      return undefined
    }
    const followsModel = (opt: SessionConfigOption) => opt.category === 'thought_level' || opt.category === 'model_config'
    const other = chosenModel !== baseModel.currentValue
    const perEntry = catalogue.perModel.find(entry => entry.model === chosenModel)
    let dependent: SessionConfigOption[]
    if (!other) {
      dependent = structuredClone(catalogue.options.filter(followsModel))
    } else if (perEntry !== undefined) {
      dependent = structuredClone(perEntry.options)
    } else if (catalogue.source === 'check' && this.selection.profile?.wire === 'codex') {
      dependent = []
    } else {
      return undefined
    }
    const priorStart = (task.acp.startConfig ?? []).filter(item => item.category !== 'model' && item.configId !== baseModel.id)
    const priorValues = new Map<string, { value: string; explicit: boolean }>()
    for (const current of task.config ?? []) {
      if (current.category === 'model' || this.isModeOption(task, current)) continue
      priorValues.set(current.id, { value: current.currentValue, explicit: !context.sameStore && !context.leaving })
    }
    for (const item of priorStart) {
      if (item.category === 'mode') continue
      priorValues.set(item.configId, { value: item.value, explicit: true })
    }
    const startChoices: StartChoice[] = []
    for (const item of priorStart) {
      if (item.category === 'mode') startChoices.push(item)
    }
    startChoices.push({
      configId: baseModel.id,
      value: chosenModel,
      category: 'model',
      label: baseModel.options.find(item => item.value === chosenModel)?.name ?? chosenModel,
    })
    for (const option of dependent) {
      const prior = priorValues.get(option.id)
      const offered = prior !== undefined && option.options.some(item => item.value === prior.value)
      if (offered) option.currentValue = prior.value
      // Keep the displayed thinking level in `startConfig` so the next turn matches what the panel shows; speed is
      // written only when explicitly picked so unpicked turns keep the account's own thread setting.
      const shouldCarry =
        option.category === 'thought_level' || (offered && (prior.explicit || (option.id === CODEX_TIER_ID && prior.value !== 'default')))
      if (shouldCarry) {
        startChoices.push({
          configId: option.id,
          value: option.currentValue,
          ...(option.category ? { category: option.category } : {}),
          label: option.options.find(item => item.value === option.currentValue)?.name ?? option.currentValue,
        })
      }
    }
    const modeOption = this.modeOption(task)
    const extras = catalogue.options
      .filter(item => item !== baseModel && !followsModel(item) && item.category !== 'mode' && item.id !== 'mode')
      .map(item => structuredClone(item))
    const modelOption: SessionConfigOption = { ...structuredClone(baseModel), currentValue: chosenModel }
    const config = [...(modeOption ? [structuredClone(modeOption)] : []), modelOption, ...dependent, ...extras]
    return { config, startConfig: startChoices }
  }

  /**
   * Records a non-mode config change on a detached idle session (such as right after a deferred account move or idle
   * stop) without cold-starting the agent; `applyStart` applies and reads back every recorded choice before the next turn.
   */
  private applyDetachedConfig(task: AcpTask, option: SessionConfigOption, value: string): boolean {
    if (option.category === 'model') {
      const { catalogue, customModels } = this.accountCatalogue(task.acp.account)
      if (!catalogue) return false
      const resolved = this.resolveAccountConfig(task, catalogue, value, {
        toName: this.accountName(task.acp.account),
        customModels,
        sameStore: true,
        leaving: false,
      })
      if (!resolved) return false
      task.config = resolved.config
      if (resolved.startConfig.length) task.acp.startConfig = resolved.startConfig
      else delete task.acp.startConfig
      return true
    }
    option.currentValue = value
    const others = (task.acp.startConfig ?? []).filter(choice => choice.configId !== option.id)
    const label = option.options.find(item => item.value === value)?.name ?? value
    task.acp.startConfig = [...others, { configId: option.id, value, ...(option.category ? { category: option.category } : {}), label }]
    return true
  }

  /** An earlier native session of the task, with the account whose store keeps it when that is not this definition. */
  private retireSession(acp: AcpRecord, sessionId: string, account: string | undefined): void {
    acp.earlierSessionIds = [...(acp.earlierSessionIds ?? []), sessionId]
    if (account !== undefined && account !== this.agent.id) acp.sessionAccounts = { ...acp.sessionAccounts, [sessionId]: account }
  }

  /**
   * A move to another account that did not complete: the process ends and the record is what it was. A native session
   * the target opened meanwhile goes with the task's earlier ones, in that account's store, so removing the task
   * deletes it there.
   */
  private async restoreAccount(
    id: string,
    before: {
      route: AcpRecord['route']
      launchHash: AcpRecord['launchHash']
      definitionHash: AcpRecord['definitionHash']
      routeModelSet: AcpRecord['routeModelSet']
      routeThinking: AcpRecord['routeThinking']
      launchThinking: AcpRecord['launchThinking']
      startConfig: AcpRecord['startConfig']
      modelRoute: AcpTask['summary']['modelRoute']
      model: AcpTask['summary']['model']
      config: AcpTask['config']
      acpSessionId: AcpRecord['acpSessionId']
      earlierSessionIds: AcpRecord['earlierSessionIds']
      account: AcpRecord['account']
      sessionAccounts: AcpRecord['sessionAccounts']
      accountBase: AcpRecord['accountBase']
      seed: AcpRecord['seed']
      seedFrom: AcpRecord['seedFrom']
      outsideRead: AcpRecord['outsideRead']
      sessionUsage: AcpRecord['sessionUsage']
      sessionOriginUsage: AcpRecord['sessionOriginUsage']
      sessionUnmeasuredOrigin: AcpRecord['sessionUnmeasuredOrigin']
      sessionCost: AcpRecord['sessionCost']
      turnSessionTotals: AcpRecord['turnSessionTotals']
      noteSent: AcpRecord['noteSent']
      brief: AcpRecord['brief']
      plan: AcpTask['plan']
    },
    modelId: string,
  ): Promise<void> {
    const live = this.lives.get(id)
    if (live) {
      await live.wire.stop('stop', this.limits.stopGraceMs)
      live.gateway?.close()
    }
    const task = this.state.tasks[id]
    if (!task) return
    const acp = task.acp
    const opened = acp.acpSessionId !== before.acpSessionId ? acp.acpSessionId : undefined
    const openedIn = acp.account
    const put = <K extends keyof AcpRecord>(key: K, value: AcpRecord[K] | undefined) => {
      if (value === undefined) delete acp[key]
      else acp[key] = value
    }
    for (const key of [
      'route',
      'launchHash',
      'definitionHash',
      'routeModelSet',
      'routeThinking',
      'launchThinking',
      'acpSessionId',
      'earlierSessionIds',
      'account',
      'sessionAccounts',
      'accountBase',
      'seed',
      'seedFrom',
      'outsideRead',
      'sessionUsage',
      'sessionOriginUsage',
      'sessionUnmeasuredOrigin',
      'sessionCost',
      'turnSessionTotals',
      'noteSent',
      'brief',
    ] as const)
      put(key, before[key] as never)
    delete acp.accountMove
    delete acp.routeMove
    if (opened !== undefined) this.retireSession(acp, opened, openedIn)
    if (before.modelRoute) task.summary.modelRoute = before.modelRoute
    else delete task.summary.modelRoute
    if (before.model !== undefined) task.summary.model = before.model
    if (before.account) task.summary.account = before.account
    else delete task.summary.account
    if (before.config) task.config = before.config
    if (before.plan) task.plan = before.plan
    const previous = before.config?.find(item => item.category === 'model')
    const others = (before.startConfig ?? []).filter(item => item.configId !== modelId)
    acp.startConfig = previous
      ? [
          ...others,
          {
            configId: previous.id,
            value: previous.currentValue,
            category: 'model',
            label: previous.options.find(item => item.value === previous.currentValue)?.name ?? previous.currentValue,
          },
        ]
      : others
    if (!acp.startConfig.length) delete acp.startConfig
    this.touch(task)
    this.mark(task.summary.id)
    await this.flush()
    this.notify(id)
  }

  /**
   * An account move the Host stopped in: the session runs as the account it left, with that launch, and a native session
   * the target may have opened goes with the earlier ones. Before `unfinishedMove`, which puts a route back.
   */
  private unfinishedAccountMove(task: AcpTask): void {
    const move = task.acp.accountMove
    if (!move) return
    const acp = task.acp
    const opened = acp.acpSessionId !== move.acpSessionId ? acp.acpSessionId : undefined
    const openedIn = acp.account
    if (move.account) acp.account = move.account
    else delete acp.account
    if (move.account) task.summary.account = move.account
    else delete task.summary.account
    if (move.acpSessionId) {
      acp.acpSessionId = move.acpSessionId
      if (acp.earlierSessionIds) {
        acp.earlierSessionIds = acp.earlierSessionIds.filter(item => item !== move.acpSessionId)
        if (!acp.earlierSessionIds.length) delete acp.earlierSessionIds
      }
      if (acp.sessionAccounts?.[move.acpSessionId]) {
        const { [move.acpSessionId]: _left, ...rest } = acp.sessionAccounts
        acp.sessionAccounts = rest
        if (!Object.keys(rest).length) delete acp.sessionAccounts
      }
    } else delete acp.acpSessionId
    if (opened !== undefined) this.retireSession(acp, opened, openedIn)
    acp.launchHash = move.launchHash
    if (move.accountBase) acp.accountBase = move.accountBase
    else delete acp.accountBase
    if (move.seed !== undefined) acp.seed = move.seed
    else delete acp.seed
    if (move.seedFrom !== undefined) acp.seedFrom = move.seedFrom
    else delete acp.seedFrom
    delete acp.accountMove
    this.touch(task)
  }

  /**
   * A move the Host stopped in: the session is on the route it left, with that route's fingerprint, and its model is set
   * again before the next prompt. A session carried onto another provider has no such record (`routeMove` went with it).
   */
  private unfinishedMove(task: AcpTask): void {
    const move = task.acp.routeMove
    if (!move) return
    const acp = task.acp
    if (move.route) acp.route = move.route
    else delete acp.route
    acp.launchHash = move.launchHash
    if (move.routeModelSet) acp.routeModelSet = true
    else delete acp.routeModelSet
    delete acp.routeThinking
    if (move.route) task.summary.modelRoute = routeSummary({ ...move.route, model: move.serviceModel ?? move.route.model })
    else delete task.summary.modelRoute
    const option = task.config?.find(item => item.category === 'model')
    const others = (acp.startConfig ?? []).filter(item => item.category !== 'model')
    acp.startConfig =
      option && move.model !== undefined ? [...others, { configId: option.id, value: move.model, category: 'model' }] : others
    if (!acp.startConfig.length) delete acp.startConfig
    delete acp.routeMove
    this.touch(task)
  }

  /** What the session runs on now, from Latch's record of its route and the model the agent last reported. */
  private readRoute(task: AcpTask, option: SessionConfigOption, choice: ModelChoice): ConfigReading {
    const id = task.summary.id
    if (this.routeChanges.has(id)) return { kind: 'busy', reason: 'running' }
    // A move recorded but not read back yet (the Host stopped during it): the next turn sets and reads the model first.
    if (
      (task.acp.route && !task.acp.routeModelSet)
      || (choice.kind === 'own'
        && !task.acp.route
        && task.acp.startConfig?.some(item => item.category === 'model' && item.value === choice.value))
    )
      return { kind: 'unread' }
    const asked = onModelChoice(choice, task.summary.modelRoute, option.currentValue)
    return { kind: 'read', currentValue: option.currentValue, asked }
  }

  /** The service's ID of the session's model `value` on its route: the profile's encoding read back, else the value. */
  private serviceModelOf(task: AcpTask, value: string): string | undefined {
    const route = task.acp.route
    if (!route) return undefined
    const gateway = this.selection.profile?.gateway
    if (gateway?.via === 'launch' && gateway.models) return gateway.models.id(value, route.wire)
    if (gateway?.via === 'providers') {
      const lease = this.lives.get(task.summary.id)?.gateway
      const key = modelIdKey(value)
      return lease?.models.find(model => modelIdKey(model) === key)
    }
    return value
  }

  private async rememberProcessMode(task: AcpTask, mode: string, write?: SetConfigOptions): Promise<void> {
    const confirmed = confirmedOf(task.acp)
    const launch = await this.assertLaunch(task.acp.cwd, confirmed, mode)
    const base = task.acp.account
      ? this.currentLaunch(await this.projectConfig(task.acp.cwd, confirmed.folders), confirmed.folders, confirmed.route, mode)
      : undefined
    write?.authorize?.()
    if (write) task.acp.expectedMode = mode
    if (launch.launchMode) task.acp.launchMode = launch.launchMode
    else delete task.acp.launchMode
    task.acp.launchHash = launch.hash
    if (base) task.acp.accountBase = base.hash
    this.touch(task)
    this.mark(task.summary.id)
    await this.flush()
  }

  private configReported(taskId: string): void {
    this.configReports.set(taskId, (this.configReports.get(taskId) ?? 0) + 1)
  }

  // ---- task state -------------------------------------------------------------------------------------------

  private async ready(): Promise<void> {
    await this.start()
    this.assertOpen()
  }

  private assertOpen(): void {
    if (this.closed) throw new AppError(503, 'runtime-closed', '运行节点已关闭')
    if (this.storageFailure) throw new AppError(503, 'storage-unavailable', '持久化失败，运行节点已停止接收新操作。请检查数据存储。')
  }

  private task(id: string): AcpTask {
    const task = Object.hasOwn(this.state.tasks, id) ? this.state.tasks[id] : undefined
    if (!task || this.unpublishedImports.has(id)) throw new AppError(404, 'task-not-found', '找不到该任务')
    return task
  }

  private dirtyMessages(taskId: string): void {
    this.messagesRevisions.set(taskId, (this.messagesRevisions.get(taskId) ?? 0) + 1)
  }

  private dirtyStatic(taskId: string): void {
    this.staticRevisions.set(taskId, (this.staticRevisions.get(taskId) ?? 0) + 1)
    this.detailStaticCache.delete(taskId)
  }

  private touch(
    task: AcpTask,
    write: 'soon' | 'progress' = 'soon',
    options?: {
      preserveUpdatedAt?: boolean
      /** The caller changed no row. */
      messagesUnchanged?: boolean
      staticUnchanged?: boolean
    },
  ): void {
    task.revision++
    if (!options?.preserveUpdatedAt) task.summary.updatedAt = this.now()
    if (write === 'soon') this.unwritten.add(task.summary.id)
    if (!options?.messagesUnchanged) this.dirtyMessages(task.summary.id)
    if (!options?.staticUnchanged) this.dirtyStatic(task.summary.id)
  }

  /** A turn whose running output may wait for `lag`: nothing about it is being stopped, woken or queued. */
  private batchable(run: Run | undefined): run is Run {
    return run !== undefined && !run.cancelRequested && !run.reactivePhase && !run.queue
  }

  /**
   * Running output reached the session's rows in place, so whatever reads or settles them next sees it; the session's
   * revision, snapshot and notice follow within `OUTPUT_NOTIFY_MS`. `dirty` is false when the output changed nothing.
   */
  private lag(task: AcpTask, dirty: boolean): void {
    const taskId = task.summary.id
    const pending = this.lagging.get(taskId)
    if (pending) {
      pending.dirty ||= dirty
      return
    }
    const timer = setTimeout(() => this.catchUp(taskId), OUTPUT_NOTIFY_MS)
    timer.unref()
    this.lagging.set(taskId, { task, timer, dirty })
  }

  private catchUp(taskId: string): void {
    const pending = this.lagging.get(taskId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.lagging.delete(taskId)
    if (this.state.tasks[taskId] !== pending.task) return
    if (pending.dirty) {
      this.touch(pending.task, 'progress', { staticUnchanged: true })
      this.markProgress(taskId)
    }
    this.notify(taskId)
  }

  /** For a caller that records and announces the session itself. The rows it changed show from here on. */
  private dropLag(taskId: string): void {
    const pending = this.lagging.get(taskId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.lagging.delete(taskId)
    if (pending.dirty) this.dirtyMessages(taskId)
  }

  private openApprovals(taskId: string): Approval[] {
    const task = this.state.tasks[taskId]
    return [...this.permissions.values()]
      .filter(item => item.taskId === taskId && !item.claimed)
      .map(({ approval, child }) => {
        const row = task && child ? this.childRow(task, child) : undefined
        // The pending request names its tracked child. Equal display names can belong to different rows.
        return row?.subagent ? { ...approval, subagent: row.subagent.title, subagentId: row.id } : approval
      })
  }

  /** Whether a session started with this context gets `propose_memory`: only where the Host takes proposals. */
  private proposing(agentContext: AgentExecutionContext | undefined): boolean {
    return agentContext?.proposals === true && this.options.proposeMemory !== undefined
  }

  /**
   * Hands the Host what the session's server has written since the last read, one proposal per line, in order. The
   * session is the directory's; only `content` and `reason` come from the file. A refused line is still read.
   */
  private collectProposals(taskId: string): void {
    const previous = this.proposalReads.get(taskId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const task = this.state.tasks[taskId]
      const propose = this.options.proposeMemory
      const board = task?.acp.workProposals === true ? this.options.proposeWork : undefined
      if (!task || !((task.acp.proposals && propose) || board)) return
      // What the session had done when the lines were written, taken before anything else can change it.
      const turn = proposalTurn(task)
      const from = { line: task.acp.proposalsRead ?? 0, offset: task.acp.proposalsOffset ?? 0 }
      const { lines, next, skipped } = await readProposals(skillsDirectory(this.options.dataDir, taskId), from)
      for (const reason of skipped) this.limits.log(`${this.agent.name} 会话 ${taskId} 的一条提议无效，已跳过：${reason}`)
      if (next.line === from.line && next.offset === from.offset) return
      for (const line of lines) {
        const common = {
          sessionId: taskId,
          ...(turn.messageId ? { messageId: turn.messageId } : {}),
          external: turn.external || task.acp.unattended === true,
          key: `line:${line.index}`,
        }
        const schedule = task.acp.proposals ? this.options.proposeSchedule : undefined
        const memory = task.acp.proposals ? propose : undefined
        const handed =
          line.kind === 'todo' || line.kind === 'card'
            ? board
              ? board({ ...common, ...(line.kind === 'todo' ? { todo: line.todo } : { card: line.card }) })
              : Promise.reject(new Error('The board cannot be proposed to here.'))
            : line.kind === 'schedule'
              ? schedule
                ? schedule({ ...common, name: line.name, plan: line.plan, prompt: line.prompt })
                : Promise.reject(new Error('Schedules cannot be proposed here.'))
              : memory
                ? memory({ ...common, content: line.content, ...(line.reason ? { reason: line.reason } : {}) })
                : Promise.reject(new Error('Memories cannot be proposed here.'))
        const ok = await handed.then(
          () => true,
          (error: unknown) => {
            // The Host's reasons never quote the proposal.
            this.limits.log(`${this.agent.name} 会话 ${taskId} 的提议没有收下：${clip(this.redact(message(error)), 200)}`)
            return false
          },
        )
        // The board's tools wait for this before they answer the agent: taken or not, never why.
        if (line.kind === 'todo' || line.kind === 'card')
          await writeAnswer(skillsDirectory(this.options.dataDir, taskId), line.index, ok).catch(() => {})
      }
      const current = this.state.tasks[taskId]
      if (!current) return
      current.acp.proposalsRead = next.line
      current.acp.proposalsOffset = next.offset
      this.mark(taskId)
    })
    const settled = next.catch(() => {})
    this.proposalReads.set(taskId, settled)
    void settled.then(() => {
      if (this.proposalReads.get(taskId) === settled) this.proposalReads.delete(taskId)
    })
  }

  /**
   * Hands the Host each whole `send_to_members` call the session's server has written since the last read, in order,
   * and writes the Host's word back for the server to answer the agent: the round's number or why it was refused.
   */
  private collectRounds(taskId: string): void {
    const previous = this.roundReads.get(taskId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const task = this.state.tasks[taskId]
      const dispatch = this.options.dispatchTeam
      const note = this.options.noteTeam
      if (!task?.acp.workProposals || !this.teamTools()) return
      const turn = proposalTurn(task)
      const directory = skillsDirectory(this.options.dataDir, taskId)
      const from = { line: task.acp.roundsRead ?? 0, offset: task.acp.roundsOffset ?? 0 }
      const { calls, notes, refused, next: after } = await readRounds(directory, from)
      if (after.line === from.line && after.offset === from.offset) return
      for (const first of refused)
        await writeRoundAnswer(directory, first, false, 'Not sent: the round was not in the expected form.').catch(() => {})
      // A member's notes: the Host's word on each, which never repeats the note.
      for (const call of notes) {
        const answer = note
          ? await note({
              sessionId: taskId,
              ...(turn.messageId ? { messageId: turn.messageId } : {}),
              kind: call.note.kind,
              text: call.note.text,
              ...(call.note.files ? { files: call.note.files } : {}),
              key: `note:${call.first}`,
            }).then(
              ({ text }) => ({ ok: true, text }),
              (error: unknown) => ({ ok: false, text: clip(message(error), 300) || 'Not noted.' }),
            )
          : { ok: false, text: 'Not noted: this conversation cannot write to a team.' }
        await writeRoundAnswer(directory, call.first, answer.ok, answer.text).catch(() => {})
      }
      for (const call of calls) {
        if (!dispatch) {
          await writeRoundAnswer(directory, call.first, false, 'Not sent: this conversation cannot send work to a team.').catch(() => {})
          continue
        }
        const answer = await dispatch({
          sessionId: taskId,
          ...(turn.messageId ? { messageId: turn.messageId } : {}),
          sends: call.sends,
          key: `round:${call.first}`,
        }).then(
          ({ round }) => ({
            ok: true,
            text: `Sent as round ${round}. Each member works on it in its own session; the results come back here as one message once every one has ended, so do not wait or poll.`,
          }),
          (error: unknown) => ({ ok: false, text: clip(message(error), 300) || 'Not sent.' }),
        )
        if (!answer.ok) this.limits.log(`${this.agent.name} 会话 ${taskId} 的一轮团队派活没有发出：${clip(this.redact(answer.text), 200)}`)
        await writeRoundAnswer(directory, call.first, answer.ok, answer.text).catch(() => {})
      }
      const current = this.state.tasks[taskId]
      if (!current) return
      current.acp.roundsRead = after.line
      current.acp.roundsOffset = after.offset
      this.mark(taskId)
    })
    const settled = next.catch(() => {})
    this.roundReads.set(taskId, settled)
    void settled.then(() => {
      if (this.roundReads.get(taskId) === settled) this.roundReads.delete(taskId)
    })
  }

  /** As `clearProposals`, for the rounds file. */
  private async clearRounds(taskId: string): Promise<void> {
    await this.roundReads.get(taskId)
    const task = this.state.tasks[taskId]
    const offset = task?.acp.roundsOffset ?? 0
    if (!task || offset === 0 || !(await clearTakenRounds(skillsDirectory(this.options.dataDir, taskId), offset))) return
    task.acp.roundsCleared = task.acp.roundsRead ?? 0
    task.acp.roundsOffset = 0
    this.mark(taskId)
  }

  /** Reads the proposals file every 200 ms for up to 20 s while a board proposal of the session is in flight. */
  private watchProposals(taskId: string): void {
    if (this.proposalWatches.has(taskId)) return
    const until = this.clock() + 20_000
    const tick = () => {
      const task = this.state.tasks[taskId]
      const flying = task?.messages.some(
        item => item.role === 'tool' && boardTool(item) && (item.state === 'running' || item.state === 'awaiting-approval'),
      )
      if (!task || !flying || this.clock() >= until || this.closed) {
        this.proposalWatches.delete(taskId)
        return
      }
      this.collectProposals(taskId)
      this.collectRounds(taskId)
      this.proposalWatches.set(taskId, setTimeout(tick, 200))
    }
    this.proposalWatches.set(taskId, setTimeout(tick, 100))
  }

  /**
   * Before the session's servers start, nothing writes the proposals file: once the Host has taken every line, empty it,
   * so their text stays only in the Host's own records. The lines taken still count toward the session's limit.
   */
  private async clearProposals(taskId: string): Promise<void> {
    await this.proposalReads.get(taskId)
    const task = this.state.tasks[taskId]
    const offset = task?.acp.proposalsOffset ?? 0
    if (!task || offset === 0 || !(await clearTakenProposals(skillsDirectory(this.options.dataDir, taskId), offset))) return
    task.acp.proposalsCleared = task.acp.proposalsRead ?? 0
    task.acp.proposalsOffset = 0
    this.mark(taskId)
  }

  private notify(sessionId?: string): void {
    this.notifications.notify(sessionId)
  }

  private securityEvent(event: HarnessSecurityEvent): void {
    try {
      this.options.securityEvent?.(event)
    } catch {
      /* The Host audits these; a failure never blocks the session. */
    }
  }

  private enter(counts: Map<string, number>, key: string): void {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  private leave(counts: Map<string, number>, key: string): void {
    const count = (counts.get(key) ?? 1) - 1
    if (count > 0) counts.set(key, count)
    else counts.delete(key)
  }

  /** Runs one of Latch's own mode changes. Until it settles, the agent may report the mode it leaves or the requested one. */
  private async changeMode(taskId: string, allowed: Array<string | undefined>, work: (change: ModeChange) => Promise<void>): Promise<void> {
    const change: ModeChange = { allowed }
    let open = this.changes.get(taskId)
    if (!open) this.changes.set(taskId, (open = new Set()))
    open.add(change)
    try {
      await work(change)
    } finally {
      open.delete(change)
      if (!open.size && this.changes.get(taskId) === open) this.changes.delete(taskId)
    }
  }

  private async workspace(input: string | undefined): Promise<string> {
    const target = input ?? this.workspaceRoot
    if (typeof target !== 'string' || !isAbsolute(target))
      throw new AppError(400, 'workspace-unavailable', '工作目录必须是 已添加的项目目录')
    const real = await realpath(target).catch(() => undefined)
    const roots = (this.options.workspaces?.() ?? [this.workspaceRoot]).map(root => resolve(root))
    if (real) for (const root of roots) if ((await realpath(root).catch(() => undefined)) === real) return root
    throw new AppError(400, 'workspace-unavailable', '工作目录不是 已添加的项目目录，或目录已不存在')
  }

  private async assertWorkspace(task: AcpTask): Promise<void> {
    if (!(await this.stillListed(task))) throw workspaceChanged()
  }

  /**
   * Whether a session may still work where it started. One that recorded folders needs its project in `projects()`
   * with each of them (same ID and real path, and for the folders the agent receives the real path it was given); a
   * different primary folder now does not matter. One without folders needs its directory among `workspaces()`.
   */
  private async matchProjectFolderPath(
    project: { folders: ReadonlyArray<ProjectFolder>; worktreePaths?: Readonly<Record<string, readonly string[]>> },
    listed: ProjectFolder,
    path: string,
  ): Promise<{ real: string; resolved: string } | undefined> {
    const real = await realpath(path).catch(() => undefined)
    if (!real) return undefined
    const listedReal = await realpath(listed.path).catch(() => undefined)
    if (listedReal && real === listedReal) return { real, resolved: resolve(listed.path) }
    const allowed = project.worktreePaths?.[listed.id]
    if (!allowed?.length) return undefined
    for (const candidate of allowed) {
      const candidateReal = await realpath(candidate).catch(() => undefined)
      if (candidateReal && real === candidateReal) return { real, resolved: resolve(candidate) }
    }
    return undefined
  }

  private async stillListed(task: AcpTask): Promise<boolean> {
    const { workspaceId, folders } = task.summary
    // A session brought in works in a directory at or below the primary folder: it must still be the one it was then.
    const imported = task.acp.imported
    if (imported) {
      const real = await realpath(task.acp.cwd).catch(() => undefined)
      const root = folders?.[0] && (await realpath(folders[0].path).catch(() => undefined))
      if (!real || !root || real !== imported.cwd || (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)))
        return false
    }
    if (folders === undefined)
      return this.workspace(task.acp.cwd).then(
        () => true,
        () => false,
      )
    const project = workspaceId === undefined ? undefined : this.options.projects?.().find(item => item.id === workspaceId)
    if (!project || !folders.length) return false
    const passed = task.acp.folders ?? []
    for (const [index, folder] of folders.entries()) {
      const listed = project.folders.find(item => item.id === folder.id)
      const matched = listed && (await this.matchProjectFolderPath(project, listed, folder.path))
      if (!matched) return false
      if (index > 0 && task.acp.folderVia !== undefined && passed[index - 1] !== matched.real) return false
    }
    return true
  }

  /**
   * The project a new session records, for a harness that takes a project's folders. `workspaceId` must name a project
   * in `projects()` whose primary folder (or one of its Host-authorized worktree paths) is at `cwd`; `folders[0]` must
   * be that folder and every folder one of the project's (same ID and real path or Host-authorized worktree path).
   * Undefined when the input names no project or the profile takes no folders.
   */
  private async scopeOf(
    input: { workspaceId?: unknown; folders?: unknown; startFolderId?: unknown },
    cwd: string,
  ): Promise<Scope | undefined> {
    const take = this.selection.profile?.folders
    if (!take || (input.workspaceId === undefined && input.folders === undefined)) return undefined
    const requested = input.folders
    if (typeof input.workspaceId !== 'string' || !Array.isArray(requested) || !requested.length || requested.length > 64)
      throw scopeUnavailable()
    const project = this.options.projects?.().find(item => item.id === input.workspaceId)
    if (!project?.folders.length) throw scopeUnavailable()
    let startListed: ProjectFolder | undefined
    let primaryMatch: { real: string; resolved: string } | undefined
    if (typeof input.startFolderId === 'string') {
      const explicit = project.folders.find(item => item.id === input.startFolderId)
      if (explicit) {
        primaryMatch = await this.matchProjectFolderPath(project, explicit, cwd)
        if (primaryMatch) startListed = explicit
      }
    } else {
      primaryMatch = await this.matchProjectFolderPath(project, project.folders[0]!, cwd)
      if (primaryMatch) {
        startListed = project.folders[0]!
      } else {
        const firstId = isObject(requested[0]) ? (requested[0] as { id?: unknown }).id : undefined
        const candidate = typeof firstId === 'string' ? project.folders.find(item => item.id === firstId) : undefined
        const allowed = candidate ? project.worktreePaths?.[candidate.id] : undefined
        if (candidate && allowed?.length) {
          const real = await realpath(cwd).catch(() => undefined)
          if (real) {
            for (const path of allowed) {
              const candidateReal = await realpath(path).catch(() => undefined)
              if (candidateReal && real === candidateReal) {
                primaryMatch = { real, resolved: resolve(path) }
                startListed = candidate
                break
              }
            }
          }
        }
      }
    }
    if (!startListed || !primaryMatch) throw scopeUnavailable()
    const primary = primaryMatch.real
    const folders: ProjectFolder[] = []
    const paths: string[] = []
    for (const [index, folder] of (requested as unknown[]).entries()) {
      const { id, path } = (isObject(folder) ? folder : {}) as { id?: unknown; path?: unknown }
      if (typeof id !== 'string' || typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw scopeUnavailable()
      const listed = project.folders.find(item => item.id === id)
      if (!listed || folders.some(item => item.id === id) || (index === 0 && listed !== startListed)) throw scopeUnavailable()
      const matched = await this.matchProjectFolderPath(project, listed, path)
      if (!matched) throw scopeUnavailable()
      if (index === 0) {
        folders.push({ id, path: cwd })
        continue
      }
      // ACP asks clients to leave out the session directory and repeats; folders of one project never are either.
      if (matched.real === primary || paths.includes(matched.real)) throw scopeUnavailable()
      folders.push({ id, path: matched.resolved })
      paths.push(matched.real)
    }
    if (take.via === 'args') {
      if (paths.length > take.maxExtra)
        throw new AppError(
          409,
          'harness-folder-limit',
          `${this.agent.name} 最多使用 ${take.maxExtra + 1} 个文件夹，这个项目有 ${folders.length} 个，会话没有开始`,
        )
      // The harness splits the value on commas, so such a path would name other directories.
      if (paths.some(path => path.includes(',')))
        throw new AppError(400, 'workspace-folder-chars', '文件夹路径不能包含逗号、* 或 ?：部分 Agent 会把它们当作分隔符或通配符。')
    }
    return { workspaceId: project.id, folders, ...(paths.length ? { passed: { via: take.via, paths } } : {}) }
  }

  // ---- permission profile ---------------------------------------------------------------------------------------

  /** The name of whoever reads the profile's project configuration. */
  private harnessName(): string {
    return this.selection.preset?.name ?? this.agent.name
  }

  private projectConfigChanged(): AppError {
    return new AppError(409, 'project-config-changed', `项目中的 ${this.harnessName()} 配置与会话启动时不同，该会话不能继续。请新建会话。`)
  }

  /**
   * The configuration the profile names, found from `cwd` and from each folder in `passed` upwards; undefined when the
   * profile names none. With other folders the profile's own folder configuration counts in all of them.
   */
  private async projectConfig(cwd: string, passed?: LaunchFolders): Promise<ProjectConfig | undefined> {
    assertAccountWorkspace(this.agent, cwd, passed?.paths)
    const profile = this.selection.profile
    const names = new Set(profile?.projectConfigPaths ?? [])
    if (passed && profile?.folders?.via === 'acp') for (const name of profile.folders.configPaths) names.add(name)
    if (!names.size) return undefined
    return fingerprintProjectConfig(passed ? [cwd, ...passed.paths] : cwd, [...names], profile?.projectConfigManaged)
  }

  /** Why a new session's launch is not the previewed one: its definition, the folders it passes, or the project configuration. */
  private launchRefusal(expected: string, launch: Launch, passed: LaunchFolders | undefined): AppError {
    const previewed = this.previews.get(expected)
    if (!previewed || previewed.definitionHash !== launch.definitionHash) return definitionChanged()
    return previewed.folders === foldersKey(passed) ? this.projectConfigChanged() : workspaceChanged()
  }

  private foldersUnsupported(starting: boolean): AppError {
    const name = this.agent.name
    return new AppError(
      409,
      'agent-folders-unsupported',
      starting
        ? `${name} 的当前版本没有声明支持多个文件夹，会话没有开始。请更新它，或使用只有一个文件夹的项目。`
        : `${name} 的当前版本没有声明支持多个文件夹，本轮没有发送。请更新它，或在只有一个文件夹的项目中新建会话。`,
    )
  }

  /** Arguments that pass the other folders, after the definition's own. */
  private folderArgs(passed: LaunchFolders | undefined): string[] {
    const take = this.selection.profile?.folders
    if (passed?.via !== 'args' || take?.via !== 'args') return []
    return passed.paths.flatMap(path => [take.flag, path])
  }

  /**
   * What a new process would launch now. The resolved path is part of the fingerprint, and so is the digest of
   * `project`; without project configuration both hashes are the definition's.
   */
  private currentLaunch(project?: ProjectConfig, passed?: LaunchFolders, route?: ModelRoute, mode?: string, account?: string): Launch {
    // Before the command is even looked up: a definition of a preset Latch no longer has starts nothing.
    if (isRetiredAgentPreset(this.agent.presetId)) throw harnessRetired(this.agent.name)
    const command = resolveCommand(this.agent.command)
    if (!command)
      throw new AppError(
        503,
        'agent-not-found',
        `未找到命令 ${this.agent.command}。请先安装 ${this.agent.name}，或在设置中填写可执行文件的绝对路径。`,
      )
    // The program confirmed on this Mac, and no other: a command that now resolves elsewhere waits for a new confirmation.
    if (this.agent.confirmedCommand !== undefined && command !== this.agent.confirmedCommand) throw commandMoved(this.agent.name)
    if (this.agent.confirmedCommand === undefined && this.limits.requireConfirmedCommand) throw commandUnconfirmed(this.agent.name)
    return this.launchOf(command, this.agent.args, this.selection, project, passed, route, mode, this.bindingOf(account))
  }

  /** The fingerprint of one definition's launch: the program, its arguments and variables, its profile, and the session's own parts. */
  private launchOf(
    command: string,
    args: readonly string[],
    selection: ReturnType<typeof selectProfile>,
    project?: ProjectConfig,
    passed?: LaunchFolders,
    route?: ModelRoute,
    mode?: string,
    account?: AccountBindingRecord,
  ): Launch {
    const profile = selection.profile?.permission
    const definition = {
      resolvedCommand: command,
      args: [...args],
      definitionEnv: this.agent.env,
      accountDirectory: this.agent.accountDirectory,
      ...(this.agent.sharedSessions ? { sharedSessions: this.agent.sharedSessions } : {}),
      ...(selection.profile ? { presetId: selection.profile.presetId } : {}),
      profileVersion: selection.profile?.version ?? 1,
      ...(profile?.inheritEnv ? { inheritEnv: profile.inheritEnv } : {}),
      programs: programPaths(profile),
      ...this.runningCode(command, selection.profile),
    }
    const definitionHash = launchHash(definition)
    const routed = this.launchRoute(route, selection)
    const processMode = selection.profile?.processMode
    const chosen = mode ?? profile?.expectedMode
    const launchMode = processMode && (!processMode.only || chosen === processMode.only) ? chosen : undefined
    // Another account is the session's, not the definition's: only the launch counts it.
    const hash =
      project?.digest || passed || routed || launchMode || account
        ? launchHash({
            ...definition,
            ...(project?.digest ? { projectConfig: project.digest } : {}),
            ...(passed ? { folders: passed } : {}),
            ...(routed ? { route: routed } : {}),
            ...(launchMode ? { launchMode } : {}),
            ...(account
              ? {
                  account: {
                    id: account.id,
                    ...(account.accountDirectory !== undefined ? { accountDirectory: account.accountDirectory } : {}),
                    ...(account.sharedSessions ? { sharedSessions: account.sharedSessions } : {}),
                  },
                }
              : {}),
          })
        : definitionHash
    return {
      command,
      hash,
      definitionHash,
      ...(launchMode ? { launchMode } : {}),
      ...(passed ? { folders: passed } : {}),
      ...(route ? { route } : {}),
      ...(account ? { account: account.id } : {}),
    }
  }

  /** A Host-side record must come from the same account as the process which wrote it. */
  private storeEnvironment(account?: AccountBindingRecord): Record<string, string> {
    const binding = account ?? this.agent
    return binding.accountDirectory === undefined ? inheritedValues(this.profile) : accountEnvironment(binding)
  }

  /**
   * The binding of the account `id` a session runs as; undefined for this definition itself. One the Host no longer
   * offers (removed, turned off, another preset) refuses, so nothing runs as an account the person took away.
   */
  private bindingOf(id: string | undefined): AccountBindingRecord | undefined {
    if (id === undefined || id === this.agent.id) return undefined
    const binding = this.limits.accounts?.binding(id)
    if (!binding || binding.id !== id || binding.presetId !== this.agent.presetId) throw accountUnavailable()
    // Its directories stay on the Host, as this definition's do: nothing its process says repeats them.
    for (const place of [binding.accountDirectory, binding.sharedSessions?.home, binding.sharedSessions?.sqliteHome])
      if (place) this.rememberToken(place, true)
    return binding
  }

  /** What a process of the session runs as, for its environment: the other account's binding, or this definition. */
  private envAccount(id: string | undefined): AccountBindingRecord | AgentRecord {
    return this.bindingOf(id) ?? this.agent
  }

  /**
   * For a program that may run another version it downloaded itself (`selfUpdates`): the Host's digest of that, which a
   * silent update changes. Nothing when it runs itself, so the fingerprint is the one it always was.
   */
  private runningCode(command: string, profile: HarnessProfile | undefined): { runningCode?: string } {
    const read = this.limits.storeAccess?.launchCode
    if (!profile?.selfUpdates || !read) return {}
    let code: string | undefined
    try {
      code = read({ presetId: profile.presetId, command, inherited: this.storeEnvironment() })
    } catch {
      code = undefined
    }
    return code ? { runningCode: code } : {}
  }

  /**
   * Before a profile's `session/load` that may go on with a turn stopped on a tool confirmation (`loadResumesTurn`): the
   * Host's read of the harness's record must say nothing is left, since the harness would go on with that turn by itself,
   * one nobody sent in this session. Without the read, or with any doubt, the session is not opened.
   */
  private async assertLoadSafe(sessionId: string): Promise<void> {
    const profile = this.selection.profile
    if (!profile?.loadResumesTurn) return
    const read = this.limits.storeAccess?.resumeState
    const name = this.agent.name
    if (!read)
      throw new AppError(
        409,
        'harness-resume-unchecked',
        `Latch 读不到 ${name} 自己的会话记录，不能确认重新打开这个会话不会让它自己接着运行，所以没有打开它。清空上下文后可以在这里接着发，或新建会话。`,
      )
    const state = await read({ presetId: profile.presetId, sessionId, inherited: this.storeEnvironment() }).catch(() => 'blocked' as const)
    if (state !== 'clear')
      throw new AppError(
        409,
        'harness-resume-pending-tool',
        `${name} 的这个会话停在一次工具确认上，重新打开会让它不等你发送就接着那一轮。Latch 没有打开它；清空上下文后可以在这里接着发，或在 ${name} 里结束那一轮。`,
      )
  }

  /** A token for one process of the session `key`, kept so that nothing the process says repeats it. */
  private openGateway(key: string, route: ModelRoute): ModelGatewayLease {
    const gateway = this.options.modelGateway
    if (!gateway) throw new AppError(503, 'model-gateway-unavailable', `Latch 现在不能转发模型请求，${this.agent.name} 没有启动。`)
    const lease = gateway.open({ sessionId: key, route })
    this.rememberToken(lease.token)
    return lease
  }

  /**
   * What a `launch` route gives the process: its variables with the token under `tokenEnv`, its arguments, and its files
   * written 0600 by rename into the session's private directory. The profile never sees the token, and nothing it wrote
   * may hold one: a file, an argument or another variable that does is refused before anything starts.
   */
  private async deliverGateway(
    lease: ModelGatewayLease,
    route: ModelRoute,
    sessionTmpDir: string,
    thinking?: AcpRecord['launchThinking'],
  ): Promise<{ env: Record<string, string>; args: string[]; sessionMeta?: Record<string, unknown> } | undefined> {
    const gateway = this.selection.profile?.gateway
    if (gateway?.via !== 'launch') return undefined
    const directory = join(sessionTmpDir, 'gateway')
    const budget = gateway.runtimeBudget?.(this.agent.env)
    const place: GatewayPlace = {
      baseURL: lease.baseURL,
      models: lease.models.map(id => ({ id, ...(lease.modelCapabilities?.[id] ? { capabilities: lease.modelCapabilities[id] } : {}) })),
      ...(budget ? { budget } : {}),
      ...(thinking ? { thinking } : {}),
      file: name => {
        if (!/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(name)) throw new Error(`invalid gateway file name ${clip(name, 64)}`)
        return join(directory, name)
      },
    }
    let catalog: string | undefined
    if (gateway.catalog) {
      const { build, file } = gateway.catalog
      await this.assertPrivateDirectory(this.tmpRoot(), '会话临时根目录')
      await this.assertPrivateDirectory(sessionTmpDir, '会话临时目录')
      await this.makePrivateDirectory(directory, '网关配置目录')
      catalog = await buildGatewayCatalog(this.agent, place.file(file), stdout => build(stdout, place, route))
    }
    const launch = gateway.deliver(place, route, catalog)
    const env = launch.env ?? {}
    const args = launch.args ?? []
    const files = Object.entries(launch.files ?? {})
    const named = new Set(gateway.envNames)
    const holds = (text: string) => text.includes(lease.token) || text.includes('lmg1.')
    if (
      Object.keys(env).some(name => !named.has(name))
      || [...Object.values(env), ...args, ...files.flatMap(([name, text]) => [name, text])].some(holds)
      || (launch.sessionMeta !== undefined && holds(JSON.stringify(launch.sessionMeta)))
    )
      throw new AppError(500, 'model-route-refused', `${this.agent.name} 的转发设置会把凭据写进参数或文件，Latch 没有启动它。`)
    if (files.length) {
      await this.assertPrivateDirectory(this.tmpRoot(), '会话临时根目录')
      await this.assertPrivateDirectory(sessionTmpDir, '会话临时目录')
      await this.makePrivateDirectory(directory, '网关配置目录')
      for (const [name, text] of files) await writeFileAtomic(join(directory, name), text)
    }
    return {
      env: { ...env, [tokenEnvOf(gateway, route.wire)]: lease.token },
      args,
      ...(launch.sessionMeta ? { sessionMeta: launch.sessionMeta } : {}),
    }
  }

  /**
   * Points an agent that takes ACP `providers/*` at the gateway, the token in a header that goes nowhere else. One that
   * does not advertise it, or lists no such provider, is refused rather than left on its own login.
   */
  private async setProvider(wire: AgentWire, advertised: boolean, lease: ModelGatewayLease): Promise<void> {
    const gateway = this.selection.profile?.gateway
    if (gateway?.via !== 'providers') return
    const refuse = (why: string) => new AppError(409, 'model-route-refused', `${this.agent.name} ${why}，不能经 Latch 使用这个模型服务。`)
    if (!advertised) throw refuse('这个版本不接受 Latch 设置模型服务')
    const listed = providersList.safeParse(await wire.request('providers/list', {}, this.limits.requestTimeoutMs))
    const slot = listed.success ? listed.data.providers.find(item => item.providerId === gateway.providerId) : undefined
    if (!slot?.supported.includes(gateway.apiType)) throw refuse('没有可以设置的模型服务')
    await wire.request(
      'providers/set',
      {
        providerId: gateway.providerId,
        apiType: gateway.apiType,
        baseUrl: lease.baseURL,
        headers: { authorization: `Bearer ${lease.token}` },
      },
      this.limits.requestTimeoutMs,
    )
  }

  /**
   * The model a session on a `providers` route started with, chosen on its first bind from what the agent lists once it
   * is pointed at the gateway. A model it does not list refuses the turn: the agent offers only models it knows.
   */
  private routeModel(taskId: string): AppError | undefined {
    const task = this.task(taskId)
    const route = task.acp.route
    const gateway = this.selection.profile?.gateway
    if (!route || task.acp.routeModelSet || !gateway || (gateway.via !== 'providers' && !gateway.models)) return undefined
    const option = task.config?.find(item => item.category === 'model')
    const value = option && (gateway.via === 'launch' ? gateway.models?.value(route.model, route.wire) : listedModel(option, route.model))
    if (!option || value === undefined || !option.options.some(item => item.value === value))
      return new AppError(
        409,
        'model-unavailable',
        `${this.agent.name} 没有列出模型「${clip(route.model, 64)}」：经 Latch 时它只用自己认识的模型。这条消息没有发出。`,
      )
    task.acp.routeModelSet = true
    // Initial native model reports are provisional until this route's model is selected.
    delete task.acp.routeThinking
    const others = (task.acp.startConfig ?? []).filter(choice => choice.configId !== option.id)
    task.acp.startConfig =
      option.currentValue === value ? others : [...others, { configId: option.id, value, category: 'model', label: route.model }]
    if (!task.acp.startConfig.length) delete task.acp.startConfig
    this.mark(task.summary.id)
    return undefined
  }

  /**
   * A turn of a session on a route that replied without one request reaching the gateway went elsewhere: the harness used
   * its own login or configuration. It is said in the session and recorded; the session goes on.
   */
  private checkRoute(run: Run, live: Live, notes: string[]): void {
    const task = this.state.tasks[run.taskId]
    if (!task?.summary.modelRoute || !live.gateway || run.gatewayMark === undefined) return
    if (live.gateway.requests() > run.gatewayMark) return
    const from = task.messages.findIndex(message => message.id === run.userMessageId)
    if (!task.messages.slice(from + 1).some(message => message.role === 'assistant' && message.text.trim())) return
    notes.push(`这一轮没有经过 Latch：${this.accountName(live.account)} 可能用了它自己的登录或配置，这一轮的内容可能发给了别的服务。`)
    task.summary.modelRoute = { ...task.summary.modelRoute, bypassed: true }
    this.mark(run.taskId)
    void Promise.resolve(this.options.securityEvent?.({ type: 'model-route-bypassed', sessionId: run.taskId })).catch(() => {})
  }

  /**
   * What a turn on a route sent through Latch, as the gateway counted it, with the model the session had chosen named
   * the way the service names it: the option's value or name matched to the token's models, else the route's model.
   */
  private routedTurn(run: Run, task: AcpTask): (RoutedTurn & { failure?: string }) | undefined {
    const lease = run.live?.gateway
    if (!lease || run.gatewayMark === undefined || !task.acp.route) return undefined
    const turn = lease.takeTurn()
    if (!turn.requests) return undefined
    const option = task.config?.find(item => item.category === 'model')
    const current = option?.options.find(item => item.value === option.currentValue)
    const gateway = this.selection.profile?.gateway
    const exact =
      gateway?.via === 'launch' && gateway.models && option ? gateway.models.id(option.currentValue, task.acp.route.wire) : undefined
    const keys = [option?.currentValue, current?.name].flatMap(value => (value ? [modelIdKey(value)] : []))
    const chosen =
      (gateway?.via === 'launch' && gateway.models ? exact : lease.models.find(model => keys.includes(modelIdKey(model))))
      ?? option?.currentValue
      ?? task.acp.route.model
    // Cut, not clipped with a note: the store reads back at most 200 characters.
    return { ...turn, chosen: chosen.slice(0, 200) }
  }

  /** The options an agent reported, as its session offers them: on a route, only models its process's token may use. */
  private offered(task: AcpTask, options: SessionConfigOption[], lease = this.lives.get(task.summary.id)?.gateway): SessionConfigOption[] {
    const gateway = this.selection.profile?.gateway
    const modelValue = options.find(option => option.category === 'model')?.currentValue
    const allowed = this.gatewayThinkingAllowed(task, modelValue ?? null)
    const selectingInitialModel = task.acp.startConfig?.some(
      choice => choice.category === 'model' || choice.configId === options.find(option => option.category === 'model')?.id,
    )
    if (task.acp.routeModelSet && !selectingInitialModel && task.acp.route && gateway?.via === 'launch' && gateway.thinkingAllowed) {
      const reported = options.find(option => option.category === 'thought_level')
      const prior = task.acp.routeThinking ?? task.config?.find(option => option.category === 'thought_level')?.currentValue
      if (allowed && reported && !this.gatewayThinkingAllowed(task, modelValue ?? null, reported.currentValue))
        task.acp.routeThinking = clip(reported.currentValue, 200)
      else if (prior && !this.gatewayThinkingAllowed(task, modelValue ?? null, prior)) task.acp.routeThinking = prior
      else if (
        allowed
        && reported?.options.some(item => item.value === reported.currentValue)
        && this.gatewayThinkingAllowed(task, modelValue ?? null, reported.currentValue)
      )
        task.acp.routeThinking = reported.currentValue
    }
    const hidden = task.acp.route && gateway?.via === 'launch' ? gateway.hiddenConfig : undefined
    const governed = this.governedThinking(task, modelValue, lease)
    const modes = this.withProcessMode(
      this.lives.get(task.summary.id),
      task.acp.acpSessionId,
      options.flatMap(option => {
        if (hidden?.includes(option.id)) return []
        if (option.category !== 'thought_level') return [option]
        if (!allowed) return []
        const choices = option.options.filter(item => this.gatewayThinkingAllowed(task, modelValue ?? null, item.value))
        if (!choices.length) return []
        if (!governed) return [{ ...option, options: choices }]
        const declared = declaredThinking({ ...option, options: choices }, governed.levels, governed.fallback)
        this.noteGatewayThinking(lease, governed, declared?.currentValue)
        return declared ? [declared] : []
      }),
    )
    if (governed && !options.some(option => option.category === 'thought_level')) this.noteGatewayThinking(lease, governed, undefined)
    return this.withLaunchThinking(
      task.acp.route && gateway && lease
        ? routedOptions(modes, lease.models, gateway.via, gateway.via === 'launch' ? gateway.models : undefined, task.acp.route.wire)
        : modes,
      this.launchThinkingChanges.get(task.summary.id)?.selected ?? task.acp.launchThinking,
    )
  }

  /** The routed model and its levels when the gateway decides what thinking goes to it (`gatewayThinkingLevels`). */
  private governedThinking(
    task: AcpTask,
    modelValue: string | undefined,
    lease: ModelGatewayLease | undefined,
  ): { model: string; levels: readonly string[]; fallback: string } | undefined {
    const route = task.acp.route
    const gateway = this.selection.profile?.gateway
    if (!route || !lease || gateway?.via !== 'launch' || !gateway.defaultThinking) return undefined
    const named = modelValue === undefined ? route.model : gateway.models ? gateway.models.id(modelValue, route.wire) : modelValue
    const model = named && lease.models.includes(named) ? named : undefined
    if (!model) return undefined
    const levels = gatewayThinkingLevels({
      entry: route.wire,
      ...(route.upstream ? { upstream: route.upstream } : {}),
      ...(lease.modelCapabilities?.[model]?.thinking ? { levels: lease.modelCapabilities[model]!.thinking } : {}),
    })
    return levels ? { model, levels, fallback: gateway.defaultThinking } : undefined
  }

  /**
   * Tells the gateway what the person chose for the model, so that 默认 sends no level of the harness's own: anything
   * else is a level the model declares. A lease that refuses (closed, or its service changed) leaves the gateway as it
   * was; the next turn's lease is told again when the session reports.
   */
  private noteGatewayThinking(
    lease: ModelGatewayLease | undefined,
    governed: { model: string; fallback: string },
    value: string | undefined,
  ): void {
    try {
      lease?.setThinking?.(governed.model, value === undefined || value === governed.fallback ? null : value)
    } catch {
      // The control offers only declared levels; a lease that went away is renewed with the next process.
    }
  }

  private gatewayThinkingAllowed(task: AcpTask, value?: string | null, level?: string): boolean {
    const route = task.acp.route
    const gateway = this.selection.profile?.gateway
    if (!route || gateway?.via !== 'launch' || !gateway.thinkingAllowed) return true
    if (value === null) return false
    const current = value ?? task.config?.find(option => option.category === 'model')?.currentValue
    const model = current && gateway.models ? gateway.models.id(current, route.wire) : current
    if (current !== undefined && model === undefined) return false
    if (!model && task.acp.routeModelSet) return false
    return gateway.thinkingAllowed(model ?? route.model, route.wire, level)
  }

  private assertGatewayThinking(task: AcpTask, value?: string, thinking?: string): void {
    const retained = thinking ?? task.acp.routeThinking ?? task.config?.find(option => option.category === 'thought_level')?.currentValue
    if (this.gatewayThinkingAllowed(task, value, retained)) return
    if (retained && retained !== 'off' && retained !== 'default')
      throw new AppError(
        409,
        'gateway-thinking-unsupported',
        `${this.agent.name} 无法把已记录的思考档位「${clip(this.redact(retained), 64)}」应用到这个服务模型。请重新选择有效档位或支持它的模型，也可新建会话。`,
      )
  }

  private withProcessMode(live: Live | undefined, sessionId: string | undefined, options: SessionConfigOption[]): SessionConfigOption[] {
    if (!this.selection.profile?.processMode) return options
    const fromMode = this.selection.profile.processMode.fromMode
    if (fromMode)
      return options.map(option => (option.category === 'mode' || option.id === 'mode' ? fromMode(option, live?.launchMode) : option))
    const value = sessionId && live?.processModes?.get(sessionId)
    const other = options.filter(option => option.category !== 'mode' && option.id !== 'mode')
    return value
      ? [
          ...other,
          {
            id: 'mode',
            name: '权限',
            category: 'mode',
            currentValue: value,
            options: (this.profile?.modeLadder ?? []).map(mode => ({ value: mode, name: mode })),
          },
        ]
      : other
  }

  /** The variables a `launch` route sets, the token's among them, without their values, for what a launch shows. */
  private gatewayNames(wire: ModelRoute['wire']): Record<string, string> {
    const gateway = this.selection.profile?.gateway
    return gateway?.via === 'launch' ? Object.fromEntries([tokenEnvOf(gateway, wire), ...gateway.envNames].map(name => [name, ''])) : {}
  }

  /** What a launch on `route` records of it, or a refusal when this harness cannot be pointed at the gateway that way. */
  private launchRoute(route: ModelRoute | undefined, selection = this.selection): LaunchRoute | undefined {
    if (!route) return undefined
    const gateway = selection.profile?.gateway
    if (!gateway?.wires.includes(route.wire))
      throw new AppError(400, 'model-route-unsupported', `${this.agent.name} 不能经 Latch 使用这个模型服务`)
    const base = {
      providerId: route.providerId,
      origin: route.origin,
      wire: route.wire,
      ...(route.upstream ? { upstream: route.upstream } : {}),
      // Where else the session's requests may go is part of what it launches; without any the fingerprint is unchanged.
      ...(route.fallbacks ? { fallbacks: route.fallbacks } : {}),
    }
    if (gateway.via === 'providers') return { ...base, via: 'providers', names: [gateway.providerId, gateway.apiType] }
    return {
      ...base,
      via: 'launch',
      names: [tokenEnvOf(gateway, route.wire), ...gateway.envNames].sort(),
      templates: { ...gateway.templates },
    }
  }

  private assertConfirmed(confirmed: Confirmed): asserts confirmed is Confirmed & { launchHash: string } {
    if (!confirmed.launchHash) throw new AppError(409, 'l3-confirmation-missing', '此会话创建于安全升级之前，不能继续。请新建会话。')
  }

  /** The launch of a session in `cwd` with the folders it passes, unless it is no longer the one on record. */
  private async assertLaunch(cwd: string, confirmed: Confirmed, nextMode?: string, preloaded?: ProjectConfig): Promise<Launch> {
    this.assertConfirmed(confirmed)
    const project = preloaded ?? (await this.projectConfig(cwd, confirmed.folders))
    const launch = this.currentLaunch(project, confirmed.folders, confirmed.route, confirmed.launchMode, confirmed.account)
    if (launch.hash === confirmed.launchHash || (!confirmed.account && this.carryMoved(confirmed, launch, project)))
      return nextMode === undefined
        ? launch
        : this.launchOf(
            launch.command,
            this.agent.args,
            this.selection,
            project,
            confirmed.folders,
            confirmed.route,
            nextMode,
            this.bindingOf(confirmed.account),
          )
    // A session confirmed before project configuration counted stored only the definition's fingerprint.
    throw launch.definitionHash === (confirmed.definitionHash ?? confirmed.launchHash) ? this.projectConfigChanged() : definitionChanged()
  }

  /**
   * Input to an existing session: refused after drift, without a launch on record, or once the definition changed.
   * The project configuration takes file system reads, so callers check it with `assertLaunch`.
   */
  private assertUsable(task: AcpTask): void {
    if (task.acp.drift) throw permissionDrift()
    this.assertConfirmed(confirmedOf(task.acp))
    const recorded = task.acp.definitionHash ?? task.acp.launchHash
    if (this.currentLaunch().definitionHash !== recorded && this.earlierLaunch()?.definitionHash !== recorded) throw definitionChanged()
  }

  /**
   * The launch of the definition this one was moved from (`AgentRecord.migratedFrom`), computed as that definition
   * computed it: its adapter's command and arguments, its profile, and the same project configuration, folders, route
   * and mode. Undefined when this definition was not moved, or the earlier one cannot be computed now.
   */
  private earlierLaunch(project?: ProjectConfig, passed?: LaunchFolders, route?: ModelRoute, mode?: string): Launch | undefined {
    const from = this.agent.migratedFrom
    if (!from) return undefined
    const command = from.confirmedCommand ?? resolveCommand(from.command)
    if (!command) return undefined
    const { migratedFrom: _moved, confirmedCommand: _confirmed, ...rest } = this.agent
    try {
      return this.launchOf(
        command,
        from.args,
        selectProfile({ ...rest, command: from.command, args: [...from.args] }),
        project,
        passed,
        route,
        mode,
      )
    } catch {
      return undefined
    }
  }

  /**
   * A session confirmed on exactly the definition this one was moved from goes on with this one. The only difference
   * the Host accepts is its own audited move from a preset's adapter to the preset's own program (the adapter drove that
   * same program): the stored fingerprint must equal the earlier definition's launch computed now, with the project
   * configuration, folders, route and mode as they are today, so any other change still refuses the session. A
   * definition the person changed afterwards has no `migratedFrom`, and nothing a session or a device sends reaches here.
   */
  private carryMoved(confirmed: Confirmed, launch: Launch, project: ProjectConfig | undefined): boolean {
    const earlier = this.earlierLaunch(project, confirmed.folders, confirmed.route, confirmed.launchMode)
    if (!earlier || earlier.hash !== confirmed.launchHash) return false
    for (const task of Object.values(this.state.tasks)) {
      if (task.acp.launchHash !== confirmed.launchHash) continue
      // The record alone: the session did nothing, so its place in the list and its revision stay.
      task.acp.launchHash = launch.hash
      task.acp.definitionHash = launch.definitionHash
    }
    this.mark()
    return true
  }

  private expectedMode(task: AcpTask): string | undefined {
    return task.acp.expectedMode ?? this.profile?.expectedMode
  }

  private isModeOption(task: AcpTask, option: SessionConfigOption): boolean {
    return option.category === 'mode' || (task.acp.configSource === 'legacy' && option.id === 'mode')
  }

  private modeOption(task: AcpTask): SessionConfigOption | undefined {
    return task.config?.find(item => this.isModeOption(task, item))
  }

  private permissionView(task: AcpTask): SessionPermission {
    const expected = this.expectedMode(task)
    const known = knownModes(this.profile)
    return {
      level: 'L3',
      enforcer: 'NONE',
      readback:
        this.modeOption(task)?.source === 'launch'
          ? 'none'
          : this.profile?.readback === 'mode' || task.acp.expectedMode !== undefined
            ? 'mode'
            : 'none',
      verifiedDefinition: this.selection.verified,
      approvals: this.profile?.approvals ?? 'prompts',
      ...(expected !== undefined ? { expectedMode: expected } : {}),
      ...(this.profile?.expectedMode !== undefined ? { defaultMode: this.profile.expectedMode } : {}),
      ...(this.profile?.modeTiers ? { modeTiers: structuredClone(this.profile.modeTiers) } : {}),
      ...(this.profile?.modeGlyphs ? { modeGlyphs: structuredClone(this.profile.modeGlyphs) } : {}),
      ...(known ? { knownModes: known } : {}),
      ...(task.acp.drift ? { drift: task.acp.drift } : {}),
      notes: [...this.permissionNotes(task), ...(this.savedRules.get(task.summary.id) ?? [])],
      ...(task.acp.permissionFacts?.length ? { inEffect: [...task.acp.permissionFacts] } : {}),
    }
  }

  /**
   * What the harness's own settings decide for a session just bound: the wire's report in the setup answer
   * (`PERMISSION_FACTS`), and for pi, read by Latch where it may, whether pi trusts the folder's `.pi`.
   */
  private async permissionFacts(result: unknown, cwd: string): Promise<string[] | undefined> {
    // Only Latch's own OpenCode wire writes this; an ACP agent's `_meta` never reaches the permission panel.
    const meta = this.selection.profile?.wire === 'opencode' && isObject(result) ? (result as { _meta?: unknown })._meta : undefined
    const reported = isObject(meta) ? (meta as Record<string, unknown>)[PERMISSION_FACTS] : undefined
    const facts = Array.isArray(reported)
      ? reported.filter((line): line is string => typeof line === 'string' && line.trim() !== '').map(line => clip(this.redact(line), 300))
      : []
    const pi = this.piPlace()
    if (
      pi
      && (await lstat(join(cwd, '.pi')).then(
        info => info.isDirectory(),
        () => false,
      ))
    )
      facts.unshift((await piProjectTrust(pi, cwd)) === 'trusted' ? '.pi 已信任：会加载' : '.pi 未信任：不加载')
    return facts.length ? facts.slice(0, 24) : undefined
  }

  private permissionNotes(task: AcpTask): string[] {
    return [...(this.profile?.notes ?? []), ...(this.selection.notes ?? []), ...(this.settingsNotes.get(task.summary.id) ?? [])]
  }

  private authorizeConsultation(taskId: string, runId: string): void {
    const run = this.runs.get(taskId)
    if (this.closed || run?.id !== runId || run.cancelRequested || !run.authorizeConsultation) throw this.consultationRefusal()
    run.authorizeConsultation()
  }

  private verifyConsultation(taskId: string, binding: Binding): void {
    const { live, acpSessionId } = binding
    const mode = live.processModes?.get(acpSessionId)
    const task = this.task(taskId)
    if (
      !live.consultationRun
      || this.lives.get(taskId) !== live
      || live.wire.stopping
      || live.sessions.get(acpSessionId) !== taskId
      || !live.consultationSessions?.has(acpSessionId)
      || !mode
      || !(DSH_MODES as readonly string[]).includes(mode)
      || mode !== (task.acp.expectedMode ?? task.acp.launchMode ?? this.profile?.expectedMode)
      || task.acp.drift
    )
      throw this.consultationRefusal()
    this.authorizeConsultation(taskId, live.consultationRun)
  }

  /**
   * The session's reported mode must equal the expected one before a prompt. A mismatch, or a mode recorded before
   * the process was restarted, is set once and read back from the response or the agent's notifications; anything
   * short of a confirmed match refuses the turn.
   */
  private async verifyMode(taskId: string, binding: Binding, signal: AbortSignal): Promise<void> {
    const task = this.task(taskId)
    const expected = this.expectedMode(task)
    if (expected === undefined) return
    const option = this.modeOption(task)
    const flag = this.selection.profile?.processMode?.only
    const launched = !flag || (expected === flag) === (binding.live.launchMode === flag)
    // A mode the Harness's own policy forbids (a mark of Latch's own wire) is never asked for: the person sees why.
    const forbidden = option?.options.find(value => value.value === expected)?.unavailable
    if (forbidden && option?.currentValue !== expected) {
      this.securityEvent({ type: 'permission-unverified', sessionId: taskId })
      throw new AppError(409, 'permission-unverified', `${forbidden}，未发送本轮输入。请在「权限」里换一档。`)
    }
    if (launched && option && (option.currentValue !== expected || this.unconfirmed.has(taskId))) {
      try {
        await this.applyMode(taskId, binding, option, expected, signal)
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (error instanceof ConnectionClosed || error instanceof ConnectionStopping) throw error
        // Any other failure leaves the mode unconfirmed, which refuses the turn below.
      }
    }
    const current = this.state.tasks[taskId]
    if (current?.acp.drift) throw permissionDrift()
    if (launched && current && !this.unconfirmed.has(taskId) && this.modeOption(current)?.currentValue === expected) return
    this.securityEvent({ type: 'permission-unverified', sessionId: taskId })
    throw new AppError(409, 'permission-unverified', `无法确认 ${this.agent.name} 已进入预期的权限模式，未发送本轮输入。`)
  }

  private async applyMode(
    taskId: string,
    binding: Binding,
    option: SessionConfigOption,
    value: string,
    signal: AbortSignal,
  ): Promise<void> {
    const legacy = this.legacySelector(this.task(taskId), option)
    const agentValue = this.selection.profile?.processMode?.agentMode?.(value) ?? value
    await this.changeMode(taskId, [value, option.currentValue], async () => {
      const result = await binding.live.wire.request(
        legacy ? 'session/set_mode' : 'session/set_config_option',
        legacy
          ? { sessionId: binding.acpSessionId, modeId: agentValue }
          : { sessionId: binding.acpSessionId, configId: option.id, value: agentValue },
        this.limits.requestTimeoutMs,
        signal,
      )
      const task = this.state.tasks[taskId]
      if (!task) return
      // An empty set_mode response confirms nothing; a legacy agent reports the change with current_mode_update.
      const parsed = configUpdate.safeParse(result)
      if (!legacy && parsed.success) this.reportConfig(task, parsed.data.configOptions)
      this.touch(task)
      this.mark(task.summary.id)
      this.notify(taskId)
    })
  }

  /**
   * A mode the agent reported. Wider than the expected one, or while Latch changes the mode wider than
   * both the mode left and the one requested, ends the session's input for good.
   */
  private observeMode(task: AcpTask, before: string | undefined, value: string): void {
    const taskId = task.summary.id
    const changes = this.changes.get(taskId)
    for (const change of changes ?? []) change.reported = value
    if (value === before || task.acp.drift || this.quiet.has(taskId)) return
    const expected = this.expectedMode(task) ?? before
    const allowed = changes?.size ? [...changes].flatMap(change => change.allowed) : [expected]
    // A stricter mode is kept until the next prompt sets the expected one again.
    if (allowed.some(mode => ['neutral', 'stricter'].includes(classifyMode(this.profile, mode, value)))) return
    this.drift(task, expected, value)
  }

  /** The agent's full option list, from a notification or a set response; its mode is checked like any report. */
  private reportConfig(task: AcpTask, items: unknown[]): void {
    this.configReported(task.summary.id)
    const prior = this.modeOption(task)
    // An agent may send its first configOptions after opening with only legacy selectors.
    const legacy =
      task.config?.filter(item => (item.id === 'mode' || item.id === 'model') && !item.source && this.legacySelector(task, item)) ?? []
    const folded = mergeSelectors(items, legacy, this.latchMarks(), this.hiddenConfig())
    task.config = this.offered(task, folded.options)
    task.acp.configSource = 'options'
    task.acp.legacySelectors = folded.legacySelectors
    this.noteModelOptions(task, task.config)
    // An agent that opened on another model reports the route's once the start switches to it.
    if (task.acp.route && task.acp.startConfig) this.noteServiceOptions(task, task.config, this.lives.get(task.summary.id)?.gateway)
    // ACP makes the category optional, so an option once known as the mode keeps that role under its id.
    if (prior && !this.modeOption(task)) {
      const same = task.config.find(item => item.id === prior.id)
      if (same) same.category = 'mode'
    }
    this.applyModel(task)
    const run = this.runs.get(task.summary.id)
    if (run?.sent) {
      try {
        this.assertGatewayThinking(task)
      } catch (error) {
        if (!(error instanceof AppError)) throw error
        if (!run.cancelRequested) {
          run.notes.push(`${error.message} 已请求停止本轮。`)
          run.live?.gateway?.close()
          this.requestCancel(run, true)
        }
      }
    }
    const mode = this.modeOption(task)
    // A carried legacy mode is still selectable. Only a fresh report can confirm its value or settle a change.
    if (mode && folded.legacySelectors?.includes(mode.id)) return
    const after = mode?.currentValue
    if (after !== undefined) {
      this.unconfirmed.delete(task.summary.id)
      this.observeMode(task, prior?.currentValue, after)
    } else if (prior) {
      // A mode the agent stops reporting could be any mode.
      this.observeMode(task, prior.currentValue, UNREPORTED_MODE)
    }
  }

  /** The agent answered a mode change without taking it: a sent turn is cancelled, and input waits for a confirmed mode. */
  private unverifiedChange(task: AcpTask, value: string): never {
    const taskId = task.summary.id
    const run = this.runs.get(taskId)
    if (run?.sent) {
      run.notes.push(`无法确认 ${this.runAccountName(run)} 已切换到 ${clip(value, 64)} 模式，已取消本轮。`)
      this.requestCancel(run, true)
    }
    this.securityEvent({ type: 'permission-unverified', sessionId: taskId })
    throw new AppError(409, 'permission-unverified', `无法确认 ${this.agent.name} 已切换到所选的权限模式。`)
  }

  /** `subagent`: the name of the subagent that reported the mode, when it was not the session's own agent. */
  private drift(task: AcpTask, expected: string | undefined, observed: string, subagent?: string): void {
    const taskId = task.summary.id
    task.acp.drift = { at: this.now(), observed: clip(observed, 64) }
    task.summary.permissionDrift = true
    // Rejected before the cancel, which would answer them as cancelled.
    for (const permission of [...this.permissions.values()]) {
      if (permission.taskId === taskId) this.closePermission(permission, this.rejection(permission.visible), this.unanswered())
    }
    const change = `${clip(expected ?? '未知', 64)} → ${clip(observed, 64)}`
    const note = subagent
      ? `子 Agent「${subagent}」报告的权限模式比这个会话宽（${change}），已取消本轮并拒绝挂起的询问。该会话不再接受输入，请新建会话。`
      : `检测到权限模式变化（${change}），已取消本轮并拒绝挂起的询问。该会话不再接受输入，请新建会话。`
    const run = this.runs.get(taskId)
    if (run) {
      run.notes.push(note)
      this.requestCancel(run, true)
    } else task.messages.push({ id: randomUUID(), role: 'system', text: note, state: 'failed' })
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(taskId)
    this.securityEvent({ type: 'permission-drift', sessionId: taskId, observedHash: sha256Hex(observed) })
    // The session takes no more input, so its process has nothing left to do once the turn settles.
    const live = this.lives.get(taskId)
    if (live) {
      void (run?.done ?? Promise.resolve()).then(() => {
        if (this.lives.get(taskId) === live) void live.wire.stop('stop', this.limits.stopGraceMs)
      })
    }
  }

  /** The record of an ask that Latch closed for nobody (the turn stopped, the process ended): never a person's rejection. */
  private unanswered(): ToolDecision {
    return { outcome: 'cancelled', at: this.now() }
  }

  private rejection(visible: PermissionOption[]): unknown {
    const option = visible.find(item => item.kind === 'reject_once')
    return option ? selected(option.optionId) : CANCELLED_OUTCOME
  }

  /** Never upgrades a plain allow or reject to a choice that stores a rule inside the agent. */
  private chooseOption(permission: Permission, decision: 'allow' | 'reject', optionId: string | undefined): PermissionOption | undefined {
    if (optionId !== undefined) {
      const option = permission.options.find(item => item.optionId === optionId)
      if (!option) throw new AppError(400, 'approval-option-invalid', '该审批选项不存在')
      if (!isVisibleOption(this.profile, option)) throw new AppError(400, 'approval-option-hidden', '该选项会持久保存授权，Latch 不提供')
      // `visible` is also what the subagent ceiling left, so an option it dropped is refused here too.
      if (!permission.visible.some(item => item.optionId === optionId))
        throw new AppError(400, 'approval-option-hidden', '该选项超出会话的权限模式，Latch 不提供')
      if (!option.kind.startsWith(decision)) throw new AppError(400, 'approval-option-mismatch', '审批选项与决定不一致')
      return option
    }
    const option = permission.visible.find(item => item.kind === `${decision}_once`)
    if (option) return option
    // Rejecting always works: without a one-time reject the request is answered as cancelled.
    if (decision === 'reject') return undefined
    throw new AppError(400, 'approval-option-required', '请选择具体的审批选项')
  }

  /** Kept for the attach button: a session's start answers what only 测试启动 answered before. */
  private learnPromptCapabilities(capabilities: { images: boolean; embeddedContext: boolean }): void {
    const definitionHash = this.definitionNow(true)
    if (!definitionHash) return
    const known = this.state.promptCapabilities
    if (
      known?.definitionHash === definitionHash
      && known.images === capabilities.images
      && known.embeddedContext === capabilities.embeddedContext
    )
      return
    this.state.promptCapabilities = {
      definitionHash,
      images: capabilities.images,
      embeddedContext: capabilities.embeddedContext,
      at: this.now(),
    }
    this.markMeta()
    this.notify()
  }

  // ---- persistence: memory is authoritative, snapshots are written in order and coalesced -------------------

  private invalidateCaches(taskId?: string): void {
    if (taskId !== undefined) {
      this.unwritten.add(taskId)
      this.dirtyMessages(taskId)
      this.dirtyStatic(taskId)
    } else {
      this.allUnwritten = true
      this.rowSnapshots.clear()
      this.detailStaticCache.clear()
      this.messagesRevisions.clear()
      this.staticRevisions.clear()
    }
  }

  private schedulePump(): void {
    if (this.writing || this.storageFailure || !this.loaded || this.durable >= this.version) return
    if (this.waiters.length > 0) {
      this.pump()
      return
    }
    if (this.writeTimer !== undefined) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      this.pump()
    }, WRITE_DELAY_MS)
    this.writeTimer.unref()
  }

  /** One task's record changed (`taskId`), or, without one, any task's: only those caches are dropped unless `keepCaches` is set. */
  private mark(taskId?: string, options?: { keepCaches?: boolean }): void {
    if (taskId !== undefined && options?.keepCaches) this.unwritten.add(taskId)
    else this.invalidateCaches(taskId)
    this.markWrite()
  }

  /** Records a receipt's new value before the caller marks the write, together with any accompanying task changes. */
  private changeReceipt(key: string, receipt?: AcpReceipt): void {
    const id = receipt?.taskId ?? this.state.receipts[key]?.taskId
    if (id === undefined) return
    if (receipt === undefined) delete this.state.receipts[key]
    else this.state.receipts[key] = receipt
    this.receiptsUnwritten.set(key, id)
  }

  private markWrite(): void {
    this.version++
    this.schedulePump()
  }

  /** Marks top-level metadata dirty without marking a session. */
  private markMeta(): void {
    this.headerUnwritten = true
    this.markWrite()
  }

  private markProgress(taskId: string): void {
    if (this.storageFailure || this.progressWrites.has(taskId)) return
    const timer = setTimeout(() => {
      this.progressWrites.delete(taskId)
      this.unwritten.add(taskId)
      this.version++
      this.pump()
    }, PROGRESS_WRITE_DELAY_MS)
    timer.unref()
    this.progressWrites.set(taskId, timer)
  }

  /**
   * The session's open reply changed: it is written with the session's next write, and by one of its own when none
   * comes. A deferred write already waiting for the session carries it.
   */
  private markDraft(taskId: string): void {
    if (this.storageFailure || this.draftWrites.has(taskId) || this.progressWrites.has(taskId)) return
    const timer = setTimeout(
      () => {
        this.draftWrites.delete(taskId)
        this.unwritten.add(taskId)
        this.version++
        this.pump()
      },
      Math.min(DRAFT_WRITE_DELAY_MOST_MS, Math.max(DRAFT_WRITE_DELAY_MS, this.lastWriteMs * 20)),
    )
    timer.unref()
    this.draftWrites.set(taskId, timer)
  }

  private clearDraftWrite(taskId: string): void {
    const timer = this.draftWrites.get(taskId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.draftWrites.delete(taskId)
  }

  private clearProgressWrite(taskId: string): boolean {
    const timer = this.progressWrites.get(taskId)
    if (timer === undefined) return false
    clearTimeout(timer)
    this.progressWrites.delete(taskId)
    return true
  }

  /**
   * Copies each written session's open reply into its record, and drops the copy of one that settled or was withdrawn:
   * the record then holds the row or the draft, never both.
   */
  private syncLiveDrafts(sessions: 'all' | ReadonlySet<string>): void {
    const ids = sessions === 'all' ? Object.keys(this.state.tasks) : sessions
    for (const id of ids) {
      const task = this.state.tasks[id]
      if (!task) continue
      const segment = this.runs.get(id)?.segment
      if (segment && (segment.text || segment.reasoning))
        task.acp.liveDraft = {
          id: segment.id,
          text: segment.text,
          ...(segment.reasoning ? { reasoning: segment.reasoning } : {}),
          createdAt: isoTime(segment.createdAt),
          ...(segment.codexPhase ? { codexPhase: segment.codexPhase } : {}),
        }
      else if (task.acp.liveDraft) delete task.acp.liveDraft
    }
  }

  /** Writes what changed since the last write began; the store serializes it before its first await. */
  private writeChanges(): Promise<void> {
    const sessions = this.allUnwritten ? ('all' as const) : new Set(this.unwritten)
    const progress = sessions === 'all' ? this.progressWrites.keys() : sessions
    for (const id of progress) this.clearProgressWrite(id)
    for (const id of sessions === 'all' ? [...this.draftWrites.keys()] : sessions) this.clearDraftWrite(id)
    this.syncLiveDrafts(sessions)
    const header = this.headerUnwritten
    const receipts = new Map(this.receiptsUnwritten)
    this.receiptsUnwritten.clear()
    this.unwritten.clear()
    this.allUnwritten = false
    this.headerUnwritten = false
    for (const id of this.rowSnapshots.sessions()) {
      if (Object.hasOwn(this.state.tasks, id)) continue
      this.rowSnapshots.delete(id)
      this.detailStaticCache.delete(id)
      this.messagesRevisions.delete(id)
      this.staticRevisions.delete(id)
    }
    return this.store.write(this.state, { sessions, header, receipts })
  }

  /** Waits for queued changes and the deferred output of this session, or all deferred output on a full flush. */
  private flush(taskId?: string): Promise<void> {
    if (this.storageFailure)
      return Promise.reject(new AppError(503, 'storage-unavailable', '持久化失败，运行节点已停止接收新操作。请检查数据存储。'))
    const progress = taskId === undefined ? this.progressWrites.keys() : [taskId]
    for (const id of progress) {
      if (!this.clearProgressWrite(id)) continue
      this.unwritten.add(id)
      this.version++
    }
    if (this.durable >= this.version) return Promise.resolve()
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer)
      this.writeTimer = undefined
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ version: this.version, resolve, reject })
      this.pump()
    })
  }

  private pump(): void {
    if (this.writing || this.storageFailure || !this.loaded || this.durable >= this.version) return
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer)
      this.writeTimer = undefined
    }
    this.writing = (async () => {
      while (this.durable < this.version) {
        const version = this.version
        const began = performance.now()
        await this.writeChanges()
        this.lastWriteMs = performance.now() - began
        this.durable = version
        const ready = this.waiters.filter(waiter => waiter.version <= version)
        this.waiters = this.waiters.filter(waiter => waiter.version > version)
        for (const waiter of ready) waiter.resolve()
        // If no durability waiter is pending and another fire-and-forget mark arrived mid-write, let it coalesce.
        if (this.durable < this.version && this.waiters.length === 0) break
      }
    })()
      .catch(error => {
        this.storageFailure = error
        for (const id of this.progressWrites.keys()) this.clearProgressWrite(id)
        for (const id of [...this.draftWrites.keys()]) this.clearDraftWrite(id)
        for (const waiter of this.waiters.splice(0))
          waiter.reject(new AppError(503, 'storage-unavailable', '持久化失败，运行节点已停止接收新操作。请检查数据存储。'))
        for (const run of this.runs.values()) this.requestCancel(run, true)
      })
      .finally(() => {
        this.writing = undefined
        // A change marked after the last write but before this ran found a write still under way and left it to that one.
        if (this.durable < this.version) this.schedulePump()
      })
  }

  // ---- turns --------------------------------------------------------------------------------------------------

  private reserve(taskId: string, seq: number, prompt: string, userText?: string): Run {
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => {
      resolveDone = resolve
    })
    const clock = new RunClock(this.clock)
    // Until session/prompt is written the agent's process and session are being prepared.
    const run: Run = {
      id: randomUUID(),
      taskId,
      seq,
      prompt,
      ...(userText === undefined ? {} : { userText }),
      sent: false,
      cancelRequested: false,
      activity: { phase: 'starting', since: isoTime(clock.startedAt) },
      lastEventAt: clock.startedAt,
      clock,
      notes: [],
      done,
      resolveDone,
    }
    const before = this.state.tasks[taskId]?.summary.usage
    if (before) run.tokens = { base: structuredClone(before) }
    const cost = this.state.tasks[taskId]?.usageReport?.cost
    if (cost) run.costBase = { ...cost }
    this.runs.set(taskId, run)
    // A turn sent here is the person's word that the session is back from the terminal.
    this.terminalHandoffs.delete(taskId)
    return run
  }

  private effectiveSessionUsage(task: AcpTask): TokenUsage | undefined {
    if (task.acp.sessionUsage) return task.acp.sessionUsage
    // Sessions saved before `sessionUsage` existed kept a single fresh context's cumulative count in `summary.usage`.
    if (
      task.summary.usage
      && !task.acp.contextCleared
      && !task.acp.earlierSessionIds?.length
      && !task.acp.imported
      && !task.acp.fork?.native
    )
      return task.summary.usage
    return undefined
  }

  private hasUnmeasuredOrigin(task: AcpTask): boolean {
    if (task.acp.sessionUnmeasuredOrigin) return true
    if (
      !task.acp.contextCleared
      && !task.acp.earlierSessionIds?.length
      && (task.acp.imported !== undefined || task.acp.fork?.native === true)
      && task.acp.sessionUsage === undefined
      && task.acp.sessionOriginUsage === undefined
    )
      return true
    return false
  }

  /** Baselines from the bound agent session right before `session/prompt` goes out (after `clearContext` and `ownFork`). */
  private prepareTurnUsage(task: AcpTask, run: Run): void {
    const index = run.userMessageId === undefined ? -1 : task.messages.findIndex(item => item.id === run.userMessageId)
    const freshAt =
      index < 0 ? -1 : task.messages.slice(0, index + 1).findLastIndex(item => item.role === 'user' && item.freshContext === true)
    const contextStartedFresh =
      freshAt >= 0
      || (!task.acp.imported
        && (!task.acp.fork?.native || (task.acp.sessionOriginUsage === undefined && !task.acp.sessionUnmeasuredOrigin)))
    const firstInContext =
      index >= 0 && !task.messages.slice(Math.max(0, freshAt), index).some(item => item.role === 'user' && !item.steered && !item.imported)
    const sessionBase = this.effectiveSessionUsage(task)
    const startedAtZero = contextStartedFresh && firstInContext && sessionBase === undefined && !this.hasUnmeasuredOrigin(task)
    run.tokens = {
      ...(task.summary.usage ? { base: structuredClone(task.summary.usage) } : {}),
      ...(sessionBase ? { sessionBase: structuredClone(sessionBase) } : {}),
      ...(startedAtZero ? { startedAtZero: true } : {}),
    }
    const cost = task.usageReport?.cost ?? task.acp.sessionCost
    if (cost) run.costBase = { ...cost }
    else delete run.costBase
  }

  /**
   * Tokens the Harness reported, for the whole session or for this turn (`scope`): the session's total and this turn's
   * part, each derived from the other with the count from before the turn. Never estimated: what was not reported stays
   * out.
   */
  private noteTokens(
    task: AcpTask,
    run: Run | undefined,
    reported: TurnTokens,
    scope: 'session' | 'turn',
    stream?: { outputTokens: number; ms: number },
  ): boolean {
    const usage = tokenUsage(reported)
    if (scope === 'session') {
      const unmeasuredOrigin = this.hasUnmeasuredOrigin(task)
      task.acp.sessionUsage = usage
      if (unmeasuredOrigin) {
        task.acp.sessionOriginUsage = usage
        delete task.acp.sessionUnmeasuredOrigin
      } else {
        const contextUsage = subtractTokens(usage, task.acp.sessionOriginUsage)
        task.summary.usage = addTokens(task.acp.priorContextsUsage, contextUsage)
      }
      if (run) {
        const hasBase = run.tokens?.sessionBase !== undefined || run.tokens?.startedAtZero === true
        const turn = hasBase ? subtractTokens(usage, run.tokens?.sessionBase) : undefined
        run.tokens = { ...run.tokens, total: usage, ...(turn ? { turn } : {}), scope }
      }
    } else {
      const base = run ? run.tokens?.base : task.summary.usage
      task.summary.usage = addTokens(base, usage)
      if (run) run.tokens = { ...run.tokens, turn: usage, scope }
    }
    if (run && stream) run.tokens = { ...run.tokens, stream }
    return this.showTurnTokens(task, run)
  }

  private showTurnTokens(task: AcpTask, run: Run | undefined): boolean {
    const index = run?.userMessageId === undefined ? -1 : task.messages.findIndex(item => item.id === run.userMessageId)
    if (task.messages[index]?.role === 'user' && run?.tokens?.turn) {
      const prompt = editableRow(task.messages, index)
      prompt.turn = { ...prompt.turn, usage: run.tokens.turn, ...(run.tokens.stream ? { stream: run.tokens.stream } : {}) }
      return true
    }
    return false
  }

  /** An identified previous turn may refine the baseline independently of the session's newer cumulative sample. */
  private rebaseCodexTokens(task: AcpTask, run: Run, previous: TokenUsage): { rebased: boolean; shown?: boolean } {
    const { sessionBase, total } = run.tokens ?? {}
    if ((sessionBase && !precedesTokens(sessionBase, previous)) || (total && !precedesTokens(previous, total))) return { rebased: false }
    run.tokens = { ...run.tokens, sessionBase: previous, ...(total ? { turn: subtractTokens(total, previous) } : {}) }
    const index = run.userMessageId === undefined ? -1 : task.messages.findIndex(item => item.id === run.userMessageId)
    const earlier = index > 0 ? task.messages.slice(0, index).findLast(item => item.role === 'user' && !item.steered) : undefined
    if (earlier && task.acp.turnSessionTotals?.[earlier.id])
      task.acp.turnSessionTotals[earlier.id] = { ...task.acp.turnSessionTotals[earlier.id], usage: structuredClone(previous) }
    return { rebased: true, shown: this.showTurnTokens(task, run) }
  }

  /**
   * A settled turn on the Harness's own login, for the Host's usage record: the same turn usage the prompt now carries.
   * A session total with nothing reported before this turn includes what the session used before Latch ran it (a
   * session brought in, a native fork without a measured baseline, or a Harness that began reporting late): unless the
   * agent session started empty on this turn, its tokens and cost are left out rather than counted as this turn's.
   */
  private reportTurn(task: AcpTask, run: Run, prompt: StoredRow): void {
    if (!this.options.turnEnded || !prompt.turn?.endedAt) return
    const index = task.messages.indexOf(prompt)
    const turn = index >= 0 ? task.messages.slice(index + 1) : []
    const startedAtZero = Boolean(run.tokens?.startedAtZero)
    const usage =
      run.tokens?.turn && (run.tokens.scope !== 'session' || run.tokens.sessionBase !== undefined || startedAtZero)
        ? run.tokens.turn
        : undefined
    const now = task.usageReport?.cost
    const base = run.costBase
    const cost =
      now && (base ? base.currency === now.currency : startedAtZero) && now.amount - (base?.amount ?? 0) >= 0
        ? { amount: now.amount - (base?.amount ?? 0), currency: now.currency }
        : undefined
    const model =
      turn.findLast(message => message.role === 'assistant' && message.model)?.model ?? modelName(task.config) ?? task.summary.model
    const record: HarnessTurnRecord = {
      sessionId: task.summary.id,
      startedAt: isoTime(run.clock.startedAt),
      endedAt: prompt.turn.endedAt,
      ...(prompt.turn.activeMs !== undefined ? { activeMs: prompt.turn.activeMs } : {}),
      ...(run.firstOutputAt !== undefined ? { firstOutputMs: Math.max(0, run.firstOutputAt - run.clock.startedAt) } : {}),
      // Only the turn that waited for the process to start: a later turn on it did not.
      ...(run.live?.handshakeMs !== undefined && run.live.startedAt >= run.clock.startedAt ? { handshakeMs: run.live.handshakeMs } : {}),
      steps: turn.filter(message => message.role === 'tool' && !message.subagent).length,
      ...(model ? { model } : {}),
      ...(task.summary.workspaceId ? { projectId: task.summary.workspaceId } : {}),
      ...(run.live?.account ? { account: run.live.account } : {}),
      ...(usage ? { usage } : {}),
      ...(cost && cost.amount > 0 ? { cost } : {}),
    }
    const read = this.limits.readTurnUsage
    const agentSessionId = run.acpSessionId
    const from = run.clock.startedAt
    const to = Date.parse(prompt.turn.endedAt)
    // The agent said nothing about this turn's tokens: the Host may read them from the CLI's record of this session, one
    // Latch started (not one brought in), and the line waits for that read.
    if (read && !run.tokens?.turn && agentSessionId && task.acp.imported?.agentSessionId !== agentSessionId && Number.isFinite(to)) {
      const signal = AbortSignal.timeout(this.limits.turnUsageReadMs)
      // The hook is the Host's, but a read that never settles must neither hold the driver's close nor lose the turn: past
      // its time the line is written without tokens, whatever the hook does later.
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), this.limits.turnUsageReadMs + 1_000)
      })
      const pending = Promise.race([read({ sessionId: agentSessionId, cwd: task.acp.cwd, from, to, signal }).catch(() => undefined), late])
        .then(found => this.sendTurn(found ? { ...record, usage: found } : record))
        .finally(() => clearTimeout(timer))
      this.usageReads.add(pending)
      void pending.finally(() => this.usageReads.delete(pending))
      return
    }
    this.sendTurn(record)
  }

  private sendTurn(record: HarnessTurnRecord): void {
    try {
      this.options.turnEnded?.(record)
    } catch {
      // The record is the Host's; a failure there never touches the session.
    }
  }

  private release(run: Run): void {
    clearTimeout(run.graceTimer)
    this.stopInPromptSubagentPoll(run)
    if (this.runs.get(run.taskId) === run) this.runs.delete(run.taskId)
    run.resolveDone()
    this.afterRunProcess(run)
  }

  private afterRunProcess(run: Run): void {
    const live = this.lives.get(run.taskId)
    if (live?.consultationRun === run.id) void live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
    else this.scheduleIdle(run.taskId)
    this.releaseTools(run.taskId)
  }

  /**
   * A session's calls stay after its turn for its process to report on. With no process and no turn nothing reads them,
   * and they hold the turn's raw input and output: the rows are the record, and the next turn starts its own.
   */
  private releaseTools(taskId: string): void {
    if (!this.lives.has(taskId) && !this.runs.has(taskId)) this.tools.delete(taskId)
  }

  private begin(run: Run): void {
    void this.drive(run).catch(error => this.abandonTurn(run, error))
  }

  /**
   * Counts the turn's end and writes its `turn-end` line, once for a turn: where `finishTurn` records the outcome, or
   * in the guard for a turn whose end threw before that (`abandonTurn`).
   */
  private reportTurnEnd(
    run: Run,
    outcome: NonNullable<DriverTaskSummary['runOutcome']>,
    timing: { activeMs: number; waitMs: number },
  ): void {
    if (run.endReported) return
    run.endReported = true
    const tools = this.tools.get(run.taskId)
    this.telemetry.turnEnd(run.taskId, {
      outcome,
      ...(run.end ? { end: run.end } : {}),
      totalMs: timing.activeMs + timing.waitMs,
      activeMs: timing.activeMs,
      waitMs: timing.waitMs,
      ...(run.firstOutputAt !== undefined ? { firstOutputMs: run.firstOutputAt - run.clock.startedAt } : {}),
      toolCalls: tools?.seq === run.seq ? tools.calls.size : 0,
      approvals: run.approvalsAsked ?? 0,
      noise: run.live?.wire.noise ?? 0,
    })
  }

  /**
   * Last resort for a turn whose end threw (`finishTurn` or what runs before it): nothing is left to resolve `run.done`,
   * and `close()` waits for it. A turn whose outcome `finishTurn` had not yet written ends as failed, with what its
   * calls did unknown. One whose outcome was written keeps it: a completed or cancelled turn is not failed, and gets no
   * second note, for a step that threw after it. The run goes either way. Each step stands alone, so that one more
   * failure here cannot stop the next.
   */
  private abandonTurn(run: Run, error: unknown): void {
    const step = (action: () => void): void => {
      try {
        action()
      } catch {
        /* The steps after this one still run. */
      }
    }
    step(() =>
      this.limits.log(
        `Harness ${this.agent.id} 会话 ${run.taskId} 结束本轮时出错，${run.outcomeRecorded ? '本轮结果已记录' : '已按失败结束'}：${clip(this.redact(message(error)), 300)}`,
      ),
    )
    // `finishTurn` takes the run away once the session is recorded: past that point only the waiters are owed.
    if (this.runs.get(run.taskId) === run) {
      step(() => clearTimeout(run.graceTimer))
      step(() => this.stopInPromptSubagentPoll(run))
      step(() => this.dropLag(run.taskId))
      if (run.outcomeRecorded)
        // What `finishTurn` wrote stands, and still has to reach the store: it threw before it marked the session.
        step(() => {
          const task = this.state.tasks[run.taskId]
          if (!task) return
          this.touch(task)
          this.mark(task.summary.id, { keepCaches: true })
        })
      else {
        const abandoned = run.sent ? 'interrupted' : 'failed'
        // This turn ended too: it is counted and gets its line like any other, with the times its clock still has.
        step(() => {
          let timing = { activeMs: 0, waitMs: 0 }
          try {
            timing = run.clock.turn()
          } catch {
            /* A clock that cannot say leaves the times at nothing; the turn is still counted. */
          }
          this.reportTurnEnd(run, abandoned, timing)
        })
        step(() => {
          for (const permission of [...this.permissions.values()])
            if (permission.taskId === run.taskId) this.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
        })
        step(() => {
          const task = this.state.tasks[run.taskId]
          if (!task) return
          const at = this.now()
          for (const [index, stored] of task.messages.entries()) {
            if (!unsettled(stored, true)) continue
            const row = editableRow(task.messages, index)
            if (row.subagent) settleSubagent(row, at, true)
            else settleToolMessage(row, at)
          }
          task.summary.status = 'failed'
          // As when the process dies under a turn: what was sent may have taken effect, so nothing retries it by itself.
          task.summary.runOutcome = abandoned
          task.messages.push({
            id: randomUUID(),
            role: 'system',
            text: 'Latch 在结束这一轮时出错，没能完整记录它，已按失败结束。正在执行的工具结果未知，请核对实际副作用。',
            state: 'failed',
            createdAt: at,
          })
          this.touch(task)
          this.mark(task.summary.id)
        })
      }
      this.runs.delete(run.taskId)
      step(() => this.notify(run.taskId))
      step(() => this.afterRunProcess(run))
    }
    step(() => this.fileTracking.finish(run.id, async () => {}))
    void Promise.resolve()
      .then(() => this.flush(run.taskId))
      .catch(() => {})
      .finally(() => run.resolveDone())
  }

  private async drive(run: Run): Promise<void> {
    let status: TaskStatus = 'idle'
    const notes: string[] = []
    try {
      if (run.cancelRequested) {
        status = 'cancelled'
        return
      }
      const task = this.task(run.taskId)
      const hadAcpSession = Boolean(task.acp.acpSessionId)
      if (task.summary.mode !== 'chat' && this.fileTracking.active) {
        // Recording the folders before the turn can take a while in a large project: said as its own phase.
        this.phase(run, 'tracking')
        this.notify(run.taskId)
        await this.fileTracking.start(
          run.taskId,
          run.id,
          task.summary.folders?.length ? task.summary.folders : [{ id: 'default', path: task.acp.cwd }],
        )
      }
      if (run.cancelRequested) {
        status = 'cancelled'
        return
      }
      if (run.activity.phase === 'tracking') {
        this.phase(run, 'starting')
        this.notify(run.taskId)
      }
      // A process whose gateway token stopped working, because the service's settings changed, is replaced before the
      // next turn: its successor gets a token for the service as it is now, or the turn says why it cannot.
      const stale = this.lives.get(run.taskId)
      if (stale?.gateway && !stale.gateway.active() && !stale.wire.stopping) await stale.wire.stop('stop', this.limits.stopGraceMs)
      // Binding also confirms the permission mode, right before the prompt is written.
      const binding = await this.attach(run.taskId)
      if (run.cancelRequested) {
        status = 'cancelled'
        return
      }
      run.live = binding.live
      delete binding.live.warmOnly
      run.acpSessionId = binding.acpSessionId
      this.holdIdle(binding.live)
      const fork = this.state.tasks[run.taskId]?.acp.fork
      // The agent forked its own record of the source: the Host's text record of it is not sent as well.
      if (fork?.native && run.seq === 1) run.prompt = (fork.instead ?? '') + run.prompt.slice(fork.prefixLength)
      const content = await this.inputBlocks(run, binding.live, run.prompt, run.attachments ?? [])
      // Native commands with no separate context input keep their prefix. Keep the brief pending for the next ordinary prompt.
      const named = /^\/(\S+)/u.exec(run.prompt)?.[1]
      const nativeCommand = named !== undefined && (binding.live.wire.commandsWithoutContext ?? binding.live.wire.idleCommands)?.has(named)
      const brief = nativeCommand ? undefined : this.state.tasks[run.taskId]?.acp.brief
      const pendingNote = nativeCommand ? undefined : this.state.tasks[run.taskId]?.acp.note
      const note = pendingNote && pendingNote.key !== this.state.tasks[run.taskId]?.acp.noteSent ? pendingNote : undefined
      const lead = [brief, note].flatMap(block =>
        block ? [{ type: 'text', text: block.segments.map(segment => segment.text).join('\n') }] : [],
      )
      if (
        !nativeCommand
        && !run.recordConsultationGuard
        && task.acp.generativeUi
        && (binding.live.uiSession !== binding.acpSessionId || binding.live.wire.mcpDisabled)
      ) {
        lead.push({ type: 'text', text: GENERATIVE_UI_FENCE_HINT })
      }
      if (task.acp.pluginCreation && !nativeCommand) lead.push({ type: 'text', text: PLUGIN_CREATION_GUIDE })
      const tail = run.turnGuide && !nativeCommand ? [{ type: 'text' as const, text: `\n\n${run.turnGuide}` }] : []
      const blocks = lead.length || tail.length ? [...lead, ...content, ...tail] : content
      if (run.cancelRequested) {
        status = 'cancelled'
        return
      }
      this.assertGatewayThinking(task)
      if (run.attachments?.length) this.attachmentsReach(binding.live)
      if (binding.live.receivedAttachments) run.sensitiveOutput = true
      if (run.recordConsultationGuard) {
        this.verifyConsultation(run.taskId, binding)
        const executionId = binding.live.consultationExecution
        if (!executionId) throw this.consultationRefusal()
        await run.recordConsultationGuard({ sessionId: run.taskId, runId: run.id, version: DSH_CONSULTATION_GUARD_VERSION, executionId })
        this.verifyConsultation(run.taskId, binding)
      }
      run.authorizeConsultation?.()
      if (run.needsToolGateway && !binding.live.tools?.active())
        throw new AppError(409, 'conversation-reference-unavailable', '会话引用工具不可用，未发送首条消息。')
      this.prepareTurnUsage(task, run)
      if (this.selection.profile?.reactiveSubagentWakeup) {
        const place = this.ensureSubagentPlace(task, run)
        if (place && binding.acpSessionId && (hadAcpSession || task.acp.turnSeq > 1)) {
          const size = await readAntigravityParentSize(place, binding.acpSessionId)
          if (run.cancelRequested) {
            status = 'cancelled'
            return
          }
          if (size !== undefined && size > 0) run.parentLogStartOffset = size
        }
      }
      run.sent = true
      if (binding.live.gateway) {
        run.gatewayMark = binding.live.gateway.requests()
        // Requests between turns belong to none; this turn counts from here.
        binding.live.gateway.takeTurn()
      }
      this.phase(run, 'model')
      this.notify(run.taskId)
      const promptTurn = this.selection.profile?.promptSteer ? ({} as PromptTurn) : undefined
      const answer: Promise<unknown> = binding.live.wire.request(
        'session/prompt',
        { sessionId: binding.acpSessionId, prompt: blocks },
        undefined,
        undefined,
        promptTurn || this.selection.profile?.reactiveSubagentWakeup ? result => this.onPromptResult(run, answer, result) : undefined,
        {
          ...(run.userText === undefined ? {} : { userText: run.userText }),
          ...(run.userMessageId ? { messageId: run.userMessageId } : {}),
        },
      )
      if (promptTurn) {
        promptTurn.current = answer
        run.promptTurn = promptTurn
      }
      if (brief) this.briefSent(run, brief)
      if (note) this.noteSent(run, note)
      const result = run.promptTurn ? await this.awaitPromptTurn(run.promptTurn) : await answer
      run.promptSettled = true
      this.stopInPromptSubagentPoll(run)
      status = this.outcome(run, result, notes)
      const currentTask = this.state.tasks[run.taskId]
      const place = currentTask && this.ensureSubagentPlace(currentTask, run)
      if (status === 'idle' && run.reactivePhase) status = await this.awaitReactiveSubagents(run, notes, place)
      else if (currentTask && run.live) {
        if (status === 'idle' && this.promptWaitsSubagents(run.live)) {
          await this.settleAntigravityPromptSubagents(currentTask, run.live, run, place)
        } else if (place) {
          await this.syncAntigravitySubagents(currentTask, run.live, run, place)
        }
        if (status === 'idle' && place && this.selection.profile?.reactiveSubagentWakeup && currentTask.acp.acpSessionId) {
          const progress = await readAntigravityParentTurnProgress(place, currentTask.acp.acpSessionId)
          if (progress) run.live.lastParentTurn = progress
        }
      }
    } catch (error) {
      status = this.failure(run, error, notes)
    } finally {
      this.stopInPromptSubagentPoll(run)
      await run.imageChain
      await this.toolsSettled(run, notes)
      this.finishTurn(run, status, [...run.notes, ...notes])
    }
  }

  /** True when the connected harness holds `session/prompt` open until background subagents and tasks complete. */
  private promptWaitsSubagents(live: Live | undefined): boolean {
    const since = this.selection.profile?.promptWaitsSubagentsSince
    if (!since || !live?.agentVersion) return false
    const compared = compareVersions(live.agentVersion, since)
    return compared !== undefined && compared >= 0
  }

  private ensureSubagentPlace(task: AcpTask, run: Run): AntigravityStorePlace | undefined {
    if (run.subagentPlace) return run.subagentPlace
    const base = this.antigravityPlace(task)
    if (!base) return undefined
    const place: AntigravityStorePlace = {
      ...base,
      leaves: new Map(),
      parentProgress: new Map(),
      parentSubagents: new Map(),
    }
    run.subagentPlace = place
    return place
  }

  private stopInPromptSubagentPoll(run: Run): void {
    if (run.subagentPollTimer) {
      clearTimeout(run.subagentPollTimer)
      delete run.subagentPollTimer
    }
  }

  private startInPromptSubagentPoll(run: Run, live: Live): void {
    if (!this.selection.profile?.reactiveSubagentWakeup || run.reactivePhase || run.promptSettled || run.cancelRequested || this.closed)
      return
    if (this.runs.get(run.taskId) !== run || run.live !== live) return
    if (run.subagentPollTimer || run.subagentPollInFlight) return
    run.subagentPollTimer = setTimeout(() => {
      delete run.subagentPollTimer
      void this.pollInPromptSubagents(run, live)
    }, this.limits.subagentPollMs)
    run.subagentPollTimer.unref()
  }

  private async pollInPromptSubagents(run: Run, live: Live): Promise<void> {
    if (run.subagentPollInFlight) return
    if (
      run.reactivePhase
      || run.promptSettled
      || run.cancelRequested
      || this.closed
      || live.wire.stopping
      || this.runs.get(run.taskId) !== run
      || run.live !== live
    ) {
      this.stopInPromptSubagentPoll(run)
      return
    }
    const task = this.state.tasks[run.taskId]
    if (!task) return
    run.subagentPollInFlight = true
    try {
      const place = this.ensureSubagentPlace(task, run)
      if (place) await this.syncAntigravitySubagents(task, live, run, place)
      if (
        run.reactivePhase
        || run.promptSettled
        || run.cancelRequested
        || this.closed
        || live.wire.stopping
        || this.runs.get(run.taskId) !== run
        || run.live !== live
      )
        return
      const currentTask = this.state.tasks[run.taskId]
      if (!currentTask) return
      const active = this.activeAsyncChildren(currentTask, live)
      if (!active.length) {
        if (run.awaitingSubagents !== undefined) {
          delete run.awaitingSubagents
          if (run.activity.phase === 'tool' && run.activity.toolName === 'subagent' && !this.hasOpenInteraction(run)) {
            this.working(run)
          }
          this.notify(run.taskId)
        }
        return
      }
      // While the parent has an open text/reasoning segment, allow normal pauses between streamed chunks (especially
      // extended-thinking summaries) before concluding it is idle waiting on subagents; settle that segment once it
      // genuinely goes quiet so the UI does not show live "思考中" alongside "等待 N 个子 Agent 返回结果…".
      const pauseMs = run.segment
        ? run.segment.text
          ? Math.min(5_000, this.limits.subagentPollMs * 12)
          : Math.min(10_000, this.limits.subagentPollMs * 25)
        : Math.min(2_500, this.limits.subagentPollMs * 6)
      const parentQuiet = run.subagentLastParentAt === undefined || this.clock() - run.subagentLastParentAt >= pauseMs
      if (parentQuiet && !this.hasOpenInteraction(run) && !this.hasRunningParentTool(run)) {
        const settledSegment = Boolean(run.segment)
        if (run.segment) this.settleSegment(run, currentTask, 'completed')
        const changed =
          settledSegment || run.awaitingSubagents !== active.length || run.activity.phase !== 'tool' || run.activity.toolName !== 'subagent'
        run.awaitingSubagents = active.length
        run.runningTool = undefined
        this.phase(run, 'tool', 'subagent')
        if (changed) this.notify(run.taskId)
      }
    } finally {
      run.subagentPollInFlight = false
    }
    const currentTask = this.state.tasks[run.taskId]
    if (
      currentTask
      && !run.reactivePhase
      && !run.promptSettled
      && !run.cancelRequested
      && !this.closed
      && !live.wire.stopping
      && this.runs.get(run.taskId) === run
      && run.live === live
      && this.activeAsyncChildren(currentTask, live).length > 0
    ) {
      this.startInPromptSubagentPoll(run, live)
    }
  }

  private noteParentPromptOutput(run: Run, kind: 'text' | 'thought' | 'tool'): void {
    if (!this.selection.profile?.reactiveSubagentWakeup || run.reactivePhase) return
    run.subagentLastParentAt = this.clock()
    if (run.awaitingSubagents === undefined) return
    delete run.awaitingSubagents
    const waitingSubagent = run.activity.phase === 'tool' && run.activity.toolName === 'subagent'
    if ((kind !== 'tool' || waitingSubagent) && !this.hasOpenInteraction(run) && !this.hasRunningParentTool(run)) {
      this.phase(run, 'model')
    }
  }

  /**
   * Settles background subagents at `end_turn` for harnesses that keep `session/prompt` open until subagents finish
   * (`promptWaitsSubagentsSince`). Runs a final transcript sync with a bounded grace for trailing disk flushes, marks
   * envelope-only rows done, and clears background tool markers without entering a post-turn reactive wait.
   */
  private async settleAntigravityPromptSubagents(task: AcpTask, live: Live, run: Run, place?: AntigravityStorePlace): Promise<void> {
    delete run.awaitingSubagents
    delete run.awaitingBackgroundTools
    let active = this.activeAsyncChildren(task, live)
    if (!active.length) return
    if (place) {
      await this.syncAntigravitySubagents(task, live, run, place)
      active = this.activeAsyncChildren(task, live)
      const graceMs = Math.max(20, Math.min(150, this.limits.subagentPollMs))
      for (
        let attempt = 0;
        attempt < 2
        && active.length > 0
        && !run.cancelRequested
        && !this.closed
        && !live.wire.stopping
        && this.lives.get(run.taskId) === live;
        attempt++
      ) {
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer)
            delete run.wakeReactiveWait
            resolve()
          }
          const timer = setTimeout(wake, graceMs).unref()
          run.wakeReactiveWait = wake
        })
        if (run.cancelRequested || this.closed || live.wire.stopping || this.lives.get(run.taskId) !== live) return
        const currentTask = this.state.tasks[run.taskId]
        if (!currentTask) return
        await this.syncAntigravitySubagents(currentTask, live, run, place)
        active = this.activeAsyncChildren(currentTask, live)
      }
    }
    const currentTask = this.state.tasks[run.taskId]
    if (!currentTask || run.cancelRequested || this.closed || live.wire.stopping || this.lives.get(run.taskId) !== live) return
    let changed = false
    for (const child of active) {
      if (this.childRow(currentTask, child)?.subagent?.observability === 'envelope') {
        const row = this.editableChildRow(currentTask, child)!
        patchSubagent(row, { sessionId: child.acpSessionId, state: { state: 'idle', stopReason: 'end_turn' } }, this.redact, this.now())
        child.status = 'done'
        changed = true
      }
    }
    if (changed) {
      this.touch(currentTask)
      this.mark(currentTask.summary.id)
      this.notify(currentTask.summary.id)
    }
  }

  /** A handoff or the first wakeup chunk can follow end_turn in the same read, before the prompt promise resumes. */
  private onPromptResult(run: Run, request: Promise<unknown>, result: unknown): void {
    const turn = run.promptTurn
    if (turn?.superseded && turn.current === request) {
      turn.superseded(result)
      return
    }
    run.promptSettled = true
    this.stopInPromptSubagentPoll(run)
    if (!this.selection.profile?.reactiveSubagentWakeup || run.cancelRequested || this.closed) return
    if (this.promptWaitsSubagents(run.live)) return
    const task = this.state.tasks[run.taskId]
    if (!task || !run.live || promptResult.safeParse(result).data?.stopReason !== 'end_turn') return
    if (!this.activeAsyncChildren(task, run.live).length && !run.awaitingBackgroundTools?.size) return
    run.reactivePhase = true
    run.reactiveBaselineMs = this.clock()
    if (run.segment) this.settleSegment(run, task, 'completed')
  }

  private canBeginReactiveWakeup(task: AcpTask, live: Live): boolean {
    return (
      this.selection.profile?.reactiveSubagentWakeup === true
      && !this.closed
      && live.initialized
      && !live.wire.stopping
      && !live.warmOnly
      && !task.summary.archived
      && task.summary.status === 'idle'
      && task.summary.runOutcome !== 'cancelled'
      && !this.runs.has(task.summary.id)
      && !this.attaching.has(task.summary.id)
    )
  }

  /**
   * Re-enters a live `running` turn when a `reactiveSubagentWakeup` session that already settled to `idle`
   * (for example after a backgrounded command, timer, workflow, or long silent pause) starts streaming a wakeup turn.
   */
  private beginReactiveWakeup(task: AcpTask, live: Live, kind: 'thought' | 'tool' | 'text'): Run {
    const taskId = task.summary.id
    this.holdIdle(live)
    this.stray.delete(taskId)
    const now = this.clock()
    const seq = ++task.acp.turnSeq
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => {
      resolveDone = resolve
    })
    const run: Run = {
      id: randomUUID(),
      taskId,
      seq,
      prompt: '',
      sent: true,
      live,
      acpSessionId: task.acp.acpSessionId,
      cancelRequested: false,
      clock: new RunClock(this.clock),
      activity: { phase: kind === 'tool' ? 'tool' : 'model' },
      lastEventAt: now,
      lastOutputAt: now,
      done,
      resolveDone,
      notes: [],
      reactivePhase: true,
      reactiveOnly: true,
      reactiveBaselineMs: now,
      ...(live.lastParentTurn?.byteSize ? { parentLogStartOffset: live.lastParentTurn.byteSize } : {}),
      wakeupWave: 1,
      wakeupEventAt: now,
      lastWakeupKind: kind,
    }
    task.summary.status = 'running'
    task.summary.runId = run.id
    delete task.summary.runOutcome
    delete task.summary.runEnd
    this.tools.set(taskId, { seq: run.seq, calls: new Map() })
    this.plansById.delete(taskId)
    this.runs.set(taskId, run)
    this.touch(task)
    this.mark(taskId)
    this.notify(taskId)
    void this.driveReactiveWakeup(run).catch(error => this.abandonTurn(run, error))
    return run
  }

  private async driveReactiveWakeup(run: Run): Promise<void> {
    let status: TaskStatus = 'idle'
    const notes: string[] = []
    try {
      const currentTask = this.state.tasks[run.taskId]
      const place = currentTask && this.ensureSubagentPlace(currentTask, run)
      status = await this.awaitReactiveSubagents(run, notes, place)
    } catch (error) {
      status = this.failure(run, error, notes)
    } finally {
      await run.imageChain
      await this.toolsSettled(run, notes)
      this.finishTurn(run, status, [...run.notes, ...notes])
    }
  }

  private reactiveOutput(run: Run, kind: 'thought' | 'tool' | 'text'): void {
    if (run.wakeupEventAt === undefined) run.wakeupWave = (run.wakeupWave ?? 0) + 1
    run.wakeupEventAt = this.clock()
    run.lastWakeupKind = kind
    delete run.wakeupTurnEnded
    if (kind !== 'tool' && !this.hasOpenInteraction(run) && !this.hasRunningParentTool(run)) {
      this.phase(run, 'model')
    }
    run.wakeReactiveWait?.()
  }

  private activeAsyncChildren(task: AcpTask, live: Live): Child[] {
    const seen = new Set<Child>()
    for (const child of live.children.values()) {
      if (child.taskId !== task.summary.id || child.parent || !child.async || child.ended) continue
      const row = this.childRow(task, child)
      const status = row ? row.subagent?.status : child.status
      if (status === 'running' || status === 'waiting') seen.add(child)
    }
    return [...seen]
  }

  private hasRunningParentTool(run: Run): boolean {
    const calls = this.tools.get(run.taskId)
    if (calls?.seq !== run.seq) return false
    for (const state of calls.calls.values()) {
      if (!state.coalescedSubagent && !state.final && state.status === 'in_progress') return true
    }
    return false
  }

  /** Missing logs never turn a last-known running state into proof of completion. */
  private async syncAntigravitySubagents(task: AcpTask, live: Live, run: Run, place: AntigravityStorePlace): Promise<Set<Child>> {
    const unavailable = new Set<Child>()
    const children = this.activeAsyncChildren(task, live)
    if (!children.length) return unavailable

    if (task.acp.acpSessionId && children.some(child => !child.nativeSessionId)) {
      const spawned = await readAntigravityParentSubagents(
        place,
        task.acp.acpSessionId,
        run.parentLogStartOffset ? { minOffset: run.parentLogStartOffset } : undefined,
      )
      const unbound = new Set(children.filter(child => !child.nativeSessionId))
      const unmatchedRefs: typeof spawned = []
      // First pass: bind exact role + prompt matches before falling back positionally.
      for (const ref of spawned) {
        if (!unbound.size) break
        if (live.children.has(ref.conversationId)) continue
        let matched: Child | undefined
        for (const child of unbound) {
          const row = this.childRow(task, child)?.subagent
          const sameRole = ref.role ? row?.title === ref.role : ref.typeName ? row?.role === ref.typeName : false
          if (sameRole && (!ref.prompt || row?.prompt === ref.prompt)) {
            matched = child
            break
          }
        }
        if (matched) {
          matched.nativeSessionId = ref.conversationId
          live.children.set(ref.conversationId, matched)
          unbound.delete(matched)
        } else {
          unmatchedRefs.push(ref)
        }
      }
      // Second pass: bind remaining refs from this turn positionally (for truncated prompts or custom titles).
      for (const ref of unmatchedRefs) {
        if (!unbound.size) break
        if (live.children.has(ref.conversationId)) continue
        const matched = unbound.values().next().value!
        matched.nativeSessionId = ref.conversationId
        live.children.set(ref.conversationId, matched)
        unbound.delete(matched)
      }
    }

    let changed = false
    for (const child of children) {
      if (!child.nativeSessionId) continue
      if (!this.childRow(task, child)?.subagent) continue
      const snap = await readAntigravitySubagent(place, child.nativeSessionId)
      if (run.cancelRequested || this.closed || live.wire.stopping || this.lives.get(run.taskId) !== live) break
      if (!snap) {
        unavailable.add(child)
        continue
      }
      const subagent = this.childRow(task, child)?.subagent
      if (!subagent || subagent.steps === snap.steps || subagent.status === 'cancelled') continue
      // A send_message can reopen a finished child before its new USER_INPUT / SYSTEM_MESSAGE reaches the transcript.
      // Match newly written entries only: an earlier question with identical text is not the new one.
      const local = subagent.steps.filter(step => step.id.startsWith('followup:'))
      if (local.length) {
        const previous = new Set(subagent.steps.filter(step => step.role === 'user').map(step => step.id))
        const written = snap.steps.filter(step => step.role === 'user' && !previous.has(step.id))
        if (local.some(step => step.state !== 'failed' && !written.some(entry => entry.text.trim() === step.text.trim()))) continue
      }
      const failed = local.filter(step => step.state === 'failed')
      const steps = failed.length ? [...snap.steps, ...failed] : snap.steps
      const next = { ...subagent, ...snap, observability: 'streamed' as const, steps }
      if (isDeepStrictEqual(subagent, next)) continue
      const row = this.editableChildRow(task, child)!
      row.subagent = next
      child.status = next.status
      row.state = next.status === 'done' ? 'completed' : next.status === 'failed' ? 'failed' : 'running'
      changed = true
    }
    if (changed) {
      run.lastEventAt = this.clock()
      this.recordOutput(run)
      this.touch(task)
      this.mark(task.summary.id)
      this.notify(task.summary.id)
    }
    return unavailable
  }

  /**
   * Holds a turn whose parent `session/prompt` returned `end_turn` after launching background subagents
   * (`reactiveSubagentWakeup`), polling child transcripts when `cliStore` is available and streaming the parent's
   * unsolicited reactive-wakeup continuation in place until all background subagents and the wakeup reply settle.
   */
  private async awaitReactiveSubagents(run: Run, notes: string[], place?: AntigravityStorePlace): Promise<TaskStatus> {
    if (place) {
      place.leaves ??= new Map()
      place.parentProgress ??= new Map()
      place.parentSubagents ??= new Map()
    }
    let allSettledSince: number | undefined
    const initialTask = this.state.tasks[run.taskId]
    let baselineParent: AntigravityParentTurnProgress | undefined =
      run.reactiveOnly && run.live?.lastParentTurn
        ? run.live.lastParentTurn
        : place && initialTask?.acp.acpSessionId
          ? await readAntigravityParentTurnProgress(place, initialTask.acp.acpSessionId)
          : undefined
    try {
      for (;;) {
        if (this.closed || run.hostStopped) {
          run.end = 'host-stopped'
          return 'interrupted'
        }
        if (run.cancelRequested) {
          if (run.live && !run.live.wire.stopping) await run.live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
          return 'cancelled'
        }
        const live = run.live
        if (!live || this.lives.get(run.taskId) !== live || live.wire.stopping) {
          run.end = 'process-exited'
          notes.push(`${this.runAccountName(run)} 在等待后台任务返回结果时退出了。`)
          return 'failed'
        }
        const currentTask = this.state.tasks[run.taskId]
        if (!currentTask) return 'idle'
        const unavailable = place && (await this.syncAntigravitySubagents(currentTask, live, run, place))
        const parentTurn =
          place && currentTask.acp.acpSessionId ? await readAntigravityParentTurnProgress(place, currentTask.acp.acpSessionId) : undefined
        if (this.closed || run.cancelRequested || this.lives.get(run.taskId) !== live || live.wire.stopping) continue

        const active = this.activeAsyncChildren(currentTask, live)
        const pendingBg = run.awaitingBackgroundTools
        const hasPendingBg = Boolean(pendingBg && pendingBg.size > 0)
        const nextCount = active.length || undefined
        if (run.awaitingSubagents !== nextCount) {
          run.awaitingSubagents = nextCount
          if (nextCount && run.wakeupEventAt === undefined && !this.openApprovals(run.taskId).length) {
            run.runningTool = undefined
            this.phase(run, 'tool', 'subagent')
          }
          this.notify(run.taskId)
        } else if (hasPendingBg && !nextCount && run.wakeupEventAt === undefined && !this.openApprovals(run.taskId).length) {
          const label = pendingBg!.values().next().value?.label
          if (label && (run.activity.phase !== 'tool' || run.activity.toolName !== label)) {
            run.runningTool = undefined
            this.phase(run, 'tool', label)
            this.notify(run.taskId)
          }
        }

        const parentTranscriptMoved =
          parentTurn !== undefined
          && (baselineParent === undefined
            ? parentTurn.lastAtMs !== undefined
              && run.reactiveBaselineMs !== undefined
              && parentTurn.lastAtMs >= run.reactiveBaselineMs - 2_000
            : parentTurn.byteSize > baselineParent.byteSize
              || parentTurn.entryCount > baselineParent.entryCount
              || (parentTurn.entryCount === baselineParent.entryCount && parentTurn.tailKey !== baselineParent.tailKey)
              || (run.reactiveOnly === true
                && parentTurn.lastAtMs !== undefined
                && run.reactiveBaselineMs !== undefined
                && parentTurn.lastAtMs >= run.reactiveBaselineMs - 2_000))
        const parentTranscriptBusy = Boolean(parentTurn?.midTurn && parentTranscriptMoved)
        const parentBusy = this.hasOpenInteraction(run) || this.hasRunningParentTool(run) || parentTranscriptBusy
        const now = this.clock()

        if (run.wakeupEventAt !== undefined) {
          allSettledSince = undefined
          const quietNeededMs = run.wakeupTurnEnded
            ? Math.min(this.limits.subagentWakeupIdleMs, 400)
            : run.lastWakeupKind === 'tool' || run.lastWakeupKind === 'thought'
              ? this.limits.subagentWakeupIdleMs * 4
              : this.limits.subagentWakeupIdleMs
          // Time spent waiting for a tool, a person, or an unfinished parent wakeup step on disk is not end-of-turn silence.
          if (parentBusy) run.wakeupEventAt = now
          else if (now - run.wakeupEventAt >= quietNeededMs) {
            if (run.segment) this.settleSegment(run, currentTask, 'completed')
            const wave = run.wakeupWave ?? 1
            if (pendingBg) {
              for (const [id, entry] of pendingBg) {
                if (entry.wave < wave) pendingBg.delete(id)
              }
            }
            let changed = false
            for (const child of active) {
              if (!this.childRow(currentTask, child)?.subagent || (child.spawnWave ?? 0) >= wave) continue
              const row = this.editableChildRow(currentTask, child)!
              if (row.subagent!.observability === 'envelope') {
                patchSubagent(
                  row,
                  { sessionId: child.acpSessionId, state: { state: 'idle', stopReason: 'end_turn' } },
                  this.redact,
                  this.now(),
                )
                child.status = 'done'
                changed = true
              } else if (unavailable?.has(child)) {
                // The parent resumed but the log stopped being readable. Keep its last steps, without inventing a result.
                changed = settleSubagent(row, this.now()) || changed
                child.status = 'unknown'
              }
            }
            if (changed) {
              this.touch(currentTask)
              this.mark(currentTask.summary.id)
            }
            const remaining = this.activeAsyncChildren(currentTask, live)
            const remainingBg = Boolean(pendingBg && pendingBg.size > 0)
            if (remaining.length === 0 && !remainingBg) {
              if (parentTurn) live.lastParentTurn = parentTurn
              else if (baselineParent) live.lastParentTurn = baselineParent
              this.askQuota(live, true)
              if (this.terminatedReply(run)) {
                notes.push(`${this.runAccountName(run)} 中止了这一轮，没有给出原因`)
                return 'failed'
              }
              return 'idle'
            }
            if (parentTurn) baselineParent = parentTurn
            run.wakeupEventAt = undefined
            delete run.lastWakeupKind
            delete run.wakeupTurnEnded
            run.awaitingSubagents = remaining.length || undefined
            const nextLabel = remaining.length ? 'subagent' : (pendingBg?.values().next().value?.label ?? 'subagent')
            run.runningTool = undefined
            this.phase(run, 'tool', nextLabel)
            this.notify(run.taskId)
          }
        } else if (active.length === 0 && !hasPendingBg && !parentBusy) {
          allSettledSince ??= now
          if (now - allSettledSince >= this.limits.subagentWakeupIdleMs * 3) {
            if (parentTurn) live.lastParentTurn = parentTurn
            else if (baselineParent) live.lastParentTurn = baselineParent
            return 'idle'
          }
        } else {
          allSettledSince = undefined
        }

        // Without a local transcript only a wire event, a stop or an exit can advance a waiting child or background tool.
        const waitMs =
          run.wakeupEventAt !== undefined
            ? Math.max(20, Math.min(250, Math.ceil(this.limits.subagentWakeupIdleMs / 3)))
            : (active.length || hasPendingBg) && !place
              ? undefined
              : this.limits.subagentPollMs
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer)
            delete run.wakeReactiveWait
            resolve()
          }
          const timer = waitMs === undefined ? undefined : setTimeout(wake, waitMs).unref()
          run.wakeReactiveWait = wake
        })
      }
    } finally {
      delete run.reactivePhase
      delete run.reactiveOnly
      delete run.reactiveBaselineMs
      delete run.awaitingSubagents
      delete run.awaitingBackgroundTools
      delete run.wakeupEventAt
      delete run.wakeupWave
      delete run.lastWakeupKind
      delete run.wakeupTurnEnded
      delete run.wakeReactiveWait
    }
  }

  /**
   * Recorded on the turn that carried it, and no sooner: a first turn that never reached the engine leaves it pending for
   * the next. A crash before this reaches the disk sends it twice, which an agent survives better than never getting it.
   */
  private briefSent(run: Run, brief: AgentBrief): void {
    const task = this.state.tasks[run.taskId]
    if (!task) return
    delete task.acp.brief
    const index = task.messages.findIndex(item => item.id === run.userMessageId)
    if (task.messages[index]?.role === 'user') editableRow(task.messages, index).agentBrief = brief
    this.mark(run.taskId)
    this.notify(run.taskId)
  }

  /** As `briefSent`: recorded on the turn that carried it, so a note that never reached the engine goes with the next. */
  private noteSent(run: Run, note: AgentNote): void {
    const task = this.state.tasks[run.taskId]
    if (!task) return
    task.acp.noteSent = note.key
    if (task.acp.note?.key === note.key) delete task.acp.note
    this.mark(run.taskId)
  }

  private recordReportedTokens(run: Run, fromWire: TurnTokens | undefined): void {
    const task = this.state.tasks[run.taskId]
    const said = fromWire ?? (run.calls === 'unknown' ? undefined : run.calls)
    const reported =
      said && this.selection.profile?.inputExcludesCache
        ? { ...said, inputTokens: said.inputTokens + (said.cachedReadTokens ?? 0) + (said.cachedWriteTokens ?? 0) }
        : said
    // Agents disagree on whether this counts the turn or the session; the profile says which, and the session otherwise.
    const scope = this.selection.profile?.usageScope ?? 'session'
    // Direct Codex already sent its total as a live update. Its prompt answer can precede a newer session-wide total.
    const countedLive = this.selection.profile?.wire === 'codex' && !task?.acp.route
    if (reported && task && scope !== 'none' && !countedLive) this.noteTokens(task, run, reported, scope)
  }

  private promptAnswerTokens(result: unknown): TurnTokens | undefined {
    const parsed = promptResult.safeParse(result)
    return parsed.success ? (parsed.data.usage ?? this.selection.profile?.turnUsage?.(result)) : undefined
  }

  private promptErrorTokens(error: unknown): TurnTokens | undefined {
    const rawUsage = error instanceof RpcError && isObject(error.data) ? (error.data as { usage?: unknown }).usage : undefined
    return rawUsage !== undefined
      ? (promptResult.safeParse({ stopReason: 'end_turn', usage: rawUsage }).data?.usage ?? undefined)
      : undefined
  }

  private async awaitPromptTurn(state: PromptTurn): Promise<unknown> {
    for (;;) {
      const active = state.current
      let settled: Settled
      try {
        settled = { ok: true, value: await active }
      } catch (error) {
        settled = { ok: false, error }
      }
      if (state.handoff) await state.handoff
      if (state.current !== active) continue
      state.settled = true
      if (settled.ok) return settled.value
      throw settled.error
    }
  }

  /**
   * Sends a concurrent `session/prompt` to steer an `agy acp` turn. When agy takes it, it answers the prior request with
   * `end_turn` and the turn's usage so far, then streams the reply to the addition for the new request, which owns the
   * rest of the turn. When it refuses (an interaction waits), the new request fails first and the prior one runs on.
   *
   * The turn splits on the wire's callback for the prior answer: the reply may follow it in the same read. A prior
   * request that ended on its own at that moment cannot be told apart; agy then runs the addition as a new turn of its
   * own, which still answers it within this Latch turn. After the steer timeout the handoff goes on, and what it shows
   * settles the receipt: `add` records the addition late, `refused` withdraws it.
   */
  private async steerPromptTurn(
    run: Run,
    live: Live,
    blocks: unknown[],
    timeoutMs: number,
    add: (result: unknown) => void,
    refused: () => void,
    userText?: string,
  ): Promise<unknown> {
    const state = run.promptTurn
    if (!state) return { outcome: 'promptRequired' }
    while (state.handoff) await state.handoff
    if (this.runs.get(run.taskId) !== run || !this.steerable(run) || state.settled) return { outcome: 'promptRequired' }
    let release!: () => void
    const handoff = new Promise<void>(resolve => {
      release = resolve
    })
    state.handoff = handoff
    const previous = state.current
    const injected = { outcome: 'injected' as const }
    let late = false
    let taken = false
    const take = (prior: Settled): void => {
      if (taken) return
      taken = true
      this.supersededEnd(run, prior)
      add(injected)
      if (!late) return
      void this.flush(run.taskId).catch(() => {})
      this.notify(run.taskId)
    }
    state.superseded = value => {
      state.superseded = undefined
      if (run.cancelRequested && promptResult.safeParse(value).data?.stopReason === 'cancelled') return
      take({ ok: true, value })
    }
    const next: Promise<unknown> = live.wire.request(
      'session/prompt',
      { sessionId: run.acpSessionId, prompt: blocks },
      undefined,
      undefined,
      result => this.onPromptResult(run, next, result),
      userText === undefined ? undefined : { userText },
    )
    const settle = (request: Promise<unknown>): Promise<Settled> =>
      request.then(
        value => ({ ok: true, value }),
        (error: unknown) => ({ ok: false, error }),
      )
    const transition = (async (): Promise<unknown> => {
      try {
        const first = await Promise.race([
          settle(previous).then(result => ({ ...result, next: false })),
          settle(next).then(result => ({ ...result, next: true })),
        ])
        if (first.next && !first.ok) {
          state.superseded = undefined
          if (late) refused()
          // agy ended the prior request in the same read as it refused the addition, which it does not do: say so.
          if (taken) run.notes.push(`${this.runAccountName(run)} 没有接受最后一条追加，它没有读到这条内容；需要的话请重新发送。`)
          throw first.error
        }
        const prior = first.next ? await settle(previous) : first
        state.superseded = undefined
        // The process went away: whether agy took the addition, nobody can say.
        if (!prior.ok && (prior.error instanceof ConnectionClosed || prior.error instanceof ConnectionStopping)) throw prior.error
        state.usage = addTurnTokens(state.usage, prior.ok ? this.promptAnswerTokens(prior.value) : this.promptErrorTokens(prior.error))
        const priorCancelled = run.cancelRequested && (!prior.ok || promptResult.safeParse(prior.value).data?.stopReason === 'cancelled')
        if (!priorCancelled) take(prior)
        state.current = next
        if (run.cancelRequested && run.acpSessionId) live.wire.notify('session/cancel', { sessionId: run.acpSessionId })
        if (priorCancelled && !taken) return { outcome: 'unknown' }
        return injected
      } finally {
        if (state.handoff === handoff) state.handoff = undefined
        release()
      }
    })()
    transition.catch(() => {})
    if (!timeoutMs) return transition
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        transition,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            late = true
            reject(new RequestTimeout(STEER_METHOD))
          }, timeoutMs)
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * The request a steer superseded ended otherwise than by handing off (`end_turn`): it failed, or stopped for its own
   * reason. agy runs the addition all the same, so the turn goes on; the part that ended is marked failed and said why.
   */
  private supersededEnd(run: Run, prior: Settled): void {
    if (run.cancelRequested) return
    const stopReason = prior.ok ? promptResult.safeParse(prior.value).data?.stopReason : undefined
    if (stopReason === 'end_turn') return
    const task = this.state.tasks[run.taskId]
    if (task && this.runs.get(run.taskId) === run && run.segment) this.settleSegment(run, task, 'failed')
    const hideOutput = run.sensitiveOutput || run.attachments?.length
    const said = (reason: string): string => `${this.runAccountName(run)} 接上追加之前的那段回复${reason}。`
    if (!prior.ok)
      run.notes.push(said(hideOutput ? '出错了，含附件的错误输出未显示' : `出错：${clip(this.redact(message(prior.error)), 300)}`))
    else if (stopReason === 'max_tokens') run.notes.push(said('达到模型输出长度上限，可能不完整'))
    else if (stopReason === 'refusal') run.notes.push(said('被模型拒绝继续处理'))
    else run.notes.push(said(`以 ${clip(this.redact(stopReason ?? '无效响应'), 64)} 结束`))
  }

  /** A turn that ran as another account, however it ended: that account's driver reads its limits again. */
  private accountTurnEnded(run: Run): void {
    const account = run.live?.account
    if (account === undefined) return
    try {
      this.limits.accounts?.turnEnded?.(account)
    } catch {
      // The Host's read of that account; nothing of this turn depends on it.
    }
  }

  private runAccountName(run: Run): string {
    return this.accountName(run.live ? run.live.account : this.state.tasks[run.taskId]?.acp.account)
  }

  private outcome(run: Run, result: unknown, notes: string[]): TaskStatus {
    const name = this.runAccountName(run)
    this.askQuota(run.live, true)
    this.accountTurnEnded(run)
    const parsed = promptResult.safeParse(result)
    this.recordReportedTokens(run, addTurnTokens(run.promptTurn?.usage, this.promptAnswerTokens(result)))
    const stopReason = parsed.success ? parsed.data.stopReason : undefined
    // The Host's own stop is no cancel by anyone: the turn was interrupted, whatever the agent answered.
    if (run.cancelRequested && (this.closed || run.hostStopped) && run.sent) {
      run.end = 'host-stopped'
      return 'interrupted'
    }
    if (run.cancelRequested) {
      if (stopReason !== 'cancelled')
        notes.push(`已请求取消；${name} 以 ${clip(this.redact(stopReason ?? '无效响应'), 64)} 结束本轮，已按取消处理。`)
      return 'cancelled'
    }
    switch (stopReason) {
      case 'end_turn':
        if (this.terminatedReply(run)) {
          notes.push(`${name} 中止了这一轮，没有给出原因`)
          return 'failed'
        }
        if (!this.state.tasks[run.taskId]?.acp.route) this.observeOwnLogin(run.live, 'authenticated')
        return 'idle'
      case 'cancelled':
        return 'cancelled'
      case 'max_tokens':
        notes.push('模型输出达到长度上限，回复可能不完整。')
        return 'failed'
      case 'max_turn_requests':
        notes.push(`已达到 ${name} 的单轮请求上限，本轮提前结束。`)
        return 'failed'
      case 'refusal':
        notes.push('模型拒绝继续处理本轮请求。')
        return 'failed'
      case undefined:
        notes.push(`${name} 返回了无效的本轮结束响应。`)
        return 'failed'
      default:
        notes.push(`${name} 以未知原因 ${clip(this.redact(stopReason), 64)} 结束本轮。`)
        return 'failed'
    }
  }

  /**
   * The turn's whole reply is one of the texts the profile's CLI sends for a turn it terminated. Only the turn's single
   * piece of reply text counts, compared whole: a reply that goes on, or follows another, is a reply. A piece already
   * settled keeps its ID and is marked failed like the one still open.
   */
  private terminatedReply(run: Run): boolean {
    const texts = this.selection.profile?.terminatedReplies
    const task = this.state.tasks[run.taskId]
    if (!texts?.length || !task || run.userMessageId === undefined) return false
    const from = task.messages.findIndex(message => message.id === run.userMessageId)
    if (from < 0) return false
    const settled = task.messages.slice(from + 1).filter(message => message.role === 'assistant' && message.text)
    const replies = [...settled.map(message => message.text), ...(run.segment?.text ? [run.segment.text] : [])]
    if (replies.length !== 1 || !texts.includes(replies[0]!.trim())) return false
    for (const message of settled) editableRow(task.messages, task.messages.indexOf(message)).state = 'failed'
    return true
  }

  private failure(run: Run, error: unknown, notes: string[]): TaskStatus {
    const name = this.runAccountName(run)
    if (run.sent) {
      this.recordReportedTokens(run, addTurnTokens(run.promptTurn?.usage, this.promptErrorTokens(error)))
      this.accountTurnEnded(run)
    }
    const hideOutput = run.sensitiveOutput || run.attachments?.length
    if (error instanceof ConnectionClosed) {
      run.end = this.endOf(error.info)
      // A sent turn ended by Latch is interrupted even when its wire initiated the forced stop; a crash remains a failure.
      const status = run.sent && (run.cancelRequested || run.end !== 'process-exited') ? 'interrupted' : 'failed'
      notes.push(this.exitNote(run, error.info, status))
      return status
    }
    if (run.cancelRequested) {
      const hostStopped = this.closed || run.hostStopped === true
      if (hostStopped && run.sent) {
        run.end = 'host-stopped'
        return 'interrupted'
      }
      // Before session/prompt nothing ran, so how the abandoned setup ended is not worth reporting.
      if (!run.sent) {
        if (hostStopped) notes.push(`Latch 关闭时本轮尚未发送给 ${name}，已取消。`)
        return 'cancelled'
      }
      if (!(error instanceof RpcError && error.code === RPC.cancelled))
        notes.push(hideOutput ? `取消时 ${name} 返回错误。` : `取消时 ${name} 返回错误：${clip(this.redact(message(error)), 1000)}`)
      return 'cancelled'
    }
    if (error instanceof ConnectionStopping) {
      notes.push(`${name} 进程正在停止，本轮输入未发送。请重试。`)
      return 'failed'
    }
    if (error instanceof RpcError) {
      if (error.code === RPC.cancelled) return 'cancelled'
      if (error.code === RPC.authRequired) {
        run.end = 'login-required'
        if (!this.state.tasks[run.taskId]?.acp.route) this.observeOwnLogin(run.live, 'unauthenticated')
        this.forgetProcessAfterAuth(run.live)
        notes.push(this.authMessage(run.live))
        return 'failed'
      }
      if (error.code === RPC.notFound) {
        if (run.live && run.acpSessionId) run.live.sessions.delete(run.acpSessionId)
        // A wire that knows why says so (Claude's direct wire: its record was cleaned up).
        const lost = isObject(error.data) ? (error.data as { lostReason?: unknown }).lostReason : undefined
        const why = !hideOutput && typeof lost === 'string' ? clip(this.redact(lost), 300) : ''
        notes.push(why ? `${name} 找不到这个会话：${why}。请新建会话。` : `${name} 找不到这个会话，请新建会话。`)
        return 'failed'
      }
      if (run.live && !this.state.tasks[run.taskId]?.acp.route)
        this.noteQuota(run.live, this.selection.profile?.quota?.error?.(error.data, this.clock()))
      const said = hideOutput ? `${name} 未能处理本轮附件请求。` : `${name} 返回错误：${clip(this.redact(agentErrorText(error)), 1000)}`
      // A client offers to start over with the text record (`reseed`) where an account move can do that.
      if (this.selection.profile?.accountSwitch && nativeHistoryRejected(error))
        run.failure = { note: said, code: 'native-session-rejected' }
      notes.push(said)
      return 'failed'
    }
    // The same refusal as above, already turned into words on its way out of `session`.
    if (error instanceof AppError && error.code === 'agent-auth-required') {
      run.end = 'login-required'
      if (!this.state.tasks[run.taskId]?.acp.route) this.observeOwnLogin(run.live, 'unauthenticated')
    }
    const note =
      error instanceof AppError
        ? this.redact(error.message)
        : hideOutput
          ? `${name} 运行失败。`
          : `${name} 运行失败：${clip(this.redact(message(error)), 1000)}`
    const code = errorCodeOf(error)
    if (code) run.failure = { note, code }
    notes.push(note)
    return 'failed'
  }

  /** What a process said of its own login, pushed or answered: kept while that process runs. */
  private noteLogin(live: Live, report: ReturnType<typeof reportedLogin>, own = false): void {
    if (!report) return
    // A kind Latch cannot read says nothing, so it does not stand in for one it could.
    if (report.status === 'unknown') {
      // Once a process has stated its login in ACP's way nothing is inferred for it any more, so dropping what it said
      // would leave it with no login state at all: its last readable statement stands until it makes another.
      if (own && live.statedLogin) return
      if (this.auth.forget(live)) this.notify()
      return
    }
    if (own && !live.statedLogin) {
      live.statedLogin = true
      // What its sessions suggested until now gives way to what it says itself, also once this process is gone.
      this.auth.forgetObserved()
    }
    this.auth.report(live, report)
    this.notify()
  }

  /**
   * Whether the process speaks for its own login, so that nothing is inferred from what its sessions do: it announced
   * the older push, or it has stated its login in ACP's way (`Live.statedLogin`).
   */
  private reportsLogin(live: Live): boolean {
    return live.capabilities.authStatus || live.statedLogin === true
  }

  /** Records login evidence from this definition's own login (never gateway routes or another account's process). */
  private observeOwnLogin(live: Live | undefined, status: 'authenticated' | 'unauthenticated', notify = true): void {
    if (live && (live.gateway || live.account !== undefined || this.reportsLogin(live))) return
    if (this.auth.observe(status) && notify) this.notify()
  }

  private endOf(info: ExitInfo): RunEnd['reason'] | undefined {
    // A process that never started did not end anything; the turn's note says why it could not start.
    if (info.reason === 'spawn') return undefined
    if (info.reason === 'stop') return 'host-stopped'
    return info.reason === 'kill' ? 'forced-stop' : 'process-exited'
  }

  private exitNote(run: Run, info: ExitInfo, status: TaskStatus): string {
    const name = this.runAccountName(run)
    const turn = status === 'interrupted' ? '本轮已中断' : '本轮失败'
    if (info.reason === 'kill') {
      if (info.cause === run.taskId)
        return `取消未在 ${Math.ceil(this.limits.cancelGraceMs / 1000)} 秒内完成，已强制结束 ${name} 进程；${turn}。请核对工具副作用。`
      return `${name} 进程已被强制结束；${turn}。请核对工具副作用。`
    }
    if (info.reason === 'stop') return status === 'interrupted' ? '' : `${name} 进程已随 Latch 关闭而结束；${turn}。请核对工具副作用。`
    if (info.reason === 'overflow') return `${name} 输出了超过限制的单行消息，进程已被结束；${turn}。请核对工具副作用。`
    if (info.reason === 'stalled') return `${name} 不再读取 Latch 发给它的消息，进程已被结束；${turn}。请核对工具副作用。`
    return `${name} 进程意外退出（${describeExit(info)}）；${turn}。正在执行的工具结果未知，请核对实际副作用。${info.stderr ? '错误输出已记入日志。' : ''}`
  }

  /**
   * A turn ends only once the browser calls its agent's server has in flight are settled: a stop waits for the desktop
   * app to report each, as the built-in harness's does, so a click cannot land after the stop is confirmed. Bounded by
   * the broker's own wait for the desktop app and a margin; past it, or when a call may have acted, the turn says so.
   */
  private async toolsSettled(run: Run, notes: string[]): Promise<void> {
    const tools = run.live?.tools
    if (!tools) return
    // A call still out when the turn ends belongs to no turn any more.
    tools.cancel()
    const answer = await Promise.race([
      tools.settled(),
      sleep(TOOL_SETTLE_MS, undefined, { ref: false }).then(() => ({ resultUnknown: true, late: true })),
    ])
    if (answer.resultUnknown)
      notes.push(
        'late' in answer
          ? `停止时 ${this.runAccountName(run)} 的浏览器调用没有在 ${TOOL_SETTLE_MS / 1000} 秒内结算，结果未知：动作可能已经执行，请在「浏览器」里核对页面。`
          : `停止时 ${this.runAccountName(run)} 的浏览器调用结果未知：动作可能已经执行，请在「浏览器」里核对页面。`,
      )
  }

  private finishTurn(run: Run, status: TaskStatus, notes: string[]): void {
    clearTimeout(run.graceTimer)
    this.stopInPromptSubagentPoll(run)
    delete run.awaitingSubagents
    delete run.awaitingBackgroundTools
    // The end records and announces the session with every row as it now stands.
    this.dropLag(run.taskId)
    for (const asking of run.asking ?? []) asking.controller.abort()
    // A subagent that outlives a turn that ended by itself still waits on its answer; any other end answers everything.
    const kept: Permission[] = []
    for (const permission of [...this.permissions.values()]) {
      if (permission.taskId !== run.taskId) continue
      if (status === 'idle' && permission.child && permission.live === run.live && this.lives.get(run.taskId) === permission.live) {
        run.clock.closeWait(permission.approval.id)
        kept.push(permission)
      } else this.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
    }
    const task = this.state.tasks[run.taskId]
    let outputMessageId: string | undefined
    if (task?.acp.proposals || task?.acp.workProposals) this.collectProposals(run.taskId)
    if (task?.acp.workProposals) this.collectRounds(run.taskId)
    if (task) {
      const at = this.now()
      if (run.segment) this.settleSegment(run, task, status === 'idle' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed')
      if (status === 'idle' && run.live) this.checkRoute(run, run.live, notes)
      const tools = this.tools.get(run.taskId)
      const unknown: UnknownResult[] = []
      // A call the Host's stop cut off says so, on its own row and in every client.
      const stopped = status === 'interrupted' && run.end === 'host-stopped'
      if (tools?.seq === run.seq) {
        for (const state of tools.calls.values()) {
          if (state.coalescedSubagent) continue
          if (mayHaveRun(state) && !state.final && state.status !== 'completed' && state.status !== 'failed')
            unknown.push({ messageId: state.id, name: clip(this.redact(commandName(state)), COMMAND_NAME_LIMIT) })
          if (settleTool(state, at)) this.upsert(task, stopped ? { ...toolMessage(state), interrupted: true } : toolMessage(state))
        }
      }
      const stillWorking = new Set<string>()
      const activeChildren = new Set<Child>()
      const liveAttached = status === 'idle' && run.live !== undefined && this.lives.get(run.taskId) === run.live && !run.live.wire.stopping
      const isLiveChild = (child: Child): boolean => {
        if (!liveAttached || !run.live) return false
        const row = this.childRow(task, child)
        if (!row) return false
        return (
          (Boolean(row.subagent?.team) && run.live.wire.hasActiveCodexMember?.(child.acpSessionId) === true)
          || run.live.wire.hasActiveSubagent?.(child.acpSessionId) === true
        )
      }
      const hasLiveAncestor = (child: Child): boolean => {
        for (let current: Child | undefined = child; current; current = current.parent) {
          if (activeChildren.has(current)) return true
        }
        return false
      }
      for (const child of new Set(run.live?.children.values() ?? [])) {
        if (child.taskId !== run.taskId) continue
        if (isLiveChild(child)) {
          activeChildren.add(child)
          const row = this.childRow(task, child)
          if (row) stillWorking.add(row.id)
        }
      }
      for (const child of new Set(run.live?.children.values() ?? [])) {
        if (child.taskId !== run.taskId) continue
        const row = this.childRow(task, child)
        if (!row) continue
        if (hasLiveAncestor(child)) {
          stillWorking.add(row.id)
          continue
        }
        for (const state of child.tools.values())
          if (!kept.some(permission => permission.tool === state) && settleTool(state, at))
            upsertStep(this.editableChildRow(task, child)!, toolMessage(state))
      }
      for (const [index, item] of task.messages.entries()) {
        // No receipt for this turn can arrive after it has been detached from its wire.
        if (item.steerDelivery === 'pending') editableRow(task.messages, index).steerDelivery = 'unknown'
        if (item.subagent && !stillWorking.has(item.id) && unsettled(item)) settleSubagent(editableRow(task.messages, index), at)
      }
      // Completed children need no more polling unless the agent resumes them.
      for (const child of new Set(run.live?.children.values() ?? [])) {
        if (child.taskId !== run.taskId) continue
        if (hasLiveAncestor(child)) continue
        // A stop it never answered is over with the turn: its row now says its state is unknown.
        delete child.stopping
        const row = this.childRow(task, child)
        const childStatus = row ? row.subagent?.status : child.status
        if (childStatus === 'done' || childStatus === 'failed' || childStatus === 'cancelled') child.ended = true
        else if (childStatus === 'unknown') child.status = 'unknown'
      }
      // Only wires without native receipts use later output as a hint that the agent went on.
      if (status !== 'idle' && run.steersSinceOutput?.size)
        notes.push(`本轮在结束前收到了追加的内容；${this.runAccountName(run)} 可能没有读到，需要的话请重新发送。`)
      task.summary.status = status
      for (const permission of kept) permission.statusAfter = status
      if (kept.length) task.summary.status = 'waiting-approval'
      // What ran when the process died took effect or not, nobody can say: automations treat it as unknown, not as a failure to retry.
      const outcome =
        status === 'idle'
          ? 'completed'
          : status === 'cancelled'
            ? 'cancelled'
            : status === 'interrupted' || (run.sent && run.end === 'process-exited')
              ? 'interrupted'
              : 'failed'
      task.summary.runOutcome = outcome
      if (run.end || unknown.length) task.summary.runEnd = runEndRecord(run.end ?? 'turn-ended', at, unknown)
      if (stopped) task.messages.push(interruptedNote(at))
      const promptIndex = run.userMessageId === undefined ? -1 : task.messages.findLastIndex(item => item.id === run.userMessageId)
      const prompt = task.messages[promptIndex] && editableRow(task.messages, promptIndex)
      const { failure: serviceSaid, ...routed } = (prompt && this.routedTurn(run, task)) || { failure: undefined }
      // A harness may put its own words on a service's failure (Codex's "high demand" for any 5xx): what the service said,
      // as the gateway kept it, goes with the turn that failed on it.
      if (status === 'failed' && serviceSaid) {
        const said = clip(this.redact(serviceSaid), 600)
        if (!notes.some(note => note?.includes(said.replace(/^\d{3} /u, '').slice(0, 80)))) notes.push(`模型服务：${said}`)
      }
      for (const note of notes) {
        if (!note) continue
        task.messages.push({
          id: randomUUID(),
          role: 'system',
          text: note,
          ...(status === 'failed' || status === 'interrupted' ? { state: 'failed' as const } : {}),
          ...(status === 'failed' && run.failure?.note === note ? { errorCode: run.failure.code } : {}),
          createdAt: at,
        })
      }
      // From here the session says how the turn ended. A step below that throws leaves that as it is (`abandonTurn`).
      run.outcomeRecorded = true
      const timing = run.clock.turn()
      this.reportTurnEnd(run, outcome, timing)
      if (prompt) {
        prompt.turn = {
          ...timing,
          ...(prompt.turn?.contextWindow ? { contextWindow: prompt.turn.contextWindow } : {}),
          ...(prompt.turn?.plan ? { plan: prompt.turn.plan } : {}),
          ...('requests' in routed ? { routed } : {}),
          ...(run.tokens?.turn ? { usage: run.tokens.turn } : {}),
          ...(run.tokens?.stream ? { stream: run.tokens.stream } : {}),
        }
        const sessionUsage = this.effectiveSessionUsage(task)
        if (sessionUsage || task.usageReport?.cost) {
          const totals = (task.acp.turnSessionTotals ??= {})
          totals[prompt.id] = {
            ...(sessionUsage ? { usage: structuredClone(sessionUsage) } : {}),
            ...(task.usageReport?.cost ? { cost: { ...task.usageReport.cost } } : {}),
          }
          const ids = Object.keys(totals)
          if (ids.length > 256) for (const old of ids.slice(0, ids.length - 256)) delete totals[old]
        }
        if (!task.acp.route && run.sent) this.reportTurn(task, run, prompt)
      }
      const result = this.fileTracking.capture(run.id)
      if (result) {
        const from = Math.max(0, promptIndex)
        const reply = task.messages.findLastIndex((message, index) => index >= from && message.role === 'assistant')
        const target = reply < 0 ? task.messages.length - 1 : reply
        if (target >= from) {
          this.recordOutputs(task, target, result, true)
          outputMessageId = task.messages[target]!.id
        }
      }
      this.touch(task)
      this.mark(task.summary.id, { keepCaches: true })
    }
    if (this.runs.get(run.taskId) === run) this.runs.delete(run.taskId)
    this.notify(run.taskId)
    this.afterRunProcess(run)
    this.fileTracking.finish(run.id, async result => {
      const current = this.state.tasks[run.taskId]
      if (!current) return
      const index = current.messages.findLastIndex(item => item.id === outputMessageId)
      if (index < 0) return
      this.recordOutputs(current, index, result)
      this.touch(current, 'soon', { preserveUpdatedAt: true, staticUnchanged: true })
      this.mark(run.taskId, { keepCaches: true })
      await this.flush(run.taskId)
      this.notify(run.taskId)
    })
    void this.flush(run.taskId)
      .catch(() => {})
      .finally(() => run.resolveDone())
  }

  private recordOutputs(task: AcpTask, index: number, result: FileTrackingResult, pending = false): void {
    // It sets the row's own fields only.
    recordFileOutputs(editableRow(task.messages, index) as Message, result, pending)
  }

  private requestCancel(run: Run, withGrace: boolean): void {
    if (!run.cancelRequested) {
      run.cancelRequested = true
      run.attachmentController?.abort(cancelledBeforeSend())
      run.queue = undefined
      this.phase(run, 'cancelling', run.activity.toolName)
      if (run.sent && run.live && run.acpSessionId) run.live.wire.notify('session/cancel', { sessionId: run.acpSessionId })
      // Nothing reached the agent yet: withdraw the session setup instead of waiting for it.
      else if (!run.sent)
        this.attaching
          .get(run.taskId)
          ?.controller.abort(this.closed || run.hostStopped ? new AppError(503, 'runtime-closed', '运行节点已关闭') : cancelledBeforeSend())
      for (const permission of [...this.permissions.values()]) {
        if (permission.taskId === run.taskId) this.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
      }
      for (const asking of run.asking ?? []) asking.controller.abort()
      // The browser calls its server has in flight stop too; the Host settles each with the desktop app.
      run.live?.tools?.cancel()
      this.stopInPromptSubagentPoll(run)
      run.wakeReactiveWait?.()
      this.notify(run.taskId)
    }
    // Only a sent turn can keep the process busy; a turn cancelled earlier never sends its prompt.
    if (withGrace && run.sent && !run.graceTimer) {
      run.graceTimer = setTimeout(() => this.forceStop(run), this.limits.cancelGraceMs)
      run.graceTimer.unref()
    }
  }

  /** The only way to settle a turn the agent will not end. The process serves only this session. */
  private forceStop(run: Run): void {
    if (this.runs.get(run.taskId) !== run || !run.live) return
    void run.live.wire.stop('kill', this.limits.stopGraceMs, run.taskId)
  }

  // ---- process and session lifecycle ----------------------------------------------------------------------------

  private tmpRoot(): string {
    return this.options.tmpRoot ?? join(this.options.dataDir, 'tmp')
  }

  private tmpDirFor(key: string): string {
    return join(this.tmpRoot(), sha256Hex(key).slice(0, 16))
  }

  /**
   * The session's own TMPDIR: created 0700, tightened back to 0700 if a child tool widened its permissions, and
   * refused when it is a link or someone else's.
   */
  private async prepareTmpDir(key: string): Promise<string> {
    await this.prepareTmpRoot()
    const directory = this.tmpDirFor(key)
    await this.makePrivateDirectory(directory, '会话临时目录', false, true)
    return directory
  }

  private async prepareTmpRoot(): Promise<string> {
    const root = this.tmpRoot()
    await this.makePrivateDirectory(root, '会话临时根目录', true)
    return root
  }

  private async makeTemporaryDirectory(prefix: string): Promise<string> {
    const root = await this.prepareTmpRoot()
    return realpath(await mkdtemp(join(root, prefix)))
  }

  private async makePrivateDirectory(directory: string, label: string, recursive = false, tighten = false): Promise<void> {
    await mkdir(directory, { mode: 0o700, recursive }).catch(error => {
      if (codeOf(error) !== 'EEXIST') throw error
    })
    if (tighten) await this.tightenPrivateDirectory(directory)
    await this.assertPrivateDirectory(directory, label)
  }

  /** Restores 0700 on an existing owned directory through its own fd so links are never followed. */
  private async tightenPrivateDirectory(directory: string): Promise<void> {
    if (process.platform === 'win32') return
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
      () => undefined,
    )
    if (!handle) return
    try {
      const info = await handle.stat()
      const uid = process.getuid?.()
      if (info.isDirectory() && (uid === undefined || info.uid === uid) && (info.mode & 0o077) !== 0) {
        await handle.chmod(0o700).catch(() => {})
      }
    } finally {
      await handle.close()
    }
  }

  private async assertPrivateDirectory(directory: string, label: string): Promise<void> {
    const info = await lstat(directory)
    const uid = process.getuid?.()
    const insecure =
      !info.isDirectory() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)))
    if (insecure) throw new AppError(503, 'agent-start-failed', `${this.agent.name} 启动失败：${label}的属主或权限不安全`)
  }

  private async removeTemporaryDirectory(directory: string): Promise<void> {
    // rm does not follow a link at its last component. A redirected parent would still lead it outside this root.
    await this.assertPrivateDirectory(this.tmpRoot(), '会话临时根目录')
    await rm(directory, { recursive: true, force: true })
  }

  private async stopAll(): Promise<void> {
    const all = new Set([...this.lives.values(), ...this.stoppingLives])
    await Promise.all([...all].map(live => live.wire.stop('stop', this.limits.stopGraceMs)))
  }

  private async ensureProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live> {
    for (;;) {
      const account = this.envAccount(confirmed.account)
      if (account.accountDirectory !== undefined) {
        accountEnvironment(account)
        assertAccountWorkspace(account, cwd, confirmed.folders?.paths)
      }
      const pending = this.spawning.get(key)
      if (pending) {
        await pending
        continue
      }
      const live = this.lives.get(key)
      const run = this.runs.get(key)
      const consultationId = run?.recordConsultationGuard ? run.id : undefined
      if (live?.initialized && !live.wire.stopping) {
        if (live.consultationRun === consultationId) return live
        await live.wire.stop('stop', this.limits.stopGraceMs)
      }
      // A process being stopped would drop new requests; start its successor only once it is gone.
      if (live) {
        await live.wire.exited
        continue
      }
      const spawn = this.spawnProcess(key, cwd, confirmed).finally(() => {
        if (this.spawning.get(key) === spawn) this.spawning.delete(key)
      })
      this.spawning.set(key, spawn)
      return spawn
    }
  }

  /** Reclaim only a restorable, idle process. Active turns can outgrow the warm pool. */
  private makeRoom(key: string): void {
    const running = [...this.lives.values()].filter(live => !live.wire.stopping)
    if (running.length < (this.limits.maxProcesses ?? PROCESS_POOL_TARGET)) return
    // A turn that joined the warm-up meanwhile makes room as any turn does.
    if (this.warming.has(key) && !this.runs.has(key))
      throw new AppError(503, 'agent-busy', `同时运行的 ${this.agent.name} 会话已满，没有提前启动`)
    let victim: Live | undefined
    for (const live of running) {
      if (
        !live.initialized
        || (!live.capabilities.resume && !live.capabilities.load)
        || this.busy(live.key)
        || live.wire.hasRunningExecution
        || hasUnsettledChildren(live, live.key)
      )
        continue
      if (!victim || live.lastUsed < victim.lastUsed) victim = live
    }
    if (!victim) {
      if (this.limits.maxProcesses !== undefined)
        throw new AppError(503, 'agent-busy', `同时运行的 ${this.agent.name} 会话过多，请先结束一些会话`)
      return
    }
    this.holdIdle(victim)
    void victim.wire.stop('stop', this.limits.stopGraceMs)
  }

  private async spawnProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live> {
    const name = this.accountName(confirmed.account)
    const paused = this.health.pausedUntil()
    if (paused) throw new AppError(503, 'agent-paused', `${name} 在一分钟内连续崩溃 3 次，已暂停自动重启。请检查安装与登录状态，稍后再试。`)
    // Every start reads the project configuration again: the agent loads it now, not when the session was confirmed.
    const first = await this.assertLaunch(cwd, confirmed)
    const run = this.runs.get(key)
    const consultationRun = run?.recordConsultationGuard ? run.id : undefined
    const consultationExecution = consultationRun ? digest([first.hash, consultationRun, DSH_CONSULTATION_GUARD_VERSION]) : undefined
    if (consultationRun) {
      const gate = this.selection.profile?.minimumVersion
      if (!gate || !this.canReceiveConsultation()) throw this.consultationRefusal()
      await assertVersion(this.agent, first.command, { ...gate, minimum: DSH_CONSULTATION_MINIMUM }, '接收文字委托', true)
    }
    const cacheDirectory = await commandDirectory(cwd)
    // A command older than its profile supports would not start, or would start and never answer: refused before it
    // runs. Not recorded as the harness's last error: it says so itself, and an upgrade ends it. Before the re-check
    // below, which stays the last await before the spawn.
    await assertVersion(this.agent, first.command)
    const gatewayVersion = confirmed.route ? this.selection.profile?.gateway?.minimumVersion : undefined
    const gatewayVerdict = gatewayVersion
      ? await assertVersion(
          this.agent,
          first.command,
          gatewayVersion,
          '经 Latch 使用模型服务',
          this.selection.profile?.gateway?.commandVersionOnly === true,
        )
      : undefined
    const wait = this.health.restartDelay(this.limits.restartDelayMs)
    if (wait) await sleep(wait, undefined, { signal: this.lifetime.signal, ref: false }).catch(() => {})
    this.assertOpen()
    const sessionTmpDir = await this.prepareTmpDir(key).catch((error: unknown) => {
      this.noteStartFailure(key, error)
      throw error
    })
    // A move to another route starts on the new route's model: the saved one belongs to the route being left.
    const moving = this.routeChanges.has(key)
    const savedValue = moving ? undefined : this.state.tasks[key]?.config?.find(option => option.category === 'model')?.currentValue
    const gatewayProfile = this.selection.profile?.gateway
    const savedModel =
      confirmed.route && gatewayProfile?.via === 'launch' && gatewayProfile.models && savedValue
        ? gatewayProfile.models.id(savedValue, confirmed.route.wire)
        : savedValue
    if (confirmed.route && savedValue && savedModel === undefined)
      throw new AppError(409, 'model-route-changed', `${this.agent.name} 没有报告这个模型服务的模型，不能恢复本轮。请核对模型设置。`)
    // Launch routes expose service IDs directly. A later confirmed model is also the one a renewed lease must admit.
    const route =
      confirmed.route && savedModel && this.selection.profile?.gateway?.via === 'launch'
        ? { ...confirmed.route, model: savedModel }
        : confirmed.route
    const materializedEnv = await this.selection.profile?.materialize?.({
      dataDir: this.options.dataDir,
      ...(route ? { route: { route, directory: sessionTmpDir } } : {}),
      session: {
        directory: sessionTmpDir,
        thinking: this.launchThinkingChanges.get(key)?.selected ?? this.state.tasks[key]?.acp.launchThinking,
      },
    })
    const processMode = this.selection.profile?.processMode
    // A resumed private chat keeps its own persisted mode; this read never repairs/widens it for another Agent.
    const readMode = this.checking.has(key) || (consultationRun && this.state.tasks[key]?.acp.acpSessionId)
    const mode = readMode ? undefined : (this.processModeChanges.get(key)?.value ?? confirmed.launchMode ?? this.profile?.expectedMode)
    const processSettings = await processMode?.prepare(sessionTmpDir, mode, consultationExecution)
    this.assertOpen()
    // Opened as late as it can be: the route's files name the gateway's address. Closed again if anything before the
    // spawn fails.
    const gateway = route ? this.openGateway(key, route) : undefined
    let delivered: { env: Record<string, string>; args: string[]; sessionMeta?: Record<string, unknown> } | undefined
    let command: string
    try {
      delivered = gateway
        ? await this.deliverGateway(
            gateway,
            route!,
            sessionTmpDir,
            this.launchThinkingChanges.get(key)?.selected ?? this.state.tasks[key]?.acp.launchThinking,
          )
        : undefined
      this.assertOpen()
      // Checked again after the awaits: the command found on PATH or the project configuration may have changed meanwhile.
      ;({ command } = await this.assertLaunch(cwd, confirmed))
      this.assertOpen()
      this.processModeChanges.get(key)?.authorize?.()
      this.launchThinkingChanges.get(key)?.authorize?.()
      this.routeChanges.get(key)?.authorize?.()
      assertAccountWorkspace(this.envAccount(confirmed.account), cwd, confirmed.folders?.paths)
      this.makeRoom(key)
      if (run?.authorizeConsultation) this.authorizeConsultation(key, run.id)
    } catch (error) {
      gateway?.close()
      this.noteStartFailure(key, error)
      throw error
    }
    let live!: Live
    let wire: AgentWire
    const startedAt = this.clock()
    const trace = this.openTrace(key)
    const selectedModel = savedModel && gateway?.models.includes(savedModel) ? savedModel : route?.model
    const savedEffort = moving
      ? undefined
      : this.state.tasks[key]?.config?.find(option => option.category === 'thought_level')?.currentValue
    try {
      const args = [...this.agent.args, ...this.folderArgs(confirmed.folders)]
      const end = processMode?.only ? args.indexOf('--') : -1
      args.splice(end === -1 ? args.length : end, 0, ...(processSettings?.args ?? []))
      wire = openWire(
        this.selection.profile?.wire,
        {
          command,
          args: [...args, ...(delivered?.args ?? [])],
          cwd,
          env: agentEnvironment({
            resolvedCommand: command,
            profile: this.profile,
            materializedEnv: { ...materializedEnv, ...processSettings?.env },
            definitionEnv: this.agent.env,
            account: this.envAccount(confirmed.account),
            sessionTmpDir,
            ...(delivered ? { gatewayEnv: delivered.env } : {}),
          }),
          maxLineBytes: this.limits.maxLineBytes,
          redact: this.redact,
          log: this.limits.log,
          backlog: waiting => this.telemetry.writeBacklog(key, waiting),
          ...(trace ? { trace } : {}),
        },
        {
          request: (method, params, id) => this.onRequest(live, method, params, id),
          notification: (method, params) => this.onNotification(live, method, params),
          exit: info => this.onExit(live, info),
        },
        {
          ...(gateway
            ? {
                route: {
                  model: selectedModel!,
                  models: gateway.models,
                  modelCapabilities: gateway.modelCapabilities,
                  setThinking: gateway.setThinking,
                  ...(this.selection.profile?.wire === 'codex' && savedEffort
                    ? { effort: savedEffort === GATEWAY_DEFAULT_EFFORT ? null : savedEffort }
                    : {}),
                },
              }
            : {}),
          ...(this.limits.claudeStore ? { claudeStore: true } : {}),
          ...(this.limits.cliStore ? { cliStore: this.limits.cliStore } : {}),
        },
      )
    } catch (error) {
      gateway?.close()
      if (trace) this.endTrace(trace, { code: null, signal: null })
      const detail = clip(this.redact(message(error)), 1000)
      // A warm-up that could not start is not the Harness's status: the next turn tries again and says why.
      if (!this.warming.has(key) || this.runs.has(key)) {
        this.health.lastError = `无法启动：${clip(detail, 300)}`
        this.limits.log(`${name} 会话 ${key} 启动失败：${clip(detail, 300)}`)
      }
      throw new AppError(503, 'agent-start-failed', `${name} 启动失败：${detail}`)
    }
    if (gateway) {
      // A token outlives neither its process nor a change to the service it names.
      void wire.exited.then(() => gateway.close())
    }
    if (trace) void wire.exited.then(info => this.endTrace(trace, info))
    live = {
      key,
      ...(confirmed.account && confirmed.account !== this.agent.id ? { account: confirmed.account } : {}),
      ...(this.warming.has(key) && !this.runs.has(key) ? { warmOnly: true as const } : {}),
      wire,
      startedAt,
      ...(trace ? { trace } : {}),
      ...(cacheDirectory ? { commandCache: { directory: cacheDirectory, confirmed: structuredClone(confirmed), ordinal: 0 } } : {}),
      ...(gateway ? { gateway } : {}),
      ...(delivered?.sessionMeta ? { gatewayMeta: delivered.sessionMeta } : {}),
      initialized: false,
      capabilities: {
        resume: false,
        list: false,
        load: false,
        delete: false,
        close: false,
        additionalDirectories: false,
        images: false,
        embeddedContext: false,
        steer: false,
        steerAttachments: false,
        logout: false,
        authStatus: false,
      },
      authMethods: [],
      sessions: new Map(),
      ...(processMode ? { processModes: new Map<string, string>() } : {}),
      ...(consultationRun && consultationExecution
        ? { consultationRun, consultationExecution, consultationSessions: new Set<string>() }
        : {}),
      ...(mode ? { launchMode: mode } : {}),
      children: new Map(),
      lastUsed: Date.now(),
    }
    this.lives.set(key, live)
    const purpose: ProcessPurpose = live.warmOnly
      ? 'warm-up'
      : this.runs.has(key)
        ? 'turn'
        : this.state.tasks[key]
          ? 'session'
          : 'auxiliary'
    this.telemetry.processStart(key, purpose)
    try {
      const result = initializeResult.safeParse(
        await wire.request(
          'initialize',
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: clientCapabilities(
              this.selection.preset?.signIn === undefined,
              this.options.askUser !== undefined,
              this.selection.profile?.readPlan === undefined,
            ),
            clientInfo: { name: 'latch', title: 'Latch', version: CLIENT_VERSION },
          },
          Math.min(this.limits.handshakeTimeoutMs, this.limits.requestTimeoutMs),
        ),
      )
      if (!result.success) throw new Error('initialize 响应无效')
      if (result.data.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(`Harness 使用 ACP 协议版本 ${result.data.protocolVersion}，Latch 仅支持版本 ${PROTOCOL_VERSION}`)
      }
      const reported =
        result.data.agentInfo?.version ?? (this.selection.profile?.versionInMeta ? result.data._meta?.agentVersion : undefined) ?? undefined
      if (gatewayVersion) {
        const actual = (this.selection.profile?.gateway?.commandVersionOnly ? undefined : reported) ?? gatewayVerdict?.version
        const compared = actual ? compareVersions(actual, gatewayVersion.minimum) : undefined
        if (compared === undefined || compared < 0)
          throw new AppError(
            409,
            'harness-version-unsupported',
            `${name} 经 Latch 使用模型服务需要 ${gatewayVersion.minimum} 或更高版本；当前版本${actual ? `为 ${clip(this.redact(actual), 64)}` : '无法确认'}。请使用受支持的官方命令后重试。`,
          )
      }
      const rule = this.profile?.versionRule
      if (rule && (typeof reported !== 'string' || !new RegExp(rule.pattern).test(reported))) {
        throw new AppError(
          409,
          'harness-version-unsupported',
          `${name} 版本 ${clip(this.redact(reported ?? '未知'), 64)} 未经验证（${rule.message}），已拒绝启动。`,
        )
      }
      const capabilities = result.data.agentCapabilities
      const promptSteer = this.selection.profile?.promptSteer === true
      live.capabilities = {
        resume: capabilities?.sessionCapabilities?.resume != null,
        list: capabilities?.sessionCapabilities?.list != null,
        load: capabilities?.loadSession === true,
        delete: capabilities?.sessionCapabilities?.delete != null || this.selection.profile?.deleteMethod !== undefined,
        close: capabilities?.sessionCapabilities?.close != null,
        additionalDirectories: isObject(capabilities?.sessionCapabilities?.additionalDirectories),
        images: capabilities?.promptCapabilities?.image === true,
        embeddedContext: capabilities?.promptCapabilities?.embeddedContext === true,
        steer: result.data._meta?.steering?.supported === true || promptSteer,
        steerAttachments:
          (result.data._meta?.steering?.supported === true && result.data._meta.steering.attachments === true) || promptSteer,
        logout: capabilities?.auth?.logout != null,
        authStatus: capabilities?._meta?.authStatus != null,
      }
      this.learnPromptCapabilities(live.capabilities)
      const answersStatus = capabilities?.auth?.status != null
      if (live.account === undefined) {
        this.auth.learn(command, terminalLogins(result.data.authMethods), live.capabilities.logout, answersStatus)
        // Asked once for each process, without holding its start up; what changes later the agent sends itself. Not a
        // process on Latch's model gateway: the credential it would speak of is Latch's, not this definition's login.
        if (answersStatus && !live.gateway)
          void wire.request(AUTH_STATUS_REQUEST, {}, this.limits.requestTimeoutMs).then(
            answer => {
              if (this.lives.get(key) === live) this.noteLogin(live, statusLogin(answer), true)
            },
            // An agent that does not answer has said nothing about its login.
            () => {},
          )
      }
      live.authMethods = (result.data.authMethods ?? []).slice(0, 16).map(method => ({
        name: clip(this.redact(method.name), 200),
        ...(method.description ? { description: clip(this.redact(method.description), 500) } : {}),
      }))
      if (reported) live.agentVersion = clip(reported, 100)
      if (result.data._meta?.modelState !== undefined || result.data._meta?.availableCommands !== undefined) {
        live.startMeta = {
          ...(result.data._meta.modelState !== undefined ? { modelState: result.data._meta.modelState } : {}),
          ...(result.data._meta.availableCommands !== undefined ? { availableCommands: result.data._meta.availableCommands } : {}),
        }
      }
      if (gateway && this.selection.profile?.gateway?.via === 'providers')
        await this.setProvider(wire, capabilities?.providers !== undefined, gateway)
      live.initialized = true
      this.health.lastError = undefined
      live.handshakeMs = Math.max(0, this.clock() - startedAt)
      this.telemetry.handshake(key, live.handshakeMs, result.data.protocolVersion, wire.noise ?? 0)
      return live
    } catch (error) {
      const info = error instanceof ConnectionClosed ? error.info : await wire.stop('kill', this.limits.stopGraceMs)
      if (error instanceof AppError) {
        this.health.lastError = clip(error.message, 300)
        throw error
      }
      const profileGateway = route ? this.selection.profile?.gateway : undefined
      const refusal = profileGateway?.via === 'launch' ? profileGateway.startupFailure?.(info.stderr ?? '') : undefined
      if (refusal) throw new AppError(409, 'model-route-unavailable', refusal)
      const exited = error instanceof ConnectionClosed || error instanceof ConnectionStopping ? info : undefined
      if (this.closed) throw new AppError(503, 'runtime-closed', '运行节点已关闭')
      if (error instanceof RequestTimeout) {
        // The step that timed out: `initialize`, or a setup request after it (the gateway's `providers/*`).
        const refused =
          error.method === 'initialize'
            ? this.handshakeTimeout('initialize', Math.min(this.limits.handshakeTimeoutMs, this.limits.requestTimeoutMs))
            : this.handshakeTimeout(error.method, this.limits.requestTimeoutMs)
        this.health.lastError = clip(refused.message, 300)
        throw refused
      }
      // The agent's own error text can echo configured secrets; its stderr goes only to the Host log.
      const detail = clip(
        this.redact(
          exited
            ? exited.reason === 'spawn'
              ? `无法启动（${exited.error}）`
              : `进程退出（${describeExit(exited)}）`
            : error instanceof RequestTimeout
              ? '初始化超时'
              : message(error),
        ),
        1000,
      )
      this.health.lastError = clip(detail, 300)
      if (!info.stderr) this.limits.log(`${name} 会话 ${key} 启动失败：${clip(detail, 300)}`)
      throw new AppError(503, 'agent-start-failed', `${name} 启动失败：${detail}${info.stderr ? '。错误输出已记入日志。' : ''}`)
    }
  }

  /**
   * The protocol trace of the process about to start for `key`, when the owner turned tracing on. None for a session
   * that carries attachments, as its stderr is never logged; none for the wires that exchange no lines with their
   * process (Claude's SDK holds the pipes itself, OpenCode is spoken to over HTTP).
   */
  private openTrace(key: string): ProtocolTrace | undefined {
    const wire = this.selection.profile?.wire
    if (!this.limits.protocolTrace || wire === 'claude' || wire === 'opencode') return undefined
    const task = this.state.tasks[key]
    if (this.runs.get(key)?.attachments?.length || task?.messages.some(message => message.attachments?.length)) return undefined
    const trace = new ProtocolTrace({
      directory: join(this.options.dataDir, 'traces'),
      redact: this.redact,
      log: this.limits.log,
      start: { harness: this.agent.id, session: key },
      ...(wire ? { wire } : {}),
    })
    this.traces.add(trace)
    return trace
  }

  private endTrace(trace: ProtocolTrace, info: { code: number | null; signal: string | null }): void {
    trace.exit(info)
    void trace.settled().then(() => this.traces.delete(trace))
  }

  /** Attachment input is about to go to this process: its stderr is no longer logged, and its trace ends here. */
  private attachmentsReach(live: Live): void {
    live.receivedAttachments = true
    live.trace?.stop('attachments')
  }

  private noteStartFailure(key: string, error: unknown): void {
    if (!(error instanceof AppError) || error.code !== 'agent-start-failed') return
    if (this.warming.has(key) && !this.runs.has(key)) return
    const shown = clip(this.redact(error.message), 300)
    this.health.lastError = shown
    this.limits.log(`${this.agent.name} 会话 ${key}：${shown}`)
  }

  private onExit(live: Live, info: ExitInfo): void {
    const current = this.lives.get(live.key) === live
    if (current) {
      this.lives.delete(live.key)
      const activeRun = this.runs.get(live.key)
      if (activeRun) {
        this.stopInPromptSubagentPoll(activeRun)
        activeRun.wakeReactiveWait?.()
      }
      const task = this.state.tasks[live.key]
      if (
        task
        && (live.wire.hasActiveCodexMember
          || task.messages.some(item => item.subagent?.status === 'running' || item.subagent?.status === 'waiting'))
      ) {
        if (settleLostSubagents(task, this.now())) {
          this.touch(task)
          this.mark(task.summary.id)
          this.notify(live.key)
        }
      }
      this.releaseTools(live.key)
    }
    live.tools?.close()
    const authChanged = this.auth.forget(live)
    this.quotaFacts.gone(live)
    clearTimeout(live.idleTimer)
    live.sessions.clear()
    for (const permission of [...this.permissions.values()]) {
      if (permission.live === live) this.closePermission(permission, CANCELLED_OUTCOME, this.unanswered(), true)
    }
    const unexpected = !info.reason || info.reason === 'overflow'
    // A process only warmed ahead of a turn says nothing yet about whether the Harness keeps crashing on real work.
    if (unexpected && !live.warmOnly) {
      this.health.crashed()
      if (live.initialized) this.health.lastError = `进程意外退出（${describeExit(info)}）`
    }
    // Normal idle exits do not change global catalog/health state; avoid aborting other sessions' detail requests.
    if (unexpected || authChanged) this.notify()
    try {
      // Every process's end is said once; what it wrote to stderr only for one that ended by itself or never started up.
      const exit = this.redact(describeExit(info))
      if (!info.stderr || (!unexpected && live.initialized)) this.telemetry.processExit(live.key, info, live.initialized, exit)
      else {
        const sensitive =
          live.receivedAttachments
          || this.runs.get(live.key)?.attachments?.length
          || this.runs.get(live.key)?.sensitiveOutput
          || this.state.tasks[live.key]?.messages.some(message => message.attachments?.length)
        this.telemetry.processExit(
          live.key,
          info,
          live.initialized,
          exit,
          sensitive ? '；含附件会话的错误输出未写入日志。' : `，stderr 末尾（已脱敏）：\n${info.stderr}`,
        )
      }
    } catch {
      /* Diagnostics never block cleanup. */
    }
    if (info.noise && (unexpected || info.reason === 'stalled' || !live.initialized)) {
      try {
        this.limits.log(`Harness ${this.agent.id} 会话 ${live.key} 的标准输出里有 ${info.noise} 行没能按协议消息处理，已忽略。`)
      } catch {
        /* Diagnostics never block cleanup. */
      }
    }
  }

  /** Binds the task's ACP session on its process (new, resumed or loaded) and confirms its mode. Concurrent calls share one attempt. */
  private attach(taskId: string): Promise<Binding> {
    const existing = this.attaching.get(taskId)
    if (existing) return existing.promise
    const controller = new AbortController()
    const promise = this.bind(taskId, controller.signal).finally(() => {
      this.attaching.delete(taskId)
      this.scheduleIdle(taskId)
    })
    this.attaching.set(taskId, { promise, controller })
    return promise
  }

  private async bind(taskId: string, signal: AbortSignal): Promise<Binding> {
    const task = this.task(taskId)
    const { cwd } = task.acp
    const running = this.lives.get(taskId)
    if (running) this.holdIdle(running)
    let live: Live | undefined
    let quiet = false
    try {
      // A session's folders are checked before every start, resume or load of its agent: they change what it receives.
      if (task.summary.folders !== undefined) await this.assertWorkspace(task)
      live = await abortable(this.ensureProcess(taskId, cwd, confirmedOf(task.acp)), signal)
      this.holdIdle(live)
      const current = this.task(taskId).acp.acpSessionId
      // Mode reports while a session is set up and first checked are its starting point, not drift. A bound session
      // may be mid-turn, where only the modes of Latch's own changes are expected.
      if (!current || live.sessions.get(current) !== taskId) {
        this.enter(this.quiet, taskId)
        quiet = true
      }
      const binding = await this.session(taskId, live, signal)
      // 核对 only reads: no start choice and no mode is set, and no turn can follow until it ends; the next turn's
      // binding sets and reads back the mode as always.
      if (this.checking.has(taskId) || this.processModeChanges.has(taskId) || this.launchThinkingChanges.has(taskId)) return binding
      if (live.consultationRun) this.verifyConsultation(taskId, binding)
      const unrouted = this.routeModel(taskId)
      const refused = unrouted ?? (await this.applyStart(taskId, binding, signal))
      // applyStart reads back model and other settings. Only an ordinary turn may repair a mismatched permission mode.
      if (live.consultationRun) this.verifyConsultation(taskId, binding)
      else await this.verifyMode(taskId, binding, signal)
      if (refused) throw refused
      return binding
    } catch (error) {
      if (signal.aborted) throw signal.reason
      throw this.publicError(error, live)
    } finally {
      if (live) delete live.openingCommands
      if (quiet) this.leave(this.quiet, taskId)
    }
  }

  /** Older sessions did not mount render_ui. Rebind a restorable idle session once, keeping the original skills. */
  private async enableGenerativeUi(id: string): Promise<void> {
    const { acp } = this.task(id)
    if (!this.takesMcpServers()) {
      acp.generativeUi = true
      return
    }
    if (!acp.generativeUi) {
      await ensureSessionSkills(skillsDirectory(this.options.dataDir, id))
      acp.generativeUi = true
    }
    // A warm binding may have been opened with the previous tool list. Do not interrupt an execution or lose
    // a session the harness cannot restore. That binding can still use the Markdown fence hint.
    const pending = this.attaching.get(id)
    if (pending) await pending.promise.catch(() => {})
    const live = this.lives.get(id)
    const current = acp.acpSessionId
    if (
      current
      && live?.sessions.get(current) === id
      && live.uiSession !== current
      && (live.capabilities.resume || live.capabilities.load)
      && !live.wire.stopping
      && !live.wire.hasRunningExecution
      && !live.wire.hasActiveCodexMember?.()
      && !hasUnsettledChildren(live, id)
    )
      await live.wire.stop('stop', this.limits.stopGraceMs)
  }

  /**
   * Whether this harness takes MCP servers in `session/new`: every ACP agent does, except where its preset says it does
   * not (pi, whose RPC mode takes none).
   */
  private takesMcpServers(): boolean {
    return this.selection.profile?.wire !== 'pi' && this.selection.preset?.skillServer !== false
  }

  /**
   * A fresh token of the Host's tool gateway for the session's browser tools on this process, revoking the one before it;
   * none for a harness that takes no MCP servers, when the Host has no gateway, or when the Host declines (no browser
   * provider registered now): the next open,
   * resume, load or fork asks again. The Host checks the session again on every call.
   */
  private openTools(taskId: string, live: Live): ToolGatewayLease | undefined {
    live.tools?.close()
    delete live.tools
    const gateway = this.options.toolGateway
    if (!gateway || !this.takesMcpServers()) return undefined
    let lease: ToolGatewayLease | undefined
    try {
      lease = gateway.open({ sessionId: taskId, describe: (tool, args) => this.describeToolCall(taskId, tool, args) })
    } catch (error) {
      this.limits.log(`${this.agent.name} 会话 ${taskId} 没有拿到浏览器工具：${clip(this.redact(message(error)), 200)}`)
      return undefined
    }
    if (!lease) return undefined
    this.rememberToken(lease.token)
    live.tools = lease
    // A token outlives neither its process nor the next one issued for the session.
    void live.wire.exited.then(() => lease.close())
    return lease
  }

  /**
   * Fresh tokens for the session's own MCP servers (Latch's, as the Host defines them now) on this process, revoking the
   * ones before: none for a harness that takes no MCP servers or a Host without a gateway. A server that fails to start
   * is said in the session, which goes on without it.
   */
  private async openMcp(taskId: string, live: Live): Promise<McpServerLease[]> {
    for (const lease of live.mcp ?? []) lease.close()
    delete live.mcp
    const gateway = this.options.toolGateway
    if (!gateway?.openMcp || !this.takesMcpServers()) return []
    const task = this.task(taskId)
    let leases: McpServerLease[]
    try {
      leases = await gateway.openMcp({
        sessionId: taskId,
        ...(task.summary.agent ? { agentId: task.summary.agent.customAgentId } : {}),
        projectId: task.summary.workspaceId ?? 'default',
        cwd: task.acp.cwd,
        onFailed: (name, reason) => this.noteMcpFailure(taskId, name, reason),
      })
    } catch (error) {
      this.limits.log(`${this.agent.name} 会话 ${taskId} 没有拿到 MCP 服务器：${clip(this.redact(message(error)), 200)}`)
      return []
    }
    for (const lease of leases) this.rememberToken(lease.token)
    live.mcp = leases
    void live.wire.exited.then(() => {
      for (const lease of leases) lease.close()
    })
    return leases
  }

  private noteMcpFailure(taskId: string, name: string, reason: McpStartFailure): void {
    const task = this.state.tasks[taskId]
    if (!task) return
    task.messages.push({
      id: randomUUID(),
      role: 'system',
      text: `MCP 服务器「${name}」没有启动：${MCP_FAILURE_TEXT[reason]}`,
      createdAt: this.now(),
    })
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(taskId)
  }

  /**
   * The session's own row of a call that reached the tool gateway: the oldest unmatched call of this turn whose name or
   * title is exactly `tool` of the `latch-browser` server (as `mcp__latch-browser__<tool>`, Codex's
   * `latch-browser.<tool>`, or `latch-browser: <tool>`) and whose input is `args`. Its approval is named only when that row
   * is the only such call, since two identical calls cannot be told apart. Nothing when the agent reports no such row (it
   * need not); the records then carry the gateway's call alone. And whether the session's turn runs, so the Host refuses
   * a call between turns or while a stop settles.
   */
  private describeToolCall(taskId: string, tool: string, args: Record<string, unknown>): ToolGatewayCallContext {
    const run = this.runs.get(taskId)
    const context: ToolGatewayCallContext = { turn: !run?.sent ? 'none' : run.cancelRequested ? 'stopping' : 'running' }
    if (run) {
      context.runId = run.id
      const key = `tools:${randomUUID()}`
      context.waitForUser = () => {
        run.clock.openWait(key)
        return () => run.clock.closeWait(key)
      }
    }
    const calls = this.tools.get(taskId)?.calls
    if (!calls) return context
    let wanted: string
    try {
      wanted = canonicalJson(args)
    } catch {
      return context
    }
    const sameInput = (input: unknown) => {
      try {
        return canonicalJson(input) === wanted
      } catch {
        return false
      }
    }
    const names = new Set([`mcp__latch-browser__${tool}`, `latch-browser.${tool}`, `latch-browser: ${tool}`])
    const matches = [...calls.values()].filter(
      state =>
        !state.gatewayMatched
        && !state.final
        && state.status !== 'completed'
        && state.status !== 'failed'
        && [state.name, state.title].some(value => typeof value === 'string' && names.has(value.trim()))
        && sameInput(state.rawInput),
    )
    const [oldest] = matches
    if (!oldest) return context
    oldest.gatewayMatched = true
    context.toolCallId = oldest.id.slice('tool:'.length)
    if (matches.length === 1 && oldest.decision?.outcome === 'allowed' && oldest.approvalId) context.approvalId = oldest.approvalId
    return context
  }

  private async session(taskId: string, live: Live, signal: AbortSignal): Promise<Binding> {
    const wire = live.wire
    // Opening a session is bounded more tightly than other requests: an agent that never answers is stopped and the
    // start refused, so the session fails with a reason instead of running until the general timeout.
    const setupMs = Math.min(this.limits.sessionSetupTimeoutMs, this.limits.requestTimeoutMs)
    const setup = (method: string, params: unknown): Promise<unknown> => {
      if (live.consultationRun) this.authorizeConsultation(taskId, live.consultationRun)
      else this.runs.get(taskId)?.authorizeConsultation?.()
      this.processModeChanges.get(taskId)?.authorize?.()
      this.launchThinkingChanges.get(taskId)?.authorize?.()
      this.routeChanges.get(taskId)?.authorize?.()
      const request = live.gatewayMeta && params && typeof params === 'object' ? { ...params, _meta: live.gatewayMeta } : params
      live.openingCommands = {
        sessionId: method === 'session/resume' || method === 'session/load' ? current : undefined,
        reports: new Map(),
      }
      const began = this.clock()
      const opened = (result: unknown): unknown => {
        const how = SESSION_OPENINGS[method]
        if (how) this.telemetry.sessionOpen(taskId, how, this.clock() - began)
        return result
      }
      return wire.request(method, request, setupMs, signal).then(opened, async (error: unknown) => {
        if (!(error instanceof RequestTimeout)) throw error
        // The turn fails once the process is gone, as after an initialize that timed out: stdin closed, then signals.
        await wire.stop('stop', this.limits.stopGraceMs)
        throw this.handshakeTimeout(method, setupMs)
      })
    }
    const task = this.task(taskId)
    const cwd = task.acp.cwd
    const current = task.acp.acpSessionId
    if (current && live.sessions.get(current) === taskId) return { live, acpSessionId: current }
    // ACP wants the whole list again for every new, resumed or loaded session: omitting it would drop the folders.
    const passed = storedFolders(task.acp)
    const directories = passed?.via === 'acp' ? { additionalDirectories: [...passed.paths] } : {}
    const board = task.acp.workProposals === true && this.options.proposeWork !== undefined
    if (task.acp.proposals || board) await this.clearProposals(taskId)
    // The team tools ride on the board's channel; the roster beside them says whether they are listed now.
    const team = task.acp.workProposals === true && this.teamTools()
    if (team) {
      await this.clearRounds(taskId)
      // A member's first start comes before the Host has it on record: its tools are listed from the start all the same,
      // and its view of the team follows as soon as the Host has it (`teamChanged`).
      // Only its very first start, before the agent has a session: later the Host alone says whether it is a member.
      const member = this.options.teamMember?.(taskId) ?? (task.acp.teamMember && !current ? { contract: TEAM_STARTING } : undefined)
      await writeTeamRoster(skillsDirectory(this.options.dataDir, taskId), this.options.teamRoster?.(taskId), member).catch(
        (error: unknown) =>
          this.limits.log(`${this.agent.name} 会话 ${taskId} 的团队名单没有写入：${clip(this.redact(message(error)), 200)}`),
      )
    }
    const canServeSkills = this.takesMcpServers()
    const generativeUi = !live.consultationRun && canServeSkills && task.acp.generativeUi === true
    const skilled =
      !live.consultationRun && canServeSkills && (task.acp.skills === true || task.acp.proposals === true || board || team || generativeUi)
    const mcpServers: unknown[] = skilled
      ? [
          skillsServer(
            skillsDirectory(this.options.dataDir, taskId),
            task.acp.proposals === true,
            task.acp.proposalsCleared ?? 0,
            board,
            undefined,
            team ? { roundsTaken: task.acp.roundsCleared ?? 0 } : undefined,
            generativeUi,
          ),
        ]
      : []
    const tools = live.consultationRun ? undefined : this.openTools(taskId, live)
    if (tools) mcpServers.push(browserServer(tools))
    const leases = live.consultationRun ? [] : await this.openMcp(taskId, live)
    for (const lease of leases) mcpServers.push(mcpBridgeServer(lease))
    // Any harness launched with a gateway token in its environment may pass that environment to Latch's local MCP
    // servers (Grok, OpenCode, Claude, etc.): Latch's own servers never use it, so each gets it blanked.
    const routed = this.selection.profile?.gateway
    if (live.gateway && routed?.via === 'launch') {
      const names = [...new Set([routed.tokenEnv, ...Object.values(routed.tokenEnvByWire ?? {})])]
      for (const server of mcpServers as Array<{ env: Array<{ name: string; value: string }> }>)
        server.env = [...server.env.filter(item => !names.includes(item.name)), ...names.map(name => ({ name, value: '' }))]
    }
    // The guides of the servers given this time, before the agent starts its skills server.
    if (skilled)
      await writeSessionGuides(skillsDirectory(this.options.dataDir, taskId), [
        ...leases.flatMap(lease => (lease.skill ? [lease.skill] : [])),
        ...(generativeUi
          ? [
              {
                id: 'latch-generative-ui',
                name: 'Latch Generative UI',
                description: 'How to render inline interactive metrics, charts, tables, controls, forms, and HTML widgets in Latch.',
                content: GENERATIVE_UI_GUIDE,
              },
              {
                id: 'latch-generative-ui-examples',
                name: 'Latch UI examples',
                description:
                  'Validated JSON for controls, charts, tables, forms and an offline canvas. Read for the exact field shapes before rendering.',
                content: GENERATIVE_UI_EXAMPLES,
              },
            ]
          : []),
      ]).catch((error: unknown) =>
        this.limits.log(`${this.agent.name} 会话 ${taskId} 的内置技能没有写入：${clip(this.redact(message(error)), 200)}`),
      )
    if (passed?.via === 'acp' && !live.capabilities.additionalDirectories) {
      void live.wire.stop('stop', this.limits.stopGraceMs)
      throw this.foldersUnsupported(false)
    }
    let acpSessionId: string
    let result: unknown
    let carried: string | undefined
    if (!current) {
      result =
        (await this.ownFork(taskId, live, setup, mcpServers, directories))
        ?? (await setup('session/new', { cwd, mcpServers, ...directories }))
      const id = sessionState.safeParse(result)
      if (!id.success || !id.data.sessionId) throw new AppError(502, 'agent-protocol', `${this.agent.name} 未返回有效的会话标识`)
      acpSessionId = id.data.sessionId
      if (!task.acp.route && this.selection.profile?.sessionAuth) this.observeOwnLogin(live, 'authenticated')
    } else if (this.routeChanges.get(taskId)?.carry) {
      if (!live.wire.carries) throw new AppError(409, 'harness-session-lost', `${this.agent.name} 不能把会话带到另一个模型来源。`)
      result = await setup(CARRY_METHOD, { sessionId: current, cwd, mcpServers, ...directories })
      const id = sessionState.safeParse(result)
      if (!id.success || !id.data.sessionId || id.data.sessionId === current)
        throw new AppError(502, 'agent-protocol', `${this.agent.name} 未返回有效的会话标识`)
      acpSessionId = id.data.sessionId
      carried = current
    } else if (live.capabilities.resume) {
      // A session Latch started may hold OpenCode's claim of a run Latch cut off; one brought in may be running elsewhere.
      const own = this.selection.profile?.wire === 'opencode' && !task.acp.imported ? { [RELEASE_CLAIM]: true } : {}
      // Codex does not persist the client's collaboration choice on the thread. Restore it independently of permissions.
      const collaboration =
        this.selection.profile?.wire === 'codex' ? task.config?.find(item => item.id === CODEX_COLLABORATION_ID)?.currentValue : undefined
      result = await setup('session/resume', {
        sessionId: current,
        cwd,
        mcpServers,
        ...directories,
        ...own,
        ...(collaboration ? { collaboration } : {}),
      })
      acpSessionId = current
    } else if (live.capabilities.load) {
      await this.assertLoadSafe(current)
      // The replay arrives before the response while the session is still unbound, so it is discarded.
      result = await setup('session/load', { sessionId: current, cwd, mcpServers, ...directories })
      acpSessionId = current
    } else {
      throw new AppError(409, 'harness-session-lost', '该 Harness 不支持恢复会话，请新建会话')
    }
    // Read before the session is bound: nothing may await between binding it and recording it.
    const facts = await this.permissionFacts(result, cwd)
    const target = this.state.tasks[taskId]
    if (!target) throw new AppError(404, 'task-not-found', '找不到该任务')
    live.sessions.set(acpSessionId, taskId)
    if (generativeUi) live.uiSession = acpSessionId
    else delete live.uiSession
    this.noteLatchMcp(live, acpSessionId, mcpServers)
    if (live.wire.reconcileCodexTeam) {
      const memberIds = new Set(target.messages.flatMap(message => (message.subagent?.team ? [message.subagent.team.memberId] : [])))
      live.wire.reconcileCodexTeam(
        memberIds.size
          ? (root, child, turn) => {
              const member = sha256Hex(JSON.stringify([taskId, root, child]))
              return (
                memberIds.has(member) && (turn === undefined || target.acp.codexMemberTurns?.[member] === codexMemberTurnHash(member, turn))
              )
            }
          : undefined,
      )
    }
    this.askQuota(live)
    // What the process was answered for before this session was on record goes into it now.
    const heldNotes = live.heldNotes?.splice(0) ?? []
    for (const note of heldNotes)
      target.messages.push({ id: randomUUID(), role: 'system', text: clip(this.redact(note), 4000), createdAt: this.now() })
    target.acp.acpSessionId = acpSessionId
    const parsed = sessionState.safeParse(result)
    const opening = live.openingCommands
    delete live.openingCommands
    const configured = this.selection.profile?.catalogueRead
    const commands =
      opening?.reports.get(acpSessionId)
      ?? (parsed.success && parsed.data.availableCommands !== undefined
        ? this.readCommands(live, parsed.data.availableCommands)
        : undefined)
      ?? (configured && 'fromInitialize' in configured && isRecord(live.startMeta) && live.startMeta.availableCommands !== undefined
        ? this.readCommands(live, live.startMeta.availableCommands)
        : undefined)
    const openingSkills = opening?.skills?.get(acpSessionId)
    if ((commands || openingSkills) && !signal.aborted && !this.closed && !wire.stopping && this.lives.get(live.key) === live) {
      if (commands) target.commands = commands
      if (openingSkills) this.applySkillsUpdate(live, target, openingSkills)
      this.noteCommandCatalogue(live, target)
    }
    if (carried) {
      this.retireSession(target.acp, carried, target.acp.account)
      // The old route cannot open the agent's new session: from here the move stands, with this write.
      delete target.acp.routeMove
      delete target.acp.accountMove
      if (target.acp.route) target.summary.modelRoute = routeSummary(target.acp.route)
      else delete target.summary.modelRoute
      if (target.acp.account) target.summary.account = target.acp.account
      else delete target.summary.account
    }
    target.acp.deletable = live.capabilities.delete
    if (facts) target.acp.permissionFacts = facts
    else delete target.acp.permissionFacts
    void this.readSavedRules(taskId, live, target.acp.cwd).catch(() => {})
    if (live.agentVersion) target.acp.agentVersion = live.agentVersion
    // What the harness's own settings do that Latch's approvals do not show (Claude's direct wire reads them).
    const said = z.object({ _meta: z.object({ latch: z.object({ permissionNotes: z.array(z.string()).max(20) }) }) }).safeParse(result).data
      ?._meta.latch.permissionNotes
    if (said?.length)
      this.settingsNotes.set(
        taskId,
        said.map(note => clip(this.redact(note), 600)),
      )
    else this.settingsNotes.delete(taskId)
    const folded = parsed.success ? foldConfig(parsed.data, this.latchMarks(), this.hiddenConfig()) : undefined
    if (folded || live.processModes?.has(acpSessionId)) {
      this.configReported(taskId)
      const earlier = current && this.selection.profile?.resumeResetsOptions ? target.config : undefined
      target.config = this.offered(target, folded?.options ?? [], live.gateway)
      if (earlier) this.carryChoices(target, earlier)
      target.acp.configSource = folded?.source ?? 'options'
      target.acp.legacySelectors = folded?.legacySelectors
      this.applyModel(target)
      // What a session on a route offers is what the gateway's service has, not the harness's own list.
      // Another account's list is that account's, not this definition's draft list.
      if (live.account === undefined) {
        if (!target.acp.route) {
          if (!current) this.noteStartCatalogue(target, target.config, result)
          else this.noteModelOptions(target, target.config)
        } else if (!current) this.noteServiceOptions(target, target.config, live.gateway)
      }
    }
    // A restored session can come back in another mode than the previous process last reported, so the recorded
    // mode is no evidence; unless this response reports one, the mode is set and read back before the next prompt.
    if (target.config?.some(item => this.isModeOption(target, item)) && (folded || live.processModes?.has(acpSessionId)))
      this.unconfirmed.delete(taskId)
    else if (current) this.unconfirmed.add(taskId)
    // Background warming or reattaching an idle session with no new messages must not rewrite its conversation timestamp.
    const passiveWarm = this.warming.has(taskId) && Boolean(current) && !carried && heldNotes.length === 0 && !this.runs.has(taskId)
    this.touch(target, 'soon', { preserveUpdatedAt: passiveWarm })
    this.mark(target.summary.id)
    this.notify(taskId)
    if (!current || carried) {
      // A prompt follows at once. Were the Host to crash before this is durable, the task could not find the agent
      // session that received it, and the next prompt would quietly start a fresh one.
      await this.flush(taskId)
      if (wire.stopping || live.sessions.get(acpSessionId) !== taskId)
        throw new AppError(503, 'agent-exited', `${this.agent.name} 进程已退出，请重试`)
    }
    return { live, acpSessionId }
  }

  /**
   * For a harness that keeps the MCP servers it is given in its own record of the session (`mcpRemoval`): Latch's are
   * removed from it before the process stops gracefully, so the session resumed outside Latch does not start them. A
   * process that crashes leaves them, and the next opening replaces them by name.
   */
  private noteLatchMcp(live: Live, acpSessionId: string, servers: readonly unknown[]): void {
    const removal = this.selection.profile?.mcpRemoval
    if (!removal) return
    const names = servers.flatMap(server => {
      const name = (server as { name?: unknown }).name
      return typeof name === 'string' ? [name] : []
    })
    const kept = (live.latchMcp ??= new Map())
    if (names.length) kept.set(acpSessionId, names)
    else kept.delete(acpSessionId)
    if (live.wire.beforeStop !== undefined || !kept.size) return
    live.wire.beforeStop = async send => {
      for (const [sessionId, given] of kept)
        for (const name of given) await send(removal.method, removal.params(sessionId, name)).catch(() => {})
    }
  }

  /**
   * For an agent that opens a session again with its defaults (`resumeResetsOptions`): what the session showed before
   * and no longer does becomes a choice to set before the next prompt, model first, each read back. One the agent no
   * longer offers refuses that prompt and says what the session runs on now. The mode is `verifyMode`'s.
   */
  private carryChoices(task: AcpTask, earlier: NonNullable<AcpTask['config']>): void {
    const chosen = task.acp.startConfig ?? []
    const now = (id: string) => task.config?.find(item => item.id === id)
    const reset = earlier.filter(
      option =>
        !this.isModeOption(task, option)
        && option.source !== 'launch'
        && !chosen.some(choice => choice.configId === option.id)
        && now(option.id)?.currentValue !== option.currentValue,
    )
    const model = reset.some(option => option.category === 'model')
    const carried = reset
      // An option absent now may be one the earlier model had; without that model to set again there is nothing to ask for.
      .filter(option => now(option.id) !== undefined || model)
      .map(option => ({
        configId: option.id,
        value: option.currentValue,
        ...(option.category ? { category: option.category } : {}),
        label: option.options.find(item => item.value === option.currentValue)?.name ?? option.currentValue,
      }))
    if (carried.length) task.acp.startConfig = [...chosen, ...carried]
  }

  /**
   * A session forked from another of this driver's, opened as the agent's own fork of the source's record: the answer,
   * like `session/new`'s. Undefined when it is no such fork, or when the agent cannot fork there, which the session then
   * says, so that its first prompt sends the Host's text record instead.
   */
  private async ownFork(
    taskId: string,
    live: Live,
    setup: (method: string, params: unknown) => Promise<unknown>,
    mcpServers: unknown[],
    directories: { additionalDirectories?: string[] } = {},
  ): Promise<unknown> {
    const task = this.task(taskId)
    const fork = task.acp.fork
    if (!fork || fork.native) return undefined
    // Only the first turn's prompt carries the text record that a fork replaces or falls back to. A first turn that
    // ended before the session opened leaves a later one to open it as any new session would.
    if (this.runs.get(taskId)?.seq !== 1) {
      delete task.acp.fork
      this.mark(taskId)
      return undefined
    }
    const point = this.forkPoint(task, fork, live)
    let reason: string
    if (typeof point === 'string') reason = point
    else
      try {
        const result = await setup(FORK_METHOD, {
          sessionId: point.source,
          cwd: task.acp.cwd,
          before: point.before,
          ...(point.through ? { through: point.through } : {}),
          mcpServers,
          ...directories,
        })
        const forked = this.state.tasks[taskId]
        if (forked?.acp.fork) {
          forked.acp.fork.native = true
          const first = forked.messages.findIndex(message => message.role === 'user')
          if (first >= 0) editableRow(forked.messages, first).nativeFork = true
          if (point.through) {
            const preFork = this.forkSessionBaseline(fork, point.through)
            if (preFork.usage) {
              forked.acp.sessionOriginUsage = structuredClone(preFork.usage)
              forked.acp.sessionUsage = structuredClone(preFork.usage)
            } else {
              forked.acp.sessionUnmeasuredOrigin = true
            }
            if (preFork.cost) forked.acp.sessionCost = { ...preFork.cost }
          }
        }
        return result
      } catch (error) {
        if (!(error instanceof ForkRefused)) throw error
        reason = error.message
      }
    const target = this.state.tasks[taskId]
    if (target) {
      delete target.acp.fork
      target.messages.push({
        id: randomUUID(),
        role: 'system',
        text: `${this.agent.name} 没有用它自己的记录分叉：${clip(this.redact(reason), 300)}。这次以文字带上来源会话到这一轮为止的记录。`,
        createdAt: this.now(),
      })
      this.touch(target)
      this.mark(target.summary.id)
      this.notify(taskId)
    }
    return undefined
  }

  /**
   * Where the agent's own record of the source session is to be forked: the session to fork and the time its next turn
   * began, before which everything it wrote belongs to the turns up to the fork. Or why it cannot be forked there.
   */
  private forkPoint(
    task: AcpTask,
    fork: NonNullable<AcpRecord['fork']>,
    live: Live,
  ): { source: string; before: string; through?: string } | string {
    if (!live.wire.forks) return '它不能分叉自己的会话'
    const source = this.state.tasks[fork.taskId]
    if (!source) return '找不到来源会话'
    if (source.acp.cwd !== task.acp.cwd) return '新会话不在来源会话的文件夹里'
    const end = source.messages.findIndex(message => message.id === fork.upToMessageId)
    if (end < 0) return '找不到分叉的位置'
    const later = source.messages.slice(end + 1)
    // Its record of an earlier context is another session, and a pending new context has none yet.
    if (source.acp.contextCleared || later.some(message => message.role === 'user' && message.freshContext))
      return '来源会话在这一轮之后清空过上下文'
    if (!source.acp.acpSessionId) return '来源会话还没有它自己的记录'
    const next = later.find(message => message.role === 'user' && !message.steered)
    if (next && !next.createdAt) return '来源会话没有记下下一轮开始的时间'
    // The message that opened the last turn kept: a wire that marked its turns with Latch's messages forks after it.
    const through = source.messages.slice(0, end + 1).findLast(message => message.role === 'user' && !message.steered)?.id
    return { source: source.acp.acpSessionId, before: next?.createdAt ?? this.now(), ...(through ? { through } : {}) }
  }

  /** The source session's cumulative session-scoped tokens and cost at `through`, when Latch observed them. */
  private forkSessionBaseline(
    fork: NonNullable<AcpRecord['fork']>,
    through: string,
  ): { usage?: TokenUsage; cost?: { amount: number; currency: string } } {
    const source = this.state.tasks[fork.taskId]
    if (!source) return {}
    const recorded = source.acp.turnSessionTotals?.[through]
    if (recorded?.usage || recorded?.cost) return recorded
    const end = source.messages.findIndex(message => message.id === fork.upToMessageId)
    if (end < 0) return {}
    const later = source.messages.slice(end + 1)
    if (!later.some(message => message.role === 'user' && !message.steered)) {
      const usage = this.effectiveSessionUsage(source)
      const cost = source.usageReport?.cost ?? source.acp.sessionCost
      return { ...(usage ? { usage } : {}), ...(cost ? { cost } : {}) }
    }
    if (this.hasUnmeasuredOrigin(source)) return {}
    const freshAt = source.messages.slice(0, end + 1).findLastIndex(message => message.role === 'user' && message.freshContext === true)
    const users = source.messages
      .slice(Math.max(0, freshAt), end + 1)
      .filter(message => message.role === 'user' && !message.steered && !message.imported)
    if (!users.length || users.some(message => !message.turn?.usage)) return {}
    let sum = source.acp.sessionOriginUsage ? structuredClone(source.acp.sessionOriginUsage) : undefined
    for (const user of users) sum = addTokens(sum, user.turn!.usage!)
    return sum ? { usage: sum } : {}
  }

  /**
   * What the draft chose, set once the session exists and before its first prompt: the model, then what it offers for
   * that model, then the mode, which `verifyMode` sets and reads back. Each answer is read back. A model or mode no longer
   * offered, or a model the agent does not take, refuses the turn: the refusal is returned once the rest of the draft is
   * set too, and the mode after it, so that nothing of the draft is left for later and the session shows what the next
   * send runs on. Any explicit choice that cannot be applied refuses this prompt, including thinking.
   */
  private async applyStart(taskId: string, binding: Binding, signal: AbortSignal): Promise<AppError | undefined> {
    const task = this.task(taskId)
    const chosen = task.acp.startConfig
    if (!chosen?.length) return undefined
    const name = this.agent.name
    // A draft that chose from the profile's ladder (`LADDER_MODE`) names the mode, not the option the agent reports it in.
    const live = (configId: string) =>
      configId === LADDER_MODE ? this.modeOption(this.task(taskId)) : this.state.tasks[taskId]?.config?.find(item => item.id === configId)
    const role = (choice: StartChoice): keyof typeof START_ORDER => {
      const option = live(choice.configId)
      const category = option ? (this.isModeOption(task, option) ? 'mode' : option.category) : choice.category
      return category === 'model' || category === 'mode' ? category : 'other'
    }
    const named = (choice: StartChoice) => clip(choice.label ?? choice.value, 64)
    // Which option it was, so the refusal says more than a value: thinking by name, any other as the agent calls it.
    const what = (choice: StartChoice) => {
      const option = live(choice.configId)
      if ((option?.category ?? choice.category) === 'thought_level') return '思考档位'
      return option ? `设置「${clip(option.name, 64)}」的值` : '设置'
    }
    // The first refusal is the one the turn reports.
    let refused: AppError | undefined
    for (const choice of chosen.toSorted((a, b) => START_ORDER[role(a)] - START_ORDER[role(b)])) {
      const kind = role(choice)
      const option = live(choice.configId)
      if (!option || !(option.options.some(item => item.value === choice.value) || this.isCustomModel(task, option, choice.value))) {
        await this.dropStartChoice(taskId, choice.configId)
        if (kind === 'model')
          refused ??= new AppError(
            409,
            'model-unavailable',
            `${name} 现在没有模型「${named(choice)}」，这条消息没有发出。${this.nowUsing(taskId, option, '模型')}`,
          )
        else if (kind === 'mode')
          refused ??= new AppError(
            409,
            'mode-unavailable',
            `${name} 现在没有「${named(choice)}」这个权限模式，这条消息没有发出。${this.nowUsing(taskId, this.modeOption(task), '权限')}`,
          )
        else
          refused ??= new AppError(
            409,
            'config-option-unavailable',
            `${name} 现在没有${what(choice)}「${named(choice)}」，这条消息没有发出。${this.nowUsing(taskId, option, '设置')}`,
          )
        continue
      }
      if (kind === 'mode') {
        task.acp.expectedMode = choice.value
        continue
      }
      if (option.currentValue !== choice.value) {
        try {
          await this.writeStart(taskId, binding, option, choice.value, signal)
        } catch (error) {
          // A refusal of the value is the agent's answer; anything else, such as a login or a lost process, is its own.
          // A stop withdraws the write as a cancelled request: the draft stays for the next send, as it would before it.
          if (signal.aborted || !(error instanceof RpcError) || error.code === RPC.authRequired) throw error
        }
      }
      const now = live(choice.configId)
      if (now?.currentValue === choice.value) {
        if (option.category === 'thought_level' && task.acp.routeThinking !== undefined) task.acp.routeThinking = choice.value
        continue
      }
      if (kind === 'model') {
        await this.dropStartChoice(taskId, choice.configId)
        refused ??= new AppError(
          409,
          'model-unverified',
          `${name} 没有换到模型「${named(choice)}」，这条消息没有发出。${this.nowUsing(taskId, now, '模型')}`,
        )
        continue
      }
      await this.dropStartChoice(taskId, choice.configId)
      refused ??= new AppError(
        409,
        'config-option-unverified',
        `${name} 没有采用${what(choice)}「${named(choice)}」，这条消息没有发出。${this.nowUsing(taskId, now, '设置')}`,
      )
    }
    const current = this.task(taskId)
    delete current.acp.startConfig
    this.touch(current)
    this.mark(taskId)
    this.notify(taskId)
    await this.flush(taskId)
    return refused
  }

  /**
   * A choice the agent no longer offers or does not take refuses the turn once and is dropped at once,
   * so that it is not tried again even when setting the rest of the draft fails; the session then shows what it runs on.
   */
  private async dropStartChoice(taskId: string, configId: string, mode = false): Promise<void> {
    const task = this.task(taskId)
    if (!forgetStartChoice(task, configId, mode)) return
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(taskId)
    await this.flush(taskId)
  }

  /** The sentence after a refused start: what the next send will use instead, and that it can be changed first. */
  private nowUsing(taskId: string, option: SessionConfigOption | undefined, control: '模型' | '权限' | '设置'): string {
    const value = control === '权限' ? (this.expectedMode(this.task(taskId)) ?? option?.currentValue) : option?.currentValue
    const shown = option?.options.find(item => item.value === value)?.name ?? value
    return shown === undefined ? `在${control}里换一个后重试。` : `再发送会用「${clip(shown, 64)}」，也可以先在${control}里换一个。`
  }

  /**
   * One option's write as the session's configuration style takes it. A model choice carries the profile's
   * `modelSetMeta`. A profile that requires session-only writes must not use `session/set_model`, which may store
   * the choice in the person's own settings.
   */
  private configWrite(
    task: AcpTask,
    acpSessionId: string,
    option: SessionConfigOption,
    value: string,
  ): { method: string; params: Record<string, unknown> } {
    const meta = option.category === 'model' ? this.selection.profile?.modelSetMeta : undefined
    if (!this.legacySelector(task, option))
      return {
        method: 'session/set_config_option',
        params: { sessionId: acpSessionId, configId: option.id, value, ...(meta ? { _meta: { ...meta } } : {}) },
      }
    if (meta) throw new AppError(501, 'not-supported', `${this.agent.name} 的旧版会话接口可能改写原来的模型默认值，不能在 Latch 中切换。`)
    return { method: 'session/set_model', params: { sessionId: acpSessionId, modelId: value } }
  }

  private legacySelector(task: AcpTask, option: SessionConfigOption): boolean {
    return task.acp.configSource === 'legacy' || task.acp.legacySelectors?.includes(option.id) === true
  }

  /** One choice of a start, written the way the session's configuration style takes it, and its answer recorded. */
  private async writeStart(
    taskId: string,
    binding: Binding,
    option: SessionConfigOption,
    value: string,
    signal: AbortSignal,
  ): Promise<void> {
    const legacy = this.legacySelector(this.task(taskId), option)
    // A legacy agent has a method for its model and its mode only.
    if (legacy && option.category !== 'model') return
    const write = this.configWrite(this.task(taskId), binding.acpSessionId, option, value)
    const result = await binding.live.wire.request(write.method, write.params, this.limits.requestTimeoutMs, signal)
    const task = this.state.tasks[taskId]
    if (!task) return
    const parsed = configUpdate.safeParse(result)
    if (!legacy && parsed.success) this.reportConfig(task, parsed.data.configOptions)
    // A legacy agent answers set_model with nothing to read back but its own success.
    else if (legacy) {
      const target = task.config?.find(item => item.id === option.id)
      if (target) target.currentValue = value
      this.applyModel(task)
    } else return
    this.touch(task)
    this.mark(taskId)
  }

  private publicError(error: unknown, live: Live | undefined): AppError {
    const name = this.accountName(live?.account)
    if (error instanceof AppError) return error
    if (error instanceof ConnectionClosed)
      return new AppError(503, 'agent-exited', `${name} 进程已退出（${this.redact(describeExit(error.info))}）。`)
    if (error instanceof ConnectionStopping) return new AppError(503, 'agent-exited', `${name} 进程正在停止，请稍后重试。`)
    if (error instanceof RequestTimeout) return new AppError(504, 'agent-timeout', `${name} 长时间没有响应，请稍后重试`)
    if (error instanceof RpcError) {
      if (error.code === RPC.authRequired) {
        this.forgetProcessAfterAuth(live)
        return new AppError(409, 'agent-auth-required', this.authMessage(live))
      }
      if (error.code === RPC.notFound) return new AppError(409, 'harness-session-lost', '该 Harness 已找不到这个会话，请新建会话')
      return new AppError(502, 'agent-error', `${name} 返回错误：${clip(this.redact(error.message), 1000)}`)
    }
    return new AppError(500, 'agent-error', `${name} 运行失败：${clip(this.redact(message(error)), 1000)}`)
  }

  /**
   * The refusal for an agent that did not answer `initialize` or opening a session in time; its process is already
   * being stopped. Often a version too old for the arguments the preset passes, so the line says where to look.
   */
  private handshakeTimeout(method: string, ms: number): AppError {
    this.health.counters.handshakeTimeouts++
    const seconds = Math.max(1, Math.round(ms / 1000))
    const step =
      method === 'initialize' ? '启动握手' : method.startsWith('session/') || method.startsWith('_latch/') ? '建立会话' : '启动设置'
    const minimum = this.selection.profile?.minimumVersion?.minimum
    const hint = minimum ? `确认它是 ${minimum} 或更高版本、能在终端里正常运行后重试。` : '确认它能在终端里正常运行后重试。'
    return new AppError(504, 'agent-handshake-timeout', `${this.agent.name} ${seconds} 秒内没有完成${step}（${method}），已停止它。${hint}`)
  }

  /** An agent may read its login once at startup, so a retry after logging in has to reach a new process. */
  private forgetProcessAfterAuth(live: Live | undefined): void {
    if (live) void live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
  }

  private authMessage(live?: Live): string {
    if (this.selection.profile?.wire === 'cursor') return CURSOR_SDK_SIGN_IN
    return `${this.accountName(live?.account)} 还没登录。${this.selection.preset?.signIn ?? '按它自己的方式登录后重试。'}`
  }

  private holdIdle(live: Live): void {
    clearTimeout(live.idleTimer)
    live.idleTimer = undefined
    live.lastUsed = Date.now()
  }

  /** Stops a task's idle process only when its session can be restored later. */
  private scheduleIdle(key: string): void {
    const live = this.lives.get(key)
    if (!live?.initialized || live.wire.stopping || this.closed) return
    this.holdIdle(live)
    if (!live.capabilities.resume && !live.capabilities.load) return
    if (this.busy(key)) return
    if (
      this.lives.size > PROCESS_POOL_TARGET
      && this.limits.maxProcesses === undefined
      && !live.wire.hasRunningExecution
      && !hasUnsettledChildren(live, key)
      && [...this.lives.values()].filter(item => !item.wire.stopping).length > PROCESS_POOL_TARGET
    ) {
      void live.wire.stop('stop', this.limits.stopGraceMs)
      return
    }
    live.idleTimer = setTimeout(
      () => {
        live.idleTimer = undefined
        // stop() marks the wire as stopping at once, so ensureProcess hands no new work to it.
        if (this.lives.get(key) !== live || this.busy(key)) return
        // OpenCode can keep executing a child after the prompt has returned.
        if (live.wire.hasRunningExecution) {
          this.scheduleIdle(key)
          return
        }
        // A stop sent after the turn that the subagent never answered is over with its process.
        for (const child of live.children.values()) delete child.stopping
        void live.wire.stop('stop', this.limits.stopGraceMs)
      },
      live.wire.hasRunningExecution ? Math.max(1_000, this.idleFor(key)) : this.idleFor(key),
    )
    live.idleTimer.unref()
  }

  /** How long a session's idle process stays: longer for a person's helper than for a Code session or an unattended run. */
  private idleFor(key: string): number {
    const task = this.state.tasks[key]
    return task?.summary.agent && !task.acp.unattended ? this.limits.agentIdleMs : this.limits.idleMs
  }

  /**
   * Stops any warm idle process holding `sessionId` and returns the one-line CLI resume command for the built-in
   * terminal. Until the person's next turn here `warm` leaves the session alone, so Latch starts no second driver for
   * the native session by itself. Whether the CLI still runs in the terminal is not known here: the next turn is the
   * person's decision.
   */
  async prepareTerminalResume(sessionId: string): Promise<{ command: string }> {
    if (this.closed) throw new AppError(503, 'agent-closed', `${this.agent.name} 已停止`)
    const task = this.task(sessionId)
    if (!terminalResumeSupported(this.agent))
      throw new AppError(409, 'terminal-resume-unsupported', `${this.agent.name} 不支持在终端中续开`)
    if (task.acp.route || task.summary.modelRoute) throw new AppError(409, 'terminal-resume-routed', '经 Latch 网关的会话不能在终端中续开')
    if (
      this.busy(sessionId)
      || task.summary.status === 'running'
      || task.summary.status === 'waiting-approval'
      || this.openApprovals(sessionId).length > 0
    )
      throw new AppError(409, 'task-running', '这一轮结束后才能在终端中续开')
    const live = this.lives.get(sessionId)
    if (live && (live.wire.hasRunningExecution || hasUnsettledChildren(live, sessionId)))
      throw new AppError(409, 'task-running', '这一轮结束后才能在终端中续开')
    const command = terminalResumeCommand(this.agent, task.acp.acpSessionId)
    if (!command) throw new AppError(409, 'terminal-resume-unstarted', '发送第一轮后再在终端中续开')
    this.terminalHandoffs.add(sessionId)
    if (live && !live.wire.stopping) {
      this.holdIdle(live)
      await live.wire.stop('stop', this.limits.stopGraceMs)
    }
    return { command }
  }

  /**
   * Starts a settled session's process before its next turn, as that turn's binding would (`Bridge.warm`): only while
   * the pool has room, so it never stops another session's process, and never while the session is busy.
   * Nothing goes to the model. A failure is swallowed: the next turn starts it again and says why if it still fails.
   */
  async warm(sessionId: string): Promise<boolean> {
    if (this.closed) return false
    const task = this.state.tasks[sessionId]
    if (!task || task.summary.status === 'running' || task.summary.status === 'waiting-approval') return false
    if (this.busy(sessionId) || this.lives.has(sessionId)) return false
    if (this.terminalHandoffs.has(sessionId)) return false
    const running = [...this.lives.values()].filter(live => !live.wire.stopping).length + this.spawning.size
    if (running >= (this.limits.maxProcesses ?? PROCESS_POOL_TARGET)) return false
    this.warming.add(sessionId)
    try {
      // The checks a turn runs before its process starts in the session's folder: the session can still take input,
      // its folders are the ones it was given, and the confirmed command and project configuration are unchanged.
      this.assertUsable(task)
      this.assertNotChecking(sessionId)
      await this.assertWorkspace(task)
      await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
      if (this.busy(sessionId) || this.lives.has(sessionId)) return false
      await this.attach(sessionId)
      return true
    } catch {
      return false
    } finally {
      this.warming.delete(sessionId)
    }
  }

  private busy(key: string, ownsModeWrite = false): boolean {
    if (
      this.runs.has(key)
      || this.attaching.has(key)
      || this.forgetting.has(key)
      || this.spawning.has(key)
      || this.holds.has(key)
      || this.checking.has(key)
      || (!ownsModeWrite && this.modeWrites.has(key))
      || this.processModeChanges.has(key)
      || this.launchThinkingChanges.has(key)
      || this.routeChanges.has(key)
      || this.lives.get(key)?.wire.hasActiveCodexMember?.()
    )
      return true
    // A request that came after its turn waits on the person, and stopping the process would answer it.
    for (const permission of this.permissions.values()) if (permission.taskId === key) return true
    return false
  }

  /** What the harness's own home says it applies here besides Latch's view (`HarnessProfile.savedRules`). */
  private async readSavedRules(taskId: string, live: Live, cwd: string): Promise<void> {
    const read = this.selection.profile?.savedRules
    // A session on a gateway route runs in a home of its own, with nothing of the person's saved there.
    if (!read || live.gateway) return
    // Where its home is, as its own process would find it: HOME and the profile's inherited names, nothing else.
    const env = { HOME: process.env.HOME || loginShellValues().HOME || '', ...this.storeEnvironment() }
    const notes = await read(cwd, env).catch(() => [])
    if (this.closed || !this.state.tasks[taskId]) return
    const before = this.savedRules.get(taskId) ?? []
    if (notes.length) this.savedRules.set(taskId, notes.map(note => clip(this.redact(note), 300)).slice(0, 4))
    else this.savedRules.delete(taskId)
    if (!isDeepStrictEqual(before, this.savedRules.get(taskId) ?? [])) this.notify(taskId)
  }

  /**
   * The harness's own folder of each of these sessions, once its process is gone (`HarnessProfile.sessionFolders`): only a
   * plain directory named by the ID right below the root, whose record names the session's folder.
   */
  private async removeSessionFolders(ids: readonly string[], cwd: string): Promise<void> {
    const folders = this.selection.profile?.sessionFolders
    if (!folders || !ids.length) return
    const home = process.env.HOME || loginShellValues().HOME
    const root = folders.root({ ...(home ? { HOME: home } : {}), ...this.agent.env, ...accountEnvironment(this.agent) })
    if (!root || !isAbsolute(root)) return
    const realRoot = await realpath(root).catch(() => undefined)
    if (!realRoot) return
    for (const id of ids) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(id)) continue
      const folder = join(realRoot, id)
      const stats = await lstat(folder).catch(() => undefined)
      if (!stats?.isDirectory() || (await realpath(folder).catch(() => undefined)) !== folder) continue
      if (!(await folders.owns(folder, cwd).catch(() => false))) continue
      await rm(folder, { recursive: true, force: true })
      this.limits.log(`已删除 ${this.agent.name} 为这个 Latch 会话保存的会话文件夹。`)
    }
  }

  /** A prompt that starts with one of the harness's own mode commands is never sent (`HarnessProfile.modeCommands`). */
  private assertNoModeCommand(prompt: string): void {
    const named = /^\s*\/(\S+)/u.exec(prompt)?.[1]
    if (named === undefined || !this.selection.profile?.modeCommands?.includes(named)) return
    throw new AppError(
      409,
      'mode-command-refused',
      `Latch 不转发 /${named}：它在 ${this.agent.name} 里改变权限档位，但不经 ACP 报告，Latch 记录的档位会与实际不符。`,
    )
  }

  /** ACP's delete, or the harness's own where it offers that instead (`HarnessProfile.deleteMethod`). */
  private deleteMethod(): string {
    return this.selection.profile?.deleteMethod ?? 'session/delete'
  }

  /**
   * Cleans up after a removed task in the background: asks the agent to delete its sessions when it offers that,
   * starting a process only for the launch on record and only in a project the Host still lists, then stops
   * the process and removes its TMPDIR. Otherwise, or after a failure, only the agent's own copy is left behind.
   */
  private forget(
    key: string,
    allSessionIds: readonly string[],
    cwd: string,
    deletable: boolean,
    confirmed: Confirmed,
    listed: () => Promise<boolean>,
    privately = false,
    accountOf: (sessionId: string) => string | undefined = () => confirmed.account,
  ): void {
    const profile = this.selection.profile
    const own = (id: string | undefined) => (id === this.agent.id ? undefined : id)
    let acpSessionIds = allSessionIds
    const elsewhere = new Map<string, string[]>()
    for (const id of allSessionIds) {
      const account = own(accountOf(id))
      if (account === own(confirmed.account)) continue
      // The owner's sessions in a task now running as another account: deleted as the owner, not by its process.
      const group = account ?? this.agent.id
      elsewhere.set(group, [...(elsewhere.get(group) ?? []), id])
    }
    const work: Promise<void> = (async () => {
      try {
        await this.spawning.get(key)?.catch(() => undefined)
        let live = this.lives.get(key)
        if (live && (!live.initialized || live.wire.stopping)) {
          await live.wire.exited
          live = undefined
        }
        for (const [account, ids] of elsewhere) await this.forgetIn(key, account, ids, cwd, privately).catch(() => {})
        acpSessionIds = acpSessionIds.filter(id => own(accountOf(id)) === own(confirmed.account))
        if (!acpSessionIds.length) return
        for (const id of acpSessionIds) {
          live?.sessions.delete(id)
          live?.latchMcp?.delete(id)
        }
        // Claude's direct wire deletes in a reader process with the session's environment, nothing of the project's
        // runs: no launch fingerprint, project or command is needed for it.
        if (!live && this.deletesWithoutStart()) {
          const store = new ClaudeStore(this.claudeEnvironment(key, this.bindingOf(own(confirmed.account))))
          for (const id of acpSessionIds) {
            if ((await store.busy(id).catch(() => ({ busy: true }))).busy) continue
            await store.delete(id, cwd).catch(() => {})
          }
          return
        }
        if (!live?.capabilities.delete && privately) {
          if (live) await live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
          await this.deletePrivately(acpSessionIds, own(confirmed.account))
          return
        }
        if (this.selection.profile?.deleteCommand) {
          if (live) await live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
          if (deletable) await this.deleteByCommand(acpSessionIds, own(confirmed.account))
          return
        }
        // Removed from the record after the process is gone, below; no process is started for it.
        if (this.selection.profile?.removesOwnSessions) return
        if (
          live
            ? !live.capabilities.delete
            : !deletable
              || !(await this.assertLaunch(cwd, confirmed).then(
                () => true,
                () => false,
              ))
        )
          return
        // Agents can run code from their working directory, and the other folders they receive, at start-up; a project
        // the owner removed, or one that lost a session's folder, gets none. Claude's direct wire starts nothing to delete.
        if (!live && !this.deletesWithoutStart() && !(await listed())) {
          this.limits.log(
            `已删除 ${this.agent.name} 会话在 Latch 中的记录。该会话使用的文件夹已不在 Host 的项目列表中，未启动 ${this.agent.name} 删除它自己保存的会话副本。`,
          )
          return
        }
        const target = live ?? (await this.ensureProcess(key, cwd, confirmed))
        for (const id of acpSessionIds) {
          target.sessions.delete(id)
          target.latchMcp?.delete(id)
        }
        if (!target.capabilities.delete) return
        this.holdIdle(target)
        // Its subagents' sessions, which deleting the parent leaves, first: the parent is what links them.
        const children = await this.childSessions(acpSessionIds)
        await this.deleteAgentSessions(target, [...children, ...acpSessionIds], cwd)
      } catch {
        /* Best effort. */
      } finally {
        const live = this.lives.get(key)
        if (live) await live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
        await this.removeTemporaryDirectory(this.tmpDirFor(key)).catch(() => {})
        await this.removeSessionFolders(allSessionIds, cwd).catch(() => {})
        if (this.selection.profile?.removesOwnSessions) await this.removeOwnSessions(allSessionIds, cwd).catch(() => {})
      }
    })().finally(() => {
      if (this.forgetting.get(key) === work) this.forgetting.delete(key)
    })
    this.forgetting.set(key, work)
  }

  /** `session/delete` for each, in the order given; one the agent refuses is said in the Host's log, the rest go on. */
  private async deleteAgentSessions(target: Live, ids: readonly string[], cwd?: string): Promise<void> {
    for (const id of ids)
      await target.wire
        .request(this.deleteMethod(), this.deleteParams(this.deleteMethod(), id, cwd), Math.min(this.limits.requestTimeoutMs, 10_000))
        .catch((error: unknown) => {
          const said = clip(this.redact(message(error)), 300)
          this.limits.log(`已删除 ${this.agent.name} 会话在 Latch 中的记录；${this.agent.name} 自己保存的一份会话副本没有删除：${said}`)
        })
  }

  /**
   * Native sessions of a removed task kept in another account's store (`AcpRecord.sessionAccounts`), deleted there as
   * that account: by Claude's store reader, or by a Codex process of that account in a private empty folder. An account
   * the Host no longer offers keeps them.
   */
  private async forgetIn(key: string, account: string, ids: readonly string[], cwd: string, privately: boolean): Promise<void> {
    let binding: AccountBindingRecord | undefined
    try {
      binding = this.bindingOf(account)
    } catch {
      this.limits.log(`已删除 ${this.agent.name} 会话在 Latch 中的记录；它在另一个账号里的会话副本没有删除，因为那个账号已不可用。`)
      return
    }
    if (this.deletesWithoutStart()) {
      const store = new ClaudeStore(this.claudeEnvironment(key, binding))
      for (const id of ids) {
        if ((await store.busy(id).catch(() => ({ busy: true }))).busy) continue
        await store.delete(id, cwd).catch(() => {})
      }
      return
    }
    if (this.selection.profile?.deleteCommand) {
      await this.deleteByCommand(ids, binding?.id)
      return
    }
    if (privately) await this.deletePrivately(ids, binding?.id)
  }

  private recordForAccount(binding: AccountBindingRecord | undefined): AgentRecord {
    if (!binding) return this.agent
    const { accountDirectory: _dir, sharedSessions: _shared, ...rest } = this.agent
    return {
      ...rest,
      id: binding.id,
      name: binding.name,
      presetId: binding.presetId,
      ...(binding.accountDirectory !== undefined ? { accountDirectory: binding.accountDirectory } : {}),
      ...(binding.sharedSessions !== undefined ? { sharedSessions: binding.sharedSessions } : {}),
    }
  }

  /** Deletes sessions through `HarnessProfile.deleteCommand` in `tmpdir()`, without starting an ACP process in `cwd`. */
  private async deleteByCommand(ids: readonly string[], accountId?: string, quiet = false): Promise<void> {
    const command = this.selection.profile?.deleteCommand
    if (!command || !ids.length) return
    const record = this.recordForAccount(this.bindingOf(accountId))
    for (const id of ids) {
      const args = command.args(id)
      if (!args) continue
      const result = await runPresetProgram(record, args, {
        timeoutMs: command.timeoutMs,
        maxOutput: 16 * 1024,
        ...(command.env ? { env: command.env } : {}),
      })
      if (!quiet && result && result.code !== 0) {
        this.limits.log(`已删除 ${this.agent.name} 会话在 Latch 中的记录；${this.agent.name} 自己保存的一份会话副本没有删除。`)
      }
    }
  }

  /** The agent's sessions deleted by a process of the current definition in a private empty folder, then stopped. */
  private async deletePrivately(ids: readonly string[], account?: string): Promise<void> {
    const key = `delete-${randomUUID()}`
    const cwd = await this.makeTemporaryDirectory('delete-')
    try {
      const launch = this.currentLaunch(await this.projectConfig(cwd), undefined, undefined, undefined, account)
      const live = await this.ensureProcess(key, cwd, confirmedLaunch(launch))
      if (!live.capabilities.delete) return
      this.enter(this.holds, key)
      try {
        await this.deleteAgentSessions(live, ids)
      } finally {
        this.leave(this.holds, key)
      }
    } finally {
      await this.discardProcess(key)
      await this.removeTemporaryDirectory(cwd).catch(() => {})
    }
  }

  /** What a delete request carries: the session, and the folder it was opened in for a harness that wants it (Qwen Code). */
  private deleteParams(method: string, sessionId: string, cwd: string | undefined): Record<string, string> {
    return method !== 'session/delete' && this.selection.profile?.deleteWithFolder && cwd !== undefined ? { sessionId, cwd } : { sessionId }
  }

  /** The subagent sessions of these, from the harness's record (`childSessionsInRecord`); none without the Host's read. */
  private async childSessions(sessionIds: readonly string[]): Promise<string[]> {
    const profile = this.selection.profile
    const read = this.limits.storeAccess?.childSessions
    if (!profile?.childSessionsInRecord || !read || !sessionIds.length) return []
    return read({ presetId: profile.presetId, sessionIds, inherited: this.storeEnvironment() }).catch(() => [])
  }

  /** The record of sessions Latch opened, removed by the Host for a harness that cannot delete one (`removesOwnSessions`). */
  private async removeOwnSessions(sessionIds: readonly string[], cwd: string): Promise<void> {
    const profile = this.selection.profile
    const remove = this.limits.storeAccess?.removeSession
    const command = this.agent.confirmedCommand ?? resolveCommand(this.agent.command)
    if (!profile?.removesOwnSessions || !remove || !command) return
    const inherited = this.storeEnvironment()
    for (const sessionId of sessionIds) await remove({ presetId: profile.presetId, sessionId, cwd, command, inherited }).catch(() => false)
  }

  /** Stops the process started for a session that was never recorded, and removes its temporary directory. */
  private async discardProcess(key: string): Promise<void> {
    await this.spawning.get(key)?.catch(() => undefined)
    const live = this.lives.get(key)
    if (live) await live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
    await this.removeTemporaryDirectory(this.tmpDirFor(key)).catch(() => {})
  }

  private async within(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        promise,
        new Promise(resolve => {
          timer = setTimeout(resolve, ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  // ---- agent messages ---------------------------------------------------------------------------------------------

  private onRequest(live: Live, method: string, params: unknown, id: RpcId): Promise<unknown> {
    if (live.consultationRun) {
      if (method === 'session/request_permission') return Promise.resolve(CANCELLED_OUTCOME)
      return Promise.reject(new RpcError(RPC.invalidParams, 'This consultation accepts a text reply only.'))
    }
    if (method === 'session/request_permission') return this.onPermission(live, params, id)
    if ((method === ELICITATION_METHOD || method === CURSOR_QUESTION_METHOD) && privateQuestion(params)) {
      this.noteUnrecognized(live, method, undefined, '提问标有敏感字段，Latch 不代收这类回答')
      return Promise.resolve(method === CURSOR_QUESTION_METHOD ? CURSOR_DECLINE_REPLY : { action: 'decline' })
    }
    if (method === ELICITATION_METHOD && this.options.askUser) {
      const ask = elicitationAsk(params)
      if (ask) {
        if (
          this.selection.profile?.wire === 'codex'
          && params
          && typeof params === 'object'
          && 'nonBlocking' in params
          && params.nonBlocking === true
        )
          ask.nonBlocking = true
        return this.askPerson(live, ask, id)
      }
      // URL mode, or a field or length Latch cannot ask: invalid params, as ACP answers a mode the client did not offer.
      // A URL-mode request's link is never written into the session.
      const url = isObject(params) && ((params as { mode?: unknown }).mode !== 'form' || 'url' in (params as object))
      this.noteUnrecognized(live, method, url ? undefined : params, '这个提问的形式 Latch 还不能显示')
      return Promise.reject(new RpcError(RPC.invalidParams, 'Invalid params'))
    }
    // Cursor's own question, from whichever agent sends it.
    if (method === CURSOR_QUESTION_METHOD) {
      const read = cursorAsk(params)
      if (read?.tooLong) {
        this.noteUnrecognized(live, method, params, '这个提问超出 Latch 能显示的长度')
        return Promise.reject(new RpcError(RPC.invalidParams, 'Invalid params'))
      }
      if (read?.ask && this.options.askUser) return this.askPerson(live, read.ask, id)
      if (read) return Promise.resolve(this.declineQuestion(live, cursorDeclineNote(read.parsed, this.agent.name)))
    }
    const requests = this.selection.profile?.extensions?.requests
    const extension = requests && Object.hasOwn(requests, method) ? requests[method] : undefined
    const answered = extension && this.onExtension(live, extension, params, id)
    if (answered) return answered
    // File system and terminal are not advertised, so agents must not call them.
    this.noteUnrecognized(live, method, params)
    return Promise.reject(new RpcError(RPC.methodNotFound, `Method not found: ${clip(method, 200)}`))
  }

  /**
   * A request outside ACP that this harness's profile reads. These carry no session ID, and a process runs one session,
   * so they belong to the session the process was started for. Undefined: params it cannot read.
   */
  private onExtension(live: Live, extension: ExtensionRequest, params: unknown, rpcId: RpcId): Promise<unknown> | undefined {
    const task = this.state.tasks[live.key]
    if ('decline' in extension) {
      const declined = extension.decline(params, this.agent.name)
      if (!declined) return undefined
      // Recorded whether or not the session is yet: the answer was given either way.
      if (declined.rejected) this.securityEvent({ type: 'approval-auto-rejected', sessionId: live.key, reason: 'harness-declined' })
      if (!task) (live.heldNotes ??= []).push(declined.note)
      if (task) {
        const run = this.runs.get(live.key)
        if (run?.segment && run.live === live) this.settleSegment(run, task, 'completed')
        task.messages.push({ id: randomUUID(), role: 'system', text: clip(this.redact(declined.note), 4000), createdAt: this.now() })
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(live.key)
      }
      return Promise.resolve(declined.reply)
    }
    const ask = extension.ask(params)
    if (!ask) return undefined
    const sessionId = task?.acp.acpSessionId
    if (!sessionId) return Promise.resolve(extension.answer(undefined))
    return this.onPermission(live, { sessionId, toolCall: { ...ask.toolCall, status: 'pending' }, options: ask.options }, rpcId).then(
      result => {
        const chosen = chosenOption(result)
        // The call is the ask itself, so the answer settles it; the harness sends no update for it.
        const current = this.state.tasks[live.key]
        const kind = ask.options.find(option => option.optionId === chosen)?.kind
        if (current && kind && this.runs.get(live.key)?.live === live) {
          const state = this.toolState(current, ask.toolCall.toolCallId)
          mergeTool(state, { toolCallId: ask.toolCall.toolCallId, status: kind === 'allow_once' ? 'completed' : 'failed' }, this.now())
          this.upsert(current, toolMessage(state))
          this.touch(current)
          this.mark(current.summary.id)
          this.notify(live.key)
        }
        return extension.answer(chosen)
      },
    )
  }

  /** A question Latch cannot put to the person: written in the session, so they can answer in their next message. */
  private declineQuestion(live: Live, note: string): unknown {
    const task = this.state.tasks[live.key]
    if (task) {
      const run = this.runs.get(live.key)
      if (run?.segment && run.live === live) this.settleSegment(run, task, 'completed')
      task.messages.push({ id: randomUUID(), role: 'system', text: clip(this.redact(note), 4000), createdAt: this.now() })
      this.touch(task)
      this.mark(task.summary.id)
      this.notify(live.key)
    }
    return CURSOR_DECLINE_REPLY
  }

  /**
   * Puts an agent's question to the person on a row of its own, as the built-in harness's 向你提问 does, and answers the
   * agent once the answer is in the session's record. Outside a turn that is still going, or once it stops, the agent
   * is answered that nobody did.
   */
  private async askPerson(live: Live, ask: AgentAsk, rpcId?: RpcId): Promise<unknown> {
    const taskId = live.key
    const task = this.state.tasks[taskId]
    const run = this.runs.get(taskId)
    const askUser = this.options.askUser
    if (!task || !run || !askUser || run.live !== live || !run.sent || run.cancelRequested || this.closed) return ask.reply(undefined)
    if (!ask.nonBlocking && run.segment) this.settleSegment(run, task, 'completed')
    // A row of its own, never the agent's call of the same ID: that call may still be running, and two asks may share it.
    const callId = `ask-${randomUUID()}`
    const state = this.toolState(task, callId)
    const prompt = clip(this.redact(ask.prompt), 2000) || `${this.accountName(live.account)} 的提问`
    const questions = ask.questions.map(({ initialText, ...item }) => ({
      ...item,
      label: clip(this.redact(item.label), 1000),
      ...(initialText && this.selection.profile?.wire === 'pi' ? { initialText: this.redact(initialText) } : {}),
      options: item.options.map(option => ({
        ...option,
        label: clip(this.redact(option.label), 500),
        ...(option.description ? { description: this.redact(option.description) } : {}),
      })),
    }))
    mergeTool(
      state,
      {
        toolCallId: callId,
        title: prompt,
        name: 'ask_user',
        kind: 'other',
        status: 'in_progress',
        // The agent's own call, only as a link.
        ...(ask.toolCallId ? { rawInput: { forCall: clip(this.redact(ask.toolCallId), 256) } } : {}),
      },
      this.now(),
    )
    this.upsert(task, toolMessage(state))
    const controller = new AbortController()
    const entry = { controller, nonBlocking: ask.nonBlocking, ...(rpcId !== undefined ? { rpcId } : {}) }
    ;(run.asking ??= new Set()).add(entry)
    if (!ask.nonBlocking) {
      task.summary.status = 'waiting-approval'
      run.clock.openWait(state.id)
      this.phase(run, 'approval', 'ask_user', run.clock.live().runWaitingSince)
    }
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(taskId)
    const sessionId = taskId
    const questionId = state.id.slice('tool:'.length)
    let answer: string | undefined
    try {
      answer = (
        await askUser({
          sessionId,
          callId: questionId,
          prompt,
          questions,
          canDecline: true,
          ...(ask.nonBlocking ? { nonBlocking: true } : {}),
          signal: controller.signal,
        })
      ).text
    } catch {
      answer = undefined
    } finally {
      run.asking.delete(entry)
    }
    const current = this.state.tasks[taskId]
    let result: QuestionResult | undefined
    try {
      const parsed = answer === undefined ? undefined : (JSON.parse(answer) as QuestionResult)
      result = parsed?.kind === 'latch.question-result' ? parsed : undefined
    } catch {
      result = undefined
    }
    // The turn's end or the Host's stop already settled the row (unknown, interrupted): that record stands.
    if (state.final) result = undefined
    let durable = false
    if (current && !state.final) {
      if (result)
        mergeTool(
          state,
          { toolCallId: callId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: answer } }] },
          this.now(),
        )
      else {
        // Nobody answered: the question is withdrawn, which is no failure. The Host's stop says so on the row.
        state.awaiting = 0
        state.final = { state: 'cancelled', note: `QUESTION_CLOSED: ${this.closed ? 'Latch 重启时中断，' : '提问已结束，'}没有回答。` }
        state.completedAt ??= this.now()
      }
      this.upsert(current, this.closed && !result ? { ...toolMessage(state), interrupted: true } : toolMessage(state))
      if (!ask.nonBlocking && this.runs.get(taskId) === run) {
        run.clock.closeWait(state.id)
        if (!this.openApprovals(taskId).length && !this.waitingForAnswer(run)) {
          if (current.summary.status === 'waiting-approval') current.summary.status = 'running'
          this.working(run)
        }
      }
      this.touch(current)
      this.mark(current.summary.id)
      durable = await this.flush(taskId).then(
        () => true,
        () => false,
      )
    }
    // Only a row on disk confirms the answer to the device that gave it; a failed write is reported as unknown.
    await this.options
      .questionSettled?.({ sessionId, callId: questionId, state: !result ? 'cancelled' : durable ? 'completed' : 'unknown' })
      .catch(() => {})
    this.notify(taskId)
    return ask.reply(result)
  }

  /**
   * A request Latch cannot act on gets an answer at once, so the agent is not left waiting for one, and stays visible: on
   * the live turn, and as a system message that says what it asked. Agents repeat themselves, so each method is
   * written once per turn and the number of methods is bounded.
   */
  private noteUnrecognized(live: Live, method: string, params: unknown, why = 'Latch 不支持这个请求'): void {
    const shown = clip(this.redact(method), UNRECOGNIZED_METHOD_LIMIT)
    const asked = isObject(params) ? (params as { sessionId?: unknown }).sessionId : undefined
    const named = typeof asked === 'string' ? live.sessions.get(asked) : undefined
    const taskId = named ?? live.key
    const task = this.state.tasks[taskId]
    if (!task) {
      // Before a session is recorded there is no transcript to write it in.
      this.limits.log(`${this.agent.name} 在会话建立前发来 Latch 不认识的请求：${shown}`)
      return
    }
    const candidate = this.runs.get(taskId)
    const run = candidate && (!candidate.live || candidate.live === live) ? candidate : undefined
    const seen = ((run ?? live).unrecognizedMethods ??= new Set())
    const newMethod = !seen.has(shown) && seen.size < UNRECOGNIZED_METHODS
    if (newMethod && run?.segment) this.settleSegment(run, task, 'completed')
    // The request is the latest event. Give the client one time for both fields, without going behind known output.
    const eventMs = this.clock()
    const nowMs = run ? Math.max(eventMs, run.lastEventAt, run.lastOutputAt ?? eventMs) : eventMs
    const at = isoTime(nowMs)
    let messageId: string | undefined
    if (newMethod) {
      seen.add(shown)
      messageId = randomUUID()
      const content =
        live.receivedAttachments
        || run?.sensitiveOutput
        || run?.attachments?.length
        || task.messages.some(item => item.attachments?.length)
        || params === undefined
          ? ''
          : `\n\n${clip(this.redact(pretty(params)), UNRECOGNIZED_PARAMS_LIMIT)}`
      task.messages.push({
        id: messageId,
        role: 'system',
        text: `${this.accountName(live.account)} 发来请求 ${shown}：${why}，已回复不支持；它可能因此停住，也可能换一种做法。${content}`,
        createdAt: at,
      })
    }
    if (run) {
      run.lastEventAt = nowMs
      const lastMessage = messageId ?? run.unrecognized?.messageId
      run.unrecognized = {
        count: (run.unrecognized?.count ?? 0) + 1,
        at,
        method: shown,
        ...(lastMessage ? { messageId: lastMessage } : {}),
      }
    }
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(taskId)
  }

  private onNotification(live: Live, method: string, params: unknown): void {
    if (method === DSH_CONSULTATION_METHOD && live.consultationSessions) {
      const session = guardedDshSession(params, live.consultationExecution)
      if (session && this.lives.get(live.key) === live && !live.wire.stopping && live.consultationSessions.size < 256)
        live.consultationSessions.add(session)
      return
    }
    const processMode = this.selection.profile?.processMode?.read?.(method, params)
    if (processMode) {
      // A report is evidence only from this live process and for the session it actually opened.
      if (this.lives.get(live.key) !== live || live.wire.stopping || !live.processModes) return
      if (live.processModes.size >= 256 && !live.processModes.has(processMode.sessionId)) return
      live.processModes.set(processMode.sessionId, processMode.mode)
      const taskId = live.sessions.get(processMode.sessionId)
      const task = taskId && this.state.tasks[taskId]
      if (task) {
        const before = this.modeOption(task)?.currentValue
        task.config = this.withProcessMode(live, processMode.sessionId, task.config ?? [])
        this.configReported(task.summary.id)
        this.unconfirmed.delete(task.summary.id)
        this.observeMode(task, before, processMode.mode)
        this.touch(task, 'soon', { preserveUpdatedAt: !this.runs.has(task.summary.id), messagesUnchanged: true })
        this.mark(task.summary.id, { keepCaches: true })
        this.notify(task.summary.id)
      } else {
        const child = live.children.get(processMode.sessionId)
        const childTask = child && this.state.tasks[child.taskId]
        if (child && childTask) {
          this.childMode(childTask, child, processMode.mode)
          this.touch(childTask, 'soon', { preserveUpdatedAt: !this.runs.has(childTask.summary.id), messagesUnchanged: true })
          this.mark(childTask.summary.id, { keepCaches: true })
          this.notify(childTask.summary.id)
        }
      }
      return
    }
    if (method === 'session/update') return this.onUpdate(live, params)
    if (method === AUTH_STATUS_METHOD || method === AUTH_STATUS_UPDATE) {
      // Another account's login is that account's to report. On Latch's model gateway the credential a process speaks
      // of is Latch's, not this definition's own login, whichever of the two ways it says it.
      if (live.account !== undefined || live.gateway) return
      // Latch's older extension, or ACP's own notification: both end as the same three states and a label.
      if (method === AUTH_STATUS_METHOD) this.noteLogin(live, reportedLogin(params))
      else this.noteLogin(live, statusLogin(params), true)
      return
    }
    const notifications = this.selection.profile?.extensions?.notifications
    if (notifications && Object.hasOwn(notifications, method)) {
      const sessionId = this.state.tasks[live.key]?.acp.acpSessionId
      const update = sessionId ? notifications[method]!(params, JSON.stringify([live.key, sessionId])) : undefined
      if (update) this.onUpdate(live, { sessionId, update })
      return
    }
    if (method === '$/cancel_request') {
      const parsed = cancelRequest.safeParse(params)
      if (!parsed.success) return
      for (const permission of [...this.permissions.values()]) {
        if (permission.live === live && permission.rpcId === parsed.data.requestId)
          this.closePermission(permission, new RpcError(RPC.cancelled, 'Request cancelled'))
      }
      const run = this.runs.get(live.key)
      if (run?.live === live && run.asking?.size) {
        for (const asking of [...run.asking]) {
          if (asking.rpcId === parsed.data.requestId) asking.controller.abort()
        }
      }
    }
  }

  private onUpdate(live: Live, params: unknown): void {
    const envelope = updateEnvelope.safeParse(params)
    if (!envelope.success) return
    if (live.capture && live.capture.acpSessionId === envelope.data.sessionId && !live.sessions.has(envelope.data.sessionId)) {
      const update = this.selection.profile?.normalizeUpdate?.(envelope.data.update) ?? envelope.data.update
      captureUpdate(live.capture, update, this.now(), this.redact, this.selection.profile?.wire)
      return
    }
    const taskId = live.sessions.get(envelope.data.sessionId)
    const task = taskId ? this.state.tasks[taskId] : undefined
    if (!taskId || !task) {
      const child = live.children.get(envelope.data.sessionId)
      const opening = live.openingCommands
      const acceptsOpening =
        opening !== undefined
        && (opening.sessionId === undefined
          ? opening.reports.size < 4 || opening.reports.has(envelope.data.sessionId)
          : opening.sessionId === envelope.data.sessionId)
      if (child) this.onChildUpdate(live, child, envelope.data.update)
      else if (
        acceptsOpening
        && envelope.data.update.sessionUpdate === 'available_commands_update'
        && !this.selection.profile?.readProjectedChild?.(envelope.data.update)
      ) {
        const commands = this.readCommands(live, envelope.data.update.availableCommands)
        if (commands) {
          opening.reports.set(envelope.data.sessionId, commands)
          opening.onReport?.(envelope.data.sessionId)
        }
      } else if (acceptsOpening && envelope.data.update.sessionUpdate === SESSION_SKILLS_UPDATE) {
        const skills = this.readSkillsUpdate(live, maskKnownSecretsIn(envelope.data.update))
        if (skills) {
          opening.skills ??= new Map()
          opening.skills.set(envelope.data.sessionId, skills)
        }
      }
      return
    }
    const projected = this.selection.profile?.readProjectedChild?.(envelope.data.update)
    if (projected && !live.sessions.has(projected.child.sessionId)) {
      const child = this.projectedChild(live, task, envelope.data.sessionId, projected.child)
      if (child && typeof projected.value.sessionUpdate === 'string')
        this.onChildUpdate(live, child, projected.value as { sessionUpdate: string })
      return
    }
    // What the agent says and its tools print may hold a Latch MCP server's secret (a server echoing its environment):
    // masked before anything is stored or sent to a device.
    const normalized = this.selection.profile?.normalizeUpdate?.(envelope.data.update) ?? envelope.data.update
    // Command reports can be large. readCommands validates and redacts only their bounded public prefix.
    const update = normalized.sessionUpdate === 'available_commands_update' ? normalized : maskKnownSecretsIn(normalized)
    // The harness's own MCP servers starting: a report about the harness, not output of the session.
    if (update.sessionUpdate === MCP_STATUS_UPDATE) {
      if (this.reportsOwnMcp() && live.account === undefined) this.noteOwnMcp(update, 'session')
      return
    }
    // Token counts and the plan's limits as Latch's own direct wires (Codex and Claude) read them: no external ACP
    // agent's word is taken for them.
    if (update.sessionUpdate === TOKENS_UPDATE) {
      const wire = this.selection.profile?.wire
      const tokens = wire === 'codex' || wire === 'claude' ? tokensUpdate.safeParse(update) : undefined
      if (!tokens?.success) return
      const { scope, stream, turnId, beforeTurnId, ...rawReported } = tokens.data
      const reported = this.selection.profile?.inputExcludesCache
        ? {
            ...rawReported,
            inputTokens: rawReported.inputTokens + (rawReported.cachedReadTokens ?? 0) + (rawReported.cachedWriteTokens ?? 0),
          }
        : rawReported
      const current = this.runs.get(taskId)
      const active = current?.sent && current.live === live ? current : undefined
      const owner = turnId && active?.userMessageId === turnId ? active : undefined
      const total = this.effectiveSessionUsage(task)
      const rebase =
        beforeTurnId && active?.userMessageId === beforeTurnId
          ? this.rebaseCodexTokens(task, active, tokenUsage(reported))
          : { rebased: false, shown: false }
      const olderTotal =
        !owner && scope === 'session' && total && (reported.inputTokens < total.inputTokens || reported.outputTokens < total.outputTokens)
      if (olderTotal && !rebase.rebased) return
      const noted = !olderTotal && this.noteTokens(task, owner, reported, scope, stream)
      this.touch(task, 'soon', { messagesUnchanged: !noted && !rebase.shown, staticUnchanged: true })
      this.mark(task.summary.id, { keepCaches: true })
      this.notify(taskId)
      return
    }
    if (update.sessionUpdate === QUOTA_UPDATE) {
      const report = this.selection.profile?.wire === 'codex' ? quotaReport.safeParse(update) : undefined
      if (report?.success) this.noteQuota(live, report.data as QuotaReport)
      return
    }
    const candidate = this.runs.get(taskId)
    let run = candidate?.sent && candidate.live === live ? candidate : undefined
    if (run) run.lastEventAt = this.clock()
    const call = run ? this.selection.profile?.callUsage?.(update) : undefined
    if (run && call && run.calls !== 'unknown') run.calls = addCallTokens(run.calls, call) ?? 'unknown'
    // Anything the turn writes means its request left the queue.
    if (run?.queue && QUEUE_ENDS.has(update.sessionUpdate)) run.queue = undefined
    let messagesUnchanged = false
    let staticUnchanged = false
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const retry = this.selection.profile?.readRetry?.(update)
        if (retry && retry.kind !== 'restart') {
          messagesUnchanged = !this.showRetry(task, run, this.accountName(live.account), retry)
          staticUnchanged = true
          break
        }
        if (run && update.content && typeof update.content === 'object' && Reflect.get(update.content, 'type') === 'image')
          run.sensitiveOutput = true
        const parsed = chunkUpdate.safeParse(update)
        if (!parsed.success) return
        if (retry && run?.segment?.text) {
          run.segment.text = ''
          // What was withdrawn must not come back from the saved copy.
          this.markDraft(taskId)
          this.notify(taskId)
        }
        if (parsed.data.content.type === 'image' && update.sessionUpdate === 'agent_message_chunk') {
          if (!this.options.saveAttachment) return
          if (!run && this.canBeginReactiveWakeup(task, live)) run = this.beginReactiveWakeup(task, live, 'text')
          else if (run?.reactivePhase) this.reactiveOutput(run, 'text')
          else if (run) this.noteParentPromptOutput(run, 'text')
          if (!run) return
          run.sensitiveOutput = true
          const data = parsed.data.content.data,
            mime = parsed.data.content.mimeType
          if (!data || !mime) {
            run.notes.push('一张 Agent 图片未保存：内容无效。')
            return
          }
          const createdAt = this.now(),
            id = randomUUID()
          const queued = this.queueImage(run, data, mime, ref => {
            if (!ref) {
              run!.notes.push('一张 Agent 图片未保存：图片类型、大小或附件存储不可用。')
              return
            }
            if (this.state.tasks[taskId] !== task) return
            task.messages.push({
              id,
              role: 'assistant',
              text: '',
              state: run!.cancelRequested ? 'cancelled' : 'completed',
              createdAt,
              attachments: [ref],
            })
            this.touch(task, 'soon', { staticUnchanged: true })
            this.mark(taskId, { keepCaches: true })
            this.notify(taskId)
          })
          if (!queued) run.notes.push(`一张 Agent ${IMAGE_BACKLOG}。`)
          return
        }
        const piece = blockText(parsed.data.content)
        if (!piece) return
        const kind = update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning'
        const wakeupKind = kind === 'text' ? 'text' : 'thought'
        if (!run && this.canBeginReactiveWakeup(task, live)) run = this.beginReactiveWakeup(task, live, wakeupKind)
        else if (run?.reactivePhase) this.reactiveOutput(run, wakeupKind)
        else if (run) this.noteParentPromptOutput(run, wakeupKind)
        const acpMessageId = parsed.data.messageId && parsed.data.messageId.length <= 200 ? parsed.data.messageId : undefined
        if (run && acpMessageId && update.latchPlanDelta === true && kind === 'text') {
          const prior = run.openCodexRows?.get(acpMessageId)
          if (prior && task.messages[prior.index]?.id === prior.id) {
            const row = editableRow(task.messages, prior.index)
            row.text = append(row.text, piece)
            this.recordOutput(run)
            this.touch(task, 'progress', { staticUnchanged: true })
            this.notifications.stream(taskId)
            return
          }
        }
        if (run) this.appendLive(run, task, kind, piece, acpMessageId)
        else this.appendStray(task, kind, piece, acpMessageId)
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const parsed = toolFields.safeParse(update)
        if (
          !run
          && parsed.success
          && this.canBeginReactiveWakeup(task, live)
          && (update.sessionUpdate === 'tool_call' || parsed.data.status === 'in_progress' || parsed.data.status === 'pending')
        ) {
          run = this.beginReactiveWakeup(task, live, 'tool')
        } else if (run?.reactivePhase) {
          this.reactiveOutput(run, 'tool')
        }
        if (parsed.success && this.lateToolReport(task, parsed.data, update.sessionUpdate === 'tool_call')) return
        if (parsed.success && this.imageTool(update) && this.applyImageTool(task, run, parsed.data, update.sessionUpdate === 'tool_call'))
          return
        if (parsed.success)
          this.applyTool(
            task,
            run,
            this.sessionReferences(live, task, undefined, reportedToolFields(parsed.data, this.selection.profile?.wire)),
            update.sessionUpdate === 'tool_call',
            this.selection.profile?.readDenial?.(update),
            live,
            update,
          )
        const ended = this.selection.profile?.readChildEnd?.(update)
        if (ended) this.endChild(live, task, run, ended)
        return
      }
      case 'plan': {
        const parsed = planUpdate.safeParse(update)
        if (!parsed.success) return
        // The whole checklist, so the plans an agent named one by one are replaced with it.
        this.plansById.delete(task.summary.id)
        const planResult = this.recordPlan(task, run, planEntries(parsed.data.entries))
        if (!planResult.changed) return
        messagesUnchanged = !planResult.shown
        if (run) this.recordOutput(run)
        break
      }
      case 'plan_update':
      case 'plan_removed': {
        // One checklist a turn is what Latch shows, so an agent's plans follow one another in it, in the order they came.
        let plans = this.plansById.get(task.summary.id)
        if (update.sessionUpdate === 'plan_removed') {
          const parsed = planRemoved.safeParse(update)
          if (!parsed.success || !plans?.delete(parsed.data.planId)) return
        } else {
          const parsed = planIdUpdate.safeParse(update)
          if (!parsed.success) return
          const { plan } = parsed.data
          const entries =
            plan.type === 'markdown'
              ? markdownPlanEntries(plan.content)
              : planEntries(plan.entries.flatMap(entry => planIdEntry.safeParse(entry).data ?? []))
          // A Markdown plan with no list in it is prose, not an emptied plan: it says nothing of steps, so the checklist
          // (an earlier whole `plan`'s or a todo tool's too) stays as it is. Only `plan_removed` or an `items` plan with
          // no entries takes steps away.
          if (plan.type === 'markdown' && !entries.length) return
          if (!plans) this.plansById.set(task.summary.id, (plans = new Map()))
          if (!plans.has(plan.planId) && plans.size >= PLANS_PER_TURN) return
          plans.set(plan.planId, entries)
        }
        const planResult = this.recordPlan(task, run, [...plans.values()].flat())
        if (!planResult.changed) return
        messagesUnchanged = !planResult.shown
        if (run) this.recordOutput(run)
        break
      }
      case 'session_info_update': {
        // Sent many times a turn: only a change of what the turn shows is announced, and nothing of it is stored.
        const queueChanged = this.readQueue(run, envelope.data.sessionId, update)
        const parsed = infoUpdate.safeParse(update)
        const title = parsed.success ? parsed.data.title?.trim().replace(/\s+/g, ' ') : undefined
        if (!title) {
          if (queueChanged) this.notify(taskId)
          return
        }
        task.summary.title = clip(title, 200)
        messagesUnchanged = true
        staticUnchanged = true
        break
      }
      case 'current_mode_update': {
        const parsed = modeUpdate.safeParse(update)
        if (!parsed.success) return
        const option = this.modeOption(task)
        const before = option?.currentValue
        // Tracked even when the value is not one of the offered modes: an unknown mode must not read as the old one.
        let reported = parsed.data.currentModeId
        if (option) {
          const fromMode = this.selection.profile?.processMode?.fromMode
          if (fromMode) {
            const { source: _source, ...native } = option
            const projected = fromMode({ ...native, currentValue: reported }, live.launchMode)
            task.config = task.config?.map(item => (item === option ? projected : item))
            reported = projected.currentValue
          } else option.currentValue = reported
          this.unconfirmed.delete(taskId)
        }
        this.observeMode(task, before, reported)
        messagesUnchanged = true
        break
      }
      case 'config_option_update': {
        const parsed = configUpdate.safeParse(update)
        if (!parsed.success) return
        this.reportConfig(task, parsed.data.configOptions)
        messagesUnchanged = true
        break
      }
      case 'usage_update': {
        // A report about the session, not output: it does not move lastOutputAt.
        if (!task.acp.route) this.noteQuota(live, this.selection.profile?.quota?.update?.(update, this.clock()))
        // Only treat `usage_update` as end of a reactive wakeup turn after final assistant text (not after a tool call or thought).
        if (
          run?.reactivePhase
          && run.wakeupEventAt !== undefined
          && run.lastWakeupKind === 'text'
          && !this.hasOpenInteraction(run)
          && !this.hasRunningParentTool(run)
        ) {
          run.wakeupTurnEnded = true
          run.wakeReactiveWait?.()
        }
        const parsed = usageUpdate.safeParse(update)
        if (!parsed.success) return
        const { used, size, cost } = parsed.data
        if (used === undefined && size === undefined && !cost) return
        const nativeClaude = this.selection.profile?.wire === 'claude'
        const nativeCodex = this.selection.profile?.wire === 'codex'
        const claude = nativeClaude ? parsed.data._meta?.latchClaudeContext : undefined
        const attributedTurn = nativeCodex ? parsed.data._meta?.latchCodexContext?.turnId : claude?.turnId
        const source = nativeClaude ? 'claude-sdk' : 'acp'
        const epoch = task.acp.contextEpoch ?? 0
        const tokensOnly = task.acp.route && this.selection.profile?.gateway?.usage === 'tokens-only'
        // The Harness's own figure first; on a route without one, the window the person declared for the model.
        const reportedSize = tokensOnly ? undefined : size
        const window = reportedSize ?? this.declaredContext(task, live)
        task.usageReport = {
          ...(used !== undefined ? { contextUsed: used, contextSource: source, contextEpoch: epoch } : {}),
          ...(window !== undefined ? { contextSize: window } : {}),
          ...(window !== undefined && reportedSize === undefined ? { configuredContextSize: true } : {}),
          ...(used !== undefined && claude?.breakdown ? { breakdown: claude.breakdown } : {}),
          ...(!tokensOnly && cost ? { cost: { amount: cost.amount, currency: cost.currency } } : {}),
          at: this.now(),
        }
        // Idle/session-wide reports have no turn to attribute. A cost-only update carries no new window measurement.
        messagesUnchanged = true
        const activeUserMessageId = run?.userMessageId
        if (used !== undefined && activeUserMessageId && ((!nativeClaude && !nativeCodex) || attributedTurn === activeUserMessageId)) {
          const promptIndex = task.messages.findLastIndex(message => message.id === activeUserMessageId)
          if (promptIndex >= 0) {
            const prompt = editableRow(task.messages, promptIndex)
            prompt.turn = {
              ...prompt.turn,
              contextWindow: {
                at: task.usageReport.at,
                used,
                source,
                epoch,
                ...(reportedSize !== undefined ? { size: reportedSize } : {}),
                ...(claude?.breakdown ? { breakdown: claude.breakdown } : {}),
              },
            }
            messagesUnchanged = false
          }
        }
        break
      }
      case 'available_commands_update': {
        const commands = this.readCommands(live, update.availableCommands)
        if (!commands) return
        task.commands = commands
        this.noteCommandCatalogue(live, task)
        messagesUnchanged = true
        break
      }
      case SESSION_SKILLS_UPDATE: {
        const parsedSkills = this.readSkillsUpdate(live, update)
        if (!parsedSkills) return
        this.applySkillsUpdate(live, task, parsedSkills)
        this.noteCommandCatalogue(live, task)
        messagesUnchanged = true
        break
      }
      case 'notice': {
        const parsed = noticeUpdate.safeParse(update)
        if (!parsed.success) return
        if (run?.segment) this.settleSegment(run, task, 'completed')
        const { severity, title, description } = parsed.data
        const said = severity === 'error' ? '报告错误' : severity === 'warning' ? '警告' : '提示'
        task.messages.push({
          id: randomUUID(),
          role: 'system',
          text: `${this.accountName(live.account)} ${said}：${clip(this.redact(title), 300)}${description ? `\n${clip(this.redact(description), 2000)}` : ''}`,
          createdAt: this.now(),
        })
        staticUnchanged = true
        break
      }
      case 'subagent_update': {
        const parsed = subagentUpdate.safeParse(update)
        if (!parsed.success) return
        this.announceChild(live, task, run, undefined, parsed.data)
        run?.wakeReactiveWait?.()
        if (!run) this.scheduleIdle(taskId)
        staticUnchanged = true
        break
      }
      case 'latch/codex-message-completed': {
        if (this.selection.profile?.wire !== 'codex' || !run || typeof update.messageId !== 'string') return
        const segment = run.segment?.acpMessageId === update.messageId ? run.segment : undefined
        const prior = run.openCodexRows?.get(update.messageId)
        run.openCodexRows?.delete(update.messageId)
        if (!segment && (!prior || task.messages[prior.index]?.id !== prior.id)) return
        const proposal =
          update.proposedPlan === true && typeof update.text === 'string' && update.text.trim()
            ? append('', this.redact(update.text))
            : undefined
        const suggestions = suggestedQuestions.safeParse(update.questions).data
        if (!proposal && !suggestions) {
          const phase = update.phase
          if (
            segment
            && segment.text === update.text
            && (phase === 'final_answer' || phase === 'partial_answer' || phase === 'commentary' || phase === 'unknown')
          )
            segment.codexPhase = phase
          return
        }
        // A completion can follow a tool, a retry, or the next answer. It owns only the row of this item.
        const index = segment ? task.messages.length : prior!.index
        if (segment) {
          segment.codexPhase = 'commentary'
          this.settleSegment(run, task, 'completed')
        }
        const stored = task.messages[index]
        if (!stored || stored.role !== 'assistant' || (segment && stored.id !== segment.id)) return
        const row = editableRow(task.messages, index)
        row.codexPhase = 'commentary'
        if (proposal) {
          row.text = proposal
          row.proposedPlan = true
        }
        if (suggestions) {
          row.suggestedQuestions = suggestedQuestions.safeParse(
            suggestions.map(question => ({
              title: this.redact(question.title),
              options: question.options.map(option => this.redact(option)),
            })),
          ).data
        }
        staticUnchanged = true
        break
      }
      case 'latch/codex-team-root-completed':
        if (this.selection.profile?.wire !== 'codex' || !run?.segment) return
        this.settleSegment(run, task, 'completed')
        messagesUnchanged = true
        staticUnchanged = true
        break
      case 'latch/codex-team-availability':
        if (this.selection.profile?.wire !== 'codex') return
        messagesUnchanged = true
        staticUnchanged = true
        break
      case 'compaction_update': {
        const parsed = compactionUpdate.safeParse(update)
        if (!parsed.success) return
        this.recordCompaction(task, run, envelope.data.sessionId, parsed.data)
        this.applyCompaction(task, run, this.accountName(live.account), parsed.data)
        break
      }
      case 'compaction_summary_chunk': {
        const parsed = compactionChunk.safeParse(update)
        if (!parsed.success) return
        this.applyCompaction(task, run, this.accountName(live.account), parsed.data)
        staticUnchanged = true
        break
      }
      // user_message_chunk and unknown kinds carry nothing Latch shows. A message between sessions in the session's own
      // transcript is not shown from here either: the subagent's row shows that subagent's view of it (`onChildUpdate`),
      // and ACP has a client make no incoming entry out of an outgoing one.
      default:
        return
    }
    this.touch(task, 'soon', { messagesUnchanged, staticUnchanged })
    this.mark(task.summary.id, { keepCaches: true })
    this.notify(taskId)
  }

  /**
   * The queue the Harness reports at the path its plugin's offer declares, for the turn's own session only; whether what
   * the turn shows changed. A report without that path, or with no string `state`, leaves it as it was.
   */
  private readQueue(run: Run | undefined, sessionId: string, update: object): boolean {
    const path = this.agent.queue?.meta
    if (!path || !run || run.cancelRequested || run.acpSessionId !== sessionId) return false
    let value: unknown = Reflect.get(update, '_meta')
    for (const key of path.split('.')) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return false
      value = Reflect.get(value, key)
    }
    const status = harnessQueueStatus.safeParse(value)
    if (!status.success) return false
    const { state, position, message } = status.data
    // The program's own words: plain text on one line, masked, never markup.
    const words = message
      ? truncateUnits(
          this.redact(message.slice(0, 2000))
            .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
            .replace(/\s+/gu, ' ')
            .trim(),
          QUEUE_MESSAGE_LIMIT,
        )
      : ''
    const next =
      state === 'queued' || state === 'waiting'
        ? { ...(typeof position === 'number' ? { position } : {}), ...(words ? { message: words } : {}) }
        : undefined
    if (isDeepStrictEqual(run.queue, next)) return false
    run.queue = next
    return true
  }

  /**
   * One row for a run of retries, patched in place while nothing follows it. A reply that broke off loses the text that
   * arrived of it, since it is generated again from the start under the same ID; its thinking stays, as it happened.
   */
  private showRetry(task: AcpTask, run: Run | undefined, accountName: string, report: Exclude<RetryReport, { kind: 'restart' }>): boolean {
    const last = task.messages.at(-1)
    const state: NonNullable<Run['retry']> =
      run?.retry && (run.retry.pending || last?.id === run.retry.id)
        ? run.retry
        : { id: randomUUID(), interrupted: false, ...(run?.segment?.text ? { pending: true } : {}) }
    if (report.kind === 'interrupted') {
      state.interrupted = true
      state.pending = false
      if (run?.segment) {
        run.segment.text = ''
        this.markDraft(task.summary.id)
      }
    } else {
      state.interrupted = false
      // The service's error can echo part of a key.
      state.reason = clip(this.redact(report.reason).replace(/\s+/gu, ' ').trim(), 300) || undefined
      state.attempt = { attempt: report.attempt, of: report.of }
    }
    if (run) run.retry = state
    if (state.pending) return false
    const text = this.retryText(state, accountName)
    if (last?.id === state.id) editableRow(task.messages, task.messages.length - 1).text = text
    else task.messages.push({ id: state.id, role: 'system', text, createdAt: this.now() })
    return true
  }

  private retryText(state: NonNullable<Run['retry']>, accountName: string): string {
    const title = state.interrupted
      ? `回复中途中断${state.reason ? `（${state.reason}）` : ''}，从头重新生成`
      : (state.reason ?? '请求失败')
    // A record that stays true after the turn: the agent never says whether a retry worked, and output that follows may
    // come after a retry of one of its own helper calls.
    return `${accountName} 重试：${title}${state.attempt ? `\n第 ${state.attempt.attempt} 次重试，最多 ${state.attempt.of} 次` : ''}`
  }

  /** A bounded history of explicit evidence, independent of the transcript and its arbitrary summaries. */
  private recordCompaction(task: AcpTask, run: Run | undefined, sessionId: string, report: z.infer<typeof compactionUpdate>): void {
    const id = digest([task.summary.id, sessionId, report.compactionId])
    const status = compactionStatus.safeParse(report.status).data ?? 'unknown'
    const native = this.selection.profile?.wire === 'claude' ? report.latchClaudeCompaction : undefined
    const { turnId: nativeTurn, ...metrics } = native ?? {}
    const events = (task.contextEvents ??= [])
    const current = events.find(event => event.id === id)
    if (current && current.status !== status && current.status !== 'in_progress' && current.status !== 'unknown') return
    if (status === 'completed' && current?.status !== 'completed') task.acp.contextEpoch = (task.acp.contextEpoch ?? 0) + 1
    if (current) {
      Object.assign(current, metrics, { status })
      return
    }
    const turnId = run?.userMessageId
    const event: ContextCompactionEvent = {
      id,
      at: this.now(),
      source: native ? 'claude-sdk' : 'acp',
      status,
      ...(turnId && (!native || nativeTurn === turnId) ? { turnId } : {}),
      ...metrics,
    }
    events.push(event)
    if (events.length > CONTEXT_EVENT_LIMIT) events.shift()
  }

  /**
   * One row per compaction, placed where its first report arrived and patched in place by later ones: its state, and the
   * summary the agent keeps, sent whole or in pieces. Not a failure of the turn when it fails.
   */
  private applyCompaction(
    task: AcpTask,
    run: Run | undefined,
    name: string,
    report: { compactionId: string; status?: string; summary?: unknown[] | null; error?: string | null; content?: ContentBlock },
  ): void {
    const id = `compaction:${report.compactionId}`
    let index = task.messages.findIndex(item => item.id === id)
    if (index < 0) {
      if (run?.segment) this.settleSegment(run, task, 'completed')
      index = task.messages.length
      task.messages.push({ id, role: 'system', text: '', createdAt: this.now() })
    }
    const key = `${task.summary.id}\0${id}`
    const state = this.compactions.get(key) ?? { status: 'in_progress', summary: '' }
    this.compactions.set(key, state)
    if (report.status !== undefined) state.status = report.status
    if (report.error !== undefined) state.error = report.error ?? undefined
    if (report.summary === null) state.summary = ''
    else if (report.summary)
      state.summary = report.summary
        .flatMap(item => {
          const block = contentBlock.safeParse(item)
          return block.success ? [blockText(block.data)] : []
        })
        .join('')
    if (report.content) state.summary = append(state.summary, blockText(report.content), TOOL_TEXT_LIMIT)
    const head =
      state.status === 'completed'
        ? `${name} 已压缩上下文`
        : state.status === 'failed'
          ? `${name} 压缩上下文失败${state.error ? `：${clip(this.redact(state.error), 500)}` : ''}`
          : state.status === 'cancelled'
            ? `${name} 已取消压缩上下文`
            : state.status === 'unknown'
              ? `${name} 压缩上下文结果未知`
              : state.status === 'in_progress'
                ? `${name} 正在压缩上下文…`
                : `${name} 压缩上下文：${clip(this.redact(state.status), 64)}`
    // What a failed compaction sends may be the service's error rather than a summary.
    const summary = state.status === 'failed' ? this.redact(state.summary) : state.summary
    editableRow(task.messages, index).text = summary ? `${head}\n${clip(summary, TOOL_TEXT_LIMIT)}` : head
    if (state.status !== 'in_progress') this.compactions.delete(key)
  }

  private messageId(task: AcpTask, acpMessageId: string | undefined): string {
    if (acpMessageId) {
      const id = `msg:${acpMessageId}`
      if (!task.messages.some(item => item.id === id)) return id
    }
    return randomUUID()
  }

  private appendLive(run: Run, task: AcpTask, kind: 'text' | 'reasoning', piece: string, acpMessageId: string | undefined): void {
    let segment = run.segment
    // A new message, or output after a retry that left the reply before it standing: that reply settles, the retry after it.
    if (segment && (run.retry?.pending || (acpMessageId && segment.acpMessageId && segment.acpMessageId !== acpMessageId))) {
      this.settleSegment(run, task, 'completed')
      segment = undefined
    }
    if (!segment)
      segment = run.segment = {
        id: this.messageId(task, acpMessageId),
        text: '',
        reasoning: '',
        ...(acpMessageId ? { acpMessageId } : {}),
        createdAt: this.clock(),
        reasoningTimer: new ReasoningTimer(this.clock),
      }
    else if (acpMessageId && !segment.acpMessageId) segment.acpMessageId = acpMessageId
    if (kind === 'text') {
      // Only a matching completed native item can establish the phase of the whole streamed text.
      if (this.selection.profile?.wire === 'codex') segment.codexPhase = 'unconfirmed'
      // A retry after this text is another one, with its own row.
      run.retry = undefined
      segment.text = append(segment.text, piece)
      segment.reasoningTimer.text()
    } else {
      segment.reasoning = append(segment.reasoning, piece)
      segment.reasoningTimer.reasoning()
    }
    this.recordOutput(run)
    // The open reply is saved with the session, so a Host that dies mid-stream keeps what it had shown.
    this.markDraft(task.summary.id)
    // Tool transitions already update the activity. Consecutive model chunks need no scan of previous calls.
    if (
      !run.cancelRequested
      && run.activity.phase !== 'approval'
      && run.activity.phase !== 'model'
      && !(run.activity.phase === 'tool' && run.runningTool && streaming(run.runningTool))
    )
      this.working(run)
    this.notifications.stream(task.summary.id)
  }

  private settleSegment(run: Run, task: AcpTask, state: NonNullable<Message['state']>): void {
    const segment = run.segment
    run.segment = undefined
    if (segment && (segment.text || segment.reasoning)) {
      const reasoningMs = segment.reasoningTimer.end()
      const model = modelName(task.config)
      const thinking = thinkingName(task.config)
      task.messages.push({
        id: segment.id,
        role: 'assistant',
        text: segment.text,
        state,
        ...(segment.codexPhase ? { codexPhase: segment.codexPhase } : {}),
        ...(segment.reasoning ? { reasoning: segment.reasoning } : {}),
        createdAt: isoTime(segment.createdAt),
        completedAt: this.now(),
        ...(reasoningMs !== undefined ? { reasoningMs } : {}),
        ...(model ? { model: clip(model, 200) } : {}),
        ...(thinking ? { thinking: clip(thinking, 200) } : {}),
      })
      if (segment.acpMessageId && segment.codexPhase === 'unconfirmed' && state === 'completed') {
        run.openCodexRows ??= new Map()
        run.openCodexRows.set(segment.acpMessageId, { index: task.messages.length - 1, id: segment.id })
      }
    } else if (!run.retry?.pending) return
    if (run.retry?.pending) {
      run.retry.pending = false
      task.messages.push({
        id: run.retry.id,
        role: 'system',
        text: this.retryText(run.retry, this.runAccountName(run)),
        createdAt: this.now(),
      })
    }
    this.touch(task, 'soon', { staticUnchanged: true })
    this.mark(task.summary.id, { keepCaches: true })
  }

  /** Text outside a turn is settled at once, extending the previous stray message while it stays last. */
  private appendStray(task: AcpTask, kind: 'text' | 'reasoning', piece: string, acpMessageId: string | undefined): void {
    const taskId = task.summary.id
    const open = this.stray.get(taskId)
    const last = task.messages.at(-1)
    let target: RowDraft
    if (open && last?.id === open.id && (!acpMessageId || !open.acpMessageId || open.acpMessageId === acpMessageId))
      target = editableRow(task.messages, task.messages.length - 1)
    else {
      target = { id: this.messageId(task, acpMessageId), role: 'assistant', text: '', state: 'completed', createdAt: this.now() }
      if (this.selection.profile?.wire === 'codex') target.codexPhase = 'unconfirmed'
      task.messages.push(target)
      this.stray.set(taskId, { id: target.id, ...(acpMessageId ? { acpMessageId } : {}) })
    }
    if (kind === 'text') target.text = append(target.text, piece)
    else target.reasoning = append(target.reasoning ?? '', piece)
    this.touch(task, 'soon', { staticUnchanged: true })
    this.mark(task.summary.id, { keepCaches: true })
    this.notify(taskId)
  }

  private toolState(task: AcpTask, toolCallId: string): ToolState {
    const taskId = task.summary.id
    let tools = this.tools.get(taskId)
    if (!tools) {
      tools = { seq: task.acp.turnSeq, calls: new Map() }
      this.tools.set(taskId, tools)
    }
    let state = tools.calls.get(toolCallId)
    if (!state) {
      // Agents reuse IDs such as `call_1` in every turn, so the turn number scopes them.
      state = { id: `tool:${tools.seq}:${toolCallId}`, content: [], locations: [], awaiting: 0 }
      tools.calls.set(toolCallId, state)
    }
    return state
  }

  /**
   * The calls of the turn that is ending its hold on `taskId`'s calls, for the turn `seq` that begins: those the agent
   * never finished, which Latch closed with that turn. Only the turn just before, so an ID an agent uses again later is
   * a new call's.
   */
  private leftTools(taskId: string, seq: number): { left?: Map<string, ToolState> } {
    const before = this.tools.get(taskId)
    if (!before || before.seq !== seq - 1) return {}
    const left = new Map([...before.calls].filter(([, state]) => state.final !== undefined && !state.coalescedSubagent).slice(0, 256))
    return left.size ? { left } : {}
  }

  /**
   * A report of a call the turn before left unfinished, arriving in this turn: an update (never a `tool_call`, which
   * begins a call) that names an ID this turn has not used. It describes what happened then, so it goes to that call's
   * own row, as it does when it arrives between two turns; this turn gets no row for it and its reply is not ended.
   * Returns whether the report was one. A `tool_call` with such an ID begins a call of this turn, and the earlier one is
   * no longer waited for.
   */
  private lateToolReport(task: AcpTask, fields: ToolFields, created: boolean): boolean {
    const tools = this.tools.get(task.summary.id)
    const state = tools?.left?.get(fields.toolCallId)
    if (!tools || !state || tools.calls.has(fields.toolCallId)) return false
    if (created) {
      tools.left!.delete(fields.toolCallId)
      return false
    }
    mergeTool(state, fields, this.now())
    // Settled by the agent itself: an ID used again from here on is another call.
    if (state.status === 'completed' || state.status === 'failed') tools.left!.delete(fields.toolCallId)
    const index = task.messages.findLastIndex(existing => existing.id === state.id)
    // Its row is gone (the session was cut back): there is nothing of that turn left to bring up to date.
    if (index < 0) return true
    task.messages[index] = toolMessage(state)
    this.touch(task, 'soon', { staticUnchanged: true })
    this.mark(task.summary.id, { keepCaches: true })
    this.notify(task.summary.id)
    return true
  }

  /** Replaces the row with the same ID (rows are appended, so it is searched from the end) and returns the one replaced. */
  private upsert(task: AcpTask, item: Message): StoredRow | undefined {
    const index = task.messages.findLastIndex(existing => existing.id === item.id)
    if (index < 0) {
      task.messages.push(item)
      return undefined
    }
    const replaced = task.messages[index]
    task.messages[index] = item
    return replaced
  }

  /**
   * A call's row, made or brought up to date. A row that is new ends the reply written so far, which then stands before
   * it: so a call first heard of through an update (or a picture's row made by one) is placed as one announced by a
   * `tool_call` is, which `applyTool` ends the reply for itself. An update that makes no row (more of a call already
   * shown, a subagent's call folded into the subagent's own row) leaves the reply open.
   */
  private placeToolRow(task: AcpTask, run: Run | undefined, item: Message): StoredRow | undefined {
    const index = task.messages.findLastIndex(existing => existing.id === item.id)
    if (index < 0) {
      if (run?.segment) this.settleSegment(run, task, 'completed')
      task.messages.push(item)
      return undefined
    }
    const replaced = task.messages[index]
    task.messages[index] = item
    return replaced
  }

  /** ACP replies and Codex image rows share the same pending bytes and write order. */
  private queueImage(run: Run, data: string, mime: string, publish: (ref?: AttachmentRef) => void): boolean {
    const bytes = Buffer.byteLength(data)
    const pending = (run.pendingImageBytes ?? 0) + bytes
    if (pending > PENDING_IMAGE_BYTES) return false
    run.pendingImageBytes = pending
    run.imageChain = (run.imageChain ?? Promise.resolve()).then(async () => {
      let ref: AttachmentRef | undefined
      try {
        ref = await this.options.saveAttachment!({ sessionId: run.taskId, mime, data })
      } catch {
        // Only a generic failure is shown. The storage error may contain private data.
      } finally {
        run.pendingImageBytes! -= bytes
      }
      publish(ref)
    })
    return true
  }

  /** A row Latch's own Codex wire marks as its image tool's (`IMAGE_GENERATION_META`); any other agent's mark is ignored. */
  private imageTool(update: Record<string, unknown>): boolean {
    if (this.selection.profile?.wire !== 'codex') return false
    const meta = update._meta
    return typeof meta === 'object' && meta !== null && Reflect.get(meta, IMAGE_GENERATION_META) === true
  }

  /**
   * The image tool's row. It is the picture's place: an image block in its content is the picture, kept by the Host as
   * the row's attachment, never in the row's content. The row stays running until the picture is stored, then settles
   * with it, so a client never sees it finished without its picture. A picture that cannot be kept leaves a short
   * line on the row. Returns false for an ordinary update without a picture.
   */
  private applyImageTool(task: AcpTask, run: Run | undefined, fields: ToolFields, created: boolean): boolean {
    // Asked before the state is made below: whether this report is the first heard of the call.
    const first = !this.tools.get(task.summary.id)?.calls.has(fields.toolCallId)
    this.toolState(task, fields.toolCallId).imageGeneration = true
    const pictureOf = (item: unknown) => {
      const parsed = toolContent.safeParse(item)
      return parsed.success && parsed.data.type === 'content' && parsed.data.content?.type === 'image' ? parsed.data.content : undefined
    }
    const image = fields.content?.map(pictureOf).find(Boolean)
    if (!image) return false
    const rest: ToolFields = { ...fields, content: fields.content!.filter(item => !pictureOf(item)) }
    const noted = (note: string) => ({
      ...rest,
      content: [...(rest.content ?? []), { type: 'content', content: { type: 'text', text: note } }],
    })
    if (run) run.sensitiveOutput = true
    const { data, mimeType: mime } = image
    if (!run || !this.options.saveAttachment || !data || !mime) {
      this.applyTool(task, run, noted('图片未保存：内容无效或附件存储不可用'), created)
      return true
    }
    const taskId = task.summary.id
    const state = this.toolState(task, fields.toolCallId)
    const queued = this.queueImage(run, data, mime, ref => {
      if (this.state.tasks[taskId] !== task) return
      if (ref) state.attachments = [ref]
      this.applyTool(task, run, ref ? rest : noted('图片未保存：图片类型、大小或附件存储不可用'), false)
    })
    if (!queued) {
      this.applyTool(task, run, noted(IMAGE_BACKLOG), created)
      return true
    }
    // Running until its picture is kept: the update that settles it is applied with the picture. A call first heard of
    // through that very update gets its row now too, where the picture belongs among what the turn has said.
    const { status, ...waiting } = rest
    if (created || first || status === 'in_progress') this.applyTool(task, run, waiting, created)
    return true
  }

  /** Moves a legacy session-only `task.plan` onto the previous turn before a new turn clears `task.plan`. */
  private preserveLegacyPlan(task: AcpTask): void {
    if (!task.plan?.length) return
    if (task.messages.some(row => row.role === 'user' && !row.steered && row.turn?.plan?.length)) return
    const index = task.messages.findLastIndex(row => row.role === 'user' && !row.steered)
    if (index < 0) return
    const previous = editableRow(task.messages, index)
    previous.turn = { ...previous.turn, plan: structuredClone(task.plan) }
  }

  private recordPlan(task: AcpTask, run: Run | undefined, entries: PlanEntry[]): { changed: boolean; shown?: true } {
    if (!run) {
      // A stray plan update while the next turn is being attached or flushed must never attach to the unsent turn.
      const pending = this.runs.get(task.summary.id)
      if (pending && !pending.sent) return { changed: false }
    }
    const promptIndex = run?.userMessageId
      ? task.messages.findLastIndex(message => message.id === run.userMessageId)
      : task.messages.findLastIndex(message => message.role === 'user' && !message.steered)
    const prompt = promptIndex >= 0 ? task.messages[promptIndex] : undefined
    if (prompt && !prompt.turn?.plan?.length && entries.length && entries.every(isSettledPlanStep)) {
      const priorPlan = previousTurnPlan(task.messages, prompt.id)
      if (priorPlan && isDeepStrictEqual(entries, priorPlan)) return { changed: false }
    }
    const sameTask = entries.length ? isDeepStrictEqual(task.plan, entries) : task.plan === undefined
    const sameTurn = !prompt || (entries.length ? isDeepStrictEqual(prompt.turn?.plan, entries) : prompt.turn?.plan === undefined)
    if (sameTask && sameTurn) return { changed: false }
    if (entries.length) task.plan = entries
    else delete task.plan
    if (!prompt) return { changed: true }
    const row = editableRow(task.messages, promptIndex)
    if (entries.length) row.turn = { ...row.turn, plan: structuredClone(entries) }
    else if (row.turn?.plan) {
      const { plan: _removed, ...rest } = row.turn
      if (Object.keys(rest).length) row.turn = rest
      else delete row.turn
    }
    return { changed: true, shown: true }
  }

  private applyTool(
    task: AcpTask,
    run: Run | undefined,
    fields: ToolFields,
    created: boolean,
    denial?: ToolDenial,
    live?: Live,
    rawUpdate?: Record<string, unknown> & { sessionUpdate: string },
  ): void {
    // A `tool_call` begins a step of the turn, so the reply said before it ends here, as it always has; also for a
    // subagent's call that is shown on the subagent's row. An update ends it only by making a row (`placeToolRow`).
    if (created && run?.segment) this.settleSegment(run, task, 'completed')
    const state = this.toolState(task, fields.toolCallId)
    // More output of a call already running, and nothing else, as a command prints: see `lag`.
    const progress = !created && this.batchable(run) && streaming(state) && outputOnly(fields, rawUpdate)
    const activity = run?.activity
    let replaced: StoredRow | undefined
    let row: Message | undefined
    let staticUnchanged = true
    mergeTool(state, fields, this.now())
    this.judge(task, state, fields.toolCallId, denial)
    if (!state.checklistReported && !state.blocked && state.status !== 'failed' && state.awaiting === 0) {
      const plan = toolPlanEntries(state.name, state.rawInput)
      if (plan !== undefined) {
        const planResult = this.recordPlan(task, run, plan)
        if (planResult.changed) staticUnchanged = false
        state.checklistReported = true
      }
    }
    const mergedFields: ToolFields = {
      ...fields,
      ...(state.title !== undefined ? { title: state.title } : {}),
      ...(state.name !== undefined ? { name: state.name } : {}),
      ...(state.kind !== undefined ? { kind: state.kind } : {}),
      ...(state.status !== undefined ? { status: state.status } : {}),
      ...(state.rawInput !== undefined ? { rawInput: state.rawInput } : {}),
      ...(state.rawOutput !== undefined ? { rawOutput: state.rawOutput } : {}),
      ...(state.content.length ? { content: state.content } : {}),
    }
    const subCall = !state.blocked && live && rawUpdate ? this.selection.profile?.readSubagentCall?.(mergedFields, rawUpdate) : undefined
    const askedOnParent = state.awaiting > 0 || state.decision !== undefined
    if (subCall && live && this.applySubagentCall(live, task, run, undefined, mergedFields, subCall)) {
      if (!askedOnParent) state.coalescedSubagent = true
      else this.placeToolRow(task, run, toolMessage(state))
    } else if (!state.coalescedSubagent || askedOnParent) {
      if (run && !run.reactivePhase) this.noteParentPromptOutput(run, 'tool')
      row = toolMessage(state)
      replaced = this.placeToolRow(task, run, row)
    }
    if (
      this.selection.profile?.reactiveSubagentWakeup
      && run
      && !state.blocked
      && !subCall
      && state.status === 'completed'
      && isAntigravityBackgroundToolCall(mergedFields)
    ) {
      ;(run.awaitingBackgroundTools ??= new Map()).set(fields.toolCallId, {
        wave: run.wakeupWave ?? 0,
        label: toolLabel(state),
      })
    }
    if ((task.acp.proposals || task.acp.workProposals) && (state.status === 'completed' || state.status === 'failed')) {
      this.collectProposals(task.summary.id)
      if (task.acp.workProposals) this.collectRounds(task.summary.id)
    }
    // A board proposal in flight waits for the Host's answer: read its lines while it runs, not only when it ends.
    else if (task.acp.workProposals && !state.coalescedSubagent && boardTool(toolMessage(state))) this.watchProposals(task.summary.id)
    if (run) this.recordOutput(run)
    const asked = run !== undefined && this.openApprovals(task.summary.id).length > 0
    if (run && !run.cancelRequested && !asked) {
      // Output of one of several running calls says nothing new of what the turn does: the call shown stays, or two
      // printing in turn would move the phase, and announce the session, with every chunk (see `lag`).
      const shown = run.activity.phase === 'tool' ? run.runningTool : undefined
      const another = progress && shown !== undefined && shown !== state && streaming(shown)
      if (state.status === 'in_progress' && !state.coalescedSubagent) {
        if (!another) {
          run.runningTool = state
          this.phase(run, 'tool', toolLabel(state))
        }
      } else if ((state.status === 'completed' || state.status === 'failed') && !(state.coalescedSubagent && run.awaitingSubagents)) {
        this.working(run)
      }
    }
    // Still running, still the turn's phase, nobody asked: the row is current, the notice waits.
    if (progress && row && !subCall && !denial && !asked && streaming(state) && run?.activity === activity) {
      this.lag(task, !isDeepStrictEqual(replaced, row))
      return
    }
    // Recorded and announced now, with any output that was waiting.
    this.dropLag(task.summary.id)
    this.touch(task, 'soon', { staticUnchanged })
    this.mark(task.summary.id, { keepCaches: true })
    this.notify(task.summary.id)
  }

  /**
   * A tool call's references to other sessions (`session` content), named in its output for the subagents of `parent`
   * (the session itself when undefined) that it points at, and remembered as the call each of those was first tied to.
   */
  private sessionReferences(live: Live, task: AcpTask, parent: Child | undefined, fields: ToolFields): ToolFields {
    return namedSessionReferences(fields, sessionId => {
      const child = live.children.get(sessionId)
      if (!child || child.taskId !== task.summary.id) return undefined
      if (child.parent === parent) child.parentCallId ??= fields.toolCallId
      return child
    })
  }

  /**
   * Coalesces a parent session's (or subagent's) delegation, follow-up message or termination tool call into its
   * `Subagent` row. Returns false when a message/manage call names no tracked subagent, leaving it as a normal tool row.
   */
  private applySubagentCall(
    live: Live,
    task: AcpTask,
    run: Run | undefined,
    parent: Child | undefined,
    fields: ToolFields,
    action: SubagentCallAction,
  ): boolean {
    const wave = run?.wakeupWave ?? 0
    const childrenOfParent = () =>
      [...new Set(live.children.values())].filter(item => item.taskId === task.summary.id && item.parent === parent)

    if (action.kind === 'spawn') {
      const ownerSessionId = parent ? parent.acpSessionId : task.acp.acpSessionId
      const expectedSessionId =
        action.childSessionId
        ?? (action.childSessionSuffix && ownerSessionId ? `${ownerSessionId}${action.childSessionSuffix}` : undefined)
        ?? (ownerSessionId && live.wire.childStreamId?.(ownerSessionId, fields.toolCallId))
      const existing =
        childrenOfParent().find(item => item.parentCallId === fields.toolCallId)
        ?? (expectedSessionId ? live.children.get(expectedSessionId) : undefined)
        ?? (action.childSessionId ? childrenOfParent().find(item => item.nativeSessionId === action.childSessionId) : undefined)

      if (existing && action.childSessionId && existing.nativeSessionId !== action.childSessionId) {
        existing.nativeSessionId = action.childSessionId
        live.children.set(action.childSessionId, existing)
        if (existing.acpSessionId.startsWith('call:') && existing.tools.size === 0) {
          existing.acpSessionId = action.childSessionId
        }
      }
      const sessionId = existing?.acpSessionId ?? expectedSessionId ?? `call:${task.acp.turnSeq}:${fields.toolCallId}`
      const existingRow = existing ? this.childRow(task, existing) : undefined
      const streamedAlready = existingRow?.subagent?.observability === 'streamed'
      const cancelled = action.status === 'failed' && this.runs.get(task.summary.id)?.cancelRequested === true
      const mappedState: SubagentUpdate['state'] =
        action.status === 'done'
          ? { state: 'idle', stopReason: 'end_turn' }
          : action.status === 'failed'
            ? cancelled
              ? { state: 'idle', stopReason: 'cancelled' }
              : { state: 'idle', ...(action.error ? { error: { message: action.error } } : { error: 'failed' }) }
            : action.status === 'running'
                && !(streamedAlready && (existingRow?.subagent?.status === 'waiting' || existingRow?.subagent?.status === 'cancelled'))
              ? { state: 'running' }
              : undefined

      this.announceChild(
        live,
        task,
        run,
        parent,
        {
          sessionId,
          // Keep a title already streamed from the child session itself (`projectedChild` / `subagent_update`).
          ...(action.title !== undefined && (!streamedAlready || !existingRow?.subagent?.title) ? { title: action.title } : {}),
          ...(action.role !== undefined ? { role: action.role } : {}),
          ...(action.model !== undefined ? { model: action.model } : {}),
          ...(action.workspaceMode !== undefined ? { workspaceMode: action.workspaceMode } : {}),
          observability: 'envelope',
          ...(action.async ? { async: true } : {}),
          ...(action.description !== undefined ? { description: action.description } : {}),
          ...(action.prompt !== undefined ? { prompt: action.prompt } : {}),
          ...(action.continuationOf !== undefined ? { continuationOf: action.continuationOf } : {}),
          ...(action.result !== undefined ? { result: action.result } : {}),
          ...(action.error !== undefined ? { error: action.error } : {}),
          ...(mappedState ? { state: mappedState } : {}),
        },
        {
          parentCallId: fields.toolCallId,
          ...(action.childSessionSuffix ? { expectedChildSuffix: action.childSessionSuffix } : {}),
          ...(action.childSessionId ? { nativeSessionId: action.childSessionId } : {}),
          ...(action.async ? { async: true, spawnWave: wave } : {}),
        },
      )
      if (action.async && action.status === 'running' && run && !run.reactivePhase) {
        run.subagentLastParentAt = this.clock()
        if (run.awaitingSubagents !== undefined) run.awaitingSubagents = this.activeAsyncChildren(task, live).length || undefined
        this.startInPromptSubagentPoll(run, live)
      }
      return true
    }

    if (action.kind === 'message') {
      const target = childrenOfParent().find(
        item => item.nativeSessionId === action.targetId || item.acpSessionId.toLowerCase() === action.targetId,
      )
      if (!target || !this.childRow(task, target)?.subagent) return false
      const row = this.editableChildRow(task, target)!
      target.textStep = undefined
      upsertStep(row, {
        id: `followup:${task.acp.turnSeq}:${fields.toolCallId}`,
        role: 'user',
        text: clip(this.redact(action.prompt), 8_000),
        ...(action.failed ? { state: 'failed' as const } : {}),
        createdAt: this.now(),
      })
      if (!action.failed) {
        target.async = true
        target.spawnWave = wave
        delete target.ended
        const subagent = editableSubagent(row)
        delete subagent.result
        delete subagent.error
        patchSubagent(row, { sessionId: target.acpSessionId, async: true, state: { state: 'running' } }, this.redact, this.now())
        target.status = 'running'
        if (run && !run.reactivePhase) {
          run.subagentLastParentAt = this.clock()
          if (run.awaitingSubagents !== undefined) run.awaitingSubagents = this.activeAsyncChildren(task, live).length || undefined
          this.startInPromptSubagentPoll(run, live)
        }
      }
      return true
    }

    const targets =
      action.action === 'kill_all'
        ? childrenOfParent()
        : (action.targetIds ?? []).flatMap(id =>
            childrenOfParent().filter(item => item.nativeSessionId === id || item.acpSessionId.toLowerCase() === id),
          )
    if (!targets.length) return false
    for (const target of targets) {
      if (!action.settled) {
        target.stopping = true
        continue
      }
      const row = this.editableChildRow(task, target)
      delete target.stopping
      target.ended = true
      target.status = 'cancelled'
      if (row)
        patchSubagent(row, { sessionId: target.acpSessionId, state: { state: 'idle', stopReason: 'cancelled' } }, this.redact, this.now())
    }
    if (action.settled && run && !run.reactivePhase && run.awaitingSubagents && !this.activeAsyncChildren(task, live).length) {
      delete run.awaitingSubagents
      if (run.activity.phase === 'tool' && run.activity.toolName === 'subagent' && !this.hasOpenInteraction(run)) {
        this.working(run)
      }
    }
    return true
  }

  /**
   * Marks and records a call no person was asked about while the session's mode leaves decisions to the harness's own
   * model: each review the harness reports, with its verdict, each call its model denied, or, for a harness that reports
   * no verdicts, each call that ran in such a mode with no ask. One audit row per call, once it settled. A call the
   * harness says it refused itself is marked so in any mode; only its model's refusals in such a mode are recorded.
   */
  private judge(task: AcpTask, state: ToolState, toolCallId: string, denial?: ToolDenial): void {
    const by = this.agent.name
    // A call a person was asked about is theirs, and one that started ran: what the harness says after either is no
    // refusal of its own.
    if (denial && !state.blocked && state.awaiting === 0 && !state.decision && state.startedAt === undefined)
      // Its reason may quote the command it refused, with a key expanded into it.
      state.blocked = { by, source: denial.source, ...(denial.reason ? { reason: clip(this.redact(denial.reason), 1000) } : {}) }
    if (state.judged?.recorded) return
    const prefix = this.profile?.reviewCallPrefix
    const settled = state.status === 'completed' || state.status === 'failed'
    if (prefix !== undefined && toolCallId.startsWith(prefix)) {
      const verdict = reviewVerdict(state)
      state.judged = { by, outcome: verdict === 'approved' || verdict === 'denied' ? verdict : 'none' }
      if (settled) this.recordJudgement(task, state, verdict ?? 'unknown', 'agent-report')
      return
    }
    if (prefix !== undefined || state.judged || state.awaiting > 0 || state.decision) return
    if (state.blocked) {
      if (state.blocked.source !== 'model' || this.modeTier(task)?.tier !== 'model') return
      state.judged = { by, outcome: 'denied' }
      this.recordJudgement(task, state, 'denied', 'agent-report')
      return
    }
    const ran = state.status === 'completed' || (state.status === 'failed' && state.startedAt !== undefined)
    if (!ran || this.modeTier(task)?.tier !== 'model') return
    state.judged = { by, outcome: 'unasked' }
    this.recordJudgement(task, state, 'ran-unasked', 'no-ask-seen')
  }

  /** The tier of the mode the session is in now, when Latch knows it. */
  private modeTier(task: AcpTask) {
    const mode = this.modeOption(task)?.currentValue ?? this.expectedMode(task)
    return mode === undefined ? undefined : this.profile?.modeTiers?.[mode]
  }

  /** The record of one judged call. The turn stops when it cannot be written: such a call never goes unrecorded. */
  private recordJudgement(
    task: AcpTask,
    state: ToolState,
    outcome: Extract<HarnessSecurityEvent, { type: 'tool-judged' }>['outcome'],
    source: 'agent-report' | 'no-ask-seen',
  ): void {
    state.judged = { ...state.judged!, recorded: true }
    const taskId = task.summary.id
    const event: HarnessSecurityEvent = {
      type: 'tool-judged',
      sessionId: taskId,
      callHash: sha256Hex(state.id),
      modeHash: sha256Hex(this.modeOption(task)?.currentValue ?? this.expectedMode(task) ?? ''),
      kind: toolKind(state.kind) ?? 'other',
      outcome,
      source,
    }
    let written: void | Promise<void>
    try {
      written = this.options.securityEvent?.(event)
    } catch (error) {
      written = Promise.reject(error)
    }
    void Promise.resolve(written).catch(() => {
      this.unrecorded(taskId)
    })
  }

  private unrecorded(taskId: string): void {
    const task = this.state.tasks[taskId]
    if (!task) return
    const note = `Latch 没能记下一次由 ${this.agent.name} 的模型代你决定的调用，已取消本轮。`
    const run = this.runs.get(taskId)
    if (run && !run.cancelRequested) {
      run.notes.push(note)
      this.requestCancel(run, true)
    } else if (!run) {
      task.messages.push({ id: randomUUID(), role: 'system', text: note, state: 'failed', createdAt: this.now() })
      this.touch(task)
      this.mark(task.summary.id)
    }
    this.notify(taskId)
  }

  /**
   * A subagent the agent announced, or a later report about it: its row is placed where the announcement arrived, in the
   * session's own messages or, for a subagent's own subagent, among that subagent's steps.
   */
  private announceChild(
    live: Live,
    task: AcpTask,
    run: Run | undefined,
    parent: Child | undefined,
    update: SubagentUpdate,
    meta?: Pick<Child, 'parentCallId' | 'expectedChildSuffix' | 'nativeSessionId' | 'async' | 'spawnWave'>,
  ): void {
    const codexRoot = this.selection.profile?.wire === 'codex' ? task.acp.acpSessionId : undefined
    const evidence = update.team
    if (evidence && (evidence.rootThreadId !== codexRoot || live.sessions.get(evidence.rootThreadId) !== task.summary.id)) return
    // A call or approval can arrive before its delegation. The same native thread keeps the same Latch row.
    const memberId = codexRoot ? sha256Hex(JSON.stringify([task.summary.id, codexRoot, update.sessionId])) : undefined
    const rowId = memberId ? `subagent:${memberId}` : undefined
    // Keep the true parent for routing, even when a deep delegation is displayed at the top level.
    const holder = parent && parent.depth < MAX_DEPTH ? this.childRow(task, parent) : undefined
    const siblings = holder?.subagent?.steps ?? task.messages
    let child = live.children.get(update.sessionId)
    const existingRow = memberId
      ? child
        ? this.childRow(task, child)
        : siblings.find(item => item.id === rowId || item.subagent?.team?.memberId === memberId)
      : undefined
    if (evidence && !existingRow && !evidence.parentTurnId && (!evidence.childTurnId || evidence.recovered)) return
    if (
      evidence?.recovered
      && (!memberId
        || !evidence.childTurnId
        || task.acp.codexMemberTurns?.[memberId] !== codexMemberTurnHash(memberId, evidence.childTurnId))
    )
      return
    if (!child && !codexRoot && !meta?.parentCallId && !update.sessionId.startsWith('call:')) {
      // Match an open parent delegation row (`call:<seq>:<toolCallId>`) whose native child session ID was not yet reported.
      const pending = [...new Set(live.children.values())].filter(
        item =>
          item.taskId === task.summary.id
          && item.parent === parent
          && !item.ended
          && !item.nativeSessionId
          && item.acpSessionId.startsWith('call:'),
      )
      const incomingTitle = update.title ? subagentTitle(update.title, this.redact) : undefined
      const matched =
        pending.find(item => item.expectedChildSuffix && update.sessionId.endsWith(item.expectedChildSuffix))
        ?? (incomingTitle ? pending.find(item => item.title === incomingTitle) : undefined)
        ?? pending[0]
      if (matched) {
        child = matched
        child.nativeSessionId = update.sessionId
        if (child.tools.size === 0) child.acpSessionId = update.sessionId
        live.children.set(update.sessionId, child)
      }
    }
    if (child) {
      // A session is never re-parented, and one Latch already serves is no subagent.
      if (child.parent !== parent || child.taskId !== task.summary.id) return
      delete child.ended
      if (meta?.parentCallId) child.parentCallId = meta.parentCallId
      if (meta?.expectedChildSuffix) child.expectedChildSuffix = meta.expectedChildSuffix
      if (meta?.nativeSessionId) child.nativeSessionId = meta.nativeSessionId
      if (meta?.async || update.async) child.async = true
      if (meta?.spawnWave !== undefined) child.spawnWave = meta.spawnWave
      if (update.capabilities !== undefined) child.cancellable = !!update.capabilities?.cancel
      if (child.stopping && (update.state?.state === 'idle' || update.state?.state === 'unknown'))
        this.childStopped(task, child, update.state.state === 'idle')
      const shown = this.editableChildRow(task, child)
      if (shown) {
        if (evidence?.recovered && shown.subagent?.status && shown.subagent.status !== 'unknown') delete update.state
        const effectiveUpdate = update.observability === undefined ? { ...update, observability: 'streamed' as const } : update
        patchSubagent(shown, effectiveUpdate, this.redact, this.now())
        this.addTeamEvidence(shown, evidence, memberId, task, run)
        child.title = shown.subagent!.title
        const nextStatus = shown.subagent!.status
        if (nextStatus) {
          child.status = nextStatus
          if (nextStatus === 'done' || nextStatus === 'failed' || nextStatus === 'cancelled') child.ended = true
        }
        return
      }
    } else {
      if (live.sessions.has(update.sessionId) || update.sessionId === parent?.acpSessionId) return
      child = {
        acpSessionId: update.sessionId,
        taskId: task.summary.id,
        title: subagentTitle(update.title, this.redact),
        depth: (parent?.depth ?? 0) + 1,
        tools: new Map(),
        loose: new Map(),
        ...(existingRow ? { messageId: existingRow.id } : {}),
        ...(parent ? { parent } : {}),
        ...(update.capabilities?.cancel ? { cancellable: true } : {}),
        ...(meta?.parentCallId ? { parentCallId: meta.parentCallId } : {}),
        ...(meta?.expectedChildSuffix ? { expectedChildSuffix: meta.expectedChildSuffix } : {}),
        ...(meta?.nativeSessionId ? { nativeSessionId: meta.nativeSessionId } : {}),
        ...(meta?.async || update.async ? { async: true } : {}),
        ...(meta?.spawnWave !== undefined ? { spawnWave: meta.spawnWave } : {}),
      }
      live.children.set(update.sessionId, child)
    }
    if (existingRow) {
      const row = this.editableChildRow(task, child)!
      if (evidence?.recovered && row.subagent?.status && row.subagent.status !== 'unknown') delete update.state
      patchSubagent(row, update, this.redact, this.now())
      this.addTeamEvidence(row, evidence, memberId, task, run)
      const nextStatus = row.subagent?.status
      if (nextStatus) {
        child.status = nextStatus
        if (nextStatus === 'done' || nextStatus === 'failed' || nextStatus === 'cancelled') child.ended = true
      }
      return
    }
    const row = subagentRow(rowId ?? `subagent:${randomUUID()}`, update, this.redact, this.now(), child)
    this.addTeamEvidence(row, evidence, memberId, task, run)
    child.title = row.subagent!.title
    if (row.subagent!.status) {
      child.status = row.subagent!.status
      if (child.status === 'done' || child.status === 'failed' || child.status === 'cancelled') child.ended = true
    } else delete child.status
    child.rowIndex = siblings.length
    child.messageId = row.id
    if (holder) {
      parent!.textStep = undefined
      upsertStep(this.editableChildRow(task, parent!)!, row)
    } else {
      if (run?.segment) this.settleSegment(run, task, 'completed')
      task.messages.push(row)
    }
    if (run) this.recordOutput(run)
  }

  private addTeamEvidence(
    row: RowDraft,
    evidence: SubagentUpdate['team'],
    memberId: string | undefined,
    task: AcpTask,
    run: Run | undefined,
  ): void {
    if (!row.subagent || !evidence || !memberId) return
    const subagent = editableSubagent(row)
    if (!subagent.team && evidence.parentTurnId)
      subagent.team = {
        id: sha256Hex(JSON.stringify([task.summary.id, evidence.rootThreadId, evidence.parentTurnId])),
        memberId,
        ...(run?.userMessageId ? { userMessageId: run.userMessageId } : {}),
      }
    if (!evidence.childTurnId) return
    if (!subagent.team) {
      const report = evidence.result ?? evidence.failure
      if (report)
        upsertStep(row, {
          id: `result:${codexMemberTurnHash(memberId, evidence.childTurnId)}`,
          role: 'assistant',
          text: clip(this.redact(report), 16_000),
          state: evidence.failure ? 'failed' : 'completed',
        })
      return
    }
    const team = { ...subagent.team }
    subagent.team = team
    const turns = (task.acp.codexMemberTurns ??= {})
    const work = codexMemberTurnHash(memberId, evidence.childTurnId)
    if (!evidence.recovered && turns[memberId] !== work) {
      turns[memberId] = work
      delete team.result
      delete team.failure
      delete subagent.result
      delete subagent.error
    }
    if (evidence.result && (!evidence.recovered || team.result === undefined)) {
      const clipped = truncateUnits(this.redact(evidence.result), 16_000)
      team.result = clipped
      subagent.result = clipped
    }
    if (evidence.failure && (!evidence.recovered || team.failure === undefined)) {
      const clipped = truncateUnits(this.redact(evidence.failure), 2_000)
      team.failure = clipped
      subagent.error = clipped
    }
  }

  /**
   * A subagent whose work arrives on the session's own session, marked as its (`readProjectedChild`): announced when first
   * seen, as working when that is during a turn, since it sends work. One whose parent never reported is shown where the
   * session's own subagents are.
   */
  private projectedChild(live: Live, task: AcpTask, acpSessionId: string, ref: ProjectedChild): Child | undefined {
    const candidate = this.runs.get(task.summary.id)
    const run = candidate?.sent && candidate.live === live ? candidate : undefined
    const known = live.children.get(ref.sessionId)
    if (known) {
      if (known.taskId !== task.summary.id) return undefined
      if (ref.title !== undefined && subagentTitle(ref.title, this.redact) !== known.title)
        this.announceChild(live, task, run, known.parent, { sessionId: ref.sessionId, title: ref.title })
      return known
    }
    const parent = ref.parentSessionId === acpSessionId ? undefined : live.children.get(ref.parentSessionId)
    if (parent && parent.taskId !== task.summary.id) return undefined
    this.announceChild(live, task, run, parent, {
      sessionId: ref.sessionId,
      ...(ref.title !== undefined ? { title: ref.title } : {}),
      ...(run ? { state: { state: 'running' } } : {}),
    })
    return live.children.get(ref.sessionId)
  }

  /**
   * How a subagent the session started ended, as the session's own call reports it. A call that failed while the person
   * stopped the turn failed because of the stop.
   */
  private endChild(live: Live, task: AcpTask, run: Run | undefined, ended: { sessionId: string; outcome: 'done' | 'failed' }): void {
    const child = live.children.get(ended.sessionId)
    if (!child || child.parent || child.taskId !== task.summary.id) return
    const cancelled = ended.outcome === 'failed' && this.runs.get(task.summary.id)?.cancelRequested === true
    this.announceChild(live, task, run, undefined, {
      sessionId: ended.sessionId,
      state:
        ended.outcome === 'done'
          ? { state: 'idle', stopReason: 'end_turn' }
          : cancelled
            ? { state: 'idle', stopReason: 'cancelled' }
            : { state: 'idle', error: 'failed' },
    })
  }

  /**
   * A subagent that was sent a stop said it is no longer working, or that it cannot tell: the stop is over. When it went
   * idle, the calls it left unfinished are settled as a stopped turn's are; a report it sends later still wins.
   */
  private childStopped(task: AcpTask, child: Child, idle = true): void {
    delete child.stopping
    if (!idle) return
    const at = this.now()
    const row = this.editableChildRow(task, child)
    for (const state of child.tools.values()) if (!state.awaiting && settleTool(state, at) && row) upsertStep(row, toolMessage(state))
    for (const state of child.loose.values()) if (!state.awaiting) settleTool(state, at)
  }

  /**
   * A subagent's own mode, when its harness reports one: wider than the session's is the session widening, since the
   * subagent works for it, and is handled as the session's own widening is.
   */
  private childMode(task: AcpTask, child: Child, value: string): void {
    const taskId = task.summary.id
    if (task.acp.drift || this.quiet.has(taskId)) return
    const expected = this.expectedMode(task) ?? this.modeOption(task)?.currentValue
    const changes = this.changes.get(taskId)
    const allowed = changes?.size ? [expected, ...[...changes].flatMap(change => change.allowed)] : [expected]
    if (allowed.some(mode => ['neutral', 'stricter'].includes(classifyMode(this.profile, mode, value)))) return
    this.drift(task, expected, value, child.title)
  }

  /**
   * In 只看不改, the session's own agent changes nothing; a subagent asking for anything but a look is asking for more
   * than the session has. A mode switch is judged by the mode it switches to (`childOffer`).
   */
  private childBlockedByPlan(task: AcpTask, kind: string | undefined): boolean {
    const expected = this.expectedMode(task)
    if (expected === undefined || this.profile?.modeTiers?.[expected]?.tier !== 'plan') return false
    return kind !== 'switch_mode' && !LOOKING_KINDS.has(kind ?? '')
  }

  /**
   * What a subagent's request may offer the person: never more than the session's own mode. Latch cannot set or read a
   * subagent's mode, so an answer that would switch it is offered only when the profile names the mode it switches to
   * and that mode is not wider than the session's.
   */
  private childOffer(task: AcpTask, kind: string | undefined, visible: PermissionOption[]): PermissionOption[] {
    const blocked = this.childBlockedByPlan(task, kind)
    const expected = this.expectedMode(task)
    return visible.filter(option => {
      if (option.kind !== 'allow_once') return true
      if (blocked) return false
      const mode = this.profile?.modeAnswers?.find(
        entry => entry.optionId === option.optionId && (entry.toolKind === undefined || entry.toolKind === kind),
      )?.mode
      if (mode !== undefined) return classifyMode(this.profile, expected, mode) !== 'wider'
      return kind !== 'switch_mode'
    })
  }

  private childRow(task: AcpTask, child: Child): StoredRow | undefined {
    if (!child.messageId) return undefined
    const rows = child.parent && child.depth <= MAX_DEPTH ? this.childRow(task, child.parent)?.subagent?.steps : task.messages
    if (!rows) return undefined
    const cached = child.rowIndex === undefined ? undefined : rows[child.rowIndex]
    if (cached?.id === child.messageId) return cached
    child.rowIndex = rows.findLastIndex(item => item.id === child.messageId)
    return rows[child.rowIndex]
  }

  /** `childRow` to edit now: a nested row is copied with the rows that hold it, and the steps beside it stay the same objects. */
  private editableChildRow(task: AcpTask, child: Child): RowDraft | undefined {
    if (!this.childRow(task, child)) return undefined
    const holder = child.parent && child.depth <= MAX_DEPTH ? this.editableChildRow(task, child.parent)! : undefined
    return editableRow(holder ? editableSteps(holder) : task.messages, child.rowIndex!)
  }

  /** Top-level index in `task.messages` containing `child`'s subagent tree, or undefined if not resolved. */
  private topChildIndex(task: AcpTask, child: Child): number | undefined {
    let top = child
    while (top.parent && top.depth <= MAX_DEPTH) top = top.parent
    const row = this.childRow(task, top)
    return row && top.rowIndex !== undefined && task.messages[top.rowIndex] === row ? top.rowIndex : undefined
  }

  /** What a subagent reports on its own session: its reply, its calls and its own subagents. Its reasoning is not kept. */
  private onChildUpdate(live: Live, child: Child, raw: { sessionUpdate: string }): void {
    const task = this.state.tasks[child.taskId]
    if (!task) return
    const row = this.editableChildRow(task, child)
    // Masked as the session's own updates are (`onUpdate`): a subagent may echo a Latch MCP server's secret too.
    const update = maskKnownSecretsIn(this.selection.profile?.normalizeUpdate?.(raw) ?? raw)
    const candidate = this.runs.get(child.taskId)
    const run = candidate?.sent && candidate.live === live ? candidate : undefined
    if (run) run.lastEventAt = this.clock()
    // Nothing is stopping the turn or this subagent: more of what it is already writing or printing may wait for `lag`.
    // Background subagents after their parent turn ended also coalesce routine steps so long bursts stay bounded.
    const backgroundBatch = !run && !live.wire.stopping && !child.stopping && (child.async === true || row?.subagent?.async === true)
    const batching = (this.batchable(run) || (!run && !live.wire.stopping)) && !child.stopping
    /** Set when only routine output came: whether it changed anything. */
    let progress: boolean | undefined
    /** True when the update carries a lifecycle transition or security/approval change that must persist at once. */
    let urgentWrite = false
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const parsed = chunkUpdate.safeParse(update)
        const piece = parsed.success && parsed.data.content.type === 'text' ? (parsed.data.content.text ?? '') : ''
        if (!piece || !row) return
        // A new text step is announced at once during an active turn; continued text and background bursts wait.
        if (backgroundBatch || (batching && child.textStep !== undefined && row.subagent?.steps.at(-1)?.id === child.textStep))
          progress = true
        if (row.subagent) editableSubagent(row).observability = 'streamed'
        childText(child, row, piece, this.now())
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        const parsed = toolFields.safeParse(update)
        if (!parsed.success) return
        const own = this.sessionReferences(live, task, child, reportedToolFields(parsed.data, this.selection.profile?.wire))
        const denial = this.selection.profile?.readDenial?.(update)
        const nestedCall = !denial ? this.selection.profile?.readSubagentCall?.(own, update) : undefined
        if (nestedCall && this.applySubagentCall(live, task, run, child, own, nestedCall)) {
          urgentWrite = true
          break
        }
        const prior =
          batching && !denial && !nestedCall && !child.loose.has(own.toolCallId) && outputOnly(own, update)
            ? child.tools.get(own.toolCallId)
            : undefined
        const shown = row && prior && streaming(prior) ? findStep(row, prior.id) : undefined
        const state = childCall(child, row, own, this.now())
        // Latch knows no mode of a subagent's own, so its calls are judged by the mode of the session that started it.
        this.judge(task, state, parsed.data.toolCallId, denial)
        if (!row) return
        const next = toolMessage(state)
        upsertStep(row, next)
        const attention = Boolean(denial) || state.awaiting > 0 || Boolean(state.blocked) || state.judged?.outcome === 'denied'
        if (attention) urgentWrite = true
        else if (backgroundBatch) progress = true
        else if (shown && state === prior && streaming(state)) progress = !isDeepStrictEqual(shown, next)
        break
      }
      case 'subagent_update': {
        const parsed = subagentUpdate.safeParse(update)
        if (!parsed.success) return
        this.announceChild(live, task, run, child, parsed.data)
        if (!run) this.scheduleIdle(child.taskId)
        urgentWrite = true
        break
      }
      case 'session_message':
      case 'session_message_chunk': {
        // A message between sessions, as this subagent's own transcript has it: on its row, never the session's own reply.
        if (!row?.subagent) return
        let patch: Parameters<typeof childMessage>[2] | undefined
        if (update.sessionUpdate === 'session_message') patch = sessionMessage.safeParse(update).data
        else {
          const chunk = sessionMessageChunk.safeParse(update).data
          const piece = chunk && blockText(chunk.content)
          if (chunk && piece) patch = { messageId: chunk.messageId, piece }
        }
        const parties = {
          parent: (id: string) => (child.parent ? live.children.get(id) === child.parent : live.sessions.get(id) === child.taskId),
          own: (id: string) => live.children.get(id)?.parent === child,
          title: (id: string) => {
            const other = live.children.get(id)
            return other?.taskId === child.taskId ? other.title : undefined
          },
        }
        if (!patch || !childMessage(child, row, patch, parties, this.redact, this.now())) return
        if (backgroundBatch) progress = true
        break
      }
      case 'current_mode_update': {
        const parsed = modeUpdate.safeParse(update)
        if (parsed.success) this.childMode(task, child, parsed.data.currentModeId)
        return
      }
      case 'config_option_update': {
        const parsed = configUpdate.safeParse(update)
        const mode = parsed.success
          ? configFromOptions(parsed.data.configOptions, this.latchMarks(), this.hiddenConfig()).find(option => option.category === 'mode')
          : undefined
        if (mode) this.childMode(task, child, mode.currentValue)
        return
      }
      default:
        return
    }
    if (run) this.recordOutput(run)
    if (progress !== undefined) {
      this.lag(task, progress)
      return
    }
    this.dropLag(task.summary.id)
    if (urgentWrite) {
      this.touch(task, 'soon', { staticUnchanged: true })
      this.mark(task.summary.id, { keepCaches: true })
    } else {
      this.touch(task, 'progress', { staticUnchanged: true })
      this.markProgress(task.summary.id)
    }
    this.notify(task.summary.id)
  }

  private onPermission(live: Live, params: unknown, rpcId: RpcId): Promise<unknown> {
    const parsed = permissionRequest.safeParse(params)
    if (!parsed.success) {
      // A shape Latch cannot read would otherwise leave an agent waiting on a question nobody was shown.
      this.noteUnrecognized(live, 'session/request_permission', params)
      return Promise.reject(new RpcError(RPC.invalidParams, 'Invalid params'))
    }
    // A subagent asks on its own session, or on the session that started it marked as its; that session is where a
    // person answers.
    let child = live.sessions.has(parsed.data.sessionId) ? undefined : live.children.get(parsed.data.sessionId)
    const taskId = child?.taskId ?? live.sessions.get(parsed.data.sessionId)
    const task = taskId ? this.state.tasks[taskId] : undefined
    // The call asked about is stored and shown as its updates are (`onUpdate`): masked. The request's session and its
    // options are not, and neither is whose call it is: they say whom to answer and what to answer with.
    let toolCall = maskKnownSecretsIn(parsed.data.toolCall)
    let unresolved = false
    if (!child && task) {
      const asked: unknown = Reflect.get(params as object, 'toolCall')
      const projected = isObject(asked) ? this.selection.profile?.readProjectedChild?.(asked as Record<string, unknown>) : undefined
      const own = projected && !live.sessions.has(projected.child.sessionId) ? toolFields.safeParse(projected.value) : undefined
      if (projected && own?.success) {
        child = this.projectedChild(live, task, parsed.data.sessionId, projected.child)
        if (child) toolCall = maskKnownSecretsIn(own.data)
      }
      unresolved = !!projected && !child
    }
    const run = taskId ? this.runs.get(taskId) : undefined
    const filtered = filterPermissionOptions(this.profile, parsed.data.options)
    // Marked as a subagent's but no subagent of this session can be named: never asked as the session's own.
    if (task?.acp.drift || unresolved) return Promise.resolve(this.rejection(filtered.visible))
    // A subagent that goes on after its turn ended still asks: the person answers it as during a turn.
    const afterTurn = !!child && !run && this.lives.get(child.taskId) === live && !live.wire.stopping
    if (!taskId || !task || this.closed || (!afterTurn && (!run?.sent || run.live !== live || run.cancelRequested)))
      return Promise.resolve(CANCELLED_OUTCOME)
    // A subagent that was told to stop asks nothing more of the person, as a stopped turn does not.
    if (child?.stopping) return Promise.resolve(CANCELLED_OUTCOME)
    if (run) {
      run.lastEventAt = this.clock()
      if (run.segment) this.settleSegment(run, task, 'completed')
    }
    const row = child && this.editableChildRow(task, child)
    const now = this.now()
    toolCall = reportedToolFields(toolCall, this.selection.profile?.wire)
    const state = child ? childCall(child, row, toolCall, now) : this.toolState(task, toolCall.toolCallId)
    if (!child) mergeTool(state, toolCall, now)
    // A plan the harness asks to go on with is shown as a plan, answered with the harness's own options.
    const plan = this.selection.profile?.readPlan?.(toolCall, parsed.data.options)
    if (plan?.trim()) {
      state.plan = plan
      // A plan's allowing answer only from the profile's own list, never by kind: an option the list does not name, or
      // one that would leave the plan for a wider mode, is not offered at all.
      filtered.visible = filtered.visible.filter(option => option.kind !== 'allow_once' || this.planAnswer(option.optionId, state.kind))
    }
    const record = (item: Message) => {
      if (!child) this.upsert(task, item)
      else if (row) upsertStep(row, item)
    }
    const detail = toolDetail(state)
    const toolTitle = state.simulatorInput ? detail.title : state.title
    if (child && !filtered.autoReject) {
      const offered = this.childOffer(task, state.kind, filtered.visible)
      if (!offered.some(option => option.kind === 'allow_once')) {
        // Wider than the session's own mode: the person is not asked to let a subagent past it.
        record(toolMessage(state))
        task.messages.push({
          id: randomUUID(),
          role: 'system',
          text: `已拒绝：子 Agent「${child.title}」请求「${clip(this.redact(toolTitle || toolLabel(state)), 200)}」，${
            this.childBlockedByPlan(task, state.kind) ? '这个会话是「只看不改」' : '会把权限换得比这个会话宽，或换到 Latch 认不出的模式'
          }，Latch 没有交给你。`,
          createdAt: this.now(),
        })
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(taskId)
        this.securityEvent({ type: 'approval-auto-rejected', sessionId: taskId, reason: 'subagent-wider' })
        const reject = offered.find(option => option.kind === 'reject_once')
        return Promise.resolve(reject ? selected(reject.optionId) : CANCELLED_OUTCOME)
      }
      filtered.visible = offered
    }
    if (filtered.autoReject) {
      // Persistent or unknown choices only: nothing Latch could offer, so the request is refused at once.
      record(toolMessage(state))
      task.messages.push({
        id: randomUUID(),
        role: 'system',
        text: `已自动拒绝：${this.accountName(live.account)} 只提供会持久保存的选项或未知选项，Latch 不提供。`,
        createdAt: this.now(),
      })
      this.touch(task)
      this.mark(task.summary.id)
      this.notify(taskId)
      this.securityEvent({ type: 'approval-auto-rejected', sessionId: taskId, reason: filtered.autoReject.reason })
      return Promise.resolve(filtered.autoReject.optionId ? selected(filtered.autoReject.optionId) : CANCELLED_OUTCOME)
    }
    state.awaiting++
    const options = filtered.visible.map(option => ({
      id: option.optionId,
      label: clip(maskKnownSecrets(option.name), 200),
      kind: option.kind as ApprovalOptionKind,
    }))
    const approval: Approval = {
      id: randomUUID(),
      sessionId: taskId,
      toolName: toolLabel(state),
      // A subagent's call is no row of the session's own, so nothing links to it there.
      ...(child ? { subagent: row?.subagent?.title ?? child.title } : { toolCallId: state.id.slice('tool:'.length) }),
      reason: clip(toolTitle || `${this.accountName(live.account)} 请求执行一项操作`, 1000),
      ...(detail.input !== undefined ? { arguments: detail.input } : {}),
      requestedAt: this.now(),
      options: state.simulatorInput ? simulatorInputOptions(options) : options,
      tool: detail,
      ...(detail.plan ? { plan: detail.plan } : {}),
      // The harness asks on its own terms in a full-access session: a prompt, not a security boundary.
      risk: 'R2',
      advisory: true,
    }
    return new Promise((resolve, reject) => {
      const statusAfter = run ? undefined : this.statusAfterTurn(task)
      if (run) run.approvalsAsked = (run.approvalsAsked ?? 0) + 1
      this.permissions.set(approval.id, {
        approval,
        askedAt: this.clock(),
        live,
        rpcId,
        taskId,
        tool: state,
        options: parsed.data.options,
        visible: filtered.visible,
        claimed: false,
        answer: resolve,
        fail: reject,
        ...(child ? { child } : {}),
        ...(statusAfter ? { statusAfter } : {}),
      })
      record(toolMessage(state))
      task.summary.status = 'waiting-approval'
      if (run) {
        run.clock.openWait(approval.id)
        this.recordOutput(run)
        this.phase(run, 'approval', approval.toolName, run.clock.live().runWaitingSince)
      } else this.holdIdle(live)
      this.touch(task)
      this.mark(task.summary.id)
      this.notify(taskId)
    })
  }

  /**
   * `decision`: the record the ask leaves on its call; an agent that withdrew its own ask leaves none. A call the agent
   * asks about more than once keeps an allowance it was given: what it did after that was allowed, so a later
   * rejection must not make the call read as one that never ran.
   */
  private closePermission(permission: Permission, result: unknown, decision?: ToolDecision, processEnded = false): void {
    if (!this.permissions.delete(permission.approval.id)) return
    this.telemetry.approval(
      permission.taskId,
      toolKind(permission.tool.kind) ?? 'other',
      processEnded ? 'process-ended' : (decision?.outcome ?? 'withdrawn'),
      this.clock() - permission.askedAt,
    )
    permission.claimed = true
    permission.tool.awaiting = Math.max(0, permission.tool.awaiting - 1)
    if (decision && permission.tool.decision?.outcome !== 'allowed') {
      permission.tool.decision = decision
      if (decision.outcome === 'allowed') permission.tool.approvalId = permission.approval.id
    }
    if (permission.statusAfter && !this.runs.has(permission.taskId)) settleAskedTool(permission.tool, decision?.outcome === 'allowed')
    if (result instanceof Error) permission.fail(result)
    else permission.answer(result)
    const task = this.state.tasks[permission.taskId]
    this.runs.get(permission.taskId)?.clock.closeWait(permission.approval.id)
    if (task) {
      const row = permission.child ? this.editableChildRow(task, permission.child) : undefined
      if (row) upsertStep(row, toolMessage(permission.tool))
      else if (!permission.child) this.upsert(task, toolMessage(permission.tool))
      const run = this.runs.get(permission.taskId)
      if (!this.openApprovals(permission.taskId).length && !(run && this.waitingForAnswer(run))) {
        if (task.summary.status === 'waiting-approval') task.summary.status = run ? 'running' : (permission.statusAfter ?? 'idle')
        if (run && !run.cancelRequested) this.working(run)
        if (!run) this.scheduleIdle(permission.taskId)
      }
      this.touch(task)
      this.mark(task.summary.id)
    }
    this.notify(permission.taskId)
  }

  /** What a session that is waiting only on requests that came after its turn returns to once they are answered. */
  private statusAfterTurn(task: AcpTask): TaskStatus {
    if (task.summary.status !== 'waiting-approval') return task.summary.status
    for (const permission of this.permissions.values())
      if (permission.taskId === task.summary.id && permission.statusAfter) return permission.statusAfter
    return 'idle'
  }

  private readCommands(live: Live, reported: unknown): SessionCommand[] | undefined {
    if (this.closed || this.lives.get(live.key) !== live || live.wire.stopping || !Array.isArray(reported)) return undefined
    const modeCommands = this.selection.profile?.modeCommands ?? []
    const commands: SessionCommand[] = []
    const seen = new Set<string>()
    // Allow room for hidden commands while bounding the work an oversized ACP report can cause.
    for (const candidate of reported.slice(0, SESSION_COMMAND_LIMIT * 2)) {
      const parsed = availableCommand.safeParse(candidate)
      if (!parsed.success || seen.has(parsed.data.name)) continue
      const command = parsed.data
      seen.add(command.name)
      if (modeCommands.includes(command.name) || this.redact(command.name) !== command.name) continue
      const description = command.description ? truncateUnits(this.redact(command.description), 1000) : ''
      const inputHint = command.input?.hint ? truncateUnits(this.redact(command.input.hint), 500) : ''
      commands.push({
        name: command.name,
        ...(description ? { description } : {}),
        ...(inputHint ? { inputHint } : {}),
        ...(live.wire.idleCommands?.has(command.name) ? { idleOnly: true as const } : {}),
      })
      if (commands.length === SESSION_COMMAND_LIMIT) break
    }
    // A wholly malformed report says nothing. An actual empty list withdraws old commands.
    return reported.length > 0 && !seen.size ? undefined : commands
  }

  private readSkillsUpdate(
    live: Live,
    update: Record<string, unknown>,
  ): { skills?: SessionSkill[]; skillsTruncated?: true; plugins?: HarnessPluginReport } | undefined {
    if (this.closed || this.lives.get(live.key) !== live || live.wire.stopping) return undefined
    const reported = readSessionSkills(update.skills)
    const visible = reported?.flatMap(skill => {
      if (this.redact(skill.name) !== skill.name || this.redact(skill.invocation) !== skill.invocation) return []
      return [
        { ...skill, ...(skill.description === undefined ? {} : { description: truncateUnits(this.redact(skill.description), 1000) }) },
      ]
    })
    const bounded = visible ? boundSessionSkills(visible) : undefined
    const skills = bounded?.skills
    const skillsTruncated =
      skills && (update.skillsTruncated === true || bounded?.skillsTruncated || reported?.length !== skills.length)
        ? (true as const)
        : undefined
    const plugins = this.selection.profile?.wire === 'pi' ? readHarnessPluginReport(update.plugins) : undefined
    return {
      ...(skills !== undefined ? { skills } : {}),
      ...(skillsTruncated ? { skillsTruncated } : {}),
      ...(plugins ? { plugins } : {}),
    }
  }

  private applySkillsUpdate(
    live: Live,
    task: AcpTask,
    parsed: { skills?: SessionSkill[]; skillsTruncated?: true; plugins?: HarnessPluginReport },
  ): void {
    if (parsed.skills === undefined) delete task.skills
    else task.skills = parsed.skills
    if (parsed.skillsTruncated) task.skillsTruncated = true
    else delete task.skillsTruncated
    if (this.selection.profile?.wire === 'pi' && live.commandCache) {
      if (parsed.plugins) live.commandCache.plugins = parsed.plugins
      else delete live.commandCache.plugins
    }
  }

  private noteCommandCatalogue(live: Live, task: AcpTask): Promise<void> | undefined {
    const cache = live.commandCache
    const context = task.acp.commandContext
    if (!cache || !context || !task.commands) return
    const ordinal = ++cache.ordinal
    const order = this.commandCache.nextOrder()
    const reportOrder = this.extensionReports.nextOrder()
    const commands = structuredClone(task.commands)
    const skills = task.skills ? structuredClone(task.skills) : undefined
    const skillsTruncated = skills && task.skillsTruncated
    const plugins = cache.plugins
    const reportedAt = this.now()
    return (async () => {
      const ready = this.pendingReportSources.get(task.summary.id)
      if (ready) await ready
      const launch = await this.assertLaunch(task.acp.cwd, cache.confirmed)
      const directory = await commandDirectory(task.acp.cwd)
      await this.assertLaunch(task.acp.cwd, cache.confirmed)
      const currentDirectory = await commandDirectory(task.acp.cwd)
      if (
        this.closed
        || this.lives.get(live.key) !== live
        || live.wire.stopping
        || cache.ordinal !== ordinal
        || this.state.tasks[task.summary.id] !== task
        || directory !== cache.directory
        || currentDirectory !== directory
        || this.definitionNow(true) !== launch.definitionHash
      )
        return
      const record: CommandCacheEntry = {
        scope: commandScope(cache.directory, context.workspaceId),
        launchHash: launch.hash,
        definitionHash: launch.definitionHash,
        sourceSessionId: task.summary.id,
        reportedAt,
        order,
        commands,
        ...(skills ? { skills } : {}),
        ...(skillsTruncated ? { skillsTruncated: true } : {}),
      }
      this.commandCache.remember(record)
      const project = this.options.extensionReportProject?.(task.summary.id)
      if (project !== undefined) {
        let reportedPlugins = plugins
        const pluginCommand = this.selection.profile?.pluginCommand
        if (!reportedPlugins && pluginCommand) {
          const result = await runPresetProgram(this.agent, pluginCommand.args, {
            timeoutMs: pluginCommand.timeoutMs,
            maxOutput: 256 * 1024,
            cwd: task.acp.cwd,
            ...(pluginCommand.env ? { env: pluginCommand.env } : {}),
            signal: this.lifetime.signal,
          })
          if (result?.code === 0) reportedPlugins = pluginCommand.read(result.stdout)
          if (
            this.closed
            || this.lives.get(live.key) !== live
            || live.wire.stopping
            || cache.ordinal !== ordinal
            || this.state.tasks[task.summary.id] !== task
            || (await commandDirectory(task.acp.cwd)) !== directory
            || this.definitionNow(true) !== launch.definitionHash
          )
            return
          if (reportedPlugins) cache.plugins = reportedPlugins
        }
        this.extensionReports.retainDefinition(launch.definitionHash)
        this.extensionReports.remember({
          ...record,
          scope: commandScope(cache.directory, project),
          order: reportOrder,
          ...(reportedPlugins ? { plugins: reportedPlugins } : {}),
        })
      }
    })()
      .catch(() => {
        /* A suggestion cannot make a real turn fail, or revive a changed launch. */
      })
      .finally(() => {
        if (this.closed || this.lives.get(live.key) !== live || cache.ordinal !== ordinal || this.state.tasks[task.summary.id] !== task)
          return
        // Publish after the asynchronous cache check: a draft must read the new entry, or the verified miss.
        task.summary.commandsVersion = randomUUID()
        this.mark(task.summary.id)
        this.notify(task.summary.id)
      })
  }

  /** What a new session of this definition offered, for drafts; the definition it ran is the one it is kept under. */
  private noteStartCatalogue(task: AcpTask, options: SessionConfigOption[], result?: unknown): void {
    const definitionHash = task.acp.definitionHash ?? task.acp.launchHash
    if (!definitionHash || !task.acp.launchHash) return
    this.state.catalogue = this.withWirePerModel(
      startCatalogue(this.state.catalogue, {
        options,
        isMode: option => this.isModeOption(task, option),
        startMode: this.profile?.expectedMode,
        definitionHash,
        launchHash: task.acp.launchHash,
        ...(task.acp.agentVersion ? { agentVersion: task.acp.agentVersion } : {}),
        at: this.now(),
        source: 'session',
      }),
      result,
    )
    this.headerUnwritten = true
  }

  /** Per-model options reported up front by Latch's own wires, so switching models or accounts needs no extra process. */
  private withWirePerModel(catalogue: ReturnType<typeof startCatalogue>, result: unknown): ReturnType<typeof startCatalogue> {
    const wire = this.selection.profile?.wire
    if (wire !== 'claude' && wire !== 'codex') return catalogue
    const parsed = z
      .object({
        _meta: z.object({
          latch: z.object({
            perModel: z.array(z.object({ model: z.string().min(1).max(256), options: z.array(z.unknown()).max(16) })).max(32),
          }),
        }),
      })
      .safeParse(result)
    if (!parsed.success) return catalogue
    let perModel = catalogue.perModel
    const current = catalogue.options.find(option => option.category === 'model')?.currentValue
    for (const entry of parsed.data._meta.latch.perModel) {
      if (entry.model === current) continue
      const modelOption: SessionConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: entry.model,
        options: [{ value: entry.model, name: entry.model }],
      }
      perModel = withModelOptions(perModel, [modelOption, ...this.withLaunchThinking(configFromOptions(entry.options))])
    }
    return { ...catalogue, perModel }
  }

  /** Thinking and the like as offered for the model a session runs on, so a draft that picks that model can show them. */
  private noteModelOptions(task: AcpTask, options: SessionConfigOption[]): void {
    const stored = this.state.catalogue
    if (!stored || stored.definitionHash !== (task.acp.definitionHash ?? task.acp.launchHash)) return
    const perModel = withModelOptions(stored.perModel, options)
    if (perModel === stored.perModel) return
    stored.perModel = perModel
    this.headerUnwritten = true
  }

  private applyModel(task: AcpTask): void {
    const model = modelName(task.config)
    if (model) task.summary.model = clip(model, 200)
    // The route's summary and stored target name the model the session runs on now, which a change within the service moves.
    const route = task.acp.route
    const gateway = this.selection.profile?.gateway
    const value = task.config?.find(option => option.category === 'model')?.currentValue
    const lease = this.lives.get(task.summary.id)?.gateway
    const id = route && value !== undefined && lease ? this.serviceModelOf(task, value) : undefined
    const initialPending =
      (gateway?.via === 'providers' || gateway?.models !== undefined)
      && (!task.acp.routeModelSet || task.acp.startConfig?.some(choice => choice.category === 'model') === true)
    if (route && id !== undefined && lease?.models.includes(id) && !initialPending) {
      if (route.model !== id) route.model = id
      if (task.summary.modelRoute && task.summary.modelRoute.model !== id) {
        const bypassed = task.summary.modelRoute.bypassed
        task.summary.modelRoute = { ...routeSummary(route), ...(bypassed ? { bypassed } : {}) }
      }
    }
  }
}

/** The server's own tools: calling them reads nothing from outside. Compared by exact name, after the server's prefix. */
/** One of the skills server's board tools, by the same exact-name rule as `ownTool`. */
/** A tool that waits for the Host's answer: a board proposal, a round sent to the team (`send_to_members`), or a note (`team_note`). */
function boardTool(message: Pick<StoredRow, 'toolName' | 'tool'>): boolean {
  if (!ownTool(message)) return false
  const own = (message.toolName ?? message.tool?.title)?.trim().replace(SERVER_PREFIX, '')
  return own === 'propose_todo' || own === 'propose_todos' || own === 'propose_card' || own === 'send_to_members' || own === 'team_note'
}

const OWN_TOOLS: ReadonlySet<string> = new Set([
  'propose_memory',
  'propose_schedule',
  'propose_todo',
  'propose_todos',
  'propose_card',
  'list_skills',
  'read_skill',
  // The team's titles, Harnesses and states, which the person started; and a round, whose prompts reach only members.
  'list_members',
  'send_to_members',
  // A note it writes; `team_contract` is not here: it reads other agents' words.
  'team_note',
  // Read-only inline UI rendering tool.
  'render_ui',
])
/** How agents name an MCP tool of `latch-skills`: Claude Code's `mcp__latch-skills__x`, OpenCode's `latch-skills_x`, others' `latch-skills: x` and similar. */
const SERVER_PREFIX = /^(?:mcp__latch[-_]skills__|latch[-_]skills(?:\s*[:/.]\s*|__|_(?=[a-z])))/u

/** What a member's `team_contract` says before the Host has the session on record as the member. */
const TEAM_STARTING = '团队正在开始，Latch 还没有记下你是哪个成员：过几秒再读一次。'
/** Kinds that name what they touch in `locations`; any other kind (fetch, search, execute, think, other) may read anything. */
const LOCAL_KINDS: ReadonlySet<string> = new Set(['read', 'edit', 'delete', 'move'])

/**
 * Whether a tool row is one of the skills server's own tools. Only a row of no particular kind can be (an MCP tool is
 * `other`), and only by its name field (`toolName`, which falls back to the title when an agent sends none), compared
 * exactly after the server's prefix. A title that merely mentions the name, or a fetch titled like it, is not.
 */
export function ownTool(message: Pick<StoredRow, 'toolName' | 'tool'>): boolean {
  const kind = message.tool?.kind
  if (kind !== undefined && kind !== 'other') return false
  const named = (message.toolName ?? message.tool?.title)?.trim()
  if (named === undefined) return false
  const own = named.replace(SERVER_PREFIX, '')
  // A tool that proposes is Latch's only with the Latch server's prefix: another server's tool of that name is not.
  return OWN_TOOLS.has(own) && (own !== named || !own.startsWith('propose_'))
}

/** A path as the file system resolves it: `..` collapsed, and symlinks followed as far as the path exists. */
function canonical(path: string): string {
  let head = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync.native(head), ...rest.toReversed())
    } catch {
      const parent = dirname(head)
      if (parent === head) return resolve(path)
      rest.push(basename(head))
      head = parent
    }
  }
}

/**
 * The turn a proposal came from (its user message) and whether, since the context last started over, a tool may have read
 * outside content: a fetch, search, command, thought or tool of unknown kind, a subagent, or a read or edit whose
 * locations are absent or outside the session's folders after resolving them. Material in a delivered brief also
 * stays in the context even after the stored memory changes. An agent reports its calls in its own words, so this errs
 * toward external.
 */
export function proposalTurn(task: { messages: readonly StoredRow[]; acp: { cwd: string; folders?: string[]; outsideRead?: true } }): {
  messageId?: string
  external: boolean
} {
  const start = task.messages.findLastIndex(message => message.role === 'user')
  const fresh = task.messages.findLastIndex(message => message.role === 'user' && message.freshContext === true)
  const roots = [task.acp.cwd, ...(task.acp.folders ?? [])].map(root => canonical(root))
  const inside = (path: string) =>
    isAbsolute(path) && roots.some(root => (canonical(path) + sep).startsWith(root.endsWith(sep) ? root : root + sep))
  const external = task.messages.slice(Math.max(fresh, 0)).some(message => {
    if (message.role === 'user' && message.agentBrief?.segments.some(segment => segment.source === 'material')) return true
    // An MCP prompt or a referenced conversation was allowed into this turn (`markOutsideContent`).
    if (message.origin !== undefined) return true
    if (message.subagent) return true
    if (message.role !== 'tool') return false
    const tool = message.tool
    if (ownTool(message)) return false
    if (!tool?.kind || !LOCAL_KINDS.has(tool.kind)) return true
    return !tool.locations?.length || !tool.locations.every(inside)
  })
  // Or the Host said so: a prompt fetched through a bridge, which no tool row shows.
  return { ...(start >= 0 ? { messageId: task.messages[start]!.id } : {}), external: external || task.acp.outsideRead === true }
}

/** The same refusal, marked as one that certainly did not apply (`Bridge.setConfig`). */
function refusedConfig(error: unknown, outcome: ConfigRefusal): unknown {
  if (!(error instanceof AppError)) return error
  if (error.details?.configOutcome !== undefined) return error
  return new AppError(error.status, error.code, error.message, { ...error.details, configOutcome: outcome })
}

function isSettledPlanStep(entry: PlanEntry): boolean {
  return entry.status === 'completed' || entry.status === 'skipped'
}

/** Most recent checklist recorded on a turn strictly before `beforeMessageId`. */
function previousTurnPlan(messages: readonly StoredRow[], beforeMessageId: string): NonNullable<StoredRow['turn']>['plan'] {
  let seenCurrent = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (!seenCurrent) {
      if (message.id === beforeMessageId) seenCurrent = true
      continue
    }
    if (message.role === 'user' && !message.steered && message.turn?.plan?.length) return message.turn.plan
  }
  return undefined
}
