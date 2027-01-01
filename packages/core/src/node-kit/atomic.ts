import { randomUUID } from 'node:crypto'
import { open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** The file operations a store's writes go through; tests pass their own to inject failures and crashes. */
export interface AtomicWriteFs {
  open(path: string, flags: string | number, mode?: number): Promise<FileHandle>
  rename(from: string, to: string): Promise<void>
  /** `unlink` itself when left out. */
  unlink?(path: string): Promise<void>
}

export interface AtomicWriteOptions {
  /**
   * Start of the temporary file's name, `.<file name>-` by default; a random UUID and `.tmp` follow. Callers whose
   * temporary names other code recognises pass the prefix it expects.
   */
  prefix?: string
  fs?: AtomicWriteFs
  /** `false` leaves the directory fsync to the caller, which renames several files into it and syncs it once. */
  syncParent?: boolean
  /**
   * `false` forces nothing to disk: after a power cut the file may be the old one, or empty. For a file that is written
   * again before anything reads it, or whose loss costs nothing. Readers still see only the old or the new content.
   */
  durable?: false
}

export interface AtomicFile {
  path: string
  data: string | Uint8Array
}

export const nodeFs: Required<AtomicWriteFs> = { open, rename, unlink }

/** Makes renames in `directory` durable. Windows cannot fsync a directory; there the file fsync before the rename remains. */
export async function syncDirectory(directory: string, fs: Pick<AtomicWriteFs, 'open'> = nodeFs): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await fs.open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Writes the content to a new 0600 file next to its path, created exclusively, and returns its name; none is left on failure. */
async function prepare({ path, data }: AtomicFile, options: AtomicWriteOptions, fs: Required<AtomicWriteFs>): Promise<string> {
  const temporary = join(dirname(path), `${options.prefix ?? `.${basename(path)}-`}${randomUUID()}.tmp`)
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data)
      if (options.durable !== false) await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
  return temporary
}

/**
 * Replaces each file so a reader sees either its old or its new content, never part of it: writes the contents next to
 * them and forces them to disk side by side, then renames them over the paths in the order given and fsyncs each directory
 * once. A rename replaces a symlink at the path instead of following it. Before the first rename a failure changes
 * nothing; one between two renames leaves the files before it new and the rest old. No temporary file is left behind.
 */
export async function writeFilesAtomic(files: readonly AtomicFile[], options: AtomicWriteOptions = {}): Promise<void> {
  const fs = { ...nodeFs, ...options.fs }
  const prepared = await Promise.allSettled(files.map(file => prepare(file, options, fs)))
  let renamed = 0
  try {
    for (const result of prepared) if (result.status === 'rejected') throw result.reason
    for (const { path } of files) {
      await fs.rename((prepared[renamed] as PromiseFulfilledResult<string>).value, path)
      renamed++
    }
  } catch (error) {
    await Promise.all(prepared.slice(renamed).map(result => result.status === 'fulfilled' && fs.unlink(result.value).catch(() => {})))
    throw error
  }
  if (options.durable === false || options.syncParent === false) return
  for (const directory of new Set(files.map(({ path }) => dirname(path)))) await syncDirectory(directory, fs)
}

/** `writeFilesAtomic` for one file. */
export function writeFileAtomic(path: string, data: string | Uint8Array, options?: AtomicWriteOptions): Promise<void> {
  return writeFilesAtomic([{ path, data }], options)
}
