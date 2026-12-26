import { closedFileName } from '../preview/useFileTabs.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { useCallback, useMemo } from 'react'
import { needsOwnWindow, readsProjectFiles } from '@latch-code/protocol'
import {
  ChartNoAxesColumn,
  ClipboardCopy,
  FileSearch,
  History,
  FolderTree,
  ArrowRightToLine,
  SunMoon,
  Eraser,
  GitFork,
  MessageCircle,
  MessagesSquare,
  ScanSearch,
  Shield,
  SquareKanban,
} from 'lucide-react'
import {
  Icon,
  type IconComponent,
  CodeGlyph,
  DownloadGlyph,
  DiffGlyph,
  FileGlyph,
  GlobeGlyph,
  PanelLeftGlyph,
  PanelRightGlyph,
  SearchGlyph,
  TerminalGlyph,
  SettingsGlyph,
  NewSessionGlyph,
  HarnessGlyph,
  LaptopGlyph,
  ModelGlyph,
  ReasonGlyph,
} from '@latch-code/ui'
import { HARNESS_MARKS, presetOf } from '../brands.ts'
import { harnessName } from '../composerChoice.ts'
import { HarnessTile } from '../components/BrandTile.tsx'
import { SessionRowGlyph, SessionStatus, statusLabel } from '../components/SessionStatus.tsx'
import { relativeTime } from '../format.ts'
import { currentShell, shellComputers } from '../core/shell.ts'
import { BACKDROP_CHOICES, DENSITY_CHOICES, MOTION_CHOICES, backdropLevel, setPreference } from '../preferences.ts'
import { movedFrom, projectOf, rowStatus, sessionBranch } from '../sessions.ts'
import { sectionLabel, settingsSections } from '../settings/sections.ts'
import { paletteSettingsSections, settingsKeywords } from '../settings/search.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { composerActions } from '../shell/composerActions.ts'
import { shortcutKeys, type ShortcutId } from '../workbenchShortcuts.ts'
import { AgentAvatar, AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { ownerName, topicOwner } from '../agents/chat.ts'
import { findAgent, listedAgents } from '../agents/model.ts'
import { openUsage } from '../usage/surface.ts'
import { CommandPalette } from './CommandPalette.tsx'
import { recentSessions, type PaletteEntry } from './model.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    archived: '已归档',
    untitled: '未命名会话',
    nextAttention: '下一个等你处理的请求',
    agents: '我的 Agent',
    addComputer: '添加电脑',
    startProject: '在项目中新建会话',
    room: '聊天室',
    offline: '离线 · 管理连接',
    browser: '浏览器',
    terminal: '终端',
    sshTools: 'SSH 终端与端口',
    sidebar: '收起或展开侧栏',
    addHarness: '添加 Harness',
    harnessKeywords: '新建 Harness',
    settings: '设置',
    usage: '额度与用量',
    usageKeywords: '额度 用量 tokens 花费 预算 限额',
    find: '在当前会话中查找',
    sidePanel: '展开或收起侧边面板',
    copy: '复制当前会话为 Markdown',
    export: '导出当前会话为 Markdown',
    browseFiles: '浏览项目文件',
    searchFiles: '搜索项目文件',
    searchComputers: '搜索其他电脑',
    reopen: (name: string) => `重新打开：${name}`,
    switchFile: (name: string) => `切换文件：${name}`,
    toChat: '切换到对话',
    toBoard: '切换到看板',
    theme: (label: string) => `外观：${label}`,
    system: '跟随系统',
    light: '浅色',
    dark: '深色',
    current: '当前',
    backdrop: (label: string) => `背景效果：${label}`,
    backdropKeywords: '外观 粒子',
    motion: (label: string) => `动效：${label}`,
    motionKeywords: '外观 动画',
    density: (label: string) => `密度：${label}`,
    appearanceKeywords: '外观',
  },
  {
    archived: 'Archived',
    untitled: 'Untitled session',
    nextAttention: 'Next request that needs you',
    agents: 'My Agents',
    addComputer: 'Add computer',
    startProject: 'New session in project',
    room: 'Chat room',
    offline: 'Offline · Manage connection',
    browser: 'Browser',
    terminal: 'Terminal',
    sshTools: 'SSH terminal and ports',
    sidebar: 'Toggle sidebar',
    addHarness: 'Add Harness',
    harnessKeywords: 'new harness',
    settings: 'Settings',
    usage: 'Limits and usage',
    usageKeywords: 'limits usage tokens cost budget',
    find: 'Find in current session',
    sidePanel: 'Toggle side panel',
    copy: 'Copy current session as Markdown',
    export: 'Export current session as Markdown',
    browseFiles: 'Browse project files',
    searchFiles: 'Search project files',
    searchComputers: 'Search other computers',
    reopen: (name: string) => `Reopen: ${name}`,
    switchFile: (name: string) => `Switch file: ${name}`,
    toChat: 'Switch to chat',
    toBoard: 'Switch to board',
    theme: (label: string) => `Appearance: ${label}`,
    system: 'Follow system',
    light: 'Light',
    dark: 'Dark',
    current: 'Current',
    backdrop: (label: string) => `Backdrop: ${label}`,
    backdropKeywords: 'appearance particles',
    motion: (label: string) => `Motion: ${label}`,
    motionKeywords: 'appearance animation',
    density: (label: string) => `Density: ${label}`,
    appearanceKeywords: 'appearance',
  },
)

const glyph = (icon: IconComponent) => <Icon icon={icon} size={16} />

/** The palette over the shell: what this device can reach now, and only that. */
export function ShellPalette({ shell }: { shell: ShellState }) {
  const locale = useLocale()
  useShortcutBindings()
  const {
    snapshot,
    remoteStageActive,
    catalog,
    access,
    route,
    setRoute,
    phone,
    drawerMode,
    summary,
    selectedId,
    choose,
    canBrowser,
    showSurface,
    toggleSidebar,
    togglePanel,
    openSettings,
    openAgentPage,
    copyTask,
    exportTask,
    canBrowseFiles: canBrowseReadingFiles,
    browseFiles,
    fileTabs: readingFileTabs,
    fileContext: readingFileContext,
    openFile,
    setInfoPage,
    setColumnOpen,
    setFindOpen,
    nextApproval,
    selectSearchHit,
    commandMode,
    closePalette,
    connection,
    stopping,
    unread,
  } = shell
  // The palette is the window's, drawn by the page's own shell: what it lists is this Mac's, and opening one of its
  // sessions brings this Mac's workbench back on stage (`choose`).
  const localSnapshot = snapshot
  const localAccess = access
  const selectLocalSession = choose
  const localCatalog = localSnapshot.catalog
  const now = useMinuteClock()
  const fileContext = route.start ? shell.draftFileContext : readingFileContext
  const fileTabs = route.start ? shell.draftFileTabs : readingFileTabs
  const canBrowseFiles = route.start ? shell.canBrowseDraftFiles : canBrowseReadingFiles
  const desktop = currentShell() !== null
  const keys = (id: ShortcutId) => {
    const value = shortcutKeys(id, desktop)
    return value ? { shortcut: value } : {}
  }
  /** A command for the open session, whose columns a page entry or 看板 hides: it goes back to them to show its result. */
  const inSession = (run: () => void) => () => {
    shell.returnToLocalStage()
    shell.showChat()
    setRoute({ entry: 'sessions' })
    run()
  }

  const allowed = settingsSections(localSnapshot, localAccess, shell.remoteControl !== null, shell.sshPlugins)
  const canSearchFiles =
    catalog?.features?.fileSearch === true && catalog.features.filePreview === true && readsProjectFiles(snapshot.device.dataScope)
  const canDefineAgents = allowed.includes('engines')

  const folders = route.start ? catalog?.workspaces.find(item => item.id === shell.choice.workspaceId)?.folders : summary?.folders
  const fileRootName = useCallback(
    (root: string) =>
      folders
        ?.find(folder => folder.id === root)
        ?.path.split('/')
        .findLast(Boolean) ?? root,
    [folders],
  )

  const allAgents = useMemo(() => listedAgents(localSnapshot), [localSnapshot.customAgents, localSnapshot.generalAgent])
  const spaces = shell.entries.includes('agents')
  const { desktopComputers, navigateComputer, switchToComputer, openSettings: showSettings } = shell
  const onlineRemoteAgentTargets = useMemo(() => {
    const set = new Set<string>()
    if (!desktopComputers || currentShell()?.remote) return set
    for (const computer of desktopComputers.computers) {
      if (computer.local || computer.state !== 'online') continue
      for (const agent of computer.agents ?? []) set.add(`${computer.hostId}:${agent.id}`)
    }
    return set
  }, [desktopComputers])
  const myAgents: PaletteEntry[] = (allAgents ?? [])
    .filter(agent => {
      if (!agent.workComputer) return true
      const key = `${agent.workComputer.hostId}:${agent.workComputer.agentId}`
      if (!onlineRemoteAgentTargets.has(key)) return true
      return localSnapshot.agentChats?.[agent.id]?.state === 'ready'
    })
    .map(agent => {
      const workTarget = agent.workComputer
      const boundComputer = workTarget ? desktopComputers?.computers.find(c => !c.local && c.hostId === workTarget.hostId) : undefined
      const canDirectRemote = Boolean(
        workTarget
        && boundComputer
        && boundComputer.state === 'online'
        && !needsOwnWindow(boundComputer)
        && localSnapshot.agentChats?.[agent.id]?.state !== 'ready',
      )
      return {
        id: `my-agent:${agent.id}`,
        label: agent.name,
        ...(boundComputer ? { sub: `${boundComputer.name} · ${COPY.agents}` } : agent.description ? { sub: agent.description } : {}),
        icon: <AgentAvatar avatar={agent.avatar} size={16} />,
        run: () => {
          if (canDirectRemote && workTarget) {
            navigateComputer(workTarget.hostId, { kind: 'agent', agentId: workTarget.agentId })
            return
          }
          shell.returnToLocalStage()
          shell.openMyAgent({ id: agent.id })
        },
      }
    })
  // This computer's chat rooms sit beside its Agents, so a room is found by its title like any other chat.
  const myRooms: PaletteEntry[] = spaces
    ? (localSnapshot.agentRooms ?? [])
        .filter(room => !room.archived)
        .map(room => ({
          id: `my-room:${room.id}`,
          label: room.title,
          sub: COPY.room,
          icon: glyph(MessagesSquare),
          run: () => shell.openAgentRoom(room.id),
        }))
    : []
  // These are already authorized, projected rows. Typing here never sends a query to other computers.
  const remote = useMemo(() => {
    const rows: PaletteEntry[] = []
    if (!desktopComputers || currentShell()?.remote) return rows
    for (const computer of desktopComputers.computers) {
      if (computer.local) continue
      const { name, hostId } = computer
      const live = computer.state === 'online'
      const open = () => (live ? switchToComputer(hostId) : showSettings('computers', { manageComputer: hostId }))
      rows.push({
        id: `remote:${hostId}`,
        label: name,
        icon: glyph(LaptopGlyph),
        sub: live ? (computer.sshTarget && !computer.origin ? 'SSH' : 'HTTPS') : COPY.offline,
        run: open,
      })
      if (!live) continue
      for (const agent of computer.agents ?? [])
        rows.push({
          id: `agent:${hostId}:${agent.id}`,
          label: agent.name,
          sub: `${name} · ${COPY.agents}`,
          keywords: name,
          icon: <AgentAvatar avatar={agent.avatar ?? 'unknown'} size={16} />,
          run: () => navigateComputer(hostId, { kind: 'agent', agentId: agent.id }),
        })
      for (const room of computer.rooms ?? [])
        rows.push({
          id: `room:${hostId}:${room.id}`,
          label: room.title,
          sub: `${name} · ${COPY.room}`,
          keywords: name,
          icon: glyph(MessagesSquare),
          run: () => navigateComputer(hostId, { kind: 'room', roomId: room.id }),
        })
      if (computer.canRun)
        for (const project of computer.projects ?? [])
          rows.push({
            id: `project:${hostId}:${project.id}`,
            label: project.name,
            sub: `${name} · ${COPY.startProject}`,
            keywords: name,
            icon: glyph(FolderTree),
            run: () => navigateComputer(hostId, { kind: 'new-session', workspaceId: project.id }),
          })
      for (const session of computer.sessions ?? []) {
        const sub = [name, session.project?.name].filter(Boolean).join(' · ')
        rows.push({
          id: `session:${hostId}:${session.taskId}`,
          label: session.title || COPY.untitled,
          sub,
          keywords: sub,
          icon: glyph(MessageCircle),
          run: () => navigateComputer(hostId, { kind: 'session', taskId: session.taskId }),
        })
      }
    }
    return rows
  }, [desktopComputers, navigateComputer, switchToComputer, showSettings])
  const frozen = connection === 'reconnecting' || connection === 'offline'
  const sessionEntry = useMemo(() => {
    const workspaces = localCatalog?.workspaces ?? []
    const at = new Date(now)
    return (task: (typeof localSnapshot.tasks)[number]): PaletteEntry => {
      const project = projectOf(task, workspaces)
      const harness = localCatalog?.harnesses.find(item => item.id === task.harnessId)
      // Where it lives: Code, or the Agent it was delegated to (found by the Agent's name as well).
      const ownerId = topicOwner(task)
      const owner = ownerId ? findAgent(localSnapshot, ownerId) : undefined
      const agent = ownerId ? ownerName(allAgents, ownerId) : undefined
      const sub = [project?.name, agent, task.archived ? COPY.archived : ''].filter(Boolean).join(' · ')
      const branch = sessionBranch(task)
      const keywords = [project?.name, agent, branch].filter(Boolean).join(' ')
      // As its sidebar row: the state on the icon's corner, and the state's words or how long ago it changed at the end.
      const status = rowStatus(task, { unread: task.id !== selectedId && unread(task), stopping: stopping.has(task.id), frozen })
      const time = relativeTime(task.updatedAt, at)
      const mark = harness?.capabilities.display.mark ?? presetOf(task.harnessId, HARNESS_MARKS)
      return {
        id: `session:${task.id}`,
        codeSession: spaces && !ownerId,
        label: task.title || COPY.untitled,
        ...(sub ? { sub } : {}),
        ...(branch ? { branch } : {}),
        ...(keywords ? { keywords } : {}),
        icon: ownerId ? <AgentAvatar avatar={owner?.avatar ?? 'unknown'} size={16} /> : <SessionRowGlyph status={status} mark={mark} />,
        trail: (
          <SessionStatus
            status={status}
            live={task.live}
            person={ownerId !== undefined}
            inWaitingShelf={false}
            time={time}
            dateTime={task.updatedAt}
          />
        ),
        description: [statusLabel(status, task.live), time].filter(Boolean).join(' · '),
        run: () => {
          selectLocalSession(task.id)
        },
      }
    }
  }, [
    localCatalog?.workspaces,
    localCatalog?.harnesses,
    allAgents,
    localSnapshot,
    selectLocalSession,
    spaces,
    locale,
    selectedId,
    unread,
    stopping,
    frozen,
    now,
  ])
  // A session its conversation left for another Harness is found as the one it went on in; hidden review and room backing sessions stay out.
  const listed = useMemo(() => {
    const left = movedFrom(localSnapshot.tasks)
    return localSnapshot.tasks.filter(task => !left.has(task.id) && !task.reviewOf && !task.roomOf)
  }, [localSnapshot.tasks])
  const hiddenBackingIds = useMemo(() => {
    const localRoomIds = new Set((localSnapshot.agentRooms ?? []).filter(r => !r.archived).map(r => r.id))
    return new Set(
      localSnapshot.tasks
        .filter(task => task.reviewOf !== undefined || (task.roomOf !== undefined && !localRoomIds.has(task.roomOf.roomId)))
        .map(task => task.id),
    )
  }, [localSnapshot.tasks, localSnapshot.agentRooms])
  const hasVisibleApprovals = useMemo(
    () => localSnapshot.approvals.some(approval => !hiddenBackingIds.has(approval.sessionId)),
    [localSnapshot.approvals, hiddenBackingIds],
  )
  // The session already in front of you is not a way anywhere; one under 看板, a page or the start screen still is.
  const open = !remoteStageActive && route.entry === 'sessions' && !route.start && !shell.board ? selectedId : null
  const recent = useMemo(() => recentSessions(listed, 4, open).map(sessionEntry), [listed, sessionEntry, open])
  const sessions = useMemo(
    () => listed.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(sessionEntry),
    [listed, sessionEntry],
  )

  const agents: PaletteEntry[] = allowed.includes('engines')
    ? (localCatalog?.harnesses ?? [])
        .filter(harness => harness.editable || harness.offer)
        .map(harness => ({
          id: `agent:${harness.id}`,
          label: harnessName(harness),
          icon: <HarnessTile harness={harness} size={16} />,
          run: () => {
            openAgentPage({ kind: 'agent', id: harness.id })
          },
        }))
    : []

  const settings: PaletteEntry[] = paletteSettingsSections(allowed, phone).map(section => ({
    id: `settings:${section}`,
    label: sectionLabel(section),
    keywords: settingsKeywords(section),
    icon: glyph(SettingsGlyph),
    run: () => {
      openSettings(section)
    },
  }))

  const commands: PaletteEntry[] = [
    ...(remote.length
      ? [
          {
            id: 'computer:search',
            label: COPY.searchComputers,
            icon: glyph(LaptopGlyph),
            level: 'computers' as const,
            root: true,
            run: () => {},
          },
        ]
      : []),
    ...(shellComputers()?.add && allowed.includes('computers')
      ? [
          {
            id: 'computer:add',
            label: COPY.addComputer,
            keywords: 'ssh linux',
            icon: glyph(LaptopGlyph),
            run: () => showSettings('computers', { addComputer: true }),
          },
        ]
      : []),
    ...(hasVisibleApprovals
      ? [
          {
            id: 'approval',
            label: COPY.nextAttention,
            icon: glyph(ArrowRightToLine),
            root: true,
            ...keys('next-approval'),
            run: nextApproval,
          },
        ]
      : []),
    ...(spaces
      ? [
          {
            id: 'space:code',
            label: 'Code',
            icon: glyph(CodeGlyph),
            root: true,
            ...keys('space-code'),
            run: () => {
              shell.goSpace('code')
            },
          },
          {
            id: 'space:agents',
            label: COPY.agents,
            icon: glyph(AgentsGlyph),
            root: true,
            ...keys('space-agents'),
            run: () => {
              shell.goSpace('agents')
            },
          },
        ]
      : []),
    ...composerActions(
      shell.inputTarget === 'new' ? { ...shell, ...shell.homeComposerState, composerRef: shell.homeComposerRef } : shell,
      'palette',
    )
      .filter(action => !action.unavailable)
      .map(action => ({
        id: action.name,
        label: action.label,
        keywords: '/' + action.name,
        icon: glyph(
          {
            clear: Eraser,
            btw: MessageCircle,
            fork: GitFork,
            new: NewSessionGlyph,
            team: AgentsGlyph,
            model: ModelGlyph,
            think: ReasonGlyph,
            permissions: Shield,
            changes: DiffGlyph,
            review: ScanSearch,
          }[action.name],
        ),
        root: action.name === 'new' || action.name === 'changes',
        ...(action.name === 'new' || action.name === 'changes' ? keys(action.name) : {}),
        run: inSession(() => action.run?.()),
      })),
    ...(canBrowser
      ? [
          {
            id: 'browser',
            label: COPY.browser,
            icon: glyph(GlobeGlyph),
            root: true,
            ...keys('browser'),
            run: inSession(() => showSurface({ kind: 'browser' })),
          },
        ]
      : []),
    ...(shell.canTerminal
      ? [{ id: 'terminal', label: COPY.terminal, icon: glyph(TerminalGlyph), root: true, ...keys('terminal'), run: shell.toggleTerminal }]
      : shell.openSshTools
        ? [{ id: 'terminal', label: COPY.sshTools, icon: glyph(TerminalGlyph), root: true, ...keys('terminal'), run: shell.openSshTools }]
        : []),
    ...(drawerMode && route.entry !== 'sessions'
      ? []
      : [{ id: 'sidebar', label: COPY.sidebar, icon: glyph(PanelLeftGlyph), root: true, ...keys('sidebar'), run: toggleSidebar }]),
    ...(canDefineAgents
      ? [
          {
            id: 'new-agent',
            label: COPY.addHarness,
            keywords: COPY.harnessKeywords,
            icon: glyph(HarnessGlyph),
            root: true,
            run: () => {
              openAgentPage({ kind: 'presets' })
            },
          },
        ]
      : []),
    {
      id: 'settings',
      label: COPY.settings,
      icon: glyph(SettingsGlyph),
      root: true,
      ...keys('settings'),
      run: () => {
        openSettings()
      },
    },
    ...(access.scopes.has('view')
      ? [
          {
            id: 'usage',
            label: COPY.usage,
            keywords: COPY.usageKeywords,
            icon: glyph(ChartNoAxesColumn),
            root: true,
            ...keys('usage'),
            run: () => {
              closePalette()
              openUsage(shell.api, { view: 'limits' })
            },
          },
        ]
      : []),
    ...(selectedId
      ? [
          {
            id: 'find',
            label: COPY.find,
            icon: glyph(SearchGlyph),
            ...keys('find'),
            run: inSession(() => {
              setFindOpen(true)
            }),
          },
        ]
      : []),
    ...(summary
      ? [
          {
            id: 'info',
            label: COPY.sidePanel,
            icon: glyph(PanelRightGlyph),
            ...keys('side-panel'),
            run: inSession(() => togglePanel(true)),
          },
          {
            id: 'copy',
            label: COPY.copy,
            icon: glyph(ClipboardCopy),
            run: () => {
              void copyTask(summary)
            },
          },
          {
            id: 'export',
            label: COPY.export,
            icon: glyph(DownloadGlyph),
            run: () => {
              void exportTask(summary)
            },
          },
        ]
      : []),
    ...(canBrowseFiles
      ? [
          {
            id: 'files',
            label: COPY.browseFiles,
            icon: glyph(FolderTree),
            ...keys('files'),
            run: route.start ? browseFiles : inSession(browseFiles),
          },
          ...(canSearchFiles
            ? [
                {
                  id: 'file-search',
                  label: COPY.searchFiles,
                  icon: glyph(FileSearch),
                  ...keys('file-search'),
                  level: 'files' as const,
                  run: () => {},
                },
              ]
            : []),
        ]
      : []),
    ...(fileTabs.recent && (!route.start || canBrowseFiles)
      ? [
          {
            id: 'reopen-file',
            label: COPY.reopen(closedFileName(fileTabs.recent, folders)),
            icon: glyph(History),
            run: route.start
              ? () => {
                  fileTabs.reopen()
                  shell.setDraftFilesOpen(true)
                }
              : inSession(() => {
                  fileTabs.reopen()
                  setInfoPage(true)
                  setColumnOpen(true)
                }),
          },
        ]
      : []),
    ...fileTabs.tabs.map(tab => ({
      id: `file:${tab.id}`,
      label: COPY.switchFile(tab.file?.name ?? tab.target.reference),
      icon: glyph(FileGlyph),
      run: route.start
        ? () => {
            fileTabs.select(tab.id)
            shell.setDraftFilesOpen(true)
          }
        : inSession(() => {
            fileTabs.select(tab.id)
            setInfoPage(true)
            setColumnOpen(true)
          }),
    })),
    {
      id: 'view',
      label: shell.board ? COPY.toChat : COPY.toBoard,
      icon: glyph(shell.board ? MessagesSquare : SquareKanban),
      root: true,
      ...keys('view'),
      run: () => shell.showView(shell.board ? 'chat' : 'board'),
    },
    ...(['system', 'light', 'dark'] as const).map(theme => ({
      id: `theme:${theme}`,
      label: COPY.theme({ system: COPY.system, light: COPY.light, dark: COPY.dark }[theme]),
      ...(shell.preferences.theme === theme ? { sub: COPY.current } : {}),
      icon: glyph(SunMoon),
      run: () => {
        setPreference('theme', theme)
      },
    })),
    ...BACKDROP_CHOICES.map(({ value, label }) => ({
      id: `backdrop:${value}`,
      label: COPY.backdrop(label),
      ...(backdropLevel(shell.preferences, shell.phone) === value ? { sub: COPY.current } : {}),
      keywords: COPY.backdropKeywords,
      icon: glyph(SunMoon),
      run: () => setPreference('backdrop', value),
    })),
    ...MOTION_CHOICES.map(({ value, label }) => ({
      id: `motion:${value}`,
      label: COPY.motion(label),
      ...(shell.preferences.motion === value ? { sub: COPY.current } : {}),
      keywords: COPY.motionKeywords,
      icon: glyph(SunMoon),
      run: () => setPreference('motion', value),
    })),
    ...DENSITY_CHOICES.map(({ value, label }) => ({
      id: `density:${value}`,
      label: COPY.density(label),
      ...(shell.preferences.density === value ? { sub: COPY.current } : {}),
      keywords: COPY.appearanceKeywords,
      icon: glyph(SunMoon),
      run: () => setPreference('density', value),
    })),
  ]

  return (
    <CommandPalette
      level={commandMode}
      recent={recent}
      sessions={sessions}
      agents={agents}
      myAgents={[...myAgents, ...myRooms]}
      remote={remote}
      settings={settings}
      commands={commands}
      searchMessages={catalog?.features?.search === true}
      fileContext={canSearchFiles && fileContext ? fileContext : undefined}
      fileRootName={fileRootName}
      onOpenFile={openFile}
      onSearchHit={selectSearchHit}
      onClose={closePalette}
    />
  )
}
