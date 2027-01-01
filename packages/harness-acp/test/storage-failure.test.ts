import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'
import { FULL, fullDisk } from './helpers/full-disk.ts'
import { storedState } from './helpers/stored.ts'

// What each operation leaves behind when the disk takes nothing more, and that it works again once the disk does.

/** The fake agent over a disk that can be full. */
async function fixture(env: Record<string, string> = {}) {
  const disk = fullDisk()
  const agent = await fakeAgent(env)
  return {
    ...agent,
    disk,
    sent: async (method: string) => (await agent.log()).filter(entry => entry.event === 'recv' && entry.method === method).length,
    /** What is on disk is what the session shows, once everything is written. */
    async onDisk(bridge: Bridge, id: string): Promise<void> {
      const detail = await bridge.detail(id)
      await vi.waitFor(async () => expect((await storedState(agent.dataDir)).tasks[id].messages).toEqual(detail.messages), 5_000)
    },
  }
}

it('sends no message it could not record, says so, and sends it when asked again; another session goes on', async () => {
  const t = await fixture()
  const bridge = await t.open()
  const id = await t.start(bridge, 'echo one')
  const other = await t.start(bridge, 'echo other')
  await settled(bridge, id)
  await settled(bridge, other)
  t.disk.fill(id)
  await expect(bridge.prompt(id, 'echo two', 'request-two')).rejects.toMatchObject(FULL)
  const failed = await settled(bridge, id)
  expect(failed.summary).toMatchObject({ status: 'failed', runOutcome: 'failed' })
  expect(failed.messages.at(-2)).toMatchObject({ role: 'user', text: 'echo two' })
  expect(failed.messages.at(-1)).toMatchObject({ role: 'system', text: expect.stringContaining('这条消息没有发出') })
  // While the disk is full it is refused at once and leaves nothing more behind.
  await expect(bridge.prompt(id, 'echo two', 'request-two')).rejects.toMatchObject(FULL)
  expect((await bridge.detail(id)).messages).toHaveLength(failed.messages.length)
  expect(await t.sent('session/prompt')).toBe(2)
  await t.prompt(bridge, other, 'echo still')
  expect(assistantText(await settled(bridge, other))).toContain('echo: echo still')

  t.disk.clear()
  await bridge.prompt(id, 'echo two', 'request-two')
  expect(assistantText(await settled(bridge, id))).toContain('echo: echo two')
  await bridge.prompt(id, 'echo two', 'request-two')
  expect(await t.sent('session/prompt')).toBe(4)
  await t.onDisk(bridge, id)
})

it('stops a run that can no longer be recorded, and only that one, and keeps what it showed for when it can be', async () => {
  const t = await fixture()
  const bridge = await t.open()
  const id = await t.start(bridge, 'count 400')
  const other = await t.start(bridge, 'hang')
  await until(bridge, id, detail => detail.summary.status === 'running' && (detail.liveText ?? '') !== '')
  await until(bridge, other, detail => detail.summary.status === 'running')
  t.disk.fill(id)
  // Something to record: the output alone would be written in its own time.
  await bridge.markOutsideContent!(id).catch(() => {})
  const stopped = await settled(bridge, id)
  expect(stopped.summary.status).toBe('cancelled')
  expect((await bridge.detail(other)).summary.status).toBe('running')
  await bridge.cancel(other)
  // Without a restart and without anyone asking: the next attempt saves it all.
  t.disk.clear()
  await t.onDisk(bridge, id)
  await t.prompt(bridge, id, 'echo after')
  expect(assistantText(await settled(bridge, id))).toContain('echo: echo after')
})

it('says of a stop that it took effect and is not on record', async () => {
  const t = await fixture()
  const bridge = await t.open()
  const id = await t.start(bridge, 'hang')
  await until(bridge, id, detail => detail.summary.status === 'running' && detail.messages.length > 1)
  t.disk.fill(id)
  await expect(bridge.cancel(id)).rejects.toMatchObject({ status: 503, code: 'storage-unavailable' })
  // This agent does not answer a stop, so its process was ended.
  expect((await bridge.detail(id)).summary.status).toBe('interrupted')
  t.disk.clear()
  await t.onDisk(bridge, id)
})

it('leaves nothing of a session it could not record, and creates it when asked again', async () => {
  const t = await fixture()
  const bridge = await t.open()
  const { launchHash } = await bridge.launchPreview!({ cwd: t.workspace })
  const create = () =>
    bridge.createTask({ prompt: 'echo one', requestId: 'request-create', cwd: t.workspace, expectedLaunchHash: launchHash })
  // Once the session itself cannot be written, once only the index that would list it.
  for (const full of [(path: string) => path.includes('/sessions/'), (path: string) => !path.includes('/sessions/')]) {
    t.disk.full = full
    await expect(create()).rejects.toMatchObject(FULL)
    expect(await bridge.listTasks()).toEqual([])
    expect(await t.sent('session/prompt')).toBe(0)
  }
  t.disk.clear()
  const { sessionId } = await create()
  await settled(bridge, sessionId)
  expect((await create()).sessionId).toBe(sessionId)
  await t.onDisk(bridge, sessionId)
  expect(Object.keys((await storedState(t.dataDir)).tasks)).toEqual([sessionId])
  await bridge.close()
  const again = await t.open()
  expect((await again.listTasks()).map(task => task.id)).toEqual([sessionId])
})

it('keeps a session whose removal could not be recorded, and removes it when asked again', async () => {
  const t = await fixture()
  const bridge = await t.open()
  const id = await t.start(bridge, 'echo one')
  const before = await settled(bridge, id)
  t.disk.full = () => true
  await expect(bridge.remove!(id)).rejects.toMatchObject(FULL)
  expect((await bridge.detail(id)).messages).toEqual(before.messages)
  t.disk.clear()
  await t.prompt(bridge, id, 'echo two')
  await settled(bridge, id)
  await t.onDisk(bridge, id)
  await bridge.remove!(id)
  expect((await storedState(t.dataDir)).tasks).toEqual({})
})

it('tells the agent of no change to a setting while the session cannot be saved', async () => {
  const t = await fixture({ FAKE_ACP_CONFIG: 'options' })
  const bridge = await t.open()
  const id = await t.start(bridge, 'echo one')
  const model = async () => (await bridge.detail(id)).config?.find(option => option.category === 'model')?.currentValue
  await settled(bridge, id)
  expect(await model()).toBe('small')
  t.disk.fill(id)
  // The agent took this one before the disk was known to be full: the session shows what the agent has.
  await expect(bridge.setConfig!(id, 'model', 'large')).rejects.toMatchObject(FULL)
  expect(await model()).toBe('large')
  const asked = await t.sent('session/set_config_option')
  await expect(bridge.setConfig!(id, 'model', 'small')).rejects.toMatchObject(FULL)
  expect(await t.sent('session/set_config_option')).toBe(asked)
  t.disk.clear()
  await bridge.setConfig!(id, 'model', 'small')
  expect(await model()).toBe('small')
  expect((await storedState(t.dataDir)).tasks[id].config[0].currentValue).toBe('small')
})

it('adds nothing to a turn that it could not record, and the same request may add it later', async () => {
  const t = await fixture({ FAKE_ACP_CAPS: 'steer' })
  const bridge = await t.open()
  const id = await t.start(bridge, 'steerable')
  await until(bridge, id, detail => detail.liveText === 'working')
  t.disk.fill(id)
  await expect(bridge.steer!(id, 'finish', 'request-steer')).rejects.toMatchObject(FULL)
  expect(await t.sent('_session/steering')).toBe(0)
  await settled(bridge, id)
  expect(systemText(await bridge.detail(id))).not.toContain('没有读到')
  t.disk.clear()
  // The turn is over by now, which is what the same request hears: not that its outcome is unknown.
  expect(await bridge.steer!(id, 'finish', 'request-steer')).toBe('prompt-required')
  expect(await bridge.steer!(id, 'finish', 'request-steer')).toBe('prompt-required')
  expect(await t.sent('_session/steering')).toBe(0)
})

it('starts, and can be read, while what the last stop left cannot be written', async () => {
  const t = await fixture({ FAKE_ACP_CAPS: 'resume' })
  const first = await t.open()
  const id = await t.start(first, 'hang')
  await until(first, id, detail => detail.messages.length > 1)
  await vi.waitFor(async () => expect((await storedState(t.dataDir)).tasks[id].messages.length).toBeGreaterThan(1), 5_000)
  t.disk.full = () => true
  await first.close()
  const second = await t.open()
  expect((await second.detail(id)).summary.status).toBe('interrupted')
  await expect(t.prompt(second, id, 'echo two')).rejects.toMatchObject(FULL)
  t.disk.clear()
  await t.prompt(second, id, 'echo two')
  expect(assistantText(await settled(second, id))).toContain('echo: echo two')
})

it('has on disk whatever it acknowledged, as a Host that went away right then finds it', async () => {
  const t = await fixture({ FAKE_ACP_CAPS: 'resume' })
  const bridge = await t.open()
  const { launchHash } = await bridge.launchPreview!({ cwd: t.workspace })
  const { sessionId } = await bridge.createTask({ prompt: 'echo one', requestId: 'one', cwd: t.workspace, expectedLaunchHash: launchHash })
  const copies = [join(t.root, 'after-create'), join(t.root, 'after-prompt')] as const
  // A file being written can be gone by the time it is copied, and means nothing to a Host that finds it.
  const filter = (path: string) => !path.endsWith('.tmp')
  await cp(t.dataDir, copies[0], { recursive: true, filter })
  await settled(bridge, sessionId)
  await bridge.prompt(sessionId, 'echo two', 'two')
  await cp(t.dataDir, copies[1], { recursive: true, filter })
  await settled(bridge, sessionId)
  await bridge.close()
  const sent = await t.sent('session/prompt')
  for (const [index, dataDir] of copies.entries()) {
    const again = await t.open({ dataDir })
    const asked = (await again.detail(sessionId)).messages.filter(row => row.role === 'user').map(row => row.text)
    expect(asked).toEqual(['echo one', 'echo two'].slice(0, index + 1))
    // Known by its request, so asked again it is not sent again.
    if (index === 0)
      expect(await again.createTask({ prompt: 'echo one', requestId: 'one', cwd: t.workspace, expectedLaunchHash: launchHash })).toEqual({
        sessionId,
      })
    else await again.prompt(sessionId, 'echo two', 'two')
    await again.close()
  }
  expect(await t.sent('session/prompt')).toBe(sent)
})
