import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { Button, InlineNotice, StatusWord } from '@latch-code/ui'
import {
  readsProjectFiles,
  type ProjectProofCheck,
  reviewedReply,
  TASK_HISTORY_QUERY,
  TASK_HISTORY_TAIL,
  type TaskSummary,
  type TaskDetail,
  type WorkItemAnswer,
  type WorkItemSummary,
  type WorkItemReviewInput,
  type WorkItemReviewReceipt,
} from '@latch-code/protocol'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { projectTimeStamp } from '../agents/projectWork.ts'
import { ReviewedAction } from '../agents/collaboration/ReviewedAction.tsx'
import { ShareToRoom } from '../agents/collaboration/ShareToRoom.tsx'
import { sourceByline } from '../agents/collaboration/sourcePresentation.ts'
import { PROOF_COPY, ProofPanel, ProofReturn, RequestProof, useProjectProof } from './ProjectProof.tsx'
import { ProjectAnnotations } from './ProjectAnnotations.tsx'
import { noteSummary, updateNote, validReason, type PatchNote } from './patchNotes.ts'
import { ReviewChecklist, reviewChecklist } from './ReviewChecklist.tsx'
import { reviewResult, ReviewResultRow, type ReviewResult } from './ReviewResult.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  {
    goal: '任务要求',
    settling: '回复已完成，正在核对这一轮的文件改动…',
    settlingLater: '仍在核对这一轮的文件改动。你可以稍后重新核对。',
    summary: '核对本轮结果',
    mark: '确认完成',
    opening: '正在核对任务与各会话的最后一轮…',
    scope: '请对照任务要求，逐条核实答复、实际改动与检查记录。验收只结束设置为「待办完成时」的跟进。',
    readAll: (n: number, total: number) => '已核对 ' + formatNumber(n) + ' / ' + formatNumber(total) + ' 条结果',
    go: (n: number) => '核对第 ' + formatNumber(n) + ' 条',
    blocked: (n: number) => '查看第 ' + formatNumber(n) + ' 条的阻塞原因',
    onlyTask: '只完成待办，不会提交、推送或合并代码',
    refresh: '重新核对',
    stale: '任务或会话已有更新。请关闭后重新核对新的一轮。',
    missing: '这轮没有可核对的已完成答复，请回原会话检查。',
    review: '查看结果并验收',
    accepted: '已确认完成',
    done: '已验收',
    reviewed: (n: string) => '已核对 ' + n + ' 条会话',
    more: '还有更新的会话结果。',
    help: '各会话返回完整结果后，可以在这里一起验收。',
  },
  {
    goal: 'Task requirements',
    settling: 'The reply is complete. Checking this turn’s file changes…',
    settlingLater: 'File changes are still being checked. Try again in a moment.',
    summary: 'Review results',
    mark: 'Confirm completion',
    opening: 'Checking the task and latest turn of every session…',
    scope: 'Check each reply, change and test record against the requirements. Only follows set to stop at task completion will end.',
    readAll: (n: number, total: number) => formatNumber(n) + ' / ' + formatNumber(total) + ' results checked',
    go: (n: number) => 'Check result ' + formatNumber(n),
    blocked: (n: number) => 'See what blocks result ' + formatNumber(n),
    onlyTask: 'Only this task will close. No commit, push or merge.',
    refresh: 'Check again',
    stale: 'The task or a session changed. Close and review the latest results.',
    missing: 'No completed reply was available for this turn. Check the source session.',
    review: 'Review results',
    accepted: 'Completion confirmed',
    done: 'Reviewed',
    reviewed: (n: string) => 'Reviewed ' + n + ' sessions',
    more: 'There are newer results.',
    help: 'Review all the results here once every session has finished.',
  },
)

const EMPTY_NOTES: readonly PatchNote[] = []
interface Props {
  shell: ShellState
  item: WorkItemSummary
  tasks: TaskSummary[]
}
function complete(task: TaskSummary) {
  return (
    !task.archived
    && !task.permissionDrift
    && task.status === 'idle'
    && !!task.runId
    && task.runOutcome === 'completed'
    && task.board?.group !== 'attention'
    && !task.pendingQuestions
  )
}

function sameRun(current: TaskSummary, expected: TaskSummary) {
  return (
    current.id === expected.id
    && current.workspaceId === expected.workspaceId
    && current.updatedAt === expected.updatedAt
    && current.runId === expected.runId
    && complete(current)
  )
}

/** Keep the submission and any unknown receipt mounted. Only the read and the person's acknowledgement expire. */
function useReviewResults({ shell, item, tasks }: Props) {
  const api = useApi()
  const notes = shell.snapshot.reviewNotes
  const [frozen, recheck] = useState(() => ({ item, tasks, notes: new Map(notes?.map(row => [row.sessionId, row])) }))
  const online = shell.connection === 'connected'
  const changed =
    item.id !== frozen.item.id
    || tasks.length !== frozen.tasks.length
    || item.revision !== frozen.item.revision
    || item.threadRevision !== frozen.item.threadRevision
    || frozen.tasks.some(
      t =>
        !tasks.some(now => sameRun(now, t)) || frozen.notes.get(t.id)?.revision !== notes?.find(note => note.sessionId === t.id)?.revision,
    )
  // A reconnect must create a new read even when the same task and run are still open.
  const request = useMemo(() => (online && !changed ? { api, frozen } : undefined), [api, frozen, online, changed])
  const [published, publish] = useState<{
    request: NonNullable<typeof request>
    goal: string
    rows?: ReviewResult[]
    working?: true
    error?: string
    checked?: ReadonlySet<string>
  }>()
  useEffect(() => {
    if (!request) return undefined
    const controller = new AbortController()
    let again: ReturnType<typeof setTimeout> | undefined
    let goal = ''
    const fail = (error: string) => publish({ request, error, goal })
    const data: ReviewResult[] = []
    const read = async (attempt = 0) => {
      if (!data.length && !attempt && request.frozen.item.hasPrompt) {
        const { item: current } = await request.api<WorkItemAnswer>('work/items/' + encodeURIComponent(request.frozen.item.id), {
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (
          current.id !== request.frozen.item.id
          || current.revision !== request.frozen.item.revision
          || current.threadRevision !== request.frozen.item.threadRevision
          || !current.prompt
        ) {
          fail(COPY.stale)
          return
        }
        goal = current.prompt
        publish({ request, goal })
      }
      for (const task of request.frozen.tasks.slice(data.length)) {
        const detail = await request.api<TaskDetail>(
          'tasks/' + encodeURIComponent(task.id) + '?' + TASK_HISTORY_QUERY + '=' + TASK_HISTORY_TAIL,
          {
            signal: controller.signal,
          },
        )
        if (controller.signal.aborted) return
        if (!sameRun(detail.summary, task)) {
          fail(COPY.stale)
          return
        }
        const msg = reviewedReply(detail)
        if (!msg) {
          // A settled run may still be publishing its output observations. Never substitute a prior answer.
          const pending = detail.messages.some(m => m.outputsPending || m.state === 'running')
          if (pending && attempt < 8) {
            publish({ request, goal, working: true })
            again = setTimeout(() => {
              void read(attempt + 1).catch(failed)
            }, 350)
          } else fail(pending ? COPY.settlingLater : COPY.missing)
          return
        }
        attempt = 0
        data.push(reviewResult(task, detail, msg.text, request.frozen.notes.get(task.id)))
      }
      publish({ request, goal, rows: data })
    }
    const failed = (cause: unknown) => {
      if (!controller.signal.aborted) fail(errorMessage(cause))
    }
    void read().catch(failed)
    return () => {
      controller.abort()
      clearTimeout(again)
    }
  }, [request])
  return {
    frozen,
    online,
    changed,
    result: published?.request === request ? published : undefined,
    retry: () => recheck(previous => ({ ...previous })),
    mark: (id?: string, value?: boolean) =>
      publish(current => {
        if (!current || current.request !== request) return current
        const checked = new Set(id ? current.checked : undefined)
        if (id && value) checked.add(id)
        else if (id) checked.delete(id)
        return { ...current, checked }
      }),
  }
}

export function TaskReview({
  shell,
  item,
  tasks,
  inspect,
  close,
}: {
  shell: ShellState
  item: WorkItemSummary
  tasks: TaskSummary[]
  inspect: (sessionId: string) => void
  close: () => void
}) {
  const api = useApi()
  const { frozen, online, changed, result: verification, retry, mark } = useReviewResults({ shell, item, tasks })
  const { rows, error, goal, working, checked } = verification ?? {}
  const list = useRef<HTMLDivElement>(null)
  const accepted = !!rows?.length && rows.every(row => checked?.has(row.task.id))
  const [excerpt, share] = useState<{ id: string; text: string }>()
  const projectId = frozen.tasks[0]?.workspaceId
  const evidence = useProjectProof({ shell, item, projectId, tasks })
  const { proof } = evidence
  const batch = proof?.batch
  // The patch hash binds project, task, source turns, decision and revision. Never reuse notes on a replacement delivery.
  const scope = batch && JSON.stringify([snapshotAuthority(shell.snapshot), batch.patchHash])
  const [comments, setComments] = useState<{ scope: string; notes: PatchNote[] }>()
  const [editing, writing] = useState(false)
  const [returnDraft, setReason] = useState<{ scope: string; reason: string }>()
  const notes = scope && comments?.scope === scope ? comments.notes : EMPTY_NOTES
  const change = useCallback(
    (note: PatchNote) => {
      if (!scope) return
      setComments(prev => ({ scope, notes: updateNote(prev?.scope === scope ? prev.notes : [], note) }))
    },
    [scope],
  )
  const returnReason = scope && returnDraft?.scope === scope ? returnDraft.reason : undefined
  const [supplement, ask] = useState<{ check: ProjectProofCheck; task: TaskSummary }>()
  const returning = returnReason !== undefined
  if (supplement)
    return (
      <RequestProof
        shell={shell}
        itemId={frozen.item.id}
        current={!changed && !!proof?.checks.some(c => c.sessionId === supplement.task.id && c.focus === supplement.check.focus)}
        task={supplement.task}
        check={supplement.check}
        close={() => {
          ask(undefined)
          evidence.refresh()
        }}
      />
    )
  if (excerpt && projectId)
    return (
      <ShareToRoom
        shell={shell}
        excerpt={{
          text: excerpt.text,
          projectId,
          sourceStale: changed || !online || !!error || !rows?.some(row => row.task.id === excerpt.id && row.reply === excerpt.text),
        }}
        close={() => share(undefined)}
      />
    )
  const ready = !changed && online && !!rows?.length && !rows.some(row => row.blocked) && !!projectId && !error
  const canAccept = accepted && evidence.ready && !editing && !notes.length
  const checklist = ready && canAccept && !returning ? reviewChecklist(shell.snapshot, frozen.item, rows) : undefined
  const pending = rows?.findIndex(row => (ready ? !checked?.has(row.task.id) : row.blocked)) ?? -1
  const jump = () => {
    const section = list.current?.children.item(pending)
    if (section instanceof HTMLElement) {
      section.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'start', inline: 'nearest' })
    }
  }
  const progress =
    !returning && (editing || notes.length)
      ? PROOF_COPY.notesPending
      : returning
        ? PROOF_COPY.hint
        : ready
          ? accepted
            ? proof
              ? PROOF_COPY.saved
              : COPY.onlyTask
            : COPY.readAll(checked?.size ?? 0, rows.length)
          : undefined
  const save = async (requestId: string) => {
    if (!projectId) return undefined
    const body: WorkItemReviewInput = {
      requestId,
      baseRevision: frozen.item.revision,
      ...(proof?.token ? { proof: { token: proof.token, version: proof.version } } : {}),
      threadRevision: frozen.item.threadRevision ?? 0,
      projectId,
      sources: frozen.tasks.map(task => {
        const notesRevision = frozen.notes.get(task.id)?.revision
        return { sessionId: task.id, runId: task.runId!, updatedAt: task.updatedAt, ...(notesRevision ? { notesRevision } : {}) }
      }),
    }
    const answer = await api<WorkItemReviewReceipt>(
      'work/items/' + encodeURIComponent(frozen.item.id) + (returning ? '/rework' : '/review'),
      {
        method: 'POST',
        body: returning ? { ...body, reason: returnReason.trim() } : body,
      },
    )
    return answer?.itemId === frozen.item.id && answer.requestId === requestId && Number.isFinite(Date.parse(answer.at))
      ? answer
      : undefined
  }
  return (
    <ReviewedAction
      shell={shell}
      title={returning ? PROOF_COPY.rework : COPY.summary}
      size="xl"
      receipt={{ kind: returning ? 'rework' : 'review', itemId: frozen.item.id }}
      valid={ready && (returning ? !!proof?.token && validReason(returnReason) : canAccept)}
      note={
        !returning && pending >= 0 && rows && (rows.length > 2 || !ready) ? (
          <span className="collab-review-progress">
            {progress}
            <button type="button" className="collab-select" onClick={jump}>
              {ready ? COPY.go(pending + 1) : COPY.blocked(pending + 1)}
            </button>
          </span>
        ) : (
          progress
        )
      }
      heldSummary={
        <strong>
          <VisibleText text={frozen.item.title} />
        </strong>
      }
      close={close}
      action={returning ? PROOF_COPY.confirmReturn : COPY.mark}
      submit={save}
      done={() => {
        close()
        shell.setToast({ text: returning ? PROOF_COPY.returned : COPY.accepted, tone: 'ok' })
      }}>
      <div className="collab-block">
        <strong>
          <VisibleText text={frozen.item.title} />
        </strong>
        {online && !changed && goal && (
          <p className="collab-requirement" tabIndex={0} aria-label={COPY.goal}>
            <VisibleText text={goal} />
          </p>
        )}
        <p className="collab-detail">{COPY.scope}</p>
      </div>
      {online
        && !changed
        && (evidence.error ? (
          <InlineNotice tone="warn">
            {evidence.error}
            <Button variant="ghost" size="sm" onClick={evidence.refresh}>
              {PROOF_COPY.retry}
            </Button>
          </InlineNotice>
        ) : evidence.loading ? (
          <p role="status">{PROOF_COPY.loading}</p>
        ) : (
          proof
          && (returning ? (
            <ProofReturn
              reason={returnReason}
              edit={reason => {
                if (scope) setReason({ scope, reason })
              }}
              back={() => setReason(undefined)}
            />
          ) : (
            <ProofPanel
              proof={proof}
              tasks={tasks}
              refresh={evidence.refresh}
              ask={check => {
                const task = tasks.find(t => t.id === check.sessionId)
                if (task) ask({ task, check })
              }}
              annotations={
                scope
                && ready
                && shell.access.scopes.has('run')
                && readsProjectFiles(shell.snapshot.device.dataScope)
                && shell.catalog?.features?.changes && (
                  <ProjectAnnotations key={scope} tasks={frozen.tasks} notes={notes} change={change} writing={writing} />
                )
              }
              editing={editing}
              returnForChanges={() => {
                if (scope)
                  setReason({
                    scope,
                    reason: noteSummary(
                      notes,
                      frozen.tasks.map(t => t.id),
                    ),
                  })
              }}
            />
          ))
        ))}
      {!online ? null : changed ? (
        <InlineNotice tone="warn">{COPY.stale}</InlineNotice>
      ) : error ? (
        <InlineNotice tone="error">
          {error}
          <Button variant="ghost" size="sm" onClick={retry}>
            {COPY.refresh}
          </Button>
        </InlineNotice>
      ) : !rows ? (
        <p role="status">{working ? COPY.settling : COPY.opening}</p>
      ) : returning ? null : (
        <div className="collab-review-results" ref={list}>
          {rows.map((result, index) => (
            <ReviewResultRow
              key={result.task.id}
              number={index + 1}
              checked={checked?.has(result.task.id) ?? false}
              change={ready ? value => mark(result.task.id, value) : undefined}
              result={result}
              byline={sourceByline(shell.catalog, result.task)}
              open={() => {
                close()
                shell.promoteProjectSession(result.task.id, frozen.item.id)
              }}
              inspect={
                shell.catalog?.features?.changes && result.task.mode !== 'chat' && readsProjectFiles(shell.snapshot.device.dataScope)
                  ? () => inspect(result.task.id)
                  : undefined
              }
              discuss={
                shell.catalog?.features?.roomCollaboration && online
                  ? () => {
                      mark()
                      share({ id: result.task.id, text: result.reply })
                    }
                  : undefined
              }
            />
          ))}
        </div>
      )}
      {checklist && <ReviewChecklist text={checklist} />}
    </ReviewedAction>
  )
}

export function ProjectReview({ shell, item, tasks, review, actions }: Props & { review: (id: string) => void; actions?: ReactNode }) {
  const api = useApi()
  const [value, set] = useState<{ key: string; prompt?: string; error?: string }>()
  const [retry, refresh] = useState(0)
  const key = JSON.stringify([snapshotAuthority(shell.snapshot), item.id, item.revision, retry])
  const ready = shell.onStage && shell.connection === 'connected'
  useEffect(() => {
    if (!ready || !item.hasPrompt) return undefined
    const controller = new AbortController()
    void api<WorkItemAnswer>('work/items/' + encodeURIComponent(item.id), { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted)
          set(
            response.item.id === item.id && response.item.revision === item.revision
              ? { key, prompt: response.item.prompt }
              : { key, error: COPY.stale },
          )
      })
      .catch(e => {
        if (!controller.signal.aborted) set({ key, error: errorMessage(e) })
      })
    return () => controller.abort()
  }, [ready, api, key, item.hasPrompt, item.id, item.revision])
  const canReview =
    shell.catalog?.features?.workItemReview
    && shell.access.scopes.has('run')
    && tasks.length > 0
    && tasks.length === item.sessionIds.length
    && tasks.every(complete)
    && !item.closedAt
    && !item.board.postId
  const result = value?.key === key ? value : undefined
  const accepted = item.reviewed
  return (
    <>
      {item.hasPrompt && ready && (
        <section className="collab-block project-requirements">
          <h4>{COPY.goal}</h4>
          {result?.error ? (
            <InlineNotice tone="error">
              {result.error}
              <Button variant="ghost" size="xs" onClick={() => refresh(n => n + 1)}>
                {COPY.refresh}
              </Button>
            </InlineNotice>
          ) : result?.prompt ? (
            <blockquote className="collab-quote" tabIndex={0}>
              <VisibleText text={result.prompt} />
            </blockquote>
          ) : (
            <span role="status">…</span>
          )}
        </section>
      )}
      {accepted ? (
        <>
          <div className="collab-block">
            <div className="collab-line">
              <StatusWord tone="done">{COPY.done}</StatusWord>
              <span>{projectTimeStamp(Date.parse(accepted.at))}</span>
            </div>
            <p className="collab-detail">
              {COPY.reviewed(formatNumber(accepted.count))}{' '}
              {tasks.some(t => Date.parse(t.updatedAt) > Date.parse(accepted.at)) ? COPY.more : ''}
            </p>
          </div>
          {actions && <div className="pj-actions">{actions}</div>}
        </>
      ) : canReview ? (
        <div className="pj-actions">
          {actions}
          <Button
            variant="primary"
            size="sm"
            icon={Check}
            disabled={!ready || (!!item.hasPrompt && !result?.prompt)}
            onClick={() => review(item.id)}>
            {COPY.review}
          </Button>
        </div>
      ) : (
        <>
          {!!tasks.length && !item.closedAt && tasks.length === item.sessionIds.length && <p className="collab-detail">{COPY.help}</p>}
          {actions && <div className="pj-actions">{actions}</div>}
        </>
      )}
    </>
  )
}
