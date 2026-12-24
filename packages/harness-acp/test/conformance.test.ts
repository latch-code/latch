// Parts of ACP v1 a client opts into or an agent announces: plans named by ID, messages between sessions, and an agent's
// own report of its login. With the fake agent only.
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail, Message } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { statusLogin } from '../src/auth.ts'
import { createAcpAgentPlugin, resolveCommand, setLoginPrograms, type AcpAgentOptions, type AgentRecord } from '../src/index.ts'
import { checkLogin, harnessLogin } from '../src/login.ts'
import { blockText } from '../src/mapping.ts'
import { agentProbePreview, probeAgent } from '../src/probe.ts'
import { childMessage, namedSessionReferences, type Child } from '../src/subagents.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setLoginPrograms(undefined)
})

let requests = 0
const rid = () => `conformance-${++requests}`

interface LogEntry {
  event: string
  method?: string | null
  params?: Record<string, unknown>
  [key: string]: unknown
}

async function activate(plugin: HarnessPlugin): Promise<HarnessDriver> {
  const drivers: HarnessDriver[] = []
  const disposers: Array<() => void | Promise<void>> = []
  await plugin.activate({
    registerHarness: driver => void drivers.push(driver),
    registerProvider: () => {},
    registerTool: () => {},
    registerClientPanel: () => {},
    registerSkill: () => {},
    registerTransport: () => {},
    registerModelService: () => {},
    registerHarnessOffer: () => {},
    registerMethod: () => {},
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    registerUiPanel: () => {},
    onDispose: dispose => void disposers.push(dispose),
  })
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

/** A bridge on the fake agent in fresh directories; `overrides` change its definition (a preset's profile, say). */
async function setup(env: Record<string, string> = {}, overrides: Partial<AgentRecord> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-conformance-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const tmpRoot = join(root, 'run-tmp')
  await mkdir(workspace)
  await mkdir(tmpRoot, { mode: 0o700 })
  const logFile = join(root, 'agent.log')
  const record: AgentRecord = {
    // An id per fixture: login facts are kept per definition for the life of the process.
    id: `fake-${++requests}`,
    name: 'Fake',
    command: process.execPath,
    args: [FAKE_ACP_AGENT],
    enabled: true,
    env: { FAKE_ACP_STATE: join(root, 'agent-state.json'), FAKE_ACP_LOG: logFile, ...env },
    ...overrides,
  }
  const driver = await activate(createAcpAgentPlugin(record, FAST))
  const bridge: Bridge = driver.create({
    dataDir: join(root, 'data'),
    workspaceRoot: workspace,
    tmpRoot,
    providerId: 'unused',
    registry: {
      acquire() {
        throw new Error('ACP sessions do not lease Host providers')
      },
    },
    securityEvent: () => {},
  })
  cleanups.push(() => bridge.close())
  await bridge.start()
  const settled = async (sessionId: string): Promise<DriverTaskDetail> => {
    await vi.waitFor(async () => expect(['running', 'waiting-approval']).not.toContain((await bridge.detail(sessionId)).summary.status), {
      timeout: 8_000,
      interval: 10,
    })
    return bridge.detail(sessionId)
  }
  return {
    root,
    dataDir: join(root, 'data'),
    record,
    driver,
    bridge,
    workspace,
    settled,
    /** Starts a session with `prompt` and waits for its turn to end. */
    async turn(prompt: string): Promise<DriverTaskDetail> {
      const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
      const { sessionId } = await bridge.createTask({ prompt, requestId: rid(), expectedLaunchHash: launchHash })
      return settled(sessionId)
    },
    async log(): Promise<LogEntry[]> {
      const text = await readFile(logFile, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as LogEntry)
    },
  }
}

const received = (log: LogEntry[], method: string) => log.filter(entry => entry.event === 'recv' && entry.method === method)
const capabilities = (log: LogEntry[]) => received(log, 'initialize')[0]!.params!.clientCapabilities as Record<string, unknown>
/** A preset whose profile takes plan approval itself, on the fake agent. */
const CURSOR = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'agent,plan,ask', FAKE_ACP_INITIAL_MODE: 'agent' }

describe('messages between sessions', () => {
  const subagents = (detail: DriverTaskDetail) => detail.messages.filter(message => message.subagent)
  const steps = (row: Message | undefined) => row!.subagent!.steps.filter(step => step.text).map(step => [step.role, step.text])

  it('shows what a subagent was sent and what it sent on its own row, each once and by who sent it', async () => {
    const fixture = await setup()
    const detail = await fixture.turn('messages')
    expect(detail.summary.status, JSON.stringify(detail.messages.at(-1))).toBe('idle')
    const [, row] = subagents(detail)
    expect(row!.subagent).toMatchObject({ title: 'Test investigator', status: 'done' })
    // What its parent sent first, streamed in two chunks, is the row's brief: not a step, and not a second time.
    expect(row!.subagent!.prompt).toBe('Find out why the tests fail.')
    expect(steps(row)).toEqual([
      ['assistant', 'looking'],
      // A later message from its parent is a follow-up, as replaced whole afterwards.
      ['user', 'Only on Windows, please.'],
      // Nobody was named as its sender, so it is not the parent's; another subagent's is named as that one's.
      ['system', '来自其他会话的消息：\nA note left for you.'],
      ['system', '来自「Reviewer」的消息：\nThe parser is fine.'],
      // Its own message back to its parent, in two chunks.
      ['assistant', 'A path separator is hard-coded.'],
    ])
    // The parent's own view of the brief made no row or reply of the session's.
    expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['the subagent found it'])
    expect(JSON.stringify(detail.messages.filter(message => !message.subagent))).not.toContain('Find out why')
    // The call that started it names it where the reference was; a session nobody announced is left out.
    const call = detail.messages.find(message => message.role === 'tool' && !message.subagent)
    expect(call?.tool?.output).toBe('started\n子 Agent：Test investigator')
  })

  it('leaves a message to a subagent’s own subagent to that one’s row when the agent linked the two views', async () => {
    const fixture = await setup()
    const [, row] = subagents(await fixture.turn('messages nest'))
    const nested = row!.subagent!.steps.find(step => step.subagent)
    expect(nested?.subagent).toMatchObject({ title: 'Path checker', prompt: 'Check the path separators.', status: 'done' })
    expect(steps(nested)).toEqual([])
    expect(steps(row).filter(([, text]) => text?.includes('path separators'))).toEqual([])
  })

  it('patches a message as its updates say: who sent it can come late, and an unlinked view stays where it was seen', () => {
    const child: Child = { acpSessionId: 'child', taskId: 'task', title: 'Helper', depth: 1, tools: new Map(), loose: new Map() }
    const row: Message = { id: 'row', role: 'tool', text: '', subagent: { title: 'Helper', steps: [] } }
    const parties = { parent: (id: string) => id === 'root', own: (id: string) => id === 'grandchild', title: () => undefined }
    const at = '2026-01-01T00:00:00.000Z'
    const send = (update: Parameters<typeof childMessage>[2]) => childMessage(child, row, update, parties, text => text, at)
    // Text before anyone is named: a note, never the parent's words.
    expect(send({ messageId: 'm1', piece: 'Start ' })).toBe(true)
    expect(steps(row)).toEqual([['system', '来自其他会话的消息：\nStart ']])
    // The agent then names the parent: the same message becomes the brief, and its note is emptied.
    send({ messageId: 'm1', senderSessionId: 'root', recipientSessionId: 'child' })
    send({ messageId: 'm1', piece: 'here.' })
    expect(row.subagent!.prompt).toBe('Start here.')
    expect(steps(row)).toEqual([])
    // The same again changes nothing.
    expect(send({ messageId: 'm1', senderSessionId: 'root' })).toBe(false)
    // Cleared content clears the brief; a later message from the parent is a follow-up.
    send({ messageId: 'm1', content: [] })
    expect(row.subagent!.prompt).toBeUndefined()
    send({ messageId: 'm1', content: [{ type: 'text', text: 'Start over.' }, 7, { type: 'text', text: ' Now.' }] })
    expect(row.subagent!.prompt).toBe('Start over. Now.')
    send({ messageId: 'm2', senderSessionId: 'root', content: [{ type: 'text', text: 'And hurry.' }] })
    expect(steps(row)).toEqual([['user', 'And hurry.']])
    // Its message to its own subagent with no word of that one's view is shown here; once linked, it is that row's.
    send({ messageId: 'm3', senderSessionId: 'child', recipientSessionId: 'grandchild', content: [{ type: 'text', text: 'Down.' }] })
    expect(steps(row).at(-1)).toEqual(['assistant', 'Down.'])
    send({ messageId: 'm3', recipientMessageId: 'theirs' })
    expect(steps(row)).toEqual([['user', 'And hurry.']])
  })

  it('goes on from the step it shows when a chunk comes for a message it no longer keeps, and leaves the brief alone', () => {
    const child: Child = { acpSessionId: 'child', taskId: 'task', title: 'Helper', depth: 1, tools: new Map(), loose: new Map() }
    const row: Message = { id: 'row', role: 'tool', text: '', subagent: { title: 'Helper', steps: [] } }
    const parties = {
      parent: (id: string) => id === 'root',
      own: () => false,
      title: (id: string) => (id === 'peer' ? 'Reviewer' : undefined),
    }
    const send = (update: Parameters<typeof childMessage>[2]) =>
      childMessage(child, row, update, parties, text => text, '2026-01-01T00:00:00.000Z')
    const words = (text: string) => [{ type: 'text', text }]
    send({ messageId: 'brief', senderSessionId: 'root', recipientSessionId: 'child', content: words('Find the cause.') })
    send({ messageId: 'reply', senderSessionId: 'child', recipientSessionId: 'root', content: words('It is the ') })
    send({ messageId: 'note', senderSessionId: 'peer', recipientSessionId: 'child', content: words('Check the ') })
    send({ messageId: 'more', senderSessionId: 'root', recipientSessionId: 'child', content: words('Also the') })
    const early = steps(row)
    expect(early).toEqual([
      ['assistant', 'It is the '],
      ['system', '来自「Reviewer」的消息：\nCheck the '],
      ['user', 'Also the'],
    ])
    // Enough later messages that the four above are forgotten; their steps stay.
    for (let index = 0; index < 200; index++)
      send({ messageId: `later-${index}`, senderSessionId: 'child', recipientSessionId: 'root', content: words(`later ${index}`) })
    expect(steps(row).slice(0, 3)).toEqual(early)
    const count = steps(row).length

    // Each late piece joins its own message, as whose words it was; none becomes a note from nobody.
    expect(send({ messageId: 'reply', piece: 'cache.' })).toBe(true)
    expect(send({ messageId: 'note', piece: 'lock.' })).toBe(true)
    expect(send({ messageId: 'more', piece: ' tests.' })).toBe(true)
    expect(steps(row).slice(0, 3)).toEqual([
      ['assistant', 'It is the cache.'],
      ['system', '来自「Reviewer」的消息：\nCheck the lock.'],
      ['user', 'Also the tests.'],
    ])
    // The brief has no step: a late piece of it neither clears it nor shows up as another session's message.
    expect(send({ messageId: 'brief', piece: ' Quickly.' })).toBe(false)
    expect(row.subagent!.prompt).toBe('Find the cause.')
    expect(steps(row)).toHaveLength(count)
  })

  it('reads the row’s brief from the parent’s own call first, and does not repeat it when the subagent’s view arrives', () => {
    const child: Child = { acpSessionId: 'child', taskId: 'task', title: 'Helper', depth: 1, tools: new Map(), loose: new Map() }
    const row: Message = { id: 'row', role: 'tool', text: '', subagent: { title: 'Helper', prompt: 'Count the files.', steps: [] } }
    const parties = { parent: (id: string) => id === 'root', own: () => false, title: () => undefined }
    const send = (update: Parameters<typeof childMessage>[2]) =>
      childMessage(child, row, update, parties, text => text, '2026-01-01T00:00:00.000Z')
    send({ messageId: 'm1', senderSessionId: 'root' })
    send({ messageId: 'm1', piece: 'Count the ' })
    send({ messageId: 'm1', piece: 'files.' })
    expect(row.subagent).toMatchObject({ prompt: 'Count the files.', steps: [] })
    send({ messageId: 'm2', senderSessionId: 'root', content: [{ type: 'text', text: 'Under src only.' }] })
    expect(steps(row)).toEqual([['user', 'Under src only.']])
  })

  it('names the subagents a tool call refers to in its output, and leaves the call alone when it refers to none', () => {
    const child: Child = { acpSessionId: 'child', taskId: 'task', title: 'Helper', depth: 1, tools: new Map(), loose: new Map() }
    const plain = { toolCallId: 'call', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] }
    expect(namedSessionReferences(plain, () => child)).toBe(plain)
    const referring = {
      toolCallId: 'call',
      content: [...plain.content, { type: 'session', sessionId: 'child' }, { type: 'session', sessionId: 'x' }],
    }
    expect(namedSessionReferences(referring, id => (id === 'child' ? child : undefined)).content).toEqual([
      ...plain.content,
      { type: 'content', content: { type: 'text', text: '子 Agent：Helper' } },
    ])
  })
})

describe('content Latch keeps only a placeholder for', () => {
  it('says which kind of audio an agent sent, when it gave a plain MIME type', () => {
    expect(blockText({ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' })).toBe('[音频 audio/wav]')
    expect(blockText({ type: 'audio', data: 'UklGRg==', mimeType: 'audio/vnd.dolby.dd-raw' })).toBe('[音频 audio/vnd.dolby.dd-raw]')
    expect(blockText({ type: 'audio', data: 'UklGRg==' })).toBe('[音频]')
    // Anything else in the field is not shown.
    expect(blockText({ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav](https://example.com)' })).toBe('[音频]')
  })
})

describe('plans named by ID', () => {
  it('are asked for, so an agent that keeps to ACP names its plans and Latch reads them into the checklist', async () => {
    const fixture = await setup()
    const one = await fixture.turn('plan')
    expect(capabilities(await fixture.log()).plan).toEqual({})
    expect((await fixture.log()).filter(entry => entry.event === 'checklist').map(entry => entry.sessionUpdate)).toEqual(['plan_update'])
    expect(one.plan).toEqual([
      { content: 'Read', status: 'completed', priority: 'high' },
      { content: 'Write', status: 'in_progress', priority: 'medium' },
    ])
    // Two plans by ID, one of them Markdown, whose task lines carry no priority.
    const both = await fixture.turn('plans')
    expect(both.plan).toEqual([
      { content: 'Read', status: 'completed', priority: 'high' },
      { content: 'Compare', status: 'in_progress', priority: 'low' },
      { content: 'Build', status: 'completed' },
      { content: 'Release', status: 'pending' },
    ])
  })

  it('are not asked for where the profile takes plan approval itself, and the agent’s whole checklist is read as before', async () => {
    const fixture = await setup(CURSOR, { presetId: 'cursor' })
    const one = await fixture.turn('plan')
    expect(one.summary.status, JSON.stringify(one.messages.at(-1))).toBe('idle')
    const log = await fixture.log()
    expect(capabilities(log)).not.toHaveProperty('plan')
    // What it was told before this capability existed, key for key.
    expect(Object.keys(capabilities(log)).sort()).toEqual(['auth', 'fs', 'session', 'subagents', 'terminal'])
    expect(log.filter(entry => entry.event === 'checklist').map(entry => entry.sessionUpdate)).toEqual(['plan'])
    expect(one.plan).toEqual([
      { content: 'Read', status: 'completed', priority: 'high' },
      { content: 'Write', status: 'in_progress', priority: 'medium' },
    ])
    // The same steps as one whole checklist, then a second without the first plan's.
    expect((await fixture.turn('plans drop')).plan).toEqual([
      { content: 'Build', status: 'completed', priority: 'medium' },
      { content: 'Release', status: 'pending', priority: 'medium' },
    ])
  })
})

describe("an agent's own report of its login, as ACP defines it", () => {
  const EMAIL = 'person@example.com'
  const asked = (log: LogEntry[]) => received(log, 'auth/status')

  it('reads the state and the label of the account in use, and nothing else of an account', () => {
    const account = { label: 'Fake Pro', active: true, name: 'Person', email: EMAIL, organization: 'Example Org', description: EMAIL }
    const read = statusLogin({ state: 'authenticated', accounts: [{ label: 'Vertex AI' }, account] })
    expect(read).toEqual({ status: 'authenticated', label: 'Fake Pro' })
    // One account is the one in use; of several with none marked, Latch does not pick.
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: 'OpenAI API key' }] })).toEqual({
      status: 'authenticated',
      label: 'OpenAI API key',
    })
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: 'A' }, { label: 'B' }] })).toEqual({ status: 'authenticated' })
    // An entry Latch cannot read is left out; a label that names an account or holds a key is not shown.
    expect(statusLogin({ state: 'authenticated', accounts: [{ active: true }, 7, { label: 'Team', active: true }] })?.label).toBe('Team')
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: `Plan · ${EMAIL}`, active: true }] })).toEqual({
      status: 'authenticated',
    })
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: `key sk-${'a'.repeat(40)}`, active: true }] })?.label).not.toContain(
      'a'.repeat(40),
    )
    expect(statusLogin({ state: 'unauthenticated', accounts: [{ label: 'Stale', active: true }] })).toEqual({ status: 'unauthenticated' })
    // A session can start without a login: shown as logged in, and saying why.
    expect(statusLogin({ state: 'not_required' })).toEqual({ status: 'authenticated', label: '无需登录' })
    for (const state of ['unknown', '_vendor_expiring', 'something_new']) expect(statusLogin({ state })).toEqual({ status: 'unknown' })
    expect(statusLogin({ accounts: [] })).toBeUndefined()
  })

  it('asks a process that announces the query once, holds its answer while it runs, and follows what it sends after', async () => {
    const fixture = await setup({ FAKE_ACP_STATUS_QUERY: '1' })
    const first = await fixture.turn('echo hi')
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated', label: 'Fake Pro' }))
    expect(asked(await fixture.log()).map(entry => entry.params)).toEqual([{}])
    expect(JSON.stringify(harnessLogin(fixture.record))).not.toContain(EMAIL)
    // The same process says its login is gone, then something Latch cannot read, which says nothing.
    await fixture.bridge.prompt(first.summary.id, 'auth-update unauthenticated', rid())
    await fixture.settled(first.summary.id)
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'unauthenticated' }))
    // Nothing is inferred for a process that has stated its login, so what it last said readably stands.
    await fixture.bridge.prompt(first.summary.id, 'auth-update _vendor_state', rid())
    await fixture.settled(first.summary.id)
    expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'unauthenticated' })
    await fixture.bridge.prompt(first.summary.id, 'auth-update authenticated', rid())
    await fixture.settled(first.summary.id)
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated' }))
    await fixture.bridge.prompt(first.summary.id, 'auth-update unknown', rid())
    await fixture.settled(first.summary.id)
    expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated' })
    await fixture.bridge.prompt(first.summary.id, 'auth-update not_required', rid())
    await fixture.settled(first.summary.id)
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated', label: '无需登录' }))
    const log = await fixture.log()
    // Still one query for the one process, and never a login on the person's behalf.
    expect(asked(log)).toHaveLength(1)
    expect(received(log, 'authenticate')).toEqual([])
    await fixture.bridge.close()
    expect(harnessLogin(fixture.record)?.reported).toBeUndefined()
    // Nothing kept on disk holds the account.
    for (const name of await readdir(fixture.dataDir, { recursive: true })) {
      const path = join(fixture.dataDir, String(name))
      if ((await stat(path)).isFile()) expect(await readFile(path, 'utf8')).not.toContain(EMAIL)
    }
  })

  it.each(['_vendor_state', 'error', 'silent'])(
    'keeps reading the login from what sessions do while an agent that announced the query has said nothing readable (%s)',
    async answer => {
      const fixture = await setup({ FAKE_ACP_STATUS_QUERY: answer })
      const first = await fixture.turn('echo hi')
      expect(asked(await fixture.log())).toHaveLength(1)
      // As before the query was read at all: a turn that answered on the definition's own login shows it logged in.
      expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated', observed: true })
      // Something unreadable again, before anything readable: still what the sessions showed.
      await fixture.bridge.prompt(first.summary.id, 'auth-update _vendor_state', rid())
      await fixture.settled(first.summary.id)
      expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated', observed: true })
      // Once it does say something readable, that is its login, and nothing is inferred beside it or after it.
      await fixture.bridge.prompt(first.summary.id, 'auth-update unauthenticated', rid())
      await fixture.settled(first.summary.id)
      expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'unauthenticated' })
      // A turn that answers after that infers nothing, and a later unreadable statement leaves what it said.
      await fixture.bridge.prompt(first.summary.id, 'auth-update _vendor_state', rid())
      await fixture.settled(first.summary.id)
      expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'unauthenticated' })
      await fixture.bridge.close()
      expect(harnessLogin(fixture.record)?.reported).toBeUndefined()
    },
  )

  it('keeps that login state where the start script lets Latch run the query by itself, and the answer is still unreadable', async () => {
    const fixture = await setup({ FAKE_ACP_STATUS_QUERY: '_vendor_state' })
    await fixture.turn('echo hi')
    setLoginPrograms(resolveCommand)
    expect(harnessLogin(fixture.record)).toMatchObject({ checkable: true, reported: { status: 'authenticated', observed: true } })
    // The check answers with it, and says that it is an earlier observation, not what the program just said.
    expect(await checkLogin(fixture.record)).toEqual({ status: 'authenticated', observed: true })
  })

  it('never asks an agent that did not announce the query', async () => {
    const fixture = await setup()
    await fixture.turn('echo hi')
    expect(asked(await fixture.log())).toEqual([])
  })

  it('gives a definition with no profile a login state in a launch test and in a check of its own, without a session', async () => {
    const loginFile = join(tmpdir(), `latch-conformance-login-${process.pid}-${++requests}`)
    cleanups.push(() => rm(loginFile, { force: true }))
    const fixture = await setup({ FAKE_ACP_STATUS_QUERY: '1', FAKE_ACP_LOGIN_FILE: loginFile })
    const probe = async () => {
      const preview = await agentProbePreview(fixture.record, { dataDir: fixture.dataDir, cwd: fixture.root })
      return probeAgent(fixture.record, { dataDir: fixture.dataDir, cwd: fixture.root, expectedLaunchHash: preview.launchHash })
    }
    expect(await probe()).toMatchObject({ status: 'ready', login: 'unauthenticated' })
    await writeFile(loginFile, 'yes')
    const ready = await probe()
    expect(ready).toMatchObject({ status: 'ready', login: 'authenticated' })
    expect(JSON.stringify(ready)).not.toContain(EMAIL)

    // The handshake taught Latch that this program answers the query; it is run for a check only once the start script
    // lets login checks reach the person's programs.
    expect(harnessLogin(fixture.record)?.checkable).toBeUndefined()
    expect(await checkLogin(fixture.record)).toEqual({ status: 'unknown' })
    setLoginPrograms(resolveCommand)
    expect(harnessLogin(fixture.record)?.checkable).toBe(true)
    expect(await checkLogin(fixture.record)).toEqual({ status: 'authenticated' })
    await rm(loginFile)
    expect(await checkLogin(fixture.record)).toEqual({ status: 'unauthenticated' })
    const log = await fixture.log()
    expect(received(log, 'session/new')).toEqual([])
    expect(received(log, 'authenticate')).toEqual([])
    expect(asked(log)).toHaveLength(4)
  })
})

describe('boolean session configuration options', () => {
  it('advertises boolean config options alongside named plans, exposes safe toggles, and withholds permission-like flags', async () => {
    const fixture = await setup({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_BOOLEANS: '1' })
    const first = await fixture.turn('echo boolean check')
    const log = await fixture.log()
    expect(capabilities(log)).toMatchObject({
      plan: {},
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
    })
    const ids = (first.config ?? []).map(option => option.id)
    expect(ids).toContain('fast')
    expect(ids).not.toContain('allow_all_tools')
    expect(ids).not.toContain('yoloMode')
    expect(ids).not.toContain('net_switch')

    const fast = first.config?.find(option => option.id === 'fast')
    expect(fast).toEqual({
      id: 'fast',
      name: 'Fast',
      kind: 'boolean',
      description: 'Prefer lower latency',
      currentValue: 'false',
      options: [
        { value: 'false', name: '关' },
        { value: 'true', name: '开' },
      ],
    })

    await fixture.bridge.setConfig!(first.summary.id, 'fast', 'true')
    const updated = await fixture.bridge.detail(first.summary.id)
    expect(updated.config?.find(option => option.id === 'fast')?.currentValue).toBe('true')
    const writes = received(await fixture.log(), 'session/set_config_option')
    expect(writes.at(-1)?.params).toMatchObject({ configId: 'fast', type: 'boolean', value: true })

    await expect(fixture.bridge.setConfig!(first.summary.id, 'fast', 'invalid')).rejects.toMatchObject({
      status: 400,
      code: 'config-value-invalid',
    })
    await expect(fixture.bridge.setConfig!(first.summary.id, 'allow_all_tools', 'true')).rejects.toMatchObject({
      status: 404,
      code: 'config-not-found',
    })
  })

  it('does not advertise boolean config options to profiles that take plan approval themselves', async () => {
    const fixture = await setup({ ...CURSOR, FAKE_ACP_BOOLEANS: '1' }, { presetId: 'cursor' })
    const first = await fixture.turn('echo cursor check')
    const log = await fixture.log()
    expect(capabilities(log).plan).toBeUndefined()
    expect((capabilities(log).session as Record<string, unknown>)?.configOptions).toBeUndefined()
    expect(first.config?.some(option => option.id === 'fast')).toBe(false)
  })
})

describe('ACP v2 dual-stack negotiation and turns', () => {
  it('negotiates protocolVersion 2 after -32022, translates v2 prompts, configId options, steering, permissions and probe', async () => {
    const fixture = await setup({
      FAKE_ACP_V2: '1',
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_BOOLEANS: '1',
      FAKE_ACP_CAPS: 'images,embedded,dirs,delete',
      FAKE_ACP_V2_PERMISSION: 'command',
    })
    const preview = await agentProbePreview(fixture.record, { dataDir: fixture.dataDir, cwd: fixture.root })
    const probed = await probeAgent(fixture.record, {
      dataDir: fixture.dataDir,
      cwd: fixture.root,
      expectedLaunchHash: preview.launchHash,
    })
    expect(probed).toMatchObject({
      status: 'ready',
      agent: { name: 'Fake ACP v2' },
      capabilities: { images: true, embeddedContext: true, resume: true, load: false, additionalDirectories: true },
    })

    const detail = await fixture.turn('echo hello from v2')
    expect(detail.summary.status).toBe('idle')
    expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual([
      'echo: echo hello from v2',
    ])
    expect(detail.config?.map(option => option.id)).toEqual(['model', 'effort', 'fast'])

    await fixture.bridge.setConfig!(detail.summary.id, 'model', 'large')
    await fixture.bridge.setConfig!(detail.summary.id, 'fast', 'true')
    const afterConfig = await fixture.bridge.detail(detail.summary.id)
    expect(afterConfig.config?.find(option => option.id === 'model')?.currentValue).toBe('large')
    expect(afterConfig.config?.find(option => option.id === 'fast')?.currentValue).toBe('true')

    // Mid-turn steering over ACP v2 uses concurrent `session/prompt` returning `{ messageId }`.
    await fixture.bridge.prompt(detail.summary.id, 'steerable', rid())
    await vi.waitFor(async () => {
      const live = await fixture.bridge.detail(detail.summary.id)
      expect(live.liveText).toContain('working')
    })
    const steered = await fixture.bridge.steer!(detail.summary.id, 'follow up in v2', rid())
    expect(steered).toBe('injected')
    const afterSteer = await fixture.settled(detail.summary.id)
    expect(afterSteer.messages.filter(message => message.role === 'assistant').at(-1)?.text).toContain('steered: follow up in v2')

    // Command permission subject in ACP v2 maps cleanly to an execute tool approval.
    await fixture.bridge.prompt(detail.summary.id, 'permission', rid())
    const approval = await vi.waitFor(() => {
      const pending = fixture.bridge.approvals().find(item => item.sessionId === detail.summary.id)
      expect(pending).toBeDefined()
      return pending!
    })
    await fixture.bridge.decide(approval.id, 'allow')
    const afterAsk = await fixture.settled(detail.summary.id)
    expect(afterAsk.summary.status).toBe('idle')
    expect(afterAsk.messages.filter(message => message.role === 'assistant').at(-1)?.text).toBe('allowed')

    const log = await fixture.log()
    const inits = received(log, 'initialize')
    // Two `initialize` calls per process: v1 rejected with -32022, then v2 accepted with `protocolVersion: 2`.
    expect(inits[0]?.params).toMatchObject({ protocolVersion: 1 })
    expect(inits[1]?.params).toMatchObject({ protocolVersion: 2, info: { name: 'latch' } })
    const setWrites = received(log, 'session/set_config_option')
    expect(setWrites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ params: expect.objectContaining({ configId: 'model', type: 'id', value: 'large' }) }),
        expect.objectContaining({ params: expect.objectContaining({ configId: 'fast', type: 'boolean', value: true }) }),
      ]),
    )
  })
})
