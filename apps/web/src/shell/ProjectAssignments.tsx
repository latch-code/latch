import { Check, ListTodo, UsersRound, X } from 'lucide-react'
import { IconButton } from '@latch-code/ui'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { GROUP_LABELS } from '../board/model.ts'
import { HarnessTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { PROJECT_GROUPS } from './projectCards.ts'
import type { ProjectFilter } from './ProjectTaskSearch.tsx'
import type { ProjectAssignment } from './projectTaskFilter.ts'

const COPY = defineCopy(
  {
    title: '按分工查看',
    short: '分工',
    help: '按项目任务统计，同一任务可涉及多个角色。',
    dispatch: '派发',
    execution: '执行',
    unstarted: '尚无执行会话',
    end: '近 7 天结束',
    reset: '清除分工筛选',
    lost: '原分工已变化，请重新选择。',
    count: (n: number) => formatNumber(n) + ' 项',
  },
  {
    title: 'View assignments',
    short: 'Assignments',
    help: 'Project totals. A task can involve more than one role.',
    dispatch: 'Dispatched by',
    execution: 'Run by',
    unstarted: 'No session yet',
    end: 'Ended in the last 7 days',
    reset: 'Clear assignment filter',
    lost: 'Assignment changed. Choose again.',
    count: (n: number) => plural(n, { one: '{n} task', other: '{n} tasks' }),
  },
)

type Controls = {
  filter: ProjectFilter
  setFilter: (next: ProjectFilter) => void
}

export function AssignmentToggle({ filter, setFilter }: Controls) {
  return (
    <button
      type="button"
      className="pj-status-filter pj-assignment-toggle"
      aria-label={COPY.title}
      title={COPY.title}
      aria-expanded={!!filter.assignments}
      onClick={() => setFilter({ ...filter, assignments: !filter.assignments })}>
      <UsersRound size={15} aria-hidden="true" />
      <span>{COPY.short}</span>
    </button>
  )
}

function assignmentName(row: ProjectAssignment) {
  return row.role === 'unstarted' ? COPY.unstarted : COPY[row.role] + ' · ' + row.person?.name
}

export function ProjectAssignments({ rows, filter, setFilter }: Controls & { rows: ReadonlyMap<string, ProjectAssignment> }) {
  const current = filter.assignedTo && rows.get(filter.assignedTo)
  const reset = () => {
    const { assignedTo: _, ...rest } = filter
    setFilter(rest)
  }
  if (!filter.assignments && !filter.assignedTo) return null
  const visible = [...rows.values()]
  const order = { dispatch: 0, execution: 1, unstarted: 2 }
  const sorted = visible.toSorted(
    (a, b) => order[a.role] - order[b.role] || (b.counts.attention ?? 0) - (a.counts.attention ?? 0) || b.cards.size - a.cards.size,
  )
  const names = new Map<string, number>()
  for (const row of visible) {
    const name = assignmentName(row)
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  const labels = new Map<string, string>()
  for (const row of visible) {
    const name = assignmentName(row)
    const index = (seen.get(name) ?? 0) + 1
    seen.set(name, index)
    labels.set(row.key, (names.get(name) ?? 0) > 1 ? name + ' · ' + formatNumber(index) : name)
  }
  return (
    <section className="pj-assignments" aria-label={COPY.title}>
      {filter.assignments && (
        <div className="pj-assignment-list">
          {sorted.map(row => {
            const selected = row.key === filter.assignedTo
            const groups = PROJECT_GROUPS.filter(group => row.counts[group])
            const statuses = groups
              .map(group => (group === 'done' ? COPY.end : GROUP_LABELS[group]) + ' ' + formatNumber(row.counts[group] ?? 0))
              .join(' · ')
            const person = row.person
            return (
              <button
                type="button"
                className="pj-assignment"
                key={row.key}
                aria-pressed={selected}
                onClick={() => (selected ? reset() : setFilter({ ...filter, assignedTo: row.key }))}>
                {person?.harness ? (
                  <HarnessTile harness={person.harness} size={20} />
                ) : person ? (
                  <AgentAvatar avatar={person.avatar ?? 'unknown'} size={20} still />
                ) : (
                  <ListTodo size={19} aria-hidden="true" />
                )}
                <span className="pj-assignment-name">
                  <strong>
                    <VisibleText text={labels.get(row.key) ?? COPY.unstarted} />
                  </strong>
                  <span>{statuses}</span>
                </span>
                <span className="pj-assignment-count">{COPY.count(row.cards.size)}</span>
                {selected && <Check size={14} aria-hidden="true" />}
              </button>
            )
          })}
          {visible.length > 1 && <p className="collab-detail">{COPY.help}</p>}
        </div>
      )}
      {filter.assignedTo && (!current || !filter.assignments) && (
        <div className="pj-assigned">
          <span>{current ? <VisibleText text={labels.get(current.key) ?? COPY.unstarted} /> : COPY.lost}</span>
          <IconButton size="sm" icon={X} label={COPY.reset} onClick={reset} />
        </div>
      )}
    </section>
  )
}
