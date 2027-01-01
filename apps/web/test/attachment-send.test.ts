// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, AttachmentCapabilities, AttachmentRef } from '@latch-code/protocol'
import * as client from '../src/core/api.ts'
import { AttachmentDrafts } from '../src/composer/AttachmentDrafts.tsx'
import { draftFigures } from '../src/composer/imageReferences.ts'
import { QueueEditForm } from '../src/composer/QueueEditForm.tsx'
import { OnStage } from '../src/shell/OnStage.tsx'
import {
  clearAllAttachmentTrays,
  clearAttachmentTray,
  discardAttachmentTray,
  markAttachmentTrayReleased,
  useAttachments,
  type AttachmentDraftController,
} from '../src/hooks/useAttachments.ts'
import { useSubmission } from '../src/hooks/useSubmission.ts'
import { useDelegation } from '../src/agents/useAgentWrites.ts'
import { SendingMessage } from '../src/components/SendingMessage.tsx'
import { MessageAttachments } from '../src/components/MessageAttachments.tsx'
import { FileSession } from '../src/components/FileChip.tsx'
import { FileOpenContext } from '../src/preview/fileContext.ts'
import {
  acquireDraftFilePreview,
  bindMediaAuthority,
  markImageLoaded,
  peekLocalAttachmentPreview,
  peekLocalAttachmentRef,
  resetMediaCaches,
} from '../src/preview/mediaCache.ts'

// The page's own Host as it is, in a copy a test can spy on: the real one is frozen.
vi.mock('../src/core/api.ts', async original => {
  const real = await original<typeof import('../src/core/api.ts')>()
  return { ...real, pageApi: Object.assign(((path, options) => real.pageApi(path, options)) as client.HostApi, real.pageApi) }
})
const api = client.pageApi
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

function stubAttachmentNetwork(onPrompt?: () => Promise<Response>, capabilities: AttachmentCapabilities = CAPS) {
  let uploadSeq = 0
  const deleted: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.endsWith('/attachments/capabilities')) return Response.json({ capabilities })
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
  resetMediaCaches()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('large attachment drafts', () => {
  const caps: AttachmentCapabilities = { ...CAPS, fileBytes: 50 * 1024 ** 2, largeFiles: true }
  const video: AttachmentRef = {
    id: 'v'.repeat(22),
    name: 'screen.MOV',
    size: 2 * 1024 ** 3,
    mime: 'video/quicktime',
    kind: 'file',
    sha256: 'a'.repeat(64),
  }
  const mount = async () => {
    const container = document.createElement('div')
    const root = createRoot(container)
    let controller!: AttachmentDraftController
    function Draft() {
      controller = useAttachments({ enabled: true, selection: { harnessId: 'standard' }, locked: false, trayKey: 'large' })
      return createElement(AttachmentDrafts, { controller, locked: false, onRestore: () => false })
    }
    await act(async () => root.render(createElement(Draft)))
    return { container, root, draft: () => controller }
  }

  it('reuses the Host copy without fetching its bytes or opening a media player', async () => {
    const { fetchMock } = stubAttachmentNetwork(undefined, caps)
    const { root, draft, container } = await mount()
    try {
      fetchMock.mockClear().mockResolvedValueOnce(Response.json({ attachment: video }))
      await act(async () => draft().reuse([{ ...video, id: 's'.repeat(22) }]))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(draft().readyIds()).toEqual([video.id])
      expect(draft().items[0]!.file.size).toBe(0)
      expect(container.querySelector('.attachment-tile-ext')?.textContent).toBe('2 GB')
      expect(container.querySelector('video, img, button.attachment-tile-face')).toBeNull()
      expect(peekLocalAttachmentPreview(api, video.id, video.sha256)).toBeUndefined()
    } finally {
      act(() => root.unmount())
    }
  })

  it('keeps parts for confirmation and retry, then releases only removed or discarded uploads, including late starts', async () => {
    const { deleted } = stubAttachmentNetwork(undefined, caps)
    const { root, draft, container } = await mount()
    const file = new File([], video.name, { type: video.mime })
    Object.defineProperty(file, 'size', { value: video.size })
    const ids = ['u'.repeat(22), 'w'.repeat(22), 'z'.repeat(22)]
    const upload = vi.spyOn(api, 'uploadAttachment')
    try {
      let deliver!: (id: string) => void
      upload
        .mockImplementationOnce(async (_, __, options) => {
          options!.onUploadId!(ids[0]!)
          throw new client.ApiError(409, 'attachment-secret', 'review')
        })
        .mockImplementationOnce(async (_, __, options) => {
          options!.onUploadId!(ids[0]!)
          throw new TypeError('network')
        })
        .mockImplementationOnce(async (_, __, options) => {
          options!.onUploadId!(ids[1]!)
          throw new TypeError('network')
        })
        .mockImplementationOnce(
          (_, __, options) =>
            new Promise((_, reject) => {
              deliver = id => {
                options!.onUploadId!(id)
                reject(new Error('cancelled'))
              }
            }),
        )
      await act(async () => draft().add([file]))
      expect(draft().items[0]!.status).toBe('confirm')
      const key = draft().items[0]!.key
      await act(async () => draft().retry(key, true))
      expect(draft().items[0]!.status).toBe('failed')
      expect(upload.mock.calls[1]![1].requestId).toBe(upload.mock.calls[0]![1].requestId)
      expect(deleted).toEqual([])
      await act(async () => draft().remove(key))
      expect(deleted).toEqual([`/link/api/attachments/uploads/${ids[0]}`])
      await act(async () => draft().add([file, file]))
      expect(container.querySelector('video')).toBeNull()
      await act(async () => discardAttachmentTray(api, 'large'))
      await act(async () => deliver(ids[2]!))
      expect(deleted).toEqual(ids.map(id => `/link/api/attachments/uploads/${id}`))
      expect(draft().items).toHaveLength(0)
    } finally {
      upload.mockRestore()
      act(() => root.unmount())
    }
  })
})

describe('files added to a queued message being edited', () => {
  const mount = async (away = false) => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const form = createElement(QueueEditForm, {
      sessionId: 'session-1',
      itemId: 'item-1',
      position: 1,
      stale: false,
      original: { text: '接着看看', attachments: [], contentRevision: 0 },
      selection: { harnessId: 'standard' },
      allowAttachments: true,
      writable: true,
      online: true,
      sendKey: 'enter',
      coarse: false,
      onClose: () => {},
      onChanged: async () => {},
    })
    const draw = (off: boolean) => act(async () => root.render(createElement(OnStage, { away: off, children: form })))
    await draw(away)
    return {
      draw,
      tiles: () => [...container.querySelectorAll('.attachment-draft')].map(tile => tile.getAttribute('data-state')),
      add: async (name: string) => {
        const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
        const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type: 'image/png' })
        Object.defineProperty(input, 'files', { configurable: true, value: [file] })
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }))
          await new Promise(resolve => setTimeout(resolve, 0))
        })
      },
      save: () => act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()),
      close: () => act(async () => root.unmount()),
      dispose: () => container.remove(),
    }
  }

  it('keeps them while their computer is off the stage, and releases them on the Host once the edit is left', async () => {
    const { deleted } = stubAttachmentNetwork()
    const edit = await mount()
    try {
      await edit.add('note.png')
      expect(edit.tiles()).toEqual(['ready'])
      await edit.draw(true)
      await edit.draw(false)
      expect(edit.tiles()).toEqual(['ready'])
      expect(deleted).toEqual([])
      await edit.close()
      expect(deleted).toEqual([`/link/api/attachments/${'a'.repeat(21)}1`])
    } finally {
      edit.dispose()
    }
  })

  it('leaves them to the Host when the edit is left while its save is on its way', async () => {
    const { deleted, fetchMock } = stubAttachmentNetwork()
    const edit = await mount()
    try {
      await edit.add('note.png')
      fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}))
      await edit.save()
      expect(fetchMock.mock.lastCall![1]).toMatchObject({ method: 'PATCH' })
      await edit.close()
      expect(deleted).toEqual([])
    } finally {
      edit.dispose()
    }
  })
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
          if (consumedDraft && !sent.pluginCreation) clearAttachmentTray(api, sent.sessionId ? `session:${sent.sessionId}` : 'new')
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

  it('sends a command of its own while a run goes on without touching the draft or its attachments', async () => {
    const bodies: unknown[] = []
    stubAttachmentNetwork()
    const network = fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/prompt')) bodies.push(JSON.parse(String(init?.body)))
      return network(input, init)
    })
    let attachments!: AttachmentDraftController
    let submission!: ReturnType<typeof useSubmission>
    function Harness() {
      submission = useSubmission({
        snapshot: makeSnapshot(),
        access: { legacy: false, local: true },
        selectedId: 'session-1',
        atStart: () => false,
        creating: false,
        creatorAllowed: false,
        select: () => {},
        refresh: async () => {},
        onSent: (_id, sent, { consumedDraft }) => {
          if (consumedDraft) clearAttachmentTray(api, `session:${sent.sessionId}`)
        },
      })
      attachments = useAttachments({
        enabled: true,
        sessionId: 'session-1',
        trayKey: 'session:session-1',
        selection: { harnessId: 'standard' },
        locked: submission.sending,
      })
      return null
    }
    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => root.render(createElement(Harness)))
      await act(async () => {
        attachments.add([new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' })])
        submission.setDraft('还没写完')
      })
      await act(async () => {
        expect(await submission.send({ prompt: '/goal pause' }, 'steer')).toBe(true)
      })
      expect(bodies).toEqual([{ requestId: expect.any(String), prompt: '/goal pause', steer: true }])
      expect(submission.readDraft()).toBe('还没写完')
      expect(attachments.items.map(item => item.file.name)).toEqual(['shot.png'])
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
          if (consumedDraft && !sent.pluginCreation) clearAttachmentTray(api, sent.sessionId ? `session:${sent.sessionId}` : 'new')
        },
        onReleased: sent => {
          if (!sent.pluginCreation) markAttachmentTrayReleased(api, sent.sessionId ? `session:${sent.sessionId}` : 'new', '已释放')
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
        markAttachmentTrayReleased(api, 'session:session-2', '已释放')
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

describe('rendering attachment tiles immediately during send and across confirmation', () => {
  it('draws image tiles immediately while sending (including image-only sends) and holds the decoded preview across Host handle resolution', async () => {
    let releasePrompt!: (response: Response) => void
    const promptPending = new Promise<Response>(resolve => {
      releasePrompt = resolve
    })
    let releaseResolve!: (response: Response) => void
    const resolvePending = new Promise<Response>(resolve => {
      releaseResolve = resolve
    })

    const { fetchMock } = stubAttachmentNetwork(() => promptPending)
    const baseFetch = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/attachments/resolve') || /\/attachments\/[^/]+\/resolve$/u.test(url)) return resolvePending
      return baseFetch(input, init)
    })

    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:http://localhost:3000/preview-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {
      revokedUrls.push(url)
    })

    const snapshot = makeSnapshot()
    let attachments!: AttachmentDraftController
    let submission!: ReturnType<typeof useSubmission>

    function Harness({ confirmed }: { confirmed?: AttachmentRef[] }) {
      submission = useSubmission({
        snapshot,
        access: { legacy: false, local: true },
        selectedId: 'session-1',
        atStart: () => false,
        creating: false,
        creatorAllowed: false,
        select: () => {},
        refresh: async () => {},
        onSent: (_id, sent, { consumedDraft }) => {
          if (consumedDraft && !sent.pluginCreation) clearAttachmentTray(api, sent.sessionId ? `session:${sent.sessionId}` : 'new')
        },
      })
      attachments = useAttachments({
        enabled: true,
        sessionId: 'session-1',
        trayKey: 'session:session-1',
        selection: { harnessId: 'standard' },
        locked: submission.sending || submission.pending !== null,
      })
      if (confirmed) {
        return createElement(
          FileOpenContext.Provider,
          { value: () => {} },
          createElement(
            FileSession.Provider,
            { value: { id: 'session-1' } },
            createElement(MessageAttachments, { attachments: confirmed }),
          ),
        )
      }
      return submission.sendingMessage ? createElement(SendingMessage, { view: submission.sendingMessage }) : null
    }

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(Harness))
      })

      const file = new File([new Uint8Array([1, 2, 3, 4])], 'diagram.png', { type: 'image/png' })
      // DraftAttachmentCard acquires and decodes the local object URL before send.
      const draftUrl = acquireDraftFilePreview(file)!
      expect(draftUrl).toBe('blob:http://localhost:3000/preview-1')
      markImageLoaded(draftUrl)

      await act(async () => {
        attachments.add([file])
      })
      expect(attachments.items).toHaveLength(1)
      const uploadedRef = attachments.items[0]!.ref!
      expect(peekLocalAttachmentPreview(api, uploadedRef.id, uploadedRef.sha256)).toBe(draftUrl)

      // Send an image-only message (empty prompt): while POST is still in flight, the image tile renders directly with no count text or skeleton.
      const ids = await act(async () => attachments.wait())
      let submitPromise!: Promise<boolean>
      await act(async () => {
        submitPromise = submission.submit(undefined, undefined, undefined, ids)
      })

      expect(submission.sendingMessage?.state).toBe('sending')
      expect(submission.sendingMessage?.attachments).toEqual([uploadedRef])
      expect(container.querySelector('.sending-attachments')).toBeNull()
      expect(container.querySelector('.attachment-tile-skeleton')).toBeNull()
      const sendingImg = container.querySelector<HTMLImageElement>('.sending-message .message-attachments img')
      expect(sendingImg?.getAttribute('src')).toBe(draftUrl)
      expect(sendingImg?.hasAttribute('data-loaded')).toBe(true)
      expect(sendingImg?.hasAttribute('data-instant')).toBe(true)

      // Host confirms the submission; tray clears without revoking the bound preview URL.
      await act(async () => {
        releasePrompt(Response.json({ sessionId: 'session-1' }))
        expect(await submitPromise).toBe(true)
      })
      expect(revokedUrls).toEqual([])

      // Confirmed MessageAttachments mounts in Transcript before /attachments/resolve answers: Frame 0 still draws draftUrl with no skeleton.
      await act(async () => {
        root.render(createElement(Harness, { confirmed: [{ ...uploadedRef, width: 640, height: 480 }] }))
      })
      expect(container.querySelector('.attachment-tile-skeleton')).toBeNull()
      const initialConfirmedImg = container.querySelector<HTMLImageElement>('.message-attachments img')
      expect(initialConfirmedImg?.getAttribute('src')).toBe(draftUrl)
      expect(initialConfirmedImg?.hasAttribute('data-loaded')).toBe(true)

      // Once /attachments/resolve answers with a Host handle, placeholder keeps draftUrl visible behind <img> until the Host URL loads.
      const handle = 'H'.repeat(22)
      await act(async () => {
        releaseResolve(
          Response.json({
            file: {
              handle,
              name: uploadedRef.name,
              root: 'attachment',
              path: uploadedRef.name,
              ext: 'png',
              kind: 'image',
              mime: 'image/png',
              size: uploadedRef.size,
              mtime: 0,
              etag: `"${uploadedRef.sha256.slice(0, 32)}"`,
              limit: uploadedRef.size,
              secret: false,
              source: 'attachment',
              attachmentId: uploadedRef.id,
              width: 640,
              height: 480,
              actions: { preview: true, download: true, reveal: false, quicklook: false, open: false },
            },
          }),
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      const hostUrl = `/link/api/attachments/${handle}/content`
      const loadingHostImg = container.querySelector<HTMLImageElement>('.message-attachments img')
      expect(loadingHostImg?.getAttribute('src')).toBe(hostUrl)
      expect(loadingHostImg?.hasAttribute('data-instant')).toBe(true)
      expect(container.querySelector('.attachment-tile-skeleton')).toBeNull()
      const placeholder = container.querySelector<HTMLElement>('.attachment-tile-placeholder')
      expect(placeholder?.style.backgroundImage).toContain(draftUrl)

      // Firing load on the Host image retires the placeholder cleanly.
      await act(async () => {
        loadingHostImg!.dispatchEvent(new Event('load'))
      })
      expect(container.querySelector('.attachment-tile-placeholder')).toBeNull()
      expect(loadingHostImg?.hasAttribute('data-loaded')).toBe(true)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('falls back to the count line after a reload when attachment metadata is absent, and revokes previews on discard or authority change', async () => {
    stubAttachmentNetwork()
    const revokedUrls: string[] = []
    let seq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:http://localhost:3000/local-${++seq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {
      revokedUrls.push(url)
    })

    bindMediaAuthority('host-a:device-1')
    let attachments!: AttachmentDraftController
    function DraftOnly() {
      attachments = useAttachments({
        enabled: true,
        sessionId: 'session-a',
        trayKey: 'session:session-a',
        selection: { harnessId: 'standard' },
        locked: false,
      })
      return null
    }

    const container = document.createElement('div')
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(DraftOnly))
      })
      const first = new File([new Uint8Array([1, 2])], 'first.png', { type: 'image/png' })
      const second = new File([new Uint8Array([3, 4])], 'second.png', { type: 'image/png' })
      await act(async () => {
        attachments.add([first, second])
      })
      const firstRef = attachments.items[0]!.ref!
      const secondRef = attachments.items[1]!.ref!
      const firstUrl = peekLocalAttachmentPreview(api, firstRef.id, firstRef.sha256)!
      const secondUrl = peekLocalAttachmentPreview(api, secondRef.id, secondRef.sha256)!
      expect(firstUrl).toContain('blob:')
      expect(secondUrl).toContain('blob:')

      // Removing an unsent draft revokes its object URL immediately.
      await act(async () => {
        attachments.remove(attachments.items[0]!.key)
      })
      expect(peekLocalAttachmentRef(api, firstRef.id)).toBeUndefined()
      expect(revokedUrls).toContain(firstUrl)

      // Discarding the tray or switching authority revokes remaining previews.
      act(() => {
        discardAttachmentTray(api, 'session:session-a')
      })
      expect(peekLocalAttachmentRef(api, secondRef.id)).toBeUndefined()
      expect(revokedUrls).toContain(secondUrl)

      // An unconfirmed submission restored from localStorage after a reload (only attachmentIds known) still displays the count fallback.
      await act(async () => {
        root.render(
          createElement(SendingMessage, {
            view: {
              submission: {
                requestId: 'reloaded-req',
                prompt: '',
                sessionId: 'session-a',
                attachmentIds: ['A'.repeat(22), 'B'.repeat(22)],
              },
              sessionId: 'session-a',
              state: 'unknown',
              startedAt: Date.now(),
            },
          }),
        )
      })
      expect(container.querySelector('.sending-attachments')?.textContent).toContain('2')
      bindMediaAuthority('host-b:device-2')
    } finally {
      act(() => root.unmount())
    }
  })

  it('marks figure buttons as referenced or shifted only when bound and preserves editor focus on primary press', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const imageRef = (id: string): AttachmentRef => ({
      id,
      name: 'ui.png',
      kind: 'image',
      size: 4,
      sha256: 'deadbeef',
      mime: 'image/png',
    })
    const makeController = (items: AttachmentDraftController['items']): AttachmentDraftController => ({
      items,
      lastFigure: 2,
      releaseFigures: () => {},
      bindFigures: () => true,
      canAdd: true,
      trayKey: 'test-figures',
      caps: CAPS,
      checking: false,
      note: '',
      noteDetail: '',
      explain: () => {},
      heldBack: undefined,
      error: '',
      dismissError: undefined,
      preparing: false,
      add: () => {},
      reuse: () => {},
      remove: () => {},
      replace: () => false,
      retry: () => {},
      markReleased: () => {},
      readyIds: () => [],
      wait: async () => [],
      cancel: () => {},
      clear: () => {},
      setError: () => {},
    })
    const first = {
      key: 'img-1',
      requestId: 'req-1',
      ref: imageRef('A'.repeat(22)),
      status: 'ready' as const,
      file: new File([], 'ui.png', { type: 'image/png' }),
      progress: 1,
      figure: 1,
      figureBound: false,
    }
    const second = {
      key: 'img-2',
      requestId: 'req-2',
      ref: imageRef('B'.repeat(22)),
      status: 'ready' as const,
      file: new File([], 'ui\u202e.png', { type: 'image/png' }),
      progress: 1,
      figure: 2,
      figureBound: false,
    }
    try {
      // Unbound pasted tokens must not falsely highlight unbound tiles as referenced.
      const pasted = '旧稿【图 2 · 随附第 2 张】'
      const unboundCtrl = makeController([first, second])
      await act(async () => {
        root.render(
          createElement(AttachmentDrafts, {
            controller: unboundCtrl,
            locked: false,
            figures: draftFigures(pasted, unboundCtrl),
            draft: pasted,
            onRestore: () => true,
          }),
        )
      })
      const unboundButtons = [...container.querySelectorAll<HTMLButtonElement>('.attachment-figure')]
      expect(unboundButtons).toHaveLength(2)
      expect(unboundButtons[1]!.hasAttribute('data-referenced')).toBe(false)
      expect([...container.querySelectorAll('.attachment-figure-index')].map(node => node.textContent)).toEqual(['1', '2'])

      // Once bound, an in-place figure shows referenced, and removing the preceding image marks it shifted.
      const boundCtrl = makeController([first, { ...second, figureBound: true }])
      await act(async () => {
        root.render(
          createElement(AttachmentDrafts, {
            controller: boundCtrl,
            locked: false,
            figures: draftFigures(pasted, boundCtrl),
            draft: pasted,
            onRestore: () => true,
          }),
        )
      })
      const referencedBtn = container.querySelectorAll<HTMLButtonElement>('.attachment-figure')[1]!
      expect(referencedBtn.hasAttribute('data-referenced')).toBe(true)
      expect(referencedBtn.hasAttribute('data-shifted')).toBe(false)

      const primaryDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      referencedBtn.dispatchEvent(primaryDown)
      expect(primaryDown.defaultPrevented).toBe(true)
      const contextDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })
      referencedBtn.dispatchEvent(contextDown)
      expect(contextDown.defaultPrevented).toBe(false)

      const shiftedCtrl = makeController([{ ...second, figureBound: true }])
      await act(async () => {
        root.render(
          createElement(AttachmentDrafts, {
            controller: shiftedCtrl,
            locked: true,
            figures: draftFigures(pasted, shiftedCtrl),
            draft: pasted,
            onRestore: () => true,
          }),
        )
      })
      const shiftedBtn = container.querySelector<HTMLButtonElement>('.attachment-figure')!
      expect(shiftedBtn.hasAttribute('data-referenced')).toBe(true)
      expect(shiftedBtn.hasAttribute('data-shifted')).toBe(true)
      const lockedDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      shiftedBtn.dispatchEvent(lockedDown)
      expect(lockedDown.defaultPrevented).toBe(false)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})
