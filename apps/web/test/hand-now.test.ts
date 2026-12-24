// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { resetHandNow, useHandNow } from '../src/agents/handNow.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const chatSession = 'ses-agent-chat'

/** Rows that offer the hand-over for one Agent: each mounts the hook on its own, as a row of the Agent's page does. */
function mount(sessionId: string | undefined, rows = 1) {
  const setToast = vi.fn()
  const refresh = vi.fn(async () => {})
  const shell = { snapshot: { device: { id: 'desktop' } }, setToast, refresh } as unknown as ShellState
  function Row({ index }: { index: number }) {
    const handing = useHandNow(shell, sessionId)
    return createElement('button', {
      'data-row': index,
      'data-sending': handing.sending ? '' : undefined,
      onClick: () => void handing.hand(),
    })
  }
  const container = document.createElement('div')
  document.body.append(container)
  let root = createRoot(container)
  const render = () => act(() => root.render(Array.from({ length: rows }, (_, index) => createElement(Row, { key: index, index }))))
  render()
  const button = (row: number) => container.querySelector<HTMLButtonElement>(`[data-row="${row}"]`)!
  return {
    press: (row = 0) => act(async () => button(row).click()),
    sending: (row = 0) => button(row).hasAttribute('data-sending'),
    /** Leaves the page and comes back, as switching to the chat and back does. */
    remount() {
      act(() => root.unmount())
      root = createRoot(container)
      render()
    },
    setToast,
    refresh,
    unmount() {
      act(() => root.unmount())
      container.remove()
    },
  }
}

const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
const refusal = (status: number, error: string, message: string) =>
  new Response(JSON.stringify({ error, message }), { status, headers: { 'content-type': 'application/json' } })

/** The prompts sent so far: where they went and what they carried. */
const prompts = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([input, init]) => ({ url: String(input instanceof Request ? input.url : input), init }))
    .filter(call => call.url.endsWith('/prompt'))
    .map(call => ({ url: call.url, body: JSON.parse(String(call.init?.body)) as { prompt: string; requestId: string } }))

afterEach(() => {
  resetHandNow()
  vi.unstubAllGlobals()
})

it('sends the person a message to the Agent chat in one press, without claiming the result arrived', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ok()),
  )
  const view = mount(chatSession)
  try {
    await view.press()
    const sent = prompts()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toContain(`tasks/${chatSession}/prompt`)
    expect(sent[0]!.body.prompt).toBe('看看刚交回的代码会话结果。')
    expect(sent[0]!.body.requestId).toBeTruthy()
    expect(view.setToast).toHaveBeenCalledWith({ text: '已发给 Agent。结果送到后，这一行会写「Agent 已收到」', tone: 'ok' })
    expect(view.refresh).toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})

it('repeats the same request after an unknown outcome, from another row and after leaving the page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const answers = [
    () => refusal(502, 'bad-gateway', '上游没有回答'),
    () => refusal(502, 'bad-gateway', '上游没有回答'),
    () => refusal(409, 'task-running', '这个对话正在运行。'),
    () => ok(),
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => answers.shift()!()),
  )
  const view = mount(chatSession, 2)
  try {
    await view.press(0)
    expect(view.setToast).toHaveBeenLastCalledWith({ text: '不确定这条消息有没有发出去，可以再按一次，不会重复发送', tone: 'error' })
    // The other result of the same Agent goes to the same chat: its row repeats the request, it does not start one.
    await view.press(1)
    view.remount()
    await view.press(0)
    expect(view.setToast).toHaveBeenLastCalledWith({ text: '请等这一轮结束。', tone: 'error' })
    await view.press(0)
    const [first, otherRow, afterLeaving, afterRefusal] = prompts().map(call => call.body.requestId)
    expect(otherRow).toBe(first)
    expect(afterLeaving).toBe(first)
    // The Host answered the third one, so the next press is a new message.
    expect(afterRefusal).not.toBe(first)
  } finally {
    view.unmount()
  }
})

it('holds every row of the Agent while one send is on its way', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let release: (() => void) | undefined
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      await new Promise<void>(resolve => {
        release = resolve
      })
      return ok()
    }),
  )
  const view = mount(chatSession, 2)
  try {
    await view.press(0)
    expect(view.sending(0)).toBe(true)
    expect(view.sending(1)).toBe(true)
    await view.press(1)
    expect(prompts()).toHaveLength(1)
    await act(async () => release?.())
    expect(view.sending(1)).toBe(false)
  } finally {
    view.unmount()
  }
})

it('sends nothing when no chat would carry the result', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ok()),
  )
  const view = mount(undefined)
  try {
    await view.press()
    expect(prompts()).toHaveLength(0)
    expect(view.setToast).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})
