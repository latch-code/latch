import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir, uptime } from 'node:os'
import { createServer, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '@latch-code/protocol'
import { bootTime } from '@latch-code/core/node-kit'
import { AuditLog, verifyAuditFile } from '../src/audit.ts'
import { RelayProfiles } from '../src/relay/profiles.ts'
import { HostConfig } from '../src/config.ts'
import { writeProjectContext } from '../src/project-context.ts'
import { latchCodeRoot } from '../src/paths.ts'
import { acquireDataDirLock, readDataDirLock, writeHostState } from '../src/host-state.ts'
import { defaultPolicy } from '../src/policy.ts'
import { CliPresenceBackend } from '../src/presence.ts'
import { startServer } from '../src/server.ts'
import { runLatch, trafficReport, type CliIO } from '../scripts/latch.ts'
import { LoopHealth } from '../src/loop-health.ts'
import { TrafficMeter } from '../src/traffic.ts'
import { runRelayCommand } from '../scripts/latch-relay.ts'
import { pnpmFromEnvironment } from '../../../scripts/supply-canaries.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const run = promisify(execFile)
const TSX = resolve('node_modules/.bin/tsx')
const TSX_LOADER = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
const LATCH = resolve('apps/host/scripts/latch.ts')

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'lt-cli-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/**
 * `tty`: stdout is a terminal. `typed`: stdin is a terminal, and `answer` is what is typed at a question (`asked` records
 * each question with what stdout showed by then); `secret` is the key read from stdin either way.
 */
function cli(
  options: {
    tty?: boolean
    typed?: boolean
    answer?: string | boolean
    answers?: string[]
    secret?: string
    cwd?: string
    env?: NodeJS.ProcessEnv
    home?: string
    program?: 'latch' | 'pnpm latch'
    runEntry?: (file: string, args: string[]) => Promise<number>
  } = {},
) {
  const output = { stdout: '', stderr: '', asked: [] as Array<{ prompt: string; shown: string }>, secrets: 0 }
  const io: CliIO = {
    stdout: {
      write: (text: string) => {
        output.stdout += text
      },
      isTTY: options.tty ?? false,
    },
    stderr: {
      write: (text: string) => {
        output.stderr += text
      },
    },
    stdin: { isTTY: options.typed ?? false },
    readSecret: async () => {
      output.secrets++
      return options.secret ?? ''
    },
    readLine: async prompt => {
      output.asked.push({ prompt, shown: output.stdout })
      if (options.answers) return options.answers.shift() ?? ''
      return typeof options.answer === 'string' ? options.answer : ''
    },
    ...(options.answer !== undefined ? { confirm: async () => options.answer === true } : {}),
    env: options.env ?? {},
    cwd: options.cwd ?? tmpdir(),
    // Never the real ~/.latch/relays.
    home: options.home ?? join(tmpdir(), 'lt-cli-no-home'),
    ...(options.program ? { program: options.program } : {}),
    ...(options.runEntry ? { runEntry: options.runEntry } : {}),
  }
  return { io, output, latch: (...argv: string[]) => runLatch(argv, io) }
}

describe('installed CLI', () => {
  it('selects the same independent profile for status and stop even with daily environment settings', async () => {
    const home = await temporaryDirectory()
    const options = { home, cwd: home, env: { LATCH_DATA_DIR: join(home, 'daily') } }
    const status = cli(options)
    expect(await status.latch('status', '--dev', '--json')).toBe(0)
    const parsed = JSON.parse(status.output.stdout)
    expect(parsed.status).toBe('stopped')
    expect(parsed.dataDir).not.toBe(options.env.LATCH_DATA_DIR)
    expect(parsed.dataDir).toContain(join('dev', 'host'))
    const stop = cli(options)
    expect(await stop.latch('--dev', 'stop')).toBe(0)
    expect(stop.output.stdout).toContain(parsed.dataDir)
    expect(await cli(options).latch('--dev', 'stop', '--data-dir', options.env.LATCH_DATA_DIR)).toBe(1)
    expect(await readdir(home)).toEqual([])
    // A workspace that needs attention should never prevent bringing down the independent Host.
    await mkdir(join(home, 'Workspaces'))
    await symlink(home, join(home, 'Workspaces', 'Latch Dev'))
    expect(await cli(options).latch('--dev', 'status')).toBe(0)
    expect(await cli(options).latch('--dev', 'stop')).toBe(0)
  })
  it('names both installed and source entry points without reading Host data, and discloses group help progressively', async () => {
    const installed = cli({ program: 'latch' })
    expect(await installed.latch('--help')).toBe(0)
    expect(installed.output.stdout).toContain('用法：latch <命令>')
    expect(installed.output.stdout).toContain('latch <分组> --help')
    expect(installed.output.stdout).not.toContain('pnpm')
    const source = cli()
    expect(await source.latch('--help')).toBe(0)
    expect(source.output.stdout).toContain('用法：pnpm latch <命令>')
    for (const args of [
      ['host', '--help'],
      ['host', 'serve', '--help'],
      ['project', '-h'],
      ['help', 'provider'],
      ['plugin', '--help'],
      ['plugin', 'install', '--help'],
      ['help', 'plugin', 'tool-trust'],
      ['relay', '--help'],
    ] as const) {
      const sub = cli({ program: 'latch' })
      expect(await sub.latch(...args)).toBe(0)
      expect(sub.output.stdout).toContain('用法：latch ')
      expect(sub.output.stdout).not.toContain('pnpm')
    }
    const unknown = cli({ program: 'latch' })
    expect(await unknown.latch('bogus', '--help')).toBe(1)
    expect(unknown.output.stderr).toContain('未知命令分组「bogus」')
    const unknownSub = cli({ program: 'latch' })
    expect(await unknownSub.latch('host', 'bogus', '--help')).toBe(1)
    expect(unknownSub.output.stderr).toContain('未知子命令「host bogus」')
    const unknownHelpSub = cli({ program: 'latch' })
    expect(await unknownHelpSub.latch('help', 'host', 'bogus')).toBe(1)
    expect(unknownHelpSub.output.stderr).toContain('未知子命令「host bogus」')
    const unknownFlag = cli({ program: 'latch' })
    expect(await unknownFlag.latch('status', '--josn')).toBe(1)
    expect(unknownFlag.output.stderr).toContain('未知选项 --josn')
    const hijackDir = await temporaryDirectory()
    for (const args of [
      ['device', 'enroll', '--offline', '--code-file', '-h'],
      ['diagnostics', '--out', '-h'],
    ] as const) {
      const hijack = cli({ program: 'latch', cwd: hijackDir })
      expect(await hijack.latch(...args)).toBe(1)
      expect(hijack.output.stderr).toContain('需要一个值')
    }
    await expect(lstat(join(hijackDir, '-h'))).rejects.toMatchObject({ code: 'ENOENT' })
    const live = await runningHost()
    const offlineWhileRunning = cli({ program: 'latch', cwd: hijackDir })
    expect(await offlineWhileRunning.latch('device', 'enroll', '--offline', '--code-file', 'code.txt', '--data-dir', live.dataDir)).toBe(1)
    expect(offlineWhileRunning.output.stderr).toContain('latch stop')
    expect(offlineWhileRunning.output.stderr).not.toContain('pnpm')
    const version = cli({ program: 'latch' })
    expect(await version.latch('--version')).toBe(0)
    expect(version.output.stdout).toMatch(/^Latch \d+\.\d+\.\d+\n$/u)
  })

  it('reports a stopped temporary data directory and stops it without creating state', async () => {
    const dataDir = join(await temporaryDirectory(), 'absent')
    const status = cli({ program: 'latch' })
    expect(await status.latch('status', '--json', '--data-dir', dataDir)).toBe(0)
    expect(JSON.parse(status.output.stdout)).toEqual({
      status: 'stopped',
      dataDir,
      nodeVersion: process.versions.node,
      nodeCompatible: true,
    })
    const stop = cli({ program: 'latch' })
    expect(await stop.latch('stop', '--data-dir', dataDir)).toBe(0)
    expect(stop.output.stdout).toContain('没有正在运行的 Host')
    const start = cli({ program: 'latch' })
    expect(
      await start.latch(
        'host',
        'start',
        '--daemon',
        '--data-dir',
        dataDir,
        '--workspace',
        join(dataDir, 'project'),
        '--port',
        '0',
        '--expect-host=' + 'b'.repeat(52),
      ),
    ).toBe(1)
    expect(start.output.stderr).toContain('SSH 目标与已配对的 Host 不符')
    await expect(stat(dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports a Host only after verifying its local socket identity', async () => {
    const host = await runningHost()
    const status = cli({ program: 'latch' })
    expect(await status.latch('status', '--json', '--data-dir', host.dataDir)).toBe(0)
    expect(JSON.parse(status.output.stdout)).toMatchObject({
      status: 'running',
      pid: process.pid,
      devMode: true,
      hostId: host.host.hostId,
      socketPath: host.host.socketPath,
    })
    const wrong = cli({ program: 'latch' })
    expect(await wrong.latch('project', 'list', '--json', '--data-dir', host.dataDir, '--expect-host=' + 'b'.repeat(52))).toBe(1)
    expect(wrong.output.stderr).toContain('SSH 目标与已配对的 Host 不符')
    const match = cli({ program: 'latch' })
    expect(await match.latch('project', 'list', '--json', '--data-dir', host.dataDir, '--expect-host=' + host.host.hostId)).toBe(0)
  })

  it('reports the running Host’s installed confirmation helper without a path or a second local check', async () => {
    const t = await runningHost()
    vi.spyOn(t.presence, 'availability').mockResolvedValue({ status: 'available', backend: 'macos-helper', installedHelper: true })
    const status = cli()
    expect(await status.latch('presence', 'status', '--data-dir', t.dataDir)).toBe(0)
    expect(status.output.stdout).toBe('本机确认：可用（使用已安装的正式版确认组件）\n')
    const details = cli()
    expect(await details.latch('status', '--json', '--data-dir', t.dataDir)).toBe(0)
    expect(JSON.parse(details.output.stdout)).toMatchObject({ devMode: true, installedHelper: true })
    expect(t.presence.requests).toHaveLength(0)
  })

  it('keeps a non-interactive release directory untouched when starting a source Host would change its format', async () => {
    const dataDir = await temporaryDirectory()
    const policy = JSON.stringify({
      ...defaultPolicy('darwin'),
      presence: {
        backend: 'none',
        mode: 'identity',
        identityHash: 'a'.repeat(64),
        helperCdhash: null,
      },
    })
    await writeFile(join(dataDir, 'policy.json'), policy, { mode: 0o600 })
    const command = cli({ cwd: dataDir })
    expect(await command.latch('host', 'start', '--data-dir', dataDir)).toBe(1)
    expect(command.output.asked).toEqual([])
    expect(command.output.stderr).toContain('--allow-data-upgrade')
    expect(await readdir(dataDir)).toEqual(['policy.json'])
    expect(await readFile(join(dataDir, 'policy.json'), 'utf8')).toBe(policy)
  })
})

/** An in-process Host recorded in host.json, as start.ts would write it. */
async function runningHost(options: Parameters<typeof startTestHost>[0] = {}): Promise<TestHost> {
  const t = await startTestHost(options)
  cleanups.push(() => t.close())
  await writeHostState(t.dataDir, {
    version: 2,
    pid: process.pid,
    hostId: t.host.hostId,
    instanceId: t.host.instanceId,
    socketPath: t.host.socketPath,
    loopbackOrigin: t.host.loopbackOrigin,
    tlsOrigin: t.host.tlsOrigin ?? null,
    startedAt: t.host.startedAt,
    dataDir: t.dataDir,
  })
  return t
}

async function auditActions(
  dataDir: string,
): Promise<Array<{ action: string; actor: { listener: string; via?: string }; stepup: string }>> {
  return (await readFile(join(dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
}

/**
 * A data dir with one provider, ready for offline commands. Its policy turns local confirmation off, so no path through
 * `presence test` can ever reach the real helper.
 */
async function stoppedDataDir(): Promise<string> {
  const dataDir = join(await temporaryDirectory(), 'data')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  await writeFile(
    join(dataDir, 'policy.json'),
    JSON.stringify({ ...defaultPolicy(process.platform), presence: { backend: 'none', helperCdhash: null } }),
    { mode: 0o600 },
  )
  const config = await HostConfig.open(dataDir)
  await config.updateProviders(draft => {
    draft.push({
      id: 'lab',
      name: 'Lab',
      kind: 'openai-compatible',
      baseURL: 'https://lab.example/v1',
      apiKey: '',
      enabled: true,
      models: ['m'],
      defaultModel: 'm',
    })
  })
  return dataDir
}

/** The pid of a process that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(child, 'exit')
  return child.pid!
}

/**
 * Processes that each take the data-dir lock when told `go` and give it back when told `release`, so a test can start
 * them all at the same moment.
 */
async function lockContenders(directory: string, dataDir: string, count: number) {
  const script = join(directory, 'contender.mts')
  await writeFile(
    script,
    `import { createInterface } from 'node:readline'
import { acquireDataDirLock } from ${JSON.stringify(pathToFileURL(resolve('apps/host/src/host-state.ts')).href)}
let lock
createInterface({ input: process.stdin }).on('line', async line => {
  if (line === 'go') {
    try { lock = await acquireDataDirLock(${JSON.stringify(dataDir)}, 'cli'); console.log('held ' + lock.instanceId) }
    catch (error) { console.log('refused ' + error.code) }
  } else if (line === 'release') { await lock.release(); console.log('released') }
})
console.log('ready')
`,
  )
  return Promise.all(
    Array.from({ length: count }, async () => {
      const child: ChildProcess = spawn(process.execPath, ['--import', TSX_LOADER, script], {
        cwd: directory,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.stdin!.end()
          await once(child, 'exit')
        }
      })
      let stderr = ''
      child.stderr!.on('data', chunk => {
        stderr += String(chunk)
      })
      const lines: string[] = []
      let waiting: ((line: string) => void) | undefined
      const deliver = (line: string) => {
        if (waiting) {
          const done = waiting
          waiting = undefined
          done(line)
        } else lines.push(line)
      }
      createInterface({ input: child.stdout! }).on('line', deliver)
      child.once('exit', code => deliver(`exited ${code} ${stderr}`))
      const next = () =>
        lines.length > 0
          ? Promise.resolve(lines.shift()!)
          : new Promise<string>(done => {
              waiting = done
            })
      expect(await next()).toBe('ready')
      return { send: (line: string) => child.stdin!.write(`${line}\n`), next }
    }),
  )
}

async function snapshot(directory: string): Promise<Record<string, string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => [])
  const files = entries
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .toSorted()
  return Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(file, 'utf8')] as const)))
}

describe('latch CLI', () => {
  it('uses the last Host startup context for offline folder checks and requires an explicit start directory before the first boot', async () => {
    const root = await realpath(await temporaryDirectory())
    const start = join(root, 'actual-start')
    const agents = join(root, 'actual-agents')
    const code = join(root, 'actual-code')
    const tls = join(root, 'tls')
    await Promise.all([start, agents, code, tls].map(path => mkdir(path)))
    const dataDir = join(root, 'data')
    const t = await startTestHost({ dataDir, workspaceRoot: start, agentsDir: agents, codeRoot: code })
    cleanups.push(() => t.close())
    await t.close()
    const attempts = [start, agents]
    for (const path of attempts) {
      const attempt = cli({ cwd: root })
      expect(await attempt.latch('project', 'add', path, '--yes', '--data-dir', dataDir)).toBe(1)
      expect(attempt.output.stderr).toContain('没有加入')
    }
    const keyPath = join(tls, 'key.pem')
    await writeFile(keyPath, 'fixture path only')
    await writeProjectContext(dataDir, { workspaceRoot: start, agentsDir: agents, codeRoot: code, tlsKeyPath: keyPath })
    const blocked = cli({ cwd: root })
    expect(await blocked.latch('project', 'add', tls, '--yes', '--data-dir', dataDir)).toBe(1)
    expect(blocked.output.stderr).toContain('没有加入')
    const mismatched = cli({ cwd: root })
    expect(await mismatched.latch('project', 'add', start, '--yes', '--workspace', tls, '--data-dir', dataDir)).toBe(1)
    expect(mismatched.output.stderr).toContain('--workspace 与上次 Host 的默认文件夹不同')
    expect((await HostConfig.open(dataDir)).settings().workspaces).toEqual([])
    expect(await cli({ cwd: root }).latch('project', 'add', code, '--yes', '--data-dir', dataDir)).toBe(0)
    expect((await HostConfig.open(dataDir)).settings().workspaces).toMatchObject([{ path: code }])
    const fresh = await stoppedDataDir()
    const missing = cli({ cwd: root })
    expect(await missing.latch('project', 'add', tls, '--yes', '--data-dir', fresh)).toBe(1)
    expect(missing.output.stderr).toContain('--workspace <默认文件夹>')
    expect(await cli({ cwd: root }).latch('project', 'add', tls, '--yes', '--workspace', start, '--data-dir', fresh)).toBe(0)
  })

  it('lists and revokes devices over host.sock while the Host runs', async () => {
    const t = await runningHost()
    const phone = await t.enroll({ name: '测试手机' })
    const { output, latch } = cli()
    expect(await latch('device', 'list', '--data-dir', t.dataDir)).toBe(0)
    expect(output.stdout).toMatch(/ID\s+名称\s+连接方式\s+权限\s+状态\s+最近使用/u)
    expect(output.stdout).toContain(phone.id)
    expect(output.stdout).toMatch(/测试手机\s+回环端口\s/u)
    const json = cli()
    expect(await json.latch('device', 'list', '--json', '--data-dir', t.dataDir)).toBe(0)
    expect((JSON.parse(json.output.stdout) as Device[]).map(device => device.id)).toEqual([phone.id])
    const revoke = cli()
    expect(await revoke.latch('device', 'revoke', phone.id, '--data-dir', t.dataDir)).toBe(0)
    expect(t.host.security.devices.get(phone.id)?.status).toBe('revoked')
    expect((await auditActions(t.dataDir)).find(record => record.action === 'device.revoked')).toMatchObject({
      actor: { listener: 'unix', via: 'cli' },
    })
    const missing = cli()
    expect(await missing.latch('device', 'list', '--data-dir', await temporaryDirectory())).toBe(1)
    expect(missing.output.stderr).toContain('没有可确认的运行中 Host')
  })

  it('prints the traffic counters of the running Host as a table, or as JSON', async () => {
    const t = await runningHost()
    const browser = await t.enroll({ name: '测试浏览器' })
    await browser.json('snapshot')
    const { output, latch } = cli()
    expect(await latch('traffic', '--data-dir', t.dataDir)).toBe(0)
    expect(output.stdout).toMatch(/^统计自 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（UTC/u)
    expect(output.stdout).toMatch(/类别\s+次数\s+字节\s+平均\s+≤256B\s+≤1KiB\s+≤4KiB\s+≤16KiB\s+≤64KiB\s+≤256KiB\s+≤1MiB\s+≤4MiB\s+更大/u)
    expect(output.stdout).toMatch(/快照响应\s+1\s+[\d.]+ (?:B|KiB)/u)
    expect(output.stdout).toMatch(/事件循环延迟：p50 [\d.]+ ms，p99 [\d.]+ ms，最长 [\d.]+ ms；达到 250 ms \d+ 次，达到 1 秒 \d+ 次/u)
    expect(output.stdout).toMatch(/内存：RSS [\d.]+ MiB/u)
    expect(output.stdout).toMatch(/启动期间：p50 [\d.]+ ms.+\n {2}开始监听后：p50 [\d.]+ ms/u)
    expect(output.stdout).toMatch(/快照响应用时：平均 \d+ ms，最长 [\d.]+ ms/u)
    for (const section of ['垃圾回收：', '占用事件循环的同步工作', '最近的停顿', '最大的会话']) expect(output.stdout).toContain(section)
    expect(output.stdout).not.toContain('测试浏览器')
    const json = cli()
    expect(await json.latch('traffic', '--json', '--data-dir', t.dataDir)).toBe(0)
    expect(JSON.parse(json.output.stdout)).toMatchObject({ kinds: { snapshot: { count: 1 } }, sessions: [], connections: [] })
    const missing = cli()
    expect(await missing.latch('traffic', '--data-dir', await temporaryDirectory())).toBe(1)
    expect(missing.output.stderr).toContain('没有可确认的运行中 Host')
  })

  it('says that a Host is running only when its socket still accepts a connection and nothing answers', async () => {
    const dataDir = await temporaryDirectory()
    const socketPath = join(dataDir, 'host.sock')
    const record = {
      version: 2 as const,
      pid: process.pid,
      hostId: 'a'.repeat(52),
      instanceId: randomUUID(),
      socketPath,
      loopbackOrigin: 'http://127.0.0.1:1',
      tlsOrigin: null,
      startedAt: new Date().toISOString(),
      dataDir,
    }
    await writeHostState(dataDir, record)
    // A stale record whose pid another program now has: nothing listens, so the Host is not running.
    const stale = cli()
    expect(await stale.latch('traffic', '--data-dir', dataDir)).toBe(1)
    expect(stale.output.stderr).toContain('没有可确认的运行中 Host')
    // A Host too busy to answer: the connection is accepted and the request gets no reply.
    const held: Socket[] = []
    const busy = createServer(socket => held.push(socket))
    await new Promise<void>(resolve => busy.listen(socketPath, resolve))
    try {
      const { output, latch } = cli()
      expect(await latch('traffic', '--data-dir', dataDir)).toBe(1)
      expect(output.stderr).toContain(`Host 进程 ${process.pid} 仍在运行，但没有应答`)
      expect(output.stderr).not.toContain('请先启动 Host')
    } finally {
      for (const socket of held) socket.destroy()
      await new Promise(resolve => busy.close(resolve))
    }
  }, 20_000)

  it('prints what blocked the event loop, and still prints a summary that does not tell', () => {
    const health = new LoopHealth()
    const { loop, memory, ...unknown } = health.summary()
    health.close()
    const meter = new TrafficMeter()
    meter.tail('task-a', {
      rows: 40,
      maxRowBytes: 2 * 1024 * 1024,
      rowsOver64KiB: 3,
      rowsOver1MiB: 1,
      bytesByRole: { user: 1024, assistant: 2048, tool: 3 * 1024 * 1024, other: 0 },
      newestTurnRows: 30,
      newestTurnBytes: 3 * 1024 * 1024,
      openerBytes: 512,
    })
    const traffic = meter.summary()
    const count = { count: 2, totalMs: 640, maxMs: 600, maxUnits: 3 * 1024 * 1024 }
    const totals = {
      count: 1,
      lateMs: 900,
      cpuMs: 150,
      systemCpuMs: 20,
      gcMs: 120,
      labelledMs: 700,
      majorFaults: 7_000,
      minorFaults: 9_000,
      involuntarySwitches: 3,
    }
    const report: Parameters<typeof trafficReport>[0] = {
      ...traffic,
      ...unknown,
      loop,
      memory,
      blockers: [{ label: 'store.load.schema', ...count, startup: count, serving: { count: 0, totalMs: 0, maxMs: 0 } }],
      stalls: [
        {
          at: '2026-11-01T08:00:00.000Z',
          phase: 'startup',
          lateMs: 900,
          cpuMs: 150,
          systemCpuMs: 20,
          gcMs: 120,
          majorFaults: 7_000,
          minorFaults: 9_000,
          involuntarySwitches: 3,
          during: [{ label: 'driver.detail', ms: 700, units: 42 }],
          unattributedMs: 80,
        },
      ],
      stalled: { ...totals, startup: totals, serving: totals },
      machine: { loadAverage: [40.5, 30, 20], cpus: 10 },
      largest: [{ sessionId: 'task-a', bytes: 2048, messages: 12 }],
    }
    const text = trafficReport(report)
    expect(text).toMatch(/store\.load\.schema\s+2\s+640 ms\s+600 ms\s+640 ms\s+0 ms\s+3145728 字符/u)
    expect(text).toMatch(/2026-11-01 08:00:00\s+启动\s+900 ms\s+150 ms\s+20 ms\s+7000\s+120 ms\s+80 ms\s+driver\.detail 700 ms（42 行）/u)
    expect(text).toContain('系统负载：40.5、30、20（1、5、15 分钟），10 个逻辑 CPU。')
    expect(text).toMatch(/大部分时间 Host 没有在 CPU 上运行.+主缺页 7000 次、次缺页 9000 次/u)
    const computing = trafficReport({ ...report, stalls: report.stalls!.map(stall => ({ ...stall, cpuMs: 800 })) })
    expect(computing).not.toContain('没有在 CPU 上运行')
    expect(computing).not.toContain('内核占')
    // The time is there, but the system spent it: memory coming back in can be charged this way.
    const paging = trafficReport({ ...report, stalls: report.stalls!.map(stall => ({ ...stall, cpuMs: 800, systemCpuMs: 700 })) })
    expect(paging).toMatch(/CPU 800 ms 中内核占 700 ms：大半时间是系统在为 Host 工作/u)
    expect(text).toMatch(/task-a\s+2\.0 KiB\s+12\n/u)
    expect(text).toMatch(
      /会话尾部 1 次：平均 40 行，最多 40 行；最大一行 2\.0 MiB，超过 64 KiB 的 3 行、超过 1 MiB 的 1 行；最新一轮最多 30 行、3\.0 MiB/u,
    )

    const { startup: _startup, serving: _serving, ...delays } = loop
    const { ms: _ms, maxMs: _maxMs, finished: _f, finishedMs: _fm, finishedMaxMs: _fx, ...snapshot } = traffic.kinds.snapshot
    const { tails: _tails, ...detail } = traffic.kinds.detail
    const older = trafficReport({
      ...traffic,
      kinds: { ...traffic.kinds, snapshot: { ...snapshot, count: 1 }, detail },
      loop: delays,
      memory,
    })
    expect(older).toContain('事件循环延迟：')
    expect(older).toContain('快照响应')
    for (const section of ['启动期间', '垃圾回收', '用时', '同步工作', '停顿（', '系统负载', '最近的停顿', '最大的会话', '会话尾部'])
      expect(older).not.toContain(section)
    expect(trafficReport(traffic)).not.toContain('事件循环延迟')
  })

  it('exports diagnostics to a new 0600 file and never overwrites one', async () => {
    const t = await runningHost()
    await t.enroll({ listener: 'unix', name: '诊断测试设备' })
    const directory = await temporaryDirectory()
    const target = join(directory, 'diagnostics.json')
    const { output, latch } = cli()
    expect(await latch('diagnostics', '--out', target, '--data-dir', t.dataDir)).toBe(0)
    expect(output.stdout).toContain('已导出诊断文件')
    expect((await stat(target)).mode & 0o777).toBe(0o600)
    const text = await readFile(target, 'utf8')
    expect(JSON.parse(text)).toMatchObject({ format: 'latch-diagnostics', connections: { devices: { active: 1 } } })
    expect(text).not.toContain('诊断测试设备')
    expect(t.host.security.audit.lastOf('diagnostics.exported')).toMatchObject({ actor: { listener: 'unix', via: 'cli' } })
    const again = cli()
    expect(await again.latch('diagnostics', '--out', target, '--data-dir', t.dataDir)).toBe(1)
    expect(again.output.stderr).toContain('已存在')
    expect(await readFile(target, 'utf8')).toBe(text)
    const noOut = cli()
    expect(await noOut.latch('diagnostics', '--data-dir', t.dataDir)).toBe(1)
    expect(noOut.output.stderr).toContain('--out')
  })

  it('prints an invitation only to a terminal or a 0600 file', async () => {
    const t = await runningHost({ tls: true })
    const refused = cli()
    expect(await refused.latch('device', 'invite', '--data-dir', t.dataDir)).toBe(1)
    expect(refused.output.stderr).toContain('--code-file')
    const directory = await temporaryDirectory()
    const file = cli({ cwd: directory })
    expect(await file.latch('device', 'invite', '--scopes', 'view,run', '--code-file', 'invite.txt', '--data-dir', t.dataDir)).toBe(0)
    expect(file.output.stdout).not.toMatch(/lpi1-/)
    expect(await readFile(join(directory, 'invite.txt'), 'utf8')).toMatch(
      new RegExp(`^${t.host.tlsOrigin}/link/#pair=lpi1-[A-Z2-7]{26}\\n$`),
    )
    expect((await stat(join(directory, 'invite.txt'))).mode & 0o777).toBe(0o600)
    const tty = cli({ tty: true })
    expect(await tty.latch('device', 'invite', '--data-dir', t.dataDir)).toBe(0)
    expect(tty.output.stdout).toContain('#pair=lpi1-')
    expect(
      await cli().latch('device', 'invite', '--scopes', 'view,secrets', '--code-file', join(directory, 'x'), '--data-dir', t.dataDir),
    ).toBe(1)
    // A browser on this computer gets a loopback link, also only on a terminal or in a 0600 file.
    const loopback = cli({ cwd: directory })
    expect(await loopback.latch('device', 'invite', '--loopback', '--code-file', 'browser.txt', '--data-dir', t.dataDir)).toBe(0)
    expect(loopback.output.stdout).not.toMatch(/lpi1-/)
    const link = await readFile(join(directory, 'browser.txt'), 'utf8')
    expect(link).toMatch(new RegExp(`^${t.host.loopbackOrigin}/link/#pair=lpi1-[A-Z2-7]{26}\\n$`))
    // Without --scopes it offers what the desktop app's link offers, approving high-risk steps too, and 管理此 Host;
    // the page asks for all of it unless the person turns management down.
    const admin = ['view', 'run', 'approve:standard', 'approve:elevated', 'admin'] as const
    const browser = await t.enroll({ invitation: new URL(link.trim()).hash.slice('#pair='.length), scopes: [...admin] })
    expect(browser.device).toMatchObject({ listener: 'loopback-tcp', scopes: admin, pairedBy: { method: 'invitation' } })
    const browserTty = cli({ tty: true })
    expect(await browserTty.latch('device', 'invite', '--loopback', '--data-dir', t.dataDir)).toBe(0)
    expect(browserTty.output.stdout).toContain(`在这台电脑的浏览器中打开：${t.host.loopbackOrigin}/link/#pair=lpi1-`)
  })

  it('creates an offline enrollment code only while the Host is stopped, and the Host accepts it once', async () => {
    const t = await runningHost({ dataDir: join(await temporaryDirectory(), 'data') })
    const busy = cli({ tty: true })
    expect(await busy.latch('device', 'enroll', '--offline', '--data-dir', t.dataDir)).toBe(1)
    expect(busy.output.stderr).toContain('Host 正在运行，请先停止（pnpm stop）')
    const { dataDir } = t
    await t.close()
    await rm(join(dataDir, 'host.json'), { force: true })
    const directory = await temporaryDirectory()
    const stopped = cli({ cwd: directory })
    expect(await stopped.latch('device', 'enroll', '--offline', '--code-file', 'code.txt', '--data-dir', dataDir)).toBe(0)
    expect(stopped.output.stderr).toContain('离线连接依赖本机此刻没有恶意的同用户进程')
    expect(stopped.output.stdout).toContain(
      '从终端直接启动 Latch 桌面端（pnpm desktop）后，在它的连接页面填写离线连接码。浏览器与手机不接受离线连接码。',
    )
    const code = (await readFile(join(directory, 'code.txt'), 'utf8')).trim()
    expect(code).toMatch(/^lpo1-[A-Z2-7]{26}$/)
    expect((await stat(join(directory, 'code.txt'))).mode & 0o777).toBe(0o600)
    expect((await auditActions(dataDir)).at(-1)).toMatchObject({ action: 'offline.ticket.created', actor: { listener: 'cli', via: 'cli' } })

    const again = await startTestHost({ dataDir, presenceMode: 'unavailable' })
    cleanups.push(() => again.close())
    // Only the desktop app's socket takes the code; a browser's loopback port is refused without using it up.
    await expect(again.enroll({ offlineCode: code })).rejects.toMatchObject({ status: 403, body: { error: 'offline-code-invalid' } })
    const device = await again.enroll({ listener: 'unix', offlineCode: code })
    expect(device.device).toMatchObject({ listener: 'unix', pairedBy: { method: 'offline' } })
    await expect(again.enroll({ listener: 'unix', offlineCode: code })).rejects.toMatchObject({
      status: 403,
      body: { error: 'offline-code-invalid' },
    })
  })

  it('sets a provider key offline, bound to the provider origin and path, confirming its address, audited', async () => {
    const dataDir = join(await temporaryDirectory(), 'data')
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const config = await HostConfig.open(dataDir)
    await config.updateProviders(draft => {
      draft.push({
        id: 'lab',
        name: 'Lab',
        kind: 'openai-compatible',
        baseURL: 'http://127.0.0.1:9/v1',
        apiKey: '',
        enabled: true,
        models: ['m'],
        defaultModel: 'm',
      })
    })
    // Piped input confirms an address only when --expect-url names it; the facts are printed before the key is read.
    const refused = cli({ secret: 'sk-offline-secret\n' })
    expect(await refused.latch('provider', 'set-key', 'lab', '--data-dir', dataDir)).toBe(1)
    expect(refused.output.stderr).toContain('非交互环境中不能确认地址')
    expect(refused.output.secrets).toBe(0)
    expect((await HostConfig.open(dataDir)).provider('lab')?.apiKey).toBe('')
    const { output, latch } = cli({ secret: 'sk-offline-secret\n' })
    expect(await latch('provider', 'set-key', 'lab', '--data-dir', dataDir, '--expect-url', 'http://127.0.0.1:9/v1/')).toBe(0)
    expect(output.stdout).toContain('  地址：http://127.0.0.1:9/v1\n')
    expect(output.stdout).toContain('  出站许可：允许 Host 访问 127.0.0.1:9（这台电脑上的地址）\n')
    expect(output.stdout).toContain('只发往 http://127.0.0.1:9/v1')
    expect(output.stdout).toContain('已确认模型服务地址 http://127.0.0.1:9/v1。')
    expect(output.stdout).toContain('已允许 Host 访问 127.0.0.1:9。')
    expect(output.stdout + output.stderr).not.toContain('sk-offline-secret')
    expect((await HostConfig.open(dataDir)).provider('lab')).toMatchObject({
      apiKey: 'sk-offline-secret',
      keyOrigin: 'http://127.0.0.1:9',
      keyPath: '/v1',
    })
    const policy = JSON.parse(await readFile(join(dataDir, 'policy.json'), 'utf8')) as {
      confirmedAddresses: string[]
      hostEgressAllow: string[]
    }
    expect(policy).toMatchObject({ confirmedAddresses: ['http://127.0.0.1:9/v1'], hostEgressAllow: ['127.0.0.1:9'] })
    // The key's record, then the policy change that confirms its address; both offline.
    expect((await auditActions(dataDir)).slice(-2)).toMatchObject([
      { action: 'provider.secret.set', stepup: 'offline', actor: { listener: 'cli' } },
      {
        action: 'policy.changed',
        stepup: 'offline',
        actor: { listener: 'cli' },
        detail: { fields: ['confirmedAddresses', 'hostEgressAllow'] },
      },
    ])
    expect(await cli({ secret: 'x' }).latch('provider', 'set-key', 'missing', '--data-dir', dataDir)).toBe(1)
    expect(await cli({ secret: '' }).latch('provider', 'set-key', 'lab', '--data-dir', dataDir)).toBe(1)
  })

  it('confirms a model-service address offline once, and says when there is nothing to confirm', async () => {
    const dataDir = join(await temporaryDirectory(), 'data')
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const service = (id: string, baseURL: string) => ({
      id,
      name: id,
      kind: 'openai-compatible' as const,
      baseURL,
      apiKey: '',
      enabled: true,
      models: ['m'],
      defaultModel: 'm',
    })
    await (
      await HostConfig.open(dataDir)
    ).updateProviders(draft => {
      draft.push(service('ollama', 'http://127.0.0.1:11434/v1'), service('openai', 'https://api.openai.com/v1'))
    })
    const first = cli({ typed: true, answer: 'y' })
    expect(await first.latch('provider', 'confirm', 'ollama', '--data-dir', dataDir)).toBe(0)
    expect(first.output.asked).toHaveLength(1)
    expect(first.output.asked[0]!.shown).toContain('  地址：http://127.0.0.1:11434/v1\n')
    expect(first.output.asked[0]!.shown).toContain('  出站许可：允许 Host 访问 127.0.0.1:11434（这台电脑上的地址）\n')
    expect(first.output.stdout).toContain('已确认 ollama 的地址 http://127.0.0.1:11434/v1，启动 Host 后可以使用。')
    expect(first.output.stdout).toContain('已允许 Host 访问 127.0.0.1:11434。')
    const again = cli({ typed: true, answer: 'y' })
    expect(await again.latch('provider', 'confirm', 'ollama', '--data-dir', dataDir)).toBe(0)
    expect(again.output.stdout).toContain('ollama 的地址 http://127.0.0.1:11434/v1 已经确认过。')
    expect(again.output.asked).toEqual([])
    const preset = cli()
    expect(await preset.latch('provider', 'confirm', 'openai', '--data-dir', dataDir)).toBe(0)
    expect(preset.output.stdout).toContain('https://api.openai.com:443 是预置服务商的地址，不需要确认。')
    expect(await cli().latch('provider', 'confirm', 'missing', '--data-dir', dataDir)).toBe(1)
    const policy = JSON.parse(await readFile(join(dataDir, 'policy.json'), 'utf8')) as { confirmedAddresses: string[] }
    expect(policy.confirmedAddresses).toEqual(['http://127.0.0.1:11434/v1'])
    expect((await auditActions(dataDir)).filter(record => record.action === 'policy.changed')).toHaveLength(1)
  })

  it('shows what an offline confirmation adds and writes nothing unless it is approved', async () => {
    const dataDir = await stoppedDataDir()
    await (
      await HostConfig.open(dataDir)
    ).updateProviders(draft => {
      draft.push({
        id: 'ollama',
        name: 'Ollama\u202e',
        kind: 'openai-compatible',
        baseURL: 'http://192.168.1.1/cgi-bin',
        apiKey: '',
        enabled: true,
        models: ['m'],
        defaultModel: 'm',
      })
    })
    const policyFile = join(dataDir, 'policy.json')
    const before = await readFile(policyFile, 'utf8')
    const preview = [
      '将确认模型服务「Ollama\\u{202E}」（ollama）的地址：',
      '  地址：http://192.168.1.1/cgi-bin',
      '  确认的范围：http://192.168.1.1:80/cgi-bin（只有这个源与路径；同一源下的其他路径要另行确认）',
      '  出站许可：允许 Host 访问 192.168.1.1:80（局域网或私网地址）',
      '  注意：这个地址不使用 HTTPS，发给它的内容会以明文经过网络。',
    ]
    const refusals: Array<[ReturnType<typeof cli>, string[], string]> = [
      // Piped input never answers; the facts are still printed, so a log shows what was not confirmed.
      [cli(), [], '非交互环境中不能确认地址'],
      [cli({ typed: true, answer: 'n' }), [], '已取消，没有修改任何设置'],
      [cli({ typed: true, answer: '' }), [], '已取消，没有修改任何设置'],
      [
        cli(),
        ['--expect-url', 'http://192.168.1.1/other'],
        '--expect-url 与模型服务的地址不一致（服务的地址是 http://192.168.1.1:80/cgi-bin）',
      ],
      [cli(), ['--expect-url', 'http://192.168.1.1:80/'], '--expect-url 与模型服务的地址不一致'],
    ]
    for (const [run, extra, reason] of refusals) {
      expect(await run.latch('provider', 'confirm', 'ollama', '--data-dir', dataDir, ...extra)).toBe(1)
      for (const line of preview) expect(run.output.stdout).toContain(`${line}\n`)
      expect(run.output.stderr).toContain(reason)
      expect(await readFile(policyFile, 'utf8')).toBe(before)
    }
    expect(refusals[0]![0].output.asked).toEqual([])
    expect(await readFile(join(dataDir, 'audit', 'audit.jsonl'), 'utf8').catch(() => '')).not.toContain('policy.changed')

    const approved = cli({ typed: true, answer: ' Y ' })
    expect(await approved.latch('provider', 'confirm', 'ollama', '--data-dir', dataDir)).toBe(0)
    expect(approved.output.asked.map(item => item.prompt)).toEqual(['确认以上地址？输入 y 确认，其他任意内容取消：'])
    for (const line of preview) expect(approved.output.asked[0]!.shown).toContain(`${line}\n`)
    const policy = JSON.parse(await readFile(policyFile, 'utf8')) as { confirmedAddresses: string[]; hostEgressAllow: string[] }
    expect(policy).toMatchObject({ confirmedAddresses: ['http://192.168.1.1:80/cgi-bin'], hostEgressAllow: ['192.168.1.1:80'] })
    expect((await auditActions(dataDir)).filter(record => record.action === 'policy.changed')).toMatchObject([
      { stepup: 'offline', actor: { listener: 'cli' } },
    ])
  })

  it('names the address a key confirms in the key prompt, and confirms nothing piped without --expect-url', async () => {
    const dataDir = await stoppedDataDir()
    const typed = cli({ typed: true, secret: 'sk-typed\n' })
    const prompts: string[] = []
    typed.io.readSecret = async prompt => {
      prompts.push(prompt)
      return 'sk-typed\n'
    }
    expect(await typed.latch('provider', 'set-key', 'lab', '--data-dir', dataDir)).toBe(0)
    expect(prompts).toEqual(['Lab 的 API Key（只发往 https://lab.example:443/v1；保存即确认上面的地址）：'])
    expect(typed.output.stdout).toContain('  确认的范围：https://lab.example:443/v1（只有这个源与路径；同一源下的其他路径要另行确认）\n')
    expect(typed.output.stdout).toContain('已确认模型服务地址 https://lab.example:443/v1。')
    // Confirmed now: a new key asks nothing more and names no address to confirm.
    const replaced = cli({ secret: 'sk-replaced\n' })
    expect(await replaced.latch('provider', 'set-key', 'lab', '--data-dir', dataDir)).toBe(0)
    expect(replaced.output.stdout).not.toContain('将确认模型服务')
    expect((await HostConfig.open(dataDir)).provider('lab')?.apiKey).toBe('sk-replaced')
  })

  it('refuses every offline command while a starting Host holds the data-dir lock, before host.json exists', async () => {
    const dataDir = await stoppedDataDir()
    const directory = await temporaryDirectory()
    const host = await acquireDataDirLock(dataDir, 'host')
    cleanups.push(() => host.release())
    const before = await snapshot(dataDir)
    const commands = [
      ['device', 'enroll', '--offline', '--code-file', 'code.txt'],
      ['provider', 'set-key', 'lab'],
      ['presence', 'status'],
      ['presence', 'test'],
      ...(process.platform === 'darwin' ? [['presence', 'repin']] : []),
    ]
    for (const command of commands) {
      const { output, latch } = cli({ cwd: directory, secret: 'sk-during-startup\n' })
      expect(await latch(...command, '--data-dir', dataDir)).toBe(1)
      expect(output.stderr).toContain('这个数据目录已有 Host 在运行或正在启动')
      expect(output.stderr).toContain(
        `请先停止它（pnpm stop），或使用其他 --data-dir；如果确认没有 Host 在运行，删除锁文件 ${join(dataDir, 'host.lock')} 后重试。`,
      )
    }
    expect(await snapshot(dataDir)).toEqual(before)
    await expect(lstat(join(directory, 'code.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    await host.release()
    expect(await cli({ cwd: directory }).latch('device', 'enroll', '--offline', '--code-file', 'code.txt', '--data-dir', dataDir)).toBe(0)
    await expect(lstat(join(dataDir, 'host.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('takes over a lock whose process is gone, and never one it cannot read or that a live command holds', async () => {
    const dataDir = await stoppedDataDir()
    const directory = await temporaryDirectory()
    const lockPath = join(dataDir, 'host.lock')
    await writeFile(lockPath, JSON.stringify({ pid: await deadPid(), instanceId: randomUUID(), role: 'host' }), { mode: 0o600 })
    expect(await cli({ cwd: directory }).latch('device', 'enroll', '--offline', '--code-file', 'one.txt', '--data-dir', dataDir)).toBe(0)
    await expect(lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(lockPath, JSON.stringify({ pid: process.pid, instanceId: randomUUID(), role: 'cli' }), { mode: 0o600 })
    const busy = cli({ cwd: directory })
    expect(await busy.latch('device', 'enroll', '--offline', '--code-file', 'two.txt', '--data-dir', dataDir)).toBe(1)
    expect(busy.output.stderr).toContain('另一个 latch 命令正在使用这个数据目录')
    expect(busy.output.stderr).toContain(`删除锁文件 ${lockPath} 后重试`)
    await rm(lockPath)

    for (const plant of [() => writeFile(lockPath, '{"pid":', { mode: 0o600 }), () => symlink(join(directory, 'elsewhere'), lockPath)]) {
      await plant()
      const invalid = cli({ cwd: directory, secret: 'sk-x\n' })
      expect(await invalid.latch('provider', 'set-key', 'lab', '--data-dir', dataDir)).toBe(1)
      expect(invalid.output.stderr).toContain(
        `数据目录锁 ${lockPath} 无法读取。请先停止 Host（pnpm stop）；如果确认没有 Host 或 latch 命令在使用这个目录，删除该文件后重试。`,
      )
      expect((await lstat(lockPath)).isFile() || (await lstat(lockPath)).isSymbolicLink()).toBe(true)
      await rm(lockPath)
    }
    await expect(lstat(join(directory, 'elsewhere'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await HostConfig.open(dataDir)).provider('lab')?.apiKey).toBe('')

    const held = await acquireDataDirLock(dataDir, 'host')
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      instanceId: held.instanceId,
      role: 'host',
      bootTime: await bootTime(),
    })
    await expect(acquireDataDirLock(dataDir, 'host')).rejects.toMatchObject({
      status: 409,
      code: 'data-dir-locked',
      details: { role: 'host' },
    })
    await held.release()
    await expect(lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reads the boot time from the kernel', async () => {
    const boot = await bootTime()
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'])
      expect(boot).toBe(Number(/\bsec = (\d+)/u.exec(stdout)![1]))
    } else if (process.platform === 'linux') {
      expect(boot).toBe(Number(/^btime (\d+)$/mu.exec(await readFile('/proc/stat', 'utf8'))![1]))
    }
    expect(Math.abs(boot - (Date.now() / 1000 - uptime()))).toBeLessThan(5)
  })

  it('takes over a lock written before this boot even when its pid is alive again, and holds one from this boot', async () => {
    const dataDir = await stoppedDataDir()
    const directory = await temporaryDirectory()
    const lockPath = join(dataDir, 'host.lock')
    const boot = await bootTime()
    // This test process stands in for whatever process reused the recorded pid.
    const plant = (record: Record<string, unknown>) =>
      writeFile(lockPath, JSON.stringify({ pid: process.pid, instanceId: randomUUID(), role: 'host', ...record }), { mode: 0o600 })

    await plant({ bootTime: boot - 3_600 })
    expect(
      await cli({ cwd: directory }).latch('device', 'enroll', '--offline', '--code-file', 'after-reboot.txt', '--data-dir', dataDir),
    ).toBe(0)
    await expect(lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })

    for (const record of [{ bootTime: boot }, { bootTime: boot - 2 }, {}]) {
      await plant(record)
      const held = cli({ cwd: directory })
      expect(await held.latch('device', 'enroll', '--offline', '--code-file', 'held.txt', '--data-dir', dataDir)).toBe(1)
      expect(held.output.stderr).toContain(`这个数据目录已有 Host 在运行或正在启动（进程 ${process.pid}）`)
      expect(held.output.stderr).toContain(`删除锁文件 ${lockPath} 后重试`)
      expect((await lstat(lockPath)).isFile()).toBe(true)
      await rm(lockPath)
    }
    await expect(lstat(join(directory, 'held.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets exactly one of several processes take over a stale lock at the same moment', async () => {
    const directory = await temporaryDirectory()
    const dataDir = join(directory, 'data')
    await mkdir(dataDir, { mode: 0o700 })
    const lockPath = join(dataDir, 'host.lock')
    const contenders = await lockContenders(directory, dataDir, 8)
    const boot = await bootTime()
    const gone = await deadPid()
    // A process that has exited, and a live pid (this test process) recorded before the last reboot.
    const stale = [{ pid: gone }, { pid: process.pid, bootTime: boot - 3_600 }]
    for (let trial = 0; trial < 6; trial++) {
      await writeFile(lockPath, JSON.stringify({ instanceId: randomUUID(), role: 'host', ...stale[trial % 2] }), { mode: 0o600 })
      for (const contender of contenders) contender.send('go')
      const outcomes = await Promise.all(contenders.map(contender => contender.next()))
      const holders = outcomes.flatMap((outcome, index) => (outcome.startsWith('held ') ? [{ index, instanceId: outcome.slice(5) }] : []))
      expect({ trial, holders: holders.length, refused: outcomes.filter(outcome => outcome === 'refused data-dir-locked').length }).toEqual(
        { trial, holders: 1, refused: 7 },
      )
      expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ instanceId: holders[0]!.instanceId, role: 'cli' })
      contenders[holders[0]!.index]!.send('release')
      expect(await contenders[holders[0]!.index]!.next()).toBe('released')
      expect(await readdir(dataDir)).toEqual([])
    }
  }, 60_000)

  it('clears a takeover left by a process that died or hung, and waits for one in progress', async () => {
    const dataDir = join(await temporaryDirectory(), 'data')
    await mkdir(dataDir, { mode: 0o700 })
    const lockPath = join(dataDir, 'host.lock')
    const guard = join(dataDir, '.host-lock-takeover')
    const plantStale = () =>
      writeFile(lockPath, JSON.stringify({ pid: process.pid, instanceId: randomUUID(), role: 'host', bootTime: 1 }), { mode: 0o600 })
    const plantGuard = async (pid: number) => {
      await mkdir(guard, { mode: 0o700 })
      const marker = join(guard, randomUUID())
      await writeFile(marker, JSON.stringify({ pid }), { mode: 0o600 })
      return marker
    }

    // A takeover in progress (its process is alive and it is recent) is waited for, and the stale lock stays.
    await plantStale()
    const marker = await plantGuard(process.pid)
    const before = await readFile(lockPath, 'utf8')
    await expect(acquireDataDirLock(dataDir, 'cli')).rejects.toMatchObject({
      status: 409,
      code: 'data-dir-locked',
      message: expect.stringContaining(`无法取得数据目录锁 ${lockPath}，请稍后重试`),
    })
    expect(await readFile(lockPath, 'utf8')).toBe(before)
    expect(await readdir(guard)).toHaveLength(1)

    // The same marker once it is older than any takeover takes, as when the pid was reused.
    const old = new Date(Date.now() - 31_000)
    await utimes(marker, old, old)
    const afterHang = await acquireDataDirLock(dataDir, 'cli')
    await afterHang.release()
    expect(await readdir(dataDir)).toEqual([])

    // A takeover whose process has exited, and one that stopped after emptying its directory.
    for (const leftover of [
      async () => {
        await plantGuard(await deadPid())
      },
      () => mkdir(guard, { mode: 0o700 }),
    ]) {
      await plantStale()
      await leftover()
      const lock = await acquireDataDirLock(dataDir, 'cli')
      expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ instanceId: lock.instanceId, role: 'cli' })
      await lock.release()
      expect(await readdir(dataDir)).toEqual([])
    }

    // What a process killed part-way leaves next to the lock is removed by the next holder once it is old enough, even
    // when no takeover follows.
    const left = (suffix: string) => `.host-lock-${randomUUID()}.${suffix}`
    const [created, claimed, movedAside, recent] = [left('new'), left('claim'), left('stale'), left('new')]
    await writeFile(join(dataDir, created), '{}', { mode: 0o600 })
    await mkdir(join(dataDir, claimed, randomUUID()), { recursive: true, mode: 0o700 })
    await writeFile(join(dataDir, movedAside), '{}', { mode: 0o600 })
    await writeFile(join(dataDir, recent), '{}', { mode: 0o600 })
    for (const name of [created, claimed, movedAside]) await utimes(join(dataDir, name), old, old)
    await plantGuard(await deadPid())
    const sweeping = await acquireDataDirLock(dataDir, 'cli')
    await sweeping.release()
    expect(await readdir(dataDir)).toEqual([recent])
  })

  it('counts a host.json it cannot read as a running Host unless the pid it records is gone', async () => {
    const dataDir = await stoppedDataDir()
    const directory = await temporaryDirectory()
    const older = (pid: number) =>
      JSON.stringify({ pid, origin: 'http://127.0.0.1:1', instanceId: randomUUID(), startedAt: new Date().toISOString() })
    await writeFile(join(dataDir, 'host.json'), older(process.pid), { mode: 0o600 })
    const running = cli({ cwd: directory })
    expect(await running.latch('device', 'enroll', '--offline', '--code-file', 'a.txt', '--data-dir', dataDir)).toBe(1)
    expect(running.output.stderr).toContain('Host 正在运行，请先停止（pnpm stop）')
    await writeFile(join(dataDir, 'host.json'), '{"version":', { mode: 0o600 })
    const damaged = cli({ cwd: directory, secret: 'sk-x\n' })
    expect(await damaged.latch('provider', 'set-key', 'lab', '--data-dir', dataDir)).toBe(1)
    expect(damaged.output.stderr).toContain('不能确认 Host 已停止')
    expect(await snapshot(join(dataDir, 'audit'))).toEqual({})
    await writeFile(join(dataDir, 'host.json'), older(await deadPid()), { mode: 0o600 })
    expect(await cli({ cwd: directory }).latch('device', 'enroll', '--offline', '--code-file', 'b.txt', '--data-dir', dataDir)).toBe(0)
  })

  it('keeps the data dir locked while a key is typed, and saves nothing if a Host without the lock started meanwhile', async () => {
    const dataDir = await stoppedDataDir()
    const output = { stdout: '', stderr: '' }
    let lockDuringPrompt: unknown
    let host: TestHost | undefined
    const io: CliIO = {
      stdout: {
        write: (text: string) => {
          output.stdout += text
        },
      },
      stderr: {
        write: (text: string) => {
          output.stderr += text
        },
      },
      stdin: {},
      readLine: async () => '',
      env: {},
      cwd: dataDir,
      async readSecret() {
        lockDuringPrompt = await acquireDataDirLock(dataDir, 'host').then(
          async lock => {
            await lock.release()
            return 'acquired'
          },
          (error: unknown) => error,
        )
        // An in-process Host takes no lock, like a Host from an older build.
        host = await runningHost({ dataDir })
        return 'sk-typed-while-starting\n'
      },
    }
    expect(await runLatch(['provider', 'set-key', 'lab', '--data-dir', dataDir, '--expect-url', 'https://lab.example/v1'], io)).toBe(1)
    expect(lockDuringPrompt).toMatchObject({ code: 'data-dir-locked', details: { role: 'cli' } })
    expect(output.stderr).toContain('Host 正在运行，请先停止（pnpm stop）')
    expect(output.stdout + output.stderr).not.toContain('sk-typed-while-starting')
    expect((await HostConfig.open(dataDir)).provider('lab')?.apiKey).toBe('')
    expect((await auditActions(dataDir)).map(record => record.action)).not.toContain('provider.secret.set')
    await host!.enroll()
    expect(await verifyAuditFile(join(dataDir, 'audit', 'audit.jsonl'))).toMatchObject({ ok: true })
  })

  it('starts pnpm latch deaf to SIGUSR1, so no debugger opens in the process holding a key that is being typed', async () => {
    const pnpm = pnpmFromEnvironment()
    if (!pnpm) throw new Error('run this test through pnpm (pnpm test) so npm_execpath names the pinned pnpm')
    const dataDir = await stoppedDataDir()
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LATCH_/u.test(name)))
    const args = ['--silent', 'latch', 'provider', 'set-key', 'lab', '--data-dir', dataDir, '--expect-url', 'https://lab.example/v1']
    const child = spawn(pnpm.file, [...pnpm.args, ...args], {
      cwd: resolve(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const exited = once(child, 'exit')
    cleanups.push(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end()
      await exited
    })
    let stderr = ''
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })
    child.stdout.resume()
    child.stdin.write('sk-typed-')
    // The command holds the data-dir lock while it reads the key; the lock names the process, below pnpm and its shell.
    const holder = await vi.waitFor(
      async () => {
        const lock = await readDataDirLock(dataDir)
        expect(lock).toMatchObject({ held: true, holder: { role: 'cli' } })
        return lock!.holder!
      },
      { timeout: 20_000, interval: 50 },
    )
    // SIGUSR1 is what process._debugProcess sends: without --disable-sigusr1 it opens an inspector in that process.
    process.kill(holder.pid, 'SIGUSR1')
    await delay(300)
    child.stdin.end('slowly\n')
    expect(await exited).toEqual([0, null])
    expect(stderr).not.toMatch(/debugger|inspector/iu)
    expect((await HostConfig.open(dataDir)).provider('lab')?.apiKey).toBe('sk-typed-slowly')
  }, 30_000)

  it('runs presence test against a running Host without writing its audit log or policy', async () => {
    const t = await runningHost()
    const policyPath = join(t.dataDir, 'policy.json')
    // An edit made outside Latch: a second policy store on this data dir would audit it and fork the Host's chain.
    const policy = JSON.parse(await readFile(policyPath, 'utf8'))
    await writeFile(policyPath, JSON.stringify({ ...policy, presence: { ...policy.presence, backend: 'none' } }, null, 2), { mode: 0o600 })
    const files = () => Promise.all([readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'), readFile(policyPath, 'utf8')])
    const before = await files()
    const { output, latch } = cli()
    expect(await latch('presence', 'test', '--data-dir', t.dataDir)).toBe(1)
    expect(output.stderr).toContain('本机确认不可用')
    expect(await files()).toEqual(before)
    await t.enroll()
    expect(await verifyAuditFile(join(t.dataDir, 'audit', 'audit.jsonl'))).toMatchObject({ ok: true })
  })

  it('writes a code only to a file it creates: never through a symlink, over an existing file or in a shared directory', async () => {
    const directory = await temporaryDirectory()
    const victim = join(directory, 'victim-rc')
    await writeFile(victim, 'export PATH=/usr/bin\n')
    await chmod(victim, 0o644)
    await symlink(victim, join(directory, 'linked.txt'))
    await symlink(join(directory, 'created-elsewhere'), join(directory, 'dangling.txt'))
    await writeFile(join(directory, 'existing.txt'), 'keep\n', { mode: 0o600 })
    const dataDir = await stoppedDataDir()
    for (const name of ['linked.txt', 'dangling.txt', 'existing.txt']) {
      const { output, latch } = cli({ cwd: directory })
      expect(await latch('device', 'enroll', '--offline', '--code-file', name, '--data-dir', dataDir)).toBe(1)
      expect(output.stderr).toContain('已存在')
      expect(output.stdout + output.stderr).not.toMatch(/lpo1-/u)
    }
    expect(await readFile(victim, 'utf8')).toBe('export PATH=/usr/bin\n')
    expect((await stat(victim)).mode & 0o777).toBe(0o644)
    await expect(lstat(join(directory, 'created-elsewhere'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(directory, 'existing.txt'), 'utf8')).toBe('keep\n')
    // A refused path mints no code.
    await expect(lstat(join(dataDir, 'auth', 'offline-enrollments.json'))).rejects.toMatchObject({ code: 'ENOENT' })

    const shared = join(directory, 'shared')
    await mkdir(shared)
    await chmod(shared, 0o777)
    const open = cli({ cwd: directory })
    expect(await open.latch('device', 'enroll', '--offline', '--code-file', join(shared, 'code.txt'), '--data-dir', dataDir)).toBe(1)
    expect(open.output.stderr).toContain('其他用户也能写入')
    await expect(lstat(join(shared, 'code.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    const missing = cli({ cwd: directory })
    expect(
      await missing.latch('device', 'enroll', '--offline', '--code-file', join(directory, 'absent', 'code.txt'), '--data-dir', dataDir),
    ).toBe(1)
    expect(missing.output.stderr).toContain('无法访问目录')
    await expect(lstat(join(dataDir, 'auth', 'offline-enrollments.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.runIf(typeof process.getuid === 'function' && process.getuid() !== 0)(
    'writes a code file only into a directory this user owns, or a sticky one root owns',
    async () => {
      const dataDir = await stoppedDataDir()
      // The root directory belongs to root and has no sticky bit: another owner could swap the file.
      const foreign = cli()
      expect(
        await foreign.latch('device', 'enroll', '--offline', '--code-file', `/lt-cli-${randomUUID()}.txt`, '--data-dir', dataDir),
      ).toBe(1)
      expect(foreign.output.stderr).toContain('/ 不属于当前用户')
      await expect(lstat(join(dataDir, 'auth', 'offline-enrollments.json'))).rejects.toMatchObject({ code: 'ENOENT' })

      const shared = await realpath('/tmp').catch(() => undefined)
      const info = shared ? await stat(shared) : undefined
      const listing = shared && process.platform === 'darwin' ? (await run('/bin/ls', ['-led', shared])).stdout.trim().split('\n') : []
      if (!shared || info?.uid !== 0 || (info.mode & 0o1000) === 0 || listing.length > 1) return
      const file = join(shared, `lt-cli-${randomUUID()}.txt`)
      cleanups.push(() => rm(file, { force: true }))
      expect(await cli().latch('device', 'enroll', '--offline', '--code-file', file, '--data-dir', dataDir)).toBe(0)
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect(await readFile(file, 'utf8')).toMatch(/^lpo1-[A-Z2-7]{26}\n$/u)
    },
  )

  it.runIf(process.platform === 'darwin')('refuses a code-file directory with access-control entries, whatever they grant', async () => {
    const directory = await temporaryDirectory()
    const dataDir = await stoppedDataDir()
    // Entries that let others swap the file, that a new file would inherit, and a deny entry like the one on home folders.
    for (const [name, entry] of [
      ['writable', 'everyone allow add_file,delete_child'],
      ['inherited', 'everyone allow read,file_inherit'],
      ['denying', 'everyone deny delete'],
    ] as const) {
      const target = join(directory, name)
      await mkdir(target, { mode: 0o700 })
      await run('/bin/chmod', ['+a', entry, target])
      cleanups.push(async () => {
        await run('/bin/chmod', ['-N', target]).catch(() => {})
      })
      const { output, latch } = cli({ cwd: directory })
      expect(await latch('device', 'enroll', '--offline', '--code-file', join(target, 'code.txt'), '--data-dir', dataDir)).toBe(1)
      expect(output.stderr).toContain(`${target} 带有访问控制列表（ACL）`)
      await expect(lstat(join(target, 'code.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(lstat(join(dataDir, 'auth', 'offline-enrollments.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('adds projects and folders only while the Host is stopped, with the same rules and audit, and the Host takes them up', async () => {
    const dataDir = await stoppedDataDir()
    const root = await realpath(await temporaryDirectory())
    for (const name of ['api', 'api/lib', 'web', 'docs']) await mkdir(join(root, name), { recursive: true })
    await writeProjectContext(dataDir, { workspaceRoot: join(root, 'start'), agentsDir: join(root, 'agents'), codeRoot: latchCodeRoot() })
    const { output, latch } = cli({ cwd: root })
    expect(await latch('project', 'add', 'api', 'api/lib', 'web', '--name', 'Shop', '--data-dir', dataDir)).toBe(1)
    expect(output.stderr).toBe('添加文件夹需要确认：在终端中运行，或加上 --yes\n')

    const declined = cli({ cwd: root, tty: true, answer: false })
    expect(await declined.latch('project', 'add', 'api', '--data-dir', dataDir)).toBe(1)
    expect(declined.output.stdout).toContain('已取消，没有改动。')
    expect((await HostConfig.open(dataDir)).settings().workspaces).toEqual([])

    const added = cli({ cwd: root, tty: true, answer: true })
    expect(await added.latch('project', 'add', 'api', 'api/lib', 'web', '--name', 'Shop', '--data-dir', dataDir)).toBe(0)
    expect(added.output.stderr).toBe(`没有加入 ${join(root, 'api', 'lib')}：同一项目中的文件夹不能相同，也不能相互包含\n`)
    expect(added.output.stdout).toContain(`将用这些文件夹新建项目「Shop」：\n  ${join(root, 'api')}（主文件夹）\n  ${join(root, 'web')}\n`)
    expect(added.output.stdout).toContain('已新建项目「Shop」（shop）。')
    const more = cli({ cwd: root })
    expect(await more.latch('project', 'add-folder', 'shop', 'docs', join(root, 'missing'), '--yes', '--data-dir', dataDir)).toBe(0)
    expect(more.output.stderr).toBe(`没有加入 ${join(root, 'missing')}：找不到这个文件夹\n`)
    expect(await cli({ cwd: root }).latch('project', 'add-folder', 'default', 'docs', '--yes', '--data-dir', dataDir)).toBe(1)
    expect(await cli({ cwd: root }).latch('project', 'add-folder', 'nope', 'docs', '--yes', '--data-dir', dataDir)).toBe(1)
    const listed = cli({ cwd: root })
    expect(await listed.latch('project', 'list', '--json', '--data-dir', dataDir)).toBe(0)
    expect(JSON.parse(listed.output.stdout)).toEqual([
      {
        id: 'shop',
        name: 'Shop',
        path: join(root, 'api'),
        folders: [
          { id: 'api', path: join(root, 'api') },
          { id: 'web', path: join(root, 'web') },
          { id: 'docs', path: join(root, 'docs') },
        ],
      },
    ])
    const records = await auditActions(dataDir)
    const projects = records.filter(record => record.action.startsWith('workspace.'))
    expect(projects.map(record => [record.action, record.actor, record.stepup])).toEqual([
      ['workspace.added', { listener: 'cli', via: 'cli' }, 'offline'],
      ['workspace.folder-added', { listener: 'cli', via: 'cli' }, 'offline'],
    ])
    expect((projects[0] as unknown as { detail: Record<string, unknown> }).detail).toMatchObject({ folderCount: 2, via: 'cli' })
    expect(records.filter(record => record.action === 'settings.changed')).toHaveLength(2)

    // Removing lowers access: the same command family, the same audit, files untouched.
    expect(await cli({ cwd: root }).latch('project', 'remove-folder', 'shop', 'docs', '--data-dir', dataDir)).toBe(1)
    expect(await cli({ cwd: root }).latch('project', 'remove-folder', 'shop', 'docs', '--yes', '--data-dir', dataDir)).toBe(0)
    expect(await cli({ cwd: root }).latch('project', 'remove-folder', 'shop', 'nope', '--yes', '--data-dir', dataDir)).toBe(1)
    expect(await cli({ cwd: root }).latch('project', 'remove', 'default', '--yes', '--data-dir', dataDir)).toBe(1)
    expect((await HostConfig.open(dataDir)).settings().workspaces[0]!.folders.map(folder => folder.id)).toEqual(['api', 'web'])
    await mkdir(join(root, 'docs'), { recursive: true })
    expect(await cli({ cwd: root }).latch('project', 'add-folder', 'shop', 'docs', '--yes', '--data-dir', dataDir)).toBe(0)
    expect((await auditActions(dataDir)).filter(record => record.action === 'workspace.folder-removed')).toHaveLength(1)

    // A Host that holds the lock while it starts, and one that runs, are both refused.
    const starting = await acquireDataDirLock(dataDir, 'host')
    const early = cli({ cwd: root })
    expect(await early.latch('project', 'add-folder', 'shop', 'docs', '--yes', '--data-dir', dataDir)).toBe(1)
    expect(early.output.stderr).toBe('Host 正在运行。请在 Latch 桌面端添加，或先停止 Host。\n')
    await starting.release()

    // The Host starts with them and sees no change made outside Latch.
    const t = await runningHost({ dataDir })
    expect((await auditActions(dataDir)).some(record => record.action === 'settings.changed-outside')).toBe(false)
    expect(t.host.config.settings().workspaces[0]!.folders).toHaveLength(3)
    // Once the Host is running on host.sock, project list/add/remove operate live through the Host.
    const liveList = cli({ cwd: root })
    expect(await liveList.latch('project', 'list', '--json', '--data-dir', dataDir)).toBe(0)
    expect(JSON.parse(liveList.output.stdout).some((item: { id: string }) => item.id === 'shop')).toBe(true)
    await mkdir(join(root, 'extra'), { recursive: true })
    const liveAdd = cli({ cwd: root })
    expect(await liveAdd.latch('project', 'add', 'extra', '--name', 'extra', '--yes', '--json', '--data-dir', dataDir)).toBe(0)
    const extraId = JSON.parse(liveAdd.output.stdout).workspace.id as string
    expect(t.host.config.settings().workspaces.some(item => item.id === extraId)).toBe(true)
    const liveRemove = cli({ cwd: root })
    expect(await liveRemove.latch('project', 'remove', extraId, '--yes', '--json', '--data-dir', dataDir)).toBe(0)
    expect(t.host.config.settings().workspaces.some(item => item.id === extraId)).toBe(false)
    await t.close()
    // runningHost recorded this test process in host.json; once the Host is closed the record goes too.
    await rm(join(dataDir, 'host.json'))
    const gone = cli({ cwd: root, tty: true, answer: true })
    expect(await gone.latch('project', 'remove', 'shop', '--data-dir', dataDir)).toBe(0)
    expect((await HostConfig.open(dataDir)).settings().workspaces).toEqual([])
    expect((await auditActions(dataDir)).some(record => record.action === 'workspace.removed')).toBe(true)
    for (const [name, path, id] of [
      ['extra', 'extra', extraId],
      ['Shop', 'api', 'shop'],
    ] as const) {
      const fresh = cli({ cwd: root })
      expect(await fresh.latch('project', 'add', path, '--name', name, '--yes', '--data-dir', dataDir)).toBe(0)
      const next = (await HostConfig.open(dataDir)).settings().workspaces.find(row => row.name === name)
      expect(next?.path).toBe(join(root, path))
      expect(next?.id).not.toBe(id)
    }
    // Upgraded Hosts can have an audit trail without any retirement records in settings.
    const audit = await AuditLog.open(join(dataDir, 'audit'))
    try {
      await audit.append({
        action: 'workspace.removed',
        actor: { listener: 'cli', via: 'cli' },
        target: 'legacy',
        stepup: 'offline',
        detail: { workspaceId: 'legacy', pathHash: '0'.repeat(64) },
      })
    } finally {
      await audit.close()
    }
    await mkdir(join(root, 'legacy'))
    expect(await cli({ cwd: root }).latch('project', 'add', 'legacy', '--yes', '--data-dir', dataDir)).toBe(0)
    expect((await HostConfig.open(dataDir)).settings().workspaces.find(row => row.name === 'legacy')?.id).toBe('legacy-2')
  })

  it('verifies the audit chain and reports a tampered line', async () => {
    const t = await startTestHost()
    const dataDir = t.dataDir
    await t.enroll()
    const copy = join(await temporaryDirectory(), 'data')
    await mkdir(join(copy, 'audit'), { recursive: true, mode: 0o700 })
    const text = await readFile(join(dataDir, 'audit', 'audit.jsonl'), 'utf8')
    await t.close()
    await writeFile(join(copy, 'audit', 'audit.jsonl'), text, { mode: 0o600 })
    const ok = cli()
    expect(await ok.latch('audit', 'verify', '--data-dir', copy)).toBe(0)
    expect(ok.output.stdout).toMatch(/审计记录完整：共 \d+ 条/u)
    const lines = text.trim().split('\n')
    lines[1] = JSON.stringify({ ...JSON.parse(lines[1]!), at: '2000-01-01T00:00:00.000Z' })
    await writeFile(join(copy, 'audit', 'audit.jsonl'), lines.join('\n') + '\n', { mode: 0o600 })
    const broken = cli()
    expect(await broken.latch('audit', 'verify', '--data-dir', copy)).toBe(1)
    expect(broken.output.stderr).toContain('第 2 行')
  })

  it('finds the data directory by LATCH_DATA_DIR', async () => {
    const dataDir = join(await temporaryDirectory(), 'current')
    const run = cli({ env: { LATCH_DATA_DIR: dataDir } })
    expect(await run.latch('audit', 'verify')).toBe(1)
    expect(run.output.stderr).toBe(`找不到审计记录 ${join(dataDir, 'audit', 'audit.jsonl')}\n`)
  })

  it('runs as a script with the documented usage and exit codes', async () => {
    const directory = await temporaryDirectory()
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LATCH_/u.test(name)))
    const usage = await run(TSX, [LATCH], { cwd: directory, env }).catch((error: { code: number; stdout: string }) => error)
    expect(usage).toMatchObject({ code: 1 })
    expect((usage as { stdout: string }).stdout).toContain('用法：pnpm latch')
    const missing = await run(TSX, [LATCH, 'audit', 'verify', '--data-dir', join(directory, 'data')], { cwd: directory, env }).catch(
      (error: { code: number; stderr: string }) => error,
    )
    expect(missing).toMatchObject({ code: 1, stderr: expect.stringContaining('找不到审计记录') })
    const t = await startTestHost()
    cleanups.push(() => t.close())
    const verified = await run(TSX, [LATCH, 'audit', 'verify', '--data-dir', t.dataDir], { cwd: directory, env })
    expect(verified.stdout).toMatch(/审计记录完整：共 \d+ 条/u)
  })

  it('runs the Workers deploy entry with the name and location, and refuses bad input before creating anything', async () => {
    const directory = await temporaryDirectory()
    const dataDir = join(directory, 'absent-data')
    const out = join(directory, 'latch-relay.json')
    const runs: string[][] = []
    const cloudflare = () =>
      cli({ cwd: directory, runEntry: async (file, args) => (runs.push([file.split('/').slice(-3).join('/'), ...args]), 0) })
    for (const bad of [
      [],
      ['--name', 'Bad_Name'],
      ['--name', 'home', '--location', 'tokyo'],
      ['--name', 'home', '--out', 'relative.json'],
    ]) {
      const refused = cloudflare()
      expect(await refused.latch('relay', 'setup', 'cloudflare', ...bad, '--data-dir', dataDir)).toBe(1)
    }
    expect(runs).toEqual([])
    const placed = cloudflare()
    expect(
      await placed.latch('relay', 'setup', 'cloudflare', '--name', 'home', '--location', 'apac', '--out', out, '--data-dir', dataDir),
    ).toBe(0)
    const automatic = cloudflare()
    expect(await automatic.latch('relay', 'setup', 'cloudflare', '--name', 'home', '--data-dir', dataDir)).toBe(0)
    expect(runs).toEqual([
      ['relay-edge/scripts/setup.ts', '--name', 'home', '--location', 'apac', '--out', out, '--check'],
      ['relay-edge/scripts/setup.ts', '--name', 'home', '--check'],
    ])
    const linuxMissing = cloudflare()
    expect(await linuxMissing.latch('relay', 'setup', 'linux', '--data-dir', dataDir)).toBe(1)
    expect(
      await linuxMissing.latch(
        'relay',
        'setup',
        'linux',
        '--server',
        'root@example.com',
        '--domain',
        'relay.example.com',
        '--name',
        'Bad_Name',
        '--data-dir',
        dataDir,
      ),
    ).toBe(1)
    expect(runs).toHaveLength(2)
    const linuxAuto = cloudflare()
    expect(
      await linuxAuto.latch(
        'relay',
        'setup',
        'linux',
        '--server',
        'root@203.0.113.10',
        '--domain',
        'relay.example.com',
        '--behind-proxy',
        '--out',
        out,
        '--data-dir',
        dataDir,
      ),
    ).toBe(0)
    expect(runs.at(-1)).toEqual([
      'relay/scripts/setup-linux.ts',
      '--server',
      'root@203.0.113.10',
      '--domain',
      'relay.example.com',
      '--behind-proxy',
      '--out',
      out,
    ])
    const linuxBareIp = cloudflare()
    expect(await linuxBareIp.latch('relay', 'setup', 'linux', '--server', 'root@203.0.113.10', '--upgrade', '--data-dir', dataDir)).toBe(0)
    expect(runs.at(-1)).toEqual(['relay/scripts/setup-linux.ts', '--server', 'root@203.0.113.10', '--upgrade'])
    const linuxStatus = cloudflare()
    expect(await linuxStatus.latch('relay', 'status', 'linux', '--server', 'root@203.0.113.10', '--data-dir', dataDir)).toBe(0)
    expect(runs.at(-1)).toEqual(['relay/scripts/setup-linux.ts', '--action', 'status', '--server', 'root@203.0.113.10'])
    const linuxUninstall = cloudflare()
    expect(
      await linuxUninstall.latch('relay', 'uninstall', 'linux', '--server', 'root@203.0.113.10', '--purge-data', '--data-dir', dataDir),
    ).toBe(0)
    expect(runs.at(-1)).toEqual(['relay/scripts/setup-linux.ts', '--action', 'uninstall', '--server', 'root@203.0.113.10', '--purge-data'])
    await expect(stat(dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('guides interactive relay setup and verifies exported relay files via relay verify', async () => {
    const home = await temporaryDirectory()
    const relays = join(home, '.latch', 'relays')
    await mkdir(join(home, '.latch'), { mode: 0o700 })
    await mkdir(relays, { mode: 0o700 })
    const file = join(relays, 'ip-203-0-113-10.json')
    await writeFile(
      file,
      JSON.stringify({ version: 1, profile: { relayId: 'e'.repeat(32), url: 'https://203.0.113.10/', spkiHash: 'f'.repeat(64) } }),
      { mode: 0o600 },
    )
    const runs: string[][] = []
    const runEntry = async (entry: string, args: string[]) => (runs.push([entry.split('/').slice(-3).join('/'), ...args]), 0)
    const dataDir = join(await temporaryDirectory(), 'absent')

    // relay verify defaults to the sole relay file in ~/.latch/relays and accepts --name or --file.
    expect(await cli({ home, runEntry }).latch('relay', 'verify', '--data-dir', dataDir)).toBe(0)
    expect(runs.at(-1)).toEqual(['relay/scripts/setup-linux.ts', '--action', 'verify', '--file', file])
    expect(await cli({ home, runEntry }).latch('relay', 'verify', '--name', 'ip-203-0-113-10', '--data-dir', dataDir)).toBe(0)
    expect(await cli({ home, runEntry }).latch('relay', 'verify', '--name', 'ip-203-0-113-10', '--file', file, '--data-dir', dataDir)).toBe(
      1,
    )

    // Interactive `relay setup` guides Linux bare-IP setup (with optional port) and prints the assembled command.
    const guidedIp = cli({
      typed: true,
      answers: ['', 'root@203.0.113.10', '', '8443'],
      runEntry,
      program: 'pnpm latch',
    })
    expect(await guidedIp.latch('relay', 'setup', '--data-dir', dataDir)).toBe(0)
    expect(runs.at(-1)).toEqual(['relay/scripts/setup-linux.ts', '--server', 'root@203.0.113.10', '--port', '8443'])
    expect(guidedIp.output.stdout).toContain('即将运行：pnpm latch relay setup linux --server root@203.0.113.10 --port 8443')

    // Interactive `relay setup linux` with a domain and reverse proxy mode.
    const guidedProxy = cli({
      typed: true,
      answers: ['me@relay.example.com', 'relay.example.com', 'proxy', ''],
      runEntry,
      program: 'pnpm latch',
    })
    expect(await guidedProxy.latch('relay', 'setup', 'linux', '--data-dir', dataDir)).toBe(0)
    expect(runs.at(-1)).toEqual([
      'relay/scripts/setup-linux.ts',
      '--server',
      'me@relay.example.com',
      '--domain',
      'relay.example.com',
      '--behind-proxy',
    ])
  })

  it('adds the only relay file in ~/.latch/relays when no file is named, and asks for a name when there are several', async () => {
    const home = await temporaryDirectory()
    const relays = join(home, '.latch', 'relays')
    await mkdir(join(home, '.latch'), { mode: 0o700 })
    await mkdir(relays, { mode: 0o700 })
    const self = { relayId: 'e'.repeat(32), url: 'https://home.example/', spkiHash: 'f'.repeat(64) }
    await writeFile(join(relays, 'home-example.json'), JSON.stringify({ version: 1, profile: self }), { mode: 0o600 })
    const keyHash = self.spkiHash.slice(0, 8)
    const one = cli({ home })
    expect(await one.latch('relay', 'add', '--data-dir', await stoppedDataDir(), '--expect-key', keyHash)).toBe(0)
    expect(one.output.stdout).toContain(`地址：${self.url}`)

    await writeFile(join(relays, 'ne.json'), JSON.stringify({ version: 1, profile: { ...self, relayId: 'a'.repeat(32) } }), {
      mode: 0o600,
    })
    const several = cli({ home })
    expect(await several.latch('relay', 'add', '--data-dir', await stoppedDataDir(), '--expect-key', keyHash)).toBe(1)
    expect(several.output.stderr).toContain('home-example、ne')
    expect(several.output.stderr).not.toContain(self.url)
    const named = cli({ home })
    expect(await named.latch('relay', 'add', '--name', 'home-example', '--data-dir', await stoppedDataDir(), '--expect-key', keyHash)).toBe(
      0,
    )
    // A ~/.latch others can read is refused, not listed.
    await chmod(join(home, '.latch'), 0o755)
    const wide = cli({ home })
    expect(await wide.latch('relay', 'add', '--data-dir', await stoppedDataDir(), '--expect-key', keyHash)).toBe(1)
    expect(wide.output.stderr).toContain('~/.latch 必须是你自己的目录，权限 0700')
  })

  it('adds, lists and removes relays with the Host stopped, never showing a registration key', async () => {
    const dataDir = await stoppedDataDir()
    const directory = await temporaryDirectory()
    const key = `lrt1.${'Q'.repeat(43)}`
    const edge = {
      relayId: 'c'.repeat(32),
      url: 'https://latch-relay-ne.mine.example/',
      kind: 'edge',
      relayKey: 'd'.repeat(64),
      extraUrls: ['https://relay.mine.example/'],
      registrationKey: key,
    }
    const own = { relayId: 'c'.repeat(32), url: 'https://relay.mine.example/', spkiHash: 'd'.repeat(64), registrationKey: key }
    const self = { relayId: 'e'.repeat(32), url: 'https://home.example/', spkiHash: 'f'.repeat(64) }
    await writeFile(join(directory, 'edge.json'), JSON.stringify({ version: 2, profile: edge }), { mode: 0o600 })
    await writeFile(join(directory, 'own.json'), JSON.stringify({ version: 1, profile: own }), { mode: 0o600 })
    await writeFile(join(directory, 'self.json'), JSON.stringify({ version: 1, profile: self }), { mode: 0o600 })

    // Piped input cannot confirm; a wrong expected ID changes nothing.
    const piped = cli({ cwd: directory })
    expect(await piped.latch('relay', 'add', '--file', 'own.json', '--data-dir', dataDir)).toBe(1)
    expect(await piped.latch('relay', 'add', '--file', 'own.json', '--data-dir', dataDir, '--expect-key', '00000000')).toBe(1)
    // A device or anything that is not a regular file is refused without being read to its end.
    expect(await piped.latch('relay', 'add', '--file', '/dev/zero', '--data-dir', dataDir, '--expect-key', '00000000')).toBe(1)
    const malformed = 'unexpected-file-content'
    await writeFile(join(directory, 'malformed.json'), JSON.stringify({ version: 1, profile: malformed }), { mode: 0o600 })
    const failedImport = cli({ cwd: directory })
    expect(await failedImport.latch('relay', 'add', '--file', 'malformed.json', '--data-dir', dataDir)).toBe(1)
    expect(failedImport.output.stderr).toContain('这个文件不是中继导出的连接配置')
    expect(`${failedImport.output.stdout}${failedImport.output.stderr}`).not.toContain(malformed)
    // Addresses the signed address book cannot carry are refused before anything is saved.
    for (const url of ['https://relay.example/?', 'https://relay.example/#', 'https://a_b.example/']) {
      await writeFile(join(directory, 'bad.json'), JSON.stringify({ version: 1, profile: { ...self, url } }), { mode: 0o600 })
      const bad = cli({ cwd: directory })
      expect(await bad.latch('relay', 'add', '--file', 'bad.json', '--data-dir', dataDir, '--expect-key', self.spkiHash.slice(0, 8))).toBe(
        1,
      )
      expect(bad.output.stderr).toContain('这个文件不是中继导出的连接配置')
    }
    // A Workers relay file: every address and the relay key are shown before it is saved, unverified.
    const edgeDir = await stoppedDataDir()
    const edgeRun = cli({ cwd: directory, typed: true, answer: 'y' })
    expect(await edgeRun.latch('relay', 'add', '--file', 'edge.json', '--data-dir', edgeDir)).toBe(0)
    expect(edgeRun.output.asked[0]!.shown).toContain(`中继公钥：${edge.relayKey}`)
    expect(edgeRun.output.asked[0]!.shown).toContain(`地址：${edge.extraUrls[0]}`)
    expect(`${edgeRun.output.stdout}${edgeRun.output.stderr}`).not.toContain(key)
    const edgeList = cli()
    expect(await edgeList.latch('relay', 'list', '--json', '--data-dir', edgeDir)).toBe(0)
    expect(JSON.parse(edgeList.output.stdout)).toEqual({
      relays: [{ relayId: edge.relayId, kind: 'edge', urls: [edge.url, ...edge.extraUrls], unverified: true }],
      inAddressBook: [],
    })
    const typed = cli({ cwd: directory, typed: true, answer: 'y' })
    const added = await typed.latch('relay', 'add', '--file', 'own.json', '--data-dir', dataDir)
    expect(added).toBe(0)
    expect(typed.output.asked[0]!.shown).toContain(`证书公钥 SHA-256：${own.spkiHash}`)
    expect(typed.output.asked[0]!.shown).toContain(`地址：${own.url}`)
    expect(typed.output.asked[0]!.shown).toContain(`密钥短哈希：${own.spkiHash.slice(0, 8)}`)
    expect(`${typed.output.stdout}${typed.output.stderr}`).not.toContain(key)
    const selfRun = cli({ cwd: directory })
    const selfAdded = await selfRun.latch(
      'relay',
      'add',
      '--file',
      'self.json',
      '--data-dir',
      dataDir,
      '--expect-key',
      self.spkiHash.slice(0, 8),
    )
    expect(selfAdded).toBe(0)
    expect(await piped.latch('relay', 'add', '--file', 'self.json', '--data-dir', dataDir, '--expect-key', self.spkiHash.slice(0, 8))).toBe(
      1,
    )

    const list = cli()
    expect(await list.latch('relay', 'list', '--json', '--data-dir', dataDir)).toBe(0)
    expect(JSON.parse(list.output.stdout)).toEqual({
      relays: [
        { relayId: own.relayId, kind: 'self', urls: [own.url], unverified: true },
        { relayId: self.relayId, kind: 'self', urls: [self.url], unverified: true },
      ],
      // Not until each node has proved its key at the next Host start.
      inAddressBook: [],
    })
    expect(list.output.stdout).not.toContain(key)
    const textList = cli()
    expect(await textList.latch('relay', 'list', '--data-dir', dataDir)).toBe(0)
    expect(textList.output.stdout).toContain(`${own.url}  待核对`)
    expect(textList.output.stdout).not.toContain(key)
    // There is no official relay: no switch and no order to set.
    expect(await cli().latch('relay', 'official', 'off', '--data-dir', dataDir)).toBe(1)
    expect(await cli().latch('relay', 'order', 'own', '--data-dir', dataDir)).toBe(1)
    expect(await cli().latch('relay', 'remove', own.relayId, '--data-dir', dataDir)).toBe(0)
    expect(await cli().latch('relay', 'remove', own.relayId, '--data-dir', dataDir)).toBe(1)
    const saved = JSON.parse(await readFile(join(dataDir, 'native', 'relays.json'), 'utf8')) as {
      officialOff?: boolean
      ownFirst?: boolean
      profiles: Array<{ relayId: string; registrationKey?: string }>
    }
    expect(saved.officialOff).toBeUndefined()
    expect(saved.ownFirst).toBeUndefined()
    expect(saved.profiles.map(profile => profile.relayId)).toEqual([self.relayId])
    const records = (await readFile(join(dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; stepup?: string })
      .filter(record => record.action.startsWith('native.'))
    expect(records[0]).toMatchObject({ action: 'native.relay.add.requested', stepup: 'offline' })
    const actions = records.map(record => record.action)
    expect(actions).toEqual([
      'native.relay.add.requested',
      'native.config.changed',
      'native.relay.add.requested',
      'native.config.changed',
      'native.config.changed',
    ])
  })

  it('lists a disabled relay offline without including it in the address book', async () => {
    const dataDir = await stoppedDataDir()
    const profiles = await RelayProfiles.open(dataDir)
    const disabled = { relayId: 'a'.repeat(32), url: 'https://off.example/', spkiHash: 'b'.repeat(64) }
    const enabled = { relayId: 'c'.repeat(32), url: 'https://on.example/', spkiHash: 'd'.repeat(64) }
    await profiles.replace([disabled, enabled])
    await profiles.setDisabled(
      disabled.relayId,
      true,
      () => {},
      async () => true,
    )

    const jsonList = cli()
    expect(await jsonList.latch('relay', 'list', '--json', '--data-dir', dataDir)).toBe(0)
    expect(JSON.parse(jsonList.output.stdout)).toEqual({
      relays: [
        { relayId: disabled.relayId, kind: 'self', urls: [disabled.url], disabled: true },
        { relayId: enabled.relayId, kind: 'self', urls: [enabled.url] },
      ],
      inAddressBook: [enabled.relayId],
    })
    const textList = cli()
    expect(await textList.latch('relay', 'list', '--data-dir', dataDir)).toBe(0)
    expect(textList.output.stdout).toContain(`${disabled.url}  已停用`)
  })

  it('tests a relay through the running Host with the anonymous Unix audit actor', async () => {
    const relay = {
      relayId: 'a'.repeat(32),
      kind: 'self' as const,
      url: 'https://relay.example/',
      spkiHash: 'b'.repeat(64),
    }
    const host = await runningHost({
      officialRelays: [relay],
      egressLookup: (_hostname, _options, callback) => callback(new Error('fixture refuses network'), []),
    })
    const client = cli()
    expect(await client.latch('relay', 'test', relay.relayId, '--data-dir', host.dataDir)).toBe(1)
    expect(client.output.stdout).toContain('✗ 连上')
    expect(client.output.stdout).toContain('连不上这个中继：检查地址与网络。')
    const records = (await auditActions(host.dataDir)).filter(record => record.action === 'native.relay.test')
    expect(records.map(record => record.actor)).toEqual([{ listener: 'unix', via: 'cli' }])
  })

  it('shows registration as the failed step when the relay stops answering after proving its key', async () => {
    const output: string[] = []
    const result = await runRelayCommand({
      command: 'test',
      rest: ['a'.repeat(32)],
      flags: new Map(),
      io: cli().io,
      dataDir: await temporaryDirectory(),
      actor: { listener: 'unix', via: 'cli' },
      out: line => output.push(line),
      stopped: vi.fn(),
      running: async () => ({ reached: 'identity', failure: 'unreachable' }),
    })
    expect(result).toBe(1)
    expect(output.slice(0, 3)).toEqual(['✓ 连上', '✓ 密钥相符', '✗ 注册'])
    expect(output.at(-1)).toContain('未收到注册回执')
  })

  it.each(['open', 'append', 'config append'] as const)('still removes relays when audit %s fails, but refuses to grant', async failure => {
    const dataDir = await stoppedDataDir()
    const profiles = await RelayProfiles.open(dataDir)
    const relay = { relayId: 'c'.repeat(32), url: 'https://relay.example/', spkiHash: 'd'.repeat(64) }
    await profiles.replace([relay])
    const append = AuditLog.prototype.append
    const mock =
      failure === 'open'
        ? vi.spyOn(AuditLog, 'open').mockRejectedValue(new Error('audit unavailable'))
        : vi.spyOn(AuditLog.prototype, 'append').mockImplementation(async function (this: AuditLog, entry) {
            if (failure === 'append' || entry.action === 'native.config.changed') throw new Error('audit unavailable')
            return append.call(this, entry)
          })
    try {
      const remove = cli()
      expect(await remove.latch('relay', 'remove', relay.relayId, '--data-dir', dataDir)).toBe(0)
      expect(remove.output.stderr).toContain('审计记录写入失败')
      expect((await RelayProfiles.open(dataDir)).snapshot().profiles).toEqual([])
      const directory = await temporaryDirectory()
      await writeFile(join(directory, 'relay.json'), JSON.stringify({ version: 1, profile: relay }))
      expect(
        await cli({ cwd: directory }).latch('relay', 'add', '--file', 'relay.json', '--expect-key', 'dddddddd', '--data-dir', dataDir),
      ).toBe(1)
      expect((await RelayProfiles.open(dataDir)).snapshot().profiles).toEqual([])
    } finally {
      mock.mockRestore()
    }
  })
})

describe('Linux SSH pairing and latch confirm', () => {
  const spkiBase64Url = () =>
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')

  it('writes single or dual-mode SSH pairing links to --code-file, enforces flag combinations, and pins --public-key', async () => {
    const noTls = await runningHost()
    const dir = await temporaryDirectory()
    const key = spkiBase64Url()

    // Flag validations.
    expect(await cli({ cwd: dir, tty: true }).latch('device', 'invite', '--ssh', '--data-dir', noTls.dataDir)).toBe(1)
    expect(
      await cli({ cwd: dir }).latch('device', 'invite', '--ssh', '--loopback', '--code-file', 'bad1', '--data-dir', noTls.dataDir),
    ).toBe(1)
    expect(await cli({ cwd: dir }).latch('device', 'invite', '--public-key', key, '--code-file', 'bad2', '--data-dir', noTls.dataDir)).toBe(
      1,
    )

    const oneFile = join(dir, 'one.code')
    expect(
      await cli({ cwd: dir }).latch('device', 'invite', '--ssh', '--public-key', key, '--code-file', oneFile, '--data-dir', noTls.dataDir),
    ).toBe(0)
    const oneLines = (await readFile(oneFile, 'utf8')).trim().split('\n')
    expect(oneLines).toHaveLength(1)
    expect(oneLines[0]).toContain(`${noTls.host.loopbackOrigin}/link/#pair=lpi1-`)
    const oneCode = oneLines[0]!.split('#pair=')[1]!

    // A different device key cannot spend a key-bound SSH invitation.
    const wrongKeyRes = await fetch(`${noTls.host.loopbackOrigin}/link/api/enrollments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        publicKey: spkiBase64Url(),
        name: 'impostor',
        invitation: oneCode,
      }),
    })
    expect(wrongKeyRes.status).toBe(403)

    const withTls = await runningHost({ tls: true })
    const twoFile = join(dir, 'two.code')
    expect(
      await cli({ cwd: dir }).latch(
        'device',
        'invite',
        '--ssh',
        '--public-key',
        key,
        '--code-file',
        twoFile,
        '--data-dir',
        withTls.dataDir,
      ),
    ).toBe(0)
    const twoLines = (await readFile(twoFile, 'utf8')).trim().split('\n')
    expect(twoLines).toHaveLength(2)
    expect(twoLines[0]).toContain(`${withTls.host.tlsOrigin}/link/#pair=lpi1-`)
    expect(twoLines[1]).toContain(`${withTls.host.loopbackOrigin}/link/#pair=lpi1-`)
  })

  it('keeps presence/pending and presence/decide on host.sock only, blocks Latch/multiplexer terminals, and approves or denies via latch confirm', async () => {
    const root = await temporaryDirectory()
    const dataDir = join(root, 'data')
    const workspaceRoot = join(root, 'ws')
    const runtimeParent = join(root, 'rt')
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(runtimeParent, { recursive: true, mode: 0o700 })
    const started = await startServer({
      uiDir: resolve('dist/web'),
      port: 0,
      demo: true,
      dataDir,
      workspaceRoot,
      runtimeParent,
      rateLimits: 'relaxed',
      nativeNetwork: false,
      presence: new CliPresenceBackend(),
    })
    cleanups.push(() => started.close())
    await writeHostState(dataDir, {
      version: 2,
      pid: process.pid,
      hostId: started.hostId,
      instanceId: started.instanceId,
      socketPath: started.socketPath,
      loopbackOrigin: started.loopbackOrigin,
      tlsOrigin: null,
      startedAt: started.startedAt,
      dataDir,
    })

    // Strictly refused off host.sock (`loopback-tcp`), and refused for credentialed devices even on host.sock.
    const offPending = await fetch(`${started.loopbackOrigin}/link/api/presence/pending`)
    expect(offPending.status).toBe(401)
    const offDecide = await fetch(`${started.loopbackOrigin}/link/api/presence/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: 'x', previewHash: '0'.repeat(64), decision: 'approve' }),
    })
    expect(offDecide.status).toBe(401)

    // Blocked inside Latch terminals, terminal multiplexers, and non-TTY approvals.
    expect(
      await cli({ tty: true, typed: true, answer: true, env: { TERM_PROGRAM: 'Latch' } }).latch('confirm', '--data-dir', dataDir),
    ).toBe(1)
    expect(
      await cli({ tty: true, typed: true, answer: true, env: { TMUX: '/tmp/tmux-1000/default,1,0' } }).latch(
        'confirm',
        '--data-dir',
        dataDir,
      ),
    ).toBe(1)
    expect(await cli({ tty: false, typed: false }).latch('confirm', '--data-dir', dataDir)).toBe(1)

    // Create a browser loopback invitation and submit an enrollment so a real presence confirmation is pending!
    const codeFile = join(root, 'browser.code')
    expect(await cli({ cwd: root }).latch('device', 'invite', '--loopback', '--code-file', codeFile, '--data-dir', dataDir)).toBe(0)
    const code = (await readFile(codeFile, 'utf8')).trim().split('#pair=')[1]!
    const enrollRes = await fetch(`${started.loopbackOrigin}/link/api/enrollments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        publicKey: spkiBase64Url(),
        name: 'Linux 浏览器',
        invitation: code,
      }),
    })
    expect(enrollRes.status).toBe(202)
    const { enrollment } = (await enrollRes.json()) as { enrollment: { id: string } }

    // Approve interactively via `latch confirm`.
    const approver = cli({ tty: true, typed: true, answer: true })
    expect(await approver.latch('confirm', '--data-dir', dataDir)).toBe(0)
    expect(approver.output.stdout).toContain('允许新设备连接')
    expect(approver.output.stdout).toContain('Linux 浏览器')
    expect(approver.output.stdout).toContain('已批准此次确认请求。')

    const statusRes = await fetch(`${started.loopbackOrigin}/link/api/enrollments/${enrollment.id}`)
    expect(((await statusRes.json()) as { enrollment: { status: string } }).enrollment.status).toBe('approved')

    // Start a second enrollment and deny it non-interactively via `latch confirm --deny`.
    const codeFile2 = join(root, 'browser2.code')
    expect(await cli({ cwd: root }).latch('device', 'invite', '--loopback', '--code-file', codeFile2, '--data-dir', dataDir)).toBe(0)
    const code2 = (await readFile(codeFile2, 'utf8')).trim().split('#pair=')[1]!
    const enrollRes2 = await fetch(`${started.loopbackOrigin}/link/api/enrollments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        publicKey: spkiBase64Url(),
        name: '陌生浏览器',
        invitation: code2,
      }),
    })
    const { enrollment: enrollment2 } = (await enrollRes2.json()) as { enrollment: { id: string } }
    const denier = cli({ tty: false, typed: false })
    expect(await denier.latch('confirm', '--deny', '--data-dir', dataDir)).toBe(0)
    expect(denier.output.stdout).toContain('已拒绝此次确认请求。')
    const statusRes2 = await fetch(`${started.loopbackOrigin}/link/api/enrollments/${enrollment2.id}`)
    expect(((await statusRes2.json()) as { enrollment: { status: string } }).enrollment.status).toBe('denied')
  })
})
