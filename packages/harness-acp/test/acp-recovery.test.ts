import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { sessionFileName } from '@latch-code/core/node-kit'
import { createAcpStore } from '../src/store.ts'
import { fakeAgent, settled, systemText } from './helpers/fake-bridge.ts'

const AT = '2026-12-01T00:00:00.000Z'
const step = (id: string, state: Message['state']): Message => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'execute',
  state,
  createdAt: AT,
  tool: { title: id, kind: 'execute' },
})
const subagent = (id: string, status: 'running' | 'waiting' | 'done', steps: Message[]): Message => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'subagent',
  createdAt: AT,
  ...(status === 'done' ? { state: 'completed' as const } : { state: 'running' as const }),
  subagent: { title: id, observability: 'streamed', status, steps },
})

it('settles the subagents an idle session still showed as working when the Host stopped, and rewrites no other session', async () => {
  const fixture = await fakeAgent()
  const first = await fixture.open()
  const lost = await fixture.start(first, 'echo one')
  const quiet = await fixture.start(first, 'echo two')
  await settled(first, lost)
  await settled(first, quiet)
  await first.close()

  // As a turn that went idle leaves them while its subagents work on in the background: only the process's exit settles
  // these rows, and a Host that was killed saw none.
  const store = createAcpStore(fixture.dataDir)
  const state = await store.load()
  state.tasks[lost]!.messages.push(
    subagent('working', 'running', [
      step('ran', 'completed'),
      step('running', 'running'),
      step('asked', 'awaiting-approval'),
      subagent('nested', 'waiting', [step('nested-queued', 'queued')]),
    ]),
    subagent('finished', 'done', [step('finished-step', 'completed')]),
  )
  await store.write(state, { sessions: new Set([lost]), header: false })
  await store.close()
  const file = (id: string) => join(fixture.dataDir, 'acp-store', 'sessions', sessionFileName(id))
  const seen = async (id: string) => {
    const { ino, mtimeMs } = await stat(file(id))
    return { ino, mtimeMs, text: await readFile(file(id), 'utf8') }
  }
  const before = { lost: await seen(lost), quiet: await seen(quiet) }
  const updatedAt = state.tasks[lost]!.summary.updatedAt

  const reopened = await fixture.open()
  const detail = await reopened.detail(lost)
  const row = (id: string) => detail.messages.find(message => message.id === id)!
  // Nobody can say what they did: the rows say so, as they do when the agent's process exits.
  expect(row('working').subagent).toMatchObject({ status: 'unknown' })
  expect(row('working')).not.toHaveProperty('state')
  const [ran, running, asked, nested] = row('working').subagent!.steps
  expect(ran).toMatchObject({ state: 'completed' })
  expect(running).toMatchObject({ state: 'failed' })
  expect(running!.text).toContain('结果未知')
  expect(asked).toMatchObject({ state: 'cancelled', tool: { decision: { outcome: 'cancelled' } } })
  expect(nested!.subagent).toMatchObject({ status: 'unknown' })
  expect(nested!.subagent!.steps[0]).toMatchObject({ state: 'cancelled' })
  expect(row('finished')).toMatchObject({ state: 'completed', subagent: { status: 'done', steps: [{ state: 'completed' }] } })
  // The session's own turn had ended: it is not a turn the restart interrupted, and it does not move in the list.
  expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed', updatedAt })
  expect(systemText(detail)).not.toContain('重启')

  // On disk as well, so the next restart finds nothing to do; the session without such rows was not written again.
  const after = { lost: await seen(lost), quiet: await seen(quiet) }
  expect(after.lost.text).not.toBe(before.lost.text)
  expect(after.lost.text).not.toContain('"status":"running"')
  expect(after.lost.text).not.toContain('"status":"waiting"')
  expect(after.quiet).toEqual(before.quiet)
  await reopened.close()
  expect(await seen(lost)).toEqual(after.lost)
  const again = await fixture.open()
  expect((await again.detail(lost)).messages).toEqual(detail.messages)
  expect(await seen(lost)).toEqual(after.lost)
  expect(await seen(quiet)).toEqual(before.quiet)
})
