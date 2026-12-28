import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test } from 'vitest'
import {
  TEAM_RETURN_HEADING,
  type AppSnapshot,
  type CustomAgent,
  type HandoffList,
  type TaskDetail,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import type { ModelProvider } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { START_CODE_SESSION } from '../src/agent-consultations.ts'
import { startTestHost } from './helpers/host.ts'

const exec = promisify(execFile)
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const WAIT = { timeout: 20_000 }
const RESULT = 'Retry timer fixed; tests pass.'
const PLAN = 'Split the two checks'
const ITEMS = [
  { name: 'Form', title: 'Check the form', prompt: 'Check the form limits' },
  { name: 'Route', title: 'Check the route', prompt: 'Check the route limits' },
]

/**
 * An Agent whose chat is led by the built-in Harness while a result of its earlier dispatched session waits for the
 * person's next message: the chat that dispatched ran above the unattended ceiling, then the Agent changed Harness.
 */
async function waitingResult() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-auto-carry-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  /** What the model was sent for each request, by the user message it answered. */
  const requests: Array<{ asked: string; sent: string }> = []
  const provider: ModelProvider = {
    id: 'auto-carry-model',
    name: 'Auto carry fixture',
    model: 'test',
    async *stream({ messages, tools }) {
      const last = messages.at(-1)!
      requests.push({ asked: messages.findLast(message => message.role === 'user')!.content, sent: JSON.stringify(messages) })
      if (last.role === 'user' && last.content === PLAN && tools.some(tool => tool.name === 'propose_todos')) {
        yield {
          type: 'tool-call',
          call: { id: randomUUID(), name: 'propose_todos', arguments: { goal: 'Check the limits', items: ITEMS } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: last.role === 'user' && last.content.includes('Fix the retry timer.') ? RESULT : 'Checked.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    sessionFolders: true,
    plugins: [
      { id: 'auto-carry-fixture', name: 'Auto carry', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) },
    ],
  })
  cleanups.push(() => host.close())
  const user = await host.enroll({ listener: 'unix' })
  await user.json('policy', { method: 'PATCH', body: { unattended: { maxLevel: 'L1' } } })
  await user.confirmedJson('agents', {
    body: { id: 'carry-acp', name: 'Fake ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
  })
  const repo = join(root, 'example')
  await exec('git', ['init', '-b', 'main', repo])
  await writeFile(join(repo, 'README.md'), '# example\n')
  await exec('git', ['-C', repo, 'add', 'README.md'])
  await exec('git', ['-C', repo, '-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-m', 'Initial commit'])
  expect((await user.addFolders({ paths: [repo], name: 'example' })).status).toBeLessThan(300)
  const { workspaces } = await user.json<{ workspaces: WorkspaceInfo[] }>('workspaces')
  const projectId = workspaces.find(item => item.name === 'example')!.id

  const detailOf = (id: string) => user.json<TaskDetail>(`tasks/${id}`)
  const settled = (id: string) => expect.poll(async () => (await detailOf(id)).summary.status, WAIT).toBe('idle')
  const delivery = async (handoffId: string) => {
    const saved = JSON.parse(await readFile(join(host.dataDir, 'handoffs', 'handoffs.json'), 'utf8')) as {
      handoffs: Array<{ id: string; delivery?: { state: string } }>
    }
    return saved.handoffs.find(item => item.id === handoffId)?.delivery?.state
  }
  const delivered = async () =>
    (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
      .filter(record => record.action === 'handoff.delivered')
      .map(record => record.detail.via)

  const agent = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: 'Lead',
      harnessId: 'carry-acp',
      mode: 'agent',
      canDispatchCode: true,
      dispatchPreferences: { mode: 'defaults' },
    },
  })
  const steps = [{ tool: START_CODE_SESSION, args: { projectId, requirements: 'Fix the retry timer.' } }]
  const earlier = await user.confirmedJson<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), customAgentId: agent.id, prompt: `browser ${JSON.stringify(steps)}` },
  })
  await settled(earlier.sessionId)
  const handoffs = async () => (await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(earlier.sessionId)}`)).handoffs
  await expect.poll(async () => (await handoffs())[0]?.status, WAIT).toBe('returned')
  const handoffId = (await handoffs())[0]!.id
  await expect.poll(() => delivery(handoffId), WAIT).toBe('carry')
  await user.json(`custom-agents/${agent.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: agent.revision, harnessId: 'standard', switchHarness: true },
  })
  // The first message of the new chat already takes nothing with it when it may start a team.
  const { sessionId: lead } = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), customAgentId: agent.id, autoTeam: true, prompt: 'Nothing to split yet' },
  })
  await settled(lead)
  expect((await detailOf(lead)).summary.harnessId).toBe('standard')
  expect(await delivery(handoffId)).toBe('carry')
  const say = (prompt: string, body: Record<string, unknown> = {}) =>
    user.json(`tasks/${lead}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt, ...body } })
  const sentFor = (prompt: string) => requests.filter(request => request.asked === prompt).map(request => request.sent)
  return { user, lead, handoffId, detailOf, settled, delivery, delivered, say, sentFor }
}

test('a turn that may start a team takes no waiting result with it, and the next ordinary turn still gets it once', async () => {
  const { user, lead, handoffId, detailOf, settled, delivery, delivered, say, sentFor } = await waitingResult()
  await say(PLAN, { autoTeam: true })
  const teams = async () => (await user.json<AppSnapshot>('snapshot')).teams?.filter(team => team.leadSessionId === lead) ?? []
  await expect.poll(async () => (await teams()).length, WAIT).toBe(1)
  // The team started without review, so nothing written outside this request may have been in front of the model.
  expect({
    resultInPlanning: sentFor(PLAN).some(sent => sent.includes(RESULT)),
    delivery: await delivery(handoffId),
    delivered: await delivered(),
  }).toEqual({ resultInPlanning: false, delivery: 'carry', delivered: [] })

  // The members' results are back and answered: the chat is at rest again.
  await expect
    .poll(async () => {
      const { messages, summary } = await detailOf(lead)
      const back = messages.findIndex(message => message.role === 'user' && message.text.startsWith(TEAM_RETURN_HEADING))
      return back >= 0 && messages.slice(back).some(message => message.role === 'assistant') && summary.status === 'idle'
    }, WAIT)
    .toBe(true)
  expect(await delivery(handoffId)).toBe('carry')

  await say('Anything new?')
  await settled(lead)
  expect(sentFor('Anything new?')).toEqual([expect.stringContaining(RESULT)])
  expect(await delivery(handoffId)).toBe('carried')
  expect(await delivered()).toEqual(['person'])

  await say('And now?')
  await settled(lead)
  expect(sentFor('And now?')).toEqual([expect.not.stringContaining(RESULT)])
  expect(await delivered()).toEqual(['person'])
}, 90_000)
