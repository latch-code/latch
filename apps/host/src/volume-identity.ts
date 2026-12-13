// Persistent volume identity for directories recorded across reboots.
//
// On macOS (APFS), the kernel assigns `st_dev` minor numbers dynamically as volumes mount at boot, so the same volume's
// `st_dev` can change across reboots while its inodes (`st_ino`) and VolumeUUID remain fixed. Recording the volume's
// persistent UUID alongside `(dev, ino)` keeps strict anti-swap and anti-mount guarantees without rejecting an
// unchanged directory after a reboot.
import { execFile } from 'node:child_process'
import { lstat, stat, statfs } from 'node:fs/promises'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

/** Persistent volume identifier (macOS APFS/HFS+ VolumeUUID, uppercase hex with hyphens). */
export const VOLUME_ID = /^[0-9A-Fa-f-]{8,128}$/u

export interface DirectoryIdentity {
  dev: string
  ino: string
  vol?: string
}

export interface HomeIdentities {
  root: DirectoryIdentity
  parent: DirectoryIdentity
  directory: DirectoryIdentity
}

export interface VolumeLookupOptions {
  /** Bypass the process cache (used when a stored `dev` differs from live `dev`, or before destructive/migration actions). */
  fresh?: boolean
  /** Follow symlinks on `path` during the post-lookup `dev` recheck (true for a start root, false for `helpers` and homes). */
  followSymlink?: boolean
}

export type VolumeLookup = (path: string, dev: string, options?: VolumeLookupOptions) => Promise<string | undefined>

const LOOKUP_TIMEOUT_MS = 5_000
const VOLUME_CACHE_LIMIT = 64

/** Process cache keyed by live `dev` + constant volume geometry (`type:bsize:blocks`), never caching lookup failures. */
const volumeCache = new Map<string, string>()
const volumeInFlight = new Map<string, Promise<string | undefined>>()

async function cacheKeyOf(path: string, dev: string): Promise<string | undefined> {
  try {
    const info = await statfs(path)
    return `${dev}:${info.type}:${info.bsize}:${info.blocks}`
  } catch {
    return undefined
  }
}

async function currentDevOf(path: string, followSymlink: boolean): Promise<string | undefined> {
  try {
    const info = followSymlink ? await stat(path, { bigint: true }) : await lstat(path, { bigint: true })
    return info.isDirectory() ? String(info.dev) : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolves the persistent macOS VolumeUUID for `path` while confirming its live `st_dev` still equals `dev` both on
 * the mount point and on `path` after the lookup. Returns undefined on non-macOS platforms or volumes without a UUID.
 */
async function probeDarwinVolumeUuid(path: string, dev: string, followSymlink: boolean): Promise<string | undefined> {
  try {
    const { stdout: dfOut } = await runFile('/bin/df', ['-P', '--', path], {
      env: {},
      timeout: LOOKUP_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
    })
    const lines = dfOut
      .trim()
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    const last = lines.at(-1)
    if (!last || lines.length < 2) return undefined
    const mountMatch = /\s+\d+\s+\d+\s+\d+\s+(?:\d+%|-)\s+(\/.*)$/u.exec(last)
    const mountPoint = mountMatch?.[1]
    if (!mountPoint) return undefined
    // Confirm the mount point belongs to the exact live `dev` we inspected, preventing a race to an unrelated mount.
    const mountInfo = await stat(mountPoint, { bigint: true }).catch(() => undefined)
    if (!mountInfo?.isDirectory() || String(mountInfo.dev) !== dev) return undefined
    const { stdout: plist } = await runFile('/usr/sbin/diskutil', ['info', '-plist', mountPoint], {
      env: {},
      timeout: LOOKUP_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
    })
    const uuidMatch = /<key>VolumeUUID<\/key>\s*<string>([0-9A-Fa-f-]{8,128})<\/string>/u.exec(plist)
    const uuid = uuidMatch?.[1]?.toUpperCase()
    if (!uuid || !VOLUME_ID.test(uuid)) return undefined
    // Re-check `path` after the subprocess calls so a mid-lookup mount swap cannot attach the old volume's UUID.
    if ((await currentDevOf(path, followSymlink)) !== dev) return undefined
    return uuid
  } catch {
    return undefined
  }
}

export async function volumeIdentityOf(path: string, dev: string, options: VolumeLookupOptions = {}): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined
  const followSymlink = options.followSymlink === true
  const key = await cacheKeyOf(path, dev)
  if (!options.fresh && key !== undefined) {
    const cached = volumeCache.get(key)
    if (cached !== undefined) return cached
    const pending = volumeInFlight.get(key)
    if (pending) return pending
  }
  const probe = probeDarwinVolumeUuid(path, dev, followSymlink).then(uuid => {
    if (uuid !== undefined && key !== undefined) {
      if (volumeCache.size >= VOLUME_CACHE_LIMIT) volumeCache.clear()
      volumeCache.set(key, uuid)
    }
    return uuid
  })
  if (key !== undefined && !options.fresh) {
    volumeInFlight.set(key, probe)
    void probe.finally(() => {
      if (volumeInFlight.get(key) === probe) volumeInFlight.delete(key)
    })
  }
  return probe
}

/** Exact same live directory within one OS boot / process run. */
export function sameLiveDirectory(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  if (left.dev !== right.dev || left.ino !== right.ino) return false
  if (left.vol !== undefined && right.vol !== undefined && left.vol !== right.vol) return false
  return true
}

/**
 * Whether a persisted directory identity matches a live one. When `saved.vol` is present, it is authoritative across
 * macOS `st_dev` shifts (and rejects a different volume even if `st_dev` collided). Without `saved.vol`, exact `dev`
 * match is required here; legacy single-volume reboot upgrades are evaluated only on a full parent/child chain below.
 */
export function samePersistedDirectory(saved: DirectoryIdentity, current: DirectoryIdentity): boolean {
  if (saved.ino !== current.ino) return false
  if (saved.vol !== undefined) return current.vol !== undefined && saved.vol === current.vol
  return saved.dev === current.dev
}

/**
 * Whether a persisted `(root, parent)` pair matches a live pair: used during journal recovery before the target leaf
 * exists, and when checking a recorded `helpers` parent for a sibling Agent allocation after a reboot.
 */
export function samePersistedRootAndParent(
  saved: Pick<HomeIdentities, 'root' | 'parent'>,
  current: Pick<HomeIdentities, 'root' | 'parent'>,
  options: { platform?: NodeJS.Platform; allowLegacyShift?: boolean } = {},
): boolean {
  if (saved.root.ino !== current.root.ino || saved.parent.ino !== current.parent.ino) return false
  const savedSameDev = saved.root.dev === saved.parent.dev
  if (savedSameDev && current.root.dev !== current.parent.dev) return false
  if (saved.root.vol !== undefined || saved.parent.vol !== undefined) {
    return samePersistedDirectory(saved.root, current.root) && samePersistedDirectory(saved.parent, current.parent)
  }
  if (saved.root.dev === current.root.dev && saved.parent.dev === current.parent.dev) return true
  const platform = options.platform ?? process.platform
  return (
    platform === 'darwin'
    && options.allowLegacyShift === true
    && savedSameDev
    && current.root.dev === current.parent.dev
    && current.root.vol !== undefined
    && current.root.vol === current.parent.vol
  )
}

/**
 * Whether a persisted `(root, parent, directory)` triple matches the live directories.
 *
 * - Always requires all three inodes to match and preserves the single-volume containment relation (`root.dev ===
 *   parent.dev === directory.dev`), rejecting sub-mounts at `parent` or `directory`.
 * - When `vol` is recorded (all new macOS records), requires exact `VolumeUUID` match on every component, allowing
 *   `st_dev` to change across reboots while rejecting any different volume even with forged inodes.
 * - For pre-existing macOS records without `vol`, allows a single-volume `st_dev` shift only when all three inodes
 *   match on a single live macOS volume with a real `VolumeUUID` (so the caller can immediately pin `vol` on disk).
 */
export function samePersistedHome(
  saved: HomeIdentities,
  current: HomeIdentities,
  options: { platform?: NodeJS.Platform; allowLegacyShift?: boolean } = {},
): boolean {
  if (saved.root.ino !== current.root.ino || saved.parent.ino !== current.parent.ino || saved.directory.ino !== current.directory.ino)
    return false
  const savedRootParentSame = saved.root.dev === saved.parent.dev
  const savedParentDirSame = saved.parent.dev === saved.directory.dev
  if (savedRootParentSame && current.root.dev !== current.parent.dev) return false
  if (savedParentDirSame && current.parent.dev !== current.directory.dev) return false
  if (saved.root.vol !== undefined || saved.parent.vol !== undefined || saved.directory.vol !== undefined) {
    return (
      samePersistedDirectory(saved.root, current.root)
      && samePersistedDirectory(saved.parent, current.parent)
      && samePersistedDirectory(saved.directory, current.directory)
    )
  }
  if (saved.root.dev === current.root.dev && saved.parent.dev === current.parent.dev && saved.directory.dev === current.directory.dev)
    return true
  const platform = options.platform ?? process.platform
  return (
    platform === 'darwin'
    && options.allowLegacyShift === true
    && savedRootParentSame
    && savedParentDirSame
    && current.root.dev === current.parent.dev
    && current.parent.dev === current.directory.dev
    && current.root.vol !== undefined
    && current.root.vol === current.parent.vol
    && current.parent.vol === current.directory.vol
  )
}
