import { createContext, lazy, Suspense, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { CornerUpRight, ListPlus, Check } from 'lucide-react'
import { IconButton } from '@latch-code/ui'
import type { MenuSection } from '../components/overlays.tsx'
import type { Message, ProjectLedgerView, TaskSummary } from '@latch-code/protocol'
import { ApiError, errorMessage } from '../core/api.ts'
import { projectPath } from './useProjectLedger.ts'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import type { ShellState } from './useShellLayout.tsx'

const TransferDialog = lazy(() => import('./ProjectTransferDialog.tsx'))
const C = defineCopy(
  {
    summary: '分享摘要到项目',
    excerpt: '摘录到项目',
    proposal: '提炼为项目待办',
    sent: '查看已转入的项目记录',
    missing: '项目记录已不可用，请重新核对来源。',
    unavailable: '目标项目暂不可用，请连接原来的电脑后再试。',
  },
  {
    summary: 'Share summary with project',
    excerpt: 'Share excerpt with project',
    proposal: 'Propose a project task',
    sent: 'View shared project record',
    missing: 'The record is no longer available. Check the source again.',
    unavailable: 'Destination unavailable. Reconnect to the original computer and retry.',
  },
)
export type TransferSource =
  | { sessionId: string; messageId?: string; text?: string; projectId?: string | undefined; targetProjectId?: string }
  | { roomId: string; messageId: string; text: string }
type Transfer = (source: TransferSource, onNavigate?: () => void) => void
const TransferContext = createContext<Transfer | undefined>(undefined)
export type TransferTarget = { projectId: string; record: string }
const Posted = createContext<ReadonlyMap<string, TransferTarget> | undefined>(undefined)
export const TransferSession = createContext<string | undefined>(undefined)
export const TransferDismiss = createContext<(() => void) | undefined>(undefined)
export const useProjectTransfer = () => useContext(TransferContext)

/** What a session's row adds to its menu: sharing a summary with the session's own project, never from an Agent's session. */
export function useSummaryShare(): (task: TaskSummary) => MenuSection[] {
  const transfer = useProjectTransfer()
  return task => {
    const projectId = task.workspaceId
    if (!transfer || !projectId || projectId === 'default') return []
    if (task.archived || task.agent || task.generalChat || task.agentPrivate) return []
    const share = () => transfer({ sessionId: task.id, projectId })
    return [{ id: 'project-transfer', items: [{ id: 'project-transfer', label: C.summary, icon: CornerUpRight, onSelect: share }] }]
  }
}
function keyOf(source: TransferSource) {
  return JSON.stringify('roomId' in source ? ['room', source.roomId, source.messageId] : ['session', source.sessionId, source.messageId])
}
export function ProjectTransferProvider({ shell, children }: { shell: ShellState; children: ReactNode }) {
  const [active, show] = useState<{ authority: string; source: TransferSource; onNavigate?: () => void }>()
  const [sent, mark] = useState<{ authority: string; keys: Map<string, TransferTarget> }>()
  const [checking, check] = useState<{ authority: string; key: string; target: TransferTarget; onNavigate?: () => void }>()
  const available =
    shell.snapshot.device.dataScope === 'all'
    && shell.access.scopes.has('run')
    && shell.access.scopes.has('view')
    && shell.catalog?.features?.projectLedger
    && shell.catalog.workspaces.some(w => w.id !== 'default')
  const authority = snapshotAuthority(shell.snapshot)
  const open = useStableCallback((source: TransferSource, onNavigate?: () => void) => {
    if (!available) return
    const key = keyOf(source)
    // A sidebar action without a message always resolves its own fresh source.
    const target = source.messageId && sent?.authority === authority ? sent.keys.get(key) : undefined
    if (!target) {
      check(undefined)
      show({ source, authority, ...(onNavigate ? { onNavigate } : {}) })
      return
    }
    check({ authority, key, target, ...(onNavigate ? { onNavigate } : {}) })
  })
  const online = shell.connection === 'connected'
  const reachable = shell.catalog?.workspaces.some(w => w.id === checking?.target.projectId && !w.unavailable)
  const { api, showProject, setToast } = shell
  useLayoutEffect(() => {
    if (!checking) return
    if (!available || checking.authority !== authority) {
      check(undefined)
      return
    }
    if (!online || !reachable) {
      check(undefined)
      setToast({ tone: 'error', text: C.unavailable })
      return
    }
    const controller = new AbortController()
    const { key, target, onNavigate } = checking
    const missing = () => {
      mark(current => {
        if (current?.authority !== authority || current.keys.get(key) !== target) return current
        const keys = new Map(current.keys)
        keys.delete(key)
        return { authority, keys }
      })
      setToast({ tone: 'error', text: C.missing })
    }
    void api<ProjectLedgerView>(projectPath(target.projectId) + 'ledger', { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return
        check(undefined)
        const found =
          value.proposals.some(p => 'proposal:' + p.id === target.record) || value.excerpts.some(e => 'excerpt:' + e.id === target.record)
        if (found) {
          onNavigate?.()
          showProject(target.projectId, target.record)
        } else missing()
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        check(undefined)
        if (error instanceof ApiError && error.status === 404) missing()
        else setToast({ tone: 'error', text: errorMessage(error) })
      })
    return () => controller.abort()
  }, [checking, authority, api, available, online, reachable, showProject, setToast])
  if (active && (!available || active.authority !== authority)) show(undefined)
  if (sent && (!available || sent.authority !== authority)) mark(undefined)
  return (
    <TransferContext.Provider value={available ? open : undefined}>
      <Posted.Provider value={sent?.authority === authority ? sent.keys : undefined}>{children}</Posted.Provider>
      {active?.authority === authority && available && (
        <Suspense fallback={null}>
          <TransferDialog
            shell={shell}
            source={active.source}
            close={() => show(undefined)}
            onNavigate={active.onNavigate}
            transferred={target => {
              if (!active.source.messageId) return
              mark(current => ({
                authority,
                keys: new Map(current?.authority === authority ? current.keys : undefined).set(keyOf(active.source), target),
              }))
            }}
          />
        </Suspense>
      )}
    </TransferContext.Provider>
  )
}
export function TransferAction({ message, roomId }: { message: Pick<Message, 'id' | 'text'>; roomId?: string }) {
  const transfer = useProjectTransfer(),
    sessionId = useContext(TransferSession),
    dismiss = useContext(TransferDismiss),
    sent = useContext(Posted)
  if (!transfer || !message.text.trim() || (!roomId && !sessionId)) return null
  const source = roomId
    ? { roomId, messageId: message.id, text: message.text }
    : { sessionId: sessionId!, messageId: message.id, text: message.text }
  const done = sent?.has(keyOf(source))
  return (
    <IconButton
      size="xs"
      label={done ? C.sent : roomId ? C.proposal : C.excerpt}
      icon={done ? Check : roomId ? ListPlus : CornerUpRight}
      data-project-transfer={done ? 'done' : 'ready'}
      onClick={() => transfer(source, dismiss)}
    />
  )
}
