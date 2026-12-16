import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { availableParallelism } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { AgentBatch, AgentBatchItem, AgentBatchControl } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { AgentJournal } from './agent-journal.ts'
import type { DeviceCaller } from './routes/registry.ts'

const identifier = z.string().min(1).max(256)
const action = z.strictObject({
  requestId: z.string().uuid(),
  action: z.enum(['pause', 'resume', 'stop', 'revoke']),
  revision: z.number().int().nonnegative(),
})
const entry = z.strictObject({
  id: identifier,
  kind: z.enum(['consult', 'code']),
  requestId: identifier,
  after: z.array(identifier).optional(),
  state: z.enum(['queued', 'starting', 'launched', 'failed', 'unknown', 'cancelled', 'blocked']),
})
const record = z.strictObject({
  id: z.string().uuid(),
  sourceAgentId: identifier,
  sourceSessionId: identifier,
  sourceMessageId: identifier,
  runId: identifier,
  createdAt: z.string().datetime(),
  revision: z.number().int().nonnegative(),
  paused: z.boolean(),
  stopping: z.boolean(),
  items: z.array(entry),
  receipts: z.array(z.strictObject({ deviceId: identifier, requestId: identifier, hash: identifier })),
})
const schema = z.strictObject({ version: z.literal(1), records: z.array(record) })
type Store = z.infer<typeof schema>
type RecordOfBatch = z.infer<typeof record>
type Item = z.infer<typeof entry>
export type BatchInput = Pick<AgentBatchItem, 'kind' | 'name' | 'id' | 'goal' | 'mode' | 'after' | 'worktree'>
export type BatchOrigin = Pick<RecordOfBatch, 'sourceAgentId' | 'sourceSessionId' | 'sourceMessageId' | 'runId'>
type Check = () => void
export interface BatchReport {
  view: AgentBatchItem
  /** Only when the original new-session prompt still owns the target's running turn. */
  cancelRunId?: string
}
interface Options {
  check(caller: DeviceCaller, owner: string, session: string, write: boolean): void
  audit(caller: DeviceCaller, owner: string, batch: string, input: AgentBatchControl, res?: ServerResponse): Promise<void>
  report(caller: DeviceCaller, owner: string, session: string, requests: ReadonlySet<string>): Promise<Map<string, BatchReport>>
  changed(): void
  parallelism?: () => number
}
const conflict = () => new AppError(409, 'agent-batch-changed', '分工已变化，请刷新后重试。')
const expired = () => new AppError(409, 'agent-batch-expired', '本次追加授权已结束或配置有变化，请重新提交分工。')
const missing = () => new AppError(404, 'agent-batch-missing', '找不到这次分工。')
const terminal = new Set<AgentBatchItem['status']>(['returned', 'completed', 'failed', 'blocked', 'cancelled'])
const matches = (row: RecordOfBatch, origin: BatchOrigin) =>
  row.sourceAgentId === origin.sourceAgentId
  && row.sourceSessionId === origin.sourceSessionId
  && row.runId === origin.runId
  && row.sourceMessageId === origin.sourceMessageId

/** The journal contains only identities, decisions and scheduling state. Text and results belong to
 * the existing private mention and handoff stores. Neither a restart nor an unknown write replays a start. */
export class AgentBatches {
  private readonly grants = new Map<string, { key: string; origin: BatchOrigin; check: Check }>()
  private readonly active = new Map<string, { labels: Map<string, BatchInput>; done: Promise<void> }>()
  private closed = false
  private constructor(
    private readonly journal: AgentJournal<Store>,
    private readonly options: Options,
  ) {}
  static async open(dataDir: string, options: Options) {
    const journal = await AgentJournal.open<Store>(
      dataDir,
      'agent-batches.json',
      schema,
      { version: 1, records: [] },
      { directory: 'agents', retryMs: 1000 },
    )
    await journal.change('startup', 'startup', draft => {
      let changed = false
      for (const row of draft.records) {
        if (row.paused) {
          row.paused = false
          changed = true
        }
        for (const item of row.items) {
          if (item.state === 'queued' || item.state === 'starting') {
            item.state = item.state === 'queued' ? 'cancelled' : 'unknown'
            changed = true
          }
        }
      }
      return { value: true, changed }
    })
    return new AgentBatches(journal, options)
  }

  end(session: string, run?: string) {
    for (const [id, grant] of this.grants)
      if (grant.origin.sourceSessionId === session && (!run || grant.origin.runId === run)) this.grants.delete(id)
  }
  async forget(kind: 'agent' | 'session', id: string) {
    await this.journal.recover()
    await this.journal.change('forget:' + kind + ':' + id, id, draft => {
      const before = draft.records.length
      draft.records = draft.records.filter(row => (kind === 'agent' ? row.sourceAgentId : row.sourceSessionId) !== id)
      return { value: true, changed: before !== draft.records.length }
    })
  }
  private row(id: string) {
    const row = this.journal.read(state => state.records.find(r => r.id === id))
    if (!row) throw missing()
    return row
  }
  private grant(id: string) {
    const grant = this.grants.get(id)
    if (grant) {
      try {
        grant.check()
        return grant
      } catch {
        this.grants.delete(id)
      }
    }
    return undefined
  }
  mayAppend(id: string, origin: BatchOrigin, key: string) {
    const row = this.row(id)
    if (!matches(row, origin) || row.stopping || this.active.has(id)) throw expired()
    return this.grant(id)?.key === key
  }

  async list(caller: DeviceCaller, owner: string, session: string) {
    const check = () => this.options.check(caller, owner, session, false)
    check()
    await this.journal.recover()
    const rows = this.journal.read(state => state.records.filter(row => row.sourceAgentId === owner && row.sourceSessionId === session))
    if (!rows.length) return []
    const reports = await this.options.report(caller, owner, session, new Set(rows.flatMap(row => row.items.map(item => item.requestId))))
    check()
    const batches: AgentBatch[] = []
    for (const row of rows.toReversed()) {
      const labels = this.active.get(row.id)?.labels
      const items = row.items.map((item): AgentBatchItem => {
        const report = reports.get(item.requestId)
        const info = report?.view ?? labels?.get(item.id)
        const status =
          report?.view.status
          ?? (item.state === 'launched' ? 'unknown' : item.state === 'queued' && item.after?.length ? 'waiting' : item.state)
        return {
          name: '',
          goal: '',
          ...info,
          id: item.id,
          kind: item.kind,
          ...(item.after ? { after: item.after } : {}),
          status: row.stopping && report?.cancelRunId ? 'stopping' : status,
        }
      })
      const live = items.some(item => !terminal.has(item.status))
      batches.push({
        id: row.id,
        sourceAgentId: owner,
        sourceSessionId: session,
        sourceMessageId: row.sourceMessageId,
        createdAt: row.createdAt,
        revision: row.revision,
        paused: row.paused,
        stopping: row.stopping && live,
        allowAdditions: !!this.grant(row.id),
        items,
      })
    }
    return batches
  }

  async control(
    caller: DeviceCaller,
    owner: string,
    batchId: string,
    body: unknown,
    cancel: (target: string, runId: string, requestId: string) => Promise<void>,
    res?: ServerResponse,
  ) {
    const input = action.parse(body)
    await this.journal.recover()
    const row = this.row(batchId)
    if (row.sourceAgentId !== owner) throw missing()
    const check = () => this.options.check(caller, owner, row.sourceSessionId, true)
    const hash = sha256Hex(canonicalJson(input))
    const deviceId = caller.device.id
    await this.journal.change(
      'control:' + batchId + ':' + deviceId + ':' + input.requestId,
      hash,
      async draft => {
        const current = draft.records.find(r => r.id === batchId)
        if (!current) throw missing()
        const receipt = current.receipts.find(r => r.requestId === input.requestId && r.deviceId === deviceId)
        if (receipt) {
          if (receipt.hash !== hash) throw conflict()
          return { value: true, changed: false }
        }
        if (input.revision !== current.revision || current.stopping) throw conflict()
        if (input.action === 'revoke' && !this.grant(batchId)) throw conflict()
        if (input.action === 'pause' && (current.paused || !current.items.some(item => item.state === 'queued'))) throw conflict()
        if (input.action === 'resume' && !current.paused) throw conflict()
        await this.options.audit(caller, owner, batchId, input, res)
        if (input.action === 'pause' || input.action === 'resume') current.paused = input.action === 'pause'
        if (input.action === 'stop') {
          current.paused = false
          current.stopping = true
          for (const item of current.items) if (item.state === 'queued') item.state = 'cancelled'
        }
        current.revision++
        current.receipts.push({ requestId: input.requestId, deviceId, hash })
        return {
          value: true,
          afterPublish: () => {
            if (input.action === 'stop' || input.action === 'revoke') this.grants.delete(batchId)
            this.options.changed()
          },
        }
      },
      check,
    )
    if (input.action === 'stop') {
      // The launching tool checks stopping before every new start. Wait out any start already past its last check.
      await this.active.get(batchId)?.done
      const current = this.row(batchId)
      const reports = await this.options.report(
        caller,
        owner,
        row.sourceSessionId,
        new Set(current.items.filter(item => item.kind === 'code').map(item => item.requestId)),
      )
      let failure: unknown
      for (const { view, cancelRunId } of reports.values()) {
        if (!view.targetSessionId || !cancelRunId) continue
        check()
        try {
          await cancel(view.targetSessionId, cancelRunId, sha256Hex([input.requestId, view.id, cancelRunId].join('/')))
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) throw failure
    }
    check()
    return { accepted: true as const }
  }

  private async setState(batchId: string, item: Item, state: Item['state']) {
    return this.journal.change(batchId + ':' + item.id + ':' + state, state, draft => {
      const batch = draft.records.find(row => row.id === batchId)
      const current = batch?.items.find(row => row.id === item.id)
      if (!current || !batch) throw missing()
      if (current.state !== item.state || (state === 'starting' && (batch.paused || batch.stopping)))
        return { value: false, changed: false }
      current.state = state
      return { value: true, afterPublish: this.options.changed }
    })
  }

  /** A single review is consumed exactly once. Launch is serial, execution is parallel. A waiting
   * dependency does not hold up unrelated work or create a background authority. */
  async run<T>(input: {
    caller: DeviceCaller
    origin: BatchOrigin
    items: BatchInput[]
    signal: AbortSignal
    check: Check
    appendTo?: string
    grantKey?: string
    useGrant?: string
    start: (item: BatchInput, requestId: string, batchId: string, check: Check) => Promise<T>
  }) {
    const { origin, items, caller, signal } = input
    const batchId = input.appendTo ?? randomUUID()
    const results: T[] = []
    const check = () => {
      signal.throwIfAborted()
      if (this.closed) throw expired()
      input.check()
      if (input.useGrant && this.grant(batchId)?.key !== input.useGrant) throw expired()
    }
    check()
    if (this.active.has(batchId)) throw conflict()
    const suffix = input.appendTo ? randomUUID() + '-' : ''
    const labels = new Map(items.map(item => [suffix + item.id, item]))
    let finish!: () => void
    const done = new Promise<void>(resolve => {
      finish = resolve
    })
    this.active.set(batchId, { labels, done })
    const pending: Item[] = items.map(item => ({
      id: suffix + item.id,
      kind: item.kind,
      state: 'queued',
      requestId: sha256Hex(canonicalJson(['agent-batch', batchId, suffix + item.id])),
      ...(item.after?.length ? { after: item.after.map(id => suffix + id) } : {}),
    }))
    try {
      await this.journal.change(
        'start:' + batchId + suffix,
        batchId,
        draft => {
          if (input.appendTo) {
            const row = draft.records.find(r => r.id === batchId)
            if (!row || !matches(row, origin) || row.stopping) throw expired()
            row.items.push(...pending)
            row.revision++
          } else {
            draft.records.push({
              ...origin,
              id: batchId,
              createdAt: new Date().toISOString(),
              revision: 0,
              paused: false,
              stopping: false,
              items: pending,
              receipts: [],
            })
          }
          return { value: true, afterPublish: this.options.changed }
        },
        check,
      )
      if (input.grantKey) this.grants.set(batchId, { key: input.grantKey, check: input.check, origin })
      const inFlight = new Set<string>()
      const settled = new Map<string, AgentBatchItem['status']>()
      let backoff = 200
      while (true) {
        const batch = this.row(batchId)
        const waiting = batch.items.filter(item => item.state === 'queued')
        if (!waiting.length || batch.stopping) break
        check()
        if (batch.paused) {
          await delay(250, undefined, { signal })
          continue
        }
        // Bound concurrent work by the resources available to active dispatches, never the plan length.
        // Completed predecessors are immutable for this run. Do not reread their transcripts on each tick.
        const slots = Math.max(1, Math.floor((this.options.parallelism?.() ?? availableParallelism()) / this.active.size))
        let next = waiting.find(item => !item.after?.length)
        if (!next || inFlight.size >= slots) {
          const reports = await this.options.report(caller, origin.sourceAgentId, origin.sourceSessionId, inFlight)
          check()
          for (const key of inFlight) {
            const status = reports.get(key)?.view.status ?? 'unknown'
            if (terminal.has(status) || status === 'unknown') {
              inFlight.delete(key)
              settled.set(key, status)
            }
          }
          if (inFlight.size >= slots) {
            await delay(backoff, undefined, { signal })
            backoff = Math.min(2000, backoff * 2)
            continue
          }
          if (!next) {
            const byId = new Map(batch.items.map(item => [item.id, item]))
            let blocked = false
            for (const item of waiting) {
              const states = item.after!.map(id => {
                const ref = byId.get(id)!
                return settled.get(ref.requestId) ?? ref.state
              })
              if (states.some(s => s === 'failed' || s === 'cancelled' || s === 'blocked' || s === 'unknown')) {
                await this.setState(batchId, item, 'blocked')
                blocked = true
                continue
              }
              if (states.every(s => s === 'returned' || s === 'completed')) {
                next = item
                break
              }
            }
            if (!next) {
              if (!blocked) {
                await delay(backoff, undefined, { signal })
                backoff = Math.min(2000, backoff * 2)
              }
              continue
            }
          }
        }
        backoff = 200
        if (!(await this.setState(batchId, next, 'starting'))) continue
        const verify = () => {
          check()
          if (this.journal.read(state => state.records.find(r => r.id === batchId)?.stopping) !== false) throw conflict()
        }
        const starting = { ...next, state: 'starting' as const }
        try {
          verify()
          results.push(await input.start(labels.get(next.id)!, next.requestId, batchId, verify))
          inFlight.add(next.requestId)
        } catch (error) {
          await this.setState(
            batchId,
            starting,
            error instanceof AppError && error.status < 500 && error.status !== 408 ? 'failed' : 'unknown',
          )
          if (signal.aborted) throw error
          continue
        }
        await this.setState(batchId, starting, 'launched')
      }
    } finally {
      try {
        await this.journal.recover()
        await this.journal.change('finish:' + batchId + suffix, batchId, draft => {
          const row = draft.records.find(r => r.id === batchId)
          if (!row) return { value: false, changed: false }
          let changed = row.paused
          row.paused = false
          for (const item of row.items)
            if (labels.has(item.id) && (item.state === 'queued' || item.state === 'starting')) {
              item.state = item.state === 'queued' ? 'cancelled' : 'unknown'
              changed = true
            }
          return { value: true, changed, afterPublish: this.options.changed }
        })
      } finally {
        this.active.delete(batchId)
        finish()
      }
    }
    return { batchId, results }
  }
  async close() {
    this.closed = true
    this.grants.clear()
    await this.journal.close()
  }
}
