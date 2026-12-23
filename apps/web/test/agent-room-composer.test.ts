// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentRoomComposer } from '../src/agents/rooms/AgentRoomComposer.tsx'
import { forgetRoomDrafts } from '../src/core/roomDrafts.ts'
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

function mount(options: { speakingLocalIds?: string; room?: string } = {}) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const composerRef = { current: null as Handle | null }
  const render = (speakingLocalIds: string) =>
    act(async () => {
      root.render(
        createElement(AgentRoomComposer, {
          composerRef: composerRef as never,
          deviceId: 'desktop',
          tasks: [],
          sendKey: 'enter',
          connectionReported: false,
          roomId: options.room ?? roomId,
          roomWorkspaceId: undefined,
          members: [
            { agentId: xiaoman.id, addedAt: stamp, sessionId: 'ses-xiaoman' },
            { agentId: laozhou.id, addedAt: stamp, sessionId: 'ses-laozhou' },
          ],
          activeSpeakerCount: speakingLocalIds ? speakingLocalIds.split(',').length : 0,
          speakingLocalIds,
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
  forgetRoomDrafts()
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
