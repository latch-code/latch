import { execFileSync } from 'node:child_process'
import { appendFileSync, renameSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileTrackingInput, FileTrackingResult } from '@latch-code/sdk'
import { createFileTrackingService } from '../src/files/output-tracker.ts'
import { hashObservedOutput } from '../src/files/output-digest.ts'
import { bornDuringRun, outputEntry, scanOutputs } from '../src/files/output-scan.ts'
import { ProtectedPaths } from '../src/files/resolve.ts'
import { GitReader } from '../src/changes/git.ts'
import { cleanupOutputs, listSessionOutputs, previewOutputsCleanup } from '../src/changes/outputs.ts'
import { signature } from '../src/changes/walk.ts'
import { sessionReferences } from '../src/files/references.ts'
import { FileReferenceStore } from '../src/files/reference-store.ts'
import { writeNewFile } from './helpers/file-birth.ts'
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})
async function fixture(options: Partial<Parameters<typeof createFileTrackingService>[0]> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'latch-outputs-')))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'project'),
    privateDir = join(root, 'private')
  await mkdir(privateDir, { recursive: true })
  const changes: FileTrackingResult[] = []
  const service = createFileTrackingService({ protectedPaths: [privateDir], platform: 'linux', settleMs: 0, ...options })
  cleanup.push(() => service.close())
  const input: FileTrackingInput = {
    sessionId: 'task',
    runId: 'run',
    folders: [{ id: 'main', path: root }],
    onChange: value => changes.push(value),
  }
  return { root, base, privateDir, service, input, changes }
}
async function watchOutputs(options: { hashBytes?: number } = {}) {
  let changed!: (path: string | null) => void
  const f = await fixture({
    ...options,
    platform: 'darwin',
    watch: (_root, notify) => {
      changed = notify
      return () => {}
    },
  })
  return { ...f, handle: await startBeforeFiles(f), changed }
}
// The run must predate the new files even on a file system with coarse timestamps.
async function startBeforeFiles(f: Awaited<ReturnType<typeof fixture>>) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 1000)
  return f.service.start(f.input).finally(() => clock.mockRestore())
}
describe('bounded per-run workspace changes', () => {
  it('requires a file birth distinguishable from a filesystem returning only its last change time', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      expect(bornDuringRun({ birthtimeNs: 22n, ctimeNs: 23n }, 10n, 22n, platform)).toBe(false)
      expect(bornDuringRun({ birthtimeNs: 0n, ctimeNs: 21n }, 10n, 22n, platform)).toBe(false)
      expect(bornDuringRun({ birthtimeNs: 21n, ctimeNs: 21n }, 10n, 22n, platform)).toBe(platform !== 'linux')
      expect(bornDuringRun({ birthtimeNs: 9n, ctimeNs: 21n }, 10n, 22n, platform)).toBe(false)
      expect(bornDuringRun({ birthtimeNs: 11n, ctimeNs: 21n }, 10n, 22n, platform)).toBe(true)
    }
  })
  it('admits a root once per scan and checks ancestors of directly notified subdirectories', async () => {
    const f = await fixture()
    await mkdir(join(f.privateDir, 'nested'))
    await writeFile(join(f.privateDir, 'nested', 'note.txt'), 'private')
    const folders = ['docs', 'assets', 'private/nested']
    for (const folder of folders.slice(0, 2)) {
      await mkdir(join(f.root, folder))
      await writeFile(join(f.root, folder, 'note.txt'), 'public')
    }
    const root = { id: 'main', path: f.root }
    const guard = new ProtectedPaths([f.privateDir])
    const rootChecks = vi.spyOn(guard, 'contains')
    const scans = await scanOutputs(
      folders.map(path => ({ root, path })),
      guard,
      [f.privateDir],
      {
        entries: 100,
        deadline: Date.now() + 2000,
        stopped: () => false,
      },
    )
    expect(rootChecks.mock.calls).toEqual([[f.root]])
    for (const folder of folders) {
      const { tree } = scans.get(`main\n${folder}`)!
      expect(outputEntry(tree, 'note.txt').entry !== undefined).toBe(folder !== 'private/nested')
    }
  })
  it('drops a directory listing if observation stopped while the folder was being checked', async () => {
    const f = await fixture()
    const guard = new ProtectedPaths([f.privateDir])
    const contains = guard.contains.bind(guard)
    let stopped = false
    vi.spyOn(guard, 'contains').mockImplementation(async path => {
      const inside = await contains(path)
      stopped = true
      return inside
    })
    await writeFile(join(f.root, 'note.txt'), 'public')
    const scans = await scanOutputs([{ root: { id: 'main', path: f.root }, path: '' }], guard, [f.privateDir], {
      entries: 10,
      deadline: Date.now() + 2000,
      stopped: () => stopped,
    })
    const { tree } = scans.get('main\n')!
    expect(tree.gap).toBe('interrupted')
    expect(tree.entries.size).toBe(0)
  })
  it('drains pending file metadata up to the shared entry limit, including a partial batch', async () => {
    const f = await fixture()
    const root = { id: 'main', path: f.root }
    await mkdir(join(f.root, 'docs'))
    await Promise.all(Array.from({ length: 36 }, (_, index) => writeFile(join(f.root, 'docs', `${index}.txt`), 'public')))
    const identities = new Set<string>()
    const scans = await scanOutputs(
      [
        { root, path: 'docs' },
        { root, path: '' },
      ],
      new ProtectedPaths([f.privateDir]),
      [f.privateDir],
      { entries: 19, deadline: Date.now() + 2000, stopped: () => false },
      identities,
    )
    const { tree } = scans.get('main\ndocs')!
    expect(tree.gap).toBe('entry-limit')
    expect(tree.entries.size).toBe(19)
    expect(identities.size).toBe(19)
    expect(scans.get('main\n')?.tree.entries.size).toBe(0)
  })
  it('shares a byte budget across output digests and still records files it could not hash', async () => {
    const { root, handle, changed } = await watchOutputs({ hashBytes: 8 })
    for (const [path, content] of [
      ['large.html', '0123456789'],
      ['one.html', 'first'],
      ['two.html', 'two'],
      ['over.html', 'over'],
    ] as const) {
      await writeFile(join(root, path), content)
      changed(path)
    }
    const { files, truncated } = await handle.finish()
    expect(files.map(file => file.path)).toEqual(['large.html', 'one.html', 'over.html', 'two.html'])
    expect(files.filter(file => file.sha256).map(file => file.path)).toEqual(['one.html', 'two.html'])
    expect(truncated).toBeUndefined()
  })
  it('keeps the observed row but withholds its digest if the file changes before hashing', async () => {
    const { root, changes, handle, changed } = await watchOutputs()
    const path = join(root, 'report.html')
    await writeFile(path, '<p>old</p>')
    changed('report.html')
    await vi.waitFor(() => expect(changes.at(-1)?.files).toMatchObject([{ path: 'report.html', size: 10 }]))
    // The watcher has already delivered its final notification.
    await writeFile(path, '<p>edited outside observation</p>')
    const { files } = await handle.finish()
    expect(files).toMatchObject([{ path: 'report.html', size: 10, creationVerified: true }])
    expect(files[0]?.sha256).toBeUndefined()
  })
  it('hashes the latest observed version even when a same-size edit leaves its live row unchanged', async () => {
    const { root, changes, handle, changed } = await watchOutputs()
    const path = join(root, 'report.html')
    await writeFile(path, 'xyz')
    changed('report.html')
    await vi.waitFor(() => expect(changes.at(-1)?.files).toMatchObject([{ path: 'report.html', size: 3 }]))
    await writeFile(path, 'abc')
    changed('report.html')
    const { files } = await handle.finish()
    expect(files).toMatchObject([
      { path: 'report.html', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
    ])
  })
  it('checks repository ignore rules and index membership once at settlement', async () => {
    let changed!: (path: string) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: f.root,
        env: { PATH: process.env.PATH, HOME: f.base, GIT_CONFIG_NOSYSTEM: '1' },
        stdio: 'pipe',
      })
    git('init', '-q')
    await writeFile(join(f.root, 'tracked.log'), 'old')
    git('add', 'tracked.log')
    await writeFile(join(f.root, '.gitignore'), '*.log\n!kept.log\n')
    await writeFile(join(f.root, '.git', 'info', 'exclude'), 'private.txt\n')
    const batches = vi.spyOn(GitReader.prototype, 'ignoredPaths')
    try {
      const handle = await f.service.start(f.input)
      for (const path of ['tracked.log', 'out.log', 'kept.log', 'private.txt', 'staged.log']) {
        await writeFile(join(f.root, path), 'new value')
        changed(path)
      }
      await vi.waitFor(() => expect(f.changes.at(-1)?.files).toHaveLength(5))
      expect(batches).not.toHaveBeenCalled()
      git('add', '-f', 'staged.log')
      const result = await handle.finish()
      expect(result.files.filter(file => file.gitIgnored).map(file => file.path)).toEqual(['out.log'])
      expect(batches).toHaveBeenCalledTimes(1)
    } finally {
      batches.mockRestore()
    }
  })
  it('tracks a managed home only for its verified session and stops after verification changes', async () => {
    const f = await fixture()
    const credentialRoot = join(f.base, '.latch')
    const general = join(credentialRoot, 'agent-homes', 'general')
    await mkdir(general, { recursive: true })
    let allowed = true
    const service = createFileTrackingService({
      protectedPaths: [credentialRoot],
      managedHome: { protectedAncestor: credentialRoot, permits: async (id, path) => id === 'task' && path === general && allowed },
      platform: 'linux',
      settleMs: 0,
    })
    cleanup.push(() => service.close())
    const input = { ...f.input, folders: [{ id: 'main', path: general }] }
    const other = await service.start({ ...input, sessionId: 'other' })
    expect(await other.finish()).toEqual({ files: [], unavailable: true })

    const handle = await service.start(input)
    await writeFile(join(general, 'report.txt'), 'text')
    expect(await handle.finish()).toMatchObject({ files: [{ path: 'report.txt' }] })

    const later = await service.start(input)
    await writeFile(join(general, 'later.txt'), 'text')
    allowed = false
    expect(await later.finish()).toEqual({ files: [], unavailable: true })
  })

  it('receives actual native recursive watcher events when the platform supports them', async () => {
    const f = await fixture({ platform: process.platform, settleMs: 2000 })
    const handle = await f.service.start(f.input)
    await writeFile(join(f.root, 'actual.txt'), 'real watcher')
    expect(await handle.finish()).toMatchObject({ files: [{ path: 'actual.txt' }] })
  })
  it('detects modifications, late writes and deletion without guessing creation from timestamps on scan-only platforms', async () => {
    const f = await fixture({ settleMs: 35 })
    await writeFile(join(f.root, 'changed.md'), 'before')
    await writeFile(join(f.root, 'gone.txt'), 'before')
    const handle = await f.service.start(f.input)
    await writeFile(join(f.root, 'changed.md'), 'after changed')
    await rm(join(f.root, 'gone.txt'))
    const result = handle.finish()
    await writeFile(join(f.root, 'late.txt'), 'late')
    expect(await result).toMatchObject({
      files: [
        { root: 'main', path: 'changed.md', change: 'modified', kind: 'markdown' },
        { root: 'main', path: 'gone.txt', change: 'deleted' },
        { root: 'main', path: 'late.txt', change: 'modified' },
      ],
    })
    expect(await handle.finish()).toEqual(await result)
  })
  it.each([false, true])('keeps a moved project out of the changes even if its old path is reused (%s)', async replace => {
    const f = await fixture()
    await writeFile(join(f.root, 'original.txt'), 'original')
    const handle = await f.service.start(f.input)
    await rename(f.root, join(f.base, 'moved'))
    if (replace) {
      await mkdir(f.root)
      await writeFile(join(f.root, 'other-project.txt'), 'another project')
    }
    expect(await handle.finish()).toMatchObject({ files: [], unavailable: true, reason: 'unreadable' })
  })
  it('excludes protected directories, symlinks, secret names/content and build output', async () => {
    const f = await fixture()
    const outside = join(f.base, 'outside.txt')
    await writeFile(outside, 'outside')
    const handle = await f.service.start(f.input)
    for (const directory of ['node_modules', '.git', 'dist', 'build', '.venv']) {
      await mkdir(join(f.root, directory))
      await writeFile(join(f.root, directory, 'ignored.txt'), 'private output')
    }
    await writeFile(join(f.privateDir, 'hidden.txt'), 'private')
    await writeFile(join(f.root, '.env'), 'PASSWORD=value')
    await writeFile(join(f.root, 'ordinary.txt'), ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '))
    await symlink(outside, join(f.root, 'linked.txt'))
    await writeFile(join(f.root, 'note.txt.tmp'), 'temp')
    await writeFile(join(f.root, 'report.txt'), 'public report')
    expect((await handle.finish()).files.map(file => file.path)).toEqual(['report.txt'])
  })
  it('reports partial discovery when the scan or path budget is exhausted', async () => {
    const f = await fixture({ entryLimit: 2, pathLimit: 1 })
    const handle = await f.service.start(f.input)
    await Promise.all(['a.txt', 'b.txt', 'c.txt'].map(path => writeFile(join(f.root, path), 'text')))
    const result = await handle.finish()
    expect(result.truncated).toBe(true)
    expect(result.files.length).toBeLessThanOrEqual(1)
  })
  it('settles late, overlapping directory notifications without scanning an unrelated unfinished folder', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      entryLimit: 8,
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const unrelated = join(f.root, 'unrelated')
    await mkdir(unrelated)
    await Promise.all(Array.from({ length: 16 }, (_, index) => writeFile(join(unrelated, String(index)), 'old')))
    const handle = await f.service.start(f.input)
    await mkdir(join(f.root, 'reports', 'images'), { recursive: true })
    await writeFile(join(f.root, 'reports', 'report.txt'), 'report')
    await writeFile(join(f.root, 'reports', 'images', 'figure.txt'), 'figure')
    await writeFile(join(f.root, 'reports', '.env'), 'fixture')
    await symlink(f.privateDir, join(f.root, 'reports', 'link'))
    changed('reports/images')
    changed('reports')
    const result = await handle.finish()
    expect(result.files.map(file => file.path)).toEqual(['reports/images/figure.txt', 'reports/report.txt'])
    expect(result.truncated).toBeUndefined()
  })
  it('preserves the scan limit when the affected directory itself was only partly listed', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      entryLimit: 4,
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const busy = join(f.root, 'busy')
    await mkdir(busy)
    await Promise.all(Array.from({ length: 8 }, (_, index) => writeFile(join(busy, String(index)), 'old')))
    const handle = await f.service.start(f.input)
    await rm(busy, { recursive: true })
    changed('busy')
    expect(await handle.finish()).toMatchObject({ truncated: true, reason: 'entry-limit' })
  })
  it('keeps known outputs when the startup scan never finished listing their parent', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      entryLimit: 2,
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    await Promise.all(['a.txt', 'b.txt', 'c.txt'].map(name => writeFile(join(f.root, name), 'old')))
    const handle = await startBeforeFiles(f)
    await mkdir(join(f.root, 'reports'))
    await writeFile(join(f.root, 'reports', 'result.txt'), 'new')
    changed('reports')
    changed('reports/result.txt')
    expect(await handle.finish()).toMatchObject({ files: [{ path: 'reports/result.txt' }], truncated: true, reason: 'entry-limit' })
  })
  it('keeps an atomic save at a path outside the startup listing out of both cleanup modes', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      entryLimit: 1,
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    await mkdir(join(f.root, 'docs'))
    const path = 'docs/notes.pdf'
    await writeFile(join(f.root, path), 'preexisting document')
    const handle = await startBeforeFiles(f)
    await writeFile(join(f.root, 'saving.tmp'), 'saved document')
    await rename(join(f.root, 'saving.tmp'), join(f.root, path))
    changed(path)
    const result = await handle.finish()
    expect(result.files).toMatchObject([{ path, change: 'modified' }])
    expect(result.files[0]!.creationVerified).toBeUndefined()
    expect(result.files[0]!.fresh).toBeUndefined()
    const input = {
      sessionId: 'task',
      folders: f.input.folders,
      messages: [{ id: 'm', role: 'assistant' as const, text: '', outputs: result.files }],
      protectedPaths: [f.privateDir],
    }
    expect((await previewOutputsCleanup({ ...input, wanted: [{ root: 'main', path }] })).remove).toBe(0)
    expect((await previewOutputsCleanup({ ...input, wanted: 'temporary' })).remove).toBe(0)
  })
  it('removes a live output when its newly created parent vanishes before settlement', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const handle = await f.service.start(f.input)
    await mkdir(join(f.root, 'scratch'))
    await writeFile(join(f.root, 'scratch', 'report.txt'), 'temporary report')
    changed('scratch/report.txt')
    await vi.waitFor(() => expect(f.changes.at(-1)?.files).toMatchObject([{ path: 'scratch/report.txt' }]))
    await rm(join(f.root, 'scratch'), { recursive: true })
    changed('scratch')
    expect(await handle.finish()).toEqual({ files: [] })
  })
  it('shares the scan budget across disjoint directory notifications', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      entryLimit: 3,
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const handle = await f.service.start(f.input)
    for (const directory of ['one', 'two']) {
      await mkdir(join(f.root, directory))
      for (const name of ['a.txt', 'b.txt']) await writeFile(join(f.root, directory, name), 'new')
      changed(directory)
    }
    const result = await handle.finish()
    expect(result.reason).toBe('entry-limit')
    expect(result.files).toHaveLength(3)
  })
  it('reconciles both sides of a directory rename from directory-only notifications', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    await mkdir(join(f.root, 'before'))
    await writeFile(join(f.root, 'before', 'report.pdf'), 'report')
    const handle = await f.service.start(f.input)
    await rename(join(f.root, 'before'), join(f.root, 'after'))
    changed('before')
    changed('after')
    const result = await handle.finish()
    expect(result.files).toMatchObject([
      { path: 'after/report.pdf', change: 'modified' },
      { path: 'before/report.pdf', change: 'deleted' },
    ])
    expect(result.files[0]!.fresh).toBeUndefined()
    expect(result.files[0]!.creationVerified).toBeUndefined()
    expect(result.truncated).toBeUndefined()
    const preview = await previewOutputsCleanup({
      sessionId: 'task',
      folders: f.input.folders,
      messages: [{ id: 'm', role: 'assistant', text: '', outputs: result.files }],
      wanted: [{ root: 'main', path: 'after/report.pdf' }],
      protectedPaths: [f.privateDir],
    })
    expect(preview.remove).toBe(0)
  })
  // The watcher is the platform's own, as in the first test.
  it.runIf(process.platform === 'darwin')(
    'does not call the record incomplete for a folder too large to scan while a watcher reports every change',
    async () => {
      const f = await fixture({ platform: 'darwin', entryLimit: 2, settleMs: 2000 })
      // More than the scan reaches: the baseline is unfinished, as in a large repository.
      await Promise.all(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'].map(path => writeFile(join(f.root, path), 'old')))
      await new Promise(resolve => setTimeout(resolve, 20))
      const handle = await f.service.start(f.input)
      await writeFile(join(f.root, 'made.txt'), 'new')
      await writeFile(join(f.root, 'e.txt'), 'changed')
      const result = await handle.finish()
      expect(result.files.map(file => file.path).toSorted()).toEqual(['e.txt', 'made.txt'])
      expect(result.truncated).toBeUndefined()
      expect(result.unavailable).toBeUndefined()
    },
  )
  it('still says so when an unscanned folder has to be compared by scanning at the end', async () => {
    const f = await fixture({
      platform: 'darwin',
      entryLimit: 2,
      watch: () => {
        throw new Error('unavailable')
      },
    })
    await Promise.all(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'].map(path => writeFile(join(f.root, path), 'old')))
    await new Promise(resolve => setTimeout(resolve, 20))
    const handle = await f.service.start(f.input)
    const result = await handle.finish()
    expect(result.truncated).toBe(true)
    // Files that were never touched since before the run are not reported as changed for want of a baseline.
    expect(result.files).toEqual([])
  })
  it('keeps watcher debounce separate from the settlement deadline and publishes bounded live changes', async () => {
    let changed!: (path: string | null) => void
    const stop = vi.fn()
    const f = await fixture({
      platform: 'darwin',
      settleMs: 40,
      watch: (_root, callback) => {
        changed = callback
        return stop
      },
    })
    const handle = await f.service.start(f.input)
    // A new file counts as created when its birth time is at or after the start, and Linux stamps files from a coarse
    // clock that can lag the start by a few milliseconds: write it a moment later.
    await new Promise(resolve => setTimeout(resolve, 50))
    await writeFile(join(f.root, 'new.txt'), 'new')
    const finish = handle.finish()
    changed('new.txt')
    const result = await finish
    expect(result.files).toMatchObject([{ path: 'new.txt', change: 'created' }])
    expect(stop).toHaveBeenCalledTimes(1)
    expect(f.changes.some(value => value.files.length === 1)).toBe(true)
  })
  it('publishes a batch while new notifications keep arriving', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const handle = await f.service.start(f.input)
    await writeFile(join(f.root, 'busy.txt'), 'current')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      changed('busy.txt')
      await vi.advanceTimersByTimeAsync(100)
      changed('busy.txt')
      await vi.advanceTimersByTimeAsync(80)
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(f.changes.at(-1)?.files).toMatchObject([{ path: 'busy.txt' }]))
    expect((await handle.finish()).truncated).toBeUndefined()
  })
  it('only publishes changed file records or changed completeness', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const handle = await f.service.start(f.input)
    const file = join(f.root, 'report.txt')
    await writeFile(file, 'one')
    changed('report.txt')
    await vi.waitFor(() => expect(f.changes).toHaveLength(1))
    changed(null)
    await vi.waitFor(() => expect(f.changes.at(-1)?.reason).toBe('watch-gap'))
    changed('report.txt')
    changed(null)
    await handle.finish()
    expect(f.changes).toHaveLength(2)
    expect(f.changes[0]?.files).toEqual(f.changes[1]?.files)
  })
  it('publishes loss of root access even when the same reason and empty file list were already visible', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, notify) => {
        changed = notify
        return () => {}
      },
    })
    const handle = await f.service.start(f.input)
    changed(null)
    await vi.waitFor(() => expect(f.changes).toEqual([{ files: [], truncated: true, reason: 'watch-gap' }]))
    await rename(f.root, join(f.base, 'moved'))
    changed('pending.txt')
    await vi.waitFor(() => expect(f.changes.at(-1)).toEqual({ files: [], truncated: true, reason: 'watch-gap', unavailable: true }))
    expect(await handle.finish()).toEqual(f.changes.at(-1))
    expect(f.changes).toHaveLength(2)
  })
  it('reports unreadability instead of inventing deletion when a previously observed parent becomes inaccessible', async () => {
    let changed!: (path: string | null) => void
    const f = await fixture({
      platform: 'darwin',
      watch: (_root, callback) => {
        changed = callback
        return () => {}
      },
    })
    const directory = join(f.root, 'restricted')
    await mkdir(directory)
    await writeFile(join(directory, 'before.txt'), 'before')
    const handle = await f.service.start(f.input)
    try {
      await chmod(directory, 0)
      changed('restricted/before.txt')
      const result = await handle.finish()
      expect(result.files).toEqual([])
      expect(result.unavailable).toBe(true)
      expect(result.reason).toBe('unreadable')
    } finally {
      await chmod(directory, 0o700)
    }
  })
  it('falls back to the bounded end scan on a watcher failure and refuses unregistered roots', async () => {
    const f = await fixture({
      platform: 'darwin',
      watch: () => {
        throw new Error('unavailable')
      },
      allowedRoot: async root => root.id === 'main',
    })
    expect(await (await f.service.start({ ...f.input, folders: [{ id: 'foreign', path: f.root }] })).finish()).toEqual({
      files: [],
      unavailable: true,
    })
    const handle = await f.service.start(f.input)
    await writeFile(join(f.root, 'found.txt'), 'text')
    expect(await handle.finish()).toMatchObject({ files: [{ path: 'found.txt' }], truncated: true, reason: 'watch-gap' })
  })
  it('shutdown ends pending grace promptly, closes resources, and refuses new trackers', async () => {
    const stop = vi.fn()
    const f = await fixture({ platform: 'darwin', settleMs: 2000, watch: () => stop })
    const handle = await f.service.start(f.input)
    const pending = handle.finish()
    await f.service.close()
    expect(await pending).toMatchObject({ truncated: true, reason: 'interrupted' })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(await (await f.service.start(f.input)).finish()).toMatchObject({ unavailable: true })
  })
  it('authorizes explicit output roots in work scope and notices late updates after a message was indexed', async () => {
    const f = await fixture()
    const roots = f.input.folders
    const store = await FileReferenceStore.open(join(f.base, 'data'))
    const detail = {
      summary: { harnessId: 'standard', id: 'task', title: 'title', updatedAt: '', status: 'idle' as const, runId: 'run' },
      messages: [{ id: 'reply', role: 'assistant' as const, text: 'done' }],
      approvals: [],
      cursor: 0,
      liveText: '',
    }
    expect(await store.references('task', detail, roots, '')).toEqual(new Set())
    const output = { root: 'main', path: 'output/report.md', change: 'modified' as const }
    const late = { ...detail, messages: [{ ...detail.messages[0]!, outputs: [output] }] }
    expect(await store.references('task', late, roots, '')).toContain('main\noutput/report.md')
    const live = { ...detail, fileChanges: { runId: 'run', files: [{ ...output, path: 'live.md' }], state: 'watching' as const } }
    expect(await store.references('task', live, roots, '')).toContain('main\nlive.md')
    expect(sessionReferences({ ...live, fileChanges: { ...live.fileChanges, runId: 'old' } }, roots, '')).not.toContain('main\nlive.md')
  })
  it('lists and cleans newly created outputs on Linux scan-only platforms while leaving pre-existing modified files untouched', async () => {
    const f = await fixture({ platform: 'linux', settleMs: 0 })
    await mkdir(join(f.root, 'docs'), { recursive: true })
    await writeFile(join(f.root, 'docs', 'existing.html'), '<h1>Old</h1>')
    const handle = await startBeforeFiles(f)
    await writeFile(join(f.root, 'docs', 'existing.html'), '<h1>Edited</h1>')
    await writeNewFile(join(f.root, 'docs', 'created.html'), '<h1>New</h1>')
    const settled = await handle.finish()

    expect(settled.files.find(file => file.path === 'docs/created.html')).toMatchObject({
      fresh: true,
      creationVerified: true,
      sha256: expect.any(String),
    })
    const messages = [{ id: 'm1', role: 'assistant' as const, text: 'done', outputs: settled.files }]
    const listed = await listSessionOutputs({
      sessionId: 'task',
      folders: f.input.folders,
      messages,
      protectedPaths: [f.privateDir],
    })
    expect(listed.files.map(file => ({ path: file.path, removable: file.removable }))).toEqual([
      { path: 'docs/created.html', removable: true },
    ])

    const wanted = [
      { root: 'main', path: 'docs/created.html' },
      { root: 'main', path: 'docs/existing.html' },
    ]
    const preview = await previewOutputsCleanup({
      sessionId: 'task',
      folders: f.input.folders,
      messages,
      wanted,
      protectedPaths: [f.privateDir],
    })
    expect(preview.remove).toBe(1)
    expect(preview.removes).toEqual([{ root: 'main', path: 'docs/created.html' }])
    expect(preview.skipped).toBe(1)

    const audited: unknown[] = []
    const cleaned = await cleanupOutputs({
      sessionId: 'task',
      folders: f.input.folders,
      messages,
      wanted,
      confirm: preview.planHash,
      protectedPaths: [f.privateDir],
      beforeWrite: async plan => {
        audited.push(plan)
      },
    })
    expect(cleaned).toMatchObject({ removed: 1, skipped: 1 })
    expect(audited).toHaveLength(1)
  })
  it('preserves an in-place edit made after the final cleanup hash was read', async () => {
    const f = await watchOutputs()
    const path = 'report.html'
    const target = join(f.root, path)
    await writeFile(target, 'generated')
    f.changed(path)
    const { files } = await f.handle.finish()
    const input = {
      sessionId: 'task',
      folders: f.input.folders,
      protectedPaths: [f.privateDir],
      wanted: [{ root: 'main', path }],
      messages: [{ id: 'm', role: 'assistant' as const, text: '', outputs: files }],
    }
    const preview = await previewOutputsCleanup(input)
    expect(preview.remove).toBe(1)
    await expect(
      cleanupOutputs({
        ...input,
        confirm: preview.planHash,
        beforeWrite: async () => {},
        // The first check authorizes the step; the second is immediately after the hash read.
        recheck: vi.fn(() => writeFileSync(target, 'edited before unlink')).mockImplementationOnce(() => {}),
      }),
    ).rejects.toMatchObject({ code: 'change-path-refused' })
    expect(await readFile(target, 'utf8')).toBe('edited before unlink')
  })
  it.each(['disappeared', 'access withdrawn'] as const)('keeps the parent when the confirmed file %s', async outcome => {
    const f = await watchOutputs()
    const folder = join(f.root, 'reports')
    const path = 'reports/one.html'
    const target = join(f.root, path)
    await mkdir(folder)
    await writeFile(target, 'generated')
    f.changed(path)
    const { files } = await f.handle.finish()
    const input = {
      sessionId: 'task',
      folders: f.input.folders,
      protectedPaths: [f.privateDir],
      wanted: [{ root: 'main', path }],
      messages: [{ id: 'm', role: 'assistant' as const, text: '', outputs: files }],
    }
    const preview = await previewOutputsCleanup(input)
    expect(preview.remove).toBe(1)
    let allowed = true
    let removed = 0
    const result = cleanupOutputs({
      ...input,
      confirm: preview.planHash,
      beforeWrite: async () => {
        if (outcome === 'disappeared') await rm(target)
      },
      onRemoved: count => {
        removed = count
        allowed = false
      },
      recheck: () => {
        if (!allowed) throw new Error('access withdrawn')
      },
    })
    if (outcome === 'disappeared') expect(await result).toMatchObject({ removed: 0, bytes: 0 })
    else await expect(result).rejects.toThrow('access withdrawn')
    expect(removed).toBe(outcome === 'disappeared' ? 0 : 1)
    expect(await realpath(folder)).toBe(folder)
  })
})

describe('versioned output digests', () => {
  const chunk = 1024 * 1024
  async function observed() {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-digest-')))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const path = join(root, 'report.html')
    const size = chunk * 2
    await writeFile(path, Buffer.alloc(size, 'a'))
    const version = signature(await lstat(path, { bigint: true }))
    return { root, path, size, version, guard: new ProtectedPaths([]) }
  }

  it.each(['edit', 'replace'] as const)('drops the digest after a concurrent %s', async operation => {
    const f = await observed()
    const next = join(f.root, 'next')
    await writeFile(next, Buffer.alloc(f.size, 'b'))
    let changed = false
    const budget = {
      remainingBytes: f.size,
      stopped: () => {
        if (!changed && budget.remainingBytes < f.size) {
          changed = true
          if (operation === 'edit') appendFileSync(f.path, 'new version')
          else renameSync(next, f.path)
        }
        return false
      },
    }
    expect(await hashObservedOutput(f.path, f.version, f.size, f.guard, budget)).toBeUndefined()
    expect(changed).toBe(true)
    expect(budget.remainingBytes).toBe(0)
  })

  it('stops reading between chunks and charges only the bytes already read', async () => {
    const f = await observed()
    const budget = { remainingBytes: f.size, stopped: () => budget.remainingBytes < f.size }
    expect(await hashObservedOutput(f.path, f.version, f.size, f.guard, budget)).toBeUndefined()
    expect(budget.remainingBytes).toBe(chunk)
  })
})
