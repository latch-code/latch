import { afterAll, expect, vi } from 'vitest'
import type * as Types from '../src/types.ts'
import type * as Store from '../src/store.ts'

const counted = vi.hoisted(() => ({ letGo: 0 }))

// The same scenarios with every session let go of as soon as nothing uses it: nothing may come out differently.
vi.mock('../src/types.ts', async original => {
  const types = await original<typeof Types>()
  return {
    ...types,
    resolveOptions: (options?: Types.AcpAgentOptions) => types.resolveOptions({ rowMemory: { bytes: 0, graceMs: 0 }, ...options }),
  }
})
vi.mock('../src/store.ts', async original => {
  const module = await original<typeof Store>()
  return {
    ...module,
    createAcpStore: (...options: Parameters<typeof Store.createAcpStore>) => {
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
afterAll(() => expect(counted.letGo).toBeGreaterThan(0))

await import('./acp.test.ts')
await import('./acp-recovery.test.ts')
await import('./batching.test.ts')
await import('./account-switch.test.ts')
await import('./history.test.ts')
await import('./own-work.test.ts')
