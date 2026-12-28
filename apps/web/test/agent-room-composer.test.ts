// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentRoomComposer } from '../src/agents/rooms/AgentRoomComposer.tsx'
import { forgetRoomDrafts, rememberRoomDraft, roomDraft } from '../src/core/roomDrafts.ts'
import { forgetStoredDrafts } from '../src/core/sessionDrafts.ts'

const stamp = '2026-12-23T00:00:00.000Z'
const agent = (id: string, name: string) => ({
  id,
  name,
  description: name,
  harnessId: 'standard',
  mode: 'agent' as const,
  revision: 1,
  skillCount: 0,
  memoryCount: 0,
  sessionCount: 0,
  available: true,
  canAutomate: false,
  avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'pine' as const },
})
const xiaoman = agent('agt_11111111-1111-1111-1111-111111111111', '小满')
const laozhou = agent('agt_22222222-2222-2222-2222-222222222222', '老周')
const roomId = 'rm_' + 'A'.repeat(22)

type Handle = { setDraftText(text: string, append?: boolean): void }
/** Another computer's storage name, as `storageScope` gives it. */
const otherComputer = 'latch://h-0123456789abcdef'

function mount(
  options: { speakingLocalIds?: string; room?: string; deviceId?: string; relayPaused?: boolean; textRouting?: boolean } = {},
) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const composerRef = { current: null as Handle | null }
  const render = (speakingLocalIds: string) =>
    act(async () => {
      root.render(
        createElement(AgentRoomComposer, {
          composerRef: composerRef as never,
          deviceId: options.deviceId ?? 'desktop',
          tasks: [],
          sendKey: 'enter',
          connectionReported: false,
          roomId: options.room ?? roomId,
          roomWorkspaceId: undefined,
          textRouting: options.textRouting ?? false,
          members: [
            { agentId: xiaoman.id, addedAt: stamp, sessionId: 'ses-xiaoman' },
            { agentId: laozhou.id, addedAt: stamp, sessionId: 'ses-laozhou' },
          ],
          activeSpeakerCount: speakingLocalIds ? speakingLocalIds.split(',').length : 0,
          speakingLocalIds,
          relayPaused: options.relayPaused ?? false,
          allRoomAgents: [xiaoman, laozhou],
          directRemotes: [],
          agentSnapshot: { customAgents: [xiaoman, laozhou] },
          memberIds: new Set([xiaoman.id, laozhou.id]),
          workspaceNameById: new Map(),
          computers: undefined,
          fileSearchHarnessId: 'standard',
          defaultResponder: laozhou,
          defaultResponderName: laozhou.name,
          canWrite: true,
          optimisticStatus: undefined,
          replyTarget: null,
          replyBanner: undefined,
          onClearReply: vi.fn(),
          onOptimisticMessage: vi.fn(),
          onDetailUpdated: vi.fn(),
          onAgentBound: vi.fn(),
          onStopAll: vi.fn(),
          onRefresh: vi.fn(),
          onReloadRoom: vi.fn(),
          onToast: vi.fn(),
        }),
      )
    })
  const type = async (text: string) => {
    // happy-dom fires `selectionchange` synchronously inside Selection.collapse while CodeMirror is mid-update.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await act(async () => composerRef.current?.setDraftText(text))
  }
  const hint = () => container.querySelector('.agent-room-responder-hint')
  const unmount = () => {
    act(() => root.unmount())
    container.remove()
  }
  return { container, render, type, hint, unmount, start: () => render(options.speakingLocalIds ?? '') }
}

/** The composer looks up files and sessions as the draft changes; none of that is under test here. */
function quietPage() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  )
}

afterEach(() => {
  for (const origin of [location.origin, otherComputer]) forgetRoomDrafts(origin)
  vi.unstubAllGlobals()
})

it('says before sending who will answer: the default responder, several members at once, or one member first', async () => {
  quietPage()
  const view = mount()
  try {
    await view.start()
    expect(view.hint()).toBeNull()

    await view.type('帮我看一下这个报错')
    expect(view.hint()?.textContent).toBe('由 老周 回应')

    await view.type('@小满 帮我看一下这个报错')
    expect(view.hint()?.textContent).toBe('由 小满 回应')

    await view.type('@小满 @老周 各自给一个方案')
    expect(view.hint()?.textContent).toBe('小满、老周 同时回应')

    await view.type('@小满 先写方案，然后交给 @老周 复核')
    expect(view.hint()?.textContent).toBe('小满 先回应，写完后由它 @ 老周 接手')

    // A time range is not a hand-off: both are asked at once.
    await view.type('@小满 @老周 看一下 10 点之后的日志')
    expect(view.hint()?.textContent).toBe('小满、老周 同时回应')
  } finally {
    view.unmount()
  }
})

it('only posts plain text, orders local mentions once each, and preserves explicit parallel requests', async () => {
  quietPage()
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('/messages'))
        sent.push(JSON.parse(input instanceof Request ? await input.text() : String(init?.body)))
      return new Response(JSON.stringify({ room: {}, message: {} }), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )
  const view = mount({ textRouting: true })
  const send = async () => {
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await act(async () => view.container.querySelector('form')?.requestSubmit())
  }
  try {
    await view.start()
    await view.type('留个记录，示例 `@小满` 不点名')
    expect(view.hint()?.textContent).toContain('不会唤醒成员')
    await send()
    const audience = [xiaoman.id, laozhou.id]
    expect(sent[0]).toMatchObject({ postOnly: { audience, workspaceId: null } })
    expect(sent[0]).not.toHaveProperty('interruptMessageIds')
    await view.type('@老周 @小满 @老周 看看 `并行` 的使用场景')
    expect(view.hint()?.textContent).toContain('老周 → 小满')
    await send()
    expect(sent[1]).toMatchObject({ plan: { audience, workspaceId: null, mode: 'relay', responders: [laozhou.id, xiaoman.id] } })
    await view.type('@小满 @老周 各自给一个方案')
    expect(view.hint()?.textContent).toBe('小满、老周 同时回应')
    await send()
    expect(sent[2]).toMatchObject({ plan: { mode: 'parallel', responders: audience } })
    await view.type('@小满 帮我看一下')
    await send()
    expect(sent[3]).toMatchObject({ plan: { mode: 'single', responders: [xiaoman.id] } })
  } finally {
    view.unmount()
  }
})

it('warns when sending would interrupt a member that is still answering, and offers to add to its turn instead', async () => {
  quietPage()
  const view = mount({ speakingLocalIds: xiaoman.id })
  try {
    await view.start()
    await view.type('@老周 你也看看')
    expect(view.hint()?.hasAttribute('data-interrupts')).toBe(false)
    expect(view.container.querySelector('[aria-label="打断并发送"]')).toBeNull()

    await view.type('@小满 补充一点：只改接口层')
    expect(view.hint()?.hasAttribute('data-interrupts')).toBe(true)
    expect(view.hint()?.querySelector('.agent-room-responder-warn')?.textContent).toBe('会打断 小满 当前的回应，已写出的内容会保留')
    expect([...view.hint()!.querySelectorAll('button')].map(button => button.textContent)).toEqual(['补充，不打断'])
    expect(view.container.querySelector('[aria-label="打断并发送"]')).not.toBeNull()

    // Two members at once cannot be steered, so only the warning shows.
    await view.type('@小满 @老周 都停一下')
    expect(view.hint()?.querySelector('.agent-room-responder-warn')?.textContent).toContain('会打断 小满')
    expect(view.hint()!.querySelectorAll('button')).toHaveLength(0)

    // The member settles: the same draft no longer interrupts anyone.
    await view.type('@小满 补充一点：只改接口层')
    await view.render('')
    expect(view.hint()?.hasAttribute('data-interrupts')).toBe(false)
    expect(view.container.querySelector('[aria-label="打断并发送"]')).toBeNull()
  } finally {
    view.unmount()
  }
})

it('keeps an unsent draft when the room is left and reopened, and forgets it with the other drafts', async () => {
  quietPage()
  const first = mount()
  try {
    await first.start()
    await first.type('写到一半的想法')
  } finally {
    first.unmount()
  }
  const again = mount()
  try {
    await again.start()
    expect(again.hint()?.textContent).toBe('由 老周 回应')
    expect(again.container.textContent).toContain('写到一半的想法')
  } finally {
    again.unmount()
  }
  const other = mount({ room: 'rm_' + 'B'.repeat(22) })
  try {
    await other.start()
    expect(other.hint()).toBeNull()
  } finally {
    other.unmount()
  }
  // Signing out or changing device clears every unsent draft, room drafts included.
  forgetStoredDrafts(location.origin)
  const cleared = mount()
  try {
    await cleared.start()
    expect(cleared.hint()).toBeNull()
    expect(cleared.container.textContent).not.toContain('写到一半的想法')
  } finally {
    cleared.unmount()
  }
})

it('keeps room drafts apart by computer and by device, and clears only what was asked', async () => {
  quietPage()
  const first = mount()
  try {
    await first.start()
    await first.type('这台电脑上写到一半')
  } finally {
    first.unmount()
  }
  // Another device signed in on this page does not inherit the text.
  const phone = mount({ deviceId: 'phone' })
  try {
    await phone.start()
    expect(phone.container.textContent).not.toContain('这台电脑上写到一半')
  } finally {
    phone.unmount()
  }
  // The same room id on another computer is another room.
  rememberRoomDraft(otherComputer, 'desktop', roomId, '另一台电脑上的草稿')
  expect(roomDraft(location.origin, 'desktop', roomId)).toBe('这台电脑上写到一半')

  // That computer's device list changing leaves this computer's draft alone, and keeps its own current device's.
  rememberRoomDraft(otherComputer, 'tablet', roomId, '平板上的草稿')
  forgetStoredDrafts(otherComputer, 'desktop')
  expect(roomDraft(otherComputer, 'desktop', roomId)).toBe('另一台电脑上的草稿')
  expect(roomDraft(otherComputer, 'tablet', roomId)).toBe('')
  expect(roomDraft(location.origin, 'desktop', roomId)).toBe('这台电脑上写到一半')

  // Losing sight of private content clears one computer's room drafts, every device's.
  forgetRoomDrafts(otherComputer)
  expect(roomDraft(otherComputer, 'desktop', roomId)).toBe('')
  expect(roomDraft(location.origin, 'desktop', roomId)).toBe('这台电脑上写到一半')
})

it('says only the first member answers when auto-reply is paused, since nothing is handed on', async () => {
  quietPage()
  const view = mount({ relayPaused: true })
  try {
    await view.start()
    await view.type('@小满 先写方案，然后交给 @老周 复核')
    expect(view.hint()?.textContent).toBe('只有 小满 会回应：自动回应已暂停，它写完后不会交给 老周')
    // Asking both at once is not a hand-off, so a pause changes nothing.
    await view.type('@小满 @老周 各自给一个方案')
    expect(view.hint()?.textContent).toBe('小满、老周 同时回应')
  } finally {
    view.unmount()
  }
})

it('holds the composer while an addition to a running turn is on its way, so it is neither sent twice nor posted', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let release: (() => void) | undefined
  const steers: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/steer')) {
        steers.push(url)
        await new Promise<void>(resolve => {
          release = resolve
        })
        return new Response(JSON.stringify({ ok: true, sessionId: 'ses-xiaoman' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )
  const view = mount({ speakingLocalIds: xiaoman.id })
  try {
    await view.start()
    await view.type('@小满 补充一点：只改接口层')
    const steer = () => view.hint()?.querySelector('button')
    // happy-dom fires `selectionchange` synchronously while CodeMirror is mid-update, so nothing here keeps focus.
    const calm = () => (document.activeElement as HTMLElement | null)?.blur?.()
    calm()
    await act(async () => steer()?.click())
    expect(steers).toHaveLength(1)
    // A second press and a send both wait for the first to come back.
    calm()
    await act(async () => steer()?.click())
    calm()
    await act(async () => view.container.querySelector('form')?.requestSubmit())
    expect(steers).toHaveLength(1)
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input instanceof Request ? input.url : input).endsWith('/messages'))).toBe(
      false,
    )
    expect(view.container.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('false')

    calm()
    await act(async () => release?.())
    expect(view.container.textContent).not.toContain('补充一点')
    expect(view.container.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('true')
  } finally {
    view.unmount()
  }
})
