import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { coalesceChanges } = require('../src/coalesce-changes.cjs') as {
  coalesceChanges(flush: (kind: string) => void, defer?: (run: () => void) => void): (kind?: string) => void
}

describe('one push for the changes of one turn', () => {
  it('flushes once after several changes, as a list change when any of them was one', async () => {
    const pushed: string[] = []
    const change = coalesceChanges(kind => pushed.push(kind))
    change('attention')
    change('attention')
    expect(pushed).toEqual([])
    await Promise.resolve()
    expect(pushed).toEqual(['attention'])

    change('attention')
    change()
    change('attention')
    await Promise.resolve()
    expect(pushed).toEqual(['attention', 'list'])
  })

  it('drops what a flush throws and goes on with the next change', async () => {
    const pushed: string[] = []
    let closed = true
    const change = coalesceChanges(kind => {
      if (closed) throw new Error('Object has been destroyed')
      pushed.push(kind)
    })
    change()
    await Promise.resolve()
    closed = false
    change('attention')
    await Promise.resolve()
    expect(pushed).toEqual(['attention'])
  })

  it('starts over after a flush, also when the flush itself reports a change', async () => {
    const pushed: string[] = []
    const runs: Array<() => void> = []
    const change = coalesceChanges(
      kind => {
        pushed.push(kind)
        if (pushed.length === 1) change('attention')
      },
      run => runs.push(run),
    )
    change('list')
    expect(runs).toHaveLength(1)
    runs.shift()!()
    expect(pushed).toEqual(['list'])
    // The change made during the flush has a flush of its own.
    expect(runs).toHaveLength(1)
    runs.shift()!()
    expect(pushed).toEqual(['list', 'attention'])
    expect(runs).toHaveLength(0)
  })
})
