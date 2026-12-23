// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { HostNotificationsView } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { browserNotificationsFor } from '../src/core/browserNotifications.ts'
import { NotificationOffer } from '../src/shell/NotificationOffer.tsx'

let root: Root | undefined
let container: HTMLElement | undefined
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const decision = (sequence: number): HostNotificationsView => ({
  sequence,
  activeIds: [`apr:${sequence}`],
  items: [
    {
      seq: sequence,
      eventId: `apr:${sequence}`,
      category: 'decision',
      kind: 'approval',
      at: '2026-12-08T10:00:00.000Z',
      active: true,
      sessionId: 'sess-bg',
      targetId: `a${sequence}`,
    },
  ],
})

it('offers browser notifications after a decision in the background, asks inside the press, and says a refusal', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  let answer!: (permission: NotificationPermission) => void
  const FakeNotification = Object.assign(function Notification() {}, {
    permission: 'default' as NotificationPermission,
    requestPermission: vi.fn(
      () =>
        new Promise<NotificationPermission>(resolve => {
          answer = permission => {
            FakeNotification.permission = permission
            resolve(permission)
          }
        }),
    ),
  })
  vi.stubGlobal('Notification', FakeNotification)
  const deviceId = 'offer-device'
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(NotificationOffer, { deviceId })))
  expect(container.textContent).not.toContain('浏览器通知未开启')

  const controller = browserNotificationsFor(pageApi, deviceId)!
  await act(async () => {
    controller.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false, visibleSessionId: null })
    controller.observe({ notifications: decision(2) }, { appFocused: false, visibleSessionId: null })
  })
  expect(container.textContent).toContain('浏览器通知未开启')
  expect(FakeNotification.requestPermission).not.toHaveBeenCalled()

  const enable = [...container.querySelectorAll('button')].find(button => button.textContent === '开启')!
  act(() => enable.click())
  // Inside the press itself, before anything is awaited: the browser keeps the gesture.
  expect(FakeNotification.requestPermission).toHaveBeenCalledOnce()
  await act(async () => answer('denied'))
  await act(async () => {})
  expect(container.textContent).toContain('浏览器已阻止通知')
  expect(container.textContent).not.toContain('浏览器通知未开启')
})
