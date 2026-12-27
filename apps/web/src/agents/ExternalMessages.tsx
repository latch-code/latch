import { useMemo, useState } from 'react'
import type { AppSnapshot, LarkConversationPreview, TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Count, Icon, MessageGlyph, StatusWord, ValuePicker } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, plural, useLocale } from '../core/i18n.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import { relativeTime } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { agentIndex } from './agentIndex.ts'
import { topicOwner } from './chat.ts'
import { AgentAvatar } from './AgentAvatar.tsx'
import { findAgent, listedAgentMap, readsAgents } from './model.ts'
import { OVERVIEW_ROWS } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy(
  {
    heading: '外部消息',
    lark: '飞书对话',
    privateChat: '飞书私聊',
    group: '飞书群',
    reply: '回复',
    draft: '待审',
    sending: '发送中',
    unknown: '送达待核对',
    unavailable: '未发送',
    rejected: '已拒绝',
    expired: '已过期',
    draftCount: (count: number) => plural(count, { other: '{n} 条待审' }),
    unknownCount: (count: number) => plural(count, { other: '{n} 条待核对' }),
    topics: (count: number) => plural(count, { other: '{n} 个话题' }),
    switchTopic: '切换话题',
    unread: '未读',
    receivedBy: (name: string) => `由 ${name} 接待`,
    retry: '重新读取对话',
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
    draftCount: (count: number) => plural(count, { one: '{n} needs review', other: '{n} need review' }),
    unknownCount: (count: number) => plural(count, { one: '{n} to check', other: '{n} to check' }),
    topics: (count: number) => plural(count, { one: '{n} topic', other: '{n} topics' }),
    switchTopic: 'Switch topic',
    unread: 'Unread',
    receivedBy: (name: string) => `Handled by ${name}`,
    retry: 'Reload conversations',
  },
)

// History keeps its original owner. Only a current recipient has an inbox.
export function externalTopics(snapshot: AppSnapshot) {
  const topics: { task: TaskSummary; receivedAt: string; agentId: string }[] = []
  if (!snapshot.pluginTopics?.length || !readsAgents(snapshot) || !snapshot.device.scopes.includes('view')) return topics
  const agents = listedAgentMap(snapshot)
  if (!agents?.size) return topics
  const { tasks } = agentIndex(snapshot)
  for (const { sessionId, receivedAt } of snapshot.pluginTopics) {
    const task = tasks.get(sessionId)
    if (!task || task.archived) continue
    const agentId = topicOwner(task)
    if (agentId && agents.has(agentId)) topics.push({ task, receivedAt, agentId })
  }
  return topics.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || a.task.id.localeCompare(b.task.id))
}

type Topics = ReturnType<typeof externalTopics>
type Counts = { draftCount: number; unknownCount: number }
type InboxTopic = Topics[number] & Counts & { preview?: LarkConversationPreview }
type Conversation = Counts & {
  key: string
  agentId: string
  title: string
  kind?: LarkConversationPreview['kind']
  topics: InboxTopic[]
}

/** Keep each original topic as the unit of work. Titles, sender names and preview text are never identity. */
export function groupExternalTopics(
  topics: Topics,
  previews: readonly LarkConversationPreview[],
  attention?: AppSnapshot['sourceReplyAttention'],
) {
  const byId = new Map(previews.map(item => [item.sessionId, item]))
  const drafts = new Map<string, number>()
  for (const row of attention ?? []) drafts.set(row.sessionId, (drafts.get(row.sessionId) ?? 0) + 1)
  const groups = new Map<string, Conversation>()
  for (const topic of topics) {
    const { task, agentId } = topic
    const preview = byId.get(task.id)
    const kind = preview?.kind
    const key = preview?.conversationId ? `lark:${agentId}:${preview.conversationId}` : `topic:${task.id}`
    let group = groups.get(key)
    const name = preview?.title?.trim() || (kind === 'private' ? preview?.sender?.trim() : undefined)
    if (!group) {
      group = { key, agentId, kind, title: name || task.title || AGENT_SPACE_COPY.untitled, topics: [], draftCount: 0, unknownCount: 0 }
      groups.set(key, group)
    }
    const draftCount = drafts.get(task.id) ?? (preview?.status === 'draft' ? 1 : 0)
    const unknownCount = preview?.unknownCount ?? (preview?.status === 'unknown' ? 1 : 0)
    group.draftCount += draftCount
    group.unknownCount += unknownCount
    group.topics.push({ ...topic, draftCount, unknownCount, ...(preview ? { preview } : {}) })
  }
  return Array.from(groups.values())
}

function channel(kind: LarkConversationPreview['kind']) {
  return kind === 'private' ? COPY.privateChat : kind === 'group' ? COPY.group : undefined
}

// The inbox button opens only its newest topic. Never hide work in an older topic, a
// collapsed conversation, or a row whose status already describes an outgoing reply.
export function visibleInboxRuns(groups: readonly Conversation[], running: readonly TaskSummary[], stopping: ReadonlySet<string>) {
  if (!running.length || !groups.length) return undefined
  const visible = new Set<string>()
  for (const group of groups.slice(0, OVERVIEW_ROWS)) {
    const latest = group.topics[0]
    if (!latest || group.draftCount || group.unknownCount || stopping.has(latest.task.id)) continue
    if (latest.preview && (latest.preview.outgoing || latest.preview.status !== 'available')) continue
    const { id, runId } = latest.task
    if (running.some(task => task.id === id && task.runId === runId && task.status === 'running')) visible.add(id)
  }
  return visible.size ? visible : undefined
}

export function ExternalMessages({
  shell,
  owner: agentId,
  showOwner = false,
  running,
}: {
  shell: ShellState
  owner?: string
  showOwner?: boolean
  running?: ReadonlySet<string> | undefined
}) {
  const now = useMinuteClock()
  const [expanded, setExpanded] = useState(false)
  const inbox = shell.external
  const groups = agentId ? inbox?.byOwner.get(agentId) : inbox?.groups
  if (!groups?.length) return null
  const { loading, failed, reload } = inbox
  const heading = !loading && groups.every(group => group.topics[0]?.preview) ? COPY.lark : COPY.heading
  return (
    <section className="agents-external-section" aria-label={heading}>
      <header className="work-overview-group-heading">
        <Icon icon={MessageGlyph} size={16} />
        <h3>{heading}</h3>
        <Count value={groups.length} />
        {failed && (
          <Button size="xs" variant="ghost" onClick={reload}>
            {COPY.retry}
          </Button>
        )}
      </header>
      <ul className="work-overview-list agent-inbox-list" data-loading={loading ? '' : undefined}>
        {(expanded ? groups : groups.slice(0, OVERVIEW_ROWS)).map(group => {
          const { agentId, title } = group
          const { task, receivedAt, preview: row } = group.topics[0]!
          const owner = findAgent(shell.snapshot, agentId)
          if (!owner) return null
          const kind = channel(group.kind)
          const by = row?.outgoing ? COPY.reply : row?.kind === 'group' ? row.sender : undefined
          return (
            <li key={group.key}>
              <button
                type="button"
                className="agent-wb-row agent-wb-row-main agent-inbox-row"
                data-workbench-topic={task.id}
                onClick={() => shell.choose(task.id)}>
                {showOwner && <AgentAvatar avatar={owner.avatar} size={24} />}
                <span className="agent-wb-row-text">
                  <span className="agent-inbox-row-head">
                    <span className="agent-wb-row-title">
                      <VisibleText text={title} />
                    </span>
                    <span className="agent-wb-row-meta agent-inbox-row-meta">
                      {kind && kind !== title && <span>{kind}</span>}
                      {showOwner && (
                        <span>
                          <VisibleText text={owner.name} />
                        </span>
                      )}
                      {group.topics.length > 1 && <span>{COPY.topics(group.topics.length)}</span>}
                      <time dateTime={receivedAt}>{relativeTime(receivedAt, new Date(now))}</time>
                    </span>
                  </span>
                  {(row || loading) && (
                    <span className="agent-inbox-preview" data-empty={!row ? '' : undefined}>
                      {row ? <VisibleText text={by ? `${by} · ${row.preview}` : row.preview} /> : '\u00A0'}
                    </span>
                  )}
                </span>
                {running?.has(task.id) ? (
                  <StatusWord tone="running">{AGENT_SPACE_COPY.running}</StatusWord>
                ) : (
                  <InboxStatus counts={group} status={row?.status} />
                )}
                <Icon icon={ChevronRightGlyph} size={14} />
              </button>
            </li>
          )
        })}
      </ul>
      {groups.length > OVERVIEW_ROWS && (
        <Button variant="ghost" className="work-overview-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? AGENT_SPACE_COPY.collapse : AGENT_SPACE_COPY.more(groups.length - OVERVIEW_ROWS)}
        </Button>
      )}
    </section>
  )
}

function InboxStatus({ counts, status }: { counts: Counts; status: LarkConversationPreview['status'] | undefined }) {
  const { draftCount, unknownCount } = counts
  if (draftCount || unknownCount)
    return (
      <span className="external-pending">
        {draftCount > 0 && <StatusWord tone="warn">{draftCount === 1 ? COPY.draft : COPY.draftCount(draftCount)}</StatusWord>}
        {unknownCount > 0 && <StatusWord tone="warn">{unknownCount === 1 ? COPY.unknown : COPY.unknownCount(unknownCount)}</StatusWord>}
      </span>
    )
  if (!status || status === 'available' || status === 'sent') return null
  return <StatusWord tone={status === 'unavailable' ? 'failed' : 'neutral'}>{COPY[status]}</StatusWord>
}

/** Route chips and deep links land on the selected topic, even when the newest topic in the inbox differs. */
export function ExternalConversationHeader({ shell, sessionId }: { shell: ShellState; sessionId: string }) {
  const { snapshot, external } = shell
  const group = external?.bySession.get(sessionId)
  if (!group || !snapshot.device.scopes.includes('view') || snapshot.device.dataScope !== 'all') return null
  const { failed, reload } = external
  const kind = channel(group.kind) ?? (group.topics[0]?.preview ? COPY.lark : COPY.heading)
  const owner = findAgent(snapshot, group.agentId)
  if (!owner) return null
  return (
    <section className="external-conversation" aria-label={kind}>
      <Icon icon={MessageGlyph} size={16} />
      <div className="external-conversation-label">
        <strong>
          <VisibleText text={group.title} />
        </strong>
        <span>
          <VisibleText text={`${kind} · ${COPY.receivedBy(owner.name)}`} />
        </span>
      </div>
      {failed && (
        <Button size="xs" variant="ghost" onClick={reload}>
          {COPY.retry}
        </Button>
      )}
      {group.topics.length > 1 && <TopicPicker shell={shell} group={group} sessionId={sessionId} />}
    </section>
  )
}

function TopicPicker({ shell, group, sessionId }: { shell: ShellState; group: Conversation; sessionId: string }) {
  const { seen, baseline } = shell.external.seen
  const locale = useLocale()
  const minute = Math.floor(useMinuteClock() / 60_000)
  const options = useMemo(
    () =>
      group.topics.map(topic => ({
        value: topic.task.id,
        label: escapeHiddenCharacters(topic.task.title || topic.preview?.preview || AGENT_SPACE_COPY.untitled),
        description: (
          <span className="external-topic-detail">
            {topic.task.id !== sessionId && topic.receivedAt > (seen[topic.task.id] ?? baseline) && <strong>{COPY.unread}</strong>}
            <span>{relativeTime(topic.receivedAt, new Date(minute * 60_000))}</span>
            <InboxStatus counts={topic} status={topic.preview?.status} />
          </span>
        ),
      })),
    [group.topics, minute, locale, baseline, seen, sessionId],
  )
  const active = options.find(option => option.value === sessionId)
  return (
    <ValuePicker
      label={COPY.switchTopic}
      value={sessionId}
      valueText={[COPY.topics(group.topics.length), active?.label].filter(Boolean).join(' · ')}
      className="external-topics"
      align="end"
      width="md"
      searchable={group.topics.length > 8}
      lazy
      options={options}
      onValueChange={id => shell.choose(id)}
    />
  )
}
