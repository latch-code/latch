import { describe, expect, it } from 'vitest'
import { currentTurnPlan, type QuestionAnswer } from '@latch-code/protocol'
import type { HarnessHostOptions } from '@latch-code/sdk'
import { readFallbackQuestion } from '../src/profiles/cursor.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

type Ask = Parameters<NonNullable<HarnessHostOptions['askUser']>>[0]

const SKIP = { optionId: '__ask_question_skip__', name: 'Skip', kind: 'allow_once' }
const OPTIONS = [{ optionId: 'red', name: 'Red', kind: 'allow_once' }, { optionId: 'blue', name: 'Blue', kind: 'allow_once' }, SKIP]
const CALL = {
  toolCallId: 'question-1',
  title: 'A few questions',
  kind: 'other',
  status: 'pending',
  content: [{ type: 'content', content: { type: 'text', text: 'Which colour?' } }],
}

/** Cursor's fake asks for permission this way; `answer` is what the person makes of the question, if one is put to them. */
async function asked(options: unknown[], answer: { answers?: QuestionAnswer[]; declined?: true } = {}) {
  const asks: Ask[] = []
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'agent,plan,ask' }, {}, { presetId: 'cursor' })
  const bridge = await fixture.open({
    askUser: async ask => {
      asks.push(ask)
      return {
        text: JSON.stringify({
          kind: 'latch.question-result',
          requestId: 'r',
          ...(answer.declined ? { declined: true } : {}),
          answers: (answer.answers ?? []).map(item => ({ ...item, label: '', choices: [] })),
        }),
      }
    },
  })
  const request = { method: 'session/request_permission', params: { sessionId: '$SESSION', toolCall: CALL, options } }
  return { asks, bridge, id: await fixture.start(bridge, `steps ${JSON.stringify([{ request }])}`) }
}
const reply = async (run: Awaited<ReturnType<typeof asked>>) => JSON.parse(assistantText(await settled(run.bridge, run.id))) as unknown

describe('a question Cursor asks as a permission', () => {
  it('is put to the person as a question, without the answer that skips it', async () => {
    const run = await asked(OPTIONS, { answers: [{ questionId: 'q0', optionIds: ['o1'] }] })
    expect(await reply(run)).toEqual({ outcome: { outcome: 'selected', optionId: 'blue' } })
    expect(run.asks[0]).toMatchObject({
      prompt: 'Which colour?',
      questions: [{ label: 'Which colour?', multiple: false, input: 'options', options: [{ label: 'Red' }, { label: 'Blue' }] }],
    })
    expect(run.asks[0]!.questions[0]!.options).toHaveLength(2)
  })

  it('is skipped when the person will not answer', async () => {
    expect(await reply(await asked(OPTIONS, { declined: true }))).toEqual({ outcome: { outcome: 'selected', optionId: SKIP.optionId } })
  })

  it('stays a permission without the answer that skips', async () => {
    const run = await asked(OPTIONS.slice(0, 2))
    const waiting = await until(run.bridge, run.id, detail => detail.approvals.length === 1)
    expect(run.asks).toEqual([])
    await run.bridge.decide(waiting.approvals[0]!.id, 'reject')
    await settled(run.bridge, run.id)
  })

  it('answers with an option only for a choice it offered', () => {
    const ask = readFallbackQuestion(CALL, OPTIONS)!
    const cancelled = { outcome: { outcome: 'cancelled' } }
    const answer = (optionIds: string[]) =>
      ask.reply({ kind: 'latch.question-result', requestId: 'r', answers: [{ questionId: 'q0', label: '', choices: [], optionIds }] })
    expect(ask.reply(undefined)).toEqual(cancelled)
    expect(answer([])).toEqual(cancelled)
    expect(answer(['o2'])).toEqual(cancelled)
    expect(answer(['o0'])).toEqual({ outcome: { outcome: 'selected', optionId: 'red' } })
  })

  it('is not read from anything else, and one too long for a card is not shown cut', () => {
    const [red, blue] = OPTIONS
    for (const options of [
      [{ ...red, kind: 'reject_once' }, blue, SKIP],
      [red, { ...blue, name: 'Red' }, SKIP],
      [red, { ...blue, optionId: 'red' }, SKIP],
      [SKIP],
    ])
      expect(readFallbackQuestion(CALL, options)).toBeUndefined()
    expect(readFallbackQuestion({ ...CALL, title: '', content: [] }, OPTIONS)).toBeUndefined()
    const text = 'x'.repeat(1001)
    expect(readFallbackQuestion({ ...CALL, content: [{ type: 'content', content: { type: 'text', text } }] }, OPTIONS)).toMatchObject({
      unshown: 'long',
    })
  })
})

describe('Cursor’s commands', () => {
  it('are told apart from the project’s and the person’s skills', async () => {
    const commands = [
      { name: 'ship', description: 'Ship it (project skill)' },
      { name: 'mine', description: 'My way (user skill)' },
      { name: 'canvas', description: 'Draw (builtin skill)' },
      { name: 'compact', description: 'Ends in (project skill) not here' },
    ]
    const fixture = await fakeAgent(
      {
        FAKE_ACP_CONFIG: 'options',
        FAKE_ACP_MODES: 'agent,plan,ask',
        FAKE_ACP_COMMANDS: JSON.stringify(commands),
        FAKE_ACP_SETUP_COMMANDS: '1',
      },
      {},
      { presetId: 'cursor' },
    )
    const bridge = await fixture.open()
    const detail = await settled(bridge, await fixture.start(bridge, '/ship now'))
    expect(Object.fromEntries(detail.commands!.map(({ name, scope }) => [name, scope]))).toEqual({
      ship: 'project',
      mine: 'user',
      canvas: undefined,
      compact: undefined,
    })
    const sent = (await fixture.log()).find(entry => entry.event === 'recv' && entry.method === 'session/prompt')!
    expect((sent.params as { prompt: unknown[] }).prompt).toEqual([{ type: 'text', text: '/ship now' }])
  })
})

describe('a folder Cursor does not trust', () => {
  /** Cursor's program ending at its start with these words. */
  const start = async (words: string) => {
    const program = `process.stderr.write(${JSON.stringify(words)}); process.exitCode = 1`
    const fixture = await fakeAgent({}, {}, { presetId: 'cursor', args: ['-e', program] })
    const bridge = await fixture.open()
    return settled(bridge, await fixture.start(bridge, 'hello'))
  }

  it('fails the start with what the person can do, without what the program wrote', async () => {
    const detail = await start('⚠ Workspace Trust Required\n\n  Do you trust the contents of this directory?\n\n    /private/place\n')
    expect(detail.summary.status).toBe('failed')
    expect(systemText(detail)).toBe(
      'Fake 启动失败：Cursor 还没有信任这个文件夹。在终端进入该文件夹，运行一次 cursor-agent 并选择信任，然后重试。',
    )
  })

  it('leaves another failed start as it is', async () => {
    expect(systemText(await start('out of memory'))).toBe('Fake 启动失败：进程退出（退出码 1）。错误输出已记入日志。')
  })
})

describe('a mode Cursor’s model switches to by itself', () => {
  const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
  const switches = (targetModeId: string, status = 'in_progress') => ({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'switch',
      title: `Switch Mode: ${targetModeId}`,
      kind: 'switch_mode',
      status,
      rawInput: { targetModeId, explanation: 'Next step' },
    },
  })
  async function session(picked?: string) {
    const events: string[] = []
    const env = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'load', FAKE_ACP_MODES: 'agent,plan,ask' }
    const fixture = await fakeAgent(env, {}, { presetId: 'cursor' })
    const bridge = await fixture.open({ securityEvent: event => void events.push(event.type) })
    const id = await fixture.start(bridge, 'echo one')
    await settled(bridge, id)
    if (picked) await bridge.setConfig!(id, 'mode', picked)
    const turn = async (...list: unknown[]) => {
      await fixture.prompt(bridge, id, steps(...list))
      return settled(bridge, id)
    }
    const set = async () =>
      (await fixture.log())
        .filter(entry => entry.event === 'recv' && entry.method === 'session/set_config_option')
        .map(entry => (entry.params as { value: string }).value)
    return { events, turn, set }
  }

  it.each([
    ['plan', 'agent'],
    ['ask', 'agent'],
    ['plan', 'debug'],
  ])('ends the turn when it leaves %s for %s, and the next one is in the chosen mode again', async (picked, target) => {
    const { events, turn, set } = await session(picked)
    const before = await set()
    const done = await turn(switches(target), { wait: 300 }, { say: 'editing' })
    expect(done.summary.runOutcome).toBe('cancelled')
    expect(done.summary.permissionDrift).toBeUndefined()
    expect(systemText(done)).toContain(`的模型自己把模式从 ${picked} 换到了更宽的 agent，已取消本轮`)
    expect(assistantText(done)).not.toContain('editing')
    expect(events).toEqual(['permission-drift'])
    expect((await turn({ say: 'more' })).summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
    expect(await set()).toEqual([...before, picked])
  })

  it.each([
    [undefined, 'plan', 'in_progress'],
    [undefined, 'agent', 'in_progress'],
    ['plan', 'search', 'in_progress'],
    ['plan', 'agent', 'failed'],
  ])('leaves a turn in %s that goes to %s (%s) alone', async (picked, target, status) => {
    const { events, turn } = await session(picked)
    const done = await turn(switches(target, status), { say: 'on' })
    expect(done.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
    expect(systemText(done)).toBe('')
    expect(events).toEqual([])
  })
})

describe('Cursor’s todo list as a request', () => {
  it('is answered, and says nothing of a method Latch does not have', async () => {
    const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'agent,plan,ask' }, {}, { presetId: 'cursor' })
    const bridge = await fixture.open()
    const ask = (method: string) => ({
      request: { method, params: { toolCallId: 't', todos: [{ id: '1', content: 'Read', status: 'pending' }] } },
    })
    const id = await fixture.start(bridge, `steps ${JSON.stringify([ask('cursor/update_todos')])}`)
    const detail = await settled(bridge, id)
    expect(assistantText(detail)).toBe('{}')
    expect(systemText(detail)).toBe('')
    expect(currentTurnPlan(detail.messages, detail.plan)).toMatchObject([{ content: 'Read', status: 'pending' }])
    // Another method of Cursor's own is still refused, and the session says so.
    const other = await settled(bridge, await fixture.start(bridge, `steps ${JSON.stringify([ask('cursor/other')])}`))
    expect(assistantText(other)).toContain('-32601')
    expect(systemText(other)).toContain('cursor/other')
  })
})
