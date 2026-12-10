// @vitest-environment happy-dom
import { act, createElement, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessInfo, HostCatalog, SessionConfigOption } from '@latch-code/protocol'
import { SessionModelControl } from '../src/composer/ModelPanel.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
})

const levels = (values: string[], currentValue: string): SessionConfigOption => ({
  id: 'thought',
  name: '思考',
  category: 'thought_level',
  currentValue,
  options: values.map(value => ({ value, name: value[0]!.toUpperCase() + value.slice(1) })),
})

const models: SessionConfigOption = {
  id: 'model',
  name: '模型',
  category: 'model',
  currentValue: 'carbon',
  options: [
    { value: 'neon', name: 'Gemini 4 Neon' },
    { value: 'carbon', name: 'Gemini 4 Carbon' },
    { value: 'plain', name: 'Plain Model' },
  ],
}

const speed: SessionConfigOption = {
  id: 'service_tier',
  name: '速度',
  category: 'model_config',
  currentValue: 'priority',
  options: [
    { value: 'standard', name: '标准' },
    { value: 'priority', name: '快速' },
  ],
}

const carbonConfig: SessionConfigOption[] = [models, levels(['low', 'medium', 'high'], 'high')]
const neonConfig: SessionConfigOption[] = [{ ...models, currentValue: 'neon' }, levels(['low', 'medium', 'high', 'extra'], 'high'), speed]

const harness: HarnessInfo = {
  id: 'antigravity',
  name: 'Antigravity',
  presetId: 'antigravity',
  status: 'ready',
  modes: ['agent'],
  level: 'L3',
  capabilities: {
    display: { label: 'Antigravity', mark: 'antigravity' },
    models: { owner: 'harness', wires: [], thinkingPerModel: true },
    session: { cancel: true, resume: true, fork: false, clear: false },
    attachments: { images: true, files: true },
  },
  catalogue: {
    options: carbonConfig,
    perModel: [
      { model: 'neon', options: [levels(['low', 'medium', 'high', 'extra'], 'low'), speed] },
      { model: 'carbon', options: [levels(['low', 'medium', 'high'], 'medium')] },
      { model: 'plain', options: [] },
    ],
    reportedAt: '2026-12-10T00:00:00.000Z',
    source: 'session',
  },
} as unknown as HarnessInfo

const catalog: HostCatalog = {
  harnesses: [harness],
  providers: [],
  workspaces: [],
  defaults: { harnessId: harness.id, mode: 'agent', workspaceId: 'default' },
}

describe('session model panel transitions', () => {
  it('keeps the target model’s thinking levels steady across focus, in-flight write and Host confirmation', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    // A phone's sheet: happy-dom has no popover layer, while PickerBoard renders the same items and levels.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.startsWith('(max-width:'),
      addEventListener() {},
      removeEventListener() {},
    }))
    let settleWrite: ((nextConfig: SessionConfigOption[]) => void) | undefined
    let setHarnessConfig!: (next: SessionConfigOption[]) => void
    function Harness() {
      const [config, setConfig] = useState<SessionConfigOption[]>(carbonConfig)
      const [busy, setBusy] = useState<string | null>(null)
      useEffect(() => {
        setHarnessConfig = setConfig
      }, [])
      return createElement(SessionModelControl, {
        withLevel: true,
        catalog,
        harness,
        model: undefined,
        current: undefined,
        onModel() {},
        config,
        busy,
        onConfig: configId =>
          new Promise<boolean>(resolve => {
            setBusy(configId)
            settleWrite = next => {
              setConfig(next)
              setBusy(null)
              resolve(true)
            }
          }),
      })
    }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const shownLevels = () => {
      const fixed = container.querySelector<HTMLElement>('.ui-board-level-value')
      if (fixed) return [fixed.textContent ?? '']
      return [...container.querySelectorAll<HTMLElement>('.ui-board-level')].map(
        item => `${item.getAttribute('aria-checked') === 'true' ? '✓' : ''}${item.getAttribute('aria-label')}`,
      )
    }
    const rowOf = (label: string) => container.querySelector<HTMLButtonElement>(`.ui-board-item[data-label="${label}"]`)!
    const chipTrail = () => container.querySelector('.model-level')?.textContent
    try {
      act(() => {
        root.render(createElement(Harness))
      })
      act(() => {
        container.querySelector<HTMLButtonElement>('button.model-picker')!.click()
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High'])

      // Mousedown focuses Gemini 4 Neon before click: Extra appears and High stays checked.
      act(() => {
        rowOf('Gemini 4 Neon').focus()
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High', 'Extra'])

      // Click starts the async write while `config` is still Carbon's: Extra and 速度 must not flicker while waiting.
      act(() => {
        rowOf('Gemini 4 Neon').click()
      })
      expect(rowOf('Gemini 4 Neon').getAttribute('aria-checked')).toBe('true')
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High', 'Extra'])
      expect(container.querySelector('.model-setting-name')?.textContent).toBe('速度')
      expect(chipTrail()).toBe('High')

      // Even if SSE updates `config` before `busy` clears, and after Host settles Neon, levels and 速度 remain steady.
      act(() => {
        setHarnessConfig(neonConfig)
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High', 'Extra'])
      expect(container.querySelector('.model-setting-name')?.textContent).toBe('速度')
      act(() => {
        settleWrite?.(neonConfig)
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High', 'Extra'])
      expect(container.querySelector('.model-setting-name')?.textContent).toBe('速度')

      // Clicking back from Neon to Carbon removes Extra and 速度 without flashing them back during the in-flight write.
      act(() => {
        rowOf('Gemini 4 Carbon').focus()
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High'])
      act(() => {
        rowOf('Gemini 4 Carbon').click()
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High'])
      expect(container.querySelector('.model-setting-name')).toBeNull()
      act(() => {
        settleWrite?.(carbonConfig)
      })
      expect(shownLevels()).toEqual(['Low', 'Medium', '✓High'])
      expect(container.querySelector('.model-setting-name')).toBeNull()

      // A model known in `perModel` to have no levels previews and writes as 默认 without borrowing Carbon's levels.
      act(() => {
        rowOf('Plain Model').focus()
      })
      expect(shownLevels()).toEqual(['默认'])
      act(() => {
        rowOf('Plain Model').click()
      })
      expect(shownLevels()).toEqual(['默认'])
      expect(chipTrail()).toBe('默认')
      act(() => {
        settleWrite?.([{ ...models, currentValue: 'plain' }])
      })
      expect(shownLevels()).toEqual(['默认'])

      // Previewing Neon and picking Extra directly keeps Neon and Extra steady across both chained writes.
      act(() => {
        setHarnessConfig(carbonConfig)
      })
      act(() => {
        rowOf('Gemini 4 Neon').focus()
      })
      const extraRow = [...container.querySelectorAll<HTMLButtonElement>('.ui-board-level')].find(
        item => item.getAttribute('aria-label') === 'Extra',
      )!
      act(() => {
        extraRow.click()
      })
      expect(rowOf('Gemini 4 Neon').getAttribute('aria-checked')).toBe('true')
      expect(shownLevels()).toEqual(['Low', 'Medium', 'High', '✓Extra'])
      expect(chipTrail()).toBe('Extra')
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})
