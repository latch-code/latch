import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { Store } from 'lucide-react'
import type { ComponentProps } from 'react'
import {
  Button,
  OverviewGlyph,
  ScheduleGlyph,
  IconButton,
  NewSessionGlyph,
  SearchGlyph,
  SettingsGlyph,
  PanelLeftGlyph,
  LaptopGlyph,
  ICON_STROKE,
  LiveDot,
  StatusStrip,
  Tooltip,
  type StripFact,
} from '@latch-code/ui'
import { currentShell, shellComputers, type ComputersView } from '../core/shell.ts'
import { ShellNewAgent, SpaceButtons, shellOverview, shellSpaces } from './SpaceNav.tsx'
import { BrandMark } from '../components/ui.tsx'
import { ComputerChip, SidebarComputerTrigger } from '../components/Computers.tsx'
import { activeDesktopComputer, computerState, CONNECTION_WORDS, connectionTransport } from '../core/computers.ts'
import { connectWays } from '../settings/devices/deviceRows.ts'
import { settingsSections } from '../settings/sections.ts'
import { hostView } from '../core/permissions.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { UsageEntry } from '../usage/UsageEntry.tsx'
import { ShellUpdateCheck } from './UpdateCheck.tsx'
import { ViewSwitch } from './ViewSwitch.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy } from '../core/i18n.ts'
import { SHELL_COPY } from './copy.ts'

const COPY = defineCopy(
  {
    nav: '工作台导航',
    overview: '总览',
    newSession: '新建会话',
    search: '搜索',
    scheduled: '定时任务',
    sessions: '打开会话列表',
    settings: '设置',
    online: (count: number) => `${count} 台在线`,
    connection: '连接状态',
  },
  {
    nav: 'Workbench navigation',
    overview: 'Overview',
    newSession: 'New session',
    search: 'Search',
    scheduled: 'Scheduled tasks',
    sessions: 'Open session list',
    settings: 'Settings',
    online: (count: number) => `${count} online`,
    connection: 'Connection status',
  },
)

/** On tablets the project tree is a drawer beside a persistent 60px navigation rail. */
export function TabletRail({ shell, boardWaiting }: { shell: ShellState; boardWaiting: number }) {
  const spaces = shellSpaces(shell)
  const home = shellOverview(shell)
  const inAgents = spaces?.space === 'agents'
  const showViewSwitch = !shell.board && shell.route.entry === 'sessions' && !shell.marketplace
  return (
    // Under a page the rail's column is the page's own list: nothing here is in the focus order then.
    <nav
      className="workbench-tablet-rail"
      aria-label={COPY.nav}
      inert={(shell.route.entry !== 'sessions' && !shell.marketplace) || shell.board || undefined}>
      <span className="workbench-rail-brand">
        <BrandMark size={24} />
      </span>
      {showViewSwitch && (
        <ViewSwitch className="shell-view-switch tablet-rail-view-switch" icons value={shell.preferences.workView} waiting={boardWaiting} />
      )}
      {spaces && <SpaceButtons {...spaces} />}
      {home && <IconButton label={COPY.overview} icon={OverviewGlyph} pressed={home.active} onClick={home.open} />}
      {inAgents ? (
        <ShellNewAgent shell={shell} compact />
      ) : (
        <IconButton label={COPY.newSession} icon={NewSessionGlyph} onClick={shell.startNew} />
      )}
      <IconButton label={COPY.search} icon={SearchGlyph} onClick={shell.openSearch} />
      {inAgents && shell.catalog?.features?.automations && (
        <IconButton
          label={COPY.scheduled}
          icon={ScheduleGlyph}
          pressed={shell.route.entry === 'agents' && shell.route.schedules === true}
          onClick={shell.openAgentSchedules}
        />
      )}
      {shell.canBrowseMarketplace && (
        <IconButton
          label={SHELL_COPY.marketplace}
          icon={Store}
          aria-current={shell.marketplace ? 'page' : undefined}
          data-marketplace-nav=""
          onClick={shell.openMarketplace}
        />
      )}
      <IconButton
        ref={shell.sidebarToggle}
        label={COPY.sessions}
        icon={PanelLeftGlyph}
        aria-controls="session-navigation"
        aria-expanded={shell.drawer.open}
        onClick={() => shell.drawer.show()}
      />
      <span className="workbench-rail-spacer" />
      {shell.access.scopes.has('view') && <UsageEntry />}
      {shell.entries.includes('settings') && (
        <IconButton label={COPY.settings} data-testid="open-settings" icon={SettingsGlyph} onClick={() => shell.goEntry('settings')} />
      )}
      <ShellUpdateCheck shell={shell} />
    </nav>
  )
}

/** The computer's name as a quiet button: in 看板's title row and 我的 Agent's foot. */
const chipTrigger: ComponentProps<typeof ComputerChip>['trigger'] = (props, here) => (
  <Button {...props} variant="ghost" className="workbench-computer-button" icon={LaptopGlyph} title={here.name}>
    <span className="sidebar-host-name">{here.name}</span>
  </Button>
)

/** The computer's name where 看板 and 我的 Agent stand it: the trigger of the computer popover. */
export function WorkbenchComputer({ shell }: { shell: ShellState }) {
  return <ShellComputer shell={shell} computers={shell.desktopComputers} trigger={chipTrigger} />
}

/** The sidebar head's computer row as the popover's trigger: 「这台 Mac」 or the computer's name, and its state. */
export function SidebarComputer({ shell, computers }: { shell: ShellState; computers: ComputersView | undefined }) {
  return (
    <ShellComputer
      shell={shell}
      computers={computers}
      trigger={(props, here) => <SidebarComputerTrigger props={props} name={here.title} state={here.state} />}
    />
  )
}

/** The phone list's heading line, the computer this list comes from, as the popover's trigger (a sheet there). */
export function PhoneComputer({ shell }: { shell: ShellState }) {
  return (
    <ShellComputer
      shell={shell}
      computers={undefined}
      trigger={(props, here) => (
        <Tooltip content={here.name} describe={false}>
          <button {...props} type="button" className="phone-list-host">
            <LaptopGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
            <span className="phone-list-host-name">{here.name}</span>
          </button>
        </Tooltip>
      )}
    />
  )
}

/**
 * The computer popover with this shell's ways out: 设置 › 电脑 where the chip used to lead, 添加电脑 there where this page
 * adds computers (this Mac's own page), 设置 › 设备 where this device sees it, and 连接新设备 where this device can pair.
 */
export function ShellComputer({
  shell,
  computers,
  trigger,
  side,
}: {
  shell: ShellState
  computers: ComputersView | undefined
  trigger: ComponentProps<typeof ComputerChip>['trigger']
  side?: 'top' | 'bottom'
}) {
  const settings = shell.entries.includes('settings')
  const devices = settings && settingsSections(shell.snapshot, shell.access).includes('devices')
  const pair = devices && connectWays(currentShell(), shell.access, shell.snapshot.host.tls).pair
  return (
    <ComputerChip
      snapshot={shell.snapshot}
      view={computers}
      connection={shell.connectionShown}
      transport={shellTransport(shell)}
      side={side}
      links={{
        settings: settings ? () => shell.openSettings('computers') : undefined,
        devices: devices ? { open: () => shell.openSettings('devices'), count: shell.access.admin } : undefined,
        connect: pair ? () => shell.openSettings('devices') : undefined,
        addComputer: settings && shellComputers()?.add ? () => shell.openSettings('computers', { addComputer: true }) : undefined,
      }}
      trigger={trigger}
    />
  )
}

/** How this window reaches its Host while it is connected (`connectionTransport`). */
function shellTransport(shell: ShellState): string {
  return shell.connection === 'connected'
    ? connectionTransport(window.location, {
        local: shell.access.local,
        remote: currentShell()?.remote === true,
        hostId: hostView(shell.snapshot)?.hostId,
      })
    : ''
}

/** Uses the connection of this page and the computers this desktop has actually listed. */
export function WorkbenchConnection({ shell, inert }: { shell: ShellState; inert: boolean }) {
  useShortcutBindings()
  const computers = shell.desktopComputers
  const desktop = currentShell()
  const activeComputer = typeof window !== 'undefined' ? activeDesktopComputer(computers, window.location) : undefined
  const viewingRemote = Boolean(shell.remoteStageActive && activeComputer && !activeComputer.local)
  const connected = viewingRemote ? activeComputer!.state === 'online' : shell.connection === 'connected'
  const transport = viewingRemote ? (activeComputer?.origin ? 'HTTPS' : activeComputer?.sshTarget ? 'SSH' : '') : shellTransport(shell)
  const statusText = viewingRemote ? computerState(activeComputer!).text : CONNECTION_WORDS[shell.connection]
  const online =
    (viewingRemote || shell.connection === 'connected') && computers && !computers.problem
      ? computers.computers.filter(computer => computer.state === 'online').length
      : null
  const facts: StripFact[] = [
    {
      id: 'connection',
      text: statusText,
      lead: (
        <>
          <LiveDot live={connected} />
          <ShellComputer shell={shell} computers={computers} side="top" trigger={chipTrigger} />
        </>
      ),
    },
    { id: 'transport', text: transport },
    { id: 'online', text: online === null ? '' : COPY.online(online) },
    { id: 'search', text: shortcutKeys('palette', desktop !== null) ?? '', end: true },
  ]
  return (
    <footer className="workbench-connection" inert={inert || undefined}>
      <StatusStrip facts={facts} label={COPY.connection} />
    </footer>
  )
}
