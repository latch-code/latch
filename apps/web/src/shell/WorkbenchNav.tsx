import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import type { ComponentProps } from 'react'
import {
  Button,
  Count,
  IconButton,
  InboxGlyph,
  NewSessionGlyph,
  SearchGlyph,
  SettingsGlyph,
  PanelLeftGlyph,
  LaptopGlyph,
  UpDownGlyph,
  Icon,
  ICON_STROKE,
  LiveDot,
  StatusStrip,
  Tooltip,
  type StripFact,
} from '@latch-code/ui'
import { BoardGlyph } from './railGlyphs.tsx'
import { currentShell, shellComputers, type ComputersView } from '../core/shell.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import type { ConnectionStatus } from '../core/useHarness.ts'
import type { RailPlace } from './railLit.ts'
import { indicatorTip, shellPlaces, shellRailLit, useSpaceIndicators, SpaceMark, WORK_NAV } from './SpaceNav.tsx'
import { BrandMark } from '../components/ui.tsx'
import { ComputerChip, SidebarComputerTrigger } from '../components/Computers.tsx'
import { CONNECTION_WORDS, connectionTransport } from '../core/computers.ts'
import { connectWays } from '../settings/devices/deviceRows.ts'
import { settingsSections } from '../settings/sections.ts'
import { hostView } from '../core/permissions.ts'
import { computerName } from '../core/securityCopy.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { UsageEntry } from '../usage/UsageEntry.tsx'
import { ShellUpdateCheck } from './UpdateCheck.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy } from '../core/i18n.ts'
import { SHELL_COPY } from './copy.ts'

const COPY = defineCopy(
  {
    nav: '工作台导航',
    newSession: '新建会话',
    search: '搜索',
    sessions: '打开会话列表',
    settings: '设置',
    online: (count: number) => `${count} 台在线`,
    connection: '连接状态',
  },
  {
    nav: 'Workbench navigation',
    newSession: 'New session',
    search: 'Search',
    sessions: 'Open session list',
    settings: 'Settings',
    online: (count: number) => `${count} online`,
    connection: 'Connection status',
  },
)

/** On tablets the project tree is a drawer beside a persistent 60px navigation rail. */
export function TabletRail({ shell }: { shell: ShellState }) {
  const { tabletRail, sidebarToggle, marketplace, drawer, needsYou, sidebarLens } = shell
  const openList = (lens: 'code' | 'agents') => {
    shell.setLens(lens)
    drawer.show()
  }
  const { code, agents: chats } = useSpaceIndicators(shell.waits, shell.chatUnread.count, 'inbox')
  const places = shellPlaces(shell)
  // One lit button here too, by the rail's rule; the open drawer covers the stage, so its list is what is on show.
  const at = drawer.open ? sidebarLens : shellRailLit(shell, places)
  const lit = (place: RailPlace) => (at === place ? '' : undefined)
  return (
    // Under a page the rail's column is the page's own list: nothing here is in the focus order then.
    <nav
      ref={tabletRail}
      className="workbench-tablet-rail"
      aria-label={COPY.nav}
      inert={(shell.frameEntry !== 'sessions' && !marketplace) || undefined}>
      <span className="workbench-rail-brand">
        <BrandMark size={24} />
      </span>
      <IconButton
        icon={InboxGlyph}
        tipSide="right"
        label={WORK_NAV.inbox}
        aria-current={at === 'inbox' ? 'page' : undefined}
        data-lit={lit('inbox')}
        badge={needsYou.length ? <Count tone="warn" value={needsYou.length} /> : undefined}
        onClick={() => shell.visitInbox()}
      />
      <IconButton
        ref={sidebarToggle}
        tipSide="right"
        label={COPY.sessions}
        tooltip={code ? indicatorTip(WORK_NAV.code, code) : WORK_NAV.code}
        aria-description={code?.words}
        badge={code && <SpaceMark indicator={code} />}
        icon={PanelLeftGlyph}
        aria-controls="session-navigation"
        aria-expanded={drawer.open && sidebarLens === 'code'}
        data-lit={lit('code')}
        onClick={() => openList('code')}
      />
      {shell.entries.includes('agents') && (
        <IconButton
          tipSide="right"
          label={WORK_NAV.agents}
          icon={AgentsGlyph}
          aria-description={chats?.words}
          {...(chats ? { tooltip: indicatorTip(WORK_NAV.agents, chats), badge: <SpaceMark indicator={chats} /> } : {})}
          aria-controls="session-navigation"
          aria-expanded={drawer.open && sidebarLens === 'agents'}
          data-lit={lit('agents')}
          onClick={() => openList('agents')}
        />
      )}
      {/* What waits is counted on 「需要你」 above, cards included: the same number is not drawn twice on one rail. */}
      <IconButton
        icon={BoardGlyph}
        tipSide="right"
        label={WORK_NAV.board}
        aria-current={at === 'board' ? 'page' : undefined}
        data-lit={lit('board')}
        onClick={() => shell.openBoard()}
      />
      {places.map(place => (
        <IconButton
          key={place.id}
          tipSide="right"
          label={place.label}
          icon={place.icon}
          aria-current={at === place.id ? 'page' : undefined}
          data-lit={lit(place.id)}
          data-marketplace-nav={place.id === 'marketplace' ? '' : undefined}
          onClick={place.open}
        />
      ))}
      <IconButton tipSide="right" label={COPY.newSession} icon={NewSessionGlyph} onClick={shell.startOnStage} />
      <IconButton tipSide="right" label={COPY.search} icon={SearchGlyph} onClick={shell.openSearch} />
      <span className="workbench-rail-spacer" />
      {shell.access.scopes.has('view') && <UsageEntry tipSide="right" />}
      {shell.entries.includes('settings') && (
        <IconButton
          tipSide="right"
          label={COPY.settings}
          data-testid="open-settings"
          icon={SettingsGlyph}
          onClick={() => shell.goEntry('settings')}
        />
      )}
      <ShellUpdateCheck shell={shell} tipSide="right" />
    </nav>
  )
}

/** The computer's name as a quiet button. `head`: with several computers it is marked as the way to another. */
const chipTrigger =
  (head: boolean): ComponentProps<typeof ComputerChip>['trigger'] =>
  (props, here) => (
    <Button {...props} variant="ghost" className="workbench-computer-button" icon={LaptopGlyph} title={here.name}>
      <span className="sidebar-host-name">{here.several ? here.title : here.name}</span>
      {head && here.several && <Icon icon={UpDownGlyph} size={12} className="head-computer-chevron" />}
    </Button>
  )
const headTrigger = chipTrigger(true)
const stripTrigger = chipTrigger(true)

/**
 * The computer a page's head says it is on. With several computers it is also the way to another: the same menu as the
 * status bar's, where the eye already is.
 */
export function HeadComputer({ shell, size = 14 }: { shell: ShellState; size?: 12 | 14 }) {
  const name = shell.access.local && !shell.layer ? computerName(shell.snapshot.hostName) : shell.computer
  if (!shell.phone && (shell.desktopComputers?.computers.length ?? 0) > 1)
    return (
      <ShellComputer
        shell={shell}
        computers={shell.desktopComputers}
        trigger={(props, here) => (
          <button {...props} type="button" className="topbar-computer head-computer" title={here.name}>
            <Icon icon={LaptopGlyph} size={size} />
            <span className="topbar-crumb-text">{here.title}</span>
            <Icon icon={UpDownGlyph} size={12} className="head-computer-chevron" />
          </button>
        )}
      />
    )
  if (!name) return null
  return (
    <span className="topbar-computer">
      <Icon icon={LaptopGlyph} size={size} />
      <span className="topbar-crumb-text">{name}</span>
    </span>
  )
}

/** The computer's name where 看板 and 我的 Agent stand it: the trigger of the computer popover. */
export function WorkbenchComputer({ shell }: { shell: ShellState }) {
  return <ShellComputer shell={shell} computers={shell.desktopComputers} trigger={headTrigger} />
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
  const devices = settings && settingsSections(shell.snapshot, shell.access, shell.remoteControl !== null).includes('devices')
  const pair = devices && connectWays(currentShell(), shell.access, shell.snapshot.host.tls).pair
  const { transport } = useStageLink(shell)
  const stageHostId = useHostRegistry()?.stageHostId
  return (
    <ComputerChip
      snapshot={shell.snapshot}
      view={computers}
      stageHostId={stageHostId}
      connection={shell.connectionShown}
      transport={transport}
      side={side}
      {...(currentShell()?.remote || !shell.desktopComputers
        ? {}
        : { onSwitch: shell.switchToComputer, onOpenWindow: shell.openComputerWindow })}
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

/** The connection to the computer on stage and how it is reached: what this window's status bar and computer menu tell. */
function useStageLink(shell: ShellState): { connection: ConnectionStatus; transport: string } {
  const staged = useHostRegistry()?.stageEntry
  // Another computer is reached through the desktop app, over the route it was added by.
  if ((shell.layer || shell.remoteStageActive) && staged && !staged.isLocal) {
    const { connection } = staged.harness
    const { origin, sshTarget } = staged.computer ?? {}
    return { connection, transport: connection !== 'connected' ? '' : origin ? 'HTTPS' : sshTarget ? 'SSH' : '' }
  }
  const { connection } = shell
  return {
    connection,
    transport:
      connection === 'connected'
        ? connectionTransport(window.location, {
            local: shell.access.local,
            remote: currentShell()?.remote === true,
            hostId: hostView(shell.snapshot)?.hostId,
          })
        : '',
  }
}

/** Uses the connection of this page and the computers this desktop has actually listed. */
export function WorkbenchConnection({ shell, inert }: { shell: ShellState; inert: boolean }) {
  useShortcutBindings()
  const computers = shell.desktopComputers
  const desktop = currentShell()
  // The strip tells one computer's name, connection and route together: the one on stage.
  const { connection, transport } = useStageLink(shell)
  const connected = connection === 'connected'
  const statusText = CONNECTION_WORDS[connection]
  const online =
    connected && computers && !computers.problem ? computers.computers.filter(computer => computer.state === 'online').length : null
  const facts: StripFact[] = [
    {
      id: 'connection',
      text: statusText,
      lead: (
        <>
          <LiveDot live={connected} />
          <ShellComputer shell={shell} computers={computers} side="top" trigger={stripTrigger} />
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
