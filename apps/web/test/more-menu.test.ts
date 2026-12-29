// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceScope, HarnessInfo, HostCatalog, SessionConfigOption } from '@latch-code/protocol'
import { MoreMenu } from '../src/composer/Footer.tsx'
import { DraftModelControl } from '../src/composer/ModelPanel.tsx'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function stubPopover() {
  if (!('showPopover' in HTMLElement.prototype)) {
    Object.defineProperty(HTMLElement.prototype, 'showPopover', {
      configurable: true,
      value(this: HTMLElement) {
        this.dataset.popoverOpen = 'true'
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
      configurable: true,
      value(this: HTMLElement) {
        delete this.dataset.popoverOpen
      },
    })
  }
  const originalMatches = HTMLElement.prototype.matches
  vi.spyOn(HTMLElement.prototype, 'matches').mockImplementation(function (this: HTMLElement, selector: string) {
    if (selector === ':popover-open') return this.dataset.popoverOpen === 'true'
    return originalMatches.call(this, selector)
  })
}

const collaborationOption = (currentValue = 'default'): SessionConfigOption => ({
  id: 'collaborationMode',
  name: '协作模式',
  category: 'collaboration',
  currentValue,
  description: '从下一轮生效，文件和命令权限保持不变。',
  options: [
    { value: 'default', name: '默认', description: '按当前权限处理任务' },
    { value: 'plan', name: '规划', description: '先澄清需求并提出方案。切回默认后再执行。' },
  ],
})

const autoContinueOption = (checked = false): SessionConfigOption => ({
  id: '~auto_continue',
  name: '截断时自动续写',
  description: '单次输出达到长度上限（max_tokens）时自动续写，每轮最多 3 次',
  kind: 'boolean',
  currentValue: checked ? 'true' : 'false',
  options: [
    { value: 'true', name: 'true' },
    { value: 'false', name: 'false' },
  ],
})

describe('MoreMenu', () => {
  it('renders short select options inline as a direct radio list beside switches without opening a sheet', () => {
    stubPopover()
    const onOption = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(createElement(MoreMenu, { options: [collaborationOption(), autoContinueOption()], onOption }))
      })
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多选项"]')
      expect(trigger).not.toBeNull()
      expect(container.querySelector('.composer-more-dot')).toBeNull()
      // Lazy popover mounts zero hidden list/switch/dialog nodes while closed.
      expect(container.querySelector('[role="radiogroup"]')).toBeNull()
      expect(container.querySelector('[role="switch"]')).toBeNull()
      expect(container.querySelector('dialog')).toBeNull()

      act(() => {
        trigger!.click()
      })
      expect(trigger!.getAttribute('aria-expanded')).toBe('true')
      expect(container.querySelector('dialog')).toBeNull()

      const group = container.querySelector('[role="radiogroup"][aria-label="协作模式"]')
      expect(group).not.toBeNull()
      const radios = Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      expect(radios).toHaveLength(2)
      expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
      expect(radios[0]!.textContent).toContain('默认')
      expect(radios[0]!.textContent).toContain('按当前权限处理任务')
      expect(radios[1]!.getAttribute('aria-checked')).toBe('false')
      expect(radios[1]!.textContent).toContain('规划')
      expect(radios[1]!.textContent).toContain('先澄清需求并提出方案。切回默认后再执行。')

      const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')
      expect(toggle).not.toBeNull()
      expect(toggle!.getAttribute('aria-checked')).toBe('false')

      // Toggling a switch keeps the popover open.
      act(() => {
        toggle!.click()
      })
      expect(onOption).toHaveBeenCalledWith(expect.objectContaining({ id: '~auto_continue' }), 'true')
      expect(trigger!.getAttribute('aria-expanded')).toBe('true')

      // Clicking a choice in the inline list selects it and closes the popover immediately.
      act(() => {
        radios[1]!.click()
      })
      expect(onOption).toHaveBeenCalledWith(expect.objectContaining({ id: 'collaborationMode' }), 'plan')
      expect(trigger!.getAttribute('aria-expanded')).toBe('false')
    } finally {
      act(() => {
        root.unmount()
      })
    }
  })

  it('moves focus across options with arrow keys without firing premature writes, and blocks unavailable choices', () => {
    stubPopover()
    const onOption = vi.fn()
    const option: SessionConfigOption = {
      id: 'style',
      name: '回复风格',
      currentValue: 'concise',
      options: [
        { value: 'concise', name: '简洁' },
        { value: 'detailed', name: '详细', unavailable: '当前模型不支持' },
        { value: 'balanced', name: '均衡' },
      ],
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(createElement(MoreMenu, { options: [option, autoContinueOption()], onOption }))
      })
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多选项"]')!
      act(() => {
        trigger.click()
      })
      const group = container.querySelector<HTMLElement>('[role="radiogroup"]')!
      const radios = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      expect(radios[1]!.getAttribute('aria-disabled')).toBe('true')
      expect(radios[1]!.textContent).toContain('当前模型不支持')

      // Arrow keys move focus to unavailable items so keyboard users can inspect the reason, without firing a write.
      act(() => {
        radios[0]!.focus()
        group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(document.activeElement).toBe(radios[1])
      expect(onOption).not.toHaveBeenCalled()
      act(() => {
        radios[1]!.click()
      })
      expect(onOption).not.toHaveBeenCalled()
      expect(trigger.getAttribute('aria-expanded')).toBe('true')

      // Moving to an enabled option and activating it commits the choice and closes the popover.
      act(() => {
        group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(document.activeElement).toBe(radios[2])
      expect(onOption).not.toHaveBeenCalled()
      act(() => {
        radios[2]!.click()
      })
      expect(onOption).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'style' }), 'balanced')
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    } finally {
      act(() => {
        root.unmount()
      })
    }
  })

  it('marks the More button subtly when plan mode is active while preserving its accessible name', () => {
    stubPopover()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(createElement(MoreMenu, { options: [collaborationOption('plan'), autoContinueOption()], onOption: () => {} }))
      })
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多选项"]')
      expect(trigger).not.toBeNull()
      expect(container.querySelector('.composer-more-dot')).not.toBeNull()
    } finally {
      act(() => {
        root.unmount()
      })
    }
  })

  it('uses an inline menu picker rather than a phone sheet row for long option lists', () => {
    stubPopover()
    const longOption: SessionConfigOption = {
      id: 'profile',
      name: '配置档',
      currentValue: 'p1',
      options: Array.from({ length: 6 }, (_, index) => ({ value: `p${index + 1}`, name: `档位 ${index + 1}` })),
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(createElement(MoreMenu, { options: [longOption, autoContinueOption()], onOption: () => {} }))
      })
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="更多选项"]')!.click()
      })
      const picker = container.querySelector<HTMLButtonElement>('.composer-more-picker-row .ui-value-picker')
      expect(picker).not.toBeNull()
      expect(picker!.dataset.variant).toBe('inline')
      expect(picker!.getAttribute('aria-haspopup')).toBe('menu')
    } finally {
      act(() => {
        root.unmount()
      })
    }
  })
})

describe('ModelPanel ConfigRow', () => {
  it('uses an inline menu picker rather than a phone sheet row when a model config has more than 3 values', () => {
    stubPopover()
    const modelOption: SessionConfigOption = {
      id: 'model',
      name: '模型',
      category: 'model',
      currentValue: 'm1',
      options: [{ value: 'm1', name: 'Model One' }],
    }
    const manyTiers: SessionConfigOption = {
      id: 'service_tier',
      name: '速度',
      category: 'model_config',
      currentValue: 'standard',
      options: [
        { value: 'economy', name: '经济' },
        { value: 'standard', name: '标准' },
        { value: 'priority', name: '快速' },
        { value: 'ultra', name: '极速' },
      ],
    }
    const harness = {
      id: 'fake-harness',
      name: 'Fake',
      presetId: 'codex',
      status: 'ready',
      modes: ['agent'],
      level: 'L2',
      capabilities: {
        display: { label: 'Fake', mark: 'codex' },
        models: { owner: 'harness', wires: [], thinkingPerModel: false },
        session: { cancel: true, resume: true, fork: false, clear: false },
        tools: { shell: true, read: true, write: true },
        attachments: { images: true, files: true },
      },
      catalogue: {
        options: [modelOption, manyTiers],
        reportedAt: '2026-12-20T00:00:00.000Z',
        source: 'session',
      },
    } as unknown as HarnessInfo
    const catalog: HostCatalog = {
      harnesses: [harness],
      providers: [],
      workspaces: [],
      defaults: { harnessId: harness.id, mode: 'agent', workspaceId: 'default' },
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
          createElement(DraftModelControl, {
            catalog,
            choice: { workspaceId: 'default', harnessId: harness.id, mode: 'agent', config: {} },
            onChoice: () => {},
            access: { legacy: false, local: true, admin: true, scopes: new Set<DeviceScope>(['view', 'run']) },
            disabled: false,
            withLevel: true,
          }),
        )
      })
      const modelTrigger = container.querySelector<HTMLButtonElement>('button.model-picker')!
      act(() => {
        modelTrigger.click()
      })
      const picker = container.querySelector<HTMLButtonElement>('.model-setting .ui-value-picker')
      expect(picker).not.toBeNull()
      expect(picker!.dataset.variant).toBe('inline')
      expect(picker!.getAttribute('aria-haspopup')).toBe('menu')
    } finally {
      act(() => {
        root.unmount()
      })
    }
  })
})
