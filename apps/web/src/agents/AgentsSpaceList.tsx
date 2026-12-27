import { buildRemoteFeedItems, buildRemotePinnedItems, RemoteComputersFooter, RemoteUnifiedRow } from './ComputerAgents.tsx'
import { currentShell } from '../core/shell.ts'
import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMinuteClock } from '../core/hostClock.ts'
import { BellOff, Laptop, MessageCirclePlus, Pin, PinOff, Users } from 'lucide-react'
import { AGENT_ROOM_LIMITS, needsOwnWindow, type AgentRoomSummary, type CustomAgentSummary, type TaskSummary } from '@latch-code/protocol'
import {
  AlertGlyph,
  ArchiveGlyph,
  BlockedGlyph,
  Button,
  ChevronDownGlyph,
  ChevronUpGlyph,
  CodeGlyph,
  Count,
  EditGlyph,
  ICON_STROKE,
  Icon,
  IconButton,
  type IconComponent,
  MoreGlyph,
  OverviewGlyph,
  PlusGlyph,
  RunningGlyph,
  SearchField,
  SettingsGlyph,
  StatusGlyph,
  TrashGlyph,
  WaitingGlyph,
} from '@latch-code/ui'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { errorMessage, storageScope } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { discardAttachmentTray } from '../hooks/useAttachments.ts'
import { forgetRoomDraft } from '../core/roomDrafts.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentExternalRows } from './AgentExternalRows.tsx'
import type { ExternalGroup } from './externalNavigation.ts'
import { AgentActiveTasks } from './AgentActiveTasks.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { AgentDeleteDialog } from './AgentDeleteDialog.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { RoomAvatarCollage } from './RoomAvatarCollage.tsx'
import { UnifiedPinnedGrid } from './UnifiedPinnedGrid.tsx'
import { agentIndex } from './agentIndex.ts'
import type { AvatarState } from './avatarFace.ts'
import { ownerName, personalChat, topicOwner } from './chat.ts'
import { reachesHost } from './connection.ts'
import { listedAgentMap, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { AgentRoomCreateDialog } from './rooms/AgentRoomCreateDialog.tsx'
import { AgentRoomDeleteDialog } from './rooms/AgentRoomDeleteDialog.tsx'
import { prefetchAgentRoom, renameAgentRoom, ROOM_COPY, roomAgentsOf, roomInboxItems, roomsEnabled } from './rooms/roomsModel.ts'
import { addressable, OVERVIEW_ROWS, rosterRows, waitingTopic, type RosterRow, type RosterState } from './roster.ts'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import {
  activeChatReplyAt,
  buildUnifiedChats,
  formatImTime,
  serverPinsMap,
  sortUnifiedFeed,
  UNIFIED_COPY,
  useUnifiedPinOrder,
  useUnifiedPins,
  useUnifiedPinsCollapsed,
  useUnifiedSeen,
  type UnifiedChatItem,
} from './unifiedFeed.ts'
import { rosterSearchTerm, useRosterKeys } from './useRosterKeys.ts'
import { agentActiveCode } from './workbench.ts'

const menuIcon = (icon: IconComponent) => <Icon icon={icon} size={14} />

const COPY = defineCopy(
  {
    state: { waiting: '等你点头', running: '在工作', failed: '失败' },
    unavailable: (message: string) => `不可用：${message}`,
    previous: (state: string) => `上次状态：${state}`,
    untitled: '未命名聊天',
    noChats: '还没聊过',
    search: '查找 Agent 或聊天室',
    moreChats: (n: number) => `再看 ${formatNumber(n)} 个聊天`,
    fewerChats: '收起聊天列表',
    searchHint: '搜名字、职责、话题或聊天室',
    findChat: '查找聊天',
    unread: '有新回复',
    resume: '接着聊',
    topic: '话题',
    noMatches: '没有匹配的 Agent 或聊天室。',
    noShared: '这台电脑暂时没有可显示的 Agent 或聊天室。',
    act: '去处理',
    next: (time: string) => `下次 ${time}`,
    actions: (name: string) => `${name} 的操作`,
    home: '主页',
    settings: '设置',
    deleteAgent: '删除 Agent',
    moreActions: (name: string) => `更多操作：${name}`,
    archivedCount: (count: number) => `已归档的聊天（${formatNumber(count)}）`,
    archived: '已归档',
    delegatedActive: (count: number) => `派出的代码会话（${formatNumber(count)}）`,
    newChatMenu: '新建聊天或 Agent',
    newAgent: '新建 Agent',
    newLocalAgent: '新建本机 Agent',
    newRemoteAgent: (name: string) => `在 ${name} 上新建 Agent`,
    manageComputers: '添加或管理电脑…',
  },
  {
    state: { waiting: 'Waiting for you', running: 'Working', failed: 'Failed' },
    unavailable: (message: string) => `Unavailable. ${message}`,
    previous: (state: string) => `Last status: ${state}`,
    untitled: 'Untitled chat',
    noChats: 'No chats yet',
    search: 'Find an Agent or room',
    moreChats: (n: number) => plural(n, { one: '1 more chat', other: '{n} more chats' }),
    fewerChats: 'Show less',
    searchHint: 'Name, role, topic or room',
    findChat: 'Find',
    unread: 'New reply',
    resume: 'Continue',
    topic: 'Topic',
    noMatches: 'No matching Agents or rooms.',
    noShared: 'This computer has no visible agents or chats.',
    act: 'Review',
    next: (time: string) => `Next run ${time}`,
    actions: (name: string) => `Actions for ${name}`,
    home: 'Home',
    settings: 'Settings',
    deleteAgent: 'Delete Agent',
    moreActions: (name: string) => `More actions for ${name}`,
    archivedCount: (count: number) => `Archived chats (${formatNumber(count)})`,
    archived: 'Archived',
    delegatedActive: (count: number) => `Active delegated code tasks (${formatNumber(count)})`,
    newChatMenu: 'New chat or Agent',
    newAgent: 'New Agent',
    newLocalAgent: 'New local Agent',
    newRemoteAgent: (name: string) => `New Agent on ${name}`,
    manageComputers: 'Add or manage computers…',
  },
)

/** The roster as the shell's snapshot gives it: the Host's Agents, and deleted ones with topics. */
export function shellRoster(shell: Pick<ShellState, 'snapshot'>): RosterRow[] {
  return rosterRows(shell.snapshot)
}

/** The Agent in view: the open topic's, or the one whose new topic is open. */
export function currentAgent(shell: Pick<ShellState, 'route' | 'snapshot' | 'selectedId'>): string | undefined {
  const { route, snapshot, selectedId } = shell
  if (route.entry === 'agents') return route.myAgent && route.myAgent.id !== 'new' ? route.myAgent.id : undefined
  if (route.entry !== 'sessions' || route.start) return undefined
  if (snapshot.pluginTopics?.some(topic => topic.sessionId === selectedId)) return undefined
  return selectedId ? topicOwner(agentIndex(snapshot).tasks.get(selectedId)) : undefined
}

/** A face's state from a row's: an Agent that cannot start rests; with the connection down nothing live is drawn. */
export function faceState(row: Pick<RosterRow, 'state' | 'unavailable'>, frozen: boolean): AvatarState {
  if (frozen && (row.state === 'waiting' || row.state === 'running')) return 'idle'
  if (row.state === 'idle' && row.unavailable) return 'resting'
  return row.state
}

/**
 * The icon at a row's end: the amber flag while it waits for you, the running arc while it works, the alert when its
 * latest run failed, a quiet mark when it cannot start, nothing at rest. Frozen (the Mac is not reachable), the last
 * state stays, muted and still. The words are the row's accessible name and the header's, never drawn here.
 */
export function RosterMark({
  state,
  frozen,
  unavailable,
  words,
}: {
  state: RosterState
  frozen: boolean
  unavailable?: string | undefined
  /** What a screen reader and the tooltip say: the person's word where there is one. */
  words?: string | undefined
}) {
  if (state === 'idle') {
    if (!unavailable) return null
    return (
      <span
        className="agent-mark"
        data-tone="neutral"
        role="img"
        aria-label={COPY.unavailable(unavailable)}
        title={COPY.unavailable(unavailable)}>
        <Icon icon={BlockedGlyph} size={14} />
      </span>
    )
  }
  const word = words ?? COPY.state[state]
  const label = frozen ? COPY.previous(word) : word
  return (
    <span className="agent-mark" data-tone={frozen ? 'neutral' : state} role="img" aria-label={label} title={label}>
      <StatusGlyph running={state === 'running' && !frozen} state={frozen ? `frozen:${state}` : state} size={14}>
        <Icon icon={state === 'waiting' ? WaitingGlyph : state === 'failed' ? AlertGlyph : RunningGlyph} size={14} />
      </StatusGlyph>
    </span>
  )
}

function rowSession(snapshot: ShellState['snapshot'], row: RosterRow) {
  if (row.gone) return row.liveTopic?.id
  if (row.confirming) return row.topics[0]?.id
  const chat = personalChat(snapshot, row.id)
  return chat?.state === 'ready' ? chat.sessionId : undefined
}

/** Opening a fixed chat resumes only this device's composer, distinct from the overview task input. */
export function hasChatDraft(shell: ShellState, row: RosterRow): boolean {
  const { snapshot, access } = shell
  if (!addressable(row) || row.workComputer || !readsAgents(snapshot) || !access.scopes.has('view') || !access.scopes.has('run'))
    return false
  const chat = personalChat(snapshot, row.id)
  if (!chat || chat.state === 'starting' || shell.delegation.isBusy(row.id)) return false
  if (chat.state !== 'ready') return !!shell.firstChatDrafts.peek(row.id, true).trim()
  const task = agentIndex(snapshot).tasks.get(chat.sessionId)
  return !!task && !task.archived && topicOwner(task) === row.id && shell.hasSessionDraft(chat.sessionId)
}

function openRow(shell: ShellState, row: RosterRow) {
  if (row.gone || row.confirming) {
    const id = rowSession(shell.snapshot, row)
    if (id) shell.choose(id, () => shell.setRoute({ entry: 'sessions' }))
    return
  }
  shell.openMyAgent({ id: row.id })
}

/**
 * The second line of a helper on a page of its own: what it is doing while it works or waits, else what it last worked
 * on, else its role. Only the Host's summaries; nothing is guessed.
 */
export function helperLine(row: Pick<RosterRow, 'state' | 'word' | 'unavailable' | 'topics' | 'duty'>, frozen: boolean): string {
  if (row.state !== 'idle') {
    const words = row.word?.words ?? COPY.state[row.state]
    return frozen ? COPY.previous(words) : words
  }
  if (row.unavailable) return AGENT_SPACE_COPY.cannotStart
  const topic = row.topics[0]
  if (topic) return topic.title || COPY.untitled
  return row.duty || COPY.noChats
}

/** The next time one of this helper's schedules that is on will run, when any will. */
function nextRun(snapshot: ShellState['snapshot'], owner: string): string | undefined {
  let next: string | undefined
  for (const item of agentIndex(snapshot).schedules.get(owner) ?? []) {
    if (item.enabled && item.nextRunAt && (!next || item.nextRunAt < next)) next = item.nextRunAt
  }
  return next
}

/** The row itself opens the Agent's chat. A waiting run has its own destination. */
function RowAction({ shell, row, frozen }: { shell: ShellState; row: RosterRow; frozen: boolean }) {
  if (row.gone || row.confirming || frozen || row.state !== 'waiting') return null
  const waiting = waitingTopic(row, shell.stopping)
  if (!waiting) return null
  return (
    <Button
      size="sm"
      variant="secondary"
      className="agent-row-action"
      onClick={() => {
        shell.choose(waiting.id, () => shell.setRoute({ entry: 'sessions' }))
      }}>
      {COPY.act}
    </Button>
  )
}

/** In-place room title editor matching Code session's `RowTitleField`: Enter/blur saves, Esc cancels, IME safe. */
function RoomInlineTitleField({ title, onDone }: { title: string; onDone: (next: string | null, refocus: boolean) => void }) {
  const field = useRef<HTMLInputElement>(null)
  const settled = useRef(false)
  useEffect(() => {
    field.current?.focus({ preventScroll: true })
    field.current?.select()
  }, [])
  const settle = (next: string | null, refocus: boolean) => {
    if (settled.current) return
    settled.current = true
    onDone(next, refocus)
  }
  return (
    <input
      ref={field}
      className="session-title-field"
      aria-label={ROOM_COPY.roomTitleField}
      defaultValue={title}
      maxLength={AGENT_ROOM_LIMITS.titleChars}
      autoComplete="off"
      spellCheck={false}
      data-own-escape=""
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key !== 'Enter' && event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        settle(event.key === 'Enter' ? event.currentTarget.value : null, true)
      }}
      onBlur={event => {
        settle(event.currentTarget.value, false)
      }}
    />
  )
}

function sameAgentAvatar(a: RosterRow['avatar'], b: RosterRow['avatar']): boolean {
  if (a === b) return true
  if (a === 'unknown' || b === 'unknown') return false
  if (a.kind !== b.kind || a.hue !== b.hue || a.bracket !== b.bracket || a.eyes !== b.eyes) return false
  if (a.kind === 'matrix' && b.kind === 'matrix') return a.icon === b.icon && a.tone === b.tone
  if (a.kind === 'image' && b.kind === 'image') return a.image === b.image
  return true
}

interface UnifiedAgentRowProps {
  item: UnifiedChatItem
  selected: boolean
  page: boolean
  frozen: boolean
  canPin: boolean
  canDelete: boolean
  deleteDisabled: boolean
  timeText: string
  computerName?: string | undefined
  nextRunAt?: string | undefined
  nextRunText?: string | undefined
  prefetchTaskId?: string | undefined
  activeDelegatedCount: number
  activeDelegatedWarn: boolean
  continuing?: TaskSummary | undefined
  hasDraft: boolean
  rowActionNode?: ReactNode
  activeTasksNode?: ReactNode
  sources?: ExternalGroup[] | undefined
  sourceId?: string | undefined
  seen?: ReturnType<typeof useUnifiedSeen> | undefined
  onOpenTopic: (id: string) => void
  onOpenAgent: (row: RosterRow, continuing?: TaskSummary) => void
  onOpenHome: (agentId: string) => void
  onOpenSettings: (agentId: string) => void
  onOpenWork: (agentId: string, work: 'code' | 'collaboration') => void
  onTogglePin: (item: UnifiedChatItem) => void
  onRequestDelete: (row: Pick<RosterRow, 'id' | 'name'>) => void
}

function sameAgentRowProps(prev: UnifiedAgentRowProps, next: UnifiedAgentRowProps): boolean {
  const pr = prev.item.row!
  const nr = next.item.row!
  return (
    prev.selected === next.selected
    && prev.page === next.page
    && prev.frozen === next.frozen
    && prev.canPin === next.canPin
    && prev.canDelete === next.canDelete
    && prev.deleteDisabled === next.deleteDisabled
    && prev.timeText === next.timeText
    && prev.computerName === next.computerName
    && prev.nextRunAt === next.nextRunAt
    && prev.nextRunText === next.nextRunText
    && prev.prefetchTaskId === next.prefetchTaskId
    && prev.activeDelegatedCount === next.activeDelegatedCount
    && prev.activeDelegatedWarn === next.activeDelegatedWarn
    && prev.hasDraft === next.hasDraft
    && prev.continuing?.id === next.continuing?.id
    && prev.continuing?.title === next.continuing?.title
    && prev.rowActionNode === next.rowActionNode
    && prev.activeTasksNode === next.activeTasksNode
    && prev.sources === next.sources
    && prev.sourceId === next.sourceId
    && prev.seen === next.seen
    && prev.item.key === next.item.key
    && prev.item.pinnedAt === next.item.pinnedAt
    && prev.item.revision === next.item.revision
    && prev.item.activityAt === next.item.activityAt
    && prev.item.lastReplyFromOther === next.item.lastReplyFromOther
    && prev.item.previewPrefix === next.item.previewPrefix
    && prev.item.previewText === next.item.previewText
    && prev.item.previewTone === next.item.previewTone
    && prev.item.unread === next.item.unread
    && pr.name === nr.name
    && pr.state === nr.state
    && pr.gone === nr.gone
    && pr.confirming === nr.confirming
    && pr.unavailable === nr.unavailable
    && pr.workComputer === nr.workComputer
    && pr.word?.words === nr.word?.words
    && pr.topics[0]?.id === nr.topics[0]?.id
    && sameAgentAvatar(pr.avatar, nr.avatar)
  )
}

/** Memoized 1:1 Agent row in the unified IM feed — completely decoupled from volatile shell ticks. */
const UnifiedAgentRow = memo(function UnifiedAgentRow({
  item,
  selected,
  page,
  frozen,
  canPin,
  canDelete,
  deleteDisabled,
  timeText,
  computerName,
  nextRunAt,
  nextRunText,
  prefetchTaskId,
  activeDelegatedCount,
  activeDelegatedWarn,
  continuing,
  hasDraft,
  rowActionNode,
  activeTasksNode,
  sources,
  sourceId,
  seen,
  onOpenTopic,
  onOpenAgent,
  onOpenHome,
  onOpenSettings,
  onOpenWork,
  onTogglePin,
  onRequestDelete,
}: UnifiedAgentRowProps) {
  useLocale()
  const row = item.row!
  const showTasks = Boolean(activeTasksNode)
  const resuming = page && continuing && !frozen
  const unread = item.unread && <span className="unified-im-unread" aria-hidden="true" />

  return (
    <li className="agent-row unified-im-item" data-current={selected ? '' : undefined} data-resume={resuming ? '' : undefined}>
      <button
        type="button"
        className="space-agent unified-im-row"
        data-agent-id={row.id}
        data-prefetch-task-id={prefetchTaskId}
        data-gone={row.gone || row.confirming ? '' : undefined}
        data-unavailable={row.unavailable && row.state === 'idle' ? '' : undefined}
        data-state={page && !frozen ? row.state : undefined}
        aria-current={selected ? 'page' : undefined}
        aria-description={item.unread ? COPY.unread : undefined}
        onClick={() => onOpenAgent(row, continuing)}>
        <span className="unified-im-avatar-wrap">
          <AgentAvatar avatar={row.avatar} size={36} state={faceState(row, frozen)} />
          {resuming && unread}
          {row.workComputer && (
            <span className="unified-im-remote-badge" aria-hidden="true">
              <Icon icon={Laptop} size={12} />
            </span>
          )}
        </span>
        <span className="unified-im-body">
          <span className="unified-im-top">
            <span className="space-agent-name unified-im-title">
              <VisibleText text={row.name} />
            </span>
            {!showTasks && activeDelegatedCount > 0 && (
              <Count
                value={activeDelegatedCount}
                tone={!frozen && activeDelegatedWarn ? 'warn' : 'neutral'}
                label={COPY.delegatedActive(activeDelegatedCount)}
              />
            )}
            <span className="unified-im-top-tail">
              {timeText && (
                <time className="unified-im-time" dateTime={item.activityAt}>
                  {timeText}
                </time>
              )}
              <RosterMark state={row.state} frozen={frozen} unavailable={row.unavailable} words={row.word?.words} />
            </span>
          </span>
          <span className="unified-im-bottom">
            <span className="unified-im-preview" data-tone={item.previewTone}>
              {row.workComputer && (
                <>
                  <span className="unified-im-prefix">
                    <VisibleText text={computerName ?? AGENT_SPACE_COPY.workComputer} />
                  </span>
                  <span aria-hidden="true"> · </span>
                </>
              )}
              {item.previewPrefix && <span className="unified-im-prefix">{item.previewPrefix}: </span>}
              <VisibleText text={item.previewText || continuing?.title || ''} />
            </span>
            {nextRunAt && nextRunText && (
              <time className="space-agent-next" dateTime={nextRunAt}>
                {nextRunText}
              </time>
            )}
            {(continuing || hasDraft) && (
              <span className="agents-home-link" data-draft={hasDraft ? '' : undefined}>
                {hasDraft && <Icon icon={EditGlyph} size={12} />}
                {hasDraft ? AGENT_SPACE_COPY.continueDraft : AGENT_SPACE_COPY.continueChat}
              </span>
            )}
            {!resuming && unread}
          </span>
          {page
            && !frozen
            && !row.workComputer
            && continuing?.title
            && item.lastReplyFromOther
            && !item.previewTone
            && item.previewText
            && continuing.title !== item.previewText && (
              <span className="agent-resume-line">
                {COPY.topic} ·{' '}
                <span className="agent-resume-topic">
                  <VisibleText text={continuing.title} />
                </span>
              </span>
            )}
        </span>
      </button>
      {rowActionNode}
      {!row.gone && !row.confirming && (
        <Menu
          label={COPY.actions(row.name)}
          placement="bottom-end"
          context={rowOf('.agent-row')}
          sections={() => [
            {
              id: 'agent',
              items: [
                ...(canPin
                  ? [
                      {
                        id: 'pin',
                        label: item.pinnedAt ? UNIFIED_COPY.unpin : UNIFIED_COPY.pin,
                        leading: menuIcon(item.pinnedAt ? PinOff : Pin),
                        onSelect: () => onTogglePin(item),
                      },
                    ]
                  : []),
                {
                  id: 'home',
                  label: COPY.home,
                  leading: menuIcon(OverviewGlyph),
                  onSelect: () => onOpenHome(row.id),
                },
                ...(!row.workComputer
                  ? [
                      {
                        id: 'code',
                        label: AGENT_SPACE_COPY.codeSessions,
                        leading: menuIcon(CodeGlyph),
                        onSelect: () => onOpenWork(row.id, 'code'),
                      },
                      {
                        id: 'collaboration',
                        label: AGENT_SPACE_COPY.collaboration,
                        leading: menuIcon(Users),
                        onSelect: () => onOpenWork(row.id, 'collaboration'),
                      },
                    ]
                  : []),
                {
                  id: 'settings',
                  label: COPY.settings,
                  leading: menuIcon(SettingsGlyph),
                  onSelect: () => onOpenSettings(row.id),
                },
                ...(canDelete
                  ? [
                      {
                        id: 'delete',
                        label: COPY.deleteAgent,
                        danger: true,
                        leading: menuIcon(TrashGlyph),
                        disabled: deleteDisabled,
                        onSelect: () => onRequestDelete(row),
                      },
                    ]
                  : []),
              ],
            },
          ]}
          trigger={props => (
            <IconButton
              {...props}
              className="agent-row-more unified-im-more"
              icon={MoreGlyph}
              label={COPY.moreActions(row.name)}
              size="xs"
            />
          )}
        />
      )}
      {sources && seen && <AgentExternalRows groups={sources} selectedId={sourceId} seen={seen} onOpen={onOpenTopic} />}
      {activeTasksNode}
    </li>
  )
}, sameAgentRowProps)

interface UnifiedRoomRowProps {
  item: UnifiedChatItem
  current: boolean
  page: boolean
  frozen: boolean
  canWrite: boolean
  timeText: string
  forceRenameSignal: number
  onOpen: (roomId: string) => void
  onPrefetch?: (room: AgentRoomSummary) => void
  onTogglePin: (item: UnifiedChatItem) => void
  onRename: (room: AgentRoomSummary, title: string) => Promise<void>
  onRequestDelete: (room: AgentRoomSummary) => void
}

function sameRoomRowProps(prev: UnifiedRoomRowProps, next: UnifiedRoomRowProps): boolean {
  return (
    prev.current === next.current
    && prev.page === next.page
    && prev.frozen === next.frozen
    && prev.canWrite === next.canWrite
    && prev.timeText === next.timeText
    && prev.forceRenameSignal === next.forceRenameSignal
    && prev.item.key === next.item.key
    && prev.item.title === next.item.title
    && prev.item.state === next.item.state
    && prev.item.pinnedAt === next.item.pinnedAt
    && prev.item.revision === next.item.revision
    && prev.item.activityAt === next.item.activityAt
    && prev.item.previewPrefix === next.item.previewPrefix
    && prev.item.previewText === next.item.previewText
    && prev.item.previewTone === next.item.previewTone
    && prev.item.unread === next.item.unread
    && prev.item.unreadMention === next.item.unreadMention
    && prev.item.muted === next.item.muted
    && prev.item.memberSignature === next.item.memberSignature
    && (prev.item.room?.activeSpeakers?.length ?? 0) === (next.item.room?.activeSpeakers?.length ?? 0)
    && prev.item.room?.attention?.kind === next.item.room?.attention?.kind
    && prev.item.room?.attention?.count === next.item.room?.attention?.count
    && (prev.item.room?.memberIds.join(',') ?? '') === (next.item.room?.memberIds.join(',') ?? '')
    && (prev.item.room?.remoteHosts?.length ?? 0) === (next.item.room?.remoteHosts?.length ?? 0)
  )
}

/** Memoized Chat Room row in the unified IM feed (preserving inline rename, double-click/F2, and 2x2 collage). */
const UnifiedRoomRow = memo(function UnifiedRoomRow({
  item,
  current,
  page,
  frozen,
  canWrite,
  timeText,
  forceRenameSignal,
  onOpen,
  onPrefetch,
  onTogglePin,
  onRename,
  onRequestDelete,
}: UnifiedRoomRowProps) {
  useLocale()
  const room = item.room!
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState<string | null>(null)
  const flight = useRef(0)
  const mainRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const lastSignal = useRef(forceRenameSignal)
  const renaming = editing && canWrite

  useEffect(() => {
    if (forceRenameSignal !== lastSignal.current) {
      lastSignal.current = forceRenameSignal
      if (canWrite) setEditing(true)
    }
  }, [forceRenameSignal, canWrite])

  useEffect(() => {
    if (renaming || !refocus.current) return
    refocus.current = false
    mainRef.current?.focus({ preventScroll: true })
  }, [renaming])

  const finishRename = useStableCallback((next: string | null, back: boolean) => {
    refocus.current = back
    setEditing(false)
    const value = next?.trim()
    if (!canWrite || !value || value === room.title) return
    const mine = ++flight.current
    setSaving(value)
    void onRename(room, value).finally(() => {
      if (flight.current === mine) setSaving(null)
    })
  })

  const shownTitle = saving ?? room.title

  return (
    <li
      className="agent-row agent-room-nav-item unified-im-item"
      data-current={current ? '' : undefined}
      data-renaming={renaming ? '' : undefined}>
      {renaming ? (
        <div
          className="space-agent unified-im-row agent-room-nav-row agent-room-nav-editing"
          data-current={current ? '' : undefined}
          data-page={page ? '' : undefined}>
          <span className="unified-im-avatar-wrap">
            <RoomAvatarCollage avatars={item.memberAvatars ?? []} signature={item.memberSignature ?? ''} size={36} />
          </span>
          <RoomInlineTitleField title={room.title} onDone={finishRename} />
        </div>
      ) : (
        <button
          ref={mainRef}
          type="button"
          className="space-agent unified-im-row agent-room-nav-row"
          aria-current={current ? 'page' : undefined}
          data-current={current ? '' : undefined}
          data-page={page ? '' : undefined}
          onClick={() => onOpen(room.id)}
          onMouseEnter={() => onPrefetch?.(room)}
          onFocus={() => onPrefetch?.(room)}
          onDoubleClick={() => {
            if (canWrite) setEditing(true)
          }}
          onKeyDown={event => {
            if (event.key !== 'F2' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            if (!canWrite) return
            event.preventDefault()
            setEditing(true)
          }}>
          <span className="unified-im-avatar-wrap">
            <RoomAvatarCollage avatars={item.memberAvatars ?? []} signature={item.memberSignature ?? ''} size={36} />
          </span>
          <span className="unified-im-body">
            <span className="unified-im-top">
              <span className="space-agent-name unified-im-title">
                <VisibleText text={shownTitle} />
              </span>
              <span className="unified-im-group-tag" aria-hidden="true">
                {UNIFIED_COPY.roomGroupBadge}
              </span>
              {room.remoteHosts && room.remoteHosts.length > 0 && (
                <span className="agent-room-nav-remote" title={ROOM_COPY.dispatchMultiHost(room.remoteHosts.length + 1)}>
                  <Icon icon={Laptop} size={12} />
                </span>
              )}
              {item.muted && (
                <span className="unified-im-muted" title={UNIFIED_COPY.mutedRoom} aria-label={UNIFIED_COPY.mutedRoom}>
                  <Icon icon={BellOff} size={12} />
                </span>
              )}
              <span className="unified-im-top-tail">
                {timeText && (
                  <time className="unified-im-time" dateTime={item.activityAt}>
                    {timeText}
                  </time>
                )}
                {item.state !== 'idle' && (
                  <span className="agent-mark" data-tone={frozen ? 'neutral' : item.state}>
                    <StatusGlyph
                      running={item.state === 'running' && !frozen}
                      state={frozen ? `frozen:${item.state}` : item.state}
                      size={14}>
                      <Icon
                        icon={item.state === 'waiting' ? WaitingGlyph : item.state === 'failed' ? AlertGlyph : RunningGlyph}
                        size={14}
                      />
                    </StatusGlyph>
                  </span>
                )}
              </span>
            </span>
            <span className="unified-im-bottom">
              <span className="unified-im-preview" data-tone={item.previewTone}>
                {item.unreadMention && <span className="unified-im-mention-tag">{UNIFIED_COPY.mentionedYou}</span>}
                {item.previewPrefix && <span className="unified-im-prefix">{item.previewPrefix}: </span>}
                <VisibleText text={item.previewText} />
              </span>
              {item.unread && (
                <span
                  className="unified-im-unread"
                  data-mention={item.unreadMention ? '' : undefined}
                  data-muted={!item.unreadMention && item.muted ? '' : undefined}
                  aria-hidden="true"
                />
              )}
            </span>
          </span>
        </button>
      )}
      {canWrite && (
        <Menu
          label={ROOM_COPY.roomActions(room.title)}
          placement="bottom-end"
          context={rowOf('.agent-room-nav-item')}
          sections={() => [
            {
              id: 'room',
              items: [
                {
                  id: 'pin',
                  label: item.pinnedAt ? UNIFIED_COPY.unpin : UNIFIED_COPY.pin,
                  leading: menuIcon(item.pinnedAt ? PinOff : Pin),
                  onSelect: () => onTogglePin(item),
                },
                {
                  id: 'rename',
                  label: ROOM_COPY.renameRoom,
                  leading: menuIcon(EditGlyph),
                  onSelect: () => setEditing(true),
                },
                {
                  id: 'delete',
                  label: ROOM_COPY.deleteRoom,
                  danger: true,
                  leading: menuIcon(TrashGlyph),
                  onSelect: () => onRequestDelete(room),
                },
              ],
            },
          ]}
          trigger={props => (
            <IconButton
              {...props}
              className="agent-room-nav-more unified-im-more"
              icon={MoreGlyph}
              label={ROOM_COPY.moreRoomActions(room.title)}
              size="xs"
            />
          )}
        />
      )}
    </li>
  )
}, sameRoomRowProps)

/**
 * 我的 Agent's unified IM sidebar:
 * - Top: urgent room inbox (when any room needs approval/input) + Unified Pinned Grid (Agents & Rooms mixed together)
 * - Below: unified real-IM recent-reply feed (1:1 Agents + Chat Rooms sorted by latest reply descending)
 */
export function AgentsSpaceList({
  shell,
  page = false,
  resume,
  focusChats = false,
  scheduledBelow,
}: {
  shell: ShellState
  page?: boolean
  resume?: TaskSummary | undefined
  focusChats?: boolean
  scheduledBelow?: readonly string[]
}) {
  const api = useApi()
  const now = useMinuteClock()
  // Anchor the left sidebar roster strictly to Mac's local snapshot + unified remote summaries so opening a remote
  // Agent or Chat Room in-place never flickers, replaces, or reloads the left sidebar.
  const snapshot = shell.snapshot
  const connection = shell.connection
  const localAccess = shell.access
  const { route } = shell
  const frozen = useLastConfirmed(connection, snapshot) !== null
  const locked = !readsAgents(snapshot)
  const rows = useMemo(() => (locked ? [] : rosterRows(snapshot)), [locked, snapshot])
  const canRooms = !locked && roomsEnabled(snapshot)
  const rooms = useMemo(() => (canRooms ? (snapshot.agentRooms ?? []).filter(r => !r.archived) : []), [canRooms, snapshot.agentRooms])
  const roomAgents = useMemo(() => (canRooms ? roomAgentsOf(snapshot) : []), [canRooms, snapshot])
  const inbox = useMemo(() => (canRooms ? roomInboxItems(snapshot) : []), [canRooms, snapshot])

  const canRun = localAccess.scopes.has('run') && !locked
  const offline = !reachesHost(connection)
  const canWrite = canRun && !offline
  const canDelete = canRun && localAccess.scopes.has('view')
  const archived = useMemo(() => snapshot.tasks.filter(task => task.archived && topicOwner(task)).length, [snapshot.tasks])

  const [removal, setRemoving] = useState<Pick<RosterRow, 'id' | 'name'> | null>(null)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [deletingRoom, setDeletingRoom] = useState<AgentRoomSummary | null>(null)
  const [renameTrigger, setRenameTrigger] = useState<{ roomId: string; seq: number }>({ roomId: '', seq: 0 })

  const writes = shell.agentRemovals
  const removing = removal
  const removingGone = Boolean(removal && listedAgentMap(snapshot)?.has(removal.id) === false)

  const viewingRemote = shell.remoteStageActive
  const activeAgentId = page || viewingRemote ? undefined : currentAgent(shell)
  const sourceId = !page && !viewingRemote && route.entry === 'sessions' && !route.start ? shell.selectedId : null
  const sourceOwner = sourceId ? shell.external?.bySession.get(sourceId)?.agentId : undefined
  const activeRoomId = !viewingRemote && route.entry === 'agents' ? route.roomId : undefined
  const activeKey = activeRoomId ? `room:${activeRoomId}` : activeAgentId ? `agent:${activeAgentId}` : undefined

  const refreshShell = useStableCallback(() => shell.refresh())
  const toastError = useStableCallback((text: string) => {
    shell.setToast({ text, tone: 'error' })
  })
  const serverPins = useMemo(() => serverPinsMap(snapshot, rooms), [snapshot.customAgents, snapshot.generalAgent, rooms])
  const livePinKeys = useMemo<ReadonlySet<string> | undefined>(() => {
    const agents = listedAgentMap(snapshot)
    if (!agents) return undefined
    const keys = new Set<string>()
    for (const id of agents.keys()) keys.add(`agent:${id}`)
    for (const room of rooms) keys.add(`room:${room.id}`)
    return keys
  }, [snapshot.customAgents, snapshot.generalAgent, rooms])
  const { optimisticPins, togglePin } = useUnifiedPins(snapshot.host?.hostId, serverPins, refreshShell, toastError, livePinKeys)
  const [pinsFolded, togglePinsFolded] = useUnifiedPinsCollapsed(snapshot.host?.hostId, snapshot.device.id)
  const [pinOrder, savePinOrder] = useUnifiedPinOrder(snapshot.host?.hostId)

  // Single O(A + R) pass: O(1) active reply timestamp drives `useUnifiedSeen`, then `buildUnifiedChats` runs ONCE.
  // Gate read-cursor advancement on `shell.appFocused` so background replies & `@` mentions stay unread until focused.
  const fixed = activeAgentId ? snapshot.agentChats?.[activeAgentId] : undefined
  const readingKey =
    shell.appFocused && (activeRoomId || (sourceId && fixed?.state === 'ready' && fixed.sessionId === sourceId)) ? activeKey : undefined
  const activeReplyAt = useMemo(
    () => activeChatReplyAt(snapshot, rooms, readingKey),
    [snapshot.agentChats, snapshot.customAgents, snapshot.generalAgent, rooms, readingKey],
  )
  const seenState = useUnifiedSeen(snapshot.host?.hostId, readingKey, activeReplyAt)
  // The other computers' Agents are listed by the window's own list only: a computer on stage lists its own.
  const localDesktop = !page && !shell.layer && !locked && shell.desktopComputers !== undefined && !currentShell()?.remote
  const focus = localDesktop ? shell.computerFocus : undefined
  const remoteOnly = !!focus && focus !== shell.ownHostId
  const remoteScope = localDesktop ? `other.${snapshot.device.id}` : undefined
  const [remotePins, saveRemotePins] = useUnifiedPinOrder(remoteScope)
  // What the computer on stage has open, as its own workbench reports it.
  const remoteActiveId = viewingRemote ? (shell.position?.roomId ?? shell.position?.agentId) : undefined
  const activeRemoteRawKey = remoteActiveId && viewingRemote && shell.activeHostId ? `${shell.activeHostId}:${remoteActiveId}` : undefined
  // Only advance read cursors for the actually displayed (`stageHostId`) computer while the window holds focus.
  const readingRemoteRawKey =
    shell.appFocused && remoteActiveId && viewingRemote && shell.settledHostId ? `${shell.settledHostId}:${remoteActiveId}` : undefined
  const activeRemoteReplyAt = useMemo(() => {
    if (!readingRemoteRawKey || !shell.settledHostId) return undefined
    const comp = shell.desktopComputers?.computers.find(item => item.hostId === shell.settledHostId)
    if (!comp || comp.state !== 'online') return undefined
    const found = comp.agents?.find(item => item.id === remoteActiveId) ?? comp.rooms?.find(item => item.id === remoteActiveId)
    if (!found) return undefined
    const replyAt = found.lastReplyAt
    const mentionAt = 'lastMentionAt' in found ? found.lastMentionAt : undefined
    if (replyAt && mentionAt) return replyAt > mentionAt ? replyAt : mentionAt
    return replyAt ?? mentionAt
  }, [readingRemoteRawKey, shell.desktopComputers?.computers, shell.settledHostId, remoteActiveId])
  const remoteSeen = useUnifiedSeen(remoteScope, readingRemoteRawKey, activeRemoteReplyAt)
  const { pinned, feed } = useMemo(
    () =>
      buildUnifiedChats({
        snapshot,
        rows,
        rooms,
        frozen,
        optimisticPins,
        seenMap: seenState.seen,
        seenBaseline: seenState.baseline,
        activeKey: readingKey,
        pinOrder,
      }),
    [snapshot, rows, rooms, frozen, optimisticPins, seenState.seen, seenState.baseline, readingKey, pinOrder],
  )
  const remotePinnedItems = useMemo(
    () =>
      localDesktop
        ? buildRemotePinnedItems(shell.desktopComputers?.computers, remotePins, remoteSeen.seen, remoteSeen.baseline, readingRemoteRawKey)
        : [],
    [localDesktop, shell.desktopComputers?.computers, remotePins, remoteSeen.seen, remoteSeen.baseline, readingRemoteRawKey],
  )
  const remoteFeedItems = useMemo(
    () =>
      localDesktop
        ? buildRemoteFeedItems(
            shell.desktopComputers?.computers,
            shell.preferences.computerOrder,
            remotePins,
            remoteSeen.seen,
            remoteSeen.baseline,
            readingRemoteRawKey,
          )
        : [],
    [
      localDesktop,
      shell.desktopComputers?.computers,
      shell.preferences.computerOrder,
      remotePins,
      remoteSeen.seen,
      remoteSeen.baseline,
      readingRemoteRawKey,
    ],
  )
  const remoteComputers = useMemo(
    () => (localDesktop ? (shell.desktopComputers?.computers ?? []).filter(item => !item.local) : []),
    [localDesktop, shell.desktopComputers?.computers],
  )
  const computerNameByHostId = useMemo(
    () => new Map((shell.desktopComputers?.computers ?? []).map(item => [item.hostId, item.name] as const)),
    [shell.desktopComputers?.computers],
  )
  const liveRemoteAgentsByTarget = useMemo(() => {
    const map = new Map<string, string>()
    for (const comp of remoteComputers) {
      if (comp.state === 'revoked' || comp.state === 'wrong-host' || !comp.agents?.length) continue
      for (const agent of comp.agents) {
        map.set(`${comp.hostId}:${agent.id}`, agent.name.trim().toLowerCase())
      }
    }
    return map
  }, [remoteComputers])
  const allPinned = useMemo(() => {
    const agentById = listedAgentMap(snapshot)
    const remotePinKeySet = new Set(remotePinnedItems.map(item => item.key))
    const filteredLocalPinned = localDesktop
      ? pinned.filter(item => {
          if (item.kind !== 'agent' || !item.row?.workComputer) return true
          const target = agentById?.get(item.id)?.workComputer
          if (!target || !remotePinKeySet.has(`remote:${target.hostId}:${target.agentId}`)) return true
          const slot = snapshot.agentChats?.[item.id]
          if (slot?.state === 'ready' || item.row.topics.length > 0 || activeAgentId === item.id) return true
          return false
        })
      : pinned
    const combined = focus
      ? remoteOnly
        ? remotePinnedItems.filter(item => item.remoteComputer?.hostId === focus)
        : pinned
      : [...filteredLocalPinned, ...remotePinnedItems]
    if (!pinOrder.length || combined.length <= 1) return combined
    const rank = new Map(pinOrder.map((key, index) => [key, index]))
    return combined.toSorted((a, b) => (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER))
  }, [pinned, remotePinnedItems, pinOrder, localDesktop, snapshot, activeAgentId, focus, remoteOnly])
  const effectivePinActiveKey = activeRemoteRawKey ? `remote:${activeRemoteRawKey}` : activeKey
  const toggleRemotePin = useStableCallback((rawKey: string) => {
    const unifiedKey = `remote:${rawKey}`
    if (remotePins.includes(rawKey)) {
      saveRemotePins(remotePins.filter(saved => saved !== rawKey))
      savePinOrder(pinOrder.filter(saved => saved !== unifiedKey))
    } else {
      saveRemotePins([rawKey, ...remotePins])
      savePinOrder([unifiedKey, ...pinOrder.filter(saved => saved !== unifiedKey)])
    }
  })
  const handleManageComputer = useStableCallback((hostId: string) => {
    shell.openSettings('computers', { manageComputer: hostId })
  })

  // Merge local + remote unpinned chats into one IM feed; deduplicate empty identical-name local workComputer mirrors
  // (such as auto-created room bindings) when the direct online cloud Agent is already shown in the unified list.
  const orderedFeed = useMemo(() => {
    const agentById = listedAgentMap(snapshot)
    const filteredLocal = localDesktop
      ? feed.filter(item => {
          if (item.kind !== 'agent' || !item.row?.workComputer) return true
          const summary = agentById?.get(item.id)
          const target = summary?.workComputer
          if (!target) return true
          const remoteName = liveRemoteAgentsByTarget.get(`${target.hostId}:${target.agentId}`)
          if (!remoteName || remoteName !== item.row.name.trim().toLowerCase()) return true
          const slot = snapshot.agentChats?.[item.id]
          if (slot?.state === 'ready' || item.row.topics.length > 0 || activeAgentId === item.id) return true
          return false
        })
      : feed
    const combined = focus
      ? remoteOnly
        ? remoteFeedItems.filter(item => item.remoteComputer?.hostId === focus)
        : feed
      : remoteFeedItems.length > 0
        ? sortUnifiedFeed([...filteredLocal, ...remoteFeedItems])
        : filteredLocal
    if (!resume) return combined
    const ownerId = topicOwner(resume)
    if (!ownerId) return combined
    const hit = combined.find(item => item.kind === 'agent' && !item.remoteComputer && item.id === ownerId && !item.row?.gone)
    return hit ? [hit, ...combined.filter(item => item !== hit)] : combined
  }, [feed, remoteFeedItems, localDesktop, snapshot, liveRemoteAgentsByTarget, activeAgentId, resume, focus, remoteOnly])

  const resolveDirectRemoteWorkTarget = useStableCallback(
    (agentId: string, topicsCount?: number): { hostId: string; agentId: string } | undefined => {
      if (!localDesktop || focus === shell.ownHostId) return undefined
      const local = listedAgentMap(snapshot)?.get(agentId)
      const target = local?.workComputer
      if (!target) return undefined
      const slot = snapshot.agentChats?.[agentId]
      const count = topicsCount ?? rows.find(r => r.id === agentId)?.topics.length ?? 0
      if (slot?.state === 'ready' || count > 0) return undefined
      const comp = remoteComputers.find(c => c.hostId === target.hostId)
      if (!comp || comp.state !== 'online' || needsOwnWindow(comp)) return undefined
      // Only a visible, same-name mirror is a shortcut. A named local binding keeps its own
      // profile and recovery path when its target is offline, has been removed or is no longer shared.
      const remote = comp.agents?.find(agent => agent.id === target.agentId)
      if (!remote || !local?.name || remote.name.trim().toLowerCase() !== local.name.trim().toLowerCase()) return undefined
      return target
    },
  )

  const handleOpenTopic = useStableCallback((id: string) => shell.choose(id))
  const handleOpenItem = useStableCallback((item: UnifiedChatItem) => {
    if (item.remoteComputer) {
      const { hostId, live, itemId } = item.remoteComputer
      if (!live) {
        shell.openSettings('computers', { manageComputer: hostId })
        return
      }
      shell.navigateComputer(hostId, item.kind === 'room' ? { kind: 'room', roomId: itemId } : { kind: 'agent', agentId: itemId })
      return
    }
    if (item.kind === 'agent') {
      const direct = resolveDirectRemoteWorkTarget(item.id, item.row?.topics.length)
      if (direct) {
        shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId })
        return
      }
    }
    shell.returnToLocalStage()
    if (item.kind === 'room') shell.openAgentRoom(item.id)
    else if (item.row) openRow(shell, item.row)
  })
  const handleOpenAgent = useStableCallback((row: RosterRow, continuing?: TaskSummary) => {
    if (!continuing) {
      const direct = resolveDirectRemoteWorkTarget(row.id, row.topics.length)
      if (direct) {
        shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId })
        return
      }
    }
    shell.returnToLocalStage()
    if (continuing && shell.delegation.pendingFor(row.id) === null) shell.choose(continuing.id)
    else openRow(shell, row)
  })
  const handleOpenHome = useStableCallback((agentId: string) => {
    const direct = resolveDirectRemoteWorkTarget(agentId)
    if (direct) {
      shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId, tab: 'home' })
      return
    }
    shell.returnToLocalStage()
    shell.openMyAgent({ id: agentId, tab: 'home' })
  })
  const handleOpenSettings = useStableCallback((agentId: string) => {
    const direct = resolveDirectRemoteWorkTarget(agentId)
    if (direct) {
      shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId, tab: 'settings' })
      return
    }
    shell.returnToLocalStage()
    shell.openMyAgent({ id: agentId, tab: 'settings' })
  })
  const handleOpenWork = useStableCallback((agentId: string, work: 'code' | 'collaboration') => {
    const direct = resolveDirectRemoteWorkTarget(agentId)
    if (direct) {
      shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId, tab: work })
      return
    }
    shell.returnToLocalStage()
    shell.openMyAgent({ id: agentId, tab: 'home', work })
  })
  const handleRequestDeleteAgent = useStableCallback((row: Pick<RosterRow, 'id' | 'name'>) => {
    shell.agentRemovals.clear()
    setRemoving(row)
  })
  const handleOpenRoom = useStableCallback((roomId: string) => {
    shell.returnToLocalStage()
    shell.openAgentRoom(roomId)
  })
  const handlePrefetchRoom = useStableCallback((room: AgentRoomSummary) => {
    if (offline) return
    prefetchAgentRoom(api, snapshot.device.id, room.id, room)
  })
  const handlePrefetchItem = useStableCallback((item: UnifiedChatItem) => {
    if (offline) return
    if (item.kind === 'room' && item.room) {
      prefetchAgentRoom(api, snapshot.device.id, item.id, item.room)
    } else if (item.kind === 'agent' && item.row) {
      const sid = rowSession(snapshot, item.row)
      if (sid) shell.prefetchSession(sid)
    }
  })
  const handleTogglePin = useStableCallback((item: UnifiedChatItem) => {
    if (item.remoteComputer) {
      toggleRemotePin(`${item.remoteComputer.hostId}:${item.remoteComputer.itemId}`)
      return
    }
    void togglePin(item)
  })
  const handleReorderPins = useStableCallback((orderedKeys: string[]) => {
    // Persist one unified cross-computer order so dragging a remote Agent before a local Agent survives reload.
    savePinOrder(orderedKeys)
    const remoteKeys = orderedKeys.filter(k => k.startsWith('remote:')).map(k => k.slice('remote:'.length))
    if (remoteKeys.length) saveRemotePins(remoteKeys)
  })
  const handleRenameRoom = useStableCallback(async (room: AgentRoomSummary, title: string) => {
    try {
      await renameAgentRoom(api, room.id, room.revision, title)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })
  const handleTriggerRenameFromPin = useStableCallback((item: UnifiedChatItem) => {
    if (item.kind === 'room') setRenameTrigger(prev => ({ roomId: item.id, seq: prev.seq + 1 }))
  })
  const handleRequestDeleteRoom = useStableCallback((room: AgentRoomSummary) => {
    setDeletingRoom(room)
  })
  const handleRequestDeleteRoomItem = useStableCallback((item: UnifiedChatItem) => {
    if (item.room) setDeletingRoom(item.room)
  })
  /** After the dialog deleted the room: its tray and draft go only now, so a refused delete loses nothing. */
  const roomDeleted = useStableCallback(async (target: AgentRoomSummary, summaryText?: string) => {
    discardAttachmentTray(api, `room:${target.id}`)
    forgetRoomDraft(storageScope(api), target.id)
    shell.setToast({ text: summaryText ?? ROOM_COPY.roomDeleted, tone: 'ok' })
    if (shell.route.entry === 'agents' && shell.route.roomId === target.id) {
      shell.setRoute({ entry: 'agents', myAgent: undefined, roomId: undefined })
    }
    await shell.refresh()
  })

  const storageKey = `latch.agent-tasks.${snapshot.host?.hostId ?? ''}.${snapshot.device.id}`
  const showNewRoomBtn = !remoteOnly && canRooms && canWrite && roomAgents.length > 0
  const writableRemotes = remoteComputers.filter(c => (!focus || c.hostId === focus) && c.state === 'online' && c.canRun && !!c.agents)
  const showUnifiedPlusMenu =
    localDesktop && !focus && remoteComputers.length > 0 && (showNewRoomBtn || canWrite || writableRemotes.length > 0)
  const empty = !page && !locked && orderedFeed.length === 0 && !showUnifiedPlusMenu && snapshot.customAgents !== undefined
  const agentMapForFeed = useMemo(() => listedAgentMap(snapshot), [snapshot])
  const scope =
    page && shell.phone && !locked && localAccess.scopes.has('view') && snapshot.customAgents !== undefined
      ? snapshotAuthority(snapshot)
      : undefined
  const [filter, setFilter] = useState<{ scope: string; text: string }>()
  if (filter && filter.scope !== scope) setFilter(undefined)
  const query = filter && filter.scope === scope ? filter.text : ''
  const term = rosterSearchTerm(query)
  // The feed already contains pins. Match only authorized roster fields, never the preview or a composer draft.
  const shown = useMemo(() => {
    if (!term) return orderedFeed
    const matches = (text: string) => rosterSearchTerm(text).includes(term)
    return orderedFeed.filter(
      item => matches(item.title) || (item.row && (matches(item.row.duty) || item.row.topics.some(topic => matches(topic.title)))),
    )
  }, [orderedFeed, term])

  // Keep space for a real follow-up or learning evidence on a phone. Search always covers the whole list.
  const listId = useId()
  const [expandedFor, setExpandedFor] = useState<string>()
  const recent =
    scope && focusChats && !term && shown.length > OVERVIEW_ROWS
      ? shown.filter(
          (item, index) =>
            index === 0
            || (index === 1 && !!item.activityAt)
            || !item.row
            || item.remoteComputer
            || item.pinnedAt
            || item.state !== 'idle'
            || item.unread
            || item.unreadMention
            || hasChatDraft(shell, item.row),
        )
      : shown
  const extra = shown.length - recent.length
  const expanded = !!scope && expandedFor === scope
  const visible = expanded ? shown : recent
  const { search, results, navigateResults } = useRosterKeys('button.unified-im-row', term, visible.length)
  const inlineSearch = !!scope && !allPinned.length && (orderedFeed.length > OVERVIEW_ROWS || !!query)
  const finder = scope && (orderedFeed.length > OVERVIEW_ROWS || !!query) && (
    <SearchField
      key={scope}
      ref={search}
      className="agent-roster-search"
      label={COPY.search}
      placeholder={inlineSearch ? COPY.findChat : COPY.searchHint}
      autoComplete="off"
      value={query}
      onValueChange={text => setFilter(text ? { scope, text } : undefined)}
      onKeyDown={navigateResults}
    />
  )
  return (
    <nav className="space-list" aria-label={AGENT_SPACE_COPY.myAgents} data-people="roster" data-page={page ? '' : undefined}>
      {!locked && !remoteOnly && inbox.length > 0 && (
        <section className="space-group agent-rooms-inbox-group" aria-label={ROOM_COPY.inbox}>
          <h2 className="space-head agent-rooms-head">
            <span>{ROOM_COPY.inbox}</span>
            <Count tone="warn" value={inbox.length} />
          </h2>
          <ul className="agent-rooms-inbox-list">
            {inbox.map(item => (
              <li key={`${item.roomId}:${item.kind}`}>
                <button
                  type="button"
                  className="agent-room-inbox-row"
                  data-tone={item.kind === 'failed' ? 'failed' : 'warn'}
                  onClick={() => shell.openAgentRoom(item.roomId)}>
                  <Icon icon={item.kind === 'failed' ? AlertGlyph : WaitingGlyph} size={14} />
                  <span className="agent-room-inbox-body">
                    <span className="agent-room-inbox-title">
                      <VisibleText text={item.roomTitle} />
                    </span>
                    <span className="agent-room-inbox-meta">{item.label}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!inlineSearch && finder}

      {!locked && !term && allPinned.length > 0 && (
        <UnifiedPinnedGrid
          items={allPinned}
          activeKey={effectivePinActiveKey}
          frozen={frozen}
          canWrite={canWrite}
          folded={pinsFolded}
          onToggleFold={togglePinsFolded}
          onReorder={handleReorderPins}
          onOpen={handleOpenItem}
          onPrefetch={handlePrefetchItem}
          onUnpin={handleTogglePin}
          onRenameRoom={handleTriggerRenameFromPin}
          onDeleteRoom={handleRequestDeleteRoomItem}
        />
      )}

      {!empty && (
        <section className="space-group unified-chats-section" aria-label="Agent">
          {(!page || showNewRoomBtn || showUnifiedPlusMenu || inlineSearch || extra > 0) && (
            <div className="space-head unified-chats-head" data-search={inlineSearch ? '' : undefined}>
              {inlineSearch ? finder : <span>{page && resume && visible.length === 1 && !term ? COPY.resume : UNIFIED_COPY.chats}</span>}
              {extra > 0 && (
                <Button
                  className="agent-recent-chats"
                  size="sm"
                  variant="ghost"
                  aria-expanded={expanded}
                  aria-controls={listId}
                  onClick={() => setExpandedFor(expanded ? undefined : scope)}>
                  {expanded ? COPY.fewerChats : COPY.moreChats(extra)}
                  <Icon icon={expanded ? ChevronUpGlyph : ChevronDownGlyph} size={14} />
                </Button>
              )}
              {showUnifiedPlusMenu ? (
                <Menu
                  label={COPY.newChatMenu}
                  placement="bottom-end"
                  sections={() => [
                    {
                      id: 'create',
                      items: [
                        ...(showNewRoomBtn
                          ? [
                              {
                                id: 'room',
                                label: ROOM_COPY.newRoom,
                                leading: menuIcon(Users),
                                onSelect: () => setCreatingRoom(true),
                              },
                            ]
                          : []),
                        ...(canWrite
                          ? [
                              {
                                id: 'new-local-agent',
                                label: writableRemotes.length > 0 ? COPY.newLocalAgent : COPY.newAgent,
                                leading: menuIcon(PlusGlyph),
                                onSelect: () => {
                                  shell.openMyAgent({ id: 'new' }, true)
                                },
                              },
                            ]
                          : []),
                        ...writableRemotes.map(comp => ({
                          id: `new-remote-agent:${comp.hostId}`,
                          label: COPY.newRemoteAgent(comp.name),
                          leading: menuIcon(Laptop),
                          onSelect: () => shell.navigateComputer(comp.hostId, { kind: 'new-agent' }),
                        })),
                      ],
                    },
                    {
                      id: 'computers',
                      items: [
                        {
                          id: 'manage-computers',
                          label: COPY.manageComputers,
                          leading: menuIcon(SettingsGlyph),
                          onSelect: () => shell.openSettings('computers', { addComputer: true }),
                        },
                      ],
                    },
                  ]}
                  trigger={props => <IconButton {...props} size="xs" icon={PlusGlyph} label={COPY.newChatMenu} />}
                />
              ) : (
                showNewRoomBtn && (
                  <IconButton
                    size="xs"
                    icon={page ? MessageCirclePlus : PlusGlyph}
                    label={ROOM_COPY.newRoom}
                    onClick={() => setCreatingRoom(true)}
                  />
                )
              )}
            </div>
          )}
          {locked ? (
            <LockedAgents />
          ) : (
            <>
              {term && !shown.length && (
                <p className="agent-roster-empty" role="status">
                  {COPY.noMatches}
                </p>
              )}
              <ul
                ref={results}
                id={listId}
                className="agent-roster unified-im-list"
                aria-label={AGENT_SPACE_COPY.myAgents}
                data-page={page ? '' : undefined}
                onKeyDown={scope ? navigateResults : undefined}>
                {visible.map(item => {
                  if (item.remoteComputer) {
                    const rawKey = `${item.remoteComputer.hostId}:${item.remoteComputer.itemId}`
                    return (
                      <RemoteUnifiedRow
                        key={item.key}
                        item={item}
                        active={rawKey === activeRemoteRawKey}
                        now={now}
                        onNavigate={shell.navigateComputer}
                        onManage={handleManageComputer}
                        onTogglePin={toggleRemotePin}
                      />
                    )
                  }
                  const timeText = formatImTime(item.activityAt, now)
                  if (item.kind === 'agent') {
                    const row = item.row!
                    const selected = activeAgentId === item.id
                    const sources = !page && !locked ? shell.external?.byOwner.get(row.id) : undefined
                    const showLiveTasks = selected && !row.gone && !row.confirming && !row.workComputer && !shell.phone && !page
                    const continuing = !row.gone && resume && topicOwner(resume) === item.id ? resume : undefined
                    const active = agentActiveCode(snapshot, row.id)
                    const prefetchTaskId = continuing?.id ?? rowSession(snapshot, row)
                    const nextAt = page && !row.gone && !scheduledBelow?.includes(row.id) ? nextRun(snapshot, row.id) : undefined
                    const nextText = nextAt ? COPY.next(whenWords(nextAt, now)) : undefined
                    const workHostId = row.workComputer ? agentMapForFeed?.get(row.id)?.workComputer?.hostId : undefined
                    const computerName = workHostId ? computerNameByHostId.get(workHostId) : undefined
                    return (
                      <UnifiedAgentRow
                        key={item.key}
                        item={item}
                        selected={selected}
                        page={page}
                        frozen={frozen}
                        canPin={canWrite && !row.gone && !row.confirming && item.revision !== undefined}
                        canDelete={canDelete}
                        deleteDisabled={offline || writes.held || writes.saving}
                        timeText={timeText}
                        computerName={computerName}
                        nextRunAt={nextAt}
                        nextRunText={nextText}
                        prefetchTaskId={prefetchTaskId}
                        sources={sources}
                        seen={sources ? shell.external.seen : undefined}
                        sourceId={sourceOwner === row.id ? (sourceId ?? undefined) : undefined}
                        onOpenTopic={handleOpenTopic}
                        activeDelegatedCount={active.length}
                        activeDelegatedWarn={active[0]?.group === 'attention'}
                        continuing={continuing}
                        hasDraft={page && hasChatDraft(shell, row)}
                        rowActionNode={
                          page && !frozen && row.state === 'waiting' ? <RowAction shell={shell} row={row} frozen={frozen} /> : undefined
                        }
                        activeTasksNode={
                          showLiveTasks && active.length > 0 ? (
                            <AgentActiveTasks
                              key={storageKey}
                              shell={shell}
                              owner={row.id}
                              items={active}
                              frozen={frozen}
                              storageKey={storageKey}
                            />
                          ) : undefined
                        }
                        onOpenAgent={handleOpenAgent}
                        onOpenHome={handleOpenHome}
                        onOpenSettings={handleOpenSettings}
                        onOpenWork={handleOpenWork}
                        onTogglePin={handleTogglePin}
                        onRequestDelete={handleRequestDeleteAgent}
                      />
                    )
                  }
                  return (
                    <UnifiedRoomRow
                      key={item.key}
                      item={item}
                      current={activeRoomId === item.id}
                      page={page}
                      frozen={frozen}
                      canWrite={canWrite}
                      timeText={timeText}
                      forceRenameSignal={renameTrigger.roomId === item.id ? renameTrigger.seq : 0}
                      onOpen={handleOpenRoom}
                      onPrefetch={handlePrefetchRoom}
                      onTogglePin={handleTogglePin}
                      onRename={handleRenameRoom}
                      onRequestDelete={handleRequestDeleteRoom}
                    />
                  )
                })}
              </ul>
              {snapshot.customAgents === undefined && (
                <p className="space-quiet" role="status">
                  {AGENT_SPACE_COPY.confirming}
                </p>
              )}
            </>
          )}
        </section>
      )}

      {remoteOnly && empty && !allPinned.length && <p className="space-quiet">{COPY.noShared}</p>}
      {localDesktop && !focus && <RemoteComputersFooter shell={shell} />}

      {!locked && !remoteOnly && archived > 0 && (
        <button
          type="button"
          className="archived-row"
          aria-label={COPY.archivedCount(archived)}
          onClick={() => {
            shell.openAgentTopics(true)
          }}>
          <span className="sidebar-row-icon">
            <ArchiveGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          </span>
          <span>{COPY.archived}</span>
          <span className="archived-count">{formatNumber(archived)}</span>
        </button>
      )}
      {canDelete && writes.held && !removing && (
        <WriteNotice state={writes.state} onRetry={() => void writes.retry()} onAbandon={writes.clear} />
      )}
      {canDelete && removing && (
        <AgentDeleteDialog
          agent={removing}
          writes={writes}
          gone={removingGone}
          onClose={() => setRemoving(null)}
          onDeleted={notice => shell.handleAgentDeleted(removing.id, notice)}
        />
      )}
      {creatingRoom && (
        <AgentRoomCreateDialog
          shell={shell}
          onClose={() => setCreatingRoom(false)}
          onCreated={roomId => {
            setCreatingRoom(false)
            shell.openAgentRoom(roomId)
          }}
        />
      )}
      {deletingRoom && (
        <AgentRoomDeleteDialog
          roomId={deletingRoom.id}
          roomTitle={deletingRoom.title}
          phone={shell.phone}
          defaultClean={shell.catalog?.worktreeCleanup?.autoCleanPristineOnDelete !== false}
          onDeleted={summaryText => roomDeleted(deletingRoom, summaryText)}
          onClose={() => setDeletingRoom(null)}
        />
      )}
    </nav>
  )
}

/** A conversation's Agent by name; one deleted since keeps its sessions, under 「已删除的 Agent」. `agents`: `listedAgents`. */
export function delegationAgent(
  agents: readonly CustomAgentSummary[] | undefined,
  task: Pick<TaskSummary, 'agent' | 'generalChat'>,
): string {
  return ownerName(agents, topicOwner(task) ?? '')
}
