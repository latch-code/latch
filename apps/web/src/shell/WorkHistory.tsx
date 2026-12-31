import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { IconButton } from '@latch-code/ui'
import { isBackingSession } from '@latch-code/protocol'
import { isPersonalChat, topicOwner } from '../agents/chat.ts'
import { findAgent, readsAgents } from '../agents/model.ts'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { SHELL_COPY } from './copy.ts'
import type { ShellRoute } from './routes.ts'
import type { ShellState } from './useShellLayout.tsx'

const C = defineCopy(
  {
    back: '后退',
    forward: '前进',
  },
  {
    back: 'Back',
    forward: 'Forward',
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
type Trail = { scope: string; stack: Visit[]; index: number; seeking?: number }
const same = (a: Visit | undefined, b: Visit) => a?.kind === b.kind && a.id === b.id && a.work === b.work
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
// Resolve navigation targets and access only on the current Host. Never retain message text or stale action closures in history.
function resolve(shell: ShellState, { kind, id, work, route, inboxOrigin }: Visit): (() => void) | undefined {
  const { snapshot } = shell
  if (!shell.access.scopes.has('view')) return undefined
  if (kind === 'board') return () => shell.openBoard()
  if (kind === 'marketplace' && shell.canBrowseMarketplace) return shell.openMarketplace
  if (kind === 'project') {
    const w = shell.catalog?.workspaces.find(p => p.id === id && !p.unavailable)
    if (w) return () => (route ? shell.returnToProject(route) : shell.showProject(id))
  }
  if (kind === 'session') {
    const t = snapshot.tasks.find(task => task.id === id)
    if (t && !t.archived && !isBackingSession(t)) return () => shell.choose(id)
  }
  if (kind === 'inbox') return () => shell.visitInbox(route?.inboxKey, inboxOrigin)
  if (kind === 'home' && shell.canStart) return shell.visitHome
  if (!readsAgents(snapshot)) return undefined
  if (kind === 'room') {
    const r = snapshot.agentRooms?.find(room => room.id === id && !room.archived)
    if (r) return () => shell.openAgentRoom(id)
  }
  if (kind === 'agent' || kind === 'profile') {
    const agent = findAgent(snapshot, id)
    if (agent)
      return kind === 'profile' ? () => shell.openMyAgent({ id, tab: 'home', ...(work ? { work } : {}) }) : () => shell.openMyAgent({ id })
  }
  if (kind === 'schedules' && shell.catalog?.features?.automations) return shell.openAgentSchedules
  if (kind === 'topics') return () => shell.openAgentTopics(shell.agentsFilter === 'archived')
  if (kind === 'new' && route && shell.access.scopes.has('run')) return () => shell.openMyAgent(route.myAgent, true)
  if (kind === 'agents') return () => shell.openMyAgent()
  return undefined
}
const History = createContext<{ back?: () => void; forward?: () => void } | null>(null)

export function WorkHistory({ shell, children }: { shell: ShellState; children: ReactNode }) {
  const enabled = shell.workbenchRail && !shell.remoteStageActive && shell.onStage && !shell.underSettings
  const scope = snapshotAuthority(shell.snapshot)
  const here = enabled ? current(shell) : undefined
  const [trail, save] = useState<Trail>({ scope, stack: [], index: -1 })
  if (trail.scope !== scope) {
    save({ scope, stack: [], index: -1 })
  } else if (here && !same(trail.stack[trail.index], here)) {
    // An editor may veto navigation. Advance the cursor only after reaching the destination.
    const arrived = trail.seeking !== undefined && same(trail.stack[trail.seeking], here)
    // A new Agent's page gives its place to what it leads to: back then passes over a form that is done with.
    const end = trail.index + (trail.stack[trail.index]?.kind === 'new' ? 0 : 1)
    const stack = arrived ? trail.stack : [...trail.stack.slice(0, end), here].slice(-36)
    save({ scope, stack, index: arrived ? trail.seeking! : stack.length - 1 })
  } else if (here?.route && trail.stack[trail.index]?.route !== here.route) {
    // The same project was opened anew in place: this entry now stands for that visit.
    save({ ...trail, stack: trail.stack.with(trail.index, here) })
  }
  const visit = useStableCallback((index: number) => {
    const next = trail.stack[index]
    if (!next || !enabled || trail.scope !== scope) return
    const go = resolve(shell, next)
    if (!go) return
    save({ ...trail, seeking: index })
    // A covered page is still mounted. Reveal it directly to preserve drafts, focus and the scroll anchor.
    if (shell.marketplace && (shell.keepBoard ? next.kind === 'board' : same(current(shell, true), next))) shell.dismissMarketplace()
    else if (shell.board && same(current(shell, true), next)) shell.showView('chat')
    else go()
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
  return <History.Provider value={action}>{children}</History.Provider>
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
