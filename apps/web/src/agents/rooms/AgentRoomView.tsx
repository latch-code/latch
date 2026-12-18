import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ArrowRightLeft, AtSign, CornerUpLeft, FileText, GitBranch, Hash, Pause, Play, RotateCcw, Square } from 'lucide-react'
import type {
  AgentRoomDetail,
  AgentRoomFileRef,
  AgentRoomMessage,
  ComputerSummary,
  CustomAgentSummary,
  DeviceScope,
  FileContext,
  HarnessInfo,
  TaskSummary,
} from '@latch-code/protocol'
import {
  Button,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CloseGlyph,
  ConfirmDialog,
  CopyButton,
  FolderGlyph,
  ICON_STROKE,
  Icon,
  IconButton,
  InlineNotice,
  MoreGlyph,
  Popover,
  SendGlyph,
  Skeleton,
  Spinner,
  Swap,
  Tooltip,
  TrashGlyph,
  useLayerClose,
} from '@latch-code/ui'
import { PromptEditor, type PromptInput } from '../../composer/PromptEditor.tsx'
import type { PromptCatalogue } from '../../composer/prompt-tokens.ts'
import { errorMessage, newRequestId } from '../../core/api.ts'
import { useRoomOpenedMark } from '../../core/attend.ts'
import { useComputers } from '../../core/computers.ts'
import { shellComputers } from '../../core/shell.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { mentionMarker } from '../../fileMentions.ts'
import { useHeightTransition } from '../../hooks/useHeightTransition.ts'
import { useMentionFileSearch } from '../../hooks/useMentionFileSearch.ts'
import { observeSize } from '../../hooks/sharedResize.ts'
import { WorkbenchDecision } from '../../shell/WorkbenchDecision.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { findAgent } from '../model.ts'
import { AgentRoomDrawer } from './AgentRoomDrawer.tsx'
import { RoomAgentText, RoomPersonText, RoomSystemText } from './RoomMessageText.tsx'
import { RoomDeliveryCard, RoomDispatchCard, RoomRemoteBadge } from './RoomRichCards.tsx'
import {
  activeRoomMemberMode,
  activeSpeakersOf,
  computerBadgeOf,
  controlAgentRoom,
  defaultRoomResponder,
  deleteAgentRoom,
  detectMentionTrigger,
  extractReferencedSessionIds,
  filterMentionAgents,
  filterMentionSessions,
  groupRoomTimeline,
  handoffAgentRoomMember,
  insertMentionToken,
  patchAgentRoom,
  postAgentRoomMessage,
  RELAY_LIMIT_STEPS,
  ROOM_COPY,
  roomAgentsOf,
  roomHarnessLabel,
  roomMemberPermissionOptions,
  takeRoomSessionRef,
  useAgentRoomDetail,
  useRemoteRoomRefresh,
  type MentionTrigger,
  type RoomComputerBadge,
} from './roomsModel.ts'

function shortClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** Popover content for managing members, per-member engine overrides, and permission tiers from the compact avatar stack. */
function MembersPopoverBody({
  detail,
  agents,
  memberIds,
  readyHarnesses,
  catalog,
  computers,
  scopes,
  canWrite,
  onToggle,
  onHandoff,
  onSetMode,
  onInspectSide,
  onOpenRemote,
}: {
  detail: AgentRoomDetail
  agents: readonly CustomAgentSummary[]
  memberIds: ReadonlySet<string>
  readyHarnesses: readonly HarnessInfo[]
  catalog: ShellState['catalog']
  computers: readonly ComputerSummary[] | undefined
  scopes: ReadonlySet<DeviceScope>
  canWrite: boolean
  onToggle: (agentId: string, inRoom: boolean) => void
  onHandoff: (agentId: string, harnessId: string) => void
  onSetMode: (agentId: string, harnessId: string, mode: string) => void
  onInspectSide: (sessionId: string) => void
  onOpenRemote?: (hostId: string, remoteAgentId: string, ownerId: string) => void
}) {
  const close = useLayerClose()
  const [expanded, setExpanded] = useState<{ agentId: string; tab: 'engine' | 'mode' } | null>(null)
  const memberById = useMemo(() => new Map(detail.members.map(m => [m.agentId, m])), [detail.members])
  const harnessById = useMemo(() => new Map((catalog?.harnesses ?? []).map(h => [h.id, h])), [catalog?.harnesses])

  return (
    <div className="agent-room-pop-list">
      {agents.map(agent => {
        const member = memberById.get(agent.id)
        const inRoom = Boolean(member)
        const onlyMember = inRoom && memberIds.size <= 1
        const remote = agent.workComputer
        const remoteBadge = remote ? computerBadgeOf(remote.hostId, computers) : undefined
        const currentHarness = member?.harnessOverride ?? agent.harnessId
        const harnessInfo = !remote ? harnessById.get(currentHarness) : undefined
        const activeMode = inRoom && !remote ? activeRoomMemberMode(member, agent, harnessInfo) : undefined
        const modeOptions = inRoom && canWrite && !remote ? roomMemberPermissionOptions(harnessInfo, scopes) : []
        const isSwitchingEngine = expanded?.agentId === agent.id && expanded.tab === 'engine'
        const isSwitchingMode = expanded?.agentId === agent.id && expanded.tab === 'mode'
        const subLabel = remote
          ? (remoteBadge?.label ?? ROOM_COPY.remoteComputer)
          : [roomHarnessLabel(catalog, currentHarness), activeMode?.label].filter(Boolean).join(' · ')
        return (
          <div key={agent.id} className="agent-room-member-pop-row">
            <button
              type="button"
              className="agent-room-pop-item"
              disabled={!canWrite || onlyMember}
              aria-pressed={inRoom}
              onClick={() => {
                onToggle(agent.id, inRoom)
                if (!inRoom) close()
              }}>
              <AgentAvatar avatar={agent.avatar} size={22} />
              <span className="agent-room-pop-item-main">
                <VisibleText text={agent.name} />
                {remoteBadge ? <RoomRemoteBadge badge={remoteBadge} /> : <span className="agent-room-pop-item-sub">{subLabel}</span>}
              </span>
              {inRoom && <span className="agent-room-pop-tag">{ROOM_COPY.inRoom}</span>}
            </button>

            {inRoom && remote && onOpenRemote && remoteBadge?.paired && (
              <div className="agent-room-member-pop-tools">
                <button
                  type="button"
                  className="agent-room-subtle-link"
                  onClick={() => {
                    close()
                    onOpenRemote(remote.hostId, remote.agentId, agent.id)
                  }}>
                  {ROOM_COPY.openRemoteComputer}
                </button>
              </div>
            )}

            {inRoom && !remote && (member?.sessionId || (canWrite && (readyHarnesses.length > 1 || modeOptions.length > 1))) && (
              <div className="agent-room-member-pop-tools">
                {member?.sessionId && (
                  <button
                    type="button"
                    className="agent-room-subtle-link"
                    onClick={() => {
                      close()
                      onInspectSide(member.sessionId!)
                    }}>
                    {ROOM_COPY.viewProcess}
                  </button>
                )}
                {canWrite && modeOptions.length > 1 && (
                  <button
                    type="button"
                    className="agent-room-subtle-link"
                    onClick={() => setExpanded(isSwitchingMode ? null : { agentId: agent.id, tab: 'mode' })}>
                    {ROOM_COPY.switchPermission}
                  </button>
                )}
                {canWrite && readyHarnesses.length > 1 && (
                  <button
                    type="button"
                    className="agent-room-subtle-link"
                    onClick={() => setExpanded(isSwitchingEngine ? null : { agentId: agent.id, tab: 'engine' })}>
                    {ROOM_COPY.switchHarness}
                  </button>
                )}
              </div>
            )}

            {inRoom && isSwitchingMode && (
              <div className="agent-room-engine-choices">
                {modeOptions.map(opt => {
                  const isCurrent = activeMode?.value === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className="agent-room-engine-choice"
                      title={opt.description}
                      disabled={isCurrent || !opt.allowed}
                      onClick={() => {
                        close()
                        onSetMode(agent.id, currentHarness, opt.value)
                      }}>
                      <VisibleText text={opt.label} />
                      {isCurrent && <span>{ROOM_COPY.currentEngine}</span>}
                    </button>
                  )
                })}
              </div>
            )}

            {inRoom && isSwitchingEngine && (
              <div className="agent-room-engine-choices">
                {readyHarnesses.map(h => (
                  <button
                    key={h.id}
                    type="button"
                    className="agent-room-engine-choice"
                    disabled={h.id === currentHarness}
                    onClick={() => {
                      close()
                      onHandoff(agent.id, h.id)
                    }}>
                    <VisibleText text={h.capabilities.display.label} />
                    {h.id === currentHarness && <span>{ROOM_COPY.currentEngine}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Popover content for quiet room settings (`···`): project, auto-reply limit, pause/resume, delete. */
function RoomSettingsPopoverBody({
  detail,
  workspaces,
  canWrite,
  onSwitchProject,
  onChangeLimit,
  onTogglePause,
  onRequestDelete,
}: {
  detail: AgentRoomDetail
  workspaces: ReadonlyArray<{ id: string; name: string }>
  canWrite: boolean
  onSwitchProject: (workspaceId: string | null) => void
  onChangeLimit: (limit: number) => void
  onTogglePause: () => void
  onRequestDelete: () => void
}) {
  const close = useLayerClose()
  const room = detail.room
  return (
    <div className="agent-room-settings-pop">
      <div className="agent-room-settings-section">
        <span className="agent-room-settings-label">{ROOM_COPY.project}</span>
        <div className="agent-room-pop-list">
          <button
            type="button"
            className="agent-room-pop-item"
            disabled={!canWrite}
            aria-current={!room.workspaceId ? 'true' : undefined}
            onClick={() => {
              close()
              onSwitchProject(null)
            }}>
            <span>{ROOM_COPY.noProject}</span>
          </button>
          {workspaces.map(ws => (
            <button
              key={ws.id}
              type="button"
              className="agent-room-pop-item"
              disabled={!canWrite}
              aria-current={room.workspaceId === ws.id ? 'true' : undefined}
              onClick={() => {
                close()
                onSwitchProject(ws.id)
              }}>
              <Icon icon={FolderGlyph} size={14} />
              <VisibleText text={ws.name} />
            </button>
          ))}
        </div>
      </div>

      <div className="agent-room-settings-section">
        <span className="agent-room-settings-label">{ROOM_COPY.relayLimit}</span>
        <div className="agent-room-limit-pills" role="radiogroup" aria-label={ROOM_COPY.relayLimit}>
          {RELAY_LIMIT_STEPS.map(step => (
            <button
              key={step}
              type="button"
              role="radio"
              aria-checked={room.relayLimit === step}
              disabled={!canWrite}
              className="agent-room-limit-pill"
              onClick={() => onChangeLimit(step)}>
              {ROOM_COPY.relayTurns(step)}
            </button>
          ))}
        </div>
      </div>

      <div className="agent-room-settings-actions">
        <button
          type="button"
          className="agent-room-pop-item"
          disabled={!canWrite}
          onClick={() => {
            close()
            onTogglePause()
          }}>
          <Icon icon={room.autoRelay ? Pause : Play} size={14} />
          <span>{room.autoRelay ? ROOM_COPY.pause : ROOM_COPY.resume}</span>
        </button>
        <button
          type="button"
          className="agent-room-pop-item agent-room-pop-danger"
          disabled={!canWrite}
          onClick={() => {
            close()
            onRequestDelete()
          }}>
          <Icon icon={TrashGlyph} size={14} />
          <span>{ROOM_COPY.deleteRoom}</span>
        </button>
      </div>
    </div>
  )
}

/** Popover content for switching a member's engine directly from one of their messages. */
function HandoffPickerBody({
  agentName,
  currentHarnessId,
  harnesses,
  onPick,
}: {
  agentName: string
  currentHarnessId: string
  harnesses: readonly HarnessInfo[]
  onPick: (harnessId: string) => void
}) {
  const close = useLayerClose()
  return (
    <div className="agent-room-pop-list">
      <div className="agent-room-pop-head">
        <strong>{ROOM_COPY.handoffTitle(agentName)}</strong>
        <p>{ROOM_COPY.handoffNote}</p>
      </div>
      {harnesses.map(h => (
        <button
          key={h.id}
          type="button"
          className="agent-room-pop-item"
          aria-current={h.id === currentHarnessId ? 'true' : undefined}
          disabled={h.id === currentHarnessId}
          onClick={() => {
            close()
            onPick(h.id)
          }}>
          <span className="agent-room-pop-item-main">
            <VisibleText text={h.capabilities.display.label} />
          </span>
          {h.id === currentHarnessId && <span className="agent-room-pop-tag">{ROOM_COPY.currentEngine}</span>}
        </button>
      ))}
    </div>
  )
}

interface QuotedPreview {
  speaker: string
  text: string
  hue?: string
}

interface MessageRowProps {
  message: AgentRoomMessage
  avatar: CustomAgentSummary['avatar'] | 'unknown'
  agents: readonly CustomAgentSummary[]
  replyPreview: QuotedPreview | undefined
  engineOverriddenLabel: string | undefined
  remoteBadge: RoomComputerBadge | undefined
  sideTask: TaskSummary | undefined
  referencedSessions: readonly { task: TaskSummary; projectName?: string }[] | undefined
  isLatestAgent: boolean
  coarse: boolean
  readyHarnesses: readonly HarnessInfo[]
  canWrite: boolean
  onInspectSide: (sessionId: string) => void
  onOpenDiff: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
  onHandoff: (agentId: string, harnessId: string) => void
  onMentionClick: (agentName: string) => void
  onReply: (message: AgentRoomMessage) => void
  onRetry: (message: AgentRoomMessage) => void
  onStopMember: (agentId: string) => void
}

function sessionToneOf(task: TaskSummary): { tone: 'waiting' | 'running' | 'failed' | 'idle'; label: string } {
  if (task.status === 'waiting-approval' || (task.pendingQuestions ?? 0) > 0) {
    return { tone: 'waiting', label: ROOM_COPY.sessionStatusWaiting }
  }
  if (task.status === 'running') return { tone: 'running', label: ROOM_COPY.sessionStatusRunning }
  if (task.status === 'failed') return { tone: 'failed', label: ROOM_COPY.sessionStatusFailed }
  return { tone: 'idle', label: ROOM_COPY.sessionStatusIdle }
}

/** Live interactive Code Session reference cards attached under room messages for 1-click Diff inspection or session jump. */
function RoomSessionRefCards({
  sessions,
  align = 'start',
  onOpenDiff,
  onOpenSession,
}: {
  sessions: readonly { task: TaskSummary; projectName?: string }[]
  align?: 'start' | 'end'
  onOpenDiff: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
}) {
  if (!sessions.length) return null
  return (
    <div className="agent-room-session-cards" data-align={align}>
      {sessions.map(({ task, projectName }) => {
        const status = sessionToneOf(task)
        return (
          <div key={task.id} className="agent-room-session-card" data-tone={status.tone}>
            <div className="agent-room-session-card-main">
              <span className="agent-room-session-dot" data-tone={status.tone} aria-hidden="true" />
              <span className="agent-room-session-title">
                <VisibleText text={task.title || task.id} />
              </span>
              <span className="agent-room-session-state" data-tone={status.tone}>
                {status.label}
              </span>
            </div>
            <div className="agent-room-session-card-foot">
              <span className="agent-room-session-meta">
                {projectName && (
                  <span>
                    <VisibleText text={projectName} />
                  </span>
                )}
                {task.worktree?.branch && <span className="agent-room-session-branch">{task.worktree.branch}</span>}
              </span>
              <span className="agent-room-session-actions">
                <button type="button" className="agent-room-delivery-btn" onClick={() => onOpenDiff(task.id)}>
                  {ROOM_COPY.viewDiff}
                </button>
                <button type="button" className="agent-room-delivery-btn" onClick={() => onOpenSession(task.id)}>
                  <span>{ROOM_COPY.openSession}</span>
                  <Icon icon={ChevronRightGlyph} size={12} />
                </button>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Same height threshold as Code session's UserMessage: taller bubbles clamp behind a fade with 「显示全部」. */
const BUBBLE_CLAMP = 176

const RoomPersonMessage = memo(function RoomPersonMessage({
  message,
  agents,
  replyPreview,
  referencedSessions,
  canWrite,
  coarse,
  onMentionClick,
  onReply,
  onOpenDiff,
  onOpenSession,
}: {
  message: AgentRoomMessage
  agents: readonly CustomAgentSummary[]
  replyPreview: QuotedPreview | undefined
  referencedSessions: readonly { task: TaskSummary; projectName?: string }[] | undefined
  canWrite: boolean
  coarse: boolean
  onMentionClick: (agentName: string) => void
  onReply: (message: AgentRoomMessage) => void
  onOpenDiff: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
}) {
  const bubbleRef = useRef<HTMLDivElement>(null)
  const prepareBubble = useHeightTransition(bubbleRef)
  const [shown, setShown] = useState(false)
  const [tall, setTall] = useState(false)
  const [whole, setWhole] = useState(false)
  const sessionLabels = useMemo(
    () => (referencedSessions?.length ? new Map(referencedSessions.map(s => [s.task.id, s.task.title ?? s.task.id])) : undefined),
    [referencedSessions],
  )
  const alwaysFits = message.text.length <= 24 && !message.text.includes('\n') && !replyPreview
  useLayoutEffect(() => {
    const element = bubbleRef.current
    if (!element || alwaysFits) return
    setTall(element.scrollHeight > BUBBLE_CLAMP + 1)
    return observeSize(element, entry => {
      if (entry.contentRect.height > 0) setTall(entry.contentRect.height >= BUBBLE_CLAMP && element.scrollHeight > BUBBLE_CLAMP + 1)
    })
  }, [alwaysFits, message.text, replyPreview])
  return (
    <article
      className="message message-user agent-room-msg agent-room-msg-person"
      data-status={message.status}
      data-shown={shown ? '' : undefined}
      onClick={
        coarse
          ? event => {
              if (!(event.target instanceof Element && event.target.closest('button, a, time, [role="button"]'))) setShown(!shown)
            }
          : undefined
      }>
      <div className="user-bubble agent-room-person-bubble" data-clamped={!alwaysFits && tall && !whole ? '' : undefined}>
        <div className="user-bubble-text" ref={bubbleRef}>
          {replyPreview && (
            <div className="agent-room-quote-inline" data-hue={replyPreview.hue}>
              <span className="agent-room-quote-speaker">
                <VisibleText text={replyPreview.speaker} />
              </span>
              <span className="agent-room-quote-excerpt">
                <VisibleText text={replyPreview.text} />
              </span>
            </div>
          )}
          <RoomPersonText
            text={message.text}
            agents={agents}
            fileRefs={message.fileRefs}
            sessionLabels={sessionLabels}
            onMentionClick={canWrite ? onMentionClick : undefined}
            onSessionClick={onOpenSession}
          />
        </div>
        {!alwaysFits && tall && (
          <button
            type="button"
            className="user-bubble-more"
            aria-expanded={whole}
            onClick={() => {
              prepareBubble(!whole)
              setWhole(!whole)
            }}>
            {whole ? ROOM_COPY.showLess : ROOM_COPY.showAll}
          </button>
        )}
      </div>
      {referencedSessions && referencedSessions.length > 0 && (
        <RoomSessionRefCards sessions={referencedSessions} align="end" onOpenDiff={onOpenDiff} onOpenSession={onOpenSession} />
      )}
      <div className="message-meta agent-room-person-meta">
        <time dateTime={message.at}>{shortClock(message.at)}</time>
        {message.text && <CopyButton text={message.text} label={ROOM_COPY.copy} size="xs" />}
        {canWrite && message.status !== 'sending' && (
          <IconButton
            icon={CornerUpLeft}
            size="xs"
            label={ROOM_COPY.replyAction}
            tooltip={ROOM_COPY.replyAction}
            onClick={() => onReply(message)}
          />
        )}
      </div>
    </article>
  )
})

const AgentRoomMessageRow = memo(function AgentRoomMessageRow({
  message,
  avatar,
  agents,
  replyPreview,
  engineOverriddenLabel,
  remoteBadge,
  sideTask,
  referencedSessions,
  isLatestAgent,
  coarse,
  readyHarnesses,
  canWrite,
  onInspectSide,
  onOpenDiff,
  onOpenSession,
  onHandoff,
  onMentionClick,
  onReply,
  onRetry,
  onStopMember,
}: MessageRowProps) {
  const sessionLabels = useMemo(
    () => (referencedSessions?.length ? new Map(referencedSessions.map(s => [s.task.id, s.task.title ?? s.task.id])) : undefined),
    [referencedSessions],
  )
  if (message.author.kind === 'system') {
    return (
      <div className="agent-room-sys">
        <span className="agent-room-sys-rule" aria-hidden="true" />
        <RoomSystemText text={message.text} agents={agents} onMentionClick={canWrite ? onMentionClick : undefined} />
        <span className="agent-room-sys-rule" aria-hidden="true" />
      </div>
    )
  }

  if (message.author.kind === 'person') {
    return (
      <RoomPersonMessage
        message={message}
        agents={agents}
        replyPreview={replyPreview}
        referencedSessions={referencedSessions}
        canWrite={canWrite}
        coarse={coarse}
        onMentionClick={onMentionClick}
        onReply={onReply}
        onOpenDiff={onOpenDiff}
        onOpenSession={onOpenSession}
      />
    )
  }

  const author = message.author
  const authorName = author.agentName ?? 'Agent'
  const running = message.status === 'running'
  const failed = message.status === 'failed'
  const retryable = failed || message.status === 'cancelled' || message.status === 'unknown'
  const hue = avatar === 'unknown' ? 'neutral' : avatar.hue
  const hasSteps = (message.toolCount ?? 0) > 0
  const hasSideSession = Boolean(message.sideSessionId && sideTask)
  const quietTrace = !running && !retryable && !hasSteps && !isLatestAgent && !sideTask?.worktree?.branch

  return (
    <article className="agent-room-msg agent-room-msg-agent" data-status={message.status} data-hue={hue}>
      <header className="agent-room-agent-head">
        <AgentAvatar avatar={avatar} size={20} state={running ? 'running' : failed ? 'failed' : 'idle'} />
        <strong className="agent-room-agent-name">
          <VisibleText text={authorName} />
        </strong>
        {remoteBadge && <RoomRemoteBadge badge={remoteBadge} />}
        {engineOverriddenLabel && <span className="agent-room-engine-subtle">{engineOverriddenLabel}</span>}
        <time className="agent-room-time" dateTime={message.at}>
          {shortClock(message.at)}
        </time>
      </header>

      <div className="agent-room-agent-body">
        <div className="agent-room-agent-content">
          {running && !message.text ? (
            <div className="agent-room-running-placeholder">
              <span className="agent-room-pulse-dot" aria-hidden="true" />
              <span>{message.liveActivity ? `${authorName} · ${message.liveActivity}` : ROOM_COPY.speaking(authorName)}</span>
            </div>
          ) : (
            <>
              <RoomAgentText
                text={message.text}
                agents={agents}
                streaming={running}
                sessionLabels={sessionLabels}
                onMentionClick={canWrite ? onMentionClick : undefined}
                onSessionClick={onOpenSession}
              />
              {running && (
                <div className="agent-room-live-status">
                  <span className="agent-room-pulse-dot" aria-hidden="true" />
                  <span>{message.liveActivity ?? ROOM_COPY.speaking(authorName)}</span>
                </div>
              )}
            </>
          )}
        </div>

        {message.delivery && message.delivery.files > 0 && (
          <RoomDeliveryCard
            delivery={message.delivery}
            sessionId={hasSideSession ? message.sideSessionId : undefined}
            durationMs={message.durationMs}
            onOpenDiff={onOpenDiff}
            onOpenSession={onOpenSession}
          />
        )}

        {referencedSessions && referencedSessions.length > 0 && (
          <RoomSessionRefCards sessions={referencedSessions} align="start" onOpenDiff={onOpenDiff} onOpenSession={onOpenSession} />
        )}

        {(hasSideSession || retryable || running || Boolean(message.text)) && (
          <footer className="agent-room-trace-row" data-quiet={quietTrace ? 'true' : undefined}>
            {hasSideSession && (
              <button type="button" className="agent-room-trace-btn" onClick={() => onInspectSide(message.sideSessionId!)}>
                {sideTask?.worktree?.branch && (
                  <span className="agent-room-branch-tag">
                    <Icon icon={GitBranch} size={12} />
                    {sideTask.worktree.branch}
                  </span>
                )}
                <span>{hasSteps ? ROOM_COPY.stepsCount(message.toolCount!) : ROOM_COPY.viewProcess}</span>
                <Icon icon={ChevronRightGlyph} size={12} />
              </button>
            )}

            {running && canWrite && (
              <button type="button" className="agent-room-subtle-link" onClick={() => onStopMember(author.agentId)}>
                <Icon icon={Square} size={12} />
                <span>{ROOM_COPY.stop}</span>
              </button>
            )}

            {retryable && canWrite && (
              <button type="button" className="agent-room-retry-link" onClick={() => onRetry(message)}>
                <Icon icon={RotateCcw} size={12} />
                <span>{ROOM_COPY.retry}</span>
              </button>
            )}

            <span className="agent-room-trace-extras">
              {message.text && !running && <CopyButton text={message.text} label={ROOM_COPY.copy} size="xs" />}
              {canWrite && !running && (
                <button type="button" className="agent-room-subtle-link" onClick={() => onReply(message)}>
                  <Icon icon={CornerUpLeft} size={12} />
                  <span>{ROOM_COPY.replyAction}</span>
                </button>
              )}
              {canWrite && readyHarnesses.length > 1 && (
                <Popover
                  label={ROOM_COPY.switchHarness}
                  size="sm"
                  side="top"
                  align="start"
                  trigger={props => (
                    <button {...props} type="button" className="agent-room-subtle-link">
                      <Icon icon={ArrowRightLeft} size={12} />
                      <span>{ROOM_COPY.switchHarness}</span>
                    </button>
                  )}>
                  <HandoffPickerBody
                    agentName={authorName}
                    currentHarnessId={author.harnessId}
                    harnesses={readyHarnesses}
                    onPick={harnessId => onHandoff(author.agentId, harnessId)}
                  />
                </Popover>
              )}
              {hasSideSession && (
                <button type="button" className="agent-room-subtle-link" onClick={() => onOpenSession(message.sideSessionId!)}>
                  {ROOM_COPY.openSession}
                </button>
              )}
            </span>
          </footer>
        )}
      </div>
    </article>
  )
})

type SuggestEntry =
  | { kind: 'agent'; agent: CustomAgentSummary; inRoom: boolean }
  | { kind: 'file'; ref: AgentRoomFileRef; name: string }
  | { kind: 'session'; task: TaskSummary }

export function AgentRoomView({ shell, roomId, onBack }: { shell: ShellState; roomId: string; onBack: () => void }) {
  const { snapshot, catalog, phone, connection } = shell
  const connected = connection === 'connected'
  const canWrite = shell.access.scopes.has('run') && connected
  const { detail, loading, loadingOlder, error, setDetail, reload, loadOlder } = useAgentRoomDetail(snapshot, roomId, connected)
  const snapshotRoom = useMemo(() => snapshot.agentRooms?.find(r => r.id === roomId), [snapshot.agentRooms, roomId])
  useRoomOpenedMark(
    snapshotRoom ?? detail?.room,
    !loading && !error && detail?.room.id === roomId && !shell.settings && (shell.access.legacy || shell.access.scopes.has('view')),
    connected,
  )

  const [drawerSessionId, setDrawerSessionId] = useState<string | undefined>(undefined)
  const [drawerTab, setDrawerTab] = useState<'structured' | 'changes' | 'logs'>('structured')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const computersView = useComputers()
  const computersBridge = shellComputers()

  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [draft, setDraft] = useState('')
  const [sessionRefs, setSessionRefs] = useState<Array<{ id: string; title: string }>>([])
  const [fileRefs, setFileRefs] = useState<AgentRoomFileRef[]>([])
  const [replyTarget, setReplyTarget] = useState<AgentRoomMessage | null>(null)
  const [sending, setSending] = useState(false)
  const [optimisticMsg, setOptimisticMsg] = useState<AgentRoomMessage | null>(null)
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<PromptInput | null>(null)

  const allRoomAgents = useMemo(() => roomAgentsOf(snapshot), [snapshot])
  const workspaces = useMemo(() => (catalog?.workspaces ?? []).filter(w => w.id !== 'default'), [catalog?.workspaces])
  const workspaceNameById = useMemo(() => new Map((catalog?.workspaces ?? []).map(w => [w.id, w.name])), [catalog?.workspaces])
  const readyHarnesses = useMemo(() => (catalog?.harnesses ?? []).filter(h => h.status === 'ready'), [catalog?.harnesses])
  const taskById = useMemo(() => new Map(snapshot.tasks.map(t => [t.id, t])), [snapshot.tasks])

  // Consume any Code session handed into this room from a Code session's header menu.
  useEffect(() => {
    const incoming = takeRoomSessionRef(roomId)
    if (!incoming) return
    const label = (incoming.title || incoming.id).replace(/\s+/gu, '-').slice(0, 24)
    setSessionRefs(prev => (prev.some(item => item.id === incoming.id) ? prev : [...prev, { id: incoming.id, title: label }]))
    setDraft(prev => {
      const token = `@#${label} `
      return prev.includes(token) ? prev : `${token}${prev}`
    })
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [roomId])

  useRemoteRoomRefresh(detail, computersView?.computers, computersBridge, () => {
    void shell.refresh()
  })

  /** Catalogue passed to PromptEditor so `@Agent` and `@#session` tokens draw as atomic highlight blocks as you type. */
  const composerCatalogue = useMemo<PromptCatalogue>(
    () => ({
      members: [
        ...allRoomAgents.map(agent => ({
          token: `@${agent.name}`,
          name: agent.name,
          title: agent.description || agent.name,
          media: <AgentAvatar avatar={agent.avatar} size={18} bare />,
        })),
        ...sessionRefs.map(ref => ({
          token: `@#${ref.title}`,
          name: ref.title,
          title: ref.title,
          media: <Icon icon={Hash} size={14} />,
        })),
      ],
    }),
    [allRoomAgents, sessionRefs],
  )

  const room = detail?.room
  const memberIds = useMemo(() => new Set((detail?.members ?? []).map(m => m.agentId)), [detail?.members])
  const projectName = useMemo(
    () => (room?.workspaceId ? workspaces.find(w => w.id === room.workspaceId)?.name : undefined),
    [room?.workspaceId, workspaces],
  )

  const defaultResponder = useMemo(() => defaultRoomResponder(detail, allRoomAgents), [detail, allRoomAgents])
  const fileSearchHarnessId = useMemo(
    () =>
      (defaultResponder && !defaultResponder.workComputer ? defaultResponder.harnessId : undefined) ?? readyHarnesses[0]?.id ?? 'standard',
    [defaultResponder, readyHarnesses],
  )
  const fileSearchContext = useMemo<FileContext | undefined>(
    () =>
      room?.workspaceId && mentionTrigger?.kind === 'agent'
        ? { kind: 'workspace', workspaceId: room.workspaceId, harnessId: fileSearchHarnessId }
        : undefined,
    [room?.workspaceId, mentionTrigger?.kind, fileSearchHarnessId],
  )
  const fileSearch = useMentionFileSearch(fileSearchContext, mentionTrigger?.kind === 'agent' ? mentionTrigger.query : '')

  useEffect(() => {
    if (!optimisticMsg || !detail) return
    if (detail.messages.some(m => m.requestId === optimisticMsg.requestId)) {
      setOptimisticMsg(null)
    }
  }, [detail, optimisticMsg])

  const lastMessage = detail?.messages.at(-1)
  const scrollStamp = `${roomId}:${detail?.messages.length ?? 0}:${optimisticMsg?.id ?? ''}:${lastMessage?.text.length ?? 0}`
  const prevRoomRef = useRef(roomId)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const switchedRoom = prevRoomRef.current !== roomId
    prevRoomRef.current = roomId
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140
    if (switchedRoom || nearBottom || optimisticMsg) {
      el.scrollTop = el.scrollHeight
    }
  }, [scrollStamp, roomId, optimisticMsg])

  const attentionTasks = useMemo(() => {
    if (!detail) return []
    const sessionIds = new Set<string>()
    for (const m of detail.members) if (m.sessionId) sessionIds.add(m.sessionId)
    for (const s of activeSpeakersOf(detail.room)) sessionIds.add(s.sessionId)
    const approvalSessions = new Set(snapshot.approvals.map(a => a.sessionId))
    const out: TaskSummary[] = []
    for (const sid of sessionIds) {
      const task = taskById.get(sid)
      if (!task) continue
      if (approvalSessions.has(sid) || task.status === 'waiting-approval' || (task.pendingQuestions ?? 0) > 0) {
        out.push(task)
      }
    }
    return out
  }, [detail, snapshot.approvals, taskById])

  const suggestEntries = useMemo<SuggestEntry[]>(() => {
    if (!mentionTrigger) return []
    if (mentionTrigger.kind === 'session') {
      return filterMentionSessions(mentionTrigger.query, snapshot.tasks, room?.workspaceId).map(task => ({ kind: 'session', task }))
    }
    const agentItems: SuggestEntry[] = filterMentionAgents(mentionTrigger.query, allRoomAgents, memberIds).map(item => ({
      kind: 'agent',
      agent: item.agent,
      inRoom: item.inRoom,
    }))
    const fileItems: SuggestEntry[] = room?.workspaceId
      ? fileSearch.files.slice(0, 6).map(f => ({ kind: 'file', ref: { root: f.root, path: f.path }, name: f.name }))
      : []
    return [...agentItems, ...fileItems]
  }, [mentionTrigger, allRoomAgents, memberIds, snapshot.tasks, room?.workspaceId, fileSearch.files])

  const mentionCount = suggestEntries.length

  const handleDraftChange = useCallback((value: string, caret: number | null) => {
    setDraft(value)
    setFileRefs(prev => prev.filter(ref => value.includes(mentionMarker(ref))))
    const trigger = caret !== null ? detectMentionTrigger(value, caret) : null
    setMentionTrigger(trigger)
    setMentionIdx(0)
  }, [])

  const handleCaretChange = useCallback((caret: number | null, value: string) => {
    const trigger = caret !== null ? detectMentionTrigger(value, caret) : null
    setMentionTrigger(trigger)
    setMentionIdx(0)
  }, [])

  const applyDraftEdit = useCallback((nextText: string, nextCaret: number) => {
    setDraft(nextText)
    if (inputRef.current) {
      inputRef.current.edit(nextText, { start: nextCaret, end: nextCaret })
      inputRef.current.focus()
    }
  }, [])

  const pickMention = (index: number) => {
    if (!mentionTrigger) return
    const entry = suggestEntries[index]
    if (!entry) return
    if (entry.kind === 'agent') {
      const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, `@${entry.agent.name}`)
      setMentionTrigger(null)
      applyDraftEdit(next.text, next.caret)
      return
    }
    if (entry.kind === 'file') {
      const marker = mentionMarker(entry.ref)
      const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, marker)
      setMentionTrigger(null)
      setFileRefs(prev => (prev.some(r => r.root === entry.ref.root && r.path === entry.ref.path) ? prev : [...prev, entry.ref]))
      applyDraftEdit(next.text, next.caret)
      return
    }
    const label = (entry.task.title || entry.task.id).replace(/\s+/gu, '-').slice(0, 24)
    const next = insertMentionToken(draft, mentionTrigger.start, mentionTrigger.end, `@#${label}`)
    setMentionTrigger(null)
    setSessionRefs(prev => (prev.some(item => item.id === entry.task.id) ? prev : [...prev, { id: entry.task.id, title: label }]))
    applyDraftEdit(next.text, next.caret)
  }

  const triggerAtButton = () => {
    const el = inputRef.current
    const pos = el ? el.selectionStart : draft.length
    const prefix = pos > 0 && !/\s/u.test(draft[pos - 1]!) ? ' @' : '@'
    const next = `${draft.slice(0, pos)}${prefix}${draft.slice(pos)}`
    const nextCaret = pos + prefix.length
    applyDraftEdit(next, nextCaret)
    setMentionTrigger({ kind: 'agent', query: '', start: nextCaret - 1, end: nextCaret })
    setMentionIdx(0)
  }

  const triggerHashButton = () => {
    const el = inputRef.current
    const pos = el ? el.selectionStart : draft.length
    const prefix = pos > 0 && !/\s/u.test(draft[pos - 1]!) ? ' #' : '#'
    const next = `${draft.slice(0, pos)}${prefix}${draft.slice(pos)}`
    const nextCaret = pos + prefix.length
    applyDraftEdit(next, nextCaret)
    setMentionTrigger({ kind: 'session', query: '', start: nextCaret - 1, end: nextCaret })
    setMentionIdx(0)
  }

  const insertStarterMention = useCallback(
    (agentName: string) => {
      const token = `@${agentName} `
      const current = inputRef.current?.value ?? draft
      const next = current.startsWith(token) ? current : `${token}${current}`
      applyDraftEdit(next, token.length)
    },
    [draft, applyDraftEdit],
  )

  const submitMessage = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!detail || !canWrite || sending) return
    const clean = draft.trim()
    if (!clean) return
    const requestId = newRequestId()
    const refs = sessionRefs.map(r => r.id)
    const activeFiles = fileRefs.filter(ref => clean.includes(mentionMarker(ref)))
    const replyToId = replyTarget?.id
    setSending(true)
    setDraft('')
    setSessionRefs([])
    setFileRefs([])
    setReplyTarget(null)
    setMentionTrigger(null)
    setOptimisticMsg({
      id: `pending_${requestId}`,
      at: new Date().toISOString(),
      author: { kind: 'person', deviceId: snapshot.device.id },
      letter: 'chat',
      text: clean,
      ...(refs.length ? { sessionRefs: refs } : {}),
      ...(activeFiles.length ? { fileRefs: activeFiles } : {}),
      ...(replyToId ? { replyToId } : {}),
      status: 'sending',
      requestId,
    })
    try {
      const result = await postAgentRoomMessage(detail.room.id, {
        requestId,
        text: clean,
        ...(refs.length ? { sessionRefs: refs } : {}),
        ...(activeFiles.length ? { fileRefs: activeFiles } : {}),
        ...(replyToId ? { replyToId } : {}),
      })
      setDetail(result.room)
      setOptimisticMsg(null)
      if (result.remoteDispatches?.length && computersBridge?.dispatchRoomTurns) {
        const dispatchRes = await computersBridge.dispatchRoomTurns(
          detail.room.id,
          result.remoteDispatches.map(entry => entry.messageId),
        )
        if (!dispatchRes.ok && dispatchRes.error !== 'cancelled' && dispatchRes.message) {
          shell.setToast({ text: dispatchRes.message, tone: 'error' })
        }
      }
      void shell.refresh()
    } catch (cause) {
      setOptimisticMsg(null)
      setDraft(clean)
      setFileRefs(activeFiles)
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    } finally {
      setSending(false)
    }
  }

  const onComposerKeyDown = (event: globalThis.KeyboardEvent): boolean => {
    if (event.isComposing || inputRef.current?.composing) return false
    if (mentionTrigger && mentionCount > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setMentionIdx(i => (i + 1) % mentionCount)
        return true
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setMentionIdx(i => (i - 1 + mentionCount) % mentionCount)
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        pickMention(mentionIdx)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMentionTrigger(null)
        return true
      }
    }
    const sendOnEnter = shell.preferences.sendKey === 'mod-enter' ? (event.metaKey || event.ctrlKey) && !event.altKey : !event.shiftKey
    if (event.key === 'Enter' && sendOnEnter) {
      event.preventDefault()
      void submitMessage()
      return true
    }
    return false
  }

  const saveTitle = async () => {
    setEditingTitle(false)
    if (!detail || !canWrite) return
    const next = titleDraft.trim()
    if (!next || next === detail.room.title) return
    try {
      const updated = await patchAgentRoom(detail.room.id, { baseRevision: detail.room.revision, title: next })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const switchProject = async (workspaceId: string | null) => {
    if (!detail || !canWrite) return
    try {
      const updated = await patchAgentRoom(detail.room.id, { baseRevision: detail.room.revision, workspaceId })
      setDetail(updated)
      shell.setToast({ text: ROOM_COPY.projectSwitched, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const updateRelayLimit = async (limit: number) => {
    if (!detail || !canWrite || limit === detail.room.relayLimit) return
    try {
      const updated = await patchAgentRoom(detail.room.id, { baseRevision: detail.room.revision, relayLimit: limit })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const toggleMember = async (agentId: string, inRoom: boolean) => {
    if (!detail || !canWrite) return
    try {
      const updated = await patchAgentRoom(detail.room.id, {
        baseRevision: detail.room.revision,
        ...(inRoom ? { removeMemberId: agentId } : { addMemberId: agentId }),
      })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const runControl = useCallback(
    async (action: 'pause' | 'resume' | 'stop' | 'continue-limit' | 'retry', options?: { agentId?: string; messageId?: string }) => {
      if (!detail || !canWrite) return
      try {
        const updated = await controlAgentRoom(detail.room.id, action, options)
        setDetail(updated)
        void shell.refresh()
      } catch (cause) {
        shell.setToast({ text: errorMessage(cause), tone: 'error' })
      }
    },
    [detail, canWrite, setDetail, shell],
  )

  const handleHandoff = useCallback(
    async (agentId: string, harnessId: string) => {
      if (!detail || !canWrite) return
      try {
        const updated = await handoffAgentRoomMember(detail.room.id, agentId, { harnessId })
        setDetail(updated)
        shell.setToast({ text: ROOM_COPY.handoffDone, tone: 'ok' })
        void shell.refresh()
      } catch (cause) {
        shell.setToast({ text: errorMessage(cause), tone: 'error' })
      }
    },
    [detail, canWrite, setDetail, shell],
  )

  const handleSetMode = useCallback(
    async (agentId: string, harnessId: string, mode: string) => {
      if (!detail || !canWrite) return
      try {
        const updated = await handoffAgentRoomMember(detail.room.id, agentId, { harnessId, mode })
        setDetail(updated)
        shell.setToast({ text: ROOM_COPY.permissionUpdated, tone: 'ok' })
        void shell.refresh()
      } catch (cause) {
        shell.setToast({ text: errorMessage(cause), tone: 'error' })
      }
    },
    [detail, canWrite, setDetail, shell],
  )

  const handleInspectSide = useCallback((sessionId: string) => {
    setDrawerTab('structured')
    setDrawerSessionId(sessionId)
  }, [])

  const handleOpenDiff = useCallback((sessionId: string) => {
    setDrawerTab('changes')
    setDrawerSessionId(sessionId)
  }, [])

  const handleSynthesize = useCallback(
    (names: string[]) => {
      const text = ROOM_COPY.dispatchSynthesizeDraft(names.join('、'))
      applyDraftEdit(text, text.length)
    },
    [applyDraftEdit],
  )

  const handleOpenRemoteAgent = useCallback(
    (hostId: string, remoteAgentId: string, ownerId: string) => {
      void computersBridge?.openWorkAgent?.(hostId, remoteAgentId, ownerId).then(res => {
        if (res && !res.ok && res.message) shell.setToast({ text: res.message, tone: 'error' })
      })
    },
    [computersBridge, shell],
  )

  const handleOpenSession = useCallback(
    (sessionId: string) => {
      shell.choose(sessionId)
    },
    [shell],
  )

  const handleReply = useCallback((message: AgentRoomMessage) => {
    setReplyTarget(message)
    inputRef.current?.focus()
  }, [])

  const handleRetry = useCallback(
    (message: AgentRoomMessage) => {
      if (message.author.kind !== 'agent') return
      void runControl('retry', { agentId: message.author.agentId, messageId: message.id })
    },
    [runControl],
  )

  const handleStopMember = useCallback(
    (agentId: string) => {
      void runControl('stop', { agentId })
    },
    [runControl],
  )

  if (loading) {
    return (
      <div className="agent-room-shell agent-room-loading">
        <Skeleton width="36%" height={20} />
        <Skeleton width="68%" height={48} />
        <Skeleton width="54%" height={48} />
      </div>
    )
  }

  if (error || !detail) {
    return (
      <div className="agent-room-shell agent-room-loading">
        <InlineNotice
          tone="error"
          action={
            <Button size="xs" variant="outline" onClick={reload}>
              {ROOM_COPY.retry}
            </Button>
          }>
          {error ?? ROOM_COPY.loadFailed}
        </InlineNotice>
      </div>
    )
  }

  const currentRoom = detail.room
  const messages = optimisticMsg ? [...detail.messages, optimisticMsg] : detail.messages
  const timelineBlocks = groupRoomTimeline(messages)
  const messageById = new Map(messages.map(m => [m.id, m]))
  const activeSpeakers = activeSpeakersOf(currentRoom)
  const speakingIds = new Set(activeSpeakers.map(s => s.agentId))

  let latestAgentIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.author.kind === 'agent') {
      latestAgentIdx = i
      break
    }
  }
  const drawerOpen = drawerSessionId !== undefined

  const previewOf = (msg: AgentRoomMessage | undefined): QuotedPreview | undefined => {
    if (!msg) return undefined
    if (msg.author.kind === 'person') return { speaker: '你', text: msg.text.slice(0, 120) }
    if (msg.author.kind === 'agent') {
      const info = findAgent(snapshot, msg.author.agentId)
      return { speaker: info?.name ?? msg.author.agentName ?? 'Agent', text: msg.text.slice(0, 120), hue: info?.avatar.hue }
    }
    return undefined
  }
  const replyBanner = previewOf(replyTarget ?? undefined)

  const placeholderText = activeSpeakers.length
    ? ROOM_COPY.composerInterrupt
    : defaultResponder
      ? ROOM_COPY.composerTo(defaultResponder.name)
      : ROOM_COPY.composerPlaceholder

  return (
    <div className="agent-room-shell" data-drawer={drawerOpen ? 'open' : 'closed'}>
      <div className="agent-room-main">
        <header className="agent-room-header">
          <div className="agent-room-header-left">
            {phone && <IconButton label="返回" icon={ChevronLeftGlyph} onClick={onBack} />}
            {editingTitle ? (
              <input
                type="text"
                className="ui-input agent-room-title-input"
                value={titleDraft}
                autoFocus
                onChange={e => setTitleDraft(e.target.value)}
                onBlur={() => void saveTitle()}
                onKeyDown={e => {
                  if (e.key === 'Enter') void saveTitle()
                  if (e.key === 'Escape') setEditingTitle(false)
                }}
              />
            ) : (
              <h1 className="agent-room-title">
                <button
                  type="button"
                  className="agent-room-title-btn"
                  title="点击重命名"
                  onClick={() => {
                    if (!canWrite) return
                    setTitleDraft(currentRoom.title)
                    setEditingTitle(true)
                  }}>
                  <VisibleText text={currentRoom.title} />
                </button>
              </h1>
            )}

            {projectName && (
              <span className="agent-room-project-crumb">
                <Icon icon={FolderGlyph} size={12} />
                <VisibleText text={projectName} />
              </span>
            )}
          </div>

          <div className="agent-room-header-right">
            {!currentRoom.autoRelay && currentRoom.pausedReason !== 'relay-limit' && (
              <button type="button" className="agent-room-paused-pill" disabled={!canWrite} onClick={() => void runControl('resume')}>
                <Icon icon={Play} size={12} />
                <span>{ROOM_COPY.pausedTag}</span>
              </button>
            )}

            <Popover
              label={ROOM_COPY.addMember}
              size="sm"
              side="bottom"
              align="end"
              trigger={props => (
                <button
                  {...props}
                  type="button"
                  className="agent-room-avatar-stack"
                  aria-label={ROOM_COPY.memberCount(detail.members.length)}>
                  <span className="agent-room-avatar-overlap">
                    {detail.members.slice(0, 4).map(member => {
                      const info = findAgent(snapshot, member.agentId)
                      return (
                        <AgentAvatar
                          key={member.agentId}
                          avatar={info?.avatar ?? 'unknown'}
                          size={20}
                          state={speakingIds.has(member.agentId) ? 'running' : 'idle'}
                        />
                      )
                    })}
                  </span>
                  <span className="agent-room-avatar-count">{detail.members.length}</span>
                </button>
              )}>
              <MembersPopoverBody
                detail={detail}
                agents={allRoomAgents}
                memberIds={memberIds}
                readyHarnesses={readyHarnesses}
                catalog={catalog}
                computers={computersView?.computers}
                scopes={shell.access.scopes}
                canWrite={canWrite}
                onToggle={(id, inRoom) => void toggleMember(id, inRoom)}
                onHandoff={(agentId, harnessId) => void handleHandoff(agentId, harnessId)}
                onSetMode={(agentId, harnessId, mode) => void handleSetMode(agentId, harnessId, mode)}
                onInspectSide={handleInspectSide}
                onOpenRemote={computersBridge?.openWorkAgent ? handleOpenRemoteAgent : undefined}
              />
            </Popover>

            <Popover
              label={ROOM_COPY.moreActions}
              size="sm"
              side="bottom"
              align="end"
              trigger={props => <IconButton {...props} size="sm" icon={MoreGlyph} label={ROOM_COPY.moreActions} />}>
              <RoomSettingsPopoverBody
                detail={detail}
                workspaces={workspaces}
                canWrite={canWrite}
                onSwitchProject={id => void switchProject(id)}
                onChangeLimit={limit => void updateRelayLimit(limit)}
                onTogglePause={() => void runControl(currentRoom.autoRelay ? 'pause' : 'resume')}
                onRequestDelete={() => setConfirmDelete(true)}
              />
            </Popover>
          </div>
        </header>

        <div ref={scrollRef} className="agent-room-timeline" role="log" aria-live="polite">
          <div className="agent-room-stream" data-empty={messages.length === 0 ? 'true' : undefined}>
            {detail.hasOlder && (
              <div className="agent-room-older-wrap">
                <Button size="xs" variant="ghost" disabled={loadingOlder} onClick={() => void loadOlder()}>
                  {loadingOlder ? ROOM_COPY.loadingOlder : ROOM_COPY.loadOlder}
                </Button>
              </div>
            )}

            {messages.length === 0 ? (
              <div className="agent-room-empty">
                <div className="agent-room-empty-faces">
                  {detail.members.map(member => {
                    const info = findAgent(snapshot, member.agentId)
                    return <AgentAvatar key={member.agentId} avatar={info?.avatar ?? 'unknown'} size={36} />
                  })}
                </div>
                <p>{ROOM_COPY.emptyPrompt}</p>
                <div className="agent-room-empty-chips">
                  {detail.members.map(member => {
                    const info = findAgent(snapshot, member.agentId)
                    if (!info) return null
                    return (
                      <button
                        key={member.agentId}
                        type="button"
                        className="agent-room-starter-chip"
                        data-hue={info.avatar.hue}
                        disabled={!canWrite}
                        onClick={() => insertStarterMention(info.name)}>
                        <AgentAvatar avatar={info.avatar} size={18} bare />
                        <span className="agent-room-starter-name">{info.name}</span>
                        {info.description && <span className="agent-room-starter-desc">{info.description}</span>}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : (
              timelineBlocks.map(block => {
                if (block.kind === 'dispatch') {
                  return (
                    <RoomDispatchCard
                      key={`dispatch:${block.groupId}`}
                      roomId={currentRoom.id}
                      messages={block.messages}
                      agents={allRoomAgents}
                      computers={computersView?.computers}
                      taskById={taskById}
                      bridge={computersBridge}
                      canWrite={canWrite}
                      onInspectSide={handleInspectSide}
                      onOpenDiff={handleOpenDiff}
                      onStopAll={() => void runControl('stop')}
                      onStopMember={handleStopMember}
                      onSynthesize={handleSynthesize}
                      onRefreshRoom={() => void shell.refresh()}
                    />
                  )
                }
                const { message: msg, index: idx } = block
                const agentInfo = msg.author.kind === 'agent' ? findAgent(snapshot, msg.author.agentId) : undefined
                const overridden =
                  msg.author.kind === 'agent' && agentInfo && !agentInfo.workComputer && msg.author.harnessId !== agentInfo.harnessId
                    ? roomHarnessLabel(catalog, msg.author.harnessId)
                    : undefined
                const remoteBadge =
                  msg.author.kind === 'agent' && (msg.remote?.hostId ?? agentInfo?.workComputer?.hostId)
                    ? computerBadgeOf(msg.remote?.hostId ?? agentInfo?.workComputer?.hostId, computersView?.computers)
                    : undefined
                const sideTask = msg.sideSessionId ? taskById.get(msg.sideSessionId) : undefined
                const quoted = msg.replyToId ? previewOf(messageById.get(msg.replyToId)) : undefined
                const refIds = extractReferencedSessionIds(msg.text, taskById, msg.sessionRefs)
                const referencedSessions = refIds.length
                  ? refIds.flatMap(sid => {
                      const refTask = taskById.get(sid)
                      if (!refTask) return []
                      const proj = refTask.workspaceId ? workspaceNameById.get(refTask.workspaceId) : undefined
                      return [{ task: refTask, ...(proj ? { projectName: proj } : {}) }]
                    })
                  : undefined
                return (
                  <AgentRoomMessageRow
                    key={msg.id}
                    message={msg}
                    avatar={agentInfo?.avatar ?? 'unknown'}
                    agents={allRoomAgents}
                    replyPreview={quoted}
                    engineOverriddenLabel={overridden}
                    remoteBadge={remoteBadge}
                    sideTask={sideTask}
                    referencedSessions={referencedSessions}
                    isLatestAgent={idx === latestAgentIdx}
                    coarse={shell.coarse}
                    readyHarnesses={readyHarnesses}
                    canWrite={canWrite}
                    onInspectSide={handleInspectSide}
                    onOpenDiff={handleOpenDiff}
                    onOpenSession={handleOpenSession}
                    onHandoff={handleHandoff}
                    onMentionClick={insertStarterMention}
                    onReply={handleReply}
                    onRetry={handleRetry}
                    onStopMember={handleStopMember}
                  />
                )
              })
            )}

            {currentRoom.pausedReason === 'relay-limit' && (
              <InlineNotice
                tone="warn"
                title={ROOM_COPY.limitBannerTitle(currentRoom.relayLimit)}
                action={
                  <Button size="sm" variant="primary" disabled={!canWrite} onClick={() => void runControl('continue-limit')}>
                    {ROOM_COPY.continueLimit}
                  </Button>
                }>
                {ROOM_COPY.limitBannerBody}
              </InlineNotice>
            )}

            {attentionTasks.map(task => (
              <WorkbenchDecision key={task.id} task={task} shell={shell} />
            ))}
          </div>
        </div>

        <footer className="agent-room-composer-wrap">
          <div className="composer-stack agent-room-composer-inner">
            {mentionTrigger && mentionCount > 0 && (
              <div className="agent-room-suggest" role="listbox" aria-label={ROOM_COPY.mentionPick}>
                {suggestEntries.map((entry, idx) => {
                  const prev = idx > 0 ? suggestEntries[idx - 1] : undefined
                  const showFileHeading = entry.kind === 'file' && prev?.kind !== 'file' && suggestEntries.some(e => e.kind === 'agent')
                  return (
                    <div
                      key={
                        entry.kind === 'agent'
                          ? entry.agent.id
                          : entry.kind === 'file'
                            ? `${entry.ref.root}:${entry.ref.path}`
                            : entry.task.id
                      }>
                      {showFileHeading && <div className="agent-room-suggest-group">{ROOM_COPY.filesGroup}</div>}
                      {entry.kind === 'agent' ? (
                        <button
                          type="button"
                          role="option"
                          aria-selected={idx === mentionIdx}
                          className="agent-room-suggest-item"
                          data-hue={entry.agent.avatar.hue}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickMention(idx)
                          }}>
                          <AgentAvatar avatar={entry.agent.avatar} size={20} />
                          <span className="agent-room-suggest-name">
                            <VisibleText text={entry.agent.name} />
                          </span>
                          {entry.agent.workComputer && (
                            <RoomRemoteBadge badge={computerBadgeOf(entry.agent.workComputer.hostId, computersView?.computers)!} />
                          )}
                          <span className="agent-room-suggest-meta">{entry.inRoom ? ROOM_COPY.inRoom : ROOM_COPY.autoInviteTag}</span>
                        </button>
                      ) : entry.kind === 'file' ? (
                        <button
                          type="button"
                          role="option"
                          aria-selected={idx === mentionIdx}
                          className="agent-room-suggest-item"
                          onMouseDown={e => {
                            e.preventDefault()
                            pickMention(idx)
                          }}>
                          <Icon icon={FileText} size={14} />
                          <span className="agent-room-suggest-name">
                            <VisibleText text={entry.name} />
                          </span>
                          <span className="agent-room-suggest-meta">{entry.ref.path}</span>
                        </button>
                      ) : (
                        (() => {
                          const s = sessionToneOf(entry.task)
                          const proj = entry.task.workspaceId ? workspaceNameById.get(entry.task.workspaceId) : undefined
                          return (
                            <button
                              type="button"
                              role="option"
                              aria-selected={idx === mentionIdx}
                              className="agent-room-suggest-item"
                              onMouseDown={e => {
                                e.preventDefault()
                                pickMention(idx)
                              }}>
                              <span className="agent-room-session-dot" data-tone={s.tone} aria-hidden="true" />
                              <span className="agent-room-suggest-name">
                                <VisibleText text={entry.task.title || entry.task.id} />
                              </span>
                              <span className="agent-room-suggest-meta">
                                {[proj, entry.task.worktree?.branch, s.label].filter(Boolean).join(' · ')}
                              </span>
                            </button>
                          )
                        })()
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            <form
              className={`composer agent-room-composer${activeSpeakers.length > 0 ? ' is-running' : ''}`}
              onSubmit={e => void submitMessage(e)}>
              {replyBanner && (
                <div className="agent-room-reply-bar" data-hue={replyBanner.hue}>
                  <Icon icon={CornerUpLeft} size={12} />
                  <span className="agent-room-reply-bar-speaker">{ROOM_COPY.replyingTo(replyBanner.speaker)}</span>
                  <span className="agent-room-reply-bar-text">
                    <VisibleText text={replyBanner.text} />
                  </span>
                  <IconButton size="xs" icon={CloseGlyph} label={ROOM_COPY.cancel} onClick={() => setReplyTarget(null)} />
                </div>
              )}

              {sessionRefs.length > 0 && (
                <div className="agent-room-refs-row">
                  {sessionRefs.map(ref => (
                    <span key={ref.id} className="agent-room-ref-chip">
                      <Icon icon={Hash} size={12} />
                      <VisibleText text={ref.title} />
                      <button
                        type="button"
                        aria-label="移除引用"
                        onClick={() => setSessionRefs(prev => prev.filter(item => item.id !== ref.id))}>
                        <Icon icon={CloseGlyph} size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="composer-input agent-room-input-wrap">
                <PromptEditor
                  inputRef={inputRef}
                  value={draft}
                  onChange={handleDraftChange}
                  onCaret={handleCaretChange}
                  catalogue={composerCatalogue}
                  refs={fileRefs}
                  attributes={{
                    label: placeholderText,
                    autocomplete: mentionTrigger && mentionCount > 0 ? 'list' : undefined,
                  }}
                  placeholder={placeholderText}
                  disabled={!canWrite || sending}
                  onKeyDown={onComposerKeyDown}
                />
              </div>

              <div className="composer-toolbar">
                <div className="composer-leading">
                  <div className="composer-controls">
                    <IconButton
                      size="sm"
                      icon={AtSign}
                      label={ROOM_COPY.mentionPick}
                      tooltip={ROOM_COPY.mentionPick}
                      disabled={!canWrite || sending}
                      onClick={triggerAtButton}
                    />
                    <IconButton
                      size="sm"
                      icon={Hash}
                      label={ROOM_COPY.sessionPick}
                      tooltip={ROOM_COPY.sessionPick}
                      disabled={!canWrite || sending}
                      onClick={triggerHashButton}
                    />
                  </div>
                </div>

                <div className="composer-end">
                  {activeSpeakers.length > 0 && (
                    <Button size="xs" variant="ghost" icon={Square} disabled={!canWrite} onClick={() => void runControl('stop')}>
                      {activeSpeakers.length > 1 ? ROOM_COPY.stopAll : ROOM_COPY.stop}
                    </Button>
                  )}
                  <Tooltip side="bottom" content={activeSpeakers.length > 0 ? ROOM_COPY.interruptSend : ROOM_COPY.send}>
                    <button
                      type="submit"
                      className="send-button"
                      aria-label={activeSpeakers.length > 0 ? ROOM_COPY.interruptSend : ROOM_COPY.send}
                      aria-disabled={!canWrite || sending || !draft.trim() || undefined}
                      aria-busy={sending || undefined}
                      onClick={event => {
                        if (!canWrite || sending || !draft.trim()) event.preventDefault()
                      }}>
                      <Swap value={sending ? 'sending' : 'idle'}>
                        {sending ? (
                          <Spinner size={14} />
                        ) : (
                          <SendGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                        )}
                      </Swap>
                    </button>
                  </Tooltip>
                </div>
              </div>
            </form>
          </div>
        </footer>
      </div>

      {drawerOpen && (
        <AgentRoomDrawer
          shell={shell}
          detail={detail}
          selectedSessionId={drawerSessionId}
          initialTab={drawerTab}
          onSelectSession={setDrawerSessionId}
          onClose={() => setDrawerSessionId(undefined)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={ROOM_COPY.deleteRoomTitle(currentRoom.title)}
          message={ROOM_COPY.deleteRoomMessage}
          confirmLabel={ROOM_COPY.deleteRoom}
          danger
          onConfirm={async () => {
            await deleteAgentRoom(currentRoom.id)
            await shell.refresh()
            shell.setToast({ text: ROOM_COPY.roomDeleted, tone: 'ok' })
            onBack()
          }}
          onClose={() => setConfirmDelete(false)}
        />
      )}
    </div>
  )
}
