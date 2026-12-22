import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { latchCodeRoot } from '../src/paths.ts'
import { desktopLaunchOptions, desktopShellArguments, desktopShellEnvironment, ensureDesktopHost } from './desktop-host.ts'

const require = createRequire(import.meta.url)
const electron = require('electron') as string
function fail(error: unknown): never {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

let options
try {
  options = desktopLaunchOptions(process.argv.slice(2))
} catch (error) {
  fail(error)
}
if (options.desktopDataDir) console.warn('独立开发环境 · 使用独立的会话、设备和默认工作区。停止服务请运行 pnpm stop -- --dev。')
for (const warning of options.warnings) console.warn(warning)
const host = await ensureDesktopHost(options, {
  onProgress: elapsed => console.warn(elapsed === 0 ? '正在启动 Host…' : `仍在等待 Host 启动（${Math.round(elapsed / 1000)} 秒）…`),
}).catch(fail)
if (host.notice) console.warn(host.notice)
// The shell is told where host.json is; it verifies the Host over host.sock itself. Its code is in apps/desktop/src/.
const args = desktopShellArguments(latchCodeRoot(), host.hostStatePath, options.desktopDataDir)
const app = spawn(electron, args, {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: desktopShellEnvironment(process.env),
})
app.on('exit', code => {
  process.exitCode = code ?? 0
})
