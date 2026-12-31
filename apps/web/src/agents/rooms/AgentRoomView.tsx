import { TransferAction } from '../../shell/ProjectTransfer.tsx'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { CornerUpLeft, FolderGit2, Laptop, NotebookPen, Pause, Play, RefreshCw, Route, RotateCcw, Square } from 'lucide-react'
import {
  AGENT_ROOM_LIMITS,
  needsOwnWindow,
  type AgentRoomDetail,
  type AgentRoomMessage,
  type AgentRoomNotificationMode,
  type AgentRoomReplies,
  type ComputerSummary,
  type ContextFileOpenTarget,
  type CustomAgentSummary,
  type DeviceScope,
  type FileOpenTarget,
  type HarnessInfo,
  type TaskSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import {
  Backdrop,
  Button,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CloseGlyph,
  ConfirmDialog,
  CopyButton,
  EditGlyph,
  EmptyState,
  FolderGlyph,
  Icon,
  IconButton,
  InlineNotice,
  Modal,
  Menu,
  MoreGlyph,
  motionAllowed,
  PanelRightGlyph,
  Popover,
  Skeleton,
  Switch,
  TrashGlyph,
  useLayerClose,
  useStreamingLayer,
} from '@latch-code/ui'
import { RoomExchange, EXCHANGE_COPY, type ExchangeOrigin } from '../collaboration/RoomExchange.tsx'
import { roomAddress } from '../collaboration/roomAddress.ts'
import { RecordRoomAnswer } from '../collaboration/RecordRoomAnswer.tsx'
import { QUESTION_COPY } from './QuestionReply.tsx'
import { RoomAnswerProgress, roomAnswerProgress, sameAnswerProgress, type AnswerProgress } from './RoomAnswerProgress.tsx'
import { RoomWork } from '../collaboration/RoomWork.tsx'
import { RoomRound } from '../collaboration/RoomRound.tsx'
import { useResponseDrafts } from '../collaboration/roomResponseDrafts.ts'
import { projectGitFolderCount } from '../../composerChoice.ts'
import { errorMessage, hostApi, MessageError, storageScope } from '../../core/api.ts'
import { isHostId } from '../../core/apiHost.ts'
import { useRoomOpenedMark } from '../../core/attend.ts'
import { useComputers } from '../../core/computers.ts'
import { HostScope, useApi } from '../../core/hostScope.tsx'
import { GitHubLinkScopeContext } from '../../core/githubLinkSummaries.ts'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { currentLocale, useLocale, type Locale } from '../../core/i18n.ts'
import { currentShell, shellComputers } from '../../core/shell.ts'
import { useHeldWidth } from '../../core/useHeldWidth.ts'
import { GenerativeUiActionContext, type GenerativeUiActions } from '../../generative-ui/actionContext.tsx'
import { GenerativeUiStage } from '../../generative-ui/GenerativeUiStage.tsx'
import { GenerativeUiStageProvider } from '../../generative-ui/stageContext.tsx'
import { FileSession, type FileSessionInfo } from '../../components/FileChip.tsx'
import { FileReferences } from '../../components/FileReferences.tsx'
import { MessageAttachments } from '../../components/MessageAttachments.tsx'
import { JumpLatest } from '../../components/JumpLatest.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import { FileOpenContext, FolderOpenContext } from '../../preview/fileContext.ts'
import { useHeightTransition } from '../../hooks/useHeightTransition.ts'
import { discardAttachmentTray } from '../../hooks/useAttachments.ts'
import { forgetRoomDraft, roomDraftFor, type RoomReading } from '../../core/roomDrafts.ts'
import { clearAttachmentTray } from '../../hooks/useAttachments.ts'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import { useDelayedFlag, useSteady } from '../../hooks/useSteady.ts'
import { useLasting } from '../../hooks/useMounted.ts'
import { useTallBubble } from '../../hooks/useTallBubble.ts'
import { ReplyViewport } from '../../MessageContent.tsx'
import { backdropLevel } from '../../preferences.ts'
import { WorkbenchDecision } from '../../shell/WorkbenchDecision.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { RemoteAgentAvatar } from '../ComputerAgents.tsx'
import { RoomAvatarCollage } from '../RoomAvatarCollage.tsx'
import { findAgent } from '../model.ts'
import { AgentRoomComposer, type AgentRoomComposerHandle } from './AgentRoomComposer.tsx'
import { AgentRoomDeleteDialog } from './AgentRoomDeleteDialog.tsx'
import { AgentRoomDrawer, type RoomDrawerMode, type RoomInspectTarget } from './AgentRoomDrawer.tsx'
import { RemoteRoomDecisions } from './RemoteRoomDecision.tsx'
import { RoomAttachmentModal } from './RoomAttachmentModal.tsx'
import { RoomAgentText, RoomPersonText, RoomSystemText } from './RoomMessageText.tsx'
import { useRoomBlockWindow, type RoomBlockWindow } from './useRoomBlockWindow.ts'
import { RoomDeliveryCard, RoomDispatchCard, RoomRemoteBadge } from './RoomRichCards.tsx'
import {
  activeRoomMemberMode,
  activeSpeakersOf,
  computerBadgeOf,
  controlAgentRoom,
  defaultRoomResponder,
  directRemoteRoomAgentsOf,
  ensureWorkComputerAgent,
  extractReferencedSessionIds,
  foldRoomTimelineRounds,
  formatDurationCompact,
  formatRoomTimeDivider,
  groupRoomTimeline,
  handoffAgentRoomMember,
  indexRoomBatchAgents,
  isGroupedRoomContinuation,
  isResumableRoomSystemHold,
  isRoomCodeReference,
  isRoomGatherReply,
  isUnsettledLocalRoomStatus,
  mergeOptimisticRoomMessages,
  hasRoomReceipt,
  patchAgentRoom,
  plainRoomQuoteExcerpt,
  RELAY_LIMIT_STEPS,
  remoteStatusLabel,
  renameAgentRoom,
  ROOM_COPY,
  ROOM_NOTIFICATION_OPTIONS,
  ROOM_REPLY_OPTIONS,
  roomAgentsOf,
  roomAgentSurfaceKind,
  roomDefaultReply,
  roomHarnessLabel,
  roomHeldByHost,
  roomMemberLabel,
  roomMemberPermissionOptions,
  roomMessageKey,
  type RoomDisplayBlock,
  type RoomProcessFoldBlock,
  type RoomTimelineBlock,
  roomSummaryDraft,
  roomWaitingLines,
  shouldShowRoomTimeDivider,
  useAgentRoomDetail,
  useRemoteRoomRefresh,
  type DirectRemoteRoomAgent,
  type RoomAgentSurfaceKind,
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
  canProxyRemote,
  onToggle,
  onHandoff,
  onSetMode,
  onInspectSide,
  onOpenChat,
  onOpenRemote,
  directRemotes,
  onAddDirectRemote,
}: {
  detail: AgentRoomDetail
  agents: readonly CustomAgentSummary[]
  memberIds: ReadonlySet<string>
  readyHarnesses: readonly HarnessInfo[]
  catalog: ShellState['catalog']
  computers: readonly ComputerSummary[] | undefined
  scopes: ReadonlySet<DeviceScope>
  canWrite: boolean
  canProxyRemote: boolean
  onToggle: (agentId: string, inRoom: boolean) => void
  onHandoff: (agentId: string, harnessId: string) => void
  onSetMode: (agentId: string, harnessId: string, mode: string) => void
  onInspectSide: (target: string | RoomInspectTarget) => void
  onOpenChat: (agentId: string) => void
  onOpenRemote?: (hostId: string, remoteAgentId: string, ownerId: string) => void
  directRemotes?: readonly DirectRemoteRoomAgent[]
  onAddDirectRemote?: (target: DirectRemoteRoomAgent) => void
}) {
  const close = useLayerClose()
  const [expanded, setExpanded] = useState<{ agentId: string; tab: 'engine' | 'mode' } | null>(null)
  const memberById = useMemo(() => new Map(detail.members.map(m => [m.agentId, m])), [detail.members])
  const harnessById = useMemo(() => new Map((catalog?.harnesses ?? []).map(h => [h.id, h])), [catalog?.harnesses])
  const livingMemberCount = useMemo(() => agents.filter(agent => memberIds.has(agent.id)).length, [agents, memberIds])
  const latestRemoteSessionByAgent = useMemo(() => {
    const map = new Map<string, RoomInspectTarget>()
    if (!canProxyRemote) return map
    for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
      const m = detail.messages[i]!
      if (m.author.kind !== 'agent' || map.has(m.author.agentId)) continue
      if (m.remote?.sessionId && isHostId(m.remote.hostId)) {
        map.set(m.author.agentId, {
          sessionId: m.remote.sessionId,
          hostId: m.remote.hostId,
          agentId: m.author.agentId,
          messageId: m.id,
        })
      }
    }
    return map
  }, [canProxyRemote, detail.messages])

  if (agents.length === 0 && (!directRemotes || directRemotes.length === 0)) {
    return (
      <div className="agent-room-pop-list">
        <p className="agent-room-drawer-empty">{ROOM_COPY.noAvailableAgents}</p>
      </div>
    )
  }

  return (
    <div className="agent-room-pop-list">
      <p className="agent-room-pop-note">{ROOM_COPY.membersWork}</p>
      {detail.members.length >= AGENT_ROOM_LIMITS.members && (
        <p className="agent-room-pop-note">{ROOM_COPY.roomFull(AGENT_ROOM_LIMITS.members)}</p>
      )}
      {agents.map(agent => {
        const member = memberById.get(agent.id)
        const inRoom = Boolean(member)
        const onlyMember = inRoom && livingMemberCount <= 1
        // The Host counts every member it holds, also one whose Agent is no longer listed here.
        const full = !inRoom && detail.members.length >= AGENT_ROOM_LIMITS.members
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
              disabled={!canWrite || onlyMember || full}
              title={full ? ROOM_COPY.roomFull(AGENT_ROOM_LIMITS.members) : undefined}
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
            </button>

            {inRoom && remote && (latestRemoteSessionByAgent.has(agent.id) || (onOpenRemote && remoteBadge?.paired)) && (
              <div className="agent-room-member-pop-tools">
                {latestRemoteSessionByAgent.has(agent.id) && (
                  <button
                    type="button"
                    className="agent-room-subtle-link"
                    onClick={() => {
                      close()
                      onInspectSide(latestRemoteSessionByAgent.get(agent.id)!)
                    }}>
                    {ROOM_COPY.viewProcess}
                  </button>
                )}
                {onOpenRemote && remoteBadge?.paired && (
                  <button
                    type="button"
                    className="agent-room-subtle-link"
                    onClick={() => {
                      close()
                      onOpenRemote(remote.hostId, remote.agentId, agent.id)
                    }}>
                    {ROOM_COPY.openRemoteComputer}
                  </button>
                )}
              </div>
            )}

            {inRoom && !remote && (
              <div className="agent-room-member-pop-tools">
                <button
                  type="button"
                  className="agent-room-subtle-link"
                  onClick={() => {
                    close()
                    onOpenChat(agent.id)
                  }}>
                  {ROOM_COPY.openChat}
                </button>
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
      {directRemotes
        && directRemotes.length > 0
        && onAddDirectRemote
        && directRemotes.map(item => {
          const badge = computerBadgeOf(item.hostId, computers)
          return (
            <div key={item.key} className="agent-room-member-pop-row">
              <button
                type="button"
                className="agent-room-pop-item"
                data-remote-member-add={`${item.hostId}:${item.agent.id}`}
                disabled={!item.deliverable || !canWrite || detail.members.length >= AGENT_ROOM_LIMITS.members}
                title={
                  item.reason
                  ?? (detail.members.length >= AGENT_ROOM_LIMITS.members ? ROOM_COPY.roomFull(AGENT_ROOM_LIMITS.members) : undefined)
                }
                aria-pressed={false}
                onClick={() => {
                  if (!item.deliverable) return
                  onAddDirectRemote(item)
                  close()
                }}>
                <RemoteAgentAvatar agent={item.agent} size={22} state="idle" />
                <span className="agent-room-pop-item-main">
                  <VisibleText text={item.agent.name} />
                  {item.reason ? <span className="agent-room-pop-sub">{item.reason}</span> : badge && <RoomRemoteBadge badge={badge} />}
                </span>
              </button>
            </div>
          )
        })}
    </div>
  )
}

/** Popover content for quiet room settings (`···`): project, worktree isolation, auto-reply limit, pause/resume, delete. */
function RoomSettingsPopoverBody({
  detail,
  agents,
  workspaces,
  canWrite,
  onStartRename,
  onSwitchProject,
  onToggleWorktree,
  onToggleSyncRemoteReplies,
  onChangeNotifications,
  onChangeReplies,
  onChangeLimit,
  onTogglePause,
  onRequestDelete,
}: {
  detail: AgentRoomDetail
  agents: readonly CustomAgentSummary[]
  workspaces: readonly WorkspaceInfo[]
  canWrite: boolean
  onStartRename: () => void
  onSwitchProject: (workspaceId: string | null) => void
  onToggleWorktree: (next: boolean) => void
  onToggleSyncRemoteReplies: (next: boolean) => void
  onChangeNotifications: (mode: AgentRoomNotificationMode) => void
  onChangeReplies: (replies: AgentRoomReplies) => void
  onChangeLimit: (limit: number) => void
  onTogglePause: () => void
  onRequestDelete: () => void
}) {
  const close = useLayerClose()
  const room = detail.room
  const notifyMode: AgentRoomNotificationMode = room.notifications ?? 'all'
  const people = detail.members.flatMap(member => agents.find(agent => agent.id === member.agentId) ?? [])
  const responder = people.find(agent => agent.id === room.replies?.agentId)
  const selectedWorkspace = room.workspaceId ? workspaces.find(w => w.id === room.workspaceId) : undefined
  const gitRepoCount = projectGitFolderCount(selectedWorkspace)
  return (
    <div className="agent-room-settings-pop">
      {room.replies && (
        <div className="agent-room-settings-section">
          <span className="agent-room-settings-label">{ROOM_COPY.repliesLabel}</span>
          <div className="agent-room-limit-pills" role="radiogroup" aria-label={ROOM_COPY.repliesLabel}>
            {ROOM_REPLY_OPTIONS.map(({ mode, label }) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={room.replies?.mode === mode}
                disabled={!canWrite}
                className="agent-room-limit-pill"
                onClick={() => onChangeReplies({ mode })}>
                {label()}
              </button>
            ))}
          </div>
          {room.replies.mode === 'one' && people.length > 1 && (
            <div className="agent-room-limit-pills" role="radiogroup" aria-label={ROOM_COPY.repliesPick}>
              {people.map(agent => (
                <button
                  key={agent.id}
                  type="button"
                  role="radio"
                  aria-checked={agent.id === responder?.id}
                  disabled={!canWrite}
                  className="agent-room-limit-pill"
                  onClick={() => onChangeReplies({ mode: 'one', agentId: agent.id })}>
                  <VisibleText text={roomMemberLabel(agent, agents)} />
                </button>
              ))}
            </div>
          )}
          <p className="agent-room-pop-note">
            {room.replies.mode === 'all' ? (
              ROOM_COPY.repliesAllHint
            ) : room.replies.mode === 'one' && responder ? (
              <VisibleText text={ROOM_COPY.repliesOneHint(roomMemberLabel(responder, agents))} />
            ) : (
              ROOM_COPY.repliesMentionsHint
            )}
          </p>
        </div>
      )}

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

      {room.workspaceId && (
        <div className="agent-room-settings-section">
          <span className="agent-room-settings-label">{ROOM_COPY.worktreeModeLabel}</span>
          <label
            className="agent-room-pop-item"
            style={{ justifyContent: 'space-between', cursor: canWrite && gitRepoCount > 0 ? 'pointer' : 'default' }}>
            <span className="agent-room-pop-item-main" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Icon icon={FolderGit2} size={14} />
              <span>{ROOM_COPY.worktreeModeIsolated}</span>
              {gitRepoCount > 0 && <span className="worktree-mode-badge">{ROOM_COPY.roomWorktreesCount(gitRepoCount)}</span>}
            </span>
            <Switch
              label={ROOM_COPY.worktreeModeIsolated}
              checked={room.worktree === true}
              disabled={!canWrite || (!room.worktree && gitRepoCount === 0)}
              onCheckedChange={next => {
                close()
                onToggleWorktree(next)
              }}
            />
          </label>
          {gitRepoCount === 0 && !room.worktree && (
            <span className="agent-room-pop-item-sub" style={{ paddingInline: 8 }}>
              {ROOM_COPY.worktreeModeUnavailable}
            </span>
          )}
        </div>
      )}

      {((room.remoteHosts?.length ?? 0) > 0 || room.syncRemoteReplies !== undefined) && (
        <div className="agent-room-settings-section">
          <span className="agent-room-settings-label">{ROOM_COPY.remoteComputer}</span>
          <label className="agent-room-pop-item" style={{ justifyContent: 'space-between', cursor: canWrite ? 'pointer' : 'default' }}>
            <span className="agent-room-pop-item-main" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Icon icon={Laptop} size={14} />
              <span>{ROOM_COPY.syncRemoteRepliesLabel}</span>
            </span>
            <Switch
              label={ROOM_COPY.syncRemoteRepliesLabel}
              checked={room.syncRemoteReplies !== false}
              disabled={!canWrite}
              onCheckedChange={next => {
                close()
                onToggleSyncRemoteReplies(next)
              }}
            />
          </label>
        </div>
      )}

      <div className="agent-room-settings-section">
        <span className="agent-room-settings-label">{ROOM_COPY.notificationsLabel}</span>
        <div className="agent-room-limit-pills" role="radiogroup" aria-label={ROOM_COPY.notificationsLabel}>
          {ROOM_NOTIFICATION_OPTIONS.map(option => {
            const label = option === 'all' ? ROOM_COPY.notifyAll : option === 'mentions' ? ROOM_COPY.notifyMentions : ROOM_COPY.notifyMute
            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={notifyMode === option}
                disabled={!canWrite}
                className="agent-room-limit-pill"
                onClick={() => onChangeNotifications(option)}>
                {label}
              </button>
            )
          })}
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
            onStartRename()
          }}>
          <Icon icon={EditGlyph} size={14} />
          <span>{ROOM_COPY.renameRoom}</span>
        </button>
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

interface QuotedPreview {
  messageId?: string
  speaker: string
  text: string
  hue?: string
}

interface MessageRowProps {
  roomId: string
  active: boolean
  message: AgentRoomMessage
  authorName: string
  /** The member whose @ woke this turn, and that member's message: why this member is answering. */
  relayedFrom?: { name: string; messageId: string; gathered?: boolean } | undefined
  avatar: CustomAgentSummary['avatar'] | 'unknown'
  agents: readonly CustomAgentSummary[]
  replyPreview: QuotedPreview | undefined
  answerProgress: AnswerProgress | undefined
  onRecord: ((message: AgentRoomMessage) => void) | undefined
  onTakeBack: ((message: AgentRoomMessage) => void) | undefined
  anchored: boolean
  anchorSeq?: number
  grouped: boolean
  surfaceKind: RoomAgentSurfaceKind
  settled: boolean
  engineOverriddenLabel: string | undefined
  canRetry: boolean
  remoteBadge: RoomComputerBadge | undefined
  sideTask: TaskSummary | undefined
  referencedSessions: readonly { task: TaskSummary; projectName?: string }[] | undefined
  isLatestAgent: boolean
  coarse: boolean
  canWrite: boolean
  canProxyRemote: boolean
  onInspectSide: (target: string | RoomInspectTarget) => void
  onFocusRemoteDecision?: (hostId: string, sessionId: string) => void
  onRetryRemoteTurn?: (message: AgentRoomMessage) => void
  onRefreshRemoteTurn?: (message: AgentRoomMessage) => void
  onCancelRemoteTurn?: (message: AgentRoomMessage) => void
  remoteStopping?: boolean
  onOpenDiff: (target: string | RoomInspectTarget) => void
  onOpenSession: (sessionId: string) => void
  onOpenAttachment: (target: ContextFileOpenTarget, hostId?: string) => void
  onJumpToMessage: (messageId: string) => void
  onMentionClick: (agentName: string) => void
  onReply: (message: AgentRoomMessage) => void
  onDecide?: ((message: AgentRoomMessage) => void) | undefined
  onRetry: (message: AgentRoomMessage) => void
  onStopMember: (agentId: string) => void
  canResumeHold?: boolean
  onResumeHold?: ((message: AgentRoomMessage) => void) | undefined
}

function sameQuotedPreview(a: QuotedPreview | undefined, b: QuotedPreview | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.messageId === b.messageId && a.speaker === b.speaker && a.text === b.text && a.hue === b.hue
}

function sameRemoteBadge(a: RoomComputerBadge | undefined, b: RoomComputerBadge | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.hostId === b.hostId && a.label === b.label && a.ssh === b.ssh && a.online === b.online && a.paired === b.paired && a.state === b.state
  )
}

function sameReferencedSessions(
  a: readonly { task: TaskSummary; projectName?: string }[] | undefined,
  b: readonly { task: TaskSummary; projectName?: string }[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.projectName !== right.projectName
      || left.task.id !== right.task.id
      || left.task.title !== right.task.title
      || left.task.status !== right.task.status
      || left.task.pendingQuestions !== right.task.pendingQuestions
      || left.task.worktree?.branch !== right.task.worktree?.branch
    ) {
      return false
    }
  }
  return true
}

function sameSideTask(a: TaskSummary | undefined, b: TaskSummary | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.id === b.id
    && a.cwd === b.cwd
    && a.status === b.status
    && a.worktree?.branch === b.worktree?.branch
    && a.folders?.length === b.folders?.length
  )
}

function sameAvatar(a: CustomAgentSummary['avatar'] | 'unknown', b: CustomAgentSummary['avatar'] | 'unknown'): boolean {
  if (a === b) return true
  if (a === 'unknown' || b === 'unknown' || a.kind !== b.kind || a.hue !== b.hue) return false
  if (a.kind === 'matrix' && b.kind === 'matrix') return a.icon === b.icon && a.tone === b.tone
  if (a.kind === 'image' && b.kind === 'image') return a.image === b.image
  if (a.kind === 'face' && b.kind === 'face') return a.bracket === b.bracket && a.eyes === b.eyes
  return false
}

function sameRoomMessage(a: AgentRoomMessage, b: AgentRoomMessage): boolean {
  if (a === b) return true
  return (
    a.id === b.id
    && a.status === b.status
    && a.text === b.text
    && a.at === b.at
    && a.replyToId === b.replyToId
    && a.sideSessionId === b.sideSessionId
    && a.hasUi === b.hasUi
    && a.mentionsUser === b.mentionsUser
    && a.asksPerson === b.asksPerson
    && a.plan?.mode === b.plan?.mode
    && a.toolCount === b.toolCount
    && a.liveActivity === b.liveActivity
    && a.durationMs === b.durationMs
    && a.delivery?.files === b.delivery?.files
    && a.delivery?.add === b.delivery?.add
    && a.delivery?.del === b.delivery?.del
    && a.attachments?.length === b.attachments?.length
    && a.fileRefs?.length === b.fileRefs?.length
    && a.remote?.hostId === b.remote?.hostId
    && a.remote?.status === b.remote?.status
    && a.remote?.revision === b.remote?.revision
    && a.remote?.deviceId === b.remote?.deviceId
    && a.remote?.sessionId === b.remote?.sessionId
    && a.remote?.messageId === b.remote?.messageId
  )
}

/** WeakMap caches keyed on immutable AgentRoomMessage objects so streaming deltas avoid O(N) regex re-scans. */
const EMPTY_SESSION_REF_IDS: readonly string[] = []
const SESSION_REF_RE = /(?:@#\[?code-session:|\[code-session:|@#)([A-Za-z0-9_-]{8,128})\]?/gu
const surfaceKindCache = new WeakMap<AgentRoomMessage, { text: string; kind: RoomAgentSurfaceKind }>()
const rawRefIdsCache = new WeakMap<AgentRoomMessage, { text: string; explicit: readonly string[] | undefined; ids: readonly string[] }>()
const replyExcerptCache = new WeakMap<AgentRoomMessage, { text: string; attCount: number; locale: Locale; excerpt: string }>()

export function cachedRoomSurfaceKind(msg: AgentRoomMessage): RoomAgentSurfaceKind {
  const hit = surfaceKindCache.get(msg)
  if (hit && hit.text === msg.text) return hit.kind
  const kind = msg.hasUi ? 'rich' : roomAgentSurfaceKind(msg.text)
  surfaceKindCache.set(msg, { text: msg.text, kind })
  return kind
}

export function cachedRawReferencedSessionIds(msg: AgentRoomMessage): readonly string[] {
  const hit = rawRefIdsCache.get(msg)
  if (hit && hit.text === msg.text && hit.explicit === msg.sessionRefs) return hit.ids
  const seen = new Set<string>()
  const out: string[] = []
  if (msg.sessionRefs) {
    for (const id of msg.sessionRefs) {
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  SESSION_REF_RE.lastIndex = 0
  for (const match of msg.text.matchAll(SESSION_REF_RE)) {
    const id = match[1]
    if (id && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  const ids = out.length > 0 ? out : EMPTY_SESSION_REF_IDS
  rawRefIdsCache.set(msg, { text: msg.text, explicit: msg.sessionRefs, ids })
  return ids
}

export function cachedReplyExcerpt(msg: AgentRoomMessage): string {
  const locale = currentLocale()
  const attCount = msg.attachments?.length ?? 0
  const hit = replyExcerptCache.get(msg)
  if (hit && hit.text === msg.text && hit.attCount === attCount && hit.locale === locale) return hit.excerpt
  const excerpt = msg.text.trim()
    ? plainRoomQuoteExcerpt(msg.text, 120)
    : attCount > 0
      ? attCount === 1
        ? ROOM_COPY.attachmentExcerpt(msg.attachments![0]!.name)
        : ROOM_COPY.attachmentsExcerpt(attCount)
      : ''
  replyExcerptCache.set(msg, { text: msg.text, attCount, locale, excerpt })
  return excerpt
}

function areAgentRoomMessageRowPropsEqual(a: MessageRowProps, b: MessageRowProps): boolean {
  return (
    a.roomId === b.roomId
    && a.active === b.active
    && sameRoomMessage(a.message, b.message)
    && a.authorName === b.authorName
    && a.relayedFrom?.name === b.relayedFrom?.name
    && a.relayedFrom?.messageId === b.relayedFrom?.messageId
    && a.relayedFrom?.gathered === b.relayedFrom?.gathered
    && sameAvatar(a.avatar, b.avatar)
    && a.agents === b.agents
    && sameQuotedPreview(a.replyPreview, b.replyPreview)
    && sameAnswerProgress(a.answerProgress, b.answerProgress)
    && a.onRecord === b.onRecord
    && a.onTakeBack === b.onTakeBack
    && a.anchored === b.anchored
    && a.anchorSeq === b.anchorSeq
    && a.grouped === b.grouped
    && a.surfaceKind === b.surfaceKind
    && a.settled === b.settled
    && a.engineOverriddenLabel === b.engineOverriddenLabel
    && a.canRetry === b.canRetry
    && sameRemoteBadge(a.remoteBadge, b.remoteBadge)
    && sameSideTask(a.sideTask, b.sideTask)
    && sameReferencedSessions(a.referencedSessions, b.referencedSessions)
    && a.isLatestAgent === b.isLatestAgent
    && a.coarse === b.coarse
    && a.canWrite === b.canWrite
    && a.canProxyRemote === b.canProxyRemote
    && a.onInspectSide === b.onInspectSide
    && a.onFocusRemoteDecision === b.onFocusRemoteDecision
    && a.onRetryRemoteTurn === b.onRetryRemoteTurn
    && a.onRefreshRemoteTurn === b.onRefreshRemoteTurn
    && a.onCancelRemoteTurn === b.onCancelRemoteTurn
    && a.remoteStopping === b.remoteStopping
    && a.onOpenDiff === b.onOpenDiff
    && a.onOpenSession === b.onOpenSession
    && a.onOpenAttachment === b.onOpenAttachment
    && a.onJumpToMessage === b.onJumpToMessage
    && a.onMentionClick === b.onMentionClick
    && a.onReply === b.onReply
    && a.onDecide === b.onDecide
    && a.onRetry === b.onRetry
    && a.onStopMember === b.onStopMember
    && a.canResumeHold === b.canResumeHold
    && a.onResumeHold === b.onResumeHold
  )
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
const RoomSessionRefCards = memo(function RoomSessionRefCards({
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
        const branch = task.worktree?.branch ?? task.branch
        return (
          <div key={task.id} className="agent-room-session-card" data-tone={status.tone}>
            <div className="agent-room-session-card-main">
              <span className="agent-room-session-dot" data-tone={status.tone} aria-hidden="true" />
              <button type="button" className="agent-room-session-title-btn" onClick={() => onOpenSession(task.id)}>
                <VisibleText text={task.title || task.id} />
              </button>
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
                {branch && <span className="agent-room-session-branch">{branch}</span>}
              </span>
              <span className="agent-room-session-actions">
                <button type="button" className="agent-room-delivery-btn" onClick={() => onOpenDiff(task.id)}>
                  {ROOM_COPY.viewDiff}
                </button>
                <button type="button" className="agent-room-delivery-btn" data-primary="true" onClick={() => onOpenSession(task.id)}>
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
})

interface RoomBlockProps {
  blockKey: string
  compact?: boolean
  slotRef: RoomBlockWindow['slotRef']
}

// Distinct elements on a slot ↔ block swap let the stream observe direct children only.
// Stable refs keep unchanged blocks registered across scroll and streaming updates.
const RoomBlockSlot = memo(function RoomBlockSlot({ blockKey, height, compact, slotRef }: RoomBlockProps & { height: number }) {
  const ref = useCallback((el: HTMLDivElement | null) => slotRef(blockKey, el), [slotRef, blockKey])
  return (
    <div
      ref={ref}
      className="agent-room-block-slot"
      data-room-block-slot={blockKey}
      data-compact={compact ? 'true' : undefined}
      aria-hidden="true"
      style={{ blockSize: `${height}px` }}
    />
  )
})

function RoomBlockBox({ blockKey, compact, settled, slotRef, children }: RoomBlockProps & { settled?: boolean; children: ReactNode }) {
  const ref = useCallback((el: HTMLDivElement | null) => slotRef(blockKey, el), [slotRef, blockKey])
  return (
    <div
      ref={ref}
      className="agent-room-block"
      data-room-block={blockKey}
      data-settled={settled ? '' : undefined}
      data-compact={compact ? 'true' : undefined}>
      {children}
    </div>
  )
}

interface RoomPersonMessageProps {
  roomId: string
  message: AgentRoomMessage
  agents: readonly CustomAgentSummary[]
  replyPreview: QuotedPreview | undefined
  answerProgress: AnswerProgress | undefined
  onRecord: ((message: AgentRoomMessage) => void) | undefined
  onTakeBack: ((message: AgentRoomMessage) => void) | undefined
  anchored: boolean
  anchorSeq?: number
  grouped: boolean
  settled: boolean
  referencedSessions: readonly { task: TaskSummary; projectName?: string }[] | undefined
  canWrite: boolean
  coarse: boolean
  onMentionClick: (agentName: string) => void
  onReply: (message: AgentRoomMessage) => void
  onOpenDiff: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
  onOpenAttachment: (target: ContextFileOpenTarget) => void
  onJumpToMessage: (messageId: string) => void
}

const RoomPersonMessage = memo(
  function RoomPersonMessage({
    roomId,
    message,
    agents,
    replyPreview,
    answerProgress,
    onRecord,
    onTakeBack,
    anchored,
    anchorSeq,
    grouped,
    settled,
    referencedSessions,
    canWrite,
    coarse,
    onMentionClick,
    onReply,
    onOpenDiff,
    onOpenSession,
    onOpenAttachment,
    onJumpToMessage,
  }: RoomPersonMessageProps) {
    const bubbleRef = useRef<HTMLDivElement>(null)
    const prepareBubble = useHeightTransition(bubbleRef)
    const [shown, setShown] = useState(false)
    const [whole, setWhole] = useState(false)
    const slowSending = useDelayedFlag(message.status === 'sending', 500)
    const sessionLabels = useMemo(
      () => (referencedSessions?.length ? new Map(referencedSessions.map(s => [s.task.id, s.task.title ?? s.task.id])) : undefined),
      [referencedSessions],
    )
    const roomFileSession = useMemo<FileSessionInfo>(() => ({ id: roomId }), [roomId])
    const hasBubbleBody = Boolean(message.text || replyPreview)
    const alwaysFits = message.text.length <= 24 && !message.text.includes('\n') && !replyPreview
    const tall = useTallBubble(bubbleRef, alwaysFits, message.text, replyPreview)
    return (
      <article
        className="message message-user agent-room-msg agent-room-msg-person"
        data-room-message-id={message.id}
        data-anchored={anchored ? String(anchorSeq ?? 1) : undefined}
        data-grouped={grouped ? 'true' : undefined}
        data-settled={settled ? '' : undefined}
        data-status={message.status}
        data-shown={shown ? '' : undefined}
        onClick={
          coarse
            ? event => {
                if (!(event.target instanceof Element && event.target.closest('button, a, time, [role="button"]'))) setShown(!shown)
              }
            : undefined
        }>
        {message.attachments && message.attachments.length > 0 && (
          <FileSession.Provider value={roomFileSession}>
            <FileOpenContext.Provider value={onOpenAttachment}>
              <MessageAttachments attachments={message.attachments} />
            </FileOpenContext.Provider>
          </FileSession.Provider>
        )}
        {hasBubbleBody && (
          <div className="user-bubble agent-room-person-bubble" data-clamped={tall && !whole ? '' : undefined}>
            <div className="user-bubble-text" ref={bubbleRef}>
              {replyPreview
                && (replyPreview.messageId ? (
                  <button
                    type="button"
                    className="agent-room-quote-inline"
                    data-hue={replyPreview.hue}
                    aria-label={`${ROOM_COPY.jumpToQuoted}：${replyPreview.speaker} ${replyPreview.text}`}
                    title={ROOM_COPY.jumpToQuoted}
                    onClick={event => {
                      event.stopPropagation()
                      onJumpToMessage(replyPreview.messageId!)
                    }}>
                    <span className="agent-room-quote-speaker">
                      <VisibleText text={replyPreview.speaker} />
                    </span>
                    <span className="agent-room-quote-excerpt">
                      <VisibleText text={replyPreview.text} />
                    </span>
                  </button>
                ) : (
                  <div className="agent-room-quote-inline" data-hue={replyPreview.hue}>
                    <span className="agent-room-quote-speaker">
                      <VisibleText text={replyPreview.speaker} />
                    </span>
                    <span className="agent-room-quote-excerpt">
                      <VisibleText text={replyPreview.text} />
                    </span>
                  </div>
                ))}
              {message.text && (
                <RoomPersonText
                  roomId={roomId}
                  text={message.text}
                  agents={agents}
                  fileRefs={message.fileRefs}
                  sessionLabels={sessionLabels}
                  onMentionClick={canWrite ? onMentionClick : undefined}
                  onSessionClick={onOpenSession}
                />
              )}
            </div>
            {tall && (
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
        )}
        {referencedSessions && referencedSessions.length > 0 && (
          <RoomSessionRefCards sessions={referencedSessions} align="end" onOpenDiff={onOpenDiff} onOpenSession={onOpenSession} />
        )}
        {slowSending && (
          <div className="agent-room-sending-note" role="status">
            {ROOM_COPY.sendingHint}
          </div>
        )}
        {message.status === 'unknown' && (
          <div className="agent-room-sending-note" data-tone="warn" role="status">
            {ROOM_COPY.sendingUnknownHint}
          </div>
        )}
        {answerProgress && <RoomAnswerProgress progress={answerProgress} onJumpToMessage={onJumpToMessage} />}
        {message.plan?.mode === 'decision' && (!message.status || message.status === 'completed') && (
          <div className="agent-room-answer-progress">{EXCHANGE_COPY.saved}</div>
        )}
        <div className="message-meta agent-room-person-meta">
          {canWrite && (onRecord || onTakeBack) && (
            <Menu
              label={QUESTION_COPY.actions}
              side="top"
              align="end"
              trigger={props => <IconButton {...props} icon={MoreGlyph} size="xs" label={QUESTION_COPY.actions} />}
              sections={() => [
                {
                  id: 'answer',
                  items: [
                    ...(onRecord ? [{ id: 'record', label: QUESTION_COPY.record, onSelect: () => onRecord(message) }] : []),
                    ...(onTakeBack ? [{ id: 'take-back', label: QUESTION_COPY.project, onSelect: () => onTakeBack(message) }] : []),
                  ],
                },
              ]}
            />
          )}
          <time dateTime={message.at}>{shortClock(message.at)}</time>
          {message.text && canWrite && <TransferAction message={message} roomId={roomId} />}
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
  },
  (a, b) =>
    a.roomId === b.roomId
    && sameRoomMessage(a.message, b.message)
    && a.agents === b.agents
    && sameQuotedPreview(a.replyPreview, b.replyPreview)
    && sameAnswerProgress(a.answerProgress, b.answerProgress)
    && a.onRecord === b.onRecord
    && a.onTakeBack === b.onTakeBack
    && a.anchored === b.anchored
    && a.anchorSeq === b.anchorSeq
    && a.grouped === b.grouped
    && a.settled === b.settled
    && sameReferencedSessions(a.referencedSessions, b.referencedSessions)
    && a.canWrite === b.canWrite
    && a.coarse === b.coarse
    && a.onMentionClick === b.onMentionClick
    && a.onReply === b.onReply
    && a.onOpenDiff === b.onOpenDiff
    && a.onOpenSession === b.onOpenSession
    && a.onOpenAttachment === b.onOpenAttachment
    && a.onJumpToMessage === b.onJumpToMessage,
)

const AgentRoomMessageRow = memo(function AgentRoomMessageRow({
  roomId,
  active,
  message,
  authorName,
  relayedFrom,
  avatar,
  agents,
  replyPreview,
  answerProgress,
  onRecord,
  onTakeBack,
  anchored,
  anchorSeq,
  grouped,
  surfaceKind,
  settled,
  engineOverriddenLabel,
  canRetry,
  remoteBadge,
  sideTask,
  referencedSessions,
  isLatestAgent,
  coarse,
  canWrite,
  canProxyRemote,
  onInspectSide,
  onFocusRemoteDecision,
  onRetryRemoteTurn,
  onRefreshRemoteTurn,
  onCancelRemoteTurn,
  remoteStopping,
  onOpenDiff,
  onOpenSession,
  onOpenAttachment,
  onJumpToMessage,
  onMentionClick,
  onReply,
  onDecide,
  onRetry,
  onStopMember,
  canResumeHold,
  onResumeHold,
}: MessageRowProps) {
  const remote = message.remote
  const remoteActive = Boolean(remote && (remote.status === 'prepared' || remote.status === 'running'))
  const running = message.author.kind === 'agent' && (remote ? remoteActive : isUnsettledLocalRoomStatus(message.status))
  const remotePreparedStuck = useDelayedFlag(Boolean(remote && !remote.sessionId && remote.status === 'prepared'), 4_000)
  const agentBubbleRef = useRef<HTMLDivElement>(null)
  // Mark streaming room bubbles in the shared streaming layer so Backdrop and decorative pulses pause cleanly during generation.
  useStreamingLayer(agentBubbleRef, active && running && Boolean(message.text))
  const wasRunningRef = useRef(running)
  const [justSettled, setJustSettled] = useState(false)
  useLasting(() => {
    const prev = wasRunningRef.current
    wasRunningRef.current = running
    if (prev && !running && message.author.kind === 'agent' && message.status !== 'failed') {
      setJustSettled(true)
      const timer = setTimeout(() => setJustSettled(false), 460)
      return () => clearTimeout(timer)
    }
    if (running) setJustSettled(false)
    return undefined
  }, [running, message.author.kind, message.status])
  const sessionLabels = useMemo(
    () => (referencedSessions?.length ? new Map(referencedSessions.map(s => [s.task.id, s.task.title ?? s.task.id])) : undefined),
    [referencedSessions],
  )
  const fileSession = useMemo<FileSessionInfo | undefined>(
    () =>
      sideTask
        ? {
            id: sideTask.id,
            ...(sideTask.cwd ? { folder: sideTask.cwd } : {}),
            ...(sideTask.folders ? { folders: sideTask.folders } : {}),
          }
        : undefined,
    [sideTask?.id, sideTask?.cwd, sideTask?.folders],
  )
  if (message.author.kind === 'system') {
    return (
      <div className="agent-room-sys" data-room-message-id={message.id}>
        <span className="agent-room-sys-rule" aria-hidden="true" />
        <RoomSystemText text={message.text} agents={agents} onMentionClick={canWrite ? onMentionClick : undefined} />
        {canResumeHold && onResumeHold && (
          <Button
            size="xs"
            variant="outline"
            className="agent-room-sys-continue"
            disabled={!canWrite}
            onClick={() => onResumeHold(message)}>
            {ROOM_COPY.continueHold}
          </Button>
        )}
        <span className="agent-room-sys-rule" aria-hidden="true" />
      </div>
    )
  }

  if (message.author.kind === 'person') {
    return (
      <RoomPersonMessage
        roomId={roomId}
        message={message}
        agents={agents}
        replyPreview={replyPreview}
        answerProgress={answerProgress}
        onRecord={onRecord}
        onTakeBack={onTakeBack}
        anchored={anchored}
        {...(anchorSeq !== undefined ? { anchorSeq } : {})}
        grouped={grouped}
        settled={settled}
        referencedSessions={referencedSessions}
        canWrite={canWrite}
        coarse={coarse}
        onMentionClick={onMentionClick}
        onReply={onReply}
        onOpenDiff={onOpenDiff}
        onOpenSession={onOpenSession}
        onOpenAttachment={onOpenAttachment}
        onJumpToMessage={onJumpToMessage}
      />
    )
  }

  const author = message.author
  const failed = message.status === 'failed' || remote?.status === 'failed' || remote?.status === 'interrupted'
  const remotePostSessionRetryable = Boolean(remote?.sessionId && ['failed', 'interrupted', 'cancelled'].includes(remote.status))
  const retryable = (!remote && (failed || message.status === 'cancelled' || message.status === 'unknown')) || remotePostSessionRetryable
  const remoteCanRetry = Boolean(
    remote
    && !remote.sessionId
    && ((remote.status === 'prepared' && remotePreparedStuck) || ['offline', 'unknown', 'failed'].includes(remote.status))
    && onRetryRemoteTurn,
  )
  const remoteCanCancel = Boolean(
    remote
    && canWrite
    && onCancelRemoteTurn
    && (remote.status === 'prepared' || remote.status === 'running' || remote.status === 'waiting-approval'),
  )
  const remoteCanRefresh = Boolean(
    remote && remote.deviceId && ['running', 'waiting-approval', 'unknown'].includes(remote.status) && onRefreshRemoteTurn,
  )
  const hue = avatar === 'unknown' ? 'neutral' : avatar.hue
  const hasSteps = (message.toolCount ?? 0) > 0
  const hasSideSession = Boolean(message.sideSessionId && sideTask)
  const canInspectRemote = Boolean(remote?.sessionId && isHostId(remote.hostId) && canProxyRemote)
  const remoteInspectTarget = useMemo<RoomInspectTarget | undefined>(
    () =>
      canInspectRemote
        ? {
            sessionId: remote!.sessionId!,
            hostId: remote!.hostId,
            agentId: author.agentId,
            messageId: message.id,
          }
        : undefined,
    [canInspectRemote, remote?.sessionId, remote?.hostId, author.agentId, message.id],
  )
  const remoteWaitingApproval = remote?.status === 'waiting-approval'
  const remoteEmptySettledStatus =
    remote && !message.text.trim() && !remoteActive
      ? remote.status === 'offline'
        ? ROOM_COPY.remoteOfflineAutoHint
        : remoteStatusLabel(remote.status, Boolean(remote.sessionId))
      : undefined
  const remoteDesktopHint = Boolean(remote && !remote.sessionId && !onRetryRemoteTurn && !canInspectRemote && !message.text.trim())
  const settledDuration =
    !running && !(message.delivery && message.delivery.files > 0) ? formatDurationCompact(message.durationMs) : undefined
  const quietTrace =
    !running
    && !retryable
    && !remoteCanRetry
    && !remoteCanCancel
    && !remoteCanRefresh
    && !remoteWaitingApproval
    && !hasSteps
    && !canInspectRemote
    && !isLatestAgent
    && !sideTask?.worktree?.branch
  const rawLiveStatus = running
    ? remote
      ? remote.status === 'prepared'
        ? onRetryRemoteTurn
          ? ROOM_COPY.remoteDispatching
          : ROOM_COPY.remotePrepared
        : (message.liveActivity ?? (hasSteps ? ROOM_COPY.stepsCount(message.toolCount!) : ROOM_COPY.speaking(authorName)))
      : (message.liveActivity ?? ROOM_COPY.speaking(authorName))
    : ''
  const steadyLiveStatus = useSteady(rawLiveStatus, rawLiveStatus, 650)
  const liveStatusText = running ? steadyLiveStatus || ROOM_COPY.speaking(authorName) : undefined

  const renderedReply = (
    <>
      <RoomAgentText
        roomId={roomId}
        messageId={message.id}
        messageAt={message.at}
        hasUi={message.hasUi}
        text={message.text}
        agents={agents}
        streaming={running}
        liveStatusText={liveStatusText}
        sessionLabels={sessionLabels}
        onMentionClick={canWrite ? onMentionClick : undefined}
        onSessionClick={onOpenSession}
      />
      {remoteEmptySettledStatus && (
        <div className="agent-room-live-status" role="status">
          <span>{remoteEmptySettledStatus}</span>
        </div>
      )}
      {remoteDesktopHint && (
        <div className="agent-room-live-status" role="status">
          <span>{ROOM_COPY.remoteDesktopOnly}</span>
        </div>
      )}
    </>
  )

  return (
    <article
      className={`message message-assistant agent-room-msg agent-room-msg-agent${running ? ' is-live' : ''}`}
      data-room-message-id={message.id}
      data-anchored={anchored ? String(anchorSeq ?? 1) : undefined}
      data-grouped={grouped ? 'true' : undefined}
      data-settled={settled ? '' : undefined}
      data-status={message.status}
      data-hue={hue}>
      {!grouped && (
        <header className="agent-room-agent-head">
          <AgentAvatar avatar={avatar} size={20} state={running ? 'running' : failed ? 'failed' : 'idle'} />
          <strong className="agent-room-agent-name">
            <VisibleText text={authorName} />
          </strong>
          {running && message.text.trim().length > 0 && <span className="agent-room-head-pulse" aria-hidden="true" />}
          {relayedFrom && (
            <button
              type="button"
              className="agent-room-relay-from"
              title={ROOM_COPY.jumpToRelaySource}
              onClick={event => {
                event.stopPropagation()
                onJumpToMessage(relayedFrom.messageId)
              }}>
              <VisibleText text={relayedFrom.gathered ? ROOM_COPY.gatheredRound : ROOM_COPY.relayedFrom(relayedFrom.name)} />
            </button>
          )}
          {remoteBadge && <RoomRemoteBadge badge={remoteBadge} />}
          {engineOverriddenLabel && <span className="agent-room-engine-subtle">{engineOverriddenLabel}</span>}
          <time className="agent-room-time" dateTime={message.at}>
            {shortClock(message.at)}
          </time>
        </header>
      )}

      <div className="agent-room-agent-body">
        <div
          ref={agentBubbleRef}
          className="agent-room-agent-bubble"
          data-surface={surfaceKind}
          data-streaming={running ? 'true' : undefined}
          data-settled-flash={justSettled ? 'true' : undefined}
          data-grouped={grouped ? 'true' : undefined}
          data-failed={failed ? 'true' : undefined}>
          {replyPreview
            && (replyPreview.messageId ? (
              <button
                type="button"
                className="agent-room-quote-inline"
                data-hue={replyPreview.hue}
                aria-label={`${ROOM_COPY.jumpToQuoted}：${replyPreview.speaker} ${replyPreview.text}`}
                title={ROOM_COPY.jumpToQuoted}
                onClick={event => {
                  event.stopPropagation()
                  onJumpToMessage(replyPreview.messageId!)
                }}>
                <span className="agent-room-quote-speaker">
                  <VisibleText text={replyPreview.speaker} />
                </span>
                <span className="agent-room-quote-excerpt">
                  <VisibleText text={replyPreview.text} />
                </span>
              </button>
            ) : (
              <div className="agent-room-quote-inline" data-hue={replyPreview.hue}>
                <span className="agent-room-quote-speaker">
                  <VisibleText text={replyPreview.speaker} />
                </span>
                <span className="agent-room-quote-excerpt">
                  <VisibleText text={replyPreview.text} />
                </span>
              </div>
            ))}
          <div className="message-text agent-room-agent-content">
            {fileSession ? (
              <FileSession.Provider value={fileSession}>
                <FolderOpenContext.Provider value={undefined}>
                  <FileOpenContext.Provider value={onOpenAttachment}>
                    <FileReferences sessionId={fileSession.id} active={running}>
                      {renderedReply}
                    </FileReferences>
                  </FileOpenContext.Provider>
                </FolderOpenContext.Provider>
              </FileSession.Provider>
            ) : (
              renderedReply
            )}
          </div>
        </div>

        {message.delivery && message.delivery.files > 0 && (
          <RoomDeliveryCard
            delivery={message.delivery}
            sessionId={hasSideSession ? message.sideSessionId : undefined}
            {...(remoteInspectTarget ? { inspectTarget: remoteInspectTarget } : {})}
            durationMs={message.durationMs}
            onOpenDiff={onOpenDiff}
          />
        )}

        {referencedSessions && referencedSessions.length > 0 && (
          <RoomSessionRefCards sessions={referencedSessions} align="start" onOpenDiff={onOpenDiff} onOpenSession={onOpenSession} />
        )}

        {(hasSideSession
          || canInspectRemote
          || (retryable && canRetry)
          || remoteCanRetry
          || remoteCanCancel
          || remoteCanRefresh
          || (running && !remote)
          || Boolean(settledDuration)
          || Boolean(message.text)) && (
          <footer className="agent-room-trace-row" data-quiet={quietTrace ? 'true' : undefined}>
            {grouped && (
              <time className="agent-room-time" dateTime={message.at}>
                {shortClock(message.at)}
              </time>
            )}
            {hasSideSession && (
              <button type="button" className="agent-room-trace-btn" onClick={() => onInspectSide(message.sideSessionId!)}>
                <span>{hasSteps ? ROOM_COPY.stepsCount(message.toolCount!) : ROOM_COPY.viewProcess}</span>
                <Icon icon={ChevronRightGlyph} size={12} />
              </button>
            )}
            {!hasSideSession && remoteInspectTarget && (
              <>
                {remoteWaitingApproval && onFocusRemoteDecision && (
                  <button
                    type="button"
                    className="agent-room-trace-btn"
                    data-tone="warn"
                    onClick={() => onFocusRemoteDecision(remote!.hostId, remote!.sessionId!)}>
                    <span>{ROOM_COPY.remoteWaitingApproval}</span>
                    <Icon icon={ChevronRightGlyph} size={12} />
                  </button>
                )}
                <button type="button" className="agent-room-trace-btn" onClick={() => onInspectSide(remoteInspectTarget)}>
                  <span>{hasSteps ? ROOM_COPY.stepsCount(message.toolCount!) : ROOM_COPY.viewProcess}</span>
                  <Icon icon={ChevronRightGlyph} size={12} />
                </button>
              </>
            )}

            {settledDuration && <span className="agent-room-duration-pill">{settledDuration}</span>}

            {running && !remote && canWrite && (
              <button type="button" className="agent-room-subtle-link" onClick={() => onStopMember(author.agentId)}>
                <Icon icon={Square} size={12} />
                <span>{ROOM_COPY.stop}</span>
              </button>
            )}

            {remoteCanCancel && (
              <button
                type="button"
                className="agent-room-subtle-link"
                disabled={remoteStopping}
                onClick={() => onCancelRemoteTurn?.(message)}>
                <Icon icon={Square} size={12} />
                <span>{remoteStopping ? ROOM_COPY.remoteStopping : ROOM_COPY.stop}</span>
              </button>
            )}

            {retryable && canWrite && canRetry && (
              <button type="button" className="agent-room-retry-link" onClick={() => onRetry(message)}>
                <Icon icon={RotateCcw} size={12} />
                <span>{ROOM_COPY.retry}</span>
              </button>
            )}

            {remoteCanRetry && canWrite && (
              <button type="button" className="agent-room-retry-link" onClick={() => onRetryRemoteTurn?.(message)}>
                <Icon icon={RotateCcw} size={12} />
                <span>{ROOM_COPY.retry}</span>
              </button>
            )}

            {remoteCanRefresh && (
              <button type="button" className="agent-room-subtle-link" onClick={() => onRefreshRemoteTurn?.(message)}>
                <Icon icon={RefreshCw} size={12} />
                <span>{ROOM_COPY.remoteRefresh}</span>
              </button>
            )}

            <span className="agent-room-trace-extras">
              {message.text && !running && canWrite && onDecide && (!message.status || message.status === 'completed') && (
                <button type="button" className="agent-room-subtle-link" onClick={() => onDecide(message)}>
                  <Icon icon={NotebookPen} size={12} />
                  <span>{EXCHANGE_COPY.answer}</span>
                </button>
              )}
              {message.text && !running && canWrite && (!message.status || message.status === 'completed') && (
                <TransferAction message={message} roomId={roomId} />
              )}
              {message.text && !running && <CopyButton text={message.text} label={ROOM_COPY.copy} size="xs" />}
              {canWrite && !running && (
                <button type="button" className="agent-room-subtle-link" onClick={() => onReply(message)}>
                  <Icon icon={CornerUpLeft} size={12} />
                  <span>{ROOM_COPY.replyAction}</span>
                </button>
              )}
            </span>
          </footer>
        )}
      </div>
    </article>
  )
}, areAgentRoomMessageRowPropsEqual)

/** Read geometry only at rest or when leaving. A dispatch group and a windowed-out row have the same key as their slot. */
function roomReading(el: HTMLElement, stream: HTMLElement, firstId: string): RoomReading {
  const top = el.getBoundingClientRect().top
  const rows = stream.children
  let from = 0
  let to = rows.length
  while (from < to) {
    const mid = (from + to) >>> 1
    if (rows[mid].getBoundingClientRect().bottom <= top) from = mid + 1
    else to = mid
  }
  const row = rows[from]
  const key = row?.getAttribute('data-room-block') ?? row?.getAttribute('data-room-block-slot')
  return {
    top: el.scrollTop,
    firstId,
    ...(row && key ? { block: { key, offset: row.getBoundingClientRect().top - top } } : {}),
  }
}

function positionInRoom(el: HTMLElement, stream: HTMLElement, saved: RoomReading, firstId: string) {
  if (saved.block) {
    const key = CSS.escape(saved.block.key)
    const row = stream.querySelector(`[data-room-block="${key}"], [data-room-block-slot="${key}"]`)
    if (row) return el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.block.offset
  }
  return firstId === saved.firstId ? saved.top : undefined
}

export function AgentRoomView({
  shell,
  roomId,
  active = true,
  onBack,
}: {
  shell: ShellState
  roomId: string
  active?: boolean
  onBack: () => void
}) {
  const api = useApi()
  const { snapshot, catalog, phone, connection } = shell
  const locale = useLocale()
  const connected = connection === 'connected'
  const canWrite = shell.access.scopes.has('run') && connected
  const { detail, loading, loadingOlder, error, syncError, dismissSyncError, missing, setDetail, reload, loadOlder } = useAgentRoomDetail(
    snapshot,
    roomId,
    connected,
  )
  const snapshotRoom = useMemo(() => snapshot.agentRooms?.find(r => r.id === roomId), [snapshot.agentRooms, roomId])
  useRoomOpenedMark(
    snapshotRoom ?? detail?.room,
    active !== false
      && shell.appFocused
      && !missing
      && !loading
      && !error
      && detail?.room.id === roomId
      && !shell.settings
      && (shell.access.legacy || shell.access.scopes.has('view')),
    connected,
  )

  const [drawerTarget, setDrawerTarget] = useState<RoomInspectTarget | undefined>(undefined)
  const [drawerTab, setDrawerTab] = useState<RoomDrawerMode>()
  const [exchange, setExchange] = useState<ExchangeOrigin>()
  const [workSource, setWorkSource] = useState<AgentRoomMessage>()
  const [recordSource, setRecordSource] = useState<AgentRoomMessage>()
  const collaborationOn = shell.catalog?.features?.roomCollaboration === true
  const roomGitHubLinkScope = useMemo(
    () => ({
      roomId,
      enabled: shell.catalog?.features?.githubLinkSummaries === true,
      avatars: shell.catalog?.features?.githubAvatars === true,
    }),
    [roomId, shell.catalog?.features?.githubLinkSummaries, shell.catalog?.features?.githubAvatars],
  )
  const roundRef = useRef<HTMLDivElement>(null)
  const openRound = () => {
    setDrawerTarget(undefined)
    setDrawerTab('round')
  }
  const responseDrafts = useResponseDrafts(
    snapshot,
    active && collaborationOn && shell.access.scopes.has('run') ? snapshotRoom : undefined,
    detail,
  )
  const openExchange = useStableCallback((origin: ExchangeOrigin) => setExchange(origin))
  const handleDecide = useStableCallback((msg: AgentRoomMessage) => openExchange({ kind: 'decision', question: msg }))
  const [drawerMountedRoomId, setDrawerMountedRoomId] = useState<string | null>(null)
  const lastDrawerTabRef = useRef<RoomDrawerMode>('files')
  const lastDrawerTargetRef = useRef<RoomInspectTarget | undefined>(undefined)
  if (drawerTab !== undefined) {
    lastDrawerTabRef.current = drawerTab
    lastDrawerTargetRef.current = drawerTarget
  }
  const closeDrawer = useCallback(() => {
    setDrawerTab(undefined)
    setDrawerTarget(undefined)
  }, [])
  const [confirmDelete, setConfirmDelete] = useState(false)
  const computersView = useComputers()
  const computersBridge = shellComputers()
  const canProxyRemote = computersBridge !== null && !currentShell()?.remote

  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  // AgentsPage keys this view by authority and room. Only the composer subscribes to typing.
  const [store] = useState(() => roomDraftFor(storageScope(api), snapshot.device.id, roomId, snapshotAuthority(snapshot)))
  const quoteTarget = useSyncExternalStore(store.subscribe, store.readQuote, store.readQuote)
  const setReplyTarget = store.setQuote
  const replyTarget = quoteTarget
  const quickReplies =
    collaborationOn && shell.catalog?.features?.roomQuestionReplies === true && shell.catalog.features.collaborationReceipts === true
  if (recordSource && (!active || !shell.access.scopes.has('run'))) setRecordSource(undefined)
  const pending = useSyncExternalStore(store.subscribe, store.readPending, store.readPending)
  const optimisticMsg = useMemo(() => {
    const message = pending?.send?.message
    if (!message) return null
    return pending?.sending && message.status !== 'sending' ? { ...message, status: 'sending' as const } : message
  }, [pending])
  const [optimisticBoundAgents, setOptimisticBoundAgents] = useState<CustomAgentSummary[]>([])
  const [stoppingRemoteIds, setStoppingRemoteIds] = useState<ReadonlySet<string>>(() => new Set())
  const [retryingRoomAgents, setRetryingRoomAgents] = useState<ReadonlySet<string>>(() => new Set())
  const controlInFlightRef = useRef(new Set<string>())

  const scrollRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<AgentRoomComposerHandle>(null)
  const pinnedRoomRef = useRef<string | null>(null)
  const restoring = useRef<RoomReading | undefined>(undefined)
  const lastSend = useRef(optimisticMsg?.requestId)
  const followBottomRef = useRef(true)
  const prependAnchorRef = useRef<{ firstId: string; height: number; top: number } | null>(null)
  const readerIntentUntilRef = useRef(0)
  const pointerHeldRef = useRef(false)
  const touchHeldRef = useRef(false)
  const writtenTopRef = useRef<number | null>(null)
  const smoothJumpUntilRef = useRef(0)
  const followRafRef = useRef(0)
  const [away, setAway] = useState(false)
  const [anchoredMessage, setAnchoredMessage] = useState<{ id: string; seq: number } | null>(null)
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const anchorSeqRef = useRef(0)
  const pendingAnchorRef = useRef<string | null>(null)

  const baseRoomAgents = useMemo(
    () => roomAgentsOf({ customAgents: snapshot.customAgents, generalAgent: snapshot.generalAgent }),
    [snapshot.customAgents, snapshot.generalAgent],
  )
  const allRoomAgents = useMemo(() => {
    if (!optimisticBoundAgents.length) return baseRoomAgents
    const existingIds = new Set(baseRoomAgents.map(a => a.id))
    const extras = optimisticBoundAgents.filter(a => !existingIds.has(a.id))
    return extras.length ? [...baseRoomAgents, ...extras] : baseRoomAgents
  }, [baseRoomAgents, optimisticBoundAgents])
  useEffect(() => {
    if (!optimisticBoundAgents.length) return
    const existingIds = new Set(baseRoomAgents.map(a => a.id))
    if (optimisticBoundAgents.some(a => existingIds.has(a.id))) {
      setOptimisticBoundAgents(prev => prev.filter(a => !existingIds.has(a.id)))
    }
  }, [baseRoomAgents, optimisticBoundAgents])
  const handleAgentBound = useStableCallback((agent: CustomAgentSummary) => {
    setOptimisticBoundAgents(prev => (prev.some(a => a.id === agent.id) ? prev : [...prev, agent]))
  })
  const agentById = useMemo(() => new Map(allRoomAgents.map(a => [a.id, a])), [allRoomAgents])
  const workspaces = useMemo(() => (catalog?.workspaces ?? []).filter(w => w.id !== 'default'), [catalog?.workspaces])
  const workspaceNameById = useMemo(() => new Map((catalog?.workspaces ?? []).map(w => [w.id, w.name])), [catalog?.workspaces])
  const readyHarnesses = useMemo(() => (catalog?.harnesses ?? []).filter(h => h.status === 'ready'), [catalog?.harnesses])
  const taskById = useMemo(() => new Map(snapshot.tasks.map(t => [t.id, t])), [snapshot.tasks])

  useRemoteRoomRefresh(detail, computersView?.computers, computersBridge, () => {
    void shell.refresh()
  })

  const room = detail?.room
  const memberById = useMemo(() => new Map((detail?.members ?? []).map(m => [m.agentId, m])), [detail?.members])
  const memberIds = useMemo(() => new Set(memberById.keys()), [memberById])
  const projectName = useMemo(
    () => (room?.workspaceId ? workspaces.find(w => w.id === room.workspaceId)?.name : undefined),
    [room?.workspaceId, workspaces],
  )

  const defaultResponder = useMemo(() => defaultRoomResponder(detail, allRoomAgents), [detail, allRoomAgents])
  // Keyed by the rule's own values, so streaming updates never hand the composer a new object.
  const roomRules = room?.replies !== undefined
  const replyMode = room?.replies?.mode
  const replyAgentId = room?.replies?.agentId
  const roomMembers = detail?.members
  const defaultReply = useMemo(
    () =>
      roomDefaultReply(
        replyMode && { mode: replyMode, ...(replyAgentId ? { agentId: replyAgentId } : {}) },
        roomMembers ?? [],
        allRoomAgents,
        quoteTarget,
      ),
    [replyMode, replyAgentId, roomMembers, allRoomAgents, quoteTarget],
  )
  const fileSearchHarnessId = useMemo(
    () =>
      (defaultResponder && !defaultResponder.workComputer ? defaultResponder.harnessId : undefined) ?? readyHarnesses[0]?.id ?? 'standard',
    [defaultResponder, readyHarnesses],
  )

  useEffect(() => {
    if (!pending || detail?.room.id !== roomId || !hasRoomReceipt(detail.messages, pending.requestId, snapshot.device.id)) return
    if (store.finish(pending.requestId) && pending.send?.input.attachmentIds?.length) clearAttachmentTray(api, 'room:' + roomId)
  }, [api, detail, pending, store, roomId, snapshot.device.id])

  const firstMessageId = detail?.messages[0]?.id ?? ''
  const lastMessage = detail?.messages.at(-1)
  const messageCount = (detail?.messages.length ?? 0) + (optimisticMsg ? 1 : 0)
  const scrollStamp = `${roomId}:${firstMessageId}:${detail?.messages.length ?? 0}:${optimisticMsg?.id ?? ''}:${lastMessage?.text.length ?? 0}:${lastMessage?.attachments?.length ?? 0}`

  const writeRoomScrollTop = useCallback((el: HTMLDivElement, top: number) => {
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight)
    const bounded = Math.max(0, Math.min(top, maxTop))
    if (Math.abs(el.scrollTop - bounded) < 0.75) return
    el.scrollTop = bounded
    writtenTopRef.current = el.scrollTop
  }, [])

  /** Coalesces streaming scroll-follow writes to at most one rAF per frame, avoiding forced synchronous layout in commit. */
  const scheduleFollowBottom = useCallback(() => {
    if (!followBottomRef.current || followRafRef.current) return
    const run = () => {
      followRafRef.current = 0
      const el = scrollRef.current
      if (!el || !followBottomRef.current || el.clientHeight <= 0) return
      writeRoomScrollTop(el, el.scrollHeight)
    }
    if (typeof requestAnimationFrame === 'function') {
      followRafRef.current = requestAnimationFrame(run)
    } else {
      run()
    }
  }, [writeRoomScrollTop])

  useEffect(() => {
    return () => {
      if (followRafRef.current && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(followRafRef.current)
        followRafRef.current = 0
      }
    }
  }, [roomId])

  const handleLoadOlder = useStableCallback(async (limit?: number) => {
    const el = scrollRef.current
    const firstId = detail?.messages[0]?.id
    if (el && firstId) {
      prependAnchorRef.current = { firstId, height: el.scrollHeight, top: el.scrollTop }
    }
    await loadOlder(limit)
  })

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current
    pendingAnchorRef.current = null
    restoring.current = undefined
    store.savePosition(undefined)
    smoothJumpUntilRef.current = 0
    followBottomRef.current = true
    readerIntentUntilRef.current = 0
    pointerHeldRef.current = false
    touchHeldRef.current = false
    setAway(false)
    if (el) writeRoomScrollTop(el, el.scrollHeight)
  }, [store, writeRoomScrollTop])

  const scrollAndHighlightMessage = useCallback(
    (targetId: string): boolean => {
      const scroller = scrollRef.current
      const stream = streamRef.current
      if (!scroller || !stream) return false
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(targetId) : targetId.replace(/"/gu, '\\"')
      const targetEl = stream.querySelector<HTMLElement>(`[data-room-message-id="${escaped}"]`)
      if (!targetEl) return false
      targetEl.tabIndex = -1
      targetEl.focus({ preventScroll: true })
      followBottomRef.current = false
      readerIntentUntilRef.current = performance.now() + 2000
      const scrollerRect = scroller.getBoundingClientRect()
      const targetRect = targetEl.getBoundingClientRect()
      const targetCenter = targetRect.top - scrollerRect.top + scroller.scrollTop + targetRect.height / 2
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const nextTop = Math.max(0, Math.min(maxTop, Math.round(targetCenter - scroller.clientHeight / 2)))
      if (motionAllowed() && typeof scroller.scrollTo === 'function') {
        smoothJumpUntilRef.current = performance.now() + 900
        scroller.scrollTo({ top: nextTop, behavior: 'smooth' })
        writtenTopRef.current = nextTop
      } else {
        smoothJumpUntilRef.current = 0
        writeRoomScrollTop(scroller, nextTop)
      }
      setAway(maxTop - nextTop > 40)
      if (anchorTimerRef.current) clearTimeout(anchorTimerRef.current)
      anchorSeqRef.current += 1
      const seq = anchorSeqRef.current
      setAnchoredMessage(null)
      requestAnimationFrame(() => {
        if (anchorSeqRef.current !== seq) return
        setAnchoredMessage({ id: targetId, seq })
      })
      anchorTimerRef.current = setTimeout(() => {
        anchorTimerRef.current = null
        setAnchoredMessage(cur => (cur?.seq === seq ? null : cur))
      }, 1700)
      return true
    },
    [writeRoomScrollTop],
  )

  const [expandedRounds, setExpandedRounds] = useState<ReadonlySet<string>>(() => new Set())
  const expandedRoundsRef = useRef(expandedRounds)
  expandedRoundsRef.current = expandedRounds
  const foldedRoundByMsgIdRef = useRef<ReadonlyMap<string, string>>(new Map())

  const toggleFoldRound = useStableCallback((roundId: string) => {
    setExpandedRounds(prev => {
      const next = new Set(prev)
      if (next.has(roundId)) next.delete(roundId)
      else next.add(roundId)
      return next
    })
  })

  const ensureMessageBlockMountedRef = useRef<(messageId: string) => boolean>(() => false)

  const handleJumpToMessage = useStableCallback((targetId: string) => {
    if (!targetId) return
    pendingAnchorRef.current = null
    ensureMessageBlockMountedRef.current(targetId)
    const foldedRoundId = foldedRoundByMsgIdRef.current.get(targetId)
    if (foldedRoundId && !expandedRoundsRef.current.has(foldedRoundId)) {
      pendingAnchorRef.current = targetId
      setExpandedRounds(prev => new Set(prev).add(foldedRoundId))
      return
    }
    if (scrollAndHighlightMessage(targetId)) return
    if (detail?.hasOlder) {
      // A file or quote may be older than several normal pages. Fetch the remaining bounded gap in one request.
      pendingAnchorRef.current = targetId
      void handleLoadOlder(AGENT_ROOM_LIMITS.messages)
      return
    }
    shell.setToast({ text: ROOM_COPY.quotedUnavailable, tone: 'ok' })
  })

  useEffect(() => {
    const pending = pendingAnchorRef.current
    if (!pending || !detail || detail.room.id !== roomId || loadingOlder) return
    // Mount a newly paged-in block or newly expanded round outside React's commit, before measuring and focusing its message.
    const frame = requestAnimationFrame(() => {
      if (pendingAnchorRef.current !== pending) return
      pendingAnchorRef.current = null
      ensureMessageBlockMountedRef.current(pending)
      if (!scrollAndHighlightMessage(pending)) shell.setToast({ text: ROOM_COPY.quotedUnavailable, tone: 'ok' })
    })
    return () => cancelAnimationFrame(frame)
  }, [detail, roomId, loadingOlder, expandedRounds, scrollAndHighlightMessage, shell.setToast])

  const handleLocateFile = useStableCallback((messageId: string) => {
    if (phone || shell.drawerMode) {
      closeDrawer()
      requestAnimationFrame(() => handleJumpToMessage(messageId))
    } else handleJumpToMessage(messageId)
  })

  useEffect(() => {
    pendingAnchorRef.current = null
    setAnchoredMessage(null)
    setExpandedRounds(new Set())
    return () => {
      if (anchorTimerRef.current) {
        clearTimeout(anchorTimerRef.current)
        anchorTimerRef.current = null
      }
    }
  }, [roomId])

  const hasDetail = detail !== undefined
  const detailMatchesRoom = detail?.room.id === roomId
  const roomFocus = shell.route.entry === 'agents' && shell.route.roomId === roomId ? shell.route.roomFocus : undefined
  const handledFocusSeqRef = useRef(0)
  const focusTargetReady = Boolean(
    roomFocus
    && detailMatchesRoom
    && (detail.messages.some(m => m.id === roomFocus.messageId)
      || (!loading && (!snapshotRoom || detail.room.revision >= snapshotRoom.revision))),
  )
  useEffect(() => {
    if (!active || !roomFocus || !focusTargetReady || handledFocusSeqRef.current === roomFocus.seq) return
    const seq = roomFocus.seq
    const messageId = roomFocus.messageId
    const frame = requestAnimationFrame(() => {
      handledFocusSeqRef.current = seq
      handleJumpToMessage(messageId)
    })
    return () => cancelAnimationFrame(frame)
  }, [active, roomFocus, focusTargetReady, handleJumpToMessage])

  // Activity may hide the page before cleanup. Capture the last visible anchor at scroll end as well.
  const rememberReading = useStableCallback(() => {
    const el = scrollRef.current
    const stream = streamRef.current
    if (!el || !stream || !el.clientHeight || restoring.current || !store.current()) return
    store.savePosition(followBottomRef.current ? undefined : roomReading(el, stream, firstMessageId))
  })
  useLayoutEffect(() => {
    if (!active || !detailMatchesRoom) return undefined
    const el = scrollRef.current
    el?.addEventListener('scrollend', rememberReading)
    return () => {
      rememberReading()
      el?.removeEventListener('scrollend', rememberReading)
      pinnedRoomRef.current = null
    }
  }, [active, detailMatchesRoom, rememberReading])

  // Restore an explicit reading position before paint. Only a new send or a deliberate jump returns to the tail.
  useLayoutEffect(() => {
    const el = scrollRef.current
    const stream = streamRef.current
    if (!el || !stream || !active || !detailMatchesRoom) return
    const entering = pinnedRoomRef.current !== roomId
    const sent = !!optimisticMsg && optimisticMsg.requestId !== lastSend.current
    lastSend.current = optimisticMsg?.requestId
    if (entering) {
      pinnedRoomRef.current = roomId
      readerIntentUntilRef.current = 0
      restoring.current = roomFocus && roomFocus.seq !== handledFocusSeqRef.current ? undefined : store.readPosition()
    }
    if (restoring.current && !sent) {
      const top = positionInRoom(el, stream, restoring.current, firstMessageId)
      if (top !== undefined) {
        restoring.current = undefined
        followBottomRef.current = false
        setAway(true)
        writeRoomScrollTop(el, top)
        return
      }
      if (entering && detail.hasOlder) {
        followBottomRef.current = false
        void loadOlder(AGENT_ROOM_LIMITS.messages)
        return
      }
      if (loadingOlder) return
      restoring.current = undefined
      jumpToLatest()
      return
    }
    if (entering || sent) {
      jumpToLatest()
      return
    }
    const anchor = prependAnchorRef.current
    if (anchor && firstMessageId && firstMessageId !== anchor.firstId) {
      prependAnchorRef.current = null
      const delta = el.scrollHeight - anchor.height
      if (delta > 0) writeRoomScrollTop(el, anchor.top + delta)
    }
  }, [
    roomId,
    detailMatchesRoom,
    firstMessageId,
    optimisticMsg,
    active,
    store,
    roomFocus,
    detail?.hasOlder,
    loadingOlder,
    loadOlder,
    writeRoomScrollTop,
    jumpToLatest,
  ])

  // Ongoing streaming / message-append follow-pinning runs in a coalesced rAF instead of forcing synchronous layout per tick.
  useEffect(() => {
    if (!detailMatchesRoom || !followBottomRef.current) return
    scheduleFollowBottom()
  }, [scrollStamp, detailMatchesRoom, scheduleFollowBottom])

  useHeldWidth(scrollRef)

  // Keep bottom pinned across late-loading images, attachment cards, and composer resizes via rAF-coalesced ResizeObserver.
  useEffect(() => {
    const scroller = scrollRef.current
    const stream = streamRef.current
    if (!scroller || !stream || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (scrollRef.current !== scroller || !followBottomRef.current) return
      if (scroller.clientHeight <= 0) return
      scheduleFollowBottom()
    })
    observer.observe(scroller)
    observer.observe(stream, { box: 'border-box' })
    return () => observer.disconnect()
  }, [roomId, hasDetail, scheduleFollowBottom])

  // Track visible/nearby rows (`data-drawn`) and stamp real measured height onto far-offscreen settled rows so
  // `content-visibility: auto` skips offscreen paint without causing 140px scrollbar/height jumps.
  useEffect(() => {
    const scroller = scrollRef.current
    const stream = streamRef.current
    if (!scroller || !stream || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const el = entry.target as HTMLElement
          if (!entry.isIntersecting && el.hasAttribute('data-drawn') && el.hasAttribute('data-settled')) {
            const height = entry.boundingClientRect.height
            if (height > 0) el.style.containIntrinsicBlockSize = `auto ${height}px`
          }
          el.toggleAttribute('data-drawn', entry.isIntersecting)
        }
      },
      { root: scroller, rootMargin: '600px 0px' },
    )
    const observe = (node: Node) => {
      if (node instanceof HTMLElement && node.matches('[data-room-message-id], [data-room-block]')) io.observe(node)
    }
    for (const child of stream.children) observe(child)
    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(mutations => {
            for (const change of mutations) {
              for (const node of change.removedNodes) if (node instanceof HTMLElement) io.unobserve(node)
              for (const node of change.addedNodes) observe(node)
            }
          })
        : null
    mo?.observe(stream, { childList: true })
    return () => {
      mo?.disconnect()
      io.disconnect()
    }
  }, [roomId, hasDetail])

  useEffect(() => {
    const releasePointer = () => {
      if (!pointerHeldRef.current) return
      pointerHeldRef.current = false
      readerIntentUntilRef.current = performance.now() + 120
    }
    const releaseTouch = () => {
      if (!touchHeldRef.current) return
      touchHeldRef.current = false
      readerIntentUntilRef.current = performance.now() + 900
    }
    window.addEventListener('pointerup', releasePointer)
    window.addEventListener('pointercancel', releasePointer)
    window.addEventListener('touchend', releaseTouch)
    window.addEventListener('touchcancel', releaseTouch)
    return () => {
      window.removeEventListener('pointerup', releasePointer)
      window.removeEventListener('pointercancel', releasePointer)
      window.removeEventListener('touchend', releaseTouch)
      window.removeEventListener('touchcancel', releaseTouch)
    }
  }, [])

  const handleTimelineScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el || pinnedRoomRef.current !== roomId || el.clientHeight <= 0) return
    if (writtenTopRef.current !== null && Math.abs(el.scrollTop - writtenTopRef.current) < 1) {
      writtenTopRef.current = null
      return
    }
    writtenTopRef.current = null
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const readerActive = pointerHeldRef.current || touchHeldRef.current || performance.now() < readerIntentUntilRef.current
    if (readerActive) restoring.current = undefined
    if (distance <= 24) {
      if (performance.now() < smoothJumpUntilRef.current) return
      if (!followBottomRef.current) {
        followBottomRef.current = true
        store.savePosition(undefined)
        setAway(false)
      }
    } else if (readerActive && distance > 64) {
      followBottomRef.current = false
      setAway(true)
      store.savePosition({ top: el.scrollTop, firstId: firstMessageId })
    }
  }, [roomId, firstMessageId, store])

  const handleTimelineWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0 || event.ctrlKey) return
    readerIntentUntilRef.current = performance.now() + 700
    const el = scrollRef.current
    if (event.deltaY < 0 && el && el.scrollHeight - el.clientHeight > 1) {
      followBottomRef.current = false
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 64) setAway(true)
    }
  }, [])

  const handleTimelinePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.pointerType === 'touch') return
    const el = event.currentTarget
    const rect = el.getBoundingClientRect()
    const onScrollbar = event.clientX >= rect.left + el.clientLeft + el.clientWidth
    if (event.target === el || onScrollbar) pointerHeldRef.current = true
  }, [])

  const handleTimelineTouchStart = useCallback(() => {
    touchHeldRef.current = true
  }, [])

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
  // With the cards of members on other computers, which this page shows only where it can answer them.
  const remoteWaitingCount = useMemo(() => {
    if (!detail || !canProxyRemote) return 0
    const waiting = new Set<string>()
    for (const message of detail.messages) {
      const remote = message.author.kind === 'agent' ? message.remote : undefined
      if (remote?.status === 'waiting-approval' && remote.sessionId && isHostId(remote.hostId))
        waiting.add(`${remote.hostId}:${remote.sessionId}`)
    }
    return waiting.size
  }, [detail, canProxyRemote])
  const waitingCount = attentionTasks.length + remoteWaitingCount

  const history = detail?.messages
  const answerProgress = useMemo(
    () => roomAnswerProgress(history ?? [], detail?.room.waiting, agentById),
    [history, detail?.room.waiting, agentById],
  )
  const hasOlder = detail?.hasOlder
  const decidedReplyIds = useMemo(() => {
    const ids = new Set<string>()
    for (const m of history ?? []) {
      if (m.author.kind === 'person' && m.replyToId && (m.plan?.mode === 'decision' || m.plan?.mode === 'answer')) {
        ids.add(m.replyToId)
      }
    }
    return ids
  }, [history])
  const approvalSessionIds = useMemo(() => new Set(snapshot.approvals.map(a => a.sessionId)), [snapshot.approvals])
  const stuckAgentIds = useMemo(() => {
    const set = new Set<string>()
    for (const s of activeSpeakersOf(detail?.room)) {
      if (s.stuck) set.add(s.agentId)
    }
    return set
  }, [detail?.room])
  // Reminder-only updates have no effect on the transcript or its window of visible rows.
  const timelineDerived = useMemo(() => {
    const messages = history ? mergeOptimisticRoomMessages(history, optimisticMsg) : []
    const rawBlocks = groupRoomTimeline(messages)
    const displayBlocks = foldRoomTimelineRounds(rawBlocks, {
      taskById,
      approvalSessionIds,
      stuckAgentIds,
      ...(anchoredMessage?.id ? { anchoredMessageId: anchoredMessage.id } : {}),
    })
    const messageById = new Map(messages.map(m => [m.id, m]))
    let latestAgentIdx = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.author.kind === 'agent') {
        latestAgentIdx = i
        break
      }
    }
    const agentSlice = { customAgents: snapshot.customAgents, generalAgent: snapshot.generalAgent }
    const previewOf = (msg: AgentRoomMessage | undefined): QuotedPreview | undefined => {
      if (!msg) return undefined
      if (msg.author.kind === 'person') return { messageId: msg.id, speaker: ROOM_COPY.you, text: cachedReplyExcerpt(msg) }
      if (msg.author.kind === 'agent') {
        const info = agentById.get(msg.author.agentId) ?? findAgent(agentSlice, msg.author.agentId)
        return {
          messageId: msg.id,
          speaker: info?.name ?? msg.author.agentName ?? 'Agent',
          text: cachedReplyExcerpt(msg),
          hue: info?.avatar.hue,
        }
      }
      return undefined
    }
    const replyPreviewByMsgId = new Map<string, QuotedPreview>()
    const relayedFromByMsgId = new Map<string, { name: string; messageId: string; gathered?: boolean }>()
    const remoteBadgeByMsgId = new Map<string, RoomComputerBadge>()
    const referencedSessionsByMsgId = new Map<string, Array<{ task: TaskSummary; projectName?: string }>>()
    const surfaceKindByMsgId = new Map<string, RoomAgentSurfaceKind>()
    const groupedByMsgId = new Map<string, boolean>()
    const timeDividerByMsgId = new Map<string, string>()
    const resumableHoldIds = new Set<string>()
    const foldedRoundByMsgId = new Map<string, string>()

    for (const block of displayBlocks) {
      if (block.kind !== 'fold') continue
      for (const inner of [...block.beforeBlocks, ...block.afterBlocks]) {
        if (inner.kind === 'dispatch') {
          for (const entry of inner.messages) foldedRoundByMsgId.set(entry.message.id, block.roundId)
        } else {
          foldedRoundByMsgId.set(inner.message.id, block.roundId)
        }
      }
    }

    let prevBlockMsg: AgentRoomMessage | undefined
    for (const block of rawBlocks) {
      if (block.kind === 'dispatch') {
        prevBlockMsg = undefined
        continue
      }
      const msg = block.message
      const showDivider = msg.author.kind !== 'system' && shouldShowRoomTimeDivider(prevBlockMsg?.at, msg.at)
      if (showDivider) {
        const label = formatRoomTimeDivider(msg.at)
        if (label) timeDividerByMsgId.set(msg.id, label)
        groupedByMsgId.set(msg.id, false)
      } else {
        groupedByMsgId.set(msg.id, isGroupedRoomContinuation(prevBlockMsg, msg))
      }
      prevBlockMsg = msg.author.kind === 'system' ? undefined : msg
    }

    const batchAgentsByTrigger = indexRoomBatchAgents(messages)
    let lastNonDecisionPersonIdx = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!
      if (m.author.kind === 'person' && m.plan?.mode !== 'decision') {
        lastNonDecisionPersonIdx = i
        break
      }
    }

    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!
      if (i > lastNonDecisionPersonIdx && msg.author.kind === 'system' && isResumableRoomSystemHold(messages, i)) {
        resumableHoldIds.add(msg.id)
      }
      if (msg.replyToId) {
        const q = previewOf(messageById.get(msg.replyToId))
        if (q) {
          replyPreviewByMsgId.set(msg.id, q)
        } else if (hasOlder) {
          replyPreviewByMsgId.set(msg.id, {
            messageId: msg.replyToId,
            speaker: ROOM_COPY.earlierMessage,
            text: ROOM_COPY.jumpToQuoted,
          })
        }
      }
      if (msg.author.kind === 'agent') {
        surfaceKindByMsgId.set(msg.id, cachedRoomSurfaceKind(msg))
        const info = agentById.get(msg.author.agentId) ?? findAgent(agentSlice, msg.author.agentId)
        // A turn another member's @ or hand-back started says so: the person sees why this member is answering.
        const source = msg.triggerMessageId ? messageById.get(msg.triggerMessageId) : undefined
        if (source?.author.kind === 'agent') {
          if (isRoomGatherReply(messages, msg, messageById, batchAgentsByTrigger)) {
            relayedFromByMsgId.set(msg.id, {
              name: info?.name ?? msg.author.agentName ?? 'Agent',
              messageId: source.id,
              gathered: true,
            })
          } else {
            const sourceInfo = agentById.get(source.author.agentId) ?? findAgent(agentSlice, source.author.agentId)
            relayedFromByMsgId.set(msg.id, { name: sourceInfo?.name ?? source.author.agentName ?? 'Agent', messageId: source.id })
          }
        }
        const hostId = msg.remote?.hostId ?? info?.workComputer?.hostId
        if (hostId) {
          const badge = computerBadgeOf(hostId, computersView?.computers)
          if (badge) remoteBadgeByMsgId.set(msg.id, badge)
        }
      }
      const rawRefIds = cachedRawReferencedSessionIds(msg)
      if (rawRefIds.length > 0) {
        const items: Array<{ task: TaskSummary; projectName?: string }> = []
        for (const sid of rawRefIds) {
          const refTask = taskById.get(sid)
          if (!isRoomCodeReference(refTask)) continue
          const proj = refTask.workspaceId ? workspaceNameById.get(refTask.workspaceId) : undefined
          items.push({ task: refTask, ...(proj ? { projectName: proj } : {}) })
        }
        if (items.length) referencedSessionsByMsgId.set(msg.id, items)
      }
    }
    return {
      messages,
      timelineBlocks: displayBlocks,
      latestAgentIdx,
      replyPreviewByMsgId,
      relayedFromByMsgId,
      remoteBadgeByMsgId,
      referencedSessionsByMsgId,
      surfaceKindByMsgId,
      groupedByMsgId,
      timeDividerByMsgId,
      resumableHoldIds,
      foldedRoundByMsgId,
    }
  }, [
    history,
    hasOlder,
    optimisticMsg,
    agentById,
    snapshot.customAgents,
    snapshot.generalAgent,
    computersView?.computers,
    taskById,
    approvalSessionIds,
    stuckAgentIds,
    anchoredMessage?.id,
    workspaceNameById,
    locale,
  ])
  foldedRoundByMsgIdRef.current = timelineDerived.foldedRoundByMsgId

  const replyBanner = useMemo<QuotedPreview | undefined>(() => {
    if (!replyTarget) return undefined
    const excerpt = cachedReplyExcerpt(replyTarget)
    if (replyTarget.author.kind === 'person') return { messageId: replyTarget.id, speaker: ROOM_COPY.you, text: excerpt }
    if (replyTarget.author.kind === 'agent') {
      const info = agentById.get(replyTarget.author.agentId) ?? findAgent(snapshot, replyTarget.author.agentId)
      return {
        messageId: replyTarget.id,
        speaker: info?.name ?? replyTarget.author.agentName ?? 'Agent',
        text: excerpt,
        hue: info?.avatar.hue,
      }
    }
    return undefined
  }, [replyTarget, agentById, snapshot, locale])

  const roomBlockKeys = useMemo(
    () =>
      timelineDerived.timelineBlocks.map((block: RoomDisplayBlock) =>
        block.kind === 'fold'
          ? `fold:${block.roundId}`
          : block.kind === 'dispatch'
            ? `dispatch:${block.groupId}`
            : roomMessageKey(block.message),
      ),
    [timelineDerived.timelineBlocks],
  )
  const blockKeyByMsgId = useMemo(() => {
    const map = new Map<string, string>()
    const recordInner = (inner: RoomTimelineBlock, key: string) => {
      if (inner.kind === 'dispatch') {
        for (const entry of inner.messages) map.set(entry.message.id, key)
      } else {
        map.set(inner.message.id, key)
      }
    }
    for (const block of timelineDerived.timelineBlocks) {
      if (block.kind === 'fold') {
        const key = `fold:${block.roundId}`
        for (const inner of block.beforeBlocks) recordInner(inner, key)
        for (const inner of block.featuredBlocks) recordInner(inner, key)
        for (const inner of block.afterBlocks) recordInner(inner, key)
      } else if (block.kind === 'dispatch') {
        const key = `dispatch:${block.groupId}`
        for (const entry of block.messages) map.set(entry.message.id, key)
      } else {
        map.set(block.message.id, roomMessageKey(block.message))
      }
    }
    return map
  }, [timelineDerived.timelineBlocks])
  const roomKeepKeys = useMemo(() => {
    const keep: string[] = []
    // The anchor can arrive after the first render when an older page is fetched.
    const restoreKey = store.readPosition()?.block?.key
    if (restoreKey) keep.push(restoreKey)
    if (anchoredMessage) {
      const anchoredKey = blockKeyByMsgId.get(anchoredMessage.id)
      if (anchoredKey) keep.push(anchoredKey)
    }
    const blockHasUnsettled = (b: RoomTimelineBlock): boolean =>
      b.kind === 'dispatch'
        ? b.messages.some(entry => isUnsettledLocalRoomStatus(entry.message.status))
        : isUnsettledLocalRoomStatus(b.message.status)
    for (const block of timelineDerived.timelineBlocks) {
      if (block.kind === 'fold') {
        if (
          block.autoExpand
          || block.beforeBlocks.some(blockHasUnsettled)
          || block.featuredBlocks.some(blockHasUnsettled)
          || block.afterBlocks.some(blockHasUnsettled)
        ) {
          keep.push(`fold:${block.roundId}`)
        }
      } else if (block.kind === 'dispatch') {
        if (blockHasUnsettled(block)) keep.push(`dispatch:${block.groupId}`)
      } else if (isUnsettledLocalRoomStatus(block.message.status)) {
        keep.push(roomMessageKey(block.message))
      }
    }
    return keep
  }, [anchoredMessage, blockKeyByMsgId, timelineDerived.timelineBlocks, store])
  const blockWindow = useRoomBlockWindow({
    scroller: scrollRef,
    roomId,
    keys: roomBlockKeys,
    keepKeys: roomKeepKeys,
    enabled: Boolean(detail),
  })
  ensureMessageBlockMountedRef.current = (messageId: string) => {
    const key = blockKeyByMsgId.get(messageId)
    return key ? blockWindow.ensureKeyMounted(key) : false
  }

  const [previewAttachment, setPreviewAttachment] = useState<{ target: FileOpenTarget; hostId?: string } | null>(null)
  /** A room change that stops members or drops their sessions, held until the person confirms it. */
  const [pendingChange, setPendingChange] = useState<
    | { kind: 'project'; workspaceId: string | null }
    | { kind: 'worktree'; next: boolean }
    | { kind: 'remove'; agentId: string; name: string }
    | null
  >(null)
  const handleOpenAttachment = useStableCallback((target: ContextFileOpenTarget, hostId?: string) => {
    if ('sessionId' in target) setPreviewAttachment({ target, ...(hostId ? { hostId } : {}) })
  })
  const decision = shell.route.entry === 'agents' ? shell.route.roomDecision : undefined
  useLayoutEffect(() => {
    if (!decision) return
    closeDrawer()
    setPreviewAttachment(null)
  }, [decision, closeDrawer])

  const insertStarterMention = useStableCallback((agentName: string) => {
    composerRef.current?.insertStarterMention(agentName)
  })

  const fillGenerativeUiPrompt = useStableCallback((prompt: string) => {
    composerRef.current?.setDraftText(prompt, true)
    requestAnimationFrame(() => composerRef.current?.focus())
  })
  const shellPreviews = currentShell()?.previews
  const canRunWidgetScripts = shell.access.local && shellPreviews?.protocolVersion === 1 && shellPreviews?.widgets === true
  const widgetShellNeedsRestart =
    shell.access.local && shellPreviews?.protocolVersion === 1 && shellPreviews?.htmlScripts === true && !shellPreviews?.widgets
  const generativeUiActions = useMemo<GenerativeUiActions>(
    () => ({
      canWrite,
      canRunWidgetScripts,
      ...(widgetShellNeedsRestart ? { widgetShellNeedsRestart: true } : {}),
      ...(canWrite ? { fillPrompt: fillGenerativeUiPrompt } : {}),
    }),
    [canWrite, canRunWidgetScripts, widgetShellNeedsRestart, fillGenerativeUiPrompt],
  )

  const handleClearReply = useStableCallback(() => {
    setReplyTarget(null)
  })

  const saveTitle = async () => {
    setEditingTitle(false)
    if (!detail || !canWrite) return
    const next = titleDraft.trim()
    if (!next || next === detail.room.title) return
    try {
      const updated = await renameAgentRoom(api, detail.room.id, detail.room.revision, next)
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  // Switching the project or the worktree mode stops every member that is answering and starts each one in a new
  // session, so it is confirmed whenever there is a session or a running turn to lose.
  const roomHasSessions = Boolean(detail?.members.some(member => member.sessionId) || activeSpeakersOf(detail?.room).length > 0)
  const requestSwitchProject = (workspaceId: string | null) => {
    if (!detail || !canWrite || (workspaceId ?? undefined) === detail.room.workspaceId) return
    if (roomHasSessions) setPendingChange({ kind: 'project', workspaceId })
    else void switchProject(workspaceId)
  }
  const requestToggleWorktree = (next: boolean) => {
    if (!detail || !canWrite || next === detail.room.worktree) return
    if (roomHasSessions) setPendingChange({ kind: 'worktree', next })
    else void toggleWorktree(next)
  }

  // `confirmed`: asked from the confirmation dialog, which shows a refusal itself and stays open for another try, so
  // the failure goes back to it and no toast is raised behind it.
  const switchProject = async (workspaceId: string | null, confirmed = false) => {
    if (!detail || !canWrite) return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, { baseRevision: detail.room.revision, workspaceId })
      setDetail(updated)
      shell.setToast({ text: ROOM_COPY.projectSwitched, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      if (confirmed) throw new MessageError(errorMessage(cause), { cause })
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const toggleWorktree = async (next: boolean, confirmed = false) => {
    if (!detail || !canWrite || next === detail.room.worktree) return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, { baseRevision: detail.room.revision, worktree: next })
      setDetail(updated)
      shell.setToast({ text: next ? ROOM_COPY.worktreeSwitchedOn : ROOM_COPY.worktreeSwitchedOff, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      if (confirmed) throw new MessageError(errorMessage(cause), { cause })
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const updateRoomNotifications = async (mode: AgentRoomNotificationMode) => {
    const currentMode: AgentRoomNotificationMode = detail?.room.notifications ?? 'all'
    if (!detail || !canWrite || mode === currentMode) return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, { baseRevision: detail.room.revision, notifications: mode })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const updateReplies = async (replies: AgentRoomReplies) => {
    const current = detail?.room.replies
    if (!detail || !canWrite || (replies.mode === current?.mode && (replies.agentId === undefined || replies.agentId === current.agentId)))
      return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, { baseRevision: detail.room.revision, replies })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const updateRelayLimit = async (limit: number) => {
    if (!detail || !canWrite || limit === detail.room.relayLimit) return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, { baseRevision: detail.room.revision, relayLimit: limit })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const toggleSyncRemoteReplies = async (next: boolean) => {
    if (!detail || !canWrite || next === (detail.room.syncRemoteReplies !== false)) return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, { baseRevision: detail.room.revision, syncRemoteReplies: next })
      setDetail(updated)
      shell.setToast({ text: next ? ROOM_COPY.syncRemoteRepliesOn : ROOM_COPY.syncRemoteRepliesOff, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const directRemotes = useMemo(() => directRemoteRoomAgentsOf(snapshot, computersView?.computers), [snapshot, computersView?.computers])
  const agentSnapshot = useMemo(
    () => ({ customAgents: snapshot.customAgents, generalAgent: snapshot.generalAgent }),
    [snapshot.customAgents, snapshot.generalAgent],
  )

  const handleAddDirectRemote = async (target: DirectRemoteRoomAgent) => {
    if (!detail || !canWrite) return
    try {
      const agentId = await ensureWorkComputerAgent(api, snapshot, target)
      const updated = await patchAgentRoom(api, detail.room.id, {
        baseRevision: detail.room.revision,
        addMemberId: agentId,
      })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const handleFocusRemoteDecision = useStableCallback((hostId: string, sessionId: string) => {
    const key = `${hostId}:${sessionId}`
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(key) : key.replace(/"/gu, '\\"')
    const card = streamRef.current?.querySelector<HTMLElement>(`[data-room-remote-decision="${escaped}"]`)
    if (card) {
      followBottomRef.current = false
      readerIntentUntilRef.current = performance.now() + 2000
      card.scrollIntoView({ behavior: motionAllowed() ? 'smooth' : 'auto', block: 'nearest' })
      card.focus({ preventScroll: true })
      return
    }
    setDrawerTab('structured')
    setDrawerTarget({ sessionId, hostId })
  })

  const handleRetryRemoteTurn = useStableCallback((message: AgentRoomMessage) => {
    if (!detail || !computersBridge?.retryRoomTurn) return
    void computersBridge.retryRoomTurn(detail.room.id, message.id).then(res => {
      if (res && !res.ok && res.error !== 'cancelled' && res.message) {
        shell.setToast({ text: res.message, tone: 'error' })
      }
      void shell.refresh()
    })
  })

  const handleRefreshRemoteTurn = useStableCallback((message: AgentRoomMessage) => {
    if (!detail || !computersBridge?.refreshRoomTurn) return
    void computersBridge.refreshRoomTurn(detail.room.id, message.id).then(res => {
      if (res && !res.ok && res.message) shell.setToast({ text: res.message, tone: 'error' })
      void shell.refresh()
    })
  })

  const handleCancelRemoteTurn = useStableCallback((message: AgentRoomMessage) => {
    if (!detail || !message.remote) return
    if (!message.remote.deviceId && (message.remote.status === 'prepared' || message.remote.status === 'offline')) {
      if (message.author.kind === 'agent') void runControl('stop', { agentId: message.author.agentId })
      return
    }
    if (!computersBridge?.cancelRoomTurn) return
    setStoppingRemoteIds(prev => new Set(prev).add(message.id))
    void computersBridge
      .cancelRoomTurn(detail.room.id, message.id)
      .then(res => {
        if (res && !res.ok && res.message) shell.setToast({ text: res.message, tone: 'error' })
        void shell.refresh()
      })
      .finally(() => {
        setStoppingRemoteIds(prev => {
          if (!prev.has(message.id)) return prev
          const next = new Set(prev)
          next.delete(message.id)
          return next
        })
      })
  })

  // Removing a member stops its turn and clears its room session. Adding one changes nothing for the others.
  const requestToggleMember = (agentId: string, inRoom: boolean) => {
    if (!detail || !canWrite) return
    const member = detail.members.find(item => item.agentId === agentId)
    const busy = activeSpeakersOf(detail.room).some(speaker => speaker.agentId === agentId)
    if (inRoom && (member?.sessionId || busy)) {
      setPendingChange({ kind: 'remove', agentId, name: allRoomAgents.find(agent => agent.id === agentId)?.name ?? agentId })
      return
    }
    void toggleMember(agentId, inRoom)
  }

  const toggleMember = async (agentId: string, inRoom: boolean, confirmed = false) => {
    if (!detail || !canWrite) return
    try {
      const updated = await patchAgentRoom(api, detail.room.id, {
        baseRevision: detail.room.revision,
        ...(inRoom ? { removeMemberId: agentId } : { addMemberId: agentId }),
      })
      setDetail(updated)
      void shell.refresh()
    } catch (cause) {
      if (confirmed) throw new MessageError(errorMessage(cause), { cause })
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  }

  const runControl = useStableCallback(
    async (action: 'pause' | 'resume' | 'stop' | 'continue-limit' | 'retry', options?: { agentId?: string; messageId?: string }) => {
      if (!detail || !canWrite) return
      const targetRoomId = detail.room.id
      const lockKey = `${targetRoomId}:${action}:${options?.agentId ?? '*'}`
      if (controlInFlightRef.current.has(lockKey)) return
      controlInFlightRef.current.add(lockKey)
      const retryKey = action === 'retry' && options?.agentId ? `${targetRoomId}:${options.agentId}` : undefined
      if (retryKey) {
        setRetryingRoomAgents(prev => (prev.has(retryKey) ? prev : new Set(prev).add(retryKey)))
      }
      try {
        const updated = await controlAgentRoom(api, targetRoomId, action, options)
        setDetail(updated)
        if (action === 'retry') void computersBridge?.syncRoomTurns?.().catch(() => {})
        void shell.refresh()
      } catch (cause) {
        shell.setToast({ text: errorMessage(cause), tone: 'error' })
      } finally {
        controlInFlightRef.current.delete(lockKey)
        if (retryKey) {
          setRetryingRoomAgents(prev => {
            if (!prev.has(retryKey)) return prev
            const next = new Set(prev)
            next.delete(retryKey)
            return next
          })
        }
      }
    },
  )

  const handleHandoff = useStableCallback(async (agentId: string, harnessId: string) => {
    if (!detail || !canWrite) return
    try {
      const updated = await handoffAgentRoomMember(api, detail.room.id, agentId, { harnessId })
      setDetail(updated)
      shell.setToast({ text: ROOM_COPY.handoffDone, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })

  const handleSetMode = useStableCallback(async (agentId: string, harnessId: string, mode: string) => {
    if (!detail || !canWrite) return
    try {
      const updated = await handoffAgentRoomMember(api, detail.room.id, agentId, { harnessId, mode })
      setDetail(updated)
      shell.setToast({ text: ROOM_COPY.permissionUpdated, tone: 'ok' })
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })

  const handleInspectSide = useStableCallback((target: string | RoomInspectTarget) => {
    setDrawerTab('structured')
    setDrawerTarget(typeof target === 'string' ? { sessionId: target } : target)
  })

  const handleOpenDiff = useStableCallback((target: string | RoomInspectTarget) => {
    setDrawerTab('changes')
    setDrawerTarget(typeof target === 'string' ? { sessionId: target } : target)
  })

  const handleSynthesize = useStableCallback((participants: { id: string; name: string }[]) => {
    if (!detail) return
    // Appended, so text the person was already writing is never replaced.
    composerRef.current?.setDraftText(roomSummaryDraft(detail.room.replies, detail.members, allRoomAgents, participants), true)
  })

  const handleOpenRemoteAgent = useStableCallback((hostId: string, remoteAgentId: string, ownerId: string) => {
    const comp = computersView?.computers.find(c => !c.local && c.hostId === hostId)
    if (comp && comp.state === 'online' && !needsOwnWindow(comp)) {
      shell.navigateComputer(hostId, { kind: 'agent', agentId: remoteAgentId })
      return
    }
    void computersBridge?.openWorkAgent?.(hostId, remoteAgentId, ownerId).then(res => {
      if (res && !res.ok && res.message) shell.setToast({ text: res.message, tone: 'error' })
    })
  })

  const handleOpenSession = useStableCallback((sessionId: string) => {
    if (isRoomCodeReference(taskById.get(sessionId))) shell.leaving.choose(sessionId)
  })

  const handleReply = useStableCallback((message: AgentRoomMessage) => {
    const current = composerRef.current?.replyState()
    if (current?.locked) return
    setReplyTarget(message)
    composerRef.current?.focus()
  })

  const handleStopAll = useStableCallback(() => {
    void runControl('stop')
    if (detail && computersBridge?.cancelRoomTurn) {
      const activeRemotes = detail.messages.filter(
        m => m.remote?.deviceId && (m.remote.status === 'running' || m.remote.status === 'waiting-approval'),
      )
      for (const remoteMsg of activeRemotes) {
        void computersBridge.cancelRoomTurn(detail.room.id, remoteMsg.id).catch(() => {})
      }
      if (activeRemotes.length) void shell.refresh()
    }
  })

  const handleRetry = useStableCallback((message: AgentRoomMessage) => {
    if (message.author.kind !== 'agent') return
    void runControl('retry', { agentId: message.author.agentId, messageId: message.id })
  })

  const handleStopMember = useStableCallback((agentId: string) => {
    void runControl('stop', { agentId })
  })

  const handleResumeHold = useStableCallback((message: AgentRoomMessage) => {
    void runControl('resume', { messageId: message.id })
  })

  const handleRefreshRoom = useStableCallback(() => {
    void shell.refresh()
  })

  const handleToast = useStableCallback((toast: { text: string; tone: 'ok' | 'error' }) => {
    shell.setToast(toast)
  })

  if (missing) {
    return (
      <div className="agent-room-shell agent-room-loading">
        <EmptyState
          title={ROOM_COPY.roomMissing}
          description={ROOM_COPY.roomMissingHint}
          action={
            <Button size="sm" variant="outline" onClick={onBack}>
              {ROOM_COPY.backToList}
            </Button>
          }
        />
      </div>
    )
  }

  const avatarSigOf = (avatars: ReadonlyArray<CustomAgentSummary['avatar'] | 'unknown'>) =>
    avatars
      .map(avatar => {
        if (avatar === 'unknown') return 'u'
        if (avatar.kind === 'matrix') return `m:${avatar.icon}:${avatar.tone ?? 'spark'}:${avatar.hue}`
        if (avatar.kind === 'image') return `i:${avatar.image.slice(0, 8)}:${avatar.hue}`
        return `f:${avatar.bracket}:${avatar.eyes}:${avatar.hue}`
      })
      .join('|')
  const nameOf = (agentId: string) => findAgent(snapshot, agentId)?.name ?? allRoomAgents.find(a => a.id === agentId)?.name
  const inTitlebar = Boolean(active && !phone && !shell.drawerMode && !shell.sidebarCollapsed && shell.titleSlot)

  if (loading) {
    const loadingMembers = snapshotRoom?.memberIds ?? []
    const loadingAvatars = loadingMembers.slice(0, 4).map(id => agentById.get(id)?.avatar ?? findAgent(snapshot, id)?.avatar ?? 'unknown')
    const loadingAvatarSig = avatarSigOf(loadingAvatars)
    const loadingSpeakers = snapshotRoom ? activeSpeakersOf(snapshotRoom) : []
    const loadingSpeaking =
      loadingSpeakers.length === 1
        ? ROOM_COPY.speaking(nameOf(loadingSpeakers[0]!.agentId) ?? loadingSpeakers[0]!.agentId)
        : loadingSpeakers.length > 1
          ? ROOM_COPY.speakingMany(loadingSpeakers.length)
          : null
    const loadingProjectName = snapshotRoom?.workspaceId ? workspaces.find(w => w.id === snapshotRoom.workspaceId)?.name : undefined
    const loadingHeader = (
      <>
        <div className="agent-room-header-left">
          {phone && <IconButton label={ROOM_COPY.backToList} icon={ChevronLeftGlyph} onClick={onBack} />}
          {snapshotRoom ? (
            <>
              <RoomAvatarCollage
                avatars={loadingAvatars}
                signature={loadingAvatarSig}
                size={phone ? 28 : 32}
                className="agent-room-header-avatar"
              />
              <div className="agent-room-identity-text">
                <h1 className="agent-room-title">
                  <span className="agent-room-title-btn">
                    <VisibleText text={snapshotRoom.title} />
                  </span>
                </h1>
                {loadingProjectName && (
                  <div className="agent-room-subtitle">
                    <span className="agent-room-project-crumb">
                      <Icon icon={FolderGlyph} size={12} />
                      <VisibleText text={loadingProjectName} />
                    </span>
                  </div>
                )}
                {loadingSpeaking && (
                  <span className="agent-room-speaking">
                    <VisibleText text={loadingSpeaking} />
                  </span>
                )}
              </div>
            </>
          ) : (
            <>
              <Skeleton width={phone ? 28 : 32} height={phone ? 28 : 32} />
              <div className="agent-room-identity-text">
                <Skeleton width={132} height={16} />
              </div>
            </>
          )}
        </div>
        {snapshotRoom && (
          <div className="agent-room-header-right" aria-hidden="true">
            <span className="agent-room-avatar-stack agent-room-avatar-stack-static">
              <span className="agent-room-avatar-overlap">
                {loadingMembers.slice(0, 4).map(id => {
                  const info = agentById.get(id) ?? findAgent(snapshot, id)
                  return <AgentAvatar key={id} avatar={info?.avatar ?? 'unknown'} size={20} state="idle" />
                })}
              </span>
              <span className="agent-room-avatar-count">{loadingMembers.length}</span>
            </span>
          </div>
        )}
      </>
    )
    return (
      <div className="agent-room-shell" data-in-titlebar={inTitlebar ? '' : undefined}>
        {inTitlebar && shell.titleSlot && createPortal(<div className="agent-room-titlebar-inner">{loadingHeader}</div>, shell.titleSlot)}
        <div className="agent-room-main">
          {!inTitlebar && <header className="agent-room-header">{loadingHeader}</header>}
          <div className="agent-room-body">
            <div className="agent-room-timeline-shell">
              <div className="agent-room-timeline">
                <div className="agent-room-stream agent-room-loading-stream" role="status" aria-label={ROOM_COPY.loadingRoom}>
                  <div className="agent-room-loading-user">
                    <Skeleton width="44%" height={40} />
                  </div>
                  <div className="agent-room-loading-reply">
                    <Skeleton width={24} height={24} />
                    <div className="agent-room-loading-reply-body">
                      <Skeleton width={96} height={14} />
                      <Skeleton width="88%" height={18} />
                      <Skeleton width="66%" height={18} />
                    </div>
                  </div>
                  <div className="agent-room-loading-reply">
                    <Skeleton width={24} height={24} />
                    <div className="agent-room-loading-reply-body">
                      <Skeleton width={82} height={14} />
                      <Skeleton width="76%" height={18} />
                      <Skeleton width="52%" height={18} />
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <footer className="agent-room-composer-wrap" aria-hidden="true">
              <div className="composer-stack agent-room-composer-inner">
                <div className="composer agent-room-composer agent-room-composer-skeleton">
                  <div className="agent-room-composer-skeleton-line">
                    <Skeleton width="38%" height={16} />
                  </div>
                  <div className="agent-room-composer-skeleton-bar">
                    <Skeleton width={64} height={22} />
                    <Skeleton width={28} height={28} />
                  </div>
                </div>
              </div>
            </footer>
          </div>
        </div>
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
  const {
    messages,
    timelineBlocks,
    latestAgentIdx,
    replyPreviewByMsgId,
    relayedFromByMsgId,
    remoteBadgeByMsgId,
    referencedSessionsByMsgId,
    surfaceKindByMsgId,
    groupedByMsgId,
    timeDividerByMsgId,
    resumableHoldIds,
  } = timelineDerived
  const settledCutoff = Math.max(0, messages.length - 4)
  const activeSpeakers = activeSpeakersOf(currentRoom)
  const speakingIds = new Set(activeSpeakers.map(s => s.agentId))
  // Only local members are interrupted by a new message; a string keeps the memoised composer still while text streams.
  const speakingLocalIds = activeSpeakers
    .filter(s => !s.remoteHostId)
    .map(s => s.agentId)
    .toSorted()
    .join(',')
  const drawerWanted = drawerTab !== undefined
  const drawerOpen = active && drawerWanted
  const inlineDrawer = !phone && !shell.drawerMode
  if (drawerOpen && inlineDrawer && drawerMountedRoomId !== roomId) setDrawerMountedRoomId(roomId)
  const collaboration =
    drawerTab === 'round' && collaborationOn ? (
      <RoomRound
        ref={roundRef}
        detail={detail}
        shell={shell}
        canWrite={canWrite}
        act={openExchange}
        decidedReplyIds={decidedReplyIds}
        files={() => setDrawerTab('files')}
        locate={handleLocateFile}
        onProfile={owner => {
          closeDrawer()
          shell.leaving.openMyAgent({ id: owner, tab: 'home' })
        }}
        {...(shell.catalog?.features?.workItems ? { onTask: setWorkSource } : {})}
      />
    ) : null
  const panel = inlineDrawer ? (
    drawerMountedRoomId === roomId || drawerWanted ? (
      <AgentRoomDrawer
        key={roomId}
        inline
        collaboration={collaboration}
        open={drawerWanted}
        active={drawerOpen}
        shell={shell}
        detail={detail}
        computers={computersView?.computers}
        selectedTarget={drawerWanted ? drawerTarget : lastDrawerTargetRef.current}
        viewMode={drawerTab ?? lastDrawerTabRef.current}
        setViewMode={setDrawerTab}
        onSelectTarget={setDrawerTarget}
        onPreview={handleOpenAttachment}
        onLocate={handleLocateFile}
        onClose={closeDrawer}
      />
    ) : null
  ) : (
    // A drawer that mounts during a resize would otherwise cover the already-open decision or return dialog.
    drawerOpen
    && !workSource
    && !recordSource
    && !exchange && (
      <AgentRoomDrawer
        shell={shell}
        detail={detail}
        computers={computersView?.computers}
        collaboration={collaboration}
        selectedTarget={drawerTarget}
        viewMode={drawerTab}
        setViewMode={setDrawerTab}
        onSelectTarget={setDrawerTarget}
        onPreview={handleOpenAttachment}
        onLocate={handleLocateFile}
        onClose={closeDrawer}
      />
    )
  )
  const backdrop = backdropLevel(shell.preferences, phone)
  const showBackdrop = backdrop !== 'off'

  const headerAvatars = detail.members
    .slice(0, 4)
    .map(member => agentById.get(member.agentId)?.avatar ?? findAgent(snapshot, member.agentId)?.avatar ?? 'unknown')
  const headerAvatarSig = avatarSigOf(headerAvatars)
  const speaking =
    activeSpeakers.length === 1
      ? ROOM_COPY.speaking(nameOf(activeSpeakers[0]!.agentId) ?? activeSpeakers[0]!.agentId)
      : activeSpeakers.length > 1
        ? ROOM_COPY.speakingMany(activeSpeakers.length)
        : null
  const heldByHost = roomHeldByHost(currentRoom)

  const headerContent = (
    <>
      <div className="agent-room-header-left">
        {phone && <IconButton label={ROOM_COPY.backToList} icon={ChevronLeftGlyph} onClick={onBack} />}
        <RoomAvatarCollage
          avatars={headerAvatars}
          signature={headerAvatarSig}
          size={phone ? 28 : 32}
          className="agent-room-header-avatar"
        />
        <div className="agent-room-identity-text">
          {editingTitle ? (
            <input
              type="text"
              className="ui-input agent-room-title-input"
              aria-label={ROOM_COPY.roomTitleField}
              maxLength={AGENT_ROOM_LIMITS.titleChars}
              value={titleDraft}
              autoFocus
              onFocus={e => e.currentTarget.select()}
              onChange={e => setTitleDraft(e.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter') void saveTitle()
                if (e.key === 'Escape') setEditingTitle(false)
              }}
            />
          ) : (
            <h1 className="agent-room-title">
              {phone && projectName ? (
                <span className="agent-room-title-btn">
                  <VisibleText text={currentRoom.title} />
                </span>
              ) : (
                <button
                  type="button"
                  className="agent-room-title-btn"
                  disabled={!canWrite}
                  title={canWrite ? ROOM_COPY.clickToRename : undefined}
                  onClick={() => {
                    if (!canWrite) return
                    setTitleDraft(currentRoom.title)
                    setEditingTitle(true)
                  }}>
                  <VisibleText text={currentRoom.title} />
                </button>
              )}
            </h1>
          )}
          {projectName && (
            <div className="agent-room-subtitle">
              <button
                type="button"
                className="agent-room-project-crumb"
                title={projectName}
                onClick={() => currentRoom.workspaceId && shell.showProject(currentRoom.workspaceId)}>
                <Icon icon={FolderGlyph} size={12} />
                <span>
                  <VisibleText text={projectName} />
                </span>
              </button>
            </div>
          )}
          {speaking && (
            <span className="agent-room-speaking">
              <VisibleText text={speaking} />
            </span>
          )}
        </div>
      </div>

      <div className="agent-room-header-right">
        {heldByHost && (
          <button
            type="button"
            className="agent-room-paused-pill"
            aria-label={currentRoom.autoRelay ? ROOM_COPY.heldTag : ROOM_COPY.pausedTag}
            disabled={!canWrite}
            onClick={() => void runControl('resume')}>
            <Icon icon={Play} size={12} />
            <span>{currentRoom.autoRelay ? ROOM_COPY.heldTag : ROOM_COPY.pausedTag}</span>
          </button>
        )}

        {collaborationOn && (
          <IconButton
            size="sm"
            icon={Route}
            label={EXCHANGE_COPY.route}
            pressed={drawerTab === 'round'}
            onClick={() => {
              if (drawerTab === 'round') closeDrawer()
              else openRound()
            }}
          />
        )}
        <Popover
          label={ROOM_COPY.addMember}
          size="sm"
          side="bottom"
          align="end"
          trigger={props => (
            <button {...props} type="button" className="agent-room-avatar-stack" aria-label={ROOM_COPY.memberCount(detail.members.length)}>
              <span className="agent-room-avatar-overlap">
                {detail.members.slice(0, 4).map(member => {
                  const info = agentById.get(member.agentId) ?? findAgent(snapshot, member.agentId)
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
            canProxyRemote={canProxyRemote}
            onToggle={requestToggleMember}
            onHandoff={(agentId, harnessId) => void handleHandoff(agentId, harnessId)}
            onSetMode={(agentId, harnessId, mode) => void handleSetMode(agentId, harnessId, mode)}
            onInspectSide={handleInspectSide}
            onOpenChat={agentId => shell.openMyAgent({ id: agentId })}
            onOpenRemote={canProxyRemote ? handleOpenRemoteAgent : undefined}
            directRemotes={directRemotes}
            onAddDirectRemote={target => void handleAddDirectRemote(target)}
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
            agents={allRoomAgents}
            workspaces={workspaces}
            canWrite={canWrite}
            onStartRename={() => {
              if (!canWrite) return
              setTitleDraft(currentRoom.title)
              setEditingTitle(true)
            }}
            onSwitchProject={requestSwitchProject}
            onToggleWorktree={requestToggleWorktree}
            onToggleSyncRemoteReplies={next => void toggleSyncRemoteReplies(next)}
            onChangeNotifications={mode => void updateRoomNotifications(mode)}
            onChangeReplies={replies => void updateReplies(replies)}
            onChangeLimit={limit => void updateRelayLimit(limit)}
            onTogglePause={() => void runControl(currentRoom.autoRelay ? 'pause' : 'resume')}
            onRequestDelete={() => setConfirmDelete(true)}
          />
        </Popover>

        {(!phone || !collaborationOn) && (
          <IconButton
            size="sm"
            icon={PanelRightGlyph}
            label={drawerOpen ? ROOM_COPY.closeSidePanel : ROOM_COPY.openSidePanel}
            pressed={drawerOpen}
            onClick={() => (drawerOpen ? closeDrawer() : setDrawerTab('files'))}
          />
        )}
      </div>
    </>
  )

  return (
    <GenerativeUiActionContext.Provider value={generativeUiActions}>
      <GenerativeUiStageProvider scope={roomId}>
        <div className="agent-room-shell" data-drawer={drawerOpen ? 'open' : 'closed'} data-in-titlebar={inTitlebar ? '' : undefined}>
          {inTitlebar && shell.titleSlot && createPortal(<div className="agent-room-titlebar-inner">{headerContent}</div>, shell.titleSlot)}
          <div className="agent-room-main">
            {!inTitlebar && <header className="agent-room-header">{headerContent}</header>}

            {syncError && (
              <div className="agent-room-sync-banner">
                <InlineNotice
                  tone="warn"
                  title={ROOM_COPY.syncFailed}
                  action={
                    <div className="agent-room-unknown-actions">
                      <Button size="xs" variant="outline" onClick={reload}>
                        {ROOM_COPY.retry}
                      </Button>
                      <IconButton size="xs" icon={CloseGlyph} label={ROOM_COPY.closePanel} onClick={dismissSyncError} />
                    </div>
                  }>
                  {syncError}
                </InlineNotice>
              </div>
            )}

            <div className={showBackdrop ? 'agent-room-body ui-backdrop-host' : 'agent-room-body'}>
              {showBackdrop && (
                <Backdrop
                  className="workbench-backdrop"
                  kind={shell.preferences.backdropStyle}
                  level={backdrop}
                  paused={!active}
                  running={active && activeSpeakers.length > 0 ? 1 : 0}
                />
              )}
              <div className="agent-room-timeline-shell" data-has-backdrop={showBackdrop ? '' : undefined}>
                <div className="sr-only" aria-live="polite" aria-atomic="true">
                  {speaking}
                </div>
                {showBackdrop && <span className="transcript-backdrop-clear" data-backdrop-clear="" aria-hidden="true" />}
                <ReplyViewport.Provider value={scrollRef}>
                  <div
                    ref={scrollRef}
                    className="agent-room-timeline"
                    role="log"
                    aria-live="off"
                    data-backdrop-scroll={showBackdrop ? '' : undefined}
                    onScroll={handleTimelineScroll}
                    onWheel={handleTimelineWheel}
                    onPointerDown={handleTimelinePointerDown}
                    onTouchStart={handleTimelineTouchStart}>
                    <div ref={streamRef} className="agent-room-stream" data-empty={messages.length === 0 ? 'true' : undefined}>
                      {detail.hasOlder && (
                        <div className="agent-room-older-wrap">
                          <Button size="xs" variant="ghost" disabled={loadingOlder} onClick={() => void handleLoadOlder()}>
                            {loadingOlder ? ROOM_COPY.loadingOlder : ROOM_COPY.loadOlder}
                          </Button>
                        </div>
                      )}
                      {!detail.hasOlder && detail.room.messageCount >= AGENT_ROOM_LIMITS.messages && (
                        <p className="agent-room-trimmed-note">{ROOM_COPY.trimmedHistory(AGENT_ROOM_LIMITS.messages)}</p>
                      )}

                      {messages.length === 0 ? (
                        <div className="agent-room-empty">
                          {detail.members.length === 0 ? (
                            <p>{ROOM_COPY.emptyNoMembers}</p>
                          ) : (
                            <>
                              <p>
                                <VisibleText text={ROOM_COPY.emptyPrompt(defaultReply.line)} />
                              </p>
                              <p>
                                {defaultReply.ids.length > 0 && ROOM_COPY.emptyPick}
                                {ROOM_COPY.emptySeveral}
                              </p>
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
                            </>
                          )}
                        </div>
                      ) : (
                        <GitHubLinkScopeContext.Provider value={roomGitHubLinkScope}>
                          {(() => {
                            const renderLeafBlock = (leaf: RoomTimelineBlock, options?: { ungrouped?: boolean }) => {
                              if (leaf.kind === 'dispatch') {
                                return (
                                  <RoomDispatchCard
                                    key={`dispatch:${leaf.groupId}`}
                                    roomId={currentRoom.id}
                                    messages={leaf.messages}
                                    agents={allRoomAgents}
                                    computers={computersView?.computers}
                                    taskById={taskById}
                                    bridge={computersBridge}
                                    canWrite={canWrite}
                                    onInspectSide={handleInspectSide}
                                    onOpenDiff={handleOpenDiff}
                                    onFocusRemoteDecision={canProxyRemote ? handleFocusRemoteDecision : undefined}
                                    onStopAll={handleStopAll}
                                    onStopMember={handleStopMember}
                                    onCancelRemoteTurn={computersBridge?.cancelRoomTurn ? handleCancelRemoteTurn : undefined}
                                    onRefreshRoom={handleRefreshRoom}
                                  />
                                )
                              }
                              const { message: msg, index: idx } = leaf
                              const grouped = !options?.ungrouped && groupedByMsgId.get(msg.id) === true
                              const agentInfo =
                                msg.author.kind === 'agent'
                                  ? (agentById.get(msg.author.agentId) ?? findAgent(snapshot, msg.author.agentId))
                                  : undefined
                              const authorName = msg.author.kind === 'agent' ? (agentInfo?.name ?? msg.author.agentName ?? 'Agent') : ''
                              const rowMayRetry =
                                msg.status === 'failed'
                                || msg.status === 'cancelled'
                                || msg.status === 'unknown'
                                || Boolean(msg.remote && msg.remote.status !== 'completed')
                              const isLiveRetryableMember =
                                rowMayRetry
                                && msg.author.kind === 'agent'
                                && Boolean(agentInfo && memberIds.has(msg.author.agentId) && (!agentInfo.workComputer || canProxyRemote))
                                && !speakingIds.has(msg.author.agentId)
                                && !retryingRoomAgents.has(`${currentRoom.id}:${msg.author.agentId}`)
                              const overridden =
                                msg.author.kind === 'agent'
                                && agentInfo
                                && !agentInfo.workComputer
                                && msg.author.harnessId !== agentInfo.harnessId
                                  ? roomHarnessLabel(catalog, msg.author.harnessId)
                                  : undefined
                              const remoteBadge = remoteBadgeByMsgId.get(msg.id)
                              const sideTask = msg.sideSessionId ? taskById.get(msg.sideSessionId) : undefined
                              const quoted = replyPreviewByMsgId.get(msg.id)
                              const referencedSessions = referencedSessionsByMsgId.get(msg.id)
                              const surfaceKind = surfaceKindByMsgId.get(msg.id) ?? 'compact'
                              const timeDivider = !options?.ungrouped ? timeDividerByMsgId.get(msg.id) : undefined
                              const isAnchored = anchoredMessage?.id === msg.id
                              const isSettledRow = idx < settledCutoff && !isUnsettledLocalRoomStatus(msg.status) && !isAnchored
                              const msgKey = roomMessageKey(msg)
                              const answer =
                                msg.author.kind === 'person'
                                && (!msg.status || msg.status === 'completed')
                                && msg.replyToId
                                && (msg.plan?.mode === 'answer' || msg.plan?.mode === 'decision')
                              const canResumeHold = msg.author.kind === 'system' && resumableHoldIds.has(msg.id)
                              const rowNode = (
                                <AgentRoomMessageRow
                                  key={msgKey}
                                  roomId={currentRoom.id}
                                  active={active}
                                  message={msg}
                                  authorName={authorName}
                                  relayedFrom={relayedFromByMsgId.get(msg.id)}
                                  avatar={agentInfo?.avatar ?? 'unknown'}
                                  agents={allRoomAgents}
                                  replyPreview={quoted}
                                  answerProgress={answerProgress.get(msg.id)}
                                  onTakeBack={answer && catalog?.features?.workItems ? setWorkSource : undefined}
                                  onRecord={
                                    answer
                                    && quickReplies
                                    && catalog?.features?.projectLedger
                                    && currentRoom.workspaceId
                                    && currentRoom.workspaceId !== 'default'
                                    && msg.plan?.workspaceId === currentRoom.workspaceId
                                      ? setRecordSource
                                      : undefined
                                  }
                                  anchored={isAnchored}
                                  {...(isAnchored ? { anchorSeq: anchoredMessage.seq } : {})}
                                  grouped={grouped}
                                  surfaceKind={surfaceKind}
                                  settled={isSettledRow}
                                  engineOverriddenLabel={overridden}
                                  canRetry={isLiveRetryableMember}
                                  remoteBadge={remoteBadge}
                                  sideTask={sideTask}
                                  referencedSessions={referencedSessions}
                                  isLatestAgent={idx === latestAgentIdx}
                                  coarse={shell.coarse}
                                  canWrite={canWrite}
                                  canProxyRemote={canProxyRemote}
                                  onInspectSide={handleInspectSide}
                                  onOpenDiff={handleOpenDiff}
                                  onFocusRemoteDecision={canProxyRemote ? handleFocusRemoteDecision : undefined}
                                  onRetryRemoteTurn={computersBridge?.retryRoomTurn ? handleRetryRemoteTurn : undefined}
                                  onRefreshRemoteTurn={computersBridge?.refreshRoomTurn ? handleRefreshRemoteTurn : undefined}
                                  onCancelRemoteTurn={computersBridge?.cancelRoomTurn || canWrite ? handleCancelRemoteTurn : undefined}
                                  remoteStopping={stoppingRemoteIds.has(msg.id)}
                                  onOpenSession={handleOpenSession}
                                  onOpenAttachment={handleOpenAttachment}
                                  onJumpToMessage={handleJumpToMessage}
                                  onMentionClick={insertStarterMention}
                                  onReply={handleReply}
                                  onDecide={
                                    collaborationOn
                                    && canWrite
                                    && msg.author.kind === 'agent'
                                    && (!msg.status || msg.status === 'completed')
                                    && Boolean(msg.text.trim())
                                    && !decidedReplyIds.has(msg.id)
                                      ? handleDecide
                                      : undefined
                                  }
                                  onRetry={handleRetry}
                                  onStopMember={handleStopMember}
                                  canResumeHold={canResumeHold}
                                  onResumeHold={canResumeHold ? handleResumeHold : undefined}
                                />
                              )
                              return { rowNode, timeDivider, isSettledRow, msgKey }
                            }

                            const renderFoldBlock = (fold: RoomProcessFoldBlock) => {
                              const isExpanded = fold.autoExpand || expandedRounds.has(fold.roundId)
                              const participantNames = fold.participantIds.map(id => nameOf(id)).filter((n): n is string => Boolean(n))
                              const summaryLabel = participantNames.length
                                ? ROOM_COPY.processFoldSummary(fold.stepCount, participantNames.join('、'))
                                : ROOM_COPY.processFoldSummaryPlain(fold.stepCount)
                              const attentionLabel =
                                fold.attentionKind === 'approval'
                                  ? ROOM_COPY.processFoldApproval
                                  : fold.attentionKind === 'question'
                                    ? ROOM_COPY.processFoldQuestion
                                    : fold.attentionKind === 'failed'
                                      ? ROOM_COPY.processFoldFailed
                                      : fold.attentionKind === 'stuck'
                                        ? ROOM_COPY.processFoldStuck
                                        : undefined
                              const renderItem = (inner: RoomTimelineBlock, ungrouped?: boolean) => {
                                if (inner.kind === 'dispatch') return renderLeafBlock(inner) as ReactNode
                                const out = renderLeafBlock(inner, ungrouped ? { ungrouped: true } : undefined) as {
                                  rowNode: ReactNode
                                  timeDivider?: string
                                  msgKey: string
                                }
                                if (!out.timeDivider) return out.rowNode
                                return (
                                  <Fragment key={out.msgKey}>
                                    <div className="agent-room-time-divider" role="separator" aria-label={out.timeDivider}>
                                      <span>{out.timeDivider}</span>
                                    </div>
                                    {out.rowNode}
                                  </Fragment>
                                )
                              }
                              return (
                                <div key={`fold:${fold.roundId}`} className="agent-room-process-fold-wrap" data-round-id={fold.roundId}>
                                  <button
                                    type="button"
                                    className="agent-room-process-fold"
                                    aria-expanded={isExpanded}
                                    onClick={() => toggleFoldRound(fold.roundId)}>
                                    <span className="agent-room-process-fold-avatars" aria-hidden="true">
                                      {fold.participantIds.slice(0, 4).map(id => {
                                        const info = agentById.get(id) ?? findAgent(snapshot, id)
                                        return (
                                          <span key={id} className="agent-room-process-fold-avatar">
                                            <AgentAvatar avatar={info?.avatar ?? 'unknown'} size={18} state="idle" />
                                          </span>
                                        )
                                      })}
                                    </span>
                                    <span className="agent-room-process-fold-summary">
                                      <VisibleText text={summaryLabel} />
                                    </span>
                                    {attentionLabel && (
                                      <span
                                        className="agent-room-process-fold-attention"
                                        data-tone={fold.attentionKind === 'failed' ? 'failed' : 'warn'}>
                                        {attentionLabel}
                                      </span>
                                    )}
                                    {fold.changedFiles > 0 && (
                                      <span className="agent-room-process-fold-files">{ROOM_COPY.deliveryChanges(fold.changedFiles)}</span>
                                    )}
                                    <span className="agent-room-process-fold-toggle">
                                      <span>{isExpanded ? ROOM_COPY.collapseProcess : ROOM_COPY.expandProcess}</span>
                                      <Icon icon={ChevronRightGlyph} size={12} />
                                    </span>
                                  </button>
                                  {isExpanded && fold.beforeBlocks.length > 0 && (
                                    <div className="agent-room-folded-steps">{fold.beforeBlocks.map(inner => renderItem(inner))}</div>
                                  )}
                                  {fold.featuredBlocks.map((inner, fIdx) => renderItem(inner, !isExpanded && fIdx === 0))}
                                  {isExpanded && fold.afterBlocks.length > 0 && (
                                    <div className="agent-room-folded-steps">{fold.afterBlocks.map(inner => renderItem(inner))}</div>
                                  )}
                                </div>
                              )
                            }

                            return timelineBlocks.map((block, blockIdx) => {
                              const blockKey = roomBlockKeys[blockIdx]!
                              const grouped = block.kind === 'message' && groupedByMsgId.get(block.message.id) === true
                              const compact = grouped && block.kind === 'message' && block.message.author.kind === 'agent'
                              if (blockWindow.active && !blockWindow.mounted(blockIdx)) {
                                return (
                                  <RoomBlockSlot
                                    key={blockKey}
                                    blockKey={blockKey}
                                    height={blockWindow.heightOf(blockKey)}
                                    compact={compact}
                                    slotRef={blockWindow.slotRef}
                                  />
                                )
                              }
                              if (block.kind === 'fold') {
                                const foldNode = renderFoldBlock(block)
                                if (!blockWindow.active) return foldNode
                                return (
                                  <RoomBlockBox key={blockKey} blockKey={blockKey} slotRef={blockWindow.slotRef}>
                                    {foldNode}
                                  </RoomBlockBox>
                                )
                              }
                              if (block.kind === 'dispatch') {
                                const dispatchCard = renderLeafBlock(block) as ReactNode
                                if (!blockWindow.active) return dispatchCard
                                return (
                                  <RoomBlockBox key={blockKey} blockKey={blockKey} slotRef={blockWindow.slotRef}>
                                    {dispatchCard}
                                  </RoomBlockBox>
                                )
                              }
                              const { rowNode, timeDivider, isSettledRow, msgKey } = renderLeafBlock(block) as {
                                rowNode: ReactNode
                                timeDivider?: string
                                isSettledRow: boolean
                                msgKey: string
                              }
                              if (blockWindow.active) {
                                return (
                                  <RoomBlockBox
                                    key={blockKey}
                                    blockKey={blockKey}
                                    compact={compact}
                                    settled={isSettledRow}
                                    slotRef={blockWindow.slotRef}>
                                    {timeDivider && (
                                      <div className="agent-room-time-divider" role="separator" aria-label={timeDivider}>
                                        <span>{timeDivider}</span>
                                      </div>
                                    )}
                                    {rowNode}
                                  </RoomBlockBox>
                                )
                              }
                              if (!timeDivider) return rowNode
                              return (
                                <Fragment key={msgKey}>
                                  <div className="agent-room-time-divider" role="separator" aria-label={timeDivider}>
                                    <span>{timeDivider}</span>
                                  </div>
                                  {rowNode}
                                </Fragment>
                              )
                            })
                          })()}
                        </GitHubLinkScopeContext.Provider>
                      )}

                      {[
                        ...new Set(
                          roomWaitingLines(
                            currentRoom.waiting?.filter(w => !answerProgress.has(w.messageId)),
                            id => nameOf(id),
                          ),
                        ),
                      ].map(line => (
                        <p key={line} className="agent-room-waiting-note" role="status">
                          <VisibleText text={line} />
                        </p>
                      ))}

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
                        <div key={task.id} data-room-decision={task.id}>
                          <WorkbenchDecision task={task} shell={shell} />
                        </div>
                      ))}
                      <RemoteRoomDecisions
                        detail={detail}
                        agents={allRoomAgents}
                        computers={computersView?.computers}
                        bridge={computersBridge}
                        shell={shell}
                      />
                    </div>
                  </div>
                </ReplyViewport.Provider>
                <JumpLatest
                  key={`room-latest:${currentRoom.id}`}
                  show={away && messages.length > 0}
                  blocks={messageCount}
                  onJump={jumpToLatest}
                  // The cards a member waits on sit at the end of the room: scrolled away from it, the pill says so.
                  waiting={away && waitingCount > 0 ? ROOM_COPY.waitingBelow(waitingCount) : undefined}
                  onRevealWaiting={jumpToLatest}
                />
              </div>

              <AgentRoomComposer
                plan={collaborationOn ? openExchange : undefined}
                composerRef={composerRef}
                deviceId={snapshot.device.id}
                tasks={snapshot.tasks}
                sendKey={shell.preferences.sendKey}
                connectionReported={connection === 'offline' || connection === 'reconnecting'}
                roomId={roomId}
                roomWorkspaceId={currentRoom.workspaceId}
                textRouting={shell.catalog?.features?.roomTextRouting === true}
                members={detail.members}
                activeSpeakerCount={activeSpeakers.length}
                speakingLocalIds={speakingLocalIds}
                localReplies={activeSpeakers
                  .filter(s => !s.remoteHostId && s.messageId)
                  .map(s => s.agentId + ':' + s.messageId)
                  .toSorted()
                  .join(',')}
                directMentions={shell.catalog?.features?.roomDirectMentions === true}
                allRoomAgents={allRoomAgents}
                directRemotes={directRemotes}
                agentSnapshot={agentSnapshot}
                memberIds={memberIds}
                workspaceNameById={workspaceNameById}
                computers={computersView?.computers}
                fileSearchHarnessId={fileSearchHarnessId}
                defaultResponder={defaultResponder}
                defaultReply={defaultReply}
                roomRules={roomRules}
                canWrite={canWrite}
                backdropClear={showBackdrop}
                store={store}
                audience={roomAddress(currentRoom)}
                replyTarget={replyTarget}
                replyBanner={replyBanner}
                onClearReply={handleClearReply}
                onDetailUpdated={setDetail}
                onAgentBound={handleAgentBound}
                onStopAll={handleStopAll}
                onRefresh={handleRefreshRoom}
                onReloadRoom={reload}
                onToast={handleToast}
              />
            </div>
          </div>

          <GenerativeUiStage />

          {panel
            && (phone || shell.drawerMode ? (
              <Modal label={ROOM_COPY.sidePanel} variant="page" className="agent-room-drawer-overlay" onClose={closeDrawer}>
                {panel}
              </Modal>
            ) : (
              panel
            ))}

          {active && recordSource && shell.access.scopes.has('run') && (
            <RecordRoomAnswer shell={shell} room={currentRoom} answer={recordSource} close={() => setRecordSource(undefined)} />
          )}
          {active && workSource && shell.access.scopes.has('run') && (
            <RoomWork shell={shell} room={currentRoom} source={workSource} close={() => setWorkSource(undefined)} />
          )}
          {active && exchange && (
            <RoomExchange
              room={currentRoom}
              shell={shell}
              origin={exchange}
              drafts={responseDrafts}
              pending={
                !('question' in exchange)
                || (detail.messages.some(
                  m =>
                    m.id === exchange.question.id
                    && m.author.kind === 'agent'
                    && (!m.status || m.status === 'completed')
                    && m.text === exchange.question.text,
                )
                  && !decidedReplyIds.has(exchange.question.id))
              }
              close={() => setExchange(undefined)}
              onPosted={(msg, openingDraft) => {
                if (exchange.kind === 'discuss' && exchange.draft) composerRef.current?.clearIfUnchanged(exchange.draft)
                reload()
                if (inlineDrawer) setDrawerTab('round')
                else closeDrawer()
                jumpToLatest()
                if (!openingDraft)
                  shell.setToast({ text: msg.plan?.mode === 'decision' ? EXCHANGE_COPY.saved : EXCHANGE_COPY.ready, tone: 'ok' })
              }}
            />
          )}
          {active && previewAttachment && (
            <RoomAttachmentModal
              attachment={previewAttachment}
              phone={phone}
              local={shell.access.local}
              deviceId={snapshot.device.id}
              onOpenAttachment={handleOpenAttachment}
              onClose={() => setPreviewAttachment(null)}
            />
          )}

          {pendingChange && (
            <ConfirmDialog
              danger={pendingChange.kind === 'remove'}
              title={
                pendingChange.kind === 'remove'
                  ? ROOM_COPY.confirmRemoveTitle(pendingChange.name)
                  : pendingChange.kind === 'project'
                    ? ROOM_COPY.confirmProjectTitle
                    : pendingChange.next
                      ? ROOM_COPY.confirmWorktreeOnTitle
                      : ROOM_COPY.confirmWorktreeOffTitle
              }
              message={pendingChange.kind === 'remove' ? ROOM_COPY.confirmRemoveMessage : ROOM_COPY.confirmResetMessage}
              confirmLabel={pendingChange.kind === 'remove' ? ROOM_COPY.confirmRemoveAction : ROOM_COPY.confirmResetAction}
              onClose={() => setPendingChange(null)}
              onConfirm={async () => {
                if (pendingChange.kind === 'remove') await toggleMember(pendingChange.agentId, true, true)
                else if (pendingChange.kind === 'project') await switchProject(pendingChange.workspaceId, true)
                else await toggleWorktree(pendingChange.next, true)
              }}
            />
          )}

          {confirmDelete && (
            <AgentRoomDeleteDialog
              roomId={currentRoom.id}
              roomTitle={currentRoom.title}
              phone={phone}
              defaultClean={catalog?.worktreeCleanup?.autoCleanPristineOnDelete !== false}
              onDeleted={async summaryText => {
                discardAttachmentTray(api, `room:${currentRoom.id}`)
                forgetRoomDraft(storageScope(api), currentRoom.id)
                await shell.refresh()
                shell.setToast({ text: summaryText ?? ROOM_COPY.roomDeleted, tone: 'ok' })
                onBack()
              }}
              onClose={() => setConfirmDelete(false)}
            />
          )}
        </div>
      </GenerativeUiStageProvider>
    </GenerativeUiActionContext.Provider>
  )
}
