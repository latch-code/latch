import { useCodePinOrder } from '../pinOrder.ts'
import { CollaborationPending } from '../agents/collaboration/receipt.ts'
import { projectRequestStorage } from '../core/projectRequestStorage.ts'
import { storageScope } from '../core/apiHost.ts'
import { canReviewSessions, type EvidenceSelection } from '../agents/collaboration/evidence.ts'
import { openControlWhenShown } from '../composer/ComposerControl.tsx'
import { SessionDrafts } from '../core/sessionDrafts.ts'
import { changesTotalsCache } from '../core/sessionCache.ts'
import { appendCodeQuestion } from '../core/draftHandoff.ts'
import { requestLeave } from '../preview/editDrafts.ts'
import { codeSession, itemOfSession } from '../board/items.ts'
import { requestBoard } from '../board/requests.ts'
import {
  escapeSecurityText,
  holdsOlder,
  opensTurn,
  readsProjectFiles,
  type AgentMention,
  type AppSnapshot,
  type BoardGroup,
  type ComputerDestination,
  type Message,
  type TaskDetail,
  type TerminalTarget,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { snapshotAuthority, type ConnectionStatus, type useHarness } from '../core/useHarness.ts'
import type { AgentSessionView } from '../agents/agentSessionList.ts'
import { agentActiveCode } from '../agents/workbench.ts'
import type { PromptInput } from '../composer/PromptEditor.tsx'
import { mentionMarker } from '../fileMentions.ts'
import type { ChangeTotals, FileMention } from '@latch-code/protocol'
import type { ChangesTarget as ChangesPanelTarget } from '../panel/changes/ChangesPanel.tsx'
import type { OutputsPanelTarget } from '../panel/outputs/GeneratedFilesPanel.tsx'
import { TREE_FROM_FILES } from '../panel/changes/model.ts'
import { useFileTabs } from '../preview/useFileTabs.ts'
import { quoteDraft, type FileQuote } from '../preview/quote.ts'
import { fileContextKey, sessionFileTarget } from '../preview/fileContext.ts'
import { viewOfFolder } from '../preview/treeFiles.ts'
import { useAutoOpenOutputs } from '../hooks/useAutoOpenOutputs.ts'
import { discardAttachmentTray } from '../hooks/useAttachments.ts'
import type { ContextFileOpenTarget, FileContext } from '@latch-code/protocol'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from 'react'
import type { SearchHit } from '@latch-code/protocol'
import { useAuditCheckpoint } from '../core/auditCheckpoint.ts'
import { usesDrawer, useCoarsePointer, useViewport, useWindowHeight, useWindowWidth } from '../breakpoints.ts'
import { findHarness, projectFor, usesDemoModel } from '../composerChoice.ts'
import { setSessionOpener } from '../core/blocking.ts'
import { ArchiveUndo } from '../components/ArchiveUndo.tsx'
import { ProjectSummary } from '../components/ProjectSummary.tsx'
import { basename } from '../format.ts'
import { boardPlace } from './railLit.ts'
import { fadeView, readPreferences, setPreference, storageSet, switchWorkView, usePreferences, type WorkView } from '../preferences.ts'
import { openItemPage, useItemPage, type WorkItemSessionTarget } from '../board/itemPage.ts'
import { useProposalWrites } from '../board/proposals.ts'
import {
  shortcutMatches,
  shortcutWorksOnPage,
  workbenchShortcut,
  type TerminalPaneAction,
  type WorkbenchAction,
} from '../workbenchShortcuts.ts'
import { appRef, frameShortcutAllowed, listedApps, offersPanelApp, panelApps } from '../plugin-pages/model.ts'
import { isMarketplaceLink, marketplaceAvailable, marketplaceUrl, type MarketplaceTab } from '../plugin-marketplace/route.ts'
import { conversationShown } from '../composer/useArmed.ts'
import {
  RIGHT_PANEL_DEFAULT,
  quickChatInset,
  RIGHT_PANEL_MIN,
  AGENT_PANEL_MIN,
  CONVERSATION_MIN,
  PROFILE_DEFAULT,
  rightPanelMax,
  DOCK_DEFAULT,
  DOCK_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_SNAP_MS,
  changesPanelWidth,
  clampDockHeight,
  clampRightPanel,
  clampSidebar,
  dockMax,
  placeRightPanel,
  TABLET_RAIL,
  sidebarAfterDrag,
  sidebarMax,
} from './panelLayout.ts'
import { usePanelResize } from './usePanelResize.ts'
import {
  backRoute,
  focusOverviewDraft,
  initialRoute,
  useSpaceFocus,
  placeWaits,
  railPage,
  readHomeProject,
  readHomeShown,
  useSpaces,
  writeHomeShown,
} from './spaces.ts'
import { visibleEntries, type AgentPageTarget, type AppTarget, type MyAgentTarget, type ShellEntry, type ShellRoute } from './routes.ts'
import { useAgentRemoval, useDelegation } from '../agents/useAgentWrites.ts'
import { useChatUnread } from '../agents/chatUnread.ts'
import { conversationRows, useExternalNavigation } from '../agents/externalNavigation.ts'
import { evictAgentData } from '../agents/useAgentData.ts'
import { prefetchAgentRoom } from '../agents/rooms/roomsModel.ts'
import { mayReadAhead, windowTitle } from './frontSession.ts'
import { useFinishedReadAhead } from './useFinishedReadAhead.ts'
import { useAgentMentions } from '../agents/AgentMentions.tsx'
import { useAgentBatches } from '../agents/agentBatches.ts'
import { openAgent, isPersonalChat, newTopicShowing, ownerName, personalChat, topicOwner, type ProfileSection } from '../agents/chat.ts'
import type { SchedulePrefill } from '../agents/activity.ts'
import { askDelegateFocus } from '../agents/delegateFocus.ts'
import { findAgent, listedAgents, readsAgents } from '../agents/model.ts'
import { defaultAddressee, latestPersonalChat, rosterRows, rosterTopics } from '../agents/roster.ts'
import { fillDraft } from '../agents/opening.ts'
import {
  DEFAULT_PROJECT_SELECTION,
  PROJECT_WORK_COPY,
  projectDecisions,
  projectQueryAvailable,
  projectQuestion,
  projectSourceTask,
  projectWorkIndex as indexProjectWork,
  type ProjectQueryScope,
  type ProjectSessionSource,
} from '../agents/projectWork.ts'
import { useSessionHandoffs } from '../handoffs/useHandoffs.ts'
import { writeFailure } from '../handoffs/model.ts'
import { errorMessage, newRequestId, setErrorComputer } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useHostRegistry, type StageColumn } from '../core/hostRegistry.tsx'
import { isActionRequiredEntry, mergeRemoteNotifications, projectReadKey, queueEntries } from '../core/notificationCenter.ts'
import type { Handoff } from '@latch-code/protocol'
import { DEVELOPMENT_PROFILE } from '../core/commands.ts'
import { findNeedsYou, needsYouIn, needsYouCount, type NeedsYouItem } from '../core/needsYou.ts'
import { needsYouHolds, needsYouOf } from '../needsYouList.ts'
import { sameData } from '../conversation.ts'

import type { PaletteLevel } from '../palette/model.ts'
import {
  projectOf,
  projectForCoordinator,
  listedSessions,
  projectOrderKey,
  readFolded,
  readShelfIds,
  shelvesKey,
  spaceOf,
  steppedSession,
  type SessionFilter,
} from '../sessions.ts'
import { connectionWords, hostNoticeCopy } from '../core/hostState.ts'
import { GRACE_DELAY_MS, useGrace, useLatched } from '../core/grace.ts'
import { hostNow } from '../core/hostClock.ts'
import { computerLabel } from '../core/securityCopy.ts'
import { deviceAccess, hostView, isHeadlessHost } from '../core/permissions.ts'
import { hostIsOlder, oldHostWords } from '../core/build.ts'
import { hostLine, useShellLifecycle } from '../core/shellLifecycle.ts'
import type { BrowserPageCommand } from '../core/shell.ts'
import { currentShell, shellBrowser, shellComputers, shellFolders, shellRemoteControl } from '../core/shell.ts'
import { useComputerNavigation, useStageNavigation, openFailureText } from './useComputerNavigation.ts'
import { browserNotificationsFor } from '../core/browserNotifications.ts'
import { useDrawer } from '../hooks/useDrawer.ts'
import { useBrowserDirectory } from '../panel/browser/BrowserLinks.tsx'
import { useDesignDraft } from '../panel/browser/useDesignDraft.ts'
import { useEndedSessionTabs } from '../panel/browser/useBrowserTabs.ts'
import { isAutoPanelKey, PanelAutoOpenGuard, type AutoPanelKey } from '../panel/panelAutoOpen.ts'
import { useSimulatorEvents } from '../panel/device/useSimulatorEvents.ts'
import { useRevealedLogin } from '../panel/terminal/loginRuns.ts'
import { useSshDockSnapshot } from './sshDockState.ts'
import { terminalPath } from '../panel/terminal/model.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { usePhoneReview } from '../phone-review/usePhoneReview.ts'
import { usePromptTemplates } from '../hooks/usePromptTemplates.ts'
import { useSessionSearch } from '../hooks/useSessionSearch.ts'
import { SessionSearchResults } from '../components/SessionSearchResults.tsx'
import { ArchiveBatch } from '../components/ArchiveBatch.tsx'
import { offersPluginPanel, surfaceKey, surfaceOf, type PanelSurface } from '../components/SessionPanels.tsx'
import { requestTranscriptRow } from '../components/transcriptWindow.ts'
import { returnFocus } from '../core/returnFocus.ts'
import { awaitingHistory, holdsMessage, loadHistoryUntil, wholeDetail } from '../core/sessionHistory.ts'
import {
  closePanelTab,
  freshPanelMemory,
  isBundledContextPanel,
  openPanelTab,
  panelChoices,
  setPanelOpen,
  shownPanelTabs,
  usePanelTabs,
  type PanelKey,
} from '../panel/panelTabs.ts'
import { beginPaneTransition, EASING, MOTION, motionAllowed, watchMotion, usePresence, type ResizePhase, EnterGlyph } from '@latch-code/ui'
import { popWait } from './popWait.ts'
import { settingsSections, type SettingsSection } from '../settings/sections.ts'
import { useSessionController, type SessionSelectionIntent } from './useSessionController.ts'
import type { ChangesLink, ChangesTarget, DeliveryLink, OutputsOpenTarget, ToolDiffTarget } from '../conversation/changesLink.ts'
import { recordedFileHistory, recordedFileHistoryForPath } from '../preview/fileHistory.ts'
import { useFrozenAt } from '../conversation/useFrozenAt.ts'
import { overlayDismissed } from '../escapeGrace.ts'
import { toggleUsage } from '../usage/surface.ts'
import { defineCopy } from '../core/i18n.ts'
import { SHELL_COPY } from './copy.ts'
import { extendTrail, offeredOrigin, trailAt, type ReturnTrail, type TrailOrigin, type TrailStop } from './returnTrail.ts'
import type { ProjectPlaces } from './projectPlace.ts'
import { describeFailure } from '../core/securityCopy.ts'
import { canEditPluginPackages, useIsRemoteManaged } from '../settings/pluginAssets.ts'

const COPY = defineCopy(
  {
    backToWorkspace: (name: string) => '返回项目「' + name + '」',
    roomUnavailable: '聊天室已不可用，请刷新列表。',
    originalDraft: '已打开原草稿，项目保持不变。需要换项目时，请在输入框上方选择。',
    blockedSwitch: '已保留原草稿。请先处理附件、引用或待确认的提交，再切换草稿。',
    unassignedSwitch: '请先为当前草稿选择项目、发送或清空后，再切换项目草稿。',
    draftConflict: '此项目已有草稿。请从项目下的「新会话草稿」继续编辑。',
    projectRemoved: '原项目已移除，请重新选择项目。',
    noRunHere: '这台电脑未授予运行权限。请切换电脑或在设备设置中调整权限。',
    agentsWithheld: (computer: string) => `${computer} 的 Agent 已不可见`,
    missingFolder: '找不到所选项目的文件夹',
    sshToolsFailed: '无法打开 SSH 终端与端口。请在电脑设置中检查连接和项目权限。',
    openFolderFailed: '没有打开文件夹。请在设置 › 项目中重试。',
    dialogBusy: '另一个系统对话框还没结束。',
    folderRefused: (name: string, message: string) => `没有打开 ${name}：${message}`,
    folderRejected: 'Latch 拒绝了这个文件夹。',
    handoffEnded: '交接已结束',
    endingUnknown: '结束交接的结果未知，再点一次会重试同一请求',
    endHandoff: '结束交接',
    backToSessions: '返回会话列表',
    backToAgentsHome: '返回总览',
    backToAgent: (name: string) => `返回${name}`,
    originalTurnUnavailable: '原回合已不可用',
    mentionUnavailable: '原协作记录已不可用',
    switchedDropAttachments: (name: string) => `已切换到 ${name}，原来的电脑上的附件未随草稿迁移`,
    remoteRestartFailed: '远端 Latch 重启失败。',
    remoteRestartedSyncing: '远端 Latch 已重启，正在重新连接…',
  },
  {
    backToWorkspace: (name: string) => 'Back to ' + name,
    originalDraft: 'Opened the existing draft in its original project. Use the picker above the input to change the project.',
    blockedSwitch: 'Your draft is unchanged. Resolve attachments, references or pending submissions before switching drafts.',
    unassignedSwitch: 'Choose a project for the current draft, send it or clear it before switching drafts.',
    draftConflict: 'This project already has a draft. Choose “New session draft” under the project to resume it.',
    projectRemoved: 'The project was removed. Choose a project to continue.',
    missingFolder: 'Can’t find the selected project’s folder',
    sshToolsFailed: 'Could not open SSH terminal and ports. Check the connection and project access in Computers.',
    openFolderFailed: 'Couldn’t open the folder. Try again in Settings › Projects.',
    dialogBusy: 'Another system dialog is still open.',
    folderRefused: (name: string, message: string) => `Couldn’t open ${name}: ${message}`,
    folderRejected: 'Latch rejected this folder.',
    handoffEnded: 'Handoff ended',
    endingUnknown: 'Ending the handoff is unconfirmed. Click again to retry the same request.',
    endHandoff: 'End handoff',
    roomUnavailable: 'The chat room is unavailable. Refresh the list.',
    noRunHere: 'This computer has not granted run access. Switch computers or change access in device settings.',
    agentsWithheld: (computer: string) => `Agents on ${computer} are no longer available`,
    backToSessions: 'Back to sessions',
    backToAgentsHome: 'Back to Agents overview',
    backToAgent: (name: string) => `Back to ${name}`,
    originalTurnUnavailable: 'The original turn is unavailable',
    mentionUnavailable: 'The original exchange is no longer available',
    switchedDropAttachments: (name: string) => `Switched to ${name}. Attachments from the previous computer were not moved.`,
    remoteRestartFailed: 'Failed to restart remote Latch.',
    remoteRestartedSyncing: 'Remote Latch restarted. Reconnecting…',
  },
)

type Harness = ReturnType<typeof useHarness>

/** What the workbench keys read of a key press. */
const stroke = (event: KeyboardEvent) => ({
  code: event.code,
  key: event.key,
  metaKey: event.metaKey,
  ctrlKey: event.ctrlKey,
  altKey: event.altKey,
  shiftKey: event.shiftKey,
  isComposing: event.isComposing,
})

/**
 * Gives the input the keys on the next frame, once the page that holds it is drawn, unless something took focus in that
 * frame: a control opened by its key at once (⌥⇧1 right after ⌥N) keeps its menu, and Escape still reaches it.
 */
function focusNextFrame(target: RefObject<PromptInput | null>) {
  const before = document.activeElement
  requestAnimationFrame(() => {
    const now = document.activeElement
    if (now !== before && now !== null && now !== document.body && now !== target.current?.element) return
    target.current?.focus({ preventScroll: true })
  })
}

/** Returns the value it returned last while the next one says the same, so what is drawn from it is not drawn again. */
function equalKeeper<T>() {
  let last: T | undefined
  return (next: T): T => {
    if (last === undefined || !sameData(last, next)) last = next
    return last
  }
}

/**
 * The keys that open and shut something: a held key's repeats would flap it open and shut, so only the first press
 * counts. Moving between sessions and pages still repeats.
 */
const TOGGLES: ReadonlySet<WorkbenchAction> = new Set([
  'sidebar',
  'side-panel',
  'panel-add',
  'terminal',
  'changes',
  'browser',
  'view',
  'shortcuts',
  'usage',
])
export const ignoresRepeat = (action: WorkbenchAction, repeat: boolean): boolean => repeat && TOGGLES.has(action)

/** The keys of the window itself (its sidebar, Settings, the two spaces, 对话 ⇄ 看板, the shortcut list), whatever computer is on stage. */
const FRAME_KEYS: ReadonlySet<string> = new Set(['sidebar', 'settings', 'shortcuts', 'view'])
const isFrameKey = (action: NonNullable<ReturnType<typeof workbenchShortcut>>): boolean =>
  typeof action === 'object' ? action.kind === 'space' : FRAME_KEYS.has(action)

function visibleProfileButton(selector: string) {
  return [...document.querySelectorAll<HTMLButtonElement>(selector)].find(button => button.checkVisibility() && !button.closest('[inert]'))
}

/** Everything the signed-in shell holds beside the open session: its columns, its pages, its keys and its lists. */
export function useShellLayout({
  harness,
  snapshot,
  layer = false,
}: {
  harness: Harness
  snapshot: AppSnapshot
  /**
   * Another computer's workbench on this Mac's stage. This Mac's shell keeps the window's sidebar, Settings and search;
   * a layer draws only its computer's sessions and Agents and asks the frame for the rest.
   */
  layer?: boolean
}) {
  const api = useApi()
  const registry = useHostRegistry()
  const ownHostId = hostView(snapshot)?.hostId
  const frame = layer ? (registry?.frame ?? null) : null
  // The desktop window's own events (its menu, its notifications, its Host's state) are this Mac's shell's to answer.
  const windowShell = layer ? null : currentShell()
  // On this Mac's stage another computer is controlled over SSH only where it was added that way.
  const remoteControl = layer ? (ownHostId && registry?.remoteControlFor(ownHostId)) || null : shellRemoteControl(api)
  const { selectedId, adoptAgent, dropAgent, refresh, resync, connection, confirmedDetailRead, currentSyncPass } = harness
  const proposalWrites = useProposalWrites(refresh, snapshot)
  const [projectBrowserOpen, setProjectBrowserOpen] = useState(false)
  const [evidence, setEvidence] = useState<{ authority: string; selection: EvidenceSelection }>()
  const evidenceAllowed = canReviewSessions(snapshot)
  const openEvidence = useStableCallback((selection: EvidenceSelection) => {
    if (evidenceAllowed) setEvidence({ authority: snapshotAuthority(snapshot), selection })
  })
  const closeEvidence = useCallback(() => setEvidence(undefined), [])
  useEffect(() => {
    if (evidence && (!evidenceAllowed || evidence.authority !== snapshotAuthority(snapshot))) closeEvidence()
  }, [evidence, evidenceAllowed, snapshot, closeEvidence])
  const [projectWorkSelection, setProjectWorkSelection] = useState(DEFAULT_PROJECT_SELECTION)
  const [agentDraftSeed, setAgentDraftSeed] = useState<{ owner: string; text: string; scope: SessionDrafts; fromCode?: true }>()
  const [projectVisit, setProjectVisit] = useState<{
    target: ProjectSessionSource
    batch?: string
    origin:
      | { kind: 'overview'; scrollTop: number }
      | { kind: 'agents-home'; scrollTop: number; scope: string; more: boolean }
      | {
          kind: 'roster'
          owner: string
          source: string | MyAgentTarget
          scrollTop: number
          paneTop: number
          drawer: boolean
          scope: string
        }
      | { kind: 'chat'; owner: string; sessionId: string; anchor?: string; offset?: number }
      | { kind: 'workbench'; owner: string; work: MyAgentTarget['work']; scrollTop: number; teamId?: string; handoffId?: string }
    phase: 'target' | 'returning'
  }>()
  const [mentionVisit, setMentionVisit] = useState<{
    source: string
    sourceSession: string | null
    fromCollaboration?: true
    targetSession: string
    messageId?: string
    approval?: AgentMention['approval']
    mentionId: string
    offset?: number
    phase: 'target' | 'returning'
  }>()
  const [itemVisit, setItemVisit] = useState<{
    itemId: string
    target: WorkItemSessionTarget
    previous?: { body: HTMLElement; top: number; control: HTMLElement; offset: number }
  }>()
  const itemReturn =
    itemVisit
    && selectedId === itemVisit.target.sessionId
    && snapshot.items?.some(item => item.id === itemVisit.itemId)
    && snapshot.tasks.some(task => task.id === itemVisit.target.sessionId)
      ? itemVisit
      : undefined
  // A layer is laid out as the stage it stands on: no sidebar of its own, and the stage's width for its columns.
  const rawViewport = useViewport()
  const viewport = layer && (rawViewport === 'phone' || rawViewport === 'tablet') ? 'laptop' : rawViewport
  const phone = viewport === 'phone'
  const computers = useComputerNavigation({
    layer,
    onSettings: (hostId, section) => {
      if (frame) frame.openSettings(section, hostId)
      else openSettings(section, { targetHostId: hostId })
    },
    onLeave: () => setSettings(null),
  })
  const { desktopComputers, activeHostId, remoteStageActive, navigateComputer } = computers
  const [chosenComputer, chooseComputer] = useState<string>()
  const requestedComputer = layer ? frame?.computerFocus : chosenComputer
  const computerFocus =
    requestedComputer && (layer || desktopComputers?.computers.some(c => c.hostId === requestedComputer)) ? requestedComputer : undefined
  const focusRemote = !!computerFocus && computerFocus !== ownHostId && !layer
  /** What gave way here to another computer's workbench, until this Mac is back in front (`turnStage`). */
  const [givenWay, setGivenWay] = useState<{ board: boolean; marketplace: boolean; app?: ShellRoute } | null>(null)
  /** Whether this shell's workbench is the one on stage: only that one acts on the window's keys and title. */
  const onStage = layer ? !registry || registry.stageHostId === ownHostId : !remoteStageActive && givenWay === null
  /** A place on this Mac was asked for: this Mac comes back in front with it, not with what gave way. */
  const returnToLocalStage = useStableCallback(() => {
    setGivenWay(null)
    computers.returnToLocalStage()
  })
  // Plugins, apps and their market are this Mac's page's own; a layer has none.
  const canBrowseMarketplace = !layer && marketplaceAvailable(snapshot, navigator)
  const sshPlugins = useIsRemoteManaged()
  const marketAccess = useMemo(() => deviceAccess(snapshot, currentShell(), api), [snapshot, api])
  const canAddPlugins =
    !layer
    && marketAccess.scopes.has('view')
    && canEditPluginPackages(snapshot, marketAccess, sshPlugins)
    && (snapshot.catalog?.features?.pluginExternalSources === true || snapshot.catalog?.features?.pluginNpmRegistry === true)
  const [marketplaceSource, setMarketplaceSource] = useState<MarketplaceTab>('bundled')
  const [marketplacePluginId, setMarketplacePluginId] = useState<string | null>(null)
  const [marketOrigin, setMarketOrigin] = useState<'settings' | 'settings-without-market' | null>(null)
  const [marketplaceVisit, setMarketplaceVisit] = useState<'open' | 'closed' | null>(() =>
    isMarketplaceLink(location.href) && canBrowseMarketplace ? 'open' : null,
  )
  const marketAvailable = canBrowseMarketplace || (marketOrigin === 'settings-without-market' && canAddPlugins)
  const marketplace = marketplaceVisit === 'open' && marketAvailable
  const marketReturnFocus = useRef<HTMLElement | null>(null)
  const marketFocus = useRef<HTMLDivElement>(null)
  const closeMarketplace = useCallback(() => {
    setMarketOrigin(null)
    setMarketplacePluginId(null)
    setMarketplaceVisit(previous => (previous === null ? previous : 'closed'))
  }, [])
  // A direct link has its own Back entry as well. Keep the entry underneath usable on every device.
  useLayoutEffect(() => {
    if (isMarketplaceLink(location.href)) history.replaceState(history.state, '', marketplaceUrl(location.href, false))
  }, [])
  useLayoutEffect(() => {
    if (!marketAvailable) {
      setMarketplaceVisit(null)
      if (isMarketplaceLink(location.href)) history.replaceState(history.state, '', marketplaceUrl(location.href, false))
    }
  }, [marketAvailable])
  // On this Mac's stage a computer has 我的 Agent only while it shares its Agents: the switch leads to this Mac's otherwise.
  const agentsHere = snapshot.catalog?.features?.customAgents === true && (!layer || readsAgents(snapshot))
  const [storedRoute, updateRoute] = useState<ShellRoute>(() => {
    if (harness.startAtHome) return { entry: 'sessions', start: true }
    if (harness.restoredRoomId && snapshot.agentRooms?.some(room => room.id === harness.restoredRoomId && !room.archived))
      return { entry: 'agents', roomId: harness.restoredRoomId }
    const projectId = readHomeProject(api, snapshot.device.id)
    if (projectId && snapshot.catalog?.workspaces.some(w => w.id === projectId && w.id !== 'default'))
      return { entry: 'sessions', start: true, projectId }
    return initialRoute(api, snapshot.device.id, agentsHere, !phone, selectedId !== null, readHomeShown(api, snapshot.device.id))
  })
  // Code without an open session is its start screen: 新会话 is its input, not a page of its own. A phone keeps its list.
  const pageUnderMarket = useMemo<ShellRoute>(
    () =>
      !phone && storedRoute.entry === 'sessions' && !storedRoute.start && selectedId === null
        ? { ...storedRoute, start: true }
        : storedRoute,
    [phone, storedRoute, selectedId],
  )
  const route: ShellRoute = marketplace ? { entry: 'marketplace' } : pageUnderMarket
  const hasStart = pageUnderMarket.start === true
  const routeRef = useRef(route)
  const [settings, setSettings] = useState<Pick<
    ShellRoute,
    'section' | 'pluginId' | 'providerId' | 'targetHostId' | 'agent' | 'addComputer' | 'manageComputer'
  > | null>(null)
  const closeSettings = useCallback(() => setSettings(null), [])
  const [projectEditor, setProjectEditor] = useState<{ id: string } | null>(null)
  /** The panel as a page in the conversation's place: on phones, and on tablets too narrow for the column. */
  const [panelPageOpen, setInfoPage] = useState(false)
  const [subagentView, setSubagentView] = useState<{ sessionId: string; id: string } | null>(null)
  const subagentOpener = useRef<HTMLElement | null>(null)
  const inspectedSubagentId = subagentView?.sessionId === selectedId && snapshot.device.scopes.includes('view') ? subagentView.id : null
  if (subagentView && !inspectedSubagentId) setSubagentView(null)
  const infoPage = panelPageOpen || inspectedSubagentId !== null
  routeRef.current = route
  // Where Code was left: its start screen or the open session. A page over it (设置, 应用) returns there, and a reload of
  // this tab finds the start screen again when that was what showed.
  const codePlace = useRef<Pick<ShellRoute, 'start' | 'projectId'>>({})
  if (pageUnderMarket.entry === 'sessions')
    codePlace.current = hasStart ? { start: true, ...(pageUnderMarket.projectId ? { projectId: pageUnderMarket.projectId } : {}) } : {}
  const homeShown = codePlace.current.start === true
  const homeProject = codePlace.current.projectId
  /** The way back to a project page that was left through one of its own controls. */
  const [trail, setTrail] = useState<ReturnTrail>()
  const [projectPlaces] = useState((): ProjectPlaces => ({ left: new WeakMap() }))
  const preferences = usePreferences()
  const codePins = useCodePinOrder(ownHostId, preferences.projectPinsByComputer, snapshot)
  /** 看板 is this Mac's. Another computer's workbench has only the page of a 待办 of its own, in the conversation's place. */
  const [itemShown, setItemShown] = useState(false)
  const itemPage = useItemPage(api, snapshot.device.id)
  /** 看板 covers 对话, which stays mounted under it; a page, a session or 设置 opened from anywhere comes back to 对话. */
  const keepBoard = layer ? itemShown && itemPage !== null : preferences.workView === 'board'
  const board = keepBoard && !marketplace
  const drawerMode = !layer && usesDrawer(viewport)
  // From 1024px the sidebar can be dragged wider or narrower, or shut. An embedded right stage hides its own sidebar.
  const sidebarColumn = !layer && (viewport === 'laptop' || viewport === 'desktop')
  const workbenchRail = sidebarColumn && !preferences.classicNavigation
  const railWidth = workbenchRail ? 50 : 0
  /** A rail stands beside the stage: every place it leads to, 看板 too, is a page there and leaves the frame as it is. */
  const railed = workbenchRail || drawerMode
  const boardAt = boardPlace({ board, rail: railed })
  const boardOnStage = boardAt === 'stage'
  /** 看板 covers the whole window, its sidebar and title row included. */
  const boardWindow = boardAt === 'window'
  const leaveBoard = () => {
    if (layer) setItemShown(false)
    else if (readPreferences().workView === 'board') setPreference('workView', 'chat')
  }
  /**
   * What a place asked for in the frame beside 看板 does first. Only what the person goes to calls it: the routes the
   * shell settles on its own under 看板, 看板's 新建 included, leave it in front.
   */
  const leaveStageBoard = () => {
    if (railed) leaveBoard()
  }
  /** 看板, this Mac back in front with it in one step; from the start screen's count line, at that group of its computer. */
  const openBoard = useStableCallback((group?: BoardGroup, hostId: string | undefined = ownHostId) => {
    if (layer) {
      frame?.openBoard(group, hostId)
      return
    }
    switchWorkView(
      'board',
      () => {
        returnToLocalStage()
        closeMarketplace()
      },
      !railed,
    )
    if (group) requestBoard({ kind: 'group', group, ...(hostId ? { computer: hostId } : {}) })
  })
  const showView = useStableCallback((view: WorkView) => {
    if (view === 'board') openBoard()
    else if (!layer) switchWorkView('chat', undefined, !railed)
    else if (itemShown) fadeView(() => setItemShown(false))
  })
  /** A 待办's page, where this workbench shows one. */
  const openItem = useStableCallback((id: string) => {
    openItemPage(api, snapshot.device.id, id)
    if (layer) fadeView(() => setItemShown(true))
    else openBoard()
  })
  /** ⌘N and 新会话 while 看板 is in front open its 新建, which holds the one new-session input then. */
  const askBoardNew = () => {
    requestBoard({ kind: 'new' })
  }
  useEffect(() => {
    writeHomeShown(api, snapshot.device.id, homeShown, homeProject)
  }, [api, snapshot.device.id, homeShown, homeProject])
  const parkInput = useRef<() => boolean>(() => true)
  const moveRoute = useCallback(
    (next: SetStateAction<ShellRoute>, keepsBoard: boolean) => {
      const target = typeof next === 'function' ? next(routeRef.current) : next
      if (target.entry === 'marketplace') return
      if (!!target.start !== hasStart && !parkInput.current()) return
      setMentionVisit(undefined)
      setSubagentView(null)
      setProjectBrowserOpen(false)
      setProjectVisit(undefined)
      setAgentDraftSeed(undefined)
      closeMarketplace()
      // 我的 Agent and 应用 are pages of 对话.
      if (!keepsBoard && target.entry !== 'sessions') leaveBoard()
      routeRef.current = target
      updateRoute(target)
    },
    [hasStart, closeMarketplace],
  )
  const setRoute: Dispatch<SetStateAction<ShellRoute>> = useCallback(next => moveRoute(next, false), [moveRoute])
  /** The page kept under 看板 changes on its own (it was deleted, or 看板's 新建 puts it back): 看板 stays in front. */
  const replaceRoute = useCallback((next: ShellRoute) => moveRoute(next, true), [moveRoute])
  // 看板, 插件市场 and 应用 stand where the window's list does, so they give way to another computer's workbench. They show
  // again once this Mac is back in front, unless a place on it was asked for.
  const turnStage = useStableCallback(() => {
    if (remoteStageActive) {
      const app = pageUnderMarket.entry === 'apps' ? pageUnderMarket : undefined
      setGivenWay(keepBoard || marketplace || app ? { board: keepBoard, marketplace, ...(app ? { app } : {}) } : null)
      setMarketplaceVisit(previous => (previous === null ? previous : 'closed'))
      leaveBoard()
      if (app) setRoute({ entry: 'sessions', ...codePlace.current })
      return
    }
    if (!givenWay) return
    if (givenWay.app) setRoute(givenWay.app)
    if (givenWay.board) setPreference('workView', 'board')
    if (givenWay.marketplace) setMarketplaceVisit('open')
    setGivenWay(null)
  })
  useLayoutEffect(turnStage, [remoteStageActive, turnStage])
  const readAppFocused = () =>
    typeof document !== 'undefined'
    && document.visibilityState === 'visible'
    && (document.hasFocus() || document.activeElement?.tagName === 'IFRAME')
  const [appFocused, setAppFocused] = useState(readAppFocused)
  useEffect(() => {
    const syncFocus = () => {
      setAppFocused(readAppFocused())
    }
    window.addEventListener('focus', syncFocus)
    window.addEventListener('blur', syncFocus)
    window.addEventListener('pointerdown', syncFocus, true)
    document.addEventListener('visibilitychange', syncFocus)
    return () => {
      window.removeEventListener('focus', syncFocus)
      window.removeEventListener('blur', syncFocus)
      window.removeEventListener('pointerdown', syncFocus, true)
      document.removeEventListener('visibilitychange', syncFocus)
    }
  }, [])
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const roomFocusSeq = useRef(0)
  /** 设置 stands over this workbench. It is the window's, so it covers another computer's on the stage just the same. */
  const underSettings = layer ? frame?.settingsOpen === true : settings !== null
  const sessionInFront = onStage && route.entry === 'sessions' && !hasStart && !board && !underSettings && !infoPage
  const roomInFront = onStage && route.entry === 'agents' && route.roomId !== undefined && !board && !underSettings
  const visibleRoomId = roomInFront ? (route.roomId ?? null) : null
  const [readingProject, setReadingProject] = useState<{ sessionId: string; key: string }>()
  const visibleLead =
    onStage && route.projectId && readingProject && !board && !underSettings && !infoPage
      ? snapshot.projectCoordinators?.find(p => p.projectId === route.projectId)?.coordinator
      : undefined
  const projectInFront = readingProject && visibleLead?.sessionId === readingProject.sessionId ? readingProject.sessionId : undefined
  const visibleProjectSession = visibleLead && projectReadKey(visibleLead) === readingProject?.key ? projectInFront : undefined
  const session = useSessionController({
    projectInFront,
    visibleProjectSession,
    onProjectSelect: id => showProject(id),
    board: keepBoard,
    harness,
    snapshot,
    inputTarget: hasStart ? 'new' : 'session',
    inFront: sessionInFront,
    appFocused,
    visibleRoomId,
    onStage,
    atStart: () => {
      const place = routeRef.current
      // The inbox and all project pages share the new-session input slot. A receipt belongs to the
      // page that sent it, even when another start page is now using that same slot.
      return place.entry === 'sessions' && place.start === true && !place.inbox && place.projectId === pageUnderMarket.projectId
    },
    onRoomSelect: (roomId, decision, focusMessageId) => openAgentRoom(roomId, decision, focusMessageId),
    onMarkUnread: id => markExternalUnread(id),
    onBeforeSelect: id => {
      setMentionVisit(undefined)
      setProjectBrowserOpen(false)
      setProjectVisit(undefined)
      setAgentDraftSeed(undefined)
      // A session opens in 对话, from a card, a notification, the palette or a key alike.
      if (id !== null) leaveBoard()
      clearTimeout(popTimer.current)
      setPopping(false)
      setPushed(id !== null)
      drawer.setOpen(false)
      setInfoPage(false)
      setFileExpanded(false)
      if (id !== null) {
        closeMarketplace()
        routeRef.current = { entry: 'sessions' }
        updateRoute(routeRef.current)
      }
    },
    onForegroundSent: () => {
      // A late receipt may settle the input, but must not undo an explicit navigation away from it.
      if (routeRef.current.entry !== 'sessions' || routeRef.current.inbox) return
      routeRef.current = { entry: 'sessions' }
      updateRoute(routeRef.current)
      setFilter('all')
      setSearch('')
      setPhoneSearching(false)
      setPushed(true)
    },
  })
  parkInput.current = session.parkInputDraft
  const {
    openNotified,
    archivedLast,
    undoArchive,
    forgetArchive,
    current,
    summary,
    composerRef,
    setToast,
    configFeedback,
    workspaceChanged,
    catalog,
    host,
    access,
    owner,
    active,
    harnessInfo,
    runningInfo,
    reading,
    submission,
    choice,
    attachmentDraft,
    setFileMentions,
    quoteSnapshots,
    mentionChoice,
    choose: chooseSession,
    reveal,
    sessionMenu,
    gate,
    askProject,
  } = session
  // Opening one of this Mac's sessions, from the sidebar, search, a notification or a card, brings its workbench back on stage.
  const choose: typeof chooseSession = useStableCallback((id, afterSelect, intent) => {
    if (id !== null) returnToLocalStage()
    chooseSession(id, afterSelect, intent)
  })

  // Rows that catch a cached conversation up to its first confirmed detail arrived while the reader was away. So did
  // the rows of a session's first read: while its place is still a skeleton there is no epoch either, or the frame that
  // drew the skeleton would make everything the read brings look like it had just arrived.
  const firstRead = selectedId !== null && harness.detail?.summary.id !== selectedId
  const conversationEpoch = harness.cachedDetail || harness.retainedDetail || firstRead ? null : `${harness.resyncs}:${selectedId ?? ''}`
  const coarse = useCoarsePointer()
  /** The window has the rail, whichever computer's workbench this is; a layer draws none of its own. */
  const windowRail = layer ? frame?.rail === true : workbenchRail
  /** What the window's frame leaves beside and below the stage (`--stage-gutter`). */
  const stageGutter = windowRail ? 8 : 0
  /** The page that shapes the window's own parts. What this Mac keeps under another computer's workbench or 看板 does not. */
  const frameEntry = remoteStageActive || boardOnStage ? 'sessions' : route.entry
  const windowWidth = useWindowWidth() - stageGutter
  const windowHeight = useWindowHeight()
  /** A drag in progress; width/collapsed updates flow through refs to avoid full-shell renders on pointerdown/pointerup. */
  const sidebarDragActiveRef = useRef(false)
  const [sidebarPulledOpen, setSidebarPulledOpen] = useState(false)
  const sidebarDragWidthRef = useRef<number | null>(null)
  const sidebarDragCollapsedRef = useRef<boolean | null>(null)
  const sidebarSnappingRef = useRef(false)
  /** Phones: the search row under the list's header. */
  const [phoneSearching, setPhoneSearching] = useState(false)
  /** Phones: the open session slides back to the list; it is let go once the slide ends. */
  const [popping, setPopping] = useState(false)
  /** Phones: the open session was pushed over the list while the person watched (not restored with the page). */
  const [pushed, setPushed] = useState(false)
  const popTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** The right panel's or dock's edge is being dragged; live sizes stay in refs and write directly to CSS variables. */
  const inspectorDragActiveRef = useRef(false)
  const inspectorDragWidthRef = useRef<number | null>(null)
  const dockDragActiveRef = useRef(false)
  const dockDragHeightRef = useRef<number | null>(null)
  const appShell = useRef<HTMLDivElement>(null)
  const syncResizing = useCallback(() => {
    const shell = appShell.current
    if (!shell) return
    const sidebarLive = sidebarDragActiveRef.current && !sidebarSnappingRef.current
    const anyLive = sidebarLive || inspectorDragActiveRef.current || dockDragActiveRef.current
    shell.toggleAttribute('data-resizing', anyLive)
    shell.closest<HTMLElement>('.shell-stack')?.toggleAttribute('data-resizing', sidebarLive)
  }, [])
  const titlebar = useRef<HTMLDivElement>(null)
  const terminalDock = useRef<HTMLElement>(null)
  /** The open terminal panel's pane keys (split, next and previous pane); set by the panel while it is mounted. */
  const projectKeys = useRef<((action: 'side-panel' | 'compose' | 'changes' | 'files' | 'file-search' | 'close-file') => boolean) | null>(
    null,
  )
  const terminalKeys = useRef<((action: TerminalPaneAction) => void) | null>(null)
  const terminalToggle = useRef<HTMLButtonElement>(null)
  /** The current entry, its section, and where a page puts its title. */
  // A wide window opens where this device was last; a session the page restores keeps its own place.
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null)
  const [creatorDraftTarget, setCreatorDraftTarget] = useState<HTMLElement | null>(null)
  const canReviewDrafts =
    catalog?.features?.appPages === 1
    && catalog.features.pluginPackages === true
    && access.local
    && access.admin
    && snapshot.device.dataScope === 'all'
    && access.scopes.has('view')
  const showCreatorDraft = !marketplace && !!summary?.pluginCreation && summary.status === 'idle' && canReviewDrafts
  /** Shut by the person (its button, a drag past the snap point, the keyboard), as opposed to shut for the column. */
  const sidebarShut = sidebarColumn && (sidebarPulledOpen ? false : preferences.sidebar.collapsed)
  /**
   * A drag that has just pulled the shut column open: for one track transition the column slides instead of following
   * the pointer. A drag never shuts it under the pointer; that waits for the release (`armSidebar`).
   */
  const [sidebarSnapping, setSidebarSnapping] = useState(false)
  const snapTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const snapTransitionEnd = useRef<(() => void) | undefined>(undefined)
  const snapSidebar = () => {
    sidebarSnappingRef.current = true
    appShell.current?.setAttribute('data-sidebar-toggled', '')
    syncResizing()
    setSidebarSnapping(true)
    snapTransitionEnd.current?.()
    snapTransitionEnd.current = beginPaneTransition(SIDEBAR_SNAP_MS + 30)
    clearTimeout(snapTimer.current)
    snapTimer.current = setTimeout(() => {
      sidebarSnappingRef.current = false
      setSidebarSnapping(false)
      syncResizing()
      const live = sidebarDragWidthRef.current
      if (live !== null && sidebarDragCollapsedRef.current === false && sidebarDragActiveRef.current) {
        const shell = appShell.current
        if (shell) {
          const size = `${live}px`
          shell.style.setProperty('--sidebar-width', size)
          shell.style.setProperty('--sidebar-open-width', size)
        }
      }
    }, SIDEBAR_SNAP_MS)
  }
  useEffect(
    () => () => {
      clearTimeout(snapTimer.current)
      clearTimeout(popTimer.current)
      snapTransitionEnd.current?.()
    },
    [],
  )
  const navigation = useRef<HTMLElement>(null)
  const main = useRef<HTMLElement>(null)
  const sidebarToggle = useRef<HTMLButtonElement>(null)
  const tabletRail = useRef<HTMLElement>(null)
  /** The new-session page's 「添加 Agent」 tile, which the line under the input opens as well. */
  const setupTrigger = useRef<HTMLButtonElement>(null)
  /** The home's input, which starts a session; the open session's own input stays mounted under the home. */
  const homeComposerRef = useRef<PromptInput>(null)
  const focusCreator = useRef(false)
  useEffect(() => {
    if (!focusCreator.current || settings || marketplace || board) return
    focusCreator.current = false
    // Settings returns focus to its opener on close. Take that focus as the starting point for this navigation.
    if (route.entry === 'sessions' && route.start && session.creator) focusNextFrame(homeComposerRef)
  }, [settings, marketplace, board, route.entry, route.start, session.creator])
  /** The home with its input focused, for what has already let go of the open session (a fork, a pending start). */
  const showHome = useStableCallback(() => {
    closeMarketplace()
    drawer.setOpen(false)
    if (!routeRef.current.start || routeRef.current.entry !== 'sessions' || routeRef.current.projectId || routeRef.current.inbox) {
      routeRef.current = { entry: 'sessions', start: true }
      updateRoute(routeRef.current)
    }
    focusNextFrame(homeComposerRef)
  })
  const seenProjectRequest = useRef(session.projectAsk.request)
  useEffect(() => {
    if (seenProjectRequest.current === session.projectAsk.request) return
    seenProjectRequest.current = session.projectAsk.request
    // The project list opens from the home's input, so a phone on its session list goes there first.
    if (phone && session.inputId === null && !routeRef.current.start) showHome()
  }, [phone, session.inputId, session.projectAsk.request])
  useEffect(() => {
    // A shortcut targets the place's primary action. Leave its first frame free for deliberate input.
    if (hasStart && routeRef.current.entry === 'sessions') focusNextFrame(homeComposerRef)
  }, [hasStart])
  const searchRef = useRef<HTMLInputElement>(null)
  const [commandMode, setCommandMode] = useState<PaletteLevel>('root')
  const [commandOpen, setCommandOpen] = useState(false)
  /** The shortcuts over the session (⌘/), which stays open and running under it. */
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  /** Pressing ⌘F with the bar open goes back to its field. */
  const [findFocus, setFindFocus] = useState(0)
  const [search, setSearch] = useState('')
  const promptTemplates = usePromptTemplates(snapshot.catalog?.features?.promptTemplates === true, snapshot.catalog?.promptTemplatesVersion)
  const contentSearch = useSessionSearch(search, snapshot.catalog?.features?.search === true)
  const [searchTarget, setSearchTarget] = useState<Pick<SearchHit, 'sessionId' | 'messageId'> | null>(null)
  const [filter, setFilter] = useState<SessionFilter>('all')
  const focusComputer = useStableCallback((id: string | undefined) => {
    setFilter('all')
    chooseComputer(id)
  })
  /** 我的 Agent's list: 已归档 or not, and whether 最近委托 shows 全部; the keys step through what it shows. */
  const [agentsFilter, setAgentsFilter] = useState<SessionFilter>('all')
  const [agentsExpanded, setAgentsExpanded] = useState(false)
  const allEntries = visibleEntries(
    settingsSections(snapshot, access, remoteControl !== null, sshPlugins),
    phone,
    agentsHere,
    listedApps(snapshot).length > 0,
  )
  // A layer shows its computer's sessions and Agents; 设置 there opens this Mac's Settings on that computer.
  const entries = useMemo(
    () =>
      layer
        ? allEntries.filter(entry => entry === 'sessions' || entry === 'agents' || (entry === 'settings' && frame !== null))
        : allEntries,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `allEntries` is a fresh array of the same few words.
    [layer, frame !== null, allEntries.join(' ')],
  )
  /** The delegation this device sent from 我的 Agent and has no answer for; kept apart from the new session's draft. */
  const delegation = useDelegation(snapshot, refresh, text => {
    setToast({ text, tone: 'error' })
  })
  const agentRemovals = useAgentRemoval(snapshot, readsAgents(snapshot) && access.scopes.has('view') && access.scopes.has('run'), refresh)
  // Back on the conversation (from a page, or a tab shown again): its approval cards arm again before they take a press.
  const conversationVisible = route.entry === 'sessions' && !route.start && !board
  const acceptedDelegation = selectedId !== null ? delegation.acceptedForSession(selectedId) : undefined
  const mentionSource =
    route.entry === 'agents'
      ? route.myAgent?.id
      : conversationVisible && summary && summary.id === selectedId && isPersonalChat(snapshot, summary)
        ? topicOwner(summary)
        : conversationVisible && acceptedDelegation
          ? acceptedDelegation.owner
          : undefined
  const projectWorkAllowed = readsAgents(snapshot) && access.scopes.has('view')
  // Search terms can contain private project names. Keep only the last list, in this authorized window.
  const sessionListScope = snapshotAuthority(snapshot)
  const receiptOrigin = storageScope(api)
  const createReceipts = () => ({
    authority: sessionListScope,
    origin: receiptOrigin,
    pending: new CollaborationPending(projectRequestStorage(receiptOrigin, snapshot.device, ':collaboration:' + snapshot.host.hostId)),
  })
  const [receipts, setReceipts] = useState(createReceipts)
  const receiptState = receipts.authority === sessionListScope && receipts.origin === receiptOrigin ? receipts : createReceipts()
  if (receiptState !== receipts) setReceipts(receiptState)
  const [sessionList, setSessionList] = useState<{ scope: string; owner: string; view: AgentSessionView }>()
  const listValid = projectWorkAllowed && sessionList?.scope === sessionListScope && !!findAgent(snapshot, sessionList.owner)
  if (sessionList && !listValid) setSessionList(undefined)
  const agentSessionView = (owner: string) => (listValid && sessionList?.owner === owner ? sessionList.view : undefined)
  const setAgentSessionView = (owner: string, view: AgentSessionView) => setSessionList({ owner, scope: sessionListScope, view })
  // Unsent first messages belong to this device and private window. Keep them in memory across visits.
  const firstChatDraftScope = JSON.stringify([
    snapshot.instanceId,
    snapshot.device.id,
    snapshot.device.status,
    projectWorkAllowed,
    access.scopes.has('run'),
  ])
  const firstChatDrafts = useMemo(() => new SessionDrafts(), [firstChatDraftScope])
  const activeFirstChatDrafts = useStableCallback(() => firstChatDrafts)
  const canBrowseCodeProjects =
    projectWorkAllowed
    && (route.entry === 'sessions' || route.entry === 'agents')
    && !boardWindow
    && catalog?.workspaces.some(project => project.id !== 'default') === true
  const projectBrowserVisible = canBrowseCodeProjects && projectBrowserOpen
  const projectView = projectWorkAllowed && (projectBrowserVisible || mentionSource !== undefined)
  const projectWorkIndex = useMemo(
    () => (projectView ? indexProjectWork(snapshot.tasks, catalog?.workspaces ?? []) : undefined),
    [projectView, snapshot.tasks, catalog?.workspaces],
  )
  const projectWorkDecisions = useMemo(() => projectDecisions(projectView ? snapshot.approvals : []), [projectView, snapshot.approvals])
  const projectChat = projectVisit?.origin.kind === 'chat' ? projectVisit.origin : undefined
  const projectChatSlot = projectChat ? personalChat(snapshot, projectChat.owner) : undefined
  const rosterVisit = projectVisit?.origin.kind === 'roster' ? projectVisit.origin : undefined
  const rosterSource = rosterVisit?.source
  const projectVisitAuthorized =
    projectWorkAllowed
    && (!projectChat || (projectChatSlot?.state === 'ready' && projectChatSlot.sessionId === projectChat.sessionId))
    && (projectVisit?.origin.kind !== 'agents-home' || (agentsHere && projectVisit.origin.scope === sessionListScope))
    && (projectVisit?.origin.kind !== 'workbench' || !!findAgent(snapshot, projectVisit.origin.owner))
    && (!rosterVisit
      || (rosterVisit.scope === sessionListScope
        && !!findAgent(snapshot, rosterVisit.owner)
        && (typeof rosterSource !== 'string' || topicOwner(snapshot.tasks.find(item => item.id === rosterSource)) === rosterVisit.owner)))
  const projectReturn =
    projectVisit?.phase === 'target' && projectVisitAuthorized && conversationVisible && selectedId === projectVisit.target.sessionId
      ? projectVisit
      : undefined
  const restoringProject = projectVisit?.phase === 'returning' && projectVisitAuthorized ? projectVisit : undefined
  // 看板, 设置 and the market cover a place without leaving it: a trail ends only when another place is opened.
  const inConversation = pageUnderMarket.entry === 'sessions' && !pageUnderMarket.start
  const standsAt = ({ kind, id }: TrailStop) => {
    if (kind === 'session') return inConversation && selectedId === id
    if (kind === 'room') return pageUnderMarket.entry === 'agents' && pageUnderMarket.roomId === id
    if (kind === 'schedules') return pageUnderMarket.entry === 'agents' && pageUnderMarket.schedules === true
    if (pageUnderMarket.entry === 'agents') return pageUnderMarket.myAgent?.id === id
    const chat = personalChat(snapshot, id)
    return inConversation && ((chat?.state === 'ready' && chat.sessionId === selectedId) || acceptedDelegation?.owner === id)
  }
  const liveTrail = trail?.scope === sessionListScope && standsAt(trail.at) ? trail : undefined
  const trailOrigin = offeredOrigin(liveTrail, phone, ({ kind, id }) =>
    kind === 'project'
      ? catalog?.workspaces.some(item => item.id === id && item.id !== 'default') === true
      : kind === 'room'
        ? projectWorkAllowed && snapshot.agentRooms?.some(room => room.id === id && !room.archived) === true
        : kind === 'session'
          ? snapshot.tasks.some(task => task.id === id)
          : projectWorkAllowed && (kind === 'schedules' || !!findAgent(snapshot, id)),
  )
  // A session opened from a place on the trail has its own way back to that place, so the trail waits under it.
  const trailWaits = !!projectReturn || !!restoringProject || !!mentionVisit
  useEffect(() => {
    if (trail && !liveTrail && !trailWaits) setTrail(undefined)
  }, [trail, liveTrail, trailWaits])
  const trailLabel = ({ kind, id }: TrailOrigin) => {
    if (kind === 'project') return COPY.backToWorkspace(escapeSecurityText(catalog?.workspaces.find(item => item.id === id)?.name ?? ''))
    if (kind === 'schedules') return COPY.backToAgent(SHELL_COPY.schedules)
    const name =
      kind === 'room'
        ? snapshot.agentRooms?.find(room => room.id === id)?.title
        : kind === 'agent'
          ? ownerName(listedAgents(snapshot), id)
          : snapshot.tasks.find(task => task.id === id)?.title || SHELL_COPY.untitled
    return COPY.backToAgent(escapeSecurityText(name ?? ''))
  }
  const projectReturnLabel =
    projectReturn?.origin.kind === 'workbench' || projectReturn?.origin.kind === 'roster'
      ? COPY.backToAgent(escapeSecurityText(ownerName(listedAgents(snapshot), projectReturn.origin.owner)))
      : projectReturn?.origin.kind === 'chat'
        ? PROJECT_WORK_COPY.backToChat
        : projectReturn?.origin.kind === 'agents-home'
          ? COPY.backToAgentsHome
          : projectReturn
            ? PROJECT_WORK_COPY.back
            : conversationVisible && trailOrigin
              ? trailLabel(trailOrigin)
              : undefined
  useEffect(() => {
    if (projectVisit && !projectReturn && !restoringProject) setProjectVisit(undefined)
    if (!canBrowseCodeProjects) setProjectBrowserOpen(false)
    if (!projectWorkAllowed) {
      setAgentDraftSeed(undefined)
      setProjectWorkSelection(DEFAULT_PROJECT_SELECTION)
    }
  }, [projectVisit, projectReturn, restoringProject, projectWorkAllowed, canBrowseCodeProjects])
  const agentMentions = useAgentMentions(
    snapshot,
    mentionSource,
    connection === 'connected',
    access.scopes.has('run'),
    mentionVisit?.phase === 'returning' && mentionVisit.source === mentionSource ? mentionVisit.mentionId : undefined,
  )
  const agentBatches = useAgentBatches(
    snapshot,
    conversationVisible || route.myAgent?.work === 'collaboration' ? mentionSource : undefined,
    connection === 'connected',
  )
  const wasConversationVisible = useRef(conversationVisible)
  const settingsOpen = settings !== null && entries.includes('settings')
  const wereSettingsOpen = useRef(settingsOpen)
  useLayoutEffect(() => {
    if (wereSettingsOpen.current && !settingsOpen) {
      conversationShown()
      overlayDismissed()
    }
    wereSettingsOpen.current = settingsOpen
  }, [settingsOpen])
  useLayoutEffect(() => {
    if (conversationVisible && !wasConversationVisible.current) conversationShown()
    wasConversationVisible.current = conversationVisible
  }, [conversationVisible])
  useLayoutEffect(() => {
    if (onStage) conversationShown()
  }, [onStage])
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === 'visible') conversationShown()
    }
    document.addEventListener('visibilitychange', visible)
    return () => {
      document.removeEventListener('visibilitychange', visible)
    }
  }, [])
  const entriesKey = entries.join()
  // An entry this device can no longer use closes at once.
  useLayoutEffect(() => {
    if (route.entry !== 'marketplace' && !entries.includes(route.entry)) {
      setRoute({ entry: 'sessions' })
      if (route.entry === 'agents' && !readsAgents(snapshot)) {
        const name = desktopComputers?.computers.find(item => item.hostId === ownHostId)?.name ?? snapshot.hostName
        setToast({ text: COPY.agentsWithheld(escapeSecurityText(name)), tone: 'ok', untilAgentsReturn: true })
      }
    }
    if (!entries.includes('settings')) closeSettings()
  }, [closeSettings, entriesKey, route.entry])
  const panelToggle = useRef<HTMLButtonElement>(null)
  /** Where focus was when the panel was opened from the keyboard: closing it brings focus back there. */
  const panelReturn = useRef<HTMLElement | null>(null)
  const infoPageRef = useRef<HTMLElement>(null)
  const infoBack = useRef<HTMLButtonElement>(null)
  // The page opens with focus on its way back.
  useEffect(() => {
    if (infoPage) infoBack.current?.focus({ preventScroll: true })
  }, [infoPage])
  const lifecycle = useShellLifecycle()
  const audit = useAuditCheckpoint(host?.hostId, connection === 'connected')
  const draftHarnessId = choice.harnessId ?? catalog?.defaults.harnessId
  const fileProject = pageUnderMarket.inbox ? undefined : (pageUnderMarket.projectId ?? choice.workspaceId)
  const directProjectInput =
    !!route.projectId
    && session.inputId === null
    && choice.workspaceId === route.projectId
    && !session.creator
    && !submission.fork
    && !snapshot.projectCoordinators?.some(project => project.projectId === route.projectId && project.coordinator)
  const draftFileContext: FileContext | null =
    fileProject && fileProject !== 'default' && draftHarnessId
      ? { kind: 'workspace', workspaceId: fileProject, harnessId: draftHarnessId }
      : null
  const fileContext: FileContext | null = selectedId ? { kind: 'session', sessionId: selectedId } : draftFileContext
  const fileAuthority = JSON.stringify([sessionListScope, catalog?.features?.filePreview])
  const savedFileTabs = useFileTabs(snapshot.device.id, fileContext, fileAuthority)
  const draftFileTabs = savedFileTabs.forContext(draftFileContext)
  const [draftFilesOpen, setDraftFilesOpen] = useState(false)
  const draftFileKey = draftFileContext ? fileContextKey(draftFileContext) : ''
  useEffect(() => {
    setDraftFilesOpen(false)
  }, [draftFileKey, fileAuthority, hasStart])
  const previewAllowed =
    catalog?.features?.filePreview
    && access.scopes.has('view')
    && (fileContext?.kind !== 'workspace' || readsProjectFiles(snapshot.device.dataScope))
  const fileTabs = previewAllowed ? savedFileTabs : { ...savedFileTabs, tabs: [], active: undefined, recent: undefined }
  const [fileExpanded, setFileExpanded] = useState(false)
  /** The file a shut panel was showing: opening it again goes back to it. */
  const lastFile = useRef<string | undefined>(undefined)
  /** Set when the empty panel was asked for; one that merely mounted (a session switch, a reload) leaves focus alone. */
  const emptyAsked = useRef(false)
  const canBrowseFiles =
    catalog?.features?.fileTree === true
    && readsProjectFiles(snapshot.device.dataScope)
    && access.scopes.has('view')
    && fileContext !== null
  const canBrowseDraftFiles =
    catalog?.features?.fileTree === true
    && catalog.features.filePreview === true
    && readsProjectFiles(snapshot.device.dataScope)
    && access.scopes.has('view')
    && draftFileContext !== null
  const contextKey = fileContext ? fileContextKey(fileContext) : ''
  const isAgentSpaceSession = Boolean(summary && (spaceOf(summary) === 'agents' || summary.personal !== undefined))
  const isAgentHomeSession = Boolean(
    summary
    && (summary.personal !== undefined
      || (spaceOf(summary) === 'agents' && !(summary.automationId && summary.workspaceId && summary.workspaceId !== 'default'))),
  )
  // A device without the data scope still gets the tab: it says why there is nothing to read, instead of a toggle that vanished.
  const canViewChanges =
    catalog?.features?.changes === true && access.scopes.has('view') && !!summary && summary.mode !== 'chat' && !isAgentHomeSession
  const canViewOutputs =
    catalog?.features?.changes === true
    && access.scopes.has('view')
    && !!summary
    && summary.mode !== 'chat'
    && readsProjectFiles(snapshot.device.dataScope)
  // Like 改动, a device without the data scope keeps the tab: it says the list is locked, and a commit and a push still work.
  const canDeliver =
    catalog?.features?.gitDelivery === true && access.scopes.has('view') && !!summary && summary.mode !== 'chat' && !isAgentHomeSession
  const hasTerminal =
    catalog?.features?.terminal === true && access.local && access.scopes.has('run') && snapshot.device.dataScope === 'all'
  const sessionTerminal = hasTerminal && !!summary && !summary.archived && !isAgentSpaceSession
  const workspaceId = pageUnderMarket.projectId ?? choice.workspaceId ?? catalog?.defaults.workspaceId ?? 'default'
  const terminalWorkspace = catalog?.workspaces.find(item => item.id === workspaceId)
  const terminalWorkspaceId = hasTerminal && !pageUnderMarket.inbox && (hasStart || selectedId === null) ? workspaceId : undefined
  const terminalSessionId = !hasStart && sessionTerminal && summary.id === selectedId ? summary.id : undefined
  const terminalTarget = useMemo<TerminalTarget | undefined>(() => {
    if (terminalWorkspaceId !== undefined) return { workspaceId: terminalWorkspaceId }
    if (terminalSessionId !== undefined) return { sessionId: terminalSessionId }
    return undefined
  }, [terminalWorkspaceId, terminalSessionId])
  const terminalKey = terminalTarget && terminalPath(terminalTarget)
  const terminalUnavailable =
    terminalTarget?.workspaceId === undefined
      ? undefined
      : (terminalWorkspace?.unavailable ?? (terminalWorkspace ? undefined : COPY.missingFolder))
  const terminalLocation = terminalTarget?.workspaceId !== undefined ? terminalWorkspace?.name : summary?.cwd && basename(summary.cwd)
  const terminalAvailable = terminalTarget !== undefined && !phone && pageUnderMarket.entry === 'sessions'
  const canTerminal = terminalAvailable && !marketplace
  const dockWanted = terminalAvailable && preferences.dockOpen
  const [terminalIntent, setTerminalIntent] = useState<string>()
  useLayoutEffect(() => {
    setTerminalIntent(undefined)
  }, [terminalKey, route.entry])
  const dockHeight = clampDockHeight(preferences.dockHeight ?? DOCK_DEFAULT, windowHeight)
  const dockLimit = dockMax(windowHeight)
  // Only this Mac's desktop window can display a live project session's native web views.
  const browserShell = shellBrowser(api)
  const designDraft = useDesignDraft(browserShell, submission.draftStore, summary?.id)
  const browserProject =
    summary && catalog && access.local && !summary.archived && !isAgentSpaceSession ? projectOf(summary, catalog.workspaces) : undefined
  // Other clients get tab metadata and, on eligible connections, a one-time field authorized on the Mac.
  const browserList =
    browserShell === null
    && catalog?.features?.browserTabs === true
    && !!summary
    && !summary.archived
    && !isAgentSpaceSession
    && projectOf(summary, catalog.workspaces) !== undefined
  const canBrowser = (browserShell !== null && browserProject !== undefined) || browserList
  // This Mac's simulators: the Host offers them only on host.sock to a device allowed what the terminal is; not on a phone.
  const canDevice = catalog?.features?.simulators === true && !phone && !!summary && !summary.archived && !isAgentSpaceSession
  /** The session's terminals may stand in the right panel instead of the dock (not on a phone, which has neither). */
  const panelTerminal = terminalAvailable && !!summary && terminalTarget?.sessionId === summary.id
  // Module panels run as this page, so only this page's own Host offers them (`panelModuleUrl`).
  const sessionPanels =
    summary && access.scopes.has('view')
      ? (catalog?.uiPanels ?? []).filter(panel => offersPluginPanel(panel, summary) && (api.own || !panel.moduleHash))
      : []
  const offeredPanels = sessionPanels.filter(panel => !isBundledContextPanel(panel))
  const sessionAppPages = summary && access.scopes.has('view') ? panelApps(snapshot).filter(page => offersPanelApp(page, summary)) : []
  const panelAvailable = (key: PanelKey): boolean =>
    key === 'context'
      ? !!summary && access.scopes.has('view')
      : key === 'overview'
        ? !!summary && spaceOf(summary) === 'code'
        : key === 'changes'
          ? canViewChanges
          : key === 'outputs'
            ? canViewOutputs
            : key === 'delivery'
              ? canDeliver
              : key === 'browser'
                ? canBrowser
                : key === 'device'
                  ? canDevice
                  : key === 'terminal'
                    ? panelTerminal
                    : key === 'files'
                      ? canBrowseFiles
                      : key.startsWith('app:')
                        ? sessionAppPages.some(page => `app:${appRef(page)}` === key)
                        : offeredPanels.some(panel => `plugin:${panel.id}` === key)
  const panelChoiceList = panelChoices({
    browser: canBrowser,
    device: canDevice,
    terminal: panelTerminal,
    files: canBrowseFiles,
    changes: canViewChanges,
    outputs: canViewOutputs,
    delivery: canDeliver,
    overview: panelAvailable('overview'),
    context: panelAvailable('context'),
    plugins: offeredPanels.map(panel => ({ id: panel.id, title: panel.title })),
    apps: sessionAppPages.map(page => ({ id: appRef(page), title: page.title, icon: page.icon })),
  })
  // The right panel's tabs and the selected one, remembered per session (or project files) on this device.
  const panelStore = usePanelTabs(snapshot.device.id, contextKey)
  const panelFresh = freshPanelMemory()
  const panelMemory = panelStore.memory ?? panelFresh
  const panelShown = shownPanelTabs(panelMemory, panelAvailable)
  const sessionPanelOpen =
    panelMemory.open ?? (panelStore.memory !== undefined && panelShown.tabs.length > 0 && preferences.rightPanel.open)
  const changePanel = (next: (memory: typeof panelMemory) => typeof panelMemory) => {
    panelStore.change(panelFresh, next)
  }
  /** The terminals stand in the panel while it has their tab; the dock then stays empty. */
  const terminalInPanel = panelTerminal && panelMemory.tabs.includes('terminal')
  /** Set by showing a surface, cleared by shutting the panel: an overlay panel opens only when asked for. */
  const [surfaceShown, setSurfaceShown] = useState(false)
  /** What the panel shows when a file is not over it. */
  const panelSelected = fileTabs.active ? undefined : panelShown.active
  const selectedShown = (key: PanelKey) => surfaceShown && panelSelected === key
  const changesOpen = selectedShown('changes')
  const outputsOpen = selectedShown('outputs')
  const deliveryOpen = selectedShown('delivery')
  const browserOpen = selectedShown('browser')
  const filesOpen = selectedShown('files')
  const terminalPanelOpen = selectedShown('terminal')
  const filesVisible = !!fileTabs.active || filesOpen
  const terminalOpen = dockWanted && !terminalInPanel
  useLayoutEffect(() => {
    if (!terminalOpen || dockLimit < DOCK_MIN) {
      dockDragActiveRef.current = false
      dockDragHeightRef.current = null
      syncResizing()
    }
  }, [terminalOpen, dockLimit, syncResizing])
  useEndedSessionTabs(browserShell, snapshot, snapshot.device.dataScope === 'all' && snapshot.device.scopes.includes('view'))
  /** A local service the terminal asked to open in the 浏览器 tab. */
  const [browserRequest, setBrowserRequest] = useState<{ url?: string; tabId?: string; command?: BrowserPageCommand; nonce: number }>()
  /** Another terminal asked for from 「+」 while the terminals already stand in the panel. */
  const [terminalRequest, setTerminalRequest] = useState(0)
  const [changesTarget, setChangesTarget] = useState<ChangesPanelTarget>()
  const [folderNavigation, setFolderNavigation] = useState(0)
  const [outputsTarget, setOutputsTarget] = useState<OutputsPanelTarget>()
  // A session gone back to writes what the panel last counted in its first frame.
  const totalsKey = `${selectedId}\0${contextKey}\0${fileAuthority}`
  const [readTotals, setReadTotals] = useState(() => ({ key: totalsKey, totals: changesTotalsCache.get(totalsKey) }))
  if (readTotals.key !== totalsKey) setReadTotals({ key: totalsKey, totals: changesTotalsCache.get(totalsKey) })
  const changesTotals = readTotals.key === totalsKey ? readTotals.totals : undefined
  const setChangesTotals = useCallback(
    (totals: ChangeTotals | undefined) => {
      if (totals) changesTotalsCache.set(totalsKey, totals)
      else changesTotalsCache.delete(totalsKey)
      setReadTotals({ key: totalsKey, totals })
    },
    [totalsKey],
  )
  /**
   * The profile of the Agent in view, opened from its face or name (or a link to one of its sections): on wide windows
   * in the right panel's place, in turn with the panel's surfaces; on phones in a bottom sheet.
   */
  const [profile, setProfile] = useState<{ owner: string; section?: ProfileSection; nonce: number; prefill?: SchedulePrefill } | null>(null)
  const profileOwner =
    route.entry === 'agents'
      ? route.myAgent?.id !== 'new'
        ? route.myAgent?.id
        : undefined
      : route.entry === 'sessions'
        ? topicOwner(summary)
        : undefined
  const profileShown = !board && profile !== null && profile.owner === profileOwner ? profile : null
  const profileReadable = snapshot.device.dataScope === 'all' && access.scopes.has('view')
  const profilePresence = usePresence(profileShown !== null && profileReadable && !phone, MOTION.panelExit)
  const lastProfileRef = useRef<typeof profileShown>(null)
  if (profileShown && profileReadable && !phone) {
    lastProfileRef.current = profileShown
  } else if (
    !profileReadable
    || phone
    || board
    || (lastProfileRef.current
      && (lastProfileRef.current.owner !== profileOwner
        || (snapshot.customAgents !== undefined && !findAgent(snapshot, lastProfileRef.current.owner))))
  ) {
    lastProfileRef.current = null
  }
  const profileRetained =
    profileShown && profileReadable ? profileShown : profilePresence.leaving && profileReadable && !phone ? lastProfileRef.current : null
  // Another Agent in view lets the profile go: it opens again only when asked for.
  useEffect(() => {
    if (profile && profileOwner !== undefined && profile.owner !== profileOwner) setProfile(null)
  }, [profile, profileOwner])
  // Avoid retaining a deleted profile, or session evidence after a scope change or move to another computer.
  const profileAgent = profile ? findAgent(snapshot, profile.owner) : undefined
  const deletedOwner = !!profile && snapshot.customAgents !== undefined && !profileAgent
  const lostEvidence = profile?.section === 'evidence' && (!evidenceAllowed || !!profileAgent?.workComputer)
  useEffect(() => {
    if (deletedOwner || lostEvidence) setProfile(null)
  }, [deletedOwner, lostEvidence])
  /** The profile stands in the right panel's column beside a topic. */
  const profileColumn = profileShown !== null && route.entry === 'sessions' && !phone
  /** Tracks a file preview launched from 资料 › 资料库 so closing that last file returns smoothly to 资料库. */
  const fileFromProfile = useRef<string | null>(null)
  useLayoutEffect(() => {
    setSurfaceShown(false)
    lastFile.current = undefined
    fileFromProfile.current = null
    emptyAsked.current = false
    setInfoPage(false)
    setFileExpanded(false)
    setBrowserRequest(undefined)
    setChangesTarget(undefined)
    setOutputsTarget(undefined)
  }, [contextKey, fileAuthority])
  const storedSidebar = preferences.sidebar.width ?? SIDEBAR_DEFAULT
  // Projects, Agent profiles and rooms own their columns outside the session grid.
  const [inlinePanel, setInlinePanel] = useState<StageColumn>()
  const [stageColumn, setStageColumn] = useState<StageColumn>()
  const adjacent = remoteStageActive ? stageColumn : onStage ? inlinePanel : undefined
  const sidebarWidth = clampSidebar(storedSidebar, windowWidth, adjacent?.min, adjacent?.mainMin)
  // The window has one sidebar: a layer lays its title row out by whether this Mac's is open beside it.
  // The inbox supplies its own list beside the rail. Do not change the person's saved sidebar preference.
  const inboxRail = workbenchRail && !boardOnStage && !marketplace && !!(remoteStageActive ? computers.position?.inbox : route.inbox)
  const sidebarCollapsed = layer ? (frame?.sidebarShut ?? false) : sidebarShut || inboxRail
  // What stands left of the conversation: the open sidebar, or a tablet's rail.
  const panelLeft = layer
    ? (frame?.stageLeft ?? 0)
    : sidebarColumn && !sidebarCollapsed
      ? sidebarWidth
      : viewport === 'tablet'
        ? TABLET_RAIL
        : railWidth
  const homeInspector = hasStart && !phone && canBrowseDraftFiles && !pageUnderMarket.projectId && !pageUnderMarket.inbox
  const homeInspectorOpen = homeInspector && draftFilesOpen
  const showingChanges = panelSelected === 'changes'
  const showingFileDiff = fileTabs.active?.target.view === 'changes'
  const profileWidth = preferences.agentProfileWidth ?? PROFILE_DEFAULT
  const inspectorMin = profileColumn ? AGENT_PANEL_MIN : RIGHT_PANEL_MIN
  const panelWidth = profileColumn
    ? profileWidth
    : (preferences.rightPanel.width
      ?? (inspectedSubagentId
        ? RIGHT_PANEL_DEFAULT
        : homeInspector
          ? undefined
          : showingChanges || showingFileDiff
            ? changesPanelWidth(
                windowWidth,
                panelLeft,
                showingChanges ? (preferences.diffTree ?? (changesTotals?.files ?? 0) >= TREE_FROM_FILES) : false,
              )
            : !fileTabs.active && (panelSelected === undefined || panelSelected === 'overview')
              ? 400
              : undefined))
  const placed = placeRightPanel({
    windowWidth,
    min: inspectorMin,
    ...(panelWidth !== undefined ? { width: panelWidth } : {}),
    left: panelLeft,
  })
  const placement = inspectedSubagentId
    ? placed
    : homeInspector
      ? placed
      : !summary && !filesVisible
        ? null
        : !profileColumn && (!!fileTabs.active || panelSelected !== undefined) && fileExpanded
          ? { kind: 'page' as const }
          : profileColumn && placed.kind === 'page'
            ? null
            : placed
  const pageMode = placement?.kind === 'page'
  const hasRememberedSurface =
    !!summary
    && (!entries.includes('agents')
      || spaceOf(summary) === 'code'
      || (canBrowseFiles && summary.mode !== 'chat')
      || canViewChanges
      || canDeliver
      || canBrowser
      || offeredPanels.length > 0)
  const hasColumn = placement !== null && placement.kind !== 'page'
  const workspaceColumnOpen =
    hasColumn
    && !(findOpen && placement.kind === 'sheet')
    && (hasStart
      ? homeInspectorOpen
      : profileColumn
        || filesVisible
        || changesOpen
        || outputsOpen
        || deliveryOpen
        || browserOpen
        // Only remembered, visible surfaces reopen beside a conversation; floating panels wait for an explicit visit.
        || (!!summary
          && sessionPanelOpen
          && (panelPageOpen
            || (hasRememberedSurface
              && placement.kind === 'column'
              && ((!(profileOwner && profileReadable) && panelChoiceList.length > 0)
                || !!fileTabs.active
                || panelSelected !== undefined)))))
  const workspacePanelOpen = workspaceColumnOpen || (pageMode && panelPageOpen)
  const columnOpen = workspaceColumnOpen || (hasColumn && inspectedSubagentId !== null)
  // Keep the profile's layout stable until it has finished sliding out.
  const inspectorWidth =
    !workspacePanelOpen && profileRetained && route.entry === 'sessions'
      ? clampRightPanel(profileWidth, windowWidth, panelLeft, AGENT_PANEL_MIN)
      : placement !== null && placement.kind !== 'page'
        ? placement.width
        : RIGHT_PANEL_DEFAULT
  // What the docked quick chat takes from the stage, its gutters included; 0 while it is shut or a sheet.
  const [quickChatDock, setQuickChatDock] = useState(0)
  const quickChatBeside = route.entry === 'sessions' ? quickChatDock : 0
  const panelInset = panelLeft + quickChatInset(quickChatBeside, windowWidth - panelLeft)
  // Beside the conversation the panel widens only as far as the conversation keeps its minimum.
  const inspectorMax = rightPanelMax(windowWidth, panelInset, inspectorMin)
  const drawer = useDrawer({
    enabled: drawerMode,
    navigation,
    inertWhenOpen: [
      { ref: main, base: route.entry !== 'sessions' || route.start === true || board },
      { ref: titlebar, base: false },
      { ref: tabletRail, base: frameEntry !== 'sessions' && !marketplace },
      { ref: terminalDock, base: !terminalOpen || board || marketplace },
      { ref: marketFocus, base: !marketplace },
    ],
    shut: (sidebarCollapsed && !workbenchRail) || boardWindow,
  })
  useLayoutEffect(() => {
    const id = route.projectId
    if (!id || !catalog || routeRef.current.projectId !== id || catalog.workspaces.some(row => row.id === id)) return
    // A removal underneath settings, the board or another computer must not take the focus away.
    routeRef.current = { entry: 'sessions', start: true }
    updateRoute(routeRef.current)
    if (!onStage || underSettings || board || infoPage || drawer.open || projectEditor) return
    if (session.homeComposerState.block?.kind !== 'project-required') setToast({ tone: 'ok', text: COPY.projectRemoved })
    focusNextFrame(homeComposerRef)
  }, [
    route.projectId,
    catalog,
    onStage,
    underSettings,
    board,
    infoPage,
    drawer.open,
    projectEditor,
    session.homeComposerState.block?.kind,
    setToast,
  ])
  /** Where focus goes once the sidebar has opened or shut: after the drawer hook made the column usable or inert. */
  const focusAfterToggle = useRef<{ target: RefObject<HTMLElement | null>; shut: boolean } | null>(null)
  useEffect(() => {
    const pending = focusAfterToggle.current
    if (pending?.shut !== sidebarCollapsed) return
    focusAfterToggle.current = null
    pending.target.current?.focus({ preventScroll: true })
  }, [sidebarCollapsed])
  const saveSidebar = (patch: { width?: number | null; collapsed?: boolean }, options?: { deferNotify?: boolean }) => {
    const { width, ...rest } = preferences.sidebar
    const next = patch.width === null ? undefined : (patch.width ?? width)
    const collapsed = patch.collapsed ?? preferences.sidebar.collapsed
    // Mark data-sidebar-toggled BEFORE React commits data-sidebar so no child useLayoutEffect can resolve style mid-commit without the transition.
    if (collapsed !== preferences.sidebar.collapsed) appShell.current?.setAttribute('data-sidebar-toggled', '')
    setPreference(
      'sidebar',
      {
        ...rest,
        ...(next !== undefined ? { width: next } : {}),
        collapsed,
      },
      options,
    )
  }
  const openFile = useStableCallback((target: ContextFileOpenTarget, options?: { focus: false }) => {
    if (snapshot.catalog?.features?.filePreview !== true) return
    if (
      options?.focus === false
      && document.activeElement instanceof HTMLElement
      && document.activeElement.closest('.file-preview')
      && document.activeElement.closest('input,textarea,select,[contenteditable="true"]')
    )
      return
    if (!('sessionId' in target)) {
      if (route.start) {
        if (
          !canBrowseDraftFiles
          || !draftFileContext
          || draftFileContext.kind !== 'workspace'
          || target.workspaceId !== draftFileContext.workspaceId
          || target.harnessId !== draftFileContext.harnessId
        )
          return
        draftFileTabs.open(target)
        setDraftFilesOpen(true)
        return
      }
      if (
        !fileContext
        || fileContext.kind !== 'workspace'
        || target.workspaceId !== fileContext.workspaceId
        || target.harnessId !== fileContext.harnessId
      )
        return
      setRoute({ entry: 'sessions' })
      fileTabs.open(target)
      setInfoPage(true)
      return
    }
    setProfile(null)
    setRoute({ entry: 'sessions' })
    if (options?.focus !== false) setSubagentView(null)
    if (target.sessionId !== selectedId) choose(target.sessionId)
    const task = current?.summary.id === target.sessionId ? current.summary : snapshot.tasks.find(item => item.id === target.sessionId)
    const roots = task?.folders?.length ? task.folders : task?.cwd ? [{ id: 'default', path: task.cwd }] : []
    fileTabs.open(sessionFileTarget(target, roots))
    setInfoPage(true)
  })
  const openLibraryFile = useStableCallback((owner: string, target: ContextFileOpenTarget) => {
    fileFromProfile.current = owner
    openFile(target)
  })
  const toolDiffNonce = useRef(0)
  const openToolDiff = useStableCallback((target: ToolDiffTarget) => {
    if (!current) return
    const match = recordedFileHistory(current, target.messageId, target.diffIndex)
    if (!match) return
    const canPreview = match.insideRoot && snapshot.catalog?.features?.filePreview === true
    setSubagentView(null)
    toolDiffNonce.current += 1
    setProfile(null)
    setRoute({ entry: 'sessions' })
    if (placed.kind === 'sheet') setFindOpen(false)
    fileTabs.open(
      match.insideRoot
        ? { sessionId: current.summary.id, reference: match.history.path, rootId: match.history.root, view: 'changes' }
        : { sessionId: current.summary.id, reference: match.history.path, view: 'changes' },
      {
        diffFocus: {
          entryId: `${target.messageId}:${target.diffIndex}`,
          messageId: target.messageId,
          diffIndex: target.diffIndex,
          nonce: toolDiffNonce.current,
        },
        recordedOnly: !canPreview,
      },
    )
    setSurfaceShown(true)
    setFileExpanded(false)
    setInfoPage(true)
  })
  const offerFile = useStableCallback((target: ContextFileOpenTarget) => {
    fileTabs.offer(target)
  })
  // Measure the document's prospective panel, not the narrower overview currently on screen.
  const documentPlacement = placeRightPanel({
    windowWidth,
    left: panelLeft,
    ...(preferences.rightPanel.width !== undefined ? { width: preferences.rightPanel.width } : {}),
  })
  useAutoOpenOutputs({
    detail: current,
    available:
      snapshot.catalog?.features?.filePreview === true
      && (sidebarColumn || layer)
      && documentPlacement.kind !== 'page'
      && conversationVisible
      && !fileExpanded,
    width: documentPlacement.kind !== 'page' ? documentPlacement.width : 0,
    onOpen: openFile,
    onOffer: offerFile,
  })
  const restoreOrChooseProject = (workspaceId: string, explicit = true) => {
    if (!session.sessionDrafts.current.parkedProjects().includes(workspaceId)) {
      submission.updateChoice({ workspaceId, ...(explicit ? { projectSkipped: workspaceId === 'default' } : {}) })
      return
    }
    if (session.hasStartDraft()) setToast({ text: COPY.draftConflict, tone: 'error' })
    else if (!session.switchProjectDraft(workspaceId)) setToast({ text: COPY.blockedSwitch, tone: 'error' })
  }

  /**
   * 新会话 is the home with its input focused. It starts where the person is: in the open session's project, else as last
   * chosen. Without an intent the open session stays open under the home, with its draft, attachments and reading
   * position; an explicit action (a fork, a continuation) lets go of it and may replace the home's draft atomically.
   */
  const startNewDraft = (intent?: SessionSelectionIntent, afterSelect?: () => void, targetProject?: string) => {
    if (remoteStageActive) returnToLocalStage()
    // A creator's private folder is only for authoring; the ordinary draft keeps the project the person picked.
    const project =
      targetProject
      ?? (!intent && routeRef.current.projectId && !session.homeComposerState.newChoicesLocked
        ? routeRef.current.projectId
        : session.inputId === null || summary?.pluginCreation
          ? undefined
          : projectFor(catalog, summary))
    const keepDraft = !intent && session.hasStartDraft()
    const arrived = () => {
      if (!keepDraft) {
        submission.setFork(null)
        if (project && intent) submission.updateChoice({ workspaceId: project })
        else if (project && !session.homeComposerState.newChoicesLocked) restoreOrChooseProject(project, !!targetProject)
      }
      afterSelect?.()
      focusNextFrame(homeComposerRef)
    }
    if (intent) {
      // choose has already parked the source input; do not save its old render again while changing the route.
      choose(
        null,
        () => {
          showHome()
          arrived()
        },
        intent,
      )
      return
    }
    drawer.setOpen(false)
    if (!routeRef.current.start || routeRef.current.entry !== 'sessions' || routeRef.current.projectId || routeRef.current.inbox) {
      setRoute({ entry: 'sessions', start: true })
      // A draft too large to park keeps the person where they are.
      if (!routeRef.current.start) return
    }
    arrived()
  }
  /** 新会话: the start screen's input. Under 看板 it moves 对话 there without showing it (看板's 新建 hosts that input). */
  const startNew = useStableCallback(() => {
    const project = routeRef.current.projectId
    if (project && project !== choice.workspaceId && session.hasStartDraft() && session.canSwitchDraft()) switchToProjectDraft(project)
    else startNewDraft()
  })
  /** 新会话 asked for beside 看板 is the start page itself, not 看板's 新建. A draft that keeps its place keeps 看板 too. */
  const showStart = () => {
    if (routeRef.current.start && !routeRef.current.projectId && !routeRef.current.inbox) leaveStageBoard()
  }
  const visitHome = useStableCallback(() => {
    leaveStageBoard()
    showHome()
  })
  const startHere = useStableCallback(() => {
    startNew()
    showStart()
  })
  /**
   * 新会话 as the window's sidebar and rail offer it: on the computer in front, as its key does. A computer that lets
   * this Mac only look starts none; the session is then this Mac's.
   */
  const startOnStage = useStableCallback(() => {
    if (focusRemote && computerFocus) {
      const chosen = desktopComputers?.computers.find(c => c.hostId === computerFocus)
      if (!chosen || chosen.state !== 'online' || chosen.canRun === false) {
        setToast({ text: chosen && chosen.state !== 'online' ? openFailureText(chosen) : COPY.noRunHere, tone: 'error' })
        return
      }
      drawer.setOpen(false)
      computers.startOnComputer(computerFocus)
      return
    }
    if (computerFocus && computerFocus === ownHostId && !layer) {
      returnToLocalStage()
      startHere()
      return
    }
    const staged = remoteStageActive ? desktopComputers?.computers.find(item => item.hostId === computers.settledHostId) : undefined
    if (staged && staged.canRun !== false) {
      drawer.setOpen(false)
      computers.startOnComputer(staged.hostId)
    } else startHere()
  })
  /**
   * Phones: the open session slides back to the list (180ms), then is let go, and focus lands on its row; at once without
   * motion, or when the browser has already drawn the way back (its own edge swipe).
   */
  const back = (instant = false): void => {
    if (itemReturn) {
      returnToWorkItem()
      return
    }
    if (projectReturn || trailOrigin) {
      returnToProjectWork()
      return
    }
    const id = selectedId
    // Keep the page in place while its unsaved editor asks; only an accepted leave starts the exit animation.
    if (id !== null && requestLeave(id, () => back(instant))) return
    // A conversation in 我的 Agent goes back to its list, not to Code's list it is not on.
    const away = backRoute(summary, entries.includes('agents'))
    const arrive = () => {
      choose(null)
      if (away) {
        setRoute(away)
        return
      }
      requestAnimationFrame(() => {
        if (id !== null) document.querySelector<HTMLElement>(`#session-navigation [data-task-id="${CSS.escape(id)}"]`)?.focus()
      })
    }
    const wait = away ? 0 : popWait(instant)
    if (wait === 0) {
      arrive()
      return
    }
    setPopping(true)
    clearTimeout(popTimer.current)
    popTimer.current = setTimeout(arrive, wait)
  }
  // The confirmation dock opens the session that holds a confirmation back, from settings too.
  useEffect(
    () =>
      setSessionOpener(id => {
        setRoute({ entry: 'sessions' })
        choose(id, closeSettings)
      }, api.scope),
    [choose, closeSettings, api],
  )
  const openSettings = useStableCallback(
    (
      section?: SettingsSection,
      extra?: Pick<ShellRoute, 'providerId' | 'pluginId' | 'targetHostId' | 'agent' | 'addComputer' | 'manageComputer'>,
    ) => {
      // Settings is the window's, drawn by this Mac's shell over whatever is on stage, and opens on that computer.
      if (layer) {
        if (ownHostId) frame?.openSettings(section, ownHostId, extra)
        return
      }
      if (!workbenchRail && !marketplace && !remoteStageActive) leaveBoard()
      const targetHostId = extra?.targetHostId ?? (remoteStageActive ? computers.settledHostId : undefined)
      setSettings({ ...(section ? { section } : {}), ...extra, ...(targetHostId ? { targetHostId } : {}) })
    },
  )
  /** 会话 returns to the last open session. 设置 covers what is on stage without changing it; the other pages are this Mac's. */
  const goEntry = useStableCallback((entry: ShellEntry) => {
    if (entry === 'settings') {
      openSettings()
      return
    }
    returnToLocalStage()
    if (entry === 'marketplace') {
      openMarketplace()
      return
    }
    drawer.setOpen(false)
    leaveStageBoard()
    setRoute(entry === 'sessions' && routeRef.current.entry !== 'sessions' ? { entry, ...codePlace.current } : { entry })
  })
  /** Code and 我的 Agent: which one the shell is in, and the way to the other. */
  const { space: localSpace, goSpace: moveSpace } = useSpaces({
    snapshot,
    agents: entries.includes('agents'),
    route,
    setRoute,
    selectedId,
    selected: summary,
    choose,
    leave: () => {
      drawer.setOpen(false)
    },
  })
  const chatUnread = useChatUnread({
    snapshot,
    sessionId: sessionInFront ? selectedId : null,
    roomId: visibleRoomId,
    focused: appFocused,
    readAll: session.readAllChats,
  })
  const space = remoteStageActive ? (computers.position?.space ?? 'code') : localSpace
  // The list in the column. A list's button goes to its place (`goSpace`), and a place opened inside a list brings that
  // list; a page with a rail button of its own stands beside either list and moves neither.
  const [lens, moveLens] = useState<'code' | 'agents'>(() =>
    preferences.sidebarLens === 'collab' ? 'agents' : preferences.sidebarLens === 'projects' ? 'code' : space,
  )
  const setLens = useStableCallback((value: 'code' | 'agents') => {
    moveLens(value)
    const sidebar = value === 'code' ? 'projects' : 'collab'
    if (!layer && sidebar !== readPreferences().sidebarLens) setPreference('sidebarLens', sidebar)
  })
  const sidebarLens = agentsHere ? lens : 'code'
  const onRailPage = !remoteStageActive && railPage(pageUnderMarket)
  const locationKey = remoteStageActive
    ? [
        activeHostId,
        space,
        computers.position?.workspaceId,
        computers.position?.roomId,
        computers.position?.agentId,
        computers.position?.taskId,
      ].join(':')
    : [
        ownHostId,
        space,
        pageUnderMarket.entry,
        pageUnderMarket.projectId,
        pageUnderMarket.roomId,
        pageUnderMarket.myAgent?.id,
        !!pageUnderMarket.start,
        selectedId,
        onRailPage,
      ].join(':')
  const locationSeen = useRef(locationKey)
  useLayoutEffect(() => {
    // A remote stage may be provisional while it verifies that the destination still exists.
    if (computers.feedbackPending || locationSeen.current === locationKey) return
    // What 看板's 新建 does to the page under it is no visit: the list follows once that page is in front again.
    if (boardOnStage) return
    locationSeen.current = locationKey
    if (!onRailPage) moveLens(space)
  }, [space, locationKey, computers.feedbackPending, onRailPage, boardOnStage])
  // Quietly pre-warm the top recent sessions (and top rooms in 我的 Agent) once the person has engaged with this page
  // and the view settles calmly with no active streaming, strictly obeying `mayReadAhead` and yielding to hover/select.
  const [warmEngaged, setWarmEngaged] = useState(false)
  useEffect(() => {
    if (phone || warmEngaged) return undefined
    const engage = () => setWarmEngaged(true)
    window.addEventListener('pointermove', engage, { passive: true, once: true })
    window.addEventListener('keydown', engage, { passive: true, once: true })
    return () => {
      window.removeEventListener('pointermove', engage)
      window.removeEventListener('keydown', engage)
    }
  }, [phone, warmEngaged])
  const anyLive = useMemo(
    () =>
      snapshot.tasks.some(task => task.status === 'running')
      || (snapshot.agentRooms?.some(room => (room.activeSpeakers?.length ?? 0) > 0) ?? false),
    [snapshot.tasks, snapshot.agentRooms],
  )
  useFinishedReadAhead(
    snapshot.tasks,
    task =>
      !phone
      && warmEngaged
      && !remoteStageActive
      && !task.archived
      && !task.teamOf
      && (codeSession(task) || isPersonalChat(snapshot, task))
      && mayReadAhead(task, {
        privateVisible: session.privateVisible,
        view: access.legacy || access.scopes.has('view'),
        connected: connection === 'connected',
        selectedId,
      }),
    id => harness.warmAhead(id, true),
  )
  const idleWarmPlan = useMemo(() => {
    if (
      phone
      || !warmEngaged
      || route.projectId
      || route.inbox
      || !onStage
      || remoteStageActive
      || connection !== 'connected'
      || anyLive
      || (!selectedId && !route.roomId)
      || !(access.legacy || access.scopes.has('view'))
    ) {
      return { key: '', sessionIds: [] as string[], roomIds: [] as string[] }
    }
    const reader = {
      privateVisible: session.privateVisible,
      view: access.legacy || access.scopes.has('view'),
      connected: true,
      selectedId,
    }
    const byId = new Map(snapshot.tasks.map(task => [task.id, task] as const))
    const recentCode = snapshot.tasks
      .filter(task => !task.archived && !task.teamOf && codeSession(task) && mayReadAhead(task, reader))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(task => task.id)
    const recentChats =
      session.privateVisible && snapshot.agentChats
        ? Object.values(snapshot.agentChats)
            .flatMap(slot => {
              if (slot.state !== 'ready') return []
              const task = byId.get(slot.sessionId)
              return task && !task.archived && mayReadAhead(task, reader) ? [task] : []
            })
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map(task => task.id)
        : []
    const sessionIds = [
      ...new Set(
        space === 'agents'
          ? [...recentChats.slice(0, 3), ...recentCode.slice(0, 1)]
          : [...recentCode.slice(0, 3), ...recentChats.slice(0, 1)],
      ),
    ]
    const roomIds =
      space === 'agents' && session.privateVisible && readsAgents(snapshot) && snapshot.agentRooms?.length
        ? snapshot.agentRooms
            .filter(room => !room.archived && room.id !== route.roomId)
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 2)
            .map(room => room.id)
        : []
    return {
      key: `${snapshotAuthority(snapshot)}\0${space}\0${sessionIds.join(',')}\0${roomIds.join(',')}`,
      sessionIds,
      roomIds,
    }
  }, [
    phone,
    warmEngaged,
    route.projectId,
    route.inbox,
    onStage,
    remoteStageActive,
    connection,
    anyLive,
    access.legacy,
    access.scopes,
    session.privateVisible,
    selectedId,
    snapshot,
    space,
    route.roomId,
  ])
  const idleWarmRef = useRef({ snapshot, sessionIds: idleWarmPlan.sessionIds, roomIds: idleWarmPlan.roomIds })
  idleWarmRef.current = { snapshot, sessionIds: idleWarmPlan.sessionIds, roomIds: idleWarmPlan.roomIds }
  useEffect(() => {
    if (!idleWarmPlan.key) return undefined
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const pause = (ms: number) =>
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, ms)
      })
    timer = setTimeout(() => {
      void (async () => {
        const { sessionIds, roomIds } = idleWarmRef.current
        for (const id of sessionIds) {
          if (cancelled || document.visibilityState !== 'visible') return
          if (harness.hasWarmDetail(id)) continue
          await harness.warmAhead(id)
          if (cancelled) return
          await pause(150)
        }
        if (cancelled || document.visibilityState !== 'visible') return
        const latest = idleWarmRef.current.snapshot
        if (!readsAgents(latest)) return
        for (const roomId of roomIds) {
          if (cancelled || document.visibilityState !== 'visible') return
          const summary = latest.agentRooms?.find(room => room.id === roomId)
          if (summary && !summary.archived) prefetchAgentRoom(api, latest.device.id, roomId, summary)
          await pause(150)
        }
      })()
    }, 1200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [idleWarmPlan.key, harness.warmAhead, harness.hasWarmDetail, api])
  const { external, markExternalUnread } = useExternalNavigation(
    snapshot,
    (space === 'agents' || sidebarLens === 'agents') && connection === 'connected',
    appFocused && sessionInFront && !harness.cachedDetail && !harness.retainedDetail && connection === 'connected'
      ? current?.summary.id
      : undefined,
  )
  const focusSpace = useSpaceFocus()
  const goSpace = useStableCallback((target: 'code' | 'agents', source: 'switch' | 'command' = 'switch') => {
    setLens(target)
    if (
      remoteStageActive
      && activeHostId
      && desktopComputers?.computers.some(item => item.hostId === activeHostId && item.directoryVersion && item.agents)
    ) {
      if (source === 'command') focusSpace(target)
      navigateComputer(activeHostId, { kind: 'space', space: target })
      return
    }
    returnToLocalStage()
    focusSpace(source === 'command' ? target : undefined)
    leaveStageBoard()
    moveSpace(target)
  })
  // Code ⇄ 我的 Agent shares one persistent sidebar and keeps lists/pages mounted, so switching is instant with no
  // opacity-0 blink; 对话 ⇄ 看板 cross-fades the window via `showView` only where 看板 covers it.
  const focusStage = () => {
    const page = appShell.current?.querySelector<HTMLElement>(
      preferences.workView === 'board'
        ? '.board-surface'
        : route.entry === 'agents'
          ? '.agents-page'
          : route.entry === 'apps'
            ? '.apps-page'
            : route.start
              ? '.workbench-home'
              : 'main.workspace',
    )
    if (!page) return
    // The page is a region, not a control: it takes the keys without joining the tab order or drawing a ring.
    if (!page.hasAttribute('tabindex')) page.tabIndex = -1
    page.dataset.layoutFocus = ''
    page.focus({ preventScroll: true })
  }
  // 对话 ⇄ 看板 keeps the focus where it can stay. Focus that stood on what the other view hides (a sidebar row, a card)
  // has nowhere to stay: it lands on the view itself, never on the document.
  const shownView = useRef(preferences.workView)
  const layoutFocus = useRef<Element | null>(null)
  useEffect(() => {
    const focused = (event: FocusEvent) => {
      layoutFocus.current = event.target instanceof Element ? event.target : null
    }
    const left = (event: FocusEvent) => {
      if (event.relatedTarget !== null || !document.hasFocus()) return
      // A control taken away with 看板 loses the focus while the page changes: the effect below still has to find it.
      queueMicrotask(() => {
        if (layoutFocus.current === event.target) layoutFocus.current = null
      })
    }
    layoutFocus.current = document.activeElement
    document.addEventListener('focusin', focused)
    document.addEventListener('focusout', left)
    return () => {
      document.removeEventListener('focusin', focused)
      document.removeEventListener('focusout', left)
    }
  }, [])
  useLayoutEffect(() => {
    if (shownView.current === preferences.workView) return
    shownView.current = preferences.workView
    const before = layoutFocus.current
    const frame = appShell.current
    if (!frame || !(before instanceof HTMLElement) || before === document.body || document.querySelector('dialog[open]')) return
    const lost = !before.isConnected || !before.checkVisibility({ visibilityProperty: true }) || before.closest('[inert]') !== null
    if (!lost) {
      if (document.activeElement !== before) before.focus({ preventScroll: true })
      return
    }
    focusStage()
  }, [preferences.workView, route.entry, route.start])
  // The control of a project page that led here went with that page, so the page in front takes the keys. The way back over
  // a session takes them itself.
  useLayoutEffect(() => {
    if (liveTrail && !trailOrigin && !phone && document.activeElement === document.body) focusStage()
  }, [liveTrail, trailOrigin, phone])
  /**
   * A place chosen by its key or the menu bar: once it is drawn, focus lands on its primary (新会话 or 委托…) where that is
   * in sight, else on the place's own button, so it never drops to the page.
   */
  const keyToSpace = (target: 'code' | 'agents') => {
    if (target === 'agents' && !entries.includes('agents')) return
    goSpace(target, 'command')
  }
  // The desktop app's menu bar goes to a place as the keys do; the page says it can only where the Host has 我的 Agent.
  const showSpace = useStableCallback(keyToSpace)
  const spacesHere = entries.includes('agents')
  useEffect(() => (spacesHere ? windowShell?.spaces?.onShow(showSpace) : undefined), [showSpace, spacesHere, windowShell])
  // The list and its shortcuts share the same order even when local storage is blocked.
  const orderKey = projectOrderKey(api, snapshot.device.id)
  const [projectOrder, setProjectOrder] = useState(() => readShelfIds(orderKey))
  const reorderProjects = useCallback(
    (ids: string[]) => {
      setProjectOrder(ids)
      storageSet(orderKey, JSON.stringify(ids))
    },
    [orderKey],
  )
  /** The sessions the keys step through: the place's own, as its list draws them; all of them where there is one place. */
  const listSpace = entries.includes('agents')
    ? space === 'agents'
      ? { space, filter: agentsFilter, expanded: agentsExpanded }
      : { space }
    : {}
  /**
   * The rows the keys step through. In 我的 Agent they are the roster's: each Agent's topics in turn; under 已归档, the
   * archived ones.
   */
  const steppedRows = () => {
    if (entries.includes('agents') && space === 'agents' && agentsFilter !== 'archived')
      return conversationRows(rosterTopics(rosterRows(snapshot)), external.bySession, selectedId)
    return listedSessions(snapshot.tasks, catalog?.workspaces, {
      filter,
      search: phone ? search : '',
      folded: readFolded(shelvesKey(api, snapshot.device.id)),
      projectTree: !phone,
      pinOrder: codePins.order,
      separateInbox: phone,
      projectItems: !phone || catalog?.projectFolders ? snapshot.items : undefined,
      projectOrder,
      teams: snapshot.teams,
      layout: readPreferences().sessionLayout,
      sort: readPreferences().sessionSort,
      selectedId,
      ...listSpace,
    })
  }
  /**
   * The explicit chat command opens the Agent last spoken with, its input ready. Its chat opens as any opening
   * of it does, a new one or the one the Host keeps. With no Agent yet it opens the creation page.
   */
  const delegate = () => {
    const id = defaultAddressee(rosterRows(snapshot), topicOwner(latestPersonalChat(snapshot).recent))
    if (!id) {
      openMyAgent({ id: 'new' })
      return
    }
    askDelegateFocus()
    openMyAgent({ id })
  }
  /**
   * 我的 Agent opens its Host-selected chat. The first-message page also holds this device's unconfirmed receipt.
   */
  const openMyAgent = (target?: MyAgentTarget, here = false) => {
    if (!here && target?.id === 'new' && !target.template && (focusRemote || (!computerFocus && remoteStageActive))) {
      const staged = desktopComputers?.computers.find(item => item.hostId === (computerFocus ?? computers.settledHostId))
      if (staged && staged.state === 'online' && staged.canRun && staged.agents) {
        drawer.setOpen(false)
        navigateComputer(staged.hostId, { kind: 'new-agent' })
        return
      }
      if (focusRemote) {
        setToast({ text: staged && staged.state !== 'online' ? openFailureText(staged) : COPY.noRunHere, tone: 'error' })
        return
      }
    }
    // 总览 (no target) is the unified cross-host overview on Mac; opening a local Agent returns to this Mac's stage.
    if (target === undefined || remoteStageActive) returnToLocalStage()
    drawer.setOpen(false)
    const opening = openAgent(target, snapshot)
    const owner = opening.kind === 'topic' ? opening.owner : opening.target?.id !== 'new' ? opening.target?.id : undefined
    if (owner && opening.section) setProfile(previous => ({ owner, section: opening.section, nonce: (previous?.nonce ?? 0) + 1 }))
    if (opening.kind === 'topic' && (target?.tab || delegation.pendingFor(opening.owner) === null)) {
      if (opening.sessionId !== selectedId) choose(opening.sessionId)
      // Entering a Personal Agent chat always lands at the latest message on Frame 0 (like real IM).
      reading.show(opening.sessionId)
      // Its session may be the one already selected under 看板, which `choose` was then not asked for.
      leaveStageBoard()
      setRoute({ entry: 'sessions' })
      return
    }
    const page = opening.kind === 'topic' ? { id: opening.owner } : opening.target
    setRoute({ entry: 'agents', ...(page ? { myAgent: page } : {}) })
  }
  const projectWorkRecipients = useMemo(() => {
    if (!projectBrowserVisible || !projectWorkAllowed || !access.scopes.has('run') || connection !== 'connected') return []
    if (catalog?.features?.projectSessionLookup !== true || !catalog.workspaces.some(project => project.id !== 'default')) return []
    const chats = new Map<string, NonNullable<typeof summary>>()
    for (const task of snapshot.tasks) {
      const id = topicOwner(task)
      if (id && isPersonalChat(snapshot, task)) chats.set(id, task)
    }
    const recipients: { id: string; name: string }[] = []
    for (const agent of listedAgents(snapshot) ?? []) {
      if (agent.available && projectQueryAvailable(snapshot, agent.id, chats.get(agent.id), agent))
        recipients.push({ id: agent.id, name: agent.name })
    }
    return recipients.toSorted((a, b) => (chats.get(b.id)?.updatedAt ?? '').localeCompare(chats.get(a.id)?.updatedAt ?? ''))
  }, [projectBrowserVisible, projectWorkAllowed, access, connection, snapshot, catalog])
  const pushedDraft = useRef<string | null>(null)
  /**
   * Puts `text` in the draft of `owner`'s fixed chat and opens it, never sending: the first message's draft while the chat
   * is empty, after what the open chat's input holds otherwise.
   */
  const fillAgentDraft = useStableCallback((owner: string, text: string, onFilled?: () => void) => {
    if (connection !== 'connected' || !access.scopes.has('run')) return
    const chat = personalChat(snapshot, owner)
    if (!chat || chat.state === 'starting') return
    if (chat.state === 'empty') {
      if (delegation.isBusy(owner)) return
      if (!newTopicShowing(routeRef.current, owner)) openMyAgent({ id: owner })
      if (newTopicShowing(routeRef.current, owner)) {
        setAgentDraftSeed({ owner, text, scope: firstChatDrafts })
        onFilled?.()
      }
      return
    }
    if (chat.state !== 'ready' || submission.isTargetBusy(`session:${chat.sessionId}`)) return
    if (selectedId === chat.sessionId && conversationVisible) {
      submission.setDraft(previous => fillDraft(previous, text))
      onFilled?.()
      focusNextFrame(composerRef)
    } else {
      choose(
        chat.sessionId,
        () => {
          onFilled?.()
          if (phone) pushedDraft.current = chat.sessionId
          else if (!coarse) focusNextFrame(composerRef)
        },
        { appendDraft: text },
      )
    }
  })
  const askAgentAboutProject = useStableCallback(
    (owner: string, projectId: string, scope: ProjectQueryScope = { filter: 'recent', recentRange: 'day' }) => {
      if (connection !== 'connected' || !projectWorkAllowed || !access.scopes.has('run') || !projectWorkIndex) return
      const project = projectWorkIndex.projects.get(projectId)
      const chat = personalChat(snapshot, owner)
      if (!project || !chat || chat.state === 'starting') return
      const agent = findAgent(snapshot, owner)
      const target = chat.state === 'ready' ? snapshot.tasks.find(task => task.id === chat.sessionId) : undefined
      if (!projectQueryAvailable(snapshot, owner, target, agent)) return
      fillAgentDraft(owner, projectQuestion(project, projectWorkIndex, hostNow(api), scope))
    },
  )
  const canContinueCodeQuestion = useStableCallback((owner: string): boolean => {
    if (
      connection !== 'connected'
      || !conversationVisible
      || !projectWorkAllowed
      || !access.scopes.has('run')
      || snapshot.device.status !== 'active'
      || !selectedId
      || selectedId !== current?.summary.id
      || summary?.id !== selectedId
      || !codeSession(summary)
      || summary.archived
      || summary.origin
      || summary.pluginCreation
      || !catalog?.features?.sideQuestions
    )
      return false
    const agent = findAgent(snapshot, owner)
    if (!agent?.available || agent.workComputer) return false
    const slot = personalChat(snapshot, owner)
    if (slot?.state === 'empty') return agent.harnessId === 'standard' && !delegation.isBusy(owner)
    if (slot?.state !== 'ready') return false
    if (submission.isTargetBusy(`session:${slot.sessionId}`)) return false
    const target = snapshot.tasks.find(task => task.id === slot.sessionId)
    return (
      !!target
      && topicOwner(target) === owner
      && target.harnessId === 'standard'
      && !target.archived
      && !target.forkOf
      && !target.imported
      && !target.permissionDrift
    )
  })
  const codeQuestionKey = useStableCallback((owner: string) => {
    const slot = personalChat(snapshot, owner)
    return JSON.stringify([
      snapshot.instanceId,
      snapshot.device.id,
      selectedId,
      owner,
      slot?.state,
      slot?.state === 'ready' && slot.sessionId,
    ])
  })
  const continueCodeQuestion = useStableCallback((owner: string, text: string): boolean => {
    if (!text.trim() || !canContinueCodeQuestion(owner)) return false
    const key = codeQuestionKey(owner)
    if (
      selectedId
      && requestLeave(selectedId, () => {
        if (activeFirstChatDrafts() === firstChatDrafts && codeQuestionKey(owner) === key) continueCodeQuestion(owner, text)
      })
    )
      return false
    const slot = personalChat(snapshot, owner)
    if (slot?.state === 'empty') {
      openMyAgent({ id: owner })
      if (!newTopicShowing(routeRef.current, owner)) return false
      setAgentDraftSeed({ owner, text, scope: firstChatDrafts, fromCode: true })
      return true
    }
    if (slot?.state !== 'ready') return false
    let opened = false
    choose(
      slot.sessionId,
      () => {
        opened = true
        focusNextFrame(composerRef)
      },
      { appendDraft: previous => appendCodeQuestion(previous, text) },
    )
    return opened
  })
  const openProjectSession = useStableCallback((source: ProjectSessionSource, control: HTMLButtonElement, anchor?: string): void => {
    if (connection !== 'connected' || !projectView || !projectWorkIndex || !control.isConnected) return
    const task = projectSourceTask(projectWorkIndex, source)
    if (!task) return
    if (selectedId && selectedId !== task.id && requestLeave(selectedId, () => openProjectSession(source, control, anchor))) return
    let origin: NonNullable<typeof projectVisit>['origin']
    if (anchor && conversationVisible && mentionSource && selectedId) {
      const body = reading.containerRef.current
      const card = control.closest<HTMLElement>('.project-work-sources')
      if (!body || !card || !body.contains(card)) return
      origin = {
        kind: 'chat',
        owner: mentionSource,
        sessionId: selectedId,
        anchor,
        offset: card.getBoundingClientRect().top - body.getBoundingClientRect().top,
      }
    } else if (!anchor && projectBrowserVisible) {
      origin = { kind: 'overview', scrollTop: control.closest('.ui-dialog-body')?.scrollTop ?? 0 }
    } else return
    const retain = () => setProjectVisit({ target: source, origin, phase: 'target' })
    const approval = projectWorkDecisions.get(task.id)
    if (approval && !session.stopping.has(task.id)) session.openApproval(task.id, approval.id, retain)
    else choose(task.id, retain)
  })
  const openAgentSession = useStableCallback(
    (sessionId: string, control: HTMLElement, destination: 'request' | 'session' | { messageId: string } = 'request') => {
      if (!projectWorkAllowed || !control.isConnected) return
      const task = snapshot.tasks.find(item => item.id === sessionId)
      if (!task) return
      const pane = control.closest('.agent-wb-scroll')
      const owner = route.myAgent?.id
      const teamId = control.closest<HTMLElement>('[data-agent-team]')?.dataset.agentTeam
      let origin: NonNullable<typeof projectVisit>['origin'] | undefined
      const roster = control.closest('.agent-roster')
      const agentsHome = control.closest<HTMLElement>('.agents-home')
      if (roster) {
        // A page may still have an unrelated Code session selected underneath it.
        const source = route.entry === 'agents' ? route.myAgent : conversationVisible ? selectedId : undefined
        const agent = typeof source === 'string' ? topicOwner(snapshot.tasks.find(item => item.id === source)) : source?.id
        if (!source || !agent || !agentActiveCode(snapshot, agent).some(item => item.task.id === sessionId)) return
        origin = {
          kind: 'roster',
          owner: agent,
          source,
          scope: sessionListScope,
          drawer: drawer.open,
          scrollTop: roster.closest('.space-list')?.scrollTop ?? 0,
          paneTop: appShell.current?.querySelector('.agent-wb-scroll')?.scrollTop ?? 0,
        }
      } else if (pane && owner && route.entry === 'agents') {
        const handoffId = control.closest<HTMLElement>('[data-delegated-handoff]')?.dataset.delegatedHandoff
        origin = {
          kind: 'workbench',
          owner,
          work: route.myAgent?.work,
          scrollTop: pane.scrollTop,
          ...(teamId ? { teamId } : {}),
          ...(handoffId ? { handoffId } : {}),
        }
      } else if (agentsHome && route.entry === 'agents' && control.dataset.delegatedSession === sessionId) {
        const scroller = agentsHome.closest('.settings-scroll') ?? agentsHome
        // A row inside 「更多」 is hidden once the page is drawn again with the fold shut: the way back opens it.
        const more = !!control.closest('[data-group="more"]')
        origin = { kind: 'agents-home', scope: sessionListScope, scrollTop: scroller.scrollTop, more }
      } else if (conversationVisible && mentionSource && selectedId && control.closest('.handoff-delegated, .agent-batch-card')) {
        origin = { kind: 'chat', owner: mentionSource, sessionId: selectedId }
      }
      const retain = () => {
        const batch = control.closest<HTMLElement>('[data-agent-batch-id]')?.dataset.agentBatchId
        if (origin)
          setProjectVisit({
            origin,
            target: { sessionId, projectId: task.workspaceId ?? 'default' },
            phase: 'target',
            ...(batch ? { batch } : {}),
          })
        if (typeof destination === 'object') {
          setSearchTarget({ sessionId, messageId: destination.messageId })
          reading.show(sessionId, destination.messageId)
        }
      }
      const approval = destination === 'request' && snapshot.approvals.find(item => item.sessionId === sessionId)
      if (approval && !session.stopping.has(sessionId)) session.openApproval(sessionId, approval.id, retain)
      else choose(sessionId, retain)
    },
  )
  /** The nearest place on the trail comes back in front; the rest of the trail leads on from there. */
  const returnAlongTrail = useStableCallback((): void => {
    if (!liveTrail || !trailOrigin) return
    if (inConversation && selectedId && requestLeave(selectedId, returnAlongTrail)) return
    const rest = trailAt(liveTrail, trailOrigin)
    if (trailOrigin.kind === 'session') {
      choose(trailOrigin.id, () => setTrail(rest))
      return
    }
    if (trailOrigin.kind === 'project') returnToProject(trailOrigin.route)
    else if (trailOrigin.kind === 'room') openAgentRoom(trailOrigin.id)
    else if (trailOrigin.kind === 'schedules') openAgentSchedules()
    else openMyAgent({ id: trailOrigin.id })
    // An input that could not be put away keeps the person here, and the way back with them.
    if (trailOrigin.kind !== 'project' || routeRef.current === trailOrigin.route) setTrail(rest)
  })
  /**
   * The ways out of a project page, and out of a place it led to. Each opens its place as the shell's function of the same
   * name does and keeps the way back; from anywhere else it keeps none.
   */
  const keepTrail = (at: TrailStop) => {
    const page = routeRef.current
    const next = extendTrail(liveTrail, page.entry === 'sessions' && page.start ? page : undefined, at, sessionListScope)
    return () => {
      if (!next) return
      setTrail(next)
      setItemVisit(undefined)
    }
  }
  const leaveToSession: typeof choose = useStableCallback((id, afterSelect, intent) => {
    const keep = id === null ? undefined : keepTrail({ kind: 'session', id })
    choose(
      id,
      () => {
        afterSelect?.()
        keep?.()
      },
      intent,
    )
  })
  const leaveToRoom: typeof openAgentRoom = useStableCallback((roomId, roomDecision, focusMessageId) => {
    const keep = keepTrail({ kind: 'room', id: roomId })
    openAgentRoom(roomId, roomDecision, focusMessageId)
    keep()
  })
  const leaveToAgent: typeof openMyAgent = useStableCallback((target, here) => {
    const keep = target && target.id !== 'new' ? keepTrail({ kind: 'agent', id: target.id }) : undefined
    openMyAgent(target, here)
    keep?.()
  })
  const leaveToAgentDraft: typeof fillAgentDraft = useStableCallback((owner, text, onFilled) => {
    const keep = keepTrail({ kind: 'agent', id: owner })
    fillAgentDraft(owner, text, () => {
      onFilled?.()
      keep()
    })
  })
  const leaveToSchedules = useStableCallback(() => {
    const keep = keepTrail({ kind: 'schedules', id: '' })
    openAgentSchedules()
    keep()
  })
  const [leaving] = useState(() => ({
    choose: leaveToSession,
    openAgentRoom: leaveToRoom,
    openMyAgent: leaveToAgent,
    fillAgentDraft: leaveToAgentDraft,
    openAgentSchedules: leaveToSchedules,
  }))
  const returnToProjectWork = useStableCallback((): void => {
    if (!projectReturn) {
      returnAlongTrail()
      return
    }
    const restore = () => setProjectVisit({ ...projectReturn, phase: 'returning' })
    if (selectedId && requestLeave(selectedId, returnToProjectWork)) return
    const { origin } = projectReturn
    if (origin.kind === 'chat') return choose(origin.sessionId, restore)
    if (origin.kind === 'roster') {
      if (typeof origin.source === 'string') return choose(origin.source, restore)
      openMyAgent(origin.source)
    } else if (origin.kind === 'workbench') {
      const { owner, work } = origin
      openMyAgent({ id: owner, tab: 'home', ...(work ? { work } : {}) })
    } else if (origin.kind === 'agents-home') openMyAgent()
    else setProjectBrowserOpen(true)
    restore()
  })
  useLayoutEffect(() => {
    if (!restoringProject) return undefined
    const { origin, target } = restoringProject
    if (restoringProject.batch && agentBatches.loading) return undefined
    if (origin.kind === 'chat' && (!conversationVisible || selectedId !== origin.sessionId || current?.summary.id !== selectedId))
      return undefined
    if (origin.kind === 'chat' && origin.anchor) {
      // Its turn may be in older history than the newest pages read: those are read first, then this runs again.
      if (awaitingHistory(current, [origin.anchor])) return undefined
      requestTranscriptRow(origin.anchor)
    }
    if (origin.kind === 'chat' && restoringProject.batch) {
      const prompt = agentBatches.rows.find(row => row.id === restoringProject.batch)?.sourceMessageId
      if (prompt && awaitingHistory(current, [prompt])) return undefined
      if (prompt) requestTranscriptRow(prompt)
    }
    const frame = requestAnimationFrame(() => {
      const selector = `[data-project-session-link="${CSS.escape(target.sessionId)}"]`
      if (origin.kind === 'roster') {
        const agentsPane = appShell.current?.querySelector('.agents-page')
        const source = typeof origin.source === 'string' || (!drawerMode && !phone) ? navigation.current : agentsPane
        const name = source?.querySelector<HTMLElement>(`[data-agent-id="${CSS.escape(origin.owner)}"]`)
        const row = name?.closest('.agent-row')
        const sidebar = row?.closest('.space-list')
        const pane = agentsPane?.querySelector('.agent-wb-scroll')
        if (pane) pane.scrollTop = origin.paneTop
        if (sidebar) sidebar.scrollTop = origin.scrollTop
        const focus = row?.querySelector<HTMLElement>('.agent-live-toggle') ?? name
        if (origin.drawer && drawerMode && !phone) drawer.show(focus)
        else focus?.focus({ preventScroll: true })
        focus?.scrollIntoView({ block: 'nearest' })
      } else if (origin.kind === 'workbench') {
        const pane = appShell.current?.querySelector<HTMLElement>('.agent-wb-scroll')
        if (pane) pane.scrollTop = origin.scrollTop
        const section = origin.teamId
          ? pane?.querySelector<HTMLElement>(`[data-agent-team="${CSS.escape(origin.teamId)}"]`)
          : origin.handoffId
            ? pane?.querySelector<HTMLElement>(`[data-delegated-handoff="${CSS.escape(origin.handoffId)}"]`)
            : pane
        const row = section?.querySelector<HTMLElement>(`[data-agent-session="${CSS.escape(target.sessionId)}"]`)
        const focus =
          row
          ?? pane?.querySelector<HTMLElement>('[aria-checked="true"]')
          ?? appShell.current?.querySelector<HTMLElement>('.agent-view-switch [aria-checked="true"]')
        focus?.focus({ preventScroll: true })
        focus?.scrollIntoView({ block: 'nearest' })
      } else if (origin.kind === 'agents-home') {
        const home = appShell.current?.querySelector<HTMLElement>('.agents-page:not([inert]) .agents-home')
        if (home) {
          const scroller = home.closest('.settings-scroll') ?? home
          scroller.scrollTop = origin.scrollTop
          // If this request was handled, land on the page, never another request's decision buttons.
          const row = home.querySelector<HTMLElement>(`[data-delegated-session="${CSS.escape(target.sessionId)}"]`)
          const focus = row ?? home
          if (!row && !home.hasAttribute('tabindex')) home.tabIndex = -1
          focus.focus({ preventScroll: true })
          row?.scrollIntoView({ block: 'nearest' })
        }
      } else if (origin.kind === 'overview') {
        const section = document.querySelector<HTMLElement>('.code-project-browser .project-work')
        const scroller = section?.closest<HTMLElement>('.ui-dialog-body')
        if (scroller) scroller.scrollTop = origin.scrollTop
        const trigger = section?.querySelector<HTMLButtonElement>(selector)
        const input = trigger && !trigger.disabled ? trigger : section?.querySelector<HTMLElement>('.project-work-project')
        input?.focus({ preventScroll: true })
      } else if (origin.anchor) {
        const card = reading.contentRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(origin.anchor)}"]`)
        const trigger = card?.querySelector<HTMLButtonElement>(selector)
        if (card) {
          reveal(origin.anchor, origin.offset, true)
          const focus = trigger ?? card
          focus.focus({ preventScroll: true })
        } else composerRef.current?.focus({ preventScroll: true })
      } else {
        const trigger = restoringProject.batch
          ? appShell.current?.querySelector<HTMLElement>(
              `[data-agent-batch-id="${CSS.escape(restoringProject.batch)}"] [data-agent-session="${CSS.escape(target.sessionId)}"]`,
            )
          : appShell.current?.querySelector<HTMLElement>(`.handoff-delegated [data-delegated-session="${CSS.escape(target.sessionId)}"]`)
        const focus = trigger ?? appShell.current?.querySelector<HTMLElement>('.agent-request-summary') ?? composerRef.current
        focus?.focus({ preventScroll: true })
        trigger?.scrollIntoView({ block: 'nearest' })
      }
      setProjectVisit(undefined)
    })
    return () => cancelAnimationFrame(frame)
  }, [
    restoringProject,
    agentBatches.loading,
    agentBatches.rows,
    conversationVisible,
    selectedId,
    current,
    reading.contentRef,
    composerRef,
    reveal,
    navigation,
    drawer.show,
    drawerMode,
    phone,
  ])
  const consumeAgentDraftSeed = useStableCallback((owner: string) => {
    if (agentDraftSeed?.owner === owner) setAgentDraftSeed(undefined)
  })
  const showComputerDestination = useStableCallback((agentId?: string, draftText?: string) => {
    if (!agentId) {
      if (draftText) session.receiveStartDraft(draftText)
      showHome()
      return
    }
    closeSettings()
    openMyAgent({ id: agentId })
  })
  useEffect(() => windowShell?.computers?.subscribeStart?.(showComputerDestination), [showComputerDestination, windowShell])
  /**
   * The profile of the Agent in view, at a section; again on the same section brings it back to the top. `prefill` opens
   * the schedule editor filled in from a schedule proposal.
   */
  const openProfile = useStableCallback((owner: string, section?: ProfileSection, prefill?: SchedulePrefill) => {
    fileFromProfile.current = null
    // The receipt moves focus into a specific memory. Escape should come back to that turn.
    if (typeof section === 'object' && section.memoryId) {
      panelReturn.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
    }
    setProfile(previous => ({ owner, ...(section ? { section } : {}), ...(prefill ? { prefill } : {}), nonce: (previous?.nonce ?? 0) + 1 }))
  })
  /** Restore focus to the matching control when available, including after a change of viewport. */
  const closeProfile = useStableCallback(() => {
    fileFromProfile.current = null
    setProfile(null)
    if (!phone && route.entry === 'sessions') {
      lastFile.current = fileTabs.active?.id
      setSurfaceShown(false)
      fileTabs.select(undefined)
      setFileExpanded(false)
      setColumnOpen(false)
      setInfoPage(false)
    }
    const back = panelReturn.current
    panelReturn.current = null
    returnFocus(() => (back?.isConnected ? back : undefined) ?? visibleProfileButton('button.agent-frame-who'))
  })
  const toggleProfile = useStableCallback((owner: string) => {
    if (profileShown) {
      closeProfile()
      return
    }
    if (!phone && route.entry === 'sessions' && placed.kind === 'sheet') setFindOpen(false)
    openProfile(owner)
  })
  const handleAgentDeleted = useStableCallback((agentId: string, notice?: string) => {
    dropAgent(agentId)
    evictAgentData(api, agentId)
    discardAttachmentTray(api, `topic:${agentId}`)
    setProfile(current => (current?.owner === agentId ? null : current))
    if (routeRef.current.entry === 'agents' && routeRef.current.myAgent?.id === agentId) {
      replaceRoute({ entry: 'agents' })
    }
    if (notice) setToast({ text: notice, tone: 'error' })
    void refresh()
  })
  /** 全部对话: every topic of 我的 Agent grouped by its Agent; `archived` opens it on the archived ones. */
  const openAgentTopics = (archived = false) => {
    returnToLocalStage()
    drawer.setOpen(false)
    setAgentsFilter(archived ? 'archived' : 'all')
    setRoute({ entry: 'agents', topics: true })
  }
  /** 定时任务: every Agent's schedules grouped by its Agent. */
  const openAgentSchedules = () => {
    returnToLocalStage()
    drawer.setOpen(false)
    setRoute({ entry: 'agents', schedules: true })
  }
  /** 聊天室: an open Agent Chat Room inside 我的 Agent. */
  const openAgentRoom = (roomId: string, roomDecision?: ShellRoute['roomDecision'], focusMessageId?: string) => {
    if (remoteStageActive) returnToLocalStage()
    closeSettings()
    leaveBoard()
    drawer.setOpen(false)
    setInfoPage(false)
    if (
      (roomDecision && !snapshot.agentRooms?.some(room => room.id === roomId && !room.archived))
      || !readsAgents(snapshot)
      || !access.scopes.has('view')
    ) {
      setToast({ text: COPY.roomUnavailable, tone: 'error' })
      return
    }
    const roomFocus =
      focusMessageId && focusMessageId.startsWith('rmsg_') ? { messageId: focusMessageId, seq: (roomFocusSeq.current += 1) } : undefined
    setRoute({
      entry: 'agents',
      roomId,
      ...(roomDecision ? { roomDecision } : {}),
      ...(roomFocus ? { roomFocus } : {}),
    })
  }
  /** 应用, at a page or at the list. */
  const openApp = useStableCallback((target?: AppTarget) => {
    returnToLocalStage()
    drawer.setOpen(false)
    if (workbenchRail && preferences.sidebar.collapsed) saveSidebar({ collapsed: false })
    setRoute({ entry: 'apps', ...(target ? { app: target } : {}) })
  })
  const openCreator = (seed = '') => {
    returnToLocalStage()
    if (!session.creatorAvailable || session.creatorBlockedReason) return
    leaveBoard()
    drawer.setOpen(false)
    setRoute({ entry: 'sessions', start: true })
    if (!routeRef.current.start || !session.chooseCreator(true, seed)) return
    if (settings || marketplace || board || !route.start) focusCreator.current = true
    else focusNextFrame(homeComposerRef)
    closeSettings()
    closeMarketplace()
  }
  const openMarketplace = useStableCallback(() => {
    returnToLocalStage()
    if (!canBrowseMarketplace) return
    setMarketplacePluginId(null)
    if (!marketplace) {
      setMarketOrigin(null)
      marketReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setMarketplaceVisit('open')
    }
    drawer.setOpen(false)
    closeSettings()
  })
  const openAddPlugin = () => {
    returnToLocalStage()
    if (!canAddPlugins) return
    setMarketplacePluginId(null)
    if (!marketplace) setMarketOrigin(canBrowseMarketplace ? 'settings' : 'settings-without-market')
    setMarketplaceSource('add')
    setMarketplaceVisit('open')
    drawer.setOpen(false)
    closeSettings()
  }
  const dismissMarketplace = useStableCallback(() => {
    closeMarketplace()
    if (marketOrigin) {
      setSettings({ section: 'plugins' })
      return
    }
    const opener = marketReturnFocus.current
    marketReturnFocus.current = null
    returnFocus(() => {
      if (document.querySelector('dialog[open]')) return undefined
      const frame = appShell.current
      const targets = [
        opener,
        ...(frame?.querySelectorAll<HTMLElement>('[data-marketplace-nav], .board-surface, .workbench-home, main.workspace') ?? []),
      ]
      const target = targets.find(
        element => element?.isConnected && element.checkVisibility({ visibilityProperty: true }) && !element.closest('[inert]'),
      )
      if (target && target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
      return target
    })
  })
  useEffect(() => {
    if (!marketplace || settingsOpen) return undefined
    const pending = requestAnimationFrame(() => {
      const page = marketFocus.current
      if (!page?.contains(document.activeElement)) page?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(pending)
  }, [marketplace, settingsOpen])
  const manageMarketPlugin = (pluginId: string) => {
    if (!marketplace || connection !== 'connected' || !canEditPluginPackages(snapshot, access, sshPlugins)) return
    setSettings({ section: 'plugins', pluginId })
  }
  const openPluginSettings = (pluginId: string) => {
    leaveBoard()
    setSettings({ section: 'plugins', pluginId })
  }
  const openAgentPage = (target: AgentPageTarget) => {
    setSettings({ section: 'engines', agent: target })
  }
  /** The start screen keeps its input underneath search; the phone's list has its own field. */
  const openSearch = useStableCallback(() => {
    // Search is the window's: it lists this Mac's sessions, as the sidebar does.
    if (frame) {
      frame.openSearch()
      return
    }
    if (!phone || route.start || board) {
      setCommandMode('root')
      setCommandOpen(true)
      return
    }
    if (selectedId !== null) choose(null)
    setRoute({ entry: 'sessions' })
    setPhoneSearching(true)
    requestAnimationFrame(() => {
      searchRef.current?.focus({ preventScroll: true })
    })
  })

  const searchShortcut = useStableCallback((event: KeyboardEvent) => {
    const desktopKeys = currentShell() !== null
    if (
      shortcutMatches(event, 'find', desktopKeys)
      && onStage
      && selectedId !== null
      && route.entry === 'sessions'
      && !route.start
      && !board
      && !document.querySelector('dialog[open]')
    ) {
      event.preventDefault()
      setFindOpen(true)
      setFindFocus(value => value + 1)
      return
    }
    // The palette is the window's: this Mac's shell opens it whatever is on stage.
    if (layer || !shortcutMatches(event, 'palette', desktopKeys)) return
    // The same keys put away the palette they opened; nothing opens over another dialog.
    if (commandOpen) {
      event.preventDefault()
      closePalette()
      return
    }
    if (document.querySelector('dialog[open]')) return
    event.preventDefault()
    setCommandMode('root')
    setCommandOpen(true)
  })
  useEffect(() => {
    window.addEventListener('keydown', searchShortcut)
    return () => {
      window.removeEventListener('keydown', searchShortcut)
    }
  }, [searchShortcut])

  // 「检查更新…」 in the desktop app's menu: Settings › 关于 shows the update area (main has started the check).
  const showAbout = useRef(() => {})
  showAbout.current = () => {
    if (!document.querySelector('dialog:modal:not(.settings-overlay)')) openSettings('about')
  }
  useEffect(() => windowShell?.updates?.onShow?.(() => showAbout.current()), [windowShell])
  // 「设置…」 in the desktop app's menu.
  const showSettings = useRef(() => {})
  showSettings.current = () => {
    if (!document.querySelector('dialog:modal')) openSettings()
  }
  useEffect(() => windowShell?.settings?.onShow?.(() => showSettings.current()), [windowShell])
  // The desktop app reads the Host itself, so its notification can be ahead of this page, even about a session the page
  // already lists: go as soon as the session is known, and keep looking for its request until the page has read again.
  const [computerTurn, setComputerTurn] = useState<{ id: string; messageId: string; afterPass: number } | null>(null)
  const [notified, setNotified] = useState<{
    id: string
    read: boolean
    arrived: boolean
    /** The turn to show there. Only a read begun after `afterPass`, when it was asked for, can say it is gone. */
    turn?: { messageId: string; afterPass: number }
    approvalId?: string
  } | null>(null)
  useEffect(() => {
    const open = (id: string, messageId?: string, approvalId?: string) => {
      returnToLocalStage()
      setNotified({
        id,
        read: false,
        arrived: false,
        ...(messageId ? { turn: { messageId, afterPass: currentSyncPass() } } : {}),
        ...(approvalId ? { approvalId } : {}),
      })
      void refresh().finally(() => {
        setNotified(previous =>
          previous?.id === id && previous.turn?.messageId === messageId && previous.approvalId === approvalId
            ? { ...previous, read: true }
            : previous,
        )
      })
    }
    // Main and the browser name sessions of this page's own Host: a layer, which shows another Host's, hears neither.
    if (layer) return undefined
    const shell = currentShell()
    const browserNotifications = browserNotificationsFor(api, snapshot.device.id)
    // Another computer's window: main asks it to open a session of its own Host (from this Mac's 需要你 or a notification).
    const stops = [
      shell?.notifications?.subscribe((id, approvalId) => open(id, undefined, approvalId)),
      browserNotifications?.subscribe((id, approvalId) => open(id, undefined, approvalId)),
      shell?.computers?.subscribeSession?.((id, messageId) => open(id, shell.remote ? messageId : undefined)),
    ]
    return () => {
      for (const stop of stops) stop?.()
    }
  }, [refresh, snapshot.device.id])
  useEffect(() => {
    if (layer) return
    browserNotificationsFor(api, snapshot.device.id)?.observe(
      {
        notifications: snapshot.notifications,
        tasks: snapshot.tasks,
        ...(snapshot.teams ? { teams: snapshot.teams } : {}),
      },
      {
        appFocused,
        visibleRoomId,
        visibleSessionId: sessionInFront ? selectedId : (visibleProjectSession ?? null),
      },
    )
  }, [
    snapshot.device.id,
    snapshot.notifications,
    snapshot.tasks,
    snapshot.teams,
    appFocused,
    sessionInFront,
    selectedId,
    visibleProjectSession,
    visibleRoomId,
  ])
  // The ?sessionId= stream updates `current` directly without fetching a full snapshot; pull one snapshot when a hidden,
  // unfocused or covered selected session settles or asks for input so the Host notification feed catches up at once.
  const selectedFeedKey =
    current?.summary.id === selectedId
      ? `${current.summary.id}:${current.summary.status}:${current.summary.runOutcome ?? ''}:${current.summary.runEnd?.reason ?? ''}:${current.approvals.length}:${current.summary.pendingQuestions ?? 0}`
      : ''
  const previousSelectedFeedKey = useRef(selectedFeedKey)
  useEffect(() => {
    const previous = previousSelectedFeedKey.current
    previousSelectedFeedKey.current = selectedFeedKey
    if (!selectedFeedKey || !previous || previous === selectedFeedKey || !current || current.summary.id !== selectedId) return
    const prevId = previous.split(':', 1)[0]
    if (prevId !== current.summary.id) return
    const settledOrWaiting =
      current.summary.status === 'idle'
      || current.summary.status === 'failed'
      || current.summary.status === 'interrupted'
      || current.summary.status === 'waiting-approval'
      || current.approvals.length > 0
      || (current.summary.pendingQuestions ?? 0) > 0
    if (!settledOrWaiting) return
    if (!sessionInFront || !appFocused) {
      void refresh()
    }
  }, [selectedFeedKey, current, selectedId, sessionInFront, appFocused, refresh])
  useEffect(() => {
    if (notified === null || !snapshot.tasks.some(task => task.id === notified.id)) return
    if (notified.turn) {
      const { id, turn } = notified
      choose(id, () => {
        showView('chat')
        setComputerTurn({ id, ...turn })
      })
      setNotified(null)
      return
    }
    if (
      notified.approvalId
      && snapshot.approvals.some(approval => approval.id === notified.approvalId && approval.sessionId === notified.id)
    ) {
      session.openApproval(notified.id, notified.approvalId)
      setNotified(null)
      return
    }
    const done = openNotified(notified.id, !notified.arrived)
    // Unchanged once it has arrived: a new object here would run this again at once, for as long as the page's read takes,
    // and each run would put this session back over a newer click.
    if (done || notified.read) setNotified(null)
    else if (!notified.arrived) setNotified({ ...notified, arrived: true })
  }, [notified, snapshot.tasks, snapshot.approvals, openNotified, session.openApproval, choose])
  useEffect(() => {
    if (!computerTurn) return
    if (!conversationVisible || selectedId !== computerTurn.id) {
      setComputerTurn(null)
      return
    }
    if (current?.summary.id !== computerTurn.id || awaitingHistory(current, [computerTurn.messageId])) return
    requestTranscriptRow(computerTurn.messageId)
    const frame = requestAnimationFrame(() => {
      const row = reading.contentRef.current?.querySelector(`[data-message-id="${CSS.escape(computerTurn.messageId)}"]`)
      if (row) reading.show(computerTurn.id, computerTurn.messageId)
      else {
        // An already open transcript may predate the receipt. A failed refresh leaves the jump pending for recovery.
        if (confirmedDetailRead?.sessionId !== computerTurn.id || confirmedDetailRead.pass <= computerTurn.afterPass) return
        setToast({ text: COPY.originalTurnUnavailable, tone: 'error' })
      }
      setComputerTurn(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [computerTurn, conversationVisible, selectedId, current, confirmedDetailRead, reading.show, reading.contentRef, setToast])
  const openProvidersSettings = useCallback(
    (providerId?: string) => {
      openSettings('providers', providerId ? { providerId } : undefined)
    },
    [openSettings],
  )
  const manageProviders = owner ? openProvidersSettings : undefined
  const openProjectBrowser = useStableCallback(() => {
    returnToLocalStage()
    leaveStageBoard()
    setProjectBrowserOpen(true)
  })
  const closeProjectBrowser = useCallback(() => setProjectBrowserOpen(false), [])
  /** A project or 不选项目 from the list: the person was on their way to sending, so the input takes the keys again. */
  const chooseProject = (workspaceId: string) => {
    restoreOrChooseProject(workspaceId)
    requestAnimationFrame(() => (route.start ? homeComposerRef : composerRef).current?.focus())
  }
  const folders = shellFolders(api)
  const sshDockSnapshot = useSshDockSnapshot()
  const sshDockOpen = Boolean(
    sshDockSnapshot.openHostId && sshDockSnapshot.openHostId === snapshot.host?.hostId && sshDockSnapshot.closeActive,
  )
  const anySshDockOpen = Boolean(sshDockSnapshot.openHostId && sshDockSnapshot.closeActive)
  const openSshTools =
    !pageUnderMarket.inbox && remoteControl?.showTools && access.scopes.has('run') && snapshot.device.dataScope === 'all'
      ? () => {
          // An existing session owns its project even when the next draft points somewhere else.
          const id =
            !hasStart && summary && summary.id === selectedId
              ? (projectOf(summary, catalog?.workspaces ?? [])?.id ?? summary.workspaceId)
              : hasStart || selectedId === null
                ? workspaceId
                : undefined
          void remoteControl
            .showTools?.(id === 'default' ? undefined : id)
            .catch(() => undefined)
            .then(result => {
              if (!result?.ok) setToast({ text: COPY.sshToolsFailed, tone: 'error' })
            })
        }
      : undefined
  const toggleSshTools = openSshTools
    ? () => {
        if (sshDockOpen) {
          sshDockSnapshot.closeActive?.()
          returnFocus(() => terminalToggle.current)
        } else {
          openSshTools()
        }
      }
    : undefined
  const headless = isHeadlessHost(snapshot)
  const [remoteFolderDialog, setRemoteFolderDialog] = useState<{ start: boolean } | null>(null)
  const [remoteRestarting, setRemoteRestarting] = useState(false)
  const [remoteRestartBusy, setRemoteRestartBusy] = useState<{ running: number; waiting: number; terminals: number } | null>(null)
  const closeRemoteFolderDialog = useCallback(() => setRemoteFolderDialog(null), [])
  const onRemoteFolderAdded = useStableCallback(async (workspaceId: string) => {
    const startAfter = remoteFolderDialog?.start === true
    setRemoteFolderDialog(null)
    await refresh()
    if (startAfter) startHere()
    chooseProject(workspaceId)
  })
  const restartRemoteHost = useStableCallback(async (force: boolean = false) => {
    if (!remoteControl || remoteRestarting) return
    setRemoteRestarting(true)
    setRemoteRestartBusy(null)
    try {
      const res = await remoteControl.restartHost(force)
      if (!res.ok) {
        setToast({ text: res.message, tone: 'error' })
        return
      }
      if (res.data.status === 'busy') {
        setRemoteRestartBusy({
          running: res.data.running ?? 0,
          waiting: res.data.waiting ?? 0,
          terminals: res.data.terminals ?? 0,
        })
        return
      }
      if (res.data.status === 'failed') {
        setToast({ text: res.data.message || COPY.remoteRestartFailed, tone: 'error' })
        return
      }
      if (layer) {
        setToast({ text: COPY.remoteRestartedSyncing, tone: 'ok' })
        window.setTimeout(() => {
          void harness.resync()
        }, 400)
        return
      }
      setToast({ text: '远端 Latch 已重启，正在重新载入…', tone: 'ok' })
      window.setTimeout(() => {
        window.location.reload()
      }, 400)
    } finally {
      setRemoteRestarting(false)
    }
  })
  const canEditProject = owner && connection === 'connected'
  const editProject = useCallback((id: string) => setProjectEditor({ id }), [])
  const openProjectEditor = canEditProject ? editProject : undefined
  const canAddFolders = canEditProject && access.local && currentShell()?.remote !== true && folders !== null
  const editingProject = canEditProject && projectEditor ? catalog?.workspaces.find(project => project.id === projectEditor.id) : undefined
  // A reply from a dismissed editor must not close a project the person has since reopened.
  const closeProjectEditor = useCallback(() => {
    setProjectEditor(current => (current === projectEditor ? null : current))
  }, [projectEditor])
  useEffect(() => {
    if (projectEditor && !editingProject) closeProjectEditor()
  }, [projectEditor, editingProject, closeProjectEditor])
  const renderProjectSummary = (project: WorkspaceInfo) => (
    <ProjectSummary
      key={project.id}
      project={project}
      canReadBranches={
        connection === 'connected'
        && catalog?.features?.projectFolderBranches === true
        && access.scopes.has('view')
        && readsProjectFiles(snapshot.device.dataScope)
      }
      onEdit={openProjectEditor}
    />
  )
  const pickProject =
    folders && access.local && owner && catalog
      ? async (start: boolean) => {
          const result = await folders.pick()
          if (result.status !== 'added') {
            if (result.status === 'failed')
              setToast({
                get text() {
                  return COPY.openFolderFailed
                },
                tone: 'error',
              })
            if (result.status === 'busy')
              setToast({
                get text() {
                  return COPY.dialogBusy
                },
                tone: 'error',
              })
            return
          }
          const added = result.added[0]
          const refused = result.refused[0]
          await refresh()
          if (added) {
            if (start) startHere()
            chooseProject(added.workspaceId)
          }
          // Said where it was chosen, at once, rather than when sending fails later.
          if (refused) {
            const refusal = COPY.folderRefused(
              basename(refused.path),
              describeFailure(
                refused.status,
                refused.code,
                refused.message ? { host: refused.message } : { fallback: COPY.folderRejected },
              ),
            )
            // The list that says so stands on the new-session page; over a session it would say nothing.
            if (selectedId === null) askProject(refusal)
            else setToast({ text: refusal, tone: 'error' })
          }
        }
      : undefined
  const openRemoteProjectPicker = useStableCallback((start: boolean) => {
    if (layer && ownHostId && registry) {
      registry.openRemoteProjectDialog({
        hostId: ownHostId,
        tab: 'browse',
        onAdded: workspaceId => {
          if (start) startHere()
          chooseProject(workspaceId)
        },
      })
      return
    }
    setRemoteFolderDialog({ start })
  })
  const createProject = pickProject
    ? () => {
        void pickProject(false)
      }
    : remoteControl && catalog
      ? () => {
          openRemoteProjectPicker(false)
        }
      : undefined
  const pickAndStart = useStableCallback(() => {
    returnToLocalStage()
    if (pickProject) void pickProject(true)
    else if (remoteControl && catalog) openRemoteProjectPicker(true)
  })
  const createProjectAndStart = pickProject || (remoteControl && catalog) ? pickAndStart : undefined
  const newChoicesLocked =
    submission.pending !== null
    || submission.sending
    || session.preparingSend
    || attachmentDraft.preparing
    || (route.start ? session.homeComposerState.gate : gate).kind !== 'open'
  // The open column stands beside the conversation, which keeps its minimum width between the two.
  const inspectorBeside =
    (adjacent?.width ?? (onStage && route.entry === 'sessions' && columnOpen && placement?.kind === 'column' ? inspectorWidth : 0))
    + quickChatBeside
  const sidebarLimit = sidebarMax(windowWidth, inspectorBeside, adjacent?.mainMin)
  const reportColumn = frame?.setStageColumn
  useLayoutEffect(() => {
    if (!reportColumn || !onStage || !inspectorBeside) return undefined
    reportColumn(adjacent ?? { width: inspectorBeside, min: 0, mainMin: CONVERSATION_MIN })
    return () => reportColumn(undefined)
  }, [reportColumn, onStage, inspectorBeside, adjacent])
  const setSidebarShut = (shut: boolean) => {
    saveSidebar({ collapsed: shut })
  }
  /** A tablet's drawer is the session list, which a page entry does not show. */
  const toggleSidebar = () => {
    if (frame) {
      frame.toggleSidebar()
      return
    }
    if (boardWindow || inboxRail) return
    if (!drawerMode) setSidebarShut(!sidebarCollapsed)
    else if (frameEntry === 'sessions' || marketplace) drawer.setOpen(!drawer.open)
  }
  // The window has one notification list, this Mac's own and what the connected computers report. This Mac's shell
  // builds it; a layer's title row shows that same list (`frameShell`).
  const liveHosts = registry?.entries
  const liveSnapshotsByHost = useMemo(() => {
    const map = new Map<string, AppSnapshot | null>()
    if (liveHosts && !layer) {
      for (const [id, entry] of liveHosts) {
        if (!entry.isLocal) map.set(id, entry.snapshot)
      }
    }
    return map
  }, [liveHosts, layer])
  const localRoomTitles = useMemo(
    () => new Map((snapshot.agentRooms ?? []).filter(room => !room.archived).map(room => [room.id, room.title] as const)),
    [snapshot.agentRooms],
  )
  const unifiedNotificationCenter = useMemo(() => {
    const base = session.notificationCenter
    const list = desktopComputers?.computers ?? []
    if (layer || list.length <= 1) return base
    return mergeRemoteNotifications(base, {
      localHostId: ownHostId,
      computers: list,
      liveSnapshots: liveSnapshotsByHost,
      ledger: session.notificationLedger,
      localRooms: localRoomTitles,
    })
  }, [
    layer,
    session.notificationLedger,
    ownHostId,
    session.notificationCenter,
    desktopComputers?.computers,
    liveSnapshotsByHost,
    localRoomTitles,
  ])
  // Every surface counts the same decisions and checks. The detail page also retains results.
  const windowNeedsYou = layer ? frame?.needsYou : undefined
  const [keepNeedsYou] = useState(equalKeeper<readonly NeedsYouItem[]>)
  const needsYou = useMemo(
    () =>
      windowNeedsYou
      ?? keepNeedsYou(
        needsYouOf(queueEntries(unifiedNotificationCenter), snapshot, desktopComputers?.computers ?? [], liveSnapshotsByHost),
      ),
    [windowNeedsYou, keepNeedsYou, unifiedNotificationCenter, snapshot, desktopComputers?.computers, liveSnapshotsByHost],
  )
  const hasAgentsPlace = entries.includes('agents')
  /** The part of it on this page's computer: its projects, Agents, places and board speak for that alone. */
  const needsYouHere = useMemo(() => needsYouIn(needsYou, { host: snapshot.host?.hostId ?? '' }), [needsYou, snapshot.host?.hostId])
  const waits = useMemo(() => placeWaits(needsYouHere, hasAgentsPlace), [needsYouHere, hasAgentsPlace])
  // The Dock and the menu bar show this same number while the window is open. Only this Mac's own shell says it.
  const dock = layer || currentShell()?.remote ? undefined : currentShell()?.notifications
  const reportNeedsYou = dock?.needsYou
  const needsHere = useMemo(() => needsYouCount(needsYouHere), [needsYouHere])
  const inboxCount = useMemo(() => needsYouCount(needsYou), [needsYou])
  const needsElsewhere = inboxCount - needsHere
  useEffect(() => {
    reportNeedsYou?.(needsHere, needsElsewhere)
  }, [reportNeedsYou, needsHere, needsElsewhere])
  // They count finished work nobody read beside it: read marks are this page's, so main cannot tell by itself. What the
  // list already holds is named too, or a followed session's result would count twice.
  const reportUnread = dock?.unread
  const { host: ownHost, items: ownItems } = snapshot
  const finished = useMemo(() => {
    const entries = session.notificationCenter.entries.filter(entry => entry.category === 'ready' && entry.unread)
    const held = entries.filter(needsYouHolds(needsYouHere, { host: ownHost, items: ownItems }))
    return JSON.stringify([entries, held].map(list => list.map(entry => entry.eventId)))
  }, [session.notificationCenter.entries, needsYouHere, ownHost, ownItems])
  useEffect(() => {
    const [ids, listed] = JSON.parse(finished) as [string[], string[]]
    reportUnread?.(ids, listed)
  }, [reportUnread, finished])
  // Signed out, revoked or locked, this window stays open and no longer has the list behind either number.
  const leaveDock = dock?.leave
  useEffect(() => () => leaveDock?.(), [leaveDock])
  const { hasUnreadReady, windowFront } = session
  const title = windowTitle(windowFront, SHELL_COPY.untitled, inboxCount, hasUnreadReady)
  useEffect(() => {
    if (onStage) document.title = DEVELOPMENT_PROFILE ? `[Dev] ${title}` : title
  }, [title, onStage])
  // One entry point for the window, with a private return route in each workbench. Never carry drafts between Hosts.
  const inboxComputer = useRef<string | undefined>(undefined)
  const inboxOrigin = useRef<{ scope: string; route: ShellRoute; sessionId: string | null; board: boolean; market: boolean } | undefined>(
    undefined,
  )
  // A previous device, Host instance or permission set cannot lend a return path to this visit.
  useLayoutEffect(
    () => () => {
      inboxComputer.current = undefined
      inboxOrigin.current = undefined
    },
    [sessionListScope],
  )
  const rememberInboxItem = useStableCallback((key: string) => {
    const here = routeRef.current
    if (!here.inbox || here.inboxKey === key) return
    routeRef.current = { ...here, inboxKey: key }
    updateRoute(routeRef.current)
  })
  const restoreInboxRoute = useStableCallback(() => {
    if (!routeRef.current.inbox) return
    const origin = inboxOrigin.current?.scope === sessionListScope ? inboxOrigin.current : undefined
    if (
      origin?.route.entry === 'sessions'
      && !origin.route.start
      && origin.sessionId
      && origin.sessionId !== selectedId
      && snapshot.tasks.some(task => task.id === origin.sessionId && !task.archived)
    ) {
      choose(origin.sessionId)
    } else setRoute(origin?.route ?? { entry: 'sessions' })
    if (!routeRef.current.inbox) {
      inboxOrigin.current = undefined
      if (origin?.board) openBoard()
      if (origin?.market && canBrowseMarketplace) openMarketplace()
    }
  })
  const returnFromInbox = useStableCallback((fromHost: string | undefined) => {
    const hostId = inboxComputer.current
    inboxComputer.current = undefined
    if (hostId && hostId !== fromHost) computers.switchToComputer(hostId)
  })
  const leaveInbox = useStableCallback(() => {
    restoreInboxRoute()
    if (routeRef.current.inbox) return
    if (layer) frame?.returnFromInbox?.(ownHostId)
    else returnFromInbox(ownHostId)
  })
  const showInbox = useStableCallback((key?: string, origin?: typeof inboxOrigin.current) => {
    const previous = marketplace ? pageUnderMarket : routeRef.current
    if (!previous.inbox)
      inboxOrigin.current =
        origin?.scope === sessionListScope
          ? origin
          : {
              scope: sessionListScope,
              route: previous,
              sessionId: selectedId,
              board: keepBoard,
              market: marketplace && !marketOrigin,
            }
    if (remoteStageActive) returnToLocalStage()
    drawer.setOpen(false)
    closeSettings()
    leaveBoard()
    setProfile(null)
    setRoute({ entry: 'sessions', start: true, inbox: true, ...(key ? { inboxKey: key } : {}) })
  })
  const visitInbox = useStableCallback((key?: string, origin?: typeof inboxOrigin.current) => {
    if (!key && !layer && !(remoteStageActive ? computers.position?.inbox : routeRef.current.inbox))
      inboxComputer.current = registry?.stageHostId ?? ownHostId
    if (!key && routeRef.current.inbox && !remoteStageActive && !board && !marketplace) return
    const target = key ? findNeedsYou(needsYou, key) : phone ? undefined : needsYou[0]
    if (target?.hostId && target.hostId !== ownHostId) {
      const from = routeRef.current
      drawer.setOpen(false)
      // Only retire the previous pane after the destination accepted the visit. A refused or superseded visit stays here.
      navigateComputer(target.hostId, { kind: 'inbox', key: target.key }, undefined, () => {
        if (from.inbox && routeRef.current === from) restoreInboxRoute()
      })
    } else showInbox(target?.key, origin)
  })
  // What this Mac's shell offers the workbench of another computer standing on its stage.
  const frameShut = sidebarColumn && sidebarCollapsed
  // Only the drag boundaries cross the frame. The divider still follows the pointer via CSS each frame.
  const sidebarMoving = sidebarColumn && (sidebarPulledOpen || sidebarSnapping)
  const frameResizing = remoteStageActive && sidebarMoving
  const holdTranscript = onStage && conversationVisible && !underSettings && (frame?.sidebarResizing ?? sidebarMoving)
  useLayoutEffect(() => (holdTranscript ? reading.holdWidth() : undefined), [holdTranscript, reading.holdWidth, selectedId])
  const frameSidebar = useStableCallback(toggleSidebar)
  const frameSettings = useStableCallback((section: string | undefined, hostId: string, extra?: object) => {
    openSettings(section as SettingsSection | undefined, { ...extra, targetHostId: hostId })
  })
  const frameVisit = useStableCallback(computers.visitComputer)
  const canAddComputer = layer ? registry?.frame?.canAddComputer === true : entries.includes('settings') && access.admin
  const provideFrame = registry?.provideFrame
  // Only mounted remote workbenches consume the shared list, and a heartbeat that changes nothing in it must not
  // publish it again: that would force a second synchronous render of every shell in this window (`equalKeeper`).
  const sharedNeedsYou = !layer && registry?.layers.length ? needsYou : undefined
  useLayoutEffect(() => {
    if (layer || !provideFrame) return
    provideFrame({
      ...(sharedNeedsYou ? { needsYou: sharedNeedsYou } : {}),
      markInboxRead: session.markNotificationRead,
      returnFromInbox,
      ...(computerFocus ? { computerFocus } : {}),
      stageLeft: panelLeft,
      sidebarResizing: frameResizing,
      rail: workbenchRail,
      setStageColumn,
      sidebarShut: frameShut,
      toggleSidebar: frameSidebar,
      openSettings: frameSettings,
      settingsOpen,
      openSearch,
      openBoard,
      visit: frameVisit,
      canAddComputer,
    })
  }, [
    layer,
    provideFrame,
    sharedNeedsYou,
    returnFromInbox,
    computerFocus,
    session.markNotificationRead,
    panelLeft,
    frameResizing,
    workbenchRail,
    frameShut,
    frameSidebar,
    frameSettings,
    settingsOpen,
    openSearch,
    openBoard,
    frameVisit,
    canAddComputer,
  ])
  useEffect(() => (layer || !provideFrame ? undefined : () => provideFrame(null)), [layer, provideFrame])
  const startSidebarDrag = () => {
    clearTimeout(snapTimer.current)
    if (sidebarSnappingRef.current) {
      sidebarSnappingRef.current = false
      setSidebarSnapping(false)
    }
    sidebarDragActiveRef.current = true
    sidebarDragCollapsedRef.current = sidebarCollapsed
    sidebarDragWidthRef.current = sidebarCollapsed ? null : Math.min(sidebarWidth, sidebarLimit)
    // Remove layout transitions synchronously on pointerdown before the first pointermove arrives.
    syncResizing()
  }
  const resetSidebar = () => {
    appShell.current?.removeAttribute('data-sidebar-arming')
    sidebarDragActiveRef.current = false
    sidebarDragCollapsedRef.current = null
    sidebarDragWidthRef.current = null
    if (sidebarPulledOpen) setSidebarPulledOpen(false)
    syncResizing()
    saveSidebar({ width: null, collapsed: false })
  }
  const paintSidebar = (width: number, commit = false) => {
    const shell = appShell.current
    if (!shell) return
    const size = `${width}px`
    if (shell.style.getPropertyValue('--sidebar-width') !== size) {
      shell.style.setProperty('--sidebar-width', size)
      shell.style.setProperty('--sidebar-open-width', size)
      // Another computer's stage follows the same edge without a render; skip mutating the ancestor when no remote stage is mounted.
      if (remoteStageActive || commit) shell.closest<HTMLElement>('.shell-stack')?.style.setProperty('--stage-left', size)
    }
    // A release can beat the pending frame. Resolve that last change before transitions are restored.
    if (commit) void shell.offsetWidth
  }
  /** A drag below the snap point shuts the column on release, not under the pointer: the stage never jumps mid-drag. */
  const armSidebar = (armed: boolean) => {
    const shell = appShell.current
    if (shell && shell.hasAttribute('data-sidebar-arming') !== armed) shell.toggleAttribute('data-sidebar-arming', armed)
  }
  const resizeSidebar = (raw: number, step: ResizePhase) => {
    const next = sidebarAfterDrag(raw, windowWidth, inspectorBeside, adjacent?.mainMin)
    if (step === 'drag') {
      const shown = sidebarDragCollapsedRef.current ?? sidebarCollapsed
      // Pulled open from shut: the column appears once, then follows the pointer like any open column.
      if (shown && !next.collapsed) {
        sidebarDragActiveRef.current = true
        sidebarDragCollapsedRef.current = false
        sidebarDragWidthRef.current = next.width
        snapSidebar()
        setSidebarPulledOpen(true)
        return
      }
      if (shown) return
      armSidebar(next.collapsed)
      // Past the snap point the column waits at its minimum; widths above it follow the pointer directly per pointermove.
      const width = next.collapsed ? clampSidebar(0, windowWidth, inspectorBeside, adjacent?.mainMin) : next.width
      if (width === sidebarDragWidthRef.current) return
      sidebarDragWidthRef.current = width
      if (sidebarDragCollapsedRef.current === false && !sidebarSnappingRef.current) paintSidebar(width)
      return
    }
    armSidebar(false)
    const open = sidebarColumn && sidebarDragCollapsedRef.current === false && !sidebarSnappingRef.current
    // Returning to the saved width is a React no-op, even if a different width is still on screen.
    if (open && !next.collapsed) paintSidebar(next.width, true)
    // Shut on release: the next opening starts from the saved width, not from where this drag left the column.
    if (open && next.collapsed) {
      void appShell.current?.offsetWidth
      appShell.current?.style.setProperty('--sidebar-open-width', `${sidebarWidth}px`)
    }
    const wasDragging = sidebarDragActiveRef.current
    sidebarDragActiveRef.current = false
    sidebarDragCollapsedRef.current = null
    sidebarDragWidthRef.current = null
    if (sidebarPulledOpen) setSidebarPulledOpen(false)
    syncResizing()
    if (!next.collapsed && !preferences.sidebar.collapsed && next.width === sidebarWidth) return
    saveSidebar(next.collapsed ? { collapsed: true } : { width: next.width, collapsed: false }, {
      deferNotify: wasDragging && !next.collapsed && !preferences.sidebar.collapsed,
    })
  }
  const setColumnOpen = (open: boolean) => {
    changePanel(memory => setPanelOpen(memory, open))
  }
  /** The panel is on screen: beside the conversation, over it, or as its page. */
  const panelVisible = columnOpen || (pageMode && infoPage)
  const showingTab = (key: PanelKey) => panelVisible && panelSelected === key
  const autoOpenGuard = useRef(new PanelAutoOpenGuard())
  /** Shows one surface of the panel, opening the panel if it is shut; a tab not yet open joins the strip. */
  const showSurface = (surface: PanelSurface, options?: { automatic?: boolean }) => {
    if (options?.automatic && inspectedSubagentId) return
    setSubagentView(null)
    const key = surfaceKey(surface)
    if (!options?.automatic) {
      if (panelVisible && isAutoPanelKey(panelSelected) && panelSelected !== key) {
        autoOpenGuard.current.dismiss(summary?.id, summary?.runId, panelSelected)
      }
      if (isAutoPanelKey(key)) autoOpenGuard.current.clear(summary?.id, summary?.runId, key)
    }
    setProfile(null)
    fileFromProfile.current = null
    emptyAsked.current = surface.kind === 'empty'
    if (key) changePanel(memory => setPanelOpen(openPanelTab(memory, key), true))
    else setColumnOpen(true)
    fileTabs.select(surface.kind === 'file' ? surface.id : undefined)
    setSurfaceShown(true)
    setFileExpanded(false)
    setInfoPage(true)
  }
  const emptyTakesFocus = () => {
    const asked = emptyAsked.current
    emptyAsked.current = false
    return asked
  }
  /** What the panel shows now, or would show once opened again. */
  const shownSurface = (): PanelSurface => {
    if (fileTabs.active) return { kind: 'file', id: fileTabs.active.id }
    const file = lastFile.current && fileTabs.tabs.find(tab => tab.id === lastFile.current)
    if (file) return { kind: 'file', id: file.id }
    if (panelShown.active === undefined) return { kind: 'empty' }
    return surfaceOf(panelShown.active)
  }
  const [floatingPage, setFloatingPage] = useState<{ sessionId: string; tabId: string }>()
  const visiblePage = useRef<{ sessionId: string; tabId: string } | undefined>(undefined)
  const trackBrowserPage = useStableCallback((tabId: string | undefined) => {
    visiblePage.current = tabId && summary ? { sessionId: summary.id, tabId } : undefined
    setFloatingPage(undefined)
  })
  const floatEnabled = (browserShell?.protocolVersion ?? 0) >= 5 && preferences.browserFloat !== false
  const expandBrowserPage = useStableCallback((tabId: string, command?: BrowserPageCommand) => {
    if (!browserShell || !browserProject || !summary) return
    setBrowserRequest(previous => ({ tabId, ...(command ? { command } : {}), nonce: (previous?.nonce ?? 0) + 1 }))
    showSurface({ kind: 'browser' })
  })
  const dismissBrowserPage = () => {
    autoOpenGuard.current.dismiss(summary?.id, summary?.runId, 'browser')
    setFloatingPage(undefined)
  }
  /** Shuts the panel; its tabs and the selected one stay for the next opening. */
  const closePanel = () => {
    if (showingTab('browser') && floatEnabled && visiblePage.current?.sessionId === summary?.id) {
      setFloatingPage(visiblePage.current)
    }
    setSubagentView(null)
    if (isAutoPanelKey(panelSelected)) autoOpenGuard.current.dismiss(summary?.id, summary?.runId, panelSelected)
    fileFromProfile.current = null
    setProfile(null)
    lastFile.current = fileTabs.active?.id
    setSurfaceShown(false)
    fileTabs.select(undefined)
    setFileExpanded(false)
    setColumnOpen(false)
    setInfoPage(false)
    const back = panelReturn.current
    panelReturn.current = null
    returnFocus(() => (back?.isConnected ? back : panelToggle.current))
  }
  /** Closes one tab; the panel stays open on its neighbour, returns to 资料 on an Agent chat, or shows the choices. */
  const closePanelTabKey = (key: PanelKey) => {
    if (isAutoPanelKey(key)) autoOpenGuard.current.dismiss(summary?.id, summary?.runId, key)
    const remaining = shownPanelTabs(closePanelTab(panelMemory, key), panelAvailable).tabs.length
    const returnToProfile = remaining === 0 && !fileTabs.active && !phone && Boolean(profileOwner && profileReadable)
    changePanel(memory => {
      const next = closePanelTab(memory, key)
      return returnToProfile ? setPanelOpen(next, false) : next
    })
    if (key === 'terminal') setTerminalIntent(undefined)
    if (returnToProfile && profileOwner) {
      setSurfaceShown(false)
      setInfoPage(false)
      openProfile(profileOwner)
    }
  }
  /** Opens 浏览器 or 设备 automatically when the Agent acts in the session in view, unless the person dismissed it. */
  const autoRevealPanel = useStableCallback((panel: AutoPanelKey, sessionId: string, tabId?: string) => {
    const available = panel === 'browser' ? canBrowser && browserShell !== null : canDevice
    const hasModalDialog = typeof document !== 'undefined' && document.querySelector('dialog[open]') !== null
    if (
      !autoOpenGuard.current.canAutoOpen({
        panel,
        sessionId,
        viewingSessionId: summary?.id,
        runId: summary?.runId,
        available,
        workbenchActive: conversationVisible && !underSettings && !profileColumn,
        hasModalDialog,
      })
    )
      return
    if (showingTab(panel)) return
    if (panel === 'browser' && tabId && (browserShell?.protocolVersion ?? 0) >= 5) {
      if (floatEnabled) setFloatingPage({ sessionId, tabId })
      return
    }
    showSurface({ kind: panel }, { automatic: true })
  })
  useEffect(() => {
    if (!browserShell?.reducedMotion) return undefined
    const sync = () => void browserShell.reducedMotion?.(!motionAllowed())
    sync()
    return watchMotion(sync)
  }, [browserShell])
  useEffect(() => {
    if (!browserShell?.composing) return
    let composing = false
    const begin = () => {
      composing = true
      void browserShell.composing?.(true)
    }
    const end = () => {
      if (composing) void browserShell.composing?.(false)
      composing = false
    }
    window.addEventListener('compositionstart', begin, true)
    window.addEventListener('compositionend', end, true)
    window.addEventListener('blur', end)
    return () => {
      end()
      window.removeEventListener('compositionstart', begin, true)
      window.removeEventListener('compositionend', end, true)
      window.removeEventListener('blur', end)
    }
  }, [browserShell])
  const { active: browserAgentActive, links: browserLinks } = useBrowserDirectory(
    browserShell,
    browserProject && !harness.retainedDetail ? summary?.id : undefined,
    expandBrowserPage,
    {
      command(sessionId, tabId, command) {
        if (conversationVisible && !underSettings && !profileColumn && sessionId === summary?.id) expandBrowserPage(tabId, command)
      },
      reveal: (sessionId, tabId) => autoRevealPanel('browser', sessionId, tabId),
      close: tabId => setFloatingPage(page => (page?.tabId === tabId ? undefined : page)),
    },
  )
  const { deviceActivities, simulatorDevicesRevision } = useSimulatorEvents(
    catalog?.features?.simulators === true && !phone && access.local,
    sessionId => autoRevealPanel('device', sessionId),
  )
  const deviceAgentActivity = summary ? deviceActivities.get(summary.id) : undefined
  const deviceAgentActive = deviceAgentActivity !== undefined
  const openChangesTab = (target?: Omit<ChangesPanelTarget, 'nonce'>) => {
    if (!canViewChanges) return
    showSurface({ kind: 'changes' })
    if (target) setChangesTarget(previous => ({ ...target, nonce: (previous?.nonce ?? 0) + 1 }))
  }
  const openOutputs = useStableCallback((target?: OutputsOpenTarget) => {
    if (!canViewOutputs) return
    showSurface({ kind: 'outputs' })
    if (target) setOutputsTarget(previous => ({ ...target, nonce: (previous?.nonce ?? 0) + 1 }))
  })
  const closeTerminal = () => {
    setTerminalIntent(undefined)
    setPreference('dockOpen', false)
    returnFocus(() => terminalToggle.current)
  }
  const focusTerminalScreen = (place: HTMLElement | null) =>
    place?.querySelector<HTMLElement>('.terminal-pane[data-focused]:not([hidden]) .xterm-helper-textarea')?.focus()
  const openTerminal = () => {
    if (!canTerminal) return
    setTerminalIntent(terminalKey)
    if (terminalInPanel) {
      if (showingTab('terminal')) focusTerminalScreen(document.querySelector('.session-panel-terminal'))
      else showSurface({ kind: 'terminal' })
    } else if (!terminalOpen) setPreference('dockOpen', true)
    else focusTerminalScreen(terminalDock.current)
  }
  /** A command is to be typed into the session's terminal (or its login shown): where the terminals stand comes forward. */
  const revealTerminal = (asked = false) => {
    if (!canTerminal) return
    if (asked) setTerminalIntent(terminalKey)
    if (terminalInPanel) {
      if (!showingTab('terminal')) showSurface({ kind: 'terminal' })
    } else if (!terminalOpen) setPreference('dockOpen', true)
  }
  const toggleTerminal = () => {
    if (!terminalInPanel && anySshDockOpen) {
      sshDockSnapshot.closeActive?.()
      if (terminalOpen) closeTerminal()
      else returnFocus(() => terminalToggle.current)
      return
    }
    if (terminalInPanel ? showingTab('terminal') : terminalOpen) {
      if (terminalInPanel) closePanel()
      else closeTerminal()
    } else openTerminal()
  }
  /** The session's terminals leave the dock for a tab of the right panel, or go back to the dock. */
  const moveTerminal = (to: 'panel' | 'dock') => {
    if (!panelTerminal) return
    setTerminalIntent(terminalKey)
    if (to === 'panel') {
      setPreference('dockOpen', false)
      showSurface({ kind: 'terminal' })
    } else {
      changePanel(memory => closePanelTab(memory, 'terminal'))
      setPreference('dockOpen', true)
    }
  }
  /** 「+」 and the empty panel: opens a tab, or focuses the one open; the browser and the terminal add a page or a shell. */
  const choosePanel = (key: PanelKey) => {
    if (key === 'terminal') {
      if (terminalInPanel) setTerminalRequest(previous => previous + 1)
      else setPreference('dockOpen', false)
      setTerminalIntent(terminalKey)
    }
    if (key === 'browser' && browserShell && panelMemory.tabs.includes('browser'))
      setBrowserRequest(previous => ({ nonce: (previous?.nonce ?? 0) + 1 }))
    if (key === 'changes') {
      openChangesTab()
      return
    }
    showSurface(surfaceOf(key))
  }
  /** The 「+」 menu, from its key: the panel opens first when it is shut. */
  const panelAdd = useRef<HTMLButtonElement>(null)
  const openPanelMenu = () => {
    if (!summary && !canBrowseFiles) return
    const press = () => panelAdd.current?.click()
    if (panelVisible) press()
    else {
      const next = shownSurface()
      if (!phone && profileOwner && profileReadable && next.kind === 'empty') openProfile(profileOwner)
      else showSurface(next)
      requestAnimationFrame(() => requestAnimationFrame(press))
    }
  }
  const startDockDrag = () => {
    dockDragActiveRef.current = true
    dockDragHeightRef.current = dockHeight
    syncResizing()
  }
  const resizeTerminal = (raw: number, step: ResizePhase) => {
    const height = clampDockHeight(raw, windowHeight)
    if (step === 'drag') {
      if (!dockDragActiveRef.current) {
        dockDragActiveRef.current = true
        syncResizing()
      }
      if (height === dockDragHeightRef.current) return
      dockDragHeightRef.current = height
      appShell.current?.style.setProperty('--dock-height', `${height}px`)
      if (anySshDockOpen && appShell.current?.parentElement?.classList.contains('shell-stack')) {
        appShell.current.parentElement.style.setProperty('--stage-dock', `${height}px`)
      }
      return
    }
    const wasDragging = dockDragActiveRef.current
    if (dockDragHeightRef.current !== null) {
      appShell.current?.style.setProperty('--dock-height', `${height}px`)
      if (appShell.current?.parentElement?.classList.contains('shell-stack')) {
        appShell.current.parentElement.style.setProperty('--stage-dock', anySshDockOpen ? `${height}px` : '0px')
      }
      void appShell.current?.offsetWidth
    }
    dockDragActiveRef.current = false
    dockDragHeightRef.current = null
    syncResizing()
    if (height >= DOCK_MIN) setPreference('dockHeight', height, { deferNotify: wasDragging })
  }
  const resetTerminal = () => setPreference('dockHeight', undefined)
  // A Harness's login started from the visible session brings its dock forward once for each start.
  const revealedLogin = useRevealedLogin(canTerminal ? terminalTarget?.sessionId : undefined)?.nonce
  const shownLogin = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (revealedLogin === undefined || shownLogin.current === revealedLogin) return
    shownLogin.current = revealedLogin
    revealTerminal(true)
  })
  const toggleBrowser = () => {
    if (showingTab('browser')) closePanel()
    else if (canBrowser) showSurface({ kind: 'browser' })
  }
  /** A local service from the terminal: in the 浏览器 tab where there is one. */
  const openInBrowser = (url: string) => {
    if (hasStart || !canBrowser || !browserShell) return false
    setBrowserRequest(previous => ({ url, nonce: (previous?.nonce ?? 0) + 1 }))
    showSurface({ kind: 'browser' })
    return true
  }
  const toggleChanges = () => {
    if (showingTab('changes')) closePanel()
    else openChangesTab()
  }
  const closeLastFileToProfile = useStableCallback((): boolean => {
    const owner = fileFromProfile.current
    fileFromProfile.current = null
    if (!owner || phone || !profileReadable || profileOwner !== owner) return false
    setSurfaceShown(false)
    setColumnOpen(false)
    setInfoPage(false)
    openProfile(owner, 'library')
    return true
  })
  /** `keyboard`: opened from a key, so focus moves into the panel's strip and returns on close. */
  const togglePanel = (keyboard = false) => {
    if (inspectedSubagentId) {
      inspectSubagent(null)
      return
    }
    if (route.entry === 'agents') {
      if (phone || !profileOwner || !profileReadable) return
      if (profileShown) {
        setProfile(null)
        const back = panelReturn.current
        panelReturn.current = null
        returnFocus(() => (back?.isConnected ? back : panelToggle.current))
        return
      }
      if (keyboard) {
        panelReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            document
              .querySelector<HTMLElement>('.agent-profile [role="tab"][aria-selected="true"], .agent-profile button')
              ?.focus({ preventScroll: true }),
          ),
        )
      }
      openProfile(profileOwner)
      return
    }
    const currentlyOpen = profileColumn || columnOpen || (pageMode && infoPage)
    if (keyboard && !currentlyOpen && !pageMode) {
      panelReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>(
              '.inspector-column [role="tab"][aria-selected="true"], .inspector-column [role="tab"], .inspector-column .agent-profile button',
            )
            ?.focus({ preventScroll: true }),
        ),
      )
    }
    if (homeInspector) {
      setDraftFilesOpen(!homeInspectorOpen)
      if (homeInspectorOpen) returnFocus(() => panelToggle.current)
      return
    }
    if (currentlyOpen) {
      closePanel()
      return
    }
    if (!summary && canBrowseFiles && !filesVisible) {
      showSurface({ kind: 'files' })
      return
    }
    const next = shownSurface()
    if (!phone && profileOwner && profileReadable && next.kind === 'empty') {
      if (placed.kind === 'sheet') setFindOpen(false)
      openProfile(profileOwner)
      return
    }
    showSurface(next)
  }
  const workbenchKeys = useStableCallback((event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    const focused = event.target instanceof Element ? event.target : null
    const typing = focused?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') != null
    const action = workbenchShortcut({ ...stroke(event), typing }, currentShell() !== null)
    if (!action) return
    // One shell answers each key: the window's own keys go to this Mac's shell, every other to the workbench on stage.
    if (isFrameKey(action) || (action === 'new' && computerFocus) ? layer : !onStage) return
    const paneKey = typeof action === 'object' && (action.kind === 'terminal-split' || action.kind === 'terminal-pane')
    // 看板 has no panel, terminal or input of its own, nor a session list where it covers the window: their keys wait.
    if (
      board
      && ((action === 'sidebar' && boardWindow)
        || action === 'side-panel'
        || action === 'panel-add'
        || action === 'terminal'
        || action === 'changes'
        || action === 'browser'
        || action === 'files'
        || action === 'close-file'
        || action === 'compose'
        || action === 'file-search'
        || paneKey
        || (typeof action === 'object' && action.kind === 'control'))
    )
      return
    const projectKey =
      !phone
      && !underSettings
      && route.entry === 'sessions'
      && route.projectId
      && (action === 'compose'
        || action === 'side-panel'
        || action === 'changes'
        || action === 'files'
        || action === 'file-search'
        || action === 'close-file')
        ? action
        : undefined
    const dialogs = document.querySelectorAll('dialog[open]')
    const only = dialogs.length === 1 ? dialogs[0]! : null
    // An open dialog keeps the keys, but for the one key of what it is: ⌘/ closes the shortcuts it opened.
    const passes =
      (action === 'shortcuts' && only?.classList.contains('shortcuts-overlay'))
      || (action === 'usage' && only?.classList.contains('usage-surface'))
      || ((projectKey === 'side-panel' || projectKey === 'close-file' || projectKey === 'file-search')
        && only?.classList.contains('pj-sheet'))
    if (dialogs.length && !passes) return
    // Only the visible Agent overview owns this shortcut. Never fall through to the session underneath it.
    if (action === 'compose' && route.entry === 'agents') {
      if (
        underSettings
        || drawer.open
        || event.keyCode === 229
        || !readsAgents(snapshot)
        || !access.scopes.has('view')
        || !access.scopes.has('run')
        || focused?.closest('[popover], [role="dialog"], [role="menu"]')
      )
        return
      if (focusOverviewDraft(appShell.current)) event.preventDefault()
      return
    }
    // A project owns the visible composer and panel. The session parked below it must not receive their keys.
    if (projectKey) {
      if (drawer.open || projectKeys.current?.(projectKey)) event.preventDefault()
      return
    }
    // The home's input is the new session's: its four controls and its project's files keep their keys there.
    const homeInputKey =
      route.entry === 'sessions'
      && route.start === true
      && !route.inbox
      && ((typeof action === 'object' && action.kind === 'control' && (!route.projectId || directProjectInput))
        || action === 'files'
        || action === 'terminal'
        || paneKey
        || action === 'side-panel')
    const agentPanelKey =
      !phone && !underSettings && route.entry === 'agents' && Boolean(profileOwner && profileReadable) && action === 'side-panel'
    if ((route.entry !== 'sessions' || route.start || board) && !shortcutWorksOnPage(action) && !homeInputKey && !agentPanelKey) return
    if (typeof action === 'object') {
      // Held outside a field, or where the layout makes no character of it, the key is the app's even where it finds nothing.
      event.preventDefault()
      if (action.kind === 'space') {
        keyToSpace(action.space)
        return
      }
      if (action.kind === 'session') {
        const target = steppedRows()[action.index - 1]
        if (target && target.id !== selectedId) choose(target.id)
        return
      }
      if (action.kind === 'terminal-split' || action.kind === 'terminal-pane') {
        if (terminalOpen) terminalKeys.current?.(action)
        return
      }
      // A key opens the control's own menu, as a click would; it never picks a value. Phones have no keys for it. 思考
      // and 权限 open the model's entry on their part.
      if (phone) return
      openControlWhenShown(action.control, 1, false)
      return
    }
    if (action === 'close-file') {
      if (fileTabs.active) {
        event.preventDefault()
        const last = fileTabs.tabs.length === 1 && panelShown.tabs.length === 0
        fileTabs.close(fileTabs.active.id, () => {
          setFileExpanded(false)
          if (last) {
            if (closeLastFileToProfile()) return
            setInfoPage(false)
            // A shortcut can move focus into the composer before the deferred panel toggle runs.
            if (pageMode || !sessionPanelOpen) {
              const input = route.start ? homeComposerRef : composerRef
              const editing = () => input.current?.element.contains(document.activeElement)
              if (!editing()) returnFocus(() => (editing() ? null : panelToggle.current))
            }
          }
        })
      }
      return
    }
    if (action === 'files') {
      if (route.start) {
        if (canBrowseDraftFiles) {
          event.preventDefault()
          browseFiles()
        }
        return
      }
      if (fileTabs.tabs.length) {
        event.preventDefault()
        const index = fileTabs.tabs.findIndex(tab => tab.id === fileTabs.active?.id)
        fileTabs.select(fileTabs.tabs[(index + 1) % fileTabs.tabs.length]!.id)
        setInfoPage(true)
      } else if (canBrowseFiles) {
        event.preventDefault()
        browseFiles()
      }
      return
    }
    if (action === 'compose') {
      event.preventDefault()
      if (route.start) homeComposerRef.current?.focus()
      else if (phone && selectedId === null) showHome()
      else if (pageMode && infoPage) {
        setSubagentView(null)
        setInfoPage(false)
        requestAnimationFrame(() => composerRef.current?.focus())
      } else composerRef.current?.focus()
      return
    }
    if (action === 'file-search') {
      if (catalog?.features?.fileSearch && readsProjectFiles(snapshot.device.dataScope) && fileContext) {
        event.preventDefault()
        setCommandMode('files')
        setCommandOpen(true)
      }
      return
    }
    event.preventDefault()
    if (ignoresRepeat(action, event.repeat)) return
    if (action === 'view') {
      showView(board ? 'chat' : 'board')
      return
    }
    if (action === 'new') {
      // 看板 starts a session from its own 新建, which holds the one new-session input while it is open.
      if (board) askBoardNew()
      else if (computerFocus) startOnStage()
      else if (routeRef.current.projectId) startNew()
      else if (routeRef.current.inbox) startNew()
      else if (routeRef.current.entry === 'sessions' && routeRef.current.start) {
        returnToLocalStage()
        drawer.setOpen(false)
        if (!homeComposerRef.current?.element.closest('.composer')?.querySelector(':popover-open:not([role="tooltip"])'))
          focusNextFrame(homeComposerRef)
      } else startNewDraft()
      return
    }
    if (action === 'sidebar') {
      toggleSidebar()
      return
    }
    if (action === 'side-panel') {
      if (agentPanelKey || summary || canBrowseFiles || homeInspector) togglePanel(true)
      return
    }
    if (action === 'panel-add') {
      if (!homeInspector) openPanelMenu()
      return
    }
    if (action === 'changes') {
      if (canViewChanges) toggleChanges()
      return
    }
    if (action === 'terminal') {
      if (canTerminal) toggleTerminal()
      else toggleSshTools?.()
      return
    }
    if (action === 'browser') {
      if (canBrowser) toggleBrowser()
      return
    }
    if (action === 'settings') {
      if (entries.includes('settings')) goEntry('settings')
      return
    }
    if (action === 'shortcuts') {
      if (!phone) setShortcutsOpen(open => !open)
      return
    }
    if (action === 'usage') {
      if (access.scopes.has('view')) toggleUsage(api)
      return
    }
    const target = steppedSession(steppedRows(), selectedId, action === 'next' ? 1 : -1)
    if (target) choose(target.id)
  })
  useEffect(() => {
    window.addEventListener('keydown', workbenchKeys)
    return () => window.removeEventListener('keydown', workbenchKeys)
  }, [workbenchKeys])
  /**
   * A Cmd/Ctrl key pressed in a plugin page's frame: only the shell's own navigation shortcuts hear it. It is never
   * dispatched in the page, so no other listener (an approval's Esc, an undo) can be reached from a frame.
   */
  const frameShortcut = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { ...init, cancelable: true })
    // Never a command that focuses a field (新会话, the input, the palette, find): what the person types next would go
    // into the shell instead of the page.
    if (frameShortcutAllowed(workbenchShortcut({ ...stroke(event), typing: false }, currentShell() !== null))) workbenchKeys(event)
  }
  // A phone has no keys, so nothing it could close the shortcuts with: a window narrowed to one lets them go.
  useEffect(() => {
    if (phone) setShortcutsOpen(false)
  }, [phone])
  const inspectorLastCommitFromDrag = useRef(false)
  const inspectorResize = usePanelResize({
    width: inspectorWidth,
    min: inspectorMin,
    max: inspectorMax,
    begin() {
      inspectorDragActiveRef.current = true
      inspectorLastCommitFromDrag.current = false
      inspectorDragWidthRef.current = inspectorWidth
      syncResizing()
    },
    paint(width, phase) {
      const style = appShell.current?.style
      // A sheet stands outside the grid, so its track stays shut.
      if (placed.kind === 'column') style?.setProperty('--inspector-width', width + 'px')
      style?.setProperty('--inspector-open-width', width + 'px')
      if (phase === 'commit') {
        const wasDragging = inspectorDragActiveRef.current
        inspectorLastCommitFromDrag.current = wasDragging
        if (wasDragging) void appShell.current?.offsetWidth
        inspectorDragActiveRef.current = false
        inspectorDragWidthRef.current = null
        syncResizing()
        return
      }
      inspectorDragWidthRef.current = width
    },
    save(width) {
      const deferNotify = inspectorLastCommitFromDrag.current
      inspectorLastCommitFromDrag.current = false
      if (profileColumn) return setPreference('agentProfileWidth', width, { deferNotify })
      // A shortcut may already have closed the panel before its handle unmounted.
      if (appShell.current?.hasAttribute('data-inspector')) {
        setInfoPage(true)
        if (!hasStart) setColumnOpen(true)
      }
      setPreference('rightPanel', { ...preferences.rightPanel, width }, { deferNotify })
    },
  })
  const resetInspector = () => {
    if (profileColumn) return setPreference('agentProfileWidth', undefined)
    const { width: _width, ...rest } = preferences.rightPanel
    setPreference('rightPanel', rest)
  }
  type ContextRow = { sessionId: string; kind: 'turn' | 'tool' | 'subagent'; messageId: string; resultId: string | undefined }
  const [contextRow, setContextRow] = useState<ContextRow | null>(null)
  const canViewContext = access.scopes.has('view')
  if (contextRow && (!canViewContext || contextRow.sessionId !== selectedId)) setContextRow(null)
  const inspectSubagent = useStableCallback((id: string | null, opener?: HTMLElement) => {
    if (id === null) {
      setSubagentView(null)
      const target = subagentOpener.current
      subagentOpener.current = null
      returnFocus(() => (target?.isConnected ? target : panelToggle.current))
      return
    }
    if (!canViewContext || !selectedId) return
    if (placed.kind === 'sheet') setFindOpen(false)
    if (!inspectedSubagentId)
      subagentOpener.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setSubagentView({ sessionId: selectedId, id })
  })
  const stepBackSubagent = useStableCallback(() => {
    if (!inspectedSubagentId) return
    const findParent = (rows: readonly Message[], parentId: string | null, depth = 0): string | null | undefined => {
      for (const message of rows) {
        if (!message.subagent) continue
        if (message.id === inspectedSubagentId) return parentId
        if (depth < 8) {
          const found = findParent(message.subagent.steps, message.id, depth + 1)
          if (found !== undefined) return found
        }
      }
      return undefined
    }
    const parentId = current?.summary.id === selectedId ? (findParent(current.messages, null) ?? null) : null
    inspectSubagent(parentId)
  })
  const stopSubagent = useStableCallback(async (subagentId: string) => {
    if (!current) return
    try {
      await api(`tasks/${encodeURIComponent(current.summary.id)}/stop-subagent`, {
        method: 'POST',
        body: { subagentId },
      })
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
      throw cause
    }
  })
  const moveToBackground = useStableCallback(async (messageId: string) => {
    if (!current) return
    try {
      await api(`tasks/${encodeURIComponent(current.summary.id)}/background-command`, { method: 'POST', body: { messageId } })
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })
  const readContextRow = useStableCallback((sessionId: string, kind: ContextRow['kind'], messageId: string) => {
    if (!canViewContext || current?.summary.id !== sessionId) return undefined
    if (kind === 'subagent') {
      const findAgent = (messages: typeof current.messages): (typeof current.messages)[number] | undefined => {
        for (const message of messages) {
          if (!message.subagent) continue
          if (message.id === messageId) return message
          const nested = findAgent(message.subagent.steps)
          if (nested) return nested
        }
        return undefined
      }
      return findAgent(current.messages)
    }
    const index = current.messages.findIndex(message => message.id === messageId)
    if (index < 0 || index !== current.messages.findLastIndex(message => message.id === messageId)) return undefined
    const message = current.messages[index]
    if (!message) return undefined
    if (kind === 'turn' ? opensTurn(message) : message.role === 'tool' && message.contextToolId !== undefined) return message
    return undefined
  })
  const canRevealContextRow = useStableCallback(({ sessionId, kind, messageId, resultId }: ContextRow) => {
    const message = readContextRow(sessionId, kind, messageId)
    return message && message.contextToolId === resultId
  })
  const revealContextRow = (sessionId: string, kind: ContextRow['kind'], messageId: string, tries = 0): boolean => {
    const message = readContextRow(sessionId, kind, messageId)
    if (!message && current?.summary.id === sessionId && holdsOlder(current) && !holdsMessage(current, messageId) && tries < 8) {
      // A row of older turns than the pages held: read up to it, then show it as any other.
      void loadHistoryUntil(sessionId, messageId).then(found => {
        if (found) requestAnimationFrame(() => revealContextRow(sessionId, kind, messageId, tries + 1))
      })
      return true
    }
    if (!message) return false
    setContextRow({ sessionId, kind, messageId, resultId: message.contextToolId })
    return true
  }
  const activeContextRow = canViewContext && current?.summary.id === contextRow?.sessionId ? contextRow : null
  const shownContextRow = useRef<ContextRow | null>(null)
  const [revealMessageId, setRevealMessageId] = useState<string | undefined>(undefined)
  useEffect(() => {
    setRevealMessageId(undefined)
  }, [selectedId])
  /** Open each enclosing process disclosure before giving the exact row to the reading position. */
  const revealRow = useStableCallback(
    (messageId: string, offset?: number, hold?: boolean, scoped?: ContextRow, tries: number = 0): void => {
      if (scoped && !canRevealContextRow(scoped)) return
      // A row in older history than the pages held: read up to it, then reveal it once its turn is drawn.
      if (current && holdsOlder(current) && !holdsMessage(current, messageId)) {
        if (tries >= 8) return
        const sessionId = current.summary.id
        void loadHistoryUntil(sessionId, messageId).then(found => {
          if (!found || selectedId !== sessionId) return
          requestAnimationFrame(() => {
            requestTranscriptRow(messageId)
            revealRow(messageId, offset, hold, scoped, tries + 1)
          })
        })
        return
      }
      const selector = `[data-message-id="${CSS.escape(messageId)}"]`
      const openEnclosing = () => {
        const rows = reading.contentRef.current?.querySelectorAll(selector)
        if (!rows?.length) return false
        if (scoped && rows.length !== 1) return true
        const row = rows[0]
        // An automatic delivery keeps its anchor visible on the disclosure, with the original message inside it.
        const body = row?.querySelector('[data-message-disclosure] > [hidden="until-found"]')
        for (
          let hidden: Element | null = body ?? row?.closest('[hidden="until-found"]') ?? null;
          hidden;
          hidden = hidden.parentElement?.closest('[hidden="until-found"]') ?? null
        ) {
          hidden.dispatchEvent(new Event('beforematch'))
        }
        requestAnimationFrame(() => {
          if (scoped && (!canRevealContextRow(scoped) || reading.contentRef.current?.querySelectorAll(selector).length !== 1)) return
          reveal(messageId, offset, hold)
        })
        return true
      }
      if (openEnclosing()) return
      // The row lives inside a deferred closed disclosure: mount its enclosing disclosure first, then open and reveal it.
      setRevealMessageId(messageId)
      requestAnimationFrame(() => {
        if (scoped && !canRevealContextRow(scoped)) return
        openEnclosing()
      })
    },
  )
  useEffect(() => {
    if (!activeContextRow || !conversationVisible || (pageMode && infoPage) || shownContextRow.current === activeContextRow)
      return undefined
    const frame = requestAnimationFrame(() => {
      if (!canRevealContextRow(activeContextRow)) return
      shownContextRow.current = activeContextRow
      revealRow(activeContextRow.messageId, undefined, true, activeContextRow)
    })
    return () => cancelAnimationFrame(frame)
  }, [activeContextRow, canRevealContextRow, conversationVisible, pageMode, infoPage, revealRow])
  // AppShell is keyed by Host and device. This one visit lasts only while its originating private chat is accessible.
  const sourceSlot = mentionVisit && personalChat(snapshot, mentionVisit.source)
  const visitAuthorized =
    !!mentionVisit
    && readsAgents(snapshot)
    && access.scopes.has('view')
    && catalog?.features?.agentMentions === true
    && listedAgents(snapshot)?.some(agent => agent.id === mentionVisit.source && !agent.workComputer) === true
    && !!sourceSlot
    && (mentionVisit.sourceSession === null || (sourceSlot.state === 'ready' && sourceSlot.sessionId === mentionVisit.sourceSession))
  const atMentionTarget =
    visitAuthorized
    && mentionVisit.phase === 'target'
    && conversationVisible
    && selectedId === mentionVisit.targetSession
    && snapshot.tasks.some(task => task.id === mentionVisit.targetSession)
  const returningToMention = visitAuthorized && mentionVisit.phase === 'returning' && agentMentions.source === mentionVisit.source
  useEffect(() => {
    if (mentionVisit && !atMentionTarget && !returningToMention) setMentionVisit(undefined)
  }, [mentionVisit, atMentionTarget, returningToMention])

  const openMentionTarget = useStableCallback((item: AgentMention) => {
    const target = snapshot.tasks.find(task => task.id === item.targetSessionId)
    const source = item.sourceAgentId
    if (!source || agentMentions.source !== source || !target || topicOwner(target) !== item.targetAgentId) return
    const sourceSession = route.entry === 'sessions' ? selectedId : null
    const fromCollaboration = route.entry === 'agents' && route.myAgent?.work === 'collaboration'
    const body = sourceSession
      ? reading.containerRef.current
      : appShell.current?.querySelector(fromCollaboration ? '.agent-wb-scroll' : '.agent-chat-body')
    const card = body?.querySelector(`[data-agent-mention-id="${CSS.escape(item.id)}"]`)
    const offset = card && body ? card.getBoundingClientRect().top - body.getBoundingClientRect().top : undefined
    choose(target.id, () => {
      setMentionVisit({
        source,
        sourceSession,
        ...(fromCollaboration ? { fromCollaboration: true } : {}),
        targetSession: target.id,
        messageId: item.reply?.messageId ?? item.targetMessageId,
        approval: item.approval,
        mentionId: item.id,
        offset,
        phase: 'target',
      })
    })
  })
  const selectMentionApproval = useStableCallback(session.selectApproval)
  const revealedMention = useRef<typeof mentionVisit>(undefined)
  useLayoutEffect(() => {
    if (!atMentionTarget) {
      revealedMention.current = undefined
      return
    }
    if (!mentionVisit.messageId || current?.summary.id !== mentionVisit.targetSession || revealedMention.current === mentionVisit) return
    // An empty source page can cover an already-selected target. Reveal after that transcript is back on screen.
    const id = mentionVisit.messageId
    if (awaitingHistory(current, [id])) return
    requestTranscriptRow(id)
    const frame = requestAnimationFrame(() => {
      const decision = mentionVisit.approval
      if (decision && current.summary.runId === decision.runId && current.approvals.some(row => row.id === decision.id)) {
        selectMentionApproval(decision.id)
      }
      const row = reading.contentRef.current?.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
      if (!row?.getClientRects().length) return
      reading.show(mentionVisit.targetSession, id)
      revealedMention.current = mentionVisit
    })
    return () => cancelAnimationFrame(frame)
  }, [atMentionTarget, mentionVisit, current, reading.contentRef, reading.show, selectMentionApproval])
  const returnToMention = useStableCallback(() => {
    if (!atMentionTarget) return
    const restoring = () => setMentionVisit({ ...mentionVisit, phase: 'returning' })
    if (!mentionVisit.fromCollaboration && sourceSlot.state === 'ready') choose(sourceSlot.sessionId, restoring)
    else {
      const restorePage = () => {
        setRoute({
          entry: 'agents',
          myAgent: { id: mentionVisit.source, ...(mentionVisit.fromCollaboration ? { tab: 'home', work: 'collaboration' } : {}) },
        })
        restoring()
      }
      if (!requestLeave(mentionVisit.targetSession, restorePage)) restorePage()
    }
  })
  useLayoutEffect(() => {
    if (!returningToMention || agentBatches.loading) return
    if (!agentMentions.rows.some(item => item.id === mentionVisit.mentionId)) {
      if (agentMentions.loaded) {
        setMentionVisit(undefined)
        setToast({ text: COPY.mentionUnavailable, tone: 'error' })
      }
      return
    }
    const frame = requestAnimationFrame(() => {
      const body =
        route.entry === 'agents'
          ? appShell.current?.querySelector<HTMLElement>(mentionVisit.fromCollaboration ? '.agent-wb-scroll' : '.agent-chat-body')
          : reading.containerRef.current
      const card = body?.querySelector<HTMLElement>(`[data-agent-mention-id="${CSS.escape(mentionVisit.mentionId)}"]`)
      const control = card?.querySelector<HTMLElement>('[data-open-agent-mention]')
      if (!body || !card || !control) return
      if (route.entry === 'agents')
        body.scrollTop += card.getBoundingClientRect().top - body.getBoundingClientRect().top - (mentionVisit.offset ?? 0)
      else reveal(`agent-mention:${mentionVisit.mentionId}`, mentionVisit.offset, true)
      control.focus({ preventScroll: true })
      setMentionVisit(undefined)
    })
    return () => cancelAnimationFrame(frame)
  }, [
    returningToMention,
    agentBatches.loading,
    mentionVisit,
    agentMentions.rows,
    agentMentions.loaded,
    current,
    route.entry,
    reading.containerRef,
    reveal,
    setToast,
  ])
  const returnToWorkItem = useStableCallback(() => {
    if (!itemReturn) return
    const restore = () => {
      openItem(itemReturn.itemId)
      const previous = itemReturn.previous
      requestAnimationFrame(() => {
        if (previous?.body.isConnected) {
          const { body, control } = previous
          body.scrollTop = control.isConnected
            ? body.scrollTop + control.getBoundingClientRect().top - body.getBoundingClientRect().top - previous.offset
            : previous.top
          const focus = control.isConnected ? control : body.closest('.item-page')?.querySelector<HTMLElement>('.item-page-back')
          focus?.focus({ preventScroll: true })
        }
        setItemVisit(undefined)
      })
    }
    if (!requestLeave(itemReturn.target.sessionId, restore)) restore()
  })
  const openWorkItem = useStableCallback((id: string) => {
    setRoute({ entry: 'sessions' })
    openItem(id)
  })
  // A delegation on a work computer has no session here: its system notification opens its 待办, as its row in the
  // notification center does, once this page lists it (the desktop app can be a read ahead of the page).
  const [notifiedItem, setNotifiedItem] = useState<{ id: string; read: boolean } | null>(null)
  const [notifiedRoom, setNotifiedRoom] = useState<{ roomId: string; messageId?: string; read: boolean } | null>(null)
  const markNotificationRead = session.markNotificationRead
  useEffect(() => {
    const open = (id: string, eventId?: string) => {
      if (eventId) markNotificationRead(eventId)
      setNotifiedItem({ id, read: false })
      void refresh().finally(() => setNotifiedItem(previous => (previous?.id === id ? { ...previous, read: true } : previous)))
    }
    const openRoom = (roomId: string, messageId?: string, eventId?: string) => {
      returnToLocalStage()
      if (eventId) markNotificationRead(eventId)
      setNotifiedRoom({ roomId, ...(messageId ? { messageId } : {}), read: false })
      void refresh().finally(() => setNotifiedRoom(previous => (previous?.roomId === roomId ? { ...previous, read: true } : previous)))
    }
    if (layer) return undefined
    const stops = [
      currentShell()?.notifications?.subscribeWorkItem?.(open),
      browserNotificationsFor(api, snapshot.device.id)?.subscribeWorkItem(open),
      currentShell()?.notifications?.subscribeRoom?.(openRoom),
      browserNotificationsFor(api, snapshot.device.id)?.subscribeRoom(openRoom),
    ]
    return () => {
      for (const stop of stops) stop?.()
    }
  }, [refresh, snapshot.device.id, markNotificationRead, returnToLocalStage])
  useEffect(() => {
    if (notifiedItem === null) return
    if (snapshot.items?.some(item => item.id === notifiedItem.id)) {
      setNotifiedItem(null)
      openWorkItem(notifiedItem.id)
    } else if (notifiedItem.read) setNotifiedItem(null)
  }, [notifiedItem, snapshot.items, openWorkItem])
  useEffect(() => {
    if (notifiedRoom === null) return
    if (snapshot.agentRooms?.some(room => room.id === notifiedRoom.roomId && !room.archived)) {
      const { roomId, messageId } = notifiedRoom
      setNotifiedRoom(null)
      openAgentRoom(roomId, undefined, messageId)
    } else if (notifiedRoom.read) {
      setNotifiedRoom(null)
    }
  }, [notifiedRoom, snapshot.agentRooms])
  const openWorkItemSession = useStableCallback((itemId: string, target: WorkItemSessionTarget) => {
    if (!snapshot.items?.some(item => item.id === itemId) || !snapshot.tasks.some(task => task.id === target.sessionId)) return
    const control = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    const body = control?.closest('.item-page')?.querySelector<HTMLElement>('.item-page-body')
    const previous =
      control && body
        ? { body, top: body.scrollTop, control, offset: control.getBoundingClientRect().top - body.getBoundingClientRect().top }
        : undefined
    choose(target.sessionId, () => {
      setItemVisit({ itemId, target, ...(previous ? { previous } : {}) })
      setTrail(undefined)
      showView('chat')
    })
  })
  const jumpedItemVisit = useRef<typeof itemVisit>(undefined)
  useEffect(() => {
    if (itemVisit && (!itemReturn || route.entry !== 'sessions')) setItemVisit(undefined)
  }, [itemVisit, itemReturn, route.entry])
  useEffect(() => {
    if (
      !itemReturn
      || !conversationVisible
      || jumpedItemVisit.current === itemReturn
      || current?.summary.id !== itemReturn.target.sessionId
    )
      return
    const { target } = itemReturn
    // The original turn may be older than the pages read so far: unavailable only once the whole history is held.
    if (awaitingHistory(current, [target.messageId, target.userMessageId])) return
    for (const id of [target.userMessageId, target.messageId]) if (id !== undefined) requestTranscriptRow(id)
    const frame = requestAnimationFrame(() => {
      const transcript = document.querySelector('.workspace-view .transcript')
      const ids = [target.messageId, target.userMessageId].filter(id => id !== undefined)
      const anchor = ids.find(id => transcript?.querySelector(`[data-message-id="${CSS.escape(id)}"]`))
      if (ids.length && !anchor) {
        returnToWorkItem()
        setToast({
          get text() {
            return COPY.originalTurnUnavailable
          },
          tone: 'error',
        })
        return
      }
      jumpedItemVisit.current = itemReturn
      if (anchor) revealRow(anchor, undefined, true)
      if (target.panel === 'changes') openChangesTab(target.commitSha ? { commitSha: target.commitSha } : undefined)
      if (target.panel === 'delivery') showSurface({ kind: 'delivery' })
      const decision = target.decision
      if (decision && current.summary.runId === decision.runId) {
        const attribute = decision.kind === 'approval' ? 'data-approval-id' : 'data-question-id'
        const card = document.querySelector<HTMLElement>(`.workspace-view [${attribute}="${CSS.escape(decision.id)}"]`)
        card?.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [itemReturn, conversationVisible, current])
  useEffect(() => {
    if (!searchTarget || current?.summary.id !== searchTarget.sessionId || awaitingHistory(current, [searchTarget.messageId])) return
    requestTranscriptRow(searchTarget.messageId)
    const frame = requestAnimationFrame(() => {
      revealRow(searchTarget.messageId)
      const row = document.querySelector(`.transcript [data-message-id="${CSS.escape(searchTarget.messageId)}"]`)
      row?.setAttribute('data-search-target', '')
    })
    const timer = setTimeout(() => {
      document.querySelectorAll('[data-search-target]').forEach(row => row.removeAttribute('data-search-target'))
      setSearchTarget(null)
    }, 2500)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [searchTarget, current?.summary.id, current?.history?.start])
  const selectSearchHit = (hit: SearchHit | Pick<SearchHit, 'sessionId' | 'messageId'>) => {
    setSearchTarget(hit)
    choose(hit.sessionId)
    reading.show(hit.sessionId, hit.messageId)
  }
  const searchResults =
    search.trim() && catalog?.features?.search ? <SessionSearchResults state={contentSearch} onSelect={selectSearchHit} /> : undefined
  const archiveBatch =
    filter === 'archived' && catalog?.features?.sessionBatch && access.scopes.has('run') ? (
      <ArchiveBatch
        tasks={snapshot.tasks}
        harnesses={snapshot.catalog?.harnesses ?? []}
        onChanged={refresh}
        onDeleted={harness.forgetSession}
      />
    ) : undefined
  const archiveUndo = archivedLast ? <ArchiveUndo key={archivedLast.id} onUndo={undoArchive} onExpire={forgetArchive} /> : undefined
  const findReveal = useStableCallback((messageId: string, offset?: number, hold?: boolean) => {
    requestTranscriptRow(messageId)
    revealRow(messageId, offset, hold)
  })
  // Where the session runs: its harness (a Host without a catalog runs the built-in one) and its project's folder.
  // A session whose Harness was removed names none rather than the default one; one that moved accounts names the one
  // it runs as.
  const topHarness = runningInfo ?? harnessInfo ?? (summary ? undefined : findHarness(catalog, undefined))
  const savedProject = summary && catalog ? projectOf(summary, catalog.workspaces) : undefined
  const project = savedProject ? savedProject.name || basename(savedProject.path) : undefined
  // The demo label follows what this session (or the new-session choice) actually runs on.
  const demo =
    selectedId === null
      ? usesDemoModel(snapshot, choice.harnessId, choice.model?.providerId)
      : summary !== undefined && usesDemoModel(snapshot, summary.harnessId, summary.providerId)
  const downSince = useFrozenAt(connection)
  const changesTabReads = canViewChanges && readsProjectFiles(snapshot.device.dataScope)
  const openChanges = useStableCallback((target: ChangesTarget) => {
    if (changesTabReads) {
      openChangesTab({
        ...(target.turnId ? { turnId: target.turnId } : {}),
        ...(target.path ? { file: { path: target.path, ...(target.root ? { root: target.root } : {}) } } : {}),
      })
      return
    }
    if (selectedId === null || !target.path) return
    // The per-file history is built from the tools' own edits, so a file only a command changed opens as itself.
    const hasMatch = (detail: TaskDetail | null | undefined) =>
      detail ? recordedFileHistoryForPath(detail, target.path!, target.root, target.turnId) !== undefined : false
    if (current && !hasMatch(current) && holdsOlder(current)) {
      // Older turns than the pages held may have edited it: the whole session decides.
      const sessionId = selectedId
      void wholeDetail(api, current)
        .then(whole => openChangesFile(sessionId, target, whole))
        .catch(() => openChangesFile(sessionId, target, current))
      return
    }
    openChangesFile(selectedId, target, current)
  })
  const openChangesFile = useStableCallback((sessionId: string, target: ChangesTarget, source: TaskDetail | null | undefined) => {
    if (selectedId !== sessionId || !target.path) return
    const match = source ? recordedFileHistoryForPath(source, target.path, target.root, target.turnId) : undefined
    if (match) {
      const canPreview = match.insideRoot && snapshot.catalog?.features?.filePreview === true
      setSubagentView(null)
      toolDiffNonce.current += 1
      setProfile(null)
      setRoute({ entry: 'sessions' })
      if (placed.kind === 'sheet') setFindOpen(false)
      fileTabs.open(
        match.insideRoot
          ? { sessionId, reference: match.history.path, rootId: match.history.root, view: 'changes' }
          : { sessionId, reference: match.history.path, view: 'changes' },
        {
          ...(match.focus ? { diffFocus: { ...match.focus, nonce: toolDiffNonce.current } } : {}),
          recordedOnly: !canPreview,
        },
      )
      setSurfaceShown(true)
      setFileExpanded(false)
      setInfoPage(true)
      return
    }
    const outsideLike =
      !target.root
      && (target.path.startsWith('/')
        || target.path.startsWith('~/')
        || /^file:\/\//iu.test(target.path)
        || /^[A-Za-z]:[\\/]/u.test(target.path)
        || target.path.startsWith('../'))
    if (outsideLike) return
    openFile({
      sessionId,
      reference: target.path,
      ...(target.root ? { rootId: target.root } : {}),
    })
  })
  const changesLink = useMemo<ChangesLink | null>(
    () => (catalog?.features?.filePreview || changesTabReads ? { open: openChanges, turns: changesTabReads } : null),
    [catalog?.features?.filePreview, changesTabReads, openChanges],
  )
  const openDeliveryPanel = useStableCallback(() => {
    if (catalog?.features?.gitDelivery === true) showSurface({ kind: 'delivery' })
  })
  const openCommitPanel = useStableCallback((commitSha: string) => {
    if (canViewChanges && catalog?.features?.gitHunks === true) openChangesTab({ commitSha })
  })
  const deliveryLink = useMemo<DeliveryLink | null>(() => {
    const canPr = catalog?.features?.gitDelivery === true
    const canCommit = canViewChanges && catalog?.features?.gitHunks === true
    if (!canPr && !canCommit) return null
    return {
      ...(canPr ? { openPullRequest: openDeliveryPanel } : {}),
      ...(canCommit ? { openCommit: openCommitPanel } : {}),
    }
  }, [catalog?.features?.gitDelivery, catalog?.features?.gitHunks, canViewChanges, openDeliveryPanel, openCommitPanel])
  // The title, its ⋯ and the sidebar row draw the one session menu; 同步最新状态 lives in the connection's notice.
  // Its 待办 entry follows the snapshot where the rest follows the summary, and the menu's maker answers from the last
  // render drawn: once the open session has joined or left a 待办, the menu is made again after that render.
  const titleItem = summary ? itemOfSession(snapshot, summary.id)?.id : undefined
  const titleSession = summary?.id
  const menuFor = useRef({ session: titleSession, item: titleItem })
  const [menuRound, setMenuRound] = useState(0)
  useLayoutEffect(() => {
    const last = menuFor.current
    menuFor.current = { session: titleSession, item: titleItem }
    if (last.session === titleSession && last.item !== titleItem) setMenuRound(round => round + 1)
  }, [titleSession, titleItem])
  const titleMenu = useMemo(() => (summary ? sessionMenu(summary) : []), [summary, sessionMenu, menuRound])
  const handoffs = useSessionHandoffs({
    sessionId: selectedId,
    summaries: snapshot.handoffs,
    enabled: conversationVisible && !underSettings && catalog?.features?.handoffs === true,
  })
  /** 结束交接: the target of a started handoff closes it; a close without an answer is retried with the same request. */
  const closing = useRef(new Map<string, string>())
  const incoming = handoffs.handoffs.find(item => item.targetSessionId === selectedId && item.status === 'started')
  const closeHandoff = async (handoff: Handoff) => {
    const requestId = closing.current.get(handoff.id) ?? newRequestId()
    closing.current.set(handoff.id, requestId)
    try {
      handoffs.merge(await api<Handoff>(`handoffs/${encodeURIComponent(handoff.id)}/withdraw`, { method: 'POST', body: { requestId } }))
      closing.current.delete(handoff.id)
      setToast({
        get text() {
          return COPY.handoffEnded
        },
        tone: 'ok',
      })
    } catch (error) {
      const outcome = writeFailure(error)
      if (outcome.kind !== 'unknown') closing.current.delete(handoff.id)
      setToast({
        text: outcome.kind === 'unknown' ? COPY.endingUnknown : outcome.message,
        tone: 'error',
      })
    }
  }
  const topMenu =
    incoming && access.scopes.has('run')
      ? [
          ...titleMenu,
          {
            id: 'handoff',
            items: [
              {
                id: 'close-handoff',
                label: COPY.endHandoff,
                leading: <EnterGlyph size={14} />,
                onSelect: () => {
                  void closeHandoff(incoming)
                },
              },
            ],
          },
        ]
      : titleMenu
  const canStart = catalog !== undefined && (access.legacy || access.scopes.has('run'))
  // The open workspace can differ from the draft parked underneath it. A quick start cannot retarget that draft.
  const startProjectId = choice.workspaceId ?? catalog?.defaults.workspaceId ?? 'default'
  const startInProject = useStableCallback((workspaceId: string) => {
    const held = session.hasStartDraft()
    startNewDraft(undefined, undefined, workspaceId)
    if (!routeRef.current.start || routeRef.current.projectId || routeRef.current.inbox) return
    leaveStageBoard()
    if (held || session.homeComposerState.newChoicesLocked) {
      if (workspaceId !== startProjectId || session.creator || submission.fork) setToast({ text: COPY.originalDraft, tone: 'ok' })
      return
    }
  })
  // Invoked by an explicit "keep & switch" action or a parked draft row. The quick-start '+' still protects the active target.
  const openProjectDraft = useStableCallback((workspaceId: string) => {
    if (switchToProjectDraft(workspaceId)) leaveStageBoard()
  })
  const switchToProjectDraft = useStableCallback((workspaceId: string) => {
    const unassignedOnly =
      canStart
      && !session.canSwitchDraft()
      && (!choice.workspaceId || choice.workspaceId === 'default')
      && session.hasStartDraft()
      && !session.creator
      && !submission.fork
    if (!canStart || !session.canSwitchDraft()) {
      setToast({ text: unassignedOnly ? COPY.unassignedSwitch : COPY.blockedSwitch, tone: 'error' })
      return false
    }
    if (remoteStageActive) returnToLocalStage()
    if (!routeRef.current.start) {
      setRoute({ entry: 'sessions', start: true })
      if (!routeRef.current.start) return false
    }
    if (!session.switchProjectDraft(workspaceId)) {
      setToast({ text: COPY.blockedSwitch, tone: 'error' })
      return false
    }
    showHome()
    return true
  })
  const startUnassigned = useStableCallback(() => startInProject('default'))
  const deferredProjectChoice = useRef<string | undefined>(undefined)
  const openProjectPage = (page: ShellRoute) => {
    const id = page.projectId
    if (!id || !catalog?.workspaces.some(w => w.id === id && w.id !== 'default')) return
    if (remoteStageActive) returnToLocalStage()
    drawer.setOpen(false)
    closeSettings()
    setProfile(null)
    leaveBoard()
    setRoute(page)
    if (routeRef.current.projectId !== id) return
    // Viewing the lead's discussion must not reconfigure a dormant Code composer or probe its attachment support.
    if (snapshot.projectCoordinators?.some(p => p.projectId === id && p.coordinator)) {
      deferredProjectChoice.current = undefined
      return
    }
    if (!session.hasStartDraft() && !session.homeComposerState.newChoicesLocked) {
      deferredProjectChoice.current = undefined
      restoreOrChooseProject(id)
    } else if (session.homeComposerState.newChoicesLocked) {
      deferredProjectChoice.current = id
    }
  }
  /** Opens a project page where the visit of this route left it. */
  const returnToProject = useStableCallback((page: ShellRoute) => {
    projectPlaces.returning = page
    openProjectPage(page)
    if (routeRef.current !== page) projectPlaces.returning = undefined
  })
  const showProject = useStableCallback(
    (id: string, itemId?: string, withSettings?: boolean | 'governance', projectSkillAgentId?: string) => {
      openProjectPage({
        entry: 'sessions',
        start: true,
        projectId: id,
        ...(itemId ? { projectItemId: itemId } : {}),
        ...(withSettings ? { projectSettings: withSettings } : {}),
        ...(withSettings === 'governance' && projectSkillAgentId ? { projectSkillAgentId } : {}),
      })
    },
  )
  useLayoutEffect(() => {
    const id = deferredProjectChoice.current
    if (!id) return
    if (route.entry !== 'sessions' || !route.start || route.projectId !== id) {
      deferredProjectChoice.current = undefined
      return
    }
    if (snapshot.projectCoordinators?.some(p => p.projectId === id && p.coordinator)) {
      deferredProjectChoice.current = undefined
      return
    }
    if (!session.homeComposerState.newChoicesLocked) {
      deferredProjectChoice.current = undefined
      if (!session.hasStartDraft() && choice.workspaceId !== id) restoreOrChooseProject(id)
    }
  }, [
    route.entry,
    route.start,
    route.projectId,
    choice.workspaceId,
    snapshot.projectCoordinators,
    session.homeComposerState.newChoicesLocked,
  ])
  const showRemoteProject = useStableCallback((hostId: string, id: string, itemId?: string) => {
    if (hostId === ownHostId) return showProject(id, itemId)
    drawer.setOpen(false)
    navigateComputer(hostId, { kind: 'project', workspaceId: id, ...(itemId ? { itemId } : {}) })
  })
  const startIn = canStart ? startInProject : undefined
  const startWithoutProject = canStart ? startUnassigned : undefined

  /** The start screen's computer picker: the new session moves to another computer and takes its words along. */
  const switchStartComputer = useStableCallback((nextHostId: string, draftText: string, hadAttachments: boolean) => {
    if (nextHostId === ownHostId) return
    navigateComputer(nextHostId, { kind: 'new-session' }, draftText || undefined, () => {
      // Moved, not copied: the words now stand in that computer's input. Files do not cross computers.
      if (draftText) submission.setDraft('')
      if (hadAttachments) {
        attachmentDraft.clear()
        const targetName = desktopComputers?.computers.find(item => item.hostId === nextHostId)?.name ?? ''
        if (targetName) setToast({ text: COPY.switchedDropAttachments(targetName), tone: 'ok' })
      }
    })
  })
  const markAllUnifiedNotificationsRead = useStableCallback(() => {
    const remoteReadIds = unifiedNotificationCenter.entries
      .filter(entry => Boolean(entry.hostId) && !isActionRequiredEntry(entry) && entry.unread)
      .map(entry => entry.eventId)
    if (remoteReadIds.length > 0) {
      session.updateNotificationLedger(previous => {
        const merged = [...new Set([...previous.readIds, ...remoteReadIds])].slice(-256)
        return merged.length === previous.readIds.length ? previous : { ...previous, readIds: merged }
      })
    }
    session.markAllNotificationsRead()
  })
  const clearUnifiedReadNotifications = useStableCallback(() => {
    const remoteClearIds = unifiedNotificationCenter.entries
      .filter(entry => Boolean(entry.hostId) && !isActionRequiredEntry(entry) && !entry.unread)
      .map(entry => entry.eventId)
    if (remoteClearIds.length > 0) {
      session.updateNotificationLedger(previous => ({
        readIds: [...new Set([...previous.readIds, ...remoteClearIds])].slice(-256),
        dismissedIds: [...new Set([...previous.dismissedIds, ...remoteClearIds])].slice(-256),
      }))
    }
    session.clearReadNotifications()
  })
  const activeTask = conversationVisible && selectedId ? selectedId : undefined
  const activeRoom = route.entry === 'agents' ? route.roomId : undefined
  useStageNavigation(
    ownHostId,
    {
      space: localSpace,
      // A session kept mounted under the start page is not on stage; its row still leads back on click.
      ...(selectedId && !route.start ? { taskId: selectedId } : {}),
      ...(profileOwner && !route.start ? { agentId: profileOwner } : {}),
      ...(activeRoom ? { roomId: activeRoom } : {}),
      ...(route.projectId && !board ? { workspaceId: route.projectId } : {}),
      ...(route.inbox && !board ? { inbox: true as const } : {}),
    },
    harness.failure === null,
    refresh,
    (target, carried) => {
      if (document.querySelector('dialog:modal:not(.settings-overlay)') || remoteRestarting) return 'busy'
      if (!access.scopes.has('view') || connection === 'offline') return 'unavailable'
      if (target.kind === 'settings') {
        if (!settingsSections(snapshot, access, remoteControl !== null, sshPlugins).includes(target.section)) return 'unavailable'
        openSettings(target.section)
        return 'opened'
      }
      if (target.kind === 'project' && !catalog?.workspaces.some(w => w.id === target.workspaceId && w.id !== 'default'))
        return 'unavailable'
      if (target.kind === 'new-session' && target.workspaceId) {
        if (!catalog?.workspaces.some(item => item.id === target.workspaceId && !item.unavailable)) return 'unavailable'
        if (startProjectId !== target.workspaceId && session.hasStartDraft()) return 'draft'
      }
      if (target.kind === 'new-session' && (!canStart || session.homeComposerState.newChoicesLocked)) return 'busy'
      if (target.kind === 'session') {
        const hit = snapshot.tasks.find(task => task.id === target.taskId && !task.archived)
        const destination = projectForCoordinator(snapshot, target.taskId)
        if ((!destination && (!hit || hit.projectCoordinatorOf)) || hit?.reviewOf) return 'unavailable'
        if (destination && !catalog?.workspaces.some(item => item.id === destination)) return 'unavailable'
        if (hit?.roomOf && !snapshot.agentRooms?.some(room => room.id === hit.roomOf!.roomId && !room.archived)) return 'unavailable'
      }
      if (target.kind === 'agent' && !findAgent(snapshot, target.agentId)) return 'unavailable'
      if (target.kind === 'new-agent' && (!readsAgents(snapshot) || !access.scopes.has('run'))) return 'unavailable'
      if (target.kind === 'room' && !snapshot.agentRooms?.some(room => room.id === target.roomId && !room.archived)) return 'unavailable'
      if (target.kind === 'add-project' && !remoteControl) return 'unavailable'
      if (target.kind === 'space' && target.space === 'agents' && !readsAgents(snapshot)) return 'unavailable'
      // Words moved here from another computer's input join the new session's, never those of the session open here.
      if (target.kind === 'new-session' && carried && !session.receiveStartDraft(carried)) return 'busy'
      closeSettings()
      closeMarketplace()
      leaveBoard()
      setProfile(null)
      switch (target.kind) {
        case 'inbox':
          showInbox(target.key)
          break
        case 'project':
          showProject(target.workspaceId, target.itemId)
          break
        case 'new-session':
          if (target.workspaceId) startInProject(target.workspaceId)
          else startNew()
          break
        case 'session': {
          const destination = projectForCoordinator(snapshot, target.taskId)
          if (destination) {
            showProject(destination)
            break
          }
          const hit = snapshot.tasks.find(task => task.id === target.taskId && !task.archived)
          if (hit?.roomOf) {
            openAgentRoom(hit.roomOf.roomId)
            break
          }
          if (target.messageId) {
            const turn = { messageId: target.messageId, afterPass: currentSyncPass() }
            setNotified({ id: target.taskId, read: true, arrived: false, turn })
            // The transcript kept here may be older than the turn asked for.
            void refresh()
          } else openNotified(target.taskId, true)
          break
        }
        case 'new-agent':
          openMyAgent({ id: 'new' }, true)
          break
        case 'agent':
          openMyAgent({
            id: target.agentId,
            ...(target.tab === 'code' || target.tab === 'collaboration'
              ? ({ tab: 'home', work: target.tab } as const)
              : target.tab
                ? { tab: target.tab }
                : {}),
          })
          break
        case 'room':
          openAgentRoom(target.roomId)
          break
        case 'add-project':
          openRemoteProjectPicker(true)
          break
        case 'space':
          moveSpace(target.space)
          break
      }
      return 'opened'
    },
    target => {
      switch (target.kind) {
        case 'session': {
          const destination = projectForCoordinator(snapshot, target.taskId)
          if (destination) return route.projectId === destination
          const hit = snapshot.tasks.find(task => task.id === target.taskId && !task.archived)
          return hit?.roomOf ? activeRoom === hit.roomOf.roomId : activeTask === target.taskId
        }
        case 'inbox':
          return !!route.inbox && route.inboxKey === target.key
        case 'project':
          return route.projectId === target.workspaceId && (!target.itemId || route.projectItemId === target.itemId)
        case 'new-session':
          return !route.projectId && !route.inbox && !!route.start && (!target.workspaceId || workspaceId === target.workspaceId)
        case 'agent':
          return !route.start && profileOwner === target.agentId
        case 'new-agent':
          return route.entry === 'agents' && route.myAgent?.id === 'new'
        case 'room':
          return activeRoom === target.roomId
        case 'settings':
          return settings?.section === target.section
        case 'add-project':
          return remoteFolderDialog !== null
        case 'space':
          return localSpace === target.space
      }
    },
  )
  const connectionTrouble = Boolean(harness.error) || connection === 'reconnecting' || connection === 'offline'
  // What is known about why the Host does not answer: main's own view on the desktop, else the Host's announcement.
  // Main's view is of this Mac's Host; it explains nothing about another computer's.
  const shellHost = layer ? undefined : lifecycle.view?.host
  const hostProblemLine = shellHost && shellHost.status !== 'running' ? hostLine(shellHost) : null
  const hostProblemText = hostProblemLine?.text ?? null
  const hostProblemTone = hostProblemLine?.tone ?? null
  const hostProblem = useMemo(
    () => (hostProblemText !== null && hostProblemTone !== null ? { tone: hostProblemTone, text: hostProblemText } : null),
    [hostProblemText, hostProblemTone],
  )
  // A reconnect that ends within a second is never shown, and a notice once shown stays long enough to read. What will not
  // pass by itself (no network, the Host's own word, main's view of it, the Host answering with an error) shows at once.
  const failureKind = harness.failure?.kind
  // While `/snapshot` answers without error (`failure === null`), allow a slightly wider 2.5 s window for an SSE rotation
  // and its authority check to settle silently before showing 「实时更新已中断，正在重连…」; real failures keep 0 ms / 1 s.
  const connectionProblem = useGrace(
    connectionTrouble,
    connection === 'offline'
      || harness.hostNotice !== null
      || hostProblem !== null
      || failureKind === 'host-error'
      || failureKind === 'refused',
    harness.failure === null ? 2_500 : GRACE_DELAY_MS,
  )
  /** The connection as indicators draw it: healthy until the problem shows, and the problem's own state while it stays. */
  const troubleShown = useLatched<ConnectionStatus>(connection === 'offline' ? 'offline' : 'reconnecting', connectionTrouble)
  const connectionShown: ConnectionStatus = connectionProblem ? troubleShown : connectionTrouble ? 'connected' : connection
  // Live parts freeze at the last time known up, only once the page says the connection is down.
  const frozenAt = connectionProblem ? downSince : undefined
  const computer =
    layer || currentShell()?.remote
      ? (desktopComputers?.computers.find(item => item.hostId === (layer ? ownHostId : activeHostId))?.name
        ?? computerLabel(false, snapshot.hostName))
      : computerLabel(access.local, snapshot.hostName)
  useEffect(() => {
    setErrorComputer(api, computer)
  }, [api, computer])
  // The Host started before this page was built: it may lack what the page calls (core/build.ts).
  const oldHost = hostIsOlder(snapshot.build, undefined, {
    apiVersion: snapshot.apiVersion,
    uiMode: snapshot.uiMode,
    remote: Boolean(currentShell()?.remote),
  })
    ? oldHostWords(computer, shellHost !== undefined, { headless, canRemoteRestart: remoteControl !== null })
    : null
  const notice = harness.hostNotice ? hostNoticeCopy(harness.hostNotice, computer) : null
  // The title and 重试 say it; only a reason of the Host's own, or how it comes back, adds a line.
  // Words of the problem while it lasts, kept while its notice stays a moment longer.
  const { title: connectionTitle, text: connectionText } = useLatched(
    connectionWords(connection, notice, hostProblem, harness.failure, computer),
    connectionTrouble,
  )
  const devMode = host?.devMode === true
  const level = current?.permission?.level ?? summary?.level

  const browseFiles = () => {
    if (route.start) {
      if (canBrowseDraftFiles) {
        draftFileTabs.select(undefined)
        setDraftFilesOpen(true)
      }
      return
    }
    if (!canBrowseFiles) return
    if (showingTab('files')) closePanel()
    else showSurface({ kind: 'files' })
  }
  const openFolder = useStableCallback((sessionId: string, root: string, path: string, replaceTabId?: string): void => {
    if (!canBrowseFiles || fileContext?.kind !== 'session' || fileContext.sessionId !== sessionId) return
    if (replaceTabId) {
      if (fileTabs.active?.id === replaceTabId) fileTabs.close(replaceTabId, () => openFolder(sessionId, root, path))
      return
    }
    fileTabs.setTreeView(viewOfFolder(root, path, fileTabs.treeView))
    setFolderNavigation(previous => previous + 1)
    showSurface({ kind: 'files' })
  })
  const searchFiles = () => {
    setCommandMode('files')
    setCommandOpen(true)
  }
  /**
   * On close, the keys go back to the composer unless what ran took them: the find bar, a dialog, or a page without a
   * composer. A touch screen keeps its keyboard down.
   */
  const closePalette = useStableCallback(() => {
    setCommandOpen(false)
    requestAnimationFrame(() => {
      const composer = composerRef.current
      if (coarse || !composer || composer.disabled || composer.element.offsetParent === null || composer.element.closest('[inert]')) return
      if (document.querySelector('dialog[open]') || document.activeElement?.closest('.find-bar')) return
      composer.focus({ preventScroll: true })
    })
  })
  const returnToFileInput = () => {
    if (route.projectId) {
      projectKeys.current?.('compose')
      return
    }
    if (draftFilesOpen && route.start) {
      setDraftFilesOpen(false)
      requestAnimationFrame(() => homeComposerRef.current?.focus())
      return
    }
    if (placement?.kind === 'sheet') closePanel()
    else if (pageMode) setInfoPage(false)
    requestAnimationFrame(() => composerRef.current?.focus())
  }
  const mentionFile = (mention: FileMention) => {
    if (!mentionChoice.enabled || mentionChoice.refs.length >= 32) return
    submission.setDraft(previous => `${previous.trimEnd()}${previous.trim() ? ' ' : ''}${mentionMarker(mention)} `)
    setFileMentions(previous => [...previous.filter(ref => ref.root !== mention.root || ref.path !== mention.path), mention])
    returnToFileInput()
  }
  const quoteFile = (quote: FileQuote) => {
    const fromDraft = route.start && (draftFilesOpen || directProjectInput)
    const context = fromDraft ? draftFileContext : fileContext
    if (
      !context
      || quote.contextKey !== fileContextKey(context)
      || (!fromDraft && active)
      || (fromDraft ? submission.isTargetBusy(session.creator ? 'creator' : 'new') : submission.pending !== null || submission.sending)
      || (fromDraft ? session.homeComposerState.gate : gate).kind !== 'open'
    )
      return
    const mention =
      quote.file.source === 'attachment' || !mentionChoice.enabled ? undefined : { root: quote.file.root, path: quote.file.path }
    if (
      mention
      && mentionChoice.refs.length >= 32
      && !mentionChoice.refs.some(ref => ref.root === mention.root && ref.path === mention.path)
    )
      return
    const formatted = quoteDraft(quote, mention && mentionMarker(mention))
    const before = submission.readDraft()
    submission.setDraft(previous => previous.trimEnd() + (previous.trim() ? '\n\n' : '') + formatted.text)
    if (mention) setFileMentions(previous => [...previous.filter(ref => ref.root !== mention.root || ref.path !== mention.path), mention])
    for (const [key, value] of quoteSnapshots.current) if (!before.includes(value.marker)) quoteSnapshots.current.delete(key)
    if (quoteSnapshots.current.size >= 32) quoteSnapshots.current.delete(quoteSnapshots.current.keys().next().value!)
    quoteSnapshots.current.set(quote.contextKey + '\n' + quote.file.root + '\n' + quote.file.path, {
      etag: quote.file.etag,
      marker: formatted.marker,
      ...(directProjectInput && snapshot.device.dataScope === 'files' ? { transient: true as const } : {}),
    })
    returnToFileInput()
  }
  const workspaceForFiles =
    fileContext?.kind === 'workspace' ? catalog?.workspaces.find(item => item.id === fileContext.workspaceId) : undefined
  /** Phones: a session is pushed over the list, which stays beneath it, inert, until the session slides away. */
  const phoneSession = phone && (selectedId !== null || (infoPage && filesVisible))
  /** Phones: a session's changes pushed over the list from its row's 「复核 N 处改动」. */
  const phoneReview = usePhoneReview({ phone: phone && selectedId === null, snapshot, isUnread: session.unread, setSeen: session.setSeen })
  const column = usePresence(columnOpen, MOTION.panelExit)
  const lastOpenInspectorWidthRef = useRef(inspectorWidth)
  if (columnOpen) lastOpenInspectorWidthRef.current = inspectorWidth
  const displayedInspectorWidth =
    inspectorDragWidthRef.current ?? (!columnOpen && column.leaving ? lastOpenInspectorWidthRef.current : inspectorWidth)
  // Which way the columns last moved: a fold takes the exit timing. Unchanged state keeps the last direction.
  // `placed`: the right column changed because another page or session was opened, not because it was toggled where the
  // person is. It then takes its place at once: sliding would wrap the conversation anew on every frame of the way.
  const sidebarToggledTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const paneTransitionEnd = useRef<(() => void) | undefined>(undefined)
  const scene = `${route.entry}:${hasStart ? '' : (selectedId ?? '')}`
  const columns = useRef({ right: columnOpen, left: sidebarCollapsed, folding: false, leftJustChanged: false, placed: columnOpen, scene })
  const leftChangedNow = columns.current.left !== sidebarCollapsed
  if (columns.current.right !== columnOpen || leftChangedNow)
    columns.current = {
      right: columnOpen,
      left: sidebarCollapsed,
      folding: (columns.current.right && !columnOpen) || (!columns.current.left && sidebarCollapsed),
      leftJustChanged: leftChangedNow,
      placed: !leftChangedNow && columns.current.scene !== scene,
      scene,
    }
  else {
    columns.current.scene = scene
    columns.current.leftJustChanged = false
  }
  const { folding, placed: columnPlaced } = columns.current
  const lastCommittedColumns = useRef({ left: sidebarCollapsed, right: columnOpen, kind: placement?.kind })
  useLayoutEffect(() => {
    const prev = lastCommittedColumns.current
    const leftChanged = prev.left !== sidebarCollapsed
    const rightChanged = prev.right !== columnOpen
    const rightSliding = rightChanged && !columnPlaced && (placement?.kind === 'column' || prev.kind === 'column')
    lastCommittedColumns.current = { left: sidebarCollapsed, right: columnOpen, kind: placement?.kind }
    if (!leftChanged && !rightSliding) return undefined
    const transitionDuration = (folding ? Math.round(MOTION.panel * 0.7) : MOTION.panel) + 40
    if (leftChanged) {
      // Manage data-sidebar-toggled purely imperatively so React's attribute diff never skips re-applying it after timer cleanup.
      appShell.current?.setAttribute('data-sidebar-toggled', '')
      clearTimeout(sidebarToggledTimer.current)
      sidebarToggledTimer.current = setTimeout(() => {
        appShell.current?.removeAttribute('data-sidebar-toggled')
      }, MOTION.panel + 40)
    }
    paneTransitionEnd.current?.()
    paneTransitionEnd.current = beginPaneTransition(transitionDuration)
    return undefined
  }, [sidebarCollapsed, columnOpen, columnPlaced, placement?.kind, folding])
  useEffect(
    () => () => {
      clearTimeout(sidebarToggledTimer.current)
      paneTransitionEnd.current?.()
    },
    [],
  )
  const page = usePresence(pageMode && infoPage, MOTION.pushExit)
  const closeInfoPage = () => {
    setSubagentView(null)
    setInfoPage(false)
    setFileExpanded(false)
    if (placed.kind === 'sheet') {
      lastFile.current = fileTabs.active?.id
      fileTabs.select(undefined)
      setSurfaceShown(false)
    }
    if (phone && selectedId === null) {
      lastFile.current = fileTabs.active?.id
      fileTabs.select(undefined)
      setSurfaceShown(false)
      showHome()
    }
    panelToggle.current?.focus({ preventScroll: true })
  }
  const leaveSubagentForChat = () => {
    setSubagentView(null)
    if (placement?.kind === 'sheet') closePanel()
    else if (pageMode) closeInfoPage()
    showView('chat')
  }
  // A pushed page holds a place in the browser's history, so the platform's back returns to the page under it.
  const underMarket = marketplace ? pageUnderMarket : route
  useBackLayer(
    phone && underMarket.entry === 'sessions' && !underMarket.start && !keepBoard && selectedId !== null && !popping,
    instant => {
      back(instant)
    },
  )
  useBackLayer(pageMode && panelPageOpen, closeInfoPage)
  useBackLayer(pageMode && inspectedSubagentId !== null, stepBackSubagent)
  // Phones: the list a session is pushed over can no longer hold focus (nor the sheet a new one started from, sliding
  // away), so the page takes it at its way back, as a settings page does; focus already on the page, or in a dialog
  // still open, stays where it is.
  useEffect(() => {
    const editing = pushedDraft.current === selectedId
    pushedDraft.current = null
    if (!phone || selectedId === null || !pushed) return
    const focused = document.activeElement
    if (focused && (main.current?.contains(focused) || focused.closest('dialog[open]'))) return
    // A keyboard user explicitly opening a draft can type immediately. Touch keeps the software keyboard down.
    const input = composerRef.current
    if (editing && !coarse && input && !input.disabled && main.current?.contains(input.element)) {
      input.focus({ preventScroll: true })
      return
    }
    main.current?.querySelector<HTMLElement>('.topbar[data-phone] .topbar-back')?.focus({ preventScroll: true })
  }, [phone, selectedId, pushed, main, composerRef, coarse])

  return {
    ...session,
    notificationCenter: unifiedNotificationCenter,
    markAllNotificationsRead: markAllUnifiedNotificationsRead,
    clearReadNotifications: clearUnifiedReadNotifications,
    choose,
    api,
    layer,
    onStage,
    frame,
    codePins,
    pageUnderMarket,
    ownHostId,
    switchStartComputer,
    external,
    folding,
    columnPlaced,
    route,
    setRoute,
    replaceRoute,
    board,
    boardOnStage,
    boardWindow,
    railed,
    keepBoard,
    showChat: leaveBoard,
    showView,
    openBoard,
    openItem,
    askBoardNew,
    entries,
    goEntry,
    phoneBackLabel: itemReturn ? SHELL_COPY.backToItem : (projectReturnLabel ?? COPY.backToSessions),
    space,
    goSpace,
    sidebarLens,
    setLens,
    needsYou,
    inboxCount,
    inboxRail,
    inboxOrigin: inboxOrigin.current?.scope === sessionListScope ? inboxOrigin.current : undefined,
    rememberInboxItem,
    needsYouHere,
    visitInbox,
    leaveInbox,
    showInbox,
    focusComputer,
    computerFocus,
    waits,
    chatUnread,
    delegate,
    titleSlot,
    setTitleSlot,
    appShell,
    titlebar,
    ...computers,
    returnToLocalStage,
    sidebarColumn,
    workbenchRail,
    windowRail,
    stageGutter,
    frameEntry,
    railWidth,
    sidebarToggle,
    tabletRail,
    resetInspector,
    harness,
    snapshot,
    selectedId,
    adoptAgent,
    refresh,
    resync,
    connection,
    phoneSession,
    phoneReview,
    conversationEpoch,
    viewport,
    coarse,
    preferences,
    phone,
    drawerMode,
    windowWidth,
    projectOrder,
    reorderProjects,
    infoPage,
    setInfoPage,
    showHome,
    phoneSearching,
    setPhoneSearching,
    popping,
    setPopping,
    pushed,
    setPushed,
    popTimer,
    sidebarShut,
    sidebarSnapping,
    setSidebarSnapping,
    snapTimer,
    snapSidebar,
    navigation,
    main,
    setupTrigger,
    homeComposerRef,
    searchRef,
    commandMode,
    setCommandMode,
    commandOpen,
    setCommandOpen,
    shortcutsOpen,
    setShortcutsOpen,
    closePalette,
    findOpen,
    setFindOpen,
    findFocus,
    search,
    setSearch,
    promptTemplates,
    contentSearch,
    searchTarget,
    setSearchTarget,
    filter,
    setFilter,
    agentsFilter,
    setAgentsFilter,
    agentsExpanded,
    setAgentsExpanded,
    panelToggle,
    infoPageRef,
    infoBack,
    lifecycle,
    audit,
    fileContext,
    fileAuthority,
    savedFileTabs,
    draftFileContext,
    draftFileTabs,
    directProjectInput,
    draftFilesOpen: draftFilesOpen && route.start === true && canBrowseDraftFiles,
    setDraftFilesOpen,
    canBrowseDraftFiles,
    previewAllowed,
    fileTabs,
    fileExpanded,
    setFileExpanded,
    filesOpen,
    canViewChanges,
    canViewOutputs,
    changesOpen,
    outputsOpen,
    canDeliver,
    deliveryOpen,
    hasTerminal,
    canTerminal,
    terminalOpen,
    terminalTarget,
    terminalKey,
    terminalUnavailable,
    terminalLocation,
    terminalRequested: terminalKey !== undefined && terminalIntent === terminalKey,
    terminalDock,
    projectKeys,
    terminalKeys,
    terminalToggle,
    closeTerminal,
    openTerminal,
    revealTerminal,
    dockHeight,
    liveDockHeight: dockDragHeightRef.current ?? dockHeight,
    dockLimit,
    startDockDrag,
    resizeTerminal,
    resetTerminal,
    sessionTerminal,
    homeInspector,
    homeInspectorOpen,
    toggleTerminal,
    browserShell,
    browserProject,
    canBrowser,
    browserList,
    browserOpen,
    browserAgentActive,
    browserLinks,
    trackBrowserPage,
    designDraft,
    floatingPage:
      floatEnabled
      && conversationVisible
      && !underSettings
      && !profileColumn
      && !inspectedSubagentId
      && !showingTab('browser')
      && browserProject
      && floatingPage?.sessionId === summary?.id
        ? floatingPage
        : undefined,
    expandBrowserPage,
    dismissBrowserPage,
    deviceAgentActivity,
    deviceAgentActive,
    simulatorDevicesRevision,
    toggleBrowser,
    browserRequest,
    openInBrowser,
    showSurface,
    emptyTakesFocus,
    closePanel,
    panelShown,
    sessionPanelOpen,
    panelSelected,
    panelVisible,
    sessionAppPages,
    panelChoiceList,
    panelAvailable,
    choosePanel,
    closePanelTabKey,
    appFocused,
    notificationsOpen,
    setNotificationsOpen,
    panelAdd,
    terminalInPanel,
    terminalRequest,
    moveTerminal,
    panelTerminal,
    openChanges,
    toggleChanges,
    openChangesTab,
    changesTarget,
    outputsTarget,
    changesTotals,
    setChangesTotals,
    canBrowseFiles,
    openFolder: canBrowseFiles && fileContext?.kind === 'session' ? openFolder : undefined,
    folderNavigation,
    filesVisible,
    contextKey,
    storedSidebar,
    placement,
    pageMode,
    columnOpen,
    workspacePanelOpen,
    sidebarCollapsed,
    drawer,
    focusAfterToggle,
    saveSidebar,
    openFile,
    openLibraryFile,
    closeLastFileToProfile,
    startNew,
    startOnStage,
    startHere,
    visitHome,
    startNewDraft,
    back,
    openSettings,
    settings: settingsOpen ? settings : null,
    underSettings,
    closeSettings,
    openAgentPage,
    openMyAgent,
    openAgentTopics,
    openAgentSchedules,
    openAgentRoom,
    projectWorkIndex,
    projectWorkSelection,
    setProjectWorkSelection,
    collaborationPending: receiptState.pending,
    evidence: evidenceAllowed && evidence?.authority === snapshotAuthority(snapshot) ? evidence.selection : undefined,
    openEvidence,
    closeEvidence,
    projectBrowserVisible,
    browseCodeProjects: canBrowseCodeProjects ? openProjectBrowser : undefined,
    closeProjectBrowser,
    projectWorkDecisions,
    projectWorkRecipients,
    firstChatDrafts,
    firstChatDraftScope,
    agentDraftSeed: agentDraftSeed?.scope === firstChatDrafts ? agentDraftSeed : undefined,
    consumeAgentDraftSeed,
    askAgentAboutProject,
    fillAgentDraft,
    focusChatDraft: coarse ? undefined : () => focusNextFrame(composerRef),
    canContinueCodeQuestion,
    continueCodeQuestion,
    openProjectSession,
    openAgentSession,
    agentSessionView,
    setAgentSessionView,
    restoringBatch: restoringProject?.batch ? { id: restoringProject.batch, sessionId: restoringProject.target.sessionId } : undefined,
    restoringDelegatedSession:
      restoringProject?.origin.kind === 'chat' && !restoringProject.origin.anchor && !restoringProject.batch
        ? restoringProject.target.sessionId
        : undefined,
    restoringAgentSession:
      restoringProject?.origin.kind === 'workbench' && restoringProject.origin.work === 'code'
        ? restoringProject.target.sessionId
        : undefined,
    restoringTeam: restoringProject?.origin.kind === 'workbench' ? restoringProject.origin.teamId : undefined,
    restoringHomeMore:
      restoringProject?.origin.kind === 'agents-home' && restoringProject.origin.more ? restoringProject.target.sessionId : undefined,
    projectReturnLabel,
    /** The page's own back control leads along the trail (phones) instead of to the list the page is on. */
    onTrail: trailOrigin !== undefined,
    returnToProjectWork,
    profileOwner,
    profileReadable,
    profileShown,
    profileRetained,
    profileColumn,
    openProfile,
    closeProfile,
    toggleProfile,
    openApp,
    frameShortcut,
    delegation,
    agentRemovals,
    handleAgentDeleted,
    agentMentions,
    agentBatches,
    openMentionTarget,
    restoringExchange: returningToMention ? mentionVisit.mentionId : undefined,
    mentionReturnLabel: atMentionTarget
      ? COPY.backToAgent(escapeSecurityText(ownerName(listedAgents(snapshot), mentionVisit.source)))
      : undefined,
    returnToMention,
    editingProject,
    openProjectEditor,
    closeProjectEditor,
    canAddFolders,
    renderProjectSummary,
    openPluginSettings,
    creatorDraftTarget,
    setCreatorDraftTarget,
    canReviewDrafts,
    showCreatorDraft,
    canBrowseMarketplace,
    marketplaceVisited: marketAvailable && marketplaceVisit !== null,
    marketplaceSource,
    setMarketplaceSource,
    marketplacePluginId,
    setMarketplacePluginId,
    closeMarketplace,
    marketplaceBackInPage: !sidebarColumn || marketOrigin !== null,
    canAddPlugins,
    marketplace,
    givenWay,
    marketFocus,
    marketplacePath: marketplace && canBrowseMarketplace ? marketplaceUrl(location.href, true) : undefined,
    marketplaceOverHome: marketplace && underMarket.entry === 'sessions' && underMarket.start === true && !keepBoard,
    openMarketplace,
    openAddPlugin,
    dismissMarketplace,
    manageMarketPlugin,
    openCreator,
    openSearch,
    searchShortcut,
    manageProviders,
    folders,
    remoteControl,
    sshPlugins,
    openSshTools,
    toggleSshTools,
    sshDockOpen,
    anySshDockOpen,
    headless,
    remoteFolderDialog,
    closeRemoteFolderDialog,
    onRemoteFolderAdded,
    remoteRestarting,
    remoteRestartBusy,
    setRemoteRestartBusy,
    restartRemoteHost,
    pickProject,
    createProject,
    chooseProject,
    createProjectAndStart,
    newChoicesLocked,
    canAddComputer,
    inspectorBeside,
    setInlinePanel,
    inlinePanelWidth: inlinePanel?.width ?? 0,
    sidebarLimit,
    sidebarWidth,
    liveSidebarWidth: sidebarDragWidthRef.current ?? sidebarWidth,
    liveInspectorWidth: displayedInspectorWidth,
    inspectorLeaving: column.leaving && !columnPlaced && placement?.kind === 'column',
    setSidebarShut,
    toggleSidebar,
    startSidebarDrag,
    resetSidebar,
    resizeSidebar,
    setColumnOpen,
    togglePanel,
    conversationWidth: windowWidth - panelLeft - (columnOpen && placement?.kind === 'column' ? inspectorWidth : 0),
    workbenchKeys,
    inspectorResize,
    revealContextRow,
    inspectedSubagentId,
    inspectSubagent,
    stepBackSubagent,
    stopSubagent,
    moveToBackground,
    leaveSubagentForChat,
    contextToolMessageId: activeContextRow?.kind === 'tool' ? activeContextRow.messageId : undefined,
    revealMessageId,
    itemReturn,
    returnToWorkItem,
    openWorkItem,
    openWorkItemSession,
    proposalWrites,
    selectSearchHit,
    searchResults,
    archiveBatch,
    archiveUndo,
    startWithoutProject,
    findReveal,
    topHarness,
    savedProject,
    project,
    demo,
    titleMenu,
    topMenu,
    handoffs,
    canStart,
    startIn,
    openProjectDraft,
    showProject,
    showRemoteProject,
    returnToProject,
    projectPlaces,
    leaving,
    panelLeft,
    panelInset,
    quickChatBeside,
    setQuickChatDock,
    setReadingProject,
    connectionProblem,
    /** The connection as the page's indicators draw it (`useGrace`); writes and waits go by `connection`. */
    connectionShown,
    /** Why the open session could not be read while the Host answers; shown at that session, never as the connection. */
    sessionError: harness.sessionError,
    frozenAt,
    changesLink,
    deliveryLink,
    openToolDiff,
    openOutputs: canViewOutputs ? openOutputs : null,
    shellHost,
    hostProblem,
    computer,
    notice,
    connectionTitle,
    connectionText,
    oldHost,
    devMode,
    level,
    browseFiles,
    searchFiles,
    mentionFile,
    quoteFile,
    workspaceForFiles,
    column,
    page,
    closeInfoPage,
    liveDetail: harness.liveDetail,
    retainedDetail: harness.retainedDetail,
  }
}

export type ShellState = ReturnType<typeof useShellLayout>
