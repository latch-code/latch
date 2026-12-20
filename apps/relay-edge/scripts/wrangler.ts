import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { SetupError, type SetupDeps } from './setup-core.ts'

const FAILED = { code: -1, stdout: '', stderr: '' }
const MAX_OUTPUT_BYTES = 64 * 1024

/** The source entry and a packaged entry use this runner for all Wrangler calls, including secret put. */
export function wranglerRunner(program: string): SetupDeps['wrangler'] {
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const candidates = program.includes('/') ? [resolve(program)] : path.map(directory => join(directory, program))
  const findExecutable = async () => {
    for (const candidate of candidates) {
      const executable = await realpath(candidate).catch(() => undefined)
      if (
        executable
        && (await access(executable, constants.X_OK).then(
          () => true,
          () => false,
        ))
      )
        return executable
    }
    return undefined
  }
  let selected: ReturnType<typeof findExecutable> | undefined
  let verified = false
  return async (args, { cwd, input }) => {
    const versionCheck = args.length === 1 && args[0] === '--version'
    if (versionCheck) verified = false
    else if (!verified) throw new SetupError('请先确认 wrangler 可用')
    selected ??= findExecutable()
    const executable = await selected
    if (!executable) {
      throw new SetupError(
        program.includes('/')
          ? '没有找到指定的 wrangler 程序'
          : '没有找到 wrangler。请先安装（例如 npm install -g wrangler）并登录 Cloudflare（wrangler login）。',
      )
    }

    const scratch = await mkdtemp(join(tmpdir(), 'latch-wrangler-'))
    try {
      // Wrangler may write debug entries even at WRANGLER_LOG=none. Its .log override needs a file path.
      const debugSink = join(scratch, 'wrangler.log')
      await symlink('/dev/null', debugSink)
      const env = {
        PATH: path.join(delimiter),
        HOME: homedir(),
        ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
        ...(process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}),
        NO_COLOR: '1',
        NODE_OPTIONS: '--disable-sigusr1',
        WRANGLER_HIDE_BANNER: 'true',
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_SEND_ERROR_REPORTS: 'false',
        WRANGLER_WRITE_LOGS: 'false',
        WRANGLER_LOG_SANITIZE: 'true',
        WRANGLER_LOG: input === undefined ? 'log' : 'none',
        WRANGLER_LOG_PATH: debugSink,
        WRANGLER_OUTPUT_FILE_PATH: '/dev/null',
      }
      // Secret calls never expose stdout or stderr; non-secret calls capture bounded output for URL parsing and errors.
      const secret = input !== undefined
      const spawnArgs = versionCheck ? args : [...args, '--env-file', '/dev/null']
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(done => {
        const child = spawn(executable, spawnArgs, {
          cwd,
          env,
          stdio: ['pipe', secret ? 'ignore' : 'pipe', secret ? 'ignore' : 'pipe'],
        })
        const collect = (stream: NodeJS.ReadableStream | null) => {
          const chunks: Buffer[] = []
          let size = 0
          stream?.on('data', (chunk: Buffer) => {
            if (size >= MAX_OUTPUT_BYTES) return
            const remaining = MAX_OUTPUT_BYTES - size
            chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining))
            size += Math.min(chunk.length, remaining)
          })
          return () => Buffer.concat(chunks).toString('utf8')
        }
        const readStdout = collect(child.stdout)
        const readStderr = collect(child.stderr)
        child.once('error', () => done(FAILED))
        child.once('close', code => done({ code: code ?? -1, stdout: readStdout(), stderr: readStderr() }))
        child.stdin!.on('error', () => {})
        child.stdin!.end(input)
      })
      if (versionCheck && result.code === 0) verified = true
      return result
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
}
