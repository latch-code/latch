import type { BigIntStats } from 'node:fs'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isFileMention, type FileObservationReason } from '@latch-code/protocol'
import { fileKey, ProtectedIndex, signature, snapshotFsThrottle } from '../changes/walk.ts'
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
  const queue = scopes.map(({ root, path }) => {
    const tree: Directory = { entries: new Map() }
    const scan: Scan = { tree }
    scans.set(fileKey(root.id, path), scan)
    return { root, path, depth: path ? path.split('/').length : 0, tree, scan }
  })
  const index = await ProtectedIndex.of(protectedPaths)
  const admittedRoots = new Map<string, BigIntStats | null>()
  const canOpenDirectory = async (root: FileRoot, full: string) => {
    if ((await realpath(full)) !== full) return false
    // A notification can start inside a protected folder, and a queued ancestor can be replaced after discovery.
    for (let current = full; ; current = dirname(current)) {
      const info = await lstat(current, { bigint: true })
      if (!info.isDirectory()) return false
      if (current === root.path) {
        if (!admittedRoots.has(root.id)) admittedRoots.set(root.id, (await guard.contains(current)) ? null : info)
        const admitted = admittedRoots.get(root.id)
        return admitted?.dev === info.dev && admitted.ino === info.ino
      }
      if (index.has(current, info) || current === dirname(current)) return false
    }
  }
  let visited = 0
  const stopReason = (): FileObservationReason | undefined => {
    if (limits.stopped()) return 'interrupted'
    if (Date.now() > limits.deadline) return 'scan-time'
    return undefined
  }
  const limitReason = (): FileObservationReason | undefined => stopReason() ?? (visited >= limits.entries ? 'entry-limit' : undefined)
  for (let at = 0; at < queue.length; at++) {
    const { root, path, depth, tree, scan } = queue[at]!
    const incomplete = (reason: FileObservationReason) => {
      tree.gap ??= reason
      scan.reason ??= reason
    }
    const limit = limitReason()
    if (limit || depth > 32) {
      incomplete(limit ?? 'depth-limit')
      continue
    }
    const full = join(root.path, path)
    // Overlap metadata reads within this directory without queueing a whole project ahead of interactive I/O.
    const pending: Array<{ name: string; file: string; info: Promise<BigIntStats | undefined> }> = []
    const flush = async () => {
      for (const entry of pending) {
        const info = await entry.info
        if (info?.isFile() && !index.has(entry.file, info)) {
          tree.entries.set(entry.name, signature(info))
          baselineIdentities?.add(fileIdentity(info))
        }
      }
      pending.length = 0
    }
    try {
      if (!(await canOpenDirectory(root, full))) continue
      const directory = await opendir(full)
      for await (const item of directory) {
        const limit = limitReason()
        if (limit) {
          incomplete(limit)
          break
        }
        visited++
        const child = path ? `${path}/${item.name}` : item.name
        if (item.isSymbolicLink() || ignoredOutput(child) || !isFileMention({ root: root.id, path: child })) continue
        if (item.isDirectory()) {
          if (pending.length) await flush()
          const subtree: Directory = { entries: new Map() }
          tree.entries.set(item.name, subtree)
          queue.push({ root, path: child, depth: depth + 1, tree: subtree, scan })
        } else if (item.isFile()) {
          const file = join(full, item.name)
          const info = snapshotFsThrottle
            .run(async () => {
              // The entry already counts toward the budget, but the scan might have stopped while waiting for I/O.
              const stop = stopReason()
              if (stop) {
                incomplete(stop)
                return undefined
              }
              return lstat(file, { bigint: true })
            })
            .catch((error: unknown) => {
              if (!missingPath(error)) incomplete('unreadable')
              return undefined
            })
          pending.push({ name: item.name, file, info })
          if (pending.length === 16) await flush()
        }
      }
    } catch (error) {
      if (!missingPath(error)) incomplete('unreadable')
    } finally {
      if (pending.length) await flush()
    }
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
