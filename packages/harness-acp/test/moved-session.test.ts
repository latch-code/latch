import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

/** A session with one turn, which the agent then has in `folder`, prompted again after a restart. */
async function moved(env: Record<string, string>, folder: string) {
  const fixture = await fakeAgent({ FAKE_ACP_LIST_PAGE: '1', ...env })
  const first = await fixture.open()
  await settled(first, await fixture.start(first, 'echo other'))
  const sessionId = await fixture.start(first, 'echo one')
  await settled(first, sessionId)
  await first.close()
  const file = join(fixture.root, 'agent-state.json')
  const state = JSON.parse(await readFile(file, 'utf8')) as Record<string, { cwd: string; history: Array<{ text: string }> }>
  for (const session of Object.values(state)) if (session.history.some(entry => entry.text === 'echo one')) session.cwd = folder
  await writeFile(file, JSON.stringify(state))
  const bridge = await fixture.open()
  const refusal: unknown = await bridge.prompt(sessionId, 'echo two', 'two').catch((error: unknown) => error)
  const asked = (await fixture.log()).filter(entry => entry.event === 'recv').map(entry => entry.method)
  return {
    refusal,
    lists: asked.filter(method => method === 'session/list').length,
    opened: asked.filter(method => method === 'session/new').length,
  }
}

it('says in which folder a session now is that the harness does not open here, and opens nothing there', async () => {
  for (const code of ['-32002', '-32602'])
    expect(await moved({ FAKE_ACP_CAPS: 'resume,list', FAKE_ACP_OWN_FOLDER: code }, '/elsewhere/moved')).toEqual({
      refusal: expect.objectContaining({
        code: 'harness-session-lost',
        message: 'Fake 找不到这个会话：它现在属于文件夹「/elsewhere/moved」。请新建会话。',
      }),
      lists: 2,
      opened: 2,
    })
})

it('leaves the refusal as it was for a harness without a list', async () => {
  expect(await moved({ FAKE_ACP_CAPS: 'resume', FAKE_ACP_OWN_FOLDER: '-32002' }, '/elsewhere/moved')).toEqual({
    refusal: expect.objectContaining({ code: 'harness-session-lost', message: '该 Harness 已找不到这个会话，请新建会话' }),
    lists: 0,
    opened: 2,
  })
})
