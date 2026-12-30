import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AlarmClock,
  ArrowLeft,
  ArrowRight,
  Clock3,
  LayoutDashboard,
  Store,
  FolderGit2,
  MessageSquare,
  MessagesSquare,
  Inbox,
  SquareTerminal,
  UserRound,
  type LucideIcon,
} from 'lucide-react'
import { Dialog, IconButton } from '@latch-code/ui'
import { isBackingSession } from '@latch-code/protocol'
import { isPersonalChat, topicOwner } from '../agents/chat.ts'
import { findAgent, readsAgents } from '../agents/model.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { projectName } from '../projects.tsx'
import { SHELL_COPY } from './copy.ts'
import { WORK_NAV } from './SpaceNav.tsx'
import type { ShellRoute } from './routes.ts'
import type { ShellState } from './useShellLayout.tsx'

const C = defineCopy(
  {
    recent: '最近访问',
    back: '后退',
    forward: '前进',
    project: '项目总览',
    session: '代码会话',
    room: '聊天室',
    agent: '主对话',
    profile: '同事主页',
    inbox: '需要你',
    home: '新会话',
    agents: '我的 Agent',
    empty: '打开项目、会话或同事后，可从这里返回。',
  },
  {
    recent: 'Recent visits',
    back: 'Back',
    forward: 'Forward',
    project: 'Project overview',
    session: 'Code session',
    room: 'Chat room',
    agent: 'Main chat',
    profile: 'Agent home',
    inbox: 'Needs you',
    home: 'New session',
    agents: 'My agents',
    empty: 'Open a project, session or agent to revisit it here.',
  },
)
type Visit = {
  kind:
    | 'project'
    | 'session'
    | 'room'
    | 'agent'
    | 'profile'
    | 'inbox'
    | 'home'
    | 'agents'
    | 'schedules'
    | 'topics'
    | 'new'
    | 'board'
    | 'marketplace'
  id: string
  work?: 'code' | 'collaboration'
  /** The visit's own route. A project page is found where it was left, a new Agent's page with what it was opened from. */
  route?: ShellRoute
  inboxOrigin?: ShellState['inboxOrigin']
}
type Trail = { scope: string; stack: Visit[]; index: number; recent: Visit[]; seeking?: number }
const same = (a: Visit | undefined, b: Visit) => a?.kind === b.kind && a.id === b.id && a.work === b.work
function remember(items: Visit[], { kind, id, work }: Visit): Visit[] {
  // 新建 Agent is a form, not a place to look for.
  if (kind === 'new') return items
  return [{ kind, id, ...(work ? { work } : {}) }, ...items.filter(v => v.kind !== kind || v.id !== id)].slice(0, 7)
}
function current(shell: ShellState, underneath = false): Visit | undefined {
  if (!shell.onStage || shell.underSettings || shell.remoteStageActive) return undefined
  if (!underneath) {
    if (shell.marketplace) return shell.marketplaceBackInPage ? undefined : { kind: 'marketplace', id: '' }
    if (shell.board) return { kind: 'board', id: '' }
  }
  const { pageUnderMarket: route, selectedId } = shell
  if (route.entry === 'agents') {
    if (route.roomId) return { kind: 'room', id: route.roomId }
    if (route.myAgent) {
      const { id, tab, work } = route.myAgent
      if (id === 'new') return { kind: 'new', id: '', route }
      return tab === 'home' ? { kind: 'profile', id, ...(work ? { work } : {}) } : { kind: 'agent', id }
    }
    if (route.topics) return { kind: 'topics', id: '' }
    if (route.schedules) return { kind: 'schedules', id: '' }
    if (!route.agent) return { kind: 'agents', id: '' }
  }
  if (route.entry !== 'sessions') return undefined
  if (route.inbox) return { kind: 'inbox', id: '', route, inboxOrigin: shell.inboxOrigin }
  if (route.projectId) return { kind: 'project', id: route.projectId, route }
  if (route.start) return { kind: 'home', id: '' }
  if (selectedId) {
    const task = shell.summary
    const owner = task?.id === selectedId && isPersonalChat(shell.snapshot, task) ? topicOwner(task) : undefined
    return owner ? { kind: 'agent', id: owner } : { kind: 'session', id: selectedId }
  }
  return undefined
}
type Destination = { label: string; caption: string; icon: LucideIcon; go: () => void }
// Resolve titles and access only on the current Host. Never retain message text or stale action closures in history.
function resolve(shell: ShellState, { kind, id, work, route, inboxOrigin }: Visit): Destination | undefined {
  const { snapshot } = shell
  if (!shell.access.scopes.has('view')) return undefined
  if (kind === 'board') return { label: WORK_NAV.board, caption: '', icon: LayoutDashboard, go: () => shell.openBoard() }
  if (kind === 'marketplace' && shell.canBrowseMarketplace)
    return { label: SHELL_COPY.marketplace, caption: '', icon: Store, go: shell.openMarketplace }
  if (kind === 'project') {
    const w = shell.catalog?.workspaces.find(p => p.id === id && !p.unavailable)
    const go = () => (route ? shell.returnToProject(route) : shell.showProject(id))
    if (w) return { label: projectName(w), caption: C.project, icon: FolderGit2, go }
  }
  if (kind === 'session') {
    const t = snapshot.tasks.find(task => task.id === id)
    if (t && !t.archived && !isBackingSession(t))
      return { label: t.title, caption: t.worktree?.branch ?? t.branch ?? C.session, icon: SquareTerminal, go: () => shell.choose(id) }
  }
  if (kind === 'inbox') return { label: C.inbox, caption: '', icon: Inbox, go: () => shell.visitInbox(route?.inboxKey, inboxOrigin) }
  if (kind === 'home' && shell.canStart) return { label: C.home, caption: '', icon: MessageSquare, go: shell.visitHome }
  if (!readsAgents(snapshot)) return undefined
  if (kind === 'room') {
    const r = snapshot.agentRooms?.find(room => room.id === id && !room.archived)
    if (r) return { label: r.title, caption: C.room, icon: MessagesSquare, go: () => shell.openAgentRoom(id) }
  }
  if (kind === 'agent' || kind === 'profile') {
    const agent = findAgent(snapshot, id)
    if (agent)
      return kind === 'profile'
        ? {
            label: agent.name,
            caption: C.profile,
            icon: UserRound,
            go: () => shell.openMyAgent({ id, tab: 'home', ...(work ? { work } : {}) }),
          }
        : { label: agent.name, caption: C.agent, icon: MessageSquare, go: () => shell.openMyAgent({ id }) }
  }
  if (kind === 'schedules' && shell.catalog?.features?.automations)
    return { label: SHELL_COPY.schedules, caption: '', icon: AlarmClock, go: shell.openAgentSchedules }
  if (kind === 'topics')
    return {
      label: SHELL_COPY.allChats,
      caption: '',
      icon: MessagesSquare,
      go: () => shell.openAgentTopics(shell.agentsFilter === 'archived'),
    }
  if (kind === 'new' && route && shell.access.scopes.has('run'))
    return { label: SHELL_COPY.newAgent, caption: '', icon: UserRound, go: () => shell.openMyAgent(route.myAgent, true) }
  if (kind === 'agents') return { label: C.agents, caption: '', icon: UserRound, go: () => shell.openMyAgent() }
  return undefined
}
const History = createContext<{ back?: () => void; forward?: () => void } | null>(null)
const focusSelector =
  'button:not([disabled]):not([aria-disabled="true"]),a[href]:not([aria-disabled="true"]),input:not([disabled]):not([aria-disabled="true"]),textarea:not([disabled]):not([aria-disabled="true"]),[contenteditable="true"],[tabindex="0"]:not([aria-disabled="true"])'
const preferredSelector =
  ':is([aria-current="page"],.inbox-list [aria-current="true"],[aria-checked="true"]):not([disabled]):not([aria-disabled="true"]),textarea:not([disabled]):not([aria-disabled="true"]),[contenteditable="true"]'
function cycle(frame: HTMLElement, reverse: boolean) {
  const areas = [
    '.work-rail',
    '.sidebar-body, .inbox-list',
    '.board-surface:not([hidden]):not([inert]),.project-workspace:not([inert]),.work-inbox:not([inert]) .inbox-preview,.workspace:not([inert]),.code-home:not([inert]),.agents-page:not([hidden]):not([inert]),.marketplace-workspace:not([hidden]):not([inert]),.apps-page:not([hidden]):not([inert])',
    '.pj-panel,.inspector-column,.quick-chat',
    '.terminal-dock',
  ]
  const active = document.activeElement
  const visible = (node: HTMLElement) =>
    !node.closest('[hidden],[inert],[aria-hidden=true]') && node.checkVisibility({ checkVisibilityCSS: true })
  const zones = areas.flatMap(sel => Array.from(frame.querySelectorAll<HTMLElement>(sel)).filter(visible))
  const targets = zones.flatMap(zone => {
    const inside = (t: HTMLElement) => visible(t) && !zones.some(z => z !== zone && zone.contains(z) && z.contains(t))
    const target =
      Array.from(zone.querySelectorAll<HTMLElement>(preferredSelector)).find(inside)
      ?? Array.from(zone.querySelectorAll<HTMLElement>(focusSelector)).find(inside)
    return target ? [{ zone, target }] : []
  })
  if (!targets.length) return false
  const i = targets.findLastIndex(z => z.zone.contains(active))
  targets[i < 0 ? (reverse ? targets.length - 1 : 0) : (i + (reverse ? -1 : 1) + targets.length) % targets.length].target.focus({
    preventScroll: true,
  })
  return true
}

export function WorkHistory({ shell, children }: { shell: ShellState; children: ReactNode }) {
  const enabled = shell.workbenchRail && !shell.remoteStageActive && shell.onStage && !shell.underSettings
  const scope = snapshotAuthority(shell.snapshot)
  const here = enabled ? current(shell) : undefined
  const [trail, save] = useState<Trail>({ scope, stack: [], index: -1, recent: [] })
  const [dialog, open] = useState(false)
  if (trail.scope !== scope) {
    save({ scope, stack: [], index: -1, recent: [] })
    if (dialog) open(false)
  } else if (here && !same(trail.stack[trail.index], here)) {
    // An editor may veto navigation. Advance the cursor only after reaching the destination.
    const arrived = trail.seeking !== undefined && same(trail.stack[trail.seeking], here)
    // A new Agent's page gives its place to what it leads to: back then passes over a form that is done with.
    const end = trail.index + (trail.stack[trail.index]?.kind === 'new' ? 0 : 1)
    const stack = arrived ? trail.stack : [...trail.stack.slice(0, end), here].slice(-36)
    save({ scope, stack, index: arrived ? trail.seeking! : stack.length - 1, recent: remember(trail.recent, here) })
  } else if (here?.route && trail.stack[trail.index]?.route !== here.route) {
    // The same project was opened anew in place: this entry now stands for that visit.
    save({ ...trail, stack: trail.stack.with(trail.index, here) })
  }
  if (dialog && !enabled) open(false)
  const visit = useStableCallback((index: number) => {
    const next = trail.stack[index]
    if (!next || !enabled || trail.scope !== scope) return
    const target = resolve(shell, next)
    if (!target) return
    save({ ...trail, seeking: index })
    // A covered page is still mounted. Reveal it directly to preserve drafts, focus and the scroll anchor.
    if (shell.marketplace && (shell.keepBoard ? next.kind === 'board' : same(current(shell, true), next))) shell.dismissMarketplace()
    else if (shell.board && same(current(shell, true), next)) shell.showView('chat')
    else target.go()
  })
  const action = useMemo(() => {
    if (!shell.workbenchRail) return null
    if (!enabled || trail.scope !== scope || (shell.marketplace && shell.marketplaceBackInPage)) return {}
    const step = (delta: number) => {
      for (let i = trail.index + delta; i >= 0 && i < trail.stack.length; i += delta) {
        const v = trail.stack[i]
        // A removed destination between two visits to the same page must not trap the history cursor.
        if (!same(trail.stack[trail.index], v) && resolve(shell, v)) return () => visit(i)
      }
    }
    const back = step(-1),
      forward = step(1)
    return { ...(back ? { back } : {}), ...(forward ? { forward } : {}) }
  }, [
    shell.workbenchRail,
    shell.marketplace,
    shell.marketplaceBackInPage,
    shell.canBrowseMarketplace,
    enabled,
    trail,
    shell.snapshot.tasks,
    shell.snapshot.agentRooms,
    shell.snapshot.customAgents,
    shell.snapshot.generalAgent,
    shell.catalog,
    shell.canStart,
    scope,
    visit,
  ])
  const key = useStableCallback((e: KeyboardEvent) => {
    if (!enabled || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat || e.ctrlKey || e.metaKey) return
    if (e.key !== 'F6' && !(e.altKey && e.shiftKey && e.code === 'KeyH')) return
    const frame = shell.appShell.current
    if (
      !frame
      || dialog
      || shell.commandOpen
      || shell.shortcutsOpen
      || document.querySelector('dialog[open],:popover-open:not([role=tooltip])')
    )
      return
    if (e.key === 'F6' && !e.altKey && cycle(frame, e.shiftKey)) e.preventDefault()
    if (e.altKey && e.shiftKey && e.code === 'KeyH') {
      e.preventDefault()
      open(true)
    }
  })
  useEffect(() => {
    if (!enabled) return
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [enabled, key])
  return (
    <History.Provider value={action}>
      {children}
      {enabled && dialog && trail.scope === scope && (
        <Dialog title={C.recent} open onClose={() => open(false)} size="md">
          <div
            className="work-recent"
            onKeyDown={e => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
              const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button'))
              if (!items.length) return
              e.preventDefault()
              const idx = items.indexOf(document.activeElement as HTMLButtonElement)
              const next =
                e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? items.length - 1
                    : e.key === 'ArrowDown'
                      ? (idx + 1) % items.length
                      : (idx - 1 + items.length) % items.length
              items[next]?.focus()
            }}>
            {(() => {
              const entries = trail.recent.flatMap(v => {
                const dest = resolve(shell, v)
                return dest ? [{ v, dest }] : []
              })
              const focusIdx = Math.max(
                0,
                entries.findIndex(({ v }) => !here || !same(here, v)),
              )
              return entries.map(({ v, dest }, idx) => {
                const Icon = dest.icon
                return (
                  <button
                    key={v.kind + ':' + v.id}
                    type="button"
                    data-autofocus={idx === focusIdx ? '' : undefined}
                    aria-current={here && same(here, v) ? 'page' : undefined}
                    onClick={() => {
                      open(false)
                      if (!same(here, v)) dest.go()
                    }}>
                    <Icon size={16} aria-hidden />
                    <span>
                      <VisibleText text={dest.label} />
                    </span>
                    <small>
                      <VisibleText text={dest.caption} />
                    </small>
                  </button>
                )
              })
            })()}
            {!trail.recent.length && <p>{C.empty}</p>}
          </div>
        </Dialog>
      )}
    </History.Provider>
  )
}
export function HistoryButtons() {
  const h = useContext(History)
  return h ? (
    <div className="work-travel">
      <IconButton size="sm" icon={ArrowLeft} label={C.back} disabled={!h.back} onClick={h.back} />
      <IconButton size="sm" icon={ArrowRight} label={C.forward} disabled={!h.forward} onClick={h.forward} />
    </div>
  ) : null
}
