/** The private directories of processes, below the runtime's temporary root. */
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Hex } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import type { RuntimeContext } from './context.ts'
import { codeOf } from './errors.ts'

export function tmpRoot(ctx: RuntimeContext): string {
  return ctx.options.tmpRoot ?? join(ctx.options.dataDir, 'tmp')
}

export function tmpDirFor(ctx: RuntimeContext, key: string): string {
  return join(tmpRoot(ctx), sha256Hex(key).slice(0, 16))
}

/**
 * The session's own TMPDIR: created 0700, tightened back to 0700 if a child tool widened its permissions, and
 * refused when it is a link or someone else's.
 */
export async function prepareTmpDir(ctx: RuntimeContext, key: string): Promise<string> {
  await prepareTmpRoot(ctx)
  const directory = tmpDirFor(ctx, key)
  await makePrivateDirectory(ctx, directory, '会话临时目录', false, true)
  return directory
}

async function prepareTmpRoot(ctx: RuntimeContext): Promise<string> {
  const root = tmpRoot(ctx)
  await makePrivateDirectory(ctx, root, '会话临时根目录', true)
  return root
}

export async function makeTemporaryDirectory(ctx: RuntimeContext, prefix: string): Promise<string> {
  const root = await prepareTmpRoot(ctx)
  return realpath(await mkdtemp(join(root, prefix)))
}

export async function makePrivateDirectory(
  ctx: RuntimeContext,
  directory: string,
  label: string,
  recursive = false,
  tighten = false,
): Promise<void> {
  await mkdir(directory, { mode: 0o700, recursive }).catch(error => {
    if (codeOf(error) !== 'EEXIST') throw error
  })
  if (tighten) await tightenPrivateDirectory(directory)
  await assertPrivateDirectory(ctx, directory, label)
}

/** Restores 0700 on an existing owned directory through its own fd so links are never followed. */
async function tightenPrivateDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => undefined,
  )
  if (!handle) return
  try {
    const info = await handle.stat()
    const uid = process.getuid?.()
    if (info.isDirectory() && (uid === undefined || info.uid === uid) && (info.mode & 0o077) !== 0) {
      await handle.chmod(0o700).catch(() => {})
    }
  } finally {
    await handle.close()
  }
}

export async function assertPrivateDirectory(ctx: RuntimeContext, directory: string, label: string): Promise<void> {
  const info = await lstat(directory)
  const uid = process.getuid?.()
  const insecure =
    !info.isDirectory() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)))
  if (insecure) throw new AppError(503, 'agent-start-failed', `${ctx.agent.name} 启动失败：${label}的属主或权限不安全`)
}

export async function removeTemporaryDirectory(ctx: RuntimeContext, directory: string): Promise<void> {
  // rm does not follow a link at its last component. A redirected parent would still lead it outside this root.
  await assertPrivateDirectory(ctx, tmpRoot(ctx), '会话临时根目录')
  const remove = () => rm(directory, { recursive: true, force: true })
  await remove().catch(async error => {
    if (!['EACCES', 'EPERM'].includes(codeOf(error) ?? '')) throw error
    // A tool may leave folders nobody may write into, such as Go's module cache.
    await openFolders(directory)
    await remove()
  })
}

/** Gives the owner all rights to the folders below and including `directory`; a link is never followed. */
async function openFolders(directory: string): Promise<void> {
  const info = await lstat(directory)
  if (!info.isDirectory()) return
  await chmod(directory, info.mode | 0o700)
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await openFolders(join(directory, entry.name))
}
