import { useApi } from '../core/hostScope.tsx'
import { SHELL_COPY } from './copy.ts'
import { defineCopy, plural, useLocale } from '../core/i18n.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { HistoryGlyph, InboxGlyph, OverviewGlyph, ScheduleGlyph } from '@latch-code/ui'
import { Store, UserRoundPlus, UsersRound, Settings } from 'lucide-react'
import { BoardGlyph } from './railGlyphs.tsx'
import { useRef, type ReactNode, type RefObject } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import {
  Button,
  ICON_STROKE,
  Icon,
  IconButton,
  SegmentedControl,
  Tooltip,
  CodeGlyph,
  PluginsGlyph,
  LaptopGlyph,
  PlusGlyph,
  SearchGlyph,
  SettingsGlyph,
  NewSessionGlyph,
  CloseGlyph,
} from '@latch-code/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { listOffersNewAgent } from '../agents/createEntry.ts'
import { readsAgents } from '../agents/model.ts'
import { useComputers } from '../core/computers.ts'
import { deviceAccess } from '../core/permissions.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { computerName } from '../core/securityCopy.ts'
import { currentShell, type ComputersView } from '../core/shell.ts'
import type { ConnectionStatus } from '../core/useHarness.ts'
import type { Space } from '../sessions.ts'
import { shortcutButtonKeys, shortcutKeys } from '../workbenchShortcuts.ts'
import { UsageEntry } from '../usage/UsageEntry.tsx'
import { useCutText } from '../components/MiddleEllipsis.tsx'
import { SidebarMore, type SidebarMoreHandle } from './SidebarMore.tsx'
import { resolveSidebarNav, type SidebarNavItem } from './sidebarNav.ts'
import { ShellUpdateCheck } from './UpdateCheck.tsx'
import type { ShellState } from './useShellLayout.tsx'

/** The switch's state: the place shown (none on pages both places share), the way to a place, and where something waits. */
export interface SpacesProps {
  space: Space | null
  onSpace: (space: Space) => void
  waits: Record<Space, boolean>
  /** Agent chats and rooms with an unread reply. */
  unread: number
  lens?: true
}

export const WORK_NAV = defineCopy(
  {
    inbox: '需要你',
    board: '全局看板',
    all: '全部',
    computers: '电脑范围',
    code: '项目与代码',
    agents: 'Agent 与聊天室',
    filter: '浏览列表',
    online: '在线',
    offline: '离线',
    here: '本机',
    project: '项目',
    clear: '返回工作台',
  },
  {
    inbox: 'Needs you',
    board: 'Global board',
    all: 'All',
    computers: 'Computers',
    code: 'Projects',
    agents: 'Agents & chats',
    filter: 'Browse',
    online: 'Online',
    offline: 'Offline',
    here: 'Here',
    project: 'Projects',
    clear: 'Back to workspace',
  },
)

export interface WorkbenchLinks {
  rail?: boolean
  count: number
  inbox: boolean
  openInbox: () => void
  openBoard: () => void
  start: () => void
  focus?: string | undefined
  choose: (id: string | undefined) => void
}

/** The places' names and glyphs, wherever a way to them is drawn. */
const spaceLabel = (space: Space): string => (space === 'code' ? 'Code' : SHELL_COPY.agents)

/** The place's glyph; `solid` where it is the place you are in. */
function SpaceGlyph({ space, size = 16, solid = false }: { space: Space; size?: 16 | 20; solid?: boolean }) {
  return <Icon icon={space === 'agents' ? AgentsGlyph : CodeGlyph} size={size} solid={solid} />
}

/** The amber dot on the other place while something waits for you there. */
const WAITS_TITLE = defineCopy<Record<Space, string>>(
  { code: 'Code 里有会话需要你', agents: '我的 Agent 里有对话需要你' },
  { code: 'A Code session needs you', agents: 'A chat in My Agents needs you' },
)

const UNREAD = defineCopy(
  { count: (n: number) => plural(n, { other: '{n} 个未读' }) },
  { count: (n: number) => plural(n, { other: '{n} unread' }) },
)

export type SpaceIndicator =
  | { kind: 'dot'; words: string }
  /** `waits`: the number takes the amber of 需要你, so both facts keep to one mark. */
  | { kind: 'count'; text: string; waits: boolean; words: string }

/**
 * What the way to a place carries. A number stays while the place is the one shown, since the list may hold it out of
 * sight; the amber dot only calls from the other place. Code has no unread number.
 */
export function spaceIndicator(
  space: Space,
  { waiting, unread, current }: { waiting: boolean; unread: number; current: boolean },
): SpaceIndicator | undefined {
  if (space === 'agents' && unread > 0) {
    const words = UNREAD.count(unread)
    return {
      kind: 'count',
      text: unread > 99 ? '99+' : String(unread),
      waits: waiting,
      words: waiting ? `${words} · ${WAITS_TITLE[space]}` : words,
    }
  }
  return waiting && !current ? { kind: 'dot', words: WAITS_TITLE[space] } : undefined
}

/** The tooltip of a way drawn as an icon alone: a number keeps the place's name before it. */
export const indicatorTip = (name: string, indicator: SpaceIndicator): string =>
  indicator.kind === 'count' ? `${name} · ${indicator.words}` : indicator.words

export function SpaceMark({ indicator }: { indicator: SpaceIndicator }) {
  return indicator.kind === 'count' ? (
    <span className="space-unread" data-waits={indicator.waits ? '' : undefined} aria-hidden="true">
      {indicator.text}
    </span>
  ) : (
    <span className="space-dot" aria-hidden="true" />
  )
}

/**
 * The sidebar filters only its list. The compact navigation on a closed sidebar still opens a destination.
 */
function SpaceSwitch({ space, onSpace, waits, unread, lens }: SpacesProps) {
  const option = (value: Space) => {
    const indicator = spaceIndicator(value, { waiting: waits[value], unread, current: value === space })
    const mark = indicator && <SpaceMark indicator={indicator} />
    const title = indicator ? { title: indicator.words } : {}
    if (lens)
      return {
        value,
        label: WORK_NAV[value],
        ...(mark ? { badge: mark } : {}),
        ...title,
      }
    return {
      value,
      label: spaceLabel(value),
      // The dot rides the glyph's corner, as on the shut sidebar's buttons, so the place's name keeps its room.
      icon: (
        <span className="space-glyph">
          <SpaceGlyph space={value} solid={value === space} />
          {indicator?.kind === 'dot' && mark}
        </span>
      ),
      // A number is wider than the glyph's corner has room for, so it follows the name.
      ...(indicator?.kind === 'count' ? { badge: mark } : {}),
      ...title,
    }
  }
  return (
    <SegmentedControl
      className="space-switch"
      label={lens ? WORK_NAV.filter : SHELL_COPY.spaces}
      size="md"
      value={space}
      options={[option('code'), option('agents')]}
      onValueChange={onSpace}
    />
  )
}

/**
 * The places as two icon buttons, where the sidebar is shut: the title row keeps the way between them in reach, with the
 * same amber dot.
 */
export function SpaceButtons({ space, onSpace, waits, unread }: SpacesProps) {
  useShortcutBindings()
  const desktop = currentShell() !== null
  return (
    <span className="space-buttons" role="group" aria-label={SHELL_COPY.spaces}>
      {(['code', 'agents'] as const).map(value => {
        const indicator = spaceIndicator(value, { waiting: waits[value], unread, current: value === space })
        return (
          <IconButton
            key={value}
            label={spaceLabel(value)}
            icon={value === 'agents' ? AgentsGlyph : CodeGlyph}
            pressed={value === space}
            {...(indicator ? { tooltip: indicatorTip(spaceLabel(value), indicator), badge: <SpaceMark indicator={indicator} /> } : {})}
            shortcut={shortcutKeys(value === 'code' ? 'space-code' : 'space-agents', desktop) ?? undefined}
            onClick={() => {
              if (value !== space) onSpace(value)
            }}
          />
        )
      })}
    </span>
  )
}

/** The computer's name where the page reads another computer; the whole name on hover when the line cuts it. */
function HostName({ name }: { name: string }) {
  const [ref, cut] = useCutText<HTMLSpanElement>(name)
  return (
    <Tooltip content={cut ? name : undefined} describe={false}>
      <p className="sidebar-host">
        <LaptopGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
        <span ref={ref} className="sidebar-host-name">
          {name}
        </span>
      </p>
    </Tooltip>
  )
}

/** The keys that press 新会话 or 搜索, as caps on the row; a drawer is for touch and narrow windows, so it has none. */
function capsOf(id: 'new' | 'palette' | 'view', drawer: boolean) {
  const keys = drawer ? null : shortcutButtonKeys(id, currentShell() !== null)
  return keys ? { keys } : {}
}

/** This command always starts a direct session. The active draft is shown in its project. */
export function NewSessionRow({ onNew, drawer }: { onNew: () => void; drawer: boolean }) {
  useShortcutBindings()
  return (
    <Button
      variant="ghost"
      className="sidebar-nav-row"
      aria-label={SHELL_COPY.startSession}
      data-space-primary=""
      {...capsOf('new', drawer)}
      onClick={onNew}>
      <NewSessionGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
      <span>{SHELL_COPY.newSession}</span>
    </Button>
  )
}

/**
 * 我的 Agent's primary: 新建 Agent, on (pressed) while the creation page is open. A new topic starts from the space's 总览
 * (its input addresses an Agent) or from 话题 ▾. The global new-session key stays in Code.
 */
function NewAgentRow({
  active,
  canRun,
  offline,
  onNew,
  rail = false,
  compact = false,
  size = 'md',
  className,
}: {
  active: boolean
  canRun: boolean
  offline: boolean
  onNew: () => void
  rail?: boolean
  /** The shut sidebar's title row, top bar, or compact sidebar action slot: an icon button. */
  compact?: boolean
  size?: 'sm' | 'md'
  className?: string | undefined
}) {
  if (!canRun) return null
  return compact ? (
    <IconButton
      size={size}
      className={className}
      data-space-primary=""
      label={SHELL_COPY.newAgent}
      icon={rail ? UserRoundPlus : PlusGlyph}
      pressed={active}
      disabled={offline}
      tooltip={offline ? CONNECTION_COPY.offline : undefined}
      onClick={onNew}
    />
  ) : (
    <Button
      variant="ghost"
      className="sidebar-nav-row"
      data-space-primary=""
      aria-pressed={active}
      disabled={offline}
      tooltip={offline ? CONNECTION_COPY.offline : undefined}
      onClick={onNew}>
      <PlusGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
      <span>{SHELL_COPY.newAgent}</span>
    </Button>
  )
}

/**
 * The top of the sidebar on wide windows, the same in both places: the computer (where the page is not the Latch app on
 * it, or a menu of computers in the desktop app), the switch between the places, the place's primary and 搜索.
 */
export function NavTop({
  snapshot,
  work,
  spaces,
  primary,
  onSearch,
  drawer,
  onClose,
  computer,
  className,
  links,
  computerAtFoot = false,
}: {
  snapshot: AppSnapshot
  work?: WorkbenchLinks | undefined
  /** Absent where the Host has no 我的 Agent: there is only Code, and no switch. */
  spaces?: SpacesProps | undefined
  primary: ReactNode
  onSearch: () => void
  drawer: boolean
  onClose?: (() => void) | undefined
  /** The computer popover with its trigger (`SidebarComputer`), given what the desktop app lists. */
  computer?: ((computers: ComputersView | undefined) => ReactNode) | undefined
  className?: string
  links?: SidebarLinks | undefined
  computerAtFoot?: boolean
}) {
  useLocale()
  useShortcutBindings()
  const computers = useComputers()
  const several = computers !== undefined && computers.computers.length > 1
  // 「这台电脑」 is only the Latch app on the Host's own socket; a loopback browser is told which computer it is reading.
  const remote = !deviceAccess(snapshot, currentShell(), useApi()).local
  const search = (
    <Button variant="ghost" className="sidebar-nav-row" aria-label={SHELL_COPY.search} {...capsOf('palette', drawer)} onClick={onSearch}>
      <SearchGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
      <span>{SHELL_COPY.search}</span>
    </Button>
  )
  return (
    <div className={className ? `sidebar-top ${className}` : 'sidebar-top'}>
      {!computerAtFoot && (several || remote) && (computer ? computer(computers) : <HostName name={computerName(snapshot.hostName)} />)}
      {work && (
        <>
          {!work.rail && (
            <>
              <div className="sidebar-nav-line">
                <NewSessionRow onNew={work.start} drawer={drawer} />
              </div>
              {search}
              <div className="sidebar-nav-line">
                <Button
                  variant="ghost"
                  className="sidebar-nav-row"
                  aria-label={WORK_NAV.inbox}
                  aria-current={work.inbox ? 'page' : undefined}
                  onClick={work.openInbox}>
                  <Icon icon={InboxGlyph} size={16} solid={work.inbox} />
                  <span>{WORK_NAV.inbox}</span>
                  {work.count > 0 && <span className="work-inbox-count">{work.count}</span>}
                </Button>
                {drawer && !spaces && onClose && <IconButton label={SHELL_COPY.closeSessions} icon={CloseGlyph} onClick={onClose} />}
              </div>
              <Button
                variant="ghost"
                className="sidebar-nav-row"
                aria-label={WORK_NAV.board}
                {...capsOf('view', drawer)}
                onClick={work.openBoard}>
                <Icon icon={BoardGlyph} size={16} />
                <span>{WORK_NAV.board}</span>
              </Button>
            </>
          )}
          {several && computers && (
            <div className="sidebar-computer-choices" role="group" aria-label={WORK_NAV.computers}>
              <button type="button" aria-pressed={!work.focus} onClick={() => work.choose(undefined)}>
                {WORK_NAV.all}
              </button>
              {computers.computers.map(c => {
                const statusLabel = c.name + ' · ' + (c.state === 'online' ? WORK_NAV.online : WORK_NAV.offline)
                return (
                  <Tooltip key={c.hostId} content={statusLabel}>
                    <button
                      type="button"
                      aria-pressed={work.focus === c.hostId}
                      aria-description={statusLabel}
                      onClick={() => work.choose(c.hostId)}>
                      <span className="sidebar-host-dot" data-live={c.state === 'online' ? '' : undefined} />
                      <span>{c.local ? WORK_NAV.here : c.name}</span>
                    </button>
                  </Tooltip>
                )
              })}
            </div>
          )}
        </>
      )}
      {spaces && !work?.rail && (
        <div className="sidebar-nav-line">
          <SpaceSwitch {...spaces} />
          {drawer && onClose && <IconButton label={SHELL_COPY.closeSessions} icon={CloseGlyph} onClick={onClose} />}
        </div>
      )}
      {!work && <SidebarTools links={links} hasSpaces={!!spaces} primary={primary} drawer={drawer} onClose={onClose} search={search} />}
    </div>
  )
}

/** Keep list-specific destinations together with readable labels, outside the scrollable results. */
export function SidebarTools({
  railList = false,
  links,
  hasSpaces,
  primary,
  drawer,
  onClose,
  search,
  externalMoreRef,
}: {
  links: SidebarLinks | undefined
  hasSpaces: boolean
  primary: ReactNode
  drawer?: boolean
  onClose?: (() => void) | undefined
  search?: ReactNode
  /** Drawn at the head of `.sidebar-body` beside the desktop rail (`More` lives on the rail itself). */
  railList?: boolean
  externalMoreRef?: RefObject<SidebarMoreHandle | null> | undefined
}) {
  useLocale()
  const { overview, nav } = links ?? {}
  const ownMoreRef = useRef<SidebarMoreHandle>(null)
  const moreRef = externalMoreRef ?? ownMoreRef
  const compact = !search
  const pinned = nav?.pinned ?? []
  if (railList && !overview && pinned.length === 0) return null
  if (compact && !railList && !overview && !nav?.available.length) return null
  const renderPins = () =>
    pinned.map(item => (
      <Button
        key={item.id}
        variant="ghost"
        className="sidebar-nav-row"
        aria-current={item.active ? 'page' : undefined}
        aria-label={item.label}
        data-marketplace-nav={item.marketplace ? '' : undefined}
        onClick={item.onSelect}
        onContextMenu={event => {
          event.preventDefault()
          moreRef.current?.openCustomize(item.id)
        }}
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
          event.preventDefault()
          moreRef.current?.openCustomize(item.id)
        }}>
        <Icon icon={item.icon} size={16} />
        <span>{item.label}</span>
      </Button>
    ))
  return (
    <div
      className={compact ? (railList ? 'sidebar-quick sidebar-space-tools' : 'sidebar-quick') : 'sidebar-normal'}
      data-custom={compact && pinned.length > 1 ? '' : undefined}
      // 更多 is alone on its line in the Code list, so it reads as a row with its name, not as a stray icon.
      data-bare={compact && !railList && !overview && pinned.length === 0 ? '' : undefined}>
      {overview ? (
        <div className="sidebar-nav-line sidebar-agent-actions">
          <Button
            variant="ghost"
            className="sidebar-nav-row"
            data-space-primary=""
            aria-label={SHELL_COPY.overview}
            aria-pressed={overview.active}
            onClick={overview.open}>
            <Icon icon={OverviewGlyph} size={16} />
            <span>{SHELL_COPY.overview}</span>
          </Button>
          {(!compact || railList || pinned.length > 1) && primary}
        </div>
      ) : compact ? null : (
        <div className="sidebar-nav-line">
          {primary}
          {drawer && onClose && !hasSpaces && <IconButton label={SHELL_COPY.closeSessions} icon={CloseGlyph} onClick={onClose} />}
        </div>
      )}
      {search}
      {railList ? (
        pinned.length > 0 && (
          <div className="sidebar-space-pins" data-grid={pinned.length > 1 ? '' : undefined}>
            {renderPins()}
          </div>
        )
      ) : (
        <>
          {renderPins()}
          {compact && pinned.length <= 1 && overview && primary}
          {nav && nav.available.length > 0 && <SidebarMore ref={ownMoreRef} nav={nav} showSpaceName={hasSpaces} />}
        </>
      )}
    </div>
  )
}

/** Something wrong with reaching the Mac: the sentence for the dot beside 设置, and how bad it is. A healthy state has none. */
export function connectionTrouble(
  connection: ConnectionStatus,
  hostProblem: { text: string } | null,
): { tone: 'warn' | 'error'; text: string } | null {
  if (connection === 'offline') return { tone: 'warn', text: CONNECTION_COPY.offline }
  if (hostProblem) return { tone: 'error', text: hostProblem.text }
  if (connection === 'reconnecting') return { tone: 'warn', text: SHELL_COPY.reconnecting }
  return null
}

/**
 * Global tools stay at the bottom of the rail on desktop, or in a row on classic and tablet layouts.
 * The settings button carries connection trouble and comes last on the rail, including in keyboard order.
 */
export function NavFoot({
  rail = false,
  apps,
  quota,
  settings,
  trouble,
  awake,
  update,
}: {
  apps?: { current: boolean; onOpen: () => void } | undefined
  quota?: ReactNode
  settings?: (() => void) | undefined
  trouble: { tone: 'warn' | 'error'; text: string } | null
  rail?: boolean
  awake?: ReactNode
  update?: ReactNode
}) {
  useShortcutBindings()
  const keys = shortcutKeys('settings', currentShell() !== null) ?? undefined
  const tipSide = rail ? ('right' as const) : undefined
  const preferences = settings ? (
    <IconButton
      label={SHELL_COPY.settings}
      data-testid="open-settings"
      icon={rail ? Settings : SettingsGlyph}
      tipSide={tipSide}
      shortcut={keys}
      onClick={settings}
      {...(trouble
        ? { tooltip: `${SHELL_COPY.settings} · ${trouble.text}`, badge: <span className="icon-dot" data-tone={trouble.tone} /> }
        : {})}
    />
  ) : (
    trouble && (
      <Tooltip side={tipSide} content={trouble.text} describe={false}>
        <span className="icon-dot" data-tone={trouble.tone} role="status" tabIndex={0}>
          <span className="sr-only">{trouble.text}</span>
        </span>
      </Tooltip>
    )
  )
  return (
    <nav className="sidebar-foot" aria-label={SHELL_COPY.navigation}>
      {!rail && preferences}
      {quota}
      {apps && (
        <IconButton
          label={SHELL_COPY.apps}
          icon={PluginsGlyph}
          tipSide={tipSide}
          aria-current={apps.current ? 'page' : undefined}
          onClick={apps.onOpen}
        />
      )}
      {awake}
      {!rail && <span className="sidebar-foot-spacer" />}
      {update}
      {rail && preferences}
    </nav>
  )
}

/** The switch's state and way, where the Host has 我的 Agent. */
export function shellSpaces(
  shell: Pick<ShellState, 'entries' | 'space' | 'goSpace' | 'waits' | 'chatUnread' | 'route'> & { remoteStageActive?: boolean },
): SpacesProps | undefined {
  if (!shell.entries.includes('agents')) return undefined
  // 应用 belongs to both places: either segment goes back to its own place.
  const shared = shell.route.entry === 'apps'
  return {
    space: shared ? null : shell.route.start && !shell.remoteStageActive ? 'code' : shell.space,
    onSpace: shell.goSpace,
    waits: shell.waits,
    unread: shell.chatUnread.count,
  }
}

/** 新建 Agent as the shell draws it: the sidebar's compact action, or an icon button in the title row / tablet rail. */
export function ShellNewAgent({
  shell,
  compact = false,
  size = 'md',
  className,
  aboveList = false,
}: {
  shell: ShellState
  compact?: boolean
  size?: 'sm' | 'md'
  className?: string | undefined
  /** The Agent list stands right under it: where that list's 「+」 menu offers 新建 Agent, this button is not drawn. */
  aboveList?: boolean
}) {
  if (aboveList && listOffersNewAgent(shell)) return null
  const target = shell.computerFocus ?? (shell.remoteStageActive ? shell.settledHostId : undefined)
  const stagedRemote = target ? shell.desktopComputers?.computers.find(item => !item.local && item.hostId === target) : undefined
  const canRun = stagedRemote
    ? Boolean(stagedRemote.canRun && stagedRemote.agents)
    : shell.access.scopes.has('run') && shell.snapshot.device.dataScope === 'all'
  const offline = stagedRemote ? stagedRemote.state !== 'online' : shell.connection === 'offline'
  const active = stagedRemote ? false : shell.route.entry === 'agents' && shell.route.myAgent?.id === 'new'
  return (
    <NewAgentRow
      rail={shell.workbenchRail}
      active={active}
      canRun={canRun}
      offline={offline}
      compact={compact}
      size={size}
      className={className}
      onNew={() => {
        shell.openMyAgent({ id: 'new' })
      }}
    />
  )
}

/** 总览 in the sidebar's top rows: 我的 Agent's own; Code has none (新会话 is its start screen). */
export function shellOverview(
  shell: Pick<ShellState, 'space' | 'route' | 'entries' | 'openMyAgent'> & {
    marketplace?: boolean | undefined
    remoteStageActive?: boolean
  },
): { active: boolean; open: () => void } | undefined {
  const { route } = shell
  if (!shell.entries.includes('agents') || shell.space !== 'agents' || (route.start && !shell.remoteStageActive)) return undefined
  return {
    active:
      !shell.remoteStageActive
      && route.entry === 'agents'
      && route.myAgent === undefined
      && !route.topics
      && !route.schedules
      && route.roomId === undefined
      && !shell.marketplace,
    open: () => {
      shell.openMyAgent()
    },
  }
}

/**
 * Each list has its own shortcuts. Reordering them must not move the list switch.
 */
export function shellSidebarLinks(shell: ShellState, lens?: Space) {
  const overview = lens
    ? lens === 'agents'
      ? shellOverview({
          space: 'agents',
          route: { ...shell.route, start: false },
          entries: shell.entries,
          openMyAgent: shell.openMyAgent,
          marketplace: shell.marketplace,
          remoteStageActive: shell.remoteStageActive,
        })
      : undefined
    : shellOverview(shell)
  const space: Space = overview ? 'agents' : 'code'
  const features = shell.catalog?.features
  const marketplace: SidebarNavItem | undefined = shell.canBrowseMarketplace
    ? {
        id: 'marketplace',
        label: SHELL_COPY.marketplace,
        icon: Store,
        active: Boolean(shell.marketplace),
        onSelect: shell.openMarketplace,
        marketplace: true,
      }
    : undefined
  const schedules: SidebarNavItem | undefined =
    shell.entries.includes('agents') && features?.automations
      ? {
          id: 'schedules',
          label: SHELL_COPY.schedules,
          icon: ScheduleGlyph,
          active: !shell.marketplace && shell.route.entry === 'agents' && shell.route.schedules === true,
          onSelect: shell.openAgentSchedules,
        }
      : undefined
  const teams: SidebarNavItem | undefined =
    features?.teamPresets && shell.entries.includes('settings')
      ? {
          id: 'teams',
          label: SHELL_COPY.teamPresets,
          icon: shell.workbenchRail ? UsersRound : AgentsGlyph,
          active: !shell.marketplace && shell.settings?.section === 'teams',
          onSelect: () => {
            shell.openSettings('teams')
          },
        }
      : undefined
  const topics: SidebarNavItem | undefined =
    space === 'agents' && shell.snapshot && readsAgents(shell.snapshot)
      ? {
          id: 'topics',
          label: SHELL_COPY.allChats,
          icon: HistoryGlyph,
          active: !shell.marketplace && shell.route.entry === 'agents' && shell.route.topics === true,
          onSelect: () => {
            shell.openAgentTopics()
          },
        }
      : undefined
  const ordered = space === 'agents' ? [schedules, marketplace, teams, topics] : [marketplace, schedules, teams]
  const available = ordered.filter((item): item is SidebarNavItem => item !== undefined)
  return {
    overview,
    nav: resolveSidebarNav(space, available, shell.preferences?.sidebarNav),
  }
}

export type SidebarLinks = ReturnType<typeof shellSidebarLinks>

/** The foot as the shell draws it, from any of the sidebar's places. */
export function ShellNavFoot({ shell }: { shell: ShellState }) {
  return (
    <NavFoot
      apps={shell.entries.includes('apps') ? { current: shell.route.entry === 'apps', onOpen: () => shell.openApp() } : undefined}
      quota={shell.access.scopes.has('view') ? <UsageEntry /> : undefined}
      settings={shell.entries.includes('settings') ? () => shell.goEntry('settings') : undefined}
      trouble={connectionTrouble(shell.connection, shell.hostProblem)}
      update={<ShellUpdateCheck shell={shell} />}
    />
  )
}
