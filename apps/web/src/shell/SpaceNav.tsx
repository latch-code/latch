import { useApi } from '../core/hostScope.tsx'
import { SHELL_COPY } from './copy.ts'
import { useRunningCounts } from './RunningWork.tsx'
import { defineCopy, plural, useLocale } from '../core/i18n.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { InboxGlyph, OverviewGlyph, ScheduleGlyph } from '@latch-code/ui'
import { UserRoundPlus, Settings } from 'lucide-react'
import { BoardGlyph, MarketGlyph } from './railGlyphs.tsx'
import { railLit, type RailPlace } from './railLit.ts'
import type { ReactNode } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import {
  Button,
  ICON_STROKE,
  Icon,
  IconButton,
  SegmentedControl,
  Menu,
  ChevronDownGlyph,
  type MenuTriggerProps,
  Spinner,
  Tooltip,
  CodeGlyph,
  PluginsGlyph,
  LaptopGlyph,
  PlusGlyph,
  SearchGlyph,
  SettingsGlyph,
  NewSessionGlyph,
  CloseGlyph,
  type IconComponent,
} from '@latch-code/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { listOffersNewAgent } from '../agents/createEntry.ts'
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
  compactComputers?: boolean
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
  { count: (n: number) => plural(n, { other: '{n} 个未读' }), running: (n: number) => plural(n, { other: '{n} 个运行中' }) },
  { count: (n: number) => plural(n, { other: '{n} unread' }), running: (n: number) => plural(n, { other: '{n} running' }) },
)

export type SpaceIndicator =
  | { kind: 'running'; words: string; running: true }
  | { kind: 'dot'; words: string; running?: true }
  /** `waits`: the number takes the amber of 需要你, so both facts keep to one mark. */
  | { kind: 'count'; text: string; waits: boolean; words: string; running?: true }

/**
 * What the way to a place carries. A number stays while the place is the one shown, since the list may hold it out of
 * sight; the amber dot only calls from the other place. Code has no unread number.
 */
export function spaceIndicator(
  space: Space,
  { waiting, unread, current, running = 0 }: { waiting: boolean; unread: number; current: boolean; running?: number | undefined },
): SpaceIndicator | undefined {
  const active = running > 0 ? { running: true as const } : {}
  const details = (words: string) => (running > 0 ? `${UNREAD.running(running)} · ${words}` : words)
  if (space === 'agents' && unread > 0) {
    const words = UNREAD.count(unread)
    return {
      kind: 'count',
      text: unread > 99 ? '99+' : String(unread),
      waits: waiting,
      words: details(waiting ? `${words} · ${WAITS_TITLE[space]}` : words),
      ...active,
    }
  }
  if (waiting && !current) return { kind: 'dot', words: details(WAITS_TITLE[space]), ...active }
  return running > 0 ? { kind: 'running', words: UNREAD.running(running), running: true } : undefined
}

/** The tablet has a dedicated inbox for waiting items. It still shows running work and unread replies. */
export function useSpaceIndicators(waits: SpacesProps['waits'], unread: number, current: Space | null | 'inbox') {
  const running = useRunningCounts()
  const indicator = (space: Space) =>
    spaceIndicator(space, {
      waiting: waits[space],
      current: current === space || current === 'inbox',
      unread,
      running: running[space],
    })
  return { code: indicator('code'), agents: indicator('agents') }
}

/** The tooltip of a way drawn as an icon alone: a number keeps the place's name before it. */
export const indicatorTip = (name: string, indicator: SpaceIndicator): string =>
  indicator.kind === 'dot' && !indicator.running ? indicator.words : `${name} · ${indicator.words}`

export function SpaceMark({ indicator }: { indicator: SpaceIndicator }) {
  return (
    <>
      {indicator.kind === 'count' && (
        <span className="space-unread" data-waits={indicator.waits ? '' : undefined} aria-hidden="true">
          {indicator.text}
        </span>
      )}
      {indicator.kind === 'dot' && <span className="space-dot" aria-hidden="true" />}
      {indicator.running && (
        <span className="space-running" aria-hidden="true">
          <Spinner size={12} />
        </span>
      )}
    </>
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
  const indicators = useSpaceIndicators(waits, unread, space)
  const desktop = currentShell() !== null
  return (
    <span className="space-buttons" role="group" aria-label={SHELL_COPY.spaces}>
      {(['code', 'agents'] as const).map(value => {
        const indicator = indicators[value]
        return (
          <IconButton
            key={value}
            label={spaceLabel(value)}
            aria-description={indicator?.words}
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

/** Preserve every destination at the narrowest width, without a clipped or horizontally scrolling last choice. */
function ComputerScope({ computers, work }: { computers: ComputersView['computers']; work: WorkbenchLinks }) {
  const choices = [
    { id: undefined, label: WORK_NAV.all, status: undefined, offline: false },
    ...computers.map(c => ({
      id: c.hostId,
      label: c.local ? WORK_NAV.here : c.name,
      status: c.name + ' · ' + (c.state === 'online' ? WORK_NAV.online : WORK_NAV.offline),
      offline: c.state !== 'online',
    })),
  ]
  if (work.compactComputers || computers.length > 2) {
    const selected = choices.find(choice => choice.id === work.focus)
    const name = selected?.label ?? WORK_NAV.all
    const trigger = (props: MenuTriggerProps) => (
      <button {...props} type="button" className="computer-scope" aria-label={WORK_NAV.computers} aria-description={name}>
        <span>{name}</span>
        <Icon icon={ChevronDownGlyph} size={12} />
      </button>
    )
    return (
      <Menu
        label={WORK_NAV.computers}
        selection
        trigger={trigger}
        sections={() => [
          {
            id: 'computers',
            items: choices.map(({ id, label, offline }) => ({
              id: id ? 'computer:' + id : 'all',
              label,
              checked: work.focus === id,
              meta: id ? (offline ? WORK_NAV.offline : WORK_NAV.online) : undefined,
              onSelect: () => work.choose(id),
            })),
          },
        ]}
      />
    )
  }
  return (
    <div className="sidebar-computer-choices" role="group" aria-label={WORK_NAV.computers}>
      {choices.map(({ id, label, status, offline }) => {
        const button = (
          <button type="button" aria-pressed={work.focus === id} aria-description={status} onClick={() => work.choose(id)}>
            {offline && <span className="sidebar-host-dot" aria-hidden="true" />}
            <span>{label}</span>
          </button>
        )
        return (
          <Tooltip key={id ? 'computer:' + id : 'all'} content={status}>
            {button}
          </Tooltip>
        )
      })}
    </div>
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
  computerTools,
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
  computerTools?: ReactNode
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
            <div className="sidebar-computers">
              <ComputerScope computers={computers.computers} work={work} />
              {computerTools}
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

/**
 * The list's own row (总览 and 新建 Agent), then a row for each page that has no button beside this sidebar: the desktop
 * rail and the tablet's hold those pages, so over a rail's list and in the tablet's drawer there are none.
 */
export function SidebarTools({
  railList = false,
  links,
  hasSpaces,
  primary,
  drawer,
  onClose,
  search,
}: {
  links: SidebarLinks | undefined
  hasSpaces: boolean
  primary: ReactNode
  drawer?: boolean
  onClose?: (() => void) | undefined
  search?: ReactNode
  /** Drawn at the head of `.sidebar-body` beside the desktop rail. */
  railList?: boolean
}) {
  useLocale()
  const { overview, places = [] } = links ?? {}
  const compact = !search
  const rows = railList || (compact && drawer) ? [] : places
  if (compact && !overview && rows.length === 0) return null
  return (
    <div className={compact ? (railList ? 'sidebar-quick sidebar-space-tools' : 'sidebar-quick') : 'sidebar-normal'}>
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
          {primary}
        </div>
      ) : compact ? null : (
        <div className="sidebar-nav-line">
          {primary}
          {drawer && onClose && !hasSpaces && <IconButton label={SHELL_COPY.closeSessions} icon={CloseGlyph} onClick={onClose} />}
        </div>
      )}
      {search}
      {rows.map(place => (
        <Button
          key={place.id}
          variant="ghost"
          className="sidebar-nav-row"
          aria-current={place.active ? 'page' : undefined}
          data-marketplace-nav={place.id === 'marketplace' ? '' : undefined}
          onClick={place.open}>
          <Icon icon={place.icon} size={16} />
          <span>{place.label}</span>
        </Button>
      ))}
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
  const active = stagedRemote || shell.board ? false : shell.route.entry === 'agents' && shell.route.myAgent?.id === 'new'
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
    board?: boolean | undefined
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
      && !shell.board
      && !shell.marketplace,
    open: () => {
      shell.openMyAgent()
    },
  }
}

export interface ShellPlace {
  id: 'schedules' | 'marketplace'
  label: string
  icon: IconComponent
  active: boolean
  open: () => void
}

/** 定时任务 and 插件市场, each where the Host and this device offer it: the rails' buttons, or rows where no rail stands. */
export function shellPlaces(
  shell: Pick<
    ShellState,
    'entries' | 'catalog' | 'route' | 'marketplace' | 'canBrowseMarketplace' | 'openAgentSchedules' | 'openMarketplace'
  > & { board?: boolean; remoteStageActive?: boolean },
): ShellPlace[] {
  const { route } = shell
  const places: ShellPlace[] = []
  if (shell.entries.includes('agents') && shell.catalog?.features?.automations)
    places.push({
      id: 'schedules',
      label: SHELL_COPY.schedules,
      icon: ScheduleGlyph,
      active: !shell.board && !shell.marketplace && !shell.remoteStageActive && route.entry === 'agents' && route.schedules === true,
      open: shell.openAgentSchedules,
    })
  if (shell.canBrowseMarketplace)
    places.push({
      id: 'marketplace',
      label: SHELL_COPY.marketplace,
      icon: MarketGlyph,
      active: Boolean(shell.marketplace),
      open: shell.openMarketplace,
    })
  return places
}

/** The one lit button of a rail in this shell; `peek` is a list shown over the column for the moment. */
export function shellRailLit(
  shell: Pick<ShellState, 'board' | 'marketplace' | 'route' | 'remoteStageActive' | 'position' | 'sidebarLens'>,
  places: ShellPlace[],
  peek?: Space,
): RailPlace {
  const { route } = shell
  return railLit({
    board: shell.board,
    marketplace: !!shell.marketplace,
    inbox: !!route.inbox,
    schedules: route.entry === 'agents' && route.schedules === true,
    remote: shell.remoteStageActive ? { inbox: !!shell.position?.inbox } : undefined,
    offered: {
      schedules: places.some(place => place.id === 'schedules'),
      marketplace: places.some(place => place.id === 'marketplace'),
    },
    lens: shell.sidebarLens,
    peek,
  })
}

/** What stands over a list: 总览 in 我的 Agent's own (`lens` where the column shows another list than the stage's), and the pages. */
export function shellSidebarLinks(shell: ShellState, lens?: Space) {
  const overview = lens
    ? lens === 'agents'
      ? shellOverview({
          space: 'agents',
          route: { ...shell.route, start: false },
          entries: shell.entries,
          openMyAgent: shell.openMyAgent,
          board: shell.board,
          marketplace: shell.marketplace,
          remoteStageActive: shell.remoteStageActive,
        })
      : undefined
    : shellOverview(shell)
  return { overview, places: shellPlaces(shell) }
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
