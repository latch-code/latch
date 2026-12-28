export type SettingsSection =
  | 'general'
  | 'appearance'
  | 'providers'
  | 'engines'
  | 'teams'
  | 'mcp'
  | 'extensions'
  | 'workspaces'
  | 'plugins'
  | 'devices'
  | 'relays'
  | 'data'
  | 'computers'
  | 'shortcuts'
  | 'about'

/**
 * The shell's sessions, Agent pages, plugin pages, settings and bundled marketplace view.
 */
export type ShellEntry = 'sessions' | 'agents' | 'apps' | 'settings' | 'marketplace'
export type PageEntry = Exclude<ShellEntry, 'sessions'>

/** A page inside the Agent section that something else can open. */
export type AgentPageTarget = { kind: 'presets' } | { kind: 'agent'; id: string }

export interface ShellRoute {
  entry: ShellEntry
  /** 对话's start screen (the new session's input) covers the conversation without changing its selected session. */
  start?: boolean
  /** A saved project overlays the same parked session as the normal start screen. */
  projectId?: string
  projectItemId?: string
  projectSettings?: true | 'governance'
  /** Ephemeral target of a visit from the Agent's profile. No skill content or permissions. */
  projectSkillAgentId?: string
  inbox?: true
  inboxKey?: string
  /** The chosen section of 设置; absent, a wide window shows the first one and a phone shows the list. */
  section?: SettingsSection
  /** The plugin whose details should open in 设置 › 插件. */
  pluginId?: string
  /** The model service whose details should open in 设置 › 模型服务. */
  providerId?: string
  /** Target computer `hostId` for Host-scoped Settings sections in Mac's unified shell. */
  targetHostId?: string
  addComputer?: boolean
  manageComputer?: string
  /** The page an Agent section opens on. */
  agent?: AgentPageTarget
  /** 我的 Agent: the Agent whose page is open, and its tab; absent, the space's own 总览 (a phone's roster). */
  myAgent?: MyAgentTarget
  /** 我的 Agent: 全部对话, every topic grouped by its Agent, in the place of the 总览. */
  topics?: boolean
  /** 我的 Agent: 定时任务, every Agent's schedules grouped by Agent, in the place of the 总览. */
  schedules?: boolean
  /** 我的 Agent: an open Agent Chat Room (`rm_...`). */
  roomId?: string
  /** One visit to an approval or question, never persisted with the room. */
  roomDecision?: { sessionId: string; approvalId?: string }
  /** Ephemeral jump-and-highlight target message (`rmsg_...`) when arriving from a notification, never persisted in URL. */
  roomFocus?: { messageId: string; seq: number }
  /** 应用: the plugin page that is open (`apps/<pluginId>/<appId>`); absent, the list. */
  app?: AppTarget
}

export interface AppTarget {
  pluginId: string
  appId: string
}

/** The profile's section a link opens at (`agents/:id/memory` …); `home` opens this Agent's workbench, `delegate` opens chat. */
export type MyAgentTab = 'delegate' | 'home' | 'memory' | 'schedules' | 'settings'
export interface MyAgentTarget {
  /** An Agent's ID (`general` for a kept 通用), or `new` for the form that creates one. */
  id: string
  tab?: MyAgentTab
  /**
   * With `tab: 'home'`, which half of the Agent's 「任务」 page is open: `code` the tasks it dispatched, `collaboration`
   * its teams and consultations. Both were pages of their own and keep their names, so a link made then, or by another
   * computer on an earlier version, still lands on the right half. Absent, its 主页.
   */
  work?: 'code' | 'collaboration'
  /** Optional starting template ID when `id === 'new'`. */
  template?: string
  /** A local Agent whose visible duty pre-fills the new-Agent page. No private instructions or permissions in the route. */
  roleFrom?: string
  /** A new topic: the next message starts a new session of the Agent instead of continuing the current one. */
  topic?: 'new'
}

/** One Agent's three pages, as its header and a phone's switch name them: 对话, 主页, 任务. */
export type AgentPageTab = 'chat' | 'home' | 'tasks'

/** The page a target shows; either half of 「任务」 is that one page. */
export function agentPageTab(target: Pick<MyAgentTarget, 'tab' | 'work'> | undefined): AgentPageTab {
  if (target?.tab !== 'home') return 'chat'
  return target.work ? 'tasks' : 'home'
}

/** Where choosing a page goes: 「任务」 opens on the dispatched tasks. */
export function agentPageTarget(id: string, page: AgentPageTab): MyAgentTarget {
  if (page === 'chat') return { id, tab: 'delegate' }
  return { id, tab: 'home', ...(page === 'tasks' ? { work: 'code' as const } : {}) }
}

/** Sections in reading and keyboard order. Each group is shown only when it contains an available section. */
export const SETTINGS_GROUPS = {
  preferences: ['general', 'appearance', 'shortcuts'],
  tools: ['providers', 'engines', 'teams', 'mcp', 'extensions', 'plugins'],
  workspace: ['workspaces', 'data'],
  connections: ['devices', 'computers', 'relays'],
  product: ['about'],
} as const satisfies Record<string, readonly SettingsSection[]>

const WIDE_SECTIONS = Object.values(SETTINGS_GROUPS).flat()

/** A phone has no keyboard to list. */
const PHONE_SECTIONS: readonly SettingsSection[] = WIDE_SECTIONS.filter(section => section !== 'shortcuts')

export function settingsSectionsAt(phone: boolean): readonly SettingsSection[] {
  return phone ? PHONE_SECTIONS : WIDE_SECTIONS
}

/**
 * The entries this device can use: 我的 Agent where the Host has them, 应用 where plugin pages are applied, and 设置 when
 * at least one of its sections is open to it.
 */
export function visibleEntries(
  allowed: readonly SettingsSection[],
  phone: boolean,
  agents = false,
  apps = false,
): Exclude<ShellEntry, 'marketplace'>[] {
  return [
    'sessions',
    ...(agents ? (['agents'] as const) : []),
    ...(apps ? (['apps'] as const) : []),
    ...(settingsSectionsAt(phone).some(section => allowed.includes(section)) ? (['settings'] as const) : []),
  ]
}
