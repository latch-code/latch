import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Approval, Message, Subagent, TaskDetail } from '@latch-code/protocol'
import { joinSubagentSteps, runStatus, subagentDuration, subagentStepCount, subagentTicker } from '../src/conversation.ts'
import { SubagentApprovals, SubagentGroup, SubagentInspect, SubagentRow } from '../src/components/SubagentRow.tsx'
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
    expect(subagentTicker(base, approval)).toContain('等你批准：')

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

    const settled: Subagent = {
      title: 'Output 123 Worker',
      status: 'done',
      result: '123\nextra line',
      steps: [{ id: 'a1', role: 'assistant', text: 'working...' }],
    }
    expect(subagentTicker(settled)).toBe('123')
  })

  it('joins three or more consecutive finished steps inside subagent steps, commands too, while keeping edits and prose intact', () => {
    const steps: Message[] = [
      readStep('r1', 'a.ts'),
      readStep('r2', 'b.ts'),
      readStep('r3', 'c.ts'),
      { id: 'e1', role: 'tool', toolName: 'edit_file', state: 'completed', text: '', tool: { kind: 'edit', locations: ['a.ts'] } },
      readStep('r4', 'd.ts'),
      readStep('r5', 'e.ts'),
      { id: 'c1', role: 'tool', toolName: 'shell', state: 'completed', text: '', tool: { kind: 'execute', input: '{"command":"ls"}' } },
      { id: 'n1', role: 'assistant', text: 'done' },
    ]
    const joined = joinSubagentSteps(steps)
    expect(joined.map(item => (item.kind === 'run' ? `run:${item.messages.length}` : `step:${item.message.id}`))).toEqual([
      'run:3',
      'step:e1',
      'run:3',
      'step:n1',
    ])
  })

  it('joins quiet model judgments only after the subagent settles and preserves decisions as individual rows', () => {
    const judged = (id: string, judgement: NonNullable<NonNullable<Message['tool']>['judged']>): Message => ({
      ...readStep(id, `${id}.ts`),
      tool: { kind: 'read', judged: judgement },
    })
    const finished = [
      judged('first', { by: 'Codex', outcome: 'unasked' }),
      readStep('second', 'second.ts'),
      judged('third', { by: 'Latch 内置', outcome: 'approved', own: true }),
    ]
    const individualRows = (messages: Message[]) => messages.map(message => ({ kind: 'step', message }))
    expect(joinSubagentSteps(finished)).toEqual([{ kind: 'run', messages: finished }])
    expect(joinSubagentSteps(finished, true)).toEqual(individualRows(finished))
    const exceptions = [
      judged('denied', { by: 'Codex', outcome: 'denied' }),
      judged('none', { by: 'Codex', outcome: 'none' }),
      judged('referred', { by: 'Latch 内置', outcome: 'referred', own: true }),
      judged('own-unasked', { by: 'Latch 内置', outcome: 'unasked', own: true }),
      { ...readStep('allowed', 'file.ts'), tool: { kind: 'read', decision: { outcome: 'allowed', at: '2026-12-01T00:00:00Z' } } },
    ] satisfies Message[]
    for (const exception of exceptions) {
      const steps = [finished[0]!, finished[1]!, exception, finished[2]!]
      expect(joinSubagentSteps(steps)).toEqual(individualRows(steps))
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

  it('renders SubagentRow three-part rail, SubagentGroup state summary, and SubagentInspector hierarchy', () => {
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
    expect(rowHtml).toContain('委托指令')
    expect(rowHtml).toContain('读取 3 个文件')
    expect(rowHtml).toContain('追加指令')
    expect(rowHtml).toContain('结论回报')
    expect(rowHtml).toContain('在侧栏查看')
    // Never renders misleading tool empty-output text for envelope subagents.
    const envelopeHtml = renderToStaticMarkup(createElement(SubagentRow, { message: worker2, frozen: false }))
    expect(envelopeHtml).toContain('正在后台执行，完成后展示结论回报')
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

    const roster = overviewAgents('s1', [], [worker1, worker2], [])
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
      }),
    )
    expect(inspectorHtml).toContain('返回概要')
    expect(inspectorHtml).toContain('1 / 2')
    expect(inspectorHtml).toContain('120 tokens')
    expect(inspectorHtml).toContain('定位到对话位置')
  })
})
