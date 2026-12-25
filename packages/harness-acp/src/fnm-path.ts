/**
 * fnm's interactive shell setup (`eval "$(fnm env)"`) creates a per-shell symlink directory
 * `<state>/fnm_multishells/<pid>_<timestamp>` and prepends its `bin` directory to PATH. Resolving that directory
 * symlink (while keeping the executable's own filename inside `bin`) gives a stable path across Host restarts and fnm
 * cleanup without breaking package-manager shims or `#!/usr/bin/env node` lookups.
 */
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

const CACHE_LIMIT = 64
const MULTISHELL_CACHE_TTL_MS = 5_000

interface MultishellEntry {
  epoch: number
  at: number
  resolved: string | undefined
  lastTarget?: string
}

let cacheEpoch = 1
const multishellCache = new Map<string, MultishellEntry>()

/** Invalidates live TTL lookups while retaining last-known targets for already-deleted multishell links. */
export function clearMultishellPathCache(): void {
  cacheEpoch++
}

/** Drops all cached multishell resolutions and last-known targets (used when replacing search roots in tests). */
export function resetMultishellPathState(): void {
  cacheEpoch++
  multishellCache.clear()
}

/**
 * For a directory inside fnm's per-shell `fnm_multishells/<id>` tree (`…/fnm_multishells/<id>/bin` on Unix, or
 * `…/fnm_multishells/<id>` on Windows), returns the `<id>` entry itself; undefined for any other directory.
 */
export function fnmMultishellLink(directory: string): string | undefined {
  if (!directory.includes('fnm_multishells') || !isAbsolute(directory)) return undefined
  const clean = resolve(directory)
  const directParent = dirname(clean)
  if (basename(directParent) === 'fnm_multishells' && clean !== directParent) return clean
  if (basename(clean) === 'bin') {
    const grandParent = dirname(directParent)
    if (basename(grandParent) === 'fnm_multishells' && directParent !== grandParent) return directParent
  }
  return undefined
}

function storeCacheEntry(key: string, entry: MultishellEntry): string | undefined {
  if (multishellCache.size >= CACHE_LIMIT && !multishellCache.has(key)) {
    const oldest = multishellCache.keys().next().value
    if (oldest !== undefined) multishellCache.delete(oldest)
  }
  multishellCache.delete(key)
  multishellCache.set(key, entry)
  return entry.resolved
}

/**
 * Normalizes an absolute PATH entry: resolves fnm's ephemeral `fnm_multishells/<id>` symlink to the stable Node
 * installation `bin` directory it points to, and drops dead `fnm_multishells` entries once their shell has exited
 * (falling back to a target already observed during this Host run if fnm cleaned the link up later). Ordinary
 * directories return unchanged without touching the file system; `fnm_multishells` lookups are cached briefly to avoid
 * repeated synchronous syscalls across command resolution bursts.
 */
export function normalizePathDirectory(directory: string): string | undefined {
  if (!directory || !isAbsolute(directory)) return undefined
  if (!directory.includes('fnm_multishells')) return directory
  const link = fnmMultishellLink(directory)
  if (!link) return directory
  const key = resolve(directory)
  const now = Date.now()
  const previous = multishellCache.get(key)
  if (previous && previous.epoch === cacheEpoch && now - previous.at < MULTISHELL_CACHE_TTL_MS) {
    return previous.resolved
  }
  try {
    const info = lstatSync(link, { throwIfNoEntry: false })
    if (info) {
      if (!info.isSymbolicLink()) {
        return storeCacheEntry(key, {
          epoch: cacheEpoch,
          at: now,
          resolved: directory,
          ...(previous?.lastTarget ? { lastTarget: previous.lastTarget } : {}),
        })
      }
      const real = realpathSync(key)
      if (!statSync(real, { throwIfNoEntry: false })?.isDirectory()) {
        return storeCacheEntry(key, { epoch: cacheEpoch, at: now, resolved: undefined })
      }
      return storeCacheEntry(key, { epoch: cacheEpoch, at: now, resolved: real, lastTarget: real })
    }
  } catch {
    // Broken intermediate symlink or permission error: fall through to lastTarget check below.
  }
  const fallback = previous?.lastTarget
  if (fallback && statSync(fallback, { throwIfNoEntry: false })?.isDirectory()) {
    return storeCacheEntry(key, { epoch: cacheEpoch, at: now, resolved: fallback, lastTarget: fallback })
  }
  return storeCacheEntry(key, { epoch: cacheEpoch, at: now, resolved: undefined })
}

/** Splits PATH strings into deduplicated absolute directories with ephemeral fnm multishells resolved. */
export function normalizePathEntries(paths: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of paths) {
    if (!entry) continue
    const hasFnm = entry.includes('fnm_multishells')
    for (const part of entry.split(delimiter)) {
      const normalized = hasFnm ? normalizePathDirectory(part) : part && isAbsolute(part) ? part : undefined
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

/**
 * Rewrites any live `fnm_multishells` entries in a PATH value right after a login shell prints it, leaving every other
 * segment verbatim so non-fnm shells see no change.
 */
export function normalizeShellPathValue(value: string): string {
  if (!value.includes('fnm_multishells')) return value
  const seen = new Set<string>()
  const parts: string[] = []
  for (const part of value.split(delimiter)) {
    if (!part) continue
    const next = isAbsolute(part) ? normalizePathDirectory(part) : part
    if (!next || seen.has(next)) continue
    seen.add(next)
    parts.push(next)
  }
  return parts.join(delimiter)
}

function executableFile(path: string): boolean {
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * If `commandPath` reaches an executable through a live `fnm_multishells/<id>` symlink on disk, returns the executable
 * path in the real target `bin` directory (keeping its own filename) after verifying both resolve to the exact same
 * underlying file. Never uses cached targets: missing, broken or mismatched symlinks return undefined (fail-closed).
 */
export function canonicalMultishellCommand(commandPath: string): string | undefined {
  if (typeof commandPath !== 'string' || !commandPath || commandPath.length > 4096 || commandPath.includes('\0')) return undefined
  if (!commandPath.includes('fnm_multishells') || !isAbsolute(commandPath)) return undefined
  const dir = dirname(commandPath)
  const link = fnmMultishellLink(dir)
  if (!link) return undefined
  try {
    if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined
    const realDir = realpathSync(dir)
    if (!statSync(realDir, { throwIfNoEntry: false })?.isDirectory()) return undefined
    const candidate = join(realDir, basename(commandPath))
    if (!executableFile(candidate)) return undefined
    if (realpathSync(commandPath) !== realpathSync(candidate)) return undefined
    return candidate
  } catch {
    return undefined
  }
}
