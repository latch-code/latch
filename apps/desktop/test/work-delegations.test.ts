import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
type ComputerResult = { ok: boolean; error?: string }

type Handler = ((event: unknown, action: string, itemId: string, input: unknown) => Promise<ComputerResult>) & {
  refresh(itemId: string, postId: string, current?: () => boolean): Promise<ComputerResult>
}
const { createWorkDelegationHandler, followDelegations } = createRequire(import.meta.url)('../src/work-delegations.cjs') as {
  createWorkDelegationHandler(options: Record<string, unknown>): Handler
  followDelegations(handler: Pick<Handler, 'refresh'>, options: Record<string, unknown>): { soon(): void; stop(): void }
}
const itemId = 'itm_' + 'A'.repeat(22)
const postId = 'pst_' + 'B'.repeat(22)
const deviceId = 'dev_' + 'D'.repeat(22)
const hostId = 'a'.repeat(52)
const agentId = 'agt_00000000-0000-4000-8000-000000000001'
const customAgentId = 'agt_00000000-0000-4000-8000-000000000002'
const dispatchId = '00000000-0000-4000-8000-000000000003'
const mentionId = '00000000-0000-4000-8000-000000000004'
const target = { customAgentId, agentId, hostId }
const input = { ...target, text: 'Which test failed?', requestId: 'request-one' }
const when = Date.parse('2026-01-01T10:00:00Z')
const mention = {
  id: mentionId,
  requestId: dispatchId,
  initiator: 'person',
  targetAgentId: agentId,
  text: input.text,
  status: 'completed',
  targetSessionId: 'session-one',
  targetMessageId: 'message-one',
  reply: { messageId: 'reply-one' },
}
function setup() {
  const frame = { senderFrame: {} }
  const snapshot = {
    host: { hostId },
    device: { id: deviceId, dataScope: 'all', scopes: ['view', 'run'] },
    catalog: { features: { agentWorkComputer: true, agentMentionLookup: true, agentDelivery: true } },
    customAgents: [{ id: agentId, name: 'Work assistant', available: true }],
  }
  const post = {
    id: postId,
    at: new Date(when).toISOString(),
    text: input.text,
    remote: { ...target, revision: 1, status: 'prepared' } as Record<string, unknown>,
  }
  const localRequest = vi.fn(
    async (method: string, path: string, body?: Record<string, unknown>): Promise<{ status: number; json: unknown }> => {
      if (method === 'POST') {
        expect(path).toBe('/link/api/work/items/' + itemId + '/posts/remote')
        expect(body).toEqual(input)
      } else if (method === 'PATCH') {
        expect(path).toBe('/link/api/work/items/' + itemId + '/posts/' + postId + '/remote')
        expect(body?.baseRevision).toBe(post.remote.revision)
        const { baseRevision, ...fields } = body!
        post.remote = { ...post.remote, ...fields, revision: Number(baseRevision) + 1 }
        return { status: 200, json: { post: structuredClone(post) } }
      }
      return { status: 200, json: { post: structuredClone(post), dispatchId } }
    },
  )
  const probe = vi.fn(async () => ({ state: 'online', snapshot }))
  const state = { accepted: false, loseAnswer: false }
  const handle = vi.fn(async (req: Request) => {
    const path = new URL(req.url)
    expect(path.hostname).toBe('h-' + hostId)
    if (req.method === 'GET') {
      expect(path.pathname).toBe('/link/api/agent-deliveries/by-request/' + dispatchId)
      return state.accepted ? Response.json(mention) : Response.json({ error: 'agent-mention-missing' }, { status: 404 })
    }
    expect(path.pathname + path.search).toBe('/link/api/agent-deliveries?receipt=reference')
    expect(await req.json()).toEqual({ requestId: dispatchId, target: { kind: 'agent', customAgentId: agentId }, text: input.text })
    expect(post.remote).toMatchObject({ deviceId, status: 'unknown' })
    state.accepted = true
    if (state.loseAnswer) throw Error('connection lost')
    return Response.json(mention)
  })
  const proxy = { probe, handle, deviceId: () => snapshot.device.id }
  const confirm = vi.fn(async () => true)
  const senderOf = vi.fn(() => ({ kind: 'full' }))
  const gestureOf = vi.fn(() => true)
  const openSession = vi.fn(async () => ({ ok: true }))
  const now = vi.fn(() => when)
  const handler = createWorkDelegationHandler({
    senderOf,
    gestureOf,
    localRequest,
    proxyFor: () => proxy,
    confirm,
    openSession,
    now,
  })
  const call = (action: string) => handler(frame, action, itemId, action === 'delegate' ? input : postId)
  return { handler, call, now, post, frame, probe, handle, state, snapshot, confirm, senderOf, gestureOf, openSession, localRequest }
}

describe('foreground work delegation on a pinned computer', () => {
  it('confirms the exact target and text, recovers a lost POST by receipt, and opens the exact result only on a later click', async () => {
    const x = setup()
    x.state.loseAnswer = true
    expect(await x.call('delegate')).toEqual({ ok: true })
    expect(x.confirm).toHaveBeenCalledExactlyOnceWith({ hostId, agentId, agentName: 'Work assistant', text: input.text })
    expect(x.post.remote).toMatchObject({ deviceId, mentionId, status: 'completed', sessionId: 'session-one', messageId: 'reply-one' })
    x.probe.mockClear()
    expect(await x.call('refresh')).toEqual({ ok: true })
    expect(x.probe).not.toHaveBeenCalled()
    expect(await x.call('retry')).toEqual({ ok: true })
    expect(x.handle.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1)
    expect(x.openSession).not.toHaveBeenCalled()
    x.gestureOf.mockReturnValue(false)
    expect(await x.call('open')).toMatchObject({ error: 'gesture-required' })
    x.gestureOf.mockReturnValue(true)
    expect(await x.call('open')).toEqual({ ok: true })
    expect(x.openSession).toHaveBeenCalledExactlyOnceWith(hostId, 'session-one', 'reply-one')
  })
  it('rejects other windows, missing clicks and canceled confirmations before reserving or sending the text', async () => {
    const x = setup()
    x.senderOf.mockReturnValueOnce({ kind: 'remote' })
    expect(await x.call('delegate')).toMatchObject({ error: 'forbidden' })
    x.gestureOf.mockReturnValueOnce(false)
    expect(await x.call('delegate')).toMatchObject({ error: 'gesture-required' })
    x.confirm.mockResolvedValueOnce(false)
    expect(await x.call('delegate')).toMatchObject({ error: 'cancelled' })
    expect(x.localRequest).not.toHaveBeenCalled()
    expect(x.handle).not.toHaveBeenCalled()
  })
  it('keeps a refused draft editable and rechecks the recipient after the native prompt', async () => {
    const x = setup()
    const refusals = [
      [400, 'post-secret'],
      [422, 'agent-mention-secret'],
      [409, 'thread-full'],
    ] as const
    for (const [status, error] of refusals) {
      x.localRequest.mockResolvedValueOnce({ status, json: { error, message: 'private text' } })
      const result = await x.call('delegate')
      expect(result).toMatchObject({ ok: false, error })
      expect(JSON.stringify(result)).not.toContain('private text')
    }
    x.localRequest.mockResolvedValueOnce({ status: 503, json: { error: 'post-write-unknown' } })
    expect(await x.call('delegate')).toMatchObject({ ok: false, error: 'delivery-unknown' })
    expect(x.handle).not.toHaveBeenCalled()
    x.confirm.mockImplementationOnce(async () => {
      x.snapshot.customAgents = []
      return true
    })
    expect(await x.call('delegate')).toMatchObject({ ok: false })
    expect(x.post.remote.status).toBe('prepared')
    expect(x.handle.mock.calls.every(([req]) => req.method === 'GET')).toBe(true)
  })
  it('keeps offline posts recoverable and never sends from a refresh', async () => {
    const x = setup()
    x.probe.mockResolvedValueOnce({ state: 'offline', snapshot: x.snapshot })
    expect(await x.call('delegate')).toMatchObject({ ok: false })
    expect(x.post.remote.status).toBe('offline')
    expect(await x.call('refresh')).toMatchObject({ ok: false })
    expect(x.handle).not.toHaveBeenCalled()
    expect(await x.call('retry')).toEqual({ ok: true })
    expect(x.post.remote.status).toBe('completed')
  })
  it('refuses readback, navigation and redelivery from a different enrollment or mismatched turn', async () => {
    const x = setup()
    expect(await x.call('delegate')).toEqual({ ok: true })
    x.handle.mockClear()
    x.snapshot.device.id = 'dev_' + 'E'.repeat(22)
    for (const action of ['refresh', 'open', 'retry']) expect(await x.call(action)).toMatchObject({ ok: false })
    expect(x.handle).not.toHaveBeenCalled()
    x.snapshot.device.id = deviceId
    x.handle.mockResolvedValueOnce(Response.json({ ...mention, targetSessionId: 'somebody-else' }))
    expect(await x.call('open')).toMatchObject({ ok: false })
    expect(x.openSession).not.toHaveBeenCalled()
  })
  it("still reads a delegation sent through the work computer's 通用 before deliveries, but no other source Agent", async () => {
    const x = setup()
    x.state.accepted = true
    x.handle.mockImplementationOnce(async () =>
      Response.json({ ...mention, sourceAgentId: `agt_${'0'.repeat(8)}-0000-4000-8000-000000000009` }),
    )
    expect(await x.call('retry')).toMatchObject({ ok: false, error: 'source-changed' })
    x.handle.mockImplementationOnce(async () => Response.json({ ...mention, sourceAgentId: 'general' }))
    expect(await x.call('retry')).toEqual({ ok: true })
    expect(x.post.remote).toMatchObject({ deviceId, mentionId, status: 'completed' })
    expect(x.handle.mock.calls.every(([req]) => req.method === 'GET')).toBe(true)
  })
  it('reports an explicitly retired target receipt without claiming its old delivery failed', async () => {
    const x = setup()
    x.handle.mockImplementation(async req =>
      req.method === 'POST'
        ? Response.json({ error: 'agent-mention-expired' }, { status: 409 })
        : Response.json({ error: 'agent-mention-missing' }, { status: 404 }),
    )
    expect(await x.call('retry')).toMatchObject({ error: 'remote-receipt-removed' })
    expect(x.post.remote.status).toBe('unknown')
  })
  it('keeps the original request when the retry window expires during the last preflight', async () => {
    const x = setup()
    x.post.at = new Date(when - 7 * 86400000 + 1).toISOString()
    x.now.mockReturnValueOnce(when).mockReturnValue(when + 1)
    expect(await x.call('retry')).toMatchObject({ error: 'retry-expired' })
    expect(x.probe).toHaveBeenCalledTimes(2)
    expect(x.handle.mock.calls.every(([req]) => req.method === 'GET')).toBe(true)
  })
  it('will not send after expiry, against an older Host, with reduced scope, or after the sender changes', async () => {
    const x = setup()
    x.post.at = new Date(when - 7 * 86400000).toISOString()
    expect(await x.call('retry')).toMatchObject({ error: 'retry-expired' })
    x.snapshot.catalog.features.agentDelivery = false
    expect(await x.call('retry')).toMatchObject({ ok: false })
    x.snapshot.catalog.features.agentDelivery = true
    x.snapshot.device.scopes = ['view']
    expect(await x.call('retry')).toMatchObject({ ok: false })
    x.snapshot.device.scopes = ['view', 'run']
    x.confirm.mockImplementationOnce(async () => {
      x.frame.senderFrame = {}
      return true
    })
    expect(await x.call('retry')).toMatchObject({ ok: false })
    expect(x.handle.mock.calls.every(([req]) => req.method === 'GET')).toBe(true)
  })
})

describe('following delegations without the 待办 page', () => {
  it('records what the work computer says with no page, click or dialog, and never sends', async () => {
    const x = setup()
    x.post.remote = { ...x.post.remote, deviceId, status: 'running', mentionId, sessionId: 'session-one', revision: 4 }
    x.state.accepted = true
    x.senderOf.mockReturnValue(undefined as never)
    x.gestureOf.mockReturnValue(false)
    expect(await x.handler.refresh(itemId, postId)).toEqual({ ok: true })
    expect(x.post.remote).toMatchObject({ status: 'completed', messageId: 'reply-one', revision: 5 })
    expect(x.confirm).not.toHaveBeenCalled()
    expect(x.probe).not.toHaveBeenCalled()
    expect(x.handle.mock.calls.every(([req]) => req.method === 'GET')).toBe(true)
    // Stopped before it records: nothing is written.
    x.post.remote = { ...x.post.remote, status: 'running', messageId: undefined, revision: 6 }
    expect(await x.handler.refresh(itemId, postId, () => false)).toMatchObject({ ok: false })
    expect(x.post.remote).toMatchObject({ status: 'running', revision: 6 })
  })

  it('asks the local Host which delegations to read every round, reads each well-formed one, and stops', async () => {
    const timers: Array<() => void> = []
    // A round runs on its own once its timer fires; let it finish before looking.
    const fire = async () => {
      timers.shift()!()
      await new Promise(done => setImmediate(done))
    }
    const setTimer = vi.fn((run: () => void) => {
      timers.push(run)
      return timers.length
    })
    const clearTimer = vi.fn()
    const localRequest = vi.fn(async () => ({
      status: 200,
      json: {
        posts: [
          { itemId, postId },
          { itemId: 'itm_short', postId },
          { itemId, postId: 'not-a-post' },
        ],
      },
    }))
    const refresh = vi.fn(async () => ({ ok: true }))
    const follow = followDelegations({ refresh }, { localRequest, everyMs: 1000, setTimer, clearTimer })
    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 1000)
    await fire()
    expect(localRequest).toHaveBeenCalledExactlyOnceWith('GET', '/link/api/work/remote-posts')
    expect(refresh).toHaveBeenCalledExactlyOnceWith(itemId, postId, expect.any(Function))
    expect(timers).toHaveLength(1)
    // A Host that does not answer is asked again next round.
    localRequest.mockRejectedValueOnce(new Error('restarting'))
    await fire()
    expect(timers).toHaveLength(1)
    follow.stop()
    expect(clearTimer).toHaveBeenCalled()
    await fire()
    expect(timers).toHaveLength(0)
  })

  it('reads at most twenty a round and goes on past the last one read, so none behind them is left out', async () => {
    const timers: Array<() => void> = []
    const fire = async () => {
      timers.shift()!()
      await new Promise(done => setTimeout(done, 0))
    }
    const setTimer = vi.fn((run: () => void) => {
      timers.push(run)
      return timers.length
    })
    const post = (n: number) => 'pst_' + String(n).padStart(22, '0')
    let listed = Array.from({ length: 25 }, (_, n) => ({ itemId, postId: post(n) }))
    const localRequest = vi.fn(async () => ({ status: 200, json: { posts: listed } }))
    const read: string[] = []
    const refresh = vi.fn(async (_item: string, id: string) => {
      read.push(id)
      return { ok: false }
    })
    const follow = followDelegations({ refresh }, { localRequest, everyMs: 1000, setTimer, clearTimer: vi.fn() })
    const round = async () => {
      read.length = 0
      await fire()
      return [...read]
    }
    const range = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => post(from + n))
    expect(await round()).toEqual(range(0, 20))
    // The five behind the first twenty come first next round, then it wraps around within the same budget.
    expect(await round()).toEqual([...range(20, 25), ...range(0, 15)])
    expect(await round()).toEqual([...range(15, 25), ...range(0, 10)])
    // The last one read is no longer listed (it finished): the round starts at the same place in the list.
    listed = listed.filter(entry => entry.postId !== post(9))
    expect(await round()).toEqual([...range(10, 25), ...range(0, 5)])
    // Twenty or fewer are all read every round, in order.
    listed = listed.slice(0, 3)
    expect(await round()).toEqual(range(0, 3))
    follow.stop()
  })

  it('deduplicates concurrent in-flight refresh requests and skips polling when hasRemotes is false', async () => {
    const x = setup()
    x.post.remote = { ...x.post.remote, deviceId, status: 'running', mentionId, sessionId: 'session-one', revision: 4 }
    x.state.accepted = true
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const origHandle = x.handle.getMockImplementation()!
    x.handle.mockImplementation(async req => {
      await gate
      return origHandle(req)
    })

    // Fire a UI refresh and a background follower refresh concurrently for the same post.
    const uiRefresh = x.call('refresh')
    const bgRefresh = x.handler.refresh(itemId, postId)
    release()
    expect(await Promise.all([uiRefresh, bgRefresh])).toEqual([{ ok: true }, { ok: true }])
    // Only ONE remote GET request was sent across both callers!
    expect(x.handle).toHaveBeenCalledTimes(1)

    // Follower skips local Host polling while no remote computers are configured, and uses idleMs cadence.
    const timers: Array<{ run: () => void; ms: number }> = []
    const setTimer = vi.fn((run: () => void, ms: number) => {
      timers.push({ run, ms })
      return timers.length
    })
    const localRequest = vi.fn(async () => ({ status: 200, json: { posts: [] } }))
    let remotes = false
    const follow = followDelegations(
      { refresh: vi.fn(async () => ({ ok: true })) },
      { localRequest, everyMs: 30_000, idleMs: 60_000, hasRemotes: () => remotes, setTimer, clearTimer: vi.fn() },
    )
    timers.shift()!.run()
    await new Promise(done => setImmediate(done))
    expect(localRequest).not.toHaveBeenCalled()
    expect(timers.at(-1)?.ms).toBe(60_000)

    remotes = true
    follow.soon()
    expect(timers.at(-1)?.ms).toBe(0)
    timers.pop()!.run()
    await new Promise(done => setImmediate(done))
    expect(localRequest).toHaveBeenCalledTimes(1)
    follow.stop()
  })
})
