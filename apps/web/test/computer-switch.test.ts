// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { ComputerChip, LocalComputerBar, OtherComputersSessions, OtherComputersWaiting } from '../src/components/Computers.tsx'
import { NeedsYouContext } from '../src/components/projectTree.ts'
import { useProjectReorder, type ProjectReorder } from '../src/components/useProjectReorder.ts'
import { cutRemoteSessions, orderComputerLists, otherComputerLists, otherWaiting, REMOTE_SHELF_LIMIT } from '../src/core/computers.ts'
import type { NeedsYouItem } from '../src/core/needsYou.ts'
import { useOpenedMark } from '../src/core/attend.ts'
import type { ComputerResult, ComputersView, LatchShell, SshToolEvent } from '../src/core/shell.ts'
import { useSshPanels } from '../src/shell/useSshPanels.tsx'
import { SshToolsDialog } from '../src/panel/terminal/SshToolsDialog.tsx'
import { RemoteFolderDialog } from '../src/components/RemoteFolderDialog.tsx'
import { buildRemoteFeedItems, buildRemotePinnedItems, RemoteAgentAvatar } from '../src/agents/ComputerAgents.tsx'
import { CloudHandoffDialog } from '../src/handoffs/CloudHandoffDialog.tsx'
import { clearPendingCloudHandoff, getPendingCloudHandoff } from '../src/handoffs/handoffStore.ts'
import { ComputersSettings } from '../src/settings/ComputersSettings.tsx'
import { roomDraftFor } from '../src/core/roomDrafts.ts'
import { AgentRoomComposer } from '../src/agents/rooms/AgentRoomComposer.tsx'
import { AgentRoomCreateDialog } from '../src/agents/rooms/AgentRoomCreateDialog.tsx'
import { parseRoomPromptTrigger } from '../src/agents/rooms/AgentRoomDrawer.tsx'
import { AgentRoomView } from '../src/agents/rooms/AgentRoomView.tsx'
import { AgentsHome } from '../src/agents/AgentsHome.tsx'
import { resetRoomCreateStore } from '../src/agents/rooms/roomCreateStore.ts'
import { directRemoteRoomAgentsOf, evictCachedRoom, remoteRoomDeliverability } from '../src/agents/rooms/roomsModel.ts'
import { pageApi, type HostApi } from '../src/core/api.ts'
import { currentLocale, setLocale } from '../src/core/i18n.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

/** The handoff dialog reads the source session's Git state from its Host. These tests have none, so the read fails at once. */
const noHost = Object.assign(async () => Promise.reject(new Error('no host')), { hostId: null, own: true, scope: '' }) as unknown as HostApi
const handoffDialog = (shell: ShellState) =>
  createElement(HostScope, { api: noHost, children: createElement(CloudHandoffDialog, { shell, onClose: vi.fn() }) })

const localId = 'a'.repeat(52)
const remoteId = 'b'.repeat(52)
const view: ComputersView = {
  computers: [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    { hostId: remoteId, name: 'build-mini', local: false, state: 'online' },
  ],
}
const snapshot: AppSnapshot = {
  instanceId: 'instance',
  hostName: 'studio',
  host: { hostId: localId, devMode: true, tls: null, presence: { status: 'available' } },
  device: {
    id: 'desktop',
    name: 'studio',
    status: 'active',
    listener: 'unix',
    scopes: ['view'],
    dataScope: 'work',
    fingerprint: '',
    createdAt: '',
    lastSeenAt: '',
    credentialExpiresAt: '',
    pairedBy: { method: 'lpc' },
    current: true,
    renewAfter: '',
  },
  tasks: [],
  approvals: [],
  demo: false,
}

it('unmounts a minimized SSH panel on scope loss and never resurrects its output when access returns', () => {
  const second = 'c'.repeat(52)
  let send!: (event: SshToolEvent) => void
  const ok = async () => ({ ok: true }) as const
  const allowed: ComputersView = {
    computers: [remoteId, second].map(hostId => ({
      hostId,
      name: hostId,
      state: 'online',
      local: false,
      sshTarget: 'worker',
      sshAllowed: true,
    })),
  }
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => allowed,
      subscribe: () => () => {},
      open: ok,
      sshTools: {
        subscribe: callback => {
          send = callback
          return () => {}
        },
        input: ok,
        show: ok,
        start: ok,
        size: ok,
        close: ok,
        ack: ok,
        ports: async () => ({ ok: true, ports: [] }),
      },
    },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const Stage = (props: ComputersView) => {
    const { dialogs, minimized } = useSshPanels(props)
    return createElement('div', { 'data-panels': dialogs?.length }, minimized)
  }
  const display = (state: ComputersView) => act(() => root.render(createElement(Stage, state)))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    display(allowed)
    act(() => send({ type: 'show', hostId: remoteId }))
    act(() => send({ type: 'show', hostId: second }))
    expect(container.querySelector('[data-panels="2"] button')?.textContent).toContain(remoteId)
    display({
      computers: [{ hostId: remoteId, name: remoteId, state: 'online', local: false, sshTarget: 'worker' }, allowed.computers[1]!],
    })
    expect(container.querySelector('[data-panels="1"]')).toBeTruthy()
    expect(container.querySelector('button')).toBeNull()
    display(allowed)
    expect(container.querySelector('[data-panels="1"]')).toBeTruthy()
    display(view)
    expect(container.querySelector('[data-panels="0"]')).toBeTruthy()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('resumes a remote folder read after disconnection, discards the late answer and never replays a write', async () => {
  const folder = (path: string) => ({
    ok: true as const,
    data: { path, parent: '/', home: '/home', roots: [], entries: [], source: 'latch' as const },
  })
  let reply!: (result: ReturnType<typeof folder>) => void
  const pending = new Promise<ReturnType<typeof folder>>(resolve => {
    reply = resolve
  })
  const browse = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(folder('/home/recovered'))
  const write = vi.fn()
  let update!: (next: ComputersView) => void
  window.latchShell = {
    kind: 'electron',
    remote: true,
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => view,
      subscribe: callback => {
        update = callback
        return () => {}
      },
      open: async () => ({ ok: true }),
    },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        createElement(RemoteFolderDialog, {
          hostId: remoteId,
          remote: { browse, addProject: write, addProjectFolders: write, cloneProject: write },
          computerName: 'build-mini',
          onClose: vi.fn(),
          onAdded: vi.fn(),
        }),
      ),
    )
    expect(browse).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy()
    await act(async () => update({ computers: [{ ...view.computers[1]!, state: 'offline' }] }))
    expect(container.textContent).toContain('电脑已离线')
    expect(container.querySelector('.remote-dir-list[aria-busy]')).toBeNull()
    await act(async () => update(view))
    expect(browse).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('添加当前目录（recovered）')
    await act(async () => reply(folder('/home/stale')))
    expect(container.textContent).not.toContain('stale')
    expect(container.textContent).toContain('添加当前目录（recovered）')
    expect(write).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('keeps the menu open when a window could not be opened, so the same row can retry it', async () => {
  // The menu focuses its first row, whose hover is a tooltip: happy-dom has no popover layer to show it in.
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  let respond!: (result: ComputerResult) => void
  const reply = new Promise<ComputerResult>(resolve => {
    respond = resolve
  })
  const open = vi.fn<(hostId: string) => Promise<ComputerResult>>().mockReturnValueOnce(reply).mockResolvedValue({ ok: true })
  const shell: LatchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => view, subscribe: () => () => {}, open },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(max-width:'),
    addEventListener() {},
    removeEventListener() {},
  }))
  window.latchShell = shell
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    act(() => {
      root.render(
        createElement(ComputerChip, {
          snapshot,
          view,
          connection: 'connected',
          transport: 'host.sock',
          links: {},
          trigger: (props, here) => createElement('button', { ...props, 'data-trigger': '' }, here.title),
        }),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button[data-trigger]')!
    act(() => trigger.click())
    const target = container.querySelector<HTMLButtonElement>(`[data-computer-row="${remoteId}"] > button`)!
    act(() => target.click())
    act(() => target.click())
    expect(open).toHaveBeenCalledExactlyOnceWith(remoteId)
    expect(target.textContent).toContain('正在打开')
    expect(target.getAttribute('aria-disabled')).toBe('true')

    await act(async () => respond({ ok: false, error: 'offline', message: '' }))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法连接到这台电脑')
    expect(target.getAttribute('aria-disabled')).toBeNull()

    await act(async () => target.click())
    expect(open).toHaveBeenCalledTimes(2)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('names the computer on stage, switches back in place and opens that computer in a window of its own', () => {
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  const open = vi.fn(async () => ({ ok: true }) as const)
  const onSwitch = vi.fn()
  const onOpenWindow = vi.fn()
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => view, subscribe: () => () => {}, open },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(max-width:'),
    addEventListener() {},
    removeEventListener() {},
  }))
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    act(() => {
      root.render(
        createElement(ComputerChip, {
          snapshot,
          view,
          stageHostId: remoteId,
          connection: 'connected',
          transport: 'host.sock',
          links: {},
          onSwitch,
          onOpenWindow,
          trigger: (props, here) => createElement('button', { ...props, 'data-trigger': '' }, here.name),
        }),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button[data-trigger]')!
    expect(trigger.textContent).toBe('build-mini')
    act(() => trigger.click())
    const localRow = container.querySelector<HTMLButtonElement>(`[data-computer-row="${localId}"] > button`)!
    expect(localRow).toBeTruthy()
    act(() => localRow.click())
    expect(onSwitch).toHaveBeenCalledExactlyOnceWith(localId)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    act(() => trigger.click())
    const separate = [...container.querySelectorAll<HTMLButtonElement>('.computer-pop button')].find(
      button => button.textContent === '在单独窗口打开',
    )!
    act(() => separate.click())
    expect(onOpenWindow).toHaveBeenCalledExactlyOnceWith(remoteId)
    expect(open).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('shows every paired computer with status, quick new session, in-window switching, and ⌘+click separate window', () => {
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  const idleRemoteId = 'c'.repeat(52)
  const offlineRemoteId = 'd'.repeat(52)
  const multiView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'build-mini',
        local: false,
        state: 'online',
        waiting: [{ hostId: remoteId, taskId: 'task-1', title: '审批部署', kind: 'approval', since: '2026-12-18T00:00:00.000Z' }],
        sessions: [
          {
            taskId: 'task-1',
            title: '审批部署',
            status: 'waiting',
            updatedAt: '2026-12-18T00:00:00.000Z',
            project: { id: 'p1', name: '后端服务' },
          },
        ],
      },
      { hostId: idleRemoteId, name: 'gpu-box', local: false, state: 'online', sessions: [] },
      { hostId: offlineRemoteId, name: 'old-air', local: false, state: 'offline', sessions: [] },
    ],
  }
  const open = vi.fn(async () => ({ ok: true }) as const)
  const onOpenSession = vi.fn()
  const onStartOnComputer = vi.fn()
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => multiView, subscribe: () => () => {}, open },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const onSelectLocal = vi.fn()
  const onNewLocal = vi.fn()
  try {
    const lists = otherComputerLists(multiView, localId)
    expect(lists.map(list => list.hostId)).toEqual([remoteId, idleRemoteId, offlineRemoteId])
    const waiting = otherWaiting(multiView, localId)
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement(LocalComputerBar, {
            name: 'studio',
            connection: 'connected',
            active: false,
            onSelect: onSelectLocal,
            onNew: onNewLocal,
          }),
          createElement(OtherComputersWaiting, {
            sharedShelf: true,
            others: waiting,
            now: Date.parse('2026-12-18T00:05:00.000Z'),
            onOpenSession,
          }),
          createElement(OtherComputersSessions, {
            lists,
            now: Date.parse('2026-12-18T00:05:00.000Z'),
            folded: new Set<string>(),
            onFold: () => {},
            activeHostId: remoteId,
            activeRemoteSession: { hostId: remoteId, taskId: 'task-1' },
            onOpenSession,
            onStartOnComputer,
          }),
        ),
      )
    })

    // Local computer bar returns to this Mac and starts local session.
    act(() => container.querySelector<HTMLButtonElement>('.local-computer-select')!.click())
    expect(onSelectLocal).toHaveBeenCalledTimes(1)
    act(() => container.querySelector<HTMLButtonElement>('[data-local-computer] .ui-icon-button')!.click())
    expect(onNewLocal).toHaveBeenCalledTimes(1)

    expect(container.querySelector('[data-other-computers] .other-computers-label')?.textContent).toBe('其他电脑')
    // Waiting item switches in-window on click and opens separate window on ⌘+click.
    const waitButton = container.querySelector<HTMLButtonElement>('[data-attention-task="task-1"]')!
    act(() => waitButton.click())
    expect(onOpenSession).toHaveBeenLastCalledWith(remoteId, 'task-1', false)
    act(() => waitButton.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    expect(onOpenSession).toHaveBeenLastCalledWith(remoteId, 'task-1', true)

    // Active computer shelf, active session row, online empty computer + quick new session, and offline stale computer.
    const activeShelf = container.querySelector<HTMLElement>(`[data-other-computer="${remoteId}"]`)!
    expect(activeShelf.hasAttribute('data-active')).toBe(true)
    const sessionButton = activeShelf.querySelector<HTMLButtonElement>('[data-other-task="task-1"]')!
    expect(sessionButton.getAttribute('aria-current')).toBe('page')
    onOpenSession.mockClear()
    act(() => sessionButton.click())
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(remoteId, 'task-1', false)
    act(() => sessionButton.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    expect(onOpenSession).toHaveBeenLastCalledWith(remoteId, 'task-1', true)
    expect(open).not.toHaveBeenCalled()

    const idleShelf = container.querySelector<HTMLElement>(`[data-other-computer="${idleRemoteId}"]`)!
    expect(idleShelf.textContent).toContain('gpu-box')
    // Online is the quiet default: the row draws no word for it.
    expect(idleShelf.querySelector('.other-computer-state')).toBeNull()
    const quickNew = idleShelf.querySelector<HTMLButtonElement>(`[data-other-new="${idleRemoteId}"]`)!
    act(() => quickNew.click())
    expect(onStartOnComputer).toHaveBeenCalledOnce()
    expect(onStartOnComputer.mock.lastCall![0]).toBe(idleRemoteId)

    const offlineShelf = container.querySelector<HTMLElement>(`[data-other-computer="${offlineRemoteId}"]`)!
    expect(offlineShelf.hasAttribute('data-stale')).toBe(true)
    expect(offlineShelf.querySelector('.other-computer-state')).not.toBeNull()
    expect(offlineShelf.querySelector(`[data-other-new="${offlineRemoteId}"]`)).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('renders a symmetric 3-level Device → Project → Session tree with device/project folding and flat computer layout', () => {
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  const multiView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'build-mini',
        local: false,
        state: 'online',
        sessions: [
          {
            taskId: 'task-1',
            title: '审批部署',
            status: 'waiting',
            mark: 'codex',
            updatedAt: '2026-12-18T00:00:00.000Z',
            project: { id: 'p1', name: '后端服务' },
          },
          {
            taskId: 'task-2',
            title: '日常同步',
            status: 'idle',
            updatedAt: '2026-12-18T00:01:00.000Z',
          },
        ],
        projects: [{ id: 'p1', name: '后端服务', waiting: 1 }],
      },
    ],
  }
  const open = vi.fn(async () => ({ ok: true }) as const)
  const onSwitchComputer = vi.fn()
  const onFold = vi.fn()
  const onFoldLocal = vi.fn()
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => multiView, subscribe: () => () => {}, open },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    const lists = otherComputerLists(multiView, localId)
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement(
            LocalComputerBar,
            {
              name: 'studio',
              connection: 'connected',
              active: true,
              folded: false,
              onFold: onFoldLocal,
              count: 1,
              onSelect: () => {},
              onNew: () => {},
            },
            createElement('div', { 'data-local-child': '' }, 'local-project'),
          ),
          createElement(OtherComputersSessions, {
            lists,
            now: Date.parse('2026-12-18T00:05:00.000Z'),
            folded: new Set<string>(),
            onFold,
            layout: 'project',
            activeHostId: localId,
            onSwitchComputer,
          }),
        ),
      )
    })

    // Level 1: both local and remote devices have fold buttons; clicking remote device title switches in-window (⌘+click separate window).
    act(() => container.querySelector<HTMLButtonElement>('[data-local-computer] .device-fold')!.click())
    expect(onFoldLocal).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-local-child]')).toBeTruthy()

    const remoteSection = container.querySelector<HTMLElement>(`[data-other-computer="${remoteId}"]`)!
    act(() => remoteSection.querySelector<HTMLButtonElement>('.device-fold')!.click())
    expect(onFold).toHaveBeenLastCalledWith(`computer:${remoteId}`)

    const remoteSelect = remoteSection.querySelector<HTMLButtonElement>('.device-select')!
    act(() => remoteSelect.click())
    expect(onSwitchComputer).toHaveBeenCalledExactlyOnceWith(remoteId)
    expect(open).not.toHaveBeenCalled()
    act(() => remoteSelect.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    expect(open).toHaveBeenCalledExactlyOnceWith(remoteId)

    // Level 2: remote projects are collapsible shelves led by their fold, with nested Level-3 sessions.
    const projectNode = remoteSection.querySelector<HTMLElement>('[data-other-project="p1"]')!
    expect(projectNode.querySelector('.shelf-head svg')!.classList).toContain('shelf-chevron')
    // Remote rows keep the Harness and activity in one slot, with the state in words for a screen reader.
    expect(projectNode.querySelector('.session-lead .state-mark[data-state="waiting"]')).toBeTruthy()
    expect(projectNode.querySelector('.shelf-number')!.textContent).toBe('1')
    expect(projectNode.querySelector('.session-lead img')?.getAttribute('src')).toContain('codex')
    expect(projectNode.querySelector('[data-other-task="task-1"] .sr-only')!.textContent).toContain('需要你')
    act(() => projectNode.querySelector<HTMLButtonElement>('.other-project-toggle')!.click())
    expect(onFold).toHaveBeenLastCalledWith(`computer:${remoteId}:project:p1`)

    // Computer layout flattens remote projects directly under the Level-1 device.
    act(() => {
      root.render(
        createElement(OtherComputersSessions, {
          lists,
          now: Date.parse('2026-12-18T00:05:00.000Z'),
          folded: new Set<string>(),
          onFold,
          layout: 'computer',
          activeHostId: localId,
        }),
      )
    })
    expect(container.querySelectorAll('[data-other-project]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-other-task]')).toHaveLength(2)
    expect(container.querySelector('[data-other-task="task-1"] .session-lead img')?.getAttribute('src')).toContain('codex')
    expect(container.querySelector('[data-other-task="task-2"] .session-lead .ui-tile[data-glyph]')).toBeTruthy()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('says of a folded project elsewhere what 「需要你」 holds of its sessions, and rings only while something runs', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => ({ computers: [] }), subscribe: () => () => {}, open: async () => ({ ok: true }) as const },
  }
  const remoteId = 'mac-list'
  const row = (taskId: string, status: 'waiting' | 'failed' | 'running') => ({
    taskId,
    title: taskId,
    status,
    updatedAt: '2026-12-18T00:00:00.000Z',
    project: { id: 'p1', name: 'api' },
  })
  const key = JSON.stringify([remoteId, 'work', 'job'])
  const job = {
    key,
    hostId: remoteId,
    kind: 'work',
    itemId: 'job',
    spaces: ['code'],
    projects: ['p1'],
    agents: [],
    sessions: ['one', 'two'],
    requests: 1,
    notification: { kind: 'failed' },
    notices: [],
  } as unknown as NeedsYouItem
  const draw = (sessions: ReturnType<typeof row>[], all: NeedsYouItem[]) => {
    const view = {
      computers: [{ hostId: remoteId, name: 'mini', local: false, state: 'online', sessions, projects: [{ id: 'p1', name: 'api' }] }],
    } as unknown as ComputersView
    const box = document.createElement('div')
    const root = createRoot(box)
    act(() =>
      root.render(
        createElement(
          NeedsYouContext.Provider,
          { value: { all, here: [] } },
          createElement(OtherComputersSessions, {
            lists: otherComputerLists(view, 'here', all, new Set([remoteId])),
            now: 0,
            folded: new Set([`computer:${remoteId}:project:p1`]),
            onFold: () => {},
            layout: 'project',
          }),
        ),
      ),
    )
    const head = box.querySelector('[data-other-project="p1"] .shelf-head')!
    const said = {
      words: head.querySelector('.shelf-toggle')!.getAttribute('aria-description'),
      jump: head.querySelector('.shelf-jump')?.getAttribute('aria-label'),
      mark: head.querySelector<HTMLElement>('.row-end .state-mark')?.dataset.state,
    }
    act(() => root.unmount())
    return said
  }
  // Two failed conversations of one 待办 are one thing; the third failure has left the list.
  expect(draw([row('one', 'failed'), row('two', 'failed'), row('old', 'failed')], [job])).toEqual({
    words: '1 项需要你 · 1 个失败',
    jump: 'api · 1 个失败',
    mark: 'failed',
  })
  expect(draw([row('old', 'failed'), row('busy', 'running')], [])).toEqual({
    words: '1 个失败 · 1 个运行中',
    jump: undefined,
    mark: 'running',
  })
  expect(draw([row('old', 'failed')], []).mark).toBe('failed')
  delete window.latchShell
  vi.unstubAllGlobals()
})

function OpenedMark({ summary }: { summary: TaskSummary }) {
  useOpenedMark(summary, true, true)
  return null
}

it('marks a failure opened once, and only while the page is visible', async () => {
  const summary: TaskSummary = {
    id: 'session',
    harnessId: 'standard',
    title: 'Test failure',
    status: 'failed',
    updatedAt: '',
    board: { group: 'attention', reason: 'failed', settle: 'run-1' },
  }
  const receive = vi.fn(async () => Response.json({ summary }))
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', receive)
  const root = createRoot(document.createElement('div'))
  const look = (state: 'visible' | 'hidden') =>
    act(async () => {
      visible.mockReturnValue(state)
      document.dispatchEvent(new Event('visibilitychange'))
    })
  try {
    await act(async () => root.render(createElement(OpenedMark, { summary })))
    expect(receive).not.toHaveBeenCalled()
    await look('visible')
    expect(receive).toHaveBeenCalledExactlyOnceWith(
      '/link/api/tasks/session/attend',
      expect.objectContaining({ method: 'POST', body: '{"settle":"run-1","opened":true}' }),
    )
    await look('hidden')
    await look('visible')
    expect(receive).toHaveBeenCalledTimes(1)
  } finally {
    act(() => root.unmount())
    visible.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('orders remote computers and remote projects locally while keeping 无项目 last and cutting projects at 5 sessions', () => {
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  const secondRemoteId = 'c'.repeat(52)
  const sessions = Array.from({ length: REMOTE_SHELF_LIMIT + 2 }, (_, index) => ({
    taskId: `t-${index + 1}`,
    title: `任务 ${index + 1}`,
    status: (index === REMOTE_SHELF_LIMIT ? 'waiting' : 'idle') as 'waiting' | 'idle',
    updatedAt: `2026-12-18T00:${String(20 - index).padStart(2, '0')}:00.000Z`,
    project: { id: 'p1', name: '项目甲' },
  }))
  const multiView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'alpha-box',
        local: false,
        state: 'online',
        sessions: [
          ...sessions,
          {
            taskId: 'p2-t1',
            title: '乙项目会话',
            status: 'idle',
            updatedAt: '2026-12-18T00:00:00.000Z',
            project: { id: 'p2', name: '项目乙' },
          },
          { taskId: 'none-t1', title: '零散会话', status: 'idle', updatedAt: '2026-12-18T00:00:00.000Z' },
        ],
      },
      { hostId: secondRemoteId, name: 'beta-box', local: false, state: 'online', sessions: [] },
    ],
  }

  const ordered = orderComputerLists(otherComputerLists(multiView, localId), [secondRemoteId], {
    [remoteId]: ['p2', 'p1'],
  })
  expect(ordered.map(list => list.hostId)).toEqual([secondRemoteId, remoteId])
  expect(ordered[1]!.projects.map(project => project.id)).toEqual(['p2', 'p1', null])

  const cutDefault = cutRemoteSessions(sessions)
  expect(cutDefault.head.map(item => item.taskId)).toEqual(['t-1', 't-2', 't-3', 't-4', 't-5'])
  expect(cutDefault.rest.map(item => item.taskId)).toEqual(['t-6', 't-7'])
  const cutActive = cutRemoteSessions(sessions, 't-7')
  expect(cutActive.head.map(item => item.taskId)).toEqual(['t-1', 't-2', 't-3', 't-4', 't-5', 't-7'])
  expect(cutActive.rest.map(item => item.taskId)).toEqual(['t-6'])

  const onFold = vi.fn()
  const onReorderComputers = vi.fn()
  const onReorderRemoteProjects = vi.fn()
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => multiView, subscribe: () => () => {}, open: async () => ({ ok: true }) },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    const render = (folded: Set<string>, activeRemoteSession?: { hostId: string; taskId: string }) => {
      act(() => {
        root.render(
          createElement(
            'nav',
            { className: 'session-list' },
            createElement(OtherComputersSessions, {
              lists: ordered,
              now: Date.parse('2026-12-18T00:10:00.000Z'),
              folded,
              onFold,
              layout: 'project',
              limited: true,
              activeHostId: activeRemoteSession ? activeRemoteSession.hostId : localId,
              activeRemoteSession,
              onReorderComputers,
              onReorderRemoteProjects,
            }),
          ),
        )
      })
    }

    // Folded remote computer mounts lazily: zero remote project or session nodes exist in the DOM.
    render(new Set([`computer:${remoteId}`]))
    expect(container.querySelector(`[data-other-computer="${remoteId}"] [data-other-project]`)).toBeNull()

    // Unfolded: project p1 cuts at 5 rows and mounts extra rows lazily behind 展开显示 with a waiting mark.
    render(new Set())
    const p1Node = container.querySelector<HTMLElement>(`[data-other-computer="${remoteId}"] [data-other-project="p1"]`)!
    expect(p1Node.querySelectorAll('[data-other-task]')).toHaveLength(REMOTE_SHELF_LIMIT)
    expect(p1Node.querySelector('[data-other-task="t-6"]')).toBeNull()
    const moreButton = p1Node.querySelector<HTMLButtonElement>('.other-session-more')!
    expect(moreButton.textContent).toContain('展开显示')
    expect(moreButton.querySelector('.state-mark[data-state="waiting"]')).toBeTruthy()
    act(() => moreButton.click())
    expect(onFold).toHaveBeenLastCalledWith(`more:computer:${remoteId}:project:p1`)

    // Active remote session past the 5-row cut stays visible without expanding.
    render(new Set(), { hostId: remoteId, taskId: 't-7' })
    expect(container.querySelector(`[data-other-computer="${remoteId}"] [data-other-task="t-7"]`)).toBeTruthy()

    // Expanding 展开显示 mounts the remaining rows lazily and changes the button to 收起.
    render(new Set([`more:computer:${remoteId}:project:p1`]))
    expect(container.querySelectorAll(`[data-other-computer="${remoteId}"] [data-other-project="p1"] [data-other-task]`)).toHaveLength(
      REMOTE_SHELF_LIMIT + 2,
    )
    expect(container.querySelector('.other-session-more')?.textContent).toContain('收起')

    // Alt+ArrowDown reorders remote computers and named remote projects; 无项目 has no reorder grip.
    const firstComputerButton = container.querySelector<HTMLButtonElement>(`[data-other-computer="${secondRemoteId}"] .device-select`)!
    expect(firstComputerButton.querySelector('.project-grip')).toBeTruthy()
    act(() => {
      firstComputerButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
    })
    expect(onReorderComputers).toHaveBeenCalledExactlyOnceWith([remoteId, secondRemoteId])

    const firstProjectToggle = container.querySelector<HTMLButtonElement>(
      `[data-other-computer="${remoteId}"] [data-other-project="p2"] .other-project-toggle`,
    )!
    expect(firstProjectToggle.parentElement!.querySelector('.project-grip')).toBeTruthy()
    act(() => {
      firstProjectToggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
    })
    expect(onReorderRemoteProjects).toHaveBeenCalledExactlyOnceWith(remoteId, ['p1', 'p2'])

    const noneProject = container.querySelector<HTMLElement>(`[data-other-computer="${remoteId}"] [data-other-project=""]`)!
    expect(noneProject.querySelector('.project-grip')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('reorders local projects nested inside .device-body by pointer drag and keyboard with a stable reorder handle', () => {
  const saved = vi.fn()
  const seenHandles: Array<ProjectReorder> = []
  function NestedLocalProjects({ ids, tick }: { ids: string[]; tick: number }) {
    const reorder = useProjectReorder(ids, saved)
    seenHandles.push(reorder)
    return createElement(
      'nav',
      { className: 'session-list', 'data-tick': String(tick) },
      createElement(
        'section',
        { className: 'device-section local-computer-bar' },
        createElement(
          'div',
          { className: 'device-body' },
          ids.map(id =>
            createElement(
              'section',
              { key: id, className: 'session-group', 'data-shelf': `project:${id}` },
              createElement(
                'div',
                { className: 'shelf-head' },
                createElement(
                  'button',
                  { type: 'button', className: 'shelf-toggle', ...reorder },
                  createElement('span', { className: 'project-grip' }, 'F'),
                  id,
                ),
              ),
            ),
          ),
        ),
      ),
    )
  }

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    act(() => root.render(createElement(NestedLocalProjects, { ids: ['p1', 'p2'], tick: 1 })))
    act(() => root.render(createElement(NestedLocalProjects, { ids: ['p1', 'p2'], tick: 2 })))
    // Reorder handle stays referentially stable across parent re-renders so React.memo children stay warm.
    expect(seenHandles[0]).toBeDefined()
    expect(seenHandles[1]).toBe(seenHandles[0])

    const list = container.querySelector<HTMLElement>('.session-list')!
    const shelves = [...container.querySelectorAll<HTMLElement>('.session-group[data-shelf^="project:"]')]
    const firstButton = shelves[0]!.querySelector<HTMLButtonElement>('.shelf-toggle')!
    // Keyboard Alt+ArrowDown works inside .device-body.
    act(() => {
      firstButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
    })
    expect(saved).toHaveBeenCalledExactlyOnceWith(['p2', 'p1'])
    saved.mockClear()

    // Pointer drag inside .device-body queries siblings from source.parentElement rather than .session-list > :scope.
    list.getBoundingClientRect = () => new DOMRect(0, 0, 260, 400)
    shelves[0]!.getBoundingClientRect = () => new DOMRect(0, 40, 240, 60)
    shelves[0]!.firstElementChild!.getBoundingClientRect = () => new DOMRect(0, 40, 240, 26)
    shelves[1]!.getBoundingClientRect = () => new DOMRect(0, 110, 240, 60)
    shelves[1]!.firstElementChild!.getBoundingClientRect = () => new DOMRect(0, 110, 240, 26)
    firstButton.setPointerCapture = () => {}
    firstButton.hasPointerCapture = () => false
    firstButton.releasePointerCapture = () => {}
    act(() => {
      firstButton.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 40, clientY: 50 }),
      )
      firstButton.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 40, clientY: 140 }),
      )
      firstButton.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 40, clientY: 140 }),
      )
    })
    expect(saved).toHaveBeenCalledExactlyOnceWith(['p2', 'p1'])
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('appends paginated older remote sessions without overwriting previous pages', async () => {
  const olderSessions = vi
    .fn()
    .mockResolvedValueOnce({
      items: [
        { taskId: 'older-1', title: 'Older One', status: 'idle', updatedAt: '2026-12-20T00:00:00Z' },
        { taskId: 'older-2', title: 'Older Two', status: 'idle', updatedAt: '2026-12-19T00:00:00Z' },
      ],
      hasMore: true,
    })
    .mockResolvedValueOnce({
      items: [
        { taskId: 'older-2', title: 'Older Two', status: 'idle', updatedAt: '2026-12-19T00:00:00Z' },
        { taskId: 'older-3', title: 'Older Three', status: 'idle', updatedAt: '2026-12-18T00:00:00Z' },
      ],
      hasMore: false,
    })
  const remoteView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'linux-dev',
        local: false,
        state: 'online',
        directoryVersion: 1,
        hasMoreSessions: true,
        sessions: [{ taskId: 'latest-1', title: 'Latest', status: 'idle', updatedAt: '2026-12-21T00:00:00Z' }],
      },
    ],
  }
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => remoteView,
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      olderSessions,
    },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    act(() => {
      root.render(
        createElement(OtherComputersSessions, {
          lists: otherComputerLists(remoteView, localId),
          folded: new Set<string>(),
          onFold: () => {},
          now: Date.parse('2026-12-21T01:00:00Z'),
          onOpenSession: vi.fn(),
        }),
      )
    })
    const moreBtn = () => container.querySelector<HTMLButtonElement>('button[data-other-more]')
    await act(async () => moreBtn()?.click())
    expect(olderSessions).toHaveBeenLastCalledWith(remoteId, 'latest-1')
    expect(container.textContent).toContain('Older One')
    expect(container.textContent).toContain('Older Two')

    await act(async () => moreBtn()?.click())
    expect(olderSessions).toHaveBeenLastCalledWith(remoteId, 'older-2')
    expect(container.textContent).toContain('Older One')
    expect(container.textContent).toContain('Older Two')
    expect(container.textContent).toContain('Older Three')
    // Duplicate older-2 returned by page 2 is deduplicated.
    expect(container.querySelectorAll('.other-computer-flat > li')).toHaveLength(3)
    expect(moreBtn()).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('projects pinned remote Agents into unified pinned items and renders monogram fallback when avatar is absent', () => {
  const keys = [`${remoteId}:agent-1`]
  const feed = buildRemoteFeedItems(
    [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'gpu-box',
        local: false,
        state: 'online',
        agents: [
          {
            id: 'agent-1',
            name: 'Builder',
            available: true,
            status: 'running',
            updatedAt: '2026-12-21T03:00:00Z',
            lastReplyAt: '2026-12-21T03:00:00Z',
          },
        ],
      },
    ],
    [],
    keys,
    {},
    '2026-12-21T00:00:00Z',
    undefined,
  )
  const pinned = buildRemotePinnedItems(feed, keys)
  expect(pinned).toHaveLength(1)
  expect(pinned[0]).toBe(feed[0])
  expect(pinned[0]).toMatchObject({
    kind: 'agent',
    key: `remote:${remoteId}:agent-1`,
    title: 'Builder',
    state: 'running',
    unread: true,
    remoteComputer: { hostId: remoteId, name: 'gpu-box', live: true, itemId: 'agent-1' },
  })

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    act(() => {
      root.render(createElement(RemoteAgentAvatar, { agent: { name: 'Builder' }, size: 22, state: 'idle' }))
    })
    const monogram = container.querySelector('.remote-agent-monogram')
    expect(monogram?.textContent).toBe('B')
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('preserves mounted SSH terminal tabs without calling close when resizing between dock and dialog layouts', () => {
  const close = vi.fn(async () => ({ ok: true }) as const)
  const api = {
    subscribe: () => () => {},
    show: async () => ({ ok: true }) as const,
    start: async () => ({ ok: true }) as const,
    input: async () => ({ ok: true }) as const,
    size: async () => ({ ok: true }) as const,
    ack: async () => ({ ok: true }) as const,
    close,
    ports: async () => ({ ok: true as const, ports: [] }),
  }
  const computer = {
    hostId: remoteId,
    name: 'linux-dev',
    local: false,
    state: 'online' as const,
    sshTarget: 'linux-dev',
    sshAllowed: true as const,
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    const dock = { left: 260, right: 0, bottom: 26, height: 280, onResizeHeight: () => {} }
    act(() => {
      root.render(createElement(SshToolsDialog, { computer, api, open: true, dock, onClose: () => {} }))
    })
    const panelWide = container.querySelector('[data-ssh-tools-panel]')
    expect(container.querySelector('.ssh-tools')?.getAttribute('data-mode')).toBe('dock')
    // Resize to narrow viewport (dock -> undefined): the exact same DOM node & terminal subtree stay mounted.
    act(() => {
      root.render(createElement(SshToolsDialog, { computer, api, open: true, dock: undefined, onClose: () => {} }))
    })
    expect(container.querySelector('.ssh-tools')?.getAttribute('data-mode')).toBe('dialog')
    expect(container.querySelector('[data-ssh-tools-panel]')).toBe(panelWide)
    // Resize back to wide viewport (undefined -> dock): still the exact same mounted instance and zero close calls.
    act(() => {
      root.render(createElement(SshToolsDialog, { computer, api, open: true, dock, onClose: () => {} }))
    })
    expect(container.querySelector('.ssh-tools')?.getAttribute('data-mode')).toBe('dock')
    expect(container.querySelector('[data-ssh-tools-panel]')).toBe(panelWide)
    expect(close).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('keeps pinned remote Agents and Rooms in the timeline and shares status with the shortcut', () => {
  const feed = buildRemoteFeedItems(
    [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'build-bravo',
        local: false,
        state: 'online',
        canRun: true,
        agents: [
          {
            id: 'agt_1',
            name: '云端执行助手',
            available: true,
            status: 'idle',
            updatedAt: '2026-12-21T02:00:00Z',
            lastReplyAt: '2026-12-21T02:00:00Z',
          },
          {
            id: 'agt_2',
            name: '已置顶助手',
            available: true,
            status: 'running',
            updatedAt: '2026-12-21T03:00:00Z',
          },
        ],
        rooms: [
          {
            id: 'rm_1',
            title: '云端讨论',
            status: 'waiting',
            updatedAt: '2026-12-21T04:00:00Z',
            lastReplyAt: '2026-12-21T04:00:00Z',
          },
        ],
      },
    ],
    [remoteId],
    [`${remoteId}:agt_2`],
    {},
    '2026-12-21T00:00:00Z',
    undefined,
  )
  expect(feed.map(item => item.key)).toEqual([`remote:${remoteId}:rm_1`, `remote:${remoteId}:agt_2`, `remote:${remoteId}:agt_1`])
  expect(feed[1]).toMatchObject({ title: '已置顶助手', state: 'running', pinnedAt: '1' })
  expect(feed[0]).toMatchObject({
    kind: 'room',
    title: '云端讨论',
    state: 'waiting',
    previewTone: 'waiting',
    unread: true,
    remoteComputer: { hostId: remoteId, name: 'build-bravo', live: true, itemId: 'rm_1', canRun: true },
  })
  expect(feed[2]).toMatchObject({
    kind: 'agent',
    title: '云端执行助手',
    state: 'idle',
    remoteComputer: { hostId: remoteId, name: 'build-bravo', live: true, itemId: 'agt_1', available: true },
  })
})

it('preserves pending handoff requestId and locked offline target across Esc/unmount, blocks removed projects, and renders honest Agent receipts', async () => {
  const secondRemoteId = 'c'.repeat(52)
  const agentId = 'agt_12345678-1234-1234-1234-123456789abc'
  const fullSha = 'a1b2c3d000000000000000000000000000000000'
  clearPendingCloudHandoff('sess-local-1')
  const inspectCloudHandoff = vi.fn(async (hostId: string) => ({
    ok: true as const,
    hostId,
    canRun: true,
    harnesses: [{ id: 'codex', name: 'Codex', available: true }],
    defaultHarnessId: 'codex',
    workspaces: [
      {
        id: 'proj-1',
        name: 'latch',
        repoKeys: ['github.com/org/latch'],
        branch: 'main',
        commit: 'a1b2c3d',
        fullCommit: fullSha,
        folders: [
          { id: 'fld-1', name: 'latch', repoKeys: ['github.com/org/latch'], branch: 'main', commit: 'a1b2c3d', fullCommit: fullSha },
        ],
      },
    ],
    sourceRepoKeys: ['github.com/org/latch'],
    agents: [{ id: agentId, name: 'Linux 研发助手' }],
    canDeliverAgent: true,
    reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false },
  }))
  const cloudHandoff = vi
    .fn()
    .mockResolvedValueOnce({ ok: false as const, error: 'handoff-unknown', message: '结果未知', unknown: true })
    .mockResolvedValueOnce({
      ok: true as const,
      hostId: remoteId,
      mode: 'agent' as const,
      agentId,
      sessionId: 'sess-remote-agent',
      status: 'failed' as const,
      failure: '远端审批已拒绝',
    })

  const makeShell = (computers: ComputersView['computers']): ShellState =>
    ({
      selectedId: 'sess-local-1',
      route: { entry: 'sessions', start: false },
      board: null,
      layer: false,
      summary: { id: 'sess-local-1', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '', workspaceId: 'local-proj' },
      current: {
        summary: { id: 'sess-local-1', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '', workspaceId: 'local-proj' },
        messages: [{ id: 'm1', role: 'user', text: '继续完成任务', createdAt: '' }],
      },
      choice: { workspaceId: 'local-proj', harnessId: 'codex' },
      catalog: { workspaces: [{ id: 'local-proj', name: 'latch' }] },
      desktopComputers: { computers },
    }) as unknown as ShellState

  const onlineComputers: ComputersView['computers'] = [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    {
      hostId: remoteId,
      name: 'linux-a',
      local: false,
      state: 'online',
      canRun: true,
      projects: [{ id: 'proj-1', name: 'latch' }],
    },
    {
      hostId: secondRemoteId,
      name: 'linux-b',
      local: false,
      state: 'online',
      canRun: true,
      projects: [],
    },
  ]

  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers: onlineComputers }),
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      inspectCloudHandoff,
      cloudHandoff,
    },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    // 1. Mount and inspect: project proj-1 is uniquely matched.
    await act(async () => {
      root.render(handoffDialog(makeShell(onlineComputers)))
    })
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '我编辑好的交接正文')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // 2. If proj-1 is deleted from the remote computer directory, Submit is disabled while edited brief stays intact.
    const removedProjectComputers = onlineComputers.map(c => (c.hostId === remoteId ? { ...c, projects: [] } : c))
    await act(async () => {
      root.render(handoffDialog(makeShell(removedProjectComputers)))
    })
    expect(container.textContent).toContain('所选项目已从接手的电脑移除')
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('我编辑好的交接正文')
    const submitWhenRemoved = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('交给其他电脑'))!
    expect(submitWhenRemoved.getAttribute('aria-disabled')).toBe('true')
    act(() => submitWhenRemoved.click())
    expect(cloudHandoff).not.toHaveBeenCalled()
    act(() => [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Agent 接手'))!.click())
    expect(container.textContent).not.toContain('所选项目已从接手的电脑移除')
    expect(submitWhenRemoved.getAttribute('aria-disabled')).not.toBe('true')
    act(() => [...container.querySelectorAll('button')].find(b => b.textContent?.includes('代码会话'))!.click())

    // Restore proj-1 and submit -> returns unknown, storing pending request outside dialog state.
    await act(async () => {
      root.render(handoffDialog(makeShell(onlineComputers)))
    })
    const submitBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('交给其他电脑'))!
    await act(async () => {
      submitBtn.click()
    })
    expect(cloudHandoff).toHaveBeenCalledTimes(1)
    const firstArg = cloudHandoff.mock.calls[0]![0] as Record<string, unknown>
    expect(firstArg).not.toHaveProperty('title')
    const saved = getPendingCloudHandoff('sess-local-1')
    expect(saved?.requestId).toBe(firstArg.requestId)
    expect(saved?.hostId).toBe(remoteId)

    // 3. Unmount (simulating Esc/close) and remount while linux-a is OFFLINE and linux-b is ONLINE:
    // MUST stay locked on linux-a with original requestId (never fall back to linux-b or lose pending).
    act(() => root.render(null))
    const offlineTargetComputers = onlineComputers.map(c => (c.hostId === remoteId ? { ...c, state: 'offline' as const } : c))
    await act(async () => {
      root.render(handoffDialog(makeShell(offlineTargetComputers)))
    })
    expect(container.textContent).toContain('linux-a')
    expect(container.textContent).toContain('已保留原请求号和目标绑定')
    expect(container.textContent).toContain('不会停止那边的任务')
    expect(getPendingCloudHandoff('sess-local-1')?.requestId).toBe(firstArg.requestId)

    // 4. Click "放弃" to explicitly clear pending state.
    const discardBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '放弃')!
    act(() => discardBtn.click())
    expect(container.textContent).toContain('那台电脑上的任务可能仍在运行')
    expect(getPendingCloudHandoff('sess-local-1')?.requestId).toBe(firstArg.requestId)
    act(() => [...container.querySelectorAll('button')].find(b => b.textContent === '确认放弃')!.click())
    expect(getPendingCloudHandoff('sess-local-1')).toBeUndefined()

    // 5. Switch to Agent mode and receive a `failed` receipt -> MUST show failure card (never green success title).
    await act(async () => {
      root.render(handoffDialog(makeShell(onlineComputers)))
    })
    const agentModeBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Agent 接手'))!
    act(() => agentModeBtn.click())
    const submitAgentBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('交给其他电脑'))!
    await act(async () => {
      submitAgentBtn.click()
    })
    expect(container.textContent).toContain('那位 Agent 执行未成功')
    expect(container.textContent).toContain('远端审批已拒绝')
    expect(container.textContent).not.toContain('接手的电脑已接收交接任务')
  } finally {
    act(() => root.unmount())
    clearPendingCloudHandoff('sess-local-1')
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('traps Tab/Shift+Tab focus, ignores Escape from xterm input, and restores opener focus in narrow SshToolsDialog mode', () => {
  const api = {
    subscribe: () => () => {},
    show: async () => ({ ok: true }) as const,
    start: async () => ({ ok: true }) as const,
    input: async () => ({ ok: true }) as const,
    size: async () => ({ ok: true }) as const,
    ack: async () => ({ ok: true }) as const,
    close: async () => ({ ok: true }) as const,
    ports: async () => ({ ok: true as const, ports: [] }),
  }
  const computer = {
    hostId: remoteId,
    name: 'linux-dev',
    local: false,
    state: 'online' as const,
    sshTarget: 'linux-dev',
    sshAllowed: true as const,
  }
  const onClose = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const opener = document.body.appendChild(document.createElement('button'))
  opener.textContent = 'Open Terminal'
  opener.focus()
  const root = createRoot(container)
  try {
    act(() => {
      root.render(createElement(SshToolsDialog, { computer, api, open: true, dock: undefined, onClose }))
    })
    const surface = container.querySelector<HTMLElement>('.ssh-tools-surface')!
    expect(container.querySelector('.ssh-tools')?.getAttribute('data-mode')).toBe('dialog')
    const focusables = [
      ...surface.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter(el => !el.hasAttribute('hidden') && !el.closest('[hidden]'))
    expect(focusables.length).toBeGreaterThanOrEqual(2)
    // Opening in dialog mode moves focus inside the dialog surface.
    expect(surface.contains(document.activeElement)).toBe(true)

    // Tab on the last focusable wraps to the first.
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    act(() => {
      last.focus()
      last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(first)

    // Shift+Tab on the first focusable wraps to the last.
    act(() => {
      first.focus()
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(last)

    // Escape originating from `.xterm-helper-textarea` does NOT close the dialog.
    const xtermInput = document.createElement('textarea')
    xtermInput.className = 'xterm-helper-textarea'
    surface.appendChild(xtermInput)
    act(() => {
      xtermInput.focus()
      xtermInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).not.toHaveBeenCalled()
    xtermInput.remove()

    // A nested open <dialog> inside SshToolsDialog (such as ConfirmDialog) owns Escape and Tab without closing SshToolsDialog.
    const nestedDialog = document.createElement('dialog')
    nestedDialog.setAttribute('open', '')
    const nestedButton = document.createElement('button')
    nestedDialog.appendChild(nestedButton)
    surface.appendChild(nestedDialog)
    act(() => {
      nestedButton.focus()
      nestedButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      nestedButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(nestedButton)
    expect(onClose).not.toHaveBeenCalled()
    nestedDialog.remove()

    // An unrelated non-modal <dialog open> outside SshToolsDialog does NOT disable SshToolsDialog's Tab trap or Escape dismissal.
    const nonModalExternal = document.body.appendChild(document.createElement('dialog'))
    nonModalExternal.setAttribute('open', '')
    try {
      act(() => {
        last.focus()
        last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      })
      expect(document.activeElement).toBe(first)

      // Escape from a dialog control closes the dialog.
      act(() => {
        first.focus()
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      nonModalExternal.remove()
    }

    // Closing the dialog restores focus back to the previous opener button.
    act(() => {
      root.render(createElement(SshToolsDialog, { computer, api, open: false, dock: undefined, onClose }))
    })
    expect(document.activeElement).toBe(opener)
  } finally {
    act(() => root.unmount())
    opener.remove()
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('observes live in-flight handoff settlement across Esc/reopen, preserves requestId on retry errors, renders sending as pending, and avoids redundant inspects (A1/A3/A8)', async () => {
  const agentId = 'agt_12345678-1234-1234-1234-123456789abc'
  clearPendingCloudHandoff('sess-live-1')
  const inspectCloudHandoff = vi.fn(async (hostId: string) => ({
    ok: true as const,
    hostId,
    canRun: true,
    harnesses: [{ id: 'codex', name: 'Codex', available: true }],
    defaultHarnessId: 'codex',
    workspaces: [],
    agents: [{ id: agentId, name: 'Linux 助手' }],
    canDeliverAgent: true,
  }))
  let releaseFirst!: (val: unknown) => void
  const firstCall = new Promise(resolve => {
    releaseFirst = resolve
  })
  const cloudHandoff = vi
    .fn()
    .mockReturnValueOnce(firstCall)
    .mockResolvedValueOnce({ ok: false as const, error: 'harness-unavailable', message: 'Harness 暂不可用', unknown: true })
    .mockResolvedValueOnce({
      ok: false as const,
      error: 'handoff-sending',
      message: '正在投递中',
      unknown: true,
      deliveryStatus: 'sending' as const,
      sessionId: 'sess-in-transit',
    })
    .mockResolvedValueOnce({
      ok: true as const,
      hostId: remoteId,
      mode: 'agent' as const,
      agentId,
      sessionId: 'sess-in-transit',
      status: 'running' as const,
    })

  const onlineComputers: ComputersView['computers'] = [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    { hostId: remoteId, name: 'linux-a', local: false, state: 'online', canRun: true, projects: [] },
  ]
  const shell = {
    selectedId: 'sess-live-1',
    route: { entry: 'sessions', start: false },
    board: null,
    layer: false,
    summary: { id: 'sess-live-1', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '' },
    current: {
      summary: { id: 'sess-live-1', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '' },
      messages: [{ id: 'm1', role: 'user', text: '继续任务', createdAt: '' }],
    },
    choice: { harnessId: 'codex' },
    catalog: { workspaces: [] },
    desktopComputers: { computers: onlineComputers },
  } as unknown as ShellState

  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers: onlineComputers }),
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      inspectCloudHandoff,
      cloudHandoff,
    },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(handoffDialog(shell))
    })
    expect(inspectCloudHandoff).toHaveBeenCalledTimes(1)

    // Start submit, immediately unmount (Esc mid-flight), remount while still submitting, then settle!
    const submitBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('交给其他电脑'))!
    act(() => submitBtn.click())
    const originalRequestId = (cloudHandoff.mock.calls[0]![0] as { requestId: string }).requestId
    // A8: transitioning to submitting MUST NOT re-trigger inspectCloudHandoff.
    expect(inspectCloudHandoff).toHaveBeenCalledTimes(1)

    act(() => root.render(null))
    await act(async () => {
      root.render(handoffDialog(shell))
    })
    expect(container.textContent).toContain('正在交出')

    // Release first attempt with unknown -> reopened dialog immediately transitions from submitting to unknown!
    await act(async () => {
      releaseFirst({ ok: false, error: 'handoff-unknown', message: '未确认结果', unknown: true })
    })
    expect(container.textContent).toContain('结果未知')
    expect(getPendingCloudHandoff('sess-live-1')?.requestId).toBe(originalRequestId)

    // Retry fails with `harness-unavailable` -> MUST preserve original requestId and keep retry button (never reset to fresh submit!).
    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('按原请求核对'))!
    await act(async () => {
      retryBtn.click()
    })
    expect(cloudHandoff.mock.calls[1]![0] as { requestId: string; retry: boolean }).toMatchObject({
      requestId: originalRequestId,
      retry: true,
    })
    expect(getPendingCloudHandoff('sess-live-1')?.requestId).toBe(originalRequestId)
    expect(container.textContent).toContain('Harness 暂不可用')
    expect(container.textContent).toContain('按原请求核对')

    // Next retry returns `handoff-sending` -> MUST show pending sending UI (NEVER green completion title!).
    const retryBtn2 = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('按原请求核对'))!
    await act(async () => {
      retryBtn2.click()
    })
    expect(container.textContent).toContain('尚未确认开始执行')
    expect(container.textContent).not.toContain('接手的电脑已开始执行')
    expect(getPendingCloudHandoff('sess-live-1')?.state).toBe('sending')

    // Refreshing status once Host reports `running` transitions cleanly to done!
    const refreshBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('刷新核对状态'))!
    await act(async () => {
      refreshBtn.click()
    })
    expect(container.textContent).toContain('接手的电脑已开始执行')
  } finally {
    act(() => root.unmount())
    clearPendingCloudHandoff('sess-live-1')
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('releases the Settings modal only after the terminal panel accepts the selected computer', async () => {
  const ok = async () => ({ ok: true }) as const
  const show = vi.fn(ok).mockRejectedValueOnce(new Error('transport unavailable'))
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({
        computers: [{ hostId: remoteId, name: 'linux', local: false, state: 'online', sshTarget: 'linux', sshAllowed: true }],
      }),
      subscribe: () => () => {},
      open: ok,
      manageSsh: ok,
      sshTools: {
        subscribe: () => () => {},
        input: ok,
        show,
        start: ok,
        size: ok,
        close: ok,
        ack: ok,
        ports: async () => ({ ok: true, ports: [] }),
      },
    },
  }
  const onSwitched = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(ComputersSettings, { initialComputer: remoteId, onSwitched })))
    const terminal = [...container.querySelectorAll('button')].find(button => button.textContent === '终端与端口')!
    await act(async () => terminal.click())
    expect(show).toHaveBeenCalledWith(remoteId)
    expect(onSwitched).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    await act(async () => terminal.click())
    expect(onSwitched).toHaveBeenCalledTimes(1)
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

function persistenceSettings(systemdStatus: 'failed' | 'enabled-no-linger') {
  const hostView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'linux-srv',
        local: false,
        state: 'online',
        sshTarget: 'linux-srv',
        sshAllowed: true,
        directoryVersion: 1,
        canRun: true,
        canDeliverAgent: true,
        systemdStatus,
      },
    ],
  }
  const addOverSsh = vi.fn(async () => ({ ok: true as const, hostId: remoteId, systemdStatus }))
  const manageSsh = vi.fn(async (): Promise<ComputerResult> => ({ ok: true, hostId: remoteId, systemdStatus: 'enabled' }))
  let update!: (view: ComputersView) => void
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => hostView,
      subscribe: callback => {
        update = callback
        return () => {}
      },
      open: async () => ({ ok: true }),
      addOverSsh,
      manageSsh,
      sshHosts: async () => [{ alias: 'linux-srv' }],
    },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  return {
    container,
    manageSsh,
    // The closing animation briefly leaves an inert copy of the dialog in the document.
    dialog: () => document.querySelector<HTMLDialogElement>('dialog.confirm-dialog[open]'),
    render: () => act(async () => root.render(createElement(ComputersSettings, { initialComputer: remoteId }))),
    progress: (adding: NonNullable<ComputersView['adding']> | null) => act(async () => update({ ...hostView, adding })),
    dispose: () => {
      act(() => root.unmount())
      container.remove()
      delete window.latchShell
      vi.unstubAllGlobals()
    },
  }
}

it('reports each systemd retry even when the computer still starts Latch only at login', async () => {
  const { container, manageSsh, dialog, render, progress, dispose } = persistenceSettings('enabled-no-linger')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await render()
    const drawer = container.querySelector<HTMLElement>(`[data-computer-tools="${remoteId}"]`)!
    const retry = () => drawer.querySelector<HTMLButtonElement>('[data-ssh-systemd]')!
    const confirm = async () => {
      await act(async () => retry().click())
      await act(async () => [...dialog()!.querySelectorAll('button')].find(button => button.textContent === '配置自启动')!.click())
    }
    expect(drawer.textContent).not.toContain('仍仅在登录时启动')
    for (let attempt = 1; attempt <= 2; attempt++) {
      const trigger = retry()
      let finish!: (result: ComputerResult) => void
      manageSsh.mockReturnValueOnce(
        new Promise<ComputerResult>(resolve => {
          finish = resolve
        }),
      )
      await confirm()
      expect(manageSsh).toHaveBeenNthCalledWith(attempt, remoteId, 'systemd')
      // Before main publishes any progress, a second click must not reopen the confirmation.
      expect(drawer.textContent).toContain('正在配置常驻')
      expect(drawer.textContent).not.toContain('仍仅在登录时启动')
      expect(retry()).toBe(trigger)
      expect(trigger.getAttribute('aria-busy')).toBe('true')
      await act(async () => retry().click())
      expect(dialog()).toBeNull()
      await progress({ stage: 'ssh', managing: remoteId, sshTarget: 'linux-srv' })
      expect(drawer.textContent).toContain('正在配置常驻')
      expect(drawer.textContent).not.toContain('正在重新连接')
      await act(async () => container.querySelector<HTMLButtonElement>('[data-ssh-tools]')!.click())
      await progress(null)
      expect(trigger.getAttribute('aria-busy')).toBe('true')
      vi.setSystemTime(new Date(2026, 11, 30, 14, 30, attempt))
      await act(async () => finish({ ok: true, hostId: remoteId, systemdStatus: 'enabled-no-linger' }))
      expect(drawer.isConnected).toBe(true)
      expect(drawer.textContent).toContain(`14:30:0${attempt}`)
      expect(drawer.textContent).toContain('仍仅在登录时启动')
      expect(drawer.textContent).toContain('loginctl enable-linger')
      expect(drawer.textContent).not.toContain('正在配置常驻')
    }

    manageSsh.mockResolvedValueOnce({ ok: true, hostId: remoteId, systemdStatus: 'failed' })
    await confirm()
    expect(drawer.querySelector('[role="alert"]')?.textContent).toContain('常驻配置失败')
    manageSsh.mockResolvedValueOnce({ ok: false, error: 'ssh-login', message: 'raw SSH error' })
    await confirm()
    expect(drawer.querySelector('[role="alert"]')?.textContent).toContain('拒绝了这次 SSH 登录')
    expect(drawer.textContent).not.toContain('raw SSH error')
    expect(drawer.textContent).not.toContain('常驻配置失败')

    for (const error of ['ssh-timeout', 'failed']) {
      manageSsh.mockResolvedValueOnce({ ok: false, error, message: 'raw SSH error' })
      await confirm()
      expect(drawer.querySelector('[role="status"][data-tone="warn"][data-lock]')?.textContent).toContain('未能确认常驻配置结果')
      expect(drawer.querySelector('[role="alert"]')).toBeNull()
    }
    manageSsh.mockRejectedValueOnce(new Error('raw SSH error'))
    await confirm()
    expect(drawer.textContent).toContain('未能确认常驻配置结果')
    expect(drawer.textContent).not.toContain('raw SSH error')
    manageSsh.mockResolvedValueOnce({ ok: false, error: 'add-cancelled', message: '' })
    await confirm()
    expect(drawer.textContent).not.toContain('未能确认常驻配置结果')
    expect(drawer.querySelector('[role="alert"]')).toBeNull()
    expect(retry().hasAttribute('aria-busy')).toBe(false)
  } finally {
    vi.useRealTimers()
    dispose()
  }
})

it('keeps systemd persistence warning visible on the computer card after initial SSH install collapses Add panel (A6) and aligns remote room deliverability (B5)', async () => {
  const { container, manageSsh, dialog, render, dispose } = persistenceSettings('failed')
  try {
    await render()
    const cardRow = container.querySelector<HTMLElement>(`[data-computer="${remoteId}"]`)!
    expect(cardRow.textContent).toContain('未设常驻')
    const notice = container.querySelector<HTMLElement>('[data-systemd-status="failed"]')
    expect(notice?.textContent).toContain('systemd 常驻配置未成功')
    const retryBtn = container.querySelector<HTMLButtonElement>('[data-ssh-systemd]')!
    await act(async () => retryBtn.click())
    expect(dialog()!.textContent).toContain('linux-srv')
    expect(dialog()!.textContent).toContain('latch-host.service')
    expect(dialog()!.textContent).toContain('linger')
    await act(async () => [...dialog()!.querySelectorAll('button')].find(button => button.textContent === '取消')!.click())
    expect(manageSsh).not.toHaveBeenCalled()
    await act(async () => retryBtn.click())
    await act(async () => [...dialog()!.querySelectorAll('button')].find(button => button.textContent === '配置自启动')!.click())
    expect(manageSsh).toHaveBeenCalledExactlyOnceWith(remoteId, 'systemd')
    expect(container.querySelector('[data-systemd-status="enabled"][data-tone="ok"]')?.textContent).toContain('已启用开机自启')
    expect(container.querySelector('[data-ssh-systemd]')).toBe(retryBtn)
    // R5 UI + P2 #1: Even after systemd is enabled (or unknown after restart), a quiet `后台常驻` trigger remains available,
    // no duplicate `终端与端口` button appears, and the expanded drawer never adds a second primary button.
    expect(container.querySelector('[data-ssh-systemd]')?.textContent).toContain('后台常驻')
    expect([...container.querySelectorAll('button')].filter(b => b.textContent?.includes('终端与端口'))).toHaveLength(0)
    expect([...container.querySelectorAll('button[data-variant="primary"]')].length).toBeLessThanOrEqual(1)
  } finally {
    dispose()
  }

  // B5: Shared remote room deliverability matches main-process `workAgents()` rules and explains ineligible candidates.
  const validAgentId = 'agt_12345678-1234-1234-1234-123456789abc'
  const unavailableAgentId = 'agt_99999999-1234-1234-1234-123456789abc'
  expect(remoteRoomDeliverability({ state: 'online', canRun: true, canDeliverAgent: true }, { id: validAgentId, available: true })).toEqual(
    { deliverable: true },
  )
  expect(
    remoteRoomDeliverability({ state: 'online', canRun: true, canDeliverAgent: true }, { id: 'general', available: true }),
  ).toMatchObject({ deliverable: false })
  expect(
    remoteRoomDeliverability({ state: 'online', canRun: false, canDeliverAgent: true }, { id: validAgentId, available: true }),
  ).toMatchObject({ deliverable: false })
  expect(
    remoteRoomDeliverability({ state: 'online', canRun: true, canDeliverAgent: false }, { id: validAgentId, available: true }),
  ).toMatchObject({ deliverable: false })

  const items = directRemoteRoomAgentsOf({ customAgents: [] }, [
    {
      hostId: remoteId,
      name: 'linux-srv',
      local: false,
      state: 'online',
      canRun: true,
      canDeliverAgent: true,
      agents: [
        { id: validAgentId, name: '就绪助手', status: 'idle', available: true },
        { id: unavailableAgentId, name: '未就绪助手', status: 'idle', available: false },
        { id: 'general', name: '通用', status: 'idle', available: true },
      ],
    },
  ])
  expect(items.find(i => i.agent.id === validAgentId)?.deliverable).toBe(true)
  expect(items.find(i => i.agent.id === unavailableAgentId)).toMatchObject({ deliverable: false, reason: '其他电脑上的 Agent 未就绪' })
  expect(items.find(i => i.agent.id === 'general')?.deliverable).toBe(false)
})

it('hydrates locked pending Cloud Handoff record from Electron main process after a full renderer reload (S1)', async () => {
  const survivedReqId = '66666666-2222-3333-4444-555555555555'
  clearPendingCloudHandoff('sess-reloaded-1')
  const pendingCloudHandoff = vi.fn(async (sourceKey: string) =>
    sourceKey === 'sess-reloaded-1'
      ? {
          sourceKey,
          requestId: survivedReqId,
          hostId: remoteId,
          hostName: 'linux-a',
          mode: 'code' as const,
          workspaceId: 'proj-1',
          harnessId: 'codex',
          agentId: '',
          useWorktree: true,
          brief: '重载后保留的交接说明',
          state: 'unknown' as const,
          error: '结果未知，请核对',
          errorCode: 'handoff-unknown',
        }
      : undefined,
  )
  const cloudHandoff = vi.fn(async () => ({
    ok: true as const,
    hostId: remoteId,
    mode: 'code' as const,
    sessionId: 'sess-confirmed-after-reload',
  }))
  const onlineComputers: ComputersView['computers'] = [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    { hostId: remoteId, name: 'linux-a', local: false, state: 'online', canRun: true, projects: [{ id: 'proj-1', name: 'latch' }] },
  ]
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers: onlineComputers }),
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      inspectCloudHandoff: async () => ({
        ok: true as const,
        hostId: remoteId,
        canRun: true,
        harnesses: [{ id: 'codex', name: 'Codex', available: true }],
        defaultHarnessId: 'codex',
        workspaces: [{ id: 'proj-1', name: 'latch' }],
        agents: [],
        canDeliverAgent: false,
      }),
      cloudHandoff,
      pendingCloudHandoff,
      discardCloudHandoff: async () => ({ ok: true }),
    },
  }
  const shell = {
    selectedId: 'sess-reloaded-1',
    route: { entry: 'sessions', start: false },
    board: null,
    layer: false,
    summary: { id: 'sess-reloaded-1', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '' },
    current: { summary: { id: 'sess-reloaded-1', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '' }, messages: [] },
    choice: { harnessId: 'codex' },
    catalog: { workspaces: [] },
    desktopComputers: { computers: onlineComputers },
  } as unknown as ShellState

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(handoffDialog(shell))
    })
    expect(pendingCloudHandoff).toHaveBeenCalledWith('sess-reloaded-1')
    expect(container.textContent).toContain('按原请求核对')
    const restoredBrief = container.querySelector<HTMLTextAreaElement>('#cloud-handoff-brief')!
    expect(restoredBrief.value).toBe('重载后保留的交接说明')
    expect(restoredBrief.readOnly).toBe(true)
    expect(restoredBrief.disabled).toBe(false)
    restoredBrief.select()
    expect(restoredBrief.selectionEnd - restoredBrief.selectionStart).toBe(restoredBrief.value.length)

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('按原请求核对'))!
    await act(async () => retryBtn.click())
    expect(cloudHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: survivedReqId,
        retry: true,
        sourceKey: 'sess-reloaded-1',
      }),
    )
    expect(container.textContent).toContain('接手的电脑已开始执行')
  } finally {
    act(() => root.unmount())
    clearPendingCloudHandoff('sess-reloaded-1')
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('preserves migrated proxy member and exact requestId across lost-response retry and snapshot refresh in AgentRoomCreateDialog (B1-v4)', async () => {
  const localAgentId = 'agt_11111111-1111-1111-1111-111111111111'
  const remoteAgentId = 'agt_22222222-2222-2222-2222-222222222222'
  const createdProxyId = 'agt_33333333-3333-3333-3333-333333333333'
  const localAgent = {
    id: localAgentId,
    name: '本地成员',
    description: '',
    harnessId: 'standard',
    mode: 'agent' as const,
    avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'pine' as const },
  }
  const computersView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'linux-dev',
        local: false,
        state: 'online',
        canRun: true,
        canDeliverAgent: true,
        agents: [{ id: remoteAgentId, name: '云端成员', status: 'idle', available: true }],
      },
    ],
  }
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => computersView,
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
    },
  }

  const roomCreateBodies: Array<{ requestId: string; memberIds: string[] }> = []
  let customAgentCreates = 0
  let roomAttempt = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/link/api/custom-agents') && init?.method === 'POST') {
      customAgentCreates += 1
      return new Response(JSON.stringify({ id: createdProxyId }), { status: 201, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/link/api/agent-rooms') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { requestId: string; memberIds: string[] }
      roomCreateBodies.push(body)
      roomAttempt += 1
      if (roomAttempt === 1) throw new TypeError('Failed to fetch')
      return new Response(
        JSON.stringify({
          room: {
            room: { id: 'rm_idempotent_1', title: '协作', memberIds: body.memberIds, revision: 1, updatedAt: '' },
            members: body.memberIds.map(agentId => ({ agentId, addedAt: '' })),
            messages: [],
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const makeDialogShell = (withProxyInSnapshot: boolean): ShellState =>
    ({
      phone: false,
      snapshot: {
        ...snapshot,
        customAgents: withProxyInSnapshot
          ? [
              localAgent,
              {
                id: createdProxyId,
                name: '云端成员',
                description: '',
                harnessId: 'standard',
                mode: 'agent' as const,
                avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'indigo' as const },
                workComputer: { hostId: remoteId, agentId: remoteAgentId },
              },
            ]
          : [localAgent],
      },
      catalog: { workspaces: [], harnesses: [], providers: [], models: [] },
      refresh: vi.fn(async () => {}),
    }) as unknown as ShellState

  const onCreated = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(AgentRoomCreateDialog, { shell: makeDialogShell(false), onClose: vi.fn(), onCreated }))
    })
    // Pick the direct remote agent so both localAgent and remoteAgent are selected.
    const remotePick = container.querySelector<HTMLButtonElement>(`[data-remote-pick="${remoteId}:${remoteAgentId}"]`)!
    expect(container.textContent).not.toContain('不 @ 时由')
    act(() => remotePick.click())
    // Several members: the dialog says who answers by default, and asks nothing.
    expect(container.textContent).toContain('不 @ 时由最先选中的 本地成员 回应')

    // Attempt 1: creates proxy agent, then POST /agent-rooms loses its HTTP response!
    const form = container.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(customAgentCreates).toBe(1)
    expect(roomCreateBodies).toHaveLength(1)
    expect(roomCreateBodies[0]!.memberIds).toEqual([localAgentId, createdProxyId])
    expect(container.textContent).toContain('按原请求重试')

    // Snapshot now refreshes (so `createdProxyId` enters `customAgents` and `remote:...` leaves `directRemotes`).
    await act(async () => {
      root.render(createElement(AgentRoomCreateDialog, { shell: makeDialogShell(true), onClose: vi.fn(), onCreated }))
    })

    // Attempt 2: clicking retry sends the EXACT SAME `requestId` and BOTH members (zero dropped member, zero duplicate room!).
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(customAgentCreates).toBe(1)
    expect(roomCreateBodies).toHaveLength(2)
    expect(roomCreateBodies[1]!.requestId).toBe(roomCreateBodies[0]!.requestId)
    expect(roomCreateBodies[1]!.memberIds).toEqual([localAgentId, createdProxyId])
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('rm_idempotent_1')
  } finally {
    act(() => root.unmount())
    resetRoomCreateStore()
    globalThis.fetch = origFetch
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it.each(['live', 'hidden', 'rejected'])('restores a reloaded Cloud Handoff after settlement (%s)', async scenario => {
  const inflightReqId = '77777777-2222-3333-4444-555555555555'
  clearPendingCloudHandoff('sess-inflight-reload')
  let emitPending!: (event: {
    sourceKey: string
    pending: {
      sourceKey: string
      requestId: string
      hostId: string
      hostName: string
      mode: 'code'
      workspaceId: string
      harnessId: string
      agentId: string
      useWorktree: boolean
      brief: string
      state: 'submitting' | 'done' | 'rejected'
      errorCode?: string
      error: string
      sessionId?: string
    } | null
  }) => void
  const basePending = {
    sourceKey: 'sess-inflight-reload',
    requestId: inflightReqId,
    hostId: remoteId,
    hostName: 'linux-a',
    mode: 'code' as const,
    workspaceId: 'proj-1',
    harnessId: 'codex',
    agentId: '',
    useWorktree: true,
    brief: '重载时正在提交的交接说明',
    state: 'submitting' as const,
    error: '',
  }
  const onlineComputers: ComputersView['computers'] = [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    { hostId: remoteId, name: 'linux-a', local: false, state: 'online', canRun: true, projects: [{ id: 'proj-1', name: 'latch' }] },
  ]
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers: onlineComputers }),
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      inspectCloudHandoff: async () => ({
        ok: true as const,
        hostId: remoteId,
        canRun: true,
        harnesses: [{ id: 'codex', name: 'Codex', available: true }],
        defaultHarnessId: 'codex',
        workspaces: [{ id: 'proj-1', name: 'latch' }],
        agents: [],
        canDeliverAgent: false,
      }),
      cloudHandoff: vi.fn(),
      pendingCloudHandoff: vi.fn(async () => basePending),
      subscribeCloudHandoffPending: vi.fn(cb => {
        emitPending = cb as typeof emitPending
        return () => {}
      }),
      discardCloudHandoff: async () => ({ ok: true }),
    },
  }
  const shell = {
    selectedId: 'sess-inflight-reload',
    route: { entry: 'sessions', start: false },
    board: null,
    layer: false,
    summary: { id: 'sess-inflight-reload', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '' },
    current: {
      summary: { id: 'sess-inflight-reload', harnessId: 'codex', title: '本地会话', status: 'idle', updatedAt: '' },
      messages: [],
    },
    choice: { harnessId: 'codex' },
    catalog: { workspaces: [] },
    desktopComputers: { computers: onlineComputers },
  } as unknown as ShellState

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(handoffDialog(shell))
    })
    expect(container.textContent).toContain('正在交出')

    const result =
      scenario === 'rejected'
        ? { ...basePending, state: 'rejected' as const, errorCode: 'baseline-changed', error: '请核对最新基线后重新确认' }
        : { ...basePending, state: 'done' as const, sessionId: 'sess-settled-live' }
    if (scenario === 'live') {
      await act(async () => emitPending({ sourceKey: basePending.sourceKey, pending: result }))
    } else {
      act(() => root.render(null))
      vi.mocked(window.latchShell!.computers!.pendingCloudHandoff!).mockResolvedValue(result)
      await act(async () => root.render(handoffDialog(shell)))
    }
    if (scenario === 'rejected') {
      expect(container.textContent).toContain('请核对最新基线后重新确认')
      expect(container.querySelector('textarea')?.value).toBe(basePending.brief)
      expect(container.querySelector('textarea')?.disabled).toBe(false)
      expect(container.querySelector('textarea')?.readOnly).toBe(false)
      expect(getPendingCloudHandoff(basePending.sourceKey)).toBeUndefined()
      return
    }
    expect(container.textContent).toContain('接手的电脑已开始执行')
    expect(container.textContent).toContain('切到那台电脑查看')
  } finally {
    act(() => root.unmount())
    clearPendingCloudHandoff('sess-inflight-reload')
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('preserves frozen room create across Esc/unmount+reopen, migrates binding #1 when binding #2 fails, and shows a single coherent notice (R5 Standards P1 #1)', async () => {
  resetRoomCreateStore()
  const localAgentId = 'agt_11111111-1111-1111-1111-111111111111'
  const remoteAgent1 = 'agt_22222222-2222-2222-2222-222222222222'
  const remoteAgent2 = 'agt_44444444-4444-4444-4444-444444444444'
  const proxy1 = 'agt_33333333-3333-3333-3333-333333333333'
  const proxy2 = 'agt_55555555-5555-5555-5555-555555555555'
  const localAgent = {
    id: localAgentId,
    name: '本地成员',
    description: '',
    harnessId: 'standard',
    mode: 'agent' as const,
    avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'pine' as const },
  }
  const computersView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'linux-dev',
        local: false,
        state: 'online',
        canRun: true,
        canDeliverAgent: true,
        agents: [
          { id: remoteAgent1, name: '云端一号', status: 'idle', available: true },
          { id: remoteAgent2, name: '云端二号', status: 'idle', available: true },
        ],
      },
    ],
  }
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => computersView,
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
    },
  }

  let bindCalls = 0
  let failSecondBind = true
  let roomAttempt = 0
  const roomCreateBodies: Array<{ requestId: string; memberIds: string[] }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/link/api/custom-agents') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { workComputer?: { agentId: string } }
      bindCalls += 1
      if (body.workComputer?.agentId === remoteAgent1) {
        return new Response(JSON.stringify({ id: proxy1 }), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (failSecondBind) {
        failSecondBind = false
        return new Response(JSON.stringify({ error: 'internal', message: '暂不可用' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ id: proxy2 }), { status: 201, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/link/api/agent-rooms') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { requestId: string; memberIds: string[] }
      roomCreateBodies.push(body)
      roomAttempt += 1
      if (roomAttempt === 1) throw new TypeError('Failed to fetch')
      if (roomAttempt === 2) return Response.json({ error: 'forbidden' }, { status: 403 })
      if (roomAttempt === 3) return Response.json({ room: { room: {} } }, { status: 201 })
      return new Response(
        JSON.stringify({
          room: {
            room: { id: 'rm_survived_esc', title: '跨重开协作', memberIds: body.memberIds, revision: 1, updatedAt: '' },
            members: body.memberIds.map(agentId => ({ agentId, addedAt: '' })),
            messages: [],
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const makeDialogShell = (withProxy1: boolean): ShellState =>
    ({
      phone: false,
      snapshot: {
        ...snapshot,
        device: { ...snapshot.device, scopes: ['view', 'run'], dataScope: 'all' },
        customAgents: withProxy1
          ? [
              localAgent,
              {
                id: proxy1,
                name: '云端一号',
                description: '',
                harnessId: 'standard',
                mode: 'agent' as const,
                avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'indigo' as const },
                workComputer: { hostId: remoteId, agentId: remoteAgent1 },
              },
            ]
          : [localAgent],
      },
      catalog: { workspaces: [], harnesses: [], providers: [], models: [] },
      refresh: vi.fn(async () => {}),
    }) as unknown as ShellState

  const onCreated = vi.fn()
  const onClose = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(AgentRoomCreateDialog, { shell: makeDialogShell(false), onClose, onCreated }))
    })
    act(() => container.querySelector<HTMLButtonElement>(`[data-remote-pick="${remoteId}:${remoteAgent1}"]`)!.click())
    act(() => container.querySelector<HTMLButtonElement>(`[data-remote-pick="${remoteId}:${remoteAgent2}"]`)!.click())

    // Submit 1: binding #1 succeeds (`proxy1` migrated immediately!), binding #2 fails 500!
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(bindCalls).toBe(2)
    expect(roomCreateBodies).toHaveLength(0)

    // Snapshot now includes `proxy1`; submit 2 ONLY binds #2 (no duplicate #1!), then POST /agent-rooms loses response!
    await act(async () => {
      root.render(createElement(AgentRoomCreateDialog, { shell: makeDialogShell(true), onClose, onCreated }))
    })
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(bindCalls).toBe(3)
    expect(roomCreateBodies).toHaveLength(1)
    expect(roomCreateBodies[0]!.memberIds).toEqual([localAgentId, proxy1, proxy2])
    // Single coherent amber notice — NEVER a contradictory red error notice underneath!
    expect(container.querySelectorAll('.ui-notice')).toHaveLength(1)
    expect(container.textContent).toContain('按原请求重试')
    expect(container.textContent).not.toContain('刷新页面后再试一次')

    // Close via Cancel / unmount completely, then reopen fresh!
    const cancelBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '稍后核对')!
    act(() => cancelBtn.click())
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(async () => {
      root.render(null)
    })
    await act(async () => {
      root.render(createElement(AgentRoomCreateDialog, { shell: makeDialogShell(true), onClose, onCreated }))
    })
    // Reopened dialog STILL holds the frozen requestId & members and only one amber notice!
    expect(container.textContent).toContain('按原请求重试')
    expect(container.querySelectorAll('.ui-notice')).toHaveLength(1)

    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(roomCreateBodies).toHaveLength(2)
    expect(roomCreateBodies[1]!.requestId).toBe(roomCreateBodies[0]!.requestId)
    expect(roomCreateBodies[1]!.memberIds).toEqual([localAgentId, proxy1, proxy2])
    expect(container.textContent).toContain('按原请求重试')
    expect(container.textContent).toContain('恢复运行权限')
    act(() => root.render(null))
    resetRoomCreateStore()
    const restored = makeDialogShell(true)
    vi.mocked(restored.refresh).mockReturnValueOnce(new Promise(() => {}))
    await act(async () => root.render(createElement(AgentRoomCreateDialog, { shell: restored, onClose, onCreated })))
    expect(container.textContent).toContain('按原请求重试')
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(roomCreateBodies[2]).toEqual(roomCreateBodies[0])
    expect(onCreated).not.toHaveBeenCalled()
    expect(container.textContent).toContain('按原请求重试')
    expect(sessionStorage.getItem(`latch.room-create.${location.origin}.desktop`)).toContain(roomCreateBodies[0]!.requestId)
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(roomCreateBodies[3]).toEqual(roomCreateBodies[0])
    expect(sessionStorage.getItem(`latch.room-create.${location.origin}.desktop`)).toBeNull()
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('rm_survived_esc')
  } finally {
    act(() => root.unmount())
    resetRoomCreateStore()
    globalThis.fetch = origFetch
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('shows unbound devbox/SSH agents in @ autocomplete, binds and invites them on send, and dispatches without confirmation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const localAgentId = 'agt_11111111-1111-1111-1111-111111111111'
  const remoteAgentId = 'agt_22222222-2222-2222-2222-222222222222'
  const createdProxyId = 'agt_33333333-3333-3333-3333-333333333333'
  const roomId = 'rm_' + 'A'.repeat(22)
  const remoteMsgId = 'rmsg_' + 'B'.repeat(16)
  const localAgent = {
    id: localAgentId,
    name: '本地成员',
    description: 'local',
    harnessId: 'standard',
    mode: 'agent' as const,
    revision: 1,
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: false,
    avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'pine' as const },
  }
  const computers: ComputersView['computers'] = [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    {
      hostId: remoteId,
      name: 'devbox',
      sshTarget: 'dev@devbox',
      local: false,
      state: 'online',
      canRun: true,
      canDeliverAgent: true,
      agents: [{ id: remoteAgentId, name: 'devbox 小助手', status: 'idle', available: true }],
    },
  ]
  const dispatchRoomTurns = vi.fn(async () => ({ ok: true as const }))
  const syncRoomTurns = vi.fn(async () => ({ ok: true as const }))
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers }),
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      dispatchRoomTurns,
      syncRoomTurns,
    },
  }

  const bindBodies: Array<Record<string, unknown>> = []
  const postBodies: Array<Record<string, unknown>> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/link/api/custom-agents') && init?.method === 'POST') {
      bindBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ id: createdProxyId }), { status: 201, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith(`/link/api/agent-rooms/${roomId}/messages`) && init?.method === 'POST') {
      postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({
          room: {
            room: {
              id: roomId,
              title: '研发群',
              memberIds: [localAgentId, createdProxyId],
              autoRelay: true,
              relayLimit: 6,
              consecutiveBotTurns: 0,
              messageCount: 1,
              revision: 2,
              createdAt: '2026-12-23T00:00:00.000Z',
              updatedAt: '2026-12-23T00:00:00.000Z',
            },
            members: [
              { agentId: localAgentId, addedAt: '2026-12-23T00:00:00.000Z' },
              { agentId: createdProxyId, addedAt: '2026-12-23T00:00:00.000Z' },
            ],
            messages: [],
          },
          message: {
            id: 'rmsg_' + 'P'.repeat(16),
            requestId: postBodies.at(-1)?.requestId,
            at: '2026-12-23T00:00:00.000Z',
            author: { kind: 'person', deviceId: 'desktop' },
            text: '@devbox 小助手 你好呀',
          },
          remoteDispatches: [{ messageId: remoteMsgId, customAgentId: createdProxyId, hostId: remoteId, agentId: remoteAgentId }],
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const onAgentBound = vi.fn()
  const directRemotes = directRemoteRoomAgentsOf({ customAgents: [localAgent] }, computers)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const composerRef = { current: null as { setDraftText(text: string, append?: boolean): void } | null }
  const blurEditor = () => {
    // happy-dom fires `selectionchange` synchronously inside Selection.collapse while CodeMirror is mid-update.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
  }
  try {
    await act(async () => {
      root.render(
        createElement(AgentRoomComposer, {
          composerRef: composerRef as never,
          deviceId: 'desktop',
          tasks: [],
          sendKey: 'enter',
          connectionReported: false,
          roomId,
          roomWorkspaceId: undefined,
          members: [{ agentId: localAgentId, addedAt: '2026-12-23T00:00:00.000Z' }],
          activeSpeakerCount: 0,
          speakingLocalIds: '',
          allRoomAgents: [localAgent],
          directRemotes,
          agentSnapshot: { customAgents: [localAgent] },
          memberIds: new Set([localAgentId]),
          workspaceNameById: new Map(),
          computers,
          fileSearchHarnessId: 'standard',
          defaultResponder: localAgent,
          defaultReply: { ids: [localAgentId], names: [localAgent.name], line: '' },
          roomRules: true,
          canWrite: true,
          store: roomDraftFor(location.origin, 'desktop', roomId),
          audience: 'initial',
          replyTarget: null,
          replyBanner: undefined,
          onClearReply: vi.fn(),
          onDetailUpdated: vi.fn(),
          onAgentBound,
          onStopAll: vi.fn(),
          onRefresh: vi.fn(),
          onReloadRoom: vi.fn(),
          onToast: vi.fn(),
        }),
      )
    })

    // Clicking the `@` button opens the mention popover listing the unbound devbox agent under the Work computers group!
    const atBtn = container.querySelector<HTMLButtonElement>('.agent-room-composer-tool')!
    await act(async () => atBtn.click())
    const remoteOption = container.querySelector<HTMLButtonElement>(`[data-remote-suggest="${remoteId}:${remoteAgentId}"]`)
    expect(remoteOption).not.toBeNull()
    expect(remoteOption?.textContent).toContain('devbox 小助手')
    expect(remoteOption?.textContent).toContain('SSH · devbox')
    expect(container.querySelector('.agent-room-suggest-group')?.textContent).toBe('其他电脑')

    // Picking the devbox agent inserts its mention, and submitting binds it (firing onAgentBound for Frame-0 avatar), posts, and dispatches directly!
    blurEditor()
    await act(async () => {
      remoteOption!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
    blurEditor()
    await act(async () => {
      composerRef.current?.setDraftText('你好呀', true)
    })
    blurEditor()
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(bindBodies).toHaveLength(1)
    expect(bindBodies[0]).toMatchObject({
      name: 'devbox 小助手',
      workComputer: { hostId: remoteId, agentId: remoteAgentId },
    })
    expect(onAgentBound).toHaveBeenCalledWith(
      expect.objectContaining({
        id: createdProxyId,
        name: 'devbox 小助手',
        workComputer: { hostId: remoteId, agentId: remoteAgentId },
      }),
    )
    expect(postBodies).toHaveLength(1)
    expect(postBodies[0]?.text).toBe('@devbox 小助手 \n\n你好呀')
    expect(dispatchRoomTurns).toHaveBeenCalledWith(roomId, [remoteMsgId])
  } finally {
    act(() => root.unmount())
    globalThis.fetch = origFetch
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('hides roomOf waiting items from Code otherWaiting, parses remote room prompt triggers, and inspects/approves Cloud Agent turns in-place inside AgentRoomView without jumping to sessions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

  // 1. `otherWaiting` excludes `room: true` items so hidden room backing sessions never leak into Code's waiting shelf.
  const waitingView: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      {
        hostId: remoteId,
        name: 'devbox',
        local: false,
        state: 'online',
        sshTarget: 'user@devbox',
        canRun: true,
        canDeliverAgent: true,
        waiting: [
          {
            hostId: remoteId,
            taskId: 'ses_hidden_room',
            title: '研发群 · devbox 小助手',
            kind: 'approval',
            since: '2026-12-23T01:00:00.000Z',
            room: true,
            roomId: 'remote:dev_1111111111111111111111:rm_1',
          },
          {
            hostId: remoteId,
            taskId: 'ses_visible_code',
            title: 'Visible Code Task',
            kind: 'approval',
            since: '2026-12-23T01:01:00.000Z',
          },
        ],
      },
    ],
  }
  expect(otherWaiting(waitingView, localId).flatMap(entry => entry.items.map(item => item.taskId))).toEqual(['ses_visible_code'])

  // 2. `parseRoomPromptTrigger` strips remote room prompt headers cleanly for both user prompts and agent handoffs.
  expect(
    parseRoomPromptTrigger(
      '[协作房间「研发群」· 你是 @devbox 小助手 · 成员：@本地架构师、@devbox 小助手]\n最近房间对话（仅供参考，以最新消息为准）：\n[用户] 先看架构\n\n最新消息：\n[引用 本地架构师]: 请跑下测试\n\n帮我检查 Linux 构建失败原因',
    ),
  ).toEqual({ speaker: '用户', body: '帮我检查 Linux 构建失败原因' })
  expect(parseRoomPromptTrigger('[来自本机聊天室「研发群」@本地架构师 的协作交接]\n请核对 Cargo.toml 变更')).toEqual({
    speaker: '本地架构师',
    body: '请核对 Cargo.toml 变更',
  })
  // The same prompts as a current Host writes them; the ones above stay in the history of older sessions.
  expect(
    parseRoomPromptTrigger(
      '[聊天室「研发群」· 你是 @devbox 小助手 · 成员：@本地架构师、@devbox 小助手]\n最近的聊天室发言（仅供参考，以最新消息为准）：\n[用户] 先看架构\n\n最新消息：\n帮我检查 Linux 构建失败原因',
    ),
  ).toEqual({ speaker: '用户', body: '帮我检查 Linux 构建失败原因' })
  expect(parseRoomPromptTrigger('[来自本机聊天室「研发群」@本地架构师 的接力]\n请核对 Cargo.toml 变更')).toEqual({
    speaker: '本地架构师',
    body: '请核对 Cargo.toml 变更',
  })

  // 3. `AgentRoomView` opens Cloud Agent process in the right-side `AgentRoomDrawer` and renders inline `[data-secure]` approval cards without calling `openRoomTurn` or `choose`.
  evictCachedRoom(pageApi)
  const roomId = 'rm_' + 'G'.repeat(22)
  const proxyAgentId = 'agt_00000000-0000-4000-8000-000000000077'
  const remoteAgentId = 'agt_00000000-0000-4000-8000-000000000088'
  const remoteSessionId = 'ses_cloud_room_backing_1'
  const remoteMsgId = 'rmsg_' + 'C'.repeat(16)
  const approvalId = 'apr_cloud_room_1'
  const openRoomTurn = vi.fn().mockResolvedValue({ ok: true })
  const refreshRoomTurn = vi.fn().mockResolvedValue({ ok: true })
  const syncRoomTurns = vi.fn().mockResolvedValue({ ok: true })
  const chooseSession = vi.fn()

  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => waitingView,
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      openRoomTurn,
      refreshRoomTurn,
      syncRoomTurns,
    },
  }

  const proxyAgent = {
    id: proxyAgentId,
    name: 'devbox 小助手',
    description: 'Cloud helper',
    avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'cobalt' as const },
    harnessId: 'standard',
    mode: 'agent' as const,
    revision: 1,
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: false,
    workComputer: { hostId: remoteId, agentId: remoteAgentId },
  }

  const roomDetail = {
    room: {
      id: roomId,
      title: '跨机协同群',
      memberIds: [proxyAgentId],
      autoRelay: true,
      relayLimit: 6,
      consecutiveBotTurns: 1,
      messageCount: 2,
      revision: 3,
      remoteHosts: [remoteId],
      createdAt: '2026-12-23T01:00:00.000Z',
      updatedAt: '2026-12-23T01:02:00.000Z',
    },
    members: [{ agentId: proxyAgentId, addedAt: '2026-12-23T01:00:00.000Z' }],
    messages: [
      {
        id: 'rmsg_' + 'U'.repeat(16),
        at: '2026-12-23T01:01:00.000Z',
        author: { kind: 'person' as const, deviceId: 'desktop' },
        text: '@devbox 小助手 帮我跑下构建并修复配置',
      },
      {
        id: remoteMsgId,
        at: '2026-12-23T01:01:05.000Z',
        author: { kind: 'agent' as const, agentId: proxyAgentId, agentName: 'devbox 小助手', harnessId: 'remote', sessionId: '' },
        text: '已定位到构建脚本，准备执行检查命令…',
        status: 'running' as const,
        toolCount: 2,
        remote: {
          customAgentId: proxyAgentId,
          hostId: remoteId,
          agentId: remoteAgentId,
          deviceId: 'dev_remote_1',
          mentionId: '00000000-0000-4000-8000-000000000099',
          sessionId: remoteSessionId,
          status: 'waiting-approval' as const,
          revision: 3,
        },
      },
    ],
  }

  const remoteTaskDetail = {
    summary: {
      id: remoteSessionId,
      title: '跨机协同群 · devbox 小助手',
      status: 'waiting-approval',
      harnessId: 'standard',
      mode: 'agent',
      cwd: '/workspace/app',
      branch: 'feat/cloud-fix',
      updatedAt: '2026-12-23T01:02:00.000Z',
      agentPrivate: true,
      roomOf: { roomId: `remote:desktop:${roomId}`, agentId: remoteAgentId },
    },
    approvals: [
      {
        id: approvalId,
        sessionId: remoteSessionId,
        toolName: 'bash',
        risk: 'R1',
        reason: '该工具可能修改项目文件或产生外部副作用，需要你确认本次操作。',
        arguments: JSON.stringify({ command: 'cargo check --workspace' }),
        tool: { kind: 'execute', title: 'cargo check --workspace', input: JSON.stringify({ command: 'cargo check --workspace' }) },
        requestedAt: '2026-12-23T01:02:00.000Z',
      },
    ],
    questions: [],
    messages: [
      {
        id: 'm_u1',
        role: 'user',
        text: '[协作房间「跨机协同群」· 你是 @devbox 小助手]\n\n帮我跑下构建并修复配置',
        createdAt: '2026-12-23T01:01:05.000Z',
      },
      {
        id: 'm_t1',
        role: 'tool',
        toolName: 'read_file',
        text: '',
        tool: { kind: 'read', output: 'Cargo.toml read ok' },
        createdAt: '2026-12-23T01:01:10.000Z',
      },
    ],
  }

  const requestedUrls: string[] = []
  const approvalPosts: Array<{ url: string; body: Record<string, unknown> }> = []
  const steerPosts: Array<{ url: string; body: Record<string, unknown> }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    requestedUrls.push(url)
    if (url.includes(`/link/api/agent-rooms/${roomId}`)) {
      return new Response(JSON.stringify(roomDetail), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes(`/link/hosts/${remoteId}/api/snapshot`)) {
      return new Response(
        JSON.stringify({
          ...snapshot,
          host: { hostId: remoteId, devMode: true, tls: null, presence: { status: 'available' } },
          device: { ...snapshot.device, scopes: ['view', 'run', 'approve:standard', 'approve:elevated'], dataScope: 'all' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes(`/link/hosts/${remoteId}/api/tasks/${remoteSessionId}/changes`)) {
      return new Response(
        JSON.stringify({
          scope: 'uncommitted',
          totals: { files: 1, add: 4, del: 1 },
          files: [{ root: 'default', path: 'Cargo.toml', status: 'M', add: 4, del: 1 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes(`/link/hosts/${remoteId}/api/tasks/${remoteSessionId}/messages`) && init?.method === 'POST') {
      steerPosts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      return new Response(JSON.stringify({ sessionId: remoteSessionId }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes(`/link/hosts/${remoteId}/api/tasks/${remoteSessionId}`)) {
      return new Response(JSON.stringify(remoteTaskDetail), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes(`/link/hosts/${remoteId}/api/approvals/${approvalId}`) && init?.method === 'POST') {
      approvalPosts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const roomSnapshot: AppSnapshot = {
    ...snapshot,
    device: { ...snapshot.device, scopes: ['view', 'run', 'approve:standard', 'approve:elevated'], dataScope: 'all' },
    customAgents: [proxyAgent],
    agentRooms: [roomDetail.room],
    catalog: {
      workspaces: [],
      harnesses: [{ id: 'standard', status: 'ready', capabilities: { models: { owner: 'latch' }, display: { label: 'Standard' } } }],
      providers: [],
      defaults: { workspaceId: 'default', harnessId: 'standard' },
      features: { agentRooms: true, agentRoomsRemote: true, changes: true },
    } as never,
  }

  const fakeShell = {
    api: pageApi,
    snapshot: roomSnapshot,
    catalog: roomSnapshot.catalog,
    phone: false,
    coarse: false,
    drawerMode: false,
    sidebarCollapsed: false,
    titleSlot: null,
    connection: 'connected',
    route: { entry: 'agents', roomId },
    access: {
      local: true,
      legacy: false,
      admin: true,
      scopes: new Set(['view', 'run', 'approve:standard', 'approve:elevated']),
      device: roomSnapshot.device,
    },
    preferences: { sendKey: 'enter', backdrop: 'off', backdropStyle: 'aurora', computerOrder: [] },
    desktopComputers: waitingView,
    stopping: new Set<string>(),
    choose: chooseSession,
    refresh: vi.fn().mockResolvedValue(undefined),
    setToast: vi.fn(),
    navigateComputer: vi.fn(),
    returnToLocalStage: vi.fn(),
    openMyAgent: vi.fn(),
    openAgentRoom: vi.fn(),
  } as unknown as ShellState

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(AgentRoomView, { shell: fakeShell, roomId, onBack: vi.fn() }))
    })
    await vi.waitFor(() => {
      expect(container.textContent).toContain('已执行 2 步')
      expect(container.querySelector(`[data-room-remote-decision="${remoteId}:${remoteSessionId}"]`)).not.toBeNull()
    })

    // Never renders legacy "在 ... 上查看过程" or "在 ... 上审批"!
    expect(container.textContent).not.toContain('在 SSH · devbox 上查看过程')
    expect(container.textContent).not.toContain('在 SSH · devbox 上审批')

    // Inline `[data-secure]` approval card renders directly inside the Chat Room for the Cloud Agent!
    const decisionCard = container.querySelector<HTMLElement>(`[data-room-remote-decision="${remoteId}:${remoteSessionId}"]`)!
    expect(decisionCard.querySelector('[data-secure]')).not.toBeNull()
    expect(decisionCard.textContent).toContain('cargo check --workspace')

    // Clicking "已执行 2 步" opens the right-hand `AgentRoomDrawer` in-place (fetching via `/link/hosts/<hostId>/api/tasks/...`)!
    const traceBtns = [...container.querySelectorAll<HTMLButtonElement>('.agent-room-trace-btn')]
    const processBtn = traceBtns.find(btn => btn.textContent?.includes('已执行 2 步'))!
    expect(processBtn).toBeDefined()
    await act(async () => processBtn.click())

    await vi.waitFor(() => {
      const drawer = container.querySelector('.agent-room-drawer')
      expect(drawer).not.toBeNull()
      expect(drawer?.textContent).toContain('Cargo.toml read ok')
      expect(drawer?.textContent).toContain('帮我跑下构建并修复配置')
      expect(drawer?.textContent).not.toContain('[协作房间「跨机协同群」')
    })
    expect(openRoomTurn).not.toHaveBeenCalled()
    expect(chooseSession).not.toHaveBeenCalled()

    // Switching the drawer to "改动" fetches `/link/hosts/<hostId>/api/tasks/<sid>/changes` in-place!
    const changesSegBtn = [...container.querySelectorAll<HTMLButtonElement>('.agent-room-drawer button')].find(btn =>
      btn.textContent?.includes('改动'),
    )!
    expect(changesSegBtn).toBeDefined()
    await act(async () => changesSegBtn.click())
    await vi.waitFor(() => {
      expect(container.querySelector('.agent-room-drawer')?.textContent).toContain('Cargo.toml')
    })

    // Private steer inside the drawer posts directly to `/link/hosts/<hostId>/api/tasks/<sid>/messages` with `steer: true`!
    const steerInput = container.querySelector<HTMLInputElement>('.agent-room-steer-input')!
    expect(steerInput).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(steerInput, '顺便检查下 lockfile')
      steerInput.dispatchEvent(new Event('input', { bubbles: true }))
      steerInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => {
      container
        .querySelector<HTMLFormElement>('.agent-room-steer-bar')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(steerPosts).toHaveLength(1)
    expect(steerPosts[0]?.body).toMatchObject({ prompt: '顺便检查下 lockfile', steer: true })

    // Wait for the 320ms security arming window on ApprovalDrawer, then click "允许" right inside the room!
    await new Promise(resolve => setTimeout(resolve, 360))
    const allowBtn = [...decisionCard.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.trim() === '允许')!
    expect(allowBtn).toBeDefined()
    await act(async () => allowBtn.click())
    await vi.waitFor(() => {
      expect(approvalPosts).toHaveLength(1)
    })
    expect(approvalPosts[0]?.body).toMatchObject({ decision: 'allow' })
    expect(typeof approvalPosts[0]?.body.requestId).toBe('string')
    expect(refreshRoomTurn).toHaveBeenCalledWith(roomId, remoteMsgId)
    expect(openRoomTurn).not.toHaveBeenCalled()

    // 4. `AgentsHome` deduplicates the empty local `workComputer` proxy binding when the online Cloud Agent is in `desktopComputers`!
    const homeShell = {
      ...fakeShell,
      needsYouHere: [],
      lifecycle: { showLog: undefined },
      oldHost: null,
      audit: { rollback: false, accept: vi.fn(), dismiss: vi.fn() },
      desktopComputers: {
        computers: [
          { hostId: localId, name: 'studio', local: true, state: 'online' as const },
          {
            hostId: remoteId,
            name: 'devbox',
            local: false,
            state: 'online' as const,
            canRun: true,
            agents: [{ id: remoteAgentId, name: 'devbox 小助手', status: 'idle' as const, available: true }],
          },
        ],
      },
      delegation: { pendingFor: () => null, sendingFor: () => false },
    } as unknown as ShellState
    await act(async () => {
      root.render(createElement(AgentsHome, { shell: homeShell }))
    })
    // Only the direct Cloud Agent card renders (zero duplicate local `Standard` stub card)!
    expect(container.querySelectorAll('[data-overview-agent]')).toHaveLength(0)
    expect(container.querySelectorAll(`[data-overview-remote-agent="${remoteId}:${remoteAgentId}"]`)).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    globalThis.fetch = origFetch
    evictCachedRoom(pageApi)
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('localizes room prompt fallback copy without changing the Host prompt recognition or message text', () => {
  const previous = currentLocale()
  const latest = '[协作房间「Room」]\n\n最新消息：\n[引用 Assistant]: Earlier text\n\nKeep 原文'
  const emptyLatest = '[协作房间「Room」]\n\n最新消息：\n'
  const emptyHandoff = '[来自本机聊天室「Room」@Assistant 的协作交接]\n'
  const emptyTranscript = '你正在协作房间「Room」\n```text\n\n```'
  const transcript = '你正在协作房间「Room」\n```text\n[Assistant] Keep 原文\n[系统] Internal notice\n```'
  try {
    setLocale('en')
    expect(parseRoomPromptTrigger(latest)).toEqual({ speaker: 'User', body: 'Keep 原文' })
    expect(parseRoomPromptTrigger(emptyLatest)).toEqual({ speaker: 'User', body: 'Current turn context' })
    expect(parseRoomPromptTrigger(emptyHandoff)).toEqual({ speaker: 'Assistant', body: 'Current turn context' })
    expect(parseRoomPromptTrigger(emptyTranscript)).toEqual({ speaker: '', body: 'Current turn context' })
    expect(parseRoomPromptTrigger(transcript)).toEqual({ speaker: 'Assistant', body: 'Keep 原文' })
    expect(parseRoomPromptTrigger('An ordinary message')).toBeUndefined()

    setLocale('zh-CN')
    expect(parseRoomPromptTrigger(latest)).toEqual({ speaker: '用户', body: 'Keep 原文' })
    expect(parseRoomPromptTrigger(emptyLatest)).toEqual({ speaker: '用户', body: '本轮对话上下文' })
    expect(parseRoomPromptTrigger(emptyHandoff)).toEqual({ speaker: 'Assistant', body: '本轮对话上下文' })
    expect(parseRoomPromptTrigger(emptyTranscript)).toEqual({ speaker: '', body: '本轮对话上下文' })
  } finally {
    setLocale(previous)
  }
})
