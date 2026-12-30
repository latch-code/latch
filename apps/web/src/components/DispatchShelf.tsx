import { memo, useContext, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { ChevronRightGlyph, Tooltip } from '@latch-code/ui'
import type { AgentAvatar as Avatar, TaskSummary, WorkItemSummary } from '@latch-code/protocol'
import { sessionAgent } from '../agents/model.ts'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { GROUP_LABELS } from '../board/model.ts'
import { taskHarness } from '../composerChoice.ts'
import { ReferenceDrag } from '../conversation/referenceDrag.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { rowStatus, unknownNote, type ApprovalHint } from '../sessions.ts'
import { useSummaryShare } from '../shell/ProjectTransfer.tsx'
import { MarkTile } from './BrandTile.tsx'
import { dispatchRows, itemMark, useDispatchIndex, useStageItem, type DispatchRow } from './dispatched.ts'
import type { MenuSection } from './overlays.tsx'
import { LocalProject } from './ProjectPins.tsx'
import { useProjectBranch } from './projectTree.ts'
import { SESSION_LIST_COPY } from './sessionList.copy.ts'
import { SessionRow } from './SessionRow.tsx'
import { RowPeek, SessionLead, branchWords, sessionReason, statusLabel } from './SessionStatus.tsx'
import { VisibleText, escapeHiddenCharacters } from './VisibleText.tsx'
import '../styles/lazy/dispatch-shelf.css'

const COPY = defineCopy(
  {
    returned: '已交回',
    more: '展开显示',
    collapse: '收起',
    offline: '离线',
    open: '打开任务',
  },
  {
    returned: 'Returned work',
    more: 'Show more',
    collapse: 'Show less',
    offline: 'Offline',
    open: 'Open task',
  },
)
/** The list shows a project's first tasks; 展开显示 has the rest. */
const LIMIT = 5

interface ListProps {
  selectedId: string | null
  menu: (task: TaskSummary, clearing?: boolean) => MenuSection[]
  clearing?: boolean | undefined
  now?: number | undefined
}

interface RowProps extends DispatchRow {
  project: string
  executor: string
  avatar: Avatar | undefined
  mark: string | undefined
  offline: boolean
  approval: ApprovalHint | undefined
  stopping: boolean
  selected: boolean
  open: (project: string, id: string) => void
  menu: ListProps['menu']
  clearing: boolean | undefined
  now: number | undefined
}

/** A dispatched task shares the session row's leading status. Its executor can take that place at rest. */
const TaskRow = memo(function TaskRow({
  project,
  item,
  task,
  count,
  executor,
  avatar,
  mark,
  offline,
  approval,
  stopping,
  selected,
  open,
  menu,
  clearing,
  now,
}: RowProps) {
  const drag = useContext(ReferenceDrag)
  const share = useSummaryShare()
  const single = item.sessionIds.length === 1
  const status = rowStatus(task, { frozen: offline, stopping, approval: !!approval })
  const state = offline ? undefined : itemMark(item, status)
  const title = escapeHiddenCharacters(item.title)
  const said = offline
    ? COPY.offline
    : state === 'failed'
      ? statusLabel({ kind: 'failed' }, undefined)
      : single && (status.kind === 'waiting' || status.kind === 'stopping')
        ? statusLabel(status, task.live)
        : GROUP_LABELS[item.board.group]
  const reason = offline ? undefined : sessionReason(task, status, approval)
  const note = unknownNote(task, status)
  const branch = branchWords(task)
  const name = escapeHiddenCharacters(executor)
  const details = [name, said, reason, note, branch].filter(Boolean).map(word => SESSION_LIST_COPY.detailSeparator + word)
  const openTask = () => open(project, item.id)
  return (
    <li className="session-entry">
      <SessionRow
        title={title}
        menu={() =>
          single
            ? [...menu(task, clearing), ...share(task)]
            : [{ id: 'task', items: [{ id: 'open', label: COPY.open, icon: ListChecks, onSelect: openTask }] }]
        }
        archived={task.archived}
        selected={selected}
        strong={state === 'waiting' || state === 'failed'}
        data-stale={offline ? '' : undefined}>
        <Tooltip
          side="right"
          describe={false}
          content={
            <RowPeek
              title={<VisibleText text={item.title} />}
              icon={avatar ? <AgentAvatar size={18} avatar={avatar} still /> : <MarkTile size={14} mark={mark} bare />}
              before={[said, reason, note]}
              at={task.updatedAt}
              now={now}
              after={[name, branch]}
            />
          }>
          <button
            type="button"
            className="session-item-main"
            data-work-item={item.id}
            data-dispatch-session={single ? task.id : undefined}
            aria-current={selected ? 'page' : undefined}
            onClick={openTask}
            draggable={single && !!drag && !offline}
            onDragStart={event => {
              if (single && drag && !offline) drag.start(event, task)
              else event.preventDefault()
            }}
            onDragEnd={() => drag?.end()}>
            <span className="session-line">
              <SessionLead mark={state}>
                {avatar ? !state && <AgentAvatar size={18} avatar={avatar} still /> : single && <MarkTile size={14} mark={mark} bare />}
              </SessionLead>
              <span className="session-title">
                <VisibleText text={item.title} />
              </span>
              {count > 1 && <small className="session-extra">+{formatNumber(count - 1)}</small>}
            </span>
            {note && (
              <span className="session-meta" aria-hidden="true">
                <span className="session-meta-rest">{note}</span>
              </span>
            )}
            <span className="sr-only">{details.join('')}</span>
          </button>
        </Tooltip>
      </SessionRow>
    </li>
  )
})

export function DispatchShelf({ id, ...list }: ListProps & { id: string }) {
  const { row, tree } = useProjectBranch(id)
  if (!row?.work.length || !tree) return null
  return <DispatchList {...list} id={id} work={row.work} open={tree.open} away={tree.offStage === true} />
}

function DispatchList({
  id,
  work,
  open,
  away,
  selectedId,
  menu,
  clearing,
  now,
}: ListProps & { id: string; work: WorkItemSummary[]; open: RowProps['open']; away: boolean }) {
  const index = useDispatchIndex()
  const onStage = useContext(LocalProject) === id && !away
  const stageItem = useStageItem()
  const [expanded, expand] = useState(false)
  const [all, show] = useState(false)
  if (!index) return null
  const { active, returned } = dispatchRows(id, work, index.tasks)
  if (!active.length && !returned.length) return null
  const isCurrent = ({ item }: DispatchRow) =>
    (onStage && stageItem === item.id) || (selectedId !== null && item.sessionIds.includes(selectedId))
  const row = (entry: DispatchRow) => {
    const { item, task, count } = entry
    const agent = sessionAgent(index.agents, task)
    const harness = taskHarness(index, task)
    const selected = isCurrent(entry)
    return (
      <TaskRow
        key={item.id}
        project={id}
        item={item}
        task={task}
        count={count}
        executor={agent?.name ?? harness.label}
        avatar={agent?.avatar}
        mark={harness.mark}
        offline={index.offline}
        approval={item.sessionIds.length === 1 ? index.approvals.get(task.id) : undefined}
        stopping={item.sessionIds.length === 1 && index.stopping.has(task.id)}
        selected={selected}
        open={open}
        menu={menu}
        clearing={selected ? clearing : undefined}
        now={now}
      />
    )
  }
  // Cut or folded, the task on stage stays in view, as the open session does among the sessions.
  const shown = active.filter((entry, at) => all || at < LIMIT || isCurrent(entry))
  const back = expanded ? returned : returned.filter(isCurrent)
  return (
    <div className="dispatch-shelf">
      {!!shown.length && <ul>{shown.map(row)}</ul>}
      {active.length > LIMIT && (
        <button className="session-more" type="button" aria-expanded={all} onClick={() => show(!all)}>
          {all ? COPY.collapse : COPY.more}
        </button>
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
          {!!back.length && <ul>{back.map(row)}</ul>}
        </>
      )}
    </div>
  )
}
