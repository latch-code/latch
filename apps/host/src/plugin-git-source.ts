import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GIT_PLUGIN_OID } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { blobId, findGit } from './changes/git.ts'
import { EgressDenied } from './egress-denied.ts'
import {
  externalLimit,
  invalidSource,
  PAGE_DIR,
  PAGE_ENTRIES,
  PAGE_FILE,
  safeSourcePath,
  type ExternalPluginFiles,
  type ExternalReaderOptions,
} from './plugin-external-files.ts'
import { parseGitRepository } from './plugin-external-source.ts'

const REF = /^[A-Za-z0-9._/-]{1,180}$/u
const TIME_MS = 25_000
const TRANSFER_BYTES = 16 * 1024 * 1024
const OBJECT_BYTES = 16 * 1024 * 1024
const EXPANDED_BYTES = 64 * 1024 * 1024
const OBJECTS = 24_000
const TREE_ENTRIES = 20_000
const REQUEST_BYTES = 64 * 1024
const REQUESTS = 12
const SERVICE = 'git-upload-pack'
const ADVERTISEMENT = 'application/x-git-upload-pack-advertisement'
const QUERY = 'application/x-git-upload-pack-request'
const RESULT = 'application/x-git-upload-pack-result'
const HTTP_PATH = '/plugin.git'
const TOKEN_HEADER = 'x-latch-git-read'
const FILE_MODE = /^(?:100644|100755)$/u

const gitUnavailable = () =>
  new AppError(404, 'plugin-external-git-unavailable', 'Git 仓库或版本不存在，或无法匿名读取。私有仓库可从本机检出的目录导入。')
const gitInvalid = () => new AppError(502, 'plugin-external-git-invalid', '无法核对 Git 仓库返回的提交或文件。')
const gitUnreachable = () => new AppError(502, 'plugin-external-git-unreachable', '暂时无法连接 Git 仓库，请稍后重试。')
const prohibitedPath = () => new AppError(403, 'plugin-external-path', '来源中有受保护的路径或链接。请选择正常的插件目录和文件。')
const changedCommit = () => new AppError(409, 'plugin-external-changed', '无法读取已选的 Git 提交，请重新检查来源。')

function gitBinary(): string {
  const binary = findGit()
  if (!binary) throw new AppError(503, 'plugin-external-git-missing', '这台电脑没有可用的 Git。')
  return binary
}

function operationSignal(options: ExternalReaderOptions): AbortSignal {
  const timeout = AbortSignal.timeout(TIME_MS)
  return options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
}

const SAFE_CONFIG = [
  '--no-pager',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=',
  '-c',
  'credential.helper=',
  '-c',
  'protocol.allow=never',
  '-c',
  'http.followRedirects=false',
  '-c',
  'fetch.unpackLimit=1',
  '-c',
  'fetch.fsckObjects=true',
  '-c',
  'gc.auto=0',
  '-c',
  'pack.threads=1',
  '-c',
  'core.bigFileThreshold=1m',
  '-c',
  'core.deltaBaseCacheLimit=1m',
  '-c',
  'protocol.version=2',
]

/**
 * The Git binary sees only private, temporary directories. Its only network command is allowed to reach the
 * bridge using HTTP, and only that command can read the bridge's authorization header.
 */
function runGit(
  binary: string,
  home: string,
  args: string[],
  { signal, limit = 4096, authFile, cwd = home }: { signal: AbortSignal; limit?: number; authFile?: string; cwd?: string },
): Promise<Buffer> {
  if (signal.aborted) throw gitUnreachable()
  return new Promise((resolve, reject) => {
    // A pack remains compressed on disk. Git's allocation limit also covers reconstructed deltas, while the kernel
    // limits CPU and individual file writes and the parent limits elapsed time.
    const child = spawn(
      '/bin/sh',
      [
        '-c',
        'ulimit -c 0 && ulimit -t 8 && ulimit -f 65536 && exec "$@"',
        'latch-plugin-git',
        binary,
        ...SAFE_CONFIG,
        ...(authFile ? ['-c', 'protocol.http.allow=always'] : []),
        ...args,
      ],
      {
        cwd,
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: home,
          XDG_CONFIG_HOME: home,
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: authFile ?? '/dev/null',
          // Even ls-remote (before repo exists) cannot discover an ancestor repository of TMPDIR.
          GIT_DIR: join(home, 'repo'),
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOC_LIMIT: String(32 * 1024 * 1024),
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    const chunks: Buffer[] = []
    let bytes = 0
    let failure: AppError | undefined
    const stop = (cause: AppError) => {
      failure ??= cause
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The process group already exited.
      }
    }
    const abort = () => stop(gitUnreachable())
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (part: Buffer) => {
      bytes += part.length
      if (bytes > limit) stop(externalLimit())
      else chunks.push(part)
    })
    child.on('error', () => {
      failure ??= gitInvalid()
    })
    child.on('close', code => {
      signal.removeEventListener('abort', abort)
      if (failure || code !== 0) reject(failure ?? gitInvalid())
      else resolve(Buffer.concat(chunks))
    })
  })
}

function repoUrl(repository: string): URL {
  if (parseGitRepository(repository) !== repository) throw invalidSource()
  return new URL(repository)
}

async function packRequest(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  if (req.headers['content-type'] !== QUERY || req.headers['content-encoding'] !== undefined) throw gitInvalid()
  if (Number(req.headers['content-length']) > REQUEST_BYTES) throw externalLimit()
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    bytes += chunk.length
    if (bytes > REQUEST_BYTES) throw externalLimit()
    chunks.push(chunk)
  }
  if (!bytes) throw gitInvalid()
  return Uint8Array.from(Buffer.concat(chunks, bytes))
}

/** The bridge is a bounded upload-pack handler for one immutable HTTPS path, with no other proxy behavior. */
async function withGitRemote<T>(
  repository: string,
  directory: string,
  options: ExternalReaderOptions,
  signal: AbortSignal,
  action: (url: string, authFile: string) => Promise<T>,
): Promise<T> {
  const upstream = repoUrl(repository)
  const token = randomBytes(32).toString('hex')
  let host = ''
  let failure: AppError | undefined
  let bytes = 0
  let requests = 0
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const advertising =
      req.method === 'GET'
      && req.url === `${HTTP_PATH}/info/refs?service=${SERVICE}`
      && req.headers['transfer-encoding'] === undefined
      && (req.headers['content-length'] === undefined || req.headers['content-length'] === '0')
    const asking = req.method === 'POST' && req.url === `${HTTP_PATH}/${SERVICE}`
    if (req.headers.host !== host || req.headers.origin !== undefined || req.headers[TOKEN_HEADER] !== token || (!advertising && !asking)) {
      res.writeHead(404).end()
      return
    }
    const disconnected = new AbortController()
    res.once('close', () => disconnected.abort())
    const requestSignal = AbortSignal.any([signal, disconnected.signal])
    const read = async () => {
      options.check?.()
      if (++requests > REQUESTS || failure) throw failure ?? externalLimit()
      const target = new URL(upstream)
      target.pathname += advertising ? '/info/refs' : `/${SERVICE}`
      if (advertising) target.searchParams.set('service', SERVICE)
      const protocol = req.headers['git-protocol']
      const accept = advertising ? ADVERTISEMENT : RESULT
      const body = asking ? await packRequest(req) : undefined
      const response = await options.fetch(target.href, {
        method: advertising ? 'GET' : 'POST',
        redirect: 'manual',
        credentials: 'omit',
        signal: requestSignal,
        headers: {
          accept,
          'user-agent': 'Latch',
          ...(asking ? { 'content-type': QUERY } : {}),
          ...(typeof protocol === 'string' && /^version=[012]$/u.test(protocol) ? { 'git-protocol': protocol } : {}),
        },
        ...(body ? { body } : {}),
      })
      try {
        if (response.status === 429 || (response.status === 403 && response.headers.has('retry-after')))
          throw new AppError(429, 'plugin-external-git-rate-limit', 'Git 仓库暂时限制了匿名读取，请稍后重试。')
        if (response.status >= 500) throw gitUnreachable()
        if (response.status !== 200) throw gitUnavailable()
        if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== accept || !response.body) throw gitInvalid()
        if (Number(response.headers.get('content-length')) > TRANSFER_BYTES - bytes) throw externalLimit()
        res.writeHead(200, { 'content-type': accept })
        const reader = response.body.getReader()
        try {
          for (;;) {
            options.check?.()
            const part = await reader.read()
            if (part.done) break
            bytes += part.value.length
            if (bytes > TRANSFER_BYTES) throw externalLimit()
            if (!res.write(part.value)) await once(res, 'drain', { signal: requestSignal })
          }
          options.check?.()
          res.end()
        } finally {
          await reader.cancel().catch(() => {})
        }
      } finally {
        if (!response.body?.locked) await response.body?.cancel().catch(() => {})
      }
    }
    void read().catch((cause: unknown) => {
      failure ??=
        cause instanceof AppError
          ? cause
          : cause instanceof EgressDenied || (cause instanceof Error && cause.cause instanceof EgressDenied)
            ? new AppError(403, 'egress-denied', 'Host 的出站策略拒绝访问这个 Git 仓库。')
            : gitUnreachable()
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    })
  })
  server.on('connect', (_req, socket) => socket.destroy())
  const finish = async () => {
    const settled = new Promise<void>(done => server.close(() => done()))
    server.closeAllConnections()
    await settled
  }
  try {
    server.listen({ port: 0, host: '127.0.0.1', signal })
    await once(server, 'listening', { signal })
    const address = server.address()
    if (!address || typeof address === 'string') throw gitUnreachable()
    host = `127.0.0.1:${address.port}`
    const local = `http://${host}`
    const authFile = join(directory, 'git-http.conf')
    // Even a secondary HTTP request indicated by the peer would go to the bridge and be rejected as proxy traffic.
    await writeFile(authFile, `[http]\nproxy = ${local}\n[http "${local}"]\nproxy =\nextraHeader = ${TOKEN_HEADER}: ${token}\n`, {
      flag: 'wx',
      mode: 0o600,
    })
    const result = await action(local + HTTP_PATH, authFile)
    if (failure) throw failure
    options.check?.()
    return result
  } catch (cause) {
    throw failure ?? (cause instanceof AppError ? cause : gitUnreachable())
  } finally {
    await finish()
  }
}

export async function resolveGitCommit(
  { repository, ref }: { repository: string; ref: string },
  options: ExternalReaderOptions,
): Promise<string> {
  repoUrl(repository)
  options.check?.()
  if (GIT_PLUGIN_OID.test(ref)) return ref
  if (!REF.test(ref) || ref.includes('..') || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')))
    throw invalidSource()
  const binary = gitBinary()
  const signal = operationSignal(options)
  const directory = await mkdtemp(join(tmpdir(), 'latch-plugin-git-'))
  const names =
    ref === 'HEAD'
      ? ['HEAD']
      : ref.startsWith('refs/')
        ? [`${ref}^{}`, ref]
        : [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`]
  try {
    const result = await withGitRemote(repository, directory, options, signal, (url, authFile) =>
      runGit(binary, directory, ['ls-remote', '--', url, ...names], { signal, authFile, limit: 256 * 1024 }),
    )
    const refs = new Map<string, string>()
    for (const line of result.toString('ascii').trimEnd().split('\n')) {
      const [oid, name] = line.split('\t')
      if (!oid || !GIT_PLUGIN_OID.test(oid) || !name || !names.includes(name)) continue
      const previous = refs.get(name)
      if (previous && previous !== oid) throw gitInvalid()
      refs.set(name, oid)
    }
    const commit = names.map(name => refs.get(name)).find(Boolean)
    if (!commit) throw gitUnavailable()
    return commit
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

interface TreeEntry {
  mode: string
  type: string
  oid: string
  size: number
}

function treeEntries(output: Buffer): Map<string, TreeEntry> {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const entries = new Map<string, TreeEntry>()
  let offset = 0
  while (offset < output.length) {
    const end = output.indexOf(0, offset)
    const tab = output.indexOf(9, offset)
    if (end < 0 || tab < 0 || tab >= end) throw gitInvalid()
    const [mode, type, oid, bytes] = output.subarray(offset, tab).toString('ascii').split(/ +/u)
    const size = bytes === '-' ? 0 : Number(bytes)
    if (!mode || !type || !oid || !GIT_PLUGIN_OID.test(oid) || !Number.isSafeInteger(size) || size < 0) throw gitInvalid()
    let path: string
    try {
      path = text.decode(output.subarray(tab + 1, end))
    } catch {
      throw gitInvalid()
    }
    if (!path || entries.has(path)) throw gitInvalid()
    if (entries.size >= TREE_ENTRIES) throw externalLimit()
    entries.set(path, { mode, type, oid, size })
    offset = end + 1
  }
  return entries
}

function checkObjects(output: Buffer): void {
  const lines = output.toString('ascii').trimEnd().split('\n')
  if (lines.length > OBJECTS) throw externalLimit()
  let total = 0
  for (const line of lines) {
    const size = Number(line)
    if (!/^\d+$/u.test(line) || !Number.isSafeInteger(size)) throw gitInvalid()
    total += size
    if (size > OBJECT_BYTES || total > EXPANDED_BYTES) throw externalLimit()
  }
}

export async function gitPluginFiles(
  { repository, commit }: { repository: string; ref: string; commit: string },
  options: ExternalReaderOptions,
): Promise<ExternalPluginFiles> {
  if (!GIT_PLUGIN_OID.test(commit)) throw invalidSource()
  repoUrl(repository)
  options.check?.()
  const binary = gitBinary()
  const signal = operationSignal(options)
  const directory = await mkdtemp(join(tmpdir(), 'latch-plugin-git-'))
  const cwd = join(directory, 'repo')
  const format = commit.length === 40 ? 'sha1' : 'sha256'
  let closing: Promise<void> | undefined
  const close = () => (closing ??= rm(directory, { recursive: true, force: true }))
  const git = (args: string[], limit?: number) => {
    options.check?.()
    if (closing) throw gitInvalid()
    return runGit(binary, directory, args, { signal, cwd, ...(limit !== undefined ? { limit } : {}) })
  }
  try {
    await runGit(binary, directory, ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, cwd], { signal })
    await withGitRemote(repository, directory, options, signal, (url, authFile) =>
      runGit(
        binary,
        directory,
        ['fetch', '--depth=1', '--no-auto-maintenance', '--no-tags', '--no-recurse-submodules', '--quiet', '--', url, commit],
        { signal, cwd, authFile },
      ),
    )
    const actual = await git(['rev-parse', '--verify', '--end-of-options', 'FETCH_HEAD^{commit}'])
    if (actual.toString('ascii').trim() !== commit) throw changedCommit()
    checkObjects(await git(['cat-file', '--batch-check=%(objectsize)', '--batch-all-objects', '--unordered'], OBJECTS * 16))
    const entries = treeEntries(await git(['ls-tree', '-r', '-t', '-z', '-l', '--full-tree', commit], TREE_ENTRIES * 400))
    return {
      async read(path, limit) {
        options.check?.()
        if (closing || signal.aborted) throw gitUnreachable()
        if (!safeSourcePath(path)) throw prohibitedPath()
        const parts = path.split('/')
        for (let index = 1; index < parts.length; index++) {
          const parent = entries.get(parts.slice(0, index).join('/'))
          if (!parent) return undefined
          if (parent.type !== 'tree' || parent.mode !== '040000') throw prohibitedPath()
        }
        const file = entries.get(path)
        if (!file) return undefined
        if (file.type !== 'blob' || !FILE_MODE.test(file.mode)) throw prohibitedPath()
        if (file.size > limit) throw externalLimit()
        const contents = await git(['cat-file', 'blob', file.oid], Math.min(limit, file.size))
        if (contents.length !== file.size || blobId(contents, format) !== file.oid) throw gitInvalid()
        return contents
      },
      async pageFiles() {
        options.check?.()
        if (closing || signal.aborted) throw gitUnreachable()
        let found = 0
        const paths: string[] = []
        for (const [path, entry] of entries) {
          if (path !== PAGE_DIR && !path.startsWith(`${PAGE_DIR}/`)) continue
          if (++found > PAGE_ENTRIES) throw externalLimit()
          if (entry.mode === '120000' || entry.mode === '160000') throw prohibitedPath()
          if (path !== PAGE_DIR && entry.type === 'blob' && FILE_MODE.test(entry.mode) && safeSourcePath(path) && PAGE_FILE.test(path))
            paths.push(path)
        }
        return paths
      },
      close,
    }
  } catch (cause) {
    await close()
    throw cause
  }
}
