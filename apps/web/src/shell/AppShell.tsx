import { WorkRail, useRailPreview } from './WorkRail.tsx'
import { RunningWorkProvider } from './RunningWork.tsx'
import { WorkHistory } from './WorkHistory.tsx'
import { QuickChatProvider, QuickChatPane } from './QuickChat.tsx'
import { ProjectTransferProvider } from './ProjectTransfer.tsx'
import { DROP_COPY, ReferenceDrag, useReferenceDrag } from '../conversation/referenceDrag.ts'
import { SHELL_COPY } from './copy.ts'
import { DETACHED, DetachedPlace } from '../panel/terminal/fills.ts'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { AttachmentDropTarget, DocumentPreview, dropAttachments, type AttachmentReceiver } from '../composer/AttachmentDrafts.tsx'
import { overlayDismissed } from '../escapeGrace.ts'
import { FileOpenContext, FolderOpenContext } from '../preview/fileContext.ts'

import { SIDEBAR_MIN, TABLET_RAIL } from './panelLayout.ts'
import { sharedKey } from '../core/computers.ts'
import { keepAwakeLine } from '../core/shellLifecycle.ts'
import { openLayer, useBackLayer } from '../hooks/backStack.ts'
import { useRowPrefetch } from '../hooks/useRowPrefetch.ts'
import { FoundHarnessesCard } from '../newSession/NewSession.tsx'
import { StartColumn } from '../newSession/StartColumn.tsx'
import { HistoryImportEntry } from '../history/HistoryImport.tsx'
import { harnessName as harnessLabel, usesDemoModel, listsFoundHarnesses } from '../composerChoice.ts'
import { MoveHistory, MovingThread } from '../conversation/HarnessMove.tsx'
import { PhoneSessionList } from '../components/PhoneSessionList.tsx'
import { Sidebar, SidebarFoot } from '../components/Sidebar.tsx'
import type { ProjectBuffers } from './useProjectController.ts'
import { ProjectShortcutsProvider, useProjectShortcuts } from '../components/ProjectPins.tsx'
import { readsProjectFiles } from '@latch-code/protocol'
import { NeedsYouContext, ProjectTreeContext, useProjectBranches } from '../components/projectTree.ts'
import { createStageItem } from '../components/dispatched.ts'
import { needsYouCount } from '../core/needsYou.ts'
import WorkInbox from './WorkInbox.tsx'
import { AgentRoomView } from '../agents/rooms/LazyAgentRoom.tsx'
import { AgentRoomCreateDialog } from '../agents/rooms/AgentRoomCreateDialog.tsx'
import { ConversationHeader } from './ConversationHeader.tsx'
import {
  Backdrop,
  Button,
  IconButton,
  LiveScope,
  LayerHistory,
  Modal,
  ResizeHandle,
  Scrim,
  ChevronLeftGlyph,
  SearchGlyph,
  StatusPill,
} from '@latch-code/ui'
import { ConnectionBanners } from './ConnectionBanners.tsx'
import { PhoneTabBar } from './PhoneTabBar.tsx'
import { NotificationCenter } from './NotificationCenter.tsx'
import { TitleBar } from './TitleBar.tsx'
import { AfterFirstVisit, deferredComponent, preloadWhenIdle } from '../components/DeferredContent.tsx'
import { preloadFileTypeIcons } from '../components/FileTypeIcon.tsx'
import {
  AgentsPage,
  AgentsSpaceList,
  AppsPage,
  BoardSurface,
  PhoneReview,
  PluginMarketplace,
  ProfileLayer,
  SettingsPage,
} from './lazyRoutes.tsx'
import { listedAgents } from '../agents/model.ts'
import { ShellNewAgent, shellSidebarLinks, WORK_NAV } from './SpaceNav.tsx'
import { ConversationView } from './ConversationView.tsx'
import { Overlays } from './Overlays.tsx'
import { OnboardingLayer } from '../onboarding/OnboardingLayer.tsx'
import { canOfferCloudHandoff, cloudHandoffSourceKey } from '../handoffs/canOfferCloudHandoff.ts'
import { CloudHandoffDialog } from '../handoffs/CloudHandoffDialog.tsx'
import { EditLeaveGuard } from '../preview/EditLeaveGuard.tsx'
import { EditorChooser } from '../components/OpenInEditor.tsx'
import { RightPanel, SessionChanges, SessionDraftEntry, useChangesPlace } from './RightPanel.tsx'
import { TerminalDock } from './TerminalDock.tsx'
import { LazyTerminalPanel } from '../panel/terminal/LazyTerminal.tsx'
import { workbenchPanes } from './WorkbenchPanes.tsx'
import { useStagingWrites } from '../panel/changes/useStaging.ts'
import { DraftFilePanel } from './DraftFilePanel.tsx'
import { SendingBubble, SessionComposer, SetupNotices } from './SessionComposers.tsx'
import { useSideQuestionForks, withoutSideForks } from '../conversation/SideQuestion.tsx'
import { CodeSideQuestions } from '../conversation/CodeSideQuestions.tsx'
import { useShellLayout } from './useShellLayout.tsx'
import { useSshPanels } from './useSshPanels.tsx'
import { ComputerFeedback } from '../components/Computers.tsx'
import { PhoneComputer, SidebarComputer, TabletRail, WorkbenchConnection } from './WorkbenchNav.tsx'
import { UsageEntry } from '../usage/UsageEntry.tsx'
import { ShellUpdateCheck } from './UpdateCheck.tsx'
import { ViewSwitch } from './ViewSwitch.tsx'
import { StartCounts } from './StartCounts.tsx'
import { codeSession } from '../board/items.ts'
import { FilePreview } from '../components/SessionPanels.tsx'
import { boardCounts } from '../sessions.ts'
import { conversationInFront } from './conversationShown.ts'
import { OnStage } from './OnStage.tsx'
import { backdropLevel } from '../preferences.ts'
import type { AppSnapshot, ComputerDestination } from '@latch-code/protocol'
import { snapshotScope, type useHarness } from '../core/useHarness.ts'
import { canEditPluginPackages } from '../settings/pluginAssets.ts'
import { shellComputers, useTrafficLights, type ComputersView } from '../core/shell.ts'

type Harness = ReturnType<typeof useHarness>

const ProjectWorkspace = deferredComponent(
  () => import('./ProjectWorkspace.tsx'),
  () => SHELL_COPY.project,
)

/**
 * The signed-in shell of one computer. Mounted once per device identity, so per-device state starts fresh, and bound to
 * its Host (`HostScope`) for as long as it is mounted.
 *
 * This Mac's shell owns the window's frame and takes `stage`: the workbenches of other computers, drawn over its stage
 * while one of them is in front. Each of those is this component again as a `layer`, with no frame of its own.
 */

/**
 * The line and the cut corners around the stage, as four strips. One box that large stands over every scroller on the
 * stage, so the compositor keeps a layer the size of the stage for it and redraws that at every step of a sidebar drag.
 */
function StageOutline() {
  return (
    <div className="stage-outline" aria-hidden="true">
      {(['top', 'right', 'bottom', 'left'] as const).map(edge => (
        <span key={edge} data-edge={edge} />
      ))}
    </div>
  )
}

export function AppShell({
  harness,
  snapshot,
  layer = false,
  stage,
}: {
  harness: Harness
  snapshot: AppSnapshot
  layer?: boolean
  stage?: ReactNode
}) {
  const shell = useShellLayout({ harness, snapshot, layer })
  const [baseStageAnchor, setBaseStageAnchor] = useState<{ left: number; right?: number; bottom: number } | null>(null)
  const {
    phoneSession: selectedPhoneSession,
    phoneReview,
    folding,
    columnPlaced,
    route,
    setRoute,
    appShell,
    sidebarColumn,
    resetInspector,
    choose,
    access,
    refresh,
    summary,
    stopping,
    catalog,
    submission,
    choice,
    unread,
    sessionMenu,
    gate,
    conversationEpoch,
    viewport,
    phone,
    drawerMode,
    infoPage,
    phoneSearching,
    setPhoneSearching,
    popping,
    pushed,
    navigation,
    main,
    searchRef,
    search,
    setSearch,
    filter,
    setFilter,
    infoPageRef,
    infoBack,
    lifecycle,
    fileTabs,
    filesVisible,
    placement,
    pageMode,
    columnOpen,
    sidebarCollapsed,
    drawer,
    openFile,
    startNew,
    openSettings,
    settings,
    closeSettings,
    openProjectEditor,
    createProjectAndStart,
    sidebarLimit,
    sidebarWidth,
    setSidebarShut,
    resizeSidebar,
    searchResults,
    archiveBatch,
    archiveUndo,
    openSearch,
    startWithoutProject,
    startIn,
    workspaceForFiles,
    column,
    page,
    closeInfoPage,
    selectedId,
    resync,
    connection,
    entries,
    goEntry,
    hostProblem,
  } = shell
  const stagingWrites = useStagingWrites(summary, snapshot)
  const changesPlace = useChangesPlace(shell)
  const changes = summary && shell.canViewChanges ? changesPlace : null
  // The fork behind an open /btw panel is the panel's: it joins the list once opened as a session.
  const sideForks = useSideQuestionForks()
  useRowPrefetch(navigation, shell.prefetchSession, !phone)
  const listed = useMemo(() => withoutSideForks(snapshot, sideForks, selectedId), [snapshot, sideForks, selectedId])
  const board = shell.board
  const { boardOnStage } = shell
  /** A page that stands on the stage by itself: what the conversation under it has beside it takes no room then. */
  const stagePage = shell.marketplace || boardOnStage
  const [roomProject, setRoomProject] = useState<string>()
  const canDiscuss =
    !!catalog?.features?.agentRooms
    && snapshot.device.dataScope === 'all'
    && access.scopes.has('run')
    && !!(snapshot.generalAgent || snapshot.customAgents?.length)
  const projectSettings = !!catalog?.features?.projectCoordinators && readsProjectFiles(snapshot.device.dataScope)
  const shortcuts = useProjectShortcuts(shell)
  const openRoomFromProject = useStableCallback((id: string) => shell.openAgentRoom(id))
  const projectIdentity = snapshotScope(snapshot)
  const projectBranches = useProjectBranches(listed, projectIdentity)
  const parked = shell.canStart && shell.access.scopes.has('view') ? shell.sessionDrafts.current.parkedProjects().join(',') : ''
  const treeOffStage = shell.remoteStageActive || boardOnStage
  const governance = !treeOffStage && route.projectSettings === 'governance' ? route.projectId : undefined
  const [stageItem] = useState(createStageItem)
  const tree = useMemo(
    () => ({
      ...projectBranches,
      stageItem,
      offStage: treeOffStage,
      parked: parked ? new Set(parked.split(',')) : undefined,
      resume: shell.openProjectDraft,
      governance,
      open: shell.showProject,
      room: openRoomFromProject,
      settings: projectSettings,
      createRoom: canDiscuss ? setRoomProject : undefined,
      roomId: !treeOffStage ? route.roomId : undefined,
    }),
    [
      projectBranches,
      stageItem,
      parked,
      shell.openProjectDraft,
      governance,
      shell.showProject,
      openRoomFromProject,
      route.roomId,
      treeOffStage,
      projectSettings,
      canDiscuss,
    ],
  )
  // 对话's start screen: the new session's input over the session kept under it. Under 看板 it is not drawn at all, so
  // only one new-session input is ever mounted (看板's 新建 holds it then).
  const startRoute = route.entry === 'sessions' && route.start === true && !board
  const pendingStart =
    startRoute
    && !route.inbox
    && (!route.projectId || route.projectId === submission.startingMessage?.submission.workspaceId)
    && catalog?.features?.messageIdentity
    && submission.startingMessage
  const start = startRoute && !pendingStart
  const workspace = route.projectId && start ? catalog?.workspaces.find(w => w.id === route.projectId && w.id !== 'default') : undefined
  const projectSession = useMemo<{ identity: string; buffers: ProjectBuffers }>(
    () => ({ identity: projectIdentity, buffers: new Map() }),
    [projectIdentity],
  )
  // Whatever the project page opens keeps the way back to it.
  const projectShell = { ...shell, ...shell.leaving }
  const draftProject =
    start && !workspace && !route.inbox && !shell.creator && !submission.fork?.moved
      ? catalog?.workspaces.find(item => item.id === choice.workspaceId && item.id !== 'default')
      : undefined
  const draftSummary = draftProject && shell.renderProjectSummary(draftProject)
  const coveredHome = shell.marketplaceOverHome && !submission.startingMessage
  // A conversation going on with another Harness: its source, the Harness it leaves and the one chosen for the next message.
  const movingFork = (start || coveredHome) && submission.fork?.moved ? submission.fork : undefined
  const movingSource = movingFork ? snapshot.tasks.find(task => task.id === movingFork.taskId) : undefined
  const movingTo = movingFork ? catalog?.harnesses.find(item => item.id === choice.harnessId) : undefined
  const moving =
    movingFork && movingSource
      ? {
          taskId: movingFork.taskId,
          from: movingSource.harnessId,
          to: { name: movingTo ? harnessLabel(movingTo) : (choice.harnessId ?? ''), harness: movingTo },
        }
      : undefined
  const phoneSession = selectedPhoneSession || (phone && !!pendingStart)
  const pendingStartId = pendingStart ? pendingStart.submission.requestId : undefined
  const homeShell = { ...shell, ...shell.homeComposerState }
  const panes = workbenchPanes(shell)
  const lights = useTrafficLights()
  const counts = useMemo(() => boardCounts(listed.tasks, listed.items), [listed.tasks, listed.items])
  const needsYou = useMemo(() => ({ all: shell.needsYou, here: shell.needsYouHere }), [shell.needsYou, shell.needsYouHere])
  const boardWaits = needsYouCount(shell.needsYouHere, { board: true }) > 0
  const startCounts = (
    <StartCounts needsYou={shell.inboxCount} work={counts} onNeedsYou={() => shell.visitInbox()} onGroup={shell.openBoard} />
  )
  // Warm heavy optional preview, terminal, and file-icon sprite assets once idle and connected.
  useEffect(() => {
    if (connection !== 'connected') return undefined
    return preloadWhenIdle(FilePreview, DocumentPreview, LazyTerminalPanel, { preload: () => void preloadFileTypeIcons() })
  }, [connection])
  // Preload code only for destinations in the list. No project context or room body is read here.
  const hasProjects = catalog?.workspaces.some(item => item.id !== 'default')
  const hasRooms = !!listed.agentRooms?.length
  useEffect(() => {
    if (connection !== 'connected' || (!hasProjects && !hasRooms)) return undefined
    return preloadWhenIdle(...(hasProjects ? [ProjectWorkspace] : []), ...(hasRooms ? [AgentRoomView] : []))
  }, [connection, hasProjects, hasRooms])
  const [profileVisited, setProfileVisited] = useState(false)
  if (shell.profileShown && !profileVisited) setProfileVisited(true)
  const hasSettings = entries.includes('settings')
  const hasAgents = entries.includes('agents')
  const hasApps = entries.includes('apps')
  const sidebarSelect = useStableCallback((id: string) => {
    choose(id)
  })
  const sidebarSettings = useStableCallback(() => {
    goEntry('settings')
  })
  const sidebarClose = useStableCallback(() => {
    drawer.setOpen(false)
  })
  // A tablet's drawer gives way to what was chosen in it, as for this Mac's own sessions.
  const sidebarSwitchComputer = useStableCallback((hostId: string) => {
    drawer.setOpen(false)
    shell.switchToComputer(hostId)
  })
  const sidebarOpenRemote = useStableCallback((hostId: string, taskId: string, separateWindow?: boolean) => {
    if (!separateWindow) drawer.setOpen(false)
    shell.openRemoteSession(hostId, taskId, separateWindow)
  })
  const sidebarStartOn = useStableCallback((hostId: string, destination?: ComputerDestination) => {
    drawer.setOpen(false)
    shell.startOnComputer(hostId, destination)
  })
  const sidebarRefresh = useStableCallback(() => {
    void resync()
  })
  const sidebarOpenApp = useStableCallback(() => {
    shell.openApp()
  })
  const sidebarComputerChip = useStableCallback((computers: ComputersView | undefined) => (
    <SidebarComputer shell={shell} computers={computers} />
  ))
  const sidebarComputerAtFoot = viewport !== 'tablet' && access.scopes.has('view')
  const railTipSide = shell.workbenchRail ? ('right' as const) : undefined
  const sidebarQuota = useMemo(
    () => (sidebarComputerAtFoot ? <UsageEntry tipSide={railTipSide} /> : undefined),
    [sidebarComputerAtFoot, railTipSide],
  )
  const sidebarUpdate = useMemo(
    () => <ShellUpdateCheck shell={shell} tipSide={railTipSide} />,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ShellUpdateCheck reads stable callbacks plus these displayed fields.
    [
      railTipSide,
      snapshot.instanceId,
      snapshot.build,
      snapshot.catalog,
      hasSettings,
      access.admin,
      shell.computer,
      shell.headless,
      shell.remoteControl,
      shell.shellHost,
    ],
  )
  const sidebarApps = useMemo(() => (hasApps ? { current: false, onOpen: sidebarOpenApp } : undefined), [hasApps, sidebarOpenApp])
  const preview = useRailPreview(shell)
  const lens = preview.peek ?? shell.sidebarLens
  const sidebarSpaces = useMemo(
    () =>
      hasAgents
        ? {
            space: lens,
            onSpace: shell.goSpace,
            lens: true as const,
            waits: { code: shell.waits.code, agents: shell.waits.agents },
            unread: shell.chatUnread.count,
          }
        : undefined,
    [hasAgents, lens, shell.goSpace, shell.waits.code, shell.waits.agents, shell.chatUnread.count],
  )
  const openInbox = useStableCallback(() => shell.visitInbox())
  const openGlobalBoard = useStableCallback(() => shell.openBoard())
  const atInbox = !boardOnStage && !!(shell.remoteStageActive ? shell.position?.inbox : route.inbox)
  // Below 248px the 50px rail leaves too little room for two computer names and both list tools.
  const compactComputers = shell.workbenchRail && sidebarWidth < 248
  const workLinks = useMemo(
    () => ({
      rail: shell.workbenchRail,
      compactComputers,
      count: shell.inboxCount,
      inbox: atInbox,
      openInbox,
      openBoard: openGlobalBoard,
      start: shell.startOnStage,
      choose: shell.focusComputer,
      focus: shell.computerFocus,
    }),
    [
      shell.workbenchRail,
      compactComputers,
      shell.inboxCount,
      atInbox,
      openInbox,
      openGlobalBoard,
      shell.startOnStage,
      shell.focusComputer,
      shell.computerFocus,
    ],
  )
  const sidebarLinks = useMemo(
    () => shellSidebarLinks(shell, lens),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Memoize on exact fields read by shellSidebarLinks.
    [
      hasAgents,
      lens,
      shell.remoteStageActive,
      route.entry,
      route.myAgent,
      route.topics,
      route.schedules,
      route.roomId,
      board,
      shell.marketplace,
      shell.canBrowseMarketplace,
      catalog?.features?.automations,
    ],
  )
  const shared = sharedKey(shell.desktopComputers?.computers)
  const sidebarAgents = useMemo(
    () =>
      hasAgents
        ? {
            primary: <ShellNewAgent shell={shell} compact size="sm" className="sidebar-compact-action is-primary" aboveList />,
            list: <AgentsSpaceList shell={shell} />,
          }
        : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only re-create agent sidebar slots while Agents space is active, or when what computers share changes.
    [hasAgents, lens === 'agents' ? shell : null, shared, projectIdentity],
  )
  const sidebarKeepAwake = lifecycle.view?.keepAwake.active ? keepAwakeLine(lifecycle.view.keepAwake) : undefined
  const sidebarFoot = {
    apps: sidebarApps,
    quota: sidebarQuota,
    update: sidebarUpdate,
    onSettings: hasSettings ? sidebarSettings : undefined,
    hostProblem,
    connection: shell.connectionShown,
    ...(sidebarKeepAwake ? { keepAwake: sidebarKeepAwake } : {}),
  }
  const hasConnectionStrip =
    !phone && (shell.frameEntry === 'sessions' || (!drawerMode && (route.entry === 'agents' || shell.marketplace))) && !shell.layer
  const agentsActive = route.entry === 'agents' && !shell.marketplace
  // Retain a visited desktop overview, room or schedule only on the way back to Code.
  const retainAgents = !phone && shell.space === 'code' && !shell.marketplace && !settings
  // Where another computer's workbench or the unified SSH terminal dock stands: beside the sidebar or rail, between the title row and the status bar.
  const stageDocked =
    !layer
    && !phone
    && (sidebarColumn || viewport === 'tablet')
    && (route.entry === 'sessions' || route.entry === 'agents')
    && !board
    && !shell.marketplace
    && !settings
  const [cloudHandoffOpen, setCloudHandoffOpen] = useState(false)
  const closeCloudHandoff = useCallback(() => {
    setCloudHandoffOpen(false)
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-cloud-handoff]')?.focus())
  }, [])
  const offStage = !shell.onStage
  const [localDockTabs, setLocalDockTabs] = useState<ReadonlyArray<{ id: string; label: string; busy: boolean }>>([])
  const [activateLocalTab, setActivateLocalTab] = useState<{ key: string; nonce: number } | undefined>()
  const [closeLocalTab, setCloseLocalTab] = useState<{ key: string; nonce: number } | undefined>()
  const handleLocalTabsChange = useCallback((tabs: ReadonlyArray<{ id: string; label: string; busy: boolean }>) => {
    setLocalDockTabs(previous =>
      previous.length === tabs.length
      && previous.every((item, idx) => item.id === tabs[idx]?.id && item.label === tabs[idx]?.label && item.busy === tabs[idx]?.busy)
        ? previous
        : tabs,
    )
  }, [])
  const selectLocalTabFromSsh = useCallback(
    (tabKey: string) => {
      shell.openTerminal()
      setActivateLocalTab(previous => ({ key: tabKey, nonce: (previous?.nonce ?? 0) + 1 }))
    },
    [shell],
  )
  const closeLocalTabFromSsh = useCallback(
    (tabKey: string, busy: boolean) => {
      if (busy) shell.openTerminal()
      setCloseLocalTab(previous => ({ key: tabKey, nonce: (previous?.nonce ?? 0) + 1 }))
    },
    [shell],
  )
  const openLocalTerminalFromSsh = useCallback(() => {
    shell.openTerminal()
  }, [shell])
  const canComposeToLocalSession =
    !offStage
    && shell.terminalTarget?.sessionId !== undefined
    && !settings
    && gate.kind === 'open'
    && !submission.pending
    && !submission.sending
    && !shell.sessionBlock
  const composeFromSsh = useStableCallback((text: string) => {
    submission.setDraft(previous => (previous.trim() ? `${previous}\n\n${text}` : text))
    if (shell.pageMode) shell.setInfoPage(false)
    shell.composerRef.current?.focus()
  })
  const openServiceFromSsh = useStableCallback(shell.openInBrowser)
  const localDockBridge = useMemo(
    () => ({
      onLocalStage: !offStage && !shell.terminalInPanel && !stagePage,
      localDockOpen: !offStage && shell.terminalOpen && !shell.terminalInPanel && !stagePage,
      tabs: localDockTabs,
      onSelectLocalTab: selectLocalTabFromSsh,
      onCloseLocalTab: closeLocalTabFromSsh,
      onOpenLocalTerminal: shell.canTerminal ? openLocalTerminalFromSsh : undefined,
      onCompose: canComposeToLocalSession ? composeFromSsh : undefined,
      onOpenService:
        !offStage && shell.terminalTarget?.sessionId !== undefined && shell.canBrowser && shell.browserShell
          ? openServiceFromSsh
          : undefined,
      dockHeight: shell.liveDockHeight,
      dockLimit: shell.dockLimit,
      onDragStart: shell.startDockDrag,
      onResizeHeight: shell.resizeTerminal,
      onResetHeight: shell.resetTerminal,
    }),
    [
      canComposeToLocalSession,
      closeLocalTabFromSsh,
      composeFromSsh,
      localDockTabs,
      offStage,
      openLocalTerminalFromSsh,
      openServiceFromSsh,
      selectLocalTabFromSsh,
      shell.browserShell,
      shell.canBrowser,
      shell.canTerminal,
      shell.dockLimit,
      shell.liveDockHeight,
      shell.resetTerminal,
      shell.resizeTerminal,
      shell.startDockDrag,
      shell.terminalInPanel,
      shell.terminalOpen,
      shell.terminalTarget?.sessionId,
      stagePage,
    ],
  )
  const sshDockRight =
    shell.stageGutter + (!offStage && columnOpen && placement?.kind === 'column' && !stagePage ? Math.round(shell.liveInspectorWidth) : 0)
  const sshAnchor = useMemo(
    () => (stageDocked && baseStageAnchor ? { ...baseStageAnchor, right: sshDockRight } : null),
    [stageDocked, baseStageAnchor, sshDockRight],
  )
  // SSH tools are the window's: one set, kept by this Mac's shell, unified with the bottom terminal dock.
  const ssh = useSshPanels(layer ? undefined : shell.desktopComputers, sshAnchor, layer ? undefined : localDockBridge)
  const sshDockBottom = ssh.dockReservedBottom
  const sshDocks = ssh.docks
  useLayoutEffect(() => {
    if (!stageDocked || !sshDocks) {
      setBaseStageAnchor(previous => (previous === null ? previous : null))
      return undefined
    }
    let frame = 0
    const read = () => {
      const aside = navigation.current
      const strip = appShell.current?.querySelector<HTMLElement>(':scope > .workbench-connection')
      const left =
        sidebarColumn && !sidebarCollapsed
          ? Math.round(aside ? aside.getBoundingClientRect().right : sidebarWidth)
          : viewport === 'tablet'
            ? TABLET_RAIL
            : shell.railWidth
      const bottom = shell.stageGutter + (hasConnectionStrip ? Math.round(strip ? strip.offsetHeight : 26) : 0)
      const next = { left, bottom }
      setBaseStageAnchor(previous => (previous?.left === next.left && previous?.bottom === next.bottom ? previous : next))
    }
    const scheduleRead = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        read()
      })
    }
    read()
    const observer = new ResizeObserver(scheduleRead)
    if (navigation.current) observer.observe(navigation.current)
    if (appShell.current) observer.observe(appShell.current)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [
    stageDocked,
    sshDocks,
    sidebarColumn,
    sidebarCollapsed,
    sidebarWidth,
    viewport,
    shell.railWidth,
    hasConnectionStrip,
    shell.stageGutter,
    navigation,
    appShell,
  ])
  // The frame's lead (window lights, 对话 | 看板, the sidebar's toggle) stays this Mac's when the sidebar is shut: the
  // workbench of another computer starts its own title row after it.
  const [frameLead, setFrameLead] = useState(0)
  useLayoutEffect(() => {
    const lead = offStage && !layer ? appShell.current?.querySelector<HTMLElement>(':scope > .titlebar > .titlebar-lead') : null
    if (!lead) {
      setFrameLead(0)
      return undefined
    }
    const read = () => setFrameLead(Math.round(lead.getBoundingClientRect().right))
    read()
    const observer = new ResizeObserver(read)
    // Its padding alone changes as the window's lights come and go.
    observer.observe(lead, { box: 'border-box' })
    return () => observer.disconnect()
  }, [offStage, layer, appShell, shell.viewport])
  const openComputerSettings = useCallback(
    (hostId?: string) => {
      openSettings('computers', hostId ? { manageComputer: hostId } : undefined)
    },
    [openSettings],
  )
  useLayoutEffect(() => {
    if (!pendingStartId || settings || document.activeElement !== document.body) return
    if (phone) {
      main.current?.querySelector<HTMLElement>('.topbar-back')?.focus({ preventScroll: true })
      return
    }
    const region = main.current
    if (!region) return
    // After the start input unmounts, the workspace region takes focus without a ring.
    if (!region.hasAttribute('tabindex')) region.tabIndex = -1
    region.dataset.layoutFocus = ''
    region.focus({ preventScroll: true })
  }, [main, pendingStartId, phone, settings])
  useLayoutEffect(() => {
    if (shell.mentionReturnLabel && document.activeElement === document.body)
      main.current?.querySelector<HTMLElement>('[data-mention-return]')?.focus({ preventScroll: true })
  }, [main, shell.mentionReturnLabel])
  useLayoutEffect(() => {
    if (shell.projectReturnLabel && document.activeElement === document.body)
      main.current?.querySelector<HTMLElement>('[data-project-return]')?.focus({ preventScroll: true })
  }, [main, shell.projectReturnLabel])
  // The right panel's strip starts where the session's head ends, so the head's foot runs on as one line.
  useLayoutEffect(() => {
    const frame = appShell.current
    const head = main.current?.querySelector<HTMLElement>(':scope > .workspace-view > .topbar')
    if (!frame || !head || phone) return undefined
    let lastHeight = -1
    const write = (height: number) => {
      const next = Math.round(height)
      if (next === lastHeight) return
      lastHeight = next
      frame.style.setProperty('--session-head', `${next}px`)
    }
    write(head.offsetHeight)
    const observer = new ResizeObserver(([entry]) => {
      write(entry.borderBoxSize?.[0]?.blockSize ?? head.offsetHeight)
    })
    observer.observe(head, { box: 'border-box' })
    return () => {
      observer.disconnect()
      frame.style.removeProperty('--session-head')
    }
  }, [appShell, main, phone])
  // The right panel's strip shares the window's top row with the title row's end, and keeps that end's width clear.
  useLayoutEffect(() => {
    const frame = appShell.current
    const views = frame?.querySelector<HTMLElement>(':scope > .titlebar > .titlebar-views')
    if (!frame || !views || phone) return undefined
    let lastWidth = -1
    const measured = (width: number) => {
      const next = Math.round(width)
      if (next === lastWidth) return
      lastWidth = next
      frame.style.setProperty('--window-controls', `${next}px`)
    }
    // At once, then as it changes: an observer first answers after a layout, which would place the strip twice.
    measured(views.offsetWidth)
    const observer = new ResizeObserver(([entry]) => measured(entry.borderBoxSize?.[0]?.inlineSize ?? views.offsetWidth))
    observer.observe(views, { box: 'border-box' })
    return () => {
      observer.disconnect()
      frame.style.removeProperty('--window-controls')
    }
    // This Mac's row draws these anew each time its workbench comes back on stage.
  }, [appShell, phone, board, offStage])
  // A phone's start screen is pushed over its session list: back goes to the list, not to a session kept under it.
  const toPhoneList = () => {
    setRoute({ entry: 'sessions' })
    // The session was parked when the start screen covered it; letting go of it here keeps the new session's draft.
    if (selectedId !== null) harness.select(null)
  }
  useBackLayer(phone && (startRoute || shell.marketplaceOverHome), route.inbox ? shell.leaveInbox : toPhoneList)
  useBackLayer(shell.marketplace, shell.dismissMarketplace, shell.marketplacePath)
  useBackLayer(!phone && shell.marketplace && !!settings, closeSettings)
  // False whenever 看板 is in front: the conversation under it is kept, not seen.
  const visibleConversation = conversationInFront({
    entry: route.entry,
    selectedId,
    start: startRoute,
    board,
    settings: shell.underSettings,
    panelPage: pageMode && infoPage,
    phoneReview: phoneReview.present,
  })
  const level = backdropLevel(shell.preferences, phone)
  const backdropEnabled = level !== 'off' && shell.space === 'code' && !shell.underSettings && !shell.marketplace
  const homeBackdrop = backdropEnabled && start && !workspace && !route.inbox
  const referenceDrag = useReferenceDrag(
    !phone,
    !phone
      && !board
      && route.entry === 'sessions'
      && (start
        ? !!shell.draftReferenceTarget
        : !pendingStart && shell.current?.canReferenceConversation === true && shell.current.summary.id === selectedId),
  )
  // Both surfaces can stay mounted. Never redirect a drop if its editor changed during the drag.
  const conversationDrop = useRef<AttachmentReceiver | null>(null)
  const homeDrop = useRef<AttachmentReceiver | null>(null)
  const agentsDrop = useRef<AttachmentReceiver | null>(null)
  const dropTarget = agentsActive ? agentsDrop : start ? homeDrop : conversationDrop
  // null means the drag entered a locked editor. It stays blocked even if saving finishes before drop.
  const [fileDrag, setFileDrag] = useState<{ key: string; queued: boolean } | null>()
  const receiver = () => {
    const target = dropTarget.current
    return target && (fileDrag === undefined || fileDrag?.key === target.controller.trayKey) ? target : undefined
  }
  const pageKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      if (shell.inspectedSubagentId) shell.stepBackSubagent()
      else closeInfoPage()
    }
  }
  const columnKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Esc inside the panel shuts it, after what is inside had its turn; it never reaches a run or a request.
    // Fields, menus, dialogs and editors keep their own Esc.
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    if (
      event.target instanceof Element
      && event.target.closest(
        'dialog, [popover], [role="menu"], [role="listbox"], [role="dialog"], input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      )
    )
      return
    event.preventDefault()
    overlayDismissed()
    if (shell.inspectedSubagentId) shell.stepBackSubagent()
    else if (shell.homeInspector) shell.togglePanel()
    else shell.closePanel()
  }
  const dropEvents = {
    onDragEnter(event: DragEvent) {
      if (referenceDrag.enter(event)) return
      if (event.dataTransfer.types.includes('Files')) {
        event.preventDefault()
        const target = receiver()
        if (fileDrag === undefined) setFileDrag(target ? { key: target.controller.trayKey, queued: target.queued } : null)
      }
    },
    onDragOver(event: DragEvent) {
      if (referenceDrag.enter(event)) return
      if (event.dataTransfer.types.includes('Files')) {
        event.preventDefault()
        event.dataTransfer.dropEffect = receiver() ? 'copy' : 'none'
      }
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        referenceDrag.leave()
        setFileDrag(undefined)
      }
    },
    onDropCapture(event: DragEvent) {
      if (referenceDrag.drop(event)) return
      setFileDrag(undefined)
      dropAttachments(event, receiver()?.controller)
    },
  }
  const dropMask = referenceDrag.over ? (
    <div className="attachment-drop-mask reference-drop-mask" role="status">
      <div>
        <strong>{referenceDrag.over === 'project' ? DROP_COPY.project : DROP_COPY.title}</strong>
        <span>{referenceDrag.over === 'project' ? DROP_COPY.review : DROP_COPY.scope}</span>
      </div>
    </div>
  ) : fileDrag ? (
    <div className="attachment-drop-mask" role="status">
      {fileDrag.queued ? SHELL_COPY.dropQueuedAttachments : SHELL_COPY.dropAttachments}
    </div>
  ) : null
  // How going to another computer is going: over the list's foot, or the stage's corner while the list is out of view.
  const sidebarInView = drawerMode ? drawer.open : sidebarColumn && !sidebarCollapsed && !shell.boardWindow
  const computerFeedback = shell.feedbackText ? (
    <ComputerFeedback
      text={shell.feedbackText}
      failed={shell.feedbackFailed}
      retry={shell.retryComputer}
      close={shell.clearComputerError}
      {...(shell.feedbackPending ? { cancel: shell.clearComputerError } : {})}
      {...(shell.feedbackNeedsWindow && shell.feedbackHostId ? { openWindow: () => shell.openComputerWindow(shell.feedbackHostId!) } : {})}
    />
  ) : null
  const workbench = (
    <FileOpenContext.Provider value={catalog?.features?.filePreview ? openFile : undefined}>
      <DetachedPlace.Provider value={catalog?.features?.terminal === true && !phone ? DETACHED : undefined}>
        <LayerHistory value={phone || shell.marketplace ? openLayer : null}>
          <LiveScope epoch={harness.resyncs}>
            <div
              ref={appShell}
              className={`app-shell viewport-${viewport}${shell.workbenchRail ? ' v3-frame' : ''}`}
              data-lights={lights && !shell.layer ? '' : undefined}
              data-preview-space={preview.peek}
              data-preview-leaving={preview.leaving ? '' : undefined}
              data-viewport={viewport}
              data-connection={connection}
              // Beside a rail 看板 is a page of its own, whatever page is kept under it.
              data-entry={boardOnStage ? 'board' : route.entry}
              // 应用 replaces the desktop rail with its own full-width navigation column; kept separate from data-entry so
              // switching other entries never invalidates rail-specific rules.
              data-apps-nav={route.entry === 'apps' && !boardOnStage && !shell.remoteStageActive ? '' : undefined}
              data-settings-open={shell.underSettings ? '' : undefined}
              data-view={board ? 'board' : 'chat'}
              data-board-window={shell.boardWindow ? '' : undefined}
              data-start={start ? '' : undefined}
              data-project={workspace?.id}
              data-inbox={route.inbox && !boardOnStage ? '' : undefined}
              data-connection-strip={hasConnectionStrip ? '' : undefined}
              data-embedded-stage={shell.layer ? '' : undefined}
              data-remote-stage={shell.remoteStageActive ? '' : undefined}
              data-folding={folding ? '' : undefined}
              data-placed={columnPlaced ? '' : undefined}
              data-sidebar={sidebarColumn || layer ? (sidebarCollapsed ? 'collapsed' : 'open') : undefined}
              data-inspector={columnOpen && !stagePage ? (placement?.kind === 'sheet' ? 'sheet' : 'open') : undefined}
              data-inspector-leaving={shell.inspectorLeaving && !stagePage ? '' : undefined}
              data-home-inspector={shell.homeInspectorOpen && !stagePage ? '' : undefined}
              data-terminal-dock={(shell.terminalOpen && !stagePage) || (!offStage && sshDockBottom > 0) ? '' : undefined}
              style={{
                '--sidebar-width': sidebarColumn && !sidebarCollapsed ? `${shell.liveSidebarWidth}px` : `${shell.railWidth}px`,
                '--sidebar-open-width': `${shell.liveSidebarWidth}px`,
                '--inspector-width': columnOpen && placement?.kind === 'column' && !stagePage ? `${shell.liveInspectorWidth}px` : '0px',
                '--inspector-open-width': `${shell.liveInspectorWidth}px`,
                '--dock-height':
                  sshDockBottom > 0 ? `${sshDockBottom}px` : shell.terminalOpen && !stagePage ? `${shell.liveDockHeight}px` : '0px',
                '--workbench-pane-count': Number(panes.terminal) + Number(panes.right),
              }}>
              {!phone && <TitleBar shell={shell} draftSummary={draftSummary} onOpenCloudHandoff={() => setCloudHandoffOpen(true)} />}
              {viewport === 'tablet' && !shell.layer && <TabletRail shell={shell} />}
              {!shell.layer && (
                <Scrim
                  open={drawerMode && drawer.open}
                  label={SHELL_COPY.closeSessions}
                  className="drawer-backdrop"
                  onDismiss={() => {
                    drawer.setOpen(false)
                  }}
                />
              )}
              {phone ? (
                <section
                  id="session-navigation"
                  className="phone-list"
                  aria-label={SHELL_COPY.sessions}
                  data-covered={(phoneSession && !popping && !start) || (phoneReview.present && !phoneReview.leaving) ? '' : undefined}
                  inert={
                    (phoneSession && !popping && !start)
                    || (phoneReview.present && !phoneReview.leaving)
                    || route.entry !== 'sessions'
                    || start
                    || board
                    || undefined
                  }>
                  <div className="phone-view-switch">
                    <ViewSwitch value={shell.preferences.workView} waiting={boardWaits} onView={shell.showView} />
                  </div>
                  <PhoneSessionList
                    inbox={{ count: shell.inboxCount, hasItems: shell.needsYou.length > 0, label: WORK_NAV.inbox, open: openInbox }}
                    host={<PhoneComputer shell={shell} />}
                    notifications={<NotificationCenter shell={shell} size="lg" />}
                    space={entries.includes('agents') ? 'code' : undefined}
                    snapshot={listed}
                    searchResults={searchResults}
                    archiveBatch={archiveBatch}
                    archiveUndo={archiveUndo}
                    connection={shell.connectionShown}
                    selectedId={selectedId}
                    isUnread={unread}
                    cancelling={stopping}
                    search={search}
                    onSearch={setSearch}
                    searchRef={searchRef}
                    searching={phoneSearching}
                    onSearching={setPhoneSearching}
                    filter={filter}
                    onFilter={setFilter}
                    onSelect={choose}
                    onNew={startNew}
                    onMarketplace={shell.canBrowseMarketplace ? shell.openMarketplace : undefined}
                    onNewIn={startIn}
                    onEditProject={openProjectEditor}
                    onBrowseProjects={shell.browseCodeProjects}
                    onRefresh={resync}
                    sessionMenu={sessionMenu}
                    banners={selectedId === null && !startRoute ? <ConnectionBanners shell={shell} /> : undefined}
                    reviews={phoneReview.reviews}
                    onReview={phoneReview.open}
                  />
                </section>
              ) : !shell.layer ? (
                <aside
                  ref={navigation}
                  onPointerEnter={preview.cancel}
                  onPointerLeave={preview.leave}
                  onBlur={e => {
                    if (preview.peek && !e.currentTarget.contains(e.relatedTarget)) preview.leave()
                  }}
                  id="session-navigation"
                  className={`sidebar ${drawer.open ? 'is-open' : ''}`}
                  aria-hidden={
                    (shell.frameEntry !== 'sessions' && (drawerMode || route.entry !== 'agents') && !shell.marketplace)
                    || shell.boardWindow
                    || (drawerMode && !drawer.open)
                    || undefined
                  }
                  inert={
                    (shell.frameEntry !== 'sessions' && (drawerMode || route.entry !== 'agents') && !shell.marketplace)
                    || shell.boardWindow
                    || undefined
                  }
                  aria-label={SHELL_COPY.sessionNavigation}
                  role={drawerMode && drawer.open ? 'dialog' : undefined}
                  aria-modal={drawerMode && drawer.open ? true : undefined}
                  tabIndex={-1}>
                  {shell.workbenchRail && (
                    <WorkRail shell={shell} agents={hasAgents} preview={preview}>
                      <SidebarFoot {...sidebarFoot} rail />
                    </WorkRail>
                  )}
                  <Sidebar
                    {...sidebarFoot}
                    workbenchRail={shell.workbenchRail}
                    projectTree
                    projectOrder={shell.projectOrder}
                    onReorderProjects={shell.reorderProjects}
                    links={sidebarLinks}
                    work={workLinks}
                    computerAtFoot={sidebarComputerAtFoot}
                    snapshot={listed}
                    archiveBatch={archiveBatch}
                    archiveUndo={archiveUndo}
                    selectedId={
                      stagePage || offStage || route.start || route.projectId || route.inbox || route.entry !== 'sessions'
                        ? null
                        : selectedId
                    }
                    isUnread={unread}
                    cancelling={stopping}
                    onSearch={openSearch}
                    onNewWithoutProject={startWithoutProject}
                    filter={filter}
                    onFilter={setFilter}
                    onSelect={sidebarSelect}
                    onNew={shell.startOnStage}
                    onNewHere={shell.startHere}
                    onNewIn={startIn}
                    onCreateProject={createProjectAndStart}
                    spaces={sidebarSpaces}
                    agents={sidebarAgents}
                    onEditProject={openProjectEditor}
                    onBrowseProjects={shell.browseCodeProjects}
                    drawer={drawerMode}
                    onClose={sidebarClose}
                    onRefresh={sidebarRefresh}
                    sessionMenu={shell.rowMenu}
                    onRenameSession={shell.renameTask}
                    clearing={shell.selectedClearing}
                    computerChip={sidebarComputerChip}
                    sshTools={sidebarInView ? ssh.minimized : undefined}
                    computerFeedback={sidebarInView ? computerFeedback : undefined}
                    computersView={shell.desktopComputers}
                    activeHostId={shell.activeHostId}
                    activeRemoteSession={shell.activeRemoteSession}
                    onSwitchComputer={sidebarSwitchComputer}
                    onOpenRemoteSession={sidebarOpenRemote}
                    onStartOnComputer={sidebarStartOn}
                    onManageComputers={hasSettings ? openComputerSettings : undefined}
                    onAddComputer={
                      hasSettings && shellComputers()?.add ? () => openSettings('computers', { addComputer: true }) : undefined
                    }
                  />
                </aside>
              ) : null}
              {sidebarColumn && !shell.layer && !shell.inboxRail && (
                <ResizeHandle
                  className="sidebar-resize"
                  label={SHELL_COPY.sidebarWidth}
                  value={sidebarCollapsed ? 0 : sidebarWidth}
                  min={SIDEBAR_MIN}
                  max={sidebarLimit}
                  collapsed={sidebarCollapsed}
                  onDragStart={shell.startSidebarDrag}
                  onResize={resizeSidebar}
                  onReset={shell.resetSidebar}
                  onToggle={() => {
                    setSidebarShut(!sidebarCollapsed)
                  }}
                />
              )}
              <OnStage away={offStage}>
                <LiveScope epoch={conversationEpoch}>
                  {(!phone || phoneSession) && (
                    <main
                      ref={main}
                      inert={route.entry !== 'sessions' || start || board || undefined}
                      {...dropEvents}
                      className={`workspace ${selectedId === null && !pendingStart ? 'is-new' : 'has-task'}`}
                      data-backdrop-hidden={visibleConversation || (pendingStart && !settings) ? undefined : ''}
                      data-pending-start={pendingStartId}
                      data-info-page={pageMode && infoPage ? '' : undefined}
                      data-pushed={phone && pushed ? '' : undefined}
                      data-leaving={phone && popping ? '' : undefined}>
                      {!start && dropMask}
                      {/* Under the panel's page the conversation cannot be reached until the page is closed. */}
                      <div className="workspace-view" inert={(pageMode && infoPage) || undefined}>
                        <ConversationHeader shell={shell} starting={pendingStart || null} onStartBack={toPhoneList} />
                        {shell.mentionReturnLabel && (
                          <div className="item-conversation-back">
                            <Button
                              size="xs"
                              variant="ghost"
                              icon={ChevronLeftGlyph}
                              data-mention-return=""
                              onClick={shell.returnToMention}>
                              {shell.mentionReturnLabel}
                            </Button>
                          </div>
                        )}
                        {shell.projectReturnLabel && !phone && (
                          <div className="item-conversation-back">
                            <Button
                              size="xs"
                              variant="ghost"
                              icon={ChevronLeftGlyph}
                              data-project-return=""
                              onClick={shell.returnToProjectWork}>
                              <span>{shell.projectReturnLabel}</span>
                            </Button>
                          </div>
                        )}
                        {shell.itemReturn && !phone && (
                          <div className="item-conversation-back">
                            <Button size="xs" variant="ghost" icon={ChevronLeftGlyph} onClick={shell.returnToWorkItem}>
                              {SHELL_COPY.backToItem}
                            </Button>
                          </div>
                        )}
                        {/* The conversation's paper: on phones it rises under the header on the ground. */}
                        <AttachmentDropTarget.Provider value={conversationDrop}>
                          <ConversationView
                            shell={shell}
                            visible={visibleConversation}
                            starting={pendingStart || null}
                            backdrop={backdropEnabled ? level : 'off'}
                            backdropKind={shell.preferences.backdropStyle}
                          />
                        </AttachmentDropTarget.Provider>
                      </div>
                      {page.present && (summary || filesVisible) && (
                        <section
                          ref={infoPageRef}
                          className="info-page"
                          data-leaving={page.leaving ? '' : undefined}
                          aria-label={SHELL_COPY.sidePanel}
                          onKeyDown={pageKeyDown}>
                          {!shell.inspectedSubagentId && (
                            <header className="info-page-head">
                              {shell.itemReturn ? (
                                <Button ref={infoBack} size="sm" variant="ghost" icon={ChevronLeftGlyph} onClick={shell.returnToWorkItem}>
                                  {SHELL_COPY.backToItem}
                                </Button>
                              ) : phone ? (
                                <IconButton
                                  ref={infoBack}
                                  size="lg"
                                  label={SHELL_COPY.back}
                                  icon={ChevronLeftGlyph}
                                  onClick={closeInfoPage}
                                />
                              ) : (
                                <Button ref={infoBack} variant="ghost" icon={ChevronLeftGlyph} onClick={closeInfoPage}>
                                  {SHELL_COPY.backToChat}
                                </Button>
                              )}
                              <div className="info-page-title">
                                <h2>
                                  {fileTabs.active?.target.view === 'changes'
                                    ? SHELL_COPY.codeReview
                                    : fileTabs.active
                                      ? SHELL_COPY.filePreview
                                      : (shell.panelChoiceList.find(tab => tab.key === shell.panelSelected)?.label ?? SHELL_COPY.panel)}
                                </h2>
                                <span>{summary?.title || workspaceForFiles?.name || SHELL_COPY.projectFiles}</span>
                              </div>
                            </header>
                          )}
                          <div className="info-page-body">
                            <RightPanel shell={shell} changes={pageMode ? changes : null} />
                          </div>
                        </section>
                      )}
                    </main>
                  )}
                  {placement !== null && placement.kind !== 'page' && (
                    <aside
                      className="inspector-column"
                      aria-label={SHELL_COPY.sidePanel}
                      // A floating panel that closes keeps its place while it fades out.
                      data-leaving={column.leaving && placement.kind === 'sheet' && !shell.marketplace ? '' : undefined}
                      inert={!columnOpen || route.entry !== 'sessions' || board || (start && !shell.homeInspectorOpen) || undefined}
                      onKeyDown={columnKeyDown}>
                      {column.present && (
                        <div
                          className="inspector-column-inner"
                          data-profile={
                            shell.profileColumn || Boolean(shell.profileRetained && !shell.workspacePanelOpen) ? '' : undefined
                          }>
                          {shell.homeInspector ? <DraftFilePanel shell={shell} inline /> : <RightPanel shell={shell} changes={changes} />}
                        </div>
                      )}
                    </aside>
                  )}
                  {placement !== null && placement.kind !== 'page' && columnOpen && (sidebarColumn || shell.layer) && (
                    <ResizeHandle
                      key={shell.profileColumn ? 'profile' : 'inspector'}
                      className="inspector-resize"
                      label={SHELL_COPY.panelWidth}
                      {...shell.inspectorResize}
                      onReset={resetInspector}
                    />
                  )}
                  {changes?.target
                    && createPortal(
                      <div className="changes-place" onKeyDown={pageMode ? pageKeyDown : columnKeyDown} {...(pageMode ? dropEvents : {})}>
                        <SessionChanges shell={shell} stagingWrites={stagingWrites} viewport={changes.viewport} />
                      </div>,
                      changes.target,
                      shell.contextKey,
                    )}
                </LiveScope>
                <TerminalDock
                  shell={shell}
                  suppressed={ssh.coversLocalDock}
                  peerTabs={ssh.sshPeerTabsForLocal}
                  sshTargets={ssh.sshTargets}
                  onTabsChange={handleLocalTabsChange}
                  activateTab={activateLocalTab}
                  closeTab={closeLocalTab}
                />
                {workspace && (
                  <section
                    className="workbench-home project-workspace"
                    inert={drawer.open || board || undefined}
                    aria-label={workspace.name}
                    {...dropEvents}>
                    {dropMask}
                    <ProjectWorkspace
                      key={workspace.id + ':' + projectSession.identity}
                      shell={projectShell}
                      workspace={workspace}
                      buffers={projectSession.buffers}
                      onBack={toPhoneList}>
                      <div className="code-home-input">
                        {usesDemoModel(snapshot, choice.harnessId, choice.model?.providerId) && (
                          <p className="workbench-home-demo">
                            <StatusPill tone="warn">{SHELL_COPY.demoModel}</StatusPill>
                          </p>
                        )}
                        <ConnectionBanners shell={shell} />
                        <SetupNotices shell={homeShell} />
                        <div className="workbench-home-composer">
                          <SendingBubble shell={homeShell} />
                          <AttachmentDropTarget.Provider value={homeDrop}>
                            <SessionComposer key={shell.startRevision} shell={shell} home />
                          </AttachmentDropTarget.Provider>
                        </div>
                      </div>
                    </ProjectWorkspace>
                  </section>
                )}
                {route.inbox && start && (
                  <section className="workbench-home work-inbox" inert={drawer.open || board || undefined}>
                    <WorkInbox shell={shell} />
                  </section>
                )}
                {!workspace && !route.inbox && (start || coveredHome) && (
                  <section
                    className={homeBackdrop ? 'workbench-home code-home ui-backdrop-host' : 'workbench-home code-home'}
                    data-moving={moving ? '' : undefined}
                    hidden={coveredHome}
                    inert={coveredHome || drawer.open || board || undefined}
                    aria-label={SHELL_COPY.newSession}
                    {...dropEvents}>
                    {homeBackdrop && (
                      <Backdrop
                        className="workbench-backdrop"
                        kind={shell.preferences.backdropStyle}
                        ambient
                        level={level}
                        paused={coveredHome || route.entry !== 'sessions'}
                        running={connection === 'connected' ? counts.running : 0}
                      />
                    )}
                    {start && dropMask}
                    {phone && (
                      <header className="workbench-phone-heading">
                        <IconButton size="lg" label={SHELL_COPY.backToSessions} icon={ChevronLeftGlyph} onClick={toPhoneList} />
                        <h1>{SHELL_COPY.newSession}</h1>
                        {draftSummary}
                        <NotificationCenter shell={shell} size="lg" />
                        <IconButton size="lg" label={SHELL_COPY.search} icon={SearchGlyph} onClick={openSearch} />
                        {access.scopes.has('view') && <UsageEntry />}
                        <ShellUpdateCheck shell={shell} />
                      </header>
                    )}
                    {/* Going on with another Harness: what was said so far stays in view, over a line that says where it goes next. */}
                    {moving && (
                      <MovingThread>
                        <MoveHistory
                          snapshot={snapshot}
                          fork={{ taskId: moving.taskId, moved: { from: moving.from } }}
                          harnesses={catalog?.harnesses}
                          to={moving.to}
                          pending
                          onCancel={() => {
                            submission.setFork(null)
                            choose(moving.taskId)
                          }}
                          carry={{
                            brief: movingFork?.brief === true,
                            canWrite: access.scopes.has('run'),
                            onRecord: upToMessageId => {
                              if (movingFork) submission.setFork({ ...movingFork, upToMessageId, brief: undefined } as typeof movingFork)
                            },
                            onBrief: messageId => {
                              if (movingFork) submission.setFork({ ...movingFork, upToMessageId: messageId, brief: true })
                            },
                          }}
                        />
                      </MovingThread>
                    )}
                    <StartColumn
                      phone={phone}
                      above={
                        <>
                          {usesDemoModel(snapshot, choice.harnessId, choice.model?.providerId) && (
                            <p className="workbench-home-demo" data-backdrop-clear="">
                              <StatusPill tone="warn">{SHELL_COPY.demoModel}</StatusPill>
                            </p>
                          )}
                          <ConnectionBanners shell={shell} />
                          <div className="code-home-notices">
                            <SetupNotices shell={homeShell} />
                            {listsFoundHarnesses(catalog, snapshot.tasks.length, shell.access) && (
                              <FoundHarnessesCard onRecheck={refresh} />
                            )}
                          </div>
                        </>
                      }
                      under={
                        <>
                          {!phone && startCounts}
                          {!submission.fork && !shell.creator && (
                            <div className="workbench-home-history">
                              <HistoryImportEntry snapshot={snapshot} workspaceId={choice.workspaceId} phone={phone} onOpen={choose} />
                            </div>
                          )}
                        </>
                      }>
                      <div className="workbench-home-composer" data-backdrop-clear="">
                        {/* On a phone the input keeps to the foot, and the count line stands over it. */}
                        {phone && startCounts}
                        <SendingBubble shell={homeShell} />
                        <AttachmentDropTarget.Provider value={homeDrop}>
                          <SessionComposer key={shell.startRevision} shell={shell} home />
                        </AttachmentDropTarget.Provider>
                      </div>
                    </StartColumn>
                  </section>
                )}
                {/* 看板 covers 对话 between the title row and the status bar; 对话 stays mounted, hidden and inert, under it. */}
                {/* A phone's 看板 keeps the switch over it, where the list had it. */}
                {board && phone && (
                  <div className="phone-view-switch board-phone-switch">
                    <ViewSwitch value={shell.preferences.workView} waiting={boardWaits} onView={shell.showView} />
                  </div>
                )}
                {(shell.keepBoard || shell.itemReturn) && <BoardSurface shell={shell} />}
              </OnStage>
              {!layer && !phone && !sidebarInView && (
                <div className="computer-feedback-float">
                  {ssh.minimized}
                  {computerFeedback}
                </div>
              )}
              {hasConnectionStrip && <WorkbenchConnection shell={shell} inert={drawer.open || !!settings} />}
              <OnStage away={offStage}>
                {(agentsActive || retainAgents) && (
                  <AfterFirstVisit active={agentsActive}>
                    <AttachmentDropTarget.Provider value={agentsDrop}>
                      <AgentsPage shell={shell} active={agentsActive} />
                    </AttachmentDropTarget.Provider>
                  </AfterFirstVisit>
                )}
                {route.entry === 'apps' && <AppsPage shell={shell} />}
                {shell.showCreatorDraft && <SessionDraftEntry shell={shell} creator />}
              </OnStage>
              {settings && !layer && (
                <Modal label={SHELL_COPY.settings} variant="page" className="settings-overlay" onClose={closeSettings}>
                  <SettingsPage
                    snapshot={snapshot}
                    access={access}
                    onClose={closeSettings}
                    section={settings.section}
                    targetHostId={settings.targetHostId}
                    initialPluginId={settings.pluginId}
                    addComputer={settings.addComputer}
                    manageComputer={settings.manageComputer}
                    {...(settings.providerId ? { initialProviderId: settings.providerId } : {})}
                    {...(shell.canBrowseMarketplace ? { onMarketplace: shell.openMarketplace } : {})}
                    {...(shell.canAddPlugins ? { onAddPlugin: shell.openAddPlugin } : {})}
                    {...(shell.creatorAvailable ? { onCreatePlugin: shell.openCreator } : {})}
                    {...(shell.creatorBlockedReason ? { creatorBlockedReason: shell.creatorBlockedReason } : {})}
                    {...(settings.agent ? { initialAgent: settings.agent } : {})}
                    onSection={(section, extra) => openSettings(section, extra)}
                    onOpenSession={(id, hostId) => {
                      shell.closeMarketplace()
                      closeSettings()
                      if (hostId && hostId !== shell.localHostId) shell.openRemoteSession(hostId, id)
                      else choose(id)
                    }}
                    onOpenApp={app => {
                      closeSettings()
                      shell.closeMarketplace()
                      shell.returnToLocalStage()
                      setRoute({ entry: 'apps', app })
                    }}
                    onChanged={refresh}
                  />
                </Modal>
              )}
              <OnStage away={offStage}>
                {shell.marketplaceVisited && (
                  <div
                    ref={shell.marketFocus}
                    className="marketplace-workspace"
                    role="main"
                    aria-label={shell.canBrowseMarketplace ? SHELL_COPY.marketplace : SHELL_COPY.addPlugin}
                    hidden={!shell.marketplace}
                    inert={!shell.marketplace || drawer.open}
                    tabIndex={-1}>
                    {shell.marketplaceBackInPage && !shell.marketplacePluginId && (
                      <div className="marketplace-workspace-controls">
                        <IconButton label={SHELL_COPY.back} icon={ChevronLeftGlyph} onClick={shell.dismissMarketplace} />
                      </div>
                    )}
                    <PluginMarketplace
                      key={`${snapshot.instanceId}:${snapshot.device.id}:${canEditPluginPackages(snapshot, access, shell.sshPlugins)}`}
                      open={shell.marketplace}
                      connected={connection === 'connected'}
                      snapshot={snapshot}
                      access={access}
                      showBundled={shell.canBrowseMarketplace}
                      source={shell.marketplaceSource}
                      onSourceChange={next => {
                        shell.setMarketplacePluginId(null)
                        shell.setMarketplaceSource(next)
                      }}
                      managingPluginId={shell.marketplacePluginId}
                      onManagingPluginChange={shell.setMarketplacePluginId}
                      onManage={shell.manageMarketPlugin}
                      onChanged={refresh}
                      onOpenSession={id => {
                        shell.closeMarketplace()
                        choose(id)
                      }}
                      onOpenApp={app => {
                        shell.closeMarketplace()
                        setRoute({ entry: 'apps', app })
                      }}
                      onOpenProvider={providerId => openSettings('providers', { providerId })}
                      onOpenHarness={agentId => openSettings('engines', { agent: { kind: 'agent', id: agentId } })}
                      {...(shell.creatorAvailable ? { onCreatePlugin: shell.openCreator } : {})}
                      creatorBlockedReason={shell.creatorBlockedReason}
                    />
                  </div>
                )}
                {phone && phoneReview.present && phoneReview.target && phoneReview.summary && (
                  <PhoneReview
                    key={phoneReview.summary.id}
                    target={phoneReview.target}
                    summary={phoneReview.summary}
                    snapshot={snapshot}
                    canRun={access.scopes.has('run')}
                    canDeliver={catalog?.features?.gitDelivery === true && access.scopes.has('view') && phoneReview.summary.mode !== 'chat'}
                    offline={connection === 'reconnecting' || connection === 'offline'}
                    leaving={phoneReview.leaving}
                    progress={phoneReview.progress}
                    onProgress={phoneReview.remember}
                    onTarget={phoneReview.setTarget}
                    onClose={phoneReview.close}
                  />
                )}
                {phone && <PhoneTabBar shell={shell} />}
                {hasAgents && (profileVisited || shell.profileShown) && <ProfileLayer shell={shell} />}
                {phone && !workspace && <DraftFilePanel shell={shell} />}
              </OnStage>
              {roomProject && canDiscuss && catalog?.workspaces.some(w => w.id === roomProject) && (
                <AgentRoomCreateDialog
                  key={roomProject}
                  shell={shell}
                  initialWorkspaceId={roomProject}
                  onClose={() => setRoomProject(undefined)}
                  onCreated={id => {
                    setRoomProject(undefined)
                    if (route.projectId === roomProject) shell.leaving.openAgentRoom(id)
                    else shell.openAgentRoom(id)
                  }}
                />
              )}
              <QuickChatPane />
              <Overlays shell={shell} />
              {cloudHandoffOpen && canOfferCloudHandoff(shell) && (
                <CloudHandoffDialog key={cloudHandoffSourceKey(shell)} shell={shell} onClose={closeCloudHandoff} />
              )}
              {ssh.dialogs}
              {/* The window's own, asked for from any computer's workbench: drawn once, by this Mac's shell. */}
              {!layer && <OnboardingLayer shell={shell} />}
              {!layer && <EditLeaveGuard />}
              {!layer && <EditorChooser />}
              {shell.workbenchRail && <StageOutline />}
            </div>
          </LiveScope>
        </LayerHistory>
      </DetachedPlace.Provider>
    </FileOpenContext.Provider>
  )
  const questionSource =
    catalog?.features?.sideQuestions === true
    && shell.space === 'code'
    && route.entry === 'sessions'
    && !startRoute
    && !board
    && access.scopes.has('view')
    && snapshot.device.dataScope === 'all'
    && summary?.id === selectedId
    && codeSession(summary)
    && !summary.origin
    && !summary.pluginCreation
      ? summary.id
      : undefined
  const canAskQuestion = access.scopes.has('run') && summary?.archived !== true
  const canInsertAnswer =
    questionSource !== undefined
    && canAskQuestion
    && gate.kind === 'open'
    && !shell.approvals.length
    && !shell.current?.questions?.some(question => !question.asyncReply)
    && shell.sessionBlock === undefined
    && submission.pending === null
  const sideQuestionAgents = useMemo(() => listedAgents(snapshot), [snapshot.customAgents, snapshot.generalAgent])
  const focusCodeComposer = useCallback(() => shell.composerRef.current?.focus({ preventScroll: true }), [shell.composerRef])
  const body = (
    <FolderOpenContext.Provider value={shell.openFolder}>
      <CodeSideQuestions
        identity={JSON.stringify([snapshot.instanceId, snapshot.device.id, questionSource, canAskQuestion])}
        sessionId={questionSource}
        deviceId={snapshot.device.id}
        privateEpoch={JSON.stringify([
          snapshot.instanceId,
          snapshot.device.id,
          snapshot.device.dataScope,
          access.scopes.has('view'),
          access.scopes.has('run'),
        ])}
        connected={connection === 'connected'}
        canAsk={canAskQuestion}
        agents={sideQuestionAgents}
        sendKey={shell.preferences.sendKey}
        focusCode={focusCodeComposer}
        canContinue={shell.canContinueCodeQuestion}
        onContinue={shell.continueCodeQuestion}
        onInsert={
          canInsertAnswer
            ? text => {
                submission.setDraft(previous => (previous ? `${previous}\n\n${text}` : text))
              }
            : undefined
        }>
        <ReferenceDrag.Provider value={referenceDrag.channel}>
          <ProjectShortcutsProvider
            value={shortcuts}
            current={shell.givenWay?.marketplace || shell.givenWay?.app ? undefined : route.projectId}>
            <ProjectTreeContext.Provider value={tree}>
              <NeedsYouContext.Provider value={needsYou}>
                <ProjectTransferProvider shell={shell}>
                  <WorkHistory shell={shell}>
                    <RunningWorkProvider shell={shell} listed={listed}>
                      <QuickChatProvider shell={shell}>{workbench}</QuickChatProvider>
                    </RunningWorkProvider>
                  </WorkHistory>
                </ProjectTransferProvider>
              </NeedsYouContext.Provider>
            </ProjectTreeContext.Provider>
          </ProjectShortcutsProvider>
        </ReferenceDrag.Provider>
      </CodeSideQuestions>
    </FolderOpenContext.Provider>
  )
  if (layer) return <OnStage away={offStage}>{body}</OnStage>
  return (
    <div
      className="shell-stack"
      data-rail={shell.workbenchRail ? '' : undefined}
      data-lights={lights ? '' : undefined}
      data-connection-strip={hasConnectionStrip ? '' : undefined}
      data-folding={folding ? '' : undefined}
      style={{
        '--stage-left': `${sidebarColumn && !sidebarCollapsed ? shell.liveSidebarWidth : viewport === 'tablet' ? TABLET_RAIL : shell.railWidth}px`,
        '--stage-dock': `${sshDockBottom}px`,
        '--frame-lead': `${frameLead}px`,
      }}>
      {body}
      {stage}
    </div>
  )
}
