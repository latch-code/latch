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
    goal: '设置项目目标',
    goals: '目标与记忆',
    memory: (n: number) => n + ' 条记忆',
    history: '往期对话',
    status: '项目进度',
    done: '近 7 天结束',
  },
  {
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
  const recordsCount = Number(Boolean(handoff)) + Number(memoryCount > 0) + Number(history.length > 0)
  const hasRecords = recordsCount > 0
  return (
    <div
      className="pj-context"
      data-has-goal={goal ? '' : undefined}
      data-dense={!goal && active.length + recordsCount >= 6 ? '' : undefined}>
      <div className="pj-context-inner">
        <button
          type="button"
          className={goal ? 'pj-goal pj-goal-text' : 'pj-goal'}
          onClick={() => settings('context')}
          title={goal ? escapeSecurityText(goal) : undefined}>
          <Target size={14} aria-hidden="true" />
          {goal ? (
            <strong>
              <VisibleText text={goal} />
            </strong>
          ) : (
            <span>{title}</span>
          )}
        </button>
        {active.length > 0 && (
          <div className="pj-status" role="group" aria-label={COPY.status}>
            <div className="pj-stages">
              {active.map(group => {
                const Icon = ICONS[group]
                return (
                  <button key={group} type="button" className="pj-stage" data-group={group} onClick={() => show(group)}>
                    <Icon size={14} aria-hidden="true" />
                    <span>{group === 'done' ? COPY.done : GROUP_LABELS[group]}</span>
                    <strong>{groups[group].length}</strong>
                  </button>
                )
              })}
            </div>
          </div>
        )}
        {hasRecords && (
          <div className="pj-records">
            {handoff && (
              <button type="button" className="pj-record" aria-label={HANDOFF.title} title={HANDOFF.title} onClick={handoff}>
                <ClipboardList size={14} aria-hidden="true" />
                <span>{HANDOFF.short}</span>
              </button>
            )}
            {memoryCount > 0 && (
              <button type="button" className="pj-record" aria-label={COPY.memory(memoryCount)} onClick={() => settings('context')}>
                <BookOpen size={14} aria-hidden="true" />
                <span>{COPY.memory(memoryCount)}</span>
                <span aria-hidden="true">{memoryCount}</span>
              </button>
            )}
            {history.length > 0 && (
              <button
                type="button"
                className="pj-record"
                aria-label={COPY.history + ' · ' + history.length}
                onClick={() => settings('history')}>
                <History size={14} aria-hidden="true" />
                <span>
                  {COPY.history} · {history.length}
                </span>
                <span aria-hidden="true">{history.length}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
