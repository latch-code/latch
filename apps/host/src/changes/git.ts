// Read-only Git for the 未提交 and 与 main 比较 scopes. Git only resolves commits, lists a commit's tree and the index,
// and returns blobs: it never compares the work tree itself, because that runs the clean filter a repository's
// .git/config may name for any file (`git diff` does even with --no-ext-diff --no-textconv). The Host hashes the work
// tree's files the way Git does and compares them with the tree. The same runner, with more options, makes worktrees
// (`../worktrees.ts`).
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { GitOperation } from '@latch-code/protocol'
import { readGitMetadataFile, type GitLayout } from '../branch-reader.ts'

/** Every Git process gets these and nothing it could take from the Host's environment or a repository's hooks. */
const HARDENED = [
  '--no-pager',
  '-c',
  'core.fsmonitor=',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'diff.external=',
  '-c',
  'protocol.allow=never',
  '-c',
  'core.untrackedCache=false',
  // Not reached by the commands the Host runs; emptied so a later command cannot pick them up by accident.
  '-c',
  'core.alternateRefsCommand=',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'tag.gpgSign=false',
  '-c',
  'core.editor=:',
]
/**
 * Hooks Git 2.54 and later run from configuration (`hook.<name>.command` with `hook.<name>.event`), which
 * `core.hooksPath` does not turn off. Every name any configuration scope gives is switched off for each process.
 */
const CONFIG_HOOK = /^hook\.([\s\S]*)\.[a-z][a-z0-9-]*$/u
const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
/**
 * Where the Host looks for Git, in order. Not /usr/bin/git on macOS: without the developer tools that stub opens a
 * window offering to install them.
 */
const CANDIDATES =
  process.platform === 'darwin'
    ? [
        '/opt/homebrew/bin/git',
        '/usr/local/bin/git',
        '/Library/Developer/CommandLineTools/usr/bin/git',
        '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
      ]
    : ['/usr/bin/git', '/usr/local/bin/git']
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

export class GitError extends Error {
  /**
   * `unsafe-config`: a hook in the configuration whose name cannot be switched off from the command line. `stderr`: the
   * start of what Git printed there, only for a run that asked for it, to tell its refusals apart; never for a client.
   */
  constructor(
    readonly reason: 'failed' | 'timeout' | 'output-limit' | 'unsafe-config' | 'aborted',
    readonly stderr?: string,
  ) {
    super(`git-${reason}`)
  }
}

/**
 * `-c hook.<name>.enabled=false` for every hook a `config --null --name-only --list` listing names. A name with `=` or a
 * line break, or a key under `hook.` of a shape not understood here, cannot be switched off that way: `unsafe-config`.
 */
export function configHookArgs(listing: string): string[] {
  const names = new Set<string>()
  for (const key of listing.split('\0')) {
    if (!key.toLowerCase().startsWith('hook.')) continue
    const name = CONFIG_HOOK.exec(key)?.[1]
    // Any other shape under `hook.` is one this code does not understand, so nothing runs.
    if (name === undefined || /[=\r\n\0]/u.test(name)) throw new GitError('unsafe-config')
    // The empty name too: `-c hook..enabled=false` switches off `[hook ""]`.
    names.add(name)
  }
  return [...names].flatMap(name => ['-c', `hook.${name}.enabled=false`])
}

export function findGit(candidates: readonly string[] = CANDIDATES): string | undefined {
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Not installed there.
    }
  }
  return undefined
}

export interface TreeEntry {
  /** `100644`, `100755` or `120000` (a symlink); trees and submodules are not listed. */
  mode: string
  oid: string
  size: number
}

export interface IndexListing {
  /** Paths in the index, without the ones marked skip-worktree. */
  tracked: Set<string>
  /** Paths marked skip-worktree (a sparse checkout): absent from the work tree on purpose. */
  skipped: Set<string>
  /** Untracked paths that no ignore rule covers. */
  untracked: Set<string>
  /** Tracked paths Git marks as unmerged. */
  unmerged: Set<string>
}

export interface TrackedListing {
  /** Paths in the index, without the ones marked skip-worktree. */
  readonly tracked: ReadonlySet<string>
  /** Paths marked skip-worktree (a sparse checkout): absent from the work tree on purpose. */
  readonly skipped: ReadonlySet<string>
}

interface TrackedCacheEntry {
  sig: string
  at: number
  value: TrackedListing | undefined
}

interface IndexCacheEntry {
  sig: string
  at: number
  value: IndexListing | undefined
}

const TRACKED_CACHE_LIMIT = 64
const TRACKED_CACHE_MAX_AGE_MS = 15_000
const INDEX_CACHE_LIMIT = 64
const INDEX_CACHE_MAX_AGE_MS = 2_000

/**
 * Commands no hook event fires for: only these reuse a recent listing of the configured hooks (`GitReader.configHooks`),
 * so a change that listing misses can at worst leave a hook not switched off for a command that never runs it. Every
 * other command, and any run with its own environment or a write check, lists the configuration again first.
 */
const NO_HOOK_COMMANDS: ReadonlySet<string> = new Set([
  'cat-file',
  'check-attr',
  'check-ignore',
  'check-ref-format',
  'config',
  'diff-tree',
  'for-each-ref',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'rev-list',
  'rev-parse',
  'show-ref',
  'status',
  'var',
])
const HOOK_CACHE_LIMIT = 64
/** A bound on top of the files' signatures, for configuration read from where they do not look (an include). */
const HOOK_CACHE_MAX_AGE_MS = 5_000

interface HookCacheEntry {
  sig: string
  at: number
  args: readonly string[]
}

/** The Git command `args` run: the first argument after the `-c` pairs and other options before it. */
function subcommandOf(args: readonly string[]): string | undefined {
  let index = 0
  while (index < args.length) {
    if (args[index] === '-c') index += 2
    else if (args[index]!.startsWith('-')) index++
    else return args[index]
  }
  return undefined
}

async function fileSignature(path: string): Promise<string | undefined> {
  try {
    // `stat`, not `lstat`: Git follows a symlinked configuration file, and a new target is a new device and inode.
    const info = await stat(path, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    // A file that is not there yet changes the signature when it appears; any other failure means no reuse.
    return code === 'ENOENT' || code === 'ENOTDIR' ? '-' : undefined
  }
}

async function indexSignature(gitdir: string): Promise<string | undefined> {
  try {
    const info = await lstat(join(gitdir, 'index'), { bigint: true })
    if (!info.isFile()) return undefined
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch {
    return undefined
  }
}

async function indexListingSignature(layout: GitLayout): Promise<string | undefined> {
  const [idx, root] = await Promise.all([
    indexSignature(layout.gitdir),
    lstat(layout.root, { bigint: true }).then(
      info => (info.isDirectory() ? `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}` : undefined),
      () => undefined,
    ),
  ])
  if (idx === undefined || root === undefined) return undefined
  return `${idx}\0${root}`
}

export interface GitReaderOptions {
  binary: string
  timeoutMs?: number
  /** Whose global Git configuration applies; the Host user's home by default. */
  home?: string
}

interface RunOptions {
  input?: string
  maxBytes: number
  env?: Readonly<Record<string, string>>
  exitCodes?: readonly number[]
  timeoutMs?: number
  /** Recheck a write after reading its hook configuration and before starting the command. */
  authorize?: () => Promise<void>
  /** Keeps up to this many bytes of standard error for a failure's `GitError.stderr`; discarded otherwise. */
  stderrBytes?: number
  /** Aborts the Git process group immediately when the caller disconnects or cancels. */
  signal?: AbortSignal
}

function isHookNeutralEnv(env: Readonly<Record<string, string>> | undefined): boolean {
  if (!env) return true
  for (const [key, value] of Object.entries(env)) {
    if (key === 'GIT_LITERAL_PATHSPECS' || key === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_VALUE_\d+$/u.test(key)) continue
    if (/^GIT_CONFIG_KEY_\d+$/u.test(key) && value.toLowerCase().startsWith('filter.')) continue
    return false
  }
  return true
}

/** Runs fixed Git commands in a work tree whose metadata `readGitLayout` checked, with a scrubbed environment. */
export class GitReader {
  private readonly timeoutMs: number
  private readonly trackedCache = new Map<string, TrackedCacheEntry>()
  private readonly trackedInflight = new Map<string, Promise<TrackedListing | undefined>>()
  private readonly indexCache = new Map<string, IndexCacheEntry>()
  private readonly indexInflight = new Map<string, Promise<IndexListing | undefined>>()
  private readonly hookCache = new Map<string, HookCacheEntry>()
  private readonly hookInflight = new Map<string, Promise<readonly string[]>>()
  constructor(private readonly options: GitReaderOptions) {
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  /**
   * `env` adds variables to the fixed environment, never the Host's own; `exitCodes` lists the statuses that count as
   * success (0 alone by default).
   */
  async run(layout: GitLayout, args: readonly string[], options: RunOptions): Promise<Buffer> {
    if (options.signal?.aborted) throw new GitError('aborted')
    const reusable = isHookNeutralEnv(options.env) && !options.authorize && NO_HOOK_COMMANDS.has(subcommandOf(args) ?? '')
    const disabled = await this.configHooks(layout, options.env, options.signal, reusable)
    if (options.signal?.aborted) throw new GitError('aborted')
    if (options.authorize) await options.authorize()
    if (options.signal?.aborted) throw new GitError('aborted')
    return this.spawn(layout, [...disabled, ...args], options)
  }

  /**
   * `-c hook.<name>.enabled=false` for each configured hook, read from every scope and include as the command will read
   * them. A name with `=` or a line break cannot be passed that way, so nothing runs. With `reusable`, a listing of the
   * same repository read less than `HOOK_CACHE_MAX_AGE_MS` ago is used again while the configuration files it read
   * have the same signature; the signature is taken before the listing, so a change during it is seen next time.
   */
  private async configHooks(
    layout: GitLayout,
    env: Readonly<Record<string, string>> | undefined,
    signal: AbortSignal | undefined,
    reusable: boolean,
  ): Promise<readonly string[]> {
    const key = `${layout.gitdir}\0${layout.root}`
    const sig = reusable ? await this.configSignature(layout) : undefined
    const at = Date.now()
    if (sig !== undefined) {
      const cached = this.hookCache.get(key)
      if (cached && cached.sig === sig && at - cached.at < HOOK_CACHE_MAX_AGE_MS) return cached.args
      if (!signal) {
        const inflightKey = `${key}\0${sig}`
        const inflight = this.hookInflight.get(inflightKey)
        if (inflight) return inflight
        const promise = this.spawn(layout, ['config', '--null', '--name-only', '--list'], {
          maxBytes: 4 * 1024 * 1024,
          ...(env ? { env } : {}),
          timeoutMs: this.timeoutMs,
        })
          .then(listing => {
            const args = configHookArgs(listing.toString('utf8'))
            this.hookCache.delete(key)
            this.hookCache.set(key, { sig, at: Date.now(), args })
            while (this.hookCache.size > HOOK_CACHE_LIMIT) {
              const oldest = this.hookCache.keys().next().value
              if (oldest === undefined) break
              this.hookCache.delete(oldest)
            }
            return args
          })
          .finally(() => {
            if (this.hookInflight.get(inflightKey) === promise) this.hookInflight.delete(inflightKey)
          })
        this.hookInflight.set(inflightKey, promise)
        return promise
      }
    }
    const listing = await this.spawn(layout, ['config', '--null', '--name-only', '--list'], {
      maxBytes: 4 * 1024 * 1024,
      ...(env ? { env } : {}),
      ...(signal ? { signal } : {}),
      timeoutMs: this.timeoutMs,
    })
    const args = configHookArgs(listing.toString('utf8'))
    if (sig !== undefined) {
      this.hookCache.delete(key)
      this.hookCache.set(key, { sig, at, args })
      while (this.hookCache.size > HOOK_CACHE_LIMIT) {
        const oldest = this.hookCache.keys().next().value
        if (oldest === undefined) break
        this.hookCache.delete(oldest)
      }
    }
    return args
  }

  /**
   * The signatures of the configuration files Git reads for this work tree: the repository's (shared by its linked
   * worktrees) and the worktree's own, the global ones under the Git home, and the system ones where this Git binary
   * and the usual builds keep them. Undefined when one cannot be read or the common directory cannot be found.
   */
  private async configSignature(layout: GitLayout): Promise<string | undefined> {
    let common = layout.gitdir
    try {
      // Bounded and non-blocking: a huge `commondir` or a FIFO there only costs this command its reuse.
      const named = (await readGitMetadataFile(join(layout.gitdir, 'commondir'))).text.trim()
      if (named) common = resolve(layout.gitdir, named)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return undefined
    }
    const home = this.options.home ?? homedir()
    const prefix = dirname(dirname(this.options.binary))
    const paths = new Set([
      join(common, 'config'),
      join(layout.gitdir, 'config.worktree'),
      join(home, '.gitconfig'),
      join(home, '.config', 'git', 'config'),
      '/etc/gitconfig',
      join(prefix, 'etc', 'gitconfig'),
      join(prefix, 'share', 'git-core', 'gitconfig'),
    ])
    const signatures = await Promise.all([...paths].map(fileSignature))
    if (signatures.some(signature => signature === undefined)) return undefined
    return signatures.join('|')
  }

  private spawn(layout: GitLayout, args: readonly string[], options: RunOptions): Promise<Buffer> {
    if (options.signal?.aborted) return Promise.reject(new GitError('aborted'))
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.binary, [...HARDENED, ...args], {
        cwd: layout.root,
        env: {
          PATH: SAFE_PATH,
          HOME: this.options.home ?? homedir(),
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          ...options.env,
          // The checked metadata, so neither discovery nor core.worktree can point Git elsewhere.
          GIT_DIR: layout.gitdir,
          GIT_WORK_TREE: layout.root,
        },
        // Standard error is discarded, unless the run keeps its start for a failure.
        stdio: ['pipe', 'pipe', options.stderrBytes ? 'pipe' : 'ignore'],
        // Its own process group, so a stop also ends any process Git started.
        detached: true,
      }) as ChildProcessByStdio<Writable, Readable, Readable | null>
      const chunks: Buffer[] = [],
        errors: Buffer[] = []
      let bytes = 0,
        errorBytes = 0,
        settled = false
      child.stderr?.on('data', (chunk: Buffer) => {
        const room = (options.stderrBytes ?? 0) - errorBytes
        if (room > 0) errors.push(chunk.subarray(0, room))
        errorBytes += chunk.length
      })
      const settle = (error: GitError | undefined) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve(Buffer.concat(chunks))
      }
      const stop = (reason: GitError) => {
        settle(reason)
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
        child.stdout.destroy()
        child.stderr?.destroy()
      }
      const onAbort = () => stop(new GitError('aborted'))
      options.signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => stop(new GitError('timeout')), options.timeoutMs ?? this.timeoutMs)
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > options.maxBytes) stop(new GitError('output-limit'))
        else chunks.push(chunk)
      })
      child.on('error', () => settle(new GitError('failed')))
      child.on('close', code =>
        settle(
          code !== null && (options.exitCodes ?? [0]).includes(code)
            ? undefined
            : new GitError('failed', options.stderrBytes ? Buffer.concat(errors).toString('utf8') : undefined),
        ),
      )
      child.stdin.on('error', () => {})
      child.stdin.end(options.input ?? '')
    })
  }

  /** The commit a revision names, or undefined when there is none (an unborn branch, a missing ref). */
  async commit(layout: GitLayout, revision: 'HEAD' | `refs/${string}`, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const out = (
        await this.run(layout, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`], {
          maxBytes: 256,
          ...(signal ? { signal } : {}),
        })
      )
        .toString('utf8')
        .trim()
      return OID.test(out) ? out : undefined
    } catch (error) {
      if (error instanceof GitError && error.reason === 'failed') return undefined
      throw error
    }
  }

  /** How many commits `to` has that `from` lacks, or undefined when either is not a commit. */
  async ahead(layout: GitLayout, from: string, to: string, signal?: AbortSignal): Promise<number | undefined> {
    if (!OID.test(from) || !OID.test(to)) return undefined
    try {
      const out = (await this.run(layout, ['rev-list', '--count', `${from}..${to}`, '--'], { maxBytes: 64, ...(signal ? { signal } : {}) }))
        .toString('utf8')
        .trim()
      return /^\d+$/u.test(out) ? Number(out) : undefined
    } catch (error) {
      if (error instanceof GitError && error.reason === 'failed') return undefined
      throw error
    }
  }

  async mergeBase(layout: GitLayout, a: string, b: string): Promise<string | undefined> {
    if (!OID.test(a) || !OID.test(b)) return undefined
    try {
      const out = (await this.run(layout, ['merge-base', a, b], { maxBytes: 256 })).toString('utf8').trim()
      return OID.test(out) ? out : undefined
    } catch (error) {
      if (error instanceof GitError && error.reason === 'failed') return undefined
      throw error
    }
  }

  /** The files of a commit's tree, by path relative to the work tree. Undefined past `limit` entries. */
  async tree(layout: GitLayout, commit: string, limit: number): Promise<Map<string, TreeEntry> | undefined> {
    if (!OID.test(commit)) return new Map()
    const out = await this.run(layout, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit], { maxBytes: limit * 400 })
    const entries = new Map<string, TreeEntry>()
    for (const record of splitRecords(out)) {
      const tab = record.indexOf(0x09)
      if (tab < 0) continue
      const [mode, type, oid, size] = record.subarray(0, tab).toString('latin1').split(/ +/u)
      const path = utf8(record.subarray(tab + 1))
      if (type !== 'blob' || !path || !oid || !OID.test(oid) || !['100644', '100755', '120000'].includes(mode!)) continue
      if (entries.size >= limit) return undefined
      entries.set(path, { mode: mode!, oid, size: Number(size) })
    }
    return entries
  }

  /** Only repository .gitignore matches on untracked candidates. Git also resolves index membership and negations. */
  async ignoredPaths(layout: GitLayout, paths: readonly string[], stop?: () => boolean): Promise<Set<string>> {
    const ignored = new Set<string>()
    for (let at = 0; at < paths.length; at += 512) {
      if (stop?.()) break
      const batch = new Set(paths.slice(at, at + 512))
      const answer = await this.run(layout, ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '-v', '-z', '--stdin'], {
        input: [...batch].map(path => `./${path}\0`).join(''),
        maxBytes: 8 * 1024 * 1024,
        exitCodes: [0, 1],
      })
      const records = answer.toString('utf8').split('\0')
      for (let i = 0; i + 3 < records.length; i += 4) {
        const source = records[i]!,
          pattern = records[i + 2]!,
          name = records[i + 3]!
        if (!name.startsWith('./') || pattern.startsWith('!')) continue
        const path = name.slice(2)
        if (!batch.has(path)) continue
        if (source === '.gitignore' || (source.endsWith('/.gitignore') && path.startsWith(source.slice(0, -'.gitignore'.length))))
          ignored.add(path)
      }
    }
    return ignored
  }

  /**
   * Index-only listing (`--cached`, never walking untracked directories), cached against `.git/index`'s stat signature
   * and coalesced across concurrent callers. Undefined past `limit` entries.
   */
  async tracked(layout: GitLayout, limit: number): Promise<TrackedListing | undefined> {
    const key = `${layout.gitdir}\0${limit}`
    const sig = await indexSignature(layout.gitdir)
    const now = Date.now()
    if (sig !== undefined) {
      const cached = this.trackedCache.get(key)
      if (cached && cached.sig === sig && now - cached.at < TRACKED_CACHE_MAX_AGE_MS) {
        this.trackedCache.delete(key)
        this.trackedCache.set(key, cached)
        return cached.value
      }
    }
    const inflightKey = sig !== undefined ? `${key}\0${sig}` : undefined
    if (inflightKey) {
      const existing = this.trackedInflight.get(inflightKey)
      if (existing) return existing
    }
    const load = (async (): Promise<TrackedListing | undefined> => {
      const out = await this.run(layout, ['ls-files', '-z', '-t', '--cached'], { maxBytes: limit * 300 })
      const tracked = new Set<string>()
      const skipped = new Set<string>()
      let count = 0
      for (const record of splitRecords(out)) {
        if (record.length < 3 || record[1] !== 0x20) continue
        const tag = String.fromCharCode(record[0]!),
          path = utf8(record.subarray(2))
        if (!path) continue
        if (++count > limit) {
          if (sig !== undefined) this.rememberTracked(key, sig, undefined)
          return undefined
        }
        if (tag === 'S') skipped.add(path)
        else tracked.add(path)
      }
      const value: TrackedListing = { tracked, skipped }
      if (sig !== undefined) this.rememberTracked(key, sig, value)
      return value
    })()
    if (inflightKey) {
      this.trackedInflight.set(inflightKey, load)
      void load.finally(() => {
        if (this.trackedInflight.get(inflightKey) === load) this.trackedInflight.delete(inflightKey)
      })
    }
    return load
  }

  private rememberTracked(key: string, sig: string, value: TrackedListing | undefined): void {
    this.trackedCache.delete(key)
    this.trackedCache.set(key, { sig, at: Date.now(), value })
    while (this.trackedCache.size > TRACKED_CACHE_LIMIT) {
      const oldest = this.trackedCache.keys().next().value
      if (oldest === undefined) break
      this.trackedCache.delete(oldest)
    }
  }

  /** Drops cached `index()` listings (for example after Latch modifies or removes work-tree files). */
  invalidateIndex(gitdir?: string): void {
    if (gitdir === undefined) {
      this.indexCache.clear()
      return
    }
    const prefix = `${gitdir}\0`
    for (const key of this.indexCache.keys()) if (key.startsWith(prefix)) this.indexCache.delete(key)
  }

  /**
   * The index and the untracked files, in one listing. Undefined past `limit` paths. Cached briefly against
   * `.git/index` and the work-tree root's stat signature with in-flight deduplication so concurrent or rapid change
   * queries do not spawn redundant `git ls-files` processes.
   */
  async index(layout: GitLayout, limit: number, options?: { fresh?: boolean }): Promise<IndexListing | undefined> {
    const key = `${layout.gitdir}\0${limit}`
    const sig = options?.fresh ? undefined : await indexListingSignature(layout)
    const now = Date.now()
    if (sig !== undefined) {
      const cached = this.indexCache.get(key)
      if (cached && cached.sig === sig && now - cached.at < INDEX_CACHE_MAX_AGE_MS) {
        this.indexCache.delete(key)
        this.indexCache.set(key, cached)
        return cached.value
      }
    }
    const inflightKey = sig !== undefined ? `${key}\0${sig}` : undefined
    if (inflightKey) {
      const existing = this.indexInflight.get(inflightKey)
      if (existing) return existing
    }
    const load = (async (): Promise<IndexListing | undefined> => {
      const out = await this.run(layout, ['ls-files', '-z', '-t', '--cached', '--others', '--exclude-standard'], {
        maxBytes: limit * 300,
      })
      const listing: IndexListing = { tracked: new Set(), skipped: new Set(), untracked: new Set(), unmerged: new Set() }
      let count = 0
      for (const record of splitRecords(out)) {
        if (record.length < 3 || record[1] !== 0x20) continue
        const tag = String.fromCharCode(record[0]!),
          path = utf8(record.subarray(2))
        if (!path) continue
        if (++count > limit) {
          if (sig !== undefined) this.rememberIndex(key, sig, undefined)
          return undefined
        }
        if (tag === '?') listing.untracked.add(path)
        else if (tag === 'S') listing.skipped.add(path)
        else {
          listing.tracked.add(path)
          if (tag === 'M') listing.unmerged.add(path)
        }
      }
      if (sig !== undefined) this.rememberIndex(key, sig, listing)
      return listing
    })()
    if (inflightKey) {
      this.indexInflight.set(inflightKey, load)
      void load.finally(() => {
        if (this.indexInflight.get(inflightKey) === load) this.indexInflight.delete(inflightKey)
      })
    }
    return load
  }

  private rememberIndex(key: string, sig: string, value: IndexListing | undefined): void {
    this.indexCache.delete(key)
    this.indexCache.set(key, { sig, at: Date.now(), value })
    while (this.indexCache.size > INDEX_CACHE_LIMIT) {
      const oldest = this.indexCache.keys().next().value
      if (oldest === undefined) break
      this.indexCache.delete(oldest)
    }
  }

  /** Blob contents by object ID; one over `maxSize`, missing or not a blob is left out. */
  async blobs(layout: GitLayout, oids: readonly string[], maxSize: number): Promise<Map<string, Buffer>> {
    const wanted = [...new Set(oids.filter(oid => OID.test(oid)))]
    const blobs = new Map<string, Buffer>()
    if (!wanted.length) return blobs
    const out = await this.run(layout, ['cat-file', '--batch'], {
      input: `${wanted.join('\n')}\n`,
      maxBytes: wanted.length * (maxSize + 200),
    })
    let at = 0
    while (at < out.length) {
      const end = out.indexOf(0x0a, at)
      if (end < 0) break
      const [oid, type, size] = out.subarray(at, end).toString('latin1').split(' ')
      at = end + 1
      if (type === 'missing' || size === undefined) continue
      const length = Number(size)
      if (!Number.isSafeInteger(length) || at + length > out.length) break
      if (type === 'blob' && length <= maxSize && oid) blobs.set(oid, out.subarray(at, at + length))
      at += length + 1
    }
    return blobs
  }
}

/** What each marker Git leaves in its metadata means. Looked up per work tree: a linked one has its own. */
const OPERATIONS: ReadonlyArray<[marker: string, operation: GitOperation]> = [
  ['MERGE_HEAD', 'merge'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
]

/** What Git is in the middle of here. A marker that cannot be read counts as an error, never as nothing under way. */
export async function gitOperation(layout: GitLayout): Promise<GitOperation | undefined> {
  for (const [marker, operation] of OPERATIONS) {
    try {
      await lstat(join(layout.gitdir, marker))
      return operation
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw new GitError('failed')
    }
  }
  return undefined
}

function splitRecords(out: Buffer): Buffer[] {
  const records: Buffer[] = []
  for (let at = 0; at < out.length;) {
    const end = out.indexOf(0, at)
    records.push(out.subarray(at, end < 0 ? out.length : end))
    at = end < 0 ? out.length : end + 1
  }
  return records
}

/** A path as Git printed it, or undefined when it is not UTF-8 (the Host could not name that file). */
function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** The object ID Git gives these bytes as a blob, in the repository's hash (SHA-1, or SHA-256 for 64-digit IDs). */
export function blobId(bytes: Uint8Array, format: 'sha1' | 'sha256'): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}
