import { createContext, memo, useContext, type MouseEvent } from 'react'
import type { Approval, Message } from '@latch-code/protocol'
import { ProjectSessionRow } from '../agents/ProjectWork.tsx'
import { PROJECT_WORK_COPY as COPY, projectSourceTask, type ProjectSessionSource, type ProjectWorkIndex } from '../agents/projectWork.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { inlineSessionResults, inspectionChanged } from './projectSessionResults.ts'

const labels = defineCopy(
  {
    summary: '摘要',
    changes: '改动',
    recent_turns: '最近对话',
    stale: '来源已有更新，这条回答保留了当时的依据。',
    basis: '本次依据',
    listed: '仅列出',
    other: '其他匹配',
    asOf: '截至',
  },
  {
    summary: 'Summary',
    changes: 'Changes',
    recent_turns: 'Recent turns',
    stale: 'The source has changed since this answer.',
    basis: 'Sources for this answer',
    listed: 'Listed only',
    other: 'Other matches',
    asOf: 'As of',
  },
)

export interface ProjectSessionContextValue {
  index: ProjectWorkIndex
  approvals: ReadonlyMap<string, Approval>
  stopping: ReadonlySet<string>
  connected: boolean
  now: number
  onOpen: (source: ProjectSessionSource, control: HTMLButtonElement, anchor: string) => void
}

export const ProjectSessionContext = createContext<ProjectSessionContextValue | undefined>(undefined)

export const ProjectSessionSources = memo(function ProjectSessionSources({ replies }: { replies: readonly Message[] }) {
  const locale = useLocale()
  const context = useContext(ProjectSessionContext)
  if (!context) return null
  const { index, approvals, stopping, connected, now, onOpen } = context
  return inlineSessionResults(replies).map(result => {
    const anchor = `project-session-result:${result.messageId}`
    const { projectId, inspection } = result
    const project = projectId === 'default' ? index.defaultProject : projectId ? index.projects.get(projectId) : undefined
    const tasks =
      projectId && connected ? result.sessionIds.flatMap(sessionId => projectSourceTask(index, { projectId, sessionId }) ?? []) : []
    const inspectedAt =
      inspection && tasks.length > 0
        ? labels[inspection.part]
          + ' · '
          + labels.asOf
          + ' '
          + new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(
            Date.parse(inspection.updatedAt),
          )
        : undefined
    const note = !connected
      ? COPY.sourcesOffline
      : !projectId
        ? COPY.chooseInChat
        : !project || (result.sessionIds.length && !tasks.length)
          ? COPY.missingSources
          : !tasks.length && !result.summaryOnly
            ? COPY.noSources
            : undefined
    return (
      <section
        className="project-work-sources"
        data-read={inspection ? 'inspected' : result.additional ? 'listed' : undefined}
        key={result.messageId}
        aria-label={COPY.sources}
        data-message-id={anchor}
        tabIndex={-1}>
        <header className="project-work-sources-heading">
          <h3>{inspection ? labels.basis : result.summaryOnly ? labels.other : result.additional ? labels.listed : COPY.sources}</h3>
          {project && (
            <span>
              <VisibleText text={project.name} />
            </span>
          )}
        </header>
        {inspection && tasks[0] && inspectionChanged(tasks[0], inspection) && <p className="collab-warn">{labels.stale}</p>}
        {note && <p className="project-work-note">{note}</p>}
        {tasks.length > 0 && projectId && (
          <ul className="project-session-list">
            {tasks.map(task => (
              <li key={task.id}>
                <ProjectSessionRow
                  task={task}
                  stamp={inspection && inspectedAt ? { at: inspection.updatedAt, label: inspectedAt } : undefined}
                  hasApproval={approvals.has(task.id)}
                  stopping={stopping.has(task.id)}
                  now={now}
                  live={connected}
                  onOpen={(event: MouseEvent<HTMLButtonElement>) => onOpen({ projectId, sessionId: task.id }, event.currentTarget, anchor)}
                />
              </li>
            ))}
          </ul>
        )}
        {connected && (result.partial || Boolean(project && tasks.length && tasks.length < result.sessionIds.length)) && (
          <p className="project-work-note">{COPY.partial}</p>
        )}
        {connected && result.hasMore && (tasks.length > 0 || (project && result.summaryOnly)) && (
          <p className="project-work-note">{COPY.moreSources}</p>
        )}
      </section>
    )
  })
})
