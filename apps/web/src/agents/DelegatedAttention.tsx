import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Icon } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { ownerName, topicOwner } from './chat.ts'
import { readsAgents } from './model.ts'

const COPY = defineCopy(
  {
    from: (name: string) => `${name}派出的代码任务`,
    code: '代码任务',
    approval: '查看原请求',
    question: '查看问题',
    failed: '查看失败',
    unknown: '核对结果',
    open: '查看任务',
  },
  {
    from: (name: string) => `Code task delegated by ${name}`,
    code: 'Code task',
    approval: 'View original request',
    question: 'View question',
    failed: 'View failure',
    unknown: 'Check outcome',
    open: 'View task',
  },
)

type DelegatedTask = { owner: string; target: TaskSummary }

/** Only a current, visible handoff may bring a Code session's decision back to its source. */
export function delegatedAttention(
  snapshot: Pick<AppSnapshot, 'device' | 'tasks' | 'handoffs'>,
  stopping: ReadonlySet<string>,
  sourceId?: string,
): Map<string, DelegatedTask> {
  const result = new Map<string, DelegatedTask>()
  if (!snapshot.handoffs?.length || !readsAgents(snapshot)) return result
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
  for (const handoff of snapshot.handoffs.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))) {
    if (handoff.status !== 'started' || !handoff.targetSessionId || (sourceId && handoff.sourceSessionId !== sourceId)) continue
    const owner = topicOwner(tasks.get(handoff.sourceSessionId))
    const target = tasks.get(handoff.targetSessionId)
    if (!owner || !target || target.archived || topicOwner(target) || target.board?.group !== 'attention') continue
    if (stopping.has(target.id) || result.has(target.id)) continue
    result.set(target.id, { owner, target })
  }
  return result
}

export function DelegatedAttention({ shell, task }: { shell: ShellState; task: DelegatedTask }) {
  const { owner, target } = task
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
      onClick={() => (approval ? shell.openApproval(target.id, approval.id) : shell.choose(target.id))}>
      <span className="agents-home-schedule-text">
        <span className="work-overview-row-title">
          <VisibleText text={target.title || COPY.code} />
        </span>
        <span className="work-overview-row-context">
          <VisibleText text={COPY.from(ownerName(shell.snapshot.customAgents, owner))} />
        </span>
      </span>
      <span className="agents-home-link">
        {action}
        <Icon icon={ChevronRightGlyph} size={14} />
      </span>
    </Button>
  )
}
