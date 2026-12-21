import { memo, useEffect, useId, useRef, useState } from 'react'
import { ChevronDownGlyph, ChevronRightGlyph, Icon } from '@latch-code/ui'
import { MessagesSquare, MessageSquare } from 'lucide-react'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import type { ExternalGroup } from './externalNavigation.ts'
import type { useUnifiedSeen } from './unifiedFeed.ts'

const COPY = defineCopy(
  {
    external: '外部消息',
    lark: '飞书对话',
    group: '飞书群',
    private: '飞书私聊',
    unread: '未读',
    pending: (n: number) => formatNumber(n) + ' 待处理',
    more: (n: number) => '再显示 ' + formatNumber(n) + ' 个对话',
    fewer: '收起更多对话',
  },
  {
    external: 'External messages',
    lark: 'Lark conversations',
    group: 'Lark group',
    private: 'Lark direct message',
    unread: 'Unread',
    pending: (n: number) => plural(n, { one: '{n} pending', other: '{n} pending' }),
    more: (n: number) => plural(n, { one: 'Show {n} more conversation', other: 'Show {n} more conversations' }),
    fewer: 'Show fewer conversations',
  },
)
const LIMIT = 5
export const AgentExternalRows = memo(function AgentExternalRows({
  groups,
  selectedId,
  seen,
  onOpen,
}: {
  groups: ExternalGroup[]
  selectedId?: string | undefined
  seen: ReturnType<typeof useUnifiedSeen>
  onOpen: (id: string) => void
}) {
  useLocale()
  const panel = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [expanded, setExpanded] = useState(!!selectedId)
  const [limit, setLimit] = useState(LIMIT)
  const current = groups.findIndex(group => group.topics.some(item => item.task.id === selectedId))
  useEffect(() => {
    if (selectedId) setExpanded(true)
  }, [selectedId])
  const lark = groups.every(group => group.topics[0]?.preview)
  const pending = groups.reduce((n, group) => n + group.draftCount + group.unknownCount, 0)
  const unread = (topic: ExternalGroup['topics'][number]) => topic.receivedAt > (seen.seen[topic.task.id] ?? seen.baseline)
  const hasUnread = groups.some(group => group.topics.some(unread))
  const visible = groups.slice(0, limit)
  if (current >= limit) visible[limit - 1] = groups[current]!
  return (
    <div
      className="agent-live agent-source"
      onKeyDown={event => {
        if (!expanded || event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        setExpanded(false)
        trigger.current?.focus({ preventScroll: true })
      }}>
      <button
        type="button"
        className="agent-live-toggle agent-source-toggle"
        ref={trigger}
        aria-expanded={expanded}
        aria-controls={panel}
        onClick={() => setExpanded(value => !value)}>
        <Icon icon={expanded ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
        <span>
          {lark ? COPY.lark : COPY.external} {formatNumber(groups.length)}
        </span>
        {pending > 0 && (!expanded || groups.length > limit) && <span className="agent-live-wait">{COPY.pending(pending)}</span>}
        {!expanded && hasUnread && <span className="unified-im-unread" role="img" aria-label={COPY.unread} />}
      </button>
      <div id={panel} hidden={!expanded}>
        {expanded
          && visible.map(group => {
            const first = group.topics[0]!
            const active = groups[current] === group
            const next = group.topics.find(unread)
            const count = group.draftCount + group.unknownCount
            const kind = group.kind === 'group' ? COPY.group : group.kind === 'private' ? COPY.private : COPY.external
            const target = (next ?? first).task.id
            return (
              <button
                type="button"
                key={group.key}
                className="agent-source-row"
                aria-current={active ? 'page' : undefined}
                onClick={() => onOpen(target)}>
                <Icon icon={group.kind === 'group' ? MessagesSquare : MessageSquare} size={14} />
                <span className="sr-only">{kind}</span>
                <span className="agent-live-title">
                  <VisibleText text={group.title} />
                </span>
                {count > 0 && <span className="agent-live-wait">{COPY.pending(count)}</span>}
                {next && <span className="unified-im-unread" role="img" aria-label={COPY.unread} />}
              </button>
            )
          })}
        {expanded && groups.length > LIMIT && (
          <button type="button" className="agent-live-all" onClick={() => setLimit(limit < groups.length ? limit + LIMIT : LIMIT)}>
            {limit < groups.length ? COPY.more(Math.min(LIMIT, groups.length - limit)) : COPY.fewer}
          </button>
        )}
      </div>
    </div>
  )
})
