import type {
  AttachmentRef,
  FileMention,
  Approval,
  Message,
  MessageOrigin,
  ModelRef,
  AgentExecutionContext,
  RunLive,
  DriverTaskDetail,
  TaskMode,
  DriverTaskSummary,
  ModelWire,
  HarnessCatalogue,
  HarnessCommandCatalogue,
  HarnessPluginReport,
  HarnessOwnMcp,
  HarnessQuota,
  HarnessQuotaRead,
  QuotaResetOutcome,
  CatalogueRead,
  ModelCapabilities,
  PermissionTier,
  ServiceModelOptions,
  WaitingTask,
} from '@latch-code/protocol/types'

/** Minimal transcript projection for an explicit conversation reference. Positions are hints; IDs are authoritative. */
export type ConversationSelection = 'all' | 'recent' | 'prompt' | readonly { id: string; index?: number }[]
export type ConversationText = Pick<Message, 'id' | 'role' | 'text' | 'state' | 'turnId' | 'steered' | 'tool' | 'toolName'> & {
  index: number
}

export function settledConversationText(message: Message): boolean {
  return (
    (message.role === 'user' || message.role === 'assistant')
    && !!message.text
    && message.state !== 'running'
    && message.state !== 'queued'
    && message.state !== 'awaiting-approval'
  )
}

function finishedTool(message: Message): boolean {
  return message.role === 'tool' && (message.state === 'completed' || message.state === 'failed' || message.state === 'cancelled')
}

/** Applied to the output text after the Host has projected it for both the source and destination. */
export function settledReferenceText(message: Message, includeToolOutputs: boolean): boolean {
  return settledConversationText(message) || (includeToolOutputs && finishedTool(message) && !!message.text)
}

/** A tool candidate carries the fields the Host needs to apply its file and simulator protections. */
export function selectConversationText(
  messages: readonly Message[],
  selection: ConversationSelection,
  includeToolOutputs = false,
): ConversationText[] {
  const rows: ConversationText[] = []
  const take = (index: number) => {
    const { id, role, text, state, turnId, steered, toolName, tool } = messages[index]
    if (role === 'tool') {
      if (!includeToolOutputs || !finishedTool(messages[index]) || !tool?.output || tool.kind === 'think') return
      const { kind, title, input, output, outputWithoutFiles, locations, diffs } = tool
      rows.push({
        index,
        id,
        role,
        state,
        text: output,
        toolName,
        tool: {
          kind,
          title,
          input,
          output,
          outputWithoutFiles,
          ...(locations ? { locations: [...locations] } : {}),
          ...(diffs ? { diffs: diffs.map(diff => ({ ...diff })) } : {}),
        },
      })
    } else if (selection === 'prompt' || settledConversationText(messages[index])) {
      rows.push({ index, id, role, text, state, turnId, steered })
    }
  }
  if (selection === 'prompt') {
    const index = messages.findLastIndex(message => message.role === 'user' && !message.steered)
    // A question or proposed answer can contain agent-authored text. It cannot grant a conversation read.
    if (index >= 0 && !messages[index].questionReplyTo) take(index)
  } else if (selection === 'recent') {
    for (let index = messages.length - 1; index >= 0 && rows.length < 128; index--)
      if (settledConversationText(messages[index])) take(index)
    return rows.toReversed()
  } else if (selection === 'all') {
    for (let index = 0; index < messages.length; index++) take(index)
  } else {
    let byId: Map<string, number> | undefined
    for (const hint of selection) {
      let index = hint.index
      if (index === undefined || messages[index]?.id !== hint.id) {
        if (!byId) {
          const wanted = new Set(selection.map(row => row.id))
          byId = new Map()
          for (const [at, message] of messages.entries()) if (wanted.has(message.id)) byId.set(message.id, at)
        }
        index = byId.get(hint.id)
      }
      if (index !== undefined) take(index)
    }
  }
  return rows
}

/** Everything a session's detail says but its rows: a reader that needs one asks for it. */
export type DriverTaskHead = Omit<DriverTaskDetail, 'messages'>

/**
 * Which top-level rows of a session a narrow read is for:
 * - `last-turn`: from the last message that opened a turn (`opensTurn`) to the end; every row when none did.
 * - `first-user`: the first user message.
 * - `inputs`: every user message, and every other row that carries a request ID or attachments.
 * - `spoken`: every user and assistant message, and every row that opened a turn (`opensTurn`).
 * - `recentDirectTurns`: user and assistant rows since the last reset, starting at the Nth newest settled direct input.
 * - `requestId`: every user message sent by that request, steered ones included.
 * - `id`: the row of that ID.
 * - `all`: every row.
 */
export type RowSelection =
  | 'last-turn'
  | 'first-user'
  | 'inputs'
  | 'spoken'
  | 'all'
  | { recentDirectTurns: number }
  | { requestId: string }
  | { id: string }

/** Rows with their zero-based chronological positions, in order. */
export interface SelectedRows {
  /** Where the session's first user message is; -1 without one. */
  firstUser: number
  rows: Array<{ index: number; message: Message }>
}

/** The one meaning of a `RowSelection`, for drivers and for the Host reading a driver that has no `taskRows`. */
export function selectRows(messages: readonly Message[], selection: RowSelection): SelectedRows {
  const firstUser = messages.findIndex(message => message.role === 'user')
  const rows: SelectedRows['rows'] = []
  const take = (from: number, wanted: (message: Message) => boolean) => {
    for (let index = from; index < messages.length; index++) {
      const message = messages[index]!
      if (wanted(message)) rows.push({ index, message })
    }
  }
  if (selection === 'first-user') {
    if (firstUser >= 0) rows.push({ index: firstUser, message: messages[firstUser]! })
  } else if (selection === 'last-turn')
    take(
      Math.max(
        0,
        messages.findLastIndex(message => message.ownTurn !== undefined || (message.role === 'user' && !message.steered)),
      ),
      () => true,
    )
  else if (selection === 'inputs')
    take(0, ({ role, requestId, attachments }) => role === 'user' || requestId !== undefined || !!attachments?.length)
  else if (selection === 'spoken') take(0, ({ role, ownTurn }) => role === 'user' || role === 'assistant' || ownTurn !== undefined)
  else if (selection === 'all') take(0, () => true)
  else if ('id' in selection) take(0, ({ id }) => id === selection.id)
  else if ('recentDirectTurns' in selection) {
    // Work backwards before materializing driver rows. A long tool trace is never copied into a chat excerpt.
    let count = 0
    let first = messages.length
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!
      if (message.role !== 'user' || message.steered) continue
      if (message.personalChatInput === 'direct' && message.turn?.endedAt) {
        first = index
        if (++count >= selection.recentDirectTurns) break
      }
      if (message.freshContext) break
    }
    take(first, ({ role }) => role === 'user' || role === 'assistant')
  } else take(0, message => message.role === 'user' && message.requestId === selection.requestId)
  return { firstUser, rows }
}

/** One folder of a project: its ID inside the project (stable across reorders) and its absolute path. */
export interface ProjectFolder {
  id: string
  path: string
}

/**
 * A model service a harness's requests go to through the Host's gateway, as the Host derives it from its own records: the
 * service, the model chosen, the entry/upstream protocols and the service's `scheme://host:port`. Never a key or a token.
 */
export interface ModelRoute {
  providerId: string
  model: string
  wire: ModelWire
  /** Absent on existing same-protocol routes; then equal to wire. */
  upstream?: ModelWire
  origin: string
  /**
   * 「出错时改用」 as the settings had it when the session started, by a model of the route's service, in order. A request
   * the first service fails before its reply begins goes to these; one that is gone or changed since is passed over.
   */
  fallbacks?: Record<string, ModelRouteFallback[]>
}

/**
 * A saved service as a harness would reach it through the Host's gateway: the protocol the harness speaks to the gateway
 * (`entry`), the one the service speaks (`upstream`), its models and what the owner declared for them. Never a key.
 */
export interface ServiceDeclaration {
  providerId: string
  entry: ModelWire
  upstream: ModelWire
  models: readonly string[]
  modelCapabilities?: Readonly<Record<string, ModelCapabilities>>
}

/** One 「出错时改用」 candidate: another service's model, the protocol that service speaks and its `scheme://host:port`. */
export interface ModelRouteFallback {
  providerId: string
  model: string
  upstream: ModelWire
  origin: string
}

/** Evidence bound to the actual restricted process and ACP session, checked before its one prompt. */
export interface ConsultationGuardEvidence {
  sessionId: string
  runId: string
  version: number
  /** Digest binding the confirmed launch to this run and the guard version it reported. */
  executionId: string
}

/** Host-only identity of a device's request to authorize one planning turn. */
export interface TeamPlanningRequest {
  deviceId: string
  bodyHash: string
}

/** Host-only. This worker's grant to perform classified R1 file edits in this team turn. */
export interface TeamFileEdits {
  authorize(): void
  permits(toolName: string): boolean
}

export interface CreateTaskInput {
  /** Host-only. Persist on the first user message for the personal chat's history search. */
  personalChatInput?: Message['personalChatInput']
  /** Host-only. Persist the first message and its outside-content provenance together. */
  outsideContent?: true
  /**
   * Host-only. A person wrote this message in the session's own composer: turns the harness begins by itself after it, on
   * the same process, are the session's too, until it is stopped or another message says otherwise. Without it Latch
   * takes no such turn. Never persisted.
   */
  ownTurns?: true
  /** Host-only. Enforce a tool-free turn for this delegated question. */
  consultation?: true
  /** Recheck the active foreground grant immediately before sending the delegated prompt. Never persisted. */
  authorizeConsultation?: () => void
  /** Await the Host's record of a verified guard before sending the prompt, then recheck the live authorization. */
  recordConsultationGuard?: (evidence: ConsultationGuardEvidence) => Promise<void>
  /** The Host made an authoring workspace. Give its guide to the engine while keeping the person's prompt as written. */
  pluginCreation?: true
  /** Host-only execution-side guide for this first turn (e.g. team split instructions), never written into user message text. */
  turnGuide?: string
  /** Host-only. Standard plans this task using only its current input and the team split tool. */
  teamPlanning?: true
  /** With `teamPlanning`: the device and submitted request hash, atomically recorded in Standard's receipt. */
  teamPlanningRequest?: TeamPlanningRequest
  /** Scoped to this first worker turn. Does not change the session's ordinary permission mode. */
  teamFileEdits?: TeamFileEdits
  /**
   * Host-only, for drivers declaring `teamLeadWait`: record the session idle with the first user message in `messages`,
   * running no turn until member results (or the person's next message) arrive. An Agent's chat that a person's own 派活
   * opens waits for that task's result in the same way.
   */
  teamLeadWait?: true
  /** Authoritative Host-only agent context, transient for this run. */
  agentContext?: AgentExecutionContext
  /** Host-only: the ordinary report source may be checked once this session's Host metadata has settled. */
  extensionReportReady?: Promise<void>
  fileRefs?: FileMention[]
  attachments?: AttachmentRef[]
  prompt: string
  requestId: string
  /**
   * Set by the Host only: what the session is called from its start (a fork, a conversation moved to another Harness, a
   * scheduled run). A driver that names its sessions uses it instead of a name from `prompt`, which may begin with the
   * Host's record of another session. Not part of the request's identity: a retry answers with the session it made.
   */
  title?: string
  mode?: TaskMode
  /** Model for drivers that run on the Host's providers. Others may ignore it. */
  model?: ModelRef
  /**
   * Drivers that declare `models.wires`: the service this session's requests go to through `HarnessHostOptions.modelGateway`
   * instead of the harness's own login. Set by the Host only; part of the launch, so the start's fingerprint covers it.
   */
  modelRoute?: ModelRoute
  /** Absolute working directory chosen from the Host's workspaces. Absent means the driver default. */
  cwd?: string
  /**
   * Drivers that receive `folders`, or primary-only drivers implementing `commandCatalogue`: the project the session
   * starts in (`default` for the start directory). A catalogue reader uses this only to scope suggestions, not extra files.
   */
  workspaceId?: string
  /**
   * Drivers that declare `projectFolders: 'all'`, with `cwd` and `workspaceId`: every folder of that project in order;
   * `[0].path` is `cwd` (the primary folder). The driver checks them against `projects()` and keeps them for the
   * session's lifetime. Others never receive it and use `cwd` alone.
   */
  folders?: ReadonlyArray<ProjectFolder>
  /** Host-only: explicitly verified starting folder ID within `workspaceId` when starting in a non-primary project folder. */
  startFolderId?: string
  /**
   * Choices from `HarnessCatalogue`, by option ID, to set after the session opens and before the first prompt: the model
   * first, then thinking and the others, then the mode. A model or mode the agent no longer offers fails the turn; any
   * other option it no longer offers is left at its default, and the session says so.
   */
  config?: ReadonlyArray<{ configId: string; value: string }>
  /**
   * Set by the Host only, for a session a person started by hand and did not pick a mode for: the mode the harness's own
   * CLI is configured to start in, as the Host read it back itself (`Bridge.cliStartMode`). The session starts in it, and
   * when it is wider than the strictest mode of the harness that asks the driver reports it through
   * `HarnessHostOptions.modeWidened` before the session exists. Never set for an unattended run.
   */
  cliStartMode?: string
  /**
   * Drivers that declare `fork: 'native'`, for a fork of one of their own sessions: the source and the last message of
   * the turn it forks after. `prompt` then begins with the Host's text record of that history, `prefixLength` characters
   * long; a driver that forks its own record instead leaves those characters out of what it sends, and marks the first
   * user message `nativeFork`. With `instead`, the source is an earlier session the conversation has since left: its own
   * record lacks what was said elsewhere, so a driver that forks it sends `instead` in place of those characters.
   */
  fork?: { taskId: string; upToMessageId: string; prefixLength: number; instead?: string }
  /**
   * Drivers that declare `seededStart`: the session is recorded idle with no turn, and this text goes before the person's
   * first message, which starts its first turn. `prompt` is then empty. A text rebuild of an earlier session uses it, so
   * nothing reaches the model service until the person sends.
   */
  seed?: string
  /**
   * For a new seeded session only, await the Host's metadata write before adding it to the driver's tasks.
   * A rejection prevents creation. Never persist this callback or invoke it when replaying a creation receipt.
   */
  beforeSeededStart?: (sessionId: string) => Promise<void>
  /**
   * Host only, for a first prompt with conversation references. Include the grant hash in request identity. After
   * validation, await prepare with the new session ID before committing the session or starting its turn. Rejection
   * prevents creation. Never persist the callback or run it when replaying a receipt.
   */
  firstStartGuard?: { hash: string; prepare: (sessionId: string) => Promise<void> }
  /**
   * Set by the Host only: the session's agent may propose for the board (`HarnessHostOptions.proposeWork`). The driver keeps
   * it for the session's life and offers only those tools for it; it gives no other permission.
   */
  workProposals?: true
  /**
   * Set by the Host only, with `workProposals`: the session is started as a member of a team, so its first turn already
   * offers the member's team tools (`HarnessHostOptions.teamMember`), before the Host has it on record; the Host answers
   * them once it has. The driver keeps it for the session's life; it gives no other permission.
   */
  teamMember?: true
  /**
   * Set by the Host only: enables Latch's built-in Generative UI guide and `render_ui` tool for this session.
   * Grants no extra file, network, or approval permission.
   */
  generativeUi?: true
  /** L3 drivers: the launch fingerprint this start recorded. ACP refuses when absent (409 l3-confirmation-missing) or different (409 agent-definition-changed). */
  expectedLaunchHash?: string
}

export interface PromptOptions {
  /** Host-only. Send these answers for the specified assistant row, leaving the readable prompt in history. */
  questionReply?: { messageId: string; target: string; answers: { index: number; answer: string }[] }
  /** Host-only. Persist on the accepted user message for the personal chat's history search. */
  personalChatInput?: Message['personalChatInput']
  /** Host-only. Standard checks the current approval mode before committing a new foreground prompt. */
  authorizeBuiltinMode?: (mode: PermissionTier) => void
  /** This turn was explicitly submitted from the team panel to the Harness's own subagents. */
  teamRequest?: true
  /** Host-only execution-side guide for this turn only, never written into user message text. */
  turnGuide?: string
  /** Host-only: upgrades an existing session to enable Latch Generative UI (`render_ui` + guide) on its next attach. */
  generativeUi?: true
  /** Host-only. Standard plans this task without any earlier model context or tool access beyond the team split tool. */
  teamPlanning?: true
  /** With `teamPlanning`: the device and submitted request hash, atomically recorded in Standard's receipt. */
  teamPlanningRequest?: TeamPlanningRequest
  /** Scoped to the Host-authorized turn of an existing automatic team worker. */
  teamFileEdits?: TeamFileEdits
  /**
   * With `unattended`: a team round sent by the lead's agent keeps the member's chosen permission mode (owner's decision),
   * while still not carrying session-wide `allowedTools` ("本会话始终允许").
   */
  keepMode?: true
  /** Host-only. As `CreateTaskInput.ownTurns`, from this message on. */
  ownTurns?: true
  /** Host-only. Enforce a text-only reply for this turn, including when resuming a human chat. */
  consultation?: true
  /** Recheck the active foreground grant immediately before sending the delegated prompt. Never persisted. */
  authorizeConsultation?: () => void
  /** Await the Host's record of a verified guard before sending the prompt, then recheck the live authorization. */
  recordConsultationGuard?: (evidence: ConsultationGuardEvidence) => Promise<void>
  /** The agent's context as it stands for this turn; never accepted from an HTTP body. */
  agentContext?: AgentExecutionContext
  /**
   * Host-only, in an Agent's own chat: what became of the task that opened it with `teamLeadWait`. A driver asks as it
   * writes that task into the first turn (`waitingTaskContext`), and never keeps the answer.
   */
  waitingTask?: (task: string) => WaitingTask
  /** Host queue time, for the accepted user message. */
  queuedAt?: string
  fileRefs?: FileMention[]
  attachments?: AttachmentRef[]
  /** Switch the session to this model from this turn on. */
  model?: ModelRef
  /**
   * Drivers whose detail says `clearContext`: this turn starts a new context in which the agent sees none of the
   * session's earlier messages. They stay in the history, and the turn's user message carries `freshContext`.
   */
  freshContext?: true
  /**
   * The turn carries outside content the Host put in it (a 待办 thread's quotes): written with the turn's own record, as
   * `markOutsideContent` writes it, so what the context proposes from now until it starts over is external. Only drivers
   * with `markOutsideContent` take it; the Host refuses it for the others.
   */
  outsideContent?: true
  /**
   * Nobody pressed anything for this turn (a team round the lead's agent sent): what the person allowed for the whole
   * session (本会话始终允许) does not carry into it; every call that asks, asks.
   */
  unattended?: true
  /** Host-only. Offer the team tools on its explicitly authorized unattended verification turn. */
  teamReview?: true
  /** The built-in runtime rechecks an automatic continuation at acceptance and leases only these approved plugin revisions. */
  authorizeUnattended?: () => { revisions: Record<string, string>; model: ModelRef; approvalTtlMs: number }
}

export interface DecideOptions {
  /** One of `Approval.options[].id`. */
  optionId?: string
  /** Where the person decided, for the call's decision record: the Host computer's desktop app or another device. */
  via?: 'this-mac' | 'other-device'
  /**
   * With a rejection: what the person wants done instead, printable and at most 500 characters. The built-in harness
   * hands it to the model with the rejection; drivers whose permission answer carries no text ignore it.
   */
  note?: string
}

export interface CancelOptions {
  /**
   * Cancel only while this is the session's current run (`TaskSummary.runId`). A driver that tracks runs checks it in
   * the same step that starts the cancel, so a run that began afterwards keeps running.
   */
  runId?: string
  /**
   * Set by the Host when it stops the run because the Host itself is stopping (before `close()` runs), rather than a
   * person cancelling it.
   */
  reason?: 'host-stopping'
  /**
   * With `runId`. The person asked for this run to stop already and will not wait longer for the engine to settle it: a
   * driver that runs it in a process of its own ends that process now. Anything unfinished then counts as unknown. A run
   * nobody has asked to stop yet is cancelled as without it.
   */
  force?: true
}

/** Sessions by what they do now, each in one place only. */
export interface ActivityCounts {
  running: number
  waiting: number
  /** Settled, and the Harness still works by itself on what ends on its own: subagents and tasks in the background. */
  backgroundTasks?: number
  /** Settled, with nothing of the Harness's but commands left running, which may never end. */
  backgroundCommands?: number
}

export interface SetConfigOptions {
  /** Host authority, checked after async preparation and immediately before an external configuration request. */
  authorize?: () => void
  /**
   * With a model option's `serviceChoice` value: the route the Host built for that service from its own records, as it
   * builds one for a start. Set by the Host only; absent for `ownChoice`, which leaves every service.
   */
  route?: ModelRoute
  /** With `route`: the service's name as the Host's settings give it, for the session's record of the move. */
  routeName?: string
  /**
   * Set by the Host only: the session moves to the account `id` (a definition of the same preset, or the owner), with the
   * model value given. `sameStore`: both keep sessions in one store, so the agent's session resumes there. Otherwise, or
   * with `reseed`, the agent opens a new session as that account and `seed` (the Host's text record) goes before the
   * next message. `seedOutside`: the record carries what a tool returned.
   */
  account?: { id: string; sameStore: boolean; seed?: string; seedOutside?: true; reseed?: true }
}

/**
 * Where a refused config change stands, in `AppError.details.configOutcome`. `not-sent`: refused before anything reached
 * the agent. `refused`: the agent answered with an error and the session does not show the value. Either way the
 * change did not apply, and the Host records it as failed; any other error after the Host's receipt stays unknown.
 */
export type ConfigRefusal = 'not-sent' | 'refused'

/**
 * What the agent itself reports of one option now, for settling a change whose outcome is unknown. `read`: its value,
 * and `asked` when the driver counts it as the value asked for (the same, or the same written its own way). `busy`: a
 * turn, a request waiting on the person, another change, or a subagent that may still run holds the session, so
 * nothing was read. `unread`: the agent could not be asked or gave no value.
 */
export type ConfigReading =
  | { kind: 'read'; currentValue: string; asked: boolean }
  | { kind: 'busy'; reason: 'running' | 'subagents' }
  | { kind: 'unread' }

export type ConfigChangeClass = 'neutral' | 'stricter' | 'wider'

/**
 * What became of text added to a running turn. `injected`: the agent took it into the turn; nothing says it read it before
 * the turn ended. `prompt-required`: no turn could take it and nothing was sent, so it waits for the next turn instead.
 */
export type SteerOutcome = 'injected' | 'prompt-required'

export interface SteerOptions {
  /** The answer may reach only the running turn the person saw. */
  questionReply?: PromptOptions['questionReply']
  /** Recheck the device and session immediately before accepting the message. */
  authorize?(): Promise<void>
  /** Host-only. Standard checks the run's current approval mode before committing a new steer. */
  authorizeBuiltinMode?: (mode: PermissionTier) => void
  /** Pause input authority before a new message can reach the run. Settle only for an attempted delivery. */
  beforeSteer?(runId: string): ((couldBeInjected: boolean) => void) | undefined
}

export interface QueuedSteerOptions extends SteerOptions {
  runId: string
  queuedAt: string
  /** Recheck the queue's writers and the device requesting delivery immediately before sending. */
  authorize(): Promise<void>
}

/** What an L3 session would launch, for the audit and its start. */
export interface LaunchPreview {
  launchHash: string
  /**
   * The fingerprint without the project's configuration (command, arguments, variables, preset), so the Host can tell a
   * changed project configuration from a changed command; absent from drivers that do not say.
   */
  definitionHash?: string
  /** Absolute path. */
  command: string
  args: string[]
  /** Names only, sorted; values never leave the Host. */
  envNames: string[]
  /** The names the definition itself sets, sorted; absent from drivers that do not say. */
  definitionEnvNames?: string[]
  cwd: string
  /** Folders besides `cwd` the agent receives, as ordered absolute paths. Absent or empty: `cwd` only. */
  folders?: string[]
  presetId?: string
  /** The command is the preset's own, at the location the Host finds it, with the preset's arguments. */
  verified: boolean
  approvals: 'prompts' | 'none'
  readback: 'mode' | 'none'
}

/** One session the harness itself lists (ACP `session/list`): metadata only, as the harness reported it. */
export interface ExternalSession {
  agentSessionId: string
  /** Absolute, as the harness recorded it; the Host resolves it before trusting it. */
  cwd: string
  title?: string
  updatedAt?: string
}

/** What one listing found, at most 500 sessions or 20 seconds. */
export interface ExternalSessionList {
  sessions: ExternalSession[]
  /** The bound stopped the listing before the harness had no more. */
  truncated: boolean
  /**
   * Sessions the driver will not load because loading would rewrite what the session itself stores (folder grants of
   * its own), by directory only, so the Host can count those of a project; at most as many as `sessions` may hold.
   */
  withheld?: Array<{ cwd: string }>
}

/** Where an external session is loaded: its own directory, inside the project the Host checked it against. */
export interface ExternalSessionPlace {
  agentSessionId: string
  /** The session's directory, at or below `folders[0].path`. */
  cwd: string
  workspaceId: string
  /** Every folder of the project, as `CreateTaskInput.folders`; `[0]` is the primary folder. */
  folders: ReadonlyArray<ProjectFolder>
}

/**
 * A session loaded with its replay kept, on a process held for it until `closeExternalSession` or its adoption. Never a
 * prompt: nothing runs. `messages` are the replay, newest last, within the driver's bound, with tool output redacted.
 */
export interface ExternalSessionLoad {
  loadId: string
  messages: Message[]
  /** Messages of the replay the bound left out before `messages`. */
  droppedBefore: number
  /** User turns in the whole replay. */
  turns: number
  model?: string
  /** The harness neither locks a session nor says one is in use, so this load does not show it is open nowhere else. */
  useUnknown?: true
}

/**
 * Binds a new session `sessionId` (chosen by the Host, so its record can exist first) to the external session, with the
 * replay as its history. Idempotent: the same `sessionId` for the same session answers again. The external session is
 * never deleted with it.
 */
export interface ExternalSessionAdopt extends ExternalSessionPlace {
  sessionId: string
  /** A load to reuse; without it, or once it is gone, the driver loads the session again. */
  loadId?: string
  title: string
}

export interface Bridge {
  /** Whether this driver supports a text-only consultation, or the named chat is eligible for one. */
  canReceiveConsultation?(sessionId?: string): boolean
  start(): Promise<void>
  close(): Promise<void>
  listTasks(): Promise<DriverTaskSummary[]>
  /** One current, detached summary, including its live state. Undefined when this driver has no such session. */
  taskSummary?(sessionId: string): Promise<DriverTaskSummary | undefined>
  /** One authoritative reading of the summary and selected top-level rows. Opted-in tool rows carry
   * the classification fields needed for Host-side projection; only their projected outputs may enter a reference. */
  conversationText?(
    sessionId: string,
    selection: ConversationSelection,
    includeToolOutputs?: boolean,
  ): Promise<{ summary: DriverTaskSummary; messages: ConversationText[] }>
  /** One detached row by its zero-based chronological index, read together with its current total and summary. */
  taskMessage?(sessionId: string, index: number | 'latest'): Promise<{ summary: DriverTaskSummary; count: number; message?: Message }>
  /** `detail` without its rows, for a reader that needs none: every field as `detail` would give it now. */
  taskHead?(sessionId: string): Promise<DriverTaskHead>
  /** The rows `selection` names (`selectRows`), as `detail` would show them now, read together with the summary. */
  taskRows?(sessionId: string, selection: RowSelection): Promise<{ summary: DriverTaskSummary } & SelectedRows>
  detail(sessionId: string): Promise<DriverTaskDetail>
  /**
   * Optional. The mode this harness's own CLI is configured to start a session in `cwd` in, read from that CLI's own
   * settings, and whether it is wider than the strictest mode of the harness that asks. Undefined when Latch cannot read
   * them, they name no mode, or the mode they name is one this computer refuses: the session then starts in the strictest
   * mode that asks. Reads only; it starts no session and runs no turn.
   */
  cliStartMode?(cwd: string): Promise<{ mode: string; wider: boolean } | undefined>
  createTask(input: CreateTaskInput): Promise<{ sessionId: string }>
  prompt(sessionId: string, prompt: string, requestId: string, options?: PromptOptions): Promise<void>
  /** Host-only lookup: a creation receipt when sessionId is absent, otherwise a prompt receipt in that session. */
  teamPlanningReceipt?(requestId: string, sessionId?: string): Promise<(TeamPlanningRequest & { sessionId: string }) | undefined>
  /**
   * Resolves once the cancelled run has settled. `false`: nothing was cancelled, because no run was active or `runId`
   * named a run that is no longer current. Drivers that cannot tell resolve without a value.
   */
  cancel(sessionId: string, options?: CancelOptions): Promise<boolean | void>
  /**
   * Persists provenance before forwarding a local prompt through a `latch-mcp` bridge, or before the Host hands over
   * a referenced conversation (`origin`, by default `mcp-prompt`). Rejects if the session is missing or the write
   * fails. Proposals are external until the context starts over. The running turn, if any, gets `Message.origin`.
   * The marker records permission to fetch and may outlive a failed fetch.
   */
  markOutsideContent?(sessionId: string, origin?: MessageOrigin): Promise<void>
  /**
   * Optional, with `HarnessHostOptions.teamRoster`. The team this session leads changed (its members, their states, or
   * whether its agent may send them work): the driver reads `teamRoster` again for what its agent reads next.
   */
  teamChanged?(sessionId: string): Promise<void>
  /** Optional, with `HarnessHostOptions.personTitle`: the person named the session. Never rejects over the harness's answer. */
  titleChanged?(sessionId: string): Promise<void>
  /**
   * Optional. Starts the settled session's process ahead of its next turn, as that turn would, and sends nothing to the
   * model. A driver starts one only while it is under its process limit, never stopping another session's process for
   * it, and not while the session runs. `false`: nothing was started (already running, at the limit, or failed).
   */
  warm?(sessionId: string): Promise<boolean>
  /** Release an idle process after its personal chat became read-only. Never interrupt running work. */
  releaseIdle?(sessionId: string): Promise<void>
  /**
   * Optional. Returns the permanent stop code (`'permission-drift' | 'agent-definition-changed' | 'l3-confirmation-missing' | 'harness-session-lost'`)
   * when this session can never accept another turn under the current definition, or `undefined` when it remains usable.
   * Reads only; spawns no process and mutates nothing.
   */
  sessionStopReason?(sessionId: string): Promise<string | undefined>
  /**
   * Optional, with `Subagent.stoppable`. Stops one subagent's current work, named by its row's message ID, and answers its
   * open requests as cancelled; the session's turn goes on. Resolves once the stop is sent, not once it took effect: the
   * row says `stopping` until the subagent reports how it ended. `false`: that row cannot be stopped now.
   */
  cancelSubagent?(sessionId: string, subagentId: string): Promise<boolean>
  /**
   * Optional, with `BackgroundWork.stoppable`. Stops one piece of the session's background work, named by its ID, whether
   * or not a turn runs. Resolves once the stop is sent, not once it took effect: the entry says `stopping` until the
   * Harness reports that it ended. `false`: nothing of that ID can be stopped now.
   */
  stopBackground?(sessionId: string, workId: string): Promise<boolean>
  /**
   * Optional, with `Message.steerWaitsFor`. Lets the command that the added message `messageId` waits for go on in the
   * background, so that the Harness reads the message. `false`: it waits for none that can be moved now.
   */
  moveToBackground?(sessionId: string, messageId: string): Promise<boolean>
  approvals(): Approval[]
  decide(approvalId: string, decision: 'allow' | 'reject', options?: DecideOptions): Promise<boolean>
  subscribe(listener: (sessionId?: string) => void): () => void
  /**
   * Optional. The runs live now, from memory and without awaiting: the Host calls it on each change and when a silence
   * threshold falls due, so it must cost no more than the number of live runs. `TaskSummary.live` carries the same facts.
   */
  liveRuns?(): Array<{ sessionId: string; live: RunLive }>
  /**
   * Optional. O(active) in-memory counts for `/link/api/host-info` liveness probes, avoiding cloning or sorting every task
   * summary on periodic polls.
   */
  activityCounts?(): ActivityCounts | Promise<ActivityCounts>
  /**
   * Optional. Sessions this driver has on record but could not read (a stored file that does not read back): absent from
   * `listTasks`, yet not deleted. While any is held the driver's list is not whole, so the Host removes nothing tied to a
   * session for its absence from it. Answers from memory, without awaiting.
   */
  heldTaskIds?(): readonly string[]
  /**
   * Optional. Refuses what `prompt` would refuse whatever the session does meanwhile (409 `command-refused`), before the
   * Host queues it.
   */
  checkPrompt?(sessionId: string, prompt: string): Promise<void>
  /**
   * Optional, with `TaskDetail.steer`. Adds text to the session's running turn. `requestId` names it as a prompt's does: a
   * retry answers what the first request got, and one whose answer was lost is never sent again (409 `steer-unknown`).
   */
  steer?(sessionId: string, prompt: string, requestId: string, options?: SteerOptions): Promise<SteerOutcome>
  /** As steer, targeting only the named run. A run that ended or stopped taking input leaves the item queued. */
  steerQueued?(sessionId: string, prompt: string, requestId: string, options: QueuedSteerOptions): Promise<SteerOutcome>
  /**
   * As steer (or steerQueued when options names a run), delivering all attachments with the prompt. Recheck
   * options.authorize after preparing attachments, immediately before delivery. Report
   * TaskDetail.steerAttachments while available. Replays return the original outcome even after the turn ends.
   */
  steerWithAttachments?(
    sessionId: string,
    prompt: string,
    requestId: string,
    attachments: AttachmentRef[],
    options?: QueuedSteerOptions | SteerOptions,
  ): Promise<SteerOutcome>
  /**
   * Optional. Delete a settled session's data; reject with 409 `task-running` while it runs. `original`: the person chose
   * to delete an imported session's original in the harness's own record too (`HarnessDriver.historyDelete`), and the
   * Host audited that choice first.
   */
  remove?(sessionId: string, options?: { original?: boolean }): Promise<void>
  /**
   * Optional. Change one of `TaskDetail.config` for later turns. Reject with 409 `task-running`, or with
   * `details.configOutcome` (`ConfigRefusal`), only when the change certainly did not apply: the Host records that change
   * as failed, where any other error after its receipt stays unknown.
   */
  setConfig?(sessionId: string, configId: string, value: string, options?: SetConfigOptions): Promise<void>
  /**
   * Optional. Reads one option's current value from the agent itself, never from what the driver last recorded, and only
   * while the session is idle: a request that never got its answer must not be able to land after the reading, so the
   * driver may end the process it went to first. It never changes a setting, and refuses turns, additions and changes
   * of the session while it reads. `value` is what the change asked for, for `asked`.
   */
  readConfig?(sessionId: string, configId: string, value: string): Promise<ConfigReading>
  /** Optional. How a config change relates to the session's expected permission mode. */
  classifyConfigChange?(sessionId: string, configId: string, value: string): Promise<ConfigChangeClass>
  /**
   * Optional. Draft command suggestions: a cached real-session report for this exact project context when available, or
   * else the Harness's own definition-level commands; never starts a process or probes. When `sourceSessionId` is
   * returned, it is private to the Host, which must recheck source visibility and draft authorization after awaiting.
   */
  commandCatalogue?(input: {
    cwd?: string
    ownOnly?: boolean
    workspaceId?: string
    folders?: ReadonlyArray<ProjectFolder>
    modelRoute?: ModelRoute
    config?: ReadonlyArray<{ configId: string; value: string }>
  }): Promise<{ sourceSessionId?: string; catalogue: HarnessCommandCatalogue } | undefined>
  /** Optional, with `commandCatalogue`. Whether definition-level commands for the current definition have been checked. */
  commandCatalogueState?(): { checked?: true; reportedAt?: string } | undefined
  /**
   * Optional, with `commandCatalogue`. The newest cached real-session report of the current definition from any folder,
   * whose source session passes synchronous `accept` and asynchronous `verifySource` if supplied. Never starts a
   * process or probes. The Host can only publish reports that supply `current`, a synchronous check of the definition,
   * report, source and real directory. The source session ID and the check never leave the Host.
   */
  latestCommandReport?(
    accept?: (sourceSessionId: string) => boolean,
    verifySource?: (sourceSessionId: string) => Promise<boolean>,
  ): Promise<
    | {
        sourceSessionId: string
        workspaceId?: string
        catalogue: HarnessCommandCatalogue
        plugins?: HarnessPluginReport
        current?(): boolean
      }
    | undefined
  >
  /** Optional. What the harness offered when a session of its current definition last started; see `HarnessCatalogue`. */
  catalogue?(): HarnessCatalogue | undefined
  /**
   * Optional. What a draft on a model of each service offers before it starts (`ServiceModelOptions`), from the Host's
   * saved service settings as they are now: derived from a declaration where the harness's options follow it exactly,
   * else what a session of the current definition on that model reported under the same declaration.
   */
  serviceOptions?(services: readonly ServiceDeclaration[]): ServiceModelOptions[]
  /**
   * Optional. What the harness said it takes in a prompt when it last started for its current definition (images; text
   * as embedded context). Undefined until it has started once since that definition was saved.
   */
  promptCapabilities?(): { images: boolean; text: boolean } | undefined
  /** Optional, with `readCatalogue`. How the catalogue is read before a session, and how the last read went. */
  catalogueRead?(): CatalogueRead | undefined
  /**
   * Optional. Reads the catalogue without running a turn; one read at a time, and a second call shares it. `auto`: only
   * when `catalogueRead().when` is `select` and the definition is missing its list or a first check for its own
   * commands; `ran` is false otherwise.
   * `before` runs once, just before a process starts, and its failure stops the read. `model`: only what the harness
   * offers for that model of its list, such as thinking, added to the catalogue; with `auto`, only for a model nothing
   * is known of yet, and once per definition.
   */
  readCatalogue?(options: { auto: boolean; model?: string; before?: () => Promise<void> }): Promise<{ ran: boolean }>
  /**
   * Optional. The harness's own MCP servers as it reports them over its protocol (`HarnessInfo.ownMcp`); undefined for a
   * harness that does not report them.
   */
  ownMcp?(): HarnessOwnMcp | undefined
  /**
   * Optional. What the harness's own program last said about its subscription's limits (`HarnessInfo.quota`): numbers
   * and values of the protocol's fixed sets only. Undefined: nothing that still holds.
   */
  quota?(): HarnessQuota | undefined
  /** Optional, with `refreshQuota`. Reads of the limits made because someone looked (`HarnessInfo.quotaRead`). */
  quotaRead?(): HarnessQuotaRead | undefined
  /**
   * Optional. Someone looks at the limits: asks the harness's own program for them on a way that runs no model turn,
   * when what is known is missing or old. One read at a time, a second call shares it; at most one start a minute (ten
   * seconds with `retry`), bounded in time, any process it starts stopped after. `before` runs once, just before
   * anything is started or asked, and its failure stops the read.
   */
  refreshQuota?(options?: { retry?: boolean; before?: () => Promise<void> }): Promise<void>
  /**
   * Optional, with `HarnessCapabilities.models.quotaReset`. Redeems one of the subscription's rate-limit reset passes on
   * a way that opens no session and runs no model turn, passing `idempotencyKey` (a UUID) so a retry does not redeem a
   * second pass, then re-reads the limits. `before` runs once just before anything is started or asked.
   */
  resetQuota?(input: {
    idempotencyKey: string
    before?: () => Promise<void>
  }): Promise<{ outcome: QuotaResetOutcome; quota?: HarnessQuota }>
  /**
   * Optional, with `ownMcp`. 读取: asks the harness, in a process with no session, for every MCP server it has
   * configured, which it starts to answer; one read at a time. `before` runs once, just before the process starts.
   */
  readOwnMcp?(options?: { before?: () => Promise<void> }): Promise<void>
  /**
   * Optional, with `HarnessLogin.logout`. Asks the harness to log out, so that a person can sign in with another account.
   * Refused while one of its sessions runs.
   */
  logout?(): Promise<void>
  /** Optional. Model IDs a person typed; see `HarnessInfo.customModels`. */
  customModels?(): string[]
  setCustomModels?(models: readonly string[]): Promise<void>
  /** Optional, L3 drivers. What a new session in `cwd` would launch; `workspaceId` and `folders` as in `CreateTaskInput`. */
  launchPreview?(input: {
    cwd: string
    workspaceId?: string
    folders?: ReadonlyArray<ProjectFolder>
    /** Host-only. Explicitly chosen non-primary folder ID inside `workspaceId` when starting outside `folders[0]`. */
    startFolderId?: string
    modelRoute?: ModelRoute
    /** Choices that affect process startup, included in the launch fingerprint. */
    config?: ReadonlyArray<{ configId: string; value: string }>
  }): Promise<LaunchPreview>
  /**
   * Optional, with `HarnessDriver.historyImport`. The harness's own sessions, from a process in a private empty folder that
   * is stopped afterwards; 409 `history-not-supported` when the running harness cannot list or load sessions.
   */
  listExternalSessions?(): Promise<ExternalSessionList>
  /** Loads one external session and keeps its replay; 409 `history-session-busy` when the harness says it is open elsewhere. */
  loadExternalSession?(place: ExternalSessionPlace): Promise<ExternalSessionLoad>
  /** Closes a load and stops its process; unknown IDs are ignored. */
  closeExternalSession?(loadId: string): Promise<void>
  adoptExternalSession?(
    input: ExternalSessionAdopt,
  ): Promise<{ sessionId: string; launchHash: string; messageCount: number; droppedBefore: number }>
  /**
   * Which record the IDs of `listExternalSessions` belong to, stable across definitions that read the same one; the Host
   * brings in each ID of a record once. Absent: the driver alone.
   */
  historyStore?(): string
  /** The harness sessions this driver's own sessions use or used, adopted ones aside: never offered for import. */
  agentSessionIds?(): string[]
  /**
   * Optional, with `HarnessDriver.terminalResume`. Stops any warm idle process holding the session and returns the
   * one-line CLI resume command for the person to run in the session's built-in terminal. The driver starts no process
   * for the session again, `warm` included, until a turn is sent to it.
   */
  prepareTerminalResume?(sessionId: string): Promise<{ command: string }>
}
