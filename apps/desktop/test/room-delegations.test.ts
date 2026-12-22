import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

type ComputerResult = { ok: boolean; error?: string; message?: string }
type RoomHandler = ((event: unknown, action: string, roomId: string, input: unknown) => Promise<ComputerResult>) & {
  refresh(roomId: string, messageId: string, current?: () => boolean): Promise<ComputerResult>
}

const { createRoomDelegationHandler, followRoomDelegations } = createRequire(import.meta.url)('../src/room-delegations.cjs') as {
  createRoomDelegationHandler(options: Record<string, unknown>): RoomHandler
  followRoomDelegations(handler: Pick<RoomHandler, 'refresh'>, options: Record<string, unknown>): { soon(): void; stop(): void }
}

const roomId = 'rm_' + 'A'.repeat(22)
const msgA = 'rmsg_' + 'B'.repeat(16)
const msgB = 'rmsg_' + 'C'.repeat(16)
const hostA = 'a'.repeat(52)
const hostB = 'b'.repeat(52)
const devA = 'dev_' + 'D'.repeat(22)
const devB = 'dev_' + 'E'.repeat(22)
const customAgentA = 'agt_00000000-0000-4000-8000-000000000001'
const remoteAgentA = 'agt_00000000-0000-4000-8000-000000000002'
const customAgentB = 'agt_00000000-0000-4000-8000-000000000003'
const remoteAgentB = 'agt_00000000-0000-4000-8000-000000000004'
const dispatchA = '00000000-0000-4000-8000-000000000011'
const dispatchB = '00000000-0000-4000-8000-000000000012'
const mentionA = '00000000-0000-4000-8000-000000000021'
const mentionB = '00000000-0000-4000-8000-000000000022'
const promptText = '@SSH后端 @GPU评测 各自核对构建并报告结果'
const when = Date.parse('2026-12-18T12:00:00Z')

function setup() {
  const frame = { senderFrame: {} }
  const messages: Record<
    string,
    {
      dispatchId: string
      promptText: string
      message: {
        id: string
        at: string
        author: { kind: 'agent'; agentId: string; agentName: string }
        remote: Record<string, unknown>
      }
    }
  > = {
    [msgA]: {
      dispatchId: dispatchA,
      promptText,
      message: {
        id: msgA,
        at: new Date(when).toISOString(),
        author: { kind: 'agent', agentId: customAgentA, agentName: 'SSH后端' },
        remote: { customAgentId: customAgentA, hostId: hostA, agentId: remoteAgentA, revision: 1, status: 'prepared' },
      },
    },
    [msgB]: {
      dispatchId: dispatchB,
      promptText,
      message: {
        id: msgB,
        at: new Date(when).toISOString(),
        author: { kind: 'agent', agentId: customAgentB, agentName: 'GPU评测' },
        remote: { customAgentId: customAgentB, hostId: hostB, agentId: remoteAgentB, revision: 1, status: 'prepared' },
      },
    },
  }

  const localRequest = vi.fn(async (method: string, path: string, body?: Record<string, unknown>) => {
    if (path === '/link/api/agent-rooms/remote-turns') {
      const turns = Object.values(messages)
        .filter(e => e.message.remote.deviceId && ['unknown', 'running', 'waiting-approval'].includes(String(e.message.remote.status)))
        .map(e => ({ roomId, messageId: e.message.id }))
      return { status: 200, json: { turns } }
    }
    const id = path.includes(msgA) ? msgA : msgB
    const entry = messages[id]!
    if (method === 'PATCH') {
      expect(body?.baseRevision).toBe(entry.message.remote.revision)
      const { baseRevision, ...fields } = body!
      entry.message.remote = { ...entry.message.remote, ...fields, revision: Number(baseRevision) + 1 }
      return { status: 200, json: { message: structuredClone(entry.message) } }
    }
    return { status: 200, json: structuredClone(entry) }
  })

  const makeProxy = (hostId: string, deviceId: string, agentId: string, agentName: string, dispatchId: string, mentionId: string) => {
    const snapshot = {
      host: { hostId },
      device: { id: deviceId, dataScope: 'all', scopes: ['view', 'run'] },
      catalog: { features: { agentWorkComputer: true, agentMentionLookup: true, agentDelivery: true } },
      customAgents: [{ id: agentId, name: agentName, available: true }],
    }
    const state = { online: true, accepted: false, status: 'running' as string }
    const probe = vi.fn(async () => (state.online ? { state: 'online', snapshot } : { state: 'offline' }))
    const handle = vi.fn(async (req: Request) => {
      const url = new URL(req.url)
      expect(url.hostname).toBe('h-' + hostId)
      const payload = {
        id: mentionId,
        requestId: dispatchId,
        initiator: 'person',
        targetAgentId: agentId,
        text: promptText,
        status: state.status,
        targetSessionId: `ses-${hostId.slice(0, 4)}`,
        targetMessageId: `msg-${hostId.slice(0, 4)}`,
        ...(state.status === 'completed' ? { reply: { messageId: `rep-${hostId.slice(0, 4)}` } } : {}),
      }
      if (req.method === 'GET') {
        expect(url.pathname).toBe('/link/api/agent-deliveries/by-request/' + dispatchId)
        return state.accepted ? Response.json(payload) : Response.json({ error: 'agent-mention-missing' }, { status: 404 })
      }
      expect(url.pathname + url.search).toBe('/link/api/agent-deliveries?receipt=reference')
      expect(await req.json()).toEqual({ requestId: dispatchId, target: { kind: 'agent', customAgentId: agentId }, text: promptText })
      state.accepted = true
      return Response.json(payload)
    })
    return { state, proxy: { probe, handle, deviceId: () => deviceId } }
  }

  const pA = makeProxy(hostA, devA, remoteAgentA, 'SSH 后端', dispatchA, mentionA)
  const pB = makeProxy(hostB, devB, remoteAgentB, 'GPU 评测', dispatchB, mentionB)
  const proxies = new Map([
    [hostA, pA.proxy],
    [hostB, pB.proxy],
  ])

  const confirm = vi.fn(async (_payload: unknown) => true)
  const senderOf = vi.fn(() => ({ kind: 'full' }))
  const gestureOf = vi.fn(() => true)
  const openSession = vi.fn(async () => ({ ok: true }))
  const handler = createRoomDelegationHandler({
    senderOf,
    gestureOf,
    localRequest,
    proxyFor: (h: string) => proxies.get(h),
    confirm,
    openSession,
    now: () => when,
  })
  return { frame, messages, localRequest, pA, pB, confirm, senderOf, gestureOf, openSession, handler }
}

describe('desktop room-delegations (cross-machine & SSH orchestration)', () => {
  it('dispatches a multi-computer batch with ONE confirmation, persists bounded receipts, follows in background, and opens verified turns', async () => {
    const s = setup()
    const res = await s.handler(s.frame, 'dispatch', roomId, [msgA, msgB])
    expect(res).toEqual({ ok: true })
    // ONE unified confirmation dialog listing both target computers!
    expect(s.confirm).toHaveBeenCalledTimes(1)
    expect(s.confirm.mock.calls[0]?.[0]).toMatchObject({
      text: promptText,
      targets: [
        { hostId: hostA, agentId: remoteAgentA, agentName: 'SSH 后端' },
        { hostId: hostB, agentId: remoteAgentB, agentName: 'GPU 评测' },
      ],
    })
    expect(s.messages[msgA]!.message.remote).toMatchObject({
      status: 'running',
      deviceId: devA,
      mentionId: mentionA,
      sessionId: 'ses-aaaa',
    })
    expect(s.messages[msgB]!.message.remote).toMatchObject({
      status: 'running',
      deviceId: devB,
      mentionId: mentionB,
      sessionId: 'ses-bbbb',
    })

    // Background follower polls `/link/api/agent-rooms/remote-turns` and advances completed receipts!
    s.pA.state.status = 'completed'
    s.pB.state.status = 'waiting-approval'
    const timers: Array<() => void> = []
    const follower = followRoomDelegations(s.handler, {
      localRequest: s.localRequest,
      everyMs: 15_000,
      setTimer: (fn: () => void) => {
        timers.push(fn)
        return timers.length
      },
      clearTimer: () => {},
    })
    timers.shift()?.()
    await vi.waitFor(() => {
      expect(s.messages[msgA]!.message.remote.status).toBe('completed')
      expect(s.messages[msgB]!.message.remote.status).toBe('waiting-approval')
    })
    follower.stop()

    // Opening verified completed turn navigates straight to hostA's session & reply anchor!
    expect(await s.handler(s.frame, 'open', roomId, msgA)).toEqual({ ok: true })
    expect(s.openSession).toHaveBeenCalledWith(hostA, 'ses-aaaa', 'rep-aaaa')
  })

  it('marks an offline SSH computer offline on dispatch and recovers cleanly via retry without duplicating delivery', async () => {
    const s = setup()
    s.pA.state.online = false
    const first = await s.handler(s.frame, 'dispatch', roomId, [msgA])
    expect(first.ok).toBe(false)
    expect(first.error).toBe('work-computer-unavailable')
    expect(s.messages[msgA]!.message.remote.status).toBe('offline')

    // SSH box comes back online -> retry succeeds and records the receipt!
    s.pA.state.online = true
    s.pA.state.status = 'completed'
    expect(await s.handler(s.frame, 'retry', roomId, msgA)).toEqual({ ok: true })
    expect(s.messages[msgA]!.message.remote).toMatchObject({
      status: 'completed',
      sessionId: 'ses-aaaa',
      messageId: 'rep-aaaa',
    })
  })

  it('refuses non-full senders and missing user gestures on write actions', async () => {
    const s = setup()
    s.senderOf.mockReturnValueOnce({ kind: 'remote' })
    expect(await s.handler(s.frame, 'dispatch', roomId, [msgA])).toMatchObject({ ok: false, error: 'forbidden' })
    s.gestureOf.mockReturnValueOnce(false)
    expect(await s.handler(s.frame, 'dispatch', roomId, [msgA])).toMatchObject({ ok: false, error: 'gesture-required' })
  })

  it('probes destination hosts concurrently before batch confirmation and deduplicates concurrent in-flight refreshes', async () => {
    const s = setup()
    let probed = 0
    let releaseProbes!: () => void
    const probeBarrier = new Promise<void>(resolve => {
      releaseProbes = resolve
    })
    const origA = s.pA.proxy.probe.getMockImplementation()!
    const origB = s.pB.proxy.probe.getMockImplementation()!
    s.pA.proxy.probe.mockImplementationOnce(async () => {
      probed += 1
      if (probed === 2) releaseProbes()
      await probeBarrier
      return origA()
    })
    s.pB.proxy.probe.mockImplementationOnce(async () => {
      probed += 1
      if (probed === 2) releaseProbes()
      await probeBarrier
      return origB()
    })

    // Both hosts must be probed concurrently to release the barrier (would deadlock if sequential).
    expect(await s.handler(s.frame, 'dispatch', roomId, [msgA, msgB])).toEqual({ ok: true })
    expect(probed).toBe(2)

    // Deduplicate concurrent UI + background refreshes for the same room message.
    s.pA.proxy.handle.mockClear()
    s.pA.state.status = 'completed'
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>(resolve => {
      releaseRefresh = resolve
    })
    const origHandleA = s.pA.proxy.handle.getMockImplementation()!
    s.pA.proxy.handle.mockImplementationOnce(async req => {
      await refreshGate
      return origHandleA(req)
    })
    const r1 = s.handler(s.frame, 'refresh', roomId, msgA)
    const r2 = s.handler.refresh(roomId, msgA)
    releaseRefresh()
    expect(await Promise.all([r1, r2])).toEqual([{ ok: true }, { ok: true }])
    expect(s.pA.proxy.handle).toHaveBeenCalledTimes(1)
  })

  it('syncs bounded reply text via ?includeReply=1 when the room opts into syncRemoteReplies', async () => {
    const s = setup()
    ;(s.messages[msgA]! as Record<string, unknown>).syncRemoteReplies = true
    ;(s.messages[msgA]!.message as Record<string, unknown>).text = ''
    const origLocal = s.localRequest.getMockImplementation()!
    s.localRequest.mockImplementation(async (method: string, path: string, body?: Record<string, unknown>) => {
      if (method === 'PATCH' && body && 'replyText' in body) {
        const entry = s.messages[msgA]!
        ;(entry.message as Record<string, unknown>).text = body.replyText
      }
      return origLocal(method, path, body)
    })
    s.pA.proxy.handle.mockImplementation(async (req: Request) => {
      const url = new URL(req.url)
      const payload = {
        id: mentionA,
        requestId: dispatchA,
        initiator: 'person',
        targetAgentId: remoteAgentA,
        text: promptText,
        status: s.pA.state.status,
        targetSessionId: 'ses-aaaa',
        targetMessageId: 'msg-aaaa',
        ...(s.pA.state.status === 'completed'
          ? {
              reply: {
                messageId: 'rep-aaaa',
                ...(url.searchParams.get('includeReply') === '1' ? { text: 'Linux 构建已全部通过，@本地前端 请核对。' } : {}),
              },
            }
          : {}),
      }
      if (req.method === 'GET') {
        expect(url.pathname + url.search).toBe(`/link/api/agent-deliveries/by-request/${dispatchA}?includeReply=1`)
        return s.pA.state.accepted ? Response.json(payload) : Response.json({ error: 'agent-mention-missing' }, { status: 404 })
      }
      s.pA.state.accepted = true
      return Response.json(payload)
    })

    expect(await s.handler(s.frame, 'dispatch', roomId, [msgA])).toEqual({ ok: true })
    expect(s.confirm.mock.calls[0]?.[0]).toMatchObject({ syncRemoteReplies: true })

    s.pA.state.status = 'completed'
    expect(await s.handler.refresh(roomId, msgA)).toEqual({ ok: true })
    expect((s.messages[msgA]!.message as Record<string, unknown>).text).toBe('Linux 构建已全部通过，@本地前端 请核对。')

    // Second refresh with identical status & text emits zero redundant PATCH calls.
    const patchCountBefore = s.localRequest.mock.calls.filter(([m]) => m === 'PATCH').length
    expect(await s.handler.refresh(roomId, msgA)).toEqual({ ok: true })
    expect(s.localRequest.mock.calls.filter(([m]) => m === 'PATCH').length).toBe(patchCountBefore)
  })

  it('shows every distinct prompt in batch confirmation and aborts without POSTing if prompt text mutates mid-confirm (B1)', async () => {
    const s = setup()
    s.messages[msgA]!.promptText = '发给机器 A 的专用说明'
    s.messages[msgB]!.promptText = '发给机器 B 的不同说明'
    s.pB.proxy.handle.mockImplementation(async (req: Request) => {
      const payload = {
        id: mentionB,
        requestId: dispatchB,
        initiator: 'person',
        targetAgentId: remoteAgentB,
        text: '发给机器 B 的不同说明',
        status: 'running',
        targetSessionId: 'ses-bbbb',
        targetMessageId: 'msg-bbbb',
      }
      if (req.method === 'GET') {
        return s.pB.state.accepted ? Response.json(payload) : Response.json({ error: 'agent-mention-missing' }, { status: 404 })
      }
      expect(await req.json()).toEqual({
        requestId: dispatchB,
        target: { kind: 'agent', customAgentId: remoteAgentB },
        text: '发给机器 B 的不同说明',
      })
      s.pB.state.accepted = true
      return Response.json(payload)
    })
    // Mutate msgA's promptText WHILE the user is reading the confirmation dialog!
    s.confirm.mockImplementationOnce(async () => {
      s.messages[msgA]!.promptText = '确认期间被篡改的正文'
      return true
    })

    const result = await s.handler(s.frame, 'dispatch', roomId, [msgA, msgB])
    expect(s.confirm).toHaveBeenCalledTimes(1)
    expect(s.confirm.mock.calls[0]?.[0]).toMatchObject({
      distinctPrompts: true,
      targets: [
        expect.objectContaining({ hostId: hostA, text: '发给机器 A 的专用说明' }),
        expect.objectContaining({ hostId: hostB, text: '发给机器 B 的不同说明' }),
      ],
    })
    // msgA's prompt mutated during confirmation -> MUST NEVER POST to hostA; msgB remained identical -> succeeds on hostB.
    expect(result).toEqual({ ok: true })
    expect(s.pA.proxy.handle).not.toHaveBeenCalled()
    expect(s.pB.proxy.handle).toHaveBeenCalled()
  })

  it('never forwards replyText while status is running; only syncs once status is completed with reply messageId (B3)', async () => {
    const s = setup()
    ;(s.messages[msgA]! as Record<string, unknown>).syncRemoteReplies = true
    ;(s.messages[msgA]!.message as Record<string, unknown>).text = ''
    const patchedBodies: Array<Record<string, unknown>> = []
    const origLocal = s.localRequest.getMockImplementation()!
    s.localRequest.mockImplementation(async (method: string, path: string, body?: Record<string, unknown>) => {
      if (method === 'PATCH' && body) patchedBodies.push({ ...body })
      return origLocal(method, path, body)
    })
    s.pA.proxy.handle.mockImplementation(async (req: Request) => {
      const payload = {
        id: mentionA,
        requestId: dispatchA,
        initiator: 'person',
        targetAgentId: remoteAgentA,
        text: promptText,
        status: s.pA.state.status,
        targetSessionId: 'ses-aaaa',
        targetMessageId: 'msg-aaaa',
        reply: {
          messageId: 'rep-live',
          text: s.pA.state.status === 'completed' ? '最终已完成正文' : '尚未完成的中间草稿 @本地助手',
        },
      }
      if (req.method === 'GET') {
        return s.pA.state.accepted ? Response.json(payload) : Response.json({ error: 'agent-mention-missing' }, { status: 404 })
      }
      s.pA.state.accepted = true
      return Response.json(payload)
    })

    // Dispatch starts in `running` with intermediate reply text -> MUST NOT forward `replyText`!
    s.pA.state.status = 'running'
    expect(await s.handler(s.frame, 'dispatch', roomId, [msgA])).toEqual({ ok: true })
    expect(patchedBodies.some(body => 'replyText' in body)).toBe(false)

    // Once completed -> forwards the final replyText cleanly.
    s.pA.state.status = 'completed'
    expect(await s.handler.refresh(roomId, msgA)).toEqual({ ok: true })
    expect(patchedBodies.some(body => body.replyText === '最终已完成正文')).toBe(true)
  })

  it.each([true, false])('finishes pending reply sync after one successful read (has text: %s) without re-POSTing', async hasText => {
    const s = setup()
    ;(s.messages[msgA]! as Record<string, unknown>).syncRemoteReplies = true
    ;(s.messages[msgA]!.message as Record<string, unknown>).text = ''
    const patchedBodies: Array<Record<string, unknown>> = []
    const origLocal = s.localRequest.getMockImplementation()!
    s.localRequest.mockImplementation(async (method: string, path: string, body?: Record<string, unknown>) => {
      if (method === 'PATCH' && body) patchedBodies.push({ ...body })
      return origLocal(method, path, body)
    })

    let postCount = 0
    let includeReplyCalls = 0
    s.pA.proxy.handle.mockImplementation(async (req: Request) => {
      const url = new URL(req.url)
      if (req.method === 'POST') {
        postCount += 1
        s.pA.state.accepted = true
        // `?receipt=reference` returns terminal `completed` with reply messageId but WITHOUT reply text!
        return Response.json({
          id: mentionA,
          requestId: dispatchA,
          initiator: 'person',
          targetAgentId: remoteAgentA,
          text: promptText,
          status: 'completed',
          targetSessionId: 'ses-aaaa',
          targetMessageId: 'msg-aaaa',
          reply: { messageId: 'rep-sync-1' },
        })
      }
      if (req.method === 'GET' && !s.pA.state.accepted) {
        return Response.json({ error: 'agent-mention-missing' }, { status: 404 })
      }
      if (req.method === 'GET' && url.searchParams.get('includeReply') === '1') {
        includeReplyCalls += 1
        if (includeReplyCalls === 1) {
          // Transient 502 right after terminal POST!
          return Response.json({ error: 'bad-gateway' }, { status: 502 })
        }
        return Response.json({
          id: mentionA,
          requestId: dispatchA,
          initiator: 'person',
          targetAgentId: remoteAgentA,
          text: promptText,
          status: 'completed',
          targetSessionId: 'ses-aaaa',
          targetMessageId: 'msg-aaaa',
          reply: { messageId: 'rep-sync-1', ...(hasText ? { text: '补拉回来的远端回复正文' } : {}) },
        })
      }
      return Response.json({}, { status: 404 })
    })

    // 1. Dispatch completes remotely, immediate `?includeReply=1` fails -> patches terminal receipt WITH `replySyncPending: true`.
    expect(await s.handler(s.frame, 'dispatch', roomId, [msgA])).toEqual({ ok: true })
    expect(postCount).toBe(1)
    expect(includeReplyCalls).toBe(1)
    expect(patchedBodies).toContainEqual(
      expect.objectContaining({
        status: 'completed',
        messageId: 'rep-sync-1',
        replySyncPending: true,
      }),
    )

    ;(s.messages[msgA]! as Record<string, unknown>).replySyncPending = true
    expect(await s.handler.refresh(roomId, msgA)).toEqual({ ok: true })
    expect(postCount).toBe(1)
    expect(includeReplyCalls).toBe(2)
    expect(patchedBodies).toContainEqual(
      expect.objectContaining({
        status: 'completed',
        messageId: 'rep-sync-1',
        ...(hasText ? { replyText: '补拉回来的远端回复正文' } : { replySyncPending: false }),
      }),
    )
  })
})
