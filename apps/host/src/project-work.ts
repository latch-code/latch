import { AppError } from '@latch-code/sdk'
import { PROJECT_MULTILINE, PROJECT_LEDGER_TEXT_LIMIT, WORK_ITEM_LIMITS, type TaskSummary } from '@latch-code/protocol'
import { z } from 'zod'
import { checkedPrompt, checkedTitle, newWorkItemId, type WorkItemRecord, type WorkItemStore } from './work-items.ts'

/** This field comes from the Host ledger only and does not consume a public handoff decision slot. */
export const projectWorkDecision = z.strictObject({
  id: z.string().regex(/^D-\d{2,3}$/u),
  choice: z.string().min(1).max(PROJECT_LEDGER_TEXT_LIMIT).regex(PROJECT_MULTILINE),
})

/** Kept with the handoff intent. Only the Host can reserve an ID or nominate an existing item. */
export interface ProjectWorkIntent {
  itemId: string
  revision?: number
  title: string
  decision?: z.infer<typeof projectWorkDecision>
}

export function dispatchDecisions(work: ProjectWorkIntent | undefined, additional: string[] = []) {
  const decision = work?.decision
  if (!decision) return additional
  const marker = '[' + decision.id + '] ' + decision.choice
  return [marker, ...additional.filter(line => line !== marker)]
}

export interface ProjectWorkResult {
  intent: ProjectWorkIntent
  projectId: string
  sourceSessionId: string
  handoffId: string
  sessionId: string
  requirements: string
  harnessId: string
  worktree: boolean
  private: boolean
}

const notAvailable = () => new AppError(409, 'project-item-unavailable', '待办不属于当前项目、已经结束或已更新，请重新选择。')

export async function prepareProjectWork(
  store: WorkItemStore,
  projectId: string,
  requirements: string,
  itemId: string | undefined,
  read: (id: string) => Promise<TaskSummary>,
  dispatched: ReadonlySet<string>,
): Promise<ProjectWorkIntent> {
  checkedPrompt(requirements)
  if (!itemId) {
    if (store.list().length >= WORK_ITEM_LIMITS.items) throw new AppError(409, 'item-limit', '待办已满，请先整理再派发。')
    const title = checkedTitle(
      Array.from(requirements.replace(/[\p{Cc}\p{Z}]+/gu, ' ').trim())
        .slice(0, 60)
        .join(''),
    )
    return { itemId: newWorkItemId(), title }
  }
  const record = store.get(itemId)
  if (
    !record
    || record.closedAt
    || record.sessionIds.length >= WORK_ITEM_LIMITS.sessions
    || (!record.sessionIds.length && record.projectId !== projectId)
    || (record.private && (!record.sessionIds.length || record.sessionIds.some(id => !dispatched.has(id))))
  )
    throw notAvailable()
  // A saved project on an item is a suggestion. Verify every actual member, never a convenient first match.
  const members = await Promise.all(record.sessionIds.map(id => read(id).catch(() => undefined)))
  if (members.some(task => task?.workspaceId !== projectId || (task.agentPrivate && !dispatched.has(task.id)))) throw notAvailable()
  return { itemId, revision: record.revision, title: record.title }
}

export function assertProjectWork(store: WorkItemStore, intent: ProjectWorkIntent) {
  if (intent.revision !== undefined && store.get(intent.itemId)?.revision !== intent.revision) throw notAvailable()
}

/** Join on execution evidence only. Replaying after a crash is harmless, including a manually regrouped session. */
export async function joinProjectWork(store: WorkItemStore, input: ProjectWorkResult, change: (item: WorkItemRecord) => void) {
  const { intent, sessionId } = input
  const joined = await store.transact<WorkItemRecord | undefined>((draft, at) => {
    const current = draft.items.get(intent.itemId)
    const held = [...draft.items.values()].find(item => item.sessionIds.includes(sessionId))
    if (held) return { result: held.id === intent.itemId ? held : undefined, changed: false }
    if (intent.revision !== undefined) {
      if (!current || current.revision !== intent.revision || current.closedAt || current.sessionIds.length >= WORK_ITEM_LIMITS.sessions)
        return { result: undefined, changed: false }
      current.sessionIds.push(sessionId)
      current.dispatchedSessionIds = [...(current.dispatchedSessionIds ?? []), sessionId]
      current.revision++
      current.updatedAt = at
      if (input.private) current.private = true
      return { result: current, changed: true }
    }
    if (current || draft.items.size >= WORK_ITEM_LIMITS.items) return { result: undefined, changed: false }
    const item: WorkItemRecord = {
      id: intent.itemId,
      title: checkedTitle(intent.title),
      prompt: checkedPrompt(input.requirements),
      projectId: input.projectId,
      harnessId: input.harnessId,
      worktree: input.worktree ? 'new' : 'project',
      dispatchedFrom: { sessionId: input.sourceSessionId, handoffId: input.handoffId },
      sessionIds: [sessionId],
      dispatchedSessionIds: [sessionId],
      ...(input.private ? { private: true } : {}),
      startScope: 'files',
      titleScope: 'files',
      createdAt: at,
      updatedAt: at,
      revision: 1,
    }
    draft.items.set(item.id, item)
    return { result: item, changed: true }
  })
  if (joined) change(joined)
  return !!joined
}
