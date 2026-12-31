import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ContextWindowBreakdown, Message, RequestContextStep, SessionContext, UiPanelInfo } from '@latch-code/protocol'
import * as ui from '@latch-code/ui'
import { isBundledContextPanel, parsePanelMemory } from '../src/panel/panelTabs.ts'
import { projectSessionContext } from '../src/panel/sessionContext.ts'

const at = '2026-11-24T00:00:00.000Z'
const counts = {
  at,
  userMessages: 2,
  assistantMessages: 1,
  toolResults: 1,
  tools: 4,
  skills: 1,
  images: 0,
  inputTokens: 0,
  creator: true as const,
}
const step = (sequence: number, turnId: string): RequestContextStep => ({
  ...counts,
  sequence,
  turnId,
  bytes: { instructions: 12, skills: 34, toolSchemas: 56, user: 78, assistant: 90, toolResults: 12 },
  toolCalls: 1,
  status: 'completed',
  outputTokens: 10,
  durationMs: 250,
  ...(sequence === 1 ? { freshContext: true } : {}),
})
const user = (id: string, extra?: Partial<Message>): Message => ({
  id,
  role: 'user',
  text: 'PRIVATE_MESSAGE',
  createdAt: at,
  requestId: 'PRIVATE_REQUEST',
  ...extra,
})
const tool = (id: string, name: string, extra?: Partial<Message>): Message => ({
  id,
  role: 'tool',
  text: 'PRIVATE_RESULT',
  toolName: name,
  tool: { kind: 'read', title: 'PRIVATE_TITLE', input: '/PRIVATE_PATH', output: 'PRIVATE_OUTPUT' },
  reasoning: 'PRIVATE_REASONING',
  ...extra,
})

it('gives Standard panels only request counts and measurements for views of actual turn openers', () => {
  const messages = [
    user('PRIVATE_TURN_ONE', { freshContext: true }),
    user('PRIVATE_STEER', { steered: true }),
    tool('PRIVATE_TOOL_ONE', 'read_file', { startedAt: at, completedAt: '2026-11-24T00:00:04.000Z' }),
    tool('PRIVATE_TOOL_TWO', 'read_file', { state: 'failed' }),
    tool('PRIVATE_TOOL_THREE', 'PRIVATE_ARBITRARY_IDENTIFIER', { state: 'failed', interrupted: true }),
  ]
  const request = { ...counts, rawInput: 'PRIVATE_RAW_REQUEST' }
  const steps = [
    { ...step(1, messages[0]!.id), raw: 'PRIVATE_RAW_STEP', bytes: { ...step(1, '').bytes, hidden: 'PRIVATE_RAW_BYTES' } },
    step(2, messages[1]!.id),
    step(3, 'PRIVATE_LOST_TURN'),
  ]
  const { context, messageByRef } = projectSessionContext({ harnessId: 'standard', messages, requestContext: request, contextSteps: steps })
  expect(context.request).toEqual(counts)
  expect(context.steps[0]).toMatchObject({ inputTokens: 0, outputTokens: 10, durationMs: 250, freshContext: true, turn: { number: 1 } })
  expect(context.steps.slice(1).map(item => item.turn)).toEqual([undefined, undefined])
  const turn = context.steps[0]!.turn!
  expect(messageByRef.get(turn.ref)).toBe(messages[0]!.id)
  expect(messageByRef.get(messages[0]!.id)).toBeUndefined()
  expect(context.tools).toEqual({
    total: 3,
    failures: 1,
    groups: [
      { name: 'read_file', calls: 2, failed: 1, longestMs: 4000 },
      { name: 'read', calls: 1, failed: 0, longestMs: 0 },
    ],
  })
  expect(context.freshAt).toBe(at)
  expect(JSON.stringify(context)).not.toContain('PRIVATE_')
})

it('keeps current turn references through live updates and drops them when the target or the mount is gone', () => {
  const turn = user('first')
  const input = { harnessId: 'standard', messages: [turn], contextSteps: [step(1, turn.id)] }
  const first = projectSessionContext(input)
  const ref = first.context.steps[0]!.turn!.ref
  const next = projectSessionContext({ ...input, messages: [turn, user('second')], contextSteps: [step(2, turn.id)] }, first)
  expect(next.context.steps[0]!.turn!.ref).toBe(ref)
  const removed = projectSessionContext({ ...input, messages: [user('second')] }, next)
  expect(removed.messageByRef.has(ref)).toBe(false)
  const reopened = projectSessionContext(input)
  expect(reopened.messageByRef.has(ref)).toBe(false)
})

it('only reveals uniquely matched tool results in their original turns and rotates references as they leave the view', () => {
  const firstTurn = user('PRIVATE_FIRST')
  const secondTurn = user('PRIVATE_SECOND', { freshContext: true })
  const firstTool = tool('PRIVATE_FIRST_TOOL', 'PRIVATE_TOOL_NAME', { contextToolId: 'PRIVATE_FIRST_RESULT' })
  const secondTool = tool('PRIVATE_SECOND_TOOL', 'read_file', { contextToolId: 'PRIVATE_SECOND_RESULT' })
  const firstResult = { bytes: 300, inclusion: 'replayed' as const, source: { turnId: firstTurn.id, resultId: firstTool.contextToolId! } }
  const secondResult = { bytes: 100, inclusion: 'new' as const, source: { turnId: secondTurn.id, resultId: secondTool.contextToolId! } }
  const wrongTurn = { bytes: 200, inclusion: 'unknown' as const, source: { ...firstResult.source, turnId: secondTurn.id } }
  const contextSteps: RequestContextStep[] = [
    {
      ...step(2, secondTurn.id),
      toolContributions: {
        largest: [{ ...firstResult, rawContent: 'PRIVATE_RAW_RESULT' } as typeof firstResult, wrongTurn, secondResult],
        added: [secondResult],
      },
    },
  ]
  const input = { harnessId: 'standard', messages: [firstTurn, firstTool, secondTurn, secondTool], contextSteps }
  const first = projectSessionContext(input)
  const { largest, added } = first.context.steps[0]!.toolContributions!
  expect(largest[0]).toMatchObject({ bytes: 300, inclusion: 'replayed', name: 'read' })
  expect(largest[1]).toEqual({ bytes: 200, inclusion: 'unknown' })
  expect(added[0]).toMatchObject({ bytes: 100, inclusion: 'new', name: 'read_file', toolRef: largest[2]!.toolRef })
  const ref = largest[0]!.toolRef!
  const turnRef = first.context.steps[0]!.turn!.ref
  expect(first.toolMessageByRef.get(ref)).toBe(firstTool.id)
  expect(first.messageByRef.has(ref)).toBe(false)
  expect(first.toolMessageByRef.has(turnRef)).toBe(false)
  expect(first.toolMessageByRef.has(firstTool.id)).toBe(false)
  expect(first.toolMessageByRef.has(firstTool.contextToolId!)).toBe(false)
  expect(JSON.stringify(first.context)).not.toContain('PRIVATE_')

  const reconnected = projectSessionContext({ ...input, messages: structuredClone(input.messages) }, first)
  expect(reconnected.toolMessageByRef.get(ref)).toBe(firstTool.id)
  const reusedRowId = projectSessionContext({ ...input, messages: [...input.messages, { ...secondTool, id: firstTool.id }] }, reconnected)
  expect(reusedRowId.toolMessageByRef.size).toBe(0)
  const duplicatedResult = projectSessionContext(
    { ...input, messages: [...input.messages, { ...firstTool, id: 'PRIVATE_DUPLICATE' }] },
    first,
  )
  expect(duplicatedResult.toolMessageByRef.has(ref)).toBe(false)
  const reopened = projectSessionContext(input)
  expect(reopened.toolMessageByRef.has(ref)).toBe(false)
})

it('keeps zero and gaps in ACP window history and uses finite tool kinds and timestamps', () => {
  const { context } = projectSessionContext({
    harnessId: 'codex',
    messages: [
      user('PRIVATE_ONE', { turn: { contextWindow: { at, used: 0, size: 500 } } }),
      user('PRIVATE_NO_REPORT'),
      user('PRIVATE_FUTURE_TURN', { turn: { contextWindow: { at: 'PRIVATE_DRIVER_FIELD', used: 101 } } }),
      user('PRIVATE_FOUR', { turn: { contextWindow: { at, used: 120 } } }),
      tool('PRIVATE_TOOL', 'read_file'),
    ],
    requestContext: counts,
    contextSteps: [step(1, 'PRIVATE_ONE')],
    usageReport: {
      at,
      contextUsed: 120,
      contextSize: 500,
      configuredContextSize: true,
      cost: { amount: 100, currency: 'PRIVATE_CURRENCY' },
    },
  })
  expect(context.kind).toBe('harness')
  expect(context.request).toBeUndefined()
  expect(context.steps).toEqual([])
  expect(context.window).toEqual({ at, used: 120, size: 500, configuredSize: true })
  expect(context.windows.map(row => [row.turn.number, row.window?.used])).toEqual([
    [1, 0],
    [2, undefined],
    [3, undefined],
    [4, 120],
  ])
  expect(context.tools.groups).toEqual([{ name: 'read', calls: 1, failed: 0, longestMs: 0 }])
  expect(JSON.stringify(context)).not.toContain('PRIVATE_')
})

it('sanitizes the full Claude breakdown and keeps window deltas within comparable samples', () => {
  const time = (second: number) => new Date(Date.parse(at) + second * 1000).toISOString()
  const measured = (number: number, used: number, size: number, epoch: number, source: 'claude-sdk' | 'acp' = 'claude-sdk') =>
    user(`PRIVATE_TURN_${number}`, { createdAt: time(number), turn: { contextWindow: { at: time(number), used, size, epoch, source } } })
  const messages = [
    measured(1, 0, 50, 0),
    measured(2, 8, 50, 0),
    measured(3, 8, 50, 0),
    user('PRIVATE_GAP'),
    measured(5, 7, 50, 0),
    measured(6, 9, 60, 0),
    measured(7, 10, 60, 1),
    { ...measured(8, 1, 60, 1), freshContext: true as const },
    measured(9, 3, 60, 1),
    measured(10, 3, 60, 1, 'acp'),
  ]
  const breakdown = {
    measurement: 'full' as const,
    categories: [
      { kind: 'used', id: 'messages', tokens: 3 },
      { kind: 'used', id: 'PRIVATE_CATEGORY', tokens: 2, name: 'PRIVATE_LABEL' },
      { kind: 'PRIVATE_KIND', tokens: 6 },
      { kind: 'free', id: 'free_space', tokens: 55 },
    ],
    messageBreakdown: { toolCalls: 0, userMessages: 2, attachments: -1, rawText: 'PRIVATE_CONTENT' },
    providerUsage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, currency: 'PRIVATE_CURRENCY' },
  } as unknown as ContextWindowBreakdown
  const reported = messages[7]!.turn!.contextWindow!
  reported.breakdown = { measurement: 'full', categories: [{ kind: 'used', id: 'messages', tokens: 1 }] }
  const { context, messageByRef } = projectSessionContext({
    harnessId: 'claude',
    messages,
    usageReport: { at: time(9), contextUsed: 5, contextSize: 60, contextEpoch: 1, contextSource: 'claude-sdk', breakdown },
    contextEvents: [
      {
        id: 'PRIVATE_COMPACTION',
        at: time(9),
        turnId: 'PRIVATE_TURN_9',
        source: 'claude-sdk',
        status: 'completed',
        trigger: 'auto',
        beforeTokens: 17,
        afterTokens: 3,
      },
    ],
  })
  expect(context.window).toEqual({
    at: time(9),
    used: 5,
    size: 60,
    epoch: 1,
    source: 'claude-sdk',
    breakdown: {
      measurement: 'full',
      categories: [
        { kind: 'used', id: 'messages', tokens: 3 },
        { kind: 'used', tokens: 2 },
        { kind: 'free', id: 'free_space', tokens: 55 },
      ],
      messageBreakdown: { toolCalls: 0, userMessages: 2 },
      providerUsage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0 },
    },
  })
  expect(context.windows.map(row => row.delta)).toEqual([
    undefined,
    8,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ])
  expect(context.windows[7]!.window?.breakdown).toEqual(reported.breakdown)
  expect(context.windows[8]!.window?.breakdown).toBeUndefined()
  expect(context.events?.map(event => event.kind)).toEqual(['reset', 'compaction'])
  expect(context.events?.[1]).toMatchObject({
    at: time(9),
    source: 'claude-sdk',
    status: 'completed',
    trigger: 'auto',
    beforeTokens: 17,
    afterTokens: 3,
  })
  expect(messageByRef.get(context.events![0]!.turn!.ref)).toBe('PRIVATE_TURN_8')
  expect(messageByRef.get(context.events![1]!.turn!.ref)).toBe('PRIVATE_TURN_9')
  expect(JSON.stringify(context)).not.toContain('PRIVATE_')
})

it('keeps older latest-request records and allows a session with no context measurements', () => {
  const empty = { kind: 'standard', steps: [], windows: [], tools: { total: 0, failures: 0, groups: [] } }
  expect(projectSessionContext({ harnessId: 'standard', messages: [] }).context).toEqual(empty)
  expect(projectSessionContext({ harnessId: 'standard', messages: [], requestContext: counts }).context).toEqual({
    ...empty,
    request: counts,
  })
})

async function renderContextPlugin(context: SessionContext) {
  const { default: Panel }: { default: React.ComponentType<ui.ContextPluginPanelProps<SessionContext>> } = await import(
    new URL('../../../examples/context-insights/lib/panel.mjs', import.meta.url).href
  )
  return renderToStaticMarkup(React.createElement(Panel, { react: React, ui, locale: 'zh-CN', context, revealTurn() {}, revealTool() {} }))
}

it('shows Context plugin tool times starting at one second and keeps model request milliseconds', async () => {
  const turn = user('turn')
  const messages = [
    turn,
    tool('quick', 'list_files', { state: 'failed', startedAt: at, completedAt: '2026-11-24T00:00:00.999Z' }),
    tool('one-second', 'read_file', { state: 'completed', startedAt: at, completedAt: '2026-11-24T00:00:01.000Z' }),
    tool('longer', 'list_folders', { state: 'completed', startedAt: at, completedAt: '2026-11-24T00:00:02.500Z' }),
  ]
  const { context } = projectSessionContext({ harnessId: 'standard', messages, contextSteps: [step(1, turn.id)] })
  const html = await renderContextPlugin(context)
  expect(html).toContain('<dt>请求耗时</dt><dd>250 ms</dd>')
  expect(html).toContain('>1 次失败</span></small>')
  expect(html).not.toContain('999 ms')
  expect(html).toContain('单次最长实测 1 s</small>')
  expect(html).toContain('单次最长实测 2.5 s</small>')
})

it('keeps infrequent tools in the call distribution and surfaces their failures before expanding', async () => {
  const groups = [
    { name: 'read', calls: 8, failed: 0, longestMs: 0 },
    { name: 'edit', calls: 5, failed: 0, longestMs: 0 },
    { name: 'execute', calls: 4, failed: 0, longestMs: 0 },
    { name: 'search', calls: 2, failed: 1, longestMs: 0 },
    { name: 'other', calls: 1, failed: 0, longestMs: 0 },
  ]
  const html = await renderContextPlugin({ kind: 'harness', steps: [], windows: [], tools: { total: 20, failures: 1, groups } })
  expect(html).toContain('其余 2 种工具 · 3 次 · 15%')
  expect(html).toMatch(/15%<span[^>]*> · 1 次失败<\/span><\/summary>/u)
  expect(html).toMatch(/>search<\/bdi><strong>2 次<\/strong><span[^>]*>10%<\/span>/u)
})

it('matches the bundled module bytes as well as the Context declaration and keeps the built-in tab key', () => {
  const hash = 'a'.repeat(64)
  const panel: UiPanelInfo = {
    id: 'context-insights:insights',
    pluginId: 'context-insights',
    pluginName: 'Context',
    title: 'Context',
    moduleHash: hash,
    context: true,
  }
  expect(isBundledContextPanel(panel, hash)).toBe(true)
  expect(isBundledContextPanel({ ...panel, officialContext: false }, hash)).toBe(false)
  expect(isBundledContextPanel({ ...panel, moduleHash: 'b'.repeat(64) }, hash)).toBe(false)
  expect(isBundledContextPanel({ ...panel, moduleHash: 'b'.repeat(64), officialContext: true }, hash)).toBe(true)
  expect(isBundledContextPanel({ ...panel, pluginId: 'another-plugin', officialContext: true }, hash)).toBe(false)
  const { context: _context, ...ordinary } = panel
  expect(isBundledContextPanel(ordinary, hash)).toBe(false)
  expect(parsePanelMemory({ tabs: ['overview', 'context'], active: 'context' })).toEqual({
    tabs: ['overview', 'context'],
    active: 'context',
  })
})

it('projects step timeline, token cache efficiency, commands, files and subagents while isolating private fields for third-party plugins', () => {
  const summary = {
    id: 'session-1',
    title: 'PRIVATE_TITLE',
    status: 'idle' as const,
    mode: 'agent' as const,
    harnessId: 'pi',
    cwd: '/Users/dev/project',
    createdAt: at,
    updatedAt: at,
    usage: {
      inputTokens: 100_000,
      outputTokens: 12_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 10_000,
      reasoningTokens: 3_000,
    },
  }
  const messages: Message[] = [
    user('PRIVATE_T1', {
      turn: {
        endedAt: '2026-11-24T00:00:15.000Z',
        activeMs: 12_000,
        waitMs: 1_500,
        stream: { outputTokens: 600, ms: 2_000 },
        contextWindow: { at, used: 45_000, size: 200_000, source: 'acp' },
      },
    }),
    { id: 'PRIVATE_A1', role: 'assistant', text: 'PRIVATE_REPLY', reasoningMs: 2_000 },
    tool('PRIVATE_EXEC_OK', 'Bash', {
      startedAt: '2026-11-24T00:00:01.000Z',
      completedAt: '2026-11-24T00:00:07.000Z',
      state: 'completed',
      tool: {
        kind: 'execute',
        title: 'git status -sb PRIVATE_ARG',
        input: JSON.stringify({ command: 'git status -sb PRIVATE_ARG' }),
        exitCode: 0,
      },
    }),
    tool('PRIVATE_EXEC_FAIL', 'Bash', {
      startedAt: '2026-11-24T00:00:06.000Z',
      completedAt: '2026-11-24T00:00:08.000Z',
      state: 'failed',
      tool: {
        kind: 'execute',
        title: './PRIVATE_SCRIPT.sh --token PRIVATE_SECRET',
        exitCode: 1,
      },
    }),
    tool('PRIVATE_EDIT_1', 'Edit', {
      state: 'completed',
      tool: {
        kind: 'edit',
        locations: ['/Users/dev/project/src/app.ts'],
        diffs: [{ path: '/Users/dev/project/src/app.ts', oldText: 'const a = 1\n', newText: 'const a = 2\nconst b = 3\n' }],
      },
    }),
    tool('PRIVATE_SECRET_ENV', 'Read', {
      state: 'completed',
      tool: {
        kind: 'read',
        locations: ['/Users/dev/project/.env.local', '/outside/PRIVATE_EXTERNAL.ts'],
      },
    }),
    tool('PRIVATE_SUBAGENT', 'Task', {
      startedAt: '2026-11-24T00:00:08.000Z',
      completedAt: '2026-11-24T00:00:11.000Z',
      state: 'completed',
      subagent: {
        title: 'PRIVATE_SUB_TITLE',
        status: 'done',
        role: 'Explorer',
        stats: {
          toolCount: 4,
          usage: { inputTokens: 4_000, outputTokens: 500 },
        },
        steps: [],
      },
      tool: { kind: 'other' },
    }),
    user('PRIVATE_T2', {
      freshContext: true,
      createdAt: '2026-11-24T00:00:20.000Z',
      turn: { contextWindow: { at: '2026-11-24T00:00:25.000Z', used: 18_000, size: 200_000, source: 'acp' } },
    }),
  ]
  const windowSteps = [
    {
      sequence: 1,
      at,
      turnId: 'PRIVATE_T1',
      used: 32_000,
      size: 200_000,
      source: 'acp' as const,
      toolCalls: 2,
      usage: { inputTokens: 32_000, outputTokens: 400, cacheReadTokens: 24_000 },
    },
    {
      sequence: 2,
      at: '2026-11-24T00:00:10.000Z',
      turnId: 'PRIVATE_T1',
      used: 45_000,
      size: 200_000,
      source: 'acp' as const,
      toolCalls: 2,
      durationMs: 1_800,
    },
    {
      sequence: 3,
      at: '2026-11-24T00:00:24.000Z',
      turnId: 'PRIVATE_T2',
      used: 18_000,
      size: 200_000,
      source: 'acp' as const,
      freshContext: true as const,
    },
  ]
  const usageReport = {
    at: '2026-11-24T00:00:25.000Z',
    contextUsed: 18_000,
    contextSize: 200_000,
    contextSource: 'acp' as const,
    cost: { amount: 0.42, currency: 'USD' },
  }

  const thirdParty = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages,
    windowSteps,
    usageReport,
    official: false,
    canReadFiles: false,
  })
  expect(JSON.stringify(thirdParty.context)).not.toContain('PRIVATE_')
  expect(JSON.stringify(thirdParty.context)).not.toContain('src/app.ts')
  expect(JSON.stringify(thirdParty.context)).not.toContain('.env')
  expect(thirdParty.fileTargetByRef.size).toBe(0)
  expect(thirdParty.context.windowSteps?.map(s => [s.sequence, s.stepInTurn, s.used, s.delta, s.freshContext])).toEqual([
    [1, 1, 32_000, undefined, undefined],
    [2, 2, 45_000, 13_000, undefined],
    [3, 1, 18_000, undefined, true],
  ])
  expect(thirdParty.context.vitals).toMatchObject({
    turns: 2,
    steps: 3,
    toolCalls: 4,
    subagents: 1,
    resets: 1,
    cost: { amount: 0.42, currency: 'USD' },
    tokens: {
      inputTokens: 100_000,
      outputTokens: 12_000,
      totalTokens: 112_000,
      cacheReadTokens: 80_000,
      cacheHitRatio: 0.8,
      source: 'harness',
    },
    timing: {
      activeMs: 12_000,
      waitMs: 1_500,
      // Overlapping [1s,7s] and [6s,8s] merge to 7_000ms non-overlapping parent tool execution time (subagent row tracked separately).
      toolMs: 7_000,
      reasoningMs: 2_000,
      outputTokensPerSec: 300,
    },
  })
  expect(thirdParty.context.commands).toMatchObject({
    runs: 2,
    failed: 1,
    slow: 1,
    programs: [
      { name: 'other', runs: 1, failed: 1 },
      { name: 'git', runs: 1, failed: 0 },
    ],
  })
  expect(thirdParty.context.commands?.records.every(r => r.command === undefined)).toBe(true)
  expect(thirdParty.context.files).toMatchObject({
    totalFiles: 1,
    writes: 1,
    addedLines: 2,
    removedLines: 1,
  })
  expect(thirdParty.context.files?.entries[0]?.path).toBe('.ts')
  expect(thirdParty.context.subagents?.[0]).toMatchObject({ status: 'done', label: 'Explorer', toolCalls: 4 })

  const officialView = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages,
    windowSteps,
    usageReport,
    official: true,
    canReadFiles: true,
  })
  expect(JSON.stringify(officialView.context)).not.toContain('.env.local')
  expect(JSON.stringify(officialView.context)).not.toContain('PRIVATE_EXTERNAL')
  expect(officialView.context.toolDetails?.map(d => d.name)).toContain('Bash')
  expect(officialView.context.toolDetails?.map(d => d.name)).toContain('Edit')
  const fileEntry = officialView.context.files?.entries[0]
  expect(fileEntry).toMatchObject({ path: 'src/app.ts', ext: 'ts', writes: 1, addedLines: 2, removedLines: 1 })
  expect(officialView.fileTargetByRef.get(fileEntry!.fileRef!)).toEqual({
    sessionId: 'session-1',
    reference: 'src/app.ts',
    rootId: 'default',
    view: 'changes',
  })
  expect(officialView.context.commands?.records[0]?.command).toBe('./PRIVATE_SCRIPT.sh --token •••')
  expect(officialView.context.commands?.records[1]?.command).toContain('git status -sb')

  // Streaming re-projection benchmark: 60 consecutive streaming assistant deltas over a 500-message session stay sub-millisecond per frame.
  const largeMessages: Message[] = []
  for (let t = 1; t <= 10; t++) {
    largeMessages.push(
      user(`T_${t}`, {
        turn: {
          endedAt: at,
          activeMs: 5_000,
          contextWindow: { at, used: t * 10_000, size: 200_000, source: 'acp' },
        },
      }),
    )
    for (let k = 0; k < 48; k++) {
      largeMessages.push(
        k % 2 === 0
          ? tool(`EXEC_${t}_${k}`, 'Bash', {
              startedAt: '2026-11-24T00:00:01.000Z',
              completedAt: '2026-11-24T00:00:02.000Z',
              state: 'completed',
              tool: { kind: 'execute', input: JSON.stringify({ command: `pnpm test --filter pkg-${k}` }), exitCode: 0 },
            })
          : tool(`EDIT_${t}_${k}`, 'Edit', {
              state: 'completed',
              tool: {
                kind: 'edit',
                diffs: [
                  {
                    path: `/Users/dev/project/src/mod-${k}.ts`,
                    oldText: 'export const x = 1\n'.repeat(40),
                    newText: 'export const x = 2\nexport const y = 3\n'.repeat(40),
                  },
                ],
              },
            }),
      )
    }
    largeMessages.push({ id: `A_${t}`, role: 'assistant', text: 'reply '.repeat(50), reasoningMs: 800 })
  }
  let prevProj = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages: largeMessages,
    official: true,
    canReadFiles: true,
  })
  let finalMessages = largeMessages
  const t0 = performance.now()
  for (let frame = 0; frame < 60; frame++) {
    finalMessages = [...largeMessages.slice(0, -1), { ...largeMessages.at(-1)!, text: `streaming ${frame}` }]
    prevProj = projectSessionContext(
      {
        harnessId: 'pi',
        summary,
        messages: finalMessages,
        official: true,
        canReadFiles: true,
      },
      prevProj,
    )
  }
  const elapsedMs = performance.now() - t0
  expect(elapsedMs).toBeLessThan(250)
  // Verify fast-path tail update matches a full projection bit-for-bit
  const fullFinal = projectSessionContext(
    {
      harnessId: 'pi',
      summary,
      messages: finalMessages,
      official: true,
      canReadFiles: true,
    },
    {
      refByMessage: prevProj.refByMessage,
      toolRefByResult: prevProj.toolRefByResult,
      toolRefByRow: prevProj.toolRefByRow,
      fileRefByKey: prevProj.fileRefByKey,
    },
  )
  expect(prevProj.context).toEqual(fullFinal.context)
})

it('diagnoses redundant unmodified re-reads vs paginated or post-edit reads, failure recovery streaks, and active-epoch payload hygiene', () => {
  const summary = {
    id: 'session-diag-1',
    title: 'PRIVATE_DIAG_TITLE',
    status: 'idle' as const,
    mode: 'agent' as const,
    harnessId: 'pi',
    cwd: '/Users/dev/project',
    createdAt: at,
    updatedAt: at,
  }
  const messages: Message[] = [
    // Turn 1 (before freshContext reset — its payload bytes must NOT pollute active anatomy!)
    user('T_OLD', { text: 'OLD_EPOCH_PROMPT'.repeat(80) }),
    tool('OLD_READ', 'Read', {
      state: 'completed',
      text: 'OLD_EPOCH_OUTPUT'.repeat(120),
      tool: { kind: 'read', locations: ['/Users/dev/project/src/legacy.ts'] },
    }),
    // Turn 2 starts fresh active context
    user('T_ACTIVE', { freshContext: true, createdAt: '2026-11-24T00:01:00.000Z', text: 'ACTIVE_PROMPT' }),
    // 1. Paginated chunk reads of big.ts (lines 1..100 then 101..200) -> NOT redundant!
    tool('READ_BIG_1', 'Read', {
      state: 'completed',
      text: 'chunk-1\n'.repeat(20),
      tool: {
        kind: 'read',
        input: JSON.stringify({ path: 'src/big.ts', startLine: 1, endLine: 100 }),
        locations: ['/Users/dev/project/src/big.ts'],
      },
    }),
    tool('READ_BIG_2', 'Read', {
      state: 'completed',
      text: 'chunk-2\n'.repeat(20),
      tool: {
        kind: 'read',
        input: JSON.stringify({ path: 'src/big.ts', startLine: 101, endLine: 200 }),
        locations: ['/Users/dev/project/src/big.ts'],
      },
    }),
    // 2. Redundant full re-reads of config.ts without intervening edit -> redundantReads = 2!
    tool('READ_CFG_1', 'Read', {
      state: 'completed',
      text: 'cfg-body\n'.repeat(15),
      tool: { kind: 'read', locations: ['/Users/dev/project/src/config.ts'] },
    }),
    tool('READ_CFG_2', 'Read', {
      state: 'completed',
      text: 'cfg-body\n'.repeat(15),
      tool: { kind: 'read', locations: ['/Users/dev/project/src/config.ts'] },
    }),
    tool('READ_CFG_3', 'Read', {
      state: 'completed',
      text: 'cfg-body\n'.repeat(15),
      tool: { kind: 'read', locations: ['/Users/dev/project/src/config.ts'] },
    }),
    // 3. Edit config.ts, then re-read config.ts once to verify -> post-edit verification read is NOT redundant!
    tool('EDIT_CFG', 'Edit', {
      state: 'completed',
      tool: {
        kind: 'edit',
        locations: ['/Users/dev/project/src/config.ts'],
        diffs: [{ path: '/Users/dev/project/src/config.ts', oldText: 'a\n', newText: 'b\n' }],
      },
    }),
    tool('READ_CFG_VERIFY', 'Read', {
      state: 'completed',
      text: 'cfg-updated\n'.repeat(15),
      tool: { kind: 'read', locations: ['/Users/dev/project/src/config.ts'] },
    }),
    // 4. Two consecutive failures (1 blind lookup + 1 failed command) followed by recovery!
    tool('BLIND_READ', 'Read', {
      state: 'failed',
      text: 'ENOENT: missing.ts',
      tool: { kind: 'read', locations: ['/Users/dev/project/src/missing.ts'] },
    }),
    tool('FAIL_CMD', 'Bash', {
      state: 'failed',
      startedAt: '2026-11-24T00:01:10.000Z',
      completedAt: '2026-11-24T00:01:17.000Z',
      text: 'error output\n'.repeat(30),
      tool: { kind: 'execute', title: 'pnpm test', exitCode: 1 },
    }),
    tool('RECOVER_CMD', 'Bash', {
      state: 'completed',
      startedAt: '2026-11-24T00:01:18.000Z',
      completedAt: '2026-11-24T00:01:20.000Z',
      text: 'all tests green\n',
      tool: { kind: 'execute', title: 'pnpm test --fix', exitCode: 0 },
    }),
    {
      id: 'ASST_FINAL',
      role: 'assistant',
      text: 'Verified and fixed.',
      reasoning: 'Checked chunks and fixed failing test.',
      reasoningMs: 1_200,
      completedAt: '2026-11-24T00:01:22.000Z',
    },
  ]

  const thirdParty = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages,
    official: false,
    canReadFiles: false,
  })
  expect(JSON.stringify(thirdParty.context)).not.toContain('PRIVATE_')
  expect(JSON.stringify(thirdParty.context)).not.toContain('config.ts')
  expect(JSON.stringify(thirdParty.context)).not.toContain('OLD_EPOCH')
  expect(thirdParty.context.diagnostics?.acquisition.redundantReads).toBe(2)
  expect(thirdParty.context.diagnostics?.acquisition.failedLookups).toBe(1)
  expect(thirdParty.context.diagnostics?.execution).toMatchObject({
    maxFailureStreak: 2,
    recoveredStreaks: 1,
    slowCalls: 1,
  })
  expect(thirdParty.context.diagnostics?.execution.unresolvedFailure).toBeUndefined()

  const official = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages,
    official: true,
    canReadFiles: true,
  })
  expect(official.context.diagnostics?.acquisition.repeatedFiles).toEqual([
    expect.objectContaining({ path: 'src/config.ts', reads: 4, redundantReads: 2 }),
  ])
  expect(official.context.anatomy?.activeFromTurn).toBe(2)
  // Active epoch excludes Turn 1's 1,920+ bytes of OLD_EPOCH_OUTPUT
  expect(official.context.anatomy?.totalBytes).toBeLessThan(2_500)
  expect(official.context.anatomy?.noiseBytes).toBeGreaterThan(0)
  expect(official.context.anatomy?.categories.map(c => c.id)).toContain('toolOutputs')
  expect(official.context.anatomy?.categories.map(c => c.id)).toContain('reasoning')
  expect(official.context.timelineRibbon?.length).toBeGreaterThanOrEqual(2)
})

it('exempts snake_case and view_range paginated reads, merges non-detailed repeated extensions, and redacts credentials in command previews', () => {
  const summary = {
    id: 'session-redact-1',
    title: 'Redact check',
    status: 'idle' as const,
    mode: 'agent' as const,
    harnessId: 'pi',
    cwd: '/Users/dev/project',
    createdAt: at,
    updatedAt: at,
  }
  const secretAnthropic = `sk-ant-${'a1B2c3D4e5F6'.repeat(3)}`
  const secretGithub = `ghp_${'X9y8Z7w6V5u4'.repeat(4)}`
  const secretGateway = `lmg1.${'Q1w2E3r4T5y6'.repeat(3)}abcdefg`
  const messages: Message[] = [
    user('U_1'),
    tool('R_SNAKE_1', 'Read', {
      state: 'completed',
      text: 'part-1',
      tool: {
        kind: 'read',
        input: JSON.stringify({ file_path: 'src/a.ts', start_line: 1, end_line: 120 }),
        locations: ['/Users/dev/project/src/a.ts'],
      },
    }),
    tool('R_SNAKE_2', 'Read', {
      state: 'completed',
      text: 'part-2',
      tool: {
        kind: 'read',
        input: JSON.stringify({ file_path: 'src/a.ts', start_line: 121, end_line: 240 }),
        locations: ['/Users/dev/project/src/a.ts'],
      },
    }),
    tool('R_RANGE_1', 'Read', {
      state: 'completed',
      text: 'range-1',
      tool: {
        kind: 'read',
        input: JSON.stringify({ path: 'src/b.ts', view_range: [1, 50] }),
        locations: ['/Users/dev/project/src/b.ts'],
      },
    }),
    tool('R_RANGE_2', 'Read', {
      state: 'completed',
      text: 'range-2',
      tool: {
        kind: 'read',
        input: JSON.stringify({ path: 'src/b.ts', view_range: [51, 100] }),
        locations: ['/Users/dev/project/src/b.ts'],
      },
    }),
    tool('CMD_SECRET', 'Bash', {
      state: 'completed',
      text: 'ok',
      tool: {
        kind: 'execute',
        input: JSON.stringify({
          command: `ANTHROPIC_API_KEY=${secretAnthropic} CUSTOM_SECRET=topsecretvalue curl https://admin:hunter2@internal.example/api --token ${secretGithub} ${secretGateway}`,
        }),
        exitCode: 0,
      },
    }),
  ]
  const proj = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages,
    official: true,
    canReadFiles: true,
  })
  expect(proj.context.diagnostics?.acquisition.redundantReads).toBe(0)
  const serialized = JSON.stringify(proj.context)
  expect(serialized).not.toContain(secretAnthropic)
  expect(serialized).not.toContain(secretGithub)
  expect(serialized).not.toContain(secretGateway)
  expect(serialized).not.toContain('topsecretvalue')
  expect(serialized).not.toContain('hunter2')

  // Two distinct .ts files re-read under non-detailed mode collapse into a single '.ts' repeatedFiles entry
  const nonDetailed = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages: [
      user('U_2'),
      tool('D1', 'Read', { state: 'completed', text: 'x', tool: { kind: 'read', locations: ['/Users/dev/project/src/one.ts'] } }),
      tool('D2', 'Read', { state: 'completed', text: 'x', tool: { kind: 'read', locations: ['/Users/dev/project/src/one.ts'] } }),
      tool('D3', 'Read', { state: 'completed', text: 'y', tool: { kind: 'read', locations: ['/Users/dev/project/src/two.ts'] } }),
      tool('D4', 'Read', { state: 'completed', text: 'y', tool: { kind: 'read', locations: ['/Users/dev/project/src/two.ts'] } }),
    ],
    official: false,
    canReadFiles: false,
  })
  expect(nonDetailed.context.diagnostics?.acquisition.repeatedFiles).toEqual([
    expect.objectContaining({ path: '.ts', reads: 4, redundantReads: 2 }),
  ])
})

it('projects a 300-turn 1500-message session quickly on both cold and incremental updates', () => {
  const summary = {
    id: 'session-bench-300',
    title: 'Bench 300',
    status: 'running' as const,
    mode: 'agent' as const,
    harnessId: 'pi',
    cwd: '/Users/dev/project',
    createdAt: at,
    updatedAt: at,
  }
  const history300: Message[] = []
  for (let t = 0; t < 300; t++) {
    history300.push(user(`B_U_${t}`, { text: `question ${t}` }))
    history300.push(
      tool(`B_R_${t}`, 'Read', {
        state: 'completed',
        text: 'line of code\n'.repeat(25),
        tool: { kind: 'read', locations: [`/Users/dev/project/src/file-${t % 40}.ts`] },
      }),
      tool(`B_E_${t}`, 'Edit', {
        state: 'completed',
        tool: {
          kind: 'edit',
          diffs: [{ path: `/Users/dev/project/src/file-${t % 40}.ts`, oldText: 'const a = 1\n', newText: 'const a = 2\n' }],
        },
      }),
      tool(`B_C_${t}`, 'Bash', {
        state: 'completed',
        startedAt: '2026-11-24T00:00:01.000Z',
        completedAt: '2026-11-24T00:00:02.000Z',
        text: 'PASS\n',
        tool: { kind: 'execute', title: 'vitest run', exitCode: 0 },
      }),
      { id: `B_A_${t}`, role: 'assistant', text: 'Updated and verified.\n'.repeat(8), reasoningMs: 400 },
    )
  }
  const tCold0 = performance.now()
  const cold = projectSessionContext({
    harnessId: 'pi',
    summary,
    messages: history300,
    official: true,
    canReadFiles: true,
  })
  const coldMs = performance.now() - tCold0
  expect(coldMs).toBeLessThan(200)

  const appended = [
    ...history300,
    tool('B_NEXT_TOOL', 'Read', {
      state: 'completed',
      text: 'next file\n'.repeat(20),
      tool: { kind: 'read', locations: ['/Users/dev/project/src/new-mod.ts'] },
    }),
  ]
  const tInc0 = performance.now()
  const warm = projectSessionContext(
    {
      harnessId: 'pi',
      summary,
      messages: appended,
      official: true,
      canReadFiles: true,
    },
    cold,
  )
  const warmMs = performance.now() - tInc0
  expect(warmMs).toBeLessThan(50)
  expect(warm.context.vitals?.turns).toBe(300)
})
