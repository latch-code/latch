/**
 * `pnpm harness:record --harness <preset> --scenario <name>`: records one scenario from the agent installed on this
 * computer, for its owner to run by hand; `--all` records the handshake of every installed preset. It lives with the
 * tests because it drives the driver through the test kit.
 * See docs/TESTING.md「回放与录制」.
 */
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { AGENT_PRESETS } from '@latch-code/protocol'
import { RECORD_SCENARIOS, recordStderrName } from '@latch-code/testkit'
import { personCommandDirectories, resolveCommand, setCommandSearch } from '../src/index.ts'
import { handshakeTable, recordInstalledHandshakes, recordPreset, recordTarget } from './helpers/record.ts'

const USAGE = `用法：pnpm harness:record -- --harness <预设> --scenario <场景> [--out <目录>] [--env 名=值]... [--home-file 路径=本地文件]...
      pnpm harness:record -- --all [--out <目录>]

在只能连接本地假模型服务的沙箱里启动这台电脑上安装的 Agent，按场景操作一遍并记录 ACP 帧。
Agent 用一个临时的家目录；沙箱只放行到假模型服务端口的连接（本机其他端口可能是通往外网的代理，也挡住），并挡住你家目录里的钥匙串文件与各 Agent 的登录目录。没有沙箱，或沙箱没挡住外部连接或本机其他端口时拒绝运行。自己在本机另开端口通信的 Agent 因此无法这样录制。
结果经过规范化与脱敏，写到 --out（默认一个新的临时目录），由人读过后再移入 packages/testkit/fixtures/replay/。
Agent 的标准错误改写后写在同一目录的 <预设>-<场景>.stderr.local-only.txt：只供在这台电脑上阅读，不是 fixture，不要提交。
--env 与 --home-file 告诉 Agent 去用假模型服务，值里的 {{MODEL_ORIGIN}} 换成它的地址（如 http://127.0.0.1:端口）。

handshake 场景只做一次「测试启动」：不开会话、不发提示词、不登录，也不启动假模型服务，沙箱不放行任何网络地址（本机 unix 套接字照旧放行），所以不需要 --env 与 --home-file。
它的答复只留 Latch 读取的字段，文字写成占位符（Agent 名字与版本、登录方式的 id 与 type 除外）。
--all 对每个已安装的预设录一遍 handshake，没安装的跳过，写到 <目录>/<预设>/handshake.ndjson，最后列出结果。

预设：${AGENT_PRESETS.map(preset => preset.id).join('、')}
场景：${Object.keys(RECORD_SCENARIOS).join('、')}`

const pairs = (values: string[] | undefined, what: string): Record<string, string> =>
  Object.fromEntries(
    (values ?? []).map(value => {
      const at = value.indexOf('=')
      if (at <= 0) throw new Error(`${what} 应写成 名=值：${value}`)
      return [value.slice(0, at), value.slice(at + 1)]
    }),
  )

const cleanups: Array<() => Promise<void> | void> = []

async function main(): Promise<void> {
  const { values } = parseArgs({
    // `pnpm harness:record -- …` may pass the separator on.
    args: process.argv.slice(2).filter(arg => arg !== '--'),
    options: {
      harness: { type: 'string' },
      scenario: { type: 'string' },
      all: { type: 'boolean' },
      out: { type: 'string' },
      env: { type: 'string', multiple: true },
      'home-file': { type: 'string', multiple: true },
      help: { type: 'boolean' },
    },
  })
  const preset = AGENT_PRESETS.find(item => item.id === values.harness)
  // Only the handshake needs nothing told to the agent, so only it can be recorded for every preset alike.
  const scenario = values.scenario ?? (values.all ? 'handshake' : undefined)
  const everyPreset = values.all === true && !values.harness && scenario === 'handshake' && !values.env && !values['home-file']
  if (values.help || !scenario || !RECORD_SCENARIOS[scenario] || (values.all ? !everyPreset : !preset)) {
    console.log(USAGE)
    process.exitCode = values.help ? 0 : 2
    return
  }
  // Like the start script: the person's own programs, where their shell would find them. Logins and version reads stay
  // off (`setLoginPrograms`), so the tee's sandboxed agent is the only program of the person's that runs.
  setCommandSearch(personCommandDirectories)
  const outDir = values.out ?? (await mkdtemp(join(tmpdir(), 'latch-recording-')))
  if (!preset) {
    const rows = await recordInstalledHandshakes({ presets: AGENT_PRESETS, outDir, find: resolveCommand, say: line => console.log(line) })
    console.log(`\n${handshakeTable(rows)}\n`)
    const recorded = rows.filter(row => row.path).length
    console.log(
      recorded
        ? `已录制 ${recorded} 个，写在 ${outDir}。逐个读过后再把 <预设>/handshake.ndjson 移入 packages/testkit/fixtures/replay/<预设>/。`
        : '没有录到任何握手。',
    )
    console.log(`${outDir} 里的 *.stderr.local-only.txt 是各 Agent 的标准错误（已改写），只供在这台电脑上阅读，不要提交。`)
    if (rows.some(row => row.failed)) process.exitCode = 1
    return
  }
  const target = recordTarget(preset)
  if ('skip' in target) throw new Error(target.skip)
  const command = resolveCommand(target.command)
  if (!command) throw new Error(`没有找到 ${target.command}；先安装它`)
  const homeFiles = Object.fromEntries(
    Object.entries(pairs(values['home-file'], '--home-file')).map(([path, file]) => [path, readFileSync(file, 'utf8')]),
  )
  const { path } = await recordPreset({
    preset,
    scenario,
    command,
    target,
    outDir,
    env: pairs(values.env, '--env'),
    homeFiles,
    cleanups,
  })
  console.log(`已写入 ${path}。读过后再移入 packages/testkit/fixtures/replay/${preset.id}/${scenario}.ndjson。`)
  console.log(`${join(outDir, recordStderrName(preset.id, scenario))} 是 Agent 的标准错误（已改写），只供在这台电脑上阅读，不要提交。`)
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
  .finally(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })
