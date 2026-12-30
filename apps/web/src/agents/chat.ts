import { GENERAL_AGENT_ID, type AppSnapshot, type CustomAgentSummary, type ModelRef, type TaskSummary } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { rowStatus } from '../sessions.ts'
import type { WakeEvent } from './wakes.ts'
import { personActivity, WAITS_ON_YOU } from './personWords.ts'
import type { MyAgentTab, MyAgentTarget, ShellRoute } from '../shell/routes.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy(
  { running: '运行中', stopping: '正在停止', failed: '失败', ask: '问助手', askNamed: (name: string) => `问${name}` },
  { running: 'Running', stopping: 'Stopping', failed: 'Failed', ask: 'Ask an assistant', askNamed: (name: string) => `Ask ${name}` },
)

/**
 * The Agent a session belongs to in 我的 Agent: one of yours, or none (Code). A kept 通用's chat carries no `agent`, only
 * its own mark (`generalChat`), so it is named by that Agent's ID here. Host-managed auxiliary sessions (`roomOf` chat-room
 * backing sessions and `reviewOf` cross-agent review children) never belong to an Agent's 1:1 chat roster.
 */
export function topicOwner(task: Pick<TaskSummary, 'agent' | 'generalChat' | 'roomOf' | 'reviewOf'> | undefined): string | undefined {
  if (!task || task.roomOf || task.reviewOf) return undefined
  return task.agent?.customAgentId ?? (task.generalChat ? GENERAL_AGENT_ID : undefined)
}

const newestFirst = (a: TaskSummary, b: TaskSummary) => b.updatedAt.localeCompare(a.updatedAt)

/** An Agent's topics, newest first: the open ones, then the archived ones apart. */
export function agentTopics(tasks: readonly TaskSummary[], id: string): { open: TaskSummary[]; archived: TaskSummary[] } {
  const own = tasks.filter(task => topicOwner(task) === id).toSorted(newestFirst)
  return { open: own.filter(task => !task.archived), archived: own.filter(task => task.archived) }
}

export function personalChat(snapshot: Pick<AppSnapshot, 'agentChats' | 'catalog'>, owner: string) {
  return snapshot.catalog?.features?.singleAgentChat === true ? snapshot.agentChats?.[owner] : undefined
}

export function isPersonalChat(snapshot: Pick<AppSnapshot, 'agentChats' | 'catalog'>, task: TaskSummary): boolean {
  const owner = topicOwner(task)
  const chat = owner ? personalChat(snapshot, owner) : undefined
  return chat?.state === 'ready' && chat.sessionId === task.id
}

export function personalChatModel(snapshot: AppSnapshot, task: TaskSummary | undefined): ModelRef | undefined {
  if (!task || task.harnessId !== 'standard' || !isPersonalChat(snapshot, task)) return undefined
  const owner = topicOwner(task)
  const agent = owner === GENERAL_AGENT_ID ? snapshot.generalAgent : snapshot.customAgents?.find(item => item.id === owner)
  return agent?.harnessId === task.harnessId ? agent.model : undefined
}

/** Where the profile panel opens: its top, 记忆, 资料库, 即将进行, or the settings form. */
export type ProfileSection =
  | { skillUse: string; skillId?: never; memoryId?: never }
  | { skillId: string; skillUse?: never; memoryId?: never }
  | { memoryId: string; skillId?: never; skillUse?: never }
  | 'memory'
  | 'library'
  | 'schedules'
  | 'settings'
  | 'dispatch'
  | 'consult'
  | 'autostart'
  | `wake-${WakeEvent}`
  | 'evidence'

/** The old tabs of an Agent's page, as the profile's sections; 委托 is the conversation itself. */
export function profileSection(tab: MyAgentTab | undefined): ProfileSection | undefined {
  return tab === 'memory' || tab === 'schedules' || tab === 'settings' ? tab : undefined
}

/** What opening 我的 Agent at a target shows: the Host's chat, or a page (the list, form or first-message input). */
export type AgentOpening =
  | { kind: 'topic'; sessionId: string; owner: string; section?: ProfileSection }
  | { kind: 'page'; target?: MyAgentTarget; section?: ProfileSection }

/**
 * The Host's ID is authoritative across reconnects and other devices. Old links requesting a new topic open that same
 * chat. When the Host has no confirmed slot, no task is inferred from its history.
 */
export function openAgent(target: MyAgentTarget | undefined, snapshot: Pick<AppSnapshot, 'agentChats' | 'catalog'>): AgentOpening {
  if (!target || target.id === 'new') return target ? { kind: 'page', target } : { kind: 'page' }
  if (target.tab === 'home') return { kind: 'page', target: { id: target.id, tab: 'home', ...(target.work ? { work: target.work } : {}) } }
  const section = profileSection(target.tab)
  const chat = personalChat(snapshot, target.id)
  if (chat?.state === 'ready') return { kind: 'topic', sessionId: chat.sessionId, owner: target.id, ...(section ? { section } : {}) }
  return { kind: 'page', target: { id: target.id }, ...(section ? { section } : {}) }
}

/**
 * The name the frame and the lists show for an owner: the Agent's own, or 已删除的 Agent once it is gone. `agents` is the
 * Host's whole list (`listedAgents`), a kept 通用 included.
 */
export function ownerName(agents: readonly Pick<CustomAgentSummary, 'id' | 'name'>[] | undefined, owner: string): string {
  if (agents === undefined) return 'Agent'
  return agents.find(agent => agent.id === owner)?.name ?? AGENT_SPACE_COPY.deleted
}

export function askAgentLabel(name?: string): string {
  return name ? COPY.askNamed(name) : COPY.ask
}

/**
 * A topic's state as its helper says it (agents/personWords.ts): what it is doing, 需要你, 正在停止, 失败 or how it
 * ended; a topic at rest says nothing.
 */
export function topicWords(task: TaskSummary, frozen: boolean): string | undefined {
  const status = rowStatus(task, { frozen })
  switch (status.kind) {
    case 'waiting':
      return WAITS_ON_YOU.words
    case 'running':
      return personActivity(task.live)?.words ?? COPY.running
    case 'stopping':
      return COPY.stopping
    case 'failed':
      return COPY.failed
    case 'ended':
      return status.word
    default:
      return undefined
  }
}

/**
 * Whether a start that has just been answered may open its new topic: only while this Agent's new topic is still what is
 * shown. A person who moved elsewhere before the answer stays there (docs/STREAMING.md); the topic is in 话题 ▾.
 */
export function newTopicShowing(route: Pick<ShellRoute, 'entry' | 'myAgent'>, owner: string): boolean {
  // 我的 Agent shows an Agent's id as its empty chat unless `tab === 'home'` shows its workbench.
  return route.entry === 'agents' && route.myAgent?.id === owner && route.myAgent?.tab !== 'home'
}
