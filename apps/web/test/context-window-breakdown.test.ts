// @vitest-environment happy-dom
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { ContextWindowBreakdown, SessionContext, TaskDetail } from '@latch-code/protocol'
import * as ui from '@latch-code/ui'
import { SessionContextPanel } from '../src/panel/SessionContextPanel.tsx'
import { projectSessionContext, useSessionContext } from '../src/panel/sessionContext.ts'

const at = '2026-11-24T00:00:00.000Z'
const privateTool = { kind: 'used', id: 'system_tools', tokens: 7800, name: 'PRIVATE_TOOL_NAME' } as const
const breakdown: ContextWindowBreakdown = {
  measurement: 'full',
  categories: [
    { kind: 'used', id: 'messages', tokens: 13000 },
    privateTool,
    { kind: 'used', id: 'system_prompt', tokens: 3200 },
    { kind: 'free', id: 'free_space', tokens: 164000 },
    { kind: 'buffer', id: 'autocompact_buffer', tokens: 12000 },
    { kind: 'deferred', id: 'mcp_tools_deferred', tokens: 14000 },
  ],
  messageBreakdown: { toolResults: 8000, userMessages: 1200 },
  providerUsage: { inputTokens: 5910, outputTokens: 48 },
}

function context(used: number, size?: number, composition = breakdown) {
  return projectSessionContext({
    harnessId: 'claude',
    messages: [{ id: 'PRIVATE_TURN_ID', role: 'user', text: 'PRIVATE_MESSAGE', createdAt: at }],
    usageReport: {
      at,
      contextUsed: used,
      ...(size === undefined ? {} : { contextSize: size }),
      contextSource: 'claude-sdk',
      breakdown: composition,
    },
  }).context
}

type RenderPanel = (
  value: SessionContext,
  handlers?: {
    revealTurn?: (ref: string) => void
    revealTool?: (ref: string) => void
    revealFile?: (ref: string) => void
  },
) => React.ReactElement | Promise<React.ReactElement>
async function marketplacePanel(
  value: SessionContext,
  handlers: {
    revealTurn?: (ref: string) => void
    revealTool?: (ref: string) => void
    revealFile?: (ref: string) => void
  } = {},
) {
  const modulePath = '../../../examples/context-insights/lib/panel.mjs'
  const { default: Panel }: { default: React.ComponentType<ui.ContextPluginPanelProps<SessionContext>> } = await import(modulePath)
  return React.createElement(Panel, {
    react: React,
    ui,
    locale: 'zh-CN',
    context: value,
    revealTurn: handlers.revealTurn ?? (() => {}),
    revealTool: handlers.revealTool ?? (() => {}),
    revealFile: handlers.revealFile,
  })
}

const entries: Array<{ name: string; panel: RenderPanel }> = [
  {
    name: 'built-in Context',
    panel: (value, handlers) =>
      React.createElement(SessionContextPanel, {
        context: value,
        revealTurn: handlers?.revealTurn,
        revealTool: handlers?.revealTool,
        revealFile: handlers?.revealFile,
      }),
  },
  { name: 'marketplace Context', panel: marketplacePanel },
]

const usedChart = '.context-window-used-parts'
const messageChart = '.context-window-message-parts'
const capacityChart = '.context-window-capacity-parts'
const bar = '.context-window-parts-bar'

function sectionFor(root: Element, title: string) {
  const heading = [...root.querySelectorAll('h4')].find(node => node.textContent === title)
  expect(heading, title).toBeDefined()
  return heading!.parentElement!
}

function expectChart(chart: Element, total: number, readings: ReadonlyArray<readonly [string, number, string]>) {
  const track = chart.querySelector(bar)!
  expect(track.getAttribute('aria-hidden')).toBe('true')
  const segments = [...track.querySelectorAll<HTMLElement>('span')]
  const rows = [...chart.querySelectorAll('.ui-share-parts li')]
  expect(segments).toHaveLength(readings.length)
  expect(rows).toHaveLength(readings.length)
  for (const [label, tokens, percent] of readings) {
    const index = rows.findIndex(row => row.querySelector('.ui-share-name')?.textContent === label)
    expect(index, label).toBeGreaterThanOrEqual(0)
    expect(rows[index]!.querySelector('.ui-share-value')?.textContent).toBe(`${tokens.toLocaleString('zh-CN')} tokens`)
    expect(rows[index]!.querySelector('.ui-share-percent')?.textContent).toBe(percent)
    const width = segments[index]!.style.width
    expect(width).toMatch(/%$/u)
    expect(Number.parseFloat(width)).toBeCloseTo((tokens / total) * 100, 6)
  }
}

async function withPanel<T>(element: React.ReactElement, inspect: (host: HTMLElement) => T | Promise<T>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await React.act(() => root.render(element))
    return await inspect(host)
  } finally {
    await React.act(() => root.unmount())
    vi.unstubAllGlobals()
  }
}

describe.each(entries)('$name window breakdown', ({ panel }) => {
  async function render(value: SessionContext) {
    return withPanel(await panel(value), host => {
      const composition = host.querySelector('.context-window-breakdown')
      expect(composition).not.toBeNull()
      return { composition: composition!.cloneNode(true) as Element, text: host.textContent }
    })
  }

  it('uses the three reported denominators and keeps deferred and provider tokens separate', async () => {
    const { composition, text } = await render(context(24000, 200000))
    expect(text).toContain('24,000 / 200,000 tokens')
    expect(text).not.toContain('PRIVATE_')
    const used = composition.querySelector(usedChart)!
    expect(used.parentElement?.textContent).toContain('已用 24,000 tokens')
    expectChart(used, 24000, [
      ['消息', 13000, '54.2%'],
      ['内置工具', 7800, '32.5%'],
      ['系统提示词', 3200, '13.3%'],
    ])

    const messages = composition.querySelector('details.context-window-messages')!
    expect(messages.querySelector('summary')?.textContent).toBe('其中，消息包含')
    expect(messages.textContent).toContain('消息共 13,000 tokens')
    expectChart(messages.querySelector(messageChart)!, 13000, [
      ['工具结果', 8000, '61.5%'],
      ['用户消息', 1200, '9.2%'],
      ['未细分', 3800, '29.2%'],
    ])

    const capacity = composition.querySelector(capacityChart)!
    expectChart(capacity, 200000, [
      ['已用', 24000, '12%'],
      ['空闲空间', 164000, '82%'],
      ['压缩预留', 12000, '6%'],
    ])

    const deferred = sectionFor(composition, '延迟加载')
    expect(deferred.textContent).toContain('未计入窗口占用')
    expect(deferred.textContent).toContain('14,000 tokens')
    expect(deferred.querySelector(bar)).toBeNull()
    const provider = sectionFor(composition, '最近一次模型服务用量')
    expect(provider.textContent).toMatch(/输入 tokens\s*5,910\s*输出 tokens\s*48/u)
    expect(provider.querySelector(bar)).toBeNull()
  })

  it.each([undefined, 0, 210000])('keeps reported amounts when capacity cannot be allocated (%s)', async size => {
    const { composition } = await render(context(24000, size))
    expect(composition.querySelector(`${usedChart} ${bar}`)).not.toBeNull()
    expect(composition.querySelector(`${messageChart} ${bar}`)).not.toBeNull()
    expect(composition.querySelector(`${capacityChart} ${bar}`)).toBeNull()
    expect(composition.textContent).toContain('164,000 tokens')
    expect(composition.textContent).toContain('12,000 tokens')
  })

  it('uses total usage even when some of it was not classified', async () => {
    const { composition } = await render(context(26000, 202000))
    const used = composition.querySelector(usedChart)!
    expect(used.parentElement?.textContent).toContain('已用 26,000 tokens · 已分类 24,000 tokens')
    expectChart(used, 26000, [
      ['消息', 13000, '50%'],
      ['内置工具', 7800, '30%'],
      ['系统提示词', 3200, '12.3%'],
    ])
  })

  it('keeps exact category counts when their subtotal exceeds the reported usage', async () => {
    const { composition } = await render(context(22000, 198000))
    const used = composition.querySelector(usedChart)!
    expect(used.parentElement?.textContent).toContain('已用 22,000 tokens · 已分类 24,000 tokens')
    expect(used.textContent).toContain('消息13,000 tokens')
    expect(used.textContent).not.toContain('%')
    expect(used.querySelector(bar)).toBeNull()
    expect(composition.querySelector(`${capacityChart} ${bar}`)).not.toBeNull()
  })

  it.each([
    { name: 'message subtotal exceeds its parent', categories: breakdown.categories, toolResults: 12000 },
    { name: 'message total was omitted', categories: breakdown.categories.filter(row => row.id !== 'messages'), toolResults: 12000 },
  ])('retains message counts without guessing their shares when $name', async ({ categories, toolResults }) => {
    const { composition } = await render(
      context(24000, 200000, { ...breakdown, categories, messageBreakdown: { toolResults, userMessages: 1200 } }),
    )
    const messages = composition.querySelector('details.context-window-messages')!
    expect(messages.textContent).toMatch(/工具结果\s*12,000 tokens/u)
    expect(messages.textContent).toMatch(/用户消息\s*1,200 tokens/u)
    expect(messages.textContent).not.toMatch(/未细分|%/u)
    expect(messages.querySelector(bar)).toBeNull()
  })

  it('keeps explicit zeros without making a proportion out of a zero total', async () => {
    const { composition } = await render(
      context(0, 0, {
        measurement: 'full',
        categories: [{ kind: 'used', id: 'messages', tokens: 0 }],
        messageBreakdown: { toolResults: 0 },
      }),
    )
    expect(composition.querySelector(bar)).toBeNull()
    expect(composition.textContent).toMatch(/工具结果\s*0 tokens/u)
    expect(composition.textContent).not.toMatch(/NaN|Infinity|%/u)
  })
})

const emptyHarness = projectSessionContext({ harnessId: 'codex', messages: [] }).context

it('shows one attributable window with exact remaining capacity and a direct jump to its turn', async () => {
  const window = { used: 82385, size: 200000, at }
  const turn = { ref: 'selected-turn', number: 7 }
  const reveal = vi.fn()
  const panel = await marketplacePanel({ ...emptyHarness, window, windows: [{ window, turn }] }, { revealTurn: reveal })
  await withPanel(panel, host => {
    const overview = host.querySelector('.context-window-overview')!
    expect(overview.querySelector('header')?.textContent).toContain('第 7 轮')
    expect(overview.querySelector('[role=meter]')?.getAttribute('aria-valuenow')).toBe('82385')
    expect(overview.textContent).toContain('82,385 / 200,000 tokens')
    expect(overview.textContent).toContain('剩余容量117,615 tokens')
    expect(host.querySelector('.context-window-history')).toBeNull()
    overview.querySelector('button')!.click()
    expect(reveal).toHaveBeenCalledWith(turn.ref)
  })
})

it('retains the used reading without inventing remaining capacity when the limit is missing', async () => {
  const panel = await marketplacePanel({ ...emptyHarness, window: { used: 3000, at } })
  await withPanel(panel, host => {
    const overview = host.querySelector('.context-window-overview')!
    expect(overview.textContent).toContain('已用3,000 tokens')
    expect(overview.textContent).toContain('窗口容量未报告')
    expect(overview.textContent).not.toMatch(/剩余容量|第 1 轮/u)
    expect(overview.querySelector('[role=meter]')).toBeNull()
  })
})

it.each([
  { size: 200000, includesReserve: true },
  { size: 210000, includesReserve: false },
])('labels the remaining capacity with a reserve only when the scoped breakdown reconciles ($size)', async ({ size, includesReserve }) => {
  const window = { at, used: 24000, size, source: 'claude-sdk' as const }
  const turn = { ref: 'measured', number: 1 }
  const panel = await marketplacePanel({ ...emptyHarness, window, windows: [{ turn, window: { ...window, breakdown } }] })
  await withPanel(panel, host => {
    expect(host.querySelector('.context-window-amounts')?.textContent?.includes('含压缩预留')).toBe(includesReserve)
  })
})

it('jumps to the largest reported increase without comparing readings across a gap', async () => {
  const row = (number: number, used: number, delta?: number) => ({
    turn: { ref: `turn-${number}`, number },
    window: { at, used, size: 10000 },
    ...(delta === undefined ? {} : { delta }),
  })
  const windows = [
    row(1, 1000),
    row(2, 1500, 500),
    { turn: { ref: 'gap', number: 3 } },
    row(4, 9000),
    row(5, 8900, -100),
    row(6, 9000, 100),
  ]
  const reveal = vi.fn()
  const panel = await marketplacePanel({ ...emptyHarness, windows }, { revealTurn: reveal })
  await withPanel(panel, host => {
    const growth = host.querySelector('.context-window-growth')!
    expect(growth.textContent).toContain('第 2 轮对话 · +500 tokens')
    expect(host.querySelector('.context-window-missing')?.textContent).toContain('第 3 轮未报告')
    growth.querySelector('button')!.click()
    expect(reveal).toHaveBeenCalledWith('turn-2')
  })
})

describe.each(entries)('$name rich activity sections', ({ panel }) => {
  it('renders step timeline total/delta modes, vitals efficiency, commands filtering, file preview jumps and subagents', async () => {
    const revealTurn = vi.fn()
    const revealTool = vi.fn()
    const revealFile = vi.fn()
    const rich: SessionContext = {
      ...emptyHarness,
      window: { at, used: 214_435, size: 1_048_576, source: 'acp' },
      windows: [
        { turn: { ref: 'turn-1', number: 1 }, window: { at, used: 117_425, size: 1_048_576, source: 'acp' } },
        { turn: { ref: 'turn-2', number: 2 }, window: { at, used: 214_435, size: 1_048_576, source: 'acp' }, delta: 97_010 },
      ],
      windowSteps: [
        {
          sequence: 1,
          at,
          turn: { ref: 'turn-1', number: 1 },
          stepInTurn: 1,
          used: 117_425,
          size: 1_048_576,
          usage: { inputTokens: 117_425, outputTokens: 800, cacheReadTokens: 90_000 },
          toolCalls: 3,
        },
        {
          sequence: 2,
          at,
          turn: { ref: 'turn-2', number: 2 },
          stepInTurn: 1,
          used: 214_435,
          size: 1_048_576,
          delta: 97_010,
          durationMs: 4_200,
          toolCalls: 5,
        },
      ],
      tools: {
        total: 40,
        failures: 1,
        groups: [
          { name: 'Bash', calls: 38, failed: 1, longestMs: 89_000 },
          { name: 'Edit', calls: 2, failed: 0, longestMs: 1_200 },
        ],
      },
      toolDetails: [
        {
          name: 'Bash',
          kind: 'execute',
          calls: 38,
          failed: 1,
          totalMs: 120_000,
          longestMs: 89_000,
          failedRef: 'tool-fail-ref',
          longestRef: 'tool-slow-ref',
        },
        {
          name: 'Edit',
          kind: 'edit',
          calls: 2,
          failed: 0,
          totalMs: 2_000,
          longestMs: 1_200,
          longestRef: 'tool-edit-ref',
        },
      ],
      commands: {
        runs: 38,
        failed: 1,
        slow: 2,
        totalMs: 120_000,
        longestMs: 89_000,
        programs: [
          { name: 'pi', runs: 20, failed: 0 },
          { name: 'ssh', runs: 18, failed: 1 },
        ],
        records: [
          {
            status: 'failed',
            program: 'ssh',
            command: 'ssh devbox pi --version',
            exitCode: 255,
            durationMs: 89_000,
            turn: { ref: 'turn-2', number: 2 },
            toolRef: 'cmd-fail-ref',
          },
          {
            status: 'completed',
            program: 'pi',
            command: 'pi list',
            exitCode: 0,
            durationMs: 1_200,
            turn: { ref: 'turn-1', number: 1 },
            toolRef: 'cmd-ok-ref',
          },
        ],
      },
      files: {
        totalFiles: 2,
        reads: 5,
        writes: 1,
        searches: 0,
        images: 0,
        addedLines: 30,
        removedLines: 0,
        entries: [
          {
            path: 'settings.json',
            ext: 'json',
            reads: 1,
            writes: 1,
            searches: 0,
            addedLines: 30,
            removedLines: 0,
            fileRef: 'file-settings-ref',
            toolRef: 'tool-edit-ref',
          },
          {
            path: 'README.md',
            ext: 'md',
            reads: 4,
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
            fileRef: 'file-readme-ref',
          },
        ],
      },
      subagents: [
        {
          index: 1,
          status: 'done',
          label: 'Explorer',
          toolCalls: 6,
          durationMs: 8_500,
          usage: { inputTokens: 15_000, outputTokens: 900 },
          toolRef: 'subagent-ref',
        },
      ],
      diagnostics: {
        acquisition: {
          filesRead: 2,
          filesModified: 1,
          readCalls: 5,
          writeCalls: 1,
          searchCalls: 0,
          redundantReads: 3,
          repeatedFiles: [{ path: 'README.md', reads: 4, redundantReads: 3, fileRef: 'file-readme-ref' }],
          failedLookups: 0,
        },
        execution: {
          settledCalls: 40,
          succeededCalls: 39,
          failedCalls: 1,
          maxFailureStreak: 1,
          recoveredStreaks: 1,
          streakRef: 'cmd-fail-ref',
          slowCalls: 2,
          longestCallMs: 89_000,
          slowestRef: 'tool-slow-ref',
        },
        hygiene: {
          activeBytes: 48_000,
          noiseBytes: 6_400,
          largestToolBytes: 28_400,
          largestToolLines: 412,
          largestToolRef: 'cmd-ok-ref',
          cacheHitRatio: 0.8,
          reasoningOutputRatio: 4_000 / 18_000,
          largestSpikeSeq: 2,
          largestSpikeTokens: 97_010,
          largestSpikeTurn: { ref: 'turn-2', number: 2 },
        },
      },
      anatomy: {
        totalBytes: 48_000,
        noiseBytes: 6_400,
        categories: [
          {
            id: 'toolOutputs',
            bytes: 36_000,
            items: 38,
            noiseBytes: 6_400,
            entries: [
              { id: 'tr-1', label: 'Bash · pi list', bytes: 28_400, lines: 412, status: 'ok', toolRef: 'cmd-ok-ref' },
              { id: 'tr-2', label: 'Read · README.md', bytes: 6_400, lines: 120, status: 'redundant', fileRef: 'file-readme-ref' },
            ],
          },
          {
            id: 'reasoning',
            bytes: 8_000,
            items: 4,
            entries: [{ id: 'th-1', label: '#2 · #4', bytes: 8_000, lines: 45, turn: { ref: 'turn-2', number: 2 } }],
          },
          {
            id: 'userAndRefs',
            bytes: 4_000,
            items: 2,
            entries: [{ id: 'u-1', label: '#2 · @1', bytes: 4_000, lines: 4, turn: { ref: 'turn-2', number: 2 } }],
          },
        ],
      },
      timelineRibbon: [
        { kind: 'reasoning', durationMs: 15_000, share: 0.12 },
        { kind: 'failed', durationMs: 89_000, share: 0.72, label: 'Bash', toolRef: 'cmd-fail-ref' },
        { kind: 'tool', durationMs: 20_000, share: 0.16, label: 'Edit', toolRef: 'tool-edit-ref' },
      ],
      vitals: {
        turns: 2,
        steps: 72,
        toolCalls: 40,
        skills: 2,
        subagents: 1,
        compactions: 0,
        resets: 0,
        tokens: {
          inputTokens: 450_000,
          outputTokens: 18_000,
          cacheReadTokens: 360_000,
          reasoningTokens: 4_000,
          totalTokens: 468_000,
          cacheHitRatio: 0.8,
          source: 'harness',
        },
        cost: { amount: 0.48, currency: 'USD' },
        timing: {
          activeMs: 145_000,
          timedTurns: 2,
          toolMs: 110_000,
          reasoningMs: 15_000,
          waitMs: 5_000,
          outputTokensPerSec: 64.5,
        },
      },
    }

    const element = await panel(rich, { revealTurn, revealTool, revealFile })
    await withPanel(element, async host => {
      // Vitals & cache efficiency (SVG Donut rings + chronological phase ribbon)
      const vitals = host.querySelector('.context-vitals-section')!
      expect(vitals).not.toBeNull()
      expect(vitals.textContent).toContain('72')
      expect(vitals.textContent).toContain('缓存命中 80%')
      expect(vitals.textContent).toContain('64.5 tok/s')
      expect(vitals.querySelectorAll('.context-donut-box svg')).toHaveLength(2)
      expect(vitals.querySelector('.context-phase-ribbon')).not.toBeNull()

      // Diagnostics: redundant reads & failure recovery jumps
      const diag = host.querySelector('.context-diagnostics')!
      expect(diag).not.toBeNull()
      expect(diag.textContent).toContain('重复读取 3 次')
      expect(diag.textContent).toContain('1 次失败已自愈')
      const repBtn = [...diag.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('README.md'))!
      repBtn.click()
      expect(revealFile).toHaveBeenCalledWith('file-readme-ref')

      // Active Context Anatomy: 2D Treemap <-> Category Tree toggle & jump
      const anatomy = host.querySelector('.context-anatomy')!
      expect(anatomy).not.toBeNull()
      expect(anatomy.querySelectorAll('.context-treemap-cell').length).toBeGreaterThanOrEqual(3)
      const treeToggle = [...anatomy.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '分类树')!
      await React.act(() => treeToggle.click())
      expect(anatomy.querySelector('.context-anatomy-tree')).not.toBeNull()
      expect(anatomy.querySelectorAll('.context-anatomy-entries')).toHaveLength(1)
      const firstCatBtn = anatomy.querySelector<HTMLButtonElement>('.context-anatomy-cat-btn')!
      expect(firstCatBtn.getAttribute('aria-expanded')).toBe('true')
      await React.act(() => firstCatBtn.click())
      expect(firstCatBtn.getAttribute('aria-expanded')).toBe('false')
      expect(anatomy.querySelectorAll('.context-anatomy-entries')).toHaveLength(0)
      await React.act(() => firstCatBtn.click())
      expect(firstCatBtn.getAttribute('aria-expanded')).toBe('true')
      expect(anatomy.querySelectorAll('.context-anatomy-entries')).toHaveLength(1)

      // Step timeline total <-> delta toggle & locate turn
      const stepTimeline = host.querySelector('.context-step-timeline')!
      expect(stepTimeline).not.toBeNull()
      expect(stepTimeline.textContent).toContain('第 2 步')
      expect(stepTimeline.textContent).toContain('+97,010 tokens')
      const deltaBtn = [...stepTimeline.querySelectorAll('button')].find(b => b.textContent === '增量')!
      await React.act(() => deltaBtn.click())
      expect(deltaBtn.getAttribute('aria-pressed')).toBe('true')
      const locateBtn = [...stepTimeline.querySelectorAll('button')].find(b => b.textContent?.includes('定位第 2 轮对话'))!
      locateBtn.click()
      expect(revealTurn).toHaveBeenCalledWith('turn-2')

      // Tool quick jump to failure
      const failJump = [...host.querySelectorAll<HTMLButtonElement>('.context-tool-activity button')].find(
        b => b.textContent === '定位失败',
      )!
      failJump.click()
      expect(revealTool).toHaveBeenCalledWith('tool-fail-ref')

      // Commands filtering & click-to-jump
      const cmds = host.querySelector('.context-commands')!
      expect(cmds.textContent).toContain('退出码 255')
      const failedFilter = [...cmds.querySelectorAll<HTMLButtonElement>('.context-pill')].find(b => b.textContent?.startsWith('失败'))!
      await React.act(() => failedFilter.click())
      expect(cmds.textContent).toContain('ssh devbox pi --version')
      expect(cmds.textContent).not.toContain('pi list')
      cmds.querySelector<HTMLButtonElement>('.context-activity-button')!.click()
      expect(revealTool).toHaveBeenCalledWith('cmd-fail-ref')

      // Files diff counts & open file preview
      const files = host.querySelector('.context-files')!
      expect(files.textContent).toContain('+30')
      files.querySelector<HTMLButtonElement>('.context-file-row')!.click()
      expect(revealFile).toHaveBeenCalledWith('file-settings-ref')

      // Subagents jump
      const sub = host.querySelector('.context-subagents')!
      expect(sub.textContent).toContain('Explorer')
      sub.querySelector<HTMLButtonElement>('.context-activity-button')!.click()
      expect(revealTool).toHaveBeenCalledWith('subagent-ref')
    })
  })
})

it('short-circuits live assistant prose deltas in useSessionContext and keeps ESM panel hooks stable across transitions', async () => {
  const snapshots: SessionContext[] = []
  const summary: TaskDetail['summary'] = {
    id: 'session-stream-1',
    title: 'Stream check',
    mode: 'agent',
    harnessId: 'pi',
    status: 'running',
    createdAt: at,
    updatedAt: at,
    cwd: '/Users/dev/project',
    folders: [{ id: 'default', path: '/Users/dev/project' }],
  }
  const baseDetail: TaskDetail = {
    summary,
    approvals: [],
    liveText: '',
    cursor: 1,
    messages: [
      { id: 'U_1', role: 'user', text: 'hi', createdAt: at, turn: { endedAt: at, activeMs: 1_000 } },
      { id: 'TOOL_1', role: 'tool', toolName: 'Bash', text: '', state: 'completed', tool: { kind: 'execute', input: 'git status' } },
      { id: 'A_1', role: 'assistant', text: 'Hel', reasoning: 'think 1' },
    ],
  }
  function Probe({ detail }: { detail: TaskDetail }) {
    const bridge = useSessionContext(detail, undefined, undefined, { official: true, canReadFiles: true })
    snapshots.push(bridge.context)
    return React.createElement(SessionContextPanel, bridge)
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await React.act(() => root.render(React.createElement(Probe, { detail: baseDetail })))
    expect(snapshots).toHaveLength(1)
    const initialContext = snapshots[0]!

    // Prose + thinking delta + summary.updatedAt tick reuses the exact SessionContext object reference
    await React.act(() =>
      root.render(
        React.createElement(Probe, {
          detail: {
            ...baseDetail,
            summary: { ...summary, updatedAt: '2026-11-24T00:00:09.000Z' },
            messages: [
              baseDetail.messages[0]!,
              baseDetail.messages[1]!,
              { id: 'A_1', role: 'assistant', text: 'Hello world', reasoning: 'think 1+2' },
            ],
          },
        }),
      ),
    )
    expect(snapshots[1]).toBe(initialContext)

    // Settled completedAt updates anatomy payload bytes immediately even before reasoningMs changes
    await React.act(() =>
      root.render(
        React.createElement(Probe, {
          detail: {
            ...baseDetail,
            messages: [
              baseDetail.messages[0]!,
              baseDetail.messages[1]!,
              {
                id: 'A_1',
                role: 'assistant',
                text: 'Hello world settled',
                reasoning: 'think 1+2',
                completedAt: '2026-11-24T00:00:10.000Z',
              },
            ],
          },
        }),
      ),
    )
    expect(snapshots[2]).not.toBe(initialContext)
    expect(snapshots[2]?.anatomy?.categories.map(c => c.id)).toContain('assistant')

    // Settled reasoningMs updates the projection immediately
    await React.act(() =>
      root.render(
        React.createElement(Probe, {
          detail: {
            ...baseDetail,
            messages: [
              baseDetail.messages[0]!,
              baseDetail.messages[1]!,
              {
                id: 'A_1',
                role: 'assistant',
                text: 'Hello world settled',
                reasoningMs: 1_500,
                completedAt: '2026-11-24T00:00:10.000Z',
              },
            ],
          },
        }),
      ),
    )
    expect(snapshots[3]).not.toBe(snapshots[2])
    expect(snapshots[3]?.vitals?.timing?.reasoningMs).toBe(1_500)
  } finally {
    await React.act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
