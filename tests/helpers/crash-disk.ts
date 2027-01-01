import { mkdir, open, readFile, readdir, rename, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { AtomicWriteFs } from '@latch-code/core/node-kit'

/** What is on disk for certain: a file's bytes as of its last sync. */
interface Inode {
  synced: Buffer
}

export type DiskStep = 'create' | 'write' | 'truncate' | 'sync' | 'sync-directory' | 'rename' | 'unlink'

/**
 * A directory whose writes can fail, and which knows what a power loss would leave: names as of the last sync of their
 * directory, contents as of the last sync of the file. `fault` hears every step before it happens and may throw, or answer
 * how many bytes of a write go through. Nothing is really synced, so a test may commit as often as it likes.
 */
export class CrashDisk {
  readonly fs: Required<AtomicWriteFs>
  fault: (step: DiskStep, path: string) => number | void = () => {}
  /** Handles not closed yet, and the bytes read and written through all of them. */
  handles = 0
  read = 0
  written = 0
  private readonly names = new Map<string, Inode>()
  private readonly syncedNames = new Map<string, Inode>()

  constructor(readonly root: string) {
    this.fs = {
      open: async (path, flags, mode) => {
        const creates = flags === 'wx'
        if (creates) this.fault('create', this.name(path))
        // Readable as well: a sync notes what the file holds.
        const handle = await open(path, creates ? 'wx+' : flags, mode)
        if (creates) this.names.set(path, { synced: Buffer.alloc(0) })
        this.handles++
        return this.wrap(handle, path)
      },
      rename: async (from, to) => {
        this.fault('rename', this.name(to))
        await rename(from, to)
        const inode = this.names.get(from)
        this.names.delete(from)
        if (inode) this.names.set(to, inode)
      },
      unlink: async path => {
        this.fault('unlink', this.name(path))
        await unlink(path)
        this.names.delete(path)
      },
    }
  }

  private name(path: string): string {
    return relative(this.root, path)
  }

  private wrap(handle: FileHandle, path: string): FileHandle {
    const inode = this.names.get(path)
    const sync = async (): Promise<void> => {
      if ((await handle.stat()).isDirectory()) {
        this.fault('sync-directory', this.name(path))
        for (const name of this.syncedNames.keys()) if (dirname(name) === path) this.syncedNames.delete(name)
        for (const [name, file] of this.names) if (dirname(name) === path) this.syncedNames.set(name, file)
        return
      }
      this.fault('sync', this.name(path))
      const { size } = await handle.stat()
      const bytes = Buffer.alloc(size)
      await handle.read(bytes, 0, size, 0)
      if (inode) inode.synced = bytes
    }
    const own = {
      sync,
      datasync: sync,
      close: async () => {
        this.handles--
        await handle.close()
      },
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await handle.read(buffer, offset, length, position)
        this.read += result.bytesRead
        return result
      },
      write: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const most = this.fault('write', this.name(path)) ?? length
        const result = await handle.write(buffer, offset, Math.min(length, most), position)
        this.written += result.bytesWritten
        return result
      },
      writeFile: async (data: string | Uint8Array) => {
        this.fault('write', this.name(path))
        await handle.writeFile(data)
      },
      truncate: async (length: number) => {
        this.fault('truncate', this.name(path))
        await handle.truncate(length)
      },
    }
    return new Proxy(handle, {
      get(target, key) {
        if (Object.hasOwn(own, key)) return own[key as keyof typeof own]
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  /** What is there now counts as on disk. */
  async settle(): Promise<void> {
    for (const entry of await readdir(this.root, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) {
        const path = join(entry.parentPath, entry.name)
        const inode = { synced: await readFile(path) }
        this.names.set(path, inode)
        this.syncedNames.set(path, inode)
      }
  }

  /** Writes what a power loss would leave into `directory`, which must be new. */
  async afterPowerLoss(directory: string): Promise<void> {
    for (const entry of await readdir(this.root, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) await mkdir(join(directory, this.name(join(entry.parentPath, entry.name))), { recursive: true })
    for (const [path, { synced }] of this.syncedNames) await writeFile(join(directory, this.name(path)), synced)
  }
}
