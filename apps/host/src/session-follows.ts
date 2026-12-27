import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import {
  CODE_SESSION_INSPECT_PARTS,
  SESSION_FOLLOW_DURATIONS,
  SESSION_FOLLOW_EVENTS,
  SESSION_FOLLOW_LIMITS,
  projectSessionEligible,
  type SessionFollow,
  type SessionFollowReceipt,
  type SessionSourceVersion,
  type TaskSummary,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { AgentJournal } from './agent-journal.ts'
import { opaqueId, hex64 } from './audit-actions/fields.ts'
import { coordinatorAgentId } from './project-coordinators.ts'
import { codeSessionInspectUnavailable } from './project-session-lookup.ts'
import { WORK_RECEIPT_TTL_MS } from './work-items.ts'

const version = z.strictObject({ sessionId: opaqueId, updatedAt: z.iso.datetime({ offset: true }), runId: opaqueId.optional() })
const uuid = z.string().uuid()
const scope = { agentId: coordinatorAgentId, projectId: opaqueId }
const eventSchema = z.enum(SESSION_FOLLOW_EVENTS)
const durationSchema = z.enum(SESSION_FOLLOW_DURATIONS)
const policy = { ...scope, events: eventSchema, duration: durationSchema, itemId: opaqueId.optional() }
const max = SESSION_FOLLOW_LIMITS.sources
const sourcesSchema = z
  .array(version)
  .min(1)
  .max(max)
  .refine(rows => new Set(rows.map(r => r.sessionId)).size === rows.length)
export const inspectionInput = version.extend({ ...scope, part: z.enum(CODE_SESSION_INSPECT_PARTS) })
export const followInput = z
  .discriminatedUnion('op', [
    z.strictObject({ requestId: uuid, op: z.literal('start'), ...policy, sources: sourcesSchema }),
    z.strictObject({ requestId: uuid, op: z.literal('stop'), id: uuid }),
    z.strictObject({ requestId: uuid, op: z.literal('ack'), id: uuid, noticeId: uuid }),
  ])
  .refine(body => body.op !== 'start' || (body.itemId ? true : body.sources.length === 1 && body.duration !== 'task'))
type Change = z.infer<typeof followInput>

const cursorSchema = z.strictObject({ sessionId: opaqueId, result: opaqueId.optional(), attention: hex64.optional() })
const notice = z.strictObject({
  id: uuid,
  sessionId: opaqueId,
  runId: opaqueId,
  kind: z.enum(['result', 'attention']),
  at: z.iso.datetime(),
})
const grant = z
  .strictObject({
    id: uuid,
    deviceId: opaqueId,
    epoch: uuid.nullable(),
    ...policy,
    createdAt: z.iso.datetime(),
    cursors: z.array(cursorSchema).min(1).max(max),
    finished: z.literal(true).optional(),
    notices: z.array(notice).max(max * 2),
  })
  .refine(
    r =>
      new Set(r.cursors.map(c => c.sessionId)).size === r.cursors.length
      && r.notices.every(n => r.cursors.some(c => c.sessionId === n.sessionId))
      && (r.itemId || (r.cursors.length === 1 && r.duration !== 'task')),
  )
const receipt = z.strictObject({
  key: hex64,
  hash: hex64,
  at: z.number().int().nonnegative(),
  id: uuid,
  auditMissing: z.literal(true).optional(),
})
const receiptLimit = 10000
const receiptKey = (deviceId: string, requestId: string) => sha256Hex(canonicalJson([deviceId, requestId]))
const schema = z.strictObject({
  version: z.literal(1),
  grants: z.array(grant).max(2048),
  receipts: z.array(receipt).max(receiptLimit),
})
type FollowGrant = z.infer<typeof grant>
type Cursor = z.infer<typeof cursorSchema>
type State = z.infer<typeof schema>

export const sourceChanged = () => new AppError(409, 'session-source-changed', '会话已有更新，请重新查看后再选择。')
const followChanged = () => new AppError(409, 'session-follow-changed', '跟进范围已变化，请刷新后核对。')

export function sameVersion(task: TaskSummary, source: SessionSourceVersion) {
  return task.id === source.sessionId && task.updatedAt === source.updatedAt && task.runId === source.runId
}

export interface FollowEnvironment {
  /** Missing data suspends a grant. A known revocation, removal, or closed task retires it. */
  access: (row: FollowGrant) => 'allow' | 'suspend' | 'remove'
  observe: (id: string) => Promise<{ task: TaskSummary; waiting: string[] } | undefined>
  changed: () => void
  failed: () => void
}
type Observation = NonNullable<Awaited<ReturnType<FollowEnvironment['observe']>>>
function readCursor({ task, waiting }: Observation): Cursor {
  const active = task.status === 'running' || task.status === 'waiting-approval'
  const result = task.runId && !active && task.runOutcome === 'completed' ? task.runId : undefined
  const attention =
    task.runId && (waiting.length || task.status === 'waiting-approval')
      ? sha256Hex(canonicalJson([task.runId, waiting.toSorted()]))
      : undefined
  return { sessionId: task.id, ...(result ? { result } : {}), ...(attention ? { attention } : {}) }
}

function project(row: FollowGrant): SessionFollow {
  const { id, agentId, projectId, itemId, events, duration, createdAt, notices, finished } = row
  return {
    id,
    agentId,
    projectId,
    ...(itemId ? { itemId } : {}),
    sessionIds: row.cursors.map(c => c.sessionId),
    events,
    duration,
    createdAt,
    notices,
    ...(finished ? { finished } : {}),
  }
}

/** The journal stores a cursor and the latest unread event of each kind per source. It never runs an Agent. */
export class SessionFollows {
  private readonly watched = new Set<string>()
  private readonly retiring = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private pending = new Set<string>()
  private running?: Promise<void>
  private environment?: FollowEnvironment
  private closed = false
  private constructor(
    private readonly journal: AgentJournal<State>,
    private readonly now: () => number,
  ) {}
  static async open(dataDir: string, now: () => number) {
    const journal = await AgentJournal.open(
      dataDir,
      'session-follows.json',
      schema,
      { version: 1, grants: [], receipts: [] },
      { directory: 'agents', retryMs: 1000 },
    )
    return new SessionFollows(journal, now)
  }
  bind(environment: FollowEnvironment) {
    this.environment = environment
    this.reindex()
    this.touch()
  }
  private reindex() {
    this.watched.clear()
    if (this.retiring.size) {
      const survivors = new Set(this.journal.read(state => state.grants.map(r => r.id)))
      for (const id of this.retiring) if (!survivors.has(id)) this.retiring.delete(id)
    }
    for (const id of this.journal.read(state => state.grants.flatMap(g => g.cursors.map(c => c.sessionId)))) this.watched.add(id)
  }
  private published = () => {
    this.reindex()
    if (!this.closed) this.environment?.changed()
  }
  /** Once removal is known, even a fast regrant cannot revive this ID before the journal publishes. */
  private access(row: FollowGrant) {
    if (this.retiring.has(row.id)) return 'remove'
    const access = this.environment?.access(row) ?? 'suspend'
    if (access === 'remove') {
      this.retiring.add(row.id)
      this.touch(row.cursors[0]?.sessionId)
    }
    return access
  }
  list(deviceId: string, visible: ReadonlyMap<string, TaskSummary>): SessionFollow[] {
    if (!this.environment || this.journal.hasPending() || !this.watched.size) return []
    return this.journal.read(state =>
      state.grants
        .filter(
          row =>
            row.deviceId === deviceId
            && this.access(row) === 'allow'
            && row.cursors.every(c => {
              const task = visible.get(c.sessionId)
              return task && !task.archived && projectSessionEligible(task, row.projectId)
            }),
        )
        .map(project),
    )
  }
  recorded(deviceId: string, requestId: string) {
    const key = receiptKey(deviceId, requestId)
    return this.journal.read(state => state.receipts.some(r => r.key === key))
  }
  async change(
    input: Change,
    actor: { deviceId: string; epoch: string | null; authorize: () => void },
    audit: (value: SessionFollow) => Promise<boolean>,
  ): Promise<SessionFollowReceipt & { auditMissing?: true }> {
    const env = this.environment
    if (!env || this.closed) throw followChanged()
    const { deviceId, epoch, authorize } = actor
    const key = receiptKey(deviceId, input.requestId)
    const hash = sha256Hex(canonicalJson(input))
    const requestId = input.requestId
    const result = await this.journal.change<SessionFollowReceipt & { auditMissing?: true }>(
      key,
      hash,
      async state => {
        const prev = state.receipts.find(r => r.key === key)
        if (prev) {
          if (prev.hash !== hash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同修改。')
          return { value: { id: prev.id, requestId, ...(prev.auditMissing ? { auditMissing: true as const } : {}) }, changed: false }
        }
        const at = this.now()
        state.grants = state.grants.filter(g => this.access(g) !== 'remove')
        let row: FollowGrant
        if (input.op === 'start') {
          if (state.grants.filter(g => g.deviceId === deviceId).length >= SESSION_FOLLOW_LIMITS.perDevice)
            throw new AppError(409, 'session-follow-limit', '这台设备的跟进已满，请先停止不需要的跟进。')
          const { sources, agentId, projectId, itemId, events, duration } = input
          if (
            state.grants.some(
              g =>
                g.deviceId === deviceId
                && g.agentId === agentId
                && !g.finished
                && g.cursors.some(c => sources.some(s => s.sessionId === c.sessionId)),
            )
          )
            throw new AppError(409, 'session-follow-exists', '已经在跟进其中的会话。请先查看或停止原跟进。')
          row = {
            id: randomUUID(),
            deviceId,
            epoch,
            createdAt: new Date(at).toISOString(),
            agentId,
            projectId,
            events,
            duration,
            ...(itemId ? { itemId } : {}),
            notices: [],
            cursors: sources.map(s => ({ sessionId: s.sessionId })),
          }
          if (env.access(row) !== 'allow') throw followChanged()
          const readings = await Promise.all(sources.map(s => env.observe(s.sessionId)))
          authorize()
          row.cursors = readings.map((reading, i) => {
            if (!reading || reading.task.archived || !projectSessionEligible(reading.task, projectId)) throw codeSessionInspectUnavailable()
            if (!reading.task.runId || !sameVersion(reading.task, sources[i])) throw sourceChanged()
            return readCursor(reading)
          })
          state.grants.push(row)
        } else {
          const found = state.grants.find(g => g.id === input.id && g.deviceId === deviceId && g.epoch === epoch)
          if (!found) throw followChanged()
          row = found
          if (input.op === 'ack') {
            if (!row.notices.some(n => n.id === input.noticeId)) throw followChanged()
            row.notices = row.notices.filter(n => n.id !== input.noticeId)
          }
          if (input.op === 'stop' || (row.finished && !row.notices.length)) state.grants = state.grants.filter(g => g.id !== row.id)
        }
        authorize()
        const ok = await audit(project(row))
        authorize()
        if (input.op === 'start' && env.access(row) !== 'allow') throw followChanged()
        const extra = ok ? {} : { auditMissing: true as const }
        state.receipts = state.receipts.filter(r => r.at >= at - WORK_RECEIPT_TTL_MS).slice(1 - receiptLimit)
        state.receipts.push({ key, hash, at, id: row.id, ...extra })
        return { value: { id: row.id, requestId, ...extra }, afterPublish: this.published }
      },
      authorize,
    )
    this.touch()
    return result
  }
  /** Close and reopen may arrive within one debounce interval. End the original grant at the first change. */
  itemChanged(item: { id: string; closedAt?: string; sessionIds: readonly string[] }) {
    if (this.closed || !this.watched.size) return
    const sessions = new Set(item.sessionIds)
    void this.retire(
      row => row.itemId === item.id && ((!!item.closedAt && row.duration === 'task') || row.cursors.some(c => !sessions.has(c.sessionId))),
    )
    this.touch()
  }
  /** Coalesce a burst of stream frames without holding up the actual session or snapshot. */
  touch(sessionId?: string) {
    if (this.closed || !this.environment || !this.watched.size) return
    if (sessionId) {
      if (!this.watched.has(sessionId)) return
      this.pending.add(sessionId)
    } else for (const id of this.watched) this.pending.add(id)
    this.schedule()
  }
  private schedule() {
    if (this.closed || this.timer || this.running || !this.pending.size) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const ids = this.pending
      this.pending = new Set()
      this.running = this.observe(ids)
        .catch(() => {
          if (!this.closed) this.environment?.failed()
        })
        .finally(() => {
          this.running = undefined
          this.schedule()
        })
    }, 120)
    this.timer.unref()
  }
  private async observe(ids: ReadonlySet<string>) {
    const env = this.environment!
    if (this.journal.hasPending()) await this.journal.recover()
    const targets = this.journal.read(state => state.grants.filter(g => g.cursors.some(c => ids.has(c.sessionId))))
    if (!targets.length) return
    const wanted = new Set(
      targets.flatMap(g =>
        this.access(g) === 'allow' && !g.finished ? g.cursors.filter(c => ids.has(c.sessionId)).map(c => c.sessionId) : [],
      ),
    )
    const records = new Map<string, Observation>()
    for (const id of wanted) {
      if (this.closed) return
      const result = await env.observe(id)
      if (result) records.set(id, result)
    }
    const previousNotices = new Set(targets.flatMap(g => g.notices.map(n => n.id)))
    const changes = new Map<string, FollowGrant | null>()
    for (const row of targets) {
      const access = this.access(row)
      if (access === 'remove') {
        changes.set(row.id, null)
        continue
      }
      if (row.finished || access !== 'allow') continue
      for (const cursor of row.cursors) {
        const current = records.get(cursor.sessionId)
        if (!current) continue
        const task = current.task
        if (task.archived || !projectSessionEligible(task, row.projectId)) {
          this.retiring.add(row.id)
          changes.set(row.id, null)
          break
        }
        if (!task.runId) continue
        const next = readCursor(current)
        const kind =
          next.attention && next.attention !== cursor.attention
            ? 'attention'
            : next.result && next.result !== cursor.result
              ? 'result'
              : undefined
        if (!kind) continue
        Object.assign(cursor, next)
        changes.set(row.id, row)
        if (row.events !== 'both' && row.events !== kind) continue
        row.notices = row.notices.filter(n => n.sessionId !== task.id || n.kind !== kind)
        row.notices.push({ id: randomUUID(), sessionId: task.id, kind, runId: task.runId, at: new Date(this.now()).toISOString() })
        if (row.duration === 'once') {
          row.finished = true
          break
        }
      }
    }
    if (!changes.size || this.closed) return
    await this.journal.change(randomUUID(), 'observe', state => {
      let changed = false
      state.grants = state.grants.filter(g => {
        if (!changes.has(g.id)) return true
        const row = changes.get(g.id)
        changed = true
        const access = this.access(g)
        if (!row || access === 'remove') return false
        if (access !== 'allow') return true
        // A concurrent acknowledgement must not be resurrected by this read.
        const existing = new Set(g.notices.map(n => n.id))
        g.cursors = row.cursors
        g.notices = row.notices.filter(n => existing.has(n.id) || !previousNotices.has(n.id))
        if (row.finished) g.finished = true
        return true
      })
      return { value: undefined, changed, afterPublish: this.published }
    })
  }
  async withdraw(sessionId: string) {
    if (!this.watched.has(sessionId) || this.closed) return
    await this.retire(row => row.cursors.some(c => c.sessionId === sessionId))
  }
  private async retire(matches: (row: FollowGrant) => boolean) {
    try {
      if (this.journal.hasPending()) await this.journal.recover()
      const ended = this.journal.read(state => state.grants.filter(matches).map(row => row.id))
      if (!ended.length) return
      for (const id of ended) this.retiring.add(id)
      await this.journal.change(randomUUID(), 'withdraw', state => {
        const count = state.grants.length
        state.grants = state.grants.filter(g => !this.retiring.has(g.id))
        return { value: undefined, changed: count !== state.grants.length, afterPublish: this.published }
      })
    } catch {
      if (!this.closed) {
        this.environment?.failed()
        this.touch()
      }
    }
  }
  async close() {
    this.closed = true
    clearTimeout(this.timer)
    await this.running
    await this.journal.close()
  }
}
