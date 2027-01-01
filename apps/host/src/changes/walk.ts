// Lists the regular files of a session's folders by their metadata, without following a symlink or reading content.
import { constants, type BigIntStats } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isFileMention } from '@latch-code/protocol'
import { FileWork, type Listed } from '../files/file-thread.ts'
import { openRootGitIgnore, type RootGitIgnore } from '../files/git-ignore-scope.ts'
import { isIgnoredPath } from '../files/ignore.ts'
import { ProtectedPaths, type FileRoot } from '../files/resolve.ts'
import type { GitReader } from './git.ts'

export interface WalkedFile {
  root: string
  /** Relative to the folder, `/`-separated. */
  path: string
  /** `dev:ino:size:mtime:ctime`; any write, replacement or rename of the file changes it. */
  sig: string
  /** Permission bits. */
  mode: number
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

/** The file thread writes the same. */
export const signature = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
/** The `dev:ino` a signature was taken of. */
export const identityOf = (sig: string) => sig.slice(0, sig.indexOf(':', sig.indexOf(':') + 1))
/** The file a signature was taken of, and its size. */
export function signedFile(sig: string): { dev: bigint; ino: bigint; size: number } {
  const [dev, ino, size] = sig.split(':')
  return { dev: BigInt(dev!), ino: BigInt(ino!), size: Number(size) }
}

const fold = (path: string) => (process.platform === 'darwin' || process.platform === 'win32' ? path.normalize('NFC').toLowerCase() : path)

/**
 * Latch's private paths, by spelling and by file-system identity, read once per walk: checking each directory with
 * `ProtectedPaths.contains` would resolve every protected path again for each of them.
 */
export class ProtectedIndex {
  /** The names in `spelled`, by the directory each is in. */
  private readonly named = new Map<string, Set<string>>()

  private constructor(
    readonly paths: ProtectedPaths,
    private readonly spelled: ReadonlySet<string>,
    private readonly ids: ReadonlySet<string>,
  ) {
    for (const path of spelled) {
      const names = this.named.get(dirname(path)) ?? new Set()
      this.named.set(dirname(path), names.add(basename(path)))
    }
  }

  static async of(paths: readonly string[], managedHome?: { root: string; protectedAncestor: string }): Promise<ProtectedIndex> {
    const spelled = new Set<string>(),
      ids = new Set<string>()
    await Promise.all(
      paths.map(async path => {
        const [real, info] = await Promise.all([realpath(path).catch(() => path), stat(path, { bigint: true }).catch(() => undefined)])
        spelled.add(fold(real))
        if (info) ids.add(`${info.dev}:${info.ino}`)
      }),
    )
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

  /** `has` for the entries of one directory. Most directories hold nothing protected, so most names are not compared. */
  inside(directory: string): (name: string, sig: string) => boolean {
    const names = this.named.get(fold(directory))
    return (name, sig) => this.ids.has(identityOf(sig)) || (names !== undefined && names.has(fold(name)))
  }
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

/**
 * A directory's listing, when `id` was found at that path before. Another directory there now counts as well, unless a
 * link leads to it or it is protected: then what was found is gone.
 */
export async function ownListing(listed: Listed, id: string | undefined, path: string, guard: ProtectedIndex): Promise<Listed> {
  if (!listed || listed === 'gone' || id === undefined || listed.id === id) return listed
  const [real, info] = await Promise.all([realpath(path), lstat(path, { bigint: true })]).catch(() => [])
  return real === path && info?.isDirectory() && !guard.has(path, info) ? listed : 'gone'
}

const typeOf = (mode: number) => mode & constants.S_IFMT

/** Directories asked for and not listed yet: enough that the thread is never idle, few enough that others get a turn. */
const ASKED_AHEAD = 64

/** A directory of the walk. `next` is the one after it in walk order: depth first, by name. */
interface Folder {
  relative: string
  depth: number
  next: Folder | undefined
  /** As the listing it was found in says. */
  id: string | undefined
  /** Settled once its listing came, its files are in `files` and its own folders stand behind it. */
  listed?: Promise<void>
  entries: number
  files: WalkedFile[]
  /** Nothing in it was left unread. */
  whole: boolean
}
const folderAt = (relative: string, depth: number, id?: string, next?: Folder): Folder => ({
  relative,
  depth,
  id,
  next,
  entries: 0,
  files: [],
  whole: true,
})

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
    work = new FileWork(limits.deadline)
  let entries = 0
  try {
    for (const root of roots) {
      // The listing is under way while Git's index is read.
      const listing = work.list(root.path, limits.entries)
      const git = gitOptions?.honourGitignore
        ? await openRootGitIgnore(root, {
            ...(gitOptions.git ? { git: gitOptions.git } : {}),
            ...(gitOptions.gitEntries !== undefined ? { entryLimit: gitOptions.gitEntries } : {}),
            deadlineMs: Math.max(50, limits.deadline - Date.now()),
          })
        : undefined
      if (git) gitScopes.set(root.id, git)
      let at: Folder | undefined = folderAt('', 0),
        asked = 0
      const ask = (folder: Folder, listing: Promise<Listed>) => {
        asked++
        folder.listed = listing.then(listed => {
          asked--
          return sortOut(root, folder, listed, guard, limits.depth, git)
        })
        // Nobody waits for one that is left behind when the walk stops.
        folder.listed.then(askAhead, () => {})
      }
      const list = (folder: Folder) => work.list(directoryOf(root, folder), limits.entries)
      const askAhead = () => {
        for (let folder = at; folder && asked < ASKED_AHEAD; folder = folder.next) if (!folder.listed) ask(folder, list(folder))
      }
      ask(at, listing)
      let finished = true
      for (; at; at = at.next) {
        if (!at.listed) ask(at, list(at))
        askAhead()
        await at.listed
        entries += at.entries
        if (Date.now() > limits.deadline || entries > limits.entries) {
          finished = false
          break
        }
        if (!at.whole) finished = false
        for (const file of at.files) files.set(fileKey(root.id, file.path), file)
      }
      at = undefined
      if (finished) complete.add(root.id)
    }
  } finally {
    work.close()
  }
  return {
    files,
    complete,
    isGitIgnored: async (root, path) => (await gitScopes.get(root)?.isIgnored(path)) ?? false,
  }
}

const directoryOf = (root: FileRoot, folder: Folder) => (folder.relative ? join(root.path, ...folder.relative.split('/')) : root.path)

/** Keeps what the walk records of one directory, and puts the folders in it behind it. */
async function sortOut(
  root: FileRoot,
  folder: Folder,
  listing: Listed,
  guard: ProtectedIndex,
  depth: number,
  git: RootGitIgnore | undefined,
): Promise<void> {
  const directory = directoryOf(root, folder)
  const listed = await ownListing(listing, folder.id, directory, guard)
  if (!listed || listed === 'gone') {
    // Gone since the directory above it was listed: nothing of the walk is missing.
    folder.whole = listed === 'gone'
    return
  }
  folder.entries = listed.entries
  const { names, sigs, modes } = listed
  const kept: number[] = [],
    hidden = new Set<number>(),
    verdicts: Array<Promise<unknown>> = []
  const pathOf = (index: number) => (folder.relative ? `${folder.relative}/${names[index]}` : names[index])
  for (let index = 0; index < names.length; index++) {
    const path = pathOf(index)
    if (isIgnoredPath(names[index]) || !isFileMention({ root: root.id, path })) continue
    kept.push(index)
    const isDirectory = typeOf(modes[index]) === constants.S_IFDIR
    // Each verdict depends only on the path and the rules, so asking them together answers as asking one by one.
    if (git && !git.keeps(path, isDirectory))
      verdicts.push((isDirectory ? git.isIgnoredDir(path) : git.isIgnored(path)).then(ignored => ignored && hidden.add(index)))
  }
  if (verdicts.length) await Promise.all(verdicts)
  const guarded = guard.inside(directory)
  // Backwards, so that the folders end up behind this one in name order.
  for (const index of kept.toReversed()) {
    const sig = sigs[index]
    if (hidden.has(index)) continue
    if (sig === '!') folder.whole = false
    else if (sig && !guarded(names[index], sig)) {
      const type = typeOf(modes[index])
      if (type === constants.S_IFREG) folder.files.push({ root: root.id, path: pathOf(index), sig, mode: modes[index] & 0o777 })
      else if (type === constants.S_IFDIR && folder.depth < depth)
        folder.next = folderAt(pathOf(index), folder.depth + 1, identityOf(sig), folder.next)
      else if (type === constants.S_IFDIR) folder.whole = false
    }
  }
}
