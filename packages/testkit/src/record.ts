/**
 * Records a scenario from a real agent, for the owner of this computer to run by hand (`pnpm harness:record`): the real
 * ACP driver plays the scenario while `fixtures/record-tee.mjs` starts the agent in a sandbox with a home of
 * its own and writes every frame. Its only network connections are to the fake model services' port on this computer, so
 * neither a host elsewhere nor a local proxy is reachable; local unix sockets stay open. A scenario with no model turn
 * (`handshake`) starts no model service and its sandbox allows no network address at all, only those sockets. The result
 * is normalised and redacted, and written to a directory for a person to read before it joins the fixtures.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentProbeResult } from '@latch-code/protocol'
import { startFakeModels, type FakeReply } from './fake-models.ts'
import {
  formatTranscript,
  namesThisComputer,
  playScenario,
  sanitizeEntries,
  sanitizeHandshake,
  sanitizeText,
  type LogicalFrame,
  type ReplayEntry,
  type ScenarioBridge,
  type ScenarioStep,
  type Transcript,
} from './replay.ts'

export const RECORD_TEE: string = fileURLToPath(new URL('../fixtures/record-tee.mjs', import.meta.url))
/** The first line of the error output a recording leaves: what the file is, in the words of the command that wrote it. */
const STDERR_NOTE = '# Agent 的标准错误，已按录制规则改写。只供在这台电脑上阅读，不是 fixture，不要提交。'
const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** The scenarios a recording can play, with what the fake model answers in each; none: the scenario has no model turn. */
export const RECORD_SCENARIOS: Record<string, { steps: ScenarioStep[]; replies: FakeReply[] }> = {
  // What the agent answers to the launch test: `initialize` and what the driver asks about its login, nothing after.
  handshake: { steps: [{ step: 'probe' }], replies: [] },
  simple: {
    steps: [{ step: 'prompt', text: 'Say hello' }, { step: 'settle' }],
    replies: [{ reasoning: 'A greeting.', text: 'Hello! What should we work on?' }],
  },
  tool_approve: {
    steps: [{ step: 'prompt', text: 'Run the tests' }, { step: 'answer', decision: 'allow' }, { step: 'settle' }],
    replies: [{ tool: { name: /shell|bash|command|exec/iu, input: { command: 'echo 12 passing' } } }, { text: 'All 12 tests pass.' }],
  },
  tool_reject: {
    steps: [{ step: 'prompt', text: 'Run the tests' }, { step: 'answer', decision: 'reject' }, { step: 'settle' }],
    replies: [{ tool: { name: /shell|bash|command|exec/iu, input: { command: 'echo 12 passing' } } }, { text: 'I did not run them.' }],
  },
  stop_mid_tool: {
    steps: [{ step: 'prompt', text: 'Run the tests' }, { step: 'cancel', when: 'tool' }, { step: 'settle' }],
    replies: [{ tool: { name: /shell|bash|command|exec/iu, input: { command: 'sleep 30' } } }, { text: 'Stopped.' }],
  },
  resume: {
    steps: [
      { step: 'prompt', text: 'Say hello' },
      { step: 'settle' },
      { step: 'reopen' },
      { step: 'prompt', text: 'And again' },
      { step: 'settle' },
    ],
    replies: [{ text: 'Hello!' }, { text: 'Hello again!' }],
  },
}

const NEVER_READ_HOME_SUBPATHS = ['Library/Keychains', '.ssh', '.aws', '.npmrc']
const DENIED_CLI_SUBPATHS = ['.codex', '.gemini', '.qwen', '.pi', '.config', '.local/share', '.claude', '.cursor', '.grok']

function executableReadAllowances(realHome: string, executablePaths: readonly string[]): string[] {
  if (!executablePaths.length) return []
  const homePrefix = realHome.endsWith('/') ? realHome : `${realHome}/`
  const quote = (value: string) => JSON.stringify(value)
  const literals = new Set<string>()
  const subpaths = new Set<string>()
  const metadataDirs = new Set<string>()

  const addAncestors = (target: string, root: string) => {
    let dir = dirname(target)
    while (dir.length >= root.length && (dir === root || dir.startsWith(`${root}/`))) {
      metadataDirs.add(dir)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  for (const candidate of executablePaths) {
    if (!candidate.startsWith(homePrefix)) continue
    const rel = candidate.slice(homePrefix.length)
    if (NEVER_READ_HOME_SUBPATHS.some(blocked => rel === blocked || rel.startsWith(`${blocked}/`))) continue
    const matchedRoot = DENIED_CLI_SUBPATHS.find(denied => rel === denied || rel.startsWith(`${denied}/`))
    if (!matchedRoot) continue
    const rootAbs = join(realHome, matchedRoot)
    const afterRoot = rel.slice(matchedRoot.length + 1)
    if (!afterRoot) continue

    const appMatch = /^(.+?\.app)(?:\/|$)/u.exec(afterRoot)
    const versionMatch = /^((?:.+?\/)?(?:versions|node-versions)\/[^/]+|installs\/[^/]+\/[^/]+)(?:\/|$)/u.exec(afterRoot)
    if (appMatch) {
      const bundlePath = join(rootAbs, appMatch[1]!)
      subpaths.add(bundlePath)
      addAncestors(bundlePath, rootAbs)
    } else if (versionMatch) {
      const versionPath = join(rootAbs, versionMatch[1]!)
      subpaths.add(versionPath)
      addAncestors(versionPath, rootAbs)
    } else if (/^(?:bin|downloads|shims)\/[^/]+$/u.test(afterRoot)) {
      const filePath = join(rootAbs, afterRoot)
      literals.add(filePath)
      addAncestors(filePath, rootAbs)
    }
  }

  const lines: string[] = []
  if (metadataDirs.size) {
    lines.push(
      `(allow file-read-metadata ${[...metadataDirs]
        .sort()
        .map(dir => `(literal ${quote(dir)})`)
        .join(' ')})`,
    )
  }
  const readTargets = [
    ...[...subpaths].sort().map(dir => `(subpath ${quote(dir)})`),
    ...[...literals].sort().map(file => `(literal ${quote(file)})`),
  ]
  if (readTargets.length) {
    lines.push(`(allow file-read* ${readTargets.join(' ')})`)
  }
  return lines
}

/**
 * Connections only to `port` on this computer, the fake model services': any other loopback port may be a proxy off it.
 * Without a port, to no network address at all. Local unix sockets stay open in both. Nothing from the keychain or the
 * real home's agent logins; when the agent executable or Node runtime itself is installed under a version/bin/downloads
 * folder inside one of those CLI directories, read-only access is restored for that program binary/bundle alone.
 */
export function sandboxProfile(realHome: string, port?: number, executablePaths: readonly string[] = []): string {
  const denied = [...NEVER_READ_HOME_SUBPATHS.slice(0, 1), ...DENIED_CLI_SUBPATHS, ...NEVER_READ_HOME_SUBPATHS.slice(1)]
  const quote = (path: string) => JSON.stringify(join(realHome, path))
  return [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound)',
    ...(port === undefined ? [] : [`(allow network-outbound (remote ip "localhost:${port}"))`]),
    '(allow network-outbound (remote unix-socket))',
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))',
    `(deny file-read* file-write* ${denied.map(path => `(subpath ${quote(path)})`).join(' ')})`,
    ...executableReadAllowances(realHome, executablePaths),
  ].join('\n')
}

interface LogLine {
  at: number
  dir?: 'out' | 'in'
  line?: string
  start?: unknown
  exit?: { code: number | null; signal: string | null }
  refused?: string
}

/** Pairs JSON-RPC IDs with their methods, as the replay agent reads frames, and marks where each process ended. */
export function entriesFromLog(lines: LogLine[]): ReplayEntry[] {
  const entries: ReplayEntry[] = []
  let client = new Map<string, string>()
  let agent = new Map<string, string>()
  let started = false
  for (const item of lines) {
    if (item.start) {
      if (started && entries.at(-1)?.type !== 'runtime_exit') entries.push({ type: 'runtime_exit' })
      started = true
      client = new Map()
      agent = new Map()
      continue
    }
    if (item.exit) {
      // An exit the driver did not cause (it stops agents with a signal) is the agent's own.
      if (item.exit.code !== null && item.exit.code !== 0 && item.exit.signal === null)
        entries.push({ type: 'runtime_exit', code: item.exit.code })
      continue
    }
    if (!item.dir || !item.line) continue
    let message: { id?: string | number | null; method?: string; params?: unknown; result?: unknown; error?: unknown }
    try {
      message = JSON.parse(item.line) as typeof message
    } catch {
      continue
    }
    const type = item.dir === 'out' ? 'expect_outbound' : 'emit_inbound'
    if (typeof message.method === 'string') {
      const request = message.id !== undefined && message.id !== null
      if (request) (item.dir === 'out' ? client : agent).set(String(message.id), message.method)
      const kind = request ? 'request' : 'notification'
      const update = (message.params as { update?: { sessionUpdate?: unknown } } | undefined)?.update?.sessionUpdate
      const frame: LogicalFrame = { kind, method: message.method, ...(message.params === undefined ? {} : { params: message.params }) }
      entries.push({ type, label: `${kind}:${message.method}${typeof update === 'string' ? `:${update}` : ''}`, frame })
      continue
    }
    const pending = item.dir === 'out' ? agent : client
    const method = pending.get(String(message.id))
    if (!method) continue
    pending.delete(String(message.id))
    const frame: LogicalFrame = {
      kind: 'response',
      method,
      ...(message.result === undefined ? {} : { result: message.result }),
      ...(message.error === undefined ? {} : { error: message.error }),
    }
    entries.push({ type, label: `response:${method}`, frame })
  }
  return entries
}

/** The agent as the driver starts it for a recording, and the directories of that run. */
export interface RecordPlace {
  definition: { command: string; args: string[]; env: Record<string, string> }
  dataDir: string
  workspace: string
  tmpRoot: string
}

export interface RecordInput {
  /** Preset ID. */
  harness: string
  scenario: string
  /** The agent's program, found where the person's commands are, and its arguments. */
  command: string
  args: string[]
  /** Variables for the agent, such as the fake model's address; `{{MODEL_ORIGIN}}` becomes it. */
  env?: Record<string, string>
  /** Files to place in the agent's home before it starts, by path below the home; `{{MODEL_ORIGIN}}` becomes the address. */
  homeFiles?: Record<string, string>
  /** Names of the variables the driver gives the agent that it keeps, such as a profile's defaults. */
  keep?: string[]
  /** Where the transcript, the agent's error output and the fake model's requests go. */
  outDir: string
  /** The Host's `redactSecrets`. */
  redact: (text: string) => string
  /** Opens the real driver on a definition around the tee. */
  open: (input: RecordPlace) => Promise<ScenarioBridge>
  /** For the `handshake` scenario: runs the driver's launch test on a definition around the tee. */
  probe?: (input: RecordPlace) => Promise<AgentProbeResult>
  /**
   * For the `handshake` scenario: what the driver's schema reads of an answer to `initialize`, its texts as placeholders
   * (`sanitizeHandshake`). A handshake is not recorded without it.
   */
  readInitialize?: (answer: unknown) => unknown
  /**
   * Tests only, and honoured only inside a test run: a stand-in for the system's sandbox-exec, on any system. What
   * stands in keeps nothing off the network, so it is only ever put around the test kit's fake agents.
   */
  testOnlySandbox?: string
  /** Tests only: the home whose agent logins the sandbox hides; the person's own by default. */
  realHome?: string
  /** Tests only: the names a recording must not keep; this computer's person and host by default. */
  computer?: { user: string; host: string }
}

export interface Recording {
  path: string
  transcript: Transcript
  /** What the launch test reported, for a scenario with one. */
  probe?: AgentProbeResult
}

/** What a recording leaves beside a transcript for its owner to read here: the agent's error output, never a fixture. */
export const recordStderrName = (harness: string, scenario: string): string => `${harness}-${scenario}.stderr.local-only.txt`

/**
 * Records one scenario and returns where the transcript went. Refuses without the macOS sandbox: a real program is
 * never started outside it. A test's stand-in (`testOnlySandbox`) takes the system sandbox's place only in a test run.
 */
export async function recordHarness(input: RecordInput): Promise<Recording> {
  const standIn = input.testOnlySandbox
  if (standIn !== undefined && process.env.VITEST !== 'true')
    throw new Error('a stand-in for the sandbox is for tests around the fake agent; refusing it outside a test run')
  if (standIn === undefined ? process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC) : !existsSync(standIn))
    throw new Error('recording needs the macOS sandbox (sandbox-exec), which keeps the agent off the network; refusing without it')
  return recordThroughTee(input, standIn ?? SANDBOX_EXEC)
}

/** The recording itself, once `recordHarness` has settled which sandbox the tee starts the agent in. */
async function recordThroughTee(input: RecordInput, sandboxExec: string): Promise<Recording> {
  const scenario = RECORD_SCENARIOS[input.scenario]
  if (!scenario) throw new Error(`unknown scenario ${input.scenario}; known: ${Object.keys(RECORD_SCENARIOS).join(', ')}`)
  // The launch test alone: what the agent answers is kept under the stricter rule, which needs the driver's reading.
  const reduce = scenario.steps.some(step => step.step === 'probe') ? input.readInitialize : undefined
  if (!reduce && scenario.steps.some(step => step.step === 'probe'))
    throw new Error('a handshake is recorded only with the reading of its initialize answer (readInitialize)')
  const realHome = input.realHome ?? homedir()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-record-')))
  const paths = {
    home: join(root, 'home'),
    workspace: join(root, 'workspace'),
    dataDir: join(root, 'data'),
    tmpRoot: join(root, 'run-tmp'),
  }
  for (const path of Object.values(paths)) await mkdir(path, { recursive: true, mode: 0o700 })
  // No model turn: nothing listens for the agent, and its sandbox lets no connection out.
  const models = scenario.replies.length ? await startFakeModels({ replies: scenario.replies }) : undefined
  const fill = (text: string) => (models ? text.replaceAll('{{MODEL_ORIGIN}}', models.origin) : text)
  for (const [path, text] of Object.entries(input.homeFiles ?? {})) {
    const target = join(paths.home, path)
    if (!target.startsWith(`${paths.home}/`)) throw new Error(`${path} is outside the agent's home`)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, fill(text), { mode: 0o600 })
  }
  await mkdir(input.outDir, { recursive: true })
  const log = join(root, 'frames.ndjson')
  // Raw, in the run's own directory, which goes when the run ends; what is kept of it is rewritten first.
  const rawStderr = join(root, 'agent-stderr.txt')
  const user = input.computer?.user ?? userInfo().username
  const host = input.computer?.host ?? hostname()
  const shortHost = host.split('.')[0]!
  const clean = {
    workspace: paths.workspace,
    home: paths.home,
    others: {
      [paths.dataDir]: '<data>',
      [paths.tmpRoot]: '<tmp>',
      [root]: '<root>',
      ...(models ? { [models.origin]: '<model>' } : {}),
      [realHome]: '/home/person',
      // The system's temporary directory is the person's own on macOS; the recording's root inside it is replaced first.
      [await realpath(tmpdir())]: '/tmp',
      [tmpdir()]: '/tmp',
    },
    names: { [user]: 'person', [host]: 'host.invalid', [shortHost]: 'host' },
    redact: input.redact,
  }
  /** Nothing that names this computer or its person may leave: a hit means the normalisation missed something. */
  const local = (text: string) => namesThisComputer(text, { paths: [realHome, root], names: [user, host, shortHost] })
  const executables = [
    ...new Set([
      process.execPath,
      await realpath(process.execPath).catch(() => process.execPath),
      input.command,
      await realpath(input.command).catch(() => input.command),
    ]),
  ]
  const definition = {
    command: process.execPath,
    args: [RECORD_TEE],
    env: {
      RECORD_LOG: log,
      RECORD_COMMAND: JSON.stringify([input.command, ...input.args]),
      RECORD_HOME: paths.home,
      RECORD_KEEP: JSON.stringify(input.keep ?? []),
      RECORD_ENV: JSON.stringify(Object.fromEntries(Object.entries(input.env ?? {}).map(([name, value]) => [name, fill(value)]))),
      RECORD_SANDBOX: sandboxExec,
      RECORD_PROFILE: sandboxProfile(realHome, models ? Number(new URL(models.origin).port) : undefined, executables),
      RECORD_STDERR: rawStderr,
    },
  }
  const place: RecordPlace = { definition, dataDir: paths.dataDir, workspace: paths.workspace, tmpRoot: paths.tmpRoot }
  const run = input.probe
  let lines: LogLine[]
  let failure: unknown
  let probe: AgentProbeResult | undefined
  try {
    const played = await playScenario({
      open: () => input.open(place),
      ...(run ? { probe: () => run(place) } : {}),
      steps: scenario.steps,
      cwd: paths.workspace,
      timeoutMs: 120_000,
    })
    await played.bridge?.close()
    probe = played.probe
  } catch (error) {
    failure = error
  } finally {
    await models?.close()
    lines = (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as LogLine)
    // The agent's error output, for the person recording to read here: rewritten as the transcript is, and not kept at
    // all where it still names this computer. It is written whatever became of the run, since it says why one failed.
    const raw = await readFile(rawStderr, 'utf8').catch(() => undefined)
    if (raw !== undefined) {
      const said = sanitizeText(raw, clean)
      await writeFile(
        join(input.outDir, recordStderrName(input.harness, input.scenario)),
        `${STDERR_NOTE}\n${local(said) ? '(withheld: it still named this computer or its person after rewriting)\n' : said}`,
        { mode: 0o600 },
      )
    }
    // The agent's home may hold what it wrote at startup, a login among it; only the transcript is kept.
    await rm(root, { recursive: true, force: true })
  }
  const refused = lines.find(line => line.refused)
  if (refused) throw new Error(`the agent was not started: ${refused.refused}`)
  if (failure) throw failure
  // An agent that did not answer the handshake said nothing worth keeping; what it wrote instead is in its error output.
  if (probe && probe.status !== 'ready')
    throw new Error(`the agent did not complete the handshake (${probe.status})${probe.diagnostic ? `: ${probe.diagnostic}` : ''}`)
  const frames = entriesFromLog(lines)
  if (probe) {
    // A request the agent never answered ends with the client giving up as it stops the agent, in an order no replay repeats.
    const answered = new Set(
      frames.flatMap(entry => (entry.type === 'emit_inbound' && entry.frame.kind === 'response' ? [entry.frame.method] : [])),
    )
    const open = frames.find(
      entry => entry.type === 'expect_outbound' && entry.frame.kind === 'request' && !answered.has(entry.frame.method),
    )
    if (open?.type === 'expect_outbound')
      throw new Error(`the agent never answered ${open.frame.method}; such a handshake does not replay the same way twice`)
  }
  const rewritten = sanitizeEntries(frames, clean)
  const entries = reduce ? sanitizeHandshake(rewritten, reduce) : rewritten
  // Latch's own version changes with every release and says nothing of the agent; the fixtures match any.
  for (const entry of entries) {
    if (entry.type !== 'expect_outbound' || entry.frame.kind !== 'request' || entry.frame.method !== 'initialize') continue
    const client = (entry.frame.params as { clientInfo?: { version?: unknown } } | undefined)?.clientInfo
    if (client) client.version = '<any>'
  }
  const initialize = entries.find(entry => entry.type === 'emit_inbound' && entry.frame.method === 'initialize')
  const answer =
    initialize?.type === 'emit_inbound'
      ? (initialize.frame.result as { agentInfo?: { name?: string; version?: string }; _meta?: { agentVersion?: unknown } } | undefined)
      : undefined
  const info = answer?.agentInfo
  // Some agents say their version beside `agentInfo`, as the launch test reads it.
  const version = info?.version ?? (typeof answer?._meta?.agentVersion === 'string' ? answer._meta.agentVersion : undefined)
  const transcript: Transcript = {
    header: {
      type: 'transcript_start',
      harness: input.harness,
      protocol: 'acp',
      version: 1,
      scenario: input.scenario,
      source: 'recorded',
      agent: { name: info?.name ?? input.harness, version: version ?? 'unknown' },
      basis: [
        models
          ? `recorded on ${new Date().toISOString().slice(0, 10)} against the fake model services, in a sandbox that reaches only their port, with a home of its own`
          : `recorded on ${new Date().toISOString().slice(0, 10)} from the launch test alone (no session, no login, no model), in a sandbox that allows no network address (local unix sockets only), with a home of its own`,
        'normalised: workspace, home, data and temporary paths, UUIDs in order, times from 2026-01-01, email addresses, who an address is opened as and its query, the user and host name, account and credential fields; then redactSecrets',
        ...(reduce
          ? [
              'the answer to initialize holds only the fields Latch reads, their texts as placeholders but the agent name and version and each login method id and type; every other text the agent sent is <account>',
            ]
          : []),
      ],
      steps: scenario.steps,
    },
    entries,
  }
  const text = formatTranscript(transcript)
  if (local(text)) throw new Error('the transcript still holds a local path, the user name or the host name; nothing was written')
  const path = join(input.outDir, `${input.harness}-${input.scenario}.ndjson`)
  await writeFile(path, text, { mode: 0o600 })
  if (models)
    await writeFile(
      join(input.outDir, `${input.harness}-${input.scenario}.model-requests.json`),
      `${JSON.stringify(
        models.requests.map(request => ({ wire: request.wire, model: request.model, stream: request.stream })),
        null,
        2,
      )}\n`,
    )
  return { path, transcript, ...(probe ? { probe } : {}) }
}
