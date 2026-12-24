import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { promisify } from 'node:util'
import QRCode from 'qrcode'
import {
  escapeSecurityText,
  HOST_API_VERSION,
  LISTENER_LABELS,
  SCOPE_LABELS,
  type CustomizationReceipt,
  type CustomizationView,
  type Device,
  type DeviceScope,
  type InvitationView,
  type RemoteBrowseResult,
  type RemoteHarnessEntry,
  type RemoteHostDoctorIssue,
  type RemoteHostDoctorReport,
  type RemoteHostLogsResult,
  type RemoteHostStartOutcome,
  type RemoteHostStopOutcome,
  type RemoteProviderSummary,
  type RemoteRestartOutcome,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { BLOCKING_UNITS, canonicalJson, sha256Hex, redactKnownSecrets, redactSecrets } from '@latch-code/core/node-kit'
import { AuditLog, readLatestAuditRecord, verifyAuditFile, type AuditActor } from '../src/audit.ts'
import { RELAY_USAGE, RelayCliError, runRelayCommand } from './latch-relay.ts'
import { createOfflineTicket } from '../src/auth.ts'
import { CustomizationStore } from '../src/customization.ts'
import { addressOf, HostConfig, keyScopeOf, keyScopeText, originOf, type ProviderRecord, type WorkspaceRecord } from '../src/config.ts'
import { createEgressInspector } from '../src/egress.ts'
import { isPresetKeyOrigin, addressesConfirmedBefore } from '../src/providers.ts'
import {
  acquireDataDirLock,
  processAlive,
  readHostState,
  readDataDirLock,
  readRecordedPid,
  unixRequest,
  verifyHostState,
  type DataDirLock,
  type HostInfo,
  type HostState,
} from '../src/host-state.ts'
import { developmentEnvironment, latchEnv } from '../src/env.ts'
import { loadOrCreateHostIdentity } from '../src/identity.ts'
import {
  PROJECT_FOLDER_LIMIT,
  canonicalPath,
  checkProjectFolders,
  isPrintableText,
  latchCodeRoot,
  resolveDataDirectory,
  resolveLatchPaths,
  type LatchPaths,
  runtimeDirPath,
} from '../src/paths.ts'
import { parsePolicyFile, PolicyStore, presencePin, type Policy } from '../src/policy.ts'
import { foldersHash, newProject, planFolders } from '../src/projects.ts'
import { readProjectContext } from '../src/project-context.ts'
import {
  buildPreview,
  CONFIRMATION_LIFETIME_MS,
  createPresenceBackend,
  presenceHelperPath,
  presenceReason,
  PRESENCE_ACTIONS,
  verifyPresenceIdentity,
  type PendingCliConfirmation,
  type PresenceBackend,
  type PresencePolicy,
} from '../src/presence.ts'
import { isLatchTerminal } from '../src/terminal/environment.ts'
import type { Blocker, HostHealth, LoopDelay, LoopStall, StallTotals } from '../src/loop-health.ts'
import {
  TRAFFIC_KINDS,
  type ResponseTimes,
  type TailTraffic,
  type TrafficCount,
  type TrafficKind,
  type TrafficSummary,
} from '../src/traffic.ts'
import { CLI_PROGRAM, PACKAGED, cliStopCommand, developmentProfile } from '../src/distribution.ts'
import { readCodeBuild } from '../src/ui-build.ts'
import { runStop } from './stop-core.ts'
import { readHostFormat } from '../src/data-format.ts'
import { ALLOW_UPGRADE, checkSharedData } from './shared-data.ts'
import { releasePresenceIdentity } from '../src/presence-identity.ts'

export interface CliIO {
  stdout: { write(text: string): unknown; isTTY?: boolean }
  stderr: { write(text: string): unknown }
  /** Whether stdin is a terminal someone types into: only then can a question be answered. */
  stdin: { isTTY?: boolean }
  /** Reads one secret line: without echo on a terminal, else the whole of stdin. */
  readSecret(prompt: string): Promise<string>
  /** Asks a yes/no question on an interactive terminal; absent elsewhere. */
  confirm?(prompt: string): Promise<boolean>
  /** Reads one visible line typed on the terminal; asked only when `stdin.isTTY`. */
  readLine(prompt: string): Promise<string>
  env: NodeJS.ProcessEnv
  cwd: string
  /** HOME for the person's own files (~/.latch/relays); `os.homedir()` when absent. */
  home?: string
  program?: 'latch' | 'pnpm latch'
  /** Runs a Node entry of this checkout with the CLI's own hardening flags and terminal; tests replace it. */
  runEntry?(file: string, args: string[]): Promise<number>
}

class CliError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

/**
 * Why a pairing link or an offline code may not be shown here. A Latch terminal keeps its output in memory, and
 * 「加入对话」 can pass it to a model; a code rendered as a QR would pass the redaction.
 */
function codeRefusal(io: CliIO, what: '配对链接' | '离线连接码'): string | undefined {
  if (isLatchTerminal(io.env)) return `Latch 终端的输出可能被加入对话，${what}不在这里显示；请使用 --code-file <路径>`
  // A pane keeps the environment of the terminal that started the multiplexer, so it may be attached from a Latch terminal unmarked.
  if (io.env.TMUX !== undefined || io.env.STY !== undefined || io.env.ZELLIJ !== undefined)
    return `终端复用器的窗格可能显示在 Latch 终端里，${what}不在这里显示；请使用 --code-file <路径>`
  if (!io.stdout.isTTY) return `${what}只输出到终端；非交互环境请使用 --code-file <路径>`
  return undefined
}

const run = promisify(execFile)
const CLI_ACTOR: AuditActor = { listener: 'cli', via: 'cli' }
const STATUS_LABELS: Record<Device['status'], string> = {
  active: '正常',
  review: '待复核（仅查看）',
  revoked: '已撤销',
  'legacy-pending': '需重新确认',
}
const SCOPES = new Set<string>(Object.keys(SCOPE_LABELS))
const RUNNING = `Host 正在运行，请先停止（${cliStopCommand()}）`
const PROJECT_RUNNING = 'Host 正在运行。请在 Latch 桌面端添加，或先停止 Host。'
const PROJECT_REMOVE_RUNNING = 'Host 正在运行。请在 Latch 的「设置 → 项目」中移除，或先停止 Host。'
const OFFLINE_WARNING = '离线连接依赖本机此刻没有恶意的同用户进程。只在无法使用本机确认时使用。'
const UNPINNED = '本机确认组件尚未记录。请先在这台电脑上打开一次 Latch，或停止 Host 后重试。'
/**
 * What a loopback link offers unless --scopes says otherwise: what the desktop app's own link offers (apps/desktop/src/proxy.cjs),
 * and, with no desktop app to raise it later, 「管理此 Host」 too. The confirmation warns when that is asked for.
 */
const BROWSER_SCOPES: readonly DeviceScope[] = ['view', 'run', 'approve:standard', 'approve:elevated', 'admin']

const COMMANDS = `  version                                  查看 Latch 版本
  status [--json]                          查看本机 Host 状态
  stop [--force]                           停止已核对身份的 Host；忙时需要 --force
  host serve [--foreground|--daemon] [--port <端口>] [--headless] [--json]
                                           以服务端模式运行本机 Host（默认前台运行；Linux 默认无界面模式）
  host start [--daemon|--foreground] [--port <端口>] [--json]
                                           启动本机 Host（默认后台等待就绪；--foreground 供 systemd 前台托管）
  host stop [--force] [--json]             停止运行中的 Host（与 stop 相同，支持 --json）
  host restart [--force] [--json]          平滑重启运行中的 Host；有活跃会话时需要 --force
  host doctor [--json]                     检查运行环境、数据目录权限、systemd 常驻、Harness 与服务健康度
  host logs [--lines <行数>] [--json]      读取脱敏后的近期 host.log 日志（默认 80 行，最多 300 行）
  fs browse [--path <目录>] [--show-hidden] [--json]
                                           列出本机目录（Host 运行中）
  device list [--json]                     列出已连接的设备（Host 运行中）
  device revoke <设备 ID>                   撤销设备（Host 运行中）
  device invite [--loopback] [--ssh [--public-key <SPKI>]] [--scopes view,run,...] [--code-file <路径>]
                                           生成手机配对二维码（Host 运行中，需要 HTTPS 入口）；
                                           --loopback 生成这台电脑上浏览器用的一次性链接，
                                           未给 --scopes 时可申请到「管理此 Host」；
                                           --ssh 生成供桌面端经 SSH 配对的一次性链接（须配合 --code-file）
  confirm [--wait] [--deny]                在交互终端核对并批准或拒绝当前等待的本机确认（Linux Host 运行中）
  device enroll --offline [--code-file <路径>]
                                           生成桌面端用的一次性离线连接码（Host 已停止）
  harness list [--recheck] [--json]        列出官方预设与已保存的 Harness 状态（Host 运行中）
  harness enable <预设 ID> [--json]         启用 PATH 上已安装的官方预设 Harness（Host 运行中）
  harness disable <Harness ID> [--json]    停用已保存的 Harness（Host 运行中）
  provider list [--json]                   列出模型服务摘要，不含密钥（Host 运行中）
  provider add --stdin-json [--json]       从标准输入读取配置并添加模型服务（Host 运行中）
  provider set-key <服务 ID> [--expect-url <服务地址>]
                                           从标准输入读取并保存模型服务密钥（Host 运行中或已停止）
  provider remove <服务 ID> [--json]        移除模型服务（Host 运行中）
  provider confirm <服务 ID> [--expect-url <服务地址>]
                                           列出并确认模型服务的地址，本机或局域网地址同时允许 Host 访问（Host 已停止）。
                                           在终端上输入 y 确认；非交互环境用 --expect-url 写出要确认的地址
  project list [--json]                    列出项目与其中的文件夹（Host 运行中或已停止）
  project path <项目 ID>                   输出可用项目的主目录（Host 运行中）
  project add <路径…> [--name <名称>] [--yes] [--json]
                                           用这些文件夹新建项目，第一个是主文件夹（Host 运行中或已停止）
  project add-folder <项目 ID> <路径…> [--yes] [--json]
                                           把文件夹加入项目（Host 运行中或已停止）
  project clone [--url <地址> --parent <目录> | --stdin-json] [--json]
                                           克隆仓库并登记为项目（Host 运行中）
  project remove <项目 ID> [--yes] [--json] 移除项目，文件夹中的文件不删除（Host 运行中或已停止）
  project remove-folder <项目 ID> <文件夹 ID> [--yes]
                                           从项目中移除一个文件夹（Host 已停止）
  项目命令沿用上次 Host 的默认文件夹；首次启动前需加 --workspace <默认文件夹>。
  presence status                          查看本机确认是否可用
  presence enable                          在 Linux 上启用命令行本机确认（Host 已停止）
  presence repin                           重新记录本机确认组件的签名（Host 已停止）
  presence test                            显示一次示例本机确认（人工检查）
  customization reset                      把外观恢复默认，历史保留（Host 运行中或已停止都可以）
  audit verify                             校验审计记录
  traffic [--json]                         Host 本次启动以来发出的字节数与帧大小分布（Host 运行中）
${RELAY_USAGE}  diagnostics --out <文件>                 导出诊断文件：版本、Harness 与插件状态、近期事件（不含日志原文），
                                           不含对话、文件内容与密钥；写入新建的 0600 文件，不覆盖（Host 运行中）
`

function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = []
  const flags = new Map<string, string | true>()
  const valued = new Set([
    '--data-dir',
    '--scopes',
    '--code-file',
    '--public-key',
    '--port',
    '--name',
    '--workspace',
    '--expect-url',
    '--expect-host',
    '--out',
    '--file',
    '--path',
    '--limit',
    '--lines',
    '--url',
    '--parent',
    '--expect-key',
    '--region',
    '--location',
    '--server',
    '--ssh-port',
    '--domain',
    '--ip',
    '--public-port',
    '--cert',
    '--key',
    '--acme-email',
    '--bundle',
  ])
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq < 0 ? arg : arg.slice(0, eq)
    if (flags.has(name)) throw new CliError(`${name} 只能指定一次`)
    if (!valued.has(name)) {
      if (eq >= 0) throw new CliError(`${name} 不接受值`)
      flags.set(name, true)
      continue
    }
    const value = eq < 0 ? argv[++index] : arg.slice(eq + 1)
    if (!value || value.startsWith('--')) throw new CliError(`${name} 需要一个值`)
    flags.set(name, value)
  }
  return { positional, flags }
}

function connectable(socketPath: string): Promise<boolean> {
  return new Promise(done => {
    const socket = connect(socketPath)
    const timer = setTimeout(() => {
      socket.destroy()
      done(false)
    }, 1_000)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      done(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      done(false)
    })
  })
}

async function hostMatchesInstalledBuild(info: HostInfo): Promise<boolean> {
  const root = latchCodeRoot()
  const build = await readCodeBuild(join(root, 'dist/start.js'), join(root, 'dist/web'))
  return build !== undefined && info.build === build
}

async function verifiedHost(dataDir: string): Promise<{ state: HostState; info: HostInfo } | undefined> {
  const state = await readHostState(dataDir)
  const info = state && (await verifyHostState(state))
  if (!state || !info) return undefined
  return { state, info }
}

async function compatibleHost(dataDir: string): Promise<{ state: HostState; info: HostInfo } | undefined> {
  const host = await verifiedHost(dataDir)
  if (host && PACKAGED && !(await hostMatchesInstalledBuild(host.info)))
    throw new CliError('运行中的 Host 与此 Latch 应用版本不一致，请重启 Latch 后重试。')
  return host
}

async function runningHost(dataDir: string): Promise<{ state: HostState; info: HostInfo }> {
  const host = await compatibleHost(dataDir)
  if (host) return host
  // Something still accepts connections on the recorded socket but did not answer as this Host in time: starting
  // another would not help. A record whose process is gone, or whose pid another program now has, accepts none.
  const recorded = await readHostState(dataDir)
  if (recorded && processAlive(recorded.pid) && (await connectable(recorded.socketPath)))
    throw new CliError(`Host 进程 ${recorded.pid} 仍在运行，但没有应答，可能正忙。请稍后重试。`)
  throw new CliError(`没有可确认的运行中 Host（${dataDir}）。请先启动 Host。`)
}

/**
 * A live process recorded in host.json, or anything answering on its socket, counts as a running Host. A host.json this
 * build cannot read proves nothing, so only a recorded pid that is gone lets the command go ahead.
 */
async function refuseRunningHost(dataDir: string, running = RUNNING): Promise<void> {
  const state = await readHostState(dataDir)
  if (state) {
    if (processAlive(state.pid) || (await connectable(state.socketPath))) throw new CliError(running)
    return
  }
  const recorded = await readRecordedPid(dataDir)
  if (!recorded.present) return
  if (recorded.pid === undefined)
    throw new CliError(`无法识别 ${join(dataDir, 'host.json')}，不能确认 Host 已停止。确认没有 Host 在运行后删除该文件再重试。`)
  if (processAlive(recorded.pid)) throw new CliError(running)
}

/**
 * Offline commands hold the data-dir lock for their whole run, so no Host can start underneath them, and refuse while a
 * Host holds it (including before it has written host.json). A Host that runs without the lock is still found through
 * host.json: by its pid and socket, or, in the previous build's format, by the pid it records.
 */
async function lockStopped(dataDir: string, running = RUNNING): Promise<DataDirLock> {
  let lock: DataDirLock
  try {
    lock = await acquireDataDirLock(dataDir, 'cli')
  } catch (error) {
    // A Host holding the lock is running or starting; the command says what to do instead.
    if (running !== RUNNING && error instanceof AppError && error.code === 'data-dir-locked' && error.details?.role === 'host')
      throw new CliError(running)
    throw error
  }
  try {
    await refuseRunningHost(dataDir, running)
    await readHostFormat(dataDir)
  } catch (error) {
    await lock.release()
    throw error
  }
  return lock
}

const PLAIN_HTTP = '这个地址不使用 HTTPS，发给它的内容会以明文经过网络。'

/** A policy.json from before confirmed addresses gets the addresses already confirmed first, exactly as the Host would. */
async function openPolicy(dataDir: string, audit: AuditLog, config: HostConfig): Promise<PolicyStore> {
  const policy = await PolicyStore.open({ dataDir, audit })
  if (policy.needsAddressMigration)
    await policy.migrateConfirmedAddresses(addressesConfirmedBefore(config.providers(), policy.get().hostEgressAllow), CLI_ACTOR)
  return policy
}

/**
 * What confirming a model-service address offline adds, worked out before anything is written so the terminal can show
 * it first: the address (origin and path), and for a local or private address its allow-list entry.
 */
interface OfflinePlan {
  /** The service's base URL, normalized (ASCII: punycode host, percent-encoded path). */
  baseURL: string
  origin: string
  /** The origin and path that is confirmed (`addressOf`). */
  address: string
  preset: boolean
  /** What confirming adds; empty when the address is confirmed and has the allowance it needs. */
  added: { address?: string; egress?: string }
  /** Why the address needs an allowance: it is on this computer, or elsewhere on a local or private network. */
  where?: 'this-computer' | 'network'
  /** Plain HTTP to somewhere other than this computer. */
  plain: boolean
}

/** Reads only: the policy is not touched until the plan was shown and approved (`applyOffline`). */
async function planOffline(policy: PolicyStore, baseURL: string): Promise<OfflinePlan> {
  const origin = originOf(baseURL)
  const shown = { baseURL: new URL(baseURL).href, origin, address: addressOf(baseURL) }
  if (isPresetKeyOrigin(origin)) return { ...shown, preset: true, added: {}, plain: false }
  const need = await createEgressInspector()(baseURL)
  if (need.allowance === 'never') throw new CliError(`Host 从不访问 ${need.target}（云元数据地址），不能确认这个地址`)
  const where =
    need.allowance !== 'needed' ? undefined : need.reason === 'loopback' || need.reason === 'local-interface' ? 'this-computer' : 'network'
  const current = policy.get()
  const added = {
    ...((current.confirmedAddresses ?? []).includes(shown.address) ? {} : { address: shown.address }),
    ...(need.allowance === 'needed' && !current.hostEgressAllow.includes(need.target) ? { egress: need.target } : {}),
  }
  return { ...shown, preset: false, added, ...(where ? { where } : {}), plain: origin.startsWith('http://') && where !== 'this-computer' }
}

const adds = (plan: OfflinePlan) => Boolean(plan.added.address || plan.added.egress)

/**
 * The facts being confirmed, as the confirmation window on macOS lists them: the terminal is the trusted display for an
 * offline confirmation. The service's name was typed on some admin device, so it is escaped like any security text.
 */
function offlinePreview(record: Pick<ProviderRecord, 'id' | 'name'>, plan: OfflinePlan): string[] {
  return [
    `将确认模型服务「${escapeSecurityText(record.name)}」（${record.id}）的地址：`,
    `  地址：${plan.baseURL}`,
    `  确认的范围：${plan.address}（只有这个源与路径；同一源下的其他路径要另行确认）`,
    ...(plan.added.egress
      ? [`  出站许可：允许 Host 访问 ${plan.added.egress}（${plan.where === 'this-computer' ? '这台电脑上的地址' : '局域网或私网地址'}）`]
      : []),
    ...(plan.plain ? [`  注意：${PLAIN_HTTP}`] : []),
    '确认后，Latch 内置会把对话内容发往这个地址。只在你自己添加了这个服务、并认得这个地址时确认。',
  ]
}

/**
 * The approval an offline confirmation needs: `--expect-url` naming exactly this address (origin and path), or, on a
 * terminal, an explicit y (`ask`; typing a key at a prompt that names the address counts for set-key). Without either
 * nothing is written: piped input is not someone who read the address.
 */
async function approveOffline(io: CliIO, expected: string | true | undefined, plan: OfflinePlan, ask: boolean): Promise<void> {
  if (typeof expected === 'string') {
    let given: string
    try {
      given = addressOf(expected)
    } catch {
      throw new CliError('--expect-url 不是有效的 HTTP(S) 地址，没有修改任何设置')
    }
    if (given !== plan.address) throw new CliError(`--expect-url 与模型服务的地址不一致（服务的地址是 ${plan.address}），没有修改任何设置`)
    return
  }
  if (!io.stdin.isTTY)
    throw new CliError('非交互环境中不能确认地址：核对上面的地址后，加上 --expect-url <服务地址> 重新运行。没有修改任何设置')
  if (!ask) return
  const answer = (await io.readLine('确认以上地址？输入 y 确认，其他任意内容取消：')).trim().toLowerCase()
  if (answer !== 'y' && answer !== 'yes') throw new CliError('已取消，没有修改任何设置')
}

/** Writes exactly what was shown (never inspecting the address again) and returns what it added, for an undo. */
async function applyOffline(policy: PolicyStore, plan: OfflinePlan): Promise<OfflinePlan['added']> {
  const current = policy.get()
  const addresses = current.confirmedAddresses ?? []
  const added = {
    ...(plan.added.address && !addresses.includes(plan.added.address) ? { address: plan.added.address } : {}),
    ...(plan.added.egress && !current.hostEgressAllow.includes(plan.added.egress) ? { egress: plan.added.egress } : {}),
  }
  if (added.address || added.egress) {
    const next = structuredClone(current)
    if (added.address) next.confirmedAddresses = [...addresses, added.address]
    if (added.egress) next.hostEgressAllow = [...current.hostEgressAllow, added.egress]
    await policy.update(next, CLI_ACTOR, 'offline')
  }
  return added
}

/** Takes back what `applyOffline` added, after the save it was for failed. Removing never waits for the audit log. */
async function undoOffline(policy: PolicyStore, added: OfflinePlan['added']): Promise<void> {
  if (!added.address && !added.egress) return
  const latest = policy.get()
  const lowered = structuredClone(latest)
  if (added.address) lowered.confirmedAddresses = (latest.confirmedAddresses ?? []).filter(item => item !== added.address)
  if (added.egress) lowered.hostEgressAllow = latest.hostEgressAllow.filter(item => item !== added.egress)
  await policy.update(lowered, CLI_ACTOR, 'none').catch(() => {})
}

/** Plans the address of `baseURL`, with the policy open only to read it (and for the one-time upgrade). */
async function planFor(dataDir: string, config: HostConfig, baseURL: string): Promise<OfflinePlan> {
  const audit = await AuditLog.open(join(dataDir, 'audit'))
  try {
    return await planOffline(await openPolicy(dataDir, audit, config), baseURL)
  } finally {
    await audit.close()
  }
}

async function api(state: HostState, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await unixRequest(state.socketPath, `/link/api/${path}`, {
    method,
    ...(body === undefined ? {} : { body }),
    timeoutMs: 10_000,
  })
  if (response.status >= 200 && response.status < 300) return response.body
  const message =
    typeof response.body === 'object' && response.body !== null && 'message' in response.body
      ? String(response.body.message)
      : `HTTP ${response.status}`
  const failure = response.body
  const code = failure && typeof failure === 'object' && 'error' in failure && typeof failure.error === 'string' ? failure.error : undefined
  throw new CliError(message, code, response.status)
}

function retryCustomizationReset<T>(send: () => Promise<T>): Promise<T> {
  return send().catch(error => {
    if ((error instanceof AppError || error instanceof CliError) && error.status !== 408 && error.code !== 'customization-write-unknown')
      throw error
    return send()
  })
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

async function samePath(path: string, handle: FileHandle): Promise<boolean> {
  const [opened, current] = await Promise.all([handle.stat(), lstat(path).catch(() => undefined)])
  return current !== undefined && current.isFile() && current.dev === opened.dev && current.ino === opened.ino
}

interface SecretFile {
  write(text: string): Promise<void>
  /** Removes the file if nothing was written; a no-op after write. */
  discard(): Promise<void>
}

/**
 * The directory a secret file goes into: owned by this user (or by root with the sticky bit, like /tmp), not writable by
 * others without the sticky bit, and on macOS without access-control entries, which could let another user add, swap or
 * read the file whatever its mode (entries inherited from the directory are applied the moment the file is created).
 */
async function privateDirectory(shown: string): Promise<{ path: string; dev: number; ino: number }> {
  let path: string
  try {
    path = await realpath(shown)
  } catch {
    throw new CliError(`无法访问目录 ${shown}`)
  }
  const info = await lstat(path)
  if (!info.isDirectory()) throw new CliError(`${shown} 不是目录`)
  const sticky = (info.mode & 0o1000) !== 0
  const uid = process.getuid?.()
  if (uid !== undefined && info.uid !== uid && !(info.uid === 0 && sticky))
    throw new CliError(`${shown} 不属于当前用户，请把文件写到你自己的目录`)
  if ((info.mode & 0o022) !== 0 && !sticky) throw new CliError(`${shown} 其他用户也能写入，请把文件写到只有你能写入的目录`)
  if (process.platform === 'darwin') {
    // Listed as '.', so the directory name cannot add lines of its own; every line after the first is an entry.
    const listing = await run('/bin/ls', ['-led', '.'], { cwd: path, env: {} }).catch(() => {
      throw new CliError(`无法读取 ${shown} 的访问控制列表`)
    })
    if (
      listing.stdout
        .split('\n')
        .slice(1)
        .some(line => line.trim())
    ) {
      throw new CliError(
        `${shown} 带有访问控制列表（ACL），其他用户可能借此读取或替换文件。macOS 的个人文件夹默认带有这类设置；请把文件写到没有 ACL 的目录，例如用 mktemp -d 新建的目录`,
      )
    }
  }
  return { path, dev: info.dev, ino: info.ino }
}

/**
 * Creates the file a secret goes to, before the secret exists, so a refused path wastes no code. The file is new (no
 * existing file, symlink or hard link is reused or followed), 0600, and lives in a directory that privateDirectory
 * accepted and that was not swapped while the file was created.
 */
async function createSecretFile(path: string): Promise<SecretFile> {
  const directory = await privateDirectory(dirname(path))
  const target = join(directory.path, basename(path))
  let handle: FileHandle
  try {
    handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if (codeOf(error) === 'EEXIST' || codeOf(error) === 'ELOOP')
      throw new CliError(`${path} 已存在。为避免覆盖其他文件，请先删除它或换一个新路径`)
    throw error
  }
  let pending = true
  const discard = async () => {
    if (!pending) return
    pending = false
    const ours = await samePath(target, handle)
    await handle.close()
    if (ours) await unlink(target).catch(() => {})
  }
  try {
    const after = await lstat(directory.path).catch(() => undefined)
    if (!after || after.dev !== directory.dev || after.ino !== directory.ino || !(await samePath(target, handle)))
      throw new CliError(`${path} 在写入前被替换，已停止`)
    await handle.chmod(0o600)
  } catch (error) {
    await discard()
    throw error
  }
  return {
    discard,
    async write(text) {
      try {
        if (!(await samePath(target, handle))) throw new CliError(`${path} 在写入前被替换，已停止`)
        await handle.writeFile(text + '\n')
        await handle.sync()
      } catch (error) {
        await discard()
        throw error
      }
      pending = false
      await handle.close()
    },
  }
}

/**
 * The policy exactly as the running Host last wrote it, for reading only. Pinning the helper from here would append to
 * the audit log and rewrite policy.json behind the Host's back and fork the audit chain, so it is refused.
 */
async function readOnlyPolicy(dataDir: string): Promise<PresencePolicy> {
  let policy: Policy
  try {
    const parsed = parsePolicyFile(JSON.parse(await readFile(join(dataDir, 'policy.json'), 'utf8')))
    if (!parsed.success) throw parsed.error
    policy = parsed.data
  } catch {
    throw new CliError('无法读取安全策略文件 policy.json')
  }
  const pinned = await readLatestAuditRecord(join(dataDir, 'audit', 'audit.jsonl'), ['presence.helper.identity-pinned'])
  const pin = presencePin(policy.presence, pinned)
  return {
    get: () => structuredClone(policy),
    pinHelperCdhash: () => Promise.reject(new CliError(UNPINNED)),
    presencePin: async () => pin,
    pinHelperIdentity: hash => (pin.mode === 'identity' && pin.hash === hash ? Promise.resolve() : Promise.reject(new CliError(UNPINNED))),
  }
}

async function presenceTest(backend: PresenceBackend, hostId: () => Promise<string>, out: (text: string) => void): Promise<void> {
  const availability = await backend.availability()
  if (availability.status !== 'available') throw new CliError(`本机确认不可用：${availability.message}`)
  if (availability.backend === 'cli') {
    out('命令行确认可用：Host 运行期间发起确认后，在交互终端运行 latch confirm 即可核对并批准或拒绝。')
    return
  }
  if (availability.installedHelper) out('本次检查使用已安装的正式版确认组件。')
  const { preview, previewHash, hashDisplay } = buildPreview({
    hostId: await hostId(),
    action: 'device.enroll',
    now: Date.now(),
    requester: { deviceName: '示例设备', listener: 'cli', remoteAddress: '命令行' },
    // Nothing is enrolled either way.
    subject: { form: 'device.enroll-named', slots: { device: '示例设备（只是检查）' } },
    lines: [{ label: '设备名称', value: '示例设备（只是检查）' }],
    warnings: ['这是一次人工检查，确认或拒绝都不会改变任何设置。'],
  })
  out(`系统提示应显示：${preview.reason}`)
  const outcome = await backend.confirm({
    preview,
    previewHash,
    hashDisplay,
    requireBiometric: true,
    signal: AbortSignal.timeout(CONFIRMATION_LIFETIME_MS),
  })
  out(`结果：${outcome.result}${'method' in outcome ? `（${outcome.method}）` : ''}`)
  if (outcome.result === 'error' && outcome.message) out(outcome.message)
}

function scopesFlag(value: string | true | undefined): DeviceScope[] | undefined {
  if (value === undefined) return undefined
  if (value === true) throw new CliError('--scopes 需要一个值')
  const scopes = value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
  for (const scope of scopes) if (!SCOPES.has(scope)) throw new CliError(`未知的权限：${scope}`)
  return scopes as DeviceScope[]
}

const TRAFFIC_LABELS: Record<TrafficKind, string> = {
  'task-state': '会话状态帧',
  'task-delta': '正文增量帧',
  'task-messages': '消息增量帧',
  'tasks-invalidated': '列表失效帧',
  refresh: '刷新帧',
  'host-state': 'Host 状态帧',
  'app.data': '插件数据帧',
  'app.updated': '插件页面更新帧',
  'agent-room.live': '房间实时进度帧',
  heartbeat: '心跳',
  snapshot: '快照响应',
  detail: '会话详情响应',
}
const SHOWN_SESSIONS = 10
const SHOWN_BLOCKERS = 10
const SHOWN_STALLS = 10

function bytesText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

/** A bucket bound, which is always a power of two: 256B, 1KiB, 4MiB. */
function boundText(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)}MiB`
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024}KiB`
  return `${bytes}B`
}

function timeText(iso: string): string {
  return iso.replace('T', ' ').slice(0, 19)
}

/** What a Host reports; one started from an older build has no health to report, or less of it. */
type TrafficReport = Omit<TrafficSummary, keyof HostHealth | 'kinds' | 'largest' | 'slowReads'>
  & Partial<Pick<TrafficSummary, Exclude<keyof HostHealth, 'loop'> | 'largest' | 'slowReads'>> & {
    kinds: Record<TrafficKind, TrafficCount & Partial<ResponseTimes>> & { detail: { tails?: TailTraffic } }
    loop?: LoopDelay & Partial<HostHealth['loop']>
  }

function delayText(loop: LoopDelay): string {
  return `p50 ${loop.p50Ms} ms，p99 ${loop.p99Ms} ms，最长 ${loop.maxMs} ms；达到 250 ms ${loop.delaysOver250Ms} 次，达到 1 秒 ${loop.delaysOver1000Ms} 次。`
}

const UNIT_LABELS = { chars: '字符', rows: '行', sessions: '个会话', schedules: '个定时任务' }

function unitsText(label: Blocker['label'], units: number | undefined): string {
  if (units === undefined) return '—'
  // A newer Host may know labels this command does not.
  const unit = (BLOCKING_UNITS as Partial<typeof BLOCKING_UNITS>)[label]
  return unit === 'bytes' ? bytesText(units) : unit ? `${units} ${UNIT_LABELS[unit]}` : String(units)
}

function responseText(
  name: string,
  { count, ms, maxMs, finished, finishedMs, finishedMaxMs }: TrafficReport['kinds']['snapshot'],
): string[] {
  if (ms === undefined || maxMs === undefined || !count) return []
  const sent = finished && finishedMs !== undefined ? `；发完平均 ${Math.round(finishedMs / finished)} ms，最长 ${finishedMaxMs} ms` : ''
  return [`${name}用时：平均 ${Math.round(ms / count)} ms，最长 ${maxMs} ms${sent}。`]
}

function tailText(tails: TailTraffic | undefined): string[] {
  if (!tails?.count) return []
  const { count, rows, bytesByRole: roles } = tails
  return [
    `会话尾部 ${count} 次：平均 ${Math.round(rows / count)} 行，最多 ${tails.maxRows} 行；最大一行 ${bytesText(tails.maxRowBytes)}，超过 64 KiB 的 ${tails.rowsOver64KiB} 行、超过 1 MiB 的 ${tails.rowsOver1MiB} 行；最新一轮最多 ${tails.newestTurnRows} 行、${bytesText(tails.newestTurnBytes)}，开头的用户消息最大 ${bytesText(tails.openerBytes)}；用户 ${bytesText(roles.user)}、回复 ${bytesText(roles.assistant)}、工具 ${bytesText(roles.tool)}、其他 ${bytesText(roles.other)}。`,
  ]
}

function stalledText(name: string, { count, lateMs, cpuMs, systemCpuMs, gcMs, labelledMs, ...uses }: StallTotals): string {
  return `${name} ${count} 次共 ${lateMs} ms，其间 CPU ${cpuMs} ms（内核 ${systemCpuMs} ms），GC ${gcMs} ms，有标签的工作 ${labelledMs} ms；主缺页 ${uses.majorFaults} 次，次缺页 ${uses.minorFaults} 次，被抢占 ${uses.involuntarySwitches} 次。`
}

/** Whether the Host was running at all in the stalls shown; nothing when it was, most of the time. */
function offCpuText(stalls: LoopStall[]): string[] {
  const sum = (key: 'lateMs' | 'cpuMs' | 'systemCpuMs' | 'majorFaults' | 'minorFaults' | 'involuntarySwitches') =>
    stalls.reduce((total, stall) => total + stall[key], 0)
  const lateMs = sum('lateMs')
  const cpuMs = sum('cpuMs')
  const systemCpuMs = sum('systemCpuMs')
  // Memory brought back in may be charged to the process as system time: then the CPU time is there, but not Latch's.
  if (cpuMs * 3 >= lateMs)
    return systemCpuMs * 2 >= cpuMs && lateMs > 0
      ? [
          `所列停顿共 ${Math.round(lateMs)} ms，CPU ${Math.round(cpuMs)} ms 中内核占 ${Math.round(systemCpuMs)} ms：大半时间是系统在为 Host 工作（缺页、换入内存或磁盘），不是 Latch 的代码在算，其间主缺页 ${sum('majorFaults')} 次、次缺页 ${sum('minorFaults')} 次。\n`,
        ]
      : []
  return [
    `所列停顿共 ${Math.round(lateMs)} ms，CPU 只用了 ${Math.round(cpuMs)} ms：大部分时间 Host 没有在 CPU 上运行（缺页、调度、等待磁盘或电脑睡眠），其间主缺页 ${sum('majorFaults')} 次、次缺页 ${sum('minorFaults')} 次、被抢占 ${sum('involuntarySwitches')} 次。\n`,
  ]
}

/** What held the event loop, and the sessions whose size may explain it. */
function blockingText({ blockers, brief, stalls, stalled, largest, kinds }: TrafficReport): string[] {
  const lines = [
    ...responseText('快照响应', kinds.snapshot),
    ...responseText('会话详情响应', kinds.detail),
    ...tailText(kinds.detail.tails),
  ]
  if (lines.length) lines.push('')
  if (blockers)
    lines.push(
      `占用事件循环的同步工作（单次 5 ms 以上，按总时间，最多 ${SHOWN_BLOCKERS} 项）`,
      blockers.length
        ? table([
            ['标签', '次数', '总计', '最长', '启动', '运行', '单次最大'],
            ...blockers
              .slice(0, SHOWN_BLOCKERS)
              .map(({ label, count, totalMs, maxMs, maxUnits, startup, serving }) => [
                label,
                String(count),
                `${totalMs} ms`,
                `${maxMs} ms`,
                `${startup.totalMs} ms`,
                `${serving.totalMs} ms`,
                unitsText(label, maxUnits),
              ]),
          ])
        : '（没有）\n',
    )
  if (brief?.length)
    lines.push(
      `单次不足 5 ms 的同步工作合计（按总时间，最多 ${SHOWN_BLOCKERS} 项）`,
      table([
        ['标签', '次数', '总计'],
        ...brief.slice(0, SHOWN_BLOCKERS).map(({ label, count, totalMs }) => [label, String(count), `${totalMs} ms`]),
      ]),
    )
  if (stalls)
    lines.push(
      ...(stalled
        ? [
            stalledText('停顿（250 ms 以上）', stalled),
            stalledText('  启动期间', stalled.startup),
            stalledText('  开始监听后', stalled.serving),
          ]
        : []),
      `最近的停顿（250 ms 以上，最多 ${SHOWN_STALLS} 次）`,
      stalls.length
        ? table([
            ['结束时间', '阶段', '迟到', 'CPU', '内核', '主缺页', 'GC', '未归因', '期间'],
            ...stalls
              .slice(-SHOWN_STALLS)
              .map(({ at, phase, lateMs, cpuMs, systemCpuMs, majorFaults, gcMs, during, unattributedMs }) => [
                timeText(at),
                phase === 'startup' ? '启动' : '运行',
                `${lateMs} ms`,
                `${cpuMs} ms`,
                `${systemCpuMs} ms`,
                String(majorFaults),
                `${gcMs} ms`,
                `${unattributedMs} ms`,
                during
                  .map(({ label, ms, units }) => `${label} ${ms} ms${units === undefined ? '' : `（${unitsText(label, units)}）`}`)
                  .join('、') || '—',
              ]),
          ])
        : '（没有）\n',
      ...offCpuText(stalls.slice(-SHOWN_STALLS)),
    )
  if (largest)
    lines.push(
      '最大的会话（按存储字节）',
      largest.length
        ? table([
            ['会话 ID', '字节', '消息行'],
            ...largest.map(session => [session.sessionId, bytesText(session.bytes), String(session.messages)]),
          ])
        : '（没有）\n',
    )
  return lines
}

function healthText({ loop, gc, machine, memory, slowReads }: TrafficReport): string[] {
  if (!loop || !memory) return []
  return [
    `事件循环延迟：${delayText(loop)}`,
    ...(loop.startup ? [`  启动期间：${delayText(loop.startup)}`] : []),
    ...(loop.serving ? [`  开始监听后：${delayText(loop.serving)}`] : []),
    ...(gc
      ? [
          `垃圾回收：新生代 ${gc.minor.count} 次共 ${gc.minor.totalMs} ms，最长 ${gc.minor.maxMs} ms；其他 ${gc.major.count} 次共 ${gc.major.totalMs} ms，最长 ${gc.major.maxMs} ms。`,
        ]
      : []),
    ...(machine ? [`系统负载：${machine.loadAverage.join('、')}（1、5、15 分钟），${machine.cpus} 个逻辑 CPU。`] : []),
    `内存：RSS ${bytesText(memory.rss)}，堆 ${bytesText(memory.heapUsed)} / ${bytesText(memory.heapTotal)}，外部 ${bytesText(memory.external)}（ArrayBuffer ${bytesText(memory.arrayBuffers)}）。`,
    `推送未等到的会话读取：${slowReads ?? 0} 次。`,
    '',
  ]
}

/** Numbers only: the summary holds counts, enums and opaque session IDs, never content or names. */
export function trafficReport(summary: TrafficReport): string {
  const bounds = summary.buckets.map(bound => `≤${boundText(bound)}`)
  const kinds = table([
    ['类别', '次数', '字节', '平均', ...bounds, '更大'],
    ...TRAFFIC_KINDS.map(kind => {
      const count = summary.kinds[kind]
      return [
        TRAFFIC_LABELS[kind],
        String(count.count),
        bytesText(count.bytes),
        count.count ? bytesText(Math.round(count.bytes / count.count)) : '—',
        ...count.histogram.map(String),
      ]
    }),
  ])
  const sessions = summary.sessions.slice(0, SHOWN_SESSIONS)
  const sessionTable = sessions.length
    ? table([
        ['会话 ID', '帧', '帧字节', '详情', '详情字节'],
        ...sessions.map(session => [
          session.sessionId,
          String(session.frames),
          bytesText(session.frameBytes),
          String(session.details),
          bytesText(session.detailBytes),
        ]),
      ])
    : '（没有）\n'
  const connectionTable = summary.connections.length
    ? table([
        ['连接', '入口', '状态', '打开时间', '帧', '字节', '心跳'],
        ...summary.connections.map(connection => [
          `#${connection.id}`,
          LISTENER_LABELS[connection.listener],
          connection.closedAt ? '已关闭' : '打开',
          timeText(connection.openedAt),
          String(connection.frames),
          bytesText(connection.bytes),
          String(connection.heartbeats),
        ]),
      ])
    : '（没有）\n'
  const more =
    summary.sessions.length > SHOWN_SESSIONS
      ? `（另有 ${summary.sessions.length - SHOWN_SESSIONS} 个会话未列出，用 --json 查看全部）\n`
      : ''
  return [
    `统计自 ${timeText(summary.since)}（UTC，Host 本次启动以来）到 ${timeText(summary.at)}。`,
    '计入事件流每帧的文本与快照、会话详情的响应体；不含 HTTP 头、分块编码与 TLS。',
    '',
    ...healthText(summary),
    ...blockingText(summary),
    kinds,
    `会话（按字节，最多 ${SHOWN_SESSIONS} 个）`,
    sessionTable + more,
    '事件流连接（打开的在前，之后是最近关闭的）',
    connectionTable,
  ].join('\n')
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map(row => [...row[column]!].reduce((width, char) => width + (char.charCodeAt(0) > 0x2e7f ? 2 : 1), 0))),
  )
  return (
    rows
      .map(row =>
        row
          .map((cell, column) => {
            const width = [...cell].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)
            return cell + ' '.repeat(Math.max(0, widths[column]! - width))
          })
          .join('  ')
          .trimEnd(),
      )
      .join('\n') + '\n'
  )
}

async function cdhashOf(path: string): Promise<string> {
  try {
    await run('/usr/bin/codesign', ['--verify', '--strict', path], { env: {} })
  } catch {
    throw new CliError(
      PACKAGED ? 'latch-presence 签名无效，请重新安装 Latch 应用' : 'latch-presence 签名无效，请重新运行 pnpm build:presence',
    )
  }
  const { stderr } = await run('/usr/bin/codesign', ['-dvvv', path], { env: {} }).catch((error: { stderr?: string }) => ({
    stderr: error.stderr ?? '',
  }))
  const match = /^CDHash=([0-9a-f]{40})$/mu.exec(stderr)
  if (!match) throw new CliError('无法读取 latch-presence 的 CDHash')
  return match[1]!
}

export async function runLatch(argv: string[], io: CliIO): Promise<number> {
  const program = io.program ?? CLI_PROGRAM
  const usage = `用法：${program} <命令> [--data-dir <目录>${program === 'latch' ? '' : ' | --dev'}]\n\n${COMMANDS}`
  const out = (text: string) => {
    io.stdout.write(text.endsWith('\n') ? text : text + '\n')
  }
  try {
    const { positional, flags } = parseArgs(argv)
    const [group, command, ...rest] = positional
    if ((!group && !flags.has('--version')) || flags.has('--help')) {
      out(usage)
      return flags.has('--help') || group ? 0 : 1
    }
    if ((group === 'version' && command === undefined) || flags.has('--version')) {
      const manifest = JSON.parse(await readFile(join(latchCodeRoot(), 'package.json'), 'utf8')) as { version?: unknown }
      if (typeof manifest.version !== 'string') throw new CliError('无法读取 Latch 版本')
      out(`Latch ${manifest.version}`)
      return 0
    }
    const dataDirFlag = flags.get('--data-dir')
    const development = developmentProfile(argv)
    if (development) io = { ...io, env: developmentEnvironment(io.env) }
    const { dataDir, dataDirSource } = resolveDataDirectory({
      development,
      ...(development && io.home ? { home: io.home } : {}),
      dataDir: typeof dataDirFlag === 'string' ? dataDirFlag : undefined,
      env: io.env,
      cwd: io.cwd,
      legacyRuntime: program !== 'latch',
    })
    const key = `${group} ${command ?? ''}`
    const allowUpgrade = async () =>
      (await checkSharedData(dataDir, flags.has(ALLOW_UPGRADE), async prompt => Boolean(io.stdin.isTTY && (await io.confirm?.(prompt)))))
      === 'ask'
    // A configured SSH alias may later resolve to a different machine. Check its running Host
    // before reading stdin or changing anything, including an explicitly requested restart.
    const expectedHost = flags.get('--expect-host')
    if (expectedHost !== undefined) {
      const mismatch = 'SSH 目标与已配对的 Host 不符。请核对 SSH 配置。'
      if (typeof expectedHost !== 'string' || !/^[a-z2-7]{52}$/u.test(expectedHost)) throw new CliError(mismatch)
      const running = await verifiedHost(dataDir)
      // Reconnecting a stopped Host must never create a fresh identity on a different machine.
      const actual =
        running?.info.hostId
        ?? (key === 'host start' || key === 'host serve' || key === 'host doctor' || key === 'host logs'
          ? (await loadOrCreateHostIdentity(dataDir, { existingOnly: true }).catch(() => undefined))?.hostId
          : undefined)
      if (actual !== expectedHost) throw new CliError(mismatch)
    }
    const port = flags.get('--port')
    if (
      (key === 'host start' || key === 'host serve' || key === 'host restart')
      && port !== undefined
      && (typeof port !== 'string' || !/^\d{1,5}$/u.test(port) || Number(port) > 65535)
    )
      throw new CliError('端口须为 0 到 65535 之间的整数。')

    if (group === 'stop' && command === undefined) {
      return await runStop(['--data-dir', dataDir, ...(flags.has('--force') ? ['--force'] : [])], {
        cwd: io.cwd,
        env: io.env,
        program,
        out,
        error: text => io.stderr.write(`${text}\n`),
      })
    }
    if (group === 'status' && command === undefined) {
      const state = await readHostState(dataDir)
      const info = state && (await verifyHostState(state))
      const lock = info ? undefined : await readDataDirLock(dataDir)
      const recorded = state || info ? undefined : await readRecordedPid(dataDir)
      const unknown =
        (state && processAlive(state.pid))
        || (lock && (!lock.holder || lock.held))
        || (recorded?.present && (recorded.pid === undefined || processAlive(recorded.pid)))
      const status = info ? 'running' : unknown ? 'unverified' : 'stopped'
      const needsRestart = Boolean(info && PACKAGED && !(await hostMatchesInstalledBuild(info)))
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      const uiMode = existsSync(join(latchCodeRoot(), 'dist/web/index.html')) ? 'bundled' : 'headless'
      out(
        flags.has('--json')
          ? JSON.stringify({
              status,
              dataDir,
              ...(info
                ? {
                    version: info.version,
                    apiVersion: HOST_API_VERSION,
                    uiMode,
                    timezone,
                    devMode: info.devMode,
                    ...(info.presence.installedHelper ? { installedHelper: true } : {}),
                    hostId: info.hostId,
                    loopbackPort: Number(new URL(info.loopbackOrigin).port),
                    pid: info.pid,
                    needsRestart,
                    ...(info.runtime ? { runtime: info.runtime } : {}),
                    ...(info.terminals !== undefined ? { terminals: info.terminals } : {}),
                  }
                : {}),
            })
          : status === 'running'
            ? `${info?.devMode ? '开发版' : '正式版'} Host 正在运行${needsRestart ? '；请重启 Latch 以使用新版本' : ''}（${dataDir}）。`
            : status === 'unverified'
              ? `无法核对 Host 的运行状态（${dataDir}）。`
              : `没有正在运行的 Host（${dataDir}）。`,
      )
      return status === 'unverified' ? 1 : 0
    }

    if (key === 'host serve' || key === 'host start') {
      const isServe = key === 'host serve'
      const foreground = flags.has('--foreground') || (isServe && !flags.has('--daemon'))
      if (flags.has('--foreground') && flags.has('--daemon')) {
        throw new CliError('--daemon 与 --foreground 不能同时使用')
      }
      const existing = await compatibleHost(dataDir)
      if (existing) {
        const result: RemoteHostStartOutcome = { status: 'already-running', pid: existing.info.pid }
        out(flags.has('--json') ? JSON.stringify(result) : `Host 已在运行（PID ${existing.info.pid}）。`)
        return 0
      }
      const workspaceFlag = flags.get('--workspace')
      const startOptions = {
        dataDir,
        development,
        allowUpgrade: await allowUpgrade(),
        ...(flags.has('--headless') ? { headless: true } : {}),
        ...(typeof port === 'string' ? { port } : {}),
        ...(typeof workspaceFlag === 'string' ? { workspace: resolve(io.cwd, workspaceFlag) } : {}),
        env: io.env,
        cwd: io.cwd,
      }
      if (foreground) {
        return await runHostForeground(startOptions)
      }
      const started = await startHostDaemon(startOptions)
      const result: RemoteHostStartOutcome = { status: 'started', pid: started.info.pid }
      out(flags.has('--json') ? JSON.stringify(result) : `Host 已在后台启动（PID ${started.info.pid}）。`)
      return 0
    }

    if (key === 'host stop') {
      const existing = await verifiedHost(dataDir)
      if (!existing) {
        const result: RemoteHostStopOutcome = { status: 'not-running' }
        out(flags.has('--json') ? JSON.stringify(result) : '没有正在运行的 Host。')
        return 0
      }
      const errors: string[] = []
      const code = await runStop(
        ['--data-dir', dataDir, ...(flags.has('--force') ? ['--force'] : [])],
        {
          cwd: io.cwd,
          env: io.env,
          program,
          out: () => {},
          error: text => {
            errors.push(text)
            if (!flags.has('--json')) io.stderr.write(`${text}\n`)
          },
        },
        existing.state.instanceId,
      )
      if (code === 0) {
        const result: RemoteHostStopOutcome = { status: 'stopped' }
        out(flags.has('--json') ? JSON.stringify(result) : '已停止 Host。')
        return 0
      }
      const result: RemoteHostStopOutcome = {
        status: 'failed',
        code: 'stop-failed',
        message: errors.join(' ').trim() || '未能停止当前运行中的 Host。',
      }
      if (flags.has('--json')) out(JSON.stringify(result))
      return 1
    }

    if (key === 'host doctor') {
      const report = await buildHostDoctorReport({ dataDir, dataDirSource, env: io.env })
      if (flags.has('--json')) {
        out(JSON.stringify(report))
        return 0
      }
      const lines = [
        `Latch ${report.version} (API v${report.apiVersion}, ${report.uiMode === 'headless' ? '无界面服务端' : '完整包'})`,
        `系统：${report.platform}/${report.arch} · Node ${report.nodeVersion} · 时区 ${report.timezone}`,
        `状态：${report.hostStatus === 'running' ? `运行中 (PID ${report.pid})` : report.hostStatus === 'stopped' ? '已停止' : '无法核对'}${report.needsRestart ? ' · 需重启以启用新版本' : ''}`,
        `数据目录：${report.dataDir}`,
      ]
      if (report.systemd) {
        lines.push(
          `systemd 用户服务：${report.systemd}${report.systemdLinger !== undefined ? `（linger: ${report.systemdLinger ? '已开启' : '未开启'}）` : ''}`,
        )
      }
      if (report.projectsCount !== undefined) {
        lines.push(
          `项目：${report.projectsCount} · Harness：${report.harnessesReady ?? 0}/${report.harnessesTotal ?? 0} 就绪 · 模型服务：${report.providersCount ?? 0}`,
        )
      }
      if (report.issues.length === 0) {
        lines.push('健康检查通过，未发现问题。')
      } else {
        lines.push('发现以下注意事项：')
        for (const issue of report.issues) {
          lines.push(`  [${issue.level === 'error' ? '错误' : '提示'}] ${issue.message}${issue.hint ? ` — ${issue.hint}` : ''}`)
        }
      }
      out(lines.join('\n'))
      return report.issues.some(issue => issue.level === 'error') ? 1 : 0
    }

    if (key === 'host logs') {
      const rawLines = flags.get('--lines')
      const count = typeof rawLines === 'string' ? Number(rawLines) : 80
      if (!Number.isInteger(count) || count < 1 || count > 300) {
        throw new CliError('--lines 须为 1 到 300 之间的整数')
      }
      const result = await readRedactedHostLogs(dataDir, count)
      if (flags.has('--json')) {
        out(JSON.stringify(result))
        return 0
      }
      if (result.lines.length === 0) {
        out('暂无 Host 日志。')
        return 0
      }
      out(result.lines.join('\n'))
      return 0
    }

    if (key === 'host restart') {
      const force = flags.has('--force')
      // Restart is the way out after a package upgrade. Only the socket-verified process can be stopped.
      const existing = await verifiedHost(dataDir)
      const workspaceFlag = flags.get('--workspace')
      let approved: boolean | undefined
      if (existing) {
        const running = existing.info.activity?.running ?? existing.info.activeSessions
        const waiting = existing.info.activity?.waiting ?? 0
        const terminals = existing.info.terminals ?? 0
        if (running + waiting + terminals > 0 && !force) {
          const busy: RemoteRestartOutcome = {
            status: 'busy',
            running,
            waiting,
            terminals,
            message: `当前有 ${running + waiting} 个活跃或待审批会话${terminals > 0 ? `、${terminals} 个活动终端` : ''}，未重启 Host。`,
          }
          if (flags.has('--json')) {
            out(JSON.stringify(busy))
            return 0
          }
          io.stderr.write(`${busy.message}\n`)
          return 1
        }
        if (existing.info.restartBlocked && !force) {
          const failed: RemoteRestartOutcome = {
            status: 'failed',
            code: 'host-busy',
            message: '还有未完成的操作或排队消息，未重启 Host。请稍后重试。',
          }
          if (flags.has('--json')) out(JSON.stringify(failed))
          else io.stderr.write(`${failed.message}\n`)
          return 1
        }
        approved = await allowUpgrade()
        if (process.platform === 'linux' && typeof port !== 'string' && typeof workspaceFlag !== 'string') {
          const systemdRestarted = await restartManagedSystemdHost({
            dataDirSource,
            previous: existing.info,
            env: io.env,
            force,
            readHost: async () => (await verifiedHost(dataDir))?.info,
          })
          if (systemdRestarted) {
            const result: RemoteRestartOutcome = { status: 'restarted', pid: systemdRestarted.pid }
            out(flags.has('--json') ? JSON.stringify(result) : `Host 已通过 systemd 重启（PID ${systemdRestarted.pid}）。`)
            return 0
          }
        }
        const stopCode = await runStop(
          ['--data-dir', dataDir, '--reason', 'restart', ...(force ? ['--force'] : [])],
          {
            cwd: io.cwd,
            env: io.env,
            program,
            out: () => {},
            error: text => io.stderr.write(`${text}\n`),
          },
          existing.state.instanceId,
        )
        if (stopCode !== 0) {
          const failed: RemoteRestartOutcome = { status: 'failed', code: 'stop-failed', message: '没能停止当前运行中的 Host' }
          if (flags.has('--json')) out(JSON.stringify(failed))
          return 1
        }
      }
      const restarted = await startHostDaemon({
        dataDir,
        development,
        allowUpgrade: approved ?? (await allowUpgrade()),
        ...(typeof port === 'string' ? { port } : existing ? { port: new URL(existing.info.loopbackOrigin).port } : {}),
        ...(typeof workspaceFlag === 'string' ? { workspace: resolve(io.cwd, workspaceFlag) } : {}),
        env: io.env,
        cwd: io.cwd,
      })
      const result: RemoteRestartOutcome = { status: 'restarted', pid: restarted.info.pid }
      out(flags.has('--json') ? JSON.stringify(result) : `Host 已重启（PID ${restarted.info.pid}）。`)
      return 0
    }

    if (key === 'fs browse') {
      const { state } = await runningHost(dataDir)
      let body: Record<string, unknown>
      if (flags.has('--stdin-json')) {
        body = await readStdinJsonObject(io)
      } else {
        const pathFlag = flags.get('--path')
        const limitFlag = flags.get('--limit')
        const limit = typeof limitFlag === 'string' ? Number(limitFlag) : undefined
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) {
          throw new CliError('--limit 必须为 1–1000 的整数')
        }
        body = {
          ...(typeof pathFlag === 'string' ? { path: pathFlag } : {}),
          ...(flags.has('--show-hidden') ? { showHidden: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }
      }
      const result = (await api(state, 'POST', 'cli/fs/browse', body)) as RemoteBrowseResult
      if (flags.has('--json') || flags.has('--stdin-json')) {
        out(JSON.stringify(result))
        return 0
      }
      out(result.path)
      for (const entry of result.entries) {
        out(`  ${entry.name}/${entry.isGitRepo ? ' [git]' : ''}${entry.projectId ? ` (${entry.projectId})` : ''}`)
      }
      return 0
    }

    if (key === 'harness list') {
      const { state } = await runningHost(dataDir)
      const query = flags.has('--recheck') ? '?recheck=1' : ''
      const { harnesses } = (await api(state, 'GET', `cli/harnesses${query}`)) as { harnesses: RemoteHarnessEntry[] }
      if (flags.has('--json')) {
        out(JSON.stringify(harnesses))
        return 0
      }
      out(table([['ID', '名称', '状态', '路径'], ...harnesses.map(item => [item.id, item.name, item.status, item.path ?? '—'])]))
      return 0
    }

    if (key === 'harness enable') {
      const { state } = await runningHost(dataDir)
      const body = flags.has('--stdin-json') ? await readStdinJsonObject(io) : { presetId: rest[0] }
      if (typeof body.presetId !== 'string' || !body.presetId) throw new CliError('请提供官方预设 Harness ID')
      const result = (await api(state, 'POST', 'cli/harnesses/enable', { presetId: body.presetId })) as { harness: RemoteHarnessEntry }
      out(
        flags.has('--json') || flags.has('--stdin-json')
          ? JSON.stringify(result)
          : `已启用 Harness「${result.harness.name}」（${result.harness.id}）。`,
      )
      return 0
    }

    if (key === 'harness disable') {
      const { state } = await runningHost(dataDir)
      const id = flags.has('--stdin-json') ? String((await readStdinJsonObject(io)).id ?? '') : rest[0]
      if (!id) throw new CliError('请提供 Harness ID')
      const result = await api(state, 'POST', `cli/harnesses/${encodeURIComponent(id)}/disable`, {})
      out(flags.has('--json') || flags.has('--stdin-json') ? JSON.stringify(result) : `已停用 Harness ${id}。`)
      return 0
    }

    if (key === 'provider list') {
      const { state } = await runningHost(dataDir)
      const { providers } = (await api(state, 'GET', 'cli/providers')) as { providers: RemoteProviderSummary[] }
      if (flags.has('--json')) {
        out(JSON.stringify(providers))
        return 0
      }
      if (providers.length === 0) {
        out('还没有模型服务。')
        return 0
      }
      out(
        table([
          ['ID', '名称', '协议', '地址', '密钥'],
          ...providers.map(item => [item.id, item.name, item.kind, item.baseURL, item.hasKey ? '已配置' : '未配置']),
        ]),
      )
      return 0
    }

    if (key === 'provider add') {
      const { state } = await runningHost(dataDir)
      if (!flags.has('--stdin-json')) throw new CliError('provider add 必须通过 --stdin-json 从标准输入提供配置，避免密钥进入命令行参数')
      const body = await readStdinJsonObject(io)
      const result = (await api(state, 'POST', 'cli/providers', body)) as { provider: RemoteProviderSummary }
      out(JSON.stringify(result))
      return 0
    }

    if (key === 'provider remove') {
      const { state } = await runningHost(dataDir)
      const id = flags.has('--stdin-json') ? String((await readStdinJsonObject(io)).id ?? '') : rest[0]
      if (!id) throw new CliError('请提供模型服务 ID')
      const result = await api(state, 'DELETE', `cli/providers/${encodeURIComponent(id)}`)
      out(flags.has('--json') || flags.has('--stdin-json') ? JSON.stringify(result) : `已移除模型服务 ${id}。`)
      return 0
    }

    if (key === 'device list') {
      const { state } = await runningHost(dataDir)
      const { devices } = (await api(state, 'GET', 'devices')) as { devices: Device[] }
      if (flags.has('--json')) {
        out(JSON.stringify(devices, null, 2))
        return 0
      }
      out(
        table([
          ['ID', '名称', '连接方式', '权限', '状态', '最近使用'],
          ...devices.map(device => [
            device.id,
            device.name,
            LISTENER_LABELS[device.listener],
            device.scopes.map(scope => SCOPE_LABELS[scope]).join('、') || '—',
            STATUS_LABELS[device.status],
            device.lastSeenAt.replace('T', ' ').slice(0, 16),
          ]),
        ]),
      )
      return 0
    }
    if (key === 'device revoke') {
      const id = rest[0]
      if (!id) throw new CliError('请提供设备 ID')
      const { state } = await runningHost(dataDir)
      const result = (await api(state, 'DELETE', `devices/${encodeURIComponent(id)}`)) as { cascaded?: number }
      out(`已撤销 ${id}。${result.cascaded ? `${result.cascaded} 台由它邀请配对的设备已降为仅查看，等待复核。` : ''}`)
      return 0
    }
    if (key === 'device invite') {
      const codeFile = flags.get('--code-file')
      const sshMode = flags.has('--ssh')
      const loopback = flags.has('--loopback')
      if (loopback && sshMode) throw new CliError('--loopback 与 --ssh 不能同时指定')
      const publicKey = flags.get('--public-key')
      if (publicKey !== undefined && !sshMode) throw new CliError('--public-key 只能与 --ssh 一起使用')
      if (sshMode && typeof codeFile !== 'string') throw new CliError('--ssh 必须使用 --code-file <路径>')
      const refusal = typeof codeFile === 'string' ? undefined : codeRefusal(io, '配对链接')
      if (refusal) throw new CliError(refusal)
      // A browser on this computer enrolls over loopback, which takes an invitation like any listener but host.sock.
      const scopes = scopesFlag(flags.get('--scopes')) ?? (loopback ? [...BROWSER_SCOPES] : undefined)
      const { state } = await runningHost(dataDir)
      const codePath = typeof codeFile === 'string' ? resolve(io.cwd, codeFile) : undefined
      const file = codePath ? await createSecretFile(codePath) : undefined
      let invitation: InvitationView
      let sshTunnelInvitation: InvitationView | undefined
      try {
        const body = {
          ...(scopes ? { scopes } : {}),
          ...(sshMode ? { target: 'ssh' } : loopback ? { target: 'loopback' } : {}),
          ...(typeof publicKey === 'string' ? { publicKey } : {}),
        }
        ;({ invitation, sshTunnelInvitation } = (await api(state, 'POST', 'pairings', body)) as {
          invitation: InvitationView
          sshTunnelInvitation?: InvitationView
        })
      } catch (error) {
        await file?.discard()
        throw error
      }
      const expires = new Date(invitation.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })
      if (file) {
        await file.write(sshTunnelInvitation ? `${invitation.url}\n${sshTunnelInvitation.url}` : invitation.url)
        out(`${loopback ? '浏览器链接' : '配对链接'}已写入 ${codePath}（0600），${expires} 前有效，只能使用一次。`)
        return 0
      }
      if (loopback) {
        out(`在这台电脑的浏览器中打开：${invitation.url}`)
        out(`${expires} 前有效，只能使用一次。浏览器提交后，请在这台电脑上核对指纹并确认。`)
        return 0
      }
      out(await QRCode.toString(invitation.url, { type: 'terminal', small: true }))
      out(`用手机扫描二维码，或打开：${invitation.url}`)
      out(`${expires} 前有效，只能使用一次。手机提交后，请在这台电脑上核对指纹并确认。`)
      return 0
    }
    if (key === 'device enroll') {
      if (!flags.has('--offline')) throw new CliError('device enroll 目前只支持 --offline')
      const codeFile = flags.get('--code-file')
      const refusal = typeof codeFile === 'string' ? undefined : codeRefusal(io, '离线连接码')
      if (refusal) throw new CliError(refusal)
      const codePath = typeof codeFile === 'string' ? resolve(io.cwd, codeFile) : undefined
      const lock = await lockStopped(dataDir)
      let file: SecretFile | undefined
      try {
        file = codePath ? await createSecretFile(codePath) : undefined
        io.stderr.write(`${OFFLINE_WARNING}\n`)
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        try {
          const ticket = await createOfflineTicket(join(dataDir, 'auth'))
          await audit.append({
            action: 'offline.ticket.created',
            actor: CLI_ACTOR,
            target: ticket.ticketId,
            stepup: 'offline',
            detail: { ticketId: ticket.ticketId },
          })
          const expires = new Date(ticket.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })
          if (file) {
            await file.write(ticket.code)
            out(`离线连接码已写入 ${codePath}（0600），${expires} 前有效，只能使用一次。`)
          } else {
            out(`离线连接码：${ticket.code}`)
            out(`${expires} 前有效，只能使用一次。`)
          }
          // Only host.sock takes offline codes: a browser's loopback port may be forwarded from elsewhere.
          const launch = program === 'latch' ? '打开 Latch 应用' : '从终端直接启动 Latch 桌面端（pnpm desktop）'
          out(`${launch}后，在它的连接页面填写离线连接码。浏览器与手机不接受离线连接码。`)
        } finally {
          await audit.close()
        }
      } finally {
        await file?.discard()
        await lock.release()
      }
      return 0
    }
    if (key === 'provider set-key') {
      const liveHost = await compatibleHost(dataDir)
      if (liveHost) {
        let providerId = rest[0]
        let payload: { apiKey: string; confirmOrigin?: boolean; expectedOrigin?: string }
        if (flags.has('--stdin-json')) {
          const input = await readStdinJsonObject(io)
          providerId = providerId ?? (typeof input.id === 'string' ? input.id : undefined)
          if (typeof input.apiKey !== 'string' || !input.apiKey) throw new CliError('没有读取到密钥')
          payload = {
            apiKey: input.apiKey,
            ...(input.confirmOrigin === true ? { confirmOrigin: true } : {}),
            ...(typeof input.expectedOrigin === 'string' ? { expectedOrigin: input.expectedOrigin } : {}),
          }
        } else {
          if (!providerId) throw new CliError('请提供模型服务 ID')
          const rawKey = (await io.readSecret(`${providerId} 的 API Key：`)).replace(/\r?\n$/u, '')
          if (!rawKey) throw new CliError('没有读取到密钥')
          const expectUrl = flags.get('--expect-url')
          payload = {
            apiKey: rawKey,
            ...(typeof expectUrl === 'string' ? { confirmOrigin: true, expectedOrigin: originOf(expectUrl) } : {}),
          }
        }
        if (!providerId) throw new CliError('请提供模型服务 ID')
        const result = (await api(liveHost.state, 'POST', `cli/providers/${encodeURIComponent(providerId)}/key`, payload)) as {
          provider: RemoteProviderSummary
        }
        out(flags.has('--json') || flags.has('--stdin-json') ? JSON.stringify(result) : `已为 ${result.provider.id} 保存密钥。`)
        return 0
      }
      const providerId = rest[0]
      if (!providerId) throw new CliError('请提供模型服务 ID')
      // Held across the prompt too, so no Host can start and load providers.json while the key is being typed.
      const lock = await lockStopped(dataDir)
      try {
        const opened = await HostConfig.open(dataDir)
        const record = opened.provider(providerId)
        if (!record) throw new CliError(`找不到模型服务 ${providerId}`)
        const scope = keyScopeOf(record.baseURL)
        const target = keyScopeText(scope)
        // An address not confirmed yet is confirmed with the key: shown first, and approved before the key is read.
        const plan = await planFor(dataDir, opened, record.baseURL)
        if (adds(plan)) {
          for (const line of offlinePreview(record, plan)) out(line)
          await approveOffline(io, flags.get('--expect-url'), plan, false)
        }
        const confirming = adds(plan) ? `；保存即确认上面的地址${plan.added.egress ? `，并允许 Host 访问 ${plan.added.egress}` : ''}` : ''
        const prompt = `${escapeSecurityText(record.name)} 的 API Key（只发往 ${target}${confirming}）：`
        const apiKey = (await io.readSecret(prompt)).replace(/\r?\n$/u, '')
        if (!apiKey) throw new CliError('没有读取到密钥')
        if (/[\u0000-\u001f\u007f]/u.test(apiKey) || apiKey.length > 8192)
          throw new CliError('API Key 不能包含换行或控制字符，且不超过 8192 个字符')
        // A Host that runs without the lock may have started during the prompt; the key stays bound to the address shown.
        await refuseRunningHost(dataDir)
        const config = await HostConfig.open(dataDir)
        const current = config.provider(providerId)
        if (!current || keyScopeText(keyScopeOf(current.baseURL)) !== target)
          throw new CliError(`模型服务 ${providerId} 在输入密钥期间被修改，未保存密钥，请重新运行`)
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        let added: OfflinePlan['added'] = {}
        try {
          const policy = await openPolicy(dataDir, audit, config)
          // The same order as the Host: the key's record, then the address it is confirmed for, then the key.
          const { seq } = await audit.append({
            action: 'provider.secret.set',
            actor: CLI_ACTOR,
            target: providerId,
            stepup: 'offline',
            detail: { providerId, originHash: sha256Hex(scope.keyOrigin) },
          })
          try {
            added = await applyOffline(policy, plan)
          } catch (error) {
            await audit.append({ action: 'action.failed', actor: CLI_ACTOR, detail: { refSeq: seq } }).catch(() => {})
            throw error
          }
          try {
            await config.updateProviders(draft => {
              const saved = draft.find(item => item.id === providerId)
              if (!saved) throw new CliError(`找不到模型服务 ${providerId}`)
              saved.apiKey = apiKey
              saved.keyOrigin = scope.keyOrigin
              saved.keyPath = scope.keyPath
            })
          } catch (error) {
            await undoOffline(policy, added)
            await audit.append({ action: 'action.failed', actor: CLI_ACTOR, detail: { refSeq: seq } }).catch(() => {})
            throw error
          }
        } finally {
          await audit.close()
        }
        out(`已为 ${providerId} 保存密钥，只发往 ${target}。`)
        if (added.address) out(`已确认模型服务地址 ${added.address}。`)
        if (added.egress) out(`已允许 Host 访问 ${added.egress}。`)
        if (plan.plain) out(PLAIN_HTTP)
      } finally {
        await lock.release()
      }
      return 0
    }
    if (key === 'provider confirm') {
      const providerId = rest[0]
      if (!providerId) throw new CliError('请提供模型服务 ID')
      const lock = await lockStopped(dataDir)
      try {
        const opened = await HostConfig.open(dataDir)
        const record = opened.provider(providerId)
        if (!record) throw new CliError(`找不到模型服务 ${providerId}`)
        const plan = await planFor(dataDir, opened, record.baseURL)
        if (plan.preset) {
          out(`${plan.origin} 是预置服务商的地址，不需要确认。`)
          return 0
        }
        if (!adds(plan)) {
          out(`${providerId} 的地址 ${plan.address} 已经确认过。`)
          return 0
        }
        // The facts first, then an explicit yes: nothing is written before both.
        for (const line of offlinePreview(record, plan)) out(line)
        await approveOffline(io, flags.get('--expect-url'), plan, true)
        await refuseRunningHost(dataDir)
        const config = await HostConfig.open(dataDir)
        const current = config.provider(providerId)
        if (!current || addressOf(current.baseURL) !== plan.address)
          throw new CliError(`模型服务 ${providerId} 在确认期间被修改，没有修改任何设置，请重新运行`)
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        let added: OfflinePlan['added']
        try {
          added = await applyOffline(await openPolicy(dataDir, audit, config), plan)
        } finally {
          await audit.close()
        }
        if (added.address) out(`已确认 ${providerId} 的地址 ${added.address}，启动 Host 后可以使用。`)
        if (added.egress) out(`已允许 Host 访问 ${added.egress}。`)
        if (plan.plain) out(PLAIN_HTTP)
      } finally {
        await lock.release()
      }
      return 0
    }
    if (key === 'project path') {
      const { state } = await runningHost(dataDir)
      const { workspaces } = (await api(state, 'GET', 'cli/projects')) as { workspaces: WorkspaceInfo[] }
      const selected = workspaces.find(item => item.id === rest[0] && item.id !== 'default')
      if (!selected || selected.unavailable || !isPrintableText(selected.path)) throw new CliError('项目不可用，请检查目录。')
      out(selected.path)
      return 0
    }
    if (key === 'project list') {
      const host = await compatibleHost(dataDir)
      if (host) {
        const { workspaces } = (await api(host.state, 'GET', 'cli/projects')) as { workspaces: WorkspaceInfo[] }
        const saved = workspaces.filter(item => item.id !== 'default')
        if (flags.has('--json')) out(JSON.stringify(saved, null, 2))
        else if (saved.length === 0) out(`还没有项目。用 ${program} project add <路径…> 新建。`)
        else
          out(
            table([
              ['ID', '名称', '文件夹'],
              ...saved.flatMap(record =>
                (record.folders ?? [{ id: 'primary', path: record.path }]).map((folder, index) => [
                  index === 0 ? record.id : '',
                  index === 0 ? record.name : '',
                  `${folder.path}${index === 0 ? '（主文件夹）' : ''}`,
                ]),
              ),
            ]),
          )
        return 0
      }
      const lock = await lockStopped(dataDir, PROJECT_RUNNING)
      try {
        const { workspaces } = (await HostConfig.open(dataDir)).settings()
        if (flags.has('--json')) out(JSON.stringify(workspaces, null, 2))
        else if (workspaces.length === 0) out(`还没有项目。用 ${program} project add <路径…> 新建，或在 Latch 桌面端新建。`)
        else
          out(
            table([
              ['ID', '名称', '文件夹'],
              ...workspaces.flatMap(record =>
                record.folders.map((folder, index) => [
                  index === 0 ? record.id : '',
                  index === 0 ? record.name : '',
                  `${folder.path}${index === 0 ? '（主文件夹）' : ''}`,
                ]),
              ),
            ]),
          )
      } finally {
        await lock.release()
      }
      return 0
    }
    if (key === 'project clone') {
      const { state } = await runningHost(dataDir)
      let url: string | undefined
      let parent: string | undefined
      if (flags.has('--stdin-json')) {
        const body = await readStdinJsonObject(io)
        url = typeof body.url === 'string' ? body.url : undefined
        parent = typeof body.parent === 'string' ? body.parent : undefined
      } else {
        const urlFlag = flags.get('--url')
        const parentFlag = flags.get('--parent')
        url = typeof urlFlag === 'string' ? urlFlag : rest[0]
        parent = typeof parentFlag === 'string' ? parentFlag : rest[1]
      }
      if (!url || !parent) throw new CliError('请提供仓库地址与目标父目录')
      const started = (await api(state, 'POST', 'cli/projects/clone', { url, parent })) as {
        clone: { id: string; status: string; workspaceId?: string; error?: string; name?: string }
      }
      let current = started.clone
      const deadline = Date.now() + 120_000
      while (
        current
        && current.status !== 'done'
        && current.status !== 'failed'
        && current.status !== 'cancelled'
        && Date.now() < deadline
      ) {
        await new Promise(done => setTimeout(done, 250))
        const polled = (await api(state, 'GET', `cli/projects/clone/${current.id}`)) as {
          clone?: { id: string; status: string; workspaceId?: string; error?: string; name?: string }
        }
        if (!polled.clone) break
        current = polled.clone
      }
      if (flags.has('--json') || flags.has('--stdin-json')) {
        out(JSON.stringify({ clone: current }))
        return current.status === 'done' ? 0 : 1
      }
      if (current.status === 'done') {
        out(`已克隆并添加项目「${current.name ?? current.workspaceId ?? ''}」。`)
        return 0
      }
      throw new CliError(current.error || '克隆仓库未完成')
    }
    if (key === 'project add' || key === 'project add-folder')
      return (await addProjectFolders(key === 'project add-folder', rest, flags, dataDir, io, out)) ? 0 : 1
    if (key === 'project remove' || key === 'project remove-folder')
      return (await removeProjectFolder(key === 'project remove-folder', rest, flags, dataDir, io, out)) ? 0 : 1
    if (key === 'customization reset') {
      // The way out when a page cannot be used: a new revision holding the default, on this data directory only.
      const host = await compatibleHost(dataDir)
      if (host) {
        const { state } = host
        const { revision: baseRevision } = (await api(state, 'GET', 'customization')) as CustomizationView
        const input = { requestId: randomUUID(), baseRevision }
        const receipt = await retryCustomizationReset(async () => {
          const reply = (await api(state, 'POST', 'customization/reset', input)) as CustomizationReceipt | undefined
          if (reply?.requestId !== input.requestId) throw new Error('没有收到恢复默认的回执')
          return reply
        })
        const current = receipt.applied === receipt.revision ? '' : `，当前外观已更新为版本 ${receipt.revision}`
        out(`外观已恢复默认（版本 ${receipt.applied}）${current}，已连接的设备会自动更新`)
        return 0
      }
      const lock = await lockStopped(dataDir)
      try {
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        try {
          const store = await CustomizationStore.open(dataDir, { log: out })
          let recorded = true
          const input = {
            actor: 'cli',
            by: 'cli',
            requestId: randomUUID(),
            baseRevision: store.state().revision,
            change: { kind: 'reset' },
          } as const
          const receipt = await retryCustomizationReset(() =>
            store.write(input, async pending => {
              const { revision, previous, hash, source, fields } = pending
              // A reset is never held back by its record.
              await audit
                .append({
                  action: 'customization.applied',
                  actor: CLI_ACTOR,
                  target: String(revision),
                  detail: { revision, previous, hash, source, fields },
                })
                .catch(() => {
                  recorded = false
                })
            }),
          )
          out(`外观已恢复默认（版本 ${receipt.revision}）${recorded ? '' : '；审计记录没有写入'}`)
        } finally {
          await audit.close()
        }
      } finally {
        await lock.release()
      }
      return 0
    }
    if (group === 'confirm' && command === undefined) {
      if (isLatchTerminal(io.env)) throw new CliError('不能在 Latch 终端内执行本机确认；请在系统的 SSH 或本地终端中运行')
      if (io.env.TMUX !== undefined || io.env.STY !== undefined || io.env.ZELLIJ !== undefined)
        throw new CliError('终端复用器的窗格可能连接在 Latch 终端里，不能在这里执行本机确认；请在独立的 SSH 或本地终端中直接运行')
      const denyOnly = flags.has('--deny')
      if (!denyOnly && (!io.stdin.isTTY || !io.stdout.isTTY || !io.confirm))
        throw new CliError('本机确认需要在交互终端中运行，由本人核对后输入 y 确认（拒绝可使用 --deny）')
      const { state } = await runningHost(dataDir)
      const waitDeadline = flags.has('--wait') ? Date.now() + 60_000 : 0
      let pending: PendingCliConfirmation | null = null
      for (;;) {
        const current = (await api(state, 'GET', 'presence/pending')) as { pending: PendingCliConfirmation | null }
        pending = current.pending
        if (pending || Date.now() >= waitDeadline) break
        await new Promise(done => setTimeout(done, 500))
      }
      if (!pending) throw new CliError('当前没有等待确认的请求。可在浏览器或桌面端发起操作后重试，或加 --wait 等待。')
      const { preview, previewHash, hashDisplay } = pending
      if (
        preview.v !== 2
        || preview.hostId !== state.hostId
        || sha256Hex(canonicalJson(preview)) !== previewHash
        || presenceReason(preview.action, preview.subject) !== preview.reason
      ) {
        throw new CliError('待确认请求的内容校验失败，已拒绝显示。')
      }
      const expires = new Date(preview.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })
      out(`待确认操作：${preview.title}`)
      out(`说明：${preview.reason}`)
      for (const line of preview.lines) out(`  ${line.label}：${line.value}`)
      for (const warning of preview.warnings) out(`  注意：${warning}`)
      out(`校验摘要：${hashDisplay}（${expires} 前有效）`)
      const approved = denyOnly ? false : await io.confirm!('确认允许此操作？[y/N] ')
      await api(state, 'POST', 'presence/decide', {
        nonce: preview.nonce,
        previewHash,
        decision: approved ? 'approve' : 'deny',
      })
      out(approved ? '已批准此次确认请求。' : '已拒绝此次确认请求。')
      return 0
    }
    if (key === 'presence enable') {
      if (process.platform !== 'linux') throw new CliError('presence enable 仅适用于 Linux Host')
      const lock = await lockStopped(dataDir)
      try {
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        try {
          const policy = await PolicyStore.open({ dataDir, audit })
          const current = policy.get()
          if (current.presence.backend === 'cli') {
            out('命令行本机确认已处于启用状态。')
            return 0
          }
          await policy.update({ ...current, presence: { backend: 'cli', helperCdhash: null } }, CLI_ACTOR, 'offline')
          out('已启用命令行本机确认（Host 运行期间可用 latch confirm 处理确认请求）。')
        } finally {
          await audit.close()
        }
      } finally {
        await lock.release()
      }
      return 0
    }
    if (key === 'presence status') {
      const host = await compatibleHost(dataDir)
      let presence: HostInfo['presence']
      if (host) presence = host.info.presence
      else {
        // The check may pin the helper (an audited policy change), so it runs only with the data dir locked.
        const lock = await lockStopped(dataDir)
        try {
          const audit = await AuditLog.open(join(dataDir, 'audit'))
          try {
            const policy = await PolicyStore.open({ dataDir, audit })
            const availability = await createPresenceBackend({ codeRoot: latchCodeRoot(), policy }).availability()
            presence = availability.status === 'available' ? availability : { status: 'unavailable', message: availability.message }
          } finally {
            await audit.close()
          }
        } finally {
          await lock.release()
        }
      }
      out(
        presence.status === 'available'
          ? `本机确认：可用${presence.installedHelper ? '（使用已安装的正式版确认组件）' : ''}`
          : `本机确认不可用：${presence.message ?? ''}`,
      )
      return 0
    }
    if (key === 'presence repin') {
      if (process.platform !== 'darwin') throw new CliError('此系统暂不支持本机确认（Touch ID 或登录密码）')
      const lock = await lockStopped(dataDir)
      try {
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        try {
          const policy = await PolicyStore.open({ dataDir, audit })
          const current = policy.get()
          const identity = releasePresenceIdentity()
          if (identity) {
            if (!(await verifyPresenceIdentity(latchCodeRoot(), identity)))
              throw new CliError('确认组件不符合应用内固定的发布签名身份，未修改记录。')
            out(
              `确认组件：${current.presence.mode ?? 'cdhash'} → identity；Apple Team ID：${identity.teamId}；标识符：codes.latch.presence。`,
            )
            if (!flags.has('--yes') && !(io.stdin.isTTY && (await io.confirm?.('固定此发布签名身份？[y/N] '))))
              throw new CliError('未迁移确认组件身份；非交互环境须显式使用 --yes。')
            await policy.pinHelperIdentity(identity.hash, true)
            out('已固定本机确认组件的发布签名身份。')
          } else {
            if ((await policy.presencePin()).mode !== 'cdhash') throw new CliError('此数据目录已固定发布签名身份，不能改用开发确认组件。')
            const cdhash = await cdhashOf(presenceHelperPath(latchCodeRoot()))
            await policy.update(
              { ...current, presence: { backend: current.presence.backend, mode: 'cdhash', helperCdhash: cdhash } },
              CLI_ACTOR,
              'offline',
            )
            out(`已记录 latch-presence cdhash ${cdhash}`)
          }
        } finally {
          await audit.close()
        }
      } finally {
        await lock.release()
      }
      return 0
    }
    if (key === 'presence test') {
      const host = await compatibleHost(dataDir)
      if (host) {
        // The running Host owns the audit log and policy.json: read them only, and never pin from here.
        if (!PACKAGED && !host.info.devMode) out('正在运行的是正式版 Host。本次只检查源码命令能否调用本机确认组件。')
        const backend = createPresenceBackend({ codeRoot: latchCodeRoot(), policy: await readOnlyPolicy(dataDir) })
        await presenceTest(backend, async () => host.info.hostId, out)
        return 0
      }
      const lock = await lockStopped(dataDir)
      try {
        const audit = await AuditLog.open(join(dataDir, 'audit'))
        try {
          const backend = createPresenceBackend({ codeRoot: latchCodeRoot(), policy: await PolicyStore.open({ dataDir, audit }) })
          await presenceTest(backend, async () => (await loadOrCreateHostIdentity(dataDir)).hostId, out)
        } finally {
          await audit.close()
        }
      } finally {
        await lock.release()
      }
      return 0
    }
    if (group === 'relay') {
      const handled = await runRelayCommand({
        command,
        rest,
        flags,
        dataDir,
        io,
        out,
        actor: CLI_ACTOR,
        stopped: () => lockStopped(dataDir),
        running: async (method, path) => api((await runningHost(dataDir)).state, method, path),
        codeRoot: latchCodeRoot(),
        program,
        ...(io.home === undefined ? {} : { home: io.home }),
      })
      if (handled !== undefined) return handled
    }
    if (group === 'diagnostics' && command === undefined) {
      const target = flags.get('--out')
      if (typeof target !== 'string') throw new CliError('请用 --out <文件> 指定诊断文件的位置')
      const { state } = await runningHost(dataDir)
      // The file is made first, so a path in use is refused before the Host records an export.
      const file = await createSecretFile(resolve(io.cwd, target))
      try {
        const bundle = await api(state, 'POST', 'diagnostics', {})
        await file.write(JSON.stringify(bundle, null, 2))
      } catch (error) {
        await file.discard()
        throw error
      }
      out(`已导出诊断文件：${target}`)
      return 0
    }
    if (group === 'traffic' && command === undefined) {
      const { state } = await runningHost(dataDir)
      const summary = (await api(state, 'GET', 'traffic')) as TrafficReport
      out(flags.has('--json') ? JSON.stringify(summary, null, 2) : trafficReport(summary))
      return 0
    }
    if (key === 'audit verify') {
      const path = join(dataDir, 'audit', 'audit.jsonl')
      const result = await verifyAuditFile(path).catch(error => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new CliError(`找不到审计记录 ${path}`)
        throw error
      })
      if (result.ok) {
        out(`审计记录完整：共 ${result.records} 条，最新 #${result.head.seq} ${result.head.hash}`)
        return 0
      }
      io.stderr.write(`审计记录在第 ${result.line} 行校验失败（${result.reason}）。\n`)
      return 1
    }
    out(usage)
    return 1
  } catch (error) {
    const message =
      error instanceof CliError || error instanceof AppError || error instanceof RelayCliError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error)
    io.stderr.write(`${redactSecrets(message)}\n`)
    return 1
  }
}

async function offlineProjectContext(dataDir: string, flags: Map<string, string | true>, io: CliIO) {
  const recorded = await readProjectContext(dataDir)
  const explicit = flags.get('--workspace') ?? latchEnv(io.env, 'WORKSPACE')
  if (!recorded && typeof explicit !== 'string') {
    throw new CliError('没有已记录的 Host 默认文件夹。请先用原参数启动并停止 Host，或提供 --workspace <默认文件夹>。')
  }
  if (
    recorded
    && typeof explicit === 'string'
    && (await canonicalPath(resolve(io.cwd, explicit))) !== (await canonicalPath(recorded.workspaceRoot))
  ) {
    throw new CliError('--workspace 与上次 Host 的默认文件夹不同，请先用新的启动参数成功启动并停止 Host。')
  }
  const located = resolveLatchPaths({
    dataDir,
    development: flags.has('--dev'),
    ...(flags.has('--dev') && io.home ? { home: io.home } : {}),
    env: io.env,
    cwd: io.cwd,
    workspace: recorded?.workspaceRoot ?? (explicit as string),
  })
  return {
    workspaceRoot: located.workspaceRoot,
    agentsDir: recorded?.agentsDir ?? resolve(located.agentsDir),
    codeRoot: recorded?.codeRoot ?? latchCodeRoot(),
    ...(recorded?.tlsKeyPath ? { tlsKeyPath: recorded.tlsKeyPath } : {}),
  }
}

/**
 * `project add` and `project add-folder`, while the Host is stopped: the same folder rules (R1–R10 and the project rules)
 * and the same audit as the desktop app's native picker, with `via: 'cli'`. The owner sees the realpaths and confirms
 * on a terminal, or passes `--yes`.
 */
async function addProjectFolders(
  adding: boolean,
  rest: string[],
  flags: Map<string, string | true>,
  dataDir: string,
  io: CliIO,
  out: (text: string) => void,
): Promise<boolean> {
  const fromStdin = flags.has('--stdin-json')
  let projectId: string | undefined
  let inputs: string[]
  let name: string | undefined
  if (fromStdin) {
    const body = await readStdinJsonObject(io)
    projectId = adding ? (typeof body.projectId === 'string' ? body.projectId : rest[0]) : undefined
    inputs = Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === 'string') : []
    name = typeof body.name === 'string' ? body.name.trim() : undefined
  } else {
    projectId = adding ? rest[0] : undefined
    inputs = adding ? rest.slice(1) : rest
    const nameFlag = flags.get('--name')
    if (adding && nameFlag !== undefined) throw new CliError('add-folder 不接受 --name；重命名请在设置中进行')
    name = typeof nameFlag === 'string' ? nameFlag.trim() : undefined
  }
  if (adding && !projectId) throw new CliError('请提供项目 ID')
  if (projectId === 'default') throw new CliError('默认文件夹只能包含一个文件夹。要组合多个文件夹，请新建项目。')
  if (inputs.length === 0) throw new CliError('请提供至少一个文件夹路径')
  if (inputs.length > PROJECT_FOLDER_LIMIT) throw new CliError(`一次最多添加 ${PROJECT_FOLDER_LIMIT} 个文件夹`)
  if (name !== undefined && (name.length === 0 || name.length > 80 || !isPrintableText(name)))
    throw new CliError('名称需为 1–80 个字，且不能包含不可显示的字符')

  const live = await compatibleHost(dataDir)
  if (live) {
    const ask = !fromStdin && io.stdout.isTTY ? io.confirm : undefined
    if (!fromStdin && !ask && !flags.has('--yes')) throw new CliError('添加文件夹需要确认：在终端中运行，或加上 --yes')
    const resolvedPaths = inputs.map(item => resolve(io.cwd, item))
    if (!fromStdin && !flags.has('--yes') && !(await ask!(`确认添加 ${resolvedPaths.join('、')}？[y/N] `))) {
      out('已取消，没有改动。')
      return false
    }
    const endpoint = adding ? `cli/projects/${encodeURIComponent(projectId!)}/folders` : 'cli/projects'
    const payload = adding ? { paths: resolvedPaths } : { paths: resolvedPaths, ...(name !== undefined ? { name } : {}) }
    const result = (await api(live.state, 'POST', endpoint, payload)) as {
      workspace: WorkspaceInfo
      refused: Array<{ path: string; code: string; message: string }>
    }
    if (flags.has('--json') || fromStdin) {
      out(JSON.stringify(result))
      return true
    }
    for (const refusal of result.refused) io.stderr.write(`没有加入 ${refusal.path}：${refusal.message}\n`)
    out(adding ? `已把文件夹加入「${result.workspace.name}」。` : `已新建项目「${result.workspace.name}」（${result.workspace.id}）。`)
    return true
  }

  const ask = io.stdout.isTTY ? io.confirm : undefined
  if (!ask && !flags.has('--yes')) throw new CliError('添加文件夹需要确认：在终端中运行，或加上 --yes')

  const lock = await lockStopped(dataDir, PROJECT_RUNNING)
  try {
    const config = await HostConfig.open(dataDir)
    const settings = config.settings()
    const record = adding ? settings.workspaces.find(item => item.id === projectId) : undefined
    if (adding && !record) throw new CliError(`找不到项目 ${projectId}`)
    const context = await offlineProjectContext(dataDir, flags, io)
    const identity = await loadOrCreateHostIdentity(dataDir)
    const guard = {
      accountDirectories: () => config.accountDirectories(),
      dataDir: await realpath(dataDir),
      agentsDir: context.agentsDir,
      runtimeDir: await runtimeDirPath(identity.hostId8),
      home: homedir(),
      codeRoot: context.codeRoot,
      ...(context.tlsKeyPath ? { tlsKeyPath: context.tlsKeyPath } : {}),
    }
    const primaries = [
      { id: 'default', name: '默认文件夹', path: context.workspaceRoot },
      ...settings.workspaces
        .filter(item => item.id !== projectId)
        .map(item => ({ id: item.id, name: item.name, path: item.folders[0].path })),
    ]
    const plan = await planFolders({
      current: record?.folders ?? [],
      paths: inputs.map(path => resolve(io.cwd, path)),
      primaries,
      guard,
    })
    for (const refusal of plan.refused) io.stderr.write(`没有加入 ${refusal.path}：${refusal.message}\n`)
    if (plan.added.length === 0) throw new CliError('选择的文件夹都没有加入')
    const created = record
      ? undefined
      : newProject({
          ...(name !== undefined ? { name } : {}),
          folders: plan.folders,
          taken: ['default', ...settings.workspaces.map(item => item.id)],
        })
    out(record ? `将把这些文件夹加入项目「${record.name}」（${record.id}）：` : `将用这些文件夹新建项目「${created!.name}」：`)
    for (const folder of plan.added) out(`  ${folder.path}${folder === plan.folders[0] ? '（主文件夹）' : ''}`)
    out('Latch 内置不经询问就能读取其中的文件，读到的内容会发给模型服务。')
    if (!flags.has('--yes') && !(await ask!('确认添加？[y/N] '))) {
      out('已取消，没有改动。')
      return false
    }
    // A Host that runs without the lock may have started while the owner was reading.
    await refuseRunningHost(dataDir, PROJECT_RUNNING)
    const audit = await AuditLog.open(join(dataDir, 'audit'))
    try {
      const seqs: number[] = []
      const failed = async () => {
        for (const refSeq of seqs) await audit.append({ action: 'action.failed', actor: CLI_ACTOR, detail: { refSeq } }).catch(() => {})
      }
      try {
        if (created) {
          seqs.push(
            (
              await audit.append({
                action: 'workspace.added',
                actor: CLI_ACTOR,
                target: created.id,
                stepup: 'offline',
                detail: {
                  workspaceId: created.id,
                  pathHash: sha256Hex(created.path),
                  folderCount: created.folders.length,
                  foldersHash: foldersHash(created.folders),
                  via: 'cli',
                },
              })
            ).seq,
          )
        } else {
          for (const folder of plan.added) {
            seqs.push(
              (
                await audit.append({
                  action: 'workspace.folder-added',
                  actor: CLI_ACTOR,
                  target: record!.id,
                  stepup: 'offline',
                  detail: {
                    workspaceId: record!.id,
                    folderId: folder.id,
                    pathHash: sha256Hex(folder.path),
                    via: 'cli',
                    replacesFolder: false,
                  },
                })
              ).seq,
            )
          }
        }
        await config.updateSettings(
          draft => {
            if (created) {
              draft.workspaces.push(created)
              return
            }
            const target: WorkspaceRecord | undefined = draft.workspaces.find(item => item.id === record!.id)
            if (!target) throw new CliError(`找不到项目 ${record!.id}`)
            target.folders = plan.folders
            target.path = plan.folders[0].path
          },
          // The baseline the next Host start compares settings.json with, as the Host records its own writes.
          async (next, commit) => {
            const before = sha256Hex(canonicalJson(config.settings()))
            const after = sha256Hex(canonicalJson(next))
            if (before !== after)
              await audit.append({ action: 'settings.changed', actor: CLI_ACTOR, detail: { before, after } }).catch(() => {})
            await commit()
          },
        )
      } catch (error) {
        await failed()
        throw error
      }
    } finally {
      await audit.close()
    }
    out(created ? `已新建项目「${created.name}」（${created.id}）。` : `已把 ${plan.added.length} 个文件夹加入「${record!.name}」。`)
    return true
  } finally {
    await lock.release()
  }
}

/**
 * `project remove` and `project remove-folder`, while the Host is stopped. Removing only lowers access, so a failed
 * audit record is reported and the removal still happens, as on the Host. The files stay where they are.
 */
async function removeProjectFolder(
  folder: boolean,
  rest: string[],
  flags: Map<string, string | true>,
  dataDir: string,
  io: CliIO,
  out: (text: string) => void,
): Promise<boolean> {
  const fromStdin = flags.has('--stdin-json')
  let projectId: string | undefined
  let folderId: string | undefined
  if (fromStdin) {
    const body = await readStdinJsonObject(io)
    projectId = typeof body.projectId === 'string' ? body.projectId : rest[0]
    folderId = typeof body.folderId === 'string' ? body.folderId : rest[1]
  } else {
    ;[projectId, folderId] = rest
  }
  if (!projectId) throw new CliError('请提供项目 ID')
  if (folder && !folderId) throw new CliError(`请提供文件夹 ID（${io.program ?? CLI_PROGRAM} project list --json 中的 folders[].id）`)
  if (projectId === 'default') throw new CliError('默认文件夹由 Host 的启动参数决定，不能移除')

  if (!folder) {
    const live = await compatibleHost(dataDir)
    if (live) {
      const ask = !fromStdin && io.stdout.isTTY ? io.confirm : undefined
      if (!fromStdin && !ask && !flags.has('--yes')) throw new CliError('移除需要确认：在终端中运行，或加上 --yes')
      if (!fromStdin && !flags.has('--yes') && !(await ask!(`确认移除项目 ${projectId}？[y/N] `))) {
        out('已取消，没有改动。')
        return false
      }
      const result = await api(live.state, 'DELETE', `cli/projects/${encodeURIComponent(projectId)}`)
      out(flags.has('--json') || fromStdin ? JSON.stringify(result) : '已移除项目。')
      return true
    }
  }

  const ask = io.stdout.isTTY ? io.confirm : undefined
  if (!ask && !flags.has('--yes')) throw new CliError('移除需要确认：在终端中运行，或加上 --yes')
  const lock = await lockStopped(dataDir, PROJECT_REMOVE_RUNNING)
  try {
    const config = await HostConfig.open(dataDir)
    const settings = config.settings()
    const record = settings.workspaces.find(item => item.id === projectId)
    if (!record) throw new CliError(`找不到项目 ${projectId}`)
    const index = folder ? record.folders.findIndex(item => item.id === folderId) : -1
    if (folder && index < 0) throw new CliError(`项目「${record.name}」中没有文件夹 ${folderId}`)
    if (folder && record.folders.length === 1) throw new CliError('项目至少要有一个文件夹；要移除整个项目，请用 project remove')
    const folders = record.folders.filter((_, position) => position !== index)
    if (index === 0) {
      // The next folder becomes primary; it may not be another project's primary folder or the start directory.
      const others = [
        { id: 'default', name: '默认文件夹', path: (await offlineProjectContext(dataDir, flags, io)).workspaceRoot },
        ...settings.workspaces
          .filter(item => item.id !== record.id)
          .map(item => ({ id: item.id, name: item.name, path: item.folders[0].path })),
      ]
      const verdict = await checkProjectFolders([folders[0].path], { existing: others })
      if (!verdict.ok) throw new CliError(verdict.error.message)
    }
    out(folder ? `将从项目「${record.name}」中移除 ${record.folders[index].path}。` : `将移除项目「${record.name}」（${record.id}）。`)
    out('文件夹中的文件不会被删除；用到它的已有会话不能继续。')
    if (!flags.has('--yes') && !(await ask!('确认移除？[y/N] '))) {
      out('已取消，没有改动。')
      return false
    }
    await refuseRunningHost(dataDir, PROJECT_REMOVE_RUNNING)
    const audit = await AuditLog.open(join(dataDir, 'audit'))
    try {
      const removed = folder ? record.folders[index] : undefined
      const pathHash = sha256Hex(removed ? removed.path : await realpath(record.path).catch(() => record.path))
      await audit
        .append(
          removed
            ? {
                action: 'workspace.folder-removed',
                actor: CLI_ACTOR,
                target: record.id,
                stepup: 'offline',
                detail: { workspaceId: record.id, folderId: removed.id, pathHash },
              }
            : {
                action: 'workspace.removed',
                actor: CLI_ACTOR,
                target: record.id,
                stepup: 'offline',
                detail: { workspaceId: record.id, pathHash },
              },
        )
        .catch(() => io.stderr.write('审计记录写入失败；移除只收回权限，照常进行。\n'))
      await config.updateSettings(
        draft => {
          if (!removed) {
            draft.workspaces = draft.workspaces.filter(item => item.id !== record.id)
            if (draft.defaults.workspaceId === record.id) delete draft.defaults.workspaceId
            return
          }
          const target = draft.workspaces.find(item => item.id === record.id)
          if (!target) throw new CliError(`找不到项目 ${record.id}`)
          target.folders = folders
          target.path = folders[0].path
        },
        async (next, commit) => {
          const before = sha256Hex(canonicalJson(config.settings()))
          const after = sha256Hex(canonicalJson(next))
          if (before !== after)
            await audit.append({ action: 'settings.changed', actor: CLI_ACTOR, detail: { before, after } }).catch(() => {})
          await commit()
        },
      )
    } finally {
      await audit.close()
    }
    out(folder ? '已移除这个文件夹。' : '已移除项目。')
    return true
  } finally {
    await lock.release()
  }
}

/** Reads a single UTF-8 JSON object from piped stdin (bounded to 128 KiB). */
async function readStdinJsonObject(io: CliIO): Promise<Record<string, unknown>> {
  const raw = (await io.readSecret('')).trim()
  if (!raw) return {}
  if (Buffer.byteLength(raw, 'utf8') > 128 * 1024) throw new CliError('标准输入内容过长')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CliError('标准输入不是有效的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('标准输入必须为 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

async function resolveHostSpawnArgs(options: {
  dataDir: string
  development: boolean
  allowUpgrade: boolean
  headless?: boolean
  port?: string
  workspace?: string
}): Promise<string[]> {
  const codeRoot = latchCodeRoot()
  const distEntry = join(codeRoot, 'dist/start.js')
  const scriptEntry = join(codeRoot, 'apps/host/scripts/start.ts')
  const entry = existsSync(distEntry) ? distEntry : existsSync(scriptEntry) ? scriptEntry : undefined
  if (!entry) throw new CliError('找不到 Latch Host 启动入口文件')

  const recorded = await readProjectContext(options.dataDir)
  const args = ['--disable-sigusr1', entry, '--data-dir', options.dataDir]
  if (options.development) args.push('--dev')
  if (options.allowUpgrade) args.push(ALLOW_UPGRADE)
  if (options.port) args.push('--port', options.port)
  const workspace = options.workspace ?? recorded?.workspaceRoot
  if (workspace) args.push('--workspace', workspace)
  if (process.platform === 'linux' || options.headless) args.push('--headless')
  return args
}

const NODE_FLOORS: ReadonlyArray<readonly [number, number, number]> = [
  [22, 23, 4],
  [24, 22, 1],
  [26, 12, 1],
]
const LAST_PINNED_NODE_MAJOR = Math.max(...NODE_FLOORS.map(([major]) => major))

function isCompatibleNodeVersion(version: string): boolean {
  const cleaned = version.replace(/^v/u, '')
  if (!/^\d+\.\d+\.\d+$/u.test(cleaned)) return false
  const [major, minor, patch] = cleaned.split('.').map(Number)
  if (major === undefined || minor === undefined || patch === undefined) return false
  if (major > LAST_PINNED_NODE_MAJOR) return true
  const floor = NODE_FLOORS.find(([m]) => m === major)
  return Boolean(floor && (minor > floor[1] || (minor === floor[1] && patch >= floor[2])))
}

async function buildHostDoctorReport({
  dataDir,
  dataDirSource,
  env,
}: {
  dataDir: string
  dataDirSource: LatchPaths['dataDirSource']
  env: NodeJS.ProcessEnv
}): Promise<RemoteHostDoctorReport> {
  const issues: RemoteHostDoctorIssue[] = []
  const manifest = JSON.parse(await readFile(join(latchCodeRoot(), 'package.json'), 'utf8')) as { version?: string }
  const version = typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  const uiMode = existsSync(join(latchCodeRoot(), 'dist/web/index.html')) ? 'bundled' : 'headless'
  const platform: RemoteHostDoctorReport['platform'] =
    process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'other'
  const nodeVersion = process.versions.node
  const nodeCompatible = isCompatibleNodeVersion(nodeVersion)
  if (!nodeCompatible) {
    issues.push({
      level: 'error',
      code: 'node-incompatible',
      message: `当前 Node.js 版本（v${nodeVersion}）低于安全基线`,
      hint: '请升级至受支持的 Node.js 版本（如 24.22.1+）',
    })
  }

  const dataStat = await lstat(dataDir).catch(() => undefined)
  if (dataStat) {
    if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) {
      issues.push({
        level: 'error',
        code: 'data-dir-invalid',
        message: '数据目录必须是普通文件夹，不能是符号链接',
      })
    } else if ((dataStat.mode & 0o077) !== 0) {
      issues.push({
        level: 'warn',
        code: 'data-dir-permissions',
        message: '数据目录权限过宽，同机其他用户可能可访问',
        hint: `建议运行 chmod 700 "${dataDir}"`,
      })
    }
  }

  const state = await readHostState(dataDir)
  const info = state && (await verifyHostState(state))
  const lock = info ? undefined : await readDataDirLock(dataDir)
  const recorded = state || info ? undefined : await readRecordedPid(dataDir)
  const unknown =
    (state && processAlive(state.pid))
    || (lock && (!lock.holder || lock.held))
    || (recorded?.present && (recorded.pid === undefined || processAlive(recorded.pid)))
  const hostStatus: RemoteHostDoctorReport['hostStatus'] = info ? 'running' : unknown ? 'unverified' : 'stopped'
  const needsRestart = Boolean(info && PACKAGED && !(await hostMatchesInstalledBuild(info)))
  if (hostStatus === 'stopped') {
    issues.push({
      level: 'warn',
      code: 'host-stopped',
      message: 'Latch Host 当前未运行',
      hint: '运行 latch host serve --daemon 启动',
    })
  } else if (hostStatus === 'unverified') {
    issues.push({
      level: 'error',
      code: 'host-unverified',
      message: '无法通过 host.sock 核对运行中的 Host 状态',
      hint: '请检查 host.log 或清理残留进程后重启',
    })
  } else if (needsRestart) {
    issues.push({
      level: 'warn',
      code: 'host-needs-restart',
      message: '磁盘上的 Latch 版本已更新，当前进程仍在运行旧版本',
      hint: '空闲后运行 latch host restart',
    })
  }

  let systemd: RemoteHostDoctorReport['systemd']
  let systemdLinger: boolean | undefined
  if (platform === 'linux' && dataDirSource === 'default') {
    const unitPath = join(env.HOME || homedir(), '.config/systemd/user', 'latch-host.service')
    const hasUnit = (await lstat(unitPath).catch(() => undefined))?.isFile() === true
    const show = await run('systemctl', ['--user', 'show', 'latch-host.service', '--property=ActiveState'], {
      env,
      timeout: 3_000,
    }).catch(() => undefined)
    if (!show) {
      systemd = 'unavailable'
    } else if (!hasUnit) {
      systemd = 'not-installed'
    } else {
      const activeLine = show.stdout
        .split('\n')
        .find(line => line.startsWith('ActiveState='))
        ?.slice(12)
        .trim()
      systemd = activeLine === 'active' ? 'active' : activeLine === 'failed' ? 'failed' : 'inactive'
      if (systemd === 'failed') {
        issues.push({
          level: 'warn',
          code: 'systemd-failed',
          message: 'systemd 用户服务处于失败状态',
          hint: '运行 systemctl --user status latch-host.service 查看详情',
        })
      }
    }
    const user = env.USER || env.LOGNAME
    if (user && /^[A-Za-z0-9._-]+$/u.test(user)) {
      const linger = await run('loginctl', ['show-user', user, '-p', 'Linger'], { env, timeout: 3_000 }).catch(() => undefined)
      if (linger) {
        systemdLinger = linger.stdout.trim() === 'Linger=yes'
        if (systemd === 'active' && !systemdLinger) {
          issues.push({
            level: 'warn',
            code: 'systemd-no-linger',
            message: '未开启 systemd linger，SSH 断开且无登录会话时后台 Host 可能退出',
            hint: `运行 loginctl enable-linger ${user}`,
          })
        }
      }
    }
  }

  let projectsCount: number | undefined
  let harnessesReady: number | undefined
  let harnessesTotal: number | undefined
  let providersCount: number | undefined
  if (state && info) {
    const [projectsRes, harnessesRes, providersRes] = await Promise.all([
      api(state, 'GET', 'cli/projects').catch(() => undefined) as Promise<{ workspaces?: WorkspaceInfo[] } | undefined>,
      api(state, 'GET', 'cli/harnesses').catch(() => undefined) as Promise<{ harnesses?: RemoteHarnessEntry[] } | undefined>,
      api(state, 'GET', 'cli/providers').catch(() => undefined) as Promise<{ providers?: RemoteProviderSummary[] } | undefined>,
    ])
    if (Array.isArray(projectsRes?.workspaces)) {
      projectsCount = projectsRes.workspaces.filter(item => item.id !== 'default').length
    }
    if (Array.isArray(harnessesRes?.harnesses)) {
      harnessesTotal = harnessesRes.harnesses.length
      harnessesReady = harnessesRes.harnesses.filter(item => item.enabled && item.status === 'ready').length
      if (harnessesReady === 0) {
        issues.push({
          level: 'warn',
          code: 'no-ready-harness',
          message: '当前没有已启用且就绪的 Harness',
          hint: '在桌面端「设置 › Harness」或运行 latch harness list 检查可用命令',
        })
      }
    }
    if (Array.isArray(providersRes?.providers)) {
      providersCount = providersRes.providers.length
    }
  }

  const fallbackIdentity = info?.hostId ?? (await loadOrCreateHostIdentity(dataDir, { existingOnly: true }).catch(() => undefined))?.hostId
  return {
    version,
    apiVersion: HOST_API_VERSION,
    uiMode,
    platform,
    arch: process.arch,
    nodeVersion,
    nodeCompatible,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    dataDir,
    hostStatus,
    ...(fallbackIdentity ? { hostId: fallbackIdentity } : {}),
    ...(info ? { pid: info.pid, needsRestart } : {}),
    ...(systemd ? { systemd } : {}),
    ...(systemdLinger !== undefined ? { systemdLinger } : {}),
    ...(projectsCount !== undefined ? { projectsCount } : {}),
    ...(harnessesReady !== undefined ? { harnessesReady } : {}),
    ...(harnessesTotal !== undefined ? { harnessesTotal } : {}),
    ...(providersCount !== undefined ? { providersCount } : {}),
    issues,
  }
}

const MAX_LOG_READ_BYTES = 128 * 1024

async function readRedactedHostLogs(dataDir: string, maxLines: number): Promise<RemoteHostLogsResult> {
  const logPath = join(dataDir, 'host.log')
  let handle: FileHandle | undefined
  try {
    handle = await open(logPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) return { lines: [], truncated: false }
    const start = Math.max(0, info.size - MAX_LOG_READ_BYTES)
    const length = info.size - start
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    const raw = buffer.subarray(0, bytesRead).toString('utf8')
    let split = raw.split(/\r?\n/u)
    if (start > 0 && split.length > 1) split = split.slice(1)
    if (split.length > 0 && split[split.length - 1] === '') split.pop()
    const truncated = start > 0 || split.length > maxLines
    const tail = split.slice(-maxLines).map(line => redactKnownSecrets(redactSecrets(line)))
    return { lines: tail, truncated }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { lines: [], truncated: false }
    throw new CliError('无法读取 host.log 日志文件')
  } finally {
    await handle?.close()
  }
}

/**
 * Runs the Latch Host in the foreground with `--disable-sigusr1` so a supervisor (`systemd --user` `Type=simple`)
 * directly owns its main PID, forwards `SIGTERM`/`SIGINT` cleanly, and never orphans or kills a daemonized child.
 */
async function runHostForeground(options: {
  dataDir: string
  development: boolean
  allowUpgrade: boolean
  headless?: boolean
  port?: string
  workspace?: string
  env: NodeJS.ProcessEnv
  cwd: string
}): Promise<number> {
  const args = await resolveHostSpawnArgs(options)
  await mkdir(options.dataDir, { recursive: true, mode: 0o700 })
  return await new Promise<number>((done, fail) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
    })
    const forwardTerm = () => {
      if (!child.killed) child.kill('SIGTERM')
    }
    const forwardInt = () => {
      if (!child.killed) child.kill('SIGINT')
    }
    process.on('SIGTERM', forwardTerm)
    process.on('SIGINT', forwardInt)
    const cleanup = () => {
      process.off('SIGTERM', forwardTerm)
      process.off('SIGINT', forwardInt)
    }
    child.once('error', error => {
      cleanup()
      fail(new CliError(`无法启动 Latch Host：${error.message}`))
    })
    child.once('exit', (code, signal) => {
      cleanup()
      if (signal) done(signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1)
      else done(code ?? 1)
    })
  })
}

type ManagedHost = Pick<HostInfo, 'pid' | 'hostId' | 'instanceId' | 'activeSessions' | 'activity' | 'terminals'>

/** The service runs the foreground CLI, which owns the socket-verified Host child. */
export async function restartManagedSystemdHost({
  dataDirSource,
  previous,
  env,
  force,
  readHost,
}: {
  dataDirSource: LatchPaths['dataDirSource']
  previous: ManagedHost
  env: NodeJS.ProcessEnv
  force: boolean
  readHost: () => Promise<ManagedHost | undefined>
}): Promise<ManagedHost | undefined> {
  if (dataDirSource !== 'default') return undefined
  const unit = 'latch-host.service'
  const unitPath = join(env.HOME || homedir(), '.config/systemd/user', unit)
  if (!(await lstat(unitPath).catch(() => undefined))?.isFile()) return undefined
  const text = await readFile(unitPath, 'utf8')
  if (!text.split(/\r?\n/u).includes('# Managed-By: latch-ssh')) return undefined
  const supervisor = async (pid: number) => {
    const status = await run('systemctl', ['--user', 'show', unit, '--property=ActiveState,MainPID,FragmentPath'], {
      env,
      timeout: 5_000,
    }).catch(() => undefined)
    if (!status) throw new CliError('无法核对 Latch 用户服务，请检查 systemctl --user status latch-host.service 后重试。')
    const lines = status.stdout.split('\n')
    if (lines.includes('ActiveState=inactive') || lines.includes('ActiveState=failed')) return false
    const mainPid = Number(lines.find(line => line.startsWith('MainPID='))?.slice(8))
    const proc = mainPid === pid ? undefined : await readFile(`/proc/${pid}/status`, 'utf8').catch(() => undefined)
    const parent = Number(proc?.match(/^PPid:\s+(\d+)$/mu)?.[1])
    if (
      !lines.includes('ActiveState=active')
      || !lines.includes('FragmentPath=' + unitPath)
      || !(mainPid > 1)
      || (mainPid !== pid && mainPid !== parent)
    ) {
      throw new CliError('无法确认用户服务正在管理所选 Host，未重启。请核对服务和数据目录。')
    }
    return true
  }
  if (!(await supervisor(previous.pid))) return undefined
  const current = await readHost()
  if (!current || current.pid !== previous.pid || current.instanceId !== previous.instanceId || current.hostId !== previous.hostId) {
    throw new CliError('所选 Host 已变化，未重启。请重新连接后再试。')
  }
  if (!force && (current.activity?.running ?? current.activeSessions) + (current.activity?.waiting ?? 0) + (current.terminals ?? 0) > 0) {
    throw new CliError('Host 刚刚开始处理新任务，未重启。请在空闲后再试。')
  }
  await run('systemctl', ['--user', 'restart', unit], { env, timeout: 15_000 })
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const next = await readHost()
    if (next && next.hostId !== previous.hostId) throw new CliError('重启后 Host 身份已更改，请核对数据目录。')
    if (next && next.pid !== previous.pid && next.instanceId !== previous.instanceId && (await supervisor(next.pid))) return next
    await new Promise(done => setTimeout(done, 150))
  }
  throw new CliError('未能确认 systemd 已启动新的 Latch Host 实例，请检查 systemctl --user status latch-host.service。')
}

/**
 * Spawns the Latch Host in the background with `--disable-sigusr1` first and waits until `host.json` + `host.sock`
 * answer `host-info`. Reuses the previously recorded workspace directory when none is passed explicitly.
 */
async function startHostDaemon(options: {
  dataDir: string
  development: boolean
  allowUpgrade: boolean
  headless?: boolean
  port?: string
  workspace?: string
  env: NodeJS.ProcessEnv
  cwd: string
}): Promise<{ state: HostState; info: HostInfo }> {
  const args = await resolveHostSpawnArgs(options)

  await mkdir(options.dataDir, { recursive: true, mode: 0o700 })
  const logHandle = await open(join(options.dataDir, 'host.log'), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600)
  try {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
    })
    child.unref()
  } finally {
    await logHandle.close()
  }

  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const state = await readHostState(options.dataDir)
    const info = state && (await verifyHostState(state))
    if (state && info) return { state, info }
    await new Promise(done => setTimeout(done, 150))
  }
  throw new CliError('Latch Host 未在 15 秒内启动就绪，请检查 host.log')
}

/** One line from a terminal without echo, or all of piped stdin. */
function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY) {
    return new Promise((done, fail) => {
      const chunks: Buffer[] = []
      stdin.on('data', chunk => chunks.push(Buffer.from(chunk)))
      stdin.once('end', () => done(Buffer.concat(chunks).toString('utf8')))
      stdin.once('error', fail)
    })
  }
  process.stderr.write(prompt)
  return new Promise((done, fail) => {
    let value = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const finish = (error?: Error) => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
      process.stderr.write('\n')
      if (error) fail(error)
      else done(value)
    }
    const onData = (text: string) => {
      for (const char of text) {
        if (char === '\r' || char === '\n') {
          finish()
          return
        }
        if (char === '\u0003') {
          finish(new CliError('已取消'))
          return
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else value += char
      }
    }
    stdin.on('data', onData)
  })
}

/** One visible line from the terminal; Ctrl+C cancels it. */
async function readLine(prompt: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
  const controller = new AbortController()
  lines.once('SIGINT', () => {
    controller.abort()
  })
  try {
    return await lines.question(prompt, { signal: controller.signal })
  } catch {
    throw new CliError('已取消，没有修改任何设置')
  } finally {
    lines.close()
  }
}

function isCliEntry(): boolean {
  if (!process.argv[1]) return false
  try {
    // macOS resolves /var to /private/var in module URLs; the installed command can also be invoked through a symlink.
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return false
  }
}

if (isCliEntry()) {
  process.exitCode = await runLatch(process.argv.slice(2), {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    readSecret,
    confirm: async prompt => /^(y|yes)$/iu.test((await readLine(prompt)).trim()),
    readLine,
    env: process.env,
    cwd: process.cwd(),
  })
}
