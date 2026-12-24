import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import type { HarnessPlugin } from '@latch-code/sdk'
import { PluginRegistry } from '@latch-code/core'
import { standardHarnessDriver } from '@latch-code/host/plugins/standard'

function plugin(dispose = vi.fn()): HarnessPlugin {
  return {
    id: 'example',
    name: 'Example',
    version: '1',
    description: 'fixture',
    activate(ctx) {
      ctx.registerProvider({
        id: 'test',
        name: 'Test',
        model: 'test',
        async *stream() {
          yield { type: 'text', text: 'ok' }
        },
      })
      ctx.registerTool({
        name: 'echo',
        description: 'Echo',
        parameters: {},
        requiresApproval: false,
        async execute() {
          return { text: 'ok' }
        },
      })
      ctx.onDispose(dispose)
    },
  }
}

describe('plugin lifecycle', () => {
  it('continues cleanup in awaited reverse order after synchronous and asynchronous failures', async () => {
    const registry = new PluginRegistry()
    const order: string[] = []
    registry.register({
      ...plugin(),
      activate(ctx) {
        ctx.onDispose(() => {
          order.push('first')
        })
        ctx.onDispose(async () => {
          order.push('second:start')
          await Promise.resolve()
          order.push('second:end')
          throw new Error('async cleanup')
        })
        ctx.onDispose(() => {
          order.push('third')
          throw new Error('sync cleanup')
        })
      },
    })
    await registry.enable('example')
    await expect(registry.disable('example')).rejects.toMatchObject({
      name: 'AggregateError',
      errors: expect.arrayContaining([
        expect.objectContaining({ message: 'sync cleanup' }),
        expect.objectContaining({ message: 'async cleanup' }),
      ]),
    })
    expect(order).toEqual(['third', 'second:start', 'second:end', 'first'])
    await registry.disable('example')
    expect(order).toHaveLength(4)
  })

  it('pins capabilities for an active run and releases all registrations on disable', async () => {
    const context = new Context()
    const registry = new PluginRegistry(context)
    const dispose = vi.fn()
    registry.register(plugin(dispose))
    await registry.enable('example')
    expect(context.registry.size).toBe(1)
    const lease = registry.acquire('test')
    expect(lease.tools.map(t => t.name)).toEqual(['echo'])
    await expect(registry.disable('example')).rejects.toMatchObject({ code: 'plugin-in-use' })
    lease.release()
    lease.release()
    await registry.disable('example')
    expect(context.registry.size).toBe(0)
    expect(dispose).toHaveBeenCalledOnce()
    expect(() => registry.acquire('test')).toThrow()
    await registry.enable('example')
    const next = registry.acquire('test')
    expect(next.provider.id).toBe('test')
    next.release()
    await registry.close()
    expect(context.registry.size).toBe(0)
  })

  it('rolls back partial activation when a plugin fails', async () => {
    const registry = new PluginRegistry()
    const dispose = vi.fn()
    const fixture = plugin(dispose)
    registry.register({
      ...fixture,
      async activate(ctx) {
        await fixture.activate(ctx)
        throw new Error('bad version')
      },
    })
    await expect(registry.enable('example')).rejects.toThrow('bad version')
    expect(registry.list()[0]).toMatchObject({ enabled: false, capabilities: [] })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('answers about one plugin as the list does, without describing the others', async () => {
    const registry = new PluginRegistry()
    registry.register(plugin(vi.fn()))
    expect(registry.state('example')).toEqual({ enabled: false })
    await registry.enable('example')
    expect(registry.info('example')).toEqual(registry.list().find(item => item.id === 'example'))
    expect(registry.state('example')).toEqual({ enabled: true })
    expect(registry.info('missing')).toBeUndefined()
    expect(registry.state('missing')).toBeUndefined()
  })

  it('keeps the existing provider when replacement activation fails', async () => {
    const registry = new PluginRegistry()
    const previousDispose = vi.fn()
    registry.register(plugin(previousDispose))
    await registry.enable('example')
    const failedDispose = vi.fn()
    await expect(
      registry.replace({
        ...plugin(failedDispose),
        version: '2',
        async activate(ctx) {
          await plugin(failedDispose).activate(ctx)
          throw new Error('new activation failed')
        },
      }),
    ).rejects.toThrow('new activation failed')
    expect(registry.list()[0]).toMatchObject({ version: '1', enabled: true })
    const lease = registry.acquire('test')
    expect(lease.provider.model).toBe('test')
    lease.release()
    expect(previousDispose).not.toHaveBeenCalled()
    expect(failedDispose).toHaveBeenCalledOnce()
    await registry.close()
  })

  it('stages a Cordis generation without admitting leases until its persistence callback commits', async () => {
    const context = new Context()
    const registry = new PluginRegistry(context)
    const previousDispose = vi.fn()
    registry.register(plugin(previousDispose))
    await registry.enable('example')
    let releaseCommit!: () => void
    let enteredCommit!: () => void
    const gate = new Promise<void>(resolve => {
      releaseCommit = resolve
    })
    const entered = new Promise<void>(resolve => {
      enteredCommit = resolve
    })
    const replacement = registry.replace({ ...plugin(), version: '2' }, async () => {
      enteredCommit()
      await gate
    })
    await entered
    expect(context.registry.size).toBe(2)
    expect(registry.list()[0]).toMatchObject({ version: '1', enabled: true })
    expect(() => registry.acquire('test')).toThrow('正在更新')
    expect(previousDispose).not.toHaveBeenCalled()
    releaseCommit()
    await replacement
    expect(registry.list()[0]).toMatchObject({ version: '2', enabled: true })
    expect(context.registry.size).toBe(1)
    expect(previousDispose).toHaveBeenCalledOnce()
    const lease = registry.acquire('test')
    lease.release()
    await registry.close()
  })

  it('disposes the staged fiber and keeps the old generation when persistence fails', async () => {
    const context = new Context()
    const registry = new PluginRegistry(context)
    const oldDispose = vi.fn()
    const newDispose = vi.fn()
    registry.register(plugin(oldDispose))
    await registry.enable('example')
    await expect(
      registry.replace({ ...plugin(newDispose), version: '2' }, async () => {
        throw new Error('disk full')
      }),
    ).rejects.toThrow('disk full')
    expect(context.registry.size).toBe(1)
    expect(registry.list()[0]).toMatchObject({ version: '1', enabled: true })
    expect(newDispose).toHaveBeenCalledOnce()
    expect(oldDispose).not.toHaveBeenCalled()
    const lease = registry.acquire('test')
    lease.release()
    await registry.close()
  })

  it('keeps a Harness plugin leased for the full host lifetime, independently of provider runs, and never lists a mount as a run', async () => {
    const context = new Context()
    const registry = new PluginRegistry(context)
    const dispose = vi.fn()
    const harnessPlugin: HarnessPlugin = {
      id: 'standard-harness',
      name: 'Standard',
      description: 'Fixture',
      version: '1',
      activate(ctx) {
        ctx.registerHarness(standardHarnessDriver)
        ctx.onDispose(dispose)
      },
    }
    registry.register(harnessPlugin)
    await registry.enable('standard-harness')
    expect(registry.list()[0]?.capabilities).toEqual(['harness:standard'])
    const lease = registry.acquireHarness('standard')
    expect(lease.driver).toBe(standardHarnessDriver)
    // Mounted with no session running: the plugin is held, but nothing runs on it.
    expect(registry.list()[0]?.activeRuns).toBe(0)
    await expect(registry.disable('standard-harness')).rejects.toMatchObject({ code: 'plugin-in-use' })
    expect(dispose).not.toHaveBeenCalled()
    lease.release()
    lease.release()
    await registry.disable('standard-harness')
    expect(dispose).toHaveBeenCalledOnce()
    expect(() => registry.acquireHarness('standard')).toThrow()
    expect(context.registry.size).toBe(0)
    await registry.close()
  })

  it('lists only runs as in use: a mount holds the plugin but is not a run', async () => {
    const registry = new PluginRegistry(new Context())
    const base = plugin()
    registry.register({
      ...base,
      activate(ctx) {
        ctx.registerHarness(standardHarnessDriver)
        return base.activate(ctx)
      },
    })
    await registry.enable('example')
    const mount = registry.acquireHarness('standard')
    expect(registry.list()[0]?.activeRuns).toBe(0)
    const run = registry.acquire('test')
    expect(registry.list()[0]?.activeRuns).toBe(1)
    run.release()
    expect(registry.list()[0]?.activeRuns).toBe(0)
    // The mount alone still keeps the plugin from being turned off.
    await expect(registry.disable('example')).rejects.toMatchObject({ code: 'plugin-in-use' })
    mount.release()
    await registry.disable('example')
    await registry.close()
  })

  it('publishes a replacement while the old generation is leased and disposes it after the last release', async () => {
    const context = new Context()
    const log = vi.fn()
    const registry = new PluginRegistry(context, log)
    const oldDispose = vi.fn(() => {
      throw new Error('late cleanup failed')
    })
    const newDispose = vi.fn()
    registry.register(plugin(oldDispose), { managed: 'provider' })
    await registry.enable('example')
    const running = registry.acquire('test')
    const runningProvider = running.provider
    await registry.replace({ ...plugin(newDispose), version: '2' })
    expect(registry.list()).toEqual([expect.objectContaining({ version: '2', enabled: true, managed: 'provider', activeRuns: 1 })])
    expect(context.registry.size).toBe(2)
    const next = registry.acquire('test')
    expect(next.provider).not.toBe(runningProvider)
    next.release()
    // Any generation in use keeps the plugin id busy for disable, unregister and close.
    await expect(registry.disable('example')).rejects.toMatchObject({ code: 'plugin-in-use' })
    await expect(registry.unregister('example')).rejects.toMatchObject({ code: 'plugin-in-use' })
    await expect(registry.close()).rejects.toMatchObject({ code: 'plugin-in-use' })
    expect(oldDispose).not.toHaveBeenCalled()
    running.release()
    running.release()
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('Retired plugin example cleanup failed', expect.anything()))
    expect(oldDispose).toHaveBeenCalledOnce()
    expect(newDispose).not.toHaveBeenCalled()
    expect(registry.list()[0]?.activeRuns).toBe(0)
    await registry.close()
    expect(newDispose).toHaveBeenCalledOnce()
    expect(context.registry.size).toBe(0)
  })

  it('reports a committed replacement as successful when the old generation fails to clean up', async () => {
    const log = vi.fn()
    const registry = new PluginRegistry(new Context(), log)
    registry.register(
      plugin(
        vi.fn(() => {
          throw new Error('old cleanup failed')
        }),
      ),
    )
    await registry.enable('example')
    await expect(registry.replace({ ...plugin(), version: '2' })).resolves.toBeUndefined()
    expect(registry.list()[0]).toMatchObject({ version: '2', enabled: true })
    expect(log).toHaveBeenCalledWith('Replaced plugin example cleanup failed', expect.anything())
    await registry.close()
  })

  it('keeps a disabled plugin disabled across a preserving replace, without activating it', async () => {
    const registry = new PluginRegistry()
    registry.register(plugin(), { managed: 'provider' })
    const activate = vi.fn()
    await registry.replace({ ...plugin(), version: '2', activate }, undefined, { preserveEnabled: true })
    expect(activate).not.toHaveBeenCalled()
    expect(registry.list()[0]).toMatchObject({ version: '2', enabled: false, managed: 'provider', capabilities: [] })
    expect(() => registry.acquire('test')).toThrow()
    await registry.replace({ ...plugin(), version: '3' }, undefined, { preserveEnabled: true })
    expect(registry.list()[0]).toMatchObject({ version: '3', enabled: false })
    await registry.enable('example')
    await registry.replace({ ...plugin(), version: '4' }, undefined, { preserveEnabled: true })
    expect(registry.list()[0]).toMatchObject({ version: '4', enabled: true })
    await registry.close()
  })

  it('leases only the provider plugin for tool-free runs, so tool plugins stay free to change', async () => {
    const registry = new PluginRegistry()
    registry.register({
      id: 'provider',
      name: 'Provider',
      version: '1',
      description: 'fixture',
      activate(ctx) {
        ctx.registerProvider({
          id: 'test',
          name: 'Test',
          model: 'test',
          async *stream() {
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    })
    registry.register({
      id: 'tools',
      name: 'Tools',
      version: '1',
      description: 'fixture',
      activate(ctx) {
        ctx.registerTool({
          name: 'echo',
          description: 'Echo',
          parameters: {},
          requiresApproval: false,
          async execute() {
            return { text: 'ok' }
          },
        })
      },
    })
    await registry.enable('provider')
    await registry.enable('tools')
    const chat = registry.acquire('test', { tools: false })
    expect(chat.tools).toEqual([])
    expect(registry.list().map(item => [item.id, item.activeRuns])).toEqual([
      ['provider', 1],
      ['tools', 0],
    ])
    await registry.disable('tools')
    await registry.enable('tools')
    const agent = registry.acquire('test')
    expect(agent.tools.map(tool => tool.name)).toEqual(['echo'])
    await expect(registry.disable('tools')).rejects.toMatchObject({ code: 'plugin-in-use' })
    chat.release()
    agent.release()
    await registry.close()
  })

  it('lists enabled providers and harnesses and forgets an unregistered plugin', async () => {
    const context = new Context()
    const registry = new PluginRegistry(context)
    const dispose = vi.fn()
    registry.register(plugin(dispose), { managed: 'provider' })
    registry.register(
      {
        id: 'standard-harness',
        name: 'Standard',
        description: 'Fixture',
        version: '1',
        activate(ctx) {
          ctx.registerHarness(standardHarnessDriver)
        },
      },
      { managed: 'core' },
    )
    expect(registry.providers()).toEqual([])
    await registry.enable('example')
    await registry.enable('standard-harness')
    expect(registry.providers().map(provider => provider.id)).toEqual(['test'])
    expect(registry.harnesses()).toEqual([standardHarnessDriver])
    expect(registry.list().map(item => item.managed)).toEqual(['provider', 'core'])
    const lease = registry.acquire('test')
    await expect(registry.unregister('example')).rejects.toMatchObject({ code: 'plugin-in-use' })
    lease.release()
    await registry.unregister('example')
    expect(dispose).toHaveBeenCalledOnce()
    expect(registry.list().map(item => item.id)).toEqual(['standard-harness'])
    expect(registry.providers()).toEqual([])
    await expect(registry.unregister('example')).rejects.toMatchObject({ code: 'plugin-not-found' })
    registry.register(plugin())
    expect(registry.list().find(item => item.id === 'example')).not.toHaveProperty('managed')
    await registry.close()
    expect(context.registry.size).toBe(0)
  })
})

describe('model service offers', () => {
  const offerPlugin = (id: string, offers: Array<Record<string, unknown>>, fail = false): HarnessPlugin => ({
    id,
    name: `Plugin ${id}`,
    version: '1',
    description: 'fixture',
    activate(ctx) {
      for (const offer of offers)
        ctx.registerModelService({ name: 'Runner', kind: 'openai-compatible', endpoint: () => undefined, ...offer } as never)
      if (fail) throw new Error('bad start')
    },
  })

  it('lists each offer with its plugin, unique within a plugin, and forgets them when the plugin stops or fails', async () => {
    const registry = new PluginRegistry()
    registry.register(offerPlugin('one', [{ id: 'runner', endpoint: () => 'http://127.0.0.1:9000/v1' }]))
    registry.register(offerPlugin('two', [{ id: 'runner' }]))
    registry.register(offerPlugin('twice', [{ id: 'runner' }, { id: 'runner' }]))
    registry.register(offerPlugin('broken', [{ id: 'runner' }], true))
    registry.register(offerPlugin('invalid', [{ id: 'Bad ID' }]))
    await registry.enable('one')
    await registry.enable('two')
    await expect(registry.enable('twice')).rejects.toMatchObject({ code: 'model-service-exists' })
    await expect(registry.enable('broken')).rejects.toThrow('bad start')
    await expect(registry.enable('invalid')).rejects.toThrow()
    const listed = registry.modelServices()
    expect(listed.map(item => [item.pluginId, item.pluginName, item.offer.id, item.enabled])).toEqual([
      ['one', 'Plugin one', 'runner', true],
      ['two', 'Plugin two', 'runner', true],
    ])
    expect(await listed[0]!.offer.endpoint({ signal: new AbortController().signal })).toBe('http://127.0.0.1:9000/v1')
    expect(Object.isFrozen(listed[0]!.offer)).toBe(true)
    expect(registry.list().find(item => item.id === 'one')?.capabilities).toEqual(['model-service:runner'])
    expect(registry.list().find(item => item.id === 'broken')?.capabilities).toEqual([])
    await registry.disable('one')
    expect(registry.modelServices().map(item => item.pluginId)).toEqual(['two'])
    await registry.close()
  })
})

describe('Harness offers', () => {
  const offerPlugin = (id: string, offers: Array<Record<string, unknown>>): HarnessPlugin => ({
    id,
    name: `Plugin ${id}`,
    version: '1',
    description: 'fixture',
    activate(ctx) {
      for (const offer of offers) ctx.registerHarnessOffer({ name: 'Vendor', command: 'vendor-acp', args: [], ...offer } as never)
    },
  })

  it('lists each valid offer with its plugin, unique and at most eight per plugin, and forgets them when it stops', async () => {
    const registry = new PluginRegistry()
    registry.register(offerPlugin('one', [{ id: 'vendor', login: { args: ['login'] } }]))
    registry.register(offerPlugin('twice', [{ id: 'vendor' }, { id: 'vendor' }]))
    registry.register(
      offerPlugin(
        'many',
        Array.from({ length: 9 }, (_, index) => ({ id: `v${index}` })),
      ),
    )
    registry.register(offerPlugin('path', [{ id: 'vendor', command: '/bin/sh' }]))
    await registry.enable('one')
    await expect(registry.enable('twice')).rejects.toMatchObject({ code: 'harness-offer-exists' })
    await expect(registry.enable('many')).rejects.toMatchObject({ code: 'harness-offer-limit' })
    await expect(registry.enable('path')).rejects.toThrow()
    const listed = registry.harnessOffers()
    expect(listed.map(item => [item.pluginId, item.offer.id, item.offer.login, item.enabled])).toEqual([
      ['one', 'vendor', { args: ['login'] }, true],
    ])
    expect(Object.isFrozen(listed[0]!.offer)).toBe(true)
    expect(registry.list().find(item => item.id === 'one')?.capabilities).toEqual(['harness-offer:vendor'])
    await registry.disable('one')
    expect(registry.harnessOffers().filter(item => item.enabled)).toEqual([])
    await registry.close()
  })
})

describe('Host methods for a plugin’s pages', () => {
  const methodPlugin = (id: string, methods: Array<Record<string, unknown>>, disposed = vi.fn()): HarnessPlugin => ({
    id,
    name: `Plugin ${id}`,
    version: '1',
    description: 'fixture',
    activate(ctx) {
      for (const method of methods) ctx.registerMethod({ run: () => 'ok', ...method } as never)
      ctx.onDispose(disposed)
    },
  })

  it('checks names, keeps them unique per plugin, fills the defaults and forgets them with the generation', async () => {
    const registry = new PluginRegistry()
    registry.register(
      methodPlugin('one', [{ name: 'status.read' }, { name: 'cache_clear', access: 'view', local: false, timeoutMs: 120_000 }]),
    )
    registry.register(methodPlugin('twice', [{ name: 'a' }, { name: 'a' }]))
    registry.register(methodPlugin('capital', [{ name: 'Status' }]))
    registry.register(methodPlugin('long', [{ name: 'a', timeoutMs: 120_001 }]))
    // The same name in another plugin is its own.
    registry.register(methodPlugin('two', [{ name: 'status.read' }]))
    await registry.enable('one')
    await registry.enable('two')
    await expect(registry.enable('twice')).rejects.toMatchObject({ code: 'plugin-method-exists' })
    await expect(registry.enable('capital')).rejects.toThrow()
    await expect(registry.enable('long')).rejects.toThrow()
    const lease = registry.acquireMethod('one', 'status.read')!
    expect([lease.method.access, lease.method.local, lease.method.timeoutMs]).toEqual(['admin', true, 30_000])
    const other = registry.acquireMethod('one', 'cache_clear')!
    expect(other.method).toMatchObject({ access: 'view', local: false, timeoutMs: 120_000 })
    other.release()
    expect(registry.acquireMethod('one', 'missing')).toBeUndefined()
    await expect(registry.disable('one')).rejects.toMatchObject({ code: 'plugin-in-use' })
    lease.release()
    await registry.disable('one')
    expect(registry.acquireMethod('one', 'status.read')).toBeUndefined()
    await registry.close()
  })

  it('publishes a replacement while a call holds the old generation, and disposes that one after the call', async () => {
    const registry = new PluginRegistry()
    const first = vi.fn()
    registry.register(methodPlugin('one', [{ name: 'a', run: () => 'first' }], first))
    await registry.enable('one')
    const lease = registry.acquireMethod('one', 'a')!
    await registry.replace(methodPlugin('one', [{ name: 'a', run: () => 'second' }]))
    const next = registry.acquireMethod('one', 'a')!
    expect(next.method.run(null, { signal: new AbortController().signal, local: true })).toBe('second')
    next.release()
    expect(first).not.toHaveBeenCalled()
    expect(lease.method.run(null, { signal: new AbortController().signal, local: true })).toBe('first')
    lease.release()
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce())
    await registry.close()
  })
})

describe('plugin settings', () => {
  const declared: HarnessPlugin['settings'] = [
    { key: 'mode', title: 'Mode', type: 'text', default: 'fast' },
    { key: 'token', title: 'Token', type: 'secret' },
  ]
  it('gives each activation a read-only view: declared defaults without a source, then what the source says', async () => {
    const seen: Array<[unknown, unknown, unknown]> = []
    const settingsPlugin: HarnessPlugin = {
      id: 'configured',
      name: 'Configured',
      version: '1',
      description: '',
      settings: declared,
      activate(ctx) {
        seen.push([ctx.settings.get('mode'), ctx.settings.secret('token'), ctx.settings.get('token')])
        expect(Object.isFrozen(ctx.settings)).toBe(true)
        if (ctx.settings.get('mode') === 'broken') throw new Error('refused')
      },
    }
    const registry = new PluginRegistry()
    registry.register(settingsPlugin, { revision: 'a'.repeat(64) })
    await registry.enable('configured')
    expect(seen).toEqual([['fast', undefined, undefined]])
    expect(registry.declaredSettings('configured')).toBe(declared)
    expect(registry.list().find(item => item.id === 'configured')?.settings).toBe(true)

    let mode = 'slow'
    registry.useSettings(plugin => ({
      get: key => (key === 'mode' && plugin.id === 'configured' ? mode : undefined),
      secret: key => (key === 'token' ? 'value-of-token' : undefined),
    }))
    const committed = vi.fn(async () => {})
    await registry.reactivate('configured', committed, true)
    expect(committed).toHaveBeenCalledOnce()
    expect(seen.at(-1)).toEqual(['slow', 'value-of-token', undefined])
    // The revision a saved grant names survives a settings change.
    expect(registry.revisionSnapshot(['configured'])).toEqual({ persistent: true, revisions: { configured: 'a'.repeat(64) } })

    mode = 'broken'
    const refused = vi.fn(async () => {})
    await expect(registry.reactivate('configured', refused, true)).rejects.toThrow('refused')
    expect(refused).not.toHaveBeenCalled()
    expect(registry.list().find(item => item.id === 'configured')?.enabled).toBe(true)

    // A plugin that should not run is saved without starting.
    await registry.disable('configured')
    const count = seen.length
    const saved = vi.fn(async () => {})
    await registry.reactivate('configured', saved, false)
    expect(saved).toHaveBeenCalledOnce()
    expect(seen).toHaveLength(count)
    expect(registry.list().find(item => item.id === 'configured')?.enabled).toBe(false)
    await registry.close()
  })

  it('tells watchers what it published only once a generation is current, and hands activations the Host extension', async () => {
    const hook = Symbol('host')
    const events: Array<[string, boolean, unknown]> = []
    const watched: HarnessPlugin = {
      id: 'watched',
      name: 'Watched',
      version: '1',
      description: '',
      activate(ctx) {
        events.push([
          'activate',
          registry.list().find(item => item.id === 'watched')!.enabled,
          (ctx as unknown as Record<symbol, unknown>)[hook],
        ])
      },
    }
    const registry = new PluginRegistry()
    registry.extendContext(plugin => ({ [hook]: `for ${plugin.id}` }))
    const stop = registry.watch(id => events.push(['changed', registry.list().find(item => item.id === id)?.enabled ?? false, id]))
    registry.register(watched)
    await registry.enable('watched')
    await registry.replace(watched)
    // A replacement that fails is never announced: the running generation stays what is published.
    await expect(registry.replace(watched, async () => Promise.reject(new Error('refused')))).rejects.toThrow('refused')
    await registry.disable('watched')
    stop()
    await registry.enable('watched')
    expect(events).toEqual([
      ['activate', false, 'for watched'],
      ['changed', true, 'watched'],
      ['activate', true, 'for watched'],
      ['changed', true, 'watched'],
      ['activate', true, 'for watched'],
      ['changed', false, 'watched'],
      ['activate', false, 'for watched'],
    ])
    await registry.close()
  })

  it('finds programs for a plugin through the Host’s own lookup, and nothing without one', async () => {
    const found: Array<string | undefined> = []
    const finder: HarnessPlugin = {
      id: 'finder',
      name: 'Finder',
      version: '1',
      description: '',
      activate(ctx) {
        found.push(ctx.findCommand('tool'), ctx.findCommand('other'), ctx.findCommand(''))
      },
    }
    const plain = new PluginRegistry()
    plain.register(finder)
    await plain.enable('finder')
    await plain.close()
    const registry = new PluginRegistry()
    const asked: string[] = []
    registry.useCommands(name => {
      asked.push(name)
      return name === 'tool' ? '/opt/tools/bin/tool' : undefined
    })
    registry.register(finder)
    await registry.enable('finder')
    expect(found).toEqual([undefined, undefined, undefined, '/opt/tools/bin/tool', undefined, undefined])
    // An empty name never reaches the lookup.
    expect(asked).toEqual(['tool', 'other'])
    await registry.close()
  })
})

describe('Cordis errors', () => {
  it('reach the registry log, masked and under the plugin whose effect threw', async () => {
    const context = new Context()
    const lines: Array<[string, unknown]> = []
    const registry = new PluginRegistry(context, (message, error) => lines.push([message, error]))
    const token = `lmg1.${'g-'.repeat(21)}x`
    // An effect whose cleanup throws: Cordis catches that itself while it unloads the plugin.
    const fiber = context.plugin({
      name: 'thrower',
      apply(ctx: Context) {
        ctx.effect(
          () => () => {
            throw new Error(`cleanup failed with ${token}`)
          },
          'fixture effect',
        )
      },
    })
    await fiber
    await fiber.dispose()
    expect(lines).toContainEqual(['Plugin thrower: Cordis error', 'cleanup failed with [redacted]'])
    expect(JSON.stringify(lines)).not.toContain(token)

    // A Latch plugin whose activation throws: rethrown to the caller, and Cordis's own line names it as registered.
    registry.register({
      id: 'brokenPlugin',
      name: 'Broken',
      version: '1',
      description: 'fixture',
      activate: () => Promise.reject(new Error('no')),
    })
    await expect(registry.enable('brokenPlugin')).rejects.toThrow('no')
    expect(lines).toContainEqual(['Plugin brokenPlugin: Cordis error', 'no'])
    await registry.close()
  })
})
