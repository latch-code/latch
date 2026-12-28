import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { returnLimit, validReason } from './patchNotes.ts'
import { ClipboardCheck, RotateCcw, ShieldCheck } from 'lucide-react'
import { Button, InlineNotice, StatusWord } from '@latch-code/ui'
import {
  looksSecret,
  readsProjectFiles,
  type ProjectProof,
  type ProjectProofAnswer,
  type ProjectProofCheck,
  type ProjectProofRecord,
  type SessionReview,
  type TaskSummary,
  type WorkItemSummary,
} from '@latch-code/protocol'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { projectTimeStamp } from '../agents/projectWork.ts'
import { ReviewedAction } from '../agents/collaboration/ReviewedAction.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { listReviewerOptions } from '../conversation/sessionReviewModel.ts'
import type { ShellState } from './useShellLayout.tsx'
import '../styles/lazy/project-proof.css'

const COPY = defineCopy(
  {
    heading: '交付验收',
    decisionMatched: '交回轮次包含当前决定',
    decisionInherited: (versions: string) => '本次返工沿用退回版本 ' + versions + ' 的决定',
    settled: '执行会话已交回完整答复',
    recorded: '已记录',
    evidence: '独立证据',
    history: '历史证据与验收回执',
    accepted: '已验收',
    expired: '已退回 · 证据过期',
    decision: '本期没有生效的决定。请先在项目中关联新的决定。',
    delivery: '从决定详情将带编号的决定加入各执行会话。检查后发送，等新一轮交回。',
    revision: '请把退回意见和带编号的决定发给执行者，等新一轮交回后再补证。',
    loading: '正在核对交回版本…',
    stale: '证据已变化，请重新核对。',
    retry: '重新核对',
    open: '查看验收',
    refresh: '刷新',
    version: (v: number) => '补丁 R' + formatNumber(v),
    count: (n: number, t: number) => '证据 ' + formatNumber(n) + ' / ' + formatNumber(t),
    needed: '待补证',
    failed: '证据不足',
    running: '核查中',
    verified: '已补证',
    changed: '文件已变化',
    collect: '请同事补证',
    confirm: '确认独立核查',
    checking: '已发起核查，结果交回后还需你确认。',
    reviewer: '选择与执行者不同的核查人',
    scope: '会把当前轮次的要求、回复和变更交给所选核查人，只请求核实证据。不会自动验收。',
    none: '没有可用的独立核查人。请先添加另一位同事或启用其他执行器。',
    verify: '请核对原会话与核查意见。核查人须明确说明验证依据，缺少依据或文件已变化时需重新补证。',
    rework: '退回修改',
    reason: '退回意见',
    hint: '说明需要修正的内容和应补的证据。退回只归档当前版本，不会自动发送消息。',
    notesPending: '请处理当前批注，再退回修改或验收。',
    back: '放弃编辑并返回核对',
    reasonLimit: '退回意见超过 600 字，请精简后再确认。',
    hidden: '请移除不可见控制字符。',
    secret: '意见中可能含有凭据，请先删除。',
    returned: '已退回，旧证据不再计入验收。请回原会话继续修改。',
    saved: '验收只结束任务，保留当前决定与证据快照。不会提交、推送或合并。',
    origin: '核查来源',
    run: '执行会话',
    goal: '验收目标',
    proof: '证据编号',
    confirmReturn: '确认退回',
  },
  {
    heading: 'Delivery review',
    decisionMatched: 'Source turns include the current decision',
    decisionInherited: (versions: string) => 'Rework keeps the decision from returned ' + versions,
    settled: 'Source replies are complete',
    recorded: 'Recorded',
    evidence: 'Independent evidence',
    history: 'Evidence history and receipts',
    accepted: 'Accepted',
    expired: 'Returned · Evidence expired',
    decision: 'No active decision for this milestone. Link a new decision first.',
    delivery: 'From decision details, add the numbered decision to each session. Send it and wait for delivery.',
    revision: 'The previous evidence is archived. Send the reason and numbered decision to the maker and wait for a new turn.',
    loading: 'Checking the delivery…',
    stale: 'The evidence changed. Review it again.',
    retry: 'Check again',
    open: 'Review delivery',
    refresh: 'Refresh',
    version: (v: number) => 'Patch R' + formatNumber(v),
    count: (n: number, t: number) => formatNumber(n) + ' / ' + formatNumber(t) + ' evidence checks',
    needed: 'Missing',
    failed: 'Insufficient evidence',
    running: 'Checking',
    verified: 'Verified',
    changed: 'Files changed',
    collect: 'Request evidence',
    confirm: 'Start independent review',
    checking: 'Review started. You still decide whether to accept the result.',
    reviewer: 'Select an independent reviewer',
    scope: 'The selected reviewer receives this turn’s request, reply and changes to verify the evidence. Acceptance remains manual.',
    none: 'No independent reviewer is available. Add another agent or enable a different harness first.',
    verify: 'Check the source and review. Request a fresh check when supporting evidence is missing or files have changed.',
    rework: 'Return for changes',
    reason: 'Reason for return',
    hint: 'Describe the change and evidence you need. Returning archives this version without sending a message.',
    secret: 'Remove possible credentials from the reason before continuing.',
    notesPending: 'Finish reviewing the notes before returning or accepting this work.',
    back: 'Discard edits and return to review',
    reasonLimit: 'Shorten the reason to 600 characters or fewer.',
    hidden: 'Remove hidden control characters.',
    returned: 'Returned. Prior evidence no longer counts. Continue in the source session.',
    saved: 'Acceptance closes the task and records a snapshot of its decision and evidence. No commit, push or merge.',
    origin: 'Source',
    run: 'Source session',
    goal: 'Delivery goal',
    proof: 'Evidence ID',
    confirmReturn: 'Confirm return',
  },
)

interface ProofProps {
  shell: ShellState
  projectId: string | undefined
  item: WorkItemSummary
  tasks: TaskSummary[]
}

export function useProjectProof({ shell, item, tasks, projectId }: ProofProps) {
  const api = useApi()
  const [attempt, retry] = useState(0)
  const [state, set] = useState<{ key: string; proof?: ProjectProof; error?: string }>()
  const enabled =
    !!projectId
    && projectId !== 'default'
    && shell.catalog?.features?.projectProofs
    && shell.access.scopes.has('view')
    && readsProjectFiles(shell.snapshot.device.dataScope)
  const online = shell.connection === 'connected'
  const coordinator = shell.snapshot.projectCoordinators?.find(row => row.projectId === projectId)
  const key =
    enabled && online
      ? JSON.stringify([
          snapshotAuthority(shell.snapshot),
          projectId,
          item.id,
          item.revision,
          coordinator?.ledgerRevision,
          coordinator?.milestone,
          coordinator?.revision,
          tasks.map(t => [t.id, t.runId, t.status === 'idle' ? t.updatedAt : undefined, t.runOutcome, t.status]),
          shell.snapshot.sessionReviews?.filter(row => item.sessionIds.includes(row.sourceSessionId)).map(row => [row.id, row.revision]),
          attempt,
        ])
      : undefined
  useEffect(() => {
    if (!key || !projectId) {
      set(undefined)
      return
    }
    const controller = new AbortController()
    void api<ProjectProofAnswer>('work/items/' + encodeURIComponent(item.id) + '/proof?projectId=' + encodeURIComponent(projectId), {
      signal: controller.signal,
    })
      .then(answer => {
        if (controller.signal.aborted) return
        set(answer.itemId === item.id && answer.revision === item.revision ? { key, proof: answer.proof } : { key, error: COPY.stale })
      })
      .catch(error => {
        if (!controller.signal.aborted) set({ key, error: errorMessage(error) })
      })
    return () => controller.abort()
  }, [api, key, projectId, item.id, item.revision])
  const result = key && state?.key === key ? state : undefined
  const proof = result?.proof
  const loading = !!key && !result
  const ready =
    !enabled
    || (!!result
      && !result.error
      && (!proof || (!!proof.batch && !!proof.token && proof.batch.criteria.length >= 3 && proof.batch.criteria.every(c => c.verified))))
  return { proof, ready, loading, error: result?.error, refresh: () => retry(n => n + 1) }
}

function ProofHistory({ history }: { history: ProjectProofRecord[] }) {
  if (!history.length) return null
  return (
    <details className="pj-proof-history">
      <summary>
        {COPY.history} · {formatNumber(history.length)}
      </summary>
      {history
        .slice()
        .reverse()
        .map(({ batch, at, reason }) => (
          <div key={batch.version}>
            <strong>
              {COPY.version(batch.version)} · {reason ? COPY.expired : COPY.accepted}
            </strong>
            <small>{projectTimeStamp(Date.parse(at))}</small>
            <p>
              {batch.decision.id} · <VisibleText text={batch.decision.choice} />
            </p>
            {batch.decision.goal && (
              <p>
                {COPY.goal} · <VisibleText text={batch.decision.goal} />
              </p>
            )}
            {reason && (
              <p>
                {COPY.reason} · <VisibleText text={reason} />
              </p>
            )}
            {batch.sources.map(s => (
              <small key={s.sessionId}>
                {COPY.origin} · <VisibleText text={s.sessionId} />{' '}
                {s.review && (
                  <>
                    {' '}
                    · <VisibleText text={s.review.reviewerId} />
                  </>
                )}
              </small>
            ))}
            <small>
              {COPY.proof} · {batch.patchHash.slice(0, 12)}
            </small>
          </div>
        ))}
    </details>
  )
}

export function ProjectProofSummary(props: ProofProps & { review: (id: string) => void }) {
  const { proof, error, refresh, loading } = useProjectProof(props)
  const { item, tasks, shell } = props
  if (error)
    return (
      <InlineNotice tone="warn">
        {error}{' '}
        <Button size="xs" variant="ghost" onClick={refresh}>
          {COPY.retry}
        </Button>
      </InlineNotice>
    )
  if (!proof)
    return loading ? (
      <p className="collab-detail" role="status">
        {COPY.loading}
      </p>
    ) : null
  const canOpen =
    !item.closedAt
    && shell.access.scopes.has('run')
    && tasks.length > 0
    && item.sessionIds.length === tasks.length
    && tasks.every(t => t.status === 'idle' && t.runOutcome === 'completed' && !t.archived && !t.permissionDrift)
  return (
    <section className="pj-proof">
      <div className="pj-proof-line">
        <ClipboardCheck size={15} aria-hidden />
        <strong>
          {COPY.heading} · {COPY.version(proof.version)}
        </strong>
        {canOpen && (
          <Button variant="ghost" size="xs" onClick={() => props.review(item.id)}>
            {COPY.open}
          </Button>
        )}
      </div>
      {proof.waitingFor && <p className="collab-detail">{COPY[proof.waitingFor]}</p>}
      {proof.batch && <p>{COPY.count(proof.batch.criteria.filter(c => c.verified).length, proof.batch.criteria.length)}</p>}
      <ProofHistory history={proof.history} />
    </section>
  )
}

export function RequestProof({
  shell,
  itemId,
  current,
  task,
  check,
  close,
}: {
  shell: ShellState
  itemId: string
  current: boolean
  task: TaskSummary
  check: ProjectProofCheck
  close: () => void
}) {
  const api = useApi()
  const options = useMemo(
    () =>
      listReviewerOptions(shell.snapshot, shell.catalog, task).filter(opt =>
        opt.kind === 'agent' ? opt.id !== task.agent?.customAgentId : opt.harnessId !== task.harnessId,
      ),
    [shell.snapshot, shell.catalog, task],
  )
  const [key, pick] = useState<string>()
  const choice = options.find(opt => opt.key === key)
  return (
    <ReviewedAction
      shell={shell}
      receipt={{ kind: 'proofReview', itemId }}
      title={COPY.collect}
      action={COPY.confirm}
      close={close}
      valid={!!choice && current}
      note={COPY.scope}
      heldSummary={
        <strong>
          <VisibleText text={task.title} />
        </strong>
      }
      submit={async requestId => {
        if (!choice) return undefined
        const answer = await api<{ review: SessionReview }>('tasks/' + encodeURIComponent(task.id) + '/reviews', {
          method: 'POST',
          body: { requestId, scope: 'turn', turnMessageId: check.turnMessageId, focus: check.focus, reviewer: choice.request },
        })
        return answer?.review?.sourceSessionId === task.id && answer.review.turnMessageId === check.turnMessageId ? answer : undefined
      }}
      done={() => {
        close()
        shell.setToast({ text: COPY.checking, tone: 'ok' })
      }}>
      <strong>
        <VisibleText text={task.title} />
      </strong>
      {!current && <InlineNotice tone="warn">{COPY.stale}</InlineNotice>}
      <div className="pj-proof" role="radiogroup" aria-label={COPY.reviewer}>
        <strong>{COPY.reviewer}</strong>
        {options.length ? (
          options.map(option => (
            <label key={option.key} className="pj-proof-line pj-proof-choice">
              <input
                className="ui-radio"
                name="proof-reviewer"
                type="radio"
                checked={choice === option}
                onChange={() => pick(option.key)}
              />
              <VisibleText text={option.name} />
              {option.subtitle && (
                <small>
                  <VisibleText text={option.subtitle} />
                </small>
              )}
            </label>
          ))
        ) : (
          <InlineNotice tone="warn">{COPY.none}</InlineNotice>
        )}
      </div>
    </ReviewedAction>
  )
}

export function ProofPanel({
  annotations,
  editing,
  proof,
  tasks,
  ask,
  returnForChanges,
  refresh,
}: {
  annotations: ReactNode
  editing: boolean
  proof: ProjectProof
  tasks: TaskSummary[]
  ask: (check: ProjectProofCheck) => void
  returnForChanges: () => void
  refresh: () => void
}) {
  const inherited = [...new Set(proof.batch?.sources.flatMap(source => (source.inheritedFrom ? ['R' + source.inheritedFrom] : [])))].join(
    ', ',
  )
  return (
    <section className="pj-proof">
      <div className="pj-proof-line">
        <ShieldCheck size={16} aria-hidden />
        <strong>
          {COPY.version(proof.version)} · {COPY.evidence}
        </strong>
        <Button size="xs" variant="ghost" onClick={refresh} disabled={editing}>
          {COPY.refresh}
        </Button>
      </div>
      {proof.decision && (
        <p>
          <VisibleText text={'[' + proof.decision.id + '] ' + proof.decision.choice} />
        </p>
      )}
      {proof.waitingFor ? (
        <InlineNotice tone="warn">{COPY[proof.waitingFor]}</InlineNotice>
      ) : (
        <p className="collab-detail">{COPY.verify}</p>
      )}
      {proof.batch?.criteria
        .filter(c => c.kind !== 'review')
        .map(c => (
          <div key={c.id} className="pj-proof-line">
            <small>{c.id}</small>
            <strong>{c.kind === 'decision' ? (inherited ? COPY.decisionInherited(inherited) : COPY.decisionMatched) : COPY.settled}</strong>
            <StatusWord tone="done">{COPY.recorded}</StatusWord>
          </div>
        ))}
      {proof.checks.map((check, i) => {
        const task = tasks.find(t => t.id === check.sessionId)
        return (
          <div key={check.sessionId} className="pj-proof-check">
            <div className="pj-proof-line">
              <small>{proof.batch?.criteria[i + 2]?.id}</small>
              <strong>
                <VisibleText text={task?.title || COPY.run} />
              </strong>
              <StatusWord tone={check.status === 'verified' ? 'done' : 'waiting'}>
                {check.status === 'stale' ? COPY.changed : COPY[check.status]}
              </StatusWord>
            </div>
            {check.reviewer && (
              <small>
                <VisibleText text={check.reviewer} />
              </small>
            )}
            {check.verdict && (
              <blockquote className="collab-quote">
                <VisibleText text={check.verdict} />
              </blockquote>
            )}
            {task && check.status !== 'verified' && check.status !== 'running' && (
              <Button size="sm" onClick={() => ask(check)} disabled={editing}>
                {COPY.collect}
              </Button>
            )}
          </div>
        )
      })}
      {annotations}
      {proof.batch && (
        <div>
          <Button size="sm" variant="ghost" icon={RotateCcw} disabled={editing} onClick={returnForChanges}>
            {COPY.rework}
          </Button>
        </div>
      )}
      <ProofHistory history={proof.history} />
    </section>
  )
}
export function ProofReturn({ reason, edit, back }: { reason: string; edit: (text: string) => void; back: () => void }) {
  return (
    <section className="pj-proof">
      <strong>{COPY.reason}</strong>
      <p className="collab-detail">{COPY.hint}</p>
      <textarea autoFocus rows={5} aria-label={COPY.reason} value={reason} onChange={e => edit(e.target.value)} />
      <div className="pj-proof-line">
        <Button size="sm" onClick={back}>
          {COPY.back}
        </Button>
        <small>
          {reason.length} / {returnLimit}
        </small>
      </div>
      {reason.trim() && !validReason(reason) && (
        <InlineNotice tone="warn">
          {reason.length > returnLimit ? COPY.reasonLimit : looksSecret(reason) ? COPY.secret : COPY.hidden}
        </InlineNotice>
      )}
    </section>
  )
}
export { COPY as PROOF_COPY }
