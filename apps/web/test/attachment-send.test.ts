// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, AttachmentCapabilities, AttachmentRef } from '@latch-code/protocol'
import {
  clearAllAttachmentTrays,
  clearAttachmentTray,
  markAttachmentTrayReleased,
  useAttachments,
  type AttachmentDraftController,
} from '../src/hooks/useAttachments.ts'
import { useSubmission } from '../src/hooks/useSubmission.ts'
import { useDelegation } from '../src/agents/useAgentWrites.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CAPS: AttachmentCapabilities = {
  images: true,
  text: true,
  files: true,
  textBytes: 256 * 1024,
  imageBytes: 5 * 1024 * 1024,
  fileBytes: 10 * 1024 * 1024,
}

function makeSnapshot(): AppSnapshot {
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
    tasks: [],
    approvals: [],
    demo: false,
    hostName: 'Mac',
    catalog: {
      defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
      features: { attachments: true, messageIdentity: true },
      harnesses: [
        {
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
        },
      ],
      providers: [],
      workspaces: [{ id: 'default', name: 'Default', path: '/test/default' }],
      sessionFolders: true,
    },
  }
}

function stubAttachmentNetwork(onPrompt?: () => Promise<Response>) {
  let uploadSeq = 0
  const deleted: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.endsWith('/attachments/capabilities')) return Response.json({ capabilities: CAPS })
    if (method === 'DELETE' && url.includes('/attachments/')) {
      deleted.push(url)
      return Response.json({ ok: true })
    }
    if (method === 'POST' && (url.includes('/prompt') || url.endsWith('/tasks'))) {
      return onPrompt ? onPrompt() : Response.json({ sessionId: 'session-1' })
    }
    return Response.json({ ok: true })
  })
  vi.stubGlobal('fetch', fetchMock)

  // uploadAttachment uses XMLHttpRequest for upload progress.
  class FakeXHR {
    status = 0
    responseText = ''
    upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {}
    onload?: () => void
    onerror?: () => void
    onabort?: () => void
    ontimeout?: () => void
    timeout = 0
    withCredentials = false
    open() {}
    setRequestHeader() {}
    abort() {
      this.onabort?.()
    }
    send(body?: File | Blob | null) {
      const id = `${'a'.repeat(21)}${++uploadSeq}`
      const size = body?.size ?? 1
      const name = body instanceof File ? body.name : 'file.png'
      const ref: AttachmentRef = {
        id,
        name,
        mime: 'image/png',
        kind: 'image',
        size,
        sha256: 'a'.repeat(64),
      }
      queueMicrotask(() => {
        this.status = 200
        this.responseText = JSON.stringify({ attachment: ref })
        this.onload?.()
      })
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXHR)
  return { fetchMock, deleted }
}

afterEach(() => {
  clearAllAttachmentTrays(false)
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('clearing attachments synchronously when a submission is accepted', () => {
  it('clears the originating tray before refresh settles and never deletes newly added attachments or another session’s tray', async () => {
    let releaseRefresh!: () => void
    const refreshPending = new Promise<void>(resolve => {
      releaseRefresh = resolve
    })
    const { deleted } = stubAttachmentNetwork()
    const snapshot = makeSnapshot()
    let attachments!: AttachmentDraftController
    let submission!: ReturnType<typeof useSubmission>
    const preparingHistory: boolean[] = []

    function Harness({ sessionId }: { sessionId: string }) {
      submission = useSubmission({
        snapshot,
        access: { legacy: false, local: true },
        selectedId: sessionId,
        atStart: () => false,
        creating: false,
        creatorAllowed: false,
        select: () => {},
        refresh: () => refreshPending,
        onSent: (_id, sent, { consumedDraft }) => {
          if (consumedDraft && !sent.pluginCreation) clearAttachmentTray(sent.sessionId ? `session:${sent.sessionId}` : 'new')
        },
      })
      attachments = useAttachments({
        enabled: true,
        sessionId,
        trayKey: `session:${sessionId}`,
        selection: { harnessId: 'standard' },
        locked: submission.sending || submission.pending !== null,
      })
      preparingHistory.push(attachments.preparing)
      return null
    }

    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'session-1' }))
      })
      // Upload an image into session-1 and type draft text.
      await act(async () => {
        attachments.add([new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })])
        submission.setDraft('看看截图')
      })
      expect(attachments.items).toHaveLength(1)
      expect(attachments.items[0]!.status).toBe('ready')

      // wait() on already-ready uploads does not flip preparing true.
      preparingHistory.length = 0
      let ids: string[] | undefined
      await act(async () => {
        ids = await attachments.wait()
      })
      expect(ids).toEqual([`${'a'.repeat(21)}1`])
      expect(preparingHistory).not.toContain(true)

      // Start submit: POST completes immediately, refresh() stays pending.
      let submitPromise!: Promise<boolean>
      await act(async () => {
        submitPromise = submission.submit(undefined, undefined, undefined, ids)
        await Promise.resolve()
        await Promise.resolve()
      })

      // While refresh() is STILL pending, both draft and attachments are already cleared together (never attachment alone).
      expect(submission.readDraft()).toBe('')
      expect(submission.pending).toBeNull()
      expect(submission.sending).toBe(false)
      expect(attachments.items).toHaveLength(0)
      // Published clear must NOT DELETE the accepted upload from Host.
      expect(deleted).toEqual([])

      // A new attachment added while refresh() is still running must survive refresh() settling.
      await act(async () => {
        attachments.add([new File([new Uint8Array([4, 5, 6])], 'next.png', { type: 'image/png' })])
      })
      expect(attachments.items.map(item => item.file.name)).toEqual(['next.png'])

      await act(async () => {
        releaseRefresh()
        expect(await submitPromise).toBe(true)
      })
      expect(attachments.items.map(item => item.file.name)).toEqual(['next.png'])
    } finally {
      act(() => root.unmount())
    }
  })

  it('clears and marks only the originating session tray when the user switches sessions mid-flight', async () => {
    let releasePrompt!: (response: Response) => void
    const promptPromise = new Promise<Response>(resolve => {
      releasePrompt = resolve
    })
    stubAttachmentNetwork(() => promptPromise)
    const snapshot = makeSnapshot()
    let attachments!: AttachmentDraftController
    let submission!: ReturnType<typeof useSubmission>

    function Harness({ sessionId }: { sessionId: string }) {
      submission = useSubmission({
        snapshot,
        access: { legacy: false, local: true },
        selectedId: sessionId,
        atStart: () => false,
        creating: false,
        creatorAllowed: false,
        select: () => {},
        refresh: async () => {},
        onSent: (_id, sent, { consumedDraft }) => {
          if (consumedDraft && !sent.pluginCreation) clearAttachmentTray(sent.sessionId ? `session:${sent.sessionId}` : 'new')
        },
        onReleased: sent => {
          if (!sent.pluginCreation) markAttachmentTrayReleased(sent.sessionId ? `session:${sent.sessionId}` : 'new', '已释放')
        },
      })
      attachments = useAttachments({
        enabled: true,
        sessionId,
        trayKey: `session:${sessionId}`,
        selection: { harnessId: 'standard' },
        locked: submission.sending || submission.pending !== null,
      })
      return null
    }

    const root = createRoot(document.createElement('div'))
    try {
      // Seed session-2 with its own unsent draft attachment first.
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'session-2' }))
      })
      await act(async () => {
        attachments.add([new File([new Uint8Array([9])], 'keep-in-s2.png', { type: 'image/png' })])
      })
      expect(attachments.items.map(item => item.file.name)).toEqual(['keep-in-s2.png'])

      // Switch to session-1, attach a file, and send.
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'session-1' }))
      })
      await act(async () => {
        attachments.add([new File([new Uint8Array([7])], 'send-in-s1.png', { type: 'image/png' })])
        submission.setDraft('发给会话 1')
      })
      const ids = await act(async () => attachments.wait())
      let submitPromise!: Promise<boolean>
      await act(async () => {
        submitPromise = submission.submit(undefined, undefined, undefined, ids)
      })

      // Switch to session-2 while session-1's POST is still in flight.
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'session-2' }))
      })
      expect(attachments.items.map(item => item.file.name)).toEqual(['keep-in-s2.png'])

      // Session-1's POST succeeds: session-2's attachment stays intact, session-1's tray is cleared.
      await act(async () => {
        releasePrompt(Response.json({ sessionId: 'session-1' }))
        expect(await submitPromise).toBe(true)
      })
      expect(attachments.items.map(item => item.file.name)).toEqual(['keep-in-s2.png'])

      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'session-1' }))
      })
      expect(attachments.items).toHaveLength(0)

      // markAttachmentTrayReleased also targets only the specified tray.
      act(() => {
        markAttachmentTrayReleased('session:session-2', '已释放')
      })
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'session-2' }))
      })
      expect(attachments.items[0]!.status).toBe('refused')
      expect(attachments.items[0]!.error).toBe('已释放')
    } finally {
      act(() => root.unmount())
    }
  })

  it('clears a personal agent topic tray and draft via onAccepted before refresh settles', async () => {
    let releaseRefresh!: () => void
    const refreshPending = new Promise<void>(resolve => {
      releaseRefresh = resolve
    })
    stubAttachmentNetwork()
    const snapshot = makeSnapshot()
    let attachments!: AttachmentDraftController
    let delegation!: ReturnType<typeof useDelegation>
    let draftCleared = false

    function Harness() {
      delegation = useDelegation(snapshot, () => refreshPending)
      attachments = useAttachments({
        enabled: true,
        trayKey: 'topic:agent-1',
        selection: { harnessId: 'standard' },
        locked: delegation.sending || delegation.pending !== null,
      })
      return null
    }

    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => {
        root.render(createElement(Harness))
      })
      await act(async () => {
        attachments.add([new File([new Uint8Array([1, 2])], 'topic.png', { type: 'image/png' })])
      })
      expect(attachments.items).toHaveLength(1)

      let startPromise!: Promise<string | undefined>
      await act(async () => {
        startPromise = delegation.start({ customAgentId: 'agent-1', prompt: '你好', attachmentIds: ['att-1'] }, sessionId => {
          if (sessionId) draftCleared = true
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      // Before refresh() resolves, pending is cleared alongside both topic attachments and draft.
      expect(delegation.pending).toBeNull()
      expect(attachments.items).toHaveLength(0)
      expect(draftCleared).toBe(true)

      await act(async () => {
        releaseRefresh()
        expect(await startPromise).toBe('session-1')
      })
    } finally {
      act(() => root.unmount())
    }
  })
})
