/** The driver opened the way a Host opens it, for replays, recordings and the recording command. */
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_PRESETS, type AgentProbeResult } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessHostOptions, HarnessPlugin } from '@latch-code/sdk'
import { playScenario, readReplayStatus, readTranscript, REPLAY_AGENT, replayEnv, type Transcript } from '@latch-code/testkit'
import {
  agentProbePreview,
  createAcpAgentPlugin,
  probeAgent,
  setCommandSearch,
  type AcpAgentOptions,
  type AgentRecord,
} from '../../src/index.ts'
import { selectProfile } from '../../src/permission.ts'
import { initializeResult } from '../../src/protocol.ts'
import { fromV2InitializeResult } from '../../src/wires/acp-v2.ts'

type Cleanups = Array<() => Promise<void> | void>

export async function activate(plugin: HarnessPlugin, cleanups: Cleanups): Promise<HarnessDriver> {
  const drivers: HarnessDriver[] = []
  const disposers: Array<() => void | Promise<void>> = []
  const refuse = () => {
    throw new Error('an agent plugin registers only its harness')
  }
  await plugin.activate({
    registerHarness: driver => void drivers.push(driver),
    registerProvider: refuse,
    registerTool: refuse,
    registerClientPanel: () => {},
    registerSkill: () => {},
    registerTransport: () => {},
    registerModelService: () => {},
    registerHarnessOffer: () => {},
    registerMethod: () => {},
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    registerUiPanel: refuse,
    onDispose: dispose => void disposers.push(dispose),
  })
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

/** A bridge started on these directories, whose `createTask` carries the launch fingerprint a Host's start records. */
export async function openBridge(
  driver: HarnessDriver,
  paths: { dataDir: string; workspace: string; tmpRoot: string },
  cleanups: Cleanups,
  host: Pick<HarnessHostOptions, 'toolGateway' | 'projects' | 'workspaces' | 'readAttachment' | 'modeWidened'> = {},
): Promise<Bridge> {
  const bridge = driver.create({
    ...host,
    dataDir: paths.dataDir,
    workspaceRoot: paths.workspace,
    tmpRoot: paths.tmpRoot,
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
  const create = bridge.createTask.bind(bridge)
  bridge.createTask = async input =>
    create({
      ...input,
      expectedLaunchHash: (
        await bridge.launchPreview!({ cwd: input.cwd ?? paths.workspace, config: input.config, modelRoute: input.modelRoute })
      ).launchHash,
    })
  return bridge
}

/** Stands in for every program a preset names: running one leaves a mark, so a test can tell nothing real was reached. */
export async function fakePrograms(bin: string, marks: string): Promise<void> {
  await mkdir(bin, { recursive: true })
  const names = new Set(
    AGENT_PRESETS.flatMap(preset => [preset.command, preset.agentCommand, preset.login?.command].filter(Boolean) as string[]),
  )
  for (const name of names) {
    await writeFile(join(bin, name), `#!/bin/sh\necho "$0 $*" > "${marks}/${name}-$$"\nexit 3\n`)
    await chmod(join(bin, name), 0o755)
  }
}

/**
 * The launch test of a definition, as the Host runs it once the person has seen its preview: `initialize`, what the
 * driver asks about the login, and no session.
 */
export async function probeDefinition(record: AgentRecord, place: { dataDir: string; workspace: string }): Promise<AgentProbeResult> {
  const options = { dataDir: place.dataDir, cwd: place.workspace }
  return probeAgent(record, { ...options, expectedLaunchHash: (await agentProbePreview(record, options)).launchHash })
}

const FAST: AcpAgentOptions = { cancelGraceMs: 2_000, stopGraceMs: 300, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }

/**
 * A transcript's preset defined around the replay agent, in directories of its own. Bare command names resolve only to
 * fake programs, so a preset's programs are never what this computer has installed.
 */
async function replayPlace(path: string, cleanups: Cleanups) {
  const transcript = readTranscript(path)
  const root = await mkdtemp(join(tmpdir(), 'latch-replay-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const paths = { dataDir: join(root, 'data'), workspace: await realpath(workspace), tmpRoot: join(root, 'run-tmp') }
  await mkdir(paths.tmpRoot, { mode: 0o700 })
  const bin = join(root, 'bin')
  const marks = join(root, 'marks')
  await mkdir(marks)
  await fakePrograms(bin, marks)
  setCommandSearch(() => [bin])
  const status = join(root, 'status.json')
  const record: AgentRecord = {
    id: transcript.header.harness,
    name: AGENT_PRESETS.find(preset => preset.id === transcript.header.harness)?.name ?? transcript.header.harness,
    presetId: transcript.header.harness,
    command: process.execPath,
    args: [REPLAY_AGENT],
    env: replayEnv({ transcript: path, status, workspace: paths.workspace }),
    enabled: true,
  }
  const stopped = () => {
    const failure = readReplayStatus(status)?.failure
    return failure && `${failure.detail} at entry ${failure.cursor}: ${JSON.stringify(failure.actual)}`
  }
  return { transcript, paths, bin, marks, status, record, stopped }
}

/** Plays a transcript's scenario through the real driver against the replay agent. */
export async function replayTranscript(path: string, cleanups: Cleanups, host: Pick<HarnessHostOptions, 'toolGateway'> = {}) {
  const { transcript, paths, bin, marks, status, record, stopped } = await replayPlace(path, cleanups)
  const driver = await activate(createAcpAgentPlugin(record, FAST), cleanups)
  // Only a scenario that brings a session in has a project: the others start in the bare workspace, as before.
  const project = transcript.header.steps.some(step => step.step === 'adopt')
    ? { id: 'replay', folders: [{ id: 'main', path: paths.workspace }] }
    : undefined
  const projects = project ? { projects: () => [structuredClone(project)], workspaces: () => [paths.workspace] } : {}
  const played = await playScenario({
    open: () => openBridge(driver, paths, cleanups, { ...host, ...projects }),
    steps: transcript.header.steps,
    cwd: paths.workspace,
    ...(project ? { project } : {}),
    stopped,
  })
  const { bridge, sessionId } = played
  if (!bridge || !sessionId) throw new Error(`${path} opens no session; a launch test is replayed by replayHandshake`)
  const detail = await bridge.detail(sessionId)
  const pending = bridge.approvals().filter(approval => approval.sessionId === sessionId)
  await bridge.close()
  return {
    transcript,
    detail,
    pending,
    status: readReplayStatus(status),
    bin,
    marks: await readdir(marks),
    ...(played.listed ? { listed: played.listed } : {}),
  }
}

type InitializeAnswer = {
  agentCapabilities?: {
    loadSession?: unknown
    promptCapabilities?: { image?: unknown; embeddedContext?: unknown } | null
    sessionCapabilities?: { resume?: unknown; additionalDirectories?: unknown } | null
  } | null
  authMethods?: Array<{ name: string; description?: string | null }> | null
  agentInfo?: { name?: string | null; version?: string | null } | null
  _meta?: { agentVersion?: unknown } | null
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Where a schema let go of something under a key it reads: `.catch` turns a value of a shape it did not expect into
 * nothing, and no parse error says so. zod keeps such a key with no value, and leaves out the keys it does not read,
 * which are not losses.
 */
function dropped(raw: unknown, parsed: unknown, path: string): string[] {
  if (Array.isArray(raw))
    return Array.isArray(parsed) ? raw.flatMap((item, index) => dropped(item, parsed[index], `${path}[${index}]`)) : []
  if (!isRecord(raw) || !isRecord(parsed)) return []
  return Object.keys(raw).flatMap(key => {
    if (!(key in parsed)) return []
    const at = path ? `${path}.${key}` : key
    return parsed[key] === undefined && raw[key] !== undefined && raw[key] !== null ? [at] : dropped(raw[key], parsed[key], at)
  })
}

/**
 * A transcript's answer to `initialize` beside what Latch must make of it: `lost` names what the driver's schema could
 * not read of it, and `expected` is the launch test's report read from the frame itself, not through that schema.
 */
function handshakeReading(transcript: Transcript, versionInMeta: boolean) {
  const entry = transcript.entries.findLast(
    item => item.type === 'emit_inbound' && item.frame.kind === 'response' && item.frame.method === 'initialize',
  )
  const rawAnswer = entry?.type === 'emit_inbound' ? entry.frame.result : undefined
  if (!rawAnswer) throw new Error('the transcript holds no answer to initialize')
  const answer = (isRecord(rawAnswer) && rawAnswer.protocolVersion === 2
    ? fromV2InitializeResult(rawAnswer)
    : rawAnswer) as InitializeAnswer
  const parsed = initializeResult.safeParse(answer)
  const caps = answer.agentCapabilities
  const version = answer.agentInfo?.version ?? (versionInMeta ? answer._meta?.agentVersion : undefined)
  const expected = {
    status: 'ready' as const,
    capabilities: {
      images: caps?.promptCapabilities?.image === true,
      embeddedContext: caps?.promptCapabilities?.embeddedContext === true,
      resume: caps?.sessionCapabilities?.resume !== undefined && caps.sessionCapabilities.resume !== null,
      load: caps?.loadSession === true,
      additionalDirectories: isRecord(caps?.sessionCapabilities?.additionalDirectories),
    },
    ...(answer.agentInfo || version
      ? {
          agent: {
            ...(answer.agentInfo?.name ? { name: answer.agentInfo.name } : {}),
            ...(typeof version === 'string' ? { version } : {}),
          },
        }
      : {}),
    // The launch test keeps the first sixteen.
    authMethods: (answer.authMethods ?? [])
      .slice(0, 16)
      .map(method => ({ name: method.name, ...(method.description ? { description: method.description } : {}) })),
  }
  return { lost: parsed.success ? dropped(answer, parsed.data, '') : ['the whole answer'], expected }
}

/**
 * Plays a handshake transcript: the real launch test against the replay agent, with no driver opened and no session. The
 * report comes back beside what the transcript's own `initialize` answer says it should be.
 */
export async function replayHandshake(path: string, cleanups: Cleanups) {
  const { transcript, paths, bin, marks, status, record, stopped } = await replayPlace(path, cleanups)
  await mkdir(paths.dataDir, { recursive: true })
  const played = await playScenario({
    open: () => {
      throw new Error(`${path} has steps that need a session; replayTranscript plays those`)
    },
    probe: () => probeDefinition(record, paths),
    steps: transcript.header.steps,
    stopped,
  })
  if (!played.probe) throw new Error(`${path} has no launch test among its steps`)
  return {
    transcript,
    result: played.probe,
    ...handshakeReading(transcript, selectProfile(record).profile?.versionInMeta === true),
    status: readReplayStatus(status),
    bin,
    marks: await readdir(marks),
  }
}
