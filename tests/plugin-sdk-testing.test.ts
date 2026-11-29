import { describe, expect, it } from 'vitest'
import { defineHostModule } from '@latch-code/sdk'
import { createTestContext, TestCallError } from '@latch-code/sdk/testing'

describe('createTestContext', () => {
  it('records every registration and hands the module its settings, secrets and config', async () => {
    const seen: unknown[] = []
    const module = defineHostModule({
      activate(context, config) {
        seen.push(context.settings.get('style'), context.settings.get('missing'), context.settings.secret('token'), config.mode)
        context.registerTool({ name: 't', description: '', parameters: {}, requiresApproval: false, execute: async () => ({ text: '' }) })
        context.registerSkill({ id: 's', name: 'S', description: '', content: '' })
        context.registerModelService({ id: 'm', name: 'M', kind: 'openai-compatible', endpoint: () => undefined })
        context.registerHarnessOffer({ id: 'h', name: 'H', command: 'example-agent', args: [] })
        context.registerMethod({ name: 'a.b', run: () => 1 })
        context.registerUiPanel({ id: 'u', title: 'U', render: () => ({ blocks: [] }) })
        context.registerClientPanel({ id: 'c', title: 'C', source: '' })
        context.onDispose(() => {})
      },
    })
    const context = createTestContext({ settings: { style: 'short' }, secrets: { token: 'example-not-a-token' }, config: { mode: 'x' } })
    await module.activate(context, context.config)
    expect(seen).toEqual(['short', undefined, 'example-not-a-token', 'x'])
    expect([context.tools, context.skills, context.modelServices, context.harnessOffers, context.methods].map(list => list.length)).toEqual(
      [1, 1, 1, 1, 1],
    )
    expect([context.uiPanels.length, context.clientPanels.length, context.disposers.length]).toEqual([1, 1, 1])
    expect(() => context.registerMethod({ name: 'a.b', run: () => 2 })).toThrow('已注册')
    expect(() => context.registerMethod({ name: 'Bad', run: () => 2 })).toThrow()
  })

  it('calls a method as the Host does: JSON in and out, a failure by its message, a timeout that aborts', async () => {
    const context = createTestContext()
    let aborted: AbortSignal | undefined
    context.registerMethod({
      name: 'echo',
      local: false,
      run: (input, { local }) => ({ input, local, when: new Date(0), skip: undefined }),
    })
    context.registerMethod({ name: 'local', run: () => 'ok' })
    context.registerMethod({ name: 'fail', run: () => Promise.reject(new Error('没有这一项')) })
    context.registerMethod({
      name: 'throws',
      run: () => {
        throw 'not an error'
      },
    })
    context.registerMethod({
      name: 'slow',
      timeoutMs: 20,
      run: (_input, { signal }) => {
        aborted = signal
        return new Promise(() => {})
      },
    })
    context.registerMethod({ name: 'cyclic', run: () => BigInt(1) })

    expect(await context.call('echo', { keep: 1, drop: undefined })).toEqual({
      input: { keep: 1 },
      local: true,
      when: '1970-01-01T00:00:00.000Z',
    })
    expect(await context.call('echo', undefined, { local: false })).toEqual({ input: null, local: false, when: '1970-01-01T00:00:00.000Z' })
    await expect(context.call('local', null, { local: false })).rejects.toMatchObject({ code: 'local-only' })
    await expect(context.call('fail')).rejects.toMatchObject({ code: 'failed', message: '没有这一项' })
    await expect(context.call('throws')).rejects.toMatchObject({ code: 'failed', message: '' })
    await expect(context.call('slow')).rejects.toBeInstanceOf(TestCallError)
    expect(aborted?.aborted).toBe(true)
    await expect(context.call('cyclic')).rejects.toMatchObject({ code: 'result-invalid' })
    await expect(context.call('missing')).rejects.toMatchObject({ code: 'not-found' })
    await expect(context.call('echo', 'x'.repeat(64 * 1024))).rejects.toMatchObject({ code: 'invalid-input' })
  })

  it('disposes in reverse, keeps going past a failure and reports it at the end', async () => {
    const context = createTestContext()
    const order: number[] = []
    context.onDispose(() => void order.push(1))
    context.onDispose(() => {
      order.push(2)
      throw new Error('boom')
    })
    context.onDispose(async () => void order.push(3))
    await expect(context.dispose()).rejects.toBeInstanceOf(AggregateError)
    expect(order).toEqual([3, 2, 1])
    await context.dispose()
    expect(order).toEqual([3, 2, 1])
  })
})
