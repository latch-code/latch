import { useId, useLayoutEffect, useRef, useState } from 'react'
import { waitKindOf, type AppSnapshot, type TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, ChevronDownGlyph, ShieldAlertGlyph, WaitingGlyph, Icon } from '@latch-code/ui'
import { toolHeading } from '../conversation.ts'
import { APPROVAL_COPY } from '../core/securityCopy.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useWorkbenchSession } from '../shell/useWorkbenchEvidence.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { ownerName, topicOwner } from './chat.ts'
import { listedAgents, readsAgents } from './model.ts'
import { agentIndex } from './agentIndex.ts'
import { teamDecisions } from './workbench.ts'

const COPY = defineCopy(
  {
    member: (owner: string, name: string) => `${owner} 的团队 · ${name}`,
    from: (name: string) => `${name}派出的代码会话`,
    code: '代码会话',
    waiting: (count: number) => `${formatNumber(count)} 个任务等你处理`,
    approvals: (count: number) => `待审批 ${formatNumber(count)}`,
    questions: (count: number) => `待回答 ${formatNumber(count)}`,
    other: (count: number) => `待查看 ${formatNumber(count)}`,
    show: '逐项查看',
    showOne: '查看任务',
    hide: '收起',
    approval: '查看原请求',
    review: '待审批',
    plan: '继续执行这份计划吗？',
    answer: '待回答',
    fold: '收起待处理请求',
    last: '上次状态',
    question: '查看问题',
    failure: '执行失败',
    failed: '查看原因',
    outcome: '结果未知',
    unsupported: '请求未识别',
    silent: '暂无进展',
    waitingAnswer: '等待你补充信息',
    previewUnavailable: '暂时读不到问题',
    moreRequests: (count: number) => `另有 ${formatNumber(count)} 项审批`,
    unknown: '核对结果',
    open: '查看任务',
  },
  {
    member: (owner: string, name: string) => `${owner}’s team · ${name}`,
    from: (name: string) => `Code task delegated by ${name}`,
    code: 'Code task',
    waiting: (count: number) => plural(count, { one: '{n} task needs you', other: '{n} tasks need you' }),
    approvals: (count: number) => plural(count, { one: '{n} needs approval', other: '{n} need approval' }),
    questions: (count: number) => plural(count, { one: '{n} needs an answer', other: '{n} need answers' }),
    other: (count: number) => `${formatNumber(count)} to review`,
    show: 'Review tasks',
    showOne: 'View task',
    hide: 'Collapse',
    approval: 'View original request',
    review: 'Approval needed',
    plan: 'Proceed with this plan?',
    answer: 'Answer needed',
    fold: 'Collapse pending request',
    last: 'Last known',
    question: 'View question',
    failure: 'Failed',
    failed: 'View cause',
    outcome: 'Outcome unknown',
    unsupported: 'Unrecognized request',
    silent: 'No recent activity',
    waitingAnswer: 'Waiting for your input',
    previewUnavailable: 'Question unavailable',
    moreRequests: (count: number) => plural(count, { one: '{n} more approval', other: '{n} more approvals' }),
    unknown: 'Check outcome',
    open: 'View task',
  },
)

type DelegatedTask = { owner: string; target: TaskSummary; member?: string }

/** Only a current, visible handoff may bring a Code session's decision back to its source. */
export function delegatedAttention(
  snapshot: Pick<AppSnapshot, 'device' | 'tasks' | 'handoffs' | 'teams'>,
  stopping: ReadonlySet<string>,
  sourceId?: string,
): Map<string, DelegatedTask> {
  const result = new Map<string, DelegatedTask>()
  if ((!snapshot.handoffs?.length && !snapshot.teams?.length) || !readsAgents(snapshot)) return result
  for (const item of teamDecisions(snapshot, stopping, sourceId)) result.set(item.target.id, item)
  if (!snapshot.handoffs?.length) return result
  const index = agentIndex(snapshot)
  const tasks = index.tasks
  const sourceOwner = sourceId && topicOwner(tasks.get(sourceId))
  if (sourceId && !sourceOwner) return result
  const handoffs = sourceOwner
    ? (index.receipts.get(sourceOwner) ?? []).map(item => item.handoff)
    : snapshot.handoffs.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  for (const handoff of handoffs) {
    if (
      handoff.status !== 'started'
      || !handoff.targetSessionId
      || index.superseded.has(handoff)
      || (sourceId && handoff.sourceSessionId !== sourceId)
    )
      continue
    const owner = topicOwner(tasks.get(handoff.sourceSessionId))
    const target = tasks.get(handoff.targetSessionId)
    if (!owner || !target || target.archived || topicOwner(target) || target.board?.group !== 'attention') continue
    if (stopping.has(target.id) || result.has(target.id)) continue
    result.set(target.id, { owner, target })
  }
  return result
}

type RequestState = Pick<ShellState, 'snapshot' | 'connection' | 'statuses'>

// A folded queue needs only the reason and the destination. Never read a question or format tool inputs to count rows.
function delegatedWait(shell: RequestState, target: TaskSummary) {
  const { snapshot } = shell
  if (shell.connection !== 'connected' || !readsAgents(snapshot) || !snapshot.device.scopes.includes('view'))
    return { kind: 'last' } as const
  const approvals = agentIndex(snapshot).approvals.get(target.id)
  const reason = target.board?.reason
  // The jump targets the first request, but an unsettled decision anywhere in this session takes priority.
  if (approvals?.some(item => shell.statuses.get(item.id)?.uncertain)) return { kind: 'uncertain' } as const
  const settled = target.status !== 'running' && target.status !== 'waiting-approval'
  if (reason === 'unknown' || (settled && target.runEnd?.unknownResultCount)) return { kind: 'unknown' } as const
  const wait = waitKindOf(target, { approval: !!approvals?.length })
  if (approvals?.length || wait === 'approval' || reason === 'approval') return { kind: 'approval', approvals } as const
  if (wait === 'question' || reason === 'question') return { kind: 'question' } as const
  if (reason === 'failed' || target.status === 'failed') return { kind: 'failed' } as const
  if (wait === 'unrecognized' || reason === 'unrecognized') return { kind: 'unrecognized' } as const
  return { kind: reason === 'silent' ? 'silent' : 'other' } as const
}

/** One task per row, even when several tools are waiting or a question and approval share a task. */
export function delegatedSummary(shell: RequestState, items: ReadonlyMap<string, DelegatedTask>) {
  let approvals = 0
  let questions = 0
  for (const { target } of items.values()) {
    const wait = delegatedWait(shell, target)
    if (wait.kind === 'last') return undefined
    if (wait.kind === 'approval' && !wait.approvals?.[0]?.advisory) approvals++
    if (wait.kind === 'question') questions++
  }
  const other = items.size - approvals - questions
  return [approvals && COPY.approvals(approvals), questions && COPY.questions(questions), other && COPY.other(other)]
    .filter(Boolean)
    .join(' · ')
}

// An approval summary is a signpost only. The source session always owns the actual decision and scope check.
export function delegatedPrompt(shell: RequestState & Pick<ShellState, 'gateFor'>, target: TaskSummary) {
  const wait = delegatedWait(shell, target)
  if (wait.kind === 'last') return { action: COPY.open, label: COPY.last }
  if (wait.kind === 'uncertain' || wait.kind === 'unknown')
    return { action: COPY.unknown, label: wait.kind === 'uncertain' ? APPROVAL_COPY.uncertainApproval : COPY.outcome }
  if (wait.kind === 'approval') {
    const { approvals } = wait
    const approval = approvals?.[0]
    if (!approval) return { action: COPY.approval, label: COPY.review }
    const gate = shell.gateFor(approval)
    const label = gate.kind === 'R2' || gate.kind === 'advisory' ? (gate.badge?.label ?? COPY.review) : COPY.review
    // Never copy command arguments or file contents into the cross-session signpost.
    const { input: _input, ...summary } = approval.tool ?? {}
    if (!summary.locations?.length && summary.diffs?.length === 1) summary.locations = [summary.diffs[0].path]
    const text = approval.plan ? COPY.plan : toolHeading(summary, approval.toolName, target.harnessId !== 'standard')
    const more = approvals && approvals.length > 1 ? COPY.moreRequests(approvals.length - 1) : undefined
    const bareTool =
      !approval.plan && !approval.advisory && !summary.diffs?.length && !summary.locations?.length && text === approval.toolName
    return { action: COPY.approval, label, text, danger: gate.kind === 'R2', hint: gate.hint ?? gate.note?.label, more, bareTool }
  }
  if (wait.kind === 'question') return { action: COPY.question, label: COPY.answer, question: true }
  if (wait.kind === 'failed') return { action: COPY.failed, label: COPY.failure, danger: true }
  if (wait.kind === 'unrecognized') return { action: COPY.open, label: COPY.unsupported }
  return { action: COPY.open, label: wait.kind === 'silent' ? COPY.silent : undefined }
}

/** Questions stay out of snapshots. Read only an on-screen question and discard detail on permission or turn changes. */
function QuestionText({ shell, target }: { shell: ShellState; target: TaskSummary }) {
  const { element, detail, error } = useWorkbenchSession<HTMLSpanElement>(target, snapshotAuthority(shell.snapshot), true)
  const question = detail && detail.summary.runId === target.runId ? detail.questions?.[0] : undefined
  return (
    <span ref={element}>
      <VisibleText text={question?.questions[0]?.label || question?.prompt || (error ? COPY.previewUnavailable : COPY.waitingAnswer)} />
    </span>
  )
}

export function DelegatedPrompt({
  shell,
  target,
  prompt = delegatedPrompt(shell, target),
}: {
  shell: ShellState
  target: TaskSummary
  prompt?: ReturnType<typeof delegatedPrompt>
}) {
  return (
    <span className="agent-request-body" data-secure="">
      <span className="agent-request-title">
        {prompt.label && (
          <span className="agent-request-kind" data-danger={prompt.danger ? '' : undefined}>
            {prompt.label}
          </span>
        )}
        {prompt.question ? <QuestionText shell={shell} target={target} /> : <VisibleText text={prompt.text || target.title || COPY.code} />}
      </span>
      {(prompt.hint || prompt.more) && <span className="agent-request-hint">{[prompt.hint, prompt.more].filter(Boolean).join(' · ')}</span>}
    </span>
  )
}

type RequestRow = { task: DelegatedTask; prompt: ReturnType<typeof delegatedPrompt> }

/** Share only the repeated warning for a bare tool name. Parameters, permissions and decisions always belong to each request. */
export function sharedWarning(rows: readonly RequestRow[]) {
  const first = rows[0]?.prompt
  if (rows.length < 2 || !first?.danger || !first.text || first.text.length > 48 || !first.label) return undefined
  for (const { prompt, task } of rows) {
    if (
      !task.target.title
      || task.target.harnessId !== 'standard'
      || !prompt.danger
      || prompt.more
      || prompt.hint
      || prompt.action !== COPY.approval
      || prompt.label !== first.label
      || prompt.text !== first.text
      || !prompt.bareTool
      || task.target.title === first.text
    )
      return undefined
  }
  return { label: first.label, text: first.text }
}

export function DelegatedAttention({
  shell,
  task,
  inQueue = false,
  prompt = delegatedPrompt(shell, task.target),
  shared,
}: {
  shell: ShellState
  task: DelegatedTask
  inQueue?: boolean
  prompt?: ReturnType<typeof delegatedPrompt>
  shared?: string | undefined
}) {
  const { owner, target, member } = task
  const title = (prompt.text || prompt.question) && target.title !== prompt.text ? target.title : undefined
  // In a single chat, repeating the same owner's name hides the title that distinguishes two otherwise identical requests.
  const heading = inQueue && title
  const name = ownerName(listedAgents(shell.snapshot), owner)
  const detail = <DelegatedPrompt shell={shell} target={target} prompt={prompt} />
  return (
    <Button
      variant="ghost"
      className="agents-home-schedule-row agent-request-row"
      data-titled={heading ? '' : undefined}
      aria-describedby={shared}
      data-delegated-session={target.id}
      data-agent-session={target.id}
      onClick={event => shell.openAgentSession(target.id, event.currentTarget, 'request')}>
      {heading ? (
        <>
          <span className="agent-request-task" data-secure="">
            <VisibleText text={heading} />
            {member && (
              <span>
                {' '}
                · <VisibleText text={member} />
              </span>
            )}
          </span>
          {!shared && <span className="agent-request-operation">{detail}</span>}
        </>
      ) : (
        <>
          <span className="work-overview-row-title">{detail}</span>
          <span className="work-overview-row-context" data-secure="">
            <span>
              <VisibleText text={member ? COPY.member(name, member) : COPY.from(name)} />
            </span>
            {title && (
              <span>
                <VisibleText text={`· ${title}`} />
              </span>
            )}
          </span>
        </>
      )}
      <span className="agents-home-link">
        {prompt.action}
        <Icon icon={ChevronRightGlyph} size={14} />
      </span>
    </Button>
  )
}

/** A single decision is immediately reachable. A busy chat keeps room for its messages and composer. */
export function DelegatedRequests({ shell, items }: { shell: ShellState; items: ReadonlyMap<string, DelegatedTask> }) {
  const panel = useId()
  const toggle = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const focused = useRef<HTMLElement | null>(null)
  const edge = useRef<'first' | 'last' | undefined>(undefined)
  const multiple = items.size > 1
  const summary = multiple ? delegatedSummary(shell, items) : undefined
  const only = multiple ? undefined : items.values().next().value?.target
  // A manually hidden request must not hide the next turn's request, or one from another session.
  const singleKey =
    only
    && JSON.stringify([
      only.id,
      only.runId,
      only.board?.reason,
      agentIndex(shell.snapshot)
        .approvals.get(only.id)
        ?.map(item => item.id) ?? only.updatedAt,
    ])
  const [closed, setClosed] = useState<string>()
  const [open, setOpen] = useState(() => !!shell.restoringDelegatedSession && items.has(shell.restoringDelegatedSession))
  const expanded = multiple ? open : !!singleKey && closed !== singleKey
  const change = (next: boolean) => {
    setOpen(multiple && next)
    setClosed(next ? undefined : singleKey)
  }
  const compact = expanded && !multiple
  const rows = expanded ? Array.from(items.values(), task => ({ task, prompt: delegatedPrompt(shell, task.target) })) : []
  const warning = sharedWarning(rows)
  const warningId = useId()
  useLayoutEffect(() => {
    if (edge.current && expanded) {
      const buttons = list.current?.querySelectorAll<HTMLButtonElement>('[data-delegated-session]')
      buttons?.[edge.current === 'last' ? buttons.length - 1 : 0]?.focus()
      edge.current = undefined
    }
    // A request can disappear on another device. Avoid accidentally directing the next Enter to a different request.
    if (focused.current && !focused.current.isConnected) {
      focused.current = null
      if (document.activeElement === document.body) toggle.current?.focus({ preventScroll: true })
    }
  }, [expanded, items])
  return (
    <div
      className="handoff-status handoff-delegated"
      data-single={compact ? '' : undefined}
      data-multiple={multiple ? '' : undefined}
      data-shared-warning={warning ? '' : undefined}
      data-own-escape={expanded ? '' : undefined}
      onKeyDown={event => {
        if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
        if (expanded && event.key === 'Escape') {
          event.stopPropagation()
          event.preventDefault()
          change(false)
          toggle.current?.focus({ preventScroll: true })
          return
        }
        const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp'
        if (!multiple || !(arrow || (expanded && (event.key === 'Home' || event.key === 'End')))) return
        event.preventDefault()
        event.stopPropagation()
        if (!expanded) {
          edge.current = event.key === 'ArrowUp' ? 'last' : 'first'
          change(true)
          return
        }
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-delegated-session]')]
        const index = buttons.findIndex(button => button === document.activeElement)
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? buttons.length - 1
              : event.key === 'ArrowDown'
                ? (index + 1) % buttons.length
                : index <= 0
                  ? buttons.length - 1
                  : index - 1
        buttons[next]?.focus()
      }}>
      <Button
        variant="ghost"
        ref={toggle}
        className="agent-request-summary"
        aria-label={compact ? COPY.fold : undefined}
        aria-expanded={expanded}
        aria-controls={panel}
        aria-keyshortcuts={
          multiple ? (expanded ? 'ArrowUp ArrowDown Home End Escape' : 'ArrowUp ArrowDown') : expanded ? 'Escape' : undefined
        }
        data-delegated-tasks={expanded ? undefined : [...items.keys()].join(' ')}
        onClick={() => change(!expanded)}>
        {compact ? (
          <Icon icon={ChevronDownGlyph} size={16} />
        ) : (
          <>
            <Icon icon={WaitingGlyph} size={16} />
            <span className="agent-request-counts">
              {summary && <span className="sr-only">{COPY.waiting(items.size)} </span>}
              {summary || COPY.waiting(items.size)}
            </span>
            {warning && (
              <span id={warningId} className="agent-shared-warning" data-secure="">
                <span className="agent-request-kind" data-danger="">
                  <Icon icon={ShieldAlertGlyph} size={14} /> {warning.label}
                </span>
                <VisibleText text={warning.text} />
              </span>
            )}
            <span className="agents-home-link">
              {expanded ? COPY.hide : multiple ? COPY.show : COPY.showOne}
              <Icon icon={expanded ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
            </span>
          </>
        )}
      </Button>
      <div
        id={panel}
        ref={list}
        className="agent-request-items"
        hidden={!expanded}
        onFocus={event => {
          focused.current = event.target
        }}
        onBlur={event => {
          const previous = event.target
          // Removal may fire blur while React still commits the new list. Let the layout effect recover focus first.
          queueMicrotask(() => {
            if (focused.current === previous) focused.current = null
          })
        }}>
        {rows.map(({ task, prompt }) => (
          <DelegatedAttention
            key={task.target.id}
            task={task}
            shell={shell}
            inQueue={multiple}
            prompt={prompt}
            shared={warning ? warningId : undefined}
          />
        ))}
      </div>
    </div>
  )
}
