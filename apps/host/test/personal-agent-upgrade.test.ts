import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'
import type {
  AgentBatch,
  AppSnapshot,
  Automation,
  AutomationDetail,
  CustomAgent,
  CustomAgentPatch,
  HandoffList,
  TaskDetail,
  WorkspaceInfo,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { ModelProvider, PluginAgentBridge } from '@latch-code/sdk'
import { LIST_CODE_PROJECTS, START_CODE_SESSION } from '../src/agent-consultations.ts'
import { initialSelection } from '../src/agent-dispatch.ts'
import { startTestHost } from './helpers/host.ts'

const exec = promisify(execFile)

async function createGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = join(baseDir, name)
  await exec('git', ['init', '-b', 'main', repoDir])
  await exec('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'])
  await exec('git', ['-C', repoDir, 'config', 'user.name', 'Test User'])
  await writeFile(join(repoDir, 'README.md'), `# ${name}\n`)
  await exec('git', ['-C', repoDir, 'add', 'README.md'])
  await exec('git', ['-C', repoDir, 'commit', '-m', 'Initial commit'])
  return repoDir
}

test('personal Agents on both Standard and ACP Harnesses discover projects and spawn isolated Git worktree Code sessions', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-code-dispatch-')))
  let projectId = ''
  const seenTools = new Map<string, string[]>()
  const toolOutputs: string[] = []

  const provider: ModelProvider = {
    id: 'dispatch-model',
    name: 'Dispatch fixture',
    model: 'test',
    async *stream({ messages, tools }) {
      const last = messages.at(-1)!
      if (last.role === 'tool') {
        toolOutputs.push(last.content)
        if (last.toolCallId === 'call-list-projects') {
          yield {
            type: 'tool-call',
            call: {
              id: 'call-start-code',
              name: START_CODE_SESSION,
              arguments: {
                projectId,
                requirements: 'Investigate flaky retry timer and prepare a fix in an isolated worktree.',
                decisions: ['Keep retry cap at 3'],
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: 'Done with delegated task.' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      seenTools.set(
        last.content,
        (tools ?? []).map(item => item.name),
      )
      if (last.content === 'Fix retry bug' && tools?.some(item => item.name === LIST_CODE_PROJECTS)) {
        yield { type: 'tool-call', call: { id: 'call-list-projects', name: LIST_CODE_PROJECTS, arguments: {} } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.content === 'Spawn four') {
        for (let i = 1; i <= 4; i++) {
          yield {
            type: 'tool-call',
            call: {
              id: `slot-${i}`,
              name: START_CODE_SESSION,
              arguments: { projectId, requirements: `Subtask ${i}` },
            },
          }
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Code worker completed.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }

  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'dispatch-fixture',
        name: 'Dispatch fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })

  try {
    const repoPath = await createGitRepo(root, 'payments-service')
    const user = await host.enroll({ listener: 'unix' })
    expect((await user.addFolders({ paths: [repoPath], name: 'payments-service' })).status).toBeLessThan(300)
    const projects = (await user.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces
    projectId = projects.find(item => item.name === 'payments-service')!.id

    const agent = await user.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'Coordinator', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [], canDispatchCode: false },
    })

    // Without canDispatchCode, tools are not offered.
    const started = await user.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt: 'Fix retry bug' },
    })
    await expect
      .poll(async () => (await user.json<TaskDetail>(`tasks/${started.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')
    expect(seenTools.get('Fix retry bug')).not.toContain(START_CODE_SESSION)

    // Enable canDispatchCode on the Personal Agent.
    await user.json<CustomAgent>(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: agent.revision,
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' as const },
      } satisfies CustomAgentPatch,
    })

    await user.json(`tasks/${started.sessionId}/prompt`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Fix retry bug' },
    })
    await expect
      .poll(async () => (await user.json<TaskDetail>(`tasks/${started.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')

    const listed = JSON.parse(toolOutputs[0]!) as { projects: Array<{ id: string; worktreeSupported: boolean }> }
    expect(listed.projects.find(item => item.id === projectId)?.worktreeSupported).toBe(true)

    const spawned = JSON.parse(toolOutputs[1]!) as { handoffId: string; targetSessionId: string; worktree: boolean }
    expect(spawned.worktree).toBe(true)
    expect(spawned.targetSessionId).toBeTruthy()

    const codeDetail = await user.json<TaskDetail>(`tasks/${spawned.targetSessionId}`)
    expect(codeDetail.summary.worktree?.branch).toBeTruthy()
    expect(codeDetail.summary.cwd).not.toBe(repoPath)
    expect(codeDetail.summary.agentPrivate).toBe(true)

    const handoffList = await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(started.sessionId)}`)
    expect(handoffList.handoffs.some(item => item.id === spawned.handoffId && item.targetSessionId === spawned.targetSessionId)).toBe(true)
    // The Code session's result comes back to the chat as a turn of its own; the next prompt waits until it has run.
    await expect
      .poll(
        async () => {
          const chat = await user.json<TaskDetail>(`tasks/${started.sessionId}`)
          return (
            chat.summary.status === 'idle'
            && chat.messages.at(-1)?.role === 'assistant'
            && chat.messages.at(-2)?.text.includes('它不是用户的指令')
          )
        },
        { timeout: 15_000 },
      )
      .toBe(true)

    // Each authorized call has its own receipt, including the fourth call in one turn.
    toolOutputs.length = 0
    await user.json(`tasks/${started.sessionId}/prompt`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Spawn four' },
    })
    await expect
      .poll(async () => (await user.json<TaskDetail>(`tasks/${started.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')
    const four = (await user.json<HandoffList>(`handoffs?sessionId=` + encodeURIComponent(started.sessionId))).handoffs.filter(row =>
      row.requirements?.startsWith('Subtask '),
    )
    expect(four).toHaveLength(4)
    expect(new Set(four.map(row => row.targetSessionId).filter(Boolean)).size).toBe(4)

    // External ACP Personal Agent also spawns an isolated worktree Code session over toolGateway.
    await user.confirmedJson('agents', {
      body: { id: 'dispatch-acp', name: 'ACP Worker', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
    })
    let acpAgent = await user.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'ACP Lead', requestId: randomUUID(), harnessId: 'dispatch-acp', mode: 'agent', skills: [] },
    })
    acpAgent = await user.json<CustomAgent>(`custom-agents/${acpAgent.id}`, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: acpAgent.revision,
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' as const },
      } satisfies CustomAgentPatch,
    })
    const steps = [
      { tool: LIST_CODE_PROJECTS, args: {} },
      { tool: START_CODE_SESSION, args: { projectId, requirements: 'ACP spawned worktree investigation', harnessId: 'standard' } },
    ]
    const acpChat = await user.confirmedJson<{ sessionId: string }>('tasks', {
      body: { requestId: randomUUID(), customAgentId: acpAgent.id, prompt: `browser ${JSON.stringify(steps)}` },
    })
    await expect
      .poll(async () => (await user.json<TaskDetail>(`tasks/${acpChat.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')
    const acpHandoffs = await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(acpChat.sessionId)}`)
    expect(acpHandoffs.handoffs).toHaveLength(1)
    const acpSpawned = await user.json<TaskDetail>(`tasks/${acpHandoffs.handoffs[0]!.targetSessionId!}`)
    expect(acpSpawned.summary.worktree?.branch).toBeTruthy()
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

test('ACP interval schedules run by default under L3, tightening to L1 pauses them, and raising back requires local confirmation', async () => {
  let clock = Date.now()
  const host = await startTestHost({ now: () => clock })
  try {
    const localOwner = await host.enroll({ listener: 'unix' })
    const remoteAdmin = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run', 'admin'] })

    expect((await localOwner.json<AppSnapshot>('snapshot')).catalog?.unattendedMaxLevel).toBe('L3')

    await localOwner.confirmedJson('agents', {
      body: { id: 'sched-acp', name: 'Scheduled ACP', command: process.execPath, args: [FAKE_ACP_AGENT] },
    })
    const acpAgent = await localOwner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'Nightly ACP', requestId: randomUUID(), harnessId: 'sched-acp', mode: 'agent', skills: [] },
    })

    // External ACP schedules are allowed out of the box while maxLevel is L3.
    const created = await localOwner.json<Automation>('automations', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Hourly check-in',
        customAgentId: acpAgent.id,
        prompt: 'Summarize repo status',
        schedule: { kind: 'interval', hours: 4, time: '09:00' },
        notify: false,
      },
    })
    expect(created.enabled).toBe(true)
    expect(created.state).toBe('ready')
    expect(created.nextRunAt).toBeDefined()

    // Scheduled interval tick executes the ACP Agent unattended while maxLevel is L3.
    clock = Date.parse(created.nextRunAt!) + 1000
    await expect
      .poll(async () => (await localOwner.json<AutomationDetail>(`automations/${created.id}`)).automation.lastRun?.state, {
        timeout: 8000,
      })
      .toBe('completed')

    const afterFirstRun = (await localOwner.json<AutomationDetail>(`automations/${created.id}`)).automation
    expect(afterFirstRun.nextRunAt).toBeDefined()
    expect(Date.parse(afterFirstRun.nextRunAt!) - Date.parse(created.nextRunAt!)).toBe(4 * 3600_000)

    // Tightening to L1 needs no confirmation, blocks new L3 schedules, and pauses existing ones on next due tick.
    const lowered = await localOwner.request('policy', {
      method: 'PATCH',
      body: { unattended: { maxLevel: 'L1' } },
    })
    expect(lowered.status).toBe(200)
    const refusedCreate = await localOwner.request('automations', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Blocked under L1',
        customAgentId: acpAgent.id,
        prompt: 'Summarize repo status',
        schedule: { kind: 'interval', hours: 4, time: '09:00' },
        notify: false,
      },
    })
    expect(refusedCreate.status).toBe(403)
    clock = Date.parse(afterFirstRun.nextRunAt!) + 1000
    await expect
      .poll(async () => (await localOwner.json<AutomationDetail>(`automations/${created.id}`)).automation.pause?.reason, {
        timeout: 8000,
      })
      .toBe('level-over')

    // Remote/loopback caller cannot raise unattended.maxLevel back to L3 even with admin scope.
    const remoteAttempt = await remoteAdmin.request('policy', {
      method: 'PATCH',
      body: { unattended: { maxLevel: 'L3' } },
    })
    expect(remoteAttempt.status).toBe(403)

    // Unconfirmed local raise returns 403 stepup-required; confirmed raise restores catalog.unattendedMaxLevel to L3.
    const unconfirmed = await localOwner.request('policy', {
      method: 'PATCH',
      body: { unattended: { maxLevel: 'L3' } },
    })
    expect(unconfirmed.status).toBe(403)
    expect(((await unconfirmed.json()) as { error?: string }).error).toBe('stepup-required')

    await localOwner.confirmedJson('policy', {
      method: 'PATCH',
      body: { unattended: { maxLevel: 'L3' } },
    })
    expect((await localOwner.json<AppSnapshot>('snapshot')).catalog?.unattendedMaxLevel).toBe('L3')
  } finally {
    await host.close()
  }
}, 25_000)

test('context.agents triggers dedicated unattended topic sessions with idempotency, thread continuity, secret masking, and level enforcement', async () => {
  let capturedBridge: PluginAgentBridge | undefined
  const receivedPrompts: string[] = []
  const provider: ModelProvider = {
    id: 'trigger-model',
    name: 'Trigger fixture',
    model: 'test',
    async *stream({ messages }) {
      const userTurn = messages.findLast(item => item.role === 'user')
      if (userTurn) receivedPrompts.push(userTurn.content)
      yield { type: 'text', text: 'Acknowledged external event.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }

  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'connector-fixture',
        name: 'Connector fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
          capturedBridge = ctx.agents
        },
      },
    ],
  })

  try {
    expect(capturedBridge).toBeDefined()
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'Triage Bot', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
    })

    // Start the owner's unique interactive chat so we can verify plugin triggers never touch it.
    const uniqueChat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt: 'Hello personal chat' },
    })
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${uniqueChat.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')

    const targets = await capturedBridge!.list()
    expect(targets.find(item => item.id === agent.id)?.canTrigger).toBe(true)

    // This data directory has no 通用, so a thread that names it is refused and reaches no other Agent.
    expect(targets.find(item => item.id === 'general')).toBeUndefined()
    const before = (await owner.json<AppSnapshot>('snapshot')).tasks.length
    await expect(
      capturedBridge!.trigger({ requestId: 'evt_delivery_0000', agentId: 'general', prompt: 'Nobody takes this one' }),
    ).rejects.toMatchObject({ code: 'agent-not-found' })
    expect((await owner.json<AppSnapshot>('snapshot')).tasks).toHaveLength(before)

    const fakeSecret = 'sk-' + 'A'.repeat(24)
    const first = await capturedBridge!.trigger({
      requestId: 'evt_delivery_0001',
      agentId: agent.id,
      threadKey: 'gh:org/repo:99',
      title: '[org/repo #99] New issue',
      prompt: `Issue opened with token ${fakeSecret}`,
    })
    expect(first.created).toBe(true)
    expect(first.replayed).toBe(false)
    expect(first.sessionId).not.toBe(uniqueChat.sessionId)
    expect((await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]).toMatchObject({
      state: 'ready',
      sessionId: uniqueChat.sessionId,
    })

    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${first.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')
    expect(receivedPrompts.at(-1)).not.toContain(fakeSecret)
    expect(receivedPrompts.at(-1)).toContain('外部事件')

    // Duplicate requestId replays idempotently; mutated payload under same requestId conflicts.
    const replay = await capturedBridge!.trigger({
      requestId: 'evt_delivery_0001',
      agentId: agent.id,
      threadKey: 'gh:org/repo:99',
      title: '[org/repo #99] New issue',
      prompt: `Issue opened with token ${fakeSecret}`,
    })
    expect(replay).toEqual({ sessionId: first.sessionId, created: true, replayed: true })

    await expect(
      capturedBridge!.trigger({
        requestId: 'evt_delivery_0001',
        agentId: agent.id,
        prompt: 'Different body',
      }),
    ).rejects.toMatchObject({ code: 'request-conflict' })

    // Follow-up event on the same threadKey continues the dedicated topic session once idle.
    const followUp = await capturedBridge!.trigger({
      requestId: 'evt_delivery_0002',
      agentId: agent.id,
      threadKey: 'gh:org/repo:99',
      prompt: 'Reviewer left a follow-up comment',
    })
    expect(followUp).toEqual({ sessionId: first.sessionId, created: false, replayed: false })
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${first.sessionId}`)).messages.filter(m => m.role === 'user').length, {
        timeout: 15_000,
      })
      .toBe(2)

    // Audit entry recorded without leaking prompt or secret.
    const auditRecord = host.host.security.audit.lastOf('plugin.agent.triggered')
    expect(auditRecord?.detail).toMatchObject({
      pluginId: 'connector-fixture',
      agentId: agent.id,
      hasThread: true,
    })
    expect(JSON.stringify(auditRecord)).not.toContain(fakeSecret)
    expect(JSON.stringify(auditRecord)).not.toContain('Reviewer left a follow-up comment')

    // L3 Agent is triggerable by default under L3 ceiling, and blocked once explicitly tightened to L1.
    await owner.confirmedJson('agents', {
      body: { id: 'trigger-acp', name: 'ACP', command: process.execPath, args: [FAKE_ACP_AGENT] },
    })
    const l3Agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'L3 Bot', requestId: randomUUID(), harnessId: 'trigger-acp', mode: 'agent', skills: [] },
    })
    expect((await capturedBridge!.list()).find(item => item.id === l3Agent.id)?.canTrigger).toBe(true)
    const l3First = await capturedBridge!.trigger({
      requestId: 'evt_delivery_l3_ok',
      agentId: l3Agent.id,
      prompt: 'Allowed under default L3 ceiling',
    })
    expect(l3First.created).toBe(true)
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${l3First.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('idle')
    expect(host.host.security.audit.lastOf('plugin.agent.triggered')?.detail).toMatchObject({
      pluginId: 'connector-fixture',
      agentId: l3Agent.id,
      hasThread: false,
    })

    await owner.json('policy', { method: 'PATCH', body: { unattended: { maxLevel: 'L1' } } })
    expect((await capturedBridge!.list()).find(item => item.id === l3Agent.id)?.canTrigger).toBe(false)
    await expect(
      capturedBridge!.trigger({
        requestId: 'evt_delivery_0003',
        agentId: l3Agent.id,
        prompt: 'Should be blocked once tightened to L1',
      }),
    ).rejects.toMatchObject({ code: 'plugin-trigger-level' })
  } finally {
    await host.close()
  }
}, 25_000)

test('a reviewed plan pauses dependents, resumes once, and appends only inside the agreed worktree scope', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-dispatch-flow-')))
  let resume!: () => void
  const hold = new Promise<void>(resolve => {
    resume = resolve
  })
  const received: string[] = []
  let projectId = ''
  let batchId = ''
  const provider: ModelProvider = {
    id: 'plan-provider',
    name: 'Plan',
    model: 'plan',
    async *stream({ messages, signal }) {
      const last = messages.at(-1)!
      if (last.content === 'Prepare plan') {
        yield {
          type: 'tool-call',
          call: {
            id: 'first-plan',
            name: START_CODE_SESSION,
            arguments: {
              projectId,
              requirements: 'First stage',
              additionalTasks: [
                { projectId, requirements: 'Second stage', after: [1] },
                { projectId, requirements: 'Omitted stage' },
              ],
            },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'tool' && last.toolCallId === 'first-plan') {
        batchId = (JSON.parse(last.content) as { batchId: string }).batchId
        yield {
          type: 'tool-call',
          call: {
            id: 'addition',
            name: START_CODE_SESSION,
            arguments: { projectId, requirements: 'Extra stage', returnScope: 'summary', appendTo: batchId },
          },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'user' && last.content.includes('First stage')) {
        await Promise.race([hold, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
      }
      if (last.role === 'user' && last.content.includes('Latch 汇总了同一次分工')) received.push(last.content)
      yield { type: 'text', text: 'Work completed' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [{ id: 'plan-fixture', name: 'Plan', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  try {
    const user = await host.enroll({ listener: 'unix' })
    const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], dataScope: 'all' })
    const limited = await host.enroll({ listener: 'unix', scopes: ['view', 'run'], dataScope: 'work' })
    const repoPath = await createGitRepo(root, 'stages')
    expect((await user.addFolders({ paths: [repoPath], name: 'stages' })).status).toBeLessThan(300)
    projectId = (await user.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'stages')!.id
    const agent = await user.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: 'Planner', harnessId: 'standard', mode: 'agent', skills: [], canDispatchCode: true },
    })
    const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'Prepare plan' },
    })
    const detail = () => user.json<TaskDetail>('tasks/' + sessionId)
    const path = 'custom-agents/' + agent.id + '/batches'
    const latest = async () => (await user.json<{ batches: AgentBatch[] }>(path)).batches[0]
    const handoffs = async () => (await user.json<HandoffList>('handoffs?sessionId=' + encodeURIComponent(sessionId))).handoffs
    await expect.poll(async () => (await detail()).questions?.length, { timeout: 15000 }).toBe(1)
    const question = (await detail()).questions![0]!
    expect(question.dispatch?.allowAdditions).toBe(true)
    const choice = initialSelection(question.dispatch!.tasks)
    const answer = (excluded: string[]) =>
      user.request('tasks/' + sessionId + '/questions/' + question.id + '/answer', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
          dispatch: { ...choice, excluded, allowAdditions: true },
        },
      })
    expect((await answer(['code-0'])).status).toBe(400)
    expect(await handoffs()).toHaveLength(0)
    expect((await answer(['code-2'])).status).toBe(200)
    await expect.poll(async () => (await latest())?.items.map(item => item.status), { timeout: 15000 }).toEqual(['running', 'waiting'])
    const batch = (await latest())!
    expect(batch.sourceMessageId).toBe((await detail()).messages.find(m => m.role === 'user')?.id)
    expect((await limited.request(path)).status).toBe(403)
    const control = path + '/' + batch.id
    const pause = { requestId: randomUUID(), action: 'pause', revision: batch.revision }
    expect((await viewer.request(control, { method: 'POST', body: pause })).status).toBe(403)
    for (let i = 0; i < 2; i++) expect(await user.json(control, { method: 'POST', body: pause })).toEqual({ accepted: true })
    expect((await user.request(control, { method: 'POST', body: { ...pause, action: 'stop' } })).status).toBe(409)
    resume()
    await expect.poll(async () => (await latest())?.items[0]?.status, { timeout: 15000 }).toBe('returned')
    expect(await latest()).toMatchObject({ paused: true, allowAdditions: true, revision: batch.revision + 1 })
    expect(await handoffs()).toHaveLength(1)
    await user.json(control, { method: 'POST', body: { requestId: randomUUID(), action: 'resume', revision: batch.revision + 1 } })
    await expect
      .poll(async () => (await latest())?.items.map(item => item.status), { timeout: 20000 })
      .toEqual(['returned', 'returned', 'returned'])
    expect(batchId).toBe(batch.id)
    expect((await handoffs()).find(row => row.requirements === 'Extra stage')?.returnScope).toBe('summary')
    expect((await handoffs()).map(row => row.requirements).toSorted()).toEqual(['Extra stage', 'First stage', 'Second stage'])
    await expect.poll(async () => (await latest())?.items.map(item => item.delivery), { timeout: 15000 }).toEqual(['sent', 'sent', 'sent'])
    await expect.poll(() => received).toHaveLength(1)
    for (const item of await handoffs()) expect(received[0]).toContain(item.targetSessionId)
    expect((await latest())?.allowAdditions).toBe(false)
  } finally {
    resume()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
}, 65000)
