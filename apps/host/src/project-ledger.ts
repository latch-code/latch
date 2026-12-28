import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import {
  AGENT_ROOM_ID_RE,
  AGENT_ROOM_MESSAGE_ID_RE,
  CUSTOM_AGENT_ID,
  PROJECT_MULTILINE,
  PROJECT_LEDGER_TEXT_LIMIT,
  type ProjectLedgerInput,
  type ProjectLedgerReceipt,
  type ProjectLedgerView,
  type ProjectProposal,
  type TaskStatus,
} from '@latch-code/protocol'
import { AgentJournal } from './agent-journal.ts'
import { looksSecret } from './custom-agents.ts'
import { projectGoal, type ProjectRecord } from './project-coordinators.ts'
import { PROJECT_ID, WORK_RECEIPT_TTL_MS } from './work-items.ts'

const id = z.string().min(1).max(256)
const rev = z.number().int().nonnegative()
const safe = (value: string) => !looksSecret(value) && value === redactKnownSecrets(value)
const text = z.string().trim().min(1).max(PROJECT_LEDGER_TEXT_LIMIT).regex(PROJECT_MULTILINE).refine(safe)
const title = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
  .refine(safe)
const room = z.strictObject({ roomId: z.string().regex(AGENT_ROOM_ID_RE), messageId: z.string().regex(AGENT_ROOM_MESSAGE_ID_RE) })
const target = id.optional()
const source = z.strictObject({ sessionId: id, messageId: id })
const base = z.strictObject({ requestId: z.string().uuid(), baseRevision: rev, milestone: rev })
export const ledgerInput = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('excerpt'), ...source.shape, text, workItemId: target }),
  base.extend({ kind: z.literal('proposal'), ...room.shape, title, text }),
  base.extend({ kind: z.literal('decision'), ...room.shape, workItemId: target }),
  base.extend({
    kind: z.literal('transition'),
    proposalId: z.string().uuid(),
    action: z.enum(['accept', 'dismiss', 'assign', 'start-readonly', 'complete', 'retry']),
    owner: z.string().regex(CUSTOM_AGENT_ID).optional(),
    skillVersion: rev.optional(),
  }),
])
const common = { id, author: id.refine(safe), createdAt: z.iso.datetime(), text }
const excerpt = z.strictObject({ ...common, source, sourceAt: z.iso.datetime().optional(), confirmedBy: id, workItemId: target })
const proposal = z.strictObject({
  ...common,
  title,
  source: room.optional(),
  external: z.boolean(),
  externalKey: id.optional(),
  state: z.enum(['open', 'dismissed', 'unassigned', 'assigned', 'running', 'completed']),
  no: rev.optional(),
  updatedAt: z.iso.datetime().optional(),
  owner: z.string().regex(CUSTOM_AGENT_ID).optional(),
  sessionId: id.optional(),
  result: text.optional(),
  skillVersion: rev.optional(),
  launchKey: id.optional(),
})
const decision = z.strictObject({ id, source: room, workItemId: target, choice: text, decidedAt: rev, milestone: rev })
const record = z.strictObject({
  projectId: z.string().regex(PROJECT_ID),
  revision: rev,
  excerpts: z.array(excerpt).max(500),
  proposals: z.array(proposal).max(500),
  decisions: z.array(decision).max(500),
})
const schema = z.strictObject({
  version: z.literal(1),
  records: z.array(record),
  receipts: z
    .array(
      z.strictObject({
        key: id,
        hash: id,
        at: rev,
        id,
        revision: rev,
        launch: z.enum(['pending', 'started', 'refused']).optional(),
        auditMissing: z.literal(true).optional(),
      }),
    )
    .max(10000),
})
type Row = z.infer<typeof record>
type State = z.infer<typeof schema>
type Entry = z.infer<typeof proposal>
type Actor = { deviceId: string; authorize: () => void; audit: (reduction: boolean) => Promise<boolean> }
export type LedgerWriteOutcome = { receipt: ProjectLedgerReceipt; auditMissing?: true }
export type LedgerSource = { author: string; at?: string; choice?: string }
type ReadResult = { text?: string; failed?: true; recoveredSessionId?: string }
export const ledgerChanged = () => new AppError(409, 'project-coordinator-changed', '项目或来源已变化，请刷新后核对。')
function empty(projectId: string): Row {
  return { projectId, revision: 0, excerpts: [], decisions: [], proposals: [] }
}
function ensure(state: State, projectId: string) {
  let row = state.records.find(x => x.projectId === projectId)
  if (!row) {
    row = empty(projectId)
    state.records.push(row)
  }
  return row
}
function label(prefix: string, n: number) {
  return prefix + '-' + String(n + 1).padStart(2, '0')
}
function posted(row: Row, source: { roomId: string; messageId: string }) {
  return row.decisions.find(d => d.source.roomId === source.roomId && d.source.messageId === source.messageId)
}
function next(row: Row, input: ProjectLedgerInput, origin: LedgerSource, actor: Actor, now: number, result?: ReadResult) {
  const createdAt = new Date(now).toISOString()
  if (input.kind === 'excerpt') {
    const { sessionId, messageId, text, workItemId } = input
    if (row.excerpts.some(e => e.source.sessionId === sessionId && e.source.messageId === messageId && e.workItemId === workItemId))
      throw ledgerChanged()
    const key = label('N', row.excerpts.length)
    row.excerpts.push({
      id: key,
      author: origin.author,
      source: { sessionId, messageId },
      createdAt,
      sourceAt: origin.at,
      confirmedBy: actor.deviceId,
      text,
      workItemId,
    })
    return key
  }
  if (input.kind === 'proposal') {
    const { roomId, messageId, title, text } = input
    if (row.proposals.some(p => p.source?.roomId === roomId && p.source.messageId === messageId)) throw ledgerChanged()
    const key = randomUUID()
    row.proposals.push({
      id: key,
      title,
      text,
      author: origin.author,
      external: false,
      createdAt,
      state: 'open',
      source: { roomId, messageId },
    })
    return key
  }
  if (input.kind === 'decision') {
    const { roomId, messageId, milestone, workItemId } = input
    if (!origin.choice || !text.safeParse(origin.choice).success || posted(row, input)) throw ledgerChanged()
    const key = label('D', row.decisions.length)
    row.decisions.push({ id: key, source: { roomId, messageId }, workItemId, milestone, choice: origin.choice, decidedAt: now })
    return key
  }
  const p = row.proposals.find(x => x.id === input.proposalId)
  if (!p) throw ledgerChanged()
  switch (input.action) {
    case 'accept':
      if (p.state !== 'open') throw ledgerChanged()
      p.no = row.proposals.reduce((n, item) => Math.max(n, (item.no ?? 0) + 1), 1)
      p.state = 'unassigned'
      break
    case 'dismiss':
      if (p.state !== 'open') throw ledgerChanged()
      p.state = 'dismissed'
      break
    case 'assign':
      if (!input.owner || !['unassigned', 'assigned'].includes(p.state)) throw ledgerChanged()
      p.owner = input.owner
      p.state = 'assigned'
      break
    case 'start-readonly':
      if (p.state !== 'assigned' || !p.owner || p.owner !== input.owner) throw ledgerChanged()
      p.launchKey = sha256Hex(canonicalJson([actor.deviceId, input.requestId]))
      p.skillVersion = input.skillVersion
      p.state = 'running'
      break
    case 'retry':
      if (p.state !== 'running') throw ledgerChanged()
      if (!p.sessionId && result?.recoveredSessionId) {
        p.sessionId = result.recoveredSessionId
        break
      }
      if (!result?.failed) throw ledgerChanged()
      p.state = 'assigned'
      delete p.sessionId
      delete p.launchKey
      delete p.skillVersion
      break
    case 'complete':
      if (p.state !== 'running' || !result?.text || !p.sessionId) throw ledgerChanged()
      p.result = result.text
      p.state = 'completed'
      break
  }
  p.updatedAt = createdAt
  return p.id
}

/** Project material lives outside both the private chat and the coordinator session. The journal never holds their full transcripts. */
export class ProjectLedger {
  private constructor(
    private readonly journal: AgentJournal<State>,
    private readonly now: () => number,
  ) {}
  static async open(dataDir: string, now: () => number) {
    return new ProjectLedger(
      await AgentJournal.open(
        dataDir,
        'ledger.json',
        schema,
        { version: 1, records: [], receipts: [] },
        { directory: 'projects', retryMs: 1000 },
      ),
      now,
    )
  }
  close() {
    return this.journal.close()
  }
  recover() {
    return this.journal.recover()
  }
  export() {
    return this.journal.read(state =>
      state.records
        .filter(r => r.decisions.length > 0 || r.excerpts.length > 0 || r.proposals.length > 0)
        .map(r => ({
          projectId: r.projectId,
          decisions: r.decisions.map(d => ({
            id: d.id,
            milestone: d.milestone,
            ...(d.workItemId ? { workItemId: d.workItemId } : {}),
            choice: d.choice,
            decidedAt: d.decidedAt,
            source: d.source,
          })),
          excerpts: r.excerpts.map(e => ({
            id: e.id,
            author: e.author,
            createdAt: e.createdAt,
            ...(e.workItemId ? { workItemId: e.workItemId } : {}),
            text: e.text,
            source: e.source,
          })),
          proposals: r.proposals.map(({ launchKey: _launch, externalKey: _ext, ...p }) => p),
        })),
    )
  }
  assertDecision(projectId: string, choice: string) {
    if (!text.safeParse(choice).success || this.get(projectId).decisions.length >= 500) throw ledgerChanged()
  }
  get(projectId: string) {
    return this.journal.read(state => state.records.find(x => x.projectId === projectId)) ?? empty(projectId)
  }
  decision(projectId: string, itemId: string, project: ProjectRecord) {
    const current = this.journal.read(state =>
      state.records
        .find(x => x.projectId === projectId)
        ?.decisions.findLast(d => d.workItemId === itemId && d.milestone === project.milestone),
    )
    if (!current) return undefined
    return {
      id: current.id,
      choice: current.choice,
      decidedAt: current.decidedAt,
      milestone: current.milestone,
      goal: projectGoal(project) ?? '',
      ...(project.coordinator?.sharePersonalMemory ? { private: true as const } : {}),
    }
  }
  index(status: (sessionId: string) => TaskStatus | undefined) {
    if (this.journal.hasPending()) return []
    return this.journal.read(state =>
      state.records.map(r => ({
        projectId: r.projectId,
        ledgerRevision: r.revision,
        proposals: r.proposals.flatMap(({ id, no, title, state, sessionId }) =>
          state === 'dismissed'
            ? []
            : [
                {
                  id,
                  title,
                  ...(no ? { no } : {}),
                  state: state === 'running' && sessionId && status(sessionId) === 'idle' ? ('pending_verify' as const) : state,
                },
              ],
        ),
      })),
    )
  }
  context(projectId: string, milestone: number) {
    const row = this.get(projectId)
    return [
      ...row.decisions
        .filter(x => x.milestone === milestone)
        .slice(-12)
        .map(d => [d.id, d.workItemId, d.choice]),
      ...row.excerpts.slice(-12).map(n => [n.id, n.workItemId, n.text]),
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')
      .slice(0, 12000)
  }
  async view(projectId: string, full: boolean, read: (p: Entry) => Promise<ReadResult>): Promise<ProjectLedgerView> {
    const row = this.get(projectId)
    const proposals: ProjectProposal[] = new Array(row.proposals.length)
    // Limit concurrent Host reads, preserve the ledger order and isolate a temporarily unreadable child.
    let cursor = 0
    async function projectNext() {
      while (cursor < row.proposals.length) {
        const index = cursor++
        const p = row.proposals[index]!
        const { source, launchKey: _key, externalKey: _external, owner, sessionId, skillVersion, ...publicInfo } = p
        const result = p.state === 'running' && sessionId ? await read(p).catch(() => null) : undefined
        proposals[index] = {
          ...publicInfo,
          ...(full
            ? {
                ...(source ? { source } : {}),
                ...(owner ? { owner } : {}),
                ...(sessionId ? { sessionId } : {}),
                ...(skillVersion !== undefined ? { skillVersion } : {}),
              }
            : {
                author: publicInfo.author === 'user' || publicInfo.author === 'Latch' ? publicInfo.author : 'agent',
                ...(owner ? { owner: 'agent' } : {}),
              }),
          ...(result === null ? { unavailable: true as const } : {}),
          ...(result?.text ? { state: 'pending_verify' as const, result: result.text } : {}),
          ...(result?.failed ? { failed: true as const } : {}),
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, row.proposals.length) }, projectNext))
    return {
      revision: row.revision,
      proposals,
      decisions: row.decisions.map(({ source, ...d }) => (full ? { ...d, source } : d)),
      excerpts: row.excerpts.map(({ source, confirmedBy, ...e }) =>
        full ? { ...e, source, confirmedBy } : { ...e, author: e.author === 'user' ? 'user' : 'agent' },
      ),
    }
  }
  async proposeExternal(
    info: { projectId: string; sourceId: string; title: string; text: string },
    authorize: () => void,
    audit: () => Promise<void>,
  ) {
    const key = sha256Hex(canonicalJson([info.projectId, info.sourceId]))
    await this.journal.change(
      'watch:' + key,
      key,
      async state => {
        const row = ensure(state, info.projectId)
        if (row.proposals.some(p => p.externalKey === key)) return { value: undefined, changed: false }
        const entry = proposal.parse({
          id: randomUUID(),
          title: info.title,
          text: info.text,
          external: true,
          externalKey: key,
          author: 'Latch',
          state: 'open',
          createdAt: new Date(this.now()).toISOString(),
        })
        authorize()
        await audit()
        authorize()
        row.proposals.push(entry)
        row.revision++
        return { value: undefined }
      },
      authorize,
    )
  }
  /** A reserved launch is not a successful execution receipt. Its original request can only look up the child. */
  launchReceipt(projectId: string, input: ProjectLedgerInput, deviceId: string) {
    const key = sha256Hex(canonicalJson([deviceId, input.requestId]))
    const known = this.journal.read(state => state.receipts.find(r => r.key === key))
    if (!known) return undefined
    if (known.hash !== sha256Hex(canonicalJson([projectId, input]))) throw new AppError(409, 'request-conflict', '请使用原请求核对操作。')
    if (known.launch === 'refused') throw ledgerChanged()
    return {
      receipt: { id: known.id, revision: known.revision, requestId: input.requestId },
      pending: known.launch === 'pending',
      ...(known.auditMissing ? { auditMissing: true as const } : {}),
    }
  }
  async recordRoomDecision(
    projectId: string,
    source: { roomId: string; messageId: string; milestone: number; workItemId?: string | undefined; choice: string },
    actor: { deviceId: string; requestId: string; authorize: () => void; audit: () => Promise<void> },
  ): Promise<string> {
    const key = sha256Hex(canonicalJson([actor.deviceId, actor.requestId])),
      hash = sha256Hex(canonicalJson(['room-decision', projectId, source.roomId, source.messageId]))
    return this.journal.change(
      key,
      hash,
      async state => {
        const now = this.now()
        state.receipts = state.receipts.filter(r => r.launch === 'pending' || r.at >= now - WORK_RECEIPT_TTL_MS)
        const known = state.receipts.find(x => x.key === key)
        if (known) {
          if (known.hash !== hash) throw new AppError(409, 'request-conflict', '请使用原请求核对操作。')
          return { value: known.id, changed: false }
        }
        const row = ensure(state, projectId)
        const existing = posted(row, source)
        if (existing) return { value: existing.id, changed: false }
        if (!text.safeParse(source.choice).success || row.decisions.length >= 500) throw ledgerChanged()
        actor.authorize()
        await actor.audit()
        actor.authorize()
        const id = label('D', row.decisions.length)
        row.decisions.push({
          id,
          source: { roomId: source.roomId, messageId: source.messageId },
          ...(source.workItemId ? { workItemId: source.workItemId } : {}),
          milestone: source.milestone,
          choice: source.choice,
          decidedAt: now,
        })
        const revision = ++row.revision
        state.receipts.push({ key, hash, id, revision, at: now })
        return { value: id }
      },
      actor.authorize,
    )
  }
  async write(
    projectId: string,
    input: ProjectLedgerInput,
    actor: Actor,
    verify: (row: Row) => Promise<{ origin: LedgerSource; result?: ReadResult }>,
  ): Promise<LedgerWriteOutcome> {
    const key = sha256Hex(canonicalJson([actor.deviceId, input.requestId])),
      hash = sha256Hex(canonicalJson([projectId, input]))
    return this.journal.change(
      key,
      hash,
      async state => {
        const now = this.now()
        state.receipts = state.receipts.filter(r => r.launch === 'pending' || r.at >= now - WORK_RECEIPT_TTL_MS)
        const known = state.receipts.find(x => x.key === key)
        if (known) {
          if (known.launch === 'refused') throw ledgerChanged()
          if (known.hash !== hash) throw new AppError(409, 'request-conflict', '请使用原请求核对操作。')
          return {
            value: {
              receipt: { id: known.id, revision: known.revision, requestId: input.requestId },
              ...(known.auditMissing ? { auditMissing: true as const } : {}),
            },
            changed: false,
          }
        }
        const row = ensure(state, projectId)
        if (input.baseRevision !== row.revision) throw ledgerChanged()
        const { origin, result } = await verify(row)
        actor.authorize()
        const launch = input.kind === 'transition' && input.action === 'start-readonly'
        const reduction =
          input.kind === 'transition' && (input.action === 'dismiss' || (input.action === 'retry' && !result?.recoveredSessionId))
        if (input.kind === 'transition' && input.action === 'retry') {
          const prior = row.proposals.find(x => x.id === input.proposalId)
          if (prior?.launchKey && !prior.sessionId) {
            const receipt = state.receipts.find(r => r.key === prior.launchKey)
            if (!receipt || receipt.launch !== 'pending') throw ledgerChanged()
            receipt.launch = result?.recoveredSessionId ? 'started' : 'refused'
          }
        }
        const id = next(row, input, origin, actor, now, result)
        const audited = await actor.audit(reduction)
        actor.authorize()
        const revision = ++row.revision
        state.receipts.push({
          key,
          hash,
          id,
          revision,
          at: now,
          ...(launch ? { launch: 'pending' as const } : {}),
          ...(!audited ? { auditMissing: true as const } : {}),
        })
        return {
          value: {
            receipt: { requestId: input.requestId, revision, id },
            ...(!audited ? { auditMissing: true as const } : {}),
          },
        }
      },
      actor.authorize,
    )
  }
  async commitSession(projectId: string, id: string, key: string, sessionId: string | undefined, authorize: () => void) {
    await this.journal.change(
      'child:' + key,
      sessionId ?? 'refused',
      state => {
        const row = ensure(state, projectId),
          p = row.proposals.find(x => x.id === id)
        if (!p || p.launchKey !== key || p.state !== 'running') throw ledgerChanged()
        if (p.sessionId) {
          if (p.sessionId !== sessionId) throw ledgerChanged()
          return { value: undefined, changed: false }
        }
        const receipt = state.receipts.find(r => r.key === key)
        if (!receipt || receipt.launch !== 'pending') throw ledgerChanged()
        receipt.launch = sessionId ? 'started' : 'refused'
        if (sessionId) p.sessionId = sessionId
        else {
          p.state = 'assigned'
          delete p.launchKey
          delete p.skillVersion
        }
        row.revision++
        return { value: undefined }
      },
      authorize,
    )
  }
}
export type LedgerEntry = Entry
export type LedgerReadResult = ReadResult
