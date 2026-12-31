import { useProjectTransfer } from './ProjectTransfer.tsx'
import { ReferenceDrag } from '../conversation/referenceDrag.ts'
import { projectStages } from './projectTaskFilter.ts'
import { QuickChatButton } from './QuickChat.tsx'
import { ProjectLog } from './ProjectLedger.tsx'
import { useProjectLedger } from './useProjectLedger.ts'
import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronLeft, PanelRight, Plus, Terminal, MessagesSquare, X, FolderGit2, FilePenLine } from 'lucide-react'
import {
  beginPaneTransition,
  Button,
  Icon,
  IconButton,
  LaptopGlyph,
  Menu,
  Modal,
  MOTION,
  ResizeHandle,
  usePresence,
  type MenuTriggerProps,
  type ResizePhase,
} from '@latch-code/ui'
import type { WorkspaceInfo } from '@latch-code/protocol'
import { useBackLayer } from '../hooks/backStack.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useVisualViewportFit } from '../hooks/useVisualViewportFit.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { hostNow } from '../core/hostClock.ts'
import { currentShell } from '../core/shell.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { readPreferences, setPreference } from '../preferences.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { ProjectIcon, projectName } from '../projects.tsx'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { useProjectBranch } from '../components/projectTree.ts'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { AgentDispatch } from '../agents/AgentDispatch.tsx'
import { findAgent, readsAgents } from '../agents/model.ts'
import { workbenchDraftState } from '../agents/workbench.ts'
import { WorkBoardNew, type NewMode } from '../board/WorkBoardNew.tsx'
import { CONVERSATION_MIN, placeRightPanel, PROJECT_PANEL_DEFAULT, RIGHT_PANEL_MIN, rightPanelMax } from './panelLayout.ts'
import { SHELL_COPY } from './copy.ts'
import { DraftFilePanel } from './DraftFilePanel.tsx'
import { ProjectAgents } from './ProjectAgents.tsx'
import { MoreFacets } from './ProjectFacets.tsx'
import { ProjectSettings, ProjectError, type ProjectSettingPage } from './ProjectSettings.tsx'
import { useProjectVisit } from './useProjectVisit.ts'
import { ProjectConversation, type ProjectPage } from './ProjectConversation.tsx'
import ProjectRoutines, { ProjectRoutineManager, type RoutineTarget } from './ProjectRoutines.tsx'
import { TaskReview } from './ProjectReview.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import type { ProjectFilter } from './ProjectTaskSearch.tsx'
import { ProjectHandoff } from './ProjectHandoff.tsx'
import { ProjectBrief } from './ProjectBrief.tsx'
import { ProjectTasks } from './ProjectTasks.tsx'
import { projectAgents } from './projectAgents.ts'
import { cardsInProject, type ProjectFocus, type ProjectPanelTab } from './projectCards.ts'
import { keptPlace, type TaskListView } from './projectPlace.ts'
import { useProjectController, type ProjectBuffers } from './useProjectController.ts'
import { usePanelResize } from './usePanelResize.ts'
import type { ShellState } from './useShellLayout.tsx'
import '../styles/lazy/project.css'

const COPY = defineCopy(
  {
    facets: '项目导航',
    homeFacet: '总览',
    roomFacet: '聊天室',
    proofFacet: '验收',
    rulesFacet: '约定',
    govFacet: '环境与治理',
    roomDecisionWait: '聊天室有问题需要你确认',
    govWait: '治理设置有提醒需要你处理',
    lead: '统筹',
    start: '开始',
    views: '任务视图',
    view: '视图',
    tasks: '任务',
    taskCounts: (all: number, need: number) => '共 ' + all + ' 项任务，' + need + ' 项需要你',
    files: '文件',
    quotePolicy: '切换会话后，保留你写的文字，移除文件摘录。',
    changes: '改动',
    routines: '定时任务',
    panel: '侧边面板',
    panelWidth: '调整侧边面板宽度',
    role: '指定统筹',
    roleTitle: '项目统筹与记忆',
    new: '新建任务',
    newCode: '新建代码会话',
    room: '聊天室',
    createRoom: '新建项目聊天室',
    terminal: '终端',
    locked: '这台设备没有浏览项目文件的权限。',
    hidden: '隐藏侧边面板',
    show: '显示侧边面板',
    draft: '另一份新会话草稿已保留。先处理原草稿，避免把内容发到错误的项目。',
    returnDraft: '返回原草稿',
    held: '新会话草稿已保留',
    heldAt: '原草稿所在项目',
    heldHelp: '先回到原草稿发送或清空内容，再在这里新建会话。',
    keepHelp: '文字会留在原项目。可以随时从会话列表里的「新会话草稿」继续编辑。',
    keep: '保留原草稿，在此新建',
    resume: '继续此项目草稿',
    continue: '在此项目新建会话',
    readonly: '你可以查看项目状态。这台设备没有发起会话的权限。',
    local: '本机',
    tasksTitle: '项目任务',
    panelClose: '关闭侧边面板',
  },
  {
    facets: 'Project navigation',
    homeFacet: 'Overview',
    roomFacet: 'Rooms',
    proofFacet: 'Review',
    rulesFacet: 'Memory',
    govFacet: 'Governance',
    roomDecisionWait: 'A question in the room needs your decision',
    govWait: 'Project safeguards need you',
    lead: 'Coordinator',
    start: 'Start',
    views: 'Task views',
    view: 'View',
    tasks: 'Tasks',
    taskCounts: (all: number, need: number) => 'Total tasks ' + all + ', need you ' + need,
    files: 'Files',
    quotePolicy: 'Switching conversations keeps your text and removes file excerpts.',
    changes: 'Changes',
    routines: 'Schedules',
    panel: 'Side panel',
    panelWidth: 'Resize side panel',
    role: 'Assign coordinator',
    roleTitle: 'Project coordinator and memory',
    new: 'New task',
    newCode: 'New Code session',
    room: 'Rooms',
    createRoom: 'New project room',
    terminal: 'Terminal',
    locked: 'This device cannot browse project files.',
    hidden: 'Hide side panel',
    show: 'Show side panel',
    draft: 'A new session draft for another project has been kept. Finish it before starting here.',
    returnDraft: 'Return to draft',
    held: 'New session draft saved',
    heldAt: 'Original project',
    heldHelp: 'Send or clear the draft before starting a session here.',
    keepHelp: 'Your text stays in its original project. Resume it anytime from “New session draft” in the session list.',
    keep: 'Keep draft and start here',
    resume: 'Resume this project’s draft',
    continue: 'Start in this project',
    readonly: 'You can review this project. This device cannot start a session.',
    local: 'Here',
    tasksTitle: 'Project tasks',
    panelClose: 'Close side panel',
  },
)

interface Props {
  shell: ShellState
  workspace: WorkspaceInfo
  buffers: ProjectBuffers
  children: ReactNode
  onBack: () => void
}

export default function ProjectWorkspace({ shell, workspace, buffers, children, onBack }: Props) {
  const { route, phone, snapshot, access, appShell, panelInset, windowWidth } = shell
  useShortcutBindings()
  useVisualViewportFit(appShell, shell.coarse && shell.onStage && !shell.layer && !shell.settings && !shell.board, true)
  const id = workspace.id
  const name = projectName(workspace)
  const state = useProjectController(shell, id, buffers)
  const { projectPlaces } = shell
  const [left] = useState(() => (projectPlaces.returning === route ? projectPlaces.left.get(route) : undefined))
  const ledger = useProjectLedger(shell, id, shell.onStage && !state.locked, left?.ledger)
  const channel = useContext(ReferenceDrag)
  const transfer = useProjectTransfer()
  const acceptsDrop = useStableCallback((source: { id: string }) => {
    const t = shell.snapshot.tasks.find(task => task.id === source.id)
    return (
      !!t
      && !t.archived
      && !t.generalChat
      && !t.agent
      && !t.agentPrivate
      && !t.roomOf
      && !t.reviewOf
      && !t.projectCoordinatorOf
      && !!transfer
      && shell.onStage
      && !shell.board
      && !shell.underSettings
      && !state.locked
      && ledger.canWrite
    )
  })
  useLayoutEffect(() => {
    if (!channel || !transfer || !ledger.canWrite) return
    const target = { accepts: acceptsDrop, add: (source: { id: string }) => transfer({ sessionId: source.id, targetProjectId: id }) }
    channel.project.current = target
    return () => {
      if (channel.project.current === target) channel.project.current = null
    }
  }, [channel, transfer, id, acceptsDrop, ledger.canWrite])
  const routeRecord = route.projectItemId?.match(/^(proposal:|excerpt:)/u) ? route.projectItemId : undefined
  const { row, tree } = useProjectBranch(id)
  const lead = state.coordinator
  const agent = lead && findAgent(snapshot, lead.agentId)
  const cards = useMemo(() => cardsInProject(snapshot, id, hostNow(shell.api)), [snapshot, id, shell.api])
  // Keep the same review and receipt outside the responsive panel. Resizing must not discard an in-flight request.
  const [handoff, setHandoff] = useState<string>()
  const authority = snapshotAuthority(snapshot)
  const [kept] = useState(() => keptPlace(left, authority, cards))
  const [record, selectRecord] = useState<string | undefined>(kept ? undefined : routeRecord)
  const [routine, manage] = useState<{ project: string; scope: string; target: RoutineTarget }>()
  const editingRoutine =
    routine
    && routine.project === id
    && routine.scope === authority
    && snapshot.device.dataScope === 'all'
    && shell.catalog?.features?.automations
  if (routine && !editingRoutine) manage(undefined)
  const closeRoutine = useStableCallback(() => manage(undefined))
  const handing = !!handoff && handoff === authority && snapshot.device.dataScope === 'all' && state.available && !state.locked
  if (handoff && !handing) setHandoff(undefined)
  // Outside the roster too: its rows change while a task is being written.
  const [dispatching, setDispatching] = useState<{ owner: string; scope: string }>()
  if (dispatching && dispatching.scope !== authority) setDispatching(undefined)
  const dispatchDraft = dispatching && workbenchDraftState(shell, dispatching.owner)
  const [review, setReview] = useState<{ id: string; scope: string }>()
  const reviewing = review && review.scope === snapshotAuthority(snapshot) ? cards.byId.get(review.id) : undefined
  const [settings, setSettings] = useState<ProjectSettingPage | undefined>(
    kept ? kept.settings : route.projectSettings === 'governance' ? 'governance' : route.projectSettings ? 'role' : undefined,
  )
  const [history, setHistory] = useState<ProjectPage | undefined>(kept?.history)
  const [agentsOpen, setAgentsOpen] = useState(kept?.agents ?? false)
  const [chosenTab, setTab] = useState<ProjectPanelTab>(kept?.tab ?? 'tasks')
  // A Host with no file tree has no 文件 tab. A device that may not read the files keeps it: the tab says so.
  const hostFiles = shell.catalog?.features?.fileTree === true && shell.catalog.features.filePreview === true
  const tab = chosenTab === 'files' && !hostFiles ? 'tasks' : chosenTab
  const [filter, setFilter] = useState<ProjectFilter>(kept?.filter ?? {})
  const [focus, setFocus] = useState<ProjectFocus | undefined>(
    kept ? kept.focus : route.projectItemId && !routeRecord ? { id: route.projectItemId } : undefined,
  )
  // Visiting a task or file can reveal the panel without overriding a hidden column on the next project.
  const [revealed, setRevealed] = useState(kept ? kept.revealed : !!route.projectItemId && !routeRecord)
  const [compose, setCompose] = useState<{ mode: NewMode; since: ShellState['submission']['acceptedStartMessage'] }>()
  const preference = shell.preferences.projectPanel
  const place = placeRightPanel({ windowWidth, left: panelInset, width: preference.width ?? PROJECT_PANEL_DEFAULT })
  const column = place.kind === 'column'
  const columnWidth = place.kind === 'column' ? place.width : 0
  const [lastPlace, setLastPlace] = useState(place.kind)
  if (lastPlace !== place.kind) {
    setLastPlace(place.kind)
    // Entering a narrower layout must never put a modal on top of a live conversation. A wider one keeps the open task.
    if (!column) setRevealed(false)
  }
  const open = (column && preference.open) || (lastPlace === place.kind && revealed)
  const takeOver = open && phone
  const phoneTasks = takeOver && tab !== 'files'
  const lastVisit = useProjectVisit(shell, id, open && tab === 'tasks' && !focus && !settings && !compose, kept)
  const width = column && open ? place.width : 0
  const maxWidth = rightPanelMax(windowWidth, panelInset)
  const facets = shell.windowRail && state.available && !state.locked
  // Above a narrow work area, give navigation its own row rather than clipping controls next to the title.
  const separateNavigation = facets && windowWidth - panelInset < 960
  const wide = !facets && windowWidth >= 1280 && !shell.sidebarCollapsed && shell.onStage
  const { draftFilesOpen, setDraftFilesOpen, setInlinePanel } = shell
  const body = useRef<HTMLDivElement>(null)
  const title = shell.titleSlot?.closest<HTMLElement>('.titlebar')
  const titleRef = useRef<HTMLElement | null>(null)
  titleRef.current = title ?? null
  const panelDraggingRef = useRef(false)
  const lastCommitFromDrag = useRef(false)
  const paintWidth = useStableCallback((next: number, phase?: ResizePhase) => {
    // The grid and the title row share an edge. Keep the changing measure out of the rest of the shell.
    if (body.current?.hasAttribute('data-dual')) {
      body.current.style.setProperty('--project-panel-width', next + 'px')
      if (wide && title) title.style.setProperty('--project-panel-width', next + 'px')
    }
    if (phase === 'commit') {
      lastCommitFromDrag.current = panelDraggingRef.current
      if (panelDraggingRef.current) {
        void body.current?.offsetWidth
        panelDraggingRef.current = false
        body.current?.removeAttribute('data-resizing')
        title?.removeAttribute('data-resizing')
      }
    }
  })
  const resizePanel = usePanelResize({
    width,
    min: RIGHT_PANEL_MIN,
    max: maxWidth,
    begin() {
      panelDraggingRef.current = true
      lastCommitFromDrag.current = false
      body.current?.setAttribute('data-resizing', '')
      title?.setAttribute('data-resizing', '')
    },
    paint: paintWidth,
    // A shortcut can close the column before the handle commits its last drag.
    save: next => {
      const deferNotify = lastCommitFromDrag.current
      lastCommitFromDrag.current = false
      setPreference('projectPanel', { ...readPreferences().projectPanel, width: next }, { deferNotify })
    },
  })
  const dualOpen = open && column
  const dualPresence = usePresence(dualOpen, Math.round(MOTION.panel * 0.7))
  // Treat initial mount or switching projects as placed immediately so an already-open panel does not replay slide-in.
  const dualState = useRef({ open: dualOpen, id, placed: dualOpen })
  if (dualState.current.id !== id) {
    dualState.current = { open: dualOpen, id, placed: true }
  } else if (dualState.current.open !== dualOpen) {
    dualState.current = { open: dualOpen, id, placed: false }
  }
  const dualPlaced = dualState.current.placed
  const lastDual = useRef(dualOpen)
  const dualTransitionEnd = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    if (lastDual.current === dualOpen) return undefined
    lastDual.current = dualOpen
    dualTransitionEnd.current?.()
    if (!dualPlaced) dualTransitionEnd.current = beginPaneTransition((dualOpen ? MOTION.panel : Math.round(MOTION.panel * 0.7)) + 40)
    return undefined
  }, [dualOpen, dualPlaced])
  useEffect(
    () => () => {
      dualTransitionEnd.current?.()
      if (panelDraggingRef.current) {
        panelDraggingRef.current = false
        titleRef.current?.removeAttribute('data-resizing')
      }
    },
    [],
  )
  useLayoutEffect(() => {
    if (!shell.onStage || !column || !dualPresence.present) return undefined
    const frame = appShell.current
    if (width > 0) {
      setInlinePanel({ width, min: 0, mainMin: CONVERSATION_MIN })
      paintWidth(width)
    } else {
      body.current?.style.setProperty('--project-panel-width', `${columnWidth}px`)
      if (wide && title) title.style.setProperty('--project-panel-width', '0px')
      setInlinePanel(undefined)
    }
    if (wide) {
      frame?.setAttribute('data-project-wide', '')
      frame?.toggleAttribute('data-project-folding', dualPresence.leaving)
      frame?.toggleAttribute('data-project-placed', dualPlaced)
    }
    return () => {
      title?.style.removeProperty('--project-panel-width')
      frame?.removeAttribute('data-project-wide')
      frame?.removeAttribute('data-project-folding')
      frame?.removeAttribute('data-project-placed')
      setInlinePanel(undefined)
    }
  }, [
    appShell,
    title,
    shell.onStage,
    setInlinePanel,
    column,
    dualPresence.present,
    dualPresence.leaving,
    dualPlaced,
    columnWidth,
    width,
    wide,
    paintWidth,
  ])
  const panel = useRef<HTMLElement>(null)
  const [taskList] = useState<TaskListView>(() => kept?.list ?? { groups: new Map() })
  const shownList = () => panel.current?.querySelector<HTMLElement>(focus ? '.pj-detail > .pj-list' : ':scope > .pj-list')
  const keepPlace = useStableCallback(() => {
    // The review closes as it opens a session, on the task it was about.
    const task = reviewing && !open ? { id: reviewing.id } : undefined
    projectPlaces.left.set(route, {
      authority,
      tab: task ? 'tasks' : tab,
      filter: task ? {} : filter,
      focus: task ?? focus,
      revealed: revealed || !!task,
      settings,
      history,
      agents: agentsOpen,
      lastVisit,
      ledger: ledger.kept,
      top: shownList()?.scrollTop ?? 0,
      list: {
        ...taskList,
        groups: new Map(taskList.groups),
        excerpt: panel.current?.querySelector<HTMLElement>('.pj-detail .pj-excerpt')?.offsetHeight,
      },
    })
  })
  const arrived = useRef(false)
  // Before the first paint, so the page is drawn where it was left. This cleanup runs while the page still stands.
  useLayoutEffect(() => {
    const list = shownList()
    if (kept && !arrived.current && list) {
      list.scrollTop = kept.top
      if (document.activeElement === document.body) list.focus({ preventScroll: true })
    }
    arrived.current = true
    projectPlaces.returning = undefined
    taskList.excerpt = undefined
    return keepPlace
  }, [])
  const show = useStableCallback((next: ProjectPanelTab, where?: ProjectFocus) => {
    setRevealed(true)
    setTab(next)
    setFilter({})
    setFocus(where)
  })
  const go = useStableCallback((where?: ProjectFocus) => show('tasks', where))
  const close = useStableCallback(() => {
    setRevealed(false)
    setFilter({})
    setFocus(undefined)
  })
  const [lastRoute, setLastRoute] = useState(route)
  if (lastRoute !== route) {
    setLastRoute(route)
    selectRecord(routeRecord)
    if (route.projectItemId && !routeRecord) {
      setRevealed(true)
      setTab('tasks')
      setFilter({})
      setFocus({ id: route.projectItemId })
    }
    if (route.projectSettings) setSettings(route.projectSettings === 'governance' ? 'governance' : 'role')
  }
  useEffect(() => {
    if (draftFilesOpen) {
      show('files')
      setDraftFilesOpen(false)
    }
  }, [draftFilesOpen, setDraftFilesOpen, show])
  useBackLayer(phone && open && shell.onStage, close)
  useBackLayer(phoneTasks && tab !== 'tasks' && shell.onStage, () => go())
  useBackLayer(phone && open && !!focus && shell.onStage, () => setFocus(undefined))
  useBackLayer(phone && !!history && shell.onStage, () => setHistory(undefined))
  const stages = useMemo(
    () => projectStages(cards.groups, ledger.value?.proposals, hostNow(shell.api)),
    [cards.groups, ledger.value, shell.api],
  )
  const agentsHere = useMemo(
    () => projectAgents(snapshot, id, { lead: lead?.agentId, cards, stages }),
    [snapshot, id, lead?.agentId, cards, stages],
  )
  // A coordinator the list does not hold is still one: the head names it, and nothing here may say there is nobody.
  const showAgents =
    state.available
    && !state.locked
    && !history
    && readsAgents(snapshot)
    && !!snapshot.catalog?.features?.customAgents
    && !(lead && agentsHere?.length === 0)
  const count = stages.counts.attention
  const taskTotal = Object.values(stages.counts).reduce((total, n) => total + n, 0)
  const routines = snapshot.automations?.filter(a => a.projectId === id).length ?? 0
  const choiceMatches = shell.choice.workspaceId === id && !shell.creator && !shell.submission.fork
  const blockedDraft = !choiceMatches && shell.hasStartDraft()
  const canPark = blockedDraft && shell.canSwitchDraft() && !workspace.unavailable
  const switchLabel = shell.sessionDrafts.current.parkedProjects().includes(id) ? COPY.resume : COPY.keep
  const draftOrigin =
    blockedDraft && !shell.creator && !shell.submission.fork
      ? shell.catalog?.workspaces.find(p => p.id === shell.choice.workspaceId && p.id !== 'default')
      : undefined
  const input = useRef<HTMLTextAreaElement>(null)
  const panelButton = useRef<HTMLButtonElement>(null)
  const selectedTab = useRef<HTMLButtonElement>(null)
  const focusAfterPanel = useRef<'tab' | 'button' | 'input' | undefined>(undefined)
  const togglePanel = () => {
    focusAfterPanel.current = open ? 'button' : 'tab'
    setRevealed(!column && !open)
    if (column) setPreference('projectPanel', { ...preference, open: !open })
  }
  const focusInput = useStableCallback(() => {
    if (lead) input.current?.focus()
    else if (!history && choiceMatches) shell.homeComposerRef.current?.focus()
  })
  const reachLead = useStableCallback(() => {
    const covered = open && !column
    if (!covered && !history) return focusInput()
    // The input is behind the panel, or an earlier period has its place.
    focusAfterPanel.current = 'input'
    setHistory(undefined)
    if (covered) close()
  })
  const canReachLead = state.available && !state.locked && !lead?.unavailable && access.scopes.has('run')
  // Hand off focus in the panel commit. A later animation frame can steal it back from the next shortcut.
  useLayoutEffect(() => {
    const target = focusAfterPanel.current
    if (!target || target === 'input') return
    focusAfterPanel.current = undefined
    const next = target === 'button' ? panelButton : selectedTab
    next.current?.focus({ preventScroll: true })
  })
  // A sheet hands focus back to its opener as it unmounts, after layout effects. The input takes it from there.
  useEffect(() => {
    if (focusAfterPanel.current !== 'input') return
    focusAfterPanel.current = undefined
    focusInput()
  })
  useImperativeHandle(shell.projectKeys, () => action => {
    if (action === 'compose') {
      if (open && !column) {
        focusAfterPanel.current = 'input'
        close()
      } else {
        focusAfterPanel.current = undefined
        focusInput()
      }
      return true
    }
    if (action === 'close-file') {
      const file = shell.draftFileTabs.active
      if (!open || tab !== 'files' || !file) return false
      shell.draftFileTabs.close(file.id)
      return true
    }
    if (action === 'file-search') {
      if (!shell.canBrowseDraftFiles || !shell.catalog?.features?.fileSearch) return false
      shell.searchFiles()
      return true
    }
    if (action === 'files' && !shell.canBrowseDraftFiles) return false
    if (action === 'side-panel' || (open && action === 'changes' && tab === 'changes')) {
      togglePanel()
      return true
    }
    if (open && action === tab && !focus) selectedTab.current?.focus({ preventScroll: true })
    else focusAfterPanel.current = 'tab'
    if (action === 'files') shell.draftFileTabs.select(undefined)
    show(action)
    return true
  })
  const newTask = (mode: NewMode) => {
    if (blockedDraft) {
      shell.setToast({ text: COPY.draft, tone: 'error' })
      return
    }
    if (!choiceMatches) shell.submission.updateChoice({ workspaceId: id })
    setCompose({ mode, since: shell.submission.acceptedStartMessage })
  }
  const roomCount = row?.rooms.length ?? 0
  const roomNeedsDecision = Boolean(row?.rooms.some(room => room.decision))
  const roomTrigger = (props: MenuTriggerProps) =>
    facets ? (
      <button
        type="button"
        {...props}
        aria-label={COPY.room + (roomCount ? ' · ' + formatNumber(roomCount) : '')}
        aria-description={roomNeedsDecision ? COPY.roomDecisionWait : undefined}>
        {COPY.roomFacet}
        {roomNeedsDecision && <i className="space-dot" aria-hidden="true" />}
      </button>
    ) : (
      <IconButton
        {...props}
        size="sm"
        label={COPY.room + (roomCount ? ' · ' + formatNumber(roomCount) : '')}
        aria-description={roomNeedsDecision ? COPY.roomDecisionWait : undefined}
        icon={MessagesSquare}
      />
    )
  const viewTrigger = (props: MenuTriggerProps) => (
    <button {...props} type="button" className="pj-task-view" aria-label={COPY.views}>
      {tab === 'tasks' ? COPY.view : COPY[tab]}
      <ChevronDown size={14} />
    </button>
  )
  const taskPage = open && tab === 'tasks' && (!column || revealed || focus || filter.group)
  const stageItem = tree?.stageItem
  // The page may name a task by the member it shows; the list knows it by the task.
  const openCard = taskPage && !settings && !focus?.proposal && focus ? cards.byId.get(focus.id) : undefined
  const openItem = openCard?.kind === 'item' ? openCard.item.id : undefined
  useLayoutEffect(() => {
    stageItem?.set(openItem)
    return () => stageItem?.set(undefined)
  }, [stageItem, openItem])
  const activeFacet =
    settings ?? (reviewing ? 'delivery' : !record && taskPage ? (filter.group === 'deliver' ? 'delivery' : 'tasks') : 'overview')
  const navigation = (
    <nav aria-label={COPY.facets} className={facets ? 'pj-facets' : 'pj-room-entry'}>
      {facets && (
        <button
          type="button"
          aria-pressed={activeFacet === 'overview'}
          onClick={() => {
            setHistory(undefined)
            if (ledger.visible && ledger.online) selectRecord('all')
            else focusInput()
          }}>
          {COPY.homeFacet}
        </button>
      )}
      {!phoneTasks && Boolean(roomCount || tree?.createRoom) && (
        <Menu
          label={COPY.room}
          align="end"
          trigger={roomTrigger}
          sections={[
            {
              id: 'project-rooms',
              items: [
                ...(row?.rooms ?? []).map(room => ({
                  id: room.id,
                  label: room.title,
                  icon: MessagesSquare,
                  onSelect: () => shell.openAgentRoom(room.id),
                })),
                ...(tree?.createRoom ? [{ id: 'new', label: COPY.createRoom, icon: Plus, onSelect: () => tree.createRoom?.(id) }] : []),
              ],
            },
          ]}
        />
      )}

      {facets && (
        <>
          <button
            type="button"
            aria-pressed={activeFacet === 'tasks'}
            onClick={() => {
              go()
              focusAfterPanel.current = 'tab'
            }}>
            {COPY.tasks}
            {taskTotal > 0 && <small>{formatNumber(taskTotal)}</small>}
          </button>
          <MoreFacets
            active={activeFacet}
            facets={[
              {
                id: 'delivery',
                label: COPY.proofFacet,
                count: stages.counts.deliver,
                onSelect: () => {
                  const ready = cards.groups.deliver
                  const only = ready.length === 1 ? ready[0] : undefined
                  if (only?.kind === 'item' && shell.access.scopes.has('run')) setReview({ id: only.id, scope: authority })
                  else {
                    go(only ? { id: only.id } : undefined)
                    setFilter({ group: 'deliver' })
                  }
                },
              },
              ...(shell.catalog?.features?.projectGovernance
                ? [
                    {
                      id: 'governance',
                      label: COPY.govFacet,
                      wait: row?.coordinator?.governancePending ? COPY.govWait : undefined,
                      onSelect: () => setSettings('governance'),
                    },
                  ]
                : []),
              { id: 'context', label: COPY.rulesFacet, onSelect: () => setSettings('context') },
            ]}
          />
        </>
      )}
    </nav>
  )
  const header = (
    <div className="pj-head">
      {phone && <IconButton size="lg" label={SHELL_COPY.backToSessions} icon={ChevronLeft} onClick={onBack} />}
      <span className="pj-name">
        <ProjectIcon size={16} project={workspace} />
        <h1 title={name}>
          <VisibleText text={name} />
        </h1>
      </span>
      {!phone && shell.renderProjectSummary(workspace)}
      {!phoneTasks
        && state.available
        && !state.locked
        && (lead ? (
          <button
            type="button"
            className="pj-assignee"
            aria-label={COPY.roleTitle}
            disabled={!state.detail}
            onClick={() => setSettings('role')}>
            <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={18} still />
            <span>
              <VisibleText text={lead.name} />
            </span>
            <ChevronDown size={13} />
          </button>
        ) : (
          // The line that says nobody is here yet carries the same action.
          state.canManage
          && !(showAgents && agentsHere?.length === 0) && (
            <Button className="pj-assign" variant="ghost" size="sm" icon={Plus} onClick={() => setSettings('role')}>
              {COPY.role}
            </Button>
          )
        ))}
      {!separateNavigation && navigation}
      {/* Last before the tools and first to give way, so a page of another computer stands where one of this Mac does. */}
      {shell.layer && (
        <span className="pj-host">
          <Icon icon={LaptopGlyph} size={14} />
          <span>
            <VisibleText text={shell.computer} />
          </span>
        </span>
      )}
      <div className="pj-head-tools">
        {!phone && <QuickChatButton compact={windowWidth < 1400} />}
        {phoneTasks && !focus && (
          <>
            {tab === 'tasks' && shell.canStart && <IconButton label={COPY.new} icon={Plus} onClick={() => newTask({ kind: 'new' })} />}
            <Menu
              label={COPY.views}
              selection
              trigger={viewTrigger}
              sections={() => [
                {
                  id: 'project-views',
                  items: (['tasks', 'changes', 'routines'] as const).map(value => ({
                    id: value,
                    label: COPY[value],
                    checked: tab === value,
                    onSelect: () => show(value),
                  })),
                },
              ]}
            />
          </>
        )}
        {!phoneTasks && lead && shell.canStart && (
          <IconButton
            label={canPark ? switchLabel : blockedDraft ? COPY.returnDraft : COPY.newCode}
            icon={blockedDraft ? FilePenLine : Plus}
            onClick={() => (canPark ? shell.openProjectDraft(id) : blockedDraft ? shell.showHome() : shell.startIn?.(id))}
          />
        )}
        {!phone && (shell.canTerminal || shell.toggleSshTools) && (
          <IconButton
            label={COPY.terminal}
            icon={Terminal}
            aria-pressed={shell.canTerminal ? shell.terminalOpen || shell.anySshDockOpen : shell.sshDockOpen}
            onClick={shell.canTerminal ? shell.toggleTerminal : shell.toggleSshTools}
          />
        )}
        {!phone && (
          <IconButton
            ref={panelButton}
            label={open ? COPY.hidden : COPY.show}
            icon={PanelRight}
            shortcut={shortcutKeys('side-panel', currentShell() !== null) ?? undefined}
            pressed={open}
            onClick={togglePanel}
          />
        )}
      </div>
    </div>
  )
  const toggle = (to: ProjectPanelTab | 'primary', label: string, badge?: number) => {
    const selected = to === 'primary' ? !open : open && (tab === to || (phone && to === 'tasks' && tab !== 'files'))
    return (
      <button
        type="button"
        key={to}
        ref={!phone && selected ? selectedTab : undefined}
        aria-label={label}
        aria-description={to === 'tasks' ? COPY.taskCounts(taskTotal, count) : undefined}
        aria-pressed={selected}
        onClick={() => (to === 'primary' ? close() : show(to))}>
        {label}
        {!!badge && <span data-wait={to === 'tasks' && count ? '' : undefined}>{badge}</span>}
      </button>
    )
  }
  const panelContent = (
    <section ref={panel} className="pj-panel" data-project-drop={tab === 'tasks' ? '' : undefined} aria-label={COPY.panel}>
      {!phone && (
        <div className="pj-panel-head">
          <div className="pj-tabs" role="group" aria-label={COPY.tasksTitle}>
            {toggle('tasks', COPY.tasks, count)}
            {toggle('changes', COPY.changes)}
            {hostFiles && toggle('files', COPY.files)}
            {toggle('routines', COPY.routines, routines)}
          </div>
          {tab === 'tasks' && shell.canStart && !focus && (
            <IconButton size="sm" label={COPY.new} icon={Plus} onClick={() => newTask({ kind: 'new' })} />
          )}
          <IconButton size="sm" label={COPY.panelClose} icon={X} onClick={column ? togglePanel : close} />
        </div>
      )}
      {tab === 'tasks' || tab === 'changes' ? (
        <ProjectTasks
          stages={stages}
          ledger={ledger}
          openProposal={selectRecord}
          shell={shell}
          cards={cards}
          filter={filter}
          setFilter={setFilter}
          lastVisit={lastVisit}
          changes={tab === 'changes'}
          lead={lead?.agentId}
          reachLead={canReachLead ? reachLead : undefined}
          focus={focus}
          select={setFocus}
          review={item => setReview({ id: item, scope: snapshotAuthority(snapshot) })}
          compose={newTask}
          view={taskList}
        />
      ) : tab === 'routines' ? (
        <ProjectRoutines shell={shell} id={id} manage={target => manage({ target, project: id, scope: authority })} />
      ) : shell.canBrowseDraftFiles ? (
        <div className="pj-files">
          {shell.directProjectInput && snapshot.device.dataScope === 'files' && shell.draftFileTabs.active && (
            <p role="note" className="pj-quote-notice">
              {COPY.quotePolicy}
            </p>
          )}
          <DraftFilePanel shell={shell} inline project />
        </div>
      ) : (
        <div className="pj-empty">
          <FolderGit2 size={24} />
          {COPY.locked}
        </div>
      )}
    </section>
  )
  const roleKey = [id, state.milestone, lead?.agentId].join(':')
  return (
    <>
      {phone ? header : shell.titleSlot ? createPortal(header, shell.titleSlot) : null}
      {separateNavigation && navigation}
      {phone && (
        <div className="pj-phone-tools">
          <div className="pj-tabs pj-phone-tabs" role="group" aria-label={escapeHiddenCharacters(name)}>
            {toggle('primary', lead ? COPY.lead : COPY.start)}
            {toggle('tasks', COPY.tasks, taskTotal)}
            {hostFiles && toggle('files', COPY.files)}
          </div>
          <QuickChatButton compact />
        </div>
      )}
      <div
        ref={body}
        className="pj-body"
        data-column={column ? '' : undefined}
        data-dual={dualOpen ? '' : undefined}
        data-placed={dualPlaced ? '' : undefined}
        data-folding={dualPresence.leaving ? '' : undefined}>
        <section
          className="pj-main"
          data-project-drop={lead && (!open || !column) ? '' : undefined}
          hidden={takeOver}
          aria-label={escapeHiddenCharacters(name)}>
          {state.available && !state.locked && state.detail && (
            <ProjectBrief
              detail={state.detail}
              counts={stages.counts}
              settings={setSettings}
              handoff={snapshot.device.dataScope === 'all' && taskTotal > 0 && !history ? () => setHandoff(authority) : undefined}
              show={stage => {
                const items = cards.groups[stage]
                if (stages.counts[stage] === 1 && !items.length) selectRecord('proposal:' + stages.accepted[stage][0].id)
                else if (stages.counts[stage] === 1) go({ id: items[0].id, ...(items[0].kind === 'proposal' ? { proposal: true } : {}) })
                else {
                  go()
                  setFilter({ group: stage })
                }
              }}
            />
          )}
          {showAgents && (
            <ProjectAgents
              shell={shell}
              id={id}
              rows={agentsHere}
              open={agentsOpen}
              onOpenChange={setAgentsOpen}
              assign={!lead && state.canManage ? () => setSettings('role') : undefined}
              reachLead={canReachLead ? reachLead : undefined}
              dispatch={owner => setDispatching({ owner, scope: authority })}
            />
          )}
          {state.detail && !history && (
            <ProjectLog
              shell={shell}
              control={state}
              cards={cards}
              ledger={ledger}
              settings={setSettings}
              show={id => go({ id })}
              review={id => setReview({ id, scope: authority })}
              selected={record}
              select={selectRecord}
            />
          )}
          {workspace.unavailable && <p className="pj-notice">{workspace.unavailable}</p>}
          {lead || history ? (
            <ProjectConversation
              key={roleKey}
              decision={!history ? ledger.value?.decisions.findLast(d => d.milestone === state.milestone) : undefined}
              showDecision={selectRecord}
              input={input}
              shell={shell}
              control={state}
              visible={
                !shell.drawer.open
                && !takeOver
                && !settings
                && !record
                && !handing
                && !dispatching
                && !editingRoutine
                && !compose
                && !(open && place.kind === 'sheet')
              }
              cards={cards}
              focus={go}
              settings={setSettings}
              history={history}
              browse={setHistory}
            />
          ) : (
            <div className="pj-direct code-home">
              <ProjectError control={state} />
              {blockedDraft ? (
                <div className="pj-empty">
                  <FilePenLine aria-hidden="true" size={26} />
                  <h3>{COPY.held}</h3>
                  {draftOrigin && (
                    <p aria-label={COPY.heldAt}>
                      <VisibleText text={shell.computer || COPY.local} /> · <VisibleText text={projectName(draftOrigin)} />
                    </p>
                  )}
                  <p>{canPark ? COPY.keepHelp : COPY.heldHelp}</p>
                  {canPark && <Button onClick={() => shell.openProjectDraft(id)}>{switchLabel}</Button>}
                  <Button variant="outline" onClick={shell.showHome}>
                    {COPY.returnDraft}
                  </Button>
                </div>
              ) : !access.scopes.has('run') ? (
                <div className="pj-empty">{COPY.readonly}</div>
              ) : choiceMatches && !compose ? (
                children
              ) : (
                <div className="pj-empty">
                  <Button variant="outline" onClick={() => shell.startIn?.(id)}>
                    {COPY.continue}
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>
        {open && column && (
          <ResizeHandle
            className="pj-resize"
            label={COPY.panelWidth}
            {...resizePanel}
            onReset={() => setPreference('projectPanel', { open: preference.open })}
          />
        )}
        {open && place.kind === 'sheet' ? (
          <Modal label={COPY.panel} variant="page" className="pj-sheet" onClose={close}>
            {panelContent}
          </Modal>
        ) : column ? (
          dualPresence.present && (
            <div className="pj-panel-track" data-leaving={dualPresence.leaving ? '' : undefined} inert={dualPresence.leaving || undefined}>
              {panelContent}
            </div>
          )
        ) : (
          open && panelContent
        )}
      </div>
      {editingRoutine && <ProjectRoutineManager shell={shell} projectId={id} target={routine.target} close={closeRoutine} />}
      {handing && <ProjectHandoff shell={shell} cards={cards} id={id} name={name} close={() => setHandoff(undefined)} />}
      {dispatching && (
        <AgentDispatch
          key={dispatching.owner}
          shell={shell}
          owner={dispatching.owner}
          away
          blocked={!dispatchDraft?.available || dispatchDraft.busy}
          initialProjectId={id}
          onClose={() => setDispatching(undefined)}
        />
      )}
      {reviewing?.kind === 'item' && (
        <TaskReview
          shell={shell}
          item={reviewing.item}
          tasks={reviewing.sessions}
          inspect={sessionId => {
            setReview(undefined)
            go({ id: sessionId, surface: 'diff' })
          }}
          close={() => {
            setReview(undefined)
            if (!open) go({ id: reviewing.id })
          }}
        />
      )}
      {settings && state.available && !state.locked && (
        <ProjectSettings
          key={roleKey}
          shell={shell}
          control={state}
          initial={settings}
          onPage={setSettings}
          close={() => setSettings(undefined)}
          history={value => {
            setSettings(undefined)
            const source = state.detail?.history.find(item => item.milestone === value)
            if (source) setHistory({ milestone: value, sessionId: source.sessionId })
            if (phone) close()
          }}
        />
      )}
      {compose && (
        <WorkBoardNew
          shell={shell}
          open
          mode={compose.mode}
          since={compose.since}
          onClose={() => setCompose(undefined)}
          onStarted={sessionId => go({ id: sessionId })}
          onKept={itemId => go({ id: itemId })}
        />
      )}
    </>
  )
}
