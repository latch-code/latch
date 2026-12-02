// Account directories Latch makes itself, for 「添加并登录」: `<base>/harness-accounts/helpers/<name>`.
//
// The layout is the one `latch-home` removes by identity (a start directory, `helpers`, one folder), so removing such a
// directory with its account uses the same descriptor-only walk as an Agent's home. Nothing here opens a file inside an
// account directory.
import { createHmac } from 'node:crypto'
import { lstat, mkdir, readdir, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { AppError } from '@latch-code/sdk'
import type { AccountHomeIds } from '@latch-code/protocol'
import type { HomeHelper, HomeHelperRequest } from './agent-folders.ts'
import { canonicalPathSpelling } from './paths.ts'
import { samePersistedHome, volumeIdentityOf, type DirectoryIdentity, type VolumeLookup } from './volume-identity.ts'

const ROOT = 'harness-accounts'
const HELPERS = 'helpers'

const unavailable = () => new AppError(503, 'agent-account-home-unavailable', 'Latch 无法在这台电脑上创建账号目录，请改用已有目录')

export interface AccountHomeVolumeOptions {
  /** Tests: platform override for persistent volume verification. */
  platform?: NodeJS.Platform
  /** Tests: persistent volume lookup override; defaults to macOS VolumeUUID resolution. */
  volumeOf?: VolumeLookup
}

/** Directory identity owned by this user that is not a link. */
async function identity(path: string): Promise<DirectoryIdentity | undefined> {
  const info = await lstat(path, { bigint: true }).catch(() => undefined)
  if (!info?.isDirectory() || info.isSymbolicLink() || (process.getuid !== undefined && info.uid !== BigInt(process.getuid())))
    return undefined
  return { dev: String(info.dev), ino: String(info.ino) }
}

function parsePair(pair: string, vol?: string): DirectoryIdentity | undefined {
  const match = /^(\d+):(\d+)$/u.exec(pair)
  if (!match) return undefined
  return { dev: match[1]!, ino: match[2]!, ...(vol ? { vol } : {}) }
}

function lookupVolume(path: string, dev: string, fresh: boolean, options: AccountHomeVolumeOptions): Promise<string | undefined> {
  if (options.volumeOf) return options.volumeOf(path, dev, { fresh })
  if ((options.platform ?? process.platform) !== 'darwin') return Promise.resolve(undefined)
  return volumeIdentityOf(path, dev, { fresh })
}

/**
 * The folder name for one add request: the same request names the same folder, and no client text is in it. In the one
 * shape `latch-home` accepts for a folder under `helpers` (`agt_<uuid>`).
 */
export function accountHomeName(key: string, presetId: string, requestKey: string): string {
  const hex = createHmac('sha256', key).update('account-home\0').update(presetId).update('\0').update(requestKey).digest('hex')
  return `agt_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Where that folder will be, in the spelling the account is bound by. Nothing is created. */
export async function accountHomePath(base: string, name: string): Promise<string> {
  const real = await canonicalPathSpelling(base).catch(() => undefined)
  if (!real) throw unavailable()
  return join(real, ROOT, HELPERS, name)
}

async function ownDirectory(path: string): Promise<DirectoryIdentity> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw unavailable()
  })
  const id = await identity(path)
  if (!id) throw unavailable()
  return id
}

/**
 * Makes the folder at `directory` (from `accountHomePath`) and returns the identities it is later removed by. An empty
 * folder left by an attempt that never saved is taken over; anything else in the way refuses.
 */
export async function createAccountHome(directory: string, options: AccountHomeVolumeOptions = {}): Promise<AccountHomeIds> {
  const helpers = dirname(directory)
  const root = dirname(helpers)
  const rootId = await ownDirectory(root)
  const helpersId = await ownDirectory(helpers)
  const homeId = await ownDirectory(directory)
  const entries = await readdir(directory).catch(() => undefined)
  if (!entries || entries.length > 0 || (await canonicalPathSpelling(directory).catch(() => undefined)) !== directory)
    throw new AppError(409, 'agent-account-bound', '这个账号目录已被使用，请重新添加')
  const [rootVol, helpersVol, homeVol] = await Promise.all([
    lookupVolume(root, rootId.dev, false, options),
    lookupVolume(helpers, helpersId.dev, false, options),
    lookupVolume(directory, homeId.dev, false, options),
  ])
  const vol = rootVol && rootVol === helpersVol && helpersVol === homeVol ? rootVol : undefined
  return {
    root: `${rootId.dev}:${rootId.ino}`,
    helpers: `${helpersId.dev}:${helpersId.ino}`,
    home: `${homeId.dev}:${homeId.ino}`,
    ...(vol ? { vol } : {}),
  }
}

/** Removes a folder `createAccountHome` just made, only while it is still empty. */
export async function discardAccountHome(directory: string): Promise<void> {
  await rmdir(directory).catch(() => undefined)
}

/**
 * Verifies the recorded account directory against `ids` (including persistent macOS VolumeUUID across `st_dev` shifts)
 * and returns a live `HomeHelperRequest` carrying the current `dev:ino` identities for `latch-home`.
 */
export async function resolveAccountHome(
  base: string,
  directory: string,
  ids: AccountHomeIds,
  options: AccountHomeVolumeOptions = {},
): Promise<HomeHelperRequest | undefined> {
  const expected = await accountHomePath(base, basename(directory)).catch(() => undefined)
  if (expected !== directory) return undefined
  const helpers = dirname(directory)
  const root = dirname(helpers)
  const savedRoot = parsePair(ids.root, ids.vol)
  const savedHelpers = parsePair(ids.helpers, ids.vol)
  const savedHome = parsePair(ids.home, ids.vol)
  if (!savedRoot || !savedHelpers || !savedHome) return undefined
  const [rawRoot, rawHelpers, rawHome] = await Promise.all([identity(root), identity(helpers), identity(directory)])
  if (!rawRoot || !rawHelpers || !rawHome) return undefined
  if (savedRoot.ino !== rawRoot.ino || savedHelpers.ino !== rawHelpers.ino || savedHome.ino !== rawHome.ino) return undefined
  const devShifted = savedRoot.dev !== rawRoot.dev || savedHelpers.dev !== rawHelpers.dev || savedHome.dev !== rawHome.dev
  const needsVolume = devShifted || ids.vol !== undefined
  const [rootVol, helpersVol, homeVol] = needsVolume
    ? await Promise.all([
        lookupVolume(root, rawRoot.dev, devShifted, options),
        lookupVolume(helpers, rawHelpers.dev, devShifted, options),
        lookupVolume(directory, rawHome.dev, devShifted, options),
      ])
    : [undefined, undefined, undefined]
  const currentRoot: DirectoryIdentity = rootVol ? { ...rawRoot, vol: rootVol } : rawRoot
  const currentHelpers: DirectoryIdentity = helpersVol ? { ...rawHelpers, vol: helpersVol } : rawHelpers
  const currentHome: DirectoryIdentity = homeVol ? { ...rawHome, vol: homeVol } : rawHome
  if (
    !samePersistedHome(
      { root: savedRoot, parent: savedHelpers, directory: savedHome },
      { root: currentRoot, parent: currentHelpers, directory: currentHome },
      { platform: options.platform ?? process.platform, allowLegacyShift: true },
    )
  )
    return undefined
  return {
    root,
    rootId: `${rawRoot.dev}:${rawRoot.ino}`,
    helpersId: `${rawHelpers.dev}:${rawHelpers.ino}`,
    name: basename(directory),
    homeId: `${rawHome.dev}:${rawHome.ino}`,
  }
}

/** Whether the recorded folder is still the one at its path, under the root this Host makes account folders in. */
export async function accountHomeIntact(
  base: string,
  directory: string,
  ids: AccountHomeIds,
  options: AccountHomeVolumeOptions = {},
): Promise<boolean> {
  return (await resolveAccountHome(base, directory, ids, options)) !== undefined
}

export type AccountHomeRemoval = 'removed' | 'kept'

/**
 * Removes a Latch-made account folder for good. `latch-home` matches each directory to its verified live identity again
 * and works below the folder by descriptor only; a folder that changed since the count is left.
 */
export async function removeAccountHome(
  helper: HomeHelper,
  base: string,
  directory: string,
  ids: AccountHomeIds,
  options: AccountHomeVolumeOptions = {},
): Promise<AccountHomeRemoval> {
  const request = await resolveAccountHome(base, directory, ids, options)
  if (!request) return 'kept'
  try {
    const counts = await helper.count(request)
    await helper.remove(request, counts)
    return 'removed'
  } catch {
    return 'kept'
  }
}
