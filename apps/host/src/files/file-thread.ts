// Does many small things to files in a thread of its own, with synchronous calls. Asked for from the loop, each call on
// a file costs it a promise, a callback and a wait for one of libuv's few threads: at both ends of every turn, for every
// file of a session's folders.
import { Worker } from 'node:worker_threads'

export interface Listing {
  /** The directory that was listed, as `dev:ino`. */
  id: string
  /** Everything in the directory is counted; one past the limit stands for all that exceed it. */
  entries: number
  /** Its regular files and folders in name order. Past the limit: none, or with `part` those found until then. */
  names: string[]
  /** Each one's `signature()`: '' when it has gone since, '!' when it cannot be read. */
  sigs: string[]
  /** Each one's `st_mode`. */
  modes: number[]
}
/** `gone`: there is no such directory any more. Undefined: it could not be read, or not in time. */
export type Listed = Listing | 'gone' | undefined

/** A file as it was read, and its content when the store holds none with this hash yet. */
export interface ReadFile {
  sig: string
  size: number
  /** Permission bits. */
  mode: number
  hash: string
  bytes?: Uint8Array<ArrayBuffer>
}

/** What the thread does: what it is given (`of`) and what it answers (`to`), or nothing for what it could not do. */
interface Jobs {
  list: { of: { path: string; limit: number; part?: boolean }; to: Listing | 'gone' }
  /** Reads the file `id` (`dev:ino`) at `path`, unless it is larger than `most` or changes meanwhile. */
  read: { of: { path: string; id: string; most: number; store: string }; to: ReadFile }
  /** Puts content into an `ObjectStore`'s directory. */
  keep: { of: { store: string; hash: string; bytes: Uint8Array<ArrayBuffer> }; to: 'added' | 'there' }
}

// A constant ES module, independent of source and bundle paths. Paths reach it as message data, never as program text.
const PROGRAM = `
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { hash as digest } from 'node:crypto';
import { dirname } from 'node:path';
import { parentPort } from 'node:worker_threads';
const signature = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
const pathOf = (store, hash) => store + '/' + hash.slice(0, 2) + '/' + hash;
const holds = (path, size) => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info !== undefined && info.isFile() && info.size === size;
};
const create = path => {
  try {
    return openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'ENOENT') mkdirSync(dirname(path), { mode: 0o700 });
    // Left there by a write that was stopped.
    else if (error.code === 'EEXIST') unlinkSync(path);
    else throw error;
    return openSync(path, 'wx', 0o600);
  }
};
const jobs = {
  list({ path, limit, part }, closed) {
    const names = [], sigs = [], modes = [];
    let entries = 0, id;
    try {
      const own = lstatSync(path, { bigint: true });
      id = own.dev + ':' + own.ino;
      const directory = opendirSync(path, { bufferSize: 256 });
      try {
        for (let entry; entries <= limit && !Atomics.load(closed, 0) && (entry = directory.readSync()); entries++)
          if (entries < limit && (entry.isFile() || entry.isDirectory())) names.push(entry.name);
      } finally {
        directory.closeSync();
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'gone';
      throw error;
    }
    if (entries > limit && !part) return { id, entries, names: [], sigs, modes };
    for (const name of names.sort()) {
      if (Atomics.load(closed, 0)) return undefined;
      let sig = '', mode = 0;
      try {
        const info = lstatSync(path + '/' + name, { bigint: true, throwIfNoEntry: false });
        if (info) {
          sig = signature(info);
          mode = Number(info.mode);
        }
      } catch {
        sig = '!';
      }
      sigs.push(sig);
      modes.push(mode);
    }
    return { id, entries, names, sigs, modes };
  },
  read({ path, id, most, store }) {
    // O_NONBLOCK: a FIFO swapped in since its directory was listed does not wait for a writer.
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(file, { bigint: true }), sig = signature(info), size = Number(info.size);
      if (!info.isFile() || info.dev + ':' + info.ino !== id || size > most) return undefined;
      // One byte more than expected shows a file that grew while being read.
      const buffer = Buffer.allocUnsafeSlow(size + 1);
      let length = 0;
      // Read one extra byte if available, but do not issue a separate EOF read for every stable file.
      do {
        const got = readSync(file, buffer, length, buffer.length - length, length);
        if (!got) break;
        length += got;
      } while (length < size);
      if (length !== size || signature(fstatSync(file, { bigint: true })) !== sig) return undefined;
      const bytes = buffer.subarray(0, size), hash = digest('sha256', bytes, 'hex');
      return { sig, size, mode: Number(info.mode & 0o777n), hash, ...(holds(pathOf(store, hash), size) ? {} : { bytes }) };
    } finally {
      closeSync(file);
    }
  },
  keep({ store, hash, bytes }) {
    const path = pathOf(store, hash);
    if (holds(path, bytes.length)) return 'there';
    // Written where it stays: a name of its own first and a rename cost more than twice the time. Whoever reads it
    // checks its size or its hash.
    const file = create(path);
    try {
      writeFileSync(file, bytes);
    } catch (error) {
      unlinkSync(path);
      throw error;
    } finally {
      closeSync(file);
    }
    return 'added';
  },
};
parentPort.on('message', ({ job, items, closed }) => {
  const answers = items.map(item => {
    try {
      return Atomics.load(closed, 0) ? undefined : jobs[job](item, closed);
    } catch {
      return undefined;
    }
  });
  parentPort.postMessage(answers, answers.flatMap(answer => (answer?.bytes ? [answer.bytes.buffer] : [])));
});
`
const MODULE = new URL(`data:text/javascript;base64,${Buffer.from(PROGRAM).toString('base64')}`)
const start = () =>
  new Worker(MODULE, {
    name: 'latch-files',
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 1 },
  })

/** Directories one message names. Others' messages take their turn in between. */
const DIRECTORIES = 16
/** Includes workers still stuck in a system call after termination was requested, as on a volume that went away. */
const MAX_WORKERS = 2

interface Sent {
  work: FileWork
  settle(answers: unknown[]): void
}

/** A shared thread starts with the first request and ends after `idleMs` without one. */
export class FileThread {
  private worker: Worker | undefined
  /** Not answered yet; the thread answers in this order. */
  private sent: Sent[] = []
  private heard = 0
  private writer?: FileThread
  private idle: NodeJS.Timeout | undefined

  constructor(
    private readonly create: () => Worker = start,
    private readonly idleMs = 5 * 60_000,
    private readonly hangsMs = 5_000,
    private readonly active = new Set<Worker>(),
  ) {}

  /** Large records can borrow one writer. If it cannot start, the caller keeps writing on the original thread. */
  extraWriter(): FileThread | undefined {
    if (!this.worker) return undefined
    const writer = (this.writer ??= new FileThread(this.create, 3_000, this.hangsMs, this.active))
    return writer.running() ? writer : undefined
  }

  /** Sends one message. The answers stand in the order of `items`; without a thread there are none. */
  run(work: FileWork, job: keyof Jobs, items: readonly unknown[], transfer: ArrayBuffer[]): Promise<unknown[]> {
    const worker = this.running()
    if (!worker) return Promise.resolve([])
    if (!this.sent.length) {
      this.heard = performance.now()
      clearTimeout(this.idle)
      worker.ref()
    }
    return new Promise(settle => {
      this.sent.push({ work, settle })
      worker.postMessage({ job, items, closed: work.closed }, transfer)
    })
  }

  /** Ends the waiting of closed work, and replaces a thread that has answered nobody for `hangsMs`. */
  drop(work: FileWork): void {
    for (const sent of this.sent) if (sent.work === work) sent.settle([])
    const { worker } = this
    if (!worker || !this.sent.length || performance.now() - this.heard < this.hangsMs) return
    worker.unref()
    this.end(worker)
    this.giveUp()
  }

  /** What is asked for from here on goes to a new thread. */
  private end(worker: Worker): void {
    if (this.worker !== worker) return
    this.worker = undefined
    void worker.terminate()
  }

  private giveUp(): void {
    for (const sent of this.sent.splice(0)) sent.settle([])
  }

  private running(): Worker | undefined {
    if (this.worker || this.active.size >= MAX_WORKERS) return this.worker
    let worker: Worker
    try {
      worker = this.create()
    } catch {
      return undefined
    }
    this.active.add(worker)
    worker.on('message', (answers: unknown[]) => {
      if (worker !== this.worker) return
      this.heard = performance.now()
      this.sent.shift()?.settle(answers)
      if (this.sent.length) return
      worker.unref()
      this.idle = setTimeout(() => this.end(worker), this.idleMs).unref()
    })
    // Every way it ends comes to `exit`.
    worker.on('error', () => {})
    worker.on('exit', () => {
      this.active.delete(worker)
      if (worker !== this.worker) return
      this.worker = undefined
      this.giveUp()
    })
    return (this.worker = worker)
  }
}
const shared = new FileThread()

/** What one walk, scan or record asks of the thread. From `until` (`Date.now()`) or its closing on, nothing more is done. */
export class FileWork {
  /** 1 once closed, which the thread sees in the middle of a directory. */
  readonly closed = new Int32Array(new SharedArrayBuffer(4))
  private readonly late: NodeJS.Timeout
  private readonly listings: Array<{ of: Jobs['list']['of']; settle: (listed: Listed) => void }> = []

  constructor(
    private readonly until: number,
    private readonly thread = shared,
  ) {
    this.late = setTimeout(() => this.close(), Math.max(0, until - Date.now())).unref()
  }

  extraWriter(): FileWork | undefined {
    if (this.closed[0] || Date.now() >= this.until) return undefined
    const writer = this.thread.extraWriter()
    return writer && new FileWork(this.until, writer)
  }

  /** One message's worth of work. What the thread could not do, or not in time, has no answer. */
  async run<Job extends keyof Jobs>(
    job: Job,
    items: ReadonlyArray<Jobs[Job]['of']>,
    transfer: ArrayBuffer[] = [],
  ): Promise<ReadonlyArray<Jobs[Job]['to'] | undefined>> {
    if (this.closed[0] || !items.length) return []
    return (await this.thread.run(this, job, items, transfer)) as Array<Jobs[Job]['to'] | undefined>
  }

  /** Lists a directory with at most `limit` entries, or the first of them with `part`. Those asked for in one go share their messages. */
  list(path: string, limit: number, part = false): Promise<Listed> {
    if (!this.listings.length) queueMicrotask(() => this.sendListings())
    return new Promise(settle => this.listings.push({ of: { path, limit, part }, settle }))
  }

  private sendListings(): void {
    const asked = this.listings.splice(0)
    for (let at = 0; at < asked.length; at += DIRECTORIES) {
      const batch = asked.slice(at, at + DIRECTORIES)
      const answers = this.run(
        'list',
        batch.map(item => item.of),
      )
      void answers.then(listed => batch.forEach((item, index) => item.settle(listed[index])))
    }
  }

  close(): void {
    if (this.closed[0]) return
    clearTimeout(this.late)
    Atomics.store(this.closed, 0, 1)
    this.thread.drop(this)
  }
}
