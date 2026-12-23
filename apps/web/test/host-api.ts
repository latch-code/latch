import { vi, type Mock } from 'vitest'
import type { HostApi } from '../src/core/api.ts'

export type FakeHostApi = HostApi & Mock<HostApi>

/**
 * A `HostApi` whose requests are a `vi.fn()`: pass it to a function that takes `api`, or make it the module's `pageApi`
 * so components reading `useApi()` use it:
 *
 *   vi.mock('../src/core/api.ts', async original => ({
 *     ...(await original<typeof import('../src/core/api.ts')>()),
 *     pageApi: (await import('./host-api.ts')).fakeHostApi(),
 *   }))
 *   const api = vi.mocked(pageApi)
 *
 * `hostId` makes it another computer's (`own` false, addresses under `/link/hosts/<hostId>/api/`).
 */
export function fakeHostApi(hostId: string | null = null): FakeHostApi {
  const base = hostId === null ? '/link/api/' : `/link/hosts/${hostId}/api/`
  return Object.assign(vi.fn(), {
    hostId,
    own: hostId === null,
    scope: hostId === null ? '' : `${hostId}:`,
    url: (path: string, options?: { download?: boolean }) =>
      `${base}${path.replace(/^\/+/u, '')}${hostId !== null && options?.download ? `${path.includes('?') ? '&' : '?'}latch-download=1` : ''}`,
    uploadAttachment: vi.fn(),
    uploadAgentAvatar: vi.fn(),
    fileBytes: vi.fn(),
  }) as unknown as FakeHostApi
}
