import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { entriesFromLog, FAKE_PI_AGENT, forAll, gen, type Arbitrary } from '@latch-code/testkit'
import { ProtocolTrace, traceLine, tracePseudonyms, type TraceWire } from '../src/wires/trace.ts'
import { createAcpAgentPlugin } from '../src/index.ts'
import { assistantText, fakeAgent, settled } from './helpers/fake-bridge.ts'
import { activate, openBridge } from './helpers/replay.ts'

// The protocol trace: off unless the owner turns it on, one 0600 file per agent process, the conversation's shape and
// none of its content.

const SECRET = 'trace-secret-value-0123456789'
const PROMPT = 'echo the-prompt-words-nobody-else-may-read'

interface Line {
  at: number
  dir?: 'out' | 'in'
  line?: string
  start?: unknown
  exit?: { code: number | null; signal: string | null }
  stopped?: string
  dropped?: number
}
/** A traced JSON-RPC message, as far as these tests read it. */
interface Traced {
  id?: number | string
  method?: string
  params?: { sessionId?: string; prompt?: unknown; update?: { sessionUpdate?: string } }
  result?: { sessionId?: string; protocolVersion?: number; stopReason?: string }
}
const linesOf = (text: string) =>
  text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Line)

async function traceFiles(dataDir: string): Promise<string[]> {
  const directory = join(dataDir, 'traces')
  return (await readdir(directory).catch(() => [])).map(name => join(directory, name))
}

it('records a turn’s methods in order, in a file only its owner reads, with no secret, prompt or reply in it', async () => {
  const fixture = await fakeAgent({ FAKE_SECRET: SECRET }, { protocolTrace: true })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, `${PROMPT} ${SECRET}`)
  const detail = await settled(bridge, sessionId)
  // The turn itself is whole: the agent got the prompt and the session has its reply.
  expect(assistantText(detail)).toContain('the-prompt-words-nobody-else-may-read')
  await bridge.close()

  const files = await traceFiles(fixture.dataDir)
  expect(files).toHaveLength(1)
  expect((await stat(files[0]!)).mode & 0o777).toBe(0o600)
  expect((await stat(join(fixture.dataDir, 'traces'))).mode & 0o777).toBe(0o700)
  const text = await readFile(files[0]!, 'utf8')
  expect(text).not.toContain(SECRET)
  expect(text).not.toContain('the-prompt-words')
  expect(text).not.toContain('echo')
  expect(text).not.toContain(fixture.workspace)

  const lines = linesOf(text)
  expect(lines[0]).toMatchObject({ start: { harness: 'fake', session: sessionId } })
  expect(lines.at(-1)).toMatchObject({ exit: { code: 0, signal: null } })
  for (const line of lines) expect(typeof line.at).toBe('number')
  const messages = lines.filter(line => line.dir).map(line => ({ dir: line.dir, ...(JSON.parse(line.line!) as Traced) }))
  const sent = messages.filter(message => message.dir === 'out' && message.method).map(message => message.method)
  expect(sent.slice(0, 3)).toEqual(['initialize', 'session/new', 'session/prompt'])
  // What stays says how the conversation went: the methods, the IDs, the kinds of update and how the turn stopped.
  const prompt = messages.find(message => message.method === 'session/prompt')!
  const opened = messages.find(message => message.dir === 'in' && message.id === 1)!
  expect(prompt.params!.sessionId).toBe(opened.result!.sessionId)
  expect(prompt.params!.sessionId).not.toMatch(/^<\d+ chars>$/u)
  expect(prompt.params!.prompt).toEqual([{ type: 'text', text: expect.stringMatching(/^<\d+ chars>$/u) }])
  const chunk = messages.find(message => message.params?.update?.sessionUpdate === 'agent_message_chunk')
  expect(chunk).toMatchObject({
    dir: 'in',
    method: 'session/update',
    params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: expect.stringMatching(/^<\d+ chars>$/u) } } },
  })
  expect(messages.find(message => message.dir === 'in' && message.id === prompt.id)).toMatchObject({ result: { stopReason: 'end_turn' } })
  expect(messages.find(message => message.dir === 'in' && message.id === 0)!.result!.protocolVersion).toBe(1)

  // The recorder's own reader takes the file as it takes a recording.
  const entries = entriesFromLog(lines)
  expect(entries.filter(entry => entry.type === 'expect_outbound').length).toBeGreaterThanOrEqual(3)
  expect(entries.some(entry => entry.type === 'emit_inbound')).toBe(true)
})

it('records nothing, and makes no directory for it, unless the owner turned the trace on', async () => {
  const fixture = await fakeAgent({ FAKE_SECRET: SECRET })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, PROMPT)
  await settled(bridge, sessionId)
  await bridge.close()
  expect(await readdir(fixture.dataDir)).not.toContain('traces')
})

it('keeps no trace of a session that carries attachments, and ends one when attachments reach its process', async () => {
  const picture = {
    id: 'abcdefghijklmnopqrstuv',
    name: 'private-scan.png',
    kind: 'image' as const,
    mime: 'image/png' as const,
    size: 5,
    sha256: 'a'.repeat(64),
  }
  const fixture = await fakeAgent({ FAKE_ACP_CAPS: 'images,embedded' }, { protocolTrace: true })
  const bridge = await fixture.open({ readAttachment: async () => ({ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }) })
  const sessionId = await fixture.start(bridge, 'echo plain words')
  await settled(bridge, sessionId)
  // The next turn brings a picture to the same process: its trace ends before the prompt is written.
  await bridge.prompt(sessionId, 'read-attachments', 'with-picture', { attachments: [picture] })
  await settled(bridge, sessionId)
  await bridge.close()
  const files = await traceFiles(fixture.dataDir)
  expect(files).toHaveLength(1)
  const text = await readFile(files[0]!, 'utf8')
  const lines = linesOf(text)
  expect(lines.at(-1)).toEqual({ at: expect.any(Number), stopped: 'attachments' })
  expect(lines.filter(line => line.dir === 'out' && line.line!.includes('session/prompt'))).toHaveLength(1)
  expect(text).not.toContain('private-scan')
  expect(text).not.toContain('aGVsbG8=')

  // A process started for the session from now on is not traced at all.
  const again = await fixture.open({ readAttachment: async () => ({ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }) })
  await again.detail(sessionId)
  await again.close()
  expect(await traceFiles(fixture.dataDir)).toHaveLength(1)
})

it('says once that a trace cannot be written, and runs the agent as if tracing were off', async () => {
  const fixture = await fakeAgent({}, { protocolTrace: true })
  const bridge = await fixture.open()
  // Where the traces would go there is a file.
  await writeFile(join(fixture.dataDir, 'traces'), 'in the way')
  const sessionId = await fixture.start(bridge, 'echo one')
  expect(assistantText(await settled(bridge, sessionId))).toBe('echo: echo one')
  await fixture.prompt(bridge, sessionId, 'echo two')
  expect(assistantText(await settled(bridge, sessionId))).toContain('echo: echo two')
  await bridge.close()
  expect(fixture.diagnostics.filter(line => line.includes('协议跟踪'))).toHaveLength(1)
  expect(await readFile(join(fixture.dataDir, 'traces'), 'utf8')).toBe('in the way')
})

const same = (text: string) => text

/** Pseudonyms a test can read: the ID itself, marked. A real trace's are keyed hashes. */
const named = (id: string) => `<id ${id}>`
const scrubbed = (message: unknown, wire: TraceWire = 'acp') => JSON.parse(traceLine(JSON.stringify(message), same, wire, named)) as unknown
const whole = (value: unknown) => `<${JSON.stringify(value).length} chars>`

it('keeps a string only at a position its protocol defines, as a listed word, a plain name or a pseudonym', () => {
  const rawInput = { command: 'rm -rf /', pin: 1234 }
  const mcpServers = [{ name: 'files', command: '/bin/x', env: [{ name: 'TOKEN', value: 'abc' }] }]
  const meta = { 'src/private/file.ts': { delta: 'Hel' }, flag: true }
  expect(
    scrubbed({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        cwd: '/Users/alice/secret-project',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_1',
          title: 'Run rm -rf',
          kind: 'execute',
          status: 'pending',
          rawInput,
          locations: [{ path: '/w/a.txt', line: 3 }],
          content: [{ type: 'diff', path: '/w/a.txt', oldText: 'a', newText: 'b' }],
        },
        mcpServers,
        _meta: meta,
      },
    }),
  ).toEqual({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/update',
    params: {
      sessionId: '<id s:sess-1>',
      cwd: '<27 chars>',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: '<id s:call_1>',
        title: '<10 chars>',
        kind: 'execute',
        status: 'pending',
        rawInput: whole(rawInput),
        locations: [{ path: '<8 chars>', line: '<number>' }],
        content: [{ type: 'diff', path: '<8 chars>', oldText: '<1 chars>', newText: '<1 chars>' }],
      },
      mcpServers: whole(mcpServers),
      _meta: whole(meta),
    },
  })
  // An error keeps its code and loses what it says.
  expect(scrubbed({ id: 'a', error: { code: -32601, message: 'Method not found: /Users/alice', data: { path: '/x' } } })).toEqual({
    id: '<id s:a>',
    error: { code: -32601, message: '<30 chars>', data: whole({ path: '/x' }) },
  })
  // A word outside its position's vocabulary, a name that is no plain name: their lengths.
  expect(
    scrubbed({
      method: 'two words',
      params: { update: { sessionUpdate: 'x'.repeat(65), kind: 'Blocked on review', status: 'two\nlines' } },
    }),
  ).toEqual({ method: '<9 chars>', params: { update: { sessionUpdate: '<65 chars>', kind: '<17 chars>', status: '<9 chars>' } } })
  // The same word where the protocol has no such field is content like any other.
  expect(scrubbed({ kind: 'execute', status: 'pending', params: { state: 'idle', type: 'text' } })).toEqual({
    kind: '<7 chars>',
    status: '<7 chars>',
    params: { state: '<4 chars>', type: '<4 chars>' },
  })
})

it('writes a pseudonym for an ID an agent minted: the same within one trace, another in the next, never the ID', () => {
  const first = tracePseudonyms()
  const line = (sessionId: string, pseudonym: (id: string) => string) =>
    (JSON.parse(traceLine(JSON.stringify({ params: { sessionId } }), same, 'acp', pseudonym)) as { params: { sessionId: string } }).params
      .sessionId
  const id = 'fix-the-login-bug-for-acme'
  expect(line(id, first)).toMatch(/^<id [0-9a-f]{8}>$/u)
  expect(line(id, first)).toBe(line(id, first))
  expect(line('another-session', first)).not.toBe(line(id, first))
  expect(line(id, tracePseudonyms())).not.toBe(line(id, first))
  // A number where an ID belongs is an ID too; the envelope's own number is the one that stays.
  expect(scrubbed({ id: 12, params: { sessionId: 4111111111111111, requestId: 12 } })).toEqual({
    id: 12,
    params: { sessionId: '<id n:4111111111111111>', requestId: 12 },
  })
})

const PERSON = 'acme-payroll'
const TICKET = 'PROJ-123'
const BLOCKED = 'Blocked on Acme contract review'
const MODEL = 'vendor-large-2026'
const TITLE = 'Quarterly layoffs plan'
const HOME = '/Users/alice/clients/acme'
const ENV_VALUE = 'sk-live-0123456789abcdef'
const HEADER = 'Bearer abcdef0123456789'
const NOTE = 'hi there'
/** Every string and number of a person, an agent or this computer the lines below carry. */
const PRIVATE: readonly string[] = [
  PERSON,
  TICKET,
  'Blocked',
  'Acme',
  MODEL,
  'vendor',
  TITLE,
  'layoffs',
  HOME,
  'alice',
  ENV_VALUE,
  HEADER,
  NOTE,
  '104,105',
  '9007199254',
  'work@',
]

function expectNothingPrivate(text: string): void {
  for (const secret of PRIVATE) expect(text).not.toContain(secret)
}

it('keeps no name a person gave a server, no result of a tool, no metadata, bytes, model, title, path or value', async () => {
  const buffer = { type: 'Buffer', data: [...Buffer.from(NOTE)] }
  const lines: Array<[TraceWire, unknown]> = [
    // Latch's own `thread/start` to Codex: the servers a person named are the keys of a map.
    [
      'codex',
      {
        id: 3,
        method: 'thread/start',
        params: {
          cwd: HOME,
          model: MODEL,
          config: { [`mcp_servers.${PERSON}`]: { command: 'npx', args: ['-y', TICKET], env: { API_KEY: ENV_VALUE } } },
        },
      },
    ],
    // A map keyed by a person's names outside any body key.
    [
      'acp',
      { jsonrpc: '2.0', method: 'x/servers', params: { servers: { [PERSON]: { state: 'ready' } }, accounts: { 'work@example.com': 1 } } },
    ],
    // A tool's structured result, in a call's update and in an answer.
    [
      'acp',
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'completed',
            title: TITLE,
            locations: [{ path: `${HOME}/notes.md`, line: 9007199254 }],
            structuredContent: { id: TICKET, status: BLOCKED },
            rawOutput: { id: TICKET, status: BLOCKED },
            content: [{ type: 'content', content: { type: 'text', text: BLOCKED, id: TICKET, status: BLOCKED } }],
            extra: { id: TICKET, type: PERSON, status: BLOCKED, kind: PERSON, category: PERSON, priority: PERSON, role: PERSON },
          },
        },
      },
    ],
    ['acp', { jsonrpc: '2.0', id: 9, result: { id: TICKET, status: BLOCKED, type: PERSON, kind: PERSON, role: PERSON, isError: false } }],
    // Metadata of any shape, a model listed by its ID, a serialised Buffer, a number that is an account.
    [
      'acp',
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          sessionId: 's1',
          _meta: { account: { id: TICKET, plan: PERSON }, [MODEL]: { type: 'chat' } },
          models: { currentModelId: MODEL, availableModels: [{ modelId: MODEL, name: MODEL }] },
          configOptions: [
            { id: 'model', category: 'model', type: 'select', currentValue: MODEL, options: [{ value: MODEL, name: MODEL }] },
          ],
          blob: buffer,
          accountId: 9007199254,
          byModel: { [MODEL]: { inputTokens: 9007199254 } },
        },
      },
    ],
    [
      'acp',
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'session_info_update', title: TITLE } },
      },
    ],
    // What Latch itself sends to start a session: where, and the servers with their environment and headers.
    [
      'acp',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {
          cwd: HOME,
          additionalDirectories: [`${HOME}/other`],
          mcpServers: [{ name: PERSON, command: 'npx', args: [TICKET], env: [{ name: 'API_KEY', value: ENV_VALUE }] }],
          servers: [{ name: PERSON, type: 'http', url: `https://${PERSON}.example`, headers: [{ name: 'Authorization', value: HEADER }] }],
          env: { API_KEY: ENV_VALUE },
          headers: { Authorization: HEADER },
        },
      },
    ],
    // The other wires' own shapes.
    ['pi', { type: 'response', command: 'get_state', success: true, id: 4, data: { model: { id: MODEL }, sessionName: TITLE, cwd: HOME } }],
    ['pi', { type: 'tool_execution_end', toolCallId: `call-${PERSON}`, toolName: PERSON, result: { id: TICKET, status: BLOCKED } }],
    ['cursor', { id: 5, result: { title: TITLE, model: MODEL, cwd: HOME } }],
    ['cursor', { event: 'output', callId: `shell-${PERSON}`, text: BLOCKED, status: BLOCKED }],
    [
      'codex',
      {
        method: 'item/completed',
        params: { threadId: TICKET, item: { id: TICKET, type: 'mcpToolCall', server: PERSON, result: { content: [BLOCKED] } } },
      },
    ],
  ]
  // Through the traces themselves, one for each wire, in both directions: what is read back is what is on disk.
  const directory = await traceDirectory()
  const traces = new Map<TraceWire, ProtocolTrace>()
  for (const [wire, message] of lines) {
    if (!traces.has(wire))
      traces.set(wire, new ProtocolTrace({ directory, redact: same, wire, start: { harness: 'fake', session: `task-${wire}` } }))
    for (const dir of ['out', 'in'] as const) traces.get(wire)!.line(dir, JSON.stringify(message))
  }
  for (const trace of traces.values()) {
    trace.exit({ code: 0, signal: null })
    await trace.settled()
  }
  const files = await readdir(directory)
  expect(files).toHaveLength(traces.size)
  const text = (await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')))).join('\n')
  expect(linesOf(text).filter(line => line.dir)).toHaveLength(lines.length * 2)
  expectNothingPrivate(text)
  // The shape is still there to read: which method, which kind of update, how it ended.
  const kept = linesOf(text)
    .flatMap(line => (line.line ? [line.line] : []))
    .join('\n')
  expect(kept).toContain('"method":"thread/start"')
  expect(kept).toContain('"sessionUpdate":"tool_call_update"')
  expect(kept).toContain('"status":"completed"')
  expect(kept).toContain('"command":"get_state"')
  // A list of numbers is its length, wherever it sits; a number alone is a number and no more.
  expect(scrubbed({ params: { bytes: buffer.data, update: { used: 1.5, size: 200000 } } })).toEqual({
    params: { '<key 1>': `<${buffer.data.length} numbers>`, update: { used: '<number>', size: 200000 } },
  })
  // A key that is no protocol field is counted, not written.
  expect(scrubbed({ params: { [PERSON]: 1, [MODEL]: true, servers: { [PERSON]: {} } } })).toEqual({
    params: { '<key 1>': '<number>', '<key 2>': true, servers: { '<key 1>': {} } },
  })
})

/** A word no protocol table or field list holds, and a number none would write. */
const MARK = 'zqmark'
const MARK_NUMBER = 7_919_000
const markOf = (index: number) => `${MARK}${index}x`
const numberOf = (index: number) => MARK_NUMBER + index

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/**
 * Random nested JSON where every string, every number and every key it makes up is a marker, hung under keys of every
 * kind: protocol fields (where the table may or may not place them), body keys, and made-up names.
 */
const markedJson: Arbitrary<Json> = {
  generate(rng) {
    let made = 0
    const known = ['params', 'result', 'update', 'toolCall', 'options', 'content', 'status', 'kind', 'type', 'id', 'role', 'category']
    const more = ['_meta', 'config', 'rawOutput', 'data', 'details', 'name', 'title', 'model', 'servers', 'priority', 'sessionId', 'usage']
    const key = () => (rng.bool(0.6) ? rng.pick([...known, ...more]) : markOf(made++))
    const build = (depth: number): Json => {
      const choice = depth > 5 ? rng.int(0, 2) : rng.int(0, 5)
      if (choice === 0) return markOf(made++)
      if (choice === 1) return numberOf(made++)
      if (choice === 2) return rng.pick([true, false, null])
      if (choice === 3) return Array.from({ length: rng.int(0, 4) }, () => build(depth + 1))
      return Object.fromEntries(Array.from({ length: rng.int(0, 5) }, () => [key(), build(depth + 1)]))
    }
    // Under a made-up key at the root, and as params and result of a message: no marker sits at a kept position, since
    // no marker is a word of any vocabulary, a plain integer at a counted field's place aside, which the keys avoid.
    return { jsonrpc: '2.0', method: 'session/update', [markOf(made++)]: build(0), params: build(1), result: build(1) }
  },
}

it('writes no marker string, number or key of random JSON, whichever wire the line is read as', () => {
  // Not a keyed hash here: its eight digits could, once in many runs, read as a marker number.
  const pseudonym = () => '<id>'
  forAll(
    gen.tuple(markedJson, gen.constantFrom<TraceWire>('acp', 'codex', 'pi', 'cursor')),
    ([message, wire]) => {
      const line = traceLine(JSON.stringify(message), same, wire, pseudonym)
      expect(line).not.toContain(MARK)
      // No marker number: neither as a number nor inside a list's digits.
      expect(line).not.toMatch(/7919\d{3}/u)
      // It is still one line of JSON, with the message's method where the wire's messages have one.
      expect((JSON.parse(line) as { method?: string }).method).toBe(wire === 'cursor' ? '<14 chars>' : 'session/update')
    },
    { runs: 1500, seed: 0x7ace_0001 },
  )
})

it('redacts a line before it reads it, drops a name its redaction would change, and keeps only the length of what is no message', () => {
  const redact = (text: string) => text.replaceAll(SECRET, '[redacted]')
  const hidden = (text: string) => text.replaceAll('has-secret', '[redacted]')
  expect(traceLine(JSON.stringify({ method: 'ok/name' }), hidden)).toBe('{"method":"ok/name"}')
  expect(traceLine(JSON.stringify({ method: 'has-secret' }), hidden)).toBe('{"method":"<10 chars>"}')
  // Escaped in the line and plain once parsed: the raw line's redaction misses it, and the name is still not written.
  expect(traceLine('{"method":"\\u0068as-secret"}', hidden)).toBe('{"method":"<10 chars>"}')
  expect(traceLine(`not json ${SECRET}`, redact)).toBe(`<${9 + SECRET.length} chars>`)
  expect(traceLine('"just a string"', redact)).toBe('<15 chars>')
  expect(traceLine(JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) }), redact)).toMatch(/^<\d+ chars>$/u)
  // Nested past what can be walked: its length, and the trace goes on.
  const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`
  expect(traceLine(deep, redact)).toMatch(/<\d+ chars>/u)
})

async function traceDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-trace-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return join(root, 'traces')
}

it('stops at its size, says so in its last line, and takes nothing after', async () => {
  const directory = await traceDirectory()
  const trace = new ProtocolTrace({ directory, redact: same, start: { harness: 'fake', session: 'task-1' }, maxBytes: 4096 })
  for (let index = 0; index < 500; index++) trace.line('out', JSON.stringify({ jsonrpc: '2.0', id: index, method: 'session/prompt' }))
  trace.exit({ code: 0, signal: null })
  await trace.settled()
  const [name] = await readdir(directory)
  const text = await readFile(join(directory, name!), 'utf8')
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096)
  expect(Buffer.byteLength(text)).toBeGreaterThan(3000)
  const lines = linesOf(text)
  expect(lines.at(-1)).toEqual({ at: expect.any(Number), stopped: 'size' })
  expect(lines.filter(line => line.dir)).toHaveLength(lines.length - 2)
})

it('counts what is still being written toward its size, so the file never passes it', async () => {
  const directory = await traceDirectory()
  const trace = new ProtocolTrace({ directory, redact: same, start: { harness: 'fake', session: 'task-1' }, maxBytes: 4096 })
  await trace.settled()
  // Each about 1400 bytes in the file (the keys stay, each value is a word): two fit beside the first line, three do not.
  const big = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { options: Array.from({ length: 50 }, () => ({ kind: 'allow_once' })) },
  })
  const size = Buffer.byteLength(JSON.stringify({ at: Date.now(), dir: 'in', line: traceLine(big, same) })) + 1
  expect(size).toBeGreaterThan(1300)
  expect(size).toBeLessThan(1800)
  trace.line('in', big)
  // The append has begun and cannot end before the event loop turns: these arrive while it is in flight.
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  trace.line('in', big)
  trace.line('in', big)
  trace.exit({ code: 0, signal: null })
  await trace.settled()
  const [name] = await readdir(directory)
  const text = await readFile(join(directory, name!), 'utf8')
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096)
  const lines = linesOf(text)
  expect(lines.filter(line => line.dir)).toHaveLength(2)
  expect(lines.at(-1)).toEqual({ at: expect.any(Number), stopped: 'size' })
})

it('reads a pi process’s lines by pi’s own positions', async () => {
  const cleanups: Array<() => Promise<void> | void> = []
  onTestFinished(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })
  const root = await mkdtemp(join(tmpdir(), 'latch-trace-pi-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const paths = { dataDir: join(root, 'data'), workspace: join(root, 'workspace'), tmpRoot: join(root, 'run-tmp') }
  await mkdir(paths.workspace)
  await mkdir(paths.tmpRoot, { mode: 0o700 })
  const driver = await activate(
    createAcpAgentPlugin(
      { id: 'pi', name: 'pi', presetId: 'pi', command: process.execPath, args: [FAKE_PI_AGENT], enabled: true, env: {} },
      { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, protocolTrace: true },
    ),
    cleanups,
  )
  const bridge = await openBridge(driver, paths, cleanups)
  const { sessionId } = await bridge.createTask({
    prompt: 'the-prompt-words-nobody-else-may-read',
    requestId: 'trace-pi',
    cwd: paths.workspace,
  })
  await settled(bridge, sessionId)
  await bridge.close()
  const [file] = await traceFiles(paths.dataDir)
  const text = await readFile(file!, 'utf8')
  expect(text).not.toContain('the-prompt-words')
  expect(text).not.toContain(paths.workspace)
  const sent = linesOf(text)
    .filter(line => line.dir === 'out')
    .map(line => (JSON.parse(line.line!) as { type?: string }).type)
  expect(sent).toContain('get_state')
  expect(sent).toContain('prompt')
})

it('keeps the newest files of a directory and removes the oldest when another starts', async () => {
  const directory = await traceDirectory()
  const names: string[] = []
  for (let index = 0; index < 4; index++) {
    const trace = new ProtocolTrace({ directory, redact: same, start: { harness: 'fake', session: `task-${index}` }, keep: 3 })
    trace.exit({ code: 0, signal: null })
    await trace.settled()
    const made = (await readdir(directory)).find(name => !names.includes(name))!
    names.push(made)
    // Each a second older than the next, whatever the file system's clock made of them.
    await utimes(join(directory, made), 1_000 + index, 1_000 + index)
  }
  const kept = await readdir(directory)
  expect(kept.toSorted()).toEqual(names.slice(1).toSorted())
  // What is not a trace file is not this module's to remove.
  await writeFile(join(directory, 'notes.txt'), 'mine')
  const last = new ProtocolTrace({ directory, redact: same, start: { harness: 'fake', session: 'task-9' }, keep: 1 })
  last.exit({ code: 0, signal: null })
  await last.settled()
  const left = await readdir(directory)
  expect(left).toContain('notes.txt')
  expect(left.filter(name => name.endsWith('.jsonl'))).toHaveLength(1)
})

it('writes through no link left where its directory should be', async () => {
  const directory = await traceDirectory()
  const elsewhere = await mkdtemp(join(tmpdir(), 'latch-trace-elsewhere-'))
  onTestFinished(() => rm(elsewhere, { recursive: true, force: true }))
  await symlink(elsewhere, directory)
  const said: string[] = []
  const trace = new ProtocolTrace({
    directory,
    redact: same,
    log: text => void said.push(text),
    start: { harness: 'fake', session: 'task-1' },
  })
  trace.line('out', '{"method":"initialize"}')
  trace.exit({ code: 0, signal: null })
  await trace.settled()
  await vi.waitFor(() => expect(said).toHaveLength(1))
  expect(await readdir(elsewhere)).toEqual([])
})

it('names what ACP v2 replays, logs in with, prints and fails with, and none of its words', () => {
  const update = (value: object) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: value } })
  const told = (value: object) => (scrubbed(value) as { params: { update: object } }).params.update
  expect(
    scrubbed({ jsonrpc: '2.0', id: 1, method: 'session/resume', params: { sessionId: 'sess-1', replayFrom: { type: 'start' } } }),
  ).toMatchObject({ params: { replayFrom: { type: 'start' } } })
  expect(scrubbed({ jsonrpc: '2.0', id: 0, result: { authMethods: [{ methodId: 'login', type: 'terminal' }] } })).toMatchObject({
    result: { authMethods: [{ methodId: '<id s:login>', type: 'terminal' }] },
  })
  expect(told(update({ sessionUpdate: 'terminal_output_chunk', terminalId: 'term-1', data: 'c2VjcmV0' }))).toEqual({
    sessionUpdate: 'terminal_output_chunk',
    terminalId: '<id s:term-1>',
    data: '<8 chars>',
  })
  expect(
    told(update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code: -32000, message: 'private' } })),
  ).toMatchObject({ stopReason: 'error', error: { code: -32000, message: '<7 chars>' } })
})

it('tells which turn and goal a Harness’s own methods are about, and none of their words', () => {
  const read = (method: string, params: unknown) => (scrubbed({ method, params }) as { params: unknown }).params
  const turn = { sessionId: 's1', source: 'goal', reason: 'cancelled', turnId: 't1', kind: 'my-kind' }
  expect(read('_qwencode/end_turn', turn)).toEqual({
    sessionId: '<id s:s1>',
    source: 'goal',
    reason: 'cancelled',
    turnId: '<id s:t1>',
    kind: '<7 chars>',
  })
  const holds = [{ category: 'shell', id: 'npm run secret' }]
  expect(read('qwen/notify/channel/active-work', { sessions: [{ sessionId: 's1', holds }] })).toEqual({
    sessions: [{ sessionId: '<id s:s1>', holds: [{ category: 'shell', id: '<14 chars>' }] }],
  })
  const goal = { goalId: 'g1', revision: 3, status: 'active', objective: 'ship it' }
  const update = { sessionUpdate: 'agent_message_chunk', _meta: { source: 'other words', goalState: { goal } } }
  expect(read('session/update', { update })).toEqual({
    update: {
      sessionUpdate: 'agent_message_chunk',
      _meta: {
        source: '<11 chars>',
        goalState: { goal: { goalId: '<id s:g1>', revision: 3, status: 'active', '<key 1>': '<7 chars>' } },
      },
    },
  })
  const queue = { sessionId: 's1', runningPromptId: 'p1', runningText: 'my words', entries: [{ id: 'p2', text: 'and more' }] }
  expect(read('_x.ai/queue/changed', queue)).toEqual({
    sessionId: '<id s:s1>',
    runningPromptId: '<id s:p1>',
    '<key 1>': '<8 chars>',
    entries: [{ id: '<id s:p2>', text: '<8 chars>' }],
  })
  const finished = { sessionUpdate: 'subagent_finished', child_session_id: 'c1', status: 'my status', will_wake: true, output: 'found' }
  expect(read('_x.ai/session_notification', { update: finished })).toEqual({
    update: {
      sessionUpdate: 'subagent_finished',
      child_session_id: '<id s:c1>',
      status: '<9 chars>',
      will_wake: true,
      output: '<5 chars>',
    },
  })
})

it('tells which of Copilot’s events came, whose they are and what was counted, and none of their words', () => {
  const read = (params: Record<string, unknown>) =>
    (scrubbed({ method: 'github.com/copilot/sessionEvent', params: { sessionId: 's1', ...params } }) as { params: unknown }).params
  const started = { toolCallId: 'c1', agentName: 'my reviewer', executionMode: 'background' }
  expect(read({ type: 'subagent.started', agentId: 'a1', data: started })).toEqual({
    sessionId: '<id s:s1>',
    type: 'subagent.started',
    agentId: '<id s:a1>',
    data: { toolCallId: '<id s:c1>', '<key 1>': '<11 chars>', executionMode: 'background' },
  })
  expect(read({ type: 'session.error', data: { errorType: 'quota', message: 'no budget' } })).toEqual({
    sessionId: '<id s:s1>',
    type: 'session.error',
    data: { errorType: 'quota', message: '<9 chars>' },
  })
  expect(read({ type: 'my.event', data: { inputTokens: 12 } })).toEqual({
    sessionId: '<id s:s1>',
    type: '<8 chars>',
    data: { inputTokens: 12 },
  })
})

it('tells what goose and Qwen Code say of a subagent, and none of their words', () => {
  const read = (method: string, params: unknown) => (scrubbed({ method, params }) as { params: unknown }).params
  const notice = { sessionUpdate: 'status_message', status: { type: 'notice', message: 'Subagent kid completed: found it' } }
  expect(read('_goose/unstable/session/update', { sessionId: 's1', update: notice })).toEqual({
    sessionId: '<id s:s1>',
    update: { sessionUpdate: 'status_message', status: { type: 'notice', message: '<32 chars>' } },
  })
  const delegated = { sessionUpdate: 'tool_call_update', status: 'completed', _meta: { goose: { subagentSessionId: 'kid' } } }
  expect(read('session/update', { update: delegated })).toEqual({
    update: { ...delegated, _meta: { goose: { subagentSessionId: '<id s:kid>' } } },
  })
  expect(read('qwen/control/session/task/cancel', { sessionId: 's1', taskId: 't1', taskKind: 'agent' })).toEqual({
    sessionId: '<id s:s1>',
    taskId: '<id s:t1>',
    taskKind: 'agent',
  })
  const meta = {
    parentToolCallId: 'c1',
    toolName: 'my_tool',
    backgroundTask: { taskId: 't1', toolUseId: 'c1', status: 'completed', kind: 'agent' },
  }
  expect(read('session/update', { update: { sessionUpdate: 'agent_message_chunk', _meta: meta } })).toEqual({
    update: {
      sessionUpdate: 'agent_message_chunk',
      _meta: {
        parentToolCallId: '<id s:c1>',
        toolName: '<7 chars>',
        backgroundTask: { taskId: '<id s:t1>', toolUseId: '<id s:c1>', status: 'completed', kind: 'agent' },
      },
    },
  })
})

it('tells what Latch’s plugin in DeepSeek Harness says and is asked, and none of the words', () => {
  const read = (method: string, params: unknown) => (scrubbed({ method, params }) as { params: unknown }).params
  const stands = { sessionId: 's1', running: false, goal: true, jobs: false, cause: 'background', stopReason: 'end_turn' }
  expect(read('_latch/activity', stands)).toEqual({ ...stands, sessionId: '<id s:s1>' })
  expect(read('_latch/goal', { sessionId: 's1', goal: { objective: 'Ship it', status: 'paused' } })).toEqual({
    sessionId: '<id s:s1>',
    goal: { '<key 1>': '<7 chars>', status: 'paused' },
  })
  expect(read('_latch/add', { sessionId: 's1', requestId: 3, text: 'do more' })).toEqual({
    sessionId: '<id s:s1>',
    requestId: 3,
    text: '<7 chars>',
  })
  expect(read('_latch/answer', { sessionId: 's1', requestId: 3, outcome: 'injected' })).toEqual({
    sessionId: '<id s:s1>',
    requestId: 3,
    outcome: 'injected',
  })
  const usage = { inputTokens: 10, outputTokens: 2, cachedReadTokens: 4 }
  expect(read('session/update', { update: { sessionUpdate: 'agent_message_chunk', _meta: { usage } } })).toEqual({
    update: { sessionUpdate: 'agent_message_chunk', _meta: { usage } },
  })
})

it('scrubs ACP v2 state updates, permission subjects, boolean config writes and quota pools by position', () => {
  expect(
    scrubbed({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_config_option',
      params: { sessionId: 'sess-1', configId: 'fast', type: 'boolean', value: true },
    }),
  ).toEqual({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/set_config_option',
    params: { sessionId: '<id s:sess-1>', configId: '<id s:fast>', type: 'boolean', value: true },
  })

  expect(
    scrubbed({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } },
    }),
  ).toEqual({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: '<id s:sess-1>', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } },
  })

  expect(
    scrubbed({
      jsonrpc: '2.0',
      id: 4,
      result: {
        pools: [
          {
            poolId: 'plan',
            label: 'Private label',
            url: 'https://vendor.example/account/secret',
            state: 'available',
            meters: [{ meterId: 'm_5h', usedPercent: 42.5, window: 'PT5H', status: 'warning' }],
          },
        ],
      },
    }),
  ).toEqual({
    jsonrpc: '2.0',
    id: 4,
    result: {
      pools: [
        {
          poolId: '<id s:plan>',
          label: '<13 chars>',
          url: '<37 chars>',
          state: 'available',
          meters: [{ meterId: '<id s:m_5h>', usedPercent: '<number>', window: '<4 chars>', status: 'warning' }],
        },
      ],
    },
  })
})
