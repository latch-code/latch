import { useApi } from '../core/hostScope.tsx'
import { SHELL_COPY } from './copy.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { HistoryGlyph, OverviewGlyph, ScheduleGlyph } from '@latch-code/ui'
import { Store } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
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
import { AgentsPage, AgentsSpaceList, AppsPage, PluginMarketplace, preloadSettings } from './lazyRoutes.tsx'
import type { ShellState } from './useShellLayout.tsx'

/** The switch's state: the place shown (none on pages both places share), the way to a place, and where something waits. */
export interface SpacesProps {
  space: Space | null
  onSpace: (space: Space) => void
  waits: Record<Space, boolean>
}

/** The places' names and glyphs, wherever a way to them is drawn. */
const spaceLabel = (space: Space): string => (space === 'code' ? 'Code' : SHELL_COPY.agents)

/** The place's glyph; `solid` where it is the place you are in. */
function SpaceGlyph({ space, size = 16, solid = false }: { space: Space; size?: 16 | 20; solid?: boolean }) {
  return <Icon icon={space === 'agents' ? AgentsGlyph : CodeGlyph} size={size} solid={solid} />
}

/** The amber dot on the other place while something waits for you there. */
const WAITS_TITLE = defineCopy<Record<Space, string>>(
  { code: 'Code 里有等你处理的会话', agents: '我的 Agent 里有等你处理的会话' },
  { code: 'A Code session needs you', agents: 'A session in My Agents needs you' },
)

/**
 * Code | 我的 Agent across the top of the sidebar: two places, not a filter. Choosing one changes the primary action, the
 * list and the home page with it. The place you are not in carries an amber dot while something waits there.
 */
function SpaceSwitch({ space, onSpace, waits }: SpacesProps) {
  const preloadAgents = () => {
    if (space !== 'agents') {
      AgentsPage.preload()
      AgentsSpaceList.preload()
    }
  }
  const option = (value: Space) => {
    const dot = waits[value] && value !== space
    return {
      value,
      label: spaceLabel(value),
      // The dot rides the glyph's corner, as on the shut sidebar's buttons, so the place's name keeps its room.
      icon: (
        <span className="space-glyph">
          <SpaceGlyph space={value} solid={value === space} />
          {dot && <span className="space-dot" aria-hidden="true" />}
        </span>
      ),
      ...(dot ? { title: WAITS_TITLE[value] } : {}),
    }
  }
  return (
    <SegmentedControl
      className="space-switch"
      label={SHELL_COPY.spaces}
      size="md"
      value={space}
      options={[option('code'), option('agents')]}
      onOptionIntent={target => {
        if (target === 'agents') preloadAgents()
      }}
      onValueChange={onSpace}
    />
  )
}

/**
 * The places as two icon buttons, where the sidebar is shut: the title row keeps the way between them in reach, with the
 * same amber dot.
 */
export function SpaceButtons({ space, onSpace, waits }: SpacesProps) {
  useShortcutBindings()
  const desktop = currentShell() !== null
  return (
    <span className="space-buttons" role="group" aria-label={SHELL_COPY.spaces}>
      {(['code', 'agents'] as const).map(value => {
        const dot = waits[value] && value !== space
        return (
          <IconButton
            key={value}
            label={spaceLabel(value)}
            icon={value === 'agents' ? AgentsGlyph : CodeGlyph}
            pressed={value === space}
            {...(dot ? { tooltip: WAITS_TITLE[value], badge: <span className="space-dot" /> } : {})}
            shortcut={shortcutKeys(value === 'code' ? 'space-code' : 'space-agents', desktop) ?? undefined}
            onPointerEnter={
              value === 'agents' && space !== 'agents'
                ? () => {
                    AgentsPage.preload()
                    AgentsSpaceList.preload()
                  }
                : undefined
            }
            onFocus={
              value === 'agents' && space !== 'agents'
                ? () => {
                    AgentsPage.preload()
                    AgentsSpaceList.preload()
                  }
                : undefined
            }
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
function capsOf(id: 'new' | 'palette', drawer: boolean) {
  const keys = drawer ? null : shortcutButtonKeys(id, currentShell() !== null)
  return keys ? { keys } : {}
}

/** Code's primary: 新会话, on (pressed) while the new-session page is open. */
export function NewSessionRow({ onNew, active, drawer }: { onNew: () => void; active: boolean; drawer: boolean }) {
  useShortcutBindings()
  return (
    <Button
      variant="ghost"
      className="sidebar-nav-row"
      aria-label={SHELL_COPY.startSession}
      data-space-primary=""
      aria-pressed={drawer ? undefined : active}
      {...capsOf('new', drawer)}
      onClick={onNew}>
      <NewSessionGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
      <span>{SHELL_COPY.newSession}</span>
    </Button>
  )
}

/**
 * 我的 Agent's primary: 新建 Agent, on (pressed) while the creation page is open. A new topic starts from the space's 总览
 * (its input addresses an Agent) or from 话题 ▾, so the same key as 新会话 opens the 总览 with the input ready.
 */
function NewAgentRow({
  active,
  canRun,
  offline,
  onNew,
  compact = false,
  size = 'md',
  className,
}: {
  active: boolean
  canRun: boolean
  offline: boolean
  onNew: () => void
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
      icon={PlusGlyph}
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
  const { overview, nav } = links ?? {}
  const moreRef = useRef<SidebarMoreHandle>(null)
  const computers = useComputers()
  const several = computers !== undefined && computers.computers.length > 1
  // 「这台电脑」 is only the Latch app on the Host's own socket; a loopback browser is told which computer it is reading.
  const remote = !deviceAccess(snapshot, currentShell(), useApi()).local
  return (
    <div className={className ? `sidebar-top ${className}` : 'sidebar-top'}>
      {!computerAtFoot && (several || remote) && (computer ? computer(computers) : <HostName name={computerName(snapshot.hostName)} />)}
      {spaces && (
        <div className="sidebar-nav-line">
          <SpaceSwitch {...spaces} />
          {drawer && onClose && <IconButton label={SHELL_COPY.closeSessions} icon={CloseGlyph} onClick={onClose} />}
        </div>
      )}
      {overview ? (
        <div className="sidebar-nav-line sidebar-agent-actions">
          <Button variant="ghost" className="sidebar-nav-row" aria-pressed={overview.active} onClick={overview.open}>
            <Icon icon={OverviewGlyph} size={16} />
            <span>{SHELL_COPY.overview}</span>
          </Button>
          {primary}
        </div>
      ) : (
        <div className="sidebar-nav-line">
          {primary}
          {drawer && onClose && !spaces && <IconButton label={SHELL_COPY.closeSessions} icon={CloseGlyph} onClick={onClose} />}
        </div>
      )}
      <Button variant="ghost" className="sidebar-nav-row" aria-label={SHELL_COPY.search} {...capsOf('palette', drawer)} onClick={onSearch}>
        <SearchGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
        <span>{SHELL_COPY.search}</span>
      </Button>
      {nav?.pinned.map(item => (
        <Button
          key={item.id}
          variant="ghost"
          className="sidebar-nav-row"
          aria-current={item.active ? 'page' : undefined}
          data-marketplace-nav={item.marketplace ? '' : undefined}
          onPointerEnter={
            item.id === 'marketplace'
              ? () => PluginMarketplace.preload()
              : item.id === 'teams'
                ? () => preloadSettings('teams')
                : item.id === 'schedules' || item.id === 'topics'
                  ? () => AgentsPage.preload()
                  : undefined
          }
          onFocus={
            item.id === 'marketplace'
              ? () => PluginMarketplace.preload()
              : item.id === 'teams'
                ? () => preloadSettings('teams')
                : item.id === 'schedules' || item.id === 'topics'
                  ? () => AgentsPage.preload()
                  : undefined
          }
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
      ))}
      {nav && nav.available.length > 0 && <SidebarMore ref={moreRef} nav={nav} showSpaceName={spaces !== undefined} />}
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
 * The foot, shared by both places and always in reach: one row of icons. At the left 设置 (an amber or red dot while
 * the Mac cannot be reached as it should, the sentence on hover), 额度与用量 and 应用 where plugin pages are applied;
 * the keep-awake mark after them; 检查更新 at the right end.
 */
export function NavFoot({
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
  awake?: ReactNode
  update?: ReactNode
}) {
  useShortcutBindings()
  const keys = shortcutKeys('settings', currentShell() !== null) ?? undefined
  return (
    <nav className="sidebar-foot" aria-label={SHELL_COPY.navigation}>
      {settings ? (
        <IconButton
          label={SHELL_COPY.settings}
          data-testid="open-settings"
          icon={SettingsGlyph}
          shortcut={keys}
          onPointerEnter={() => preloadSettings()}
          onFocus={() => preloadSettings()}
          onClick={settings}
          {...(trouble
            ? { tooltip: `${SHELL_COPY.settings} · ${trouble.text}`, badge: <span className="icon-dot" data-tone={trouble.tone} /> }
            : {})}
        />
      ) : (
        trouble && (
          <Tooltip content={trouble.text} describe={false}>
            <span className="icon-dot" data-tone={trouble.tone} role="status" tabIndex={0}>
              <span className="sr-only">{trouble.text}</span>
            </span>
          </Tooltip>
        )
      )}
      {quota}
      {apps && (
        <IconButton
          label={SHELL_COPY.apps}
          icon={PluginsGlyph}
          aria-current={apps.current ? 'page' : undefined}
          onPointerEnter={() => AppsPage.preload()}
          onFocus={() => AppsPage.preload()}
          onClick={apps.onOpen}
        />
      )}
      {awake}
      <span className="sidebar-foot-spacer" />
      {update}
    </nav>
  )
}

/** The switch's state and way, where the Host has 我的 Agent. */
export function shellSpaces(
  shell: Pick<ShellState, 'entries' | 'space' | 'goSpace' | 'waits' | 'route'> & { remoteStageActive?: boolean },
): SpacesProps | undefined {
  if (!shell.entries.includes('agents')) return undefined
  // 应用 belongs to both places: either segment goes back to its own place.
  const shared = shell.route.entry === 'apps'
  return {
    space: shared ? null : shell.route.start && !shell.remoteStageActive ? 'code' : shell.space,
    onSpace: shell.goSpace,
    waits: shell.waits,
  }
}

/** 新建 Agent as the shell draws it: the sidebar's compact action, or an icon button in the title row / tablet rail. */
export function ShellNewAgent({
  shell,
  compact = false,
  size = 'md',
  className,
}: {
  shell: ShellState
  compact?: boolean
  size?: 'sm' | 'md'
  className?: string | undefined
}) {
  const stagedRemote = shell.remoteStageActive
    ? shell.desktopComputers?.computers.find(item => !item.local && item.hostId === shell.settledHostId)
    : undefined
  const canRun = stagedRemote
    ? Boolean(stagedRemote.canRun && stagedRemote.agents)
    : shell.access.scopes.has('run') && shell.snapshot.device.dataScope === 'all'
  const offline = stagedRemote ? stagedRemote.state !== 'online' : shell.connection === 'offline'
  const active = stagedRemote ? false : shell.route.entry === 'agents' && shell.route.myAgent?.id === 'new'
  return (
    <NewAgentRow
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
 * Keeps both spaces aligned by default (3 primary rows + 更多: 新会话/搜索/插件市场 in Code, 总览/搜索/定时任务 in 我的
 * Agent) while letting each device pin, hide or reorder secondary destinations per space.
 */
export function shellSidebarLinks(shell: ShellState) {
  const overview = shellOverview(shell)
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
          icon: AgentsGlyph,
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
