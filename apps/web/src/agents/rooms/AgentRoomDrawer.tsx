import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { ExternalLink, FileDiff, FolderGit2, GitBranch, Hash, Terminal } from 'lucide-react'
import type {
  AgentRoomDetail,
  ChangedFile,
  ChangeList,
  ComputerSummary,
  FileChangeDetail,
  FileOpenTarget,
  TaskDetail,
} from '@latch-code/protocol'
import {
  Button,
  ChevronDownGlyph,
  ChevronRightGlyph,
  CloseGlyph,
  Icon,
  IconButton,
  InlineNotice,
  ResizeHandle,
  SegmentedControl,
  SendGlyph,
  Skeleton,
  type ResizePhase,
} from '@latch-code/ui'
import { errorMessage, hostApi, newRequestId } from '../../core/api.ts'
import { isHostId } from '../../core/apiHost.ts'
import { HostScope, useApi } from '../../core/hostScope.tsx'
import { hostNow } from '../../core/hostClock.ts'
import { onAgentRoomLive } from '../../core/roomEvents.ts'
import { primePanelEnter } from '../ProfileSlot.tsx'
import { currentShell, shellComputers } from '../../core/shell.ts'
import { useLasting } from '../../hooks/useMounted.ts'
import { storageGet, storageSet } from '../../preferences.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { RemoveWorktreeDialog, batchRemovalWords, removalWords } from '../../components/RemoveWorktreeDialog.tsx'
import { workStatus } from '../../sessions.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { findAgent } from '../model.ts'
import { EXCHANGE_COPY } from '../collaboration/RoomExchange.tsx'
import { RoomFiles } from './RoomFiles.tsx'
import { RoomPersonText } from './RoomMessageText.tsx'
import { RoomRemoteBadge } from './RoomRichCards.tsx'
import {
  computerBadgeOf,
  isRoomCodeReference,
  localAgentsOf,
  ROOM_COPY,
  roomHarnessLabel,
  steerAgentRoomSession,
  type RoomComputerBadge,
} from './roomsModel.ts'

export interface RoomInspectTarget {
  sessionId: string
  hostId?: string
  agentId?: string
  messageId?: string
}

export function roomInspectKey(target: { sessionId: string; hostId?: string }): string {
  return target.hostId ? `${target.hostId}:${target.sessionId}` : target.sessionId
}

/** Extracts the latest triggering speaker and message from a local or remote Host room turn prompt. */
export function parseRoomPromptTrigger(rawText: string): { speaker: string; body: string } | undefined {
  if (rawText.startsWith('[来自本机聊天室「')) {
    const handoffMatch = /^\[来自本机聊天室「[^」]*」@([^\s\]]+) 的协作交接\]\n([\s\S]*)$/u.exec(rawText)
    if (handoffMatch) {
      return { speaker: handoffMatch[1]!, body: handoffMatch[2]!.trim() || ROOM_COPY.turnContext }
    }
  }
  if (rawText.startsWith('[协作房间「')) {
    const latestMarker = '\n\n最新消息：\n'
    const latestIdx = rawText.indexOf(latestMarker)
    const sepIdx = rawText.indexOf('\n\n')
    const tail = latestIdx >= 0 ? rawText.slice(latestIdx + latestMarker.length) : sepIdx >= 0 ? rawText.slice(sepIdx + 2) : rawText
    const stripped = tail.replace(/^\[引用 [^\]]+\]: [^\n]*\n\n/u, '').trim()
    return { speaker: ROOM_COPY.user, body: stripped || tail.trim() || ROOM_COPY.turnContext }
  }
  if (!rawText.startsWith('你正在协作房间') && !rawText.startsWith('房间「')) return undefined
  const fenceStart = rawText.indexOf('```text')
  const fenceEnd = fenceStart >= 0 ? rawText.indexOf('```', fenceStart + 7) : -1
  const slice = fenceStart >= 0 && fenceEnd > fenceStart ? rawText.slice(fenceStart + 7, fenceEnd) : rawText
  const entries = slice
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^\[[^\]]+\]\s+/u.test(line))
  const nonSystem = entries.filter(line => !line.startsWith('[系统]'))
  const picked = (nonSystem.length ? nonSystem : entries).at(-1)
  if (!picked) return { speaker: '', body: ROOM_COPY.turnContext }
  const match = /^\[([^\]]+)\]\s*(.*)$/u.exec(picked)
  return match ? { speaker: match[1]!, body: match[2]! } : { speaker: '', body: picked }
}

/** Inline workspace diff viewer for a room member's backing session or a referenced Code session. */
function RoomChangesTab({
  active,
  sessionId,
  syncStamp,
  connected,
  emptyText,
}: {
  active: boolean
  sessionId: string
  syncStamp: string
  connected: boolean
  emptyText?: string
}) {
  const api = useApi()
  const [list, setList] = useState<ChangeList | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [openFileKey, setOpenFileKey] = useState<string | null>(null)
  const [fileDetails, setFileDetails] = useState<Record<string, FileChangeDetail>>({})
  const [loadingFileKey, setLoadingFileKey] = useState<string | null>(null)
  const fetchedStampRef = useRef('')
  const wasActiveRef = useRef(false)

  useLasting(() => {
    setList(undefined)
    setError('')
    setOpenFileKey(null)
    setFileDetails({})
    setLoadingFileKey(null)
    fetchedStampRef.current = ''
  }, [sessionId])

  const hasListRef = useRef(false)
  hasListRef.current = list !== undefined

  useEffect(() => {
    const justOpened = active && !wasActiveRef.current
    wasActiveRef.current = active
    if (!active || !connected) return
    if (fetchedStampRef.current === syncStamp && hasListRef.current) return
    const controller = new AbortController()
    const run = () => {
      setLoading(prev => (hasListRef.current ? prev : true))
      const base = `tasks/${encodeURIComponent(sessionId)}/changes`
      void api<ChangeList>(`${base}?scope=uncommitted`, { signal: controller.signal })
        .then(async res => {
          if (!res.files.length && res.notGit?.length) {
            return api<ChangeList>(`${base}?scope=session`, { signal: controller.signal }).catch(() => res)
          }
          return res
        })
        .then(res => {
          if (controller.signal.aborted) return
          fetchedStampRef.current = syncStamp
          setList(res)
          setError('')
          setLoading(false)
        })
        .catch(cause => {
          if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return
          setError(errorMessage(cause))
          setLoading(false)
        })
    }
    // Load immediately on initial open or reopen after background activity; debounce live refreshes while open.
    if (!hasListRef.current || justOpened) {
      run()
      return () => {
        controller.abort()
      }
    }
    const timer = window.setTimeout(run, 500)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [active, api, sessionId, syncStamp, connected])

  const toggleFile = (file: ChangedFile) => {
    const key = `${file.root}:${file.path}`
    if (openFileKey === key) {
      setOpenFileKey(null)
      return
    }
    setOpenFileKey(key)
    if (fileDetails[key] || !list) return
    setLoadingFileKey(key)
    const params = new URLSearchParams({ scope: list.scope, root: file.root, path: file.path, context: '3' })
    void api<FileChangeDetail>(`tasks/${encodeURIComponent(sessionId)}/changes/file?${params.toString()}`)
      .then(detail => {
        setFileDetails(prev => ({ ...prev, [key]: detail }))
      })
      .catch(() => {})
      .finally(() => {
        setLoadingFileKey(curr => (curr === key ? null : curr))
      })
  }

  if (loading && !list) {
    return (
      <div className="agent-room-side-skeleton">
        <Skeleton width="80%" height={16} />
        <Skeleton width="60%" height={16} />
      </div>
    )
  }
  if (error) {
    return (
      <div className="agent-room-side-pad">
        <InlineNotice tone="error">{error}</InlineNotice>
      </div>
    )
  }
  if (!list || list.files.length === 0) {
    return <p className="agent-room-drawer-empty">{emptyText ?? ROOM_COPY.noChanges}</p>
  }

  return (
    <div className="agent-room-changes-wrap">
      <div className="agent-room-changes-summary">
        <Icon icon={FileDiff} size={14} />
        <span>{ROOM_COPY.changesSummary(list.totals.files)}</span>
        <span className="agent-room-diff-stat-add">+{list.totals.add}</span>
        <span className="agent-room-diff-stat-del">-{list.totals.del}</span>
      </div>

      <ul className="agent-room-changes-list">
        {list.files.map(file => {
          const key = `${file.root}:${file.path}`
          const expanded = openFileKey === key
          const detail = fileDetails[key]
          return (
            <li key={key} className="agent-room-change-item">
              <button type="button" className="agent-room-change-row" aria-expanded={expanded} onClick={() => toggleFile(file)}>
                <Icon icon={expanded ? ChevronDownGlyph : ChevronRightGlyph} size={12} />
                <span className="agent-room-change-status" data-status={file.status}>
                  {file.status}
                </span>
                <span className="agent-room-change-path" title={file.path}>
                  <VisibleText text={file.path} />
                </span>
                {file.add !== undefined && file.add > 0 && <span className="agent-room-diff-stat-add">+{file.add}</span>}
                {file.del !== undefined && file.del > 0 && <span className="agent-room-diff-stat-del">-{file.del}</span>}
              </button>

              {expanded && (
                <div className="agent-room-diff-box">
                  {loadingFileKey === key && !detail ? (
                    <Skeleton width="70%" height={14} />
                  ) : detail?.hunks?.length ? (
                    detail.hunks.slice(0, 6).map((hunk, hIdx) => (
                      <div key={hIdx} className="agent-room-diff-hunk">
                        {hunk.lines.slice(0, 80).map((line, lIdx) => (
                          <div key={lIdx} className="agent-room-diff-line" data-kind={line.kind}>
                            <span className="agent-room-diff-sign">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}</span>
                            <code className="agent-room-diff-code">{line.text}</code>
                          </div>
                        ))}
                      </div>
                    ))
                  ) : (
                    <p className="agent-room-diff-empty">{ROOM_COPY.emptyDiff}</p>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const ROOM_DRAWER_WIDTH_KEY = 'latch:agent-room-drawer-width'
const ROOM_DRAWER_DEFAULT = 360
const ROOM_DRAWER_MIN = 320
const ROOM_DRAWER_MAX_HARD = 1200
const ROOM_CHAT_MIN = 340
const ROOM_OVERLAY_GAP = 52

function readRoomDrawerWidth(): number | undefined {
  const raw = storageGet(ROOM_DRAWER_WIDTH_KEY)
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= ROOM_DRAWER_MIN && parsed <= ROOM_DRAWER_MAX_HARD ? parsed : undefined
}

function computeRoomDrawerMax(containerWidth: number): number {
  if (containerWidth <= 0) return 680
  if (typeof window !== 'undefined' && window.innerWidth <= 960) {
    return Math.max(ROOM_DRAWER_MIN, Math.min(ROOM_DRAWER_MAX_HARD, Math.floor(containerWidth - ROOM_OVERLAY_GAP)))
  }
  return Math.max(
    ROOM_DRAWER_MIN,
    Math.min(ROOM_DRAWER_MAX_HARD, Math.round(containerWidth * 0.72), Math.floor(containerWidth - ROOM_CHAT_MIN)),
  )
}

export type RoomDrawerMode = 'round' | 'files' | 'structured' | 'changes' | 'logs'

interface BoundRoomSession {
  key: string
  sessionId: string
  hostId?: string
  agentId: string
  agentName: string
  harnessLabel: string
  remoteBadge?: RoomComputerBadge
  canRun: boolean
}

/** A room-wide file index, with member activity and changes fetched only when selected (unified across local and Cloud Agents). */
export function AgentRoomDrawer({
  open = true,
  active = open,
  inline = false,
  shell,
  detail,
  collaboration,
  computers,
  selectedTarget,
  viewMode,
  setViewMode,
  onPreview,
  onLocate,
  onSelectTarget,
  onClose,
}: {
  open?: boolean
  active?: boolean
  inline?: boolean
  shell: ShellState
  detail: AgentRoomDetail
  collaboration?: ReactNode
  computers?: readonly ComputerSummary[] | undefined
  selectedTarget: RoomInspectTarget | undefined
  viewMode: RoomDrawerMode
  setViewMode: (mode: RoomDrawerMode) => void
  onPreview: (target: FileOpenTarget, hostId?: string) => void
  onLocate: (messageId: string) => void
  onSelectTarget: (target: RoomInspectTarget) => void
  onClose: () => void
}) {
  const api = useApi()
  const { snapshot, catalog, phone } = shell
  const room = detail.room
  const slotRef = useRef<HTMLDivElement>(null)
  const asideRef = useRef<HTMLElement>(null)
  const dragWidthRef = useRef<number | null>(null)
  const dragRafRef = useRef(0)
  const primedInlineRef = useRef(false)
  const [storedWidth, setStoredWidth] = useState<number | undefined>(() => readRoomDrawerWidth())
  const [shellWidth, setShellWidth] = useState<number>(() => (typeof window === 'undefined' ? 1200 : window.innerWidth))
  const roundOpen = viewMode === 'round'
  const filesOpen = viewMode === 'files' || roundOpen
  const showSteps = viewMode === 'structured' || viewMode === 'logs'
  const canProxyRemote = shellComputers() !== null && !currentShell()?.remote

  useEffect(
    () => () => {
      cancelAnimationFrame(dragRafRef.current)
    },
    [],
  )

  useEffect(() => {
    const parent = asideRef.current?.closest<HTMLElement>('.agent-room-shell') ?? asideRef.current?.parentElement
    if (!parent) return undefined
    const apply = (rawWidth: number) => {
      const next = Math.round(rawWidth)
      if (next > 0) setShellWidth(prev => (prev === next ? prev : next))
    }
    apply(parent.getBoundingClientRect().width)
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width
      if (width !== undefined) apply(width)
    })
    observer.observe(parent)
    return () => observer.disconnect()
  }, [])

  const drawerMax = computeRoomDrawerMax(shellWidth)
  const drawerWidth = Math.round(Math.min(Math.max(storedWidth ?? ROOM_DRAWER_DEFAULT, ROOM_DRAWER_MIN), drawerMax))
  const liveDrawerWidth = dragWidthRef.current ?? drawerWidth
  const widthHost = () => slotRef.current ?? asideRef.current

  const handleDragStart = () => {
    dragWidthRef.current = drawerWidth
    slotRef.current?.setAttribute('data-resizing', '')
  }

  const handleResize = (raw: number, phase: ResizePhase) => {
    const next = Math.round(Math.min(Math.max(raw, ROOM_DRAWER_MIN), drawerMax))
    if (phase === 'drag') {
      dragWidthRef.current = next
      slotRef.current?.setAttribute('data-resizing', '')
      if (!dragRafRef.current) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = 0
          const live = dragWidthRef.current
          if (live !== null) widthHost()?.style.setProperty('--room-drawer-width', `${live}px`)
        })
      }
      return
    }
    cancelAnimationFrame(dragRafRef.current)
    dragRafRef.current = 0
    dragWidthRef.current = null
    slotRef.current?.removeAttribute('data-resizing')
    widthHost()?.style.setProperty('--room-drawer-width', `${next}px`)
    setStoredWidth(next)
    storageSet(ROOM_DRAWER_WIDTH_KEY, String(next))
  }

  const handleResetWidth = () => {
    cancelAnimationFrame(dragRafRef.current)
    dragRafRef.current = 0
    dragWidthRef.current = null
    slotRef.current?.removeAttribute('data-resizing')
    if (slotRef.current) slotRef.current.style.setProperty('--room-drawer-width', `${ROOM_DRAWER_DEFAULT}px`)
    else asideRef.current?.style.removeProperty('--room-drawer-width')
    setStoredWidth(undefined)
    storageSet(ROOM_DRAWER_WIDTH_KEY, null)
  }

  const [loaded, setSideDetail] = useState<{ key: string; detail: TaskDetail } | undefined>(undefined)
  const [loadingSide, setLoadingSide] = useState(false)
  const [sideError, setSideError] = useState('')
  const [steerText, setSteerText] = useState('')
  const [steering, setSteering] = useState(false)
  const [managingWorktrees, setManagingWorktrees] = useState(false)

  const allLocalAgents = useMemo(() => localAgentsOf(snapshot), [snapshot])

  const boundSessions = useMemo(() => {
    const liveTaskIds = new Set(snapshot.tasks.map(t => t.id))
    const out: BoundRoomSession[] = []
    const seen = new Set<string>()
    for (const member of detail.members) {
      if (!member.sessionId || seen.has(member.sessionId) || !liveTaskIds.has(member.sessionId)) continue
      seen.add(member.sessionId)
      const info = findAgent(snapshot, member.agentId)
      out.push({
        key: member.sessionId,
        sessionId: member.sessionId,
        agentId: member.agentId,
        agentName: info?.name ?? 'Agent',
        harnessLabel: roomHarnessLabel(catalog, member.harnessOverride ?? info?.harnessId ?? 'standard'),
        canRun: true,
      })
    }
    for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
      const m = detail.messages[i]!
      if (m.sideSessionId && !seen.has(m.sideSessionId) && liveTaskIds.has(m.sideSessionId)) {
        seen.add(m.sideSessionId)
        const agentId = m.author.kind === 'agent' ? m.author.agentId : ''
        const agentName = (m.author.kind === 'agent' ? m.author.agentName : undefined) ?? findAgent(snapshot, agentId)?.name ?? 'Agent'
        const hId = m.author.kind === 'agent' ? m.author.harnessId : 'standard'
        out.push({
          key: m.sideSessionId,
          sessionId: m.sideSessionId,
          agentId,
          agentName,
          harnessLabel: roomHarnessLabel(catalog, hId),
          canRun: true,
        })
      }
      if (canProxyRemote && m.remote?.sessionId && isHostId(m.remote.hostId)) {
        const key = roomInspectKey({ sessionId: m.remote.sessionId, hostId: m.remote.hostId })
        if (!seen.has(key)) {
          seen.add(key)
          const agentId = m.author.kind === 'agent' ? m.author.agentId : ''
          const info = findAgent(snapshot, agentId)
          const agentName = (m.author.kind === 'agent' ? m.author.agentName : undefined) ?? info?.name ?? 'Agent'
          const badge = computerBadgeOf(m.remote.hostId, computers)
          const comp = computers?.find(c => !c.local && c.hostId === m.remote!.hostId)
          out.push({
            key,
            sessionId: m.remote.sessionId,
            hostId: m.remote.hostId,
            agentId,
            agentName,
            harnessLabel: badge?.label ?? ROOM_COPY.remoteComputer,
            ...(badge ? { remoteBadge: badge } : {}),
            canRun: Boolean(comp && comp.state === 'online' && comp.canRun),
          })
        }
      }
    }
    if (canProxyRemote && selectedTarget?.hostId && isHostId(selectedTarget.hostId) && selectedTarget.sessionId) {
      const key = roomInspectKey(selectedTarget)
      if (!seen.has(key)) {
        const info = selectedTarget.agentId ? findAgent(snapshot, selectedTarget.agentId) : undefined
        const badge = computerBadgeOf(selectedTarget.hostId, computers)
        const comp = computers?.find(c => !c.local && c.hostId === selectedTarget.hostId)
        out.push({
          key,
          sessionId: selectedTarget.sessionId,
          hostId: selectedTarget.hostId,
          agentId: selectedTarget.agentId ?? '',
          agentName: info?.name ?? 'Agent',
          harnessLabel: badge?.label ?? ROOM_COPY.remoteComputer,
          ...(badge ? { remoteBadge: badge } : {}),
          canRun: Boolean(comp && comp.state === 'online' && comp.canRun),
        })
      }
    }
    return out
  }, [detail.members, detail.messages, snapshot, catalog, canProxyRemote, computers, selectedTarget])

  const selectedKey = selectedTarget ? roomInspectKey(selectedTarget) : undefined
  const matchedBound = selectedKey ? boundSessions.find(s => s.key === selectedKey) : undefined
  const externalCodeTask = useMemo(
    () =>
      !matchedBound && selectedTarget && !selectedTarget.hostId
        ? snapshot.tasks.find(t => t.id === selectedTarget.sessionId && isRoomCodeReference(t))
        : undefined,
    [matchedBound, selectedTarget, snapshot.tasks],
  )
  const isCodeSession = Boolean(externalCodeTask)
  const activeEntry = selectedTarget ? matchedBound : boundSessions[0]
  const activeHostId = isCodeSession ? undefined : activeEntry?.hostId
  const activeSid = isCodeSession ? externalCodeTask!.id : activeEntry?.sessionId
  const activeKey = activeSid ? roomInspectKey({ sessionId: activeSid, hostId: activeHostId }) : undefined
  const targetApi = useMemo(() => (activeHostId && isHostId(activeHostId) ? hostApi(activeHostId) : api), [activeHostId, api])
  const targetConnected = activeHostId ? Boolean(activeEntry?.remoteBadge?.online) : shell.connection === 'connected'
  const sideDetail = loaded && loaded.key === activeKey ? loaded.detail : undefined
  const activeAgent = activeEntry?.agentId ? findAgent(snapshot, activeEntry.agentId) : undefined
  const activeHue = activeAgent?.avatar.hue ?? 'neutral'
  const activeTask = useMemo(
    () => (isCodeSession ? externalCodeTask : !activeHostId && activeSid ? snapshot.tasks.find(t => t.id === activeSid) : undefined),
    [isCodeSession, externalCodeTask, activeHostId, snapshot.tasks, activeSid],
  )
  const summaryForActive = activeTask ?? sideDetail?.summary
  const activeProjectName = useMemo(
    () => (activeTask?.workspaceId ? catalog?.workspaces.find(w => w.id === activeTask.workspaceId)?.name : undefined),
    [activeTask?.workspaceId, catalog?.workspaces],
  )
  const activeBranch = summaryForActive?.worktree?.branch ?? summaryForActive?.branch
  const activeWorktreeSlots = activeTask?.worktrees ?? []
  const liveWorktreeCount = activeWorktreeSlots.length
    ? activeWorktreeSlots.filter(slot => !slot.removed).length
    : activeTask?.worktree && !activeTask.worktree.removed
      ? 1
      : 0
  const canManageWorktrees =
    Boolean(activeTask)
    && !activeHostId
    && liveWorktreeCount > 0
    && catalog?.features?.worktreeLifecycle === true
    && shell.access.scopes.has('run')
    && shell.connection === 'connected'
    && shell.access.device?.dataScope !== 'work'
  const statusInfo = summaryForActive ? workStatus(summaryForActive, { connected: targetConnected, now: hostNow(targetApi) }) : undefined
  const hasWorkspace = activeHostId
    ? sideDetail
      ? sideDetail.summary.mode !== 'chat'
        && Boolean(sideDetail.summary.workspaceId || sideDetail.summary.cwd || sideDetail.summary.folders?.length)
      : true
    : catalog?.features?.changes === true
      && !!activeTask
      && activeTask.mode !== 'chat'
      && Boolean(room.workspaceId || activeTask.workspaceId || activeTask.cwd || activeTask.folders?.length)
  const remoteSyncStamp = useMemo(() => {
    if (!activeHostId || !activeSid) return ''
    return detail.messages
      .filter(m => m.remote?.hostId === activeHostId && m.remote?.sessionId === activeSid)
      .map(
        m =>
          `${m.id}:${m.status}:${m.toolCount ?? 0}:${m.liveActivity ?? ''}:${m.remote?.status ?? ''}:${m.remote?.revision ?? 0}:${m.text.length}`,
      )
      .join('|')
  }, [activeHostId, activeSid, detail.messages])
  const syncStamp = activeHostId
    ? remoteSyncStamp || activeKey || ''
    : activeTask
      ? `${activeTask.id}:${activeTask.updatedAt}:${activeTask.status}`
      : (activeSid ?? '')

  useEffect(() => {
    if (!hasWorkspace && viewMode === 'changes') setViewMode('structured')
  }, [hasWorkspace, viewMode, setViewMode])

  const [liveTick, setLiveTick] = useState(0)
  const sideEtagRef = useRef<{ key: string; etag?: string }>({ key: '' })
  const fetchedStampRef = useRef('')

  useLasting(() => {
    setSideDetail(undefined)
    setSideError('')
    setLoadingSide(false)
    setSteerText('')
    sideEtagRef.current = { key: activeKey ?? '' }
    fetchedStampRef.current = ''
  }, [activeKey])

  const remoteMessageIds = useMemo(() => {
    if (!activeHostId || !activeSid) return new Set<string>()
    return new Set(detail.messages.filter(m => m.remote?.hostId === activeHostId && m.remote?.sessionId === activeSid).map(m => m.id))
  }, [activeHostId, activeSid, detail.messages])

  // Refresh the open drawer when `agent-room.live` reports tool-step progress on the inspected local or Cloud session (debounced 400ms).
  useEffect(() => {
    if (!active || filesOpen || !activeSid || isCodeSession || shell.connection !== 'connected') return
    let lastCount = -1
    let timer: number | undefined
    const unsub = onAgentRoomLive(api, room.id, event => {
      const match = activeHostId
        ? event.messages.find(m => remoteMessageIds.has(m.id))
        : event.messages.find(m => m.sideSessionId === activeSid)
      if (!match) return
      const count = match.toolCount ?? 0
      if (count !== lastCount) {
        lastCount = count
        if (timer === undefined) {
          timer = window.setTimeout(() => {
            timer = undefined
            setLiveTick(t => t + 1)
          }, 400)
        }
      }
    })
    return () => {
      unsub()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [active, api, filesOpen, activeSid, activeHostId, remoteMessageIds, isCodeSession, room.id, shell.connection])

  useEffect(() => {
    if (!active || !activeSid || !activeKey || !showSteps || !targetConnected) return
    const stamp = `${activeKey}\0${syncStamp}\0${liveTick}`
    if (fetchedStampRef.current === stamp && sideDetail?.summary.id === activeSid) return
    const controller = new AbortController()
    setLoadingSide(prev => (sideDetail?.summary.id === activeSid ? prev : true))
    const ifNoneMatch = sideEtagRef.current.key === activeKey ? sideEtagRef.current.etag : undefined
    let status = 200
    let etag: string | undefined
    void targetApi<TaskDetail | undefined>(`tasks/${encodeURIComponent(activeSid)}?history=tail`, {
      signal: controller.signal,
      ...(ifNoneMatch ? { ifNoneMatch, allowNotModified: true } : {}),
      onMeta: meta => {
        status = meta.status
        etag = meta.headers.get('etag') ?? undefined
      },
    })
      .then(data => {
        if (controller.signal.aborted) return
        fetchedStampRef.current = stamp
        if (etag) sideEtagRef.current = { key: activeKey, etag }
        if (status !== 304 && data) setSideDetail({ key: activeKey, detail: data })
        setSideError('')
        setLoadingSide(false)
      })
      .catch(cause => {
        if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return
        setSideError(errorMessage(cause))
        setLoadingSide(false)
      })
    return () => {
      controller.abort()
    }
  }, [active, targetApi, activeSid, activeKey, syncStamp, liveTick, targetConnected, showSteps, sideDetail?.summary.id])

  const submitSteer = async (event: FormEvent) => {
    event.preventDefault()
    const clean = steerText.trim()
    if (!clean || !activeSid || steering) return
    setSteering(true)
    try {
      if (activeHostId) {
        await targetApi<unknown>(`tasks/${encodeURIComponent(activeSid)}/messages`, {
          method: 'POST',
          body: { requestId: newRequestId(), prompt: clean, steer: true },
        })
        void shellComputers()
          ?.syncRoomTurns?.()
          .catch(() => {})
      } else {
        await steerAgentRoomSession(api, room.id, activeSid, clean)
      }
      setSteerText('')
      shell.setToast({ text: ROOM_COPY.steerSent, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    } finally {
      setSteering(false)
    }
  }

  const canWrite = shell.access.scopes.has('run') && shell.connection === 'connected'
  const canSteerActive =
    !isCodeSession
    && canWrite
    && Boolean(activeSid && activeEntry)
    && (activeHostId ? Boolean(activeEntry?.canRun && targetConnected) : Boolean(activeAgent))
  const modeOptions = [
    ...(!isCodeSession ? [{ value: 'files' as const, label: ROOM_COPY.files }] : []),
    { value: 'structured' as const, label: ROOM_COPY.viewStructured },
    ...(hasWorkspace ? [{ value: 'changes' as const, label: ROOM_COPY.viewChanges }] : []),
    { value: 'logs' as const, label: ROOM_COPY.viewLogs },
  ]

  const drawerTitle = roundOpen
    ? EXCHANGE_COPY.route
    : filesOpen
      ? ROOM_COPY.roomFiles
      : isCodeSession
        ? activeTask?.title || activeTask?.id || ROOM_COPY.codeSessionBadge
        : activeEntry
          ? activeEntry.agentName
          : ROOM_COPY.viewProcess
  const drawerSub = filesOpen
    ? ''
    : isCodeSession
      ? [statusInfo?.words, activeProjectName, activeTask ? roomHarnessLabel(catalog, activeTask.harnessId) : undefined]
          .filter(Boolean)
          .join(' · ')
      : activeEntry
        ? activeEntry.remoteBadge
          ? (statusInfo?.words ?? '')
          : `${statusInfo ? `${statusInfo.words} · ` : ''}${activeEntry.harnessLabel}`
        : ''

  const drawerNode = (
    <aside
      ref={asideRef}
      className="agent-room-drawer"
      data-hue={activeHue}
      style={!phone && !inline ? ({ '--room-drawer-width': `${liveDrawerWidth}px` } as CSSProperties) : undefined}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented && !phone && !shell.drawerMode) {
          event.stopPropagation()
          onClose()
        }
      }}
      aria-label={
        filesOpen || isCodeSession ? drawerTitle : activeEntry ? ROOM_COPY.processTitle(activeEntry.agentName) : ROOM_COPY.viewProcess
      }>
      {!phone && !shell.drawerMode && (
        <ResizeHandle
          className="agent-room-drawer-resize"
          label={ROOM_COPY.drawerWidth}
          edge="start"
          value={drawerWidth}
          min={ROOM_DRAWER_MIN}
          max={drawerMax}
          onDragStart={handleDragStart}
          onResize={handleResize}
          onReset={handleResetWidth}
        />
      )}
      <header className="agent-room-drawer-head">
        <div className="agent-room-drawer-title">
          {filesOpen ? null : isCodeSession ? (
            <span className="agent-room-drawer-code-icon" aria-hidden="true">
              <Icon icon={Hash} size={14} />
            </span>
          ) : (
            activeEntry && <AgentAvatar avatar={activeAgent?.avatar ?? 'unknown'} size={22} />
          )}
          <div className="agent-room-drawer-heading">
            <strong>
              <VisibleText text={drawerTitle} />
            </strong>
            {(drawerSub || (!filesOpen && activeEntry?.remoteBadge)) && (
              <span className="agent-room-drawer-sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {drawerSub && <span>{drawerSub}</span>}
                {!filesOpen && activeEntry?.remoteBadge && <RoomRemoteBadge badge={activeEntry.remoteBadge} />}
              </span>
            )}
          </div>
        </div>
        <div className="agent-room-drawer-head-actions">
          {!roundOpen && (activeSid || !filesOpen) && (
            <SegmentedControl label={ROOM_COPY.viewMode} size="xs" value={viewMode} options={modeOptions} onValueChange={setViewMode} />
          )}
          <IconButton size="xs" icon={CloseGlyph} label={ROOM_COPY.closePanel} onClick={onClose} />
        </div>
      </header>

      <div className="agent-room-drawer-body">
        {roundOpen ? (
          collaboration
        ) : filesOpen ? (
          <RoomFiles
            open={active}
            room={room}
            connected={shell.connection === 'connected'}
            canReadOutputs={catalog?.features?.changes === true}
            onPreview={target => onPreview(target)}
            onLocate={onLocate}
          />
        ) : !activeSid ? (
          <p className="agent-room-drawer-empty">{ROOM_COPY.noProcess}</p>
        ) : (
          <div className="agent-room-side-pane">
            {(boundSessions.length > 1 || activeBranch || canManageWorktrees || isCodeSession) && (
              <div className="agent-room-side-bar">
                <div className="agent-room-side-picker">
                  {!isCodeSession
                    && boundSessions.length > 1
                    && boundSessions.map(item => {
                      const agentInfo = item.agentId ? findAgent(snapshot, item.agentId) : undefined
                      return (
                        <button
                          key={item.key}
                          type="button"
                          className="agent-room-side-chip"
                          data-hue={agentInfo?.avatar.hue ?? 'neutral'}
                          aria-pressed={item.key === activeKey}
                          onClick={() =>
                            onSelectTarget({
                              sessionId: item.sessionId,
                              ...(item.hostId ? { hostId: item.hostId } : {}),
                              ...(item.agentId ? { agentId: item.agentId } : {}),
                            })
                          }>
                          <AgentAvatar avatar={agentInfo?.avatar ?? 'unknown'} size={16} bare />
                          <VisibleText text={item.agentName} />
                        </button>
                      )
                    })}
                  {activeBranch && (
                    <span className="agent-room-branch-tag">
                      <Icon icon={GitBranch} size={12} />
                      {activeBranch}
                      {activeWorktreeSlots.length > 1
                        ? ` · ${
                            liveWorktreeCount === activeWorktreeSlots.length
                              ? ROOM_COPY.roomWorktreesCount(activeWorktreeSlots.length)
                              : `${liveWorktreeCount}/${activeWorktreeSlots.length}`
                          }`
                        : ''}
                    </span>
                  )}
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {canManageWorktrees && (
                    <Button variant="ghost" size="xs" icon={FolderGit2} onClick={() => setManagingWorktrees(true)}>
                      {ROOM_COPY.manageWorktrees}
                    </Button>
                  )}
                  {isCodeSession && activeTask && (
                    <Button
                      variant="ghost"
                      size="xs"
                      icon={ExternalLink}
                      className="agent-room-side-open"
                      onClick={() => shell.choose(activeTask.id)}>
                      {ROOM_COPY.openSession}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {viewMode === 'changes' && activeSid ? (
              <HostScope api={targetApi}>
                <RoomChangesTab
                  key={activeKey ?? activeSid}
                  active={active}
                  sessionId={activeSid}
                  syncStamp={syncStamp}
                  connected={targetConnected}
                  emptyText={isCodeSession ? ROOM_COPY.noCodeChanges : ROOM_COPY.noChanges}
                />
              </HostScope>
            ) : (
              <>
                {sideError && (
                  <div className="agent-room-side-pad">
                    <InlineNotice tone="error">{sideError}</InlineNotice>
                  </div>
                )}
                {loadingSide && !sideDetail ? (
                  <div className="agent-room-side-skeleton">
                    <Skeleton width="85%" height={16} />
                    <Skeleton width="65%" height={16} />
                  </div>
                ) : viewMode === 'structured' ? (
                  <ol className="agent-room-side-timeline">
                    {(sideDetail?.messages ?? []).slice(-24).map(msg => {
                      const toolLabel = msg.toolName ?? msg.tool?.kind ?? 'Tool'
                      const rawText = msg.text || msg.tool?.output || msg.tool?.input || '…'
                      const trigger = msg.role === 'user' ? parseRoomPromptTrigger(rawText) : undefined
                      const bodyText = (
                        trigger && msg.attachments?.length ? trigger.body.replace(/\s*\[附件: [^\n]*\]$/u, '') : (trigger?.body ?? rawText)
                      ).slice(0, 480)
                      const kind =
                        msg.role === 'tool'
                          ? 'tool'
                          : msg.role === 'assistant'
                            ? 'assistant'
                            : trigger
                              ? 'trigger'
                              : msg.role === 'user'
                                ? 'steer'
                                : 'system'
                      const label =
                        kind === 'tool'
                          ? toolLabel
                          : kind === 'assistant'
                            ? (activeEntry?.agentName ?? ROOM_COPY.response)
                            : kind === 'trigger'
                              ? trigger?.speaker
                                ? ROOM_COPY.fromSpeaker(trigger.speaker)
                                : ROOM_COPY.receivedMessage
                              : kind === 'steer'
                                ? ROOM_COPY.yourNote
                                : ROOM_COPY.system
                      return (
                        <li key={msg.id} className="agent-room-side-step" data-kind={kind}>
                          <span className="agent-room-side-rail" aria-hidden="true">
                            <span className="agent-room-side-node">{kind === 'tool' ? <Icon icon={Terminal} size={12} /> : null}</span>
                          </span>
                          <div className="agent-room-side-step-body">
                            <span className="agent-room-side-step-label">{label}</span>
                            {kind === 'tool' ? (
                              <pre className="agent-room-side-tool-box">
                                <VisibleText text={bodyText} />
                              </pre>
                            ) : (
                              <div className="agent-room-side-step-text">
                                {bodyText && <RoomPersonText text={bodyText} agents={allLocalAgents} />}
                                {msg.attachments?.map(attachment => (
                                  <button
                                    type="button"
                                    className="agent-room-step-file"
                                    key={attachment.id}
                                    onClick={() =>
                                      onPreview(
                                        { sessionId: activeSid, attachmentId: attachment.id, reference: attachment.name },
                                        activeHostId,
                                      )
                                    }>
                                    <VisibleText text={attachment.name} />
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ol>
                ) : (
                  <div className="agent-room-side-stream" data-mode="logs">
                    {(sideDetail?.messages ?? []).slice(-24).map(msg => {
                      const toolLabel = msg.toolName ?? msg.tool?.kind ?? 'Tool'
                      const rawText = msg.text || msg.tool?.output || msg.tool?.input || '…'
                      const trigger = msg.role === 'user' ? parseRoomPromptTrigger(rawText) : undefined
                      return (
                        <div key={msg.id} className="agent-room-side-log-row" data-role={msg.role}>
                          <code className="agent-room-side-log-line">
                            [{msg.role}
                            {msg.role === 'tool' ? `:${toolLabel}` : ''}] {(trigger?.body ?? rawText).replace(/\s+/gu, ' ').slice(0, 220)}
                          </code>
                        </div>
                      )
                    })}
                  </div>
                )}
              </>
            )}

            {canSteerActive && activeEntry && (
              <form className="agent-room-steer-bar" onSubmit={e => void submitSteer(e)}>
                <input
                  type="text"
                  className="ui-input agent-room-steer-input"
                  placeholder={ROOM_COPY.steerPlaceholder(activeEntry.agentName)}
                  value={steerText}
                  disabled={steering}
                  onChange={e => setSteerText(e.target.value)}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  icon={SendGlyph}
                  disabled={!steerText.trim() || steering}
                  loading={steering}>
                  {ROOM_COPY.steerSend}
                </Button>
              </form>
            )}
          </div>
        )}
      </div>

      {managingWorktrees && activeTask && (
        <RemoveWorktreeDialog
          target={{ kind: 'session', sessionId: activeTask.id }}
          title={activeEntry?.agentName ?? activeTask.title ?? activeTask.id}
          onClose={() => setManagingWorktrees(false)}
          onRemoved={result => {
            shell.setToast({ text: removalWords(result), tone: 'ok' })
            void shell.refresh()
          }}
          onBatchRemoved={result => {
            shell.setToast({ text: batchRemovalWords(result), tone: 'ok' })
            void shell.refresh()
          }}
        />
      )}
    </aside>
  )
  useLayoutEffect(() => {
    if (!inline || !open || primedInlineRef.current) return
    const slot = slotRef.current
    const panel = asideRef.current
    if (!slot || !panel) return
    primedInlineRef.current = true
    primePanelEnter(slot, panel)
  }, [inline, open])

  if (!inline) return drawerNode
  return (
    <div
      ref={slotRef}
      className="agent-room-drawer-slot"
      data-open={open ? '' : undefined}
      inert={!open || undefined}
      style={{ '--room-drawer-width': `${liveDrawerWidth}px` } as CSSProperties}>
      {drawerNode}
    </div>
  )
}
