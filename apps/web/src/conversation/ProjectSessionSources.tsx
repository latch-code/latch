import { createContext, memo, useContext, type MouseEvent } from 'react'
import {
  PROJECT_SESSIONS_LIMIT,
  PROJECT_SESSIONS_RESULT_SOURCE,
  PROJECT_SESSIONS_TOOL_NAME,
  type Approval,
  type Message,
} from '@latch-code/protocol'
import { ProjectSessionRow } from '../agents/ProjectWork.tsx'
import { PROJECT_WORK_COPY as COPY, projectSourceTask, type ProjectSessionSource, type ProjectWorkIndex } from '../agents/projectWork.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLocale } from '../core/i18n.ts'
import { shownToolOutput } from '../conversation.ts'

const toolNames = new Set([
  PROJECT_SESSIONS_TOOL_NAME,
  `mcp__latch-browser__${PROJECT_SESSIONS_TOOL_NAME}`,
  `latch-browser.${PROJECT_SESSIONS_TOOL_NAME}`,
  `latch-browser: ${PROJECT_SESSIONS_TOOL_NAME}`,
])

export const isProjectSessionResult = (row: Message) =>
  row.role === 'tool' && row.state === 'completed' && toolNames.has(row.toolName ?? '')

interface Result {
  messageId: string
  partial: boolean
  projectId?: string
  sessionIds: string[]
  hasMore?: true
}

const resultCache = new WeakMap<Message, Result | null>()

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256

function readResult(message: Message): Result | null {
  if (!isProjectSessionResult(message)) return null
  const output = shownToolOutput(message)
  if (output.length > 24_000) return null
  try {
    const result: unknown = JSON.parse(output)
    if (
      !result
      || typeof result !== 'object'
      || !('source' in result)
      || result.source !== PROJECT_SESSIONS_RESULT_SOURCE
      || !('status' in result)
    )
      return null
    const common = { messageId: message.id, partial: 'partial' in result && result.partial === true, sessionIds: [] as string[] }
    if (result.status === 'choose-project') return common
    if (result.status !== 'ok' || !('project' in result) || !('sessions' in result) || !Array.isArray(result.sessions)) return null
    const project: unknown = result.project
    if (!project || typeof project !== 'object' || !('id' in project) || !isId(project.id)) return null
    const ids = new Set<string>()
    const sessions: readonly unknown[] = result.sessions
    for (const entry of sessions.slice(0, PROJECT_SESSIONS_LIMIT)) {
      if (entry && typeof entry === 'object' && 'sessionId' in entry && isId(entry.sessionId)) ids.add(entry.sessionId)
    }
    return {
      ...common,
      projectId: project.id,
      sessionIds: Array.from(ids),
      ...('hasMore' in result && result.hasMore === true ? { hasMore: true } : {}),
    }
  } catch {
    return null
  }
}

/** Parse only completed tool messages. Streaming assistant text has no authority to create a source link. */
export function projectSessionResults(replies: readonly Message[]): Result[] {
  const results: Result[] = []
  for (const message of replies) {
    if (!isProjectSessionResult(message)) continue
    let result = resultCache.get(message)
    if (result === undefined) {
      result = readResult(message)
      resultCache.set(message, result)
    }
    if (result) results.push(result)
  }
  return results.slice(-3)
}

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
  useLocale()
  const context = useContext(ProjectSessionContext)
  if (!context) return null
  const { index, approvals, stopping, connected, now, onOpen } = context
  return projectSessionResults(replies).map(result => {
    const anchor = `project-session-result:${result.messageId}`
    const { projectId } = result
    const project = projectId === 'default' ? index.defaultProject : projectId ? index.projects.get(projectId) : undefined
    const tasks =
      projectId && connected ? result.sessionIds.flatMap(sessionId => projectSourceTask(index, { projectId, sessionId }) ?? []) : []
    const note = !connected
      ? COPY.sourcesOffline
      : !projectId
        ? COPY.chooseInChat
        : !project || (result.sessionIds.length && !tasks.length)
          ? COPY.missingSources
          : !tasks.length
            ? COPY.noSources
            : undefined
    return (
      <section className="project-work-sources" key={result.messageId} aria-label={COPY.sources} data-message-id={anchor} tabIndex={-1}>
        <header className="project-work-sources-heading">
          <h3>{COPY.sources}</h3>
          {project && (
            <span>
              <VisibleText text={project.name} />
            </span>
          )}
        </header>
        {note && <p className="project-work-note">{note}</p>}
        {tasks.length > 0 && projectId && (
          <ul className="project-session-list">
            {tasks.map(task => (
              <li key={task.id}>
                <ProjectSessionRow
                  task={task}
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
        {connected && result.hasMore && tasks.length > 0 && <p className="project-work-note">{COPY.moreSources}</p>}
      </section>
    )
  })
})
