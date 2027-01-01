// Lists directories in a thread of its own, with synchronous calls. Asked for from the loop, each file's `lstat` costs it
// a promise, a callback and a wait for one of libuv's few threads, at both ends of every turn and for every file.
import { Worker } from 'node:worker_threads'

export interface Listing {
  /** Everything in the directory is counted; one past the limit stands for all that exceed it. */
  entries: number
  /** Its regular files and folders in name order; none when it exceeds the limit. */
  names: string[]
  /** Each one's `signature()`: '' when it has gone since, '!' when it cannot be read. */
  sigs: string[]
  /** Each one's `st_mode`. */
  modes: number[]
}
/** `gone`: there is no such directory any more. `unread`: it could not be read, or not in time. */
export type Listed = Listing | 'gone' | 'unread'

// A constant ES module, independent of source and bundle paths. Paths reach it as message data, never as program text.
const PROGRAM = `
import { lstatSync, opendirSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
const list = (path, limit, closed) => {
  const names = [], sigs = [], modes = [];
  let entries = 0;
  try {
    const directory = opendirSync(path, { bufferSize: 256 });
    try {
      for (let entry; entries <= limit && !Atomics.load(closed, 0) && (entry = directory.readSync()); entries++)
        if (entry.isFile() || entry.isDirectory()) names.push(entry.name);
    } finally {
      directory.closeSync();
    }
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'gone' : 'unread';
  }
  if (entries > limit) return { entries, names: [], sigs, modes };
  for (const name of names.sort()) {
    if (Atomics.load(closed, 0)) return 'unread';
    let sig = '', mode = 0;
    try {
      const info = lstatSync(path + '/' + name, { bigint: true, throwIfNoEntry: false });
      if (info) {
        sig = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
        mode = Number(info.mode);
      }
    } catch {
      sig = '!';
    }
    sigs.push(sig);
    modes.push(mode);
  }
  return { entries, names, sigs, modes };
};
parentPort.on('message', ({ paths, limit, closed }) => parentPort.postMessage(paths.map(path => list(path, limit, closed))));
`
const MODULE = new URL(`data:text/javascript;base64,${Buffer.from(PROGRAM).toString('base64')}`)
const start = () =>
  new Worker(MODULE, {
    name: 'latch-listings',
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 1 },
  })

/** Directories one message asks for. Other walks' messages take their turn in between. */
const BATCH = 16
/** Threads that may hang in a call at once, as on a volume that went away; past it nothing is listed until one returns. */
const HANGING = 2

interface Batch {
  walk: Listings
  paths: string[]
  settle: Array<(listed: Listed) => void>
}
const unread = (batches: readonly Batch[]) => {
  for (const batch of batches) for (const settle of batch.settle) settle('unread')
}

/** The one thread all walks share. It starts with the first request and ends after `idleMs` without one. */
export class ListingThread {
  private worker: Worker | undefined
  private waiting: Batch[] = []
  /** Sent and not answered yet; the thread answers in this order. */
  private sent: Batch[] = []
  private heard = 0
  private readonly hanging = new Set<Worker>()
  private idle: NodeJS.Timeout | undefined

  constructor(
    private readonly create: () => Worker = start,
    private readonly idleMs = 5 * 60_000,
    private readonly hangsMs = 5_000,
  ) {}

  ask(walk: Listings, path: string, settle: (listed: Listed) => void): void {
    if (!this.waiting.length) queueMicrotask(() => this.send())
    let batch = this.waiting.at(-1)
    if (batch?.walk !== walk || batch.paths.length === BATCH) this.waiting.push((batch = { walk, paths: [], settle: [] }))
    batch.paths.push(path)
    batch.settle.push(settle)
  }

  /** Answers what a closed walk still waits for, and replaces a thread that has answered nobody for `hangsMs`. */
  drop(walk: Listings): void {
    unread([...this.waiting, ...this.sent].filter(batch => batch.walk === walk))
    const { worker } = this
    if (!worker || !this.sent.length || performance.now() - this.heard < this.hangsMs) return
    this.hanging.add(worker)
    worker.unref()
    this.end(worker)
    unread(this.sent.splice(0))
  }

  /** What is asked for from here on goes to a new thread. */
  private end(worker: Worker): void {
    this.worker = undefined
    void worker.terminate()
  }

  private send(): void {
    const batches = this.waiting.splice(0)
    const worker = this.running()
    if (!worker) return unread(batches)
    if (!this.sent.length) {
      this.heard = performance.now()
      clearTimeout(this.idle)
      worker.ref()
    }
    for (const batch of batches) {
      this.sent.push(batch)
      worker.postMessage({ paths: batch.paths, limit: batch.walk.limit, closed: batch.walk.closed })
    }
  }

  private running(): Worker | undefined {
    if (this.worker || this.hanging.size >= HANGING) return this.worker
    let worker: Worker
    try {
      worker = this.create()
    } catch {
      return undefined
    }
    worker.on('message', (answers: Listed[]) => {
      if (worker !== this.worker) return
      this.heard = performance.now()
      this.sent.shift()?.settle.forEach((settle, index) => settle(answers[index] ?? 'unread'))
      if (this.sent.length) return
      worker.unref()
      this.idle = setTimeout(() => this.end(worker), this.idleMs).unref()
    })
    // Every way it ends comes to `exit`.
    worker.on('error', () => {})
    worker.on('exit', () => {
      this.hanging.delete(worker)
      if (worker !== this.worker) return
      this.worker = undefined
      unread(this.sent.splice(0))
    })
    return (this.worker = worker)
  }
}
const shared = new ListingThread()

/** One walk's listings, of directories with at most `limit` entries. Once closed it lists nothing more. */
export class Listings {
  /** 1 once closed, which the thread sees in the middle of a directory. */
  readonly closed = new Int32Array(new SharedArrayBuffer(4))

  constructor(
    readonly limit: number,
    private readonly thread = shared,
  ) {}

  list(path: string): Promise<Listed> {
    if (this.closed[0]) return Promise.resolve('unread')
    return new Promise(settle => this.thread.ask(this, path, settle))
  }

  close(): void {
    if (this.closed[0]) return
    Atomics.store(this.closed, 0, 1)
    this.thread.drop(this)
  }
}
