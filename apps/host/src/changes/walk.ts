// Lists the regular files of a session's folders by their metadata, without following a symlink or reading content.
import type { BigIntStats, Dirent } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isFileMention } from '@latch-code/protocol'
import { openRootGitIgnore, type RootGitIgnore } from '../files/git-ignore-scope.ts'
import { isIgnoredPath, isSecretLookingPath } from '../files/ignore.ts'
import { ProtectedPaths, type FileRoot } from '../files/resolve.ts'
import type { GitReader } from './git.ts'

export interface WalkedFile {
  root: string
  /** Relative to the folder, `/`-separated. */
  path: string
  /** `dev:ino:size:mtime:ctime`; any write, replacement or rename of the file changes it. */
  sig: string
  dev: bigint
  ino: bigint
  size: number
  /** Permission bits. */
  mode: number
  /** Its name says it may hold a secret, so its content is never read. */
  secret: boolean
}

export interface Walk {
  /** By `fileKey(root, path)`. */
  files: Map<string, WalkedFile>
  /** Folders walked to the end. In any other, a file missing from `files` may still exist. */
  complete: Set<string>
  /** True when `.gitignore` in that folder omits `path` from the walk. */
  isGitIgnored(root: string, path: string): Promise<boolean>
}

export interface WalkLimits {
  /** Directory entries in all folders together. */
  entries: number
  depth: number
  /** `Date.now()` after which the walk stops where it is. */
  deadline: number
}

export interface WalkGitOptions {
  honourGitignore?: boolean
  git?: GitReader
  gitEntries?: number
}

export const fileKey = (root: string, path: string) => `${root}\n${path}`
export function splitKey(key: string): { root: string; path: string } {
  const at = key.indexOf('\n')
  return { root: key.slice(0, at), path: key.slice(at + 1) }
}

export const signature = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`

const fold = (path: string) => (process.platform === 'darwin' || process.platform === 'win32' ? path.normalize('NFC').toLowerCase() : path)
const ABSENT = new Set(['ENOENT', 'ENOTDIR'])
const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : undefined)

/**
 * Latch's private paths, by spelling and by file-system identity, read once per walk: checking each directory with
 * `ProtectedPaths.contains` would resolve every protected path again for each of them.
 */
export class ProtectedIndex {
  private constructor(
    readonly paths: ProtectedPaths,
    private readonly spelled: ReadonlySet<string>,
    private readonly ids: ReadonlySet<string>,
  ) {}

  static async of(paths: readonly string[], managedHome?: { root: string; protectedAncestor: string }): Promise<ProtectedIndex> {
    const spelled = new Set<string>(),
      ids = new Set<string>()
    for (const path of paths) {
      spelled.add(fold(await realpath(path).catch(() => path)))
      const info = await stat(path, { bigint: true }).catch(() => undefined)
      if (info) ids.add(`${info.dev}:${info.ino}`)
    }
    const guard = new ProtectedPaths(
      paths,
      managedHome && { root: managedHome.root, protectedPaths: paths.filter(path => path !== managedHome.protectedAncestor) },
    )
    return new ProtectedIndex(guard, spelled, ids)
  }

  /** An entry found by walking down from a real folder path, so its path is its real path. */
  has(path: string, info: BigIntStats): boolean {
    return this.ids.has(`${info.dev}:${info.ino}`) || this.spelled.has(fold(path))
  }
}

/** The folders' real paths, in order; a folder that no longer exists, is not a directory or is protected is left out. */
export async function realRoots(folders: readonly FileRoot[], guard: ProtectedIndex): Promise<FileRoot[]> {
  const roots: FileRoot[] = []
  for (const folder of folders) {
    const path = await realpath(folder.path).catch(() => undefined)
    if (!path || !(await stat(path).catch(() => undefined))?.isDirectory()) continue
    if (await guard.paths.contains(path).catch(() => true)) continue
    roots.push({ id: folder.id, path })
  }
  return roots
}

/** Directories read ahead of the one being walked. Their results are taken in walk order, so the walk is the same. */
const READ_AHEAD = 8
/**
 * Process-wide budget for background turn-snapshot file-system operations across all concurrent sessions.
 * Reserves at least 2 libuv worker threads (default UV_THREADPOOL_SIZE is 4) so live HTTP `/snapshot`, `/tasks/:id`,
 * auth persistence, and static asset reads never queue behind hundreds of concurrent `lstat`/`readdir`/`read` calls.
 */
function snapshotFsConcurrency(): number {
  const configured = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? '', 10)
  const pool = Number.isInteger(configured) && configured > 0 ? configured : 4
  return Math.max(2, Math.min(12, pool - 2))
}

/** Runs at most `limit` tasks at a time, in the order they were asked for; a finished task hands its place on. */
export class FsThrottle {
  private active = 0
  private readonly waiting: Array<() => void> = []
  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) this.active++
    else await new Promise<void>(resolve => this.waiting.push(resolve))
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
}

export const snapshotFsThrottle = new FsThrottle(snapshotFsConcurrency())

/** One directory read: its entry count and the children kept, each with its `lstat`. */
type Scan =
  | { failed: true; error: unknown }
  | {
      failed: false
      names: number
      children: Array<{ entry: Dirent; path: string; info: BigIntStats | undefined }>
      /** An `lstat` failed for a reason other than the file being gone. */
      unsure: boolean
    }

async function scanDirectory(
  root: FileRoot,
  directory: string,
  relative: string,
  gitIgnore: RootGitIgnore | undefined,
  throttle: FsThrottle,
): Promise<Scan> {
  let names: Dirent[]
  try {
    names = await throttle.run(() => readdir(directory, { withFileTypes: true }))
  } catch (error) {
    return { failed: true, error }
  }
  const candidates = names
    .map(entry => ({ entry, path: relative ? `${relative}/${entry.name}` : entry.name }))
    .filter(({ entry, path }) => (entry.isFile() || entry.isDirectory()) && !isIgnoredPath(path) && isFileMention({ root: root.id, path }))
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  // Each verdict depends only on the path and the rules, so asking them together answers as asking one by one. They
  // read at most the directory's own `.gitignore`, once, so only the `lstat`s below go through the throttle.
  const omitted = gitIgnore?.inRepo
    ? await Promise.all(
        candidates.map(({ entry, path }) => (entry.isDirectory() ? gitIgnore.isIgnoredDir(path) : gitIgnore.isIgnored(path))),
      )
    : undefined
  const children = omitted ? candidates.filter((_, index) => !omitted[index]) : candidates
  let unsure = false
  const infos = await Promise.all(
    children.map(({ entry }) =>
      throttle
        .run(() => lstat(join(directory, entry.name), { bigint: true }))
        .catch((error: unknown) => {
          if (!ABSENT.has(codeOf(error) as string)) unsure = true
          return undefined
        }),
    ),
  )
  return { failed: false, names: names.length, children: children.map((child, index) => ({ ...child, info: infos[index] })), unsure }
}

/**
 * Walks each folder depth-first in name order, skipping ignored names, symlinks, other non-regular files and protected
 * paths. Stops at the limits and leaves that folder out of `complete`; so does a directory it cannot read.
 */
export async function walkFolders(
  roots: readonly FileRoot[],
  guard: ProtectedIndex,
  limits: WalkLimits,
  gitOptions?: WalkGitOptions,
): Promise<Walk> {
  const files = new Map<string, WalkedFile>(),
    complete = new Set<string>(),
    gitScopes = new Map<string, RootGitIgnore>(),
    // Shared across all concurrent session walks so multi-session turns never saturate libuv's threadpool.
    throttle = snapshotFsThrottle
  let entries = 0
  for (const root of roots) {
    const gitIgnore = gitOptions?.honourGitignore
      ? await openRootGitIgnore(root, {
          ...(gitOptions.git ? { git: gitOptions.git } : {}),
          ...(gitOptions.gitEntries !== undefined ? { entryLimit: gitOptions.gitEntries } : {}),
          deadlineMs: Math.max(50, limits.deadline - Date.now()),
        })
      : undefined
    if (gitIgnore) gitScopes.set(root.id, gitIgnore)
    let finished = true
    const stack: Array<{ relative: string; depth: number; scan?: Promise<Scan> }> = [{ relative: '', depth: 0 }]
    const directoryOf = (relative: string) => (relative ? join(root.path, ...relative.split('/')) : root.path)
    let reading = 0
    const read = (item: (typeof stack)[number]): Promise<Scan> => {
      reading++
      const scan = scanDirectory(root, directoryOf(item.relative), item.relative, gitIgnore, throttle)
      // A read left behind when the walk stops is never awaited.
      scan.then(
        () => reading--,
        () => reading--,
      )
      return (item.scan = scan)
    }
    while (stack.length) {
      if (Date.now() > limits.deadline) {
        finished = false
        break
      }
      const item = stack.pop()!
      const { relative, depth } = item
      const directory = directoryOf(relative)
      const pending = item.scan ?? read(item)
      // The next directories in walk order are the top of the stack.
      const nearest = Math.max(0, stack.length - READ_AHEAD)
      for (let index = stack.length - 1; index >= nearest; index--) {
        if (reading >= READ_AHEAD) break
        const next = stack[index]
        if (next && !next.scan) void read(next)
      }
      const scan = await pending
      if (scan.failed) {
        if (!ABSENT.has(codeOf(scan.error) as string)) finished = false
        continue
      }
      entries += scan.names
      if (entries > limits.entries) {
        finished = false
        break
      }
      if (scan.unsure) finished = false
      // Pushed in reverse, so the stack pops them in name order.
      for (let index = scan.children.length - 1; index >= 0; index--) {
        const { entry, path, info } = scan.children[index]!
        if (!info || info.isSymbolicLink() || guard.has(join(directory, entry.name), info)) continue
        if (info.isDirectory()) {
          if (depth + 1 <= limits.depth) stack.push({ relative: path, depth: depth + 1 })
          else finished = false
        } else if (info.isFile()) {
          files.set(fileKey(root.id, path), {
            root: root.id,
            path,
            sig: signature(info),
            dev: info.dev,
            ino: info.ino,
            size: Number(info.size),
            mode: Number(info.mode & 0o777n),
            secret: isSecretLookingPath(path),
          })
        }
      }
    }
    if (finished) complete.add(root.id)
  }
  return {
    files,
    complete,
    isGitIgnored: async (root, path) => (await gitScopes.get(root)?.isIgnored(path)) ?? false,
  }
}
