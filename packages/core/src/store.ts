import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  COST_CURRENCIES,
  FILE_OBSERVATION_REASONS,
  CONTEXT_STEP_LIMIT,
  CONTEXT_TOOL_CONTRIBUTION_LIMIT,
  isFileMention,
  isFileReference,
  isFileChange,
  type FileChange,
  type FileMention,
  isAttachmentRef,
  isLatchUiDocument,
  isMcpAppMeta,
  type AttachmentRef,
  type Approval,
  type LatchUiDocument,
  type McpAppMeta,
  type Message,
  type PlanEntry,
  type DriverTaskSummary,
  type RequestContext,
  type RequestContextStep,
} from '@latch-code/protocol'
import { AppError, type ModelMessage, type TeamPlanningRequest, type ToolCall } from '@latch-code/sdk'
import type { AtomicWriteFs } from './node-kit/atomic.ts'
import { blockingSection, timedSync } from './node-kit/blocking.ts'
import { sha256Hex } from './node-kit/digest.ts'
import { SessionFilesError } from './node-kit/session-directory.ts'
import { sessionFiles } from './node-kit/session-files.ts'
import { ERROR_CODE, runEndSchema } from './run-end.ts'

export interface StoredHistory extends Omit<ModelMessage, 'attachments'> {
  attachmentRefs?: AttachmentRef[]
  /** Internal only. The result was appended after this observation, before its first inclusion. */
  contextToolSource?: { resultId: string; turnId: string; afterSequence: number }
}
export interface StoredTask {
  summary: DriverTaskSummary
  messages: Message[]
  history: StoredHistory[]
  plan?: PlanEntry[]
  requestContext?: RequestContext
  contextSteps?: RequestContextStep[]
  /** Crash marker. It becomes a public observation only after dispatch, or when recovery finds the outcome unknown. */
  pendingContextStep?: RequestContextStep
  /** Cleared when the first observation after this reset is recorded, even if preparing the request needs a retry. */
  contextResetPending?: true
  /** Model-visible instructions snapshotted at the start of the current/latest run. */
  skillContext?: string
  revision: number
  approval?: Approval
  /** Written before dispatch; an interrupted started call has an unknown outcome. */
  batch?: { calls: ToolCall[]; started: string[]; completed: string[] }
  /** Accepted user message IDs that a model step has not yet completed with. */
  pendingSteers?: string[]
  /** Tools the user allowed for the rest of this session. */
  allowedTools?: string[]
  /** The session's level (`BuiltinMode`); absent or unreadable: 先问你. */
  permissionMode?: string
  /** The Host may pass a new scoped team edit grant unless the person has narrowed this worker to plan or ask. */
  teamFileEditsAllowed?: true
  /** A call that may have read outside content ran since the context last started over: proposals are external. */
  outsideRead?: true
  /** How many memories this session has proposed through `propose_memory`. */
  proposals?: number
  /** Created with `workProposals`: its runs offer the board's proposal tools. */
  workProposals?: true
  pluginCreation?: true
  /** Created with `teamLeadWait`: first user message's context waits here until the first real model turn runs. */
  leadContext?: { content: string; attachmentRefs?: AttachmentRef[] }
}

export interface RequestReceipt {
  taskId: string
  payloadHash: string
  steer?: 'injected' | 'prompt-required'
  teamPlanningRequest?: TeamPlanningRequest
}
export interface RuntimeState {
  version: 1
  tasks: Record<string, StoredTask>
  receipts: Record<string, RequestReceipt>
  /** Deleted task IDs. Their receipts stay so a retried request cannot recreate the task. */
  tombstones?: Record<string, { deletedAt: string }>
}

/** A commit atomically publishes tasks and their idempotency receipts together. */
export interface RuntimeStore {
  load(): Promise<RuntimeState>
  /** With `immutableTasks` the caller replaces a task, the receipts or the tombstones it changes, never changing one in place. */
  commit(state: RuntimeState, options?: { immutableTasks?: boolean }): Promise<void>
  /** Sessions on record whose stored state did not read back at load: not in the state, and not deleted. */
  held?(): readonly string[]
  /** Bytes of each session's file, as last read or written. */
  sizes?(): ReadonlyMap<string, number>
  close(): Promise<void>
}

/**
 * Internal per-session persistence channel registered only for an unwrapped `createSnapshotStore`, keyed on its exact
 * `commit` function reference so custom/wrapped test stores always continue routing through `store.commit`.
 */
export interface SnapshotSessionCommitter {
  /** Writes a single already-listed session file without serializing behind other sessions or `index.json`. */
  commitSession(sessionId: string, task: StoredTask, addedReceipts?: Readonly<Record<string, RequestReceipt>>): Promise<boolean>
  /** Publishes a newly created session (or an updated index creation receipt) via the serialized index channel. */
  commitCreate(sessionId: string | undefined, task: StoredTask | undefined, receiptKey: string, receipt: RequestReceipt): Promise<void>
  /** Removes a session from `index.json`, records its tombstone, and unlinks its file via the serialized index channel. */
  commitRemove(sessionId: string, deletedAt: string): Promise<void>
}

const SESSION_COMMITTERS = new WeakMap<RuntimeStore['commit'], SnapshotSessionCommitter>()

export function sessionCommitterOf(store: RuntimeStore): SnapshotSessionCommitter | undefined {
  return SESSION_COMMITTERS.get(store.commit)
}

export const teamPlanningRequestSchema = z.strictObject({
  deviceId: z.string().regex(/^dev_[A-Za-z0-9_-]{22}$/u),
  bodyHash: z.string().regex(/^[a-f0-9]{64}$/u),
})

const callSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  signature: z.object({ by: z.string().max(512), value: z.string().max(1024 * 1024), scope: z.literal('turn').optional() }).optional(),
})
const usageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  reasoningTokens: z.number().nonnegative().optional(),
})
// What a turn's model requests cost, when the Host knew, and a budget's state: amounts and enums only.
const spendSchema = z.object({
  cost: z
    .array(z.object({ currency: z.enum(COST_CURRENCIES), micros: z.number().nonnegative(), priced: z.literal(true).optional() }))
    .max(COST_CURRENCIES.length)
    .optional(),
  budget: z.enum(['near', 'over']).optional(),
})
const count = z.number().int().nonnegative()
const requestContext = z.strictObject({
  at: z.iso.datetime(),
  userMessages: count,
  assistantMessages: count,
  toolResults: count,
  tools: count,
  skills: count,
  images: count,
  inputTokens: count.optional(),
  creator: z.literal(true).optional(),
})
const contextToolSource = z.strictObject({ resultId: z.uuid(), turnId: z.uuid() })
const contextToolContribution = z.strictObject({
  bytes: count,
  inclusion: z.enum(['new', 'replayed', 'unknown']),
  source: contextToolSource.optional(),
})
const contextStep = requestContext.extend({
  sequence: z.number().int().positive(),
  turnId: z.string().min(1).max(256),
  bytes: z.strictObject({ instructions: count, skills: count, toolSchemas: count, user: count, assistant: count, toolResults: count }),
  toolContributions: z
    .strictObject({
      largest: z.array(contextToolContribution).max(CONTEXT_TOOL_CONTRIBUTION_LIMIT),
      added: z.array(contextToolContribution).max(CONTEXT_TOOL_CONTRIBUTION_LIMIT),
    })
    .optional(),
  unmeasuredTools: count.optional(),
  toolCalls: count,
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  outputTokens: count.optional(),
  cacheReadTokens: count.optional(),
  cacheWriteTokens: count.optional(),
  reasoningTokens: count.optional(),
  durationMs: count.optional(),
  freshContext: z.literal(true).optional(),
})
const planEntrySchema = z.object({
  content: z.string().max(4000),
  status: z.enum(['pending', 'in_progress', 'completed', 'skipped', 'failed']),
  priority: z.enum(['high', 'medium', 'low']).optional(),
  note: z.string().max(1000).optional(),
})
const turnSchema = z.object({
  endedAt: z.string().optional(),
  activeMs: z.number().nonnegative().optional(),
  waitMs: z.number().nonnegative().optional(),
  plan: z.array(planEntrySchema).optional(),
  // Only the steps a 「出错时改用」 service answered: its ID and model, never content.
  routed: z
    .object({
      requests: count,
      models: z
        .array(
          z.object({
            model: z.string().max(200),
            used: z.string().max(200).optional(),
            requests: count,
            provider: z.string().max(128).optional(),
            fallback: count.optional(),
          }),
        )
        .max(16),
      direct: z.literal(true).optional(),
    })
    .optional(),
  spend: spendSchema.optional(),
})
// Every persisted field must be listed: z.object drops unknown keys on load.
const toolDetailSchema = z.object({
  kind: z.enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other']).optional(),
  title: z.string().optional(),
  toolTitle: z.string().optional(),
  input: z.string().optional(),
  output: z.string().optional(),
  exitCode: z.number().int().optional(),
  outputWithoutFiles: z.string().optional(),
  locations: z.array(z.string()).optional(),
  actions: z
    .array(z.object({ kind: z.enum(['read', 'list', 'search']), path: z.string().optional(), query: z.string().optional() }))
    .max(16)
    .optional(),
  diffs: z
    .array(
      z.object({
        path: z.string(),
        oldText: z.string().optional(),
        newText: z.string(),
        previous: z.enum(['none', 'text', 'unavailable']).optional(),
      }),
    )
    .optional(),
  decision: z
    .object({
      outcome: z.enum(['allowed', 'rejected', 'expired', 'cancelled']),
      at: z.string(),
      via: z.enum(['this-mac', 'other-device']).optional(),
    })
    .optional(),
  judged: z
    .object({
      by: z.string().max(200),
      outcome: z.enum(['approved', 'denied', 'none', 'unasked', 'referred']),
      own: z.literal(true).optional(),
      reason: z.string().max(300).optional(),
    })
    .optional(),
  blocked: z.object({ by: z.string().max(200), source: z.enum(['model', 'rule']), reason: z.string().max(1000).optional() }).optional(),
  ui: z.custom<LatchUiDocument>(isLatchUiDocument).optional(),
  mcpApp: z.custom<McpAppMeta>(isMcpAppMeta).optional(),
})
const messageSchema = z.object({
  origin: z.enum(['mcp-prompt', 'conversation-reference', 'agent-mention', 'personal-chat-history', 'project-session-lookup']).optional(),
  personalChatInput: z.enum(['direct', 'other']).optional(),
  fileRefs: z.array(z.custom<FileMention>(isFileReference)).max(32).optional(),
  outputs: z.array(z.custom<FileChange>(isFileChange)).max(1000).optional(),
  outputsPending: z.literal(true).optional(),
  outputsTruncated: z.literal(true).optional(),
  outputsReason: z.enum(FILE_OBSERVATION_REASONS).optional(),
  outputsUnavailable: z.literal(true).optional(),
  attachments: z.array(z.custom<AttachmentRef>(isAttachmentRef)).max(8).optional(),
  id: z.string(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  text: z.string(),
  requestId: z.string().optional(),
  queuedAt: z.string().optional(),
  steered: z.literal(true).optional(),
  freshContext: z.literal(true).optional(),
  toolName: z.string().optional(),
  contextToolId: z.uuid().optional(),
  state: z.enum(['queued', 'awaiting-approval', 'running', 'completed', 'failed', 'cancelled']).optional(),
  interrupted: z.literal(true).optional(),
  errorCode: z.string().regex(ERROR_CODE).optional(),
  resetsAt: z.string().max(64).optional(),
  reasoning: z.string().optional(),
  tool: toolDetailSchema.optional(),
  usage: usageSchema.optional(),
  createdAt: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  reasoningMs: z.number().nonnegative().optional(),
  model: z.string().optional(),
  providerId: z.string().optional(),
  thinking: z.string().max(200).optional(),
  turn: turnSchema.optional(),
  turnId: z.string().max(128).optional(),
})
const historySchema = z.object({
  attachmentRefs: z.array(z.custom<AttachmentRef>(isAttachmentRef)).max(8).optional(),
  contextToolSource: contextToolSource.extend({ afterSequence: count }).optional(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string(),
  steered: z.literal(true).optional(),
  toolCalls: z.array(callSchema).optional(),
  toolCallId: z.string().optional(),
  isError: z.boolean().optional(),
})
const taskSchema = z.object({
  summary: z.object({
    id: z.string(),
    title: z.string(),
    updatedAt: z.string(),
    createdAt: z.string().optional(),
    cwd: z.string().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    mode: z.enum(['chat', 'agent']).optional(),
    status: z.enum(['idle', 'running', 'waiting-approval', 'cancelled', 'failed', 'interrupted']),
    harnessId: z.string().optional(),
    providerId: z.string().optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    usage: usageSchema.optional(),
    workspaceId: z.string().optional(),
    folders: z.array(z.object({ id: z.string(), path: z.string() })).optional(),
    runId: z.string().min(1).max(128).optional(),
    runOutcome: z.enum(['completed', 'failed', 'cancelled', 'interrupted']).optional(),
    runEnd: runEndSchema.optional(),
    skills: z.array(z.string()).optional(),
    personal: z.strictObject({ assistantId: z.string().min(1).max(128), groupId: z.string().min(1).max(128).optional() }).optional(),
    agent: z.strictObject({ customAgentId: z.string().min(1).max(128) }).optional(),
    agentPrivate: z.literal(true).optional(),
    generalChat: z.literal(true).optional(),
    pluginIds: z.array(z.string().min(1).max(64)).max(64).optional(),
  }),
  messages: z.array(messageSchema),
  history: z.array(historySchema),
  plan: z.array(planEntrySchema).optional(),
  skillContext: z.string().optional(),
  requestContext: requestContext.optional(),
  contextSteps: z.array(contextStep).max(CONTEXT_STEP_LIMIT).optional(),
  pendingContextStep: contextStep.optional(),
  contextResetPending: z.literal(true).optional(),
  revision: z.number().int().nonnegative(),
  approval: z
    .object({
      id: z.string(),
      sessionId: z.string(),
      toolName: z.string(),
      toolCallId: z.string().optional(),
      reason: z.string(),
      arguments: z.string().optional(),
      requestedAt: z.string(),
      options: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
          }),
        )
        .optional(),
      tool: toolDetailSchema.optional(),
      risk: z.enum(['R1', 'R2']).optional(),
      advisory: z.literal(true).optional(),
    })
    .optional(),
  batch: z.object({ calls: z.array(callSchema), started: z.array(z.string()), completed: z.array(z.string()) }).optional(),
  pendingSteers: z.array(z.string()).optional(),
  allowedTools: z.array(z.string()).optional(),
  permissionMode: z.string().max(16).optional(),
  teamFileEditsAllowed: z.literal(true).optional(),
  outsideRead: z.literal(true).optional(),
  proposals: z.number().int().min(0).max(1000).optional(),
  workProposals: z.literal(true).optional(),
  pluginCreation: z.literal(true).optional(),
  leadContext: z
    .object({
      content: z.string(),
      attachmentRefs: z.array(z.custom<AttachmentRef>(isAttachmentRef)).max(8).optional(),
    })
    .optional(),
})
const receiptSchema = z.object({
  taskId: z.string(),
  payloadHash: z.string(),
  steer: z.enum(['injected', 'prompt-required']).optional(),
  teamPlanningRequest: teamPlanningRequestSchema.optional(),
})
const tombstonesSchema = z.record(z.string(), z.object({ deletedAt: z.string() }))
const stateSchema = z.object({
  version: z.literal(1),
  tasks: z.record(z.string(), taskSchema),
  receipts: z.record(z.string(), receiptSchema),
  tombstones: tombstonesSchema.optional(),
})
/** The index of the per-session layout: the deleted sessions and their receipts, and every session's creation receipt. */
const headerSchema = z.object({ receipts: z.record(z.string(), receiptSchema), tombstones: tombstonesSchema.optional() })
/** One session and its receipts, which commit with it. */
const sessionSchema = z.object({ task: taskSchema, receipts: z.record(z.string(), receiptSchema).optional() })

export function emptyRuntimeState(): RuntimeState {
  return { version: 1, tasks: {}, receipts: {} }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export interface SnapshotStoreOptions {
  /** Owner diagnostics: a session file held back at load. */
  log?: (text: string) => void
  /** Writes go through these; tests pass their own to stop a commit part way. */
  fs?: AtomicWriteFs
}

/** Where the per-session layout lives in the data directory, beside the single file it replaced. */
export const SNAPSHOT_STORE_DIRECTORY = 'runtime-store'
export const SNAPSHOT_LEGACY_FILE = 'runtime.json'

/** The key of the receipt `HarnessRuntime.create` keeps for a request: the store keeps those in the index. */
export function createReceiptKey(requestId: string): string {
  return sha256Hex(JSON.stringify(['create', requestId]))
}

const createKeysOf = new WeakMap<StoredTask, string | null>()

/** The key of the receipt that created `task`, from the request its first message carries; once per task object. */
function createKeyOf(task: StoredTask): string | undefined {
  let key = createKeysOf.get(task)
  if (key === undefined) {
    const first = task.messages[0]
    key = first?.role === 'user' && first.requestId !== undefined ? createReceiptKey(first.requestId) : null
    createKeysOf.set(task, key)
  }
  return key ?? undefined
}

function headerText(receipts: RuntimeState['receipts'], tombstones: RuntimeState['tombstones']): string {
  return timedSync(
    'store.write.index',
    () => JSON.stringify({ receipts, ...(tombstones ? { tombstones } : {}) }),
    text => text.length,
  )
}

function sessionStateText(task: StoredTask, receipts: string | undefined): string {
  const json = timedSync(
    'store.write.stringify',
    () => JSON.stringify(task),
    text => text.length,
  )
  return `{"task":${json}${receipts === undefined ? '' : `,"receipts":${receipts}`}}`
}

/** The receipts of `taskId` in `groups`, made on first use: filled one key at a time, never copied. */
function groupOf(groups: Map<string, RuntimeState['receipts']>, taskId: string): RuntimeState['receipts'] {
  let group = groups.get(taskId)
  if (!group) groups.set(taskId, (group = {}))
  return group
}

function checkState(state: RuntimeState, held: ReadonlySet<string>): void {
  const tombstones = state.tombstones ?? {}
  for (const id of Object.keys(tombstones)) {
    if (Object.hasOwn(state.tasks, id)) throw new Error('Deleted task is still present')
  }
  for (const receipt of Object.values(state.receipts)) {
    if (!Object.hasOwn(state.tasks, receipt.taskId) && !Object.hasOwn(tombstones, receipt.taskId) && !held.has(receipt.taskId))
      throw new Error('Receipt references a missing task')
  }
}

/**
 * Local single-writer store: a lock file, and one file per session beside an index (`sessionFiles`), each written
 * atomically, so a rename never publishes a partially written session. A session's prompt and steer receipts are in its
 * own file and commit with it. The index keeps every creation receipt, so a retried create is answered even while the
 * session's own file does not read back, and the deleted sessions (`tombstones`) with their receipts. The single
 * `runtime.json` of earlier versions is migrated on the first load and deleted once the layout reads back as its migration.
 */
export function createSnapshotStore(dataDir: string, options: SnapshotStoreOptions = {}): RuntimeStore {
  const lockFile = join(dataDir, 'runtime.lock')
  const token = randomUUID()
  const log = options.log ?? (text => console.error(`[Latch] ${text}`))
  const files = sessionFiles({
    directory: join(dataDir, SNAPSHOT_STORE_DIRECTORY),
    legacyFile: join(dataDir, SNAPSHOT_LEGACY_FILE),
    prefix: '.runtime-',
    emptyHeader: headerText({}, undefined),
    ...(options.fs ? { fs: options.fs } : {}),
  })
  let owned = false
  let loaded = false
  let closed = false
  /**
   * What the last commit or the load had, by identity: under `immutableTasks` a task, a receipt or the tombstones that
   * are the same object are unchanged, so only the others are serialized again.
   */
  let lastTasks: Record<string, StoredTask> = {}
  let lastReceipts: RuntimeState['receipts'] = {}
  let lastReceiptsRef: RuntimeState['receipts'] | undefined
  let lastTombstones: RuntimeState['tombstones']
  /** Each session's receipts as its file has them (parsed object + serialized JSON). */
  const ownReceipts = new Map<string, RuntimeState['receipts']>()
  const receiptGroups = new Map<string, string>()
  /** Serializes `index.json` mutations (`commit`, `commitCreate`, `commitRemove`) without blocking independent `commitSession` calls. */
  let indexQueue: Promise<void> = Promise.resolve()
  const serializedIndex = <T>(work: () => Promise<T>): Promise<T> => {
    const next = indexQueue.then(work, work)
    indexQueue = next.then(
      () => {},
      () => {},
    )
    return next
  }
  /** Keys of the creation receipts of sessions on record, which the index keeps (`createKeyOf` finds new ones). */
  const createKeys = new Set<string>()
  /** Sessions whose file had their creation receipt (written before the index kept them): the next commit moves it. */
  let misplaced = new Set<string>()
  /** Receipt keys the index on disk holds, as last read or written: a receipt leaves a session's file only once in here. */
  let durableIndex = new Set<string>()
  let heldIds: readonly string[] = []
  /** A commit failed part way: what follows is measured by its state, so the next one writes everything. */
  let incomplete = false
  /**
   * A session created before its first message carried the request (versions before 2026-12) has a creation receipt
   * nothing identifies. Its receipts read at load that are not steers may be that one, so they stay in the index,
   * which keeps answering a retried create while the session's own file does not read back.
   */
  const keepUnidentified = (task: StoredTask | undefined, key: string, receipt: RequestReceipt): void => {
    if (task && createKeyOf(task) === undefined && receipt.steer === undefined) createKeys.add(key)
  }
  /** Whether `receipt`, under `key`, belongs in the index: its session is gone, or it created the session. */
  const inIndex = (state: RuntimeState, key: string, receipt: RequestReceipt): boolean => {
    const task = Object.hasOwn(state.tasks, receipt.taskId) ? state.tasks[receipt.taskId] : undefined
    if (!task || createKeys.has(key)) return true
    if (key !== createKeyOf(task)) return false
    createKeys.add(key)
    return true
  }

  async function acquire(): Promise<void> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const handle = await open(lockFile, 'wx', 0o600)
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, token }))
          await handle.sync()
        } finally {
          await handle.close()
        }
        owned = true
        return
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error
        let previous: string
        let pid: number
        try {
          previous = await readFile(lockFile, 'utf8')
          const value: unknown = JSON.parse(previous)
          if (
            typeof value !== 'object'
            || value === null
            || !('pid' in value)
            || !Number.isSafeInteger(value.pid)
            || Number(value.pid) <= 0
          )
            throw new Error('Invalid lock')
          pid = Number(value.pid)
        } catch (readError) {
          if (codeOf(readError) === 'ENOENT') continue
          throw new AppError(409, 'store-lock-invalid', '运行数据锁无法验证，请确认没有另一个运行实例后修复 runtime.lock')
        }
        try {
          process.kill(pid, 0)
        } catch (probeError) {
          if (codeOf(probeError) === 'ESRCH') {
            if ((await readFile(lockFile, 'utf8').catch(() => '')) === previous) await unlink(lockFile).catch(() => {})
            continue
          }
        }
        throw new AppError(409, 'store-in-use', '同一数据目录已有运行实例，请关闭它或选择另一个目录')
      }
    }
    throw new AppError(409, 'store-in-use', '无法取得运行数据目录的写入锁')
  }

  async function commit(state: RuntimeState, commitOptions?: { immutableTasks?: boolean }): Promise<void> {
    return serializedIndex(async () => {
      if (!owned || !loaded || closed) throw new Error('Runtime store is not open')
      const done = blockingSection('store.write.prepare')
      const immutable = commitOptions?.immutableTasks === true && !incomplete
      const ids = Object.keys(state.tasks)
      const previousIds = Object.keys(lastTasks)
      const reordered = ids.length !== previousIds.length || ids.some((id, i) => previousIds[i] !== id)
      const changed = new Set<string>()
      for (const id of ids) if (!immutable || lastTasks[id] !== state.tasks[id]) changed.add(id)
      // Receipts whose session changed hands (a new one, or one whose session is gone) and the index's own share.
      let indexChanged = reordered || !immutable || state.tombstones !== lastTombstones || misplaced.size > 0
      const moving = misplaced
      const regroup = new Set<string>(misplaced)
      misplaced = new Set()
      const mark = (key: string, receipt: RequestReceipt) => {
        if (inIndex(state, key, receipt)) indexChanged = true
        else regroup.add(receipt.taskId)
      }
      if (!immutable || state.receipts !== lastReceiptsRef) {
        for (const [key, receipt] of Object.entries(state.receipts)) {
          const before = Object.hasOwn(lastReceipts, key) ? lastReceipts[key] : undefined
          if (immutable && before === receipt) continue
          mark(key, receipt)
          if (before) mark(key, before)
        }
        for (const key of Object.keys(lastReceipts)) if (!Object.hasOwn(state.receipts, key)) mark(key, lastReceipts[key]!)
      }
      for (const id of regroup) if (!Object.hasOwn(state.tasks, id)) indexChanged = true
      const index: RuntimeState['receipts'] = {}
      const own = new Map<string, RuntimeState['receipts']>()
      if (regroup.size || indexChanged) {
        // One assignment per receipt: a session's receipts are never copied as they are gathered.
        for (const [key, receipt] of Object.entries(state.receipts)) {
          if (inIndex(state, key, receipt)) {
            index[key] = receipt
            // Moving out of a session's file: the file keeps it until an index that has it is on disk, since the index
            // is written after the sessions and a crash between them would otherwise lose it from both.
            if (moving.has(receipt.taskId) && !durableIndex.has(key) && Object.hasOwn(state.tasks, receipt.taskId)) {
              groupOf(own, receipt.taskId)[key] = receipt
              misplaced.add(receipt.taskId)
            }
          } else if (regroup.has(receipt.taskId)) groupOf(own, receipt.taskId)[key] = receipt
        }
      }
      for (const id of regroup) {
        if (!Object.hasOwn(state.tasks, id)) continue
        const receipts = own.get(id)
        const json = receipts && JSON.stringify(receipts)
        if (json === receiptGroups.get(id)) continue
        if (json === undefined) {
          receiptGroups.delete(id)
          ownReceipts.delete(id)
        } else {
          receiptGroups.set(id, json)
          ownReceipts.set(id, receipts!)
        }
        changed.add(id)
      }
      for (const id of receiptGroups.keys()) {
        if (!Object.hasOwn(state.tasks, id)) {
          receiptGroups.delete(id)
          ownReceipts.delete(id)
        }
      }
      for (const key of createKeys) if (!Object.hasOwn(state.receipts, key)) createKeys.delete(key)
      const sessions = [...changed].map(id => [id, sessionStateText(state.tasks[id]!, receiptGroups.get(id))] as const)
      const header = indexChanged ? headerText(index, state.tombstones) : undefined
      lastTasks = { ...state.tasks }
      lastReceipts = { ...state.receipts }
      lastReceiptsRef = state.receipts
      lastTombstones = state.tombstones ? { ...state.tombstones } : undefined
      done(sessions.length)
      try {
        await files.commit({ sessions, order: ids, ...(header === undefined ? {} : { header }) })
      } catch (error) {
        incomplete = true
        for (const id of moving) misplaced.add(id)
        throw error
      }
      incomplete = false
      if (header !== undefined) durableIndex = new Set(Object.keys(index))
    })
  }

  /** What the index holds once `goneId`, if any, is removed. */
  function currentIndexReceipts(goneId?: string): RuntimeState['receipts'] {
    const index: RuntimeState['receipts'] = {}
    for (const [key, receipt] of Object.entries(lastReceipts)) {
      if (receipt.taskId === goneId || !Object.hasOwn(lastTasks, receipt.taskId) || createKeys.has(key)) index[key] = receipt
    }
    return index
  }

  const committer: SnapshotSessionCommitter = {
    async commitSession(sessionId, task, addedReceipts) {
      if (!owned || !loaded || closed) throw new Error('Runtime store is not open')
      if (!Object.hasOwn(lastTasks, sessionId) || misplaced.has(sessionId)) return false
      let nextOwn: RuntimeState['receipts'] | undefined
      let receiptsJson = receiptGroups.get(sessionId)
      if (addedReceipts) {
        const entries = Object.entries(addedReceipts)
        if (entries.length) {
          const createdKey = createKeyOf(task)
          for (const [key, receipt] of entries) {
            if (receipt.taskId !== sessionId || createKeys.has(key) || key === createdKey) return false
          }
          nextOwn = { ...(ownReceipts.get(sessionId) ?? {}), ...addedReceipts }
          receiptsJson = JSON.stringify(nextOwn)
        }
      }
      await files.commitSession(sessionId, sessionStateText(task, receiptsJson))
      lastTasks[sessionId] = task
      if (nextOwn && receiptsJson !== undefined) {
        ownReceipts.set(sessionId, nextOwn)
        receiptGroups.set(sessionId, receiptsJson)
        for (const [key, receipt] of Object.entries(addedReceipts!)) lastReceipts[key] = receipt
        lastReceiptsRef = undefined
      }
      return true
    },

    async commitCreate(sessionId, task, receiptKey, receipt) {
      await serializedIndex(async () => {
        if (!owned || !loaded || closed) throw new Error('Runtime store is not open')
        const created = sessionId !== undefined && task !== undefined
        // Kept only once it is on disk: a creation that fails leaves nothing of it for a later write.
        const index = { ...currentIndexReceipts(), [receiptKey]: receipt }
        const order = Object.keys(lastTasks)
        await files.commit({
          sessions: created ? [[sessionId, sessionStateText(task, undefined)]] : [],
          order: created ? [...order, sessionId] : order,
          header: headerText(index, lastTombstones),
        })
        if (created) lastTasks[sessionId] = task
        createKeys.add(receiptKey)
        lastReceipts[receiptKey] = receipt
        lastReceiptsRef = undefined
        durableIndex = new Set(Object.keys(index))
      })
    },

    async commitRemove(sessionId, deletedAt) {
      await serializedIndex(async () => {
        if (!owned || !loaded || closed) throw new Error('Runtime store is not open')
        const index = currentIndexReceipts(sessionId)
        const tombstones = { ...lastTombstones, [sessionId]: { deletedAt } }
        await files.commit({
          sessions: [],
          order: Object.keys(lastTasks).filter(id => id !== sessionId),
          header: headerText(index, tombstones),
        })
        delete lastTasks[sessionId]
        ownReceipts.delete(sessionId)
        receiptGroups.delete(sessionId)
        lastTombstones = tombstones
        lastReceiptsRef = undefined
        durableIndex = new Set(Object.keys(index))
      })
    },
  }

  SESSION_COMMITTERS.set(commit, committer)

  return {
    async load() {
      if (closed) throw new Error('Runtime store is closed')
      if (!owned) await acquire()
      try {
        let state: RuntimeState | undefined
        const read = await files.open({
          header: value => headerSchema.parse(value),
          session: (id, value) => {
            const session = sessionSchema.parse(value) as { task: StoredTask; receipts?: RuntimeState['receipts'] }
            if (session.task.summary.id !== id) throw new Error('Task identity mismatch')
            for (const receipt of Object.values(session.receipts ?? {}))
              if (receipt.taskId !== id) throw new Error('Receipt of another session')
            return session
          },
          legacy: text => {
            const value = stateSchema.parse(JSON.parse(text)) as RuntimeState
            for (const [id, task] of Object.entries(value.tasks)) {
              if (task.summary.id !== id) throw new Error('Task identity mismatch')
            }
            checkState(value, new Set())
            for (const [key, receipt] of Object.entries(value.receipts))
              keepUnidentified(Object.hasOwn(value.tasks, receipt.taskId) ? value.tasks[receipt.taskId] : undefined, key, receipt)
            const index: RuntimeState['receipts'] = {}
            const own = new Map<string, RuntimeState['receipts']>()
            for (const [key, receipt] of Object.entries(value.receipts)) {
              if (inIndex(value, key, receipt)) index[key] = receipt
              else groupOf(own, receipt.taskId)[key] = receipt
            }
            return {
              header: headerText(index, value.tombstones),
              sessions: Object.entries(value.tasks).map(([id, task]) => {
                const receipts = own.get(id)
                return [id, sessionStateText(task, receipts && JSON.stringify(receipts))] as const
              }),
            }
          },
          // Before opening tidies anything: a receipt in the index whose session is neither listed nor deleted is damage.
          verify: opened => {
            const header = opened.header as Pick<RuntimeState, 'receipts' | 'tombstones'>
            const assembled: RuntimeState = {
              version: 1,
              tasks: {},
              receipts: { ...header.receipts },
              ...(header.tombstones ? { tombstones: header.tombstones } : {}),
            }
            const held = new Set(opened.held.map(({ id }) => id))
            durableIndex = new Set(Object.keys(header.receipts))
            for (const [key, receipt] of Object.entries(header.receipts))
              if (!header.tombstones || !Object.hasOwn(header.tombstones, receipt.taskId)) createKeys.add(key)
            for (const [id, session] of opened.sessions) {
              assembled.tasks[id] = session.task
              if (!session.receipts) continue
              Object.assign(assembled.receipts, session.receipts)
              ownReceipts.set(id, { ...session.receipts })
              receiptGroups.set(id, JSON.stringify(session.receipts))
              for (const [key, receipt] of Object.entries(session.receipts)) keepUnidentified(session.task, key, receipt)
            }
            for (const [id, session] of opened.sessions)
              for (const [key, receipt] of Object.entries(session.receipts ?? {})) if (inIndex(assembled, key, receipt)) misplaced.add(id)
            checkState(assembled, held)
            state = assembled
            return { removed: Object.keys(header.tombstones ?? {}) }
          },
        })
        state ??= emptyRuntimeState()
        heldIds = read.held.map(({ id }) => id)
        for (const { id, reason } of read.held)
          log(`会话 ${id} 的存储文件${reason === 'missing' ? '不存在' : '无法读取'}，已保留原文件，本次不载入这个会话`)
        for (const path of read.unlisted) log(`会话存储里有一个没有登记的会话文件，已移到 ${path}，没有载入`)
        if (read.migrated) log('会话数据已改为每个会话一个文件，核对无误后已删除原来的单个文件')
        lastTasks = { ...state.tasks }
        lastReceipts = { ...state.receipts }
        lastReceiptsRef = state.receipts
        lastTombstones = state.tombstones ? { ...state.tombstones } : undefined
        loaded = true
        return state
      } catch (error) {
        await this.close()
        if (error instanceof SessionFilesError && error.reason === 'conflict')
          throw new AppError(409, 'store-conflict', `运行数据有两份，没有改动任何一份：${error.message}`)
        throw new AppError(
          500,
          'store-corrupt',
          `运行数据无法读取，原文件已保留：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    commit,
    held() {
      return heldIds
    },
    sizes: () => files.sizes(),
    async close() {
      if (closed) return
      closed = true
      if (!owned) return
      owned = false
      const current = await readFile(lockFile, 'utf8').catch(() => '')
      try {
        const value: unknown = JSON.parse(current)
        if (typeof value === 'object' && value !== null && 'token' in value && value.token === token) await unlink(lockFile)
      } catch (error) {
        if (codeOf(error) !== 'ENOENT' && current !== '') throw error
      }
    },
  }
}
