import { useEffect, useState } from 'react'
import type {
  ComputerDestination,
  ComputerSession,
  ComputerSummary,
  HostReachability,
  ProviderKind,
  RemoteBrowseResult,
  RemoteHarnessEntry,
  RemoteHostDoctorReport,
  RemoteHostLogsResult,
  RemoteHostStartOutcome,
  RemoteProviderSummary,
  RemoteRestartOutcome,
} from '@latch-code/protocol'
import type { HostRef } from './apiHost.ts'
import { defineCopy } from './i18n.ts'

const COPY = defineCopy(
  {
    finder: '在访达中显示',
    explorer: '在资源管理器中显示',
    fileManager: '在文件管理器中显示',
  },
  {
    finder: 'Show in Finder',
    explorer: 'Show in File Explorer',
    fileManager: 'Show in file manager',
  },
)

/** What adding folders as projects through the desktop shell came to. */
export type FolderResult =
  | {
      status: 'added'
      added: Array<{ workspaceId: string; path: string }>
      /** Paths the Host did not add, with its answer's status, error code and words (0: the Host was not reached). */
      refused: Array<{ path: string; status: number; code: string; message?: string }>
    }
  | { status: 'canceled' }
  /** Another native dialog is open. */
  | { status: 'busy' }
  | { status: 'failed'; code: string }

export interface ShellHarnessAccounts {
  /** The desktop app's folder picker for an account's existing configuration folder; the path only fills the form. */
  chooseConfigDirectory(): Promise<string | undefined>
}

type RevealResult = { status: 'shown' } | { status: 'busy' } | { status: 'failed'; code: string }

/**
 * The system file manager, through the desktop shell's main process: the native open panel, folders dropped from
 * Finder (main asks for a native confirmation first) and showing a project's folder in Finder. The page never sends a
 * path for these.
 */
export interface ShellFolders {
  /** Signed multi-folder requests; absent from shells that post the old unsigned path body. */
  protocolVersion?: 1
  pick: (workspaceId?: string, replaceFolderId?: string) => Promise<FolderResult>
  drop: { (files: readonly File[]): Promise<FolderResult>; (workspaceId: string, files: readonly File[]): Promise<FolderResult> }
  reveal: (workspaceId: string, folderId?: string) => Promise<RevealResult>
  revealAgentHome?: (agentId: string) => Promise<RevealResult>
  saveSessionFolder?: (sessionId: string) => Promise<FolderResult>
  /** 克隆: main asks where with the native panel; the clone then goes on in the Host (`/workspaces/clone/:id`). */
  clone?: (url: string) => Promise<CloneStart>
  /** 设置 › 数据: Finder shows the Host's data directory; main reads its path from the Host. */
  revealData?: () => Promise<RevealResult>
  /** 导出全部: main asks where with the native panel; the export then goes on in the Host (`/data/export/:id`). */
  exportData?: () => Promise<ExportStart>
  /**
   * 导出后删除: main asks where with the native panel; the Host writes the archive, then deletes the Agent (or the
   * leftover folder) and its home (`/custom-agents/folder-exports/:requestId`).
   */
  exportAgentFolder?: (target: { agentId: string; requestId: string } | { folder: string; requestId: string }) => Promise<AgentFolderStart>
}

/** What asking main to export an Agent's folder came to. */
export type AgentFolderStart = { status: 'exporting' } | { status: 'canceled' } | { status: 'busy' } | { status: 'failed'; code: string }

/** What asking main to export came to: the export under way, or why it did not start. */
type ExportStart =
  | { status: 'exporting'; id: string; name: string }
  | { status: 'canceled' }
  | { status: 'busy' }
  | { status: 'failed'; code: string }

/** What asking main to clone came to: the clone under way, or why it did not start. */
type CloneStart =
  | { status: 'cloning'; id: string; name: string }
  | { status: 'canceled' }
  | { status: 'busy' }
  | { status: 'failed'; code: string; refused?: Array<{ path: string; status: number; code: string; message?: string }> }

/** What main answers when asked to open this Host's page in the default browser. */
type OpenInBrowserResult = { ok: true } | { ok: false; status: number; error: string; message: string; retryAfter?: number }

/** The Host's life on this Mac as the desktop app's main process runs it (apps/desktop/src/lifecycle.cjs). */
export interface ShellLifecycle {
  /** 「让 Latch 在后台运行」: the macOS login item, which only a packaged Latch.app can register. */
  loginItem: { available: boolean; enabled: boolean; needsApproval: boolean; reason?: 'development' | 'platform' }
  /** Idle sleep held off while the Host has work; the display may still sleep. */
  keepAwake: {
    enabled: boolean
    active: boolean
    /** `schedule`: an Agent's 「到点前后保持唤醒」 near one of its scheduled times. */
    cause: 'running' | 'waiting' | 'schedule' | null
    power: 'ac' | 'battery'
    batteryLimitReached: boolean
    /** Absent from older shells. */
    scheduleLimitReached?: boolean
  }
  /** Whether main starts the Host again after a crash, and where that stands. */
  host: {
    /** `unresponsive`: the process is alive but has not answered over host.sock three checks in a row. */
    status: 'running' | 'unresponsive' | 'starting' | 'restarting' | 'stopped' | 'crashed' | 'crash-loop'
    supervised: boolean
    reason?: 'external' | 'environment'
    restartInMs?: number
    crashes: number
  }
}

export type ShellLifecycleResult = { ok: true; lifecycle: ShellLifecycle } | { ok: false; error: string; message: string }

export interface ShellSshReadinessView {
  remoteLogin: 'on' | 'off'
  cli: 'bundled' | 'linked' | 'unlinked' | 'occupied' | 'host-mismatch' | 'runtime-incompatible' | 'unavailable'
  targets: string[]
}

export interface ShellSshReadiness {
  get(): Promise<ShellSshReadinessView | undefined>
  openSharingSettings(): Promise<boolean>
}

export interface ShellCli {
  status: 'unavailable' | 'unlinked' | 'linked' | 'occupied'
  path: string
  target: string
  inPath: boolean
  error?: string
}

/** What the desktop app may do with a file a message refers to, as the Host and this computer decided. */
export type FileInspection =
  | {
      status: 'ok'
      name: string
      /** `editor`: shells from before 在编辑器中打开 leave it out. */
      actions: { reveal: boolean; quickLook: boolean; open: boolean; editor?: boolean }
      /** Why an action is not offered: an error code (`file-secret`, `file-type-refused`, `unsupported`…). */
      refused?: { quickLook?: string; open?: string; editor?: string }
    }
  /** Not a file the Host will act on: `file-missing`, `file-outside-folders`, `file-protected`… */
  | { status: 'refused'; code: string }
  | { status: 'busy' }
  | { status: 'failed'; code: string }

export type FileActionResult =
  | { status: 'shown' }
  | { status: 'opened' }
  | { status: 'refused'; code: string }
  | { status: 'busy' }
  | { status: 'failed'; code: string }

/** Which of a batch of references are files the Host would act on, as the references the page sent. */
export type FileKnownResult = { status: 'ok'; known: string[] } | { status: 'busy' } | { status: 'refused' | 'failed'; code: string }

/**
 * A file a message refers to, in the system's own tools, through the desktop shell's main process: main asks the
 * Host, which checks the file and records the action, and only then shows it in Finder, previews it with Quick Look
 * or opens it with its default application. The page sends the session and the reference as the message wrote it.
 */
export interface ShellFiles {
  /** Version 2 also accepts a real workspace context and an authorized handle. */
  protocolVersion?: 2
  inspect: (sessionId: string, path: string) => Promise<FileInspection>
  /** Up to 64 references at once (inline code, a tool's targets); shells from before it do not have it. */
  known?: (sessionId: string, paths: string[]) => Promise<FileKnownResult>
  reveal: (context: string | { workspaceId: string; harnessId: string }, target: string | { handle: string }) => Promise<FileActionResult>
  quickLook: (
    context: string | { workspaceId: string; harnessId: string },
    target: string | { handle: string },
  ) => Promise<FileActionResult>
  open: (context: string | { workspaceId: string; harnessId: string }, target: string | { handle: string }) => Promise<FileActionResult>
  /**
   * 在编辑器中打开 in the editor chosen in 设置 (`ShellEditors`), at `line` when known. Main starts it only right after a
   * real click or key on this page; shells from before it do not have it.
   */
  editor?: (
    context: string | { workspaceId: string; harnessId: string },
    target: string | { handle: string },
    line?: number,
  ) => Promise<FileActionResult>
}

/** The code editors main found on this Mac (a fixed list of bundle IDs) and the one the person chose. */
export type EditorList = { status: 'ok'; editors: { id: string; name: string }[]; chosen: string | null }

export interface ShellEditors {
  protocolVersion: 1
  list(): Promise<EditorList | { status: 'failed' | 'refused'; code: string }>
  choose(id: string): Promise<EditorList | { status: 'failed' | 'refused'; code: string }>
}

export interface NotificationPreferences {
  completion: boolean
  failure?: boolean
  approval: boolean
  title: boolean
  sound?: boolean
  supported: boolean
  consent?: 'unasked' | 'accepted' | 'declined'
}

/**
 * The desktop app's own updates as main's updater sees them (apps/desktop/src/updater.cjs). The page never gets a
 * download address or a file path.
 */
export type UpdateState =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'waiting'
  | 'installing'
  | 'failed'
  | 'unsupported'

export interface UpdateView {
  state: UpdateState
  /** This app's version, which may differ from the Host's. */
  appVersion: string
  autoDownload: boolean
  /** 下次退出时安装 was chosen. */
  installAtQuit: boolean
  /** Why this build cannot update itself (`unsupported`). */
  reason?: 'development' | 'not-configured' | 'unsigned' | 'platform'
  checkedAt?: string
  release?: {
    version: string
    publishedAt: string
    notes: { 'zh-CN': string; en: string }
    size: number
    /** `app`: only the app restarts; `host`: this Mac's Host changes too, after its sessions settle. */
    plan: 'app' | 'host'
    /** Plugins on now that the new version will turn off on its first start (assets kept). */
    incompatiblePlugins: Array<{ id: string; name: string }>
  }
  progress?: { received: number; total: number }
  /**
   * What the install waits for: sessions running, waiting for an approval, at work in the background or with a write whose
   * result is unknown, queued messages and terminals running a command. Local services and commands left running end with
   * it; they are listed, not waited for.
   */
  waiting?: {
    count: number
    running: number
    waiting: number
    unknown: number
    queued: number
    terminals: number
    services: number
    backgroundTasks?: number
    backgroundCommands?: number
  }
  failure?: { stage: 'check' | 'download' | 'verify' | 'install' | 'gate'; code: string }
  /** Plugins an earlier update turned off because the new version could not load them. */
  heldPlugins: Array<{ id: string; name: string }>
}

export interface ShellUpdates {
  get(): Promise<UpdateView | undefined>
  check(): Promise<UpdateView | undefined>
  download(): Promise<UpdateView | undefined>
  install(when?: 'now' | 'at-quit'): Promise<UpdateView | undefined>
  cancelWaiting(): Promise<UpdateView | undefined>
  setAutoDownload(enabled: boolean): Promise<UpdateView | undefined>
  /** Main pushes each change; returns the function that stops listening. */
  onChange(callback: (view: UpdateView) => void): () => void
  /** 「检查更新…」 in the app menu: show Settings › 关于. */
  onShow(callback: () => void): () => void
}

export type { ComputerState } from '@latch-code/protocol'
/** A computer as the desktop app's pages see it (`ComputerSummary` in @latch-code/protocol). */
export type ComputerView = ComputerSummary

export type SshPromptView =
  | { id: string; kind: 'start-host' | 'restart-host' }
  | { id: string; kind: 'macos-install'; retry?: boolean }
  | {
      id: string
      kind: 'install' | 'update'
      arch: 'x64' | 'arm64'
      version: string
      previousVersion?: string
      bytes: number
      runtime?: string
      systemdAvailable?: true
      dropsBundledWeb?: true
    }
  | { id: string; kind: 'host-key'; keyFingerprint: string }
  | { id: string; kind: 'password' | 'passphrase' | 'otp'; retry?: boolean; canBootstrapKey?: boolean }

export interface ComputersView {
  computers: ComputerView[]
  /**
   * Only on this Mac's own page: an addition in progress, and the code to compare once it waits on the other computer.
   * Over SSH (`alias` or `sshTarget`) it first fetches that computer's link (`ssh`, no address yet).
   */
  adding?: {
    stage: 'ssh' | 'checking' | 'waiting'
    managing?: string
    step?: 'runtime' | 'transfer' | 'starting' | 'key' | 'pairing'
    percent?: number
    origin?: string
    alias?: string
    sshTarget?: string
    fingerprint?: string
    prompt?: SshPromptView
  } | null
  /** Only on this Mac's own page: another computer's credentials could not be opened, so the list is read-only. */
  problem?: 'credentials'
  /** Only on this Mac's own page: every saved computer is in this list, so one that is not has been removed. */
  complete?: true
}

/** An SSH alias from this Mac's ~/.ssh/config, with its effective target as `ssh -G` resolves it. */
export interface SshHostView {
  alias: string
  /** The effective login name, when it is not this Mac's own. */
  user?: string
  /** The effective host name, when it is not the alias. */
  hostName?: string
  /** It looks like a code-hosting service: listed behind 显示全部. */
  hidden?: true
}

/** A nearby computer advertising `_ssh._tcp` over Bonjour while 添加电脑 is open. */
export interface DiscoveredSshHostView {
  name: string
  hostName: string
  port: number
  target: string
}

export type SystemdInstallStatus = 'enabled' | 'enabled-no-linger' | 'skipped-external' | 'unavailable' | 'failed'

export type ComputerResult =
  | {
      ok: true
      hostId?: string
      revokedThere?: boolean
      /** Removing an SSH computer left Latch's public key in that computer's authorized_keys. */
      keyLeftThere?: true
      update?: 'current' | 'installed'
      systemdStatus?: SystemdInstallStatus
      uiReloadRequired?: true
    }
  | { ok: false; error: string; message: string }

/** Envelope returned by Electron main-process SSH control-plane operations. */
export type RemoteControlResult<T> = { ok: true; data: T } | { ok: false; error: string; message: string }

export interface RemoteProjectMutationResult {
  workspace: { id: string; name: string; path: string }
  added?: Array<{ workspaceId: string; path: string }>
  refused: Array<{ path: string; status: number; code: string; message?: string }>
}

export interface RemoteCloneResult {
  workspace?: { id: string; name?: string; path?: string }
  clone?: { workspaceId?: string }
  id?: string
  name?: string
  status?: string
}

/**
 * SSH control plane for computer views with a verified management binding.
 * Every call maps to a fixed remote `latch` command over an isolated ControlMaster with validated JSON stdin;
 * never raw shell execution, and API keys are write-only.
 */
export interface ShellRemoteControl {
  /** Ask the Mac to show its local SSH sheet. The caller has no terminal access. */
  showTools?(projectId?: string): Promise<ComputerResult>
  browse(input?: { path?: string; showHidden?: boolean; limit?: number }): Promise<RemoteControlResult<RemoteBrowseResult>>
  addProject(input: { paths: string[]; name?: string }): Promise<RemoteControlResult<RemoteProjectMutationResult>>
  addProjectFolders(input: { projectId: string; paths: string[] }): Promise<RemoteControlResult<RemoteProjectMutationResult>>
  removeProject(projectId: string): Promise<RemoteControlResult<{ id: string }>>
  cloneProject(input: { url: string; parent: string }): Promise<RemoteControlResult<RemoteCloneResult>>
  listHarnesses(recheck?: boolean): Promise<RemoteControlResult<{ harnesses: RemoteHarnessEntry[] }>>
  enableHarness(presetId: string): Promise<RemoteControlResult<{ agent: { id: string; name: string } }>>
  disableHarness(id: string): Promise<RemoteControlResult<{ id: string }>>
  listProviders(): Promise<RemoteControlResult<{ providers: RemoteProviderSummary[] }>>
  addProvider(input: {
    id?: string
    presetId?: string
    name: string
    kind: ProviderKind
    baseURL: string
    apiKey?: string
    models?: string[]
    defaultModel?: string
    confirmOrigin?: boolean
    expectedOrigin?: string
  }): Promise<RemoteControlResult<{ provider: RemoteProviderSummary }>>
  setProviderKey(input: {
    id: string
    apiKey: string
    confirmOrigin?: boolean
    expectedOrigin?: string
  }): Promise<RemoteControlResult<{ provider: RemoteProviderSummary }>>
  removeProvider(id: string): Promise<RemoteControlResult<{ id: string }>>
  restartHost(force?: boolean): Promise<RemoteControlResult<RemoteRestartOutcome>>
  doctor?(): Promise<RemoteControlResult<RemoteHostDoctorReport>>
  logs?(lines?: number): Promise<RemoteControlResult<RemoteHostLogsResult>>
}

/** Parameterized SSH control plane exposed on Mac's unified top-level `latch://app/` page. */
interface ShellRemoteControlForHost {
  showTools?(hostId: string, projectId?: string): Promise<ComputerResult>
  browse(hostId: string, input?: { path?: string; showHidden?: boolean; limit?: number }): Promise<RemoteControlResult<RemoteBrowseResult>>
  addProject(hostId: string, input: { paths: string[]; name?: string }): Promise<RemoteControlResult<RemoteProjectMutationResult>>
  addProjectFolders(
    hostId: string,
    input: { projectId: string; paths: string[] },
  ): Promise<RemoteControlResult<RemoteProjectMutationResult>>
  removeProject(hostId: string, projectId: string): Promise<RemoteControlResult<{ id: string }>>
  cloneProject(hostId: string, input: { url: string; parent: string }): Promise<RemoteControlResult<RemoteCloneResult>>
  listHarnesses(hostId: string, recheck?: boolean): Promise<RemoteControlResult<{ harnesses: RemoteHarnessEntry[] }>>
  enableHarness(hostId: string, presetId: string): Promise<RemoteControlResult<{ agent: { id: string; name: string } }>>
  disableHarness(hostId: string, id: string): Promise<RemoteControlResult<{ id: string }>>
  listProviders(hostId: string): Promise<RemoteControlResult<{ providers: RemoteProviderSummary[] }>>
  addProvider(
    hostId: string,
    input: {
      id?: string
      presetId?: string
      name: string
      kind: ProviderKind
      baseURL: string
      apiKey?: string
      models?: string[]
      defaultModel?: string
      confirmOrigin?: boolean
      expectedOrigin?: string
    },
  ): Promise<RemoteControlResult<{ provider: RemoteProviderSummary }>>
  setProviderKey(
    hostId: string,
    input: {
      id: string
      apiKey: string
      confirmOrigin?: boolean
      expectedOrigin?: string
    },
  ): Promise<RemoteControlResult<{ provider: RemoteProviderSummary }>>
  removeProvider(hostId: string, id: string): Promise<RemoteControlResult<{ id: string }>>
  restartHost(hostId: string, force?: boolean): Promise<RemoteControlResult<RemoteRestartOutcome>>
  doctor(hostId: string): Promise<RemoteControlResult<RemoteHostDoctorReport>>
  logs(hostId: string, lines?: number): Promise<RemoteControlResult<RemoteHostLogsResult>>
}

/**
 * The computers this desktop app reaches (apps/desktop/src/computers.cjs). Every page may list and open them; only this
 * Mac's own page adds (main reads the link from the clipboard or a code file, never the page) and removes.
 */
export type SshToolEvent =
  | { type: 'show'; hostId: string; projectId?: string }
  | { type: 'output'; hostId: string; id: string; bytes: Uint8Array; sequence: number }
  | { type: 'exit'; hostId: string; id: string; code: number }
export type SshPort = { remotePort: number; localPort: number }
export interface SshTools {
  show(hostId: string, projectId?: string): Promise<ComputerResult>
  start(id: string, hostId: string, projectId: string | undefined, cols: number, rows: number): Promise<ComputerResult>
  close(id: string): Promise<ComputerResult>
  input(id: string, bytes: Uint8Array): Promise<ComputerResult>
  size(id: string, cols: number, rows: number): Promise<ComputerResult>
  ack(id: string, sequence: number): Promise<ComputerResult>
  subscribe(callback: (event: SshToolEvent) => void): () => void
  ports(
    op: 'list' | 'forward' | 'remove' | 'visit',
    hostId: string,
    port?: number,
  ): Promise<{ ok: true; ports: SshPort[] } | { ok: false; error: string }>
}
/**
 * What the destination says of an unanswered handoff. `arrived`: it is there, and `trail` says where. `absent`: it has
 * no receipt of the request. `not-started`: its Agent refused or dropped it. `unknown`: still being taken, or an answer
 * that settles nothing. `unreachable`: it could not be asked now. `none`: there was nothing to ask about.
 */
export type CloudHandoffVerdict =
  | { outcome: 'arrived'; trail: CloudHandoffTrail }
  | { outcome: 'absent' | 'not-started' | 'unknown' | 'unreachable' | 'none' }

/** The last successful handoff of one local session or Agent chat: enough to say where it went and to open it there. */
export interface CloudHandoffTrail {
  sourceKey: string
  hostId: string
  hostName: string
  mode: 'code' | 'agent'
  /** The session it started there (`code`). */
  sessionId?: string
  /** The Agent that took it there (`agent`). */
  agentId?: string
  /** No answer came for this request: it may have started there. Nothing to open but the computer itself. */
  unconfirmed?: true
  /** When the destination confirmed it (or, unconfirmed, when the request left), by this Mac's clock. */
  at: string
}

export interface PendingCloudHandoffSnapshot {
  sourceKey: string
  requestId: string
  hostId: string
  hostName: string
  mode: 'code' | 'agent'
  workspaceId: string
  folderId?: string
  expectedCommit?: string
  harnessId: string
  agentId: string
  useWorktree: boolean
  brief: string
  state: 'submitting' | 'sending' | 'unknown' | 'done' | 'rejected'
  error: string
  errorCode?: string
  canRetry?: boolean
  sessionId?: string
  status?: 'sending' | 'running' | 'waiting-approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
  failure?: string
}

export interface ShellComputers {
  /** Mac main window only. */
  sshTools?: SshTools
  list(): Promise<ComputersView | undefined>
  subscribe(callback: (view: ComputersView) => void): () => void
  olderSessions?(hostId: string, after: string): Promise<{ items: ComputerSession[]; hasMore: boolean } | undefined>
  /** Looks at a computer that is not answering now instead of at its next turn. The list brings what it found. */
  retryComputer?(hostId: string): Promise<ComputerResult>
  /** On this Mac's page `taskId` opens a session that waits on that computer (an item of its `waiting`). */
  open(hostId: string, taskId?: string): Promise<ComputerResult>
  /** Another computer's page: a session of its own Host that main was asked to open. */
  subscribeSession?(callback: (sessionId: string, messageId?: string) => void): () => void
  /** 新会话 on that computer, from a page that cannot bring it on stage: main shows its start screen, carrying an optional plain-text draft. */
  start?(hostId: string, draftText?: string): Promise<ComputerResult>
  /** Another window asked this page to show its start screen (with optional carried plain-text `draftText`) or an Agent page. */
  subscribeStart?(callback: (agentId?: string, draftText?: string) => void): () => void
  /** Native picker on this Mac. The rest of the target's roster never enters this page. */
  pickWorkAgent?(hostId: string): Promise<ComputerResult & { agentId?: string }>
  openWorkAgent?(hostId: string, agentId: string, owner: string): Promise<ComputerResult>
  /** Inspects a remote computer's available Harnesses, workspaces (on-demand repo keys/HEAD), Agents, and honest offline reachability. */
  inspectCloudHandoff?(
    hostId: string,
    sourceWorkspaceId?: string,
  ): Promise<
    | {
        ok: true
        hostId: string
        canRun: boolean
        harnesses: Array<{ id: string; name: string; available: boolean }>
        defaultHarnessId?: string
        workspaces: Array<{
          id: string
          name: string
          repoKeys?: string[]
          branch?: string
          commit?: string
          fullCommit?: string
          folders?: Array<{ id: string; name: string; repoKeys?: string[]; branch?: string; commit?: string; fullCommit?: string }>
        }>
        sourceRepoKeys?: string[]
        agents: Array<{ id: string; name: string }>
        canDeliverAgent: boolean
        reachability?: HostReachability
      }
    | { ok: false; error: string; message: string }
  >
  /** Hands off a local session or agent conversation to a paired cloud computer after explicit native confirmation. */
  cloudHandoff?(input: {
    hostId: string
    hostName?: string
    sourceKey?: string
    mode: 'code' | 'agent'
    requestId: string
    text: string
    workspaceId?: string
    expectedFolderId?: string
    expectedCommit?: string
    harnessId?: string
    agentId?: string
    useWorktree?: boolean
    retry?: boolean
  }): Promise<
    | {
        ok: true
        hostId: string
        mode: 'code' | 'agent'
        sessionId?: string
        agentId?: string
        status?: 'sending' | 'running' | 'waiting-approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
        failure?: string
        canRetry?: boolean
      }
    | {
        ok: false
        error: string
        message: string
        unknown?: true
        deliveryStatus?: 'sending'
        canRetry?: boolean
        sessionId?: string
        baseline?: { folderId?: string; repoKey?: string; branch?: string; commit?: string; fullCommit?: string }
      }
  >
  pendingCloudHandoff?(sourceKey: string): Promise<PendingCloudHandoffSnapshot | undefined>
  subscribeCloudHandoffPending?(callback: (event: { sourceKey: string; pending: PendingCloudHandoffSnapshot | null }) => void): () => void
  discardCloudHandoff?(sourceKey: string, requestId: string): Promise<ComputerResult>
  /** Where this source was last handed off. Kept by the desktop app across restarts, without the brief. */
  cloudHandoffTrail?(sourceKey: string): Promise<CloudHandoffTrail | undefined>
  /** Asks the destination what became of this source's unanswered handoff. Undefined when it could not be asked. */
  verifyCloudHandoff?(sourceKey: string): Promise<CloudHandoffVerdict | undefined>
  /** Forgets that record on a person's press. The work on the other computer is untouched. */
  forgetCloudHandoffTrail?(sourceKey: string): Promise<ComputerResult>
  delegateWorkPost?(
    itemId: string,
    input: { requestId: string; text: string; customAgentId: string; hostId: string; agentId: string },
  ): Promise<ComputerResult>
  retryWorkPost?(itemId: string, postId: string): Promise<ComputerResult>
  refreshWorkPost?(itemId: string, postId: string): Promise<ComputerResult>
  openWorkPost?(itemId: string, postId: string): Promise<ComputerResult>
  /** Dispatches one or more prepared remote/SSH turns in a chat room directly via each target computer's proxy. */
  dispatchRoomTurns?(roomId: string, messageIds: string[]): Promise<ComputerResult>
  retryRoomTurn?(roomId: string, messageId: string): Promise<ComputerResult>
  refreshRoomTurn?(roomId: string, messageId: string): Promise<ComputerResult>
  openRoomTurn?(roomId: string, messageId: string): Promise<ComputerResult>
  cancelRoomTurn?(roomId: string, messageId: string): Promise<ComputerResult>
  /** Nudges the desktop background room follower to immediately check Host-authorized remote turns. */
  syncRoomTurns?(): Promise<ComputerResult>
  add?(source: 'clipboard' | 'file'): Promise<ComputerResult>
  cancelAdd?(): Promise<ComputerResult>
  /** This Mac's page: the SSH aliases main read from ~/.ssh/config (never a key path or another setting). */
  sshHosts?(): Promise<SshHostView[]>
  /** This Mac's page: subscribes to nearby `_ssh._tcp` computers while 添加电脑 is open; cleanup stops discovery. */
  subscribeDiscoveredSsh?(callback: (hosts: DiscoveredSshHostView[]) => void): () => void
  /** This Mac's page: main runs ssh to that alias or `user@host[:port]`, gets a one-time link and connects via HTTPS or SSH tunnel. */
  addOverSsh?(target: string): Promise<ComputerResult>
  manageSsh?(hostId: string, mode: 'reconnect' | 'update' | 'systemd'): Promise<ComputerResult>
  /** This Mac's page: answers an interactive SSH prompt (unknown host key, password, passphrase or 2FA OTP) during `addOverSsh`. */
  answerSshPrompt?(
    promptId: string,
    input: { accept?: boolean; secret?: string; installKey?: boolean; configureSystemd?: boolean },
  ): Promise<ComputerResult>
  /** This Mac's page: starts a stopped Latch Host on an SSH target or listed SSH computer over SSH. */
  startSshHost?(targetOrHostId: string): Promise<RemoteControlResult<RemoteHostStartOutcome>>
  trustCertificate?(hostId: string): Promise<ComputerResult>
  remove?(hostId: string): Promise<ComputerResult>
  /** Notifies main of the active computer displayed inside Mac's unified single-shell workbench. */
  setActiveHost?(hostId: string): void
  /**
   * This Mac's page: main asks for a computer and a place in it (a notification, the menu bar, another computer's
   * window). `draftText` goes with a new session.
   */
  subscribeShellNavigate?(callback: (hostId: string, destination?: ComputerDestination, draftText?: string) => void): () => void
}

/** A tab's viewport: 适应面板 (`fit`) or a preset size, turned when rotated. */
export type BrowserPreset = 'fit' | 'phone-small' | 'phone' | 'phone-large' | 'android' | 'tablet' | 'desktop'
export type BrowserColorScheme = 'system' | 'light' | 'dark'

/** A preview tab as main reports it (apps/desktop/src/browser.cjs). */
export interface BrowserTabState {
  icon?: string
  persistent?: true
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoom: number
  crashed: boolean
  /** The Chromium network error of the last failed main-frame load, negative; null when it did not fail. */
  error: number | null
  viewport: { preset: BrowserPreset; rotated: boolean }
  colorScheme: BrowserColorScheme
  localException?: boolean
  certificate?: { id: string; origin: string; fingerprint: string }
  dialog?: { id: string; kind: 'alert' | 'confirm' | 'prompt'; origin: string; message: string }
  inputState?: 'waiting' | 'filled' | 'stale' | 'expired' | 'unknown'
  schemePaused?: boolean
  parked?: boolean
  protectedUntil?: number
  /** Console errors and warnings and failed requests since the page's document started. */
  logs: { errors: number; warnings: number; failed: number }
  /** Who opened it: the person, or the Agent through its browser tools (version 3). */
  opener?: 'agent' | 'person'
  /** An Agent action runs in it (`agent`), or the person took it over (`person`) (version 3). */
  control?: 'agent' | 'person' | null
  /** What the Agent is doing in it, in main's words: 「正在点击「保存」」. */
  activity?: string | null
  /** Public internet origin (`https://example.com`) when the tab is on an external page; null on local/blank pages. */
  externalOrigin?: string | null
  /** Whether the tab's session currently holds a grant for `externalOrigin`. */
  agentAllowed?: boolean
}

export interface BrowserImage {
  type: 'image/png'
  width: number
  height: number
  data: Uint8Array
}

export interface BrowserRect {
  x: number
  y: number
  width: number
  height: number
}

/** Margin and padding quads (top, right, bottom, left) in the panel's CSS pixels. */
export interface BrowserBoxModel {
  margin: readonly [number, number, number, number]
  padding: readonly [number, number, number, number]
}

/** Read-only component and source-file location hint from DOM attributes or loopback dev runtimes. */
export interface BrowserSourceHint {
  framework: 'react' | 'vue' | 'svelte' | 'astro' | 'dom'
  components?: readonly string[]
  file?: string
  line?: number
  column?: number
}

/** What `hitTest` reports for the element under the pointer: tag, compact HUD label, rect and box model. */
export interface BrowserHitTarget {
  tag: string
  label?: string
  rect: BrowserRect
  box?: BrowserBoxModel
}

/** The element 标注 found: what the page presents there, never form values or sensitive fields. */
export type BrowserStyleProperty = 'color' | 'font-size' | 'border-radius' | 'padding' | 'gap'
export type BrowserStylePatch = Partial<Record<BrowserStyleProperty, string>>
export interface BrowserStyleChange {
  property: BrowserStyleProperty
  previousValue: string
  value: string
}
export interface BrowserScroll {
  x: number
  y: number
  dx: number
  dy: number
}
export interface BrowserTarget {
  handle?: string
  canStyle?: boolean
  url: string
  tag: string
  label?: string
  selector: string
  text: string
  rect: BrowserRect
  classes?: string
  attributes?: Readonly<Record<string, string>>
  styles?: Readonly<Record<string, string>>
  box?: BrowserBoxModel
  html?: string
  sensitive?: boolean
  depth?: number
  step?: number
  ancestors?: readonly string[]
  source?: BrowserSourceHint
  image: BrowserImage | null
}

export interface BrowserConsoleEntry {
  /** Main's sequence number for the tab's list. */
  id: number
  level: 'info' | 'warning' | 'error' | 'debug'
  text: string
  source: string
  line: number
  time: number
}

/** A request's summary: never its headers or bodies, and its address without the query. */
export interface BrowserNetworkEntry {
  id: number
  method: string
  url: string
  type: string
  status: number | null
  error: string | null
  duration: number | null
  size: number | null
  time: number
}

export type BrowserFailure = { ok: false; error: string; reason?: string }
export type BrowserResult<T extends object = object> = ({ ok: true } & T) | BrowserFailure

export type BrowserPageCommand = 'address' | 'find' | 'pick'
export type BrowserEvent =
  | { type: 'command'; tabId: string; command: BrowserPageCommand }
  | { type: 'matches'; tabId: string; count: number; active: number }
  | { type: 'state'; tabId: string; state: BrowserTabState }
  | { type: 'notice'; tabId: string; notice: 'permission' | 'download' | 'popup' | 'navigation' | 'certificate'; detail?: string }
  | { type: 'closed'; tabId: string }
  /** A tab opened in the window, from any page or by the Agent (version 3): every page's list stays whole. */
  | { type: 'opened'; tabId: string; projectId: string; sessionId: string; state: BrowserTabState }
  /** The panel showing this session selects the requested tab. */
  | { type: 'reveal'; tabId: string }
  /** An Agent is using a tab. Show a preview only in the session currently in view. */
  | { type: 'reveal-panel'; sessionId: string; tabId?: string }
  /** Main hid the tab (the page that placed it went away): it waits to be placed again. */
  | { type: 'hidden'; tabId: string }

/**
 * The 浏览器 tab's tabs, which the desktop app's main process keeps: version 2 ties each to a session, lists them for a
 * page that reloaded, and adds viewports, color schemes, 选取元素 and the console and network lists.
 */
export interface ShellBrowser {
  protocolVersion: number
  open(
    projectId: string,
    sessionId: string,
    url?: string | null,
    persistent?: boolean,
  ): Promise<BrowserResult<{ tabId: string; state: BrowserTabState }>>
  list(): Promise<BrowserResult<{ tabs: Array<{ tabId: string; projectId: string; sessionId: string; state: BrowserTabState }> }>>
  close(tabId: string): Promise<BrowserResult>
  navigate(tabId: string, url: string): Promise<BrowserResult<{ url: string }>>
  back(tabId: string): Promise<BrowserResult>
  forward(tabId: string): Promise<BrowserResult>
  reload(tabId: string): Promise<BrowserResult>
  stop(tabId: string): Promise<BrowserResult>
  setBounds(tabId: string, bounds: BrowserRect | null, mini?: boolean): Promise<BrowserResult>
  occlude(tabId: string, occluded: boolean): Promise<BrowserResult<{ image: BrowserImage | null }>>
  focus(tabId: string): Promise<BrowserResult>
  capture(tabId: string): Promise<BrowserResult<{ image: BrowserImage }>>
  annotate(
    tabId: string,
    point: { x: number; y: number },
    options?: { ancestorStep?: number } | { handle: string; sibling: 1 | -1 },
  ): Promise<BrowserResult<{ target: BrowserTarget }>>
  hitTest(tabId: string, point: { x: number; y: number }): Promise<BrowserResult<{ target: BrowserHitTarget }>>
  setViewport(tabId: string, preset: BrowserPreset, rotated: boolean): Promise<BrowserResult>
  setColorScheme(tabId: string, scheme: BrowserColorScheme): Promise<BrowserResult>
  logs(tabId: string): Promise<BrowserResult<{ console: BrowserConsoleEntry[]; network: BrowserNetworkEntry[] }>>
  zoom(tabId: string, direction: 'in' | 'out' | 'reset'): Promise<BrowserResult<{ zoom: number }>>
  devTools(tabId: string): Promise<BrowserResult>
  clearData(projectId: string): Promise<BrowserResult>
  state(tabId: string): Promise<BrowserResult<{ state: BrowserTabState }>>
  subscribe(callback: (event: BrowserEvent) => void): () => void
  /** 接手: the person takes a tab the Agent works in (version 3). */
  takeOver?(tabId: string): Promise<BrowserResult>
  /** 交还给 Agent (version 3). */
  handBack?(tabId: string): Promise<BrowserResult>
  trustLocal?(tabId: string, id: string): Promise<BrowserResult<{ tabId: string; state: BrowserTabState }>>
  dialog?(tabId: string, id: string, accept: boolean, text?: string): Promise<BrowserResult>
  input?(
    tabId: string,
    action: 'bind' | 'cancel' | 'open',
    challenge?: string,
  ): Promise<BrowserResult<{ field?: 'code' | 'password' | 'username'; origin?: string; challenge?: string }>>
  /** Which session's 浏览器 panel this page shows now, null for none (version 3). */
  showing?(sessionId: string | null): Promise<BrowserResult>
  previewStyle?(tabId: string, handle: string, patch: BrowserStylePatch): Promise<BrowserResult<{ changes: BrowserStyleChange[] }>>
  inspector?(
    tabId: string,
    handles: string[],
    scroll: BrowserScroll | null,
    force?: boolean,
  ): Promise<BrowserResult<{ rects: (BrowserRect | null)[]; image: BrowserImage | null; dx: number; dy: number }>>
  find?(tabId: string, text: string, direction?: 'start' | 'next' | 'previous'): Promise<BrowserResult>
  composing?(active: boolean): Promise<BrowserResult>
  reducedMotion?(active: boolean): Promise<BrowserResult>
}

/** What the Electron preload exposes; nothing else crosses into the renderer. */
export type DictationError = 'denied' | 'unavailable' | 'failed'

export type DictationEvent = { id: string } & (
  | { type: 'ready' | 'canceled' }
  | { type: 'partial' | 'final'; text: string }
  | { type: 'error'; reason: DictationError }
)

export interface ShellDictation {
  available(): Promise<boolean>
  start(id: string, locale: string): Promise<boolean>
  stop(id: string): Promise<void>
  cancel(id: string): Promise<void>
  subscribe(listener: (event: DictationEvent) => void): () => void
  /** 「打开系统设置」 after macOS refused the microphone or speech recognition; resolves whether the pane opened. */
  openSettings?(): Promise<boolean>
}

export interface LatchShell {
  /**
   * Another computer's page in the desktop app: none of this Mac's folders, files, preview browser, lifecycle or
   * updates, only `computers`.
   */
  remote?: true
  /** Shells from before several computers do not have it. */
  computers?: ShellComputers
  /** Present only on remote views backed by an SSH-managed computer. */
  remoteControl?: ShellRemoteControl
  /** Only a separate SSH window served by this desktop's own UI can manage plugins. */
  sshPluginManagement?: () => Promise<boolean>
  /** Parameterized SSH control plane on Mac's unified top-level workbench. */
  remoteControlForHost?: ShellRemoteControlForHost
  /** Opaque HTML frames with main-process network and WebRTC restrictions. */
  previews?: { protocolVersion: 1; htmlScripts: true; widgets?: true }
  notifications?: {
    get(): Promise<NotificationPreferences | undefined>
    set(
      value: Pick<NotificationPreferences, 'completion' | 'failure' | 'approval' | 'title' | 'sound'>,
    ): Promise<NotificationPreferences | undefined>
    subscribeState?(callback: (state: NotificationPreferences) => void): () => void
    subscribe(callback: (sessionId: string, approvalId?: string) => void): () => void
    /** A remote delegation's notification opens its 待办 (with the event to mark read). Absent on older shells. */
    subscribeWorkItem?(callback: (itemId: string, eventId?: string) => void): () => void
    /** An Agent Chat Room notification opens that room (optionally jumping to a message ID) and marks the event read. */
    subscribeRoom?(callback: (roomId: string, messageId?: string, eventId?: string) => void): () => void
    /**
     * The finished items unread on this Mac's page (event IDs), which the Dock and the menu bar count beside `needsYou`,
     * and those of them that number already holds. Absent on older shells.
     */
    unread?(eventIds: string[], listed: string[]): void
    /** The size of this window's 「需要你」 list, this Mac's part and the rest, for the Dock and the menu bar. Absent on older shells. */
    needsYou?(here: number, elsewhere: number): void
    /** The signed-in workbench is leaving this page, so the Dock and the menu bar stop showing both. Absent on older shells. */
    leave?(): void
    /** 「发送测试通知」: main's own fixed words, after a real press; true only says it was handed to the system. */
    test?(): Promise<boolean>
    /** 「打开系统设置」 for notifications, macOS only, after a real press; resolves whether it opened. */
    openSettings?(): Promise<boolean>
  }
  /** Whether this Mac's app has shown its first-run flow; main keeps the record. Absent on other computers' pages. */
  onboarding?: {
    get(): Promise<{ done: boolean } | undefined>
    finish(): Promise<{ done: boolean } | undefined>
  }
  kind: 'electron'
  devMode: boolean
  platform: string
  /** On-device speech recognition in the local Mac window. */
  dictation?: ShellDictation
  locale?: { set(preference: import('./i18n.ts').LocalePreference, language: import('./i18n.ts').Locale): void }
  /** macOS: where the window's traffic lights end, in px from its left edge; the top row starts 12px after them. */
  lights?: {
    end: number
    /** Full screen hides the lights; absent on a shell that does not say. */
    fullScreen?(): Promise<boolean>
    onFullScreen?(callback: (fullScreen: boolean) => void): () => void
  }
  /** Shells from before folder support do not have it. */
  folders?: ShellFolders
  /** The local desktop's native chooser for a Harness account's configuration folder. */
  harnessAccounts?: ShellHarnessAccounts
  /**
   * 「在浏览器中打开」: main makes a one-time invitation and opens the browser with it; the page never sees
   * the invitation. Absent in shells from before this action.
   */
  openInBrowser?: () => Promise<OpenInBrowserResult>
  /**
   * 「复制链接」 for another computer: main makes a one-time link on the HTTPS entry and puts it on the clipboard, which
   * main clears after 10 minutes if it still holds it; the page never sees the link. Refusals include
   * `tls-not-configured`. Absent in shells from before this action.
   */
  copyComputerLink?: () => Promise<OpenInBrowserResult>
  /**
   * 「打开系统设置」 in the local-network hint: main opens the Local Network settings page and, in the packaged app, a
   * floating guide over it; resolves whether the page opened. Needs a real press a moment before. Absent in shells from
   * before the guide.
   */
  localNetwork?: { openSettings(): Promise<boolean> }
  /** macOS main window only: local SSH daemon, CLI visibility and copyable `user@host` addresses for incoming connections. */
  sshReadiness?: ShellSshReadiness
  /** Absent in shells from before the desktop app ran the Host's lifecycle. */
  lifecycle?: {
    get(): Promise<ShellLifecycleResult>
    setLoginItem(enabled: boolean): Promise<ShellLifecycleResult>
    setKeepAwake(enabled: boolean): Promise<ShellLifecycleResult>
    restartHost(): Promise<ShellLifecycleResult>
    /** Shows host.log in the file manager; absent in older shells. */
    showLog?(): Promise<ShellLifecycleResult>
    /** Main pushes each change; returns the function that stops listening. */
    subscribe(callback: (lifecycle: ShellLifecycle) => void): () => void
    /** Main signals when this Mac wakes from sleep so the page reconnects at once; absent in older shells. */
    onResume?(callback: () => void): () => void
  }
  /** Another computer's page: only that this Mac woke from sleep (`lifecycle` is this Mac's and not given to it). */
  wake?: {
    onResume?(callback: () => void): () => void
  }
  cli?: {
    /** The installed executable path, supplied only to the main window for this Mac. */
    executable?: string
    get(): Promise<ShellCli | undefined>
    install(): Promise<ShellCli | undefined>
  }
  /** Shells from before file actions do not have it. */
  files?: ShellFiles
  /** Shells from before 在编辑器中打开 do not have it; other computers' windows never do. */
  editors?: ShellEditors
  /** 诊断导出: main asks the Host and saves the bundle where the person chooses; absent elsewhere. */
  diagnostics?: {
    export(): Promise<{ status: 'saved' | 'canceled' | 'busy' } | { status: 'failed' | 'refused'; code: string }>
  }
  /** Shells from before updates do not have it. */
  updates?: ShellUpdates
  /** The 浏览器 tab's tabs; version 1 shells (no sessions, no list) are not used. Never on another computer's page. */
  browser?: ShellBrowser
  /** The light or dark scheme and four opaque hex colors for this window's About panel. */
  about?: { setAppearance(appearance: string): void }
  /** 设置… chosen in the menu bar. Shells from before it do not have it. */
  settings?: { onShow(callback: () => void): () => void }
  /** Code or 我的 Agent chosen in the menu bar. Shells from before the two places do not have it. */
  spaces?: {
    onShow(callback: (space: 'code' | 'agents') => void): () => void
    /** This window's menu keys and SSH panel shortcut. Main checks them again. Absent in older desktop apps. */
    setKeys?(keys: { code: string | null; agents: string | null; terminal?: string | null; pastePlainTextConflict?: boolean }): void
  }
}

declare global {
  interface Window {
    latchShell?: LatchShell
  }
}

/** The desktop shell when this page runs inside Latch's Electron window, otherwise null (a browser). */
export function currentShell(): LatchShell | null {
  if (typeof window === 'undefined') return null
  const shell = window.latchShell
  return shell !== undefined && shell !== null && shell.kind === 'electron' ? shell : null
}

/**
 * The bridges below act on this Mac: its folders, files, editors and preview tabs. They take the Host of the place that
 * asks, and answer null for another computer's, so a path or a session of that computer never reaches this Mac's disk.
 */

/** The shell's folder actions, only when every one of them is there (an older shell has none). */
export function shellFolders(host: HostRef): ShellFolders | null {
  if (!host.own) return null
  const folders = currentShell()?.folders
  if (!folders || folders.protocolVersion !== 1) return null
  return typeof folders.pick === 'function' && typeof folders.drop === 'function' && typeof folders.reveal === 'function' ? folders : null
}

/** The shell's file actions, only when every one of them is there (an older shell has none). */
export function shellFiles(host: HostRef): ShellFiles | null {
  if (!host.own) return null
  const files = currentShell()?.files
  if (!files) return null
  return typeof files.inspect === 'function'
    && typeof files.reveal === 'function'
    && typeof files.quickLook === 'function'
    && typeof files.open === 'function'
    ? files
    : null
}

/** The shell's editors with the file action that uses them, or null (a browser, another computer's window, an older shell). */
export function shellEditors(host: HostRef): (ShellEditors & { open: NonNullable<ShellFiles['editor']> }) | null {
  const shell = currentShell()
  const editors = shell?.editors
  const files = shellFiles(host)
  if (shell?.remote || !editors || editors.protocolVersion !== 1 || typeof files?.editor !== 'function') return null
  return typeof editors.list === 'function' && typeof editors.choose === 'function' ? { ...editors, open: files.editor } : null
}

/** The shell's computers, when it has them. */
export function shellComputers(): ShellComputers | null {
  const computers = currentShell()?.computers
  return computers && typeof computers.list === 'function' && typeof computers.subscribe === 'function' ? computers : null
}

/**
 * Main-process SSH control plane of `host`: another computer in the unified shell is reached by its `hostId`; the
 * page's own Host has one only in a separate window of an SSH-managed computer. Null everywhere else.
 */
export function shellRemoteControl(host: HostRef): ShellRemoteControl | null {
  if (!host.own) return shellRemoteControlFor(host.hostId)
  const shell = currentShell()
  const control = shell?.remoteControl
  return shell?.remote === true && control && typeof control.browse === 'function' && typeof control.restartHost === 'function'
    ? control
    : null
}

/** The SSH control plane of the listed computer `hostId`, asked from this Mac's own page; null in any other window. */
export function shellRemoteControlFor(hostId: string | undefined | null): ShellRemoteControl | null {
  const shell = currentShell()
  if (!hostId || !shell || shell.remote === true) return null
  const api = shell.remoteControlForHost
  if (!api || typeof api.browse !== 'function' || typeof api.restartHost !== 'function') return null
  return {
    ...(api.showTools ? { showTools: (projectId?: string) => api.showTools!(hostId, projectId) } : {}),
    browse: input => api.browse(hostId, input),
    addProject: input => api.addProject(hostId, input),
    addProjectFolders: input => api.addProjectFolders(hostId, input),
    removeProject: projectId => api.removeProject(hostId, projectId),
    cloneProject: input => api.cloneProject(hostId, input),
    listHarnesses: recheck => api.listHarnesses(hostId, recheck),
    enableHarness: presetId => api.enableHarness(hostId, presetId),
    disableHarness: id => api.disableHarness(hostId, id),
    listProviders: () => api.listProviders(hostId),
    addProvider: input => api.addProvider(hostId, input),
    setProviderKey: input => api.setProviderKey(hostId, input),
    removeProvider: id => api.removeProvider(hostId, id),
    restartHost: force => api.restartHost(hostId, force),
    doctor: () => api.doctor(hostId),
    logs: lines => api.logs(hostId, lines),
  }
}

/**
 * Where the desktop app serves the fixed frames of `host`: `latch-frame://preview/` and `latch-frame://app/` for this
 * page's own Host on this Mac, `latch-frame://h-<hostId>/preview/` and `…/app/` for another computer's, whether it is
 * on stage in the unified shell or has a window of its own (each reaches only its own Host).
 */
export function shellFrameUrl(kind: 'preview' | 'app', file: string, host: HostRef): string {
  if (!host.own && host.hostId) return `latch-frame://h-${host.hostId}/${kind}/${file}`
  const home = typeof location === 'undefined' ? 'app' : location.hostname
  return /^h-[a-z2-7]{52}$/u.test(home) ? `latch-frame://${home}/${kind}/${file}` : `latch-frame://${kind}/${file}`
}

/** What showing a folder is called on this computer's system. */
export function revealLabel(platform: string | undefined): string {
  if (platform === 'darwin') return COPY.finder
  if (platform === 'win32') return COPY.explorer
  return COPY.fileManager
}

/** The preview browser, only from a shell that ties tabs to sessions and lists them again (version 2 and later). */
export function shellBrowser(host: HostRef): ShellBrowser | null {
  const shell = currentShell()
  const browser = shell?.browser
  if (!host.own || !shell || shell.remote || !browser || typeof browser.protocolVersion !== 'number' || browser.protocolVersion < 2)
    return null
  return typeof browser.list === 'function' && typeof browser.open === 'function' && typeof browser.subscribe === 'function'
    ? browser
    : null
}

/**
 * Whether the window's traffic lights float over the top row: the desktop app on a Mac, out of full screen.
 */
export function useTrafficLights(): boolean {
  const shell = currentShell()
  const mac = shell?.platform === 'darwin'
  const [fullScreen, setFullScreen] = useState(false)
  useEffect(() => {
    const lights = mac ? shell?.lights : undefined
    if (!lights?.onFullScreen) return
    let live = true
    const read = () => {
      void lights
        .fullScreen?.()
        .then(value => {
          if (live) setFullScreen(value === true)
        })
        .catch(() => {})
    }
    read()
    const stop = lights.onFullScreen(value => setFullScreen(value === true))
    // Entering or leaving full screen resizes the window: main is asked again, in case its own word did not arrive.
    addEventListener('resize', read)
    return () => {
      live = false
      stop()
      removeEventListener('resize', read)
    }
  }, [mac, shell])
  return mac && !fullScreen
}

/** The traffic lights' end as a style for the top row, or nothing where the window has none (or an older shell). */
export function lightsStyle(shell: LatchShell | null | undefined): { '--lights-end'?: string } {
  const end = shell?.platform === 'darwin' ? shell.lights?.end : undefined
  return typeof end === 'number' && Number.isFinite(end) && end >= 40 && end <= 120 ? { '--lights-end': `${end}px` } : {}
}
