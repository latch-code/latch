import { createElement } from 'react'
import { GitCompare } from 'lucide-react'
import { testHarness } from '@latch-code/testkit'
import { settingsSectionsAt, visibleEntries } from '../src/shell/routes.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { scrollMovesAnchor, type MenuSection } from '../src/components/overlays.tsx'
import { SessionHeader } from '../src/shell/ConversationHeader.tsx'
import { changesClearance, clearOfAsks } from '../src/shell/Overlays.tsx'
import { placeName } from '../src/shell/SessionComposers.tsx'
import { LaunchNotice, launchNoticeText, stopCommand } from '../src/shell/LaunchNotice.tsx'
import { reservedLabel } from '../src/settings/devices/ReservedAttachments.tsx'
import { ComputerChip } from '../src/components/Computers.tsx'
import { Sidebar } from '../src/components/Sidebar.tsx'
import { PhoneSessionList } from '../src/components/PhoneSessionList.tsx'
import { sessionMenuSections } from '../src/sessionMenu.ts'
import { pageApi } from '../src/core/api.ts'
import { deviceAccess } from '../src/core/permissions.ts'
import { settingsSections } from '../src/settings/SettingsPage.tsx'
import type { ComputersView } from '../src/core/shell.ts'
import type { NeedsYouItem } from '../src/core/needsYou.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import WorkInbox from '../src/shell/WorkInbox.tsx'

const noop = () => {}
afterEach(() => {
  vi.unstubAllGlobals()
})
const session = (extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id: 's',
  title: 't',
  status: 'idle',
  updatedAt: '',
  ...extra,
})

describe('inbox', () => {
  const entry = (hostId: string, computerName?: string): NeedsYouItem => {
    const notification = {
      eventId: hostId,
      category: 'decision' as const,
      kind: 'approval' as const,
      active: true,
      unread: true,
      at: '',
      sessionTitle: '修复超时',
      projectName: '工作台',
      ...(computerName ? { computerName } : {}),
    }
    return {
      key: hostId,
      hostId,
      kind: 'notice',
      spaces: ['code'],
      projects: [],
      agents: [],
      sessions: [],
      requests: 1,
      notification,
      notices: [notification],
    }
  }
  const render = (needsYou: NeedsYouItem[], computers: number) =>
    renderToStaticMarkup(
      createElement(WorkInbox, {
        shell: {
          needsYou,
          inboxCount: needsYou.length,
          route: { entry: 'sessions', inbox: true },
          phone: true,
          onStage: true,
          ownHostId: 'here',
          preferences: {},
          windowWidth: 390,
          panelLeft: 0,
          quickChatBeside: 0,
          desktopComputers: computers ? { computers: Array.from({ length: computers }, () => ({})) } : undefined,
          snapshot: { hostName: '工作室', tasks: [] },
        } as unknown as ShellState,
      }),
    )

  it('names the computer only where there are several, and always on an entry of another one', () => {
    expect(render([entry('here')], 0)).not.toContain('本机')
    expect(render([entry('here')], 1)).not.toContain('本机')
    expect(render([entry('here')], 2)).toContain('本机')
    expect(render([entry('there', 'build-mini')], 0)).toContain('build-mini')
  })

  it('offers the return trip when the inbox is empty', () => {
    expect(render([], 1)).toContain('<h2>暂时没有需要你的事项</h2>')
    expect(render([], 1)).toContain('回到刚才的工作')
  })
})

describe('top bar', () => {
  const topBar = {
    summary: session(),
    cancelling: false,
    demo: false,
    phone: false,
    onNew: noop,
    panelOpen: false,
    onPanel: noop,
    sessionMenu: [],
    menu: [],
    connection: 'connected' as const,
  }

  it('names an unhealthy connection in a status pill without a dot, on phones too', () => {
    for (const phone of [true, false]) {
      const html = renderToStaticMarkup(createElement(SessionHeader, { ...topBar, connection: 'offline' as const, phone }))
      // Its name only: 重试 is the connection banner's, so a screen never shows two.
      expect(html).toMatch(/<span class="connection-pill connection-offline">离线<\/span>/)
      expect(html).not.toContain('重试')
      expect(html).not.toContain('<i aria-hidden="true"></i>')
    }
    expect(renderToStaticMarkup(createElement(SessionHeader, topBar))).not.toContain('connection-pill')
  })

  it('says the state in the title row, leaves a running turn to the conversation, and says where the session runs', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-11T10:01:12Z'), toFake: ['Date'] })
    const pill = (extra: Partial<TaskSummary>, { cancelling = false, connection = 'connected' as 'connected' | 'offline' } = {}) => {
      const html = renderToStaticMarkup(createElement(SessionHeader, { ...topBar, summary: session(extra), cancelling, connection }))
      const word =
        /<span class="ui-status-word" data-tone="(\w+)"(?: data-lock="")?>(.*?)<\/span>(?=<div class="topbar-actions">|<\/div>)/u.exec(html)
      return word && [word[1], word[2]!.replace(/<svg.*?<\/svg>|<span[^>]*><\/span>|<!-- -->/gu, '').replace(/<[^>]+>/gu, '')]
    }
    const live = {
      runId: 'r',
      activity: 'model' as const,
      since: '2026-11-11T10:01:00Z',
      runStartedAt: '2026-11-11T10:00:00Z',
      lastEventAt: '2026-11-11T10:01:10Z',
    }
    // What a running turn waits on is beside the reply's author, not here.
    expect(pill({ status: 'running', live })).toBeNull()
    expect(pill({ status: 'running' })).toBeNull()
    expect(pill({ status: 'idle' })).toBeNull()
    expect(pill({ status: 'waiting-approval' })).toEqual(['waiting', '需要你'])
    expect(pill({ status: 'running', pendingQuestions: 1 })).toEqual(['waiting', '需要你'])
    expect(pill({ status: 'failed' })).toEqual(['failed', '失败'])
    expect(pill({ status: 'cancelled' })).toEqual(['neutral', '已停止'])
    expect(pill({ status: 'interrupted' })).toEqual(['neutral', '已中断'])
    expect(pill({ status: 'running' }, { cancelling: true })).toEqual(['neutral', '正在停止'])
    // While the connection is down nothing live is drawn: the connection says so on the right.
    expect(pill({ status: 'running', live }, { connection: 'offline' })).toBeNull()
    vi.useRealTimers()
    const html = renderToStaticMarkup(
      createElement(SessionHeader, {
        ...topBar,
        harness: testHarness('codex', { kind: 'agent', label: 'Codex' }),
        project: 'latch-app',
      }),
    )
    // The engine and branch live in the composer; the project opens where the session runs.
    expect(html).not.toContain('topbar-source')
    expect(html).toContain('aria-label="项目：latch-app"')
  })

  it('writes the change totals on 改动 only once the page has read them, keeping its name', () => {
    const changes = { label: '改动', icon: GitCompare, shortcut: '⌘D', pressed: false, onToggle: noop }
    const header = (changesTotals?: { add: number; del: number; files: number }) =>
      renderToStaticMarkup(createElement(SessionHeader, { ...topBar, slots: { changes }, ...(changesTotals ? { changesTotals } : {}) }))
    for (const html of [header(), header({ add: 0, del: 0, files: 0 })]) {
      expect(html).toMatch(/<button[^>]*class="ui-icon-button"[^>]*aria-label="改动"/u)
      expect(html).not.toContain('topbar-changes-stat')
    }
    const read = header({ add: 9, del: 3, files: 2 })
    expect(read).toMatch(/<button[^>]*aria-label="改动"[^>]*aria-pressed="false"/u)
    expect(read).toContain(
      '<span class="topbar-changes-stat" aria-hidden="true"><span data-tone="add">+9</span><span data-tone="remove">−3</span></span>',
    )
    // Something new behind 改动 is a dot on the glyph's corner, never the badge's empty pill above the button.
    const unread = renderToStaticMarkup(createElement(SessionHeader, { ...topBar, slots: { changes: { ...changes, dot: true } } }))
    expect(unread).toMatch(
      /<span class="topbar-toggle"><button[^>]*aria-label="改动"[^>]*>.*?<\/button>.*?<span class="topbar-toggle-dot" aria-hidden="true"><\/span><\/span><\/div>/u,
    )
    expect(unread).not.toContain('ui-icon-button-badge')
  })

  it('heads a phone session page with the way back, the title over where it runs, and the panel toggle', () => {
    const menu = [{ id: 'manage', items: [{ id: 'rename', label: '重命名', onSelect: noop }] }]
    const html = renderToStaticMarkup(
      createElement(SessionHeader, {
        ...topBar,
        phone: true,
        onBack: noop,
        menu,
        summary: session({ status: 'failed' }),
        harness: testHarness('codex', { kind: 'agent', label: 'Codex' }),
        project: 'latch-app',
      }),
    )
    expect(html).toMatch(/^<header class="topbar" data-phone=""><button[^>]*aria-label="返回会话列表"/)
    // The title opens the session's menu (a sheet on a phone); 同步最新状态 is the connection notice's 重试, not an item.
    expect(html).toMatch(/<h1[^>]*><button[^>]*aria-haspopup="(?:menu|dialog)"[^>]*class="topbar-title-button">/)
    expect(html).toMatch(
      /<div class="topbar-subline"><span class="topbar-source-text">Codex · latch-app<\/span><span class="ui-status-word" data-tone="failed" data-lock=""><svg[^>]*latch-glyph-alert[^>]*>.*?<\/svg>失败<\/span>/u,
    )
    expect(html).toMatch(/<button[^>]*aria-label="侧边面板"[^>]*>.*<\/header>$/)
    expect(html).not.toContain('新建会话')
    expect(html).not.toContain('aria-label="会话操作"')
  })

  it('keeps a phone page header for a session the Host has not listed yet, with no menu or panel until it does', () => {
    const menu = [{ id: 'manage', items: [{ id: 'rename', label: '重命名', onSelect: noop }] }]
    const html = renderToStaticMarkup(
      createElement(SessionHeader, {
        ...topBar,
        summary: undefined,
        phone: true,
        onBack: noop,
        menu,
        harness: testHarness('codex', { kind: 'agent', label: 'Codex' }),
        project: 'latch-app',
      }),
    )
    expect(html).toMatch(/^<header class="topbar" data-phone=""><button[^>]*aria-label="返回会话列表"/)
    expect(html).toContain('<h1><span class="topbar-title-text">新会话</span></h1>')
    expect(html).not.toContain('topbar-subline')
    expect(html).not.toContain('侧边面板')
  })

  it('makes the title a button that opens the session menu', () => {
    const sessionMenu = [{ id: 'manage', items: [{ id: 'rename', label: '重命名', onSelect: noop }] }]
    const html = renderToStaticMarkup(createElement(SessionHeader, { ...topBar, sessionMenu }))
    expect(html).toMatch(/<h1[^>]*><button[^>]*aria-haspopup="menu"[^>]*class="topbar-title-button"><span class="topbar-title-text">/)
  })
})

describe('popover anchoring', () => {
  const node = (children: unknown[] = []) => ({ contains: (other: unknown) => other === node || children.includes(other) })
  it('closes only for scrolls that move its trigger', () => {
    const trigger = node()
    const topBar = node([trigger])
    const transcript = node()
    const popover = node()
    expect(scrollMovesAnchor(topBar as unknown as EventTarget, trigger as unknown as Node)).toBe(true)
    expect(scrollMovesAnchor(transcript as unknown as EventTarget, trigger as unknown as Node)).toBe(false)
    expect(scrollMovesAnchor(popover as unknown as EventTarget, trigger as unknown as Node)).toBe(false)
    expect(scrollMovesAnchor(topBar as unknown as EventTarget, null)).toBe(false)
  })
})

describe('the toast above the composer', () => {
  const at = (inTranscript: boolean, kind = '.transcript') =>
    ({ target: { closest: (selector: string) => (inTranscript && selector === kind ? {} : null) } }) as unknown as MutationRecord
  it('measures again for changes outside the transcript, never for a reply streaming inside it', () => {
    expect(changesClearance([at(true), at(true), at(true)])).toBe(false)
    const project = at(true, '.pj-feed')
    expect(changesClearance([project, at(true)])).toBe(false)
    expect(changesClearance([at(true, '.side-question-answer'), at(true, '.agent-room-timeline')])).toBe(false)
    expect(changesClearance([project, at(false)])).toBe(true)
    expect(changesClearance([at(true), at(false)])).toBe(true)
    expect(changesClearance([{ target: {} } as unknown as MutationRecord])).toBe(true)
    expect(changesClearance([])).toBe(false)
  })

  it('stands above what a chat room asks right over the composer', () => {
    const at = (top: number, bottom: number) => ({ top, bottom })
    // A composer at 800 and a toast 52 tall: it would take 736 to 788.
    expect(clearOfAsks(800, 52, 124, [])).toBe(800)
    expect(clearOfAsks(800, 52, 124, [at(750, 774)])).toBe(750)
    expect(clearOfAsks(800, 52, 124, [at(600, 700)])).toBe(800)
    // One card over another, each with its button.
    expect(clearOfAsks(800, 52, 124, [at(740, 770), at(620, 784), at(580, 604), at(460, 612)])).toBe(460)
    // Too tall to stand above: its buttons stay free, and scrolled out below it asks nothing here.
    expect(clearOfAsks(800, 52, 124, [at(740, 770), at(90, 784)])).toBe(740)
    expect(clearOfAsks(800, 52, 124, [at(900, 930), at(810, 944)])).toBe(800)
  })
})

describe('shell routes', () => {
  it('draws 设置 when this device can use any of its sections, and nothing else beside the sessions', () => {
    expect(visibleEntries(['general', 'about'], false)).toEqual(['sessions', 'settings'])
    expect(visibleEntries(['general', 'plugins', 'devices', 'workspaces'], false)).toEqual(['sessions', 'settings'])
    expect(visibleEntries(['general', 'plugins', 'devices', 'workspaces'], true)).toEqual(['sessions', 'settings'])
    expect(visibleEntries(['shortcuts'], true)).toEqual(['sessions'])
  })

  it('keeps related settings together and omits keyboard shortcuts on a phone', () => {
    const ordered = [
      'general',
      'appearance',
      'shortcuts',
      'providers',
      'engines',
      'teams',
      'mcp',
      'extensions',
      'plugins',
      'workspaces',
      'data',
      'devices',
      'computers',
      'relays',
      'about',
    ]
    expect(settingsSectionsAt(false)).toEqual(ordered)
    expect(settingsSectionsAt(true)).toEqual(ordered.filter(id => id !== 'shortcuts'))
  })
})

const device = (listener: AppSnapshot['device']['listener'], scopes: AppSnapshot['device']['scopes']): AppSnapshot['device'] => ({
  id: 'd',
  name: '浏览器',
  status: 'active',
  listener,
  scopes,
  dataScope: 'work',
  fingerprint: 'ABCD EFGH IJKL MNOP QRST',
  createdAt: '',
  lastSeenAt: '',
  credentialExpiresAt: '',
  pairedBy: { method: 'lpc' },
  current: true,
  renewAfter: '',
})
const snapshotOf = (listener: AppSnapshot['device']['listener'], scopes: AppSnapshot['device']['scopes'] = ['view', 'run', 'admin']) =>
  ({
    instanceId: 'host',
    device: device(listener, scopes),
    host: { hostId: 'h', devMode: false, presence: { status: 'available' }, tls: null },
    catalog: { harnesses: [], providers: [], workspaces: [], defaults: { harnessId: 'standard', mode: 'agent' } },
    tasks: [],
    approvals: [],
    demo: false,
    hostName: 'studio-mini',
  }) as unknown as AppSnapshot

it('renders the Host name without a desktop shell or browser location', () => {
  const html = renderToStaticMarkup(
    createElement(ComputerChip, {
      snapshot: snapshotOf('loopback-tcp'),
      view: undefined,
      connection: 'connected',
      transport: '',
      links: {},
      trigger: (props, here) => createElement('button', props, here.title),
    }),
  )
  expect(html).toContain('>studio-mini</button>')
  expect(html).not.toContain('data-computer-row')
})

it('shows the configured local Host name and the registered remote name in the desktop computer menu', () => {
  const snapshot = snapshotOf('unix')
  const remoteId = 'b'.repeat(52)
  const view: ComputersView = {
    computers: [
      { hostId: snapshot.host.hostId, name: 'system-hostname', local: true, state: 'online' },
      { hostId: remoteId, name: '配对的 Linux 主机', local: false, state: 'online' },
    ],
  }
  const render = (hostname: string, hostName: string, listed = true) => {
    vi.stubGlobal('window', { location: { protocol: 'latch:', hostname } })
    // The page's own computer is a Mac here; off a Mac it says 这台电脑 (core/securityCopy.ts `onMac`).
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '' })
    return renderToStaticMarkup(
      createElement(ComputerChip, {
        snapshot: { ...snapshot, hostName },
        view: listed ? view : undefined,
        connection: 'connected',
        transport: '',
        links: {},
        trigger: (props, here) => createElement('button', { ...props, title: here.name }, here.name),
      }),
    )
  }
  const local = render('app', '本机演示 Mac')
  expect(local).toContain('>本机演示 Mac</button>')
  expect(local).toContain('<span class="computer-pop-name">本机演示 Mac</span>')
  expect(local).not.toContain('system-hostname')
  expect(render('app', '')).toContain('>system-hostname</button>')
  expect(render('app', '', false)).toContain('>这台 Mac</button>')
  expect(render(`h-${remoteId}`, '远程 Host 另一个名称')).toContain('>配对的 Linux 主机</button>')
})

describe('设置 sections', () => {
  const sectionsOf = (snapshot: AppSnapshot) => settingsSections(snapshot, deviceAccess(snapshot, null, pageApi))

  it('gives a device that manages this Mac every section, and one that does not 通用 · 设备 · 快捷键 · 关于', () => {
    expect(sectionsOf(snapshotOf('loopback-tcp'))).toEqual([
      'general',
      'appearance',
      'providers',
      'engines',
      'workspaces',
      'plugins',
      'devices',
      'relays',
      'shortcuts',
      'about',
    ])
    expect(sectionsOf(snapshotOf('loopback-tcp', ['view', 'run']))).toEqual(['general', 'appearance', 'devices', 'shortcuts', 'about'])
  })
})

describe('the sidebar foot and the computer name', () => {
  // Folded shelves are remembered per page origin.
  beforeEach(() => {
    vi.stubGlobal('location', { origin: 'http://127.0.0.1:4317', host: '127.0.0.1:4317', pathname: '/link/' })
  })
  const sidebar = (snapshot: AppSnapshot, onCreateProject?: () => void, menu: () => MenuSection[] = () => []) =>
    renderToStaticMarkup(
      createElement(Sidebar, {
        snapshot,
        selectedId: null,
        isUnread: () => false,
        cancelling: new Set<string>(),
        filter: 'all',
        onFilter: noop,
        onSelect: noop,
        onNew: noop,
        onSearch: noop,
        drawer: false,
        onClose: noop,
        connection: 'connected',
        onRefresh: noop,
        sessionMenu: menu,
        now: 0,
        onSettings: noop,
        hostProblem: null,
        ...(onCreateProject ? { onCreateProject } : {}),
      }),
    )
  const phoneList = (snapshot: AppSnapshot, search = '') =>
    renderToStaticMarkup(
      createElement(PhoneSessionList, {
        snapshot,
        connection: 'connected',
        selectedId: null,
        isUnread: () => false,
        cancelling: new Set<string>(),
        search,
        onSearch: noop,
        searchRef: { current: null },
        searching: false,
        onSearching: noop,
        filter: 'all',
        onFilter: noop,
        onSelect: noop,
        onNew: noop,
        sessionMenu: () => [],
        now: 0,
      }),
    )

  it('draws a row’s one action without building the closed menus', () => {
    const menu = vi.fn(() => [{ id: 'row', items: [{ id: 'rename', label: 'Rename', onSelect: noop }] }])
    const html = sidebar({ ...snapshotOf('unix'), tasks: [session(), session({ id: 'two' })] }, undefined, menu)
    expect(menu).not.toHaveBeenCalled()
    expect(html.match(/class="[^"]*session-item-more[^"]*"/gu)).toHaveLength(2)
    expect(html).not.toContain('data-label="Rename"')
  })

  it('names the computer at the top for a browser, even one on this Mac over loopback', () => {
    const html = sidebar(snapshotOf('loopback-tcp'))
    expect(html).toContain('<span class="sidebar-host-name">studio-mini</span>')
    expect(html.indexOf('sidebar-host')).toBeLessThan(html.indexOf('新会话'))
    const phone = phoneList(snapshotOf('native-relay'))
    expect(phone).toContain('<span class="phone-list-host-name">studio-mini</span>')
    expect(phone.indexOf('phone-list-host')).toBeLessThan(phone.indexOf('<h1>项目</h1>'))
    expect(phone).not.toContain('同步最新状态')
  })

  it('finds phone rows by project and branch, and draws a branch keeping the end that tells worktrees apart', () => {
    const base = snapshotOf('unix')
    const snapshot: AppSnapshot = {
      ...base,
      catalog: { ...base.catalog!, workspaces: [{ id: 'site', name: 'website', path: '/Users/me/site' }] },
      tasks: [
        session({ id: 'tree', title: '修侧栏', worktree: { branch: 'fix/sidebar-history-scroll' } }),
        session({ id: 'site', title: '改首页', workspaceId: 'site' }),
        session({ id: 'other', title: '别的' }),
      ],
    }
    const byBranch = phoneList(snapshot, 'history-scroll')
    expect(byBranch).toContain('修侧栏')
    expect(byBranch).not.toContain('改首页')
    expect(byBranch).toMatch(
      /<span class="middle-ellipsis branch-name"><span class="middle-ellipsis-head">fix\/sidebar<\/span><span class="middle-ellipsis-tail">-history-scroll<\/span><\/span>/u,
    )
    const byProject = phoneList(snapshot, 'WEBSITE')
    expect(byProject).toContain('改首页')
    expect(byProject).not.toContain('修侧栏')
  })

  it('does not name it in the Latch app on that Mac', () => {
    vi.stubGlobal('window', { latchShell: { kind: 'electron', platform: 'darwin' } })
    expect(sidebar(snapshotOf('unix'), noop)).not.toContain('sidebar-host')
    expect(phoneList(snapshotOf('unix'))).not.toContain('phone-list-host')
  })

  it('puts 设置 as an icon in the foot row, 添加项目 only where the app offers it, and no 手机', () => {
    const foot = (html: string) => html.slice(html.indexOf('<nav class="sidebar-foot"'))
    const remote = foot(sidebar(snapshotOf('loopback-tcp')))
    expect(remote).toMatch(/<button[^>]*class="ui-icon-button"[^>]*aria-label="设置"/)
    expect(remote).not.toContain('sidebar-nav-row')
    expect(remote).not.toContain('添加项目')
    expect(remote).not.toContain('手机')
    vi.stubGlobal('window', { latchShell: { kind: 'electron', platform: 'darwin' } })
    const local = foot(sidebar(snapshotOf('unix'), noop))
    expect(local.indexOf('添加项目')).toBeLessThan(local.indexOf('设置'))
  })

  it('cuts a shelf to its first five sessions with 展开显示, in the wide window’s list only', () => {
    const base = snapshotOf('unix')
    const snapshot: AppSnapshot = {
      ...base,
      catalog: { ...base.catalog!, workspaces: [{ id: 'agent', name: 'agent', path: '/Users/me/agent' }] },
      tasks: Array.from({ length: 7 }, (_, index) =>
        session({
          id: `s${index + 1}`,
          title: `会话 ${index + 1}`,
          workspaceId: 'agent',
          updatedAt: `2026-10-${20 - index}T12:00:00.000Z`,
        }),
      ),
    }
    const tree = (selectedId: string | null = null) =>
      renderToStaticMarkup(
        createElement(Sidebar, {
          snapshot,
          selectedId,
          isUnread: () => false,
          cancelling: new Set<string>(),
          filter: 'all',
          onFilter: noop,
          onSelect: noop,
          onNew: noop,
          onSearch: noop,
          drawer: false,
          onClose: noop,
          connection: 'connected',
          onRefresh: noop,
          sessionMenu: () => [],
          now: 0,
          hostProblem: null,
          projectTree: true,
        }),
      )
    const rows = (html: string) => [...new Set(html.match(/data-task-id="s\d"/gu))].map(row => row.slice(14, -1))
    const cut = tree()
    expect(rows(cut)).toEqual(['s1', 's2', 's3', 's4', 's5'])
    expect(cut).toMatch(/<button[^>]*class="session-more"[^>]*aria-expanded="false"[^>]*><span>展开显示<\/span><\/button>/u)
    expect(cut).toContain('aria-label="整理与排序"')
    // The open session stays in view after the first five; a list that is not the wide window's tree is whole.
    expect(rows(tree('s7'))).toEqual(['s1', 's2', 's3', 's4', 's5', 's7'])
    expect(rows(sidebar(snapshot))).toHaveLength(7)
    expect(sidebar(snapshot)).not.toContain('session-more')

    const stored = new Map<string, string>([[`latch.shelves.http://127.0.0.1:4317.${snapshot.device.id}`, '["more:project:agent"]']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    })
    const whole = tree()
    expect(rows(whole)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7'])
    expect(whole).toMatch(/class="session-more"[^>]*aria-expanded="true"[^>]*><span>收起<\/span>/u)
  })

  it('draws a pinned session in the 置顶 shelf above 项目 and at the head of its project shelf', () => {
    const base = snapshotOf('unix')
    const html = sidebar({
      ...base,
      catalog: {
        ...base.catalog!,
        workspaces: [{ id: 'agent', name: 'agent', path: '/Users/me/agent' }],
      },
      tasks: [
        {
          id: 't-unpinned',
          harnessId: 'standard',
          title: '普通会话',
          status: 'idle',
          updatedAt: '2026-10-20T12:00:00.000Z',
          workspaceId: 'agent',
        },
        {
          id: 't-pinned',
          harnessId: 'standard',
          title: '平台设计与评估',
          status: 'idle',
          updatedAt: '2026-10-19T12:00:00.000Z',
          workspaceId: 'agent',
          pinned: true,
        },
      ],
    })
    const pinnedShelf = html.indexOf('data-shelf="pinned"')
    const projectsHead = html.indexOf('<div class="sidebar-group-label"><span>项目</span>')
    const projectShelf = html.indexOf('data-shelf="project:agent"')
    expect(pinnedShelf).toBeGreaterThan(-1)
    expect(pinnedShelf).toBeLessThan(projectsHead)
    expect(projectsHead).toBeLessThan(projectShelf)
    expect(html.slice(pinnedShelf, projectsHead)).toContain('data-task-id="t-pinned"')
    const projectSection = html.slice(projectShelf)
    expect(projectSection).toContain('data-task-id="t-pinned"')
    // Its copy among the project's sessions has no sign of its own: only its words say it is pinned.
    expect(html.slice(pinnedShelf, projectsHead)).not.toContain('，已置顶')
    expect(projectSection).toContain('，已置顶')
    expect(projectSection).not.toContain('session-pin')
    expect(projectSection.indexOf('data-task-id="t-pinned"')).toBeLessThan(projectSection.indexOf('data-task-id="t-unpinned"'))
  })

  it('keeps row shortcuts lazy before hover or focus, with 置顶 and 归档 still available from ⋯', () => {
    const base = snapshotOf('unix')
    const menu = (task: TaskSummary) =>
      sessionMenuSections(task, { rename: noop, pin: noop, archive: noop, export: noop, remove: noop }, 'run')
    const renderWith = (tasks: TaskSummary[], filter: 'all' | 'archived' = 'all') =>
      renderToStaticMarkup(
        createElement(Sidebar, {
          snapshot: { ...base, tasks },
          selectedId: null,
          isUnread: () => false,
          cancelling: new Set<string>(),
          filter,
          onFilter: noop,
          onSelect: noop,
          onNew: noop,
          onSearch: noop,
          drawer: false,
          onClose: noop,
          connection: 'connected',
          onRefresh: noop,
          sessionMenu: menu,
          now: 0,
          onSettings: noop,
          hostProblem: null,
        }),
      )
    const active = renderWith([session({ id: 's-open', title: '待整理会话' })])
    const buttons = (html: string) =>
      [...html.matchAll(/<button[^>]*session-item-[^>]*>/gu)].map(([tag]) => /class="([^"]*)"/u.exec(tag)![1])
    const names = (html: string) => buttons(html).map(name => /session-item-[a-z]+/u.exec(name!)![0])
    expect(names(active)).toEqual(['session-item-main', 'session-item-more'])
    expect(active).toContain('aria-label="更多操作：待整理会话"')
    const actions = (task: TaskSummary) => menu(task).flatMap(section => section.items.map(item => item.id))
    expect(actions(session())).toEqual(expect.arrayContaining(['pin', 'archive']))

    const archived = renderWith([session({ id: 's-archived', title: '旧会话', archived: true })], 'archived')
    expect(names(archived)).toEqual(['session-item-main', 'session-item-more'])
  })
})

describe('the composer footer names where a session works', () => {
  it('says 默认文件夹 for the Host default folder, never its own name, and a folder of its own by its name', () => {
    expect(placeName({ cwd: '/tmp/latch-e2e/workspace', workspaceId: 'default' })).toBe('默认文件夹')
    expect(placeName({ cwd: '/tmp/latch-e2e/workspace/20261113-ab12', workspaceId: 'default', sessionFolder: true })).toBe('20261113-ab12')
    expect(placeName({ cwd: '/Users/me/app', workspaceId: 'app' })).toBe('app')
    expect(placeName({ workspaceId: 'default' })).toBeUndefined()
  })
})

describe('保留的附件', () => {
  it('says the size only of what is still held', () => {
    expect(reservedLabel({ count: 0, bytes: 0 })).toBe('0 个')
    expect(reservedLabel({ count: 1, bytes: 2048 })).toBe('1 个 · 2 KB')
  })
})

describe('the notice of a launch that reused the running Host', () => {
  it('names the flags that did not apply, by name only, and says what makes them apply', () => {
    expect(launchNoticeText(undefined)).toBeUndefined()
    expect(launchNoticeText({ at: 'a', flags: [] })).toBeUndefined()
    expect(launchNoticeText({ at: 'a', flags: [], otherBuild: true }, false)).toContain('正式版服务')
    expect(launchNoticeText({ at: 'a', flags: [], otherBuild: true }, true)).toContain('另一构建')
    expect(launchNoticeText({ at: 'a', flags: [], otherBuild: true }, false)).toContain('pnpm desktop:dev')
    expect(launchNoticeText({ at: 'a', flags: ['--demo'] })).toBe(
      '这次启动的 --demo 没有生效，因为 Latch 服务已经在运行。先运行 pnpm stop，再启动 Latch，新的设置才会生效。',
    )
    expect(launchNoticeText({ at: 'a', flags: ['--demo', '--workspace'], environment: true })).toMatch(
      /^这次启动的 --demo、--workspace 和环境变量里的 Latch 服务设置没有生效，/u,
    )
    expect(launchNoticeText({ at: 'a', flags: [], environment: true })).toMatch(/^这次启动时环境变量里的 Latch 服务设置没有生效，/u)
  })

  it("names the stop of this launch's data directory, so another Latch 服务 beside it keeps running", () => {
    expect(launchNoticeText({ at: 'a', flags: ['--demo'], dataDir: '/tmp/latch-a' })).toBe(
      '这次启动的 --demo 没有生效，因为 Latch 服务已经在运行。先运行 pnpm stop -- --data-dir /tmp/latch-a，再启动 Latch，新的设置才会生效。',
    )
    expect(stopCommand('/Users/me/My Latch')).toBe("pnpm stop -- --data-dir '/Users/me/My Latch'")
    expect(stopCommand("/tmp/it's")).toBe("pnpm stop -- --data-dir '/tmp/it'\\''s'")
    expect(stopCommand('/tmp/$(rm)')).toBe("pnpm stop -- --data-dir '/tmp/$(rm)'")
    expect(stopCommand(undefined)).toBe('pnpm stop')
  })

  it('guides installed Latch.app windows to latch stop instead of pnpm stop', () => {
    vi.stubGlobal('document', { documentElement: { dataset: { latchDistribution: 'installed' } } })
    vi.stubGlobal('window', {
      latchShell: {
        kind: 'electron',
        platform: 'darwin',
        cli: { executable: '/Applications/My Latch.app/Contents/Resources/bin/latch' },
      },
    })
    expect(stopCommand(undefined)).toBe("'/Applications/My Latch.app/Contents/Resources/bin/latch' stop")
    expect(stopCommand('/Users/me/My Latch')).toBe(
      "'/Applications/My Latch.app/Contents/Resources/bin/latch' stop --data-dir '/Users/me/My Latch'",
    )
    const text = launchNoticeText({ at: 'a', flags: ['--port'] })
    expect(text).toBe(
      "这次启动的 --port 没有生效，因为 Latch 服务已经在运行。先在终端运行 '/Applications/My Latch.app/Contents/Resources/bin/latch' stop，再重新打开 Latch，新的设置才会生效。",
    )
    expect(text).not.toContain('pnpm stop')
  })

  it('shows on this computer only, until closed for that launch', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('location', { origin: 'http://127.0.0.1:4317' })
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    const snapshot = (listener: string) =>
      ({
        host: { hostId: 'h1', ignoredLaunch: { at: '2026-12-09T10:00:00.000Z', flags: ['--demo'] } },
        device: { id: 'd1', listener },
      }) as unknown as AppSnapshot
    const render = (listener: string) => renderToStaticMarkup(createElement(LaunchNotice, { snapshot: snapshot(listener) }))
    expect(render('unix')).toContain('--demo 没有生效')
    expect(render('tls')).not.toContain('--demo')
    values.set('latch.launch-notice.http://127.0.0.1:4317.h1', '2026-12-09T10:00:00.000Z')
    expect(render('unix')).not.toContain('--demo')
  })
})
