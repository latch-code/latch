import { watch } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isFileMention, type FileChange, type FileObservationReason } from '@latch-code/protocol'
import type { FileTrackingHandle, FileTrackingInput, FileTrackingResult } from '@latch-code/sdk'
import { fileKey, signature, splitKey } from '../changes/walk.ts'
import { isInsidePath } from '../paths.ts'
import { readGitLayout } from '../branch-reader.ts'
import { findGit, GitReader } from '../changes/git.ts'
import { hashObservedOutput, isOutputArtifact, OUTPUT_HASH_BYTES } from './output-digest.ts'
import {
  bornDuringRun,
  changedOutputPaths,
  fileIdentity,
  ignoredOutput,
  missingPath,
  outputEntry,
  scanOutputs,
  type OutputScope,
} from './output-scan.ts'
import { fileFormat } from './metadata.ts'
import { ProtectedPaths, resolveRecorded, type FileRoot, type ManagedHomeAccess } from './resolve.ts'
type WatchFiles = (root: string, changed: (path: string | null) => void, failed: () => void) => () => void
interface TrackerOptions {
  protectedPaths: readonly string[]
  managedHome?: ManagedHomeAccess
  allowedRoot?(root: FileRoot): Promise<boolean>
  platform?: string
  settleMs?: number
  scanMs?: number
  entryLimit?: number
  pathLimit?: number
  hashBytes?: number
  watch?: WatchFiles
}
const parentPath = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')))
async function folderIdentity(path: string): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true }).catch(() => undefined)
  return info?.isDirectory() ? fileIdentity(info) : undefined
}
const watchFiles: WatchFiles = (root, changed, failed) => {
  const watcher = watch(root, { recursive: true, persistent: false, encoding: 'utf8' }, (_event, filename) => changed(filename))
  watcher.on('error', failed)
  return () => watcher.close()
}
/** One Host owns all watchers. No shell or Git command is involved in discovery. */
export function createFileTrackingService(options: TrackerOptions) {
  const active = new Set<FileTrackingHandle>(),
    baseGuard = new ProtectedPaths(options.protectedPaths)
  const managedHome = options.managedHome
  const entryLimit = Math.min(options.entryLimit ?? 50_000, 50_000),
    pathLimit = Math.min(options.pathLimit ?? 1000, 1000)
  const scanMs = Math.min(options.scanMs ?? 2000, 2000),
    settleMs = Math.min(options.settleMs ?? 2000, 2000)
  const platform = options.platform ?? process.platform
  const binary = findGit()
  const git = binary ? new GitReader({ binary, timeoutMs: 1000 }) : undefined
  const unavailable = (): FileTrackingHandle => ({ finish: async () => ({ files: [], unavailable: true }), dispose: () => {} })
  let closed = false,
    starting = 0
  const setups = new Set<Promise<FileTrackingHandle>>()
  const service = {
    start(input: FileTrackingInput): Promise<FileTrackingHandle> {
      if (closed || active.size + starting >= 32) return Promise.resolve(unavailable())
      starting++
      const setup = service.begin(input).finally(() => {
        starting--
        setups.delete(setup)
      })
      setups.add(setup)
      return setup
    },
    async begin(input: FileTrackingInput): Promise<FileTrackingHandle> {
      if (
        closed
        || !input.runId
        || !input.sessionId
        || !input.folders.length
        || input.folders.length > 8
        || input.runId.length > 128
        || input.sessionId.length > 256
      )
        return unavailable()
      const roots: FileRoot[] = []
      const identities = new Map<string, string>()
      let guard = baseGuard
      let managedRoot: string | undefined
      for (const folder of input.folders) {
        if (!isAbsolute(folder.path) || !isFileMention({ root: folder.id, path: 'file' })) return unavailable()
        const path = await realpath(folder.path).catch(() => undefined)
        if (!path || (options.allowedRoot && !(await options.allowedRoot({ id: folder.id, path })))) return unavailable()
        if (input.folders.length === 1 && managedHome && (await managedHome.permits(input.sessionId, path))) {
          managedRoot = path
          guard = new ProtectedPaths(options.protectedPaths, {
            root: path,
            get protectedPaths() {
              return options.protectedPaths.filter(candidate => candidate !== managedHome.protectedAncestor)
            },
          })
        }
        if (await guard.contains(path)) return unavailable()
        if (roots.some(root => root.id === folder.id || isInsidePath(root.path, path) || isInsidePath(path, root.path)))
          return unavailable()
        const identity = await folderIdentity(path)
        if (!identity) return unavailable()
        identities.set(folder.id, identity)
        roots.push({ id: folder.id, path })
      }
      const startedAt = BigInt(Date.now()) * 1_000_000n,
        // Date.now() rounds down, so birth in the opening millisecond could predate observation.
        earliestBirth = startedAt + 1_000_000n,
        rootsById = new Map(roots.map(root => [root.id, root])),
        rescans = new Map<string, OutputScope>(),
        pending = new Set<string>(),
        observed = new Set<string>(),
        changes = new Map<string, FileChange>(),
        versions = new Map<string, string>()
      const stops: Array<() => void> = []
      let reason: FileObservationReason | undefined,
        failedScan = false,
        pathBytes = 0
      let disposed = false,
        finishing = false,
        finished = false,
        ready = false,
        debounceTimer: ReturnType<typeof setTimeout> | undefined,
        settleTimer: ReturnType<typeof setTimeout> | undefined
      let refreshWork: Promise<void> = Promise.resolve(),
        completion: Promise<FileTrackingResult> | undefined,
        endWait: (() => void) | undefined
      let filesChanged = false,
        publishedReason: FileObservationReason | undefined,
        publishedUnavailable = false
      const projectionChanged = () => filesChanged || reason !== publishedReason || failedScan !== publishedUnavailable
      const setChange = (key: string, change?: FileChange) => {
        if (!change) {
          if (changes.delete(key)) filesChanged = true
        } else if (!isDeepStrictEqual(changes.get(key), change)) {
          changes.set(key, change)
          filesChanged = true
        }
      }
      const result = (): FileTrackingResult => ({
        files: [...changes.values()].toSorted((a, b) => a.root.localeCompare(b.root) || a.path.localeCompare(b.path)),
        ...(reason ? { truncated: true, reason } : {}),
        ...(failedScan ? { unavailable: true } : {}),
      })
      const emit = () => {
        if (!finished && !disposed && projectionChanged()) {
          try {
            filesChanged = false
            publishedReason = reason
            publishedUnavailable = failedScan
            input.onChange(structuredClone(result()))
          } catch {
            /* Projection failures do not affect execution. */
          }
        }
      }
      const incomplete = (cause: FileObservationReason) => {
        reason ??= cause
      }
      const unreadable = () => {
        incomplete('unreadable')
        failedScan = true
      }
      const scheduleScan = (root: FileRoot, path: string) => rescans.set(fileKey(root.id, path), { root, path })
      const covered = (id: string, path: string): boolean => {
        for (;;) {
          if (rescans.has(fileKey(id, path))) return true
          if (!path) return false
          path = parentPath(path)
        }
      }
      const remember = (key: string): boolean => {
        if (observed.has(key)) return true
        const bytes = Buffer.byteLength(key)
        if (observed.size >= pathLimit || pathBytes + bytes > 256 * 1024) {
          incomplete('path-limit')
          return false
        }
        observed.add(key)
        pathBytes += bytes
        return true
      }
      const foldersStillUsable = async () => {
        if (managedRoot && !(await managedHome?.permits(input.sessionId, managedRoot).catch(() => false))) {
          if (changes.size) filesChanged = true
          changes.clear()
          failedScan = true
          return false
        }
        // A watcher can keep following the original directory after its name has been given to another project.
        for (const root of roots) {
          if (!identities.has(root.id) || (await folderIdentity(root.path)) === identities.get(root.id)) continue
          identities.delete(root.id)
          unreadable()
          for (const [key, file] of changes) if (file.root === root.id) setChange(key)
        }
        return identities.size > 0
      }
      const baselineIdentities = new Set<string>()
      const scan = (scopes: OutputScope[], stopped: () => boolean, identitiesToCollect?: Set<string>) =>
        scanOutputs(
          scopes,
          guard,
          options.protectedPaths,
          { entries: entryLimit, deadline: Date.now() + scanMs, stopped },
          identitiesToCollect,
        )
      const inspect = async (key: string) => {
        const { root: id, path } = splitKey(key)
        if (!identities.has(id)) return
        const root = rootsById.get(id)!
        const previous = outputEntry(baseline.get(fileKey(id, ''))!.tree, path)
        if (typeof previous.entry === 'object') scheduleScan(root, path)
        const file = join(root.path, path)
        const info = await lstat(file, { bigint: true }).catch((error: unknown) => {
          if (missingPath(error)) return undefined
          unreadable()
          return null
        })
        if (info === null) return
        if (!info || info.isDirectory()) {
          // A removed directory can also contain files first seen live, outside the pre-run snapshot.
          if (info || [...changes.keys()].some(child => child.startsWith(`${key}/`))) scheduleScan(root, path)
          if (typeof previous.entry === 'string' && remember(key)) setChange(key, { root: id, path, change: 'deleted' })
          else setChange(key)
          if (!info && previous.gap) incomplete(previous.gap)
          return
        }
        if (!info.isFile() || info.isSymbolicLink() || previous.entry === signature(info)) {
          setChange(key)
          return
        }
        // Beyond an unfinished listing, old timestamps alone do not establish a change during this run.
        if (previous.gap && info.mtimeNs < startedAt && info.ctimeNs < startedAt) {
          setChange(key)
          return
        }
        if (!remember(key)) return
        const resolved = await resolveRecorded(id, path, { roots: [root], protectedPaths: guard, home: '' })
        if (resolved.status === 'unreadable') unreadable()
        if (resolved.status !== 'ok' || resolved.file.secret || resolved.file.relativePath !== path) {
          setChange(key)
          return
        }
        const { kind } = fileFormat(resolved.file),
          newPath = previous.entry === undefined && !previous.gap && !baselineIdentities.has(fileIdentity(info)),
          version = signature(info),
          creationVerified =
            newPath
            && bornDuringRun(info, earliestBirth, BigInt(Date.now() + 1) * 1_000_000n, platform)
            && resolved.file.identity === version,
          created = creationVerified && platform === 'darwin',
          fresh = newPath && !created
        // A same-size edit may change the version without changing the visible row.
        if (creationVerified) versions.set(key, version)
        else versions.delete(key)
        setChange(key, {
          root: id,
          path: resolved.file.relativePath,
          change: created ? 'created' : 'modified',
          size: resolved.file.size,
          kind,
          ...(fresh ? { fresh: true as const } : {}),
          ...(creationVerified ? { creationVerified: true as const } : {}),
        })
      }
      const refresh = () => {
        const work = refreshWork
          .catch(() => {})
          .then(async () => {
            const keys = [...pending]
            pending.clear()
            if (!(await foldersStillUsable())) {
              emit()
              return
            }
            const deadline = Date.now() + scanMs
            for (const [index, key] of keys.entries()) {
              if (Date.now() > deadline) {
                if (ready) {
                  for (let i = index; i < keys.length; i++) pending.add(keys[i]!)
                } else incomplete('scan-time')
                break
              }
              await inspect(key)
            }
            await foldersStillUsable()
            emit()
          })
        refreshWork = work
        return work
      }
      const scheduleRefresh = () => {
        if (!ready || (!pending.size && !projectionChanged()) || debounceTimer) return
        debounceTimer = setTimeout(() => {
          void refresh()
            .catch(() => {
              unreadable()
              emit()
            })
            .finally(() => {
              debounceTimer = undefined
              scheduleRefresh()
            })
        }, 180)
      }
      const changed = (root: FileRoot, filename: string | null) => {
        if (!identities.has(root.id) || disposed || finished || (finishing && !ready)) return
        if (!filename) {
          scheduleScan(root, '')
          incomplete('watch-gap')
          scheduleRefresh()
          return
        }
        const absolute = isAbsolute(filename) ? filename : join(root.path, filename),
          path = relative(root.path, absolute).split(sep).join('/')
        if (!path) {
          scheduleScan(root, '')
          return
        }
        if (!isFileMention({ root: root.id, path }) || ignoredOutput(path)) return
        const key = fileKey(root.id, path)
        if (!remember(key)) {
          scheduleRefresh()
          return
        }
        pending.add(key)
        scheduleRefresh()
      }
      if (!(await foldersStillUsable())) return unavailable()
      const initialRoots = roots.filter(root => identities.has(root.id))
      for (const root of initialRoots) {
        if (platform !== 'darwin' && platform !== 'win32') {
          scheduleScan(root, '')
          continue
        }
        const lost = () => {
          scheduleScan(root, '')
          incomplete('watch-gap')
          scheduleRefresh()
        }
        try {
          stops.push((options.watch ?? watchFiles)(root.path, path => changed(root, path), lost))
        } catch {
          lost()
        }
      }
      const baseline = await scan(
        initialRoots.map(root => ({ root, path: '' })),
        () => closed,
        baselineIdentities,
      ).catch((error: unknown) => {
        for (const stop of stops.splice(0)) stop()
        throw error
      })
      for (const [key, first] of baseline) {
        if (rescans.has(key) && first.reason) incomplete(first.reason)
      }
      ready = true
      const handle: FileTrackingHandle = {
        finish() {
          return (completion ??= (async () => {
            finishing = true
            if (!disposed && settleMs > 0)
              await new Promise<void>(resolve => {
                endWait = resolve
                settleTimer = setTimeout(resolve, settleMs)
              })
            ready = false
            clearTimeout(debounceTimer)
            clearTimeout(settleTimer)
            for (const stop of stops.splice(0)) stop()
            await refreshWork.catch(unreadable)
            // A final directory notification may still be waiting for the debounce. It determines what must be scanned.
            if (pending.size) await refresh().catch(unreadable)
            if (!(await foldersStillUsable())) return structuredClone(result())
            if (rescans.size) {
              const scopes = [...rescans.values()].filter(
                ({ root, path }) => identities.has(root.id) && (!path || !covered(root.id, parentPath(path))),
              )
              const wasDisposed = disposed
              const last = await scan(scopes, () => disposed && !wasDisposed)
              const deadline = Date.now() + scanMs
              const compared = new Set<string>()
              for (const { root, path } of scopes) {
                const before = outputEntry(baseline.get(fileKey(root.id, ''))!.tree, path)
                const after = last.get(fileKey(root.id, path))!
                if (before.gap) incomplete(before.gap)
                if (after.reason) incomplete(after.reason)
                for (const changedPath of changedOutputPaths(path, before.entry, after.tree, incomplete)) {
                  if (Date.now() > deadline) {
                    incomplete('scan-time')
                    break
                  }
                  const key = fileKey(root.id, changedPath)
                  await inspect(key)
                  if (changes.has(key)) compared.add(key)
                }
              }
              // A live change may have disappeared again, leaving no entry in either scan.
              for (const key of changes.keys()) {
                if (Date.now() > deadline) {
                  incomplete('scan-time')
                  break
                }
                const { root, path } = splitKey(key)
                if (!compared.has(key) && covered(root, path)) await inspect(key)
              }
            }
            if (!(await foldersStillUsable())) return structuredClone(result())
            // The live list needs no Git process. Only label paths after Git has checked the index and repository rules.
            if (git && changes.size && !disposed) {
              const deadline = Date.now() + scanMs
              const stop = () => disposed || Date.now() >= deadline
              for (const root of roots) {
                if (stop()) break
                const candidates = [...changes.values()].filter(file => file.root === root.id && file.change !== 'deleted')
                if (!candidates.length) continue
                const layout = await readGitLayout(root.path, { requireRealPath: true })
                if (!layout) continue
                const ignored = await git
                  .ignoredPaths(
                    layout,
                    candidates.map(file => file.path),
                    stop,
                  )
                  .catch(() => undefined)
                for (const file of candidates) if (ignored?.has(file.path)) file.gitIgnored = true
              }
            }
            if (!disposed) {
              const deadline = performance.now() + scanMs
              const budget = {
                remainingBytes: Math.min(options.hashBytes ?? OUTPUT_HASH_BYTES, OUTPUT_HASH_BYTES),
                stopped: () => disposed || closed || performance.now() >= deadline,
              }
              for (const [key, entry] of changes) {
                if (budget.stopped()) break
                if (!entry.creationVerified || entry.size === undefined || !isOutputArtifact(entry)) continue
                const version = versions.get(key)
                if (!version) continue
                const target = join(rootsById.get(entry.root)!.path, entry.path)
                const digest = await hashObservedOutput(target, version, entry.size, guard, budget)
                if (digest) entry.sha256 = digest
              }
            }
            await foldersStillUsable()
            return structuredClone(result())
          })().finally(() => {
            finished = true
            active.delete(handle)
            for (const stop of stops.splice(0)) stop()
            clearTimeout(debounceTimer)
            clearTimeout(settleTimer)
          }))
        },
        dispose() {
          if (finished || disposed) return
          disposed = true
          ready = false
          incomplete('interrupted')
          for (const stop of stops.splice(0)) stop()
          clearTimeout(debounceTimer)
          clearTimeout(settleTimer)
          endWait?.()
          if (!finishing) void handle.finish().catch(() => {})
        },
      }
      active.add(handle)
      if (closed) handle.dispose()
      if (pending.size || projectionChanged()) {
        await refresh().catch(() => {
          unreadable()
          emit()
        })
        scheduleRefresh()
      }
      return handle
    },
    async close(): Promise<void> {
      closed = true
      await Promise.allSettled([...setups])
      const handles = [...active]
      for (const handle of handles) handle.dispose()
      await Promise.allSettled(handles.map(handle => handle.finish()))
    },
  }
  return { start: service.start, close: service.close }
}
