import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { ObjectStore } from '../src/changes/objects.ts'
import { ownListing, ProtectedIndex, signature } from '../src/changes/walk.ts'
import { FileThread, FileWork } from '../src/files/file-thread.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})
async function folder() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'latch-file-thread-')))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  return base
}
function workOn(thread?: FileThread) {
  const work = new FileWork(Date.now() + 10_000, thread)
  cleanup.push(async () => work.close())
  return work
}

/** A thread that answers nothing and never ends, as one that hangs in a call. */
class Hanging extends EventEmitter {
  ref() {}
  unref() {}
  postMessage() {}
  terminate = async () => 0
}
const threadOf = (create: () => unknown, idleMs?: number, hangsMs?: number) => new FileThread(create as () => Worker, idleMs, hangsMs)
const NOTHING = { id: expect.any(String), entries: 0, names: [], sigs: [], modes: [] }

describe('listing directories', () => {
  it('gives the files and folders in name order with their metadata, and counts everything', async () => {
    const base = await folder()
    await mkdir(join(base, 'b'))
    await writeFile(join(base, 'c.txt'), 'c')
    await writeFile(join(base, 'A.txt'), 'a', { mode: 0o600 })
    await symlink(join(base, 'c.txt'), join(base, 'link'))
    const listed = await workOn().list(base, 10)
    if (!listed || listed === 'gone') throw new Error('unread')
    expect(listed.names).toEqual(['A.txt', 'b', 'c.txt'])
    expect(listed.entries).toBe(4)
    const infos = await Promise.all(listed.names.map(name => lstat(join(base, name), { bigint: true })))
    expect(listed.sigs).toEqual(infos.map(signature))
    expect(listed.modes).toEqual(infos.map(info => Number(info.mode)))
    const own = await lstat(base, { bigint: true })
    expect(listed.id).toBe(`${own.dev}:${own.ino}`)
    // One entry more than it may have: nothing, or those found until then.
    expect(await workOn().list(base, 3)).toEqual({ ...NOTHING, id: listed.id, entries: 4 })
    const part = await workOn().list(base, 3, true)
    if (!part || part === 'gone') throw new Error('unread')
    expect(part.entries).toBe(4)
    expect(listed.names.filter(name => part.names.includes(name))).toEqual(part.names)
    expect(part.names.length).toBe(part.sigs.length)
    // The link may be among the first three.
    expect([2, 3]).toContain(part.names.length)
  })

  it('takes another directory at the same path, unless a link leads to it or it is protected', async () => {
    const base = await folder()
    for (const path of ['project/sub', 'elsewhere/sub']) {
      await mkdir(join(base, path), { recursive: true })
      await writeFile(join(base, path, 'a.txt'), path)
    }
    const path = join(base, 'project/sub')
    const guard = await ProtectedIndex.of([join(base, 'private')])
    const before = await workOn().list(path, 10)
    if (!before || before === 'gone') throw new Error('unread')
    const look = async (index = guard) => ownListing(await workOn().list(path, 10), before.id, path, index)
    expect(await look()).toEqual(before)
    // Kept, so that its number is not given to the next one.
    await rename(path, join(base, 'moved'))
    await mkdir(path)
    expect(await look()).toEqual({ ...NOTHING, id: expect.not.stringMatching(`^${before.id}$`) })
    expect(await look(await ProtectedIndex.of([path]))).toBe('gone')
    await rm(path, { recursive: true })
    await symlink(join(base, 'elsewhere/sub'), path)
    expect(await look()).toBe('gone')
    await rm(path)
    await rename(join(base, 'project'), join(base, 'old'))
    await symlink(join(base, 'elsewhere'), join(base, 'project'))
    expect(await look()).toBe('gone')
  })

  it('tells a directory that has gone from one that cannot be read', async () => {
    const base = await folder()
    await mkdir(join(base, 'closed'))
    await writeFile(join(base, 'file'), '')
    await chmod(join(base, 'closed'), 0)
    cleanup.push(() => chmod(join(base, 'closed'), 0o700))
    const work = workOn()
    const answers = await Promise.all(['missing', 'file', 'closed'].map(name => work.list(join(base, name), 10)))
    expect(answers).toEqual(['gone', 'gone', process.getuid?.() === 0 ? NOTHING : undefined])
  })
})

describe('reading and keeping small files', () => {
  async function store() {
    const base = await folder()
    await mkdir(join(base, 'objects'))
    return { base, objects: new ObjectStore(join(base, 'objects')) }
  }
  const idOf = async (path: string) => {
    const info = await lstat(path, { bigint: true })
    return `${info.dev}:${info.ino}`
  }
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

  it('reads a file with its hash, keeps its content under it, and afterwards gives only the hash', async () => {
    const { base, objects } = await store()
    const work = workOn()
    const [path, empty] = [join(base, 'a.txt'), join(base, 'empty')]
    await writeFile(path, 'alpha', { mode: 0o640 })
    await writeFile(empty, '')
    const files = await Promise.all([path, empty].map(async path => ({ path, id: await idOf(path) })))
    const [read, nothing] = await objects.readFiles(work, files, 100)
    const info = await lstat(path, { bigint: true })
    expect({ ...read, bytes: Buffer.from(read!.bytes!).toString() }).toEqual({
      sig: signature(info),
      size: 5,
      mode: 0o640,
      hash: sha256('alpha'),
      bytes: 'alpha',
    })
    expect(nothing).toMatchObject({ size: 0, hash: sha256('') })
    expect(await objects.bytes()).toBe(0)
    const contents = [read!, read!].map(({ hash, size }) => ({ hash, size, bytes: new Uint8Array(Buffer.from('alpha')) }))
    expect(await objects.keepAll(work, contents)).toEqual([true, true])
    // Two files with one content take its bytes once.
    expect(await objects.bytes()).toBe(5)
    expect(await readFile(objects.pathOf(sha256('alpha')), 'utf8')).toBe('alpha')
    expect((await lstat(objects.pathOf(sha256('alpha')))).mode & 0o777).toBe(0o600)
    expect(await objects.readFiles(work, files.slice(0, 1), 100)).toEqual([
      { sig: signature(info), size: 5, mode: 0o640, hash: sha256('alpha') },
    ])
    expect(await objects.list()).toEqual({ objects: new Map([[sha256('alpha'), 5]]), leftovers: [] })
  })

  it('does not read another file at the path, a link, a folder or more than it may', async () => {
    const { base, objects } = await store()
    const path = (name: string) => join(base, name)
    await writeFile(path('a.txt'), 'alpha')
    const id = await idOf(path('a.txt'))
    await writeFile(path('b.txt'), 'other')
    await rename(path('b.txt'), path('a.txt'))
    await writeFile(path('big.txt'), 'x'.repeat(101))
    await symlink(path('big.txt'), path('link'))
    const files = [
      { path: path('a.txt'), id },
      { path: path('big.txt'), id: await idOf(path('big.txt')) },
      { path: path('link'), id: await idOf(path('big.txt')) },
      { path: path('objects'), id: await idOf(path('objects')) },
      { path: path('missing'), id },
    ]
    expect(await objects.readFiles(workOn(), files, 100)).toEqual(files.map(() => undefined))
  })

  it('says which content it could not keep, and writes one anew that a stopped write left incomplete', async () => {
    const { base, objects } = await store()
    const contents = ['one', 'two', 'six'].map(text => ({ hash: sha256(text), size: 3, bytes: new Uint8Array(Buffer.from(text)) }))
    const [blocked, , incomplete] = contents.map(({ hash }) => hash)
    // A file stands where the folder for the first content would be.
    await writeFile(join(base, 'objects', blocked!.slice(0, 2)), '')
    await mkdir(join(base, 'objects', incomplete!.slice(0, 2)))
    await writeFile(objects.pathOf(incomplete!), 'si')
    expect(await objects.bytes()).toBe(2)
    expect(await objects.keepAll(workOn(), contents)).toEqual([false, true, true])
    expect(await readFile(objects.pathOf(incomplete!), 'utf8')).toBe('six')
    expect((await objects.list()).objects).toEqual(new Map(contents.slice(1).map(({ hash, size }) => [hash, size])))
  })
})

describe('the thread', () => {
  it('leaves what closed work asked for undone, and does the rest', async () => {
    const base = await folder()
    const [one, other] = [workOn(), workOn()]
    const answers = Promise.all([one.list(base, 10), other.list(base, 10), one.list(base, 10)])
    one.close()
    expect(await answers).toEqual([undefined, NOTHING, undefined])
    expect(await one.list(base, 10)).toBeUndefined()
  })

  it('stops at the time its work was given', async () => {
    const work = new FileWork(
      Date.now() + 5,
      threadOf(() => new Hanging()),
    )
    expect(await work.list('/a', 10)).toBeUndefined()
    expect(work.closed[0]).toBe(1)
  })

  it('leaves everything undone when it ends, and another does the next request', async () => {
    let started = 0
    const thread = threadOf(() => {
      started++
      return new Worker(`require('node:worker_threads').parentPort.on('message', () => process.exit(1))`, { eval: true })
    })
    const ask = () => Promise.all([workOn(thread).list('/a', 10), workOn(thread).list('/a', 10)])
    expect(await ask()).toEqual([undefined, undefined])
    expect(await ask()).toEqual([undefined, undefined])
    expect(started).toBe(2)
  })

  it('is given up when it answers nobody, and no third starts beside two that hang', async () => {
    let started = 0
    const thread = threadOf(
      () => {
        started++
        return new Hanging()
      },
      undefined,
      0,
    )
    for (const expected of [1, 2, 2]) {
      const [late, other] = [workOn(thread), workOn(thread)]
      const answers = Promise.all([late.list('/a', 10), other.list('/a', 10)])
      await Promise.resolve()
      late.close()
      expect(await answers).toEqual([undefined, undefined])
      expect(started).toBe(expected)
    }
  })

  it('ends after a while without a request', async () => {
    const ended: Array<Promise<unknown>> = []
    const thread = threadOf(() => {
      const worker = new Worker(
        `const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => parentPort.postMessage(['gone']))`,
        { eval: true },
      )
      ended.push(new Promise(resolve => worker.once('exit', resolve)))
      return worker
    }, 1)
    expect(await workOn(thread).list('/a', 10)).toBe('gone')
    await ended[0]
    expect(await workOn(thread).list('/a', 10)).toBe('gone')
    expect(ended).toHaveLength(2)
    await ended[1]
  })

  it('continues on the original thread when a bulk writer cannot start', async () => {
    let starts = 0
    const thread = threadOf(() => {
      if (++starts > 1) throw new Error('no spare worker')
      return new Worker(
        `const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => parentPort.postMessage(['gone']))`,
        { eval: true },
      )
    }, 100)
    const work = workOn(thread)
    expect(await work.list('/a', 10)).toBe('gone')
    expect(work.extraWriter()).toBeUndefined()
    expect(await work.list('/b', 10)).toBe('gone')
    expect(starts).toBe(2)
  })

  it('shares the deadline and two-thread limit with a bulk writer, including stuck work', async () => {
    let started = 0
    const thread = threadOf(
      () => {
        started++
        return new Hanging()
      },
      undefined,
      0,
    )
    const work = new FileWork(Date.now() + 100, thread)
    const first = work.list('/a', 10)
    await Promise.resolve()
    const extra = work.extraWriter()
    expect(extra).toBeDefined()
    const second = extra!.list('/b', 10)
    expect(await Promise.all([first, second])).toEqual([undefined, undefined])
    expect(extra!.closed[0]).toBe(1)
    expect(work.extraWriter()).toBeUndefined()
    expect(await workOn(thread).list('/c', 10)).toBeUndefined()
    expect(started).toBe(2)
  })
})
