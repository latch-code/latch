import { useId, useRef, useState } from 'react'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, ChevronDownGlyph, WaitingGlyph, Icon } from '@latch-code/ui'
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
    show: '查看任务',
    hide: '收起',
    approval: '查看原请求',
    question: '查看问题',
    failed: '查看失败',
    unknown: '核对结果',
    open: '查看任务',
  },
  {
    member: (owner: string, name: string) => `${owner}’s team · ${name}`,
    from: (name: string) => `Code task delegated by ${name}`,
    code: 'Code task',
    waiting: (count: number) => plural(count, { one: '{n} task needs you', other: '{n} tasks need you' }),
    show: 'View tasks',
    hide: 'Collapse',
    approval: 'View original request',
    question: 'View question',
    failed: 'View failure',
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

export function DelegatedAttention({ shell, task }: { shell: ShellState; task: DelegatedTask }) {
  const { owner, target, member } = task
  const name = ownerName(listedAgents(shell.snapshot), owner)
  const approval = shell.snapshot.approvals.find(item => item.sessionId === target.id)
  const reason = target.board?.reason
  const action = approval
    ? COPY.approval
    : reason === 'question'
      ? COPY.question
      : reason === 'failed'
        ? COPY.failed
        : reason === 'unknown'
          ? COPY.unknown
          : COPY.open
  return (
    <Button
      variant="ghost"
      className="agents-home-schedule-row"
      data-delegated-session={target.id}
      data-agent-session={target.id}
      onClick={event => shell.openAgentSession(target.id, event.currentTarget)}>
      <span className="agents-home-schedule-text">
        <span className="work-overview-row-title">
          <VisibleText text={target.title || COPY.code} />
        </span>
        <span className="work-overview-row-context">
          <VisibleText text={member ? COPY.member(name, member) : COPY.from(name)} />
        </span>
      </span>
      <span className="agents-home-link">
        {action}
        <Icon icon={ChevronRightGlyph} size={14} />
      </span>
    </Button>
  )
}

/** A single decision is immediately reachable. A busy chat keeps room for its messages and composer. */
export function DelegatedRequests({ shell, items }: { shell: ShellState; items: ReadonlyMap<string, DelegatedTask> }) {
  const panel = useId()
  const toggle = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(() => !!shell.restoringDelegatedSession && items.has(shell.restoringDelegatedSession))
  const multiple = items.size > 1
  const expanded = !multiple || open
  return (
    <div
      className="handoff-status handoff-delegated"
      onKeyDown={event => {
        if (event.key !== 'Escape' || !multiple || !open) return
        event.stopPropagation()
        event.preventDefault()
        setOpen(false)
        toggle.current?.focus()
      }}>
      {multiple && (
        <Button
          variant="ghost"
          ref={toggle}
          className="agent-request-summary"
          aria-expanded={open}
          aria-controls={panel}
          data-delegated-tasks={open ? undefined : [...items.keys()].join(' ')}
          onClick={() => setOpen(!open)}>
          <Icon icon={WaitingGlyph} size={16} />
          <span>{COPY.waiting(items.size)}</span>
          <span className="agents-home-link">
            {open ? COPY.hide : COPY.show}
            <Icon icon={open ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
          </span>
        </Button>
      )}
      <div id={panel} hidden={!expanded}>
        {expanded && [...items.values()].map(task => <DelegatedAttention key={task.target.id} task={task} shell={shell} />)}
      </div>
    </div>
  )
}
