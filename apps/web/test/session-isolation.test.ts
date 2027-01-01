// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, HarnessInfo, HostCatalog } from '@latch-code/protocol'
import { fakeHostApi } from './host-api.ts'
import { ApiTimeoutError } from '../src/core/api.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { GitWritesProvider } from '../src/panel/gitWrites.tsx'
import { useDelivery } from '../src/panel/delivery/useDelivery.ts'
import { usePullRequest } from '../src/panel/delivery/usePullRequest.ts'
import { useStagingWrites } from '../src/panel/changes/useStaging.ts'
import { Composer } from '../src/composer/Composer.tsx'
import { useSubmission } from '../src/hooks/useSubmission.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function fixtureSnapshot(): AppSnapshot {
  const harness: HarnessInfo = {
    id: 'standard',
    status: 'ready',
    modes: ['agent', 'chat'],
    level: 'L1',
    capabilities: {
      models: { owner: 'latch', catalogue: 'live', wires: ['chat-completions'] },
      permission: { enforcement: 'latch', rejectionNote: true },
      tools: { shell: false, fileMentions: true },
      display: { label: 'Standard', mark: 'latch' },
    },
  }
  const catalog: HostCatalog = {
    defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
    harnesses: [harness],
    providers: [],
    workspaces: [{ id: 'default', name: 'Default', path: '/test/default' }],
    features: { messageIdentity: true },
  }
  return {
    instanceId: 'host',
    device: {
      id: 'device-1',
      name: 'Mac',
      status: 'active',
      listener: 'unix',
      scopes: ['view', 'run', 'admin'],
      dataScope: 'all',
      fingerprint: '',
      createdAt: '',
      lastSeenAt: '',
      credentialExpiresAt: '',
      pairedBy: { method: 'lpc' },
      current: true,
      renewAfter: '',
    },
    host: { hostId: 'host', devMode: false, presence: { status: 'available' }, tls: null },
    tasks: [
      { id: 'session-a', title: 'Session A', status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z', harnessId: 'standard' },
      { id: 'session-b', title: 'Session B', status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z', harnessId: 'standard' },
    ],
    approvals: [],
    demo: false,
    hostName: 'Mac',
    catalog,
  }
}

it('isolates in-flight, unconfirmed, and refused submissions per session so another session stays interactive and can send concurrently', async () => {
  const snapshot = fixtureSnapshot()
  let resolveA!: (response: Response) => void
  const flightA = new Promise<Response>(resolve => {
    resolveA = resolve
  })
  const calls: Array<{ url: string; body: { prompt: string; requestId: string } }> = []
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { prompt: string; requestId: string }
    calls.push({ url, body })
    if (url.includes('/tasks/session-a/prompt')) return flightA
    if (url.includes('/tasks/session-b/prompt')) return Response.json({ sessionId: 'session-b' })
    return Response.json({ sessionId: 'created' })
  })
  vi.stubGlobal('fetch', fetchMock)

  const select = vi.fn()
  const refresh = vi.fn(async () => {})
  const onSent = vi.fn()
  let submission!: ReturnType<typeof useSubmission>
  function Harness({ selectedId }: { selectedId: string | null }) {
    submission = useSubmission({
      snapshot,
      access: { legacy: false, local: true },
      selectedId,
      atStart: () => selectedId === null,
      creating: false,
      creatorAllowed: true,
      select,
      refresh,
      onSent,
    })
    return null
  }

  const root = createRoot(document.createElement('div'))
  const render = (selectedId: string | null) => act(() => root.render(createElement(Harness, { selectedId })))
  try {
    render('session-a')
    act(() => submission.setDraft('slow message for A'))
    let sendA!: Promise<boolean>
    act(() => {
      sendA = submission.submit()
    })
    expect(submission.sending).toBe(true)
    expect(submission.pending?.sessionId).toBe('session-a')

    // Switching to session B while session A is still sending must show zero sending/pending state on B.
    render('session-b')
    expect(submission.sending).toBe(false)
    expect(submission.pending).toBeNull()
    expect(submission.sendingMessage).toBeNull()
    expect(submission.error).toBe('')

    // Session B can send and settle independently while session A is still in flight.
    act(() => submission.setDraft('fast message for B'))
    await act(async () => {
      expect(await submission.submit()).toBe(true)
    })
    expect(submission.sending).toBe(false)
    expect(submission.pending).toBeNull()
    expect(onSent).toHaveBeenCalledWith('session-b', expect.objectContaining({ prompt: 'fast message for B' }), expect.anything())

    // Session A now fails with a 504 (uncertain): session B remains unaffected.
    resolveA(Response.json({ error: 'agent-timeout', message: 'timeout' }, { status: 504 }))
    await act(async () => {
      expect(await sendA).toBe(false)
    })
    expect(submission.pending).toBeNull()
    expect(submission.sending).toBe(false)
    expect(submission.error).toBe('')

    // Returning to session A reveals its own unconfirmed pending submission and reason.
    render('session-a')
    expect(submission.pending?.sessionId).toBe('session-a')
    expect(submission.pending?.prompt).toBe('slow message for A')
    expect(submission.pendingReason).toBeTruthy()
    expect(submission.sending).toBe(false)
  } finally {
    act(() => root.unmount())
  }
})

it('restores each parked start’s own launch options and blocks another swap while its write is unconfirmed', async () => {
  const snapshot = fixtureSnapshot()
  snapshot.catalog!.harnesses.push({ ...snapshot.catalog!.harnesses[0]!, id: 'alternate' })
  snapshot.catalog!.workspaces.push(
    { id: 'alpha', name: 'Alpha', path: '/alpha', branch: 'main' },
    { id: 'beta', name: 'Beta', path: '/beta', branch: 'base' },
  )
  const requests: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return Response.json({ error: 'agent-timeout', message: 'timeout' }, { status: 504 })
    }),
  )
  let submission!: ReturnType<typeof useSubmission>
  function Harness() {
    submission = useSubmission({
      snapshot,
      access: { legacy: false, local: true },
      selectedId: null,
      atStart: () => true,
      creating: false,
      creatorAllowed: false,
      select: vi.fn(),
      refresh: async () => {},
      onSent: vi.fn(),
    })
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    act(() => root.render(createElement(Harness)))
    act(() => submission.updateChoice({ workspaceId: 'alpha', mode: 'agent' }))
    act(() => submission.setWorktree({ from: 'branch', branch: 'release' }))
    expect(submission.canSwitchStart()).toBe(true)
    act(() => submission.switchStart('alpha', 'beta', ['alpha']))
    expect(submission.worktree).toBeUndefined()
    act(() => submission.updateChoice({ harnessId: 'alternate' }))
    expect(submission.choice).toMatchObject({ harnessId: 'alternate', workspaceId: 'beta' })
    act(() => submission.switchStart('beta', 'alpha', ['beta']))
    expect(submission.choice).toMatchObject({ harnessId: 'standard', workspaceId: 'alpha' })
    expect(submission.worktree).toEqual({ from: 'branch', branch: 'release' })
    act(() => submission.setDraft('Only for Alpha'))
    await act(async () => {
      expect(await submission.submit()).toBe(false)
    })
    expect(submission.canSwitchStart()).toBe(false)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ requestId: submission.pending?.requestId, workspaceId: 'alpha', prompt: 'Only for Alpha' })
  } finally {
    act(() => root.unmount())
  }
})

it('keeps a definitive refusal scoped to its originating session and honors originTarget after switching away mid-preparation', async () => {
  const snapshot = fixtureSnapshot()
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes('/tasks/session-a/prompt')) {
      return Response.json({ error: 'agent-start-failed', message: 'start failed' }, { status: 503 })
    }
    return Response.json({ sessionId: 'session-b' })
  })
  vi.stubGlobal('fetch', fetchMock)

  const select = vi.fn()
  const refresh = vi.fn(async () => {})
  const onSent = vi.fn()
  let submission!: ReturnType<typeof useSubmission>
  function Harness({ selectedId }: { selectedId: string | null }) {
    submission = useSubmission({
      snapshot,
      access: { legacy: false, local: true },
      selectedId,
      atStart: () => selectedId === null,
      creating: false,
      creatorAllowed: true,
      select,
      refresh,
      onSent,
    })
    return null
  }

  const root = createRoot(document.createElement('div'))
  const render = (selectedId: string | null) => act(() => root.render(createElement(Harness, { selectedId })))
  try {
    render('session-b')
    // Submit for session-a via originTarget even though the user has already switched to session-b.
    await act(async () => {
      expect(
        await submission.submit(undefined, undefined, undefined, undefined, undefined, false, undefined, {
          selectedId: 'session-a',
          prompt: 'prepared for A',
        }),
      ).toBe(false)
    })
    // Session B sees no error from session A's refusal.
    expect(submission.error).toBe('')
    expect(submission.errorCode).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/link/api/tasks/session-a/prompt', expect.anything())

    // Switching to session A shows session A's refusal error and code.
    render('session-a')
    expect(submission.error).toBeTruthy()
    expect(submission.errorCode).toBe('agent-start-failed')

    // Changing session A's model override clears the stale send refusal on session A.
    act(() => submission.setOverride('session-a', { providerId: 'demo', model: 'demo-fast' }))
    expect(submission.error).toBe('')
    expect(submission.errorCode).toBeUndefined()

    // A new-session refusal also clears when the person changes the draft's launch choice.
    render(null)
    act(() => submission.setError('请等这一轮结束。', 'new', 'task-running'))
    expect(submission.error).toBe('请等这一轮结束。')
    expect(submission.errorCode).toBe('task-running')
    act(() => submission.updateChoice({ harnessId: 'alternate' }))
    expect(submission.error).toBe('')
    expect(submission.errorCode).toBeUndefined()
  } finally {
    act(() => root.unmount())
  }
})

it('puts a refused message back in an emptied input, and keeps what was typed while it was sending', async () => {
  const snapshot = fixtureSnapshot()
  const answers: Array<(response: Response) => void> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>(resolve => {
          answers.push(resolve)
        }),
    ),
  )
  let submission!: ReturnType<typeof useSubmission>
  function Harness() {
    submission = useSubmission({
      snapshot,
      access: { legacy: false, local: true },
      selectedId: 'session-a',
      atStart: () => false,
      creating: false,
      creatorAllowed: true,
      select: vi.fn(),
      refresh: vi.fn(async () => {}),
      onSent: vi.fn(),
    })
    return null
  }
  const refused = () => Response.json({ error: 'agent-start-failed', message: 'start failed' }, { status: 503 })
  const root = createRoot(document.createElement('div'))
  act(() => root.render(createElement(Harness)))
  try {
    act(() => submission.setDraft('first message'))
    let send!: Promise<boolean>
    act(() => {
      send = submission.submit()
    })
    act(() => submission.setDraft(''))
    await act(async () => {
      answers.shift()!(refused())
      expect(await send).toBe(false)
    })
    expect(submission.readDraft()).toBe('first message')

    act(() => {
      send = submission.submit()
    })
    act(() => submission.setDraft('written meanwhile'))
    await act(async () => {
      answers.shift()!(refused())
      expect(await send).toBe(false)
    })
    expect(submission.readDraft()).toBe('written meanwhile')
  } finally {
    act(() => root.unmount())
  }
})

function gitShell(api: ReturnType<typeof fakeHostApi>, snapshot: AppSnapshot, children: ReactNode) {
  const panel = { snapshot, children }
  const props = { api, children: createElement(GitWritesProvider, panel) }
  return createElement(HostScope, props)
}

it('keeps an unanswered project write with its repository across panels, and retries only its original step', async () => {
  const snapshot = fixtureSnapshot()
  const api = fakeHostApi()
  const posts: Array<{ path: string; body: unknown }> = []
  let loseReply!: (error: Error) => void
  const waiting = new Promise<never>((_resolve, reject) => {
    loseReply = reject
  })
  let settled = false
  api.mockImplementation((path, options) => {
    if (options?.method !== 'POST') return Promise.resolve({ staged: [], checks: [] })
    posts.push({ path, body: options.body })
    if (posts.length === 1) return waiting
    if (!settled) return Promise.reject(new ApiTimeoutError())
    return Promise.resolve({})
  })
  const root = createRoot(document.createElement('div'))
  let delivery!: ReturnType<typeof useDelivery>
  let pull!: ReturnType<typeof usePullRequest>
  let staging!: ReturnType<typeof useStagingWrites>
  const Panel = ({ sessionId, folderId }: { sessionId: string; folderId: string }) => {
    const task = snapshot.tasks.find(item => item.id === sessionId)!
    const options = { sessionId, folderId, status: task.status, offline: false, open: false }
    const activeDelivery = useDelivery(options)
    const activePull = usePullRequest({ ...options, enabled: true, canReadFiles: true })
    const activeStaging = useStagingWrites({ ...task, cwd: '/test/' + sessionId }, snapshot)
    useLayoutEffect(() => {
      delivery = activeDelivery
      pull = activePull
      staging = activeStaging
    })
    return null
  }
  const show = async (panel: string, sessionId = 'session-a', folderId = 'one') => {
    await act(async () => {
      const child = panel ? createElement(Panel, { key: panel, sessionId, folderId }) : null
      root.render(gitShell(api, snapshot, child))
    })
  }
  try {
    await show('project')
    await act(async () => {
      void delivery.writes.commit('first only', true)
    })
    await show('session')
    expect(delivery.writing).toBe('commit')
    await act(async () => {
      await delivery.writes.commit('duplicate', false)
    })
    expect(posts).toHaveLength(1)
    await show('session', 'session-a', 'two')
    expect(delivery.writing).toBeUndefined()
    await act(async () => {
      loseReply(new ApiTimeoutError())
    })
    expect(delivery.unknown).toBeUndefined()
    expect(delivery.outcome).toBeUndefined()
    await show('agent')
    expect(delivery.unknown?.body).toEqual({ message: 'first only', skipHooks: true })
    expect(delivery.ownsUnknown).toBe(false)
    const pr = { title: 'Original', body: 'Exact content', base: 'main', draft: false }
    await act(async () => {
      await pull.create(pr)
      await staging.writeWhole('stage', 'code.ts')
    })
    expect(posts).toHaveLength(3)
    await show('')
    await show('project', 'session-b')
    expect([delivery.unknown, pull.unknown, staging.unknown]).toEqual([undefined, undefined, undefined])
    await show('project')
    expect(pull.unknown?.body).toEqual(pr)
    expect(staging.unknown?.path).toBe('code.ts')
    expect(posts).toHaveLength(3)
    settled = true
    await act(async () => {
      await delivery.writes.retry()
      await pull.retry()
      await staging.retry()
    })
    expect(posts.slice(3)).toEqual(posts.slice(0, 3))
    expect([delivery.unknown, pull.unknown, staging.unknown]).toEqual([undefined, undefined, undefined])
    // A delayed next step of a combined press must not start a fresh operation from a departed panel.
    const closed = { writes: delivery.writes, pull, staging }
    await show('')
    await act(async () => {
      await closed.writes.push()
      await closed.pull.create(pr)
      await closed.staging.writeWhole('stage', 'changed.ts')
    })
    expect(posts).toHaveLength(6)
    await show('project')
    settled = false
    await act(async () => {
      await delivery.writes.push()
    })
    expect(delivery.ownsUnknown).toBe(true)
    const old = delivery.writes
    await show('agent')
    await act(async () => {
      delivery.writes.abandon()
    })
    await act(async () => {
      await delivery.writes.push()
    })
    await act(async () => {
      await old.retry()
      old.abandon()
    })
    expect(posts).toHaveLength(8)
    expect(delivery.unknown).toBeDefined()
    expect(delivery.ownsUnknown).toBe(true)
    await act(async () => {
      await staging.writeWhole('stage', 'private.ts')
      await pull.create(pr)
    })
    expect(staging.unknown?.path).toBe('private.ts')
    const before = posts.length
    const originalPanel = { writes: delivery.writes, pull, staging }
    snapshot.device.dataScope = 'work'
    await show('agent')
    expect([delivery.unknown, pull.unknown, staging.unknown]).toEqual([undefined, undefined, undefined])
    snapshot.device.dataScope = 'all'
    await show('project')
    expect([delivery.unknown, pull.unknown, staging.unknown]).toEqual([undefined, undefined, undefined])
    await act(async () => {
      await originalPanel.writes.retry()
      await originalPanel.pull.retry()
      await originalPanel.staging.retry()
    })
    expect(posts).toHaveLength(before)
    await act(async () => {
      await delivery.writes.push()
    })
    expect(delivery.unknown).toBeDefined()
    snapshot.device.id = 'other-device'
    await show('project')
    expect(delivery.unknown).toBeUndefined()
  } finally {
    await act(async () => root.unmount())
  }
})

it.each(['stage', 'unstage'] as const)(
  'keeps a versioned %s selection for the same device after its exact file access returns',
  async kind => {
    const snapshot = fixtureSnapshot()
    const api = fakeHostApi()
    const sends: Array<{ url: string; body: unknown }> = []
    let reply!: (error: Error) => void
    let accepted = false
    api.mockImplementation((url, options) => {
      if (options?.method !== 'POST') throw new Error('Unexpected read')
      sends.push({ url, body: options.body })
      if (sends.length === 1)
        return new Promise<never>((_resolve, reject) => {
          reply = reject
        })
      return accepted ? Promise.resolve({ lines: 1, replay: true }) : Promise.reject(new ApiTimeoutError())
    })
    const root = createRoot(document.createElement('div'))
    let staging!: ReturnType<typeof useStagingWrites>
    const Panel = ({ id, cwd }: { id: string; cwd: string }) => {
      const writes = useStagingWrites({ ...snapshot.tasks.find(t => t.id === id)!, cwd }, snapshot)
      useLayoutEffect(() => {
        staging = writes
      })
      return null
    }
    const show = async (scope: 'all' | 'files' | 'work', id = 'session-a', cwd = '/test/a') => {
      snapshot.device.dataScope = scope
      await act(async () => {
        const children = createElement(Panel, { id, cwd })
        root.render(gitShell(api, snapshot, children))
      })
    }
    const start = () => staging.writeLines(kind, 'notes.txt', { index: 'a'.repeat(40) }, { lines: new Set(['new:13']) })
    try {
      await show('all')
      await act(async () => {
        void start()
      })
      expect(staging.busy).toBe('notes.txt')
      await show('work')
      await act(async () => {
        reply(new ApiTimeoutError())
      })
      expect([staging.busy, staging.unknown, staging.note]).toEqual([undefined, undefined, undefined])
      await show('files')
      expect(staging.unknown).toBeUndefined()
      await show('all', 'session-b')
      expect(staging.unknown).toBeUndefined()
      await show('all', 'session-a', '/test/other')
      expect(staging.unknown).toBeUndefined()
      await show('all')
      expect(staging.unknown?.path).toBe('notes.txt')
      expect(staging.unknown?.body).toEqual(sends[0]?.body)
      const stale = staging
      await show('work')
      expect(staging.unknown).toBeUndefined()
      await show('all')
      accepted = true
      await act(async () => {
        await stale.retry()
        stale.abandon()
        await start()
        await staging.writeWhole('stage', 'unrelated.txt')
      })
      expect(sends).toHaveLength(1)
      expect(staging.unknown?.path).toBe('notes.txt')
      await act(async () => {
        await staging.retry()
      })
      expect(sends).toHaveLength(2)
      expect(sends[1]).toEqual(sends[0])
      expect(staging.unknown).toBeUndefined()
      accepted = false
      await act(async () => {
        await start()
      })
      const previousAccess = staging
      const scopes = snapshot.device.scopes
      snapshot.device.scopes = ['view']
      await show('all')
      expect(staging.unknown).toBeUndefined()
      snapshot.device.scopes = scopes
      await show('all')
      expect(staging.unknown).toBeUndefined()
      await act(async () => {
        await previousAccess.retry()
        await start()
      })
      expect(sends).toHaveLength(4)
      const other = staging
      await show('work')
      snapshot.device.id = 'other-device'
      await show('all')
      expect(staging.unknown).toBeUndefined()
      snapshot.device.id = 'device-1'
      await show('all')
      expect(staging.unknown).toBeUndefined()
      await act(async () => {
        await other.retry()
      })
      expect(sends).toHaveLength(4)
      await show('files')
      await act(async () => {
        await start()
      })
      expect(sends).toHaveLength(5)
      await show('all')
      expect(staging.unknown).toBeUndefined()
      await show('files')
      expect(staging.unknown?.body).toEqual(sends[4]?.body)
      await act(async () => {
        staging.abandon()
      })
      await show('work')
      await show('files')
      expect(staging.unknown).toBeUndefined()
      expect(sends).toHaveLength(5)
    } finally {
      act(() => root.unmount())
    }
  },
)

it('holds the send slot steady for <500ms while a turn-starting prompt attaches, then exposes Stop and honors window Esc Esc', () => {
  vi.useFakeTimers()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const onCancel = vi.fn()
  const renderComposer = (overrides: Record<string, unknown> = {}) => {
    act(() => {
      root.render(
        createElement(Composer, {
          textareaRef: { current: null },
          variant: 'session',
          label: '继续对话',
          placeholder: '输入消息…',
          draft: '',
          onDraft: () => {},
          pending: { requestId: 'req-prep-1', prompt: '弱网消息', sessionId: 'ses-1' },
          pendingInTranscript: false,
          outgoingInTranscript: true,
          sending: true,
          error: '',
          onRetry: () => {},
          canSend: true,
          onSubmit: () => {},
          onQueue: () => {},
          queueable: true,
          steerable: true,
          sendKey: 'enter',
          followUpDefault: 'steer',
          coarse: false,
          run: { id: 'ses-1:run-1', cancel: 'idle', onCancel },
          ...overrides,
        } as never),
      )
    })
  }
  try {
    renderComposer()
    // Under 500ms: send slot stays steady so fast acknowledgements or instant refusals never flash Stop -> Send.
    expect(container.querySelector('.stop-button')).toBeNull()
    expect(container.querySelector('.send-button')?.getAttribute('aria-label')).toBe('发送')

    // A single Escape dispatched on `.cm-content` itself bubbles to `window` and must NOT double-count as `Esc Esc`.
    const cmContent = container.querySelector<HTMLElement>('.cm-content')
    expect(cmContent).not.toBeNull()
    act(() => {
      cmContent!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onCancel).toHaveBeenCalledTimes(0)

    // Intervening non-Escape key resets the double-Escape window; two consecutive Escapes then cancel once.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      cmContent!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onCancel).toHaveBeenCalledTimes(0)

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onCancel).toHaveBeenCalledTimes(1)

    // At 500ms (matching `SendingMessage`'s `发送中…` reveal): Stop button replaces the spinning Send button.
    act(() => {
      vi.advanceTimersByTime(520)
    })
    const stopBtn = container.querySelector<HTMLButtonElement>('.stop-button')
    expect(stopBtn).not.toBeNull()
    expect(stopBtn?.getAttribute('aria-label')).toBe('停止')
    act(() => {
      stopBtn?.click()
    })
    expect(onCancel).toHaveBeenCalledTimes(2)

    // A follow-up steer/queue send during an already-running turn keeps the Send button spinner instead of Stop.
    renderComposer({
      pending: { requestId: 'req-steer-1', prompt: '补充', sessionId: 'ses-1', steer: true },
      outgoingInTranscript: false,
    })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(container.querySelector('.stop-button')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
  }
})
