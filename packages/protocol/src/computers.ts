import type { AutomationRunState } from './automations.ts'
import type { BoardGroup } from './board.ts'
import type { HostReachability, HostUiMode } from './snapshot.ts'

/**
 * A computer the desktop app reaches: this Mac's Host over host.sock (`local`) or another computer's over HTTPS.
 * `stopping`/`sleeping` come from that Host's own announcement; `revoked`: that computer removed this device;
 * `wrong-host`: another Host answers at its address; `cert-error`: its certificate is not trusted; `cert-changed`: its
 * trusted certificate is not the one it was added with (renewed, or another server); `outdated`: its Latch is too old
 * to say who it is.
 */
export type ComputerState =
  | 'online'
  | 'connecting'
  | 'offline'
  | 'stopping'
  | 'sleeping'
  | 'revoked'
  | 'wrong-host'
  | 'cert-error'
  | 'cert-changed'
  | 'outdated'

/** What waits on the person in a session of another computer: an approval, a question, or a run stuck on an unsupported request. */
export type AttentionKind = 'approval' | 'question' | 'stuck'

/**
 * One session of another computer that waits on the person, as main read it from that Host's authenticated snapshot.
 * Only these fields cross computers: no message, path, argument or project (the unified list's `ComputerSession`
 * carries a project's ID and name, to this Mac's page only).
 */
export interface AttentionItem {
  hostId: string
  taskId: string
  /** The session's title, one line of at most 80 characters; empty for an untitled session. */
  title: string
  kind: AttentionKind
  /** When it began to wait (ISO). */
  since: string
  /** True when `taskId` is a hidden chat-room backing session (`TaskSummary.roomOf`), never a Code session. */
  room?: true
  /** Owning room identifier (`rm_…` on that computer, or `remote:<deviceId>:<roomId>` for a cross-computer room turn). */
  roomId?: string
}

/** Where a session of another computer stands, in one word: as the sidebar's row would say it. */
export type ComputerSessionStatus = 'waiting' | 'running' | 'failed' | 'idle'

/** Navigation stays within one authenticated computer. No path, message or command crosses the sidebar. */
export type ComputerDestination =
  /** `messageId`: the turn to show in it. */
  | { kind: 'session'; taskId: string; messageId?: string }
  | { kind: 'new-session'; workspaceId?: string }
  | { kind: 'project'; workspaceId: string; itemId?: string }
  | { kind: 'inbox'; key?: string }
  | { kind: 'agent'; agentId: string; tab?: 'home' | 'memory' | 'schedules' | 'settings' | 'code' | 'collaboration' }
  | { kind: 'new-agent' }
  | { kind: 'room'; roomId: string }
  | { kind: 'settings'; section: 'workspaces' | 'engines' | 'providers' }
  | { kind: 'add-project' }
  | { kind: 'space'; space: 'code' | 'agents' }

/** The visible right stage. Settings and other transient surfaces keep the underlying location. */
export interface ComputerPosition {
  space: 'code' | 'agents'
  workspaceId?: string
  inbox?: true
  /** The session open there, also while its start page or board covers it. */
  taskId?: string
  agentId?: string
  roomId?: string
}

export interface ComputerProject {
  id: string
  name: string
  waiting?: number
  running?: number
  hasCoordinator?: true
}

export interface ComputerAgent {
  id: string
  name: string
  status: ComputerSessionStatus
  available: boolean
  activeCodeCount?: number
  updatedAt?: string
  lastReplyAt?: string
  /** Vector appearance only. Uploaded images never cross origins. */
  avatar?: Exclude<import('./custom-agents.ts').AgentAvatar, { kind: 'image' }>
}

export interface ComputerRoom {
  id: string
  workspaceId?: string
  title: string
  status: ComputerSessionStatus
  updatedAt: string
  lastReplyAt?: string
  lastMentionAt?: string
}

/** Non-sensitive schedule summary projected to this Mac for unified Overview and Schedules views. */
export interface ComputerScheduleSummary {
  id: string
  name: string
  customAgentId: string
  agentName: string
  enabled: boolean
  state: 'off' | 'ready' | 'running' | 'paused'
  nextRunAt?: string
  lastRunAt?: string
  lastRunState?: AutomationRunState
}

/**
 * One session of another computer for this Mac's unified list, as main read it from that Host's authenticated snapshot
 * through that Host's own connection. Only these fields cross: no message, path, folder, argument or model.
 */
export interface ComputerSession {
  taskId: string
  /** Placed under the project's background work by this computer's Host. */
  background?: true
  /** One line of at most 80 characters; empty for an untitled session. */
  title: string
  status: ComputerSessionStatus
  /** Board column bucket reported by the Host, when available. */
  boardGroup?: BoardGroup
  /** The icon of the Harness it runs on (`HarnessInfo.capabilities.display.mark`); absent from an older Host. */
  mark?: string
  /** When it last changed (ISO). */
  updatedAt: string
  /** Its saved project there, by that Host's ID and name; absent for a session outside a project. */
  project?: { id: string; name: string }
}

/**
 * A computer as the desktop app's pages see it. `waiting` and `running` come only to this Mac's own page and only for
 * other computers; they are what main last read, live only while `state` is `online` (otherwise from before it went).
 */
export interface ComputerSummary {
  hostId: string
  name: string
  local: boolean
  state: ComputerState
  lastSeenAt?: string
  version?: string
  /** `credential-missing` goes with `revoked`: this Mac has no saved credential for it, which is not that computer removing this device. */
  reason?: 'restart' | 'update' | 'sleep' | 'shutdown' | 'credential-missing'
  /** Only on this Mac's own page. */
  origin?: string
  /** Only on this Mac's own page. A verified SSH management binding can coexist with HTTPS. */
  sshTarget?: string
  /** This session needs another login after it disconnects. Visible only on this Mac. */
  sshAuth?: 'temporary' | 'key-unverified'
  /** A verified management binding, full data access and permission to run. This Mac only. */
  sshAllowed?: true
  /** The newest 50 sessions that wait on the person there. */
  waiting?: AttentionItem[]
  /** Sessions running there without waiting on the person. */
  running?: number
  /** Only on this Mac's own page: its newest Code sessions as main last read them (stale unless `state` is `online`). */
  sessions?: ComputerSession[]
  /** Only on this Mac. Missing means unavailable or outside the device's authorized scope. */
  projects?: ComputerProject[]
  agents?: ComputerAgent[]
  rooms?: ComputerRoom[]
  /** Scheduled tasks summary on this computer (this Mac only, no prompts or paths). */
  schedules?: ComputerScheduleSummary[]
  /** IANA timezone reported by this computer's Host (e.g. `Asia/Shanghai`, `UTC`). */
  timezone?: string
  canRun?: boolean
  /** Whether this computer supports cross-computer Agent deliveries (`agentDelivery` feature). */
  canDeliverAgent?: boolean
  hasMoreSessions?: true
  directoryVersion?: 1
  /** Host API protocol version reported by this computer, when known. */
  apiVersion?: number
  /** Whether this computer runs as a headless Host Server or serves bundled web assets. */
  uiMode?: HostUiMode
  /** Last observed Linux systemd persistence outcome for this SSH-managed computer. This Mac only. */
  systemdStatus?: 'enabled' | 'enabled-no-linger' | 'skipped-external' | 'unavailable' | 'failed'
  /** Honest offline reachability on this computer (Relay configured/connected, push channels). This Mac only. */
  reachability?: HostReachability
  /** Invalidates currently displayed older pages after an identity or access change. */
  generation?: number
}
