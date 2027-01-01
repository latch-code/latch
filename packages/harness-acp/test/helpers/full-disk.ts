import { expect, onTestFinished, vi } from 'vitest'
import { nodeFs, sessionLogName, type AtomicWriteFs } from '@latch-code/core/node-kit'
import * as stores from '../../src/store.ts'

/** For this test the drivers write to a disk that has no room left for the files `full` names; none at first. */
export function fullDisk() {
  const disk = {
    full: (_path: string): boolean => false,
    fill: (id: string) => void (disk.full = path => path.endsWith(sessionLogName(id))),
    clear: () => void (disk.full = () => false),
  }
  const fs: AtomicWriteFs = {
    ...nodeFs,
    async open(path, flags, mode) {
      const handle = await nodeFs.open(path, flags, mode)
      const refuse = () => Promise.reject(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }))
      for (const name of ['write', 'writeFile'] as const) {
        const real = handle[name].bind(handle) as (...args: unknown[]) => Promise<never>
        handle[name] = (...args: unknown[]) => (disk.full(path) ? refuse() : real(...args))
      }
      return handle
    },
  }
  const create = stores.createAcpStore
  const spy = vi.spyOn(stores, 'createAcpStore').mockImplementation((dataDir, options) => create(dataDir, { ...options, fs }))
  onTestFinished(() => spy.mockRestore())
  return disk
}

/** What is refused while the disk is full. */
export const FULL = { status: 503, code: 'storage-unavailable', message: expect.stringContaining('磁盘已满') }
