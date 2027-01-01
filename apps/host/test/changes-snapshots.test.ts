import { existsSync, writeFileSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { capture, compare, type CaptureContext } from '../src/changes/capture.ts'
import { ObjectStore, type CloneFile } from '../src/changes/objects.ts'
import { SessionFiles, privateDirectory, type Manifest, type TurnRecord } from '../src/changes/records.ts'
import { FsThrottle, ProtectedIndex, fileKey, walkFolders } from '../src/changes/walk.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function fixture(options: { clone?: CloneFile } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'latch-changes-snap-')))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'project'),
    store = join(base, 'store'),
    privateDir = join(root, 'private')
  await mkdir(privateDir, { recursive: true })
  await privateDirectory(store)
  const objects = new ObjectStore(store, options.clone ?? (async (source, target) => copyFile(source, target)))
  const guard = await ProtectedIndex.of([privateDir])
  const roots = [{ id: 'main', path: root }]
  const storeDev = (await lstat(store, { bigint: true })).dev
  const context = (extra: Partial<CaptureContext> = {}): CaptureContext => ({
    objects,
    storeDev,
    copyLimit: 16,
    cloneLimit: 1024,
    deadline: Date.now() + 10_000,
    room: async () => true,
    now: () => Date.parse('2026-10-27T00:00:00.000Z'),
    ...extra,
  })
  const walk = (limits: Partial<{ entries: number; depth: number }> = {}) =>
    walkFolders(roots, guard, { entries: 1000, depth: 32, deadline: Date.now() + 10_000, ...limits })
  return { base, root, store, privateDir, objects, guard, roots, walk, context }
}

describe('walking session folders', () => {
  it('lists regular files in name order and leaves out ignored names, symlinks and protected paths', async () => {
    const f = await fixture()
    for (const directory of ['node_modules', '.git', 'dist', 'src/nested']) await mkdir(join(f.root, directory), { recursive: true })
    await writeFile(join(f.root, 'node_modules', 'x.js'), 'dependency')
    await writeFile(join(f.root, '.git', 'config'), '[core]')
    await writeFile(join(f.root, 'dist', 'out.js'), 'built')
    await writeFile(join(f.root, 'src', 'nested', 'b.ts'), 'b')
    await writeFile(join(f.root, 'src', 'a.ts'), 'a')
    await writeFile(join(f.root, 'note.tmp'), 'temporary')
    await writeFile(join(f.root, '.env'), 'TOKEN=1')
    await writeFile(join(f.privateDir, 'hidden.txt'), 'private')
    await writeFile(join(f.base, 'outside.txt'), 'outside')
    await symlink(join(f.base, 'outside.txt'), join(f.root, 'link.txt'))
    const walk = await f.walk()
    expect([...walk.files.values()].map(file => file.path).toSorted()).toEqual(['.env', 'src/a.ts', 'src/nested/b.ts'])
    expect(walk.complete.has('main')).toBe(true)
  })

  it('keeps at most its limit of file-system calls in flight, and gives each result to its own caller', async () => {
    const throttle = new FsThrottle(3)
    let active = 0,
      most = 0
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        throttle
          .run(async () => {
            most = Math.max(most, ++active)
            await new Promise(resolve => setTimeout(resolve, index % 3))
            active--
            if (index === 7) throw new Error('failed')
            return index
          })
          .catch(() => -1),
      ),
    )
    expect(most).toBe(3)
    expect(results).toEqual(Array.from({ length: 20 }, (_, index) => (index === 7 ? -1 : index)))
    // A failed task gives its place back too.
    expect(await throttle.run(async () => 'after')).toBe('after')
  })

  it('lists every file of a directory wider than the walk keeps in flight', async () => {
    const f = await fixture()
    const names = Array.from({ length: 150 }, (_, index) => `f${String(index).padStart(3, '0')}.txt`)
    for (const name of names) await writeFile(join(f.root, name), name)
    const walk = await f.walk()
    expect([...walk.files.values()].map(file => file.path).toSorted()).toEqual(names)
    expect(walk.complete.has('main')).toBe(true)
  })

  it('stops at its entry limit and says the folder was not walked to the end', async () => {
    const f = await fixture()
    for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(f.root, `${name}.txt`), name)
    const walk = await f.walk({ entries: 2 })
    expect(walk.complete.has('main')).toBe(false)
  })

  it('takes directories in name order even while it reads the next ones ahead, and stops where that order reaches its limit', async () => {
    const f = await fixture()
    await mkdir(join(f.root, '.git'))
    await writeFile(join(f.root, '.gitignore'), 'b/f2.txt\nd/\n')
    // Twelve folders, more than are read ahead, each with three files; `b/f2.txt` and all of `d` are ignored.
    const folders = 'abcdefghijkl'.split('')
    for (const folder of folders) {
      await mkdir(join(f.root, folder, 'deep'), { recursive: true })
      for (const name of ['f1.txt', 'f2.txt', 'f3.txt']) await writeFile(join(f.root, folder, name), name)
      await writeFile(join(f.root, folder, 'deep', 'z.txt'), 'z')
    }
    const walk = (entries: number) =>
      walkFolders(f.roots, f.guard, { entries, depth: 32, deadline: Date.now() + 10_000 }, { honourGitignore: true })
    // Depth first in name order; within a folder, the order the walk records its files in.
    const order = (folder: string) => [
      `${folder}/f3.txt`,
      ...(folder === 'b' ? [] : [`${folder}/f2.txt`]),
      `${folder}/f1.txt`,
      `${folder}/deep/z.txt`,
    ]
    const whole = await walk(1000)
    expect([...whole.files.values()].map(file => file.path)).toEqual(['.gitignore', ...folders.filter(name => name !== 'd').flatMap(order)])
    expect(whole.complete.has('main')).toBe(true)
    // The root holds 15 entries (`.git`, `.gitignore`, `private` and the twelve folders), each folder 4 and each `deep` 1:
    // reading `c` goes one past the limit, though `c` and the folders after it may already have been read.
    const cut = await walk(15 + 5 + 5 + 3)
    expect([...cut.files.values()].map(file => file.path)).toEqual(['.gitignore', ...order('a'), ...order('b')])
    expect(cut.complete.has('main')).toBe(false)
  })

  it('walks more folders than it asks for at once, each with its own behind it', async () => {
    const f = await fixture()
    const names = Array.from({ length: 90 }, (_, index) => `f${String(index).padStart(2, '0')}`)
    for (const name of names) {
      await mkdir(join(f.root, name, 'x', 'y'), { recursive: true })
      await mkdir(join(f.root, name, 'z'))
      for (const path of ['1', 'x/2', 'x/y/3', 'z/4']) await writeFile(join(f.root, name, path), '')
    }
    const walk = await f.walk()
    expect([...walk.files.values()].map(file => file.path)).toEqual(
      names.flatMap(name => ['1', 'x/2', 'x/y/3', 'z/4'].map(path => `${name}/${path}`)),
    )
    expect(walk.complete.has('main')).toBe(true)
  })

  it('leaves out a protected path by its name alone when it came after the walk read which there are', async () => {
    const f = await fixture()
    await mkdir(join(f.root, 'src'))
    const guard = await ProtectedIndex.of([join(f.root, 'src', 'later.txt'), join(f.root, 'later')])
    await mkdir(join(f.root, 'later'))
    for (const path of ['src/later.txt', 'src/other.txt', 'later/a.txt', 'later.txt']) await writeFile(join(f.root, path), '')
    const walk = await walkFolders(f.roots, guard, { entries: 1000, depth: 32, deadline: Date.now() + 10_000 })
    expect([...walk.files.values()].map(file => file.path)).toEqual(['later.txt', 'src/other.txt'])
  })

  it('records the rest when a folder cannot be read or time is up, and says it is not the whole', async () => {
    const f = await fixture()
    await mkdir(join(f.root, 'closed'))
    await writeFile(join(f.root, 'a.txt'), 'a')
    await chmod(join(f.root, 'closed'), 0)
    cleanup.push(() => chmod(join(f.root, 'closed'), 0o700))
    const walk = await f.walk()
    expect([...walk.files.values()].map(file => file.path)).toEqual(['a.txt'])
    expect(walk.complete.has('main')).toBe(process.getuid?.() === 0)
    const late = await walkFolders(f.roots, f.guard, { entries: 1000, depth: 32, deadline: Date.now() - 1 })
    expect([late.files.size, late.complete.size]).toEqual([0, 0])
  })

  it('prunes dependency stores and build checkouts before they can consume the walk budget', async () => {
    const f = await fixture()
    const caches = ['.pnpm-store/v11', 'native/ios/.build/xcode-packages/checkouts/MermaidKit', 'native/ios/.derived-data', 'DerivedData']
    for (const directory of caches) {
      await mkdir(join(f.root, directory), { recursive: true })
      await Promise.all(Array.from({ length: 20 }, (_, i) => writeFile(join(f.root, directory, `file-${i}`), 'generated')))
    }
    await mkdir(join(f.root, 'checkouts/MermaidKit'), { recursive: true })
    await writeFile(join(f.root, 'checkouts/MermaidKit/Diagram.swift'), 'source')
    const walk = await f.walk({ entries: 15 })
    expect([...walk.files.values()].map(file => file.path)).toEqual(['checkouts/MermaidKit/Diagram.swift'])
    expect(walk.complete.has('main')).toBe(true)
  })

  it('honours .gitignore inside Git repositories while keeping plain non-Git folders untouched', async () => {
    const f = await fixture()
    await writeFile(join(f.root, '.gitignore'), '/test-results/\n*.snap\n')
    await mkdir(join(f.root, 'test-results/shots'), { recursive: true })
    await writeFile(join(f.root, 'test-results/shots/a.png'), 'png')
    await writeFile(join(f.root, 'a.snap'), 'snap')
    await writeFile(join(f.root, 'keep.ts'), 'export {}\n')

    // Without .git, .gitignore does not hide files in a plain folder.
    const plain = await walkFolders(
      f.roots,
      f.guard,
      { entries: 1000, depth: 32, deadline: Date.now() + 10_000 },
      { honourGitignore: true },
    )
    expect([...plain.files.values()].map(file => file.path).toSorted()).toEqual([
      '.gitignore',
      'a.snap',
      'keep.ts',
      'test-results/shots/a.png',
    ])

    // Once .git exists, .gitignore prunes `/test-results/` and `*.snap`.
    await mkdir(join(f.root, '.git'))
    const repo = await walkFolders(f.roots, f.guard, { entries: 1000, depth: 32, deadline: Date.now() + 10_000 }, { honourGitignore: true })
    expect([...repo.files.values()].map(file => file.path).toSorted()).toEqual(['.gitignore', 'keep.ts'])
    expect(await repo.isGitIgnored('main', 'test-results/shots/a.png')).toBe(true)
    expect(await repo.isGitIgnored('main', 'keep.ts')).toBe(false)
  })
})

describe('capturing a record', () => {
  it('keeps both halves of a large first record, deduplicating content and isolating failed writes', async () => {
    const f = await fixture()
    const values = Array.from({ length: 1100 }, (_, i) => 'line ' + i)
    for (const value of values) writeFileSync(join(f.root, value + '.txt'), value)
    writeFileSync(join(f.root, 'copy.txt'), values[0]!)
    writeFileSync(join(f.root, '.env.local'), 'private')
    // Block one bucket after reading so the failure happens in the writer, not in the existence check.
    const read = () => writeFileSync(join(f.store, 'ff'), 'blocked')
    const keeps = vi.spyOn(f.objects, 'keepAll')
    const snapshot = await capture(f.roots, await f.walk({ entries: 1200 }), undefined, f.context({ read }))
    const batches = keeps.mock.calls
    expect(new Set(batches.map(([work]) => work)).size).toBe(2)
    expect(batches.flatMap(([, group]) => group)).toHaveLength(values.length)
    const entry = (name: string) => snapshot.files[fileKey('main', name)]!
    expect(entry('.env.local').kept).toBe('secret')
    expect(entry('copy.txt').hash).toBe(entry('line 0.txt').hash)
    const missing = batches.flatMap(([, group]) => group).filter(item => item.hash.startsWith('ff'))
    expect(missing.length).toBeGreaterThan(0)
    expect(Object.values(snapshot.files).filter(item => item.kept === 'skipped')).toHaveLength(missing.length)
    const files = (await f.objects.list()).objects
    expect(files.size).toBe(values.length - missing.length)
    for (const value of values) {
      const item = entry(value + '.txt')
      if (item.kept === 'skipped') continue
      expect(files.get(item.hash!)).toBe(value.length)
    }
    for (const prefix of ['1', 'a']) {
      const value = values.find(text => entry(text + '.txt').hash?.startsWith(prefix))!
      const stored = await f.objects.read(entry(value + '.txt').hash!, 1024)
      expect(Buffer.from(stored!).toString()).toBe(value)
    }
  })

  it('copies small files into private objects and reuses entries whose metadata is unchanged', async () => {
    const f = await fixture()
    await writeFile(join(f.root, 'a.txt'), 'alpha')
    const first = await capture(f.roots, await f.walk(), undefined, f.context())
    const entry = first.files[fileKey('main', 'a.txt')]!
    expect(entry).toMatchObject({ size: 5, kept: 'stored' })
    expect(await f.objects.read(entry.hash!, 1024).then(bytes => Buffer.from(bytes!).toString())).toBe('alpha')
    const objectInfo = await stat(f.objects.pathOf(entry.hash!))
    expect(objectInfo.mode & 0o777).toBe(0o600)
    // An unchanged file is not read again: removing its object does not change the reused entry.
    await f.objects.remove(entry.hash!, entry.size)
    await writeFile(join(f.root, 'b.txt'), 'beta')
    const second = await capture(f.roots, await f.walk(), first, f.context())
    expect(second.files[fileKey('main', 'a.txt')]).toBe(entry)
    expect(Object.keys(second.files)).toHaveLength(2)
  })

  it('is the record before it when nothing changed, went or came, and the walks reached as far', async () => {
    const f = await fixture()
    await writeFile(join(f.root, 'a.txt'), 'alpha')
    await writeFile(join(f.root, 'b.txt'), 'beta')
    const first = await capture(f.roots, await f.walk(), undefined, f.context())
    expect(await capture(f.roots, await f.walk(), first, f.context())).toBe(first)
    expect(compare(first, first)).toEqual({ changes: [], partial: false })
    const cut = await f.walk()
    cut.complete.clear()
    expect(await capture(f.roots, cut, first, f.context())).toEqual({ ...first, complete: [] })
    await rm(join(f.root, 'b.txt'))
    const second = await capture(f.roots, await f.walk(), first, f.context())
    expect(Object.keys(second.files)).toEqual([fileKey('main', 'a.txt')])
  })

  it('says when everything has been read: what changes then is not in the record', async () => {
    const f = await fixture()
    for (const name of ['a.txt', 'b.txt']) await writeFile(join(f.root, name), 'before')
    await writeFile(join(f.root, 'big.txt'), 'x'.repeat(100))
    const said: number[] = []
    const read = () => {
      said.push(1)
      for (const name of ['a.txt', 'b.txt', 'big.txt']) writeFileSync(join(f.root, name), 'after')
    }
    const first = await capture(f.roots, await f.walk(), undefined, f.context({ read }))
    const states = ['a.txt', 'b.txt', 'big.txt'].map(name => first.files[fileKey('main', name)]!)
    expect(states.map(({ size, kept }) => `${size} ${kept}`)).toEqual(['6 stored', '6 stored', '100 stored'])
    const { hash } = first.files[fileKey('main', 'a.txt')]!
    expect(Buffer.from((await f.objects.read(hash!, 1024))!).toString()).toBe('before')
    const second = await capture(f.roots, await f.walk(), first, f.context())
    expect(compare(first, second).changes.map(change => change.path)).toEqual(['a.txt', 'b.txt', 'big.txt'])
    await capture(f.roots, await f.walk(), second, f.context({ read: () => said.push(2) }))
    expect(said).toEqual([1, 2])
  })

  it('takes content several files hold once, and keeps none of them when it cannot be stored', async () => {
    const f = await fixture()
    for (const name of ['a.txt', 'b.txt']) await writeFile(join(f.root, name), 'same')
    await writeFile(join(f.root, 'c.txt'), 'other')
    const asked: number[] = []
    const room = async (size: number) => asked.push(size) > 0
    const first = await capture(f.roots, await f.walk(), undefined, f.context({ room }))
    expect(asked.toSorted()).toEqual([4, 5])
    expect(Object.values(first.files).map(file => file.kept)).toEqual(['stored', 'stored', 'stored'])
    const { hash } = first.files[fileKey('main', 'a.txt')]!
    await rm(join(f.store, hash!.slice(0, 2)), { recursive: true })
    await writeFile(join(f.store, hash!.slice(0, 2)), 'a file where the folder was')
    const second = await capture(f.roots, await f.walk(), undefined, f.context())
    expect(['a.txt', 'b.txt', 'c.txt'].map(name => second.files[fileKey('main', name)]!.kept)).toEqual(['skipped', 'skipped', 'stored'])
  })

  it('never reads a secret-looking name, keeps a secret by content out of the objects, and records why', async () => {
    const f = await fixture()
    await writeFile(join(f.root, '.env.local'), 'API_TOKEN=value')
    await writeFile(join(f.root, 'key.txt'), ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '))
    const record = await capture(f.roots, await f.walk(), undefined, f.context())
    expect(record.files[fileKey('main', '.env.local')]).toMatchObject({ kept: 'secret' })
    expect(record.files[fileKey('main', '.env.local')]!.hash).toBeUndefined()
    expect(record.files[fileKey('main', 'key.txt')]).toMatchObject({ kept: 'secret' })
    expect((await f.objects.list()).objects.size).toBe(0)
  })

  it('clones larger files on the same volume, refuses a clone whose bytes differ, and keeps no leftovers', async () => {
    const big = 'x'.repeat(100)
    const honest = await fixture()
    await writeFile(join(honest.root, 'big.txt'), big)
    expect((await capture(honest.roots, await honest.walk(), undefined, honest.context())).files[fileKey('main', 'big.txt')]).toMatchObject(
      {
        kept: 'stored',
      },
    )
    const swapped = await fixture({ clone: async (_source, target) => writeFile(target, 'y'.repeat(100)) })
    await writeFile(join(swapped.root, 'big.txt'), big)
    const record = await capture(swapped.roots, await swapped.walk(), undefined, swapped.context())
    expect(record.files[fileKey('main', 'big.txt')]).toMatchObject({ kept: 'large' })
    const listed = await swapped.objects.list()
    expect([listed.objects.size, listed.leftovers.length]).toEqual([0, 0])
  })

  it('marks larger files on another volume, past the clone limit or past the project cap as not kept', async () => {
    const f = await fixture()
    await writeFile(join(f.root, 'big.txt'), 'x'.repeat(100))
    await writeFile(join(f.root, 'huge.txt'), 'x'.repeat(2000))
    await writeFile(join(f.root, 'small.txt'), 'small')
    const elsewhere = await capture(f.roots, await f.walk(), undefined, f.context({ storeDev: -1n, room: async () => false }))
    expect(elsewhere.files[fileKey('main', 'big.txt')]).toMatchObject({ kept: 'large' })
    expect(elsewhere.files[fileKey('main', 'huge.txt')]).toMatchObject({ kept: 'large' })
    expect(elsewhere.files[fileKey('main', 'small.txt')]).toMatchObject({ kept: 'cap' })
  })

  it('removes a damaged object when it is read, so a later capture stores it again', async () => {
    const f = await fixture()
    const hash = await f.objects.putBytes(Buffer.from('content'))
    await writeFile(f.objects.pathOf(hash), 'tampered')
    expect(await f.objects.read(hash, 1024)).toBeUndefined()
    expect((await f.objects.list()).objects.has(hash)).toBe(false)
  })
})

describe('comparing records', () => {
  const manifest = (files: Manifest['files'], complete = ['main']): Manifest => ({
    capturedAt: '2026-10-27T00:00:00.000Z',
    folders: [{ id: 'main', path: '/p' }],
    complete,
    files,
  })
  const entry = (hash: string, sig = '1:1:1:1:1') => ({ size: 1, mode: 0o644, hash: hash.repeat(64), kept: 'stored' as const, sig })

  it('finds additions, modifications and deletions, ignoring a touch that kept the content', () => {
    const before = manifest({
      [fileKey('main', 'same')]: entry('a'),
      [fileKey('main', 'touched')]: entry('b'),
      [fileKey('main', 'gone')]: entry('c'),
      [fileKey('main', 'edited')]: entry('d'),
    })
    const after = manifest({
      [fileKey('main', 'same')]: entry('a'),
      [fileKey('main', 'touched')]: entry('b', '2:2:2:2:2'),
      [fileKey('main', 'edited')]: entry('e'),
      [fileKey('main', 'new')]: entry('f'),
    })
    const { changes, partial } = compare(before, after)
    expect(partial).toBe(false)
    expect(changes.map(change => [change.path, Boolean(change.before), Boolean(change.after)])).toEqual([
      ['edited', true, true],
      ['gone', true, false],
      ['new', false, true],
    ])
  })

  it('does not call a file deleted or added when that side was not walked to the end', () => {
    const before = manifest({ [fileKey('main', 'kept')]: entry('a') })
    const after = manifest({ [fileKey('main', 'new')]: entry('b') }, [])
    expect(compare(before, after)).toEqual({ changes: [{ root: 'main', path: 'new', after: expect.any(Object) }], partial: true })
    expect(compare(manifest({}, []), manifest({ [fileKey('main', 'new')]: entry('b') })).changes).toEqual([])
  })
})

const HEAD: Manifest = { capturedAt: '2026-10-27T00:00:00.000Z', folders: [{ id: 'main', path: '/p' }], complete: ['main'], files: {} }
const TURN: TurnRecord = {
  turnId: 'run-1',
  startedAt: '2026-10-27T00:00:00.000Z',
  state: 'running',
  attributed: false,
  between: [],
  changes: [],
  receipts: [],
}

describe('session records on disk', () => {
  it('round-trips, ignores damaged or foreign files, and refuses a store directory that is a symlink', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'latch-changes-records-')))
    cleanup.push(() => rm(base, { recursive: true, force: true }))
    const directory = join(base, 'session')
    await privateDirectory(directory)
    expect((await stat(directory)).mode & 0o777).toBe(0o700)
    const files = new SessionFiles(directory, 'session-1', 'project-1')
    await files.write({ head: HEAD, turns: [TURN], edits: [] })
    expect(await files.read()).toEqual({ head: HEAD, turns: [TURN], edits: [] })
    expect((await stat(join(directory, 'turns.json'))).mode & 0o777).toBe(0o600)
    expect(await new SessionFiles(directory, 'session-2', 'project-1').read()).toEqual({ turns: [], edits: [] })
    expect(await SessionFiles.scan(directory)).toMatchObject({ sessionId: 'session-1', projectId: 'project-1' })
    await writeFile(join(directory, 'turns.json'), '{"v":1,')
    expect(await files.read()).toEqual({ head: HEAD, turns: [], edits: [] })
    await mkdir(join(base, 'real'))
    await symlink(join(base, 'real'), join(base, 'linked'))
    await expect(privateDirectory(join(base, 'linked'))).rejects.toMatchObject({ code: 'changes-store-insecure' })
    expect(await readdir(join(base, 'real'))).toEqual([])
    expect(await readFile(join(directory, 'head.json'), 'utf8')).toContain('"session-1"')
  })

  it('writes the record of the files once, and again after a write that failed', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'latch-changes-records-')))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const headPath = join(directory, 'head.json'),
      turnsPath = join(directory, 'turns.json')
    const files = new SessionFiles(directory, 'session-1', 'project-1')
    await files.write({ head: HEAD, turns: [], edits: [] })
    const first = await stat(headPath, { bigint: true })
    await files.write({ head: HEAD, turns: [TURN], edits: [] })
    expect((await stat(headPath, { bigint: true })).ino).toBe(first.ino)
    // The same when the record was read, not written, by this process.
    const reopened = new SessionFiles(directory, 'session-1', 'project-1')
    const { head } = await reopened.read()
    await reopened.write({ head: head!, turns: [], edits: [] })
    expect((await stat(headPath, { bigint: true })).ino).toBe(first.ino)
    // A write that fails at the second file has put the first in place, or not: the next one writes both.
    await rm(turnsPath)
    await mkdir(turnsPath)
    const next = { ...HEAD, complete: [] }
    await expect(files.write({ head: next, turns: [], edits: [] })).rejects.toThrow()
    await rm(turnsPath, { recursive: true })
    await rm(headPath, { force: true })
    await files.write({ head: next, turns: [TURN], edits: [] })
    expect(await files.read()).toEqual({ head: next, turns: [TURN], edits: [] })
    await files.write({ turns: [], edits: [] })
    expect(existsSync(headPath)).toBe(false)
    expect((await readdir(directory)).toSorted()).toEqual(['turns.json'])
  })
})
