import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { isSecretPathName } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { EgressDenied, type FetchLike } from './egress-denied.ts'
import { ProtectedPaths } from './files/resolve.ts'
import { isInsidePath } from './paths.ts'

const githubInput = /^https:\/\/github\.com\/([a-z\d-]{1,39})\/([a-z\d_.-]{1,100})(?:\/tree\/([a-z\d_/.-]{1,180}))?\/?$/iu
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build'])
/** A page package's sources: every file of these kinds under `src/`, whichever source the package is read from. */
export const PAGE_FILE: RegExp = /\.(?:tsx?|js|css|png|webp)$/u
export const PAGE_DIR = 'src'
/** How many entries a walk of a page package's `src/` may visit. */
export const PAGE_ENTRIES = 1024

export interface ExternalReaderOptions {
  fetch: FetchLike
  dataDir: string
  home?: string
  protectedPaths?: readonly string[]
  /** Older local CLI exports can have a plain .json name. Their contents and paths get the same checks. */
  allowPlainJsonBundle?: boolean
  check?: () => void
  signal?: AbortSignal
  /**
   * How a repository with an SSH address is read: this `ssh` program, with your SSH agent, PATH and home taken from
   * `env` (the Host's environment). Without it, SSH addresses are refused.
   */
  ssh?: { program: string; env: NodeJS.ProcessEnv }
}

export interface ExternalPluginFiles {
  read(path: string, limit: number): Promise<Buffer | undefined>
  pageFiles(): Promise<string[]>
  close?(): Promise<void>
}

export const invalidSource = () =>
  new AppError(400, 'plugin-external-source-invalid', '请输入 Git 仓库的 HTTPS 或 SSH 地址，或在目标电脑上选择插件文件夹或插件文件。')
export const invalidContent = () => new AppError(400, 'plugin-external-content-invalid', '来源里的 Latch 目录清单、插件声明或文件无效。')
export const externalLimit = () => new AppError(413, 'plugin-external-limit', '来源里的目录或插件超过了可读取的大小或数量。')
const prohibitedPath = () => new AppError(403, 'plugin-external-path', '来源中有受保护的路径或链接。请选择正常的插件目录和文件。')
const sourceChanged = () => new AppError(409, 'plugin-external-changed', '来源文件在读取时变化了，请重新预览。')
const githubUnreachable = () => new AppError(502, 'plugin-external-github-unreachable', '暂时无法连接 GitHub，请稍后重试。')
export const githubInvalid = () => new AppError(502, 'plugin-external-github-invalid', 'GitHub 返回的提交、文件树或文件内容无法核对。')

export function safeSourcePath(path: string): boolean {
  const parts = path.split('/')
  return (
    Buffer.byteLength(path) <= 256
    && parts.length <= 16
    && parts.every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M} ._+-]*$/u.test(part) && !part.endsWith('.') && !part.endsWith(' '))
    && !parts.some(part => SKIP_DIRS.has(part.toLowerCase()))
    && !isSecretPathName(path)
    && !path.toLowerCase().endsWith('.key')
    && redactKnownSecrets(path) === path
  )
}

export function parseGithubSource(input: string): { repository: string; ref: string } | undefined {
  if (!/^https?:/iu.test(input)) return undefined
  const match = githubInput.exec(input)
  if (!match || redactKnownSecrets(input) !== input) throw invalidSource()
  const [, owner, name, ref = 'HEAD'] = match
  const repo = name.replace(/\.git$/iu, '')
  if (
    !repo
    || /^\.{1,2}$/u.test(repo)
    || ref.includes('..')
    || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))
  )
    throw invalidSource()
  return { repository: `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}`, ref }
}

export function sourceJson(bytes: Buffer, invalid: () => AppError = invalidContent): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw invalid()
  }
}

export function githubRequest(options: ExternalReaderOptions) {
  const signal = options.signal ?? AbortSignal.timeout(25_000)
  return async (url: string, limit: number, accept = 'application/vnd.github+json'): Promise<Buffer> => {
    options.check?.()
    let response: Response
    try {
      response = await options.fetch(url, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal,
        headers: { accept, 'user-agent': 'Latch' },
      })
    } catch (error) {
      if (error instanceof EgressDenied || (error instanceof Error && error.cause instanceof EgressDenied))
        throw new AppError(403, 'egress-denied', 'Host 的出站策略拒绝访问 GitHub。')
      throw githubUnreachable()
    }
    if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel().catch(() => {})
      const { status, headers } = response
      if (status >= 500 && status < 600) throw githubUnreachable()
      if (status === 429 || (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after'))))
        throw new AppError(429, 'plugin-external-github-rate-limit', 'GitHub 暂时限制了匿名读取。请稍后重试，或选用本机目录。')
      if (status === 404 || status === 401 || status === 403)
        throw new AppError(
          404,
          'plugin-external-github-unavailable',
          'GitHub 仓库或版本不存在，或无法公开读取。私有仓库可以从本机已检出的目录导入。',
        )
      if (status === 200) throw externalLimit()
      throw githubInvalid()
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        options.check?.()
        const part = await reader.read().catch(() => {
          throw signal.aborted ? githubUnreachable() : githubInvalid()
        })
        if (part.done) break
        size += part.value.length
        if (size > limit) throw externalLimit()
        chunks.push(part.value)
      }
      options.check?.()
      return Buffer.concat(chunks, size)
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
}

type LocalStat = Awaited<ReturnType<typeof regularStat>>
const regularStat = (path: string) => lstat(path, { bigint: true })
const sameFile = (a: LocalStat, b: LocalStat) => a.dev === b.dev && a.ino === b.ino
const sameRevision = (a: LocalStat, b: LocalStat) =>
  sameFile(a, b) && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.nlink === b.nlink

async function localStat(path: string): Promise<LocalStat | undefined> {
  try {
    return await regularStat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw prohibitedPath()
  }
}

/** MacOS uses /tmp and /var/folders for temporary directories. Only these system aliases have a permitted spelling. */
function temporaryAlias(path: string): string {
  return process.platform === 'darwin' && /^\/(?:tmp|var\/folders)(?=\/|$)/u.test(path) ? `/private${path}` : path
}

async function localPath(input: string, options: ExternalReaderOptions): Promise<string> {
  const home = options.home ?? homedir()
  const expanded = input.startsWith('~/') || (sep === '\\' && input.startsWith('~\\')) ? `${home}${sep}${input.slice(2)}` : input
  const parts = expanded.slice(parse(expanded).root.length).split(sep === '\\' ? /[\\/]/u : '/')
  if (
    !isAbsolute(expanded)
    || expanded.startsWith('\\\\')
    || expanded.startsWith('//')
    || Buffer.byteLength(expanded) > 4096
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(expanded)
    || redactKnownSecrets(expanded) !== expanded
    || parts.some(part => part.startsWith('.') || part.includes(':'))
  )
    throw invalidSource()
  const path = temporaryAlias(resolve(expanded))
  const normalizedHome = await realpath(home).catch(() => resolve(home))
  if (
    isInsidePath(normalizedHome, path)
    || [
      '/System',
      '/Library',
      '/dev',
      '/proc',
      '/sys',
      '/etc',
      '/private/etc',
      '/private/var/db',
      '/private/var/root',
      join(home, 'Library'),
    ].some(root => isInsidePath(path, root))
    || (await new ProtectedPaths([options.dataDir, ...(options.protectedPaths ?? [])]).contains(path))
  )
    throw prohibitedPath()
  return path
}

/** Checks every existing component before opening a pathname, including the chosen root's ancestors. */
async function localEntry(path: string, packageRoot?: string): Promise<LocalStat | undefined> {
  let current = parse(path).root
  const parts = relative(current, path).split(sep)
  for (const [index, name] of parts.entries()) {
    current = join(current, name)
    const info = await localStat(current)
    if (!info) return undefined
    if (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory())) throw prohibitedPath()
    // A checked-out submodule looks like a regular directory. Do not follow embedded repositories from a catalog.
    if (
      info.isDirectory()
      && packageRoot
      && current !== packageRoot
      && isInsidePath(current, packageRoot)
      && (await localStat(join(current, '.git')))
    )
      throw prohibitedPath()
    if (index === parts.length - 1) {
      const canonical = await realpath(current).catch(() => undefined)
      if (!canonical || canonical.normalize('NFC') !== path.normalize('NFC')) throw prohibitedPath()
      return info
    }
  }
  return undefined
}

export async function resolveLocalSource(input: string, options: ExternalReaderOptions) {
  options.check?.()
  const path = await localPath(input, options)
  const info = await localEntry(path)
  options.check?.()
  if (!info) throw new AppError(404, 'plugin-external-local-missing', '目标电脑上找不到所选的插件文件或文件夹。')
  if (info.isDirectory()) return { kind: 'local-folder' as const, directory: path }
  const bundleName = options.allowPlainJsonBundle ? /\.json$/iu : /(?:^|\.)latch-plugin\.json$/iu
  if (info.isFile() && info.nlink === 1n && !isSecretPathName(basename(path)) && bundleName.test(basename(path)))
    return { kind: 'local-bundle' as const, file: path }
  throw invalidSource()
}

async function readLocalFile(path: string, limit: number, check?: () => void, packageRoot?: string): Promise<Buffer | undefined> {
  check?.()
  const before = await localEntry(path, packageRoot)
  if (!before) return undefined
  if (!before.isFile() || before.nlink !== 1n) throw prohibitedPath()
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK).catch(() => {
    throw sourceChanged()
  })
  try {
    const info = await fd.stat({ bigint: true })
    const named = await localEntry(path, packageRoot)
    if (!info.isFile() || !sameRevision(before, info) || !named || !sameRevision(info, named)) throw sourceChanged()
    if (info.size > BigInt(limit)) throw externalLimit()
    const bytes = Buffer.alloc(Number(info.size) + 1)
    let length = 0
    while (length < bytes.length) {
      check?.()
      const part = await fd.read(bytes, length, bytes.length - length, length)
      if (!part.bytesRead) break
      length += part.bytesRead
    }
    check?.()
    const after = await localEntry(path, packageRoot)
    if (length !== Number(info.size) || !after || !sameRevision(info, after) || !sameRevision(info, await fd.stat({ bigint: true })))
      throw sourceChanged()
    return bytes.subarray(0, length)
  } finally {
    await fd.close()
  }
}

export async function localBundleBytes(file: string, limit: number, options: ExternalReaderOptions): Promise<Buffer> {
  const source = await resolveLocalSource(file, options)
  if (source.kind !== 'local-bundle' || source.file !== file) throw invalidSource()
  const bytes = await readLocalFile(file, limit, options.check)
  if (!bytes) throw sourceChanged()
  return bytes
}

export async function localPluginFiles(directory: string, options: ExternalReaderOptions): Promise<ExternalPluginFiles> {
  const source = await resolveLocalSource(directory, options)
  if (source.kind !== 'local-folder' || source.directory !== directory) throw invalidSource()
  const root = await localEntry(directory)
  if (!root?.isDirectory()) throw sourceChanged()
  const checkRoot = async () => {
    options.check?.()
    const current = await localEntry(directory)
    if (!current?.isDirectory() || !sameFile(root, current)) throw sourceChanged()
  }
  return {
    async read(path, limit) {
      if (!safeSourcePath(path)) throw prohibitedPath()
      await checkRoot()
      const target = await localPath(join(directory, ...path.split('/')), options)
      const bytes = await readLocalFile(target, limit, options.check, directory)
      await checkRoot()
      return bytes
    },
    async pageFiles() {
      const paths: string[] = []
      let visited = 0
      const walk = async (prefix: string) => {
        await checkRoot()
        const path = await localPath(join(directory, ...prefix.split('/')), options)
        const before = await localEntry(path, directory)
        if (!before) return
        if (!before.isDirectory()) throw prohibitedPath()
        const handle = await opendir(path).catch(() => {
          throw sourceChanged()
        })
        for await (const entry of handle) {
          options.check?.()
          if (++visited > PAGE_ENTRIES) throw externalLimit()
          const file = `${prefix}/${entry.name}`
          if (!safeSourcePath(file)) continue
          if (entry.isSymbolicLink()) throw prohibitedPath()
          if (entry.isDirectory()) await walk(file)
          else if (entry.isFile() && PAGE_FILE.test(entry.name)) paths.push(file)
        }
        const after = await localEntry(path, directory)
        if (!after || !sameRevision(before, after)) throw sourceChanged()
      }
      await walk(PAGE_DIR)
      return paths
    },
  }
}
