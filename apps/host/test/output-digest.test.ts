import { appendFileSync, renameSync } from 'node:fs'
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { signature } from '../src/changes/walk.ts'
import { hashObservedOutput } from '../src/files/output-digest.ts'
import { ProtectedPaths } from '../src/files/resolve.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const chunk = 1024 * 1024
async function observed() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-digest-')))
  roots.push(root)
  const path = join(root, 'report.html')
  const size = chunk * 2
  await writeFile(path, Buffer.alloc(size, 'a'))
  const version = signature(await lstat(path, { bigint: true }))
  return { root, path, size, version, guard: new ProtectedPaths([]) }
}

describe('versioned output digests', () => {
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
