import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComputerDestination, ComputerPosition } from '@latch-code/protocol'
import { useComputers } from '../core/computers.ts'
import { defineCopy } from '../core/i18n.ts'
import { currentShell, shellComputers, type ComputerResult } from '../core/shell.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'

const COPY = defineCopy(
  {
    opening: (name: string) => `正在打开 ${name}…`,
    failed: (name: string) => `未能打开 ${name}，请检查连接后重试。`,
    missing: '目标已移除或权限已变更，请刷新列表。',
    update: '请先更新远端 Latch，再打开这个位置。',
    localUiFailed: '本机桌面端界面未能加载，请重新加载或修复桌面端。',
    busy: '请先在那台电脑上完成当前操作。',
    draft: '远端新会话已有草稿。请先处理草稿，再切换项目。',
  },
  {
    opening: (name: string) => `Opening ${name}…`,
    failed: (name: string) => `Couldn’t open ${name}. Check the connection and try again.`,
    missing: 'The item was removed or permissions changed. Refresh the list.',
    update: 'Update Latch on that computer to open this location.',
    localUiFailed: 'Local desktop UI failed to load. Reload or repair the Latch desktop app.',
    busy: 'Finish the current action on that computer first.',
    draft: 'There is a draft on the other computer. Review it before switching projects.',
  },
)

interface Visit {
  hostId: string
  destination?: ComputerDestination
  separate?: true
  error?: string
}

export function useComputerNavigation(localHostId: string | undefined) {
  const desktopComputers = useComputers()
  const pending = useRef<Visit | null>(null)
  const [feedback, setFeedback] = useState<Visit | null>(null)
  const [legacySelection, setLegacySelection] = useState<{ hostId: string; taskId: string } | null>(null)
  const settledHostId = currentShell()?.remote ? localHostId : (desktopComputers?.activeHostId ?? localHostId)
  // Optimistically highlight the destination computer/item immediately on click so switching feels instant.
  const optimistic = feedback && !feedback.error && !feedback.separate ? feedback : null
  const activeHostId = optimistic?.hostId ?? settledHostId
  const remoteStageActive = Boolean(localHostId && settledHostId && settledHostId !== localHostId)
  const position = remoteStageActive ? desktopComputers?.position : undefined
  const activeRemoteSession = useMemo(() => {
    if (optimistic?.destination?.kind === 'session') return { hostId: optimistic.hostId, taskId: optimistic.destination.taskId }
    if (!remoteStageActive || !settledHostId) return null
    if (position) return position.taskId ? { hostId: settledHostId, taskId: position.taskId } : null
    return legacySelection?.hostId === settledHostId ? legacySelection : null
  }, [optimistic, settledHostId, remoteStageActive, position, legacySelection])

  const visit = useStableCallback((request: Visit) => {
    const api = shellComputers()
    if (!api) return
    const { hostId, destination, separate } = request
    const computer = desktopComputers?.computers.find(item => item.hostId === hostId)
    const session = destination?.kind === 'session' ? destination.taskId : undefined
    const start = destination?.kind === 'new-session' && !destination.workspaceId
    // On older Hosts use only destinations with the exact same meaning. In particular, never
    // convert an explicit project to the default folder.
    const open = (): Promise<ComputerResult> => {
      if (separate) return api.open(hostId, session)
      if (destination && api.navigate && computer?.directoryVersion === 1) return api.navigate(hostId, destination)
      if (start && api.start) return api.start(hostId)
      if (destination && !session) return Promise.resolve({ ok: false, error: 'computer-update-required', message: '' })
      return api.switchTo ? api.switchTo(hostId, session) : api.open(hostId, session)
    }
    pending.current = request
    setFeedback(request)
    void open()
      .catch(() => ({ ok: false, error: 'failed' }) as const)
      .then(result => {
        if (pending.current !== request) return
        pending.current = null
        if (!result.ok) {
          setFeedback({ ...request, error: result.error })
          return
        }
        setFeedback(null)
        if (!separate) setLegacySelection(session ? { hostId, taskId: session } : null)
      })
  })
  const returnToLocalStage = useStableCallback(() => {
    const switching = pending.current && !pending.current.separate
    pending.current = null
    setFeedback(null)
    setLegacySelection(null)
    if ((remoteStageActive || switching) && localHostId) void shellComputers()?.switchTo?.(localHostId)
  })
  const switchToComputer = useStableCallback((hostId: string) => visit({ hostId }))
  const navigateComputer = useStableCallback((hostId: string, destination: ComputerDestination) => visit({ hostId, destination }))
  const openRemoteSession = useStableCallback((hostId: string, taskId: string, separateWindow = false) =>
    visit({ hostId, destination: { kind: 'session', taskId }, ...(separateWindow ? { separate: true } : {}) }),
  )
  const startOnComputer = useStableCallback((hostId: string, destination?: ComputerDestination) =>
    navigateComputer(hostId, destination ?? { kind: 'new-session' }),
  )
  const retryComputer = useStableCallback(() => {
    if (feedback) {
      const { error: _error, ...request } = feedback
      visit(request)
    }
  })
  const clearComputerError = useStableCallback(() => setFeedback(null))
  const name = desktopComputers?.computers.find(item => item.hostId === feedback?.hostId)?.name
  const feedbackText =
    !feedback || !name
      ? undefined
      : !feedback.error
        ? COPY.opening(name)
        : feedback.error === 'computer-target-draft'
          ? COPY.draft
          : feedback.error === 'computer-target-busy'
            ? COPY.busy
            : feedback.error === 'local-ui-load-failed'
              ? COPY.localUiFailed
              : feedback.error === 'computer-update-required'
                ? COPY.update
                : feedback.error === 'computer-not-found' || feedback.error === 'computer-target-unavailable'
                  ? COPY.missing
                  : COPY.failed(name)
  return {
    desktopComputers,
    activeHostId,
    settledHostId,
    remoteStageActive,
    activeRemoteSession,
    position,
    returnToLocalStage,
    switchToComputer,
    navigateComputer,
    openRemoteSession,
    startOnComputer,
    feedbackText,
    feedbackFailed: !!feedback?.error,
    retryComputer,
    clearComputerError,
  }
}

type NavigationResult = 'opened' | 'busy' | 'draft' | 'unavailable'
interface Incoming {
  id: number
  target: ComputerDestination
  phase: 'requested' | 'refreshing' | 'refreshed' | 'applied'
}

/** Only a mounted, authorized remote page can acknowledge a request. Compare the rendered route after
 * applying the intent, including when an unsaved file or a modal prevented the move. */
export function useEmbeddedNavigation(
  position: ComputerPosition,
  refresh: () => Promise<unknown>,
  apply: (target: ComputerDestination) => NavigationResult,
  arrived: (target: ComputerDestination) => boolean,
) {
  const api = shellComputers()
  const [incoming, setIncoming] = useState<Incoming | null>(null)
  const { space, taskId, roomId, agentId } = position
  const publish = useStableCallback((id: number, result: NavigationResult) => api?.reportPosition?.(id, result, position))
  useEffect(
    () =>
      api?.subscribeDestination?.((id, target) => {
        setIncoming({ id, target, phase: 'requested' })
      }),
    [api],
  )
  useEffect(() => {
    if (api?.reportPosition) publish(0, 'opened')
  }, [api, space, taskId, roomId, agentId, publish])
  const applyRequest = useStableCallback(apply)
  const check = useStableCallback(arrived)
  useEffect(() => {
    if (!incoming || incoming.phase === 'refreshing') return
    const { id, target, phase } = incoming
    if (phase === 'applied') {
      publish(id, check(target) ? 'opened' : 'busy')
      setIncoming(null)
      return
    }
    const result = applyRequest(target)
    if (result === 'unavailable' && phase === 'requested') {
      setIncoming({ id, target, phase: 'refreshing' })
      const finish = () => setIncoming(previous => (previous?.id === id ? { id, target, phase: 'refreshed' } : previous))
      void refresh().then(finish, finish)
    } else if (result === 'opened') setIncoming({ id, target, phase: 'applied' })
    else {
      publish(id, result)
      setIncoming(null)
    }
  }, [api, incoming, publish, applyRequest, refresh, check])
}
