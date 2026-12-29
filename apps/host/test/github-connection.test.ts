import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, expect, test, vi } from 'vitest'
import type { CustomAgent, GitHubCliStatus, TaskDetail } from '@latch-code/protocol'
import type { ModelProvider } from '@latch-code/sdk'
import { AppError } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, installFakeGh, type FakeGh, type FakeGhPr } from '@latch-code/testkit'
import { GITHUB_OUTSIDE_LINE } from '../src/github-read.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const REPO = 'github.com/octo-org/example'
const TOKEN = `ghp_${'A'.repeat(36)}`
/** The person's message carries the reads the scripted model makes, one per step, in order. */
const STEPS = 'STEPS '

function pr(number: number): FakeGhPr {
  return {
    number,
    url: `https://${REPO}/pull/${number}`,
    title: 'Add the currency filter',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: '',
    headRefName: 'feature',
    baseRefName: 'main',
    headRefOid: null,
    isCrossRepository: false,
    statusCheckRollup: [],
    reviews: [],
    comments: [],
    lineComments: [],
    author: { login: 'octocat' },
    body: 'Filters by currency.',
  }
}

async function setup(options: { webPublicFetch?: () => Promise<Response>; githubAvatarFetch?: (url: string) => Promise<Response> } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-github-connection-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const gh = await installFakeGh(join(root, 'gh'), {
    repo: REPO,
    login: 'octocat',
    prs: [pr(12)],
    issues: [{ number: 7, title: 'Totals are off', state: 'OPEN', author: { login: 'octocat' }, body: 'Steps follow.' }],
  })
  cleanups.push(async () => expect(await gh.violations()).toEqual([]))
  const seen = { tools: [] as string[][], systems: [] as string[], outputs: [] as string[] }
  const provider: ModelProvider = {
    id: 'github-fixture',
    name: 'GitHub fixture',
    model: 'test',
    async *stream({ messages, tools }) {
      seen.tools.push((tools ?? []).map(tool => tool.name))
      seen.systems.push(
        messages
          .filter(message => message.role === 'system')
          .map(message => message.content)
          .join('\n'),
      )
      const last = messages.at(-1)!
      if (last.role === 'tool') seen.outputs.push(last.content)
      const at = messages.findLastIndex(message => message.role === 'user')
      const text = at >= 0 ? messages[at]!.content : ''
      const steps = text.includes(STEPS) ? (JSON.parse(text.slice(text.indexOf(STEPS) + STEPS.length).split('\n')[0]!) as unknown[]) : []
      const step = steps[messages.slice(at + 1).filter(message => message.role === 'tool').length]
      if (step) {
        // A step is github_read's arguments, or `{ tool, args }` for another tool.
        const other = step as { tool?: string; args?: Record<string, unknown> }
        const call = other.tool
          ? { id: randomUUID(), name: other.tool, arguments: other.args ?? {} }
          : { id: randomUUID(), name: 'github_read', arguments: step as Record<string, unknown> }
        yield { type: 'tool-call', call }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      { id: 'github-fixture', name: 'GitHub fixture', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) },
    ],
    githubCli: { shell: gh.shell, hostEnv: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root, GH_TOKEN: TOKEN } },
    ...(options.webPublicFetch ? { webPublicFetch: options.webPublicFetch } : {}),
    ...(options.githubAvatarFetch ? { githubAvatarFetch: options.githubAvatarFetch } : {}),
  })
  cleanups.push(() => host.close())
  const user = await host.enroll({ listener: 'unix' })
  const agent = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Reviewer', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
  })
  const chat = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt: 'Hello' },
  })
  await settled(user, chat.sessionId)
  return { host, gh, user, agent, sessionId: chat.sessionId, seen }
}

type User = Awaited<ReturnType<TestHost['enroll']>>

const settled = (user: User, sessionId: string) =>
  expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')

const ask = (user: User, sessionId: string, steps: unknown[], words = 'Read these') =>
  user.json(`tasks/${sessionId}/prompt`, {
    method: 'POST',
    body: { requestId: randomUUID(), prompt: `${words}\n${STEPS}${JSON.stringify(steps)}` },
  })

async function patch(user: User, id: string, change: Record<string, unknown>) {
  const { agent } = await user.json<{ agent: CustomAgent }>(`custom-agents/${id}`)
  return user.request(`custom-agents/${id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: agent.revision, ...change },
  })
}

async function audit(host: TestHost) {
  return (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
}

function failAudit(host: TestHost, failing: (action: string) => boolean) {
  const append = host.host.security.audit.append.bind(host.host.security.audit)
  const spy = vi
    .spyOn(host.host.security.audit, 'append')
    .mockImplementation(event =>
      failing(event.action) ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
  cleanups.push(async () => spy.mockRestore())
  return spy
}

const readCalls = async (gh: FakeGh) => (await gh.calls()).filter(args => args[1] === 'view')

test('github_read joins only an Agent with GitHub on and gh logged in; the guidance only then; status never carries a token', async () => {
  const { host, gh, user, agent, sessionId, seen } = await setup()
  expect(seen.tools.at(-1)).not.toContain('github_read')
  expect(seen.systems.at(-1)).not.toContain('github_read')

  const status = await user.json<GitHubCliStatus>('github/status')
  expect(status).toEqual({ gh: 'ready', hosts: [{ host: 'github.com', login: 'octocat' }] })
  const narrow = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
  expect((await narrow.request('github/status')).status).toBe(403)
  expect(await gh.calls()).toEqual([['auth', 'status']])

  // A grant whose record cannot be written is not made.
  const spy = failAudit(host, action => action === 'agent.changed')
  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'] })).status).toBe(503)
  spy.mockRestore()
  expect((await user.json<{ agent: CustomAgent }>(`custom-agents/${agent.id}`)).agent.canUseGitHub).toBeUndefined()
  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'] })).status).toBe(200)

  await ask(user, sessionId, [])
  await settled(user, sessionId)
  expect(seen.tools.at(-1)).toContain('github_read')
  expect(seen.systems.at(-1)).toContain('github_read')

  // Logged out: not offered on the next run.
  await gh.update(state => {
    state.loggedIn = false
  })
  // A fresh answer at most every two seconds, however often it is asked for.
  await expect
    .poll(() => user.json<GitHubCliStatus>('github/status?refresh=1'), { timeout: 10_000, interval: 500 })
    .toEqual({
      gh: 'logged-out',
      hosts: [],
    })
  await ask(user, sessionId, [])
  await settled(user, sessionId)
  expect(seen.tools.at(-1)).not.toContain('github_read')

  // An Agent that works on another computer has none of it here.
  await gh.update(state => {
    state.loggedIn = true
  })
  await expect
    .poll(async () => (await user.json<GitHubCliStatus>('github/status?refresh=1')).gh, { timeout: 10_000, interval: 500 })
    .toBe('ready')
  expect((await patch(user, agent.id, { workComputer: { hostId: 'b'.repeat(52), agentId: `agt_${randomUUID()}` } })).status).toBe(200)
  await ask(user, sessionId, [{ repo: 'octo-org/example', number: 12 }]).catch(() => undefined)
  expect(await readCalls(gh)).toEqual([])
  for (const args of await gh.calls()) expect(args).toEqual(['auth', 'status'])
}, 60_000)

test('a watched repository reads freely until outside content enters the run; then it asks; a link the person typed stays free', async () => {
  const { host, gh, user, agent, sessionId, seen } = await setup()
  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'] })).status).toBe(200)
  await user.json('github/status')

  // Watched: no question.
  await ask(user, sessionId, [{ repo: 'octo-org/example', number: 12 }])
  await settled(user, sessionId)
  expect(seen.outputs.at(-1)!.split('\n')[0]).toBe(GITHUB_OUTSIDE_LINE)
  expect(seen.outputs.at(-1)).toContain('Title: Add the currency filter')

  // The second read of the run follows outside content: it asks, and runs once allowed.
  await ask(user, sessionId, [
    { repo: 'octo-org/example', number: 12 },
    { repo: 'octo-org/example', number: 7 },
  ])
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals.length, { timeout: 20_000 }).toBe(1)
  const approval = (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]!
  expect(approval).toMatchObject({ toolName: 'github_read', risk: 'R2' })
  expect((await readCalls(gh)).length).toBe(2)
  await user.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
  await settled(user, sessionId)
  expect(seen.outputs.at(-1)).toContain('Issue octo-org/example#7')

  // A repository it does not watch asks even first; the very link the person typed does not, after outside content too.
  await patch(user, agent.id, { githubRepos: ['octo-org/other'] })
  await ask(user, sessionId, [{ repo: 'octo-org/example', number: 12 }], 'Look at https://github.com/octo-org/example/issues/7 first')
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals.length, { timeout: 20_000 }).toBe(1)
  const second = (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]!
  await user.json(`approvals/${second.id}`, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })
  await settled(user, sessionId)
  const before = (await readCalls(gh)).length
  await ask(
    user,
    sessionId,
    [{ url: 'https://github.com/octo-org/example/issues/7' }, { url: 'https://github.com/octo-org/example/issues/7' }],
    'Look at https://github.com/octo-org/example/issues/7 again',
  )
  await settled(user, sessionId)
  expect((await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals).toEqual([])
  expect((await readCalls(gh)).length).toBe(before + 2)
  expect(seen.outputs.at(-1)).toContain('Issue octo-org/example#7')

  const reads = (await audit(host)).filter(record => record.action === 'github.read').map(record => record.detail.grant)
  expect(reads).toEqual(['watched', 'watched', 'approved', 'named', 'named'])
  const details = JSON.stringify((await audit(host)).filter(record => record.action === 'github.read'))
  expect(details).not.toContain('octo-org')
  expect(details).not.toContain('currency')
}, 60_000)

test('turning GitHub off stops a read in flight, even when the change cannot be recorded', async () => {
  const { host, gh, user, agent, sessionId, seen } = await setup()
  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'] })).status).toBe(200)
  await user.json('github/status')
  await gh.update(state => {
    state.readDelayMs = 2_000
  })
  await ask(user, sessionId, [{ repo: 'octo-org/example', number: 12 }])
  await expect.poll(async () => (await readCalls(gh)).length, { timeout: 10_000 }).toBe(1)
  failAudit(host, action => action === 'agent.changed')
  const off = await patch(user, agent.id, { canUseGitHub: false })
  expect(off.status).toBe(200)
  expect(off.headers.get('x-latch-audit')).toBe('failed')
  await settled(user, sessionId)
  expect(seen.outputs.at(-1)).not.toContain('Add the currency filter')
  expect(seen.outputs.at(-1)).toContain('GitHub')
  expect((await audit(host)).filter(record => record.action === 'github.read')).toHaveLength(1)
}, 60_000)

test('a page read earlier in the run makes a watched read ask; a read whose record cannot be written does not run', async () => {
  const webPublicFetch = vi.fn(async () => new Response('Public article'))
  const { host, gh, user, agent, sessionId } = await setup({ webPublicFetch })
  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'], canSearchWeb: true })).status).toBe(200)
  await user.json('github/status')
  await ask(user, sessionId, [
    { tool: 'web_fetch', args: { url: 'https://article.example/' } },
    { repo: 'octo-org/example', number: 12 },
  ])
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals.length, { timeout: 20_000 }).toBe(1)
  expect(webPublicFetch).toHaveBeenCalledTimes(1)
  expect((await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]).toMatchObject({ toolName: 'github_read', risk: 'R2' })
  expect(await readCalls(gh)).toEqual([])
  const approval = (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]!
  await user.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })
  await settled(user, sessionId)

  failAudit(host, action => action === 'github.read')
  await ask(user, sessionId, [{ repo: 'octo-org/example', number: 12 }])
  await settled(user, sessionId)
  expect(await readCalls(gh)).toEqual([])
}, 60_000)

test("the other order: in the person's own turn, web_fetch after a github_read asks; web_search does not", async () => {
  const search = createServer((req, res) => {
    if (req.url?.startsWith('/search')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: [{ title: 'Search hit', url: 'https://article.example/hit', content: 'A found page.' }] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(resolve => search.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise(resolve => search.close(resolve)))
  const address = search.address() as AddressInfo
  const webPublicFetch = vi.fn(async () => new Response('Public article'))
  const { host, gh, user, agent, sessionId, seen } = await setup({ webPublicFetch })
  const configured = await user.confirmed('web-search', {
    method: 'PUT',
    body: { requestId: randomUUID(), enabled: true, presetId: 'searxng', baseURL: `http://127.0.0.1:${address.port}` },
  })
  expect(configured.status).toBe(200)
  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'], canSearchWeb: true })).status).toBe(200)
  await user.json('github/status')
  await ask(user, sessionId, [
    { repo: 'octo-org/example', number: 12 },
    { tool: 'web_fetch', args: { url: 'https://article.example/' } },
    { tool: 'web_search', args: { query: 'currency filter' } },
  ])
  // The page's address could carry what the read returned, so the fetch waits for the person.
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals.length, { timeout: 20_000 }).toBe(1)
  const waiting = (await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]!
  expect(waiting.toolName).toBe('web_fetch')
  expect(webPublicFetch).not.toHaveBeenCalled()
  await user.json(`approvals/${waiting.id}`, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })
  await settled(user, sessionId)
  expect((await user.json<TaskDetail>(`tasks/${sessionId}`)).approvals).toEqual([])
  expect(await readCalls(gh)).toHaveLength(1)
  expect(webPublicFetch).not.toHaveBeenCalled()
  expect(seen.outputs.at(-1)).toContain('Search hit')
}, 60_000)

test('through the ACP tool gateway: listed only when on, a watched read runs, and one that would ask is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-github-acp-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const gh = await installFakeGh(join(root, 'gh'), { repo: REPO, login: 'octocat', prs: [pr(12)] })
  cleanups.push(async () => expect(await gh.violations()).toEqual([]))
  const host = await startTestHost({ githubCli: { shell: gh.shell, hostEnv: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root } } })
  cleanups.push(() => host.close())
  const user = await host.enroll({ listener: 'unix' })
  await user.confirmedJson('agents', {
    body: { id: 'github-acp', name: 'Fake ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
  })
  const agent = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Reviewer', requestId: randomUUID(), harnessId: 'github-acp', mode: 'agent', skills: [] },
  })
  await user.json('github/status')
  const lastReply = async (sessionId: string) =>
    (await user.json<TaskDetail>(`tasks/${sessionId}`)).messages.findLast(message => message.role === 'assistant')?.text ?? ''
  const chat = await user.confirmedJson<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'mcp-list latch-browser' },
  })
  await settled(user, chat.sessionId)
  const off = await lastReply(chat.sessionId)
  expect(off).toContain('list_personal_agents')
  expect(off).not.toContain('github_read')

  expect((await patch(user, agent.id, { canUseGitHub: true, githubRepos: ['octo-org/example'] })).status).toBe(200)
  const turn = async (prompt: string) => {
    await user.confirmedJson(`tasks/${chat.sessionId}/prompt`, { body: { requestId: randomUUID(), prompt } })
    await settled(user, chat.sessionId)
    return lastReply(chat.sessionId)
  }
  expect(await turn('mcp-list latch-browser')).toContain('github_read')
  const read = (args: object) => `browser ${JSON.stringify([{ tool: 'github_read', args }])}`
  expect(await turn(read({ repo: 'octo-org/example', number: 12 }))).toContain('github_read: ok')
  expect(await readCalls(gh)).toHaveLength(1)
  const refused = await turn(read({ repo: 'octo-org/other', number: 3 }))
  expect(refused).toContain('github_read: error')
  expect(refused).toContain('要先经你批准')
  expect(await readCalls(gh)).toHaveLength(1)
  expect((await audit(host)).filter(record => record.action === 'github.read').map(record => record.detail.grant)).toEqual(['watched'])
}, 60_000)

test('github/link-summaries requires all-data view access and queries only items actually cited in the session', async () => {
  const { host, gh, user } = await setup()
  await gh.update(state => {
    state.prs.push(
      {
        number: 89,
        url: 'https://github.com/octo-org/example/pull/89',
        title: 'Rich PR card',
        state: 'MERGED',
        isDraft: false,
        reviewDecision: 'APPROVED',
        headRefName: 'feat/links',
        baseRefName: 'main',
        headRefOid: 'a'.repeat(40),
        isCrossRepository: false,
        author: { login: 'octocat' },
        additions: 18,
        deletions: 4,
        changedFiles: 2,
        statusCheckRollup: [],
        reviews: [],
        comments: [],
        lineComments: [],
      },
      {
        number: 99,
        url: 'https://github.com/octo-org/example/pull/99',
        title: 'Uncited PR must never be queried',
        state: 'OPEN',
        isDraft: false,
        reviewDecision: '',
        headRefName: 'secret-branch',
        baseRefName: 'main',
        headRefOid: null,
        isCrossRepository: false,
        statusCheckRollup: [],
        reviews: [],
        comments: [],
        lineComments: [],
      },
    )
  })
  const created = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), prompt: 'See https://github.com/octo-org/example/pull/89 please' },
  })
  await settled(user, created.sessionId)

  const narrow = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
  const denied = await narrow.request('github/link-summaries', {
    method: 'POST',
    body: {
      sessionId: created.sessionId,
      items: [{ host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 89 }],
    },
  })
  expect(denied.status).toBe(403)

  const response = await user.json<{ items: Array<{ number: number; title: string; additions?: number; state: string }> }>(
    'github/link-summaries',
    {
      method: 'POST',
      body: {
        sessionId: created.sessionId,
        items: [
          { host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 89 },
          { host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 99 },
        ],
      },
    },
  )
  expect(response.items).toHaveLength(1)
  expect(response.items[0]).toMatchObject({ number: 89, title: 'Rich PR card', additions: 18, state: 'merged' })
}, 60_000)

function testAvatarPng(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const kind = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([kind, data])) >>> 0, 0)
    return Buffer.concat([len, kind, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(16, 0)
  ihdr.writeUInt32BE(16, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((1 + 16 * 3) * 16)
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

test('github/avatars serves only warmed logins for authorized scopes with strict security headers and zero outbound fetch on GET', async () => {
  const png = testAvatarPng()
  const avatarFetch = vi.fn(async (url: string) => {
    expect(url).toBe('https://avatars.githubusercontent.com/octocat?s=64')
    return new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })
  })
  const { host, user } = await setup({ githubAvatarFetch: avatarFetch })

  const snapshot = await user.json<{ catalog?: { features?: { githubAvatars?: boolean } } }>('snapshot')
  expect(snapshot.catalog?.features?.githubAvatars).toBe(true)

  // Before any PR summary is observed, GET returns 404 and triggers zero outbound requests.
  const unadmitted = await user.request('github/avatars/octocat')
  expect(unadmitted.status).toBe(404)
  expect(avatarFetch).not.toHaveBeenCalled()

  // Citing PR #12 and querying link-summaries warms `octocat` under `all` scope.
  const created = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), prompt: 'Review https://github.com/octo-org/example/pull/12 please' },
  })
  await settled(user, created.sessionId)
  const summaries = await user.json<{ items: Array<{ author?: string }> }>('github/link-summaries', {
    method: 'POST',
    body: {
      sessionId: created.sessionId,
      items: [{ host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 12 }],
    },
  })
  expect(summaries.items[0]?.author).toBe('octocat')

  // `work` device is refused 403; `files` device cannot read an `all`-only warmed avatar (404).
  const workDevice = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
  expect((await workDevice.request('github/avatars/octocat')).status).toBe(403)
  const filesDevice = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'files' })
  expect((await filesDevice.request('github/avatars/octocat')).status).toBe(404)

  // Authorized `all` device receives the cached PNG with strict headers and ETag 304 support.
  const ok = await user.request('github/avatars/octocat')
  expect(ok.status).toBe(200)
  expect(ok.headers.get('content-type')).toBe('image/png')
  expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
  expect(ok.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
  expect(ok.headers.get('cross-origin-resource-policy')).toBe('same-origin')
  expect(ok.headers.get('cache-control')).toBe('private, no-store')
  const etag = ok.headers.get('etag')
  expect(etag).toMatch(/^"[a-f0-9]{32}"$/u)
  expect(Buffer.from(await ok.arrayBuffer()).equals(png)).toBe(true)

  const cached = await user.request('github/avatars/octocat', { headers: { 'if-none-match': etag! } })
  expect(cached.status).toBe(304)
  // Still only the single warm fetch from link-summaries; GET never triggered another outbound request.
  expect(avatarFetch).toHaveBeenCalledTimes(1)
}, 60_000)
