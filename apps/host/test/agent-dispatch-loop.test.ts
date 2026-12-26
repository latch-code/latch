import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, test } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentPatch, HandoffList, TaskDetail, TeamPreset, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { resultRequestId } from '../src/agent-code-returns.ts'
import { CONTINUE_CODE_SESSION, LIST_TEAM_PRESETS, START_TEAM_PRESET } from '../src/agent-consultations.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const exec = promisify(execFile)
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type User = Awaited<ReturnType<TestHost['enroll']>>

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-agent-dispatch-loop-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const host = await startTestHost()
  cleanups.push(() => host.close())
  const user = await host.enroll({ listener: 'unix' })
  await user.confirmedJson('policy', { method: 'PATCH', body: { unattended: { maxLevel: 'L3' } } })

  const repo = join(root, 'repo')
  await exec('git', ['init', '-b', 'main', repo])
  await writeFile(join(repo, 'README.md'), '# repo\n')
  await exec('git', ['-C', repo, 'add', 'README.md'])
  await exec('git', ['-C', repo, '-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-m', 'Initial commit'])
  expect((await user.addFolders({ paths: [repo], name: 'repo' })).status).toBeLessThan(300)
  const projectId = (await user.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'repo')!.id
  return { host, user, projectId, root }
}

async function registerFakeAcp(user: User, id: string, env: Record<string, string> = {}) {
  await user.confirmedJson('agents', {
    body: {
      id,
      name: `Fake ACP (${id})`,
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_MCP: 'dsh', ...env },
    },
  })
}

async function createDispatchAgent(user: User, harnessId: string, name = '研发统筹'): Promise<CustomAgent> {
  const created = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { requestId: randomUUID(), name, harnessId, mode: 'agent', instructions: '', skills: [] },
  })
  return user.json<CustomAgent>(`custom-agents/${created.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: created.revision, canDispatchCode: true } satisfies CustomAgentPatch,
  })
}

test('runs autoTeam and first-return verification round on an ACP Personal Agent without relying on built-in standard', async () => {
  const { user, projectId, root } = await setup()
  const specialistQueue = join(root, 'specialist-replies.json')
  const verifyCall = `board ${JSON.stringify({
    calls: [
      { tool: 'list_members', args: {} },
      { tool: 'send_to_members', args: { sends: [{ member: 'm1', prompt: 'verify auth edge case' }] } },
    ],
  })}`
  await writeFile(specialistQueue, JSON.stringify([`\`\`\`\n${verifyCall}\n\`\`\``, 'verified-round-2']))

  await registerFakeAcp(user, 'acp-lead', { FAKE_ACP_FENCED_COMMAND: '1' })
  await registerFakeAcp(user, 'acp-specialist', { FAKE_ACP_REPLY_QUEUE: specialistQueue })

  const leadAgent = await createDispatchAgent(user, 'acp-lead')
  const specialist = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '安全专员',
      harnessId: 'acp-specialist',
      mode: 'agent',
      instructions: '重点核对越权边界。',
      skills: [],
    },
  })

  const splitPrompt = `board ${JSON.stringify({
    tool: 'propose_todos',
    args: {
      goal: '并行核查接口与补齐测试',
      items: [
        {
          name: '鉴权核查',
          title: '核查鉴权中间件',
          prompt: 'inspect auth middleware',
          owns: ['src/auth'],
          specialist: 's1',
        },
        {
          name: '单测补齐',
          title: '补齐边界用例',
          prompt: 'echo tests-ready',
          owns: ['test/auth'],
        },
      ],
    },
  })}`

  const started = await user.confirmedJson<{ sessionId: string }>('tasks', {
    body: {
      requestId: randomUUID(),
      customAgentId: leadAgent.id,
      workspaceId: projectId,
      prompt: splitPrompt,
      autoTeam: true,
      autoTeamAgents: [specialist.id],
    },
  })

  await expect
    .poll(
      async () => {
        const snap = await user.json<AppSnapshot>('snapshot')
        return snap.teams?.find(team => team.leadSessionId === started.sessionId)
      },
      { timeout: 25_000 },
    )
    .toBeDefined()

  await expect
    .poll(
      async () => {
        const snap = await user.json<AppSnapshot>('snapshot')
        const team = snap.teams?.find(item => item.leadSessionId === started.sessionId)
        return team?.state === 'returned' && (team.rounds?.length ?? 0) >= 2 ? team : null
      },
      { timeout: 30_000 },
    )
    .not.toBeNull()

  const snap = await user.json<AppSnapshot>('snapshot')
  const team = snap.teams!.find(item => item.leadSessionId === started.sessionId)!
  expect(team.members.map(member => member.harnessId)).toEqual(['acp-specialist', 'acp-lead'])
  for (const member of team.members) {
    const task = snap.tasks.find(row => row.id === member.sessionId)!
    expect(task.worktree?.branch).toMatch(/^latch\//u)
  }

  await expect
    .poll(
      async () => {
        const detail = await user.json<TaskDetail>(`tasks/${started.sessionId}`)
        return detail.messages.some(message => message.text.includes('verified-round-2'))
      },
      { timeout: 20_000 },
    )
    .toBe(true)
}, 60_000)

test('closes the Personal Agent loop with list_team_presets, start_team_preset, and continue_code_session while enforcing ownership', async () => {
  const { user, projectId } = await setup()
  await registerFakeAcp(user, 'acp-worker')
  await registerFakeAcp(user, 'acp-implementer')
  const agent = await createDispatchAgent(user, 'acp-worker')

  const { preset } = await user.json<{ preset: TeamPreset }>('team-presets', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '双角色攻坚',
      description: '架构先行与实现验证',
      splitWay: 'manual',
      notesShared: true,
      lead: { harnessId: 'acp-worker' },
      roles: [
        { id: 'rol_arch00000001', name: '架构', duty: '梳理模块接口', harnessId: 'acp-worker', owns: ['src/core'] },
        { id: 'rol_impl00000002', name: '实现', duty: '编写代码与测试', harnessId: 'acp-worker', owns: ['src/app'] },
      ],
    },
  })

  const acceptance = '所有单测通过且无越界改动。' + '保留兼容行为。'.repeat(95) + '附上验证命令。'
  const dispatchSteps = [
    { tool: LIST_TEAM_PRESETS, args: {} },
    {
      tool: START_TEAM_PRESET,
      args: {
        presetId: preset.name,
        projectId,
        goal: '重构登录会话并补齐回归测试',
        acceptance,
        tasks: [
          { role: '@架构', prompt: 'echo arch-contract-done' },
          { role: '实现', prompt: 'echo impl-tests-done' },
        ],
      },
    },
  ]

  const chat = await user.confirmedJson<{ sessionId: string }>('tasks', {
    body: {
      requestId: randomUUID(),
      customAgentId: agent.id,
      prompt: `browser ${JSON.stringify(dispatchSteps)}`,
    },
  })

  // The team is still only a proposal. Change one member's Harness without changing the lead or the other member.
  const pending = async () => (await user.json<TaskDetail>(`tasks/${chat.sessionId}`)).questions?.[0]
  await expect.poll(async () => (await pending())?.dispatch, { timeout: 20_000 }).toBeDefined()
  const question = (await pending())!
  const review = question.dispatch!
  expect(question.state).toBe('pending')
  expect(review.tasks).toHaveLength(1)
  expect(review.tasks[0]!.roles.map(role => role.profile.harnessId)).toEqual(['acp-worker', 'acp-worker', 'acp-worker'])
  expect((await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat.sessionId)}`)).handoffs).toHaveLength(0)
  const tasks = review.tasks.map(({ id, worktree, returnScope, roles }) => ({
    id,
    worktree,
    returnScope,
    roles: roles.map(({ id, profile, goal }, index) => ({
      id,
      profile: index === 2 ? { harnessId: 'acp-implementer' } : profile,
      ...(goal ? { goal } : {}),
    })),
  }))
  const answer = {
    requestId: randomUUID(),
    answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
    dispatch: { tasks },
  }
  expect(await user.json(`tasks/${chat.sessionId}/questions/${question.id}/answer`, { method: 'POST', body: answer })).toMatchObject({
    answered: true,
    requestId: answer.requestId,
  })

  // Wait for the Personal Agent's dispatch turn to settle first so we can verify its tool output cleanly.
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${chat.sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')
  const afterDispatch = await user.json<TaskDetail>(`tasks/${chat.sessionId}`)
  expect(afterDispatch.messages.at(-1)?.text).toContain(`${START_TEAM_PRESET}: ok:`)

  // Wait until the preset team finishes, returns to the Lead Code session, the Lead settles, and the result returns to the Personal Agent chat!
  await expect
    .poll(
      async () => {
        const list = await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat.sessionId)}`)
        const handoff = list.handoffs[0]
        if (!handoff || handoff.status !== 'returned') return null
        const detail = await user.json<TaskDetail>(`tasks/${chat.sessionId}`)
        return detail.messages.some(message => message.requestId === resultRequestId(handoff.id)) ? handoff : null
      },
      { timeout: 30_000 },
    )
    .not.toBeNull()

  const firstHandoff = (await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat.sessionId)}`)).handoffs[0]!
  expect(firstHandoff.acceptance).toBe(acceptance)
  expect(firstHandoff.result?.summary).toContain(acceptance)
  const leadSessionId = firstHandoff.targetSessionId!
  expect(leadSessionId).toBeTruthy()
  const snapAfterTeam = await user.json<AppSnapshot>('snapshot')
  const launchedTeam = snapAfterTeam.teams?.find(item => item.leadSessionId === leadSessionId)
  expect(launchedTeam).toMatchObject({
    state: 'returned',
    presetId: preset.id,
    notesShared: true,
  })
  expect(launchedTeam?.members).toHaveLength(2)
  expect(launchedTeam?.members.map(member => member.harnessId)).toEqual(['acp-worker', 'acp-implementer'])
  for (const member of launchedTeam!.members) {
    expect(snapAfterTeam.tasks.find(task => task.id === member.sessionId)?.harnessId).toBe(member.harnessId)
  }

  // Now send a follow-up instruction to the settled dispatched Code session via continue_code_session.
  await expect.poll(async () => (await user.json<TaskDetail>(`tasks/${chat.sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')

  const continueSteps = [
    {
      tool: CONTINUE_CODE_SESSION,
      args: {
        sessionId: leadSessionId,
        requirements: 'echo follow-up-edge-cases-fixed',
      },
    },
  ]
  await user.confirmedJson(`tasks/${chat.sessionId}/prompt`, {
    body: { requestId: randomUUID(), prompt: `browser ${JSON.stringify(continueSteps)}` },
  })

  await expect
    .poll(
      async () => {
        const list = await user.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat.sessionId)}`)
        const followUp = list.handoffs.find(item => item.id !== firstHandoff.id)
        if (!followUp || followUp.status !== 'returned') return false
        const detail = await user.json<TaskDetail>(`tasks/${chat.sessionId}`)
        return (
          detail.summary.status === 'idle'
          && detail.messages.some(
            message => message.requestId === resultRequestId(followUp.id) && message.text.includes('follow-up-edge-cases-fixed'),
          )
        )
      },
      { timeout: 25_000 },
    )
    .toBe(true)

  // Security check: an unrelated Code session not dispatched by this Personal Agent cannot be continued by it.
  const unrelated = await user.confirmedJson<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), harnessId: 'acp-worker', workspaceId: projectId, prompt: 'echo unrelated-user-session' },
  })
  await expect
    .poll(async () => (await user.json<TaskDetail>(`tasks/${unrelated.sessionId}`)).summary.status, { timeout: 20_000 })
    .toBe('idle')

  const unauthorizedSteps = [
    {
      tool: CONTINUE_CODE_SESSION,
      args: {
        sessionId: unrelated.sessionId,
        requirements: 'echo should-be-denied',
      },
    },
  ]
  await user.confirmedJson(`tasks/${chat.sessionId}/prompt`, {
    body: { requestId: randomUUID(), prompt: `browser ${JSON.stringify(unauthorizedSteps)}` },
  })
  await expect
    .poll(
      async () => {
        const detail = await user.json<TaskDetail>(`tasks/${chat.sessionId}`)
        return detail.summary.status === 'idle' ? (detail.messages.at(-1)?.text ?? '') : ''
      },
      { timeout: 20_000 },
    )
    .toContain('只能追问这位 Agent 之前派出的代码会话')
}, 60_000)
