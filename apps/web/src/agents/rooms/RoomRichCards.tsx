import { memo, useState } from 'react'
import { FileDiff, GitBranch, Laptop, RefreshCw, RotateCcw, Send, Square, Terminal } from 'lucide-react'
import type { AgentRoomDeliverySummary, AgentRoomMessage, ComputerSummary, CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Icon, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../../components/VisibleText.tsx'
import { isHostId } from '../../core/apiHost.ts'
import { describeFailure } from '../../core/securityCopy.ts'
import { currentShell, type ShellComputers } from '../../core/shell.ts'
import { useDelayedFlag } from '../../hooks/useSteady.ts'
import { AgentAvatar } from '../AgentAvatar.tsx'
import type { RoomInspectTarget } from './AgentRoomDrawer.tsx'
import {
  computerBadgeOf,
  formatDurationCompact,
  isUnsettledLocalRoomStatus,
  isSavingRoomReply,
  remoteStatusLabel,
  ROOM_COPY,
  type RoomComputerBadge,
} from './roomsModel.ts'

/** Compact machine/SSH pill showing where a remote Agent runs and whether that computer is online. */
export const RoomRemoteBadge = memo(function RoomRemoteBadge({ badge }: { badge: RoomComputerBadge }) {
  return (
    <span className="agent-room-machine-pill" data-ssh={badge.ssh ? 'true' : undefined} data-online={badge.online ? 'true' : 'false'}>
      <span className="agent-room-machine-dot" aria-hidden="true" />
      <Icon icon={badge.ssh ? Terminal : Laptop} size={12} />
      <span>
        <VisibleText text={badge.label} />
      </span>
    </span>
  )
})

/** Collapsible code-delivery summary mounted quietly beneath Agent replies that modified project files. */
export const RoomDeliveryCard = memo(function RoomDeliveryCard({
  delivery,
  sessionId,
  inspectTarget,
  durationMs,
  onOpenDiff,
}: {
  delivery: AgentRoomDeliverySummary
  sessionId?: string
  inspectTarget?: RoomInspectTarget
  durationMs?: number
  onOpenDiff?: (target: string | RoomInspectTarget) => void
}) {
  const duration = formatDurationCompact(durationMs)
  const paths = delivery.paths ?? []
  const hiddenCount = Math.max(0, delivery.files - paths.length)
  const diffTarget = inspectTarget ?? sessionId

  return (
    <div className="agent-room-delivery-card">
      <div className="agent-room-delivery-head">
        <div className="agent-room-delivery-summary">
          <Icon icon={FileDiff} size={14} />
          <span className="agent-room-delivery-title">{ROOM_COPY.deliveryChanges(delivery.files)}</span>
          <span className="agent-room-diff-stat-add">+{delivery.add}</span>
          <span className="agent-room-diff-stat-del">-{delivery.del}</span>
          {delivery.branch && (
            <span className="agent-room-branch-tag">
              <Icon icon={GitBranch} size={12} />
              <VisibleText text={delivery.branch} />
            </span>
          )}
          {duration && <span className="agent-room-duration-pill">{duration}</span>}
        </div>
        <div className="agent-room-delivery-actions">
          {diffTarget && onOpenDiff && (
            <button type="button" className="agent-room-delivery-btn" onClick={() => onOpenDiff(diffTarget)}>
              <span>{ROOM_COPY.viewDiff}</span>
              <Icon icon={ChevronRightGlyph} size={12} />
            </button>
          )}
        </div>
      </div>

      {paths.length > 0 && (
        <div className="agent-room-delivery-paths">
          {paths.slice(0, 4).map(filePath => (
            <code key={filePath} className="agent-room-delivery-path" title={filePath}>
              <VisibleText text={filePath} />
            </code>
          ))}
          {hiddenCount + Math.max(0, paths.length - 4) > 0 && (
            <span className="agent-room-delivery-more">+{hiddenCount + Math.max(0, paths.length - 4)}</span>
          )}
        </div>
      )}
    </div>
  )
})

const REMOTE_TONES = {
  prepared: 'neutral',
  unknown: 'warn',
  offline: 'warn',
  running: 'running',
  'waiting-approval': 'waiting',
  completed: 'done',
  failed: 'failed',
  cancelled: 'neutral',
  interrupted: 'warn',
} as const

/**
 * What a reply on this computer waits on the person for. A member has one session here, which speaks for its newest turn
 * alone: what it said before stays finished.
 */
function waitOf(message: AgentRoomMessage, task: TaskSummary | undefined): 'approval' | 'question' | undefined {
  if (message.remote || !isUnsettledLocalRoomStatus(message.status)) return undefined
  if (task?.pendingQuestions) return 'question'
  return task?.status === 'waiting-approval' || message.status === 'waiting-approval' ? 'approval' : undefined
}

interface RoomDispatchCardProps {
  roomId: string
  rowKey: string
  /** Every member in it is folded, and the reader opened the round. */
  step: boolean
  savingAgentIds?: readonly string[] | undefined
  messages: ReadonlyArray<{ message: AgentRoomMessage; index: number }>
  agents: readonly CustomAgentSummary[]
  computers: readonly ComputerSummary[] | undefined
  taskById: ReadonlyMap<string, TaskSummary>
  bridge: ShellComputers | null
  canWrite: boolean
  onInspectSide: (target: string | RoomInspectTarget) => void
  onOpenDiff: (target: string | RoomInspectTarget) => void
  onFocusRemoteDecision?: (hostId: string, sessionId: string) => void
  onStopAll: () => void
  onStopMember: (agentId: string) => void
  onCancelRemoteTurn?: (message: AgentRoomMessage) => void
  onRefreshRoom: () => void
}

function sameDispatchMessages(
  a: ReadonlyArray<{ message: AgentRoomMessage; index: number }>,
  b: ReadonlyArray<{ message: AgentRoomMessage; index: number }>,
  taskByIdA: ReadonlyMap<string, TaskSummary>,
  taskByIdB: ReadonlyMap<string, TaskSummary>,
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!.message
    const right = b[i]!.message
    if (
      left.id !== right.id
      || left.status !== right.status
      || Boolean(left.text.trim()) !== Boolean(right.text.trim())
      || left.toolCount !== right.toolCount
      || left.liveActivity !== right.liveActivity
      || left.sideSessionId !== right.sideSessionId
      || left.durationMs !== right.durationMs
      || left.delivery?.files !== right.delivery?.files
      || left.delivery?.add !== right.delivery?.add
      || left.delivery?.del !== right.delivery?.del
      || left.remote?.status !== right.remote?.status
      || left.remote?.revision !== right.remote?.revision
      || left.remote?.sessionId !== right.remote?.sessionId
      || left.remote?.deviceId !== right.remote?.deviceId
    ) {
      return false
    }
    const sid = right.sideSessionId
    if (sid) {
      const ta = taskByIdA.get(sid)
      const tb = taskByIdB.get(sid)
      if (ta?.status !== tb?.status || ta?.pendingQuestions !== tb?.pendingQuestions) return false
    }
  }
  return true
}

/**
 * Multi-Agent / Multi-Machine Orchestration Card rendered inline when one message fans out to multiple Agents
 * or targets one or more remote/SSH work computers.
 */
export const RoomDispatchCard = memo(
  function RoomDispatchCard({
    roomId,
    rowKey,
    step,
    savingAgentIds,
    messages,
    agents,
    computers,
    taskById,
    bridge,
    canWrite,
    onInspectSide,
    onOpenDiff,
    onFocusRemoteDecision,
    onStopAll,
    onStopMember,
    onCancelRemoteTurn,
    onRefreshRoom,
  }: RoomDispatchCardProps) {
    const [busyId, setBusyId] = useState<string | null>(null)
    const [rowError, setRowError] = useState<Record<string, { rev: number; text: string }>>({})
    const hasPreparedRemote = messages.some(
      item =>
        item.message.remote
        && !item.message.remote.sessionId
        && item.message.remote.status === 'prepared'
        && Boolean(bridge?.dispatchRoomTurns),
    )
    const preparedStuck = useDelayedFlag(hasPreparedRemote, 4_000)

    const agentById = new Map(agents.map(a => [a.id, a]))
    const hostSet = new Set<string>()
    let runningCount = 0
    let approvalCount = 0
    let questionCount = 0
    let doneCount = 0

    for (const { message } of messages) {
      if (message.remote) {
        hostSet.add(message.remote.hostId)
        const autoDispatching = message.remote.status === 'prepared' && Boolean(bridge?.dispatchRoomTurns)
        if (message.remote.status === 'running' || autoDispatching) runningCount += 1
        else if (message.remote.status === 'waiting-approval') approvalCount += 1
        else if (message.remote.status === 'completed') doneCount += 1
      } else {
        hostSet.add('local')
        if (isSavingRoomReply(message, savingAgentIds)) continue
        const wait = waitOf(message, message.sideSessionId ? taskById.get(message.sideSessionId) : undefined)
        if (wait === 'approval') approvalCount += 1
        else if (wait === 'question') questionCount += 1
        else if (message.status === 'running' || message.status === 'sending') runningCount += 1
        else if (message.status === 'completed') doneCount += 1
      }
    }

    const allDone = doneCount === messages.length && messages.length > 0
    const hasRemote = messages.some(item => Boolean(item.message.remote))
    const hasAnyRunning =
      messages.some(
        item => !item.message.remote && isUnsettledLocalRoomStatus(item.message.status) && !isSavingRoomReply(item.message, savingAgentIds),
      )
      || messages.some(
        item =>
          Boolean(item.message.remote)
          && (item.message.remote!.status === 'running'
            || item.message.remote!.status === 'waiting-approval'
            || item.message.remote!.status === 'prepared'),
      )

    const invokeRemote = async (action: 'dispatch' | 'retry' | 'refresh', message: AgentRoomMessage) => {
      if (!message.remote || busyId) return
      setBusyId(message.id)
      setRowError(prev => {
        const next = { ...prev }
        delete next[message.id]
        return next
      })
      try {
        const res =
          action === 'dispatch'
            ? await bridge?.dispatchRoomTurns?.(roomId, [message.id])
            : action === 'retry'
              ? await bridge?.retryRoomTurn?.(roomId, message.id)
              : await bridge?.refreshRoomTurn?.(roomId, message.id)
        if (res && !res.ok && res.error !== 'cancelled') {
          setRowError(prev => ({
            ...prev,
            [message.id]: { rev: message.remote!.revision, text: res.message || describeFailure(0, res.error) },
          }))
        }
      } catch {
        setRowError(prev => ({
          ...prev,
          [message.id]: { rev: message.remote!.revision, text: describeFailure(0, 'work-computer-unavailable') },
        }))
      } finally {
        onRefreshRoom()
        setBusyId(null)
      }
    }

    return (
      <section
        className="agent-room-dispatch-card"
        data-room-row={rowKey}
        data-step={step ? '' : undefined}
        data-multi-host={hostSet.size > 1 ? 'true' : undefined}
        aria-label={ROOM_COPY.dispatchTitle(messages.length)}>
        <header className="agent-room-dispatch-head">
          <div className="agent-room-dispatch-title-wrap">
            <span className="agent-room-dispatch-title">{ROOM_COPY.dispatchTitle(messages.length)}</span>
            {hostSet.size > 1 && <span className="agent-room-dispatch-hosts">{ROOM_COPY.dispatchMultiHost(hostSet.size)}</span>}
            <span
              className="agent-room-dispatch-summary"
              data-tone={approvalCount + questionCount > 0 ? 'warn' : runningCount > 0 ? 'running' : allDone ? 'done' : 'neutral'}>
              {approvalCount + questionCount > 0
                ? ROOM_COPY.dispatchWaitingSummary(approvalCount, questionCount)
                : runningCount > 0
                  ? ROOM_COPY.dispatchRunningSummary(runningCount, doneCount)
                  : allDone
                    ? ROOM_COPY.dispatchDoneSummary
                    : `${doneCount}/${messages.length}`}
            </span>
          </div>

          <div className="agent-room-dispatch-head-actions">
            {hasAnyRunning && canWrite && (
              <Button size="xs" variant="ghost" icon={Square} onClick={onStopAll}>
                {ROOM_COPY.stopAll}
              </Button>
            )}
          </div>
        </header>

        <ul className="agent-room-dispatch-rows">
          {messages.map(({ message }) => {
            const author = message.author
            if (author.kind !== 'agent') return null
            const agent = agentById.get(author.agentId)
            const name = agent?.name ?? author.agentName ?? 'Agent'
            const remote = message.remote
            const badge = remote ? computerBadgeOf(remote.hostId, computers) : undefined
            const computer = remote ? computers?.find(c => !c.local && c.hostId === remote.hostId) : undefined
            const sideTask = !remote && message.sideSessionId ? taskById.get(message.sideSessionId) : undefined
            const localRunning = !remote && (message.status === 'running' || message.status === 'sending')
            const localWait = waitOf(message, sideTask)
            const saving = isSavingRoomReply(message, savingAgentIds)
            const duration = formatDurationCompact(message.durationMs)
            const remoteBusy = busyId === message.id
            const err = remote && rowError[message.id]?.rev === remote.revision ? rowError[message.id]?.text : undefined
            const remoteAutoDispatching = Boolean(
              remote && !remote.sessionId && remote.status === 'prepared' && bridge?.dispatchRoomTurns && !preparedStuck,
            )
            const remoteCanRefresh =
              remote
              && Boolean(remote.deviceId)
              && ['running', 'waiting-approval', 'unknown'].includes(remote.status)
              && Boolean(bridge?.refreshRoomTurn)
            const remoteCanSend =
              remote
              && !remote.sessionId
              && !remoteAutoDispatching
              && ['prepared', 'offline', 'unknown', 'failed'].includes(remote.status)
              && Boolean(bridge?.dispatchRoomTurns || bridge?.retryRoomTurn)
            const remoteCanStop = Boolean(
              remote
              && canWrite
              && onCancelRemoteTurn
              && (remote.status === 'running' || remote.status === 'waiting-approval' || remote.status === 'prepared'),
            )
            const canInspectRemote = Boolean(
              remote?.sessionId && isHostId(remote.hostId) && computer && bridge !== null && !currentShell()?.remote,
            )

            return (
              <li
                key={message.id}
                className="agent-room-dispatch-row"
                data-room-message-id={message.text.trim() ? undefined : message.id}
                data-remote={remote ? 'true' : undefined}
                data-waiting={localWait || remote?.status === 'waiting-approval' ? 'true' : undefined}>
                <div className="agent-room-dispatch-member">
                  <AgentAvatar
                    avatar={agent?.avatar ?? 'unknown'}
                    size={20}
                    state={
                      localRunning || remote?.status === 'running' || remoteAutoDispatching
                        ? 'running'
                        : message.status === 'failed'
                          ? 'failed'
                          : 'idle'
                    }
                  />
                  <span className="agent-room-dispatch-name">
                    <VisibleText text={name} />
                  </span>
                  {badge ? (
                    <RoomRemoteBadge badge={badge} />
                  ) : (
                    <span className="agent-room-machine-pill" data-local="true">
                      <Icon icon={Laptop} size={12} />
                      <span>{ROOM_COPY.thisComputer}</span>
                    </span>
                  )}
                  {remote?.status === 'prepared' && (message.relayDepth ?? 0) > 0 && (
                    <span className="agent-room-machine-pill">{ROOM_COPY.remoteRelayBanner}</span>
                  )}
                </div>

                <div className="agent-room-dispatch-status">
                  {remote ? (
                    <StatusWord tone={remoteAutoDispatching ? 'running' : REMOTE_TONES[remote.status]}>
                      {remoteAutoDispatching
                        ? ROOM_COPY.remoteDispatching
                        : remote.status === 'running' && (message.liveActivity || message.toolCount)
                          ? (message.liveActivity ?? ROOM_COPY.stepsCount(message.toolCount!))
                          : remoteStatusLabel(remote.status, Boolean(remote.sessionId))}
                    </StatusWord>
                  ) : saving ? (
                    <StatusWord tone="neutral">{ROOM_COPY.saving}</StatusWord>
                  ) : localWait ? (
                    <StatusWord tone="waiting">
                      {localWait === 'question' ? ROOM_COPY.waitingAnswer : ROOM_COPY.remoteWaitingApproval}
                    </StatusWord>
                  ) : localRunning ? (
                    <StatusWord tone="running">
                      {message.toolCount ? ROOM_COPY.stepsCount(message.toolCount) : (message.liveActivity ?? ROOM_COPY.remoteRunning)}
                    </StatusWord>
                  ) : message.status === 'completed' ? (
                    <StatusWord tone="done">{ROOM_COPY.remoteCompleted}</StatusWord>
                  ) : message.status === 'failed' ? (
                    <StatusWord tone="failed">{ROOM_COPY.remoteFailed}</StatusWord>
                  ) : (
                    <StatusWord tone="neutral">{ROOM_COPY.remoteCancelled}</StatusWord>
                  )}

                  {message.delivery && message.delivery.files > 0 && (!remote || canInspectRemote) && (
                    <button
                      type="button"
                      className="agent-room-dispatch-diff-pill"
                      onClick={() => {
                        if (!remote && message.sideSessionId) onOpenDiff(message.sideSessionId)
                        else if (remote && canInspectRemote) {
                          onOpenDiff({
                            sessionId: remote.sessionId!,
                            hostId: remote.hostId,
                            agentId: author.agentId,
                            messageId: message.id,
                          })
                        }
                      }}>
                      <span>{message.delivery.files}f</span>
                      <span className="agent-room-diff-stat-add">+{message.delivery.add}</span>
                      <span className="agent-room-diff-stat-del">-{message.delivery.del}</span>
                    </button>
                  )}
                  {duration && <span className="agent-room-duration-pill">{duration}</span>}
                  {err && <StatusWord tone="failed">{err}</StatusWord>}
                </div>

                <div className="agent-room-dispatch-actions">
                  {!remote ? (
                    <>
                      {message.sideSessionId && (
                        <button type="button" className="agent-room-subtle-link" onClick={() => onInspectSide(message.sideSessionId!)}>
                          {ROOM_COPY.viewProcess}
                        </button>
                      )}
                      {(localRunning || localWait) && !saving && canWrite && (
                        <button type="button" className="agent-room-subtle-link" onClick={() => onStopMember(author.agentId)}>
                          {ROOM_COPY.stop}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      {canInspectRemote && remote.status === 'waiting-approval' && onFocusRemoteDecision && (
                        <Button size="xs" variant="primary" onClick={() => onFocusRemoteDecision(remote.hostId, remote.sessionId!)}>
                          {ROOM_COPY.remoteWaitingApproval}
                        </Button>
                      )}
                      {canInspectRemote && (
                        <button
                          type="button"
                          className="agent-room-subtle-link"
                          onClick={() =>
                            onInspectSide({
                              sessionId: remote.sessionId!,
                              hostId: remote.hostId,
                              agentId: author.agentId,
                              messageId: message.id,
                            })
                          }>
                          {ROOM_COPY.viewProcess}
                        </button>
                      )}
                      {remoteCanSend && (
                        <Button
                          size="xs"
                          variant="ghost"
                          icon={remote.status === 'prepared' ? Send : RotateCcw}
                          disabled={remoteBusy}
                          loading={remoteBusy}
                          onClick={() => void invokeRemote(remote.status === 'prepared' ? 'dispatch' : 'retry', message)}>
                          {remote.status === 'prepared' ? ROOM_COPY.remoteSendNow : ROOM_COPY.retry}
                        </Button>
                      )}
                      {remoteCanStop && (
                        <button
                          type="button"
                          className="agent-room-subtle-link"
                          disabled={remoteBusy}
                          onClick={() => onCancelRemoteTurn?.(message)}>
                          {ROOM_COPY.stop}
                        </button>
                      )}
                      {remoteCanRefresh && (
                        <Button
                          size="xs"
                          variant="ghost"
                          icon={RefreshCw}
                          disabled={remoteBusy}
                          onClick={() => void invokeRemote('refresh', message)}>
                          {ROOM_COPY.remoteRefresh}
                        </Button>
                      )}
                      {!bridge?.dispatchRoomTurns && hasRemote && !canInspectRemote && (
                        <span className="agent-room-dispatch-hint">{ROOM_COPY.remoteDesktopOnly}</span>
                      )}
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    )
  },
  (a, b) =>
    a.roomId === b.roomId
    && a.rowKey === b.rowKey
    && a.step === b.step
    && a.savingAgentIds === b.savingAgentIds
    && a.agents === b.agents
    && a.computers === b.computers
    && a.bridge === b.bridge
    && a.canWrite === b.canWrite
    && a.onInspectSide === b.onInspectSide
    && a.onOpenDiff === b.onOpenDiff
    && a.onFocusRemoteDecision === b.onFocusRemoteDecision
    && a.onStopAll === b.onStopAll
    && a.onStopMember === b.onStopMember
    && a.onCancelRemoteTurn === b.onCancelRemoteTurn
    && a.onRefreshRoom === b.onRefreshRoom
    && sameDispatchMessages(a.messages, b.messages, a.taskById, b.taskById),
)
