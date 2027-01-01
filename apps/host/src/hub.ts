import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
  blockingSection,
  timedSync,
  frozenRows,
  isFrozenRows,
  isSizedBridge,
  nameRow,
  rowName,
  type SessionSize,
} from '@latch-code/core/node-kit'
import { withHarnessPromptSource } from '@latch-code/harness-acp'
import { githubWakeUrl, pairRoute, PROVIDER_WIRES, readSessionSkills } from '@latch-code/protocol'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type {
  AgentRoomMembership,
  Approval,
  AttachmentRef,
  BoardPlace,
  BoardPriority,
  HarnessInfo,
  HarnessCapabilities,
  HarnessCommandCatalogue,
  HarnessQuota,
  KeepWaitingResult,
  Message,
  MessageOrigin,
  ModelCapabilities,
  ProviderKind,
  QuotaResetOutcome,
  RunEnd,
  SessionPermission,
  TaskDetail,
  DriverTaskSummary,
  GitPrBinding,
  RunLive,
  SessionReviewMembership,
  TaskSummary,
  TeamMembership,
  WaitingTask,
} from '@latch-code/protocol'
import {
  AppError,
  type ActivityCounts,
  selectConversationText,
  selectRows,
  type ConversationSelection,
  type DriverTaskHead,
  type HarnessCounters,
  type RowSelection,
  type HarnessDriver,
  type Bridge,
  type CancelOptions,
  type ConfigChangeClass,
  type ConfigReading,
  type CreateTaskInput,
  type DecideOptions,
  type ExternalSessionAdopt,
  type LaunchPreview,
  type ModelRoute,
  type ProjectFolder,
  type PromptOptions,
  type QueuedSteerOptions,
  type ServiceDeclaration,
  type SetConfigOptions,
  type SteerOptions,
  type SteerOutcome,
} from '@latch-code/sdk'
import type { HostProjectMembership as ProjectCoordinatorMembership } from './project-coordinators.ts'
import { notSentConfig } from './config-requests.ts'
import { harnessFacts, trustOf, type HarnessKind, type HarnessTrust } from './harness-trust.ts'
import { deepFreezePlain, isDeepFrozen } from './task-content.ts'
import {
  RUN_ID,
  SessionMetaStore,
  type ImportedMeta,
  type PageOrigin,
  type SessionReceipts,
  type StoredMeta,
  type StoredPrFollow,
  type StoredWake,
  type StoredWorktreeSlot,
} from './session-meta.ts'
import { SESSION_FOLDER_NAME } from './session-folders.ts'
import { BranchReader } from './branch-reader.ts'
import type { BoardAttended } from './board.ts'
import { projectIdOf, type LifecycleEvent, type SessionLifecycle } from './session-lifecycle.ts'
import { RunSilence, SILENCE_THRESHOLDS, type LiveRun } from './run-silence.ts'

/** An ACP session's start choices not yet set on its agent (`TaskDetail.startChoices`), bounded like a config write. */
const startChoicesSchema = z
  .array(
    z.object({
      configId: z.string().min(1).max(128),
      value: z.string().max(1024),
      category: z.string().max(128).optional(),
      label: z.string().max(512).optional(),
    }),
  )
  .min(1)
  .max(32)

/**
 * `harnessId` is Host-only. Only drivers declaring `projectFolders: 'all'` receive the folders. A command-cache reader
 * also receives the project ID, so suggestions from different projects never share a scope; its files remain `cwd` alone.
 */
export interface HubCreateInput extends CreateTaskInput {
  /** Host-only key of the registered authoring directory; never forwarded to a driver. */
  authoringSource?: string
  /** Recheck the initiating turn and device immediately before a directed Agent message reaches a driver. */
  authorizeMention?: () => void
  harnessId?: string
  /** The project the Host expanded `cwd` from; kept in the Host's session metadata. */
  workspaceId?: string
  /** The name of the folder the Host made for this session alone in its start directory (`cwd`); never sent to the driver. */
  sessionFolder?: string
  /** The worktree the Host made for this session (`cwd`), its branch and its unfiltered count; never sent to the driver. */
  worktree?: { path: string; branch: string; unfiltered?: number; sharedFrom?: string }
  /** Per-repository worktree slots when a multi-folder project starts with a bundle; never sent to the driver. */
  worktrees?: StoredWorktreeSlot[]
  /** Kept in the Host's session metadata; never sent to the driver. */
  firstStart?: true
  forkOf?: TaskSummary['forkOf']
  /** Kept in the Host's session metadata so a review child session is marked before its first SSE event leaves the hub. */
  reviewOf?: SessionReviewMembership
  /** Kept in the Host's session metadata so a room backing session is marked before its first SSE event leaves the hub. */
  roomOf?: AgentRoomMembership
  projectCoordinatorOf?: ProjectCoordinatorMembership
  /** Host-only provenance, written with the seeded session's first metadata. */
  historyImport?: ImportedMeta
  initialTitle?: string
  /** The automation this session is a run of. */
  automationId?: string
  /** A conversation with 通用 in 我的 Agent; kept in the Host's session metadata, never sent to the driver. */
  generalChat?: true
  /** Started from a 待办 whose 要求 came from outside content; kept in the Host's metadata, never sent to the driver. */
  outsideStart?: true
  /** Started by a plugin page (`routes/apps.ts`); Host-only so creation-time gateway checks know before `recordOrigin` runs. */
  pageStart?: true
  /** Only the plugin trigger service and a GitHub wake may start a reusable external conversation. */
  pluginTopic?: true
  /** The GitHub event that starts this session (`TaskSummary.wake`); kept in the Host's metadata, never sent to the driver. */
  wake?: StoredWake
}

/** Host-level session metadata; it applies to every harness. `title: null` removes an override. */
export interface SessionMetaPatch {
  title?: string | null
  pinned?: boolean
  archived?: boolean
  /** Normalised tags (`normalizeBoardTags`); null or empty removes them. */
  tags?: string[] | null
  /** A checked card note (`checkedNote`); null removes it. */
  note?: string | null
  /** null is 中: the field goes. */
  priority?: BoardPriority | null
}

export interface HarnessMount {
  /** Creates the unstarted Bridge; the hub starts it. */
  create(): Bridge
  /** Returns the registry lease after the Bridge has closed. */
  release(): void
  /** From which plugin registered the driver, never from the driver. */
  kind: HarnessKind
  /** A required driver that fails to start fails `attach`; others are listed as unavailable. */
  required?: boolean
}

export interface HubOptions {
  /** Before a follow-up can replace a driver's last-run evidence on a personal chat. */
  withNextPrompt?: (sessionId: string, requestId: string, submit: () => Promise<void>) => Promise<void>
  /** Whether the ACP definition still runs the locally confirmed, unmodified preset that its tool guard belongs to. */
  confirmedConsultationPreset?: (harnessId: string) => boolean
  /** Checked immediately before giving a new request to its driver, including after an async prompt note. */
  assertAgentWorksHere?: (owner: string | undefined) => void
  /** What became of the task that opened an Agent's own chat (`PromptOptions.waitingTask`), read when its first turn is written. */
  waitingTask?: (sessionId: string, task: string) => WaitingTask
  /** Directory for `sessions-meta.json`. */
  dataDir: string
  /** Harness for `createTask` without `harnessId`. */
  defaultId: () => string
  log?: (message: string) => void
  /** Clock for receipt expiry. */
  now?: () => number
  /** Told when an announced run settles and when a session is archived or deleted. */
  lifecycle?: SessionLifecycle
  /** Called as soon as any session starts a new turn via `createTask` or `prompt` (including chat mode and fast failures). */
  onSessionActive?: (sessionId: string) => void
  /** A committed pin or archive transition can move a row even if the next write puts it back. */
  onSessionPlacementChanged?: (sessionId: string) => void
  /** How long the computer slept since a moment, which is no silence of a run. */
  asleepSince?: (at: number) => number
  /** Silence thresholds other than the defaults, for tests. */
  silenceThresholds?: typeof SILENCE_THRESHOLDS
  /** A saved model service as 设置 › 模型 has it, turned on or off; undefined once it is deleted. */
  service?: (providerId: string) => { name: string; enabled: boolean } | undefined
  /**
   * The saved services sessions may use now, as settings declare them: their protocol, models and declared capabilities,
   * never a key. Each Harness's options for a draft on one of their models follow from these.
   */
  services?: () => ReadonlyArray<{
    providerId: string
    kind: ProviderKind
    models: readonly string[]
    modelCapabilities?: Readonly<Record<string, ModelCapabilities>>
  }>
  /** What a model request of the session waits for: `service`, by name, for that service's place; neither for the Host's own limit. */
  queueOf?: (sessionId: string) => { service?: string } | undefined
  /**
   * The session's group on the board, from the finished summary and the Host's own records (`board.ts`). Called for
   * every summary that leaves the hub, so it reads only what is at hand and never waits.
   */
  board?: (summary: TaskSummary, record: { attended?: BoardAttended; pr: boolean }) => BoardPlace | undefined
  /** The 待办 a session belongs to, as `TaskSummary.itemId` shows it; read from memory, never waited on. */
  itemOf?: (sessionId: string) => string | undefined
  /** The team a session is a member of, as `TaskSummary.teamOf` shows it; read from memory, never waited on. */
  teamOf?: (sessionId: string) => TeamMembership | undefined
  /** The cross-agent review a session runs for, as `TaskSummary.reviewOf` shows it; read from memory, never waited on. */
  reviewOf?: (sessionId: string) => SessionReviewMembership | undefined
  /** The Agent Chat Room a backing session belongs to, as `TaskSummary.roomOf` shows it; read from memory, never waited on. */
  roomOf?: (sessionId: string) => AgentRoomMembership | undefined
  /** Before a session is removed, with whether it is private now: what holds it may need to remember that. A throw keeps it. */
  beforeRemove?: (sessionId: string, isPrivate: boolean) => Promise<void>
  /**
   * Outside content is about to reach the session: marked (`markOutsideContent`), or carried by a prompt
   * (`PromptOptions.outsideContent`). Told before the driver is, so a run never holds it unannounced.
   */
  outsideContent?: (sessionId: string, via: 'mark' | 'prompt') => void
}

interface Entry {
  generation: string
  driver: HarnessDriver
  trust: HarnessTrust
  capabilities: HarnessCapabilities
  bridge?: Bridge
  release?: () => void
  unsubscribe?: () => void
  /** Start failure; the entry stays listed as unavailable. */
  failure?: string
  /** Not routable until `start()` resolves. */
  starting?: boolean
  detaching?: boolean
  /** createTask, prompt and setConfig calls the Bridge has not settled yet. */
  accepting: number
}

type Member = Entry & { bridge: Bridge }

const ACTIVE = new Set<TaskSummary['status']>(['running', 'waiting-approval'])
const MAX_DETAIL_APPROVALS = 1024
/** As often as the Host's event stream reads a changed session. */
const RUN_READ_MS = 40
/** A longer prompt leaves no room for a note below the drivers' 1 MB limit; the note waits for the next message. */
const PROMPT_NOTE_ROOM = 999_000
const SLASH_COMMAND = /^\/\S/u

/** As long as a run's first prompt waits for its snapshot: past this the message goes out and the note waits for the next one. */
const PROMPT_NOTE_MS = 15_000
/** The messages that went out without their note, so that a retry carries the same words. */
const NOTELESS_PROMPTS = 256

/**
 * What a message must carry to the engine; a retry with the same request ID gets the same words. `signal` aborts when
 * the message stops waiting, and from then on the read must leave the note due.
 */
export type PromptNote = (sessionId: string, requestId: string, signal: AbortSignal) => Promise<string | undefined>
const PLUGIN_NOTE = '第三方 Harness 插件，Latch 无法核实其执行范围'

const PRIMARY_ACCESS = new Set<unknown>(['primary', 'primary-asks', 'primary-unbounded'])

/** What clients are told about a project's other folders: `all` only for a driver that receives them all. */
function folderInfo(driver: HarnessDriver): Pick<HarnessInfo, 'projectFolders'> {
  const declared: unknown = driver.folderAccess
  const { access, max } = (typeof declared === 'object' && declared !== null ? declared : {}) as { access?: unknown; max?: unknown }
  if (driver.projectFolders === 'all')
    return {
      projectFolders: {
        access: 'all',
        ...(access === 'all' && Number.isSafeInteger(max) && (max as number) >= 1 ? { max: max as number } : {}),
      },
    }
  return PRIMARY_ACCESS.has(access) ? { projectFolders: { access: access as 'primary' | 'primary-asks' | 'primary-unbounded' } } : {}
}

/**
 * How a run ended, for what can be read without opening a session's content: the list and a cancel receipt. What was
 * running is a command's text, and it stays in the session's detail.
 */
export function runEndOutline({ reason, at, unknownResults, unknownResultsTruncated }: RunEnd): RunEnd {
  return {
    reason,
    at,
    ...(unknownResults?.length ? { unknownResultCount: unknownResults.length } : {}),
    ...(unknownResultsTruncated ? { unknownResultsTruncated } : {}),
  }
}

async function listedSummary(bridge: Bridge, sessionId: string): Promise<DriverTaskSummary | undefined> {
  if (!bridge.taskSummary) return (await bridge.listTasks()).find(task => task.id === sessionId)
  const summary = await bridge.taskSummary(sessionId)
  return summary?.id === sessionId ? summary : undefined
}

/** What a run is running stays in its detail, even for readers that are allowed to see the session in the list. */
export function listedRun(live: RunLive): RunLive {
  const { commandName: _commandName, awaitingSubagents: _awaitingSubagents, unrecognized, harnessQueue, ...rest } = live
  return {
    ...rest,
    ...(unrecognized ? { unrecognized: { count: unrecognized.count, at: unrecognized.at } } : {}),
    // The program's words and its place are the session's: the list says only that it waits in a queue.
    ...(harnessQueue ? { harnessQueue: {} } : {}),
  }
}

/** Sessions by what they do now, each in one place only (`ActivityCounts`). */
export function countActivity(tasks: readonly Pick<TaskSummary, 'status' | 'background'>[]): Required<ActivityCounts> {
  const counts = { running: 0, waiting: 0, backgroundTasks: 0, backgroundCommands: 0 }
  for (const { status, background } of tasks) {
    if (status === 'running') counts.running++
    else if (status === 'waiting-approval') counts.waiting++
    else if (background?.tasks) counts.backgroundTasks++
    else if (background?.commands) counts.backgroundCommands++
  }
  return counts
}

function listed(task: TaskSummary): TaskSummary {
  const entry = task.runEnd ? { ...task, runEnd: runEndOutline(task.runEnd) } : task
  return entry.live ? { ...entry, live: listedRun(entry.live) } : entry
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const DECORATED_HUB_MESSAGES = new WeakMap<Message, Map<string, Message>>()

function decorateHubMessage(
  message: Message,
  stripContextWindow: boolean,
  extra?: { fork: NonNullable<StoredMeta['forkOf']> } | { rebuilt: { from: string; prefixLength: number; truncated?: true } },
): Message {
  const window = stripContextWindow ? message.turn?.contextWindow : undefined
  if (!window && !extra) return message
  const cacheable = isDeepFrozen(message)
  const key = cacheable ? `${stripContextWindow ? 1 : 0}\0${extra ? JSON.stringify(extra) : ''}` : undefined
  if (cacheable && key !== undefined) {
    const hit = DECORATED_HUB_MESSAGES.get(message)?.get(key)
    if (hit) return hit
  }
  const shown = window
    ? { ...message, turn: { ...message.turn, contextWindow: { at: window.at, used: window.used, size: window.size } } }
    : message
  const next: Message = extra ? { ...shown, ...('fork' in extra ? { forkContext: extra.fork } : { importContext: extra.rebuilt }) } : shown
  if (cacheable && key !== undefined) {
    deepFreezePlain(next)
    // Named after the row it shows, which a session read back from disk names as before.
    nameRow(next, `${rowName(message)}\0${key}`)
    let perMessage = DECORATED_HUB_MESSAGES.get(message)
    if (!perMessage) DECORATED_HUB_MESSAGES.set(message, (perMessage = new Map()))
    if (perMessage.size >= 4) perMessage.delete(perMessage.keys().next().value!)
    perMessage.set(key, next)
  }
  return next
}

/** A session's detail without its rows: what a reader gets that has no use for one. */
export type TaskHead = Omit<TaskDetail, 'messages'>

const DECORATED_ROWS = new WeakMap<readonly Message[], Message[]>()

/** `rows` with the one at `index` decorated: the same array for the same rows, as the driver's own is. */
function decoratedRows(rows: Message[], index: number, decorated: Message): Message[] {
  const known = DECORATED_ROWS.get(rows)
  if (known?.[index] === decorated) return known
  const copy = rows.slice()
  copy[index] = decorated
  if (!isFrozenRows(rows)) return isDeepFrozen(rows) ? (Object.freeze(copy) as Message[]) : copy
  const shown = frozenRows(copy) as Message[]
  DECORATED_ROWS.set(rows, shown)
  return shown
}

const compareIsoDesc = (a: { updatedAt: string }, b: { updatedAt: string }): number =>
  a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0
/**
 * One Bridge over every mounted HarnessDriver. Session and approval IDs pass through verbatim; the
 * routes are derived from createTask results, notifications and listings, never persisted, so they
 * rebuild after a restart and cannot drift from the drivers' own state.
 */
export class HarnessHub implements Bridge {
  private readonly entries = new Map<string, Entry>()
  /** The saved services while `drivers` describes every Harness, and at no other time. */
  private servicesRead: ReturnType<NonNullable<HubOptions['services']>> | undefined
  private readonly routes = new Map<string, string>()
  /**
   * The project of the session being created. A driver starts the first run before `createTask` returns and the session's
   * project is recorded, so that run's lookup would otherwise file its changes under the default project.
   */
  private readonly creatingTask = new AsyncLocalStorage<{
    pendingHarnessId: string | undefined
    workspaceId: string | undefined
    agentId: string | undefined
    automation: boolean
    reviewOf: SessionReviewMembership | undefined
    roomOf: AgentRoomMembership | undefined
    projectCoordinatorOf: ProjectCoordinatorMembership | undefined
    pageOrigin: boolean
    chatOnly: boolean
  }>()
  private readonly reviewMembers = new Map<string, SessionReviewMembership>()
  private readonly roomMembers = new Map<string, AgentRoomMembership>()
  private readonly projectMembers = new Map<string, ProjectCoordinatorMembership>()
  /** Sessions with a turn nobody pressed on its way (`holdUnattended`), by how many holds are open. */
  private readonly unattendedTurns = new Map<string, number>()
  private readonly personalOwners = new Map<string, NonNullable<TaskSummary['personal']>>()
  private readonly agentOwners = new Map<string, NonNullable<TaskSummary['agent']>>()
  private readonly briefSessions = new Set<string>()
  /** Sessions started with `propose_memory`, in memory as soon as they start. */
  private readonly proposalSessions = new Set<string>()
  private readonly workProposalSessions = new Set<string>()
  private readonly outsideStarts = new Set<string>()
  /** Only completed imports participate in lookups, even if their driver is currently switched off. */
  private readonly imports = new Map<string, ImportedMeta>()
  private readonly rebuilds = new Map<string, Set<string>>()
  private readonly rebuilding = new Set<string>()
  /** Conversations with 通用, in memory as soon as they start, before their record is written. */
  private readonly generalChats = new Set<string>()
  /** Approvals seen only through `detail()`, for drivers that do not list them in `approvals()`. */
  private readonly detailApprovals = new Map<string, string>()
  private readonly listeners = new Set<(sessionId?: string) => void>()
  /** Session IDs whose bridge-level removal notification is deferred to the caller's post-delete refresh. */
  private readonly quietRemovals = new Map<string, { suppressed: boolean }>()
  /** Drivers currently running a quiet removal whose global `notify()` should wait for the caller's refresh. */
  private readonly quietGlobalDrivers = new Map<string, { count: number; suppressed: boolean; anySucceeded: boolean }>()
  private readonly collisions = new Set<string>()
  /** Sessions with a coalesced read of their announced run under way; `again`: another change arrived since it began. */
  private readonly runReads = new Map<string, { again: boolean }>()
  private promptNote: PromptNote | undefined
  private promptNoteMs = PROMPT_NOTE_MS
  private readonly notelessPrompts = new Set<string>()
  private readonly log: (message: string) => void
  private readonly branches: BranchReader
  private readonly silence: RunSilence
  private closing?: Promise<void>

  private constructor(
    private readonly options: HubOptions,
    private readonly meta: SessionMetaStore,
  ) {
    this.log = options.log ?? (text => console.error(`[Latch] ${text}`))
    for (const { sessionId, imported } of meta.imported()) this.rememberImport(sessionId, imported)
    this.branches = new BranchReader({
      now: options.now,
      changed: () => {
        if (!this.closing) this.emit()
      },
    })
    this.silence = new RunSilence({
      now: options.now ?? Date.now,
      ...(options.asleepSince ? { asleepSince: options.asleepSince } : {}),
      ...(options.silenceThresholds ? { thresholds: options.silenceThresholds } : {}),
      runs: () => this.members().flatMap(member => this.liveOf(member)),
      reportsRuns: sessionId => {
        const owner = this.routes.get(sessionId)
        const bridge = owner ? this.member(owner)?.bridge : undefined
        return !bridge || bridge.liveRuns !== undefined
      },
      changed: sessionId => this.emit(sessionId),
    })
  }

  static async open(options: HubOptions): Promise<HarnessHub> {
    const log = options.log ?? (text => console.error(`[Latch] ${text}`))
    return new HarnessHub(options, await SessionMetaStore.open(options.dataDir, { log, ...(options.now ? { now: options.now } : {}) }))
  }

  /** Receipts of approval decisions and cancels, kept with each session in `sessions-meta.json`. */
  get receipts(): SessionReceipts {
    return this.meta
  }

  /** Mounts a driver: creates and starts its Bridge. Order matters: on an ID collision the earlier mount wins. */
  async attach(driver: HarnessDriver, mount: HarnessMount): Promise<HarnessInfo> {
    const current = this.entries.get(driver.id)
    const refusal = this.closing
      ? new AppError(503, 'host-closing', 'Latch 服务正在关闭')
      : current?.bridge || current?.starting
        ? new AppError(409, 'harness-exists', `Harness ${driver.id} 已加载`)
        : undefined
    if (refusal) {
      mount.release()
      throw refusal
    }
    const capabilities = harnessFacts(driver.capabilities, driver.name, mount.kind)
    const entry: Entry = {
      generation: randomUUID(),
      driver,
      trust: trustOf(mount.kind, capabilities),
      capabilities,
      starting: true,
      accepting: 0,
    }
    this.entries.delete(driver.id)
    this.entries.set(driver.id, entry)
    let bridge: Bridge | undefined
    try {
      bridge = mount.create()
      entry.unsubscribe = bridge.subscribe(sessionId => {
        if (this.entries.get(driver.id) !== entry) return
        if (sessionId && !this.claim(driver.id, sessionId, 'notice')) return
        if (sessionId) {
          const quietSession = this.quietRemovals.get(sessionId)
          if (quietSession) {
            quietSession.suppressed = true
            return
          }
        }
        if (!sessionId) {
          const quiet = this.quietGlobalDrivers.get(driver.id)
          if (quiet) {
            quiet.suppressed = true
            return
          }
        }
        this.emit(sessionId)
        if (sessionId && entry.bridge) this.readRun(entry.bridge, sessionId)
        if (sessionId) this.silence.check()
      })
      await bridge.start()
      // close() or detach() ran while this driver was starting; it was never visible, so retire it here.
      if (this.closing || this.entries.get(driver.id) !== entry)
        throw new AppError(503, 'harness-detached', `Harness ${driver.id} 已在启动期间停用`)
      if (driver.agentContext) {
        // A crash can leave a private marker without a task. Reconcile only against its own mounted store.
        const missing = new Set<string>()
        if (mount.kind === 'acp') {
          for (const [id, record] of this.imports)
            if ((record.mode === 'native' ? record.from : record.target) === driver.id) missing.add(id)
        }
        for (const task of await bridge.listTasks()) {
          missing.delete(task.id)
          if (task.personal) await this.recordPersonal(task.id, task.personal)
          if (task.agent) await this.recordAgent(task.id, task.agent)
          if (task.agentPrivate) this.briefSessions.add(task.id)
        }
        if (missing.size) {
          for (const id of bridge.heldTaskIds?.() ?? []) missing.delete(id)
          for (const id of missing) this.dropImport(id)
        }
      }
      Object.assign(entry, { bridge, release: mount.release })
    } catch (error) {
      entry.unsubscribe?.()
      delete entry.unsubscribe
      try {
        await bridge?.close()
      } catch (closeError) {
        this.log(`Harness ${driver.id} 启动失败后清理失败：${message(closeError)}`)
      } finally {
        mount.release()
      }
      if (mount.required || this.entries.get(driver.id) !== entry) {
        if (this.entries.get(driver.id) === entry) this.entries.delete(driver.id)
        throw error
      }
      entry.failure = `启动失败：${message(error)}`
      this.log(`Harness ${driver.id} ${entry.failure}`)
    } finally {
      delete entry.starting
    }
    this.emit()
    return this.describe(entry)
  }

  /** Unmounts a driver after its sessions settle; its sessions disappear until it is mounted again. */
  async detach(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    if (!entry.bridge) {
      this.entries.delete(id)
      this.emit()
      return
    }
    if (entry.detaching) throw new AppError(409, 'harness-busy', `Harness ${id} 正在停用`)
    const member = entry as Member
    // A Bridge may list a new session or turn only once the call settles, so in-flight work counts as running.
    if (member.accepting) throw new AppError(409, 'harness-busy', `${member.driver.name} 正在接收新的请求，请稍后再试`)
    member.detaching = true
    let tasks: DriverTaskSummary[]
    try {
      tasks = await member.bridge.listTasks()
    } catch (error) {
      member.detaching = false
      throw error
    }
    if (tasks.some(task => ACTIVE.has(task.status))) {
      member.detaching = false
      throw new AppError(409, 'harness-busy', `${member.driver.name} 仍有运行中的会话，请等待完成或先取消`)
    }
    this.entries.delete(id)
    for (const [sessionId, owner] of this.routes) if (owner === id) this.routes.delete(sessionId)
    for (const [approvalId, owner] of this.detailApprovals) if (owner === id) this.detailApprovals.delete(approvalId)
    member.unsubscribe?.()
    // The driver is already unrouted; a failed close must not leave the caller's change half-applied.
    try {
      await member.bridge.close()
    } catch (error) {
      this.log(`Harness ${id} 关闭失败：${message(error)}`)
    } finally {
      member.release?.()
      this.emit()
    }
  }

  /** Updates a mounted harness's display label in place without detaching running sessions. */
  rename(id: string, name: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.driver = { ...entry.driver, name }
    entry.capabilities = {
      ...entry.capabilities,
      display: { ...entry.capabilities.display, label: name },
    }
    this.emit()
  }

  has(id: string): boolean {
    return Boolean(this.entries.get(id)?.bridge)
  }

  /** Undefined for a harness that is not attached, which every check treats as vouching for nothing. */
  trustOf(harnessId: string): HarnessTrust | undefined {
    return this.entries.get(harnessId)?.trust
  }

  /** Only the built-in runtime and mounted Latch ACP adapters can vouch for a tool-free turn. */
  supportsConsultation(harnessId: string): boolean {
    try {
      const member = this.member(harnessId)
      return (
        (member?.trust.kind === 'builtin' && harnessId === 'standard')
        || (member?.trust.kind === 'acp'
          && member.bridge.canReceiveConsultation?.() === true
          && this.options.confirmedConsultationPreset?.(harnessId) === true)
      )
    } catch {
      return false
    }
  }

  /** Only Standard can prove the Host's original device and payload alongside a durable planning request. */
  async teamPlanningReceipt(
    requestId: string,
    sessionId?: string,
  ): Promise<{ sessionId: string; deviceId: string; bodyHash: string } | undefined> {
    const standard = this.member('standard')
    if (standard?.trust.kind !== 'builtin') return undefined
    return standard.bridge.teamPlanningReceipt?.(requestId, sessionId)
  }

  /** Unknown harnesses count as L3, the level that allows the least. */
  levelOf(harnessId: string): 'L1' | 'L3' {
    return this.trustOf(harnessId)?.level ?? 'L3'
  }

  /**
   * The L3 sessions running or waiting for approval, the ones waiting for an answer first, then the latest: while any
   * exists, the local confirmations that would outlive them are refused.
   */
  async unsandboxedTasks(): Promise<TaskSummary[]> {
    const found: TaskSummary[] = []
    for (const [member, tasks] of await this.discover()) {
      if (member.trust.level !== 'L3') continue
      for (const task of tasks) if (ACTIVE.has(task.status)) found.push(this.present(member.driver.id, task))
    }
    const waiting = (task: TaskSummary) => (task.status === 'waiting-approval' ? 0 : 1)
    return found.sort((a, b) => waiting(a) - waiting(b) || b.updatedAt.localeCompare(a.updatedAt))
  }

  /** Drivers without a classifier have no permission-mode options; their changes are neutral. */
  async classifyConfigChange(sessionId: string, configId: string, value: string): Promise<ConfigChangeClass> {
    const member = await this.route(sessionId)
    return member.bridge.classifyConfigChange ? member.bridge.classifyConfigChange(sessionId, configId, value) : 'neutral'
  }

  /** What a new L3 session would launch; undefined for drivers that cannot describe it (third-party plugins). */
  /** The project's folders reach only a driver that declares `projectFolders: 'all'`, as in `createTask`. */
  async launchPreviewOf(
    harnessId: string,
    cwd: string,
    project?: { workspaceId: string; folders: ReadonlyArray<ProjectFolder>; startFolderId?: string },
    modelRoute?: ModelRoute,
    config?: ReadonlyArray<{ configId: string; value: string }>,
  ): Promise<LaunchPreview | undefined> {
    const member = this.member(harnessId)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${harnessId} 当前不可用`)
    if (!member.bridge.launchPreview) {
      if (modelRoute)
        throw new AppError(400, 'model-route-unsupported', `${this.describe(member).capabilities.display.label} 不能经 Latch 使用模型服务`)
      return undefined
    }
    return member.bridge.launchPreview({
      ...(member.driver.projectFolders === 'all' && project
        ? {
            cwd,
            workspaceId: project.workspaceId,
            folders: project.folders,
            ...(project.startFolderId ? { startFolderId: project.startFolderId } : {}),
          }
        : { cwd }),
      ...(modelRoute ? { modelRoute } : {}),
      ...(config ? { config } : {}),
    })
  }

  /**
   * The mode this Harness's own CLI is configured to start a session in `cwd` in, as its driver reads that CLI's own
   * settings (`Bridge.cliStartMode`); undefined when the driver cannot read them or they name no mode Latch would run.
   */
  async cliStartModeOf(harnessId: string, cwd: string): Promise<{ mode: string; wider: boolean } | undefined> {
    const member = this.member(harnessId)
    if (!member?.bridge.cliStartMode) return undefined
    return member.bridge.cliStartMode(cwd)
  }

  /** Draft command suggestions: a previous real session's report or the Harness's own definition-level commands. */
  async commandCatalogueOf(
    harnessId: string,
    input: Parameters<NonNullable<Bridge['commandCatalogue']>>[0],
  ): Promise<{ sourceSessionId?: string; catalogue: HarnessCommandCatalogue; current(): boolean } | undefined> {
    const member = this.member(harnessId)
    if (!member?.bridge.commandCatalogue) return undefined
    const { folders, ...context } = input
    const result = await member.bridge.commandCatalogue({
      ...context,
      ...(member.driver.projectFolders === 'all' && folders ? { folders } : {}),
    })
    if (!result) return undefined
    const { sourceSessionId } = result
    const current =
      sourceSessionId !== undefined
        ? () =>
            !this.closing
            && this.member(harnessId) === member
            && this.ownerOf(sourceSessionId) === harnessId
            && this.meta.has(sourceSessionId)
        : () =>
            !this.closing
            && this.member(harnessId) === member
            && result.catalogue.source === 'harness'
            && member.bridge.commandCatalogueState?.()?.reportedAt === result.catalogue.reportedAt
    return current() ? { ...result, current } : undefined
  }

  /** 设置 › 扩展: the latest report from a registered ordinary session of this driver. */
  async latestCommandReportOf(
    harnessId: string,
    acceptsSource: (sessionId: string) => boolean,
    verifySource: (sessionId: string) => Promise<boolean>,
  ) {
    const member = this.member(harnessId)
    if (!member?.bridge.latestCommandReport) return undefined
    const accept = (sessionId: string) =>
      this.member(harnessId) === member && this.extensionReportProjectOf(harnessId, sessionId) !== undefined && acceptsSource(sessionId)
    const result = await member.bridge.latestCommandReport(accept, async sessionId => accept(sessionId) && (await verifySource(sessionId)))
    if (!result) return undefined
    const { sourceSessionId, workspaceId, current: guard } = result
    if (workspaceId === undefined || typeof guard !== 'function') return undefined
    const source = this.meta.get(sourceSessionId)
    if (!source || source.workspaceId !== workspaceId || !accept(sourceSessionId)) return undefined
    const current = () => {
      const meta = this.meta.get(sourceSessionId)
      if (
        !meta
        || meta.workspaceId !== workspaceId
        || meta.sessionFolder !== source.sessionFolder
        || meta.worktree !== source.worktree
        || !accept(sourceSessionId)
      )
        return false
      try {
        return guard.call(result) === true
      } catch {
        return false
      }
    }
    return { ...result, sourceSessionId, workspaceId, current }
  }

  /** A missing registration, including an early report for a session still being created, confers no source authority. */
  extensionReportProjectOf(harnessId: string, sessionId: string): string | undefined {
    const member = this.member(harnessId)
    const meta = this.meta.get(sessionId)
    if (
      this.closing
      || !member
      || member.detaching
      || this.ownerOf(sessionId) !== harnessId
      || !meta?.extensionReportSource
      || meta.worktree?.removed
    )
      return undefined
    return this.agentPrivate(sessionId) ? undefined : meta.workspaceId
  }

  info(id: string): HarnessInfo | undefined {
    const entry = this.entries.get(id)
    return entry && this.describe(entry)
  }

  /** Static `driver.skills` mode without building or cloning the full `HarnessInfo` catalogue on hot detail reads. */
  skillsOf(id: string): HarnessDriver['skills'] {
    return this.entries.get(id)?.driver.skills
  }

  /** Mounted drivers and drivers that failed to start, in mount order. */
  drivers(): HarnessInfo[] {
    // The saved services are the same for every Harness of one read: built once, not once for each.
    this.servicesRead = this.options.services?.() ?? []
    try {
      return [...this.entries.values()].map(entry => this.describe(entry))
    } finally {
      this.servicesRead = undefined
    }
  }

  /** Each Harness's ID and name, for a caller that needs no more: `drivers` copies everything each one offers. */
  labels(): Array<{ id: string; name: string }> {
    return [...this.entries.values()].map(entry => ({ id: entry.driver.id, name: entry.capabilities.display.label }))
  }

  /** The counts of each mounted harness that keeps any (`HarnessDriver.counters`), for 诊断导出. */
  harnessCounters(): Array<{ id: string; counters: HarnessCounters }> {
    return [...this.entries.values()].flatMap(({ driver }) => {
      try {
        const counters = driver.counters?.()
        return counters ? [{ id: driver.id, counters }] : []
      } catch {
        return []
      }
    })
  }

  /** The Git branch a new session in `cwd` would start on, as last read. */
  branchOf(cwd: string): string | undefined {
    return this.branches.branchOf(cwd)
  }

  /** HEAD moved in these folders: the branch they show is read again at once. */
  branchMoved(folders: readonly string[]): void {
    this.branches.invalidate(folders)
  }

  /** The harness that owns a session, as far as the hub has seen it; no driver is asked. */
  ownerOf(sessionId: string): string | undefined {
    return this.routes.get(sessionId)
  }

  /**
   * The project a session belongs to, from the Host's records; no driver is asked. A first turn may run before its
   * start is recorded: the project being started then.
   */
  projectOf(sessionId: string): string | undefined {
    const workspaceId = this.meta.get(sessionId)?.workspaceId ?? this.creatingTask.getStore()?.workspaceId
    if (workspaceId !== undefined) return workspaceId
    return this.routes.has(sessionId) ? projectIdOf({}) : undefined
  }

  /** The harness that owns a session. */
  async harnessOf(sessionId: string): Promise<string> {
    return (await this.route(sessionId)).driver.id
  }

  async start(): Promise<void> {
    if (this.closing) throw new AppError(503, 'host-closing', 'Latch 服务正在关闭')
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.silence.close()
      // Every driver stops at once, the last mounted first: each may wait out a grace for a turn that ignores its cancel,
      // and those waits overlap rather than add up.
      const closed = await Promise.allSettled(
        [...this.entries.values()].reverse().map(async entry => {
          if (!entry.bridge) return
          entry.unsubscribe?.()
          try {
            await entry.bridge.close()
          } finally {
            entry.release?.()
          }
        }),
      )
      const failures: unknown[] = closed.flatMap(result => (result.status === 'rejected' ? [result.reason] : []))
      this.entries.clear()
      this.routes.clear()
      this.listeners.clear()
      await this.branches.close()
      try {
        await this.meta.flush()
      } catch (error) {
        failures.push(error)
      }
      if (failures.length) throw new AggregateError(failures, 'Harness hub cleanup failed')
    })())
  }

  async listTasks(harnessIds?: ReadonlySet<string>): Promise<TaskSummary[]> {
    const merged: TaskSummary[] = []
    const members = this.members().filter(member => !harnessIds || harnessIds.has(member.driver.id))
    for (const [member, tasks] of await this.discover(members)) {
      for (const task of tasks) if (this.routes.get(task.id) === member.driver.id) merged.push(listed(this.present(member.driver.id, task)))
    }
    return merged.sort(compareIsoDesc)
  }

  /** Lightweight counts for `host-info`, skipping presentation, branch reads and sorting. */
  async activityCounts(): Promise<Required<ActivityCounts>> {
    const all: ActivityCounts[] = []
    const slow: Member[] = []
    for (const member of this.members()) {
      if (member.bridge.activityCounts) {
        try {
          all.push(await member.bridge.activityCounts())
          continue
        } catch {
          // Fall back to bounded discovery if a driver's fast counter threw.
        }
      }
      slow.push(member)
    }
    if (slow.length > 0) {
      for (const [member, tasks] of await this.discover(slow, 500))
        all.push(countActivity(tasks.filter(task => this.routes.get(task.id) === member.driver.id)))
    }
    const sum = (key: keyof ActivityCounts) => all.reduce((total, counts) => total + (counts[key] ?? 0), 0)
    return {
      running: sum('running'),
      waiting: sum('waiting'),
      backgroundTasks: sum('backgroundTasks'),
      backgroundCommands: sum('backgroundCommands'),
    }
  }

  /**
   * Every session, and whether the list is whole: every mounted harness listed, none failed to mount or is still
   * starting, and none holds a session it could not read (`held`, by ID: on record, not deleted, yet not listed). A
   * project read presents only its members and the initiating chat, without scheduling branch reads.
   */
  async listTasksProven(scope?: { projectId?: string; sourceSessionId: string }): Promise<{
    tasks: TaskSummary[]
    complete: boolean
    listed: ReadonlySet<string>
    held: ReadonlySet<string>
    /** Not `complete` only for `held`: every Harness listed, and the sessions it could not read are all it leaves out. */
    onlyHeld: boolean
  }> {
    const members = this.members().filter(
      member => !scope || scope.projectId !== undefined || this.ownerOf(scope.sourceSessionId) === member.driver.id,
    )
    const discovered = await this.discover(members)
    const done = blockingSection('hub.list')
    const tasks: TaskSummary[] = []
    for (const [member, list] of discovered) {
      if (scope && this.member(member.driver.id) !== member) continue
      for (const task of list) {
        if (
          scope
          && task.id !== scope.sourceSessionId
          && (this.meta.get(task.id)?.workspaceId ?? task.workspaceId ?? 'default') !== scope.projectId
        )
          continue
        if (this.routes.get(task.id) === member.driver.id) tasks.push(listed(this.present(member.driver.id, task, scope !== undefined)))
      }
    }
    const held = new Set<string>()
    let heldUnknown = false
    for (const [member] of discovered) {
      try {
        for (const id of member.bridge.heldTaskIds?.() ?? []) held.add(id)
      } catch (error) {
        // Not knowing what a driver holds is not knowing that its list is whole.
        this.log(`Harness ${member.driver.id} 无法说出未能读取的会话：${message(error)}`)
        heldUnknown = true
      }
    }
    const whole =
      discovered.length === members.length
      && !heldUnknown
      && [...this.entries.values()].every(entry => !entry.failure && !entry.starting)
      && (scope?.projectId === undefined
        || (this.members().length === members.length
          && members.every(member => this.member(member.driver.id) === member)
          && !this.meta.hasUnlistedCodeSession(scope.projectId, new Set(tasks.map(task => task.id)), id => this.agentPrivate(id))))
    const complete = whole && held.size === 0
    done(tasks.length)
    return { tasks, complete, listed: new Set(discovered.map(([member]) => member.driver.id)), held, onlyHeld: whole && !complete }
  }

  /**
   * One routed session's list entry, as `listTasksProven` lists it, from its driver's own summary: undefined where that
   * driver has none, does not answer or no longer owns the session. Never falls back to listing every session.
   */
  async fastListedTask(sessionId: string): Promise<TaskSummary | undefined> {
    const member = this.owner(sessionId)
    if (!member?.bridge.taskSummary) return undefined
    try {
      const found = await listedSummary(member.bridge, sessionId)
      return found && this.owner(sessionId) === member ? listed(this.present(member.driver.id, found)) : undefined
    } catch {
      return undefined
    }
  }

  /** Find one list entry with the list's content restrictions. Discovery remains authoritative for unclaimed IDs. */
  async listedTask(sessionId: string): Promise<TaskSummary | undefined> {
    const member = this.owner(sessionId)
    if (member?.bridge.taskSummary) {
      try {
        const found = await listedSummary(member.bridge, sessionId)
        if (found && this.owner(sessionId) === member) return listed(this.present(member.driver.id, found))
      } catch {
        // Fall through to the normal discovery, logging and partial-list behavior.
      }
    }
    return (await this.listTasks()).find(task => task.id === sessionId)
  }

  /** A session's summary as its own driver lists it: no other driver is waited for, and the session is routed from here on. */
  async runSummary(harnessId: string, sessionId: string): Promise<TaskSummary | undefined> {
    const member = this.member(harnessId)
    const found = member && (await listedSummary(member.bridge, sessionId))
    if (!found || !this.claim(harnessId, sessionId)) return undefined
    const summary = this.present(harnessId, found)
    const creating = this.creatingTask.getStore()?.workspaceId
    return creating !== undefined && summary.workspaceId === undefined ? { ...summary, workspaceId: creating } : summary
  }

  /** Whether this session's driver provides O(1) summaries without reading full message transcripts. */
  hasFastSummary(sessionId: string): boolean {
    const id = this.routes.get(sessionId)
    return id !== undefined && this.member(id)?.bridge.taskSummary !== undefined
  }

  /** One session's summary, without reading its messages. */
  async summary(sessionId: string): Promise<TaskSummary> {
    return this.requiredSummary(await this.route(sessionId), sessionId, 'list')
  }

  private async requiredSummary(member: Member, sessionId: string, fallback: 'list' | 'detail'): Promise<TaskSummary> {
    const found =
      member.bridge.taskSummary || fallback === 'list'
        ? await listedSummary(member.bridge, sessionId)
        : (await this.driverDetail(member, sessionId)).summary
    if (!found) throw new AppError(404, 'task-not-found', '找不到该任务')
    return this.present(member.driver.id, found)
  }

  /** A caller that formerly read detail.summary still gets the detail projection and errors of an older driver. */
  async detailSummary(sessionId: string): Promise<TaskSummary> {
    return this.requiredSummary(await this.route(sessionId), sessionId, 'detail')
  }

  private async driverDetail(member: Member, sessionId: string) {
    const detail = await member.bridge.detail(sessionId)
    this.rememberApprovals(member, detail)
    return detail
  }

  private rememberApprovals(member: Member, { approvals }: Pick<TaskHead, 'approvals'>): void {
    for (const approval of approvals) this.rememberApproval(approval.id, member.driver.id)
  }

  async conversationText(sessionId: string, selection: ConversationSelection, includeToolOutputs = false) {
    const member = await this.route(sessionId)
    if (member.bridge.conversationText && (!includeToolOutputs || member.trust.kind !== 'plugin')) {
      const result = await member.bridge.conversationText(sessionId, selection, includeToolOutputs)
      if (result.summary.id !== sessionId) throw new AppError(404, 'task-not-found', '找不到该任务')
      return { summary: this.present(member.driver.id, result.summary), messages: result.messages }
    }
    const detail = await this.driverDetail(member, sessionId)
    if (detail.summary.id !== sessionId) throw new AppError(404, 'task-not-found', '找不到该任务')
    return {
      summary: this.present(member.driver.id, detail.summary),
      messages: selectConversationText(detail.messages, selection, includeToolOutputs),
    }
  }

  /** Special first-message projections and older drivers reuse the full presentation, including plugin trust rules. */
  async transcriptMessage(sessionId: string, index: number | 'latest') {
    const member = await this.route(sessionId)
    const meta = this.meta.get(sessionId)
    if (member.bridge.taskMessage && member.trust.kind !== 'plugin' && !meta?.forkOf && meta?.imported?.mode !== 'text') {
      const row = await member.bridge.taskMessage(sessionId, index)
      if (row.summary.id !== sessionId) throw new AppError(409, 'transcript-page-changed', '这条记录已变化，请重新打开。')
      return { ...row, summary: this.present(member.driver.id, row.summary) }
    }
    const detail = await this.detail(sessionId)
    const count = detail.messages.length
    return { summary: detail.summary, count, message: detail.messages[index === 'latest' ? count - 1 : index] }
  }

  /** The `limit` largest stored sessions of the drivers that ship with Latch, as opaque IDs and counts. */
  largestSessions(limit: number): SessionSize[] {
    return this.members()
      .flatMap(({ bridge, trust }) => (trust.kind !== 'plugin' && isSizedBridge(bridge) ? bridge.largestSessions(limit) : []))
      .toSorted((a, b) => b.bytes - a.bytes)
      .slice(0, limit)
  }

  /** Whether a row of the session may carry an attachment, told without reading one. */
  mayHaveAttachments(sessionId: string): boolean {
    const id = this.routes.get(sessionId)
    const member = id === undefined ? undefined : this.member(id)
    return !member || member.trust.kind === 'plugin' || !isSizedBridge(member.bridge) || member.bridge.mayHaveAttachments(sessionId)
  }

  /** `detail` without its rows, for a reader that needs none. A plugin, or a driver that has only `detail`, is read whole. */
  async detailHead(sessionId: string): Promise<TaskHead> {
    const member = await this.route(sessionId)
    if (!member.bridge.taskHead || member.trust.kind === 'plugin') {
      const { messages: _messages, ...head } = await this.driverDetail(member, sessionId)
      return this.shownHead(member, head)
    }
    const head = await member.bridge.taskHead(sessionId)
    this.rememberApprovals(member, head)
    return this.shownHead(member, head)
  }

  /** Only the rows `selection` names, in order and as `detail` shows them, with the summary of the same moment. */
  async detailRows(sessionId: string, selection: RowSelection): Promise<Pick<TaskDetail, 'summary' | 'messages'>> {
    const member = await this.route(sessionId)
    if (!member.bridge.taskRows || member.trust.kind === 'plugin') {
      const detail = await this.detail(sessionId)
      return { summary: detail.summary, messages: selectRows(detail.messages, selection).rows.map(row => row.message) }
    }
    const { summary, firstUser, rows } = await member.bridge.taskRows(sessionId, selection)
    return {
      summary: this.present(member.driver.id, summary),
      messages: rows.map(({ index, message }) => (index === firstUser ? this.shownFirst(member, sessionId, message) : message)),
    }
  }

  async detail(sessionId: string): Promise<TaskDetail> {
    const member = await this.route(sessionId)
    const { messages: rows, ...head } = await this.driverDetail(member, sessionId)
    const done = blockingSection('hub.detail')
    const firstUser = rows.findIndex(message => message.role === 'user')
    let messages = rows
    if (member.trust.kind === 'plugin') {
      messages = rows.map((message, index) =>
        index === firstUser ? this.shownFirst(member, sessionId, message) : decorateHubMessage(message, true),
      )
      if (isDeepFrozen(rows)) Object.freeze(messages)
    } else if (firstUser >= 0) {
      const decorated = this.shownFirst(member, sessionId, rows[firstUser]!)
      if (decorated !== rows[firstUser]) messages = decoratedRows(rows, firstUser, decorated)
    }
    const shown: TaskDetail = { ...this.shownHead(member, head), messages }
    done(messages.length)
    return shown
  }

  /** A session's first user message with what the Host knows of its start: the session it was forked or rebuilt from. */
  private shownFirst(member: Member, sessionId: string, message: Message): Message {
    const meta = this.meta.get(sessionId)
    const fork = meta?.forkOf
    // A text rebuild's first message carries the rebuilt conversation before the person's words, unless it began a new context.
    const rebuilt =
      !fork && meta?.imported?.mode === 'text' && meta.imported.prefixLength && !message.freshContext
        ? {
            from: this.entries.get(meta.imported.from)?.capabilities.display.label ?? meta.imported.from,
            prefixLength: meta.imported.prefixLength,
            ...(meta.imported.truncated ? { truncated: true as const } : {}),
          }
        : undefined
    if (member.trust.kind !== 'plugin' && !fork && !rebuilt) return message
    return decorateHubMessage(message, member.trust.kind !== 'acp', fork ? { fork } : rebuilt ? { rebuilt } : undefined)
  }

  private shownHead(member: Member, head: DriverTaskHead): TaskHead {
    const acp = member.trust.kind === 'acp'
    const standard = member.trust.kind === 'builtin' && member.driver.id === 'standard'
    const {
      skills: reportedSkills,
      skillsTruncated,
      requestContext,
      contextSteps,
      windowSteps,
      contextEvents,
      usageReport,
      steerAttachments,
      startChoices: reportedChoices,
      autoContinue,
      ...rest
    } = head
    const usage =
      usageReport
      && (acp
        ? usageReport
        : {
            at: usageReport.at,
            contextUsed: usageReport.contextUsed,
            contextSize: usageReport.contextSize,
            configuredContextSize: usageReport.configuredContextSize,
            cost: usageReport.cost,
          })
    const skills = readSessionSkills(reportedSkills)
    const startChoices = acp && reportedChoices !== undefined ? startChoicesSchema.safeParse(reportedChoices).data : undefined
    return {
      ...rest,
      ...(head.steer && steerAttachments && member.bridge.steerWithAttachments ? { steerAttachments: true as const } : {}),
      ...(standard && requestContext ? { requestContext } : {}),
      ...(standard && contextSteps ? { contextSteps } : {}),
      ...(acp && windowSteps ? { windowSteps } : {}),
      ...(acp && contextEvents ? { contextEvents } : {}),
      ...(acp && autoContinue === true ? { autoContinue: true as const } : {}),
      ...(usage ? { usageReport: usage } : {}),
      ...(skills ? { skills, ...(skillsTruncated === true ? { skillsTruncated: true as const } : {}) } : {}),
      ...(startChoices ? { startChoices } : {}),
      summary: this.present(member.driver.id, head.summary),
      permission: this.permission(member, head.permission),
    }
  }

  private pendingPluginStarts = 0

  createTask(input: HubCreateInput): Promise<{ sessionId: string }> {
    if (!input.pluginTopic) return this.create(input)
    this.pendingPluginStarts++
    return this.create(input).finally(() => {
      this.pendingPluginStarts--
    })
  }

  private async create(input: HubCreateInput): Promise<{ sessionId: string }> {
    const {
      harnessId,
      workspaceId,
      folders,
      sessionFolder,
      authoringSource,
      worktree,
      worktrees: inputWorktrees,
      firstStart,
      forkOf,
      reviewOf,
      roomOf,
      projectCoordinatorOf,
      historyImport,
      initialTitle,
      automationId,
      generalChat,
      outsideStart,
      pageStart,
      pluginTopic,
      wake,
      authorizeMention,
      extensionReportReady: _extensionReportReady,
      ...rest
    } = input
    const id = harnessId ?? this.options.defaultId()
    const entry = this.entries.get(id)
    if (!entry?.bridge) throw new AppError(409, 'harness-unavailable', `Harness ${id} 当前不可用`)
    const allFolders = entry.driver.projectFolders === 'all'
    const ordinary =
      entry.bridge.latestCommandReport
      && workspaceId
      && !input.agentContext
      && !automationId
      && !generalChat
      && !reviewOf
      && !roomOf
      && !input.seed
      && !input.teamLeadWait
    let settleReportSource: (() => void) | undefined
    const extensionReportReady = ordinary
      ? new Promise<void>(resolve => {
          settleReportSource = resolve
        })
      : undefined
    let reserved: string | undefined
    const task: CreateTaskInput = {
      ...rest,
      ...(historyImport && entry.trust.kind === 'acp'
        ? {
            beforeSeededStart: async (sessionId: string) => {
              await this.recordImported(sessionId, historyImport, workspaceId)
              reserved = sessionId
            },
          }
        : {}),
      // The driver reports the session before the Host's own record of it is written: it starts with this name, not
      // one from the prompt, which for a fork or a moved conversation begins with the Host's record of the source.
      ...(initialTitle ? { title: initialTitle.slice(0, 120) } : {}),
      ...(extensionReportReady ? { extensionReportReady } : {}),
      ...((allFolders ? folders !== undefined : entry.bridge.commandCatalogue) && workspaceId !== undefined ? { workspaceId } : {}),
      ...(allFolders && workspaceId !== undefined && folders !== undefined ? { folders } : {}),
    }
    const creating = {
      pendingHarnessId: reviewOf || roomOf || projectCoordinatorOf ? id : undefined,
      workspaceId,
      agentId: input.agentContext?.agent?.customAgentId,
      automation: automationId !== undefined,
      reviewOf,
      roomOf,
      projectCoordinatorOf,
      pageOrigin: pageStart === true,
      chatOnly: input.mode === 'chat',
    }
    const result = await this.accept(entry as Member, bridge =>
      withHarnessPromptSource({ method: 'create', requestId: input.requestId, text: input.prompt }, () =>
        this.creatingTask.run(creating, async () => {
          try {
            this.options.assertAgentWorksHere?.(input.agentContext?.agent?.customAgentId)
            authorizeMention?.()
            return await bridge.createTask(task)
          } finally {
            // Timers and later turns can inherit the async scope long after this call.
            creating.pendingHarnessId = undefined
          }
        }),
      ),
    ).catch(async (error: unknown) => {
      settleReportSource?.()
      if (reserved) await this.forgetImported(reserved).catch(() => {})
      throw error
    })
    if (!this.claim(id, result.sessionId)) {
      settleReportSource?.()
      throw new AppError(502, 'session-id-collision', `Harness ${id} 返回的会话标识已属于另一个 Harness`)
    }
    this.rememberMembership(result.sessionId, creating)
    if (historyImport && reserved === result.sessionId) this.rememberImport(result.sessionId, historyImport)
    if (!input.seed && !input.teamLeadWait) this.options.onSessionActive?.(result.sessionId)
    // Mark security-relevant flags in memory before any disk write so a failed write or early turn never widens visibility.
    const agentOwner = input.agentContext?.agent
    const agentPrivate = Boolean(input.agentContext && !agentOwner)
    const proposals = Boolean(input.agentContext?.proposals)
    if (agentOwner) {
      try {
        this.rememberAgent(result.sessionId, agentOwner)
      } catch (error) {
        settleReportSource?.()
        throw error
      }
    }
    if (agentPrivate) {
      const withdrawReport = this.meta.get(result.sessionId)?.extensionReportSource && !this.agentPrivate(result.sessionId)
      this.briefSessions.add(result.sessionId)
      if (withdrawReport) this.emit(result.sessionId)
    }
    if (outsideStart) this.outsideStarts.add(result.sessionId)
    if (input.workProposals) this.workProposalSessions.add(result.sessionId)
    if (proposals) this.proposalSessions.add(result.sessionId)
    if (generalChat) {
      this.briefSessions.add(result.sessionId)
      this.generalChats.add(result.sessionId)
    }
    const existing = this.meta.get(result.sessionId)
    // A driver can return an old task on a retried create after the Host lost its first metadata write.
    const isolatedStart =
      pluginTopic
      && !existing
      && (await entry.bridge
        .detail(result.sessionId)
        .then(detail => {
          const inputs = detail.messages.filter(message => message.role === 'user')
          const first = inputs[0]
          return (
            inputs.length === 1
            && first?.requestId === input.requestId
            && !first.imported
            && !first.steered
            && !first.clipped?.includes('text')
            && first.text === input.prompt
          )
        })
        .catch(() => false))
    const needsAgentWrite = agentOwner !== undefined && existing?.agent?.customAgentId !== agentOwner.customAgentId
    const needsPrivateWrite = agentPrivate && !existing?.agentPrivate
    const needsGeneralWrite = Boolean(generalChat) && !existing?.generalChat
    const needsWorkspaceWrite = Boolean(workspaceId || worktree || inputWorktrees?.length)
    const needsMetaWrite =
      needsAgentWrite
      || needsPrivateWrite
      || Boolean(automationId)
      || Boolean(outsideStart)
      || Boolean(wake)
      || Boolean(input.workProposals)
      || proposals
      || needsGeneralWrite
      || Boolean(initialTitle && !automationId && !forkOf)
      || needsWorkspaceWrite
      || Boolean(forkOf)
      || Boolean(reviewOf)
      || Boolean(roomOf)
      || Boolean(projectCoordinatorOf)
      || Boolean(historyImport)
    if (needsMetaWrite) {
      // Coalesce all create-time session metadata into one atomic write so starting a session does not stack fsyncs.
      const trimmedTitle = initialTitle ? initialTitle.slice(0, 120) : undefined
      await this.meta
        .update(result.sessionId, current => {
          if (
            forkOf
            && current.forkOf
            && (current.forkOf.taskId !== forkOf.taskId || current.forkOf.upToMessageId !== forkOf.upToMessageId)
          )
            throw new AppError(409, 'request-conflict', '同一个请求标识不能分叉自不同位置')
          return {
            ...current,
            ...(needsAgentWrite && agentOwner ? { agent: structuredClone(agentOwner) } : {}),
            ...(needsPrivateWrite ? { agentPrivate: true as const } : {}),
            ...(automationId ? { automationId, ...(trimmedTitle ? { title: trimmedTitle } : {}) } : {}),
            ...(outsideStart ? { outsideStart: true as const } : {}),
            ...(isolatedStart && !Object.keys(current).length ? { pluginContext: 'external' as const } : {}),
            // Only with the first metadata of a session this start made: a retried create never relabels an older one.
            ...(wake && !existing ? { wake: { ...wake } } : {}),
            ...(input.workProposals ? { workProposals: true as const } : {}),
            ...(proposals ? { proposals: true as const } : {}),
            ...(needsGeneralWrite ? { generalChat: true as const } : {}),
            ...(trimmedTitle && !automationId && !forkOf ? { title: trimmedTitle } : {}),
            ...(needsWorkspaceWrite
              ? {
                  ...(workspaceId ? { workspaceId } : {}),
                  ...(ordinary && this.member(id) === entry && !this.agentPrivate(result.sessionId)
                    ? { extensionReportSource: true as const }
                    : {}),
                  ...(sessionFolder ? { sessionFolder } : {}),
                  ...(input.pluginCreation && authoringSource ? { pluginCreation: authoringSource } : {}),
                  ...(worktree
                    ? {
                        worktree: {
                          path: worktree.path,
                          branch: worktree.branch,
                          ...(worktree.unfiltered ? { unfiltered: worktree.unfiltered } : {}),
                          ...(worktree.sharedFrom ? { sharedFrom: worktree.sharedFrom } : {}),
                        },
                      }
                    : {}),
                  ...(inputWorktrees?.length
                    ? {
                        worktrees: inputWorktrees.map(slot => ({
                          folderId: slot.folderId,
                          folderName: slot.folderName,
                          path: slot.path,
                          branch: slot.branch,
                          ...(slot.bundleId ? { bundleId: slot.bundleId } : {}),
                          ...(slot.unfiltered ? { unfiltered: slot.unfiltered } : {}),
                          ...(slot.removed ? { removed: true as const } : {}),
                          ...(slot.sharedFrom ? { sharedFrom: slot.sharedFrom } : {}),
                        })),
                      }
                    : {}),
                  ...(firstStart ? { firstStart } : {}),
                }
              : {}),
            ...(forkOf && !current.forkOf ? { forkOf, ...(trimmedTitle ? { title: trimmedTitle } : {}) } : {}),
            ...(reviewOf && !current.reviewOf ? { reviewOf: structuredClone(reviewOf) } : {}),
            ...(roomOf && !current.roomOf ? { roomOf: structuredClone(roomOf) } : {}),
            ...(projectCoordinatorOf && !current.projectCoordinatorOf
              ? { projectCoordinatorOf: structuredClone(projectCoordinatorOf) }
              : {}),
            ...(historyImport && !current.imported ? { imported: historyImport } : {}),
          }
        })
        .finally(() => {
          settleReportSource?.()
        })
        .catch(error => {
          if (error instanceof AppError && error.code === 'request-conflict') throw error
          if (input.pluginCreation) throw new AppError(503, 'plugin-creation-unknown', '创造会话的归属尚未确认，请重试同一次提交。')
          if (needsAgentWrite || needsGeneralWrite || projectCoordinatorOf || forkOf || historyImport) throw error
          this.log(`会话 ${result.sessionId} 的元数据写入失败：${message(error)}`)
        })
    } else {
      settleReportSource?.()
    }
    if (historyImport && !reserved) this.rememberImport(result.sessionId, historyImport)
    // What was written above (title, fork, project) changes the session as listed since the driver last reported it.
    this.emit(result.sessionId)
    return result
  }

  private rememberMembership(sessionId: string, membership: Pick<HubCreateInput, 'reviewOf' | 'roomOf' | 'projectCoordinatorOf'>): void {
    const { reviewOf, roomOf, projectCoordinatorOf } = membership
    if (reviewOf) this.reviewMembers.set(sessionId, structuredClone(reviewOf))
    if (roomOf) this.roomMembers.set(sessionId, structuredClone(roomOf))
    if (projectCoordinatorOf) this.projectMembers.set(sessionId, structuredClone(projectCoordinatorOf))
  }

  /** The first notice can precede the create receipt. Bind only a new ID from this one start, before notifying readers. */
  private bindStartingSession(harnessId: string, sessionId: string): void {
    const creating = this.creatingTask.getStore()
    if (creating?.pendingHarnessId !== harnessId || this.meta.get(sessionId)) return
    creating.pendingHarnessId = undefined
    this.rememberMembership(sessionId, creating)
  }

  /** Cross-agent review child membership, known synchronously from the moment creation starts. */
  reviewOf(sessionId: string): SessionReviewMembership | undefined {
    const meta = this.meta.get(sessionId)
    const found =
      this.reviewMembers.get(sessionId)
      ?? meta?.reviewOf
      ?? this.options.reviewOf?.(sessionId)
      ?? (meta === undefined ? this.creatingReviewOf(sessionId) : undefined)
    return found ? structuredClone(found) : undefined
  }

  private creatingReviewOf(sessionId: string): SessionReviewMembership | undefined {
    const creating = this.creatingTask.getStore()
    return creating?.pendingHarnessId && !this.routes.has(sessionId) ? creating.reviewOf : undefined
  }

  /** Agent Chat Room backing session membership, known synchronously from creation and retroactively via the room store. */
  roomOf(sessionId: string): AgentRoomMembership | undefined {
    const meta = this.meta.get(sessionId)
    const found =
      this.roomMembers.get(sessionId)
      ?? meta?.roomOf
      ?? this.options.roomOf?.(sessionId)
      ?? (meta === undefined ? this.creatingRoomOf(sessionId) : undefined)
    return found ? structuredClone(found) : undefined
  }

  private creatingRoomOf(sessionId: string): AgentRoomMembership | undefined {
    const creating = this.creatingTask.getStore()
    return creating?.pendingHarnessId && !this.routes.has(sessionId) ? creating.roomOf : undefined
  }

  /** An assistant's or a group's session; available even when the driver cannot list its tasks. */
  personalOf(sessionId: string): TaskSummary['personal'] {
    return this.personalOwners.get(sessionId) ?? this.meta.get(sessionId)?.personal
  }

  private rememberPersonal(sessionId: string, owner: NonNullable<TaskSummary['personal']>): void {
    if (!/^asst_[a-f0-9-]{36}$/u.test(owner.assistantId) || (owner.groupId !== undefined && !/^grp_[a-f0-9-]{36}$/u.test(owner.groupId)))
      throw new AppError(502, 'personal-owner-invalid', '执行端返回了无效的会话归属。')
    const current = this.personalOf(sessionId)
    if (current && (current.assistantId !== owner.assistantId || current.groupId !== owner.groupId))
      throw new AppError(409, 'personal-owner-changed', '会话归属已改变。')
    this.personalOwners.set(sessionId, structuredClone(owner))
  }
  /** Mark private before awaiting storage; a failed write never reclassifies a real session as ordinary. */
  private async recordPersonal(sessionId: string, owner: NonNullable<TaskSummary['personal']>): Promise<void> {
    this.rememberPersonal(sessionId, owner)
    const persisted = this.meta.get(sessionId)?.personal
    if (persisted && persisted.assistantId === owner.assistantId && persisted.groupId === owner.groupId) return
    await this.meta.update(sessionId, current => ({ ...current, personal: structuredClone(owner) }))
  }

  projectCoordinatorOf(sessionId: string): ProjectCoordinatorMembership | undefined {
    const member = this.projectMembers.get(sessionId) ?? this.meta.get(sessionId)?.projectCoordinatorOf
    return member && { ...member }
  }

  /** Whether reading the session takes the agent data scope, without asking the driver. */
  agentPrivate(sessionId: string): boolean {
    const meta = this.meta.get(sessionId)
    return (
      this.briefSessions.has(sessionId)
      || !!meta?.agentPrivate
      || !!meta?.projectCoordinatorOf
      || this.projectMembers.has(sessionId)
      // Brought in from outside Latch's authority: it may hold anything the person ever pasted there.
      || !!meta?.imported
      || !!meta?.automationId
      // A conversation with 通用 in 我的 Agent is private whatever 通用 held when it started.
      || !!meta?.generalChat
      || this.agentOf(sessionId) !== undefined
      || this.personalOf(sessionId) !== undefined
    )
  }
  /** Mark private before awaiting storage; a failed write never reclassifies a real session as ordinary. */
  private async recordPrivate(sessionId: string): Promise<void> {
    const withdrawReport = this.meta.get(sessionId)?.extensionReportSource && !this.agentPrivate(sessionId)
    this.briefSessions.add(sessionId)
    if (withdrawReport) this.emit(sessionId)
    if (!this.meta.get(sessionId)?.agentPrivate) await this.meta.update(sessionId, current => ({ ...current, agentPrivate: true as const }))
  }
  /** The schedule a session is a run of, once its record is written. */
  automationOf(sessionId: string): string | undefined {
    return this.meta.get(sessionId)?.automationId
  }
  /** The GitHub event that started the session, once its record is written. */
  wakeOf(sessionId: string): StoredWake | undefined {
    return this.meta.get(sessionId)?.wake
  }

  /** A fork or a scheduled run cannot be the chat opened by a first mention. */
  mayHaveStartedAgentChat(sessionId: string): boolean {
    const meta = this.meta.get(sessionId)
    return !meta?.automationId && !meta?.forkOf
  }
  /**
   * Whether the session runs with nobody watching: an automation's run (我的 Agent's schedules are automations), also
   * while it is still being created, before its record is written.
   */
  unattended(sessionId: string): boolean {
    return (
      this.automationOf(sessionId) !== undefined
      || this.creatingTask.getStore()?.automation === true
      || (this.unattendedTurns.get(sessionId) ?? 0) > 0
    )
  }
  /**
   * A turn nobody pressed is on its way in a session that is not unattended itself (an Agent's chat given its code
   * result): until the release, the session counts as unattended for every check that asks. Held from before the send.
   */
  holdUnattended(sessionId: string): () => void {
    this.unattendedTurns.set(sessionId, (this.unattendedTurns.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const left = (this.unattendedTurns.get(sessionId) ?? 1) - 1
      if (left > 0) this.unattendedTurns.set(sessionId, left)
      else this.unattendedTurns.delete(sessionId)
    }
  }
  /** Whether the session was started with `proposals` in its context. */
  proposalsOf(sessionId: string): boolean {
    return this.proposalSessions.has(sessionId) || this.meta.get(sessionId)?.proposals === true
  }
  /** Whether the session was started with the board's proposal tools (`CreateTaskInput.workProposals`). */
  workProposalsOf(sessionId: string): boolean {
    return this.workProposalSessions.has(sessionId) || this.meta.get(sessionId)?.workProposals === true
  }
  /** Only a Host-recorded authoring session can offer an executable plugin draft for review. */
  pluginCreationOf(sessionId: string): string | undefined {
    return this.meta.get(sessionId)?.pluginCreation
  }

  /** The Host knows this session contains outside content, including when its driver cannot persist the mark itself. */
  outsideStartOf(sessionId: string): boolean {
    const meta = this.meta.get(sessionId)
    // A session brought in from a CLI's own record holds whatever was ever in it.
    return this.outsideStarts.has(sessionId) || meta?.outsideStart === true || meta?.imported !== undefined
  }
  /** Older topics and topics where another writer has spoken stay readable but stop accepting external turns. */
  pluginContextOf(sessionId: string): boolean {
    return this.meta.get(sessionId)?.pluginContext === 'external'
  }

  private closePluginContext(sessionId: string): Promise<void> | undefined {
    const existing = this.meta.get(sessionId)
    // A driver can announce a new session before createTask has committed its ownership.
    if (existing ? existing.pluginContext !== 'external' : !this.pendingPluginStarts) return
    return this.meta.update(sessionId, current =>
      current.pluginContext === 'external' || !Object.keys(current).length ? { ...current, pluginContext: 'closed' } : current,
    )
  }

  /** Started by a plugin page: it proposes nothing to the board. */
  pageOriginOf(sessionId: string): boolean {
    const meta = this.meta.get(sessionId)
    if (meta?.origin !== undefined) return true
    return meta === undefined && this.creatingTask.getStore()?.pageOrigin === true && !this.routes.has(sessionId)
  }

  /**
   * Whether `sessionId` is an interactive `agent`-mode session eligible to lease `read_conversation_reference`
   * (excludes `chat` mode, archived, legacy `personal`, plugin-page `origin`, unattended/scheduled runs,
   * cross-agent `reviewOf` children, Agent Chat Room `roomOf`, and `projectCoordinatorOf` backing sessions),
   * including before creation commits.
   */
  admitsConversationReference(sessionId: string): boolean {
    const meta = this.meta.get(sessionId)
    if (
      meta?.archived
      || meta?.personal
      || meta?.origin
      || meta?.automationId
      || meta?.reviewOf
      || meta?.roomOf
      || meta?.projectCoordinatorOf
      || this.personalOwners.has(sessionId)
      || this.reviewMembers.has(sessionId)
      || this.roomMembers.has(sessionId)
      || this.projectMembers.has(sessionId)
      || (this.unattendedTurns.get(sessionId) ?? 0) > 0
      || this.options.reviewOf?.(sessionId) !== undefined
      || this.options.roomOf?.(sessionId) !== undefined
    )
      return false
    if (meta === undefined && !this.routes.has(sessionId)) {
      const creating = this.creatingTask.getStore()
      if (
        creating
        && (creating.chatOnly
          || creating.automation
          || creating.pageOrigin
          || creating.reviewOf
          || creating.roomOf
          || creating.projectCoordinatorOf)
      )
        return false
    }
    return true
  }
  /** A conversation with 通用 in 我的 Agent; known before its record is written. */
  generalChatOf(sessionId: string): boolean {
    return this.generalChats.has(sessionId) || this.meta.get(sessionId)?.generalChat === true
  }
  /** Whether any session here is such a conversation: evidence that a 通用 an earlier version wrote was used. */
  hasGeneralChat(): boolean {
    return this.generalChats.size > 0 || this.meta.hasGeneralChat()
  }
  /** The session's agent, which makes its contents private; available even when the driver cannot list its tasks. */
  agentOf(sessionId: string): TaskSummary['agent'] {
    return this.agentOwners.get(sessionId) ?? this.meta.get(sessionId)?.agent
  }

  /** The Host's owner in an async task creation, even if its first model request runs before the driver returns the ID. */
  startingAgentId(): string | undefined {
    return this.creatingTask.getStore()?.agentId
  }
  private rememberAgent(sessionId: string, owner: NonNullable<TaskSummary['agent']>): void {
    if (!/^agt_[a-f0-9-]{36}$/u.test(owner.customAgentId)) throw new AppError(502, 'agent-owner-invalid', '执行端返回了无效的 Agent 归属。')
    const current = this.agentOf(sessionId)
    if (current && current.customAgentId !== owner.customAgentId) throw new AppError(409, 'agent-owner-changed', '会话的 Agent 已改变。')
    this.agentOwners.set(sessionId, structuredClone(owner))
  }
  /** Mark private before awaiting storage; a failed write never reclassifies a real session as ordinary. */
  async recordAgent(sessionId: string, owner: NonNullable<TaskSummary['agent']>): Promise<void> {
    this.rememberAgent(sessionId, owner)
    if (this.meta.get(sessionId)?.agent?.customAgentId === owner.customAgentId) return
    await this.meta.update(sessionId, current => ({ ...current, agent: structuredClone(owner) }))
  }

  /** The record a harness's external session IDs belong to (`Bridge.historyStore`). */
  historyStoreOf(harnessId: string): string | undefined {
    try {
      return this.member(harnessId)?.bridge.historyStore?.()
    } catch {
      return undefined
    }
  }

  /** Whether a session of this harness can wait for its first message with a seed (`CreateTaskInput.seed`). */
  acceptsSeed(harnessId: string): boolean {
    return this.entries.get(harnessId)?.driver.seededStart === true
  }

  /** Whether a team's lead session on this harness can be recorded idle with its first message (`CreateTaskInput.teamLeadWait`). */
  acceptsTeamLeadWait(harnessId: string): boolean {
    return this.entries.get(harnessId)?.driver.teamLeadWait === true
  }

  importedSessions(): ReadonlyMap<string, ImportedMeta> {
    return this.imports
  }

  private rememberImport(id: string, record: ImportedMeta): void {
    this.imports.set(id, record)
    if (!record.fromTaskId) return
    // Older Hosts could rebuild a session more than once.
    const targets = this.rebuilds.get(record.fromTaskId) ?? new Set<string>()
    targets.add(id)
    this.rebuilds.set(record.fromTaskId, targets)
  }

  private dropImport(id: string): void {
    const source = this.imports.get(id)?.fromTaskId
    this.imports.delete(id)
    if (!source) return
    const targets = this.rebuilds.get(source)
    targets?.delete(id)
    if (!targets?.size) this.rebuilds.delete(source)
  }

  /** The original must not take new input while we copy its context, or while the copy exists. */
  assertNotRebuilt(sessionId: string): void {
    if (this.rebuilding.has(sessionId)) throw new AppError(409, 'task-running', '这个会话正在按文字重建，请稍后再试。')
    if (this.rebuilds.has(sessionId)) throw new AppError(409, 'session-read-only', '已按文字重建为新会话，这个会话只能查看。')
  }

  async rebuildImported<T>(sessionId: string, rebuild: () => Promise<T>): Promise<T> {
    const taskId = this.rebuilds.get(sessionId)?.values().next().value
    if (taskId) throw new AppError(409, 'history-already-imported', '这个会话已经重建过了。', { taskId })
    this.assertNotRebuilt(sessionId)
    this.rebuilding.add(sessionId)
    try {
      return await rebuild()
    } finally {
      this.rebuilding.delete(sessionId)
    }
  }

  /** Marks a session as brought in, which makes it private; written before the session exists when its ID is known. */
  async recordImported(sessionId: string, imported: ImportedMeta, workspaceId?: string): Promise<void> {
    await this.meta.update(sessionId, current => ({
      ...current,
      imported: structuredClone(imported),
      ...(workspaceId ? { workspaceId } : {}),
    }))
  }

  /** Undoes `recordImported` for a session that was not created after all. */
  async forgetImported(sessionId: string): Promise<void> {
    if (this.imports.has(sessionId) || !this.meta.get(sessionId)?.imported) return
    await this.meta.update(sessionId, () => undefined)
  }

  /** The drivers that may bring in their own earlier sessions, with their bridges when started. */
  historyDrivers(): Array<{ id: string; label: string; ready: boolean; bridge?: Bridge }> {
    return [...this.entries.values()]
      .filter(entry => entry.driver.historyImport === true && !entry.detaching)
      .map(entry => {
        const info = this.describe(entry)
        return {
          id: entry.driver.id,
          label: info.capabilities.display.label,
          ready: !!entry.bridge && !entry.starting && info.status === 'ready',
          ...(entry.bridge ? { bridge: entry.bridge } : {}),
        }
      })
  }

  /** The native sessions Latch started in the stores that can contain the prospective import. */
  agentSessionIds(include?: (harnessId: string) => boolean): string[] {
    const ids = new Set<string>()
    for (const member of this.members()) {
      if (include && !include(member.driver.id)) continue
      try {
        for (const id of member.bridge.agentSessionIds?.() ?? []) ids.add(id)
      } catch (error) {
        this.log(`Harness ${member.driver.id} 无法列出它的会话：${message(error)}`)
      }
    }
    return [...ids]
  }

  /** Records a session bound to an earlier session of the harness `harnessId`, under the ID the Host chose. */
  async adoptExternal(
    harnessId: string,
    input: ExternalSessionAdopt,
  ): Promise<{ sessionId: string; messageCount: number; droppedBefore: number; launchHash: string }> {
    const member = this.member(harnessId)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${harnessId} 当前不可用`)
    const result = await this.accept(member, bridge => {
      if (!bridge.adoptExternalSession) throw new AppError(409, 'history-not-supported', `${member.driver.name} 不能接入已有会话。`)
      return bridge.adoptExternalSession(input)
    })
    if (result.sessionId !== input.sessionId || !this.claim(harnessId, result.sessionId))
      throw new AppError(502, 'session-id-collision', `Harness ${harnessId} 返回的会话标识已属于另一个 Harness`)
    const imported = this.meta.get(result.sessionId)?.imported
    if (imported) this.rememberImport(result.sessionId, imported)
    this.emit(result.sessionId)
    return result
  }

  /** The worktrees the Host made for sessions, from the session metadata (covers both single and bundle slots). */
  worktrees(): Array<{
    sessionId: string
    path: string
    workspaceId?: string
    folderId?: string
    folderName?: string
    bundleId?: string
    removed?: true
    sharedFrom?: string
  }> {
    return this.meta.worktrees()
  }

  /** The worktree the Host made for this session, from its own records; never from the driver. */
  worktreeOf(sessionId: string): { path: string; branch: string; unfiltered?: number; removed?: true; sharedFrom?: string } | undefined {
    const worktree = this.meta.get(sessionId)?.worktree
    return (
      worktree && {
        path: worktree.path,
        branch: worktree.branch,
        ...(worktree.unfiltered ? { unfiltered: worktree.unfiltered } : {}),
        ...(worktree.removed ? { removed: true as const } : {}),
        ...(worktree.sharedFrom ? { sharedFrom: worktree.sharedFrom } : {}),
      }
    )
  }

  /** All worktree slots belonging to a session (multi-repo bundle or legacy single worktree normalized to 1 slot). */
  worktreesOf(sessionId: string): StoredWorktreeSlot[] {
    const meta = this.meta.get(sessionId)
    if (!meta) return []
    if (meta.worktrees?.length) return meta.worktrees.map(slot => ({ ...slot }))
    if (meta.worktree) {
      return [
        {
          folderId: 'default',
          folderName: meta.worktree.path.split('/').pop() || 'worktree',
          path: meta.worktree.path,
          branch: meta.worktree.branch,
          ...(meta.worktree.unfiltered ? { unfiltered: meta.worktree.unfiltered } : {}),
          ...(meta.worktree.removed ? { removed: true as const } : {}),
          ...(meta.worktree.sharedFrom ? { sharedFrom: meta.worktree.sharedFrom } : {}),
        },
      ]
    }
    return []
  }

  /**
   * What the Host's own records say about a session, whether or not its Harness lists it now: undefined once its
   * metadata is gone (the session was deleted). `private`: personal, of 我的 Agent, or with private context.
   */
  sessionRecord(sessionId: string): { archived: boolean; private: boolean } | undefined {
    const meta = this.meta.get(sessionId)
    if (!meta) return undefined
    return {
      archived: meta.archived === true,
      private: meta.personal !== undefined || meta.agent !== undefined || meta.agentPrivate === true || this.agentPrivate(sessionId),
    }
  }

  /**
   * Marks a session's worktree (or a specific slot `folderId` within a multi-repo bundle) as removed, along with any
   * session sharing it. When all slots are removed (or no `folderId` is given), legacy `worktree.removed` is set too.
   */
  async worktreeRemoved(sessionId: string, folderId?: string, options?: { quiet?: boolean }): Promise<string[]> {
    const affected = [
      ...new Set([
        sessionId,
        ...this.meta
          .worktrees()
          .filter(entry => !entry.removed && entry.sharedFrom === sessionId)
          .map(entry => entry.sessionId),
      ]),
    ]
    for (const id of affected) {
      await this.meta.update(id, current => {
        if (!current.worktree && !current.worktrees?.length) return current
        const nextSlots = current.worktrees?.map(slot =>
          folderId === undefined || slot.folderId === folderId ? { ...slot, removed: true as const } : slot,
        )
        const firstActive = nextSlots?.find(slot => !slot.removed)
        const allRemoved = nextSlots ? firstActive === undefined : true
        const nextWorktree = !current.worktree
          ? undefined
          : folderId === undefined || allRemoved
            ? { ...current.worktree, removed: true as const }
            : firstActive
                && current.worktree.path !== firstActive.path
                && nextSlots?.some(slot => slot.folderId === folderId && slot.path === current.worktree!.path && slot.removed)
              ? {
                  path: firstActive.path,
                  branch: firstActive.branch,
                  ...(firstActive.unfiltered !== undefined ? { unfiltered: firstActive.unfiltered } : {}),
                  ...(firstActive.sharedFrom ? { sharedFrom: firstActive.sharedFrom } : {}),
                }
              : current.worktree
        return {
          ...current,
          ...(nextWorktree ? { worktree: nextWorktree } : {}),
          ...(nextSlots ? { worktrees: nextSlots } : {}),
        }
      })
      if (!options?.quiet) this.emit(id)
    }
    return affected
  }

  /** The person's markers on the session's latest marked settlement (`attend`). */
  attendedOf(sessionId: string): BoardAttended | undefined {
    const attended = this.meta.get(sessionId)?.attended
    return attended && { ...attended }
  }

  /** The pull request 交付 bound to the session (optionally for a specific `folderId` in a multi-folder session). */
  prOf(sessionId: string, folderId?: string): GitPrBinding | undefined {
    const meta = this.meta.get(sessionId)
    if (!meta) return undefined
    if (folderId && meta.prs?.[folderId]) return { ...meta.prs[folderId]! }
    const pr = meta.pr
    if (!pr) return undefined
    if (!folderId) return { ...pr }
    const primaryFolderId = meta.worktrees?.[0]?.folderId
    return !primaryFolderId || primaryFolderId === folderId ? { ...pr } : undefined
  }

  /** All pull requests bound to a session by folderId. */
  prsOf(sessionId: string): Record<string, GitPrBinding> {
    const meta = this.meta.get(sessionId)
    if (!meta) return {}
    const out: Record<string, GitPrBinding> = {}
    if (meta.prs) {
      for (const [k, v] of Object.entries(meta.prs)) out[k] = { ...v }
    }
    if (meta.pr) {
      const primaryKey = meta.worktrees?.[0]?.folderId ?? 'default'
      out[primaryKey] ??= { ...meta.pr }
    }
    return out
  }

  followedPrs(): string[] {
    return this.meta.followedPrs()
  }
  prFollow(sessionId: string): StoredPrFollow | undefined {
    return this.meta.get(sessionId)?.prFollow
  }
  async changePrFollow(
    sessionId: string,
    update: (value: StoredPrFollow | undefined, pr: GitPrBinding | undefined) => StoredPrFollow | undefined,
  ): Promise<void> {
    await this.meta.update(sessionId, current => {
      const value = update(current.prFollow, current.archived ? undefined : current.pr)
      if (!value) return current
      return { ...current, prFollow: value }
    })
  }

  /** Settles when the session metadata holds it; only a session the Host knows. */
  async bindPr(sessionId: string, pr: GitPrBinding, folderId?: string): Promise<void> {
    await this.route(sessionId)
    await this.meta.update(sessionId, current => {
      const primaryFolderId = current.worktrees?.[0]?.folderId
      const isPrimary = !folderId || !primaryFolderId || folderId === primaryFolderId
      const next: StoredMeta = {
        ...current,
        ...(isPrimary ? { pr: { ...pr } } : {}),
        ...(folderId ? { prs: { ...(current.prs ?? {}), [folderId]: { ...pr } } } : {}),
      }
      if (isPrimary && current.pr?.url !== pr.url) delete next.prFollow
      return next
    })
  }

  async unbindPr(sessionId: string, folderId?: string): Promise<void> {
    await this.meta.update(sessionId, current => {
      const next = { ...current }
      const primaryFolderId = current.worktrees?.[0]?.folderId
      const isPrimary = !folderId || !primaryFolderId || folderId === primaryFolderId
      if (isPrimary) {
        delete next.pr
        delete next.prFollow
      }
      if (folderId && next.prs) {
        const rest = { ...next.prs }
        delete rest[folderId]
        if (Object.keys(rest).length) next.prs = rest
        else delete next.prs
      } else if (!folderId) {
        delete next.prs
      }
      return next
    })
  }

  /** The names of the folders the Host made for sessions, from the session metadata. */
  sessionFolders(): string[] {
    return this.meta.sessionFolders()
  }

  /** The Host-allocated relative folder name, never a path supplied by a driver. */
  sessionFolderOf(sessionId: string): string | undefined {
    return this.meta.get(sessionId)?.sessionFolder
  }

  /** The plugin page that started the session, from the Host's own records. */
  originOf(sessionId: string): PageOrigin | undefined {
    const origin = this.meta.get(sessionId)?.origin
    return origin && { ...origin }
  }
  findOrigin(app: string, requestId: string, install: string): string | undefined {
    return this.meta.findOrigin(app, requestId, install)
  }
  /** Sessions whose permissions a person changed in this run, for a page start recorded after the change. */
  private readonly touched = new Set<string>()
  /** A person is changing the permission mode of a page's session: the page may no longer drive it. */
  async markOriginChanged(sessionId: string): Promise<void> {
    // A session a page is still starting has no origin yet: the mark waits for `recordOrigin`.
    this.touched.delete(sessionId)
    this.touched.add(sessionId)
    for (const id of this.touched) {
      if (this.touched.size <= 10_000) break
      this.touched.delete(id)
    }
    if (!this.meta.get(sessionId)?.origin || this.meta.get(sessionId)?.origin?.changed) return
    await this.meta.update(sessionId, current => (current.origin ? { ...current, origin: { ...current.origin, changed: true } } : current))
  }
  /** Marks a session as a page's; a session already marked for another page or request is refused. */
  async recordOrigin(sessionId: string, origin: PageOrigin, title?: string): Promise<void> {
    await this.meta.update(sessionId, current => {
      if (
        current.origin
        && (current.origin.app !== origin.app || current.origin.requestId !== origin.requestId || current.origin.install !== origin.install)
      )
        throw new AppError(409, 'request-conflict', '这个会话已属于另一个请求。')
      const recorded = current.origin ?? { ...origin, ...(this.touched.has(sessionId) ? { changed: true as const } : {}) }
      return { ...current, origin: recorded, ...(title && !current.title ? { title: title.slice(0, 120) } : {}) }
    })
    this.emit(sessionId)
  }

  /** Preserve a legacy session's uniquely identified project before its primary folder changes. */
  async recordWorkspace(sessionId: string, workspaceId: string): Promise<void> {
    await this.route(sessionId)
    await this.meta.update(sessionId, current => (current.workspaceId === undefined ? { ...current, workspaceId } : current))
  }

  /** Registers what a message must carry to the engine, read just before each prompt is sent. */
  notePrompts(note: PromptNote, boundMs = PROMPT_NOTE_MS): void {
    this.promptNote = note
    this.promptNoteMs = boundMs
  }

  /** The note in the message's own text: a plugin's driver delivers it too, and the conversation shows what was sent. */
  private async withNote(read: PromptNote, sessionId: string, prompt: string, requestId: string): Promise<string> {
    // A command must stay the first thing in its message, and text ahead of it would turn it into a plain message.
    if (prompt.length > PROMPT_NOTE_ROOM || SLASH_COMMAND.test(prompt) || this.notelessPrompts.has(requestId)) return prompt
    const abandon = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const overdue = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        abandon.abort()
        this.notelessPrompts.add(requestId)
        if (this.notelessPrompts.size > NOTELESS_PROMPTS) this.notelessPrompts.delete(this.notelessPrompts.values().next().value!)
        this.log(`会话 ${sessionId} 的撤销说明读取超时，留给下一条消息`)
        resolve(undefined)
      }, this.promptNoteMs)
    })
    const reading = read(sessionId, requestId, abandon.signal).catch((error: unknown) => {
      this.log(`会话 ${sessionId} 的撤销说明读取失败：${message(error)}`)
      return undefined
    })
    const note = await Promise.race([reading, overdue]).finally(() => clearTimeout(timer))
    return note ? `${note}\n\n${prompt}` : prompt
  }

  async prompt(
    sessionId: string,
    prompt: string,
    requestId: string,
    options?: PromptOptions,
    authorizeMention?: () => void,
    origin?: 'plugin',
  ): Promise<void> {
    const member = await this.route(sessionId)
    if (options?.outsideContent) this.options.outsideContent?.(sessionId, 'prompt')
    if (options?.outsideContent && !member.bridge.markOutsideContent) {
      if (member.trust.kind !== 'plugin' || !options.authorizeConsultation || options.consultation || !this.agentOf(sessionId))
        throw new AppError(503, 'post-unmarked', '这个 Harness 不能把这次发送标为外部内容，没有发出。')
      // The person granted this plugin its own permissions. Pin the outside provenance on the Host before handing it
      // the question, including in a chat the person originally started. Future proposals and forks inherit the mark.
      options.authorizeConsultation()
      if (!this.meta.get(sessionId)?.outsideStart) await this.meta.update(sessionId, current => ({ ...current, outsideStart: true }))
    }
    // Before the turn is accepted, so the session is never readable as ordinary while the context is on its way.
    if (options?.agentContext && !options.agentContext.agent) await this.recordPrivate(sessionId)
    // Not a step of its own without a watched run: `accept` follows the route directly.
    if (this.options.lifecycle?.watchedRun(sessionId)) await this.readRunNow(member.bridge, sessionId)
    // As above: without a note to read, `accept` follows the route directly.
    const text = this.promptNote ? await this.withNote(this.promptNote, sessionId, prompt, requestId) : prompt
    const closingContext = origin === 'plugin' ? undefined : this.closePluginContext(sessionId)
    if (closingContext) await closingContext
    try {
      await this.accept(member, bridge => {
        const submit = () =>
          withHarnessPromptSource({ method: 'prompt', sessionId, requestId, text: prompt }, () => {
            this.assertNotRebuilt(sessionId)
            this.options.assertAgentWorksHere?.(this.agentOf(sessionId)?.customAgentId)
            const authorize = authorizeMention ?? options?.authorizeConsultation
            authorize?.()
            if (origin === 'plugin' && !this.pluginContextOf(sessionId))
              throw new AppError(409, 'plugin-topic-context-changed', '这个话题已有其他输入，来信需要进入新的外部话题。')
            this.options.onSessionActive?.(sessionId)
            const { waitingTask } = this.options
            const sent =
              waitingTask && (this.agentOf(sessionId) || this.generalChatOf(sessionId))
                ? { ...options, waitingTask: (task: string) => waitingTask(sessionId, task) }
                : options
            return sent ? bridge.prompt(sessionId, text, requestId, sent) : bridge.prompt(sessionId, text, requestId)
          })
        return this.options.withNextPrompt ? this.options.withNextPrompt(sessionId, requestId, submit) : submit()
      })
    } finally {
      if (options?.freshContext) await this.dropSeedPrefix(member, sessionId)
    }
  }

  /**
   * A text rebuild whose first message started a new context sent no seed: its first message has no prefix to fold. Kept
   * while a user message before the new context carries it.
   */
  private async dropSeedPrefix(member: Member, sessionId: string): Promise<void> {
    if (!this.meta.get(sessionId)?.imported?.prefixLength) return
    try {
      const detail = await member.bridge.detail(sessionId)
      const first = detail.messages.find(message => message.role === 'user')
      // Cleared without a message yet (the turn was refused after the clear): the seed is gone all the same.
      if (first ? !first.freshContext : !detail.contextCleared) return
      await this.meta.update(sessionId, current => {
        if (!current.imported) return current
        const { prefixLength: _prefix, truncated: _truncated, ...imported } = current.imported
        return { ...current, imported }
      })
      this.emit(sessionId)
    } catch (error) {
      this.log(`会话 ${sessionId} 的接入记录未能更新：${message(error)}`)
    }
  }

  supportsQueuedSteer(sessionId: string, withAttachments: boolean): boolean {
    const bridge = this.owner(sessionId)?.bridge
    return typeof (withAttachments ? bridge?.steerWithAttachments : bridge?.steerQueued) === 'function'
  }

  /** Refuses input its Harness would never take, before it is queued. */
  async checkPrompt(sessionId: string, prompt: string): Promise<void> {
    await (await this.route(sessionId)).bridge.checkPrompt?.(sessionId, prompt)
  }

  /** Adds input to the running turn. A queued item can target only the run the person saw. */
  async steer(
    sessionId: string,
    prompt: string,
    requestId: string,
    options?: QueuedSteerOptions | SteerOptions,
    attachments?: AttachmentRef[],
  ): Promise<SteerOutcome> {
    const member = await this.route(sessionId)
    const bridge = member.bridge
    const queued = options && 'runId' in options ? options : undefined
    const send = attachments?.length
      ? bridge.steerWithAttachments?.bind(bridge, sessionId, prompt, requestId, attachments, options)
      : queued
        ? bridge.steerQueued?.bind(bridge, sessionId, prompt, requestId, queued)
        : bridge.steer?.bind(bridge, sessionId, prompt, requestId, options)
    if (!send) return 'prompt-required'
    const closingContext = this.closePluginContext(sessionId)
    if (closingContext) await closingContext
    const outcome = await this.accept(member, () =>
      withHarnessPromptSource({ method: 'steer', sessionId, requestId, text: prompt }, () => {
        this.assertNotRebuilt(sessionId)
        this.options.assertAgentWorksHere?.(this.agentOf(sessionId)?.customAgentId)
        return send()
      }),
    )
    if (outcome !== 'injected' && outcome !== 'prompt-required')
      throw new AppError(409, 'steer-unknown', 'Harness 未确认追加结果，请核对会话记录。')
    return outcome
  }

  async cancel(sessionId: string, options?: CancelOptions): Promise<boolean | void> {
    const member = await this.route(sessionId)
    const cancelling = options ? member.bridge.cancel(sessionId, options) : member.bridge.cancel(sessionId)
    this.options.lifecycle?.cancelRequested(sessionId, options?.runId)
    const cancelled = await cancelling
    await this.readRunNow(member.bridge, sessionId)
    return cancelled
  }

  /** Stops one subagent of the session's turn; see `Bridge.cancelSubagent`. */
  async cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
    const member = await this.route(sessionId)
    if (!member.bridge.cancelSubagent) return false
    return member.bridge.cancelSubagent(sessionId, subagentId)
  }

  /** Stops one piece of the session's background work; see `Bridge.stopBackground`. */
  async stopBackground(sessionId: string, workId: string): Promise<boolean> {
    const { bridge } = await this.route(sessionId)
    return bridge.stopBackground ? bridge.stopBackground(sessionId, workId) : false
  }

  /** See `Bridge.moveToBackground`. */
  async moveToBackground(sessionId: string, messageId: string): Promise<boolean> {
    const { bridge } = await this.route(sessionId)
    return bridge.moveToBackground ? bridge.moveToBackground(sessionId, messageId) : false
  }

  async markOutsideContent(sessionId: string, origin?: MessageOrigin): Promise<void> {
    this.options.outsideContent?.(sessionId, 'mark')
    const { bridge } = await this.route(sessionId)
    if (!bridge.markOutsideContent) throw new AppError(503, 'mcp-prompt-unmarked', '该 Harness 无法保存外部内容的来源')
    await bridge.markOutsideContent(sessionId, origin)
  }

  /**
   * Whether the session's agent can be given the team tools: started with the board's channel, by a driver that reads
   * a team's roster again when told (`Bridge.teamChanged`).
   */
  teamChannel(sessionId: string): boolean {
    return this.workProposalsOf(sessionId) && typeof this.owner(sessionId)?.bridge?.teamChanged === 'function'
  }

  /** The team the session leads changed: its driver reads the roster again. Never fails the caller. */
  async teamChanged(sessionId: string): Promise<void> {
    const bridge = this.owner(sessionId)?.bridge
    if (!bridge?.teamChanged || !this.workProposalsOf(sessionId)) return
    await bridge
      .teamChanged(sessionId)
      .catch(error => this.log(`团队名单没有交给会话 ${sessionId}：${error instanceof Error ? error.message : String(error)}`))
  }

  async releaseIdle(sessionId: string): Promise<void> {
    try {
      await this.owner(sessionId)?.bridge?.releaseIdle?.(sessionId)
    } catch {
      // Retirement is already durable. Normal process cleanup remains active.
      this.log('未能立即释放旧对话的空闲进程。')
    }
  }

  /** Returns the permanent stop code when a session can no longer accept input, or undefined when it remains usable. */
  async sessionStopReason(sessionId: string): Promise<string | undefined> {
    try {
      const { bridge } = await this.route(sessionId)
      if (bridge.sessionStopReason) return await bridge.sessionStopReason(sessionId)
      const head = bridge.taskHead ? await bridge.taskHead(sessionId) : await bridge.detail(sessionId)
      if (head.permission?.drift || head.summary.permissionDrift) return 'permission-drift'
      return undefined
    } catch {
      return undefined
    }
  }

  /** Whether the session's Harness has a process to start ahead of a turn. */
  canWarm(sessionId: string): boolean {
    return typeof this.owner(sessionId)?.bridge?.warm === 'function'
  }

  /** Starts a settled session's process ahead of its next turn (`Bridge.warm`); false when its driver has none or declined. */
  async warm(sessionId: string): Promise<boolean> {
    const { bridge } = await this.route(sessionId)
    if (!bridge.warm) return false
    return bridge.warm(sessionId).catch(() => false)
  }

  /** 「继续等」: asks later about this run's silence; nothing else about the run changes. */
  async keepWaiting(sessionId: string, input: { runId: string; thresholdMs: number }): Promise<KeepWaitingResult> {
    const member = await this.route(sessionId)
    const run = await this.liveRun(member, sessionId)
    const result = this.silence.keepWaiting(run, input.thresholdMs, input.runId)
    if (result.outcome === 'extended') this.emit(sessionId)
    return result
  }

  /** Asks a run's own driver to cancel it, without waiting for the run to settle. */
  cancelRun(harnessId: string, sessionId: string, runId: string, reason?: CancelOptions['reason']): void {
    const effective = reason ?? (this.options.lifecycle?.stopping ? 'host-stopping' : undefined)
    void this.member(harnessId)
      ?.bridge.cancel(sessionId, { runId, ...(effective ? { reason: effective } : {}) })
      .catch(error => this.log(`会话 ${sessionId} 的运行未能取消：${message(error)}`))
  }

  approvals(): Approval[] {
    const all: Approval[] = []
    for (const [member, approvals] of this.listApprovals()) {
      for (const approval of approvals) if (this.claim(member.driver.id, approval.sessionId)) all.push(approval)
    }
    return all
  }

  /** A pending approval by ID, including one a driver reports only in its session detail. */
  async findApproval(approvalId: string): Promise<{ approval: Approval; harnessId: string } | undefined> {
    for (const [member, approvals] of this.listApprovals()) {
      const found = approvals.find(approval => approval.id === approvalId)
      if (found && this.claim(member.driver.id, found.sessionId)) return { approval: found, harnessId: member.driver.id }
    }
    const owner = this.detailApprovals.get(approvalId)
    const member = owner ? this.member(owner) : undefined
    if (!member) return undefined
    for (const task of await member.bridge.listTasks()) {
      if (task.status !== 'waiting-approval' || this.routes.get(task.id) !== member.driver.id) continue
      const found = (await member.bridge.detail(task.id)).approvals.find(approval => approval.id === approvalId)
      if (found) return { approval: found, harnessId: member.driver.id }
    }
    return undefined
  }

  async decide(approvalId: string, decision: 'allow' | 'reject', options?: DecideOptions): Promise<boolean> {
    const owners = this.listApprovals()
      .filter(([, approvals]) => approvals.some(approval => approval.id === approvalId))
      .map(([member]) => member)
    if (owners.length > 1) {
      // Refusing an ambiguous decision is the only choice that cannot approve the wrong operation.
      this.log(`审批标识 ${approvalId} 同时属于 ${owners.map(owner => owner.driver.id).join('、')}，已拒绝路由`)
      return false
    }
    const fallback = this.detailApprovals.get(approvalId)
    const member = owners[0] ?? (fallback ? this.member(fallback) : undefined)
    if (!member) return false
    const accepted = await (options ? member.bridge.decide(approvalId, decision, options) : member.bridge.decide(approvalId, decision))
    if (accepted) this.detailApprovals.delete(approvalId)
    return accepted
  }

  /** Something outside a session changed what the catalog says, such as a harness found too old: clients read it again. */
  changed(): void {
    if (!this.closing) this.emit()
  }

  subscribe(listener: (sessionId?: string) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Whether deleting this session can delete its original in its harness's own record too (`historyDelete`). */
  async deletesOriginal(sessionId: string): Promise<boolean> {
    const member = await this.route(sessionId)
    return member.driver.historyImport === true && member.driver.historyDelete === true
  }

  async remove(
    sessionId: string,
    options: { original?: boolean; beforeDelete?: () => Promise<void>; quiet?: boolean } = {},
  ): Promise<void> {
    const member = await this.route(sessionId)
    if (!member.bridge.remove) throw new AppError(409, 'delete-unsupported', `${member.driver.name} 不支持删除会话`)
    if (options.original && !(member.driver.historyImport && member.driver.historyDelete))
      throw new AppError(409, 'delete-original-unsupported', `${member.driver.name} 不能删除接入会话的原会话`)
    await this.readRunNow(member.bridge, sessionId)
    // Read before the driver and the metadata forget it.
    const projectId = await this.projectFor('sessionDeleted', member, sessionId)
    await this.options.beforeRemove?.(sessionId, this.agentPrivate(sessionId))
    // Finish the cleanup the person confirmed while the driver's output records are still available.
    await options.beforeDelete?.()
    let sessionQuiet: { suppressed: boolean } | undefined
    let driverQuiet: { count: number; suppressed: boolean; anySucceeded: boolean } | undefined
    let removed = false
    if (options.quiet) {
      sessionQuiet = { suppressed: false }
      this.quietRemovals.set(sessionId, sessionQuiet)
      driverQuiet = this.quietGlobalDrivers.get(member.driver.id)
      if (driverQuiet) driverQuiet.count += 1
      else {
        driverQuiet = { count: 1, suppressed: false, anySucceeded: false }
        this.quietGlobalDrivers.set(member.driver.id, driverQuiet)
      }
    }
    try {
      await member.bridge.remove(sessionId, options.original ? { original: true } : undefined)
      removed = true
      if (driverQuiet) driverQuiet.anySucceeded = true
    } finally {
      if (options.quiet) {
        if (this.quietRemovals.get(sessionId) === sessionQuiet) this.quietRemovals.delete(sessionId)
        if (!removed && sessionQuiet?.suppressed) {
          this.emit(sessionId)
          const current = this.entries.get(member.driver.id)
          if (current?.bridge) this.readRun(current.bridge, sessionId)
          this.silence.check()
        }
        if (driverQuiet) {
          driverQuiet.count -= 1
          if (driverQuiet.count <= 0) {
            this.quietGlobalDrivers.delete(member.driver.id)
            // Only flush a suppressed global notice when every concurrent quiet removal failed; if any succeeded,
            // its caller (`removeSessionRecords`) emits the single post-cleanup `refresh()`.
            if (!driverQuiet.anySucceeded && driverQuiet.suppressed) this.emit(undefined)
          }
        }
      }
    }
    this.routes.delete(sessionId)
    this.reviewMembers.delete(sessionId)
    this.roomMembers.delete(sessionId)
    this.projectMembers.delete(sessionId)
    this.dropImport(sessionId)
    // The session is already gone; a stale overlay entry is harmless, a reported failure would mislead.
    if (this.meta.has(sessionId)) await this.meta.remove(sessionId).catch(error => this.log(`会话设置清理失败：${message(error)}`))
    this.options.lifecycle?.sessionDeleted(sessionId, projectId)
  }

  async setConfig(sessionId: string, configId: string, value: string, options?: SetConfigOptions): Promise<void> {
    // A refusal before the driver has the change certainly did not apply.
    let handed = false
    try {
      const member = await this.route(sessionId)
      await this.accept(member, bridge => {
        options?.authorize?.()
        if (!bridge.setConfig) throw new AppError(501, 'not-supported', `${member.driver.name} 不支持修改会话选项`)
        handed = true
        return options ? bridge.setConfig(sessionId, configId, value, options) : bridge.setConfig(sessionId, configId, value)
      })
    } catch (error) {
      throw handed ? error : notSentConfig(error)
    }
  }

  /** What the agent itself reports of one option now; a driver that cannot read it reports nothing. */
  async readConfig(sessionId: string, configId: string, value: string): Promise<ConfigReading> {
    const member = await this.route(sessionId)
    return this.accept(member, bridge =>
      bridge.readConfig ? bridge.readConfig(sessionId, configId, value) : Promise.resolve<ConfigReading>({ kind: 'unread' }),
    )
  }

  /** Stops any idle ACP process holding `sessionId` and returns the CLI resume command for the built-in terminal. */
  async prepareTerminalResume(sessionId: string): Promise<{ command: string }> {
    const member = await this.route(sessionId)
    return this.accept(member, bridge => {
      if (!bridge.prepareTerminalResume) throw new AppError(409, 'terminal-resume-unsupported', `${member.driver.name} 不支持在终端中续开`)
      return bridge.prepareTerminalResume(sessionId)
    })
  }

  /**
   * Records a person's marker on one settlement of the session: a failed run opened, unknown results checked. A marker
   * on another settlement replaces it; on the same one the flags add up. The summary's `updatedAt` does not move.
   */
  async attend(sessionId: string, mark: BoardAttended): Promise<TaskSummary> {
    const member = await this.route(sessionId)
    await this.meta.update(sessionId, current => {
      const before = current.attended?.settle === mark.settle ? current.attended : undefined
      return {
        ...current,
        attended: {
          settle: mark.settle,
          ...(before?.opened || mark.opened ? { opened: true as const } : {}),
          ...(before?.checked || mark.checked ? { checked: true as const } : {}),
        },
      }
    })
    this.emit(sessionId)
    return this.requiredSummary(member, sessionId, 'detail')
  }

  /** Applies a Host-level title, pin, archive, tag or priority change and returns the updated summary. */
  async updateMeta(sessionId: string, patch: SessionMetaPatch): Promise<TaskSummary> {
    const member = await this.route(sessionId)
    let archived = false
    let moved = false
    await this.meta.update(sessionId, current => {
      const next = { ...current }
      if (patch.title === null) delete next.title
      else if (patch.title !== undefined) next.title = patch.title
      if (patch.pinned !== undefined) {
        if (patch.pinned) next.pinned = true
        else delete next.pinned
      }
      if (patch.archived !== undefined) {
        if (patch.archived) {
          next.archived = true
          delete next.prFollow
        } else delete next.archived
      }
      if (patch.tags !== undefined) {
        if (patch.tags?.length) next.tags = [...patch.tags]
        else delete next.tags
      }
      if (patch.priority !== undefined) {
        if (patch.priority) next.priority = patch.priority
        else delete next.priority
      }
      if (patch.note !== undefined) {
        if (patch.note) next.note = patch.note
        else delete next.note
      }
      // Updates run one at a time, so of two requests to archive the same session only one archives it.
      archived = next.archived === true && current.archived !== true
      moved = next.pinned !== current.pinned || next.archived !== current.archived
      return next
    })
    if (archived) this.options.lifecycle?.sessionArchived(sessionId, await this.projectFor('sessionArchived', member, sessionId))
    if (moved) this.options.onSessionPlacementChanged?.(sessionId)
    if (typeof patch.title === 'string')
      void member.bridge
        .titleChanged?.(sessionId)
        .catch(error => this.log(`会话 ${sessionId} 的名称没有交给 Harness：${error instanceof Error ? error.message : String(error)}`))
    this.emit(sessionId)
    return this.requiredSummary(member, sessionId, 'detail')
  }

  /** The name the person gave the session in Latch, which stands before the Harness's own. */
  personTitleOf(sessionId: string): string | undefined {
    return this.meta.get(sessionId)?.title
  }

  /** The person named it by the Harness's own command instead. */
  async titledInHarness(sessionId: string): Promise<void> {
    if (this.meta.get(sessionId)?.title !== undefined) await this.updateMeta(sessionId, { title: null })
  }

  private member(id: string): Member | undefined {
    const entry = this.entries.get(id)
    return entry?.bridge ? (entry as Member) : undefined
  }

  private members(): Member[] {
    return [...this.entries.values()].filter((entry): entry is Member => Boolean(entry.bridge))
  }

  /** Lists every driver with a bounded per-driver timeout; one failing or wedged driver never hangs the whole listing. */
  private async discover(members = this.members(), timeoutMs = 8_000): Promise<Array<[Member, DriverTaskSummary[]]>> {
    const settled = await Promise.allSettled(
      members.map(async member => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          return await Promise.race([
            member.bridge.listTasks(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('listTasks timed out')), timeoutMs)
              timer.unref()
            }),
          ])
        } finally {
          clearTimeout(timer)
        }
      }),
    )
    const listed: Array<[Member, DriverTaskSummary[]]> = []
    settled.forEach((result, index) => {
      const member = members[index]!
      if (result.status === 'rejected') {
        this.log(`Harness ${member.driver.id} 无法列出会话：${message(result.reason)}`)
        return
      }
      for (const task of result.value) this.claim(member.driver.id, task.id)
      listed.push([member, result.value])
    })
    return listed
  }

  private listApprovals(): Array<[Member, Approval[]]> {
    const listed: Array<[Member, Approval[]]> = []
    for (const member of this.members()) {
      try {
        listed.push([member, member.bridge.approvals()])
      } catch (error) {
        this.log(`Harness ${member.driver.id} 无法列出审批：${message(error)}`)
      }
    }
    return listed
  }

  /** Routes a session, re-listing once for IDs not seen yet (e.g. after a restart). */
  private async route(sessionId: string): Promise<Member> {
    let member = this.owner(sessionId)
    if (!member) {
      await this.discover()
      member = this.owner(sessionId)
    }
    if (!member) throw new AppError(404, 'task-not-found', '找不到该任务')
    return member
  }

  /**
   * Runs a call that starts new work. The mount check and the count happen in one synchronous step,
   * so `detach` either sees the call or the call sees the detach.
   */
  private async accept<T>(member: Member, call: (bridge: Bridge) => Promise<T>): Promise<T> {
    if (member.detaching || this.entries.get(member.driver.id) !== member)
      throw new AppError(409, 'harness-unavailable', `${member.driver.name} 正在停用`)
    member.accepting++
    try {
      return await call(member.bridge)
    } finally {
      member.accepting--
    }
  }

  private owner(sessionId: string): Member | undefined {
    const id = this.routes.get(sessionId)
    return id ? this.member(id) : undefined
  }

  /** First claim wins; a later driver reporting the same ID is hidden and logged once. */
  private claim(harnessId: string, sessionId: string, source?: 'notice'): boolean {
    const owner = this.routes.get(sessionId)
    if (owner === harnessId) return true
    if (owner && this.member(owner)) {
      if (!this.collisions.has(sessionId)) {
        this.collisions.add(sessionId)
        this.log(`会话标识 ${sessionId} 同时出现在 ${owner} 与 ${harnessId}，保留 ${owner}`)
      }
      return false
    }
    this.routes.set(sessionId, harnessId)
    if (!owner && source === 'notice') this.bindStartingSession(harnessId, sessionId)
    return true
  }

  private rememberApproval(approvalId: string, harnessId: string): void {
    this.detailApprovals.delete(approvalId)
    this.detailApprovals.set(approvalId, harnessId)
    if (this.detailApprovals.size > MAX_DETAIL_APPROVALS) this.detailApprovals.delete(this.detailApprovals.keys().next().value!)
  }

  /** Latch enforces, or: what the bridge verified, but never more than L3. Plugin harness: nothing verified. */
  private permission(member: Member, reported: SessionPermission | undefined): SessionPermission {
    if (member.trust.level === 'L1') {
      // Latch enforces; a driver says only which of its levels the session is at.
      const { expectedMode, defaultMode, modeTiers } = reported ?? {}
      return {
        level: 'L1',
        enforcer: 'LATCH',
        ...(typeof expectedMode === 'string' ? { expectedMode } : {}),
        ...(typeof defaultMode === 'string' ? { defaultMode } : {}),
        ...(modeTiers ? { modeTiers: structuredClone(modeTiers) } : {}),
        notes: [],
      }
    }
    if (member.trust.kind === 'acp') return { ...reported, notes: [...(reported?.notes ?? [])], level: 'L3', enforcer: 'NONE' }
    return { level: 'L3', enforcer: 'NONE', notes: [PLUGIN_NOTE] }
  }

  private liveOf(member: Member): LiveRun[] {
    try {
      return (member.bridge.liveRuns?.() ?? []).filter(run => this.routes.get(run.sessionId) === member.driver.id)
    } catch (error) {
      this.log(`Harness ${member.driver.id} 无法报告运行状态：${message(error)}`)
      return []
    }
  }

  /** `liveRuns` is optional, and a driver without it says the same in `TaskSummary.live`. */
  private async liveRun(member: Member, sessionId: string): Promise<LiveRun | undefined> {
    if (member.bridge.liveRuns) return this.liveOf(member).find(item => item.sessionId === sessionId)
    const live = (await listedSummary(member.bridge, sessionId))?.live
    return live && typeof live.lastEventAt === 'string' ? { sessionId, live } : undefined
  }

  private present(harnessId: string, summary: DriverTaskSummary, skipBranchRead = false): TaskSummary {
    if (summary.personal) this.rememberPersonal(summary.id, summary.personal)
    if (summary.agent) this.rememberAgent(summary.id, summary.agent)
    if (summary.agentPrivate) this.briefSessions.add(summary.id)
    if (harnessId === 'standard' && summary.generalChat) this.generalChats.add(summary.id)
    // Only the Host makes a session's own folder or worktree: a driver's claim is dropped.
    const {
      pinned: _pinned,
      archived: _archived,
      level: _level,
      sessionFolder: _sessionFolder,
      pluginCreation: _pluginCreation,
      worktree: _worktree,
      worktrees: _worktrees,
      firstStart: _firstStart,
      forkOf: _forkOf,
      imported: _imported,
      automationId: _automationId,
      generalChat: _generalChat,
      wake: _wake,
      origin: _origin,
      tags: _tags,
      priority: _priority,
      note: _note,
      board: _board,
      itemId: _itemId,
      teamOf: _teamOf,
      reviewOf: _reviewOf,
      roomOf: _roomOf,
      projectCoordinatorOf: _projectCoordinatorOf,
      runId,
      live,
      modelRoute,
      account,
      background,
      ...rest
    } = summary
    const meta = this.meta.get(summary.id)
    const personal = this.personalOf(summary.id)
    const agent = this.agentOf(summary.id)
    // The address is built here from the validated repository and number; nothing GitHub returned is in it.
    const wakeUrl = meta?.wake && githubWakeUrl(meta.wake.kind, meta.wake.repo, meta.wake.number)
    const wake = meta?.wake && wakeUrl ? { source: 'github' as const, ...meta.wake, url: wakeUrl } : undefined
    const authorized: TaskSummary = {
      ...rest,
      // A run ID a cancel could not carry is left out, so the page sends a plain stop rather than one the Host refuses.
      ...(typeof runId === 'string' && RUN_ID.test(runId) ? { runId } : {}),
      ...(live && typeof live.lastEventAt === 'string'
        ? { live: this.withQueue(summary.id, this.silence.evaluate(summary.id, live)) }
        : {}),
      ...(modelRoute ? { modelRoute: this.routeOf(modelRoute) } : {}),
      // Numbers only, whatever the driver put with them: what runs is for the session's detail.
      ...(background ? { background: { tasks: background.tasks, commands: background.commands } } : {}),
      // Only the Host's ACP drivers run as another account, and only one the Host handed them.
      ...(typeof account === 'string' && account !== harnessId && this.entries.get(harnessId)?.trust.kind === 'acp' ? { account } : {}),
      harnessId,
      level: this.levelOf(harnessId),
      ...(this.entries.get(harnessId)?.driver.projectFolders !== 'all' ? { folderAccess: 'primary' as const } : {}),
      ...(meta?.title ? { title: meta.title } : {}),
      ...(meta?.pinned ? { pinned: true } : {}),
      ...(meta?.archived ? { archived: true } : {}),
      ...(meta?.tags?.length ? { tags: [...meta.tags] } : {}),
      ...(meta?.priority ? { priority: meta.priority } : {}),
      ...(meta?.note ? { note: meta.note } : {}),
      ...(meta?.workspaceId ? { workspaceId: meta.workspaceId } : {}),
      ...(meta?.forkOf ? { forkOf: meta.forkOf } : {}),
      ...(meta?.imported
        ? {
            imported: {
              from: meta.imported.from,
              mode: meta.imported.mode,
              ...(meta.imported.prefixLength ? { prefixLength: meta.imported.prefixLength } : {}),
              ...(meta.imported.truncated ? { truncated: true as const } : {}),
              ...(meta.imported.fromTaskId ? { fromTaskId: meta.imported.fromTaskId } : {}),
            },
          }
        : {}),
      ...(personal ? { personal } : {}),
      ...(agent ? { agent } : {}),
      ...(this.agentPrivate(summary.id) && !agent ? { agentPrivate: true as const } : {}),
      ...(meta?.automationId ? { automationId: meta.automationId } : {}),
      ...(this.generalChatOf(summary.id) && !agent ? { generalChat: true as const } : {}),
      ...(wake ? { wake } : {}),
      ...(meta?.origin ? { origin: { app: meta.origin.app, requestId: meta.origin.requestId } } : {}),
      ...(meta?.sessionFolder && SESSION_FOLDER_NAME.test(meta.sessionFolder) ? { sessionFolder: true as const } : {}),
      ...(meta?.pluginCreation ? { pluginCreation: true as const } : {}),
      ...(meta?.worktree && !meta.worktree.sharedFrom
        ? {
            worktree: {
              branch: meta.worktree.branch,
              ...(meta.worktree.unfiltered ? { unfiltered: meta.worktree.unfiltered } : {}),
              ...(meta.worktree.removed ? { removed: true as const } : {}),
            },
          }
        : {}),
      ...(meta?.worktrees?.length && !meta.worktrees[0]?.sharedFrom
        ? {
            worktrees: meta.worktrees.map(slot => ({
              folderId: slot.folderId,
              folderName: slot.folderName,
              branch: slot.branch,
              ...(slot.bundleId ? { bundleId: slot.bundleId } : {}),
              ...(slot.unfiltered ? { unfiltered: slot.unfiltered } : {}),
              ...(slot.removed ? { removed: true as const } : {}),
            })),
          }
        : {}),
      ...(meta?.firstStart ? { firstStart: true as const } : {}),
    }
    const presented = skipBranchRead ? authorized : this.branches.decorate(authorized)
    const itemId = this.options.itemOf?.(summary.id)
    if (itemId) presented.itemId = itemId
    const teamOf = this.options.teamOf?.(summary.id)
    if (teamOf) presented.teamOf = teamOf
    const reviewOf = this.reviewOf(summary.id)
    if (reviewOf) presented.reviewOf = reviewOf
    const roomOf = this.roomOf(summary.id)
    if (roomOf) presented.roomOf = roomOf
    const membership = this.projectMembers.get(summary.id) ?? meta?.projectCoordinatorOf
    if (membership) {
      const { startRequestId: _projectOrigin, ...visible } = membership
      presented.projectCoordinatorOf = visible
      presented.agentPrivate = true
    }
    const board = this.options.board?.(presented, {
      ...(meta?.attended ? { attended: { ...meta.attended } } : {}),
      pr: meta?.pr !== undefined,
    })
    return board ? { ...presented, board } : presented
  }

  /** What the route says of its service comes from the Host's records, never from the driver. */
  private routeOf(route: NonNullable<TaskSummary['modelRoute']>): NonNullable<TaskSummary['modelRoute']> {
    const { name: _name, off: _off, fallbacks: listed, ...rest } = route
    const service = this.options.service?.(route.providerId)
    const fallbacks = listed?.map(({ providerId, model }) => {
      const name = this.options.service?.(providerId)?.name
      return { providerId, model, ...(name ? { name } : {}) }
    })
    const base = { ...rest, ...(fallbacks?.length ? { fallbacks } : {}) }
    if (!service) return base
    return { ...base, name: service.name, ...(service.enabled ? {} : { off: true as const }) }
  }

  /** The service a model request of the run waits for a place of, as the Host's scheduler says; a driver never sets it. */
  private withQueue(sessionId: string, live: RunLive): RunLive {
    const { queued: _queued, queuedFor: _service, ...rest } = live
    const waiting = this.options.queueOf?.(sessionId)
    return waiting ? { ...rest, queued: true, ...(waiting.service ? { queuedFor: waiting.service } : {}) } : rest
  }

  private describe(entry: Entry): HarnessInfo {
    return timedSync('hub.describe', () => this.described(entry))
  }

  private described(entry: Entry): HarnessInfo {
    const { driver } = entry
    const declared = driver.capabilities
    const { capabilities } = entry
    let status: HarnessInfo['status'] = 'ready'
    let statusMessage: string | undefined
    let statusReason: HarnessInfo['statusReason']
    if (entry.failure) {
      status = 'unavailable'
      statusMessage = entry.failure
    } else if (entry.starting) {
      status = 'unavailable'
      statusMessage = '正在启动'
    } else {
      const read = blockingSection('hub.describe.status')
      try {
        const reported = driver.status?.()
        if (reported) {
          status = reported.status
          statusMessage = reported.statusMessage
          if (reported.status === 'unavailable' && (reported.statusReason === 'outdated' || reported.statusReason === 'moved'))
            statusReason = reported.statusReason
        }
      } catch (error) {
        status = 'unavailable'
        statusMessage = message(error)
      }
      read()
    }
    const signIn = blockingSection('hub.describe.status')
    const login = driver.login?.()
    signIn()
    let catalogue: HarnessInfo['catalogue']
    let serviceOptions: HarnessInfo['serviceOptions']
    let catalogueRead: HarnessInfo['catalogueRead']
    let customModels: string[] | undefined
    let reported: HarnessInfo['attachmentsReported']
    let ownMcp: HarnessInfo['ownMcp']
    let quota: HarnessInfo['quota']
    let quotaRead: HarnessInfo['quotaRead']
    try {
      const reads = blockingSection('hub.describe.reads')
      ownMcp = entry.bridge?.ownMcp?.()
      quota = entry.bridge?.quota?.()
      quotaRead = entry.bridge?.quotaRead?.()
      reported = entry.bridge?.promptCapabilities?.()
      catalogue = entry.bridge?.catalogue?.()
      catalogueRead = entry.bridge?.readCatalogue ? entry.bridge.catalogueRead?.() : undefined
      customModels = entry.bridge?.customModels?.()
      reads()
      const declarations = entry.bridge?.serviceOptions
        ? timedSync('hub.describe.services', () => this.serviceDeclarations(capabilities))
        : []
      if (declarations.length) serviceOptions = timedSync('hub.describe.options', () => entry.bridge!.serviceOptions!(declarations))
    } catch (error) {
      this.log(`Harness ${driver.id} 的可选项读取失败：${message(error)}`)
    }
    return {
      id: driver.id,
      ...(driver.description ? { description: driver.description } : {}),
      capabilities: structuredClone(capabilities),
      ...(this.supportsConsultation(driver.id) ? { textOnlyConsultations: true as const } : {}),
      ...(entry.trust.kind === 'acp' ? { editable: true as const } : {}),
      status,
      ...(statusMessage ? { statusMessage } : {}),
      ...(statusReason ? { statusReason } : {}),
      modes: [...(declared?.modes ?? ['chat', 'agent'])],
      ...(driver.agentContext ? { agentContext: driver.agentContext } : {}),
      ...(driver.skills ? { skills: driver.skills } : {}),
      ...(driver.pluginCreation ? { pluginCreation: true as const } : {}),
      ...(declared?.attachments ? { attachments: structuredClone(declared.attachments) } : {}),
      ...(reported ? { attachmentsReported: { images: reported.images === true, text: reported.text === true } } : {}),
      level: entry.trust.level,
      ...folderInfo(driver),
      ...(driver.permission ? { permission: { ...driver.permission } } : {}),
      ...(login ? { login } : {}),
      ...(catalogue ? { catalogue: structuredClone(catalogue) } : {}),
      ...(serviceOptions?.length ? { serviceOptions: structuredClone(serviceOptions) } : {}),
      ...(catalogueRead ? { catalogueRead: structuredClone(catalogueRead) } : {}),
      ...(entry.bridge?.commandCatalogue
        ? { commandCatalogue: { generation: entry.generation, ...entry.bridge.commandCatalogueState?.() } }
        : {}),
      ...(entry.bridge?.latestCommandReport && driver.extensionSupport
        ? { extensionSupport: structuredClone(driver.extensionSupport) }
        : {}),
      ...(customModels?.length ? { customModels: [...customModels] } : {}),
      ...(ownMcp ? { ownMcp: structuredClone(ownMcp) } : {}),
      ...(quota ? { quota: structuredClone(quota) } : {}),
      ...(quotaRead ? { quotaRead: structuredClone(quotaRead) } : {}),
      ...(driver.historyImport || driver.seededStart
        ? {
            history: {
              ...(driver.historyImport ? { list: true as const } : {}),
              ...(driver.seededStart ? { rebuild: true as const } : {}),
              ...(driver.historyImport && driver.historyDelete ? { deleteOriginal: true as const } : {}),
            },
          }
        : {}),
      ...(driver.terminalResume ? { terminalResume: true as const } : {}),
    }
  }

  /** The saved services this harness can reach through the gateway, with the protocols on both sides as a route has them. */
  private serviceDeclarations(capabilities: HarnessCapabilities): ServiceDeclaration[] {
    if (capabilities.models.owner === 'latch') return []
    return (this.servicesRead ?? this.options.services?.() ?? []).flatMap(service => {
      const route = pairRoute(capabilities, { kind: service.kind })
      if (route.kind !== 'passthrough' && route.kind !== 'translate') return []
      return [
        {
          providerId: service.providerId,
          entry: route.wire,
          upstream: route.kind === 'translate' ? route.upstream : PROVIDER_WIRES[service.kind],
          models: service.models,
          ...(service.modelCapabilities ? { modelCapabilities: service.modelCapabilities } : {}),
        },
      ]
    })
  }

  /** Reads what a harness offers before a session; see `Bridge.readCatalogue`. */
  async readHarnessCatalogue(id: string, auto: boolean, before: () => Promise<void>, model?: string): Promise<{ ran: boolean }> {
    const member = this.member(id)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${id} 当前不可用`)
    if (!member.bridge.readCatalogue) throw new AppError(409, 'catalogue-unsupported', '这个 Harness 不能在开始前读取可选项。')
    return member.bridge.readCatalogue({ auto, before, ...(model !== undefined ? { model } : {}) })
  }

  /** 读取 of a harness's own MCP servers; see `Bridge.readOwnMcp`. */
  async readHarnessMcp(id: string, before: () => Promise<void>): Promise<void> {
    const member = this.member(id)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${id} 当前不可用`)
    if (!member.bridge.readOwnMcp || !member.bridge.ownMcp?.()) throw new AppError(409, 'mcp-not-reported', '这个 Harness 不报告自己的 MCP')
    await member.bridge.readOwnMcp({ before })
  }

  /** Someone looks at a harness's limits; see `Bridge.refreshQuota`. False: it has no way to be asked. */
  refreshHarnessQuota(id: string, options: { retry: boolean; before: () => Promise<void> }): boolean {
    const bridge = this.member(id)?.bridge
    if (!bridge?.refreshQuota) return false
    void bridge.refreshQuota(options).catch(() => {})
    return true
  }

  /** Redeems one subscription rate-limit reset pass on a harness; see `Bridge.resetQuota`. */
  async resetHarnessQuota(
    id: string,
    input: { idempotencyKey: string; before: () => Promise<void> },
  ): Promise<{ outcome: QuotaResetOutcome; quota?: HarnessQuota }> {
    const member = this.member(id)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${id} 当前不可用`)
    if (!member.bridge.resetQuota) throw new AppError(409, 'quota-reset-unsupported', '这个 Harness 不支持重置额度')
    return member.bridge.resetQuota(input)
  }

  /** Logs a harness out; see `Bridge.logout`. */
  async logoutHarness(id: string): Promise<void> {
    const member = this.member(id)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${id} 当前不可用`)
    if (!member.bridge.logout) throw new AppError(409, 'logout-unsupported', '这个 Harness 不能从 Latch 退出登录。')
    await member.bridge.logout()
  }

  /** What a harness says about logging in now, as a client sees it. */
  harnessLogin(id: string): HarnessInfo['login'] {
    return this.member(id)?.driver.login?.()
  }

  async setHarnessModels(id: string, models: readonly string[]): Promise<void> {
    const member = this.member(id)
    if (!member) throw new AppError(409, 'harness-unavailable', `Harness ${id} 当前不可用`)
    if (!member.bridge.setCustomModels) throw new AppError(409, 'models-unsupported', '这个 Harness 不能填写模型 ID。')
    await member.bridge.setCustomModels(models)
  }

  /** The session's project for an event's listeners; the driver is asked only when one listens and the metadata has none. */
  private async projectFor(event: LifecycleEvent, member: Member, sessionId: string): Promise<string> {
    const workspaceId = this.meta.get(sessionId)?.workspaceId
    if (workspaceId !== undefined || !this.options.lifecycle?.listens(event)) return projectIdOf({ workspaceId })
    const task = await listedSummary(member.bridge, sessionId).catch(() => undefined)
    return projectIdOf({ workspaceId: task?.workspaceId })
  }

  /**
   * After a change a driver reports for a session whose run someone is waiting on, reads its summary, at most once per
   * `RUN_READ_MS`: a listing clones every session, and drivers report each streamed chunk. A change during a read
   * causes one more. `prompt`, `cancel` and `remove` read at once, so a run's end is seen before the next run hides it.
   */
  private readRun(bridge: Bridge, sessionId: string): void {
    if (!this.options.lifecycle?.watchedRun(sessionId) || this.closing) return
    const pending = this.runReads.get(sessionId)
    if (pending) {
      pending.again = true
      return
    }
    const read = { again: true }
    this.runReads.set(sessionId, read)
    void (async () => {
      try {
        while (read.again && !this.closing) {
          read.again = false
          await delay(RUN_READ_MS, undefined, { ref: false })
          await this.readRunNow(bridge, sessionId)
        }
      } finally {
        this.runReads.delete(sessionId)
      }
    })()
  }

  private async readRunNow(bridge: Bridge, sessionId: string): Promise<void> {
    const lifecycle = this.options.lifecycle
    const runId = lifecycle?.watchedRun(sessionId)
    if (!lifecycle || runId === undefined) return
    try {
      const summary = await listedSummary(bridge, sessionId)
      if (summary) lifecycle.observe(summary, runId)
    } catch (error) {
      this.log(`会话 ${sessionId} 的运行状态读取失败：${message(error)}`)
    }
  }

  private emit(sessionId?: string): void {
    for (const listener of this.listeners) {
      try {
        listener(sessionId)
      } catch {
        /* One subscriber cannot block the others. */
      }
    }
  }
}
