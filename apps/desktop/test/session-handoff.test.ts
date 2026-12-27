import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createSessionHandoffHandler } = require('../src/session-handoff.cjs') as {
  createSessionHandoffHandler(
    options: Record<string, unknown>,
  ): (event: unknown, op: string, input: unknown) => Promise<Record<string, unknown>>
}

const HOST_ID = 'b'.repeat(52)
const AGENT_ID = 'agt_12345678-1234-1234-1234-123456789abc'
const REQUEST_ID = '11111111-2222-3333-4444-555555555555'

function makeEvent(senderFrame: object = {}) {
  return { senderFrame, sender: {} }
}

const FULL_COMMIT_A = 'a1b2c3d000000000000000000000000000000000'
const FULL_COMMIT_B = 'f9e8d7c000000000000000000000000000000000'

function makeTargetPayload(overrides: Record<string, unknown> = {}) {
  return {
    hostId: HOST_ID,
    canRun: true,
    harnesses: [
      { id: 'standard', name: 'Latch 内置', available: true },
      { id: 'codex', name: 'Codex', available: true },
      { id: 'claude', name: 'Claude Code', available: false },
    ],
    defaultHarnessId: 'codex',
    workspaces: [
      {
        id: 'proj-1',
        name: 'latch',
        repoKeys: ['github.com/org/latch'],
        branch: 'feat/linux-workbench',
        commit: 'a1b2c3d',
        fullCommit: FULL_COMMIT_A,
        folders: [
          {
            id: 'fld-1',
            name: 'latch',
            repoKeys: ['github.com/org/latch'],
            branch: 'feat/linux-workbench',
            commit: 'a1b2c3d',
            fullCommit: FULL_COMMIT_A,
          },
        ],
      },
    ],
    agents: [{ id: AGENT_ID, name: 'Linux 研发助手', available: true }],
    canDeliverAgent: true,
    reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false },
    ...overrides,
  }
}

describe('Cross-computer Cloud Handoff main-process bridge', () => {
  it('coalesces inspect calls, queries lightweight /handoff-target + local sourceRepoKeys, and blocks non-full senders', async () => {
    const requests: string[] = []
    let releaseTarget!: () => void
    const targetGate = new Promise<void>(resolve => {
      releaseTarget = resolve
    })
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const path = new URL(req.url).pathname
        requests.push(path)
        if (path === '/link/api/handoff-target') {
          await targetGate
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const localRequest = vi.fn(async (_method: string, path: string) => {
      if (path.startsWith('/link/api/handoff-target?workspaceId=local-1')) {
        return {
          status: 200,
          json: { workspaces: [{ id: 'local-1', name: 'latch', repoKeys: ['github.com/org/latch'] }] },
        }
      }
      return { status: 404, json: {} }
    })
    const handler = createSessionHandoffHandler({
      senderOf: (event: { kind?: string }) => ({ kind: event.kind ?? 'full' }),
      gestureOf: () => true,
      localRequest,
      proxyFor: () => proxy,
      confirm: vi.fn(async () => true),
    })

    // Remote windows must never invoke cloud handoff.
    const denied = await handler({ ...makeEvent(), kind: 'remote' }, 'inspect', { hostId: HOST_ID })
    expect(denied).toMatchObject({ ok: false, error: 'forbidden' })

    const ev = makeEvent()
    const [p1, p2] = [
      handler(ev, 'inspect', { hostId: HOST_ID, sourceWorkspaceId: 'local-1' }),
      handler(ev, 'inspect', { hostId: HOST_ID, sourceWorkspaceId: 'local-1' }),
    ]
    releaseTarget()
    const [res1, res2] = await Promise.all([p1, p2])
    expect(requests).toEqual(['/link/api/handoff-target'])
    expect(res1).toEqual({
      ok: true,
      hostId: HOST_ID,
      canRun: true,
      harnesses: [
        { id: 'standard', name: 'Latch 内置', available: true },
        { id: 'codex', name: 'Codex', available: true },
        { id: 'claude', name: 'Claude Code', available: false },
      ],
      defaultHarnessId: 'codex',
      workspaces: [
        {
          id: 'proj-1',
          name: 'latch',
          repoKeys: ['github.com/org/latch'],
          branch: 'feat/linux-workbench',
          commit: 'a1b2c3d',
          fullCommit: FULL_COMMIT_A,
          folders: [
            {
              id: 'fld-1',
              name: 'latch',
              repoKeys: ['github.com/org/latch'],
              branch: 'feat/linux-workbench',
              commit: 'a1b2c3d',
              fullCommit: FULL_COMMIT_A,
            },
          ],
        },
      ],
      sourceRepoKeys: ['github.com/org/latch'],
      agents: [{ id: AGENT_ID, name: 'Linux 研发助手' }],
      canDeliverAgent: true,
      reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false },
    })
    expect(res2).toEqual(res1)
  })

  it('parses real { sessionId }, passes verified Harness/repo/full text to confirm, and retries unknown writes with the same requestId', async () => {
    const sentBodies: unknown[] = []
    let failFirstPost = true
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === '/link/api/handoff-target') {
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        if (path === '/link/api/tasks') {
          sentBodies.push(await req.json())
          if (failFirstPost) {
            failFirstPost = false
            throw new Error('socket hang up after write')
          }
          return new Response(JSON.stringify({ sessionId: 'sess_cloud_real_1' }), { status: 201 })
        }
        if (path === `/link/api/tasks/by-request/${REQUEST_ID}`) return Response.json({ error: 'task-request-missing' }, { status: 404 })
        return new Response('not found', { status: 404 })
      }),
    }
    const confirm = vi.fn(async () => true)
    let hasGesture = false
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => hasGesture,
      proxyFor: () => proxy,
      confirm,
    })

    const longText = `开始任务：${'x'.repeat(2500)}__END_MARKER__`
    const payload = {
      hostId: HOST_ID,
      mode: 'code',
      requestId: REQUEST_ID,
      text: longText,
      title: '继续完成发布',
      workspaceId: 'proj-1',
      harnessId: 'codex',
      // Attempted renderer spoofing must be ignored in favor of Host-verified names.
      harnessName: 'SPOOFED HARNESS',
      workspaceName: 'SPOOFED WORKSPACE',
      useWorktree: true,
    }

    // Missing gesture is refused before confirmation.
    expect(await handler(makeEvent(), 'handoff', payload)).toMatchObject({ ok: false, error: 'gesture-required' })
    expect(confirm).not.toHaveBeenCalled()

    // First confirmed attempt drops response -> returns unknown: true while preserving requestId.
    hasGesture = true
    const first = await handler(makeEvent(), 'handoff', payload)
    expect(first).toMatchObject({ ok: false, unknown: true, error: 'handoff-unknown' })
    expect(confirm).toHaveBeenCalledWith({
      hostId: HOST_ID,
      mode: 'code',
      workspaceId: 'proj-1',
      workspaceName: 'latch',
      folderId: 'fld-1',
      folderName: 'latch',
      repoKey: 'github.com/org/latch',
      branch: 'feat/linux-workbench',
      commit: 'a1b2c3d',
      fullCommit: FULL_COMMIT_A,
      harnessId: 'codex',
      harnessName: 'Codex',
      useWorktree: true,
      text: longText,
    })

    // Retrying with retry: true and the same requestId reuses the confirmed payload & requestId and captures { sessionId }.
    const retried = await handler(makeEvent(), 'handoff', { ...payload, retry: true })
    expect(retried).toEqual({
      ok: true,
      hostId: HOST_ID,
      mode: 'code',
      sessionId: 'sess_cloud_real_1',
    })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0]).toEqual(sentBodies[1])
    // WYSIWYG guarantee: hidden `title` fields from renderer must NEVER be forwarded to POST /link/api/tasks.
    expect(sentBodies[0]).not.toHaveProperty('title')
    // Atomic Host baseline guarantee: verified-head passes exact folderId + fullCommit to Host.
    expect(sentBodies[0]).toMatchObject({
      worktree: { from: 'verified-head', folderId: 'fld-1', expectedCommit: FULL_COMMIT_A },
    })
  })

  it('refuses worktree handoff with baseline-changed before confirm or via Host 409 and refuses missing folderId without fallback', async () => {
    let postedBodies: Array<Record<string, unknown>> = []
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === '/link/api/handoff-target') {
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        if (path === '/link/api/tasks') {
          postedBodies.push((await req.json()) as Record<string, unknown>)
          return new Response(
            JSON.stringify({
              error: 'baseline-changed',
              message: 'HEAD moved',
              baseline: { folderId: 'fld-1', branch: 'main', commit: 'f9e8d7c', fullCommit: FULL_COMMIT_B },
            }),
            { status: 409 },
          )
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const confirm = vi.fn(async () => true)
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm,
    })

    // Case 1: HEAD already moved before user clicked confirm.
    const staleBeforeConfirm = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'code',
      requestId: REQUEST_ID,
      text: '在指定基线上创建工作树',
      workspaceId: 'proj-1',
      expectedFolderId: 'fld-1',
      expectedCommit: FULL_COMMIT_B,
      harnessId: 'codex',
      useWorktree: true,
    })
    expect(staleBeforeConfirm).toMatchObject({
      ok: false,
      error: 'baseline-changed',
      baseline: { branch: 'feat/linux-workbench', commit: 'a1b2c3d', fullCommit: FULL_COMMIT_A },
    })
    expect(confirm).not.toHaveBeenCalled()
    expect(postedBodies).toHaveLength(0)

    // Case 2: Missing folderId MUST be refused rather than silently falling back to folders[0].
    const missingFolder = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'code',
      requestId: '99999999-2222-3333-4444-555555555555',
      text: '在已删除目录上创建工作树',
      workspaceId: 'proj-1',
      expectedFolderId: 'fld-deleted',
      expectedCommit: FULL_COMMIT_A,
      harnessId: 'codex',
      useWorktree: true,
    })
    expect(missingFolder).toMatchObject({ ok: false, error: 'worktree-folder-missing' })
    expect(confirm).not.toHaveBeenCalled()

    // Case 3: HEAD matched before confirm, then moved before Host creates worktree -> Host returns 409 baseline-changed.
    const movedAtHost = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      sourceKey: 'sess-baseline',
      mode: 'code',
      requestId: '22222222-2222-3333-4444-555555555555',
      text: '在确认瞬间 HEAD 变更',
      workspaceId: 'proj-1',
      expectedFolderId: 'fld-1',
      expectedCommit: FULL_COMMIT_A,
      harnessId: 'codex',
      useWorktree: true,
    })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(postedBodies).toHaveLength(1)
    expect(postedBodies[0]).toMatchObject({
      worktree: { from: 'verified-head', folderId: 'fld-1', expectedCommit: FULL_COMMIT_A },
    })
    expect(movedAtHost).toMatchObject({
      ok: false,
      error: 'baseline-changed',
      baseline: { folderId: 'fld-1', branch: 'main', commit: 'f9e8d7c', fullCommit: FULL_COMMIT_B },
    })
    expect(await handler(makeEvent(), 'pending', { sourceKey: 'sess-baseline' })).toMatchObject({
      pending: { state: 'rejected', errorCode: 'baseline-changed', brief: '在确认瞬间 HEAD 变更' },
    })
    expect(await handler(makeEvent(), 'discard', { sourceKey: 'sess-baseline', requestId: REQUEST_ID })).toMatchObject({ ok: false })
  })

  it.each([
    ['code', 408],
    ['agent', 408],
    ['code', 202],
    ['code', 201],
  ] as const)('keeps an inconclusive %s response (%i) and does not replay on inconclusive lookups', async (mode, status) => {
    const posts = vi.fn()
    let lookup = Response.json({ error: 'forbidden' }, { status: 403 })
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      confirm: async () => true,
      proxyFor: () => proxy,
    })
    const proxy = {
      handle: async (request: Request) => {
        if (request.url.includes('handoff-target')) return Response.json(makeTargetPayload())
        if (request.method === 'GET') return lookup
        posts()
        return Response.json({}, { status })
      },
    }
    const input = {
      hostId: HOST_ID,
      sourceKey: 'sess-uncertain',
      mode,
      requestId: REQUEST_ID,
      text: '核对原请求',
      ...(mode === 'agent' ? { agentId: AGENT_ID } : { harnessId: 'codex' }),
    }
    expect(await handler(makeEvent(), 'handoff', input)).toMatchObject({ ok: false, unknown: true })
    for (lookup of [
      Response.json({ error: 'forbidden' }, { status: 403 }),
      Response.json({}, { status: 408 }),
      Response.json({}, { status: 404 }),
      Response.json({ requestId: REQUEST_ID }, { status: 200 }),
    ]) {
      expect(await handler(makeEvent(), 'handoff', { ...input, retry: true })).toMatchObject({ ok: false, unknown: true })
    }
    expect(posts).toHaveBeenCalledTimes(1)
    expect(await handler(makeEvent(), 'pending', { sourceKey: input.sourceKey })).toMatchObject({
      pending: { state: 'unknown', requestId: REQUEST_ID },
    })
  })

  it('keeps every unresolved handoff under cache pressure and never revives a discarded receipt', async () => {
    let posts = 0
    let finishLookup!: (response: Response) => void
    let startLookup!: () => void
    const delayed = new Promise<Response>(resolve => {
      finishLookup = resolve
    })
    const lookup = new Promise<void>(resolve => {
      startLookup = resolve
    })
    const proxy = {
      handle: async (request: Request) => {
        if (request.url.includes('handoff-target')) return Response.json(makeTargetPayload())
        if (request.method === 'GET') {
          startLookup()
          return delayed
        }
        posts++
        return Response.json({}, { status: 408 })
      },
    }
    const confirm = vi.fn(async () => true)
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      confirm,
      proxyFor: () => proxy,
    })
    const input = (i: number) => ({
      hostId: HOST_ID,
      sourceKey: `sess-${i}`,
      mode: 'code',
      requestId: REQUEST_ID.slice(0, -4) + String(i).padStart(4, '0'),
      text: '核对现有交接',
      harnessId: 'codex',
    })
    for (let i = 0; i < 32; i++) expect(await handler(makeEvent(), 'handoff', input(i))).toMatchObject({ unknown: true })
    expect(await handler(makeEvent(), 'handoff', input(32))).toMatchObject({ ok: false, error: 'handoff-capacity' })
    expect(await handler(makeEvent(), 'handoff', { ...input(32), sourceKey: input(0).sourceKey })).toMatchObject({
      error: 'handoff-pending',
    })
    expect(confirm).toHaveBeenCalledTimes(32)
    expect(await handler(makeEvent(), 'pending', input(0))).toMatchObject({ pending: { requestId: input(0).requestId } })

    const late = handler(makeEvent(), 'handoff', { ...input(0), retry: true })
    await lookup
    expect(await handler(makeEvent(), 'discard', input(0))).toEqual({ ok: true })
    finishLookup(Response.json({ error: 'task-request-missing' }, { status: 404 }))
    await late
    expect(await handler(makeEvent(), 'pending', input(0))).toEqual({ ok: true })
    expect(posts).toBe(32)
    expect(await handler(makeEvent(), 'handoff', input(32))).toMatchObject({ unknown: true })
    expect(posts).toBe(33)
  })

  it('recovers an already-created Code session by requestId on retry even when the Harness is now unavailable (A1)', async () => {
    let firstDropped = true
    let harnessAvailable = true
    const calls: string[] = []
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const path = new URL(req.url).pathname
        calls.push(`${req.method} ${path}`)
        if (path === '/link/api/handoff-target') {
          return new Response(
            JSON.stringify(
              makeTargetPayload({
                harnesses: [{ id: 'codex', name: 'Codex', available: harnessAvailable }],
              }),
            ),
            { status: 200 },
          )
        }
        if (req.method === 'POST' && path === '/link/api/tasks') {
          if (firstDropped) {
            firstDropped = false
            throw new Error('response dropped after 201')
          }
          return new Response(JSON.stringify({ sessionId: 'sess_should_not_duplicate' }), { status: 201 })
        }
        if (req.method === 'GET' && path === `/link/api/tasks/by-request/${REQUEST_ID}`) {
          return new Response(JSON.stringify({ requestId: REQUEST_ID, sessionId: 'sess_original_201', status: 'running' }), {
            status: 200,
          })
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const confirm = vi.fn(async () => true)
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm,
    })

    const payload = {
      hostId: HOST_ID,
      mode: 'code',
      requestId: REQUEST_ID,
      text: '不要重复建会话',
      harnessId: 'codex',
    }
    expect(await handler(makeEvent(), 'handoff', payload)).toMatchObject({ ok: false, unknown: true, error: 'handoff-unknown' })
    // Even if Codex is temporarily unavailable during verification, `/by-request` recovers the original session with ZERO extra POST or handoff-target scan!
    harnessAvailable = false
    const verified = await handler(makeEvent(), 'handoff', { ...payload, retry: true })
    expect(verified).toEqual({
      ok: true,
      hostId: HOST_ID,
      mode: 'code',
      sessionId: 'sess_original_201',
    })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(calls.filter(c => c === 'POST /link/api/tasks')).toHaveLength(1)
    expect(calls.filter(c => c === 'GET /link/api/handoff-target')).toHaveLength(1)
  })

  it('keeps status=sending as unconfirmed handoff-sending (never ok:true) until running arrives (A3)', async () => {
    let status = 'sending'
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === '/link/api/handoff-target') {
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries') {
          return new Response(
            JSON.stringify({ id: REQUEST_ID, requestId: REQUEST_ID, targetAgentId: AGENT_ID, targetSessionId: 'sess_sending', status }),
            { status: 201 },
          )
        }
        if (req.method === 'GET' && url.pathname === `/link/api/agent-deliveries/by-request/${REQUEST_ID}`) {
          return new Response(
            JSON.stringify({ id: REQUEST_ID, requestId: REQUEST_ID, targetAgentId: AGENT_ID, targetSessionId: 'sess_sending', status }),
            { status: 200 },
          )
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const confirm = vi.fn(async () => true)
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm,
    })

    const initial = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: REQUEST_ID,
      agentId: AGENT_ID,
      text: '确认投递状态',
    })
    expect(initial).toMatchObject({
      ok: false,
      error: 'handoff-sending',
      unknown: true,
      deliveryStatus: 'sending',
      sessionId: 'sess_sending',
    })

    // Refreshing once Host reports `running` settles cleanly with zero second confirm.
    status = 'running'
    const settled = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: REQUEST_ID,
      agentId: AGENT_ID,
      text: '确认投递状态',
      retry: true,
    })
    expect(settled).toEqual({
      ok: true,
      hostId: HOST_ID,
      mode: 'agent',
      agentId: AGENT_ID,
      sessionId: 'sess_sending',
      mentionId: REQUEST_ID,
      status: 'running',
    })
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('projects exact waiting-approval, failed, and unknown Agent delivery receipts without misreporting them as running', async () => {
    const receipts: Array<Record<string, unknown>> = [
      { id: REQUEST_ID, targetSessionId: 'sess_wait', status: 'waiting-approval' },
      {
        id: '22222222-2222-3333-4444-555555555555',
        targetSessionId: 'sess_fail',
        status: 'failed',
        failure: '远端权限拒绝',
        canRetry: true,
      },
      { id: '33333333-2222-3333-4444-555555555555', targetSessionId: 'sess_unk', status: 'unknown', canRetry: true },
    ]
    let nextIdx = 0
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === '/link/api/handoff-target') {
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries') {
          const item = receipts[nextIdx++]!
          return new Response(JSON.stringify(item), { status: 201 })
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm: vi.fn(async () => true),
    })

    const waiting = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: REQUEST_ID,
      agentId: AGENT_ID,
      text: '需要审批的任务',
    })
    expect(waiting).toEqual({
      ok: true,
      hostId: HOST_ID,
      mode: 'agent',
      agentId: AGENT_ID,
      sessionId: 'sess_wait',
      mentionId: REQUEST_ID,
      status: 'waiting-approval',
    })

    const failed = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: '22222222-2222-3333-4444-555555555555',
      agentId: AGENT_ID,
      text: '会失败的任务',
    })
    expect(failed).toEqual({
      ok: true,
      hostId: HOST_ID,
      mode: 'agent',
      agentId: AGENT_ID,
      sessionId: 'sess_fail',
      mentionId: '22222222-2222-3333-4444-555555555555',
      status: 'failed',
      failure: '远端权限拒绝',
      canRetry: true,
    })

    const unknown = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: '33333333-2222-3333-4444-555555555555',
      agentId: AGENT_ID,
      text: '结果未知的任务',
    })
    expect(unknown).toMatchObject({
      ok: false,
      error: 'handoff-unknown',
      unknown: true,
      canRetry: true,
      sessionId: 'sess_unk',
    })
  })

  it('keeps a request this app timed out on as unconfirmed, and says which refusal the destination gave', async () => {
    const answers: Array<{ status: number; body: Record<string, unknown> }> = [
      // What the proxy answers when the 30 s limit ends the request: nothing from the destination, which may still take it.
      { status: 499, body: { error: 'request-aborted', message: '请求已取消' } },
      { status: 409, body: { error: 'agent-mention-busy', message: '这位 Agent 正在处理另一轮，请等它停下后再发。' } },
      { status: 422, body: { error: 'agent-mention-secret', message: '这条消息含有凭据，请移除后再发送。' } },
    ]
    const posted: string[] = []
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === '/link/api/handoff-target') return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries') {
          posted.push(((await req.json()) as { requestId: string }).requestId)
          const answer = answers.shift()!
          return new Response(JSON.stringify(answer.body), { status: answer.status })
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const pushes: Array<{ sourceKey: string; state?: string }> = []
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm: vi.fn(async () => true),
      onPendingChanged: (sourceKey: string, entry: { state?: string } | null) =>
        pushes.push({ sourceKey, ...(entry?.state ? { state: entry.state } : {}) }),
    })
    const input = (requestId: string, sourceKey: string) => ({
      hostId: HOST_ID,
      mode: 'agent',
      requestId,
      agentId: AGENT_ID,
      text: '继续这项任务',
      sourceKey,
    })

    const timedOut = await handler(makeEvent(), 'handoff', input(REQUEST_ID, 'sess-a'))
    // Not a refusal: the same request id stays, so a retry looks the request up before it sends anything again.
    expect(timedOut).toMatchObject({ ok: false, error: 'handoff-unknown', unknown: true })
    expect(pushes.at(-1)).toEqual({ sourceKey: 'sess-a', state: 'unknown' })
    expect((await handler(makeEvent(), 'pending', { sourceKey: 'sess-a' })).pending).toMatchObject({
      requestId: REQUEST_ID,
      state: 'unknown',
    })

    const busy = await handler(makeEvent(), 'handoff', input('22222222-2222-3333-4444-555555555555', 'sess-b'))
    expect(busy).toMatchObject({ ok: false, error: 'agent-mention-busy' })
    expect(busy.message).toContain('正在处理另一轮')
    expect(pushes.at(-1)).toEqual({ sourceKey: 'sess-b', state: 'rejected' })

    const secret = await handler(makeEvent(), 'handoff', input('33333333-2222-3333-4444-555555555555', 'sess-c'))
    expect(secret).toMatchObject({ ok: false, error: 'agent-mention-secret' })
    expect(secret.message).toContain('凭据')
    expect(posted).toEqual([REQUEST_ID, '22222222-2222-3333-4444-555555555555', '33333333-2222-3333-4444-555555555555'])
  })

  it('marks a handoff that got no answer beside what was confirmed, across a restart, and takes off only that request’s mark', async () => {
    const { createHandoffTrail } = require('../src/handoff-trail.cjs') as {
      createHandoffTrail(options: { directory: string }): {
        get(sourceKey: string): Promise<Record<string, unknown> | undefined>
        settled(): Promise<void>
      }
    }
    const { mkdtemp, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const directory = await mkdtemp(join(tmpdir(), 'latch-handoff-unconfirmed-'))
    const trails: Array<{ settled(): Promise<void> }> = []
    const ids = ['11111111-2222-3333-4444-555555555555', '22222222-2222-3333-4444-555555555555', '33333333-2222-3333-4444-555555555555']
    try {
      const running = (requestId: string) => ({ status: 200, body: { requestId, targetAgentId: AGENT_ID, status: 'running' } })
      const silent = { status: 499, body: { error: 'request-aborted' } }
      const answers = [running(REQUEST_ID), silent, silent, { status: 409, body: { error: 'agent-mention-busy' } }, running(ids[2]!)]
      const proxy = {
        handle: vi.fn(async (req: Request) => {
          const url = new URL(req.url)
          if (url.pathname === '/link/api/handoff-target') return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
          if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries') {
            const answer = answers.shift()!
            return new Response(JSON.stringify(answer.body), { status: answer.status })
          }
          return new Response('not found', { status: 404 })
        }),
      }
      const options = { senderOf: () => ({ kind: 'full' }), gestureOf: () => true, proxyFor: () => proxy, confirm: vi.fn(async () => true) }
      const start = () => {
        const trail = createHandoffTrail({ directory })
        trails.push(trail)
        return createSessionHandoffHandler({ ...options, trail })
      }
      const input = (requestId: string, sourceKey: string) => ({
        hostId: HOST_ID,
        mode: 'agent',
        requestId,
        agentId: AGENT_ID,
        text: '继续这项任务',
        sourceKey,
      })
      const trailOf = async (handler: ReturnType<typeof start>, sourceKey: string) =>
        (await handler(makeEvent(), 'trail', { sourceKey })).trail
      const onDisk = async () => readFile(join(directory, 'handoff-trail.json'), 'utf8').catch(() => '')

      // Handed off and confirmed, then handed off again with no answer: the mark shows in front of the first handoff.
      const handler = start()
      expect(await handler(makeEvent(), 'handoff', input(REQUEST_ID, 'sess-a'))).toMatchObject({ ok: true })
      expect(await handler(makeEvent(), 'discard', { sourceKey: 'sess-a', requestId: REQUEST_ID })).toEqual({ ok: true })
      expect(await trailOf(handler, 'sess-a')).not.toHaveProperty('unconfirmed')
      expect(await handler(makeEvent(), 'handoff', input(ids[0]!, 'sess-a'))).toMatchObject({ ok: false, unknown: true })
      await vi.waitFor(async () => expect(await onDisk()).toContain('"unconfirmed"'))
      expect(await onDisk()).not.toContain('继续这项任务')

      // The app quits here: the request and its brief are gone, the mark is not.
      const restarted = start()
      expect((await restarted(makeEvent(), 'pending', { sourceKey: 'sess-a' })).pending).toBeUndefined()
      const marked = await trailOf(restarted, 'sess-a')
      expect(marked).toMatchObject({ sourceKey: 'sess-a', hostId: HOST_ID, mode: 'agent', agentId: AGENT_ID, unconfirmed: true })
      expect(marked).not.toHaveProperty('requestId')

      // Letting that request go takes its mark off, and the confirmed handoff under it shows again.
      expect(await handler(makeEvent(), 'discard', { sourceKey: 'sess-a', requestId: ids[0] })).toEqual({ ok: true })
      const confirmed = await trailOf(handler, 'sess-a')
      expect(confirmed).toMatchObject({ agentId: AGENT_ID })
      expect(confirmed).not.toHaveProperty('unconfirmed')

      // Another request on the same source that is refused outright says nothing about the unanswered one.
      expect(await handler(makeEvent(), 'handoff', input(ids[0]!, 'sess-b'))).toMatchObject({ ok: false, unknown: true })
      await vi.waitFor(async () => expect(await trailOf(handler, 'sess-b')).toMatchObject({ unconfirmed: true }))
      await vi.waitFor(async () => expect(await onDisk()).toContain('sess-b'))
      const later = start()
      expect(await later(makeEvent(), 'handoff', input(ids[1]!, 'sess-b'))).toMatchObject({ ok: false, error: 'agent-mention-busy' })
      expect(await later(makeEvent(), 'discard', { sourceKey: 'sess-b', requestId: ids[1] })).toEqual({ ok: true })
      expect(await trailOf(later, 'sess-b')).toMatchObject({ unconfirmed: true })

      // A confirmed handoff of that source is where it went: the mark is replaced.
      expect(await later(makeEvent(), 'handoff', input(ids[2]!, 'sess-b'))).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect(await trailOf(later, 'sess-b')).not.toHaveProperty('unconfirmed'))
      expect(await trailOf(later, 'sess-b')).toMatchObject({ agentId: AGENT_ID })
    } finally {
      // A trail answers before it has written: its folder goes only after its writes.
      await Promise.all(trails.map(trail => trail.settled()))
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('asks the destination what became of an unanswered handoff after a restart, by the request id the mark holds', async () => {
    const { createHandoffTrail } = require('../src/handoff-trail.cjs') as {
      createHandoffTrail(options: { directory: string }): {
        mark(input: Record<string, unknown>): Promise<unknown>
        put(input: Record<string, unknown>): Promise<unknown>
        settled(): Promise<void>
      }
    }
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const directory = await mkdtemp(join(tmpdir(), 'latch-handoff-verify-'))
    const ran = ['e', 'f'].map(c => [c.repeat(8), c.repeat(4), c.repeat(4), c.repeat(4), c.repeat(12)].join('-')) as [string, string]
    const ids = {
      code: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      agent: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      lost: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    }
    const trail = createHandoffTrail({ directory })
    try {
      const asked: string[] = []
      let reachable = true
      const proxy = {
        handle: vi.fn(async (req: Request) => {
          const url = new URL(req.url)
          asked.push(`${req.method} ${url.pathname}`)
          if (!reachable) throw new Error('offline')
          if (url.pathname === '/link/api/handoff-target') return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
          if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries')
            return new Response(JSON.stringify({ error: 'agent-mention-busy' }), { status: 409 })
          if (url.pathname === `/link/api/tasks/by-request/${ids.code}`)
            return new Response(JSON.stringify({ requestId: ids.code, sessionId: 'sess_arrived', status: 'running' }), { status: 200 })
          if (url.pathname === `/link/api/tasks/by-request/${ids.lost}`)
            return new Response(JSON.stringify({ error: 'task-request-missing' }), { status: 404 })
          // The turn ran in the Agent's chat and then failed: the Host names the session and the message it started from.
          if (url.pathname === `/link/api/agent-deliveries/by-request/${ran[0]}`)
            return new Response(
              JSON.stringify({
                requestId: ran[0],
                targetAgentId: AGENT_ID,
                status: 'interrupted',
                targetSessionId: 'sess_agent_chat',
                targetMessageId: ran[1],
              }),
              { status: 200 },
            )
          if (url.pathname === `/link/api/agent-deliveries/by-request/${ids.agent}`)
            return new Response(JSON.stringify({ requestId: ids.agent, targetAgentId: AGENT_ID, status: 'failed', failure: '已取消' }), {
              status: 200,
            })
          return new Response('not found', { status: 404 })
        }),
      }
      // Only the file survives a restart. The handler must recover the request id from a fresh trail.
      const previous = createHandoffTrail({ directory })
      await previous.mark({ sourceKey: 'sess-code', hostId: HOST_ID, hostName: '云端', mode: 'code', requestId: ids.code })
      await previous.settled()
      const handler = createSessionHandoffHandler({
        senderOf: () => ({ kind: 'full' }),
        gestureOf: () => true,
        proxyFor: (hostId: string) => (hostId === HOST_ID ? proxy : undefined),
        confirm: vi.fn(async () => true),
        trail,
      })
      const verify = (sourceKey: string) => handler(makeEvent(), 'verify', { sourceKey })
      const trailOf = async (sourceKey: string) => (await handler(makeEvent(), 'trail', { sourceKey })).trail
      const mark = (sourceKey: string, requestId: string, extra: Record<string, unknown> = {}) =>
        trail.mark({ sourceKey, hostId: HOST_ID, hostName: '云端', mode: 'code', requestId, ...extra })

      // Nothing to ask about.
      expect(await verify('sess-none')).toEqual({ ok: true, outcome: 'none' })
      expect(asked).toEqual([])

      // It did arrive: the mark becomes where it went, session and all.
      expect(await trailOf('sess-code')).toMatchObject({ unconfirmed: true })
      const arrived = await verify('sess-code')
      expect(arrived).toMatchObject({ ok: true, outcome: 'arrived', trail: { hostId: HOST_ID, mode: 'code', sessionId: 'sess_arrived' } })
      expect(await trailOf('sess-code')).not.toHaveProperty('unconfirmed')
      // Only a read was made: nothing is sent again.
      expect(asked).toEqual([`GET /link/api/tasks/by-request/${ids.code}`])

      // It never arrived: the mark goes, and the handoff confirmed before it shows again.
      await trail.put({ sourceKey: 'sess-lost', hostId: HOST_ID, hostName: '云端', mode: 'code', sessionId: 'sess_before' })
      await mark('sess-lost', ids.lost)
      expect(await verify('sess-lost')).toEqual({ ok: true, outcome: 'absent' })
      expect(await trailOf('sess-lost')).toMatchObject({ sessionId: 'sess_before' })

      // It was taken, ran and then stopped: that is a handoff, and saying "hand off again" would run the work twice.
      await mark('sess-ran', ran[0], { mode: 'agent', agentId: AGENT_ID })
      expect(await verify('sess-ran')).toMatchObject({ ok: true, outcome: 'arrived', trail: { mode: 'agent', agentId: AGENT_ID } })
      expect(await trailOf('sess-ran')).not.toHaveProperty('unconfirmed')

      // It arrived and the Agent never took it (no session is named): not running there, so not "may have started".
      await mark('sess-agent', ids.agent, { mode: 'agent', agentId: AGENT_ID })
      expect(await verify('sess-agent')).toEqual({ ok: true, outcome: 'not-started' })
      expect(await trailOf('sess-agent')).toBeUndefined()

      // A later handoff of the same source that is finished and still on screen does not stand in the way.
      await mark('sess-later', ids.lost)
      const refused = await handler(makeEvent(), 'handoff', {
        hostId: HOST_ID,
        mode: 'agent',
        requestId: ids.agent.replaceAll('b', 'd'),
        agentId: AGENT_ID,
        text: '继续',
        sourceKey: 'sess-later',
      })
      expect(refused.ok).toBe(false)
      expect((await handler(makeEvent(), 'pending', { sourceKey: 'sess-later' })).pending).toMatchObject({ state: 'rejected' })
      expect(await verify('sess-later')).toEqual({ ok: true, outcome: 'absent' })

      // Two askers at once make one request.
      await mark('sess-twice', ids.code)
      const before = asked.filter(line => line.startsWith('GET /link/api/tasks/by-request/')).length
      const [one, two] = await Promise.all([verify('sess-twice'), verify('sess-twice')])
      expect(one).toMatchObject({ outcome: 'arrived' })
      expect(two).toEqual(one)
      expect(asked.filter(line => line.startsWith('GET /link/api/tasks/by-request/')).length).toBe(before + 1)
      // The handoff is dated when it was sent, not when it was confirmed.
      expect((one.trail as { at: string }).at).toBe(
        (
          (await trail.put({ sourceKey: 'x', hostId: HOST_ID, hostName: 'x', mode: 'code', at: (one.trail as { at: string }).at })) as {
            at: string
          }
        ).at,
      )

      // No answer settles nothing: the mark stays for the next try.
      await mark('sess-off', ids.lost)
      reachable = false
      expect(await verify('sess-off')).toEqual({ ok: true, outcome: 'unreachable' })
      expect(await trailOf('sess-off')).toMatchObject({ unconfirmed: true })
      // A computer this Mac is no longer paired with cannot be asked either.
      await trail.mark({ sourceKey: 'sess-gone', hostId: 'c'.repeat(52), hostName: 'x', mode: 'code', requestId: ids.lost })
      expect(await verify('sess-gone')).toEqual({ ok: true, outcome: 'unreachable' })
    } finally {
      await trail.settled()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('verifies existing agent delivery by requestId before reposting on retry', async () => {
    const calls: string[] = []
    let dropFirstPost = true
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        calls.push(`${req.method} ${url.pathname}${url.search}`)
        if (url.pathname === '/link/api/handoff-target') {
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries') {
          if (dropFirstPost) {
            dropFirstPost = false
            throw new Error('timeout after acceptance')
          }
          return new Response(JSON.stringify({ id: REQUEST_ID, targetSessionId: 'sess_agent_new', status: 'delivered' }), { status: 201 })
        }
        if (req.method === 'GET' && url.pathname === `/link/api/agent-deliveries/by-request/${REQUEST_ID}`) {
          return new Response(
            JSON.stringify({
              id: REQUEST_ID,
              requestId: REQUEST_ID,
              targetAgentId: AGENT_ID,
              targetSessionId: 'sess_agent_existing',
              status: 'running',
            }),
            { status: 200 },
          )
        }
        return new Response('not found', { status: 404 })
      }),
    }
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm: vi.fn(async () => true),
    })

    const first = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: REQUEST_ID,
      agentId: AGENT_ID,
      text: '请接手夜间回归任务。',
    })
    expect(first).toMatchObject({ ok: false, unknown: true, error: 'handoff-unknown' })

    const retry = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: REQUEST_ID,
      agentId: AGENT_ID,
      text: '请接手夜间回归任务。',
      retry: true,
    })
    expect(retry).toEqual({
      ok: true,
      hostId: HOST_ID,
      mode: 'agent',
      agentId: AGENT_ID,
      sessionId: 'sess_agent_existing',
      mentionId: REQUEST_ID,
      status: 'running',
    })
    // Must NOT post a second time when `/by-request/<requestId>` already confirmed the delivery.
    expect(calls.filter(c => c.startsWith('POST /link/api/agent-deliveries'))).toHaveLength(1)
  })

  it('refuses worktree when fullCommit is unverified, surfaces sibling folders in confirm, rejects missing/unknown 2xx agent statuses, and persists pending records in main across reloads (S1/S2/S8)', async () => {
    const commitA = '1111111111111111111111111111111111111111'
    const commitB = '2222222222222222222222222222222222222222'
    const confirm = vi.fn(async () => true)
    let modeCase: 'missing-sha' | 'multi-folder' | 'bad-agent-status' | 'missing-agent-status' = 'missing-sha'
    let failTaskPost = false
    let postedTaskBody: unknown
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === '/link/api/handoff-target') {
          if (modeCase === 'missing-sha') {
            return new Response(
              JSON.stringify({
                ...makeTargetPayload(),
                workspaces: [
                  {
                    id: 'ws_nosha',
                    name: 'no-sha-proj',
                    folders: [{ id: 'fld_nosha', name: 'no-sha-proj', branch: 'main', commit: '1111111' }],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          if (modeCase === 'multi-folder') {
            return new Response(
              JSON.stringify({
                ...makeTargetPayload(),
                workspaces: [
                  {
                    id: 'ws_multi',
                    name: 'multi-proj',
                    folders: [
                      { id: 'fld_a', name: 'repo-a', branch: 'main', commit: '1111111', fullCommit: commitA },
                      { id: 'fld_b', name: 'repo-b', branch: 'dev', commit: '2222222', fullCommit: commitB },
                    ],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify(makeTargetPayload()), { status: 200 })
        }
        if (req.method === 'POST' && url.pathname === '/link/api/tasks') {
          postedTaskBody = await req.json()
          if (failTaskPost) throw new Error('network dropped after send')
          return new Response(JSON.stringify({ sessionId: 'sess_multi_1' }), { status: 201 })
        }
        if (req.method === 'POST' && url.pathname === '/link/api/agent-deliveries') {
          if (modeCase === 'bad-agent-status') {
            return new Response(JSON.stringify({ id: REQUEST_ID, targetSessionId: 'sess_bad', status: 'queued-weird' }), { status: 201 })
          }
          return new Response(JSON.stringify({ id: REQUEST_ID, targetSessionId: 'sess_missing_status' }), { status: 201 })
        }
        return new Response('not found', { status: 404 })
      }),
    }
    let hasGesture = true
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => hasGesture,
      proxyFor: () => proxy,
      confirm,
    })

    // S2: Missing 40-char `fullCommit` with `useWorktree: true` MUST be refused (NEVER degrade to unverified `worktree: true`).
    const unverified = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'code',
      requestId: REQUEST_ID,
      workspaceId: 'ws_nosha',
      expectedFolderId: 'fld_nosha',
      useWorktree: true,
      text: '需要核对基线的交接',
    })
    expect(unverified).toMatchObject({ ok: false, error: 'baseline-unverified' })
    expect(confirm).not.toHaveBeenCalled()
    expect(postedTaskBody).toBeUndefined()

    // S2 + S1: Multi-folder worktree passes exact `folderName` + `siblingFolders` to `confirm`, and survives reload in `pending`.
    modeCase = 'multi-folder'
    failTaskPost = true
    const multiUnknown = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      hostName: 'linux-dev',
      sourceKey: 'sess-src-reload',
      mode: 'code',
      requestId: REQUEST_ID,
      workspaceId: 'ws_multi',
      expectedFolderId: 'fld_b',
      expectedCommit: commitB,
      useWorktree: true,
      text: '在第二个目录交接任务',
    })
    expect(multiUnknown).toMatchObject({ ok: false, error: 'handoff-unknown', unknown: true })
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceName: 'multi-proj',
        folderId: 'fld_b',
        folderName: 'repo-b',
        branch: 'dev',
        commit: '2222222',
        siblingFolders: [{ id: 'fld_a', name: 'repo-a', branch: 'main', commit: '1111111' }],
      }),
    )
    expect(postedTaskBody).toMatchObject({
      worktree: { from: 'verified-head', folderId: 'fld_b', expectedCommit: commitB },
    })

    // S1: Main process holds the locked pending record across renderer reloads (`pending` op) and guards `discard` with gesture.
    const pendingRes = await handler(makeEvent(), 'pending', { sourceKey: 'sess-src-reload' })
    expect(pendingRes).toMatchObject({
      ok: true,
      pending: {
        sourceKey: 'sess-src-reload',
        requestId: REQUEST_ID,
        hostId: HOST_ID,
        hostName: 'linux-dev',
        folderId: 'fld_b',
        expectedCommit: commitB,
        brief: '在第二个目录交接任务',
        state: 'unknown',
      },
    })
    hasGesture = false
    expect(await handler(makeEvent(), 'discard', { sourceKey: 'sess-src-reload' })).toMatchObject({
      ok: false,
      error: 'gesture-required',
    })
    hasGesture = true
    expect(await handler(makeEvent(), 'discard', { sourceKey: 'sess-src-reload' })).toEqual({ ok: true })
    expect(await handler(makeEvent(), 'pending', { sourceKey: 'sess-src-reload' })).toEqual({ ok: true })

    // S8: Out-of-protocol or missing `status` on 2xx Agent delivery receipt MUST return `handoff-unknown`, NEVER `ok: true`.
    modeCase = 'bad-agent-status'
    const badStatus = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: '44444444-2222-3333-4444-555555555555',
      agentId: AGENT_ID,
      text: '异常状态回执测试',
    })
    expect(badStatus).toMatchObject({ ok: false, error: 'handoff-unknown', unknown: true })

    modeCase = 'missing-agent-status'
    const missingStatus = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      mode: 'agent',
      requestId: '55555555-2222-3333-4444-555555555555',
      agentId: AGENT_ID,
      text: '缺少状态字段回执测试',
    })
    expect(missingStatus).toMatchObject({ ok: false, error: 'handoff-unknown', unknown: true })
  })

  it('forwards non-worktree folderId on multi-folder projects and pushes live pending state transitions across reloads (R5 P1 #1/#2)', async () => {
    const commitA = '1'.repeat(40)
    const commitB = '2'.repeat(40)
    const pushed: Array<{ sourceKey: string; state: string | null; sessionId?: string }> = []
    let postedBody: Record<string, unknown> | undefined
    const confirm = vi.fn(async () => true)
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname === '/link/api/handoff-target') {
          return Response.json({
            hostId: HOST_ID,
            canRun: true,
            harnesses: [{ id: 'codex', name: 'Codex', available: true }],
            defaultHarnessId: 'codex',
            workspaces: [
              {
                id: 'ws_multi',
                name: 'multi-proj',
                folders: [
                  { id: 'fld_a', name: 'repo-a', branch: 'main', commit: '1111111', fullCommit: commitA },
                  { id: 'fld_b', name: 'repo-b', branch: 'dev', commit: '2222222', fullCommit: commitB },
                ],
              },
            ],
            agents: [],
            canDeliverAgent: false,
          })
        }
        if (req.method === 'POST' && url.pathname === '/link/api/tasks') {
          postedBody = (await req.json()) as Record<string, unknown>
          return Response.json({ sessionId: 'sess-nonwt-folder-b' }, { status: 201 })
        }
        return Response.json({}, { status: 404 })
      }),
    }
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: (id: string) => (id === HOST_ID ? proxy : undefined),
      confirm,
      onPendingChanged: (sourceKey: string, entry: { state?: string; sessionId?: string } | null) => {
        pushed.push({
          sourceKey,
          state: entry ? (entry.state ?? null) : null,
          ...(entry?.sessionId ? { sessionId: entry.sessionId } : {}),
        })
      },
    })

    // Non-worktree handoff to multi-folder project WITHOUT expectedFolderId MUST refuse as ambiguous.
    const ambiguous = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      sourceKey: 'sess-live-push',
      mode: 'code',
      requestId: REQUEST_ID,
      workspaceId: 'ws_multi',
      useWorktree: false,
      text: '未选目录的非工作树交接',
    })
    expect(ambiguous).toMatchObject({ ok: false, error: 'worktree-folder-ambiguous' })
    expect(confirm).not.toHaveBeenCalled()

    // Non-worktree handoff WITH expectedFolderId: fld_b passes `folderId: 'fld_b'` to POST /tasks AND pushes submitting -> done!
    const ok = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      hostName: 'linux-dev',
      sourceKey: 'sess-live-push',
      mode: 'code',
      requestId: REQUEST_ID,
      workspaceId: 'ws_multi',
      expectedFolderId: 'fld_b',
      expectedCommit: commitB,
      useWorktree: false,
      text: '在第二个目录启动非工作树会话',
    })
    expect(ok).toEqual({ ok: true, hostId: HOST_ID, mode: 'code', sessionId: 'sess-nonwt-folder-b' })
    expect(postedBody).toMatchObject({
      workspaceId: 'ws_multi',
      folderId: 'fld_b',
    })
    expect(postedBody?.worktree).toBeUndefined()
    expect(pushed).toEqual([
      { sourceKey: 'sess-live-push', state: 'submitting' },
      { sourceKey: 'sess-live-push', state: 'done', sessionId: 'sess-nonwt-folder-b' },
    ])

    // Discard pushes null cleanly.
    expect(await handler(makeEvent(), 'discard', { sourceKey: 'sess-live-push' })).toEqual({ ok: true })
    expect(pushed.at(-1)).toEqual({ sourceKey: 'sess-live-push', state: null })
  })
})
