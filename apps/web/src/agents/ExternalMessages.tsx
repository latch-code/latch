import { useState } from 'react'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Count, Icon, MessageGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { ownerName, topicOwner } from './chat.ts'
import { listedAgents } from './model.ts'
import { OVERVIEW_ROWS } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy({ heading: '外部消息' }, { heading: 'External messages' })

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
export function ExternalMessages({
  shell,
  topics,
  showOwner = false,
}: {
  shell: ShellState
  topics: ReturnType<typeof externalTopics>
  showOwner?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  if (topics.length === 0) return null
  const agents = listedAgents(shell.snapshot)
  return (
    <section aria-label={COPY.heading}>
      <header className="work-overview-group-heading">
        <Icon icon={MessageGlyph} size={16} />
        <h3>{COPY.heading}</h3>
        <Count value={topics.length} />
      </header>
      <ul className="work-overview-list">
        {(expanded ? topics : topics.slice(0, OVERVIEW_ROWS)).map(({ task, receivedAt, agentId }) => (
          <li key={task.id}>
            <button
              type="button"
              className="agent-wb-row agent-wb-row-main"
              data-workbench-topic={task.id}
              onClick={() => shell.choose(task.id)}>
              <span className="agent-wb-row-text">
                <span className="agent-wb-row-title">
                  <VisibleText text={task.title || AGENT_SPACE_COPY.untitled} />
                </span>
                <span className="agent-wb-row-meta">
                  {showOwner && <VisibleText text={ownerName(agents, agentId)} />}
                  <time dateTime={receivedAt}>{relativeTime(receivedAt, new Date(shell.now))}</time>
                </span>
              </span>
              <Icon icon={ChevronRightGlyph} size={14} />
            </button>
          </li>
        ))}
      </ul>
      {topics.length > OVERVIEW_ROWS && (
        <Button variant="ghost" className="work-overview-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? AGENT_SPACE_COPY.collapse : AGENT_SPACE_COPY.more(topics.length - OVERVIEW_ROWS)}
        </Button>
      )}
    </section>
  )
}
