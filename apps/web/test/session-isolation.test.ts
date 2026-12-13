// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, HarnessInfo, HostCatalog } from '@latch-code/protocol'
import { useSubmission } from '../src/hooks/useSubmission.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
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
