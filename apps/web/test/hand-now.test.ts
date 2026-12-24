// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useHandNow } from '../src/agents/handNow.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const owner = 'agt_11111111-1111-1111-1111-111111111111'
const chatSession = 'ses-agent-chat'

function mount(chat: { state: 'ready'; sessionId: string } | { state: 'empty' }) {
  const setToast = vi.fn()
  const refresh = vi.fn(async () => {})
  const shell = {
    snapshot: { catalog: { features: { singleAgentChat: true } }, agentChats: { [owner]: chat } },
    setToast,
    refresh,
  } as unknown as ShellState
  function Probe() {
    const handing = useHandNow(shell, owner)
    return createElement('button', { 'data-sending': handing.sending ? '' : undefined, onClick: () => void handing.hand() }, 'hand')
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(createElement(Probe)))
  const press = () => act(async () => container.querySelector('button')!.click())
  return {
    press,
    setToast,
    refresh,
    unmount() {
      act(() => root.unmount())
      container.remove()
    },
  }
}

/** The prompts sent so far: where they went and what they carried. */
const prompts = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([input, init]) => ({ url: String(input instanceof Request ? input.url : input), init }))
    .filter(call => call.url.endsWith('/prompt'))
    .map(call => ({ url: call.url, body: JSON.parse(String(call.init?.body)) as { prompt: string; requestId: string } }))

afterEach(() => vi.unstubAllGlobals())

it('sends the person a message to the Agent chat in one press and says so', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  )
  const view = mount({ state: 'ready', sessionId: chatSession })
  try {
    await view.press()
    const sent = prompts()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toContain(`tasks/${chatSession}/prompt`)
    expect(sent[0]!.body.prompt).toBe('看看刚交回的代码会话结果。')
    expect(sent[0]!.body.requestId).toBeTruthy()
    expect(view.setToast).toHaveBeenCalledWith({ text: '已发给 Agent，交回的结果随这条消息带过去', tone: 'ok' })
    expect(view.refresh).toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})

it('keeps the request ID when the outcome is unknown, and takes a new one after a refusal', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const answers: Array<() => Response> = [
    () =>
      new Response(JSON.stringify({ error: 'bad-gateway', message: '上游没有回答' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    () =>
      new Response(JSON.stringify({ error: 'task-running', message: '这个对话正在运行。' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => answers.shift()!()),
  )
  const view = mount({ state: 'ready', sessionId: chatSession })
  try {
    await view.press()
    expect(view.setToast).toHaveBeenLastCalledWith({ text: '不确定这条消息有没有发出去，可以再按一次，不会重复发送', tone: 'error' })
    await view.press()
    expect(view.setToast).toHaveBeenLastCalledWith({ text: '请等这一轮结束。', tone: 'error' })
    await view.press()
    const [unknown, refused, sent] = prompts().map(call => call.body.requestId)
    // The press after an unknown outcome repeats the same request; the one after a plain refusal is a new message.
    expect(refused).toBe(unknown)
    expect(sent).not.toBe(refused)
  } finally {
    view.unmount()
  }
})

it('sends nothing while the Agent has no chat to take it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  )
  const view = mount({ state: 'empty' })
  try {
    await view.press()
    expect(prompts()).toHaveLength(0)
    expect(view.setToast).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})
