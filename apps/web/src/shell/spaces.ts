import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { storageScope, type HostRef } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { listedAgentMap, retiredAgentChat } from '../core/projection.ts'
import { needsYouCount, type NeedsYouItem } from '../core/needsYou.ts'
import { readSpace, spaceKey, spaceOf, writeSpace, type Space } from '../sessions.ts'
import type { MyAgentTarget, ShellEntry, ShellRoute } from './routes.ts'

/**
 * The place the shell is in: 我的 Agent's own pages, or the open session's place (a delegated session belongs to 我的
 * Agent); the new-session page is Code's home. A session the Host has not listed yet, and the pages both places share
 * (应用, 设置), keep the place last shown. Without 我的 Agent there is only Code.
 */
export function currentSpace({
  agents,
  entry,
  selectedId,
  selected,
  remembered,
  start = false,
}: {
  agents: boolean
  entry: ShellEntry
  selectedId: string | null
  selected: Pick<TaskSummary, 'agent' | 'generalChat'> | undefined
  remembered: Space
  start?: boolean | undefined
}): Space {
  if (start) return 'code'
  if (!agents) return 'code'
  if (entry === 'agents') return 'agents'
  if (entry === 'sessions') {
    if (selected) return spaceOf(selected)
    if (selectedId === null) return 'code'
  }
  return remembered
}

/**
 * Which places of this page's computer hold something of 「需要你」; a segment shows its dot only while it is not the place
 * shown. Without 我的 Agent there is no other place to call from.
 */
export function placeWaits(needsYouHere: readonly NeedsYouItem[], agents: boolean): Record<Space, boolean> {
  const waits = (space: Space) => agents && needsYouCount(needsYouHere, { space }) > 0
  return { code: waits('code'), agents: waits('agents') }
}

/**
 * Where a place was left: a session, or (for 我的 Agent) one of its pages. A page with a button of its own on the rail
 * (需要你, 定时任务) is no list's place: it is not kept, so a list's button never leads back to it.
 */
export type Left =
  | { kind: 'session'; id: string }
  | {
      kind: 'page'
      myAgent?: MyAgentTarget | undefined
      roomId?: string | undefined
      topics?: boolean | undefined
    }
  | { kind: 'start'; projectId?: string }

/** A page the rail has a button for: it stands on the stage beside either list and belongs to neither. */
export const railPage = (route: ShellRoute): boolean => route.inbox === true || (route.entry === 'agents' && route.schedules === true)

/**
 * Going to a place: back to the session it was left on while that session is still its own and not archived (Code also
 * keeps an open session of its own), else its home: the new-session page, or 我的 Agent's list or the page it was left
 * on (an active Chat Room, an Agent's page, or the topics view). `choose` is the session to open, when it is not the one open.
 */
export function spaceMove({
  target,
  left,
  selected,
  selectedId,
  tasks,
  rooms,
  agentIds,
}: {
  target: Space
  left: Left | undefined
  selected: TaskSummary | undefined
  selectedId: string | null
  tasks: readonly TaskSummary[]
  rooms?: readonly { id: string; archived?: boolean | undefined }[] | undefined
  agentIds?: { has(id: string): boolean } | undefined
}): { route: ShellRoute; choose?: string | null } {
  const session =
    left?.kind === 'session' ? tasks.find(task => task.id === left.id && spaceOf(task) === target && !task.archived) : undefined
  const opening = (id: string | null) => (id === selectedId ? {} : { choose: id })
  if (target === 'code') {
    if (left?.kind === 'start')
      return { route: { entry: 'sessions', start: true, ...(left.projectId ? { projectId: left.projectId } : {}) } }
    const here = selected && spaceOf(selected) === 'code' ? selected.id : undefined
    return { route: { entry: 'sessions' }, ...opening(here ?? session?.id ?? null) }
  }
  if (session && !retiredAgentChat(session, agentIds)) return { route: { entry: 'sessions' }, ...opening(session.id) }
  if (left?.kind === 'page') {
    if (left.roomId) {
      const stillOpen = !rooms || rooms.some(room => room.id === left.roomId && !room.archived)
      if (stillOpen) return { route: { entry: 'agents', roomId: left.roomId } }
    }
    if (left.topics) return { route: { entry: 'agents', topics: true } }
    if (left.myAgent) {
      const stillExists = left.myAgent.id === 'new' || !agentIds || agentIds.has(left.myAgent.id)
      if (stillExists) return { route: { entry: 'agents', myAgent: left.myAgent } }
    }
  }
  return { route: { entry: 'agents' } }
}

/** The place switches: the segmented one, the tablet rail's buttons and the phone's tabs. */
const SPACE_SWITCHES = '.space-switch, .space-buttons, .phone-tabs'
const SPACE_CHECKED = '.space-switch [aria-checked="true"], .space-buttons [aria-pressed="true"], .phone-tabs [aria-current="page"]'

const visibleSpaceControl = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    element => element.checkVisibility({ visibilityProperty: true }) && !element.closest('[inert]'),
  )

/**
 * Keep a place switch focused on its checked segment. A keyboard or menu command prefers the destination's
 * primary action. In both cases yield to any control the user has already moved to while the list was changing.
 */
export function keepSwitchFocus(before: Element | null, primaryFor?: Space): (() => void) | undefined {
  if (!primaryFor && (!(before instanceof HTMLElement) || !before.closest(SPACE_SWITCHES))) return undefined
  return () => {
    if (document.activeElement !== before && document.activeElement !== document.body) return
    const control =
      (primaryFor === 'agents' ? visibleSpaceControl('.sidebar-agent-actions .sidebar-nav-row') : undefined)
      ?? (primaryFor ? visibleSpaceControl('[data-space-primary]') : undefined)
      ?? visibleSpaceControl(SPACE_CHECKED)
    control?.focus({ preventScroll: true })
  }
}

/**
 * Apply only the latest switch on the first frame of its list. This runs before the start page's
 * own focus fallback and still yields to a control the user has entered since the command.
 */
export function useSpaceFocus() {
  const frame = useRef<number | null>(null)
  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
  }, [])
  useLayoutEffect(() => cancel, [cancel])
  return useCallback(
    (primaryFor?: Space) => {
      cancel()
      const restore = keepSwitchFocus(document.activeElement, primaryFor)
      if (restore) frame.current = requestAnimationFrame(restore)
    },
    [cancel],
  )
}

/**
 * An inactive Agent page and other computers can stay mounted. Focus only this shell's overview editor, and open the
 * fold it waits in the way the browser's find does.
 */
export function focusOverviewDraft(frame: HTMLElement | null): boolean {
  if (!frame) return false
  const shut = (input: Element) => input.closest('[hidden="until-found"]')
  const field = [...frame.querySelectorAll<HTMLTextAreaElement>('.agents-page[data-view="home"] textarea[data-agent-overview-draft]')].find(
    input => {
      if (input.closest('.app-shell') !== frame || input.matches(':disabled') || input.readOnly) return false
      const shown = shut(input)?.parentElement ?? input
      return (
        !shown.closest('[inert], [hidden], [aria-hidden="true"]')
        && shown.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
    },
  )
  if (!field) return false
  const fold = shut(field)
  if (fold) flushSync(() => fold.dispatchEvent(new Event('beforematch')))
  field.focus()
  return field.ownerDocument.activeElement === field
}

/** Whether the home was showing over the open session when this tab last drew Code; kept for the tab, per device. */
const homeKey = (api: HostRef, deviceId: string) => `latch.home.${storageScope(api)}.${deviceId}`

export function readHomeProject(api: HostRef, deviceId: string): string | undefined {
  try {
    return sessionStorage.getItem(homeKey(api, deviceId) + '.project') || undefined
  } catch {
    return undefined
  }
}

export function readHomeShown(api: HostRef, deviceId: string): boolean {
  try {
    return sessionStorage.getItem(homeKey(api, deviceId)) === '1'
  } catch {
    return false
  }
}

export function writeHomeShown(api: HostRef, deviceId: string, shown: boolean, projectId?: string): void {
  try {
    if (shown && projectId) sessionStorage.setItem(homeKey(api, deviceId) + '.project', projectId)
    else sessionStorage.removeItem(homeKey(api, deviceId) + '.project')
    if (shown) sessionStorage.setItem(homeKey(api, deviceId), '1')
    else sessionStorage.removeItem(homeKey(api, deviceId))
  } catch {
    /* Without storage a reload opens the session, which is still there under the home. */
  }
}

/**
 * On a cold start a wide window opens the place this device was last in (Code's start screen, or 我的 Agent's list); a
 * phone opens on its session list. A reload restores the open session, and the start screen over it when that is what
 * was showing: it is a place, not a way to a session.
 */
export function initialRoute(api: HostRef, deviceId: string, agents: boolean, wide: boolean, restoring: boolean, home = false): ShellRoute {
  return agents && wide && !restoring && readSpace(spaceKey(api, deviceId)) === 'agents'
    ? { entry: 'agents' }
    : { entry: 'sessions', ...((wide && !restoring) || home ? { start: true } : {}) }
}

/**
 * The two places and the way between them. Going to a place returns to where it was left (a session that is still its
 * own, or 我的 Agent's page), otherwise to its home: the new-session page, or 我的 Agent's list. The place is kept per
 * device.
 */
export function useSpaces({
  snapshot,
  agents,
  route,
  setRoute,
  selectedId,
  selected,
  choose,
  leave,
}: {
  snapshot: AppSnapshot
  agents: boolean
  route: ShellRoute
  setRoute: (route: ShellRoute) => void
  selectedId: string | null
  selected: TaskSummary | undefined
  choose: (id: string | null) => void
  /** Closes what a move away closes: the tablet's drawer, a phone's new-session sheet. */
  leave: () => void
}) {
  const key = spaceKey(useApi(), snapshot.device.id)
  const remembered = useRef<Space | null>(null)
  if (remembered.current === null) remembered.current = readSpace(key)
  const space = currentSpace({
    agents,
    entry: route.entry,
    selectedId,
    selected,
    remembered: remembered.current,
    start: route.start,
  })
  // The place shown is the one to keep while a shared page or an unlisted session is open.
  useLayoutEffect(() => {
    if (agents) remembered.current = space
  }, [agents, space])
  useEffect(() => {
    if (agents) writeSpace(key, space)
  }, [agents, key, space])
  const left = useRef<Record<Space, Left | undefined>>({ code: undefined, agents: undefined })
  useEffect(() => {
    if (!agents || railPage(route)) return
    if (route.start) {
      left.current.code = { kind: 'start', ...(route.projectId ? { projectId: route.projectId } : {}) }
      return
    }
    if (route.entry === 'sessions' && selectedId !== null) left.current[space] = { kind: 'session', id: selectedId }
    else if (route.entry === 'sessions' && space === 'code') left.current.code = undefined
    else if (route.entry === 'agents') {
      left.current.agents = {
        kind: 'page',
        myAgent: route.myAgent,
        roomId: route.roomId,
        topics: route.topics,
      }
    }
  }, [
    agents,
    space,
    route.entry,
    route.inbox,
    route.myAgent,
    route.roomId,
    route.schedules,
    route.topics,
    route.start,
    route.projectId,
    selectedId,
  ])
  const goSpace = (target: Space) => {
    if (target === 'agents' && !agents) return
    leave()
    const knownAgents = listedAgentMap(snapshot)
    const move = spaceMove({
      target,
      left: left.current[target],
      selected,
      selectedId,
      tasks: snapshot.tasks,
      rooms: knownAgents !== undefined ? (snapshot.agentRooms ?? []) : undefined,
      agentIds: knownAgents,
    })
    setRoute(move.route)
    if (move.choose !== undefined) choose(move.choose)
  }
  return { space, goSpace }
}

/**
 * Where a phone goes back to from a session: a conversation in 我的 Agent to its list, where its Agent's row opens it
 * again; anything else (or without 我的 Agent) to Code's list, which is null here.
 */
export function backRoute(task: Pick<TaskSummary, 'agent' | 'generalChat'> | undefined, hasAgents: boolean): ShellRoute | null {
  return hasAgents && task && spaceOf(task) === 'agents' ? { entry: 'agents' } : null
}
