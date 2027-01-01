import { EventEmitter } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { ListingThread, Listings } from '../src/changes/listings.ts'
import { signature } from '../src/changes/walk.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})
async function folder() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'latch-listings-')))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  return base
}

/** A thread that answers nothing and never ends, as one that hangs in a call. */
class Hanging extends EventEmitter {
  ref() {}
  unref() {}
  postMessage() {}
  terminate = async () => 0
}
const threadOf = (create: () => unknown, idleMs?: number, hangsMs?: number) => new ListingThread(create as () => Worker, idleMs, hangsMs)

describe('listing directories in a thread', () => {
  it('gives the files and folders in name order with their metadata, and counts everything', async () => {
    const base = await folder()
    await mkdir(join(base, 'b'))
    await writeFile(join(base, 'c.txt'), 'c')
    await writeFile(join(base, 'A.txt'), 'a', { mode: 0o600 })
    await symlink(join(base, 'c.txt'), join(base, 'link'))
    const listings = new Listings(10)
    const listed = await listings.list(base)
    if (typeof listed === 'string') throw new Error(listed)
    expect(listed.names).toEqual(['A.txt', 'b', 'c.txt'])
    expect(listed.entries).toBe(4)
    const infos = await Promise.all(listed.names.map(name => lstat(join(base, name), { bigint: true })))
    expect(listed.sigs).toEqual(infos.map(signature))
    expect(listed.modes).toEqual(infos.map(info => Number(info.mode)))
    expect(await new Listings(3).list(base)).toEqual({ entries: 4, names: [], sigs: [], modes: [] })
  })

  it('tells a directory that has gone from one that cannot be read', async () => {
    const base = await folder()
    await mkdir(join(base, 'closed'))
    await writeFile(join(base, 'file'), '')
    await chmod(join(base, 'closed'), 0)
    cleanup.push(() => chmod(join(base, 'closed'), 0o700))
    const listings = new Listings(10)
    const answers = await Promise.all(['missing', 'file', 'closed'].map(name => listings.list(join(base, name))))
    expect(answers).toEqual(['gone', 'gone', process.getuid?.() === 0 ? { entries: 0, names: [], sigs: [], modes: [] } : 'unread'])
  })

  it('leaves what a closed walk asked for unread, and answers the others', async () => {
    const base = await folder()
    const [one, other] = [new Listings(10), new Listings(10)]
    const answers = Promise.all([one.list(base), other.list(base), one.list(base)])
    one.close()
    expect(await answers).toEqual(['unread', { entries: 0, names: [], sigs: [], modes: [] }, 'unread'])
    expect(await one.list(base)).toBe('unread')
  })

  it('leaves everything unread when its thread ends, and starts another for the next request', async () => {
    const base = await folder()
    let started = 0
    const thread = threadOf(() => {
      started++
      return new Worker(`require('node:worker_threads').parentPort.on('message', () => process.exit(1))`, { eval: true })
    })
    const ask = () => Promise.all([new Listings(10, thread).list(base), new Listings(10, thread).list(base)])
    expect(await ask()).toEqual(['unread', 'unread'])
    expect(await ask()).toEqual(['unread', 'unread'])
    expect(started).toBe(2)
  })

  it('gives up a thread that answers nobody, and starts no third beside two that hang', async () => {
    const base = await folder()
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
      const [late, other] = [new Listings(10, thread), new Listings(10, thread)]
      const answers = Promise.all([late.list(base), other.list(base)])
      await Promise.resolve()
      late.close()
      expect(await answers).toEqual(['unread', 'unread'])
      expect(started).toBe(expected)
    }
  })

  it('ends its thread after a while without a request', async () => {
    const ended: Array<Promise<unknown>> = []
    const thread = threadOf(() => {
      const worker = new Worker(
        `const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => parentPort.postMessage(['gone']))`,
        {
          eval: true,
        },
      )
      ended.push(new Promise(resolve => worker.once('exit', resolve)))
      return worker
    }, 1)
    expect(await new Listings(10, thread).list('/a')).toBe('gone')
    await ended[0]
    expect(await new Listings(10, thread).list('/a')).toBe('gone')
    expect(ended).toHaveLength(2)
    await ended[1]
  })
})
