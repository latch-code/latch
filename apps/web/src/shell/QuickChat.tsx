import { createContext, lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import { Button, IconButton, MOTION, usePresence } from '@latch-code/ui'
import type { CustomAgentSummary } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { personalChat, topicOwner } from '../agents/chat.ts'
import { listedAgents, readsAgents } from '../agents/model.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { QuickDrafts, type QuickSend } from './quickChatRead.ts'
import type { ShellState } from './useShellLayout.tsx'

const Panel = lazy(() => import('./QuickChatPanel.tsx'))
const C = defineCopy({ open: '同事快聊' }, { open: 'Quick chat' })
type Peers = readonly CustomAgentSummary[]
type Launcher = {
  peers: Peers
  toggle: (owner?: string) => void
  talk: (owner: string, from: HTMLElement) => void
  active?: string | undefined
  compact: boolean
}
/** `over`: asked for inside a dialog, which would cover a docked chat. `visit` counts the times a name asked for the chat. */
type Seat = { scope: string; owner: string; open: boolean; over: boolean; visit: number }
const Trigger = createContext<Launcher | undefined>(undefined)
const Current = createContext<
  | {
      quick: QuickDrafts
      check: (send: QuickSend) => void
      shell: ShellState
      peer: CustomAgentSummary
      peers: Peers
      pick: (id: string) => void
      close: (restoreFocus?: boolean) => void
      over: boolean
      visit: number
      hold: (open: boolean) => void
    }
  | undefined
>(undefined)

export function QuickChatProvider({ shell, children }: { shell: ShellState; children: ReactNode }) {
  const { snapshot, route, firstChatDraftScope: scope } = shell
  const [seat, setSeat] = useState<Seat>()
  const quick = useMemo(() => new QuickDrafts(shell.firstChatDrafts), [shell.firstChatDrafts])
  const [checks, setChecks] = useState<QuickSend[]>([])
  const check = (send: QuickSend) => setChecks(old => [...old, send])
  // Resolve a non-acceptance against the committed write hooks, even when the pane has closed.
  useLayoutEffect(() => {
    if (!checks.length) return
    for (const send of checks) {
      const held = send.session ? shell.submission.pendingFor(send.session) : shell.delegation.pendingFor(send.owner)
      quick.settle(send, held?.prompt === send.text.trim() ? 'unknown' : 'refused')
    }
    setChecks([])
  }, [quick, checks, shell.submission, shell.delegation])
  const opener = useRef<HTMLElement | null>(null)
  const visible =
    shell.onStage
    && !shell.remoteStageActive
    && !shell.marketplace
    && !shell.board
    && route.entry === 'sessions'
    && (route.start || route.projectId || !topicOwner(shell.summary))
    && snapshot.device.status === 'active'
    && readsAgents(snapshot)
    && shell.access.scopes.has('view')
    && snapshot.catalog?.features?.singleAgentChat
  const peers = useMemo(
    () => (visible ? (listedAgents(snapshot) ?? []).filter(agent => !agent.workComputer && personalChat(snapshot, agent.id)) : []),
    [visible, snapshot.customAgents, snapshot.generalAgent, snapshot.agentChats],
  )
  const listed = seat?.scope === scope && seat.open && visible ? peers.find(a => a.id === seat.owner) : undefined
  // While 派活 has its form up, the chat it stands in keeps the last it was told of its Agent.
  const [held, setHeld] = useState<CustomAgentSummary>()
  const hold = useStableCallback((open: boolean) => setHeld(open ? listed : undefined))
  const current = listed ?? (seat?.scope === scope && seat.open && visible && held?.id === seat.owner ? held : undefined)
  // The Host briefly withholds its roster while committing a first message. Hide the body but keep its seat.
  const removed = !!(snapshot.customAgents && snapshot.agentChats && !current)
  if (seat && (seat.scope !== scope || (seat.open && (!visible || removed)))) setSeat(undefined)
  const close = useStableCallback((restoreFocus = true) => {
    setSeat(old => old && { ...old, open: false })
    if (restoreFocus && opener.current?.isConnected) opener.current.focus({ preventScroll: true })
  })
  const pick = useStableCallback((owner: string) =>
    setSeat(old => ({ scope, owner, open: true, over: !!old?.open && old.over, visit: old?.visit ?? 0 })),
  )
  // A name leads to its chat however often it is pressed. Only the toggle closes one.
  const talk = useStableCallback((owner: string, from: HTMLElement) => {
    opener.current = from
    setSeat(old => ({ scope, owner, open: true, over: !!from.closest('dialog'), visit: (old?.visit ?? 0) + 1 }))
  })
  const toggle = useStableCallback((owner?: string) => {
    if (current && (!owner || current.id === owner)) return close()
    const lead = snapshot.projectCoordinators?.find(p => p.projectId === route.projectId)?.coordinator?.agentId
    const wanted = owner ?? (seat?.scope === scope ? seat.owner : undefined) ?? lead
    const peer = peers.find(a => a.id === wanted) ?? (!owner && (peers.find(a => a.available) ?? peers[0]))
    if (!peer) return
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    pick(peer.id)
  })
  const compact = shell.windowWidth < 1250
  const controls = useMemo(
    () => (peers.length ? { peers, active: current?.id, toggle, talk, compact } : undefined),
    [peers, current?.id, toggle, talk, compact],
  )
  return (
    <Trigger.Provider value={controls}>
      <Current.Provider
        value={
          current && seat ? { quick, check, shell, peer: current, peers, pick, close, over: seat.over, visit: seat.visit, hold } : undefined
        }>
        {children}
      </Current.Provider>
    </Trigger.Provider>
  )
}

export function QuickChatButton({ owner, compact }: { owner?: string | undefined; compact?: boolean }) {
  const context = useContext(Trigger)
  if (!context || (owner && !context.peers.some(peer => peer.id === owner))) return null
  const pressed = !!context.active && (!owner || context.active === owner)
  return compact || context.compact || owner ? (
    <IconButton size="sm" icon={MessageSquare} label={C.open} pressed={pressed} onClick={() => context.toggle(owner)} />
  ) : (
    <Button size="xs" variant={pressed ? 'outline' : 'ghost'} icon={MessageSquare} aria-pressed={pressed} onClick={() => context.toggle()}>
      {C.open}
    </Button>
  )
}

/** Opens this Agent's chat and hands it the focus, or undefined where this device has no chat with it. */
export function useQuickChatWith(owner: string | undefined): ((from: HTMLElement) => void) | undefined {
  const context = useContext(Trigger)
  return owner && context?.peers.some(peer => peer.id === owner) ? from => context.talk(owner, from) : undefined
}

export function QuickChatPane() {
  const state = useContext(Current)
  const last = useRef(state)
  if (state) last.current = state
  const presence = usePresence(!!state, Math.round(MOTION.panel * 0.7))
  // Only retain docked quick chat for its slide-out transition; modal sheets handle their own close immediately.
  const shown = state ?? (presence.present && !last.current?.over ? last.current : undefined)
  // Do not hold a closing docked chat across a route change away from sessions.
  const visible = shown && (state || shown.shell.route.entry === 'sessions') ? shown : undefined
  return visible ? (
    <Suspense fallback={null}>
      <Panel {...visible} leaving={!state && presence.leaving} />
    </Suspense>
  ) : null
}
