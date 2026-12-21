// @vitest-environment happy-dom
// The desktop app's own update inside 检查更新 (`shell/AppUpdate.tsx`): each state's button runs that state's action.
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import type { UpdateView } from '../src/core/shell.ts'
import { AppUpdate } from '../src/shell/AppUpdate.tsx'

const release: NonNullable<UpdateView['release']> = {
  version: '0.2.0',
  publishedAt: '2026-11-12T00:00:00.000Z',
  notes: { 'zh-CN': '更快的启动。', en: 'Faster start.' },
  size: 52 * 1024 * 1024,
  plan: 'host',
  incompatiblePlugins: [],
}
const view = (overrides: Partial<UpdateView>): UpdateView => ({
  state: 'idle',
  appVersion: '0.1.0',
  autoDownload: false,
  installAtQuit: false,
  heldPlugins: [],
  release,
  ...overrides,
})

it('runs the action of the state it shows, and only 设置 leaves for Settings', () => {
  const calls: string[] = []
  const actions = {
    check: () => calls.push('check'),
    download: () => calls.push('download'),
    install: (when: 'now' | 'at-quit') => calls.push(`install:${when}`),
    cancelWaiting: () => calls.push('cancel'),
  }
  const press = (value: UpdateView, label: string) => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    flushSync(() => {
      root.render(createElement(AppUpdate, { view: value, actions, openAbout: () => calls.push('settings') }))
    })
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === label)
    expect(button, label).toBeDefined()
    button?.click()
    root.unmount()
    host.remove()
  }
  press(view({ state: 'available' }), '下载')
  press(view({ state: 'ready' }), '重启并安装')
  press(view({ state: 'ready' }), '下次退出时安装')
  press(view({ state: 'waiting' }), '取消')
  press(view({ state: 'failed', failure: { stage: 'download', code: 'network' } }), '重试')
  // A file that failed verification is not fetched again as it was: the feed is read again first.
  press(view({ state: 'failed', failure: { stage: 'verify', code: 'digest' } }), '重试')
  press(view({ state: 'failed', failure: { stage: 'install', code: 'unexpected' } }), '重试')
  press(view({ state: 'available' }), '设置')
  expect(calls).toEqual(['download', 'install:now', 'install:at-quit', 'cancel', 'download', 'check', 'install:now', 'settings'])
})
