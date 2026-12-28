import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import {
  CUSTOM_AGENT_ID,
  GENERAL_AGENT_ID,
  PROJECT_CONTEXT_LIMITS,
  readsProjectFiles,
  refusedBeforeAccepting,
  type DataScope,
  type ProjectCoordinatorInput,
  type ProjectCoordinatorMembership,
  type ProjectCoordinatorReceipt,
  type ProjectCoordinatorSummary,
  type ProjectCoordinatorUpdate,
  type ProjectMemory,
  type ProjectMemoryInput,
  type ProjectWrite,
  type TaskSummary,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { AgentJournal } from './agent-journal.ts'
import { derivedUuid } from './teams.ts'
import { looksSecret } from './custom-agents.ts'
import { PROJECT_ID, WORK_RECEIPT_TTL_MS } from './work-items.ts'

export const coordinatorAgentId = z.union([z.string().regex(CUSTOM_AGENT_ID), z.literal(GENERAL_AGENT_ID)])
export const projectDispatchMode = z.enum(['always', 'smart', 'defaults'])
const sessionId = z.string().min(1).max(256)
const generation = z.number().int().nonnegative()
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const goalSchema = z
  .string()
  .max(PROJECT_CONTEXT_LIMITS.goal)
  .refine(value => !looksSecret(value))
const note = z.strictObject({
  id: z.string().uuid(),
  text: z
    .string()
    .min(1)
    .max(PROJECT_CONTEXT_LIMITS.memoryChars)
    .refine(value => !looksSecret(value)),
  outsideMemory: z.literal(true).optional(),
  createdAt: z.iso.datetime(),
  privateFor: coordinatorAgentId.optional(),
})
const slotSchema = z.strictObject({
  agentId: coordinatorAgentId,
  sharePersonalMemory: z.boolean(),
  dispatchMode: projectDispatchMode,
  roleRevision: z.number().int().positive().optional(),
  sessionId: sessionId.optional(),
  /** Held before first execution. A different first message cannot replace an unconfirmed one. */
  starting: z.strictObject({ key: digest, hash: digest, harnessId: z.string().min(1), requestId: z.string().uuid() }).optional(),
})
const projectSchema = z
  .strictObject({
    projectId: z.string().regex(PROJECT_ID),
    revision: generation,
    milestone: generation,
    goal: goalSchema.optional(),
    privateGoals: z.record(coordinatorAgentId, goalSchema).optional(),
    memories: z.array(note).max(PROJECT_CONTEXT_LIMITS.memories),
    coordinator: slotSchema.optional(),
    history: z.array(
      z.strictObject({
        milestone: z.number().int().positive(),
        retiredAt: z.iso.datetime(),
        sessionId,
        agentId: coordinatorAgentId,
        sharePersonalMemory: z.boolean(),
      }),
    ),
  })
  .refine(value => !value.coordinator || (value.milestone > 0 && !(value.coordinator.starting && value.coordinator.sessionId)))
const receipt = z.strictObject({
  key: digest,
  hash: digest,
  at: generation,
  milestone: generation,
  sessionId: sessionId.optional(),
  auditMissing: z.literal(true).optional(),
})
const PROJECT_RECEIPT_LIMIT = 10_000
const stateSchema = z
  .strictObject({
    version: z.literal(1),
    projects: z.array(projectSchema),
    receipts: z.array(receipt).max(PROJECT_RECEIPT_LIMIT),
  })
  .refine(state => new Set(state.projects.map(p => p.projectId)).size === state.projects.length)
type State = z.infer<typeof stateSchema>
/** Only the Host stores the derived ID. A matching role and milestone alone are never proof of a first turn. */
export type HostProjectMembership = ProjectCoordinatorMembership & { startRequestId?: string }
export type ProjectRecord = z.infer<typeof projectSchema>
export type ActiveProject = ProjectRecord & { coordinator: z.infer<typeof slotSchema> }
type Change =
  | { kind: 'update'; input: ProjectCoordinatorUpdate }
  | { kind: 'unbind'; input: ProjectWrite }
  | { kind: 'retire'; input: ProjectWrite & { abandonStart?: true } }
  | { kind: 'memory-add'; input: ProjectMemoryInput }
  | { kind: 'memory-remove'; input: ProjectWrite & { id: string } }
export type ProjectChangeOperation = 'bind' | 'unbind' | 'retire' | 'abandon-start' | 'settings' | 'goal' | 'memory-add' | 'memory-remove'
type Projection = Pick<NonNullable<ProjectCoordinatorSummary['coordinator']>, 'name' | 'canDispatch' | 'unavailable'> & {
  agentRevision?: number
}

function empty(projectId: string): ProjectRecord {
  return { projectId, revision: 0, milestone: 0, memories: [], history: [] }
}

export const coordinatorChanged = () => new AppError(409, 'project-coordinator-changed', '项目统筹或记忆已更新，请刷新项目后重试。')
export const coordinatorScope = () =>
  new AppError(403, 'project-coordinator-scope-required', '此设备无法使用该项目的统筹，请在有相应数据权限的设备上打开。')
const startPending = () => new AppError(409, 'project-start-pending', '首条消息尚未确认。请在原设备重试，或在统筹设置里核对后开启新一期。')
const conflict = () => new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入。')
const secret = () => new AppError(422, 'project-memory-secret', '内容看起来包含密钥或凭据，请移除后再保存。')
const privateOwner = (row: ProjectRecord) => (row.coordinator?.sharePersonalMemory ? row.coordinator.agentId : undefined)
export function projectGoal(row: ProjectRecord) {
  const owner = privateOwner(row)
  // An explicit empty string clears this owner's goal without exposing or deleting the shared one.
  return owner ? (row.privateGoals?.[owner] ?? row.goal) : row.goal
}
export const projectMemories = (row: ProjectRecord): ProjectMemory[] =>
  row.memories.flatMap(({ privateFor, ...memory }) => (privateFor && privateFor !== privateOwner(row) ? [] : [memory]))
export function projectMembership(row: ActiveProject): ProjectCoordinatorMembership {
  return {
    projectId: row.projectId,
    agentId: row.coordinator.agentId,
    milestone: row.milestone,
    ...(row.coordinator.sharePersonalMemory ? { personalMemoryTainted: true } : {}),
  }
}

export function sameCoordinator(member: ProjectCoordinatorMembership, project: ProjectRecord): boolean {
  return (
    member.projectId === project.projectId
    && member.milestone === project.milestone
    && !!project.coordinator
    && member.agentId === project.coordinator.agentId
    && !!member.personalMemoryTainted === project.coordinator.sharePersonalMemory
  )
}

export function visibleProject(row: ProjectRecord, scope: DataScope | undefined) {
  return readsProjectFiles(scope) && (!row.coordinator?.sharePersonalMemory || scope === 'all')
}

export function projectRequestId(projectId: string, milestone: number, deviceId: string, requestId: string) {
  return derivedUuid(['project-coordinator', projectId, milestone, deviceId, requestId])
}

function held(request: { deviceId: string; requestId: string }, body: unknown) {
  return {
    key: sha256Hex(canonicalJson([request.deviceId, request.requestId])),
    hash: sha256Hex(canonicalJson(body)),
  }
}

function findReceipt(state: State, ref: { key: string; hash: string }) {
  const found = state.receipts.find(item => item.key === ref.key)
  if (found && found.hash !== ref.hash) throw conflict()
  if (!found) {
    // An unconfirmed first message is already reserved, including across a restart.
    const start = state.projects.find(p => p.coordinator?.starting?.key === ref.key)?.coordinator?.starting
    if (start && start.hash !== ref.hash) throw conflict()
  }
  return found
}

function remember(state: State, input: z.infer<typeof receipt>) {
  state.receipts = state.receipts.filter(item => input.at - item.at < WORK_RECEIPT_TTL_MS)
  // Leave room for the accepted turn even at capacity. Older retries still need the original
  // revision and milestone, and the Harness checks the exact message request before sending.
  if (state.receipts.length >= PROJECT_RECEIPT_LIMIT) state.receipts.shift()
  state.receipts.push(input)
}

function retire(row: ProjectRecord, at: number) {
  const current = row.coordinator
  if (current?.starting) throw startPending()
  if (current?.sessionId) {
    row.history.push({
      sessionId: current.sessionId,
      agentId: current.agentId,
      milestone: row.milestone,
      retiredAt: new Date(at).toISOString(),
      sharePersonalMemory: current.sharePersonalMemory,
    })
    delete current.sessionId
  }
  row.milestone++
}

function mutate(row: ProjectRecord, change: Change, at: number): ProjectChangeOperation {
  const current = row.coordinator
  if (change.kind === 'retire' && change.input.abandonStart) {
    if (!current?.starting) throw coordinatorChanged()
    delete current.starting
    retire(row, at)
    return 'abandon-start'
  }
  if (current?.starting) throw startPending()
  if (change.kind === 'memory-add') {
    const { text, outsideMemory } = change.input
    if (looksSecret(text) || redactKnownSecrets(text) !== text) throw secret()
    if (
      row.memories.length >= PROJECT_CONTEXT_LIMITS.memories
      || row.memories.reduce((bytes, m) => bytes + Buffer.byteLength(m.text), Buffer.byteLength(text)) > PROJECT_CONTEXT_LIMITS.memoryBytes
    )
      throw new AppError(409, 'project-memory-limit', '项目记忆已满，请先删除不再需要的记录。')
    const owner = privateOwner(row)
    row.memories.push({
      id: randomUUID(),
      text,
      createdAt: new Date(at).toISOString(),
      ...(outsideMemory ? { outsideMemory } : {}),
      ...(owner ? { privateFor: owner } : {}),
    })
    return change.kind
  }
  if (change.kind === 'memory-remove') {
    const index = row.memories.findIndex(m => m.id === change.input.id && (!m.privateFor || m.privateFor === privateOwner(row)))
    if (index < 0) throw new AppError(404, 'project-memory-missing', '找不到这条项目记忆。')
    row.memories.splice(index, 1)
    return change.kind
  }
  if (change.kind !== 'update') {
    if (!current) throw coordinatorChanged()
    retire(row, at)
    if (change.kind === 'unbind') delete row.coordinator
    return change.kind
  }
  const input = change.input
  if (input.goal !== undefined) {
    if (looksSecret(input.goal) || redactKnownSecrets(input.goal) !== input.goal) throw secret()
    const owner = privateOwner(row)
    if (owner) row.privateGoals = { ...row.privateGoals, [owner]: input.goal }
    else if (input.goal) row.goal = input.goal
    else delete row.goal
    return 'goal'
  }
  const agentId = input.agentId ?? current?.agentId
  if (!agentId) throw coordinatorChanged()
  const replacing = current?.agentId !== agentId
  const personal = input.sharePersonalMemory ?? (!replacing && current.sharePersonalMemory)
  const dispatchMode = input.dispatchMode ?? (replacing ? 'always' : current.dispatchMode)
  if (personal && input.roleRevision != null) throw coordinatorChanged()
  const version = personal
    ? undefined
    : input.roleRevision === undefined && !replacing
      ? current.roleRevision
      : (input.roleRevision ?? undefined)
  // A new permission should never take the old instructions along as conversation history.
  if (replacing || personal !== current.sharePersonalMemory || current.roleRevision !== version) {
    if (current || !row.milestone) retire(row, at)
    row.coordinator = { agentId, sharePersonalMemory: personal, dispatchMode, ...(version ? { roleRevision: version } : {}) }
  } else current.dispatchMode = dispatchMode
  return replacing ? 'bind' : 'settings'
}

function pendingStart(row: ProjectRecord) {
  const slot = row.coordinator
  return slot?.starting
    ? {
        projectId: row.projectId,
        milestone: row.milestone,
        agentId: slot.agentId,
        personal: slot.sharePersonalMemory,
        starting: slot.starting,
      }
    : undefined
}
export type PendingProjectStart = NonNullable<ReturnType<typeof pendingStart>>

export interface ProjectActor {
  deviceId: string
  authorize: () => void
}
interface ProjectTurn {
  project: ActiveProject
  first: boolean
  replay: boolean
}

/** A journal of configuration, immutable session links and operation receipts. Session bodies stay with their Harness. */
export class ProjectCoordinators {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly requests = new Set<string>()
  private constructor(
    private readonly journal: AgentJournal<State>,
    private readonly now: () => number,
  ) {}

  static async open(dataDir: string, now: () => number): Promise<ProjectCoordinators> {
    const journal = await AgentJournal.open(
      dataDir,
      'coordinators.json',
      stateSchema,
      { version: 1, projects: [], receipts: [] },
      { directory: 'projects', retryMs: 1_000 },
    )
    return new ProjectCoordinators(journal, now)
  }

  hasPending() {
    return this.journal.hasPending()
  }
  async close() {
    await Promise.allSettled(this.tails.values())
    await this.journal.close()
  }

  async recover(): Promise<void> {
    if (this.journal.hasPending()) await this.journal.recover()
  }

  /** Authorize against the active binding, including the first turn before the Harness returns its session ID. */
  source(member: HostProjectMembership, id: string) {
    return this.journal.read(state => {
      const row = state.projects.find(p => p.projectId === member.projectId)
      const slot = row?.coordinator
      if (
        !row
        || !slot
        || row.milestone !== member.milestone
        || slot.agentId !== member.agentId
        || slot.sharePersonalMemory !== !!member.personalMemoryTainted
        || (slot.sessionId !== id && (!slot.starting || member.startRequestId !== slot.starting.requestId))
      )
        return undefined
      return { revision: row.revision, dispatchMode: slot.dispatchMode, ready: slot.sessionId === id }
    })
  }

  /** Used on startup only, after all drivers are mounted. No messages are executed by recovery. */
  starts() {
    return this.journal.read(state => state.projects.map(pendingStart).filter(p => p !== undefined))
  }

  async confirmStart(projectId: string, requestId: string, id: string) {
    await this.serial(projectId, () => this.finishStart(projectId, requestId, id))
  }

  private async finishStart(projectId: string, requestId: string, id: string, review?: ReturnType<typeof held>) {
    const pending = this.get(projectId).coordinator?.starting
    if (pending?.requestId !== requestId) return
    const { key, hash } = pending
    await this.journal.change(key, hash, state => {
      const row = state.projects.find(p => p.projectId === projectId)
      if (!row?.coordinator || row.coordinator.starting?.requestId !== requestId) return { value: undefined, changed: false }
      delete row.coordinator.starting
      row.coordinator.sessionId = id
      const at = this.now()
      remember(state, { key, hash, at, sessionId: id, milestone: row.milestone })
      if (review) remember(state, { ...review, at, milestone: row.milestone })
      return { value: undefined }
    })
  }

  get(projectId: string): ProjectRecord {
    return this.journal.read(state => state.projects.find(row => row.projectId === projectId)) ?? empty(projectId)
  }

  export() {
    return this.journal.read(state =>
      state.projects.map(({ projectId, goal, privateGoals, memories, history, coordinator, milestone }) => ({
        projectId,
        goal,
        privateGoals,
        memories,
        history,
        milestone,
        agentId: coordinator?.agentId,
        sessionId: coordinator?.sessionId,
        sharePersonalMemory: coordinator?.sharePersonalMemory,
      })),
    )
  }

  active(member: ProjectCoordinatorMembership, id: string): ActiveProject | undefined {
    const row = this.get(member.projectId)
    if (!sameCoordinator(member, row) || row.coordinator?.sessionId !== id) return undefined
    return { ...row, coordinator: row.coordinator }
  }

  summaries(
    scope: DataScope,
    projectExists: (id: string) => boolean,
    agent: (id: string) => Projection,
    task: (id: string) => TaskSummary | undefined,
  ): ProjectCoordinatorSummary[] {
    if (!readsProjectFiles(scope) || this.journal.hasPending()) return []
    return this.journal.read(state => {
      if (!state.projects.length) return []
      // A role can serve many projects. Its revision belongs to this read, each project's grant belongs to its slot.
      const projections = new Map<string, Projection>()
      const lookup = (id: string) => {
        const known = projections.get(id)
        if (known) return known
        const current = agent(id)
        projections.set(id, current)
        return current
      }
      const result: ProjectCoordinatorSummary[] = []
      for (const row of state.projects) {
        if (visibleProject(row, scope) && projectExists(row.projectId)) result.push(this.summary(row, lookup, task))
      }
      return result
    })
  }

  summary(row: ProjectRecord, agent: (id: string) => Projection, task: (id: string) => TaskSummary | undefined): ProjectCoordinatorSummary {
    const current = row.coordinator
    const session = current?.sessionId ? task(current.sessionId) : undefined
    const projectRole = (slot: NonNullable<ProjectRecord['coordinator']>) => {
      const { agentRevision, ...visible } = agent(slot.agentId)
      if (!slot.roleRevision) return visible
      return { ...visible, sharedRole: slot.roleRevision === agentRevision ? ('current' as const) : ('changed' as const) }
    }
    return {
      projectId: row.projectId,
      revision: row.revision,
      milestone: row.milestone,
      ...(projectGoal(row) ? { hasGoal: true } : {}),
      memoryCount: row.memories.filter(m => !m.privateFor || m.privateFor === privateOwner(row)).length,
      ...(current
        ? {
            coordinator: {
              ...projectRole(current),
              agentId: current.agentId,
              sharePersonalMemory: current.sharePersonalMemory,
              dispatchMode: current.dispatchMode,
              ...(current.sessionId ? { sessionId: current.sessionId } : {}),
              ...(current.starting && !this.requests.has(current.starting.key) ? { startPending: true } : {}),
              ...(session
                ? {
                    status: session.status,
                    updatedAt: session.updatedAt,
                    harnessId: session.harnessId,
                    ...(session.runId ? { runId: session.runId } : {}),
                    ...(session.pendingQuestions ? { pendingQuestions: session.pendingQuestions } : {}),
                  }
                : {}),
            },
          }
        : {}),
    }
  }

  /** Serialize only a single project's changes through first-start settlement. No project lock spans model execution. */
  private serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(id) ?? Promise.resolve()).then(action)
    const tail = next.then(
      () => {},
      () => {},
    )
    this.tails.set(id, tail)
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
    return next
  }

  /** A retry in this project queues behind its first attempt. A second project cannot reuse that device request. */
  private request<T>(projectId: string, key: string, action: () => Promise<T>): Promise<T> {
    return this.serial(projectId, async () => {
      if (this.requests.has(key)) throw conflict()
      this.requests.add(key)
      try {
        return await action()
      } finally {
        this.requests.delete(key)
      }
    })
  }

  change(
    projectId: string,
    change: Change,
    actor: ProjectActor,
    before: (operation: ProjectChangeOperation, row: ProjectRecord, previous: ProjectRecord) => Promise<boolean>,
    verifyStart?: (pending: PendingProjectStart) => Promise<string | undefined>,
  ) {
    const ref = held({ deviceId: actor.deviceId, requestId: change.input.requestId }, [projectId, change])
    return this.request(projectId, ref.key, async () => {
      await this.journal.recover()
      actor.authorize()
      // A retry should read one receipt, not clone the entire journal for a no-op transaction.
      const replayed = this.journal.read(state => findReceipt(state, ref))
      if (replayed) return !replayed.auditMissing
      if (change.kind === 'retire' && change.input.abandonStart) {
        const project = this.get(projectId)
        const pending = pendingStart(project)
        if (!pending || !verifyStart || project.revision !== change.input.baseRevision) throw coordinatorChanged()
        // Keep the project serialized across the proof, without holding the journal for other projects.
        const accepted = await verifyStart(pending)
        actor.authorize()
        if (accepted) {
          await this.finishStart(projectId, pending.starting.requestId, accepted, ref)
          return true
        }
      }
      return this.journal.change(
        ref.key,
        ref.hash,
        async state => {
          const original = findReceipt(state, ref)
          if (original) return { value: !original.auditMissing, changed: false }
          let row = state.projects.find(p => p.projectId === projectId)
          if (!row) {
            row = empty(projectId)
            state.projects.push(row)
          }
          if (row.revision !== change.input.baseRevision) throw coordinatorChanged()
          const previous = structuredClone(row)
          const at = this.now()
          const operation = mutate(row, change, at)
          if (operation === 'abandon-start' && previous.coordinator?.starting) {
            const { key, hash } = previous.coordinator.starting
            remember(state, { key, hash, at, milestone: previous.milestone })
          }
          row.revision++
          const record: z.infer<typeof receipt> = { ...ref, at, milestone: row.milestone }
          remember(state, record)
          const audited = await before(operation, row, previous)
          if (!audited) record.auditMissing = true
          return { value: audited }
        },
        actor.authorize,
      )
    })
  }

  send(
    projectId: string,
    input: ProjectCoordinatorInput,
    actor: ProjectActor,
    harness: (id: string) => string,
    execute: (turn: ProjectTurn) => Promise<string>,
  ): Promise<ProjectCoordinatorReceipt> {
    const ref = held({ deviceId: actor.deviceId, requestId: input.requestId }, [projectId, 'message', input])
    const result = (id: string): ProjectCoordinatorReceipt => ({ requestId: input.requestId, sessionId: id, milestone: input.milestone })
    return this.request(projectId, ref.key, async () => {
      await this.journal.recover()
      actor.authorize()
      const prior = this.journal.read(state => findReceipt(state, ref))
      if (prior?.sessionId) return result(prior.sessionId)
      const row = this.get(projectId)
      const current = row.coordinator
      if (!current || row.milestone !== input.milestone || row.revision !== input.baseRevision) throw coordinatorChanged()
      const first = !current.sessionId
      const pending = current.starting
      if (pending && pending.key !== ref.key) throw startPending()
      if (pending && pending.hash !== ref.hash) throw conflict()
      if (first && !pending) {
        const harnessId = harness(current.agentId)
        await this.journal.change(
          ref.key,
          ref.hash,
          state => {
            const entry = state.projects.find(p => p.projectId === projectId)!
            entry.coordinator!.starting = {
              ...ref,
              harnessId,
              requestId: projectRequestId(projectId, row.milestone, actor.deviceId, input.requestId),
            }
            return { value: undefined }
          },
          actor.authorize,
        )
      }
      let id: string
      try {
        id = await execute({ project: { ...row, coordinator: current }, first, replay: !!pending })
      } catch (error) {
        if (first && !pending && error instanceof AppError && refusedBeforeAccepting(error.status, error.code)) {
          await this.journal.change(ref.key, ref.hash, state => {
            const entry = state.projects.find(p => p.projectId === projectId)
            if (entry?.coordinator?.starting?.key === ref.key) delete entry.coordinator.starting
            return { value: undefined }
          })
        }
        throw error
      }
      // The Harness has accepted this turn. Finish its durable receipt even if the sending device has since left.
      await this.journal.change(ref.key, ref.hash, state => {
        const entry = state.projects.find(p => p.projectId === projectId)!
        if (first) {
          delete entry.coordinator!.starting
          entry.coordinator!.sessionId = id
        }
        remember(state, { ...ref, at: this.now(), milestone: row.milestone, sessionId: id })
        return { value: undefined }
      })
      actor.authorize()
      return result(id)
    })
  }
}
