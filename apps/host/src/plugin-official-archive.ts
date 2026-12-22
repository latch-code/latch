import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { AppError } from '@latch-code/sdk'
import { externalLimit, safeSourcePath, type ExternalPluginFiles, type ExternalReaderOptions } from './plugin-external-files.ts'
import { PLUGIN_PACKAGE_BYTES } from './plugin-package-bundle.ts'
import { tarEntries, tarPath } from './plugin-tar.ts'

const inflate = promisify(gunzip)
const invalid = () => new AppError(502, 'plugin-external-github-invalid', '官方插件归档与所选 Git 提交或文件内容不一致。')

/** Git uses a per-entry PAX path record when the full name does not fit in a USTAR header. */
function extendedPath(bytes: Buffer): string {
  if (bytes.length > 2048) throw invalid()
  const prefix = Buffer.from(`${bytes.length} path=`)
  if (!bytes.subarray(0, prefix.length).equals(prefix) || bytes.at(-1) !== 10) throw invalid()
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(prefix.length, -1))
  } catch {
    throw invalid()
  }
}

const globalHeader = /^52 comment=([a-f0-9]{40})\n$/u

/** `commit` pins the archive to the commit that was asked for; without it the archive names its own. */
function archiveIndex(tar: Buffer, commit?: string) {
  let root = ''
  const files = new Map<string, Buffer>()
  const dirs = new Set<string>()
  const paths = new Set<string>()
  let pinned: string | undefined
  let nextPath: string | undefined
  for (const { name, type, bytes } of tarEntries(tar, 20_000, invalid)) {
    if (!pinned) {
      const named = type === 'g' && name === 'pax_global_header' && bytes.length === 52 ? globalHeader.exec(bytes.toString('latin1')) : null
      if (!named || (commit !== undefined && named[1] !== commit)) throw invalid()
      pinned = named[1]!
      root = `plugin-market-${pinned}`
      continue
    }
    if (type === 'x') {
      if (nextPath !== undefined) throw invalid()
      nextPath = extendedPath(bytes)
      continue
    }
    const directory = type === '5'
    if (directory ? bytes.length !== 0 : type !== '0' && type !== '\0') throw invalid()
    const path = tarPath(nextPath ?? name, directory, invalid)
    nextPath = undefined
    if (path !== root && !path.startsWith(root + '/')) throw invalid()
    const key = path.normalize('NFC').toLowerCase()
    if (paths.has(key)) throw invalid()
    paths.add(key)
    if (directory) dirs.add(path)
    else files.set(path, bytes)
  }
  if (!pinned || nextPath !== undefined || !dirs.has(root)) throw invalid()
  for (const path of [...dirs, ...files.keys()]) {
    if (path !== root && !dirs.has(path.slice(0, path.lastIndexOf('/')))) throw invalid()
  }
  return { commit: pinned, root, files }
}

async function archiveFiles(commit: string | undefined, archive: Buffer, options: Pick<ExternalReaderOptions, 'check'>) {
  options.check?.()
  const tar = await inflate(archive, { maxOutputLength: 5 * PLUGIN_PACKAGE_BYTES }).catch(() => {
    throw invalid()
  })
  options.check?.()
  const index = archiveIndex(tar, commit)
  const files: Pick<ExternalPluginFiles, 'read'> = {
    async read(path, limit) {
      options.check?.()
      if (!safeSourcePath(path)) throw invalid()
      const bytes = index.files.get(`${index.root}/${path}`)
      if (!bytes) return undefined
      if (bytes.length > limit) throw externalLimit()
      return bytes
    },
  }
  return { commit: index.commit, files }
}

/**
 * No extraction to disk, and no second read: the archive GitHub serves for the pinned commit holds every file, so they
 * are read straight from it.
 */
export async function officialArchiveFiles(
  commit: string,
  archive: Buffer,
  options: Pick<ExternalReaderOptions, 'check'>,
): Promise<Pick<ExternalPluginFiles, 'read'>> {
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw invalid()
  return (await archiveFiles(commit, archive, options)).files
}

/** An archive this Host verified and kept: the commit is the one the archive itself names. */
export async function keptArchiveFiles(archive: Buffer): Promise<{ commit: string; files: Pick<ExternalPluginFiles, 'read'> }> {
  return archiveFiles(undefined, archive, {})
}
