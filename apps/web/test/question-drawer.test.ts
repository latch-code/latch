// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AgentQuestion, DeviceScope } from '@latch-code/protocol'
import { ApiError, ApiTimeoutError } from '../src/core/api.ts'
import { bindPrivateQuestionDrafts } from '../src/core/privateQuestionDrafts.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { QuestionDrawer, useQuestionDrawer, type QuestionDrawerState } from '../src/composer/QuestionDrawer.tsx'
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
