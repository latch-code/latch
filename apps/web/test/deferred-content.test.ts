// @vitest-environment happy-dom
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { deferredComponent } from '../src/components/DeferredContent.tsx'

/** A few turns of the event loop: React draws in them, and no timer that is held ever fires. */
const turns = async (count = 20) => {
  for (let turn = 0; turn < count; turn++) await new Promise<void>(done => setImmediate(done))
}

afterEach(() => {
  vi.useRealTimers()
})

it('draws a body as soon as its code is in, not once React has shown the fallback long enough', async () => {
  // React holds a fallback with a timer; held here, it never ends.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let arrive = () => {}
  const code = new Promise<{ default: () => ReturnType<typeof createElement> }>(resolve => {
    arrive = () => resolve({ default: () => createElement('p', null, 'The body') })
  })
  const Body = deferredComponent(() => code, '测试设置')
  const container = document.createElement('div')
  const root = createRoot(container)
  root.render(createElement(Body))
  await turns()
  expect(container.textContent).toContain('正在加载测试设置')
  arrive()
  await turns()
  expect(container.textContent).toBe('The body')
  root.unmount()
})

it('says that the code did not come, and asks for it once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const load = vi.fn(async () => {
    throw new Error('offline')
  })
  const Body = deferredComponent<object>(load, '测试设置')
  const container = document.createElement('div')
  const root = createRoot(container, { onCaughtError: () => {} })
  root.render(createElement(Body))
  await turns()
  expect(container.querySelector('button')?.textContent).toBe('重试加载')
  expect(load).toHaveBeenCalledTimes(1)
  root.unmount()
})
