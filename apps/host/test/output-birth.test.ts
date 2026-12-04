import type { PathLike, StatOptions } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listSessionOutputs, previewOutputsCleanup } from '../src/changes/outputs.ts'
import { createFileTrackingService } from '../src/files/output-tracker.ts'

// Some filesystems substitute ctime for this inode's missing creation time, even when another inode reports one.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async lstat(path: PathLike, options?: StatOptions) {
      const stat = await fs.lstat(path, options)
      if (typeof path === 'string' && path.endsWith('/no-birthtime.html') && 'birthtimeNs' in stat) stat.birthtimeNs = stat.ctimeNs
      return stat
    },
  }
})

it('lists a new path with an ambiguous Linux birth timestamp and withholds cleanup', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-output-birth-')))
  const tracker = createFileTrackingService({ platform: 'linux', protectedPaths: [], settleMs: 0 })
  const folders = [{ id: 'default', path: root }]
  const path = 'no-birthtime.html'
  try {
    const handle = await tracker.start({ sessionId: 's', runId: 'r', folders, onChange() {} })
    await writeFile(join(root, path), 'document')
    const settled = await handle.finish()
    expect(settled.files).toMatchObject([{ path, fresh: true }])
    expect(settled.files[0]?.creationVerified).toBeUndefined()
    expect(settled.files[0]?.sha256).toBeUndefined()
    const input = {
      sessionId: 's',
      folders,
      protectedPaths: [],
      messages: [{ id: 'm', role: 'assistant' as const, text: '', outputs: settled.files }],
    }
    expect((await listSessionOutputs(input)).files).toMatchObject([{ path, removable: false }])
    expect((await previewOutputsCleanup({ ...input, wanted: [{ root: 'default', path }] })).remove).toBe(0)
  } finally {
    await tracker.close()
    await rm(root, { recursive: true, force: true })
  }
})
