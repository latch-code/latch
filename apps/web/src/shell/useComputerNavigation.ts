import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { needsOwnWindow, type ComputerDestination, type ComputerPosition, type ComputerSummary } from '@latch-code/protocol'
import { computerState, useComputers } from '../core/computers.ts'
import { useHostRegistry, type StageAnswer, type StageResult } from '../core/hostRegistry.tsx'
import { defineCopy } from '../core/i18n.ts'
import { shellComputers } from '../core/shell.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import type { SettingsSection } from './routes.ts'

const COPY = defineCopy(
  {
    opening: (name: string) => `正在打开 ${name}…`,
    failed: (name: string) => `未能打开 ${name}，请检查连接后重试。`,
    failedBecause: (name: string, why: string) => `未能打开 ${name}：${why}。`,
    missing: '目标已移除或权限已变更。列表会自行更新，请重新选择。',
    update: '这台电脑的 Latch 版本与这台 Mac 不同，请更新，或在它自己的窗口中打开。',
    busy: '那台电脑的页面现在不能切换：它开着对话框、正在重启，或暂时不能新建会话。稍后再试。',
    draft: '那台电脑的新会话已有草稿。请先处理草稿，再切换项目。',
  },
  {
    opening: (name: string) => `Opening ${name}…`,
    failed: (name: string) => `Couldn’t open ${name}. Check the connection and try again.`,
    failedBecause: (name: string, why: string) => `Couldn’t open ${name}: ${why}.`,
    missing: 'The item was removed or permissions changed. The list updates by itself: pick again.',
    update: 'That computer runs a different Latch version. Update it, or open it in its own window.',
    busy: 'That computer’s page cannot switch now: a dialog is open there, it is restarting, or it cannot start a session yet. Try again shortly.',
    draft: 'There is a draft on the other computer. Review it before switching projects.',
  },
)

/**
 * Why a computer could not be opened, in the words its row already uses for its state (offline since when, sleeping,
 * restarting, credential missing, certificate changed). One that is listed as answering gets the general sentence.
 */
export function openFailureText(computer: Pick<ComputerSummary, 'name' | 'state' | 'reason' | 'lastSeenAt'>): string {
  if (computer.state === 'online' || computer.state === 'connecting') return COPY.failed(computer.name)
  return COPY.failedBecause(computer.name, computerState(computer).text)
}

interface Visit {
  hostId: string
  destination?: ComputerDestination
  draft?: string
  separate?: true
  /** Runs once the place was opened there, for what the asking side lets go of then. */
  onOpened?: () => void
  error?: string
}

export interface ComputerNavigationOptions {
  /** This shell is another computer's workbench on this Mac's stage: the stage is never "away" from it. */
  layer?: boolean
  /** A settings place of another computer (`workspaces` / `engines` / `providers`): this Mac's Settings opens on it. */
  onSettings?: (hostId: string, section: SettingsSection) => void
  /** The person asked for a computer on this stage: what covers the stage gives way, so how it goes is seen. */
  onLeave?: () => void
}

/** A computer that answers sooner is simply there: words that came and went would only flash. */
const OPENING_WORDS_MS = 300

/**
 * Going to a computer from this Mac's page. One that speaks this app's API comes on stage (`HostRegistry.show`) and its
 * workbench answers for the place asked; any computer can open in a window of its own, which is also where one with
 * another Latch version is worked with until it is updated.
 */
export function useComputerNavigation({ layer = false, onSettings, onLeave }: ComputerNavigationOptions = {}) {
  const desktopComputers = useComputers()
  const registry = useHostRegistry()
  const localHostId = registry?.localHostId
  const pending = useRef<Visit | null>(null)
  const [feedback, setFeedback] = useState<Visit | null>(null)
  const settledHostId = registry?.stageHostId ?? localHostId
  // The destination is marked from the click on, so the switch reads as immediate.
  const optimistic = feedback && !feedback.error && !feedback.separate ? feedback : null
  const activeHostId = optimistic?.hostId ?? settledHostId
  /** This Mac's shell while another computer's workbench stands on its stage. */
  const remoteStageActive = !layer && Boolean(registry?.isRemoteStage)
  const position = remoteStageActive && settledHostId ? registry?.positions.get(settledHostId) : undefined
  const activeRemoteSession = useMemo(() => {
    if (optimistic?.destination?.kind === 'session') return { hostId: optimistic.hostId, taskId: optimistic.destination.taskId }
    if (!remoteStageActive || !settledHostId || !position?.taskId || position.workspaceId || position.inbox) return null
    return { hostId: settledHostId, taskId: position.taskId }
  }, [optimistic, settledHostId, remoteStageActive, position])

  const openSettings = useStableCallback((hostId: string, section: SettingsSection) => onSettings?.(hostId, section))
  const leave = useStableCallback(() => onLeave?.())

  const visit = useStableCallback((request: Visit) => {
    const { hostId, destination, draft, separate } = request
    // Asked from another computer's workbench: this Mac's shell goes there, and shows how it went beside its list.
    if (layer && registry?.frame) {
      registry.frame.visit(hostId, destination, {
        ...(draft !== undefined ? { draft } : {}),
        ...(separate ? { separate } : {}),
        ...(request.onOpened ? { onOpened: request.onOpened } : {}),
      })
      return
    }
    // This Mac asked for by name while it is already in front (the menu bar, another computer's window): what the person
    // has open here stays.
    if (hostId === localHostId && !destination && draft === undefined && !separate && !registry?.isRemoteStage && !pending.current) return
    const computer = desktopComputers?.computers.find(item => item.hostId === hostId)
    let open: () => Promise<StageResult>
    if (separate || !registry) {
      const api = shellComputers()
      if (!api) return
      open = () => api.open(hostId, destination?.kind === 'session' ? destination.taskId : undefined)
    } else if (destination?.kind === 'settings' && hostId !== localHostId) {
      // Settings is this Mac's page's own: it opens on that computer without the stage moving.
      pending.current = null
      setFeedback(null)
      openSettings(hostId, destination.section)
      return
    } else if (destination?.kind === 'add-project' && hostId !== localHostId) {
      pending.current = null
      setFeedback(null)
      if (registry.remoteControlFor(hostId)) {
        registry.openRemoteProjectDialog({
          hostId,
          tab: 'browse',
          onAdded: workspaceId => visit({ hostId, destination: { kind: 'new-session', workspaceId } }),
        })
      } else setFeedback({ ...request, error: 'computer-target-unavailable' })
      return
    } else if (hostId !== localHostId && (!computer || needsOwnWindow(computer))) {
      // Its Latch speaks another version of the API than this app: nothing here is sent to it. One that has not
      // answered yet is asked, and the person sees it connecting or why it did not open.
      pending.current = null
      setFeedback({ ...request, error: computer ? 'computer-update-required' : 'computer-not-found' })
      return
    } else {
      leave()
      open = () => registry.show(hostId, destination, draft !== undefined ? { draft } : {})
    }
    pending.current = request
    setFeedback(request)
    void open()
      .catch((): StageResult => ({ ok: false, error: 'failed' }))
      .then(result => {
        if (pending.current !== request) return
        pending.current = null
        // Going elsewhere instead is not a failure to tell.
        const left = !result.ok && (result.error === 'superseded' || result.error === 'cancelled')
        setFeedback(result.ok || left ? null : { ...request, error: result.error })
        if (result.ok) request.onOpened?.()
      })
  })
  /** This Mac's workbench comes back on stage; a computer still connecting is no longer waited for. */
  const returnToLocalStage = useStableCallback(() => {
    // A layer is the stage: what it opens, it opens in itself.
    if (layer) return
    const switching = pending.current && !pending.current.separate
    pending.current = null
    setFeedback(null)
    if (registry && localHostId && (registry.isRemoteStage || registry.pending || switching)) void registry.show(localHostId)
  })
  const switchToComputer = useStableCallback((hostId: string) => visit({ hostId }))
  const navigateComputer = useStableCallback((hostId: string, destination: ComputerDestination, draft?: string, onOpened?: () => void) =>
    visit({ hostId, destination, ...(draft !== undefined ? { draft } : {}), ...(onOpened ? { onOpened } : {}) }),
  )
  const openRemoteSession = useStableCallback((hostId: string, taskId: string, separateWindow = false) =>
    visit({ hostId, destination: { kind: 'session', taskId }, ...(separateWindow ? { separate: true } : {}) }),
  )
  const openComputerWindow = useStableCallback((hostId: string) => visit({ hostId, separate: true }))
  const startOnComputer = useStableCallback((hostId: string, destination?: ComputerDestination) =>
    navigateComputer(hostId, destination ?? { kind: 'new-session' }),
  )
  const retryComputer = useStableCallback(() => {
    if (feedback) {
      const { error: _error, ...request } = feedback
      visit(request)
    }
  })
  const clearComputerError = useStableCallback(() => {
    const waited = pending.current
    pending.current = null
    setFeedback(null)
    if (waited && !waited.separate && registry?.pending?.hostId === waited.hostId) registry.cancelPending()
  })
  const [slow, setSlow] = useState<Visit | null>(null)
  useEffect(() => {
    if (!feedback || feedback.error) return undefined
    const timer = setTimeout(() => setSlow(feedback), OPENING_WORDS_MS)
    return () => clearTimeout(timer)
  }, [feedback])
  const told = feedback && (feedback.error || slow === feedback)
  const feedbackComputer = desktopComputers?.computers.find(item => item.hostId === feedback?.hostId)
  const name = feedbackComputer?.name
  // A computer that is no longer listed has no name to say, and that is exactly when the person needs to be told.
  const gone = feedback?.error === 'computer-not-found' || feedback?.error === 'computer-target-unavailable'
  const feedbackText =
    !told || (!name && !gone)
      ? undefined
      : gone
        ? COPY.missing
        : !name
          ? undefined
          : !feedback.error
            ? COPY.opening(name)
            : feedback.error === 'computer-target-draft'
              ? COPY.draft
              : feedback.error === 'computer-target-busy'
                ? COPY.busy
                : feedback.error === 'computer-update-required'
                  ? COPY.update
                  : feedbackComputer
                    ? openFailureText(feedbackComputer)
                    : COPY.failed(name)
  return {
    desktopComputers,
    localHostId,
    activeHostId,
    settledHostId,
    remoteStageActive,
    activeRemoteSession,
    position,
    returnToLocalStage,
    switchToComputer,
    navigateComputer,
    openRemoteSession,
    openComputerWindow,
    startOnComputer,
    /** `visit` for the frame this shell offers the workbenches on its stage. */
    visitComputer: (
      hostId: string,
      destination?: ComputerDestination,
      options?: { draft?: string; separate?: boolean; onOpened?: () => void },
    ) =>
      visit({
        hostId,
        ...(destination ? { destination } : {}),
        ...(options?.draft !== undefined ? { draft: options.draft } : {}),
        ...(options?.separate ? { separate: true as const } : {}),
        ...(options?.onOpened ? { onOpened: options.onOpened } : {}),
      }),
    feedbackText,
    feedbackPending: !!feedback && !feedback.error,
    feedbackHostId: feedback?.hostId,
    feedbackFailed: !!feedback?.error,
    /** The computer is worked with in a window of its own until its Latch matches this app's. */
    feedbackNeedsWindow: feedback?.error === 'computer-update-required',
    retryComputer,
    clearComputerError,
  }
}

/** How long a workbench may take to show the place it was sent to before it is taken to have been kept from it. */
const ARRIVAL_MS = 1_000

interface Incoming {
  id: number
  target: ComputerDestination
  draft?: string
  /** `read`: its Host was asked again, and what it said reaches this workbench with the next render. */
  phase: 'requested' | 'refreshing' | 'read' | 'refreshed' | 'applied'
}

/**
 * A workbench's side of going somewhere: while it is on stage it takes the place asked of its computer, goes there, and
 * answers with what it then shows, so an unsaved file or an open dialog that kept it where it was is told to the person
 * who asked. It also says where it is, which the sidebar marks.
 */
export function useStageNavigation(
  hostId: string | undefined,
  position: ComputerPosition,
  /** The last read of its Host succeeded: only then is what is not here known to be gone. */
  answered: boolean,
  refresh: () => Promise<unknown>,
  apply: (target: ComputerDestination, draft: string | undefined) => StageAnswer,
  arrived: (target: ComputerDestination) => boolean,
) {
  const registry = useHostRegistry()
  const [incoming, setIncoming] = useState<Incoming | null>(null)
  const { space, taskId, roomId, agentId, workspaceId, inbox } = position
  const onStage = Boolean(registry && hostId && registry.stageHostId === hostId)
  const report = registry?.reportPosition
  useLayoutEffect(() => {
    if (!report || !hostId) return undefined
    report(hostId, {
      space,
      ...(workspaceId ? { workspaceId } : {}),
      ...(inbox ? { inbox } : {}),
      ...(taskId ? { taskId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(roomId ? { roomId } : {}),
    })
    return undefined
  }, [report, hostId, space, taskId, roomId, agentId, workspaceId, inbox])
  useLayoutEffect(() => (report && hostId ? () => report(hostId, null) : undefined), [report, hostId])
  const taken = useRef(0)
  const tick = registry?.requestTick
  useLayoutEffect(() => {
    if (!registry || !hostId || !onStage) return
    const request = registry.takeRequest(hostId)
    if (!request || request.id === taken.current) return
    taken.current = request.id
    if (!request.destination && request.draft === undefined) {
      setIncoming(null)
      registry.settleRequest(hostId, request.id, 'opened')
      return
    }
    setIncoming({
      id: request.id,
      target: request.destination ?? { kind: 'new-session' },
      ...(request.draft !== undefined ? { draft: request.draft } : {}),
      phase: 'requested',
    })
  }, [registry, hostId, onStage, tick])
  const applyRequest = useStableCallback(apply)
  const check = useStableCallback(arrived)
  const settle = useStableCallback((id: number, answer: StageAnswer) => {
    if (registry && hostId) registry.settleRequest(hostId, id, answer)
  })
  const wanted = useStableCallback((id: number) => Boolean(registry && hostId && registry.takeRequest(hostId)?.id === id))
  // What it opened shows once its session is selected there, which its connection may tell a render later: every
  // render is looked at, and only one that never gets there (an unsaved file, a dialog) is told as busy.
  useLayoutEffect(() => {
    if (incoming?.phase !== 'applied' || !check(incoming.target)) return
    settle(incoming.id, 'opened')
    setIncoming(null)
  })
  useEffect(() => {
    if (incoming?.phase !== 'applied') return undefined
    const { id } = incoming
    const timer = setTimeout(() => {
      settle(id, 'busy')
      setIncoming(previous => (previous?.id === id ? null : previous))
    }, ARRIVAL_MS)
    return () => clearTimeout(timer)
  }, [incoming, settle])
  useLayoutEffect(() => {
    if (!incoming || incoming.phase === 'refreshing' || incoming.phase === 'applied') return
    // The connection hands its snapshot on as the render that ended the read commits: the one after has it.
    if (incoming.phase === 'read') {
      setIncoming({ ...incoming, phase: 'refreshed' })
      return
    }
    const { id, target, draft, phase } = incoming
    // The person went elsewhere while this one was being read: nothing opens behind them.
    if (!wanted(id)) {
      setIncoming(null)
      return
    }
    const result = applyRequest(target, draft)
    if (result === 'unavailable' && phase === 'requested') {
      // What was asked for may be newer than what this page last read.
      setIncoming({ ...incoming, phase: 'refreshing' })
      const finish = () => setIncoming(previous => (previous?.id === id ? { ...previous, phase: 'read' } : previous))
      void refresh().then(finish, finish)
    } else if (result === 'opened') setIncoming({ ...incoming, phase: 'applied' })
    else {
      settle(id, result === 'unavailable' && !answered ? 'unreachable' : result)
      setIncoming(null)
    }
  }, [incoming, answered, settle, applyRequest, refresh, wanted])
}
