import { MOTION } from '@latch-code/ui'

/** Match the visible edge and outer margin of a floating inspector in layout.css. */
const SHEET_GAP = 52 + 8
/** A tablet's navigation rail in the 侧栏 layout. */
export const TABLET_RAIL = 60
/** The sidebar: 264 by default, snapping shut when dragged narrower than 160. */
export const SIDEBAR_DEFAULT = 264
export const SIDEBAR_MIN = 220
const SIDEBAR_SNAP = 160
/** How long a drag that snaps the panel shut or open lets its track slide: --m-panel and a frame. */
export const SIDEBAR_SNAP_MS = MOTION.panel + 20
/** The right panel: 520 by default, taking at most the space left by the conversation. */
export const RIGHT_PANEL_DEFAULT = 520
/** Project tasks open beside the composer, independently of the last session's files or diff. */
export const PROJECT_PANEL_DEFAULT = 400
/** The docked chat as drawn. The window also gives it a gutter on each side. */
export const QUICK_CHAT_DEFAULT = 336
export const QUICK_CHAT_MIN = 320
const QUICK_CHAT_GUTTERS = 16
/** The inbox's list, and what its detail keeps beside it. */
export const INBOX_LIST_MIN = 248
const INBOX_LIST_MAX = 264
const INBOX_DETAIL_MIN = 440
export const PROFILE_DEFAULT = 400
export const AGENT_PANEL_MIN = 320
export const RIGHT_PANEL_MIN = 360
export const DOCK_DEFAULT = 220
export const DOCK_MIN = 140
export const DOCK_MAX = 680
/** 改动 asks for more, unless the person chose a width: 660, or 860 when its file tree is wanted, down to what the conversation leaves. */
const CHANGES_PANEL = 660
const CHANGES_PANEL_TREE = 860
const CHANGES_SHEET = 420
/**
 * The conversation, and with it the session's title in its head, stays at least this wide: the right panel gives way to
 * it down to its own minimum, and below that floats over it.
 */
export const CONVERSATION_MIN = 440
const TABLET_FROM = 768

export interface SidebarPreference {
  /** The dragged width; absent means the default. */
  width?: number
  collapsed: boolean
}

export interface RightPanelPreference {
  /** Whether to show the panel when it fits beside the conversation. */
  open: boolean
  /** The dragged width; absent means the default. */
  width?: number
}

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined)
/** Save the chosen size across displays. Only layout clamps it to the current window. */
export const panelWidthPreference = (value: unknown, min: number): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined

export function parseSidebarPreference(value: unknown): SidebarPreference {
  const width = panelWidthPreference(field(value, 'width'), SIDEBAR_MIN)
  return { ...(width !== undefined ? { width } : {}), collapsed: field(value, 'collapsed') === true }
}

export function parseRightPanelPreference(value: unknown, defaultOpen = false): RightPanelPreference {
  const open = field(value, 'open')
  const width = panelWidthPreference(field(value, 'width'), RIGHT_PANEL_MIN)
  return { open: typeof open === 'boolean' ? open : defaultOpen, ...(width !== undefined ? { width } : {}) }
}

/** The widest the sidebar may be: the conversation keeps its minimum and whatever stands on its far side. */
export function sidebarMax(windowWidth: number, beside = 0, mainMin = CONVERSATION_MIN): number {
  return Math.max(SIDEBAR_MIN, windowWidth - mainMin - beside)
}

export function clampSidebar(width: number, windowWidth: number, beside = 0, mainMin = CONVERSATION_MIN): number {
  return Math.round(Math.min(Math.max(width, SIDEBAR_MIN), sidebarMax(windowWidth, beside, mainMin)))
}

/** What a drag position or key means for the panel: a width, or shut when dragged past the snap point. */
export function sidebarAfterDrag(
  raw: number,
  windowWidth: number,
  beside = 0,
  mainMin = CONVERSATION_MIN,
): { collapsed: true } | { collapsed: false; width: number } {
  return raw < SIDEBAR_SNAP ? { collapsed: true } : { collapsed: false, width: clampSidebar(raw, windowWidth, beside, mainMin) }
}

/** A docked column also leaves room for the sidebar and the conversation. */
export function rightPanelMax(windowWidth: number, left = 0, min = RIGHT_PANEL_MIN): number {
  const room = windowWidth - left - CONVERSATION_MIN
  return room >= min ? room : Math.max(min, windowWidth - left - SHEET_GAP)
}

export function clampRightPanel(width: number, windowWidth: number, left = 0, min = RIGHT_PANEL_MIN): number {
  return Math.round(Math.min(Math.max(width, min), rightPanelMax(windowWidth, left, min)))
}

/** The space the docked chat takes from the stage. The viewport breakpoint does not change with it. */
export function quickChatSpace(width: number): number {
  return width + QUICK_CHAT_GUTTERS
}

/** `room` is what the conversation and the chat share: the chat docks only where both fit at its default width. */
export function quickChatFits(room: number): boolean {
  return room >= CONVERSATION_MIN + quickChatSpace(QUICK_CHAT_DEFAULT)
}

export function quickChatMax(room: number): number {
  return Math.max(QUICK_CHAT_DEFAULT, room - CONVERSATION_MIN - QUICK_CHAT_GUTTERS)
}

export function clampQuickChat(width: number | undefined, room: number): number {
  return Math.round(Math.min(Math.max(width ?? QUICK_CHAT_DEFAULT, QUICK_CHAT_MIN), quickChatMax(room)))
}

/**
 * What a right panel leaves to the docked chat. A chat dragged wide narrows, down to its default, for a panel that can
 * then stand as a column, so the panel is placed by this and not by the space the chat takes while alone. It depends on
 * the stage only: placed by each other's current width, the two would never settle.
 */
export function quickChatInset(space: number, stage: number): number {
  return Math.min(space, Math.max(quickChatSpace(QUICK_CHAT_DEFAULT), stage - CONVERSATION_MIN - RIGHT_PANEL_MIN))
}

export function inboxListMax(stage: number): number {
  return Math.max(INBOX_LIST_MIN, stage - INBOX_DETAIL_MIN)
}

/** The list as inbox.css lays it out: 30% of the stage within limits until it is dragged. */
export function inboxListWidth(width: number | undefined, stage: number): number {
  const wanted = width ?? Math.min(stage * 0.3, INBOX_LIST_MAX)
  return Math.round(Math.min(Math.max(wanted, INBOX_LIST_MIN), inboxListMax(stage)))
}

/** A short window lends the dock less space so the composer and a strip of dialogue remain reachable. */
export function dockMax(windowHeight: number): number {
  return Math.max(96, Math.min(DOCK_MAX, windowHeight - 250, Math.round(windowHeight * 0.57)))
}

export function clampDockHeight(height: number, windowHeight: number): number {
  return Math.round(Math.min(dockMax(windowHeight), Math.max(height, DOCK_MIN)))
}

export type RightPanelPlacement =
  /** Beside the conversation, `width` wide. */
  | { kind: 'column'; width: number }
  /** Over the conversation, which would otherwise go under its minimum. */
  | { kind: 'sheet'; width: number }
  /** In the conversation's place: a phone's pushed page, or the panel maximised. */
  | { kind: 'page' }

/** How wide 改动 opens beside a conversation, or over one that cannot keep its minimum. */
export function changesPanelWidth(windowWidth: number, left: number, tree = false): number {
  const room = windowWidth - left - CONVERSATION_MIN
  return room >= RIGHT_PANEL_MIN ? Math.min(tree ? CHANGES_PANEL_TREE : CHANGES_PANEL, room) : CHANGES_SHEET
}

/** Keep the physical viewport for the phone breakpoint. `left` counts occupied columns outside this panel. */
export function placeRightPanel({
  windowWidth,
  width,
  left,
  min = RIGHT_PANEL_MIN,
}: {
  windowWidth: number
  width?: number
  left: number
  min?: number
}): RightPanelPlacement {
  if (windowWidth < TABLET_FROM) return { kind: 'page' }
  const wanted = clampRightPanel(width ?? RIGHT_PANEL_DEFAULT, windowWidth, left, min)
  const room = windowWidth - left - CONVERSATION_MIN
  return { kind: room >= min ? 'column' : 'sheet', width: wanted }
}
