import {
  ClipboardList,
  BookOpen,
  History,
  Target,
  type LucideIcon,
  CircleDashed,
  CircleDot,
  CircleCheck,
  CircleAlert,
  PackageCheck,
} from 'lucide-react'
import { escapeSecurityText, type ProjectCoordinatorDetail } from '@latch-code/protocol'
import { GROUP_LABELS, type BoardColumnGroup } from '../board/model.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { PROJECT_GROUPS, type ProjectCards } from './projectCards.ts'
import { HANDOFF } from './ProjectHandoff.tsx'
import type { ProjectSettingPage } from './ProjectSettings.tsx'

const COPY = defineCopy(
  {
    objective: '项目目标',
    goal: '设置项目目标',
    goals: '目标与记忆',
    memory: (n: number) => n + ' 条记忆',
    history: '往期对话',
    status: '项目进度',
    done: '近 7 天结束',
  },
  {
    objective: 'Project goal',
    goal: 'Set a project goal',
    goals: 'Goals and memory',
    memory: (n: number) => n + (n === 1 ? ' note' : ' notes'),
    history: 'Past conversations',
    status: 'Project progress',
    done: 'Ended in the past 7 days',
  },
)

const ICONS: Record<BoardColumnGroup, LucideIcon> = {
  attention: CircleAlert,
  running: CircleDot,
  deliver: PackageCheck,
  todo: CircleDashed,
  done: CircleCheck,
}

export function ProjectBrief({
  detail,
  groups,
  settings,
  handoff,
  show,
}: {
  detail: ProjectCoordinatorDetail
  groups: ProjectCards['groups']
  settings: (page: ProjectSettingPage) => void
  handoff: (() => void) | undefined
  show: (group: BoardColumnGroup) => void
}) {
  const { goal, coordinator, memoryCount, history } = detail
  const active = PROJECT_GROUPS.filter(group => groups[group].length > 0)
  const title = goal || (coordinator ? COPY.goal : COPY.goals)
  return (
    <div className="pj-context">
      <div className="pj-objective">
        {goal ? (
          <span className="pj-goal-label">
            <Target size={15} aria-hidden="true" />
            {COPY.objective}
          </span>
        ) : (
          <button type="button" className="pj-goal" onClick={() => settings('context')}>
            <Target size={15} aria-hidden="true" />
            {title}
          </button>
        )}
        {(memoryCount > 0 || history.length > 0 || handoff) && (
          <div className="pj-records">
            {handoff && (
              <button type="button" aria-label={HANDOFF.title} title={HANDOFF.title} onClick={handoff}>
                <ClipboardList size={15} aria-hidden="true" />
                <span>{HANDOFF.short}</span>
              </button>
            )}
            {memoryCount > 0 && (
              <button type="button" aria-label={COPY.memory(memoryCount)} onClick={() => settings('context')}>
                <BookOpen size={14} aria-hidden="true" />
                <span>{COPY.memory(memoryCount)}</span>
                <span aria-hidden="true">{memoryCount}</span>
              </button>
            )}
            {history.length > 0 && (
              <button type="button" aria-label={COPY.history + ' · ' + history.length} onClick={() => settings('history')}>
                <History size={14} aria-hidden="true" />
                <span>
                  {COPY.history} · {history.length}
                </span>
                <span aria-hidden="true">{history.length}</span>
              </button>
            )}
          </div>
        )}
        {goal && (
          <button type="button" className="pj-goal pj-goal-text" onClick={() => settings('context')} title={escapeSecurityText(goal)}>
            <strong>
              <VisibleText text={goal} />
            </strong>
          </button>
        )}
      </div>
      {active.length > 0 && (
        <div className="pj-status" role="group" aria-label={COPY.status}>
          <div className="pj-distribution" aria-hidden="true">
            {active.map(group => (
              <span key={group} data-group={group} style={{ flexGrow: groups[group].length }} />
            ))}
          </div>
          <div className="pj-stages">
            {active.map(group => {
              const Icon = ICONS[group]
              return (
                <button key={group} type="button" data-group={group} onClick={() => show(group)}>
                  <Icon size={14} aria-hidden="true" />
                  {group === 'done' ? COPY.done : GROUP_LABELS[group]}
                  <strong>{groups[group].length}</strong>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
