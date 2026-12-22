import { DROP_COPY, ReferenceDrag, useReferenceDrag } from '../conversation/referenceDrag.ts'
import { SHELL_COPY } from './copy.ts'
import { DETACHED, DetachedPlace } from '../panel/terminal/fills.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { AttachmentDropTarget, DocumentPreview, dropAttachments, type AttachmentReceiver } from '../composer/AttachmentDrafts.tsx'
import { overlayDismissed } from '../escapeGrace.ts'
import { FileOpenContext, FolderOpenContext } from '../preview/fileContext.ts'

import { SIDEBAR_MIN } from './panelLayout.ts'
import { keepAwakeLine } from '../core/shellLifecycle.ts'
import { openLayer, useBackLayer } from '../hooks/backStack.ts'
import { useRowPrefetch } from '../hooks/useRowPrefetch.ts'
import { FoundHarnessesCard } from '../newSession/NewSession.tsx'
import { HistoryImportEntry } from '../history/HistoryImport.tsx'
import { harnessName as harnessLabel, usesDemoModel, listsFoundHarnesses } from '../composerChoice.ts'
import { MoveHistory, MovingThread } from '../conversation/HarnessMove.tsx'
import { PhoneSessionList } from '../components/PhoneSessionList.tsx'
import { Sidebar } from '../components/Sidebar.tsx'
import { ConversationHeader } from './ConversationHeader.tsx'
import {
  Backdrop,
  Button,
  IconButton,
  LaptopGlyph,
  LiveChanges,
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
import { RIGHT_PANEL_MIN } from './panelLayout.ts'
import { preloadWhenIdle } from '../components/DeferredContent.tsx'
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
import { ShellNewAgent, shellSidebarLinks, shellSpaces } from './SpaceNav.tsx'
import { ConversationView } from './ConversationView.tsx'
import { Overlays } from './Overlays.tsx'
import { OnboardingLayer } from '../onboarding/OnboardingLayer.tsx'
import { canOfferCloudHandoff, CloudHandoffDialog } from '../handoffs/CloudHandoffDialog.tsx'
import { EditLeaveGuard } from '../preview/EditLeaveGuard.tsx'
import { EditorChooser } from '../components/OpenInEditor.tsx'
import { RightPanel, SessionDraftEntry } from './RightPanel.tsx'
import { TerminalDock } from './TerminalDock.tsx'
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
import { backdropLevel } from '../preferences.ts'
import type { AppSnapshot } from '@latch-code/protocol'
import type { useHarness } from '../core/useHarness.ts'
import { canEditPluginPackages } from '../settings/pluginAssets.ts'
import { shellComputers, type ComputersView } from '../core/shell.ts'
import { computerState } from '../core/computers.ts'

const OVERLAY_SELECTOR = 'dialog, [popover]:not(.ui-tooltip), [role="menu"], [role="listbox"], .ssh-tools[data-mode="dialog"]'

function isOverlayNode(node: Node): boolean {
  return node instanceof Element && (node.matches(OVERLAY_SELECTOR) || node.querySelector(OVERLAY_SELECTOR) !== null)
}

type StageInsets = { left: number; top: number; right: number; bottom: number }

function sameInsets(a: StageInsets | null, b: StageInsets | null): boolean {
  return a === b || (a !== null && b !== null && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom)
}

/** Whether an open local dialog, popover or menu intersects the embedded right stage. */
function overlayCoversStage(left: number, bottom: number): boolean {
  const stageBottom = Math.max(0, window.innerHeight - bottom)
  for (const element of document.querySelectorAll<HTMLElement>(
    'dialog[open], [popover]:popover-open:not(.ui-tooltip), [role="menu"], [role="listbox"], .ssh-tools[data-mode="dialog"]:not([hidden])',
  )) {
    // A menu or listbox inside a closed popover or dialog is only finishing an allow-discrete exit fade, not covering the stage.
    const hostPopover = element.closest('[popover]')
    if (hostPopover && !hostPopover.matches(':popover-open')) continue
    const hostDialog = element.closest('dialog')
    if (hostDialog && !hostDialog.hasAttribute('open')) continue
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    if (rect.right > left && rect.left < window.innerWidth && rect.top < stageBottom && rect.bottom > 0) return true
  }
  return false
}

type Harness = ReturnType<typeof useHarness>

/** The signed-in shell. Mounted once per device identity, so per-device state starts fresh. */
export function AppShell({ harness, snapshot }: { harness: Harness; snapshot: AppSnapshot }) {
  const shell = useShellLayout({ harness, snapshot })
  const [baseStageAnchor, setBaseStageAnchor] = useState<{ left: number; right?: number; bottom: number } | null>(null)
  const {
    phoneSession: selectedPhoneSession,
    phoneReview,
    folding,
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
    sidebarDrag,
    infoPage,
    phoneSearching,
    setPhoneSearching,
    popping,
    pushed,
    inspectorDrag,
    sidebarSnapping,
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
    inspectorWidth,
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
    resizeInspector,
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
  // The fork behind an open /btw panel is the panel's: it joins the list once opened as a session.
  const sideForks = useSideQuestionForks()
  useRowPrefetch(navigation, shell.prefetchSession, !phone)
  const listed = useMemo(() => withoutSideForks(snapshot, sideForks, selectedId), [snapshot, sideForks, selectedId])
  const board = shell.board
  // 对话's start screen: the new session's input over the session kept under it. Under 看板 it is not drawn at all, so
  // only one new-session input is ever mounted (看板's 新建 holds it then).
  const startRoute = route.entry === 'sessions' && route.start === true && !board
  const pendingStart = startRoute && catalog?.features?.messageIdentity && submission.startingMessage
  const start = startRoute && !pendingStart
  const draftProject =
    start && !shell.creator && !submission.fork?.moved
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
  const counts = useMemo(() => boardCounts(listed.tasks, listed.items), [listed.tasks, listed.items])
  const agentsPending = shell.space === 'agents' || shell.waits.agents
  const boardPending = shell.preferences.workView === 'board' || counts.attention > 0
  // Warm file previews and only the alternate surfaces warranted by the current space/attention once idle and connected.
  useEffect(() => {
    if (connection !== 'connected') return undefined
    return preloadWhenIdle(
      FilePreview,
      DocumentPreview,
      ...(agentsPending ? [AgentsPage, AgentsSpaceList] : []),
      ...(boardPending ? [BoardSurface] : []),
    )
  }, [connection, agentsPending, boardPending])
  const [profileVisited, setProfileVisited] = useState(false)
  if (shell.profileShown && !profileVisited) setProfileVisited(true)
  const hasSettings = entries.includes('settings')
  const hasAgents = entries.includes('agents')
  const hasApps = entries.includes('apps')
  const sidebarSelect = useStableCallback((id: string) => {
    shell.returnToLocalStage()
    choose(id)
  })
  const sidebarSettings = useStableCallback(() => {
    goEntry('settings')
  })
  const sidebarClose = useStableCallback(() => {
    drawer.setOpen(false)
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
  const sidebarQuota = useMemo(() => (sidebarComputerAtFoot ? <UsageEntry /> : undefined), [sidebarComputerAtFoot])
  const sidebarUpdate = useMemo(
    () => <ShellUpdateCheck shell={shell} />,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ShellUpdateCheck reads stable callbacks plus these displayed fields.
    [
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
  const routeEntryIsApps = route.entry === 'apps'
  const routeStart = route.start
  const sidebarSpaces = useMemo(
    () => shellSpaces(shell),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Memoize on exact fields read by shellSpaces.
    [hasAgents, routeEntryIsApps, routeStart, shell.remoteStageActive, shell.space, shell.goSpace, shell.waits.code, shell.waits.agents],
  )
  const sidebarLinks = useMemo(
    () => shellSidebarLinks(shell),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Memoize on exact fields read by shellSidebarLinks.
    [
      hasAgents,
      shell.space,
      shell.remoteStageActive,
      route.entry,
      route.start,
      route.myAgent,
      route.topics,
      route.schedules,
      route.roomId,
      shell.marketplace,
      shell.canBrowseMarketplace,
      catalog?.features?.automations,
      catalog?.features?.teamPresets,
      hasSettings,
      settings?.section,
      snapshot.customAgents !== undefined,
      snapshot.generalAgent !== undefined,
      shell.preferences?.sidebarNav,
    ],
  )
  const sidebarAgents = useMemo(
    () =>
      hasAgents
        ? {
            primary: <ShellNewAgent shell={shell} compact size="sm" className="sidebar-compact-action is-primary" />,
            list: <AgentsSpaceList shell={shell} />,
          }
        : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only re-create agent sidebar slots while Agents space is active.
    [hasAgents, shell.space === 'agents' ? shell : null],
  )
  const sidebarKeepAwake = lifecycle.view?.keepAwake.active ? keepAwakeLine(lifecycle.view.keepAwake) : undefined
  const hasConnectionStrip =
    !phone && (route.entry === 'sessions' || (!drawerMode && (route.entry === 'agents' || shell.marketplace))) && !shell.embeddedStage
  const agentsActive = route.entry === 'agents' && !shell.marketplace
  const [agentsKeepAlive, setAgentsKeepAlive] = useState(agentsActive)
  useEffect(() => {
    if (agentsActive) setAgentsKeepAlive(true)
    else if (phone || shell.marketplace || settings || shell.space === 'agents') setAgentsKeepAlive(false)
  }, [agentsActive, phone, shell.marketplace, settings, shell.space])
  // Keep desktop AgentsPage mounted when stepping from an AgentsPage view (overview/room/schedules) to Code for
  // instant return, while unmounting cleanly on Agent chats, phones, Settings, or Marketplace without remounting on Code clicks.
  const keepAgents = agentsActive || (!phone && agentsKeepAlive && shell.space === 'code' && !shell.marketplace && !settings)
  const canEmbedStage =
    !shell.embeddedStage
    && sidebarColumn
    && !sidebarCollapsed
    && (route.entry === 'sessions' || route.entry === 'agents')
    && !board
    && !shell.marketplace
    && !settings
  const [stageInsets, setStageInsets] = useState<StageInsets | null>(null)
  const stageInsetsRef = useRef<StageInsets | null>(null)
  const [stageOccluded, setStageOccluded] = useState(false)
  const [cloudHandoffOpen, setCloudHandoffOpen] = useState(false)
  const closeCloudHandoff = useCallback(() => {
    setCloudHandoffOpen(false)
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-cloud-handoff]')?.focus())
  }, [])
  const sshDockRight =
    !shell.remoteStageActive && columnOpen && placement?.kind === 'column' && !shell.marketplace ? Math.round(shell.liveInspectorWidth) : 0
  const sshAnchor = useMemo(
    () => (canEmbedStage && baseStageAnchor ? { ...baseStageAnchor, right: sshDockRight } : null),
    [canEmbedStage, baseStageAnchor, sshDockRight],
  )
  const ssh = useSshPanels(shell.desktopComputers, sshAnchor)
  const sshDockBottom = ssh.dockReservedBottom
  const sentStageInsets = useRef<StageInsets | null | undefined>(undefined)
  const sentStageOccluded = useRef<boolean | undefined>(undefined)
  const sendStageInsets = useCallback((next: StageInsets | null) => {
    if (sentStageInsets.current !== undefined && sameInsets(sentStageInsets.current, next)) return
    sentStageInsets.current = next
    shellComputers()?.setStageInsets?.(next)
  }, [])
  const sendStageOccluded = useCallback((covered: boolean) => {
    if (sentStageOccluded.current === covered) return
    sentStageOccluded.current = covered
    shellComputers()?.setStageOccluded?.(covered)
  }, [])
  const remoteStageActive = shell.remoteStageActive
  useLayoutEffect(() => {
    if (remoteStageActive) {
      setStageInsets(previous => (sameInsets(previous, stageInsetsRef.current) ? previous : stageInsetsRef.current))
    } else {
      setStageInsets(previous => (previous === null ? previous : null))
    }
  }, [remoteStageActive])
  useLayoutEffect(() => {
    const computers = shellComputers()
    if (!computers?.setStageInsets) return undefined
    if (!canEmbedStage) {
      stageInsetsRef.current = null
      setBaseStageAnchor(null)
      setStageInsets(null)
      sendStageInsets(null)
      return undefined
    }
    let frame = 0
    const read = () => {
      const aside = navigation.current
      const strip = appShell.current?.querySelector<HTMLElement>(':scope > .workbench-connection')
      const left = Math.round(aside ? aside.getBoundingClientRect().right : sidebarWidth)
      const baseBottom = hasConnectionStrip ? Math.round(strip ? strip.offsetHeight : 26) : 0
      const nextAnchor = left > 0 ? { left, bottom: baseBottom } : null
      setBaseStageAnchor(previous =>
        previous?.left === nextAnchor?.left && previous?.bottom === nextAnchor?.bottom ? previous : nextAnchor,
      )
      const next = left > 0 ? { left, top: 0, right: 0, bottom: baseBottom + sshDockBottom } : null
      stageInsetsRef.current = next
      // Avoid re-rendering the entire AppShell on every sidebar drag pixel unless an embedded remote stage is active.
      if (remoteStageActive) setStageInsets(previous => (sameInsets(previous, next) ? previous : next))
      sendStageInsets(next)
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
    window.addEventListener('resize', scheduleRead)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', scheduleRead)
    }
  }, [canEmbedStage, remoteStageActive, sidebarWidth, hasConnectionStrip, sshDockBottom, navigation, appShell, sendStageInsets])
  useEffect(() => {
    const computers = shellComputers()
    if (!computers?.setStageOccluded) return undefined
    if (!shell.remoteStageActive) {
      setStageOccluded(false)
      sendStageOccluded(false)
      return undefined
    }
    let frame = 0
    const check = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const covered = overlayCoversStage(stageInsets?.left ?? 0, stageInsets?.bottom ?? 0)
        setStageOccluded(covered)
        sendStageOccluded(covered)
      })
    }
    const onMutation = (records: MutationRecord[]) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          check()
          return
        }
        for (const node of record.addedNodes) {
          if (isOverlayNode(node)) {
            check()
            return
          }
        }
        for (const node of record.removedNodes) {
          if (isOverlayNode(node)) {
            check()
            return
          }
        }
      }
    }
    const onToggle = (event: Event) => {
      if (event.target instanceof Element && event.target.classList.contains('ui-tooltip')) return
      check()
    }
    const observer = new MutationObserver(onMutation)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'data-mode'],
    })
    document.addEventListener('toggle', onToggle, true)
    window.addEventListener('resize', check)
    check()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      document.removeEventListener('toggle', onToggle, true)
      window.removeEventListener('resize', check)
      setStageOccluded(false)
      sendStageOccluded(false)
    }
  }, [shell.remoteStageActive, stageInsets, sendStageOccluded])
  useEffect(
    () => () => {
      sendStageOccluded(false)
      sendStageInsets(null)
    },
    [sendStageOccluded, sendStageInsets],
  )
  const openComputerSettings = useCallback(
    (hostId?: string) => {
      openSettings('computers', hostId ? { manageComputer: hostId } : undefined)
    },
    [openSettings],
  )
  const activeRemoteComputer = shell.remoteStageActive
    ? shell.desktopComputers?.computers.find(computer => computer.hostId === shell.activeHostId)
    : undefined
  useLayoutEffect(() => {
    if (!pendingStartId || settings || document.activeElement !== document.body) return
    if (phone) {
      main.current?.querySelector<HTMLElement>('.topbar-back')?.focus({ preventScroll: true })
      return
    }
    const workspace = main.current
    if (!workspace) return
    // The workspace is a region, not a control: it takes focus when the start input unmounts without drawing a ring.
    if (!workspace.hasAttribute('tabindex')) workspace.tabIndex = -1
    workspace.dataset.layoutFocus = ''
    workspace.focus({ preventScroll: true })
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
    const observer = new ResizeObserver(([entry]) => {
      const height = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? head.offsetHeight)
      frame.style.setProperty('--session-head', `${height}px`)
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
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.borderBoxSize?.[0]?.inlineSize ?? views.offsetWidth)
      frame.style.setProperty('--window-controls', `${width}px`)
    })
    observer.observe(views, { box: 'border-box' })
    return () => {
      observer.disconnect()
      frame.style.removeProperty('--window-controls')
    }
  }, [appShell, phone, board])
  // A phone's start screen is pushed over its session list: back goes to the list, not to a session kept under it.
  const toPhoneList = () => {
    setRoute({ entry: 'sessions' })
    // The session was parked when the start screen covered it; letting go of it here keeps the new session's draft.
    if (selectedId !== null) harness.select(null)
  }
  useBackLayer(phone && (startRoute || shell.marketplaceOverHome), toPhoneList)
  useBackLayer(shell.marketplace, shell.dismissMarketplace, shell.marketplacePath)
  useBackLayer(!phone && shell.marketplace && !!settings, closeSettings)
  // False whenever 看板 is in front: the conversation under it is kept, not seen.
  const visibleConversation = conversationInFront({
    entry: route.entry,
    selectedId,
    start: startRoute,
    board,
    settings: !!settings,
    panelPage: !!(pageMode && infoPage),
    phoneReview: phoneReview.present,
  })
  const level = backdropLevel(shell.preferences, phone)
  const backdropEnabled = level !== 'off' && shell.space === 'code' && !settings && !shell.marketplace
  const homeBackdrop = backdropEnabled && start
  const referenceDrag = useReferenceDrag(
    !phone
      && !board
      && route.entry === 'sessions'
      && (start
        ? !!shell.draftReferenceTarget
        : !pendingStart && shell.current?.canReferenceConversation === true && shell.current.summary.id === selectedId),
    start,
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
        <strong>{DROP_COPY.title}</strong>
        <span>{DROP_COPY.scope}</span>
      </div>
    </div>
  ) : fileDrag ? (
    <div className="attachment-drop-mask" role="status">
      {fileDrag.queued ? SHELL_COPY.dropQueuedAttachments : SHELL_COPY.dropAttachments}
    </div>
  ) : null
  const workbench = (
    <FileOpenContext.Provider value={catalog?.features?.filePreview ? openFile : undefined}>
      <DetachedPlace.Provider value={catalog?.features?.terminal === true && !phone ? DETACHED : undefined}>
        <LayerHistory value={phone || shell.marketplace ? openLayer : null}>
          <LiveChanges value={harness.resyncs}>
            <div
              ref={appShell}
              className={`app-shell viewport-${viewport}`}
              data-viewport={viewport}
              data-connection={connection}
              data-entry={route.entry}
              data-view={board ? 'board' : 'chat'}
              data-start={start ? '' : undefined}
              data-connection-strip={hasConnectionStrip ? '' : undefined}
              data-embedded-stage={shell.embeddedStage ? '' : undefined}
              data-remote-stage={shell.remoteStageActive ? '' : undefined}
              data-folding={folding ? '' : undefined}
              data-sidebar={sidebarColumn ? (sidebarCollapsed ? 'collapsed' : 'open') : undefined}
              data-inspector={columnOpen && !shell.marketplace ? (placement?.kind === 'sheet' ? 'sheet' : 'open') : undefined}
              data-home-inspector={shell.homeInspectorOpen && !shell.marketplace ? '' : undefined}
              data-terminal-dock={
                (shell.terminalOpen && !shell.marketplace) || (!shell.remoteStageActive && sshDockBottom > 0) ? '' : undefined
              }
              data-resizing={(sidebarDrag !== null && !sidebarSnapping) || inspectorDrag || shell.dockDrag ? '' : undefined}
              style={{
                '--sidebar-width': sidebarColumn && !sidebarCollapsed ? `${shell.liveSidebarWidth}px` : '0px',
                '--sidebar-open-width': `${shell.liveSidebarWidth}px`,
                '--inspector-width':
                  columnOpen && placement?.kind === 'column' && !shell.marketplace ? `${shell.liveInspectorWidth}px` : '0px',
                '--inspector-open-width': `${shell.liveInspectorWidth}px`,
                '--dock-height':
                  shell.terminalOpen && !shell.marketplace
                    ? `${Math.max(shell.liveDockHeight, !shell.remoteStageActive ? sshDockBottom : 0)}px`
                    : !shell.remoteStageActive && sshDockBottom > 0
                      ? `${sshDockBottom}px`
                      : '0px',
                '--workbench-pane-count': Number(panes.terminal) + Number(panes.right),
              }}>
              {!phone && (
                <TitleBar
                  shell={shell}
                  draftSummary={draftSummary}
                  boardWaiting={counts.attention}
                  onOpenCloudHandoff={() => setCloudHandoffOpen(true)}
                />
              )}
              {viewport === 'tablet' && !shell.embeddedStage && <TabletRail shell={shell} boardWaiting={counts.attention} />}
              {!shell.embeddedStage && (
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
                    <ViewSwitch value={shell.preferences.workView} waiting={counts.attention} />
                  </div>
                  <PhoneSessionList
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
              ) : !shell.embeddedStage ? (
                <aside
                  ref={navigation}
                  id="session-navigation"
                  className={`sidebar ${drawer.open ? 'is-open' : ''}`}
                  aria-hidden={
                    (route.entry !== 'sessions' && (drawerMode || route.entry !== 'agents') && !shell.marketplace)
                    || board
                    || (drawerMode && !drawer.open)
                    || undefined
                  }
                  inert={
                    (route.entry !== 'sessions' && (drawerMode || route.entry !== 'agents') && !shell.marketplace) || board || undefined
                  }
                  aria-label={SHELL_COPY.sessionNavigation}
                  role={drawerMode && drawer.open ? 'dialog' : undefined}
                  aria-modal={drawerMode && drawer.open ? true : undefined}
                  tabIndex={-1}>
                  <Sidebar
                    projectTree
                    projectOrder={shell.projectOrder}
                    onReorderProjects={shell.reorderProjects}
                    links={sidebarLinks}
                    computerAtFoot={sidebarComputerAtFoot}
                    {...(sidebarQuota ? { quota: sidebarQuota } : {})}
                    update={sidebarUpdate}
                    snapshot={listed}
                    archiveBatch={archiveBatch}
                    archiveUndo={archiveUndo}
                    selectedId={shell.marketplace || shell.remoteStageActive ? null : selectedId}
                    isUnread={unread}
                    cancelling={stopping}
                    onSearch={openSearch}
                    onNewWithoutProject={startWithoutProject}
                    filter={filter}
                    onFilter={setFilter}
                    onSelect={sidebarSelect}
                    onNew={startNew}
                    onNewIn={startIn}
                    onCreateProject={createProjectAndStart}
                    onSettings={hasSettings ? sidebarSettings : undefined}
                    spaces={sidebarSpaces}
                    agents={sidebarAgents}
                    hostProblem={hostProblem}
                    onEditProject={openProjectEditor}
                    onBrowseProjects={shell.browseCodeProjects}
                    newActive={false}
                    drawer={drawerMode}
                    onClose={sidebarClose}
                    connection={shell.connectionShown}
                    onRefresh={sidebarRefresh}
                    sessionMenu={shell.rowMenu}
                    onPinSession={shell.pinTask}
                    onArchiveSession={shell.archiveTask}
                    onRenameSession={shell.renameTask}
                    clearing={shell.selectedClearing}
                    apps={sidebarApps}
                    computerChip={sidebarComputerChip}
                    computerFeedback={
                      <>
                        {ssh.minimized}
                        {shell.feedbackText && (
                          <ComputerFeedback
                            text={shell.feedbackText}
                            failed={shell.feedbackFailed}
                            retry={shell.retryComputer}
                            close={shell.clearComputerError}
                          />
                        )}
                      </>
                    }
                    computersView={shell.desktopComputers}
                    activeHostId={shell.activeHostId}
                    activeRemoteSession={shell.activeRemoteSession}
                    onSwitchComputer={shell.switchToComputer}
                    onOpenRemoteSession={shell.openRemoteSession}
                    onStartOnComputer={shell.startOnComputer}
                    onManageComputers={hasSettings ? openComputerSettings : undefined}
                    onAddComputer={
                      hasSettings && shellComputers()?.add ? () => openSettings('computers', { addComputer: true }) : undefined
                    }
                    {...(sidebarKeepAwake ? { keepAwake: sidebarKeepAwake } : {})}
                  />
                </aside>
              ) : null}
              {sidebarColumn && !shell.embeddedStage && (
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
              <LiveChanges value={conversationEpoch}>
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
                          <Button size="xs" variant="ghost" icon={ChevronLeftGlyph} data-mention-return="" onClick={shell.returnToMention}>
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
                            {shell.projectReturnLabel}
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
                        onKeyDown={event => {
                          if (event.key === 'Escape' && !event.defaultPrevented) {
                            event.preventDefault()
                            if (shell.inspectedSubagentId) shell.inspectSubagent(null)
                            else closeInfoPage()
                          }
                        }}>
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
                                    : (shell.panelChoiceList.find(choice => choice.key === shell.panelSelected)?.label ?? SHELL_COPY.panel)}
                              </h2>
                              <span>{summary?.title || workspaceForFiles?.name || SHELL_COPY.projectFiles}</span>
                            </div>
                          </header>
                        )}
                        <div className="info-page-body">
                          <RightPanel shell={shell} stagingWrites={stagingWrites} />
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
                    onKeyDown={event => {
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
                      if (shell.inspectedSubagentId) shell.inspectSubagent(null)
                      else if (shell.homeInspector) shell.togglePanel()
                      else shell.closePanel()
                    }}>
                    {column.present && (
                      <div className="inspector-column-inner">
                        {shell.homeInspector ? (
                          <DraftFilePanel shell={shell} inline />
                        ) : (
                          <RightPanel shell={shell} stagingWrites={stagingWrites} />
                        )}
                      </div>
                    )}
                  </aside>
                )}
                {placement !== null && placement.kind !== 'page' && columnOpen && (sidebarColumn || shell.embeddedStage) && (
                  <ResizeHandle
                    className="inspector-resize"
                    label={SHELL_COPY.panelWidth}
                    edge="start"
                    value={inspectorWidth}
                    min={RIGHT_PANEL_MIN}
                    max={shell.inspectorMax}
                    onDragStart={shell.startInspectorDrag}
                    onResize={resizeInspector}
                    onReset={resetInspector}
                  />
                )}
              </LiveChanges>
              <TerminalDock shell={shell} />
              {(start || coveredHome) && (
                <section
                  className={homeBackdrop ? 'workbench-home code-home ui-backdrop-host' : 'workbench-home code-home'}
                  data-moving={moving ? '' : undefined}
                  hidden={coveredHome}
                  inert={coveredHome}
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
                  {/* The whole column of words keeps the background clear: notices, counts and the history entry too. */}
                  <div className="code-home-input" data-backdrop-clear="">
                    {usesDemoModel(snapshot, choice.harnessId, choice.model?.providerId) && (
                      <p className="workbench-home-demo" data-backdrop-clear="">
                        <StatusPill tone="warn">{SHELL_COPY.demoModel}</StatusPill>
                      </p>
                    )}
                    <ConnectionBanners shell={shell} />
                    <div className="code-home-notices">
                      <SetupNotices shell={homeShell} />
                      {listsFoundHarnesses(catalog, snapshot.tasks.length, shell.access) && <FoundHarnessesCard onRecheck={refresh} />}
                    </div>
                    <div className="workbench-home-composer" data-backdrop-clear="">
                      {/* On a phone the input keeps to the foot, and the count line stands over it. */}
                      {phone && <StartCounts counts={counts} onGroup={shell.askBoardGroup} />}
                      <SendingBubble shell={homeShell} />
                      <AttachmentDropTarget.Provider value={homeDrop}>
                        <SessionComposer shell={shell} home />
                      </AttachmentDropTarget.Provider>
                    </div>
                    {!phone && <StartCounts counts={counts} onGroup={shell.askBoardGroup} />}
                    {!submission.fork && !shell.creator && (
                      <div className="workbench-home-history">
                        <HistoryImportEntry snapshot={snapshot} workspaceId={choice.workspaceId} phone={phone} onOpen={choose} />
                      </div>
                    )}
                  </div>
                </section>
              )}
              {/* 看板 covers 对话 between the title row and the status bar; 对话 stays mounted, hidden and inert, under it. */}
              {/* A phone's 看板 keeps the switch over it, where the list had it. */}
              {board && phone && (
                <div className="phone-view-switch board-phone-switch">
                  <ViewSwitch value={shell.preferences.workView} waiting={counts.attention} />
                </div>
              )}
              {(shell.keepBoard || shell.itemReturn) && <BoardSurface shell={shell} />}
              {shell.remoteStageActive && stageOccluded && stageInsets && (
                <div className="remote-stage-scrim" aria-hidden="true">
                  <div className="remote-stage-scrim-card">
                    <LaptopGlyph size={20} aria-hidden="true" />
                    <span className="remote-stage-scrim-name">{activeRemoteComputer?.name ?? ''}</span>
                    {activeRemoteComputer && <span className="remote-stage-scrim-state">{computerState(activeRemoteComputer).text}</span>}
                  </div>
                </div>
              )}
              {hasConnectionStrip && <WorkbenchConnection shell={shell} inert={drawer.open || !!settings} />}
              {keepAgents && (
                <AttachmentDropTarget.Provider value={agentsDrop}>
                  <AgentsPage shell={shell} active={agentsActive} />
                </AttachmentDropTarget.Provider>
              )}
              {route.entry === 'apps' && <AppsPage shell={shell} />}
              {shell.showCreatorDraft && <SessionDraftEntry shell={shell} creator />}
              {settings && (
                <Modal label={SHELL_COPY.settings} variant="page" className="settings-overlay" onClose={closeSettings}>
                  <SettingsPage
                    snapshot={snapshot}
                    access={access}
                    onClose={closeSettings}
                    section={settings.section}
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
                    onOpenSession={id => {
                      shell.closeMarketplace()
                      choose(id, closeSettings)
                    }}
                    onOpenApp={app => {
                      closeSettings()
                      shell.closeMarketplace()
                      setRoute({ entry: 'apps', app })
                    }}
                    onChanged={refresh}
                  />
                </Modal>
              )}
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
                    key={`${snapshot.instanceId}:${snapshot.device.id}:${canEditPluginPackages(snapshot, access)}`}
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
              {phone && <DraftFilePanel shell={shell} />}
              <Overlays shell={shell} />
              {cloudHandoffOpen && canOfferCloudHandoff(shell) && <CloudHandoffDialog shell={shell} onClose={closeCloudHandoff} />}
              {ssh.dialogs}
              <OnboardingLayer shell={shell} />
              <EditLeaveGuard />
              <EditorChooser />
            </div>
          </LiveChanges>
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
    && !shell.current?.questions?.length
    && shell.sessionBlock === undefined
    && submission.pending === null
  const sideQuestionAgents = useMemo(() => listedAgents(snapshot), [snapshot.customAgents, snapshot.generalAgent])
  const focusCodeComposer = useCallback(() => shell.composerRef.current?.focus({ preventScroll: true }), [shell.composerRef])
  return (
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
        <ReferenceDrag.Provider value={referenceDrag.channel}>{workbench}</ReferenceDrag.Provider>
      </CodeSideQuestions>
    </FolderOpenContext.Provider>
  )
}
