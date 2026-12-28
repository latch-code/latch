// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/core/i18n.ts'
import { offersFirstAgent } from '../src/onboarding/gate.ts'
import { OnboardingFlow } from '../src/onboarding/OnboardingFlow.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The other steps are settings pages of their own, with their own tests: here each is only its name.
vi.mock('../src/onboarding/HarnessStep.tsx', () => ({ HarnessStep: () => 'harness-step' }))
vi.mock('../src/onboarding/AppearanceStep.tsx', () => ({ AppearanceStep: () => 'appearance-step' }))
vi.mock('../src/onboarding/NotificationStep.tsx', () => ({ NotificationStep: () => 'notification-step' }))
vi.mock('../src/onboarding/PhoneStep.tsx', () => ({ PhoneStep: () => 'phone-step' }))

const harness = {
  id: 'standard',
  agentContext: 'private',
  status: 'ready',
  modes: ['agent', 'chat'],
  capabilities: { display: { label: 'Latch 内置', mark: 'latch' }, tools: { shell: false }, permission: { enforcement: 'latch' } },
}
const device = { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] }

type Extra = { customAgents?: unknown[]; harnesses?: unknown[]; connection?: string } & Record<string, unknown>
const state = ({ customAgents = [], harnesses = [harness], connection = 'connected', ...extra }: Extra = {}) => {
  const openMyAgent = vi.fn()
  const createProject = vi.fn()
  const shell = {
    snapshot: { customAgents, device, tasks: [], hostName: 'Studio Mac' },
    catalog: { harnesses, providers: [], workspaces: [], defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' } },
    entries: ['sessions', 'agents', 'settings'],
    access: { scopes: new Set(['view', 'run', 'admin']) },
    connection,
    openMyAgent,
    createProject,
    ...extra,
  } as unknown as ShellState
  return { shell, openMyAgent, createProject }
}

describe('whether the first-run flow ends with 「第一位 Agent」', () => {
  const offered = (extra: Record<string, unknown> = {}) => offersFirstAgent(state(extra).shell)

  it('does while there is no Agent, for a device that may create and read them', () => {
    expect(offered()).toBe(true)
  })

  it('does not once there is one, a kept 通用 included, or while the Host does not list them', () => {
    expect(offered({ customAgents: [{ id: 'agt_1' }] })).toBe(false)
    expect(offered({ snapshot: { customAgents: [], generalAgent: { id: 'general' }, device } })).toBe(false)
    expect(offered({ snapshot: { device } })).toBe(false)
  })

  it('does not on a device that cannot create one', () => {
    expect(offered({ access: { scopes: new Set(['view']) } })).toBe(false)
    expect(offered({ access: { scopes: new Set(['run']) } })).toBe(false)
    expect(offered({ snapshot: { customAgents: [], device: { ...device, dataScope: 'work' } } })).toBe(false)
    expect(offered({ entries: ['sessions', 'settings'] })).toBe(false)
  })
})

describe('the 「第一位 Agent」 step', () => {
  let root: Root | undefined
  let host: HTMLElement | undefined
  const render = (shell: ShellState, onFinish: () => Promise<void>) =>
    act(() => {
      root!.render(createElement(OnboardingFlow, { shell, onFinish }))
    })
  const mount = (extra: Extra = {}) => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true
    }
    // A focused starter shows its tooltip.
    const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
    layer.showPopover ??= () => {}
    layer.hidePopover ??= () => {}
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const order: string[] = []
    const onFinish = vi.fn(async () => {
      order.push('finish')
    })
    const made = state(extra)
    made.openMyAgent.mockImplementation(() => order.push('create'))
    made.createProject.mockImplementation(() => order.push('project'))
    render(made.shell, onFinish)
    return { ...made, onFinish, order }
  }
  const all = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)]
  const segments = () => all<HTMLButtonElement>('.onboarding-segment')
  const count = () => document.querySelector('.onboarding-count')?.textContent
  const words = () => document.querySelector('.onboarding-step')?.textContent ?? ''
  const button = (name: string) => all<HTMLButtonElement>('button').find(item => item.textContent?.startsWith(name))
  const press = async (element: HTMLElement | undefined) => {
    if (!element) throw new Error('nothing to press')
    await act(async () => {
      element.click()
    })
  }
  const last = () => press(segments().at(-1))

  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    host?.remove()
    setLocale('zh-CN')
  })

  it('comes last, with the empty state’s five starters, 从空白开始 and 稍后', async () => {
    mount()
    expect(count()).toBe('1 / 5')
    expect(segments().map(item => item.getAttribute('aria-label'))).toEqual([
      '第 1 步 · Harness',
      '第 2 步 · 外观',
      '第 3 步 · 通知',
      '第 4 步 · 手机',
      '第 5 步 · 第一位 Agent',
    ])
    await press(segments()[3])
    // The phone step is no longer the end: it goes on.
    expect(button('继续')).toBeDefined()
    expect(button('稍后设置')).toBeDefined()
    await press(button('继续'))
    expect(count()).toBe('5 / 5')
    expect(document.querySelector('h1')?.textContent).toBe('第一位 Agent')
    expect(all('[data-onboard-template]').map(item => item.dataset.onboardTemplate)).toEqual([
      'chief',
      'pr-review',
      'ci-watch',
      'standup',
      'research',
    ])
    expect(button('从空白开始')?.getAttribute('aria-disabled')).toBeNull()
    expect(button('稍后')).toBeDefined()
    // One primary action, and it is what the step is about; the project and 稍后 stay beside it.
    expect(all('[data-variant="primary"]').map(item => item.textContent)).toEqual([expect.stringMatching(/^创建第一位 Agent/u)])
    expect(button('选择第一个项目')).toBeDefined()
  })

  it('opens the ordinary creation page filled in, after the flow is recorded, and creates nothing itself', async () => {
    const { openMyAgent, createProject, order } = mount()
    await last()
    await press(all('[data-onboard-template="standup"]')[0])
    expect(order).toEqual(['finish', 'create'])
    expect(openMyAgent.mock.calls).toEqual([[{ id: 'new', template: 'standup' }, true]])
    expect(createProject).not.toHaveBeenCalled()
  })

  it('opens it blank with 从空白开始', async () => {
    const { openMyAgent, order } = mount()
    await last()
    await press(button('从空白开始'))
    expect(order).toEqual(['finish', 'create'])
    expect(openMyAgent.mock.calls).toEqual([[{ id: 'new' }, true]])
  })

  const shortcut = (init: KeyboardEventInit = {}) =>
    act(async () => {
      const mac = /Mac|iPhone|iPad/.test(navigator.platform)
      ;(document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true, ...init }),
      )
    })

  it('creates the first Agent with its primary button and ⌘↵, from the starter that has the keyboard, else blank', async () => {
    const { openMyAgent, createProject, order } = mount()
    await last()
    await press(button('创建第一位 Agent'))
    expect(order).toEqual(['finish', 'create'])
    await shortcut()
    const starter = all('[data-onboard-template="pr-review"]')[0]!
    act(() => starter.focus())
    await shortcut()
    // The starter counts only while it has the keyboard.
    act(() => button('从空白开始')!.focus())
    await shortcut()
    expect(openMyAgent.mock.calls).toEqual([
      [{ id: 'new' }, true],
      [{ id: 'new' }, true],
      [{ id: 'new', template: 'pr-review' }, true],
      [{ id: 'new' }, true],
    ])
    expect(createProject).not.toHaveBeenCalled()
  })

  it('leaves without an Agent, to a first project or not', async () => {
    const { openMyAgent, order } = mount()
    await last()
    await press(button('选择第一个项目'))
    expect(order).toEqual(['finish', 'project'])
    order.length = 0
    await press(button('稍后'))
    expect(order).toEqual(['finish'])
    expect(openMyAgent).not.toHaveBeenCalled()
  })

  it('says when no Harness can run one yet, and leads back to choosing one', async () => {
    const { openMyAgent } = mount({ harnesses: [{ ...harness, status: 'unavailable' }] })
    await last()
    expect(words()).toContain('还没有能运行 Agent 的 Harness')
    expect(all<HTMLButtonElement>('[data-onboard-template]').every(item => item.disabled)).toBe(true)
    expect(button('从空白开始')?.getAttribute('aria-disabled')).toBe('true')
    // The primary button waits with the starters, and so does its shortcut. The first project does not.
    expect(button('创建第一位 Agent')?.getAttribute('aria-disabled')).toBe('true')
    await press(button('创建第一位 Agent'))
    await shortcut()
    expect(button('选择第一个项目')?.getAttribute('aria-disabled')).toBeNull()
    await press(button('回到第 1 步'))
    expect(count()).toBe('1 / 5')
    expect(openMyAgent).not.toHaveBeenCalled()
  })

  it('holds the starters while the Host cannot be reached', async () => {
    mount({ connection: 'reconnecting' })
    await last()
    expect(all<HTMLButtonElement>('[data-onboard-template]').every(item => item.disabled)).toBe(true)
    expect(button('创建第一位 Agent')?.getAttribute('aria-disabled')).toBe('true')
    expect(words()).toContain('Studio Mac')
  })

  it('is not there with an Agent already, and leaves the flow standing when one appears meanwhile', async () => {
    const { onFinish } = mount({ customAgents: [{ id: 'agt_1' }] })
    expect(count()).toBe('1 / 4')
    await last()
    expect(words()).toBe('phone-step')
    expect(button('直接开始')).toBeDefined()

    render(state().shell, onFinish)
    await last()
    expect(count()).toBe('5 / 5')
    render(state({ customAgents: [{ id: 'agt_1' }] }).shell, onFinish)
    expect(count()).toBe('4 / 4')
    expect(words()).toBe('phone-step')
    expect(button('选择第一个项目')?.dataset.variant).toBe('primary')
  })

  it('reads in English', async () => {
    setLocale('en')
    mount()
    await last()
    expect(document.querySelector('h1')?.textContent).toBe('Your first Agent')
    expect(words()).not.toMatch(/\p{Script=Han}/u)
  })
})
