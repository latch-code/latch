import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, mkdir, open, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { redactSecrets, writeFileAtomic } from '@latch-code/core/node-kit'
import { z } from 'zod'
import { developmentEnvironment, HOST_ENV_NAMES, latchEnv } from '../src/env.ts'
import { CLI_PROGRAM, cliStopCommand, developmentProfile, PACKAGED, RELEASE } from '../src/distribution.ts'
import { processAlive, readHostState, unixRequest, verifyHostState, type HostInfo, type HostState } from '../src/host-state.ts'
import { settleDataHome } from '../src/data-home.ts'
import { resolveLatchPaths } from '../src/paths.ts'
import { readCodeBuild } from '../src/ui-build.ts'
import { ALLOW_UPGRADE, checkSharedData } from './shared-data.ts'

/** Variables that must never reach the Host or the shell: the shell finds the Host through host.json only. */
const DROPPED_ENV = ['LATCH_DESKTOP_URL', 'ELECTRON_RUN_AS_NODE']

/** Without it any same-user process can open an inspector in the running Host with SIGUSR1 (`process._debugProcess`). */
const HOST_NODE_ARGS = ['--disable-sigusr1']

/**
 * `<data>/desktop-launch.json`: how this launcher started the Host, so the desktop app can start the same Host again
 * after a crash (apps/desktop/src/lifecycle.cjs reads it and checks every field). It holds no secret: `launch` lists the
 * Node executable, extra Node arguments, start script, arguments and working directory, and is null when the Host took
 * settings from the environment that the desktop app, which runs without them, could not repeat.
 */
export const DESKTOP_LAUNCH_FILE = 'desktop-launch.json'
export interface DesktopLaunchRecord {
  version: 1
  pid: number
  hostId: string
  launch: { node: string; nodeArgs: string[]; script: string; args: string[]; cwd: string } | null
}
/**
 * Whether the environment carries Host settings (a model, its key, HTTPS, ports, paths) that only this launch has. The
 * data directory is not one: the launcher resolves it into an
 * argument. Other `LATCH_*` variables (a build's Go toolchain, the test runner's switches) are not Host settings.
 */
export function hostSettingsInEnvironment(env: NodeJS.ProcessEnv): boolean {
  return HOST_ENV_NAMES.some(name => name !== 'DATA_DIR' && latchEnv(env, name) !== undefined)
}

export function desktopLaunchOptions(argv: string[], cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env, home?: string) {
  const development = developmentProfile(argv)
  let directory: string | undefined
  const args: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === ALLOW_UPGRADE) continue
    if (arg !== '--data-dir' && !arg.startsWith('--data-dir=')) {
      args.push(arg)
      continue
    }
    if (directory !== undefined) throw new Error('--data-dir may only be specified once')
    directory = arg === '--data-dir' ? argv[++index] : arg.slice('--data-dir='.length)
    if (!directory || directory.startsWith('--')) throw new Error('--data-dir requires a value')
  }
  const paths = resolveLatchPaths({ dataDir: directory === undefined ? undefined : resolve(cwd, directory), env, cwd, development, home })
  const dataDir = resolve(cwd, paths.dataDir)
  const hostEnv: NodeJS.ProcessEnv = development ? developmentEnvironment(env) : { ...env }
  for (const name of DROPPED_ENV) delete hostEnv[name]
  return {
    dataDir,
    desktopDataDir: paths.desktopDataDir,
    allowUpgrade: argv.includes(ALLOW_UPGRADE),
    /** Named by `--data-dir` or `LATCH_DATA_DIR`: such a directory is used where it is (data-home.ts). */
    dataDirExplicit: paths.dataDirSource === 'flag' || paths.dataDirSource === 'env',
    hostStatePath: join(dataDir, 'host.json'),
    args: ['--data-dir', dataDir, ...args],
    cwd,
    env: hostEnv,
    /** The desktop app may start this Host again after a crash: no Host settings come from the environment. */
    repeatable: !hostSettingsInEnvironment(hostEnv),
    warnings: paths.warnings,
  }
}

export type DesktopLaunchOptions = ReturnType<typeof desktopLaunchOptions>
export type DesktopHost = HostState & { info: HostInfo }

/** Only paths cross into the shell. Its Chromium profile also determines its single-instance lock. */
export function desktopShellArguments(codeRoot: string, hostStatePath: string, desktopDataDir?: string): string[] {
  const args = [join(codeRoot, 'apps', 'desktop', 'src', 'main.cjs'), `--latch-host-state=${hostStatePath}`]
  if (desktopDataDir) args.push(`--latch-user-data=${desktopDataDir}`)
  return args
}

/** host.json plus the socket checks of verifyHostState. There is no TCP or /health probing. */
export async function probeDesktopHost(dataDir: string, timeoutMs = 2_000, expectedPid?: number): Promise<DesktopHost | undefined> {
  try {
    const state = await readHostState(dataDir)
    if (!state || (expectedPid !== undefined && state.pid !== expectedPid)) return undefined
    const info = await verifyHostState(state, timeoutMs)
    return info ? { ...state, info } : undefined
  } catch {
    return undefined
  }
}

/**
 * Writes desktop-launch.json. The record is optional: when it cannot be written (a full disk, permissions) the Host this
 * launch started keeps running, and the returned notice says the desktop app will not start it again after a crash.
 */
async function recordLaunch(dataDir: string, record: DesktopLaunchRecord): Promise<string | undefined> {
  const path = join(dataDir, DESKTOP_LAUNCH_FILE)
  try {
    await writeFileAtomic(path, `${JSON.stringify(record)}\n`, { prefix: '.desktop-launch-' })
    return undefined
  } catch (error) {
    const reason = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '写入失败'
    return `无法写入 ${path}（${reason}）。Host 已启动，但它意外退出后桌面端不会自动重新启动它。`
  }
}

/** host.log is append-only, 0600, and never followed through a symlink. */
async function openHostLog(path: string) {
  const handle = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  await chmod(path, 0o600)
  return handle
}

/** How much of host.log a failed start reads back, and how many of its last lines it shows. */
const LOG_TAIL_BYTES = 16 * 1024
const LOG_TAIL_LINES = 20
const LOG_LINE_LIMIT = 300

/**
 * The last lines this launch's Host wrote to host.log (from `offset`, the file's size before it started): the Host wrote
 * them through its redaction, and they are redacted again here, without control or format characters.
 */
async function hostLogTail(path: string, offset: number): Promise<string[]> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const { size } = await handle.stat()
    const start = Math.max(offset, size - LOG_TAIL_BYTES)
    const bytes = Buffer.alloc(Math.max(0, size - start))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start)
    const lines = bytes.subarray(0, bytesRead).toString('utf8').split('\n')
    // A read that starts inside a line drops that part line.
    if (start > offset) lines.shift()
    return lines
      .map(line =>
        redactSecrets(line)
          .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
          .trimEnd()
          .slice(0, LOG_LINE_LIMIT),
      )
      .filter(line => line.trim() !== '')
      .slice(-LOG_TAIL_LINES)
  } catch {
    return []
  } finally {
    await handle?.close()
  }
}

/**
 * The built files a Host is started from: the start script, and beside the checkout's own `dist/start.js` the page it
 * serves. Returns the first one missing.
 */
async function missingBuild(script: string, withPage: boolean): Promise<string | undefined> {
  for (const path of [script, ...(withPage ? [join(dirname(script), 'web', 'index.html')] : [])]) {
    const found = await stat(path).then(
      info => info.isFile(),
      () => false,
    )
    if (!found) return path
  }
  return undefined
}

/** How often a start that is still waiting for its Host says so. */
const PROGRESS_EVERY_MS = 5_000

const launchRecordSchema = z
  .object({
    version: z.literal(1),
    pid: z.number().int().positive(),
    hostId: z.string(),
    launch: z
      .object({ script: z.string(), args: z.array(z.string()).optional() })
      .passthrough()
      .nullable(),
  })
  .strict()

async function readLaunchRecord(dataDir: string) {
  try {
    return launchRecordSchema.parse(JSON.parse(await readFile(join(dataDir, DESKTOP_LAUNCH_FILE), 'utf8')))
  } catch {
    return undefined
  }
}

/** One word for a POSIX shell: as it is when it holds nothing the shell reads, otherwise in single quotes. */
const shellWord = (value: string) => (/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`)

/** The command that stops the Host in `dataDir`, matching whether this launcher runs from an installed package or source. */
export function desktopStopCommand(dataDir?: string, packaged = PACKAGED): string {
  if (packaged || CLI_PROGRAM === 'latch') return dataDir ? `latch stop --data-dir ${shellWord(dataDir)}` : 'latch stop'
  return dataDir ? `pnpm stop -- --data-dir ${shellWord(dataDir)}` : cliStopCommand()
}

export const REBUILT_NOTICE = '检测到新的构建，已重启 Host。'
/** How long a Host asked to stop for a rebuild may take to exit (it ends its sessions' processes first). */
const STOP_TIMEOUT_MS = 30_000

/**
 * What to do with a running Host started from an older build than the one on disk: restart it (`stop`), or keep it and
 * say why in one line. Only a Host this launcher or the desktop app started from this checkout (desktop-launch.json
 * names its pid, hostId and script) with no work in progress is restarted, as the desktop app's own 「重启 Latch」 does.
 * A null launch has no script to compare, even when the new invocation also supplied environment settings.
 * A build mismatch is useful to report, but never authorizes stopping a Host from elsewhere.
 */
async function rebuildDecision(
  host: DesktopHost,
  options: DesktopLaunchOptions,
  script: string,
  record: Awaited<ReturnType<typeof readLaunchRecord>>,
): Promise<{ action: 'reuse' | 'other' | 'stop' } | { action: 'keep'; reason: string }> {
  const expectsDevelopment = !RELEASE
  if (host.info.devMode !== expectsDevelopment) return { action: 'other' }
  const build = await readCodeBuild(script, join(dirname(script), 'web'))
  if (!record || record.pid !== host.pid || record.hostId !== host.hostId || (record.launch && record.launch.script !== script))
    return { action: build && host.info.build === build ? 'reuse' : 'other' }
  if (build === undefined || host.info.build === build) return { action: 'reuse' }
  if (record.launch === null)
    return {
      action: 'keep',
      reason: PACKAGED
        ? `检测到新的构建，但这个 Host 的设置来自环境变量，未重启。请先运行 ${desktopStopCommand(options.dataDir)}，再重新打开 Latch。`
        : `检测到新的构建，但这个 Host 的设置来自环境变量，未重启。请先运行 ${desktopStopCommand(options.dataDir)}，再带上这些环境变量，在终端中直接运行 pnpm desktop。`,
    }
  const activity = host.info.activity ?? { running: host.info.activeSessions, waiting: 0 }
  if (activity.running + activity.waiting > 0)
    return { action: 'keep', reason: '检测到新的构建，但有会话正在运行或等待审批，未重启 Host；结束后在 Latch 中点「重启 Latch」。' }
  if (host.info.activity?.backgroundTasks)
    return { action: 'keep', reason: '检测到新的构建，但有会话仍在后台工作，未重启 Host；结束后在 Latch 中点「重启 Latch」。' }
  if (host.info.terminals || host.info.restartBlocked)
    return { action: 'keep', reason: '检测到新的构建，但还有终端、排队消息或未完成的操作。请关闭终端或等操作完成后重新启动。' }
  return { action: 'stop' }
}

function runningLoopbackPort(host: { loopbackOrigin?: string; info?: Pick<HostInfo, 'loopbackOrigin'> }): string | undefined {
  const origin = host.info?.loopbackOrigin ?? host.loopbackOrigin
  if (!origin) return undefined
  try {
    return new URL(origin).port || undefined
  } catch {
    return undefined
  }
}

/**
 * Whether `--port` in `args` is already satisfied by a reused Host: `--port 0` asks for any automatic port (including
 * `startPackagedHost`'s internal bootstrap default), and a fixed port is satisfied when the running Host already
 * listens on that exact loopback port. Multiple or malformed `--port` flags stay unsatisfied so they are reported.
 */
function portSatisfiedOnReuse(
  args: readonly string[],
  host: { loopbackOrigin?: string; info?: Pick<HostInfo, 'loopbackOrigin'> },
): boolean {
  let requested: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    let value: string | undefined
    if (arg === '--port') {
      value = args[index + 1]
      if (value === undefined || value.startsWith('--')) return false
      index++
    } else if (arg.startsWith('--port=')) {
      value = arg.slice('--port='.length)
    } else {
      continue
    }
    if (requested !== undefined) return false
    if (!/^(?:0|[1-9]\d{0,4})$/u.test(value) || Number(value) > 65535) return false
    requested = value
  }
  if (requested === undefined || requested === '0') return true
  return runningLoopbackPort(host) === requested
}

/**
 * What of this launch a reused Host does not take: the names of its own flags (never their values, which may be paths
 * or names the person typed), and whether Host settings came from the environment. Nothing when the running Host was
 * started by this launcher with exactly these arguments (desktop-launch.json names its pid, hostId and arguments), or
 * when the only flags are profile selection (`--dev`) and an already-satisfied `--port` (such as automatic `--port 0`).
 */
export function ignoredLaunch(
  record: { pid: number; hostId: string; launch: { args?: string[] | undefined } | null } | undefined,
  host: Pick<DesktopHost, 'pid' | 'hostId'> & { loopbackOrigin?: string; info?: Pick<HostInfo, 'loopbackOrigin'> },
  options: Pick<DesktopLaunchOptions, 'args' | 'repeatable'>,
): { flags: string[]; environment: boolean } | undefined {
  // --dev already selected this Host's data directory and the shell's profile, even on reuse.
  const own = options.args.slice(2).filter(arg => arg !== '--dev')
  const same =
    record !== undefined
    && record.pid === host.pid
    && record.hostId === host.hostId
    && record.launch?.args !== undefined
    && record.launch.args.length === options.args.length
    && record.launch.args.every((arg, index) => arg === options.args[index])
  const ignorePort = !same && portSatisfiedOnReuse(own, host)
  const flags = same
    ? []
    : [
        ...new Set(
          own
            .filter(arg => /^--[a-z]/u.test(arg))
            .map(arg => arg.split('=', 1)[0]!)
            .filter(flag => !(ignorePort && flag === '--port')),
        ),
      ]
  const environment = !options.repeatable
  return flags.length || environment ? { flags, environment } : undefined
}

/** The one line a reused Host's launcher prints about what it did not apply. */
export function reuseNotice(dataDir: string, ignored: { flags: string[]; environment: boolean }, packaged = PACKAGED): string {
  const parts = [
    ...(ignored.flags.length ? [`这次传的 ${ignored.flags.join('、')} 没有应用`] : []),
    ...(ignored.environment ? ['环境变量里的 Host 设置没有应用'] : []),
  ]
  return `复用已在运行的 Latch 服务（${dataDir}），${parts.join('，')}。要改启动配置，请先运行 ${desktopStopCommand(dataDir, packaged)} 停止这个 Latch 服务，或换一个 --data-dir。`
}

/** Announces a restart, then SIGTERM to the Host just verified over host.sock, and waits for it to exit; never SIGKILL. */
async function stopForRebuild(host: DesktopHost, timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
  const checked = await verifyHostState(host)
  if (!checked || checked.build !== host.info.build || checked.devMode !== host.info.devMode)
    throw new Error('运行中的 Host 已变化或无法核对，没有重启。请重新启动 Latch。')
  const { running = 0, waiting = 0, backgroundTasks = 0 } = checked.activity ?? {}
  if (checked.activeSessions || running || waiting || backgroundTasks || checked.terminals || checked.restartBlocked)
    throw new Error('Host 有新的工作，未重启。请等它完成后再试。')
  await unixRequest(host.socketPath, '/link/api/host/state', { method: 'POST', body: { state: 'stopping', reason: 'restart' } }).catch(
    () => undefined,
  )
  try {
    process.kill(host.pid, 'SIGTERM')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
  const deadline = Date.now() + timeoutMs
  while (processAlive(host.pid)) {
    if (Date.now() > deadline)
      throw new Error(`旧的 Host（PID ${host.pid}）没有在 ${Math.round(timeoutMs / 1000)} 秒内停止，请查看 host.log 后重试。`)
    await delay(100)
  }
}

/** The same launch against another data directory: where the Host's data is after its one-time move (data-home.ts). */
function atDataDir(options: DesktopLaunchOptions, dataDir: string): DesktopLaunchOptions {
  const at = options.args.indexOf('--data-dir')
  return {
    ...options,
    dataDir,
    hostStatePath: join(dataDir, 'host.json'),
    args: options.args.map((arg, index) => (index === at + 1 ? dataDir : arg)),
  }
}

export async function ensureDesktopHost(
  requested: DesktopLaunchOptions,
  startup: {
    script?: string
    nodeArgs?: string[]
    timeoutMs?: number
    stopTimeoutMs?: number
    home?: string
    /** Called when a Host starts (0) and every few seconds while it has not answered yet, with the time waited. */
    onProgress?: (elapsedMs: number) => void
  } = {},
): Promise<DesktopHost & { reused: boolean; hostStatePath: string; notice?: string }> {
  let options = requested
  let existing = await probeDesktopHost(options.dataDir)
  let movedNote: string | undefined
  // A default location that has not moved yet is moved before anything is created, never shadowed by an empty one.
  // Only with no Host running there: one that answers is reused where it is.
  const settle = async () => {
    const home = await settleDataHome({
      dataDir: options.dataDir,
      explicit: options.dataDirExplicit,
      env: options.env,
      ...(startup.home ? { home: startup.home } : {}),
    })
    movedNote = home.note
    if (home.dataDir !== options.dataDir) options = atDataDir(options, home.dataDir)
  }
  if (!existing) {
    const asked = options.dataDir
    await settle()
    if (options.dataDir !== asked) existing = await probeDesktopHost(options.dataDir)
  }
  const script = startup.script ?? resolve(options.cwd, 'dist/start.js')
  let restarted = false
  if (existing) {
    const record = await readLaunchRecord(options.dataDir)
    const decision = await rebuildDecision(existing, options, script, record)
    if (decision.action !== 'stop') {
      const ignored = ignoredLaunch(record, existing, options)
      const reuse = ignored ? reuseNotice(options.dataDir, ignored) : undefined
      const otherBuild = !PACKAGED && decision.action === 'other'
      const origin = otherBuild
        ? `正在复用${existing.info.devMode ? '另一构建的' : '正式版'} Host，当前仓库的 Host 没有启动。${options.desktopDataDir ? '切换前请先退出原窗口并停止开发服务。' : '如需同时运行，请用 pnpm desktop:dev。'}`
        : undefined
      if (ignored || otherBuild) {
        const report = (includeBuild: boolean) =>
          unixRequest(existing.socketPath, '/link/api/host/state', {
            method: 'POST',
            body: {
              state: 'launch-ignored',
              flags: (ignored?.flags ?? []).filter(flag => /^--[a-z][a-z0-9-]{0,39}$/u.test(flag)).slice(0, 16),
              ...(ignored?.environment ? { environment: true } : {}),
              ...(includeBuild ? { otherBuild: true } : {}),
            },
          }).catch(() => undefined)
        // An older Host's strict report schema can still accept the flag names.
        if ((await report(otherBuild))?.status === 400 && otherBuild && ignored) await report(false)
      }
      const notice = [movedNote, origin, decision.action === 'keep' ? decision.reason : undefined, reuse].filter(Boolean).join('\n')
      return { ...existing, reused: true, hostStatePath: options.hostStatePath, ...(notice ? { notice } : {}) }
    }
  }
  // Before a Host is stopped for a rebuild or one is started: a checkout that has not been built cannot start one.
  const missing = await missingBuild(script, startup.script === undefined)
  if (missing) throw new Error(`找不到 ${missing}，请先运行 pnpm build。`)
  const format = await checkSharedData(options.dataDir, options.allowUpgrade)
  if (existing) {
    await stopForRebuild(existing, startup.stopTimeoutMs)
    restarted = true
    // The Host that was running from the old place has stopped: this is the start that moves it.
    await settle()
  }
  await mkdir(options.dataDir, { recursive: true, mode: 0o700 })
  const logPath = join(options.dataDir, 'host.log')
  const log = await openHostLog(logPath)
  // What this launch's Host writes starts here: earlier launches' lines are not its own.
  const logStart = await log.stat().then(
    info => info.size,
    () => undefined,
  )
  // A one-time choice must never be replayed by desktop-launch.json for a subsequent format change.
  const onceArgs = format === 'ask' ? [ALLOW_UPGRADE] : []
  const child = spawn(process.execPath, [...HOST_NODE_ARGS, ...(startup.nodeArgs ?? []), script, ...options.args, ...onceArgs], {
    cwd: options.cwd,
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
    env: options.env,
  })
  try {
    await once(child, 'spawn')
    child.unref()
  } finally {
    await log.close()
  }
  // Startup may build the macOS confirmation helper on first run, so allow more than a plain boot.
  const began = Date.now()
  const deadline = began + (startup.timeoutMs ?? 60_000)
  let toldAt = began
  startup.onProgress?.(0)
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (Date.now() - toldAt >= PROGRESS_EVERY_MS) {
      toldAt = Date.now()
      startup.onProgress?.(toldAt - began)
    }
    const state = await probeDesktopHost(options.dataDir, Math.max(1, Math.min(2_000, deadline - Date.now())), child.pid)
    if (state) {
      const record: DesktopLaunchRecord = {
        version: 1,
        pid: state.pid,
        hostId: state.hostId,
        launch: options.repeatable
          ? { node: process.execPath, nodeArgs: [...(startup.nodeArgs ?? [])], script, args: options.args, cwd: options.cwd }
          : null,
      }
      const notice = [movedNote, restarted ? REBUILT_NOTICE : undefined, await recordLaunch(options.dataDir, record)]
        .filter(Boolean)
        .join('\n')
      return { ...state, reused: false, hostStatePath: options.hostStatePath, ...(notice ? { notice } : {}) }
    }
    await delay(100)
  }
  // Only the process created by this launch may be stopped on startup failure.
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  const tail = logStart === undefined ? [] : await hostLogTail(logPath, logStart)
  throw new Error(
    [
      `Latch 服务启动失败，请查看 ${logPath}`,
      ...(tail.length > 0 ? [`host.log 最后 ${tail.length} 行：`, ...tail.map(line => `  ${line}`)] : []),
    ].join('\n'),
  )
}

/** The shell's environment: no Host settings (`LATCH_*`), model keys or debugging hooks. */
export function desktopShellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (/^LATCH_/u.test(name) || name === 'NODE_OPTIONS' || DROPPED_ENV.includes(name)) continue
    result[name] = value
  }
  return result
}
