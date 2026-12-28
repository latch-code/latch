import { createContext, memo, useContext, useMemo, useState } from 'react'
import { GitBranch, FolderGit2, ListChecks } from 'lucide-react'
import { ChevronRightGlyph } from '@latch-code/ui'
import type { AgentAvatar as Avatar, AppSnapshot, TaskSummary, WorkItemSummary } from '@latch-code/protocol'
import { readsAgents, sessionAgent } from '../agents/model.ts'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { GROUP_LABELS } from '../board/model.ts'
import { harnessName, runningHarness } from '../composerChoice.ts'
import { ReferenceDrag } from '../conversation/referenceDrag.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { parseTime } from '../core/hostClock.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { MarkTile } from './BrandTile.tsx'
import { ProjectTreeContext, useProjectBranch } from './projectTree.ts'
import { VisibleText } from './VisibleText.tsx'
import '../styles/lazy/dispatch-shelf.css'

const COPY = defineCopy(
  {
    active: '派出的任务',
    worktrees: '活跃工作树',
    returned: '已交回',
    removed: '工作树已移除',
    more: '展开显示',
    collapse: '收起',
    offline: '上次确认',
  },
  {
    active: 'Dispatched tasks',
    worktrees: 'Active worktrees',
    returned: 'Returned work',
    removed: 'Worktree removed',
    more: 'Show more',
    collapse: 'Show less',
    offline: 'Last confirmed',
  },
)
type Members = {
  tasks: ReadonlyMap<string, TaskSummary>
  agents: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>
  catalog: AppSnapshot['catalog']
  offline: boolean
}
const members = createContext<Members | null>(null)
export const DispatchProvider = members.Provider

/** Only the project's visible dispatched sessions can contribute a branch or a drag source. */
export function useDispatchMembers(snapshot: AppSnapshot, rail: boolean, offline: boolean) {
  const grouped = useContext(ProjectTreeContext)?.grouped
  const enabled = rail && !!grouped?.size
  const tasks = enabled ? snapshot.tasks : undefined
  const catalog = enabled ? snapshot.catalog : undefined
  const customAgents = enabled && readsAgents(snapshot) ? snapshot.customAgents : undefined
  const generalAgent = enabled && readsAgents(snapshot) ? snapshot.generalAgent : undefined
  return useMemo(() => {
    if (!grouped || !tasks) return null
    const index = new Map<string, TaskSummary>()
    for (const task of tasks) if (grouped.has(task.id)) index.set(task.id, task)
    return { tasks: index, catalog, agents: { ...(customAgents && { customAgents }), ...(generalAgent && { generalAgent }) }, offline }
  }, [grouped, tasks, catalog, customAgents, generalAgent, offline])
}

export function dispatchRows(project: string, work: readonly WorkItemSummary[], tasks: ReadonlyMap<string, TaskSummary>) {
  type Entry = { item: WorkItemSummary; task: TaskSummary; count: number }
  const active: Entry[] = [],
    returned: Entry[] = []
  for (const item of work) {
    const own = item.sessionIds.flatMap(id => {
      const task = tasks.get(id)
      return task?.workspaceId === project && !task.archived && !task.pinned ? [task] : []
    })
    if (!own.length) continue
    const task = own.find(t => t.board?.group === item.board.group) ?? own[0]!
    const row = { item, task, count: own.length }
    if (item.board.group === 'done' || (item.board.group === 'deliver' && !task.worktree)) returned.push(row)
    else active.push(row)
  }
  // A member streaming more output does not move its card under the pointer.
  active.sort((a, b) => (parseTime(a.item.createdAt) ?? 0) - (parseTime(b.item.createdAt) ?? 0) || a.item.id.localeCompare(b.item.id))
  return { active, returned }
}

type CardProps = {
  project: string
  id: string
  title: string
  group: WorkItemSummary['board']['group']
  failed: boolean
  count: number
  executor: string
  avatar: Avatar | undefined
  mark: string | undefined
  branch: string | undefined
  tree: boolean
  removed: boolean
  offline: boolean
  open: (project: string, id: string) => void
  sourceId: string | undefined
  source: (id: string) => TaskSummary | undefined
}

const DispatchCard = memo(function DispatchCard({
  project,
  id,
  title,
  group,
  failed,
  count,
  executor,
  avatar,
  mark,
  branch,
  tree,
  removed,
  offline,
  open,
  source,
  sourceId,
}: CardProps) {
  const drag = useContext(ReferenceDrag)
  const state = offline ? COPY.offline : GROUP_LABELS[group]
  return (
    <button
      type="button"
      className="project-child project-worker dispatch-card"
      onClick={() => open(project, id)}
      draggable={!!sourceId && !!drag && !offline}
      onDragStart={event => {
        const task = sourceId && source(sourceId)
        if (task && drag && !offline) drag.start(event, task)
        else event.preventDefault()
      }}
      onDragEnd={drag?.end}
      data-group={offline ? 'offline' : failed ? 'failed' : group}>
      <span className="dispatch-title">
        {avatar ? <AgentAvatar size={18} avatar={avatar} still /> : <MarkTile size={16} mark={mark} />}
        <span className="dispatch-label">
          <VisibleText text={title} />
        </span>
        {count > 1 && <small>+{formatNumber(count - 1)}</small>}
      </span>
      <span className="dispatch-context">
        <span className="dispatch-label">
          <VisibleText text={executor} />
        </span>
        {branch && (
          <span className="dispatch-branch" data-removed={removed ? '' : undefined}>
            {tree ? <FolderGit2 size={12} aria-hidden /> : <GitBranch size={12} aria-hidden />}
            <span className="dispatch-label">
              <VisibleText text={removed ? COPY.removed : branch} />
            </span>
          </span>
        )}
        <span className="dispatch-status">{state}</span>
      </span>
    </button>
  )
})

export function DispatchShelf({ id }: { id: string }) {
  const { row, tree } = useProjectBranch(id)
  if (!row?.work.length || !tree) return null
  return <DispatchList id={id} work={row.work} open={tree.open} />
}

function DispatchList({ id, work, open }: { id: string; work: WorkItemSummary[]; open: CardProps['open'] }) {
  const index = useContext(members)
  const [expanded, expand] = useState(false)
  const [all, show] = useState(false)
  const source = useStableCallback((session: string) => index?.tasks.get(session))
  if (!index) return null
  const { active, returned } = dispatchRows(id, work, index.tasks)
  const card = ({ item, task, count }: (typeof active)[number]) => {
    const executor = sessionAgent(index.agents, task)
    const harness = runningHarness(index.catalog, task)
    return (
      <DispatchCard
        key={item.id}
        project={id}
        id={item.id}
        title={item.title}
        group={item.board.group}
        failed={item.board.reason === 'failed'}
        count={count}
        executor={executor?.name ?? (harness ? harnessName(harness) : task.harnessId)}
        avatar={executor?.avatar}
        mark={harness?.capabilities.display.mark}
        tree={!!task.worktree}
        branch={task.branch ?? task.worktree?.branch}
        removed={!!task.worktree?.removed}
        offline={index.offline}
        open={open}
        sourceId={count === 1 && item.sessionIds.length === 1 ? task.id : undefined}
        source={source}
      />
    )
  }
  return (
    <div className="dispatch-shelf">
      {!!active.length && (
        <>
          <div className="project-section-caption">
            {active.every(r => r.task.worktree && !r.task.worktree.removed) ? COPY.worktrees : COPY.active} · {formatNumber(active.length)}
          </div>
          {(all ? active : active.slice(0, 5)).map(card)}
          {active.length > 5 && (
            <button className="project-child dispatch-more" type="button" aria-expanded={all} onClick={() => show(!all)}>
              {all ? COPY.collapse : COPY.more}
            </button>
          )}
        </>
      )}
      {!!returned.length && (
        <>
          <button className="project-child project-workers" type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>
            <ListChecks size={14} aria-hidden />
            <span>
              {COPY.returned} · {formatNumber(returned.length)}
            </span>
            <ChevronRightGlyph className="project-fold-icon" size={12} aria-hidden />
          </button>
          {expanded && returned.map(card)}
        </>
      )}
    </div>
  )
}
