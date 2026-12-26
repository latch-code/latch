import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginPackageBundle, PluginPackageDetail } from '@latch-code/protocol'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) await host.close()
})

const bundle: PluginPackageBundle = {
  manifest: {
    formatVersion: 2,
    id: 'ssh-options',
    name: 'SSH options',
    description: '',
    version: '1.0.0',
    host: ['lib/host.mjs'],
    apps: [
      {
        id: 'options',
        title: 'Options',
        placement: 'settings',
        entry: 'src/options.js',
        dataVersion: 1,
        capabilities: { 'plugin.methods': ['status', 'test', 'save'] },
      },
    ],
  },
  files: [
    { path: 'src/options.js', content: 'export default function Page() { return null }' },
    {
      path: 'lib/host.mjs',
      content: `
      export default {
        activate(context) {
          let writes = 0
          context.registerMethod({ name: 'status', access: 'view', run: () => writes })
          context.registerMethod({ name: 'test', access: 'run', run: () => ++writes })
          context.registerMethod({ name: 'save', run: () => ++writes })
        },
      }
    `,
    },
  ],
}

async function fixture() {
  const t = await startTestHost({ headless: true })
  hosts.push(t)
  const device = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all' })
  const headers = { 'x-latch-ssh-device-id': device.id }
  const ssh = (path: string, body?: unknown, gesture = false) =>
    t.raw('unix', 'api/cli/ssh/' + path, {
      headers: { ...headers, ...(gesture ? { 'x-latch-ssh-gesture': '1' } : {}) },
      ...(body ? { method: 'POST', body } : {}),
    })
  const create = async () => {
    const response = await ssh('plugin-packages', { bundle, requestId: randomUUID() })
    expect(response.status).toBe(201)
    return ((await response.json()) as { package: PluginPackageDetail }).package
  }
  return { t, device, headers, ssh, create }
}

describe('device-bound SSH plugin administration', () => {
  it('restricts the extra authority to host.sock and an active paired device with view, run and all data', async () => {
    const { t, device, ssh, headers } = await fixture()
    const path = 'api/cli/ssh/plugin-packages'
    expect((await t.raw('unix', 'api/health')).headers.get('x-latch-ssh-plugins')).toBe('1')
    expect((await t.raw('loopback-tcp', 'api/health')).headers.has('x-latch-ssh-plugins')).toBe(false)
    expect((await device.request('cli/ssh/plugin-packages', { headers })).status).toBe(404)
    expect((await t.raw('unix', path)).status).toBe(403)
    const local = await t.enroll({ listener: 'unix' })
    expect((await t.raw('unix', path, { headers: { 'x-latch-ssh-device-id': local.id } })).status).toBe(403)
    expect((await ssh('plugin-packages')).status).toBe(200)
    const devices = t.host.security.devices
    await devices.changeScopes(device.id, { scopes: ['view'] }, { listener: 'cli' }, 'none')
    expect((await ssh('plugin-packages')).status).toBe(403)
    await devices.changeScopes(device.id, { scopes: ['view', 'run'], dataScope: 'work' }, { listener: 'cli' }, 'shell-local')
    expect((await ssh('plugin-packages')).status).toBe(403)
    await devices.changeScopes(device.id, { dataScope: 'all' }, { listener: 'cli' }, 'shell-local')
    expect((await ssh('plugin-packages')).status).toBe(200)
    await devices.revoke(device.id, 'manual', { listener: 'cli' })
    expect((await ssh('plugin-packages')).status).toBe(403)
    expect((await t.raw('unix', 'api/cli/plugin-packages')).status).toBe(200)
  })

  it('refuses publication when the device loses and regains its scope during the audit', async () => {
    const { t, device, ssh, create } = await fixture()
    const { id, revision, review } = await create()
    expect(await (await ssh('plugin-packages')).json()).toMatchObject({ packages: [{ id, installId: review.installId }] })
    const { audit, devices } = t.host.security
    expect(audit.lastOf('plugin.package.changed')).toMatchObject({ actor: { listener: 'cli', via: 'cli', deviceId: device.id } })
    const append = audit.append.bind(audit)
    vi.spyOn(audit, 'append').mockImplementation(async event => {
      const result = await append(event)
      if (event.action === 'plugin.package.changed' && 'operation' in event.detail && event.detail.operation === 'apply') {
        await devices.changeScopes(device.id, { dataScope: 'work' }, { listener: 'cli' }, 'none')
        await devices.changeScopes(device.id, { dataScope: 'all' }, { listener: 'cli' }, 'shell-local')
      }
      return result
    })
    const response = await ssh(`plugin-packages/${id}/apply`, { revision, requestId: randomUUID() })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'device-scope-changed' })
    const current = await ssh('plugin-packages/' + id)
    expect(await current.json()).toMatchObject({ package: { enabled: false } })
  })

  it('allows only registered view methods to run automatically, including during an active L3 session', async () => {
    const { t, device, ssh, create } = await fixture()
    const { id, revision } = await create()
    expect((await ssh(`plugin-packages/${id}/apply`, { revision, requestId: randomUUID() })).status).toBe(200)
    const call = (name: string, gesture = false) =>
      ssh(`apps/${id}/pages/options/methods/${name}`, { via: { app: id + '/options', revision }, input: null }, gesture)
    for (const name of ['test', 'save']) {
      const reply = await call(name)
      expect(reply.status).toBe(403)
      expect(reply.headers.get('x-latch-ssh-gesture')).toBe('required')
      expect(await reply.json()).toMatchObject({ error: 'gesture-required' })
    }
    expect(await (await call('status')).json()).toEqual({ result: 0 })
    expect(await (await call('test', true)).json()).toEqual({ result: 1 })
    expect(await (await call('save', true)).json()).toEqual({ result: 2 })
    expect(t.host.security.audit.lastOf('plugin.method.called')).toMatchObject({
      actor: { listener: 'cli', deviceId: device.id },
      detail: { method: 'save' },
    })
    vi.spyOn(t.host.security.presence, 'activeBlockingTasks').mockResolvedValue([
      { id: 'task-l3', title: 'Full Access Run', harnessId: 'claude' },
    ])
    expect((await call('save', true)).status).toBe(409)
    expect(await (await call('status')).json()).toEqual({ result: 2 })
    expect((await ssh(`apps/${id}/pages/options/login`, {})).status).toBe(403)
  })
})
