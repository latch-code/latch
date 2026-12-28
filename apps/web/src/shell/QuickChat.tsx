import { createContext, lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import { Button, IconButton } from '@latch-code/ui'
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
type Launcher = { peers: Peers; toggle: (owner?: string) => void; active?: string | undefined; compact: boolean }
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
    }
  | undefined
>(undefined)

export function QuickChatProvider({ shell, children }: { shell: ShellState; children: ReactNode }) {
  const { snapshot, route, firstChatDraftScope: scope } = shell
  const [seat, setSeat] = useState<{ scope: string; owner: string; open: boolean }>()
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
  const current = seat?.scope === scope && seat.open && visible ? peers.find(a => a.id === seat.owner) : undefined
  // The Host briefly withholds its roster while committing a first message. Hide the body but keep its seat.
  const removed = !!(snapshot.customAgents && snapshot.agentChats && !current)
  if (seat && (seat.scope !== scope || (seat.open && (!visible || removed)))) setSeat(undefined)
  const close = useStableCallback((restoreFocus = true) => {
    setSeat(old => old && { ...old, open: false })
    if (restoreFocus && opener.current?.isConnected) opener.current.focus({ preventScroll: true })
  })
  const pick = useStableCallback((owner: string) => setSeat({ scope, owner, open: true }))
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
    () => (peers.length ? { peers, active: current?.id, toggle, compact } : undefined),
    [peers, current?.id, toggle, compact],
  )
  return (
    <Trigger.Provider value={controls}>
      <Current.Provider value={current ? { quick, check, shell, peer: current, peers, pick, close } : undefined}>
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

export function QuickChatPane() {
  const state = useContext(Current)
  return state ? (
    <Suspense fallback={null}>
      <Panel {...state} />
    </Suspense>
  ) : null
}
