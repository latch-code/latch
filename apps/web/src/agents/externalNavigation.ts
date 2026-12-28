import { useCallback, useMemo, useState } from 'react'
import type { AppSnapshot, LarkConversationPreview, TaskSummary } from '@latch-code/protocol'
import { externalTopics, groupExternalTopics } from './ExternalMessages.tsx'
import { useLarkConversations } from './useAgentData.ts'
import { useUnifiedSeen, type SeenMarks } from './unifiedFeed.ts'

export type ExternalGroup = ReturnType<typeof groupExternalTopics>[number]

/** Keep the group in the list at its latest activity, even when a link opens an earlier topic. */
export function indexConversations(groups: ExternalGroup[]) {
  const byOwner = new Map<string, ExternalGroup[]>()
  const bySession = new Map<string, ExternalGroup>()
  const previews = new Map<string, LarkConversationPreview>()
  for (const group of groups) {
    const siblings = byOwner.get(group.agentId)
    if (siblings) siblings.push(group)
    else byOwner.set(group.agentId, [group])
    for (const topic of group.topics) {
      bySession.set(topic.task.id, group)
      if (topic.preview) previews.set(topic.task.id, topic.preview)
    }
  }
  return { groups, byOwner, bySession, previews }
}

/** Panel, overview, keyboard navigation and the open topic share one private read per Host revision. */
export function useExternalNavigation(snapshot: AppSnapshot, enabled: boolean, visibleId: string | undefined) {
  const allowed = snapshot.device.dataScope === 'all' && snapshot.device.scopes.includes('view')
  const { tasks, pluginTopics, sourceReplyAttention } = snapshot
  const topics = useMemo(() => externalTopics(snapshot), [allowed, tasks, pluginTopics, snapshot.customAgents, snapshot.generalAgent])
  const { conversations, loading, failed, reload } = useLarkConversations(snapshot, enabled && topics.length > 0)
  const index = useMemo(
    () => indexConversations(groupExternalTopics(topics, conversations, sourceReplyAttention)),
    [topics, conversations, sourceReplyAttention],
  )
  const active = visibleId && allowed ? index.bySession.get(visibleId)?.topics.find(item => item.task.id === visibleId) : undefined
  const host = snapshot.host?.hostId
  const scope = host && allowed ? host + '.' + snapshot.device.id : undefined
  const [read, setRead] = useState<{ sessionId: string; at: string | null; scope: string }>()
  const markExternalUnread = (id: string) => {
    if (scope && index.bySession.has(id)) setRead({ sessionId: id, at: null, scope })
  }
  const sessionId = active?.task.id
  const at = active?.receivedAt
  const confirm = useCallback(() => {
    if (sessionId && at && scope) setRead({ sessionId, at, scope })
  }, [sessionId, at, scope])
  // One topic becoming visible must not acknowledge its siblings or the Agent's 1:1 chat.
  const seen: SeenMarks = useUnifiedSeen(
    scope,
    read?.scope === scope ? read?.sessionId : undefined,
    read?.scope === scope ? read?.at : undefined,
    'external',
  )
  const markVisible = active && active.receivedAt > (seen.seen[active.task.id] ?? seen.baseline) ? confirm : undefined
  return { external: { loading, failed, reload, ...index, seen, markVisible }, markExternalUnread }
}

/** Search hits keep their exact message. Sequential navigation visits each conversation once. */
export function conversationRows(tasks: TaskSummary[], index: ReadonlyMap<string, ExternalGroup>, selectedId: string | null) {
  if (!index.size) return tasks
  const listed = new Set<string>()
  return tasks.flatMap(task => {
    const group = index.get(task.id)
    if (!group) return [task]
    if (listed.has(group.key)) return []
    listed.add(group.key)
    return [(group.topics.find(item => item.task.id === selectedId) ?? group.topics[0]!).task]
  })
}
