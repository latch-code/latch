import { describe, expect, it } from 'vitest'
import type { SessionConfigOption } from '@latch-code/protocol'
import {
  catalogueReadOf,
  declaredThinking,
  gatewayThinkingLevels,
  modelListCatalogue,
  serviceDeclarationHash,
  shownCatalogue,
  shownServiceOptions,
  startCatalogue,
  withModelOptions,
  withServiceOptions,
} from '../src/catalogue.ts'
import { FALLBACK_PROFILES, HARNESS_PROFILES } from '../src/profiles/index.ts'

const hash = 'a'.repeat(64)
const select = (id: string, category: string, values: string[], name = (value: string) => value): SessionConfigOption => ({
  id,
  name: id,
  category,
  currentValue: values[0]!,
  options: values.map(value => ({ value, name: name(value) })),
})
const built = (options: SessionConfigOption[]) =>
  startCatalogue(undefined, {
    options,
    isMode: () => false,
    startMode: undefined,
    definitionHash: hash,
    launchHash: hash,
    at: 'now',
    source: 'session',
  })

describe('the catalogue a phone receives with every snapshot', () => {
  it('keeps the newest setting for an ID left twice by an old refresh and keeps different settings with the same name', () => {
    const speed = { ...select('service_tier', 'model_config', ['default', 'priority']), name: '速度', currentValue: 'priority' }
    const quality = { ...select('quality', 'model_config', ['default', 'priority']), name: '速度' }
    const stored = built([speed, { ...speed, currentValue: 'default' }, quality])
    expect(shownCatalogue(stored)?.options).toEqual([speed, quality])

    const model = select('model', 'model', ['a', 'b'])
    const settings = { perModel: [], replaces: [speed.id], definitionHash: hash, at: 'then' }
    const refreshed = modelListCatalogue(stored, { ...settings, options: [model, speed] })
    expect(refreshed.options).toEqual([model, speed, quality])
    expect(modelListCatalogue(refreshed, { ...settings, options: [{ ...model, currentValue: 'b' }] }).options).toEqual([
      { ...model, currentValue: 'b' },
      quality,
    ])
  })

  it('keeps a long list of models a person picks from, and leaves out values nobody picks from a list', () => {
    const models = Array.from({ length: 150 }, (_, index) => `provider/model-${index}`)
    const shown = shownCatalogue(built([select('model', 'model', [...models, 'x'.repeat(300)])]))!
    expect(shown.options[0]!.options.map(item => item.value)).toEqual(models)
  })

  it('drops the models seen longest ago, then everything, rather than grow past its size', () => {
    const levels = Array.from({ length: 40 }, (_, index) => `level-${index}`)
    let stored = built([select('model', 'model', ['m0']), select('effort', 'thought_level', levels)])
    for (let model = 1; model < 32; model++)
      stored = {
        ...stored,
        perModel: withModelOptions(stored.perModel, [
          select('model', 'model', [`m${model}`]),
          select('effort', 'thought_level', levels, value => value.repeat(8)),
        ]),
      }
    const shown = shownCatalogue(stored)!
    expect(new TextEncoder().encode(JSON.stringify(shown)).length).toBeLessThanOrEqual(64 * 1024)
    expect(shown.perModel.length).toBeLessThan(stored.perModel.length)
    expect(shown.perModel[0]!.model).toBe('m31')
    // As many models as fit and no fewer: one more would be past the size.
    const oneMore = { ...shown, perModel: stored.perModel.slice(0, shown.perModel.length + 1) }
    expect(shown.perModel).toEqual(stored.perModel.slice(0, shown.perModel.length))
    expect(new TextEncoder().encode(JSON.stringify(oneMore)).length).toBeGreaterThan(64 * 1024)
    const huge = Array.from({ length: 200 }, (_, index) => `${'n'.repeat(200)}${index}`)
    expect(shownCatalogue(built([select('model', 'model', huge, value => value), select('other', 'model_config', huge)]))).toBeUndefined()
  })

  it('preserves cached models and per-model options when a degraded session/new omits the model selector', () => {
    const model = select('model', 'model', ['argon', 'carbon', 'neon'])
    const effort = select('thought_level', 'thought_level', ['low', 'medium', 'high'])
    const mode = select('mode', 'mode', ['default', 'auto'])
    const seeded = withModelOptions([], [{ ...model, currentValue: 'carbon' }, effort])
    const prior = {
      ...built([model, effort, mode]),
      perModel: seeded,
      source: 'check' as const,
    }
    const afterDegraded = startCatalogue(prior, {
      options: [{ ...mode, currentValue: 'auto' }],
      isMode: option => option.category === 'mode',
      startMode: 'default',
      definitionHash: hash,
      launchHash: hash,
      at: 'later',
      source: 'session',
    })
    expect(afterDegraded.options.map(option => option.id)).toEqual(['model', 'thought_level', 'mode'])
    expect(afterDegraded.options.find(option => option.id === 'mode')?.currentValue).toBe('default')
    expect(afterDegraded.perModel).toEqual(seeded)
    expect(afterDegraded.source).toBe('check')
  })
})

describe("when a draft reads a Harness's lists by itself", () => {
  it('prefetches once per confirmed definition across all built-in profiles, while honouring an explicit request-only rule', () => {
    const rule = (presetId: string) => catalogueReadOf(HARNESS_PROFILES.get(presetId))
    // Codex's model/list opens no thread, on its own app-server and through the adapter's; it reports no modes.
    expect(rule('codex')).toEqual({ when: 'select', modes: false })
    expect(catalogueReadOf(FALLBACK_PROFILES.get('codex'))).toEqual({ when: 'select', modes: false })
    // Grok Build's answer to initialize lists its models and thinking; that process opens no session.
    expect(rule('grok')).toEqual({ when: 'select', modes: false })
    // Empty private-folder reads with no prompt report models, thinking, modes and commands once per definition.
    for (const presetId of ['dsh', 'cursor', 'opencode', 'goose', 'qwen', 'pi', 'claude-agent', 'antigravity'])
      expect(rule(presetId)).toEqual({ when: 'select', modes: true })
    expect(catalogueReadOf(FALLBACK_PROFILES.get('claude-agent'))).toEqual({ when: 'select', modes: true })
    // Copilot and presets not yet checked on live binaries read only when asked.
    for (const presetId of [
      'copilot',
      'kimi',
      'kiro',
      'kilo',
      'cline',
      'auggie',
      'droid',
      'devin',
      'codebuddy',
      'hermes',
      'mimo',
      'qoder',
      'omp',
      'mistral-vibe',
    ])
      expect(rule(presetId), presetId).toEqual({ when: 'request', modes: true })
    // An explicit request-only profile still stays manual until requested.
    expect(catalogueReadOf({ catalogueRead: { when: 'request' } })).toEqual({ when: 'request', modes: true })
    // A command with no profile was confirmed as the program to run, and its empty session runs no turn either.
    expect(catalogueReadOf(undefined)).toEqual({ when: 'select', modes: true })
    // Every preset decides; none is left to the default.
    expect([...HARNESS_PROFILES.keys()].sort()).toEqual([
      'antigravity',
      'auggie',
      'claude-agent',
      'cline',
      'codebuddy',
      'codex',
      'copilot',
      'cursor',
      'devin',
      'droid',
      'dsh',
      'goose',
      'grok',
      'hermes',
      'kilo',
      'kimi',
      'kiro',
      'mimo',
      'mistral-vibe',
      'omp',
      'opencode',
      'pi',
      'qoder',
      'qwen',
    ])
  })
})

describe('options remembered for a model of a service', () => {
  const entry = (model: string, options: SessionConfigOption[]) => ({
    definitionHash: hash,
    providerId: 'svc',
    model,
    declarationHash: hash,
    options,
    reportedAt: 'x',
  })

  it('keys the declaration the same whether a field is absent or empty, and on what it declares only', () => {
    const plain = serviceDeclarationHash({ entry: 'responses' })
    expect(serviceDeclarationHash({ entry: 'responses', upstream: 'responses', capabilities: { thinking: [] } })).toBe(plain)
    expect(serviceDeclarationHash({ entry: 'responses', upstream: 'chat-completions' })).not.toBe(plain)
    expect(serviceDeclarationHash({ entry: 'responses', capabilities: { thinking: ['high'] } })).not.toBe(plain)
    expect(serviceDeclarationHash({ entry: 'responses', capabilities: { vision: true } })).not.toBe(plain)
  })

  it('keeps only what follows the model, newest first, one entry per pair, and shows only pairs with a choice', () => {
    const effort = select('effort', 'thought_level', ['low', 'high'])
    const one = withServiceOptions(undefined, entry('a', [select('model', 'model', ['a']), select('mode', 'mode', ['x']), effort]))
    expect(one[0]!.options).toEqual([effort])
    const two = withServiceOptions(one, entry('b', [select('effort', 'thought_level', ['default'])]))
    expect(withServiceOptions(two, entry('a', [effort])).map(item => item.model)).toEqual(['a', 'b'])
    const shown = shownServiceOptions(
      two.map(item => ({ providerId: item.providerId, model: item.model, options: item.options, source: 'session' })),
    )
    expect(shown?.map(item => item.model)).toEqual(['a'])
    expect(shownServiceOptions([])).toBeUndefined()

    // Declared options across many models are bounded by the 64 KiB byte cap rather than the 32-entry store cap.
    const many = Array.from({ length: 40 }, (_, index) => ({
      providerId: 'svc',
      model: `m-${index}`,
      options: [select('effort', 'thought_level', ['~default', 'low', 'high'])],
      source: 'declared' as const,
    }))
    expect(shownServiceOptions(many)).toHaveLength(40)
  })

  it('shows the first pairs that fit in 64 KiB, the same ones as measuring the whole list would', () => {
    const pairs = (count: number, name: (index: number) => string) =>
      Array.from({ length: count }, (_, index) => ({
        providerId: 'svc',
        model: name(index),
        options: [select('effort', 'thought_level', ['~default', 'low', 'high'])],
        source: 'declared' as const,
      }))
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    // A model name of several bytes a character, and of a length that differs from pair to pair.
    for (const name of [(index: number) => `m-${index}`, (index: number) => `模型-${'长'.repeat(index % 7)}-${index}`]) {
      const many = pairs(3_000, name)
      const shown = shownServiceOptions(many)!
      expect(shown).toEqual(many.slice(0, shown.length))
      expect(shown.length).toBeLessThan(many.length)
      expect(bytes(shown)).toBeLessThanOrEqual(64 * 1024)
      expect(bytes(many.slice(0, shown.length + 1))).toBeGreaterThan(64 * 1024)
    }
    // A single pair too large to send leaves nothing.
    const huge = [
      {
        ...pairs(1, () => 'm')[0]!,
        options: [
          select(
            'effort',
            'thought_level',
            Array.from({ length: 4_000 }, (_, i) => `level-${i}`),
          ),
        ],
      },
    ]
    expect(shownServiceOptions(huge)).toBeUndefined()
  })
})

describe('thinking on a gateway model', () => {
  const claude = (currentValue: string): SessionConfigOption => ({
    ...select('effort', 'thought_level', ['default', 'low', 'medium', 'high', 'xhigh', 'max']),
    currentValue,
  })

  it('lets the gateway decide on a converted Anthropic route or a declared model, and leaves a plain forward alone', () => {
    expect(gatewayThinkingLevels({ entry: 'anthropic-messages', upstream: 'chat-completions', levels: ['high', 'max'] })).toEqual([
      'high',
      'max',
    ])
    expect(gatewayThinkingLevels({ entry: 'anthropic-messages', upstream: 'chat-completions' })).toEqual([])
    expect(gatewayThinkingLevels({ entry: 'anthropic-messages', levels: ['max'] })).toEqual(['max'])
    expect(gatewayThinkingLevels({ entry: 'anthropic-messages', upstream: 'anthropic-messages' })).toBeUndefined()
    expect(gatewayThinkingLevels({ entry: 'chat-completions', upstream: 'responses', levels: ['high'] })).toBeUndefined()
  })

  it('offers 默认 and the declared levels only, and reads a level the model lacks as 默认', () => {
    expect(declaredThinking(claude('max'), ['high', 'max'], 'default')).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'default' }, { value: 'high' }, { value: 'max' }],
    })
    expect(declaredThinking(claude('max'), ['high'], 'default')).toMatchObject({
      currentValue: 'default',
      options: [{ value: 'default' }, { value: 'high' }],
    })
    expect(declaredThinking(claude('high'), [], 'default')).toBeUndefined()
    expect(declaredThinking(claude('high'), ['none'], 'default')).toBeUndefined()
    expect(declaredThinking(select('effort', 'thought_level', ['low', 'high']), ['high'], 'default')).toBeUndefined()
  })
})
