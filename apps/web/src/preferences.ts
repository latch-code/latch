import { useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { crossFade, setReducedMotion, switchTheme } from '@latch-code/ui'
import { defineCopy, isLocalePreference, type LocalePreference } from './core/i18n.ts'
import type { DictationLanguage } from './core/dictation.ts'
import { readStorage } from './core/storageKeys.ts'
import {
  parseRightPanelPreference,
  parseSidebarPreference,
  panelWidthPreference,
  AGENT_PANEL_MIN,
  DOCK_MAX,
  DOCK_MIN,
  INBOX_LIST_MIN,
  QUICK_CHAT_MIN,
  type RightPanelPreference,
  type SidebarPreference,
} from './shell/panelLayout.ts'

/** Per-viewer conveniences. Browser storage can be missing or throw; every read has a default. */
export type ThemePreference = 'system' | 'light' | 'dark'
export type PalettePreference = 'mono' | 'graphite' | 'cool' | 'warm'
export type AccentPreference = 'workbench' | 'navy' | 'teal' | 'iris'
export type FloatingMaterialPreference = 'solid' | 'frosted' | 'clear'
export type SendKey = 'enter' | 'mod-enter'
export type FollowUpDefault = 'steer' | 'queue'
/** 对话 (the sessions, the composer and the panels) or 看板 (every session as a card in its group). */
export type WorkView = 'chat' | 'board'
export const VIEW_NAMES = defineCopy<Record<WorkView, string>>({ chat: '对话', board: '看板' }, { chat: 'Chat', board: 'Board' })
/** 背景效果: 关, 轻 or 标准. */
export type BackdropPreference = 'off' | 'light' | 'standard'
/** 背景效果's look: 粒子 (`field`) or 01 (`digits`). */
export type BackdropStyle = 'field' | 'digits'
/**
 * 动效: 跟随系统 or 减弱. Forcing motion on against a system that asks for less is not offered until every older
 * reduced-motion rule follows the setting; a stored value other than these two reads as 跟随系统.
 */
export type MotionPreference = 'system' | 'reduce'
/** 密度: 标准 or 紧凑. */
export type DensityPreference = 'standard' | 'compact'
/**
 * 整理侧边栏: this computer's sessions each under its project, all on one shelf named for the computer (beside the
 * shelves of the other computers), or as one list.
 */
export type SessionLayout = 'project' | 'computer' | 'merged'
/** 聊天排序方式: what orders a shelf's sessions after the pinned ones, the latest change or when each was started. */
export type SessionSort = 'updated' | 'created'
/** Secondary destinations that can be pinned to the sidebar top or kept inside 更多, per space on this device. */
export type SidebarNavItemId = 'marketplace' | 'schedules' | 'teams' | 'topics'
export type SidebarNavSpace = 'code' | 'agents'
export interface SidebarNavPreference {
  code?: SidebarNavItemId[]
  agents?: SidebarNavItemId[]
}
export const SIDEBAR_NAV_ALLOWED: Record<SidebarNavSpace, readonly SidebarNavItemId[]> = {
  code: ['marketplace', 'schedules', 'teams'],
  agents: ['schedules', 'marketplace', 'teams', 'topics'],
}
/** Nothing is pinned until a person pins it: every destination starts under 更多. */
export const DEFAULT_SIDEBAR_NAV: Record<SidebarNavSpace, readonly SidebarNavItemId[]> = {
  code: [],
  agents: [],
}
const APPEARANCE_COPY = defineCopy(
  {
    mono: '黑白',
    graphite: '墨灰',
    cool: '雾蓝',
    warm: '暖灰',
    workbench: '跟随工作台',
    navy: '深蓝',
    teal: '青绿',
    iris: '鸢尾紫',
    solid: '实色',
    frosted: '磨砂',
    clear: '通透',
    off: '关',
    light: '轻',
    standard: '标准',
    system: '跟随系统',
    reduce: '减弱',
    compact: '紧凑',
    field: '粒子',
    digits: '01',
  },
  {
    mono: 'Monochrome',
    graphite: 'Graphite',
    cool: 'Mist blue',
    warm: 'Warm grey',
    workbench: 'Follow workbench',
    navy: 'Deep blue',
    teal: 'Teal',
    iris: 'Iris',
    solid: 'Solid',
    frosted: 'Frosted',
    clear: 'Clear',
    off: 'Off',
    light: 'Light',
    standard: 'Standard',
    system: 'System',
    reduce: 'Reduced',
    compact: 'Compact',
    field: 'Particles',
    digits: '01',
  },
)

function appearanceOptions<T extends keyof typeof APPEARANCE_COPY>(values: readonly T[]) {
  return values.map(value => ({
    value,
    get label() {
      return APPEARANCE_COPY[value]
    },
  }))
}

export const BACKDROP_CHOICES = appearanceOptions<BackdropPreference>(['off', 'light', 'standard'])
export const BACKDROP_STYLE_CHOICES = appearanceOptions<BackdropStyle>(['field', 'digits'])
export const MOTION_CHOICES = appearanceOptions<MotionPreference>(['system', 'reduce'])
export const DENSITY_CHOICES = appearanceOptions<DensityPreference>(['standard', 'compact'])
export const PALETTE_CHOICES = appearanceOptions<PalettePreference>(['mono', 'graphite', 'cool', 'warm'])
export const ACCENT_CHOICES = appearanceOptions<AccentPreference>(['workbench', 'navy', 'teal', 'iris'])
export const FLOATING_MATERIAL_CHOICES = appearanceOptions<FloatingMaterialPreference>(['solid', 'frosted', 'clear'])

/** Shortcuts carry IDs only. Resolve labels and actions from the currently authorized catalog on each visit. */
export interface ProjectPin {
  home: string
  device: string
  hostId: string
  kind: 'project' | 'session'
  id: string
}

export function projectPinKey(pin: ProjectPin) {
  return JSON.stringify([pin.home, pin.device, pin.hostId, pin.kind, pin.id])
}

const validPinId = (value: unknown): value is string => typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value)
const pinRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export function projectPinsOf(input: unknown): ProjectPin[] {
  if (!Array.isArray(input)) return []
  const unique = new Map<string, ProjectPin>()
  for (const row of input) {
    if (!pinRecord(row)) continue
    const { home, device, hostId, kind, id } = row
    if (!validPinId(home) || !validPinId(device) || !validPinId(hostId) || !validPinId(id) || (kind !== 'project' && kind !== 'session'))
      continue
    if ((kind === 'project' && id === 'default') || (kind === 'session' && home === hostId)) continue
    const target: ProjectPin = { home, device, hostId, kind, id }
    unique.set(projectPinKey(target), target)
    if (unique.size >= 128) break
  }
  return [...unique.values()]
}

export function setProjectPin(pin: ProjectPin, enabled: boolean) {
  const key = projectPinKey(pin)
  const rest = snapshot().projectPinsByComputer.filter(row => projectPinKey(row) !== key)
  setPreference('projectPinsByComputer', enabled ? projectPinsOf([pin, ...rest]) : rest)
}

export interface Preferences {
  autoOpenDocuments: boolean
  diffLayout: 'unified' | 'split'
  diffScope: 'run' | 'history'
  /** 自动, 上下 or 左右 in the 改动 tab; this device only. */
  diffMode: 'auto' | 'stacked' | 'split'
  /** 自动换行 in the 改动 tab; off by default. */
  diffWrap: boolean
  /** Show an Agent's current page in the conversation when the browser panel is closed. */
  browserFloat?: boolean
  /** 文件树 in the 改动 tab; absent until the person chooses, so it opens by itself where it fits. */
  diffTree?: boolean
  theme: ThemePreference
  palette: PalettePreference
  accent: AccentPreference
  floatingMaterial: FloatingMaterialPreference
  locale: LocalePreference
  dictationLanguage: DictationLanguage
  /** 对话 or 看板 on this device. */
  workView: WorkView
  /** 背景效果 on this device; absent until the person chooses, so the palette and viewport set the default. */
  backdrop?: BackdropPreference
  /** 粒子 or 01 behind the page, on this device. */
  backdropStyle: BackdropStyle
  /** 动效 on this device. */
  motion: MotionPreference
  /** 密度 on this device. */
  density: DensityPreference
  /** Desktop only; touch keyboards always insert a newline on Enter. */
  sendKey: SendKey
  followUpDefault: FollowUpDefault
  /** The right panel: whether it is open and its dragged width (local only). */
  rightPanel: RightPanelPreference
  /** Project workspaces share their own docked width and visibility on this device. */
  projectPanel: RightPanelPreference
  /** Shared by the Agent's home, first chat and active conversations. */
  agentProfileWidth?: number
  /** The docked quick chat's dragged width; absent means the default. */
  quickChatWidth?: number
  /** The inbox list's dragged width; absent means a share of the page. */
  inboxListWidth?: number
  /** The panel next to the rail: its dragged width and whether it is shut (local only, never sent to the Host). */
  sidebar: SidebarPreference
  /** The terminal dock's dragged height; absent means the default. */
  dockHeight?: number
  dockOpen: boolean
  /** Shelves of the session list the person folded, by ID. */
  foldedShelves: string[]
  /** 整理侧边栏: how the sidebar arranges this computer's sessions, on this device. */
  sessionLayout: SessionLayout
  /** 聊天排序方式: what orders the sidebar's sessions after the pinned ones, on this device. */
  sessionSort: SessionSort
  /** Paired remote computers ordered by hostId on this device (local only, never sent to the Host). */
  computerOrder: string[]
  /** Remote projects ordered per hostId on this device (local only, never sent to the Host). */
  remoteProjectOrder: Record<string, string[]>
  projectPinsByComputer: ProjectPin[]
  classicNavigation?: boolean
  sidebarLens?: 'projects' | 'collab'
  /** Secondary destinations pinned in the sidebar top per space on this device; absent uses defaults. */
  sidebarNav?: SidebarNavPreference
  /** The card of words for people who come from chat bots was dismissed on this device; absent until then. */
  botWordsDismissed?: boolean
  /** Where the last handoff from this device went and how, to prefill the next one; absent until a handoff succeeds. */
  handoffTarget?: HandoffTargetPreference
  /**
   * How each SSH-managed computer was last seen to keep Latch running, by hostId. The desktop app holds this in memory
   * only, so without it the lid check loses its first row at every relaunch and can call a computer ready that is not.
   */
  computerStays?: Record<string, ComputerStays>
}

type ComputerStays = 'enabled' | 'enabled-no-linger' | 'skipped-external' | 'unavailable' | 'failed'
const COMPUTER_STAYS = new Set<string>(['enabled', 'enabled-no-linger', 'skipped-external', 'unavailable', 'failed'])

function parseComputerStays(value: unknown): Record<string, ComputerStays> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, ComputerStays> = {}
  for (const [hostId, status] of Object.entries(value).slice(0, 16)) {
    if (/^[a-z2-7]{52}$/u.test(hostId) && typeof status === 'string' && COMPUTER_STAYS.has(status)) out[hostId] = status as ComputerStays
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Keeps what the list of computers says now about each one's background service. A computer listed without a status
 * keeps the one seen before, and one that is no longer listed is forgotten only when the list is complete.
 */
export function rememberComputerStays(view: {
  computers: ReadonlyArray<{ hostId: string; local: boolean; systemdStatus?: ComputerStays }>
  /** Only a list the desktop app read in full says that a computer missing from it is gone. */
  complete?: true
}): void {
  const before = snapshot().computerStays ?? {}
  // Before the saved list is read, or while the credential store cannot be opened, the list holds this Mac alone.
  const next: Record<string, ComputerStays> = view.complete === true ? {} : { ...before }
  for (const computer of view.computers) {
    if (computer.local) continue
    const status = computer.systemdStatus ?? before[computer.hostId]
    if (status) next[computer.hostId] = status
  }
  const same =
    Object.keys(next).length === Object.keys(before).length && Object.entries(next).every(([id, status]) => before[id] === status)
  if (!same) setPreference('computerStays', next)
}

interface HandoffTargetPreference {
  hostId: string
  mode: 'code' | 'agent'
  worktree: boolean
}

function parseHandoffTarget(value: unknown): HandoffTargetPreference | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  if (typeof item.hostId !== 'string' || !/^[a-z2-7]{52}$/u.test(item.hostId)) return undefined
  return { hostId: item.hostId, mode: item.mode === 'agent' ? 'agent' : 'code', worktree: item.worktree !== false }
}

const KEY = 'latch.preferences'
const defaults: Preferences = {
  autoOpenDocuments: true,
  diffLayout: 'unified',
  diffScope: 'history',
  diffMode: 'auto',
  diffWrap: false,
  theme: 'system',
  palette: 'mono',
  accent: 'workbench',
  floatingMaterial: 'frosted',
  locale: 'system',
  dictationLanguage: 'system',
  workView: 'chat',
  backdropStyle: 'field',
  motion: 'system',
  density: 'standard',
  sendKey: 'enter',
  followUpDefault: 'steer',
  rightPanel: { open: false },
  projectPanel: { open: true },
  sidebar: { collapsed: false },
  dockOpen: false,
  foldedShelves: [],
  sessionLayout: 'project',
  sessionSort: 'updated',
  computerOrder: [],
  remoteProjectOrder: {},
  projectPinsByComputer: [],
}

/** Reads `key`, first moving a value saved under its name from before the rename (`readStorage`). */
export function storageGet(key: string): string | null {
  return readStorage('localStorage', key)
}

export function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* A missing preference only resets to its default. */
  }
}

/**
 * The view a device opens on: its own choice, else 看板 where it had chosen the old 顶栏 layout (stored as
 * `workbenchLayout: 'triage'`), else 对话. The old key is dropped by the next write of the preferences.
 */
function storedView(item: Record<string, unknown>): WorkView {
  if (item.workView === 'chat' || item.workView === 'board') return item.workView
  return item.workbenchLayout === 'triage' ? 'board' : 'chat'
}

export function parsePreferences(raw: string | null): Preferences {
  try {
    const value: unknown = JSON.parse(raw ?? 'null')
    if (typeof value !== 'object' || value === null) return { ...defaults }
    const item = value as Record<string, unknown>
    const sidebarNav = parseSidebarNav(item.sidebarNav)
    const handoffTarget = parseHandoffTarget(item.handoffTarget)
    const computerStays = parseComputerStays(item.computerStays)
    const agentProfileWidth = panelWidthPreference(item.agentProfileWidth, AGENT_PANEL_MIN)
    const quickChatWidth = panelWidthPreference(item.quickChatWidth, QUICK_CHAT_MIN)
    const inboxListWidth = panelWidthPreference(item.inboxListWidth, INBOX_LIST_MIN)
    return {
      autoOpenDocuments: typeof item.autoOpenDocuments === 'boolean' ? item.autoOpenDocuments : defaults.autoOpenDocuments,
      diffLayout: item.diffLayout === 'split' ? 'split' : 'unified',
      diffScope: item.diffScope === 'run' ? 'run' : 'history',
      diffMode: item.diffMode === 'stacked' || item.diffMode === 'split' ? item.diffMode : 'auto',
      diffWrap: item.diffWrap === true,
      ...(typeof item.browserFloat === 'boolean' ? { browserFloat: item.browserFloat } : {}),
      ...(typeof item.diffTree === 'boolean' ? { diffTree: item.diffTree } : {}),
      theme: item.theme === 'light' || item.theme === 'dark' ? item.theme : 'system',
      palette: item.palette === 'graphite' || item.palette === 'cool' || item.palette === 'warm' ? item.palette : defaults.palette,
      accent: item.accent === 'navy' || item.accent === 'teal' || item.accent === 'iris' ? item.accent : defaults.accent,
      floatingMaterial:
        item.floatingMaterial === 'solid' || item.floatingMaterial === 'clear' ? item.floatingMaterial : defaults.floatingMaterial,
      locale: isLocalePreference(item.locale) ? item.locale : 'system',
      dictationLanguage: item.dictationLanguage === 'zh-CN' || item.dictationLanguage === 'en-US' ? item.dictationLanguage : 'system',
      workView: storedView(item),
      ...(item.backdrop === 'off' || item.backdrop === 'light' || item.backdrop === 'standard' ? { backdrop: item.backdrop } : {}),
      backdropStyle: item.backdropStyle === 'digits' ? 'digits' : 'field',
      motion: item.motion === 'reduce' ? 'reduce' : 'system',
      density: item.density === 'compact' ? 'compact' : 'standard',
      sendKey: item.sendKey === 'mod-enter' ? 'mod-enter' : 'enter',
      followUpDefault: item.followUpDefault === 'queue' ? 'queue' : defaults.followUpDefault,
      rightPanel: parseRightPanelPreference(item.rightPanel),
      projectPanel: parseRightPanelPreference(item.projectPanel, defaults.projectPanel.open),
      ...(agentProfileWidth !== undefined ? { agentProfileWidth } : {}),
      ...(quickChatWidth !== undefined ? { quickChatWidth } : {}),
      ...(inboxListWidth !== undefined ? { inboxListWidth } : {}),
      sidebar: parseSidebarPreference(item.sidebar),
      dockOpen: item.dockOpen === true,
      ...(typeof item.dockHeight === 'number'
      && Number.isInteger(item.dockHeight)
      && item.dockHeight >= DOCK_MIN
      && item.dockHeight <= DOCK_MAX
        ? { dockHeight: item.dockHeight }
        : {}),
      foldedShelves: Array.isArray(item.foldedShelves)
        ? [...new Set(item.foldedShelves.filter((shelf): shelf is string => typeof shelf === 'string'))].slice(0, 256)
        : [],
      sessionLayout: item.sessionLayout === 'computer' || item.sessionLayout === 'merged' ? item.sessionLayout : 'project',
      sessionSort: item.sessionSort === 'created' ? 'created' : 'updated',
      computerOrder: Array.isArray(item.computerOrder)
        ? [...new Set(item.computerOrder.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, 64)
        : [],
      remoteProjectOrder: parseRemoteProjectOrder(item.remoteProjectOrder),
      projectPinsByComputer: projectPinsOf(item.projectPinsByComputer ?? item.crossHostProjectPins),
      ...(item.classicNavigation === true ? { classicNavigation: true } : {}),
      ...(item.sidebarLens === 'projects' || item.sidebarLens === 'collab' ? { sidebarLens: item.sidebarLens } : {}),
      ...(sidebarNav ? { sidebarNav } : {}),
      ...(item.botWordsDismissed === true ? { botWordsDismissed: true } : {}),
      ...(handoffTarget ? { handoffTarget } : {}),
      ...(computerStays ? { computerStays } : {}),
    }
  } catch {
    return { ...defaults }
  }
}

function parseRemoteProjectOrder(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  let hosts = 0
  for (const [hostId, value] of Object.entries(raw)) {
    if (!hostId || !Array.isArray(value)) continue
    const ids = [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, 64)
    if (ids.length === 0) continue
    out[hostId] = ids
    hosts += 1
    if (hosts >= 64) break
  }
  return out
}

function sameSidebarNavIds(a: readonly SidebarNavItemId[], b: readonly SidebarNavItemId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

function cleanSidebarNavIds(space: SidebarNavSpace, raw: readonly unknown[]): SidebarNavItemId[] {
  const allowed = new Set<string>(SIDEBAR_NAV_ALLOWED[space])
  const out: SidebarNavItemId[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !allowed.has(entry)) continue
    const id = entry as SidebarNavItemId
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function parseSidebarNav(raw: unknown): SidebarNavPreference | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const out: SidebarNavPreference = {}
  for (const space of ['code', 'agents'] as const) {
    const value = record[space]
    if (!Array.isArray(value)) continue
    const cleaned = cleanSidebarNavIds(space, value)
    if (!sameSidebarNavIds(cleaned, DEFAULT_SIDEBAR_NAV[space])) out[space] = cleaned
  }
  return out.code !== undefined || out.agents !== undefined ? out : undefined
}

export function setSidebarNav(space: SidebarNavSpace, ids: readonly SidebarNavItemId[] | undefined): void {
  const previous = snapshot().sidebarNav ?? {}
  const next: SidebarNavPreference = { ...previous }
  if (ids === undefined) {
    delete next[space]
  } else {
    const cleaned = cleanSidebarNavIds(space, ids)
    if (sameSidebarNavIds(cleaned, DEFAULT_SIDEBAR_NAV[space])) delete next[space]
    else next[space] = cleaned
  }
  const updated: Preferences = { ...snapshot() }
  if (next.code !== undefined || next.agents !== undefined) updated.sidebarNav = next
  else delete updated.sidebarNav
  current = updated
  storageSet(KEY, JSON.stringify(current))
  for (const listener of listeners) listener()
}

export function setRemoteProjectOrder(hostId: string, ids: string[]): void {
  const previous = snapshot().remoteProjectOrder
  const cleaned = [...new Set(ids.filter(id => id.length > 0))].slice(0, 64)
  setPreference('remoteProjectOrder', { ...previous, [hostId]: cleaned })
}

let current: Preferences | null = null
const listeners = new Set<() => void>()

function snapshot(): Preferences {
  current ??= parsePreferences(storageGet(KEY))
  return current
}

/** The preferences as they stand now, outside a render. */
export function readPreferences(): Preferences {
  return snapshot()
}

export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
  current = { ...snapshot(), [key]: value }
  storageSet(KEY, JSON.stringify(current))
  for (const listener of listeners) listener()
}

/**
 * Changes between 对话 and 看板 on this device; nothing is sent to the Host. 对话 stays mounted under 看板, so the window
 * cross-fades as a whole (160ms) where the browser can do that. Reduced motion or an open security surface skips the
 * cross-fade. `along` changes in the same step what the view needs, such as the computer on stage.
 */
export function switchWorkView(view: WorkView, along?: () => void): void {
  if (snapshot().workView === view) {
    along?.()
    return
  }
  fadeView(() => {
    along?.()
    setPreference('workView', view)
  })
}

/** Changes what stands in 对话's place in one step, with the window's cross-fade. */
export function fadeView(apply: () => void): void {
  void crossFade(() => {
    flushSync(apply)
  }, 'viewSwitch')
}

/** The monochrome workspace starts plain. Other palettes keep the lighter default on phones. */
export function backdropLevel({ backdrop, palette }: Pick<Preferences, 'backdrop' | 'palette'>, phone: boolean): BackdropPreference {
  if (backdrop !== undefined) return backdrop
  if (palette === 'mono') return 'off'
  return phone ? 'light' : 'standard'
}

export function applyAppearance({
  motion,
  density,
  palette,
  accent,
  floatingMaterial,
}: Pick<Preferences, 'motion' | 'density' | 'palette' | 'accent' | 'floatingMaterial'>): void {
  const { dataset } = document.documentElement
  setReducedMotion(motion === 'reduce')
  if (density === 'compact') dataset.density = 'compact'
  else delete dataset.density
  dataset.palette = palette
  dataset.deviceAccent = accent
  dataset.floatingMaterial = floatingMaterial
}

export function usePreferences(): Preferences {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    snapshot,
    () => defaults,
  )
}

/**
 * The browser bar takes the sidebar's grey (--sidebar), the window's own colour, at every width: from 768px the canvas
 * is inset on it, and a phone's pages put their headers on it.
 */
const themeColors = { light: '#ebebef', dark: '#09090b' }

/** The colour for one theme-color meta, read from its media query (index.html qualifies each by scheme). */
export function themeColorFor(media: string, theme: ThemePreference): string {
  const scheme = theme === 'system' ? (media.includes('dark') ? 'dark' : 'light') : theme
  return themeColors[scheme]
}

/**
 * `system` leaves the media query in charge; explicit choices pin `data-theme`. The colours switch at once, without
 * the transitions of hover fills and fields.
 */
export function applyTheme(theme: ThemePreference): void {
  switchTheme(() => {
    const root = document.documentElement
    if (theme === 'system') root.removeAttribute('data-theme')
    else root.dataset.theme = theme
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
      meta.content = themeColorFor(meta.media, theme)
  })
}
