import type { ServerResponse } from 'node:http'
import { realpath } from 'node:fs/promises'
import { z } from 'zod'
import {
  CHANGE_SCOPES,
  isFileMention,
  opensTurn,
  type ChangedFile,
  type ChangeList,
  type ChangePatch,
  type ChangeScope,
  type DiscardPreview,
  type FileChangeDetail,
  type FileDiff,
  type FileMention,
  type Message,
  type OutputsCleanupResult,
  type RewindPreview,
  type TaskDetail,
  readsProjectFiles,
} from '@latch-code/protocol'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { AppError, type ProjectFolder } from '@latch-code/sdk'
import { ChangesEngine, type BeforeWrite, type ChangesSession } from '../changes/engine.ts'
import { cleanupOutputs, listSessionOutputs, previewOutputsCleanup, type CleanupSelection } from '../changes/outputs.ts'
import type { FileEditHooks } from '../files/index.ts'
import { errorText, json, jsonBody, KIB, safeDecode } from '../http-util.ts'
import { isInsidePath } from '../paths.ts'
import { projectIdOf } from '../session-lifecycle.ts'
import type { Caller, CallerRequest, DeviceCaller, RouteContext, RouteModule } from './registry.ts'

const TASK_PATH = /^\/link\/api\/tasks\/([^/]+)\/changes(?:\/(file|patch|turns|discard|discard\/preview|rewind|rewind\/preview))?$/u
const OUTPUTS_PATH = /^\/link\/api\/tasks\/([^/]+)\/outputs(?:\/(cleanup|cleanup\/preview))?$/u
const TURN_PATH = /^\/link\/api\/tasks\/([^/]+)\/turns\/([^/]+)\/(undo|redo)$/u
const ACTIVE_STATUSES = new Set(['running', 'waiting-approval'])
const WHOLE_FILE_CONTEXT = 100_000
// Explicit cleanup requests carry the full selection. Match the desktop proxy's ordinary JSON limit.
const OUTPUTS_CLEANUP_BODY_LIMIT = 1024 * KIB

const fileSchema = z.custom<FileMention>(isFileMention, '文件引用无效。')
const files = z.array(fileSchema).min(1).max(1000)
const undoSchema = z.strictObject({ requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u) })
const previewSchema = z.strictObject({ files: files.optional() })
const messageId = z.string().min(1).max(256)
const rewindPreviewSchema = z.strictObject({ messageId })
const rewindSchema = z.strictObject({
  messageId,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  confirm: z.string().regex(/^[0-9a-f]{64}$/u),
})
const confirmHash = z.string().regex(/^[0-9a-f]{64}$/u)
const temporaryScope = z.strictObject({ scope: z.literal('temporary') })
const outputsPreviewSchema = z.union([
  z.strictObject({ files }),
  temporaryScope,
  temporaryScope.extend({ offset: z.int().nonnegative(), confirm: confirmHash }),
])
const outputsCleanupSchema = z.strictObject({
  files,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  confirm: confirmHash,
})
const discardSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('turn'), turnId: z.string().min(1).max(256), files }),
  z.strictObject({
    scope: z.literal('uncommitted'),
    files: files.optional(),
    confirm: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
  }),
])

/** The run a turn belongs to, from its first prompt until its end was heard. */
interface OpenRun {
  session: ChangesSession
  runId: string
  /** The message that opened the run: the run's edits are the tool messages after it. */
  opener?: string
  /** Its start is recorded: a run cancelled while it is held settles while that is still under way. */
  begun: Promise<void>
}

/** The edits the run's tool calls report; undefined when its messages cannot be told apart, so nothing is attributed. */
function runEdits(messages: readonly Message[], opener: string | undefined): FileDiff[] | undefined {
  const start = opener === undefined ? -1 : messages.findLastIndex(message => message.id === opener)
  if (start < 0) return undefined
  const after = messages.slice(start + 1)
  const end = after.findIndex(opensTurn)
  return (end < 0 ? after : after.slice(0, end)).flatMap(message => message.tool?.diffs ?? [])
}

/**
 * The turns from the person's message on, oldest first, each by the turn ID its opening message carries. Undefined when
 * one of them carries none, so the record cannot cover it.
 */
function turnsFrom(messages: readonly Message[], messageId: string): string[] | undefined {
  const index = messages.findIndex(message => message.id === messageId)
  const message = messages[index]
  if (!message || message.role !== 'user' || message.steered || message.imported)
    throw new AppError(404, 'change-message-missing', '找不到这条消息，请重新打开会话。')
  const opened = messages.slice(index).filter(opensTurn)
  if (opened.some(item => !item.turnId)) return undefined
  return opened.map(item => item.turnId!)
}

/** Two sessions work in the same place when a folder of one is, or lies inside, a folder of the other. */
function shareFolder(a: readonly ProjectFolder[], b: readonly ProjectFolder[]): boolean {
  const inside = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith('/') ? parent : `${parent}/`)
  return a.some(one => b.some(other => inside(one.path, other.path) || inside(other.path, one.path)))
}

/** The sentence a confirmation shows. */
function discardWarning(plan: Omit<DiscardPreview, 'warning'>): string {
  const parts = [
    ...(plan.restore ? [`把 ${plan.restore} 个文件写回上次提交的内容`] : []),
    ...(plan.remove ? [`删除 ${plan.remove} 个上次提交里没有的文件，包括未跟踪的文件`] : []),
  ]
  const skipped = plan.skipped ? `另有 ${plan.skipped} 个文件不会改动。` : ''
  if (!parts.length) return `没有可以撤销的未提交改动。${skipped}`
  return `这会${parts.join('，并')}。这些改动不在任何提交里，这个操作无法撤销。${skipped}`
}

function queryOf(url: string | undefined): { scope: ChangeScope; turnId?: string; params: URLSearchParams } {
  const params = new URL(url ?? '/', 'http://latch.invalid').searchParams
  const scope = params.get('scope') ?? 'turn'
  if (!CHANGE_SCOPES.includes(scope as ChangeScope)) throw new AppError(400, 'change-scope-invalid', '改动范围无效。')
  const turnId = params.get('turn') ?? undefined
  return { scope: scope as ChangeScope, ...(turnId ? { turnId } : {}), params }
}

/** The image digests a reader says it holds (`held=<sha256>,<sha256>`): a file has two sides, so two at most. */
function heldImagesOf(value: string | null): string[] {
  if (!value) return []
  return value
    .split(',', 3)
    .slice(0, 2)
    .filter(digest => /^[0-9a-f]{64}$/u.test(digest))
}

async function fileDetail(request: Parameters<ChangesEngine['file']>[0], changes: ChangesEngine): Promise<FileChangeDetail> {
  const detail = await changes.file(request)
  return detail.hunks ? { ...detail, revision: sha256Hex(canonicalJson(detail)) } : detail
}

/** The changes routes, and what the person's file edits need from the engine and the open runs. */
export type ChangeRoutes = RouteModule & {
  edits: Pick<FileEditHooks, 'turnRunning' | 'record'>
  /** Clean the confirmed temporary outputs while their session's records are still available. */
  cleanupTemporary(
    caller: DeviceCaller,
    sessionId: string,
    confirm: string,
    requestId: string,
    recheckDeletion: () => void,
    selectedWorktrees: readonly string[],
  ): Promise<OutputsCleanupResult>
  /**
   * The files a session's own turns changed (session scope, without what changed between its turns), for an Agent's
   * result cards and 资料库; undefined when the record cannot say. The caller has checked the device may see them.
   */
  sessionFiles(sessionId: string, requireComplete?: boolean): Promise<ChangedFile[] | undefined>
  /** The same whole-file diff the changes panel reads, through its file-scope checks. */
  sideQuestionFile(
    caller: DeviceCaller,
    sessionId: string,
    scope: ChangeScope,
    turnId: string | undefined,
    file: FileMention,
  ): Promise<FileChangeDetail>
  /** A run of the session is open or its changes are still being put on record: its turn's files are not all there yet. */
  recording(sessionId: string): boolean
  /**
   * Whether one of the session's own settled turns changed files and is not undone, as the changes record says once
   * the latest settled run is on it: what lets a session in a shared folder hold its work on the board. False when the
   * record cannot say.
   */
  changed(sessionId: string): Promise<boolean>
  /** Host-computed file and line counts from the session's Git snapshot; undefined when unavailable. */
  sessionTotals(sessionId: string): Promise<{ files: number; added: number; removed: number } | undefined>
  /** Diff list and patch of a session or turn for cross-agent review; undefined when the session has no folder record. */
  reviewDiff(sessionId: string, scope: 'session' | 'turn', turnId?: string): Promise<{ list: ChangeList; patch: ChangePatch } | undefined>
}

export function createChangeRoutes(context: RouteContext): ChangeRoutes {
  const { audited, actorOf, devices, hub, lifecycle, limits, log, recheck, refresh, requireLocal, sessionRoots } = context
  const requireScope: RouteContext['requireScope'] = context.requireScope
  const opened = (async () => {
    const engine = await ChangesEngine.open({
      dataDir: context.dataDir,
      protectedPaths: context.guardedPaths,
      ...(context.managedHome ? { managedHome: context.managedHome } : {}),
      now: context.clock,
      log,
    })
    // A stop ends the runs it finds open, without a `runSettled`, here or in the next process.
    await engine.recover()
    return engine
  })()
  opened.catch((error: unknown) => log(`改动记录无法打开：${errorText(error)}`))
  const engine = () => opened.catch(() => Promise.reject(new AppError(503, 'change-unavailable', '改动记录暂时不可用。')))

  const open = new Map<string, OpenRun>()
  /** A run's settlement under way, which the session's next run waits for: it would otherwise find the run still open. */
  const settling = new Map<string, Promise<void>>()
  const pendingCleanups = new Map<string, string>()
  const cleanupReceipts = new Map<string, { hash: string; result: OutputsCleanupResult }>()

  /** Told once both turns are on record; no run waits for this. */
  async function noteOverlap(run: OpenRun, others: readonly OpenRun[]): Promise<void> {
    try {
      await run.begun
      const changes = await engine()
      await changes.noteOtherSessions({ session: run.session, turnId: run.runId, others: others.map(other => other.session.id) })
      refresh(run.session.id)
      for (const other of others) {
        await other.begun
        await changes.noteOtherSessions({ session: other.session, turnId: other.runId, others: [run.session.id] })
        refresh(other.session.id)
      }
    } catch (error) {
      log(`会话 ${run.session.id} 的并行记录没有写入：${errorText(error)}`)
    }
  }

  lifecycle.on('runStarted', ({ sessionId, projectId, runId, folders }) => {
    const session: ChangesSession = { id: sessionId, projectId, folders }
    const previous = settling.get(sessionId)
    const run: OpenRun = { session, runId, begun: Promise.resolve() }
    // Two runs overlap exactly when one starts while the other is open, so looking here finds every pair once.
    const others = [...open.values()].filter(other => other.session.id !== sessionId && shareFolder(other.session.folders, folders))
    open.set(sessionId, run)
    let read = () => {}
    const filesRead = new Promise<void>(resolve => (read = resolve))
    run.begun = (async () => {
      await previous
      const [turn] = await Promise.all([
        hub.detailRows(sessionId, 'last-turn').catch(() => undefined),
        engine().then(changes => changes.beginTurn({ session, turnId: runId, read })),
      ])
      run.opener = turn?.messages.findLast(opensTurn)?.id
      refresh(sessionId)
    })()
    if (others.length) void noteOverlap(run, others)
    const recorded = run.begun.catch((error: unknown) => log(`会话 ${sessionId} 这一轮开始时的文件没有记录：${errorText(error)}`))
    // The turn waits until the files it could change have been read, not for their record on disk.
    return Promise.race([filesRead, recorded])
  })
  lifecycle.on('runSettled', ({ sessionId, runId, outcome }) => {
    const run = open.get(sessionId)
    if (run?.runId !== runId) return undefined
    open.delete(sessionId)
    const settled = (async () => {
      await run.begun.catch(() => {})
      const detail = await hub.detail(sessionId).catch(() => undefined)
      const edits = detail && runEdits(detail.messages, run.opener)
      await (await engine()).settleTurn({ session: run.session, turnId: runId, outcome, ...(edits ? { edits } : {}) })
      refresh(sessionId)
    })()
      .catch((error: unknown) => log(`会话 ${sessionId} 这一轮的改动没有记录：${errorText(error)}`))
      .finally(() => {
        if (settling.get(sessionId) === settled) settling.delete(sessionId)
      })
    settling.set(sessionId, settled)
    return settled
  })
  lifecycle.on('sessionDeleted', async ({ sessionId, projectId }) => {
    open.delete(sessionId)
    await (await engine()).deleteSession({ id: sessionId, projectId })
  })
  lifecycle.on('hostStopping', async () => {
    open.clear()
    await (await engine()).close()
  })

  hub.notePrompts(async (sessionId, requestId, signal) => {
    const { workspaceId } = await hub.summary(sessionId)
    return (await engine()).noteFor({ session: { id: sessionId, projectId: projectIdOf({ workspaceId }) }, requestId, signal })
  })

  /** The session as the engine needs it; a session whose folders left its project has no changes to show or write. */
  async function sessionOf(sessionId: string): Promise<{ session: ChangesSession; active: boolean }> {
    const roots = await sessionRoots(sessionId)
    if (!roots) throw new AppError(404, 'task-not-found', '找不到这个会话。')
    if (roots === 'removed') throw new AppError(409, 'workspace-changed', '这个会话使用的文件夹已不在项目中或找不到了。')
    const summary = await hub.summary(sessionId)
    const folders: ProjectFolder[] = roots
    return { session: { id: sessionId, projectId: projectIdOf(summary), folders }, active: ACTIVE_STATUSES.has(summary.status) }
  }

  /** Browsing a session's folders: diffs show files no message mentioned. */
  function assertFilesVisible(caller: DeviceCaller, scope: 'view' | 'run'): void {
    recheck(caller, scope)
    if (!readsProjectFiles(devices.get(caller.device.id)?.dataScope))
      throw new AppError(403, 'file-scope', '这台设备的数据范围不包括会话文件夹中的文件')
  }

  async function writable(caller: DeviceCaller, sessionId: string): Promise<ChangesSession> {
    assertFilesVisible(caller, 'run')
    limits.classC.take(caller.device.id)
    await context.assertSessionInput(caller, sessionId)
    const { session, active } = await sessionOf(sessionId)
    if (active) throw new AppError(409, 'change-running', '会话运行中，结束后才能撤销。')
    return session
  }

  /** The audit record, written first; the engine writes nothing when this throws. */
  function auditFirst(caller: DeviceCaller, confirm?: string): BeforeWrite {
    return async plan => {
      assertFilesVisible(caller, 'run')
      if (confirm !== undefined && plan.planHash !== confirm)
        throw new AppError(
          409,
          'change-confirm-stale',
          plan.action === 'rewind' ? '这些文件已变化，请重新确认。' : '未提交的改动已变化，请重新确认。',
        )
      const { action, sessionId, turnId, scope, restore, remove, skipped, planHash } = plan
      const counts = { sessionId, restore, remove, skipped, planHash }
      const actor = actorOf(caller)
      if (action === 'discard')
        await audited({
          action: 'change.discard',
          actor,
          target: sessionId,
          detail: { ...counts, scope: scope!, ...(turnId ? { turnId } : {}) },
        })
      else
        await audited({
          action: action === 'undo' ? 'change.undo' : action === 'redo' ? 'change.redo' : 'change.rewind',
          actor,
          target: sessionId,
          detail: { ...counts, turnId: turnId! },
        })
    }
  }

  async function reads(res: ServerResponse, caller: DeviceCaller, sessionId: string, part: string | undefined, url: string | undefined) {
    assertFilesVisible(caller, 'view')
    limits.files.take(caller.device.id)
    const { session } = await sessionOf(sessionId)
    const changes = await engine()
    const answer = async () => {
      if (part === 'turns') return { turns: await changes.turns({ session }) }
      const { scope, turnId, params } = queryOf(url)
      const target = { session, scope, ...(turnId ? { turnId } : {}) }
      if (part === 'patch') return changes.patch(target)
      if (part !== 'file') return changes.list(target)
      const file = { root: params.get('root') ?? session.folders[0]?.id ?? '', path: params.get('path') ?? '' }
      if (!isFileMention(file)) throw new AppError(400, 'change-file-invalid', '文件引用无效。')
      const lines = params.get('context')
      const heldImages = heldImagesOf(params.get('held'))
      return fileDetail(
        {
          ...target,
          file,
          ...(lines === null ? {} : { context: Math.min(Number(lines), WHOLE_FILE_CONTEXT) }),
          ...(heldImages.length > 0 ? { heldImages } : {}),
        },
        changes,
      )
    }
    const body = await answer()
    assertFilesVisible(caller, 'view')
    if (part === 'file' && body && typeof body === 'object' && 'revision' in body && typeof body.revision === 'string') {
      const tag = `"${body.revision.slice(0, 32)}"`
      if (res.req?.headers['if-none-match'] === tag) {
        res.writeHead(304, { etag: tag, 'cache-control': 'private, no-store' })
        res.end()
        return
      }
      res.setHeader('etag', tag)
    }
    json(res, body)
  }

  /** Room readers and deletion previews don't subscribe to file observation settling after the reply. */
  async function settledOutputDetail(id: string, res: ServerResponse, authorize: () => void): Promise<TaskDetail> {
    let wake!: () => void
    let stopped = false
    const stop = () => {
      stopped = true
      wake()
    }
    const unsubscribe = hub.subscribe(changed => {
      if (changed === id) wake()
    })
    const timer = setTimeout(stop, 4000)
    res.once('close', stop)
    try {
      while (!stopped) {
        // Arm before reading so a settlement during the read cannot be missed.
        const changed = new Promise<void>(resolve => {
          wake = resolve
        })
        authorize()
        const detail = await hub.detail(id)
        if (ACTIVE_STATUSES.has(detail.summary.status) || !detail.messages.some(message => message.outputsPending)) return detail
        await changed
      }
      throw new AppError(409, 'change-unavailable', '生成文件还在核对，请稍后重试。')
    } finally {
      clearTimeout(timer)
      res.off('close', stop)
      unsubscribe()
    }
  }

  async function outputContext(session: ChangesSession, settled?: TaskDetail) {
    const [detail, changes] = await Promise.all([settled ?? hub.detail(session.id), engine()])
    return {
      sessionId: session.id,
      folders: session.folders,
      messages: detail.messages,
      protectedPaths: context.guardedPaths,
      ...(context.managedHome ? { managedHome: context.managedHome } : {}),
      ...(changes.gitReader ? { git: changes.gitReader } : {}),
    }
  }

  async function clean(
    caller: DeviceCaller,
    sessionId: string,
    wanted: CleanupSelection,
    confirm: string,
    requestId: string,
    recheckDeletion?: () => void,
    selectedWorktrees?: readonly string[],
  ): Promise<OutputsCleanupResult> {
    const session = await writable(caller, sessionId)
    const replayKey = `${caller.device.id}\n${requestId}`
    // The same preview can defer different outputs to whole-worktree removal.
    const hash = sha256Hex(canonicalJson([sessionId, confirm, wanted, selectedWorktrees?.toSorted() ?? []]))
    const cached = cleanupReceipts.get(replayKey)
    const prior = cached?.hash ?? pendingCleanups.get(replayKey)
    if (prior && prior !== hash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的清理操作。')
    if (cached) return { ...cached.result, replay: true }
    if (prior) throw new AppError(409, 'request-in-progress', '同一个请求正在处理。')
    pendingCleanups.set(replayKey, hash)
    try {
      const recheck = () => {
        assertFilesVisible(caller, 'run')
        recheckDeletion?.()
      }
      let removed = 0
      const result = await cleanupOutputs({
        ...(await outputContext(session)),
        wanted,
        confirm,
        selectedWorktrees,
        beforeWrite: async plan => {
          recheck()
          await audited({ action: 'change.outputs-clean', actor: actorOf(caller), target: sessionId, detail: plan })
        },
        recheck,
        ...(recheckDeletion
          ? {
              onRemoved: (count: number) => {
                removed = count
              },
            }
          : {}),
      }).catch(async (cause: unknown) => {
        if (!removed) throw cause
        await context.assertSessionInput(caller, sessionId)
        assertFilesVisible(caller, 'run')
        const failure = cause instanceof AppError ? cause : new AppError(500, 'internal-error', '临时文件未全部清理。')
        throw new AppError(failure.status, failure.code, failure.message, { ...failure.details, temporaryOutputsPartiallyRemoved: removed })
      })
      cleanupReceipts.set(replayKey, { hash, result })
      if (cleanupReceipts.size > 512) cleanupReceipts.delete(cleanupReceipts.keys().next().value!)
      refresh(session.id)
      return result
    } finally {
      pendingCleanups.delete(replayKey)
    }
  }

  async function route(request: CallerRequest): Promise<boolean> {
    const { req, res, path, method } = request
    const caller: Caller = request.caller
    const turn = TURN_PATH.exec(path)
    if (turn && method === 'POST') {
      requireScope(caller, 'run')
      const input = undoSchema.parse(await jsonBody(req))
      const session = await writable(caller, safeDecode(turn[1]!))
      const changes = await engine()
      const request = { session, turnId: safeDecode(turn[2]!), requestId: input.requestId, beforeWrite: auditFirst(caller) }
      const receipt = turn[3] === 'undo' ? await changes.undoTurn(request) : await changes.redoTurn(request)
      json(res, receipt)
      refresh(session.id)
      return true
    }
    const outputsMatch = OUTPUTS_PATH.exec(path)
    if (outputsMatch) {
      const sessionId = safeDecode(outputsMatch[1]!),
        sub = outputsMatch[2]
      if (method === 'GET' && sub === undefined) {
        requireScope(caller, 'view')
        const room = hub.roomOf(sessionId)
        const wasPrivate = !!room || hub.agentPrivate(sessionId)
        const authorize = () => {
          assertFilesVisible(caller, 'view')
          if ((wasPrivate || hub.agentPrivate(sessionId)) && devices.get(caller.device.id)?.dataScope !== 'all')
            throw new AppError(403, 'agent-scope-required', '设备的数据范围已改变，请重新同步。')
          if (room && hub.roomOf(sessionId)?.roomId !== room.roomId) throw new AppError(404, 'task-not-found', '找不到这个会话。')
        }
        authorize()
        limits.files.take(caller.device.id)
        const settled = room ? await settledOutputDetail(sessionId, res, authorize) : undefined
        const { session } = await sessionOf(sessionId)
        authorize()
        const body = await listSessionOutputs(await outputContext(session, settled))
        authorize()
        json(res, body)
        return true
      }
      if (method === 'POST' && sub === 'cleanup/preview') {
        requireScope(caller, 'run')
        const input = outputsPreviewSchema.parse(await jsonBody(req, OUTPUTS_CLEANUP_BODY_LIMIT))
        const session = await writable(caller, sessionId)
        const wanted = 'scope' in input ? input.scope : input.files
        const settled =
          wanted === 'temporary' ? await settledOutputDetail(sessionId, res, () => assertFilesVisible(caller, 'run')) : undefined
        if (settled) {
          await context.assertSessionInput(caller, sessionId)
          if (ACTIVE_STATUSES.has(settled.summary.status)) throw new AppError(409, 'change-running', '会话运行中，结束后才能清理。')
        }
        const preview = await previewOutputsCleanup({
          ...(await outputContext(session, settled)),
          wanted,
          ...('offset' in input ? { page: { offset: input.offset, confirm: input.confirm } } : {}),
        })
        assertFilesVisible(caller, 'run')
        json(res, preview)
        return true
      }
      if (method === 'POST' && sub === 'cleanup') {
        requireScope(caller, 'run')
        const input = outputsCleanupSchema.parse(await jsonBody(req, OUTPUTS_CLEANUP_BODY_LIMIT))
        json(res, await clean(caller, sessionId, input.files, input.confirm, input.requestId))
        return true
      }
      return false
    }
    const task = TASK_PATH.exec(path)
    if (!task) return false
    const sessionId = safeDecode(task[1]!),
      part = task[2]
    if (method === 'GET' && (part === undefined || part === 'file' || part === 'patch' || part === 'turns')) {
      requireScope(caller, 'view')
      await reads(res, caller, sessionId, part, req.url)
      return true
    }
    if (method !== 'POST') return false
    if (part === 'discard/preview') {
      requireScope(caller, 'run')
      requireLocal(caller)
      const input = previewSchema.parse(await jsonBody(req))
      const session = await writable(caller, sessionId)
      const plan = await (await engine()).previewDiscard({ session, ...(input.files ? { files: input.files } : {}) })
      json(res, { ...plan, warning: discardWarning(plan) } satisfies DiscardPreview)
      return true
    }
    if (part === 'rewind/preview') {
      requireScope(caller, 'run')
      const input = rewindPreviewSchema.parse(await jsonBody(req))
      const session = await writable(caller, sessionId)
      const turnIds = turnsFrom((await hub.detailRows(sessionId, 'spoken')).messages, input.messageId)
      const preview: RewindPreview = turnIds
        ? await (await engine()).previewRewind({ session, turnIds })
        : { available: false, reason: 'not-recorded' }
      assertFilesVisible(caller, 'run')
      json(res, preview)
      return true
    }
    if (part === 'rewind') {
      requireScope(caller, 'run')
      const input = rewindSchema.parse(await jsonBody(req))
      const session = await writable(caller, sessionId)
      const turnIds = turnsFrom((await hub.detailRows(sessionId, 'spoken')).messages, input.messageId)
      if (!turnIds) throw new AppError(409, 'change-not-recorded', '这一条之后有的轮次没有改动记录，文件退不回这一条之前。')
      const receipt = await (
        await engine()
      ).rewind({
        session,
        messageId: input.messageId,
        turnIds,
        requestId: input.requestId,
        beforeWrite: auditFirst(caller, input.confirm),
      })
      json(res, receipt)
      refresh(session.id)
      return true
    }
    if (part === 'discard') {
      requireScope(caller, 'run')
      const input = discardSchema.parse(await jsonBody(req))
      if (input.scope === 'uncommitted') {
        // Nothing brings these files back, so for now this stays on this computer.
        requireLocal(caller)
        if (input.confirm === undefined) throw new AppError(409, 'change-confirm-required', '这个操作会删除文件且无法撤销，请先确认。')
      }
      const session = await writable(caller, sessionId)
      const target =
        input.scope === 'turn'
          ? { scope: 'turn' as const, turnId: input.turnId, files: input.files }
          : { scope: 'uncommitted' as const, ...(input.files ? { files: input.files } : {}) }
      const confirm = input.scope === 'uncommitted' ? input.confirm : undefined
      json(res, await (await engine()).discard({ session, target, beforeWrite: auditFirst(caller, confirm) }))
      refresh(session.id)
      return true
    }
    return false
  }

  /** A folder of a run holds the file; folders compare by their real paths, as the file's is. */
  async function runsIn(run: OpenRun, realPath: string): Promise<boolean> {
    for (const folder of run.session.folders) {
      const real = await realpath(folder.path).catch(() => folder.path)
      if (isInsidePath(realPath, real)) return true
    }
    return false
  }

  const edits: ChangeRoutes['edits'] = {
    async turnRunning(sessionId, realPath, wait) {
      if (ACTIVE_STATUSES.has((await hub.summary(sessionId)).status)) return true
      for (const run of open.values()) if (run.session.id === sessionId || (await runsIn(run, realPath))) return true
      // A turn that just ended is still being recorded; the edit waits for it, so it lands after the turn's end.
      const recording = settling.get(sessionId)
      if (recording && wait) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([recording, new Promise(done => (timer = setTimeout(done, 15_000)))])
        clearTimeout(timer)
      }
      return settling.has(sessionId)
    },
    async record(sessionId, file, write) {
      const summary = await hub.summary(sessionId)
      const result = await (await engine()).personEdit({ session: { id: sessionId, projectId: projectIdOf(summary) }, file, write })
      refresh(sessionId)
      return result
    },
  }

  /** Turns of a session whose files are read, newest first: an Agent's 资料库 looks at what its turns did, not at the folder. */
  const TURNS_READ = 20
  /** Settled turns' files, by session and turn, the oldest dropped first. */
  const TURN_CACHE = 2000
  const turnFiles = new Map<string, ChangedFile[]>()
  async function sessionFiles(sessionId: string, requireComplete = false): Promise<ChangedFile[] | undefined> {
    try {
      if (requireComplete) await settling.get(sessionId)
      const { session } = await sessionOf(sessionId)
      const changes = await engine()
      // Each turn against its own end: what changed in the shared folder between turns, by anyone, is not this session's.
      // A turn another session ran beside in the same folder cannot say whose its files are: none of them is shown.
      const history = await changes.turns({ session })
      if (requireComplete) {
        // A quiet patrol needs affirmative evidence, not the absence of attributable files.
        if (open.has(sessionId) || settling.has(sessionId)) return undefined
        if (!history.length) {
          // Standard chat has no file tools and does not start a file watcher.
          const summary = await hub.summary(sessionId)
          return summary.harnessId === 'standard' && summary.mode === 'chat' ? [] : undefined
        }
        if (history.some(turn => turn.state !== 'settled' || turn.files === undefined || turn.otherSessions?.length || turn.undone))
          return undefined
        if (history.every(turn => turn.files === 0)) {
          // A count alone cannot distinguish an empty snapshot from an incomplete walk.
          for (const turn of history) {
            const list = await changes.list({ session, scope: 'turn', turnId: turn.turnId })
            if (
              list.partial
              || list.unavailable
              || list.running
              || list.notCovered?.length
              || list.otherSessions?.length
              || list.files.length
            )
              return undefined
          }
          return []
        }
      }
      const turns = history.filter(turn => turn.state === 'settled' && !turn.undone && turn.files && !turn.otherSessions?.length)
      const files = new Map<string, ChangedFile>()
      for (const turn of turns.toReversed().slice(0, TURNS_READ)) {
        // A settled turn's record does not change: each is read once, not on every page or card.
        const key = `${sessionId}\n${turn.turnId}`
        let listed = turnFiles.get(key)
        if (!listed) {
          listed = (await changes.list({ session, scope: 'turn', turnId: turn.turnId })).files
          turnFiles.set(key, listed)
          if (turnFiles.size > TURN_CACHE) turnFiles.delete(turnFiles.keys().next().value!)
        }
        for (const file of listed) if (!files.has(`${file.root}\n${file.path}`)) files.set(`${file.root}\n${file.path}`, file)
      }
      return [...files.values()]
    } catch {
      return undefined
    }
  }

  async function changed(sessionId: string): Promise<boolean> {
    try {
      await settling.get(sessionId)
      const { workspaceId } = await hub.summary(sessionId)
      const turns = await (await engine()).turns({ session: { id: sessionId, projectId: projectIdOf({ workspaceId }), folders: [] } })
      return turns.some(turn => turn.state === 'settled' && !turn.undone && (turn.files ?? 0) > 0)
    } catch {
      return false
    }
  }

  async function sessionTotals(sessionId: string): Promise<{ files: number; added: number; removed: number } | undefined> {
    try {
      await settling.get(sessionId)
      const { session } = await sessionOf(sessionId)
      const { totals } = await (await engine()).list({ session, scope: 'session' })
      return { files: totals.files, added: totals.add, removed: totals.del }
    } catch {
      return undefined
    }
  }

  const recording = (sessionId: string) => open.has(sessionId) || settling.has(sessionId)

  return {
    route,
    features: () => ({ changes: true }),
    edits,
    sessionFiles,
    async sideQuestionFile(caller, sessionId, scope, turnId, file) {
      assertFilesVisible(caller, 'view')
      if (!isFileMention(file)) throw new AppError(400, 'change-file-invalid', '文件引用无效。')
      limits.files.take(caller.device.id)
      const { session } = await sessionOf(sessionId)
      const result = await fileDetail({ session, scope, ...(turnId ? { turnId } : {}), file, context: WHOLE_FILE_CONTEXT }, await engine())
      assertFilesVisible(caller, 'view')
      return result
    },
    recording,
    changed,
    sessionTotals,
    async reviewDiff(sessionId, scope, turnId) {
      try {
        await settling.get(sessionId)
        const { session } = await sessionOf(sessionId)
        const changes = await engine()
        const [list, patch] = await Promise.all([
          changes.list({ session, scope, ...(turnId ? { turnId } : {}) }),
          changes.patch({ session, scope, ...(turnId ? { turnId } : {}) }),
        ])
        return { list, patch }
      } catch {
        return undefined
      }
    },
    cleanupTemporary: (caller, sessionId, confirm, requestId, recheckDeletion, selectedWorktrees) =>
      clean(caller, sessionId, 'temporary', confirm, requestId, recheckDeletion, selectedWorktrees),
  }
}
