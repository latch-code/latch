import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileDiff, Message, RunLive, TaskDetail, TaskStatus, TaskSummary } from '@latch-code/protocol'
import type { Turn } from '../src/conversation.ts'
import { setLocale } from '../src/core/i18n.ts'
import {
  sameData,
  stableTurns,
  projectTurns,
  liveTurn,
  livePhase,
  outcomeWords,
  phaseText,
  runClock,
  runEndLine,
  runStatus,
  turnBlocks,
  gatheredWork,
  appendLiveReasoning,
  runWords,
  capRows,
  STEP_CAP,
  type WorkItem,
  alwaysShown,
  linesBelow,
  workSectionSummary,
  failureReason,
  deliveryWords,
  diffStat,
  type TurnBlock,
  resendWarning,
  runElapsed,
  sideEffects,
  toolDuration,
  decisionLine,
  appliedDiffs,
  ranDespite,
  shownToolOutput,
  shownToolState,
  unrunOutcome,
  toolHeading,
  toolLabel,
  turnOutcome,
  turnsOf,
  turnText,
  turnTimes,
  turnTimeTip,
  turnUsage,
  settingSwitches,
  withoutEchoedFailures,
  turnRoute,
} from '../src/conversation.ts'
import { Transcript } from '../src/components/Transcript.tsx'
import { hostNow, observeHostTime, resetHostClock } from '../src/core/hostClock.ts'

const T0 = Date.parse('2026-10-24T06:00:00.000Z')
const at = (ms: number) => new Date(T0 + ms).toISOString()
const noop = () => {}

const user = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: 'user', text: `问 ${id}`, ...extra })
const reply = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: 'assistant',
  text,
  state: 'completed',
  ...extra,
})
const tool = (id: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'read_file',
  state: 'completed',
  ...extra,
})

/** The first turn of `messages`. */
function firstTurn(messages: Message[]): Turn {
  const [turn] = turnsOf(messages)
  if (!turn) throw new Error('no turn')
  return turn
}

/** A local time on 24 October 2026. */
const day = (hours: number, minutes = 0) => new Date(2026, 9, 24, hours, minutes).toISOString()

/** What resending a turn with one tool of `kind` in `state` might repeat. */
function effects(kind: 'read' | 'edit' | 'execute' | 'other' | undefined, state: Message['state'], output = '') {
  return sideEffects(firstTurn([user('u'), tool('t', { state, tool: { ...(kind ? { kind } : {}), output } })]))
}

function detail(messages: Message[], extra: Partial<TaskDetail> = {}, status: TaskStatus = 'idle'): TaskDetail {
  return {
    summary: { harnessId: 'standard', id: 's', title: 't', status, updatedAt: '' },
    messages,
    approvals: [],
    liveText: '',
    cursor: 1,
    ...extra,
  }
}

afterEach(() => {
  resetHostClock()
  vi.useRealTimers()
})

describe('turns of a conversation', () => {
  it('groups each prompt with what answered it and keeps content before any prompt as its own turn', () => {
    const turns = turnsOf([reply('lead', '早'), user('u1'), reply('a1', '一'), tool('tool:1'), user('u2')])
    expect(turns.map(turn => [turn.key, turn.replies.map(message => message.id)])).toEqual([
      ['lead:lead', ['lead']],
      ['u1', ['a1', 'tool:1']],
      ['u2', []],
    ])
  })

  describe('one the Harness began by itself', () => {
    const own = (extra: Partial<Message> = {}): Message => ({
      id: 'o1',
      role: 'system',
      text: '到了 Claude Code 设定的时间，它自己继续。',
      turnId: 'run-2',
      ownTurn: { cause: 'timer', after: 'run-1' },
      ...extra,
    })
    const drawn = (messages: Message[], extra: object = {}) =>
      renderToStaticMarkup(createElement(Transcript, { detail: detail(messages), approvals: [], harnessName: 'Claude Code', ...extra }))

    afterEach(() => setLocale('zh-CN'))

    it('is a turn of its own, opened by a line and not by a message, with its own time and cost', () => {
      const messages = [
        user('u1', { turn: { activeMs: 1000, endedAt: day(9) } }),
        reply('a1', '等构建'),
        own({ turn: { activeMs: 65_000, endedAt: day(10) } }),
        reply('a2', '构建通过了'),
      ]
      const turns = turnsOf(messages)
      expect(turns.map(turn => [turn.key, turn.replies.map(message => message.id)])).toEqual([
        ['u1', ['a1']],
        ['o1', ['a2']],
      ])
      expect(turnTimes(turns[1]!).activeMs).toBe(65_000)
      const html = drawn(messages)
      expect(html.match(/class="timeline-divider"[^>]*data-message-id="o1"/gu)).toHaveLength(1)
      expect(html).toContain('定时继续')
      expect(html).not.toContain('到了 Claude Code')
      expect(html.match(/class="message message-user/gu)).toHaveLength(1)
      setLocale('en')
      expect(drawn(messages)).toContain('Continued on a timer')
    })

    it('offers nothing to send again when it failed', () => {
      const failed: Message = { id: 'f', role: 'system', text: '模型服务没有响应', state: 'failed' }
      const retry = { retry: { onResend: () => {} } }
      expect(drawn([user('u1'), failed], retry)).toContain('重试')
      expect(drawn([user('u1'), reply('a1', '等构建'), own(), failed], retry)).not.toContain('重试')
    })
  })

  it('keeps text added to a running turn in that turn, as the person said it, between what came before and after', () => {
    const steered = user('s', { text: '也看看测试', steered: true })
    const turns = turnsOf([user('u1'), reply('a1', '在读'), steered, reply('a2', '看过测试了'), user('u2')])
    expect(turns.map(turn => [turn.key, turn.replies.map(message => message.id)])).toEqual([
      ['u1', ['a1', 's', 'a2']],
      ['u2', []],
    ])
    const html = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail([user('u1'), reply('a1', '在读'), steered, reply('a2', '看过测试了')]),
        approvals: [],
        harnessName: 'Latch',
      }),
    )
    // One prompt opens the turn; the added text is a bubble in the reply, marked, and never a second turn.
    expect(html.match(/data-turn=/gu)).toHaveLength(1)
    expect(html.indexOf('在读')).toBeLessThan(html.indexOf('也看看测试'))
    expect(html.indexOf('也看看测试')).toBeLessThan(html.indexOf('看过测试了'))
    expect(html).toContain('已追加到本轮')
  })

  it('shows a subagent as one work row with its name and own word for how it is doing, and nothing it did until opened', () => {
    const row = tool('subagent:1', {
      toolName: 'subagent',
      state: 'running',
      subagent: { title: 'Test runner', status: 'running', steps: [reply('step', '跑完了')] },
    })
    const html = renderToStaticMarkup(
      createElement(Transcript, { detail: detail([user('u'), row], {}, 'running'), approvals: [], harnessName: 'Codex' }),
    )
    expect(html).toContain('子 Agent')
    expect(html).toContain('Test runner')
    expect(html).toContain('运行中')
    expect(html).toContain('aria-expanded="false"')
    expect(livePhase(detail([user('u'), row], {}, 'running'), { cancelling: false, approvals: 0, hostNow: T0 })).toEqual({
      kind: 'tool',
      text: '子 Agent Test runner 运行中',
    })
  })

  it('offers 停止 on a subagent that can be stopped alone, and reads 正在停止… until it says it stopped', () => {
    const row = (subagent: Partial<NonNullable<Message['subagent']>>) =>
      tool('subagent:1', {
        toolName: 'subagent',
        state: 'running',
        subagent: { title: 'Test runner', status: 'running', steps: [], ...subagent },
      })
    const render = (message: Message, stop?: (id: string) => Promise<void>) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          detail: detail([user('u'), message], {}, 'running'),
          approvals: [],
          harnessName: 'Codex',
          ...(stop ? { onStopSubagent: stop } : {}),
        }),
      )
    const stop = async () => {}
    expect(render(row({ stoppable: true }), stop)).toContain('aria-label="停止子 Agent Test runner"')
    // Only where it said it can be, and only where this page may stop the session.
    expect(render(row({}), stop)).not.toContain('停止子 Agent')
    expect(render(row({ stoppable: true }))).not.toContain('停止子 Agent')
    const stopping = render(row({ stopping: true }), stop)
    expect(stopping).toContain('正在停止…')
    expect(stopping).not.toContain('运行中')
    expect(stopping).not.toContain('停止子 Agent')
    expect(
      livePhase(detail([user('u'), row({ stopping: true })], {}, 'running'), { cancelling: false, approvals: 0, hostNow: T0 }),
    ).toEqual({
      kind: 'tool',
      text: '子 Agent Test runner 正在停止…',
    })
  })

  it('reads the outcome of the latest turn from the session and of earlier ones from their own messages', () => {
    const turn = firstTurn([user('u'), reply('a', '部分', { state: 'cancelled' })])
    expect(turnOutcome(turn, 'failed')).toBe('failed')
    expect(turnOutcome(turn, 'interrupted')).toBe('interrupted')
    expect(turnOutcome(turn, 'idle')).toBe('completed')
    expect(turnOutcome(turn, undefined)).toBe('stopped')
    const failed = firstTurn([user('u'), { id: 'n', role: 'system', text: '模型服务返回错误', state: 'failed' }])
    expect(turnOutcome(failed, undefined)).toBe('failed')
  })

  it('copies every prose block of the turn and sums its usage, keeping a part only when every step reported it', () => {
    const turn = firstTurn([
      user('u'),
      reply('a1', '先读文件。', { usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 } }),
      tool('tool:1'),
      reply('a2', '完成了。', { usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 150, reasoningTokens: 5 } }),
    ])
    expect(turnText(turn)).toBe('先读文件。\n\n完成了。')
    expect(turnUsage(turn)).toEqual({ inputTokens: 300, outputTokens: 30, cacheReadTokens: 230 })
  })
})

describe('process rows', () => {
  it('says what a tool does with its object in one tense, a file by its name, or its own title when it names none', () => {
    const read = { toolName: 'read_file', tool: { kind: 'read' as const, title: 'read_file', input: '{"path":"src/app.ts"}' } }
    expect(toolLabel({ ...read, state: 'running' })).toEqual({ verb: '读取', object: 'app.ts', mono: false })
    expect(toolLabel({ ...read, state: 'completed' })).toEqual({ verb: '读取', object: 'app.ts', mono: false })
    expect(
      toolLabel({ toolName: 'x', state: 'completed', tool: { kind: 'execute', title: 'Run pnpm test', input: '{"command":"pnpm test"}' } }),
    ).toEqual({
      verb: '运行',
      object: 'pnpm test',
      mono: true,
    })
    // An agent's title already begins with its verb: it stands alone rather than as 「运行 Run …」.
    expect(toolLabel({ toolName: 'execute', state: 'running', tool: { kind: 'execute', title: 'Run pnpm test' } })).toEqual({
      object: 'Run pnpm test',
      mono: false,
    })
    expect(
      toolLabel({ toolName: 'edit', state: 'completed', tool: { kind: 'edit', title: 'Edit a.txt', locations: ['/w/a.txt'] } }),
    ).toEqual({
      verb: '编辑',
      object: 'a.txt',
      mono: false,
    })
  })

  it('names a file edit by what it does to the file', () => {
    const edit = (diffs: FileDiff[]) => toolLabel({ toolName: 'write_file', state: 'completed', tool: { kind: 'edit', diffs } })
    expect(edit([{ path: 'src/a.ts', oldText: 'x\n', newText: 'y\n' }])).toEqual({ verb: '编辑', object: 'a.ts', mono: false })
    expect(edit([{ path: 'src/new.ts', oldText: '', previous: 'none', newText: 'a\nb\nc\n' }])).toEqual({
      verb: '新建',
      object: 'new.ts · 3 行',
      mono: false,
    })
    // A missing previous text alone never proves the file is new.
    expect(edit([{ path: 'src/a.ts', newText: 'y\n' }]).verb).toBe('编辑')
    expect(
      edit([
        { path: 'a', newText: '' },
        { path: 'b', newText: '' },
      ]),
    ).toEqual({ verb: '编辑', object: '2 个文件', mono: false })
    expect(diffStat({ diffs: [{ path: 'a', oldText: 'x\n', newText: 'y\nz\n' }] })).toEqual({ add: 2, del: 1 })
    expect(diffStat({})).toBeUndefined()
  })

  it('shows the title Latch’s own tool recorded in the interface language, and any other title as recorded', () => {
    const write = {
      toolName: 'write_file',
      tool: { kind: 'edit' as const, toolTitle: '写入文件', title: 'write_file', input: '{"path":"notes/plan.md"}' },
    }
    const reference = { toolName: 'read_conversation_reference', state: 'completed' as const, tool: { toolTitle: '读取引用的会话' } }
    // A plugin's tool that takes a built-in name keeps the title it declared.
    const plugin = { toolName: 'read_file', state: 'completed' as const, tool: { toolTitle: '读取档案' } }
    const ended = {
      reason: 'turn-ended' as const,
      at: '2026-01-01T00:00:00.000Z',
      unknownResults: [{ messageId: 'm', name: '运行长任务' }],
    }
    setLocale('en')
    try {
      expect(toolLabel({ ...write, state: 'completed' })).toEqual({ verb: 'Write file', object: 'plan.md', mono: false })
      expect(toolHeading(write.tool, write.toolName)).toBe('Write file notes/plan.md')
      expect(toolLabel(reference)).toEqual({ object: 'Read referenced conversation', mono: false })
      expect(toolLabel(plugin)).toEqual({ object: '读取档案', mono: false })
      expect(runEndLine({ runEnd: ended } as TaskSummary, 'Latch')?.unknown).toEqual(['Run long task'])
    } finally {
      setLocale('zh-CN')
    }
    expect(toolLabel(reference)).toEqual({ object: '读取引用的会话', mono: false })
    expect(runEndLine({ runEnd: ended } as TaskSummary, 'Latch')?.unknown).toEqual(['运行长任务'])
  })

  it('names a tool that declares a title by that title and its object, and an untitled one by its raw name in mono', () => {
    const write = {
      toolName: 'write_file',
      tool: { kind: 'edit' as const, toolTitle: '写入文件', title: 'write_file', input: '{"path":"notes/plan.md"}' },
    }
    expect(toolLabel({ ...write, state: 'completed' })).toEqual({ verb: '写入文件', object: 'plan.md', mono: false })
    expect(toolLabel({ ...write, state: 'running' })).toEqual({ verb: '写入文件', object: 'plan.md', mono: false })
    expect(toolHeading(write.tool, write.toolName)).toBe('写入文件 notes/plan.md')
    // Listing the workspace root names no object; a tool without arguments is its title alone.
    const list = {
      toolName: 'list_files',
      state: 'completed' as const,
      tool: { kind: 'search' as const, toolTitle: '列出文件', input: '{"path":"."}' },
    }
    expect(toolLabel(list)).toEqual({ object: '列出文件', mono: false })
    expect(toolHeading({ toolTitle: '运行长任务', input: '{}' }, 'long_task')).toBe('运行长任务')
    // A plugin tool without a title is not guessed at: its identifier, in mono.
    expect(toolLabel({ toolName: 'send_mail', state: 'completed', tool: { title: 'send_mail', input: '{"to":"a"}' } })).toEqual({
      object: 'send_mail',
      mono: true,
    })
    expect(toolHeading({ title: 'send_mail' }, 'send_mail')).toBe('send_mail')
  })

  it('times a tool from its start after any approval to its end, ticks while it runs and shows nothing without times', () => {
    expect(toolDuration(tool('t', { createdAt: at(0), startedAt: at(35_000), completedAt: at(37_400) }), T0)).toEqual({
      ms: 2400,
      live: false,
    })
    expect(toolDuration(tool('t', { createdAt: at(0), completedAt: at(1500) }), T0)).toEqual({ ms: 1500, live: false })
    expect(toolDuration(tool('t', { state: 'running', startedAt: at(0) }), T0 + 3200)).toEqual({ ms: 3200, live: true })
    expect(toolDuration(tool('t', { state: 'awaiting-approval', createdAt: at(0) }), T0 + 9000)).toBeUndefined()
    expect(toolDuration(tool('t'), T0)).toBeUndefined()
    // A call asked about and never started: from its record to its end is the wait for a person, not run time.
    const asked = { createdAt: at(0), completedAt: at(4200) }
    const rejected = { outcome: 'rejected' as const, at: at(4200) }
    expect(toolDuration(tool('t', { ...asked, state: 'failed', tool: { decision: rejected } }), T0)).toBeUndefined()
    expect(toolDuration(tool('t', { ...asked, tool: { decision: { outcome: 'allowed', at: at(4000) } } }), T0)).toBeUndefined()
    expect(toolDuration(tool('t', { ...asked, state: 'failed', text: 'APPROVAL_REJECTED: 用户拒绝了本次工具调用。' }), T0)).toBeUndefined()
    expect(
      toolDuration(tool('t', { ...asked, startedAt: at(4000), tool: { decision: { outcome: 'allowed', at: at(4000) } } }), T0),
    ).toEqual({ ms: 200, live: false })
  })
})

describe("a turn's blocks and its fold", () => {
  const messages = [
    user('u', { turn: { activeMs: 133_000 } }),
    reply('a1', '先看看接口。', { reasoning: '想', reasoningMs: 6000 }),
    tool('tool:read', { tool: { kind: 'read' }, createdAt: at(0), startedAt: at(0), completedAt: at(2400) }),
    reply('a2', '找到原因了。'),
    tool('tool:write', { tool: { kind: 'edit', diffs: [{ path: 'a.ts', newText: 'x' }] } }),
    reply('a3', '已修复。'),
  ]
  const shape = (blocks: readonly TurnBlock[]) =>
    blocks.map(block =>
      block.kind === 'work'
        ? block.items.map(item =>
            item.kind === 'steps' ? `steps:${item.items.filter(step => step.kind === 'tool').length}` : `${item.kind}:${item.message.id}`,
          )
        : block.message.id,
    )

  it("keeps prose in reading order between the work, a block's reasoning before its prose", () => {
    expect(shape(turnBlocks(firstTurn(messages)))).toEqual([['steps:0'], 'a1', ['steps:1'], 'a2', ['steps:1'], 'a3'])
  })

  it('takes a call the Harness refused before it ran as one that changed nothing and took no time', () => {
    const refused = tool('b', {
      state: 'failed',
      text: 'x',
      createdAt: '2026-11-07T10:00:00.000Z',
      completedAt: '2026-11-07T10:00:03.000Z',
      tool: { kind: 'edit', blocked: { by: 'Claude Agent', source: 'rule' }, diffs: [{ path: 'a.ts', newText: 'y\n' }] },
    })
    expect(shownToolState(refused)).toBe('blocked')
    expect(appliedDiffs(refused)).toEqual([])
    expect(toolDuration(refused, Date.parse('2026-11-07T10:00:05.000Z'))).toBeUndefined()
    expect(sideEffects(firstTurn([user('u'), refused]))).toEqual({ edits: 0, commands: 0, others: 0, unknown: 0 })
    // A row that only says it failed is still a failure.
    expect(shownToolState(tool('f', { state: 'failed', text: 'x', tool: { kind: 'edit' } }))).toBe('failed')
  })

  it('counts classified commands in a folded section by their reported safe actions', () => {
    const read = (id: string, extra: Partial<Message> = {}) => tool(id, { tool: { kind: 'read' }, ...extra })
    const turn = (...replies: Message[]) => turnBlocks(firstTurn([user('u'), ...replies]))
    const acted = (id: string, actions: NonNullable<Message['tool']>['actions'], command = 'x') =>
      tool(id, { tool: { kind: 'execute', input: JSON.stringify({ command }), ...(actions ? { actions } : {}) } })
    const mixed = [
      acted('a1', [{ kind: 'read', path: 'a' }]),
      acted('a2', [{ kind: 'list', path: 'docs' }]),
      acted('a3', [
        { kind: 'read', path: 'b' },
        { kind: 'search', query: 'x' },
      ]),
      read('r'),
    ]
    expect(shape(turn(...mixed, acted('u', undefined)))).toEqual([['steps:5']])
    // The words count what the steps themselves say, nothing else, the most frequent first.
    expect(runWords(mixed)).toBe('读取 3 个文件，列出 1 个文件夹，另 1 项')
    expect(runWords([...mixed, acted('u', undefined)])).toBe('读取 3 个文件，列出 1 个文件夹，另 2 项')
    expect(runWords([read('r1'), read('r2'), read('r3')])).toBe('读取 3 个文件')
    // A pipeline is one command even if its Harness reported a read.
    const piped = acted('p', [{ kind: 'read', path: 'list' }], 'cat list | xargs rm')
    expect(shape(turn(read('r1'), read('r2'), piped, read('r3')))).toEqual([['steps:4']])
    expect(runWords([read('r1'), read('r2'), piped, read('r3')])).toBe('读取 3 个文件，运行 1 条命令')
    expect(toolLabel(piped)).toEqual({ verb: '运行', object: 'cat list | xargs rm', mono: true })
    expect(alwaysShown(piped)).toBe(false)
    expect(alwaysShown({ ...piped, state: 'failed', text: 'x' })).toBe(true)
  })

  it('counts clipped output lines from the actual box', () => {
    expect(linesBelow({ scrollHeight: 1000, clientHeight: 320, scrollTop: 0 }, 18)).toBe(38)
    expect(linesBelow({ scrollHeight: 1000, clientHeight: 320, scrollTop: 680 }, 18)).toBe(0)
    expect(linesBelow({ scrollHeight: 320, clientHeight: 320, scrollTop: 0 }, 18)).toBe(0)
    expect(linesBelow({ scrollHeight: 330, clientHeight: 320, scrollTop: 0 }, 18)).toBe(1)
    expect(linesBelow({ scrollHeight: 1000, clientHeight: 320, scrollTop: 0 }, Number.NaN)).toBe(0)
  })

  it('gives an image tool its own block where its picture goes', () => {
    const picture = (id: string, extra: Partial<Message> = {}) =>
      tool(id, { tool: { kind: 'other', title: '生成图片', imageGeneration: true }, ...extra })
    const turn = firstTurn([
      user('u'),
      tool('r', { tool: { kind: 'read' } }),
      picture('p1', { state: 'running' }),
      picture('p2', { state: 'failed', tool: { kind: 'other', imageGeneration: true, output: '图片生成失败' } }),
      reply('a', '画好了。'),
    ])
    const blocks = turnBlocks(turn)
    expect(shape(blocks)).toEqual([['steps:1'], 'p1', 'p2', 'a'])
    expect(blocks.map(block => block.kind)).toEqual(['work', 'picture', 'picture', 'prose'])
  })

  it('folds routine steps between exceptions, preserving prose, questions and failure notes', () => {
    const read = (id: string, extra: Partial<Message> = {}) => tool(id, { tool: { kind: 'read' }, ...extra })
    const replies = [
      reply('a1', '', { reasoning: '想' }),
      read('r1'),
      read('r2'),
      read('r3'),
      tool('f', { state: 'failed', text: 'boom', tool: { kind: 'execute', input: '{"command":"x"}' } }),
      tool('e', { tool: { kind: 'edit', diffs: [{ path: 'a.ts', newText: 'x' }] } }),
      tool('w', { state: 'awaiting-approval', tool: { kind: 'execute', input: '{"command":"y"}' } }),
      tool('run', { state: 'running', tool: { kind: 'execute', input: '{"command":"z"}' } }),
      reply('a2', '说明'),
      read('r4'),
      tool('q', { toolName: 'ask_user' }),
      { id: 'n', role: 'system', state: 'failed', text: '模型服务出错' } satisfies Message,
    ]
    const turn = firstTurn([user('u'), ...replies])
    const blocks = turnBlocks(turn)
    expect(shape(blocks)).toEqual([['steps:3', 'tool:f', 'steps:1', 'tool:w', 'steps:1'], 'a2', ['steps:1'], 'q', 'n'])
    expect(shape(turnBlocks(firstTurn([user('u'), reply('t', '', { reasoning: '想' }), reply('a', '好')])))).toEqual([['steps:0'], 'a'])
    expect(blocks[0]).toMatchObject({ key: 'work:a1' })
  })

  it('keeps a section under its first step as live commands settle and other rows interrupt it', () => {
    const command = (id: string, state: 'running' | 'completed', line = id) =>
      tool(id, { state, tool: { kind: 'execute', input: JSON.stringify({ command: line }) } })
    const first = command('first', 'completed')
    const active = command('second', 'running')
    const agent = tool('child', { subagent: { title: 'Review', status: 'done', steps: [] } })
    const picture = tool('shot', {
      attachments: [{ id: 'image', name: 'result.png', mime: 'image/png', kind: 'image', size: 3, sha256: '0'.repeat(64) }],
    })
    const turn = (...items: Message[]) => turnBlocks(firstTurn([user('u'), ...items]))
    const summary = (rows: TurnBlock[]) =>
      rows.flatMap(block =>
        block.kind === 'work'
          ? block.items.flatMap(item => (item.kind === 'steps' ? [item.items[0]!.message.id, workSectionSummary(item.items)] : []))
          : [],
      )
    expect(summary(turn(first, active))).toEqual(['first', { words: '进行中 · 运行 second', running: true }])
    expect(summary(turn(first, command('second', 'completed')))).toEqual(['first', { words: '运行 2 条命令', running: false }])
    const thinking = { kind: 'thinking' as const, message: reply('thinking', '', { reasoning: '想' }), hasProse: false }
    expect(workSectionSummary([{ kind: 'tool', message: first }, thinking], 'thinking')).toEqual({ words: undefined, running: true })
    expect(workSectionSummary([thinking], 'thinking', false)).toEqual({ words: undefined, running: false })
    expect(workSectionSummary([{ ...thinking, hasProse: true }], 'thinking')).toEqual({
      words: undefined,
      running: true,
    })
    expect(workSectionSummary([{ kind: 'tool', message: active }], undefined, false)).toEqual({ words: '运行 second', running: false })
    const steered = user('more', { steered: true })
    expect(shape(turn(first, agent, picture, active, steered, command('cua', 'completed', 'cua do click'), reply('answer', '好')))).toEqual(
      [['steps:1', 'tool:child', 'tool:shot', 'steps:1'], 'more', ['tool:cua'], 'answer'],
    )
  })

  it('names a single object and limits mixed summaries to two categories plus the remaining reported actions', () => {
    const summary = (...messages: Message[]) => workSectionSummary(messages.map(message => ({ kind: 'tool', message }))).words
    const edited = tool('edit', { tool: { kind: 'edit', diffs: [{ path: 'src/settings.ts', newText: 'updated' }] } })
    const read = tool('read', { tool: { kind: 'read', locations: ['src/settings.ts'] } })
    const classified = tool('class', {
      tool: {
        kind: 'execute',
        input: '{"command":"inspect"}',
        actions: [
          { kind: 'list', path: 'src' },
          { kind: 'search', query: 'import' },
          { kind: 'search', query: 'export' },
        ],
      },
    })
    // The compound line is still one command even when the Harness classified part of it as a read.
    const compound = tool('run', {
      tool: { kind: 'execute', input: '{"command":"cat notes | wc -l"}', actions: [{ kind: 'read', path: 'notes' }] },
    })
    expect(summary(edited)).toBe('编辑 settings.ts')
    expect(summary(read)).toBe('读取 settings.ts')
    const inspect = tool('inspect', { toolName: 'inspect_code_session', tool: { kind: 'read', toolTitle: '查看代码会话详情' } })
    const list = tool('list', { toolName: 'mcp__latch-browser__list_project_sessions', tool: { kind: 'read' } })
    expect(summary(inspect)).toBe('查看代码会话详情')
    expect(summary(read, list)).toBe('读取 1 个文件，查询会话 1 次')
    expect(summary(inspect, list)).toBe('查询会话 2 次')
    expect(summary({ ...compound, toolName: 'inspect_code_session' })).toBe('运行 1 条命令')
    expect(summary(compound)).toBe('运行 1 条命令')
    // The most frequent kind first; ties keep the fixed order.
    expect(summary(classified, compound, read, edited)).toBe('搜索 2 次，1 次文件改动，另 3 项')
    setLocale('en')
    try {
      expect(summary(edited)).toBe('Edit settings.ts')
      expect(summary(inspect)).toBe('Inspect code session')
      expect(summary(inspect, list)).toBe('2 session lookups')
      expect(summary(classified, compound, read, edited)).toBe('2 searches, 1 file change, 3 more')
      expect(summary(compound, read)).toBe('Read 1 file, Ran 1 command')
    } finally {
      setLocale('zh-CN')
    }
  })

  it('never hides a call that waits, went wrong, has an unknown result or contradicts its approval, nor a subagent that can be stopped', () => {
    const base = { tool: { kind: 'execute' as const, input: '{"command":"x"}' } }
    const shown = [
      tool('a', { ...base, state: 'awaiting-approval' }),
      tool('b', { ...base, state: 'failed', text: 'x' }),
      tool('c', { ...base, state: 'cancelled' }),
      tool('d', { ...base, state: 'failed', interrupted: true }),
      tool('e', { ...base, state: 'failed', text: 'TOOL_OUTCOME_UNKNOWN: 结果未知' }),
      tool('f', { state: 'failed', tool: { ...base.tool, decision: { outcome: 'rejected', at: at(0) } } }),
      tool('g', { state: 'failed', tool: { ...base.tool, blocked: { by: 'Codex', source: 'rule' } } }),
      tool('h', { state: 'completed', startedAt: at(0), tool: { ...base.tool, decision: { outcome: 'rejected', at: at(0) } } }),
      tool('i', { state: 'running', subagent: { title: 'Runner', steps: [], stoppable: true } }),
      tool('j', { state: 'completed', subagent: { title: 'Runner', steps: [tool('s', { ...base, state: 'failed', text: 'x' })] } }),
    ]
    for (const message of shown) expect([message.id, alwaysShown(message)]).toEqual([message.id, true])
    const hidden = [
      tool('k', base),
      tool('l', { ...base, state: 'running' }),
      tool('m', { ...base, state: 'queued' }),
      tool('n', { state: 'completed', subagent: { title: 'Runner', steps: [tool('s', base)], status: 'done' } }),
      tool('o', { state: 'completed', tool: { ...base.tool, decision: { outcome: 'allowed', at: at(0) } } }),
    ]
    for (const message of hidden) expect([message.id, alwaysShown(message)]).toEqual([message.id, false])
  })

  it('keeps a growing section under its first step, so it keeps its place and whether it is open', () => {
    const read = (id: string, extra: Partial<Message> = {}) => tool(id, { tool: { kind: 'read' }, ...extra })
    const key = (...replies: Message[]) => {
      const block = turnBlocks(firstTurn([user('u'), ...replies]))[0]!
      const first = block.kind === 'work' ? block.items[0] : undefined
      return block.kind === 'work' ? [block.key, first?.kind === 'steps' ? first.items[0]!.message.id : undefined] : []
    }
    expect(key(read('r1'), read('r2'), read('r3'))).toEqual(['work:r1', 'r1'])
    expect(key(read('r1'), read('r2'), read('r3'), read('r4'), read('r5', { state: 'running' }))).toEqual(['work:r1', 'r1'])
  })

  it("keeps the work block's key from its first row, so rows join it without remounting it", () => {
    const before = turnBlocks(firstTurn([user('u'), tool('t1')]))
    const after = turnBlocks(firstTurn([user('u'), tool('t1'), tool('t2')]))
    expect(before[0]).toMatchObject({ key: 'work:t1' })
    expect(after[0]).toMatchObject({ key: 'work:t1' })
  })

  it('keeps a question out of the fold: it is what the person said', () => {
    const blocks = turnBlocks(firstTurn([user('u'), tool('q', { toolName: 'ask_user' }), tool('t'), reply('a', '好')]))
    expect(shape(blocks)).toEqual(['q', ['steps:1'], 'a'])
  })

  it('keeps quiet checklist calls in the plan card and exposes cancelled, interrupted and unknown results', () => {
    const checklist = (id: string, fields?: Partial<Message>) => tool(id, { toolName: 'update_plan', ...fields })
    const turn = firstTurn([
      user('u'),
      checklist('routine'),
      checklist('running', { state: 'running' }),
      checklist('cancelled', { state: 'cancelled' }),
      checklist('interrupted', { state: 'cancelled', interrupted: true }),
      checklist('unknown', { state: 'failed', text: 'TOOL_OUTCOME_UNKNOWN: 结果未知' }),
    ])
    const exceptions = ['tool:cancelled', 'tool:interrupted', 'tool:unknown']
    expect(shape(turnBlocks(turn))).toEqual([exceptions])
    expect(shape(turnBlocks(turn, 'routine'))).toEqual([['steps:1', ...exceptions]])
  })

  it.each([
    { name: 'ordinary tool', tail: [tool('tail')] },
    { name: 'tool exception', tail: [tool('tail', { state: 'failed' })] },
    { name: 'prose', tail: [reply('tail', '已有正文')] },
    { name: 'system note', tail: [{ id: 'tail', role: 'system', text: '记录' } satisfies Message] },
    { name: 'picture', tail: [tool('tail', { tool: { imageGeneration: true } })] },
  ])('appends live reasoning to $name without regrouping the committed prefix', ({ tail }) => {
    const messages = [user('u'), tool('first'), reply('progress', '进度'), ...tail]
    const projection = projectTurns(messages)
    const turn = projection.turns[0]!
    const committed = turnBlocks(turn)
    for (const [liveText, liveReasoning] of [
      ['好', ''],
      ['', '想'],
      ['好', '想'],
    ] as const) {
      const live = liveTurn(projection, detail(messages, { liveMessageId: 'live', liveText, liveReasoning }, 'running'))!
      const view = appendLiveReasoning(committed, live.replies.at(-1)!, Boolean(liveText))
      const projected = turnBlocks(live)
      expect(view).toEqual(liveText ? projected.slice(0, -1) : projected)
      expect(view[0]).toBe(committed[0])
      if (!liveReasoning) expect(view).toBe(committed)
    }
    expect(committed).toEqual(turnBlocks(turn))
  })

  it('appends after persisted tool changes and uses the committed reply when its streaming ID settles', () => {
    const plan = tool('plan', { toolName: 'update_plan' })
    const messages = [user('u'), plan, tool('call', { state: 'running' })]
    const projection = projectTurns(messages)
    const live = { liveMessageId: 'answer', liveText: '正在写', liveReasoning: '还在想' }
    const changed = [messages[0]!, plan, tool('call', { state: 'failed', text: '失败' })]
    const updated = projectTurns(changed, projection.turns)
    const turn = liveTurn(updated, detail(changed, live, 'running'))!
    const committed = turnBlocks(updated.turns[0]!, plan.id)
    const view = appendLiveReasoning(committed, turn.replies.at(-1)!, true)
    expect(view).toEqual(turnBlocks(turn, plan.id).slice(0, -1))
    expect(shape(view)).toEqual([['steps:1', 'tool:call', 'steps:0']])
    if (view[0]?.kind !== 'work' || committed[0]?.kind !== 'work') throw new Error('missing work')
    expect(view[0].items[0]).toBe(committed[0].items[0])
    const messagesWithAnswer = [...changed, reply('answer', '完成')]
    const settled = projectTurns(messagesWithAnswer, updated.turns)
    expect(liveTurn(settled, detail(messagesWithAnswer, live, 'running'))).toBe(settled.turns[0])
    expect(shape(turnBlocks(settled.turns[0]!, plan.id))).toEqual([['steps:1', 'tool:call'], 'answer'])
  })

  it("gives a failed row the first line of what it reported, without the runtime's code, cut", () => {
    expect(failureReason({ state: 'failed', text: 'TOOL_ERROR: 2 个测试没有通过\nFAIL a.ts' })).toBe('2 个测试没有通过')
    // The runtime's code is for the model: the output as shown starts with what the tool said.
    expect(shownToolOutput({ state: 'failed', text: 'TOOL_ERROR: 2 个测试没有通过\nFAIL a.ts' })).toBe('2 个测试没有通过\nFAIL a.ts')
    // History the Host summarises for a device that may not read it joins each fact, code first, after a blank line
    // (apps/host/src/task-content.ts).
    expect(
      shownToolOutput({
        state: 'failed',
        text: 'TOOL_OUTCOME_UNKNOWN: 结果未知，请先核对它做了什么。Latch 不会自动重做。\n\nTOOL_ERROR: 工具报告失败，详细输出未向此设备显示。',
      }),
    ).toBe('结果未知，请先核对它做了什么。Latch 不会自动重做。\n\n工具报告失败，详细输出未向此设备显示。')
    expect(shownToolOutput({ state: 'cancelled', text: 'QUESTION_CLOSED: 提问已结束，没有回答。' })).toBe('提问已结束，没有回答。')
    expect(failureReason({ state: 'failed', text: '' })).toBe('没有成功')
    expect(failureReason({ state: 'failed', text: '', tool: { exitCode: 17 } })).toBe('退出码 17')
    expect(failureReason({ state: 'failed', text: 'Error: invalid input', tool: { exitCode: 17 } })).toBe('Error: invalid input')
    // A call that reported nothing carries its arguments as its text; a line of JSON says nothing about why, and is not shown as output.
    expect(shownToolOutput({ state: 'completed', text: '{\n  "steps": []\n}', tool: { input: '{\n  "steps": []\n}' } })).toBe('')
    expect(shownToolOutput({ state: 'completed', text: 'update_steps', tool: { title: 'update_steps' } })).toBe('')
    expect(failureReason({ state: 'failed', text: '{\n  "command": "ls"\n}', tool: { input: '{\n  "command": "ls"\n}' } })).toBe('没有成功')
    expect(failureReason({ state: 'failed', text: 'x'.repeat(200) })).toHaveLength(121)
    // A runner's output passes cases before it names the error; the row says the error, without its colours.
    expect(
      failureReason({
        state: 'failed',
        text: ' \u001b[32m✓\u001b[39m renders\n \u001b[31m×\u001b[39m connects\n   \u001b[31mError: connect ECONNREFUSED\u001b[39m',
      }),
    ).toBe('Error: connect ECONNREFUSED')
    expect(failureReason({ state: 'failed', text: ' ✓ keeps the key\n × clears the key\n   AssertionError: expected kept' })).toBe(
      'AssertionError: expected kept',
    )
  })
})

describe('folded work sections', () => {
  const run = (id: string, command = id, extra: Partial<Message> = {}) =>
    tool(id, { tool: { kind: 'execute', input: JSON.stringify({ command }) }, ...extra })
  const read = (id: string) => tool(id, { tool: { kind: 'read', locations: [`src/${id}.ts`] } })
  const thought = (id: string) => reply(id, '', { reasoning: '想' })
  const rows = (items: readonly WorkItem[]) =>
    items.map(item => (item.kind === 'steps' ? 'steps' : item.kind === 'tool' ? item.message.id : `~${item.message.id}`))
  const work = (replies: Message[]) => {
    const block = turnBlocks(firstTurn([user('u'), ...replies])).find(item => item.kind === 'work')
    return block?.kind === 'work' ? block.items : []
  }
  const section = (replies: Message[]) => {
    const steps = work(replies).find(item => item.kind === 'steps')
    return steps?.kind === 'steps' ? steps.items : []
  }
  const shot = (id: string, extra: Partial<Message> = {}) =>
    tool(id, {
      toolName: 'browser_screenshot',
      tool: { kind: 'read', toolTitle: '浏览器截图' },
      attachments: [{ id, name: `${id}.png`, mime: 'image/png', kind: 'image', size: 3, sha256: '0'.repeat(64) }],
      ...extra,
    })

  it('gathers adjacent screenshots by source, leaving decisions, other tools and unsuccessful calls in place', () => {
    const first = shot('a')
    const second = shot('b')
    const simulator = [shot('c', { toolName: 'device_screenshot' }), shot('d', { toolName: 'device_screenshot' })]
    expect(gatheredWork(work([first, second, ...simulator, run('check'), shot('last')]), [])).toEqual([
      { kind: 'screenshots', messages: [first, second] },
      { kind: 'screenshots', messages: simulator },
      { kind: 'steps', items: [{ kind: 'tool', message: run('check') }] },
      { kind: 'tool', message: shot('last') },
    ])
    for (const between of [
      shot('failed', { state: 'failed' }),
      shot('unknown', { state: 'failed', text: 'TOOL_OUTCOME_UNKNOWN: check' }),
      shot('running', { state: 'running' }),
      shot('ask', { state: 'awaiting-approval' }),
      shot('judged', { tool: { judged: { by: 'reviewer', outcome: 'denied' } } }),
      shot('decision', { tool: { decision: { outcome: 'allowed', at: at(0) } } }),
      shot('edit', { tool: { kind: 'edit' } }),
      shot('external', { toolName: 'other' }),
      shot('none', { attachments: [] }),
      shot('file', { attachments: [{ id: 'text', name: 'log.txt', mime: 'text/plain', kind: 'text', size: 1, sha256: '0'.repeat(64) }] }),
    ]) {
      const original = work([first, between, second])
      expect(gatheredWork(original, [])).toEqual(original)
    }
    const awaiting = work([first, shot('tool:pending'), second])
    expect(
      gatheredWork(awaiting, [
        { id: 'approval', sessionId: 's', toolCallId: 'pending', toolName: 'browser_screenshot', reason: 'Confirm', requestedAt: at(0) },
      ]),
    ).toEqual(awaiting)
  })

  it('counts the pictures once and keeps each tool row addressable below the gallery', () => {
    const first = shot('first')
    const pair = shot('pair', { attachments: [...shot('second').attachments!, ...shot('third').attachments!] })
    const messages = [user('u'), first, pair, reply('end', '完成。')]
    const html = settledTranscript(messages, 'idle')
    expect(html).toContain('浏览器截图 · 3 张')
    expect(html.match(/截图会发给模型服务/gu)).toHaveLength(1)
    expect(html.match(/data-message-id="(?:first|pair)"/gu)).toEqual(['data-message-id="first"', 'data-message-id="pair"'])
    expect(html.match(/class="message-attachment"/gu)).toHaveLength(3)
    setLocale('en')
    try {
      expect(settledTranscript(messages, 'idle')).toContain('3 browser screenshots')
    } finally {
      setLocale('zh-CN')
    }
  })

  it('keeps an announced call in its folded section, so no row is drawn apart and then taken in', () => {
    const states = ['queued', 'running', 'completed'] as const
    for (const state of states) {
      const items = work([run('c1'), run('c2', 'sleep 3', { state })])
      expect(rows(items)).toEqual(['steps'])
      expect(items[0]!.kind === 'steps' && items[0].items.map(step => step.message.id)).toEqual(['c1', 'c2'])
    }
    // Announced, it is what the section is doing, as when it runs.
    expect(workSectionSummary(section([run('c1'), run('c2', 'sleep 3', { state: 'queued' })]))).toEqual({
      words: '进行中 · 运行 sleep 3',
      running: true,
    })
    // One that waits for the person still leaves the section.
    expect(rows(work([run('c1'), run('w', 'rm -rf x', { state: 'awaiting-approval' })]))).toEqual(['steps', 'w'])
  })

  it('exposes a model denial next to the steps that ran', () => {
    const judged = (id: string, judgement: NonNullable<NonNullable<Message['tool']>['judged']>, extra: Partial<Message> = {}) =>
      tool(id, { tool: { kind: 'execute', input: JSON.stringify({ command: id }), judged: judgement }, ...extra })
    const unasked = judged('u1', { by: 'Codex', outcome: 'unasked' })
    const approved = judged('o1', { by: 'Latch 内置', outcome: 'approved', own: true, reason: '只读' })
    const review = tool('d', { state: 'failed', tool: { kind: 'think', judged: { by: 'Codex', outcome: 'denied' } } })
    expect(rows(work([unasked, run('c1'), review, approved]))).toEqual(['steps', 'd', 'steps'])
  })

  it('counts a run in the words of its steps, the most frequent first, two kinds and the rest', () => {
    const search = (id: string) => tool(id, { tool: { kind: 'search', input: '{"query":"x"}' } })
    const list = (id: string) =>
      tool(id, { tool: { kind: 'execute', input: '{"command":"ls src"}', actions: [{ kind: 'list', path: 'src' }] } })
    const steps = [
      ...['r1', 'r2', 'r3', 'r4', 'r5'].map(read),
      ...['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(id => run(id)),
      search('s1'),
      search('s2'),
      list('l1'),
    ]
    expect(runWords(steps)).toBe('运行 6 条命令，读取 5 个文件，另 3 项')
    // The section summary says it the same way.
    expect(workSectionSummary(steps.map(message => ({ kind: 'tool' as const, message }))).words).toBe(
      '运行 6 条命令，读取 5 个文件，另 3 项',
    )
    setLocale('en')
    try {
      expect(runWords(steps)).toBe('Ran 6 commands, Read 5 files, 3 more')
    } finally {
      setLocale('zh-CN')
    }
  })

  it('shows the first line of a command on several lines, unwrapped, and counts the rest', () => {
    const multi = run('m', `/bin/zsh -lc 'rg -n "reads-row" apps/web/src \\\n  --glob "*.css"'`)
    expect(toolLabel(multi)).toEqual({ verb: '运行', object: 'rg -n "reads-row" apps/web/src', mono: true, more: 1 })
    const plain = run('p', 'set -e\nnpm ci\n\nnpm test')
    expect(toolLabel(plain)).toEqual({ verb: '运行', object: 'set -e', mono: true, more: 2 })
    // A command on one line has no count.
    expect(toolLabel(run('one', 'git status'))).toEqual({ verb: '运行', object: 'git status', mono: true })
  })

  it('opens a section to its steps in order, never to runs that would form as steps end', () => {
    const steps = [thought('t1'), run('c1'), run('c2'), thought('t2'), run('c3'), read('r1')]
    expect(rows(section(steps))).toEqual(['~t1', 'c1', 'c2', '~t2', 'c3', 'r1'])
    const running = run('c4', 'sleep 3', { state: 'running' })
    expect(rows(section([...steps, running]))).toEqual(['~t1', 'c1', 'c2', '~t2', 'c3', 'r1', 'c4'])
    // An edit among them changes nothing above it.
    const edit = tool('e', { tool: { kind: 'edit', diffs: [{ path: 'a.ts', newText: 'x' }] } })
    expect(rows(section([run('c1'), run('c2'), run('c3'), edit, run('c4')]))).toEqual(['c1', 'c2', 'c3', 'e', 'c4'])
  })

  it(`lists ${STEP_CAP} steps of an opened list and keeps the rest behind a count, never a failure`, () => {
    const many = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => run(`${prefix}${index + 1}`))
    const failed = run('f', 'pnpm test', { state: 'failed', text: 'boom' })
    // A failure ends the section and always shows: it is never in the list the cap cuts.
    const items = work([...many('a', 12), failed, ...many('b', 3)])
    expect(rows(items)).toEqual(['steps', 'f', 'steps'])
    const first = items[0]!
    const capped = capRows(first.kind === 'steps' ? first.items : [])
    expect(capped.shown.map(item => (item.kind === 'tool' ? item.message.id : ''))).toEqual(many('a', 8).map(message => message.id))
    expect([capped.count, capped.rest.length]).toEqual([4, 4])
    // Thoughts are no steps: they show between the first eight steps and do not count toward the rest.
    const thoughtful = capRows(section([...many('a', 8), thought('t0'), ...many('b', 2)]))
    expect([thoughtful.shown.length, thoughtful.count]).toEqual([9, 2])
    expect(thoughtful.shown.at(-1)?.message.id).toBe('t0')
    // A rest of one step shows rather than a button.
    expect(capRows(many('a', 9).map(message => ({ kind: 'tool' as const, message }))).count).toBe(0)
    // What still runs past the cut waits behind the button with the rest: it is not drawn below it and then counted.
    const live = capRows(
      [...many('a', 12), run('now', 'sleep 3', { state: 'running' })].map(message => ({ kind: 'tool' as const, message })),
    )
    expect([live.count, live.rest.at(-1)]).toMatchObject([5, { message: { id: 'now' } }])
  })
})

describe('decided approvals', () => {
  const decision = (outcome: 'allowed' | 'rejected' | 'expired' | 'cancelled') => ({ outcome, at: day(14, 32) })
  const call = (extra: Partial<Message>) => ({ text: '', ...extra })

  it('shows a call its approval kept from running by how the approval ended, and a person’s choice with its time', () => {
    expect(shownToolState(call({ state: 'failed', tool: { decision: decision('rejected') } }))).toBe('rejected')
    expect(shownToolState(call({ state: 'failed', tool: { decision: decision('cancelled') } }))).toBe('cancelled')
    expect(shownToolState(call({ state: 'cancelled', tool: { decision: decision('expired') } }))).toBe('expired')
    expect(shownToolState(call({ state: 'failed', tool: { decision: decision('allowed') } }))).toBe('failed')
    expect(shownToolState(call({ state: 'awaiting-approval', tool: { decision: decision('rejected') } }))).toBe('awaiting-approval')
    const now = new Date(2026, 9, 24, 18).getTime()
    expect(decisionLine({ ...decision('rejected'), via: 'other-device' }, now)).toEqual({
      text: '已拒绝 · 14:32',
      title: '2026年10月24日 周六 14:32:00 · 在其他设备上决定',
      full: '已拒绝 · 2026年10月24日 周六 14:32:00 · 在其他设备上决定',
    })
    expect(decisionLine(decision('allowed'), new Date(2026, 9, 25, 9).getTime()).text).toBe('已允许 · 昨天 14:32')
    expect(decisionLine(decision('cancelled'), now)).toMatchObject({
      text: '已取消（会话停止）',
      title: expect.not.stringContaining('没有执行'),
    })
    expect(decisionLine({ ...decision('cancelled'), subagentStopped: true }, now)).toMatchObject({
      text: '已取消（子 Agent 停止）',
      title: expect.not.stringContaining('还没有人回答'),
    })
    expect(decisionLine(decision('expired'), now).text).toBe('已过期')
    expect(decisionLine({ outcome: 'rejected', at: 'not a time' }, now)).toMatchObject({ text: '已拒绝', title: '已拒绝' })
  })

  it('keeps the state and the changes an agent reports for a call that started or completed after a rejection', () => {
    const diffs = [{ path: 'src/app.ts', newText: 'x\n', previous: 'none' as const }]
    // The agent ran the call anyway (its ask was advisory), or it was allowed once and rejected on a later ask.
    for (const reported of [
      call({ state: 'completed', tool: { kind: 'edit', diffs, decision: decision('rejected') } }),
      call({ state: 'failed', startedAt: day(14, 31), tool: { kind: 'edit', diffs, decision: decision('rejected') } }),
      call({ state: 'completed', tool: { kind: 'edit', diffs, decision: decision('cancelled') } }),
    ]) {
      expect(unrunOutcome(reported)).toBeUndefined()
      expect(shownToolState(reported)).toBe(reported.state)
      expect(appliedDiffs(reported)).toEqual(diffs)
      expect(ranDespite(reported)).toEqual(reported.tool?.decision)
      const effects = sideEffects(firstTurn([user('u'), tool('t', reported)]))
      expect(effects.edits + effects.unknown).toBe(1)
    }
    // A call that settled without starting and was not allowed: its proposed diff is no change.
    const unrun = call({ state: 'failed', tool: { kind: 'edit', diffs, decision: decision('rejected') } })
    expect(appliedDiffs(unrun)).toEqual([])
    expect(ranDespite(unrun)).toBeUndefined()
    // While it waits, or queued, nothing is applied yet.
    expect(appliedDiffs(call({ state: 'awaiting-approval', tool: { diffs } }))).toEqual([])
    expect(appliedDiffs(call({ state: 'queued', tool: { diffs } }))).toEqual([])
  })

  it('reads a rejection recorded before decision records as 已拒绝 and drops its internal code', () => {
    const legacy = call({ state: 'failed', tool: { kind: 'edit', output: 'APPROVAL_REJECTED: 用户拒绝了本次工具调用，未执行该操作。' } })
    expect(shownToolState(legacy)).toBe('rejected')
    expect(shownToolOutput(legacy)).toBe('用户拒绝了本次工具调用，未执行该操作。')
    expect(resendWarning(sideEffects(firstTurn([user('u'), tool('t', legacy)])))).toBeUndefined()
    // Only a failure that starts with the code, and only without a record.
    expect(shownToolState(call({ state: 'failed', text: 'TOOL_ERROR: APPROVAL_REJECTED: x' }))).toBe('failed')
    expect(shownToolState({ ...legacy, tool: { ...legacy.tool, decision: decision('allowed') } })).toBe('failed')
  })
})

describe('resending a turn', () => {
  it('asks first only when a tool that may change something ran, failed, stopped or has an unknown outcome', () => {
    expect(resendWarning(effects('read', 'completed'))).toBeUndefined()
    expect(resendWarning(effects('edit', 'queued'))).toBeUndefined()
    expect(resendWarning(effects('execute', 'cancelled', 'TOOL_NOT_STARTED: …'))).toBeUndefined()
    // A call its approval kept from running (it settled without starting) changed nothing.
    const declined = (outcome: 'rejected' | 'expired' | 'cancelled') =>
      sideEffects(firstTurn([user('u'), tool('t', { state: 'failed', tool: { kind: 'edit', decision: { outcome, at: day(9) } } })]))
    for (const outcome of ['rejected', 'expired', 'cancelled'] as const) expect(resendWarning(declined(outcome))).toBeUndefined()
    expect(resendWarning(effects('edit', 'completed'))).toBe(
      '上一次已经执行了 1 个操作：修改 1 个文件。重新发送后，Harness 可能再次执行它们。',
    )
    expect(resendWarning(effects('execute', 'failed'))).toBe(
      '上一次已经执行了 1 个操作：运行 1 条命令。重新发送后，Harness 可能再次执行它们。',
    )
    expect(resendWarning(effects(undefined, 'completed'))).toContain('调用 1 次其他工具')
    expect(resendWarning(effects('execute', 'running'))).toBe(
      '上一次有 1 个操作结果未知，可能已经执行。重新发送后，Harness 可能再次执行它们。',
    )
    expect(resendWarning(effects('other', 'failed', 'TOOL_OUTCOME_UNKNOWN: …'))).toContain('结果未知')
  })

  it('offers 重试 on the latest turn only, and sends its prompt again', () => {
    const sent: string[] = []
    const render = (status: TaskStatus) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          detail: detail([user('u1'), reply('a1', '好'), user('u2'), reply('a2', '部分', { state: 'failed' })], {}, status),
          approvals: [],
          harnessName: 'Latch',
          retry: { onResend: prompt => sent.push(prompt) },
        }),
      )
    expect(render('failed').match(/aria-label="重试"/g)).toHaveLength(1)
    expect(render('idle').match(/aria-label="重试"/g)).toHaveLength(1)
  })
})

describe('the live run', () => {
  it('measures the run on the Host clock without approval waits, frozen while one is open', () => {
    const running = detail([], { runStartedAt: at(0), runWaitMs: 5000 }, 'running')
    expect(runElapsed(running, T0 + 20_000)).toBe(15_000)
    const waiting = { ...running, runWaitingSince: at(17_000) }
    expect(runElapsed(waiting, T0 + 20_000)).toBe(12_000)
    expect(runElapsed(waiting, T0 + 60_000)).toBe(12_000)
    expect(runElapsed(detail([]), T0)).toBeUndefined()
  })

  it('follows the Host clock, ignoring an offset that changed by less than a second', () => {
    vi.useFakeTimers({ now: T0 - 30_000, toFake: ['Date'] })
    const mac = { scope: '' }
    observeHostTime(mac, new Date(T0).toISOString(), T0 - 30_000)
    expect(hostNow(mac)).toBe(T0)
    observeHostTime(mac, new Date(T0 + 500).toISOString(), T0 - 30_000)
    expect(hostNow(mac)).toBe(T0)
    observeHostTime(mac, 'not a time')
    vi.setSystemTime(T0 - 20_000)
    expect(hostNow(mac)).toBe(T0 + 10_000)
  })

  it("keeps each computer's clock apart, so one that is off shifts its own times only", () => {
    vi.useFakeTimers({ now: T0, toFake: ['Date'] })
    const mac = { scope: '' }
    const other = { scope: 'other:' }
    observeHostTime(other, new Date(T0 + 3_600_000).toISOString())
    expect(hostNow(other)).toBe(T0 + 3_600_000)
    expect(hostNow(mac)).toBe(T0)
    observeHostTime(mac, new Date(T0 + 5_000).toISOString())
    expect(hostNow(mac)).toBe(T0 + 5_000)
    expect(hostNow(other)).toBe(T0 + 3_600_000)
  })

  it('says what the run does: stopping, waiting for you, a running tool, the reply, reasoning, starting or the model', () => {
    const base = detail([user('u')], {}, 'running')
    const phase = (extra: Partial<TaskDetail>, opts: { cancelling?: boolean; approvals?: number } = {}) =>
      phaseText(livePhase({ ...base, ...extra }, { cancelling: false, approvals: 0, hostNow: T0 + 12_000, ...opts }), 'Codex')
    expect(phase({}, { cancelling: true })).toBe('正在停止…')
    expect(phase({}, { approvals: 1 })).toBe('需要你')
    const optional = {
      id: 'q',
      toolCallId: 't',
      state: 'pending' as const,
      prompt: 'Any ideas?',
      questions: [],
      nonBlocking: true as const,
    }
    expect(phase({ questions: [optional], liveText: '好' })).toBe('正在回复')
    expect(phase({ questions: [optional] }, { approvals: 1 })).toBe('需要你')
    expect(
      phase({ messages: [user('u'), tool('t', { state: 'running', tool: { kind: 'execute', input: '{"command":"pnpm test"}' } })] }),
    ).toBe('运行 pnpm test')
    // A tool without a kind Latch reads says 正在执行 with its title; so does the driver's own phase.
    expect(phase({ messages: [user('u'), tool('t', { state: 'running', toolName: 'mcp_lookup' })] })).toBe('正在执行 mcp_lookup')
    expect(phase({ activity: { phase: 'tool', toolName: 'lookup' } })).toBe('正在执行 lookup')
    expect(phase({ liveText: '好' })).toBe('正在回复')
    expect(phase({ liveReasoning: '想' })).toBe('正在思考')
    expect(phase({ activity: { phase: 'starting', since: at(5000) } })).toBe('正在启动 Codex…')
    expect(phase({ activity: { phase: 'starting', since: at(0) } })).toBe('Codex 启动较慢…')
    expect(phase({ activity: { phase: 'model' } })).toBe('等待模型…')
    // Recording the project's files before the prompt goes out is never a slow start, however long it takes.
    const tracking = { activity: { phase: 'tracking', since: at(0) } } as unknown as Partial<TaskDetail>
    expect(phase(tracking)).toBe('正在记录项目文件…')
    expect(runStatus({ ...base, ...tracking }, { cancelling: false, approvals: 0, hostNow: T0 + 60_000, harness: 'Codex' }).text).toBe(
      '正在记录项目文件…',
    )
  })

  it('names what really runs, with one clock, and stays silent while the person is the one awaited', () => {
    const live = (extra: Partial<RunLive>): RunLive => ({ runId: 'r', activity: 'model', since: at(0), lastEventAt: at(0), ...extra })
    const status = (
      extra: Partial<TaskDetail>,
      summary: Partial<TaskSummary> = {},
      opts: { approvals?: number; cancelling?: boolean } = {},
    ) => {
      const base = detail([user('u')], { runStartedAt: at(0), ...extra }, 'running')
      return runStatus(
        { ...base, summary: { ...base.summary, ...summary } },
        { cancelling: false, approvals: 0, hostNow: T0 + 72_000, harness: 'Codex', ...opts },
      )
    }
    // `inHeader`: the title row says running and stopping once, so the line under the turn draws neither.
    expect(status({}, { live: live({}) })).toEqual({ tone: 'plain', text: '运行中', clock: '1:12', inHeader: true })
    expect(status({}, { live: live({ activity: 'command', commandName: 'swift test' }) })).toEqual({
      tone: 'plain',
      text: '命令运行中 · swift test',
      clock: '1:12',
      inHeader: true,
    })
    expect(status({}, { live: live({ activity: 'approval' }) }, { approvals: 1 })).toEqual({ tone: 'quiet', text: '需要你' })
    expect(status({ questions: [{}] as unknown as TaskDetail['questions'] }).tone).toBe('quiet')
    expect(status({}, {}, { cancelling: true })).toEqual({ tone: 'plain', text: '正在停止…', inHeader: true })
    expect(status({ activity: { phase: 'starting', since: at(71_000) } })).toEqual({ tone: 'plain', text: '正在启动 Codex…' })
  })

  it('reports a lull in output as ordinary running feedback and keeps unsupported requests distinct', () => {
    const base = detail([user('u')], { runStartedAt: at(0) }, 'running')
    const quiet = (live: RunLive, now: number) =>
      runStatus({ ...base, summary: { ...base.summary, live } }, { cancelling: false, approvals: 0, hostNow: T0 + now, harness: 'Codex' })
    const model = quiet(
      { runId: 'r', activity: 'model', since: at(0), lastEventAt: at(0), silent: true, silenceThresholdMs: 120_000 },
      180_000,
    )
    expect(model).toEqual({ tone: 'plain', text: '等模型回应 · 3 分钟没有新内容', noOutput: true })
    const command = quiet(
      {
        runId: 'r',
        activity: 'command',
        commandName: 'pnpm test',
        since: at(0),
        lastEventAt: at(0),
        silent: true,
        silenceThresholdMs: 600_000,
      },
      720_000,
    )
    expect(command).toEqual({ tone: 'plain', text: 'pnpm test · 12 分钟未收到新输出', noOutput: true })
    const unknown = quiet(
      {
        runId: 'r',
        activity: 'model',
        since: at(0),
        lastEventAt: at(1000),
        unrecognized: { count: 1, at: at(1000), method: 'terminal/create', messageId: 'n1' },
      },
      5000,
    )
    expect(unknown).toEqual({ tone: 'amber', text: 'Codex 发来不支持的请求 terminal/create', viewMessageId: 'n1' })
    // The engine went on after the request it did not get an answer to: nothing is stuck on it.
    const wentOn = quiet(
      { runId: 'r', activity: 'model', since: at(0), lastEventAt: at(2000), unrecognized: { count: 1, at: at(1000) } },
      5000,
    )
    expect(wentOn.tone).toBe('plain')
    // An older Host has no such field: its last output is all there is to go on.
    const older = (now: number) =>
      runStatus(detail([user('u')], { lastOutputAt: at(0) }, 'running'), {
        cancelling: false,
        approvals: 0,
        hostNow: T0 + now,
        harness: 'Codex',
      })
    expect(older(119_000).tone).toBe('plain')
    expect(older(121_000)).toEqual({ tone: 'plain', text: '2 分钟没有新输出', noOutput: true })
  })

  it('keeps one clock format', () => {
    expect(runClock(47_000)).toBe('0:47')
    expect(runClock(72_000)).toBe('1:12')
    expect(runClock(3_723_000)).toBe('1:02:03')
  })

  it('says how a run ended when it took more than an answer, naming what nobody can vouch for', () => {
    const summary = (runEnd: TaskSummary['runEnd']): TaskSummary => ({
      harnessId: 'standard',
      id: 's',
      title: 't',
      status: 'failed',
      updatedAt: '',
      ...(runEnd ? { runEnd } : {}),
    })
    expect(runEndLine(summary(undefined), 'Codex')).toBeUndefined()
    expect(
      runEndLine(summary({ reason: 'process-exited', at: at(0), unknownResults: [{ messageId: 'm', name: 'pnpm test' }] }), 'Codex'),
    ).toEqual({
      tone: 'red',
      text: 'Codex 已退出 · 这一轮没有完成 · 这 1 条命令结果未知，请核对',
      unknown: ['pnpm test'],
      retry: true,
      check: false,
    })
    expect(runEndLine(summary({ reason: 'forced-stop', at: at(0), unknownResultCount: 2 }), 'Codex')).toEqual({
      tone: 'amber',
      text: '已强制停止 · 这 2 条命令结果未知，请核对',
      unknown: [],
      retry: false,
      check: false,
    })
    expect(runEndLine(summary({ reason: 'turn-ended', at: at(0) }), 'Codex')).toBeUndefined()
    // The Host's stop is nobody's cancel: it says so, offers 重试, and claims nothing about the calls it cut off.
    expect(runEndLine(summary({ reason: 'host-stopped', at: at(0), unknownResults: [{ messageId: 'm', name: 'make' }] }), 'Codex')).toEqual(
      {
        tone: 'amber',
        text: 'Latch 重启时中断 · 这 1 条命令结果未知，请核对',
        unknown: ['make'],
        retry: true,
        check: false,
      },
    )
    // Refused for want of a login: amber until the Harness itself says it is logged in, then 已登录 with 重试 alone. The
    // record of the run does not change, and no other ending is ever read as resolved.
    const refused = summary({ reason: 'login-required', at: at(0) })
    expect(runEndLine(refused, 'Codex')).toEqual({
      tone: 'amber',
      text: 'Codex 还没登录 · 登录后重试',
      unknown: [],
      retry: true,
      check: false,
    })
    expect(runEndLine(refused, 'Codex', undefined, true)).toEqual({ tone: 'plain', text: '已登录', unknown: [], retry: true, check: false })
    expect(runEndLine(summary({ reason: 'process-exited', at: at(0) }), 'Codex', undefined, true)).toMatchObject({ tone: 'red' })
    // A call whose own row is in the turn already says 结果未知 there: the note counts it and does not list it again.
    const stopped = summary({ reason: 'host-stopped', at: at(0), unknownResults: [{ messageId: 'm', name: '运行长任务' }] })
    expect(runEndLine(stopped, 'Codex', new Set(['m']))).toMatchObject({
      text: 'Latch 重启时中断 · 这 1 条命令结果未知，请核对',
      unknown: [],
    })
  })

  it('offers 已核对 only while the Host holds the session for unknown results, and says so once it no longer does', () => {
    const ended = (board: TaskSummary['board'], runEnd: TaskSummary['runEnd'], status: TaskSummary['status'] = 'failed'): TaskSummary => ({
      harnessId: 'standard',
      id: 's',
      title: 't',
      status,
      updatedAt: '',
      ...(runEnd ? { runEnd } : {}),
      ...(board ? { board } : {}),
    })
    const cut = { reason: 'host-stopped' as const, at: at(0), unknownResultCount: 2 }
    const waiting = ended({ group: 'attention', reason: 'unknown', settle: 'run-1', card: true }, cut)
    expect(runEndLine(waiting, 'Codex')).toMatchObject({ text: 'Latch 重启时中断 · 这 2 条命令结果未知，请核对', check: true })
    // Checked: the failure may still hold it, but no longer for these results.
    const checked = ended({ group: 'attention', reason: 'failed', settle: 'run-1', card: true }, cut)
    expect(runEndLine(checked, 'Codex')).toMatchObject({ text: 'Latch 重启时中断 · 这 2 条命令结果未知 · 已核对', check: false })
    expect(runEndLine(ended({ group: 'done', settle: 'run-1' }, cut, 'idle'), 'Codex')).toMatchObject({ check: false })
    // Nothing unknown, or a Host that groups nothing: no button, and the words of before.
    expect(
      runEndLine(ended({ group: 'attention', reason: 'failed', settle: 'run-1' }, { reason: 'process-exited', at: at(0) }), 'Codex'),
    ).toMatchObject({ check: false })
    expect(runEndLine(ended(undefined, cut), 'Codex')).toMatchObject({
      text: 'Latch 重启时中断 · 这 2 条命令结果未知，请核对',
      check: false,
    })
  })

  it("reads a call the Host's stop cut off as interrupted, and one with no reported result as unknown, never as failed", () => {
    const unknown = 'TOOL_OUTCOME_UNKNOWN: 结果未知，请先核对它做了什么。'
    expect(shownToolState(tool('a', { state: 'failed', text: unknown, interrupted: true }))).toBe('interrupted')
    expect(shownToolState(tool('b', { state: 'cancelled', text: 'TOOL_NOT_STARTED: x', interrupted: true }))).toBe('interrupted')
    expect(shownToolState(tool('c', { state: 'failed', text: unknown }))).toBe('unknown')
    expect(shownToolState(tool('d', { state: 'failed', text: 'TOOL_ERROR: boom' }))).toBe('failed')
    // An earlier turn the Host's stop cut off reads as interrupted, not as stopped by someone.
    const turn = firstTurn([user('u'), reply('r', '一半', { state: 'cancelled', interrupted: true })])
    expect(turnOutcome(turn, undefined)).toBe('interrupted')
    expect(sideEffects(turn)).toMatchObject({ unknown: 0 })
    const cut = firstTurn([user('u'), tool('t', { state: 'failed', text: unknown, interrupted: true, tool: { kind: 'execute' } })])
    expect(sideEffects(cut)).toMatchObject({ unknown: 1 })
    expect(resendWarning(sideEffects(cut))).toContain('结果未知')
  })

  it('follows the prompt until the agent answers', () => {
    const turn = firstTurn([user('u')])
    const running = (activity: RunLive['activity'] | undefined, extra: Partial<TaskDetail> = {}) => {
      const base = detail([user('u')], extra, 'running')
      return {
        ...base,
        summary: { ...base.summary, ...(activity ? { live: { runId: 'r', activity, since: at(0), lastEventAt: at(0) } } : {}) },
      }
    }
    expect(deliveryWords(running('starting'), turn)).toBe('Mac 已收到')
    expect(deliveryWords(running('model'), turn)).toBe('Harness 已开始')
    expect(deliveryWords(running('model', { liveText: '好' }), turn)).toBeUndefined()
    expect(deliveryWords(running(undefined), turn)).toBeUndefined()
    expect(deliveryWords(running('model'), firstTurn([user('u'), reply('a', '好')]))).toBeUndefined()
    // A turn that only runs tools says nothing more under the prompt once its first row shows.
    expect(
      deliveryWords(running('model'), firstTurn([user('u'), tool('t', { state: 'running', tool: { kind: 'execute' } })])),
    ).toBeUndefined()
  })
})

/** A local time on 24 October 2026, in milliseconds and as the Host writes it. */
const ms = (hours: number, minutes: number, seconds = 0) => new Date(2026, 9, 24, hours, minutes, seconds).getTime()
const iso = (hours: number, minutes: number, seconds = 0) => new Date(ms(hours, minutes, seconds)).toISOString()

/** A settled transcript of `messages` whose session ended as `status`. */
const settledTranscript = (messages: Message[], status: TaskStatus) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      detail: detail(messages, {}, status),
      approvals: [],
      harnessName: 'Latch',
    }),
  )

/** A transcript whose latest turn streams its first words, in a session that uses fixture-large. */
const streamingTranscript = (status: TaskStatus) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      detail: {
        ...detail([user('u')], { liveText: '正在写', liveMessageId: 'live' }, status),
        summary: { harnessId: 'standard', id: 's', title: 't', status, updatedAt: '', model: 'fixture-large', providerId: 'fixture' },
      },
      approvals: [],
      harnessName: 'Latch',
      active: status === 'running',
    }),
  )

describe('a settled turn', () => {
  const now = ms(18, 0)

  it('says a stopped turn kept part of its reply only when it has prose, and an interrupted one kept content only when it has any', () => {
    expect(outcomeWords(firstTurn([user('u'), reply('a', '部分', { state: 'cancelled' })]), 'stopped')).toEqual([
      '已停止',
      '保留了部分回复',
    ])
    expect(outcomeWords(firstTurn([user('u'), tool('t', { state: 'cancelled' })]), 'stopped')).toEqual(['已停止'])
    expect(outcomeWords(firstTurn([user('u')]), 'stopped')).toEqual(['已停止'])
    expect(outcomeWords(firstTurn([user('u'), tool('t')]), 'interrupted')).toEqual(['回复中断', '保留了部分内容'])
    expect(outcomeWords(firstTurn([user('u')]), 'interrupted')).toEqual(['回复中断'])
    expect(outcomeWords(firstTurn([user('u')]), 'failed')).toEqual(['失败'])
    expect(outcomeWords(firstTurn([user('u'), reply('a', '好')]), 'completed')).toEqual([])
  })

  it('is dated by when its reply was sent, with its start, end, working time and approval wait in the tooltip', () => {
    const turn = firstTurn([
      user('u', { createdAt: iso(14, 31, 5), turn: { endedAt: iso(14, 32, 37), activeMs: 72_000, waitMs: 20_000 } }),
      reply('a', '好', { completedAt: iso(14, 32, 36) }),
    ])
    const times = turnTimes(turn)
    expect(times.sentAt).toBe(ms(14, 32, 37))
    expect(turnTimeTip(times, 'completed', now)).toBe('10月24日 14:31:05 开始 · 14:32:37 完成 · 用时 1 分 12 秒（不含等待批准 20 秒）')
    expect(turnTimeTip({ ...times, waitMs: 0 }, 'stopped', now)).toBe('10月24日 14:31:05 开始 · 14:32:37 停止 · 用时 1 分 12 秒')
    // History without the turn's end falls back to the last reply's completion; an interrupted turn has no duration.
    const older = firstTurn([
      user('u', { createdAt: iso(23, 59, 50) }),
      reply('a', '好', { completedAt: new Date(ms(24, 0, 20)).toISOString() }),
    ])
    expect(turnTimes(older).sentAt).toBe(ms(24, 0, 20))
    expect(turnTimeTip({ ...turnTimes(older), activeMs: 30_000 }, 'interrupted', now)).toBe(
      '10月24日 23:59:50 开始 · 10月25日 00:00:20 结束',
    )
    expect(turnTimeTip({}, 'completed', now)).toBeUndefined()

    // The footer shows the reply's time, not the prompt's (which is under the bubble), and no separate duration.
    const html = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail(turn.user ? [turn.user, ...turn.replies] : []),
        approvals: [],
        harnessName: 'Latch',
      }),
    )
    const footer = html.slice(html.indexOf('class="turn-footer'))
    expect(footer).toContain(`<time dateTime="${iso(14, 32, 37)}"`)
    expect(footer).not.toContain(`<time dateTime="${iso(14, 31, 5)}"`)
    expect(footer).toContain('14:32:37 完成 · 用时 1 分 12 秒（不含等待批准 20 秒）')
    expect(footer).not.toMatch(/class="turn-fact"[^>]*>用时/)
  })

  it('keeps working time in the footer when each section folds in place', () => {
    const at = { createdAt: iso(14, 31, 5), turn: { endedAt: iso(14, 32, 37), activeMs: 72_000 } }
    const worked = settledTranscript([user('u', at), tool('t'), reply('a', '好')], 'idle')
    expect(worked).toContain('读取 1 个文件')
    expect(worked).not.toContain('class="work-fold"')
    expect(worked).toContain('<span class="turn-fact">1 分 12 秒</span>')
    const plain = settledTranscript([user('u', at), reply('a', '好')], 'idle')
    expect(plain).toContain('<span class="turn-fact">1 分 12 秒</span>')
  })

  it('writes the outcome from what the turn kept', () => {
    const kept = settledTranscript([user('u'), reply('a', '部分', { state: 'cancelled' })], 'cancelled')
    expect(kept).toMatch(/class="turn-record outcome-stopped"><span>已停止 · .*保留了部分回复<\/span>/u)
    const nothing = settledTranscript([user('u'), tool('t', { state: 'cancelled' })], 'cancelled')
    expect(nothing).toContain('已停止')
    expect(nothing).not.toContain('保留了部分')
  })

  it('shows what a turn sent through Latch: the model that answered, its tokens, and the chosen model when another answered', () => {
    const routed = (routed: NonNullable<NonNullable<Message['turn']>['routed']>) => [
      user('u', { turn: { endedAt: iso(14, 32, 37), routed } }),
      reply('a', '好', { model: 'Fake Model' }),
    ]
    const same = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail(
          routed({
            requests: 3,
            chosen: 'gpt-x',
            models: [
              {
                model: 'gpt-x',
                used: 'gpt-x-2026-01-01',
                requests: 2,
                measured: 2,
                usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 800 },
              },
              { model: 'gpt-mini', requests: 1, failed: 1 },
            ],
          }),
        ),
        approvals: [],
        harnessName: 'Codex',
      }),
    )
    // A dated version of the chosen model is the same model: the author line keeps the Harness's own name for it.
    expect(same).toContain('<span class="assistant-meta-model">Fake Model</span>')
    expect(same).not.toContain('选的是')
    const footer = same.slice(same.indexOf('class="turn-footer'))
    expect(footer).toContain('输入 1.2k')
    expect(footer).toContain('输出 300')
    expect(footer).not.toContain('输入 1,200 tokens（缓存读取 800）')
    expect(footer).not.toContain('由模型服务在回复里报告，Latch 转发时读取')
    // Requests by model remain reachable on demand without repeating token totals on hover.
    expect(footer).toContain('aria-label="请求记录"')
    expect(footer).toContain('这一轮经 Latch 网关 3 次请求')
    expect(footer).not.toMatch(/class="turn-fact"[^>]*>经 Latch/u)
    expect(footer).toContain('gpt-x：2 次 · 输入 1.2k tokens · 输出 300 tokens')
    expect(footer).toContain('gpt-mini：1 次，1 次没有完成')

    const other = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail(
          routed({
            requests: 2,
            chosen: 'gpt-x',
            models: [{ model: 'gpt-x', used: 'gpt-y', requests: 2, measured: 1, usage: { inputTokens: 10, outputTokens: 5 } }],
          }),
        ),
        approvals: [],
        harnessName: 'Codex',
      }),
    )
    expect(other).toContain('<span class="assistant-meta-model">gpt-y</span>')
    expect(other).toContain('选的是 gpt-x')
    expect(other).toContain('选的是 gpt-x，模型服务说这一轮用的是 gpt-y')
    // A turn that never asked for the chosen model, from a service that named none: only what the Harness asked for.
    const asked = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail(routed({ requests: 1, chosen: 'gpt-x', models: [{ model: 'gpt-mini', requests: 1 }] })),
        approvals: [],
        harnessName: 'Codex',
      }),
    )
    expect(asked).toContain('<span class="assistant-meta-model">gpt-mini</span>')
    expect(asked).toContain('选的是 gpt-x，这一轮 Harness 请求的是 gpt-mini，模型服务没有说用的是哪个')
    expect(asked).not.toContain('模型服务说这一轮用的是')
    expect(other).toContain('另有 1 次回复没有报告用量，没有计入')
    expect(other).toContain('gpt-x：2 次，服务说用的是 gpt-y')
    // A request still under way when the turn ended is not a reply that reported no tokens.
    const open = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail(
          routed({
            requests: 2,
            chosen: 'gpt-x',
            models: [{ model: 'gpt-x', requests: 2, measured: 1, open: 1, usage: { inputTokens: 10, outputTokens: 5 } }],
          }),
        ),
        approvals: [],
        harnessName: 'Codex',
      }),
    )
    expect(open).toContain('另有 1 次请求在这一轮结束时还在进行，没有计入')
    expect(open).not.toContain('没有报告用量')
    expect(open).toContain('gpt-x：2 次，1 次在这一轮结束时还在进行')
    // With no tokens to show, the requests are a fact of their own.
    const failed = renderToStaticMarkup(
      createElement(Transcript, {
        detail: detail(routed({ requests: 1, chosen: 'gpt-x', models: [{ model: 'gpt-x', requests: 1, failed: 1 }] })),
        approvals: [],
        harnessName: 'Codex',
      }),
    )
    expect(failed).toMatch(/class="turn-fact"[^>]*>经 Latch 网关 1 次请求/u)
    expect(failed).toContain('gpt-x：1 次，1 次没有完成')
    expect(failed).not.toContain('输入')
    // A turn with no record from Latch shows none of it.
    expect(settledTranscript([user('u'), reply('a', '好', { model: 'Fake Model' })], 'idle')).not.toContain('经 Latch')
  })

  it("stands a thinking mark where a running turn's text will be until it arrives", () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-11T10:01:12Z'), toFake: ['Date'] })
    const live = {
      runId: 'r',
      since: '2026-11-11T10:01:00Z',
      runStartedAt: '2026-11-11T10:00:00Z',
      lastEventAt: '2026-11-11T10:01:10Z',
    }
    const turn = (status: TaskStatus, liveText: string, speaker = false, activity: RunLive['activity'] = 'model', tracking = false) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          detail: {
            ...detail([user('u')], { liveText, liveMessageId: 'live' }, status),
            ...(tracking ? { activity: { phase: 'tracking' as const } } : {}),
            summary: {
              harnessId: 'standard',
              id: 's',
              title: 't',
              status,
              updatedAt: '',
              model: 'fixture-large',
              providerId: 'fixture',
              live: { ...live, activity },
            },
          },
          approvals: [],
          harnessName: 'Latch',
          active: status === 'running',
          ...(speaker ? { speaker: { name: '晨报', avatar: 'unknown' as const } } : {}),
        }),
      )
    const waiting = turn('running', '')
    expect(waiting).toMatch(/class="thinking-line"[^>]*>.*思考中.*1:12/su)
    expect(waiting).not.toContain('在等模型')
    // 我的 Agent says what it is doing as a person does, by the run's activity, never 思考中.
    const line = (html: string) => /<div class="thinking-line"[^>]*>(.*?)<\/div>/su.exec(html)?.[1]?.replace(/<[^>]+>/gu, ' ')
    expect(line(turn('running', '', false, 'starting', true))).toMatch(/^\s*正在记录项目文件…\s+1:12\s*$/u)
    expect(line(turn('running', '', false, 'model', true))).toMatch(/^\s*正在记录项目文件…\s+1:12\s*$/u)
    expect(line(turn('running', '', true, 'model', true))).toMatch(/^\s*在准备\s+1:12\s*$/u)
    expect(line(turn('running', '', false, 'starting'))).toMatch(/^\s*正在启动 Latch…\s+1:12\s*$/u)
    const person = turn('running', '', true)
    expect(person).not.toContain('思考')
    expect(line(person)).toMatch(/^\s*在想\s+1:12\s*$/u)
    expect(line(turn('running', '', true, 'starting'))).toMatch(/^\s*在准备\s+1:12\s*$/u)
    expect(line(turn('running', '', true, 'command'))).toMatch(/^\s*在跑命令\s+1:12\s*$/u)
    // An active turn with a placed receipt marks data-has-insert so its thinking line reserves flow height above the receipt.
    const withReceipt = renderToStaticMarkup(
      createElement(Transcript, {
        detail: {
          ...detail([user('u1')], { liveText: '', liveMessageId: 'live' }, 'running'),
          summary: {
            harnessId: 'standard',
            id: 's',
            title: 't',
            status: 'running',
            updatedAt: '',
            live: { ...live, activity: 'starting' },
          },
        },
        approvals: [],
        harnessName: 'Latch',
        active: true,
        speaker: { name: 'Eval 专家', avatar: 'unknown' },
        placed: turns => new Map(turns.map(item => [item.key, createElement('div', { className: 'memory-proposals' }, '已记住')])),
      }),
    )
    expect(withReceipt).toMatch(
      /class="turn"[^>]*data-has-insert=""[^>]*>.*class="thinking-line"[^>]*>.*在准备.*class="memory-proposals"/su,
    )
    // Once the reply writes, its text speaks for itself; a turn at rest says nothing either and mounts no empty TurnCards div.
    expect(turn('running', '正在写')).not.toContain('thinking-line')
    const settledEmpty = turn('idle', '')
    expect(settledEmpty).not.toContain('thinking-line')
    expect(settledEmpty).not.toContain('<div></div>')
  })

  it("says where the Harness's service holds the turn in its queue, its own words only on hover", () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-11T10:01:12Z'), toFake: ['Date'] })
    const render = (harnessQueue: RunLive['harnessQueue'], speaker = false) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          detail: {
            ...detail([user('u')], { liveText: '', liveMessageId: 'live' }, 'running'),
            summary: {
              harnessId: 'example',
              id: 's',
              title: 't',
              status: 'running',
              updatedAt: '',
              live: {
                runId: 'r',
                activity: 'model',
                since: '2026-11-11T10:01:00Z',
                runStartedAt: '2026-11-11T10:00:00Z',
                lastEventAt: '2026-11-11T10:01:10Z',
                ...(harnessQueue ? { harnessQueue } : {}),
              },
            },
          },
          approvals: [],
          harnessName: 'Example',
          active: true,
          ...(speaker ? { speaker: { name: '晨报', avatar: 'unknown' as const } } : {}),
        }),
      )
    const line = (html: string) => /<div class="thinking-line"[^>]*>(.*?)<\/div>/su.exec(html)?.[1]
    const placed = line(render({ position: 309, message: 'Too many current requests. Your queue position is 309.' }))
    expect(placed).toContain('title="Too many current requests. Your queue position is 309."')
    expect(placed?.replace(/<[^>]+>/gu, ' ')).toMatch(/^\s*排队中 · 第 309 位\s+1:12\s*$/u)
    expect(placed).not.toContain('思考中')
    const unplaced = line(render({}))
    expect(unplaced).not.toContain('title=')
    expect(unplaced?.replace(/<[^>]+>/gu, ' ')).toMatch(/^\s*排队中\s+1:12\s*$/u)
    // 我的 Agent says it too, rather than 在想.
    expect(line(render({ position: 0 }, true))?.replace(/<[^>]+>/gu, ' ')).toMatch(/^\s*排队中 · 第 0 位\s+1:12\s*$/u)
    expect(line(render(undefined))).toContain('思考中')
  })

  it('gives parallel work segments one turn clock and returns the status to the reply while queued or waiting', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-11T10:01:12Z'), toFake: ['Date'] })
    const started = '2026-11-11T10:00:00Z'
    const live: RunLive = { runId: 'r', activity: 'tool', runStartedAt: started, since: started, lastEventAt: started }
    const render = (state: 'running' | 'completed', queued = false, frozen = false) => {
      const snapshot = detail([user('u'), tool('a', { state }), reply('progress', '我再检查另一处。'), tool('b', { state })], {}, 'running')
      snapshot.summary.live = queued ? { ...live, harnessQueue: { position: 2 } } : live
      return renderToStaticMarkup(
        createElement(Transcript, {
          detail: snapshot,
          approvals: [],
          active: true,
          harnessName: 'Latch',
          ...(frozen ? { frozenAt: Date.now() } : {}),
        }),
      )
    }
    const active = render('running')
    expect(active.match(/本轮 1:12/gu)).toHaveLength(1)
    expect(active.indexOf('本轮 1:12')).toBeGreaterThan(active.indexOf('我再检查另一处。'))
    expect(active).not.toContain('thinking-line')
    expect(render('running', false, true)).not.toMatch(/thinking-clock|thinking-line/u)
    expect(render('running', true)).toMatch(/class="thinking-line".*排队中 · 第 2 位.*>1:12</su)
    // Between two steps the turn's last section keeps the clock: it does not leave for a line below and come back.
    const between = render('completed')
    expect(between.match(/本轮 1:12/gu)).toHaveLength(1)
    expect(between.indexOf('本轮 1:12')).toBeGreaterThan(between.indexOf('我再检查另一处。'))
    expect(between).not.toContain('thinking-line')
  })

  it('keeps a resumed run off the previous reply until its own prompt is recorded', () => {
    const live: RunLive = { runId: 'next', activity: 'starting', since: at(100), lastEventAt: at(100) }
    const render = (messages: Message[], stream: Partial<TaskDetail> = {}) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          detail: detail(messages, { summary: { ...detail([]).summary, status: 'running', runId: 'next', live }, ...stream }),
          approvals: [],
          harnessName: 'Antigravity',
          active: true,
        }),
      )
    const previous = [user('first', { turnId: 'prior' }), reply('a1', '上一轮的回复', { completedAt: at(90) })]
    const preparing = render(previous)
    expect(preparing).not.toContain('thinking-line')
    expect(preparing).toContain('<time dateTime=')
    // A run can also have ended without an answer. Older saved turns may only carry their settlement time.
    expect(render([user('first', { turnId: 'prior' })])).not.toContain('thinking-line')
    expect(render([user('first', { turn: { endedAt: at(90) } })])).not.toContain('thinking-line')
    const current = [...previous, user('second', { turnId: 'next' })]
    const waiting = render(current)
    expect(waiting).toMatch(/data-turn="second".*class="thinking-line"/su)
    // A real reasoning row or a committed reply already occupies the place where the answer starts.
    expect(render(current, { liveMessageId: 'a2', liveReasoning: '正在考虑' })).not.toContain('thinking-line')
    const answered = [...current, reply('a2', '这一轮的回复')]
    expect(render(answered)).not.toContain('thinking-line')
    for (const state of ['running', 'completed'] as const) {
      const afterTool = [...answered, tool('tool:read', { state })]
      // Running or between two steps, the section the turn ends with carries the indicator.
      expect(render(afterTool)).not.toContain('thinking-line')
      expect(render(afterTool)).toMatch(/steps-row.*ui-spinner/su)
      expect(render(afterTool, { liveMessageId: 'a3', liveText: '接下来' })).not.toContain('thinking-line')
    }
  })

  it('names the model of a running turn from the run before its first step records one', () => {
    expect(streamingTranscript('running')).toContain('<span class="assistant-meta-model">fixture-large</span>')
    // A settled turn names only the model its steps recorded: here, just the engine.
    expect(streamingTranscript('idle')).not.toContain('fixture-large')
  })

  it('keeps the submitted model on the first reply while the Harness applies it', () => {
    const render = (messages: Message[], model?: string) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          detail: detail(messages, { summary: { ...detail([]).summary, status: 'running', ...(model ? { model } : {}) } }),
          approvals: [],
          harnessName: 'Fixture',
          active: true,
          startingModel: 'Chosen model',
        }),
      )
    expect(render([user('u')])).toContain('<span class="assistant-meta-model">Chosen model</span>')
    expect(render([user('u')], 'Harness default')).toContain('<span class="assistant-meta-model">Chosen model</span>')
    expect(render([user('u'), reply('a', '好', { model: 'Recorded model' })])).toContain(
      '<span class="assistant-meta-model">Recorded model</span>',
    )
  })
})

describe('stable turns', () => {
  const parse = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const turns: Turn[] = [
    {
      key: 'a',
      user: { id: 'a', role: 'user', text: '一' },
      replies: [{ id: 'b', role: 'assistant', text: '二', usage: { inputTokens: 1, outputTokens: 2 } }],
    },
    { key: 'c', user: { id: 'c', role: 'user', text: '三' }, replies: [] },
  ]

  it('keeps a turn parsed again as the same object, and takes one that changed in any field', () => {
    const again = stableTurns(turns, parse(turns))
    expect(again[0]).toBe(turns[0])
    expect(again[1]).toBe(turns[1])
    const changed = parse(turns)
    changed[0]!.replies[0]!.usage!.outputTokens = 3
    expect(stableTurns(turns, changed)[0]).toBe(changed[0])
    const added = parse(turns)
    added[1]!.user!.turn = { endedAt: '2026-10-31T00:00:00.000Z' }
    const next = stableTurns(turns, added)
    expect(next[0]).toBe(turns[0])
    expect(next[1]).toBe(added[1])
  })

  it('tells data apart by shape as well as by value', () => {
    expect(sameData({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true)
    expect(sameData([], {})).toBe(false)
    expect(sameData({ a: undefined }, { b: undefined })).toBe(false)
    expect(sameData({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(sameData(null, {})).toBe(false)
  })

  it('reprojects same-ID history rewrites and future message fields, preserving only equal turns', () => {
    const messages = [user('u1'), reply('a1', 'before'), user('u2')]
    const first = projectTurns(messages)
    const rewritten = projectTurns([messages[0]!, reply('a1', 'after'), messages[2]!], first.turns)
    expect(rewritten.turns[0]).not.toBe(first.turns[0])
    expect(rewritten.turns[0]!.replies[0]!.text).toBe('after')
    expect(rewritten.turns[1]).toBe(first.turns[1])
    const futureMessage = { ...messages[1]!, future: { revision: 2 } }
    const future = projectTurns([messages[0]!, futureMessage, messages[2]!], first.turns)
    expect(future.turns[0]).not.toBe(first.turns[0])
    expect(future.turns[0]!.replies[0]).toHaveProperty('future.revision', 2)
    const inserted = projectTurns([reply('lead', 'earlier'), ...messages], first.turns)
    expect(inserted.turns.map(turn => turn.key)).toEqual(['lead:lead', 'u1', 'u2'])
    expect(inserted.turns[1]).toBe(first.turns[0])
  })

  it('adds only the live tail, preserves steering and never duplicates a committed live ID', () => {
    const messages = [user('u1'), reply('a1', 'past'), user('u2'), user('steer', { steered: true })]
    const projection = projectTurns(messages)
    const tail = liveTurn(projection, detail(messages, { liveMessageId: 'a2', liveText: 'new', liveReasoning: 'thinking' }, 'running'))!
    expect(projection.history.map(turn => turn.key)).toEqual(['u1'])
    expect(tail.replies.map(message => message.id)).toEqual(['steer', 'a2'])
    expect(tail.replies[1]).toMatchObject({ text: 'new', reasoning: 'thinking' })
    expect(projection.turns[1]!.replies).toHaveLength(1)
    expect(liveTurn(projection, detail(messages, { liveMessageId: 'a1', liveText: 'duplicate' }))).toBe(projection.turns[1])
    const empty = projectTurns([])
    expect(liveTurn(empty, detail([], { liveMessageId: 'only', liveText: 'lead' }))).toMatchObject({
      key: 'lead:only',
      replies: [{ id: 'only', text: 'lead' }],
    })
    expect(liveTurn(empty, detail([]))).toBeUndefined()
  })

  it('clears running facts on same-ID settlement and distinguishes an old running row from the current turn', () => {
    const command = tool('tool:old', { state: 'running', tool: { kind: 'execute', input: '{"command":"old-command"}' } })
    const messages = [user('u1'), command, user('u2')]
    const projection = projectTurns(messages)
    expect(projection.messageFacts).toEqual({ running: command, trailing: undefined })
    const current = detail(messages, { liveText: 'answer' }, 'running')
    const opts = { cancelling: false, approvals: 0, hostNow: T0, harness: 'Test', messageFacts: projection.messageFacts }
    expect(livePhase(current, opts)).toEqual({ kind: 'reply' })
    expect(runStatus(current, opts).text).toContain('old-command')
    const settled = projectTurns([messages[0]!, { ...command, state: 'completed' }, messages[2]!], projection.turns)
    expect(settled.messageFacts).toEqual({ running: undefined, trailing: undefined })
    expect(projectTurns([], projection.turns).messageFacts).toEqual({ running: undefined, trailing: undefined })
    const nextMessages = [user('u2'), { ...command, tool: { kind: 'execute' as const, input: '{"command":"new-command"}' } }]
    const regenerated = projectTurns(nextMessages, settled.turns)
    expect(regenerated.messageFacts.trailing).toBe(regenerated.messageFacts.running)
    expect(livePhase(detail(nextMessages), { ...opts, messageFacts: regenerated.messageFacts })).toEqual({
      kind: 'tool',
      text: '运行 new-command',
    })
  })

  it('keeps time, silence, cancellation and new reasoning live while message facts remain stable', () => {
    const messages = [user('u')]
    const messageFacts = projectTurns(messages).messageFacts
    const current = detail(messages, { runStartedAt: at(0) }, 'running')
    const opts = { cancelling: false, approvals: 0, hostNow: T0 + 1_000, harness: 'Test', messageFacts }
    expect(runStatus(current, opts).clock).toBe('0:01')
    expect(runStatus(current, { ...opts, hostNow: T0 + 9_000 }).clock).toBe('0:09')
    expect(livePhase({ ...current, liveReasoning: 'new thought' }, opts)).toEqual({ kind: 'thinking' })
    expect(livePhase({ ...current, liveText: 'answer' }, opts)).toEqual({ kind: 'reply' })
    expect(livePhase(current, { ...opts, approvals: 1 })).toEqual({ kind: 'approval' })
    expect(livePhase(current, { ...opts, cancelling: true })).toEqual({ kind: 'cancelling' })
    const silent = {
      ...current,
      summary: {
        ...current.summary,
        live: { runId: 'new-run', activity: 'model' as const, since: at(0), lastEventAt: at(0), silent: true as const },
      },
    }
    expect(runStatus(silent, { ...opts, hostNow: T0 + 121_000 })).toMatchObject({ tone: 'plain', text: '等模型回应 · 2 分钟没有新内容' })
  })
})

describe('lines between turns', () => {
  it('says where the model or thinking changed, only between values the Host recorded on both sides', () => {
    const turns = turnsOf([
      user('1'),
      reply('a1', 'x', { model: 'small', thinking: 'low' }),
      user('2'),
      reply('a2', 'x', { model: 'small', thinking: 'high' }),
      user('3'),
      user('4'),
      reply('a4', 'x', { model: 'large', thinking: 'high' }),
      user('5'),
      reply('a5', 'x', { model: 'small', thinking: 'Max' }),
      user('6'),
      reply('a6', 'x', { model: 'small' }),
      user('7'),
      reply('a7', 'x', { model: 'other' }),
      user('8'),
      reply('a8', 'x', { model: 'other', thinking: 'low' }),
    ])
    expect([...settingSwitches(turns)]).toEqual([
      ['2', '思考 低 → 高'],
      ['4', '模型 small → large'],
      ['5', 'large · 高 → small · Max'],
      ['7', '模型 small → other'],
    ])
  })

  it('draws a line above the turn that began a new context', () => {
    const html = settledTranscript(
      [user('1'), reply('a1', 'one'), user('2', { freshContext: true }), reply('a2', 'two', { model: 'm' })],
      'idle',
    )
    expect(html.match(/timeline-divider/g)).toHaveLength(1)
    expect(html).toContain('清空了上下文')
    expect(html.indexOf('清空了上下文')).toBeGreaterThan(html.indexOf('one'))
  })
})

describe('one failure, one place', () => {
  const failure: Message = {
    id: 'note',
    role: 'system',
    state: 'failed',
    text: 'Claude Agent 返回错误：API Error: 400 这个模型服务没有声明所请求的思考档位',
  }
  const user: Message = { id: 'u', role: 'user', text: '测试' }
  const echo: Message = { id: 'msg:1', role: 'assistant', text: 'API Error: 400 这个模型服务没有声明所请求的思考档位' }

  it('keeps only the failure row when the whole reply repeats it', () => {
    expect(withoutEchoedFailures([user, echo, failure]).map(message => message.id)).toEqual(['u', 'note'])
    expect(projectTurns([user, echo, failure]).turns[0]!.replies.map(message => message.id)).toEqual(['note'])
  })

  it('keeps a reply that says more, thinks, or comes with a tool call', () => {
    const more: Message = { ...echo, text: `我先看看。\n\n${echo.text}` }
    expect(withoutEchoedFailures([user, more, failure])).toHaveLength(3)
    expect(withoutEchoedFailures([user, { ...echo, reasoning: '想一想' }, failure])).toHaveLength(3)
    const tool: Message = { id: 't', role: 'tool', text: '', tool: { name: 'Bash', status: 'failed' } as Message['tool'] }
    expect(withoutEchoedFailures([user, tool, echo, failure])).toHaveLength(4)
    expect(withoutEchoedFailures([user, echo, { ...failure, text: 'Claude Agent 返回错误：别的原因' }])).toHaveLength(3)
  })
})

describe('a turn whose thinking level Latch changed', () => {
  it('says so among its requests', () => {
    const turn = turnsOf([
      {
        id: 'u',
        role: 'user',
        text: 'hi',
        turn: { routed: { requests: 1, models: [{ model: 'm', requests: 1 }], dropped: ['thinking-level'] } },
      },
      { id: 'a', role: 'assistant', text: 'ok' },
    ])[0]!
    expect(turnRoute(turn)?.thinkingAdjusted).toBe(true)
  })
})
