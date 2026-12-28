import { z } from 'zod'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import {
  looksSecret,
  reviewedReply,
  WORK_ITEM_LIMITS,
  PROJECT_MULTILINE,
  type ProjectProof,
  type ProjectProofBatch,
  type ProjectProofCheck,
  type ProjectProofDecision,
  type ProjectProofCriterion,
  type ProjectProofRecord,
  type ProjectProofSource,
  type TaskDetail,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { hex64, opaqueId } from './audit-actions/fields.ts'
import { hashSessionFile, reviewRequestText, type SessionReviews, type StoredSessionReview } from './session-reviews.ts'
import type { RouteContext } from './routes/registry.ts'

const text = (limit: number) =>
  z
    .string()
    .max(limit)
    .regex(PROJECT_MULTILINE)
    .refine(v => !looksSecret(v))
const decisionSchema = z.strictObject({
  id: opaqueId,
  milestone: z.number().int().nonnegative(),
  choice: text(4096),
  decidedAt: z.number().int().nonnegative(),
  goal: text(4096),
  private: z.literal(true).optional(),
})
const sourceSchema = z.strictObject({
  sessionId: opaqueId,
  runId: opaqueId,
  replyId: z.string().min(1).max(256),
  replyHash: hex64,
  turnMessageId: z.string().min(1).max(256),
  maker: z.string().min(1).max(256),
  inheritedFrom: z.number().int().positive().optional(),
  review: z
    .strictObject({
      id: opaqueId,
      sessionId: opaqueId,
      reviewerId: z.string().min(1).max(256),
      completedAt: z.iso.datetime(),
      verdictHash: hex64,
    })
    .optional(),
})
export const proofConfirmation = z.strictObject({ version: z.number().int().positive(), token: hex64 })
const storedReason = text(600).refine(v => !!v.trim() && v === v.trim())
export const returnReason = storedReason.refine(v => redactKnownSecrets(v) === v)
export const proofHistory = z
  .array(
    z.strictObject({
      at: z.iso.datetime(),
      byDeviceId: opaqueId,
      reason: storedReason.optional(),
      batch: z.strictObject({
        version: z.number().int().positive(),
        projectId: opaqueId,
        decision: decisionSchema,
        decisionChoiceHash: hex64,
        patchHash: hex64,
        sources: z.array(sourceSchema).min(1).max(WORK_ITEM_LIMITS.sessions),
        criteria: z
          .array(
            z.strictObject({
              id: opaqueId,
              kind: z.enum(['decision', 'delivery', 'review']),
              patchVersion: z.number().int().positive(),
              decisionChoiceHash: hex64,
              verified: z.boolean(),
              sessionId: opaqueId.optional(),
            }),
          )
          .min(3)
          .max(2 + WORK_ITEM_LIMITS.sessions),
      }),
    }),
  )
  .max(128)
  .refine(history =>
    history.every(
      ({ batch, reason }) =>
        batch.decisionChoiceHash === sha256Hex(batch.decision.choice)
        && digest(batch.criteria) === digest(criteria(batch))
        && (!!reason || batch.sources.every(s => !!s.review)),
    ),
  )

export interface ProjectProofDeps {
  proofDecision: (projectId: string, itemId: string) => ProjectProofDecision | undefined
  proofReviews: Pick<SessionReviews, 'proofSource' | 'revisionOf'>
}

const digest = (value: unknown) => sha256Hex(canonicalJson(value))
export const proofStale = () => new AppError(409, 'work-review-stale', '项目决定、交回版本或独立审查已有变化，请重新核对。')
function sourceEvidence(
  detail: TaskDetail,
  projectId: string,
  decision: ProjectProofDecision,
  previous: ProjectProofRecord | undefined,
): ProjectProofSource | undefined {
  const { summary: task, messages } = detail
  const user = messages.findLast(m => m.role === 'user' && !m.steered)
  const reply = reviewedReply(detail)
  if (
    !user
    || !reply
    || !task.runId
    || task.archived
    || task.permissionDrift
    || task.workspaceId !== projectId
    || task.reviewOf
    || task.pendingQuestions
    || task.board?.group === 'attention'
    || detail.queue?.length
    || (task.runEnd?.unknownResultCount ?? task.runEnd?.unknownResults?.length ?? 0) > 0
    || !(Date.parse(user.createdAt ?? task.updatedAt) >= decision.decidedAt)
  )
    return undefined

  const marker = '[' + decision.id + '] ' + decision.choice.replace(/\r\n?/gu, '\n')
  const includesDecision = (text: string) => text.endsWith(marker) || text.includes(marker + '\n')
  const maker = task.agent?.customAgentId ? 'agent:' + task.agent.customAgentId : 'harness:' + task.harnessId
  let inheritedFrom: number | undefined
  if (!includesDecision(reviewRequestText(user.text, false))) {
    // Only an explicitly returned batch can lend its decision to its immediate successor.
    // Older turns outside the reviewer's opening/current pair cannot supply evidence.
    const prior = previous?.batch.sources.find(source => source.sessionId === task.id)
    if (!previous || !prior || prior.maker !== maker) return undefined
    if (prior.runId === task.runId) {
      if (
        !prior.inheritedFrom
        || prior.turnMessageId !== user.id
        || prior.replyId !== reply.id
        || prior.replyHash !== sha256Hex(reply.text)
      )
        return undefined
      inheritedFrom = prior.inheritedFrom
    } else {
      if (!previous.reason || Date.parse(user.createdAt ?? task.updatedAt) < Date.parse(previous.at)) return undefined
      const parent = messages.findLast(m => m.role === 'user' && !m.steered && m !== user)
      if (parent?.id !== prior.turnMessageId || parent.turnId !== prior.runId) return undefined
      inheritedFrom = previous.batch.version
    }
    const old = previous.batch.decision
    if (
      old.id !== decision.id
      || old.choice !== decision.choice
      || old.milestone !== decision.milestone
      || old.decidedAt !== decision.decidedAt
    )
      return undefined
    const start = Math.max(
      0,
      messages.findLastIndex(m => m.role === 'user' && m.freshContext),
    )
    const first = messages.find((m, i) => i >= start && m.role === 'user' && !m.steered)
    if (!first || first === user || !includesDecision(reviewRequestText(first.text, true))) return undefined
  }
  return {
    sessionId: task.id,
    runId: task.runId,
    turnMessageId: user.id,
    replyId: reply.id,
    replyHash: sha256Hex(reply.text),
    maker,
    ...(inheritedFrom ? { inheritedFrom } : {}),
  }
}

// The first two criteria attest to concrete facts visible in the Host transcript, not to a test suite passing.
function criteria(batch: ProjectProofBatch): ProjectProofCriterion[] {
  const binding = { patchVersion: batch.version, decisionChoiceHash: batch.decisionChoiceHash }
  return [
    { id: 'C-01', kind: 'decision', verified: true, ...binding },
    { id: 'C-02', kind: 'delivery', verified: true, ...binding },
    ...batch.sources.map((source, i) => ({
      id: 'C-' + String(i + 3).padStart(2, '0'),
      kind: 'review' as const,
      sessionId: source.sessionId,
      verified: !!source.review,
      ...binding,
    })),
  ]
}

/** Bind all of the item's latest turns. A new maker run or decision invalidates every prior check, even without a Git commit. */
function challenge(batch: ProjectProofBatch) {
  // Never copy the decision or project goal into a generic review visible outside the project.
  return [
    '请独立核对本轮交回是否符合本轮要求及已交代的决定。检查改动、验证输出和边界情况，不要把执行者的自述当成验证。',
    '只有可复核的证据齐备时，才在 verdict 最前面写 [PASS] 并说明具体验证依据。缺少证据或有阻塞问题时不要标为通过。',
    '项目核验 R' + batch.version + ' · ' + batch.patchHash,
  ].join('\n')
}
function verifiedReview(source: ProjectProofSource, review: StoredSessionReview): boolean {
  return (
    review.scope === 'turn'
    && review.sourceSessionId === source.sessionId
    && review.turnMessageId === source.turnMessageId
    && review.turnId === source.runId
    && review.reviewer.kind + ':' + review.reviewer.id !== source.maker
    && !!review.reviewSessionId
    && review.reviewSessionId !== source.sessionId
    && !!review.completedAt
    && review.status === 'completed'
    && !review.sourceChangedDuringReview
    && !review.counts.mustFix
    && !review.counts.question
    && /^\[PASS\]\s+\S/u.test(review.verdict ?? '')
    && !looksSecret(review.verdict ?? '')
  )
}

async function unchangedFiles(review: StoredSessionReview, sessionRoots: RouteContext['sessionRoots']) {
  const files = Object.entries({ ...review.startHashes, ...review.reviewHashes })
  if (!files.length) return true
  const roots = await sessionRoots(review.sourceSessionId)
  if (!Array.isArray(roots)) return false
  for (const [key, hash] of files) {
    const split = key.indexOf('\n')
    const root = key.slice(0, split)
    if (split < 1 || !roots.some(folder => folder.id === root) || (await hashSessionFile(roots, root, key.slice(split + 1))) !== hash)
      return false
  }
  return true
}

export interface ProofRead {
  proof?: ProjectProof
  recheck: () => void
}
interface ReadProofDeps extends ProjectProofDeps {
  read: (sessionId: string) => Promise<TaskDetail | undefined>
  sessionRoots: RouteContext['sessionRoots']
  check: () => void
  full: boolean
  sessionPrivate: (id: string) => boolean
}
export async function readProjectProof(
  deps: ReadProofDeps,
  projectId: string,
  item: { id: string; sessionIds: string[]; proofHistory?: ProjectProofRecord[]; closedAt?: string },
): Promise<ProofRead> {
  const { id } = item
  const prior = item.proofHistory ?? []
  const decision = structuredClone(deps.proofDecision(projectId, id))
  const log = prior.filter(r => r.batch.projectId === projectId)
  // A detached session can become private after leaving the item. Recheck its visibility before returning any receipt.
  const historical = new Set(deps.full ? [] : log.flatMap(row => row.batch.sources.map(s => s.sessionId)))
  const revisions = new Map<string, number>()
  const recheck = () => {
    deps.check()
    for (const sid of historical)
      if (deps.sessionPrivate(sid)) throw new AppError(403, 'project-coordinator-scope-required', '请在有完整数据权限的设备上核对。')
    if (digest(deps.proofDecision(projectId, id) ?? null) !== digest(decision ?? null)) throw proofStale()
    for (const [session, expected] of revisions) if (deps.proofReviews.revisionOf(session) !== expected) throw proofStale()
  }
  recheck()
  if (!decision && !log.length) return { recheck }
  if (
    !deps.full
    && (decision?.private
      || log.some(
        row =>
          row.batch.decision.private
          || row.batch.sources.some(src => src.maker.startsWith('agent:') || src.review?.reviewerId.startsWith('agent:')),
      ))
  )
    throw new AppError(403, 'project-coordinator-scope-required', '请在有完整数据权限的设备上核对。')
  const version = (log.at(-1)?.batch.version ?? 0) + 1
  const history = deps.full ? log : log.map(({ byDeviceId: _device, ...entry }) => entry)
  const proof: ProjectProof = { version, history, checks: [], ...(decision ? { decision } : {}) }
  const result = { proof, recheck }
  if (item.closedAt) {
    proof.version = log.at(-1)?.batch.version ?? version
    return result
  }
  if (!decision) {
    proof.waitingFor = 'decision'
    return result
  }
  const previous = log.at(-1)
  const sources: ProjectProofSource[] = []
  for (const sessionId of item.sessionIds) {
    const detail = await deps.read(sessionId)
    deps.check()
    if (detail && detail.summary.id === sessionId) {
      const source = sourceEvidence(detail, projectId, decision, previous)
      if (source) sources.push(source)
    }
  }
  if (!sources.length || sources.length !== item.sessionIds.length) {
    proof.waitingFor = 'delivery'
    return result
  }
  if (
    previous
    && !sources.some(source => !previous.batch.sources.some(old => old.sessionId === source.sessionId && old.runId === source.runId))
  ) {
    proof.waitingFor = 'revision'
    return result
  }
  const decisionChoiceHash = sha256Hex(decision.choice)
  const patchHash = digest({ projectId, id, version, decision, sources })
  const batch: ProjectProofBatch = { version, projectId, decision, decisionChoiceHash, patchHash, sources, criteria: [] }
  const focus = challenge(batch)
  for (const source of sources) {
    const file = await deps.proofReviews.proofSource(source.sessionId)
    deps.check()
    revisions.set(source.sessionId, file.revision)
    const review = file.reviews.findLast(row => row.focus === focus && row.turnMessageId === source.turnMessageId)
    const check: ProjectProofCheck = { sessionId: source.sessionId, turnMessageId: source.turnMessageId, focus, status: 'needed' }
    proof.checks.push(check)
    if (!review) continue
    if (review.reviewer.kind === 'agent' && !deps.full)
      throw new AppError(403, 'project-coordinator-scope-required', '请在有完整数据权限的设备上核对。')
    check.reviewer = review.reviewer.name
    check.status = review.status === 'running' || review.status === 'starting' ? 'running' : 'failed'
    if (review.verdict && !looksSecret(review.verdict)) check.verdict = review.verdict
    if (!verifiedReview(source, review)) continue
    if (!(await unchangedFiles(review, deps.sessionRoots))) {
      check.status = 'stale'
      continue
    }
    source.review = {
      id: review.id,
      sessionId: review.reviewSessionId!,
      reviewerId: review.reviewer.kind + ':' + review.reviewer.id,
      completedAt: review.completedAt!,
      verdictHash: sha256Hex(review.verdict!),
    }
    check.status = 'verified'
  }
  batch.criteria = criteria(batch)
  proof.batch = batch
  proof.token = digest(batch)
  recheck()
  return result
}
