import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { GIT_PLUGIN_OID, gitPluginSshAddress } from '@latch-code/protocol'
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
const sshHostKey = () =>
  new AppError(
    409,
    'plugin-external-ssh-host-key',
    '目标电脑还不认识这个 SSH 主机，或主机密钥变了。请在目标电脑的终端用 ssh 连接并核对指纹。',
  )
const sshDenied = () => new AppError(403, 'plugin-external-ssh-denied', '你的 SSH 密钥不能读取这个仓库，或密钥不在 ssh-agent 里。')
const sshUnavailable = () => new AppError(404, 'plugin-external-ssh-unavailable', 'SSH 仓库或版本不存在，或你的 SSH 密钥不能读取它。')
export const sshMissing = () => new AppError(503, 'plugin-external-ssh-missing', '目标电脑上没有可用的 ssh。')

/**
 * What the one network command of a read uses to reach the repository: its extra configuration and environment, the
 * largest file it may write (`ulimit -f`, which bash, macOS's /bin/sh, counts in KiB; a shell counting 512-byte blocks
 * is only stricter), and, for a transport whose program reports on standard error, the fixed reason for a failure.
 * Standard error is only classified, never returned or logged.
 */
interface Transport {
  config: string[]
  env: Record<string, string>
  fileLimit?: number
  failure?: (stderr: string) => AppError
}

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
 * The Git binary sees only private, temporary directories. Its only network command is given a transport: the bridge
 * over HTTP, whose authorization header only that command can read, or your `ssh`.
 */
function runGit(
  binary: string,
  home: string,
  args: string[],
  { signal, limit = 4096, transport, cwd = home }: { signal: AbortSignal; limit?: number; transport?: Transport; cwd?: string },
): Promise<Buffer> {
  if (signal.aborted) throw gitUnreachable()
  const fileLimit = transport?.fileLimit ?? 65536
  return new Promise((resolve, reject) => {
    // A pack remains compressed on disk. Git's allocation limit also covers reconstructed deltas, while the kernel
    // limits CPU and individual file writes and the parent limits elapsed time.
    const child = spawn(
      '/bin/sh',
      [
        '-c',
        `ulimit -c 0 && ulimit -t 8 && ulimit -f ${fileLimit} && exec "$@"`,
        'latch-plugin-git',
        binary,
        ...SAFE_CONFIG,
        ...(transport?.config ?? []),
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
          GIT_CONFIG_GLOBAL: '/dev/null',
          // Even ls-remote (before repo exists) cannot discover an ancestor repository of TMPDIR.
          GIT_DIR: join(home, 'repo'),
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOC_LIMIT: String(32 * 1024 * 1024),
          ...transport?.env,
        },
        detached: true,
        stdio: ['ignore', 'pipe', transport?.failure ? 'pipe' : 'ignore'],
      },
    )
    const chunks: Buffer[] = []
    const errors: Buffer[] = []
    let errorBytes = 0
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
    child.stdout?.on('data', (part: Buffer) => {
      bytes += part.length
      if (bytes > limit) stop(externalLimit())
      else chunks.push(part)
    })
    child.stderr?.on('data', (part: Buffer) => {
      if (errorBytes >= 16 * 1024) return
      errorBytes += part.length
      errors.push(part)
    })
    child.on('error', () => {
      failure ??= gitInvalid()
    })
    child.on('close', code => {
      signal.removeEventListener('abort', abort)
      if (!failure && code !== 0 && transport?.failure) failure = transport.failure(Buffer.concat(errors).toString('utf8'))
      if (failure || code !== 0) reject(failure ?? gitInvalid())
      else resolve(Buffer.concat(chunks))
    })
  })
}

function checkedRepository(repository: string): void {
  if (parseGitRepository(repository) !== repository) throw invalidSource()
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
  action: (url: string, transport: Transport) => Promise<T>,
): Promise<T> {
  checkedRepository(repository)
  const upstream = new URL(repository)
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
  server.on('clientError', (_error, socket) => socket.destroy())
  const finish = async () => {
    const settled = new Promise<void>(done => server.close(() => done()))
    server.closeAllConnections()
    await settled
  }
  try {
    server.listen({ port: 0, host: '127.0.0.1', signal })
    await once(server, 'listening', { signal })
    server.on('error', () => {})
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
    const result = await action(local + HTTP_PATH, { config: ['-c', 'protocol.http.allow=always'], env: { GIT_CONFIG_GLOBAL: authFile } })
    if (failure) throw failure
    options.check?.()
    return result
  } catch (cause) {
    throw failure ?? (cause instanceof AppError ? cause : gitUnreachable())
  } finally {
    await finish()
  }
}

// Nothing from your configuration that would wait for a person, forward anything, run a local command or keep a
// connection open after the read: what is left is how you reach the host (keys, agent, proxy, user, port).
const SSH_OPTIONS = [
  'BatchMode=yes',
  'StrictHostKeyChecking=yes',
  'UpdateHostKeys=no',
  'ForwardAgent=no',
  'ForwardX11=no',
  'ClearAllForwardings=yes',
  'PermitLocalCommand=no',
  'RemoteCommand=none',
  'RequestTTY=no',
  'ControlMaster=no',
  'ConnectTimeout=10',
  'LogLevel=ERROR',
]
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** OpenSSH's and Git's own wording, mapped to fixed reasons; anything else after connecting reads as unavailable. */
function sshFailure(stderr: string): AppError {
  // index-pack is only ended by this reader's own limits: the size of the pack file it writes, or its CPU time.
  if (/invalid index-pack output|died of signal|file size limit/iu.test(stderr)) return externalLimit()
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No \S+ host key is known/iu.test(stderr)) return sshHostKey()
  if (/Permission denied \(|Too many authentication failures|sign_and_send_pubkey|agent refused operation/iu.test(stderr))
    return sshDenied()
  if (
    /Could not resolve hostname|Connection timed out|Operation timed out|Connection refused|Network is unreachable|No route to host|Connection (?:closed|reset) by|kex_exchange_identification/iu.test(
      stderr,
    )
  )
    return gitUnreachable()
  if (/fsck|bad object|did not send all necessary objects|index-pack failed|unpack-objects failed/iu.test(stderr)) return gitInvalid()
  return sshUnavailable()
}

/**
 * Your `ssh` for the one network command: through a private wrapper that keeps Git's own environment out of it and
 * gives it your agent, PATH and home, so your keys, `~/.ssh/config` and known hosts apply. Latch never reads a key.
 * Only SSH is allowed as the transport, and the fetched pack is bounded by the size of the file it may write.
 */
async function withSshRemote<T>(
  repository: string,
  directory: string,
  options: ExternalReaderOptions,
  action: (url: string, transport: Transport) => Promise<T>,
): Promise<T> {
  checkedRepository(repository)
  const ssh = options.ssh
  if (!ssh) throw sshMissing()
  try {
    await access(ssh.program, constants.X_OK)
  } catch {
    throw sshMissing()
  }
  const env: Record<string, string> = {
    HOME: options.home ?? homedir(),
    PATH: ssh.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    ...(ssh.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: ssh.env.SSH_AUTH_SOCK } : {}),
    SSH_ASKPASS_REQUIRE: 'never',
  }
  const wrapper = join(directory, 'ssh')
  await writeFile(
    wrapper,
    [
      '#!/bin/sh',
      ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
      'unset DISPLAY SSH_ASKPASS',
      `exec ${shellQuote(ssh.program)} ${SSH_OPTIONS.map(option => `-o ${option}`).join(' ')} "$@"`,
      '',
    ].join('\n'),
    { flag: 'wx', mode: 0o700 },
  )
  const result = await action(repository, {
    config: ['-c', 'protocol.ssh.allow=always', '-c', 'ssh.variant=ssh'],
    env: { GIT_SSH: wrapper, GIT_ALLOW_PROTOCOL: 'ssh' },
    fileLimit: TRANSFER_BYTES / 1024,
    failure: sshFailure,
  })
  options.check?.()
  return result
}

function withRemote<T>(
  repository: string,
  directory: string,
  options: ExternalReaderOptions,
  signal: AbortSignal,
  action: (url: string, transport: Transport) => Promise<T>,
): Promise<T> {
  return gitPluginSshAddress(repository)
    ? withSshRemote(repository, directory, options, action)
    : withGitRemote(repository, directory, options, signal, action)
}

export async function resolveGitCommit(
  { repository, ref }: { repository: string; ref: string },
  options: ExternalReaderOptions,
): Promise<string> {
  checkedRepository(repository)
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
    const result = await withRemote(repository, directory, options, signal, (url, transport) =>
      runGit(binary, directory, ['ls-remote', '--', url, ...names], { signal, transport, limit: 256 * 1024 }),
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
    if (!commit) throw gitPluginSshAddress(repository) ? sshUnavailable() : gitUnavailable()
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
  checkedRepository(repository)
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
    await withRemote(repository, directory, options, signal, (url, transport) =>
      runGit(
        binary,
        directory,
        ['fetch', '--depth=1', '--no-auto-maintenance', '--no-tags', '--no-recurse-submodules', '--quiet', '--', url, commit],
        { signal, cwd, transport },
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
