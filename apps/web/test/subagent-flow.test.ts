import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Approval, Message, Subagent, TaskDetail } from '@latch-code/protocol'
import {
  cleanDelegationPreview,
  cleanSubagentResult,
  hasActiveSubagent,
  isSubagentWaitPlaceholder,
  joinSubagentSteps,
  projectTurns,
  runStatus,
  subagentChildCount,
  subagentDuration,
  subagentStepCount,
  subagentTicker,
  subagentTreeTicker,
} from '../src/conversation.ts'
import {
  SubagentApprovals,
  SubagentConversation,
  SubagentGroup,
  SubagentInspect,
  SubagentInspectedId,
  SubagentRow,
  SubagentStop,
} from '../src/components/SubagentRow.tsx'
import { Transcript } from '../src/components/Transcript.tsx'
import { TranscriptHydrationContext } from '../src/components/transcriptHydration.ts'
import { OverviewAgentSection } from '../src/shell/OverviewAgentSection.tsx'
import { overviewAgents } from '../src/shell/overviewAgents.ts'
import { SubagentInspector } from '../src/shell/SubagentInspector.tsx'
import { activityWords } from '../src/sessions.ts'

const readStep = (id: string, path: string): Message => ({
  id,
  role: 'tool',
  toolName: 'read_file',
  state: 'completed',
  text: '',
  tool: { kind: 'read', title: `Read ${path}`, locations: [path] },
})

const subagentMessage = (id: string, subagent: Subagent, extra: Partial<Message> = {}): Message => ({
  id,
  role: 'tool',
  state: 'completed',
  text: 'Subagent',
  subagent,
  ...extra,
})

describe('subagent execution flow presentation', () => {
  it('prioritizes open approvals, active tools, results, and envelope state in subagentTicker', () => {
    const approval: Approval = {
      id: 'ap-1',
      sessionId: 's',
      subagentId: 'sub-1',
      toolName: 'write_file',
      reason: 'Write',
      requestedAt: '2026-12-01T00:00:00.000Z',
      tool: { kind: 'edit', toolTitle: '写入文件', locations: ['src/index.ts'] },
    }
    const base: Subagent = {
      title: 'Worker',
      status: 'running',
      observability: 'envelope',
      steps: [],
    }
    expect(subagentTicker(base)).toBe('后台运行中')
    expect(subagentTicker(base, approval)).toContain('需要你审批：')

    const runningTool: Subagent = {
      title: 'Worker',
      status: 'running',
      steps: [
        {
          id: 't1',
          role: 'tool',
          toolName: 'shell',
          state: 'running',
          text: '',
          tool: { kind: 'execute', input: JSON.stringify({ command: 'pnpm test' }) },
        },
      ],
    }
    expect(subagentTicker(runningTool)).toBe('运行 pnpm test')
    expect(subagentTicker({ ...runningTool, steps: [readStep('last', 'latest.ts')] })).toBe('读取 latest.ts')

    const settled: Subagent = {
      title: 'Output 123 Worker',
      status: 'done',
      result: '123\nextra line',
      steps: [{ id: 'a1', role: 'assistant', text: 'working...' }],
    }
    expect(subagentTicker(settled)).toBe('123')
  })

  it('folds consecutive tools between visible messages, edits and failed steps', () => {
    const steps: Message[] = [
      readStep('r1', 'a.ts'),
      readStep('r2', 'b.ts'),
      readStep('r3', 'c.ts'),
      { id: 'e1', role: 'tool', toolName: 'edit_file', state: 'completed', text: '', tool: { kind: 'edit', locations: ['a.ts'] } },
      readStep('r4', 'd.ts'),
      readStep('r5', 'e.ts'),
      { id: 'c1', role: 'tool', toolName: 'shell', state: 'completed', text: '', tool: { kind: 'execute', input: '{"command":"ls"}' } },
      { id: 'n1', role: 'assistant', text: 'done' },
      { ...readStep('f1', 'bad.ts'), state: 'failed' },
      { ...readStep('p1', 'wait.ts'), state: 'awaiting-approval' },
      { ...readStep('r6', 'ongoing.ts'), state: 'running' },
    ]
    const joined = joinSubagentSteps(steps)
    expect(joined.map(item => (item.kind === 'run' ? `run:${item.messages.length}` : `step:${item.message.id}`))).toEqual([
      'run:3',
      'step:e1',
      'run:3',
      'step:n1',
      'step:f1',
      'step:p1',
      'run:1',
    ])
  })

  it('groups quiet model judgments while keeping decisions visible', () => {
    const judged = (id: string, judgement: NonNullable<NonNullable<Message['tool']>['judged']>): Message => ({
      ...readStep(id, `${id}.ts`),
      tool: { kind: 'read', judged: judgement },
    })
    const finished = [
      judged('first', { by: 'Codex', outcome: 'unasked' }),
      readStep('second', 'second.ts'),
      judged('third', { by: 'Latch 内置', outcome: 'approved', own: true }),
    ]
    expect(joinSubagentSteps(finished)).toEqual([{ kind: 'run', messages: finished }])
    const exceptions = [
      judged('denied', { by: 'Codex', outcome: 'denied' }),
      judged('none', { by: 'Codex', outcome: 'none' }),
      judged('referred', { by: 'Latch 内置', outcome: 'referred', own: true }),
      judged('own-unasked', { by: 'Latch 内置', outcome: 'unasked', own: true }),
      { ...readStep('allowed', 'file.ts'), tool: { kind: 'read', decision: { outcome: 'allowed', at: '2026-12-01T00:00:00Z' } } },
    ] satisfies Message[]
    for (const exception of exceptions) {
      const steps = [finished[0]!, finished[1]!, exception, finished[2]!]
      expect(joinSubagentSteps(steps)).toEqual([
        { kind: 'run', messages: finished.slice(0, 2) },
        { kind: 'step', message: exception },
        { kind: 'run', messages: [finished[2]] },
      ])
    }
  })

  it('keeps exceptions and live children visible ahead of recent entries and can reveal the older ones', () => {
    const steps: Message[] = [
      { id: 'first', role: 'assistant', text: 'Earlier response' },
      { ...readStep('failed', 'failed.ts'), state: 'failed' },
      { ...readStep('pending', 'pending.ts'), state: 'awaiting-approval' },
      subagentMessage('nested', { title: 'Active member', status: 'running', stoppable: true, steps: [] }),
      ...Array.from({ length: 240 }, (_, i): Message => ({ id: String(i), role: 'assistant', text: `Response ${i}` })),
    ]
    const conversation = createElement(SubagentConversation, {
      agent: { title: 'Reviewer', status: 'running', steps },
      approvals: [],
      frozen: false,
      onInspect: () => {},
    })
    const initial = renderToStaticMarkup(conversation)
    expect(initial).not.toContain('Earlier response')
    expect(initial).toContain('查看更早的记录')
    expect(initial).toContain('failed.ts')
    expect(initial).toContain('pending.ts')
    expect(initial).toContain('Active member')
    expect(initial).toContain('Response 239')
    for (const value of [{ forceMount: true }, { forceMount: false, revealMessageId: 'first' }]) {
      const full = renderToStaticMarkup(createElement(TranscriptHydrationContext.Provider, { value }, conversation))
      expect(full).toContain('Earlier response')
      expect(full).not.toContain('查看更早的记录')
    }
  })

  it('reports awaitingSubagents in activityWords and runStatus while reactive wakeup waits', () => {
    const live = {
      runId: 'r1',
      activity: 'tool' as const,
      since: '2026-12-01T10:00:01.000Z',
      lastEventAt: '2026-12-01T10:00:01.000Z',
      awaitingSubagents: 2,
      runStartedAt: '2026-12-01T10:00:00.000Z',
    }
    expect(activityWords(live)).toBe('等 2 个子 Agent')
    const detail: TaskDetail = {
      summary: {
        id: 's1',
        harnessId: 'antigravity',
        title: 'Test',
        status: 'running',
        updatedAt: '2026-12-01T10:00:05.000Z',
        live,
      },
      runStartedAt: '2026-12-01T10:00:00.000Z',
      messages: [],
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    const status = runStatus(detail, {
      cancelling: false,
      approvals: 0,
      hostNow: Date.parse('2026-12-01T10:00:05.000Z'),
      harness: 'Antigravity',
    })
    expect(status).toEqual({
      tone: 'plain',
      text: '等待 2 个子 Agent 返回结果…',
      clock: '0:05',
    })
    expect(status.inHeader).toBeUndefined()
  })

  it('keeps settled thoughts settled and suppresses ThinkingLine while awaitingSubagents is active, without masking live reasoning', () => {
    const runningChild = (id: string, title: string) =>
      subagentMessage(id, { title, role: 'research', status: 'running', observability: 'streamed', steps: [] }, { state: 'running' })
    const renderTurn = (messages: Message[], live: NonNullable<TaskDetail['summary']['live']>, extra: Partial<TaskDetail> = {}) => {
      const detail: TaskDetail = {
        summary: {
          id: 's-sub',
          harnessId: 'antigravity',
          title: 'Subagents',
          status: 'running',
          updatedAt: '2026-12-01T10:00:05.000Z',
          live,
        },
        runStartedAt: '2026-12-01T10:00:00.000Z',
        messages,
        approvals: [],
        liveText: '',
        cursor: 1,
        ...extra,
      }
      return renderToStaticMarkup(
        createElement(Transcript, {
          detail,
          projection: projectTurns(detail.messages),
          approvals: [],
          harnessName: 'Antigravity',
          active: true,
        }),
      )
    }
    const baseLive = {
      runId: 'r1',
      activity: 'tool' as const,
      since: '2026-12-01T10:00:01.000Z',
      lastEventAt: '2026-12-01T10:00:01.000Z',
      runStartedAt: '2026-12-01T10:00:00.000Z',
    }
    const baseMessages: Message[] = [
      { id: 'u1', role: 'user', text: 'Run checks' },
      runningChild('sub-1', 'Alpha'),
      runningChild('sub-2', 'Beta'),
    ]

    // Settled lone thought after running subagents stays 思考了 4 秒 rather than turning back into 思考中.
    const withSettledThought = renderTurn(
      [...baseMessages, { id: 't1', role: 'assistant', text: '', reasoning: 'Dispatched.', reasoningMs: 4_000 }],
      { ...baseLive, awaitingSubagents: 2 },
    )
    expect(withSettledThought).toContain('思考了 4 秒')
    expect(withSettledThought).not.toContain('思考中')
    expect(withSettledThought).not.toContain('thinking-line')
    expect(withSettledThought).toContain('等待 2 个子 Agent 返回结果…')

    // Trailing running subagents alone also suppress ThinkingLine when awaitingSubagents is shown.
    const subagentsOnly = renderTurn(baseMessages, { ...baseLive, awaitingSubagents: 2 })
    expect(subagentsOnly).not.toContain('thinking-line')
    expect(subagentsOnly).not.toContain('思考中')
    expect(subagentsOnly).toContain('等待 2 个子 Agent 返回结果…')

    // Active parent live reasoning alongside running subagents is not masked by the subagent rows.
    const activeReasoning = renderTurn(
      baseMessages,
      { ...baseLive, activity: 'model' },
      { liveReasoning: 'Comparing results', liveReasoningStartedAt: '2026-12-01T10:00:02.000Z', liveMessageId: 'live-1' },
    )
    expect(activeReasoning).toContain('思考中')
    expect(activeReasoning).toContain('is-live')
    expect(activeReasoning).not.toContain('等待 2 个子 Agent 返回结果…')
  })

  it('switches between members of the same parent turn and locates nested members at their original row', () => {
    const member = (id: string, steps: Message[] = []) => subagentMessage(id, { title: 'Reviewer', steps })
    const members = overviewAgents(
      'session',
      [],
      [
        member('first', [member('nested', [member('leaf')])]),
        { id: 'steer', role: 'user', text: 'One more check', steered: true },
        member('second'),
        { id: 'later', role: 'user', text: 'Review again' },
        member('third'),
      ],
      [],
    ).children
    expect(members.find(member => member.id === 'second')?.siblingIds).toEqual(['first', 'second'])
    expect(members.find(member => member.id === 'third')?.siblingIds).toEqual(['third'])
    expect(members.find(member => member.id === 'leaf')?.rootId).toBe('first')
  })

  it('keeps the parent row compact and opens the same recorded instructions, tools and reply as a conversation', () => {
    const worker1 = subagentMessage(
      'sub-1',
      {
        title: 'Output 123 Worker',
        role: 'research',
        model: 'Gemini 4 Carbon',
        workspaceMode: 'branch',
        observability: 'streamed',
        prompt: 'Reply immediately with only: 123',
        result: '123',
        status: 'done',
        stats: {
          toolCount: 3,
          usage: { inputTokens: 100, outputTokens: 20 },
          startedAt: '2026-12-01T10:00:00.000Z',
          completedAt: '2026-12-01T10:00:04.000Z',
        },
        steps: [
          readStep('r1', 'a.ts'),
          readStep('r2', 'b.ts'),
          readStep('r3', 'c.ts'),
          { id: 'u-follow', role: 'user', text: 'Double check' },
          { id: 'a-final', role: 'assistant', text: '123' },
        ],
      },
      { createdAt: '2026-12-01T10:00:00.000Z' },
    )
    const worker2 = subagentMessage(
      'sub-2',
      {
        title: 'Output 456 Worker',
        observability: 'envelope',
        status: 'running',
        steps: [],
      },
      { createdAt: '2026-12-01T10:00:01.000Z' },
    )

    expect(subagentStepCount(worker1.subagent!)).toBe(3)
    expect(subagentDuration(worker1.subagent!, worker1, Date.now())).toEqual({ ms: 4000, live: false })

    const rowHtml = renderToStaticMarkup(
      createElement(SubagentInspect.Provider, { value: () => {} }, createElement(SubagentRow, { message: worker1, frozen: false })),
    )
    expect(rowHtml).toContain('Output 123 Worker')
    expect(rowHtml).toContain('research')
    expect(rowHtml).toContain('独立分支')
    expect(rowHtml).not.toContain('Double check')
    expect(rowHtml).not.toContain('subagent-tool-history')
    expect(rowHtml).not.toContain('aria-expanded')
    // A history preview with no navigation still offers the contents in place.
    const envelopeHtml = renderToStaticMarkup(createElement(SubagentRow, { message: worker2, frozen: false }))
    expect(envelopeHtml).toContain('此 Harness 只报告任务与结果')
    expect(envelopeHtml).not.toContain('没有输出')

    const groupHtml = renderToStaticMarkup(
      createElement(
        SubagentApprovals.Provider,
        { value: [] },
        createElement(SubagentGroup, { messages: [worker1, worker2], frozen: false }),
      ),
    )
    expect(groupHtml).toContain('2 个子 Agent')
    expect(groupHtml).toContain('1 运行中')
    expect(groupHtml).toContain('1 已完成')

    const parentRequest: Message = { id: 'user', role: 'user', text: 'Entire team request', teamRequest: true }
    worker2.subagent!.team = { id: 'team', memberId: 'second', userMessageId: parentRequest.id }
    const roster = overviewAgents('s1', [], [parentRequest, worker1, worker2], [])
    const envelope = renderToStaticMarkup(
      createElement(SubagentInspector, {
        row: roster.children.find(r => r.id === 'sub-2')!,
        approvals: [],
        connected: true,
        onBack: () => {},
        onInspect: () => {},
        onReveal: () => {},
        onReview: () => {},
      }),
    )
    expect(envelope).not.toContain(parentRequest.text)
    expect(envelope).toContain('此 Harness 只报告任务与结果')
    expect(roster.children[0]!.siblingIds).toEqual(['sub-1', 'sub-2'])
    const inspectorHtml = renderToStaticMarkup(
      createElement(SubagentInspector, {
        row: roster.children.find(r => r.id === 'sub-1')!,
        approvals: [],
        connected: true,
        onBack: () => {},
        onInspect: () => {},
        onReveal: () => {},
        onReview: () => {},
        onFollowUp: () => {},
      }),
    )
    expect(inspectorHtml).toContain('回主对话追问')
    expect(inspectorHtml).toContain('子 Agent 对话')
    expect(inspectorHtml).toContain('主 Agent · 任务指令')
    expect(inspectorHtml).toContain('读取 3 个文件')
    expect(inspectorHtml).toContain('主 Agent · 追加指令')
    expect(inspectorHtml).toContain('Double check')
    expect(inspectorHtml).toContain('Output 123 Worker · 结论回报')
    expect(inspectorHtml.match(/>123</gu)).toHaveLength(1)
    expect(inspectorHtml.indexOf('>123<')).toBeLessThan(inspectorHtml.indexOf('主 Agent · 任务指令'))
    expect(inspectorHtml).not.toContain('contenteditable')
    expect(inspectorHtml).not.toContain('<textarea')
    expect(inspectorHtml).toContain('subagent-inspector-nav')
    expect(inspectorHtml).toContain('subagent-inspector-body')
    expect(inspectorHtml).toContain('subagent-inspector-pager')
    expect(inspectorHtml).toContain('1 / 2')
    expect(inspectorHtml).toContain('120 tokens')
    expect(inspectorHtml).toContain('定位到对话位置')
  })

  it('filters legacy async-launch placeholders, shows background badges while running, and freezes live subagents on idle turns when offline', () => {
    const placeholder = 'Async agent launched successfully.\nagentId: a1 (This tool result is internal metadata)'
    expect(cleanSubagentResult(placeholder)).toBeUndefined()
    expect(cleanSubagentResult('Real report')).toBe('Real report')

    const launching: Subagent = {
      title: 'general-purpose',
      description: 'Compare desktop & mobile layouts',
      status: 'running',
      async: true,
      stoppable: true,
      result: placeholder,
      steps: [],
    }
    expect(subagentTicker(launching)).toBe('Compare desktop & mobile layouts')

    const settledLegacy: Subagent = {
      title: 'general-purpose',
      description: 'Compare desktop & mobile layouts',
      status: 'done',
      async: true,
      result: placeholder,
      steps: [{ id: 'a-last', role: 'assistant', text: 'Comparison finished.' }],
    }
    expect(subagentTicker(settledLegacy)).toBe('Comparison finished.')
    const legacyConvoHtml = renderToStaticMarkup(
      createElement(SubagentConversation, { agent: settledLegacy, approvals: [], frozen: false }),
    )
    expect(legacyConvoHtml).not.toContain('Async agent launched successfully')
    expect(legacyConvoHtml).toContain('Comparison finished.')

    const bgRow = subagentMessage('sub-bg', launching, { state: 'running', createdAt: '2026-12-01T10:00:00.000Z' })
    expect(hasActiveSubagent(bgRow)).toBe(true)
    const connectedRowHtml = renderToStaticMarkup(
      createElement(SubagentStop.Provider, { value: async () => {} }, createElement(SubagentRow, { message: bgRow, frozen: false })),
    )
    expect(connectedRowHtml).toContain('>后台<')
    expect(connectedRowHtml).toContain('停止')

    const settledRowHtml = renderToStaticMarkup(
      createElement(SubagentRow, { message: subagentMessage('sub-done', settledLegacy), frozen: false }),
    )
    expect(settledRowHtml).not.toContain('>后台<')

    // On an already-idle turn with a background subagent still running, disconnecting freezes its row and hides Stop.
    const idleDetail: TaskDetail = {
      summary: { id: 's-bg', harnessId: 'claude', title: 'Background run', status: 'idle', updatedAt: '2026-12-01T10:00:05.000Z' },
      messages: [
        { id: 'u1', role: 'user', text: 'launch', createdAt: '2026-12-01T10:00:00.000Z' },
        bgRow,
        { id: 'a1', role: 'assistant', text: 'Waiting on worker.', createdAt: '2026-12-01T10:00:02.000Z' },
      ],
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    const onlineTranscript = renderToStaticMarkup(
      createElement(Transcript, {
        detail: idleDetail,
        approvals: [],
        harnessName: 'Claude Agent',
        onStopSubagent: async () => {},
      }),
    )
    expect(onlineTranscript).toContain('停止子 Agent general-purpose')
    const offlineTranscript = renderToStaticMarkup(
      createElement(Transcript, {
        detail: idleDetail,
        approvals: [],
        harnessName: 'Claude Agent',
        frozenAt: Date.now(),
        onStopSubagent: async () => {},
      }),
    )
    expect(offlineTranscript).not.toContain('停止子 Agent general-purpose')
  })

  it('omits step counts on collapsed rows, penetrates live nested actions, renders connected sidebar trees, and suppresses coordinator wait filler', () => {
    const layer0 = subagentMessage(
      'sub-l0',
      {
        title: 'Layer 0 Investigation Worker',
        role: 'DeepInvestigatorWorkerL0',
        status: 'done',
        result: '已完成全仓安全保护与体验权衡的系统性盘点。',
        stats: {
          toolCount: 111,
          startedAt: '2026-12-01T10:00:00.000Z',
          completedAt: '2026-12-01T10:16:12.000Z',
          usage: { inputTokens: 8_000_000, outputTokens: 441_701 },
        },
        steps: [readStep('l0-r1', 'auth.ts')],
      },
      { createdAt: '2026-12-01T10:00:00.000Z' },
    )
    const improvement = subagentMessage(
      'sub-imp',
      {
        title: 'Improvement Investigation Worker',
        role: 'DeepInvestigatorImprovementWorker',
        status: 'running',
        prompt:
          '<original_task>\n**Task**:\n/boost 盘点无用保护并优化交互体验\n\n**Additional Context**:\n前序对话背景第一行\n前序对话背景第二行\n</original_task>',
        stats: {
          toolCount: 27,
          startedAt: '2026-12-01T10:16:15.000Z',
        },
        steps: [{ ...readStep('imp-r1', 'server.ts:11545'), state: 'running' }],
      },
      { state: 'running', createdAt: '2026-12-01T10:16:15.000Z' },
    )
    const coordinator = subagentMessage(
      'sub-coord',
      {
        title: 'Security UX Investigator',
        role: 'DeepInvestigator',
        async: true,
        observability: 'streamed',
        status: 'running',
        stats: {
          toolCount: 2,
          startedAt: '2026-12-01T10:00:00.000Z',
          usage: { inputTokens: 150_000, outputTokens: 28_170 },
        },
        steps: [
          layer0,
          { id: 'w1', role: 'assistant', text: 'Waiting for Layer 0 Investigation Worker to report findings.' },
          improvement,
          { id: 'w2', role: 'assistant', text: 'Waiting for Improvement Investigation Worker to report findings.' },
        ],
      },
      { state: 'running', createdAt: '2026-12-01T10:00:00.000Z' },
    )

    // 1. Recursive step count reflects descendant work for telemetry, while collapsed rows follow Plan C (no `N 步`).
    expect(subagentChildCount(coordinator.subagent!)).toBe(2)
    expect(subagentStepCount(coordinator.subagent!)).toBe(138)
    expect(isSubagentWaitPlaceholder('Waiting for Layer 0 Investigation Worker to report findings.')).toBe(true)
    expect(subagentTicker(coordinator.subagent!)).toBe('Improvement Investigation Worker · 读取 server.ts:11545')

    // Nested approval on a child bubbles straight to the outer collapsed ticker.
    const nestedApproval: Approval = {
      id: 'ap-nested',
      sessionId: 's1',
      subagentId: 'sub-imp',
      toolName: 'edit_file',
      reason: 'Edit',
      requestedAt: '2026-12-01T10:18:00.000Z',
      tool: { kind: 'edit', toolTitle: '编辑文件', locations: ['server.ts'] },
    }
    expect(subagentTicker(coordinator.subagent!, undefined, [nestedApproval])).toContain('Improvement Investigation Worker · 需要你审批：')

    const collapsedHtml = renderToStaticMarkup(
      createElement(
        SubagentInspect.Provider,
        { value: () => {} },
        createElement(
          SubagentInspectedId.Provider,
          { value: 'sub-imp' },
          createElement(SubagentRow, { message: coordinator, frozen: false }),
        ),
      ),
    )
    expect(collapsedHtml).toContain('data-active=""')
    expect(collapsedHtml).toContain('Improvement Investigation Worker · 读取 server.ts:11545')
    expect(collapsedHtml).not.toMatch(/\d+\s*步/u)

    // 2. Sidebar connected tree keeps children attached under their parent (active child ahead of settled sibling) with branch rails, fork count, and non-duplicating parent ticker.
    const roster = overviewAgents('s1', [], [{ id: 'u1', role: 'user', text: '/boost' }, coordinator], [])
    expect(roster.children.map(row => [row.id, row.depth, row.childCount, row.activeChildCount, row.subtreeActive])).toEqual([
      ['sub-coord', 0, 2, 1, true],
      ['sub-imp', 1, 0, 0, true],
      ['sub-l0', 1, 0, 0, false],
    ])
    expect(roster.children[1]!.ancestors).toEqual([{ id: 'sub-coord', title: 'Security UX Investigator' }])
    expect(subagentTreeTicker(coordinator.subagent!, undefined, 1)).toBe('等待 1 个子 Agent 返回结果…')

    const treeHtml = renderToStaticMarkup(
      createElement(OverviewAgentSection, {
        rows: roster.children,
        inspectedSubagentId: 'sub-imp',
        harnesses: [],
        connected: true,
        actions: { openSession: () => {}, inspect: () => {} },
      }),
    )
    expect(treeHtml).toContain('overview-agent-fork')
    expect(treeHtml).toContain('overview-agent-tree')
    expect(treeHtml).toContain('data-more=""')
    expect(treeHtml).toContain('aria-current="true"')
    expect(treeHtml).toContain('等待 1 个子 Agent 返回结果…')
    expect(treeHtml).toContain('读取 server.ts:11545')

    // 3. Coordinator inspector suppresses stale "Waiting for ... to report findings." bubbles, shows childCount badge + rich nested rows + read-only footer.
    const coordInspectorHtml = renderToStaticMarkup(
      createElement(SubagentInspector, {
        row: roster.children[0]!,
        approvals: [],
        connected: true,
        onBack: () => {},
        onInspect: () => {},
        onReveal: () => {},
        onReview: () => {},
      }),
    )
    expect(coordInspectorHtml).toContain('2 个子 Agent')
    expect(coordInspectorHtml).toContain('自动运行 · 只读')
    expect(coordInspectorHtml).toContain('已完成全仓安全保护与体验权衡的系统性盘点。')
    expect(coordInspectorHtml).toContain('读取 server.ts:11545')
    expect(coordInspectorHtml).not.toContain('Waiting for Layer 0 Investigation Worker to report findings.')
    expect(coordInspectorHtml).not.toMatch(/\d+\s*步/u)

    // 4. Nested worker inspector renders truthful root crumb (`主对话` vs `概要`), distinct breadcrumb landmark, and strips `<original_task>` XML noise in preview.
    const preview = cleanDelegationPreview(improvement.subagent!.prompt!)
    expect(preview.clipped).toBe(true)
    expect(preview.preview).not.toContain('<original_task>')
    expect(preview.preview).toContain('**Task**:')

    const childFromChatHtml = renderToStaticMarkup(
      createElement(SubagentInspector, {
        row: roster.children[1]!,
        approvals: [],
        connected: true,
        returnsToPanel: false,
        onBack: () => {},
        onClose: () => {},
        onInspect: () => {},
        onReveal: () => {},
        onReview: () => {},
      }),
    )
    expect(childFromChatHtml).toContain('aria-label="子 Agent 层级"')
    expect(childFromChatHtml).toContain('>主对话<')
    expect(childFromChatHtml).toContain('Security UX Investigator')
    expect(childFromChatHtml).not.toContain('&lt;original_task&gt;')

    const childFromPanelHtml = renderToStaticMarkup(
      createElement(SubagentInspector, {
        row: roster.children[1]!,
        approvals: [],
        connected: true,
        returnsToPanel: true,
        onBack: () => {},
        onClose: () => {},
        onInspect: () => {},
        onReveal: () => {},
        onReview: () => {},
      }),
    )
    expect(childFromPanelHtml).toContain('>概要<')
  })
})
