// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionGoal } from '@latch-code/protocol'
import { GoalStrip } from '../src/composer/GoalStrip.tsx'

const commands = { pause: '/goal pause', resume: '/goal resume', clear: '/goal clear' }
const goal = (changes: Partial<SessionGoal> = {}): SessionGoal => ({ objective: '让全部测试通过', status: 'active', commands, ...changes })

let host: HTMLElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
const show = (props: ComponentProps<typeof GoalStrip>) => act(() => root.render(createElement(GoalStrip, props)))
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('.goal-strip-actions button')]
const names = () => buttons().map(button => button.getAttribute('aria-label'))
const off = () => buttons().map(button => button.getAttribute('aria-disabled') === 'true' || button.disabled)

it('offers what the state allows and only what the Harness has a command for', () => {
  const onCommand = vi.fn(async () => {})
  const cases = [
    ['active', '进行中', ['暂停目标', '清除目标']],
    ['paused', '已暂停', ['继续目标', '清除目标']],
    ['blocked', '需要你', ['继续目标', '清除目标']],
    ['limited', '已达上限', ['继续目标', '清除目标']],
    ['complete', '已完成', ['清除目标']],
  ] as const
  for (const [status, label, actions] of cases) {
    show({ goal: goal({ status }), onCommand })
    expect(host.querySelector('.ui-status-word')?.textContent).toBe(label)
    expect(names()).toEqual(actions)
    // The place of a button that is not there is kept, so the state's word stays where it was.
    expect(host.querySelectorAll('.goal-strip-actions :is(button, .goal-strip-gap)')).toHaveLength(2)
  }
  show({ goal: goal({ commands: { clear: '/goal clear' } }), onCommand })
  expect(names()).toEqual(['清除目标'])
  show({ goal: { objective: '让全部测试通过', status: 'active' }, onCommand })
  expect(host.querySelector('.goal-strip-actions')).toBeNull()
  // A device that may not send sees the goal and no buttons.
  show({ goal: goal() })
  expect(host.querySelector('.goal-strip-actions')).toBeNull()
  expect(host.textContent).toContain('让全部测试通过')
})

it('sends the command once and takes no second press until that request ends', async () => {
  let settle!: () => void
  const onCommand = vi.fn(
    () =>
      new Promise<void>(resolve => {
        settle = resolve
      }),
  )
  show({ goal: goal(), onCommand })
  act(() => buttons()[0]!.click())
  expect(onCommand).toHaveBeenCalledExactlyOnceWith('/goal pause')
  expect(off()).toEqual([true, true])
  act(() => buttons()[1]!.click())
  expect(onCommand).toHaveBeenCalledOnce()
  await act(async () => settle())
  expect(off()).toEqual([false, false])
})

it('holds back only the command that cannot go now', () => {
  const onCommand = vi.fn(async () => {})
  show({ goal: goal(), onCommand, blocked: command => command === '/goal pause' })
  expect(off()).toEqual([true, false])
  act(() => buttons()[0]!.click())
  expect(onCommand).not.toHaveBeenCalled()
})

it('shows hidden characters of the objective instead of obeying them, and the reason on a press', () => {
  // happy-dom has no popovers.
  Object.assign(HTMLElement.prototype, { showPopover() {}, hidePopover() {} })
  show({ goal: goal({ objective: 'safe\u202Etxt.exe', status: 'blocked', reason: 'no \u200Bkey' }) })
  expect(host.textContent).not.toMatch(/[\u202E\u200B]/u)
  act(() => host.querySelector<HTMLButtonElement>('.goal-strip-text')!.click())
  const whole = document.querySelector('.goal-strip-whole')!
  expect(whole.textContent).toContain('safe')
  expect(whole.querySelector('.goal-strip-reason')?.textContent).toContain('key')
  expect(whole.textContent).not.toMatch(/[\u202E\u200B]/u)
})

it('leaves once the goal is gone', async () => {
  show({ goal: goal() })
  await act(async () => root.render(createElement(GoalStrip, { goal: undefined })))
  await vi.waitFor(() => expect(host.querySelector('.goal-strip')).toBeNull())
})
