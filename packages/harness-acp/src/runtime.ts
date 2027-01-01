import { RunFileTracking, recordFileOutputs } from '@latch-code/core/file-tracking'
import {
  AUTO_CONTINUE_CONFIG_ID,
  CONTEXT_WINDOW_HISTORY_LIMIT,
  CONTEXT_WINDOW_STEP_LIMIT,
  CONTINUATION_PROMPT,
  type ContextWindowStep,
  codeContextStart,
  currentTurnPlan,
  fileMentionContext,
  GENERATIVE_UI_EXAMPLES,
  GENERATIVE_UI_FENCE_HINT,
  GENERATIVE_UI_GUIDE,
  GENERAL_AGENT_ID,
  PLUGIN_CREATION_GUIDE,
  LADDER_MODE,
  RESEED_CONFIG_ID,
  isRetiredAgentPreset,
  modelIdKey,
  opensTurn,
  parseModelChoice,
  promptTitle,
  waitingTaskContext,
  type FileMention,
} from '@latch-code/protocol'
import { checkedAttachments, refusedPicture } from './attachments.ts'
import {
  ensureSessionSkills,
  refreshPersonalSkills,
  removeSessionSkills,
  skillsDirectory,
  skillsServer,
  writeSessionGuides,
  writeSessionSkills,
} from './skills-server.ts'
import { browserServer } from './browser-server.ts'
import { mcpBridgeServer } from './mcp-bridge.ts'
import type { AttachmentRef, PlanEntry } from '@latch-code/protocol'
import { codexQuestionReply, suggestedItemId, suggestedQuestions } from './questions.ts'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { CommandCache, commandDirectory } from './command-cache.ts'
import { harnessPromptSource } from './prompt-source.ts'
import { withoutCommands } from './runtime/commands-anywhere.ts'
import { movedSession } from './runtime/moved-session.ts'
import { terminalResumeCommand, terminalResumeSupported } from './terminal-resume.ts'
import { lstat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type {
  AgentBrief,
  AgentNote,
  AgentExecutionContext,
  Approval,
  Message,
  MessageOrigin,
  SessionConfigOption,
  RunEnd,
  RunLive,
  RoutedTurn,
  SessionPermission,
  DriverTaskDetail,
  TaskStatus,
  DriverTaskSummary,
  HarnessCatalogue,
  HarnessCommandCatalogue,
  ServiceModelOptions,
  HarnessOwnMcp,
  HarnessQuota,
  HarnessQuotaRead,
  CatalogueRead,
  ToolDecision,
  UnknownResult,
} from '@latch-code/protocol'
import {
  AppError,
  selectConversationText,
  selectRows,
  type ConversationSelection,
  type ActivityCounts,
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
  frozenRows,
  isoTime,
  largestSessions,
  maskKnownSecretsIn,
  RowSnapshots,
  SessionNotifications,
  redactKnownSecrets,
  RunClock,
  sha256Hex,
  timedSync,
  type SessionSize,
  type SizedBridge,
} from '@latch-code/core/node-kit'
import { errorCodeOf, interruptedNote, runEndRecord } from '@latch-code/core/run-end'
import { declaredThinking, START_ORDER, startChoices } from './catalogue.ts'
import { authFacts, CURSOR_SDK_SIGN_IN, reportedLogin, statusLogin, terminalLogins, type AuthFacts } from './auth.ts'
import { acpQuota, limitEnd, QUOTA_UPDATE, quotaReport, type QuotaReport } from './quota.ts'
import { CODEX_COLLABORATION_ID, GATEWAY_DEFAULT_EFFORT } from './codex-models.ts'
import { commandMoved, commandUnconfirmed, harnessRetired, redactor, resolveCommand } from './command.ts'
import { openWire, wireLaunch } from './wires/index.ts'
import { ConnectionClosed, ConnectionStopping, isRecord, RequestTimeout, type ExitInfo } from './wires/process.ts'
import { ForkRefused, type AgentWire } from './wires/types.ts'
import { accountEnvironment, agentEnvironment, assertAccountWorkspace } from './environment.ts'
import { loginShellValues } from './login-shell.ts'
import { ClaudeStore } from './claude-store.ts'
import {
  append,
  blockText,
  clip,
  foldConfig,
  mergeSelectors,
  reportedToolFields,
  modelName,
  thinkingName,
  markdownPlanEntries,
  planEntries,
  mayHaveRun,
  settleTool,
  settleToolMessage,
  toolRowMayHaveRun,
  commandName,
  toolLabel,
  toolMessage,
  type ToolState,
} from './mapping.ts'
import { classifyMode, knownModes, plansIn, selectProfile, type LaunchFolders, type ProfileSelection } from './permission.ts'
import { claudeStartMode, startModeOf } from './start-mode.ts'
import {
  DSH_CONSULTATION_GUARD_VERSION,
  DSH_CONSULTATION_METHOD,
  DSH_CONSULTATION_MINIMUM,
  DSH_MODES,
  guardedDshSession,
} from './profiles/dsh-mode.ts'
import type { AcpPermissionProfile } from './profiles/index.ts'
import type { ProjectConfig } from './project-config.ts'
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
  infoUpdate,
  initializeResult,
  isSupportedProtocolVersion,
  modeUpdate,
  noticeUpdate,
  usageUpdate,
  planIdEntry,
  planIdUpdate,
  planRemoved,
  planUpdate,
  promptResult,
  addTurnTokens,
  CONTEXT_STEP_UPDATE,
  contextStepUpdate,
  TOKENS_UPDATE,
  tokensUpdate,
  PROTOCOL_VERSION,
  QUOTA_STATUS_UPDATE,
  RPC,
  RpcError,
  sessionState,
  CARRY_METHOD,
  FORK_METHOD,
  MCP_STATUS_UPDATE,
  toolFields,
  updateEnvelope,
  BACKGROUND_UPDATE,
  GOAL_UPDATE,
  MESSAGE_REPLACED_UPDATE,
  messageReplaced,
  SESSION_MOVED_UPDATE,
  SESSION_SKILLS_UPDATE,
  SET_TITLE_METHOD,
  sessionMovedUpdate,
  PERMISSION_FACTS,
  RELEASE_CLAIM,
  type RpcId,
} from './protocol.ts'
import { settleSubagent, unsettled, subagentUpdate, upsertStep, type Child } from './subagents.ts'
import { captureUpdate } from './history.ts'
import { piProjectTrust } from './pi-store.ts'
import { readAntigravityParentSize, readAntigravityParentTurnProgress } from './antigravity-store.ts'
import { createAcpStore, emptyAcpState, restingPlan, type AcpRecord, type AcpStore, type StartChoice } from './store.ts'
import { editableRow, type StoredRow } from './rows.ts'
import type { AccountBindingRecord, AgentHealth, AgentRecord, ResolvedOptions } from './types.ts'
import { Telemetry, type ProcessPurpose } from './telemetry.ts'
import { ProtocolTrace } from './wires/trace.ts'
import { assertVersion, compareVersions, knownVersion } from './version.ts'
import { AccountMoves, retireSession } from './runtime/account-move.ts'
import { CatalogueReads } from './runtime/catalogue-reads.ts'
import { SubagentRows } from './runtime/children.ts'
import { CommandReads } from './runtime/commands.ts'
import { commandCall, commandText } from './runtime/command-policy.ts'
import { openedGoal, readGoal, restGoal, setGoal } from './runtime/goals.ts'
import { ConfigReads, configWrite, ConfigWrites, legacySelector } from './runtime/config-writes.ts'
import {
  accountName,
  chooseMode,
  expectedMode,
  hiddenConfig,
  isModeOption,
  latchMarks,
  modeOption,
  type RuntimeContext,
} from './runtime/context.ts'
import {
  accountUnavailable,
  agentErrorText,
  errorLine,
  cancelledBeforeSend,
  definitionChanged,
  describeExit,
  message,
  nativeHistoryRejected,
  notAccepted,
  permissionDrift,
  steerUnknown,
  workspaceChanged,
} from './runtime/errors.ts'
import { onLoginFinished } from './runtime/finished-logins.ts'
import { ExternalSessions } from './runtime/external-sessions.ts'
import { deletesWithoutStart, SessionCleanup } from './runtime/forget.ts'
import {
  abortable,
  activeAsyncChildren,
  childRow,
  digest,
  editableChildRow,
  hasUnsettledChildren,
  waitsForChild,
  isActive,
  isObject,
  settleLostSubagents,
  topChildIndex,
} from './runtime/helpers.ts'
import {
  assertAskableMode,
  assertConfirmed,
  assertGatewayThinking,
  assertLoadSafe,
  auditCliStartMode,
  claudeEnvironment,
  confirmedLaunch,
  confirmedOf,
  deliverGateway,
  earlierLaunch,
  folderArgs,
  foldersKey,
  foldersUnsupported,
  gatewayNames,
  gatewayThinkingAllowed,
  governedThinking,
  launchOf,
  matchesLegacyCompatibleLaunch,
  noteGatewayThinking,
  projectConfig,
  projectConfigChanged,
  resolveAccountConfig,
  restoreLaunchFlag,
  scopeOf,
  setProvider,
  startProcessMode,
  stillListed,
  storedFolders,
  storeEnvironment,
  withCliStartMode,
  withLaunchThinking,
  withProcessMode,
  workspace,
} from './runtime/launch.ts'
import { OwnMcpReads } from './runtime/own-mcp.ts'
import { TEAM_STARTING } from './runtime/own-tools.ts'
import { Background, joinNotes } from './runtime/background.ts'
import { OwnTurns } from './runtime/own-turns.ts'
import { originChanged, processOrigin } from './runtime/process-origin.ts'
import { Proposals } from './runtime/proposals.ts'
import { QuotaReads } from './runtime/quota-reads.ts'
import { rejection, Requests } from './runtime/requests.ts'
import {
  assertPrompt,
  assertStart,
  checkedFork,
  checkedRoute,
  checkedStartConfig,
  codexMemberTurnHash,
  forgetStartChoice,
  forkKey,
  hostTitle,
  listedModel,
  routedOptions,
  routeSummary,
} from './runtime/route-check.ts'
import { RouteMoves } from './runtime/route-move.ts'
import { retryStart } from './runtime/start-retry.ts'
import { attachmentsReach, awaitPromptTurn, setDelivery, TurnSteering } from './runtime/steer.ts'
import { ensureSubagentPlace, promptWaitsSubagents, stopInPromptSubagentPoll, SubagentWaits } from './runtime/subagent-waits.ts'
import { TERMINATED, terminatedReply } from './runtime/terminated.ts'
import { sendWhenFree } from './runtime/busy-retry.ts'
import { approvalRefused, beforeTurn, didSomething } from './runtime/endings.ts'
import { makeTemporaryDirectory, prepareTmpDir, removeTemporaryDirectory, tmpDirFor, tmpRoot } from './runtime/tmp-dirs.ts'
import { addCallTokens, tokenUsage } from './runtime/tokens.ts'
import {
  CANCELLED_OUTCOME,
  CLI_START_MODE_TIMEOUT_MS,
  CLIENT_VERSION,
  COMMAND_NAME_LIMIT,
  DEFINITION_LOOKUP_MS,
  HELD_NOTICES,
  IMAGE_BACKLOG,
  MCP_FAILURE_TEXT,
  OUTPUT_NOTIFY_MOST_MS,
  OUTPUT_NOTIFY_MS,
  OUTPUT_NOTIFY_UNITS,
  PLANS_PER_TURN,
  PREVIEWS,
  PROCESS_POOL_TARGET,
  QUEUE_ENDS,
  SESSION_OPENINGS,
  TOOL_SETTLE_MS,
  FORCE_STOP_AFTER_MS,
  UNREPORTED_MODE,
  type AcpState,
  type AcpTask,
  type Adopted,
  type Binding,
  type Confirmed,
  type DetailStaticFields,
  type Launch,
  type Live,
  type ModeChange,
  type Permission,
  type Previewed,
  type PromptTurn,
  type RowSnapshot,
  type Run,
  type Scope,
} from './runtime/types.ts'
import { UnknownNotifications } from './runtime/unknown-notifications.ts'
import {
  imageTool,
  preserveLegacyPlan,
  queueImage,
  readQueue,
  sessionReferences,
  UpdateAppliers,
  upsert,
} from './runtime/update-appliers.ts'
import {
  effectiveSessionUsage,
  noteTokens,
  prepareTurnUsage,
  promptAnswerTokens,
  promptErrorTokens,
  rebaseCodexTokens,
  UsageAccounting,
} from './runtime/usage.ts'
import { WritePump } from './runtime/write-pump.ts'
import { LoadedRows } from './runtime/loaded-rows.ts'

export { ownTool, proposalTurn } from './runtime/own-tools.ts'
export { CLIENT_VERSION } from './runtime/types.ts'

// Only the current context's brief can be replayed. Reaching a reset without a brief is a hard boundary.
function replayBrief(task: AcpTask): AgentBrief | undefined {
  if (task.acp.contextCleared) return undefined
  for (let i = task.messages.length - 1; i >= 0; i--) {
    const row = task.messages[i]!
    if (row.role !== 'user') continue
    if (row.agentBrief) return row.agentBrief as AgentBrief
    if (row.freshContext) break
  }
  return undefined
}

const promptMentionsConversationReference = (prompt: string): boolean => {
  const quote = codeContextStart(prompt)
  return /\[conversation-ref:[\da-f-]{36}\]/u.test(quote === undefined ? prompt : prompt.slice(0, quote))
}

/**
 * One agent process per Latch task, each with its own working directory, environment and temporary directory;
 * Latch task ↔ ACP session is 1:1. Every session is full access (L3): the agent's own permission mode and questions
 * are advisory, and Latch only refuses to continue when it cannot confirm that mode.
 */

export class AgentRuntime implements Bridge, SizedBridge {
  state: AcpState = emptyAcpState()
  readonly fileTracking: RunFileTracking
  readonly store: AcpStore
  readonly commandCache: CommandCache
  /** `HarnessProfile.savedRules` notes per session, read when it binds. */
  private readonly savedRules = new Map<string, string[]>()
  readonly extensionReports: CommandCache
  readonly pendingReportSources = new Map<string, Promise<void>>()
  private readonly workspaceRoot: string
  private readonly redact: (text: string) => string
  /** The lines for the ordinary life of this definition's processes and turns. */
  readonly telemetry: Telemetry
  /** Traces still being written, for `close` to wait on. */
  private readonly traces = new Set<ProtocolTrace>()
  private readonly unknownNotifications: UnknownNotifications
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
  private readonly stopFollowingLogins: () => void
  /** What the code in `runtime/` that only reads this configuration takes. */
  private readonly context: RuntimeContext
  readonly runs = new Map<string, Run>()
  /**
   * Each session's calls of its current turn (`seq`), by the agent's ID. `left`: the calls the turn before left
   * unfinished, which Latch closed when that turn ended; a late report of one still goes to its own row (`lateToolReport`).
   */
  readonly tools = new Map<string, { seq: number; calls: Map<string, ToolState>; left?: Map<string, ToolState> }>()
  /** Setup of a task's ACP session; a cancel before session/prompt aborts it instead of killing the process. */
  readonly attaching = new Map<string, { promise: Promise<Binding>; controller: AbortController }>()
  readonly inflight = new Map<string, { payloadHash: string; promise: Promise<void> }>()
  readonly notifications = new SessionNotifications()
  readonly lifetime = new AbortController()
  readonly lives = new Map<string, Live>()
  /** Detached processes stopping in the background (separate-store account moves); awaited on `close()`. */
  private readonly stoppingLives = new Set<Live>()
  readonly spawning = new Map<string, Promise<Live>>()
  /** Sessions whose process `warm` is starting: they take no other session's place. */
  private readonly warming = new Set<string>()
  /**
   * Sessions handed to their CLI in the terminal. `warm` starts no process for one, so nothing but the person's next
   * turn here brings a second driver to the native session.
   */
  private readonly terminalHandoffs = new Set<string>()
  /** Requests on a task's process outside a turn or setup, such as a config change; its process must not be stopped. */
  readonly holds = new Map<string, number>()
  /** Sessions whose agent 核对 is reading: nothing else may reach their process meanwhile. */
  readonly checking = new Set<string>()
  /** A new turn must not use the old mode while its replacement is being prepared or applied. */
  private readonly modeWrites = new Set<string>()
  /** A mode change owns this session through stop, resume and service read-back. */
  readonly processModeChanges = new Map<string, { value: string; authorize?: () => void }>()
  readonly launchThinkingChanges = new Map<string, { selected: { model: string; value: string }; authorize?: () => void }>()
  /** A move to another route owns this session through stop, the new route's start, resume and the model's read-back. */
  readonly routeChanges = new Map<string, { authorize?: () => void; carry?: true; done: Promise<void> }>()
  /** Per session, what the harness's own settings do that its approvals do not show, as its process last said. */
  private readonly settingsNotes = new Map<string, string[]>()
  /** Tasks whose ACP session is being set up and first checked; mode reports then are its starting point, not drift. */
  readonly quiet = new Map<string, number>()
  /** Mode changes Latch has requested per task and not yet seen answered. */
  readonly changes = new Map<string, Set<ModeChange>>()
  /** Tasks whose recorded mode dates from an earlier process and has not been reported by the current one. */
  readonly unconfirmed = new Set<string>()
  /** Tasks whose harness was let switch its mode and said nothing of it: the chosen one is set again before a prompt. */
  private readonly unsaidModes = new Set<string>()
  /** Launch fingerprint → its definition part and folders, for launches recently previewed. */
  private readonly previews = new Map<string, Previewed>()
  /** New sessions whose agent is started, to learn whether it takes their folders, before they are recorded. */
  private readonly creating = new Map<string, { payloadHash: string; promise: Promise<{ sessionId: string }> }>()
  /** The store sees these for the first commit. Readers must not open them or send a turn until it succeeds. */
  private readonly unpublishedImports = new Set<string>()
  /** Options currently being changed by `writeConfig`, so resuming during `setConfig` does not carry and refuse on the old value. */
  private readonly changingConfigs = new Map<string, string>()
  private readonly spawningControllers = new Map<string, AbortController>()
  private pauseTimer?: ReturnType<typeof setTimeout>
  private definitionLookup?: { at: number; hash: string | undefined }
  private started?: Promise<void>
  private closing?: Promise<void>
  closed = false
  loaded = false
  readonly writePump: WritePump
  readonly rows: LoadedRows
  readonly proposals: Proposals
  readonly quotaReads: QuotaReads
  readonly ownMcpReads: OwnMcpReads
  private readonly externalSessions: ExternalSessions
  readonly commandReads: CommandReads
  readonly catalogueReads: CatalogueReads
  readonly sessionCleanup: SessionCleanup
  private readonly usageAccounting: UsageAccounting
  readonly updateAppliers: UpdateAppliers
  readonly subagentRows: SubagentRows
  readonly subagentWaits: SubagentWaits
  readonly requests: Requests
  private readonly background: Background
  private readonly ownTurns: OwnTurns
  private readonly turnSteering: TurnSteering
  readonly configWrites: ConfigWrites
  private readonly configReads: ConfigReads
  readonly accountMoves: AccountMoves
  readonly routeMoves: RouteMoves
  /** The plans an agent named by ID in a session's current turn (`plan_update`), in the order it first sent them. */
  plansById = new Map<string, Map<string, PlanEntry[]>>()
  /**
   * Sessions whose rows took running output in place: their revision, snapshot and notice wait for `OUTPUT_NOTIFY_MS`.
   * `dirty` is false when the output changed nothing (the notice still reports the session alive).
   */
  private readonly lagging = new Map<string, { task: AcpTask; timer: ReturnType<typeof setTimeout>; due: number; dirty: boolean }>()
  /** Per-session message and static revisions, so an update that says so leaves the rows or the other fields as last read. */
  readonly messagesRevisions = new Map<string, number>()
  readonly staticRevisions = new Map<string, number>()
  readonly rowSnapshots = new RowSnapshots<RowSnapshot>()
  /** Stored rows of subagents that can be stopped, as `withRowStops` shows them. */
  private readonly markedRows = new WeakMap<StoredRow, { stopsKey: string; row: StoredRow }>()
  /** Successful publication only. A restored task rechecks the on-disk copy on its first turn. */
  private readonly publishedSkills = new WeakMap<AcpTask, string>()
  /** The person's name for the session its harness was last told (`passTitle`). */
  private readonly passedTitles = new WeakMap<AcpTask, string>()
  readonly detailStaticCache = new Map<string, { staticRevision: number; catalogueStamp: string; fields: DetailStaticFields }>()

  readonly resetQuota?: Bridge['resetQuota']

  constructor(
    private readonly agent: AgentRecord,
    private readonly options: HarnessHostOptions,
    private readonly health: AgentHealth,
    private readonly limits: ResolvedOptions,
    private readonly onClosed?: () => void,
  ) {
    if (selectProfile(agent).profile?.wire === 'codex') {
      this.resetQuota = input => this.quotaReads.enqueueQuotaReset(input)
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
    this.stopFollowingLogins = onLoginFinished(id => this.releaseAfterLogin(id))
    this.profile = this.selection.profile?.permission
    this.clock = options.clock ?? Date.now
    this.context = {
      agent,
      options,
      limits,
      selection: this.selection,
      profile: this.profile,
      redact: this.redact,
      clock: this.clock,
      workspaceRoot: this.workspaceRoot,
    }
    this.unknownNotifications = new UnknownNotifications(agent.id, this.redact, limits.log)
    this.writePump = new WritePump(this.context, this)
    this.rows = new LoadedRows(this.context, this)
    this.proposals = new Proposals(this.context, this)
    this.quotaReads = new QuotaReads(this.context, this)
    this.ownMcpReads = new OwnMcpReads(this.context, this)
    this.externalSessions = new ExternalSessions(this.context, this)
    this.commandReads = new CommandReads(this.context, this)
    this.catalogueReads = new CatalogueReads(this.context, this)
    this.sessionCleanup = new SessionCleanup(this.context, this)
    this.usageAccounting = new UsageAccounting(this.context, this)
    this.updateAppliers = new UpdateAppliers(this.context, this)
    this.subagentRows = new SubagentRows(this.context, this)
    this.subagentWaits = new SubagentWaits(this.context, this)
    this.requests = new Requests(this.context, this)
    this.background = new Background(this.context, this)
    this.ownTurns = new OwnTurns(this.context, this)
    this.turnSteering = new TurnSteering(this.context, this)
    this.configWrites = new ConfigWrites(this.context, this)
    this.configReads = new ConfigReads(this.context, this)
    this.accountMoves = new AccountMoves(this.context, this)
    this.routeMoves = new RouteMoves(this.context, this, refusedConfig)
  }

  now(): string {
    return isoTime(this.clock())
  }

  recordOutput(run: Run): void {
    run.lastOutputAt = this.clock()
    run.firstOutputAt ??= run.lastOutputAt
    run.steersSinceOutput?.clear()
  }

  /** Moves a turn to a phase; `since` changes only when the phase or its tool does. */
  phase(run: Run, phase: NonNullable<DriverTaskDetail['activity']>['phase'], toolName?: string, since?: string): void {
    if (run.activity.phase === phase && run.activity.toolName === toolName && run.activity.since) return
    run.activity = { phase, ...(toolName !== undefined ? { toolName } : {}), since: since ?? this.now() }
    run.lastEventAt = this.clock()
  }

  /** Back to work after a call, a reply or an answer: a call still running is what the turn is doing. */
  working(run: Run): void {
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
    const count = this.background.count(task)
    const background = count ? { background: count } : undefined
    if (run && this.preparing(task, run)) {
      // The new run's ID, so a stop that names it reaches it; the last run's outcome is no longer this one's.
      const { runOutcome: _outcome, runEnd: _end, ...summary } = task.summary
      return { ...summary, status: 'running', runId: run.id, live: this.liveOf(run), ...background }
    }
    if (run && isActive(task.summary)) return { ...task.summary, live: this.liveOf(run), ...background }
    return background ? { ...task.summary, ...background } : task.summary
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
    return largestSessions(this.store.sizes(), this.state.tasks, limit, id => this.rowCount(id))
  }

  mayHaveAttachments(sessionId: string): boolean {
    return this.store.isLoaded(sessionId) || this.store.rowFacts(sessionId).attachments !== undefined
  }

  activityCounts(): ActivityCounts {
    let running = 0
    let waiting = 0
    let backgroundTasks = 0
    let backgroundCommands = 0
    for (const task of Object.values(this.state.tasks)) {
      if (task.summary.status === 'running') running++
      else if (task.summary.status === 'waiting-approval') waiting++
      else {
        const goesOn = this.background.goesOn(task)
        if (goesOn === 'tasks') backgroundTasks++
        else if (goesOn === 'commands') backgroundCommands++
      }
    }
    return { running, waiting, backgroundTasks, backgroundCommands }
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new AppError(503, 'runtime-closed', '运行节点已关闭'))
    return (this.started ??= (async () => {
      this.state = await this.store.load()
      if (this.state.quota) {
        this.quotaReads.quotaDefinition = this.state.quota.definitionHash
        this.quotaReads.quotaFacts.restore(this.state.quota.value)
      }
      await Promise.all([this.commandCache.load(), this.extensionReports.load()])
      this.loaded = true
      const scanned = blockingSection('recovery.scan')
      const changed = new Set<string>()
      const recovered = { interrupted: 0, unknownTools: 0, drafts: 0, subagents: 0 }
      for (const task of Object.values(this.state.tasks)) {
        // A restart can interrupt a flag change after ACP reported but before the chosen launch was committed.
        if (restoreLaunchFlag(this.context, task)) {
          this.touch(task)
          changed.add(task.summary.id)
        }
        if (task.acp.accountMove) {
          this.accountMoves.unfinishedAccountMove(task)
          changed.add(task.summary.id)
        }
        if (task.acp.routeMove) {
          this.routeMoves.unfinishedMove(task)
          changed.add(task.summary.id)
        }
        for (const event of task.contextEvents ?? []) {
          if (event.status !== 'in_progress') continue
          event.status = 'unknown'
          task.revision++
          changed.add(task.summary.id)
        }
        if (restGoal(task)) {
          task.revision++
          changed.add(task.summary.id)
        }
        const draft = task.acp.liveDraft
        if (draft) {
          delete task.acp.liveDraft
          changed.add(task.summary.id)
        }
        // The store read the rows of every session that left something open. Nothing below concerns another one.
        if (!this.store.isLoaded(task.summary.id)) continue
        for (const [index, stored] of task.messages.entries()) {
          if (stored.steerDelivery !== 'pending' && !stored.outputsPending) continue
          const row = editableRow(task.messages, index)
          if (row.steerDelivery === 'pending') {
            setDelivery(row, 'unknown')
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
        if (draft) {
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
        this.background.recover(task)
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
      scanned(() => Object.keys(this.state.tasks).reduce((rows, id) => rows + (this.store.isLoaded(id) ? this.rowCount(id) : 0), 0))
      this.telemetry.recovery(recovered)
      // Only the sessions recovery changed are written again.
      for (const id of changed) this.mark(id)
      // One that cannot be written now can be read, and is written when it can be.
      await this.flush().catch(() => {})
      this.writePump.convertLater()
      this.rows.letGoLater()
    })())
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.closed = true
      this.clearPauseTimer()
      this.stopFollowingLogins()
      this.lifetime.abort()
      for (const timer of this.proposals.proposalWatches.values()) clearTimeout(timer)
      this.proposals.proposalWatches.clear()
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
      await Promise.allSettled([...this.sessionCleanup.forgetting.values()])
      await Promise.all(runs.map(run => run.done))
      await Promise.allSettled([...this.inflight.values()].map(entry => entry.promise))
      await Promise.all([...this.runs.values()].map(run => run.done))
      await this.fileTracking.close()
      // Turns whose tokens the Host is still reading are recorded before the driver is gone.
      await Promise.allSettled([...this.usageAccounting.usageReads])
      for (const taskId of [...this.lagging.keys()]) this.catchUp(taskId)
      this.rows.close()
      await this.writePump.close()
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
    return this.rows.using(sessionId, () => {
      const task = this.task(sessionId)
      return {
        summary: structuredClone(this.projected(task)),
        messages: selectConversationText(task.messages as Message[], selection, includeToolOutputs),
      }
    })
  }

  async taskMessage(
    sessionId: string,
    index: number | 'latest',
  ): Promise<{ summary: DriverTaskSummary; count: number; message?: Message }> {
    await this.ready()
    const resting = this.task(sessionId)
    const at = (count: number) => (index === 'latest' ? count - 1 : index)
    const picked = this.store.isLoaded(sessionId)
      ? undefined
      : await this.rows.pick(resting, rows => (rows[at(rows.length)] ? [at(rows.length)] : []))
    const task = this.task(sessionId)
    const count = this.rowCount(sessionId)
    // Rows that were loaded meanwhile may have changed: they are read where they are now.
    const row = this.store.isLoaded(sessionId) ? task.messages[at(count)] : picked?.values().next().value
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
        : this.staticFields(
            task,
            this.store.isLoaded(sessionId) ? this.turnPlan(task) : restingPlan(this.store.rowFacts(sessionId), task.plan),
          )
    return { ...this.head(task), ...fields }
  }

  private turnPlan(task: AcpTask, rows = this.readRows(task)): PlanEntry[] | undefined {
    return currentTurnPlan(rows as readonly Message[], task.plan)
  }

  private rowCount(sessionId: string): number {
    return this.store.isLoaded(sessionId) ? this.state.tasks[sessionId]!.messages.length : this.store.rowFacts(sessionId).count
  }

  /** The rows `detail` would show, one by one: what it last showed of the session stays as it is. */
  async taskRows(sessionId: string, selection: RowSelection): Promise<{ summary: DriverTaskSummary } & SelectedRows> {
    await this.ready()
    const resting = this.task(sessionId)
    let chosen: SelectedRows | undefined
    const picked = this.store.isLoaded(sessionId)
      ? undefined
      : await this.rows.pick(resting, rows => (chosen = selectRows(rows, selection)).rows.map(({ index }) => index))
    const task = this.task(sessionId)
    if (picked && !this.store.isLoaded(sessionId))
      return {
        summary: structuredClone(this.projected(task)),
        firstUser: chosen!.firstUser,
        rows: [...picked].map(([index, message]) => ({ index, message })),
      }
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
    return this.rows.using(sessionId, () => this.loadedDetail(this.task(sessionId)))
  }

  private loadedDetail(task: AcpTask): DriverTaskDetail {
    const sessionId = task.summary.id
    const done = blockingSection('driver.detail')
    const messages = this.shownRows(task)
    const staticRevision = this.staticRevisions.get(sessionId) ?? 0
    const catalogueStamp = this.catalogueStamp(task)
    let cached = this.detailStaticCache.get(sessionId)
    if (cached?.staticRevision !== staticRevision || cached.catalogueStamp !== catalogueStamp)
      cached = { staticRevision, catalogueStamp, fields: this.staticFields(task, this.turnPlan(task, messages)) }
    this.detailStaticCache.delete(sessionId)
    this.detailStaticCache.set(sessionId, cached)
    while (this.detailStaticCache.size > 128) this.detailStaticCache.delete(this.detailStaticCache.keys().next().value!)
    const detail: DriverTaskDetail = { ...this.head(task), ...cached.fields, messages }
    done(messages.length)
    return detail
  }

  /** The fields of `detail` that change rarely, frozen. */
  private staticFields(task: AcpTask, plan: PlanEntry[] | undefined): DetailStaticFields {
    const config = this.projectedConfig(task)
    return deepFreeze(
      structuredClone({
        ...(task.usageReport ? { usageReport: task.usageReport } : {}),
        ...(task.windowSteps?.length ? { windowSteps: task.windowSteps } : {}),
        ...(task.contextEvents?.length ? { contextEvents: task.contextEvents } : {}),
        ...(task.commands ? { commands: task.commands } : {}),
        ...(task.skills ? { skills: task.skills } : {}),
        ...(task.skills && task.skillsTruncated ? { skillsTruncated: true as const } : {}),
        ...(plan?.length ? { plan } : {}),
        ...(task.goal ? { goal: task.goal } : {}),
        ...(config?.length ? { config } : {}),
        ...(task.acp.startConfig?.length ? { startChoices: task.acp.startConfig } : {}),
        ...(task.acp.contextCleared ? { contextCleared: true as const } : {}),
        ...(task.acp.autoContinue ? { autoContinue: true as const } : {}),
      }),
    )
  }

  /** A new turn can be reserved before it attaches. Once attached, its wire must survive until the turn settles. */
  private canReloadConfig(live: Live): boolean {
    const key = live.key
    return (
      this.runs.get(key)?.live !== live
      && (!this.state.tasks[key]?.acp.acpSessionId || live.capabilities.resume || live.capabilities.load)
      && !live.wire.hasRunningExecution
      && !live.wire.hasActiveCodexMember?.()
      && !live.standingBackgroundTasks?.size
      && !hasUnsettledChildren(live, key)
      && !this.requests.openApprovals(key).length
    )
  }

  private hasModelOption(options: readonly SessionConfigOption[] | undefined): boolean {
    return options?.some(option => option.category === 'model' && option.options.length > 0) === true
  }

  /**
   * True when an attached native process failed to report a model selector for a session/account known to use one,
   * so idle re-binds and config projections treat that process as incomplete rather than locking out model switching.
   */
  private liveMissingModels(task: AcpTask, live = this.lives.get(task.summary.id)): boolean {
    const sessionId = task.summary.id
    if (
      !live?.initialized
      || live.wire.stopping
      || task.acp.route
      || task.summary.modelRoute
      || this.routeChanges.has(sessionId)
      || task.acp.acpSessionId === undefined
      || live.sessions.get(task.acp.acpSessionId) !== sessionId
      || this.hasModelOption(task.config)
    )
      return false
    if (task.acp.startConfig?.some(choice => choice.category === 'model')) return true
    if (task.summary.model !== undefined) return true
    return this.hasModelOption(this.accountMoves.accountCatalogue(task.acp.account).catalogue?.options)
  }

  private liveHasCurrentConfig(task: AcpTask): boolean {
    const sessionId = task.summary.id
    const live = this.lives.get(sessionId)
    if (
      live?.initialized !== true
      || live.wire.stopping
      || task.acp.acpSessionId === undefined
      || live.sessions.get(task.acp.acpSessionId) !== sessionId
    )
      return false
    return (
      this.runs.has(sessionId)
      || (live.configHash === this.configHashNow(false, task.acp.account) && !this.liveMissingModels(task, live))
      || !this.canReloadConfig(live)
    )
  }

  private catalogueStamp(task: AcpTask): string {
    const sessionId = task.summary.id
    if (task.acp.route || task.summary.modelRoute || this.routeChanges.has(sessionId)) return ''
    if (!task.config?.length && !task.acp.acpSessionId && !task.acp.earlierSessionIds?.length) return ''
    if (
      !task.config?.length
      && !task.acp.startConfig?.length
      && !this.hasModelOption(this.accountMoves.accountCatalogue(task.acp.account).catalogue?.options)
    )
      return ''
    const live = this.lives.get(sessionId)
    const liveBound =
      live?.initialized === true
      && !live.wire.stopping
      && task.acp.acpSessionId !== undefined
      && live.sessions.get(task.acp.acpSessionId) === sessionId
    if (liveBound && this.runs.has(sessionId)) {
      return task.acp.startConfig?.length ? `run\0${this.state.customModels?.join('\n') ?? ''}` : 'run'
    }
    const currentHash = this.configHashNow(false, task.acp.account)
    const liveCurrent =
      liveBound && ((live.configHash === currentHash && !this.liveMissingModels(task, live)) || !this.canReloadConfig(live))
    if (liveCurrent && !task.acp.startConfig?.length) return 'live'
    const accountId = task.acp.account
    let reportedAt = ''
    let customKey = ''
    if (accountId === undefined || accountId === this.agent.id) {
      const stored = this.state.catalogue
      if (this.loaded && stored && stored.definitionHash === this.definitionNow() && (stored.configHash ?? undefined) === currentHash) {
        reportedAt = stored.reportedAt
      }
      customKey = this.state.customModels?.join('\n') ?? ''
    } else {
      const peer = this.context.limits.accounts?.catalogue?.(accountId)
      reportedAt = peer?.catalogue?.reportedAt ?? ''
      customKey = peer?.customModels?.join('\n') ?? ''
    }
    return `${liveCurrent ? '1' : '0'}\0${currentHash ?? ''}\0${reportedAt}\0${customKey}`
  }

  /**
   * Projects the account's latest model catalogue onto a detached (or stale-process) native session, keeping a
   * disappeared current model visible with `unavailable` so the person can re-select without losing session history.
   */
  private projectedConfig(task: AcpTask): SessionConfigOption[] | undefined {
    const base = task.config
    if (task.acp.route || task.summary.modelRoute || this.routeChanges.has(task.summary.id)) return base
    const openedOnce = Boolean(base?.length || task.acp.acpSessionId || task.acp.earlierSessionIds?.length)
    if (!openedOnce) return base
    const modelIndex = base ? base.findIndex(option => option.category === 'model') : -1
    const taskModel = modelIndex >= 0 ? base![modelIndex]! : undefined
    const liveCurrent = this.liveHasCurrentConfig(task)
    if (liveCurrent && (!taskModel?.options.length || !task.acp.startConfig?.length)) return base
    const name = accountName(this.context, task.acp.account)
    const unavailableText = `${name} 当前没有这个模型，请重新选择`
    const { catalogue, customModels } = this.accountMoves.accountCatalogue(task.acp.account)
    const catModel = catalogue?.options.find(option => option.category === 'model' && option.options.length > 0)
    const pendingModel = task.acp.startConfig?.find(
      choice =>
        choice.category === 'model'
        || (taskModel !== undefined && choice.configId === taskModel.id)
        || (catModel !== undefined && choice.configId === catModel.id),
    )
    if (taskModel && taskModel.options.length > 0) {
      if (liveCurrent) {
        if (
          !pendingModel
          || taskModel.options.some(item => item.value === pendingModel.value)
          || customModels?.includes(pendingModel.value) === true
        )
          return base
        const projectedModel: SessionConfigOption = {
          ...taskModel,
          currentValue: pendingModel.value,
          options: [
            {
              value: pendingModel.value,
              name: pendingModel.label ?? pendingModel.value,
              unavailable: unavailableText,
            },
            ...taskModel.options,
          ],
        }
        return base!.map((option, index) => (index === modelIndex ? projectedModel : option))
      }
      if (!catModel) return base
      const wantedValue = pendingModel?.value ?? taskModel.currentValue
      if (!wantedValue) return base
      const wantedName = pendingModel?.label ?? taskModel.options.find(item => item.value === wantedValue)?.name ?? wantedValue
      const inCatalogue = catModel.options.some(item => item.value === wantedValue)
      const isCustom = !inCatalogue && customModels?.includes(wantedValue) === true
      const options = inCatalogue
        ? catModel.options
        : isCustom
          ? [{ value: wantedValue, name: wantedName }, ...catModel.options]
          : [{ value: wantedValue, name: wantedName, unavailable: unavailableText }, ...catModel.options]
      const projectedModel: SessionConfigOption = {
        ...taskModel,
        currentValue: wantedValue,
        options,
      }
      return base!.map((option, index) => (index === modelIndex ? projectedModel : option))
    }
    if (liveCurrent || !catModel) return base
    const matchedSummaryModel =
      task.summary.model !== undefined
        ? catModel.options.find(item => item.value === task.summary.model || item.name === task.summary.model)?.value
        : undefined
    const wantedValue = pendingModel?.value || taskModel?.currentValue || matchedSummaryModel || (task.summary.model ?? '')
    const wantedName =
      pendingModel?.label
      ?? (matchedSummaryModel ? catModel.options.find(item => item.value === matchedSummaryModel)?.name : undefined)
      ?? task.summary.model
      ?? wantedValue
    const inCatalogue = !wantedValue || catModel.options.some(item => item.value === wantedValue)
    const isCustom = !inCatalogue && customModels?.includes(wantedValue) === true
    const options = inCatalogue
      ? catModel.options
      : isCustom
        ? [{ value: wantedValue, name: wantedName }, ...catModel.options]
        : [{ value: wantedValue, name: wantedName, unavailable: unavailableText }, ...catModel.options]
    const projectedModel: SessionConfigOption = {
      ...catModel,
      ...(taskModel ? { id: taskModel.id, name: taskModel.name } : {}),
      currentValue: wantedValue,
      options,
    }
    const existing = base ?? []
    const followsModel = (option: SessionConfigOption) => option.category === 'thought_level' || option.category === 'model_config'
    const hasFollows = existing.some(followsModel)
    let dependent: SessionConfigOption[] = []
    if (!hasFollows && catalogue) {
      const targetModel = wantedValue && inCatalogue ? wantedValue : catModel.currentValue
      const perEntry = targetModel === catModel.currentValue ? undefined : catalogue.perModel.find(entry => entry.model === targetModel)
      const rawDependent =
        targetModel === catModel.currentValue
          ? catalogue.options.filter(followsModel)
          : perEntry !== undefined
            ? perEntry.options.filter(followsModel)
            : catalogue.options.filter(
                option =>
                  followsModel(option)
                  && (!this.selection.profile?.thinkingPerModel
                    || task.acp.startConfig?.some(choice => choice.configId === option.id) === true),
              )
      dependent = rawDependent.map(option => {
        const pending = task.acp.startConfig?.find(choice => choice.configId === option.id)
        return pending && option.options.some(item => item.value === pending.value) ? { ...option, currentValue: pending.value } : option
      })
    }
    if (modelIndex >= 0) {
      return [...existing.map((option, index) => (index === modelIndex ? projectedModel : option)), ...dependent]
    }
    return [...existing, projectedModel, ...dependent]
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
    const background = this.background.list(task)
    return structuredClone({
      summary: this.projected(task),
      approvals: this.requests.openApprovals(sessionId),
      liveText: segment?.text ?? '',
      cursor: task.revision,
      ...(fileChanges ? { fileChanges } : {}),
      ...(background.length ? { background: [...background] } : {}),
      ...(segment ? { liveMessageId: segment.id } : {}),
      ...(segment?.reasoning ? { liveReasoning: segment.reasoning, ...segment.reasoningTimer.live() } : {}),
      ...(active && run ? { activity: run.activity, ...run.clock.live() } : {}),
      ...(active && run?.lastOutputAt !== undefined ? { lastOutputAt: isoTime(run.lastOutputAt) } : {}),
      permission: this.permissionView(task),
      ...(active && run && this.turnSteering.steerable(run)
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
    const brief = replayBrief(task)
    task.acp.contextCleared = true
    // Reset before attaching: the new session can read a prompt through its bridge during session/new.
    this.leaveContext(task)
    const live = this.lives.get(task.summary.id)
    if (live?.mcp) {
      for (const lease of live.mcp) lease.close()
      delete live.mcp
    }
    const prior = task.acp.acpSessionId
    if (prior !== undefined) {
      const chosen = task.acp.startConfig ?? []
      const carried = (task.config ?? [])
        .filter(option => !isModeOption(task, option) && !chosen.some(choice => choice.configId === option.id))
        .map(option => ({
          configId: option.id,
          value: option.currentValue,
          ...(option.category ? { category: option.category } : {}),
          label: option.options.find(item => item.value === option.currentValue)?.name ?? option.currentValue,
        }))
      if (carried.length) task.acp.startConfig = [...chosen, ...carried]
      delete task.acp.acpSessionId
      retireSession(this.context, task.acp, prior, task.acp.account)
      preserveLegacyPlan(task)
      delete task.plan
      if (brief && !task.acp.brief) task.acp.brief = brief
      if (live?.sessions.get(prior) === task.summary.id) {
        live.sessions.delete(prior)
        live.nestedAntigravityChildren?.clear()
        live.standingBackgroundTasks?.clear()
        delete live.backgroundWork
        if (live.capabilities.close && !live.wire.stopping)
          void live.wire.request('session/close', { sessionId: prior }, this.limits.requestTimeoutMs).catch(() => {})
      }
    }
    this.touch(task)
    this.mark(task.summary.id)
  }

  /** What was read of the context the session leaves. Its window, counters and cost say nothing about the next one; `summary.usage` stays as the task's total. */
  private leaveContext(task: AcpTask): void {
    task.acp.contextEpoch = (task.acp.contextEpoch ?? 0) + 1
    for (const event of task.contextEvents ?? []) if (event.status === 'in_progress') event.status = 'unknown'
    if (task.summary.usage) task.acp.priorContextsUsage = structuredClone(task.summary.usage)
    delete task.acp.sessionUsage
    delete task.acp.sessionOriginUsage
    delete task.acp.sessionUnmeasuredOrigin
    delete task.acp.sessionCost
    delete task.acp.turnSessionTotals
    delete task.usageReport
    delete task.goal
    delete task.acp.outsideRead
    // A new context has seen no digest yet.
    delete task.acp.noteSent
  }

  /**
   * The harness went on in another session of its own (`SESSION_MOVED_UPDATE`): this session follows it there, and the one
   * left goes when this one is deleted. When the new one starts empty, the turn that emptied it shows the boundary.
   */
  private followSession(live: Live, task: AcpTask, run: Run | undefined, from: string, next: string, cleared: boolean): void {
    live.sessions.delete(from)
    live.sessions.set(next, task.summary.id)
    const bySession: Array<Map<string, unknown> | undefined> = [live.commandNames, live.processModes, live.latchMcp]
    for (const held of bySession) {
      if (!held?.has(from)) continue
      held.set(next, held.get(from))
      held.delete(from)
    }
    if (live.uiSession === from) live.uiSession = next
    task.acp.acpSessionId = next
    retireSession(this.context, task.acp, from, task.acp.account)
    if (run?.acpSessionId === from) run.acpSessionId = next
    if (!cleared) return
    const opener = run ? task.messages.findIndex(item => item.id === run.userMessageId && item.role === 'user') : -1
    // Outside a person's turn there is no message to show it on: the next one does, in a session of its own.
    if (!run || opener < 0) return this.clearContext(task)
    const brief = replayBrief(task)
    this.leaveContext(task)
    if (brief && !task.acp.brief) task.acp.brief = brief
    editableRow(task.messages, opener).freshContext = true
    prepareTurnUsage(task, run)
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
      sessionTmpDir: tmpRoot(this.context),
      ...(input.modelRoute ? { gatewayEnv: gatewayNames(this.context, input.modelRoute.wire) } : {}),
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

  async draftLaunch(input: Parameters<AgentRuntime['launchPreview']>[0]) {
    // The agent is given the registered path; configuration is looked up along it and along its real path.
    const given = await workspace(this.context, input.cwd)
    const cwd = await realpath(given)
    const passed = (await scopeOf(this.context, input, given))?.passed
    const project = await projectConfig(this.context, given, passed)
    const launch = this.currentLaunch(project, passed, input.modelRoute, startProcessMode(this.context, input.config))
    return { cwd, passed, launch }
  }

  commandCatalogueState(): { checked?: true; reportedAt?: string } | undefined {
    return this.commandReads.commandCatalogueState()
  }

  commandCatalogue(
    input: Parameters<NonNullable<Bridge['commandCatalogue']>>[0],
  ): Promise<{ sourceSessionId?: string; catalogue: HarnessCommandCatalogue } | undefined> {
    return this.commandReads.commandCatalogue(input)
  }

  latestCommandReport(
    accept?: (sourceSessionId: string) => boolean,
    verifySource?: (sourceSessionId: string) => Promise<boolean>,
  ): ReturnType<NonNullable<Bridge['latestCommandReport']>> {
    return this.commandReads.latestCommandReport(accept, verifySource)
  }

  catalogue(): HarnessCatalogue | undefined {
    return this.catalogueReads.catalogue()
  }

  serviceOptions(services: readonly ServiceDeclaration[]): ServiceModelOptions[] {
    return this.catalogueReads.serviceOptions(services)
  }

  promptCapabilities(): { images: boolean; text: boolean } | undefined {
    return this.catalogueReads.promptCapabilities()
  }

  catalogueRead(): CatalogueRead | undefined {
    return this.catalogueReads.catalogueRead()
  }

  readCatalogue(options: { auto: boolean; model?: string; before?: () => Promise<void> }): Promise<{ ran: boolean }> {
    return this.catalogueReads.readCatalogue(options)
  }

  ownMcp(): HarnessOwnMcp | undefined {
    return this.ownMcpReads.ownMcp()
  }

  quota(): HarnessQuota | undefined {
    return this.quotaReads.quota()
  }

  quotaRead(): HarnessQuotaRead | undefined {
    return this.quotaReads.quotaRead()
  }

  refreshQuota(options: { retry?: boolean; before?: () => Promise<void> } = {}): Promise<void> {
    return this.quotaReads.refreshQuota(options)
  }

  readOwnMcp(options: { before?: () => Promise<void> } = {}): Promise<void> {
    return this.ownMcpReads.readOwnMcp(options)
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
    const cwd = await makeTemporaryDirectory(this.context, 'logout-')
    try {
      const launch = this.currentLaunch(await projectConfig(this.context, cwd))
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
      await removeTemporaryDirectory(this.context, cwd).catch(() => {})
    }
    this.auth.forgetReports()
    this.quotaReads.quotaFacts.clear()
    delete this.state.quota
    this.writePump.markMeta()
    // Only processes whose sessions can be restored; another keeps its session, with the login it read when it started.
    for (const live of [...this.lives.values()])
      if (live.initialized && (live.capabilities.resume || live.capabilities.load) && !this.busy(live.key) && !live.wire.stopping)
        void live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
    this.notify()
  }

  // ---- earlier sessions of the agent ------------------------------------------------------------------------------

  listExternalSessions(): Promise<ExternalSessionList> {
    return this.externalSessions.listExternalSessions()
  }

  loadExternalSession(place: ExternalSessionPlace): Promise<ExternalSessionLoad> {
    return this.externalSessions.loadExternalSession(place)
  }

  closeExternalSession(loadId: string): Promise<void> {
    return this.externalSessions.closeExternalSession(loadId)
  }

  historyStore(): string {
    return this.externalSessions.historyStore()
  }

  agentSessionIds(): string[] {
    return this.externalSessions.agentSessionIds()
  }

  adoptExternalSession(input: ExternalSessionAdopt): Promise<Adopted> {
    return this.externalSessions.adoptExternalSession(input)
  }

  customModels(): string[] {
    return this.catalogueReads.customModels()
  }

  setCustomModels(models: readonly string[]): Promise<void> {
    return this.catalogueReads.setCustomModels(models)
  }

  /** The current definition's fingerprint, looked up at most every few seconds: every catalog asks. */
  definitionNow(fresh = false): string | undefined {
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

  /** Metadata-only fingerprint of the harness CLI's user configuration files (`CliStoreAccess.configDigest`). */
  configHashNow(_fresh = false, account?: string): string | undefined {
    const read = this.limits.storeAccess?.configDigest
    const presetId = this.selection.profile?.presetId
    if (!read || !presetId) return undefined
    try {
      // A removed account must still allow reading history and moving the session back to its owner.
      const peer = account !== undefined && account !== this.agent.id ? this.bindingOf(account) : undefined
      const target = peer ?? this.agent
      const inherited = { ...storeEnvironment(this.context, peer), ...(peer ? {} : this.agent.env) }
      return read({
        presetId,
        ...(target.accountDirectory !== undefined ? { accountDirectory: target.accountDirectory } : {}),
        inherited,
      })
    } catch {
      return undefined
    }
  }

  onCatalogueUpdated(): void {
    this.detailStaticCache.clear()
    for (const task of Object.values(this.state.tasks)) {
      if (task.acp.route || task.summary.modelRoute) continue
      const opened = Boolean(task.config?.length || task.acp.acpSessionId || task.acp.earlierSessionIds?.length)
      if (!opened) continue
      if (
        !task.config?.some(option => option.category === 'model')
        && !this.hasModelOption(this.accountMoves.accountCatalogue(task.acp.account).catalogue?.options)
      )
        continue
      this.dirtyStatic(task.summary.id)
      this.notify(task.summary.id)
    }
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
    return new AppError(409, 'agent-consultation-guard', '无法确认这次咨询只能回复文字，未发送问题。')
  }

  async createTask(raw: CreateTaskInput): Promise<{ sessionId: string }> {
    await this.ready()
    const input = withCliStartMode(raw)
    assertStart(input)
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

  private async createTaskOnce(input: CreateTaskInput, userText?: string): Promise<{ sessionId: string }> {
    await this.ready()
    assertStart(input)
    const mode = input.mode ?? 'agent'
    if (mode === 'chat') throw new AppError(400, 'mode-unsupported', `${this.agent.name} 只支持 Agent 模式`)
    if (mode !== 'agent') throw new AppError(400, 'invalid-mode', '对话模式必须是 chat 或 agent')
    if (typeof input.expectedLaunchHash !== 'string' || !input.expectedLaunchHash) {
      throw new AppError(409, 'l3-confirmation-missing', '此会话缺少启动记录，不能启动。')
    }
    const cwd = await workspace(this.context, input.cwd)
    const scope = await scopeOf(this.context, input, cwd)
    // Read before the receipt check: nothing may wait between that check and the reservation below, except for a start
    // that `creating` keeps to one per request.
    const project = await projectConfig(this.context, cwd, scope?.passed)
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
    this.commandReads.assertSendable(input.prompt)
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
    assertAskableMode(this.context, config)
    const launch = this.currentLaunch(project, scope?.passed, route, startProcessMode(this.context, config))
    if (launch.hash !== input.expectedLaunchHash) throw this.launchRefusal(input.expectedLaunchHash, launch, scope?.passed)
    const sessionId = `task-${randomUUID()}`
    // On record before anything starts: a session whose widening could not be written is not created.
    await auditCliStartMode(this.context, input, sessionId)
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
            startConfig: startChoices(config, this.state.catalogue, route ? this.catalogueReads.routedOptions(route) : undefined),
          }
        : {}),
      ...(route ? { route } : {}),
      ...(fork ? { fork } : {}),
      ...(input.seed ? { seed: input.seed, beforeSeededStart: input.beforeSeededStart } : {}),
      ...(input.firstStartGuard ? { firstStartGuard: input.firstStartGuard } : {}),
      ...(input.turnGuide ? { turnGuide: input.turnGuide } : {}),
      ...(input.ownTurns ? { ownTurns: true as const } : {}),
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
        if (!live.capabilities.additionalDirectories) throw foldersUnsupported(this.context, true)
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
    ownTurns?: true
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
      && (agentContext?.skillBodies?.length || this.proposals.proposing(agentContext) || create.workProposals || create.generativeUi)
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
          bindingHash: launch.bindingHash,
          ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
          ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
          ...(scope?.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
          ...(agentContext?.skillBodies?.length ? { skills: true as const } : {}),
          ...(this.proposals.proposing(agentContext) ? { proposals: true as const } : {}),
          ...(create.workProposals ? { workProposals: true as const } : {}),
          ...(create.workProposals && create.teamMember ? { teamMember: true as const } : {}),
          ...(create.generativeUi ? { generativeUi: true as const } : {}),
          ...(agentContext?.unattended ? { unattended: true as const } : {}),
          ...(agentContext?.brief ? { brief: agentContext.brief } : {}),
          ...(agentContext?.note ? { note: agentContext.note } : {}),
          ...(startConfig ? { startConfig } : {}),
          ...(this.configWrites.startLaunchThinking(startConfig, route?.model)
            ? { launchThinking: this.configWrites.startLaunchThinking(startConfig, route?.model)! }
            : {}),
          ...(route ? { route } : {}),
          leadContext: context,
          ...(attachments?.length ? { leadAttachments: attachments } : {}),
        },
      }
      this.writePump.changeReceipt(create.key, { taskId: sessionId, payloadHash: create.payloadHash, kind: 'create' })
      this.tools.set(sessionId, { seq: 0, calls: new Map() })
      this.mark(sessionId)
      this.notify(sessionId)
      try {
        await this.flush(sessionId)
      } catch (error) {
        this.undoCreate(sessionId, create.key)
        throw error
      }
      this.scheduleIdle(sessionId)
      return { sessionId }
    }
    create.authorizeConsultation?.()
    const run = this.reserve(sessionId, 1, context, create.userText)
    if (create.userText !== undefined) run.ownLength = create.userText.length + context.length - prompt.length
    if (create.firstStartGuard) run.needsToolGateway = true
    if (create.turnGuide) run.turnGuide = create.turnGuide
    if (create.ownTurns) run.ownTurns = true
    if (agentContext?.unattended) run.unattended = true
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
        bindingHash: launch.bindingHash,
        ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
        ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
        ...(scope?.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
        ...(agentContext?.skillBodies?.length ? { skills: true as const } : {}),
        ...(this.proposals.proposing(agentContext) ? { proposals: true as const } : {}),
        ...(create.workProposals ? { workProposals: true as const } : {}),
        ...(create.workProposals && create.teamMember ? { teamMember: true as const } : {}),
        ...(create.generativeUi ? { generativeUi: true as const } : {}),
        ...(create.pluginCreation ? { pluginCreation: true as const } : {}),
        // Whether or not it may propose: an unattended run also keeps Code's idle reclaim (`idleFor`).
        ...(agentContext?.unattended ? { unattended: true as const } : {}),
        ...(agentContext?.brief ? { brief: agentContext.brief } : {}),
        ...(agentContext?.note ? { note: agentContext.note } : {}),
        ...(startConfig ? { startConfig } : {}),
        ...(this.configWrites.startLaunchThinking(startConfig, route?.model)
          ? { launchThinking: this.configWrites.startLaunchThinking(startConfig, route?.model)! }
          : {}),
        ...(route ? { route } : {}),
        ...(fork ? { fork } : {}),
      },
    }
    this.writePump.changeReceipt(create.key, { taskId: sessionId, payloadHash: create.payloadHash, kind: 'create' })
    this.tools.set(sessionId, { seq: 1, calls: new Map() })
    this.mark(sessionId)
    this.notify(sessionId)
    try {
      await this.flush(sessionId)
    } catch (error) {
      this.undoCreate(sessionId, create.key)
      this.release(run)
      throw error
    }
    this.begin(run)
    return { sessionId }
  }

  /** A session that could not be recorded was never there: the same request creates it again. */
  private undoCreate(sessionId: string, key?: string): void {
    delete this.state.tasks[sessionId]
    if (key !== undefined) this.writePump.changeReceipt(key)
    this.tools.delete(sessionId)
    this.mark(sessionId)
    this.notify(sessionId)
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
      && (agentContext?.skillBodies?.length || this.proposals.proposing(agentContext) || create.workProposals || create.generativeUi)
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
        bindingHash: launch.bindingHash,
        ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
        ...(this.selection.profile ? { profilePresetId: this.selection.profile.presetId } : {}),
        ...(scope?.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
        ...(agentContext?.skillBodies?.length ? { skills: true as const } : {}),
        ...(this.proposals.proposing(agentContext) ? { proposals: true as const } : {}),
        ...(create.workProposals ? { workProposals: true as const } : {}),
        ...(create.workProposals && create.teamMember ? { teamMember: true as const } : {}),
        ...(create.generativeUi ? { generativeUi: true as const } : {}),
        // Whether or not it may propose: an unattended run also keeps Code's idle reclaim (`idleFor`).
        ...(agentContext?.unattended ? { unattended: true as const } : {}),
        ...(agentContext?.brief ? { brief: agentContext.brief } : {}),
        ...(agentContext?.note ? { note: agentContext.note } : {}),
        ...(startConfig ? { startConfig } : {}),
        ...(this.configWrites.startLaunchThinking(startConfig, route?.model)
          ? { launchThinking: this.configWrites.startLaunchThinking(startConfig, route?.model)! }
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
  async commitImport(task: AcpTask, create?: { key: string; payloadHash: string }): Promise<void> {
    const id = task.summary.id
    this.unpublishedImports.add(id)
    this.state.tasks[id] = task
    if (create) this.writePump.changeReceipt(create.key, { taskId: id, payloadHash: create.payloadHash, kind: 'create' })
    this.mark(id)
    try {
      await this.flush(id)
    } catch (error) {
      this.undoCreate(id, create?.key)
      throw error
    } finally {
      this.unpublishedImports.delete(id)
    }
    this.tools.set(id, { seq: 0, calls: new Map() })
    this.notify(id)
  }

  private async syncTurnSkills(task: AcpTask, owner: string | undefined, context: AgentExecutionContext): Promise<void> {
    if (!(task.acp.skills || task.acp.proposals) || !this.takesMcpServers()) return
    const prefix = owner ? `agent/${owner}/` : 'agent/'
    const personal = (context.skillBodies ?? []).filter(skill => skill.id.startsWith(prefix))
    const key = digest(personal)
    if (this.publishedSkills.get(task) === key) return
    await refreshPersonalSkills(skillsDirectory(this.options.dataDir, task.summary.id), personal)
    this.publishedSkills.set(task, key)
  }

  async prompt(sessionId: string, prompt: string, requestId: string, options: PromptOptions = {}): Promise<void> {
    await this.ready()
    return this.rows.using(sessionId, () => this.sendPrompt(sessionId, prompt, requestId, options))
  }

  private async sendPrompt(sessionId: string, prompt: string, requestId: string, options: PromptOptions): Promise<void> {
    assertPrompt(prompt, requestId, options.attachments)
    const userText = harnessPromptSource({ method: 'prompt', sessionId, requestId }, prompt)
    const key = digest(['prompt', sessionId, requestId])
    const attachments = checkedAttachments(options.attachments)
    const fileRefs = options.fileRefs ?? []
    const fresh = options.freshContext === true
    // The new context joins the hash only when asked, so receipts written before it existed still match.
    const payloadHash = digest(
      attachments.length
        || fileRefs.length
        || fresh
        || options.teamRequest
        || options.consultation
        || options.turnGuide
        || options.questionReply
        ? {
            prompt,
            ...(options.consultation ? { consultation: true } : {}),
            ...(options.model ? { model: options.model } : {}),
            ...(attachments.length ? { attachments } : {}),
            ...(fileRefs.length ? { fileRefs } : {}),
            ...(fresh ? { freshContext: true } : {}),
            ...(options.teamRequest ? { teamRequest: true } : {}),
            ...(options.turnGuide ? { turnGuide: digest(options.turnGuide) } : {}),
            ...(options.questionReply ? { questionReply: options.questionReply } : {}),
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
      await this.assertSaved(sessionId)
      await this.assertWorkspace(task)
      await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
      this.assertOpen()
      answered = repeated()
    }
    if (answered) return answered
    const task = this.task(sessionId)
    if (this.runs.has(sessionId) || task.summary.status === 'running' || task.summary.status === 'waiting-approval') {
      if (options.questionReply) throw new AppError(409, 'question-target-changed', '当前轮次已变化，请重新确认回答。')
      throw new AppError(409, 'task-running', '任务仍在运行，请等待完成或先取消')
    }
    this.assertNotChecking(sessionId)
    // An answer is worded by Latch, so whatever it starts with is no command.
    if (!options.questionReply) this.commandReads.assertSendable(prompt, task, this.boundNow(task))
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
    if (options.questionReply) {
      if (fresh || attachments.length || fileRefs.length) throw new AppError(400, 'question-invalid', '请单独提交回答。')
      context = codexQuestionReply(this.context, task, options.questionReply, 'new-turn', prompt, userText)
    }
    // A seeded session's first message carries its seed: sending it is what sends the seed.
    const seed = fresh ? '' : (task.acp.seed ?? '')
    const seedFrom = seed ? task.acp.seedFrom : undefined
    const waitingLead = fresh ? undefined : task.acp.leadContext
    const leadAttachments = fresh ? undefined : task.acp.leadAttachments
    const carried = seed + (waitingLead ? waitingTaskContext(waitingLead, options.waitingTask?.(waitingLead)) : '')
    options.authorizeConsultation?.()
    const run = this.reserve(sessionId, task.acp.turnSeq + 1, carried + context, options.questionReply ? undefined : userText)
    if (run.userText !== undefined) run.ownLength = run.userText.length + context.length - prompt.length
    if (options.turnGuide) run.turnGuide = options.turnGuide
    if (options.ownTurns) run.ownTurns = true
    if (options.unattended || options.agentContext?.unattended) run.unattended = true
    run.authorizeConsultation = options.authorizeConsultation
    if (options.consultation) run.recordConsultationGuard = options.recordConsultationGuard
    run.attachments = leadAttachments?.length ? [...leadAttachments, ...attachments] : attachments
    // Shown as starting from now on (`preparing`), while the process starts.
    this.notify(sessionId)
    /** Once the message is in the session: what becomes of it when it cannot be recorded. */
    let unrecorded: ((error: unknown) => void) | undefined
    const promise = (async () => {
      try {
        const supplied = options.agentContext
        const owner = task.summary.agent?.customAgentId
        const matchingOwner =
          owner && owner === supplied?.agent?.customAgentId
            ? owner
            : !owner && task.summary.agentPrivate && task.acp.proposals && supplied?.generalChat
              ? GENERAL_AGENT_ID
              : undefined
        const acceptsContext = Boolean(matchingOwner || (!owner && task.summary.agentPrivate && supplied && !supplied.agent))
        // The turn already holds the exclusive run slot. A replay, steer or rejected concurrent prompt
        // cannot change a server being used by a different turn.
        if (acceptsContext && supplied && (supplied.skillBodies !== undefined || fresh) && !options.consultation)
          await this.syncTurnSkills(task, matchingOwner, supplied)
        if (fresh) {
          // A bind already under way (a setting changed a moment ago) would put the old session back once it finished.
          for (let binding = this.attaching.get(sessionId); binding; binding = this.attaching.get(sessionId))
            await binding.promise.catch(() => {})
          const current = this.task(sessionId)
          this.clearContext(current)
          // Replace a pending brief too, even if the previous command never consumed it or reattaching fails.
          if (acceptsContext) {
            if (supplied?.brief) current.acp.brief = supplied.brief
            else delete current.acp.brief
            delete current.acp.note
          }
          // Both runners bind one native session per process. A fresh context needs a fresh process.
          const oldLive = this.lives.get(sessionId)
          const wire = this.selection.profile?.wire
          if (oldLive && (wire === 'codex' || wire === 'cursor')) await oldLive.wire.stop('stop', this.limits.stopGraceMs)
        }
        if (options.generativeUi && !options.consultation) await this.enableGenerativeUi(sessionId)
        // The digest as it stands now; a turn sends it only when it differs from the last one this context carried.
        if (acceptsContext && supplied?.note) this.task(sessionId).acp.note = joinNotes(this.task(sessionId).acp.note, supplied.note)
        // Reattach and confirm the mode before recording, so a refused turn leaves no side effects. A stop meanwhile is no
        // refusal: the prompt is recorded as sent and stopped before it reached the agent, as a new session's is.
        let binding = run.cancelRequested
          ? undefined
          : await this.attach(sessionId).catch((error: unknown) => {
              if (!run.cancelRequested || this.closed || !(error instanceof AppError && error.code === 'cancelled-before-send')) throw error
              return undefined
            })
        // An earlier warm or setting attach may have bound the session before a conversation reference was authorized (or
        // before its token was revoked). Reattach once so the tool gateway state is settled before recording the turn.
        if (binding && !run.cancelRequested && this.toolsStaleOn(binding.live) && this.canReloadConfig(binding.live)) {
          binding = await this.attach(sessionId).catch((error: unknown) => {
            if (!run.cancelRequested || this.closed || !(error instanceof AppError && error.code === 'cancelled-before-send')) throw error
            return undefined
          })
        }
        if (
          binding
          && !run.cancelRequested
          && !options.consultation
          && this.takesMcpServers()
          && !options.questionReply
          && promptMentionsConversationReference(prompt)
          && !binding.live.tools?.active()
          && this.options.toolGateway?.needsAttachment?.(sessionId) === true
        ) {
          if (!this.canReloadConfig(binding.live) && (binding.live.capabilities.resume || binding.live.capabilities.load))
            throw new AppError(409, 'harness-busy', '当前会话仍有未结束的后台执行，请稍后再发送会话引用。')
          throw new AppError(409, 'conversation-reference-unavailable', '会话引用工具不可用，未发送这条消息。')
        }
        this.assertOpen()
        const current = this.task(sessionId)
        this.assertUsable(current)
        if (binding && !options.questionReply) this.commandReads.assertSendable(prompt, current, binding)
        // A command goes alone: what the account before or the waiting task left goes on waiting for an ordinary message.
        // A rebuilt session's record stays with its first message, which is where the Host shows it.
        const held =
          carried !== ''
          && (!seed || seedFrom !== undefined)
          && binding !== undefined
          && this.commandReads.startsCommand(binding, current, prompt)
        if (held) {
          run.prompt = context
          run.attachments = attachments
        }
        current.acp.turnSeq = run.seq
        const before = { ...current.acp }
        unrecorded = error => this.unrecorded(run, key, prompt, before, error)
        run.userMessageId = randomUUID()
        const freshContext = current.acp.contextCleared === true
        delete current.acp.contextCleared
        if (!held) {
          delete current.acp.seed
          delete current.acp.seedFrom
          delete current.acp.leadContext
          delete current.acp.leadAttachments
        }
        // With the turn's own record: nothing between can clear it, and it marks no other turn.
        if (options.outsideContent) current.acp.outsideRead = true
        // Each turn owns its own checklist: preserve any legacy session-only plan on the prior turn, then clear `task.plan`.
        preserveLegacyPlan(current)
        delete current.plan
        current.messages.push({
          id: run.userMessageId,
          role: 'user',
          text: held ? prompt : seed + prompt,
          ...(options.questionReply ? { questionReplyTo: options.questionReply.messageId } : {}),
          ...(freshContext ? { freshContext: true as const } : {}),
          ...(seedFrom !== undefined && !held ? { accountSeed: { from: seedFrom, prefixLength: seed.length } } : {}),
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
        const expired = current.messages.findLastIndex(message => opensTurn(message) && ++count > CONTEXT_WINDOW_HISTORY_LIMIT)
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
        this.writePump.changeReceipt(key, { taskId: sessionId, payloadHash, kind: 'prompt' })
        this.tools.set(sessionId, { seq: run.seq, calls: new Map(), ...this.updateAppliers.leftTools(sessionId, run.seq) })
        this.updateAppliers.stray.delete(sessionId)
        this.plansById.delete(sessionId)
        this.mark(sessionId, { keepCaches: true })
        this.notify(sessionId)
        await this.flush(sessionId)
      } catch (error) {
        if (unrecorded) {
          unrecorded(error)
          throw error
        }
        this.release(run)
        this.notify(sessionId)
        throw notAccepted(error)
      }
      this.begin(run)
    })().finally(() => this.inflight.delete(key))
    this.inflight.set(key, { payloadHash, promise })
    return promise
  }

  /**
   * A message that could not be recorded was not sent: its turn ends there and says so, what was to go with it waits for
   * the next one again, and the same request sends it anew.
   */
  private unrecorded(run: Run, key: string, prompt: string, before: AcpRecord, error: unknown): void {
    this.writePump.changeReceipt(key)
    const task = this.state.tasks[run.taskId]
    if (task) {
      for (const name of ['seed', 'seedFrom', 'leadContext', 'leadAttachments', 'contextCleared'] as const)
        if (before[name] !== undefined) Object.assign(task.acp, { [name]: before[name] })
      const row = editableRow(
        task.messages,
        task.messages.findLastIndex(item => item.id === run.userMessageId),
      )
      row.text = prompt
      delete row.requestId
      delete row.accountSeed
      delete row.freshContext
    }
    this.finishTurn(run, 'failed', [`这条消息没有发出。${message(error)}`])
  }

  /**
   * What the session's agent reads of its team, beside its server, as the Host has it now: a lead's roster while its
   * agent may send work, a member's view while its team is at work; removed otherwise.
   */
  async teamChanged(sessionId: string): Promise<void> {
    const task = this.state.tasks[sessionId]
    if (!task?.acp.workProposals || !this.proposals.teamTools()) return
    await this.proposals.writeTeam(sessionId)
  }

  async titleChanged(sessionId: string): Promise<void> {
    await this.ready()
    const task = this.state.tasks[sessionId]
    if (task) await this.passTitle(task)
  }

  /**
   * The person's name for the session, for a harness that keeps names of its own. While its process does not have the
   * session open it waits for the end of the next turn. A harness that does not take it leaves Latch's as it is.
   */
  private async passTitle(task: AcpTask): Promise<void> {
    const binding = this.boundNow(task)
    const title = this.options.personTitle?.(task.summary.id)
    const { wire } = binding?.live ?? {}
    if (!binding || !wire?.renames || wire.stopping || !title || title === task.summary.title || this.passedTitles.get(task) === title)
      return
    this.passedTitles.set(task, title)
    try {
      await wire.request(SET_TITLE_METHOD, { sessionId: binding.acpSessionId, title }, this.limits.requestTimeoutMs)
    } catch (error) {
      this.limits.log(`${this.agent.name} 没有接受会话 ${task.summary.id} 的新名称：${clip(this.redact(message(error)), 200)}`)
    }
  }

  async markOutsideContent(sessionId: string, origin: MessageOrigin = 'mcp-prompt'): Promise<void> {
    await this.ready()
    return this.rows.using(sessionId, () => this.markRead(this.task(sessionId), origin))
  }

  private async markRead(task: AcpTask, origin: MessageOrigin): Promise<void> {
    const sessionId = task.summary.id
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
      const asked = [...this.requests.permissions.values()].filter(permission => permission.taskId === sessionId && permission.statusAfter)
      if (!asked.length || (options.runId !== undefined && task.summary.runId !== options.runId)) return false
      for (const permission of asked) this.requests.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
      await this.flush(sessionId).catch(() => {})
      if (this.writePump.failing(sessionId)) throw new AppError(503, 'storage-unavailable', '执行已停止，但取消状态未能持久化')
      return true
    }
    // Checked before anything awaits, so a turn that starts after this point is never the one cancelled.
    if (options.runId !== undefined && run.id !== options.runId) return false
    const hostStopping = options.reason === 'host-stopping'
    if (hostStopping && !run.cancelRequested) run.hostStopped = true
    // Only what the person asks for a second time in so many words: two plain cancels never end the process.
    if (options.force && run.cancelledAt !== undefined && this.clock() - run.cancelledAt >= FORCE_STOP_AFTER_MS) this.forceStop(run)
    else this.requestCancel(run, !hostStopping)
    // Acknowledged only once the agent settled the turn, or its process was stopped.
    await run.done
    if (this.writePump.failing(sessionId)) throw new AppError(503, 'storage-unavailable', '执行已停止，但取消状态未能持久化')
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
    const status = childRow(task, child)?.subagent?.status
    if (!child.cancellable || (status !== 'running' && status !== 'waiting')) return false
    child.stopping = true
    live.wire.notify('session/cancel', { sessionId: child.acpSessionId })
    for (const permission of [...this.requests.permissions.values()])
      if (permission.child === child)
        this.requests.closePermission(permission, CANCELLED_OUTCOME, { ...this.unanswered(), subagentStopped: true })
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(sessionId)
    return true
  }

  /** Stops one piece of the work in the background alone (`BackgroundWork.id`); the session's turn goes on. */
  async stopBackground(sessionId: string, workId: string): Promise<boolean> {
    await this.ready()
    return this.background.stop(this.task(sessionId), workId)
  }

  /** Lets the command an added message waits for go on in the background, so the Harness reads the message now. */
  async moveToBackground(sessionId: string, messageId: string): Promise<boolean> {
    await this.ready()
    return this.turnSteering.moveToBackground(this.task(sessionId), messageId)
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
      const index = topChildIndex(task, child)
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

  async checkPrompt(sessionId: string, prompt: string): Promise<void> {
    await this.ready()
    const task = this.task(sessionId)
    this.commandReads.assertSendable(prompt, task, this.boundNow(task))
  }

  /** The session on the process that has it open, if one does. */
  private boundNow(task: AcpTask): Binding | undefined {
    const live = this.lives.get(task.summary.id)
    const acpSessionId = task.acp.acpSessionId
    return live && acpSessionId && live.sessions.get(acpSessionId) === task.summary.id ? { live, acpSessionId } : undefined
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
    return this.rows.using(sessionId, () => this.turnSteering.steerWithAttachments(sessionId, prompt, requestId, refs, options))
  }

  approvals(): Approval[] {
    return this.requests.approvals()
  }

  decide(approvalId: string, decision: 'allow' | 'reject', options?: DecideOptions): Promise<boolean> {
    return this.requests.decide(approvalId, decision, options)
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
    const { summary, acp } = structuredClone({ summary: task.summary, acp: task.acp })
    delete this.state.tasks[sessionId]
    const receipts = Object.entries(this.state.receipts).filter(([, receipt]) => receipt.taskId === sessionId)
    for (const [key, receipt] of receipts)
      if (receipt.kind === 'create') this.writePump.changeReceipt(key, { ...receipt, deleted: true })
      else this.writePump.changeReceipt(key)
    this.mark(sessionId)
    try {
      await this.flush(sessionId)
    } catch (error) {
      // Its removal is not on record, so the session is still there, whole, and can be removed again.
      this.state.tasks[sessionId] = task
      for (const [key, receipt] of receipts) this.writePump.changeReceipt(key, receipt)
      this.mark(sessionId)
      this.notify(sessionId)
      throw error
    }
    this.fileTracking.dispose(sessionId)
    if (task.acp.skills || task.acp.proposals || task.acp.workProposals || task.acp.generativeUi)
      await removeSessionSkills(skillsDirectory(this.options.dataDir, sessionId)).catch((error: unknown) =>
        this.limits.log(`会话 ${sessionId} 的技能目录没能删除：${clip(this.redact(message(error)), 200)}`),
      )
    this.terminalHandoffs.delete(sessionId)
    this.commandCache.forget(sessionId)
    this.extensionReports.forget(sessionId)
    this.tools.delete(sessionId)
    this.updateAppliers.stray.delete(sessionId)
    this.plansById.delete(sessionId)
    this.modeReported(sessionId)
    this.configReads.configReports.delete(sessionId)
    this.settingsNotes.delete(sessionId)
    const compactionPrefix = `${sessionId}\0`
    for (const key of this.updateAppliers.compactions.keys())
      if (key.startsWith(compactionPrefix)) this.updateAppliers.compactions.delete(key)
    this.rowSnapshots.delete(sessionId)
    this.detailStaticCache.delete(sessionId)
    this.messagesRevisions.delete(sessionId)
    this.staticRevisions.delete(sessionId)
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
    this.sessionCleanup.forget(
      sessionId,
      agentSessionIds,
      cwd,
      !privateHome
        && (deletable === true
          || profile?.deleteMethod !== undefined
          || profile?.deleteCommand !== undefined
          || deletesWithoutStart(this.context)
          || (original && task.acp.imported !== undefined)),
      confirmedOf(acp),
      () => stillListed(this.context, { summary, acp }),
      privately,
      // Each native session is deleted in the store of the account it ran as.
      sessionId => (sessionId === acpSessionId ? acp.account : acp.sessionAccounts?.[sessionId]),
    )
  }

  /**
   * The mode this harness's own CLI is configured to start a session in `cwd` in, read from that CLI's own settings in a
   * reader process that starts no session. Undefined when Latch has no reader for this harness, the read fails or takes
   * too long, or what it says is no mode this computer would run: the start then keeps the strictest mode of the profile
   * that asks. Claude's own settings are the only ones read today (docs/HARNESSES.md#起始档).
   */
  async cliStartMode(cwd: string): Promise<{ mode: string; wider: boolean } | undefined> {
    if (!deletesWithoutStart(this.context) || !cwd.startsWith('/')) return undefined
    const store = new ClaudeStore(claudeEnvironment(this.context, 'start-mode'), CLI_START_MODE_TIMEOUT_MS)
    const settings = await store.settings(cwd).catch(() => undefined)
    return startModeOf(claudeStartMode(settings, this.profile), this.profile)
  }

  /** An imported session's original can be deleted with it, on request (`HistoryImportRule.deletes`). */
  deletesOriginal(): boolean {
    const rule = this.externalSessions.historyRule()
    return rule?.deletes === true && (this.selection.profile?.wire !== 'claude' || this.limits.claudeStore)
  }

  async classifyConfigChange(sessionId: string, configId: string, value: string): Promise<ConfigChangeClass> {
    await this.ready()
    const task = this.task(sessionId)
    if (configId === AUTO_CONTINUE_CONFIG_ID) return 'neutral'
    const option = this.projectedConfig(task)?.find(item => item.id === configId)
    if (!option) throw new AppError(404, 'config-not-found', '该会话没有这个设置项')
    if (!isModeOption(task, option)) return 'neutral'
    return classifyMode(this.profile, expectedMode(this.context, task) ?? option.currentValue, value)
  }

  async setConfig(sessionId: string, configId: string, value: string, options: SetConfigOptions = {}): Promise<void> {
    // Whether the change request has left for the agent: a refusal before that certainly did not apply.
    const reach = { sent: false }
    let mode = false
    try {
      await this.ready()
      await this.assertSaved(sessionId)
      this.assertNotChecking(sessionId)
      const task = this.task(sessionId)
      if (configId === AUTO_CONTINUE_CONFIG_ID && !options.account) {
        if (value !== 'true' && value !== 'false') throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
        this.assertUsable(task)
        options.authorize?.()
        reach.sent = true
        if (value === 'true') task.acp.autoContinue = true
        else delete task.acp.autoContinue
        this.touch(task, 'soon', { messagesUnchanged: true })
        this.mark(task.summary.id)
        this.notify(sessionId)
        await this.flush(task.summary.id)
        return
      }
      const option =
        this.projectedConfig(task)?.find(item => item.id === configId)
        ?? (configId === RESEED_CONFIG_ID && options.account?.reseed === true
          ? { id: RESEED_CONFIG_ID, name: '模型', category: 'model', currentValue: value, options: [{ value, name: value }] }
          : undefined)
      if (!option) throw new AppError(404, 'config-not-found', '该会话没有这个设置项')
      mode = isModeOption(task, option)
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
    if (options.account) return this.rows.using(sessionId, () => this.writeAccount(task, option, value, options, reach))
    const choice = option.category === 'model' && typeof value === 'string' ? parseModelChoice(value) : undefined
    if (choice) return this.rows.using(sessionId, () => this.routeMoves.writeRoute(task, option, choice, options, reach))
    const matched = typeof value === 'string' ? option.options.find(item => item.value === value) : undefined
    if (
      typeof value !== 'string'
      || !(matched !== undefined || this.accountMoves.isCustomModel(task, option, value))
      || (option.category === 'model' && matched?.unavailable !== undefined)
    )
      throw new AppError(400, 'config-value-invalid', (option.category === 'model' && matched?.unavailable) || '设置值不在可选范围内')
    this.assertUsable(task)
    const checkThinking = () => {
      if (option.category === 'model' || option.category === 'thought_level')
        assertGatewayThinking(
          this.context,
          task,
          option.category === 'model' ? value : undefined,
          option.category === 'thought_level' ? value : undefined,
        )
    }
    checkThinking()
    await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
    this.assertNotChecking(sessionId, mode)
    options.authorize?.()
    if (mode && this.configWrites.changesProcessMode(task, value)) {
      await this.assertWorkspace(task)
      this.assertNotChecking(sessionId, mode)
      return this.configWrites.writeProcessMode(task, value, options, reach)
    }
    if (!mode && option.source === 'launch') {
      await this.assertWorkspace(task)
      this.assertNotChecking(sessionId)
      return this.configWrites.writeLaunchThinking(task, option, value, options, reach)
    }
    const confirmedInTask = task.config?.some(item => item.id === configId && item.options.length > 0) === true
    if (option.currentValue === value && (mode || confirmedInTask)) {
      // Keep a pending start choice that already asks for this same value (e.g., after a deferred account move or
      // detached change): only a different draft choice is dropped when the person picks what the option already shows.
      const pendingSame = task.acp.startConfig?.some(
        choice => (choice.configId === configId || (mode && choice.configId === LADDER_MODE)) && choice.value === value,
      )
      const replaced = pendingSame ? false : forgetStartChoice(task, configId, mode)
      const thinkingReplaced =
        option.category === 'thought_level' && task.acp.routeThinking !== undefined && task.acp.routeThinking !== value
      if (thinkingReplaced) task.acp.routeThinking = value
      if ((mode && (task.acp.expectedMode !== value || task.acp.modeLimit !== undefined)) || replaced || thinkingReplaced) {
        if (mode) chooseMode(task, value, task.acp.modeLimit ?? expectedMode(this.context, task))
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(sessionId)
        await this.flush(task.summary.id)
      }
      return
    }
    const run = this.runs.get(sessionId)
    const activeLive = this.lives.get(sessionId)
    const deferForCursorTurn =
      this.selection.profile?.wire === 'cursor'
      && (this.busy(sessionId, mode)
        || task.summary.status === 'running'
        || task.summary.status === 'waiting-approval'
        || hasUnsettledChildren(activeLive, sessionId))
    const waits = run !== undefined && (!run.sent || this.selection.profile?.betweenTurns?.includes(configId) === true)
    if (waits || deferForCursorTurn) {
      // While a turn is attaching/starting (or the agent takes this setting between turns only, as Cursor's SDK runner does
      // every one), record the choice in `startConfig` instead of blocking or failing.
      return this.configWrites.deferChoice(
        task,
        {
          configId,
          value,
          category: option.category,
          label: option.options.find(item => item.value === value)?.name ?? value,
          currentLive: mode || confirmedInTask ? option.currentValue : undefined,
          isMode: mode,
        },
        options,
        reach,
      )
    }
    await this.assertWorkspace(task)
    // Preparation can yield to a config check; reserve the write only while its process is still free.
    this.assertNotChecking(sessionId, mode)
    this.enter(this.holds, sessionId)
    try {
      options.authorize?.()
      const live = this.lives.get(sessionId)
      const liveCurrent = this.liveHasCurrentConfig(task)
      const liveAttached =
        liveCurrent
        && live?.initialized === true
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
        && (!live || live.wire.stopping || this.canReloadConfig(live))
        && this.accountMoves.applyDetachedConfig(task, option, value)
      ) {
        if (live && !liveCurrent && !live.wire.stopping) {
          await live.wire.stop('stop', this.limits.stopGraceMs)
        }
        reach.sent = true
        this.configWrites.applyModel(task)
        this.touch(task)
        this.mark(task.summary.id)
        this.notify(sessionId)
        await this.flush(task.summary.id)
        return
      }
      // Before the session is opened, which would set the draft's choice for this option first, or refuse on it.
      const hadSessionBeforeAttach = task.acp.acpSessionId !== undefined
      const previousStart = task.acp.startConfig ? structuredClone(task.acp.startConfig) : undefined
      if (!mode && option.category === 'model') {
        const pendingModel = task.acp.startConfig?.find(choice => choice.category === 'model' || choice.configId === configId)
        if (pendingModel && pendingModel.value !== value) {
          const kept = (task.acp.startConfig ?? []).filter(choice => choice.category === 'mode' || choice.configId === LADDER_MODE)
          if (kept.length) task.acp.startConfig = kept
          else delete task.acp.startConfig
          this.touch(task)
          this.mark(task.summary.id)
          this.notify(sessionId)
          await this.flush(sessionId)
        } else {
          await this.configWrites.dropStartChoice(sessionId, configId, false)
        }
      } else {
        await this.configWrites.dropStartChoice(sessionId, configId, mode)
      }
      options.authorize?.()
      this.changingConfigs.set(sessionId, configId)
      let binding: Binding
      try {
        binding = await this.attach(sessionId)
      } finally {
        if (this.changingConfigs.get(sessionId) === configId) this.changingConfigs.delete(sessionId)
      }
      const currentTask = this.task(sessionId)
      const had = currentTask.acp.modeLimit ?? expectedMode(this.context, currentTask) ?? modeOption(currentTask)?.currentValue
      const liveOption =
        currentTask.config?.find(item => item.id === configId)
        ?? (option.category === 'model' ? currentTask.config?.find(item => item.category === 'model') : undefined)
      if (!mode && option.category === 'model' && (!liveOption || !liveOption.options.length)) {
        const label = option.options.find(item => item.value === value)?.name ?? value
        const others = (previousStart ?? []).filter(choice => choice.category === 'mode' || choice.configId === LADDER_MODE)
        currentTask.acp.startConfig = [...others, { configId: option.id, value, category: 'model', label }]
        if (!hadSessionBeforeAttach && !currentTask.acp.imported && !currentTask.acp.fork?.native) {
          binding.live.sessions.delete(binding.acpSessionId)
          delete currentTask.acp.acpSessionId
          retireSession(this.context, currentTask.acp, binding.acpSessionId, currentTask.acp.account)
          void binding.live.wire.stop('stop', this.limits.stopGraceMs)
        } else if (this.canReloadConfig(binding.live)) {
          void binding.live.wire.stop('stop', this.limits.stopGraceMs)
        }
        this.touch(currentTask)
        this.mark(currentTask.summary.id)
        this.notify(sessionId)
        await this.flush(sessionId)
        throw new AppError(
          409,
          'model-unavailable',
          `${this.agent.name} 当前未返回可选的模型列表，已记录所选模型「${clip(label, 64)}」，请稍后重试。`,
        )
      }
      if (
        !mode
        && option.category === 'model'
        && liveOption
        && !liveOption.options.some(item => item.value === value)
        && !this.accountMoves.isCustomModel(currentTask, liveOption, value)
      ) {
        const label = option.options.find(item => item.value === value)?.name ?? value
        throw new AppError(409, 'model-unavailable', `${this.agent.name} 现在没有模型「${clip(label, 64)}」，请重新选择。`)
      }
      const activeOption = liveOption ?? option
      const legacy = legacySelector(currentTask, activeOption)
      const { method, params } =
        legacy && activeOption.category !== 'model'
          ? { method: 'session/set_mode', params: { sessionId: binding.acpSessionId, modeId: value } }
          : configWrite(this.context, currentTask, binding.acpSessionId, activeOption, value)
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
          const target =
            current.config?.find(item => item.id === activeOption.id)
            ?? (activeOption.category === 'model' ? current.config?.find(item => item.category === 'model') : undefined)
          if (target) target.currentValue = value
        }
        if (mode && !current.acp.drift) chooseMode(current, value, had)
        if (
          option.category === 'thought_level'
          && current.acp.routeThinking !== undefined
          && current.config?.find(item => item.id === configId)?.currentValue === value
        )
          current.acp.routeThinking = value
        this.configWrites.applyModel(current)
        this.touch(current)
        this.mark(current.summary.id)
        this.notify(sessionId)
        await this.flush(current.summary.id)
        if (current.acp.drift) throw permissionDrift()
        // A legacy agent that has not reported yet is checked again before the next prompt. One that reports a mode
        // wider than the requested one did not take it, and a turn must not go on in the mode the owner moved away from.
        const answered = change?.reported === undefined ? 'neutral' : classifyMode(this.profile, value, change.reported)
        if (answered === 'wider') this.unverifiedChange(current, value)
      }
      if (!mode) await apply()
      else {
        const from = expectedMode(this.context, currentTask) ?? modeOption(currentTask)?.currentValue
        await this.changeMode(sessionId, [from, value], apply)
      }
    } finally {
      this.leave(this.holds, sessionId)
      this.scheduleIdle(sessionId)
    }
  }

  readConfig(sessionId: string, configId: string, value: string): Promise<ConfigReading> {
    return this.configReads.readConfig(sessionId, configId, value)
  }

  assertNotChecking(sessionId: string, ownsModeWrite = false): void {
    if (
      this.checking.has(sessionId)
      || (!ownsModeWrite && this.modeWrites.has(sessionId))
      || this.processModeChanges.has(sessionId)
      || this.launchThinkingChanges.has(sessionId)
      || this.routeChanges.has(sessionId)
    )
      throw new AppError(409, 'config-check-running', '正在确认设置，结束后再试。')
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
    const name = accountName(this.context)
    const move = options.account!
    const fromAccount = task.acp.account
    const toAccount = move.id === this.agent.id ? undefined : move.id
    const syntheticReseed = option.id === RESEED_CONFIG_ID
    // Starting anew on the same identity (`reseed`) grants no account or model change, so every ACP Harness may recover here.
    const recoverHere =
      move.reseed === true
      && !move.sameStore
      && fromAccount === toAccount
      && !task.acp.route
      && option.currentValue === value
      && !!move.seed
    if (!this.selection.profile?.accountSwitch && !recoverHere)
      throw new AppError(409, 'account-switch-unsupported', `${name} 的会话不能换账号，新开一个会话。`)
    if (option.category !== 'model') throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    const binding = this.bindingOf(toAccount)
    const toName = binding?.name ?? name
    const choice = syntheticReseed ? undefined : parseModelChoice(value)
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
    const wanted = syntheticReseed ? '' : choice?.kind === 'own' ? choice.value : value
    const own = leaving ? (this.state.catalogue?.options.find(item => item.category === 'model') ?? option) : option
    // Another account can offer models this one does not: the Host checks them against that account's list, and the
    // move is refused and undone below when the new process does not land on the model.
    if (
      wanted
      && fromAccount === toAccount
      && !own.options.some(item => item.value === wanted)
      && !option.options.some(item => item.value === wanted)
      && !this.accountMoves.isCustomModel(task, own, wanted)
    )
      throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    this.assertUsable(task)
    const folders = storedFolders(task.acp)
    const project = await projectConfig(this.context, task.acp.cwd, folders)
    try {
      await this.assertLaunch(task.acp.cwd, confirmedOf(task.acp), undefined, { preloaded: project })
    } catch (error) {
      // The account it runs as is gone: what the owner's definition was when it moved must still be what it is now.
      if (!(error instanceof AppError && error.code === 'harness-account-unavailable') || !task.acp.accountBase) throw error
      const base = this.currentLaunch(project, folders, from, task.acp.launchMode)
      const recordedDefinition = task.acp.definitionHash ?? task.acp.launchHash
      const canMigrate = Boolean(this.agent.migratedFrom)
      const earlierBase = canMigrate ? earlierLaunch(this.context, project, folders, from, task.acp.launchMode) : undefined
      const legacyOwnerConfirmed =
        task.acp.bindingHash === undefined
          ? {
              ...confirmedOf(task.acp),
              account: undefined,
              ...(task.acp.definitionHash === undefined ? { launchHash: task.acp.accountBase } : {}),
            }
          : undefined
      if (
        base.definitionHash !== recordedDefinition
        && base.hash !== task.acp.accountBase
        && (task.acp.bindingHash === undefined || base.bindingHash !== task.acp.bindingHash)
        && (!legacyOwnerConfirmed
          || !matchesLegacyCompatibleLaunch(this.context, base.command, this.agent.args, this.selection, legacyOwnerConfirmed, project))
        && (!earlierBase
          || (earlierBase.definitionHash !== recordedDefinition
            && earlierBase.hash !== task.acp.accountBase
            && (task.acp.bindingHash === undefined || earlierBase.bindingHash !== task.acp.bindingHash)))
      )
        throw definitionChanged()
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
      bindingHash: acp.bindingHash,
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
      goal: task.goal,
    }
    // Between the harness's login and a service, one that resumes a session only where it began carries it instead; a
    // session that opens anew needs no carry.
    const carry = sameStore && leaving && gateway?.carriesAcrossLogin === true
    const targetAccount = this.accountMoves.accountCatalogue(toAccount)
    const deferred =
      !syntheticReseed && !carry && targetAccount.catalogue
        ? resolveAccountConfig(this.context, task, targetAccount.catalogue, wanted, {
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
        acp.definitionHash = launch.definitionHash
        acp.bindingHash = launch.bindingHash
        acp.launchHash = launch.hash
        if (leaving || wanted !== option.currentValue) delete acp.launchThinking
        if (!sameStore) {
          if (acp.acpSessionId !== undefined) {
            const left = acp.acpSessionId
            if (live?.sessions.get(left) === id) live.sessions.delete(left)
            retireSession(this.context, acp, left, before.account)
            delete acp.acpSessionId
          }
          delete acp.sessionUsage
          delete acp.sessionOriginUsage
          delete acp.sessionUnmeasuredOrigin
          delete acp.sessionCost
          delete acp.turnSessionTotals
          delete acp.noteSent
          delete task.plan
          delete task.goal
          const brief = replayBrief(task)
          if (brief && !acp.brief) acp.brief = brief
          if (before.acpSessionId === undefined && before.seed !== undefined && !reseed) {
            acp.seed = before.seed
            if (before.seedFrom !== undefined) acp.seedFrom = before.seedFrom
            if (before.outsideRead) acp.outsideRead = true
          } else if (move.seed) {
            acp.seed = move.seed
            acp.seedFrom = accountName(this.context, before.account)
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
        this.configWrites.applyModel(task)
        const seeded = !sameStore && acp.seed !== undefined ? ' · 带文字记录' : ''
        reach.sent = true
        await this.recordMove(task, `账号改为 ${clip(this.redact(toName), 80)}${seeded}`)
        return
      } catch (error) {
        if (!moved) throw error
        const restored = await this.accountMoves.restoreAccount(id, before, option.id).then(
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
      acp.definitionHash = launch.definitionHash
      acp.bindingHash = launch.bindingHash
      acp.launchHash = launch.hash
      // Thinking set for the model stays with it; another model, or the harness's own login, has its own default.
      if (leaving || wanted !== option.currentValue) delete acp.launchThinking
      const kept = (acp.startConfig ?? []).filter(item => item.category !== 'model' && item.configId !== option.id)
      if (!sameStore) {
        // A new native session gets what the person chose on the old one, as a new context does.
        const chosen = new Set(kept.map(item => item.configId))
        for (const current of task.config ?? []) {
          if (current.category === 'model' || isModeOption(task, current) || chosen.has(current.id)) continue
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
          retireSession(this.context, acp, left, before.account)
          delete acp.acpSessionId
        }
        delete acp.sessionUsage
        delete acp.sessionOriginUsage
        delete acp.sessionUnmeasuredOrigin
        delete acp.sessionCost
        delete acp.turnSessionTotals
        delete acp.noteSent
        delete task.plan
        delete task.goal
        const brief = replayBrief(task)
        if (brief && !acp.brief) acp.brief = brief
        if (before.acpSessionId === undefined && before.seed !== undefined && !reseed) {
          acp.seed = before.seed
          if (before.seedFrom !== undefined) acp.seedFrom = before.seedFrom
          if (before.outsideRead) acp.outsideRead = true
        } else if (move.seed) {
          acp.seed = move.seed
          acp.seedFrom = accountName(this.context, before.account)
          if (move.seedOutside) acp.outsideRead = true
        } else {
          delete acp.seed
          delete acp.seedFrom
        }
      }
      const modelOption = leaving ? own : option
      const modelChoice =
        !syntheticReseed && wanted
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
      const landed = syntheticReseed
        ? true
        : wanted
          ? now?.currentValue === wanted
          : !leaving || now === undefined || now.currentValue !== leftValue
      if (!landed) throw new AppError(409, 'model-unverified', `${toName} 没有换到所选模型。`)
      if (sameStore && !carry && before.acpSessionId !== undefined && current.acp.acpSessionId !== before.acpSessionId)
        throw new AppError(409, 'harness-session-lost', `${toName} 没有接上原来的会话。`)
      if (leaving) delete current.summary.modelRoute
      if (toAccount) current.summary.account = toAccount
      else delete current.summary.account
      this.configWrites.applyModel(current)
      const seeded = !sameStore && move.seed ? ' · 带文字记录' : ''
      delete current.acp.accountMove
      delete current.acp.routeMove
      await this.recordMove(current, `账号改为 ${clip(this.redact(toName), 80)}${seeded}`)
    } catch (error) {
      if (!moved) throw error
      const restored = await this.accountMoves.restoreAccount(id, before, option.id).then(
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

  /** Records a move with the row that says so. One that cannot be recorded is taken back, and the row with it. */
  async recordMove(task: AcpTask, text: string): Promise<void> {
    const id = randomUUID()
    task.messages.push({ id, role: 'system', text, createdAt: this.now() })
    this.touch(task)
    this.mark(task.summary.id)
    try {
      await this.flush(task.summary.id)
    } catch (error) {
      task.messages.splice(
        task.messages.findLastIndex(item => item.id === id),
        1,
      )
      throw error
    }
    this.notify(task.summary.id)
  }

  // ---- task state -------------------------------------------------------------------------------------------

  async ready(): Promise<void> {
    await this.start()
    this.assertOpen()
  }

  assertOpen(): void {
    if (this.closed) throw new AppError(503, 'runtime-closed', '运行节点已关闭')
  }

  /** Before anything is done in a session that could not be saved: refused, unless it can be saved now. */
  private async assertSaved(sessionId: string): Promise<void> {
    if (this.writePump.failing(sessionId)) await this.flush(sessionId)
  }

  task(id: string): AcpTask {
    const task = Object.hasOwn(this.state.tasks, id) ? this.state.tasks[id] : undefined
    if (!task || this.unpublishedImports.has(id)) throw new AppError(404, 'task-not-found', '找不到该任务')
    return task
  }

  dirtyMessages(taskId: string): void {
    this.messagesRevisions.set(taskId, (this.messagesRevisions.get(taskId) ?? 0) + 1)
  }

  dirtyStatic(taskId: string): void {
    this.staticRevisions.set(taskId, (this.staticRevisions.get(taskId) ?? 0) + 1)
    this.detailStaticCache.delete(taskId)
  }

  touch(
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
    if (write === 'soon') this.writePump.mark(task.summary.id, { keepCaches: true })
    if (!options?.messagesUnchanged) this.dirtyMessages(task.summary.id)
    if (!options?.staticUnchanged) this.dirtyStatic(task.summary.id)
  }

  /** A turn whose running output may wait for `lag`: nothing about it is being stopped, woken or queued. */
  batchable(run: Run | undefined): run is Run {
    return run !== undefined && !run.cancelRequested && !run.reactivePhase && !run.queue
  }

  /**
   * Running output reached the session's rows in place, so whatever reads or settles them next sees it; the session's
   * revision, snapshot and notice follow (`OUTPUT_NOTIFY_MS`). `dirty` is false when the output changed nothing.
   */
  lag(task: AcpTask, dirty: boolean, row?: Message): void {
    const taskId = task.summary.id
    const steps = Math.ceil((row?.tool?.output?.length ?? 0) / OUTPUT_NOTIFY_UNITS)
    const wait = Math.min(OUTPUT_NOTIFY_MS * Math.max(1, steps), OUTPUT_NOTIFY_MOST_MS)
    const due = performance.now() + wait
    const pending = this.lagging.get(taskId)
    if (pending) {
      pending.dirty ||= dirty
      if (pending.due <= due) return
      clearTimeout(pending.timer)
    }
    const timer = setTimeout(() => this.catchUp(taskId), wait)
    timer.unref()
    this.lagging.set(taskId, { task, timer, due, dirty: pending?.dirty ?? dirty })
  }

  private catchUp(taskId: string): void {
    const pending = this.lagging.get(taskId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.lagging.delete(taskId)
    if (this.state.tasks[taskId] !== pending.task) return
    if (pending.dirty) {
      this.touch(pending.task, 'progress', { staticUnchanged: true })
      this.writePump.markProgress(taskId)
    }
    this.notify(taskId)
  }

  /** For a caller that records and announces the session itself. The rows it changed show from here on. */
  dropLag(taskId: string): void {
    const pending = this.lagging.get(taskId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.lagging.delete(taskId)
    if (pending.dirty) this.dirtyMessages(taskId)
  }

  notify(sessionId?: string): void {
    this.notifications.notify(sessionId)
  }

  securityEvent(event: HarnessSecurityEvent): void {
    try {
      this.options.securityEvent?.(event)
    } catch {
      /* The Host audits these; a failure never blocks the session. */
    }
  }

  enter(counts: Map<string, number>, key: string): void {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  leave(counts: Map<string, number>, key: string): void {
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

  async assertWorkspace(task: AcpTask): Promise<void> {
    if (!(await stillListed(this.context, task))) throw workspaceChanged()
  }

  // ---- permission profile ---------------------------------------------------------------------------------------

  /** Why a new session's launch is not the previewed one: its definition, the folders it passes, or the project configuration. */
  private launchRefusal(expected: string, launch: Launch, passed: LaunchFolders | undefined): AppError {
    const previewed = this.previews.get(expected)
    if (!previewed || previewed.definitionHash !== launch.definitionHash) return definitionChanged()
    return previewed.folders === foldersKey(passed) ? projectConfigChanged(this.context) : workspaceChanged()
  }

  /**
   * What a new process would launch now. The resolved path is part of the fingerprint, and so is the digest of
   * `project`; without project configuration both hashes are the definition's.
   */
  currentLaunch(project?: ProjectConfig, passed?: LaunchFolders, route?: ModelRoute, mode?: string, account?: string): Launch {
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
    return launchOf(this.context, command, this.agent.args, this.selection, project, passed, route, mode, this.bindingOf(account))
  }

  /**
   * The binding of the account `id` a session runs as; undefined for this definition itself. One the Host no longer
   * offers (removed, turned off, another preset) refuses, so nothing runs as an account the person took away.
   */
  bindingOf(id: string | undefined): AccountBindingRecord | undefined {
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

  /** A token for one process of the session `key`, kept so that nothing the process says repeats it. */
  private openGateway(key: string, route: ModelRoute): ModelGatewayLease {
    const gateway = this.options.modelGateway
    if (!gateway) throw new AppError(503, 'model-gateway-unavailable', `Latch 现在不能转发模型请求，${this.agent.name} 没有启动。`)
    const lease = gateway.open({ sessionId: key, route })
    this.rememberToken(lease.token)
    return lease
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
    notes.push(
      `这一轮没有经过 Latch：${accountName(this.context, live.account)} 可能用了它自己的登录或配置，这一轮的内容可能发给了别的服务。`,
    )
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
    const allowed = gatewayThinkingAllowed(this.context, task, modelValue ?? null)
    const selectingInitialModel = task.acp.startConfig?.some(
      choice => choice.category === 'model' || choice.configId === options.find(option => option.category === 'model')?.id,
    )
    if (task.acp.routeModelSet && !selectingInitialModel && task.acp.route && gateway?.via === 'launch' && gateway.thinkingAllowed) {
      const reported = options.find(option => option.category === 'thought_level')
      const prior = task.acp.routeThinking ?? task.config?.find(option => option.category === 'thought_level')?.currentValue
      if (allowed && reported && !gatewayThinkingAllowed(this.context, task, modelValue ?? null, reported.currentValue))
        task.acp.routeThinking = clip(reported.currentValue, 200)
      else if (prior && !gatewayThinkingAllowed(this.context, task, modelValue ?? null, prior)) task.acp.routeThinking = prior
      else if (
        allowed
        && reported?.options.some(item => item.value === reported.currentValue)
        && gatewayThinkingAllowed(this.context, task, modelValue ?? null, reported.currentValue)
      )
        task.acp.routeThinking = reported.currentValue
    }
    const hidden = task.acp.route && gateway?.via === 'launch' ? gateway.hiddenConfig : undefined
    const governed = governedThinking(this.context, task, modelValue, lease)
    const modes = withProcessMode(
      this.context,
      this.lives.get(task.summary.id),
      task.acp.acpSessionId,
      options.flatMap(option => {
        if (hidden?.includes(option.id)) return []
        if (option.category !== 'thought_level') return [option]
        if (!allowed) return []
        const choices = option.options.filter(item => gatewayThinkingAllowed(this.context, task, modelValue ?? null, item.value))
        if (!choices.length) return []
        if (!governed) return [{ ...option, options: choices }]
        const declared = declaredThinking({ ...option, options: choices }, governed.levels, governed.fallback)
        noteGatewayThinking(lease, governed, declared?.currentValue)
        return declared ? [declared] : []
      }),
    )
    if (governed && !options.some(option => option.category === 'thought_level')) noteGatewayThinking(lease, governed, undefined)
    return withLaunchThinking(
      this.context,
      task.acp.route && gateway && lease
        ? routedOptions(modes, lease.models, gateway.via, gateway.via === 'launch' ? gateway.models : undefined, task.acp.route.wire)
        : modes,
      this.launchThinkingChanges.get(task.summary.id)?.selected ?? task.acp.launchThinking,
    )
  }

  /**
   * Checks a session's Host-governed launch contract (confirmed program, definition, folders, route, process mode and
   * account binding) without locking out active sessions over project-level file edits. Pass `strictProjectConfig` only
   * where a process snapshot's exact project digest must match (draft command caching, cold-delete skip, pre-task start).
   */
  async assertLaunch(
    cwd: string,
    confirmed: Confirmed,
    nextMode?: string,
    options?: { preloaded?: ProjectConfig; strictProjectConfig?: boolean },
  ): Promise<Launch> {
    assertConfirmed(confirmed)
    assertAccountWorkspace(this.envAccount(confirmed.account), cwd, confirmed.folders?.paths)
    const canCarryMoved = !confirmed.account || Boolean(this.agent.migratedFrom)
    if (options?.strictProjectConfig) {
      const project = options.preloaded ?? (await projectConfig(this.context, cwd, confirmed.folders))
      const launch = this.currentLaunch(project, confirmed.folders, confirmed.route, confirmed.launchMode, confirmed.account)
      if (
        launch.hash === confirmed.launchHash
        || this.carryCompatible(confirmed, launch, project)
        || (canCarryMoved && this.carryMoved(confirmed, launch, project))
      )
        return nextMode === undefined
          ? launch
          : launchOf(
              this.context,
              launch.command,
              this.agent.args,
              this.selection,
              project,
              confirmed.folders,
              confirmed.route,
              nextMode,
              this.bindingOf(confirmed.account),
            )
      throw launch.definitionHash === (confirmed.definitionHash ?? confirmed.launchHash)
        || (confirmed.bindingHash !== undefined && launch.bindingHash === confirmed.bindingHash)
        ? projectConfigChanged(this.context)
        : definitionChanged()
    }
    const launch = this.currentLaunch(options?.preloaded, confirmed.folders, confirmed.route, confirmed.launchMode, confirmed.account)
    const recorded = confirmed.definitionHash ?? confirmed.launchHash
    if (
      launch.definitionHash !== recorded
      && !this.carryCompatibleDefinition(confirmed, launch)
      && (!canCarryMoved || !this.carryMovedDefinition(confirmed))
    ) {
      throw definitionChanged()
    }
    return nextMode === undefined
      ? launch
      : launchOf(
          this.context,
          launch.command,
          this.agent.args,
          this.selection,
          options?.preloaded,
          confirmed.folders,
          confirmed.route,
          nextMode,
          this.bindingOf(confirmed.account),
        )
  }

  async sessionStopReason(sessionId: string): Promise<string | undefined> {
    await this.ready()
    if (!Object.hasOwn(this.state.tasks, sessionId)) return undefined
    const { message: last } = await this.taskMessage(sessionId, 'latest')
    if (last?.errorCode === 'harness-session-lost') return 'harness-session-lost'
    try {
      this.assertUsable(this.task(sessionId))
      return undefined
    } catch (error) {
      if (
        error instanceof AppError
        && (error.code === 'permission-drift' || error.code === 'agent-definition-changed' || error.code === 'l3-confirmation-missing')
      )
        return error.code
      return undefined
    }
  }

  /**
   * Input to an existing session: refused after drift, without a launch on record, or once the definition changed.
   */
  assertUsable(task: AcpTask): void {
    if (task.acp.drift) throw permissionDrift()
    const confirmed = confirmedOf(task.acp)
    assertConfirmed(confirmed)
    let account: AccountBindingRecord | undefined
    let accountUnavailable = false
    try {
      account = this.bindingOf(confirmed.account)
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'harness-account-unavailable')) throw error
      accountUnavailable = true
    }
    const recorded = task.acp.definitionHash ?? task.acp.launchHash
    const legacyLaunchHash = accountUnavailable ? task.acp.accountBase : task.acp.launchHash
    const current = this.currentLaunch(
      undefined,
      confirmed.folders,
      confirmed.route,
      confirmed.launchMode,
      accountUnavailable ? undefined : confirmed.account,
    )
    if (
      current.definitionHash === recorded
      || (task.acp.definitionHash === undefined && legacyLaunchHash !== undefined && current.hash === legacyLaunchHash)
    )
      return
    if (task.acp.bindingHash !== undefined && current.bindingHash === task.acp.bindingHash) return
    const legacyConfirmed =
      accountUnavailable && task.acp.definitionHash === undefined
        ? legacyLaunchHash !== undefined
          ? { ...confirmed, account: undefined, launchHash: legacyLaunchHash }
          : undefined
        : accountUnavailable
          ? { ...confirmed, account: undefined }
          : confirmed
    if (
      legacyConfirmed
      && matchesLegacyCompatibleLaunch(this.context, current.command, this.agent.args, this.selection, legacyConfirmed, undefined, account)
    )
      return
    const earlier = earlierLaunch(this.context, undefined, confirmed.folders, confirmed.route, confirmed.launchMode, account)
    if (
      earlier
      && (earlier.definitionHash === recorded
        || (legacyLaunchHash !== undefined && earlier.hash === legacyLaunchHash)
        || (task.acp.bindingHash !== undefined && earlier.bindingHash === task.acp.bindingHash))
    )
      return
    throw definitionChanged()
  }

  /**
   * Carries forward sessions whose owner-confirmed execution binding (`command`, `args`, `env`, `accountDirectory`,
   * `sharedSessions`, `presetId`) is unchanged, when only Host profile metadata (`profileVersion`, `inheritEnv`,
   * `programs`) or CLI background `runningCode` evolved.
   */
  private carryCompatible(confirmed: Confirmed, launch: Launch, project: ProjectConfig | undefined): boolean {
    const account = this.bindingOf(confirmed.account)
    // With `strictProjectConfig`, the recorded full launch hash must match the exact current project digest and session parts.
    if (confirmed.bindingHash !== undefined && launch.bindingHash !== confirmed.bindingHash) return false
    if (
      !matchesLegacyCompatibleLaunch(this.context, launch.command, this.agent.args, this.selection, confirmed, project, account, {
        strictFullHash: true,
      })
    )
      return false
    const base = confirmed.account ? this.currentLaunch(project, confirmed.folders, confirmed.route, confirmed.launchMode) : undefined
    for (const task of Object.values(this.state.tasks)) {
      if (task.acp.launchHash !== confirmed.launchHash) continue
      task.acp.launchHash = launch.hash
      task.acp.definitionHash = launch.definitionHash
      task.acp.bindingHash = launch.bindingHash
      if (base && task.acp.accountBase !== undefined) task.acp.accountBase = base.hash
      this.mark(task.summary.id)
    }
    return true
  }

  private carryCompatibleDefinition(confirmed: Confirmed, launch: Launch): boolean {
    const recorded = confirmed.definitionHash ?? confirmed.launchHash
    const account = this.bindingOf(confirmed.account)
    const sameBinding =
      confirmed.bindingHash !== undefined
        ? launch.bindingHash === confirmed.bindingHash
        : matchesLegacyCompatibleLaunch(this.context, launch.command, this.agent.args, this.selection, confirmed, undefined, account)
    if (!sameBinding) return false
    for (const task of Object.values(this.state.tasks)) {
      const taskRecorded = task.acp.definitionHash ?? task.acp.launchHash
      if (taskRecorded !== recorded && (confirmed.bindingHash === undefined || task.acp.bindingHash !== confirmed.bindingHash)) continue
      try {
        const taskFolders = storedFolders(task.acp)
        const taskLaunch = this.currentLaunch(undefined, taskFolders, task.acp.route, task.acp.launchMode, task.acp.account)
        if (task.acp.account && task.acp.accountBase !== undefined) {
          task.acp.accountBase = this.currentLaunch(undefined, taskFolders, task.acp.route, task.acp.launchMode).hash
        }
        task.acp.launchHash = taskLaunch.hash
        task.acp.definitionHash = taskLaunch.definitionHash
        task.acp.bindingHash = taskLaunch.bindingHash
        this.mark(task.summary.id)
      } catch {
        // Another session's removed account or unsupported route must not block this session from migrating.
      }
    }
    return true
  }

  /**
   * A session confirmed on exactly the definition this one was moved from goes on with this one.
   */
  private carryMoved(confirmed: Confirmed, launch: Launch, project: ProjectConfig | undefined): boolean {
    const earlier = earlierLaunch(
      this.context,
      project,
      confirmed.folders,
      confirmed.route,
      confirmed.launchMode,
      this.bindingOf(confirmed.account),
    )
    if (!earlier || earlier.hash !== confirmed.launchHash) return false
    const base = confirmed.account ? this.currentLaunch(project, confirmed.folders, confirmed.route, confirmed.launchMode) : undefined
    for (const task of Object.values(this.state.tasks)) {
      if (task.acp.launchHash !== confirmed.launchHash) continue
      // The record alone: the session did nothing, so its place in the list and its revision stay.
      task.acp.launchHash = launch.hash
      task.acp.definitionHash = launch.definitionHash
      task.acp.bindingHash = launch.bindingHash
      if (base && task.acp.accountBase !== undefined) task.acp.accountBase = base.hash
      this.mark(task.summary.id)
    }
    return true
  }

  private carryMovedDefinition(confirmed: Confirmed): boolean {
    const recorded = confirmed.definitionHash ?? confirmed.launchHash
    const earlier = earlierLaunch(
      this.context,
      undefined,
      confirmed.folders,
      confirmed.route,
      confirmed.launchMode,
      this.bindingOf(confirmed.account),
    )
    if (
      !earlier
      || (earlier.definitionHash !== recorded
        && earlier.hash !== confirmed.launchHash
        && (confirmed.bindingHash === undefined || earlier.bindingHash !== confirmed.bindingHash))
    )
      return false
    for (const task of Object.values(this.state.tasks)) {
      const taskRecorded = task.acp.definitionHash ?? task.acp.launchHash
      if (taskRecorded !== recorded && (confirmed.bindingHash === undefined || task.acp.bindingHash !== confirmed.bindingHash)) continue
      try {
        const taskFolders = storedFolders(task.acp)
        const taskLaunch = this.currentLaunch(undefined, taskFolders, task.acp.route, task.acp.launchMode, task.acp.account)
        if (task.acp.account && task.acp.accountBase !== undefined) {
          task.acp.accountBase = this.currentLaunch(undefined, taskFolders, task.acp.route, task.acp.launchMode).hash
        }
        task.acp.launchHash = taskLaunch.hash
        task.acp.definitionHash = taskLaunch.definitionHash
        task.acp.bindingHash = taskLaunch.bindingHash
        this.mark(task.summary.id)
      } catch {
        // Another session's removed account or unsupported route must not block this session from migrating.
      }
    }
    return true
  }

  private permissionView(task: AcpTask): SessionPermission {
    const expected = expectedMode(this.context, task)
    const known = knownModes(this.profile)
    return {
      level: 'L3',
      enforcer: 'NONE',
      readback:
        modeOption(task)?.source === 'launch'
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
    const pi = this.externalSessions.piPlace()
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
  async verifyMode(
    taskId: string,
    binding: Binding,
    signal: AbortSignal,
    remainingMs?: (ceilingMs: number, method: string) => number,
  ): Promise<void> {
    const task = this.task(taskId)
    const expected = expectedMode(this.context, task)
    if (expected === undefined) return
    const option = modeOption(task)
    const flag = this.selection.profile?.processMode?.only
    const launched = !flag || (expected === flag) === (binding.live.launchMode === flag)
    // A mode the Harness's own policy forbids (a mark of Latch's own wire) is never asked for: the person sees why.
    const forbidden = option?.options.find(value => value.value === expected)?.unavailable
    if (forbidden && option?.currentValue !== expected) {
      this.securityEvent({ type: 'permission-unverified', sessionId: taskId })
      throw new AppError(409, 'permission-unverified', `${forbidden}，未发送本轮输入。请在「权限」里换一档。`)
    }
    if (launched && option && (option.currentValue !== expected || this.unconfirmed.has(taskId) || this.unsaidModes.has(taskId))) {
      try {
        await this.applyMode(taskId, binding, option, expected, signal, remainingMs)
        this.unsaidModes.delete(taskId)
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (error instanceof ConnectionClosed || error instanceof ConnectionStopping) throw error
        if (error instanceof RequestTimeout) {
          if (this.lives.get(taskId) === binding.live) this.lives.delete(taskId)
          await binding.live.wire.stop('stop', this.limits.stopGraceMs)
          throw this.handshakeTimeout(error.method, Math.min(this.limits.configTimeoutMs, this.limits.requestTimeoutMs))
        }
        // Any other failure leaves the mode unconfirmed, which refuses the turn below.
      }
    }
    const current = this.state.tasks[taskId]
    if (current?.acp.drift) throw permissionDrift()
    const confirmed = !this.unconfirmed.has(taskId) && !this.unsaidModes.has(taskId)
    if (launched && current && confirmed && modeOption(current)?.currentValue === expected) return
    this.securityEvent({ type: 'permission-unverified', sessionId: taskId })
    throw new AppError(409, 'permission-unverified', `无法确认 ${this.agent.name} 已进入预期的权限模式，未发送本轮输入。`)
  }

  async applyMode(
    taskId: string,
    binding: Binding,
    option: SessionConfigOption,
    value: string,
    signal: AbortSignal,
    remainingMs?: (ceilingMs: number, method: string) => number,
  ): Promise<void> {
    const legacy = legacySelector(this.task(taskId), option)
    const agentValue = this.selection.profile?.processMode?.agentMode?.(value) ?? value
    const method = legacy ? 'session/set_mode' : 'session/set_config_option'
    const timeoutMs = remainingMs ? remainingMs(this.limits.configTimeoutMs, method) : this.limits.configTimeoutMs
    await this.changeMode(taskId, [value, option.currentValue], async () => {
      const result = await binding.live.wire.request(
        method,
        legacy
          ? { sessionId: binding.acpSessionId, modeId: agentValue }
          : { sessionId: binding.acpSessionId, configId: option.id, value: agentValue },
        timeoutMs,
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

  /** The agent said which mode the session is in. */
  private modeReported(taskId: string): void {
    this.unconfirmed.delete(taskId)
    this.unsaidModes.delete(taskId)
  }

  /**
   * A mode the agent reported. Wider than the expected one, or while Latch changes the mode wider than both the mode left
   * and the one requested, ends the session's input for good, except by what the person did in this turn: a command of
   * their own, or an answer that let the harness switch its mode.
   */
  private observeMode(task: AcpTask, before: string | undefined, value: string): void {
    const taskId = task.summary.id
    const changes = this.changes.get(taskId)
    for (const change of changes ?? []) change.reported = value
    if (value === before || task.acp.drift || this.quiet.has(taskId)) return
    const { modeLimit, modeBefore } = task.acp
    const chosen = expectedMode(this.context, task)
    const expected = chosen ?? before
    const run = this.runs.get(taskId)
    const answered = run?.modeAllowed === 'next'
    if (answered) run.modeAllowed = 'reported'
    // The mode before the plan the person let it leave: the one chosen before that if they chose the plan, and the chosen
    // one if the harness entered it by itself.
    const plan = plansIn(this.profile, before)
    const back = answered && plan !== false ? { mode: modeLimit ?? (chosen === before ? modeBefore : chosen) } : undefined
    if (!changes?.size && this.followsMode(task, before, value, answered, back)) return
    const allowed = changes?.size ? [...changes].flatMap(change => change.allowed) : [expected]
    if (allowed.every(mode => classifyMode(this.profile, mode, value) === 'wider')) {
      // Where the profile does not say that it was a plan, the chosen mode is the only one sure to be no wider.
      const keeps = (plan ? back?.mode : undefined) ?? chosen ?? modeLimit ?? before
      if (changes?.size || !this.personWidens(task, keeps, value)) this.drift(task, expected, value)
      return
    }
    // A stricter mode is kept until the next prompt sets the expected one again. With none to set, the mode the harness
    // left is as far as it may go back by itself.
    if (chosen !== undefined || before === undefined || changes?.size) return
    task.acp.modeLimit = before
    this.mark(taskId)
  }

  /**
   * The person put the session in this mode, by a command of the harness's own (`/plan`) or by an answer that let it switch
   * (`answered`): the next prompts keep it. It is never wider than the mode chosen in Latch, to which the harness may also
   * return by itself, as some do once a plan is approved. An answer that lets it leave its plan (`back`) takes it as far as
   * the mode before that, or where its answers say it goes on (`planAsk.upTo`). A mode a process is launched in is not
   * followed: the next launch would not be in it.
   */
  private followsMode(task: AcpTask, before: string | undefined, value: string, answered: boolean, back?: { mode?: string }): boolean {
    const chosen = expectedMode(this.context, task)
    const limit = task.acp.modeLimit ?? chosen ?? before
    const typed = this.runs.get(task.summary.id)?.nativeCommand === true
    if ((!typed && !answered && task.acp.modeLimit === undefined) || this.selection.profile?.processMode) return false
    const reaches = (mode: string | undefined) => mode !== undefined && classifyMode(this.profile, mode, value) !== 'wider'
    if (!reaches(limit) && !(back && (reaches(back.mode) || reaches(this.profile?.planAsk?.upTo)))) return false
    // Where nobody chose a mode, one the harness moves to by itself is not recorded as chosen.
    if (typed || chosen !== undefined) chooseMode(task, value, before)
    // A way back is left to a harness that entered a stricter mode, not to one that went on from its plan in it.
    const entered = limit !== undefined && classifyMode(this.profile, limit, value) === 'stricter' && !(back && chosen !== undefined)
    if (entered) task.acp.modeLimit = limit
    else delete task.acp.modeLimit
    this.mark(task.summary.id)
    return true
  }

  /**
   * What the person did in this turn went wider than they chose in Latch: a command of the harness's own (an `/undo` back to
   * before the plan), or an answer that let it leave the plan. It is not the agent that did, so only this turn ends: the
   * next prompt sets `chosen` again and reads it back. Not where that cannot be done, for a mode a process is launched in or
   * one that is no longer reported, and not where only Latch sets the mode.
   */
  private personWidens(task: AcpTask, chosen: string | undefined, value: string): boolean {
    const taskId = task.summary.id
    const run = this.runs.get(taskId)
    if (!(run?.nativeCommand || run?.modeAllowed) || chosen === undefined || value === UNREPORTED_MODE) return false
    if (this.selection.profile?.processMode || this.profile?.latchModes) return false
    const had = expectedMode(this.context, task)
    if (had !== chosen) chooseMode(task, chosen, had)
    const [from, to] = [clip(chosen, 64), clip(value, 64)]
    const what = run.modeAllowed
      ? `你允许后，${this.runAccountName(run)} 把权限换到了比 ${from} 更宽的 ${to}`
      : `这条命令把权限从 ${from} 换到了更宽的 ${to}`
    this.endWidened(task, run, value, `${what}，已取消本轮并拒绝挂起的询问。下一条消息会先换回 ${from}；要用 ${to}，请先在「权限」里选它。`)
    return true
  }

  /**
   * A call by which the harness lets its model leave the plan the person chose, for the rest of the turn and without asking
   * or reporting it (`HarnessProfile.readModeSwitch`): the turn ends, and the next prompt sets the chosen mode again.
   */
  private watchPlan(task: AcpTask, run: Run, toolCallId: string): void {
    const read = this.selection.profile?.readModeSwitch
    const chosen = expectedMode(this.context, task)
    if (!read || run.cancelRequested || chosen === undefined || !plansIn(this.profile, chosen)) return
    const call = this.tools.get(task.summary.id)?.calls.get(toolCallId)
    const value = call && call.status !== 'failed' ? read(call) : undefined
    if (value === undefined || plansIn(this.profile, value)) return
    this.unsaidModes.add(task.summary.id)
    const [from, to] = [clip(chosen, 64), clip(value, 64)]
    const what = `${this.runAccountName(run)} 的模型自己把模式从 ${from} 换到了更宽的 ${to}`
    this.endWidened(task, run, value, `${what}，已取消本轮并拒绝挂起的询问。下一条消息仍在 ${from} 里；要用 ${to}，请先在「权限」里选它。`)
  }

  /** Ends this turn alone for going wider than the person chose: the next prompt goes out in a mode that was set again. */
  private endWidened(task: AcpTask, run: Run, value: string, note: string): void {
    const taskId = task.summary.id
    this.rejectWaiting(taskId)
    if (!run.cancelRequested) run.notes.push(note)
    this.requestCancel(run, true)
    this.touch(task)
    this.mark(taskId)
    this.notify(taskId)
    this.securityEvent({ type: 'permission-drift', sessionId: taskId, observedHash: sha256Hex(value) })
  }

  /** Without a chosen mode a session goes on from the mode it was just opened in: a limit from before holds only below it. */
  private opensInMode(taskId: string): void {
    const task = this.state.tasks[taskId]
    if (task?.acp.modeLimit === undefined || expectedMode(this.context, task) !== undefined) return
    const mode = modeOption(task)?.currentValue
    if (mode !== undefined && classifyMode(this.profile, task.acp.modeLimit, mode) === 'stricter') return
    delete task.acp.modeLimit
    this.mark(taskId)
  }

  /** The agent's full option list, from a notification or a set response; its mode is checked like any report. */
  private reportConfig(task: AcpTask, items: unknown[]): void {
    this.configReads.configReported(task.summary.id)
    const prior = modeOption(task)
    // An agent may send its first configOptions after opening with only legacy selectors.
    const legacy =
      task.config?.filter(item => (item.id === 'mode' || item.id === 'model') && !item.source && legacySelector(task, item)) ?? []
    const folded = mergeSelectors(items, legacy, latchMarks(this.context), hiddenConfig(this.context))
    task.config = this.offered(task, folded.options)
    task.acp.configSource = 'options'
    task.acp.legacySelectors = folded.legacySelectors
    this.catalogueReads.noteModelOptions(task, task.config)
    // An agent that opened on another model reports the route's once the start switches to it.
    if (task.acp.route && task.acp.startConfig)
      this.catalogueReads.noteServiceOptions(task, task.config, this.lives.get(task.summary.id)?.gateway)
    // ACP makes the category optional, so an option once known as the mode keeps that role under its id.
    if (prior && !modeOption(task)) {
      const same = task.config.find(item => item.id === prior.id)
      if (same) same.category = 'mode'
    }
    this.configWrites.applyModel(task)
    const run = this.runs.get(task.summary.id)
    if (run?.sent) {
      try {
        assertGatewayThinking(this.context, task)
      } catch (error) {
        if (!(error instanceof AppError)) throw error
        if (!run.cancelRequested) {
          run.notes.push(`${error.message} 已请求停止本轮。`)
          run.live?.gateway?.close()
          this.requestCancel(run, true)
        }
      }
    }
    const mode = modeOption(task)
    // A carried legacy mode is still selectable. Only a fresh report can confirm its value or settle a change.
    if (mode && folded.legacySelectors?.includes(mode.id)) return
    const after = mode?.currentValue
    if (after !== undefined) {
      this.modeReported(task.summary.id)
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

  /** Before a cancel, which would answer them as cancelled. */
  private rejectWaiting(taskId: string): void {
    for (const permission of [...this.requests.permissions.values()]) {
      if (permission.taskId === taskId) this.requests.closePermission(permission, rejection(permission.visible), this.unanswered())
    }
  }

  /** `subagent`: the name of the subagent that reported the mode, when it was not the session's own agent. */
  drift(task: AcpTask, expected: string | undefined, observed: string, subagent?: string): void {
    const taskId = task.summary.id
    task.acp.drift = { at: this.now(), observed: clip(observed, 64) }
    task.summary.permissionDrift = true
    this.rejectWaiting(taskId)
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

  // ---- persistence: memory is authoritative, snapshots are written in order and coalesced -------------------

  mark(taskId: string, options?: { keepCaches?: boolean }): void {
    this.writePump.mark(taskId, options)
  }

  flush(taskId?: string): Promise<void> {
    return this.writePump.flush(taskId)
  }

  // ---- turns --------------------------------------------------------------------------------------------------

  reserve(taskId: string, seq: number, prompt: string, userText?: string): Run {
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

  private release(run: Run): void {
    clearTimeout(run.graceTimer)
    stopInPromptSubagentPoll(run)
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
  abandonTurn(run: Run, error: unknown): void {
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
      step(() => stopInPromptSubagentPoll(run))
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
          for (const permission of [...this.requests.permissions.values()])
            if (permission.taskId === run.taskId) this.requests.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
        })
        step(() => {
          const task = this.state.tasks[run.taskId]
          if (task && run.segment) this.updateAppliers.settleSegment(run, task, 'failed')
        })
        step(() => {
          const task = this.state.tasks[run.taskId]
          if (!task) return
          const at = this.now()
          const unknown = task.messages.flatMap(item =>
            toolRowMayHaveRun(item) ? [{ messageId: item.id, name: item.tool?.title ?? item.toolName ?? 'tool' }] : [],
          )
          for (const [index, stored] of task.messages.entries()) {
            if (!unsettled(stored, true)) continue
            const row = editableRow(task.messages, index)
            if (row.subagent) settleSubagent(row, at, true)
            else settleToolMessage(row, at)
          }
          task.summary.status = 'failed'
          // As when the process dies under a turn: what was sent may have taken effect, so nothing retries it by itself.
          task.summary.runOutcome = abandoned
          if (run.end || unknown.length) task.summary.runEnd = runEndRecord(run.end ?? 'turn-ended', at, unknown)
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

  /**
   * The session on its process, and a record of its folders as they are before the turn. In a large project that takes
   * as long as a start, so the two go side by side; the process waits only until the Host's modules know of the run,
   * which settles what tools it is offered. Nothing is sent before both are done. Undefined: stopped before the start.
   */
  private async openTurn(run: Run, task: AcpTask): Promise<Binding | undefined> {
    const attach = async (): Promise<Binding | undefined> => {
      // A process whose gateway token stopped working, because the service's settings changed, is replaced before the
      // next turn: its successor gets a token for the service as it is now, or the turn says why it cannot.
      const stale = this.lives.get(run.taskId)
      if (stale?.gateway && !stale.gateway.active() && !stale.wire.stopping) await stale.wire.stop('stop', this.limits.stopGraceMs)
      // Binding also confirms the permission mode, right before the prompt is written.
      return run.cancelRequested ? undefined : this.attach(run.taskId)
    }
    if (task.summary.mode === 'chat' || !this.fileTracking.active) return attach()
    const show = (phase: 'tracking' | 'starting') => {
      if (run.cancelRequested || run.activity.phase === phase) return
      this.phase(run, phase)
      this.notify(run.taskId)
    }
    const folders = task.summary.folders?.length ? task.summary.folders : [{ id: 'default', path: task.acp.cwd }]
    let recorded = false
    let recording = Promise.resolve()
    show('tracking')
    await new Promise<void>(announced => {
      recording = this.fileTracking.start(run.taskId, run.id, folders, announced).finally(() => {
        recorded = true
        announced()
      })
    })
    if (!this.lives.get(run.taskId)?.initialized) show('starting')
    const opening = attach()
    void opening.then(
      () => {
        if (!recorded) show('tracking')
      },
      () => {},
    )
    await recording
    show('starting')
    return opening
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
      const opened = await this.openTurn(run, task)
      if (!opened || run.cancelRequested) {
        status = 'cancelled'
        return
      }
      let binding = opened
      if (this.toolsStaleOn(binding.live) && this.canReloadConfig(binding.live)) binding = await this.attach(run.taskId)
      if (run.cancelRequested) {
        status = 'cancelled'
        return
      }
      run.live = binding.live
      delete binding.live.warmOnly
      if (run.ownTurns) binding.live.ownTurns = true
      else delete binding.live.ownTurns
      run.acpSessionId = binding.acpSessionId
      this.holdIdle(binding.live)
      const fork = this.state.tasks[run.taskId]?.acp.fork
      // The agent forked its own record of the source: the Host's text record of it is not sent as well.
      if (fork?.native && run.seq === 1) run.prompt = (fork.instead ?? '') + run.prompt.slice(fork.prefixLength)
      // A new session's first message was checked before its process could list what it takes.
      if (run.seq === 1) this.commandReads.assertSendable(run.prompt, task, binding)
      const { commands: policy, commandsWithoutContext, keepLeadingSlashCommand, commandsAnywhere } = this.selection.profile ?? {}
      const named = commandCall(policy, run.prompt)?.name
      const nativeCommand = this.commandReads.startsCommand(binding, task, run.prompt)
      if (nativeCommand) run.nativeCommand = true
      if (nativeCommand && this.commandReads.ownCommandThat('clears', binding, task, run.prompt)) run.clearsContext = true
      if (nativeCommand && this.commandReads.ownCommandThat('renames', binding, task, run.prompt)) run.renames = true
      // A command goes alone, so the agent reads it as one, and the brief stays pending for the next ordinary prompt. An
      // agent that takes a command from the first block (`keepLeadingSlashCommand`) gets what Latch adds after it.
      const contextAfter = named !== undefined && keepLeadingSlashCommand === true && !commandsWithoutContext?.includes(named)
      const alone = nativeCommand && !contextAfter
      const names =
        commandsAnywhere && new Set([...commandsAnywhere, ...(binding.live.commandNames?.get(binding.acpSessionId)?.keys() ?? [])])
      const plain = (added: string): string => (names ? withoutCommands(added, names) : added)
      const addedLength = run.prompt.length - (run.ownLength ?? run.prompt.length)
      const content = await this.turnSteering.inputBlocks(
        run,
        binding.live,
        nativeCommand ? commandText(policy, run.prompt) : plain(run.prompt.slice(0, addedLength)) + run.prompt.slice(addedLength),
        run.attachments ?? [],
      )
      const brief = alone ? undefined : this.state.tasks[run.taskId]?.acp.brief
      const pendingNote = alone ? undefined : this.state.tasks[run.taskId]?.acp.note
      const note = pendingNote && pendingNote.key !== this.state.tasks[run.taskId]?.acp.noteSent ? pendingNote : undefined
      const lead = [brief, note].flatMap(block =>
        block ? [{ type: 'text', text: plain(block.segments.map(segment => segment.text).join('\n')) }] : [],
      )
      if (
        !alone
        && !run.recordConsultationGuard
        && task.acp.generativeUi
        && (binding.live.uiSession !== binding.acpSessionId || binding.live.wire.mcpDisabled)
      ) {
        lead.push({ type: 'text', text: GENERATIVE_UI_FENCE_HINT })
      }
      if (task.acp.pluginCreation && !alone) lead.push({ type: 'text', text: PLUGIN_CREATION_GUIDE })
      const tail = run.turnGuide && !alone ? [{ type: 'text' as const, text: plain(`\n\n${run.turnGuide}`) }] : []
      const blocks = lead.length || tail.length ? (contextAfter ? [...content, ...lead, ...tail] : [...lead, ...content, ...tail]) : content
      if (run.cancelRequested) {
        status = 'cancelled'
        return
      }
      assertGatewayThinking(this.context, task)
      if (run.attachments?.length) attachmentsReach(binding.live)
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
      prepareTurnUsage(task, run)
      if (this.selection.profile?.reactiveSubagentWakeup) {
        const place = ensureSubagentPlace(this.context, task, run)
        if (place && binding.acpSessionId && (hadAcpSession || task.acp.turnSeq > 1)) {
          const size = await readAntigravityParentSize(place, binding.acpSessionId)
          if (run.cancelRequested) {
            status = 'cancelled'
            return
          }
          if (size !== undefined && size > 0) run.parentLogStartOffset = size
        }
      }
      if (!run.recordConsultationGuard && this.state.tasks[run.taskId]?.acp.startConfig?.length) {
        const lateRefused = await this.applyStart(run.taskId, binding, this.lifetime.signal)
        if (lateRefused) throw lateRefused
        await this.verifyMode(run.taskId, binding, this.lifetime.signal)
        if (run.cancelRequested) {
          status = 'cancelled'
          return
        }
      }
      // What the agent may do with its team from this turn on is on disk before the turn is sent.
      const roster = this.proposals.teamWritten(run.taskId)
      if (roster) {
        await roster
        if (run.cancelRequested) {
          status = 'cancelled'
          return
        }
      }
      run.before = beforeTurn(task)
      const busy = this.selection.profile?.promptBusy
      const send = (): Promise<unknown> => {
        run.sent = true
        if (binding.live.gateway) {
          run.gatewayMark = binding.live.gateway.requests()
          // Requests between turns belong to none; this turn counts from here.
          binding.live.gateway.takeTurn()
        }
        this.phase(run, 'model')
        this.notify(run.taskId)
        const promptTurn = this.selection.profile?.promptSteer ? ({} as PromptTurn) : undefined
        const ask = (): Promise<unknown> =>
          binding.live.wire.request(
            'session/prompt',
            { sessionId: binding.acpSessionId, prompt: blocks },
            undefined,
            undefined,
            promptTurn || this.selection.profile?.reactiveSubagentWakeup ? result => this.onPromptResult(run, answer, result) : undefined,
            {
              ...(run.userText === undefined ? {} : { userText: run.userText }),
              ...(run.userMessageId
                ? {
                    messageId: run.userMessageId,
                    steerDelivery: state => state === 'not-delivered' && this.turnSteering.openerDropped(run),
                  }
                : {}),
            },
          )
        const answer: Promise<unknown> = busy ? sendWhenFree(run, busy, ask) : ask()
        if (!promptTurn) return answer
        promptTurn.current = answer
        run.promptTurn = promptTurn
        return awaitPromptTurn(promptTurn)
      }
      const answered = send()
      if (brief) this.briefSent(run, brief)
      if (note) this.noteSent(run, note)
      let result = await answered.catch(async (error: unknown) => {
        if (!this.forgotSession(run, binding.live, error)) throw error
        // Nothing of the turn happened: until the prompt goes again a stop withdraws it, as before the first time.
        binding.live.sessions.delete(binding.acpSessionId)
        run.sent = false
        binding = await this.attach(run.taskId)
        if (run.cancelRequested) throw cancelledBeforeSend()
        run.live = binding.live
        run.acpSessionId = binding.acpSessionId
        this.holdIdle(binding.live)
        return send()
      })
      const AUTO_CONTINUE_MAX = 3
      let continuations = 0
      while (
        continuations < AUTO_CONTINUE_MAX
        && !run.cancelRequested
        && !this.closed
        && !run.recordConsultationGuard
        && !binding.live.wire.stopping
        && this.lives.get(run.taskId) === binding.live
        && this.state.tasks[run.taskId]?.acp.autoContinue === true
        && !this.state.tasks[run.taskId]?.acp.drift
        && this.requests.openApprovals(run.taskId).length === 0
        && promptResult.safeParse(result).data?.stopReason === 'max_tokens'
      ) {
        const latestTask = this.state.tasks[run.taskId]
        if (!latestTask) break
        const subTokens = addTurnTokens(run.promptTurn?.usage, promptAnswerTokens(this.context, result))
        if (this.selection.profile?.usageScope === 'turn') {
          run.continuationUsage = addTurnTokens(run.continuationUsage, subTokens)
        } else if (subTokens) {
          run.continuationUsage = subTokens
        }
        continuations++
        run.promptSettled = false
        stopInPromptSubagentPoll(run)
        if (run.segment) this.updateAppliers.settleSegment(run, latestTask, 'completed')
        latestTask.messages.push({
          id: randomUUID(),
          role: 'system',
          text: `输出达到单次长度上限，正在自动续写（${continuations}/${AUTO_CONTINUE_MAX}）…`,
          createdAt: this.now(),
        })
        this.touch(latestTask, 'soon', { staticUnchanged: true })
        this.mark(run.taskId, { keepCaches: true })
        this.phase(run, 'model')
        this.notify(run.taskId)
        const nextPromptTurn = this.selection.profile?.promptSteer ? ({} as PromptTurn) : undefined
        const nextAnswer: Promise<unknown> = binding.live.wire.request(
          'session/prompt',
          { sessionId: binding.acpSessionId, prompt: [{ type: 'text', text: CONTINUATION_PROMPT }] },
          undefined,
          undefined,
          nextPromptTurn || this.selection.profile?.reactiveSubagentWakeup
            ? nextResult => this.onPromptResult(run, nextAnswer, nextResult)
            : undefined,
        )
        if (nextPromptTurn) {
          nextPromptTurn.current = nextAnswer
          run.promptTurn = nextPromptTurn
        } else {
          delete run.promptTurn
        }
        result = run.promptTurn ? await awaitPromptTurn(run.promptTurn) : await nextAnswer
      }
      run.promptSettled = true
      stopInPromptSubagentPoll(run)
      status = this.outcome(run, result, notes)
      const currentTask = this.state.tasks[run.taskId]
      if (
        status === 'idle'
        && !run.cancelRequested
        && currentTask
        && named !== undefined
        && this.selection.profile?.silentCompactCommand === named
        && !run.segment?.text
      ) {
        const from = run.userMessageId ? currentTask.messages.findIndex(item => item.id === run.userMessageId) : -1
        const afterPrompt = from >= 0 ? currentTask.messages.slice(from + 1) : []
        const hasTurnOutput = afterPrompt.some(
          item => item.role === 'assistant' || item.role === 'tool' || item.id.startsWith('compaction:'),
        )
        if (from >= 0 && !hasTurnOutput) {
          const compaction = { compactionId: run.id, status: 'completed' as const }
          this.updateAppliers.recordCompaction(currentTask, run, binding.acpSessionId, compaction)
          this.updateAppliers.applyCompaction(currentTask, run, this.runAccountName(run), compaction)
        }
      }
      const place = currentTask && ensureSubagentPlace(this.context, currentTask, run)
      if (status === 'idle' && run.reactivePhase) status = await this.subagentWaits.awaitReactiveSubagents(run, notes, place)
      else if (currentTask && run.live) {
        if (status === 'idle' && promptWaitsSubagents(this.context, run.live)) {
          await this.subagentWaits.settleAntigravityPromptSubagents(currentTask, run.live, run, place)
        } else if (place) {
          await this.subagentWaits.syncAntigravitySubagents(currentTask, run.live, run, place)
        }
        if (status === 'idle' && place && this.selection.profile?.reactiveSubagentWakeup && currentTask.acp.acpSessionId) {
          const progress = await readAntigravityParentTurnProgress(place, currentTask.acp.acpSessionId)
          if (progress) run.live.lastParentTurn = progress
        }
      }
    } catch (error) {
      status = this.failure(run, error, notes)
    } finally {
      stopInPromptSubagentPoll(run)
      await run.imageChain
      await this.toolsSettled(run, notes)
      this.finishTurn(run, status, [...run.notes, ...notes])
    }
  }

  /** The process answers a prompt by not knowing the session it opened, before anything came of it: it can open it again. */
  private forgotSession(run: Run, live: Live, error: unknown): boolean {
    return (
      error instanceof RpcError
      && error.code === RPC.notFound
      && run.firstOutputAt === undefined
      && !run.cancelRequested
      && !run.recordConsultationGuard
      && !live.wire.stopping
      && (live.capabilities.resume || live.capabilities.load)
    )
  }

  /** A handoff or the first wakeup chunk can follow end_turn in the same read, before the prompt promise resumes. */
  onPromptResult(run: Run, request: Promise<unknown>, result: unknown): void {
    const turn = run.promptTurn
    if (turn?.superseded && turn.current === request) {
      turn.superseded(result)
      return
    }
    run.promptSettled = true
    stopInPromptSubagentPoll(run)
    if (!this.selection.profile?.reactiveSubagentWakeup || run.cancelRequested || this.closed) return
    if (promptWaitsSubagents(this.context, run.live)) return
    const task = this.state.tasks[run.taskId]
    if (!task || !run.live || promptResult.safeParse(result).data?.stopReason !== 'end_turn') return
    if (!activeAsyncChildren(task, run.live).length && !run.awaitingBackgroundTools?.size) return
    run.reactivePhase = true
    run.reactiveBaselineMs = this.clock()
    if (run.segment) this.updateAppliers.settleSegment(run, task, 'completed')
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

  runAccountName(run: Run): string {
    return accountName(this.context, run.live ? run.live.account : this.state.tasks[run.taskId]?.acp.account)
  }

  outcome(run: Run, result: unknown, notes: string[]): TaskStatus {
    const name = this.runAccountName(run)
    this.quotaReads.askQuota(run.live, true)
    this.accountTurnEnded(run)
    const parsed = promptResult.safeParse(result)
    const subTokens = addTurnTokens(run.promptTurn?.usage, promptAnswerTokens(this.context, result))
    const totalTokens =
      this.selection.profile?.usageScope === 'turn' ? addTurnTokens(run.continuationUsage, subTokens) : (subTokens ?? run.continuationUsage)
    this.usageAccounting.recordReportedTokens(run, totalTokens)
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
        if (this.terminatedReply(run, notes)) return 'failed'
        if (!this.state.tasks[run.taskId]?.acp.route) this.observeOwnLogin(run.live, 'authenticated')
        return 'idle'
      case 'cancelled':
        this.cancelledItself(run, notes, this.selection.profile?.cancelReason?.(result))
        return 'cancelled'
      case 'max_tokens': {
        const note = '模型输出达到长度上限，回复可能不完整。'
        run.failure = { note, code: 'model-incomplete' }
        notes.push(note)
        return 'failed'
      }
      case 'max_turn_requests': {
        const note = `已达到 ${name} 的单轮请求上限，本轮提前结束。`
        run.failure = { note, code: 'model-incomplete' }
        notes.push(note)
        return 'failed'
      }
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

  /** The agent called this turn done after writing an error of its own as the reply: then its end is that error. */
  terminatedReply(run: Run, notes: string[]): boolean {
    const task = this.state.tasks[run.taskId]
    const end = task && terminatedReply(run, task, this.selection.profile?.terminatedReply)
    if (!end) return false
    if (end.kind === 'login') this.loginRefused(run, notes)
    else {
      const { said, code } = TERMINATED[end.kind]
      const note = said(this.runAccountName(run))
      if (code) run.failure = { note, code }
      notes.push(note)
      if (end.endsProcess) this.forgetProcessAfterAuth(run.live)
    }
    return true
  }

  /**
   * Every stop of Latch's asks for the cancel first, so this one is the agent's own, unless the person led to it: by
   * refusing an approval, or with a command carried out in the turn, as one that clears the goal it works towards.
   */
  private cancelledItself(run: Run, notes: string[], reason?: string): void {
    const messages = this.state.tasks[run.taskId]?.messages ?? []
    const added = messages.slice(messages.findLastIndex(opensTurn) + 1).filter(row => row.steered)
    if (added.some(({ text }) => run.live && this.commandReads.actsInTurn(run.live, text))) return
    if (approvalRefused(run, this.tools.get(run.taskId)?.calls.values() ?? [])) return
    const why = reason && !run.sensitiveOutput ? `：${clip(this.redact(reason), 300)}` : ''
    notes.push(`${this.runAccountName(run)} 自己取消了这一轮${why}`)
  }

  private loginRefused(run: Run, notes: string[]): void {
    run.end = 'login-required'
    if (!this.state.tasks[run.taskId]?.acp.route) this.observeOwnLogin(run.live, 'unauthenticated')
    this.forgetProcessAfterAuth(run.live)
    notes.push(this.authMessage(run.live))
  }

  failure(run: Run, error: unknown, notes: string[]): TaskStatus {
    const name = this.runAccountName(run)
    if (run.sent) {
      const errTokens = addTurnTokens(run.promptTurn?.usage, promptErrorTokens(error))
      const totalTokens =
        this.selection.profile?.usageScope === 'turn'
          ? addTurnTokens(run.continuationUsage, errTokens)
          : (errTokens ?? run.continuationUsage)
      this.usageAccounting.recordReportedTokens(run, totalTokens)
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
      if (error.code === RPC.cancelled) {
        if (run.sent) this.cancelledItself(run, notes)
        return 'cancelled'
      }
      if (error.code === RPC.authRequired) {
        this.loginRefused(run, notes)
        return 'failed'
      }
      if (error.code === RPC.notFound) {
        if (run.live && run.acpSessionId) run.live.sessions.delete(run.acpSessionId)
        const why = hideOutput ? '' : this.lostReason(error)
        const note = why ? `${name} 找不到这个会话：${why}。请新建会话。` : `${name} 找不到这个会话，请新建会话。`
        run.failure = { note, code: 'harness-session-lost' }
        notes.push(note)
        return 'failed'
      }
      const { failureCode, quota } = this.selection.profile ?? {}
      const limits = quota?.error?.(error.data, this.clock())
      const own = run.live && !this.state.tasks[run.taskId]?.acp.route
      if (own) this.quotaReads.noteQuota(run.live!, limits)
      const picture = refusedPicture(run.attachments ?? [], this.state.tasks[run.taskId]?.messages ?? [], error.message)
      const said = hideOutput
        ? `${name} 未能处理${picture ?? '本轮附件请求'}。`
        : errorLine(name, error, clip(this.redact(agentErrorText(error)), 1000))
      // A client offers to start over with the text record (`reseed`) where in-place text recovery is supported.
      const code = nativeHistoryRejected(error) ? 'native-session-rejected' : failureCode?.(error)
      if (code) {
        // Said with the error, or by the same account's program before it.
        const windows = limits?.windows ?? (own && run.live!.account === undefined ? this.quotaReads.quota()?.windows : undefined)
        run.failure = { note: said, code, ...(code === 'usage-limited' ? { resetsAt: limitEnd(windows, this.clock()) } : {}) }
      }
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
  reportsLogin(live: Live): boolean {
    return live.capabilities.authStatus || live.statedLogin === true
  }

  /** Records login evidence from this definition's own login (never gateway routes or another account's process). */
  observeOwnLogin(live: Live | undefined, status: 'authenticated' | 'unauthenticated', notify = true): void {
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
  async toolsSettled(run: Run, notes: string[]): Promise<void> {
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

  finishTurn(run: Run, status: TaskStatus, notes: string[]): void {
    clearTimeout(run.graceTimer)
    stopInPromptSubagentPoll(run)
    delete run.awaitingSubagents
    delete run.awaitingBackgroundTools
    // The end records and announces the session with every row as it now stands.
    this.dropLag(run.taskId)
    for (const asking of run.asking ?? []) asking.controller.abort()
    // A subagent that outlives a turn that ended by itself still waits on its answer; any other end answers everything.
    const kept: Permission[] = []
    for (const permission of [...this.requests.permissions.values()]) {
      if (permission.taskId !== run.taskId) continue
      if (status === 'idle' && permission.child && permission.live === run.live && this.lives.get(run.taskId) === permission.live) {
        run.clock.closeWait(permission.approval.id)
        kept.push(permission)
      } else this.requests.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
    }
    const task = this.state.tasks[run.taskId]
    let outputMessageId: string | undefined
    if (task?.acp.proposals || task?.acp.workProposals) this.proposals.collectProposals(run.taskId)
    if (task?.acp.workProposals) this.proposals.collectRounds(run.taskId)
    if (task) {
      const at = this.now()
      if (run.segment)
        this.updateAppliers.settleSegment(run, task, status === 'idle' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed')
      this.updateAppliers.endRetry(run, task)
      if (status === 'idle' && run.live) this.checkRoute(run, run.live, notes)
      const tools = this.tools.get(run.taskId)
      const unknown: UnknownResult[] = []
      // A call the Host's stop cut off says so, on its own row and in every client.
      const stopped = status === 'interrupted' && run.end === 'host-stopped'
      if (tools?.seq === run.seq) {
        for (const [toolCallId, state] of tools.calls) {
          if (state.coalescedSubagent) continue
          if (this.background.keeps(task, run.live, task.acp.acpSessionId, toolCallId, state)) {
            upsert(task, toolMessage(state))
            continue
          }
          if (mayHaveRun(state) && !state.final && state.status !== 'completed' && state.status !== 'failed')
            unknown.push({ messageId: state.id, name: clip(this.redact(commandName(state)), COMMAND_NAME_LIMIT) })
          if (settleTool(state, at)) upsert(task, stopped ? { ...toolMessage(state), interrupted: true } : toolMessage(state))
        }
      }
      const stillWorking = new Set<string>()
      const activeChildren = new Set<Child>()
      // A stop or a failure of the turn ends those the agent says it ended: one of an earlier turn may go on.
      const liveAttached =
        status !== 'interrupted' && run.live !== undefined && this.lives.get(run.taskId) === run.live && !run.live.wire.stopping
      const isLiveChild = (child: Child): boolean => {
        if (!liveAttached || !run.live) return false
        const row = childRow(task, child)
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
          child.async = true
          const row = childRow(task, child)
          if (row) stillWorking.add(row.id)
        }
      }
      for (const child of new Set(run.live?.children.values() ?? [])) {
        if (child.taskId !== run.taskId) continue
        const row = childRow(task, child)
        if (!row) continue
        if (hasLiveAncestor(child)) {
          stillWorking.add(row.id)
          continue
        }
        for (const [toolCallId, state] of child.tools)
          if (
            !kept.some(permission => permission.tool === state)
            && (this.background.keeps(task, run.live, child.acpSessionId, toolCallId, state) || settleTool(state, at))
            && !child.recorded
          )
            upsertStep(editableChildRow(task, child)!, toolMessage(state))
        // Its record is read no further, and nothing else tells how the calls it left went.
        if (child.recorded && unsettled(row, true)) settleSubagent(editableChildRow(task, child)!, at, true)
      }
      for (const [index, item] of task.messages.entries()) {
        // No receipt for this turn can arrive after it has been detached from its wire.
        if (item.steerDelivery === 'pending') setDelivery(editableRow(task.messages, index), 'unknown')
        if (item.subagent && !stillWorking.has(item.id) && unsettled(item)) settleSubagent(editableRow(task.messages, index), at)
      }
      // Completed children need no more polling unless the agent resumes them.
      for (const child of new Set(run.live?.children.values() ?? [])) {
        if (child.taskId !== run.taskId) continue
        if (hasLiveAncestor(child)) continue
        // A stop it never answered is over with the turn: its row now says its state is unknown.
        delete child.stopping
        const row = childRow(task, child)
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
      // Many commands only act. The turn then says it ran, since nothing else in the conversation would; so does a
      // message that got no answer.
      if (
        outcome === 'completed'
        && promptIndex === task.messages.length - 1
        && !notes.some(Boolean)
        && !task.contextEvents?.some(event => event.turnId === run.userMessageId)
      ) {
        if (run.nativeCommand) notes.push('命令已执行，没有返回内容。')
        else if (prompt?.role === 'user' && !didSomething(run, task)) notes.push('没有返回内容')
      }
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
          ...(status === 'failed' && run.failure?.note === note
            ? { errorCode: run.failure.code, ...(run.failure.resetsAt ? { resetsAt: run.failure.resetsAt } : {}) }
            : {}),
          createdAt: at,
        })
      }
      // From here the session says how the turn ended. A step below that throws leaves that as it is (`abandonTurn`).
      run.outcomeRecorded = true
      if (run.modeAllowed === 'next' && expectedMode(this.context, task) !== undefined) this.unsaidModes.add(task.summary.id)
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
        const sessionUsage = effectiveSessionUsage(task)
        if (sessionUsage || task.usageReport?.cost) {
          const totals = (task.acp.turnSessionTotals ??= {})
          totals[prompt.id] = {
            ...(sessionUsage ? { usage: structuredClone(sessionUsage) } : {}),
            ...(task.usageReport?.cost ? { cost: { ...task.usageReport.cost } } : {}),
          }
          const ids = Object.keys(totals)
          if (ids.length > 256) for (const old of ids.slice(0, ids.length - 256)) delete totals[old]
        }
        if (!task.acp.route && run.sent) this.usageAccounting.reportTurn(task, run, prompt)
      }
      if (run.clearsContext && status === 'idle') this.clearContext(task)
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
    if (status === 'idle') {
      const wasPaused = this.health.pausedUntil() !== undefined
      this.health.recovered(run.taskId)
      this.clearPauseTimer()
      if (wasPaused) this.notify()
    }
    if (this.runs.get(run.taskId) === run) this.runs.delete(run.taskId)
    this.notify(run.taskId)
    // By now the harness has a record of the session to name, also for a name given before its first turn.
    if (task && run.sent) void this.passTitle(task)
    this.afterRunProcess(run)
    this.fileTracking.finish(run.id, result =>
      this.rows.using(run.taskId, async () => {
        const current = this.state.tasks[run.taskId]
        if (!current) return
        const index = current.messages.findLastIndex(item => item.id === outputMessageId)
        if (index < 0) return
        this.recordOutputs(current, index, result)
        this.touch(current, 'soon', { preserveUpdatedAt: true, staticUnchanged: true })
        this.mark(run.taskId, { keepCaches: true })
        await this.flush(run.taskId)
        this.notify(run.taskId)
      }),
    )
    void this.flush(run.taskId)
      .catch(() => {})
      .finally(() => run.resolveDone())
  }

  private recordOutputs(task: AcpTask, index: number, result: FileTrackingResult, pending = false): void {
    // It sets the row's own fields only.
    recordFileOutputs(editableRow(task.messages, index) as Message, result, pending)
  }

  stopRetrying(run: Run): void {
    if (run.cancelRequested || this.runs.get(run.taskId) !== run) return
    const minutes = Math.round(this.limits.unattendedRetryMs / 60_000)
    run.notes.push(`${this.runAccountName(run)} 重试了 ${minutes} 分钟仍没有回复，这一轮无人值守，已停止。`)
    this.requestCancel(run, true)
  }

  requestCancel(run: Run, withGrace: boolean): void {
    if (!run.cancelRequested) {
      run.cancelRequested = true
      run.cancelledAt = this.clock()
      // A stop is for what the agent would go on with by itself too, until the person's next message.
      delete run.live?.ownTurns
      run.attachmentController?.abort(cancelledBeforeSend())
      run.queue = undefined
      this.phase(run, 'cancelling', run.activity.toolName)
      if (run.sent && run.live && run.acpSessionId) run.live.wire.notify('session/cancel', { sessionId: run.acpSessionId })
      // Nothing reached the agent yet: withdraw the session setup instead of waiting for it.
      else if (!run.sent)
        this.attaching
          .get(run.taskId)
          ?.controller.abort(this.closed || run.hostStopped ? new AppError(503, 'runtime-closed', '运行节点已关闭') : cancelledBeforeSend())
      for (const permission of [...this.requests.permissions.values()]) {
        if (permission.taskId === run.taskId) this.requests.closePermission(permission, CANCELLED_OUTCOME, this.unanswered())
      }
      for (const asking of run.asking ?? []) asking.controller.abort()
      // The browser calls its server has in flight stop too; the Host settles each with the desktop app.
      run.live?.tools?.cancel()
      stopInPromptSubagentPoll(run)
      run.wakeReactiveWait?.()
      this.notify(run.taskId)
    }
    // Only a sent turn can keep the process busy; a turn cancelled earlier never sends its prompt.
    if (withGrace && run.sent && !run.graceTimer) {
      run.graceTimer = setTimeout(() => this.forceStop(run, run.taskId), this.limits.cancelGraceMs)
      run.graceTimer.unref()
    }
  }

  /** The only way to settle a turn the agent will not end. `cause`: it ran out its time. The process serves only this session. */
  private forceStop(run: Run, cause?: string): void {
    if (this.runs.get(run.taskId) !== run || !run.live) return
    void run.live.wire.stop('kill', this.limits.stopGraceMs, cause)
  }

  // ---- process and session lifecycle ----------------------------------------------------------------------------

  private async stopAll(): Promise<void> {
    const all = new Set([...this.lives.values(), ...this.stoppingLives])
    await Promise.all([...all].map(live => live.wire.stop('stop', this.limits.stopGraceMs)))
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer !== undefined) {
      clearTimeout(this.pauseTimer)
      this.pauseTimer = undefined
    }
  }

  private schedulePauseRecovery(): void {
    this.clearPauseTimer()
    const until = this.health.pausedUntil()
    if (until === undefined || this.closed) return
    const timer = setTimeout(
      () => {
        if (this.pauseTimer === timer) this.pauseTimer = undefined
        if (this.closed) return
        if (this.health.pausedUntil() !== undefined) this.schedulePauseRecovery()
        else this.notify()
      },
      Math.max(20, until - Date.now() + 25),
    )
    timer.unref()
    this.pauseTimer = timer
  }

  private abortUnusedSpawn(key: string, reason: unknown): void {
    if (this.warming.has(key) || this.holds.has(key) || this.checking.has(key)) return
    const activeRun = this.runs.get(key)
    if (activeRun && !activeRun.cancelRequested) return
    this.spawningControllers.get(key)?.abort(reason)
  }

  async ensureProcess(key: string, cwd: string, confirmed: Confirmed, signal?: AbortSignal): Promise<Live> {
    if (signal?.aborted) throw signal.reason
    const waitFor = <T>(promise: Promise<T>): Promise<T> => (signal ? abortable(promise, signal) : promise)
    const onAbort = signal ? () => this.abortUnusedSpawn(key, signal.reason) : undefined
    signal?.addEventListener('abort', onAbort!, { once: true })
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason
        const account = this.envAccount(confirmed.account)
        if (account.accountDirectory !== undefined) {
          accountEnvironment(account)
          assertAccountWorkspace(account, cwd, confirmed.folders?.paths)
        }
        const pending = this.spawning.get(key)
        if (pending) {
          await waitFor(pending)
          continue
        }
        const live = this.lives.get(key)
        const run = this.runs.get(key)
        const consultationId = run?.recordConsultationGuard ? run.id : undefined
        if (live?.initialized && !live.wire.stopping) {
          const task = Object.hasOwn(this.state.tasks, key) ? this.state.tasks[key] : undefined
          if (task && live.wire.wentOnElsewhere && this.canReloadConfig(live)) {
            const wentOn = await waitFor(live.wire.wentOnElsewhere())
            if (this.lives.get(key) !== live || live.wire.stopping) continue
            if (wentOn && this.canReloadConfig(live)) {
              this.addNote(task, `这个会话在 Latch 之外继续过，${accountName(this.context, live.account)} 已重新打开它。`)
              await waitFor(live.wire.stop('stop', this.limits.stopGraceMs))
              continue
            }
          }
          const configStale =
            !confirmed.route
            && (live.configHash !== this.configHashNow(true, confirmed.account)
              || (task !== undefined && this.liveMissingModels(task, live)))
            && this.canReloadConfig(live)
          const toolsStale = this.toolsStaleOn(live) && this.canReloadConfig(live)
          const processSettingsStale = this.processSettingsStaleOn(task, live) && this.canReloadConfig(live)
          const originStale = originChanged(live.origin) && this.canReloadConfig(live)
          const wedgedSetup = live.wire.hasUnansweredCancel === true && (!live.sessions.size || this.canReloadConfig(live))
          const stale = configStale || toolsStale || processSettingsStale || originStale || wedgedSetup
          if (live.consultationRun === consultationId && !stale) return live
          await waitFor(live.wire.stop('stop', this.limits.stopGraceMs))
        }
        // A process being stopped would drop new requests; start its successor only once it is gone.
        if (live) {
          await waitFor(live.wire.exited)
          continue
        }
        const spawnController = new AbortController()
        this.spawningControllers.set(key, spawnController)
        const starting = AbortSignal.any([spawnController.signal, this.lifetime.signal])
        const spawn = retryStart(() => this.spawnProcess(key, cwd, confirmed, spawnController.signal), starting).finally(() => {
          if (this.spawningControllers.get(key) === spawnController) this.spawningControllers.delete(key)
          if (this.spawning.get(key) === spawn) this.spawning.delete(key)
        })
        this.spawning.set(key, spawn)
        void spawn.catch(() => {})
        return await waitFor(spawn)
      }
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Whether a process was launched with a different process mode or launch-level thinking than `nextMode`/stored choices require. */
  private processSettingsStaleOn(task: AcpTask | undefined, live: Live, nextMode?: string): boolean {
    if (!task) return false
    const processMode = this.selection.profile?.processMode
    if (processMode) {
      const target = nextMode ?? this.processModeChanges.get(task.summary.id)?.value ?? task.acp.launchMode ?? this.profile?.expectedMode
      const wanted = processMode.only ? (target === processMode.only ? processMode.only : this.profile?.expectedMode) : target
      if (live.launchMode !== wanted) return true
    }
    if (nextMode === undefined && this.selection.profile?.launchThinking) {
      const wantedThinking = this.launchThinkingChanges.get(task.summary.id)?.selected ?? task.acp.launchThinking
      if (live.launchThinking?.model !== wantedThinking?.model || live.launchThinking?.value !== wantedThinking?.value) return true
    }
    return false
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
        || Boolean(live.standingBackgroundTasks?.size)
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

  private async spawnProcess(key: string, cwd: string, confirmed: Confirmed, spawnSignal?: AbortSignal): Promise<Live> {
    const name = accountName(this.context, confirmed.account)
    if (this.health.pausedUntil())
      throw new AppError(503, 'agent-paused', `${name} 在多个会话中连续崩溃，已暂停自动重启。请检查安装与登录状态，稍后再试。`)
    if (this.health.sessionPausedUntil(key))
      throw new AppError(503, 'agent-paused', `${name} 在这个会话中连续崩溃 3 次，已暂停自动重启。请稍后再试，或新建会话。`)
    const strict = !Object.hasOwn(this.state.tasks, key) && !this.sessionCleanup.forgetting.has(key)
    const first = await this.assertLaunch(cwd, confirmed, undefined, strict ? { strictProjectConfig: true } : undefined)
    const run = this.runs.get(key)
    const consultationRun = run?.recordConsultationGuard ? run.id : undefined
    const consultationExecution = consultationRun ? digest([first.hash, consultationRun, DSH_CONSULTATION_GUARD_VERSION]) : undefined
    if (consultationRun) {
      const gate = this.selection.profile?.minimumVersion
      if (!gate || !this.canReceiveConsultation()) throw this.consultationRefusal()
      await assertVersion(this.agent, first.command, { ...gate, minimum: DSH_CONSULTATION_MINIMUM }, '接收文字咨询', true)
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
    const wait = this.health.restartDelay(key, this.limits.restartDelayMs)
    const waitSignal = spawnSignal ? AbortSignal.any([this.lifetime.signal, spawnSignal]) : this.lifetime.signal
    if (wait) await sleep(wait, undefined, { signal: waitSignal, ref: false }).catch(() => {})
    if (spawnSignal?.aborted) throw spawnSignal.reason ?? cancelledBeforeSend()
    this.assertOpen()
    const sessionTmpDir = await prepareTmpDir(this.context, key).catch((error: unknown) => {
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
    const launchThinking = this.launchThinkingChanges.get(key)?.selected ?? this.state.tasks[key]?.acp.launchThinking
    const materializedEnv = await this.selection.profile?.materialize?.({
      dataDir: this.options.dataDir,
      ...(route ? { route: { route, directory: sessionTmpDir } } : {}),
      session: {
        directory: sessionTmpDir,
        thinking: launchThinking,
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
        ? await deliverGateway(
            this.context,
            gateway,
            route!,
            sessionTmpDir,
            this.launchThinkingChanges.get(key)?.selected ?? this.state.tasks[key]?.acp.launchThinking,
          )
        : undefined
      this.assertOpen()
      // Checked again after the awaits: the command found on PATH may have moved meanwhile, and for an existing session
      // whose cold spawn loads updated project files, its command-cache fingerprint aligns with what this process sees.
      const taskNow = this.state.tasks[key]
      const preloaded = !strict && cacheDirectory ? await projectConfig(this.context, cwd, confirmed.folders) : undefined
      const finalLaunch = await this.assertLaunch(cwd, confirmed, undefined, {
        ...(preloaded ? { preloaded } : {}),
        ...(strict ? { strictProjectConfig: true } : {}),
      })
      command = finalLaunch.command
      if (taskNow && preloaded && finalLaunch.hash !== taskNow.acp.launchHash) {
        taskNow.acp.definitionHash = finalLaunch.definitionHash
        taskNow.acp.bindingHash = finalLaunch.bindingHash
        taskNow.acp.launchHash = finalLaunch.hash
        if (taskNow.acp.account) {
          taskNow.acp.accountBase = this.currentLaunch(preloaded, confirmed.folders, confirmed.route, confirmed.launchMode).hash
        }
        confirmed = confirmedOf(taskNow.acp)
        this.mark(key, { keepCaches: true })
      }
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
    const origin = processOrigin(command)
    const trace = this.openTrace(key)
    let selectedModel: string | undefined
    let savedEffort: string | undefined
    try {
      if (spawnSignal?.aborted) throw spawnSignal.reason ?? cancelledBeforeSend()
      selectedModel = savedModel && gateway?.models.includes(savedModel) ? savedModel : route?.model
      savedEffort = moving ? undefined : this.state.tasks[key]?.config?.find(option => option.category === 'thought_level')?.currentValue
    } catch (error) {
      gateway?.close()
      throw error
    }
    try {
      const args = [...this.agent.args, ...folderArgs(this.context, confirmed.folders)]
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
          request: (method, params, id) => this.requests.onRequest(live, method, params, id),
          notification: (method, params, ofTurn) => {
            if (live.heldTurn) live.heldTurn.reports.push({ method, params, ofTurn })
            else if (!ofTurn) this.onNotification(live, method, params)
          },
          ownTurn: (sessionId, turn) => this.ownTurns.take(live, sessionId, turn),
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
          dialect: this.selection.profile?.dialect,
          ofSubagent: call => this.selection.profile?.readProjectedChild?.(call) !== undefined,
          notSignedIn: this.selection.profile?.notSignedIn,
          unattended: this.state.tasks[key]?.acp.unattended,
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
      throw Object.assign(new AppError(503, 'agent-start-failed', `${name} 启动失败：${detail}`), { cause: error })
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
      origin,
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
        quota: false,
      },
      authMethods: [],
      sessions: new Map(),
      ...(processMode ? { processModes: new Map<string, string>() } : {}),
      ...(consultationRun && consultationExecution
        ? { consultationRun, consultationExecution, consultationSessions: new Set<string>() }
        : {}),
      ...(mode ? { launchMode: mode } : {}),
      ...(launchThinking ? { launchThinking: { ...launchThinking } } : {}),
      ...(!route
        ? (() => {
            const configHash = this.configHashNow(true, confirmed.account)
            return configHash !== undefined ? { configHash } : {}
          })()
        : {}),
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
          spawnSignal,
        ),
      )
      if (!result.success) throw new Error('initialize 响应无效')
      if (!isSupportedProtocolVersion(result.data.protocolVersion)) {
        throw new Error(`Harness 使用 ACP 协议版本 ${result.data.protocolVersion}，Latch 仅支持版本 1 或 2`)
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
        images: capabilities?.promptCapabilities?.image === true && this.selection.profile?.noImages !== true,
        embeddedContext: capabilities?.promptCapabilities?.embeddedContext === true,
        steer: result.data._meta?.steering?.supported === true || promptSteer || wire.steers !== undefined,
        steerAttachments:
          (result.data._meta?.steering?.supported === true && result.data._meta.steering.attachments === true)
          || promptSteer
          || wire.steers === 'attachments',
        logout: capabilities?.auth?.logout != null,
        authStatus: capabilities?._meta?.authStatus != null,
        quota: isObject(capabilities?.quota),
      }
      this.catalogueReads.learnPromptCapabilities(live.capabilities)
      const answersStatus = capabilities?.auth?.status != null
      if (live.account === undefined) {
        this.auth.learn(command, terminalLogins(result.data.authMethods), live.capabilities.logout, answersStatus)
        this.quotaReads.learnAcpQuota(command, live.capabilities.quota)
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
        await setProvider(this.context, wire, capabilities?.providers !== undefined, gateway, spawnSignal)
      live.initialized = true
      if (live.capabilities.quota && live.account === undefined && !live.gateway && !this.selection.profile?.quota) {
        this.quotaReads.askQuota(live)
      }
      this.health.lastError = undefined
      live.handshakeMs = Math.max(0, this.clock() - startedAt)
      this.telemetry.handshake(key, live.handshakeMs, result.data.protocolVersion, wire.noise ?? 0)
      return live
    } catch (error) {
      if (spawnSignal?.aborted) {
        if (this.lives.get(key) === live) this.lives.delete(key)
        // Keep the spawn in flight until the child is gone. Neither close nor a retry can find it in lives now.
        await wire.stop('stop', this.limits.stopGraceMs)
        throw spawnSignal.reason ?? cancelledBeforeSend()
      }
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
      const refused = this.selection.profile?.startRefusal?.(info.stderr ?? '')
      if (refused) {
        this.health.lastError = refused
        throw new AppError(503, 'agent-start-failed', `${name} 启动失败：${refused}`)
      }
      if (error instanceof RequestTimeout) {
        // The step that timed out: `initialize`, or a setup request after it (the gateway's `providers/*`).
        const refused =
          error.method === 'initialize'
            ? this.handshakeTimeout('initialize', Math.min(this.limits.handshakeTimeoutMs, this.limits.requestTimeoutMs))
            : this.handshakeTimeout(error.method, this.limits.configTimeoutMs)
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
      throw Object.assign(
        new AppError(503, 'agent-start-failed', `${name} 启动失败：${detail}${info.stderr ? '。错误输出已记入日志。' : ''}`),
        { cause: error },
      )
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

  private noteStartFailure(key: string, error: unknown): void {
    if (!(error instanceof AppError) || error.code !== 'agent-start-failed') return
    if (this.warming.has(key) && !this.runs.has(key)) return
    const shown = clip(this.redact(error.message), 300)
    this.health.lastError = shown
    this.limits.log(`${this.agent.name} 会话 ${key}：${shown}`)
  }

  private onExit(live: Live, info: ExitInfo): void {
    const activeWork =
      !live.initialized || this.busy(live.key) || [...this.requests.permissions.values()].some(permission => permission.live === live)
    const current = this.lives.get(live.key) === live
    if (current) {
      this.lives.delete(live.key)
      const activeRun = this.runs.get(live.key)
      if (activeRun) {
        stopInPromptSubagentPoll(activeRun)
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
      if (task && restGoal(task)) {
        this.touch(task, 'soon', { preserveUpdatedAt: true, messagesUnchanged: true })
        this.mark(task.summary.id, { keepCaches: true })
        this.notify(live.key)
      }
      this.releaseTools(live.key)
      this.background.gone(live, task)
    }
    live.tools?.close()
    const authChanged = this.auth.forget(live)
    this.quotaReads.quotaFacts.gone(live)
    clearTimeout(live.idleTimer)
    live.sessions.clear()
    live.nestedAntigravityChildren?.clear()
    live.standingBackgroundTasks?.clear()
    for (const permission of [...this.requests.permissions.values()]) {
      if (permission.live === live) this.requests.closePermission(permission, CANCELLED_OUTCOME, this.unanswered(), true)
    }
    const unexpected = !info.reason || info.reason === 'overflow'
    const pausedBefore = this.health.pausedUntil() !== undefined
    const errorBefore = this.health.lastError
    // A process only warmed ahead of a turn or sitting idle between turns says nothing about whether the Harness keeps
    // crashing on active work; counting idle disconnects would pause healthy sibling sessions on a transient network drop.
    if (unexpected && !live.warmOnly && activeWork) {
      this.health.crashed(live.key)
      this.schedulePauseRecovery()
      if (live.initialized) this.health.lastError = `进程意外退出（${describeExit(info)}）`
    }
    const healthChanged = (this.health.pausedUntil() !== undefined) !== pausedBefore || this.health.lastError !== errorBefore
    // Normal or idle exits that leave global catalog/health unchanged do not emit a global refresh that aborts detail reads.
    if (healthChanged || authChanged) this.notify()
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
  attach(taskId: string): Promise<Binding> {
    const existing = this.attaching.get(taskId)
    if (existing) return existing.promise
    const controller = new AbortController()
    const bind = () => this.bind(taskId, controller.signal)
    // A fork that is still to be made is made where the rows of the session it comes from say (`ownFork`).
    const fork = this.state.tasks[taskId]?.acp.fork
    const promise = this.rows
      .using(taskId, () => (fork && !fork.native ? this.rows.using(fork.taskId, bind) : bind()))
      .finally(() => {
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
    const bindBudgetMs = Math.min(
      this.limits.requestTimeoutMs,
      this.limits.handshakeTimeoutMs + this.limits.sessionSetupTimeoutMs + this.limits.configTimeoutMs,
    )
    let deadline = this.clock() + bindBudgetMs
    const remainingMs = (ceilingMs: number, method: string): number => {
      const left = deadline - this.clock()
      if (left <= 0) throw new RequestTimeout(method)
      return Math.min(ceilingMs, left)
    }
    const moreTime = (ms: number): void => void (deadline += ms)
    let live: Live | undefined
    let current: string | undefined
    let sessionOpened = false
    let quiet = false
    let rollbackDeferred: (() => Promise<void>) | undefined
    try {
      // A session's folders are checked before every start, resume or load of its agent: they change what it receives.
      if (task.summary.folders !== undefined) await this.assertWorkspace(task)
      const currentRun = this.runs.get(taskId)
      const canRestartProcess = !currentRun?.sent && (!running || running.wire.stopping || this.canReloadConfig(running))
      if (
        canRestartProcess
        && !this.checking.has(taskId)
        && !this.processModeChanges.has(taskId)
        && !this.launchThinkingChanges.has(taskId)
        && !currentRun?.recordConsultationGuard
      ) {
        rollbackDeferred = await this.configWrites.prepareDeferredProcessSettings(task)
      }
      live = await abortable(this.ensureProcess(taskId, cwd, confirmedOf(task.acp), signal), signal)
      this.holdIdle(live)
      current = this.task(taskId).acp.acpSessionId
      sessionOpened = Boolean(current && live.sessions.get(current) === taskId)
      // Mode reports while a session is set up and first checked are its starting point, not drift. A bound session
      // may be mid-turn, where only the modes of Latch's own changes are expected.
      if (!sessionOpened) {
        this.enter(this.quiet, taskId)
        quiet = true
      }
      const binding = await this.session(taskId, live, signal, remainingMs, moreTime)
      sessionOpened = true
      // 核对 only reads: no start choice and no mode is set, and no turn can follow until it ends; the next turn's
      // binding sets and reads back the mode as always.
      if (this.checking.has(taskId) || this.processModeChanges.has(taskId) || this.launchThinkingChanges.has(taskId)) {
        rollbackDeferred = undefined
        return binding
      }
      if (live.consultationRun) this.verifyConsultation(taskId, binding)
      const unrouted = this.routeModel(taskId)
      const refused = unrouted ?? (await this.applyStart(taskId, binding, signal, remainingMs))
      // applyStart reads back model and other settings. Only an ordinary turn may repair a mismatched permission mode.
      if (live.consultationRun) this.verifyConsultation(taskId, binding)
      else await this.verifyMode(taskId, binding, signal, remainingMs)
      if (refused) {
        const latest = this.state.tasks[taskId]
        const passiveWarm = this.warming.has(taskId) && !this.runs.has(taskId) && !this.holds.has(taskId)
        if (refused.code === 'model-unavailable' && latest && !passiveWarm && !latest.acp.route && !this.hasModelOption(latest.config)) {
          if (!current && !latest.acp.imported && !latest.acp.fork?.native) {
            live.sessions.delete(binding.acpSessionId)
            delete latest.acp.acpSessionId
            retireSession(this.context, latest.acp, binding.acpSessionId, latest.acp.account)
            this.touch(latest)
            this.mark(taskId)
            await this.flush(taskId)
            void live.wire.stop('stop', this.limits.stopGraceMs)
          } else if (this.canReloadConfig(live)) {
            void live.wire.stop('stop', this.limits.stopGraceMs)
          }
        }
        throw refused
      }
      rollbackDeferred = undefined
      return binding
    } catch (error) {
      // An aborted wait can finish before initialize has stopped its child. A shared warm-up keeps its own signal.
      if (signal.aborted && this.spawningControllers.get(taskId)?.signal.aborted) await this.spawning.get(taskId)?.catch(() => {})
      // A process whose existing-session restore (`session/resume` or `session/load`) was cancelled or timed out may
      // still hold that session ID locked as "already being loaded" if `$/cancel_request` was ignored.
      const evictWedgedRestore =
        !sessionOpened && current !== undefined && live !== undefined && (signal.aborted || error instanceof RequestTimeout)
      if (evictWedgedRestore && this.lives.get(taskId) === live) this.lives.delete(taskId)
      if (rollbackDeferred) {
        if (live && (live !== running || evictWedgedRestore) && !live.wire.stopping) {
          await live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
        }
        await rollbackDeferred().catch(() => {})
      } else if (evictWedgedRestore && live) {
        await (live.wire.stopping ? live.wire.exited : live.wire.stop('stop', this.limits.stopGraceMs))
      }
      if (signal.aborted) throw signal.reason
      throw this.publicError(error, live)
    } finally {
      if (live) delete live.openingCommands
      if (quiet) {
        this.leave(this.quiet, taskId)
        this.opensInMode(taskId)
      }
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

  private gatewayNeedsAttachment(sessionId: string): boolean {
    try {
      return this.options.toolGateway?.needsAttachment?.(sessionId) === true
    } catch (error) {
      this.limits.log(`${this.agent.name} 会话 ${sessionId} 未能检查工具网关状态：${clip(this.redact(message(error)), 200)}`)
      return false
    }
  }

  private toolsStaleOn(live: Live): boolean {
    const key = live.key
    const task = Object.hasOwn(this.state.tasks, key) ? this.state.tasks[key] : undefined
    // Without an `acpSessionId` (e.g. after `clearContext` on a reusable process, or before the first `session/new`),
    // `session()` opens a fresh native session and calls `openTools` directly without restarting the warm process.
    if (!task?.acp.acpSessionId || this.sessionCleanup.forgetting.has(key) || !this.takesMcpServers()) return false
    return (live.tools !== undefined && !live.tools.active()) || (live.tools === undefined && this.gatewayNeedsAttachment(key))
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
    if (!gateway || !this.takesMcpServers() || this.state.tasks[taskId]?.summary.mode === 'chat') return undefined
    const canAttachLater = Boolean(live.capabilities.resume || (live.capabilities.load && !this.selection.profile?.loadResumesTurn))
    let lease: ToolGatewayLease | undefined
    try {
      lease = gateway.open({
        sessionId: taskId,
        canAttachLater,
        describe: (tool, args) => this.describeToolCall(taskId, tool, args),
      })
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
    if (task) this.addNote(task, `MCP 服务器「${name}」没有启动：${MCP_FAILURE_TEXT[reason]}`)
  }

  private addNote(task: AcpTask, text: string): void {
    task.messages.push({ id: randomUUID(), role: 'system', text, createdAt: this.now() })
    this.touch(task)
    this.mark(task.summary.id)
    this.notify(task.summary.id)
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
    const names = new Set(['mcp__latch-browser__', 'latch-browser__', 'latch-browser.', 'latch-browser: '].map(server => server + tool))
    const matchesBrowserCall = (state: ToolState): boolean => {
      if ([state.name, state.title].some(value => typeof value === 'string' && names.has(value.trim()))) {
        return sameInput(state.rawInput)
      }
      const lazyWrapper = [state.name, state.title].some(value => {
        const trimmed = typeof value === 'string' ? value.trim() : ''
        return trimmed === 'call_mcp_tool' || trimmed === 'Run call_mcp_tool'
      })
      if (!lazyWrapper || !isRecord(state.rawInput)) return false
      const server = typeof state.rawInput.ServerName === 'string' ? state.rawInput.ServerName.trim() : ''
      const wrappedTool = typeof state.rawInput.ToolName === 'string' ? state.rawInput.ToolName.trim() : ''
      return (server === 'latch-browser' || server === 'latch_browser') && wrappedTool === tool && sameInput(state.rawInput.Arguments ?? {})
    }
    const matches = [...calls.values()].filter(
      state =>
        !state.gatewayMatched && !state.final && state.status !== 'completed' && state.status !== 'failed' && matchesBrowserCall(state),
    )
    const [oldest] = matches
    if (!oldest) return context
    oldest.gatewayMatched = true
    context.toolCallId = oldest.id.slice('tool:'.length)
    if (matches.length === 1 && oldest.decision?.outcome === 'allowed' && oldest.approvalId) context.approvalId = oldest.approvalId
    return context
  }

  private async session(
    taskId: string,
    live: Live,
    signal: AbortSignal,
    remainingMs?: (ceilingMs: number, method: string) => number,
    moreTime?: (ms: number) => void,
  ): Promise<Binding> {
    const wire = live.wire
    // Opening a session is bounded more tightly than other requests: an agent that never answers is stopped and the
    // start refused, so the session fails with a reason instead of running until the general timeout.
    const baseSetupMs = Math.min(this.limits.sessionSetupTimeoutMs, this.limits.requestTimeoutMs)
    const setup = (method: string, params: unknown, extraMeta?: Record<string, unknown>): Promise<unknown> => {
      if (live.consultationRun) this.authorizeConsultation(taskId, live.consultationRun)
      else this.runs.get(taskId)?.authorizeConsultation?.()
      this.processModeChanges.get(taskId)?.authorize?.()
      this.launchThinkingChanges.get(taskId)?.authorize?.()
      this.routeChanges.get(taskId)?.authorize?.()
      let setupMs: number
      try {
        setupMs = remainingMs ? remainingMs(baseSetupMs, method) : baseSetupMs
      } catch (error) {
        if (!(error instanceof RequestTimeout)) return Promise.reject(error)
        if (this.lives.get(taskId) === live) this.lives.delete(taskId)
        return wire.stop('stop', this.limits.stopGraceMs).then(() => {
          throw this.handshakeTimeout(method, baseSetupMs)
        })
      }
      const mergedMeta = live.gatewayMeta || extraMeta ? { ...(live.gatewayMeta ?? {}), ...(extraMeta ?? {}) } : undefined
      const request = mergedMeta && params && typeof params === 'object' ? { ...params, _meta: mergedMeta } : params
      live.openingCommands = {
        sessionId: method === 'session/resume' || method === 'session/load' ? current : undefined,
        reports: new Map(),
      }
      const began = this.clock()
      const opened = (result: unknown): unknown => {
        const how = SESSION_OPENINGS[method]
        const took = this.clock() - began
        // Only a history that still arrives takes longer than that; the settings written after it do not pay for it.
        if (took > setupMs) moreTime?.(took)
        if (how) this.telemetry.sessionOpen(taskId, how, took)
        return result
      }
      return wire.request(method, request, setupMs, signal).then(opened, async (error: unknown) => {
        if (!(error instanceof RequestTimeout)) throw error
        // The turn fails once the process is gone, as after an initialize that timed out: stdin closed, then signals.
        if (this.lives.get(taskId) === live) this.lives.delete(taskId)
        await wire.stop('stop', this.limits.stopGraceMs)
        const given = (mcpServers as Array<{ name: string }>).map(server => server.name).filter(name => !name.startsWith('latch-'))
        throw this.handshakeTimeout(method, error.afterMs ?? setupMs, given)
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
    if (task.acp.proposals || board) await this.proposals.clearProposals(taskId)
    // The team tools ride on the board's channel; the roster beside them says whether they are listed now.
    const team = task.acp.workProposals === true && this.proposals.teamTools()
    if (team) {
      await this.proposals.clearRounds(taskId)
      // A member's first start comes before the Host has it on record: its tools are listed from the start all the same,
      // and its view of the team follows as soon as the Host has it (`teamChanged`).
      // Only its very first start, before the agent has a session: later the Host alone says whether it is a member.
      const starting = task.acp.teamMember && !current ? { contract: TEAM_STARTING } : undefined
      await this.proposals
        .writeTeam(taskId, starting)
        .catch((error: unknown) =>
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
      throw foldersUnsupported(this.context, false)
    }
    const eagerSkillsMeta =
      skilled && this.selection.profile?.presetId === 'antigravity' ? { antigravity: { eagerMcpServers: ['latch-skills'] } } : undefined
    let acpSessionId: string
    let result: unknown
    let carried: string | undefined
    let reopenedFromMissing: string | undefined
    const unprompted =
      Boolean(current)
      && !task.acp.imported
      && !task.acp.fork?.native
      && !task.summary.usage
      && !task.messages.some(message => message.role === 'assistant' || message.role === 'tool')
      && !this.runs.get(taskId)?.sent
    const reopenMissing = async (error: unknown): Promise<{ sessionId: string; result: unknown }> => {
      if (!unprompted || !(error instanceof RpcError) || error.code !== RPC.notFound)
        throw await movedSession(error, live, current!, cwd, this.limits.requestTimeoutMs, signal)
      const fresh = await setup('session/new', { cwd, mcpServers, ...directories }, eagerSkillsMeta)
      const id = sessionState.safeParse(fresh)
      if (!id.success || !id.data.sessionId) throw new AppError(502, 'agent-protocol', `${this.agent.name} 未返回有效的会话标识`)
      reopenedFromMissing = current
      if (!task.acp.route && this.selection.profile?.sessionAuth) this.observeOwnLogin(live, 'authenticated')
      return { sessionId: id.data.sessionId, result: fresh }
    }
    if (!current) {
      result =
        (await this.ownFork(taskId, live, setup, mcpServers, directories))
        ?? (await setup('session/new', { cwd, mcpServers, ...directories }, eagerSkillsMeta))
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
      try {
        result = await setup(
          'session/resume',
          {
            sessionId: current,
            cwd,
            mcpServers,
            ...directories,
            ...own,
            ...(collaboration ? { collaboration } : {}),
          },
          eagerSkillsMeta,
        )
        acpSessionId = current
      } catch (error) {
        const reopened = await reopenMissing(error)
        result = reopened.result
        acpSessionId = reopened.sessionId
      }
    } else if (live.capabilities.load) {
      await assertLoadSafe(this.context, current)
      // The replay arrives before the response while the session is still unbound, so it is discarded.
      try {
        result = await setup('session/load', { sessionId: current, cwd, mcpServers, ...directories }, eagerSkillsMeta)
        acpSessionId = current
      } catch (error) {
        const reopened = await reopenMissing(error)
        result = reopened.result
        acpSessionId = reopened.sessionId
      }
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
    this.quotaReads.askQuota(live)
    if (current) this.turnSteering.lookUp(target, wire)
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
        ? this.commandReads.readCommands(live, parsed.data.availableCommands, acpSessionId)
        : undefined)
      ?? (configured && 'fromInitialize' in configured && isRecord(live.startMeta) && live.startMeta.availableCommands !== undefined
        ? this.commandReads.readCommands(live, live.startMeta.availableCommands, acpSessionId)
        : undefined)
    const openingSkills = opening?.skills?.get(acpSessionId)
    if ((commands || openingSkills) && !signal.aborted && !this.closed && !wire.stopping && this.lives.get(live.key) === live) {
      if (commands) target.commands = commands
      if (openingSkills) this.commandReads.applySkillsUpdate(live, target, openingSkills)
      this.noteCommandCatalogue(live, target)
    }
    if (reopenedFromMissing && reopenedFromMissing !== acpSessionId) {
      retireSession(this.context, target.acp, reopenedFromMissing, target.acp.account)
    }
    if (carried) {
      retireSession(this.context, target.acp, carried, target.acp.account)
      // The old route cannot open the agent's new session: from here the move stands, with this write.
      delete target.acp.routeMove
      delete target.acp.accountMove
      if (target.acp.route) target.summary.modelRoute = routeSummary(target.acp.route)
      else delete target.summary.modelRoute
      if (target.acp.account) target.summary.account = target.acp.account
      else delete target.summary.account
    }
    const goal = this.speaksForLatch() ? openedGoal(this.context, result) : undefined
    if (goal !== undefined) setGoal(target, goal)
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
    const folded = parsed.success ? foldConfig(parsed.data, latchMarks(this.context), hiddenConfig(this.context)) : undefined
    const isNewNativeSession = !current || reopenedFromMissing !== undefined
    if (folded || live.processModes?.has(acpSessionId)) {
      this.configReads.configReported(taskId)
      const earlier = isNewNativeSession ? undefined : target.config
      const nextOptions = folded?.options ?? earlier?.filter(item => !isModeOption(target, item)) ?? []
      target.config = this.offered(target, nextOptions, live.gateway)
      if (earlier) {
        if (this.selection.profile?.resumeResetsOptions) this.carryChoices(target, earlier)
        else this.carryUnavailableModel(target, earlier)
      }
      target.acp.configSource = folded?.source ?? 'options'
      target.acp.legacySelectors = folded?.legacySelectors
      this.configWrites.applyModel(target)
      // What a session on a route offers is what the gateway's service has, not the harness's own list.
      // Another account's list is that account's, not this definition's draft list.
      if (live.account === undefined) {
        if (!target.acp.route) {
          if (isNewNativeSession) this.catalogueReads.noteStartCatalogue(target, target.config, result, live.configHash)
          else this.catalogueReads.noteModelOptions(target, target.config, live.configHash)
        } else if (isNewNativeSession) this.catalogueReads.noteServiceOptions(target, target.config, live.gateway)
      }
    }
    // A restored session can come back in another mode than the previous process last reported, so the recorded
    // mode is no evidence; unless this response reports one, the mode is set and read back before the next prompt.
    if (target.config?.some(item => isModeOption(target, item)) && (folded || live.processModes?.has(acpSessionId)))
      this.modeReported(taskId)
    else if (!isNewNativeSession) this.unconfirmed.add(taskId)
    // Background warming or reattaching an idle session with no new messages must not rewrite its conversation timestamp.
    const passiveWarm = this.warming.has(taskId) && !isNewNativeSession && !carried && heldNotes.length === 0 && !this.runs.has(taskId)
    this.touch(target, 'soon', { preserveUpdatedAt: passiveWarm })
    this.mark(target.summary.id)
    this.notify(taskId)
    if (isNewNativeSession || carried) {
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
    const changing = this.changingConfigs.get(task.summary.id)
    const now = (id: string) => task.config?.find(item => item.id === id)
    const reset = earlier.filter(
      option =>
        !isModeOption(task, option)
        && option.source !== 'launch'
        && option.id !== changing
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
   * When a resumed native session's previously chosen model is no longer in the options the agent now reports (for
   * example, after switching a CLI proxy or provider outside Latch), carry it into `startConfig` so `applyStart`
   * refuses the prompt before sending rather than silently switching models.
   */
  private carryUnavailableModel(task: AcpTask, earlier: NonNullable<AcpTask['config']>): void {
    if (task.acp.route || task.summary.modelRoute || this.routeChanges.has(task.summary.id)) return
    const changing = this.changingConfigs.get(task.summary.id)
    const earlierModel = earlier.find(option => option.category === 'model')
    if (!earlierModel || !earlierModel.currentValue || earlierModel.id === changing) return
    const chosen = task.acp.startConfig ?? []
    if (chosen.some(choice => choice.configId === earlierModel.id || choice.category === 'model')) return
    const nowModel = task.config?.find(option => option.id === earlierModel.id || option.category === 'model')
    if (!nowModel || !nowModel.options.length) {
      if (!earlierModel.options.length) return
      task.acp.startConfig = [
        ...chosen,
        {
          configId: earlierModel.id,
          value: earlierModel.currentValue,
          category: 'model',
          label: earlierModel.options.find(item => item.value === earlierModel.currentValue)?.name ?? earlierModel.currentValue,
        },
      ]
      return
    }
    if (
      nowModel.options.some(item => item.value === earlierModel.currentValue)
      || this.accountMoves.isCustomModel(task, nowModel, earlierModel.currentValue)
    )
      return
    if (!nowModel.options.some(item => item.value === nowModel.currentValue)) {
      nowModel.currentValue = nowModel.options[0]!.value
    }
    task.acp.startConfig = [
      ...chosen,
      {
        configId: nowModel.id,
        value: earlierModel.currentValue,
        category: 'model',
        label: earlierModel.options.find(item => item.value === earlierModel.currentValue)?.name ?? earlierModel.currentValue,
      },
    ]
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
          ...(point.whole ? { whole: true } : {}),
          mcpServers,
          ...directories,
        })
        const forked = this.state.tasks[taskId]
        if (forked?.acp.fork) {
          forked.acp.fork.native = true
          const first = forked.messages.findIndex(message => message.role === 'user')
          if (first >= 0) editableRow(forked.messages, first).nativeFork = true
          if (point.through) {
            const preFork = this.usageAccounting.forkSessionBaseline(fork, point.through)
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
  ): { source: string; before: string; through?: string; whole?: true } | string {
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
    const next = later.find(opensTurn)
    if (next && !next.createdAt) return '来源会话没有记下下一轮开始的时间'
    // The message that opened the last turn kept: a wire that marked its turns with Latch's messages forks after it. A turn
    // the harness began by itself has no such mark.
    const opener = source.messages.slice(0, end + 1).findLast(opensTurn)
    const through = opener?.ownTurn ? undefined : opener?.id
    return {
      source: source.acp.acpSessionId,
      before: next?.createdAt ?? this.now(),
      ...(through ? { through } : {}),
      ...(next ? {} : { whole: true as const }),
    }
  }

  /**
   * What the draft chose, set once the session exists and before its first prompt: the model, then what it offers for
   * that model, then the mode, which `verifyMode` sets and reads back. Each answer is read back. A model or mode no longer
   * offered, or a model the agent does not take, refuses the turn: the refusal is returned once the rest of the draft is
   * set too, and the mode after it, so that nothing of the draft is left for later and the session shows what the next
   * send runs on. Any explicit choice that cannot be applied refuses this prompt, including thinking.
   */
  private async applyStart(
    taskId: string,
    binding: Binding,
    signal: AbortSignal,
    remainingMs?: (ceilingMs: number, method: string) => number,
  ): Promise<AppError | undefined> {
    const task = this.task(taskId)
    const chosen = task.acp.startConfig
    if (!chosen?.length) return undefined
    const name = this.agent.name
    // A draft that chose from the profile's ladder (`LADDER_MODE`) names the mode, not the option the agent reports it in.
    const live = (configId: string) =>
      configId === LADDER_MODE ? modeOption(this.task(taskId)) : this.state.tasks[taskId]?.config?.find(item => item.id === configId)
    const role = (choice: StartChoice): keyof typeof START_ORDER => {
      const option = live(choice.configId)
      const category = option ? (isModeOption(task, option) ? 'mode' : option.category) : choice.category
      if (choice.configId === 'provider') return 'provider'
      return category === 'model' || category === 'mode' ? category : 'other'
    }
    const named = (choice: StartChoice) => clip(choice.label ?? choice.value, 64)
    // Which option it was, so the refusal says more than a value: thinking by name, any other as the agent calls it.
    const what = (choice: StartChoice) => {
      const option = live(choice.configId)
      if ((option?.category ?? choice.category) === 'thought_level') return '思考档位'
      return option ? `设置「${clip(option.name, 64)}」的值` : '设置'
    }
    // Passive background warming has no user turn to refuse: keep any unavailable/unverified choices for the person's
    // next send or model change instead of dropping them silently.
    const passiveWarm = this.warming.has(taskId) && !this.runs.has(taskId) && !this.holds.has(taskId)
    // When the agent failed to report its model list at all, keep the chosen model and dependent settings pending
    // instead of erasing them on a degraded response.
    const modelOptionMissing =
      !task.acp.route && !this.hasModelOption(this.state.tasks[taskId]?.config) && chosen.some(choice => role(choice) === 'model')
    // Another setting may be written while a turn runs, which would break off over these: they stay for the next one.
    const waiting = this.runs.get(taskId)?.sent ? this.selection.profile?.betweenTurns : undefined
    // The first refusal is the one the turn reports.
    let refused: AppError | undefined
    const retained: StartChoice[] = []
    for (const choice of chosen.toSorted((a, b) => START_ORDER[role(a)] - START_ORDER[role(b)])) {
      const kind = role(choice)
      const option = live(choice.configId)
      if (option && waiting?.includes(option.id)) {
        retained.push(choice)
        continue
      }
      if (
        !option
        || !(option.options.some(item => item.value === choice.value) || this.accountMoves.isCustomModel(task, option, choice.value))
      ) {
        if (passiveWarm || (modelOptionMissing && kind !== 'mode')) retained.push(choice)
        else await this.configWrites.dropStartChoice(taskId, choice.configId)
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
            `${name} 现在没有「${named(choice)}」这个权限模式，这条消息没有发出。${this.nowUsing(taskId, modeOption(task), '权限')}`,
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
        // A deferred process-mode choice added after `ensureProcess` already bound the live process stays for the next turn.
        if (this.configWrites.changesProcessMode(task, choice.value) && this.processSettingsStaleOn(task, binding.live, choice.value)) {
          retained.push(choice)
          continue
        }
        chooseMode(task, choice.value, expectedMode(this.context, task) ?? option.currentValue)
        continue
      }
      if (option.source === 'launch' && option.currentValue !== choice.value) {
        retained.push(choice)
        continue
      }
      if (option.currentValue !== choice.value || (kind === 'model' && this.selection.profile?.reportedModelMayDiffer)) {
        try {
          await this.writeStart(taskId, binding, option, choice.value, signal, remainingMs)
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
        if (passiveWarm) retained.push(choice)
        else await this.configWrites.dropStartChoice(taskId, choice.configId)
        refused ??= new AppError(
          409,
          'model-unverified',
          `${name} 没有换到模型「${named(choice)}」，这条消息没有发出。${this.nowUsing(taskId, now, '模型')}`,
        )
        continue
      }
      if (passiveWarm) retained.push(choice)
      else await this.configWrites.dropStartChoice(taskId, choice.configId)
      refused ??= new AppError(
        409,
        'config-option-unverified',
        `${name} 没有采用${what(choice)}「${named(choice)}」，这条消息没有发出。${this.nowUsing(taskId, now, '设置')}`,
      )
    }
    const current = this.task(taskId)
    // Preserve any newer deferred choice written concurrently while `applyStart` was awaiting RPCs.
    const added = (current.acp.startConfig ?? []).filter(
      item => !chosen.some(applied => applied.configId === item.configId && applied.value === item.value),
    )
    const nextStart = [...retained, ...added.filter(item => !retained.some(kept => kept.configId === item.configId))]
    if (nextStart.length) current.acp.startConfig = nextStart
    else delete current.acp.startConfig
    this.touch(current)
    this.mark(taskId)
    this.notify(taskId)
    await this.flush(taskId)
    return refused
  }

  /** The sentence after a refused start: what the next send will use instead, and that it can be changed first. */
  private nowUsing(taskId: string, option: SessionConfigOption | undefined, control: '模型' | '权限' | '设置'): string {
    const value = control === '权限' ? (expectedMode(this.context, this.task(taskId)) ?? option?.currentValue) : option?.currentValue
    const shown = option?.options.find(item => item.value === value)?.name ?? value
    return shown === undefined ? `在${control}里换一个后重试。` : `再发送会用「${clip(shown, 64)}」，也可以先在${control}里换一个。`
  }

  /** One choice of a start, written the way the session's configuration style takes it, and its answer recorded. */
  private async writeStart(
    taskId: string,
    binding: Binding,
    option: SessionConfigOption,
    value: string,
    signal: AbortSignal,
    remainingMs?: (ceilingMs: number, method: string) => number,
  ): Promise<void> {
    const legacy = legacySelector(this.task(taskId), option)
    // A legacy agent has a method for its model and its mode only.
    if (legacy && option.category !== 'model') return
    const write = configWrite(this.context, this.task(taskId), binding.acpSessionId, option, value)
    let timeoutMs = this.limits.configTimeoutMs
    let result: unknown
    try {
      timeoutMs = remainingMs ? remainingMs(this.limits.configTimeoutMs, write.method) : this.limits.configTimeoutMs
      result = await binding.live.wire.request(write.method, write.params, timeoutMs, signal)
    } catch (error) {
      if (!(error instanceof RequestTimeout)) throw error
      if (this.lives.get(taskId) === binding.live) this.lives.delete(taskId)
      await binding.live.wire.stop('stop', this.limits.stopGraceMs)
      throw this.handshakeTimeout(write.method, timeoutMs)
    }
    const task = this.state.tasks[taskId]
    if (!task) return
    const parsed = configUpdate.safeParse(result)
    if (!legacy && parsed.success) this.reportConfig(task, parsed.data.configOptions)
    // A legacy agent answers set_model with nothing to read back but its own success.
    else if (legacy) {
      const target = task.config?.find(item => item.id === option.id)
      if (target) target.currentValue = value
      this.configWrites.applyModel(task)
    } else return
    this.touch(task)
    this.mark(taskId)
  }

  /** Why a session is gone, where that is known: Claude's record was cleaned up, or the session is in another folder. */
  private lostReason(error: RpcError): string {
    const lost = isObject(error.data) ? (error.data as { lostReason?: unknown }).lostReason : undefined
    return typeof lost === 'string' ? clip(this.redact(lost), 300) : ''
  }

  publicError(error: unknown, live: Live | undefined): AppError {
    const name = accountName(this.context, live?.account)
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
      if (error.code === RPC.notFound) {
        const why = this.lostReason(error)
        const line = why ? `${name} 找不到这个会话：${why}。请新建会话。` : '该 Harness 已找不到这个会话，请新建会话'
        return new AppError(409, 'harness-session-lost', line)
      }
      return new AppError(502, 'agent-error', errorLine(name, error, clip(this.redact(agentErrorText(error)), 1000)))
    }
    return new AppError(500, 'agent-error', `${name} 运行失败：${clip(this.redact(message(error)), 1000)}`)
  }

  /**
   * The refusal for an agent that did not answer `initialize` or opening a session in time; its process is already
   * being stopped. Often a version too old for the arguments the preset passes, so the line says where to look; some
   * wait for the MCP servers they were given (`servers`) too.
   */
  private handshakeTimeout(method: string, ms: number, servers: string[] = []): AppError {
    this.health.counters.handshakeTimeouts++
    const seconds = Math.max(1, Math.round(ms / 1000))
    const step =
      method === 'initialize'
        ? '启动握手'
        : Object.hasOwn(SESSION_OPENINGS, method) || method === 'session/fork' || method.startsWith('_latch/')
          ? '建立会话'
          : '启动设置'
    const minimum = this.selection.profile?.minimumVersion?.minimum
    const waited = servers.length ? `可能是 MCP 服务器启动太慢：${clip(servers.join('、'), 200)}。` : ''
    const hint =
      step === '启动握手'
        ? minimum
          ? `确认它是 ${minimum} 或更高版本、能在终端里正常运行后重试。`
          : '确认它能在终端里正常运行后重试。'
        : '检查网络连接与它的 MCP 或扩展配置，确认能在终端里正常运行后重试。'
    return new AppError(
      504,
      'agent-handshake-timeout',
      `${this.agent.name} ${seconds} 秒内没有完成${step}（${method}），已停止它。${waited}${hint}`,
    )
  }

  /** An agent may read its login once at startup, so a retry after logging in has to reach a new process. */
  forgetProcessAfterAuth(live: Live | undefined): void {
    if (live) void live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
  }

  /** The same for every idle process of the definition whose login is over: each would fail its next turn once. */
  private releaseAfterLogin(definitionId: string): void {
    for (const live of this.lives.values()) {
      if (live.gateway || (live.account ?? this.agent.id) !== definitionId || !this.canReloadConfig(live)) continue
      void this.releaseIdle(live.key).catch(() => {})
    }
  }

  private authMessage(live?: Live): string {
    if (this.selection.profile?.wire === 'cursor') return CURSOR_SDK_SIGN_IN
    return `${accountName(this.context, live?.account)} 还没登录。${this.selection.preset?.signIn ?? '按它自己的方式登录后重试。'}`
  }

  holdIdle(live: Live): void {
    clearTimeout(live.idleTimer)
    live.idleTimer = undefined
    live.lastUsed = Date.now()
  }

  /** Stops a task's idle process only when its session can be restored later. */
  scheduleIdle(key: string): void {
    const live = this.lives.get(key)
    if (!live?.initialized || live.wire.stopping || this.closed) return
    this.holdIdle(live)
    if (!live.capabilities.resume && !live.capabilities.load) return
    if (this.busy(key) || live.standingBackgroundTasks?.size) return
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
        if (this.lives.get(key) !== live || this.busy(key) || live.standingBackgroundTasks?.size) return
        // OpenCode can keep executing a child after the prompt has returned.
        if (live.wire.hasRunningExecution) {
          void Promise.resolve(live.wire.recheckCalls?.()).then(() => {
            if (this.lives.get(key) !== live) return
            this.background.settleGone(key, live)
            if (!live.idleTimer) this.scheduleIdle(key)
          })
          return
        }
        if (waitsForChild(live, key, this.clock(), this.idleFor(key))) return this.scheduleIdle(key)
        // A stop sent after the turn that the subagent never answered is over with its process.
        for (const child of live.children.values()) delete child.stopping
        void live.wire.stop('stop', this.limits.stopGraceMs)
      },
      live.wire.hasRunningExecution ? Math.max(1_000, this.idleFor(key)) : this.idleFor(key),
    )
    live.idleTimer.unref()
  }

  private readonly releaseAfterWarm = new Set<string>()

  async releaseIdle(sessionId: string): Promise<void> {
    if (this.warming.has(sessionId)) {
      this.releaseAfterWarm.add(sessionId)
      return
    }
    const live = this.lives.get(sessionId)
    if (
      !live
      || this.busy(sessionId)
      || live.wire.hasRunningExecution
      || Boolean(live.standingBackgroundTasks?.size)
      || hasUnsettledChildren(live, sessionId)
    )
      return
    this.holdIdle(live)
    await live.wire.stop('stop', this.limits.stopGraceMs)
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
      || this.requests.openApprovals(sessionId).length > 0
    )
      throw new AppError(409, 'task-running', '这一轮结束后才能在终端中续开')
    const live = this.lives.get(sessionId)
    if (live && (live.wire.hasRunningExecution || live.standingBackgroundTasks?.size || hasUnsettledChildren(live, sessionId)))
      throw new AppError(409, 'task-running', '后台的工作结束后才能在终端中续开')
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
      if (this.releaseAfterWarm.delete(sessionId)) await this.releaseIdle(sessionId)
    }
  }

  worksIn(sessionId: string): boolean {
    return this.busy(sessionId) || this.lives.has(sessionId) || this.lagging.has(sessionId) || !this.writePump.settled(sessionId)
  }

  holdBack(sessionId: string): void {
    if (!Object.hasOwn(this.state.tasks, sessionId)) return
    delete this.state.tasks[sessionId]
    // As at start: a creation receipt stays in the index, the others are in the session's own file.
    for (const [key, receipt] of Object.entries(this.state.receipts))
      if (receipt.taskId === sessionId && receipt.kind !== 'create') delete this.state.receipts[key]
    this.notify(sessionId)
  }

  /** Whether a turn, a start or a change of the session's settings is under way. */
  occupied(key: string, ownsModeWrite = false): boolean {
    return (
      this.runs.has(key)
      || this.attaching.has(key)
      || this.sessionCleanup.forgetting.has(key)
      || this.spawning.has(key)
      || this.holds.has(key)
      || this.checking.has(key)
      || (!ownsModeWrite && this.modeWrites.has(key))
      || this.processModeChanges.has(key)
      || this.launchThinkingChanges.has(key)
      || this.routeChanges.has(key)
      || this.lives.get(key)?.wire.hasActiveCodexMember?.() === true
    )
  }

  busy(key: string, ownsModeWrite = false): boolean {
    if (this.occupied(key, ownsModeWrite)) return true
    // A request that came after its turn waits on the person, and stopping the process would answer it.
    for (const permission of this.requests.permissions.values()) if (permission.taskId === key) return true
    return false
  }

  /** What the harness's own home says it applies here besides Latch's view (`HarnessProfile.savedRules`). */
  private async readSavedRules(taskId: string, live: Live, cwd: string): Promise<void> {
    const read = this.selection.profile?.savedRules
    // A session on a gateway route runs in a home of its own, with nothing of the person's saved there.
    if (!read || live.gateway) return
    // Where its home is, as its own process would find it: HOME and the profile's inherited names, nothing else.
    const env = { HOME: process.env.HOME || loginShellValues().HOME || '', ...storeEnvironment(this.context) }
    const notes = await read(cwd, env).catch(() => [])
    if (this.closed || !this.state.tasks[taskId]) return
    const before = this.savedRules.get(taskId) ?? []
    if (notes.length) this.savedRules.set(taskId, notes.map(note => clip(this.redact(note), 300)).slice(0, 4))
    else this.savedRules.delete(taskId)
    if (!isDeepStrictEqual(before, this.savedRules.get(taskId) ?? [])) this.notify(taskId)
  }

  /** Stops the process started for a session that was never recorded, and removes its temporary directory. */
  async discardProcess(key: string): Promise<void> {
    await this.spawning.get(key)?.catch(() => undefined)
    const live = this.lives.get(key)
    if (live) await live.wire.stop('stop', this.limits.stopGraceMs).catch(() => {})
    await removeTemporaryDirectory(this.context, tmpDirFor(this.context, key)).catch(() => {})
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

  onNotification(live: Live, method: string, params: unknown): void {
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
        const before = modeOption(task)?.currentValue
        task.config = withProcessMode(this.context, live, processMode.sessionId, task.config ?? [])
        this.configReads.configReported(task.summary.id)
        this.modeReported(task.summary.id)
        this.observeMode(task, before, processMode.mode)
        this.touch(task, 'soon', { preserveUpdatedAt: !this.runs.has(task.summary.id), messagesUnchanged: true })
        this.mark(task.summary.id, { keepCaches: true })
        this.notify(task.summary.id)
      } else {
        const child = live.children.get(processMode.sessionId)
        const childTask = child && this.state.tasks[child.taskId]
        if (child && childTask) {
          this.subagentRows.childMode(childTask, child, processMode.mode)
          this.touch(childTask, 'soon', { preserveUpdatedAt: !this.runs.has(childTask.summary.id), messagesUnchanged: true })
          this.mark(childTask.summary.id, { keepCaches: true })
          this.notify(childTask.summary.id)
        }
      }
      return
    }
    if (method === 'session/update') return this.onUpdate(live, params)
    // From an ACP wire, which reads it out of what its agent reports and takes none from the agent itself.
    if (method === BACKGROUND_UPDATE && isRecord(params))
      return this.onUpdate(live, { sessionId: params.sessionId, update: { sessionUpdate: BACKGROUND_UPDATE, work: params.work } }, true)
    if (method === QUOTA_STATUS_UPDATE) {
      if (live.account !== undefined || live.gateway) return
      const report = acpQuota(params, this.clock())
      if (report === null) this.quotaReads.clearAcpQuota()
      else if (report) this.quotaReads.noteQuota(live, report)
      return
    }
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
      if (update) this.onUpdate(live, { sessionId, update }, true)
      return
    }
    if (method === '$/cancel_request') {
      const parsed = cancelRequest.safeParse(params)
      if (!parsed.success) return
      for (const permission of [...this.requests.permissions.values()]) {
        if (permission.live === live && permission.rpcId === parsed.data.requestId)
          this.requests.closePermission(permission, new RpcError(RPC.cancelled, 'Request cancelled'))
      }
      if (parsed.data.answered && this.speaksForLatch()) this.requests.retract(live, parsed.data.requestId)
      const run = this.runs.get(live.key)
      if (run?.live === live && run.asking?.size) {
        for (const asking of [...run.asking]) {
          if (asking.rpcId === parsed.data.requestId) asking.controller.abort()
        }
      }
      return
    }
    this.unknownNotifications.note(method, live.agentVersion)
  }

  /** One of Latch's own wires speaks for the harness, and what it says of a session is Latch's reading of it. */
  private speaksForLatch(): boolean {
    return (this.selection.profile?.wire ?? 'acp') !== 'acp'
  }

  /** `read`: the profile made the update from a report of the harness's own. */
  private onUpdate(live: Live, params: unknown, read = false): void {
    const envelope = updateEnvelope.safeParse(params)
    if (!envelope.success) return
    const said = envelope.data.update.sessionUpdate
    if ((said === GOAL_UPDATE || said === BACKGROUND_UPDATE || said === SESSION_MOVED_UPDATE) && !read && !this.speaksForLatch()) return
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
      if (child) this.subagentRows.onChildUpdate(live, child, envelope.data.update)
      else if (
        acceptsOpening
        && envelope.data.update.sessionUpdate === 'available_commands_update'
        && !this.selection.profile?.readProjectedChild?.(envelope.data.update)
      ) {
        const commands = this.commandReads.readCommands(live, envelope.data.update.availableCommands, envelope.data.sessionId)
        if (commands) {
          opening.reports.set(envelope.data.sessionId, commands)
          opening.onReport?.(envelope.data.sessionId)
        }
      } else if (acceptsOpening && envelope.data.update.sessionUpdate === SESSION_SKILLS_UPDATE) {
        const skills = this.commandReads.readSkillsUpdate(live, maskKnownSecretsIn(envelope.data.update))
        if (skills) {
          opening.skills ??= new Map()
          opening.skills.set(envelope.data.sessionId, skills)
        }
      }
      return
    }
    const projected = this.selection.profile?.readProjectedChild?.(envelope.data.update)
    if (projected && !live.sessions.has(projected.child.sessionId)) {
      const child = this.subagentRows.projectedChild(live, task, envelope.data.sessionId, projected.child)
      if (child && typeof projected.value.sessionUpdate === 'string')
        this.subagentRows.onChildUpdate(live, child, projected.value as { sessionUpdate: string })
      if (child || projected.child.callId === undefined) return
    }
    // What the agent says and its tools print may hold a Latch MCP server's secret (a server echoing its environment):
    // masked before anything is stored or sent to a device.
    const normalized = this.selection.profile?.normalizeUpdate?.(envelope.data.update) ?? envelope.data.update
    // Command reports can be large. readCommands validates and redacts only their bounded public prefix.
    const update = normalized.sessionUpdate === 'available_commands_update' ? normalized : maskKnownSecretsIn(normalized)
    // The harness's own MCP servers starting: a report about the harness, not output of the session.
    if (update.sessionUpdate === MCP_STATUS_UPDATE) {
      if (this.ownMcpReads.reportsOwnMcp() && live.account === undefined) this.ownMcpReads.noteOwnMcp(update, 'session')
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
      const total = effectiveSessionUsage(task)
      const rebase =
        beforeTurnId && active?.userMessageId === beforeTurnId
          ? rebaseCodexTokens(task, active, tokenUsage(reported))
          : { rebased: false, shown: false }
      const olderTotal =
        !owner && scope === 'session' && total && (reported.inputTokens < total.inputTokens || reported.outputTokens < total.outputTokens)
      if (olderTotal && !rebase.rebased) return
      const noted = !olderTotal && noteTokens(task, owner, reported, scope, stream)
      this.touch(task, 'soon', { messagesUnchanged: !noted && !rebase.shown, staticUnchanged: true })
      this.mark(task.summary.id, { keepCaches: true })
      this.notify(taskId)
      return
    }
    if (update.sessionUpdate === CONTEXT_STEP_UPDATE) {
      const wire = this.selection.profile?.wire
      const nativeStep =
        wire === 'codex' || wire === 'claude' || wire === 'pi' || wire === 'opencode' ? contextStepUpdate.safeParse(update) : undefined
      if (!nativeStep?.success) return
      const current = this.runs.get(taskId)
      const active = current?.sent && current.live === live ? current : undefined
      const {
        stepKey,
        turnId,
        used: rawUsed,
        size: rawSize,
        durationMs: rawDuration,
        toolCalls: rawToolCalls,
        usage: rawUsage,
      } = nativeStep.data
      if (turnId && active?.userMessageId && turnId !== active.userMessageId) return
      const activeUserMessageId = active?.userMessageId ?? turnId
      if (!activeUserMessageId) return
      const normalizedUsage =
        rawUsage && this.selection.profile?.inputExcludesCache
          ? {
              ...rawUsage,
              inputTokens: rawUsage.inputTokens + (rawUsage.cachedReadTokens ?? 0) + (rawUsage.cachedWriteTokens ?? 0),
            }
          : rawUsage
      const stepUsage = normalizedUsage ? tokenUsage(normalizedUsage) : undefined
      const used = rawUsed !== undefined ? Math.round(rawUsed) : undefined
      if (used === undefined && !stepUsage) return
      const tokensOnly = task.acp.route && this.selection.profile?.gateway?.usage === 'tokens-only'
      const reportedSize = tokensOnly ? undefined : rawSize !== undefined ? Math.round(rawSize) : undefined
      const window = reportedSize ?? this.catalogueReads.declaredContext(task, live)
      const source = wire === 'claude' ? 'claude-sdk' : 'acp'
      const epoch = task.acp.contextEpoch ?? 0
      const durationMs = rawDuration !== undefined ? Math.round(rawDuration) : undefined
      const reportedToolCalls = rawToolCalls !== undefined && rawToolCalls > 0 ? rawToolCalls : undefined
      const steps = (task.windowSteps ??= [])
      const existingSeq = stepKey && active ? active.stepSequences?.get(stepKey) : undefined
      const existing = existingSeq !== undefined ? steps.find(item => item.sequence === existingSeq) : undefined
      if (existing) {
        if (used !== undefined) existing.used = used
        if (window !== undefined) {
          existing.size = window
          if (reportedSize === undefined) existing.configuredSize = true
          else delete existing.configuredSize
        }
        if (stepUsage) existing.usage = stepUsage
        if (durationMs !== undefined) existing.durationMs = durationMs
        if (reportedToolCalls !== undefined) existing.toolCalls = reportedToolCalls
        existing.epoch = epoch
        existing.at = this.now()
      } else {
        const sequence = (steps.at(-1)?.sequence ?? 0) + 1
        const promptRow = task.messages.findLast(message => message.id === activeUserMessageId && message.role === 'user')
        const freshContext = Boolean(promptRow?.freshContext && active && !active.stepFreshRecorded)
        if (freshContext && active) active.stepFreshRecorded = true
        if (stepKey && active) {
          active.stepSequences ??= new Map()
          active.stepSequences.set(stepKey, sequence)
        }
        const entry: ContextWindowStep = {
          sequence,
          at: this.now(),
          turnId: activeUserMessageId,
          source,
          epoch,
          ...(used !== undefined ? { used } : {}),
          ...(window !== undefined ? { size: window } : {}),
          ...(window !== undefined && reportedSize === undefined ? { configuredSize: true as const } : {}),
          ...(stepUsage ? { usage: stepUsage } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(reportedToolCalls !== undefined ? { toolCalls: reportedToolCalls } : {}),
          ...(freshContext ? { freshContext: true as const } : {}),
        }
        steps.push(entry)
        if (steps.length > CONTEXT_WINDOW_STEP_LIMIT) steps.splice(0, steps.length - CONTEXT_WINDOW_STEP_LIMIT)
      }
      this.touch(task, 'soon', { messagesUnchanged: true })
      this.mark(task.summary.id, { keepCaches: true })
      this.notify(taskId)
      return
    }
    if (update.sessionUpdate === QUOTA_UPDATE) {
      const report = this.selection.profile?.wire === 'codex' ? quotaReport.safeParse(update) : undefined
      if (report?.success) this.quotaReads.noteQuota(live, report.data as QuotaReport)
      return
    }
    // No output of a turn: it starts none, and says nothing of the one that runs.
    if (update.sessionUpdate === BACKGROUND_UPDATE) return this.background.reported(task, live, update.work)
    const candidate = this.runs.get(taskId)
    let run = candidate?.sent && candidate.live === live ? candidate : undefined
    if (run) run.lastEventAt = this.clock()
    const call = run ? this.selection.profile?.callUsage?.(update) : undefined
    if (run && call && run.calls !== 'unknown') run.calls = addCallTokens(run.calls, call) ?? 'unknown'
    // Anything the turn writes means its request left the queue.
    if (run?.queue && QUEUE_ENDS.has(update.sessionUpdate)) run.queue = undefined
    const retry = this.selection.profile?.readRetry?.(update)
    if (retry) {
      if (run) this.updateAppliers.showRetry(run, task, retry)
      return
    }
    if (run?.retryRow && QUEUE_ENDS.has(update.sessionUpdate)) this.updateAppliers.endRetry(run, task)
    let messagesUnchanged = false
    let staticUnchanged = false
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (run && update.content && typeof update.content === 'object' && Reflect.get(update.content, 'type') === 'image')
          run.sensitiveOutput = true
        const parsed = chunkUpdate.safeParse(update)
        if (!parsed.success) return
        const acpMessageId = parsed.data.messageId && parsed.data.messageId.length <= 200 ? parsed.data.messageId : undefined
        if (parsed.data.content.type === 'image' && update.sessionUpdate === 'agent_message_chunk') {
          if (!this.options.saveAttachment) return
          if (!run && this.subagentWaits.canBeginReactiveWakeup(task, live))
            run = this.subagentWaits.beginReactiveWakeup(task, live, 'text')
          else if (run?.reactivePhase) this.subagentWaits.reactiveOutput(run, 'text')
          else if (run) this.subagentWaits.noteParentPromptOutput(run, 'text')
          if (!run) {
            // Kept with the turn that shows it, so there is only its placeholder outside one.
            this.updateAppliers.appendStray(task, 'text', blockText(parsed.data.content), acpMessageId)
            return
          }
          run.sensitiveOutput = true
          const data = parsed.data.content.data,
            mime = parsed.data.content.mimeType
          if (!data || !mime) {
            run.notes.push('一张 Agent 图片未保存：内容无效。')
            return
          }
          const createdAt = this.now(),
            id = randomUUID()
          const queued = queueImage(this.context, run, data, mime, ref => {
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
        if (!run && this.subagentWaits.canBeginReactiveWakeup(task, live))
          run = this.subagentWaits.beginReactiveWakeup(task, live, wakeupKind)
        else if (run?.reactivePhase) this.subagentWaits.reactiveOutput(run, wakeupKind)
        else if (run) this.subagentWaits.noteParentPromptOutput(run, wakeupKind)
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
        if (run) this.updateAppliers.appendLive(run, task, kind, piece, acpMessageId)
        else this.updateAppliers.appendStray(task, kind, piece, acpMessageId)
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const parsed = toolFields.safeParse(update)
        if (
          !run
          && parsed.success
          && this.subagentWaits.canBeginReactiveWakeup(task, live)
          && (update.sessionUpdate === 'tool_call' || parsed.data.status === 'in_progress' || parsed.data.status === 'pending')
        ) {
          run = this.subagentWaits.beginReactiveWakeup(task, live, 'tool')
        } else if (run?.reactivePhase) {
          this.subagentWaits.reactiveOutput(run, 'tool')
        }
        const reported = parsed.success
          ? sessionReferences(live, task, undefined, reportedToolFields(parsed.data, this.selection.profile?.wire))
          : undefined
        if (reported && this.updateAppliers.lateToolReport(task, reported, update.sessionUpdate === 'tool_call', update)) return
        const meta = isObject(update._meta) ? (update._meta as Record<string, unknown>) : undefined
        const claudeMeta = meta && isObject(meta.claudeCode) ? (meta.claudeCode as Record<string, unknown>) : undefined
        const wire = this.selection.profile?.wire
        if (
          update.sessionUpdate === 'tool_call'
          && (wire === 'claude' || wire === 'pi')
          && run?.userMessageId
          && !claudeMeta?.parentToolUseId
        ) {
          const latestStep = task.windowSteps?.at(-1)
          if (latestStep && latestStep.turnId === run.userMessageId) {
            latestStep.toolCalls = (latestStep.toolCalls ?? 0) + 1
            this.staticRevisions.set(taskId, (this.staticRevisions.get(taskId) ?? 0) + 1)
          }
        }
        if (
          parsed.success
          && imageTool(this.context, update)
          && this.updateAppliers.applyImageTool(task, run, parsed.data, update.sessionUpdate === 'tool_call')
        )
          return
        if (reported)
          this.updateAppliers.applyTool(
            task,
            run,
            reported,
            update.sessionUpdate === 'tool_call',
            this.selection.profile?.readDenial?.(update),
            live,
            update,
          )
        const ended = this.selection.profile?.readChildEnd?.(update)
        if (ended) this.subagentRows.endChild(live, task, run, ended)
        if (run && reported) this.watchPlan(task, run, reported.toolCallId)
        return
      }
      case 'plan': {
        const parsed = planUpdate.safeParse(update)
        if (!parsed.success) return
        // The whole checklist, so the plans an agent named one by one are replaced with it.
        this.plansById.delete(task.summary.id)
        const planResult = this.updateAppliers.recordPlan(task, run, planEntries(parsed.data.entries))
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
        const planResult = this.updateAppliers.recordPlan(task, run, [...plans.values()].flat())
        if (!planResult.changed) return
        messagesUnchanged = !planResult.shown
        if (run) this.recordOutput(run)
        break
      }
      case 'session_info_update': {
        // Sent many times a turn: only a change of what the turn shows is announced, and nothing of it is stored.
        const queueChanged = readQueue(this.context, run, envelope.data.sessionId, update)
        const parsed = infoUpdate.safeParse(update)
        const title = parsed.success ? parsed.data.title?.trim().replace(/\s+/g, ' ') : undefined
        if (!title) {
          if (queueChanged) this.notify(taskId)
          return
        }
        task.summary.title = clip(title, 200)
        // The wire and then the Harness itself may report the one name.
        if (run?.renames && run.renames !== task.summary.title) {
          run.renames = task.summary.title
          this.options.titledInHarness?.(taskId)
        }
        messagesUnchanged = true
        staticUnchanged = true
        break
      }
      case 'current_mode_update': {
        const parsed = modeUpdate.safeParse(update)
        if (!parsed.success) return
        const option = modeOption(task)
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
          this.modeReported(taskId)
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
        if (!task.acp.route) this.quotaReads.noteQuota(live, this.selection.profile?.quota?.update?.(update, this.clock()))
        // Only treat `usage_update` as end of a reactive wakeup turn after final assistant text (not after a tool call or thought).
        if (
          run?.reactivePhase
          && run.wakeupEventAt !== undefined
          && run.lastWakeupKind === 'text'
          && !this.requests.hasOpenInteraction(run)
          && !this.subagentWaits.hasRunningParentTool(run)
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
        const window = reportedSize ?? this.catalogueReads.declaredContext(task, live)
        // A later window-only update must not erase this prompt's cost or the next prompt's baseline.
        if (run && !tokensOnly && cost && (attributedTurn === undefined || attributedTurn === run.userMessageId)) run.costReport = cost
        const sessionCost = tokensOnly ? undefined : (cost ?? run?.costReport)
        task.usageReport = {
          ...(used !== undefined ? { contextUsed: used, contextSource: source, contextEpoch: epoch } : {}),
          ...(window !== undefined ? { contextSize: window } : {}),
          ...(window !== undefined && reportedSize === undefined ? { configuredContextSize: true } : {}),
          ...(used !== undefined && claude?.breakdown ? { breakdown: claude.breakdown } : {}),
          ...(sessionCost ? { cost: sessionCost } : {}),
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
            const latestStep = task.windowSteps?.at(-1)
            if (latestStep && latestStep.turnId === activeUserMessageId) {
              if (window !== undefined && latestStep.size === undefined) {
                latestStep.size = window
                if (reportedSize === undefined) latestStep.configuredSize = true
              }
              if (nativeClaude) latestStep.used = used
            }
            messagesUnchanged = false
          }
        }
        break
      }
      case 'available_commands_update': {
        const commands = this.commandReads.readCommands(live, update.availableCommands, envelope.data.sessionId)
        if (!commands) return
        task.commands = commands
        this.noteCommandCatalogue(live, task)
        messagesUnchanged = true
        break
      }
      case SESSION_SKILLS_UPDATE: {
        const parsedSkills = this.commandReads.readSkillsUpdate(live, update)
        if (!parsedSkills) return
        this.commandReads.applySkillsUpdate(live, task, parsedSkills)
        this.noteCommandCatalogue(live, task)
        messagesUnchanged = true
        break
      }
      case MESSAGE_REPLACED_UPDATE: {
        const parsed = messageReplaced.safeParse(update)
        if (parsed.success) this.updateAppliers.replaceMessage(task, run, parsed.data)
        return
      }
      case GOAL_UPDATE: {
        const goal = readGoal(this.context, update.goal)
        if (goal === undefined || !setGoal(task, goal)) return
        messagesUnchanged = true
        break
      }
      case SESSION_MOVED_UPDATE: {
        const parsed = sessionMovedUpdate.safeParse(update)
        if (!parsed.success || live.sessions.has(parsed.data.next)) return
        this.followSession(live, task, run, envelope.data.sessionId, parsed.data.next, parsed.data.cleared)
        break
      }
      case 'notice': {
        const parsed = noticeUpdate.safeParse(update)
        if (!parsed.success) return
        const { severity, title, description } = parsed.data
        const said = severity === 'error' ? '报告错误' : severity === 'warning' ? '警告' : '提示'
        const row: Message = {
          id: randomUUID(),
          role: 'system',
          text: `${accountName(this.context, live.account)} ${said}：${clip(this.redact(title), 300)}${description ? `\n${clip(this.redact(description), 2000)}` : ''}`,
          createdAt: this.now(),
        }
        // In the middle of a reply it would cut a table or a code block in two.
        if (run?.segment && severity !== 'error' && (run.heldNotices?.length ?? 0) < HELD_NOTICES) {
          ;(run.heldNotices ??= []).push(row)
          return
        }
        if (run?.segment) this.updateAppliers.settleSegment(run, task, 'completed')
        task.messages.push(row)
        staticUnchanged = true
        break
      }
      case 'subagent_update': {
        const parsed = subagentUpdate.safeParse(update)
        if (!parsed.success) return
        this.subagentRows.announceChild(live, task, run, undefined, parsed.data)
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
          this.updateAppliers.settleSegment(run, task, 'completed')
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
          if (row.suggestedQuestions) row.suggestedItemId = suggestedItemId.safeParse(this.redact(update.messageId)).data
        }
        staticUnchanged = true
        break
      }
      case 'latch/codex-team-root-completed':
        if (this.selection.profile?.wire !== 'codex' || !run?.segment) return
        this.updateAppliers.settleSegment(run, task, 'completed')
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
        const status = this.updateAppliers.recordCompaction(task, run, envelope.data.sessionId, parsed.data)
        const { status: told, summary, error } = parsed.data
        // The row of one that ended holds all that is known of it: a patch with nothing to show leaves it.
        if (told == null && status !== 'in_progress' && !summary && !error) return
        this.updateAppliers.applyCompaction(task, run, accountName(this.context, live.account), { ...parsed.data, status: told ?? status })
        break
      }
      case 'compaction_summary_chunk': {
        const parsed = compactionChunk.safeParse(update)
        if (!parsed.success) return
        this.updateAppliers.applyCompaction(task, run, accountName(this.context, live.account), parsed.data)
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

  onPermission(live: Live, params: unknown, rpcId: RpcId, asked?: string): Promise<unknown> {
    return this.requests.onPermission(live, params, rpcId, asked)
  }

  private noteCommandCatalogue(live: Live, task: AcpTask): Promise<void> | undefined {
    return this.commandReads.noteCommandCatalogue(live, task)
  }
}

/** The same refusal, marked as one that certainly did not apply (`Bridge.setConfig`). */
function refusedConfig(error: unknown, outcome: ConfigRefusal): unknown {
  if (!(error instanceof AppError)) return error
  if (error.details?.configOutcome !== undefined) return error
  return new AppError(error.status, error.code, error.message, { ...error.details, configOutcome: outcome })
}
