import http from 'node:http'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, vi } from 'vitest'
import { RPC, RpcError } from '../../src/protocol.ts'
import { opencodeProfile } from '../../src/profiles/opencode.ts'
import { openWire } from '../../src/wires/index.ts'
import type { ExitInfo } from '../../src/wires/process.ts'
import type { AgentWire, WireHandlers } from '../../src/wires/types.ts'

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

export const MODELS = [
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
export const AGENTS = [
  { id: 'build', name: 'Build', mode: 'primary', hidden: false, description: 'The default agent.' },
  { id: 'general', name: 'General', mode: 'subagent', hidden: false },
  { id: 'title', name: 'Title', mode: 'primary', hidden: true },
  { id: 'plan', name: 'Plan', mode: 'primary', hidden: false, description: 'Read-only agent.' },
  { id: 'auto-edit', name: 'auto-edit', mode: 'primary', hidden: false, description: 'x' },
  { id: 'yolo', name: 'yolo', mode: 'primary', hidden: false, description: 'y' },
]

export async function startFake(options: { version?: string; wrongPid?: boolean; noApi?: boolean } = {}) {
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
      if (key === 'GET /api/config') return reply(200, [])
      if (key === 'GET /api/session') return reply(200, { data: [], cursor: {} })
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
        if (request.method === 'GET' && rest === '/inbox') return reply(200, { data: [] })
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

export type Fake = Awaited<ReturnType<typeof startFake>>

export const cleanups: Array<() => Promise<void> | void> = []
export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}

/** The stub as a program, for a definition of the whole driver; the fake's port goes in its environment. */
export async function stubProgram(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'latch-opencode-stub-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const program = join(dir, 'opencode')
  await writeFile(program, STUB, { mode: 0o755 })
  return program
}

export async function open(
  fake: Fake,
  answer?: (method: string, params: unknown) => Promise<unknown>,
  extraEnv: Record<string, string> = {},
  options: { maxLineBytes?: number; ownTurn?: WireHandlers['ownTurn']; files?: Record<string, string> } = {},
) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'latch-opencode-wire-')))
  const tmp = join(cwd, 'tmp')
  await mkdir(tmp, { mode: 0o700 })
  for (const [name, text] of Object.entries(options.files ?? {})) {
    await mkdir(dirname(join(cwd, name)), { recursive: true })
    await writeFile(join(cwd, name), text)
  }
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
        HOME: join(cwd, 'home'),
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
      ...(options.ownTurn ? { ownTurn: options.ownTurn } : {}),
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

export async function started(
  answer?: (method: string, params: unknown) => Promise<unknown>,
  prepare?: (fake: Fake) => void,
  options: Parameters<typeof open>[3] & { env?: Record<string, string> } = {},
) {
  const fake = await startFake()
  prepare?.(fake)
  cleanups.push(fake.close)
  const opened = await open(fake, answer, options.env, options)
  const init = await opened.wire.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { compaction: {} } } }, 10_000)
  const created = (await opened.wire.request('session/new', { cwd: opened.cwd, mcpServers: [] }, 10_000)) as {
    sessionId: string
    configOptions: Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>
  }
  return { fake, ...opened, init, created }
}

export const promptOf = (fake: Fake) => fake.seen.findLast(item => item.path.endsWith('/prompt'))!
export const syntheticIdOf = (fake: Fake) => (fake.seen.findLast(item => item.path.endsWith('/synthetic'))!.body as { id: string }).id

export async function beginSteerableTurn(fake: Fake, wire: AgentWire, sessionID: string, text: string) {
  fake.routes.set('GET /api/session/active', () => ({ body: { data: { [sessionID]: { status: 'running' } } } }))
  const turn = wire.request('session/prompt', { sessionId: sessionID, prompt: [{ type: 'text', text }] })
  turn.catch(() => {})
  await vi.waitFor(() => expect(promptOf(fake).body).toMatchObject({ text }))
  fake.emit('session.execution.started', { sessionID })
  fake.emit('session.inbox.delivered', { sessionID, inboxID: (promptOf(fake).body as { id: string }).id })
  return { turn }
}
