import { existsSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { HarnessPlugin } from '@latch-code/sdk'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { loadLoginShell, personCommandDirectories, personPathDirectories, resolveCommand } from '@latch-code/harness-acp'
import { detectPresetCommands, LATCH_VERSION, startServer, type TlsListenerOptions } from '../src/server.ts'
import {
  acquireDataDirLock,
  processAlive,
  readHostState,
  readRecordedPid,
  removeHostState,
  verifyHostState,
  writeHostState,
} from '../src/host-state.ts'
import { developmentEnvironment, latchEnv } from '../src/env.ts'
import { COMPUTER_APP } from '../src/mcp-computer.ts'
import { openInDeviceHub, spawnSimctl, xcrunDevicectl, xcrunSimctl } from '../src/simulators.ts'
import { attachSimulatorHelper } from '../src/simulator-live.ts'
import { settleDataHome } from '../src/data-home.ts'
import { latchCodeRoot, resolveLatchPaths } from '../src/paths.ts'
import { legacyDefaultPaths } from '../src/legacy-defaults.ts'
import { presenceHelperPath } from '../src/presence.ts'
import { buildHomeHelper } from './build-home.ts'
import { buildPresenceHelper } from './presence-helper.ts'
import { loadPluginPackage } from '../src/plugin-packages.ts'
import { devPlugin, watchPluginPackage, type DevPlugin } from '../src/plugin-dev-reload.ts'
import { createShutdown } from './shutdown.ts'
import { cleanupPluginGenerations } from './cleanup-plugin-generations.ts'
import { readCodeBuild } from '../src/ui-build.ts'
import { CLI_COMMAND, PACKAGED, cliStopCommand, developmentProfile } from '../src/distribution.ts'
import { recordHostFormat } from '../src/data-format.ts'
import { ALLOW_UPGRADE, checkSharedData } from './shared-data.ts'

const PLAINTEXT_REMOVED = '明文局域网接入已移除：请提供 --tls-cert、--tls-key 和 --public-origin（例如用 tailscale cert 生成的证书）。'
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

const SHUTDOWN_DEADLINE_MS = 20_000
/** How long a stop waits for a start still going on: the desktop app starts another Host 10 s after ending a slow one. */
const STARTUP_STOP_MS = 5_000

function ignoreBenignPipe(stream: NodeJS.WriteStream): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return
    // Re-throwing here would recurse into stderr; best-effort ignore after reporting is impossible.
  })
}
ignoreBenignPipe(process.stdout)
ignoreBenignPipe(process.stderr)

function formatFatal(error: unknown): string {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
  return redactKnownSecrets(text)
}

process.on('unhandledRejection', reason => {
  // Log and keep serving instead of abruptly terminating the Host on a stray background rejection.
  console.error(`[Latch] 未处理的异步错误：${formatFatal(reason)}`)
})

/** Set once there is a Host to close, even one still starting. */
let activeShutdown: (() => Promise<void>) | undefined
let stopRequested = false
let fatalHandled = false
const ending = () => stopRequested || fatalHandled
/** The Host that host.json names, once it does. */
let announced: { dataDir: string; instanceId: string } | undefined

/**
 * A stop someone asked for removes host.json. A Host that ends on its own error leaves it naming a dead process, as any
 * crash does: that is how the desktop app knows to start the Host again.
 */
async function forgetHost(): Promise<void> {
  if (announced && (stopRequested || !fatalHandled)) await removeHostState(announced.dataDir, announced.instanceId)
}

process.on('uncaughtException', error => {
  if (fatalHandled) return
  fatalHandled = true
  console.error(`[Latch] 致命异常，准备停止 Host：${formatFatal(error)}`)
  const forceExit = setTimeout(() => process.exit(1), 5_000)
  forceExit.unref()
  if (activeShutdown) {
    void activeShutdown().finally(() => {
      clearTimeout(forceExit)
      process.exit(1)
    })
  } else {
    clearTimeout(forceExit)
    process.exit(1)
  }
})

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    stopRequested = true
    // Nothing runs yet, and the 'exit' handler gives the data-dir lock back.
    if (!activeShutdown) process.exit(0)
    // Bound shutdown so a stuck driver or subsystem cannot leave the Host wedged past desktop's stop window.
    const deadline = setTimeout(() => {
      console.error(`[Latch] 停止超时（${SHUTDOWN_DEADLINE_MS / 1000}s），强制清理退出`)
      void forgetHost()
        .catch(() => {})
        .finally(() => process.exit(1))
    }, SHUTDOWN_DEADLINE_MS)
    deadline.unref()
    void activeShutdown().then(
      () => {
        clearTimeout(deadline)
        process.exit(0)
      },
      error => {
        clearTimeout(deadline)
        console.error(redactKnownSecrets(String(error)))
        process.exit(1)
      },
    )
  })
}

class StartupError extends Error {}

// Taken as the process starts, from the files it loaded: a rebuild later changes what is on disk, not this.
// A bundle run outside a checkout has no code root, and so no build to report; it must still start.
const codeBuild = (() => {
  try {
    return readCodeBuild(fileURLToPath(import.meta.url), resolve(latchCodeRoot(), 'dist/web'))
  } catch {
    return Promise.resolve(undefined)
  }
})()
const argv = process.argv.slice(2)
const env = argv.includes('--dev') ? developmentEnvironment(process.env) : process.env

/** `--name value` or `--name=value`; a flag given twice is refused rather than guessed. */
function option(name: string): string | undefined {
  let found: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    let value: string | undefined
    if (arg === name) {
      value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new StartupError(`${name} 需要一个值`)
      index++
    } else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1)
    else continue
    if (found !== undefined) throw new StartupError(`${name} 只能指定一次`)
    found = value
  }
  return found
}

function addresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .flatMap(entry => (entry && !entry.internal ? [entry.address] : []))
}

function firstPrivateIPv4(): string {
  const found = addresses().find(address => isIP(address) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(address))
  if (!found) throw new StartupError('未发现局域网 IPv4 地址，请用 --tls-host 指定 HTTPS 监听地址')
  return found
}

function firstTailnetAddress(): string {
  const found = addresses().find(address => {
    const [a, b] = address.split('.').map(Number)
    return isIP(address) === 4 && a === 100 && b !== undefined && b >= 64 && b <= 127
  })
  if (!found) throw new StartupError('未发现 Tailscale 地址（100.64.0.0/10），请确认 Tailscale 已连接，或用 --tls-host 指定')
  return found
}

/** `host:port` with an explicit port, for the process-local egress allowlist. */
function egressEntry(baseURL: string): string | undefined {
  try {
    const url = new URL(baseURL)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return `${url.hostname.toLowerCase()}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`
  } catch {
    return undefined
  }
}

/** Do not build a development binary when this directory only accepts a release, or has confirmation off. */
function skipDevelopmentHelper(dataDir: string): boolean {
  try {
    const presence = JSON.parse(readFileSync(join(dataDir, 'policy.json'), 'utf8'))?.presence
    return presence?.backend === 'none' || presence?.mode === 'identity'
  } catch {
    return false
  }
}

const ALL_INTERFACES = new Set(['0.0.0.0', '[::]'])

/**
 * The exact address handed to listen(): an IP literal without brackets, IPv6 in canonical form and an IPv4-mapped
 * address as plain IPv4, so the listener class sees the address it is ('::ffff:100.64.0.1' is a Tailscale address).
 * Host names and every spelling of "all interfaces" ('[::]', '::0', '0', '::ffff:0.0.0.0', …) are refused.
 */
function bindAddress(value: string): string {
  const literal = value.replace(/^\[|\]$/gu, '')
  const family = isIP(literal)
  let canonical: string | undefined
  try {
    canonical = family === 0 ? undefined : new URL(`http://${family === 6 ? `[${literal}]` : literal}/`).hostname
  } catch {
    canonical = undefined
  }
  if (canonical === undefined) {
    if (literal === '0' || /^[0.]+$/u.test(literal)) throw new StartupError('请使用具体网卡地址，不要绑定所有接口')
    throw new StartupError('HTTPS 监听地址必须是本机网卡的 IP 地址，不能是主机名')
  }
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/u.exec(canonical)
  if (mapped) {
    const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)]
    canonical = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
  }
  if (ALL_INTERFACES.has(canonical)) throw new StartupError('请使用具体网卡地址，不要绑定所有接口')
  return canonical.replace(/^\[|\]$/gu, '')
}

function tlsOptions(): TlsListenerOptions | undefined {
  const certPath = option('--tls-cert') ?? latchEnv(env, 'TLS_CERT')
  const keyPath = option('--tls-key') ?? latchEnv(env, 'TLS_KEY')
  const publicOrigin = option('--public-origin') ?? latchEnv(env, 'PUBLIC_ORIGIN')
  const legacyHost = option('--host')
  const lan = argv.includes('--lan')
  const tailnet = argv.includes('--tailnet')
  let host = option('--tls-host') ?? latchEnv(env, 'TLS_HOST')
  const remote = lan || tailnet || host !== undefined || (legacyHost !== undefined && !LOOPBACK.has(legacyHost))
  const material = [certPath, keyPath, publicOrigin].filter(Boolean).length
  if (!remote && material === 0) return undefined
  if (material !== 3) throw new StartupError(PLAINTEXT_REMOVED)
  if (lan) host = firstPrivateIPv4()
  if (tailnet) host = firstTailnetAddress()
  if (legacyHost !== undefined && !LOOPBACK.has(legacyHost)) host ??= legacyHost
  if (host === undefined) {
    const originHost = new URL(publicOrigin!).hostname.replace(/^\[|\]$/gu, '')
    if (!isIP(originHost)) throw new StartupError('请用 --tls-host、--lan 或 --tailnet 指定 HTTPS 监听地址')
    host = originHost
  }
  const port = Number(option('--tls-port') ?? latchEnv(env, 'TLS_PORT') ?? '4318')
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new StartupError('HTTPS 端口无效')
  return { host: bindAddress(host), port, certPath: resolve(certPath!), keyPath: resolve(keyPath!), publicOrigin: publicOrigin! }
}

/**
 * A Host can run here without holding the lock: one from the previous build, which takes none and writes a host.json
 * this build cannot parse, so the pid it records decides (as for latch and stop); or one whose lock was removed by
 * hand, found through host.json and host.sock.
 */
async function refuseHostWithoutLock(dataDir: string): Promise<void> {
  const path = join(dataDir, 'host.json')
  const state = await readHostState(dataDir)
  if (state) {
    if (await verifyHostState(state))
      throw new StartupError(
        `这个数据目录已有 Host 在运行（进程 ${state.pid}）。请先停止它（${cliStopCommand()}），或使用其他 --data-dir。`,
      )
    return
  }
  const recorded = await readRecordedPid(dataDir)
  if (!recorded.present) return
  if (recorded.pid === undefined)
    throw new StartupError(`无法识别 ${path}，不能确认没有其他 Host 在运行。确认没有 Host 在运行后删除该文件再重试。`)
  if (processAlive(recorded.pid)) {
    throw new StartupError(
      `${path} 记录的进程 ${recorded.pid} 仍在运行，可能是旧版本的 Host。请先在它的终端中停止它（Ctrl+C），或使用其他 --data-dir；如果确认没有 Host 在运行，删除该文件后重试。`,
    )
  }
}

async function main(): Promise<void> {
  const development = developmentProfile(argv)
  const resolved = resolveLatchPaths({
    dataDir: option('--data-dir'),
    workspace: option('--workspace'),
    env,
    cwd: process.cwd(),
    development,
  })
  if (resolved.workspaceError) throw new StartupError(resolved.workspaceError)
  // The default data location moved to ~/.latch/host: a start moves the old directory there once, before the lock and
  // before anything is created at either place.
  const dataHome = await settleDataHome({
    dataDir: resolved.dataDir,
    explicit: resolved.dataDirSource === 'flag' || resolved.dataDirSource === 'env',
    env,
  })
  const paths = {
    ...resolved,
    dataDir: dataHome.dataDir,
    warnings: dataHome.note ? [...resolved.warnings, dataHome.note] : resolved.warnings,
  }
  const tls = tlsOptions()
  const nativeHost = option('--native-host'),
    nativePortText = option('--native-port')
  if (nativePortText !== undefined && nativeHost === undefined) throw new StartupError('--native-port 需要 --native-host')
  const nativePort = Number(nativePortText ?? '4319')
  if (!Number.isInteger(nativePort) || nativePort < 0 || nativePort > 65535) throw new StartupError('原生连接端口无效')
  const native = nativeHost === undefined ? undefined : { host: bindAddress(nativeHost), port: nativePort }
  const port = Number(option('--port') ?? latchEnv(env, 'PORT') ?? (development ? '0' : '4317'))
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new StartupError('端口无效')
  // Held from before the first read of the data dir until exit, so offline CLI commands and a second start see this
  // Host even while startServer runs and host.json does not exist yet.
  const lock = await acquireDataDirLock(paths.dataDir, 'host')
  process.on('exit', () => lock.releaseSync())
  await refuseHostWithoutLock(paths.dataDir)
  const format = await checkSharedData(paths.dataDir, argv.includes(ALLOW_UPGRADE))
  await cleanupPluginGenerations(paths.dataDir)
  const plugins: HarnessPlugin[] = []
  // `--plugin-watch`: each --plugin package directory is read as `latch-plugin check` reads it and reloaded on change.
  const pluginWatch = argv.includes('--plugin-watch')
  if (pluginWatch && PACKAGED) throw new StartupError('--plugin-watch 只用于从源码运行的开发 Host')
  const watched: Array<{ directory: string; plugin: DevPlugin }> = []
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== '--plugin') continue
    const path = argv[++index]
    if (!path || path.startsWith('--')) throw new StartupError('--plugin 需要本地插件包目录或模块路径')
    if (!pluginWatch) {
      plugins.push(await loadPluginPackage(path))
      continue
    }
    const directory = resolve(path)
    if (!(await stat(directory).catch(() => undefined))?.isDirectory()) throw new StartupError(`--plugin-watch 只监视插件包目录：${path}`)
    const plugin = await devPlugin(directory)
    watched.push({ directory, plugin })
    plugins.push(plugin)
  }
  if (pluginWatch && !watched.length) throw new StartupError('--plugin-watch 需要至少一个 --plugin 插件包目录')
  const codeRoot = latchCodeRoot()
  const legacy = development ? {} : await legacyDefaultPaths(paths, homedir(), codeRoot, Boolean(latchEnv(env, 'WORKTREES_DIR')))
  if (!PACKAGED && process.platform === 'darwin' && !existsSync(presenceHelperPath(codeRoot)) && !skipDevelopmentHelper(paths.dataDir)) {
    const built = await buildPresenceHelper({ codeRoot, log: (text: string) => console.error(redactKnownSecrets(text)) })
    if (!built.built) console.error(redactKnownSecrets(built.message))
  }
  const egressAllow: string[] = []
  const baseURL = latchEnv(env, 'BASE_URL')
  const baseEntry = baseURL ? egressEntry(baseURL) : undefined
  if (baseEntry) {
    egressAllow.push(baseEntry)
    console.error(`[Latch] 已允许 Host 访问 LATCH_BASE_URL 指定的 ${baseEntry}`)
  }
  // A start directory the Host chose gets a folder per Agent session; one the owner named is used as it is.
  const sessionFolders = paths.workspaceSource === 'default' || paths.workspaceSource === 'legacy-data'
  const demo = argv.includes('--demo')
  const providerId = option('--provider')
  const harnessId = option('--harness')
  const model = latchEnv(env, 'MODEL')
  // Before the Host listens, because a launch fingerprint holds the path found through it.
  // The SSH installer marks each release. A user service started from it no longer has the SSH session's environment.
  await loadLoginShell({
    ssh:
      process.platform === 'linux'
      && Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || existsSync(join(codeRoot, '.latch-package'))),
  })
  const build = await codeBuild
  const starting = startServer({
    dataDir: paths.dataDir,
    workspaceRoot: paths.workspaceRoot,
    ...(development ? { developmentProfile: true, worktreesDir: paths.worktreesDir } : {}),
    ...(legacy.workspaceRoot ? { legacyWorkspaceRoot: legacy.workspaceRoot } : {}),
    ...(legacy.worktreesDir ? { legacyWorktreesDir: legacy.worktreesDir } : {}),
    sessionFolders,
    generalHomeMigration: process.platform === 'darwin',
    ...(!PACKAGED && process.platform === 'darwin' ? { buildGeneralHomeHelper: () => buildHomeHelper(codeRoot) } : {}),
    ...(process.platform === 'darwin' && paths.dataDirSource !== 'flag' && paths.dataDirSource !== 'env'
      ? { generalHomeBase: join(homedir(), '.latch') }
      : {}),
    detectPreset: detectPresetCommands,
    loginPrograms: resolveCommand,
    // Each Agent's GitHub connection runs the person's own gh through the login shell (github-read.ts).
    githubCli: {},
    // DeepSeek Harness's DeepSeek balance, read with its own key from this home (cli-quota.ts).
    cliQuota: { home: homedir() },
    cliUsage: { home: homedir() },
    // Whether a newer release of a found Harness is out: npm or Homebrew, and Claude's update channel (harness-updates.ts).
    harnessUpdates: { home: homedir() },
    // Official ACP Agent Registry on-demand sync (`GET /link/api/acp-registry?refresh=1`, `acp-registry.ts`).
    acpRegistry: { enabled: true },
    // Plugin Git sources with SSH addresses, read with the person's own ssh and ~/.ssh/config (plugin-git-source.ts): the
    // agent the Host was given (macOS's own, for a Dock launch) and the login shell's PATH, for a ProxyCommand's tools.
    pluginGitSsh: {
      program: '/usr/bin/ssh',
      env: {
        PATH: personPathDirectories().join(delimiter),
        ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
      },
    },
    // CLI stores read through each session's own environment: Claude Code's (claude-store.ts), pi's session files and
    // project trust (pi-store.ts), goose's, DeepSeek Harness's and Qwen Code's (cli-stores.ts): for 接入已有会话, real
    // deletion, settings, the permission panel and guarding what a session opened again would do.
    cliStore: { home: homedir() },
    // The person's own switch for diagnosing a Harness: redacted protocol traces of its processes (docs/HARNESSES.md).
    ...(latchEnv(env, 'HARNESS_TRACE') === '1' ? { harnessTrace: true } : {}),
    // 「操控这台 Mac」 looks for Cua Driver at its one place, on macOS only.
    ...(process.platform === 'darwin'
      ? {
          computerDriver: { app: COMPUTER_APP },
          simulators: {
            run: xcrunSimctl,
            devicectl: xcrunDevicectl,
            spawn: spawnSimctl,
            openHub: openInDeviceHub,
            // The live picture from dist/native/latch-simulator, and input through the person's own idb_companion.
            live: attachSimulatorHelper,
            idb: {},
          },
          xcodeBridge: {},
        }
      : {}),
    commandDirectories: personCommandDirectories,
    pathDirectories: personPathDirectories,
    agentsDir: paths.agentsDir,
    uiDir: resolve(codeRoot, 'dist/web'),
    headless: argv.includes('--headless') || process.platform === 'linux',
    ...(build ? { codeBuild: build } : {}),
    port,
    demo,
    plugins,
    egressAllow,
    ...(tls ? { tls } : {}),
    ...(native ? { native } : {}),
    ...(providerId ? { providerId } : {}),
    ...(harnessId ? { harnessId } : {}),
    // The key from the environment is used in memory only; it never reaches the disk.
    ...(model
      ? {
          provider: {
            baseURL: baseURL ?? 'https://api.openai.com/v1',
            apiKey: latchEnv(env, 'API_KEY') ?? '',
            model,
          },
        }
      : {}),
  })
  let watchers: Array<{ close(): Promise<void> }> = []
  activeShutdown = createShutdown(async () => {
    try {
      const server = await Promise.race([starting, delay(STARTUP_STOP_MS)])
      if (!server) return console.error('[Latch] 启动还没有完成，不再等待，直接退出')
      await Promise.all(watchers.map(watcher => watcher.close()))
      await server.close()
    } finally {
      await forgetHost()
      await lock.release()
    }
  })
  const server = await starting
  // A stop that came meanwhile closes this Host: it is never announced.
  if (ending()) return
  if (format !== 'unchanged')
    await recordHostFormat(paths.dataDir).catch(() => console.error('没有记住本次数据格式，下次使用源码版时可能会再次询问。'))
  watchers = watched.map(({ directory, plugin }) =>
    watchPluginPackage({
      directory,
      current: plugin,
      replace: next => server.reloadPlugin(next),
      log: text => console.error(redactKnownSecrets(`[Latch] ${text}`)),
    }),
  )
  if (ending()) return
  announced = { dataDir: paths.dataDir, instanceId: server.instanceId }
  await writeHostState(paths.dataDir, {
    version: 2,
    pid: process.pid,
    hostId: server.hostId,
    instanceId: server.instanceId,
    socketPath: server.socketPath,
    loopbackOrigin: server.loopbackOrigin,
    tlsOrigin: server.tlsOrigin ?? null,
    startedAt: server.startedAt,
    dataDir: paths.dataDir,
  })
  console.log(`Latch ${LATCH_VERSION} · ${demo ? '演示模型 / 真实工具' : '模型服务'}`)
  if (server.uiMode === 'headless') {
    console.log(`模式：无界面 Host 服务（${server.loopbackOrigin}，请在 Mac 桌面端「设置 › 电脑」连接）`)
  } else {
    // Loopback enrollment takes an invitation: the desktop app opens one, or the CLI prints one to a terminal.
    console.log(
      `浏览器：${server.loopbackOrigin}/link/（新浏览器从 Latch 桌面端「在这台电脑的浏览器中打开」，或运行 ${CLI_COMMAND} device invite --loopback）`,
    )
  }
  console.log(`默认文件夹：${paths.workspaceRoot}`)
  if (sessionFolders) console.log('不在项目中的 Agent 会话各自使用默认文件夹中新建的一个文件夹。')
  console.log(
    server.tlsOrigin
      ? `手机接入：${server.tlsOrigin}/link/（在电脑上的 Latch 桌面端生成配对二维码）`
      : '手机接入需要 HTTPS：用 --tls-cert、--tls-key 和 --public-origin 启动。',
  )
  for (const warning of paths.warnings) console.log(warning)
}

try {
  await main()
} catch (error) {
  console.error(redactKnownSecrets(error instanceof Error ? error.message : String(error)))
  process.exit(1)
}
