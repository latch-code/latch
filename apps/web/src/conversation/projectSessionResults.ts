import {
  CODE_SESSION_INSPECT_PARTS,
  CODE_SESSION_INSPECT_RESULT_SOURCE,
  type CodeSessionInspectPart,
  type SessionSourceVersion,
  PROJECT_SESSIONS_LIMIT,
  PROJECT_SESSIONS_RESULT_SOURCE,
  type Message,
} from '@latch-code/protocol'
import { sessionReadKind } from './toolTitles.ts'
import { shownToolOutput } from '../conversation.ts'

export const isProjectSessionResult = (row: Message) =>
  row.role === 'tool' && row.state === 'completed' && sessionReadKind(row.toolName) !== undefined

interface Result {
  messageId: string
  partial: boolean
  projectId?: string
  sessionIds: string[]
  hasMore?: true
  inspection?: { part: CodeSessionInspectPart; updatedAt: string; runId?: string; excerpt?: string }
}

/** A run can change within one timestamp. Older receipts lack a run id and remain readable by date. */
type ReadVersion = Pick<SessionSourceVersion, 'updatedAt' | 'runId'>
export function inspectionChanged(task: ReadVersion, inspected: ReadVersion) {
  return (inspected.runId !== undefined && inspected.runId !== task.runId) || Date.parse(task.updatedAt) !== Date.parse(inspected.updatedAt)
}

const resultCache = new WeakMap<Message, Result | null>()

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256

function readResult(message: Message): Result | null {
  if (!isProjectSessionResult(message)) return null
  const output = shownToolOutput(message)
  if (output.length > 24_000) return null
  try {
    const result: unknown = JSON.parse(output)
    if (!result || typeof result !== 'object' || !('source' in result) || !('status' in result)) return null
    const common = { messageId: message.id, partial: 'partial' in result && result.partial === true, sessionIds: [] as string[] }
    if (sessionReadKind(message.toolName) === 'inspect') {
      const runId = 'runId' in result ? result.runId : undefined
      if (
        result.source !== CODE_SESSION_INSPECT_RESULT_SOURCE
        || result.status !== 'ok'
        || !('project' in result)
        || !result.project
        || typeof result.project !== 'object'
        || !('id' in result.project)
        || !isId(result.project.id)
        || !('sessionId' in result)
        || !isId(result.sessionId)
        || !('part' in result)
        || (runId !== undefined && !isId(runId))
        || !('updatedAt' in result)
        || typeof result.updatedAt !== 'string'
        || result.updatedAt.length > 40
        || !Number.isFinite(Date.parse(result.updatedAt))
      )
        return null
      const part = CODE_SESSION_INSPECT_PARTS.find(value => value === result.part)
      if (!part) return null
      return {
        ...common,
        projectId: result.project.id,
        sessionIds: [result.sessionId],
        inspection: {
          part,
          updatedAt: result.updatedAt,
          ...(runId ? { runId } : {}),
          ...(part === 'summary' && 'summary' in result && typeof result.summary === 'string'
            ? { excerpt: result.summary.slice(0, 600) }
            : {}),
        },
      }
    }
    if (result.source !== PROJECT_SESSIONS_RESULT_SOURCE) return null
    if (result.status === 'choose-project') return common
    if (result.status !== 'ok' || !('project' in result) || !('sessions' in result) || !Array.isArray(result.sessions)) return null
    const project: unknown = result.project
    if (!project || typeof project !== 'object' || !('id' in project) || !isId(project.id)) return null
    const ids = new Set<string>()
    const sessions: readonly unknown[] = result.sessions
    if (sessions.length > PROJECT_SESSIONS_LIMIT) common.partial = true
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
  return results
}

/** Collect first, limit last. Re-reading a list must never replace what this turn actually inspected. */
export function inlineSessionResults(messages: readonly Message[]) {
  const results = projectSessionResults(messages)
  const opened = new Map<string, Set<string>>()
  type Card = Result & { additional?: true; summaryOnly?: true }
  const cards = new Map<number, Card>()
  const lists = new Map<string | undefined, number>()
  for (let index = results.length - 1; index >= 0; index--) {
    const entry = results[index]
    if (!entry.inspection || !entry.projectId) {
      const first = lists.get(entry.projectId)
      const prior = first === undefined ? undefined : cards.get(first)
      if (!prior) {
        lists.set(entry.projectId, index)
        cards.set(index, entry)
        continue
      }
      const ids = [...new Set([...prior.sessionIds, ...entry.sessionIds])]
      cards.set(first!, {
        ...prior,
        sessionIds: ids.slice(0, PROJECT_SESSIONS_LIMIT),
        partial: entry.partial || prior.partial,
        ...(entry.hasMore || ids.length > PROJECT_SESSIONS_LIMIT ? { hasMore: true as const } : {}),
      })
      continue
    }
    const seen = opened.get(entry.projectId) ?? new Set<string>()
    const id = entry.sessionIds[0]
    if (seen.has(id)) continue
    seen.add(id)
    opened.set(entry.projectId, seen)
    cards.set(index, entry)
  }
  for (const [project, index] of lists) {
    const ids = project && opened.get(project)
    if (!ids) continue
    const entry = cards.get(index)!
    if (!entry.sessionIds.length) continue
    const sessionIds = entry.sessionIds.filter(id => !ids.has(id))
    if (!sessionIds.length && !entry.partial && !entry.hasMore) cards.delete(index)
    else cards.set(index, { ...entry, sessionIds, additional: true, ...(!sessionIds.length ? { summaryOnly: true as const } : {}) })
  }
  const chosen = [...cards].toSorted(([, a], [, b]) => Number(!!b.inspection) - Number(!!a.inspection)).slice(0, 3)
  return chosen
    .toSorted(([a], [b]) => a - b)
    .map(([, entry], i): Card => (cards.size > chosen.length && i === chosen.length - 1 ? { ...entry, hasMore: true } : entry))
}

/** Carry only the answer selected by ID. Source project IDs stay on this device to check the destination. */
export function answerExcerpt(messages: readonly Message[], messageId: string) {
  const end = messages.findIndex(m => m.id === messageId && m.role === 'assistant' && (!m.state || m.state === 'completed'))
  const message = messages[end]
  if (!message?.text.trim()) return undefined
  const before = messages.slice(0, end)
  const start = before.findLastIndex(m => m.role === 'user' && !m.steered)
  const projects = new Set(projectSessionResults(before.slice(start + 1)).flatMap(result => (result.projectId ? [result.projectId] : [])))
  return {
    text: message.text,
    ...(projects.size === 1 ? { projectId: [...projects][0] } : projects.size > 1 ? { mixedProjects: true as const } : {}),
  }
}

interface SessionEvidence {
  sessionId: string
  projectId: string
  inspection: Result['inspection']
}

/** A later listing must never erase a targeted read, or turn an uninspected session into a checked source. */
export function currentTurnEvidence(messages: readonly Message[] | undefined) {
  const start = messages?.findLastIndex(message => message.role === 'user' && !message.steered) ?? -1
  const results = messages && start >= 0 ? projectSessionResults(messages.slice(start + 1)) : []
  const bySource = new Map<string, SessionEvidence>()
  for (const { projectId, sessionIds, inspection } of results) {
    if (!projectId) continue
    for (const sessionId of sessionIds) {
      const key = JSON.stringify([projectId, sessionId])
      if (inspection || !bySource.has(key)) bySource.set(key, { projectId, sessionId, inspection })
    }
  }
  const sources = [...bySource.values()].toSorted((a, b) => Number(!!b.inspection) - Number(!!a.inspection))
  return {
    sources: sources.slice(0, PROJECT_SESSIONS_LIMIT),
    truncated: sources.length > PROJECT_SESSIONS_LIMIT || results.some(r => r.partial || r.hasMore),
  }
}
