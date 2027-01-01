import { afterAll, expect, vi } from 'vitest'
import { briefBlocking, onBlocking } from '@latch-code/core/node-kit'

const counted = vi.hoisted(() => ({ letGo: 0, atOnce: 0 }))

// The same routes with every session let go of as soon as nothing uses it: nothing may come out differently.
vi.mock('../../../packages/harness-acp/src/types.ts', async original => {
  const types = await original<{ resolveOptions(options?: object): unknown }>()
  return {
    ...types,
    resolveOptions: (options?: object) => types.resolveOptions({ rowMemory: { bytes: 0, graceMs: 0 }, ...options }),
  }
})
vi.mock('../../../packages/harness-acp/src/store.ts', async original => {
  const module = await original<{ createAcpStore(...options: unknown[]): { letGo(...given: unknown[]): boolean } }>()
  return {
    ...module,
    createAcpStore: (...options: unknown[]) => {
      const store = module.createAcpStore(...options)
      const { letGo } = store
      store.letGo = (...given) => {
        const done = letGo(...given)
        if (done) counted.letGo++
        return done
      }
      return store
    },
  }
})
const stop = onBlocking(({ label }) => void (label === 'store.load.now' && counted.atOnce++))
afterAll(() => {
  stop()
  expect(counted.letGo).toBeGreaterThan(0)
  expect(counted.atOnce + (briefBlocking().get('store.load.now')?.count ?? 0)).toBe(0)
})

await import('./history-import.test.ts')
await import('./restart-interrupt.test.ts')
await import('./session-accounts.test.ts')
