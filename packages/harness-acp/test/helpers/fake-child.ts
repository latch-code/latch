import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'

/** A readable end that only says what a test tells it to. */
class FakeOutput extends EventEmitter {
  destroyed = false
  destroy(): this {
    this.destroyed = true
    return this
  }
}

/**
 * A child process that exists only in memory, for the real `AgentProcess` to read and write: a test hands it the bytes
 * its stdout says, split as it likes, and ends it. It has no pid, so nothing is signalled and no watcher is started.
 * Nothing of the package's source is imported here: this file is loaded while `node:child_process` is being replaced.
 */
export class FakeChild extends EventEmitter {
  readonly pid = undefined
  /** Every line the Host wrote to the agent's stdin, parsed. */
  readonly written: Array<Record<string, unknown>> = []
  readonly stdout = new FakeOutput()
  readonly stderr = new FakeOutput()
  readonly stdin = new Writable({
    decodeStrings: false,
    write: (chunk: string, _encoding, done) => {
      for (const line of chunk.split('\n')) {
        const message: unknown = line ? JSON.parse(line) : undefined
        if (typeof message === 'object' && message !== null) this.written.push({ ...message })
      }
      done()
    },
  })

  /** What the agent writes to its stdout, handed to the reader at once. */
  say(chunk: Buffer): void {
    this.stdout.emit('data', chunk)
  }

  /** The process ends and its pipes close, as when an agent exits by itself. */
  end(code = 0): void {
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }

  kill(): boolean {
    return true
  }
}

const started: FakeChild[] = []

/** Stands in for `spawn` of `node:child_process` (see `vi.mock` in the tests that use it). */
export function fakeSpawn(): ChildProcessWithoutNullStreams {
  const child = new FakeChild()
  started.push(child)
  return child as unknown as ChildProcessWithoutNullStreams
}

/** The child the last `spawn` returned. */
export function lastChild(): FakeChild {
  const child = started.at(-1)
  if (!child) throw new Error('nothing was spawned')
  return child
}

export function forgetChildren(): void {
  started.length = 0
}

/** `buffer` cut at the given offsets (any order, repeats and out-of-range values ignored). */
export function cut(buffer: Buffer, offsets: readonly number[]): Buffer[] {
  const points = [...new Set(offsets.map(offset => offset % (buffer.length + 1)))].filter(point => point > 0 && point < buffer.length)
  points.sort((a, b) => a - b)
  const chunks: Buffer[] = []
  let start = 0
  for (const point of [...points, buffer.length]) {
    if (point > start) chunks.push(buffer.subarray(start, point))
    start = point
  }
  return chunks
}
