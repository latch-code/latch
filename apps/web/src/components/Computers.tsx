import { ProjectShortcuts, PIN_COPY } from './ProjectPins.tsx'
import { memo, useContext, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { MessagesSquare, ListChecks, Cpu, ExternalLink, FolderPlus, Network, SquareTerminal } from 'lucide-react'
import {
  ChevronRightGlyph,
  Collapse,
  DevicesGlyph,
  FolderGlyph,
  ICON_STROKE,
  Icon,
  IconButton,
  InlineNotice,
  LaptopGlyph,
  LiveDot,
  MenuFooterLink,
  MoreGlyph,
  PlusGlyph,
  Popover,
  SettingsGlyph,
  Tooltip,
  UpDownGlyph,
  useLayerClose,
  type MenuTriggerProps,
} from '@latch-code/ui'
import type { AppSnapshot, Device } from '@latch-code/protocol'
import { useApi } from '../core/hostScope.tsx'
import {
  ATTENTION_WORDS,
  CONNECTION_WORDS,
  computerState,
  currentDesktopComputer,
  cutRemoteSessions,
  hostOf,
  otherComputerRows,
  type OtherComputerList,
  type OtherComputerRow,
  type OtherProject,
  type OtherWaiting,
} from '../core/computers.ts'
import type { ComputerDestination, ComputerSession } from '@latch-code/protocol'
import { countsForInbox, needsYouAmong, needsYouIn, type NeedsYouItem } from '../core/needsYou.ts'
import { foldSummary, ShelfEnd, type FoldSummary } from './ProjectNavigation.tsx'
import { NeedsYouContext } from './projectTree.ts'
import { MarkTile } from './BrandTile.tsx'
import { useCutText } from './MiddleEllipsis.tsx'
import { SessionRow } from './SessionRow.tsx'
import { RowPeek, SessionLead, SessionAge, StateMark } from './SessionStatus.tsx'
import { useSidebarReorder, type ProjectReorder } from './useProjectReorder.ts'
import type { SessionLayout } from '../preferences.ts'
import { computerShelfKey, LOCAL_COMPUTER_SHELF, remoteProjectKey, shelfMoreKey } from '../sessions.ts'
import { hostView } from '../core/permissions.ts'
import { computerName, describeFailure, thisComputer } from '../core/securityCopy.ts'
import { currentShell, shellComputers, type ComputersView } from '../core/shell.ts'
import type { ConnectionStatus } from '../core/useHarness.ts'
import { listedDevices } from '../settings/devices/deviceRows.ts'
import { Menu, rowOf } from './overlays.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    computer: '电脑',
    otherComputers: '其他电脑',
    connect: '连接新设备',
    addComputer: '添加电脑',
    settings: '设置',
    connectionSettings: '管理电脑连接…',
    remoteProjects: '项目设置',
    remoteHarnesses: 'Harness 设置',
    sshTools: 'SSH 终端与端口…',
    remoteProviders: '模型服务',
    noProjects: '还没有项目',
    noProject: '无项目',
    older: '更早的会话',
    latest: '收起历史会话',
    loadFailed: '读取失败，重试',
    retry: '重试',
    dismiss: '关闭提示',
    cancelOpening: '取消',
    projectStart: (project: string, host: string) => `在 ${host} 的「${project}」中新建会话`,
    oldBuild: '版本较旧',
    actions: (value1: string | number) => `${value1} 的操作`,
    openComputerWindow: '打开电脑窗口',
    openSeparateWindow: '在单独窗口打开',
    openMainWindow: '在主窗口打开',
    opening: '正在打开…',
    loadingOlder: '正在读取…',
    devices: '设备',
    deviceCount: (count: number) => `${formatNumber(count)} 台`,
    sessions: (count: number) => `${formatNumber(count)} 个会话`,
    untitled: '未命名会话',
    offlineTitle: (value1: string | number) => `${value1} · 不是实时`,
    offlineItems: (count: number) => `离线前 ${formatNumber(count)} 项`,
    offlineState: (value1: string | number) => `，${value1}，不是实时`,
    waiting: '需要你',
    running: '运行中',
    failed: '失败',
    notLive: '不是实时',
    retryNow: '重试',
    retrying: '正在重试…',
    offlineLabel: '，不是实时',
    noSessions: '没有会话',
    seeAll: '查看全部',
    seeAllOn: (name: string) => `在 ${name} 上查看全部`,
    switchToComputer: '切换到此电脑',
    switchToSession: '切换到此会话',
    newSessionOn: (name: string) => `在 ${name} 上新建会话`,
    newSession: '新建会话',
    waitingCount: (count: number) => `${formatNumber(count)} 项需要你`,
    failedCount: (count: number) => `${formatNumber(count)} 个失败`,
    runningCount: (count: number) => `${formatNumber(count)} 个运行中`,
    toggleComputer: (name: string) => `展开或收起 ${name}`,
    addProject: '添加项目',
    browseProjects: '浏览项目',
    showMore: '展开显示',
    showLess: '收起',
    reorderComputer: '拖动调整电脑顺序，或按 Alt + ↑ / ↓',
  },
  {
    computer: 'Computer',
    otherComputers: 'Other computers',
    connect: 'Connect a device',
    addComputer: 'Add computer',
    settings: 'Settings',
    connectionSettings: 'Manage connections…',
    remoteProjects: 'Project settings',
    remoteHarnesses: 'Harness settings',
    sshTools: 'SSH terminal and ports…',
    remoteProviders: 'Model services',
    noProjects: 'No projects yet',
    noProject: 'No project',
    older: 'Older sessions',
    latest: 'Collapse history',
    loadFailed: 'Couldn’t load. Retry',
    retry: 'Retry',
    dismiss: 'Dismiss',
    cancelOpening: 'Cancel',
    projectStart: (project: string, host: string) => `New session in ${project} on ${host}`,
    oldBuild: 'Outdated version',
    actions: (value1: string | number) => `Actions for ${value1}`,
    openComputerWindow: 'Open computer window',
    openSeparateWindow: 'Open in separate window',
    openMainWindow: 'Open in main window',
    opening: 'Opening…',
    loadingOlder: 'Loading…',
    devices: 'Devices',
    deviceCount: (count: number) => `${plural(count, { one: '{n} device', other: '{n} devices' })}`,
    sessions: (count: number) => plural(count, { one: '{n} session', other: '{n} sessions' }),
    untitled: 'Untitled session',
    offlineTitle: (value1: string | number) => `${value1} · not live`,
    offlineItems: (count: number) => `${plural(count, { one: '{n} item', other: '{n} items' })} before going offline`,
    offlineState: (value1: string | number) => `, ${value1}, not live`,
    waiting: 'Needs you',
    running: 'Running',
    failed: 'Failed',
    notLive: 'Not live',
    retryNow: 'Retry',
    retrying: 'Retrying…',
    offlineLabel: ', not live',
    noSessions: 'No sessions',
    seeAll: 'See all',
    seeAllOn: (name: string) => `See all on ${name}`,
    switchToComputer: 'Switch to this computer',
    switchToSession: 'Switch to this session',
    newSessionOn: (name: string) => `New session on ${name}`,
    newSession: 'New session',
    waitingCount: (count: number) => plural(count, { one: '{n} needs you', other: '{n} need you' }),
    failedCount: (count: number) => `${formatNumber(count)} failed`,
    runningCount: (count: number) => `${formatNumber(count)} running`,
    toggleComputer: (name: string) => `Toggle ${name}`,
    addProject: 'Add project',
    browseProjects: 'Browse projects',
    showMore: 'Show more',
    showLess: 'Show less',
    reorderComputer: 'Drag to reorder computers or press Alt + ↑ / ↓',
  },
)

/** Where the computer popover's rows lead; each is absent where this device cannot go there. */
export interface ComputerLinks {
  /** 设置 › 电脑, where the chip used to lead. */
  settings?: (() => void) | undefined
  /** 设置 › 设备; `count` asks the Host for the list, which only a device with 管理 may read. */
  devices?: { open: () => void; count: boolean } | undefined
  /** 连接新设备 on 设置 › 设备: only the Latch app on this Mac with 管理 pairs, behind its own locked surface. */
  connect?: (() => void) | undefined
  /** 添加电脑 on 设置 › 电脑: only this Mac's own page adds another computer. */
  addComputer?: (() => void) | undefined
}

/**
 * The computer this page talks to, as a small popover anchored where its name stands (a sheet on phones): its name, how
 * this window reaches it, the other computers the desktop app knows (and 添加电脑 where this page adds one), the devices,
 * and the ways to 连接新设备 and 设置.
 * Choosing a computer brings it on stage; the one on stage, and any other's context menu, can open a separate window.
 */
export function ComputerChip({
  snapshot,
  view,
  stageHostId,
  connection,
  transport,
  links,
  onSwitch,
  onOpenWindow,
  trigger,
  side = 'bottom',
  align = 'start',
}: {
  snapshot: AppSnapshot
  view: ComputersView | undefined
  /** The computer on this window's stage, which the chip names; the page's own when absent. */
  stageHostId?: string | undefined
  connection: ConnectionStatus
  /** How this window reaches the Host (`connectionTransport`), empty when it cannot tell. */
  transport: string
  links: ComputerLinks
  /** Brings a computer on this window's stage; absent on a page that cannot, where each opens in a window of its own. */
  onSwitch?: ((hostId: string) => void) | undefined
  /** Opens the computer on stage in a window of its own as well. */
  onOpenWindow?: ((hostId: string) => void) | undefined
  /** `title` is 「这台 Mac」 in the desktop app's own window once it lists computers, the computer's name otherwise. */
  trigger: (props: MenuTriggerProps, here: { name: string; title: string; state: string | undefined; several: boolean }) => ReactNode
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
}) {
  const computers = shellComputers()
  const page = typeof window === 'undefined' ? undefined : window.location
  const localPage = (page?.protocol === 'latch:' && page.hostname === 'app') || Boolean(computers && !currentShell()?.remote)
  const current =
    (localPage && stageHostId ? view?.computers.find(computer => computer.hostId === stageHostId) : undefined)
    ?? (page && currentDesktopComputer(view, page))
  const hostId = current?.hostId ?? hostView(snapshot)?.hostId
  const viewingEmbeddedRemote = Boolean(localPage && current && !current.local)
  const others = otherComputerRows(view, hostId, localPage ? snapshot.version : undefined)
  const [open, setOpen] = useState(false)
  const [switching, setSwitching] = useState<string>()
  const [switchError, setSwitchError] = useState('')
  const name =
    localPage && !viewingEmbeddedRemote
      ? computerName(snapshot.hostName, current?.name || thisComputer())
      : (current?.name ?? computerName(snapshot.hostName))
  const live = viewingEmbeddedRemote ? current!.state === 'online' : connection === 'connected'
  const currentStateWord = viewingEmbeddedRemote ? computerState(current!).text : CONNECTION_WORDS[connection]
  const address = current?.origin ? hostOf(current.origin) : viewingEmbeddedRemote ? '' : pageAddress(page)
  const how = [viewingEmbeddedRemote ? '' : transport, address].filter(Boolean).join(' · ')
  // This Mac's window brings a computer on its stage; any other page can only ask for a window of it.
  const destination = onSwitch ? '' : COPY.openComputerWindow
  const localId = view?.computers.find(computer => computer.local)?.hostId

  async function choose(targetHostId: string, close: () => void) {
    if (switching !== undefined) return
    if (onSwitch) {
      close()
      onSwitch(targetHostId)
      return
    }
    if (!computers) return
    setSwitchError('')
    setSwitching(targetHostId)
    try {
      const result = await computers.open(targetHostId)
      if (result.ok) close()
      else setSwitchError(result.error)
    } catch {
      setSwitchError('computer-switch-failed')
    } finally {
      setSwitching(undefined)
    }
  }
  return (
    <Popover
      label={COPY.computer}
      title={name}
      size="sm"
      side={side}
      align={align}
      onOpenChange={next => {
        setOpen(next)
        if (next) setSwitchError('')
      }}
      trigger={props =>
        trigger(props, {
          name,
          title: current?.local ? thisComputer() : name,
          state: current && current.state !== 'online' ? computerState(current).text : undefined,
          several: (view?.computers.length ?? 0) > 1,
        })
      }>
      <div className="computer-pop">
        <div className="computer-pop-here" data-computer-here="" aria-current="true">
          <span className="computer-pop-line">
            <LiveDot live={live} />
            <Tooltip content={name} describe={false}>
              <span className="computer-pop-name">{name}</span>
            </Tooltip>
            <span className="computer-pop-state">{currentStateWord}</span>
          </span>
          {how && <span className="computer-pop-how">{how}</span>}
        </div>
        {viewingEmbeddedRemote && onOpenWindow && (
          <div className="computer-pop-group">
            <MenuFooterLink icon={ExternalLink} chevron={false} closes onClick={() => onOpenWindow(current!.hostId)}>
              {COPY.openSeparateWindow}
            </MenuFooterLink>
          </div>
        )}
        {computers && (others.length > 0 || switchError || links.addComputer) && (
          <div className="computer-pop-group" role="group" aria-label={COPY.otherComputers}>
            {destination && others.length > 0 && <div className="computer-pop-destination">{destination}</div>}
            {others.map(row => (
              <OtherComputer
                key={row.hostId}
                row={row}
                busy={switching !== undefined}
                pending={switching === row.hostId ? COPY.opening : ''}
                destination={destination}
                onChoose={close => void choose(row.hostId, close)}
                openLabel={row.hostId === localId ? COPY.openMainWindow : COPY.openSeparateWindow}
                onOpen={() => void computers.open(row.hostId)}
                onManage={links.settings}
              />
            ))}
            {switchError && (
              <InlineNotice tone="error">
                {describeFailure(0, switchError, { fallback: describeFailure(0, 'computer-switch-failed') })}
              </InlineNotice>
            )}
            {links.addComputer && (
              <MenuFooterLink icon={PlusGlyph} chevron={false} closes onClick={links.addComputer}>
                {COPY.addComputer}
              </MenuFooterLink>
            )}
          </div>
        )}
        {(links.devices || links.connect || links.settings) && (
          <div className="computer-pop-group">
            {links.devices && <DevicesRow open={open} links={links.devices} snapshot={snapshot} />}
            {links.connect && (
              <MenuFooterLink icon={PlusGlyph} chevron={false} closes onClick={links.connect}>
                {COPY.connect}
              </MenuFooterLink>
            )}
            {links.settings && (
              <MenuFooterLink icon={SettingsGlyph} closes onClick={links.settings}>
                {COPY.settings}
              </MenuFooterLink>
            )}
          </div>
        )}
      </div>
    </Popover>
  )
}

/** The trigger in a sidebar's head: the computer's name, its state when it is not online, and the chevron. */
export function SidebarComputerTrigger({ props, name, state }: { props: MenuTriggerProps; name: string; state: string | undefined }) {
  return (
    <Tooltip content={name} describe={false}>
      <button {...props} type="button" className="sidebar-host sidebar-host-menu">
        <LaptopGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
        <span className="sidebar-host-name">{name}</span>
        {state && <span className="sidebar-host-state">{state}</span>}
        <UpDownGlyph className="sidebar-host-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
    </Tooltip>
  )
}

function OtherComputer({
  row,
  busy,
  pending,
  destination,
  onChoose,
  openLabel,
  onOpen,
  onManage,
}: {
  row: OtherComputerRow
  busy: boolean
  pending: string
  destination: string
  onChoose: (close: () => void) => void
  openLabel: string
  onOpen: () => void
  onManage: (() => void) | undefined
}) {
  const close = useLayerClose()
  return (
    <div className="computer-pop-row" data-computer-row={row.hostId}>
      <Tooltip content={row.detail ? `${row.name} · ${row.detail}` : row.name} describe={false}>
        <button
          type="button"
          className="ui-menu-footer-link computer-pop-other"
          aria-disabled={busy || undefined}
          aria-description={[destination, row.detail].filter(Boolean).join(' · ') || undefined}
          onClick={() => onChoose(close)}>
          <span className="ui-menu-item-lead">
            <span className="computer-dot" data-state={row.state} aria-hidden="true" />
          </span>
          <span className="computer-pop-other-text">
            <span className="computer-pop-other-name">{row.name}</span>
            <span className="computer-pop-other-state" aria-live="polite">
              {pending || row.text}
            </span>
          </span>
          <span className="computer-pop-other-meta">
            {row.older && <span className="computer-older">{COPY.oldBuild}</span>}
            {row.count > 0 && <span className="computer-count">{row.count}</span>}
          </span>
        </button>
      </Tooltip>
      <Menu
        label={COPY.actions(row.name)}
        context={rowOf('.computer-pop-row')}
        sections={[
          {
            id: 'computer',
            items: [
              { id: 'open', label: openLabel, disabled: busy, leading: <Icon icon={LaptopGlyph} size={14} />, onSelect: onOpen },
              ...(onManage
                ? [{ id: 'manage', label: COPY.settings, leading: <Icon icon={SettingsGlyph} size={14} />, onSelect: onManage }]
                : []),
            ],
          },
        ]}
      />
    </div>
  )
}

/** 设备 with how many this Host lists, read once each time the popover opens (a device with 管理 only). */
function DevicesRow({ open, links, snapshot }: { open: boolean; links: NonNullable<ComputerLinks['devices']>; snapshot: AppSnapshot }) {
  const request = useApi()
  const [count, setCount] = useState<number | null>(null)
  const self = snapshot.device.id
  useEffect(() => {
    if (!open || !links.count) return undefined
    let active = true
    request<{ devices: Device[] }>('devices')
      .then(next => {
        if (active) setCount(listedDevices(next.devices, self).length)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [open, links.count, self, request])
  return (
    <MenuFooterLink icon={DevicesGlyph} closes onClick={links.open}>
      <span className="computer-pop-devices">
        {COPY.devices}
        {count !== null && <span className="computer-pop-count">{COPY.deviceCount(count)}</span>}
      </span>
    </MenuFooterLink>
  )
}

/** The address of this page where it is a web address; the desktop app's own scheme names none. */
function pageAddress(location: Location | undefined): string {
  if (location?.protocol !== 'http:' && location?.protocol !== 'https:') return ''
  // The Host's per-identity loopback alias (h-<hostId>.localhost) says nothing a person reads: its port does.
  return /^h-[a-z2-7]{52}\.localhost$/u.test(location.hostname) ? `localhost:${location.port}` : location.host
}

export function OtherWaitingTitle() {
  return (
    <span className="other-computers-label">
      <span>{COPY.otherComputers}</span> · {COPY.waiting}
    </span>
  )
}

/**
 * 需要你's rows from other computers, after this computer's own: a computer that answers lists its sessions, each with
 * its name on the second line, and clicking one switches the main window's stage to that session (⌘+click opens a
 * separate window). One that does not answer is a single grey row, 「离线前 N 项」: what waited before it went, not live.
 */
export const OtherComputersWaiting = memo(function OtherComputersWaiting({
  sharedShelf,
  others,
  now,
  onOpenSession,
  onSwitchComputer,
}: {
  sharedShelf: boolean
  others: readonly OtherWaiting[]
  now?: number | undefined
  onOpenSession?: ((hostId: string, taskId: string, separateWindow?: boolean) => void) | undefined
  onSwitchComputer?: ((hostId: string) => void) | undefined
}) {
  const api = shellComputers()
  if (others.length === 0 || !api) return null
  const openWaiting = (hostId: string, taskId: string, separateWindow: boolean) => {
    if (onOpenSession) {
      onOpenSession(hostId, taskId, separateWindow)
      return
    }
    void api.open(hostId, taskId)
  }
  const openComputer = (hostId: string, separateWindow: boolean) => {
    if (!separateWindow && onSwitchComputer) {
      onSwitchComputer(hostId)
      return
    }
    void api.open(hostId)
  }
  return (
    <div className="other-computers" data-other-computers="">
      {sharedShelf && <p className="other-computers-label">{COPY.otherComputers}</p>}
      <ul>
        {others.map(({ computer, items, live }) =>
          live ? (
            items.map(item => {
              const title = item.title || COPY.untitled
              const words = ATTENTION_WORDS[item.kind]
              return (
                <li key={`${computer.hostId}:${item.taskId}`} className="session-entry">
                  <div className="session-item is-strong" data-computer-item={computer.hostId}>
                    <Tooltip content={`${computer.name} · ${title}`} describe={false}>
                      <button
                        type="button"
                        className="session-item-main"
                        data-attention-task={item.taskId}
                        onClick={event => openWaiting(computer.hostId, item.taskId, event.metaKey)}>
                        <span className="session-line">
                          <span className="session-title">{title}</span>
                          <span className="session-status ui-status-time">
                            <SessionAge at={item.since} now={now} />
                          </span>
                        </span>
                        <span className="session-meta" aria-hidden="true">
                          <span className="computer-dot session-computer-dot" data-state={computer.state} />
                          <span className="session-computer">{computer.name}</span>
                          <span className="session-wait">{`· ${words}`}</span>
                        </span>
                        <span className="sr-only">{`，${computer.name}，${words}`}</span>
                      </button>
                    </Tooltip>
                  </div>
                </li>
              )
            })
          ) : (
            <li key={computer.hostId} className="session-entry">
              <div className="session-item" data-computer-item={computer.hostId} data-stale="">
                <Tooltip content={COPY.offlineTitle(computer.name)} describe={false}>
                  <button type="button" className="session-item-main" onClick={event => openComputer(computer.hostId, event.metaKey)}>
                    <span className="session-line">
                      <span className="session-title">{computer.name}</span>
                      <span className="other-computers-stale">{COPY.offlineItems(items.length)}</span>
                    </span>
                    <span className="session-meta" aria-hidden="true">
                      <span className="computer-dot session-computer-dot" data-state={computer.state} />
                      <span className="session-meta-rest">{computerState(computer).text}</span>
                    </span>
                    <span className="sr-only">{COPY.offlineState(computerState(computer).text)}</span>
                  </button>
                </Tooltip>
              </div>
            </li>
          ),
        )}
      </ul>
    </div>
  )
})

/**
 * Shared Level-1 header for every device in the unified multi-device sidebar (both this Mac and paired remote
 * computers): fold chevron, click-to-switch main target with status dot, laptop glyph, name, optional status text,
 * activity summary mark, total session count and hover actions.
 */
export function DeviceHeader({
  name,
  hint,
  state,
  stateText,
  stateTone = 'neutral',
  active,
  folded,
  onFold,
  onSelect,
  selectClassName,
  count,
  activity,
  actions,
  reorder,
}: {
  name: string
  hint: string
  state: string
  stateText?: string | undefined
  stateTone?: OtherComputerList['stateTone'] | undefined
  active: boolean
  folded?: boolean | undefined
  onFold?: (() => void) | undefined
  onSelect: (separateWindow: boolean) => void
  selectClassName?: string | undefined
  count?: number | undefined
  activity?: FoldSummary | undefined
  actions?: ReactNode
  reorder?: ProjectReorder
}) {
  const total = count !== undefined && count > 0 ? COPY.sessions(count) : undefined
  const glyph = (
    <span className="device-indicator" aria-hidden="true">
      <LaptopGlyph className="device-glyph other-computer-glyph" size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} />
      <span className="computer-dot other-computer-dot" data-state={state} />
    </span>
  )
  return (
    <div className="device-head other-computer-head" data-folded={folded ? '' : undefined} data-active={active ? '' : undefined}>
      <Tooltip content={total ? `${hint} · ${total}` : hint} describe={false}>
        <button
          type="button"
          className={selectClassName ? `device-select ${selectClassName}` : 'device-select'}
          aria-current={active ? 'true' : undefined}
          aria-description={[activity?.words, total].filter(Boolean).join(' · ') || undefined}
          onClick={event => onSelect(event.metaKey)}
          {...reorder}>
          {reorder ? (
            <span className="project-grip" title={COPY.reorderComputer}>
              {glyph}
            </span>
          ) : (
            glyph
          )}
          <span className="device-name other-computer-name">{name}</span>
          {stateText && (
            <span className="device-state other-computer-state" data-tone={stateTone}>
              {stateText}
            </span>
          )}
        </button>
      </Tooltip>
      {onFold && (
        <button type="button" className="device-fold" aria-expanded={!folded} aria-label={COPY.toggleComputer(name)} onClick={onFold}>
          <ChevronRightGlyph className="device-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        </button>
      )}
      <span className="device-tail">
        {folded && !activity && count !== undefined && count > 0 && <span className="device-count">{formatNumber(count)}</span>}
        {folded && activity && (
          <span className="row-end">
            <StateMark state={activity.mark} />
          </span>
        )}
        {actions && <span className="device-actions">{actions}</span>}
      </span>
    </div>
  )
}

/**
 * Level-1 device container for this Mac in the unified multi-device sidebar (shown once other computers are paired):
 * shares the exact visual grammar of remote computers with fold toggle, live dot, active highlight, activity mark,
 * quick + action, menu and an indented tree body wrapping this Mac's projects and sessions.
 */
export const LocalComputerBar = memo(function LocalComputerBar({
  name,
  connection,
  active,
  folded = false,
  onFold,
  count,
  activity,
  onSelect,
  onNew,
  onCreateProject,
  onBrowseProjects,
  onManageComputers,
  children,
}: {
  name: string
  connection: ConnectionStatus
  active: boolean
  folded?: boolean | undefined
  onFold?: (() => void) | undefined
  count?: number | undefined
  activity?: FoldSummary | undefined
  onSelect: () => void
  onNew: () => void
  onCreateProject?: (() => void) | undefined
  onBrowseProjects?: (() => void) | undefined
  onManageComputers?: ((hostId?: string) => void) | undefined
  children?: ReactNode
}) {
  const state = connection === 'connected' ? 'online' : connection === 'offline' ? 'offline' : 'connecting'
  const label = thisComputer()
  const stateText = connection === 'connected' ? undefined : CONNECTION_WORDS[connection]
  const hint = [label, name && name !== label ? name : undefined, CONNECTION_WORDS[connection], activity?.words].filter(Boolean).join(' · ')
  const menuSections = useCallback(
    () => [
      {
        id: 'local-computer',
        items: [
          ...(!active ? [{ id: 'switch', label: COPY.switchToComputer, leading: <Icon icon={LaptopGlyph} size={14} />, onSelect }] : []),
          { id: 'new', label: COPY.newSession, leading: <Icon icon={PlusGlyph} size={14} />, onSelect: onNew },
          ...(onCreateProject
            ? [
                {
                  id: 'add-project',
                  label: COPY.addProject,
                  leading: <Icon icon={FolderGlyph} size={14} />,
                  onSelect: onCreateProject,
                },
              ]
            : []),
          ...(onBrowseProjects
            ? [
                {
                  id: 'browse-projects',
                  label: COPY.browseProjects,
                  leading: <Icon icon={FolderGlyph} size={14} />,
                  onSelect: onBrowseProjects,
                },
              ]
            : []),
          ...(onManageComputers
            ? [{ id: 'manage', label: COPY.settings, leading: <Icon icon={SettingsGlyph} size={14} />, onSelect: onManageComputers }]
            : []),
        ],
      },
    ],
    [active, onSelect, onNew, onCreateProject, onBrowseProjects, onManageComputers],
  )
  const actions = (
    <>
      {onCreateProject && (
        <IconButton
          size="xs"
          label={`${label} · ${COPY.addProject}`}
          tooltip={COPY.addProject}
          icon={FolderPlus}
          onClick={onCreateProject}
        />
      )}
      <IconButton size="xs" label={COPY.newSessionOn(label)} tooltip={COPY.newSession} icon={PlusGlyph} onClick={onNew} />
      {(onCreateProject || onBrowseProjects || onManageComputers || !active) && (
        <Menu
          label={COPY.actions(label)}
          placement="bottom-end"
          context={rowOf('.device-head')}
          trigger={props => <IconButton {...props} size="xs" label={COPY.actions(label)} icon={MoreGlyph} />}
          sections={menuSections}
        />
      )}
    </>
  )
  return (
    <section
      className="device-section local-computer-bar"
      aria-label={label}
      data-local-computer=""
      data-flip-id={LOCAL_COMPUTER_SHELF}
      data-flip-scope=""
      data-active={active ? '' : undefined}
      data-state={state}>
      <DeviceHeader
        name={label}
        hint={hint}
        state={state}
        stateText={stateText}
        stateTone={state === 'connecting' ? 'running' : 'neutral'}
        active={active}
        folded={onFold ? folded : undefined}
        onFold={onFold}
        onSelect={onSelect}
        selectClassName="local-computer-select"
        count={count}
        activity={activity}
        actions={actions}
      />
      {children !== undefined && (
        <Collapse open={!folded}>
          <div className="device-body">{children}</div>
        </Collapse>
      )}
    </section>
  )
})

function summarizeRemoteCounts(waitingCount: number, failedCount: number, runningCount: number): FoldSummary | undefined {
  const parts: string[] = []
  let mark: FoldSummary['mark'] | undefined
  if (waitingCount > 0) {
    mark ??= 'waiting'
    parts.push(COPY.waitingCount(waitingCount))
  }
  if (failedCount > 0) {
    mark ??= 'failed'
    parts.push(COPY.failedCount(failedCount))
  }
  if (runningCount > 0) {
    mark ??= 'running'
    parts.push(COPY.runningCount(runningCount))
  }
  return mark ? { mark, quiet: waitingCount > 0 ? 'waiting' : runningCount > 0 ? 'running' : mark, words: parts.join(' · ') } : undefined
}

function computerActivitySummary(list: OtherComputerList): FoldSummary | undefined {
  if (!list.live) return undefined
  return summarizeRemoteCounts(list.waitingCount, list.failedCount, list.runningCount)
}

const projectActivitySummary = (sessions: readonly ComputerSession[], needsYou: readonly NeedsYouItem[]): FoldSummary | undefined =>
  foldSummary(
    sessions.map(({ status }) => (status === 'idle' ? undefined : status)),
    needsYouAmong(
      needsYou,
      sessions.map(session => session.taskId),
    ),
  )

const SESSION_WORDS: Record<ComputerSession['status'], string | undefined> = {
  get waiting() {
    return COPY.waiting
  },
  get running() {
    return COPY.running
  },
  get failed() {
    return COPY.failed
  },
  idle: undefined,
}

/** Drawn as this Mac's rows are; the words are in its hover and name. */
const RemoteSessionRow = memo(function RemoteSessionRow({
  hostId,
  hostName,
  projectName,
  session,
  live,
  selected,
  now,
  onOpenSession,
}: {
  hostId: string
  hostName: string
  projectName: string
  session: ComputerSession
  live: boolean
  selected: boolean
  now?: number | undefined
  onOpenSession: (hostId: string, taskId: string, separateWindow: boolean) => void
}) {
  const title = session.title || COPY.untitled
  const word = live ? SESSION_WORDS[session.status] : undefined
  const links = useContext(ProjectShortcuts)
  const pin = useMemo(() => links?.toggle(hostId, 'session', session.taskId), [links, hostId, session.taskId])
  const status = live ? session.status : 'idle'
  const menuSections = useCallback(
    () => [
      {
        id: 'session',
        items: [
          {
            id: 'switch',
            label: COPY.switchToSession,
            icon: LaptopGlyph,
            onSelect: () => onOpenSession(hostId, session.taskId, false),
          },
          ...(pin ? [pin] : []),
          {
            id: 'open-window',
            label: COPY.openSeparateWindow,
            icon: ExternalLink,
            onSelect: () => onOpenSession(hostId, session.taskId, true),
          },
        ],
      },
    ],
    [hostId, session.taskId, onOpenSession, pin],
  )
  return (
    <li className="session-entry">
      <SessionRow
        title={title}
        selected={selected}
        strong={!selected && (status === 'waiting' || status === 'failed')}
        remoteLabel={COPY.actions(title)}
        menu={menuSections}
        data-computer-item={hostId}
        data-stale={live ? undefined : ''}>
        <Tooltip
          side="right"
          content={
            <RowPeek
              title={title}
              icon={<MarkTile mark={session.mark} size={14} bare />}
              before={[word]}
              at={session.updatedAt}
              now={now}
              after={[projectName, hostName]}
            />
          }
          describe={false}>
          <button
            type="button"
            className="session-item-main other-session-main"
            data-other-task={session.taskId}
            aria-current={selected ? 'page' : undefined}
            onClick={event => onOpenSession(hostId, session.taskId, event.metaKey)}>
            <span className="session-line">
              <SessionLead mark={status === 'idle' ? undefined : status}>
                <MarkTile mark={session.mark} size={14} bare />
              </SessionLead>
              <span className="session-title">{title}</span>
            </span>
            <span className="sr-only">{`，${hostName}，${projectName}${word ? `，${word}` : ''}${live ? '' : COPY.offlineLabel}`}</span>
          </button>
        </Tooltip>
      </SessionRow>
    </li>
  )
})

export type StartOnComputer = (hostId: string, destination?: ComputerDestination) => void

export function remoteSettingsItems(
  hostId: string,
  managed: boolean,
  navigate: (hostId: string, destination: ComputerDestination) => void,
) {
  if (!managed) return []
  return [
    {
      id: 'project-add',
      label: COPY.addProject,
      leading: <Icon icon={FolderPlus} size={14} />,
      onSelect: () => navigate(hostId, { kind: 'add-project' }),
    },
    {
      id: 'workspaces',
      label: COPY.remoteProjects,
      leading: <Icon icon={FolderGlyph} size={14} />,
      onSelect: () => navigate(hostId, { kind: 'settings', section: 'workspaces' }),
    },
    {
      id: 'engines',
      label: COPY.remoteHarnesses,
      leading: <Icon icon={Cpu} size={14} />,
      onSelect: () => navigate(hostId, { kind: 'settings', section: 'engines' }),
    },
    {
      id: 'providers',
      label: COPY.remoteProviders,
      leading: <Icon icon={Network} size={14} />,
      onSelect: () => navigate(hostId, { kind: 'settings', section: 'providers' }),
    },
    ...(shellComputers()?.sshTools
      ? [
          {
            id: 'ssh-tools',
            label: COPY.sshTools,
            leading: <Icon icon={SquareTerminal} size={14} />,
            onSelect: () => {
              void shellComputers()?.sshTools?.show(hostId)
            },
          },
        ]
      : []),
  ]
}

/**
 * What became of asking for another computer, at the sidebar's foot: a quiet line while it connects, then why not, with
 * the ways on. `openWindow` stands in for retrying when the computer can only be worked with in a window of its own.
 */
export function ComputerFeedback({
  text,
  failed,
  retry,
  close,
  cancel,
  openWindow,
}: {
  text: string
  failed: boolean
  retry: () => void
  close: () => void
  /** Stops waiting for a computer that has not answered yet. */
  cancel?: (() => void) | undefined
  openWindow?: (() => void) | undefined
}) {
  return (
    <div className="computer-feedback" role={failed ? 'alert' : 'status'} data-failed={failed ? '' : undefined}>
      <span>{text}</span>
      {failed ? (
        <div>
          {openWindow ? (
            <button type="button" className="other-computer-empty-action" onClick={openWindow}>
              {COPY.openSeparateWindow}
            </button>
          ) : (
            <button type="button" className="other-computer-empty-action" onClick={retry}>
              {COPY.retry}
            </button>
          )}
          <button type="button" className="other-computer-empty-action" onClick={close}>
            {COPY.dismiss}
          </button>
        </div>
      ) : (
        cancel && (
          <div>
            <button type="button" className="other-computer-empty-action" onClick={cancel}>
              {COPY.cancelOpening}
            </button>
          </div>
        )
      )}
    </div>
  )
}

function RemoteHistory({
  list,
  after,
  now,
  activeTaskId,
  onOpenSession,
}: {
  list: OtherComputerList
  after: string
  now: number | undefined
  activeTaskId: string | undefined
  onOpenSession: (hostId: string, taskId: string, separateWindow: boolean) => void
}) {
  const [page, setPage] = useState<{ items: ComputerSession[]; hasMore: boolean }>()
  const [state, setState] = useState<'ready' | 'busy' | 'failed'>('ready')
  const more = async () => {
    setState('busy')
    const next = await shellComputers()
      ?.olderSessions?.(list.hostId, page?.items.at(-1)?.taskId ?? after)
      .catch(() => undefined)
    setState(next ? 'ready' : 'failed')
    if (next) {
      setPage(previous => {
        if (!previous) return next
        const seen = new Set(previous.items.map(item => item.taskId))
        return { items: [...previous.items, ...next.items.filter(item => !seen.has(item.taskId))], hasMore: next.hasMore }
      })
    }
  }
  return (
    <>
      {page && (
        <ul className="other-computer-flat" aria-label={COPY.older}>
          {page.items.map(session => (
            <RemoteSessionRow
              key={session.taskId}
              hostId={list.hostId}
              hostName={list.name}
              projectName={session.project?.name ?? COPY.noProject}
              session={session}
              live={list.live}
              selected={activeTaskId === session.taskId}
              now={now}
              onOpenSession={onOpenSession}
            />
          ))}
        </ul>
      )}
      {(!page || page.hasMore) && (
        <button type="button" className="other-computer-more" data-other-more="" disabled={state === 'busy'} onClick={() => void more()}>
          {state === 'busy' ? COPY.loadingOlder : state === 'failed' ? COPY.loadFailed : COPY.older}
        </button>
      )}
      {page && (
        <button
          type="button"
          className="other-computer-more"
          disabled={state === 'busy'}
          onClick={() => {
            setPage(undefined)
            setState('ready')
          }}>
          {COPY.latest}
        </button>
      )}
    </>
  )
}

const RemoteProjectNode = memo(function RemoteProjectNode({
  hostId,
  hostName,
  project,
  projectKey,
  moreKey,
  projectShut,
  whole,
  limited,
  live,
  activeTaskId,
  now,
  onFold,
  onOpenSession,
  start,
  reorder,
}: {
  hostId: string
  hostName: string
  project: OtherProject
  projectKey: string
  moreKey: string
  projectShut: boolean
  start?: StartOnComputer | undefined
  whole: boolean
  limited: boolean
  live: boolean
  activeTaskId: string | undefined
  now?: number | undefined
  onFold: (id: string) => void
  onOpenSession: (hostId: string, taskId: string, separateWindow: boolean) => void
  reorder?: ProjectReorder
}) {
  const { all } = useContext(NeedsYouContext)
  const projectActivity = useMemo(() => (live ? projectActivitySummary(project.sessions, all) : undefined), [project.sessions, live, all])
  const [expanded, expand] = useState(false)
  const { direct, background } = useMemo(() => {
    const grouped = project.sessions.filter(s => s.background)
    return { background: grouped, direct: grouped.length ? project.sessions.filter(s => !s.background) : project.sessions }
  }, [project.sessions])
  const cut = useMemo(
    () => (limited ? cutRemoteSessions(direct, whole ? null : activeTaskId) : { head: direct, rest: [] }),
    [limited, direct, whole, activeTaskId],
  )
  const waitingRooms = live ? (project.rooms?.filter(room => room.status === 'waiting' || room.status === 'failed') ?? []) : []
  const waitCount = live ? (project.activity?.waiting ?? 0) : 0
  const needs = useMemo(
    () => (project.id ? needsYouIn(all, { host: hostId, project: project.id }).filter(countsForInbox) : []),
    [all, hostId, project.id],
  )
  const busy = live && !!project.activity?.running
  const moreHidden = useMemo(
    () => (live && cut.rest.length > 0 && !whole && !projectShut ? projectActivitySummary(cut.rest, all) : undefined),
    [cut.rest, whole, projectShut, live, all],
  )
  const links = useContext(ProjectShortcuts)
  const jump = project.id && links ? () => links.open(hostId, 'project', project.id!) : undefined
  const selected = project.id && hostId === links?.activeHostId && links.active === project.id
  const pin = project.id && links?.toggle(hostId, 'project', project.id)
  const pinTrigger = (props: MenuTriggerProps) => <IconButton {...props} size="xs" label={COPY.actions(project.name)} icon={MoreGlyph} />
  const lead = project.activity?.hasCoordinator ? PIN_COPY.coordinated : undefined
  const [labelRef, cutName] = useCutText<HTMLSpanElement>(project.name)
  const projectHint = cutName ? [project.name, hostName, lead].filter(Boolean).join(' · ') : undefined
  const visitWaiting = () => {
    // A directory says a session waits before that computer's own list can name it.
    const session =
      project.sessions.find(row => needs.some(item => item.sessions.includes(row.taskId)))
      ?? project.sessions.find(row => row.status === 'waiting' || row.status === 'failed')
    if (session) onOpenSession(hostId, session.taskId, false)
    else if (waitingRooms[0] && links) links.openRoom(hostId, waitingRooms[0].id)
    else jump?.()
  }
  return (
    <div
      className="other-computer-project"
      data-other-project={project.id ?? ''}
      data-flip-id={`remote-project:${hostId}:${project.id ?? 'none'}`}
      data-flip-scope="">
      <div
        className={'shelf-head other-project-head' + (jump ? ' project-destination' : ' shelf-row')}
        data-folded={projectShut ? '' : undefined}
        data-active={selected ? '' : undefined}>
        {jump && (
          <button
            type="button"
            className="project-fold project-grip"
            aria-expanded={!projectShut}
            aria-label={PIN_COPY.fold(project.name)}
            onClick={() => onFold(projectKey)}
            onPointerDown={reorder?.onPointerDown}
            onClickCapture={reorder?.onClickCapture}>
            <ChevronRightGlyph className="project-fold-icon" size={14} aria-hidden="true" />
          </button>
        )}
        <Tooltip side="right" content={projectHint} describe={false}>
          <button
            type="button"
            className={'shelf-toggle other-project-toggle' + (jump ? ' project-open' : '')}
            aria-expanded={jump ? undefined : !projectShut}
            aria-label={jump ? PIN_COPY.open(project.name) : undefined}
            aria-description={[lead, projectShut && projectActivity?.words].filter(Boolean).join(' · ') || undefined}
            aria-current={selected ? 'page' : undefined}
            onClick={jump ?? (() => onFold(projectKey))}
            {...reorder}>
            {!jump && (
              <span className={reorder && 'project-grip'}>
                <ChevronRightGlyph className="shelf-chevron" size={14} aria-hidden="true" />
              </span>
            )}
            <span ref={labelRef} className="shelf-label other-computer-project-name">
              {project.name}
            </span>
          </button>
        </Tooltip>
        <ShelfEnd
          name={project.name}
          waits={
            waitCount
              ? {
                  count: waitCount,
                  failed: needs.length === waitCount && needs.every(item => item.notification.kind === 'failed'),
                  open: visitWaiting,
                }
              : undefined
          }
          mark={projectShut ? (projectActivity?.quiet === 'waiting' ? 'waiting' : busy ? 'running' : projectActivity?.quiet) : undefined}
          actions={
            (pin || (live && start && project.id)) && (
              <>
                {live && start && project.id && (
                  <IconButton
                    size="xs"
                    label={COPY.projectStart(project.name, hostName)}
                    tooltip={COPY.newSession}
                    icon={PlusGlyph}
                    onClick={() => start(hostId, { kind: 'new-session', workspaceId: project.id! })}
                  />
                )}
                {pin && (
                  <Menu
                    label={COPY.actions(project.name)}
                    placement="bottom-start"
                    context={rowOf('.other-project-head')}
                    trigger={pinTrigger}
                    sections={[
                      {
                        id: 'project',
                        items: [{ id: pin.id, label: pin.label, leading: <Icon icon={pin.icon} size={14} />, onSelect: pin.onSelect }],
                      },
                    ]}
                  />
                )}
              </>
            )
          }
        />
      </div>
      <Collapse open={!projectShut && (project.sessions.length > 0 || !!project.rooms?.length)} lazy className="other-project-collapse">
        <ul className="other-project-sessions">
          {cut.head.map(session => (
            <RemoteSessionRow
              key={session.taskId}
              hostId={hostId}
              hostName={hostName}
              projectName={project.name}
              session={session}
              live={live}
              selected={activeTaskId === session.taskId}
              now={now}
              onOpenSession={onOpenSession}
            />
          ))}
        </ul>
        {cut.rest.length > 0 && (
          <>
            <Collapse className="session-rest" open={whole} lazy>
              <ul className="other-project-sessions">
                {cut.rest.map(session => (
                  <RemoteSessionRow
                    key={session.taskId}
                    hostId={hostId}
                    hostName={hostName}
                    projectName={project.name}
                    session={session}
                    live={live}
                    selected={activeTaskId === session.taskId}
                    now={now}
                    onOpenSession={onOpenSession}
                  />
                ))}
              </ul>
            </Collapse>
            <Tooltip side="right" content={moreHidden?.words}>
              <button type="button" className="session-more other-session-more" aria-expanded={whole} onClick={() => onFold(moreKey)}>
                <span>{whole ? COPY.showLess : COPY.showMore}</span>
                {moreHidden && <StateMark state={moreHidden.mark} />}
              </button>
            </Tooltip>
          </>
        )}
        {links
          && project.rooms?.map(room => (
            <button
              type="button"
              key={room.id}
              className="project-child"
              aria-current={links.activeHostId === hostId && links.room === room.id ? 'page' : undefined}
              aria-label={PIN_COPY.room + ' ' + room.title}
              onClick={() => links.openRoom(hostId, room.id)}>
              <MessagesSquare aria-hidden="true" size={14} />
              <span>{room.title}</span>
              {live && room.status !== 'idle' && <StateMark state={room.status} />}
            </button>
          ))}
        {!!background.length && (
          <>
            <button className="project-child project-workers" type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>
              <ListChecks aria-hidden="true" size={14} />
              <span>
                {PIN_COPY.workers} · {background.length}
              </span>
              <ChevronRightGlyph className="project-fold-icon" aria-hidden="true" size={12} />
            </button>
            {expanded && (
              <ul className="other-project-sessions">
                {background.map(session => (
                  <RemoteSessionRow
                    key={session.taskId}
                    hostId={hostId}
                    hostName={hostName}
                    projectName={project.name}
                    session={session}
                    live={live}
                    selected={activeTaskId === session.taskId}
                    now={now}
                    onOpenSession={onOpenSession}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </Collapse>
    </div>
  )
})

const RemoteComputerSection = memo(function RemoteComputerSection({
  list,
  shut,
  layout,
  active,
  activeTaskId,
  folded,
  limited,
  now,
  onFold,
  onSwitchComputer,
  onOpenSession,
  onStartOnComputer,
  onManageComputers,
  reorder,
  onReorderRemoteProjects,
}: {
  list: OtherComputerList
  shut: boolean
  layout: SessionLayout
  active: boolean
  activeTaskId: string | undefined
  folded: ReadonlySet<string>
  limited: boolean
  now?: number | undefined
  onFold: (id: string) => void
  onSwitchComputer: (hostId: string, separateWindow?: boolean) => void
  onOpenSession: (hostId: string, taskId: string, separateWindow: boolean) => void
  onStartOnComputer: StartOnComputer
  onManageComputers?: ((hostId?: string) => void) | undefined
  reorder?: ProjectReorder
  onReorderRemoteProjects?: ((hostId: string, ids: string[]) => void) | undefined
}) {
  const id = computerShelfKey(list.hostId)
  const activity = useMemo(() => computerActivitySummary(list), [list])
  const stateText = list.live ? undefined : list.stateWord
  const hint = [list.name, list.detail || list.stateText, activity?.words].filter(Boolean).join(' · ')
  const projectIds = useMemo(
    () => (layout === 'project' ? list.projects.flatMap(project => (project.id !== null ? [project.id] : [])) : []),
    [layout, list.projects],
  )
  const saveProjectOrder = useMemo(
    () => (onReorderRemoteProjects ? (ids: string[]) => onReorderRemoteProjects(list.hostId, ids) : undefined),
    [onReorderRemoteProjects, list.hostId],
  )
  const projectReorder = useSidebarReorder({
    ids: projectIds,
    save: saveProjectOrder,
    itemSelector: '.other-computer-project[data-other-project]:not([data-other-project=""])',
    itemIdOf: element => element.dataset.otherProject || undefined,
    gripSelector: '.project-grip',
    labelOf: button =>
      button.closest('.shelf-head')?.querySelector('.other-computer-project-name')?.textContent ?? button.textContent ?? '',
  })
  const menuSections = useCallback(
    () => [
      {
        id: 'computer',
        items: [
          {
            id: 'switch',
            label: COPY.switchToComputer,
            leading: <Icon icon={LaptopGlyph} size={14} />,
            onSelect: () => onSwitchComputer(list.hostId, false),
          },
          ...(list.live && list.canRun !== false
            ? [
                {
                  id: 'new',
                  label: COPY.newSession,
                  leading: <Icon icon={PlusGlyph} size={14} />,
                  onSelect: () => onStartOnComputer(list.hostId),
                },
              ]
            : []),
          {
            id: 'open-window',
            label: COPY.openSeparateWindow,
            leading: <Icon icon={ExternalLink} size={14} />,
            onSelect: () => onSwitchComputer(list.hostId, true),
          },
          ...remoteSettingsItems(list.hostId, list.live && list.managed === true, onStartOnComputer),
          ...(onManageComputers
            ? [
                {
                  id: 'manage',
                  label: COPY.connectionSettings,
                  leading: <Icon icon={SettingsGlyph} size={14} />,
                  onSelect: () => onManageComputers(list.hostId),
                },
              ]
            : []),
        ],
      },
    ],
    [list.hostId, list.live, list.canRun, list.managed, onSwitchComputer, onStartOnComputer, onManageComputers],
  )
  const focused = useContext(ProjectShortcuts)?.focus === list.hostId
  const handleFold = useCallback(() => onFold(id), [onFold, id])
  const handleSelect = useCallback(
    (separateWindow: boolean) => onSwitchComputer(list.hostId, separateWindow),
    [onSwitchComputer, list.hostId],
  )
  const handleStart = useCallback(() => onStartOnComputer(list.hostId), [onStartOnComputer, list.hostId])
  const handleAddProject = useCallback(() => onStartOnComputer(list.hostId, { kind: 'add-project' }), [onStartOnComputer, list.hostId])
  const actions = (
    <>
      {list.live && list.managed === true && (
        <IconButton
          size="xs"
          label={`${list.name} · ${COPY.addProject}`}
          tooltip={COPY.addProject}
          icon={FolderPlus}
          data-other-add-project={list.hostId}
          onClick={handleAddProject}
        />
      )}
      {list.live && list.canRun !== false && (
        <IconButton
          size="xs"
          label={COPY.newSessionOn(list.name)}
          tooltip={COPY.newSession}
          icon={PlusGlyph}
          data-other-new={list.hostId}
          onClick={handleStart}
        />
      )}
      <Menu
        label={COPY.actions(list.name)}
        placement="bottom-end"
        context={rowOf('.device-head')}
        trigger={props => <IconButton {...props} size="xs" label={COPY.actions(list.name)} icon={MoreGlyph} />}
        sections={menuSections}
      />
    </>
  )
  // An offline computer is looked at again on its own schedule, which backs off to minutes. This asks now.
  const [retrying, setRetrying] = useState(false)
  const canRetry =
    (list.state === 'offline' || list.state === 'sleeping' || list.state === 'stopping') && Boolean(shellComputers()?.retryComputer)
  const retryNow = useCallback(() => {
    const ask = shellComputers()?.retryComputer?.(list.hostId)
    if (!ask) return
    setRetrying(true)
    const done = () => setRetrying(false)
    ask.then(done, done)
  }, [list.hostId])
  const flatSessions = useMemo(
    () =>
      layout === 'computer'
        ? list.projects.flatMap(project => project.sessions.map(session => ({ project: project.name, session })))
        : null,
    [layout, list.projects],
  )
  return (
    <section
      className="device-section other-computer"
      aria-label={list.name}
      data-other-computer={list.hostId}
      data-flip-id={`device:${list.hostId}`}
      data-flip-scope=""
      data-state={list.state}
      data-active={active ? '' : undefined}
      data-stale={list.live ? undefined : ''}>
      {focused ? (
        <div className="focused-computer-actions">
          <span>
            {list.name} · {list.stateWord}
          </span>
          {actions}
        </div>
      ) : (
        <DeviceHeader
          name={list.name}
          hint={hint}
          state={list.state}
          stateText={stateText}
          stateTone={list.live ? 'neutral' : list.stateTone}
          active={active}
          folded={shut}
          onFold={handleFold}
          onSelect={handleSelect}
          count={list.count}
          activity={activity}
          actions={actions}
          reorder={reorder}
        />
      )}
      <Collapse open={focused || !shut} lazy>
        <div className="device-body other-computer-body">
          {!list.live && (
            <div className="other-computer-empty">
              <span className="other-computer-note" role="status">
                {list.count > 0 ? COPY.notLive : list.stateText}
              </span>
              <span className="other-computer-empty-actions">
                {canRetry && (
                  <button
                    type="button"
                    className="other-computer-empty-action"
                    disabled={retrying}
                    aria-busy={retrying || undefined}
                    onClick={retryNow}
                    data-other-retry={list.hostId}>
                    {retrying ? COPY.retrying : COPY.retryNow}
                  </button>
                )}
                {onManageComputers && (
                  <button type="button" className="other-computer-empty-action" onClick={() => onManageComputers(list.hostId)}>
                    {COPY.connectionSettings}
                  </button>
                )}
              </span>
            </div>
          )}
          {flatSessions ? (
            <ul className="other-computer-flat">
              {flatSessions.map(({ project, session }) => (
                <RemoteSessionRow
                  key={session.taskId}
                  hostId={list.hostId}
                  hostName={list.name}
                  projectName={project}
                  session={session}
                  live={list.live}
                  selected={activeTaskId === session.taskId}
                  now={now}
                  onOpenSession={onOpenSession}
                />
              ))}
            </ul>
          ) : (
            list.projects.map(project => {
              const projectKey = remoteProjectKey(list.hostId, project.id)
              const moreKey = shelfMoreKey(projectKey)
              return (
                <RemoteProjectNode
                  key={project.id ?? 'none'}
                  hostId={list.hostId}
                  hostName={list.name}
                  project={project}
                  projectKey={projectKey}
                  moreKey={moreKey}
                  projectShut={folded.has(projectKey)}
                  start={list.canRun ? onStartOnComputer : undefined}
                  whole={folded.has(moreKey)}
                  limited={limited}
                  live={list.live}
                  activeTaskId={activeTaskId}
                  now={now}
                  onFold={onFold}
                  onOpenSession={onOpenSession}
                  reorder={project.id !== null ? projectReorder : undefined}
                />
              )
            })
          )}
          {list.live && list.count === 0 && (flatSessions || !list.projects.length) && (
            <div className="other-computer-empty">
              <span className="other-computer-note">{list.managed && !list.projects.length ? COPY.noProjects : COPY.noSessions}</span>
              {list.managed && !list.projects.length ? (
                <button
                  type="button"
                  className="other-computer-empty-action"
                  onClick={() => onStartOnComputer(list.hostId, { kind: 'add-project' })}>
                  {COPY.addProject}
                </button>
              ) : (
                list.canRun !== false && (
                  <button type="button" className="other-computer-empty-action" onClick={handleStart}>
                    {COPY.newSession}
                  </button>
                )
              )}
            </div>
          )}
          {list.capped && list.live && list.after ? (
            <RemoteHistory
              key={list.generation}
              list={list}
              after={list.after}
              activeTaskId={activeTaskId}
              now={now}
              onOpenSession={onOpenSession}
            />
          ) : (
            list.capped && (
              <button
                type="button"
                className="other-computer-more"
                data-other-more=""
                aria-label={COPY.seeAllOn(list.name)}
                onClick={event => onSwitchComputer(list.hostId, event.metaKey)}>
                {COPY.seeAll}
              </button>
            )
          )}
        </div>
      </Collapse>
    </section>
  )
})

/**
 * The unified list's other computers, peer Level-1 device sections after this Mac: each paired computer renders a
 * collapsible Level-1 header, Level-2 collapsible project nodes (with drag reorder & 5-row cut matching local projects,
 * or flat sessions in `computer` layout), and Level-3 session rows indented on a tree rail with leading status glyphs.
 * Folded devices and projects mount lazily so large multi-device lists stay fast.
 */
export const OtherComputersSessions = memo(function OtherComputersSessions({
  lists,
  now,
  folded,
  onFold,
  layout = 'project',
  limited = true,
  activeHostId,
  activeRemoteSession,
  onSwitchComputer,
  onOpenSession,
  onStartOnComputer,
  onManageComputers,
  onReorderComputers,
  onReorderRemoteProjects,
}: {
  lists: readonly OtherComputerList[]
  now?: number | undefined
  folded: ReadonlySet<string>
  onFold: (id: string) => void
  layout?: SessionLayout | undefined
  limited?: boolean | undefined
  activeHostId?: string | undefined
  activeRemoteSession?: { hostId: string; taskId: string } | null | undefined
  onSwitchComputer?: ((hostId: string) => void) | undefined
  onOpenSession?: ((hostId: string, taskId: string, separateWindow?: boolean) => void) | undefined
  onStartOnComputer?: StartOnComputer | undefined
  onManageComputers?: ((hostId?: string) => void) | undefined
  onReorderComputers?: ((ids: string[]) => void) | undefined
  onReorderRemoteProjects?: ((hostId: string, ids: string[]) => void) | undefined
}) {
  const api = shellComputers()
  const computerIds = useMemo(() => lists.map(list => list.hostId), [lists])
  const computerReorder = useSidebarReorder({
    ids: computerIds,
    save: onReorderComputers,
    itemSelector: '.other-computer[data-other-computer]',
    itemIdOf: element => element.dataset.otherComputer,
    gripSelector: '.project-grip',
    labelOf: button => button.querySelector('.device-name')?.textContent ?? button.textContent ?? '',
  })
  const switchComputer = useCallback(
    (hostId: string, separateWindow = false) => {
      if (!api) return
      if (separateWindow) {
        void api.open(hostId)
        return
      }
      if (onSwitchComputer) {
        onSwitchComputer(hostId)
        return
      }
      void api.open(hostId)
    },
    [api, onSwitchComputer],
  )
  const openSession = useCallback(
    (hostId: string, taskId: string, separateWindow = false) => {
      if (!api) return
      if (onOpenSession) {
        onOpenSession(hostId, taskId, separateWindow)
        return
      }
      void api.open(hostId, taskId)
    },
    [api, onOpenSession],
  )
  const startSession = useCallback(
    (hostId: string, destination?: ComputerDestination) => {
      if (!api) return
      if (onStartOnComputer) {
        onStartOnComputer(hostId, destination)
        return
      }
      void api.open(hostId)
    },
    [api, onStartOnComputer],
  )
  if (!lists.length || !api) return null
  return (
    <>
      {lists.map(list => {
        const active = activeHostId === list.hostId
        return (
          <RemoteComputerSection
            key={list.hostId}
            list={list}
            shut={folded.has(computerShelfKey(list.hostId))}
            layout={layout}
            active={active}
            activeTaskId={active && activeRemoteSession?.hostId === list.hostId ? activeRemoteSession.taskId : undefined}
            folded={folded}
            limited={limited}
            now={now}
            onFold={onFold}
            onSwitchComputer={switchComputer}
            onOpenSession={openSession}
            onStartOnComputer={startSession}
            onManageComputers={onManageComputers}
            reorder={computerReorder}
            onReorderRemoteProjects={onReorderRemoteProjects}
          />
        )
      })}
    </>
  )
})
