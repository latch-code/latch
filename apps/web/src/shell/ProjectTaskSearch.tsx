import { ChevronDown, Search, X } from 'lucide-react'
import { IconButton, Menu, type MenuTriggerProps } from '@latch-code/ui'
import { useRef } from 'react'
import { GROUP_LABELS, type BoardColumnGroup } from '../board/model.ts'
import { defineCopy } from '../core/i18n.ts'
import { PROJECT_GROUPS, type ProjectCards } from './projectCards.ts'
import { AssignmentToggle } from './ProjectAssignments.tsx'

const COPY = defineCopy(
  {
    query: '搜索项目任务',
    hint: '搜索项目任务',
    examples: '按任务、会话、分支、执行者或派发人搜索',
    clear: '清空搜索',
    status: '按状态筛选任务',
    all: '全部状态',
    result: (n: number) => '找到 ' + n + ' 项任务',
    recent: '近 7 天结束',
  },
  {
    query: 'Search project tasks',
    hint: 'Search tasks',
    examples: 'Find tasks, sessions, branches, assignees or dispatchers',
    clear: 'Clear task search',
    status: 'Filter tasks by status',
    all: 'All statuses',
    result: (n: number) => (n === 1 ? '1 task found' : n + ' tasks found'),
    recent: 'Ended in the past 7 days',
  },
)

export interface ProjectFilter {
  group?: BoardColumnGroup
  query?: string
  recent?: boolean
  assignments?: boolean
  assignedTo?: string
}

export function ProjectTaskSearch({
  filter,
  setFilter,
  groups,
  breakdown,
  total,
}: {
  filter: ProjectFilter
  setFilter: (next: ProjectFilter) => void
  groups: ProjectCards['groups']
  total: number
  breakdown: boolean
}) {
  const { group, query = '' } = filter
  const field = useRef<HTMLInputElement>(null)
  const statusTrigger = (props: MenuTriggerProps) => (
    <button
      {...props}
      type="button"
      className="pj-status-filter"
      aria-label={COPY.status}
      aria-description={group ? GROUP_LABELS[group] : COPY.all}>
      {group ? GROUP_LABELS[group] : COPY.all}
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  )
  const status = (next?: BoardColumnGroup) => {
    const { group: _, recent: __, ...rest } = filter
    setFilter(next ? { ...rest, group: next } : rest)
  }
  const reset = () => {
    setFilter({ ...filter, query: '' })
    field.current?.focus()
  }
  return (
    <div className="pj-search">
      <div className="pj-search-box">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          ref={field}
          value={query}
          aria-label={COPY.query}
          placeholder={COPY.hint}
          aria-description={COPY.examples}
          title={COPY.examples}
          maxLength={160}
          onChange={event => setFilter({ ...filter, query: event.currentTarget.value })}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || !query) return
            event.preventDefault()
            event.stopPropagation()
            reset()
          }}
        />
        {query && <IconButton size="sm" icon={X} label={COPY.clear} onClick={reset} />}
      </div>
      <Menu
        label={COPY.status}
        align="end"
        selection
        trigger={statusTrigger}
        sections={() => [
          {
            id: 'project-status',
            items: [
              { id: 'all', label: COPY.all, checked: !group, onSelect: () => status() },
              ...PROJECT_GROUPS.filter(stage => groups[stage].length || group === stage).map(stage => ({
                id: stage,
                label: (stage === 'done' ? COPY.recent : GROUP_LABELS[stage]) + ' · ' + groups[stage].length,
                checked: group === stage,
                onSelect: () => status(stage),
              })),
            ],
          },
        ]}
      />
      {breakdown && <AssignmentToggle filter={filter} setFilter={setFilter} />}
      <span role="status" className="sr-only">
        {query.trim() || group || filter.assignedTo ? COPY.result(total) : ''}
      </span>
    </div>
  )
}
