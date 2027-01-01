import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentAvatar as AgentAvatarValue,
  AgentRoomDetail,
  AppSnapshot,
  Approval,
  ComputerSummary,
  CurrentDevice,
  CustomAgentSummary,
  TaskDetail,
} from '@latch-code/protocol'
import { Button, Dialog, InlineNotice, Skeleton, StatusWord, TextAreaField } from '@latch-code/ui'
import { ApprovalDrawer, type ApprovalStatus } from '../../composer/ApprovalDrawer.tsx'
import { QuestionDrawer, useQuestionDrawer } from '../../composer/QuestionDrawer.tsx'
import { limitHint } from '../../composer/questionLimits.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { ApiError, errorMessage, hostApi, inlineError, isUncertain, type HostApi } from '../../core/api.ts'
import { isHostId } from '../../core/apiHost.ts'
import { choiceKind, DecisionRequests, settledOutcome, type UncertainChoice } from '../../core/approvalDecision.ts'
import { defineCopy } from '../../core/i18n.ts'
import { HostScope } from '../../core/hostScope.tsx'
import { useHostRegistry } from '../../core/hostRegistry.tsx'
import { approvalActions, hostView } from '../../core/permissions.ts'
import { APPROVAL_COPY } from '../../core/securityCopy.ts'
import { currentShell, type ShellComputers } from '../../core/shell.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { findAgent } from '../model.ts'
import { RoomRemoteBadge } from './RoomRichCards.tsx'
import { computerBadgeOf, ROOM_COPY, type RoomComputerBadge } from './roomsModel.ts'

const COPY = defineCopy(
  {
    other: '填写其他答案',
    answer: '你的答案',
    submitAnswer: '提交答案',
    next: '下一题',
    cancel: '取消',
    retry: '重试',
    loading: '正在读取其他电脑上需要你确认的请求…',
    answerOffline: '那台电脑恢复连接后可以回答',
    readOnly: '这台设备只能看',
    decideOffline: '那台电脑恢复连接后可以处理',
  },
  {
    other: 'Write another answer',
    answer: 'Your answer',
    submitAnswer: 'Submit answer',
    next: 'Next question',
    cancel: 'Cancel',
    retry: 'Retry',
    loading: 'Loading the request that needs you from the other computer…',
    answerOffline: 'Answer when that computer reconnects',
    readOnly: 'This device can only view',
    decideOffline: 'Respond when that computer reconnects',
  },
)

interface RemoteWaitingTarget {
  key: string
  hostId: string
  sessionId: string
  messageId: string
  revision: number
  liveActivity?: string
  person: { name: string; avatar: AgentAvatarValue | 'unknown' }
  badge?: RoomComputerBadge
  computer?: ComputerSummary
}

function syntheticRemoteDevice(canRun: boolean): CurrentDevice {
  return {
    id: 'remote-proxy',
    name: 'desktop',
    status: 'active',
    listener: 'lan-tls',
    scopes: canRun ? ['view', 'run', 'approve:standard', 'approve:elevated'] : ['view'],
    dataScope: 'all',
    fingerprint: '',
    createdAt: '',
    lastSeenAt: '',
    credentialExpiresAt: '',
    pairedBy: { method: 'lpc' },
    current: true,
    renewAfter: '',
  }
}

function RemoteRoomDecisionInner({
  roomId,
  target,
  remoteApi,
  bridge,
  shell,
}: {
  roomId: string
  target: RemoteWaitingTarget
  remoteApi: HostApi
  bridge: ShellComputers | null
  shell: ShellState
}) {
  const registry = useHostRegistry()
  const online = Boolean(target.computer ? target.computer.state === 'online' : target.badge?.online)
  const canRunOnRemote = online && target.computer?.canRun !== false && shell.access.scopes.has('view')

  useEffect(() => (online ? registry?.hold(target.hostId) : undefined), [registry, target.hostId, online])

  const registrySnapshot = registry?.entries.get(target.hostId)?.snapshot ?? null
  const [fetchedSnapshot, setFetchedSnapshot] = useState<AppSnapshot | null>(null)
  const [taskDetail, setTaskDetail] = useState<TaskDetail | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState('')
  const [nonce, setNonce] = useState(0)
  const [index, setIndex] = useState<number>()
  const [writing, setWriting] = useState<{ id: string; step: number; text: string }>()

  const decisionsRef = useRef(new DecisionRequests())
  const flightsRef = useRef(new Set<string>())
  const [busy, setBusy] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [statuses, setStatuses] = useState<ReadonlyMap<string, ApprovalStatus>>(() => new Map())
  const [actionError, setActionError] = useState('')

  const retryRead = useCallback(() => {
    setNonce(n => n + 1)
  }, [])

  useEffect(() => {
    if (!online || registrySnapshot) return
    const controller = new AbortController()
    void remoteApi<AppSnapshot>('snapshot', { signal: controller.signal })
      .then(snap => {
        if (controller.signal.aborted) return
        if (snap.host?.hostId && snap.host.hostId !== target.hostId) return
        setFetchedSnapshot(snap)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [online, registrySnapshot, remoteApi, target.hostId])

  useEffect(() => {
    if (!online) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(prev => (taskDetail?.summary.id === target.sessionId ? prev : true))
    void remoteApi<TaskDetail>(`tasks/${encodeURIComponent(target.sessionId)}?history=tail`, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return
        setTaskDetail(data)
        setReadError('')
        setLoading(false)
      })
      .catch(cause => {
        if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return
        setReadError(errorMessage(cause))
        setLoading(false)
      })
    return () => controller.abort()
  }, [online, remoteApi, target.sessionId, target.revision, target.liveActivity, nonce])

  const remoteSnapshot = registrySnapshot ?? fetchedSnapshot
  const remoteDevice = useMemo<CurrentDevice | null>(() => {
    if (remoteSnapshot) return hostView(remoteSnapshot) === undefined ? null : remoteSnapshot.device
    return syntheticRemoteDevice(target.computer?.canRun !== false)
  }, [remoteSnapshot, target.computer?.canRun])

  const syncAfterDecision = useCallback(async () => {
    setNonce(n => n + 1)
    try {
      await bridge?.refreshRoomTurn?.(roomId, target.messageId)
    } catch {
      // Turn may have settled concurrently.
    }
    await shell.refresh()
  }, [bridge, roomId, target.messageId, shell])

  const gateFor = useCallback(
    (approval: Approval) => {
      const gate = approvalActions(approval, remoteDevice)
      return online ? gate : { ...gate, options: [], hint: COPY.decideOffline }
    },
    [remoteDevice, online],
  )

  const canRetryApproval = useCallback(
    (choice: UncertainChoice) =>
      online && (remoteDevice === null || (remoteDevice.scopes.includes('view') && (!choice.note || remoteDevice.scopes.includes('run')))),
    [online, remoteDevice],
  )

  const handleDecide = useCallback(
    (approval: Approval, decision: 'allow' | 'reject', optionId: string | undefined, retry?: { note?: string }) => {
      const isRetry = retry !== undefined
      const note = retry?.note
      if (flightsRef.current.has(approval.id) || (!isRetry && statuses.get(approval.id)?.uncertain)) return
      const requestId = isRetry
        ? decisionsRef.current.retryId(approval.id, decision, optionId, note)
        : decisionsRef.current.idFor(approval.id, decision, optionId, note)
      if (!requestId) return
      flightsRef.current.add(approval.id)
      setBusy(prev => new Map(prev).set(approval.id, optionId ?? (decision === 'allow' ? 'allow_once' : 'reject_once')))
      setActionError('')
      const mark = (status: ApprovalStatus) => {
        setStatuses(prev => {
          if (Object.keys(status).length === 0 && !prev.has(approval.id)) return prev
          const next = new Map(prev)
          if (Object.keys(status).length > 0) next.set(approval.id, status)
          else next.delete(approval.id)
          return next
        })
      }
      if (!isRetry) mark({})
      const body = { decision, requestId, ...(optionId ? { optionId } : {}), ...(note && decision === 'reject' ? { note } : {}) }
      void remoteApi<unknown>(`approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body })
        .then(async () => {
          decisionsRef.current.settle(approval.id)
          mark({})
          await syncAfterDecision()
        })
        .catch(async cause => {
          const retryDenied = isRetry && cause instanceof ApiError && (cause.status === 401 || cause.status === 403)
          if (!retryDenied) decisionsRef.current.settle(approval.id, cause)
          const optionKind = choiceKind(approval, decision, optionId)
          const settled = settledOutcome(cause, { decision, ...(optionKind ? { optionKind } : {}) })
          const unknown = settled === undefined && (retryDenied || isUncertain(cause))
          if (unknown) mark({ uncertain: { decision, optionId, ...(note && decision === 'reject' ? { note } : {}) } })
          else mark({})
          if (settled === undefined) {
            const text = unknown ? '' : inlineError(cause)
            if (text) setActionError(text)
          } else if (!settled.applied && settled.conflict) {
            setActionError(settled.message)
          } else if (!settled.applied) {
            shell.setToast({ text: settled.message, tone: 'ok' })
          }
          await syncAfterDecision()
        })
        .finally(() => {
          flightsRef.current.delete(approval.id)
          setBusy(prev => {
            const next = new Map(prev)
            next.delete(approval.id)
            return next
          })
        })
    },
    [remoteApi, statuses, syncAfterDecision, shell],
  )

  const canAnswerQuestion =
    canRunOnRemote && (remoteDevice === null || (remoteDevice.scopes.includes('view') && remoteDevice.scopes.includes('run')))
  const asked = useQuestionDrawer(
    taskDetail?.questions?.find(item => !item.asyncReply),
    target.sessionId,
    {
      deviceId: remoteSnapshot?.device.id ?? shell.snapshot.device.id,
      canAnswer: canAnswerQuestion,
      onChanged: syncAfterDecision,
      onSettledElsewhere: text => shell.setToast({ text, tone: 'ok' }),
    },
  )

  const unknownIndex = taskDetail?.approvals.findIndex(item => statuses.get(item.id)?.uncertain) ?? -1
  const position = index ?? Math.max(0, unknownIndex)
  const approval =
    taskDetail && taskDetail.approvals.length > 0 ? taskDetail.approvals[Math.min(position, taskDetail.approvals.length - 1)] : undefined
  const approvalUnknown = unknownIndex >= 0
  const editing = asked && writing?.id === asked.question.id && writing.step === asked.draft.step ? writing : undefined

  if (!loading && !readError && taskDetail && !approval && !asked) {
    return null
  }

  const context = (
    <div className="work-decision-context">
      {!approval && (
        <span className="work-decision-person">
          <AgentAvatar avatar={target.person.avatar} size={16} />
          <VisibleText text={target.person.name} />
        </span>
      )}
      {target.badge && <RoomRemoteBadge badge={target.badge} />}
      {approval && approvalUnknown && !statuses.get(approval.id)?.uncertain && (
        <StatusWord tone="warn">{APPROVAL_COPY.uncertainApproval}</StatusWord>
      )}
    </div>
  )

  return (
    <article
      className="work-decision"
      data-room-remote-decision={target.key}
      data-work-session={target.sessionId}
      tabIndex={-1}
      data-expanded=""
      data-kind={approval ? 'approval' : asked ? 'question' : 'waiting'}>
      {approval && taskDetail ? (
        <ApprovalDrawer
          presentation="workbench"
          builtin={taskDetail.summary.harnessId === 'standard'}
          emphasis
          context={context}
          requester={target.person.name}
          approvals={taskDetail.approvals}
          messages={taskDetail.messages}
          index={position}
          onIndex={setIndex}
          gateFor={gateFor}
          busy={busy}
          statuses={statuses}
          onDecide={handleDecide}
          canRetry={canRetryApproval}
          onCheck={syncAfterDecision}
        />
      ) : asked ? (
        <QuestionDrawer
          presentation="workbench"
          context={context}
          state={asked}
          asker={target.person.name}
          canAnswer={canAnswerQuestion}
          disabledReason={!online ? COPY.answerOffline : COPY.readOnly}
          onOther={() =>
            setWriting({ id: asked.question.id, step: asked.draft.step, text: asked.draft.answers[asked.draft.step]?.other ?? '' })
          }
        />
      ) : (
        <div className="work-decision-result" data-secure="">
          {context}
          {readError ? (
            <InlineNotice
              tone="error"
              action={
                <Button variant="outline" size="xs" onClick={retryRead}>
                  {COPY.retry}
                </Button>
              }>
              {readError}
            </InlineNotice>
          ) : !online ? (
            <p>{ROOM_COPY.remoteOffline}</p>
          ) : (
            <div className="work-decision-placeholder" aria-label={COPY.loading}>
              <Skeleton width="80%" height={16} />
              <Skeleton width="60%" height={16} />
            </div>
          )}
        </div>
      )}
      {actionError && (
        <InlineNotice tone="error" secure onClose={() => setActionError('')}>
          {actionError}
        </InlineNotice>
      )}
      {editing && asked && canAnswerQuestion && !asked.locked && (
        <Dialog
          open
          secure
          size="md"
          title={COPY.other}
          onClose={() => setWriting(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setWriting(undefined)}>
                {COPY.cancel}
              </Button>
              <Button
                variant="primary"
                disabled={!editing.text.trim() || !!asked.otherProblem(editing.text)}
                onClick={() => {
                  if (asked.answerOther(editing.text.trim())) setWriting(undefined)
                }}>
                {editing.step + 1 < asked.question.questions.length ? COPY.next : COPY.submitAnswer}
              </Button>
            </>
          }>
          <p>
            <VisibleText text={asked.question.questions[editing.step]!.label} />
          </p>
          <TextAreaField
            label={COPY.answer}
            rows={4}
            hint={limitHint(asked.question.questions[editing.step]!)}
            error={asked.otherProblem(editing.text)}
            value={editing.text}
            maxLength={2000}
            onChange={event => setWriting({ ...editing, text: event.target.value })}
          />
        </Dialog>
      )}
    </article>
  )
}

/**
 * Renders inline `[data-secure]` approval and question cards directly inside the Chat Room for any Cloud Agent turn
 * awaiting human confirmation, eliminating jumps to hidden backing sessions.
 */
export function RemoteRoomDecisions({
  detail,
  agents,
  computers,
  bridge,
  shell,
}: {
  detail: AgentRoomDetail
  agents: readonly CustomAgentSummary[]
  computers: readonly ComputerSummary[] | undefined
  bridge: ShellComputers | null
  shell: ShellState
}) {
  const canProxyRemote = bridge !== null && !currentShell()?.remote
  const targets = useMemo<RemoteWaitingTarget[]>(() => {
    if (!canProxyRemote) return []
    const byKey = new Map<string, RemoteWaitingTarget>()
    const agentById = new Map(agents.map(a => [a.id, a]))
    for (const msg of detail.messages) {
      if (msg.author.kind !== 'agent') continue
      const remote = msg.remote
      if (!remote || remote.status !== 'waiting-approval' || !remote.sessionId || !isHostId(remote.hostId)) continue
      const key = `${remote.hostId}:${remote.sessionId}`
      const info = agentById.get(msg.author.agentId) ?? findAgent(shell.snapshot, msg.author.agentId)
      const badge = computerBadgeOf(remote.hostId, computers)
      const computer = computers?.find(c => !c.local && c.hostId === remote.hostId)
      byKey.set(key, {
        key,
        hostId: remote.hostId,
        sessionId: remote.sessionId,
        messageId: msg.id,
        revision: remote.revision,
        ...(msg.liveActivity ? { liveActivity: msg.liveActivity } : {}),
        person: {
          name: info?.name ?? msg.author.agentName ?? 'Agent',
          avatar: info?.avatar ?? 'unknown',
        },
        ...(badge ? { badge } : {}),
        ...(computer ? { computer } : {}),
      })
    }
    return [...byKey.values()]
  }, [canProxyRemote, detail.messages, agents, shell.snapshot, computers])

  if (!targets.length) return null

  return (
    <>
      {targets.map(target => {
        const remoteApi = hostApi(target.hostId)
        return (
          <HostScope key={target.key} api={remoteApi}>
            <RemoteRoomDecisionInner roomId={detail.room.id} target={target} remoteApi={remoteApi} bridge={bridge} shell={shell} />
          </HostScope>
        )
      })}
    </>
  )
}
