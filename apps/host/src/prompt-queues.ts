import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { mentionsConversationReference } from './conversation-references.ts'
import { modelEffort } from './config.ts'
import type { TaskHead } from './hub.ts'
import {
  DATA_SCOPES,
  LISTENER_CLASSES,
  SEND_LATER_MAX_MS,
  SESSION_PROMPT_CHARS,
  codeContextStart,
  isNativeListener,
  refusedBeforeAccepting,
  type AttachmentRef,
  type Message,
  type QueuedPromptContent,
  type DataScope,
  type ListenerClass,
  type ModelRef,
  type PromptQueueItem,
  type TaskDetail,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'

const ACTIVE = new Set(['running', 'waiting-approval'])
const VISIBLE = new Set(['waiting', 'timed', 'parked', 'dropped', 'sending', 'uncertain'])
/** The limits a timed item waits for name whole minutes: it is sent this long after its time. */
const TIMED_MARGIN_MS = 30_000
/** Later than this (this Mac slept, or the Host was off) a person decides whether it is still to be sent. */
const TIMED_LATE_MS = 12 * 60 * 60 * 1000
/** A timer stands still while this Mac sleeps, so the clock is read again at least this often. */
const CLOCK_MS = 30_000
const MAX_RECEIPTS = 100_000
const RECEIPTS_PER_DEVICE = 10_000
const CONTINUE_QUEUE = '发送第一条后，后续消息将依次发送'
export const SESSION_ARCHIVED = '会话已归档'
/** Refusals that leave an item in the queue for a person to go on with, and what its row then says. */
const PARKING_REFUSALS = new Map([
  ['queue-paused', CONTINUE_QUEUE],
  ['queue-context-changed', 'Agent 的设置已改变，请移除此项后重新加入队列'],
  ['session-archived', SESSION_ARCHIVED],
])
const NEXT_RUN_PREFIX = '>'
const EMPTY_RUN_ANCHOR_PREFIX = '>\n'

function emptyRunState(summary: { status?: string | undefined; runOutcome?: string | undefined }): string {
  return `${summary.status ?? ''}:${summary.runOutcome ?? ''}`
}

function nextRunWait(summary: { runId?: string | undefined; status?: string | undefined; runOutcome?: string | undefined }): string {
  return summary.runId ? `${NEXT_RUN_PREFIX}${summary.runId}` : `${EMPTY_RUN_ANCHOR_PREFIX}${emptyRunState(summary)}`
}

function isNextRunWait(waitRunId: string): boolean {
  return waitRunId.startsWith(NEXT_RUN_PREFIX)
}

function sameIdleWaitAnchor(
  waitRunId: string,
  summary: { runId?: string | undefined; status?: string | undefined; runOutcome?: string | undefined },
): boolean {
  if (!waitRunId.startsWith(NEXT_RUN_PREFIX)) return false
  if (waitRunId.startsWith(EMPTY_RUN_ANCHOR_PREFIX)) {
    return !summary.runId && waitRunId.slice(EMPTY_RUN_ANCHOR_PREFIX.length) === emptyRunState(summary)
  }
  return (summary.runId ?? '') === waitRunId.slice(NEXT_RUN_PREFIX.length)
}

function willDispatchByItself(item: Record): boolean {
  return item.state === 'sending' || (item.state === 'waiting' && !isNextRunWait(item.waitRunId))
}
const attachmentIds = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{22}$/u))
  .min(1)
  .max(8)
const id = z.string().min(1).max(256)
const MAX_COAUTHORS = 256
/** Refused, never cut: a device left out would no longer count as one that wrote the text. */
function checkedCoauthors(coauthors: readonly string[] | undefined): string[] | undefined {
  if (coauthors && coauthors.length > MAX_COAUTHORS)
    throw new AppError(400, 'queue-item-invalid', `写过这条排队内容的设备超过 ${MAX_COAUTHORS} 台，不能排队或修改。`)
  return coauthors?.length ? [...coauthors] : undefined
}
const actorSchema = z.strictObject({
  deviceId: id,
  listener: z.enum(LISTENER_CLASSES),
  dataScope: z.enum(DATA_SCOPES),
  nativeWindowHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
})
const uploadSchema = z.strictObject({ actor: actorSchema, requestId: z.string().uuid(), ids: attachmentIds })
type QueueUpload = z.infer<typeof uploadSchema>
interface QueueSource extends QueueActor {
  editedUploads?: QueueUpload[] | undefined
}

function retainedUploads(source: QueueSource, ids: readonly string[]): QueueUpload[] {
  return (source.editedUploads ?? []).flatMap(group => {
    const kept = group.ids.filter(id => ids.includes(id))
    return kept.length ? [{ ...group, ids: kept }] : []
  })
}

/** Old entries claim all files with the original device and request. Each edit reserves its new files separately. */
export function queueUploads(source: QueueSource, ids: readonly string[], requestId: string): QueueUpload[] {
  const edits = retainedUploads(source, ids)
  const original = ids.filter(id => !edits.some(group => group.ids.includes(id)))
  return original.length ? [{ actor: source, requestId, ids: original }, ...edits] : edits
}

const recordSchema = z.strictObject({
  id,
  sessionId: id,
  deviceId: id,
  listener: z.enum(LISTENER_CLASSES),
  dataScope: z.enum(DATA_SCOPES),
  nativeWindowHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  editor: actorSchema.optional(),
  /** Other devices whose words the text carries (review notes): a device-input grant needs each of them, at sending too. */
  coauthors: z.array(id).min(1).max(MAX_COAUTHORS).optional(),
  binding: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  requestId: z.string().uuid(),
  sendRequestId: z.string().uuid(),
  /** Distinguishes a steer into this turn from a new prompt, including after a crash. */
  steerRunId: z.string().min(1).max(128).optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
  text: z.string().max(SESSION_PROMPT_CHARS).optional(),
  teamRequest: z.literal(true).optional(),
  attachmentIds: attachmentIds.optional(),
  editedUploads: z.array(uploadSchema).max(8).optional(),
  queuedAt: z.string().datetime(),
  /**
   * `timed` waits for `sendAt` and for no turn. It stands beside the session's order, so it holds nothing back and no
   * restart pauses it, until it is sent or goes on as one of the others.
   */
  state: z.enum(['waiting', 'timed', 'parked', 'dropped', 'sending', 'uncertain', 'sent', 'removed']),
  /** Only a `timed` item goes by it. */
  sendAt: z.string().datetime().optional(),
  waitRunId: z.string().max(200),
  orderRevision: z.number().int().nonnegative().optional(),
  contentRevision: z.number().int().nonnegative().optional(),
  reason: z.string().max(200).optional(),
  model: z
    .strictObject({ providerId: z.string().min(1).max(64), model: z.string().min(1).max(200), effort: modelEffort.optional() })
    .optional(),
})
const fileSchema = z.strictObject({ version: z.literal(1), items: z.array(recordSchema).max(MAX_RECEIPTS) })
type Record = z.infer<typeof recordSchema>

const dueAt = (item: Record): number => Date.parse(item.sendAt!) + TIMED_MARGIN_MS

function completedRun(detail: TaskHead, waitRunId: string): boolean {
  return !!waitRunId && detail.summary.runId === waitRunId && detail.summary.runOutcome === 'completed' && !detail.approvals.length
}
/** The run an item now waits for: the last of the turns the Harness went on with by itself after the one it was queued in. */
function waitedRun(messages: readonly Message[], waitRunId: string): string {
  let runId = waitRunId
  for (const { ownTurn, turnId } of messages) if (turnId && runId && ownTurn?.after === runId) runId = turnId
  return runId
}

// Previously stored queue reasons must not send the user looking for a device-specific confirmation.
function shownReason(reason: string): string {
  switch (reason) {
    case '验证窗口已变化，请检查后重新加入队列':
    case '请在原手机上核对后发送或引导':
    case '原授权已变化，队列已暂停':
    case '队列已暂停，请确认后发送':
    case '请先核对队首消息再继续发送':
      return CONTINUE_QUEUE
    case 'Host 已重启，请确认后发送':
      return 'Host 已重启，请确认队列'
    case '排队保存结果未确认，请确认后发送':
      return '排队保存结果未确认，请确认队列'
    case '上一轮没有完成，请确认后发送':
      return '上一轮没有完成，请确认队列'
    case 'Host 已停止，请确认后发送':
      return 'Host 已停止，请确认队列'
    case '上一条未确认送达，请确认后发送':
      return '上一条未确认送达，请确认队列'
    case '部分设备缺少当前权限档位所需的审批权限，请检查后发送':
      return '部分设备缺少当前权限档位所需的审批权限，请检查队列'
    case '无法确认本轮进度，请核对后继续发送':
      return '无法确认本轮进度，请核对队列'
    case '发送未被接受，请检查后重试这一项':
      return '发送未被接受，请检查队列'
    default:
      return reason
  }
}

// Only writers of an already admitted item may outlive the old reading window. The operator's
// request (including when it comes from the same device) is always checked with its own window.
const queuedDelivery = Symbol('queuedDelivery')
export function isQueuedDeliveryWriter(actor: QueueActor): boolean {
  return actor[queuedDelivery] === true
}
function deliveryWriters(item: Record): Record {
  const stored = <T extends QueueActor>(actor: T): T =>
    isNativeListener(actor.listener) && actor.nativeWindowHash ? { ...actor, [queuedDelivery]: true } : actor
  return {
    ...stored(item),
    editor: item.editor && stored(item.editor),
    editedUploads: item.editedUploads?.map(group => ({ ...group, actor: stored(group.actor) })),
  }
}

async function receivedSteer(item: Record, detail: TaskDetail, options: QueueOptions): Promise<boolean> {
  const received = detail.messages.some(
    message =>
      message.role === 'user'
      && message.steered
      && message.requestId === item.sendRequestId
      && (!item.attachmentIds
        || (message.attachments?.length === item.attachmentIds.length
          && item.attachmentIds.every((attachmentId, index) => message.attachments?.[index]?.id === attachmentId))),
  )
  if (!received || !item.attachmentIds) return received
  if (!options.bindAttachments) return false
  try {
    for (const group of queueUploads(item, item.attachmentIds, item.requestId))
      await options.bindAttachments(group.actor, item.sessionId, group.ids)
    return true
  } catch {
    // Keep the upload claimed and retry publication from the same message.
    return false
  }
}
/**
 * Every new item must read back: the file is checked whole when the Host starts, so one item it would refuse there (too
 * long, a malformed request ID) would keep the Host from starting. Such an item is refused here and never written.
 */
/** A steer whose delivery is not yet confirmed from the session's own messages. */
const unconfirmedSteer = (item: Record) => Boolean(item.steerRunId) && (item.state === 'uncertain' || item.state === 'sending')

function valid(item: Record): void {
  if (!recordSchema.safeParse(item).success)
    throw new AppError(400, 'queue-item-invalid', `排队内容无效：每条最多 ${SESSION_PROMPT_CHARS} 个字符。`)
}
export interface QueueActor {
  deviceId: string
  listener: ListenerClass
  dataScope: DataScope
  /** Captured only from a Host-verified native opening; never accepted from the HTTP body. */
  nativeWindowHash?: string
  [queuedDelivery]?: true
}
export interface QueueOptions {
  attachment?(id: string): AttachmentRef | undefined
  dataDir: string
  now?: () => number
  detail(id: string): Promise<TaskDetail>
  /** `detail` without its rows. */
  head(id: string): Promise<TaskHead>
  /** Only a Host-derived execution hash is persisted; private context is rebuilt immediately before dispatch. */
  prepare?(actor: QueueActor, sessionId: string, model?: ModelRef): Promise<{ binding: string; model: ModelRef } | undefined>
  check(actor: QueueActor, sessionId: string, model?: ModelRef, binding?: string): Promise<void>
  holdAttachments?(actor: QueueActor, sessionId: string, ids: string[], requestId: string, model?: ModelRef): Promise<void>
  releaseAttachments?(actor: QueueActor, sessionId: string, ids: string[], requestId: string): Promise<void>
  bindAttachments?(actor: QueueActor, sessionId: string, ids: string[]): Promise<void>
  beforeEnqueue(actor: QueueActor, sessionId: string, itemId: string): Promise<void>
  /**
   * An item sent at once was refused before the session took it and deleted with its receipt: what was audited for it
   * (queued, sent) is marked as never committed.
   */
  dropped?(actor: QueueActor, sessionId: string, itemId: string): void
  canSteer?(sessionId: string, withAttachments: boolean): boolean
  steer?(
    actor: QueueSource,
    sessionId: string,
    input: {
      sender: QueueActor
      text: string
      itemId: string
      requestId: string
      runId: string
      queuedAt: string
      attachmentIds?: string[]
      attachmentRequestId?: string
      editor?: QueueActor
      coauthors?: readonly string[]
      authorize(): Promise<void>
    },
  ): Promise<'injected' | 'prompt-required'>
  send(
    actor: QueueSource,
    sessionId: string,
    input: {
      text: string
      requestId: string
      model?: ModelRef
      binding?: string
      attachmentIds?: string[]
      attachmentRequestId?: string
      queuedAt?: string
      teamRequest?: true
      itemId?: string
      sender?: QueueActor
      editor?: QueueActor
      coauthors?: readonly string[]
      authorize?: () => Promise<void>
    },
  ): Promise<void>
  changed(sessionId: string): void
  /** No turn starts now (the Host is about to be replaced): an item whose time has come waits a little longer. */
  startsHeld?(): boolean
}

/** The Host owns FIFO scheduling and receipts; drivers still own prompt acceptance and request deduplication. */
export class PromptQueues {
  private serial: Promise<void> = Promise.resolve()
  // An admission or edit may have reached disk. A retry must confirm it with a durable write.
  private readonly unconfirmedWrites = new Set<string>()
  // Protect both uploads being reserved and claims whose queue-file replacement has not yet been confirmed.
  private reserving: QueueUpload | undefined
  private readonly releaseAfterCommit = new Set<QueueUpload & { sessionId: string }>()
  private closed = false
  /** Each session's visible items in queue order, rebuilt with `entries`: the event flush asks after a session often. */
  private bySession = new Map<string, readonly Record[]>()
  /** The session's item that waits for its time, if it has one. */
  private timed = new Map<string, Record>()
  private clock: ReturnType<typeof setTimeout> | undefined
  private started = false
  private readonly receiptsByDevice = new Map<string, number>()
  private visible = 0
  private pendingCount = 0
  /** A `changed` per session still waiting for the lock: one made meanwhile would find what that one finds. */
  private readonly waitingChanges = new Map<string, Promise<void>>()
  private constructor(
    private readonly options: QueueOptions,
    private entries: Map<string, Record>,
  ) {
    this.index()
  }

  static async open(options: QueueOptions): Promise<PromptQueues> {
    const path = join(options.dataDir, 'queues.json')
    let items: Record[] = []
    try {
      if ((await stat(path)).size > 512 * 1024 * 1024) throw new Error('queue file too large')
      items = fileSchema.parse(JSON.parse(await readFile(path, 'utf8'))).items
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
        throw new AppError(500, 'queue-corrupt', '排队记录无法读取，原文件已保留；修复后再启动 Host')
    }
    const entries = new Map<string, Record>()
    const identities = new Set<string>()
    const unconfirmed = new Map<string, Record[]>()
    for (const item of items) {
      const identity = JSON.stringify([item.sessionId, item.deviceId, item.requestId])
      if (entries.has(item.id) || identities.has(identity)) throw new AppError(500, 'queue-corrupt', '排队记录有重复标识，原文件已保留')
      if (item.steerRunId && (item.state === 'parked' || item.state === 'waiting' || item.state === 'dropped'))
        throw new AppError(500, 'queue-corrupt', '追加记录状态无效，原文件已保留')
      if (item.state === 'timed' && !item.sendAt) throw new AppError(500, 'queue-corrupt', '排队记录缺少发送时间，原文件已保留')
      identities.add(identity)
      if (item.state === 'sending') item.state = 'uncertain'
      if (item.state === 'uncertain' && item.steerRunId) {
        const session = unconfirmed.get(item.sessionId) ?? []
        session.push(item)
        unconfirmed.set(item.sessionId, session)
      }
      if (item.state === 'waiting') {
        item.state = 'parked'
        item.reason = 'Host 已重启，请确认队列'
      }
      if (VISIBLE.has(item.state) && (item.text === undefined || (!item.text && !item.attachmentIds?.length)))
        throw new AppError(500, 'queue-corrupt', '排队内容缺失，原文件已保留')
      entries.set(item.id, item)
    }
    // The driver may already have recorded acceptance when the Host stopped. A quiet session need not emit another event.
    for (const [sessionId, pending] of unconfirmed) {
      const detail = await options.detail(sessionId).catch(() => undefined)
      if (!detail) continue
      for (const item of pending)
        if (await receivedSteer(item, detail, options))
          entries.set(item.id, {
            ...item,
            state: 'sent',
            text: undefined,
            attachmentIds: undefined,
            editedUploads: undefined,
            reason: undefined,
          })
    }
    const queue = new PromptQueues(options, entries)
    if (items.length) await queue.commit(new Map(entries))
    return queue
  }

  /** Whether this device's request is already on record for the session (queued, sent or otherwise answered). */
  /** Any queue holds or answered a request of this device with this ID, in whichever session. */
  knowsRequest(deviceId: string, requestId: string): boolean {
    for (const item of this.entries.values()) if (item.deviceId === deviceId && item.requestId === requestId) return true
    return false
  }

  holdsUpload(deviceId: string, requestId: string): boolean {
    const matches = (group: QueueUpload) => group.actor.deviceId === deviceId && group.requestId === requestId
    if (this.reserving && matches(this.reserving)) return true
    for (const group of this.releaseAfterCommit) if (matches(group)) return true
    for (const item of this.entries.values())
      if (item.attachmentIds && VISIBLE.has(item.state) && queueUploads(item, item.attachmentIds, item.requestId).some(matches)) return true
    return false
  }

  heldAttachmentIds(sessionId: string): string[] {
    return this.shown(sessionId).flatMap(item => item.attachmentIds ?? [])
  }

  /** A reservation can outlive its item. Only an editable item still naming this exact upload can share it. */
  hasEditableUpload(sessionId: string, attachmentId: string, owner: string, requestId: string): boolean {
    return this.shown(sessionId).some(
      item =>
        (item.state === 'waiting' || item.state === 'timed' || item.state === 'parked')
        && !this.unconfirmedWrites.has(item.id)
        && item.attachmentIds?.includes(attachmentId)
        && queueUploads(item, [attachmentId], item.requestId).some(
          group => group.actor.deviceId === owner && group.requestId === requestId,
        ),
    )
  }

  knows(sessionId: string, deviceId: string, requestId: string): boolean {
    for (const item of this.entries.values())
      if (item.sessionId === sessionId && item.deviceId === deviceId && item.requestId === requestId) return true
    return false
  }

  /**
   * One item of a session, by its ID or by the request ID it was first queued with (from any device), with its state and
   * the request ID its message carries now (an edit gives it a new one).
   */
  lookup(
    sessionId: string,
    by: { id: string } | { requestId: string },
  ): { id: string; state: Record['state']; sendRequestId: string } | undefined {
    for (const item of this.entries.values())
      if (item.sessionId === sessionId && ('id' in by ? item.id === by.id : item.requestId === by.requestId))
        return { id: item.id, state: item.state, sendRequestId: item.sendRequestId }
    return undefined
  }

  /** This session has an item that will still be sent by itself or is being sent now: a turn is queued to run. */
  pendingIn(
    sessionId: string,
    completedSummary?: { runId?: string | undefined; status?: string | undefined; runOutcome?: string | undefined },
  ): boolean {
    const items = this.items(sessionId)
    if (items.some(willDispatchByItself)) return true
    if (!completedSummary?.runId || completedSummary.runOutcome !== 'completed') return false
    const head = items[0]
    return head?.state === 'waiting' && isNextRunWait(head.waitRunId) && !sameIdleWaitAnchor(head.waitRunId, completedSummary)
  }

  /** Items that will still be sent by themselves or are being sent now. */
  pending(): number {
    return this.pendingCount
  }

  /** Everything a person still has in the queue, the item that waits for its time too. */
  count(sessionId: string): number {
    return this.shown(sessionId).length
  }

  view(sessionId: string, steerAttachments = false): PromptQueueItem[] {
    return this.shown(sessionId).map(item => ({
      id: item.id,
      text: item.text!,
      ...(item.attachmentIds?.length ? { attachmentCount: item.attachmentIds.length } : {}),
      queuedAt: item.queuedAt,
      state:
        item.state === 'sending' || item.state === 'timed'
          ? 'waiting'
          : item.state === 'uncertain'
            ? 'parked'
            : (item.state as PromptQueueItem['state']),
      ...(item.state === 'timed' ? { sendAt: item.sendAt! } : {}),
      ...(item.orderRevision !== undefined ? { orderRevision: item.orderRevision } : {}),
      ...(item.contentRevision !== undefined ? { contentRevision: item.contentRevision } : {}),
      ...(this.canSteer(item, steerAttachments) ? { canSteer: true as const } : {}),
      ...(item.state === 'sending'
        ? { reason: '正在发送', delivery: 'sending' as const }
        : item.state === 'uncertain'
          ? item.steerRunId
            ? { reason: '追加结果未确认，请核对会话记录', delivery: 'steer-unknown' as const }
            : { reason: '发送结果未确认，请重试这一项', delivery: 'uncertain' as const }
          : item.reason
            ? { reason: shownReason(item.reason) }
            : {}),
    }))
  }

  private editable(sessionId: string, itemId: string): Record {
    const item = this.find(sessionId, itemId)
    if (item.state !== 'waiting' && item.state !== 'timed' && item.state !== 'parked')
      throw new AppError(409, 'queue-settled', '这条排队内容现在无法编辑。')
    return item
  }

  content(sessionId: string, itemId: string): QueuedPromptContent {
    const item = this.editable(sessionId, itemId)
    const attachments = (item.attachmentIds ?? []).map(id => {
      const ref = this.options.attachment?.(id)
      if (!ref) throw new AppError(409, 'attachment-missing', '排队附件已不可用。')
      return ref
    })
    return { text: item.text!, attachments, contentRevision: item.contentRevision ?? 0, ...(item.model ? { model: item.model } : {}) }
  }

  submit(
    actor: QueueActor,
    sessionId: string,
    input: {
      prompt: string
      requestId: string
      model?: ModelRef
      coauthors?: readonly string[]
      attachmentIds?: string[]
      teamRequest?: true | undefined
      /** Sent once this time has come, in a session at rest: see `PromptQueueItem.sendAt`. */
      sendAt?: string | undefined
    },
    existingOnly = false,
  ): Promise<{ accepted: true } | { queued: { id: string } }> {
    return this.lock(async () => {
      this.assertOpen()
      const coauthors = checkedCoauthors(input.coauthors)
      const files = input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}
      if (!input.prompt && !files.attachmentIds) throw new AppError(400, 'invalid-prompt', '请输入任务内容或添加附件。')
      const team = input.teamRequest ? { teamRequest: true as const } : {}
      const timed = input.sendAt === undefined ? {} : { sendAt: input.sendAt }
      const hash = sha256Hex(
        canonicalJson({ text: input.prompt, ...(input.model ? { model: input.model } : {}), ...files, ...team, ...timed }),
      )
      const prior = [...this.entries.values()].find(
        item => item.sessionId === sessionId && item.deviceId === actor.deviceId && item.requestId === input.requestId,
      )
      if (prior) {
        if (prior.hash !== hash) throw new AppError(409, 'request-conflict', '同一次排队请求不能提交不同内容')
        if (this.unconfirmedWrites.has(prior.id)) await this.commit(new Map(this.entries))
        return VISIBLE.has(prior.state) ? { queued: { id: prior.id } } : { accepted: true }
      }
      if (existingOnly) throw new AppError(409, 'queue-settled', '没有可重试的排队回执。')
      if (timed.sendAt) {
        const left = Date.parse(timed.sendAt) - this.now()
        if (!(left > -TIMED_MARGIN_MS && left <= SEND_LATER_MAX_MS)) throw new AppError(400, 'invalid-input', '发送时间须在八天以内。')
        if (this.timed.has(sessionId)) throw new AppError(409, 'queue-timed', '这个会话已有一条到点发送的消息。')
      }
      const prepared = await this.options.prepare?.(actor, sessionId, input.model),
        model = prepared?.model ?? input.model,
        binding = prepared?.binding
      await this.options.check(actor, sessionId, model, binding)
      const detail = await this.options.head(sessionId)
      const items = this.items(sessionId)
      if (this.entries.size >= MAX_RECEIPTS || (this.receiptsByDevice.get(actor.deviceId) ?? 0) >= RECEIPTS_PER_DEVICE)
        throw new AppError(409, 'queue-full', '排队回执存储已满，请等本轮结束后直接发送。')
      const active = ACTIVE.has(detail.summary.status)
      if (timed.sendAt && (active || detail.approvals.length)) throw new AppError(409, 'task-running', '请等当前轮次结束')
      if (!active && !items.length && !timed.sendAt) {
        const next = new Map(this.entries)
        const immediate: Record = {
          ...actor,
          id: `queue-${randomUUID()}`,
          sessionId,
          requestId: input.requestId,
          sendRequestId: input.requestId,
          hash,
          ...files,
          ...team,
          text: input.prompt,
          queuedAt: new Date(this.now()).toISOString(),
          waitRunId: detail.summary.runId ?? '',
          state: 'sending',
          ...(model ? { model } : {}),
          ...(binding ? { binding } : {}),
          ...(coauthors ? { coauthors } : {}),
        }
        valid(immediate)
        next.set(immediate.id, immediate)
        await this.options.beforeEnqueue(actor, sessionId, immediate.id)
        await this.admit(immediate, next)
        try {
          await this.options.send(actor, sessionId, {
            text: input.prompt,
            requestId: input.requestId,
            itemId: immediate.id,
            ...files,
            ...team,
            ...(immediate.coauthors ? { coauthors: immediate.coauthors } : {}),
            ...(model ? { model } : {}),
            ...(binding ? { binding } : {}),
          })
          await this.patch(immediate, { state: 'sent', text: undefined, attachmentIds: undefined, editedUploads: undefined })
        } catch (error) {
          // Refused before the session took it: the receipt goes too, so nothing on record can still send it and the
          // refusal stays definite (NOT_ACCEPTED_5XX). The client sends again as a new request, or not at all.
          if (error instanceof AppError && refusedBeforeAccepting(error.status, error.code)) {
            const next = new Map(this.entries)
            next.delete(immediate.id)
            let dropped = false
            try {
              await this.commit(next)
              dropped = true
            } catch {
              /* Kept on disk: it stays a visible item to retry, so the answer cannot be definite. */
            }
            if (dropped) {
              if (files.attachmentIds) await this.options.releaseAttachments?.(actor, sessionId, files.attachmentIds, immediate.requestId)
              this.options.dropped?.(actor, sessionId, immediate.id)
              this.options.changed(sessionId)
              throw error
            }
            await this.patch(immediate, { state: 'uncertain', reason: '发送结果未确认，请重试这一项' }).catch(() => {})
            throw new AppError(503, 'queue-send-unknown', '这条消息的发送结果未确认，请在队列里重试这一项。')
          }
          await this.patch(immediate, { state: 'uncertain', reason: '发送结果未确认，请重试这一项' })
          throw error
        }
        await this.overtake(sessionId)
        return { accepted: true }
      }
      if (this.visible >= 1000) throw new AppError(409, 'queue-capacity', '这台电脑的待发队列已满，请等队列发出一些消息后再试。')
      // An upload can finish after the turn completes but before its waiting queue gets the lock to advance.
      // An idle-confirmed queue stays healthy (`>priorRunId`) and admits new items onto the same wait slot.
      const waiting =
        !timed.sendAt
        && (active ? !!detail.summary.runId : items.length > 0)
        && items.every(row => row.state === 'waiting')
        && (await this.waitTogether(sessionId, detail, items, active))
      const next = new Map(this.entries)
      if (waiting && active && detail.summary.runId) {
        for (const row of items) if (isNextRunWait(row.waitRunId)) next.set(row.id, { ...row, waitRunId: detail.summary.runId })
      }
      const waitRunId = active
        ? (detail.summary.runId ?? '')
        : waiting
          ? (items[0]?.waitRunId ?? nextRunWait(detail.summary))
          : (detail.summary.runId ?? '')
      const item: Record = {
        ...actor,
        id: `queue-${randomUUID()}`,
        sessionId,
        requestId: input.requestId,
        sendRequestId: input.requestId,
        hash,
        ...files,
        ...team,
        ...timed,
        text: input.prompt,
        queuedAt: new Date(this.now()).toISOString(),
        waitRunId,
        state: timed.sendAt ? 'timed' : waiting ? 'waiting' : 'parked',
        ...(model ? { model } : {}),
        ...(binding ? { binding } : {}),
        ...(coauthors ? { coauthors } : {}),
      }
      if (items[0]?.orderRevision !== undefined) item.orderRevision = items[0].orderRevision
      if (item.state === 'parked') item.reason = CONTINUE_QUEUE
      valid(item)
      await this.options.beforeEnqueue(actor, sessionId, item.id)
      // Audit I/O can outlive revocation or a policy change.
      await this.options.check(actor, sessionId, model, binding)
      next.set(item.id, item)
      await this.admit(item, next)
      this.options.changed(sessionId)
      return { queued: { id: item.id } }
    })
  }

  /**
   * Every item waits for the session's last run (going on, or completed), for the one that comes next, or for a run the
   * Harness went on from by itself up to the last one.
   */
  private async waitTogether(sessionId: string, head: TaskHead, items: readonly Record[], active: boolean): Promise<boolean> {
    const waits = (of: TaskHead, waitRunId: string) => (active ? waitRunId === of.summary.runId : completedRun(of, waitRunId))
    const next = (item: Record) => (active ? isNextRunWait(item.waitRunId) : sameIdleWaitAnchor(item.waitRunId, head.summary))
    const others = items.filter(item => !next(item) && !waits(head, item.waitRunId))
    if (!others.length) return true
    const detail = await this.options.detail(sessionId)
    return others.every(item => waits(detail, waitedRun(detail.messages, item.waitRunId)))
  }

  private async reserve(group: QueueUpload, item: Record, recheck: () => Promise<void>): Promise<void> {
    const { actor, ids, requestId } = group
    if (!this.options.holdAttachments) throw new AppError(409, 'attachments-unsupported', '当前会话不能保存排队附件。')
    await this.options.holdAttachments(actor, item.sessionId, ids, requestId, item.model)
    try {
      await recheck()
    } catch (error) {
      await this.options.releaseAttachments?.(actor, item.sessionId, ids, requestId)
      throw error
    }
  }

  private async admit(item: Record, next: Map<string, Record>): Promise<void> {
    if (item.attachmentIds)
      await this.reserve({ actor: item, ids: item.attachmentIds, requestId: item.requestId }, item, () =>
        this.options.check(item, item.sessionId, item.model, item.binding),
      )
    try {
      await this.commit(next)
    } catch (cause) {
      if (!item.attachmentIds) throw cause
      // rename or directory sync may already have succeeded. Never release or dispatch on that uncertainty.
      this.entries.set(item.id, { ...item, state: 'parked', reason: '排队保存结果未确认，请确认队列' })
      this.index()
      this.unconfirmedWrites.add(item.id)
      this.options.changed(item.sessionId)
      throw new AppError(503, 'queue-save-unknown', '排队保存结果未确认，请重试原请求或到队列里移除。')
    }
  }

  edit(
    sessionId: string,
    itemId: string,
    input: string | { text: string; attachmentIds?: string[] | undefined; contentRevision?: number | undefined },
    actor: QueueActor,
    beforeChange?: () => Promise<void>,
  ): Promise<void> {
    return this.lock(async () => {
      this.assertOpen()
      const item = this.editable(sessionId, itemId)
      const check = () => this.options.check(actor, sessionId, item.model, item.binding)
      await check()
      const edit = typeof input === 'string' ? { text: input } : input
      const prior = item.attachmentIds ?? []
      const ids = edit.attachmentIds ?? prior
      if ((!edit.text && !ids.length) || edit.text.length > SESSION_PROMPT_CHARS)
        throw new AppError(400, 'queue-item-invalid', '请输入排队内容或添加附件。')
      if (ids.length && (!attachmentIds.safeParse(ids).success || new Set(ids).size !== ids.length))
        throw new AppError(400, 'attachment-count', '每条消息最多 8 个不同附件。')
      if (edit.attachmentIds && edit.contentRevision === undefined) throw new AppError(400, 'invalid-input', '修改排队附件需要内容修订。')
      if (item.text === edit.text && prior.length === ids.length && prior.every((id, i) => id === ids[i])) {
        if (this.unconfirmedWrites.has(item.id)) await this.commit(new Map(this.entries))
        return
      }
      if (edit.contentRevision !== undefined && edit.contentRevision !== (item.contentRevision ?? 0))
        throw new AppError(409, 'queue-content-changed', '这条排队内容已被修改，请重新编辑。')
      // The editor before this one may have kept words of its own: it stays a writer of the text, so authorship only grows.
      const previous = item.editor?.deviceId
      const kept =
        previous !== undefined && previous !== actor.deviceId && previous !== item.deviceId && !item.coauthors?.includes(previous)
          ? checkedCoauthors([...(item.coauthors ?? []), previous])
          : item.coauthors
      const contentRevision = (item.contentRevision ?? 0) + 1
      if (!Number.isSafeInteger(contentRevision)) throw new AppError(409, 'queue-item-invalid', '这条排队内容无法再修改。')
      const added = ids.filter(id => !prior.includes(id))
      const removed = prior.filter(id => !ids.includes(id))
      const uploads = retainedUploads(item, ids)
      const adding = added.length ? { actor, ids: added, requestId: randomUUID() } : undefined
      if (adding) uploads.push(adding)
      const updated: Record = {
        ...item,
        text: edit.text,
        attachmentIds: ids.length ? ids : undefined,
        editedUploads: uploads.length ? uploads : undefined,
        contentRevision,
        sendRequestId: randomUUID(),
        editor: actor,
        ...(kept ? { coauthors: kept } : {}),
      }
      valid(updated)
      if (beforeChange) {
        await beforeChange()
        await check()
      }
      this.reserving = adding
      try {
        if (adding) await this.reserve(adding, item, check)
        // Both the old and new files must survive until the queue replacement is durable.
        for (const group of queueUploads(item, removed, item.requestId)) this.releaseAfterCommit.add({ ...group, sessionId })
        try {
          await this.save(updated)
        } catch {
          // Even a text-only change may already have been renamed into place. Never dispatch the previous version.
          this.entries.set(item.id, { ...updated, state: 'parked', reason: '排队保存结果未确认，请确认队列' })
          this.index()
          this.unconfirmedWrites.add(item.id)
          this.options.changed(sessionId)
          throw new AppError(503, 'queue-save-unknown', '排队保存结果未确认，请重试保存。')
        }
      } finally {
        this.reserving = undefined
      }
    })
  }

  remove(sessionId: string, itemId: string, authorize?: () => void): Promise<{ removed: true; deliveryUnknown?: true }> {
    return this.lock(async () => {
      authorize?.()
      const item = this.find(sessionId, itemId)
      const unknown = item.state === 'sending' || item.state === 'uncertain'
      if (item.state !== 'removed') {
        await this.patch(item, { state: 'removed', text: undefined, attachmentIds: undefined, editedUploads: undefined, reason: undefined })
        if (!unknown && item.attachmentIds)
          for (const group of queueUploads(item, item.attachmentIds, item.requestId))
            await this.options.releaseAttachments?.(group.actor, sessionId, group.ids, group.requestId)
      }
      return { removed: true, ...(unknown ? { deliveryUnknown: true } : {}) }
    })
  }

  clear(
    sessionId: string,
    input: { scope: 'all' | 'dropped'; orderRevision: number; ids: string[] },
    authorize?: () => void,
    beforeClear?: (count: number) => Promise<void>,
  ): Promise<{ removed: true; count: number; deliveryUnknownCount?: number }> {
    return this.lock(async () => {
      this.assertOpen()
      authorize?.()
      if (!input.ids.length || new Set(input.ids).size !== input.ids.length)
        throw new AppError(400, 'invalid-input', '请提供要移除的排队项列表。')
      const records = input.ids.map(itemId => this.find(sessionId, itemId))
      if (records.every(item => item.state === 'removed')) return { removed: true, count: 0 }
      const queue = this.shown(sessionId)
      const candidates = input.scope === 'dropped' ? queue.filter(item => item.state === 'dropped') : queue
      const candidateIds = new Set(candidates.map(item => item.id))
      if (
        (queue[0]?.orderRevision ?? 0) !== input.orderRevision
        || candidates.length !== input.ids.length
        || !input.ids.every(itemId => candidateIds.has(itemId))
      )
        throw new AppError(409, 'queue-order', '队列已变化，请重新查看后再清空。')
      if (beforeClear) {
        await beforeClear(candidates.length)
        authorize?.()
      }
      const next = new Map(this.entries)
      const release: Array<QueueUpload & { sessionId: string }> = []
      let deliveryUnknownCount = 0
      for (const item of candidates) {
        const unknown = item.state === 'sending' || item.state === 'uncertain'
        if (unknown) deliveryUnknownCount++
        else if (item.attachmentIds)
          for (const group of queueUploads(item, item.attachmentIds, item.requestId)) release.push({ ...group, sessionId })
        next.set(item.id, {
          ...item,
          state: 'removed',
          text: undefined,
          attachmentIds: undefined,
          editedUploads: undefined,
          reason: undefined,
        })
      }
      // Queue attachment releases behind the durable commit so a transient release error cannot break clear() or drop retries.
      for (const group of release) this.releaseAfterCommit.add(group)
      try {
        await this.commit(next)
      } catch (error) {
        for (const group of release) this.releaseAfterCommit.delete(group)
        throw error
      }
      this.options.changed(sessionId)
      return { removed: true, count: candidates.length, ...(deliveryUnknownCount ? { deliveryUnknownCount } : {}) }
    })
  }

  resume(
    sessionId: string,
    input: {
      orderRevision: number
      items: Array<{ id: string; contentRevision: number }>
      mode: 'arm' | 'send'
      runId?: string | undefined
    },
    authorize: () => Promise<void>,
    beforeResume: (count: number, mode: 'arm' | 'send') => Promise<void>,
    sender?: QueueActor,
    checkUpdateWindow?: () => void,
  ): Promise<{ resumed: true; count: number; mode: 'armed' | 'sent' }> {
    return this.lock(async () => {
      this.assertOpen()
      await authorize()
      if (!input.items.length || new Set(input.items.map(entry => entry.id)).size !== input.items.length)
        throw new AppError(400, 'invalid-input', '没有可确认的排队内容。')
      const queue = this.items(sessionId)
      if (queue.some(unconfirmedSteer)) throw new AppError(409, 'steer-unknown', '追加结果未确认，请核对会话记录')
      // Idempotent retry when the exact confirmed set has already settled into its target state.
      const existing = input.items.map(entry => this.entries.get(entry.id))
      if (existing.every(item => item && item.sessionId === sessionId)) {
        const matched = existing as Record[]
        const revisionsMatch = matched.every((item, i) => (item.contentRevision ?? 0) === input.items[i]!.contentRevision)
        if (
          input.mode === 'arm'
          && revisionsMatch
          && matched.every(item => item.state === 'waiting' && (input.runId === undefined || item.waitRunId === input.runId))
        )
          return { resumed: true, count: matched.length, mode: 'armed' }
        const settledSent = (item: Record) => item.state === 'sent' || (item.state === 'sending' && !item.steerRunId)
        if (revisionsMatch && settledSent(matched[0]!) && matched.slice(1).every(item => settledSent(item) || item.state === 'waiting'))
          return { resumed: true, count: matched.length, mode: 'sent' }
      }
      if ((queue[0]?.orderRevision ?? 0) !== input.orderRevision) throw new AppError(409, 'queue-order', '队列已变化，请重新查看后再确认。')
      // Only the contiguous paused prefix before any blocker (sending, uncertain, dropped) can be resumed.
      const resumable: Record[] = []
      const skippedWaiting: Record[] = []
      for (const item of queue) {
        if (item.state === 'waiting') {
          if (input.mode === 'arm') {
            skippedWaiting.push(item)
            continue
          }
          break
        }
        if (item.state === 'parked') {
          resumable.push(item)
          continue
        }
        break
      }
      if (resumable.length !== input.items.length || resumable.some((item, i) => item.id !== input.items[i]!.id))
        throw new AppError(409, 'queue-order', '队列已变化，请重新查看后再确认。')
      if (resumable.some((item, i) => (item.contentRevision ?? 0) !== input.items[i]!.contentRevision))
        throw new AppError(409, 'queue-content-changed', '队列内容已更新，请重新查看后再确认。')
      const detail = await this.options.head(sessionId)
      const turnRunning = ACTIVE.has(detail.summary.status)
      const hasApprovals = detail.approvals.length > 0
      let action: 'arm' | 'send'
      let armWaitRunId = ''
      if (input.mode === 'arm') {
        if (turnRunning) {
          if (!input.runId || !detail.summary.runId || detail.summary.runId !== input.runId)
            throw new AppError(409, 'queue-run-changed', '当前轮次已变化，请重新查看队列后再确认。')
          action = 'arm'
          armWaitRunId = detail.summary.runId
        } else if (hasApprovals) {
          // Approvals linger while status is not active: arm onto the next-turn slot so changed() will not re-park it.
          if (input.runId !== undefined && detail.summary.runId !== input.runId)
            throw new AppError(409, 'queue-run-changed', '当前轮次已变化，请重新查看队列后再确认。')
          if (skippedWaiting.some(row => !sameIdleWaitAnchor(row.waitRunId, detail.summary))) {
            this.options.changed(sessionId)
            throw new AppError(409, 'queue-run-changed', '当前轮次已结束或变化，请重新核对队列后再确认。')
          }
          action = 'arm'
          armWaitRunId = nextRunWait(detail.summary)
        } else if (input.runId !== undefined) {
          if (completedRun(detail, input.runId) && queue[0]?.id === resumable[0]?.id) {
            // The exact turn the person confirmed for finished cleanly before this request landed.
            checkUpdateWindow?.()
            action = 'send'
          } else {
            this.options.changed(sessionId)
            throw new AppError(409, 'queue-run-changed', '当前轮次已结束或变化，请重新核对队列后再确认。')
          }
        } else {
          if (skippedWaiting.some(row => !sameIdleWaitAnchor(row.waitRunId, detail.summary))) {
            this.options.changed(sessionId)
            throw new AppError(409, 'queue-run-changed', '当前轮次已结束或变化，请重新核对队列后再确认。')
          }
          action = 'arm'
          armWaitRunId = nextRunWait(detail.summary)
        }
      } else {
        if (turnRunning || hasApprovals) throw new AppError(409, 'task-running', '请等当前轮次结束')
        if (queue[0]?.id !== resumable[0]?.id) throw new AppError(409, 'queue-order', '请先发送或移除前面的内容')
        checkUpdateWindow?.()
        action = 'send'
      }
      const checkResumableWriters = async () => {
        // Deduplicate identical (writer, model, binding) checks within one pass while validating the full list so
        // multiple revoked items are all marked in a single confirmation attempt instead of 2N round-trips.
        const checked = new Map<string, unknown>()
        const checkOnce = async (writer: QueueActor, item: Record) => {
          const key = canonicalJson([
            writer.deviceId,
            writer.listener,
            writer.dataScope,
            writer.nativeWindowHash ?? '',
            isQueuedDeliveryWriter(writer),
            item.model ?? null,
            item.binding ?? '',
          ])
          if (checked.has(key)) {
            const cachedError = checked.get(key)
            if (cachedError !== null) throw cachedError
            return
          }
          try {
            await this.options.check(writer, item.sessionId, item.model, item.binding)
            checked.set(key, null)
          } catch (error) {
            checked.set(key, error)
            throw error
          }
        }
        let firstFailure: AppError | undefined
        for (const item of resumable) {
          const source = deliveryWriters(item)
          try {
            await checkOnce(source, item)
            for (const group of source.editedUploads ?? []) await checkOnce(group.actor, item)
            if (source.editor) await checkOnce(source.editor, item)
          } catch (error) {
            const refusal = await this.writerRefusal(item, error)
            firstFailure ??= refusal
          }
        }
        if (firstFailure) throw firstFailure
      }
      await checkResumableWriters()
      await beforeResume(resumable.length, action)
      await authorize()
      await checkResumableWriters()
      if (action === 'arm') {
        this.assertOpen()
        const next = new Map(this.entries)
        if (turnRunning) {
          for (const row of skippedWaiting)
            if (row.waitRunId !== armWaitRunId) next.set(row.id, { ...row, waitRunId: armWaitRunId, reason: undefined })
        }
        for (const item of resumable) next.set(item.id, { ...item, state: 'waiting', waitRunId: armWaitRunId, reason: undefined })
        await this.commit(next)
        this.options.changed(sessionId)
        return { resumed: true, count: resumable.length, mode: 'armed' }
      }
      const resumeIds = new Set(resumable.slice(1).map(item => item.id))
      await this.dispatch(resumable[0]!, { authorize, sender, resumeIds })
      return { resumed: true, count: resumable.length, mode: 'sent' }
    })
  }

  send(sessionId: string, itemId: string, authorize?: () => Promise<void>, sender?: QueueActor, contentRevision?: number): Promise<void> {
    return this.lock(async () => {
      this.assertOpen()
      const item = this.find(sessionId, itemId)
      if (contentRevision !== undefined && contentRevision !== (item.contentRevision ?? 0))
        throw new AppError(409, 'queue-content-changed', '这条消息已更新，请重新发送。')
      if (item.state === 'sent') return
      if (!VISIBLE.has(item.state) || item.state === 'dropped') throw new AppError(409, 'queue-settled', '这一项已移除或已失去发送权限')
      if (item.steerRunId) throw new AppError(409, 'steer-unknown', '追加结果未确认，请核对会话记录')
      const timed = item.state === 'timed'
      if (!timed && this.items(sessionId)[0]?.id !== itemId) throw new AppError(409, 'queue-order', '请先发送或移除前面的内容')
      const detail = await this.options.head(sessionId)
      if (ACTIVE.has(detail.summary.status) || detail.approvals.length) throw new AppError(409, 'task-running', '请等当前轮次结束')
      await authorize?.()
      await this.dispatch(item, { authorize, sender, ...(timed || item.state === 'waiting' ? { resumeIds: new Set<string>() } : {}) })
    })
  }

  reorder(
    sessionId: string,
    input: { baseOrder: string[]; order: string[]; baseRevision: number },
    authorize: () => Promise<void>,
    beforeChange?: () => Promise<void>,
  ): Promise<void> {
    return this.lock(async () => {
      this.assertOpen()
      await authorize()
      const items = this.items(sessionId)
      const timed = this.timed.get(sessionId)
      const { baseRevision } = input
      // It has no place in the order. A client that does not know this moves it along with the others.
      const placed = (ids: string[]) => ids.filter(id => id !== timed?.id)
      const baseOrder = placed(input.baseOrder)
      const order = placed(input.order)
      const base = new Set(baseOrder)
      if (
        order.length !== baseOrder.length
        || base.size !== baseOrder.length
        || new Set(order).size !== order.length
        || !order.every(id => base.has(id))
      )
        throw new AppError(400, 'invalid-input', '请提供同一组排队内容的完整顺序。')
      if (items.length === order.length && items.every((item, i) => item.id === order[i])) return
      if (
        (items[0]?.orderRevision ?? 0) !== baseRevision
        || !Number.isSafeInteger(baseRevision + 1)
        || items.length !== baseOrder.length
        || items.some((item, i) => item.id !== baseOrder[i] || item.state === 'sending' || item.state === 'uncertain')
      )
        throw new AppError(409, 'queue-order', '队列已变化，请重新查看后调整顺序。')
      if (beforeChange) {
        await beforeChange()
        await authorize()
      }
      // Map insertion order is the order written to disk and consumed by the automatic dispatcher.
      const next = new Map(this.entries)
      for (const id of order) next.delete(id)
      for (const id of order) next.set(id, { ...this.find(sessionId, id), orderRevision: baseRevision + 1 })
      if (timed) next.set(timed.id, { ...timed, orderRevision: baseRevision + 1 })
      await this.commit(next)
      this.options.changed(sessionId)
    })
  }

  /**
   * 「打断并发送」: stops the run named by `input` through `stop`, and once it has settled sends this one item, whatever
   * its place. What else waited stays parked by that stop. A run that ended by force or left a result unknown is the
   * person's to check first, so the item stays as well.
   */
  async interrupt(
    sessionId: string,
    itemId: string,
    input: { runId: string; contentRevision: number },
    sender: QueueActor,
    authorize: () => Promise<void>,
    stop: () => Promise<unknown>,
  ): Promise<void> {
    const look = async () => {
      this.assertOpen()
      await authorize()
      const { state, contentRevision = 0 } = this.find(sessionId, itemId)
      if (contentRevision !== input.contentRevision) throw new AppError(409, 'queue-content-changed', '这条消息已更新，请重新发送。')
      if (state === 'sent') return undefined
      const item = this.editable(sessionId, itemId)
      const head = await this.options.head(sessionId)
      if (head.summary.runId !== input.runId) throw new AppError(409, 'queue-run-changed', '当前轮次已变化，请重新查看队列。')
      return { item, head }
    }
    const runs = await this.lock(async () => {
      const now = await look()
      if (!now || !ACTIVE.has(now.head.summary.status)) return false
      // An item that could not be sent stops nothing.
      try {
        await this.checkWriters(deliveryWriters(now.item))
      } catch (error) {
        throw await this.writerRefusal(now.item, error)
      }
      return true
    })
    // Not under the lock: it is every session's, and a run may take its time to settle.
    if (runs) await stop()
    await this.lock(async () => {
      const now = await look()
      if (!now) return
      const { status, runOutcome, runEnd } = now.head.summary
      const settled = runOutcome === 'cancelled' || runOutcome === 'completed'
      if (ACTIVE.has(status) || !settled || runEnd || now.head.approvals.length)
        throw new AppError(409, 'queue-run-unsettled', '这一轮没有正常停下，请核对结果后再发送。')
      await this.dispatch(now.item, { authorize, sender, resumeIds: new Set() })
    })
  }

  private canSteer(item: Record, steerAttachments: boolean): boolean {
    return (
      (item.state === 'parked' || item.state === 'waiting')
      && (!item.attachmentIds || (steerAttachments && !!this.options.bindAttachments))
      && !item.teamRequest
      && !mentionsConversationReference(item.text ?? '')
      && codeContextStart(item.text ?? '') === undefined
      && !item.model
      && !item.binding
      && !!this.options.steer
      && (this.options.canSteer?.(item.sessionId, !!item.attachmentIds) ?? true)
    )
  }

  steer(
    sessionId: string,
    itemId: string,
    input: { runId: string; contentRevision: number; confirmWindow?: true | undefined },
    sender: QueueActor,
    authorize: () => Promise<void>,
  ): Promise<void> {
    return this.lock(async () => {
      this.assertOpen()
      await authorize()
      const item = this.find(sessionId, itemId)
      const { runId, contentRevision } = input
      if ((item.contentRevision ?? 0) !== contentRevision) throw new AppError(409, 'queue-content-changed', '这条消息已更新，请重新引导。')
      if (item.state === 'sent' && item.steerRunId === runId) return
      const detail = await this.options.detail(sessionId)
      if ((item.state === 'sending' || item.state === 'uncertain') && item.steerRunId) {
        if (item.steerRunId === runId && (await this.confirmSteer(item, detail))) return
        throw new AppError(409, 'steer-unknown', '追加结果未确认，请核对会话记录')
      }
      if (!this.canSteer(item, !!detail.steerAttachments) || !this.options.steer || !detail.steer || detail.summary.runId !== runId)
        throw new AppError(409, 'queue-steer-unavailable', '该项目前不能追加到这一轮，请查看队列。')

      const source = deliveryWriters(item)
      try {
        await this.checkWriters(source)
      } catch (error) {
        throw await this.writerRefusal(item, error)
      }
      // The original request may already have tried to steer and received prompt-required before it was queued.
      const requestId = randomUUID()
      const sending: Record = { ...item, state: 'sending', steerRunId: runId, sendRequestId: requestId }
      await this.save(sending)
      let outcome: 'injected' | 'prompt-required' | undefined
      try {
        outcome = await this.options.steer(source, sessionId, {
          sender,
          runId,
          requestId,
          itemId,
          text: item.text!,
          queuedAt: item.queuedAt,
          ...(item.attachmentIds ? { attachmentIds: item.attachmentIds, attachmentRequestId: item.requestId } : {}),
          ...(source.editor ? { editor: source.editor } : {}),
          ...(item.coauthors ? { coauthors: item.coauthors } : {}),
          authorize: async () => {
            await this.checkWriters(source)
            await authorize()
          },
        })
        if (outcome === 'injected' && item.attachmentIds)
          for (const group of queueUploads(source, item.attachmentIds, item.requestId))
            await this.options.bindAttachments!(group.actor, sessionId, group.ids)
      } catch (error) {
        if (outcome !== 'injected' && error instanceof AppError && refusedBeforeAccepting(error.status, error.code)) {
          if (error.code === 'queue-context-changed') throw await this.writerRefusal(item, error)
          await this.save(item)
          throw error
        }
        await this.patch(sending, { state: 'uncertain' })
        await this.park(sessionId, '上一条追加尚未确认，请检查队列')
        throw new AppError(409, 'steer-unknown', '追加结果未确认，请核对会话记录')
      }
      if (outcome !== 'injected') {
        await this.save(item)
        throw new AppError(409, 'queue-steer-unavailable', '当前轮次没有接受追加，队列会按原顺序处理。')
      }
      await this.patch(sending, { state: 'sent', text: undefined, attachmentIds: undefined, editedUploads: undefined, reason: undefined })
    })
  }

  private async confirmSteer(item: Record, detail: TaskDetail): Promise<boolean> {
    if (!(await receivedSteer(item, detail, this.options))) {
      // The lock is ours again. A surviving sending record means its final write did not settle.
      if (item.state === 'sending') await this.patch(item, { state: 'uncertain' })
      return false
    }
    await this.patch(item, { state: 'sent', text: undefined, attachmentIds: undefined, editedUploads: undefined, reason: undefined })
    return true
  }

  /** A steer of this session awaits confirmation from the session's own messages. */
  awaitsSteer(sessionId: string): boolean {
    return this.items(sessionId).some(unconfirmedSteer)
  }

  /**
   * The session's run or queue may have moved on. Nothing is read and the lock is not waited for unless the queue can
   * move now: a steer awaits confirmation, or the first item waits for a run that is not going (`active` is what the
   * caller last read of the session). Every write that could make it movable calls `options.changed` once it lands,
   * which brings the session back here. `observed` is the session's detail the caller read after this change: when
   * only a steer can move the queue and none of its messages is there yet, nothing is read again, since the message
   * that confirms it is a change of its own that brings the session back with a newer detail.
   */
  changed(sessionId: string, active?: boolean, observed?: TaskDetail, observedHead?: Pick<TaskHead, 'summary'>): Promise<void> {
    const queued = this.items(sessionId)
    const headSnapshot = observed ?? observedHead
    const hasNextRunWait = queued.some(item => item.state === 'waiting' && isNextRunWait(item.waitRunId))
    const bindsActiveRun = hasNextRunWait && Boolean(active) && (headSnapshot === undefined || Boolean(headSnapshot.summary.runId))
    const headWaiting = queued[0]?.state === 'waiting' ? queued[0] : undefined
    const settledIdleWait =
      headWaiting !== undefined
      && isNextRunWait(headWaiting.waitRunId)
      && !active
      && headSnapshot !== undefined
      && !ACTIVE.has(headSnapshot.summary.status)
      && sameIdleWaitAnchor(headWaiting.waitRunId, headSnapshot.summary)
    const waitingMoves = headWaiting !== undefined && !active && !settledIdleWait
    if (this.closed || (!queued.some(unconfirmedSteer) && !bindsActiveRun && !waitingMoves)) return Promise.resolve()
    if (
      observed
      && !bindsActiveRun
      && !waitingMoves
      && !queued.some(
        item =>
          unconfirmedSteer(item)
          && observed.messages.some(message => message.role === 'user' && message.steered && message.requestId === item.sendRequestId),
      )
    )
      return Promise.resolve()
    const waiting = this.waitingChanges.get(sessionId)
    if (waiting) return waiting
    const change = this.lock(async () => {
      this.waitingChanges.delete(sessionId)
      if (this.closed) return
      const items = this.items(sessionId)
      const item = items[0]
      const unconfirmed = items.filter(unconfirmedSteer)
      const pendingNextRun = items.some(entry => entry.state === 'waiting' && isNextRunWait(entry.waitRunId))
      if (!unconfirmed.length && item?.state !== 'waiting' && !pendingNextRun) return
      let head: TaskHead
      if (unconfirmed.length) {
        let detail: TaskDetail
        try {
          detail = await this.options.detail(sessionId)
        } catch {
          if (items.some(entry => entry.state === 'waiting')) await this.park(sessionId, '会话已不可用，请重新检查')
          return
        }
        let unresolved = false
        for (const entry of unconfirmed) if (!(await this.confirmSteer(entry, detail))) unresolved = true
        if (unresolved) {
          if (items.some(pending => pending.state === 'waiting')) await this.park(sessionId, '上一条追加尚未确认，请检查队列')
          return
        }
        head = detail
      } else {
        try {
          head = await this.options.head(sessionId)
        } catch {
          if (items.some(entry => entry.state === 'waiting')) await this.park(sessionId, '会话已不可用，请重新检查')
          return
        }
      }
      if (ACTIVE.has(head.summary.status)) {
        if (head.summary.runId && items.some(entry => entry.state === 'waiting' && isNextRunWait(entry.waitRunId))) {
          const next = new Map(this.entries)
          for (const entry of items)
            if (entry.state === 'waiting' && isNextRunWait(entry.waitRunId)) next.set(entry.id, { ...entry, waitRunId: head.summary.runId })
          await this.commit(next)
          this.options.changed(sessionId)
        }
        return
      }
      if (item?.state !== 'waiting') return
      if (isNextRunWait(item.waitRunId)) {
        if (sameIdleWaitAnchor(item.waitRunId, head.summary)) return
        if (!head.summary.runId || !completedRun(head, head.summary.runId)) {
          await this.park(sessionId, '上一轮没有完成，请确认队列')
          return
        }
        await this.dispatch(item)
        return
      }
      let finished = completedRun(head, item.waitRunId)
      if (!finished) {
        try {
          const detail = await this.options.detail(sessionId)
          finished = completedRun(detail, waitedRun(detail.messages, item.waitRunId))
        } catch {
          await this.park(sessionId, '会话已不可用，请重新检查')
          return
        }
      }
      if (!finished) {
        await this.park(sessionId, '上一轮没有完成，请确认队列')
        return
      }
      await this.dispatch(item)
    })
    this.waitingChanges.set(sessionId, change)
    return change
  }

  /** A stop pauses the session's queue whatever it ends: a stop that only answers requests left after a turn ends no run. */
  stopped(sessionId: string, reason = '已停止'): Promise<void> {
    return this.lock(async () => {
      if (this.timed.has(sessionId) || this.items(sessionId).some(item => item.state === 'waiting'))
        await this.park(sessionId, reason, true)
    })
  }

  /** From here on items are sent once their time has come. */
  start(): void {
    this.started = true
    this.watchClock()
  }

  /** Looks at the time again when the next item is due, no sooner than `soonest` ms from now. */
  private watchClock(soonest = 0): void {
    clearTimeout(this.clock)
    this.clock = undefined
    if (!this.started || this.closed || !this.timed.size) return
    const next = Math.min(...[...this.timed.values()].map(dueAt)) - this.now()
    this.clock = setTimeout(
      () =>
        void this.sendDue().then(
          () => this.watchClock(1000),
          () => this.watchClock(CLOCK_MS),
        ),
      Math.min(Math.max(next, soonest), CLOCK_MS),
    )
    this.clock.unref()
  }

  /** Sends every item whose time has come. */
  async sendDue(): Promise<void> {
    for (const { id, sessionId } of [...this.timed.values()].filter(item => dueAt(item) <= this.now()))
      await this.lock(async () => {
        const item = this.timed.get(sessionId)
        if (item?.id === id && dueAt(item) <= this.now() && !this.closed && !this.options.startsHeld?.()) await this.reached(item)
      })
  }

  /** Its time has come: it is sent, whatever else is paused, or goes on as an item that waits for the running turn. */
  private async reached(item: Record): Promise<void> {
    const pause = (reason: string) => this.patch(item, { state: 'parked', reason })
    if (this.now() - dueAt(item) > TIMED_LATE_MS) return pause('错过了发送时间，请确认是否还要发送')
    const head = await this.options.head(item.sessionId).catch(() => undefined)
    if (!head) return pause('会话已不可用，请重新检查')
    const { status, runId } = head.summary
    if (!ACTIVE.has(status)) return head.approvals.length ? pause('上一轮没有完成，请确认队列') : this.dispatch(item)
    if (!runId || this.items(item.sessionId).some(row => row.state !== 'waiting')) return pause(CONTINUE_QUEUE)
    await this.patch(item, { state: 'waiting', waitRunId: runId })
  }

  /** A person started a turn in the session another way than through its queue. */
  async overtaken(sessionId: string): Promise<void> {
    if (this.timed.has(sessionId)) await this.lock(() => this.overtake(sessionId))
  }

  /** The person went on by themself, so nothing has to wait for its time any more. What they wrote in it stays, paused. */
  private async overtake(sessionId: string): Promise<void> {
    const item = this.timed.get(sessionId)
    if (!item) return
    const next = new Map(this.entries)
    if (item.contentRevision) next.set(item.id, { ...item, state: 'parked', reason: '你已接着发了消息，请确认是否还要发送' })
    else {
      next.set(item.id, { ...item, state: 'removed', text: undefined, attachmentIds: undefined, editedUploads: undefined })
      for (const group of queueUploads(item, item.attachmentIds ?? [], item.requestId)) this.releaseAfterCommit.add({ ...group, sessionId })
    }
    try {
      await this.commit(next)
    } catch {
      // The message that went on is on its way all the same. The next write of the file takes this along.
      this.entries = next
      this.index()
    }
    this.options.changed(sessionId)
  }

  forgetSession(sessionId: string): Promise<void> {
    return this.lock(async () => {
      let changed = false
      const next = new Map(this.entries)
      for (const [key, item] of next) {
        if (item.sessionId === sessionId) {
          next.delete(key)
          changed = true
        }
      }
      if (changed) await this.commit(next)
    })
  }

  close(): Promise<void> {
    this.closed = true
    this.watchClock()
    return this.lock(async () => {
      const next = new Map(this.entries)
      for (const [key, item] of next)
        if (item.state === 'waiting' || item.state === 'sending')
          next.set(key, { ...item, state: item.state === 'sending' ? 'uncertain' : 'parked', reason: 'Host 已停止，请确认队列' })
      if (next.size) await this.commit(next)
    })
  }

  private async checkEditors(item: Record): Promise<void> {
    for (const group of item.editedUploads ?? []) await this.options.check(group.actor, item.sessionId, item.model, item.binding)
    if (item.editor) await this.options.check(item.editor, item.sessionId, item.model, item.binding)
  }

  private async checkWriters(source: Record): Promise<void> {
    await this.options.check(source, source.sessionId, source.model, source.binding)
    await this.checkEditors(source)
  }

  private async writerRefusal(item: Record, error: unknown): Promise<AppError> {
    // An expired window on a retry says nothing about whether the driver accepted the first attempt.
    if (item.state === 'uncertain' || item.state === 'sending') return this.unknownSend(item)
    const held = error instanceof AppError ? PARKING_REFUSALS.get(error.code) : undefined
    if (held) {
      await this.patch(item, { state: 'parked', reason: held })
      await this.park(item.sessionId, held === SESSION_ARCHIVED ? held : CONTINUE_QUEUE)
      return error as AppError
    }
    const reason = '设备权限或会话配置已变化，未发送'
    await this.patch(item, { state: 'dropped', reason })
    await this.park(item.sessionId, '上一条未发送，请检查队列')
    return new AppError(409, 'queue-paused', reason)
  }

  private async unknownSend(item: Record): Promise<AppError> {
    await this.patch(item, { state: 'uncertain', reason: '发送结果未确认，请重试这一项' })
    await this.park(item.sessionId, '上一条未确认送达，请确认队列')
    return new AppError(503, 'queue-send-unknown', '这条消息的发送结果未确认，请在队列里重试这一项。')
  }

  private async dispatch(
    item: Record,
    resume?: { authorize: (() => Promise<void>) | undefined; sender: QueueActor | undefined; resumeIds?: ReadonlySet<string> | undefined },
  ): Promise<void> {
    const { authorize, sender } = resume ?? {}
    const source = deliveryWriters(item)
    try {
      await this.checkWriters(source)
    } catch (error) {
      const refusal = await this.writerRefusal(item, error)
      if (resume) throw refusal
      return
    }
    this.assertOpen()
    await this.patch(item, { state: 'sending', reason: undefined })
    const beforeSend =
      item.editor || authorize
        ? async () => {
            await this.checkEditors(source)
            await authorize?.()
          }
        : undefined
    try {
      await this.options.send(source, item.sessionId, {
        text: item.text!,
        requestId: item.sendRequestId,
        queuedAt: item.queuedAt,
        itemId: item.id,
        ...(sender ? { sender } : {}),
        ...(item.teamRequest ? { teamRequest: true } : {}),
        ...(item.attachmentIds ? { attachmentIds: item.attachmentIds, attachmentRequestId: item.requestId } : {}),
        ...(source.editor ? { editor: source.editor } : {}),
        ...(item.coauthors ? { coauthors: item.coauthors } : {}),
        ...(beforeSend ? { authorize: beforeSend } : {}),
        ...(item.model ? { model: item.model } : {}),
        ...(item.binding ? { binding: item.binding } : {}),
      })
    } catch (error) {
      let failure: AppError
      if (
        item.state === 'uncertain'
        || item.state === 'sending'
        || !(error instanceof AppError && refusedBeforeAccepting(error.status, error.code))
      ) {
        failure = await this.unknownSend(item)
      } else if (PARKING_REFUSALS.has(error.code)) {
        failure = await this.writerRefusal(item, error)
      } else if (error.code === 'task-running' && (await this.waitAgain(item, resume !== undefined))) {
        failure = error
      } else {
        const approval =
          error.code === 'scope-required'
          && (error.details?.required === 'approve:standard' || error.details?.required === 'approve:elevated')
        const reason = approval ? '部分设备缺少当前权限档位所需的审批权限，请检查队列' : '发送未被接受，请检查队列'
        await this.patch(item, { state: 'parked', reason })
        await this.park(item.sessionId, approval ? CONTINUE_QUEUE : '上一条未发送，请检查队列')
        failure = error
      }
      if (resume) throw failure
      return
    }
    // Acceptance is settled. Only followers need the new run ID, and a failed read must not strand this receipt.
    const followers: Record[] = []
    let blocked = false
    for (const row of this.items(item.sessionId)) {
      if (row.id === item.id) continue
      if (row.state === 'waiting') {
        followers.push(row)
        continue
      }
      if (resume && !blocked && row.state === 'parked' && (!resume.resumeIds || resume.resumeIds.has(row.id))) {
        followers.push(row)
        continue
      }
      blocked = true
    }
    const next = new Map(this.entries)
    next.set(item.id, { ...item, state: 'sent', text: undefined, attachmentIds: undefined, editedUploads: undefined, reason: undefined })
    if (followers.length) {
      const runId = (await this.options.head(item.sessionId).catch(() => undefined))?.summary.runId
      for (const pending of followers) {
        if (runId) next.set(pending.id, { ...pending, state: 'waiting', waitRunId: runId, reason: undefined })
        else if (pending.state === 'waiting') next.set(pending.id, { ...pending, state: 'parked', reason: '无法确认本轮进度，请核对队列' })
      }
    }
    await this.commit(next)
    this.options.changed(item.sessionId)
    await this.overtake(item.sessionId)
  }

  /**
   * The Harness began a turn by itself just before the item reached it. An item sent on its own waits for that turn; one
   * a person sent goes back to where it was, and the person is told. `false`: no turn runs, so the refusal means
   * something else.
   */
  private async waitAgain(item: Record, byHand: boolean): Promise<boolean> {
    const head = await this.options.head(item.sessionId).catch(() => undefined)
    if (!head?.summary.runId || !ACTIVE.has(head.summary.status)) return false
    await this.save(byHand ? item : { ...item, state: 'waiting', waitRunId: head.summary.runId, reason: undefined })
    return true
  }

  /** The items in their order, without the one that waits for its time. */
  private items(sessionId: string): readonly Record[] {
    return this.bySession.get(sessionId) ?? []
  }
  /** What a person sees of the queue: the item that waits for its time stands last. */
  private shown(sessionId: string): readonly Record[] {
    const timed = this.timed.get(sessionId)
    return timed ? [...this.items(sessionId), timed] : this.items(sessionId)
  }
  /** After every change to `entries`, so `items` reads them as they now are. */
  private index(): void {
    const bySession = new Map<string, Record[]>()
    this.timed = new Map()
    this.receiptsByDevice.clear()
    this.visible = 0
    this.pendingCount = 0
    for (const item of this.entries.values()) {
      this.receiptsByDevice.set(item.deviceId, (this.receiptsByDevice.get(item.deviceId) ?? 0) + 1)
      if (!VISIBLE.has(item.state)) continue
      this.visible++
      if (item.state === 'timed') {
        this.timed.set(item.sessionId, item)
        continue
      }
      if (willDispatchByItself(item)) this.pendingCount++
      const items = bySession.get(item.sessionId)
      if (items) items.push(item)
      else bySession.set(item.sessionId, [item])
    }
    this.bySession = bySession
    this.watchClock()
  }
  private find(sessionId: string, id: string): Record {
    const item = this.entries.get(id)
    if (!item || item.sessionId !== sessionId) throw new AppError(404, 'queue-not-found', '找不到这条排队内容')
    return item
  }
  private assertOpen(): void {
    if (this.closed) throw new AppError(503, 'host-closing', 'Host 正在停止，队列已暂停')
  }
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
  private async park(sessionId: string, reason: string, timed = false): Promise<void> {
    const next = new Map(this.entries)
    for (const [key, item] of next)
      if (item.sessionId === sessionId && (item.state === 'waiting' || (timed && item.state === 'timed')))
        next.set(key, { ...item, state: 'parked', reason })
    await this.commit(next)
    this.options.changed(sessionId)
  }
  private async patch(item: Record, patch: Partial<Record>): Promise<void> {
    await this.save({ ...item, ...patch })
  }
  private async save(item: Record): Promise<void> {
    const next = new Map(this.entries)
    next.set(item.id, item)
    await this.commit(next)
    this.options.changed(item.sessionId)
  }
  private async commit(next: Map<string, Record>): Promise<void> {
    await writeFileAtomic(join(this.options.dataDir, 'queues.json'), JSON.stringify({ version: 1, items: [...next.values()] }))
    this.entries = next
    this.index()
    this.unconfirmedWrites.clear()
    for (const group of this.releaseAfterCommit) {
      try {
        await this.options.releaseAttachments?.(group.actor, group.sessionId, group.ids, group.requestId)
        this.releaseAfterCommit.delete(group)
      } catch {
        // The edit is durable. Keep the claim protected and try the release again after the next queue write.
      }
    }
  }
  private lock<T>(action: () => Promise<T>): Promise<T> {
    const result = this.serial.then(action)
    this.serial = result.then(
      () => {},
      () => {},
    )
    return result
  }
}
