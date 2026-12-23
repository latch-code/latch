// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppSnapshot } from '@latch-code/protocol'
import type { DeviceAccess } from '../src/core/permissions.ts'
import { fakeHostApi } from './host-api.ts'

const snapshot = {
  instanceId: 'host',
  hostName: 'Test Mac',
  host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
  device: { id: 'device-1', listener: 'unix', status: 'active', scopes: ['view', 'run'], dataScope: 'work' },
  tasks: [],
  approvals: [],
} as unknown as AppSnapshot

const access: DeviceAccess = {
  scopes: new Set(['view', 'run']),
  legacy: false,
  local: true,
  admin: false,
  device: snapshot.device,
}

let root: Root
let container: HTMLElement
let resetUsage: (() => void) | undefined

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  resetUsage?.()
  resetUsage = undefined
  vi.doUnmock('../src/usage/UsageSurfaceBody.tsx')
  vi.resetModules()
  vi.unstubAllGlobals()
})

async function loadUsageSurface() {
  const [{ HostScope }, { openUsage, closeUsage }, { UsageSurface }] = await Promise.all([
    import('../src/core/hostScope.tsx'),
    import('../src/usage/surface.ts'),
    import('../src/usage/UsageSurface.tsx'),
  ])
  resetUsage = closeUsage
  return { HostScope, openUsage, UsageSurface }
}

it('renders the desktop modal immediately without an intermediate chunk-load spinner and closes cleanly', async () => {
  const { HostScope, openUsage, UsageSurface } = await loadUsageSurface()
  const api = fakeHostApi()
  api.mockResolvedValue({ rows: [] } as never)
  act(() => openUsage(api, { view: 'limits' }))
  await act(async () => {
    root.render(
      createElement(HostScope, {
        api,
        children: createElement(UsageSurface, { snapshot, access, offline: false, phone: false }),
      }),
    )
  })

  const dialog = container.querySelector<HTMLDialogElement>('dialog.usage-surface.ui-modal-dialog')
  expect(dialog).not.toBeNull()
  expect(dialog?.querySelector('.ui-modal-header h2')?.textContent).toBe('额度与用量')
  expect(dialog?.querySelector('.usage-surface-fallback')).toBeNull()
  expect(dialog?.querySelector('.ui-modal-body.usage-body')).not.toBeNull()

  const close = dialog?.querySelector<HTMLButtonElement>('.ui-modal-header button[data-layer-close]')
  expect(close).not.toBeNull()
  await act(async () => {
    close?.click()
  })
  expect(container.querySelector('dialog.usage-surface')).toBeNull()
})

it('renders the phone bottom sheet immediately without an intermediate chunk-load spinner', async () => {
  const { HostScope, openUsage, UsageSurface } = await loadUsageSurface()
  const api = fakeHostApi()
  api.mockResolvedValue({ rows: [] } as never)
  act(() => openUsage(api, { view: 'limits' }))
  await act(async () => {
    root.render(
      createElement(HostScope, {
        api,
        children: createElement(UsageSurface, { snapshot, access, offline: false, phone: true }),
      }),
    )
  })

  const sheet = container.querySelector<HTMLDialogElement>('dialog.usage-surface.ui-sheet')
  expect(sheet).not.toBeNull()
  expect(sheet?.querySelector('.ui-sheet-grabber')).not.toBeNull()
  expect(sheet?.querySelector('.ui-sheet-title')?.textContent).toBe('额度与用量')
  expect(sheet?.querySelector('.ui-sheet-close')).not.toBeNull()
  expect(sheet?.querySelector('.usage-surface-fallback')).toBeNull()
  expect(sheet?.querySelector('.ui-modal-body.usage-body')).not.toBeNull()
})

it('closes the open usage surface immediately when view permission is revoked', async () => {
  const { HostScope, openUsage, UsageSurface } = await loadUsageSurface()
  const api = fakeHostApi()
  api.mockResolvedValue({ rows: [] } as never)
  act(() => openUsage(api, { view: 'limits' }))
  await act(async () => {
    root.render(
      createElement(HostScope, {
        api,
        children: createElement(UsageSurface, { snapshot, access, offline: false, phone: false }),
      }),
    )
  })
  expect(container.querySelector('dialog.usage-surface')).not.toBeNull()
  const revoked: DeviceAccess = { ...access, scopes: new Set() }
  await act(async () => {
    root.render(
      createElement(HostScope, {
        api,
        children: createElement(UsageSurface, { snapshot, access: revoked, offline: false, phone: false }),
      }),
    )
  })
  expect(container.querySelector('dialog.usage-surface')).toBeNull()
})
