import { createHash, type Hash } from 'node:crypto'
import { chmod, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { z } from 'zod'
import { LISTENER_CLASSES, type ListenerClass } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { AGENT_ACTIONS } from './audit-actions/agents.ts'
import { BROWSER_ACTIONS } from './audit-actions/browser.ts'
import { CHANGE_ACTIONS } from './audit-actions/changes.ts'
import { DEVICE_ACTIONS } from './audit-actions/devices.ts'
import { attachmentId, deviceId, hex64, opaqueId } from './audit-actions/fields.ts'
import { GIT_ACTIONS } from './audit-actions/git.ts'
import { HOST_ACTIONS } from './audit-actions/host.ts'
import { MCP_ACTIONS } from './audit-actions/mcp.ts'
import { NATIVE_APPROVAL_ACTIONS } from './audit-actions/native-approvals.ts'
import { NATIVE_ACTIONS } from './audit-actions/native.ts'
import { PERSONAL_ACTIONS } from './audit-actions/personal.ts'
import { PUSH_ACTIONS } from './audit-actions/push.ts'
import { SESSION_ACTIONS } from './audit-actions/sessions.ts'
import { SIMULATOR_ACTIONS } from './audit-actions/simulators.ts'
import { TERMINAL_ACTIONS } from './audit-actions/terminal.ts'

/** `preset`: no confirmation, because the Host matched the change to its own preset table (a preset's command as it names it). */
export type StepupMethod = 'none' | 'preset' | 'lpc-local' | 'shell-local' | 'offline'
export interface AuditActor {
  deviceId?: string
  listener: ListenerClass | 'host' | 'cli'
  via?: 'http' | 'cli' | 'startup'
}

const GENESIS = '0'.repeat(64)
const FILE = 'audit.jsonl'
/** Where the chain was last verified whole: an optimization of the next start only, never trusted on its own. */
const CHECKPOINT = `${FILE}.checkpoint`
/** A log smaller than this is verified whole at every start, as it costs little; no checkpoint is kept for it. */
const CHECKPOINT_MIN_BYTES = 1 << 20
/** At most this many records share one write and one fsync. */
const BATCH_RECORDS = 512
/** Lines verified between yields to the event loop when the checkpointed part is verified behind the start. */
const VERIFY_CHUNK = 2000

/** Strict detail schema per action, assembled from the per-area files in `audit-actions/`; each action is in one of them. */
export const AUDIT_DETAIL = {
  ...HOST_ACTIONS,
  ...SESSION_ACTIONS,
  ...DEVICE_ACTIONS,
  ...NATIVE_ACTIONS,
  ...PERSONAL_ACTIONS,
  ...AGENT_ACTIONS,
  ...CHANGE_ACTIONS,
  ...GIT_ACTIONS,
  ...TERMINAL_ACTIONS,
  ...BROWSER_ACTIONS,
  ...SIMULATOR_ACTIONS,
  ...NATIVE_APPROVAL_ACTIONS,
  ...PUSH_ACTIONS,
  ...MCP_ACTIONS,
} as const

export type AuditAction = keyof typeof AUDIT_DETAIL
export type AuditDetail<A extends AuditAction> = z.input<(typeof AUDIT_DETAIL)[A]>

const actions = Object.keys(AUDIT_DETAIL) as [AuditAction, ...AuditAction[]]
const targetSchema = z.union([opaqueId, attachmentId, z.literal('')])
const actorSchema = z.strictObject({
  deviceId: deviceId.optional(),
  listener: z.enum([...LISTENER_CLASSES, 'host', 'cli']),
  via: z.enum(['http', 'cli', 'startup']).optional(),
})
const recordSchema = z.strictObject({
  v: z.literal(1),
  seq: z.number().int().min(1),
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
  actor: actorSchema,
  action: z.enum(actions),
  target: targetSchema,
  stepup: z.enum(['none', 'preset', 'lpc-local', 'shell-local', 'offline']),
  detail: z.record(z.string(), z.unknown()),
  prev: hex64,
  hash: hex64,
})
export type AuditRecord = z.infer<typeof recordSchema>

type Failure = { ok: false; line: number; reason: 'json' | 'schema' | 'seq' | 'prev' | 'hash' }
type Verified = { ok: true; head: { seq: number; hash: string }; records: AuditRecord[] }

function hashRecord(record: Omit<AuditRecord, 'hash'>): string {
  return sha256Hex(canonicalJson(record))
}

/**
 * Verifies complete, newline-terminated lines: `lines[from, to)`, continuing the chain from `head` (the record just
 * before `from`). Line numbers in a failure count from the file's first line.
 */
function verifyLines(lines: string[], from = 0, to = lines.length, start = { seq: 0, hash: GENESIS }, keep = true): Verified | Failure {
  let head = start
  const records: AuditRecord[] = []
  for (let index = from; index < to; index++) {
    const line = index + 1
    let value: unknown
    try {
      value = JSON.parse(lines[index]!)
    } catch {
      return { ok: false, line, reason: 'json' }
    }
    const parsed = recordSchema.safeParse(value)
    if (!parsed.success || !AUDIT_DETAIL[parsed.data.action].safeParse(parsed.data.detail).success)
      return { ok: false, line, reason: 'schema' }
    const record = parsed.data
    if (record.seq !== head.seq + 1) return { ok: false, line, reason: 'seq' }
    if (record.prev !== head.hash) return { ok: false, line, reason: 'prev' }
    const { hash, ...body } = record
    if (hashRecord(body) !== hash) return { ok: false, line, reason: 'hash' }
    head = { seq: record.seq, hash }
    if (keep) records.push(record)
  }
  return { ok: true, head, records }
}

function chainBroken(line: number, reason: Failure['reason']): AppError {
  return new AppError(
    500,
    'audit-chain-broken',
    reason === 'schema'
      ? `第 ${line} 行审计记录的格式无法识别，原文件已保留。请使用上次写入数据的版本或更新 Latch，不要删除审计文件。`
      : `审计记录在第 ${line} 行校验失败。原文件已保留，请核对数据来源或恢复完整备份。`,
  )
}

const checkpointSchema = z.strictObject({
  v: z.literal(1),
  bytes: z.number().int().min(1),
  seq: z.number().int().min(1),
  hash: hex64,
  /** SHA-256 of the file's first `bytes` bytes. */
  digest: hex64,
})
type Checkpoint = z.infer<typeof checkpointSchema>

async function readCheckpoint(path: string): Promise<Checkpoint | undefined> {
  try {
    const parsed = checkpointSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/**
 * The records of lines a checkpoint says were verified, read without verifying them again; `undefined` when they do not
 * read as that chain, which a full verification then explains. Only the order, the links and the record's form are
 * looked at here: the hashes and the details are verified behind the start (`AuditLog.verifyBehind`).
 */
function trustedRecords(lines: string[], count: number, checkpoint: Checkpoint): AuditRecord[] | undefined {
  const records: AuditRecord[] = []
  let head = { seq: 0, hash: GENESIS }
  for (let index = 0; index < count; index++) {
    let record: AuditRecord
    try {
      record = JSON.parse(lines[index]!) as AuditRecord
    } catch {
      return undefined
    }
    if (
      !record
      || typeof record !== 'object'
      || record.seq !== head.seq + 1
      || record.prev !== head.hash
      || typeof record.hash !== 'string'
      || !Object.hasOwn(AUDIT_DETAIL, record.action)
      || !record.detail
      || typeof record.detail !== 'object'
      || !record.actor
      || typeof record.actor !== 'object'
    )
      return undefined
    head = { seq: record.seq, hash: record.hash }
    records.push(record)
  }
  return head.seq === checkpoint.seq && head.hash === checkpoint.hash ? records : undefined
}

function splitComplete(text: string): { lines: string[]; tail: string } {
  const end = text.lastIndexOf('\n')
  const complete = end < 0 ? '' : text.slice(0, end)
  return { lines: complete === '' && end < 0 ? [] : complete.split('\n'), tail: text.slice(end + 1) }
}

/**
 * Where the newline-terminated part of `data` ends (the byte offset just past its last newline, 0 without one) and the
 * bytes after it: a final line that was never acknowledged. Byte offsets only, so a tail cut inside a UTF-8 sequence
 * is measured as the bytes on disk.
 */
export function splitTornTail(data: Buffer): { complete: number; tail: Buffer } {
  const complete = data.lastIndexOf(0x0a) + 1
  return { complete, tail: data.subarray(complete) }
}

/** Read-only verification of an audit file (also used by `pnpm latch audit verify`). A torn final line fails as 'json'. */
export async function verifyAuditFile(path: string): Promise<{ ok: true; head: { seq: number; hash: string }; records: number } | Failure> {
  const text = await readFile(path, 'utf8')
  const { lines, tail } = splitComplete(text)
  const result = verifyLines(lines)
  if (!result.ok) return result
  if (tail !== '') return { ok: false, line: lines.length + 1, reason: 'json' }
  return { ok: true, head: result.head, records: result.records.length }
}

/** Read-only snapshot for an offline tool inspecting a running Host; never repairs or appends to its log. */
export async function readLatestAuditRecord(path: string, actions: readonly AuditAction[]): Promise<AuditRecord | undefined> {
  const { lines } = splitComplete(await readFile(path, 'utf8'))
  const verified = verifyLines(lines)
  if (!verified.ok) throw new AppError(500, 'audit-chain-broken', '审计记录无法核对，未执行本机确认。')
  return verified.records.findLast(record => actions.includes(record.action))
}

/** Test seam: the subset of a file handle the log writes through. */
export interface AuditFileHandle {
  write(data: Buffer): Promise<{ bytesWritten: number }>
  sync(): Promise<void>
  truncate(length: number): Promise<void>
  close(): Promise<void>
}
export interface AuditFs {
  open(path: string): Promise<AuditFileHandle>
}

const defaultFs: AuditFs = { open: path => open(path, 'a', 0o600) }

type AuditEvent<A extends AuditAction = AuditAction> = {
  action: A
  actor: AuditActor
  target?: string
  stepup?: StepupMethod
  detail: AuditDetail<A>
}

function unavailable(): AppError {
  return new AppError(503, 'audit-unavailable', '审计记录写入失败，操作未执行')
}

/**
 * Append-only hash chain in `<data>/audit/audit.jsonl`. An append resolves only after its line is fsynced; callers
 * audit before an action takes effect. This is tamper-evident, not tamper-proof: a same-user process can rewrite the
 * file, which clients detect by comparing checkpoints (`hashAt`).
 */
export class AuditLog {
  private queue: Promise<unknown> = Promise.resolve()
  private headState = { seq: 0, hash: GENESIS }
  private readonly hashes: string[] = []
  private readonly latestByAction = new Map<AuditAction, AuditRecord>()
  private presenceCdhashRecorded = false
  private explicitUnattendedLevelChange = false
  /** What full-access sessions started with: their launch fingerprints, definitions and harnesses. */
  private readonly started = { launches: new Set<string>(), definitions: new Set<string>(), harnesses: new Set<string>() }
  private bytes = 0
  /** Where each record's line starts in the file, by `seq - 1`: what `readBefore` seeks to. */
  private readonly offsets: number[] = []
  private poisoned = false
  /** Appends waiting for the next write: they share it (group commit). */
  private batch: Array<{ event: AuditEvent; resolve: (head: { seq: number; hash: string }) => void; reject: (error: unknown) => void }> = []
  /** SHA-256 of the acknowledged bytes so far, for a checkpoint. */
  private readonly digest: Hash = createHash('sha256')
  /** The acknowledged size the last checkpoint written covers, and the threshold for writing one. */
  private checkpointed = 0
  private checkpointMinBytes = CHECKPOINT_MIN_BYTES
  /** A chain found broken behind the start: every append is refused with it. */
  private broken: AppError | undefined
  private saving: Promise<void> | undefined

  private constructor(
    private readonly handle: AuditFileHandle,
    private readonly now: () => number,
    private readonly path: string,
    private readonly checkpointPath: string,
  ) {}

  /**
   * Verifies the chain before anything is appended. With a checkpoint whose digest matches the file's first bytes, the
   * lines after it are verified here and the lines it covers behind the start: appends wait for that, so no record is
   * acknowledged, and no audited action runs, on a chain that does not verify; a broken one refuses every append.
   */
  static async open(directory: string, options: { now?: () => number; fs?: AuditFs; checkpointMinBytes?: number } = {}): Promise<AuditLog> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32' && ((await stat(directory)).mode & 0o077) !== 0) await chmod(directory, 0o700)
    const path = join(directory, FILE)
    const checkpointPath = join(directory, CHECKPOINT)
    let data = Buffer.alloc(0)
    try {
      data = await readFile(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Split on the raw bytes: a torn tail can end inside a UTF-8 sequence, which decodes to a replacement character of
    // another length, so a length taken from decoded text would cut into the last acknowledged line.
    const { complete, tail } = splitTornTail(data)
    const { lines } = splitComplete(data.toString('utf8', 0, complete))
    const checkpoint = await readCheckpoint(checkpointPath)
    let trusted = 0
    let records: AuditRecord[] | undefined
    if (
      checkpoint
      && checkpoint.bytes <= data.length
      && data[checkpoint.bytes - 1] === 0x0a
      && createHash('sha256').update(data.subarray(0, checkpoint.bytes)).digest('hex') === checkpoint.digest
    ) {
      let count = 0
      for (let at = data.indexOf(0x0a); at !== -1 && at < checkpoint.bytes; at = data.indexOf(0x0a, at + 1)) count++
      records = trustedRecords(lines, count, checkpoint)
      if (records) trusted = count
    }
    const rest = verifyLines(lines, trusted, lines.length, records ? { seq: checkpoint!.seq, hash: checkpoint!.hash } : undefined)
    if (!rest.ok) throw chainBroken(rest.line, rest.reason)
    if (records) for (const record of rest.records) records.push(record)
    const verified = { head: rest.head, records: records ?? rest.records }
    const now = options.now ?? Date.now
    let tornBytes = 0
    if (tail.length) {
      // A final line without its newline was never acknowledged: keep a copy of its bytes, then cut it away.
      tornBytes = tail.length
      await writeFile(join(directory, `${FILE}.torn-${now()}`), tail, { mode: 0o600, flag: 'wx' })
    }
    const handle = await (options.fs ?? defaultFs).open(path)
    if (process.platform !== 'win32' && ((await stat(path)).mode & 0o077) !== 0) await chmod(path, 0o600)
    const log = new AuditLog(handle, now, path, checkpointPath)
    log.checkpointMinBytes = options.checkpointMinBytes ?? CHECKPOINT_MIN_BYTES
    log.bytes = complete
    log.digest.update(data.subarray(0, log.bytes))
    if (tornBytes) {
      await handle.truncate(log.bytes)
      await handle.sync()
    }
    log.headState = verified.head
    let offset = 0
    for (const [index, record] of verified.records.entries()) {
      log.offsets.push(offset)
      offset += Buffer.byteLength(lines[index]!) + 1
      log.hashes.push(record.hash)
      log.index(record)
    }
    if (trusted) {
      log.checkpointed = checkpoint!.bytes
      log.queue = log.verifyBehind(lines, trusted).then(() => log.saveCheckpoint())
    } else log.queue = log.saveCheckpoint()
    if (tornBytes)
      await log.append({ action: 'audit.torn-tail-removed', actor: { listener: 'host', via: 'startup' }, detail: { bytes: tornBytes } })
    return log
  }

  /** The lines a checkpoint covers, verified in full as at a start without one, yielding to the event loop between chunks. */
  private async verifyBehind(lines: string[], count: number): Promise<void> {
    let head = { seq: 0, hash: GENESIS }
    for (let from = 0; from < count; from += VERIFY_CHUNK) {
      await yieldToLoop()
      let result: Verified | Failure
      try {
        result = verifyLines(lines, from, Math.min(count, from + VERIFY_CHUNK), head, false)
      } catch {
        result = { ok: false, line: from + 1, reason: 'schema' }
      }
      if (!result.ok) {
        this.broken = chainBroken(result.line, result.reason)
        return
      }
      head = result.head
    }
  }

  /**
   * Records where the chain was last verified whole, once the log is large enough for that to matter. Only a start
   * reads it, and only as far as its digest matches the file; any failure just leaves the next start a full check.
   */
  private saveCheckpoint(): Promise<void> {
    // One at a time, so an older one never lands last; `close` waits for the one under way.
    if (this.saving) return this.saving.then(() => this.saveCheckpoint())
    if (this.broken || this.bytes < this.checkpointMinBytes || this.bytes === this.checkpointed) return Promise.resolve()
    const saving = this.writeCheckpoint().finally(() => {
      this.saving = undefined
    })
    this.saving = saving
    return saving
  }

  private async writeCheckpoint(): Promise<void> {
    const checkpoint: Checkpoint = {
      v: 1,
      bytes: this.bytes,
      seq: this.headState.seq,
      hash: this.headState.hash,
      digest: this.digest.copy().digest('hex'),
    }
    try {
      await writeFileAtomic(this.checkpointPath, `${JSON.stringify(checkpoint)}\n`, { prefix: `.${CHECKPOINT}-` })
      this.checkpointed = checkpoint.bytes
    } catch {
      // Not needed for anything but a faster start.
    }
  }

  head(): { seq: number; hash: string } {
    return { ...this.headState }
  }

  /** A read that authorizes execution, unlike an append, would otherwise race the checkpoint's full verification. */
  async assertVerified(): Promise<void> {
    await this.queue
    if (this.broken) throw this.broken
  }

  async hashAt(seq: number): Promise<string | undefined> {
    if (!Number.isInteger(seq) || seq < 1) return undefined
    return this.hashes[seq - 1]
  }

  /** Worktree removals that happened, by request and by worktree hash, for retries after a restart (bounded). */
  private readonly worktreeRemovals = new Map<string, AuditRecord>()

  /** The `worktree.result` record of a removal: `request:<hash>` or `tree:<hash>`. */
  worktreeRemoval(key: string): AuditRecord | undefined {
    const found = this.worktreeRemovals.get(key)
    return found && structuredClone(found)
  }

  /** Worktree removals that began (`worktree.remove`, written before Git runs), by worktree hash (bounded). */
  private readonly worktreeRemovalsBegun = new Map<string, AuditRecord>()

  /** The `worktree.remove` record of the last removal that began for this worktree hash. */
  worktreeRemovalBegun(worktreeHash: string): AuditRecord | undefined {
    const found = this.worktreeRemovalsBegun.get(worktreeHash)
    return found && structuredClone(found)
  }

  private readonly projectIds = new Set<string>()

  /** Older installations can still have tasks, schedules and pins for a project no longer in settings. */
  recordedProjectIds(): Iterable<string> {
    return this.projectIds.values()
  }

  private index(record: AuditRecord): void {
    this.latestByAction.set(record.action, record)
    if ((record.action === 'workspace.added' || record.action === 'workspace.removed') && typeof record.detail.workspaceId === 'string')
      this.projectIds.add(record.detail.workspaceId)
    // Older offline repins described the changed field without a dedicated pin event.
    if (
      record.action === 'presence.helper.pinned'
      || (record.action === 'policy.changed'
        && Array.isArray(record.detail.fields)
        && record.detail.fields.includes('presence.helperCdhash'))
    )
      this.presenceCdhashRecorded = true
    if (
      record.action === 'policy.changed'
      && record.actor.via !== 'startup'
      && Array.isArray(record.detail.fields)
      && record.detail.fields.includes('unattended.maxLevel')
    )
      this.explicitUnattendedLevelChange = true
    if (record.action === 'worktree.remove') {
      const key = String(record.detail.worktreeHash)
      this.worktreeRemovalsBegun.delete(key)
      this.worktreeRemovalsBegun.set(key, record)
      while (this.worktreeRemovalsBegun.size > 2048) this.worktreeRemovalsBegun.delete(this.worktreeRemovalsBegun.keys().next().value!)
      return
    }
    if (record.action === 'worktree.result' && record.detail.outcome === 'removed') {
      for (const key of [`request:${String(record.detail.requestHash)}`, `tree:${String(record.detail.worktreeHash)}`]) {
        this.worktreeRemovals.delete(key)
        this.worktreeRemovals.set(key, record)
      }
      while (this.worktreeRemovals.size > 2048) this.worktreeRemovals.delete(this.worktreeRemovals.keys().next().value!)
      return
    }
    if (record.action !== 'task.l3.started') return
    const { launchHash, definitionHash, harnessId } = record.detail
    if (typeof launchHash === 'string') this.started.launches.add(launchHash)
    if (typeof definitionHash === 'string') this.started.definitions.add(definitionHash)
    if (typeof harnessId === 'string') this.started.harnesses.add(harnessId)
  }

  hasPresenceCdhashHistory(): boolean {
    return this.presenceCdhashRecorded
  }

  /** Whether a person or CLI explicitly modified `unattended.maxLevel` (as opposed to inheriting an older default). */
  hasExplicitUnattendedLevelChange(): boolean {
    return this.explicitUnattendedLevelChange
  }

  /**
   * What earlier full-access starts after a local confirmation had in common with this one, as this log records them:
   * the same launch fingerprint, the same definition (so only the project's configuration differs), or only the same
   * harness. A moved-away or reset log only makes every start read as a first one again, which names more.
   */
  startedBefore(input: { launchHash: string; definitionHash?: string; harnessId: string }): 'launch' | 'definition' | 'harness' | 'never' {
    if (this.started.launches.has(input.launchHash)) return 'launch'
    if (input.definitionHash !== undefined && this.started.definitions.has(input.definitionHash)) return 'definition'
    return this.started.harnesses.has(input.harnessId) ? 'harness' : 'never'
  }

  /** The most recent record among `actions`, in chain order. */
  latest(actions: readonly AuditAction[]): AuditRecord | undefined {
    let found: AuditRecord | undefined
    for (const action of actions) {
      const record = this.latestByAction.get(action)
      if (record && (!found || record.seq > found.seq)) found = record
    }
    return found && structuredClone(found)
  }

  /** The most recent record of one action (for example the last `host.started`, to compare its hashes at startup). */
  lastOf(action: AuditAction): AuditRecord | undefined {
    return this.latest([action])
  }

  /**
   * Up to `count` records just before `before` (a seq), oldest first, read from the file by the offsets this log keeps:
   * only acknowledged lines, each checked against the record schema and its detail schema; a line that no longer reads
   * as one (the file was changed underneath) ends the read there. For 审计记录 (`audit-view.ts`), read-only.
   */
  async readBefore(before: number, count: number): Promise<AuditRecord[]> {
    const end = Math.min(before - 1, this.headState.seq)
    const start = Math.max(1, end - Math.max(0, Math.floor(count)) + 1)
    if (end < 1 || start > end) return []
    const from = this.offsets[start - 1]!
    const to = end === this.headState.seq ? this.bytes : this.offsets[end]!
    const file = await open(this.path, 'r')
    try {
      const buffer = Buffer.alloc(to - from)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, from)
      const records: AuditRecord[] = []
      for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n')) {
        if (!line) continue
        let value: unknown
        try {
          value = JSON.parse(line)
        } catch {
          break
        }
        const parsed = recordSchema.safeParse(value)
        if (!parsed.success || !AUDIT_DETAIL[parsed.data.action].safeParse(parsed.data.detail).success) break
        records.push(parsed.data)
      }
      return records
    } finally {
      await file.close()
    }
  }

  /**
   * Validation failures throw `audit-detail-invalid` (a programming error: the action must be refused). Appends made
   * while a write is under way share the next one, one fsync for all of them; each resolves only once its line is synced.
   */
  append<A extends AuditAction>(event: AuditEvent<A>): Promise<{ seq: number; hash: string }> {
    return new Promise((resolve, reject) => {
      this.batch.push({ event, resolve, reject })
      if (this.batch.length === 1) this.schedule()
    })
  }

  private schedule(): void {
    const run = this.queue.then(() => this.flush())
    this.queue = run.catch(() => {})
  }

  private async flush(): Promise<void> {
    const taken = this.batch.splice(0, BATCH_RECORDS)
    if (this.batch.length) this.schedule()
    const written: Array<{ entry: (typeof taken)[number]; record: AuditRecord; line: Buffer }> = []
    let head = this.headState
    for (const entry of taken) {
      let record: AuditRecord
      try {
        record = this.record(entry.event, head)
      } catch (error) {
        entry.reject(error)
        continue
      }
      head = { seq: record.seq, hash: record.hash }
      written.push({ entry, record, line: Buffer.from(`${JSON.stringify(record)}\n`, 'utf8') })
    }
    if (!written.length) return
    const data = written.length === 1 ? written[0]!.line : Buffer.concat(written.map(item => item.line))
    try {
      // A short count without an error (a disk filling up mid-write) must not be acknowledged as a full record.
      const { bytesWritten } = await this.handle.write(data)
      if (bytesWritten !== data.length) throw new Error('short write')
      await this.handle.sync()
    } catch {
      // Cut back to the last acknowledged byte so the chain stays valid; if that fails too, refuse every later append.
      try {
        await this.handle.truncate(this.bytes)
        await this.handle.sync()
      } catch {
        this.poisoned = true
      }
      for (const { entry } of written) entry.reject(unavailable())
      return
    }
    for (const { entry, record, line } of written) {
      this.offsets.push(this.bytes)
      this.bytes += line.length
      this.digest.update(line)
      this.headState = { seq: record.seq, hash: record.hash }
      this.hashes.push(record.hash)
      this.index(record)
      entry.resolve({ seq: record.seq, hash: record.hash })
    }
    if (this.bytes - this.checkpointed >= 4 * this.checkpointMinBytes) void this.saveCheckpoint()
  }

  /** The record of `event` following `head`, or why it cannot be appended. */
  private record(event: AuditEvent, head: { seq: number; hash: string }): AuditRecord {
    const schema = AUDIT_DETAIL[event.action] as z.ZodType | undefined
    const detail = schema?.safeParse(event.detail)
    const actor = actorSchema.safeParse(event.actor)
    const target = event.target ?? ''
    if (!schema || !detail?.success || !actor.success || !targetSchema.safeParse(target).success) {
      throw new AppError(500, 'audit-detail-invalid', '审计记录内容无效，操作未执行')
    }
    if (this.broken) throw this.broken
    if (this.poisoned) throw unavailable()
    const body: Omit<AuditRecord, 'hash'> = {
      v: 1,
      seq: head.seq + 1,
      at: new Date(this.now()).toISOString(),
      actor: actor.data,
      action: event.action,
      target,
      stepup: event.stepup ?? 'none',
      detail: detail.data as Record<string, unknown>,
      prev: head.hash,
    }
    return { ...body, hash: hashRecord(body) }
  }

  async close(): Promise<void> {
    await this.queue
    await this.saveCheckpoint()
    await this.handle.close()
  }
}
