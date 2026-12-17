import type {
  AgentReachDecision,
  AgentReachPerson,
  AgentReachRequest,
  AgentReachState,
  AppSnapshot,
  CustomAgentSummary,
  HostFeatures,
} from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import type { SourceChip } from './conversationSource.ts'

export const REACH_COPY = defineCopy(
  {
    title: '谁能找它',
    lead: '从聊天工具里来的消息，谁发的它才接。',
    scope: '只管聊天工具',
    scopeDetail: '这里只管经插件从聊天工具进来的消息。你在 Latch 里找它不受影响；还没接聊天工具时，这里不起作用。',
    open: '插件放进来的人都能找',
    listed: '只有名单里的人',
    people: '名单里的人',
    empty: '名单还空着：有人找它时会先问你。',
    unnamed: '没有名字的人',
    addedFrom: (from: string) => `从「${from}」加入`,
    remove: '移除',
    removePerson: (name: string) => `把 ${name} 移出名单`,
    clears: (count: number) => `保存后，名单里的 ${count} 个人会清掉。`,
    wants: (name: string) => `${name} 想找它`,
    wantsUnnamed: '有人想找它',
    outside: '外部内容',
    once: '接这一次',
    add: '接并加入名单',
    decline: '不接',
    refused: (reason: string) => `没接成：${reason}`,
    dropped: (count: number) => `还有 ${count} 条没留下`,
  },
  {
    title: 'Who can reach it',
    lead: 'Which senders it takes messages from when they come in from a chat tool.',
    scope: 'Chat tools only',
    scopeDetail:
      'This covers only messages a plugin brings in from a chat tool. Reaching it in Latch is not affected; until a chat tool is connected, this does nothing.',
    open: 'Anyone a plugin lets through',
    listed: 'Only people on the list',
    people: 'People on the list',
    empty: 'The list is empty: when someone reaches out, you are asked first.',
    unnamed: 'Someone without a name',
    addedFrom: (from: string) => `Added from “${from}”`,
    remove: 'Remove',
    removePerson: (name: string) => `Remove ${name} from the list`,
    clears: (count: number) => `Saving clears the ${count} ${count === 1 ? 'person' : 'people'} on the list.`,
    wants: (name: string) => `${name} wants to reach it`,
    wantsUnnamed: 'Someone wants to reach it',
    outside: 'External content',
    once: 'Take this once',
    add: 'Take and add to list',
    decline: 'Decline',
    refused: (reason: string) => `Not taken: ${reason}`,
    dropped: (count: number) => `${count} more ${count === 1 ? 'was' : 'were'} not kept`,
  },
)

/** The section belongs to an Agent that works on this computer, on a Host that keeps such a list. */
export function reachSectionShown(features: HostFeatures | undefined, agent: Pick<CustomAgentSummary, 'workComputer'>): boolean {
  return features?.agentReach === true && !agent.workComputer
}

/** The draft holds the IDs kept on the list; absent, everyone a plugin lets through may reach the Agent. */
export type ReachDraft = string[] | undefined

/**
 * Choosing a mode in the form. Back to the list within one edit brings the saved people back: the form can only take
 * people off, never put one on.
 */
export function chooseReach(mode: 'open' | 'listed', draft: ReachDraft, saved: readonly AgentReachPerson[] | undefined): ReachDraft {
  if (mode === 'open') return undefined
  return draft ?? saved?.map(person => person.id) ?? []
}

/** The saved people the draft still keeps, in their saved order. */
export function reachPeopleKept(saved: readonly AgentReachPerson[] | undefined, draft: ReachDraft): AgentReachPerson[] {
  return draft ? (saved ?? []).filter(person => draft.includes(person.id)) : []
}

/** How many saved people a switch to everyone would drop on save; 0 says nothing. */
export function reachCleared(saved: readonly AgentReachPerson[] | undefined, draft: ReachDraft): number {
  return draft === undefined ? (saved?.length ?? 0) : 0
}

export function reachPersonName(person: Pick<AgentReachPerson, 'name'>): string {
  return person.name.trim() || REACH_COPY.unnamed
}

/** Where a person was accepted from; undefined when the Host had no label for the conversation. */
export function reachPersonFrom(person: Pick<AgentReachPerson, 'from'>): string | undefined {
  const from = person.from?.trim()
  return from ? REACH_COPY.addedFrom(from) : undefined
}

/** What the snapshot says an Agent holds for its owner; undefined on a Host without the feature and while it holds none. */
export function reachState(snapshot: Pick<AppSnapshot, 'agentReach' | 'catalog'>, owner: string): AgentReachState | undefined {
  if (snapshot.catalog?.features?.agentReach !== true) return undefined
  const state = snapshot.agentReach?.[owner]
  return state && state.held > 0 ? state : undefined
}

export function reachRequestTitle(request: Pick<AgentReachRequest, 'name'>): string {
  const name = request.name?.trim()
  return name ? REACH_COPY.wants(name) : REACH_COPY.wantsUnnamed
}

/** The conversation a held request came from, as the same chip a topic from outside carries. */
export function reachRequestChip(request: Pick<AgentReachRequest, 'pluginId' | 'source' | 'name'>): SourceChip {
  if (request.pluginId !== 'lark') return { service: 'plugin' }
  const kind = request.source?.kind
  // A group is never named after whoever spoke; a private conversation is known by the person.
  const name = (request.source?.title ?? (kind === 'private' ? request.name : undefined))?.trim()
  return { service: 'lark', ...(name ? { name } : {}), ...(kind ? { kind } : {}) }
}

/**
 * The decisions a held request offers, in the order they are drawn: the quiet default last. Adding needs a verified
 * sender and an Agent that still keeps a list.
 */
export function reachDecisions(request: Pick<AgentReachRequest, 'canAdd'>, listed: boolean): AgentReachDecision[] {
  return ['decline', ...(request.canAdd && listed ? (['add'] as const) : []), 'once']
}

export function reachDroppedLine(count: number): string | undefined {
  return count > 0 ? REACH_COPY.dropped(count) : undefined
}
