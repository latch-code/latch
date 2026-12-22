import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { validateNativeTlsBinary } from './native-helper.ts'

const execute = promisify(execFile),
  builds = new Map<string, Promise<string>>()
/** Build-time only; no runtime download or compiler invocation is part of a connection. */
export function buildNativeTls(options: { output: string; go?: string; linuxArch?: 'x64' | 'arm64' }): Promise<string> {
  if (!isAbsolute(options.output) || process.platform === 'win32') return Promise.reject(new Error('Native TLS helper build unavailable'))
  const previous = builds.get(options.output)
  if (previous) return previous
  const operation = (async () => {
    const source = fileURLToPath(new URL('../native/main.go', import.meta.url))
    const license = `${options.output}.LICENSE`,
      licenseTemporary = `${license}.${randomUUID()}.tmp`
    await mkdir(dirname(options.output), { recursive: true })
    try {
      await writeFile(licenseTemporary, await readFile(new URL('../native/GO-LICENSE', import.meta.url)), { flag: 'wx', mode: 0o644 })
      await rename(licenseTemporary, license)
    } finally {
      await rm(licenseTemporary, { force: true })
    }
    try {
      const [binary, input] = await Promise.all([lstat(options.output), lstat(source)])
      if (!options.linuxArch && binary.mtimeMs >= input.mtimeMs) {
        await validateNativeTlsBinary(options.output)
        return options.output
      }
    } catch {
      /* A missing or obsolete binary is rebuilt from local product source. */
    }
    const temporary = `${options.output}.${randomUUID()}.tmp`
    await mkdir(dirname(options.output), { recursive: true })
    try {
      await execute(options.go ?? 'go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', temporary, source], {
        env: {
          ...Object.fromEntries(
            ['PATH', 'HOME', 'TMPDIR', 'GOCACHE', 'GOMODCACHE', 'GOROOT', 'GOPATH', 'SYSTEMROOT'].flatMap(name =>
              process.env[name] === undefined ? [] : [[name, process.env[name]!]],
            ),
          ),
          GOTOOLCHAIN: 'local',
          CGO_ENABLED: '0',
          GOPROXY: 'off',
          GOSUMDB: 'off',
          ...(options.linuxArch ? { GOOS: 'linux', GOARCH: options.linuxArch === 'x64' ? 'amd64' : 'arm64' } : {}),
        },
        timeout: 120000,
        maxBuffer: 1048576,
      })
      if (options.linuxArch) {
        // A cross-built binary cannot run on the builder. Check its ELF machine and Go metadata here.
        // The Host still checks the live component's version before admitting a connection.
        const header = (await readFile(temporary)).subarray(0, 20)
        const { stdout } = await execute(options.go ?? 'go', ['version', temporary], {
          timeout: 10000,
          env: { PATH: process.env.PATH, GOTOOLCHAIN: 'local' },
        })
        const match = /: go1\.(26|27)\.(\d+)$/u.exec(stdout.trim())
        if (
          header.length !== 20
          || header.readUInt32BE(0) !== 0x7f454c46
          || header.readUInt16LE(18) !== (options.linuxArch === 'x64' ? 62 : 183)
          || !match
          || Number(match[2]) < (match[1] === '26' ? 10 : 3)
        )
          throw new Error('Invalid Linux native TLS component')
      } else await validateNativeTlsBinary(temporary)
      await rename(temporary, options.output)
      return options.output
    } finally {
      await rm(temporary, { force: true })
    }
  })()
  builds.set(options.output, operation)
  void operation
    .finally(() => {
      if (builds.get(options.output) === operation) builds.delete(options.output)
    })
    .catch(() => {})
  return operation
}
