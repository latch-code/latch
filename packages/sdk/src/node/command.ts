import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The absolute path of the executable regular file `name` on PATH (`options.path`, else the process's), as the Host
 * finds a command; undefined when it is missing. `name` is a program name: one with a path separator is never looked up.
 */
export function findCommand(name: string, options: { path?: string } = {}): string | undefined {
  if (typeof name !== 'string' || !name || name.length > 255 || /[/\\\0]/u.test(name) || name === '.' || name === '..') return undefined
  const extensions =
    process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : ['']
  const directories = (options.path ?? process.env.PATH ?? '').split(delimiter).filter(directory => directory && isAbsolute(directory))
  for (const directory of new Set(directories)) {
    for (const extension of extensions) {
      const candidate = join(directory, name + extension)
      if (executable(candidate)) return candidate
    }
  }
  return undefined
}

export interface RunCommandOptions {
  /** Required: then the whole process group is killed and the result says `timedOut`. */
  timeoutMs: number
  /** Written to standard input, which is then closed; without it standard input is closed from the start. */
  input?: string
  cwd?: string
  /** The whole environment of the program; default the process's. */
  env?: Readonly<Record<string, string>>
  /** Per stream; the rest is dropped and `truncated` set. Default 1 MiB. */
  maxOutputBytes?: number
  /** Aborting kills the process group, as the timeout does, without `timedOut`. */
  signal?: AbortSignal
}

export interface CommandResult {
  /** Exit code; null when a signal ended it. */
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** Some output was over `maxOutputBytes` and dropped. */
  truncated: boolean
}

const DEFAULT_OUTPUT_BYTES = 1024 * 1024

/**
 * Runs the program at the absolute `path` with `args`, as `execFile` does: never through a shell, so no argument is
 * interpreted. The program runs in its own process group, and a timeout or an abort kills that group. Rejects only when
 * the program cannot be started.
 */
export function runCommand(path: string, args: readonly string[], options: RunCommandOptions): Promise<CommandResult> {
  if (typeof path !== 'string' || !isAbsolute(path))
    return Promise.reject(new TypeError('runCommand 需要程序的绝对路径（findCommand 的结果）'))
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) return Promise.reject(new TypeError('runCommand 需要 timeoutMs'))
  if (options.signal?.aborted) return Promise.reject(options.signal.reason)
  const limit = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn(path, [...args], {
      shell: false,
      detached: group,
      windowsHide: true,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: options.env ? { ...options.env } : process.env,
    })
    let timedOut = false,
      truncated = false
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] },
      sizes = { stdout: 0, stderr: 0 }
    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const room = limit - sizes[stream]
      if (chunk.length > room) truncated = true
      if (room <= 0) return
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk
      output[stream].push(kept)
      sizes[stream] += kept.length
    }
    child.stdout?.on('data', collect('stdout'))
    child.stderr?.on('data', collect('stderr'))
    const kill = () => {
      try {
        if (group && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, options.timeoutMs)
    const abort = () => kill()
    options.signal?.addEventListener('abort', abort, { once: true })
    const finish = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
    }
    child.once('error', error => {
      finish()
      reject(error)
    })
    child.once('close', (code, signal) => {
      finish()
      resolve({
        code,
        signal,
        stdout: Buffer.concat(output.stdout).toString('utf8'),
        stderr: Buffer.concat(output.stderr).toString('utf8'),
        timedOut,
        truncated,
      })
    })
    if (child.stdin) {
      // A program that exits without reading its input closes the pipe; that is not the caller's error.
      child.stdin.on('error', () => {})
      child.stdin.end(options.input)
    }
  })
}
