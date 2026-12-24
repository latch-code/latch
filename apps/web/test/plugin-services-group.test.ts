// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginServiceView } from '@latch-code/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { PluginServicesGroup } from '../src/settings/PluginServicesGroup.tsx'

const SERVICES: PluginServiceView[] = [
  { id: 'gateway', title: 'Gateway', state: 'running', port: 41234, restarts: 0, startedAt: '2026-11-28T00:00:00.000Z' },
  { id: 'worker', title: 'Worker', state: 'port-in-use', port: 41235, restarts: 0 },
  { id: 'broken', title: 'Broken', state: 'failed', restarts: 3, error: 'health-timeout' },
]

const roots: Root[] = []
function rootOn(host: HTMLElement): Root {
  const root = createRoot(host)
  roots.push(root)
  return root
}

afterEach(async () => {
  // A fold that just opened still has a timer to run; left mounted, it can fire after the page is gone.
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount()
  })
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function mount(props: { local: boolean; logs: boolean }, fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(fetch))
  setLocale('zh-CN')
  const host = document.createElement('div')
  document.body.append(host)
  const root = rootOn(host)
  await act(async () =>
    root.render(createElement(PluginServicesGroup, { pluginId: 'local-gateway', revision: 1, disabled: false, ...props })),
  )
  return host
}
const buttons = (host: HTMLElement, text: string) => [...host.querySelectorAll('button')].filter(item => item.textContent === text)

describe('plugin services group', () => {
  it('shows state and why, and offers 重启 and 换端口 only on this Mac', async () => {
    const remote = await mount({ local: false, logs: false }, async () =>
      Response.json({ services: SERVICES.map(({ port: _port, ...rest }) => rest) }),
    )
    expect(remote.textContent).toContain('运行中')
    expect(remote.textContent).toContain('端口被占用')
    expect(remote.textContent).not.toContain('端口 41234')
    expect(remote.querySelector('[title="启动超时"]')?.textContent).toBe('失败')
    expect(buttons(remote, '重启')).toHaveLength(0)
    expect(buttons(remote, '换端口')).toHaveLength(0)
    expect(buttons(remote, '日志')).toHaveLength(0)
    document.body.replaceChildren()

    const bodies: unknown[] = []
    const local = await mount({ local: true, logs: true }, async (url, init) => {
      if (init?.method === 'POST') {
        bodies.push([url, JSON.parse(String(init.body))])
        return Response.json({ services: SERVICES })
      }
      if (url.endsWith('/logs')) return Response.json({ lines: [{ at: '2026-11-28T00:00:00.000Z', stream: 'stdout', text: 'listening' }] })
      return Response.json({ services: SERVICES })
    })
    expect(local.textContent).toContain('端口 41234')
    expect(local.textContent).toContain('重启 3 次')
    expect(buttons(local, '重启')).toHaveLength(3)
    expect(buttons(local, '换端口')).toHaveLength(1)
    await act(async () => buttons(local, '换端口')[0]!.click())
    expect(bodies).toEqual([[expect.stringContaining('/plugins/local-gateway/services/worker/port'), { requestId: expect.any(String) }]])
    await act(async () => buttons(local, '日志')[0]!.click())
    expect(local.textContent).toContain('listening')
  })

  it('marks a service that waits for the person in amber, with 重启 to start it again', async () => {
    const waiting: PluginServiceView[] = [
      { id: 'login', title: 'Login', state: 'waiting-login', restarts: 0 },
      { id: 'setting', title: 'Setting', state: 'waiting-setting', restarts: 0 },
    ]
    const host = await mount({ local: true, logs: false }, async () => Response.json({ services: waiting }))
    const words = [...host.querySelectorAll('.ui-status-word')].map(item => [item.textContent, item.getAttribute('data-tone')])
    expect(words).toEqual([
      ['等登录', 'warn'],
      ['等填写', 'warn'],
    ])
    expect(buttons(host, '重启')).toHaveLength(2)
  })

  it('folds healthy services when collapsible and auto-expands when any service needs attention', async () => {
    const healthy: PluginServiceView[] = [
      { id: 'gateway', title: 'Gateway', state: 'running', port: 41234, restarts: 0, startedAt: '2026-11-28T00:00:00.000Z' },
    ]
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ services: healthy })),
    )
    setLocale('zh-CN')
    const foldedHost = document.createElement('div')
    document.body.append(foldedHost)
    const foldedRoot = rootOn(foldedHost)
    await act(async () =>
      foldedRoot.render(
        createElement(PluginServicesGroup, {
          pluginId: 'local-gateway',
          revision: 1,
          disabled: false,
          local: true,
          logs: true,
          collapsible: true,
        }),
      ),
    )
    expect(foldedHost.textContent).toContain('托管服务与日志 · Gateway · 运行中')
    expect(buttons(foldedHost, '重启')).toHaveLength(0)

    // Unhealthy services stay expanded even when collapsible is set.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ services: SERVICES })),
    )
    const openHost = document.createElement('div')
    document.body.append(openHost)
    const openRoot = rootOn(openHost)
    await act(async () =>
      openRoot.render(
        createElement(PluginServicesGroup, {
          pluginId: 'local-gateway',
          revision: 1,
          disabled: false,
          local: true,
          logs: true,
          collapsible: true,
        }),
      ),
    )
    expect(buttons(openHost, '重启')).toHaveLength(3)
    expect(buttons(openHost, '换端口')).toHaveLength(1)
  })
})
