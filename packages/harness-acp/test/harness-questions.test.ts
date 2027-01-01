import { describe, expect, it } from 'vitest'
import type { QuestionAnswer } from '@latch-code/protocol'
import type { HarnessHostOptions } from '@latch-code/sdk'
import { toolQuestionAsk } from '../src/questions.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

type Ask = Parameters<NonNullable<HarnessHostOptions['askUser']>>[0]
type Step = Record<string, unknown>

const MODES: Record<string, Record<string, string>> = {
  qwen: { FAKE_ACP_MODES: 'plan,default,auto-edit,yolo,auto', FAKE_ACP_INITIAL_MODE: 'default' },
}

/** The preset's fake runs `steps`; every question it asks is answered by `answer`, or never when that says nothing. */
async function asking(presetId: string, steps: Step[], answer: (ask: Ask) => { answers?: QuestionAnswer[]; declined?: true } | undefined) {
  const asks: Ask[] = []
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', ...MODES[presetId] }, {}, { presetId })
  const bridge = await fixture.open({
    askUser: async ask => {
      asks.push(ask)
      const given = answer(ask)
      if (!given)
        return new Promise((_resolve, reject) =>
          ask.signal!.addEventListener('abort', () => reject(new Error('withdrawn')), { once: true }),
        )
      return {
        text: JSON.stringify({
          kind: 'latch.question-result',
          requestId: 'r',
          ...(given.declined ? { declined: true } : {}),
          answers: (given.answers ?? []).map(item => ({ ...item, label: '', choices: [] })),
        }),
      }
    },
  })
  const sessionId = await fixture.start(bridge, `steps ${JSON.stringify(steps)}`)
  return { fixture, bridge, sessionId, asks }
}
const replied = async (run: Awaited<ReturnType<typeof asking>>) => {
  const detail = await settled(run.bridge, run.sessionId)
  return { detail, reply: JSON.parse(assistantText(detail)) as unknown }
}

const COLOURS = [
  { label: 'Red', description: 'Warm' },
  { label: 'Blue', description: 'Cold' },
]

describe('a question tool that names its options by their words', () => {
  const reply = { answered: (answers: unknown) => answers, unanswered: (declined: boolean) => ({ declined }) }

  it('reads what can be asked and answered, and nothing else', () => {
    const one = toolQuestionAsk([{ question: 'Which?', options: COLOURS }], reply, 'call')!
    expect(one).toMatchObject({
      toolCallId: 'call',
      prompt: 'Which?',
      questions: [{ id: 'q0', label: 'Which?', multiple: false, options: [{ id: 'o0', label: 'Red', description: 'Warm' }, { id: 'o1' }] }],
    })
    expect(one.unshown).toBeUndefined()
    // Several questions share no title: the card says who asks.
    expect(toolQuestionAsk([{ question: 'A?' }, { question: 'B?', multiSelect: true, options: COLOURS }], reply)).toMatchObject({
      prompt: '',
      questions: [{ options: [] }, { multiple: true }],
    })
    for (const unreadable of [
      undefined,
      [],
      [{ options: COLOURS }],
      [{ question: ' ' }],
      // Answers go by the words, so two of the same cannot be told apart.
      [{ question: 'A?' }, { question: 'A?' }],
      [{ question: 'A?', options: [{ label: 'x' }, { label: 'x ' }] }],
      Array.from({ length: 11 }, (_, at) => ({ question: `q${at}` })),
    ])
      expect(toolQuestionAsk(unreadable, reply)).toBeUndefined()
  })

  it('says why a question it reads is not to be shown', () => {
    expect(toolQuestionAsk([{ question: 'q'.repeat(1001) }], reply)?.unshown).toBe('long')
    expect(toolQuestionAsk([{ question: 'Which?', options: [{ label: 'o'.repeat(501) }] }], reply)?.unshown).toBe('long')
    expect(toolQuestionAsk([{ question: 'Password?', isSecret: true }], reply)?.unshown).toBe('secret')
    expect(toolQuestionAsk([{ question: 'Which?', options: [{ label: 'Key', type: 'password' }] }], reply)?.unshown).toBe('secret')
  })

  it('answers with the words of the options picked, as the harness wrote them, and leaves out what was not answered', () => {
    const ask = toolQuestionAsk([{ question: ' A? ', options: [{ label: ' Red ' }] }, { question: 'B?' }, { question: 'C?' }], reply)!
    const result = (answers: QuestionAnswer[]) =>
      ask.reply({ kind: 'latch.question-result', requestId: 'r', answers: answers.map(item => ({ ...item, label: '', choices: [] })) })
    expect(
      result([
        { questionId: 'q0', optionIds: ['o0'] },
        { questionId: 'q2', optionIds: [], other: ' mine ' },
      ]),
    ).toEqual([
      { index: 0, question: ' A? ', picks: [' Red '] },
      { index: 2, question: 'C?', picks: [], own: 'mine' },
    ])
    expect(ask.reply(undefined)).toEqual({ declined: false })
    expect(ask.reply({ kind: 'latch.question-result', requestId: 'r', declined: true, answers: [] })).toEqual({ declined: true })
  })
})

describe('what Grok asks its client', () => {
  const question = (questions: unknown, method = '_x.ai/ask_user_question'): Step => ({
    request: { method, params: { sessionId: '$SESSION', toolCallId: 'call_q', mode: 'default', questions } },
  })

  it('shows its question on the question card and answers by the words of the options', async () => {
    const run = await asking(
      'grok',
      [
        question([
          { question: 'Which colour?', options: COLOURS, multiSelect: false },
          { question: 'Which sizes?', options: [{ label: 'S', description: '' }, { label: 'M' }, { label: 'L' }], multiSelect: true },
          { question: 'Anything else?', options: [{ label: 'No' }, { label: 'Yes' }] },
        ]),
      ],
      () => ({
        answers: [
          { questionId: 'q0', optionIds: ['o1'], other: 'but pale' },
          { questionId: 'q1', optionIds: ['o0', 'o2'] },
          { questionId: 'q2', optionIds: [], other: 'Ship it on Monday' },
        ],
      }),
    )
    const { detail, reply } = await replied(run)
    expect(run.asks[0]).toMatchObject({
      prompt: 'Fake 的提问',
      canDecline: true,
      questions: [{ label: 'Which colour?' }, { label: 'Which sizes?', multiple: true }, { label: 'Anything else?' }],
    })
    // Its own word for an answer that is no option, with the person's words as the notes.
    expect(reply).toEqual({
      outcome: 'accepted',
      answers: { 'Which colour?': ['Blue'], 'Which sizes?': ['S', 'L'], 'Anything else?': ['Other'] },
      annotations: { 'Which colour?': { notes: 'but pale' }, 'Anything else?': { notes: 'Ship it on Monday' } },
    })
    expect(detail.messages.find(message => message.toolName === 'ask_user')).toMatchObject({ state: 'completed' })
    expect(systemText(detail)).toBe('')
  })

  it('takes the request by its bare name and wrapped with it, and tells Grok when the person will not answer', async () => {
    const run = await asking(
      'grok',
      [
        {
          request: {
            method: 'x.ai/ask_user_question',
            params: {
              method: 'x.ai/ask_user_question',
              params: { sessionId: '$SESSION', toolCallId: 'call_q', mode: 'plan', questions: [{ question: 'Which?', options: COLOURS }] },
            },
          },
        },
      ],
      () => ({ declined: true }),
    )
    const { reply } = await replied(run)
    expect(run.asks[0]!.prompt).toBe('Which?')
    expect(reply).toEqual({ outcome: 'cancelled' })
  })

  it('does not show a question marked secret, nor quote it, and says one was too long', async () => {
    const run = await asking(
      'grok',
      [question([{ question: 'Your API key?', isSecret: true }]), question([{ question: 'q'.repeat(1001) }], 'x.ai/ask_user_question')],
      () => ({ declined: true }),
    )
    const detail = await settled(run.bridge, run.sessionId)
    expect(run.asks).toEqual([])
    expect(assistantText(detail)).toBe('{"outcome":"cancelled"}{"outcome":"cancelled"}')
    expect(systemText(detail)).toContain('提问标有敏感字段，Latch 不代收这类回答')
    expect(systemText(detail)).toContain('这个提问超出 Latch 能显示的长度')
    expect(systemText(detail)).not.toContain('API key')
  })

  const plan = (planContent: string | null, toolCallId = 'call_plan'): Step => ({
    request: { method: '_x.ai/exit_plan_mode', params: { sessionId: '$SESSION', toolCallId, planContent } },
  })

  it('puts its plan to the person as a plan and passes on their word', async () => {
    const run = await asking('grok', [plan('# Plan\n\n1. Read\n2. Write'), plan(null, 'call_plan_2')], () => undefined)
    const first = (await until(run.bridge, run.sessionId, detail => detail.approvals.length === 1)).approvals[0]!
    expect(first).toMatchObject({ plan: '# Plan\n\n1. Read\n2. Write', reason: '计划' })
    expect(first.options!.map(option => [option.id, option.kind])).toEqual([
      ['approved', 'allow_once'],
      ['cancelled', 'reject_once'],
    ])
    await run.bridge.decide(first.id, 'reject')
    // With no plan written it still asks whether planning is over.
    const second = (await until(run.bridge, run.sessionId, detail => detail.approvals.length === 1 && detail.approvals[0]!.id !== first.id))
      .approvals[0]!
    expect(second.plan).toBeUndefined()
    expect(second.reason).toBe('结束规划，开始执行')
    await run.bridge.decide(second.id, 'allow')
    expect(assistantText(await settled(run.bridge, run.sessionId))).toBe('{"outcome":"cancelled"}{"outcome":"approved"}')
  })

  it('never takes a stop for an answer to the plan', async () => {
    const run = await asking('grok', [plan('Go')], () => undefined)
    await until(run.bridge, run.sessionId, detail => detail.approvals.length === 1)
    await run.bridge.cancel(run.sessionId)
    const detail = await settled(run.bridge, run.sessionId)
    expect(detail.summary.status).toBe('cancelled')
    expect(
      (await run.fixture.log())
        .filter(entry => entry.event === 'recv' && entry.method === null)
        .map(entry => [entry.result, (entry.error as { code?: number })?.code]),
    ).toEqual([[undefined, -32800]])
  })

  it('asks an MCP server’s question in Grok’s name for it, and opens no link', async () => {
    const elicit = (fields: Step): Step => ({
      request: {
        method: '_x.ai/mcp/elicit',
        params: { sessionId: '$SESSION', toolCallId: 'mcp-elicit-1', serverName: 'files', message: 'Which folder?', ...fields },
      },
    })
    const run = await asking(
      'grok',
      [
        elicit({
          mode: 'form',
          requestedSchema: { type: 'object', properties: { folder: { type: 'string', enum: ['a', 'b'] } }, required: ['folder'] },
        }),
        elicit({ mode: 'url', url: 'https://example.invalid/connect?token=1', elicitationId: 'e1' }),
      ],
      () => ({ answers: [{ questionId: 'q0', optionIds: ['o1'] }] }),
    )
    const detail = await settled(run.bridge, run.sessionId)
    expect(run.asks).toHaveLength(1)
    expect(assistantText(detail)).toBe('{"outcome":"accept","content":{"folder":"b"}}{"outcome":"decline"}')
    expect(systemText(detail)).toContain('这个提问的形式 Latch 还不能显示')
    expect(JSON.stringify(detail.messages.filter(message => message.role !== 'user'))).not.toContain('example.invalid')
  })
})

describe('a question Qwen Code sends as a permission request', () => {
  const questions = [
    { question: 'Which colour?', header: 'Colour', multiSelect: false, options: COLOURS },
    { question: 'Which sizes?', header: 'Size', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }] },
  ]
  const permission = (toolCall: Step): Step => ({
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: '$SESSION',
        options: [
          { optionId: 'proceed_once', name: 'Submit', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
        ],
        toolCall: {
          toolCallId: 'call_q',
          status: 'pending',
          title: 'Ask user',
          kind: 'think',
          content: [],
          locations: [],
          rawInput: { questions },
          _meta: { toolName: 'ask_user_question', qwenInteractionKind: 'user_question', qwenQuestions: questions },
          ...toolCall,
        },
      },
    },
  })

  it('is answered as a question, by position and beside the outcome', async () => {
    const run = await asking('qwen', [permission({})], () => ({
      answers: [
        { questionId: 'q0', optionIds: [], other: 'Green' },
        { questionId: 'q1', optionIds: ['o0', 'o1'], other: 'XL' },
      ],
    }))
    const { detail, reply } = await replied(run)
    expect(reply).toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { 0: 'Green', 1: 'S, M, XL' },
    })
    expect(detail.approvals).toEqual([])
    expect(run.asks[0]!.questions.map(item => item.label)).toEqual(['Which colour?', 'Which sizes?'])
  })

  it('goes on without an answer when the person gives none, which its own Cancel would not', async () => {
    const run = await asking('qwen', [permission({})], () => ({ declined: true }))
    expect((await replied(run)).reply).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_once' }, answers: {} })
  })

  it('stays an approval for a call that could do anything besides ask', async () => {
    for (const real of [
      { kind: 'execute' },
      { rawInput: { questions, command: 'rm -rf build' } },
      { locations: [{ path: '/w/a.txt' }] },
      { content: [{ type: 'diff', path: '/w/a.txt', oldText: 'a', newText: 'b' }] },
      { content: [{ type: 'terminal', terminalId: 't1' }] },
      { _meta: { toolName: 'ask_user_question' } },
    ]) {
      const run = await asking('qwen', [permission(real)], () => ({ answers: [{ questionId: 'q0', optionIds: ['o0'] }] }))
      const { approvals } = await until(run.bridge, run.sessionId, detail => detail.approvals.length === 1)
      expect(run.asks).toEqual([])
      await run.bridge.decide(approvals[0]!.id, 'reject')
      expect((await replied(run)).reply).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    }
  })
})

describe('a form of Devin’s', () => {
  const form = (meta: Step): Step => ({
    request: {
      method: 'elicitation/create',
      params: {
        sessionId: '$SESSION',
        mode: 'form',
        message: 'Which colour?',
        requestedSchema: {
          type: 'object',
          properties: { q0: { type: 'string', title: 'Colour', oneOf: [{ const: 'Red', title: 'Red' }] } },
          required: ['q0'],
        },
        _meta: { 'cognition.ai/toolCallId': 'call_1', ...meta },
      },
    },
  })
  const green = () => ({ answers: [{ questionId: 'q0', optionIds: [], other: 'Green' }] })

  it('is answered in the person’s own words where Devin promised its model as much', async () => {
    const run = await asking('devin', [form({ 'cognition.ai/allowOther': true })], green)
    expect((await replied(run)).reply).toEqual({ action: 'accept', content: { q0: 'Green' } })
    expect(run.asks[0]!.questions[0]).not.toHaveProperty('input')
    const plain = await asking('devin', [form({})], () => ({ answers: [{ questionId: 'q0', optionIds: ['o0'] }] }))
    expect((await replied(plain)).reply).toEqual({ action: 'accept', content: { q0: 'Red' } })
    expect(plain.asks[0]!.questions[0]).toMatchObject({ input: 'options' })
  })

  it('that collects the secrets of a cloud setup is asked of nobody', async () => {
    const run = await asking('devin', [form({ 'cognition.ai/allowOther': true, 'cognition.ai/cloudSetupSecretValues': {} })], green)
    const { detail, reply } = await replied(run)
    expect(reply).toEqual({ action: 'decline' })
    expect(run.asks).toEqual([])
    expect(systemText(detail)).toContain('提问标有敏感字段')
    expect(JSON.stringify(detail.messages.filter(message => message.role !== 'user'))).not.toContain('Which colour?')
  })
})

describe('a default in a form', () => {
  const steps: Step[] = [
    {
      request: {
        method: 'elicitation/create',
        params: {
          sessionId: '$SESSION',
          mode: 'form',
          message: 'Where to?',
          requestedSchema: {
            type: 'object',
            properties: {
              branch: { type: 'string', title: 'Branch', default: 'main', maxLength: 20 },
              key: { type: 'string', title: 'Name', default: `sk-proj-${'k'.repeat(26)}` },
              push: { type: 'boolean', title: 'Push', default: true },
            },
          },
        },
      },
    },
  ]

  it('is on the card the person sees, except one that looks like a secret', async () => {
    const run = await asking('qwen', steps, () => ({
      answers: [
        { questionId: 'q0', optionIds: [], other: 'next' },
        { questionId: 'q1', optionIds: [], other: 'mine' },
        { questionId: 'q2', optionIds: ['o1'] },
      ],
    }))
    const { reply } = await replied(run)
    const [branch, name, push] = run.asks[0]!.questions
    expect(branch).toMatchObject({ initialText: 'main', maxLength: 20 })
    expect(name).not.toHaveProperty('initialText')
    expect(push).toMatchObject({ initialOptionIds: ['o0'] })
    expect(reply).toEqual({ action: 'accept', content: { branch: 'next', key: 'mine', push: false } })
  })

  it('never answers for a person who declined, or who stopped the turn', async () => {
    const declined = await asking('qwen', steps, () => ({ declined: true }))
    expect((await replied(declined)).reply).toEqual({ action: 'decline' })

    const left = await asking('qwen', steps, () => undefined)
    await until(left.bridge, left.sessionId, () => left.asks.length === 1)
    await left.bridge.cancel(left.sessionId)
    await settled(left.bridge, left.sessionId)
    const answered = (await left.fixture.log()).find(line => line.event === 'recv' && line.method === null)
    expect(answered).toMatchObject({ result: { action: 'cancel' } })
  })
})
