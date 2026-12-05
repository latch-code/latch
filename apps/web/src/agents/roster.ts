import type { AgentAvatar, AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { rowStatus, spaceOf, waitsOnYou } from '../sessions.ts'
import { topicOwner } from './chat.ts'
import { dutyLine, listedAgents } from './model.ts'
import { personActivity, WAITS_ON_YOU, type PersonWord } from './personWords.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

/**
 * 我的 Agent as people: the roster (one row per Agent, its topics on tree lines under the one in view) and the space's
 * own 总览. All of it is a projection of the snapshot's summaries; nothing here is kept or invented.
 */

/** What a person or one of its topics is doing: it waits for you, it works, its latest run failed, or nothing. */
export type RosterState = 'waiting' | 'running' | 'failed' | 'idle'

export interface RosterRow {
  /** The Agent's ID (`general` for a 通用 an earlier version left). */
  id: string
  name: string
  avatar: AgentAvatar | 'unknown'
  /** Its role in one line; empty when it has none. */
  duty: string
  state: RosterState
  /** 等你点头, or what it is doing, from its topic's own events; absent at rest. */
  word?: PersonWord
  /** Why a new topic cannot start on it now (its Harness is missing or too old); its topics stay readable. */
  unavailable?: string
  workComputer?: true
  /** Deleted, and kept only because topics of it remain. */
  gone: boolean
  /**
   * The Host is withholding the list of Agents (a write is being confirmed), so whose these topics are is not known yet:
   * they stay in sight under a neutral row, never called deleted.
   */
  confirming?: true
  /** When its newest open topic last changed. */
  updatedAt?: string
  /** Its open topics, newest first. */
  topics: TaskSummary[]
}

const newestFirst = (a: TaskSummary, b: TaskSummary) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)

/** A topic's state from its own summary; an approval listed for it counts as waiting, as on the Agent's face. */
export function topicState(task: TaskSummary, asking: ReadonlySet<string> = new Set()): RosterState {
  if (waitsOnYou(task) || (asking.has(task.id) && task.status === 'running')) return 'waiting'
  if (task.status === 'running' || task.status === 'waiting-approval') return 'running'
  return rowStatus(task).kind === 'failed' ? 'failed' : 'idle'
}

const askingOf = (snapshot: Pick<AppSnapshot, 'approvals'>) => new Set(snapshot.approvals.map(approval => approval.sessionId))

function rowOf(
  who: Pick<RosterRow, 'id' | 'name' | 'avatar' | 'duty' | 'gone'> & { unavailable?: string | undefined; workComputer?: true },
  topics: TaskSummary[],
  asking: ReadonlySet<string>,
): RosterRow {
  const states = topics.map(task => topicState(task, asking))
  const waiting = states.includes('waiting')
  const runningAt = states.indexOf('running')
  // A failure is said only of the newest topic: an older one that failed has been moved on from.
  const state: RosterState = waiting ? 'waiting' : runningAt >= 0 ? 'running' : states[0] === 'failed' ? 'failed' : 'idle'
  const word =
    state === 'waiting'
      ? WAITS_ON_YOU
      : state === 'running'
        ? (personActivity(topics[runningAt].live) ?? { words: AGENT_SPACE_COPY.running, tone: 'running' as const })
        : undefined
  const { unavailable, ...rest } = who
  return {
    ...rest,
    state,
    ...(word ? { word } : {}),
    ...(unavailable ? { unavailable } : {}),
    ...(topics[0] ? { updatedAt: topics[0].updatedAt } : {}),
    topics,
  }
}

/**
 * The roster in the Host's order: your Agents (a kept 通用 among them, like any other), then one row for each deleted
 * Agent that still has a topic running or waiting for you. A Host with no Agents has no rows.
 */
export function rosterRows(snapshot: Pick<AppSnapshot, 'tasks' | 'approvals' | 'customAgents' | 'generalAgent'>): RosterRow[] {
  const asking = askingOf(snapshot)
  const byOwner = new Map<string, TaskSummary[]>()
  for (const task of snapshot.tasks) {
    const owner = topicOwner(task)
    if (!owner || task.archived) continue
    const list = byOwner.get(owner)
    if (list) list.push(task)
    else byOwner.set(owner, [task])
  }
  const topicsOf = (id: string) => (byOwner.get(id) ?? []).toSorted(newestFirst)
  const agents = listedAgents(snapshot) ?? []
  const known = new Set<string>(agents.map(agent => agent.id))
  const rows = agents.map(agent =>
    rowOf(
      {
        id: agent.id,
        name: agent.name,
        avatar: agent.avatar,
        duty: dutyLine(agent),
        gone: false,
        unavailable: agent.available || agent.workComputer ? undefined : (agent.unavailableReason ?? AGENT_SPACE_COPY.cannotStart),
        ...(agent.workComputer ? { workComputer: true } : {}),
      },
      topicsOf(agent.id),
      asking,
    ),
  )
  // While the Host withholds the list nobody is known to be deleted: the topics keep a neutral row each, so one that
  // waits for you is still drawn and still reachable.
  const listed = snapshot.customAgents !== undefined
  for (const [owner, topics] of byOwner) {
    if (known.has(owner)) continue
    const row = rowOf(
      { id: owner, name: listed ? AGENT_SPACE_COPY.deletedAgent : 'Agent', avatar: 'unknown', duty: '', gone: listed },
      topics.toSorted(newestFirst),
      asking,
    )
    // A deleted Agent leaves the roster. It is listed only while a topic of it still runs or waits for you, so that
    // one stays reachable and can be answered or stopped; its settled topics are history, found by search.
    if (listed && row.state !== 'waiting' && row.state !== 'running') continue
    rows.push({ ...row, ...(listed ? {} : { confirming: true as const }) })
  }
  return rows
}

/** The rows the keys step through in 我的 Agent, as the roster draws them: each Agent's topics in turn. */
export function rosterTopics(rows: readonly RosterRow[]): TaskSummary[] {
  return rows.flatMap(row => row.topics)
}

/** How many rows of a group of the space's 总览 show before 「还有 N 件」. */
export const OVERVIEW_ROWS = 5

/**
 * The Host's groups for the Agent's topics and visible delegated decisions. Approvals lead, then other waits.
 * A topic this device is stopping stays with running work until its turn settles.
 */
export function agentsOverview(
  tasks: readonly TaskSummary[],
  cancelling: ReadonlySet<string> = new Set(),
  delegated?: { has(id: string): boolean },
): { attention: TaskSummary[]; running: TaskSummary[] } {
  const attention: TaskSummary[] = []
  const running: TaskSummary[] = []
  const live = (task: TaskSummary) => task.status === 'running' || task.status === 'waiting-approval'
  for (const task of tasks
    .filter(task => !task.archived && (spaceOf(task) === 'agents' || delegated?.has(task.id)))
    .toSorted(newestFirst)) {
    if (cancelling.has(task.id) && live(task)) running.push(task)
    else if (task.board?.group === 'attention') attention.push(task)
    else if (task.board?.group === 'running') running.push(task)
  }
  const rank = (task: TaskSummary) => (task.board?.reason === 'approval' ? 0 : waitsOnYou(task) ? 1 : 2)
  return { attention: attention.toSorted((a, b) => rank(a) - rank(b)), running }
}

/**
 * Who the 总览's input addresses before the person picks: the Agent last spoken with that still exists, else the first
 * that can be addressed; none on a Host with no Agents.
 */
export function defaultAddressee(rows: readonly RosterRow[]): string | undefined {
  const open = rows.filter(addressable)
  const last = open.filter(row => row.updatedAt).toSorted((a, b) => b.updatedAt!.localeCompare(a.updatedAt!))[0]
  return (last ?? open[0])?.id
}

/** A row a new topic can be addressed to: an Agent that exists and is known. */
export const addressable = (row: RosterRow) => !row.gone && !row.confirming

/**
 * Who the 总览's input addresses: the one picked (the default is picked once, when the 总览 opens), for as long as it can
 * be addressed. Activity elsewhere never moves it; only when the picked Agent is gone does it fall back to the first that
 * can be addressed.
 */
export function addressee(rows: readonly RosterRow[], picked: string): RosterRow | undefined {
  const open = rows.filter(addressable)
  return open.find(row => row.id === picked) ?? open[0]
}

/**
 * The topic a flagged row opens: among its topics that wait for you, the same order as the 总览's 等你处理 (approvals
 * first, then questions and silence, newest first within each).
 */
export function waitingTopic(row: Pick<RosterRow, 'topics'>, cancelling: ReadonlySet<string> = new Set()): TaskSummary | undefined {
  return agentsOverview(row.topics, cancelling).attention.find(task => waitsOnYou(task))
}

/** The Agent a topic's row is signed with: its roster row, found by the topic's owner. */
export function rowFor(rows: readonly RosterRow[], task: Pick<TaskSummary, 'agent' | 'generalChat'>): RosterRow | undefined {
  const owner = topicOwner(task)
  return rows.find(row => row.id === owner)
}
