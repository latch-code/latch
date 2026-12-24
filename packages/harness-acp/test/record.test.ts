import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import net from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PRESETS } from '@latch-code/protocol'
import { redactSecrets } from '@latch-code/core/node-kit'
import {
  entriesFromLog,
  FAKE_ACP_AGENT,
  namesThisComputer,
  recordHarness,
  recordStderrName,
  sandboxProfile,
  sanitizeEntries,
  sanitizeHandshake,
  sanitizeText,
  type RecordInput,
  type Transcript,
} from '@latch-code/testkit'
import { agentProbePreview, createAcpAgentPlugin, forgetCommandLookups, probeAgent, setCommandSearch } from '../src/index.ts'
import { initializeResult } from '../src/protocol.ts'
import { readInitializeAnswer } from './helpers/handshake-answer.ts'
import { handshakeTable, recordInstalledHandshakes, recordPreset, recordTarget } from './helpers/record.ts'
import { activate, openBridge, probeDefinition, replayHandshake, replayTranscript } from './helpers/replay.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setCommandSearch(undefined)
  forgetCommandLookups()
})

const sandboxed = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')

/** Records from the fake ACP agent, never a real one, with a stand-in for the person's home whose logins it must not read. */
async function record(scenario: string, extra: Partial<RecordInput> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-record-test-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const realHome = join(root, 'person')
  await mkdir(join(realHome, 'Library/Keychains'), { recursive: true })
  await writeFile(join(realHome, 'Library/Keychains/login.keychain-db'), 'not a keychain')
  const agentLog = join(root, 'agent.log')
  const outDir = join(root, 'out')
  const recorded = await recordHarness({
    harness: 'dsh',
    scenario,
    command: process.execPath,
    args: [FAKE_ACP_AGENT],
    env: {
      FAKE_ACP_LOG: agentLog,
      FAKE_ACP_STATE: join(root, 'agent-state.json'),
      FAKE_ACP_DUMP_ENV: '1',
      FAKE_ACP_CAPS: 'resume',
      FAKE_ACP_PROCESS_MODE: '1',
      FAKE_MODEL: '{{MODEL_ORIGIN}}/v1',
    },
    keep: ['DSH_PERMISSION_MODE'],
    outDir,
    realHome,
    redact: redactSecrets,
    open: async ({ definition, dataDir, workspace, tmpRoot }) => {
      const plugin = createAcpAgentPlugin({ id: 'dsh', name: 'DeepSeek Harness', presetId: 'dsh', enabled: true, ...definition })
      return openBridge(await activate(plugin, cleanups), { dataDir, workspace, tmpRoot }, cleanups)
    },
    ...extra,
  })
  const agentLines = (await readFile(agentLog, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { event: string; env?: Record<string, string>; [key: string]: unknown })
  return { ...recorded, root, outDir, agentLines }
}

describe.runIf(sandboxed)('recording a harness', () => {
  it('records the fake agent in the sandbox with a home of its own, and the result replays', async () => {
    process.env.OPENAI_API_KEY = 'sk-from-the-person-environment-1234567890'
    cleanups.push(() => {
      delete process.env.OPENAI_API_KEY
    })
    const { path, transcript, root, agentLines } = await record('resume')
    const env = agentLines.find(line => line.event === 'env')!.env!
    // Its own home and directories, none of the person's keys, and the fake model's address it was given.
    expect(env.HOME).toMatch(/latch-record-[^/]+\/home$/u)
    expect(env.HOME.startsWith(homedir())).toBe(false)
    expect(env.XDG_CONFIG_HOME).toBe(join(env.HOME, '.config'))
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost')
    expect(env.FAKE_MODEL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/u)
    expect(env.DSH_PERMISSION_MODE).toBe('read-only')
    // The agent ran twice: once before the reopen and once after.
    expect(agentLines.filter(line => line.event === 'start')).toHaveLength(2)

    expect(transcript.header).toMatchObject({ harness: 'dsh', scenario: 'resume', source: 'recorded', agent: { version: '1.2.3' } })
    const text = await readFile(path, 'utf8')
    expect(text).toContain('<workspace>')
    expect(text).not.toContain(root)
    expect(text).not.toContain(tmpdir())
    expect(
      text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)?.every(id => id.startsWith('00000000-0000-4000-8000-')),
    ).toBe(true)
    expect(transcript.entries.filter(entry => entry.type === 'runtime_exit')).toHaveLength(1)

    // What was recorded plays back through the same driver as a fixture would.
    const replayed = await replayTranscript(path, cleanups)
    expect(replayed.status?.failure).toBeUndefined()
    expect(replayed.status?.cursor).toBe(replayed.status?.total)
    expect(replayed.detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual([
      'echo: Say hello',
      'echo: And again',
    ])
  })

  it("keeps the agent off the network and away from the person's keychain files, and refuses without that", async () => {
    const probe = join(tmpdir(), `latch-record-probe-${process.pid}.mjs`)
    cleanups.push(() => rm(probe, { force: true }))
    const home = await realpath(await mkdtemp(join(tmpdir(), 'latch-record-home-')))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    await mkdir(join(home, 'Library/Keychains'), { recursive: true })
    await writeFile(join(home, 'Library/Keychains/login.keychain-db'), 'x')
    await writeFile(
      probe,
      `import net from 'node:net'; import { readFileSync } from 'node:fs'
const server = net.createServer(socket => socket.end()).listen(0, '127.0.0.1', async () => {
  const reach = (host, port) => new Promise(done => { const s = net.connect(port, host); s.setTimeout(3000, () => { s.destroy(); done('timeout') }); s.on('connect', () => { s.destroy(); done('connected') }); s.on('error', e => done(e.code)) })
  let read; try { readFileSync(process.argv[2]); read = 'read' } catch (e) { read = e.code }
  const model = Number(process.argv[3])
  console.log(JSON.stringify({ model: await reach('127.0.0.1', model), modelByName: await reach('localhost', model), otherPort: await reach('127.0.0.1', server.address().port), away: await reach('192.0.2.1', 9), read }))
  server.close()
})`,
    )
    // Only the fake model's port: any other port on this computer may be a proxy that leads off it.
    const model = net.createServer(socket => socket.end())
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => model.close(() => resolve())))
    const port = (model.address() as net.AddressInfo).port
    const { spawnSync } = await import('node:child_process')
    const run = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', sandboxProfile(home, port), process.execPath, probe, join(home, 'Library/Keychains/login.keychain-db'), String(port)],
      {
        encoding: 'utf8',
      },
    )
    expect(JSON.parse(run.stdout)).toEqual({
      model: 'connected',
      modelByName: 'connected',
      otherPort: 'EPERM',
      away: 'EPERM',
      read: 'EPERM',
    })
    // A scenario with no model turn: no port is let through, the one a model service would have included.
    const closed = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', sandboxProfile(home), process.execPath, probe, join(home, 'Library/Keychains/login.keychain-db'), String(port)],
      { encoding: 'utf8' },
    )
    expect(JSON.parse(closed.stdout)).toEqual({ model: 'EPERM', modelByName: 'EPERM', otherPort: 'EPERM', away: 'EPERM', read: 'EPERM' })

    // A "sandbox" that lets the connection through: the agent is never started.
    const bin = await realpath(await mkdtemp(join(tmpdir(), 'latch-record-bin-')))
    cleanups.push(() => rm(bin, { recursive: true, force: true }))
    await writeFile(join(bin, 'sandbox-exec'), '#!/bin/sh\nshift 2\nexec "$@"\n')
    await chmod(join(bin, 'sandbox-exec'), 0o755)
    await expect(record('simple', { testOnlySandbox: join(bin, 'sandbox-exec') })).rejects.toThrow(
      /the agent was not started: the sandbox did not block/u,
    )
    await expect(record('simple', { testOnlySandbox: join(bin, 'missing') })).rejects.toThrow(/needs the macOS sandbox/u)
    // One that blocks hosts elsewhere but every port on this computer, where a local proxy may listen: refused too.
    await writeFile(
      join(bin, 'loopback-sandbox'),
      `#!/bin/sh\nshift 2\nexec /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))' "$@"\n`,
    )
    await chmod(join(bin, 'loopback-sandbox'), 0o755)
    await expect(record('simple', { testOnlySandbox: join(bin, 'loopback-sandbox') })).rejects.toThrow(
      /the agent was not started: the sandbox did not block a connection to another port on this computer/u,
    )
  })

  it('allows executing a binary installed under .grok/downloads or .local/share/.../versions while keeping sibling login files unreadable and unwritable', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'latch-record-exec-home-')))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const grokBinDir = join(home, '.grok', 'downloads')
    const grokSecret = join(home, '.grok', 'config.toml')
    const shareVerDir = join(home, '.local', 'share', 'cursor-agent', 'versions', '2026.12.02')
    const shareSecret = join(home, '.local', 'share', 'opencode', 'auth.json')
    await mkdir(grokBinDir, { recursive: true })
    await mkdir(shareVerDir, { recursive: true })
    await mkdir(join(home, '.local', 'share', 'opencode'), { recursive: true })
    const grokScript = join(grokBinDir, 'grok-1.0.100')
    const cursorScript = join(shareVerDir, 'entry.mjs')
    await writeFile(grokSecret, 'api_key = "secret"')
    await writeFile(shareSecret, '{"token":"secret"}')
    await writeFile(grokScript, 'binary-bytes')
    await writeFile(
      cursorScript,
      `import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
const check = fn => { try { fn(); return 'allowed' } catch (e) { return e.code } }
console.log(JSON.stringify({
  readGrokBin: check(() => readFileSync(${JSON.stringify(grokScript)}, 'utf8')),
  readGrokSecret: check(() => readFileSync(${JSON.stringify(grokSecret)}, 'utf8')),
  listGrokDir: check(() => readdirSync(${JSON.stringify(join(home, '.grok'))})),
  writeGrokBin: check(() => writeFileSync(${JSON.stringify(grokScript)}, 'tamper')),
  readShareSecret: check(() => readFileSync(${JSON.stringify(shareSecret)}, 'utf8')),
}))`,
    )
    const { spawnSync } = await import('node:child_process')
    const realNode = await realpath(process.execPath)
    const profile = sandboxProfile(home, undefined, [process.execPath, realNode, grokScript, cursorScript])
    const run = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, cursorScript], { encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      readGrokBin: 'allowed',
      readGrokSecret: 'EPERM',
      listGrokDir: 'EPERM',
      writeGrokBin: 'EPERM',
      readShareSecret: 'EPERM',
    })
  })
})

/**
 * A recording as far as this system can run one. With the macOS sandbox: all of it. Without: everything but the system's
 * sandbox, through a stand-in that answers the tee's two connection checks as a sandbox that blocks them does and starts
 * anything else as given; only the fake agent is ever started through it.
 */
async function recorder() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-record-test-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const realHome = join(root, 'person')
  await mkdir(realHome)
  const sandboxExec = join(root, 'sandbox-exec')
  // It also keeps the profile it was last given, for a test to read.
  const profile = join(root, 'profile.sb')
  await writeFile(
    sandboxExec,
    `#!/bin/sh\nprintf '%s' "$2" > "${profile}"\nshift 2\nif [ "$2" = "-e" ]; then echo EPERM; exit 0; fi\nexec "$@"\n`,
  )
  await chmod(sandboxExec, 0o755)
  const record = (input: RecordInput) =>
    recordHarness({ ...input, realHome, computer: COMPUTER, ...(sandboxed ? {} : { testOnlySandbox: sandboxExec }) })
  return { root, realHome, outDir: join(root, 'out'), record, profile }
}

/** The person and host a recording in these tests runs as, whatever this system's are. */
const COMPUTER = { user: 'alice', host: 'Alices-MBP.local' }

/** The addresses a sandbox profile lets a process connect to. */
const connections = (profile: string) => profile.split('\n').filter(line => line.startsWith('(allow network-outbound'))

/** The handshake of a preset recorded from the fake agent, which `env` shapes. */
async function recordHandshake(presetId: string, env: Record<string, string> | ((place: { realHome: string }) => Record<string, string>)) {
  const { root, realHome, outDir, record, profile } = await recorder()
  const agentLog = join(root, 'agent.log')
  const preset = AGENT_PRESETS.find(item => item.id === presetId)!
  const target = recordTarget(preset)
  if ('skip' in target) throw new Error(target.skip)
  const recorded = await recordPreset({
    preset,
    scenario: 'handshake',
    command: process.execPath,
    target: { args: [FAKE_ACP_AGENT], keep: target.keep },
    outDir,
    env: { FAKE_ACP_LOG: agentLog, ...(typeof env === 'function' ? env({ realHome }) : env) },
    cleanups,
    record,
  })
  const received = (await readFile(agentLog, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { event: string; method?: string })
    .filter(line => line.event === 'recv')
    .map(line => line.method)
  return { ...recorded, root, outDir, received, profile, text: await readFile(recorded.path, 'utf8') }
}

const labels = (transcript: Transcript) => transcript.entries.map(entry => (entry.type === 'runtime_exit' ? entry.type : entry.label))

describe('recording a handshake', () => {
  it.runIf(!sandboxed)('refuses to record on a system without the sandbox', async () => {
    const { outDir } = await recorder()
    const refused = recordHarness({
      harness: 'dsh',
      scenario: 'handshake',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      outDir,
      redact: redactSecrets,
      open: () => Promise.reject(new Error('no driver is opened')),
    })
    await expect(refused).rejects.toThrow(/needs the macOS sandbox/u)
    expect(existsSync(outDir)).toBe(false)
  })

  it('lets the agent of a scenario with a model reach that port alone, and of one without a model no address', () => {
    expect(connections(sandboxProfile('/Users/someone', 4321))).toEqual([
      '(allow network-outbound (remote ip "localhost:4321"))',
      '(allow network-outbound (remote unix-socket))',
    ])
    expect(connections(sandboxProfile('/Users/someone'))).toEqual(['(allow network-outbound (remote unix-socket))'])
    // Allowances follow the denial of every connection, in both.
    for (const profile of [sandboxProfile('/Users/someone', 4321), sandboxProfile('/Users/someone')])
      expect(profile.indexOf('(deny network-outbound)')).toBeLessThan(profile.indexOf('(allow network-outbound'))
  })

  it('does not start the agent behind a sandbox that lets a connection through', async () => {
    const { root, outDir } = await recorder()
    const open = join(root, 'open-sandbox')
    await writeFile(open, '#!/bin/sh\nshift 2\nexec "$@"\n')
    await chmod(open, 0o755)
    const agentLog = join(root, 'agent.log')
    const preset = AGENT_PRESETS.find(item => item.id === 'dsh')!
    const refused = recordPreset({
      preset,
      scenario: 'handshake',
      command: process.execPath,
      target: { args: [FAKE_ACP_AGENT], keep: [] },
      outDir,
      env: { FAKE_ACP_LOG: agentLog },
      cleanups,
      record: input => recordHarness({ ...input, testOnlySandbox: open, realHome: join(root, 'person') }),
    })
    await expect(refused).rejects.toThrow(/the agent was not started: the sandbox did not block/u)
    expect(existsSync(agentLog)).toBe(false)
    expect(await readdir(outDir)).toEqual([])
  })

  it('records what the agent answers to the launch test and nothing else, and the result replays as a launch test', async () => {
    const recorded = await recordHandshake('dsh', {
      FAKE_ACP_CAPS: 'images,embedded,resume,load,list,dirs,steer',
      FAKE_ACP_VERSION: '4.5.6',
      FAKE_ACP_AUTH: '1',
      FAKE_ACP_TERMINAL_LOGIN: '1',
      FAKE_ACP_LOGOUT: '1',
      FAKE_ACP_PROVIDERS: '1',
      // Pushes its login after the answer, with an account's email and organization.
      FAKE_ACP_AUTH_STATUS: '1',
    })
    // No session, no login, no prompt.
    expect(recorded.received).toEqual(['initialize'])
    // The agent's sandbox let it connect nowhere but local sockets: no model service was there to reach.
    if (!sandboxed) expect(connections(await readFile(recorded.profile, 'utf8'))).toEqual(['(allow network-outbound (remote unix-socket))'])
    expect(recorded.transcript.header).toMatchObject({
      harness: 'dsh',
      protocol: 'acp',
      scenario: 'handshake',
      source: 'recorded',
      agent: { name: 'Fake ACP', version: '4.5.6' },
      steps: [{ step: 'probe' }],
    })
    expect(labels(recorded.transcript)).toEqual(['request:initialize', 'response:initialize', 'notification:_auth/status_update'])
    // Latch's own version is not pinned: the recording still replays after a release.
    expect(recorded.transcript.entries[0]).toMatchObject({ frame: { params: { protocolVersion: 1, clientInfo: { version: '<any>' } } } })
    expect(recorded.probe).toMatchObject({ status: 'ready', login: 'authenticated' })
    // No model service was started for it, and nothing of the account or this run's directories is kept.
    expect((await readdir(recorded.outDir)).sort()).toEqual(['dsh-handshake.ndjson', recordStderrName('dsh', 'handshake')])
    expect(recorded.text).not.toContain(recorded.root)
    expect(recorded.text).not.toContain('person@example.com')
    expect(recorded.text).not.toContain('Example Org')
    expect(recorded.text).not.toContain('ChatGPT Plus')

    const replayed = await replayHandshake(recorded.path, cleanups)
    expect(replayed.status?.failure).toBeUndefined()
    expect(replayed.status).toMatchObject({ cursor: replayed.status?.total, starts: [{ argv: [], at: 0 }] })
    expect(replayed.marks).toEqual([])
    // What the launch test reports is what the recorded answer says, and the driver's schema read all of it.
    expect(replayed.lost).toEqual([])
    expect(replayed.result).toMatchObject(replayed.expected)
    expect(replayed.result).toMatchObject({
      status: 'ready',
      agent: { name: 'Fake ACP', version: '4.5.6' },
      capabilities: { images: true, embeddedContext: true, resume: true, load: true, additionalDirectories: true },
      // What a login method is called is the agent's own text: its place is kept, and the ID Latch tells it by.
      authMethods: [{ name: '<name>', description: '<description>' }, { name: '<name>' }],
      login: 'authenticated',
    })
    expect(replayed.result.diagnostic).toBeUndefined()
    const answer = recorded.transcript.entries[1] as { frame: { result: { authMethods: Array<{ id: string; type?: string }> } } }
    expect(answer.frame.result.authMethods.map(method => method.id)).toEqual(['fake-login', expect.any(String)])
    expect(answer.frame.result.authMethods[1]!.type).toBe('terminal')
    expect(recorded.text).not.toContain('Fake login')
    expect(recorded.text).not.toContain('fake login')
  })

  it('records what the launch test asks about the login after the handshake, and a version said beside agentInfo', async () => {
    // Grok Build's shape: its version in `_meta`, and a billing request that a logged-out agent refuses.
    const recorded = await recordHandshake('grok', {
      FAKE_ACP_GROK_INIT: '1',
      FAKE_ACP_VERSION: '1.0.89',
      FAKE_ACP_LOGIN_FILE: '/nonexistent/latch-record-test-login',
    })
    expect(recorded.received).toEqual(['initialize', '_x.ai/billing'])
    expect(recorded.transcript.header.agent).toEqual({ name: 'Fake ACP', version: '1.0.89' })
    expect(labels(recorded.transcript)).toEqual([
      'request:initialize',
      'response:initialize',
      'request:_x.ai/billing',
      'response:_x.ai/billing',
    ])
    const replayed = await replayHandshake(recorded.path, cleanups)
    expect(replayed.status?.failure).toBeUndefined()
    expect(replayed.status).toMatchObject({ cursor: replayed.status?.total })
    expect(replayed.lost).toEqual([])
    expect(replayed.result).toMatchObject(replayed.expected)
    expect(replayed.result).toMatchObject({ agent: { version: '1.0.89' }, login: 'unauthenticated' })
  })

  it('writes nothing when the agent does not complete the handshake', async () => {
    const { outDir, record } = await recorder()
    const preset = AGENT_PRESETS.find(item => item.id === 'dsh')!
    const refused = recordPreset({
      preset,
      scenario: 'handshake',
      command: process.execPath,
      target: { args: [FAKE_ACP_AGENT], keep: [] },
      outDir,
      env: { FAKE_ACP_INIT_AUTH: '1' },
      cleanups,
      record,
    })
    await expect(refused).rejects.toThrow(/did not complete the handshake \(authentication-required\)/u)
    expect(await readdir(outDir)).toEqual([recordStderrName('dsh', 'handshake')])
  })

  it('writes nothing when the agent leaves a question of the launch test unanswered', async () => {
    const { root, outDir, record } = await recorder()
    const agentLog = join(root, 'agent.log')
    // Grok Build's shape, with a billing request that never answers; the launch test gives up within its own limit.
    const refused = record({
      harness: 'grok',
      scenario: 'handshake',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_GROK_INIT: '1', FAKE_ACP_BILLING: 'hang' },
      outDir,
      redact: redactSecrets,
      open: () => Promise.reject(new Error('no driver is opened')),
      readInitialize: readInitializeAnswer,
      probe: async ({ definition, dataDir, workspace }) => {
        const agent = { id: 'grok', name: 'Grok', presetId: 'grok', enabled: true, ...definition }
        const options = { dataDir, cwd: workspace }
        const { launchHash } = await agentProbePreview(agent, options)
        return probeAgent(agent, { ...options, expectedLaunchHash: launchHash, timeoutMs: 1_500 })
      },
    })
    await expect(refused).rejects.toThrow(/never answered _x\.ai\/billing/u)
    expect(await readFile(agentLog, 'utf8')).toContain('_x.ai/billing')
    expect(await readdir(outDir)).toEqual([recordStderrName('grok', 'handshake')])
  })

  it('starts the program whose protocol the driver speaks to the tee: the ACP adapter where a preset has one', () => {
    for (const preset of AGENT_PRESETS) {
      const target = recordTarget(preset)
      // pi answers only its own RPC, which has no handshake.
      if (preset.id === 'pi') expect(target).toHaveProperty('skip')
      else expect(target).toMatchObject({ command: (preset.fallback ?? preset).command, args: (preset.fallback ?? preset).args })
    }
  })

  it('records every installed preset, skips the others, and says what became of each', async () => {
    const { root, outDir, record } = await recorder()
    const bin = join(root, 'bin')
    await mkdir(bin)
    const install = async (name: string, env: string) => {
      await writeFile(join(bin, name), `#!/bin/sh\n${env} exec "${process.execPath}" "${FAKE_ACP_AGENT}" "$@"\n`)
      await chmod(join(bin, name), 0o755)
    }
    await install('qwen', 'FAKE_ACP_VERSION=0.27.4 FAKE_ACP_CAPS=images,load')
    // Codex is recorded through its adapter, which is the program that answers ACP.
    await install('codex-acp', 'FAKE_ACP_VERSION=2.5.0')
    await install('codex', 'FAKE_ACP_VERSION=0.0.0')
    // Installed, and silent when asked what it is.
    await install('goose', 'FAKE_ACP_INIT_ERROR=1')
    const said: string[] = []
    const rows = await recordInstalledHandshakes({
      presets: AGENT_PRESETS,
      outDir,
      find: command => (existsSync(join(bin, command)) ? join(bin, command) : undefined),
      say: line => said.push(line),
      record,
    })
    expect(rows.map(row => row.preset)).toEqual(AGENT_PRESETS.map(preset => preset.id))
    expect(said).toHaveLength(rows.length)
    const by = (id: string) => rows.find(row => row.preset === id)!
    expect(by('qwen')).toEqual({
      preset: 'qwen',
      command: 'qwen --acp',
      version: '0.27.4',
      result: expect.any(String),
      path: join(outDir, 'qwen', 'handshake.ndjson'),
    })
    expect(by('codex')).toMatchObject({ command: 'codex-acp', version: '2.5.0', path: join(outDir, 'codex', 'handshake.ndjson') })
    expect(by('goose')).toMatchObject({ failed: true })
    expect(by('goose').path).toBeUndefined()
    // Not installed, or no ACP to record: neither recorded nor a failure.
    for (const row of rows.filter(item => !['qwen', 'codex', 'goose'].includes(item.preset)))
      expect(row, row.preset).toEqual({ preset: row.preset, command: expect.any(String), result: expect.any(String) })
    // One transcript per recorded preset, laid out as the fixtures are, each of which replays.
    expect((await readdir(outDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)).toEqual([
      'codex',
      'qwen',
    ])
    for (const id of ['qwen', 'codex']) {
      const replayed = await replayHandshake(by(id).path!, cleanups)
      expect(replayed.status?.failure).toBeUndefined()
      expect(replayed.lost).toEqual([])
      expect(replayed.result).toMatchObject(replayed.expected)
    }
    const table = handshakeTable(rows).split('\n')
    expect(table).toHaveLength(rows.length + 1)
    for (const row of rows) expect(table.some(line => line.startsWith(`${row.preset} `) && line.includes(row.version ?? '-'))).toBe(true)
  })

  it('keeps of the answer only what Latch reads, and what an agent says of this computer and its person out of it', async () => {
    const { user, host } = COMPUTER
    const recorded = await recordHandshake('dsh', ({ realHome }) => ({
      FAKE_ACP_INIT_META: JSON.stringify({
        // The one text here the schema reads and a replay may compare.
        agentVersion: `9.9 built in ${join(realHome, 'src')} on ${host}`,
        configFile: join(realHome, '.agent', 'config.json'),
        note: `installed for ${user} on ${host}`,
        account: { email: 'someone@corp.example', organization: 'Corp Ltd' },
        displayName: 'Some One',
        apiKey: 'opaque-key-0001',
        modelState: { currentModelId: 'corp-private-model', availableModels: [{ modelId: 'corp-private-model', name: 'Corp Private' }] },
      }),
    }))
    const answer = recorded.transcript.entries[1] as { frame: { result: { _meta: unknown } } }
    // A field the schema reads without looking inside keeps its type alone; one it does not read is not kept.
    expect(answer.frame.result._meta).toEqual({
      agentVersion: '9.9 built in /home/person/src on host.invalid',
      modelState: {},
    })
    for (const leak of [
      recorded.root,
      'corp.example',
      'Corp Ltd',
      'Corp Private',
      'corp-private',
      'Some One',
      'opaque-key',
      'installed for',
    ])
      expect(recorded.text, leak).not.toContain(leak)
    const replayed = await replayHandshake(recorded.path, cleanups)
    expect(replayed.status?.failure).toBeUndefined()
    expect(replayed.lost).toEqual([])
    expect(replayed.result).toMatchObject(replayed.expected)
  })

  it('leaves the agent’s error output rewritten, under a name that says it is to be read here and not committed', async () => {
    const { outDir, record, realHome } = await recorder()
    const key = `sk-proj-${'A1b2C3d4'.repeat(4)}`
    const preset = AGENT_PRESETS.find(item => item.id === 'dsh')!
    const refused = recordPreset({
      preset,
      scenario: 'handshake',
      command: process.execPath,
      target: { args: [FAKE_ACP_AGENT], keep: [] },
      outDir,
      env: {
        FAKE_ACP_INIT_ERROR: '1',
        FAKE_ACP_INIT_DIAGNOSTIC: `config ${join(realHome, '.agent')} of someone@corp.example at https://api.corp.example/v1?key=abc123`,
        FAKE_SECRET: key,
      },
      cleanups,
      record,
    })
    await expect(refused).rejects.toThrow(/did not complete the handshake/u)
    const name = recordStderrName('dsh', 'handshake')
    expect(await readdir(outDir)).toEqual([name])
    // Not a name a fixture has, and not one a glob for transcripts or their old error output matches.
    expect(name).not.toMatch(/\.ndjson$|\.stderr\.txt$/u)
    expect(name).toContain('local-only')
    const text = await readFile(join(outDir, name), 'utf8')
    expect(text.split('\n')[0]).toMatch(/^# .*不要提交/u)
    expect(text).toContain(
      'startup diagnostics config /home/person/.agent of person@example.invalid at https://api.corp.example/v1?<query>',
    )
    for (const leak of [realHome, 'someone@', 'abc123', key]) expect(text, leak).not.toContain(leak)
  })

  it('writes nothing when the transcript would still name this computer, in whatever case', async () => {
    const { root, outDir, record } = await recorder()
    // The one place the rewriting does not reach: what the caller itself named the harness.
    const harness = 'ALICES-mbp'
    const refused = record({
      harness,
      scenario: 'handshake',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_LOG: join(root, 'agent.log') },
      outDir,
      redact: redactSecrets,
      open: () => Promise.reject(new Error('no driver is opened')),
      readInitialize: readInitializeAnswer,
      probe: ({ definition, dataDir, workspace }) =>
        probeDefinition({ id: 'dsh', name: 'DeepSeek Harness', presetId: 'dsh', enabled: true, ...definition }, { dataDir, workspace }),
    })
    await expect(refused).rejects.toThrow(/still holds a local path, the user name or the host name; nothing was written/u)
    expect((await readdir(outDir)).filter(name => name.endsWith('.ndjson'))).toEqual([])
  })

  it('starts nothing behind a stand-in for the sandbox outside a test run, and records no handshake without the reading of its answer', async () => {
    const { root, outDir, record } = await recorder()
    const agentLog = join(root, 'agent.log')
    const input: RecordInput = {
      harness: 'dsh',
      scenario: 'handshake',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_LOG: agentLog },
      outDir,
      redact: redactSecrets,
      open: () => Promise.reject(new Error('no driver is opened')),
      probe: () => Promise.reject(new Error('no launch test is run')),
    }
    vi.stubEnv('VITEST', '')
    try {
      await expect(recordHarness({ ...input, testOnlySandbox: join(root, 'sandbox-exec') })).rejects.toThrow(/outside a test run/u)
    } finally {
      vi.unstubAllEnvs()
    }
    await expect(record(input)).rejects.toThrow(/readInitialize/u)
    expect(existsSync(agentLog)).toBe(false)
    expect(existsSync(outDir)).toBe(false)
  })
})

describe('what a recording keeps of what an agent says', () => {
  it("takes this computer's paths and names, accounts and credentials out of what an agent says about itself", () => {
    const user = 'alice'
    const key = `sk-proj-${'A1b2C3d4'.repeat(4)}`
    const answer = {
      protocolVersion: 1,
      agentInfo: { name: 'Some Agent', version: '9.9.9' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: false },
        sessionCapabilities: { resume: {} },
        _meta: {
          configDir: '/Users/alice/.agent',
          cacheDir: '/private/var/folders/zz/abc123/T/agent-cache',
          workspace: '/private/var/folders/zz/abc123/T/latch-record-1/workspace/src',
          installId: '6f1d2c3b-4a5e-4f60-8123-456789abcdef',
          device: 'Alices-Laptop.local',
          greeting: 'Welcome back, Alice! No malice intended.',
          frames: '/private/var/folders/zz/abc123/T/latch-record-1/frames.ndjson',
          runsAs: 'started by root',
          user: 'Alice Example',
          account: { email: 'alice@corp.example', organization: 'Corp Ltd', plan: 'team', active: true },
          session: { accessToken: 'opaque-access-0001', refresh_token: 'opaque-refresh-0002', expiresAt: '2026-12-24T10:00:00.000Z' },
        },
      },
      authMethods: [
        { id: 'oauth', name: 'Sign in', description: `Signed in as alice@corp.example with ${key}` },
        // A variable a login asks the client to set, with no value yet.
        { id: 'key', name: 'Use a key', type: 'terminal', args: ['login'], env: { AGENT_API_KEY: '' } },
      ],
    }
    const pushed = { authStatus: { kind: 'account', label: "Alice's team", account: { name: 'Alice Example', id: 'acct_42' } } }
    const lines = [
      { at: 1, start: { program: '/opt/agent', args: [] } },
      {
        at: 2,
        dir: 'out' as const,
        line: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1 } }),
      },
      { at: 3, dir: 'in' as const, line: JSON.stringify({ jsonrpc: '2.0', id: 0, result: answer }) },
      { at: 4, dir: 'in' as const, line: JSON.stringify({ jsonrpc: '2.0', method: '_auth/status_update', params: pushed }) },
      { at: 5, exit: { code: null, signal: 'SIGKILL' } },
    ]
    const entries = sanitizeEntries(entriesFromLog(lines), {
      workspace: '/private/var/folders/zz/abc123/T/latch-record-1/workspace',
      home: '/private/var/folders/zz/abc123/T/latch-record-1/home',
      others: {
        '/Users/alice': '/home/person',
        '/private/var/folders/zz/abc123/T': '/tmp',
        '/private/var/folders/zz/abc123/T/latch-record-1': '<root>',
      },
      // A name that is also a placeholder's is replaced in text and left in the placeholder.
      names: { [user]: 'person', root: 'person', 'Alices-Laptop.local': 'host.invalid', 'Alices-Laptop': 'host' },
      redact: redactSecrets,
    })
    const text = JSON.stringify(entries)
    for (const leak of ['Alice', '/alice', 'alice@', 'corp.example', 'Corp Ltd', 'Laptop', 'abc123', 'opaque-', 'acct_42', key, '6f1d2c3b'])
      expect(text, leak).not.toContain(leak)
    // The handshake itself is untouched: what Latch reads of it says what the agent said.
    const [, response, push] = entries
    expect(response).toMatchObject({
      type: 'emit_inbound',
      frame: {
        kind: 'response',
        method: 'initialize',
        result: {
          protocolVersion: 1,
          agentInfo: answer.agentInfo,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: answer.agentCapabilities.promptCapabilities,
            sessionCapabilities: { resume: {} },
            _meta: {
              configDir: '/home/person/.agent',
              cacheDir: '/tmp/agent-cache',
              workspace: '<workspace>/src',
              installId: '00000000-0000-4000-8000-000000000001',
              device: 'host.invalid',
              greeting: 'Welcome back, person! No malice intended.',
              frames: '<root>/frames.ndjson',
              runsAs: 'started by person',
              user: '<account>',
              account: { email: '<account>', organization: '<account>', plan: '<account>', active: true },
              session: { accessToken: '[redacted]', refresh_token: '[redacted]', expiresAt: '2026-01-01T00:00:00.000Z' },
            },
          },
          authMethods: [
            { id: 'oauth', name: 'Sign in', description: 'Signed in as person@example.invalid with [redacted]' },
            answer.authMethods[1],
          ],
        },
      },
    })
    // Of a login report only its kind stays.
    expect(push).toMatchObject({
      frame: { params: { authStatus: { kind: 'account', label: '<account>', account: { name: '<account>', id: '<account>' } } } },
    })
  })

  const place = { workspace: '/tmp/run/workspace', home: '/tmp/run/home', redact: redactSecrets }
  const frame = (result: unknown) => [{ type: 'emit_inbound' as const, frame: { kind: 'response' as const, method: 'x/describe', result } }]
  const cleaned = (result: unknown, names: Record<string, string> = {}) =>
    (sanitizeEntries(frame(result), { ...place, names })[0] as { frame: { result: unknown } }).frame.result

  it('replaces the longest name first, so a host named after its user is the host', () => {
    const names = { alice: 'person', 'alice-mbp': 'host', 'alice-mbp.local': 'host.invalid' }
    expect(sanitizeText('alice on alice-mbp (alice-mbp.local), ALICE-MBP', { ...place, names })).toBe('person on host (host.invalid), host')
  })

  it('replaces a name too short to tell from other text only as a home directory’s own segment', () => {
    const names = { al: 'person' }
    expect(sanitizeText('/Users/al/src and /home/al, C:\\Users\\al\\x; also algebra, al and /Users/alba/al', { ...place, names })).toBe(
      '/Users/person/src and /home/person, C:\\Users\\person\\x; also algebra, al and /Users/alba/al',
    )
  })

  it('finds this computer’s paths and names in any case, a short name only as such a segment', () => {
    const local = (text: string) => namesThisComputer(text, { paths: ['/Users/Alice', '/tmp/run'], names: ['alice', 'Alices-MBP', 'al'] })
    for (const text of ['in /users/alice/x', 'under /TMP/RUN', '"harness":"ALICE"', 'on alices-mbp', 'at /home/al/', 'see /Users/AL'])
      expect(local(text), text).toBe(true)
    for (const text of ['no malice intended', 'al said algebra', '/Users/alba', 'in <alice>', 'plain text'])
      expect(local(text), text).toBe(false)
  })

  it('leaves no text under a key that names a credential, in a list or an object below it too', () => {
    expect(
      cleaned({
        tokens: ['opaque-1', 'opaque-2'],
        credentials: { primary: { value: 'opaque-3', expiresIn: 3600 }, backups: ['opaque-4'], note: '' },
        apiKey: 'opaque-5',
        cookies: [{ name: 'sid', value: 'opaque-6' }],
        inputTokens: 12,
      }),
    ).toEqual({
      tokens: ['[redacted]', '[redacted]'],
      credentials: { primary: { value: '[redacted]', expiresIn: 3600 }, backups: ['[redacted]'], note: '' },
      apiKey: '[redacted]',
      cookies: [{ name: '[redacted]', value: '[redacted]' }],
      inputTokens: 12,
    })
  })

  it('takes out what names an account’s owner, team and plan, under whichever of those keys', () => {
    const said = {
      displayName: 'Alice Example',
      login: 'alice-example',
      teamName: 'Platform',
      team: { name: 'Platform', seats: 5 },
      plan: 'Team (annual)',
      label: "Alice's team",
      organisation: { title: 'Corp Ltd' },
      org_slug: 'corp',
      companyName: 'Corp Ltd',
      fullName: 'Alice Example',
      version: '1.2.3',
    }
    expect(cleaned(said)).toEqual({
      displayName: '<account>',
      login: '<account>',
      teamName: '<account>',
      team: { name: '<account>', seats: 5 },
      plan: '<account>',
      label: '<account>',
      organisation: { title: '<account>' },
      org_slug: '<account>',
      companyName: '<account>',
      fullName: '<account>',
      version: '1.2.3',
    })
  })

  it('masks email addresses, and who an address is opened as and what it is asked, anywhere', () => {
    expect(
      cleaned({
        docs: 'see https://docs.corp.example/start and mail ops@corp.example',
        proxy: 'http://alice:hunter2@proxy.corp.example:8080/path',
        callback: 'https://app.corp.example/cb?code=abc123&state=xyz#done',
        nested: [{ link: 'wss://bob@stream.corp.example/v1?session=s3cr3t' }],
      }),
    ).toEqual({
      docs: 'see https://docs.corp.example/start and mail person@example.invalid',
      proxy: 'http://<userinfo>@proxy.corp.example:8080/path',
      callback: 'https://app.corp.example/cb?<query>',
      nested: [{ link: 'wss://<userinfo>@stream.corp.example/v1?<query>' }],
    })
  })
})

describe('what a handshake keeps of what an agent answers', () => {
  const ANSWER = {
    protocolVersion: 1,
    agentInfo: { name: 'Some Agent', title: 'Some Agent for Corp Ltd', version: '9.9.9' },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: true, embeddedContext: false },
      sessionCapabilities: { resume: { since: 'v2' }, list: {}, additionalDirectories: { max: 4, roots: ['/Users/alice'] } },
      mcpCapabilities: { http: true },
      auth: { logout: {}, status: { accounts: ['alice@corp.example'] } },
      providers: { corp: { name: 'Corp gateway' } },
      _meta: { authStatus: { label: 'Alice' }, configDir: '/Users/alice/.agent' },
    },
    authMethods: [
      { id: 'oauth', name: 'Sign in as Alice', description: 'Signed in to Corp Ltd', _meta: { account: 'alice' } },
      { id: 'key', name: 'Use a key', type: 'terminal', args: ['login', '--team', 'corp'], env: { AGENT_TEAM: 'corp', AGENT_API_KEY: '' } },
    ],
    _meta: {
      steering: { supported: true, attachments: false, owner: 'alice' },
      agentVersion: '9.9.9-corp',
      modelState: { currentModelId: 'corp-private', availableModels: [{ modelId: 'corp-private', name: 'Corp Private' }] },
      availableCommands: [{ name: 'deploy-corp', description: 'Deploy for Corp Ltd' }],
      account: { displayName: 'Alice Example', plan: 'team' },
    },
    accountLabel: 'Alice at Corp',
  }

  it('keeps only the fields the schema reads, their texts as placeholders but the few a replay compares', () => {
    const kept = readInitializeAnswer(ANSWER)
    expect(kept).toEqual({
      protocolVersion: 1,
      agentInfo: { name: 'Some Agent', version: '9.9.9' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: false },
        sessionCapabilities: { resume: {}, list: {}, additionalDirectories: {} },
        auth: { logout: {}, status: {} },
        providers: {},
        _meta: { authStatus: {} },
      },
      authMethods: [
        { id: 'oauth', name: '<name>', description: '<description>' },
        {
          id: 'key',
          name: '<name>',
          type: 'terminal',
          args: ['<text>', '<text>', '<text>'],
          env: { AGENT_TEAM: '<text>', AGENT_API_KEY: '' },
        },
      ],
      _meta: { steering: { supported: true, attachments: false }, agentVersion: '9.9.9-corp', modelState: {}, availableCommands: [] },
    })
    for (const leak of ['Alice', 'alice', 'Corp', 'corp-private', 'deploy', 'team', 'login'])
      expect(JSON.stringify(kept).replace('9.9.9-corp', ''), leak).not.toContain(leak)
    // Latch reads the reduced answer whole, and as it read the agent's own: the same capabilities, as many login methods.
    const [whole, reduced] = [initializeResult.parse(ANSWER), initializeResult.parse(kept)]
    expect(reduced.agentCapabilities).toEqual({
      ...whole.agentCapabilities,
      sessionCapabilities: { resume: {}, list: {}, additionalDirectories: {} },
      auth: { logout: {}, status: {} },
      providers: {},
      _meta: { authStatus: {} },
    })
    expect(reduced.authMethods?.map(method => [method.id, method.type])).toEqual(whole.authMethods?.map(method => [method.id, method.type]))
  })

  it('keeps a value of a shape the schema does not expect as that shape, so a replay still finds it lost', () => {
    const odd = {
      ...ANSWER,
      agentCapabilities: { ...ANSWER.agentCapabilities, promptCapabilities: { image: 'png for alice' } },
      authMethods: [{ id: 'web', name: { text: 'Alice' } }],
    }
    const kept = readInitializeAnswer(odd) as { agentCapabilities: { promptCapabilities: unknown }; authMethods: unknown }
    expect(kept.agentCapabilities.promptCapabilities).toEqual({ image: '<text>' })
    expect(kept.authMethods).toEqual([{ id: 'web', name: {} }])
    const parsed = initializeResult.parse(kept)
    expect(parsed.agentCapabilities?.promptCapabilities).toBeUndefined()
    expect(parsed.authMethods).toBeUndefined()
  })

  it('applies that reading to the answer, and keeps of everything else an agent sends only what kind of login it reports', () => {
    const entries = sanitizeHandshake(
      [
        {
          type: 'expect_outbound',
          frame: { kind: 'request', method: 'initialize', params: { protocolVersion: 1, clientInfo: { name: 'latch' } } },
        },
        { type: 'emit_inbound', frame: { kind: 'response', method: 'initialize', result: ANSWER } },
        {
          type: 'emit_inbound',
          frame: { kind: 'notification', method: '_auth/status_update', params: { authStatus: { kind: 'account', nickname: 'Al' } } },
        },
        {
          type: 'emit_inbound',
          frame: {
            kind: 'response',
            method: 'auth/status',
            result: { state: 'authenticated', accounts: [{ handle: 'al', active: true }] },
          },
        },
        {
          type: 'emit_inbound',
          frame: { kind: 'response', method: '_x.ai/billing', result: { tier: 'SuperCorp', seats: 3, history: ['paid by Alice'] } },
        },
        {
          type: 'emit_inbound',
          frame: {
            kind: 'response',
            method: 'session/list',
            error: { code: -32000, message: 'Alice must sign in', data: { email: 'a@b.c' } },
          },
        },
        { type: 'runtime_exit' },
      ],
      readInitializeAnswer,
    )
    expect(entries.map(entry => (entry.type === 'runtime_exit' ? entry : entry.frame))).toEqual([
      { kind: 'request', method: 'initialize', params: { protocolVersion: 1, clientInfo: { name: 'latch' } } },
      { kind: 'response', method: 'initialize', result: readInitializeAnswer(ANSWER) },
      { kind: 'notification', method: '_auth/status_update', params: { authStatus: { kind: 'account', nickname: '<account>' } } },
      { kind: 'response', method: 'auth/status', result: { state: 'authenticated', accounts: [{ handle: '<account>', active: true }] } },
      { kind: 'response', method: '_x.ai/billing', result: { tier: '<account>', seats: 3, history: ['<account>'] } },
      { kind: 'response', method: 'session/list', error: { code: -32000, message: '<message>' } },
      { type: 'runtime_exit' },
    ])
  })
})
