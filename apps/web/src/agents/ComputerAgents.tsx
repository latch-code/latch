import { memo, useMemo } from 'react'
import type { ComputerAgent, ComputerDestination, ComputerRoom, ComputerSummary } from '@latch-code/protocol'
import {
  AlertGlyph,
  CodeGlyph,
  Count,
  Icon,
  IconButton,
  MoreGlyph,
  OverviewGlyph,
  PlusGlyph,
  RunningGlyph,
  SettingsGlyph,
  StatusGlyph,
  WaitingGlyph,
} from '@latch-code/ui'
import { BookOpen, Laptop, Pin, PinOff, Users } from 'lucide-react'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { computerState } from '../core/computers.ts'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import type { AvatarState } from './avatarFace.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { countsUnread, formatImTime, UNIFIED_COPY, type UnifiedChatItem } from './unifiedFeed.ts'

const COPY = defineCopy(
  {
    create: (name: string) => `在 ${name} 上新建 Agent`,
    menu: (name: string) => `${name} 的操作`,
    manage: '管理电脑连接…',
    add: '添加或管理电脑…',
    unavailable: '需要配置',
    empty: '还没有 Agent',
    createHere: '新建 Agent',
    unsupported: '更新远端 Latch 后可用',
    restricted: '需要查看全部数据权限',
    waiting: '需要你',
    failed: '运行失败',
    running: '运行中',
    offline: '不是实时',
    idle: '可对话',
    room: '聊天室',
    settings: '设置',
    memory: '记忆',
    home: '主页',
    code: '派出的任务',
    unread: '有新回复',
    computersStatus: '其他电脑状态',
  },
  {
    create: (name: string) => `New Agent on ${name}`,
    menu: (name: string) => `Actions for ${name}`,
    manage: 'Manage connections…',
    add: 'Add or manage computers…',
    unavailable: 'Needs setup',
    empty: 'No Agents yet',
    createHere: 'New Agent',
    unsupported: 'Update remote Latch to view',
    restricted: 'Requires full data access',
    waiting: 'Needs you',
    failed: 'Run failed',
    running: 'Running',
    offline: 'Not live',
    idle: 'Ready',
    room: 'Chat room',
    settings: 'Settings',
    memory: 'Memory',
    home: 'Home',
    code: 'Dispatched tasks',
    unread: 'New reply',
    computersStatus: 'Other computers',
  },
)

type RemoteRow = { computer: ComputerSummary; item: ComputerAgent | ComputerRoom; key: string }

/** Renders vector avatar when available, or a distinct initial monogram when a remote Agent uses an uploaded image. */
export const RemoteAgentAvatar = memo(function RemoteAgentAvatar({
  agent,
  size,
  state,
}: {
  agent: Pick<ComputerAgent, 'name' | 'avatar'>
  size: number
  state: AvatarState
}) {
  if (agent.avatar) return <AgentAvatar avatar={agent.avatar} size={size} state={state} />
  const initial = Array.from(agent.name.trim())[0]?.toUpperCase() || 'A'
  return (
    <span className="remote-agent-monogram" data-size={size} data-state={state} aria-hidden="true">
      {initial}
    </span>
  )
})

function rowsOf(computer: ComputerSummary): RemoteRow[] {
  const rows = [...(computer.agents ?? []), ...(computer.rooms ?? [])]
  rows.sort((a, b) => (b.lastReplyAt ?? b.updatedAt ?? '').localeCompare(a.lastReplyAt ?? a.updatedAt ?? ''))
  return rows.map(item => ({ computer, item, key: `${computer.hostId}:${item.id}` }))
}

function remotePreviewText(
  computer: ComputerSummary,
  item: ComputerAgent | ComputerRoom,
): {
  text: string
  tone?: UnifiedChatItem['previewTone']
} {
  const live = computer.state === 'online'
  if (!live) return { text: COPY.offline }
  if (item.status === 'waiting') return { text: COPY.waiting, tone: 'waiting' }
  if (item.status === 'failed') return { text: COPY.failed, tone: 'failed' }
  if (item.status === 'running') return { text: COPY.running, tone: 'running' }
  if ('name' in item) return { text: item.available ? COPY.idle : COPY.unavailable }
  return { text: COPY.room }
}

/** Projects pinned remote Agents/Rooms into `UnifiedChatItem`s so they merge directly into the top `UnifiedPinnedGrid`. */
export function buildRemotePinnedItems(
  computers: readonly ComputerSummary[] | undefined,
  pinKeys: readonly string[],
  seenMap: Readonly<Record<string, string>>,
  seenBaseline: string,
  activeRemoteKey: string | undefined,
): UnifiedChatItem[] {
  if (!computers?.length || !pinKeys.length) return []
  const byKey = new Map<string, RemoteRow>()
  for (const computer of computers) {
    if (computer.local) continue
    for (const row of rowsOf(computer)) byKey.set(row.key, row)
  }
  const items: UnifiedChatItem[] = []
  for (let i = 0; i < pinKeys.length; i += 1) {
    const rawKey = pinKeys[i]!
    const found = byKey.get(rawKey)
    if (!found) continue
    const { computer, item } = found
    const isAgent = 'name' in item
    const title = isAgent ? item.name : item.title
    const live = computer.state === 'online'
    const preview = remotePreviewText(computer, item)
    const seenAt = seenMap[rawKey] ?? seenBaseline
    const unreadMention = !isAgent && rawKey !== activeRemoteKey && live && Boolean(item.lastMentionAt && item.lastMentionAt > seenAt)
    const unread = unreadMention || (rawKey !== activeRemoteKey && live && Boolean(item.lastReplyAt && item.lastReplyAt > seenAt))
    items.push({
      kind: isAgent ? 'agent' : 'room',
      key: `remote:${rawKey}`,
      id: item.id,
      title,
      state: live ? item.status : 'idle',
      pinnedAt: '1',
      ...(item.lastReplyAt ? { activityAt: item.lastReplyAt } : {}),
      previewText: preview.text,
      ...(preview.tone ? { previewTone: preview.tone } : {}),
      unread,
      ...(unreadMention ? { unreadMention: true } : {}),
      ...(item.lastReplyAt ? { lastReplyAt: item.lastReplyAt } : {}),
      lastReplyFromOther: Boolean(item.lastReplyAt),
      baseOrder: 10_000 + i,
      remoteComputer: {
        hostId: computer.hostId,
        name: computer.name,
        live,
        itemId: item.id,
        canRun: live && computer.canRun && !!computer.agents,
        ...(isAgent ? { available: item.available, activeCodeCount: item.activeCodeCount } : {}),
        ...(isAgent && item.avatar ? { avatar: item.avatar } : {}),
      },
    })
  }
  return items
}

/** Projects unpinned remote Agents/Rooms into `UnifiedChatItem`s so they merge directly into the single unified `聊天` list. */
export function buildRemoteFeedItems(
  computers: readonly ComputerSummary[] | undefined,
  computerOrder: readonly string[],
  pinKeys: readonly string[],
  seenMap: Readonly<Record<string, string>>,
  seenBaseline: string,
  activeRemoteKey: string | undefined,
): UnifiedChatItem[] {
  if (!computers?.length) return []
  const pinnedSet = new Set(pinKeys)
  const rank = new Map(computerOrder.map((id, index) => [id, index]))
  const ordered = computers
    .filter(item => !item.local)
    .toSorted((a, b) => (rank.get(a.hostId) ?? Infinity) - (rank.get(b.hostId) ?? Infinity))
  const items: UnifiedChatItem[] = []
  let order = 10_000
  for (const computer of ordered) {
    const live = computer.state === 'online'
    for (const row of rowsOf(computer)) {
      if (pinnedSet.has(row.key)) continue
      const { item } = row
      const isAgent = 'name' in item
      const title = isAgent ? item.name : item.title
      const preview = remotePreviewText(computer, item)
      const seenAt = seenMap[row.key] ?? seenBaseline
      const unreadMention = !isAgent && row.key !== activeRemoteKey && live && Boolean(item.lastMentionAt && item.lastMentionAt > seenAt)
      const unread = unreadMention || (row.key !== activeRemoteKey && live && Boolean(item.lastReplyAt && item.lastReplyAt > seenAt))
      items.push({
        kind: isAgent ? 'agent' : 'room',
        key: `remote:${row.key}`,
        id: item.id,
        title,
        state: live ? item.status : 'idle',
        ...(item.lastReplyAt ? { activityAt: item.lastReplyAt } : {}),
        previewText: preview.text,
        ...(preview.tone ? { previewTone: preview.tone } : {}),
        unread,
        ...(unreadMention ? { unreadMention: true } : {}),
        ...(item.lastReplyAt ? { lastReplyAt: item.lastReplyAt } : {}),
        lastReplyFromOther: Boolean(item.lastReplyAt),
        baseOrder: order++,
        remoteComputer: {
          hostId: computer.hostId,
          name: computer.name,
          live,
          itemId: item.id,
          canRun: live && computer.canRun && !!computer.agents,
          ...(isAgent ? { available: item.available, activeCodeCount: item.activeCodeCount } : {}),
          ...(isAgent && item.avatar ? { avatar: item.avatar } : {}),
        },
      })
    }
  }
  return items
}

/** Unified IM row for an Agent or Chat Room hosted on another paired computer (subtle avatar badge + quiet machine chip). */
export const RemoteUnifiedRow = memo(function RemoteUnifiedRow({
  item,
  active,
  now,
  onNavigate,
  onManage,
  onTogglePin,
}: {
  item: UnifiedChatItem
  active: boolean
  now: number
  onNavigate: (hostId: string, target: ComputerDestination) => void
  onManage: (hostId: string) => void
  onTogglePin: (rawKey: string) => void
}) {
  const remote = item.remoteComputer!
  const { hostId, live, itemId } = remote
  const rawKey = `${hostId}:${itemId}`
  const isAgent = item.kind === 'agent'
  const open = () => onNavigate(hostId, isAgent ? { kind: 'agent', agentId: itemId } : { kind: 'room', roomId: itemId })
  const timeText = formatImTime(item.activityAt, now)

  const agentItems = isAgent
    ? (
        [
          ['home', COPY.home, OverviewGlyph],
          // One item for both halves of 「任务」, as in this computer's own rows; an earlier version's page has a tab for each.
          ['code', AGENT_SPACE_COPY.codeSessions, CodeGlyph],
          ['memory', COPY.memory, BookOpen],
          ['settings', COPY.settings, SettingsGlyph],
        ] as const
      ).map(([tab, label, icon]) => ({
        id: tab,
        label,
        leading: <Icon icon={icon} size={14} />,
        onSelect: () => onNavigate(hostId, { kind: 'agent', agentId: itemId, tab }),
      }))
    : []

  return (
    <li
      className="agent-row unified-im-item"
      data-current={active ? '' : undefined}
      data-unread={countsUnread(item) ? '' : undefined}
      data-stale={live ? undefined : ''}>
      <button
        type="button"
        className="space-agent unified-im-row"
        data-remote-host={hostId}
        data-remote-agent={isAgent ? itemId : undefined}
        data-remote-room={!isAgent ? itemId : undefined}
        data-stale={live ? undefined : ''}
        aria-current={active ? 'page' : undefined}
        onClick={live ? open : () => onManage(hostId)}>
        <span className="unified-im-avatar-wrap">
          {isAgent ? (
            <RemoteAgentAvatar agent={{ name: item.title, avatar: remote.avatar }} size={36} state={!live ? 'resting' : item.state} />
          ) : (
            <span className="unified-im-remote-room" data-stale={live ? undefined : ''} aria-hidden="true">
              <Icon icon={Users} size={16} />
            </span>
          )}
          <span className="unified-im-remote-badge" data-stale={live ? undefined : ''} aria-hidden="true">
            <Icon icon={Laptop} size={12} />
          </span>
        </span>
        <span className="unified-im-body">
          <span className="unified-im-top">
            <span className="space-agent-name unified-im-title">
              <VisibleText text={item.title} />
            </span>
            {!isAgent && (
              <span className="unified-im-group-tag" aria-hidden="true">
                {UNIFIED_COPY.roomGroupBadge}
              </span>
            )}
            {live && !!remote.activeCodeCount && (
              <Count value={remote.activeCodeCount} label={COPY.code} tone={item.state === 'waiting' ? 'warn' : 'neutral'} />
            )}
            <span className="unified-im-top-tail">
              {timeText && (
                <time className="unified-im-time" dateTime={item.activityAt}>
                  {timeText}
                </time>
              )}
              {live && item.state !== 'idle' && (
                <span className="agent-mark" data-tone={item.state}>
                  <StatusGlyph running={item.state === 'running'} state={item.state} size={14}>
                    <Icon icon={item.state === 'waiting' ? WaitingGlyph : item.state === 'failed' ? AlertGlyph : RunningGlyph} size={14} />
                  </StatusGlyph>
                </span>
              )}
            </span>
          </span>
          <span className="unified-im-bottom">
            <span className="unified-im-preview" data-tone={item.previewTone} data-remote-state={live ? item.state : undefined}>
              {item.unreadMention && <span className="unified-im-mention-tag">{UNIFIED_COPY.mentionedYou}</span>}
              <span className="unified-im-prefix" data-stale={live ? undefined : ''}>
                <VisibleText text={remote.name} />
              </span>
              <span aria-hidden="true"> · </span>
              {item.previewText}
            </span>
            {item.unread && (
              <span className="unified-im-unread" data-mention={item.unreadMention ? '' : undefined} aria-label={COPY.unread} />
            )}
          </span>
        </span>
      </button>
      <Menu
        label={COPY.menu(item.title)}
        placement="bottom-end"
        context={rowOf('.agent-row')}
        sections={[
          {
            id: 'remote',
            items: [
              {
                id: 'pin',
                label: item.pinnedAt ? UNIFIED_COPY.unpin : UNIFIED_COPY.pin,
                leading: <Icon icon={item.pinnedAt ? PinOff : Pin} size={14} />,
                onSelect: () => onTogglePin(rawKey),
              },
              ...(live ? agentItems : []),
            ],
          },
          {
            id: 'computer',
            items: [
              ...(remote.canRun
                ? [
                    {
                      id: 'new-remote-agent',
                      label: COPY.create(remote.name),
                      leading: <Icon icon={PlusGlyph} size={14} />,
                      onSelect: () => onNavigate(hostId, { kind: 'new-agent' }),
                    },
                  ]
                : []),
              {
                id: 'manage',
                label: COPY.manage,
                leading: <Icon icon={SettingsGlyph} size={14} />,
                onSelect: () => onManage(hostId),
              },
            ],
          },
        ]}
        trigger={props => (
          <IconButton {...props} className="agent-row-more unified-im-more" size="xs" label={COPY.menu(item.title)} icon={MoreGlyph} />
        )}
      />
    </li>
  )
})

/**
 * Quiet footer strip shown ONLY for paired computers that have no visible items in the unified `聊天` / `置顶` lists
 * (e.g., an empty online cloud machine ready to create its first Agent, or an offline/unconfigured host).
 */
export function RemoteComputersFooter({ shell }: { shell: ShellState }) {
  const computers = shell.desktopComputers?.computers
  const order = shell.preferences.computerOrder
  const strips = useMemo(() => {
    if (!computers?.length) return []
    const rank = new Map(order.map((id, index) => [id, index]))
    return computers
      .filter(item => !item.local && (item.agents?.length ?? 0) + (item.rooms?.length ?? 0) === 0)
      .toSorted((a, b) => (rank.get(a.hostId) ?? Infinity) - (rank.get(b.hostId) ?? Infinity))
  }, [computers, order])

  if (!strips.length) return null

  return (
    <section className="remote-computer-footer" aria-label={COPY.computersStatus}>
      {strips.map(computer => {
        const live = computer.state === 'online'
        const canCreate = live && computer.canRun && !!computer.agents
        const state = computerState(computer)
        const note = !live ? state.text : !computer.directoryVersion ? COPY.unsupported : !computer.agents ? COPY.restricted : COPY.empty
        return (
          <div
            key={computer.hostId}
            className="remote-computer-strip"
            data-agent-computer={computer.hostId}
            data-stale={live ? undefined : ''}>
            <button
              type="button"
              className="remote-computer-strip-main"
              onClick={() =>
                canCreate
                  ? shell.navigateComputer(computer.hostId, { kind: 'new-agent' })
                  : shell.openSettings('computers', { manageComputer: computer.hostId })
              }>
              <Icon icon={Laptop} size={12} />
              <span className="remote-computer-strip-name">
                <VisibleText text={computer.name} />
              </span>
              <span className="remote-computer-strip-note">{note}</span>
            </button>
            {canCreate && (
              <IconButton
                size="xs"
                icon={PlusGlyph}
                label={COPY.create(computer.name)}
                tooltip={COPY.create(computer.name)}
                onClick={() => shell.navigateComputer(computer.hostId, { kind: 'new-agent' })}
              />
            )}
          </div>
        )
      })}
    </section>
  )
}
