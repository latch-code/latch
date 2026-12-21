import { useMemo, useState } from 'react'
import type { ComputerAgent, ComputerDestination, ComputerRoom, ComputerSummary } from '@latch-code/protocol'
import { CodeGlyph, Collapse, Count, Icon, IconButton, MoreGlyph, OverviewGlyph, PlusGlyph, SettingsGlyph } from '@latch-code/ui'
import { BookOpen, Pin, PinOff, Users } from 'lucide-react'
import { DeviceHeader, remoteSettingsItems } from '../components/Computers.tsx'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { computerState } from '../core/computers.ts'
import { defineCopy } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { formatImTime, UNIFIED_COPY, useUnifiedPinOrder, useUnifiedSeen } from './unifiedFeed.ts'

const COPY = defineCopy(
  {
    create: (name: string) => `在 ${name} 上新建 Agent`,
    menu: (name: string) => `${name} 的操作`,
    manage: '管理电脑连接…',
    computers: '电脑',
    add: '添加电脑',
    unavailable: '需要配置',
    empty: '还没有 Agent',
    allPinned: '已全部置顶',
    createHere: '新建 Agent',
    unsupported: '更新远端 Latch 后可在这里使用 Agent',
    restricted: '需要查看全部数据的权限',
    waiting: '等你处理',
    failed: '运行失败',
    running: '运行中',
    offline: '不是实时',
    idle: '可对话',
    room: '聊天室',
    settings: 'Agent 设置',
    memory: '记忆',
    home: 'Agent 主页',
    code: '派出的代码会话',
    unread: '有新回复',
    pins: '其他电脑的置顶',
  },
  {
    create: (name: string) => `New Agent on ${name}`,
    menu: (name: string) => `Actions for ${name}`,
    manage: 'Manage connections…',
    computers: 'Computers',
    add: 'Add computer',
    unavailable: 'Needs setup',
    empty: 'No Agents yet',
    allPinned: 'All chats are pinned',
    createHere: 'New Agent',
    unsupported: 'Update Latch on this computer to see its Agents here',
    restricted: 'Requires access to all data',
    waiting: 'Needs you',
    failed: 'Run failed',
    running: 'Running',
    offline: 'Not live',
    idle: 'Ready',
    room: 'Chat room',
    settings: 'Agent settings',
    memory: 'Memory',
    home: 'Agent home',
    code: 'Delegated code sessions',
    unread: 'New reply',
    pins: 'Pinned on other computers',
  },
)

type RemoteRow = { computer: ComputerSummary; item: ComputerAgent | ComputerRoom; key: string }

function rowsOf(computer: ComputerSummary): RemoteRow[] {
  const rows = [...(computer.agents ?? []), ...(computer.rooms ?? [])]
  rows.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return rows.map(item => ({ computer, item, key: `${computer.hostId}:${item.id}` }))
}

function ComputerGroup({
  computer,
  shell,
  rows,
  pinned,
  renderRow,
}: {
  computer: ComputerSummary
  shell: ShellState
  rows: RemoteRow[]
  pinned: ReadonlySet<string>
  renderRow: (row: RemoteRow) => React.ReactNode
}) {
  const { name, hostId } = computer
  const [folded, setFolded] = useState(false)
  const live = computer.state === 'online'
  const active = shell.activeHostId === hostId
  const canCreate = live && computer.canRun && !!computer.agents
  const managed = live && !!computer.directoryVersion && !!computer.sshTarget && !!computer.sshAllowed
  const state = computerState(computer)
  const create = () => shell.navigateComputer(hostId, { kind: 'new-agent' })
  const manage = () => shell.openSettings('computers', { manageComputer: hostId })
  const waiting = live && rows.some(({ item }) => item.status === 'waiting')
  const rest = rows.filter(row => !pinned.has(row.key))
  return (
    <section
      className="device-section computer-agents"
      data-agent-computer={hostId}
      data-active={active ? '' : undefined}
      data-stale={live ? undefined : ''}
      aria-label={name}>
      <DeviceHeader
        name={name}
        hint={`${name} · ${state.text}`}
        state={computer.state}
        stateText={waiting && folded ? COPY.waiting : !live || !rows.length ? state.text : undefined}
        stateTone={waiting ? 'waiting' : state.tone}
        active={active}
        folded={folded}
        onFold={() => setFolded(value => !value)}
        onSelect={() => (live && computer.agents ? shell.navigateComputer(hostId, { kind: 'space', space: 'agents' }) : manage())}
        count={rows.length}
        actions={
          <>
            {canCreate && <IconButton size="xs" label={COPY.create(name)} icon={PlusGlyph} onClick={create} />}
            <Menu
              label={COPY.menu(name)}
              placement="bottom-end"
              context={rowOf('.device-head')}
              sections={[
                {
                  id: 'computer',
                  items: [
                    ...(canCreate
                      ? [{ id: 'create', label: COPY.createHere, leading: <Icon icon={PlusGlyph} size={14} />, onSelect: create }]
                      : []),
                    ...remoteSettingsItems(hostId, managed, shell.navigateComputer),
                    { id: 'manage', label: COPY.manage, leading: <Icon icon={SettingsGlyph} size={14} />, onSelect: manage },
                  ],
                },
              ]}
              trigger={props => <IconButton {...props} size="xs" label={COPY.menu(name)} icon={MoreGlyph} />}
            />
          </>
        }
      />
      <Collapse open={!folded} lazy>
        {!live && rows.length > 0 && <p className="other-computer-note">{COPY.offline}</p>}
        {!rows.length ? (
          <div className="other-computer-empty">
            <span className="other-computer-note">
              {!live ? state.text : !computer.directoryVersion ? COPY.unsupported : !computer.agents ? COPY.restricted : COPY.empty}
            </span>
            {canCreate && (
              <button type="button" className="other-computer-empty-action" onClick={create}>
                {COPY.createHere}
              </button>
            )}
          </div>
        ) : !rest.length ? (
          <p className="other-computer-note">{COPY.allPinned}</p>
        ) : (
          <ul className="agent-roster unified-im-list">{rest.map(renderRow)}</ul>
        )}
      </Collapse>
    </section>
  )
}

/** Only the local shell owns the multi-computer list. Pins and read cursors are namespaced by
 * computer and entity ID; opening this roster does not read another Host's message body. */
export function ComputerAgents({ shell, now }: { shell: ShellState; now: number }) {
  const computers = shell.desktopComputers?.computers
  const groups = useMemo(() => {
    const order = shell.preferences.computerOrder
    const rank = new Map(order.map((id, index) => [id, index]))
    return (computers ?? [])
      .filter(item => !item.local)
      .sort((a, b) => (rank.get(a.hostId) ?? Infinity) - (rank.get(b.hostId) ?? Infinity))
      .map(computer => ({ computer, rows: rowsOf(computer) }))
  }, [computers, shell.preferences.computerOrder])
  const local = !!shell.desktopComputers?.activeHostId && !currentShell()?.remote
  const scope = local ? `other.${shell.snapshot.device.id}` : undefined
  const [pins, savePins] = useUnifiedPinOrder(scope)
  const byKey = useMemo(() => new Map(groups.flatMap(group => group.rows.map(item => [item.key, item] as const))), [groups])
  const pinned = pins.flatMap(key => byKey.get(key) ?? [])
  const pinnedKeys = new Set(pins)
  const id = shell.position?.agentId ?? shell.position?.roomId
  const key = id && shell.remoteStageActive ? `${shell.activeHostId}:${id}` : undefined
  const current = key ? byKey.get(key) : undefined
  const seen = useUnifiedSeen(scope, key, current?.computer.state === 'online' ? current.item.lastReplyAt : undefined)
  if (!local) return null

  const render = ({ item, computer, key: rowKey }: RemoteRow, shortcut = false) => {
    const { hostId } = computer
    const active = rowKey === key
    const live = computer.state === 'online'
    const agent = 'name' in item ? item : undefined
    const name = 'name' in item ? item.name : item.title
    const navigate = (target: ComputerDestination) => shell.navigateComputer(hostId, target)
    const open = () => navigate(agent ? { kind: 'agent', agentId: item.id } : { kind: 'room', roomId: item.id })
    const pinnedHere = pinnedKeys.has(rowKey)
    const unread = !active && live && item.lastReplyAt && item.lastReplyAt > (seen.seen[rowKey] ?? seen.baseline)
    const words = !live
      ? COPY.offline
      : item.status !== 'idle'
        ? COPY[item.status]
        : agent
          ? agent.available
            ? COPY.idle
            : COPY.unavailable
          : COPY.room
    const agentItems = agent
      ? (
          [
            ['home', COPY.home, OverviewGlyph],
            ['code', COPY.code, CodeGlyph],
            ['memory', COPY.memory, BookOpen],
            ['settings', COPY.settings, SettingsGlyph],
          ] as const
        ).map(([tab, label, icon]) => ({
          id: tab,
          label,
          leading: <Icon icon={icon} size={14} />,
          onSelect: () => navigate({ kind: 'agent', agentId: item.id, tab }),
        }))
      : []
    return (
      <li key={rowKey} className="agent-row unified-im-item" data-current={active ? '' : undefined}>
        <button
          type="button"
          className="space-agent unified-im-row"
          data-remote-agent={agent?.id}
          data-remote-room={!agent ? item.id : undefined}
          aria-current={active ? 'page' : undefined}
          onClick={live ? open : () => shell.openSettings('computers', { manageComputer: hostId })}>
          <span className="unified-im-avatar-wrap">
            {agent ? (
              <AgentAvatar avatar={agent.avatar ?? 'unknown'} size={36} state={!live ? 'resting' : agent.status} />
            ) : (
              <Icon icon={Users} size={20} />
            )}
          </span>
          <span className="unified-im-body">
            <span className="unified-im-top">
              <span className="space-agent-name unified-im-title">
                <VisibleText text={name} />
              </span>
              {live && !!agent?.activeCodeCount && (
                <Count value={agent.activeCodeCount} label={COPY.code} tone={agent.status === 'waiting' ? 'warn' : 'neutral'} />
              )}
              <span className="unified-im-top-tail">
                {item.updatedAt && (
                  <time className="unified-im-time" dateTime={item.updatedAt}>
                    {formatImTime(item.updatedAt, now)}
                  </time>
                )}
              </span>
            </span>
            <span className="unified-im-bottom">
              <span className="unified-im-preview" data-remote-state={live ? item.status : undefined}>
                {shortcut ? `${computer.name} · ${words}` : words}
              </span>
              {unread && <span className="unified-im-unread" aria-label={COPY.unread} />}
            </span>
          </span>
        </button>
        <Menu
          label={COPY.menu(name)}
          placement="bottom-end"
          context={rowOf('.agent-row')}
          sections={[
            {
              id: 'remote',
              items: [
                {
                  id: 'pin',
                  label: pinnedHere ? UNIFIED_COPY.unpin : UNIFIED_COPY.pin,
                  leading: <Icon icon={pinnedHere ? PinOff : Pin} size={14} />,
                  onSelect: () => savePins(pinnedHere ? pins.filter(saved => saved !== rowKey) : [rowKey, ...pins]),
                },
                ...(live ? agentItems : []),
              ],
            },
          ]}
          trigger={props => (
            <IconButton {...props} className="agent-row-more unified-im-more" size="xs" label={COPY.menu(name)} icon={MoreGlyph} />
          )}
        />
      </li>
    )
  }
  return (
    <>
      {pinned.length > 0 && (
        <section className="space-group" aria-label={COPY.pins}>
          <div className="space-head">{COPY.pins}</div>
          <ul className="agent-roster unified-im-list">{pinned.map(row => render(row, true))}</ul>
        </section>
      )}
      <div className="space-head unified-chats-head">
        <span>{COPY.computers}</span>
        <IconButton
          size="xs"
          icon={PlusGlyph}
          label={COPY.add}
          tooltip={COPY.add}
          onClick={() => shell.openSettings('computers', { addComputer: true })}
        />
      </div>
      {groups.map(group => (
        <ComputerGroup key={group.computer.hostId} shell={shell} pinned={pinnedKeys} {...group} renderRow={row => render(row)} />
      ))}
    </>
  )
}
