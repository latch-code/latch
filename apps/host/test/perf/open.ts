/**
 * `pnpm perf:open`: opens sessions of a generated store in a real browser and prints one JSON document of what each
 * opening did on screen. Like `run.ts` it asserts nothing. The store and the Hosts are those of `pnpm perf:host`; the
 * browser runs in a third process (e2e/perf/browser.ts), since only that project has Playwright. See docs/TESTING.md
 * 「打开会话的画面」.
 */
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { cpus, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { DataScope } from '@latch-code/protocol'
import type { HostCommand, HostDirectories, StartResult } from './host-process.ts'
import { Child, DENSE_FULL, DENSE_QUICK, generateStore, HARNESS_ID, hostScript, type GeneratedStore } from './store.ts'

const USAGE = `用法：pnpm --silent perf:open --frames <目录> [--quick] [--out <文件>] [--store <目录>] [--ui-dir <目录>]
      [--viewports desktop,tablet,phone] [--schemes light,dark] [--data-scope files|all] [--repeat <次数>] [--cpu <倍数>] [--hold-ms <毫秒>]
      [--cases sessions,shell,running]

在 --shape dense 的合成会话上启动测试 Host，用浏览器打开会话：首次打开、预读过、再次打开与最大的会话，在各处之间切换，打开正在回复的会话，重新载入页面，把每一步的画面写成 JSON。先 pnpm build。
--frames 是逐帧截图与缩略图表的目录。--store 把合成会话留在这个目录，下次直接用；默认用完即删。
--ui-dir 换一份构建好的网页（默认 dist/web），用来对照。--cpu 让页面主线程慢这么多倍，--hold-ms 让每次会话读取晚这么久才到。
--cases 只量其中几组。`

/** Long enough to stay under way while its session is opened, left and opened again. */
const RUNNING_TURN = { chunks: 6_000, tools: 12 }

/** The Host does some work once, 2 s after it starts (`BOARD_WARM_DELAY_MS`); the page comes after it. */
const AFTER_START_MS = 4_000

const cleanups: Array<() => Promise<void>> = []
let cleaning: Promise<void> | undefined
function cleanUp(): Promise<void> {
  return (cleaning ??= (async () => {
    for (let next = cleanups.pop(); next; next = cleanups.pop()) await next()
  })())
}

function listed<T extends string>(value: string | undefined, options: readonly T[], name: string): T[] {
  if (value === undefined) return [...options]
  return value.split(',').map(item => {
    const chosen = options.find(option => option === item)
    if (chosen === undefined) throw new Error(`--${name} 应为 ${options.join('、')} 中的几项`)
    return chosen
  })
}

function number(value: string | undefined, fallback: number, name: string, min: number): number {
  const parsed = value === undefined ? fallback : Number(value)
  if (!Number.isFinite(parsed) || parsed < min) throw new Error(`--${name} 应为不小于 ${min} 的数`)
  return parsed
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter(arg => arg !== '--'),
    options: {
      quick: { type: 'boolean' },
      out: { type: 'string' },
      frames: { type: 'string' },
      store: { type: 'string' },
      'ui-dir': { type: 'string' },
      viewports: { type: 'string' },
      schemes: { type: 'string' },
      'data-scope': { type: 'string' },
      repeat: { type: 'string' },
      cpu: { type: 'string' },
      'hold-ms': { type: 'string' },
      cases: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  if (!values.frames) throw new Error('--frames 是必填项：逐帧截图写到这个目录')
  const frames = resolve(values.frames)
  const uiDir = resolve(values['ui-dir'] ?? 'dist/web')
  if (!(await exists(join(uiDir, 'index.html')))) throw new Error(`${uiDir} 里没有构建好的网页，先运行 pnpm build`)
  const viewports = listed(values.viewports, ['desktop', 'tablet', 'phone'], 'viewports')
  const schemes = listed(values.schemes, ['light', 'dark'], 'schemes')
  const groups = listed(values.cases, ['sessions', 'shell', 'running'], 'cases')
  const dataScope: DataScope = listed(values['data-scope'] ?? 'files', ['files', 'all'], 'data-scope')[0]!
  const repeat = number(values.repeat, 1, 'repeat', 1)
  const cpu = number(values.cpu, 1, 'cpu', 1)
  const holdMs = number(values['hold-ms'], 0, 'hold-ms', 0)
  const note = (text: string) => console.error(`[perf] ${text}`)
  const startedAt = new Date().toISOString()
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()

  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'latch-perf-')))
  cleanups.push(() => rm(temporary, { recursive: true, force: true }))
  const home = join(temporary, 'home')
  await mkdir(home, { mode: 0o700 })
  const childFor = (script: string, env?: Record<string, string>): Child => {
    const child = new Child(script, home, env)
    cleanups.push(() => child.stop())
    return child
  }

  // The sessions name their project's folder, so a store kept is one used at the place it was made in.
  if (values.store) await mkdir(resolve(values.store), { recursive: true, mode: 0o700 })
  const root = values.store ? await realpath(resolve(values.store)) : temporary
  const directories: HostDirectories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
  const kept = join(root, 'store.json')
  let store: GeneratedStore
  if (await exists(kept)) {
    note(`using the sessions kept in ${root}`)
    store = JSON.parse(await readFile(kept, 'utf8')) as GeneratedStore
  } else {
    note('generating the sessions')
    const sizes = { ...(values.quick ? DENSE_QUICK : DENSE_FULL), density: 1 }
    store = await generateStore(root, directories, { draft: false, store: { shape: 'dense', sizes } }, childFor)
    await writeFile(kept, JSON.stringify(store))
  }

  const browser = childFor(fileURLToPath(new URL('../../../../e2e/perf/browser.ts', import.meta.url)), {
    // Playwright finds its browsers below the person's home.
    HOME: process.env.HOME ?? home,
    ...(process.env.LATCH_BROWSER_PATH ? { LATCH_BROWSER_PATH: process.env.LATCH_BROWSER_PATH } : {}),
  })
  // The largest is opened as such; of the rest, the ones after the 30 MB and larger ones are the everyday long sessions.
  const everyday = store.largest.filter(session => session.id !== store.huge && session.bytes < 25 * 1024 * 1024)
  if (everyday.length < 2) throw new Error('the store holds too few long sessions')
  const runs: Array<Record<string, unknown>> = []
  const report = () => ({
    meta: {
      mode: values.quick ? 'quick' : 'full',
      commit: git('rev-parse', 'HEAD'),
      sourceModified: git('status', '--porcelain', '--', 'apps/*/src/**', 'packages/*/src/**') !== '',
      uiDir,
      startedAt,
      cpu: `${cpus()[0]?.model ?? 'unknown'} x${cpus().length}`,
      cpuThrottle: cpu,
      holdMs,
      dataScope,
      sessions: store.sessions,
      hugeBytes: store.hugeFileBytes,
      hugeNewestTurnBytes: store.hugeNewestTurnBytes,
    },
    runs,
  })
  const write = async () => {
    const text = `${JSON.stringify(report(), null, 2)}\n`
    if (values.out) await writeFile(values.out, text)
    else process.stdout.write(text)
  }
  for (let round = 0; round < repeat; round++)
    for (const viewport of viewports)
      for (const scheme of schemes) {
        const name = `${viewport}-${scheme}${repeat > 1 ? `-${round + 1}` : ''}`
        note(`${name}: starting a Host`)
        // Only the first read of a session in a Host's life is a cold one, so each page gets a Host of its own.
        const host = childFor(hostScript)
        const askHost = <T>(command: HostCommand) => host.ask<T>(command)
        const started = await askHost<StartResult>({ type: 'start', directories, dataScope, profile: { enabled: false }, uiDir })
        cleanups.splice(-1, 0, () => rm(started.root, { recursive: true, force: true }))
        await delay(AFTER_START_MS)
        const { url } = await askHost<{ url: string }>({ type: 'invite' })
        note(`${name}: opening sessions`)
        const at = (runs.length * 2) % (everyday.length - 1)
        const loadBefore = loadavg()[0]!
        const sessions = { first: store.small, cold: everyday[at]!.id, ahead: everyday[at + 1]!.id, huge: store.huge }
        const cases = await browser.ask<Record<string, unknown>>({
          type: 'page',
          groups,
          url,
          viewport,
          scheme,
          sessions,
          directory: join(frames, name),
          cpu,
          holdMs,
        })
        if (groups.includes('running')) {
          const { sessionId } = await askHost<{ sessionId: string }>({ type: 'start-turn', harnessId: HARNESS_ID, ...RUNNING_TURN })
          Object.assign(cases, await browser.ask({ type: 'running', session: sessionId, from: sessions.first }))
          await browser.ask({ type: 'close' })
          await askHost({ type: 'drop-session', sessionId })
        } else await browser.ask({ type: 'close' })
        await host.stop()
        runs.push({ viewport, scheme, round: round + 1, loadAverage: Math.round(loadBefore * 100) / 100, cases })
        // A run takes minutes: what is done stays when a later one fails.
        if (values.out) await write()
      }
  if (!values.out) await write()
}

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)
  process.once(signal, () => void cleanUp().finally(() => process.exit(code)))

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
} finally {
  await cleanUp()
}
