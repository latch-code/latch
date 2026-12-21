// @vitest-environment happy-dom
import { act, createElement, useEffect, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { ComputerChip, LocalComputerBar, OtherComputersSessions, OtherComputersWaiting } from '../src/components/Computers.tsx'
import { useProjectReorder, type ProjectReorder } from '../src/components/useProjectReorder.ts'
import { cutRemoteSessions, orderComputerLists, otherComputerLists, otherWaiting, REMOTE_SHELF_LIMIT } from '../src/core/computers.ts'
import { useOpenedMark } from '../src/core/attend.ts'
import type { ComputerResult, ComputersView, LatchShell, SshToolEvent } from '../src/core/shell.ts'
import { useSshPanels } from '../src/shell/useSshPanels.tsx'
import { RemoteFolderDialog } from '../src/components/RemoteFolderDialog.tsx'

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

it('keeps a failed switch open so the same control can retry it', async () => {
  // The menu focuses its first row, whose hover is a tooltip: happy-dom has no popover layer to show it in.
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  let respond!: (result: ComputerResult) => void
  const reply = new Promise<ComputerResult>(resolve => {
    respond = resolve
  })
  const switchTo = vi.fn<(hostId: string) => Promise<ComputerResult>>().mockReturnValueOnce(reply).mockResolvedValue({ ok: true })
  const open = vi.fn(async () => ({ ok: true }) as const)
  const shell: LatchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => view, subscribe: () => () => {}, open, switchTo },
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
    expect(switchTo).toHaveBeenCalledExactlyOnceWith(remoteId)
    expect(open).not.toHaveBeenCalled()
    expect(target.textContent).toContain('正在切换')
    expect(target.getAttribute('aria-disabled')).toBe('true')

    await act(async () => respond({ ok: false, error: 'offline', message: '' }))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法连接到这台电脑')
    expect(target.getAttribute('aria-disabled')).toBeNull()

    await act(async () => target.click())
    expect(switchTo).toHaveBeenCalledTimes(2)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

it('shows the active remote computer in ComputerChip when activeHostId points to another computer', () => {
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  const activeView: ComputersView = { ...view, activeHostId: remoteId }
  const switchTo = vi.fn(async () => ({ ok: true }) as const)
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => activeView, subscribe: () => () => {}, open: async () => ({ ok: true }), switchTo },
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
          view: activeView,
          connection: 'connected',
          transport: 'host.sock',
          links: {},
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
    expect(switchTo).toHaveBeenCalledExactlyOnceWith(localId)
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
    activeHostId: remoteId,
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
  const switchTo = vi.fn(async () => ({ ok: true }) as const)
  const open = vi.fn(async () => ({ ok: true }) as const)
  const start = vi.fn(async () => ({ ok: true }) as const)
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => multiView, subscribe: () => () => {}, open, switchTo, start },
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
          createElement(OtherComputersWaiting, { others: waiting, now: Date.parse('2026-12-18T00:05:00.000Z') }),
          createElement(OtherComputersSessions, {
            lists,
            now: Date.parse('2026-12-18T00:05:00.000Z'),
            folded: new Set<string>(),
            onFold: () => {},
            activeHostId: remoteId,
            activeRemoteSession: { hostId: remoteId, taskId: 'task-1' },
          }),
        ),
      )
    })

    // Local computer bar returns to this Mac and starts local session.
    act(() => container.querySelector<HTMLButtonElement>('.local-computer-select')!.click())
    expect(onSelectLocal).toHaveBeenCalledTimes(1)
    act(() => container.querySelector<HTMLButtonElement>('[data-local-computer] .ui-icon-button')!.click())
    expect(onNewLocal).toHaveBeenCalledTimes(1)

    // Waiting item switches in-window on click and opens separate window on ⌘+click.
    const waitButton = container.querySelector<HTMLButtonElement>('[data-attention-task="task-1"]')!
    act(() => waitButton.click())
    expect(switchTo).toHaveBeenLastCalledWith(remoteId, 'task-1')
    act(() => waitButton.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    expect(open).toHaveBeenLastCalledWith(remoteId, 'task-1')

    // Active computer shelf, active session row, online empty computer + quick new session, and offline stale computer.
    const activeShelf = container.querySelector<HTMLElement>(`[data-other-computer="${remoteId}"]`)!
    expect(activeShelf.hasAttribute('data-active')).toBe(true)
    const sessionButton = activeShelf.querySelector<HTMLButtonElement>('[data-other-task="task-1"]')!
    expect(sessionButton.getAttribute('aria-current')).toBe('page')
    switchTo.mockClear()
    open.mockClear()
    act(() => sessionButton.click())
    expect(switchTo).toHaveBeenCalledExactlyOnceWith(remoteId, 'task-1')
    act(() => sessionButton.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    expect(open).toHaveBeenCalledExactlyOnceWith(remoteId, 'task-1')

    const idleShelf = container.querySelector<HTMLElement>(`[data-other-computer="${idleRemoteId}"]`)!
    expect(idleShelf.textContent).toContain('gpu-box')
    expect(idleShelf.textContent).toContain('在线')
    const quickNew = idleShelf.querySelector<HTMLButtonElement>(`[data-other-new="${idleRemoteId}"]`)!
    act(() => quickNew.click())
    expect(start).toHaveBeenCalledExactlyOnceWith(idleRemoteId)

    const offlineShelf = container.querySelector<HTMLElement>(`[data-other-computer="${offlineRemoteId}"]`)!
    expect(offlineShelf.hasAttribute('data-stale')).toBe(true)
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
    activeHostId: localId,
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
      },
    ],
  }
  const switchTo = vi.fn(async () => ({ ok: true }) as const)
  const open = vi.fn(async () => ({ ok: true }) as const)
  const onFold = vi.fn()
  const onFoldLocal = vi.fn()
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => multiView, subscribe: () => () => {}, open, switchTo },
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
    expect(switchTo).toHaveBeenCalledExactlyOnceWith(remoteId)
    act(() => remoteSelect.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })))
    expect(open).toHaveBeenCalledExactlyOnceWith(remoteId)

    // Level 2: remote projects are collapsible shelves with folder glyph and nested Level-3 session glyphs.
    const projectNode = remoteSection.querySelector<HTMLElement>('[data-other-project="p1"]')!
    expect(projectNode.querySelector('.other-project-icon')).toBeTruthy()
    expect(projectNode.querySelector('.other-session-glyph[data-status="waiting"]')).toBeTruthy()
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
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.latchShell
    vi.unstubAllGlobals()
  }
})

function OpenedMark({ summary }: { summary: TaskSummary }) {
  useOpenedMark(summary, true, true)
  return null
}

function SwitchDuringCommit({ summary, report }: { summary: TaskSummary; report: (active: boolean) => void }) {
  useLayoutEffect(() => {
    if (summary.status === 'failed') report(false)
  }, [summary.status, report])
  useEffect(() => {
    if (summary.status === 'failed') report(true)
  }, [summary.status, report])
  return createElement(OpenedMark, { summary })
}

it('marks a visible failure opened only after its workspace is selected', async () => {
  let finishRead!: (value: boolean) => void
  const result = new Promise<boolean>(resolve => {
    finishRead = resolve
  })
  let reportActive!: (value: boolean) => void
  const unsubscribe = vi.fn()
  window.latchShell = {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: {
      list: async () => view,
      subscribe: () => () => {},
      open: async () => ({ ok: true }),
      isWorkspaceActive: () => result,
      subscribeWorkspaceActive: callback => {
        reportActive = callback
        return unsubscribe
      },
    },
  }
  const summary: TaskSummary = {
    id: 'session',
    harnessId: 'standard',
    title: 'Test failure',
    status: 'failed',
    updatedAt: '',
    board: { group: 'attention', reason: 'failed', settle: 'run-1' },
  }
  const receive = vi.fn(async () => Response.json({ summary }))
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', receive)
  const root = createRoot(document.createElement('div'))
  try {
    act(() => root.render(createElement(OpenedMark, { summary })))
    expect(receive).not.toHaveBeenCalled()

    act(() => reportActive(false))
    await act(async () => finishRead(true))
    expect(receive).not.toHaveBeenCalled()

    visible.mockReturnValue('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      reportActive(true)
    })
    expect(receive).not.toHaveBeenCalled()

    visible.mockReturnValue('visible')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(receive).toHaveBeenCalledExactlyOnceWith(
      '/link/api/tasks/session/attend',
      expect.objectContaining({ method: 'POST', body: '{"settle":"run-1","opened":true}' }),
    )

    const report = (next: boolean) => reportActive(next)
    const update = (pending: TaskSummary) => root.render(createElement(SwitchDuringCommit, { summary: pending, report }))
    await act(async () => update({ ...summary, status: 'idle' }))
    receive.mockClear()
    await act(async () => update(summary))
    expect(receive).toHaveBeenCalledExactlyOnceWith(
      '/link/api/tasks/session/attend',
      expect.objectContaining({ method: 'POST', body: '{"settle":"run-1","opened":true}' }),
    )
  } finally {
    act(() => root.unmount())
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    visible.mockRestore()
    delete window.latchShell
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
    activeHostId: localId,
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

    // Unfolded: project p1 cuts at 5 rows and mounts extra rows lazily behind 展开显示 with waiting FoldMark.
    render(new Set())
    const p1Node = container.querySelector<HTMLElement>(`[data-other-computer="${remoteId}"] [data-other-project="p1"]`)!
    expect(p1Node.querySelectorAll('[data-other-task]')).toHaveLength(REMOTE_SHELF_LIMIT)
    expect(p1Node.querySelector('[data-other-task="t-6"]')).toBeNull()
    const moreButton = p1Node.querySelector<HTMLButtonElement>('.other-session-more')!
    expect(moreButton.textContent).toContain('展开显示')
    expect(moreButton.querySelector('.shelf-mark[data-state="waiting"]')).toBeTruthy()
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
    expect(firstProjectToggle.querySelector('.project-grip')).toBeTruthy()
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
