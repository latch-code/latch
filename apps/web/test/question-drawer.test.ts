// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AgentQuestion, DeviceScope } from '@latch-code/protocol'
import { ApiError, ApiTimeoutError } from '../src/core/api.ts'
import { bindPrivateQuestionDrafts } from '../src/core/privateQuestionDrafts.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { QuestionDrawer, useQuestionDrawer, type QuestionDrawerState } from '../src/composer/QuestionDrawer.tsx'
import { localMoment, zonedMoment } from '../src/composer/questionLimits.ts'
import { fakeHostApi } from './host-api.ts'

it('keeps async choices, retries the original destination, and asks before moving an answer to a new turn', async () => {
  const api = fakeHostApi()
  const changed = vi.fn(async () => {})
  const host = document.createElement('div')
  const root = createRoot(host)
  const key = `latch.questions.${location.origin}.desktop.session.ask`
  const question: AgentQuestion = {
    id: 'ask',
    toolCallId: 'row',
    prompt: '',
    state: 'pending',
    nonBlocking: true,
    canDecline: true,
    questions: ['Which branch?', 'Where to deploy?'].map((label, i) => ({
      id: `q${i}`,
      label,
      optional: true,
      multiple: false,
      options: (i ? ['Local', 'Staging'] : ['Feature', 'Main']).map((name, j) => ({ id: `o${j}`, label: name })),
    })),
  }
  let card!: QuestionDrawerState
  function Form({ target }: { target: string }) {
    const state = useQuestionDrawer({ ...question, asyncReply: target }, 'session', {
      canAnswer: true,
      deviceId: 'desktop',
      onChanged: changed,
    })!
    useLayoutEffect(() => {
      card = state
    })
    return createElement(QuestionDrawer, { state, canAnswer: true, asker: 'Codex', onOther: undefined, presentation: 'conversation' })
  }
  const show = (target: string) => act(() => root.render(createElement(HostScope, { api, children: createElement(Form, { target }) })))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    show('running')
    expect(host.textContent).toContain('仍在继续工作')
    question.state = 'answering'
    show('running')
    expect(host.textContent).toContain('正在确认回答是否送达')
    expect(card.locked).toBe(true)
    question.state = 'pending'
    show('running')
    expect(host.querySelector('.question-actions [data-variant="outline"]')?.textContent).toBe('跳过本题')
    act(() => card.next())
    expect(card.complete).toBe(false)
    act(() => card.back())
    act(() => card.choose('o0'))
    expect(card.draft.step).toBe(1)
    // A second tap landing on the new page must not switch to free text.
    act(() => host.querySelector<HTMLButtonElement>('.question-other')!.click())
    expect(card.draft.other).toEqual([])
    act(() => card.back())
    act(() => card.choose('o1'))
    act(() => card.choose('o0'))
    expect(card.complete).toBe(true)
    expect(host.querySelector('.question-actions [data-variant="primary"]')?.textContent).toBe('提交回答')
    expect(api).not.toHaveBeenCalled()
    act(() => card.editAnswer('Only on the test machine'))
    const answers = [
      { questionId: 'q0', optionIds: ['o1'] },
      { questionId: 'q1', optionIds: [], other: 'Only on the test machine' },
    ]
    api.mockRejectedValueOnce(new ApiTimeoutError())
    await act(async () => card.next())
    const first = card.draft.pending
    expect(first).toMatchObject({ requestId: expect.any(String), answers, asyncReply: 'running' })
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ pending: first })
    await act(async () => root.render(null))
    show('new-turn')
    expect(card.locked).toBe(true)
    expect(host.textContent).toContain('重试原回答')
    act(() => host.querySelector<HTMLButtonElement>('.question-actions [data-variant="primary"]')!.click())
    expect(api).toHaveBeenCalledOnce()
    api.mockRejectedValueOnce(new ApiError(409, 'question-target-changed', ''))
    await act(async () => card.send())
    expect(api.mock.calls[1]).toEqual(api.mock.calls[0])
    expect(changed).toHaveBeenCalledOnce()
    expect(card.locked).toBe(false)
    expect(card.error).toContain('未发送')
    expect(host.textContent).toContain('提交回答将开始新一轮')
    expect(card.draft.answers).toEqual(answers)
    expect(card.draft.pending).toBeUndefined()
    expect(api).toHaveBeenCalledTimes(2)
    api.mockRejectedValueOnce(new ApiError(409, 'question-answering', ''))
    await act(async () => card.next())
    expect(card.error).toContain('另一台设备正在提交')
    expect(card.locked).toBe(false)
    expect(card.draft.pending).toBeUndefined()
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ answers })
    api.mockRejectedValueOnce(new ApiError(409, 'question-answered', ''))
    await act(async () => card.next())
    expect(api.mock.calls[3]?.[1]?.body).toEqual({
      asyncReply: 'new-turn',
      requestId: expect.not.stringMatching(first!.requestId),
      answers,
    })
    expect(localStorage.getItem(key)).toBeNull()
  } finally {
    await act(async () => root.unmount())
    localStorage.removeItem(key)
    vi.unstubAllGlobals()
  }
})

it('revokes private async drafts on a narrower scope, including late writes, without dropping unrelated drafts or receipts', async () => {
  const origin = location.origin
  const device = { id: 'browser', dataScope: 'all' as const, scopes: ['view', 'run'] satisfies DeviceScope[] }
  const root = createRoot(document.createElement('div'))
  const api = fakeHostApi()
  const question: AgentQuestion = {
    id: 'ask',
    toolCallId: 'message',
    prompt: '',
    nonBlocking: true,
    canDecline: true,
    state: 'pending',
    asyncReply: 'run',
    questions: [{ id: 'q0', label: 'Where?', options: [], optional: true, multiple: false }],
  }
  const draftKey = `latch.private-questions.${origin}.browser.chat.ask`
  const ordinary = `latch.questions.${origin}.browser.work.ordinary`
  const uncertain = `latch.questions.${origin}.browser.work.ask`
  let current: QuestionDrawerState | undefined
  function Form() {
    const state = useQuestionDrawer(question, 'chat', {
      deviceId: device.id,
      privateSession: true,
      canAnswer: true,
      onChanged: async () => {},
    })
    useLayoutEffect(() => {
      current = state
    })
    return null
  }
  const render = () => root.render(createElement(HostScope, { api, children: createElement(Form) }))
  const narrow = () => bindPrivateQuestionDrafts(origin, { ...device, dataScope: 'work' })
  const grant = () => bindPrivateQuestionDrafts(origin, device)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    localStorage.setItem(ordinary, 'other draft')
    localStorage.setItem(uncertain, 'pending identity')
    grant()
    act(render)
    act(() => current!.editAnswer('private answer'))
    const stale = current!
    expect(localStorage.getItem(draftKey)).toContain('private answer')
    act(narrow)
    expect(current).toBeUndefined()
    expect(localStorage.getItem(draftKey)).toBeNull()
    act(() => stale.editAnswer('no longer allowed'))
    act(render)
    expect(current).toBeUndefined()
    expect(localStorage.getItem(draftKey)).toBeNull()
    grant()
    act(render)
    expect(current!.draft.answers[0]?.other).toBeUndefined()
    act(() => current!.editAnswer('second answer'))
    let reject!: (reason: ApiError) => void
    api.mockImplementationOnce(
      () =>
        new Promise<never>((_, fail) => {
          reject = fail
        }),
    )
    act(() => current!.next())
    expect(current!.busy).toBe(true)
    act(narrow)
    grant()
    act(render)
    act(() => current!.editAnswer('fresh answer'))
    await act(async () => reject(new ApiError(409, 'question-target-changed', '')))
    expect(current!.draft.answers[0]?.other).toBe('fresh answer')
    expect(localStorage.getItem(draftKey)).toContain('fresh answer')
    expect(localStorage.getItem(ordinary)).toBe('other draft')
    expect(localStorage.getItem(uncertain)).toBe('pending identity')
  } finally {
    await act(async () => root.unmount())
    bindPrivateQuestionDrafts(origin)
    localStorage.removeItem(ordinary)
    localStorage.removeItem(uncertain)
    vi.unstubAllGlobals()
  }
})

type Field = AgentQuestion['questions'][number]
async function withQuestion(
  fields: Array<Partial<Field>>,
  inline: boolean,
  test: (view: {
    card(): QuestionDrawerState
    host: HTMLElement
    api: ReturnType<typeof fakeHostApi>
    go(): HTMLButtonElement
  }) => Promise<void>,
) {
  const api = fakeHostApi()
  const host = document.createElement('div')
  const root = createRoot(host)
  const question: AgentQuestion = {
    id: 'limits',
    toolCallId: 'row',
    prompt: '',
    state: 'pending',
    ...(inline ? { canDecline: true } : {}),
    questions: fields.map((field, index) => ({ id: `q${index}`, label: `Question ${index}`, multiple: false, options: [], ...field })),
  }
  let state!: QuestionDrawerState
  function Form() {
    const next = useQuestionDrawer(question, 'session', { canAnswer: true, deviceId: 'desktop', onChanged: async () => {} })!
    useLayoutEffect(() => {
      state = next
    })
    return createElement(QuestionDrawer, { state: next, canAnswer: true, asker: 'Harness', onOther: () => {} })
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    act(() => root.render(createElement(HostScope, { api, children: createElement(Form) })))
    await test({ card: () => state, host, api, go: () => host.querySelector('.question-actions [data-variant="primary"]')! })
  } finally {
    await act(async () => root.unmount())
    localStorage.clear()
    vi.unstubAllGlobals()
  }
}
const choices = ['a', 'b', 'c'].map(id => ({ id, label: id.toUpperCase() }))

it('opens with what the agent proposed and sends nothing before a press', async () => {
  await withQuestion([{ options: choices, initialOptionIds: ['b', 'gone'] }], false, async ({ card, host, api, go }) => {
    expect(card().draft.answers).toEqual([{ questionId: 'q0', optionIds: ['b'] }])
    expect(host.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1)
    expect(api).not.toHaveBeenCalled()
    // Without a button the proposed choice could only be sent by choosing it again.
    expect(go().textContent).toBe('提交')
    await act(async () => card().next())
    expect(api.mock.calls[0]?.[1]?.body).toMatchObject({ answers: [{ questionId: 'q0', optionIds: ['b'] }] })
  })
  await withQuestion([{ initialText: 'main' }], true, async ({ card, host, api }) => {
    expect(host.querySelector('textarea')?.value).toBe('main')
    expect(card().complete).toBe(true)
    expect(api).not.toHaveBeenCalled()
  })
})

it('says how many to choose and keeps the button shut outside those limits', async () => {
  await withQuestion([{ options: choices, multiple: true, minAnswers: 2, maxAnswers: 2 }], true, async ({ card, host, api, go }) => {
    const line = () => host.querySelector<HTMLElement>('.question-limit')!
    expect(line().textContent).toBe('选 2 项')
    act(() => card().choose('a'))
    expect(line().textContent).toBe('至少选 2 项')
    expect(line().dataset.problem).toBe('')
    expect(go().getAttribute('aria-disabled')).toBe('true')
    await act(async () => card().next())
    expect(api).not.toHaveBeenCalled()
    act(() => card().choose('b'))
    expect(line().dataset.problem).toBeUndefined()
    expect(card().complete).toBe(true)
    // The person's own words count as one more.
    act(() => card().editAnswer('D'))
    expect(line().textContent).toBe('最多选 2 项')
    expect(card().complete).toBe(false)
  })
})

it('says next to the field which limit the words break', async () => {
  await withQuestion([{ minLength: 3, maxLength: 5 }], true, async ({ card, host }) => {
    const note = () => host.querySelector('.ui-field-hint, .ui-field-error')!
    expect([note().className, note().textContent]).toEqual(['ui-field-hint', '3–5 个字'])
    act(() => card().editAnswer('一二'))
    expect([note().className, note().textContent]).toEqual(['ui-field-error', '至少 3 个字'])
    expect(card().complete).toBe(false)
    act(() => card().editAnswer('一二三四五六'))
    expect(note().textContent).toBe('最多 5 个字')
    act(() => card().editAnswer('一二三'))
    expect(note().className).toBe('ui-field-hint')
    expect(card().complete).toBe(true)
  })
  await withQuestion([{}], true, async ({ host }) => {
    expect(host.querySelector('.ui-field-hint, .question-limit')).toBeNull()
  })
})

it('gives each format its own control and refuses what does not fit it', async () => {
  const types = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' } as const
  for (const [format, type] of Object.entries(types))
    await withQuestion([{ format: format as keyof typeof types }], true, async ({ card, host }) => {
      expect(host.querySelector('input')?.type).toBe(type)
      act(() => card().editAnswer('nothing like it'))
      expect(host.querySelector('.ui-field-error')).not.toBeNull()
      expect(card().complete).toBe(false)
    })
})

it('sends a local date and time as one instant and shows the same instant again', async () => {
  const local = '2026-03-04T10:30'
  const zoned = zonedMoment(local)
  expect(zoned).toMatch(/^2026-03-04T10:30:00[+-]\d\d:\d\d$/u)
  expect(new Date(zoned).getTime()).toBe(new Date(local).getTime())
  expect(localMoment(zoned)).toBe(local)
  expect(localMoment(new Date(local).toISOString())).toBe(local)
  await withQuestion([{ format: 'date-time', initialText: new Date(local).toISOString() }], true, async ({ card, host }) => {
    expect(host.querySelector('input')?.value).toBe(local)
    expect(card().complete).toBe(true)
  })
})

it('does not take words from the composer that break a limit', async () => {
  await withQuestion([{ maxLength: 3 }], false, async ({ card, host, api }) => {
    expect(host.querySelector('.question-limit')?.textContent).toBe('最多 3 个字')
    expect(card().otherProblem('一二三四')).toBe('最多 3 个字')
    let taken: boolean | undefined
    await act(async () => {
      taken = card().answerOther('一二三四')
    })
    expect(taken).toBe(false)
    expect(card().error).toBe('最多 3 个字')
    expect(api).not.toHaveBeenCalled()
    await act(async () => {
      taken = card().answerOther('一二三')
    })
    expect(taken).toBe(true)
    expect(api).toHaveBeenCalledOnce()
  })
})
