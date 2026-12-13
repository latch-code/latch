import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { sourceCrumb } from './handoffs/model.ts'
import { defineCopy } from './core/i18n.ts'

const COPY = defineCopy(
  {
    untitled: '未命名会话',
  },
  {
    untitled: 'Untitled session',
  },
)

/** Where a session came from, as its one 「来自 …」 line says it. */
export type SessionSource =
  /** Handed off from another session; `title` only while this device lists it. */
  | { kind: 'handoff'; sessionId: string; title?: string; listed: boolean }
  /** Forked from another session; the fork keeps the source's title, a link only while it is listed. */
  | { kind: 'fork'; sessionId: string; title: string; listed: boolean }
  /** A scheduled run of 我的 Agent: the schedule's name and whose it is. */
  | { kind: 'schedule'; automationId: string; title: string; owner: string }

/**
 * The one source of a session, in this order: a handoff, a fork, a schedule. A schedule this device is not given is
 * not named. Shared by the session header and the board's cards.
 */
export function sessionSource(
  snapshot: Pick<AppSnapshot, 'handoffs' | 'tasks' | 'automations' | 'catalog'>,
  task: Pick<TaskSummary, 'id' | 'forkOf' | 'automationId'>,
): SessionSource | undefined {
  const handed = snapshot.catalog?.features?.handoffs ? sourceCrumb(snapshot, task.id) : undefined
  if (handed)
    return { kind: 'handoff', sessionId: handed.sourceId, ...(handed.title ? { title: handed.title } : {}), listed: !!handed.title }
  // A conversation that moved to another Harness is still itself: it has no source to name.
  if (task.forkOf && !task.forkOf.moved) {
    const listed = snapshot.tasks.find(item => item.id === task.forkOf!.taskId)
    return {
      kind: 'fork',
      sessionId: task.forkOf.taskId,
      title: (listed ? listed.title : task.forkOf.title) || COPY.untitled,
      listed: listed !== undefined,
    }
  }
  const schedule = task.automationId ? snapshot.automations?.find(item => item.id === task.automationId) : undefined
  // Every schedule names its Agent; one from before that rule was rebased onto its Agent by the Host.
  if (schedule?.customAgentId) return { kind: 'schedule', automationId: schedule.id, title: schedule.name, owner: schedule.customAgentId }
  return undefined
}
