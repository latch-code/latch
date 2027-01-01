import type { AttachmentRef } from './attachments.ts'
import type { HarnessLoginStatus } from './harnesses.ts'
import type { ModelRef } from './settings.ts'
import type { TokenUsage } from './types.ts'

/** Metadata for a workspace view compiled into both the Host and Web distributions. */
export interface BundledWorkspacePage {
  pluginId: string
  pageId: string
  version: number
}

export const PLUGIN_MARKETPLACE_PAGE = {
  pluginId: 'latch-workspace:marketplace',
  pageId: 'marketplace',
  version: 1,
} as const satisfies BundledWorkspacePage

/** Optional feature discovery; older Hosts omit these fields. */
export interface HostFeatures {
  larkConversations?: true
  sourceReplies?: true
  /** A verified sender of one conversation may be allowed to answer an Agent's questions there (`…/source-replies/:id/decider`). */
  pluginDecisions?: true
  /** 「谁能找它」: an Agent may take outside events only from listed senders and hold the rest (`…/custom-agents/:id/reach`). */
  agentReach?: true
  /** 设置 › MCP: Latch's own MCP servers (`/mcp/servers`). */
  mcp?: true
  /** 设置 › 扩展: `GET /extensions`, each Harness's reported commands and skills (docs/HARNESSES.md#扩展). */
  extensions?: true
  configReceipts?: true
  /** `/customization`: one appearance document for the Host, with revisions (docs/CUSTOMIZATION.md). */
  customization?: true
  /** `/shortcuts`: each device's own key bindings (docs/CUSTOMIZATION.md#快捷键). */
  shortcuts?: true
  /** 设置 › 数据: `/data`, `/audit/records` and the desktop's 导出全部 (docs/ARCHITECTURE.md#数据保留与导出). */
  data?: true
  /** `POST /tasks/:id/config-requests/:requestId/check`: an unknown config change settled from the agent's own reading. */
  configCheck?: true
  promptTemplates?: true
  fileSearch?: true
  /** `POST …/files/grep`: the lines of a project's text files that hold a literal text (docs/ARCHITECTURE.md#会话文件). */
  fileContentSearch?: true
  fileTree?: true
  pluginPackages?: true
  /** This Host supports a locally approved registry for previewing and staging npm releases. */
  pluginNpmRegistry?: true
  pluginExternalSources?: true
  /** Per-tool approval trust for third-party plugins (`GET/PUT /plugins/:id/tool-trust`). */
  pluginToolTrust?: true
  /** This computer can prepare a fresh session with offline plugin-authoring material. */
  pluginCreation?: true
  filePreview?: true
  nativeBulk?: true
  nativeBulkStream?: true
  nativeBulkAttachment?: true
  /** `POST /native/bulk-upload`: a relay phone sends one chunked upload's parts on a bulk connection, four in flight. */
  nativeBulkUpload?: true
  search?: true
  sessionBatch?: true
  fork?: true
  queue?: true
  /** An item can be steered into a specific running turn; queue order is compared and changed on the Host. */
  queueControl?: true
  /** `POST /tasks/:id/queue/resume` & `POST /tasks/:id/queue/clear`: one-click resume (idle or running) and batch clear. */
  queueResume?: true
  queueAttachments?: true
  questions?: true
  /** User messages retain the prompt's requestId, so a client may replace a pending bubble by identity. */
  messageIdentity?: true
  fileMentions?: true
  attachments?: true
  agentProbe?: true
  /** Saved Harness instances can bind a distinct local login. */
  harnessAccounts?: true
  usage?: true
  /** `POST /agents/:id/quota/reset` & `GET /agents/:id/quota/resets/:requestId`: redeem a subscription reset pass. */
  quotaReset?: true
  /** `/model-usage`, `/model-spend`: the usage ledger's sums, prices and monthly budgets. */
  modelUsage?: true
  /** Updating an existing address, protocol or key compares the service target inside the Host write lock. */
  providerUpdateTarget?: true
  changes?: true
  /** `/tasks/:id/review-notes`: line feedback kept on the Host. */
  reviewNotes?: true
  /** `/tasks/:id/reviews`: cross-agent one-click session reviews and `AppSnapshot.sessionReviews`. */
  sessionReviews?: true
  gitWrites?: true
  /** `/tasks/:id/git` and its stage, unstage, commit and push routes. */
  gitDelivery?: true
  /** `…/git/diff`, `stage-lines`, `unstage-lines`, `history` and `compare`: staging by line and the history views. */
  gitHunks?: true
  /** `…/git/fetch`, `pull` (fast-forward only) and `abort`, and `POST /workspaces/clone`. */
  gitSync?: true
  /** Worktree start points (`POST /tasks` `worktree` objects), `…/worktree` inventories and removal. */
  worktreeLifecycle?: true
  /** Project cleanup accepts receiptOnly to read a prior outcome without executing a new batch. */
  worktreeCleanupReceipts?: true
  /** `GET /workspaces/:id/branches` and `…/branches/switch`: a project folder's local branches and switching. */
  branchSwitch?: true
  /** `GET /workspaces/:id/folder-branches`: the current branch labels in one project's folders. */
  projectFolderBranches?: true
  terminal?: true
  /** A harness's login command can open in this computer's terminal: only on this computer, for a device with `run`. */
  loginTerminal?: true
  previewBrowser?: true
  /** `GET /tasks/:id/browser-tabs`: the session's tabs in this Mac's desktop app, read-only. */
  browserTabs?: true
  /** A one-time prompt appears only while desktop explicitly offers a field to an authorized encrypted peer. */
  browserInput?: true
  /** `/simulators`: this Mac's iOS simulators in the 设备 panel; only on host.sock, for `run` with all data. */
  simulators?: true
  customAgents?: true
  /** `wakeOn` on an Agent, `TaskSummary.wake`, `GET /github/wakes`: GitHub events start a turn (docs/ARCHITECTURE.md#按事件自动开始). */
  agentWakes?: true
  /** `POST /github/link-summaries`: read-only cached PR and issue metadata for links cited in a conversation. */
  githubLinkSummaries?: true
  /** `GET /github/avatars/:login`: read-only cached GitHub author avatars for observed pull requests and issues. */
  githubAvatars?: true
  /** The Host stores and enforces each assistant’s explicitly selected work computer. */
  agentWorkComputer?: true
  /** The Host owns the stable interactive conversation for each Personal Agent. */
  singleAgentChat?: true
  /** GET /custom-agents/learning-overview serves recent personal skill updates to full-data viewers. */
  agentLearningOverview?: true
  /** Personal chat memories, with a per-Agent switch for automatic inferences. */
  agentAutoMemory?: true
  /** Creating an Agent takes `templateId`, and the Agent keeps it. */
  agentTemplateId?: true
  /** Confirmed changes of a personal Agent's engine, with continuous read-only history. */
  agentHarnessSwitch?: true
  /** A direct personal Agent turn can look up Code project session summaries. */
  projectSessionLookup?: true
  automations?: true
  /** A manual schedule run can be bound to a failed result and a schedule revision. */
  automationResultRetry?: true
  /** `/handoffs` exists: hand chosen material to a code session and take its result back. */
  handoffs?: true
  /** Explicit questions between this Host's personal Agents, with a reply scoped to the addressed turn. */
  agentMentions?: true
  /** A device can read its own manual mention by request ID without resending it. */
  agentMentionLookup?: true
  agentBatches?: true
  /** `/custom-agents/:id/dispatch`: a person starts a task for an Agent with their own press, no model turn in between. */
  agentDirectDispatch?: true
  /** `/agent-deliveries`: a person's message to one Agent from a device, sent from no Agent's chat, read back by request ID. */
  agentDelivery?: true
  /** `GET /agent-deliveries/by-request/:id?includeReply=1`: returns the bounded, redacted reply text alongside delivery evidence. */
  agentDeliveryReply?: true
  /** `POST /agent-deliveries` accepts an optional `room` (`{ id, title? }`) to run in a detached room session instead of the Agent's 1:1 chat. */
  agentDeliveryRoom?: true
  /** `GET /agent-deliveries/by-request/:id?includeLive=1`: returns bounded ephemeral live progress (tool count, activity, and redacted live text when `includeReply=1`). */
  agentDeliveryLive?: true
  /** `POST /agent-deliveries/by-request/:id/cancel`: cancels an active turn delivered by this device. */
  agentDeliveryCancel?: true
  /** `/agent-rooms`: multi-Agent collaborative chat rooms with detached member sessions, live steering, and bounded `@` relay. */
  agentRooms?: true
  /** Reviewed room plans, ordered handoffs and explicit human decisions. */
  roomCollaboration?: true
  /** Opt-in room text posts can freeze the visible audience without requesting a reply. */
  roomTextRouting?: true
  /** The Host checks expectedMentions without scheduling later replies on the person's behalf. */
  roomDirectMentions?: true
  /** Room questions can be ignored or restored across devices without posting a reply. */
  roomQuestionDismissal?: true
  /** A room answer resolves the referenced question and continues with its author or the named local members. */
  roomQuestionReplies?: true
  /** A pending operation can check the original device's receipt without replaying its input. */
  collaborationReceipts?: true
  /** Explicit, version-bound read previews and private result notices. */
  sessionFollows?: true
  /** Structured response style and boundaries in create, detail, patch and transfers. */
  agentPersona?: true
  /** Project-scoped coordinator slots, goals, project notes and scoped conversations. */
  projectCoordinators?: true
  /** Audited project limits, patrol handovers and scoped practice revisions. */
  projectGovernance?: true
  projectLedger?: true
  /** `/agent-rooms/.../remote`: cross-computer (HTTPS & SSH) member receipts and multi-host dispatch orchestration. */
  agentRoomsRemote?: true
  /** `/tasks/:id/side-questions`: private text-only questions anchored to a Code session. */
  sideQuestions?: true
  /** `/work/items`: 待办 with 0–16 sessions, started through the same path as `POST /tasks` (docs/ARCHITECTURE.md#待办). */
  workItems?: true
  workItemReview?: true
  projectProofs?: true
  /** A pending create can look up its original receipt without creating another item. */
  workItemCreateReceipt?: true
  /** Exact work-discussion turns and bounded reply reads. */
  workItemTurns?: true
  /** Source receipts for desktop deliveries to a paired work computer. */
  remoteWorkPosts?: true
  /** `GET /work/proposals/:id`, `…/accept`, `…/dismiss`, and `AppSnapshot.workProposals`: agents' proposals for the board. */
  workProposals?: true
  /** `POST /tasks/:id/team`, `GET /teams/:id`, `POST /teams/:id/stop`, `AppSnapshot.teams` and `TaskSummary.teamOf`. */
  teams?: true
  /** `/team-presets` and `AppSnapshot.teamPresets`: reusable public team role rosters and compute profiles. */
  teamPresets?: true
  /** Direct user input can authorize automatic team creation for that turn. */
  autoTeam?: true
  /** A direct automatic team request can authorize routine project file edits for its own members. */
  autoTeamEdits?: true
  mentions?: true
  pairingV3?: true
  nativeElevation?: true
  /** Summaries carry `live` and `runEnd`, and `POST /tasks/:id/keep-waiting` exists. */
  runLiveness?: true
  /** `TaskDetail.background` and `TaskSummary.background`, and `POST /tasks/:id/stop-background` stops one of them. */
  backgroundWork?: true
  /** `POST /tasks/:id/background-command`, for an added message with `steerWaitsFor`. */
  moveToBackground?: true
  /** A cancel takes `force`: the run was asked to stop already, and the person will not wait for the Harness any longer. */
  forceStop?: true
  /** `POST /tasks/:id/warm`: the process of a session at rest may start while the person writes. */
  sessionWarm?: true
  /** `POST /tasks/:id/queue/:itemId/interrupt`: stop the named run and send this item next, alone. */
  queueInterrupt?: true
  /** `POST /tasks/:id/prompt` with `queue` takes `sendAt` in a session at rest (`PromptQueueItem.sendAt`). */
  sendLater?: true
  /** `PUT /preferences` takes `pinned`, and `SessionDefaults.pinned` reports it. */
  pinnedDefaults?: true
  /** Plugin pages: `AppSnapshot.apps`, `via` on task starts and input, `/apps/:pluginId/...`; the value is the version. */
  appPages?: 1
  /** `/history/*`: bring a session a harness had before Latch into Latch (docs/HARNESSES.md#接入已有会话); the value is the version. */
  historyImport?: 1
}

export interface SearchHit {
  sessionId: string
  messageId: string
  title: string
  snippet: string
  match: { start: number; end: number }
  updatedAt: string
  archived: boolean
}
export interface SearchResults {
  hits: SearchHit[]
  truncated: boolean
}
export interface SessionBatchResult {
  results: Array<{ id: string; ok: true } | { id: string; ok: false; code: string; message: string }>
}

export interface PromptTemplate {
  id: string
  name: string
  content: string
  scope: { kind: 'all' } | { kind: 'project'; id: string } | { kind: 'agent'; id: string }
}

/** The longest a test start runs on the Host: the handshake, then the login and version reads in the time left. */
export const AGENT_PROBE_MAX_MS = 20_000

/** A bounded initialize-only diagnostic; a successful handshake does not verify login or model access. */
export interface AgentProbeResult {
  status: 'ready' | 'authentication-required' | 'failed'
  agent?: { name?: string; version?: string }
  /**
   * The program an adapter drives, as the person installed it or the definition names it, beside the adapter in
   * `agent`; absent when the adapter runs its own copy, or drives none. No `version`: it could not be read.
   * `unchecked`: both versions are known and the pair is not one the adapter was built for; a warning only, nothing is
   * refused.
   */
  program?: { name: string; version?: string; unchecked?: true }
  capabilities: { embeddedContext?: boolean; images: boolean; resume: boolean; load: boolean; additionalDirectories: boolean }
  authMethods: Array<{ name: string; description?: string }>
  /** What the program's own status command said; absent when it has none. */
  login?: HarnessLoginStatus
  diagnostic?: string
  checkedAt: string
  launchHash: string
}

/** The editable contents of one pending item. Upload ownership and dispatch receipts stay on the Host. */
export interface QueuedPromptContent {
  model?: ModelRef
  text: string
  attachments: AttachmentRef[]
  contentRevision: number
}

/** Visible queue state; authority and deduplication receipts remain private to the Host. */
export interface PromptQueueItem {
  /** A native reader requested a preview. Load the current content and revision before editing. */
  textClipped?: true
  attachmentCount?: number
  id: string
  text: string
  queuedAt: string
  state: 'waiting' | 'parked' | 'dropped'
  reason?: string
  /** Also requires the live session to report steer and a run ID. */
  canSteer?: true
  delivery?: 'sending' | 'uncertain' | 'steer-unknown'
  /** Same for every item in this order. An existing queue starts at zero. */
  orderRevision?: number
  /** Changes only when the item is edited. Its original text has revision zero. */
  contentRevision?: number
  /**
   * Waits for this time (ISO 8601) and not for a turn: the Host sends it by itself once the time has come. One in a
   * session at most, listed last; gone as soon as a person starts a turn there another way.
   */
  sendAt?: string
}
