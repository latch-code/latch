import { describe, expect, it } from 'vitest'
import { directRouteFor, type AgentRecord } from '../src/index.ts'
import { CODEX_ROUTE_CONTEXT, codexRouteCatalog } from '../src/profiles/codex-catalog.ts'
import { pairedModels, prefixedModels } from '../src/profiles/gateway-model.ts'

const saved = (over: Partial<AgentRecord> = {}): AgentRecord => ({
  id: 'opencode',
  name: 'OpenCode',
  presetId: 'opencode',
  command: 'opencode',
  args: ['acp'],
  env: {},
  enabled: true,
  ...over,
})

it('leaves alone every definition that is not exactly what the preset saved on its adapter', async () => {
  for (const record of [
    saved({ args: ['acp', '--print-logs'] }),
    saved({ args: [] }),
    saved({ command: '/opt/tools/opencode' }),
    saved({ env: { OPENCODE_CONFIG: '/tmp/config.json' } }),
    saved({ routeKept: true }),
    saved({ migratedFrom: { command: 'opencode', args: ['acp'] } }),
    saved({ enabled: false }),
    saved({ presetId: 'codex', command: 'codex', args: [] }),
    saved({ presetId: undefined }),
    saved({ id: 'claude', presetId: 'claude-agent', command: 'claude-agent-acp', args: ['--hide-claude-auth'] }),
  ])
    expect(await directRouteFor(record)).toBeUndefined()
})

it('moves nothing while the program cannot be found or its version cannot be read', async () => {
  // No command search and no permission to run programs are set in this test: the preset's own program is unknown.
  expect(await directRouteFor(saved())).toBeUndefined()
  expect(await directRouteFor(saved({ id: 'claude', presetId: 'claude-agent', command: 'claude-agent-acp', args: [] }))).toBeUndefined()
})

describe('native gateway model values', () => {
  it.each(['model', 'vendor/model', 'a,b', '含空格 model', 'quoted"model'])(
    'preserves the complete model ID %s in both native forms',
    id => {
      for (const values of [prefixedModels('latch'), pairedModels('latch')]) expect(values.id(values.value(id))).toBe(id)
    },
  )

  it('does not mistake another provider or a bare display label for its own prefixed model', () => {
    const values = prefixedModels('latch')
    for (const value of ['other/model', 'model', 'not-latch/model', 'latch/', 'latch']) expect(values.id(value)).toBeUndefined()
  })

  it('rejects malformed, empty and foreign dsh model pairs without accepting suffix matches', () => {
    const values = pairedModels('latch')
    for (const value of ['model', '["other","model"]', '["latch",""]', '["latch",4]', '["latch","model","other"]', '{}'])
      expect(values.id(value)).toBeUndefined()
  })
})

describe('codex route catalog', () => {
  const bundled = JSON.stringify({ models: [{ slug: 'gpt-known', context_window: 272_000, kept: { as: 'is' } }] })
  const slugs = (text: string | undefined) =>
    (JSON.parse(text ?? '{"models":[]}') as { models: Array<{ slug: string; context_window: number; max_context_window?: number }> }).models

  it("adds the service's unknown models with their windows and keeps Codex's own entries as they are", () => {
    const catalog = codexRouteCatalog(
      bundled,
      [{ id: 'gpt-known', contextTokens: 64_000 }, { id: 'wide' }, { id: 'declared', contextTokens: 1_000_000 }],
      'declared',
    )
    const models = slugs(catalog)
    expect(models.map(model => model.slug)).toEqual(['gpt-known', 'declared', 'wide'])
    expect(models[0]).toEqual({ slug: 'gpt-known', context_window: 272_000, kept: { as: 'is' } })
    expect(models[1]).toMatchObject({ context_window: 1_000_000, max_context_window: 1_000_000 })
    expect(models[2]).toMatchObject({ context_window: CODEX_ROUTE_CONTEXT, max_context_window: CODEX_ROUTE_CONTEXT })
    expect(models.slice(1).map(model => (model as { supports_search_tool?: boolean }).supports_search_tool)).toEqual([true, true])
  })

  it('builds nothing when Codex knows every model or printed something else', () => {
    expect(codexRouteCatalog(bundled, [{ id: 'gpt-known' }], 'gpt-known')).toBeUndefined()
    expect(codexRouteCatalog('not json', [{ id: 'wide' }], 'wide')).toBeUndefined()
    expect(codexRouteCatalog('{"models":"none"}', [{ id: 'wide' }], 'wide')).toBeUndefined()
  })

  it("cuts a long list after the session's own model", () => {
    const many = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}` }))
    const models = slugs(codexRouteCatalog(bundled, many, 'm99'))
    expect(models).toHaveLength(33)
    expect(models[1]?.slug).toBe('m99')
  })

  it('populates supported_reasoning_levels from declared thinking levels accepted by this Codex binary', () => {
    const bundledWithMax = JSON.stringify({
      models: [
        {
          slug: 'gpt-known',
          context_window: 272_000,
          supported_reasoning_levels: [{ effort: 'max', description: 'Maximum' }],
        },
      ],
    })
    const catalog = codexRouteCatalog(
      bundledWithMax,
      [{ id: 'chat-latest', thinking: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'custom-unknown'] }],
      'chat-latest',
    )
    const added = (JSON.parse(catalog!) as { models: Array<{ slug: string; supported_reasoning_levels: Array<{ effort: string }> }> })
      .models[1]!
    expect(added.slug).toBe('chat-latest')
    expect(added.supported_reasoning_levels.map(item => item.effort)).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

    // Older binaries whose bundled catalog does not list `max` only get baseline effort names.
    const older = codexRouteCatalog(bundled, [{ id: 'chat-latest', thinking: ['low', 'high', 'max'] }], 'chat-latest')
    const olderAdded = (JSON.parse(older!) as { models: Array<{ supported_reasoning_levels: Array<{ effort: string }> }> }).models[1]!
    expect(olderAdded.supported_reasoning_levels.map(item => item.effort)).toEqual(['low', 'high'])
  })
})
