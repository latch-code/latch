import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { type ProjectGovernanceDetail, type ProjectGovernanceWrite, type ProjectPractice } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { SetupGrant } from './project-setup.ts'
import { AgentJournal } from './agent-journal.ts'
import { projectUsageKey, type UsageLedger } from './model-usage.ts'
import { coordinatorAgentId, coordinatorChanged } from './project-coordinators.ts'
import { PROJECT_ID, WORK_RECEIPT_TTL_MS } from './work-items.ts'

const practice = z.enum(['recovery', 'verification'])
const generation = z.number().int().nonnegative()
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
const identity = { requestId: z.string().uuid(), baseRevision: generation }
const limits = { maxRunning: z.number().int().min(1).max(8), limitUsd: z.number().positive().max(1_000_000).min(0.000001).optional() }
const record = z.strictObject({
  agentId: coordinatorAgentId,
  version: generation,
  active: practice.optional(),
  rehearsal: z.strictObject({ practice, at: generation, passed: z.array(z.boolean()).length(5) }).optional(),
})
export const governanceWrite = z.discriminatedUnion('operation', [
  z.strictObject({ ...identity, operation: z.literal('approve-hook'), sha256: digest, commit: oid }),
  z.strictObject({ ...identity, operation: z.literal('disable-hook') }),
  z.strictObject({ ...identity, operation: z.literal('limits'), ...limits }),
  z.strictObject({ ...identity, operation: z.literal('rehearse'), agentId: coordinatorAgentId, practice }),
  z.strictObject({ ...identity, operation: z.literal('adopt'), agentId: coordinatorAgentId, practice }),
  z.strictObject({ ...identity, operation: z.literal('rollback'), agentId: coordinatorAgentId }),
  z.strictObject({ ...identity, operation: z.literal('propose'), resultId: z.string().regex(/^res_[a-f0-9]{40}$/u) }),
])
const item = z.strictObject({
  projectId: z.string().regex(PROJECT_ID),
  revision: generation,
  ...limits,
  setupPaused: z.literal(true).optional(),
  setupGrant: z.strictObject({ sha256: digest, commit: oid, sourceHash: digest, ownerHash: digest }).optional(),
  practices: z.array(record).max(256),
  proposed: z.array(z.string().regex(/^res_[a-f0-9]{40}$/u)).max(256),
})
const file = z.strictObject({
  version: z.literal(1),
  projects: z.array(item).max(1024),
  runs: z
    .array(z.strictObject({ key: digest, at: generation, done: z.boolean() }))
    .max(8192)
    .optional(),
  receipts: z.array(z.strictObject({ key: digest, hash: digest, at: generation, auditMissing: z.boolean() })).max(8192),
})
type File = z.infer<typeof file>
type Row = z.infer<typeof item>

interface Authorization {
  deviceId: string
  check: () => void
  approve?: () => Promise<SetupGrant>
  audit: (reduction: boolean, revision: number) => Promise<boolean>
  propose: (resultId: string) => Promise<void>
}

const rules: Record<ProjectPractice, string> = {
  recovery: '对结果未知的写入先核对原回执。仅在确认未送达时沿用原请求号重试，回执过期或不明确时保留草稿等待确认。',
  verification: '交回前记录补丁版本、当前决议和测试输出。独立复验必须由不同人员在相同版本和决议下完成，缺少证据时标记待复核。',
}

/** Five deterministic counterexamples per practice. These check the local decision rule only, never a model's performance. */
function replayPractice(kind: ProjectPractice): boolean[] {
  if (kind === 'recovery') {
    const plan = (delivered: boolean | null, stale: boolean, sameRequest: boolean) =>
      delivered === true ? 'done' : stale || delivered === null || !sameRequest ? 'hold' : 'retry'
    return [
      plan(true, false, true) === 'done',
      plan(null, false, true) === 'hold',
      plan(false, false, true) === 'retry',
      plan(false, true, true) === 'hold',
      plan(false, false, false) === 'hold',
    ]
  }
  const valid = (source: number, decision: number, reviewer: string, proof: boolean) =>
    source === 2 && decision === 1 && reviewer !== 'maker' && proof
  return [
    valid(2, 1, 'peer', true),
    !valid(1, 1, 'peer', true),
    !valid(2, 2, 'peer', true),
    !valid(2, 1, 'maker', true),
    !valid(2, 1, 'peer', false),
  ]
}

const initial = (projectId: string): Row => ({ projectId, revision: 0, maxRunning: 3, practices: [], proposed: [] })
const lookup = (state: Readonly<File>, projectId: string) => state.projects.find(p => p.projectId === projectId)
export class ProjectGovernance {
  private constructor(
    private readonly journal: AgentJournal<File>,
    private readonly ledger: Pick<UsageLedger, 'used' | 'currentMonth'>,
    private readonly now: () => number,
  ) {}
  static async open(directory: string, ledger: Pick<UsageLedger, 'used' | 'currentMonth'>, now: () => number) {
    const journal = await AgentJournal.open(
      directory,
      'governance.json',
      file,
      { version: 1, projects: [], receipts: [] },
      { directory: 'projects', retryMs: 1000 },
    )
    return new ProjectGovernance(journal, ledger, now)
  }
  close() {
    return this.journal.close()
  }
  async recover() {
    if (this.journal.hasPending()) await this.journal.recover()
  }
  private spend(projectId: string) {
    const use = this.ledger.used(projectUsageKey(projectId))
    return {
      month: this.ledger.currentMonth(),
      usedUsd: (use.cost.USD ?? 0) / 1_000_000,
      unpriced: Math.max(0, use.sent - (use.costed.USD ?? 0)),
    }
  }
  exhausted(projectId: string): boolean {
    if (this.journal.hasPending()) return true
    const limit = this.journal.read(state => lookup(state, projectId)?.limitUsd)
    return limit !== undefined && this.spend(projectId).usedUsd >= limit
  }
  maxRunning(projectId: string): number {
    return projectId === 'default'
      ? Infinity
      : this.journal.hasPending()
        ? 0
        : this.journal.read(state => lookup(state, projectId)?.maxRunning ?? 3)
  }
  pin(projectId: string, agentId: string) {
    const value = this.journal.read(state => lookup(state, projectId)?.practices.find(entry => entry.agentId === agentId))
    return value?.active ? { version: value.version, rule: rules[value.active] } : undefined
  }
  setup(projectId: string) {
    return this.journal.read(state => lookup(state, projectId)?.setupGrant)
  }
  setupPaused(projectId: string) {
    return this.journal.read(state => !!lookup(state, projectId)?.setupPaused)
  }
  /** A witnessed change drops the grant even when the old bytes are later restored. */
  async pauseSetup(projectId: string, grant: SetupGrant, audit: () => Promise<void>) {
    const key = sha256Hex(canonicalJson([projectId, grant]))
    return this.journal.change('setup-pause:' + key, key, async state => {
      const row = lookup(state, projectId)
      if (!row?.setupGrant || canonicalJson(row.setupGrant) !== canonicalJson(grant)) return { value: false, changed: false }
      await audit().catch(() => {})
      delete row.setupGrant
      row.setupPaused = true
      row.revision++
      return { value: true }
    })
  }
  /** Record intent durably before spawning. An interrupted command is never blindly retried. */
  async setupRun(projectId: string, requestId: string, finish: boolean, check: () => void, audit: () => Promise<void>) {
    const key = sha256Hex(canonicalJson(['setup-run', projectId, requestId]))
    // A recovered reservation does not authorize launching a second command.
    if (this.journal.hasPending()) await this.recover()
    return this.journal.change(
      // A second caller must not recover the first caller's transient 'go ahead' value.
      'setup:' + randomUUID(),
      key,
      async state => {
        const prior = state.runs?.find(row => row.key === key)
        if (prior) {
          if (prior.done) return { value: false, changed: false }
          if (!finish) throw new AppError(409, 'project-setup-failed', '无法确认脚本是否已经执行，请检查工作树后重新开始。')
          prior.done = true
          return { value: false }
        }
        if (finish) throw coordinatorChanged()
        const at = this.now()
        state.runs = (state.runs ?? []).filter(row => at - row.at < WORK_RECEIPT_TTL_MS)
        if (state.runs.length >= 8192) throw new AppError(409, 'agent-storage-limit', '初始化记录已满，请稍后再试。')
        check()
        await audit()
        check()
        state.runs.push({ key, at, done: false })
        return { value: true }
      },
      check,
    )
  }
  queuedProjects() {
    return this.journal.hasPending()
      ? []
      : this.journal.read(state => state.projects.filter(p => p.limitUsd !== undefined || p.setupPaused).map(p => p.projectId))
  }
  detail(projectId: string, patrols: ProjectGovernanceDetail['patrols']): ProjectGovernanceDetail {
    const {
      proposed,
      setupGrant: _grant,
      setupPaused: _paused,
      ...stored
    } = this.journal.read(state => lookup(state, projectId)) ?? initial(projectId)
    const spend = this.spend(projectId)
    return {
      ...stored,
      ...spend,
      exhausted: stored.limitUsd !== undefined && spend.usedUsd >= stored.limitUsd,
      patrols: patrols.filter(p => !proposed.includes(p.id)),
    }
  }
  async change(projectId: string, input: ProjectGovernanceWrite, auth: Authorization): Promise<boolean> {
    const key = sha256Hex(canonicalJson([auth.deviceId, input.requestId]))
    const hash = sha256Hex(canonicalJson([projectId, input]))
    return this.journal.change(
      key,
      hash,
      async state => {
        const receipt = state.receipts.find(entry => entry.key === key)
        if (receipt) {
          if (receipt.hash !== hash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同修改。')
          return { changed: false, value: !receipt.auditMissing }
        }
        const at = this.now()
        state.receipts = state.receipts.filter(row => at - row.at < WORK_RECEIPT_TTL_MS)
        if (state.receipts.length >= 8192) throw new AppError(409, 'agent-storage-limit', '记录已满，请稍后重试。')
        const row = lookup(state, projectId) ?? initial(projectId)
        if (row.revision !== input.baseRevision) throw coordinatorChanged()
        if (row.revision === 0) state.projects.push(row)
        let reduction = false
        switch (input.operation) {
          case 'approve-hook': {
            if (!auth.approve) throw coordinatorChanged()
            const grant = await auth.approve()
            if (grant.sha256 !== input.sha256 || grant.commit !== input.commit) throw coordinatorChanged()
            delete row.setupPaused
            row.setupGrant = grant
            break
          }
          case 'disable-hook':
            reduction = true
            delete row.setupGrant
            delete row.setupPaused
            break
          case 'limits':
            reduction = input.maxRunning <= row.maxRunning && (input.limitUsd ?? Infinity) <= (row.limitUsd ?? Infinity)
            row.maxRunning = input.maxRunning
            if (input.limitUsd === undefined) delete row.limitUsd
            else row.limitUsd = input.limitUsd
            break
          case 'propose':
            if (row.proposed.includes(input.resultId)) throw coordinatorChanged()
            row.proposed = [...row.proposed, input.resultId].slice(-256)
            break
          default: {
            let entry = row.practices.find(p => p.agentId === input.agentId)
            if (input.operation === 'rehearse') {
              if (!entry) {
                entry = { agentId: input.agentId, version: 0 }
                row.practices.push(entry)
              }
              entry.rehearsal = { practice: input.practice, at, passed: replayPractice(input.practice) }
            } else if (input.operation === 'adopt') {
              const tested = entry?.rehearsal
              if (
                !entry
                || !tested
                || tested.practice !== input.practice
                || entry.active
                || !tested.passed.every(Boolean)
                || !replayPractice(input.practice).every(Boolean)
              )
                throw coordinatorChanged()
              entry.active = input.practice
              entry.version++
            } else {
              if (!entry?.active) throw coordinatorChanged()
              delete entry.active
              reduction = true
            }
          }
        }
        auth.check()
        const audited = await auth.audit(reduction, ++row.revision)
        auth.check()
        if (input.operation === 'propose') await auth.propose(input.resultId)
        state.receipts.push({ key, hash, at, auditMissing: !audited })
        return { value: audited }
      },
      auth.check,
    )
  }
}
