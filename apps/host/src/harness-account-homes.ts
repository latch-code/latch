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

const ROOT = 'harness-accounts'
const HELPERS = 'helpers'

const unavailable = () => new AppError(503, 'agent-account-home-unavailable', 'Latch 无法在这台电脑上创建账号目录，请改用已有目录')

/** `dev:ino` of a directory owned by this user that is not a link. */
async function identity(path: string): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true }).catch(() => undefined)
  if (!info?.isDirectory() || (process.getuid !== undefined && info.uid !== BigInt(process.getuid()))) return undefined
  return `${info.dev}:${info.ino}`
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

async function ownDirectory(path: string): Promise<string> {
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
export async function createAccountHome(directory: string): Promise<AccountHomeIds> {
  const helpers = dirname(directory)
  const root = dirname(helpers)
  const ids = { root: await ownDirectory(root), helpers: await ownDirectory(helpers), home: await ownDirectory(directory) }
  const entries = await readdir(directory).catch(() => undefined)
  if (!entries || entries.length > 0 || (await canonicalPathSpelling(directory).catch(() => undefined)) !== directory)
    throw new AppError(409, 'agent-account-bound', '这个账号目录已被使用，请重新添加')
  return ids
}

/** Removes a folder `createAccountHome` just made, only while it is still empty. */
export async function discardAccountHome(directory: string): Promise<void> {
  await rmdir(directory).catch(() => undefined)
}

function requestOf(directory: string, ids: AccountHomeIds): HomeHelperRequest {
  return { root: dirname(dirname(directory)), rootId: ids.root, helpersId: ids.helpers, name: basename(directory), homeId: ids.home }
}

/** Whether the recorded folder is still the one at its path, under the root this Host makes account folders in. */
export async function accountHomeIntact(base: string, directory: string, ids: AccountHomeIds): Promise<boolean> {
  const expected = await accountHomePath(base, basename(directory)).catch(() => undefined)
  if (expected !== directory) return false
  const { root } = requestOf(directory, ids)
  return (
    (await identity(root)) === ids.root && (await identity(join(root, HELPERS))) === ids.helpers && (await identity(directory)) === ids.home
  )
}

export type AccountHomeRemoval = 'removed' | 'kept'

/**
 * Removes a Latch-made account folder for good. `latch-home` matches each directory to its recorded identity again and
 * works below the folder by descriptor only; a folder that changed since the count is left.
 */
export async function removeAccountHome(helper: HomeHelper, directory: string, ids: AccountHomeIds): Promise<AccountHomeRemoval> {
  const request = requestOf(directory, ids)
  try {
    const counts = await helper.count(request)
    await helper.remove(request, counts)
    return 'removed'
  } catch {
    return 'kept'
  }
}
