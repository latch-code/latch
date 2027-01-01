// A project's retained file contents, each stored once under the SHA-256 of its bytes, in private 0600 files.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { FileWork, type ReadFile } from '../files/file-thread.ts'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const HASH = /^[0-9a-f]{64}$/u
const FANOUT = /^[0-9a-f]{2}$/u
const CHUNK = 1024 * 1024
/** Time to list all objects. */
const LIST_MS = 30_000
const CP = '/bin/cp'
const execute = promisify(execFile)

/** Makes an APFS clone of `source` at `target`; rejects when the volume cannot clone. A test seam. */
export type CloneFile = (source: string, target: string) => Promise<void>
/** `/bin/cp -c` is clonefile(2), and fails instead of copying when the volume cannot clone. Node's copyFile never clones on macOS. */
const cloneWithCp: CloneFile = async (source, target) => {
  await execute(CP, ['-c', '--', source, target], { env: {}, timeout: 30_000, maxBuffer: 64 * 1024 })
}

export const isObjectHash = (value: string) => HASH.test(value)

interface HashReadLimit {
  size: number
  stopped?(): boolean
  consumed?(bytes: number): void
}

/** SHA-256 of a file's bytes. A bounded reader must separately verify the observed version before and after hashing. */
export function hashHandle(handle: FileHandle): Promise<string>
export function hashHandle(handle: FileHandle, limit: HashReadLimit): Promise<string | undefined>
export async function hashHandle(handle: FileHandle, limit?: HashReadLimit): Promise<string | undefined> {
  const hash = createHash('sha256'),
    size = limit?.size ?? Infinity,
    buffer = Buffer.alloc(Math.min(CHUNK, size))
  for (let position = 0; position < size;) {
    if (limit?.stopped?.()) return undefined
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
    if (!bytesRead) {
      if (limit) return undefined
      break
    }
    limit?.consumed?.(bytesRead)
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return limit?.stopped?.() ? undefined : hash.digest('hex')
}

export class ObjectStore {
  constructor(
    readonly directory: string,
    private readonly clone: CloneFile = process.platform === 'darwin' ? cloneWithCp : () => Promise.reject(new Error('no-clone')),
  ) {}

  pathOf(hash: string): string {
    if (!isObjectHash(hash)) throw new Error('object-hash-invalid')
    return join(this.directory, hash.slice(0, 2), hash)
  }

  /** Fan-out directories known to exist, so each object costs no extra mkdir. */
  private readonly fanouts = new Set<string>()
  /** The bytes all objects take, as the last `list` found them and with what came and went since. */
  private held: number | undefined
  private counting: Promise<unknown> | undefined

  /** The bytes the objects take; Infinity while they cannot be counted. Ask before adding: the first answer is a count. */
  async bytes(): Promise<number> {
    if (this.held === undefined)
      await (this.counting ??= this.list()
        .catch(() => {})
        .finally(() => delete this.counting))
    return this.held ?? Infinity
  }

  private came(size: number): void {
    if (this.held !== undefined) this.held += size
  }

  /** Reads files of at most `most` bytes, each with its hash; `bytes` only where that content is not kept yet. */
  readFiles(
    work: FileWork,
    files: ReadonlyArray<{ path: string; id: string }>,
    most: number,
  ): Promise<ReadonlyArray<ReadFile | undefined>> {
    return work.run(
      'read',
      files.map(({ path, id }) => ({ path, id, most, store: this.directory })),
    )
  }

  /** Keeps what `readFiles` read, and says of each whether it is kept now. */
  async keepAll(
    work: FileWork,
    contents: ReadonlyArray<{ hash: string; size: number; bytes: Uint8Array<ArrayBuffer> }>,
  ): Promise<boolean[]> {
    const kept = await work.run(
      'keep',
      contents.map(({ hash, bytes }) => ({ store: this.directory, hash, bytes })),
      contents.map(({ bytes }) => bytes.buffer),
    )
    return contents.map(({ size }, index) => {
      if (kept[index] === 'added') this.came(size)
      return kept[index] !== undefined
    })
  }

  private async kept(hash: string, size: number): Promise<boolean> {
    const existing = await lstat(this.pathOf(hash)).catch(() => undefined)
    return existing?.isFile() === true && existing.size === size
  }

  private async place(temp: string, hash: string): Promise<void> {
    const fanout = hash.slice(0, 2)
    if (!this.fanouts.has(fanout)) {
      await mkdir(join(this.directory, fanout), { mode: 0o700 }).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      })
      this.fanouts.add(fanout)
    }
    await rename(temp, this.pathOf(hash))
  }

  /** Stores bytes the Host has read, unless the same content is kept already, and answers their hash. */
  async putBytes(bytes: Uint8Array): Promise<string> {
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (await this.kept(hash, bytes.length)) return hash
    const temp = join(this.directory, `.${randomUUID()}.tmp`)
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' })
      await this.place(temp, hash)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    this.came(bytes.length)
    return hash
  }

  /**
   * Clones the file at `source`, which `handle` holds open, and keeps the clone only when its bytes hash the same as
   * the handle's: the copy goes by path, which a swapped directory could point elsewhere. Undefined when the volume
   * cannot clone or the file changed.
   */
  async putClone(source: string, handle: FileHandle, size: number): Promise<string | undefined> {
    const temp = join(this.directory, `.${randomUUID()}.tmp`)
    try {
      await this.clone(source, temp)
      await chmod(temp, 0o600)
      const copy = await open(temp, constants.O_RDONLY | NOFOLLOW)
      let cloned: string
      try {
        const info = await copy.stat()
        if (!info.isFile() || info.size !== size) throw new Error('clone-size')
        cloned = await hashHandle(copy)
      } finally {
        await copy.close()
      }
      if (cloned !== (await hashHandle(handle))) throw new Error('clone-changed')
      if (await this.kept(cloned, size)) await unlink(temp)
      else {
        await this.place(temp, cloned)
        this.came(size)
      }
      return cloned
    } catch {
      await unlink(temp).catch(() => {})
      return undefined
    }
  }

  /** The bytes of an object, checked against its hash; a damaged object is removed so the next capture stores it again. */
  async read(hash: string, limit: number): Promise<Uint8Array | undefined> {
    let handle: FileHandle
    try {
      handle = await open(this.pathOf(hash), constants.O_RDONLY | NOFOLLOW)
    } catch {
      return undefined
    }
    let size: number
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > limit) return undefined
      const bytes = await handle.readFile()
      if (createHash('sha256').update(bytes).digest('hex') === hash) return bytes
      size = info.size
    } catch {
      return undefined
    } finally {
      await handle.close()
    }
    await this.remove(hash, size)
    return undefined
  }

  /** An object to stream from, checked against its hash first; undefined when it is missing or damaged. */
  async openChecked(hash: string): Promise<FileHandle | undefined> {
    const handle = await open(this.pathOf(hash), constants.O_RDONLY | NOFOLLOW).catch(() => undefined)
    if (!handle) return undefined
    const info = await handle.stat().catch(() => undefined)
    if (info?.isFile() && (await hashHandle(handle).catch(() => undefined)) === hash) return handle
    await handle.close()
    return undefined
  }

  /** Every object with its size, and the temporary files a stopped write left behind. Fails unless it saw them all. */
  async list(): Promise<{ objects: Map<string, number>; leftovers: string[] }> {
    const work = new FileWork(Date.now() + LIST_MS)
    const objects = new Map<string, number>(),
      leftovers: string[] = []
    const listed = async (fanout?: string): Promise<string[]> => {
      const directory = fanout === undefined ? this.directory : join(this.directory, fanout)
      const listing = await work.list(directory, Infinity)
      if (!listing) throw new Error('objects-unread')
      const { names, sigs } = listing === 'gone' ? { names: [], sigs: [] } : listing
      for (const [index, name] of names.entries())
        if (name.endsWith('.tmp')) leftovers.push(join(directory, name))
        else if (fanout && isObjectHash(name) && name.startsWith(fanout)) objects.set(name, Number(sigs[index]!.split(':')[2] ?? 0))
      return names
    }
    try {
      await Promise.all((await listed()).filter(name => FANOUT.test(name)).map(listed))
    } finally {
      work.close()
    }
    this.held = [...objects.values()].reduce((sum, size) => sum + size, 0)
    return { objects, leftovers }
  }

  async remove(hash: string, size: number): Promise<void> {
    const gone = await unlink(this.pathOf(hash)).then(
      () => true,
      () => false,
    )
    if (gone) this.came(-size)
  }
}
