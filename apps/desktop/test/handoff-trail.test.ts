import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
interface TrailEntry {
  sourceKey: string
  hostId: string
  hostName: string
  mode: 'code' | 'agent'
  sessionId?: string
  agentId?: string
  unconfirmed?: true
  at: string
}
interface Trail {
  get(sourceKey: string): Promise<TrailEntry | undefined>
  put(entry: Record<string, unknown>): Promise<TrailEntry | undefined>
  mark(entry: Record<string, unknown>): Promise<TrailEntry | undefined>
  unmark(sourceKey: string, requestId: string): Promise<boolean>
  remove(sourceKey: string): Promise<boolean>
  removeHost(hostId: string): Promise<number>
  settled(): Promise<void>
}
const trailModule = require('../src/handoff-trail.cjs') as {
  createHandoffTrail(options: { directory: string; now?: () => Date }): Trail
}
const trails: Trail[] = []
/** A trail answers before it has written, so each one made here is kept to wait for its writes before its folder goes. */
const createHandoffTrail: typeof trailModule.createHandoffTrail = options => {
  const trail = trailModule.createHandoffTrail(options)
  trails.push(trail)
  return trail
}
const { createSessionHandoffHandler } = require('../src/session-handoff.cjs') as {
  createSessionHandoffHandler(
    options: Record<string, unknown>,
  ): (event: unknown, op: string, input: unknown) => Promise<Record<string, unknown>>
}

const HOST_ID = 'b'.repeat(52)
const AGENT_ID = 'agt_12345678-1234-1234-1234-123456789abc'
const directories: string[] = []
async function directory() {
  const made = await mkdtemp(join(tmpdir(), 'latch-trail-'))
  directories.push(made)
  return made
}
afterEach(async () => {
  await Promise.all(trails.splice(0).map(trail => trail.settled()))
  await Promise.all(directories.splice(0).map(made => rm(made, { recursive: true, force: true })))
})

describe('handoff trail', () => {
  it('keeps where a source was handed off across a restart, in a 0600 file without the brief', async () => {
    const dir = await directory()
    const trail = createHandoffTrail({ directory: dir, now: () => new Date('2026-12-24T01:02:03.456Z') })
    expect(await trail.get('sess-1')).toBeUndefined()
    const stored = await trail.put({
      sourceKey: 'sess-1',
      hostId: HOST_ID,
      hostName: ' build\u0000box ',
      mode: 'code',
      sessionId: 'sess_cloud_1',
      brief: 'SECRET-BRIEF',
      agentId: AGENT_ID,
    })
    expect(stored).toEqual({
      sourceKey: 'sess-1',
      hostId: HOST_ID,
      hostName: 'build box',
      mode: 'code',
      sessionId: 'sess_cloud_1',
      at: '2026-12-24T01:02:03Z',
    })
    await trail.settled()
    const file = join(dir, 'handoff-trail.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const text = await readFile(file, 'utf8')
    expect(text).not.toContain('SECRET-BRIEF')
    expect(JSON.parse(text)).toEqual({ version: 1, entries: [stored] })

    // A second app process reads the same answer.
    const reopened = createHandoffTrail({ directory: dir })
    expect(await reopened.get('sess-1')).toEqual(stored)
    expect(await reopened.remove('sess-1')).toBe(true)
    expect(await reopened.remove('sess-1')).toBe(false)
    await reopened.settled()
    expect(await createHandoffTrail({ directory: dir }).get('sess-1')).toBeUndefined()
  })

  it('replaces the entry of a source handed off again and drops the oldest past the cap', async () => {
    const dir = await directory()
    let tick = Date.parse('2026-12-24T00:00:00Z')
    const trail = createHandoffTrail({ directory: dir, now: () => new Date((tick += 1000)) })
    for (let index = 0; index < 201; index++) {
      await trail.put({ sourceKey: `sess-${index}`, hostId: HOST_ID, hostName: 'box', mode: 'agent', agentId: AGENT_ID })
    }
    expect(await trail.get('sess-0')).toBeUndefined()
    expect(await trail.get('sess-1')).toMatchObject({ mode: 'agent', agentId: AGENT_ID })
    const again = await trail.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'code', sessionId: 'sess_new' })
    expect(await trail.get('sess-1')).toEqual(again)
    await trail.settled()
    const entries = (JSON.parse(await readFile(join(dir, 'handoff-trail.json'), 'utf8')) as { entries: TrailEntry[] }).entries
    expect(entries).toHaveLength(200)
    expect(entries.at(-1)).toEqual(again)
    expect(entries.filter(entry => entry.sourceKey === 'sess-1')).toHaveLength(1)
  })

  it('keeps an unanswered request’s mark beside the confirmed handoff, by request, and drops both with the source or its computer', async () => {
    const dir = await directory()
    const other = 'c'.repeat(52)
    const first = '11111111-2222-3333-4444-555555555555'
    const second = '22222222-2222-3333-4444-555555555555'
    const trail = createHandoffTrail({ directory: dir })
    await trail.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'code', sessionId: 'sess_done' })
    // A mark needs the request it stands for; the brief is not a field it has.
    expect(await trail.mark({ sourceKey: 'sess-1', hostId: other, hostName: 'far', mode: 'code' })).toBeUndefined()
    const marked = await trail.mark({ sourceKey: 'sess-1', hostId: other, hostName: 'far', mode: 'code', requestId: first, text: '说明' })
    expect(marked).toMatchObject({ sourceKey: 'sess-1', hostId: other, unconfirmed: true })
    expect(marked).not.toHaveProperty('text')
    expect(marked).not.toHaveProperty('requestId')
    await trail.settled()
    const file = await readFile(join(dir, 'handoff-trail.json'), 'utf8')
    expect(file).toContain(first)
    expect(file).not.toContain('说明')

    // Read back after a restart; another request's settling does not take it off, its own does.
    const reopened = createHandoffTrail({ directory: dir })
    expect(await reopened.get('sess-1')).toMatchObject({ hostId: other, unconfirmed: true })
    expect(await reopened.unmark('sess-1', second)).toBe(false)
    expect(await reopened.get('sess-1')).toMatchObject({ unconfirmed: true })
    expect(await reopened.unmark('sess-1', first)).toBe(true)
    expect(await reopened.get('sess-1')).toEqual(expect.objectContaining({ hostId: HOST_ID, sessionId: 'sess_done' }))
    expect(await reopened.get('sess-1')).not.toHaveProperty('unconfirmed')

    // Forgetting the computer it was sent to takes the mark and leaves the other computer's handoff.
    await reopened.mark({ sourceKey: 'sess-1', hostId: other, hostName: 'far', mode: 'code', requestId: second })
    expect(await reopened.removeHost(other)).toBe(1)
    expect(await reopened.get('sess-1')).toMatchObject({ hostId: HOST_ID, sessionId: 'sess_done' })
    // Forgetting the source takes both.
    await reopened.mark({ sourceKey: 'sess-1', hostId: other, hostName: 'far', mode: 'code', requestId: second })
    expect(await reopened.remove('sess-1')).toBe(true)
    expect(await reopened.get('sess-1')).toBeUndefined()
    await reopened.settled()
    expect(await createHandoffTrail({ directory: dir }).get('sess-1')).toBeUndefined()
  })

  it('reads a malformed, oversized or linked file as no trail and refuses entries with nothing to open', async () => {
    const dir = await directory()
    await writeFile(join(dir, 'handoff-trail.json'), '{"version":1,"entries":[{"sourceKey":"sess-1","hostId":"nope"}', { mode: 0o600 })
    const trail = createHandoffTrail({ directory: dir })
    expect(await trail.get('sess-1')).toBeUndefined()
    // An Agent handoff without its Agent, a bad host and a bad mode are not stored.
    expect(await trail.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'agent' })).toBeUndefined()
    expect(await trail.put({ sourceKey: 'sess-1', hostId: 'short', hostName: 'box', mode: 'code' })).toBeUndefined()
    expect(await trail.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'other' })).toBeUndefined()
    expect(await trail.get('sess-1')).toBeUndefined()

    const linked = await directory()
    const elsewhere = join(await directory(), 'real.json')
    await writeFile(
      elsewhere,
      JSON.stringify({
        version: 1,
        entries: [{ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'code', at: '2026-12-24T00:00:00Z' }],
      }),
    )
    await symlink(elsewhere, join(linked, 'handoff-trail.json'))
    expect(await createHandoffTrail({ directory: linked }).get('sess-1')).toBeUndefined()
  })

  it('keeps a computer’s name within the 80 units the window accepts, without cutting a character in half', async () => {
    const dir = await directory()
    const trail = createHandoffTrail({ directory: dir })
    // 60 emoji are 60 characters and 120 UTF-16 units.
    const saved = await trail.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: '🖥'.repeat(60), mode: 'code', sessionId: 'sess_a' })
    expect(saved?.hostName).toBe('🖥'.repeat(40))
    expect(saved!.hostName.length).toBe(80)
  })

  it('never replaces a newer version’s file, and drops a forgotten computer’s entries', async () => {
    const dir = await directory()
    const newer = JSON.stringify({ version: 2, records: { kept: true } })
    await writeFile(join(dir, 'handoff-trail.json'), newer, { mode: 0o600 })
    const trail = createHandoffTrail({ directory: dir })
    // Still answers for this run, from memory.
    expect(await trail.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'code', sessionId: 'sess_a' })).toBeDefined()
    expect(await trail.get('sess-1')).toBeDefined()
    await trail.settled()
    expect(await readFile(join(dir, 'handoff-trail.json'), 'utf8')).toBe(newer)

    const own = await directory()
    const other = 'c'.repeat(52)
    const mine = createHandoffTrail({ directory: own })
    await mine.put({ sourceKey: 'sess-1', hostId: HOST_ID, hostName: 'box', mode: 'code', sessionId: 'sess_a' })
    await mine.put({ sourceKey: 'sess-2', hostId: other, hostName: 'other', mode: 'code', sessionId: 'sess_b' })
    expect(await mine.removeHost(HOST_ID)).toBe(1)
    expect(await mine.removeHost(HOST_ID)).toBe(0)
    await mine.settled()
    const text = await readFile(join(own, 'handoff-trail.json'), 'utf8')
    expect(text).not.toContain(HOST_ID)
    expect(text).toContain(other)
  })
})

describe('Cloud Handoff bridge and the trail', () => {
  const makeEvent = () => ({ senderFrame: {}, sender: {} })
  const target = {
    hostId: HOST_ID,
    canRun: true,
    harnesses: [{ id: 'codex', name: 'Codex', available: true }],
    defaultHarnessId: 'codex',
    workspaces: [],
    agents: [{ id: AGENT_ID, name: 'Linux 研发助手', available: true }],
    canDeliverAgent: true,
    reachability: { relayConfigured: true, relayConnected: false, pushConfigured: false, phonePaired: false, phoneAlerts: true },
  }

  it('records a confirmed handoff, answers trail reads only to this Mac, and forgets on a gesture', async () => {
    const dir = await directory()
    const trail = createHandoffTrail({ directory: dir })
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === '/link/api/handoff-target') return Response.json(target)
        if (path === '/link/api/tasks') return Response.json({ sessionId: 'sess_cloud_9' }, { status: 201 })
        return new Response('not found', { status: 404 })
      }),
    }
    let gesture = true
    const handler = createSessionHandoffHandler({
      senderOf: (event: { kind?: string }) => ({ kind: event.kind ?? 'full' }),
      gestureOf: () => gesture,
      proxyFor: () => proxy,
      confirm: vi.fn(async () => true),
      trail,
    })

    // Phone fields reach the page only as the Host reported them.
    const inspected = await handler(makeEvent(), 'inspect', { hostId: HOST_ID })
    expect(inspected.reachability).toEqual(target.reachability)

    expect(await handler(makeEvent(), 'trail', { sourceKey: 'sess-local' })).toEqual({ ok: true })
    const done = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      hostName: 'build-box',
      sourceKey: 'sess-local',
      mode: 'code',
      requestId: '11111111-2222-3333-4444-555555555555',
      text: '继续完成发布',
      harnessId: 'codex',
    })
    expect(done).toMatchObject({ ok: true, sessionId: 'sess_cloud_9' })
    const read = await handler(makeEvent(), 'trail', { sourceKey: 'sess-local' })
    expect(read).toMatchObject({
      ok: true,
      trail: { sourceKey: 'sess-local', hostId: HOST_ID, hostName: 'build-box', mode: 'code', sessionId: 'sess_cloud_9' },
    })
    expect(JSON.stringify(read)).not.toContain('继续完成发布')

    // Another computer's window never learns where this Mac's sessions went.
    expect(await handler({ ...makeEvent(), kind: 'remote' }, 'trail', { sourceKey: 'sess-local' })).toMatchObject({
      ok: false,
      error: 'forbidden',
    })
    gesture = false
    expect(await handler(makeEvent(), 'forget-trail', { sourceKey: 'sess-local' })).toMatchObject({ ok: false, error: 'gesture-required' })
    expect(await trail.get('sess-local')).toBeDefined()
    gesture = true
    expect(await handler(makeEvent(), 'forget-trail', { sourceKey: 'sess-local' })).toEqual({ ok: true })
    expect(await trail.get('sess-local')).toBeUndefined()
    await trail.settled()
  })

  it('leaves no trail for a delivery the destination Agent failed, and keeps unknown phone state unknown', async () => {
    const dir = await directory()
    const trail = createHandoffTrail({ directory: dir })
    const proxy = {
      handle: vi.fn(async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === '/link/api/handoff-target')
          return Response.json({ ...target, reachability: { relayConfigured: true, relayConnected: true, pushConfigured: true } })
        if (path === '/link/api/agent-deliveries')
          return Response.json({ id: 'men_1', targetAgentId: AGENT_ID, status: 'failed', failure: '已拒绝' }, { status: 201 })
        return new Response('not found', { status: 404 })
      }),
    }
    const handler = createSessionHandoffHandler({
      senderOf: () => ({ kind: 'full' }),
      gestureOf: () => true,
      proxyFor: () => proxy,
      confirm: vi.fn(async () => true),
      trail,
    })
    const inspected = await handler(makeEvent(), 'inspect', { hostId: HOST_ID })
    expect(inspected.reachability).toEqual({ relayConfigured: true, relayConnected: true, pushConfigured: true })
    const result = await handler(makeEvent(), 'handoff', {
      hostId: HOST_ID,
      sourceKey: 'sess-local',
      mode: 'agent',
      requestId: '11111111-2222-3333-4444-555555555556',
      text: '继续',
      agentId: AGENT_ID,
    })
    expect(result).toMatchObject({ ok: true, status: 'failed' })
    expect(await trail.get('sess-local')).toBeUndefined()
  })
})
