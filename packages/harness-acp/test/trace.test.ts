import { mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { entriesFromLog } from '@latch-code/testkit'
import { ProtocolTrace, traceLine } from '../src/wires/trace.ts'
import { assistantText, fakeAgent, settled } from './helpers/fake-bridge.ts'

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

it('keeps a string only under a listed key, short and on one line, and everything else as its length', () => {
  const scrubbed = (message: unknown) => JSON.parse(traceLine(JSON.stringify(message), same)) as unknown
  const whole = (value: unknown) => `<${JSON.stringify(value).length} chars>`
  const rawInput = { command: 'rm -rf /', pin: 1234 }
  const mcpServers = [{ name: 'files', command: '/bin/x', env: [{ name: 'TOKEN', value: 'abc' }] }]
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
        _meta: { 'src/private/file.ts': { delta: 'Hel' }, flag: true },
      },
    }),
  ).toEqual({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/update',
    params: {
      sessionId: 'sess-1',
      cwd: '<27 chars>',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        title: '<10 chars>',
        kind: 'execute',
        status: 'pending',
        rawInput: whole(rawInput),
        locations: [{ path: '<8 chars>', line: 3 }],
        content: [{ type: 'diff', path: '<8 chars>', oldText: '<1 chars>', newText: '<1 chars>' }],
      },
      mcpServers: whole(mcpServers),
      _meta: { '<key 1: 19 chars>': { delta: '<3 chars>' }, flag: true },
    },
  })
  // An error keeps its code and loses what it says; a listed key keeps no long or many-lined value.
  expect(scrubbed({ id: 'a', error: { code: -32601, message: 'Method not found: /Users/alice', data: { path: '/x' } } })).toEqual({
    id: 'a',
    error: { code: -32601, message: '<30 chars>', data: { path: '<2 chars>' } },
  })
  expect(scrubbed({ method: 'x'.repeat(129), kind: 'two\nlines' })).toEqual({ method: '<129 chars>', kind: '<9 chars>' })
})

it('redacts a line before it reads it and each kept value by itself, and keeps only the length of what is no message', () => {
  const redact = (text: string) => text.replaceAll(SECRET, '[redacted]')
  // The value a listed key holds is redacted as the process's diagnostics are.
  expect(traceLine(JSON.stringify({ method: 'auth', id: `key-${SECRET}` }), redact)).toBe('{"method":"auth","id":"key-[redacted]"}')
  // Escaped in the line and plain once parsed: the raw line's redaction misses it, the value's does not.
  const quoted = 'se"cret-with-a-quote'
  expect(traceLine(JSON.stringify({ id: quoted }), text => text.replaceAll(quoted, '[redacted]'))).toBe('{"id":"[redacted]"}')
  expect(traceLine(`not json ${SECRET}`, redact)).toBe(`<${9 + SECRET.length} chars>`)
  expect(traceLine('"just a string"', redact)).toBe('<15 chars>')
  expect(traceLine(JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) }), redact)).toMatch(/^<\d+ chars>$/u)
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
