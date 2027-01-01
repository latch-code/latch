import { expect, it } from 'vitest'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

it('refuses Antigravity’s commands for logins, folders, extensions and sending out, and those only its terminal has', async () => {
  const fixture = await fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_MODES: 'default,accept-edits,plan',
      FAKE_ACP_INITIAL_MODE: 'default',
      FAKE_ACP_COMMANDS: JSON.stringify(['compact', 'plan', 'usage', 'skills'].map(name => ({ name }))),
      FAKE_ACP_SETUP_COMMANDS: '1',
    },
    {},
    { presetId: 'antigravity' },
  )
  const bridge = await fixture.open()
  const id = await fixture.start(bridge, 'echo one')
  await settled(bridge, id)
  for (const [prompt, why, instead] of [
    ['/logout', 'login', 'account'],
    ['/creds', 'login', 'account'],
    ['/add-dir ../other', 'folders', 'folders'],
    ['/mcp', 'extensions', 'mcp'],
    ['/plugins install x', 'extensions'],
    ['/hooks', 'extensions'],
    ['/remote-control on', 'publish'],
    ['/feedback it broke', 'publish'],
    ['/model fast', 'terminal', 'model'],
    ['/rename parser', 'terminal', 'rename'],
    ['/rewind', 'terminal'],
  ])
    await expect(bridge.prompt(id, prompt!, `agy-${prompt}`), prompt).rejects.toMatchObject({
      code: 'command-refused',
      details: { why, ...(instead ? { instead } : {}) },
    })
  // `/skills` is listed here, as a project's own command of that name would be; `/MODEL` is no command to it.
  for (const prompt of ['/usage', '/plan the parser', '/skills', '/MODEL fast']) {
    await fixture.prompt(bridge, id, prompt)
    expect((await settled(bridge, id)).summary.status, prompt).toBe('idle')
  }
})
