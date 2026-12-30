// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { boardPlace, railLit, type RailState } from '../src/shell/railLit.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { TabletRail } from '../src/shell/WorkbenchNav.tsx'
import { WorkRail } from '../src/shell/WorkRail.tsx'

// The rail's last button reads the Host's catalogue and runs commands; the lit button does not depend on it.
vi.mock('../src/shell/UpdateCheck.tsx', () => ({ ShellUpdateCheck: () => null }))

describe('where 看板 stands', () => {
  it('is a page on the stage beside a rail and takes the window without one', () => {
    expect(boardPlace({ board: true, rail: true })).toBe('stage')
    expect(boardPlace({ board: true, rail: false })).toBe('window')
    expect(boardPlace({ board: false, rail: true })).toBeUndefined()
    expect(boardPlace({ board: false, rail: false })).toBeUndefined()
  })
})

describe('the lit button', () => {
  const at = (state: Partial<RailState>) =>
    railLit({
      board: false,
      marketplace: false,
      inbox: false,
      schedules: false,
      offered: { schedules: true, marketplace: true },
      lens: 'code',
      ...state,
    })

  it('is the list on show while the stage has no button of its own', () => {
    expect(at({})).toBe('code')
    expect(at({ lens: 'agents' })).toBe('agents')
    expect(at({ lens: 'code', peek: 'agents' })).toBe('agents')
    expect(at({ lens: 'agents', peek: 'code' })).toBe('code')
  })

  it('is the page on stage over either list and over a previewed one', () => {
    for (const lens of ['code', 'agents'] as const)
      for (const peek of [undefined, 'code', 'agents'] as const) {
        expect(at({ lens, peek, inbox: true })).toBe('inbox')
        expect(at({ lens, peek, schedules: true })).toBe('schedules')
        expect(at({ lens, peek, marketplace: true })).toBe('marketplace')
        expect(at({ lens, peek, board: true })).toBe('board')
      }
  })

  it('follows what covers the page under it', () => {
    expect(at({ marketplace: true, inbox: true })).toBe('marketplace')
    expect(at({ marketplace: true, schedules: true })).toBe('marketplace')
    expect(at({ board: true, inbox: true, schedules: true })).toBe('board')
  })

  it('reads another computer’s own page while that one is on stage', () => {
    const remote = { inbox: false }
    expect(at({ remote, inbox: true })).toBe('code')
    expect(at({ remote, schedules: true, lens: 'agents' })).toBe('agents')
    expect(at({ remote, peek: 'agents' })).toBe('agents')
    expect(at({ remote: { inbox: true }, lens: 'agents' })).toBe('inbox')
  })

  it('falls back to the list where the page has no button here', () => {
    const offered = { schedules: false, marketplace: false }
    expect(at({ offered, schedules: true, lens: 'agents' })).toBe('agents')
    expect(at({ offered, marketplace: true })).toBe('code')
  })
})

describe('the rail', () => {
  let root: Root
  let mount: HTMLElement
  const calls: string[] = []
  const shell = (extra: object = {}) =>
    ({
      board: false,
      marketplace: null,
      canBrowseMarketplace: true,
      remoteStageActive: false,
      route: { entry: 'sessions' },
      entries: ['sessions', 'agents'],
      catalog: { features: { automations: true, teamPresets: true } },
      sidebarLens: 'code',
      sidebarCollapsed: false,
      waits: { code: true, agents: true },
      chatUnread: { count: 2 },
      needsYou: [{}, {}, {}, {}],
      inboxCount: 3,
      openAgentSchedules: () => calls.push('schedules'),
      openMarketplace: () => calls.push('marketplace'),
      ...extra,
    }) as unknown as ShellState
  const draw = (extra: object = {}, peek?: 'code' | 'agents') =>
    act(async () =>
      root.render(
        createElement(WorkRail, {
          shell: shell(extra),
          agents: true,
          preview: { peek, hover: () => {}, close: () => {}, leave: () => {}, cancel: () => {} },
          children: null,
        }),
      ),
    )
  const names = (selector: string) =>
    [...mount.querySelectorAll(`.rail-commands ${selector}`)].map(button => button.getAttribute('aria-label'))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    calls.length = 0
    mount = document.body.appendChild(document.createElement('div'))
    root = createRoot(mount)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    mount.remove()
    vi.unstubAllGlobals()
  })

  it.each<[string, object, 'code' | 'agents' | undefined, string, string]>([
    ['the projects', {}, undefined, '项目与代码', '项目与代码'],
    ['the chats', { sidebarLens: 'agents' }, undefined, 'Agent 与聊天室', 'Agent 与聊天室'],
    ['a preview', { sidebarCollapsed: true }, 'agents', 'Agent 与聊天室', 'Agent 与聊天室'],
    ['需要你', { route: { entry: 'sessions', inbox: true } }, undefined, '需要你', '项目与代码'],
    ['需要你, the list shut', { route: { entry: 'sessions', inbox: true }, sidebarCollapsed: true }, undefined, '需要你', '项目与代码'],
    ['需要你 under a preview', { route: { entry: 'sessions', inbox: true }, sidebarCollapsed: true }, 'agents', '需要你', 'Agent 与聊天室'],
    ['全局看板', { board: true }, undefined, '全局看板', '项目与代码'],
    ['定时任务', { route: { entry: 'agents', schedules: true }, sidebarLens: 'agents' }, undefined, '定时任务', 'Agent 与聊天室'],
    ['插件市场', { marketplace: 'open', sidebarLens: 'agents' }, undefined, '插件市场', 'Agent 与聊天室'],
    [
      'another computer over 需要你',
      { remoteStageActive: true, position: { space: 'code' }, route: { entry: 'sessions', inbox: true } },
      undefined,
      '项目与代码',
      '项目与代码',
    ],
    [
      'another computer’s 需要你',
      { remoteStageActive: true, position: { space: 'agents', inbox: true }, sidebarLens: 'agents' },
      undefined,
      '需要你',
      'Agent 与聊天室',
    ],
  ])('lights one button for %s', async (_name, extra, peek, lit, list) => {
    await draw(extra, peek)
    expect(names('[data-lit]')).toEqual([lit])
    expect([...mount.querySelectorAll('.latch-glyph-solid')].map(glyph => glyph.closest('button')?.getAttribute('aria-label'))).toEqual([
      lit,
    ])
    // What assistive technology hears stays apart from the look: the list in the column, and the page on stage.
    expect(names('[aria-checked="true"]')).toEqual([list])
    expect(names('[aria-current]')).toEqual(lit === list ? [] : [lit])
    expect(mount.querySelector('[aria-pressed]')).toBeNull()
    expect(mount.querySelector('.rail-count')?.textContent).toBe('3')
    expect(mount.querySelector('.space-unread')?.textContent).toBe('2')
  })

  it('keeps the same buttons over both lists and with the list shut, and has no 更多', async () => {
    const all = ['新建会话', '搜索', '项目与代码', 'Agent 与聊天室', '需要你', '全局看板', '定时任务', '插件市场']
    for (const extra of [{}, { sidebarLens: 'agents' }, { sidebarCollapsed: true }]) {
      await draw(extra)
      expect(names('button')).toEqual(all)
    }
    expect(mount.querySelector('button[aria-label="新建会话"]')?.className).toBe('ui-icon-button')
    expect(mount.querySelector('button[aria-label="搜索"]')?.className).toBe('ui-icon-button')
    const press = (name: string) => act(async () => mount.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click())
    await press('定时任务')
    await press('插件市场')
    expect(calls).toEqual(['schedules', 'marketplace'])
  })

  it('leaves out a page this Host or device does not offer', async () => {
    await draw({ canBrowseMarketplace: false })
    expect(names('.rail-place')).toEqual(['需要你', '全局看板', '定时任务'])
    await draw({ catalog: { features: {} } })
    expect(names('.rail-place')).toEqual(['需要你', '全局看板', '插件市场'])
    await draw({ entries: ['sessions'], canBrowseMarketplace: false })
    expect(names('.rail-place')).toEqual(['需要你', '全局看板'])
  })
})

describe('the tablet rail', () => {
  let root: Root
  let mount: HTMLElement
  const draw = (extra: object = {}, open = false) =>
    act(async () =>
      root.render(
        createElement(TabletRail, {
          shell: {
            board: false,
            marketplace: null,
            canBrowseMarketplace: true,
            remoteStageActive: false,
            route: { entry: 'sessions' },
            frameEntry: 'sessions',
            entries: ['sessions', 'agents'],
            catalog: { features: { automations: true } },
            access: { scopes: new Set() },
            sidebarLens: 'code',
            drawer: { open, show: () => {} },
            waits: { code: false, agents: false },
            chatUnread: { count: 0 },
            needsYou: [],
            inboxCount: 0,
            ...extra,
          } as unknown as ShellState,
        }),
      ),
    )
  const lit = () => [...mount.querySelectorAll('[data-lit]')].map(button => button.getAttribute('aria-label'))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mount = document.body.appendChild(document.createElement('div'))
    root = createRoot(mount)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    mount.remove()
    vi.unstubAllGlobals()
  })

  it.each<[string, object, boolean, string]>([
    ['the projects', {}, false, '打开会话列表'],
    ['the chats', { sidebarLens: 'agents' }, false, 'Agent 与聊天室'],
    ['需要你', { route: { entry: 'sessions', inbox: true } }, false, '需要你'],
    ['定时任务', { route: { entry: 'agents', schedules: true }, sidebarLens: 'agents' }, false, '定时任务'],
    ['插件市场', { marketplace: 'open' }, false, '插件市场'],
    ['全局看板', { board: true }, false, '全局看板'],
    ['the open drawer over 需要你', { route: { entry: 'sessions', inbox: true } }, true, '打开会话列表'],
    ['the open drawer over 插件市场', { marketplace: 'open', sidebarLens: 'agents' }, true, 'Agent 与聊天室'],
  ])('lights one button for %s', async (_name, extra, open, name) => {
    await draw(extra, open)
    expect(lit()).toEqual([name])
    expect(mount.querySelector('[aria-pressed]')).toBeNull()
    expect(mount.querySelector('nav')?.hasAttribute('inert')).toBe(false)
  })

  it('steps aside for a page with a list of its own there', async () => {
    await draw({ route: { entry: 'agents' }, frameEntry: 'agents', sidebarLens: 'agents' })
    expect(mount.querySelector('nav')?.hasAttribute('inert')).toBe(true)
    // 看板 opened from that page is a page on the stage: the rail is back.
    await draw({ route: { entry: 'agents' }, board: true, sidebarLens: 'agents' })
    expect(mount.querySelector('nav')?.hasAttribute('inert')).toBe(false)
    expect(lit()).toEqual(['全局看板'])
  })

  it('counts what waits once, on 需要你, whatever page is on stage', async () => {
    for (const extra of [{}, { board: true }, { route: { entry: 'sessions', inbox: true } }]) {
      await draw({ needsYou: [{}, {}, {}], inboxCount: 2, waits: { code: true, agents: true }, ...extra })
      const counts = [...mount.querySelectorAll('.ui-count')].map(count => [
        count.closest('button')?.getAttribute('aria-label'),
        count.textContent,
      ])
      expect(counts).toEqual([['需要你', '2']])
    }
  })
})
