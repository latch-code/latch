import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { beforeEach, expect, it, onTestFinished } from 'vitest'
import { nodeFs, writeFileAtomic, writeFilesAtomic, type AtomicWriteFs } from '@latch-code/core/node-kit'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'latch-atomic-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
})

/** The real file system, noting what is forced to disk and renamed, and failing where `fails` says so. */
function watched(fails: (step: string) => boolean = () => false) {
  const steps: string[] = []
  const step = (name: string, path: string) => {
    const said = `${name} ${basename(path)
      .replace(/-[0-9a-f-]{36}\.tmp$/u, '')
      .replace(/^\./u, '')}`
    steps.push(said)
    if (fails(said)) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
  }
  const fs: AtomicWriteFs = {
    async open(path, flags, mode) {
      const handle = await nodeFs.open(path, flags, mode)
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        step('sync', path)
        await sync()
      }
      return handle
    },
    async rename(from, to) {
      step('rename', to)
      await nodeFs.rename(from, to)
    },
  }
  return { fs, steps }
}

it('forces every content to disk before the first rename, and each folder once after the last', async () => {
  await mkdir(join(root, 'other'))
  const { fs, steps } = watched()
  await writeFilesAtomic(
    [
      { path: join(root, 'head'), data: 'one' },
      { path: join(root, 'turns'), data: Buffer.from('two') },
      { path: join(root, 'other', 'note'), data: 'three' },
    ],
    { fs },
  )
  expect(steps.slice(0, 3).toSorted()).toEqual(['sync head', 'sync note', 'sync turns'])
  expect(steps.slice(3)).toEqual(['rename head', 'rename turns', 'rename note', `sync ${basename(root)}`, 'sync other'])
  expect(await readFile(join(root, 'turns'), 'utf8')).toBe('two')
  expect((await stat(join(root, 'head'))).mode & 0o777).toBe(0o600)
})

it('leaves every file as it was, and nothing beside them, when one of the contents cannot be written', async () => {
  const files = ['one', 'two', 'three'].map(name => ({ path: join(root, name), data: `new ${name}` }))
  for (const { path } of files) await writeFile(path, 'old')
  await expect(
    writeFilesAtomic(
      files,
      watched(step => step === 'sync two'),
    ),
  ).rejects.toMatchObject({ code: 'ENOSPC' })
  expect((await readdir(root)).toSorted()).toEqual(['one', 'three', 'two'])
  for (const { path } of files) expect(await readFile(path, 'utf8')).toBe('old')
  // Between two renames the order says which are new.
  await expect(
    writeFilesAtomic(
      files,
      watched(step => step === 'rename two'),
    ),
  ).rejects.toMatchObject({ code: 'ENOSPC' })
  expect((await readdir(root)).toSorted()).toEqual(['one', 'three', 'two'])
  expect(await Promise.all(files.map(({ path }) => readFile(path, 'utf8')))).toEqual(['new one', 'old', 'old'])
})

it('forces nothing to disk where a loss costs nothing, and still replaces the file as a whole', async () => {
  const { fs, steps } = watched()
  const target = join(root, 'target')
  const path = join(root, 'link')
  await writeFile(target, 'kept')
  await symlink(target, path)
  await writeFileAtomic(path, 'new', { fs, durable: false })
  expect(steps).toEqual(['rename link'])
  expect(await readFile(path, 'utf8')).toBe('new')
  expect(await readFile(target, 'utf8')).toBe('kept')
  expect((await readdir(root)).toSorted()).toEqual(['link', 'target'])
})
