import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AppSnapshot, BoardGroup, ComputerDestination, ComputerPosition, ComputerSummary } from '@latch-code/protocol'
import { hostApi, pageApi, type HostApi } from './api.ts'
import { bindPeerAuthorities } from './authorityRegistry.ts'
import { useComputers } from './computers.ts'
import { useApi } from './hostScope.tsx'
import { purgeHostStorage } from './hostStorage.ts'
import { computerName } from './securityCopy.ts'
import { currentShell, shellComputers, shellRemoteControlFor, type ShellRemoteControl } from './shell.ts'
import { snapshotAuthority, useHarness } from './useHarness.ts'

export type HarnessHandle = ReturnType<typeof useHarness>

/** One computer the page holds a live connection to: its bound API, its harness and what its Host last said. */
export interface HostLiveEntry {
  readonly hostId: string
  readonly isLocal: boolean
  readonly api: HostApi
  readonly harness: HarnessHandle
  readonly snapshot: AppSnapshot | null
  readonly computer?: ComputerSummary
}

/** What became of asking for a computer: its workbench opened the place, or why not (`computer-target-busy`, `computer-not-found`, …). */
export type StageResult = { ok: true } | { ok: false; error: string }

/**
 * How a workbench answered a request to go somewhere in it. `busy` and `draft` wait for the person there; `unavailable`
 * (the place is gone, or no longer shown to this device) and `unreachable` (its Host could not be asked) opened nothing.
 */
export type StageAnswer = 'opened' | 'busy' | 'draft' | 'unavailable' | 'unreachable'

/** A place asked of one computer's workbench. That workbench takes it when it is on stage and answers with `settle`. */
export interface StageRequest {
  readonly id: number
  readonly destination?: ComputerDestination
  /** Plain text carried into that computer's new-session input. */
  readonly draft?: string
}

/** A computer the person asked for whose Host has not answered yet; the stage keeps what it shows meanwhile. */
export interface PendingHost {
  readonly hostId: string
}

export interface RemoteProjectDialogRequest {
  readonly hostId: string
  readonly tab: 'browse' | 'clone'
  readonly onAdded?: (workspaceId: string) => void
}

/** Only geometry crosses from the visible workbench to the window's shared sidebar. */
export interface StageColumn {
  width: number
  min: number
  mainMin: number
}

/**
 * What this Mac's shell does for another computer's workbench: the window has one sidebar, one Settings and one search,
 * and they are this Mac's page's own. A workbench on stage asks for them here instead of drawing its own.
 */
export interface ShellFrame {
  /** The window's 「需要你」 list, which every workbench in it counts from. */
  readonly needsYou?: readonly import('./needsYou.ts').NeedsYouItem[]
  markInboxRead?: (id: string) => void
  returnFromInbox?: (current: string | undefined) => void
  readonly computerFocus?: string
  /** Width of what stands left of the stage: the open sidebar, a narrow window's rail, or nothing. */
  readonly stageLeft: number
  readonly sidebarResizing: boolean
  /** The window has its rail, and frames the stage beside it: a workbench on it is arranged as this Mac's own is. */
  readonly rail: boolean
  setStageColumn(column: StageColumn | undefined): void
  /** The sidebar is shut, or a drawer: the workbench's title row then holds the way to open it. */
  readonly sidebarShut: boolean
  toggleSidebar(): void
  /** `extra` is the shell's own route detail (a provider, an Agent page), passed through as given. */
  openSettings(section: string | undefined, hostId: string, extra?: object): void
  /** Settings stands over the stage: the workbench under it is not being looked at. */
  readonly settingsOpen: boolean
  /** This device may add a computer to this Mac, whichever computer is on stage. */
  readonly canAddComputer: boolean
  openSearch(): void
  /** 看板 is this Mac's and holds every computer's cards: it opens at one `group` of `hostId`'s. */
  openBoard(group: BoardGroup | undefined, hostId: string | undefined): void
  /**
   * Asks for a computer, or a place in it, as the sidebar does: the one way there, so its progress and its failure
   * show in one place whichever workbench asked.
   */
  visit(hostId: string, destination?: ComputerDestination, options?: { draft?: string; separate?: boolean; onOpened?: () => void }): void
}

export interface HostRegistryValue {
  readonly localHostId: string | undefined
  /** The computer whose workbench is on stage. Always one with a snapshot; this Mac until another has answered. */
  readonly stageHostId: string | undefined
  readonly isRemoteStage: boolean
  readonly stageEntry: HostLiveEntry | undefined
  readonly localEntry: HostLiveEntry | undefined
  readonly pending: PendingHost | null
  readonly computers: readonly ComputerSummary[]
  readonly entries: ReadonlyMap<string, HostLiveEntry>
  /** The other computers whose workbench is mounted: the one on stage and the one last on it, kept for the way back. */
  readonly layers: readonly HostLiveEntry[]
  /**
   * Brings `hostId` on stage and asks its workbench for `destination`. This Mac switches at once; another computer
   * switches when its Host has answered, and is `pending` until then. Resolves with what the workbench answered; a place
   * that is not there gives the stage back to the computer it was asked from.
   */
  show(hostId: string, destination?: ComputerDestination, options?: { draft?: string }): Promise<StageResult>
  cancelPending(): void
  /** Changes whenever a request waits for a workbench; the workbench on stage then takes its own. */
  readonly requestTick: number
  takeRequest(hostId: string): StageRequest | undefined
  settleRequest(hostId: string, id: number, answer: StageAnswer): void
  /** Last position of each remote workbench. This Mac's own sidebar reads its route directly. */
  readonly positions: ReadonlyMap<string, ComputerPosition>
  reportPosition(hostId: string, position: ComputerPosition | null): void
  /** This Mac's shell, for the workbench of another computer. */
  readonly frame: ShellFrame | null
  provideFrame(frame: ShellFrame | null): void
  /**
   * Where the title row of the computer on stage leaves room for what is the window's own (its notifications): this
   * Mac's shell draws into it, so the same list shows whichever computer is in front.
   */
  readonly frameSlot: HTMLElement | null
  provideFrameSlot(hostId: string, node: HTMLElement | null): void
  /** Keeps `hostId` connected while a surface shows it without bringing it on stage (Settings). Returns the release. */
  hold(hostId: string): () => void
  /** The SSH control plane of `hostId` when it is SSH-managed. */
  remoteControlFor(hostId: string): ShellRemoteControl | null
  readonly remoteProjectDialog: RemoteProjectDialogRequest | null
  openRemoteProjectDialog(request: RemoteProjectDialogRequest): void
  closeRemoteProjectDialog(): void
}

/** Other computers kept connected besides the ones in use (on stage, connecting, or held by a surface). */
const SPARE_REMOTE_LIVE = 1

const HostRegistryContext = createContext<HostRegistryValue | null>(null)

function sameHarnessState(a: HarnessHandle, b: HarnessHandle): boolean {
  return (
    a.snapshot === b.snapshot
    && a.detail === b.detail
    && a.liveDetail === b.liveDetail
    && a.cachedDetail === b.cachedDetail
    && a.retainedDetail === b.retainedDetail
    && a.confirmedDetailRead === b.confirmedDetailRead
    && a.currentSyncPass === b.currentSyncPass
    && a.selectedId === b.selectedId
    && a.auth === b.auth
    && a.loading === b.loading
    && a.connection === b.connection
    && a.hostNotice === b.hostNotice
    && a.error === b.error
    && a.sessionError === b.sessionError
    && a.failure === b.failure
    && a.removed === b.removed
    && a.resyncs === b.resyncs
    && a.refreshHints === b.refreshHints
    && a.startAtHome === b.startAtHome
    && a.restoredRoomId === b.restoredRoomId
  )
}

/** Owns one other computer's connection for as long as it is live. Mounted by `hostId`, so its Host never changes. */
const RemoteHostMount = memo(function RemoteHostMount({
  hostId,
  computer,
  active,
  onReport,
}: {
  hostId: string
  computer?: ComputerSummary
  /** On stage, connecting or held by a surface; the spare rests until it is asked for again. */
  active: boolean
  onReport: (hostId: string, entry: HostLiveEntry) => void
}) {
  const api = hostApi(hostId)
  const harness = useHarness(true, { api, active })
  const latestHarness = useRef(harness)
  latestHarness.current = harness
  // At rest it hears nothing itself. Main does, and says when this device's access there changed: what was withdrawn
  // is gone before anyone comes back to it.
  const generation = computer?.generation
  const known = useRef(generation)
  useEffect(() => {
    if (known.current === generation) return
    known.current = generation
    if (!active) void latestHarness.current.refresh()
  }, [generation, active])
  useLayoutEffect(() => {
    const current = latestHarness.current
    onReport(hostId, { hostId, isLocal: false, api, harness: current, snapshot: current.snapshot, ...(computer ? { computer } : {}) })
  }, [
    hostId,
    api,
    computer,
    onReport,
    harness.snapshot,
    harness.detail,
    harness.liveDetail,
    harness.cachedDetail,
    harness.retainedDetail,
    harness.confirmedDetailRead,
    harness.currentSyncPass,
    harness.selectedId,
    harness.auth,
    harness.loading,
    harness.connection,
    harness.hostNotice,
    harness.error,
    harness.sessionError,
    harness.failure,
    harness.removed,
    harness.resyncs,
    harness.refreshHints,
    harness.startAtHome,
    harness.restoredRoomId,
  ])
  return null
})

/** The computers a workbench can be shown for: listed, not this Mac, and not refused. */
const reachable = (computer: ComputerSummary) => !computer.local && computer.state !== 'revoked' && computer.state !== 'wrong-host'

/**
 * The desktop app's unified shell: this Mac's Host is always live, and the other computers in use keep a connection of
 * their own (`/link/hosts/<hostId>/api/*`, through main). One computer is on stage; every surface is given its Host
 * explicitly (`HostScope`), so nothing here is a "current computer" that requests read at call time.
 */
export function HostRegistryProvider({
  localHarness,
  localSnapshot,
  children,
}: {
  localHarness: HarnessHandle
  localSnapshot: AppSnapshot
  children: ReactNode
}) {
  const desktopComputers = useComputers()
  const localHostId = localSnapshot.host?.hostId
  // Another computer's own window shows only that computer: it has no stage to share.
  const single = currentShell()?.remote === true || shellComputers() === null
  const listed = desktopComputers !== undefined
  const computers = useMemo(() => desktopComputers?.computers ?? [], [desktopComputers?.computers])
  const [wantedHostId, setWantedHostId] = useState<string | undefined>(undefined)
  const [pending, setPending] = useState<PendingHost | null>(null)
  const [recentRemoteIds, setRecentRemoteIds] = useState<string[]>([])
  const [holds, setHolds] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [remoteEntries, setRemoteEntries] = useState<Map<string, HostLiveEntry>>(() => new Map())
  const [remoteProjectDialog, setRemoteProjectDialog] = useState<RemoteProjectDialogRequest | null>(null)
  /** `from`: the computer that was on stage when the person asked, for a place that turns out not to open. */
  const requests = useRef(new Map<string, StageRequest & { from: string | undefined; settle(result: StageResult): void }>())
  const requestIds = useRef(0)
  const [requestTick, setRequestTick] = useState(0)
  const [positions, setPositions] = useState<ReadonlyMap<string, ComputerPosition>>(() => new Map())
  const [frame, setFrame] = useState<ShellFrame | null>(null)
  const [frameSlots, setFrameSlots] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map())
  const provideFrameSlot = useCallback((hostId: string, node: HTMLElement | null) => {
    setFrameSlots(previous => {
      if ((previous.get(hostId) ?? null) === node) return previous
      const next = new Map(previous)
      if (node) next.set(hostId, node)
      else next.delete(hostId)
      return next
    })
  }, [])
  const [lastRemoteStageId, setLastRemoteStageId] = useState<string | undefined>(undefined)

  const valid = useMemo(() => new Set(computers.filter(reachable).map(item => item.hostId)), [computers])
  // In use: on stage, connecting, or held by a surface. These are never dropped to make room.
  const pinned = useMemo(() => {
    const ids = new Set<string>()
    if (wantedHostId && wantedHostId !== localHostId) ids.add(wantedHostId)
    if (pending) ids.add(pending.hostId)
    for (const id of holds.keys()) ids.add(id)
    return ids
  }, [wantedHostId, localHostId, pending, holds])
  const drop = useCallback((hostId: string, error: string) => {
    const waiting = requests.current.get(hostId)
    if (!waiting) return
    requests.current.delete(hostId)
    waiting.settle({ ok: false, error })
  }, [])
  const liveRemoteIds = useMemo(() => {
    if (single || !localHostId) return []
    const ids = [...pinned].filter(id => !listed || valid.has(id))
    // The spare is the computer last on stage, whose workbench is kept for the way back; else the one last used.
    let spare = SPARE_REMOTE_LIVE
    for (const id of [...(lastRemoteStageId ? [lastRemoteStageId] : []), ...recentRemoteIds]) {
      if (ids.includes(id) || (listed && !valid.has(id))) continue
      if (spare-- <= 0) break
      ids.push(id)
    }
    return ids.sort()
  }, [single, localHostId, pinned, recentRemoteIds, lastRemoteStageId, listed, valid])

  const localComputer = useMemo(() => computers.find(item => item.local), [computers])
  const localEntry = useMemo<HostLiveEntry | undefined>(
    () =>
      localHostId
        ? {
            hostId: localHostId,
            isLocal: true,
            api: pageApi,
            harness: localHarness,
            snapshot: localSnapshot,
            ...(localComputer ? { computer: localComputer } : {}),
          }
        : undefined,
    [localHostId, localHarness, localSnapshot, localComputer],
  )
  const entries = useMemo(() => {
    const map = new Map<string, HostLiveEntry>()
    if (localEntry) map.set(localEntry.hostId, localEntry)
    for (const id of liveRemoteIds) {
      const entry = remoteEntries.get(id)
      if (entry) map.set(id, entry)
    }
    return map
  }, [localEntry, liveRemoteIds, remoteEntries])

  const liveEntries = useRef(entries)
  liveEntries.current = entries

  // The stage shows a computer only while its Host's snapshot is here: without one there is nothing true to draw.
  const wantedEntry = wantedHostId && wantedHostId !== localHostId ? entries.get(wantedHostId) : undefined
  const stageEntry = wantedEntry?.snapshot ? wantedEntry : localEntry
  const stageHostId = stageEntry?.hostId ?? localHostId
  const isRemoteStage = Boolean(stageEntry && !stageEntry.isLocal)
  const onStage = useRef<string | undefined>(undefined)
  onStage.current = isRemoteStage ? stageHostId : undefined

  // Each other computer's caches are its own Host's, device's and scopes': any of them changing clears the caches.
  bindPeerAuthorities(
    liveRemoteIds.flatMap(id => {
      const snapshot = remoteEntries.get(id)?.snapshot
      return snapshot ? [`${id}:${snapshotAuthority(snapshot)}`] : []
    }),
  )

  // A computer on stage that stops being one (signed out there, removed, access revoked) gives the stage back to this
  // Mac. One that only lost its snapshot is asked for again, so the person sees it connecting instead of nothing.
  useEffect(() => {
    if (single || !wantedHostId || wantedHostId === localHostId) return
    if (listed && !valid.has(wantedHostId)) {
      drop(wantedHostId, 'computer-not-found')
      setWantedHostId(undefined)
      return
    }
    const entry = remoteEntries.get(wantedHostId)
    if (entry && entry.snapshot === null && !entry.harness.loading) {
      setPending(current => current ?? { hostId: wantedHostId })
      setWantedHostId(undefined)
    }
  }, [single, wantedHostId, localHostId, listed, valid, remoteEntries, drop])
  useLayoutEffect(() => {
    if (!pending) return
    if (listed && !valid.has(pending.hostId)) {
      drop(pending.hostId, 'computer-not-found')
      setPending(null)
      return
    }
    const entry = entries.get(pending.hostId)
    if (entry?.snapshot) {
      setWantedHostId(pending.hostId)
      setPending(null)
      return
    }
    // Its Host answered with a refusal, or cannot be reached: the person is told, and the stage stays where it is.
    const failure = entry && !entry.harness.loading ? entry.harness.failure : null
    if (failure && failure.kind !== 'sync-failed') {
      drop(pending.hostId, failure.kind === 'refused' && failure.code === 'computer-update-required' ? failure.code : 'failed')
      setPending(null)
    }
  }, [pending, listed, valid, entries, drop])
  useEffect(() => {
    if (isRemoteStage && stageHostId) setLastRemoteStageId(stageHostId)
  }, [isRemoteStage, stageHostId])

  useEffect(() => {
    if (single || !listed) return
    setRemoteEntries(previous => {
      const kept = new Map([...previous].filter(([id]) => valid.has(id)))
      return kept.size === previous.size ? previous : kept
    })
    setRecentRemoteIds(previous => {
      const kept = previous.filter(id => valid.has(id))
      return kept.length === previous.length ? previous : kept
    })
    setPositions(previous => {
      const kept = new Map([...previous].filter(([id]) => id === localHostId || valid.has(id)))
      return kept.size === previous.size ? previous : kept
    })
  }, [single, listed, valid, localHostId])
  // Drafts and unanswered writes cannot be had back: only a computer that is really gone or signed out loses them, not
  // one missing from a list main could not read in full, nor one whose address answers as another for now.
  useEffect(() => {
    if (single || desktopComputers?.complete !== true) return
    purgeHostStorage(new Set(computers.filter(item => item.state !== 'revoked').map(item => item.hostId)))
  }, [single, desktopComputers?.complete, computers])

  // Main names the computer on stage in its own decisions (which window a notification belongs to).
  useLayoutEffect(() => {
    if (!single && stageHostId) shellComputers()?.setActiveHost?.(stageHostId)
  }, [single, stageHostId])

  const remember = useCallback((hostId: string) => {
    setRecentRemoteIds(previous => (previous[0] === hostId ? previous : [hostId, ...previous.filter(id => id !== hostId)].slice(0, 8)))
  }, [])

  const show = useCallback(
    (hostId: string, destination?: ComputerDestination, options: { draft?: string } = {}): Promise<StageResult> => {
      const target = single ? localHostId : hostId
      if (!hostId || !target) return Promise.resolve({ ok: false, error: 'computer-not-found' })
      if (target !== localHostId && listed && !valid.has(target)) return Promise.resolve({ ok: false, error: 'computer-not-found' })
      // One request at a time: a newer one answers the older, wherever it was going, which nobody waits on any more.
      // Until one is answered the person has only passed through: they still come from where the first was asked.
      const overtaken = [...requests.current.entries()]
      const from = overtaken[0] ? overtaken[0][1].from : onStage.current
      for (const [waiting] of overtaken) drop(waiting, 'superseded')
      const result = new Promise<StageResult>(resolve => {
        requests.current.set(target, {
          id: ++requestIds.current,
          from,
          ...(destination ? { destination } : {}),
          ...(options.draft !== undefined ? { draft: options.draft } : {}),
          settle: resolve,
        })
      })
      setRequestTick(tick => tick + 1)
      if (target === localHostId) {
        setPending(null)
        setWantedHostId(undefined)
        return result
      }
      remember(target)
      // Shown at once when its Host has already answered; the effect above switches as soon as it does otherwise.
      if (liveEntries.current.get(target)?.snapshot) {
        setPending(null)
        setWantedHostId(target)
      } else setPending({ hostId: target })
      return result
    },
    [single, localHostId, listed, valid, remember, drop],
  )

  const cancelPending = useCallback(() => {
    setPending(current => {
      if (current) drop(current.hostId, 'cancelled')
      return null
    })
  }, [drop])

  const takeRequest = useCallback((hostId: string): StageRequest | undefined => {
    const waiting = requests.current.get(hostId)
    if (!waiting) return undefined
    return {
      id: waiting.id,
      ...(waiting.destination ? { destination: waiting.destination } : {}),
      ...(waiting.draft !== undefined ? { draft: waiting.draft } : {}),
    }
  }, [])

  const settleRequest = useCallback((hostId: string, id: number, answer: StageAnswer) => {
    const waiting = requests.current.get(hostId)
    if (!waiting || waiting.id !== id) return
    requests.current.delete(hostId)
    // Nothing opened and nothing to do there: the person stays where they asked from.
    if (answer === 'unavailable' || answer === 'unreachable') setWantedHostId(waiting.from)
    waiting.settle(answer === 'opened' ? { ok: true } : { ok: false, error: `computer-target-${answer}` })
  }, [])

  const reportPosition = useCallback(
    (hostId: string, position: ComputerPosition | null) => {
      // Publishing the local route would render every subscribed workbench again before paint.
      if (hostId === localHostId) return
      setPositions(previous => {
        const before = previous.get(hostId)
        if (position === null) {
          if (!before) return previous
          const next = new Map(previous)
          next.delete(hostId)
          return next
        }
        if (
          before
          && before.space === position.space
          && before.workspaceId === position.workspaceId
          && before.inbox === position.inbox
          && before.taskId === position.taskId
          && before.agentId === position.agentId
          && before.roomId === position.roomId
        )
          return previous
        return new Map(previous).set(hostId, position)
      })
    },
    [localHostId],
  )

  const hold = useCallback(
    (hostId: string) => {
      if (single || !hostId || hostId === localHostId) return () => {}
      setHolds(previous => new Map(previous).set(hostId, (previous.get(hostId) ?? 0) + 1))
      remember(hostId)
      let released = false
      return () => {
        if (released) return
        released = true
        setHolds(previous => {
          const next = new Map(previous)
          const count = (next.get(hostId) ?? 1) - 1
          if (count > 0) next.set(hostId, count)
          else next.delete(hostId)
          return next
        })
      }
    },
    [single, localHostId, remember],
  )

  // A system notification or the menu bar asks for a computer and a place in it.
  useEffect(() => {
    if (single) return undefined
    return shellComputers()?.subscribeShellNavigate?.((hostId, destination, draftText) => {
      const options = draftText ? { draft: draftText } : {}
      // Through the shell once it is up, which shows the computer connecting and why one could not be opened.
      if (frame) frame.visit(hostId, destination, options)
      else void show(hostId, destination, options)
    })
  }, [single, show, frame])

  const handleReport = useCallback((hostId: string, entry: HostLiveEntry) => {
    setRemoteEntries(prev => {
      const existing = prev.get(hostId)
      if (
        existing
        && sameHarnessState(existing.harness, entry.harness)
        && existing.snapshot === entry.snapshot
        && existing.computer === entry.computer
      )
        return prev
      const next = new Map(prev)
      next.set(hostId, entry)
      return next
    })
  }, [])

  const remoteControlFor = useCallback(
    (hostId: string): ShellRemoteControl | null => {
      if (!hostId || hostId === localHostId) return null
      const computer = computers.find(item => item.hostId === hostId)
      if (!computer || computer.local || (!computer.sshAllowed && !computer.sshTarget)) return null
      return shellRemoteControlFor(hostId)
    },
    [computers, localHostId],
  )

  const openRemoteProjectDialog = useCallback((request: RemoteProjectDialogRequest) => {
    setRemoteProjectDialog(request)
  }, [])
  const closeRemoteProjectDialog = useCallback(() => {
    setRemoteProjectDialog(null)
  }, [])

  const layers = useMemo(() => {
    const ids = [isRemoteStage ? stageHostId : undefined, lastRemoteStageId].filter(
      (id, index, all): id is string => id !== undefined && id !== localHostId && all.indexOf(id) === index,
    )
    return ids.flatMap(id => {
      const entry = entries.get(id)
      return entry?.snapshot ? [entry] : []
    })
  }, [isRemoteStage, stageHostId, lastRemoteStageId, localHostId, entries])

  const value = useMemo<HostRegistryValue>(
    () => ({
      localHostId,
      stageHostId,
      isRemoteStage,
      stageEntry,
      localEntry,
      pending,
      computers,
      entries,
      layers,
      show,
      cancelPending,
      requestTick,
      takeRequest,
      settleRequest,
      positions,
      reportPosition,
      frame,
      provideFrame: setFrame,
      frameSlot: (isRemoteStage && stageHostId ? frameSlots.get(stageHostId) : undefined) ?? null,
      provideFrameSlot,
      hold,
      remoteControlFor,
      remoteProjectDialog,
      openRemoteProjectDialog,
      closeRemoteProjectDialog,
    }),
    [
      localHostId,
      stageHostId,
      isRemoteStage,
      stageEntry,
      localEntry,
      pending,
      computers,
      entries,
      layers,
      show,
      cancelPending,
      requestTick,
      takeRequest,
      settleRequest,
      positions,
      reportPosition,
      frame,
      frameSlots,
      provideFrameSlot,
      hold,
      remoteControlFor,
      remoteProjectDialog,
      openRemoteProjectDialog,
      closeRemoteProjectDialog,
    ],
  )

  return (
    <HostRegistryContext value={value}>
      {liveRemoteIds.map(id => (
        <RemoteHostMount
          key={id}
          hostId={id}
          computer={computers.find(item => item.hostId === id)}
          active={pinned.has(id)}
          onReport={handleReport}
        />
      ))}
      {children}
    </HostRegistryContext>
  )
}

export function useHostRegistry(): HostRegistryValue | null {
  return useContext(HostRegistryContext)
}

/** The computer this surface talks to. Settings and the workbench can show different computers at the same time. */
export function useScopedComputerName(): string {
  const registry = useHostRegistry()
  const { hostId } = useApi()
  const entry = hostId === null ? registry?.localEntry : registry?.entries.get(hostId)
  const remote = registry?.computers.find(item => !item.local && item.hostId === entry?.hostId)
  return computerName(remote?.name, computerName(entry?.snapshot?.hostName))
}
