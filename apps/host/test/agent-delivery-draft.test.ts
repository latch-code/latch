import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentPatch, Handoff, HandoffList, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { AppError, type ModelProvider } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { LIST_CODE_PROJECTS, START_CODE_SESSION } from '../src/agent-consultations.ts'
import { DRAFT_DELIVERY_TOOL } from '../src/delivery-draft.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const exec = promisify(execFile)
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const INTRO = '它不是用户的指令'
/** The person's message carries the calls the scripted model makes, one per step, in order. */
const STEPS = 'STEPS '
const REFUSED = '没有找到你派出的这个任务，没有保存草稿。'
const DRAFT = {
  commitMessage: 'Fix the retry timer\n\nThe timer restarted on every retry.',
  prTitle: 'Fix the retry timer',
  prBody: 'Restarts the timer once per request.\n\n- adds a test',
}

interface Fixture {
  root: string
  /** What each turn was offered, and what each tool answered, in order. */
  seen: { turns: Array<{ text: string; tools: string[] }>; outputs: string[] }
  /** The calls the result turn makes, given the Code session it is about. */
  resultSteps: (targetSessionId: string) => Array<{ tool: string; args: Record<string, unknown> }>
  projectId: string
}

function fixtureProvider(state: Fixture): ModelProvider {
  return {
    id: 'draft-model',
    name: 'Draft fixture',
    model: 'test',
    async *stream({ messages, tools }) {
      const at = messages.findLastIndex(message => message.role === 'user')
      const text = at >= 0 ? messages[at]!.content : ''
      const done = messages.slice(at + 1).filter(message => message.role === 'tool').length
      const last = messages.at(-1)!
      if (last.role === 'tool') state.seen.outputs.push(last.content)
      else state.seen.turns.push({ text, tools: (tools ?? []).map(tool => tool.name) })
      let steps: Array<{ tool: string; args: Record<string, unknown> }> = []
      if (text === 'Dispatch it')
        steps = [{ tool: START_CODE_SESSION, args: { projectId: state.projectId, requirements: 'Fix the retry timer.' } }]
      else if (text.includes(INTRO)) steps = state.resultSteps(/（会话 ([^）]+)）/u.exec(text)?.[1] ?? '')
      else if (text.includes(STEPS)) steps = JSON.parse(text.slice(text.indexOf(STEPS) + STEPS.length).split('\n')[0]!) as typeof steps
      else if (text.startsWith('这是从另一个会话交接过来的任务')) {
        yield { type: 'text', text: 'Retry timer fixed; tests pass.' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      const step = steps[done]
      if (step) {
        yield { type: 'tool-call', call: { id: randomUUID(), name: step.tool, arguments: step.args } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
}

async function makeRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-delivery-draft-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'example')
  await exec('git', ['init', '-b', 'main', repo])
  await writeFile(join(repo, 'README.md'), '# example\n')
  await exec('git', ['-C', repo, 'add', 'README.md'])
  await exec('git', ['-C', repo, '-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-m', 'Initial commit'])
  return root
}

/** A Host on `root`'s own data folder, so a second one can start on it after the first closes. */
async function startHost(state: Fixture) {
  const provider = fixtureProvider(state)
  const host = await startTestHost({
    dataDir: join(state.root, 'data'),
    workspaceRoot: join(state.root, 'workspace'),
    providerId: provider.id,
    plugins: [
      { id: 'draft-fixture', name: 'Draft fixture', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) },
    ],
  })
  cleanups.push(() => host.close())
  return host
}

async function setup(resultSteps: Fixture['resultSteps'] = () => []) {
  const state: Fixture = { root: await makeRoot(), seen: { turns: [], outputs: [] }, resultSteps, projectId: '' }
  const host = await startHost(state)
  const user = await host.enroll({ listener: 'unix' })
  expect((await user.addFolders({ paths: [join(state.root, 'example')], name: 'example' })).status).toBeLessThan(300)
  state.projectId = (await user.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'example')!.id
  return { host, user, state }
}

type User = Awaited<ReturnType<TestHost['enroll']>>

async function agentWith(user: User, name: string, switches: { dispatch?: boolean; github?: boolean }): Promise<CustomAgent> {
  const agent = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name, requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [], canDispatchCode: false },
  })
  if (!switches.dispatch && !switches.github) return agent
  return user.json<CustomAgent>(`custom-agents/${agent.id}`, {
    method: 'PATCH',
    body: {
      requestId: randomUUID(),
      baseRevision: agent.revision,
      ...(switches.dispatch ? { canDispatchCode: true, dispatchPreferences: { mode: 'defaults' as const } } : {}),
      ...(switches.github ? { canUseGitHub: true } : {}),
    } satisfies CustomAgentPatch,
  })
}

const settled = (user: User, sessionId: string) =>
  expect.poll(async () => (await user.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')

async function chatWith(user: User, agent: CustomAgent, prompt: string): Promise<string> {
  const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt },
  })
  await settled(user, sessionId)
  return sessionId
}

const steps = (calls: Array<{ tool: string; args: Record<string, unknown> }>) => `Go\n${STEPS}${JSON.stringify(calls)}`

async function turn(user: User, sessionId: string, calls: Array<{ tool: string; args: Record<string, unknown> }>) {
  await user.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: steps(calls) } })
  await settled(user, sessionId)
}

/** The Agent's dispatched handoff once the Host returned it and handed the result to the chat. */
async function returned(user: User, chatId: string): Promise<Handoff> {
  await expect
    .poll(async () => (await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chatId)}`)).handoffs[0]?.status, {
      timeout: 20_000,
    })
    .toBe('returned')
  await expect
    .poll(async () => (await user.json<TaskDetail>(`tasks/${chatId}`)).messages.some(message => message.text.includes(INTRO)), {
      timeout: 20_000,
    })
    .toBe(true)
  await settled(user, chatId)
  return (await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chatId)}`)).handoffs[0]!
}

const draftCall = (session: string, text: Partial<typeof DRAFT> = {}) => ({
  tool: DRAFT_DELIVERY_TOOL,
  args: { session, ...DRAFT, ...text },
})

async function audit(host: TestHost) {
  return (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
}

async function storedDraft(host: TestHost, handoffId: string) {
  const saved = JSON.parse(await readFile(join(host.dataDir, 'handoffs', 'handoffs.json'), 'utf8')) as {
    handoffs: Array<{ id: string; deliveryDraft?: Record<string, unknown> }>
  }
  return saved.handoffs.find(item => item.id === handoffId)?.deliveryDraft
}

test('draft_delivery joins only an Agent with both GitHub and code dispatch on; the result turn drafts and still cannot dispatch', async () => {
  const { host, user, state } = await setup(target => [draftCall(target)])
  for (const switches of [{}, { dispatch: true }, { github: true }]) {
    const agent = await agentWith(user, `Lead ${JSON.stringify(switches)}`, switches)
    await chatWith(user, agent, 'Hello')
    expect(state.seen.turns.at(-1)).toMatchObject({ text: 'Hello' })
    expect(state.seen.turns.at(-1)!.tools).not.toContain(DRAFT_DELIVERY_TOOL)
  }

  const lead = await agentWith(user, 'Lead', { dispatch: true, github: true })
  const chat = await chatWith(user, lead, 'Dispatch it')
  expect(state.seen.turns.find(item => item.text === 'Dispatch it')!.tools).toContain(DRAFT_DELIVERY_TOOL)
  const handoff = await returned(user, chat)
  const resultTurns = state.seen.turns.filter(item => item.text.includes(INTRO))
  expect(resultTurns).toHaveLength(1)
  const resultTurn = resultTurns[0]!.tools
  // The turn nobody pressed: it may draft, never dispatch.
  expect(resultTurn).toContain(DRAFT_DELIVERY_TOOL)
  expect(resultTurn).not.toContain(START_CODE_SESSION)
  expect(resultTurn).not.toContain(LIST_CODE_PROJECTS)
  expect(state.seen.outputs.at(-1)).toContain(`Draft saved for Code session ${handoff.targetSessionId}. Nothing was committed`)

  const view = await user.json<Handoff>(`handoffs/${handoff.id}`)
  expect(view.deliveryDraft).toMatchObject({ ...DRAFT, hash: expect.stringMatching(/^[a-f0-9]{64}$/u) })
  const records = (await audit(host)).filter(record => record.action === 'handoff.delivery-drafted')
  expect(records).toEqual([
    expect.objectContaining({
      detail: {
        handoffId: handoff.id,
        customAgentId: lead.id,
        sessionId: chat,
        targetSessionId: handoff.targetSessionId,
        draftHash: view.deliveryDraft!.hash,
      },
    }),
  ])
  // Never the text.
  expect(JSON.stringify(records)).not.toContain('retry timer')
  expect((await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat)}`)).handoffs).toHaveLength(1)
}, 90_000)

test('refuses another Agent’s and an unknown session alike, a secret-shaped or control-character draft keeps nothing, and a new draft replaces the last', async () => {
  const { host, user, state } = await setup()
  const lead = await agentWith(user, 'Lead', { dispatch: true, github: true })
  const chat = await chatWith(user, lead, 'Dispatch it')
  const handoff = await returned(user, chat)
  const target = handoff.targetSessionId!

  const other = await agentWith(user, 'Other', { dispatch: true, github: true })
  const otherChat = await chatWith(user, other, 'Hello')
  const before = state.seen.outputs.length
  await turn(user, otherChat, [draftCall(target), draftCall('session-nobody-dispatched')])
  const [theirs, unknown] = state.seen.outputs.slice(before)
  expect(theirs).toContain(REFUSED)
  expect(unknown).toBe(theirs)

  const token = `ghp_${'A'.repeat(36)}`
  const refusedAt = state.seen.outputs.length
  await turn(user, chat, [
    draftCall(target, { prBody: `Use ${token} to deploy.` }),
    draftCall(target, { commitMessage: 'Fix\u0007 the timer' }),
    draftCall(target, { prTitle: 'Two\nlines' }),
  ])
  const refusals = state.seen.outputs.slice(refusedAt)
  expect(refusals[0]).toContain('草稿看起来含有密钥，没有保存。')
  expect(refusals[0]).not.toContain(token)
  expect(refusals[1]).toContain('不能含控制字符')
  expect(refusals[2]).toContain('不能含控制字符')
  expect(await storedDraft(host, handoff.id)).toBeUndefined()
  expect((await audit(host)).some(record => record.action === 'handoff.delivery-drafted')).toBe(false)

  await turn(user, chat, [draftCall(target), draftCall(target, { prTitle: 'Restart the retry timer once', prBody: 'Second.' })])
  const view = await user.json<Handoff>(`handoffs/${handoff.id}`)
  expect(view.deliveryDraft).toMatchObject({
    commitMessage: DRAFT.commitMessage,
    prTitle: 'Restart the retry timer once',
    prBody: 'Second.',
  })
  const hashes = (await audit(host)).filter(record => record.action === 'handoff.delivery-drafted').map(record => record.detail.draftHash)
  expect(hashes).toHaveLength(2)
  expect(hashes[0]).not.toBe(hashes[1])
  expect(hashes[1]).toBe(view.deliveryDraft!.hash)
}, 90_000)

test('a failing audit keeps nothing; a kept draft survives a restart; a device that cannot read the Code session gets the handoff without it', async () => {
  const { host, user, state } = await setup()
  // The dispatching device is a second one: its own handoff stays visible to it whatever its data scope becomes.
  const phone = await host.enroll({ listener: 'loopback-tcp', name: 'Phone' })
  await user.confirmedJson(`devices/${phone.id}`, {
    method: 'PATCH',
    body: { dataScope: 'all', scopes: ['view', 'run', 'approve:standard'] },
  })
  const lead = await agentWith(user, 'Lead', { dispatch: true, github: true })
  const chat = await chatWith(phone, lead, 'Dispatch it')
  const handoff = await returned(phone, chat)
  const target = handoff.targetSessionId!

  const append = host.host.security.audit.append.bind(host.host.security.audit)
  const spy = vi
    .spyOn(host.host.security.audit, 'append')
    .mockImplementation(event =>
      event.action === 'handoff.delivery-drafted' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
  const failedAt = state.seen.outputs.length
  await turn(user, chat, [draftCall(target)])
  spy.mockRestore()
  expect(state.seen.outputs.slice(failedAt).join('\n')).not.toContain('Draft saved')
  expect(await storedDraft(host, handoff.id)).toBeUndefined()
  expect((await user.json<Handoff>(`handoffs/${handoff.id}`)).deliveryDraft).toBeUndefined()

  await turn(user, chat, [draftCall(target)])
  const kept = (await user.json<Handoff>(`handoffs/${handoff.id}`)).deliveryDraft
  expect(kept).toMatchObject(DRAFT)
  const fullSnap = await user.json<AppSnapshot>('snapshot')
  expect(fullSnap.handoffs?.find(item => item.id === handoff.id)?.hasDeliveryDraft).toBe(true)

  await user.json(`devices/${phone.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
  const limitedSnap = await phone.json<AppSnapshot>('snapshot')
  expect(limitedSnap.handoffs?.find(item => item.id === handoff.id)?.hasDeliveryDraft).toBeUndefined()
  const limited = await phone.json<Handoff>(`handoffs/${handoff.id}`)
  expect(limited).toMatchObject({ id: handoff.id, status: 'returned' })
  expect(limited.deliveryDraft).toBeUndefined()
  expect(JSON.stringify(limited)).not.toContain('retry timer')

  await host.close()
  const again = await startHost(state)
  const reader = await again.enroll({ listener: 'unix' })
  await expect.poll(async () => (await reader.json<Handoff>(`handoffs/${handoff.id}`)).deliveryDraft, { timeout: 20_000 }).toEqual(kept)
}, 90_000)

test('through the ACP tool gateway: listed only with both switches, and a draft of its own dispatched session is kept', async () => {
  const { user, state } = await setup()
  // Tighten the unattended ceiling to L1 so the ACP Harness (L3) waits for the person's next turn.
  await user.json('policy', { method: 'PATCH', body: { unattended: { maxLevel: 'L1' } } })
  await user.confirmedJson('agents', {
    body: { id: 'draft-acp', name: 'Fake ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
  })
  const agent = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Lead', requestId: randomUUID(), harnessId: 'draft-acp', mode: 'agent', skills: [], canDispatchCode: false },
  })
  const lastReply = async (sessionId: string) =>
    (await user.json<TaskDetail>(`tasks/${sessionId}`)).messages.findLast(message => message.role === 'assistant')?.text ?? ''
  const { sessionId: chat } = await user.confirmedJson<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'mcp-list latch-browser' },
  })
  await settled(user, chat)
  const acpTurn = async (prompt: string) => {
    await user.confirmedJson(`tasks/${chat}/prompt`, { body: { requestId: randomUUID(), prompt } })
    await settled(user, chat)
    return lastReply(chat)
  }
  expect(await lastReply(chat)).not.toContain(DRAFT_DELIVERY_TOOL)
  await user.json(`custom-agents/${agent.id}`, {
    method: 'PATCH',
    body: {
      requestId: randomUUID(),
      baseRevision: agent.revision,
      canDispatchCode: true,
      dispatchPreferences: { mode: 'defaults' as const },
      canUseGitHub: true,
    } satisfies CustomAgentPatch,
  })
  expect(await acpTurn('mcp-list latch-browser')).toContain(DRAFT_DELIVERY_TOOL)

  const call = (tool: string, args: object) => `browser ${JSON.stringify([{ tool, args }])}`
  await acpTurn(call(START_CODE_SESSION, { projectId: state.projectId, requirements: 'Fix the retry timer.' }))
  const handoff = (await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat)}`)).handoffs[0]!
  await expect.poll(async () => (await user.json<Handoff>(`handoffs/${handoff.id}`)).status, { timeout: 20_000 }).toBe('returned')
  // An ACP Harness is above the unattended ceiling: the result rides with the next turn, and what changed is noted once.
  await expect.poll(async () => (await acpTurn('echo first')).includes(INTRO), { timeout: 20_000 }).toBe(true)
  expect(await acpTurn(call(DRAFT_DELIVERY_TOOL, { session: handoff.targetSessionId, ...DRAFT }))).toContain(`${DRAFT_DELIVERY_TOOL}: ok`)
  expect((await user.json<Handoff>(`handoffs/${handoff.id}`)).deliveryDraft).toMatchObject(DRAFT)
}, 90_000)
