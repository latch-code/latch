import { useSyncExternalStore } from 'react'
import {
  escapeSecurityText,
  looksSecret,
  projectSessionEligible,
  type AppSnapshot,
  type Handoff,
  type TaskSummary,
} from '@latch-code/protocol'
import { directDispatch, usableProjects } from '../agents/directDispatch.ts'
import { listedAgents } from '../agents/model.ts'
import { promptChips } from '../composer/prompt-tokens.ts'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { sessionBranch } from '../sessions.ts'
import { projectAgents, type ProjectAgent } from '../shell/projectAgents.ts'
import { cardsInProject } from '../shell/projectCards.ts'
import { projectStages } from '../shell/projectTaskFilter.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { forgetSelection, recentSelection } from './transcriptSelection.ts'

const COPY = defineCopy(
  {
    untitled: '未命名会话',
    carryOn: (title: string, branch: string) => `接着做代码会话「${title}」里的工作${branch}。`,
    from: (title: string, branch: string) => `来自代码会话「${title}」${branch}。`,
    branch: (name: string) => `（分支 ${name}）`,
    selected: '对话里选中的内容：',
  },
  {
    untitled: 'Untitled session',
    carryOn: (title: string, branch: string) => `Continue the work in the Code session “${title}”${branch}.`,
    from: (title: string, branch: string) => `From the Code session “${title}”${branch}.`,
    branch: (name: string) => ` (branch ${name})`,
    selected: 'Selected in the conversation:',
  },
)

type HandoffShell = Pick<ShellState, 'access' | 'catalog' | 'connection' | 'snapshot'>

/**
 * The saved project a session can be handed over in, or undefined where 交给 Agent is not offered: only an ordinary code
 * session of a usable project, the kind an Agent may itself look up there, and only while an Agent here can take tasks from
 * this device. `directDispatch` holds the rights of the device, so one that sees files alone, or may not run, has no taker.
 */
export function agentHandoffProject(shell: HandoffShell, task: TaskSummary | undefined): string | undefined {
  const projectId = task?.workspaceId
  if (!task || !projectId || projectId === 'default' || task.archived || !projectSessionEligible(task, projectId)) return undefined
  if (shell.connection !== 'connected' || !usableProjects(shell).some(item => item.id === projectId)) return undefined
  return listedAgents(shell.snapshot)?.some(agent => directDispatch(shell, agent.id)) ? projectId : undefined
}

export interface AgentTaker extends Pick<ProjectAgent, 'agent' | 'ties'> {
  /** Why it cannot start one now. */
  reason?: string | undefined
}

/** Who can take a task from this project: the Agents already in it, as its overview orders them, then the others. */
export function agentTakers(shell: HandoffShell, projectId: string, now: number): AgentTaker[] {
  const { snapshot } = shell
  const lead = snapshot.projectCoordinators?.find(item => item.projectId === projectId)?.coordinator?.agentId
  const cards = cardsInProject(snapshot, projectId, now)
  // The snapshot's proposals name nobody, so the project's own ledger is not read for them.
  const here = projectAgents(snapshot, projectId, { lead, cards, stages: projectStages(cards.groups, undefined, now) }) ?? []
  const known = new Set(here.map(row => row.agent.id))
  const others = (listedAgents(snapshot) ?? []).filter(agent => !known.has(agent.id)).map(agent => ({ agent, ties: [] }))
  return [...here, ...others].flatMap(({ agent, ties }) => {
    const taking = directDispatch(shell, agent.id)
    return taking ? [{ agent, ties, reason: taking.reason }] : []
  })
}

/** A quote is there to point at something. The rest stays where it can be read whole. */
const QUOTED_CHARS = 2000
const quoted = (text: string) =>
  text
    .split('\n')
    .map(line => '> ' + line)
    .join('\n')

/** What is written in the input, as plain words: markers that only mean something in that session stay behind. */
function plainDraft(text: string): { words: string; left: boolean } {
  let words = ''
  let at = 0
  let left = false
  for (const chip of promptChips(text, {})) {
    const quote = chip.kind === 'quote'
    if (!quote && chip.kind !== 'conversation' && chip.kind !== 'inspection' && chip.kind !== 'image') continue
    words += text.slice(at, chip.start) + (quote ? quoted(chip.name) + '\n\n' : '')
    at = chip.end
    left ||= !quote
  }
  return { words: (words + text.slice(at)).trim(), left }
}

/**
 * The task a hand-over starts from, for the person to edit: what they had written, or that the work goes on, then the
 * session by its title and branch, then what they had selected. Nothing else of the conversation goes along.
 */
export function agentHandoffBrief(
  task: Pick<TaskSummary, 'title' | 'branch' | 'worktree'>,
  { draft = '', selection = '' }: { draft?: string | undefined; selection?: string | undefined } = {},
): { goal: string; left: boolean; secret: boolean } {
  const { words, left } = plainDraft(draft)
  const picked = selection.trim()
  const ask = looksSecret(words) ? '' : words
  const part = looksSecret(picked) ? '' : quoted(picked.length > QUOTED_CHARS ? picked.slice(0, QUOTED_CHARS).trimEnd() + '…' : picked)
  const line = (text: string) => (looksSecret(text) ? '' : escapeSecurityText(text).replace(/\s+/gu, ' ').trim())
  const title = line(task.title) || COPY.untitled
  const branch = line(sessionBranch(task) ?? '')
  const where = branch && COPY.branch(branch)
  return {
    goal: [
      ...(ask ? [ask, COPY.from(title, where)] : [COPY.carryOn(title, where)]),
      // Quoted into the input already, it is there once.
      ...(picked && part && !ask.includes(part) ? [COPY.selected + '\n' + part] : []),
    ].join('\n\n'),
    left,
    secret: ask !== words || (!!picked && !part),
  }
}

/** One press of 交给 Agent: which session of which Host asked, and what it takes along. */
export interface AgentHandoffAsk {
  scope: string
  authority: string
  sessionId: string
  projectId: string
  goal: string
  /** The input also holds files or references, which no task takes along. */
  attached: boolean
  /** Text was left out because it may hold a credential. */
  secret: boolean
  /**
   * Its uncommitted changes are in a worktree of its own, which no task sees. Otherwise they are in the project's folder,
   * and the form says so while the task is set to start in a worktree.
   */
  worktree: boolean
}

/** A task started for an Agent from a code session. */
export interface HandedOver {
  handoff: Handoff
  agentId: string
  /** Its name then, for when it is no longer listed. */
  name: string
}

let asking: AgentHandoffAsk | null = null
/**
 * The Host ties the task to the Agent's chat, where its result returns, and has no word for the session the person handed
 * it over from. This window remembers that by itself, with nothing written to the browser's storage.
 */
const handed = new Map<string, readonly HandedOver[]>()
const NONE: readonly HandedOver[] = []
const listeners = new Set<() => void>()
const tell = () => {
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
registerAuthorityCleanup(() => {
  asking = null
  handed.clear()
  tell()
})

const place = (scope: string, sessionId: string) => scope + '\n' + sessionId

export const useAgentHandoffAsk = () => useSyncExternalStore(subscribe, () => asking)

export function endAgentHandoff(): void {
  asking = null
  tell()
}

/** 交给 Agent for the open session, with what the person had written or selected there. */
export function askAgentHandoff(shell: ShellState): void {
  const { api, attachmentDraft, current, inputId, mentionChoice, snapshot, submission, summary } = shell
  const projectId = agentHandoffProject(shell, summary)
  if (!summary || !projectId) return
  const writing = inputId === summary.id
  const messages = current?.summary.id === summary.id ? current.messages : []
  const { goal, left, secret } = agentHandoffBrief(summary, {
    draft: writing ? submission.readDraft() : undefined,
    selection: recentSelection(id => messages.some(message => message.id === id)),
  })
  forgetSelection()
  asking = {
    scope: api.scope,
    authority: snapshotAuthority(snapshot),
    sessionId: summary.id,
    projectId,
    goal,
    attached: left || (writing && (attachmentDraft.items.length > 0 || mentionChoice.refs.length > 0)),
    secret,
    worktree: summary.worktree !== undefined && !summary.worktree.removed,
  }
  tell()
}

export function noteHandedOver({ scope, sessionId }: Pick<AgentHandoffAsk, 'scope' | 'sessionId'>, made: HandedOver): void {
  const key = place(scope, sessionId)
  handed.set(key, [...(handed.get(key) ?? []).filter(item => item.handoff.id !== made.handoff.id), made])
  tell()
}

/** What this window handed over from a session, each with the state the Host lists for it now. */
export function useHandedOver(scope: string, sessionId: string | undefined): readonly HandedOver[] {
  return useSyncExternalStore(subscribe, () => (sessionId === undefined ? NONE : (handed.get(place(scope, sessionId)) ?? NONE)))
}

export function handedOverNow(items: readonly HandedOver[], snapshot: Pick<AppSnapshot, 'handoffs'>): readonly HandedOver[] {
  return items.map(item => {
    const now = snapshot.handoffs?.find(row => row.id === item.handoff.id)
    if (!now) return item
    const { status, returnScope, targetSessionId } = now
    return { ...item, handoff: { ...item.handoff, status, returnScope, ...(targetSessionId ? { targetSessionId } : {}) } }
  })
}
