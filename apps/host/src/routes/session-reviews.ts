import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  SESSION_REVIEW_LIMITS,
  SESSION_REVIEW_SCOPES,
  type Approval,
  type HostFeatures,
  type ModelRef,
  type SessionReviewFinding,
  type SessionReviewerInfo,
  type SessionReviewerRequest,
  type TaskSummary,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { json, jsonBody, KIB, optionalJsonBody, safeDecode } from '../http-util.ts'
import {
  buildReviewApplyPrompt,
  buildReviewPrompt,
  hashSessionFile,
  newReviewId,
  parseReviewReply,
  projectSessionReview,
  renderSessionReviewList,
  resolveReviewedTurn,
  snapshotFileHashes,
  type SessionReviews,
} from '../session-reviews.ts'
import type { ChangeRoutes } from './changes.ts'
import type { Caller, DeviceCaller, RouteContext, RouteModule } from './registry.ts'

export interface ResolvedReviewer {
  info: SessionReviewerInfo
  harnessId: string
  model?: ModelRef
  config?: Array<{ configId: string; value: string }>
  agentReviewerId?: string
  isPrivate: boolean
}

export interface SessionReviewRouteDeps {
  store: () => SessionReviews
  assertReadable: (caller: DeviceCaller, sessionId: string) => Promise<void>
  resolveReviewer: (caller: DeviceCaller, source: TaskSummary, requested?: SessionReviewerRequest) => ResolvedReviewer
  startChild: (
    req: IncomingMessage,
    res: ServerResponse,
    caller: DeviceCaller,
    input: {
      reviewId: string
      source: TaskSummary
      harnessId: string
      model?: ModelRef
      config?: Array<{ configId: string; value: string }>
      agentReviewerId?: string
      isPrivate: boolean
      prompt: string
      requestId: string
    },
  ) => Promise<{ sessionId: string }>
  sendApply: (
    caller: DeviceCaller,
    sessionId: string,
    input: { requestId: string; prompt: string; queue?: true },
  ) => Promise<{ queueId?: string }>
  promptHeld: (sessionId: string, requestId: string) => boolean
  cancelChild: (caller: DeviceCaller, reviewSessionId: string, res: ServerResponse) => Promise<void>
  isPrivate: (sessionId: string, summary?: TaskSummary) => boolean
  notifyChanged: (sourceSessionId: string, summary?: TaskSummary) => void
  sourceAgentName: (source: TaskSummary) => string
  auditFailed: (seq: number | undefined, caller: Caller) => void
}

const PATH = /^\/link\/api\/tasks\/([^/]+)\/reviews(?:\/(rev_[A-Za-z0-9_-]{22})\/(stop|apply))?$/u
const BODY_LIMIT = 64 * KIB
const ACTIVE_STATUSES = new Set(['running', 'waiting-approval'])
const MUTATING_TOOL_NAMES =
  /^(?:write_file|edit_file|delete_file|remove_file|create_file|move_file|rename_file|apply_patch|str_replace_editor|multi_edit|notebook_edit)$/iu

const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)

const modelRefSchema = z.strictObject({
  providerId: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
})

const reviewerRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('harness'),
    harnessId: z.string().min(1).max(128),
    model: modelRefSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('agent'),
    agentId: z.string().min(1).max(128),
  }),
])

const startReviewSchema = z.strictObject({
  requestId: requestIdSchema,
  scope: z.enum(SESSION_REVIEW_SCOPES).optional(),
  turnMessageId: z.string().min(1).max(256).optional(),
  reviewer: reviewerRequestSchema.optional(),
  focus: z.string().max(SESSION_REVIEW_LIMITS.focusChars).optional(),
})

const stopReviewSchema = z.strictObject({
  requestId: requestIdSchema.optional(),
})

const applyReviewSchema = z.strictObject({
  requestId: requestIdSchema,
  findingIds: z
    .array(z.string().regex(/^rf_\d{1,3}$/u))
    .max(SESSION_REVIEW_LIMITS.findings)
    .optional(),
  note: z.string().max(SESSION_REVIEW_LIMITS.noteChars).optional(),
  queue: z.literal(true).optional(),
})

const refusedBeforeAccepting = (cause: unknown) =>
  cause instanceof AppError && cause.status >= 400 && cause.status < 500 && cause.status !== 408

export function isMutatingReviewApproval(approval: Approval): boolean {
  const kind = approval.tool?.kind
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return true
  if (approval.tool?.diffs?.length) return true
  return MUTATING_TOOL_NAMES.test(approval.toolName)
}

export function createSessionReviewRoutes(
  context: RouteContext,
  deps: SessionReviewRouteDeps,
  changes: Pick<ChangeRoutes, 'reviewDiff'>,
): RouteModule {
  const { recheck, devices, sessionRoots, hub, limits, lifecycle, audited, actorOf } = context
  const requireScope: RouteContext['requireScope'] = context.requireScope
  const settlingChildren = new Set<string>()
  const declinedApprovals = new Set<string>()
  const inFlightStarts = new Map<string, { cancelled: boolean }>()

  async function assertReadable(caller: DeviceCaller, sessionId: string): Promise<void> {
    recheck(caller, 'view')
    await deps.assertReadable(caller, sessionId)
    recheck(caller, 'view')
  }

  /**
   * Auto-reject any file-mutating approval on a review child session regardless of whether the review is starting,
   * running, or already cancelled/settled, so a late or stopped child run can never mutate files.
   */
  async function declineMutatingApprovals(reviewSessionId: string, loadedApprovals?: readonly Approval[]): Promise<boolean> {
    const approvals = loadedApprovals ?? hub.approvals().filter(item => item.sessionId === reviewSessionId)
    let declinedAny = false
    for (const approval of approvals) {
      if (approval.sessionId !== reviewSessionId || !isMutatingReviewApproval(approval) || declinedApprovals.has(approval.id)) continue
      declinedApprovals.add(approval.id)
      while (declinedApprovals.size > 512) declinedApprovals.delete(declinedApprovals.values().next().value!)
      declinedAny = true
      await hub
        .decide(approval.id, 'reject', {
          via: 'this-mac',
          note: '当前为只读审查会话，请勿修改、创建或删除项目文件，直接在审查意见中给出修改建议。',
        })
        .catch(() => false)
    }
    return declinedAny
  }

  async function settleChildReview(reviewSessionId: string): Promise<boolean> {
    const store = deps.store()
    const membership = store.memberOf(reviewSessionId) ?? hub.reviewOf(reviewSessionId)
    if (!membership || settlingChildren.has(reviewSessionId)) return false

    if (inFlightStarts.get(membership.reviewId)?.cancelled) {
      await declineMutatingApprovals(reviewSessionId)
      await hub.cancel(reviewSessionId).catch(() => {})
      return false
    }

    const record = store.getStored(membership.sourceSessionId, membership.reviewId)
    if (!record || (record.status !== 'starting' && record.status !== 'running')) {
      await declineMutatingApprovals(reviewSessionId)
      return false
    }

    settlingChildren.add(reviewSessionId)
    try {
      const detail = await hub.detail(reviewSessionId).catch(() => undefined)
      if (!detail) return false

      if (await declineMutatingApprovals(reviewSessionId, detail.approvals)) {
        return false
      }

      if (ACTIVE_STATUSES.has(detail.summary.status)) return false
      if (!detail.messages.some(msg => msg.role === 'user') && detail.summary.status === 'idle') return false

      const { status, runOutcome, runEnd } = detail.summary
      if (status === 'cancelled' || (status === 'idle' && runOutcome === 'cancelled')) {
        await store.completeReview(record.sourceSessionId, record.id, { status: 'cancelled' })
        deps.notifyChanged(record.sourceSessionId)
        return true
      }

      const hasUnknownResults = (runEnd?.unknownResultCount ?? runEnd?.unknownResults?.length ?? 0) > 0
      const hasFailedTurnMessage = detail.messages.some(
        msg =>
          (msg.role === 'assistant' && (msg.state === 'failed' || msg.state === 'cancelled'))
          || (msg.role === 'system' && msg.state === 'failed'),
      )
      const isRunFailed =
        status === 'failed'
        || status === 'interrupted'
        || (status === 'idle' && (runOutcome === 'failed' || runOutcome === 'interrupted'))
        || hasUnknownResults
        || hasFailedTurnMessage

      if (isRunFailed) {
        const failureMsg =
          detail.messages.findLast(msg => msg.state === 'failed' || msg.role === 'system')?.text.trim()
          || (runEnd?.reason === 'login-required'
            ? '审查方需要重新登录后才能运行。'
            : runEnd?.reason === 'process-exited'
              ? '审查方进程意外退出，审查未完成。'
              : status === 'interrupted' || runOutcome === 'interrupted' || hasUnknownResults
                ? '审查运行中途中断，未能完成完整核查。'
                : '审查执行过程中出错，审查未完成。')
        await store.completeReview(record.sourceSessionId, record.id, { status: 'failed', error: failureMsg })
        deps.notifyChanged(record.sourceSessionId)
        return true
      }

      const assistantReplies = detail.messages.filter(msg => msg.role === 'assistant' && msg.text.trim())
      const replyText = assistantReplies.map(msg => msg.text.trim()).join('\n\n')

      if (!replyText) {
        const systemNote = detail.messages.findLast(msg => msg.role === 'system' || msg.state === 'failed')?.text.trim()
        const error = systemNote || '审查会话未能返回审查结论，请重试。'
        await store.completeReview(record.sourceSessionId, record.id, { status: 'failed', error })
        deps.notifyChanged(record.sourceSessionId)
        return true
      }

      const rootsRaw = await sessionRoots(record.sourceSessionId).catch(() => undefined)
      const roots = Array.isArray(rootsRaw) ? rootsRaw : undefined
      const baselineFiles = Object.keys(record.startHashes ?? {}).map(key => {
        const sep = key.indexOf('\n')
        return sep >= 0 ? { root: key.slice(0, sep), path: key.slice(sep + 1) } : { root: roots?.[0]?.id ?? 'default', path: key }
      })

      const parsed = parseReviewReply(replyText, {
        ...(roots ? { roots } : {}),
        changedFiles: baselineFiles,
      })

      const filesToHash = [
        ...baselineFiles,
        ...parsed.findings.flatMap(item => (item.path ? [{ ...(item.root ? { root: item.root } : {}), path: item.path }] : [])),
      ]
      const reviewHashes = await snapshotFileHashes(roots, filesToHash)

      let sourceChangedDuringReview = false
      if (roots?.length && record.startHashes) {
        for (const [key, startDigest] of Object.entries(record.startHashes)) {
          const currentDigest =
            reviewHashes[key]
            ?? (await (async () => {
              const sep = key.indexOf('\n')
              if (sep < 0) return undefined
              return hashSessionFile(roots, key.slice(0, sep), key.slice(sep + 1))
            })())
          if (currentDigest !== startDigest) {
            sourceChangedDuringReview = true
            break
          }
        }
      }

      await store.completeReview(record.sourceSessionId, record.id, {
        status: 'completed',
        verdict: parsed.verdict,
        findings: parsed.findings,
        ...(Object.keys(reviewHashes).length ? { reviewHashes } : {}),
        ...(sourceChangedDuringReview ? { sourceChangedDuringReview: true } : {}),
      })
      deps.notifyChanged(record.sourceSessionId)
      return true
    } finally {
      settlingChildren.delete(reviewSessionId)
    }
  }

  async function settleSourceReviews(sourceSessionId: string): Promise<void> {
    const active = deps.store().activeOf(sourceSessionId)
    if (active?.reviewSessionId) await settleChildReview(active.reviewSessionId)
  }

  async function messageForRequest(sessionId: string, reqId: string): Promise<string | undefined> {
    const detail = await hub.detail(sessionId).catch(() => undefined)
    return detail?.messages.find(msg => msg.role === 'user' && msg.requestId === reqId)?.id
  }

  // Observe every child review session event so write approvals are declined immediately and completion settles right away.
  hub.subscribe(sessionId => {
    if (!sessionId || context.closing()) return
    if (!deps.store().memberOf(sessionId) && !hub.reviewOf(sessionId)) return
    void settleChildReview(sessionId).catch(() => {})
  })

  lifecycle.on('runSettled', ({ sessionId }) => {
    if (context.closing() || (!deps.store().memberOf(sessionId) && !hub.reviewOf(sessionId))) return
    void settleChildReview(sessionId).catch(() => {})
  })

  lifecycle.on('sessionArchived', ({ sessionId }) => {
    const active = deps.store().activeOf(sessionId)
    if (!active) return
    const inFlight = inFlightStarts.get(active.id)
    if (inFlight) inFlight.cancelled = true
    if (active.reviewSessionId) void hub.cancel(active.reviewSessionId).catch(() => {})
    void deps
      .store()
      .completeReview(sessionId, active.id, { status: 'cancelled' })
      .then(() => deps.notifyChanged(sessionId))
      .catch(() => {})
  })

  return {
    features: () => ({ sessionReviews: true }) satisfies HostFeatures,
    async route(request) {
      const { req, res, path, method } = request
      const caller: Caller = request.caller
      const match = PATH.exec(path)
      if (!match) return false

      const sessionId = safeDecode(match[1]!)
      const targetReviewId = match[2]
      const action = match[3]
      if (sessionId.length > 256) throw new AppError(400, 'invalid-session', '会话标识过长')
      const store = deps.store()

      if (!targetReviewId && method === 'GET') {
        requireScope(caller, 'view')
        limits.files.take(caller.device.id)
        await assertReadable(caller, sessionId)
        await settleSourceReviews(sessionId)
        const hasReviews = store.listStored(sessionId).reviews.length > 0
        const rootsRaw = hasReviews ? await sessionRoots(sessionId).catch(() => undefined) : undefined
        const roots = Array.isArray(rootsRaw) ? rootsRaw : undefined
        const list = await renderSessionReviewList(store, sessionId, devices.get(caller.device.id)?.dataScope, roots)
        await assertReadable(caller, sessionId)
        json(res, list)
        return true
      }

      if (method !== 'POST') return false

      if (!targetReviewId && !action) {
        requireScope(caller, 'run')
        requireScope(caller, 'view')
        limits.classC.take(caller.device.id)
        const input = startReviewSchema.parse(await jsonBody(req, BODY_LIMIT))
        await assertReadable(caller, sessionId)

        const payloadHash = sha256Hex(canonicalJson(input))
        const existing = await store.lookupStartReceipt(sessionId, caller.device.id, input.requestId, payloadHash)
        if (existing) {
          if (existing.reviewSessionId) await settleChildReview(existing.reviewSessionId)
          const latest = store.getStored(sessionId, existing.id) ?? existing
          json(res, { review: projectSessionReview(latest, devices.get(caller.device.id)?.dataScope) })
          return true
        }

        await settleSourceReviews(sessionId)
        const detail = await hub.detail(sessionId)
        await assertReadable(caller, sessionId)
        if (detail.summary.reviewOf) throw new AppError(409, 'review-nested', '审查子会话不能再次发起审查。')
        if (detail.summary.archived) throw new AppError(409, 'session-archived', '已归档的会话不能发起新的审查。')

        const scope = input.scope ?? 'session'
        const extracted = resolveReviewedTurn(detail, scope, input.turnMessageId)
        const rootsRaw = await sessionRoots(sessionId).catch(() => undefined)
        if (rootsRaw === 'removed') throw new AppError(409, 'workspace-changed', '这个会话使用的文件夹已不在项目中或找不到了。')
        const roots = Array.isArray(rootsRaw) ? rootsRaw : undefined

        const diff = roots?.length ? await changes.reviewDiff(sessionId, scope, extracted.turnId) : undefined
        const startHashes = await snapshotFileHashes(roots, diff?.list.files ?? [])
        const resolved = deps.resolveReviewer(caller, detail.summary, input.reviewer)
        const prompt = buildReviewPrompt({
          sourceTitle: detail.summary.title,
          sourceAgentName: deps.sourceAgentName(detail.summary),
          scope,
          ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}),
          extracted,
          ...(diff ? { diff } : {}),
          hasWorkspaceFolder: Boolean(roots?.length),
        })

        const id = newReviewId()
        const seq = await audited({
          action: 'session.review.started',
          actor: actorOf(caller),
          target: id,
          stepup: 'none',
          detail: {
            reviewId: id,
            sourceSessionId: sessionId,
            scope,
            reviewerKind: resolved.info.kind,
            harnessId: resolved.harnessId,
            ...(resolved.agentReviewerId ? { customAgentId: resolved.agentReviewerId } : {}),
            sameHarness: resolved.info.sameHarness === true,
            hasFocus: Boolean(input.focus?.trim()),
            promptHash: sha256Hex(prompt),
          },
        })

        let createdRecord
        try {
          createdRecord = await store.createStarting({
            id,
            sourceSessionId: sessionId,
            deviceId: caller.device.id,
            requestId: input.requestId,
            payloadHash,
            turnMessageId: extracted.turnMessageId,
            upToMessageId: extracted.upToMessageId,
            scope,
            ...(extracted.turnId ? { turnId: extracted.turnId } : {}),
            ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}),
            reviewer: resolved.info,
            ...(Object.keys(startHashes).length ? { startHashes } : {}),
          })
        } catch (error) {
          deps.auditFailed(seq, caller)
          throw error
        }

        // If a concurrent duplicate request won the receipt race inside `createStarting`, return it without spawning twice.
        if (createdRecord.id !== id) {
          deps.auditFailed(seq, caller)
          json(res, { review: projectSessionReview(createdRecord, devices.get(caller.device.id)?.dataScope) })
          return true
        }

        deps.notifyChanged(sessionId, detail.summary)
        const inFlight = { cancelled: false }
        inFlightStarts.set(createdRecord.id, inFlight)
        let child: { sessionId: string }
        try {
          child = await deps.startChild(req, res, caller, {
            reviewId: createdRecord.id,
            source: detail.summary,
            harnessId: resolved.harnessId,
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(resolved.config?.length ? { config: resolved.config } : {}),
            ...(resolved.agentReviewerId ? { agentReviewerId: resolved.agentReviewerId } : {}),
            isPrivate: resolved.isPrivate,
            prompt,
            requestId: input.requestId,
          })
        } catch (error) {
          inFlightStarts.delete(createdRecord.id)
          if (inFlight.cancelled || store.getStored(sessionId, createdRecord.id)?.status === 'cancelled') {
            deps.notifyChanged(sessionId, detail.summary)
            const stoppedRecord = store.getStored(sessionId, createdRecord.id) ?? createdRecord
            json(res, { review: projectSessionReview(stoppedRecord, devices.get(caller.device.id)?.dataScope) }, 201)
            return true
          }
          if (refusedBeforeAccepting(error)) {
            await store.rollbackStarting(sessionId, createdRecord.id, caller.device.id, input.requestId)
            deps.auditFailed(seq, caller)
          } else {
            const msg = error instanceof Error ? error.message : '启动审查会话失败。'
            await store.completeReview(sessionId, createdRecord.id, { status: 'failed', error: msg })
          }
          deps.notifyChanged(sessionId, detail.summary)
          throw error
        }

        let attached
        try {
          attached = await store.attachChildSession(sessionId, createdRecord.id, child.sessionId)
        } finally {
          inFlightStarts.delete(createdRecord.id)
        }
        deps.notifyChanged(child.sessionId)
        if (inFlight.cancelled || attached?.status === 'cancelled') {
          await declineMutatingApprovals(child.sessionId)
          await deps.cancelChild(caller, child.sessionId, res).catch(async () => {
            await hub.cancel(child.sessionId).catch(() => {})
          })
          const finalCancelled = store.getStored(sessionId, createdRecord.id) ?? attached ?? createdRecord
          deps.notifyChanged(sessionId, detail.summary)
          json(res, { review: projectSessionReview(finalCancelled, devices.get(caller.device.id)?.dataScope) }, 201)
          return true
        }
        await settleChildReview(child.sessionId)
        const finalRecord = store.getStored(sessionId, createdRecord.id) ?? attached ?? createdRecord
        deps.notifyChanged(sessionId, detail.summary)
        json(res, { review: projectSessionReview(finalRecord, devices.get(caller.device.id)?.dataScope) }, 201)
        return true
      }

      if (targetReviewId && action === 'stop') {
        requireScope(caller, 'view')
        limits.classC.take(caller.device.id)
        stopReviewSchema.parse(await optionalJsonBody(req))
        await assertReadable(caller, sessionId)
        const stored = store.getStored(sessionId, targetReviewId)
        if (!stored) throw new AppError(404, 'review-not-found', '找不到这条审查记录。')
        if (stored.status !== 'starting' && stored.status !== 'running') {
          json(res, { review: projectSessionReview(stored, devices.get(caller.device.id)?.dataScope) })
          return true
        }
        const inFlight = inFlightStarts.get(targetReviewId)
        if (inFlight) inFlight.cancelled = true
        await audited(
          {
            action: 'session.review.stopped',
            actor: actorOf(caller),
            target: targetReviewId,
            detail: { reviewId: targetReviewId, sourceSessionId: sessionId },
          },
          res,
        )
        const stopped = (await store.completeReview(sessionId, targetReviewId, { status: 'cancelled' })) ?? stored
        const childId = stopped.reviewSessionId ?? store.getStored(sessionId, targetReviewId)?.reviewSessionId
        if (childId) {
          await declineMutatingApprovals(childId)
          await deps.cancelChild(caller, childId, res).catch(async () => {
            await hub.cancel(childId).catch(() => {})
          })
        }
        deps.notifyChanged(sessionId)
        json(res, { review: projectSessionReview(stopped, devices.get(caller.device.id)?.dataScope) })
        return true
      }

      if (targetReviewId && action === 'apply') {
        requireScope(caller, 'run')
        requireScope(caller, 'view')
        limits.classC.take(caller.device.id)
        const input = applyReviewSchema.parse(await jsonBody(req, BODY_LIMIT))
        await context.assertSessionInput(caller, sessionId)
        await assertReadable(caller, sessionId)

        let stored = store.getStored(sessionId, targetReviewId)
        if (!stored) throw new AppError(404, 'review-not-found', '找不到这条审查记录。')
        if ((stored.status === 'starting' || stored.status === 'running') && stored.reviewSessionId) {
          await settleChildReview(stored.reviewSessionId)
          stored = store.getStored(sessionId, targetReviewId) ?? stored
        }

        const chosenSet = input.findingIds ? new Set(input.findingIds) : new Set(stored.findings.map(item => item.id))
        if (input.findingIds) {
          for (const fid of input.findingIds) {
            if (!stored.findings.some(item => item.id === fid)) {
              throw new AppError(400, 'review-finding-invalid', '所选审查意见不存在，请刷新后重试。')
            }
          }
        }

        const rootsRaw = await sessionRoots(sessionId).catch(() => undefined)
        const roots = Array.isArray(rootsRaw) ? rootsRaw : undefined
        const staleKeys = new Set<string>()
        if (roots?.length && stored.reviewHashes) {
          for (const [key, recordedHash] of Object.entries(stored.reviewHashes)) {
            const sep = key.indexOf('\n')
            if (sep < 0) continue
            const currentHash = await hashSessionFile(roots, key.slice(0, sep), key.slice(sep + 1))
            if (currentHash !== recordedHash) staleKeys.add(key)
          }
        }

        const selected: SessionReviewFinding[] = stored.findings
          .filter(item => chosenSet.has(item.id))
          .map(item => {
            const key = item.path ? `${item.root ?? 'default'}\n${item.path}` : undefined
            return key && staleKeys.has(key) ? { ...item, stale: true as const } : item
          })
        const skipped = stored.findings.filter(item => !chosenSet.has(item.id))

        if (selected.length === 0 && !input.note?.trim()) {
          throw new AppError(
            stored.findings.length === 0 ? 409 : 400,
            stored.findings.length === 0 ? 'review-no-findings' : 'review-apply-empty',
            stored.findings.length === 0 ? '这次审查没有待处理的意见。' : '请至少勾选一条要处理的审查意见，或填写补充说明。',
          )
        }

        const payloadHash = sha256Hex(canonicalJson(input))
        const begun = await store.beginApply({
          sourceSessionId: sessionId,
          reviewId: targetReviewId,
          deviceId: caller.device.id,
          requestId: input.requestId,
          payloadHash,
          findingIds: selected.map(item => item.id),
          skippedIds: skipped.map(item => item.id),
        })

        const dataScope = devices.get(caller.device.id)?.dataScope
        if ('alreadySettled' in begun) {
          json(res, {
            review: projectSessionReview(begun.alreadySettled, dataScope, staleKeys),
            ...(begun.messageId ? { messageId: begun.messageId } : {}),
            ...(begun.queueId ? { queueId: begun.queueId } : {}),
          })
          return true
        }

        // Retry of an earlier attempt whose message already reached the session before the response completed.
        const priorMessageId = await messageForRequest(sessionId, begun.promptRequestId)
        if (priorMessageId) {
          const settled =
            (await store.settleApply({
              sourceSessionId: sessionId,
              reviewId: targetReviewId,
              deviceId: caller.device.id,
              requestId: input.requestId,
              messageId: priorMessageId,
            })) ?? begun.review
          deps.notifyChanged(sessionId)
          json(res, { review: projectSessionReview(settled, dataScope, staleKeys), messageId: priorMessageId })
          return true
        }

        const prompt = buildReviewApplyPrompt({
          reviewerName: stored.reviewer.name,
          ...(stored.reviewer.sameHarness ? { sameHarness: true } : {}),
          selected,
          skippedCount: skipped.length,
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        })

        const seq = await audited({
          action: 'session.review.applied',
          actor: actorOf(caller),
          target: targetReviewId,
          stepup: 'none',
          detail: {
            reviewId: targetReviewId,
            sourceSessionId: sessionId,
            findings: selected.length,
            skipped: skipped.length,
            queued: input.queue === true,
            promptHash: sha256Hex(prompt),
          },
        })

        let sent: { queueId?: string }
        try {
          sent = await deps.sendApply(caller, sessionId, {
            requestId: begun.promptRequestId,
            prompt,
            ...(input.queue ? { queue: true as const } : {}),
          })
        } catch (cause) {
          if (refusedBeforeAccepting(cause) && !deps.promptHeld(sessionId, begun.promptRequestId)) {
            await store.rollbackOpenApply(sessionId, targetReviewId, caller.device.id, input.requestId)
            deps.auditFailed(seq, caller)
          }
          throw cause
        }

        const messageId = sent.queueId ? undefined : await messageForRequest(sessionId, begun.promptRequestId)
        const settled =
          (await store.settleApply({
            sourceSessionId: sessionId,
            reviewId: targetReviewId,
            deviceId: caller.device.id,
            requestId: input.requestId,
            ...(messageId ? { messageId } : {}),
            ...(sent.queueId ? { queueId: sent.queueId } : {}),
          })) ?? begun.review
        deps.notifyChanged(sessionId)
        json(res, {
          review: projectSessionReview(settled, dataScope, staleKeys),
          ...(messageId ? { messageId } : {}),
          ...(sent.queueId ? { queueId: sent.queueId } : {}),
        })
        return true
      }

      return false
    },
  }
}
