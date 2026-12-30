import type { SkillInfo, UiPanelInfo } from './ui.ts'
import type { BundledWorkspacePage, HostFeatures } from './features.ts'
import type {
  AgentProposalState,
  AgentReachState,
  CustomAgentSummary,
  GeneralAgentSummary,
  HostComputerState,
  PersonalAgentChat,
} from './custom-agents.ts'
import type { SessionFollow } from './session-follows.ts'
import type { AgentRoomSummary } from './agent-rooms.ts'
import type { ProjectCoordinatorSummary } from './project-coordinators.ts'
import type { AgentResultState, AutomationSummary } from './automations.ts'
import type { HandoffSummary } from './handoffs.ts'
import type { TeamSummary } from './teams.ts'
import type { TeamPreset } from './team-presets.ts'
import type { AppSummary } from './apps.ts'
import type { ReviewNoteCounts } from './review-notes.ts'
import type { SessionReviewSummary } from './session-reviews.ts'
import type { Approval, RunLive, TaskDetail, TaskSummary } from './sessions.ts'
import type { CurrentDevice, PermissionLevel, PresenceAvailability } from './devices.ts'
import type { HarnessInfo } from './harnesses.ts'
import type { ProviderSummary, SessionDefaults, UnusableProvider, WorkspaceInfo, WorktreeCleanupPolicy } from './settings.ts'
import type { TaskStreamStamp } from './task-delta.ts'
import type { CustomizationState } from './customization.ts'
import type { HostNotificationsView } from './notifications-types.ts'
import type { WorkItemSummary } from './work-items.ts'
import type { WorkProposalSummary } from './work-proposals.ts'

export const HOST_API_VERSION = 1

/** Whether a Host serves bundled static web assets (`bundled`) or runs as a pure headless API server (`headless`). */
export type HostUiMode = 'bundled' | 'headless'

/** Honest offline reachability status on a computer (distinguishes configured vs currently connected). */
export interface HostReachability {
  /** Whether at least one Relay profile is configured on this Host. */
  relayConfigured: boolean
  /** Whether at least one configured Relay currently holds an active connected control connection. */
  relayConnected: boolean
  /** Whether at least one low-power push channel (Bark / ntfy / Webhook) is enabled. */
  pushConfigured: boolean
  /**
   * Whether a paired phone or tablet app can still answer an approval on this Host: a native device with a live credential
   * and an approve scope. Only in the answer to a handoff inspection (`run`), never in the snapshot; absent from older
   * Hosts, which says nothing either way.
   */
  phonePaired?: boolean
  /** Whether such a phone turned on this Host's lock-screen alerts (Apple push). Absent from older Hosts. */
  phoneAlerts?: boolean
}

export interface HostRuntimeInfo {
  platform: 'darwin' | 'linux' | 'other'
  /** True when the Host runs without a local desktop UI (Linux servers, containers, or explicit headless mode). */
  headless: boolean
  /** Local confirmation backend configured on this Host. */
  presenceBackend: 'macos-helper' | 'cli' | 'none'
}

export interface HostView {
  hostId: string
  devMode: boolean
  /** Runtime environment metadata; absent from older Hosts. */
  runtime?: HostRuntimeInfo
  /**
   * `reason` (absent from older Hosts) tells a system without local confirmation (`platform`, or `disabled` in the
   * policy) from a Mac whose confirmation component needs fixing; `message` says how.
   */
  presence: {
    status: 'available' | 'unavailable'
    /** A source Host using the installed release's signed confirmation pair. No paths leave the Host. */
    installedHelper?: true
    message?: string
    reason?: Extract<PresenceAvailability, { status: 'unavailable' }>['reason']
  }
  tls: { origin: string } | null
  native?: {
    enabled: boolean
    /** Present only while `attentionPushState` is `ready`. */
    attentionPush?: true
    /**
     * Lock-screen push on this Host, now: `ready` (a way to Apple works: a key saved on this Mac, a relay bridge named in
     * identity/apns.json, or the bridge of one of the person's own relays), `not-configured` (none of these), or
     * `unusable` (identity/apns.json or the phones' registry cannot be used; host.log says which). It changes without a
     * Host restart. Absent from older Hosts: `attentionPush` alone says ready.
     */
    attentionPushState?: 'ready' | 'not-configured' | 'unusable'
    /** While ready: `direct` (this Mac holds the Apple key) or `relay-bridge` (a relay sends to Apple). Absent from older Hosts. */
    attentionPushVia?: 'direct' | 'relay-bridge'
    /** The Host accepts `environment` (`production` | `sandbox`) when a phone subscribes or rotates its token. */
    attentionEnvironment?: true
    /** The Host accepts `withdraw: true` and then sends background pushes that withdraw alerts handled elsewhere. */
    attentionWithdraw?: true
    attentionPreview?: true
    /** Present when at least one universal low-power push channel (Bark / ntfy / Webhook) is enabled. */
    pushChannels?: { enabledCount: number }
    discoveryEpoch?: string
    directoryEpoch?: string
    relayEpoch?: string
  }
  /**
   * The latest launch that reused this running Host without applying what it brought: its own flags by name (never
   * their values) and whether Host settings from its environment were left out. `at` tells one launch from the next,
   * so the page says it once. Only while this Host runs; absent from older Hosts. `dataDir` is this Host's own data
   * directory, given to a device on this computer only, so the notice names the one Latch 服务 to stop.
   */
  ignoredLaunch?: { at: string; flags: string[]; environment?: true; otherBuild?: true; dataDir?: string }
}

/** What a device may choose when it starts a session. */
export interface HostCatalog {
  promptTemplatesVersion?: string
  /** Another value after every change of a plugin package or its build, so an open list reads again; absent from older Hosts. */
  pluginPackagesVersion?: string
  features?: HostFeatures
  /** Active contributions that the installed Web distribution can load. */
  workspacePages?: BundledWorkspacePage[]
  harnesses: HarnessInfo[]
  providers: ProviderSummary[]
  /** Enabled services left out of `providers`, so a page can say why; absent from older Hosts. */
  unusableProviders?: UnusableProvider[]
  /** Session panels contributed by enabled plugins; absent from older Hosts. */
  uiPanels?: UiPanelInfo[]
  /** Enabled Standard skills. Contents remain on the Host. */
  skills?: SkillInfo[]
  workspaces: WorkspaceInfo[]
  defaults: SessionDefaults
  /** Present when the Host supports projects of several folders, added from the desktop only; `max` folders per project. */
  projectFolders?: { max: number }
  /** Agent sessions outside a saved project each get a new folder of their own inside the start directory. */
  sessionFolders?: true
  /** Current unattended background ceiling from `policy.json`; absent from older Hosts. */
  unattendedMaxLevel?: 'L0' | 'L1' | 'L2' | 'L3'
  /** Host-level worktree automatic cleanup preferences; absent from older Hosts. */
  worktreeCleanup?: WorktreeCleanupPolicy
}

export interface AppSnapshot {
  instanceId: string
  revision?: number
  device: CurrentDevice
  host: HostView
  tasks: TaskSummary[]
  /**
   * Every Harness was mounted, listed its sessions and none is turned off, so a session missing from `tasks` (before the
   * scope and privacy filter) no longer exists. Absent: the list may be partial.
   */
  tasksComplete?: true
  /** Host time captured before a complete tasks listing began, for conservative project reading marks. */
  tasksAsOf?: string
  approvals: Approval[]
  demo: boolean
  hostName: string
  /** Default harness for new sessions. */
  harness?: { id: string; name: string }
  /** Host-known prerequisites; external drivers own their backend configuration. */
  execution?: { ready: boolean; providerId?: string; modelConfigurationRequired?: boolean }
  catalog?: HostCatalog
  /** 我的 Agent, for devices that may read them; absent otherwise and on older Hosts. */
  customAgents?: CustomAgentSummary[]
  /**
   * A 通用 kept from an earlier version, listed as one of 我的 Agent, under the same scope as customAgents; absent where
   * there is none. Nothing is built in.
   */
  generalAgent?: GeneralAgentSummary
  /** Stable interactive chats by Agent owner, under the same scope as customAgents. */
  agentChats?: Record<string, PersonalAgentChat>
  /** Multi-Agent collaborative chat rooms, under the same scope as customAgents (summaries only, never message text). */
  agentRooms?: AgentRoomSummary[]
  /** Visible only on the subscribing device, with an active all-data window. */
  sessionFollows?: SessionFollow[]
  /** Bounded project metadata for this device, without private text. */
  projectCoordinators?: ProjectCoordinatorSummary[]
  /** Open plugin-triggered topics under the same scope, with the latest inbound time known to the Host. */
  pluginTopics?: Array<{ sessionId: string; receivedAt: string }>
  /** 定时任务, under the same condition. */
  automations?: AutomationSummary[]
  /** Memory proposals by owner (an Agent's ID or `general`), under the same condition: counts only, never their text. */
  agentProposals?: Record<string, AgentProposalState>
  /** Outside requests held for the owner, by Agent, under the same condition; only Agents that hold any. */
  agentReach?: Record<string, AgentReachState>
  /** Invalidates open private reply views after a decision, delivery or permission change. */
  sourceReplyRevision?: string
  /** Private pending replies, without external addresses or message content. */
  sourceReplyAttention?: Array<{ agentId: string; sessionId: string; turnRequestId: string; id: string; revision: number }>
  /** Schedule result cards by owner, under the same condition: counts and a time only. */
  agentResults?: Record<string, AgentResultState>
  /** What the Host recorded about this computer, under the same condition: no IDs. */
  computer?: HostComputerState
  /** Handoffs whose source or target is among `tasks`; absent on older Hosts. */
  handoffs?: HandoffSummary[]
  /** Applied plugin pages; absent on older Hosts. */
  apps?: AppSummary[]
  /** 待办 this device may read: a private one only with data scope `all`. Absent on older Hosts. */
  items?: WorkItemSummary[]
  /** Agents' proposals for the board still waiting for the person, under the same rule as `items`. Absent on older Hosts. */
  workProposals?: WorkProposalSummary[]
  /** Teams whose lead the reader can see: running ones, and the last ended ones. */
  teams?: TeamSummary[]
  /** Saved Team Presets (`设置 › 团队编制`), for devices that may read sessions. */
  teamPresets?: TeamPreset[]
  /** Line feedback counts of sessions among `tasks` that have any; the notes themselves need data scope `all`. */
  reviewNotes?: ReviewNoteCounts[]
  /** Cross-agent session reviews whose source session is among `tasks`; absent on older Hosts. */
  sessionReviews?: SessionReviewSummary[]
  /** Host-derived notification feed filtered to what this caller may read; absent on older Hosts. */
  notifications?: HostNotificationsView
  /** The Host's customisation in force (docs/CUSTOMIZATION.md); absent on older Hosts. */
  customization?: CustomizationState
  version?: string
  /** Host HTTP/SSE API protocol version (`HOST_API_VERSION`). Absent from older Hosts. */
  apiVersion?: number
  /** Whether this Host bundles static web assets or runs headless without a web UI. Absent from older Hosts. */
  uiMode?: HostUiMode
  /** Host process code build digest, independent of static web assets. Absent from older Hosts. */
  hostBuild?: string
  /**
   * The build of the page that was beside the Host when it started (`build.json` in its page directory), which a newer
   * page compares with its own to say the Host needs a restart; absent from older Hosts and headless Hosts.
   */
  build?: string
  /** Honest reachability when this computer's Mac is offline (Relay configured/connected, push channels). */
  reachability?: HostReachability
  /** IANA timezone of the Host's clock (e.g. `Asia/Shanghai`, `UTC`); absent from older Hosts. */
  timezone?: string
  /** The Host's clock when it answered. */
  hostTime?: string
}

export interface ChangeEvent {
  /** Optional SHA-256 discovery-key cache hint; does not unlock content or advance body cursors. */
  discoveryEpoch?: string
  directoryEpoch?: string
  /** Optional SHA-256 ordered-relay cache hint so connected phones refresh relay changes immediately. */
  relayEpoch?: string
  type: 'refresh' | 'tasks-invalidated'
  instanceId: string
  revision: number
  sessionId?: string
  /** A background run changed phase. Applies to a listing at or after baseRevision and the same run. */
  activityUpdate?: {
    baseRevision: number
    live: RunLive
    updatedAt: string
    usage?: TaskSummary['usage']
  }
  /** Live streaming delta signal for an Agent Chat Room; lets clients pull `?after=` without reloading full snapshots. */
  roomLive?: {
    roomId: string
    liveRevision: number
  }
}

export interface TaskStateEvent {
  type: 'task-state'
  instanceId: string
  revision: number
  sessionId: string
  detail: TaskDetail
  /** The Host's clock when it sent the event. */
  hostTime?: string
  /** Full-baseline acknowledgement, only on an explicitly negotiated non-native subscription. */
  stream?: TaskStreamStamp
}

/** Why the Host is about to stop answering: restarting, updating, the computer going to sleep, or stopping. */
export type HostStateReason = 'restart' | 'update' | 'sleep' | 'shutdown'
export const HOST_STATE_REASONS: readonly HostStateReason[] = ['restart', 'update', 'sleep', 'shutdown']

/**
 * The Host's own announcement on the event stream. `stopping` and `sleeping` come just before the Host stops answering;
 * clients try again after `retryAfter` seconds instead of their usual backoff. `awake` follows the computer waking up.
 */
export interface HostStateEvent {
  type: 'host-state'
  instanceId: string
  state: 'stopping' | 'sleeping' | 'awake'
  /** With `stopping` and `sleeping` (always `sleep` there). */
  reason?: HostStateReason
  /** Seconds; with `stopping` and `sleeping`. */
  retryAfter?: number
  /** ISO time at which the state began. */
  at: string
}
