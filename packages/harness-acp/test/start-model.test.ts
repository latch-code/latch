import { expect, it } from 'vitest'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

it('sets the model a person chose for a new Copilot session even where it reports that one, and for no other Harness', async () => {
  for (const [presetId, modes, writes] of [
    ['copilot', '', ['small']],
    ['qwen', 'plan,default,auto-edit,auto,yolo', []],
  ] as const) {
    const fixture = await fakeAgent(
      { FAKE_ACP_CONFIG: 'options', FAKE_ACP_INITIAL_MODE: 'default', ...(modes ? { FAKE_ACP_MODES: modes } : {}) },
      {},
      { presetId },
    )
    const bridge = await fixture.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: fixture.workspace })
    const start = (requestId: string, config?: Array<{ configId: string; value: string }>) =>
      bridge.createTask({
        prompt: 'echo one',
        requestId,
        cwd: fixture.workspace,
        expectedLaunchHash: launchHash,
        ...(config ? { config } : {}),
      })
    const written = async () =>
      (await fixture.log()).filter(entry => entry.event === 'config-taken' && entry.configId === 'model').map(entry => entry.value)
    const { sessionId } = await start('unchosen')
    const detail = await settled(bridge, sessionId)
    expect(detail.config?.find(option => option.category === 'model')?.currentValue).toBe('small')
    expect(await written()).toEqual([])
    await settled(bridge, (await start('chosen', [{ configId: 'model', value: 'small' }])).sessionId)
    expect(await written()).toEqual(writes)
  }
})
