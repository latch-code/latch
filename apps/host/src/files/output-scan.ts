import { constants, type BigIntStats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isFileMention, type FileObservationReason } from '@latch-code/protocol'
import { fileKey, identityOf, ownListing, ProtectedIndex } from '../changes/walk.ts'
import { FileWork, type Listed } from './file-thread.ts'
import { isIgnoredPath, isSecretLookingPath } from './ignore.ts'
import type { FileRoot, ProtectedPaths } from './resolve.ts'

/** A leaf holds the file's metadata signature. A gap belongs to the directory whose listing stopped. */
interface Directory {
  entries: Map<string, Entry>
  gap?: FileObservationReason
}
type Entry = string | Directory
interface Scan {
  tree: Directory
  reason?: FileObservationReason
}
export interface OutputScope {
  root: FileRoot
  path: string
}
interface Folder extends OutputScope {
  depth: number
  tree: Directory
  scan: Scan
  /** As the listing it was found in says; a scope's own directory is looked at first. */
  id?: string
  listed?: Promise<Listed>
}
const DEPTH = 32
/** Directories asked for ahead: enough that the file thread is never idle, few enough that others get a turn. */
const ASKED_AHEAD = 64

export const ignoredOutput = (path: string): boolean => isIgnoredPath(path) || isSecretLookingPath(path)
export const fileIdentity = (info: { dev: bigint; ino: bigint }): string => `${info.dev}:${info.ino}`
/** libuv reads native creation time on macOS and Windows. Elsewhere it can substitute ctime for a missing birthtime. */
export function bornDuringRun(info: { birthtimeNs: bigint; ctimeNs: bigint }, earliest: bigint, until: bigint, platform: string): boolean {
  return (
    info.birthtimeNs > 0n
    && info.birthtimeNs >= earliest
    && info.birthtimeNs < until
    && (platform === 'darwin' || platform === 'win32' || info.birthtimeNs < info.ctimeNs)
  )
}
export function missingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** All scopes share one budget, including the parts of different project folders that need reconciliation. */
export async function scanOutputs(
  scopes: readonly OutputScope[],
  guard: ProtectedPaths,
  protectedPaths: readonly string[],
  limits: { entries: number; deadline: number; stopped(): boolean },
  baselineIdentities?: Set<string>,
): Promise<Map<string, Scan>> {
  const scans = new Map<string, Scan>()
  const queue = scopes.map(({ root, path }): Folder => {
    const tree: Directory = { entries: new Map() }
    const scan: Scan = { tree }
    scans.set(fileKey(root.id, path), scan)
    return { root, path, depth: path ? path.split('/').length : 0, tree, scan }
  })
  const index = await ProtectedIndex.of(protectedPaths)
  const work = new FileWork(limits.deadline)
  const admittedRoots = new Map<string, Promise<BigIntStats | undefined>>()
  /** The identity of a scope's directory: a notification can come from a protected folder, or from where a link leads. */
  const admit = async (root: FileRoot, full: string): Promise<string | undefined> => {
    if ((await realpath(full)) !== full) return undefined
    let id: string | undefined
    for (let current = full; ; current = dirname(current)) {
      const info = await lstat(current, { bigint: true })
      if (!info.isDirectory()) return undefined
      id ??= fileIdentity(info)
      if (current === root.path) {
        if (!admittedRoots.has(root.id))
          admittedRoots.set(
            root.id,
            guard.contains(current).then(inside => (inside ? undefined : info)),
          )
        const admitted = await admittedRoots.get(root.id)
        return admitted?.dev === info.dev && admitted.ino === info.ino ? id : undefined
      }
      if (index.has(current, info) || current === dirname(current)) return undefined
    }
  }
  let visited = 0
  const list = async (folder: Folder): Promise<Listed> => {
    const full = join(folder.root.path, folder.path)
    try {
      const id = folder.id ?? (await admit(folder.root, full))
      if (!id) return 'gone'
      return await ownListing(await work.list(full, limits.entries - visited, true), id, full, index)
    } catch (error) {
      return missingPath(error) ? 'gone' : undefined
    }
  }
  const limitReason = (): FileObservationReason | undefined => {
    if (limits.stopped()) return 'interrupted'
    if (work.closed[0] || Date.now() > limits.deadline) return 'scan-time'
    if (visited >= limits.entries) return 'entry-limit'
    return undefined
  }
  try {
    for (const [at, folder] of queue.entries()) {
      const { root, path, depth, tree, scan } = folder
      const incomplete = (reason: FileObservationReason) => {
        tree.gap ??= reason
        scan.reason ??= reason
      }
      const limit = limitReason()
      if (limit || depth > DEPTH) {
        incomplete(limit ?? 'depth-limit')
        continue
      }
      for (const next of queue.slice(at, at + ASKED_AHEAD)) if (next.depth <= DEPTH) next.listed ??= list(next)
      const listed = await folder.listed!
      // The scan may have been stopped while this directory was waiting for the file thread.
      const stopped = limitReason()
      if (stopped || !listed) {
        incomplete(stopped ?? 'unreadable')
        continue
      }
      if (listed === 'gone') continue
      const left = limits.entries - visited
      visited += Math.min(listed.entries, left)
      if (listed.entries > left) incomplete('entry-limit')
      const guarded = index.inside(join(root.path, path))
      for (const [item, name] of listed.names.slice(0, left).entries()) {
        const child = path ? `${path}/${name}` : name,
          sig = listed.sigs[item]!,
          type = listed.modes[item]! & constants.S_IFMT
        if (ignoredOutput(child) || !isFileMention({ root: root.id, path: child })) continue
        if (sig === '!') incomplete('unreadable')
        if (sig === '!' || !sig || guarded(name, sig)) continue
        if (type === constants.S_IFDIR) {
          const subtree: Directory = { entries: new Map() }
          tree.entries.set(name, subtree)
          queue.push({ root, path: child, depth: depth + 1, tree: subtree, scan, id: identityOf(sig) })
        } else if (type === constants.S_IFREG) {
          tree.entries.set(name, sig)
          baselineIdentities?.add(identityOf(sig))
        }
      }
    }
  } finally {
    work.close()
  }
  return scans
}

/** A missing child is known absent when its parent was fully listed, even if a sibling's scan stopped. */
export function outputEntry(tree: Directory, path: string): { entry?: Entry; gap?: FileObservationReason } {
  let entry: Entry = tree
  if (path) {
    for (const part of path.split('/')) {
      if (typeof entry === 'string') return {}
      const child: Entry | undefined = entry.entries.get(part)
      if (child === undefined) return entry.gap ? { gap: entry.gap } : {}
      entry = child
    }
  }
  return { entry }
}

/** Visit only the two subtrees that a notification named, including known files under a removed directory. */
export function* changedOutputPaths(
  path: string,
  before: Entry | undefined,
  after: Entry | undefined,
  incomplete: (reason: FileObservationReason) => void,
): Generator<string> {
  if (before === after) return
  if (typeof before === 'string' || typeof after === 'string') yield path
  const old = typeof before === 'object' ? before : undefined
  const next = typeof after === 'object' ? after : undefined
  if (old?.gap) incomplete(old.gap)
  if (next?.gap) incomplete(next.gap)
  for (const [name, entry] of next?.entries ?? []) {
    yield* changedOutputPaths(path ? `${path}/${name}` : name, old?.entries.get(name), entry, incomplete)
  }
  for (const [name, entry] of old?.entries ?? []) {
    if (!next?.entries.has(name)) yield* changedOutputPaths(path ? `${path}/${name}` : name, entry, undefined, incomplete)
  }
}
