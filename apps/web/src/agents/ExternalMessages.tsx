import { useState } from 'react'
import type { AppSnapshot, LarkConversationPreview, TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Count, Icon, MessageGlyph, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { ownerName, topicOwner } from './chat.ts'
import { listedAgents } from './model.ts'
import { OVERVIEW_ROWS } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useLarkConversations } from './useAgentData.ts'

const COPY = defineCopy(
  {
    heading: '外部消息',
    lark: '飞书对话',
    privateChat: '飞书私聊',
    group: '飞书群聊',
    reply: '回复',
    draft: '待审',
    sending: '发送中',
    unknown: '送达待核对',
    unavailable: '未发送',
    rejected: '已拒绝',
    expired: '已过期',
  },
  {
    heading: 'External messages',
    lark: 'Lark conversations',
    privateChat: 'Lark direct message',
    group: 'Lark group',
    reply: 'Reply',
    draft: 'Needs review',
    sending: 'Sending',
    unknown: 'Delivery unknown',
    unavailable: 'Not sent',
    rejected: 'Rejected',
    expired: 'Expired',
  },
)

export function externalTopics(tasks: TaskSummary[], topics: AppSnapshot['pluginTopics'], owner?: string) {
  if (!topics?.length) return []
  const byId = new Map(tasks.map(task => [task.id, task]))
  return topics
    .flatMap(({ sessionId, receivedAt }) => {
      const task = byId.get(sessionId)
      const agentId = topicOwner(task)
      if (!task || task.archived || !agentId || (owner && agentId !== owner)) return []
      return [{ task, receivedAt, agentId }]
    })
    .toSorted((a, b) => b.receivedAt.localeCompare(a.receivedAt) || a.task.id.localeCompare(b.task.id))
}

/** Open the original conversation; multiple incoming turns in that conversation share a row. */
type Props = { shell: ShellState; topics: ReturnType<typeof externalTopics>; showOwner?: boolean }

export function ExternalMessages(props: Props) {
  const { shell, topics } = props
  if (!topics.length) return null
  return (
    <ConversationList
      key={JSON.stringify([
        shell.snapshot.instanceId,
        shell.snapshot.device.id,
        shell.snapshot.device.dataScope,
        shell.snapshot.device.scopes.includes('view'),
        shell.connection,
      ])}
      {...props}
    />
  )
}

function ConversationList({ shell, topics, showOwner = false }: Props) {
  const [expanded, setExpanded] = useState(false)
  const previews = useLarkConversations(shell.snapshot, shell.connection === 'connected')
  const byId = new Map(previews.map(item => [item.sessionId, item]))
  const heading = topics.every(({ task }) => byId.has(task.id)) ? COPY.lark : COPY.heading
  const agents = listedAgents(shell.snapshot)
  return (
    <section aria-label={heading}>
      <header className="work-overview-group-heading">
        <Icon icon={MessageGlyph} size={16} />
        <h3>{heading}</h3>
        <Count value={topics.length} />
      </header>
      <ul className="work-overview-list">
        {(expanded ? topics : topics.slice(0, OVERVIEW_ROWS)).map(({ task, receivedAt, agentId }) => {
          const row = byId.get(task.id)
          const kind = row?.kind === 'private' ? COPY.privateChat : row?.kind === 'group' ? COPY.group : undefined
          const title = row?.title ?? (row?.kind === 'private' ? row.sender : undefined) ?? task.title ?? kind
          const by = row?.outgoing ? COPY.reply : row?.kind === 'group' ? row.sender : undefined
          return (
            <li key={task.id}>
              <button
                type="button"
                className="agent-wb-row agent-wb-row-main"
                data-workbench-topic={task.id}
                onClick={() => shell.choose(task.id)}>
                <span className="agent-wb-row-text">
                  <span className="agent-wb-row-title">
                    <VisibleText text={title || AGENT_SPACE_COPY.untitled} />
                  </span>
                  {row && (
                    <span className="agent-inbox-preview">
                      <VisibleText text={by ? `${by} · ${row.preview}` : row.preview} />
                    </span>
                  )}
                  <span className="agent-wb-row-meta">
                    {kind && kind !== title && <span>{kind}</span>}
                    {showOwner && <VisibleText text={ownerName(agents, agentId)} />}
                    <time dateTime={receivedAt}>{relativeTime(receivedAt, new Date(shell.now))}</time>
                  </span>
                </span>
                {row && <InboxStatus status={row.status} />}
                <Icon icon={ChevronRightGlyph} size={14} />
              </button>
            </li>
          )
        })}
      </ul>
      {topics.length > OVERVIEW_ROWS && (
        <Button variant="ghost" className="work-overview-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? AGENT_SPACE_COPY.collapse : AGENT_SPACE_COPY.more(topics.length - OVERVIEW_ROWS)}
        </Button>
      )}
    </section>
  )
}

function InboxStatus({ status }: { status: LarkConversationPreview['status'] }) {
  if (status === 'available' || status === 'sent') return null
  const tone = status === 'draft' || status === 'unknown' ? 'warn' : status === 'unavailable' ? 'failed' : 'neutral'
  return <StatusWord tone={tone}>{COPY[status]}</StatusWord>
}
