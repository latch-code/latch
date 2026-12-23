import http from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '@latch-code/sdk'
import { PERMISSION_FACTS, RELEASE_CLAIM, RPC, RpcError } from '../src/protocol.ts'
import { opencodeProfile } from '../src/profiles/opencode.ts'
import { elicitationAsk } from '../src/questions.ts'
import { formSchema, formAnswer } from '../src/wires/opencode-events.ts'
import { openWire } from '../src/wires/index.ts'
import { latchConfig, messageId, opencodeArgs } from '../src/wires/opencode.ts'
import { ConnectionClosed, ConnectionStopping, RequestTimeout, type ExitInfo } from '../src/wires/process.ts'
import type { AgentWire } from '../src/wires/types.ts'

/**
 * A stand-in for `opencode serve`: the child only reports its pid, arguments and password to the test's own server, which
 * plays OpenCode 2.2.6's API and event stream, then says where it listens as the real one does.
 */
const STUB = `#!/usr/bin/env node
const http = require('node:http')
const port = Number(process.env.FAKE_PORT)
const body = JSON.stringify({ pid: process.pid, argv: process.argv, password: process.env.OPENCODE_PASSWORD, legacy: process.env.OPENCODE_SERVER_PASSWORD, user: process.env.OPENCODE_SERVER_USERNAME, config: process.env.OPENCODE_CONFIG_CONTENT })
const request = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/__register', headers: { 'content-type': 'application/json' } }, response => {
  response.resume()
  response.on('end', () => {
    process.stderr.write('debug: password is ' + process.env.OPENCODE_PASSWORD + '\\n')
    process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + port }) + '\\n')
  })
})
request.end(body)
// As \`serve --stdio\`: the server's lease ends with its standard input.
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
setInterval(() => {}, 1000)
`

interface Seen {
  method: string
  path: string
  authorization?: string
  body?: unknown
}

interface Registered {
  pid: number
  argv: string[]
  password?: string
  legacy?: string
  user?: string
  config?: string
}

type Route = (body: unknown, path: string) => { status?: number; body?: unknown; replyAfter?: Promise<void> } | undefined

const MODELS = [
  {
    id: 'fake-model',
    modelID: 'fake-model',
    providerID: 'latch',
    name: 'fake-model',
    enabled: true,
    variants: [{ id: 'low' }, { id: 'high' }],
    limit: { context: 100000 },
  },
  { id: 'fake-two', modelID: 'fake-two', providerID: 'latch', name: 'fake-two', enabled: true, variants: [], limit: { context: 50000 } },
  { id: 'off', modelID: 'off', providerID: 'other', name: 'Off', enabled: false, variants: [] },
]
const AGENTS = [
  { id: 'build', name: 'Build', mode: 'primary', hidden: false, description: 'The default agent.' },
  { id: 'general', name: 'General', mode: 'subagent', hidden: false },
  { id: 'title', name: 'Title', mode: 'primary', hidden: true },
  { id: 'plan', name: 'Plan', mode: 'primary', hidden: false, description: 'Read-only agent.' },
  { id: 'auto-edit', name: 'auto-edit', mode: 'primary', hidden: false, description: 'x' },
  { id: 'yolo', name: 'yolo', mode: 'primary', hidden: false, description: 'y' },
]

async function startFake(options: { version?: string; wrongPid?: boolean; noApi?: boolean } = {}) {
  const seen: Seen[] = []
  const streams = new Set<http.ServerResponse>()
  const routes = new Map<string, Route>()
  let registered!: (value: Registered) => void
  const child = new Promise<Registered>(resolve => {
    registered = resolve
  })
  let pid = 0
  const sessions = new Map<string, Record<string, unknown>>()
  let password = ''
  const server = http.createServer((request, response) => {
    let text = ''
    request.on('data', chunk => (text += chunk))
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://x')
      const body = text ? (JSON.parse(text) as unknown) : undefined
      const reply = (status: number, value?: unknown) => {
        response.writeHead(status, value === undefined ? {} : { 'content-type': 'application/json' })
        response.end(value === undefined ? undefined : JSON.stringify(value))
      }
      if (url.pathname === '/__register') {
        const info = body as Registered
        pid = info.pid
        password = info.password ?? ''
        registered(info)
        return reply(204)
      }
      seen.push({ method: request.method ?? '', path: `${url.pathname}${url.search}`, authorization: request.headers.authorization, body })
      if (request.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`)
        return reply(401, { _tag: 'UnauthorizedError', message: 'Unauthorized' })
      const key = `${request.method} ${url.pathname}`
      const custom = routes.get(key)?.(body, url.pathname)
      if (custom) return void Promise.resolve(custom.replyAfter).then(() => reply(custom.status ?? 200, custom.body))
      if (key === 'GET /api/event') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', data: {} })}\n\n`)
        streams.add(response)
        response.on('close', () => streams.delete(response))
        return
      }
      if (options.noApi && url.pathname.startsWith('/api/')) return reply(404, { message: 'Not Found' })
      if (key === 'GET /api/info')
        return reply(200, { version: options.version ?? '2.2.6', pid: options.wrongPid ? pid + 1 : pid, urls: [], paths: { tmp: '/tmp' } })
      if (key === 'GET /api/plugin') return reply(200, { data: [{ id: 'core' }] })
      if (key === 'GET /api/model') return reply(200, { data: MODELS })
      if (key === 'GET /api/model/default') return reply(200, { data: MODELS[0] })
      if (key === 'GET /api/agent') return reply(200, { data: AGENTS })
      if (key === 'GET /api/command') return reply(200, { data: [{ name: 'review', description: 'review changes' }, { name: 'compact' }] })
      if (key === 'GET /api/session/active') return reply(200, { data: {} })
      if (key === 'POST /api/session') {
        const id = `ses_${sessions.size + 1}`
        const location = (body as { location: { directory: string } }).location
        const session = { id, projectID: 'p', cost: 0, tokens: {}, time: { created: 1, updated: 2 }, location }
        sessions.set(id, session)
        return reply(200, { data: session })
      }
      const sessionMatch = /^\/api\/session\/([^/]+)(\/.*)?$/u.exec(url.pathname)
      if (sessionMatch) {
        const session = sessions.get(sessionMatch[1]!)
        if (!session) return reply(404, { _tag: 'SessionNotFoundError', sessionID: sessionMatch[1], message: 'not found' })
        const rest = sessionMatch[2] ?? ''
        if (request.method === 'GET' && rest === '') return reply(200, { data: { ...session, cost: 0.25 } })
        if (rest === '/prompt' || rest === '/compact' || rest === '/synthetic')
          return reply(200, { data: { id: (body as { id?: string }).id ?? 'msg_x', sessionID: session.id, type: 'user' } })
        if (rest === '/interrupt') return reply(200, { interrupted: true })
        if (rest === '/model' || rest === '/agent' || rest === '/command' || rest.endsWith('/reply')) return reply(204)
        if (rest === '/message') return reply(200, { data: [], cursor: {} })
        if (request.method === 'GET' && rest.startsWith('/message/'))
          return reply(404, { _tag: 'MessageNotFoundError', sessionID: session.id, messageID: rest.slice('/message/'.length) })
        if (request.method === 'DELETE') return reply(204)
        return reply(204)
      }
      if (request.method === 'PUT' && url.pathname.startsWith('/api/experimental/mcp/')) return reply(200, { data: {} })
      reply(404, { _tag: 'NotFound', message: 'no route' })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    port,
    seen,
    child,
    routes,
    sessions,
    emit(type: string, data: Record<string, unknown>) {
      const line = `data: ${JSON.stringify({ id: `evt_${type}`, type, data })}\n\n`
      for (const stream of streams) stream.write(line)
    },
    /** Writes raw event-stream text, for events cut across writes. */
    write(text: string) {
      for (const stream of streams) stream.write(text)
    },
    dropStreams() {
      for (const stream of streams) stream.destroy()
    },
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

type Fake = Awaited<ReturnType<typeof startFake>>

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function open(
  fake: Fake,
  answer?: (method: string, params: unknown) => Promise<unknown>,
  extraEnv: Record<string, string> = {},
  options: { maxLineBytes?: number } = {},
) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'latch-opencode-wire-')))
  const tmp = join(cwd, 'tmp')
  await mkdir(tmp, { mode: 0o700 })
  const program = join(cwd, 'opencode-stub')
  await writeFile(program, STUB)
  await chmod(program, 0o755)
  const updates: Array<{ sessionId: string; update: Record<string, unknown> }> = []
  const requests: Array<{ method: string; params: unknown }> = []
  const notes: Array<{ method: string; params: unknown }> = []
  let exit: ExitInfo | undefined
  const wire: AgentWire = openWire(
    'opencode',
    {
      command: program,
      args: [],
      cwd,
      env: {
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
        FAKE_PORT: String(fake.port),
        OPENCODE_SERVER_USERNAME: 'someone',
        TMPDIR: tmp,
        OPENCODE_CONFIG_CONTENT: opencodeProfile.permission.defaultEnv.OPENCODE_CONFIG_CONTENT!,
        ...extraEnv,
      },
      maxLineBytes: options.maxLineBytes ?? 1024 * 1024,
      redact: text => text,
    },
    {
      request: async (method, params) => {
        requests.push({ method, params })
        if (!answer) throw new RpcError(RPC.methodNotFound, 'none')
        return answer(method, params)
      },
      notification: (method, params) => {
        if (method === 'session/update') updates.push(params as (typeof updates)[number])
        else notes.push({ method, params })
      },
      exit: info => {
        exit = info
      },
    },
  )
  cleanups.push(async () => {
    await wire.stop('kill', 1000)
    await rm(cwd, { recursive: true, force: true })
  })
  return { wire, cwd, tmp, updates, requests, notes, exit: () => exit }
}

async function started(answer?: (method: string, params: unknown) => Promise<unknown>) {
  const fake = await startFake()
  cleanups.push(fake.close)
  const opened = await open(fake, answer)
  const init = await opened.wire.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { compaction: {} } } }, 10_000)
  const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as {
    sessionId: string
    configOptions: Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>
  }
  return { fake, ...opened, init, created }
}

const promptOf = (fake: Fake) => fake.seen.findLast(item => item.path.endsWith('/prompt'))!
const syntheticIdOf = (fake: Fake) => (fake.seen.findLast(item => item.path.endsWith('/synthetic'))!.body as { id: string }).id

async function beginSteerableTurn(fake: Fake, wire: AgentWire, sessionID: string, text: string) {
  fake.routes.set('GET /api/session/active', () => ({ body: { data: { [sessionID]: { status: 'running' } } } }))
  const turn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text }] })
  turn.catch(() => {})
  await vi.waitFor(() => expect(promptOf(fake).body).toMatchObject({ text }))
  fake.emit('session.execution.started', { sessionID })
  fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
  return { turn }
}

describe('OpenCode server wire', () => {
  it('starts the server on a loopback port it picks, with the password only in its environment', async () => {
    const { fake, init, wire } = await started()
    const child = await fake.child
    expect(child.argv.slice(-9)).toEqual([
      'serve',
      '--stdio',
      '--hostname',
      '127.0.0.1',
      '--port',
      '0',
      '--print-logs',
      '--log-level',
      'warn',
    ])
    expect(child.password).toMatch(/^[\w-]{40,}$/u)
    expect(child.legacy).toBe(child.password)
    expect(child.user).toBeUndefined()
    expect(child.argv.join(' ')).not.toContain(child.password)
    expect(init).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: 'OpenCode', version: '2.2.6' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {}, list: {}, close: {}, delete: {} },
      },
    })
    // Every request carries the password; none puts it anywhere else.
    expect(fake.seen.length).toBeGreaterThan(3)
    for (const item of fake.seen) {
      expect(item.authorization).toBe(`Basic ${Buffer.from(`opencode:${child.password}`).toString('base64')}`)
      expect(item.path).not.toContain(child.password!)
      expect(JSON.stringify(item.body ?? null)).not.toContain(child.password!)
    }
    await vi.waitFor(() => expect(wire.stderrTail()).toContain('debug: password is'))
    expect(wire.stderrTail()).not.toContain(child.password)
  })

  it('refuses a server older than the one it was checked against, and one another process answers for', async () => {
    const old = await startFake({ version: '2.2.5' })
    cleanups.push(old.close)
    const first = await open(old)
    const refused = await first.wire.request('initialize', { protocolVersion: 1 }, 10_000).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(AppError)
    expect(refused).toMatchObject({ code: 'harness-version-unsupported' })
    expect((refused as Error).message).toContain('opencode acp')
    const other = await startFake({ wrongPid: true })
    cleanups.push(other.close)
    const second = await open(other)
    await expect(second.wire.request('initialize', { protocolVersion: 1 }, 10_000)).rejects.toThrow(/Another program/u)
  })

  it('creates a session in the folder with the ACP route’s options and registers its MCP servers', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    const { wire, cwd } = await open(fake)
    await wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const created = (await wire.request(
      'session/new',
      { cwd, mcpServers: [{ name: 'latch-skills', command: '/bin/echo', args: ['x'], env: [{ name: 'A', value: 'b' }] }] },
      10_000,
    )) as { sessionId: string; configOptions: Array<Record<string, unknown>> }
    expect(created.sessionId).toBe('ses_1')
    expect(fake.seen.find(item => item.method === 'POST' && item.path === '/api/session')?.body).toEqual({ location: { directory: cwd } })
    expect(fake.seen.find(item => item.method === 'PUT')).toMatchObject({
      path: `/api/experimental/mcp/latch-skills?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`,
      body: {
        config: {
          type: 'local',
          command: ['/bin/echo', 'x'],
          environment: { A: 'b', OPENCODE_PASSWORD: '', OPENCODE_SERVER_PASSWORD: '', LMG_TOKEN: '' },
        },
      },
    })
    const [model, effort, mode] = created.configOptions
    expect(model).toMatchObject({ id: 'model', category: 'model', currentValue: 'latch/fake-model' })
    expect((model!.options as Array<{ value: string }>).map(option => option.value)).toEqual(['latch/fake-model', 'latch/fake-two'])
    expect(effort).toMatchObject({ id: 'effort', category: 'thought_level', currentValue: 'default' })
    expect((effort!.options as Array<{ value: string }>).map(option => option.value)).toEqual(['low', 'high', 'default'])
    expect(mode).toMatchObject({ id: 'mode', category: 'mode', currentValue: 'build' })
    expect((mode!.options as Array<{ value: string }>).map(option => option.value)).toEqual(['build', 'plan', 'auto-edit', 'yolo'])
  })

  it('streams a reply, its thinking and a tool, and answers with the turn’s usage once the run ends', async () => {
    const { fake, wire, created, updates, cwd } = await started()
    const sessionID = created.sessionId
    expect(updates[0]?.update.availableCommands).toEqual([
      { name: 'review', description: 'review changes' },
      { name: 'compact', description: 'Compact the session' },
    ])
    const answer = wire.request('session/prompt', {
      sessionId: sessionID,
      prompt: [
        { type: 'text', text: 'Say hello' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'latch-attachment:1', mimeType: 'text/plain', text: 'notes' } },
      ],
    })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    const sent = promptOf(fake).body as { id: string; text: string; files: unknown[]; delivery: string }
    expect(sent.id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u)
    expect(sent).toMatchObject({
      text: 'Say hello\n[latch-attachment:1]\nnotes',
      files: [{ uri: 'data:image/png;base64,AAAA', name: 'image' }],
      delivery: 'steer',
    })
    let settled = false
    void answer.then(() => (settled = true))
    const m = 'msg_a'
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: sent.id })
    fake.emit('session.step.started', { sessionID, assistantMessageID: m })
    fake.emit('session.reasoning.delta', { sessionID, assistantMessageID: m, ordinal: 0, delta: 'thinking' })
    fake.emit('session.text.delta', { sessionID, assistantMessageID: m, ordinal: 0, delta: 'Hello' })
    fake.emit('session.tool.input.started', { sessionID, assistantMessageID: m, id: 'call_1', name: 'shell' })
    fake.emit('session.tool.called', { sessionID, assistantMessageID: m, id: 'call_1', input: { command: 'echo hi', description: 'x' } })
    fake.emit('session.tool.success', {
      sessionID,
      assistantMessageID: m,
      id: 'call_1',
      content: [{ type: 'text', text: 'hi\n' }],
      metadata: { exit: 0 },
    })
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'stop',
      tokens: { input: 60, output: 20, reasoning: 5, cache: { read: 40, write: 2 } },
    })
    await vi.waitFor(() => expect(updates.some(item => item.update.status === 'completed')).toBe(true))
    expect(settled).toBe(false)
    fake.emit('session.execution.succeeded', { sessionID })
    expect(await answer).toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 60, outputTokens: 20, totalTokens: 127, thoughtTokens: 5, cachedReadTokens: 40, cachedWriteTokens: 2 },
      _meta: {},
    })
    const kinds = updates.map(item => item.update.sessionUpdate)
    expect(kinds[0]).toBe('available_commands_update')
    expect(kinds.filter(kind => kind === 'available_commands_update')).toHaveLength(1)
    expect(updates.find(item => item.update.sessionUpdate === 'agent_thought_chunk')?.update).toMatchObject({
      messageId: 'msg_a:reasoning:0',
      content: { type: 'text', text: 'thinking' },
    })
    expect(updates.find(item => item.update.sessionUpdate === 'agent_message_chunk')?.update).toMatchObject({
      messageId: m,
      content: { text: 'Hello' },
    })
    expect(updates.find(item => item.update.sessionUpdate === 'tool_call')?.update).toMatchObject({
      toolCallId: 'call_1',
      name: 'shell',
      kind: 'execute',
      status: 'pending',
    })
    expect(updates.find(item => item.update.status === 'in_progress')?.update).toMatchObject({
      title: 'echo hi',
      rawInput: { command: 'echo hi', cwd },
      locations: [{ path: cwd }],
    })
    expect(updates.find(item => item.update.status === 'completed')?.update).toMatchObject({
      content: [{ type: 'content', content: { type: 'text', text: 'hi\n' } }],
      exitCode: 0,
      rawOutput: { metadata: { exit: 0 } },
    })
    expect(updates.at(-1)?.update).toEqual({
      sessionUpdate: 'usage_update',
      used: 127,
      size: 100000,
      cost: { amount: 0.25, currency: 'USD' },
    })
  })

  it('reads events cut anywhere across writes, with CRLF line ends, no space after `data:` and data over several lines', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionID = created.sessionId
    const answer = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'Say hello' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    const event = (type: string, data: Record<string, unknown>) => JSON.stringify({ id: `evt_${type}`, type, data })
    const delta = (text: string) => event('session.text.delta', { sessionID, assistantMessageID: 'msg_a', ordinal: 0, delta: text })
    const split = delta('two')
    const cut = split.indexOf(',') + 1
    const stream = [
      `data:${event('session.execution.started', { sessionID })}\r\n\r\n`,
      `data: ${event('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })}\n\n`,
      `: a comment\r\nid: 7\r\ndata: ${event('session.step.started', { sessionID, assistantMessageID: 'msg_a' })}\r\n\r\n`,
      `data: ${delta('one')}\r\n\r\n`,
      `data: ${split.slice(0, cut)}\r\ndata:${split.slice(cut)}\r\n\r\n`,
      `data: ${delta('three')}\n\n`,
    ].join('')
    // Cut inside the prefix, between CR and LF, between an event's lines and inside its JSON.
    const cuts = [3, stream.indexOf('\r\n') + 1, stream.indexOf('data: {', 200) + 2, stream.indexOf(',"type"') + 4, stream.length - 3]
    let from = 0
    for (const at of [...cuts.sort((a, b) => a - b), stream.length]) {
      fake.write(stream.slice(from, at))
      from = at
      await sleep(15)
    }
    await vi.waitFor(() =>
      expect(updates.filter(item => item.update.sessionUpdate === 'agent_message_chunk').map(item => item.update.content)).toEqual([
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
        { type: 'text', text: 'three' },
      ]),
    )
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'stop',
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    fake.emit('session.execution.succeeded', { sessionID })
    await answer
  })

  it.each(['abc', ''])('coalesces complete lines and honors final shell output %j without losing the exit status', async final => {
    const { fake, wire, created, updates, cwd } = await started()
    const sessionID = created.sessionId
    const answer = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'Build it' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.step.started', { sessionID, assistantMessageID: 'msg_a' })
    fake.emit('session.tool.input.started', { sessionID, id: 'call_1', name: 'shell' })
    fake.emit('session.tool.progress', { sessionID, id: 'call_1', metadata: {} })
    fake.emit('session.tool.called', { sessionID, id: 'call_1', input: { command: 'make', description: 'x' } })
    for (const output of ['a', 'ab', 'abc\nunfinished', ...Array<string>(90).fill('abc\ndef\nunfinished')])
      fake.emit('session.tool.progress', { sessionID, id: 'call_1', metadata: { output } })
    await vi.waitFor(() => expect(updates.some(item => JSON.stringify(item.update.content)?.includes('def'))).toBe(true))
    fake.emit('session.tool.success', {
      sessionID,
      id: 'call_1',
      content: final ? [{ type: 'text', text: final }] : [],
      metadata: { exit: 2 },
    })
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'stop',
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    await vi.waitFor(() => expect(updates.some(item => item.update.status === 'completed')).toBe(true))
    fake.emit('session.execution.succeeded', { sessionID })
    await answer
    const running = updates.filter(item => item.update.status === 'in_progress').map(item => item.update)
    expect(running).toHaveLength(4)
    // Progress before the call's input is known goes out whole, as does the call; later progress adds nothing to them.
    expect(running[0]).toMatchObject({ toolCallId: 'call_1', kind: 'execute' })
    expect(running[1]).toMatchObject({ toolCallId: 'call_1', title: 'make', rawInput: { command: 'make', cwd } })
    expect(running.slice(2)).toEqual(
      ['abc\n', 'abc\ndef\n'].map(text => ({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text } }],
      })),
    )
    expect(updates.find(item => item.update.status === 'completed')?.update).toMatchObject({
      exitCode: 2,
      content: [{ type: 'content', content: { type: 'text', text: final || 'abc\ndef\n' } }],
    })
  })

  it('keeps explicit zero cache counts, sums subagent steps into the turn, and attaches consumed tokens when a later step fails', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionID = created.sessionId
    const first = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'cold' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    const firstInbox = (promptOf(fake).body as { id: string }).id
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: firstInbox })
    fake.emit('session.created', { sessionID: 'ses_sub', parentID: sessionID, title: 'Worker' })
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'tool-calls',
      tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    fake.emit('session.step.ended', {
      sessionID: 'ses_sub',
      finish: 'stop',
      tokens: { input: 100, output: 30, reasoning: 4, cache: { read: 0, write: 0 } },
    })
    fake.emit('session.execution.succeeded', { sessionID })
    expect(await first).toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 150, outputTokens: 40, totalTokens: 194, thoughtTokens: 4, cachedReadTokens: 0, cachedWriteTokens: 0 },
      _meta: {},
    })
    // Context window reflects the root session's last call (60), not the subagent's own context (134).
    expect(updates.findLast(item => item.update.sessionUpdate === 'usage_update')?.update).toMatchObject({ used: 60 })

    fake.seen.length = 0
    const second = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'fail-step-2' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    const secondInbox = (promptOf(fake).body as { id: string }).id
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: secondInbox })
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'tool-calls',
      tokens: { input: 80, output: 15, reasoning: 0, cache: { read: 20, write: 0 } },
    })
    fake.emit('session.step.failed', { sessionID, error: { type: 'provider.error', message: 'Upstream 500' } })
    fake.emit('session.execution.failed', { sessionID, error: { type: 'provider.error', message: 'Upstream 500' } })
    const failed = await second.catch((error: unknown) => error)
    expect(failed).toMatchObject({
      message: expect.stringContaining('Upstream 500'),
      data: { usage: { inputTokens: 80, outputTokens: 15, totalTokens: 115, cachedReadTokens: 20, cachedWriteTokens: 0 } },
    })
  })

  it('puts a permission request to the person and sends back allow once, always or reject', async () => {
    const decisions = ['once', 'reject', 'always']
    const { fake, wire, created, requests } = await started(async () => ({ outcome: { outcome: 'selected', optionId: decisions.shift() } }))
    const sessionID = created.sessionId
    const answer = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'run' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.tool.input.started', { sessionID, id: 'call_1', name: 'shell' })
    fake.emit('session.tool.called', { sessionID, id: 'call_1', input: { command: 'rm x' } })
    for (const id of ['per_1', 'per_2', 'per_3'])
      fake.emit('permission.asked', { id, sessionID, action: 'shell', resources: ['rm x'], source: { type: 'tool', id: 'call_1' } })
    await vi.waitFor(() => expect(fake.seen.filter(item => item.path.includes('/permission/per_')).length).toBe(3))
    expect(requests[0]).toMatchObject({
      method: 'session/request_permission',
      params: {
        sessionId: sessionID,
        toolCall: { toolCallId: 'call_1', name: 'shell', title: 'rm x', kind: 'execute', rawInput: { command: 'rm x' } },
        options: [
          { optionId: 'once', kind: 'allow_once' },
          { optionId: 'always', kind: 'allow_always' },
          { optionId: 'reject', kind: 'reject_once' },
        ],
      },
    })
    expect(fake.seen.filter(item => item.path.includes('/permission/per_')).map(item => [item.path, item.body])).toEqual([
      [`/api/session/${sessionID}/permission/per_1/reply`, { decision: 'once' }],
      [`/api/session/${sessionID}/permission/per_2/reply`, { decision: 'reject' }],
      [`/api/session/${sessionID}/permission/per_3/reply`, { decision: 'always' }],
    ])
    fake.emit('session.tool.failed', { sessionID, id: 'call_1', error: { type: 'aborted', message: 'The user declined this tool call' } })
    fake.emit('session.step.failed', { sessionID, error: { type: 'aborted', message: 'Step interrupted' } })
    fake.emit('session.execution.interrupted', { sessionID, reason: 'shutdown' })
    expect(await answer).toMatchObject({ stopReason: 'cancelled' })
  })

  it('confirms a stop only when the server says the run ended, refusing the ask still open', async () => {
    let release!: (value: unknown) => void
    const { fake, wire, created } = await started(() => new Promise(resolve => (release = resolve)))
    const sessionID = created.sessionId
    const answer = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'slow' }] })
    let settled = false
    void answer.then(() => (settled = true))
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('permission.asked', { id: 'per_9', sessionID, action: 'shell', resources: ['x'] })
    await vi.waitFor(() => expect(release).toBeDefined())
    wire.notify('session/cancel', { sessionId: sessionID })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `/api/session/${sessionID}/interrupt`)).toBe(true))
    expect(fake.seen.find(item => item.path.endsWith('/per_9/reply'))?.body).toEqual({ decision: 'reject' })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(settled).toBe(false)
    // The person's late answer is not sent again.
    release({ outcome: { outcome: 'selected', optionId: 'once' } })
    fake.emit('session.step.failed', { sessionID, error: { type: 'aborted', message: 'Step interrupted' } })
    fake.emit('session.execution.interrupted', { sessionID, reason: 'user' })
    expect(await answer).toMatchObject({ stopReason: 'cancelled' })
    expect(fake.seen.filter(item => item.path.endsWith('/per_9/reply'))).toHaveLength(1)
  })

  it('withdraws a prompt the server has not taken yet when stopped before its run starts', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId
    const answer = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'never' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    wire.notify('session/cancel', { sessionId: sessionID })
    expect(await answer).toMatchObject({ stopReason: 'cancelled' })
    const id = (promptOf(fake).body as { id: string }).id
    expect(fake.seen.some(item => item.method === 'DELETE' && item.path === `/api/session/${sessionID}/inbox/${id}`)).toBe(true)
  })

  it('fails a turn with the server’s reason, without the password', async () => {
    const { fake, wire, created } = await started()
    const child = await fake.child
    const sessionID = created.sessionId
    const answer = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'fail' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.execution.failed', {
      sessionID,
      error: { type: 'provider.invalid-request', message: `planned refusal ${child.password}` },
    })
    const error = (await answer.catch((caught: unknown) => caught)) as Error
    expect(error.message).toContain('planned refusal')
    expect(error.message).not.toContain(child.password)
    fake.routes.set('POST /api/session/ses_1/model', () => ({ status: 500, body: { message: `broke with ${child.password}` } }))
    const refused = (await wire
      .request('session/set_config_option', { sessionId: sessionID, configId: 'model', value: 'latch/fake-two' }, 5_000)
      .catch((caught: unknown) => caught)) as Error
    expect(refused.message).toContain('OpenCode answered 500')
    expect(refused.message).not.toContain(child.password)
  })

  it('changes the model, its effort and the mode through the server', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId
    const changed = (await wire.request(
      'session/set_config_option',
      { sessionId: sessionID, configId: 'effort', value: 'high' },
      5_000,
    )) as {
      configOptions: Array<{ id: string; currentValue: string }>
    }
    expect(changed.configOptions.find(option => option.id === 'effort')?.currentValue).toBe('high')
    await wire.request('session/set_config_option', { sessionId: sessionID, configId: 'mode', value: 'plan' }, 5_000)
    const model = (await wire.request(
      'session/set_config_option',
      { sessionId: sessionID, configId: 'model', value: 'latch/fake-two' },
      5_000,
    )) as {
      configOptions: Array<{ id: string; currentValue: string }>
    }
    expect(model.configOptions.map(option => [option.id, option.currentValue])).toEqual([
      ['model', 'latch/fake-two'],
      ['mode', 'plan'],
    ])
    expect(fake.seen.filter(item => item.path.endsWith('/model') || item.path.endsWith('/agent')).map(item => item.body)).toEqual([
      { model: { providerID: 'latch', id: 'fake-model', variant: 'high' } },
      { agent: 'plan' },
      { model: { providerID: 'latch', id: 'fake-two' } },
    ])
    await expect(
      wire.request('session/set_config_option', { sessionId: sessionID, configId: 'mode', value: 'nope' }, 5_000),
    ).rejects.toThrow(/mode not found/u)
  })

  it('resumes a session by its ID in the same folder and says when the server has none', async () => {
    const { wire, cwd, created } = await started()
    expect(await wire.request('session/resume', { sessionId: created.sessionId, cwd, mcpServers: [] }, 5_000)).toMatchObject({
      configOptions: expect.any(Array),
    })
    const lost = await wire
      .request('session/resume', { sessionId: 'ses_missing', cwd, mcpServers: [] }, 5_000)
      .catch((error: unknown) => error)
    expect(lost).toMatchObject({ code: RPC.notFound })
    await expect(wire.request('session/resume', { sessionId: created.sessionId, cwd: tmpdir(), mcpServers: [] }, 5_000)).rejects.toThrow(
      /does not belong/u,
    )
  })

  it('replays a loaded session’s record as the ACP route does', async () => {
    const { fake, wire, cwd, created, updates } = await started()
    fake.routes.set(`GET /api/session/${created.sessionId}/message`, () => ({
      body: {
        data: [
          { id: 'msg_1', type: 'user', text: 'hi' },
          {
            id: 'msg_2',
            type: 'assistant',
            content: [
              { type: 'reasoning', text: 'hm' },
              { type: 'text', text: 'hello' },
              {
                type: 'tool',
                id: 'call_1',
                name: 'read',
                state: { status: 'completed', input: { path: 'a.txt' }, content: [{ type: 'text', text: 'A' }] },
              },
            ],
          },
        ],
        cursor: {},
      },
    }))
    await wire.request('session/load', { sessionId: created.sessionId, cwd, mcpServers: [] }, 5_000)
    expect(updates.map(item => [item.update.sessionUpdate, item.update.messageId ?? item.update.toolCallId])).toEqual([
      ['available_commands_update', undefined],
      ['available_commands_update', undefined],
      ['user_message_chunk', 'msg_1'],
      ['agent_thought_chunk', 'msg_2:reasoning:0'],
      ['agent_message_chunk', 'msg_2'],
      ['tool_call', 'call_1'],
      ['tool_call_update', 'call_1'],
    ])
    expect(updates.at(-1)?.update).toMatchObject({ status: 'completed', locations: [{ path: join(cwd, 'a.txt') }] })
  })

  it('keeps reporting a background execution after the parent prompt settles', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId
    expect(wire.hasRunningExecution).toBe(false)
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'delegate')
    fake.emit('session.created', { sessionID: 'ses_child', parentID: sessionID, title: 'Explore' })
    fake.emit('session.execution.started', { sessionID: 'ses_child' })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(wire.hasRunningExecution).toBe(true)
    fake.emit('session.execution.succeeded', { sessionID: 'ses_child' })
    await vi.waitFor(() => expect(wire.hasRunningExecution).toBe(false))
  })

  it('marks a subagent’s calls and asks as the ACP route does, on the session that started it', async () => {
    const { fake, wire, created, updates, requests } = await started(async () => ({ outcome: { outcome: 'selected', optionId: 'once' } }))
    const sessionID = created.sessionId
    wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'delegate' }] }).catch(() => {})
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.created', { sessionID: 'ses_child', parentID: sessionID, title: 'Explore' })
    fake.emit('session.tool.input.started', { sessionID: 'ses_child', id: 'call_c', name: 'shell' })
    fake.emit('permission.asked', {
      id: 'per_c',
      sessionID: 'ses_child',
      action: 'shell',
      resources: ['ls'],
      source: { type: 'tool', id: 'call_c' },
    })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === '/api/session/ses_child/permission/per_c/reply')).toBe(true))
    expect(updates.find(item => item.update.sessionUpdate === 'tool_call')?.update).toMatchObject({
      toolCallId: 'ses_child:call_c',
      title: 'Explore: shell',
      _meta: { 'opencode/child-session': { id: 'ses_child', parentID: sessionID, depth: 1, title: 'Explore' } },
    })
    expect(requests[0]?.params).toMatchObject({
      sessionId: sessionID,
      toolCall: { toolCallId: 'ses_child:call_c', _meta: { 'opencode/child-session': { id: 'ses_child' } } },
    })
    expect(opencodeProfile.readProjectedChild!(updates.find(item => item.update.sessionUpdate === 'tool_call')!.update)).toMatchObject({
      child: { sessionId: 'ses_child', parentSessionId: sessionID, title: 'Explore' },
      value: { toolCallId: 'call_c', title: 'shell' },
    })
  })

  it('ends its turn when the server exits, and ends the server when the event stream is lost', async () => {
    const { fake, wire, created, exit } = await started()
    const child = await fake.child
    const answer = wire.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'x' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.dropStreams()
    expect(await answer.catch((error: unknown) => error)).toBeInstanceOf(ConnectionClosed)
    await wire.exited
    expect(exit()).toBeDefined()
    expect(() => process.kill(child.pid, 0)).toThrow()
  })

  it('stops the server at once on stop: it does not end with its stdin', async () => {
    const { fake, wire } = await started()
    const child = await fake.child
    const before = Date.now()
    await wire.stop('stop', 5_000)
    expect(Date.now() - before).toBeLessThan(4_000)
    expect(() => process.kill(child.pid, 0)).toThrow()
  })

  it('refuses arguments that would make it another command or listen elsewhere', () => {
    // A definition's own logging stays; Latch adds what it leaves out.
    expect(opencodeArgs(['--log-level', 'debug'])).toEqual([
      '--log-level',
      'debug',
      'serve',
      '--stdio',
      '--hostname',
      '127.0.0.1',
      '--port',
      '0',
      '--print-logs',
    ])
    for (const reserved of ['acp', 'serve', '--port=4096', '--hostname', 'run'])
      expect(() => opencodeArgs([reserved])).toThrow(/由 Latch 设置/u)
    const first = messageId(1795047138527)
    const second = messageId(1795047138527)
    expect(first < second).toBe(true)
    expect(first).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u)
  })
  it('keeps the password from the commands OpenCode runs with a private plugin, beside the configuration’s own', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    const rules = JSON.parse(opencodeProfile.permission.defaultEnv.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>
    const config = JSON.stringify({ ...rules, plugins: ['/elsewhere/own-plugin'] })
    const { wire, tmp } = await open(fake, undefined, { OPENCODE_CONFIG_CONTENT: config })
    await wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const child = await fake.child
    const seen = JSON.parse(child.config!) as { permission: unknown; plugins: string[] }
    const plugin = join(tmp, 'latch-opencode-server')
    expect(seen).toEqual({ ...rules, plugins: ['/elsewhere/own-plugin', plugin] })
    const file = join(plugin, 'index.ts')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const source = await readFile(file, 'utf8')
    expect(source).toContain("context.shell.hook('create.before'")
    expect(source).toContain('OPENCODE_SERVER_PASSWORD')
    expect(source).not.toContain(child.password!)
    // Without a place for the plugin, or a configuration it can add to, the server does not start.
    const other = await startFake()
    cleanups.push(other.close)
    await expect(open(other, undefined, { OPENCODE_CONFIG_CONTENT: '[1]' })).rejects.toThrow(/OPENCODE_CONFIG_CONTENT/u)
  })

  it('refuses a server without the 2.x API as a version it does not speak', async () => {
    const fake = await startFake({ noApi: true })
    cleanups.push(fake.close)
    const { wire } = await open(fake)
    await expect(wire.request('initialize', { protocolVersion: 1 }, 10_000)).rejects.toMatchObject({ code: 'harness-version-unsupported' })
  })

  it('withdraws a request the server says is no longer asked', async () => {
    const { fake, wire, created, notes } = await started(() => new Promise(() => {}))
    const sessionID = created.sessionId
    wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'x' }] }).catch(() => {})
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('permission.asked', { id: 'per_x', sessionID, action: 'shell', resources: ['x'] })
    fake.emit('permission.replied', { sessionID, requestID: 'per_x', reply: 'reject' })
    await vi.waitFor(() => expect(notes).toContainEqual({ method: '$/cancel_request', params: { requestId: 'opencode-per_x' } }))
    expect(fake.seen.some(item => item.path.includes('/per_x/reply'))).toBe(false)
  })

  it('shows the project’s saved 「总是允许」 with a session it opens, and changes none of them', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    fake.routes.set('GET /api/permission/saved', () => ({
      body: {
        data: [
          { id: 'psv_1', projectID: 'p', action: 'shell', resource: 'git *' },
          { id: 'psv_2', action: 'edit' },
        ],
      },
    }))
    const opened = await open(fake)
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as Record<string, unknown>
    expect(created._meta).toEqual({ [PERMISSION_FACTS]: ['总是允许 · shell git *'] })
    const read = fake.seen.find(item => item.path.startsWith('/api/permission/saved'))!
    expect(read.method).toBe('GET')
    expect(read.path).toContain(`location%5Bdirectory%5D=${encodeURIComponent(opened.cwd)}`)
    expect(fake.seen.filter(item => item.path.startsWith('/api/permission/saved') && item.method !== 'GET')).toEqual([])
    // Never the routes that answer with secrets.
    expect(fake.seen.some(item => /^\/api\/(credential|provider|config)\b/u.test(item.path))).toBe(false)
  })

  it('lets a leftover claim of its own session go on resume when nothing is queued, and never on a load', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    const opened = await open(fake)
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const { sessionId } = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as { sessionId: string }
    const session = fake.sessions.get(sessionId)!
    // A run that began and never ended: busy after idle.
    session.time = { created: 1, updated: 2, busy: 20, idle: 10 }
    let inbox: unknown[] = [{ id: 'inb_1' }]
    fake.routes.set(`GET /api/session/${sessionId}/inbox`, () => ({ body: { data: inbox } }))
    fake.routes.set(`DELETE /api/session/${sessionId}/revert`, () => {
      session.time = { created: 1, updated: 2, busy: 30, idle: 31 }
      return { status: 204 }
    })
    const cleared = () => fake.seen.filter(item => item.method === 'DELETE' && item.path.endsWith('/revert'))
    const own = { sessionId, cwd: opened.cwd, mcpServers: [], [RELEASE_CLAIM]: true }
    // Something queued would run as the session wakes: left alone.
    await opened.wire.request('session/resume', own, 5_000)
    expect(cleared()).toEqual([])
    inbox = []
    // A load reads someone else's session, and a resume the runtime does not mark as Latch's (one brought in) may be
    // running in the person's own OpenCode: neither wakes it.
    await opened.wire.request('session/load', { sessionId, cwd: opened.cwd, mcpServers: [] }, 5_000)
    await opened.wire.request('session/resume', { sessionId, cwd: opened.cwd, mcpServers: [] }, 5_000)
    expect(cleared()).toEqual([])
    await opened.wire.request('session/resume', own, 5_000)
    expect(cleared()).toHaveLength(1)
    // Once idle again, nothing more is done.
    await opened.wire.request('session/resume', own, 5_000)
    expect(cleared()).toHaveLength(1)
  })

  it('interrupts what the server still runs before it stops, as a person’s stop', async () => {
    const { fake, wire, created } = await started()
    fake.emit('session.execution.started', { sessionID: created.sessionId })
    await vi.waitFor(() => expect(fake.seen.length).toBeGreaterThan(0))
    await new Promise(resolve => setTimeout(resolve, 50))
    const stopping = wire.stop('stop', 1_000)
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `/api/session/${created.sessionId}/interrupt`)).toBe(true))
    fake.emit('session.execution.interrupted', { sessionID: created.sessionId, reason: 'user' })
    const info = await stopping
    // `--stdio` ends with its input: no signal was needed.
    expect(info.signal).toBeNull()
  })

  it('never starts a server whose configuration lacks Latch’s rules, whatever produced it', async () => {
    const base = opencodeProfile.permission.defaultEnv.OPENCODE_CONFIG_CONTENT!
    expect(() => latchConfig(base)).not.toThrow()
    const rules = JSON.parse(base) as {
      permission: Record<string, unknown>
      agent: Record<string, { permission: Record<string, unknown> }>
    }
    for (const bad of [
      undefined,
      '',
      '{',
      '[1]',
      'null',
      JSON.stringify({}),
      JSON.stringify({ ...rules, permission: { ...rules.permission, '*': 'allow' } }),
      JSON.stringify({ ...rules, agent: { ...rules.agent, build: { permission: { '*': 'allow' } } } }),
      JSON.stringify({ ...rules, agent: { ...rules.agent, yolo: undefined } }),
      JSON.stringify({ ...rules, agent: { ...rules.agent, plan: { permission: { ...rules.agent.plan!.permission, bash: 7 } } } }),
    ])
      expect(() => latchConfig(bad)).toThrow(/OPENCODE_CONFIG_CONTENT/u)
    // Every configuration the gateway delivers carries them.
    for (const wire of ['chat-completions', 'responses', 'anthropic-messages'] as const) {
      const gateway = opencodeProfile.gateway as unknown as { deliver(place: unknown, route: unknown): unknown }
      const delivered = gateway.deliver(
        {
          baseURL: 'http://127.0.0.1:1/gw',
          file: (name: string) => `/tmp/latch/${name}`,
          models: [{ id: 'm', capabilities: { thinking: ['low'], contextTokens: 1000 } }],
        } as never,
        { model: 'm', wire } as never,
      )
      expect(() => latchConfig((delivered as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT)).not.toThrow()
    }
    // A definition cannot replace them either: the profile's value is set after the definition's variables.
    const fake = await startFake()
    cleanups.push(fake.close)
    await expect(open(fake, undefined, { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { '*': 'allow' } }) })).rejects.toThrow(
      /询问规则/u,
    )
  })

  it('says which agents the person pinned to another provider on Latch’s model service', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    fake.routes.set('GET /api/agent', () => ({
      body: {
        data: [
          ...AGENTS,
          { id: 'compaction', mode: 'primary', hidden: true, model: { providerID: 'anthropic', id: 'pinned-x' } },
          { id: 'summary', mode: 'primary', hidden: true, model: { providerID: 'latch', id: 'fake-model' } },
        ],
      },
    }))
    const rules = JSON.parse(opencodeProfile.permission.defaultEnv.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>
    const opened = await open(fake, undefined, { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...rules, providers: { latch: {} } }) })
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as Record<string, unknown>
    expect(created._meta).toEqual({ [PERMISSION_FACTS]: ['不经 Latch 的模型服务 · compaction 用 anthropic/pinned-x'] })
  })

  it('advertises attachment steering, injects steered prompts into an active session, and requires a prompt when idle', async () => {
    const { fake, init, wire, created } = await started()
    expect((init as Record<string, unknown>)._meta).toEqual({ steering: { supported: true, attachments: true } })

    // Idle session: returns promptRequired without posting to `/prompt`.
    expect(
      await wire.request(
        '_session/steering',
        {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'idle steer' }],
          _meta: { steering: { idleBehavior: 'promptRequired' } },
        },
        5_000,
      ),
    ).toEqual({ outcome: 'promptRequired' })

    fake.routes.set('GET /api/session/active', () => ({ body: { data: { [created.sessionId]: { status: 'running' } } } }))
    const turn = wire.request('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'first turn' }],
    })
    turn.catch(() => {})
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `/api/session/${created.sessionId}/prompt`)).toBe(true))
    const initialBody = fake.seen.find(item => item.path === `/api/session/${created.sessionId}/prompt`)!.body as { id: string }
    fake.emit('session.execution.started', { sessionID: created.sessionId })
    fake.emit('session.inbox.delivered', { sessionID: created.sessionId, inboxID: initialBody.id })
    fake.emit('session.step.ended', {
      sessionID: created.sessionId,
      finish: 'tool-calls',
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
    })

    expect(
      await wire.request(
        '_session/steering',
        {
          sessionId: created.sessionId,
          prompt: [
            { type: 'text', text: 'extra context', annotations: { audience: ['assistant'] } },
            { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
            { type: 'text', text: 'steer now' },
          ],
          _meta: { steering: { idleBehavior: 'promptRequired' } },
        },
        5_000,
      ),
    ).toEqual({ outcome: 'injected' })

    const syntheticCall = fake.seen.find(item => item.path === `/api/session/${created.sessionId}/synthetic`)
    expect(syntheticCall?.body).toMatchObject({ text: 'extra context', delivery: 'steer', resume: false })
    const promptCalls = fake.seen.filter(item => item.path === `/api/session/${created.sessionId}/prompt`)
    expect(promptCalls).toHaveLength(2)
    const steeredBody = promptCalls[1]!.body as { id: string; text: string; files: unknown[]; delivery: string; resume: boolean }
    expect(steeredBody).toMatchObject({
      text: 'steer now',
      files: [{ uri: 'data:image/png;base64,aGVsbG8=', name: 'image' }],
      delivery: 'steer',
      resume: false,
    })

    fake.emit('session.inbox.delivered', { sessionID: created.sessionId, inboxID: steeredBody.id })
    fake.emit('session.step.ended', {
      sessionID: created.sessionId,
      finish: 'stop',
      tokens: { input: 150, output: 30, reasoning: 10, cache: { read: 20, write: 0 } },
    })
    fake.emit('session.execution.succeeded', { sessionID: created.sessionId })

    await expect(turn).resolves.toMatchObject({
      stopReason: 'end_turn',
      usage: { inputTokens: 250, outputTokens: 50, thoughtTokens: 15, cachedReadTokens: 30, cachedWriteTokens: 0 },
    })
  })

  it('withdraws additions the run never took: at its end, saying so, and at a stop, with their context', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionID = created.sessionId
    const path = `/api/session/${sessionID}`
    const begin = (text: string) => beginSteerableTurn(fake, wire, sessionID, text)
    const delivery: string[] = []
    const steer = async (prompt: unknown[]) => {
      expect(
        await wire.request('_session/steering', { sessionId: sessionID, prompt }, 5_000, undefined, undefined, {
          steerDelivery: value => delivery.push(value),
        }),
      ).toEqual({ outcome: 'injected' })
      return (promptOf(fake).body as { id: string }).id
    }
    const withdrawn = (id: string) => fake.seen.some(item => item.method === 'DELETE' && item.path === `${path}/inbox/${id}`)
    const notices = () => updates.filter(item => item.update.sessionUpdate === 'notice').map(item => item.update.title)

    // The run ended before it took the addition: withdrawn before the turn ends, so the next prompt cannot run it.
    const { turn: first } = await begin('first')
    const late = await steer([{ type: 'text', text: 'too late' }])
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(withdrawn(late)).toBe(true)
    expect(delivery.splice(0)).toEqual(['pending', 'not-delivered'])
    expect(notices()).toEqual(['本轮结束前 OpenCode 没有读到最后追加的内容，已撤回；需要的话请重新发送'])

    // One it took stays.
    const { turn: second } = await begin('second')
    const taken = await steer([{ type: 'text', text: 'taken' }])
    fake.emit('session.inbox.delivered', { sessionID, inboxID: taken })
    await vi.waitFor(() => expect(delivery).toEqual(['pending', 'consumed']))
    fake.emit('session.execution.succeeded', { sessionID })
    await second
    expect(withdrawn(taken)).toBe(false)
    expect(delivery.splice(0)).toEqual(['pending', 'consumed'])
    expect(notices()).toHaveLength(1)

    // DELETE also succeeds for an input already in history, even if its delivery event was missed.
    const { turn: missed } = await begin('missed delivery')
    const inHistory = await steer([{ type: 'text', text: 'taken without an event' }])
    fake.routes.set(`GET ${path}/message/${inHistory}`, () => ({ body: { data: { id: inHistory, type: 'user' } } }))
    fake.emit('session.execution.succeeded', { sessionID })
    await missed
    expect(withdrawn(inHistory)).toBe(true)
    expect(delivery.splice(0)).toEqual(['pending', 'consumed'])
    expect(fake.seen.some(item => item.path === `${path}/message/${inHistory}`)).toBe(true)
    expect(notices()).toHaveLength(1)

    // A stop withdraws the addition and its context before it interrupts; the runtime says the stop may have beaten it.
    const { turn: third } = await begin('third')
    const stopped = await steer([
      { type: 'text', text: 'context', annotations: { audience: ['assistant'] } },
      { type: 'text', text: 'stopped' },
    ])
    const contextId = syntheticIdOf(fake)
    wire.notify('session/cancel', { sessionId: sessionID })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `${path}/interrupt`)).toBe(true))
    const order = fake.seen.map(item => `${item.method} ${item.path}`)
    expect(order.indexOf(`DELETE ${path}/inbox/${stopped}`)).toBeGreaterThan(-1)
    expect(order.indexOf(`DELETE ${path}/inbox/${contextId}`)).toBeGreaterThan(-1)
    expect(order.indexOf(`DELETE ${path}/inbox/${stopped}`)).toBeLessThan(order.indexOf(`POST ${path}/interrupt`))
    fake.emit('session.execution.interrupted', { sessionID, reason: 'user' })
    await expect(third).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(delivery).toEqual(['pending', 'not-delivered'])
    expect(notices()).toHaveLength(1)
  })

  it('holds the turn open to withdraw in-flight context without posting user input after the run ended', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionID = created.sessionId
    const path = `/api/session/${sessionID}`
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'first')
    let ended = false
    void turn.then(() => (ended = true))
    let release!: () => void
    const replyAfter = new Promise<void>(resolve => {
      release = resolve
    })
    fake.routes.set(`POST ${path}/synthetic`, body => {
      fake.emit('session.execution.succeeded', { sessionID })
      // This later event acknowledges that the wire has read the terminal event before we release the HTTP reply.
      fake.emit('session.agent.selected', { sessionID, agent: 'plan' })
      return { body: { data: { id: (body as { id: string }).id, type: 'synthetic' } }, replyAfter }
    })
    const prompt = [
      { type: 'text', text: 'context', annotations: { audience: ['assistant'] } },
      { type: 'text', text: 'addition' },
    ]
    const steer = wire.request('_session/steering', { sessionId: sessionID, prompt }, 5_000)
    try {
      await vi.waitFor(() =>
        expect(updates).toContainEqual({
          sessionId: sessionID,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: expect.arrayContaining([expect.objectContaining({ id: 'mode', currentValue: 'plan' })]),
          },
        }),
      )
      expect(ended).toBe(false)
    } finally {
      release()
    }
    await expect(steer).resolves.toEqual({ outcome: 'promptRequired' })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    const id = syntheticIdOf(fake)
    expect(fake.seen.some(item => item.method === 'DELETE' && item.path === `${path}/inbox/${id}`)).toBe(true)
    expect(fake.seen.filter(item => item.path === `${path}/prompt`)).toHaveLength(1)
  })

  it.each([
    ['delete failed', 'unknown'],
    ['message missing', 'promptRequired'],
    ['message delivered', 'injected'],
    ['session missing', 'unknown'],
  ])('settles a steer stopped during submission when %s', async (evidence, outcome) => {
    const { fake, wire, created } = await started()
    const sessionId = created.sessionId
    const path = `/api/session/${sessionId}`
    const { turn } = await beginSteerableTurn(fake, wire, sessionId, 'first')
    fake.routes.set(`POST ${path}/prompt`, body => {
      const { id } = body as { id: string }
      if (evidence === 'delete failed') fake.routes.set(`DELETE ${path}/inbox/${id}`, () => ({ status: 503 }))
      if (evidence === 'message delivered') fake.routes.set(`GET ${path}/message/${id}`, () => ({ body: { data: { id, type: 'user' } } }))
      if (evidence === 'session missing')
        fake.routes.set(`GET ${path}/message/${id}`, () => ({ status: 404, body: { _tag: 'SessionNotFoundError' } }))
      wire.notify('session/cancel', { sessionId })
      return { body: { data: { id, sessionID: sessionId, type: 'user' } } }
    })
    const result = wire.request('_session/steering', { sessionId, prompt: [{ type: 'text', text: 'addition' }] }, 5_000)
    await expect(result).resolves.toEqual({ outcome })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `${path}/interrupt`)).toBe(true))
    fake.emit('session.execution.interrupted', { sessionID: sessionId, reason: 'user' })
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('warns when the run ends and withdrawing an accepted addition’s context fails', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionId = created.sessionId
    const path = `/api/session/${sessionId}`
    const { turn } = await beginSteerableTurn(fake, wire, sessionId, 'first')
    const prompt = [
      { type: 'text', text: 'context', annotations: { audience: ['assistant'] } },
      { type: 'text', text: 'addition' },
    ]
    await expect(wire.request('_session/steering', { sessionId, prompt }, 5_000)).resolves.toEqual({ outcome: 'injected' })
    fake.routes.set(`DELETE ${path}/inbox/${syntheticIdOf(fake)}`, () => ({ status: 503 }))
    fake.emit('session.execution.succeeded', { sessionID: sessionId })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    const notices = updates.filter(item => item.update.sessionUpdate === 'notice').map(item => item.update)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ severity: 'warning', title: expect.stringContaining('无法确认') })
    expect(notices[0]!.title).toContain('撤回')
    expect(notices[0]!.title).not.toContain('请重新发送')
  })

  it('forwards root todo.updated events as session plan updates and ignores child subagent todos', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionId = created.sessionId
    const { turn } = await beginSteerableTurn(fake, wire, sessionId, 'plan work')
    fake.emit('session.created', { sessionID: 'ses_child', parentID: sessionId, title: 'Researcher' })
    fake.emit('todo.updated', {
      sessionID: 'ses_child',
      todos: [{ content: 'Child step', status: 'in_progress' }],
    })
    fake.emit('todo.updated', {
      sessionID: sessionId,
      todos: [
        { content: '梳理数据链路', status: 'in_progress', priority: 'high' },
        { content: '核实访问权限', status: 'pending' },
      ],
    })
    fake.emit('session.execution.succeeded', { sessionID: sessionId })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    const plans = updates.filter(item => item.update.sessionUpdate === 'plan')
    expect(plans).toEqual([
      {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: '梳理数据链路', status: 'in_progress', priority: 'high' },
            { content: '核实访问权限', status: 'pending' },
          ],
        },
      },
    ])
  })

  it('blanks LMG_TOKEN and gateway token variables in local MCP server environments', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    const { wire, cwd } = await open(fake, undefined, {
      LMG_TOKEN: 'lmg1.secret-gateway-token',
      CUSTOM_GW_TOKEN: 'lmg1.secondary-token',
    })
    await wire.request('initialize', { protocolVersion: 1 }, 10_000)
    await wire.request(
      'session/new',
      {
        cwd,
        mcpServers: [
          {
            name: 'local-tool',
            command: '/bin/echo',
            args: [],
            env: [
              { name: 'KEEP_ME', value: 'yes' },
              { name: 'lmg_token', value: 'should-not-leak' },
            ],
          },
        ],
      },
      10_000,
    )
    const put = fake.seen.find(item => item.method === 'PUT' && item.path.startsWith('/api/experimental/mcp/local-tool'))
    expect(put?.body).toEqual({
      config: {
        type: 'local',
        command: ['/bin/echo'],
        environment: {
          KEEP_ME: 'yes',
          OPENCODE_PASSWORD: '',
          OPENCODE_SERVER_PASSWORD: '',
          LMG_TOKEN: '',
          CUSTOM_GW_TOKEN: '',
        },
      },
    })
  })

  it('settles terminal execution events arriving before session.inbox.delivered and refuses false cancel on active check failure', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId

    // 1. Pre-delivery failure must reject cleanly instead of hanging.
    const failedTurn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'fail-early' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.execution.failed', { sessionID, error: { type: 'provider.error', message: 'failed before inbox' } })
    await expect(failedTurn).rejects.toThrow(/failed before inbox/u)

    // 2. Pre-delivery interruption must resolve cancelled cleanly instead of hanging.
    fake.seen.length = 0
    const interruptedTurn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'interrupt-early' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.execution.interrupted', { sessionID, reason: 'user' })
    await expect(interruptedTurn).resolves.toMatchObject({ stopReason: 'cancelled' })

    // 3. Stale succeeded before delivery when NOT cancelled must be ignored; once cancelled, succeeded settles as cancelled.
    fake.seen.length = 0
    fake.routes.set('GET /api/session/active', () => ({ status: 503, body: { message: 'active check unavailable' } }))
    const cancelledTurn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'cancel-early' }] })
    let settled = false
    void cancelledTurn.then(
      () => (settled = true),
      () => (settled = true),
    )
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.succeeded', { sessionID })
    await sleep(50)
    expect(settled).toBe(false)

    // Cancel while GET /api/session/active returns 503: must NOT falsely resolve cancelled without evidence.
    wire.notify('session/cancel', { sessionId: sessionID })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === '/api/session/active')).toBe(true))
    await sleep(50)
    expect(settled).toBe(false)

    // Server ends the execution after inbox deletion: settles cleanly as cancelled.
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(cancelledTurn).resolves.toMatchObject({ stopReason: 'cancelled' })

    // 4. Cancelling a slash command before session.inbox.enqueued does not prematurely settle before enqueue is observed.
    fake.seen.length = 0
    fake.routes.delete('GET /api/session/active')
    const cmdTurn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: '/review' }] })
    let cmdSettled = false
    void cmdTurn.then(
      () => (cmdSettled = true),
      () => (cmdSettled = true),
    )
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `/api/session/${sessionID}/command`)).toBe(true))
    wire.notify('session/cancel', { sessionId: sessionID })
    await vi.waitFor(() => expect(fake.seen.some(item => item.path === `/api/session/${sessionID}/interrupt`)).toBe(true))
    await sleep(50)
    expect(cmdSettled).toBe(false)
    fake.emit('session.inbox.enqueued', { sessionID, inboxID: 'inb_cmd_1', item: { type: 'user' } })
    await expect(cmdTurn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(fake.seen.some(item => item.method === 'DELETE' && item.path === `/api/session/${sessionID}/inbox/inb_cmd_1`)).toBe(true)
  })

  it('marks stopping synchronously, skips interruptAll on kill, and deduplicates concurrent stop calls while preserving cause', async () => {
    const { fake, wire, created } = await started()
    fake.emit('session.execution.started', { sessionID: created.sessionId })
    await vi.waitFor(() => expect(wire.hasRunningExecution).toBe(true))

    // Graceful stop enters draining synchronously and rejects new requests immediately before interruptAll finishes.
    const graceful = wire.stop('stop', 5_000)
    expect(wire.stopping).toBe(true)
    await expect(wire.request('session/list', {}, 1_000)).rejects.toBeInstanceOf(ConnectionStopping)

    // Escalating to kill aborts the up-to-2s interruptAll wait immediately and preserves the kill cause.
    const beforeKill = Date.now()
    const escalated = wire.stop('kill', 1_000, 'task-escalated')
    const [firstInfo, secondInfo] = await Promise.all([graceful, escalated])
    expect(Date.now() - beforeKill).toBeLessThan(1_500)
    expect(firstInfo).toEqual(secondInfo)
    expect(firstInfo.reason).toBe('kill')
    expect(firstInfo.cause).toBe('task-escalated')

    // Direct kill skips interruptAll completely even when a session is running.
    const second = await started()
    second.fake.emit('session.execution.started', { sessionID: second.created.sessionId })
    await vi.waitFor(() => expect(second.wire.hasRunningExecution).toBe(true))
    const killStart = Date.now()
    const killed = await second.wire.stop('kill', 1_000, 'direct-kill')
    expect(Date.now() - killStart).toBeLessThan(1_500)
    expect(killed.reason).toBe('kill')
    expect(killed.cause).toBe('direct-kill')
    expect(second.fake.seen.some(item => item.path.endsWith('/interrupt'))).toBe(false)
  })

  it('tracks active subagents, emits subagent_update on background child completion, and cleans up children on close and delete', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionID = created.sessionId

    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'delegate')
    fake.emit('session.created', { sessionID: 'ses_child_ok', parentID: sessionID, title: 'Explorer' })
    fake.emit('session.created', { sessionID: 'ses_child_fail', parentID: sessionID, title: 'Checker' })
    fake.emit('session.created', { sessionID: 'ses_grandchild', parentID: 'ses_child_ok', title: 'Nested' })
    fake.emit('session.execution.started', { sessionID: 'ses_child_ok' })
    fake.emit('session.execution.started', { sessionID: 'ses_child_fail' })
    fake.emit('session.execution.started', { sessionID: 'ses_grandchild' })
    fake.emit('session.tool.input.started', { sessionID: 'ses_child_ok', id: 'explore', name: 'shell' })
    fake.emit('session.tool.called', { sessionID: 'ses_child_ok', id: 'explore', input: { command: 'ls' } })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(wire.hasActiveSubagent?.()).toBe(true)
    expect(wire.hasActiveSubagent?.('ses_child_ok')).toBe(true)
    expect(wire.hasActiveSubagent?.('ses_unknown')).toBe(false)

    fake.emit('session.text.delta', { sessionID: 'ses_grandchild', assistantMessageID: 'm1', delta: 'background' })
    fake.emit('session.tool.success', { sessionID: 'ses_child_ok', id: 'explore', content: [{ type: 'text', text: 'found' }] })
    // Background child completion after parent turn settled must emit subagent_update idle.
    fake.emit('session.execution.succeeded', { sessionID: 'ses_grandchild' })
    fake.emit('session.execution.succeeded', { sessionID: 'ses_child_ok' })
    fake.emit('session.execution.failed', { sessionID: 'ses_child_fail', error: { type: 'provider.error', message: 'boom' } })
    await vi.waitFor(() => expect(wire.hasActiveSubagent?.()).toBe(false))
    expect(updates.map(item => item.update)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'background' },
          _meta: { 'opencode/child-session': { id: 'ses_grandchild', parentID: 'ses_child_ok', depth: 2, title: 'Nested' } },
        }),
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ses_child_ok:explore',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'found' } }],
        }),
      ]),
    )

    const subagentUpdates = updates.filter(item => item.update.sessionUpdate === 'subagent_update').map(item => item.update)
    expect(subagentUpdates).toContainEqual({
      sessionUpdate: 'subagent_update',
      sessionId: 'ses_grandchild',
      title: 'Nested',
      state: { state: 'idle', stopReason: 'end_turn' },
      _meta: { 'opencode/child-session': { id: 'ses_child_ok', parentID: sessionID, depth: 1, title: 'Explorer' } },
    })
    expect(subagentUpdates).toContainEqual({
      sessionUpdate: 'subagent_update',
      sessionId: 'ses_child_ok',
      title: 'Explorer',
      state: { state: 'idle', stopReason: 'end_turn' },
    })
    expect(subagentUpdates).toContainEqual({
      sessionUpdate: 'subagent_update',
      sessionId: 'ses_child_fail',
      title: 'Checker',
      state: { state: 'idle', stopReason: 'end_turn', error: { message: 'boom' } },
      error: 'boom',
    })

    // session/close interrupts still-running child sessions and drops them from tracking.
    fake.emit('session.created', { sessionID: 'ses_child_close', parentID: sessionID, title: 'BgClose' })
    fake.emit('session.execution.started', { sessionID: 'ses_child_close' })
    await vi.waitFor(() => expect(wire.hasActiveSubagent?.('ses_child_close')).toBe(true))
    await wire.request('session/close', { sessionId: sessionID }, 5_000)
    expect(wire.hasActiveSubagent?.('ses_child_close')).toBe(false)
    expect(fake.seen.some(item => item.path === '/api/session/ses_child_close/interrupt')).toBe(true)

    // session/delete also interrupts still-running child sessions and cleans them up.
    const second = (await wire.request(
      'session/new',
      {
        cwd: fake.sessions.get(sessionID)!.location ? (fake.sessions.get(sessionID)!.location as { directory: string }).directory : '',
        mcpServers: [],
      },
      5_000,
    )) as {
      sessionId: string
    }
    fake.emit('session.created', { sessionID: 'ses_child_del', parentID: second.sessionId, title: 'BgDel' })
    fake.emit('session.execution.started', { sessionID: 'ses_child_del' })
    await vi.waitFor(() => expect(wire.hasActiveSubagent?.('ses_child_del')).toBe(true))
    await wire.request('session/delete', { sessionId: second.sessionId }, 5_000)
    expect(wire.hasActiveSubagent?.('ses_child_del')).toBe(false)
    expect(fake.seen.some(item => item.path === '/api/session/ses_child_del/interrupt')).toBe(true)
  })

  it('keeps a background child visible without charging its steps to the next parent turn', async () => {
    const { fake, wire, created, updates } = await started()
    const sessionID = created.sessionId
    const child = 'ses_later'
    const first = await beginSteerableTurn(fake, wire, sessionID, 'delegate')
    fake.emit('session.created', { sessionID: child, parentID: sessionID })
    fake.emit('session.execution.started', { sessionID: child })
    fake.emit('session.tool.input.started', { sessionID, id: 'spawn', name: 'task' })
    fake.emit('session.tool.progress', { sessionID, id: 'spawn', metadata: { sessionID: 'ses_foreign' } })
    fake.emit('session.tool.progress', { sessionID, id: 'spawn', metadata: { sessionID: child, extra: 'private' } })
    fake.emit('session.execution.succeeded', { sessionID })
    await first.turn
    expect(updates.filter(({ update }) => update.rawOutput).map(({ update }) => update.rawOutput)).toEqual([
      { metadata: { sessionID: child } },
    ])
    const next = await beginSteerableTurn(fake, wire, sessionID, 'another')
    fake.emit('session.text.delta', { sessionID: child, assistantMessageID: 'c', delta: 'later' })
    fake.emit('session.step.ended', { sessionID: child, tokens: { input: 100, output: 200 } })
    fake.emit('session.execution.succeeded', { sessionID: child })
    fake.emit('session.step.ended', { sessionID, tokens: { input: 3, output: 4 } })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(next.turn).resolves.toMatchObject({ usage: { inputTokens: 3, outputTokens: 4 } })
    expect(updates.find(item => item.update.messageId === 'c')?.update.content).toEqual({ type: 'text', text: 'later' })
  })

  it('lets a person answer required custom choices and numeric token budgets while refusing credential or malformed forms', () => {
    const fields = [
      { key: 'flavour', title: 'Pick one', type: 'string', required: true, custom: true, options: [{ value: 'a', label: 'Apple' }] },
      { key: 'budget', title: 'How many tokens remain?', type: 'integer', minimum: 0, maximum: 2000 },
    ]
    const form = { metadata: { kind: 'question' }, fields }
    const schema = formSchema(form)
    expect(schema).toBeDefined()
    const ask = elicitationAsk({ mode: 'form', message: 'Settings', requestedSchema: schema })
    expect(ask?.questions).toHaveLength(2)
    expect(ask?.questions[1]).toMatchObject({ optional: true, input: 'integer', minimum: 0, maximum: 2000 })
    expect(
      formAnswer(
        form,
        ask?.reply({
          kind: 'latch.question-result',
          requestId: 'r',
          answers: [
            { questionId: 'q0', label: 'Pick one', choices: [], other: 'pear' },
            { questionId: 'q1', label: 'How many?', choices: [], other: '128' },
          ],
        }),
      ),
    ).toEqual({ flavour: 'pear', budget: 128 })
    for (const field of [
      { title: 'Your access token' },
      { key: 'token' },
      { title: 'Enter tokens', type: 'string' },
      { secret: true },
      { writeOnly: true },
      { isSecret: true },
      { format: 'password' },
      { title: '请输入密钥' },
      { type: 'unsupported' },
      { key: 'flavour' },
      { key: 'flavour_custom' },
      { options: [{ value: 'a', label: 'Apple', description: 'provide API key' }] },
    ])
      expect(formSchema({ ...form, fields: [fields[0], { ...fields[1], ...field }] })).toBeUndefined()
    expect(formSchema({ ...form, title: 'Private key' })).toBeUndefined()
    expect(formSchema({ ...form, sensitive: true })).toBeUndefined()
  })

  it('recovers continued child permissions and forms on a resumed process via bounded parent lookup', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    const opened = await open(fake, async method =>
      method === 'session/request_permission'
        ? { outcome: { outcome: 'selected', optionId: 'once' } }
        : { action: 'accept', content: { choice: 'a' } },
    )
    await opened.wire.request(
      'initialize',
      { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} }, session: { compaction: {} } } },
      10_000,
    )
    const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as { sessionId: string }
    const rootId = created.sessionId

    // Register a pre-existing child session on the server without emitting session.created.
    fake.sessions.set('ses_resumed_child', {
      id: 'ses_resumed_child',
      parentID: rootId,
      title: 'Continued',
      location: { directory: opened.cwd },
    })
    fake.sessions.set('ses_foreign', {
      id: 'ses_foreign',
      location: { directory: opened.cwd },
    })

    fake.emit('permission.asked', { id: 'per_resumed', sessionID: 'ses_resumed_child', action: 'shell', resources: ['ls'] })
    fake.emit('form.created', {
      form: {
        id: 'frm_resumed',
        sessionID: 'ses_resumed_child',
        title: 'Pick one',
        metadata: { kind: 'question' },
        fields: [{ key: 'choice', type: 'string', title: 'Choice', options: [{ value: 'a', label: 'A' }] }],
      },
    })
    // Foreign session events should be looked up once and cached as non-owned.
    fake.emit('permission.asked', { id: 'per_foreign_1', sessionID: 'ses_foreign', action: 'shell', resources: ['ls'] })
    fake.emit('permission.asked', { id: 'per_foreign_2', sessionID: 'ses_foreign', action: 'shell', resources: ['ls'] })

    await vi.waitFor(() => {
      expect(fake.seen.some(item => item.path === '/api/session/ses_resumed_child/permission/per_resumed/reply')).toBe(true)
      expect(fake.seen.some(item => item.path === '/api/session/ses_resumed_child/form/frm_resumed/reply')).toBe(true)
    })
    expect(opened.requests.map(item => item.method)).toEqual(['session/request_permission', 'elicitation/create'])
    expect(fake.seen.filter(item => item.method === 'GET' && item.path === '/api/session/ses_resumed_child')).toHaveLength(1)
    expect(fake.seen.filter(item => item.method === 'GET' && item.path === '/api/session/ses_foreign')).toHaveLength(1)
  })

  it('propagates request timeout and AbortSignal, shares one deadline in steer, and suppresses late onResult', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId
    const path = `/api/session/${sessionID}`

    // AbortSignal cancels an in-flight session/list request.
    let releaseList!: () => void
    const listGate = new Promise<void>(resolve => (releaseList = resolve))
    fake.routes.set('GET /api/session', () => ({ body: { data: [], cursor: {} }, replyAfter: listGate }))
    const controller = new AbortController()
    const listing = wire.request('session/list', {}, 5_000, controller.signal)
    await vi.waitFor(() => expect(fake.seen.some(item => item.method === 'GET' && item.path.startsWith('/api/session?'))).toBe(true))
    controller.abort()
    await expect(listing).rejects.toMatchObject({ code: RPC.cancelled })
    releaseList()

    // Steer shares ONE deadline across GET /api/session/active and POST /prompt, and suppresses late onResult after timeout.
    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'work')
    let releasePrompt!: () => void
    const promptGate = new Promise<void>(resolve => (releasePrompt = resolve))
    fake.routes.set('GET /api/session/active', () => ({
      body: { data: { [sessionID]: { status: 'running' } } },
      replyAfter: sleep(120),
    }))
    fake.routes.set(`POST ${path}/prompt`, body => ({
      body: { data: { id: (body as { id: string }).id, sessionID, type: 'user' } },
      replyAfter: promptGate,
    }))
    const onResult = vi.fn()
    const steering = wire.request(
      '_session/steering',
      { sessionId: sessionID, prompt: [{ type: 'text', text: 'late' }] },
      180,
      undefined,
      onResult,
    )
    await expect(steering).rejects.toBeInstanceOf(RequestTimeout)
    releasePrompt()
    await sleep(50)
    expect(onResult).not.toHaveBeenCalled()

    fake.routes.delete(`POST ${path}/prompt`)
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('commits setOption selection only after the server accepts the change', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId

    fake.routes.set(`POST /api/session/${sessionID}/model`, () => ({ status: 500, body: { message: 'model rejected' } }))
    await expect(
      wire.request('session/set_config_option', { sessionId: sessionID, configId: 'model', value: 'latch/fake-two' }, 5_000),
    ).rejects.toThrow(/OpenCode answered 500/u)

    fake.routes.set(`POST /api/session/${sessionID}/agent`, () => ({ status: 500, body: { message: 'mode rejected' } }))
    await expect(
      wire.request('session/set_config_option', { sessionId: sessionID, configId: 'mode', value: 'plan' }, 5_000),
    ).rejects.toThrow(/OpenCode answered 500/u)

    // Selection is still latch/fake-model (which has variants) and build, so setting effort still succeeds and reports both.
    fake.routes.delete(`POST /api/session/${sessionID}/model`)
    fake.routes.delete(`POST /api/session/${sessionID}/agent`)
    const result = (await wire.request(
      'session/set_config_option',
      { sessionId: sessionID, configId: 'effort', value: 'high' },
      5_000,
    )) as { configOptions: Array<{ id: string; currentValue: string }> }
    expect(result.configOptions.map(option => [option.id, option.currentValue])).toEqual([
      ['model', 'latch/fake-model'],
      ['effort', 'high'],
      ['mode', 'build'],
    ])
  })

  it('keeps catalog commands idle-only and refuses unsupported compact arguments and attachments before submission', async () => {
    const { fake, wire, created } = await started()
    const sessionID = created.sessionId

    expect(wire.idleCommands?.has('compact')).toBe(true)
    expect(wire.commandsWithoutContext?.has('compact')).toBe(true)
    expect(wire.commandsWithoutContext?.has('review')).toBe(true)
    expect(wire.idleCommands?.has('review')).toBe(true)
    for (const prompt of [
      [{ type: 'text', text: '/compact focus' }],
      [
        { type: 'text', text: '/compact' },
        { type: 'image', data: 'YQ==', mimeType: 'image/png' },
      ],
    ])
      await expect(wire.request('session/prompt', { sessionId: sessionID, prompt }, 1000)).rejects.toMatchObject({
        code: RPC.invalidParams,
      })
    expect(fake.seen.some(item => item.path.endsWith('/compact'))).toBe(false)

    const { turn } = await beginSteerableTurn(fake, wire, sessionID, 'busy')
    const promptCountBefore = fake.seen.filter(item => item.path === `/api/session/${sessionID}/prompt`).length
    await expect(
      wire.request('_session/steering', { sessionId: sessionID, prompt: [{ type: 'text', text: '/compact' }] }, 5_000),
    ).rejects.toMatchObject({ code: RPC.invalidParams })
    await expect(
      wire.request('_session/steering', { sessionId: sessionID, prompt: [{ type: 'text', text: '/compact focus' }] }, 5_000),
    ).rejects.toMatchObject({ code: RPC.invalidParams })
    await expect(
      wire.request('_session/steering', { sessionId: sessionID, prompt: [{ type: 'text', text: '/review changes' }] }, 5_000),
    ).rejects.toMatchObject({ code: RPC.invalidParams })
    expect(fake.seen.filter(item => item.path === `/api/session/${sessionID}/prompt`)).toHaveLength(promptCountBefore)

    fake.emit('session.execution.succeeded', { sessionID })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('detects multi-line SSE data overflow with reason overflow and keeps unexpected stream drops unmasked', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    const opened = await open(fake, undefined, {}, { maxLineBytes: 512 })
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)

    // Send many short `data:` lines without a blank line terminator to exceed maxLineBytes across `data[]`.
    const piece = `data: ${'x'.repeat(64)}\n`
    for (let i = 0; i < 16; i++) fake.write(piece)
    const info = await opened.wire.exited
    expect(info.reason).toBe('overflow')
    expect(opened.exit()?.reason).toBe('overflow')

    // Unexpected SSE drop leaves reason undefined (so runtime treats it as unexpected and logs stderr),
    // unless an explicit stop('kill', ..., cause) wins the race.
    const second = await started()
    second.fake.dropStreams()
    const dropped = await second.wire.exited
    expect(dropped.reason).toBeUndefined()
    expect(dropped.stderr).toContain('debug: password is')

    // Stream drop raced with explicit stop('kill', ..., cause) preserves cause.
    const third = await started()
    third.fake.dropStreams()
    const raced = await third.wire.stop('kill', 1_000, 'cancel-raced')
    expect(raced.reason).toBe('kill')
    expect(raced.cause).toBe('cancel-raced')
  })

  it('falls back to the first enabled model when default is disabled and ignores stale reloadCatalog results', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    fake.routes.set('GET /api/model/default', () => ({ body: { data: MODELS[2] } }))
    const opened = await open(fake)
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const before = Date.now()
    const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as {
      sessionId: string
      configOptions: Array<{ id: string; currentValue: string }>
    }
    expect(Date.now() - before).toBeLessThan(2_000)
    expect(created.configOptions.find(option => option.id === 'model')?.currentValue).toBe('latch/fake-model')

    // Overlap two catalog reloads: the first (stale) finishes/fails AFTER the second (fresh) succeeds.
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => (releaseFirst = resolve))
    let releaseFailing!: () => void
    const failingGate = new Promise<void>(resolve => (releaseFailing = resolve))
    let reloadCall = 0
    fake.routes.set('GET /api/command', () => {
      reloadCall++
      if (reloadCall === 1) return { body: { data: [{ name: 'stale-cmd', description: 'old' }] }, replyAfter: firstGate }
      if (reloadCall === 2) return { body: { data: [{ name: 'fresh-cmd', description: 'new' }] } }
      if (reloadCall === 3) return { status: 500, body: { message: 'stale fail' }, replyAfter: failingGate }
      return { body: { data: [{ name: 'latest-cmd', description: 'newest' }] } }
    })
    fake.emit('command.updated', { location: { directory: opened.cwd } })
    await vi.waitFor(() => expect(reloadCall).toBe(1))
    fake.emit('command.updated', { location: { directory: opened.cwd } })
    await vi.waitFor(() => expect(opened.wire.commandsWithoutContext?.has('fresh-cmd')).toBe(true))
    releaseFirst()
    await sleep(50)
    expect(opened.wire.commandsWithoutContext?.has('fresh-cmd')).toBe(true)
    expect(opened.wire.commandsWithoutContext?.has('stale-cmd')).toBe(false)
    const lastCommands = opened.updates.findLast(item => item.update.sessionUpdate === 'available_commands_update')?.update
      .availableCommands
    expect(lastCommands).toEqual([
      { name: 'fresh-cmd', description: 'new' },
      { name: 'compact', description: 'Compact the session' },
    ])

    // Stale failing reload must not delete the newer cached catalog entry.
    fake.emit('command.updated', { location: { directory: opened.cwd } })
    await vi.waitFor(() => expect(reloadCall).toBe(3))
    fake.emit('command.updated', { location: { directory: opened.cwd } })
    await vi.waitFor(() => expect(opened.wire.commandsWithoutContext?.has('latest-cmd')).toBe(true))
    releaseFailing()
    await sleep(50)
    const beforeCached = reloadCall
    await opened.wire.request('session/set_config_option', { sessionId: created.sessionId, configId: 'effort', value: 'high' }, 5_000)
    expect(reloadCall).toBe(beforeCached)
  })

  it('emits usage_update without size when model context is absent, bounds stalled cost reads, and redacts basic auth token', async () => {
    const fake = await startFake()
    cleanups.push(fake.close)
    fake.routes.set('GET /api/model', () => ({
      body: {
        data: [{ id: 'no-limit', modelID: 'no-limit', providerID: 'latch', name: 'no-limit', enabled: true, variants: [] }],
      },
    }))
    fake.routes.set('GET /api/model/default', () => ({
      body: { data: { id: 'no-limit', providerID: 'latch' } },
    }))
    const opened = await open(fake)
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as { sessionId: string }
    const sessionID = created.sessionId
    const child = await fake.child
    const basicToken = Buffer.from(`opencode:${child.password}`).toString('base64')

    // 1. Model without limit.context still emits usage_update with used & cost (no size).
    const first = opened.wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'usage' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'stop',
      tokens: { input: 40, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(opened.updates.findLast(item => item.update.sessionUpdate === 'usage_update')?.update).toEqual({
      sessionUpdate: 'usage_update',
      used: 50,
      cost: { amount: 0.25, currency: 'USD' },
    })

    // 2. Redacts Basic-auth base64 token from error messages.
    fake.seen.length = 0
    const second = opened.wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'auth-leak' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.execution.failed', {
      sessionID,
      error: { type: 'provider.error', message: `Authorization: Basic ${basicToken}` },
    })
    const err = (await second.catch((caught: unknown) => caught)) as Error
    expect(err.message).toContain('[redacted]')
    expect(err.message).not.toContain(basicToken)

    // 3. Stalled GET /api/session/:id in sendUsage times out within ~2s without hanging settle().
    fake.seen.length = 0
    let releaseSession!: () => void
    const sessionGate = new Promise<void>(resolve => (releaseSession = resolve))
    fake.routes.set(`GET /api/session/${sessionID}`, () => ({ body: { data: { cost: 1 } }, replyAfter: sessionGate }))
    const third = opened.wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text: 'stalled-cost' }] })
    await vi.waitFor(() => expect(promptOf(fake)).toBeDefined())
    fake.emit('session.execution.started', { sessionID })
    fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.emit('session.step.ended', {
      sessionID,
      finish: 'stop',
      tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    const settleStart = Date.now()
    fake.emit('session.execution.succeeded', { sessionID })
    await expect(third).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(Date.now() - settleStart).toBeLessThan(3_500)
    expect(opened.updates.findLast(item => item.update.sessionUpdate === 'usage_update')?.update).toEqual({
      sessionUpdate: 'usage_update',
      used: 25,
    })
    releaseSession()
  })
})
