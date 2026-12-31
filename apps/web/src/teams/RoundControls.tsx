import { useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  TEAM_LIMITS,
  type HostCatalog,
  type PromptQueueItem,
  type TaskDetail,
  type TeamMember,
  type TeamMemberDelivery,
  type TeamSummary,
} from '@latch-code/protocol'
import { CornerDownRight } from 'lucide-react'
import { Button, Icon, IconButton, InlineNotice, Menu, MoreGlyph, SegmentedControl, SendGlyph, Switch, Tooltip } from '@latch-code/ui'
import { PromptEditor, type PromptInput } from '../composer/PromptEditor.tsx'
import { readChoice } from '../composerChoice.ts'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { TEAM_COPY } from './copy.ts'
import { autoPickHarnesses, memberChoice, memberStart, withPick } from './memberModel.ts'
import { acceptanceTooLong, memberAtWork, nextHarness, tasksOf, teamOpen } from './model.ts'
import {
  leadTeamOf,
  memberChoices,
  useDispatchSwitch,
  useNotesSwitch,
  useTeamAcceptance,
  useTeamAddMembers,
  useTeamHold,
  useTeamMemberOp,
  useTeamResume,
  useTeamRound,
} from './rounds.ts'
import { useTeamStop } from './start.ts'
import { makeTeamRow, TeamMemberList } from './TeamMemberList.tsx'
import { RoundPageContext, type RoundPage, type TeamPage } from './teamPrimitives.tsx'

export { RoundPageContext, type RoundPage }

/** The newest team of its session, on a device that may run: the one more work goes to. Older cards offer none. */
export function takesWork(team: TeamSummary, page: TeamPage, rounds: RoundPage | undefined): rounds is RoundPage {
  return page.canStop && rounds !== undefined && leadTeamOf(rounds.teams, team.leadSessionId)?.id === team.id
}

/** 「第 2 轮」 once there is more than one, and who made it on hover. For the card's head. */
export function RoundMark({ team }: { team: TeamSummary }): ReactNode {
  const latest = team.rounds?.at(-1)
  if (!latest || (team.rounds?.length ?? 0) < 2) return null
  return (
    <Tooltip content={latest.by === 'agent' ? TEAM_COPY.byAgent : TEAM_COPY.byYou}>
      <span className="team-round" tabIndex={0} data-by={latest.by}>
        {TEAM_COPY.round(latest.round)}
      </span>
    </Tooltip>
  )
}

/**
 * 「让它自己派活」, for the card's head: off unless the person turns it on; disabled with the Host's reason where the
 * lead's agent cannot; in flight until the Host answers, a refusal said by the page.
 */
export function DispatchSwitch({ team, page }: { team: TeamSummary; page: TeamPage }): ReactNode {
  const rounds = useContext(RoundPageContext)
  if (!takesWork(team, page, rounds)) return null
  return <DispatchControl team={team} page={page} />
}

function DispatchControl({ team, page }: { team: TeamSummary; page: TeamPage }) {
  const id = useId()
  const { sending, change } = useDispatchSwitch(team.id, page.refresh)
  const on = sending ?? team.agentDispatch === true
  const refusal = team.agentDispatch ? undefined : team.dispatchRefusal
  return (
    <div className="team-dispatch" data-busy={sending !== undefined ? '' : undefined} data-disabled={refusal ? '' : undefined}>
      <label className="team-dispatch-label" htmlFor={id}>
        {TEAM_COPY.letAgent}
      </label>
      <Switch
        id={id}
        checked={on}
        disabled={refusal !== undefined || sending !== undefined}
        {...(refusal ? { title: refusal } : {})}
        onCheckedChange={next => {
          void change(next).then(reason => {
            if (reason) page.onError(reason)
          })
        }}
      />
    </div>
  )
}

/**
 * Second constant control in the card's head (`十一.3`): `全部停下` while any member works, `继续` while members are held.
 */
export function HoldResumeButton({
  team,
  page,
  editedPrompt,
  onResumed,
}: {
  team: TeamSummary
  page: TeamPage
  editedPrompt?: { itemId: string; prompt: string } | undefined
  onResumed?: () => void
}): ReactNode {
  const { sending: holding, hold } = useTeamHold(team.id, page.refresh)
  const { sending: resuming, resume } = useTeamResume(team.id, page.refresh)
  if (!page.canStop || team.state !== 'running') return null
  // A queued member counts: 全部停下 holds it too, so it is not started while the rest are stopped.
  const anyWorking = team.members.some(member => memberAtWork(member.state) || (member.state === 'queued' && !member.held))
  const anyHeld = team.members.some(member => member.held)
  if (anyWorking) {
    return (
      <Button
        size="xs"
        variant="ghost"
        className="team-hold-all"
        disabled={holding}
        onClick={() => {
          void hold().then(reason => {
            if (reason) page.onError(reason)
          })
        }}>
        {holding ? TEAM_COPY.holdingAll : TEAM_COPY.holdAll}
      </Button>
    )
  }
  if (anyHeld) {
    return (
      <Button
        size="xs"
        variant="outline"
        className="team-resume-all"
        disabled={resuming}
        onClick={() => {
          const prompts =
            editedPrompt?.prompt.trim() && team.members.some(m => m.itemId === editedPrompt.itemId && m.held)
              ? [{ itemId: editedPrompt.itemId, prompt: editedPrompt.prompt.trim() }]
              : undefined
          void resume(prompts).then(reason => {
            if (reason) page.onError(reason)
            else onResumed?.()
          })
        }}>
        {resuming ? TEAM_COPY.resumingAll : TEAM_COPY.resumeAll}
      </Button>
    )
  }
  return null
}

/** Card head `⋯` menu (`十一.3`): `验收要求`, `互通说明`, `存为团队编制…`, `结束团队`, and `删除团队记录`. */
export function TeamHeadMenu({
  team,
  page,
  activeTeam = true,
  deleting = false,
  onEditAcceptance,
  onSavePreset,
  onDelete,
}: {
  team: TeamSummary
  page: TeamPage
  activeTeam?: boolean
  deleting?: boolean
  onEditAcceptance: () => void
  onSavePreset?: (() => void) | undefined
  onDelete?: (() => void) | undefined
}): ReactNode {
  const { status, stop } = useTeamStop(team.id, page.refresh)
  const notes = useNotesSwitch(team.id, page.refresh)
  if (!page.canStop || team.state === 'stopping') return null
  const open = teamOpen(team)
  const shared = notes.sending ?? team.notesShared === true
  const items = [
    ...(activeTeam && open
      ? [
          {
            id: 'acceptance',
            label: TEAM_COPY.acceptance,
            onSelect: onEditAcceptance,
          },
        ]
      : []),
    ...(activeTeam && team.state !== 'kept'
      ? [
          {
            id: 'notes',
            label: TEAM_COPY.notesShared,
            // An action menu draws no check: the state is the row's meta, read out with it.
            meta: <span className="team-menu-state">{shared ? TEAM_COPY.switchOn : TEAM_COPY.switchOff}</span>,
            ...(notes.sending !== undefined ? { disabledReason: TEAM_COPY.notesShared } : {}),
            onSelect: () => {
              void notes.change(!shared).then(reason => {
                if (reason) page.onError(reason)
              })
            },
          },
        ]
      : []),
    ...(onSavePreset
      ? [
          {
            id: 'save-preset',
            label: TEAM_COPY.saveAsPreset,
            onSelect: onSavePreset,
          },
        ]
      : []),
    ...(activeTeam && open
      ? [
          {
            id: 'stop',
            label: status.state === 'sending' ? TEAM_COPY.endStopping : TEAM_COPY.stop,
            danger: true,
            ...(status.state === 'sending' ? { disabledReason: TEAM_COPY.endStopping } : {}),
            onSelect: () => {
              void stop().then(reason => {
                if (reason) page.onError(reason)
              })
            },
          },
        ]
      : []),
    ...(!open && onDelete
      ? [
          {
            id: 'delete',
            label: deleting ? TEAM_COPY.deletingTeam : TEAM_COPY.deleteTeam,
            danger: true,
            ...(deleting ? { disabledReason: TEAM_COPY.deletingTeam } : {}),
            onSelect: onDelete,
          },
        ]
      : []),
  ]
  if (!items.length) return null
  return (
    <Menu
      label={TEAM_COPY.moreActions}
      align="end"
      sections={[{ id: 'team', items }]}
      trigger={props => <IconButton {...props} size="xs" icon={MoreGlyph} label={TEAM_COPY.moreActions} className="team-head-more" />}
    />
  )
}

/** Inline editor for updating `acceptance` on an open team (`PATCH /teams/:id`). */
export function TeamAcceptanceEditor({ team, page, onClose }: { team: TeamSummary; page: TeamPage; onClose: () => void }) {
  const [text, setText] = useState(team.acceptance ?? '')
  const [error, setError] = useState('')
  const { sending, save } = useTeamAcceptance(team.id, page.refresh)
  const inputRef = useRef<PromptInput>(null)
  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
  }, [])
  const over = acceptanceTooLong(text)
  const submit = async () => {
    if (sending || over) return
    setError('')
    const reason = await save(text)
    if (reason) setError(reason)
    else onClose()
  }
  return (
    <div className="team-inline-box" role="region" aria-label={TEAM_COPY.acceptance}>
      <div className="team-inline-head">
        <span className="team-inline-title">{TEAM_COPY.acceptance}</span>
      </div>
      <div className="team-prompt-box team-acceptance-editor">
        <PromptEditor
          inputRef={inputRef}
          value={text}
          onChange={value => setText(value)}
          catalogue={{}}
          attributes={{ label: TEAM_COPY.acceptance }}
          placeholder={TEAM_COPY.acceptancePlaceholder}
          disabled={sending}
          onKeyDown={event => {
            if (event.isComposing || event.keyCode === 229) return false
            if (event.key === 'Escape') {
              event.preventDefault()
              onClose()
              return true
            }
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void submit()
              return true
            }
            return false
          }}
        />
      </div>
      {(over || error) && (
        <p className="team-again-error" role="alert">
          {over ? TEAM_COPY.acceptanceTooLong : error}
        </p>
      )}
      <div className="team-inline-foot">
        <Button size="xs" variant="ghost" disabled={sending} onClick={onClose}>
          {TEAM_COPY.cancelEdit}
        </Button>
        <Button size="xs" variant="primary" disabled={over} loading={sending} onClick={() => void submit()}>
          {TEAM_COPY.saveAcceptance}
        </Button>
      </div>
    </div>
  )
}

/** Inline `改了再继续` editor for an ended or `held` member (`op: 'continue'` & optional `op: 'release'`). */
export function MemberContinueLine({
  member,
  busyKey,
  onAct,
  onDraftChange,
  onClose,
}: {
  member: TeamMember
  busyKey?: string | undefined
  onAct: (action: { op: 'continue'; prompt?: string } | { op: 'release' }) => Promise<string | undefined>
  onDraftChange?: ((text: string) => void) | undefined
  onClose: () => void
}) {
  // Opens on the instruction the member last had, to edit rather than retype; what is sent is the whole text.
  const [text, setText] = useState(member.prompt ?? '')
  const [error, setError] = useState('')
  const inputRef = useRef<PromptInput>(null)
  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
  }, [])
  const continuing = busyKey === `${member.itemId}:continue`
  const releasing = busyKey === `${member.itemId}:release`
  const over = text.trim().length > TEAM_LIMITS.promptChars
  // A queued member has not started: this is its first message, so it starts rather than continues.
  const queued = member.state === 'queued'
  const action = queued ? TEAM_COPY.editAndStart : TEAM_COPY.editAndContinue
  const go = async () => {
    if (continuing || releasing || over) return
    setError('')
    const trimmed = text.trim()
    const reason = await onAct({ op: 'continue', ...(trimmed ? { prompt: trimmed } : {}) })
    if (reason) setError(reason)
    else onClose()
  }
  return (
    <div className="team-inline-box" role="region" aria-label={`${action} · ${member.name || member.title}`}>
      <div className="team-inline-head">
        <Icon icon={CornerDownRight} size={12} />
        <span className="team-inline-title">{member.name || member.title}</span>
      </div>
      <div className="team-prompt-box team-inline-editor">
        <PromptEditor
          inputRef={inputRef}
          value={text}
          onChange={value => {
            setText(value)
            onDraftChange?.(value)
          }}
          catalogue={{}}
          attributes={{ label: `${action} · ${member.name || member.title}` }}
          placeholder={queued ? TEAM_COPY.startPlaceholder : TEAM_COPY.continuePlaceholder}
          disabled={continuing || releasing}
          onKeyDown={event => {
            if (event.isComposing || event.keyCode === 229) return false
            if (event.key === 'Escape') {
              event.preventDefault()
              onClose()
              return true
            }
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void go()
              return true
            }
            return false
          }}
        />
      </div>
      {(over || error) && (
        <p className="team-again-error" role="alert">
          {over ? TEAM_COPY.tooLong : error}
        </p>
      )}
      <div className="team-inline-foot">
        <div className="team-inline-foot-start">
          <Button size="xs" variant="ghost" disabled={continuing || releasing} onClick={onClose}>
            {TEAM_COPY.cancelEdit}
          </Button>
          {member.held && (
            <Button
              size="xs"
              variant="ghost"
              loading={releasing}
              disabled={continuing}
              onClick={() => {
                void onAct({ op: 'release' }).then(reason => {
                  if (reason) setError(reason)
                  else onClose()
                })
              }}>
              {TEAM_COPY.skipHeld}
            </Button>
          )}
        </div>
        <Button size="xs" variant="primary" disabled={over || releasing} loading={continuing} onClick={() => void go()}>
          {queued ? TEAM_COPY.start : TEAM_COPY.continueWork}
        </Button>
      </div>
    </div>
  )
}

/**
 * Inline `发话` drawer for a running member (`排队` | `并入这一轮` | `打断`), plus live queued prompt edit/withdraw.
 */
export function MemberSpeakLine({
  member,
  busyKey,
  onAct,
  onClose,
}: {
  member: TeamMember
  busyKey?: string | undefined
  onAct: (action: { op: 'steer'; prompt: string; delivery: TeamMemberDelivery }) => Promise<string | undefined>
  onClose: () => void
}) {
  const api = useApi()
  const [text, setText] = useState('')
  const [delivery, setDelivery] = useState<TeamMemberDelivery>('queue')
  const [canSteer, setCanSteer] = useState(false)
  const [queue, setQueue] = useState<PromptQueueItem[]>([])
  const [memberRun, setMemberRun] = useState<{ running: boolean; runId?: string | undefined }>({ running: false })
  const [editingQueue, setEditingQueue] = useState<{ id: string; text: string }>()
  const [queueBusy, setQueueBusy] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef<PromptInput>(null)

  const readMemberDetail = async (signal?: AbortSignal) => {
    if (!member.sessionId) return
    try {
      const detail = await api<TaskDetail>(`tasks/${encodeURIComponent(member.sessionId)}`, signal ? { signal } : {})
      setCanSteer(detail.steer === true)
      setQueue(detail.queue ?? [])
      setMemberRun({
        running: detail.summary.status === 'running' || detail.summary.status === 'waiting-approval' || detail.approvals.length > 0,
        runId: detail.summary.runId ?? detail.summary.live?.runId,
      })
    } catch {
      /* Queue and steer capabilities stay conservative if detail cannot be read. */
    }
  }

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
    const controller = new AbortController()
    void readMemberDetail(controller.signal)
    return () => controller.abort()
  }, [api, member.sessionId])

  const effectiveDelivery: TeamMemberDelivery = delivery === 'steer' && !canSteer ? 'queue' : delivery
  const sending = busyKey === `${member.itemId}:steer`
  const prompt = text.trim()
  const over = prompt.length > TEAM_LIMITS.promptChars
  const ready = prompt.length > 0 && !over && !sending

  const send = async () => {
    if (!ready) return
    setError('')
    const reason = await onAct({ op: 'steer', prompt, delivery: effectiveDelivery })
    if (reason) setError(reason)
    else {
      setText('')
      if (effectiveDelivery === 'queue') await readMemberDetail()
      else onClose()
    }
  }

  const withdrawQueued = async (queueId: string) => {
    if (!member.sessionId || queueBusy) return
    setQueueBusy(true)
    setError('')
    try {
      await api(`tasks/${encodeURIComponent(member.sessionId)}/queue/${encodeURIComponent(queueId)}`, { method: 'DELETE' })
      await readMemberDetail()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setQueueBusy(false)
    }
  }

  const saveQueuedEdit = async () => {
    if (!member.sessionId || !editingQueue || !editingQueue.text.trim() || queueBusy) return
    setQueueBusy(true)
    setError('')
    try {
      await api(`tasks/${encodeURIComponent(member.sessionId)}/queue/${encodeURIComponent(editingQueue.id)}`, {
        method: 'PATCH',
        body: { text: editingQueue.text.trim() },
      })
      setEditingQueue(undefined)
      await readMemberDetail()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setQueueBusy(false)
    }
  }

  const allFreeOfDelivery = queue.every(item => !item.delivery)
  const droppedInQueue = queue.filter(item => item.state === 'dropped')
  const hasAbnormalQueue = queue.some(item => item.state !== 'waiting' || (item.delivery !== undefined && item.delivery !== 'sending'))
  const resumableQueue: PromptQueueItem[] = []
  if (allFreeOfDelivery && droppedInQueue.length === 0) {
    for (const item of queue) {
      if (item.delivery || item.state === 'dropped') break
      if (item.state === 'waiting') continue
      if (item.state === 'parked') resumableQueue.push(item)
    }
  }
  const canResumeMemberQueue = resumableQueue.length > 0 && (!memberRun.running || !!memberRun.runId)

  const resumeMemberQueue = async () => {
    if (!member.sessionId || !canResumeMemberQueue || queueBusy) return
    setQueueBusy(true)
    setError('')
    try {
      await api(`tasks/${encodeURIComponent(member.sessionId)}/queue/resume`, {
        method: 'POST',
        body: {
          orderRevision: queue[0]?.orderRevision ?? 0,
          items: resumableQueue.map(item => ({ id: item.id, contentRevision: item.contentRevision ?? 0 })),
          mode: 'arm',
          ...(memberRun.running && memberRun.runId ? { runId: memberRun.runId } : {}),
        },
      })
      await readMemberDetail()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setQueueBusy(false)
    }
  }

  const clearDroppedMemberQueue = async () => {
    if (!member.sessionId || !droppedInQueue.length || queueBusy) return
    setQueueBusy(true)
    setError('')
    try {
      await api(`tasks/${encodeURIComponent(member.sessionId)}/queue/clear`, {
        method: 'POST',
        body: {
          scope: 'dropped',
          orderRevision: queue[0]?.orderRevision ?? 0,
          ids: droppedInQueue.map(item => item.id),
        },
      })
      await readMemberDetail()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setQueueBusy(false)
    }
  }

  const sendHeadMemberQueue = async (item: PromptQueueItem) => {
    if (!member.sessionId || memberRun.running || queueBusy) return
    setQueueBusy(true)
    setError('')
    try {
      await api(`tasks/${encodeURIComponent(member.sessionId)}/queue/${encodeURIComponent(item.id)}/send`, {
        method: 'POST',
        body: { contentRevision: item.contentRevision ?? 0 },
      })
      await readMemberDetail()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setQueueBusy(false)
    }
  }

  return (
    <div className="team-inline-box" role="region" aria-label={`${TEAM_COPY.speakToMember} · ${member.name || member.title}`}>
      <div className="team-inline-head">
        <Icon icon={CornerDownRight} size={12} />
        <span className="team-inline-title">{member.name || member.title}</span>
        <SegmentedControl<TeamMemberDelivery>
          size="xs"
          label={TEAM_COPY.deliveryHow}
          value={effectiveDelivery}
          disabled={sending}
          options={[
            { value: 'queue', label: TEAM_COPY.deliveryQueue },
            ...(canSteer ? [{ value: 'steer' as const, label: TEAM_COPY.deliverySteer }] : []),
            { value: 'interrupt', label: TEAM_COPY.deliveryInterrupt },
          ]}
          onValueChange={setDelivery}
        />
      </div>
      {queue.length > 0 && (
        <div className="team-member-queue">
          <div className="team-member-queue-head">
            <span className="team-member-queue-label">{hasAbnormalQueue ? TEAM_COPY.queuedPausedHeading : TEAM_COPY.queuedHeading}</span>
            {droppedInQueue.length > 0 ? (
              <Button size="xs" variant="outline" disabled={queueBusy} onClick={() => void clearDroppedMemberQueue()}>
                {TEAM_COPY.removeDroppedQueued}
              </Button>
            ) : (
              canResumeMemberQueue && (
                <Button size="xs" variant="outline" disabled={queueBusy} onClick={() => void resumeMemberQueue()}>
                  {TEAM_COPY.resumeQueued}
                </Button>
              )
            )}
          </div>
          <ul className="team-member-queue-list">
            {queue.map((item, index) => {
              const canEditRow = item.state !== 'dropped' && !item.delivery
              const canRetryRow = !memberRun.running && index === 0 && item.delivery === 'uncertain'
              const canSendHeadRow = !memberRun.running && index === 0 && !hasAbnormalQueue && allFreeOfDelivery && item.state === 'waiting'
              return (
                <li key={item.id} className="team-member-queue-item">
                  {editingQueue?.id === item.id ? (
                    <div className="team-member-queue-edit">
                      <input
                        className="team-again-input"
                        value={editingQueue.text}
                        aria-label={TEAM_COPY.editQueued}
                        onChange={event => setEditingQueue({ id: item.id, text: event.target.value })}
                      />
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={queueBusy || !editingQueue.text.trim()}
                        onClick={() => void saveQueuedEdit()}>
                        {TEAM_COPY.saveQueued}
                      </Button>
                      <Button size="xs" variant="ghost" disabled={queueBusy} onClick={() => setEditingQueue(undefined)}>
                        {TEAM_COPY.cancelEdit}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <span className="team-member-queue-text">{item.text}</span>
                      <span className="team-member-queue-actions">
                        {(canSendHeadRow || canRetryRow) && (
                          <Button size="xs" variant="ghost" disabled={queueBusy} onClick={() => void sendHeadMemberQueue(item)}>
                            {canRetryRow ? TEAM_COPY.retryQueued : TEAM_COPY.sendQueuedNow}
                          </Button>
                        )}
                        {canEditRow && (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={queueBusy}
                            onClick={() => setEditingQueue({ id: item.id, text: item.text })}>
                            {TEAM_COPY.editQueued}
                          </Button>
                        )}
                        <Button size="xs" variant="ghost" disabled={queueBusy} onClick={() => void withdrawQueued(item.id)}>
                          {TEAM_COPY.withdrawQueued}
                        </Button>
                      </span>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <div className="team-prompt-box team-inline-editor">
        <PromptEditor
          inputRef={inputRef}
          value={text}
          onChange={value => setText(value)}
          catalogue={{}}
          attributes={{ label: `${TEAM_COPY.speakToMember} · ${member.name || member.title}` }}
          placeholder={TEAM_COPY.speakPlaceholder}
          disabled={sending}
          onKeyDown={event => {
            if (event.isComposing || event.keyCode === 229) return false
            if (event.key === 'Escape') {
              event.preventDefault()
              onClose()
              return true
            }
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void send()
              return true
            }
            return false
          }}
        />
      </div>
      {(over || error) && (
        <p className="team-again-error" role="alert">
          {over ? TEAM_COPY.tooLong : error}
        </p>
      )}
      <div className="team-inline-foot">
        <Button size="xs" variant="ghost" disabled={sending} onClick={onClose}>
          {TEAM_COPY.cancelEdit}
        </Button>
        <Button size="xs" variant="primary" disabled={!ready} loading={sending} onClick={() => void send()}>
          {TEAM_COPY.sendAgain}
        </Button>
      </div>
    </div>
  )
}

/** Inline `加成员` composer box (`POST /teams/:id/members`), sharing `TeamMemberList`. */
export function AddMembersBox({
  team,
  catalog,
  page,
  onClose,
}: {
  team: TeamSummary
  catalog: HostCatalog
  page: TeamPage
  onClose: () => void
}) {
  const api = useApi()
  const ready = useMemo(() => autoPickHarnesses(catalog), [catalog])
  const deviceId = page.deviceId ?? ''
  const remembered = useMemo(() => (deviceId ? readChoice(api, deviceId) : null), [api, deviceId])
  const maxRows = Math.max(1, TEAM_LIMITS.members - team.members.length)
  const [rows, setRows] = useState(() => [makeTeamRow(nextHarness(team.members, ready, page.leadHarnessId))])
  const [error, setError] = useState('')
  const { sending, add } = useTeamAddMembers(team.id, page.refresh)

  const place = { projectId: page.leadWorkspaceId, access: page.access }
  // A member added may wait for one the team has: picked in its 「等…」, sent by ID.
  const existing = team.members.map(member => ({ id: member.itemId, label: member.name || member.title }))
  const tasks =
    page.access
    && tasksOf(
      rows,
      row => {
        const base = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
        return memberStart(catalog, base && withPick(catalog, base, row.pick))
      },
      existing.map(member => member.id),
    )

  const submit = async () => {
    if (!tasks || sending) return
    setError('')
    const reason = await add(tasks)
    if (reason) setError(reason)
    else onClose()
  }

  if (!page.access) return null
  return (
    <div className="team-inline-box" role="region" aria-label={TEAM_COPY.addMember}>
      <div className="team-inline-head">
        <span className="team-inline-title">{TEAM_COPY.addMember}</span>
      </div>
      <TeamMemberList
        rows={rows}
        onRows={setRows}
        catalog={catalog}
        deviceId={deviceId}
        projectId={page.leadWorkspaceId}
        leadHarnessId={page.leadHarnessId}
        access={page.access}
        maxRows={maxRows}
        locked={sending}
        refresh={page.refresh}
        onManageModels={page.manageProviders}
        computer={page.computer}
        completion={
          deviceId
            ? {
                sessionId: team.leadSessionId,
                workspaceId: page.leadWorkspaceId,
                dataScope: page.dataScope,
                deviceId,
              }
            : undefined
        }
        onSubmitKey={() => void submit()}
        existing={existing}
      />
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      <div className="team-inline-foot">
        <Button size="xs" variant="ghost" disabled={sending} onClick={onClose}>
          {TEAM_COPY.cancelEdit}
        </Button>
        <Button size="xs" variant="primary" disabled={!tasks} loading={sending} onClick={() => void submit()}>
          {TEAM_COPY.start}
        </Button>
      </div>
    </div>
  )
}

export { useTeamMemberOp }

export function useAgain(team: TeamSummary, page: TeamPage | undefined) {
  const rounds = useContext(RoundPageContext)
  const [open, setOpen] = useState<string>()
  const free = page && takesWork(team, page, rounds) ? memberChoices(team, rounds.tasks).filter(choice => !choice.disabled) : []
  return {
    open,
    setOpen,
    offers: (member: TeamMember) => open !== member.itemId && free.some(choice => choice.itemId === member.itemId),
  }
}

/** `inline` when it shares the row's action strip with other buttons, so it does not take the strip's own place. */
export function AgainButton({ member, onOpen, inline }: { member: TeamMember; onOpen: () => void; inline?: boolean }): ReactNode {
  return (
    <Button
      size="xs"
      variant="ghost"
      className={inline ? undefined : 'team-again-button'}
      aria-label={TEAM_COPY.againTo(member.name || member.title)}
      onClick={onOpen}>
      <Icon icon={CornerDownRight} size={12} />
      <span className="team-again-word">{TEAM_COPY.again}</span>
    </Button>
  )
}

export function AgainLine({
  team,
  member,
  page,
  onClose,
  initial,
}: {
  team: TeamSummary
  member: TeamMember
  page: TeamPage
  onClose: () => void
  /** Words to start from, which the person can still edit before sending. */
  initial?: string | undefined
}): ReactNode {
  return (
    <AgainInput key={`${member.itemId}:${initial ?? ''}`} team={team} member={member} page={page} onClose={onClose} initial={initial} />
  )
}

function AgainInput({
  team,
  member,
  page,
  onClose,
  initial,
}: {
  team: TeamSummary
  member: TeamMember
  page: TeamPage
  onClose: () => void
  initial?: string | undefined
}) {
  const [text, setText] = useState(initial ?? '')
  const { status, send } = useTeamRound(team.id, page.refresh)
  const sending = status.state === 'sending'
  const prompt = text.trim()
  const ready = prompt.length > 0 && prompt.length <= TEAM_LIMITS.promptChars && !sending
  const go = async () => {
    if (!ready) return
    if (await send([{ itemId: member.itemId, prompt }], text)) onClose()
  }
  const keydown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      void go()
    }
  }
  const failed = status.state === 'failed' && status.key === text ? status.reason : undefined
  return (
    <div className="team-again" data-busy={sending ? '' : undefined}>
      <div className="team-again-field">
        <span className="team-again-to">
          <Icon icon={CornerDownRight} size={12} />
          <span className="team-again-title">{member.name || member.title}</span>
        </span>
        <input
          autoFocus
          className="team-again-input"
          aria-label={TEAM_COPY.againTo(member.name || member.title)}
          aria-invalid={failed ? true : undefined}
          placeholder={TEAM_COPY.againPlaceholder}
          value={text}
          maxLength={TEAM_LIMITS.promptChars}
          readOnly={sending}
          onChange={event => setText(event.target.value)}
          onKeyDown={keydown}
        />
        <IconButton
          size="xs"
          label={TEAM_COPY.sendAgain}
          icon={SendGlyph}
          shortcut="Enter"
          busy={sending}
          disabled={!ready}
          onClick={() => {
            void go()
          }}
        />
      </div>
      {failed && (
        <p className="team-again-error" role="alert">
          {failed}
        </p>
      )}
    </div>
  )
}
