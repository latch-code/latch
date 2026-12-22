import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { deliverPiGateway, piGatewayBudget, piGatewayStartupFailure } from '../src/profiles/pi-gateway.ts'

describe('pi gateway operating budgets', () => {
  it('leaves missing bounds for the exact official catalog rather than inventing a capacity', () => {
    expect(piGatewayBudget({})).toBeUndefined()
  })

  it('accepts explicit positive bounds including the documented maxima', () => {
    expect(piGatewayBudget({ PI_GATEWAY_CONTEXT_TOKENS: '32768', PI_GATEWAY_OUTPUT_TOKENS: '4096' })).toEqual({
      contextTokens: 32768,
      outputTokens: 4096,
    })
    expect(piGatewayBudget({ PI_GATEWAY_CONTEXT_TOKENS: '16777216', PI_GATEWAY_OUTPUT_TOKENS: '1048576' })).toEqual({
      contextTokens: 16777216,
      outputTokens: 1048576,
    })
  })

  it.each([
    ['0', '1'],
    ['10', '11'],
    ['1.2', '1'],
    ['1e6', '1'],
    ['-1', '1'],
    [' 10', '1'],
    ['16777217', '1'],
    ['16777216', '1048577'],
    ['NaN', '1'],
    ['Infinity', '1'],
    ['10', undefined],
    [undefined, '1'],
  ])('refuses invalid context %s and output %s before starting an Agent', (context, output) => {
    const env = {
      ...(context === undefined ? {} : { PI_GATEWAY_CONTEXT_TOKENS: context }),
      ...(output === undefined ? {} : { PI_GATEWAY_OUTPUT_TOKENS: output }),
    }
    expect(() => piGatewayBudget(env)).toThrow(expect.objectContaining({ code: 'invalid-gateway-budget' }))
  })

  it('maps only its own fixed startup marker to an actionable message, never copies arbitrary stderr', () => {
    expect(piGatewayStartupFailure('unrelated private output')).toBeUndefined()
    expect(piGatewayStartupFailure('Error: LATCH_PI_GATEWAY_BUDGET_REQUIRED\nprivate data')).toContain('PI_GATEWAY_CONTEXT_TOKENS')
    expect(piGatewayStartupFailure('Error: LATCH_PI_GATEWAY_BUDGET_REQUIRED\nprivate data')).not.toContain('private data')
  })
})

it.each(['chat-completions', 'responses', 'anthropic-messages'] as const)(
  'runs the delivered pi extension for %s with scoped streaming, bounded output and an in-memory credential across reloads',
  async wire => {
    const root = await mkdtemp(join(tmpdir(), 'latch-pi-gateway-extension-'))
    const file = join(root, 'pi-gateway.mjs')
    const url = pathToFileURL(file).href
    const key = `lmg1.${'g'.repeat(43)}`
    try {
      const module = join(root, 'node_modules', '@earendil-works', 'pi-ai')
      await mkdir(module, { recursive: true })
      await writeFile(
        join(module, 'package.json'),
        JSON.stringify({
          type: 'module',
          exports: { './providers/all': './catalog.mjs', './models': './models.mjs', './compat': './stream.mjs' },
        }),
      )
      await writeFile(join(module, 'catalog.mjs'), 'export const getBuiltinProviders = () => []; export const getBuiltinModels = () => [];')
      await writeFile(join(module, 'models.mjs'), 'export const clampThinkingLevel = (_model, level) => level;')
      await writeFile(
        join(module, 'stream.mjs'),
        'const api = () => ({ streamSimple: (model, context, options) => ({ model, context, options }) }); export { api as openAICompletionsApi, api as openAIResponsesApi, api as anthropicMessagesApi };',
      )
      const launch = deliverPiGateway(
        {
          baseURL: 'http://127.0.0.1:1234',
          file: name => join(root, name),
          models: [{ id: 'service-only', capabilities: { vision: true, thinking: ['low', 'high', 'xhigh'] } }],
          budget: { contextTokens: 32768, outputTokens: 4096 },
        },
        { providerId: 'service', model: 'service-only', wire, origin: 'https://example.invalid' },
      )
      await writeFile(file, launch.files!['pi-gateway.ts']!)
      await writeFile(join(root, 'pi-gateway.json'), launch.files!['pi-gateway.json']!)
      expect(JSON.stringify(launch)).not.toContain(key)
      const extension = (await import(url)) as { default: (pi: object) => void }
      const registerProvider = vi.fn()
      const pi = { registerProvider }
      vi.stubEnv('LMG_TOKEN', key)
      extension.default(pi)
      expect(process.env.LMG_TOKEN).toBeUndefined()
      expect(registerProvider).toHaveBeenCalledWith(
        'latch-gateway',
        expect.objectContaining({
          apiKey: key,
          models: [expect.objectContaining({ id: 'service-only', input: ['text', 'image'], contextWindow: 32768, maxTokens: 4096 })],
        }),
      )
      extension.default(pi)
      expect(registerProvider).toHaveBeenCalledTimes(2)
      type Delegate = {
        model: { contextWindow: number; maxTokens: number }
        options: { maxTokens: number; onPayload: (payload: unknown, model?: unknown) => Promise<unknown> }
      }
      const provider = registerProvider.mock.calls[0]![1] as {
        api: string
        streamSimple: (model: object, context: object, options: object) => Delegate
      }
      const model = { provider: 'latch-gateway', api: provider.api, id: 'service-only', contextWindow: 999999, maxTokens: 99999 }
      const delegated = provider.streamSimple(model, {}, { reasoning: 'low', maxTokens: 90000 })
      expect(delegated.model).toMatchObject({ contextWindow: 32768, maxTokens: 4096 })
      expect(delegated.options.maxTokens).toBe(4096)
      const field = wire === 'responses' ? 'max_output_tokens' : wire === 'chat-completions' ? 'max_completion_tokens' : 'max_tokens'
      const payload = { model: 'service-only', [field]: 90000 }
      expect(await delegated.options.onPayload(payload)).toEqual({ model: 'service-only', [field]: 4096 })
      const deleted = provider.streamSimple(model, {}, { reasoning: 'low', onPayload: () => ({ model: 'service-only' }) })
      expect(await deleted.options.onPayload(payload)).toMatchObject({ [field]: 4096 })
      const tampered = provider.streamSimple(model, {}, { reasoning: 'low', onPayload: () => ({ model: 'other' }) })
      await expect(tampered.options.onPayload(payload)).rejects.toThrow('model payload is unavailable')
      expect(() => provider.streamSimple({ ...model, provider: 'other' }, {}, { reasoning: 'low' })).toThrow('model is unavailable')
      const smaller = provider.streamSimple({ ...model, contextWindow: 8192, maxTokens: 1024 }, {}, { reasoning: 'low', maxTokens: 512 })
      expect(smaller.model).toMatchObject({ contextWindow: 8192, maxTokens: 512 })
    } finally {
      vi.unstubAllEnvs()
      Reflect.deleteProperty(globalThis, Symbol.for(`${url}:gateway-token`))
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('sizes a model the catalogue does not know by its declared window, with pi’s default output bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-pi-gateway-declared-'))
  const file = join(root, 'pi-gateway.mjs')
  const url = pathToFileURL(file).href
  try {
    const module = join(root, 'node_modules', '@earendil-works', 'pi-ai')
    await mkdir(module, { recursive: true })
    await writeFile(
      join(module, 'package.json'),
      JSON.stringify({
        type: 'module',
        exports: { './providers/all': './catalog.mjs', './models': './models.mjs', './compat': './stream.mjs' },
      }),
    )
    await writeFile(join(module, 'catalog.mjs'), 'export const getBuiltinProviders = () => []; export const getBuiltinModels = () => [];')
    await writeFile(join(module, 'models.mjs'), 'export const clampThinkingLevel = (_model, level) => level;')
    await writeFile(
      join(module, 'stream.mjs'),
      'const api = () => ({}); export { api as openAICompletionsApi, api as openAIResponsesApi, api as anthropicMessagesApi };',
    )
    const launch = deliverPiGateway(
      {
        baseURL: 'http://127.0.0.1:1234',
        file: name => join(root, name),
        models: [
          { id: 'declared', capabilities: { contextTokens: 64_000 } },
          { id: 'tiny', capabilities: { contextTokens: 8_192 } },
          { id: 'unknown' },
          { id: 'unknown[1m]' },
        ],
      },
      { providerId: 'service', model: 'declared', wire: 'chat-completions', origin: 'https://example.invalid' },
    )
    await writeFile(file, launch.files!['pi-gateway.ts']!)
    await writeFile(join(root, 'pi-gateway.json'), launch.files!['pi-gateway.json']!)
    const extension = (await import(url)) as { default: (pi: object) => void }
    const registerProvider = vi.fn()
    vi.stubEnv('LMG_TOKEN', `lmg1.${'d'.repeat(43)}`)
    extension.default({ registerProvider })
    const models = (registerProvider.mock.calls[0]![1] as { models: Array<{ id: string; contextWindow: number; maxTokens: number }> })
      .models
    // A model with neither a declaration nor a catalogue entry takes Latch's default window: 1M for a 1M variant, else 512K.
    expect(models.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxTokens }))).toEqual([
      { id: 'declared', contextWindow: 64_000, maxTokens: 16_384 },
      { id: 'tiny', contextWindow: 8_192, maxTokens: 8_192 },
      { id: 'unknown', contextWindow: 512_000, maxTokens: 16_384 },
      { id: 'unknown[1m]', contextWindow: 1_000_000, maxTokens: 16_384 },
    ])
  } finally {
    vi.unstubAllEnvs()
    Reflect.deleteProperty(globalThis, Symbol.for(`${url}:gateway-token`))
    await rm(root, { recursive: true, force: true })
  }
})

it('clamps catalog maxTokens to a smaller declared contextWindow and forwards clamped reasoning level', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-pi-gateway-clamp-'))
  const file = join(root, 'pi-gateway.mjs')
  const url = pathToFileURL(file).href
  try {
    const module = join(root, 'node_modules', '@earendil-works', 'pi-ai')
    await mkdir(module, { recursive: true })
    await writeFile(
      join(module, 'package.json'),
      JSON.stringify({
        type: 'module',
        exports: { './providers/all': './catalog.mjs', './models': './models.mjs', './compat': './stream.mjs' },
      }),
    )
    await writeFile(
      join(module, 'catalog.mjs'),
      `export const getBuiltinProviders = () => ['anthropic'];
export const getBuiltinModels = () => [{ id: 'claude-sonnet-4-5', api: 'anthropic-messages', contextWindow: 200000, maxTokens: 64000 }];`,
    )
    await writeFile(
      join(module, 'models.mjs'),
      `export const clampThinkingLevel = (_model, level) => (level === 'xhigh' ? 'high' : level === 'minimal' ? 'off' : level);`,
    )
    await writeFile(
      join(module, 'stream.mjs'),
      'const api = () => ({ streamSimple: (model, context, options) => ({ model, context, options }) }); export { api as openAICompletionsApi, api as openAIResponsesApi, api as anthropicMessagesApi };',
    )
    const launch = deliverPiGateway(
      {
        baseURL: 'http://127.0.0.1:1234',
        file: name => join(root, name),
        models: [{ id: 'claude-sonnet-4-5', capabilities: { contextTokens: 32_768, thinking: ['low', 'high'] } }],
      },
      { providerId: 'service', model: 'claude-sonnet-4-5', wire: 'anthropic-messages', origin: 'https://example.invalid' },
    )
    await writeFile(file, launch.files!['pi-gateway.ts']!)
    await writeFile(join(root, 'pi-gateway.json'), launch.files!['pi-gateway.json']!)
    const extension = (await import(url)) as { default: (pi: object) => void }
    const registerProvider = vi.fn()
    vi.stubEnv('LMG_TOKEN', `lmg1.${'c'.repeat(43)}`)
    extension.default({ registerProvider })
    const provider = registerProvider.mock.calls[0]![1] as {
      api: string
      models: Array<{ id: string; contextWindow: number; maxTokens: number }>
      streamSimple: (model: object, context: object, options: object) => { options: { reasoning?: string; maxTokens: number } }
    }
    expect(provider.models).toEqual([expect.objectContaining({ id: 'claude-sonnet-4-5', contextWindow: 32_768, maxTokens: 32_768 })])
    const base = { provider: 'latch-gateway', api: provider.api, id: 'claude-sonnet-4-5', contextWindow: 32_768, maxTokens: 32_768 }
    expect(provider.streamSimple(base, {}, { reasoning: 'xhigh' }).options.reasoning).toBe('high')
    expect(provider.streamSimple(base, {}, { reasoning: 'minimal' }).options.reasoning).toBeUndefined()
    expect(provider.streamSimple(base, {}, {}).options.reasoning).toBeUndefined()
  } finally {
    vi.unstubAllEnvs()
    Reflect.deleteProperty(globalThis, Symbol.for(`${url}:gateway-token`))
    await rm(root, { recursive: true, force: true })
  }
})
