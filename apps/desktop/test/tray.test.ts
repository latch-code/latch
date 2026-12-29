import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
const require = createRequire(import.meta.url)
const { createTrayController, markGlyph, summarizeForTray } = require('../src/tray.cjs')

describe('macOS menu bar tray controller', () => {
  it('memoizes title, tooltip and native menu builds across repeated streaming updates (zero redundant AppKit rebuilds)', () => {
    const setTitle = vi.fn()
    const setToolTip = vi.fn()
    const setContextMenu = vi.fn()
    const destroy = vi.fn()
    const buildMenu = vi.fn((template: Array<Record<string, unknown>>) => ({ template }))
    const onOpenSession = vi.fn()
    const onOpenRemote = vi.fn()

    const tray = createTrayController({
      createTray: () => ({ setTitle, setToolTip, setContextMenu, destroy }),
      buildMenu,
      onOpenSession,
      onOpenRemote,
      onShowWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onTestNotification: vi.fn(),
    })
    tray.start()

    const snapshot = {
      tasks: [
        { id: 't-apr', title: 'Deploy production', status: 'waiting-approval', updatedAt: '2026-12-01T12:02:00.000Z' },
        {
          id: 't-priv',
          title: 'Top secret salary review',
          agentPrivate: true,
          status: 'failed',
          board: { group: 'attention', reason: 'failed', settle: 'r1' },
          updatedAt: '2026-12-01T12:03:00.000Z',
        },
        { id: 't-run', title: 'Refactor auth', status: 'running', updatedAt: '2026-12-01T12:01:00.000Z' },
      ],
      approvals: [{ id: 'ap-9', sessionId: 't-apr' }],
      notifications: { sequence: 1, activeIds: [], items: [] },
    }

    // Feed 50 rapid snapshots (simulating heavy streaming ticks): Tray must rebuild ONLY once!
    for (let i = 0; i < 50; i += 1) {
      tray.observe({ key: 'local' }, snapshot)
    }

    expect(setTitle).toHaveBeenCalledTimes(2) // initial '' on start, then '2' once
    expect(setTitle).toHaveBeenLastCalledWith('2')
    expect(setToolTip).toHaveBeenLastCalledWith('Latch · 1 项需要你 · 1 个异常待查看 · 1 个运行中')
    expect(buildMenu).toHaveBeenCalledTimes(2) // initial empty menu + 1 update, NEVER 50!

    const latestTemplate = buildMenu.mock.calls.at(-1)![0]
    const labels = latestTemplate.map(item => item.label).filter(Boolean)
    // Private session title must NEVER appear in the menu bar.
    expect(labels.join('\n')).not.toContain('Top secret salary review')
    expect(labels).toContain('[需要你] Deploy production')
    expect(labels).toContain('[异常] 私有会话')
    expect(labels).toContain('[运行中] Refactor auth')

    // Clicking the pending approval item forwards BOTH sessionId and approval targetId!
    const approvalItem = latestTemplate.find(item => item.label === '[需要你] Deploy production') as { click: () => void }
    approvalItem.click()
    expect(onOpenSession).toHaveBeenCalledWith('t-apr', 'ap-9')

    // Remote computer rows route to onOpenRemote, and forgetting removes them cleanly.
    tray.observe(
      { key: 'h-mac2', hostId: 'mac2', name: 'Office Mac' },
      {
        tasks: [{ id: 'r1', title: 'Remote build', status: 'running', updatedAt: '2026-12-01T12:05:00.000Z' }],
        approvals: [],
      },
    )
    const remoteTemplate = buildMenu.mock.calls.at(-1)![0]
    const remoteRow = remoteTemplate.find(item => item.label === '[运行中] Office Mac · Remote build') as { click: () => void }
    remoteRow.click()
    expect(onOpenRemote).toHaveBeenCalledWith('mac2', 'r1')

    tray.forget('h-mac2')
    tray.close()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('bounds tray menu items to at most 6 entries sorted by decision > problem > running > ready', () => {
    const summary = summarizeForTray(
      { key: 'local' },
      {
        tasks: Array.from({ length: 10 }, (_, idx) => ({
          id: `run-${idx}`,
          title: `Task ${idx}`,
          status: idx === 0 ? 'failed' : 'running',
          ...(idx === 0 ? { board: { group: 'attention', reason: 'failed', settle: 'r0' } } : {}),
          updatedAt: `2026-12-01T12:0${idx}:00.000Z`,
        })),
        approvals: [],
      },
    )
    expect(summary.rows).toHaveLength(6)
    expect(summary.rows[0]!.category).toBe('problem')
    expect(summary.runningCount).toBe(9)
    expect(summary.problemCount).toBe(1)
  })

  it('aligns with Dock by ignoring muted/personal/remote problems and pruning offline remotes on syncOnlineRemotes', () => {
    const setTitle = vi.fn()
    const setToolTip = vi.fn()
    const setContextMenu = vi.fn()
    const tray = createTrayController({
      createTray: () => ({ setTitle, setToolTip, setContextMenu, destroy: vi.fn() }),
      buildMenu: (template: Array<Record<string, unknown>>) => ({ template }),
      onOpenSession: vi.fn(),
      onOpenRemote: vi.fn(),
      onShowWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onTestNotification: vi.fn(),
    })
    tray.start()

    // Local muted Agent failure and legacy personal failure produce 0 urgent tray count.
    tray.observe(
      { key: 'local' },
      {
        tasks: [
          {
            id: 't-muted',
            title: 'Muted fail',
            status: 'failed',
            agent: { customAgentId: 'agt_1' },
            board: { group: 'attention', reason: 'failed', settle: 'r1' },
          },
          {
            id: 't-legacy',
            title: 'Legacy fail',
            status: 'failed',
            personal: { assistantId: 'old' },
            board: { group: 'attention', reason: 'failed', settle: 'r2' },
          },
        ],
        approvals: [],
        customAgents: [{ id: 'agt_1', notifications: { completed: true, failed: false, waiting: true } }],
      },
    )
    expect(setTitle).toHaveBeenLastCalledWith('')

    // Remote computer counts live waits (not remote settled failures) and clears immediately when offline.
    tray.observe(
      { key: 'h-mac2', hostId: 'mac2', name: 'Office Mac' },
      {
        tasks: [
          { id: 'r-wait', title: 'Remote approval', status: 'waiting-approval', updatedAt: '2026-12-18T12:00:00.000Z' },
          {
            id: 'r-fail',
            title: 'Remote fail',
            status: 'failed',
            board: { group: 'attention', reason: 'failed', settle: 'rf1' },
            updatedAt: '2026-12-18T12:01:00.000Z',
          },
        ],
        approvals: [{ id: 'ap-r', sessionId: 'r-wait' }],
      },
    )
    expect(setTitle).toHaveBeenLastCalledWith('1')

    tray.syncOnlineRemotes(new Set())
    expect(setTitle).toHaveBeenLastCalledWith('')
    expect(setToolTip).toHaveBeenLastCalledWith('Latch · 全部空闲')
    tray.close()
  })

  it('counts finished sessions nobody read beside the icon and names them in the menu', () => {
    const setTitle = vi.fn()
    const setContextMenu = vi.fn()
    const tray = createTrayController({
      createTray: () => ({ setTitle, setToolTip: vi.fn(), setContextMenu, destroy: vi.fn() }),
      buildMenu: (template: unknown) => template,
    })
    tray.start()
    tray.observe(
      { key: 'local' },
      {
        tasks: [{ id: 't-apr', title: 'Deploy', status: 'waiting-approval', updatedAt: '2026-12-01T12:02:00.000Z' }],
        approvals: [{ id: 'ap-1', sessionId: 't-apr' }],
      },
    )
    expect(setTitle).toHaveBeenLastCalledWith('1')
    // A finished session nobody read here adds to the number and has its own words in the menu.
    tray.setUnread(2)
    expect(setTitle).toHaveBeenLastCalledWith('3')
    expect(setContextMenu.mock.lastCall![0][0]).toMatchObject({ label: '1 项需要你 · 2 个已完成未读' })
    tray.setUnread(0)
    expect(setTitle).toHaveBeenLastCalledWith('1')
    // With a page open the number is the one its 「需要你」 list has, failures in it and not named a second time.
    tray.setNeedsYou(4)
    expect(setTitle).toHaveBeenLastCalledWith('4')
    expect(setContextMenu.mock.lastCall![0][0]).toMatchObject({ label: '4 项需要你' })
    tray.setNeedsYou(undefined)
    expect(setTitle).toHaveBeenLastCalledWith('1')
    tray.close()
  })

  it('has a way to 「需要你」 for what it counts and no row stands for', () => {
    const onOpenNeedsYou = vi.fn()
    const setContextMenu = vi.fn()
    const tray = createTrayController({
      createTray: () => ({ setTitle: vi.fn(), setToolTip: vi.fn(), setContextMenu, destroy: vi.fn() }),
      buildMenu: (template: unknown) => template,
      onOpenNeedsYou,
    })
    const menu = () => setContextMenu.mock.lastCall![0] as Array<{ label?: string; type?: string; click?: () => void }>
    const words = () => menu().map(item => item.label ?? item.type)
    const footer = ['separator', '打开 Latch', '通知设置…', '发送测试通知']
    tray.start()
    expect(words()).toEqual(['全部空闲', ...footer])
    // Proposals and followed results: the page counts them, and nothing here can be a row for them.
    tray.observe({ key: 'local' }, { tasks: [], approvals: [] })
    tray.setNeedsYou(2)
    expect(words()).toEqual(['2 项需要你', 'separator', '打开「需要你」', ...footer])
    menu()[2]!.click!()
    expect(onOpenNeedsYou).toHaveBeenCalledOnce()
    // Beside rows it stands after them, and it goes with the number.
    tray.observe(
      { key: 'local' },
      {
        tasks: [
          { id: 'ask', title: 'Deploy', status: 'waiting-approval', updatedAt: '2026-12-01T12:02:00.000Z' },
          { id: 'run', title: 'Refactor', status: 'running', updatedAt: '2026-12-01T12:01:00.000Z' },
        ],
        approvals: [{ id: 'ap', sessionId: 'ask' }],
      },
    )
    expect(words()).toEqual(['2 项需要你 · 1 个运行中', 'separator', '[需要你] Deploy', '[运行中] Refactor', '打开「需要你」', ...footer])
    // Without a page main counts by itself, and a failure alone is on that page too.
    tray.setNeedsYou(undefined)
    tray.observe(
      { key: 'local' },
      { tasks: [{ id: 'bad', title: 'Broken', status: 'failed', board: { group: 'attention', reason: 'failed' } }], approvals: [] },
    )
    expect(words()).toEqual(['1 个异常待查看', 'separator', '[异常] Broken', '打开「需要你」', ...footer])
    tray.setNeedsYou(0)
    expect(words()).not.toContain('打开「需要你」')
    tray.close()
  })

  it('draws the mark, not the tile, as the menu bar glyph', () => {
    // An 8×8 icon: transparent corner, dark tile, a light shape at (2..5, 3..4) and one accent pixel beside it.
    const size = 8
    const icon = new Uint8Array(size * size * 4)
    const put = (x: number, y: number, [b, g, r, a]: number[]) => icon.set([b!, g!, r!, a!], (y * size + x) * 4)
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) put(x, y, x === 0 && y === 0 ? [0, 0, 0, 0] : [26, 26, 26, 255])
    for (let y = 3; y <= 4; y += 1) for (let x = 2; x <= 5; x += 1) put(x, y, [231, 245, 252, 255])
    put(6, 4, [24, 101, 227, 255])
    const glyph = markGlyph(icon, size, size)
    const alpha = (x: number, y: number) => glyph.data[(y * size + x) * 4 + 3]
    expect(alpha(1, 1)).toBe(0)
    expect(alpha(0, 0)).toBe(0)
    expect(alpha(3, 3)).toBe(255)
    expect(alpha(6, 4)).toBeGreaterThan(64)
    expect(alpha(6, 4)).toBeLessThan(192)
    // Only alpha is drawn: a template image must carry no colour.
    expect(glyph.data.filter((_: number, index: number) => index % 4 !== 3).every((value: number) => value === 0)).toBe(true)
    expect(glyph.box).toEqual({ x: 2, y: 2, width: 5, height: 5 })
    expect(markGlyph(new Uint8Array(size * size * 4), size, size)).toBeUndefined()
    expect(markGlyph(icon, size, size + 1)).toBeUndefined()
  })

  it('skips redundant summarization in O(1) when instanceId and revision are unchanged', () => {
    const setTitle = vi.fn()
    const buildMenu = vi.fn((template: Array<Record<string, unknown>>) => ({ template }))
    const tray = createTrayController({
      createTray: () => ({ setTitle, setToolTip: vi.fn(), setContextMenu: vi.fn(), destroy: vi.fn() }),
      buildMenu,
    })
    tray.start()
    const base = {
      instanceId: 'inst-1',
      revision: 42,
      tasks: [{ id: 't1', title: 'Build', status: 'running', updatedAt: '2026-12-01T12:00:00.000Z' }],
      approvals: [],
    }
    tray.observe({ key: 'local' }, base)
    expect(buildMenu).toHaveBeenCalledTimes(2)
    // Repeated observe with same instanceId + revision skips re-summarization completely.
    const spyTasks = new Proxy(base.tasks, {
      get() {
        throw new Error('should not touch tasks on unchanged revision')
      },
    })
    tray.observe({ key: 'local' }, { ...base, tasks: spyTasks })
    expect(buildMenu).toHaveBeenCalledTimes(2)
    // Bumping revision immediately re-summarizes and updates menu.
    tray.observe(
      { key: 'local' },
      {
        instanceId: 'inst-1',
        revision: 43,
        tasks: [{ id: 't1', title: 'Build', status: 'waiting-approval', updatedAt: '2026-12-01T12:01:00.000Z' }],
        approvals: [{ id: 'ap-1', sessionId: 't1' }],
      },
    )
    expect(setTitle).toHaveBeenLastCalledWith('1')
    expect(buildMenu).toHaveBeenCalledTimes(3)
    tray.close()
  })
})
