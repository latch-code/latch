import { QuickChatButton } from './QuickChat.tsx'
import { HistoryButtons } from './WorkHistory.tsx'
import { SHELL_COPY } from './copy.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { LayoutDashboard, ArrowLeft, CloudAlert, CloudCheck, CloudOff, CloudUpload } from 'lucide-react'
import { MarketGlyph } from './railGlyphs.tsx'
import { useCallback, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Count,
  ChevronLeftGlyph,
  Icon,
  IconButton,
  useLivePrevious,
  InboxGlyph,
  PanelLeftGlyph,
  NewSessionGlyph,
  FolderGlyph,
  SettingsGlyph,
  TerminalGlyph,
} from '@latch-code/ui'
import { currentShell, lightsStyle, useTrafficLights } from '../core/shell.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { DEVELOPMENT_PROFILE } from '../core/commands.ts'
import { BrandMark } from '../components/ui.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { ShellNewAgent, SpaceButtons, shellSpaces, WORK_NAV } from './SpaceNav.tsx'
import { UsageEntry } from '../usage/UsageEntry.tsx'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { hostNow } from '../core/hostClock.ts'
import { needsYouCount } from '../core/needsYou.ts'
import { projectItemOf } from './projectCards.ts'
import { NotificationCenter } from './NotificationCenter.tsx'
import { ShellUpdateCheck } from './UpdateCheck.tsx'
import { WorkbenchPanes } from './WorkbenchPanes.tsx'
import { HeadComputer, WorkbenchComputer } from './WorkbenchNav.tsx'
import { ViewSwitch } from './ViewSwitch.tsx'
import { canOfferCloudHandoff, cloudHandoffSourceKey, pairedComputerIds } from '../handoffs/canOfferCloudHandoff.ts'
import { handoffNeedsLook, handoffProgress, handoffProgressText } from '../handoffs/handoffProgress.ts'
import { useCloudHandoffTrail } from '../handoffs/handoffStore.ts'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    overview: '项目总览',
    waiting: (count: number) => `${count} 项需要你`,
    devProfile: 'Latch 独立开发环境',
    remoteSettings: (name: string) => `设置 ${name}`,
    sshTools: 'SSH 终端与端口',
    cloudHandoff: '交给其他电脑继续',
    cloudHandoffHint: '交给其他电脑继续（这台 Mac 合盖后，那边仍可运行）',
    cloudHandedOff: (name: string, progress: string) => `已交给 ${name}${progress ? '，' + progress : ''}。点按查看或再次交接`,
    cloudHandoffUnconfirmed: (name: string) => `上次交给 ${name} 没有收到确认，可能已经开始。点按查看`,
  },
  {
    overview: 'Project overview',
    waiting: (count: number) => plural(count, { one: '{n} item needs you', other: '{n} items need you' }),
    devProfile: 'Latch development environment',
    remoteSettings: (name: string) => `Settings for ${name}`,
    sshTools: 'SSH terminal and ports',
    cloudHandoff: 'Hand off to another computer',
    cloudHandoffHint: 'Hand off to another computer to continue after closing your Mac',
    cloudHandedOff: (name: string, progress: string) =>
      `Handed off to ${name}${progress ? ': ' + progress : ''}. Click to open it or hand off again`,
    cloudHandoffUnconfirmed: (name: string) => `The last handoff to ${name} was never confirmed and may have started. Click to look`,
  },
)

/**
 * The 52px row spanning the window. Its left zone holds the traffic lights' inset, the brand and the 对话 | 看板 switch
 * (compact words while there is room, icons when narrow), with Space buttons and 新建会话 once the sidebar is shut; its
 * end holds the draft summary and panel toggles (or, over 看板, the sidebar foot's 设置, 额度与用量 and 检查更新). From
 * 1280 an open right panel's strip shares the row: the panel's column starts at the window's top and its strip keeps this
 * end clear. Keeping one `.titlebar` and `.titlebar-lead` across 对话 ⇄ 看板 lets the view switch stay mounted and hold
 * focus through a switch. On the desktop app the row moves the window, except over its controls.
 *
 * With another computer on stage the row is shared. This Mac's shell keeps the window's part, which stays where it is
 * whatever is on stage: the lights' inset, the brand, 对话 | 看板 and the sidebar's toggle, over the stage when the
 * sidebar is shut. The computer on stage draws the rest (`embedded`), exactly as this Mac's own would stand there.
 */
export function TitleBar({
  shell,
  draftSummary,
  onOpenCloudHandoff,
}: {
  shell: ShellState
  draftSummary?: ReactNode
  onOpenCloudHandoff?: () => void
}) {
  useShortcutBindings()
  const {
    titlebar,
    route,
    sidebarColumn,
    sidebarCollapsed,
    drawerMode,
    drawer,
    setSidebarShut,
    sidebarToggle,
    startNew,
    goEntry,
    snapshot,
    inboxCount,
    needsYouHere,
    setTitleSlot,
  } = shell
  const registry = useHostRegistry()
  const spaces = shellSpaces(shell)
  const desktop = currentShell()
  const lights = useTrafficLights()
  const waiting = inboxCount
  // The button shows only while something waits, so its count is told the value it rose from.
  const waitingBefore = useLivePrevious(waiting)
  const sessions = route.entry === 'sessions'
  const embedded = shell.layer
  /** 看板 over the whole window: the row is its own then. Beside a rail it is a page, and the row keeps its parts. */
  const board = shell.boardWindow && !embedded
  /** A 待办 of the computer on stage, in its conversation's place: the row keeps what stands for that computer. */
  const itemPage = shell.board && embedded
  /** This Mac's row while another computer is on stage: only the window's own part is drawn. */
  const frameOnly = !embedded && !shell.onStage
  const hostId = shell.ownHostId
  const shut = !board && (embedded || sidebarColumn ? sidebarCollapsed : drawerMode && sessions)
  // What the shut panel would otherwise offer stays one click away here, for the computer whose row this is.
  const offers = shut && !frameOnly
  // With two places, the shut lead holds the way between them, and the place's own primary.
  const placed = spaces !== undefined && (sessions || route.entry === 'agents')
  const pendingStart =
    sessions && route.start && !shell.board && Boolean(shell.catalog?.features?.messageIdentity && shell.submission.startingMessage)
  const startContext = sessions && route.start && !route.projectId && !route.inbox && !shell.board && !pendingStart
  const project = startContext && shell.catalog?.workspaces.find(item => item.id !== 'default' && item.id === shell.choice.workspaceId)
  const codeProject =
    shell.windowRail
    && sessions
    && !shell.board
    && !route.start
    && shell.summary?.workspaceId
    && shell.summary.workspaceId !== 'default'
    && !shell.summary.agent
    && !shell.summary.generalChat
    && shell.catalog?.workspaces.find(w => w.id === shell.summary?.workspaceId && !w.unavailable)
  const showCloudHandoff = !embedded && Boolean(onOpenCloudHandoff) && canOfferCloudHandoff(shell)
  // The conversation that was already handed off says so on its own button, also after the app restarted.
  const handedOff = useCloudHandoffTrail(showCloudHandoff ? cloudHandoffSourceKey(shell) : undefined, pairedComputerIds(shell))
  // Where it stands over there, from what the directory already keeps of that computer: no request of its own.
  const handedOffProgress = handedOff
    ? handoffProgress(
        handedOff,
        shell.desktopComputers?.computers.find(item => !item.local && item.hostId === handedOff.hostId),
      )
    : 'unknown'
  const handedOffText = handedOff ? handoffProgressText(handedOffProgress, handedOff.mode) : ''
  // A rail leads to 看板 itself. A tablet's stands aside for a page's own list, whose lead then keeps the switch.
  const switchHere =
    !embedded
    && !shell.marketplace
    && !shell.workbenchRail
    && !shell.boardOnStage
    && !(shell.drawerMode && (sessions || frameOnly))
    && (board || shut || !sidebarColumn)
  // The window has one notification list, this Mac's. Its bell stands in the title row of whichever computer is on stage.
  const provideSlot = registry?.provideFrameSlot
  const bellSlot = useCallback(
    (node: HTMLElement | null) => {
      if (hostId) provideSlot?.(hostId, node)
    },
    [provideSlot, hostId],
  )
  const stagedBell = frameOnly ? (registry?.frameSlot ?? null) : null
  return (
    <div
      ref={titlebar}
      className="titlebar"
      data-board={board ? '' : undefined}
      data-embedded={embedded ? '' : undefined}
      data-frame-only={frameOnly ? '' : undefined}
      // The lights stand over this Mac's lead; the row of a computer on stage starts after it.
      data-lights={lights && !embedded ? '' : undefined}
      style={embedded ? undefined : lightsStyle(desktop)}
      data-shut={shut ? '' : undefined}
      data-waiting={!board && !frameOnly && waiting > 0 ? '' : undefined}
      data-spaces={offers && placed ? '' : undefined}>
      {(!embedded || shut) && (
        <div className="titlebar-lead">
          {shell.workbenchRail && shut && !lights && !embedded && <BrandMark size={20} />}
          {!embedded && (board || (!shut && (sidebarColumn || !sessions))) && (
            <span className="titlebar-wordmark">
              {!(lights && shell.workbenchRail && !board) && <BrandMark size={20} />}
              <span className="titlebar-wordmark-text" title={DEVELOPMENT_PROFILE ? COPY.devProfile : undefined}>
                {DEVELOPMENT_PROFILE ? (
                  <>
                    <span aria-hidden="true">Dev</span>
                    <span className="sr-only">{COPY.devProfile}</span>
                  </>
                ) : shell.workbenchRail && !board ? (
                  route.entry === 'apps' && !shell.boardOnStage && !shell.remoteStageActive ? (
                    SHELL_COPY.apps
                  ) : (
                    WORK_NAV[shell.sidebarLens]
                  )
                ) : (
                  'Latch'
                )}
              </span>
            </span>
          )}
          {/* 看板 is this Mac's: its switch stays with the window's lead and brings this Mac back on stage. */}
          {switchHere && (
            <div className="titlebar-view-slot">
              <ViewSwitch
                className="shell-view-switch"
                icons
                value={shell.preferences.workView}
                waiting={needsYouCount(needsYouHere, { board: true }) > 0}
                onView={shell.showView}
              />
            </div>
          )}
          {shell.workbenchRail && !board && <HistoryButtons />}
          {!board
            && !embedded
            && !shell.inboxRail
            && (sidebarColumn ? (
              <IconButton
                ref={sidebarToggle}
                label={sidebarCollapsed ? SHELL_COPY.expandSidebar : SHELL_COPY.collapseSidebar}
                icon={PanelLeftGlyph}
                shortcut={shortcutKeys('sidebar', desktop !== null) ?? undefined}
                aria-controls="session-navigation"
                aria-expanded={!sidebarCollapsed}
                onClick={() => {
                  setSidebarShut(!sidebarCollapsed)
                }}
              />
            ) : (
              sessions && (
                <IconButton
                  label={SHELL_COPY.openSessions}
                  icon={PanelLeftGlyph}
                  aria-controls="session-navigation"
                  aria-expanded={drawer.open}
                  onClick={() => {
                    drawer.show()
                  }}
                />
              )
            ))}
          {offers && !shell.windowRail && (
            <div className="titlebar-shut-actions">
              {placed && <SpaceButtons {...spaces} />}
              {placed && shell.space === 'agents' ? (
                <ShellNewAgent shell={shell} compact />
              ) : sessions ? (
                <IconButton
                  label={SHELL_COPY.startSession}
                  data-space-primary=""
                  icon={NewSessionGlyph}
                  pressed={route.start === true}
                  onClick={startNew}
                />
              ) : (
                <IconButton
                  label={SHELL_COPY.backToSession}
                  icon={ArrowLeft}
                  onClick={() => {
                    goEntry('sessions')
                  }}
                />
              )}
              {waiting > 0 && (
                <IconButton
                  label={COPY.waiting(waiting)}
                  icon={InboxGlyph}
                  badge={<Count tone="warn" value={waiting} from={waitingBefore} />}
                  onClick={() => shell.visitInbox()}
                />
              )}
            </div>
          )}
        </div>
      )}
      {frameOnly ? (
        <>
          {/* Kept mounted, as below: the pages under the stage still hold their place in it. */}
          <header ref={setTitleSlot} className="topbar titlebar-page" hidden />
          {stagedBell && createPortal(<NotificationCenter shell={shell} />, stagedBell)}
        </>
      ) : board ? (
        <>
          <div className="titlebar-board-computer">
            <WorkbenchComputer shell={shell} />
          </div>
          <div className="titlebar-views">
            <NotificationCenter shell={shell} />
            {shell.canBrowseMarketplace && <IconButton label={SHELL_COPY.marketplace} icon={MarketGlyph} onClick={shell.openMarketplace} />}
            {shell.entries.includes('settings') && (
              <IconButton
                label={SHELL_COPY.settings}
                data-testid="open-settings"
                icon={SettingsGlyph}
                shortcut={shortcutKeys('settings', desktop !== null) ?? undefined}
                onClick={() => shell.goEntry('settings')}
              />
            )}
            {shell.access.scopes.has('view') && <UsageEntry />}
            <ShellUpdateCheck shell={shell} />
          </div>
        </>
      ) : (
        <>
          {/* Keep `.titlebar-page` mounted across session <-> agent switches so `titleSlot` is already populated on Frame 0 (zero 52px header portal jump). */}
          <header ref={setTitleSlot} className="topbar titlebar-page" hidden={itemPage || shell.boardOnStage || (sessions && !route.start)}>
            {(!sessions || route.start) && (
              <>
                {shell.marketplace && !shell.marketplaceBackInPage && (
                  <IconButton label={SHELL_COPY.back} icon={ChevronLeftGlyph} onClick={shell.dismissMarketplace} />
                )}
                {startContext && (
                  <div className="work-landing-context">
                    <HeadComputer shell={shell} size={12} />
                    {project && (
                      <span>
                        <Icon icon={FolderGlyph} size={12} />
                        <VisibleText text={project.name} />
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </header>
          {shell.boardOnStage && (
            <div className="titlebar-board-computer">
              <WorkbenchComputer shell={shell} />
            </div>
          )}
          {itemPage && (
            <div className="titlebar-board-computer work-landing-context">
              <HeadComputer shell={shell} size={12} />
            </div>
          )}
          {/* The classic layout has no permanent rail when its list closes. */}
          {(embedded || sidebarColumn) && !shell.windowRail && sidebarCollapsed && (
            <div className="titlebar-foot">
              {shell.canBrowseMarketplace && (
                <IconButton
                  label={SHELL_COPY.marketplace}
                  icon={MarketGlyph}
                  aria-current={shell.marketplace ? 'page' : undefined}
                  data-marketplace-nav=""
                  onClick={shell.openMarketplace}
                />
              )}
              {shell.entries.includes('settings') && (
                <IconButton
                  label={embedded || desktop?.remote ? COPY.remoteSettings(shell.computer) : SHELL_COPY.settings}
                  data-testid={embedded ? 'open-computer-settings' : 'open-settings'}
                  icon={SettingsGlyph}
                  shortcut={embedded ? undefined : (shortcutKeys('settings', desktop !== null) ?? undefined)}
                  onClick={() => shell.goEntry('settings')}
                />
              )}
              {shell.access.scopes.has('view') && <UsageEntry />}
              {/* Latch's own update is the window's: it stays at the sidebar's foot. */}
              {!embedded && <ShellUpdateCheck shell={shell} />}
            </div>
          )}
          <div className="titlebar-views">
            {!route.projectId && !route.inbox && (
              <QuickChatButton compact={shell.conversationWidth - (shell.inspectorLeaving ? shell.liveInspectorWidth : 0) < 850} />
            )}
            {showCloudHandoff && (
              <IconButton
                label={COPY.cloudHandoff}
                tooltip={
                  !handedOff
                    ? COPY.cloudHandoffHint
                    : handedOff.unconfirmed
                      ? COPY.cloudHandoffUnconfirmed(handedOff.hostName)
                      : COPY.cloudHandedOff(handedOff.hostName, handedOffText)
                }
                icon={
                  !handedOff
                    ? CloudUpload
                    : handoffNeedsLook(handedOffProgress)
                      ? CloudAlert
                      : handedOffProgress === 'offline'
                        ? CloudOff
                        : CloudCheck
                }
                data-cloud-handoff={handedOff ? 'handed-off' : ''}
                {...(handedOff ? { 'data-cloud-handoff-progress': handedOffProgress } : {})}
                onClick={onOpenCloudHandoff}
              />
            )}
            {shell.openSshTools && (
              <IconButton
                label={COPY.sshTools}
                tooltip={COPY.sshTools}
                icon={TerminalGlyph}
                shortcut={shortcutKeys('terminal', true) ?? undefined}
                onClick={shell.openSshTools}
              />
            )}
            {/* Every computer's row has these two, so they stand after what only one computer's row holds. */}
            {draftSummary}
            {codeProject && (
              <IconButton
                label={COPY.overview}
                icon={LayoutDashboard}
                onClick={() => shell.showProject(codeProject.id, projectItemOf(snapshot, shell.summary, hostNow(shell.api))?.itemId)}
              />
            )}
            {/* What only one page or one computer has stands before the bell, which is followed by two places at most. */}
            {embedded ? <span ref={bellSlot} className="titlebar-frame-slot" /> : <NotificationCenter shell={shell} />}
            {!itemPage && (shell.boardOnStage || (!route.projectId && !route.inbox)) && <WorkbenchPanes shell={shell} />}
          </div>
        </>
      )}
    </div>
  )
}
