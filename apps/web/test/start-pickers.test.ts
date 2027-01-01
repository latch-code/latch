// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, ComputerSummary, HostCatalog, TaskSummary, WorkspaceInfo } from '@latch-code/protocol'
import { projectGroups, projectHint, projectMatch } from '../src/components/Pickers.tsx'
import { ComputerChip } from '../src/components/Computers.tsx'
import { computerDetail, otherComputerRows, startComputers } from '../src/core/computers.ts'
import type { ComputerResult, ComputersView, LatchShell } from '../src/core/shell.ts'
import { StartComputer, startComputerOption } from '../src/newSession/StartComputer.tsx'
import { recentProjects } from '../src/shell/SessionComposers.tsx'

const localId = 'a'.repeat(52)
const remoteId = 'b'.repeat(52)

afterEach(() => {
  delete window.latchShell
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const project = (id: string, extra: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id,
  name: id,
  path: `/Users/me/code/${id}`,
  ...extra,
})
const catalogOf = (workspaces: WorkspaceInfo[]): HostCatalog =>
  ({ harnesses: [], providers: [], workspaces, defaults: { harnessId: 'standard', mode: 'agent' } }) as unknown as HostCatalog
const many = (count: number) => Array.from({ length: count }, (_, index) => project(`p${index + 1}`))

describe('the project list', () => {
  it('stays one plain list up to eight projects, even with recent sessions', () => {
    const groups = projectGroups(catalogOf([...many(8), project('default')]), { recent: ['p3'] })
    expect(groups.map(group => group.id)).toEqual(['projects', 'start'])
    expect(groups[0]!.options.map(option => option.value)).toEqual(many(8).map(item => item.id))
  })

  it('puts 最近使用 first past eight projects, without repeating them below', () => {
    const groups = projectGroups(catalogOf([...many(10), project('default')]), { recent: ['p7', 'gone', 'p2', 'p7'] })
    expect(groups.map(group => group.id)).toEqual(['~recent', 'projects', 'start'])
    expect(groups[0]!.label).toBe('最近使用')
    expect(groups[0]!.options.map(option => option.value)).toEqual(['p7', 'p2'])
    expect(groups[1]!.options.map(option => option.value)).not.toContain('p7')
    expect(groups[1]!.options).toHaveLength(8)
  })

  it('matches a search loosely on the name and literally on the whole path', () => {
    const item = project('latch-web', { path: '/Users/me/very/long/folder/name/that/gets/cut/in/the/description/latch-web' })
    expect(projectMatch(item, 'latch-web', 'ltw')).toBe(true)
    expect(projectMatch(item, 'latch-web', 'gets/cut')).toBe(true)
    expect(projectMatch(item, 'latch-web', 'cut/gets')).toBe(false)
    expect(projectMatch(item, 'latch-web', '  ')).toBe(true)
  })

  it('ranks recent projects by their newest session', () => {
    const workspaces = [project('a'), project('b'), project('default')]
    const task = (id: string, workspaceId: string, updatedAt: string) =>
      ({ id, harnessId: 'standard', title: '', status: 'idle', mode: 'agent', workspaceId, updatedAt }) as unknown as TaskSummary
    expect(
      recentProjects(
        [
          task('1', 'a', '2026-12-01T10:00:00Z'),
          task('2', 'b', '2026-12-02T10:00:00Z'),
          task('3', 'a', '2026-12-03T10:00:00Z'),
          task('4', 'default', '2026-12-04T10:00:00Z'),
        ],
        workspaces,
      ),
    ).toEqual(['a', 'b'])
  })

  it('gives the chosen project’s hover its whole name and where it is', () => {
    const html = renderToStaticMarkup(createElement('span', null, projectHint(project('a-very-long-project-name'))))
    expect(html).toBe('<span>a-very-long-project-name<br/>/Users/me/code/a-very-long-project-name</span>')
  })
})

const computer = (extra: Partial<ComputerSummary>): ComputerSummary => ({
  hostId: remoteId,
  name: 'build-mini',
  local: false,
  state: 'online',
  ...extra,
})

describe('computers on the start page and in the computer menu', () => {
  it('says how a computer stands in words only when it is not online, and names this Mac on hover', () => {
    // The page's own computer is a Mac here; off a Mac it says 这台电脑 (core/securityCopy.ts `onMac`).
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '' })
    const online = startComputerOption(computer({}))
    expect(online).not.toHaveProperty('description')
    expect(online).not.toHaveProperty('disabledReason')
    expect(renderToStaticMarkup(online.media)).toContain('data-live="" role="img" aria-label="在线"')
    expect(startComputerOption(computer({ state: 'offline' }))).toMatchObject({ disabledReason: '离线' })
    expect(startComputerOption(computer({ hostId: localId, local: true, name: 'studio' }))).toMatchObject({
      label: '这台 Mac',
      hint: 'studio',
    })
    expect(startComputerOption(computer({ hostId: localId, local: true, name: '这台 Mac' }))).not.toHaveProperty('hint')
  })

  it('gives another computer’s row its address, version and when it was last seen', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'))
    const lastSeenAt = '2026-12-04T02:42:00.000Z'
    expect(computerDetail(computer({ origin: 'https://build.example:4317', version: '1.4.0', lastSeenAt }))).toBe(
      'build.example:4317 · 1.4.0',
    )
    // Seen on another day: the date goes with the time, or "02:42" would read as this morning.
    expect(computerDetail(computer({ state: 'offline', version: '1.4.0', lastSeenAt }))).toMatch(
      /^1\.4\.0 · 上次在线 \d{1,2}\/\d{1,2} \d{2}:\d{2}$/u,
    )
    expect(computerDetail(computer({ state: 'offline', version: '1.4.0', lastSeenAt: new Date().toISOString() }))).toMatch(
      /^1\.4\.0 · 上次在线 \d{2}:\d{2}$/u,
    )
    expect(computerDetail(computer({}))).toBe('')
    const view = { computers: [computer({ hostId: localId, local: true }), computer({ origin: 'https://build.example' })] }
    expect(otherComputerRows(view, localId, undefined)[0]!.detail).toBe('build.example')
  })

  it('offers 添加电脑 in the computer menu where this page adds computers, even with no other computer', () => {
    const snapshot = {
      instanceId: 'host',
      device: { id: 'd', scopes: ['view', 'run', 'admin'], listener: 'unix' },
      host: { hostId: localId, devMode: false, presence: { status: 'available' }, tls: null },
      tasks: [],
      approvals: [],
      demo: false,
      hostName: 'studio',
    } as unknown as AppSnapshot
    vi.stubGlobal('window', { location: { protocol: 'latch:', hostname: 'app' }, latchShell: shellWith({}) })
    const render = (addComputer?: () => void) =>
      renderToStaticMarkup(
        createElement(ComputerChip, {
          snapshot,
          view: { computers: [computer({ hostId: localId, local: true, name: 'studio' })] },
          connection: 'connected',
          transport: '',
          links: { addComputer, settings: () => {} },
          trigger: (props, here) => createElement('button', props, here.name),
        }),
      )
    expect(render(() => {})).toContain('添加电脑')
    expect(render()).not.toContain('添加电脑')
  })

  it('limits the start list of a computer’s own window to this Mac and that computer itself', () => {
    const thirdId = 'c'.repeat(52)
    const view: ComputersView = {
      computers: [
        computer({ hostId: localId, local: true, name: 'studio' }),
        computer({ hostId: remoteId, name: 'build-mini' }),
        computer({ hostId: thirdId, name: 'gpu-box' }),
      ],
    }
    expect(startComputers(view, { current: remoteId }).map(item => item.hostId)).toEqual([localId, remoteId, thirdId])
    expect(startComputers(view, { current: remoteId, ownWindow: true }).map(item => item.hostId)).toEqual([localId, remoteId])
  })
})

function shellWith(computers: Partial<NonNullable<LatchShell['computers']>>, view?: ComputersView): LatchShell {
  return {
    kind: 'electron',
    devMode: true,
    platform: 'darwin',
    computers: { list: async () => view, subscribe: () => () => {}, open: async () => ({ ok: true }), ...computers },
  }
}

it('shows a failed switch beside the start page’s computer until the list opens again', async () => {
  const view: ComputersView = {
    computers: [computer({ hostId: localId, local: true, name: 'studio' }), computer({})],
  }
  const start = vi
    .fn<(hostId: string) => Promise<ComputerResult>>()
    .mockResolvedValue({ ok: false, error: 'computer-switch-failed', message: '' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // A phone's sheet: happy-dom has no popover layer.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(max-width:'),
    addEventListener() {},
    removeEventListener() {},
  }))
  window.latchShell = shellWith({ start }, view)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(StartComputer, { hostId: localId }))
    })
    const trigger = container.querySelector<HTMLButtonElement>('[data-start-computer] button[aria-haspopup]')!
    act(() => trigger.click())
    const row = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent?.includes('build-mini'))!
    expect(row.querySelector('.ui-live-dot[data-live]')?.getAttribute('aria-label')).toBe('在线')
    await act(async () => row.click())
    expect(start).toHaveBeenCalledExactlyOnceWith(remoteId)
    const failed = container.querySelector('[data-start-computer-failed]')
    expect(failed?.textContent).toBe('未切换')
    expect(failed?.getAttribute('role')).toBe('alert')
    act(() => trigger.click())
    expect(container.querySelector('[data-start-computer-failed]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

it('shows no computer picker for this Mac alone, and with a second one opens 添加电脑… and carries plain-text drafts across switches', async () => {
  const singleView: ComputersView = {
    computers: [computer({ hostId: localId, local: true, name: 'studio' })],
  }
  const add = vi.fn().mockResolvedValue({ ok: true })
  const onAddComputer = vi.fn()
  const onTransferredDraft = vi.fn()
  const start = vi.fn<(hostId: string, draftText?: string) => Promise<ComputerResult>>().mockResolvedValue({ ok: true })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(max-width:'),
    addEventListener() {},
    removeEventListener() {},
  }))
  window.latchShell = shellWith({ start, add }, singleView)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(StartComputer, { hostId: localId, onAddComputer }))
    })
    expect(container.querySelector('[data-start-computer]')).toBeNull()

    const multiView: ComputersView = {
      computers: [computer({ hostId: localId, local: true, name: 'studio' }), computer({})],
    }
    window.latchShell = shellWith({ start, add }, multiView)
    await act(async () => {
      root.render(
        createElement(StartComputer, {
          hostId: localId,
          draftText: '切电脑带走的草稿',
          onTransferredDraft,
          onAddComputer,
        }),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('[data-start-computer] button[aria-haspopup]')!
    act(() => trigger.click())
    const addLink = [...document.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('添加电脑…'))!
    act(() => addLink.click())
    expect(onAddComputer).toHaveBeenCalledTimes(1)
    act(() => trigger.click())
    const row = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent?.includes('build-mini'))!
    await act(async () => row.click())
    expect(start).toHaveBeenCalledExactlyOnceWith(remoteId, '切电脑带走的草稿')
    expect(onTransferredDraft).toHaveBeenCalledTimes(1)
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
