// @vitest-environment happy-dom
import { act, createElement, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { serviceChoice, type CustomAgentDetail, type HarnessInfo, type HostCatalog, type SessionConfigOption } from '@latch-code/protocol'
import { AgentDefaults } from '../src/agents/AgentDefaults.tsx'
import { draftOf, patchOf, type AgentDraft } from '../src/agents/model.ts'
import { DraftModelControl, SessionModelControl } from '../src/composer/ModelPanel.tsx'
import { resolveRouteServiceModel, type ComposerChoice } from '../src/composerChoice.ts'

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

  it('selects and reverts thinking levels on Codex gateway models in both drafts and live sessions', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.startsWith('(max-width:'),
      addEventListener() {},
      removeEventListener() {},
    }))
    const gatewayOption = (currentValue: string, values: readonly string[]): SessionConfigOption => ({
      id: 'reasoning_effort',
      name: '思考',
      category: 'thought_level',
      currentValue,
      options: [{ value: '~default', name: '默认' }, ...values.map(value => ({ value, name: value[0]!.toUpperCase() + value.slice(1) }))],
    })
    const codexOwnModels: SessionConfigOption = {
      id: 'model',
      name: '模型',
      category: 'model',
      currentValue: 'gpt-6.2-sol',
      options: [{ value: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
    }
    const codexOwnThinking: SessionConfigOption = {
      id: 'reasoning_effort',
      name: '思考',
      category: 'thought_level',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ],
    }
    const codexHarness: HarnessInfo = {
      id: 'codex',
      name: 'Codex',
      presetId: 'codex',
      status: 'ready',
      modes: ['agent'],
      level: 'L3',
      capabilities: {
        display: { label: 'Codex', mark: 'codex' },
        models: { owner: 'harness', wires: ['responses'], routeSwitch: 'all', serviceThinking: true },
        tools: { shell: true },
        session: { cancel: true, resume: true, fork: true, clear: false },
        attachments: { images: true, files: true },
      },
      catalogue: {
        options: [codexOwnModels, codexOwnThinking],
        perModel: [],
        reportedAt: '2026-12-12T00:00:00.000Z',
        source: 'check',
      },
      serviceOptions: [
        { providerId: 'openai', model: 'gpt-6.2-sol', options: [gatewayOption('~default', ['low', 'high', 'max'])], source: 'declared' },
        { providerId: 'openai', model: 'chat-latest', options: [gatewayOption('~default', ['low', 'medium'])], source: 'declared' },
      ],
    } as unknown as HarnessInfo
    const gatewayCatalog: HostCatalog = {
      harnesses: [codexHarness],
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          kind: 'openai-responses',
          models: ['gpt-6.2-sol', 'chat-latest', 'chatgpt-image-latest'],
          defaultModel: 'gpt-6.2-sol',
          modelCapabilities: {
            'gpt-6.2-sol': { thinking: ['low', 'high', 'max'] },
            'chat-latest': { thinking: ['low', 'medium'] },
          },
        },
      ],
      workspaces: [],
      defaults: { harnessId: 'codex', mode: 'agent', workspaceId: 'default' },
    }
    const managed: Array<string | undefined> = []
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const shownLevels = () => {
      const fixed = container.querySelector<HTMLElement>('.ui-board-level-value')
      if (fixed) return [fixed.textContent ?? '']
      return [...container.querySelectorAll<HTMLElement>('.ui-board-level')].map(
        item => `${item.getAttribute('aria-checked') === 'true' ? '✓' : ''}${item.getAttribute('aria-label')}`,
      )
    }
    const levelButton = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('.ui-board-level')].find(item => item.getAttribute('aria-label') === label)!
    const rowOf = (label: string) => container.querySelector<HTMLButtonElement>(`.ui-board-item[data-label="${label}"]`)!
    try {
      // 1. Draft: clicking a thinking level on the already-selected gateway model updates choice, and clicking 默认 reverts it.
      let latestChoice: ComposerChoice = { mode: 'agent', harnessId: 'codex', config: { '~service': 'openai\u0000gpt-6.2-sol' } }
      function DraftHarness() {
        const [choice, setChoice] = useState<ComposerChoice>(latestChoice)
        return createElement(DraftModelControl, {
          withLevel: true,
          catalog: gatewayCatalog,
          choice,
          onChoice: patch => {
            setChoice(prev => {
              latestChoice = { ...prev, ...patch }
              return latestChoice
            })
          },
          access: { local: true, legacy: false, admin: true, scopes: new Set(['view', 'run', 'admin'] as const) },
          disabled: false,
          onManageModels: providerId => managed.push(providerId),
        })
      }
      act(() => root.render(createElement(DraftHarness)))
      act(() => container.querySelector<HTMLButtonElement>('button.model-picker')!.click())
      expect(shownLevels()).toEqual(['✓默认', 'Low', 'High', 'Max'])

      act(() => levelButton('High').click())
      expect(latestChoice.config).toEqual({ '~service': 'openai\u0000gpt-6.2-sol', reasoning_effort: 'high' })
      expect(shownLevels()).toEqual(['默认', 'Low', '✓High', 'Max'])

      act(() => levelButton('默认').click())
      expect(latestChoice.config).toEqual({ '~service': 'openai\u0000gpt-6.2-sol', reasoning_effort: '~default' })
      expect(shownLevels()).toEqual(['✓默认', 'Low', 'High', 'Max'])

      // Focusing an undeclared service model shows guidance + direct jump to that provider.
      act(() => rowOf('chatgpt-image-latest').focus())
      expect(shownLevels()).toEqual(['默认'])
      const configureLink = [...container.querySelectorAll<HTMLButtonElement>('.model-thinking-setup button')].find(button =>
        button.textContent?.includes('设置思考档位'),
      )!
      expect(configureLink).toBeDefined()
      act(() => configureLink.click())
      expect(managed).toEqual(['openai'])

      // 2. Live session on gateway route: clicking 默认 reverts from High, and focusing another service model previews its declared levels.
      const calls: Array<[string, string]> = []
      const routedModels: SessionConfigOption = {
        id: 'model',
        name: '模型',
        category: 'model',
        currentValue: 'gpt-6.2-sol',
        options: [
          { value: 'gpt-6.2-sol', name: 'gpt-6.2-sol' },
          { value: 'chat-latest', name: 'chat-latest' },
          { value: 'chatgpt-image-latest', name: 'chatgpt-image-latest' },
        ],
      }
      function SessionGatewayHarness() {
        const [config, setConfig] = useState<SessionConfigOption[]>([routedModels, gatewayOption('high', ['low', 'high', 'max'])])
        return createElement(SessionModelControl, {
          withLevel: true,
          catalog: gatewayCatalog,
          harness: codexHarness,
          model: undefined,
          current: undefined,
          onModel() {},
          config,
          busy: null,
          route: { providerId: 'openai', model: 'gpt-6.2-sol', name: 'OpenAI' },
          onConfig: (configId, value) => {
            calls.push([configId, value])
            if (configId === 'reasoning_effort') {
              setConfig(prev => prev.map(item => (item.id === configId ? { ...item, currentValue: value } : item)))
            } else if (configId === 'model') {
              setConfig([
                { ...routedModels, currentValue: value },
                ...(value === 'chat-latest' ? [gatewayOption('~default', ['low', 'medium'])] : []),
              ])
            }
            return Promise.resolve(true)
          },
        })
      }
      act(() => root.render(createElement(SessionGatewayHarness)))
      act(() => container.querySelector<HTMLButtonElement>('button.model-picker')!.click())
      expect(shownLevels()).toEqual(['默认', 'Low', '✓High', 'Max'])

      act(() => levelButton('默认').click())
      expect(calls).toEqual([['reasoning_effort', '~default']])
      expect(shownLevels()).toEqual(['✓默认', 'Low', 'High', 'Max'])

      // Focusing another model on the same service previews its declared levels instead of falling back to 默认.
      act(() => rowOf('chat-latest').focus())
      expect(shownLevels()).toEqual(['✓默认', 'Low', 'Medium'])
      await act(async () => {
        levelButton('Medium').click()
        await Promise.resolve()
      })
      expect(calls.slice(1)).toEqual([
        ['model', 'chat-latest'],
        ['reasoning_effort', 'medium'],
      ])
      expect(shownLevels()).toEqual(['默认', 'Low', '✓Medium'])

      // 3. Live session on Codex's own login: focusing an undeclared gateway model shows 默认, never Codex's own levels.
      const renderOwn = (saving: boolean) =>
        act(() =>
          root.render(
            createElement(SessionModelControl, {
              withLevel: true,
              catalog: gatewayCatalog,
              harness: codexHarness,
              model: undefined,
              current: undefined,
              onModel() {},
              config: [codexOwnModels, codexOwnThinking],
              busy: saving ? 'reasoning_effort' : null,
              ...(saving ? { preview: { values: new Map([['reasoning_effort', 'low']]) } } : {}),
              onPickSettings: vi.fn(),
              onConfig: () => Promise.resolve(true),
            }),
          ),
        )
      renderOwn(true)
      act(() => container.querySelector<HTMLButtonElement>('button.model-picker')!.click())
      expect(shownLevels()).toEqual(['✓Low', 'Medium'])
      expect(levelButton('Medium').getAttribute('aria-disabled')).not.toBe('true')
      const gatewayTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        tab => tab.getAttribute('aria-label') === 'Latch 网关',
      )!
      act(() => gatewayTab.click())
      // While the panel is still accepting local settings, a route change cannot be queued with them.
      expect(rowOf('chat-latest').getAttribute('aria-disabled')).toBe('true')
      renderOwn(false)
      expect(rowOf('chat-latest').getAttribute('aria-disabled')).not.toBe('true')
      act(() => rowOf('chatgpt-image-latest').focus())
      expect(shownLevels()).toEqual(['默认'])
      act(() => rowOf('gpt-6.2-sol').focus())
      expect(shownLevels()).toEqual(['✓默认', 'Low', 'High', 'Max'])
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('prunes unsupported model-following options on AgentDefaults model switch and lets re-picking the default level replace a stale pick', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.startsWith('(max-width:'),
      addEventListener() {},
      removeEventListener() {},
    }))
    const agentHarness: HarnessInfo = {
      ...harness,
      agentContext: { instructions: true, skills: true },
      capabilities: { ...harness.capabilities, tools: { shell: true, mcp: false } },
    } as unknown as HarnessInfo
    const agentCatalog: HostCatalog = {
      ...catalog,
      harnesses: [agentHarness],
      workspaces: [{ id: 'default', name: 'Default', path: '/tmp/ws', isDefault: true }],
    } as unknown as HostCatalog
    const makeAgent = (engineOptions: Record<string, string>): CustomAgentDetail['agent'] => ({
      id: 'agt_1',
      name: 'Latch 推荐官',
      description: '推荐官',
      instructions: '你是推荐官',
      harnessId: 'antigravity',
      mode: 'agent',
      engineOptions,
      avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' },
      skills: [],
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: true,
      revision: 1,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    })
    const access = { device: null, local: true, legacy: false, admin: true, scopes: new Set(['view', 'run', 'admin'] as const) }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const rowOf = (label: string) => container.querySelector<HTMLButtonElement>(`.ui-board-item[data-label="${label}"]`)!
    const levelButton = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('.ui-board-level')].find(item => item.getAttribute('aria-label') === label)!
    try {
      // 1. Switching from Neon (Extra + priority speed) to Carbon (max High, no speed) drops both unsupported options.
      const baseNeon = draftOf(makeAgent({ model: 'neon', thought: 'extra', service_tier: 'priority' }))
      let latest = baseNeon
      function AgentHarness({ initial }: { initial: AgentDraft }) {
        const [draft, setDraft] = useState<AgentDraft>(initial)
        return createElement(AgentDefaults, {
          catalog: agentCatalog,
          draft,
          access,
          disabled: false,
          onDraft: next => {
            latest = next
            setDraft(next)
          },
        })
      }
      act(() => root.render(createElement(AgentHarness, { initial: baseNeon })))
      act(() => container.querySelector<HTMLButtonElement>('button.model-picker')!.click())
      act(() => rowOf('Gemini 4 Carbon').click())
      expect(latest.engineOptions).toEqual({ model: 'carbon' })

      // A supported thinking level (`low`) is preserved when switching from Neon to Carbon.
      const baseNeonLow = draftOf(makeAgent({ model: 'neon', thought: 'low', service_tier: 'priority' }))
      latest = baseNeonLow
      act(() => root.render(createElement(AgentHarness, { initial: baseNeonLow, key: 'supported' })))
      act(() => container.querySelector<HTMLButtonElement>('button.model-picker')!.click())
      act(() => rowOf('Gemini 4 Carbon').click())
      expect(latest.engineOptions).toEqual({ model: 'carbon', thought: 'low' })

      // 2. When an Agent already holds a stale unoffered pick (`thought: 'extra'`) on Carbon (whose catalogue default is `high`),
      // clicking `High` in AgentDefaults replaces `extra` with `high` and produces a non-empty patch.
      const baseStale = draftOf(makeAgent({ model: 'carbon', thought: 'extra' }))
      latest = baseStale
      act(() => root.render(createElement(AgentHarness, { initial: baseStale, key: 'stale' })))
      act(() => container.querySelector<HTMLButtonElement>('button.model-picker')!.click())
      act(() => levelButton('High').click())
      expect(latest.engineOptions).toEqual({ model: 'carbon', thought: 'high' })
      expect(patchOf(baseStale, latest)).toEqual({ engineOptions: { model: 'carbon', thought: 'high' } })
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('flags an unavailable current model in a session, disables it in the list, and triggers a freshness check when opening a draft panel', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
    layer.showPopover ??= () => {}
    layer.hidePopover ??= () => {}
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.startsWith('(max-width:'),
      addEventListener() {},
      removeEventListener() {},
    }))
    const staleConfig: SessionConfigOption[] = [
      {
        id: 'model',
        name: '模型',
        category: 'model',
        currentValue: 'proxy-a-opus',
        options: [
          { value: 'proxy-a-opus', name: 'Proxy A Opus', unavailable: 'Claude 当前没有这个模型，请重新选择' },
          { value: 'proxy-b-sonnet', name: 'Proxy B Sonnet' },
        ],
      },
    ]
    const draftHarness: HarnessInfo = {
      ...harness,
      capabilities: { ...harness.capabilities, tools: { shell: true, mcp: false } },
    } as unknown as HarnessInfo
    const draftCatalog: HostCatalog = { ...catalog, harnesses: [draftHarness] }
    const picks: Array<[string, string]> = []
    const onDraftRead = vi.fn()
    const draftChoice: ComposerChoice = { harnessId: draftHarness.id, mode: 'agent', model: undefined, config: {} }
    const access = { device: null, local: true, legacy: false, admin: true, scopes: new Set(['view', 'run', 'admin'] as const) }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(
              'div',
              { id: 'session-box' },
              createElement(SessionModelControl, {
                withLevel: true,
                catalog,
                harness,
                model: undefined,
                current: undefined,
                onModel() {},
                config: staleConfig,
                busy: null,
                onConfig: async (configId, value) => {
                  picks.push([configId, value])
                  return true
                },
              }),
            ),
            createElement(
              'div',
              { id: 'draft-box' },
              createElement(DraftModelControl, {
                withLevel: true,
                catalog: draftCatalog,
                choice: draftChoice,
                access,
                disabled: false,
                onRead: onDraftRead,
                onChoice() {},
              }),
            ),
          ),
        )
      })
      const sessionTrigger = container.querySelector<HTMLButtonElement>('#session-box button.model-picker')!
      expect(sessionTrigger.querySelector('.latch-glyph-alert')).not.toBeNull()
      expect(sessionTrigger.textContent).toContain('Proxy A Opus')

      act(() => sessionTrigger.click())
      expect(document.body.querySelector('.model-note[data-tone="warn"]')?.textContent).toBe(
        '当前会话原选模型「Proxy A Opus」已不在 Antigravity 的可选列表中，请重新选择模型。',
      )
      const staleRow = document.body.querySelector<HTMLButtonElement>('.ui-board-item[data-label="Proxy A Opus"]')!
      expect(staleRow.disabled || staleRow.getAttribute('aria-disabled') === 'true').toBe(true)
      const freshRow = document.body.querySelector<HTMLButtonElement>('.ui-board-item[data-label="Proxy B Sonnet"]')!
      act(() => freshRow.click())
      expect(picks).toEqual([['model', 'proxy-b-sonnet']])

      const draftTrigger = container.querySelector<HTMLButtonElement>('#draft-box button.model-picker')!
      act(() => draftTrigger.click())
      expect(onDraftRead).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('shows 默认模型 while letting every projected model be selected, and reads once without looping on a model-less session catalogue', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.startsWith('(max-width:'),
      addEventListener() {},
      removeEventListener() {},
    }))
    let catalogueReads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        catalogueReads++
        return new Response(JSON.stringify({ ran: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    )
    const unconfirmedProjected: SessionConfigOption[] = [{ ...models, currentValue: '' }, levels(['low', 'medium', 'high'], 'medium')]
    const modeOnly: SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue: 'turbo',
        source: 'launch',
        options: [{ value: 'turbo', name: '不再询问' }],
      },
    ]
    const makeDegradedHarness = (reportedAt: string): HarnessInfo =>
      ({
        ...harness,
        catalogue: { options: modeOnly, perModel: [], reportedAt, source: 'session' },
        catalogueRead: { when: 'select', modes: true },
      }) as unknown as HarnessInfo
    const picks: Array<[string, string]> = []
    const access = { device: null, local: true, legacy: false, admin: true, scopes: new Set(['view', 'run', 'admin'] as const) }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const renderControls = (currentHarness: HarnessInfo) =>
      root.render(
        createElement(
          'div',
          null,
          createElement(
            'div',
            { id: 'projected-box' },
            createElement(SessionModelControl, {
              withLevel: true,
              catalog,
              harness,
              model: undefined,
              current: undefined,
              onModel() {},
              config: unconfirmedProjected,
              busy: null,
              onConfig: async (configId, value) => {
                picks.push([configId, value])
                return true
              },
            }),
          ),
          createElement(
            'div',
            { id: 'missing-box' },
            createElement(SessionModelControl, {
              withLevel: true,
              catalog: { ...catalog, harnesses: [currentHarness] },
              harness: currentHarness,
              model: undefined,
              current: undefined,
              onModel() {},
              config: modeOnly,
              busy: null,
              catalogueReads: { access },
              onConfig() {},
            }),
          ),
        ),
      )
    try {
      act(() => {
        renderControls(makeDegradedHarness('2026-12-30T00:00:00.000Z'))
      })
      const projectedTrigger = container.querySelector<HTMLButtonElement>('#projected-box button.model-picker')!
      expect(projectedTrigger.textContent).toContain('默认模型')
      act(() => projectedTrigger.click())
      // Even the first option in the catalogue is selectable when the session itself has not confirmed a model yet.
      const firstRow = document.body.querySelector<HTMLButtonElement>('.ui-board-item[data-label="Gemini 4 Neon"]')!
      act(() => firstRow.click())
      expect(picks).toEqual([['model', 'neon']])

      const missingTrigger = container.querySelector<HTMLButtonElement>('#missing-box button.model-picker')!
      await act(async () => {
        missingTrigger.click()
      })
      expect(catalogueReads).toBe(1)
      expect(document.body.textContent).toContain('读取 Antigravity 的模型列表')
      // A subsequent snapshot where `ran: false` left `read.last` empty must not re-fire the read in a loop.
      await act(async () => {
        renderControls(makeDegradedHarness('2026-12-30T00:00:01.000Z'))
      })
      expect(catalogueReads).toBe(1)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('dispatches unprefixed service model IDs when refreshing a gateway route after model-route-changed', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.startsWith('(max-width:'),
      addEventListener() {},
      removeEventListener() {},
    }))
    const routedCatalog: HostCatalog = {
      ...catalog,
      providers: [
        {
          id: 'my-gw',
          name: 'Local Gateway',
          kind: 'openai-responses',
          enabled: true,
          defaultModel: 'gpt-5',
          models: ['gpt-5', 'anthropic/claude-sonnet-4-5'],
        } as unknown as HostCatalog['providers'][number],
      ],
    }
    const prefixedModels: SessionConfigOption = {
      id: 'model',
      name: '模型',
      category: 'model',
      currentValue: 'latch-gateway/gpt-5',
      options: [
        { value: 'latch-gateway/gpt-5', name: 'gpt-5' },
        { value: 'latch-gateway/anthropic/claude-sonnet-4-5', name: 'anthropic/claude-sonnet-4-5' },
      ],
    }
    const routedHarness = {
      ...harness,
      capabilities: {
        ...harness.capabilities,
        models: {
          ...harness.capabilities.models,
          wires: ['responses'],
          routeSwitch: 'any',
        },
      },
    } as unknown as HarnessInfo
    expect(
      resolveRouteServiceModel(
        routedCatalog,
        { providerId: 'my-gw', model: 'gpt-5' },
        {
          id: 'model',
          name: '模型',
          category: 'model',
          currentValue: 'openai/gpt-5-2025-08-07',
          options: [{ value: 'openai/gpt-5-2025-08-07', name: 'GPT-5' }],
        },
        'openai/gpt-5-2025-08-07',
      ),
    ).toBe('gpt-5')
    const picks: Array<[string, string]> = []
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
          createElement(SessionModelControl, {
            withLevel: true,
            catalog: { ...routedCatalog, harnesses: [routedHarness] },
            harness: routedHarness,
            model: undefined,
            current: undefined,
            route: { providerId: 'my-gw', model: 'gpt-5' },
            routeRefreshNeeded: true,
            onModel() {},
            config: [prefixedModels],
            busy: null,
            onConfig: async (configId, value) => {
              picks.push([configId, value])
              return true
            },
          }),
        )
      })
      act(() => {
        container.querySelector<HTMLButtonElement>('button.model-picker')!.click()
      })
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.ui-board-item[data-label="gpt-5"]')!.click()
      })
      expect(picks).toEqual([['model', serviceChoice({ providerId: 'my-gw', model: 'gpt-5' })]])

      act(() => {
        container.querySelector<HTMLButtonElement>('button.model-picker')!.click()
      })
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.ui-board-item[data-label="anthropic/claude-sonnet-4-5"]')!.click()
      })
      expect(picks).toEqual([
        ['model', serviceChoice({ providerId: 'my-gw', model: 'gpt-5' })],
        ['model', serviceChoice({ providerId: 'my-gw', model: 'anthropic/claude-sonnet-4-5' })],
      ])
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})
