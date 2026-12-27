import { useLayoutEffect, useRef, useState } from 'react'
import { Button, ChoiceList, SearchField } from '@latch-code/ui'
import type { SessionSourceVersion } from '@latch-code/protocol'
import { defineCopy, formatNumber, plural } from '../../core/i18n.ts'
import { destinationMatches } from './sourcePresentation.ts'
import { sourceVersion } from './evidence.ts'
import type { useRoomDestinations } from './roomDraft.ts'

const COPY = defineCopy(
  {
    label: '记录决定后',
    stay: '留在聊天室',
    draft: '可选择一个会话，加入草稿',
    more: (count: number) => '再显示 ' + formatNumber(count) + ' 个会话',
    search: '搜索待办、会话、分支或 Agent',
    none: '没有匹配的会话。请换个关键词。',
    retained: '已保留选中的会话，它不在当前搜索结果中。',
    changed: '目标会话已更新或不可用。请重新选择，或只记录决定。',
    busy: '正在向这个会话提交内容。等提交结束后重新选择，或只记录决定。',
    note: '追加到原草稿。发送后，有权查看会话的设备可见。',
    later: '不会启动任务或批准写入。也可以稍后带回项目。',
  },
  {
    label: 'After recording',
    stay: 'Stay in the room',
    draft: 'Optionally add to a session draft',
    more: (count: number) => plural(count, { one: 'Show {n} more session', other: 'Show {n} more sessions' }),
    search: 'Search task, session, branch or Agent',
    none: 'No matching sessions. Try another search.',
    retained: 'The selected session is still included, even though it does not match your search.',
    changed: 'The session changed or is unavailable. Select it again or just record the decision.',
    busy: 'A submission is in progress. Select the session again when it finishes, or just record the decision.',
    note: 'Appends to your draft. Once sent, devices with session access can read it.',
    later: 'No work starts and no write is approved. You can take the decision to a project later.',
  },
)

/** A room post contains no hidden backlink to the originating session. No destination is inferred. */
export function DecisionDestination({
  options,
  target,
  current,
  busy,
  choose,
}: {
  options: ReturnType<typeof useRoomDestinations>
  target: SessionSourceVersion | undefined
  current: boolean
  busy: boolean
  choose: (version: SessionSourceVersion | undefined) => void
}) {
  const { choices, candidates } = options
  const [query, search] = useState('')
  const [extra, expand] = useState(0)
  const field = useRef<HTMLInputElement>(null)
  const detail = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (target) detail.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [target])
  useLayoutEffect(() => {
    // Make room for search results above the sheet's fixed actions. Background list updates never move focus.
    if (query && field.current?.matches(':focus')) field.current.scrollIntoView({ block: 'start', inline: 'nearest' })
  }, [query])
  // Keep the options under a pointer stable even as a running session moves up the recent list.
  const [order] = useState(() => new Map(choices.map(({ value }, index) => [value, index])))
  const ordered = choices.toSorted((a, b) => (order.get(a.value) ?? Infinity) - (order.get(b.value) ?? Infinity))
  const searching = !!query.trim()
  const matches = searching ? ordered.filter(option => destinationMatches(option, query)) : ordered
  const page = matches.slice(0, (searching ? 6 : 2) + extra)
  const next = matches.slice(page.length, page.length + 6)
  // A search never silently changes where the decision will go.
  const selected = target && ordered.find(option => option.value === target.sessionId)
  const retained = selected && !page.includes(selected)
  const visible = selected && retained ? [selected, ...page] : page
  const more = next.filter(option => option !== selected).length
  if (!choices.length && !target) return <p className="collab-detail">{COPY.later}</p>
  return (
    <div className="collab-block collab-destination">
      <div className="collab-line">
        <strong>{COPY.label}</strong>
        <span>{COPY.draft}</span>
      </div>
      {(choices.length > 5 || query) && (
        <SearchField
          ref={field}
          label={COPY.search}
          value={query}
          onValueChange={value => {
            search(value)
            expand(0)
          }}
        />
      )}
      {searching && !matches.length && (
        <span role="status" className="collab-detail">
          {COPY.none}
        </span>
      )}
      {retained && selected && !matches.includes(selected) && (
        <span role="status" className="collab-detail">
          {COPY.retained}
        </span>
      )}
      <ChoiceList
        label={COPY.label}
        value={target ? (current ? target.sessionId : undefined) : ''}
        options={[
          { value: '', title: COPY.stay },
          ...visible.map(choice => ({
            value: choice.value,
            title: choice.label,
            description: choice.description,
          })),
        ]}
        onValueChange={id => {
          const task = candidates.find(item => item.id === id)
          choose(task ? sourceVersion(task) : undefined)
        }}
      />
      {more > 0 && (
        <Button size="sm" variant="ghost" onClick={() => expand(extra + next.length)}>
          {COPY.more(more)}
        </Button>
      )}
      {target && (!current || busy) ? (
        <p className="collab-warn" role="alert">
          {!current ? COPY.changed : COPY.busy}
        </p>
      ) : (
        <p className="collab-detail" ref={detail}>
          {target ? COPY.note : COPY.later}
        </p>
      )}
    </div>
  )
}
