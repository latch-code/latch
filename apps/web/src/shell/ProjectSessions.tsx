import { useLayoutEffect, useRef } from 'react'
import { Check } from 'lucide-react'
import { ValuePicker } from '@latch-code/ui'
import type { HostCatalog, TaskSummary } from '@latch-code/protocol'
import { GROUP_LABELS, reasonWords } from '../board/model.ts'
import { destinationChoices, destinationMatches } from '../agents/collaboration/sourcePresentation.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    progress: '会话进展',
    pending: (n: number) => formatNumber(n) + ' 个会话需要你',
    browse: (n: number) => '切换会话（' + formatNumber(n) + '）',
  },
  {
    progress: 'Session progress',
    pending: (n: number) => plural(n, { one: '{n} session needs you', other: '{n} sessions need you' }),
    browse: (n: number) => 'Switch session (' + formatNumber(n) + ')',
  },
)

/** Stay in item order. Only the selected session opens its transcript or changes panel. */
export function ProjectSessions({
  catalog,
  members,
  current,
  choose,
}: {
  catalog: HostCatalog | undefined
  members: TaskSummary[]
  current: string
  choose: (id: string) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const inline = members.length <= 4
  const choices = destinationChoices(catalog, members, []).map((choice, index) => {
    const task = members[index]
    const group = task.board?.group ?? 'done'
    const status = group === 'attention' ? reasonWords(task) : GROUP_LABELS[group]
    return { ...choice, group, status }
  })
  const position = inline ? members.findIndex(item => item.id === current) : -1
  useLayoutEffect(() => {
    const parent = list.current
    const active = position >= 0 && parent?.children.item(position)
    if (!parent || !active) return
    const bounds = parent.getBoundingClientRect()
    const row = active.getBoundingClientRect()
    if (row.top < bounds.top) parent.scrollTop += row.top - bounds.top
    else if (row.bottom > bounds.bottom) parent.scrollTop += row.bottom - bounds.bottom
  }, [position])
  if (!inline) {
    const pending = choices.filter(option => option.group === 'attention').length
    return (
      <div className="pj-many-sessions">
        <ValuePicker<string>
          lazy
          searchable
          label={COPY.browse(members.length)}
          value={current}
          options={choices.map(option => ({ ...option, description: option.status + ' · ' + option.description }))}
          searchMatch={destinationMatches}
          onValueChange={choose}
        />
        {pending > 0 && <span>{COPY.pending(pending)}</span>}
      </div>
    )
  }
  return (
    <div className="pj-session-list" ref={list} role="group" aria-label={COPY.progress}>
      {choices.map(({ value, label, description, group, status }) => (
        <button
          className="pj-session-option"
          key={value}
          type="button"
          data-group={group}
          aria-pressed={current === value}
          title={[label, description, status].join(' · ')}
          onClick={() => {
            if (current !== value) choose(value)
          }}>
          <span className="pj-session-mark">{current === value && <Check size={14} aria-hidden="true" />}</span>
          <span className="pj-session-name">
            <strong>{label}</strong>
            <span>{description}</span>
          </span>
          <span className="pj-session-status">{status}</span>
        </button>
      ))}
    </div>
  )
}
