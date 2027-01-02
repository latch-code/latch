import { describe, expect, it } from 'vitest'
import { testHarness } from '@latch-code/testkit'
import {
  LADDER_MODE,
  type DeviceScope,
  type DispatchProfile,
  type HarnessInfo,
  type ProviderSummary,
  type SessionConfigOption,
  type TeamPresetLead,
} from '@latch-code/protocol'
import { buildDispatchProfiles } from '../src/dispatch-profiles.ts'

const service: ProviderSummary = {
  id: 'saved',
  name: '工作服务',
  kind: 'openai-responses',
  models: ['core', 'small'],
  defaultModel: 'core',
  modelCapabilities: { core: { thinking: ['low', 'high'] } },
}
const standard = testHarness('standard', { kind: 'builtin', label: 'Latch 内置' })
const scopes: DeviceScope[] = ['view', 'run', 'approve:standard']
const option = (id: string, category: string, ...values: string[]): SessionConfigOption => ({
  id,
  category,
  name: id,
  currentValue: values[0]!,
  options: values.map(value => ({ value, name: value })),
})

function codex() {
  const own = option('model', 'model', 'core', 'other')
  own.options.push({ value: 'blocked', name: 'blocked', unavailable: '策略禁止' })
  const harness = testHarness('codex', {
    permission: {
      approvals: 'prompts',
      readback: 'mode',
      startMode: 'read-only',
      modes: ['read-only', 'workspace-write', 'agent', 'agent-full-access', 'unknown'],
      modeTiers: {
        'read-only': { tier: 'ask', line: '改文件先问你' },
        'workspace-write': { tier: 'rule', line: '直接改项目内文件' },
        agent: { tier: 'model', line: '自动审查' },
        'agent-full-access': { tier: 'never', line: '完全访问' },
      },
    },
    catalogue: {
      source: 'check',
      reportedAt: '2026-11-30T12:00:00Z',
      cliStartMode: 'agent-full-access',
      options: [own, option('reasoning_effort', 'thought_level', 'low', 'medium')],
      perModel: [
        {
          model: 'other',
          options: [option('reasoning_effort', 'thought_level', 'high'), option('service_tier', 'model_config', 'default', 'priority')],
        },
      ],
    },
    serviceOptions: [
      {
        providerId: 'saved',
        model: 'core',
        source: 'declared',
        options: [option('reasoning_effort', 'thought_level', '~default', 'high')],
      },
    ],
  })
  harness.capabilities.models.wires = ['responses']
  return harness
}

const profiles = (harnesses: HarnessInfo[] = [standard, codex()], providers: ProviderSummary[] = [service], granted = scopes) =>
  buildDispatchProfiles({ harnesses, providers, defaultHarnessId: 'standard', scopes: granted })

describe('dispatch choices from the Host catalogue', () => {
  it('rechecks only the selected pairs and preserves their exact launch configuration', () => {
    const harnesses = [standard, codex()]
    const full = profiles(harnesses)
    const modelId = full.catalog.harnesses[0]!.models[0]!.id
    const selected = [{ harnessId: standard.id, modelId, effort: 'high', permission: 'ask' as const }]
    const narrow = buildDispatchProfiles({ harnesses, providers: [service], scopes, defaultHarnessId: standard.id, selected })
    expect(narrow.catalog.harnesses.map(h => h.models.map(m => m.id))).toEqual([[modelId]])
    expect(narrow.resolve(selected[0]!)).toEqual(full.resolve(selected[0]!))
    expect(() => narrow.resolve({ harnessId: standard.id, modelId: full.catalog.harnesses[0]!.models[1]!.id })).toThrow('重新选择')
  })

  it('omits unavailable, unconfigured, non-agent and plugin drivers, and never substitutes a different harness', () => {
    const { catalog, resolve } = profiles(
      [
        standard,
        testHarness('missing', { status: 'unavailable' }),
        testHarness('offer', { offer: { presetId: 'codex' } }),
        testHarness('chat', { modes: ['chat'] }),
        testHarness('third-party', { kind: 'plugin' }),
        codex(),
      ],
      [],
    )
    expect(catalog.harnesses.map(harness => harness.id)).toEqual(['codex'])
    expect(() => resolve({ harnessId: 'standard' })).toThrow('重新选择')
    expect(() => resolve({ harnessId: 'missing' })).toThrow('重新选择')
    expect(resolve({ harnessId: 'codex' })).toEqual({})
  })

  it('converts built-in thinking to a model effort and permission to one valid built-in mode', () => {
    const { catalog, resolve } = profiles()
    const builtIn = catalog.harnesses[0]!
    expect(builtIn.permissions.map(item => item.id)).toEqual(['plan', 'ask', 'rule'])
    expect(builtIn.models[0]!.efforts?.map(item => item.id)).toEqual(['low', 'high'])
    const profile = { harnessId: 'standard', modelId: builtIn.models[0]!.id, effort: 'high', permission: 'rule' } as const
    expect(resolve(profile)).toEqual({
      model: { providerId: service.id, model: 'core', effort: 'high' },
      config: [{ configId: 'mode', value: 'rule' }],
    })
    expect(() => resolve({ ...profile, modelId: builtIn.models[1]!.id })).toThrow('重新选择')
    expect(() => resolve({ ...profile, permission: 'never' } as unknown as DispatchProfile)).toThrow('重新选择')
    const changed = profiles([standard], [{ ...service, models: ['small'] }])
    expect(() => changed.resolve(profile)).toThrow('重新选择')
  })

  it('tells a choice that would start something else apart from the same one, where the catalogue reads alike', () => {
    const model = { providerId: service.id, model: 'core', effort: 'high' }
    const input = { harnesses: [standard, codex()], providers: [service], defaultHarnessId: 'standard', scopes, defaultModel: () => model }
    const first = buildDispatchProfiles(input)
    expect(buildDispatchProfiles(input).starts()).toEqual(first.starts())
    const remapped = codex()
    remapped.permission!.modes = remapped.permission!.modes!.map(mode => (mode === 'read-only' ? 'guarded' : mode))
    remapped.permission!.modeTiers = { ...remapped.permission!.modeTiers, guarded: { tier: 'ask', line: '改文件先问你' } }
    for (const other of [
      { ...input, harnesses: [standard, remapped] },
      { ...input, defaultModel: () => ({ ...model, effort: 'low' }) },
    ]) {
      const next = buildDispatchProfiles(other)
      expect(next.catalog).toEqual(first.catalog)
      expect(next.starts()).not.toEqual(first.starts())
    }
  })

  it('retains a project default when the permission alone is selected and rejects a vanished default', () => {
    const model = { providerId: service.id, model: 'core', effort: 'high' }
    const input = { harnesses: [standard], providers: [service], defaultHarnessId: 'standard', scopes, defaultModel: () => model }
    const { catalog, resolve } = buildDispatchProfiles(input)
    expect(catalog.harnesses[0]!.efforts?.map(item => item.id)).toEqual(['low', 'high'])
    expect(resolve({ harnessId: 'standard', permission: 'plan' })).toEqual({ model, config: [{ configId: 'mode', value: 'plan' }] })
    expect(resolve({ harnessId: 'standard', effort: 'low' })).toEqual({ model: { ...model, effort: 'low' } })
    const stale = buildDispatchProfiles({ ...input, defaultModel: () => ({ ...model, model: 'removed' }) })
    expect(() => stale.resolve({ harnessId: 'standard' })).toThrow('重新选择')
  })

  it('separates own and service models with the same name and enforces the exact pair’s choices', () => {
    const { catalog, resolve } = profiles([codex()])
    const harness = catalog.harnesses[0]!
    const own = harness.models.find(item => item.label === 'core')!
    const routed = harness.models.find(item => item.label === '工作服务 · core')!
    expect(own.id).not.toBe(routed.id)
    expect(harness.models.some(item => item.label === 'blocked')).toBe(false)
    expect(own.efforts?.map(item => item.id)).toEqual(['low', 'medium'])
    expect(routed.efforts?.map(item => item.id)).toEqual(['high'])
    const profile = { harnessId: harness.id, modelId: own.id, effort: 'medium', permission: 'rule' } as const
    expect(resolve(profile)).toEqual({
      ownModel: true,
      config: [
        { configId: 'model', value: 'core' },
        { configId: 'reasoning_effort', value: 'medium' },
        { configId: LADDER_MODE, value: 'workspace-write' },
      ],
    })
    expect(resolve({ harnessId: harness.id, modelId: routed.id, effort: 'high' })).toEqual({
      model: { providerId: service.id, model: 'core' },
      config: [{ configId: 'reasoning_effort', value: 'high' }],
    })
    expect(() => resolve({ ...profile, modelId: routed.id })).toThrow('重新选择')
    expect(() => resolve({ ...profile, modelId: 'core' })).toThrow('重新选择')
    const disconnected = codex()
    disconnected.capabilities.models.wires = []
    expect(() => profiles([disconnected]).resolve({ harnessId: harness.id, modelId: routed.id })).toThrow('重新选择')
  })

  it('checks the current scope and declared mode ladder, excluding wider modes and unavailable values', () => {
    const restricted = profiles([standard, codex()], [service], ['view', 'run', 'approve:elevated'])
    for (const harness of restricted.catalog.harnesses) {
      expect(harness.permissions.map(item => item.id)).not.toContain('rule')
      expect(() => restricted.resolve({ harnessId: harness.id, permission: 'rule' })).toThrow('常规编辑')
    }
    const driver = codex()
    const mode = option('mode', 'mode', 'read-only', 'agent', 'agent-full-access', 'unknown')
    mode.options.push({ value: 'workspace-write', name: '允许写入', unavailable: '不可用' })
    driver.catalogue!.options.push(mode)
    const { catalog, resolve } = profiles([driver])
    expect(catalog.harnesses[0]!.permissions.map(item => item.id)).toEqual(['ask'])
    expect(resolve({ harnessId: driver.id, permission: 'ask' })).toEqual({ config: [{ configId: LADDER_MODE, value: 'read-only' }] })
    expect(() => resolve({ harnessId: driver.id, permission: 'rule' })).toThrow('重新选择')
    driver.permission!.startMode = 'agent-full-access'
    expect(profiles([driver]).catalog.harnesses).toEqual([])
  })

  it('maps a team preset through the selected model’s own settings, preserving stale picks for review', () => {
    const { fromPreset, resolve } = profiles()
    const role: TeamPresetLead = {
      harnessId: 'codex',
      config: [{ configId: 'model', value: 'other' }],
      thinking: 'high',
      speed: 'fast',
      permissionTier: 'ask',
    }
    const profile = fromPreset(role, role.harnessId)
    expect(resolve(profile, role)).toEqual({
      ownModel: true,
      config: [
        { configId: 'model', value: 'other' },
        { configId: 'reasoning_effort', value: 'high' },
        { configId: 'service_tier', value: 'priority' },
        { configId: LADDER_MODE, value: 'read-only' },
      ],
    })
    const stale = fromPreset({ ...role, config: [{ configId: 'model', value: 'gone' }] }, 'codex')
    expect(stale.modelId).toBeDefined()
    expect(() => resolve(stale)).toThrow('重新选择')
    const builtin = fromPreset({ harnessId: 'standard', model: { providerId: service.id, model: 'core', effort: 'removed' } }, 'standard')
    expect(builtin.effort).toBe('removed')
    expect(() => resolve(builtin)).toThrow('重新选择')
  })

  it('never turns on Claude’s paid fast mode for a role, by its speed or by a saved pick', () => {
    const claude = testHarness('claude-agent', {
      permission: codex().permission!,
      catalogue: {
        source: 'session',
        reportedAt: '2026-11-30T12:00:00Z',
        options: [option('model', 'model', 'sonnet'), option('fast', 'model_config', 'off', 'on')],
        perModel: [],
      },
    })
    const { fromPreset, resolve } = profiles([claude])
    const role: TeamPresetLead = { harnessId: claude.id, speed: 'fast', permissionTier: 'ask' }
    for (const each of [role, { ...role, config: [{ configId: 'fast', value: 'on' }] }])
      expect(resolve(fromPreset(each, claude.id), each)).toEqual({ config: [{ configId: LADDER_MODE, value: 'read-only' }] })
  })
})
