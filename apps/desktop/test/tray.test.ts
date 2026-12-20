import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
const require = createRequire(import.meta.url)
const { createTrayController, summarizeForTray } = require('../src/tray.cjs')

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
    expect(setToolTip).toHaveBeenLastCalledWith('Latch · 1 个等你处理 · 1 个异常待查看 · 1 个运行中')
    expect(buildMenu).toHaveBeenCalledTimes(2) // initial empty menu + 1 update, NEVER 50!

    const latestTemplate = buildMenu.mock.calls.at(-1)![0]
    const labels = latestTemplate.map(item => item.label).filter(Boolean)
    // Private session title must NEVER appear in the menu bar.
    expect(labels.join('\n')).not.toContain('Top secret salary review')
    expect(labels).toContain('[待处理] Deploy production')
    expect(labels).toContain('[异常] 私有会话')
    expect(labels).toContain('[运行中] Refactor auth')

    // Clicking the pending approval item forwards BOTH sessionId and approval targetId!
    const approvalItem = latestTemplate.find(item => item.label === '[待处理] Deploy production') as { click: () => void }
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
})
