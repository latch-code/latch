import { Text } from '@codemirror/state'
import { HANDOFF_LIMITS, looksSecret, supportsDelegation, type PersonDispatch } from '@latch-code/protocol'
import { dispatchAt } from '../composer/dispatchDraft.ts'
import { composerGate } from '../core/permissions.ts'
import { defineCopy } from '../core/i18n.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { agentIndex } from './agentIndex.ts'
import { personalChat } from './chat.ts'
import { unreachableWords } from './connection.ts'
import { findAgent } from './model.ts'
import { isWriteId, useRetainedAgentWrites, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'

const COPY = defineCopy(
  {
    confirming: '正在确认它的主对话，请稍后再派。',
    carrying: '它刚换了运行方式。先和它说一句话接上之前的对话，再派活。',
    unavailable: '这位 Agent 现在不可用。',
    closed: '当前主对话不能接收新任务，请先处理对话里的提示。',
    tooLong: '任务太长，请精简到 8 KB 以内（约 2700 个汉字）。',
    acceptanceTooLong: (limit: number) => `验收要求最多 ${limit} 个字。`,
    secret: '验收要求里可能含有凭据，请移除后再派。',
  },
  {
    confirming: 'Its chat is still being confirmed. Try again shortly.',
    carrying: 'It just moved to another Harness. Send it a message to pick up the earlier chat, then start tasks.',
    unavailable: 'This Agent is unavailable now.',
    closed: 'Its chat can’t take new tasks. Resolve the notice there first.',
    tooLong: 'The task is too long. Keep it under 8 KB.',
    acceptanceTooLong: (limit: number) => `Acceptance criteria can be up to ${limit} characters.`,
    secret: 'Remove possible credentials from the acceptance criteria first.',
  },
)

type DispatchShell = Pick<ShellState, 'access' | 'catalog' | 'connection' | 'snapshot'>

export const usableProjects = (shell: Pick<ShellState, 'catalog'>) => (shell.catalog?.workspaces ?? []).filter(item => !item.unavailable)

/**
 * Whether this device may start a task for this Agent with its own press. Absent where it never could: the switch is off,
 * the Agent works elsewhere, its Harness takes no such work, or the device lacks the rights of a message in its chat.
 * `reason`: why it has to wait now. The Host decides; this only keeps a press from being offered that it would refuse.
 */
export function directDispatch(shell: DispatchShell, owner: string): { reason?: string } | undefined {
  const { access, catalog, connection, snapshot } = shell
  const agent = findAgent(snapshot, owner)
  if (
    !catalog?.features?.agentDirectDispatch
    || !agent?.canDispatchCode
    || agent.workComputer
    || !supportsDelegation(agent.mode, agent.harnessId, catalog.harnesses.find(item => item.id === agent.harnessId)?.skills)
    || !access.scopes.has('view')
    || !access.scopes.has('run')
    || snapshot.device.dataScope !== 'all'
    || !usableProjects(shell).some(item => item.id !== 'default')
  )
    return undefined
  const offline = unreachableWords(connection, snapshot.hostName)
  if (offline) return { reason: offline }
  if (!agent.available) return { reason: agent.unavailableReason ?? COPY.unavailable }
  const chat = personalChat(snapshot, owner)
  if (!chat || chat.state === 'starting') return { reason: COPY.confirming }
  // Nobody has talked with it yet: the Host opens its chat with the task, and the result comes back there.
  if (chat.state === 'empty') return chat.carryContextFrom ? { reason: COPY.carrying } : {}
  const task = agentIndex(snapshot).tasks.get(chat.sessionId)
  // A reply under way is no reason to wait: the task starts beside it, and its result comes back after it.
  if (!task || task.archived || composerGate({ summary: task, access }).kind !== 'open') return { reason: COPY.closed }
  return {}
}

/** The Agent's own project, else the one its newest task went to, else the only one there is. */
export function defaultDispatchProject(shell: DispatchShell, owner: string): string {
  const projects = usableProjects(shell)
  const usable = (id: string | undefined) => (id !== undefined && projects.some(item => item.id === id) ? id : undefined)
  const newest = [...(agentIndex(shell.snapshot).work.get(owner)?.code.values() ?? [])]
    .toSorted((a, b) => (b.task.createdAt ?? b.task.updatedAt).localeCompare(a.task.createdAt ?? a.task.updatedAt))
    .find(item => usable(item.task.workspaceId))
  const saved = projects.filter(item => item.id !== 'default')
  return (
    usable(findAgent(shell.snapshot, owner)?.defaultProjectId)
    ?? newest?.task.workspaceId
    ?? (projects.length === 1 ? projects[0]!.id : saved.length === 1 ? saved[0]!.id : '')
  )
}

/** What the input holds, as a task: a whole task draft made by the form gives back its own fields. */
export function draftTask(text: string): { goal: string; acceptance?: string; projectId?: string } {
  const doc = Text.of(text.trim().split('\n'))
  const block = dispatchAt(doc, doc.line(1))
  if (!block || block.to !== doc.length || block.draft.preset) return { goal: text.trim() }
  const { goal, acceptance, project } = block.draft
  return { goal, projectId: project.id, ...(acceptance ? { acceptance } : {}) }
}

/** What the Host would refuse in the words themselves, said before the press. */
export function taskProblem(goal: string, acceptance: string): { goal?: string; acceptance?: string } {
  return {
    ...(new TextEncoder().encode(goal.trim()).length > HANDOFF_LIMITS.requirementsBytes || goal.trim().length > 8000
      ? { goal: COPY.tooLong }
      : {}),
    ...(acceptance.trim().length > HANDOFF_LIMITS.acceptanceChars
      ? { acceptance: COPY.acceptanceTooLong(HANDOFF_LIMITS.acceptanceChars) }
      : looksSecret(acceptance)
        ? { acceptance: COPY.secret }
        : {}),
  }
}

export const dispatchPath = (owner: string) => `custom-agents/${encodeURIComponent(owner)}/dispatch`

const press: RetainedWritePolicy = {
  bucket: 'dispatch',
  emptyKey: 'dispatch',
  // The task is the person's own words: only the request's marker leaves this page's memory.
  memoryOnly: true,
  // The Host answers once the task has started, which can take making its worktree.
  timeoutMs: 60_000,
  build(owner, key, body) {
    if (key !== 'dispatch' || !body || typeof body !== 'object') return null
    const { requestId, projectId, requirements, basis, selection } = body as Partial<PersonDispatch>
    if (!isWriteId(requestId) || !projectId || !requirements || !basis || !selection) return null
    return { key, method: 'POST', path: dispatchPath(owner), body: { ...body, requestId } }
  },
  copy: defineCopy(
    {
      pending: '没有收到上次派活的答复。重试沿用同一请求，不会多派一个任务。',
      lost: '上次派活的内容只保留在发起的页面。请先到「任务」里核对它有没有开始，再放弃等待。',
      unread: '无法读取上次派活的记录。请先到「任务」里核对它有没有开始，再放弃等待。',
      storage: '浏览器无法保留待确认记录，没有派活。请允许浏览器存储后重试。',
      invalid: '任务内容不完整，请核对后重试。',
    },
    {
      pending: 'No answer to the last task yet. Retrying sends the same request and never starts a second one.',
      lost: 'The last task’s text stayed on the page that sent it. Check Tasks to see whether it started before you stop waiting.',
      unread: 'Couldn’t read the last task request. Check Tasks to see whether it started before you stop waiting.',
      storage: 'The browser couldn’t keep the pending request, so nothing was started. Allow browser storage and try again.',
      invalid: 'The task is incomplete. Check it and try again.',
    },
  ),
}

export function useDirectDispatch(shell: Pick<ShellState, 'access' | 'snapshot' | 'catalog' | 'refresh'>, owner: string) {
  const { access, catalog, snapshot, refresh } = shell
  const allowed = !!catalog?.features?.agentDirectDispatch && snapshot.device.dataScope === 'all' && access.scopes.has('run')
  return useRetainedAgentWrites(
    press,
    owner,
    snapshot.device.id,
    allowed,
    useStableCallback(() => void refresh()),
  )
}
