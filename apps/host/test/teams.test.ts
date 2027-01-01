import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TEAM_LIMITS,
  TEAM_RETURN_ASK,
  TEAM_RETURN_HEADING,
  teamSplitGuide,
  type AppSnapshot,
  type CustomAgent,
  type TaskDetail,
  type TeamAnswer,
  type TeamSummary,
  type WorkProposalSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { AppError, type HarnessPlugin, type ModelProvider } from '@latch-code/sdk'
import {
  distinctNames,
  modePickOf,
  nameOf,
  outOfBoundsPaths,
  TEAM_CUT_MARK,
  teamMemberBrief,
  teamReturnText,
  TeamStore,
  type TeamRecord,
} from '../src/teams.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SLOW = { timeout: 60_000 }
const WAIT = { timeout: 20_000, interval: 50 }
const run = promisify(execFile)

/** The Host and its HTTP client share this event loop while Git prepares the test project. */
async function projectGit(cwd: string, ...args: string[]): Promise<void> {
  await run('git', ['-c', `core.hooksPath=${devNull}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull },
  })
}

/** A Host with two Harnesses, `alpha` and `beta`: the fake ACP agent twice, each with its own record of sessions. */
async function fixture(directories?: { dataDir: string; workspaceRoot: string }, state?: string, demo = false) {
  const root = state ?? (await mkdtemp(join(tmpdir(), 'latch-teams-')))
  if (!state) cleanups.push(() => rm(root, { recursive: true, force: true }))
  const t = await startTestHost({ demo, ...directories })
  cleanups.push(() => t.close().catch(() => undefined))
  const owner = await t.enroll({ listener: 'unix' })
  const defined = (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.map(harness => harness.id) ?? []
  for (const id of ['alpha', 'beta'])
    if (!defined.includes(id))
      await owner.confirmedJson('agents', {
        body: {
          id,
          name: id === 'alpha' ? 'Alpha' : 'Beta',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_STATE: join(root, `${id}.json`), FAKE_ACP_CAPS: 'load,resume' },
        },
      })
  return { t, owner, root }
}

/**
 * A fixture model's cue in the latest user message. The results that go back to the lead quote what each member was
 * asked, so a cue inside them is not one for the lead.
 */
const asks = (last: unknown, cue: string) => {
  const text = JSON.stringify(last)
  return text.includes(cue) && !text.includes(TEAM_RETURN_HEADING)
}
const detailOf = (device: TestDevice, sessionId: string) => device.json<TaskDetail>(`tasks/${sessionId}`)
const snapshotOf = (device: TestDevice) => device.json<AppSnapshot>('snapshot')
const errorOf = async (response: Response) => ({ status: response.status, error: ((await response.json()) as { error: string }).error })

async function settled(device: TestDevice, sessionId: string): Promise<TaskDetail> {
  let detail: TaskDetail | undefined
  await vi.waitFor(async () => {
    detail = await detailOf(device, sessionId)
    expect(['idle', 'failed', 'cancelled']).toContain(detail.summary.status)
  }, WAIT)
  return detail!
}

/** A Code session on `alpha` whose first turn runs `prompt`, settled unless told otherwise. */
async function leadSession(owner: TestDevice, prompt = 'echo lead', body: Record<string, unknown> = {}, wait = true): Promise<string> {
  const response = await owner.confirmed('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), prompt, harnessId: 'alpha', mode: 'agent', ...body },
  })
  expect(response.status).toBe(201)
  const { sessionId } = (await response.json()) as { sessionId: string }
  if (wait) await settled(owner, sessionId)
  return sessionId
}

const task = (title: string, prompt: string, harnessId: string) => ({ title, prompt, harnessId })
const startTeam = (device: TestDevice, lead: string, body: Record<string, unknown>) =>
  device.request(`tasks/${lead}/team`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
async function started(device: TestDevice, lead: string, body: Record<string, unknown>): Promise<TeamSummary> {
  const response = await startTeam(device, lead, body)
  const answer = (await response.json()) as TeamAnswer & { error?: string; message?: string }
  expect([response.status, answer.error, answer.message]).toEqual([201, undefined, undefined])
  return answer.team
}
const teamOf = async (device: TestDevice, id: string) => (await device.json<TeamAnswer>(`teams/${id}`)).team
async function teamIn(device: TestDevice, id: string, state: TeamSummary['state']): Promise<TeamSummary> {
  let team: TeamSummary | undefined
  await vi.waitFor(async () => {
    team = await teamOf(device, id)
    expect(team.state).toBe(state)
  }, WAIT)
  return team!
}
const userTexts = async (device: TestDevice, sessionId: string) =>
  (await detailOf(device, sessionId)).messages.flatMap(message => (message.role === 'user' ? [message.text] : []))
const returnsIn = async (device: TestDevice, sessionId: string) =>
  (await userTexts(device, sessionId)).filter(text => text.startsWith(TEAM_RETURN_HEADING))
/**
 * The lead after its `count`th return has been answered: the Host records the return and starts the lead's turn on it,
 * which on a slow machine can come after the session already looked settled, so a prompt sent then would read the
 * return's reply instead of its own. One read sees the return, a reply after it and the session at rest.
 */
async function returnedTo(device: TestDevice, sessionId: string, count: number): Promise<void> {
  await vi.waitFor(async () => {
    const detail = await detailOf(device, sessionId)
    const isReturn = (message: TaskDetail['messages'][number]) => message.role === 'user' && message.text.startsWith(TEAM_RETURN_HEADING)
    expect(detail.messages.filter(isReturn)).toHaveLength(count)
    const last = detail.messages.findLastIndex(isReturn)
    expect(detail.messages.slice(last + 1).some(message => message.role === 'assistant')).toBe(true)
    expect(['idle', 'failed', 'cancelled']).toContain(detail.summary.status)
  }, WAIT)
}

async function allowAll(device: TestDevice, sessionIds: readonly string[]): Promise<void> {
  await vi.waitFor(async () => {
    const waiting = (await snapshotOf(device)).approvals.filter(approval => sessionIds.includes(approval.sessionId))
    expect(waiting.length).toBe(sessionIds.length)
    for (const approval of waiting)
      await device.confirmed(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
  }, WAIT)
}

async function audited(t: TestHost, action: string): Promise<Array<{ detail: Record<string, unknown> }>> {
  const log = await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  return log
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
    .filter(entry => entry.action === action)
}

describe('a team started by an authorized turn', () => {
  const prompt = '把两项检查分给不同成员'
  const assignments = [
    { name: '前端', title: '核对表单', prompt: '检查表单的边界条件', harness: 'standard' },
    { name: '后端', title: '核对路由', prompt: '检查路由的边界条件' },
  ]

  async function automaticFixture(
    options: {
      beforeVerification?: () => Promise<void>
      beforeDependency?: () => Promise<void>
      oversizedPlan?: true
      fileEdits?: 'safe' | 'mixed'
      directories?: { dataDir: string; workspaceRoot: string }
    } = {},
  ) {
    const responseTools: string[][] = []
    const provider: ModelProvider = {
      id: 'auto-team-fixture',
      name: 'auto-team-fixture',
      model: 'fixture',
      async *stream({ messages, tools }) {
        const last = messages.at(-1)
        if (last?.role === 'user' && asks(last, assignments[0]!.prompt)) await options.beforeDependency?.()
        if (last?.role === 'user' && JSON.stringify(last).includes(TEAM_RETURN_HEADING)) {
          responseTools.push(tools.map(tool => tool.name))
          if (options.beforeVerification && tools.some(tool => tool.name === 'send_to_members')) {
            await options.beforeVerification()
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'send_to_members',
                arguments: { sends: [{ member: 'm1', prompt: '复核表单校验' }] },
              },
            }
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'send_to_members',
                arguments: { sends: [{ member: 'm2', prompt: '超出本轮的一次派活' }] },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
        }
        if (options.fileEdits && last?.role === 'user' && tools.some(tool => tool.name === 'write_file')) {
          const review = asks(last, '复核表单校验')
          const worker = assignments.some(assignment => asks(last, assignment.prompt))
          if (review || worker || asks(last, '单独继续编辑')) {
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'write_file',
                arguments: { path: review ? 'review.txt' : 'result.txt', content: '已核对' },
              },
            }
            if (options.fileEdits === 'mixed' && asks(last, assignments[0]!.prompt)) {
              yield {
                type: 'tool-call',
                call: { id: randomUUID(), name: 'fixture_external_action', arguments: {} },
              }
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
        }
        if (last?.role === 'user' && asks(last, prompt) && tools.some(tool => tool.name === 'propose_todos')) {
          yield {
            type: 'tool-call' as const,
            call: {
              id: randomUUID(),
              name: 'propose_todos',
              arguments: {
                goal: '核对边界条件',
                items: options.oversizedPlan
                  ? Array.from({ length: TEAM_LIMITS.autoMembers + 1 }, (_, index) => ({
                      name: `检查${index}`,
                      title: `检查条件${index}`,
                      prompt: `复核条件${index}`,
                    }))
                  : options.beforeDependency
                    ? [assignments[0], { ...assignments[1], after: [assignments[0]!.name] }]
                    : assignments,
              },
            },
          }
          yield { type: 'finish' as const, reason: 'tool-calls' as const }
        } else {
          yield { type: 'text' as const, text: '检查完成' }
          yield { type: 'finish' as const, reason: 'stop' as const }
        }
      },
    }
    const host = await startTestHost({
      ...options.directories,
      demo: false,
      providerId: provider.id,
      sessionFolders: true,
      plugins: [
        {
          id: provider.id,
          name: provider.name,
          version: '1',
          description: '',
          activate(ctx) {
            ctx.registerProvider(provider)
            if (options.fileEdits === 'mixed')
              ctx.registerTool({
                name: 'fixture_external_action',
                description: 'Unlisted tool used only to verify that its approval is still requested.',
                parameters: { type: 'object', properties: {} },
                requiresApproval: false,
                kind: 'other',
                async execute() {
                  return { text: 'Should not have been called' }
                },
              })
          },
        },
      ],
    })
    cleanups.push(() => host.close())
    return { host, owner: await host.enroll({ listener: 'unix' }), responseTools }
  }

  async function automaticTeam(owner: TestDevice, lead: string): Promise<TeamSummary> {
    let team: TeamSummary | undefined
    await vi.waitFor(async () => {
      team = (await snapshotOf(owner)).teams?.find(row => row.leadSessionId === lead)
      if (!team) {
        const detail = await detailOf(owner, lead)
        expect(team, detail.messages.map(message => message.text).join('\n')).toBeDefined()
      }
    }, WAIT)
    return team!
  }

  it('starts one team from the Code start request and returns both results to that turn’s session', SLOW, async () => {
    const { host, owner } = await automaticFixture()
    const body = { requestId: randomUUID(), lead: { prompt, harnessId: 'standard' }, autoTeam: true, acceptance: '列出边界条件' }
    const { leadSessionId: lead } = await owner.json<{ leadSessionId: string }>('teams', { method: 'POST', body })
    const done = await teamIn(owner, (await automaticTeam(owner, lead)).id, 'returned')
    expect(done.members.map(member => [member.name, member.harnessId, member.state])).toEqual([
      ['前端', 'standard', 'done'],
      ['后端', 'standard', 'done'],
    ])
    const workerTasks = await Promise.all(done.members.map(member => detailOf(owner, member.sessionId!)))
    expect(new Set(workerTasks.map(worker => worker.summary.cwd)).size).toBe(2)
    expect(workerTasks.every(worker => worker.summary.sessionFolder)).toBe(true)
    await returnedTo(owner, lead, 1)
    expect(done.goal).toBe(prompt)
    const [returned] = await returnsIn(owner, lead)
    expect(returned).toContain('列出边界条件')
    expect(returned).toContain(`总任务（用户的话）：\n${prompt}`)
    expect((await detailOf(owner, lead)).messages[0]?.id).toBe(done.messageId)
    expect(await owner.json('teams', { method: 'POST', body })).toMatchObject({ leadSessionId: lead })
    await owner.json(`tasks/${lead}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
    await settled(owner, lead)
    expect((await snapshotOf(owner)).teams?.map(team => team.id)).toEqual([done.id])
    expect((await audited(host, 'team.started')).map(row => row.detail.automatic)).toEqual([true])
  })

  it('requires the personal Agent’s Code dispatch setting and limits the team to full-data devices', SLOW, async () => {
    const { host, owner } = await automaticFixture()
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '协调员', harnessId: 'standard', mode: 'agent' },
    })
    const submission = { customAgentId: agent.id, autoTeam: true, prompt }
    expect(await errorOf(await owner.request('tasks', { method: 'POST', body: { requestId: randomUUID(), ...submission } }))).toEqual({
      status: 409,
      error: 'auto-team-not-authorized',
    })
    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, canDispatchCode: true },
    })
    const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), ...submission },
    })
    const done = await teamIn(owner, (await automaticTeam(owner, lead)).id, 'returned')
    await returnedTo(owner, lead, 1)
    const reader = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
    expect((await snapshotOf(reader)).teams ?? []).toEqual([])
    expect((await reader.request(`teams/${done.id}`)).status).toBe(404)
    const workers = await Promise.all(done.members.map(member => detailOf(owner, member.sessionId!)))
    expect(workers.every(worker => worker.summary.agentPrivate && !worker.summary.agent)).toBe(true)
    expect(workers.every(worker => worker.permission?.expectedMode === 'ask')).toBe(true)
    await owner.json(`tasks/${lead}/prompt`, { method: 'POST', body: { requestId: randomUUID(), autoTeam: true, prompt } })
    await vi.waitFor(async () => expect((await snapshotOf(owner)).teams?.filter(row => row.leadSessionId === lead)).toHaveLength(2), WAIT)
    await returnedTo(owner, lead, 2)
  })

  it('keeps automatic team planning isolated on the first direct turn after a Harness switch', SLOW, async () => {
    const { owner } = await automaticFixture()
    await owner.confirmedJson('agents', {
      body: { id: 'old-planner', name: 'Old', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: 'Planner', harnessId: 'old-planner', mode: 'agent', canDispatchCode: true },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'echo private prior' },
    })
    await settled(owner, sessionId)
    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, harnessId: 'standard', switchHarness: true },
    })
    expect((await snapshotOf(owner)).agentChats?.[agent.id]).toMatchObject({ state: 'empty', carryContextFrom: sessionId })
    const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, autoTeam: true, prompt },
    })
    await teamIn(owner, (await automaticTeam(owner, lead)).id, 'returned')
    await returnedTo(owner, lead, 1)
    expect(JSON.stringify((await detailOf(owner, lead)).messages)).not.toContain('private prior')
  })

  it('allows only the first actual return to send one round to the original workers', SLOW, async () => {
    const { owner, responseTools } = await automaticFixture({ beforeVerification: async () => {} })
    const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), harnessId: 'standard', autoTeam: true, prompt },
    })
    const done = await teamIn(owner, (await automaticTeam(owner, lead)).id, 'returned')
    expect(done.round).toBe(2)
    expect(done.rounds?.map(round => round.by)).toEqual(['person', 'agent'])
    await returnedTo(owner, lead, 2)
    const workers = await Promise.all(done.members.map(member => userTexts(owner, member.sessionId!)))
    expect(workers).toEqual([['检查表单的边界条件', '复核表单校验'], ['检查路由的边界条件']])
    expect(responseTools).toHaveLength(2)
    expect(responseTools[0]).toContain('send_to_members')
    expect(responseTools[1]).not.toContain('send_to_members')
    await owner.json(`tasks/${lead}/prompt`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: TEAM_RETURN_HEADING + ' 字面内容，无权发新一轮。' },
    })
    await settled(owner, lead)
    expect(responseTools.at(-1)).not.toContain('send_to_members')
    expect((await teamOf(owner, done.id)).round).toBe(2)
  })

  it('keeps a split larger than the auto-start allowance as an ordinary proposal', SLOW, async () => {
    const { owner } = await automaticFixture({ oversizedPlan: true })
    const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), harnessId: 'standard', autoTeam: true, prompt },
    })
    await settled(owner, lead)
    const snapshot = await snapshotOf(owner)
    expect(snapshot.teams ?? []).toEqual([])
    expect(snapshot.workProposals?.find(proposal => proposal.from.sessionId === lead)?.entries).toHaveLength(TEAM_LIMITS.autoMembers + 1)
    expect(snapshot.items ?? []).toEqual([])
  })

  it('starts a queued automatic member separately from a manually opened session on its to-do', SLOW, async () => {
    let release!: () => void
    const waiting = new Promise<void>(resolve => void (release = resolve))
    const { owner } = await automaticFixture({ beforeDependency: () => waiting })
    try {
      const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'standard', autoTeam: true, prompt },
      })
      const team = await automaticTeam(owner, lead)
      const queued = team.members[1]!
      expect(queued.state).toBe('queued')
      const item = (await snapshotOf(owner)).items?.find(item => item.id === queued.itemId)
      expect(item).toBeDefined()
      const { sessionId: manualSession } = await owner.json<{ sessionId: string }>(`work/items/${queued.itemId}/start`, {
        method: 'POST',
        body: { requestId: randomUUID(), baseRevision: item!.revision, mode: 'chat', prompt: '手动核对同一条待办' },
      })
      await settled(owner, manualSession)
      release()
      const done = await teamIn(owner, team.id, 'returned')
      const worker = done.members[1]!
      expect(worker.state).toBe('done')
      expect(worker.sessionId).not.toBe(manualSession)
      expect((await detailOf(owner, worker.sessionId!)).summary).toMatchObject({
        harnessId: 'standard',
        mode: 'agent',
        sessionFolder: true,
      })
      expect(await userTexts(owner, worker.sessionId!)).toEqual([assignments[1]!.prompt])
      expect(await userTexts(owner, manualSession)).toEqual(['手动核对同一条待办'])
      await settled(owner, lead)
    } finally {
      release()
    }
  })

  it('stops the team during its first return before an outstanding verification call', SLOW, async () => {
    let release!: () => void
    const waiting = new Promise<void>(resolve => void (release = resolve))
    const { owner, responseTools } = await automaticFixture({ beforeVerification: () => waiting })
    try {
      const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'standard', autoTeam: true, prompt },
      })
      const team = await automaticTeam(owner, lead)
      await vi.waitFor(() => expect(responseTools[0]).toContain('send_to_members'), WAIT)
      const stopped = await owner.json<TeamAnswer>(`teams/${team.id}/stop`, {
        method: 'POST',
        body: { requestId: randomUUID() },
      })
      expect(stopped.team).toMatchObject({ state: 'kept', kept: 'stopped' })
      release()
      await settled(owner, lead)
      expect((await teamOf(owner, team.id)).round).toBeUndefined()
    } finally {
      release()
    }
  })

  it(
    'lets explicitly authorized workers edit project files through verification while leaving other calls and later turns gated',
    SLOW,
    async () => {
      const { host, owner } = await automaticFixture({ fileEdits: 'mixed', beforeVerification: async () => {} })
      const restricted = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
      const task = { harnessId: 'standard', autoTeam: true, autoTeamEdits: true, prompt }
      expect((await restricted.request('tasks', { method: 'POST', body: { requestId: randomUUID(), ...task } })).status).toBe(403)
      const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), ...task },
      })
      const team = await automaticTeam(owner, lead)
      await vi.waitFor(async () => {
        const current = await teamOf(owner, team.id)
        expect(current.members[0]?.state).toBe('waiting')
        expect(current.members[1]?.state).toBe('done')
      }, WAIT)
      const working = (await teamOf(owner, team.id)).members.map(member => member.sessionId!)
      const workers = await Promise.all(working.map(id => detailOf(owner, id)))
      expect(workers[0]?.approvals.map(approval => [approval.toolName, approval.risk])).toEqual([['fixture_external_action', 'R2']])
      expect(workers.every(worker => worker.permission?.expectedMode === 'ask')).toBe(true)
      for (const worker of workers) expect(await readFile(join(worker.summary.cwd!, 'result.txt'), 'utf8')).toBe('已核对')
      await owner.json(`approvals/${workers[0]!.approvals[0]!.id}`, {
        method: 'POST',
        body: { requestId: randomUUID(), decision: 'reject' },
      })
      const complete = await teamIn(owner, team.id, 'returned')
      expect(complete.round).toBe(2)
      expect(await readFile(join(workers[0]!.summary.cwd!, 'review.txt'), 'utf8')).toBe('已核对')
      expect((await audited(host, 'team.started'))[0]?.detail.automaticEdits).toBe(true)
      expect((await audited(host, 'team.round.started'))[0]?.detail.automaticEdits).toBe(true)

      await owner.json(`tasks/${working[0]}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: '单独继续编辑' } })
      await vi.waitFor(async () => {
        const standalone = await detailOf(owner, working[0]!)
        expect(standalone.approvals.map(approval => [approval.toolName, approval.risk])).toEqual([['write_file', 'R1']])
      }, WAIT)
      await owner.json(`tasks/${working[0]}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })

      await returnedTo(owner, lead, 2)
      await owner.json(`tasks/${lead}/prompt`, { method: 'POST', body: { requestId: randomUUID(), autoTeam: true, prompt } })
      await vi.waitFor(async () => {
        const snapshot = await snapshotOf(owner)
        const next = snapshot.teams?.find(row => row.id !== team.id && row.leadSessionId === lead)
        expect(next?.members[1]?.state).toBe('waiting')
      }, WAIT)
      expect((await audited(host, 'team.started')).map(row => row.detail.automaticEdits)).toEqual([true, undefined])
    },
  )

  it('does not transfer a queued worker’s edit grant to a different device that resumes it', SLOW, async () => {
    let release!: () => void
    const waiting = new Promise<void>(resolve => void (release = resolve))
    const { host, owner } = await automaticFixture({ fileEdits: 'safe', beforeDependency: () => waiting })
    try {
      const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'standard', autoTeam: true, autoTeamEdits: true, prompt },
      })
      const team = await automaticTeam(owner, lead)
      await settled(owner, lead)
      const queued = team.members[1]!
      const hold = await owner.json<TeamAnswer>(`teams/${team.id}/members/${queued.itemId}`, {
        method: 'POST',
        body: { requestId: randomUUID(), op: 'stop' },
      })
      expect(hold.team.members[1]?.held).toBe(true)
      const second = await host.enroll({ listener: 'unix' })
      await second.json(`teams/${team.id}/resume`, { method: 'POST', body: { requestId: randomUUID() } })
      release()
      await vi.waitFor(async () => {
        const current = await teamOf(owner, team.id)
        expect(current.members.map(member => member.state)).toEqual(['done', 'waiting'])
        const worker = await detailOf(owner, current.members[1]!.sessionId!)
        expect(worker.approvals.map(approval => [approval.toolName, approval.risk])).toEqual([['write_file', 'R1']])
      }, WAIT)
    } finally {
      release()
    }
  })

  it('replays accepted planning requests after a restart while their team remains open', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-auto-team-restart-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(directories.workspaceRoot, { recursive: true })
    let release!: () => void
    const waiting = new Promise<void>(resolve => void (release = resolve))
    const { host, owner } = await automaticFixture({ directories, beforeDependency: () => waiting })
    const quietStart = { requestId: randomUUID(), harnessId: 'standard', autoTeam: true, prompt: '这一项先单独看' }
    try {
      const firstCode = await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body: quietStart })
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '协调员', harnessId: 'standard', mode: 'agent' },
      })
      const enabled = await owner.json<CustomAgent>(`custom-agents/${agent.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: agent.revision, canDispatchCode: true },
      })
      const firstPersonal = { requestId: randomUUID(), customAgentId: agent.id, autoTeam: true, prompt: '无需分工的第一条' }
      const { sessionId: lead } = await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body: firstPersonal })
      await settled(owner, lead)
      const plan = { requestId: randomUUID(), autoTeam: true, prompt, acceptance: '检查两项边界' }
      const path = `tasks/${lead}/prompt`
      await owner.json(path, { method: 'POST', body: plan })
      const team = await automaticTeam(owner, lead)
      await settled(owner, lead)
      const holding = owner.json<TeamAnswer>(`teams/${team.id}/hold`, { method: 'POST', body: { requestId: randomUUID() } })
      await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[1]?.held).toBe(true), WAIT)
      release()
      expect((await holding).team.state).toBe('running')
      await owner.json(`custom-agents/${agent.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: enabled.revision, canDispatchCode: false },
      })
      await host.host.close()

      const restarted = await automaticFixture({ directories })
      const replay = (route: string, body: Record<string, unknown>) =>
        restarted.host.raw('unix', `api/${route}`, {
          method: 'POST',
          headers: { authorization: `Latch-Device ${owner.credential}` },
          body,
        })
      const accepted = await replay(path, plan)
      expect(accepted.status).toBe(200)
      expect(await accepted.json()).toEqual({ accepted: true })
      expect(await errorOf(await replay(path, { ...plan, acceptance: '更换验收要求' }))).toEqual({ status: 409, error: 'request-conflict' })
      expect(await errorOf(await restarted.owner.request(path, { method: 'POST', body: plan }))).toEqual({
        status: 409,
        error: 'request-conflict',
      })
      const work = await restarted.host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
      expect((await work.request(path, { method: 'POST', body: plan })).status).toBe(403)
      expect((await replay('tasks', quietStart)).status).toBe(201)
      expect(await (await replay('tasks', quietStart)).json()).toEqual(firstCode)
      expect(await (await replay('tasks', firstPersonal)).json()).toEqual({ sessionId: lead })
      expect((await teamOf(restarted.owner, team.id)).state).toBe('running')
      expect((await snapshotOf(restarted.owner)).teams?.map(row => row.id)).toEqual([team.id])
      expect((await detailOf(restarted.owner, lead)).messages.filter(message => message.requestId === plan.requestId)).toHaveLength(1)
    } finally {
      release()
    }
  })
})

describe('a team started by a person', () => {
  it(
    'starts each task on its Harness at the same time, waits while they wait, and returns both results to the lead once',
    SLOW,
    async () => {
      const { t, owner } = await fixture()
      const lead = await leadSession(owner)
      expect((await snapshotOf(owner)).catalog?.features?.teams).toBe(true)
      const team = await started(owner, lead, {
        goal: '两头一起查',
        tasks: [task('查前端', 'permission', 'alpha'), task('查后端', 'permission', 'beta')],
      })
      expect(team).toMatchObject({ leadSessionId: lead, goal: '两头一起查', state: 'running' })
      expect(team.members.map(member => [member.title, member.harnessId])).toEqual([
        ['查前端', 'alpha'],
        ['查后端', 'beta'],
      ])
      const members = team.members.map(member => member.sessionId!)
      expect(members.every(Boolean)).toBe(true)

      // Both ask for approval at the same time: the team runs on, each member shown as waiting, nothing sent yet.
      await vi.waitFor(async () => {
        expect((await teamOf(owner, team.id)).members.map(member => member.state)).toEqual(['waiting', 'waiting'])
      }, WAIT)
      expect((await teamOf(owner, team.id)).state).toBe('running')
      expect(await returnsIn(owner, lead)).toEqual([])
      const snapshot = await snapshotOf(owner)
      expect(snapshot.teams?.map(row => row.id)).toEqual([team.id])
      for (const [index, id] of members.entries()) {
        const summary = snapshot.tasks.find(row => row.id === id)!
        expect(summary).toMatchObject({ teamOf: { teamId: team.id, leadSessionId: lead }, harnessId: index ? 'beta' : 'alpha' })
        // An ordinary 待办 holds each member.
        expect(snapshot.items?.find(item => item.id === team.members[index]!.itemId)?.sessionIds).toEqual([id])
      }

      // One open team per lead; a member cannot lead; the same request answers the same team.
      expect(await errorOf(await startTeam(owner, lead, { tasks: [task('再来', 'echo x', 'alpha')] }))).toEqual({
        status: 409,
        error: 'team-open',
      })
      expect(await errorOf(await startTeam(owner, members[0]!, { tasks: [task('套娃', 'echo x', 'alpha')] }))).toEqual({
        status: 409,
        error: 'team-lead',
      })

      await allowAll(owner, members)
      const done = await teamIn(owner, team.id, 'returned')
      expect(done.members.map(member => [member.state, member.said])).toEqual([
        ['done', 'allowed'],
        ['done', 'allowed'],
      ])
      const returns = await returnsIn(owner, lead)
      expect(returns).toHaveLength(1)
      expect(returns[0]).toContain('【查前端】（Alpha）：已完成\n交给它的要求：permission\nallowed')
      expect(returns[0]).toContain('【查后端】（Beta）：已完成\n交给它的要求：permission\nallowed')
      expect(returns[0]!.endsWith(TEAM_RETURN_ASK)).toBe(true)
      const detail = await settled(owner, lead)
      expect(detail.messages.find(message => message.id === done.returnedMessageId)?.text).toBe(returns[0])
      // Sent once: later looks send nothing more, and the lead's agent answered it.
      await new Promise(resolve => setTimeout(resolve, 1_200))
      expect(await returnsIn(owner, lead)).toHaveLength(1)
      expect(detail.messages.at(-1)).toMatchObject({ role: 'assistant' })

      // The results are other agents' words: what the lead proposes from now on is marked as from outside content.
      await owner.json(`tasks/${lead}/prompt`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          prompt: `board ${JSON.stringify({ tool: 'propose_todo', args: { title: '后续', prompt: '把两边的结论合起来写进文档。' } })}`,
        },
      })
      await vi.waitFor(async () => {
        expect((await snapshotOf(owner)).workProposals?.find(row => row.from.sessionId === lead)).toMatchObject({ external: true })
      }, WAIT)

      expect((await audited(t, 'team.started')).map(entry => entry.detail)).toEqual([
        { teamId: team.id, leadSessionId: lead, members: 2, harnessIds: ['alpha', 'beta'] },
      ])
      expect((await audited(t, 'team.returned')).map(entry => entry.detail)).toMatchObject([
        { teamId: team.id, leadSessionId: lead, members: 2 },
      ])
      expect(await audited(t, 'work.item.started')).toHaveLength(2)
      // With that team ended, the lead may start the next.
      const next = await started(owner, lead, { tasks: [task('第二轮', 'echo again', 'beta')] })
      await teamIn(owner, next.id, 'returned')
      expect((await returnsIn(owner, lead)).at(-1)).toContain('echo: echo again')
    },
  )

  it("starts a group the lead's agent proposed, with an entry the person edited, on the Harness each names", SLOW, async () => {
    const { owner } = await fixture()
    const items = [
      { title: '读日志', prompt: 'echo logs', harness: 'beta' },
      { title: '读配置', prompt: 'echo config' },
      { title: '以后再说', prompt: 'echo later' },
    ]
    const lead = await leadSession(owner, `board ${JSON.stringify({ tool: 'propose_todos', args: { goal: '排查超时', items } })}`)
    let proposal: WorkProposalSummary | undefined
    await vi.waitFor(async () => {
      proposal = (await snapshotOf(owner)).workProposals?.find(row => row.from.sessionId === lead)
      expect(proposal?.entries).toHaveLength(3)
    }, WAIT)
    // Another session's proposal is not this lead's plan.
    const other = await leadSession(owner)
    expect(await errorOf(await startTeam(owner, other, { proposal: { id: proposal!.id, baseRevision: proposal!.revision } }))).toEqual({
      status: 409,
      error: 'team-proposal',
    })

    const team = await started(owner, lead, {
      proposal: {
        id: proposal!.id,
        baseRevision: proposal!.revision,
        entries: [{ index: 0 }, { index: 1, title: '读配置（改）', prompt: 'echo edited' }],
      },
    })
    expect(team).toMatchObject({ proposalId: proposal!.id, goal: '排查超时', messageId: proposal!.from.messageId })
    expect(team.members.map(member => [member.title, member.harnessId])).toEqual([
      ['读日志', 'beta'],
      ['读配置（改）', 'alpha'],
    ])
    const done = await teamIn(owner, team.id, 'returned')
    const [text] = await returnsIn(owner, lead)
    expect(text).toContain('【读日志】（Beta）：已完成\n交给它的要求：echo logs\necho: echo logs')
    // Named by the start of its edited title, as nobody gave it a name.
    expect(text).toContain('【读配置】（Alpha）：已完成\n交给它的要求：echo edited\necho: echo edited')
    // The entry not named still waits for the person; the two started are ordinary 待办 that record the proposal.
    const snapshot = await snapshotOf(owner)
    expect(snapshot.workProposals?.find(row => row.id === proposal!.id)?.entries?.map(entry => entry.state)).toEqual([
      'accepted',
      'accepted',
      'pending',
    ])
    for (const member of done.members)
      expect(snapshot.items?.find(item => item.id === member.itemId)).toMatchObject({
        from: { proposalId: proposal!.id, sessionId: lead },
        sessionIds: [member.sessionId],
      })
  })

  it('says in the return which member failed and which never started, and keeps no team when none starts', SLOW, async () => {
    const { owner } = await fixture()
    const lead = await leadSession(owner)
    const none = await startTeam(owner, lead, { tasks: [task('没有这个', 'echo x', 'nope')] })
    expect(await errorOf(none)).toEqual({ status: 409, error: 'harness-unavailable' })
    expect((await snapshotOf(owner)).teams).toBeUndefined()

    const team = await started(owner, lead, {
      tasks: [task('会崩的', 'crash', 'beta'), task('好的', 'echo fine', 'alpha'), task('没有这个', 'echo x', 'nope')],
    })
    expect(team.members[2]).toMatchObject({ state: 'unstarted', refusal: expect.stringContaining('nope') })
    expect(team.members[2]).not.toHaveProperty('sessionId')
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.members.map(member => member.state)).toEqual(['failed', 'done', 'unstarted'])
    const [text] = await returnsIn(owner, lead)
    expect(text).toContain('【会崩的】（Beta）：失败了\n交给它的要求：crash\n这个成员没有正常结束')
    expect(text).toContain('【好的】（Alpha）：已完成\n交给它的要求：echo fine\necho: echo fine')
    expect(text).toContain('【没有这个】（nope）：没有开始')
  })

  it('waits with the results while the lead is busy, and sends them once it is idle', SLOW, async () => {
    const { owner } = await fixture()
    const lead = await leadSession(owner, 'endturn', {}, false)
    await vi.waitFor(async () => expect((await detailOf(owner, lead)).summary.status).toBe('running'), WAIT)
    const team = await started(owner, lead, { tasks: [task('快的', 'echo quick', 'beta')] })
    await teamIn(owner, team.id, 'returning')
    await new Promise(resolve => setTimeout(resolve, 1_500))
    expect((await teamOf(owner, team.id)).state).toBe('returning')
    expect(await returnsIn(owner, lead)).toEqual([])
    await owner.json(`tasks/${lead}/cancel`, { method: 'POST', body: {} })
    await teamIn(owner, team.id, 'returned')
    expect(await returnsIn(owner, lead)).toHaveLength(1)
  })

  it('stops: members still at work are cancelled, the results are kept and never sent', SLOW, async () => {
    const { t, owner } = await fixture()
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('长活一', 'endturn', 'alpha'), task('长活二', 'endturn', 'beta')] })
    await vi.waitFor(async () => {
      expect((await teamOf(owner, team.id)).members.map(member => member.state)).toEqual(['running', 'running'])
    }, WAIT)
    expect((await viewer.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })).status).toBe(403)
    const stopped = await owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })
    expect(stopped.status).toBe(200)
    const kept = await teamIn(owner, team.id, 'kept')
    expect(kept).toMatchObject({ kept: 'stopped' })
    expect(kept.members.map(member => member.state)).toEqual(['cancelled', 'cancelled'])
    for (const member of kept.members) expect((await detailOf(owner, member.sessionId!)).summary.status).toBe('cancelled')
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(await returnsIn(owner, lead)).toEqual([])
    expect(await errorOf(await owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } }))).toEqual({
      status: 200,
      error: undefined,
    })
    expect((await audited(t, 'team.stopped')).map(entry => entry.detail)).toEqual([{ teamId: team.id }])
    expect((await audited(t, 'team.kept')).map(entry => entry.detail)).toEqual([{ teamId: team.id, reason: 'stopped' }])
  })

  it('refuses a list that is too long, empty words, both forms at once, and a device without run', SLOW, async () => {
    const { t, owner } = await fixture()
    const lead = await leadSession(owner)
    const many = Array.from({ length: TEAM_LIMITS.members + 1 }, (_, index) => task(`第 ${index} 个`, 'echo x', 'alpha'))
    for (const body of [
      { tasks: many },
      { tasks: [task('空的', '   ', 'alpha')] },
      { tasks: [task('太长', 'x'.repeat(TEAM_LIMITS.promptChars + 1), 'alpha')] },
      { tasks: [task('一', 'echo x', 'alpha')], proposal: { id: `wpp_${'A'.repeat(22)}`, baseRevision: 1 } },
      {},
    ])
      expect((await errorOf(await startTeam(owner, lead, body))).status).toBe(400)
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    expect((await startTeam(viewer, lead, { tasks: [task('一', 'echo x', 'alpha')] })).status).toBe(403)
    expect(await errorOf(await owner.request(`teams/tem_${'Z'.repeat(22)}`))).toEqual({ status: 404, error: 'team-not-found' })
    expect((await snapshotOf(owner)).teams).toBeUndefined()
    expect(await audited(t, 'team.started')).toEqual([])
  })
})

describe('what a member is called', () => {
  it('is the name it was given, or the start of its task; the results and the agent call it so', SLOW, async () => {
    const { owner } = await fixture()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [
        { ...task('读一遍登录接口，记下超时的地方', 'echo login', 'alpha'), name: '登录排查' },
        task('核对回执：签名与顺序', 'echo receipt', 'beta'),
      ],
    })
    expect(team.members.map(member => [member.name, member.title])).toEqual([
      ['登录排查', '读一遍登录接口，记下超时的地方'],
      ['核对回执', '核对回执：签名与顺序'],
    ])
    await teamIn(owner, team.id, 'returned')
    const [text] = await returnsIn(owner, lead)
    expect(text).toContain('【登录排查】（Alpha）：已完成')
    expect(text).toContain('【核对回执】（Beta）：已完成')
  })
})

describe('the model a member runs on', () => {
  it("is the one the person chose for that member, checked as any session's is, and never the lead's", SLOW, async () => {
    const { owner } = await fixture()
    const lead = await leadSession(owner)
    // A service that does not exist: the member's own start refuses it, and the other member runs.
    const team = await started(owner, lead, {
      tasks: [
        { ...task('有模型', 'echo a', 'alpha'), model: { providerId: 'no-such-service', model: 'm' } },
        task('没写模型', 'echo b', 'beta'),
      ],
    })
    expect(team.members.map(member => member.state === 'unstarted')).toEqual([true, false])
    expect(team.members[0]!.refusal).toBeTruthy()
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.members.map(member => member.state)).toEqual(['unstarted', 'done'])
  })

  it(
    "starts a member on its Harness's own choices (including permission mode), refuses one it does not offer, and runs the rest",
    SLOW,
    async () => {
      const { owner, root } = await fixture()
      // A Harness that reports its own model and thinking options.
      await owner.confirmedJson('agents', {
        body: {
          id: 'gamma',
          name: 'Gamma',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: {
            FAKE_ACP_CONFIG: 'options',
            FAKE_ACP_MODES: 'build,plan',
            FAKE_ACP_EFFORT_BY_MODEL: '1',
            FAKE_ACP_STATE: join(root, 'gamma.json'),
          },
        },
      })
      const lead = await leadSession(owner)
      const chosen = [
        { configId: 'model', value: 'large' },
        { configId: 'effort', value: 'max' },
      ]
      const team = await started(owner, lead, {
        tasks: [task('照常', 'echo a', 'alpha'), { ...task('大模型', 'echo b', 'gamma'), config: chosen }],
      })
      expect(team.members.map(member => member.state)).toEqual(['running', 'running'])
      const member = await settled(owner, team.members[1]!.sessionId!)
      expect(member.config?.map(option => [option.id, option.currentValue])).toEqual(
        expect.arrayContaining([
          ['model', 'large'],
          ['effort', 'max'],
        ]),
      )
      await teamIn(owner, team.id, 'returned')
      // The lead answers the results it was sent: nothing is left running for the next test.
      await vi.waitFor(async () => expect((await returnsIn(owner, lead)).length).toBe(1), WAIT)
      await settled(owner, lead)

      const lead2 = await leadSession(owner)
      const refused = await started(owner, lead2, {
        tasks: [
          // Latch 内置 takes no Harness model options: its own start refuses them.
          { ...task('内置的选项', 'echo c', 'standard'), config: [{ configId: 'model', value: 'large' }] },
          // A member's own permission mode pick is applied to that member's session.
          { ...task('另选权限', 'echo d', 'gamma'), config: [{ configId: 'mode', value: 'plan' }] },
          { ...task('自己的默认', 'echo e', 'gamma'), ownModel: true },
          // A value the agent does not offer is known only once its session is up: that session fails before any turn.
          { ...task('没有的模型', 'echo f', 'gamma'), config: [{ configId: 'model', value: 'huge' }] },
        ],
      })
      expect(refused.members.map(one => one.state === 'unstarted')).toEqual([true, false, false, false])
      expect(refused.members[0]!.refusal).toContain('不能在开始前')
      expect(refused.members[1]!.mode).toBe('plan')
      const after = await teamIn(owner, refused.id, 'returned')
      expect(after.members.map(one => one.state)).toEqual(['unstarted', 'done', 'done', 'failed'])
      const modePicked = await detailOf(owner, after.members[1]!.sessionId!)
      expect(modePicked.config?.find(option => option.id === 'mode')?.currentValue).toBe('plan')
      const unoffered = await detailOf(owner, after.members[3]!.sessionId!)
      expect(unoffered.config?.find(option => option.id === 'model')?.currentValue).toBe('small')
      expect(unoffered.messages.some(message => message.role === 'assistant')).toBe(false)
      await vi.waitFor(async () => expect((await returnsIn(owner, lead2)).length).toBe(1), WAIT)
      await settled(owner, lead2)
    },
  )

  it('refuses start choices out of bounds before anything starts', SLOW, async () => {
    const { owner } = await fixture()
    const lead = await leadSession(owner)
    const twice = {
      ...task('两次', 'echo a', 'alpha'),
      config: [
        { configId: 'model', value: 'a' },
        { configId: 'model', value: 'b' },
      ],
    }
    const many = {
      ...task('太多', 'echo a', 'alpha'),
      config: Array.from({ length: 17 }, (_, index) => ({ configId: `o${index}`, value: 'v' })),
    }
    for (const body of [{ tasks: [twice] }, { tasks: [many] }, { tasks: [{ ...task('不对', 'echo a', 'alpha'), ownModel: false }] }])
      expect(await errorOf(await startTeam(owner, lead, body))).toEqual({ status: 400, error: 'invalid-input' })
    expect((await snapshotOf(owner)).teams ?? []).toEqual([])
  })
})

describe('who reads a team, and as whom its results go back', () => {
  it("makes a private lead's members private and shows the team only to the full data scope", SLOW, async () => {
    const { t, owner } = await fixture()
    // Enrolled before anything runs: once the results go back the lead works on them in full access, which holds every
    // confirmation (a new device's too) until it settles.
    const devices = {
      work: await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' }),
      files: await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'files' }),
    }
    const lead = await leadSession(owner)
    const original = t.host.bridge.agentPrivate.bind(t.host.bridge)
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === lead || original(id))
    const team = await started(owner, lead, { tasks: [task('私下查', 'echo secret', 'beta')] })
    const done = await teamIn(owner, team.id, 'returned')
    const member = done.members[0]!.sessionId!
    expect(original(member)).toBe(true)
    expect((await returnsIn(owner, lead))[0]).toContain('echo: echo secret')
    expect((await snapshotOf(owner)).teams?.map(row => row.id)).toEqual([team.id])
    for (const dataScope of ['work', 'files'] as const) {
      const device = devices[dataScope]
      const snapshot = await snapshotOf(device)
      expect(snapshot.teams, dataScope).toBeUndefined()
      expect(JSON.stringify(snapshot), dataScope).not.toContain(team.id)
      expect(await errorOf(await device.request(`teams/${team.id}`)), dataScope).toEqual({ status: 404, error: 'team-not-found' })
      expect(
        await errorOf(await device.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })),
        dataScope,
      ).toEqual({ status: 404, error: 'team-not-found' })
      expect((await startTeam(device, lead, { tasks: [task('一', 'echo x', 'alpha')] })).status, dataScope).toBe(403)
    }
  })

  it("keeps a member's reply out of a lead that is not private once the member is, and hides that member's session", SLOW, async () => {
    const { t, owner } = await fixture()
    // Before anything runs, as above: the lead's turn on the results would hold the new device's confirmation.
    const device = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('会变私有', 'permission', 'beta'), task('公开的', 'echo open', 'alpha')] })
    const secret = team.members[0]!.sessionId!
    // A member of a lead that is not private starts without private context, so its reply can go back.
    expect(t.host.bridge.agentPrivate(secret)).toBe(false)
    const original = t.host.bridge.agentPrivate.bind(t.host.bridge)
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === secret || original(id))
    await allowAll(owner, [secret])
    await teamIn(owner, team.id, 'returned')
    const [text] = await returnsIn(owner, lead)
    expect(text).toContain('【会变私有】（Beta）：已完成\n交给它的要求：会变私有\n它的会话是私有的，结果没有附在这里')
    expect(text).not.toContain('allowed')
    expect(text).toContain('echo: echo open')
    const seen = (await snapshotOf(device)).teams?.find(row => row.id === team.id)
    expect(seen?.members[0]).toEqual(expect.not.objectContaining({ sessionId: expect.anything(), said: expect.anything() }))
    expect(seen?.members[1]).toMatchObject({ sessionId: team.members[1]!.sessionId, said: 'echo: echo open' })
  })

  it('neither reads nor sends why a member failed once its session is private and the lead is not', SLOW, async () => {
    const { t, owner } = await fixture()
    const lead = await leadSession(owner, 'endturn', {}, false)
    const team = await started(owner, lead, { tasks: [task('私有的', 'crash', 'beta'), task('公开的', 'crash', 'beta')] })
    await teamIn(owner, team.id, 'returning')
    const [secret, open] = team.members.map(member => member.sessionId!)
    const original = t.host.bridge.agentPrivate.bind(t.host.bridge)
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === secret || original(id))
    const detail = vi.spyOn(t.host.bridge, 'detail')
    await owner.json(`tasks/${lead}/cancel`, { method: 'POST', body: {} })
    await teamIn(owner, team.id, 'returned')
    const read = detail.mock.calls.map(([id]) => id)
    expect(read).toContain(open)
    expect(read).not.toContain(secret)
    const [text] = await returnsIn(owner, lead)
    expect(text).toMatch(/【私有的】（Beta）：失败了\n交给它的要求：私有的\n它的会话是私有的，结果没有附在这里[^\n]*\n\n/u)
    expect(text).toMatch(/【公开的】（Beta）：失败了\n交给它的要求：crash\n这个成员没有正常结束，没有可用的结果。\n失败原因：./u)
    expect(text!.match(/失败原因：/gu)).toHaveLength(1)
  })

  it('keeps the results when the device that started the team is removed, or the lead is archived', SLOW, async () => {
    const { t, owner } = await fixture()
    const phone = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'] })
    const lead = await leadSession(owner)
    const team = await started(phone, lead, { tasks: [task('等批准', 'permission', 'beta')] })
    const member = team.members[0]!.sessionId!
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]!.state).toBe('waiting'), WAIT)
    expect((await owner.request(`devices/${phone.id}`, { method: 'DELETE', body: {} })).status).toBe(200)
    await allowAll(owner, [member])
    expect(await teamIn(owner, team.id, 'kept')).toMatchObject({ kept: 'device-removed', members: [{ state: 'done', said: 'allowed' }] })
    expect(await returnsIn(owner, lead)).toEqual([])

    const other = await leadSession(owner)
    const second = await started(owner, other, { tasks: [task('等批准', 'permission', 'alpha')] })
    await vi.waitFor(async () => expect((await teamOf(owner, second.id)).members[0]!.state).toBe('waiting'), WAIT)
    await owner.json(`tasks/${other}`, { method: 'PATCH', body: { archived: true } })
    await allowAll(owner, [second.members[0]!.sessionId!])
    expect(await teamIn(owner, second.id, 'kept')).toMatchObject({ kept: 'lead-gone' })
    expect(await returnsIn(owner, other)).toEqual([])
    expect((await audited(t, 'team.kept')).map(entry => entry.detail.reason)).toEqual(['device-removed', 'lead-gone'])
    expect(await audited(t, 'team.returned')).toEqual([])
  })

  it('takes an open team up again after a restart and returns its results once', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-teams-restart-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(directories.workspaceRoot, { recursive: true })
    const { t, owner } = await fixture(directories, root)
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('做完的', 'echo before', 'beta'), task('没做完的', 'permission', 'alpha')] })
    await vi.waitFor(async () => {
      expect((await teamOf(owner, team.id)).members.map(member => member.state)).toEqual(['done', 'waiting'])
    }, WAIT)
    await t.host.close()
    const stored = JSON.parse(await readFile(join(directories.dataDir, 'work', 'teams.json'), 'utf8')) as { teams: TeamRecord[] }
    expect(stored.teams).toMatchObject([{ id: team.id, state: 'running', actor: { deviceId: owner.id } }])
    expect((await stat(join(directories.dataDir, 'work', 'teams.json'))).mode & 0o777).toBe(0o600)

    const again = await fixture(directories, root)
    const done = await teamIn(again.owner, team.id, 'returned')
    // The run the Host's stop cut short ended nobody knows how; the one that had finished kept its result.
    expect(done.members.map(member => member.state)).toEqual(['done', 'unknown'])
    const returns = await returnsIn(again.owner, lead)
    expect(returns).toHaveLength(1)
    expect(returns[0]).toContain('【做完的】（Beta）：已完成\n交给它的要求：echo before\necho: echo before')
    expect(returns[0]).toContain('【没做完的】（Alpha）：结束方式未知')
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(await returnsIn(again.owner, lead)).toHaveLength(1)
    expect((await snapshotOf(again.owner)).tasks.find(row => row.id === done.members[0]!.sessionId)?.teamOf).toEqual({
      teamId: team.id,
      leadSessionId: lead,
    })
  })

  it('gives each member a new worktree of its own when the project takes them', SLOW, async () => {
    const { t, owner } = await fixture()
    const project = join(t.root, 'studio')
    await mkdir(project)
    await projectGit(project, 'init', '-q', '-b', 'main')
    await writeFile(join(project, 'README.md'), '# studio\n')
    await projectGit(project, 'add', '.')
    await projectGit(project, 'commit', '-q', '-m', 'first')
    expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
    const workspaceId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item =>
      item.path.endsWith('/studio'),
    )!.id
    const lead = await leadSession(owner, 'echo lead', { workspaceId })
    const team = await started(owner, lead, { tasks: [task('一', 'echo one', 'alpha'), task('二', 'echo two', 'beta')] })
    await teamIn(owner, team.id, 'returned')
    const tasks = (await snapshotOf(owner)).tasks
    const members = team.members.map(member => tasks.find(row => row.id === member.sessionId)!)
    for (const member of members) expect(member).toMatchObject({ workspaceId, worktree: { branch: expect.stringMatching(/^latch\//u) } })
    expect(new Set(members.map(member => member.cwd)).size).toBe(2)
    expect(tasks.find(row => row.id === lead)).not.toHaveProperty('worktree')
    // The lead is told where each member's changes are.
    const [sent] = await returnsIn(owner, lead)
    for (const member of members) expect(sent).toContain(`它的改动在分支 ${member.worktree!.branch} 上`)
    // And what the check before the return found: neither committed anything, so Git had nothing to merge.
    expect(sent).toContain('合并检查（Latch 整理，没有改动任何分支')
    expect(sent).toContain('- 「一」没有用 Git 检查：没有提交，改动不在分支上。')
    expect(sent).toContain('- 「二」没有用 Git 检查：没有提交，改动不在分支上。')
    expect((await teamIn(owner, team.id, 'returned')).members.every(member => !member.conflicts)).toBe(true)
  })
})

describe('a project whose worktree cannot be made now', () => {
  it('refuses each member with the reason, never the shared folder; the same request goes through once it can', SLOW, async () => {
    const { t, owner } = await fixture()
    const project = join(t.root, 'fresh')
    await mkdir(project)
    await projectGit(project, 'init', '-q', '-b', 'main')
    expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
    const workspaceId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item =>
      item.path.endsWith('/fresh'),
    )!.id
    const items = [
      { title: '一', prompt: 'echo one' },
      { title: '二', prompt: 'echo two', harness: 'beta' },
    ]
    const lead = await leadSession(owner, `board ${JSON.stringify({ tool: 'propose_todos', args: { goal: '两件事', items } })}`, {
      workspaceId,
    })
    let proposal: WorkProposalSummary | undefined
    await vi.waitFor(async () => {
      proposal = (await snapshotOf(owner)).workProposals?.find(row => row.from.sessionId === lead)
      expect(proposal?.entries).toHaveLength(2)
    }, WAIT)
    const body = { requestId: randomUUID(), proposal: { id: proposal!.id, baseRevision: proposal!.revision } }
    const send = () => owner.request(`tasks/${lead}/team`, { method: 'POST', body })
    // A repository with no commit yet: no member starts, so no team is kept; the 待办 stay, unstarted.
    expect(await errorOf(await send())).toEqual({ status: 409, error: 'worktree-no-commit' })
    const refused = await snapshotOf(owner)
    expect(refused.teams).toBeUndefined()
    expect(refused.items?.map(item => [item.title, item.sessionIds])).toEqual([
      ['一', []],
      ['二', []],
    ])
    await writeFile(join(project, 'README.md'), '# fresh\n')
    await projectGit(project, 'add', '.')
    await projectGit(project, 'commit', '-q', '-m', 'first')
    const again = await send()
    expect(again.status).toBe(201)
    const { team } = (await again.json()) as TeamAnswer
    expect(team.members.map(member => [member.title, member.harnessId, member.state])).toEqual([
      ['一', 'alpha', 'running'],
      ['二', 'beta', 'running'],
    ])
    await teamIn(owner, team.id, 'returned')
    const after = await snapshotOf(owner)
    expect(after.items).toHaveLength(2)
    for (const member of team.members)
      expect(after.tasks.find(row => row.id === member.sessionId)).toMatchObject({
        worktree: { branch: expect.stringMatching(/^latch\//u) },
      })
    // The same request once more answers the same team.
    expect(((await (await send()).json()) as TeamAnswer).team.id).toBe(team.id)
  })
})

describe('the words sent to the lead', () => {
  const member = (title: string, reply: string, extra: Partial<TeamRecord['members'][number]> = {}) => ({
    itemId: `itm_${'A'.repeat(22)}`,
    sessionId: title,
    title,
    harnessId: 'alpha',
    state: 'done' as const,
    result: reply,
    ...extra,
  })

  it("records a member's mode only from a mode option, never from a thinking value that shares a mode's name", () => {
    const harness = {
      capabilities: { models: { owner: 'agent' } },
      catalogue: {
        options: [
          { id: 'mode', category: 'mode' },
          { id: 'thought_level', category: 'thought_level' },
        ],
      },
      permission: { modeTiers: { auto: { tier: 'model' }, default: { tier: 'ask' } } },
    } as unknown as Parameters<typeof modePickOf>[1]
    expect(modePickOf([{ configId: 'thought_level', value: 'auto' }], harness)).toBeUndefined()
    expect(modePickOf([{ configId: 'mode', value: 'acceptEdits' }], harness)).toBe('acceptEdits')
    expect(modePickOf([{ configId: '~mode', value: 'never' }], undefined)).toBe('never')
  })

  it('keeps the end of a long reply and says it was cut, and always fits one message', () => {
    const cut = teamReturnText(
      { members: [member('长的', 'x'.repeat(TEAM_LIMITS.resultChars - 3) + 'END', { resultCut: true })] },
      id => id,
    )
    expect(cut).toContain(`【长的】（alpha）：已完成\n交给它的要求：长的\n${TEAM_CUT_MARK}\nx`)
    expect(cut).toContain('END\n\n' + TEAM_RETURN_ASK)
    const full = Array.from({ length: TEAM_LIMITS.members }, (_, index) =>
      member(`成员 ${index}`.padEnd(120, '题'), 'y'.repeat(TEAM_LIMITS.resultChars - 1) + 'Z'),
    )
    const text = teamReturnText({ members: full }, () => 'H'.repeat(64))
    expect(text.length).toBeLessThan(16_000)
    expect(text.startsWith(TEAM_RETURN_HEADING)).toBe(true)
    expect(text.match(/Z\n/gu)).toHaveLength(TEAM_LIMITS.members)
  })
})

/**
 * The same Host with the demo model, so a member can be on Latch 内置 (`standard`, L1) beside the ACP Harnesses (L3). An
 * agent round runs on either: the person who turned the switch on trusts the members, whatever their level.
 */
const unattendedFixture = () => fixture(undefined, undefined, true)
const DEMO_SAID = '当前为演示模式。'

const round = (device: TestDevice, teamId: string, sends: Array<{ itemId: string; prompt: string }>, requestId = randomUUID()) =>
  device.request(`teams/${teamId}/rounds`, { method: 'POST', body: { requestId, sends } })
const dispatchSwitch = (device: TestDevice, teamId: string, agentDispatch: boolean) =>
  device.request(`teams/${teamId}`, { method: 'PATCH', body: { agentDispatch } })
/**
 * The reply to `prompt`: the last assistant message before the next user message. A round the reply starts can return
 * and get the lead's own answer before a busy machine reads the session, so the newest reply may not be this one.
 */
const say = async (device: TestDevice, sessionId: string, prompt: string): Promise<string> => {
  await device.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
  let reply = ''
  await vi.waitFor(async () => {
    const detail = await detailOf(device, sessionId)
    expect(['idle', 'failed', 'cancelled']).toContain(detail.summary.status)
    const asked = detail.messages.findLastIndex(message => message.role === 'user' && message.text === prompt)
    expect(asked).toBeGreaterThanOrEqual(0)
    const after = detail.messages.slice(asked + 1)
    const next = after.findIndex(message => message.role === 'user')
    const answer = (next < 0 ? after : after.slice(0, next)).findLast(message => message.role === 'assistant')
    expect(answer).toBeDefined()
    reply = answer!.text
  }, WAIT)
  return reply
}

describe('later rounds on an existing team', () => {
  it("sends a person's round to two members, refuses a busy member and a second open round, and returns once per round", SLOW, async () => {
    const { t, owner } = await fixture()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('一', 'echo one', 'alpha'), task('二', 'echo two', 'beta')] })
    const first = await teamIn(owner, team.id, 'returned')
    expect(first).not.toHaveProperty('round')
    const [m1, m2] = team.members.map(member => member.itemId) as [string, string]
    const [s1, s2] = team.members.map(member => member.sessionId!) as [string, string]

    // A member the person is talking to right now takes no round: refused, never queued.
    await owner.json(`tasks/${s1}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: 'endturn' } })
    await vi.waitFor(async () => expect((await detailOf(owner, s1)).summary.status).toBe('running'), WAIT)
    expect(await errorOf(await round(owner, team.id, [{ itemId: m1, prompt: 'echo again' }]))).toEqual({
      status: 409,
      error: 'team-member-busy',
    })
    await owner.json(`tasks/${s1}/cancel`, { method: 'POST', body: {} })
    await settled(owner, s1)

    const requestId = randomUUID()
    const sends = [
      { itemId: m1, prompt: 'echo second one' },
      { itemId: m2, prompt: 'permission' },
    ]
    const made = await round(owner, team.id, sends, requestId)
    expect(made.status).toBe(201)
    const open = ((await made.json()) as TeamAnswer).team
    expect(open).toMatchObject({ state: 'running', round: 2 })
    expect(open.rounds?.map(row => [row.round, row.by, row.state])).toEqual([
      [1, 'person', 'returned'],
      [2, 'person', 'running'],
    ])
    // The same request again answers the same round; another while it is open is refused.
    const again = await round(owner, team.id, sends, requestId)
    expect([again.status, ((await again.json()) as TeamAnswer).team.round]).toEqual([200, 2])
    expect(await errorOf(await round(owner, team.id, [{ itemId: m1, prompt: 'echo three' }]))).toEqual({
      status: 409,
      error: 'team-round-open',
    })
    expect(await errorOf(await round(owner, team.id, sends, requestId).then(() => round(owner, team.id, [sends[0]!], requestId)))).toEqual({
      status: 409,
      error: 'request-conflict',
    })
    await vi.waitFor(
      async () => expect((await teamOf(owner, team.id)).members.map(member => member.state)).toEqual(['done', 'waiting']),
      WAIT,
    )
    expect(await returnsIn(owner, lead)).toHaveLength(1)
    await allowAll(owner, [s2])
    const second = await teamIn(owner, team.id, 'returned')
    const returns = await returnsIn(owner, lead)
    expect(returns).toHaveLength(2)
    expect(returns[1]).toContain('【一】（Alpha）：已完成\n交给它的要求：echo second one\necho: echo second one')
    expect(returns[1]).toContain('【二】（Beta）：已完成\n交给它的要求：permission\nallowed')
    expect(returns[1]).not.toContain('echo: echo one')
    expect(second.rounds?.map(row => row.returnedMessageId)).toEqual([first.returnedMessageId, second.returnedMessageId])
    expect(second.returnedMessageId).not.toBe(first.returnedMessageId)
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(await returnsIn(owner, lead)).toHaveLength(2)

    // A round to one member: only it is in the round, and only it is in what goes back.
    await settled(owner, lead)
    const third = ((await (await round(owner, team.id, [{ itemId: m2, prompt: 'echo third two' }])).json()) as TeamAnswer).team
    expect(third.round).toBe(3)
    expect(third.rounds?.at(-1)?.members.map(member => member.itemId)).toEqual([m2])
    await teamIn(owner, team.id, 'returned')
    const last = (await returnsIn(owner, lead)).at(-1)!
    expect(last).toContain('【二】（Beta）：已完成\n交给它的要求：echo third two\necho: echo third two')
    expect(last).not.toContain('【一】')
    expect((await audited(t, 'team.round.started')).map(entry => entry.detail)).toEqual([
      { teamId: team.id, round: 2, by: 'person', members: 2 },
      { teamId: team.id, round: 3, by: 'person', members: 1 },
    ])
    // The person's own words are not outside content to the member.
    expect((await detailOf(owner, s1)).messages.find(message => message.text === 'echo second one')).not.toHaveProperty('origin')
  })

  it('reopens a stopped team, refuses a member outside the team, a device without run, and empty prompts', SLOW, async () => {
    const { t, owner } = await fixture()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('长活', 'endturn', 'alpha')] })
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]!.state).toBe('running'), WAIT)
    await owner.json(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })
    await teamIn(owner, team.id, 'kept')
    const member = team.members[0]!.itemId
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    expect((await round(viewer, team.id, [{ itemId: member, prompt: 'echo x' }])).status).toBe(403)
    expect(await errorOf(await round(owner, team.id, [{ itemId: `itm_${'B'.repeat(22)}`, prompt: 'echo x' }]))).toEqual({
      status: 404,
      error: 'team-member-not-found',
    })
    expect((await round(owner, team.id, [{ itemId: member, prompt: '   ' }])).status).toBe(400)
    expect((await round(owner, team.id, [])).status).toBe(400)
    const reopened = ((await (await round(owner, team.id, [{ itemId: member, prompt: 'echo back' }])).json()) as TeamAnswer).team
    expect(reopened).toMatchObject({ round: 2, state: 'running' })
    expect(reopened).not.toHaveProperty('kept')
    await teamIn(owner, team.id, 'returned')
    expect((await returnsIn(owner, lead)).at(-1)).toContain('echo: echo back')
  })

  it('keeps the switch off by default; on is audited first, and it goes off when the device that allowed it is removed', SLOW, async () => {
    const { t, owner } = await unattendedFixture()
    // Every device before the team: once a return is back the lead runs in full access and enrolling waits.
    const phone = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'] })
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('一', '写一句问候', 'standard')] })
    await teamIn(owner, team.id, 'returned')
    expect(await teamOf(owner, team.id)).not.toHaveProperty('agentDispatch')
    expect((await dispatchSwitch(viewer, team.id, true)).status).toBe(403)
    expect(await audited(t, 'team.dispatch.allowed')).toEqual([])

    const on = await dispatchSwitch(phone, team.id, true)
    expect([on.status, ((await on.json()) as TeamAnswer).team.agentDispatch]).toEqual([200, true])
    expect((await audited(t, 'team.dispatch.allowed')).map(entry => entry.detail)).toEqual([{ teamId: team.id, leadSessionId: lead }])
    expect((await owner.request(`devices/${phone.id}`, { method: 'DELETE', body: {} })).status).toBe(200)
    await vi.waitFor(async () => expect(await teamOf(owner, team.id)).not.toHaveProperty('agentDispatch'), WAIT)
    expect((await audited(t, 'team.dispatch.ended')).map(entry => entry.detail)).toEqual([{ teamId: team.id, reason: 'device-removed' }])

    // Off by the person, and by stopping the team.
    expect((await dispatchSwitch(owner, team.id, true)).status).toBe(200)
    expect(((await (await dispatchSwitch(owner, team.id, false)).json()) as TeamAnswer).team).not.toHaveProperty('agentDispatch')
    expect((await audited(t, 'team.dispatch.ended')).map(entry => entry.detail.reason)).toEqual(['device-removed', 'person'])

    // Stopping a round takes the switch back with it.
    expect((await dispatchSwitch(owner, team.id, true)).status).toBe(200)
    expect((await round(owner, team.id, [{ itemId: team.members[0]!.itemId, prompt: '运行 30 秒长任务' }])).status).toBe(201)
    expect((await owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })).status).toBe(200)
    await teamIn(owner, team.id, 'kept')
    expect(await teamOf(owner, team.id)).not.toHaveProperty('agentDispatch')
    await vi.waitFor(async () => {
      expect((await audited(t, 'team.dispatch.ended')).map(entry => entry.detail.reason)).toEqual(['device-removed', 'person', 'stopped'])
    }, WAIT)
  })

  it(
    "lets the lead's agent send a round through its channel only while the switch is on, as outside content, and returns it",
    SLOW,
    async () => {
      const { t, owner } = await unattendedFixture()
      const lead = await leadSession(owner)
      const team = await started(owner, lead, { tasks: [task('一', '写一句问候', 'standard'), task('二', 'echo two', 'alpha')] })
      await teamIn(owner, team.id, 'returned')
      await settled(owner, lead)
      const call = (args: unknown) => say(owner, lead, `mcp latch-skills send_to_members ${JSON.stringify(args)}`)

      // Off: the tools are not listed and a call is refused, with nothing sent.
      expect(await say(owner, lead, 'mcp-list latch-skills')).not.toContain('send_to_members')
      expect(await call({ sends: [{ member: 'm1', prompt: '再写一句' }] })).toContain('error: The user has not let you')
      expect((await teamOf(owner, team.id)).round).toBeUndefined()

      expect((await dispatchSwitch(owner, team.id, true)).status).toBe(200)
      // The live server lists them once the roster is beside it: no new session needed.
      await vi.waitFor(async () => expect(await say(owner, lead, 'mcp-list latch-skills')).toContain('list_members,send_to_members'), WAIT)
      const roster = await say(owner, lead, 'mcp latch-skills list_members')
      expect(roster).toContain('"id":"m1","name":"一","title":"一","harness":"Latch 内置","state":"done"')
      expect(roster).toContain('"id":"m2","name":"二","title":"二","harness":"Alpha","state":"done"')

      // Refused by the Host: a member not in the team. Nothing is sent.
      expect(await call({ sends: [{ member: 'm3', prompt: 'echo nobody' }] })).toContain('m3 is not a member of this team')
      expect((await teamOf(owner, team.id)).round).toBeUndefined()

      const answer = await call({ sends: [{ member: 'm1', prompt: '请再写一句问候' }] })
      expect(answer).toContain('ok: Sent as round 2.')
      const done = await teamIn(owner, team.id, 'returned')
      expect(done.rounds?.at(-1)).toMatchObject({ round: 2, by: 'agent', members: [{ itemId: team.members[0]!.itemId, state: 'done' }] })
      const back = (await returnsIn(owner, lead)).at(-1)!
      expect(back).toContain(`【一】（Latch 内置）：已完成\n交给它的要求：请再写一句问候\n${DEMO_SAID}`)
      expect(back).not.toContain('【二】')
      // The member got it as outside content: what it proposes from now on is external.
      const member = done.members[0]!.sessionId!
      expect((await detailOf(owner, member)).messages.some(message => message.role === 'user' && message.text === '请再写一句问候')).toBe(
        true,
      )
      expect((await audited(t, 'team.round.started')).map(entry => entry.detail)).toEqual([
        { teamId: team.id, round: 2, by: 'agent', members: 1 },
      ])
      // Stopping the team takes the switch back.
      await settled(owner, lead)
      expect(
        (
          (await (await owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })).json()) as {
            error?: string
          }
        ).error,
      ).toBe('team-ended')
    },
  )

  it('lets the agent send to members on any Harness once allowed, and refuses a round past the cap', SLOW, async () => {
    const { owner } = await unattendedFixture()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('一', 'echo one', 'alpha')] })
    await teamIn(owner, team.id, 'returned')
    // Only an L3 member, past the unattended ceiling: the switch goes on all the same, and the agent's round runs.
    expect((await teamOf(owner, team.id)).dispatchRefusal).toBeUndefined()
    expect((await dispatchSwitch(owner, team.id, true)).status).toBe(200)
    await returnedTo(owner, lead, 1)
    expect(
      await say(owner, lead, `mcp latch-skills send_to_members ${JSON.stringify({ sends: [{ member: 'm1', prompt: 'echo agent one' }] })}`),
    ).toContain('Sent as round 2.')
    expect((await teamIn(owner, team.id, 'returned')).rounds?.at(-1)).toMatchObject({ round: 2, by: 'agent' })
    await settled(owner, lead)

    const other = await leadSession(owner)
    const capped = await started(owner, other, { tasks: [task('一', '写一句问候', 'standard')] })
    await teamIn(owner, capped.id, 'returned')
    expect((await dispatchSwitch(owner, capped.id, true)).status).toBe(200)
    const send = (prompt: string) =>
      say(owner, other, `mcp latch-skills send_to_members ${JSON.stringify({ sends: [{ member: 'm1', prompt }] })}`)
    // No cap on the agent's rounds: past the old six, it keeps sending.
    for (let index = 0; index < 7; index++) {
      await returnedTo(owner, other, index + 1)
      expect(await send(`第 ${index} 句问候`)).toContain(`Sent as round ${index + 2}.`)
      await teamIn(owner, capped.id, 'returned')
    }
  })

  it('gives the built-in Harness the same tools while the switch is on, and its call makes a round', SLOW, async () => {
    const seen: string[][] = []
    const dispatchId = `call-${randomUUID()}`
    let dispatchAnswer: string | undefined
    const plugin: HarnessPlugin = {
      id: 'team-provider',
      name: 'fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'team-provider',
          name: 'fixture',
          model: 'fixture',
          async *stream({ messages, tools }) {
            seen.push(tools.map(tool => tool.name))
            const last = messages.at(-1)
            if (last?.role === 'tool' && last.toolCallId === dispatchId) dispatchAnswer = last.content
            // A member asked to propose: whether it is marked external says how its turn was sent.
            if (last?.role === 'user' && asks(last, 'propose now') && tools.some(tool => tool.name === 'propose_todo')) {
              yield {
                type: 'tool-call',
                call: { id: `call-${randomUUID()}`, name: 'propose_todo', arguments: { title: '后续', prompt: '把结论写进文档。' } },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            if (last?.role === 'user' && asks(last, 'dispatch it')) {
              yield {
                type: 'tool-call',
                call: {
                  id: dispatchId,
                  name: 'send_to_members',
                  arguments: { sends: [{ member: 'm1', prompt: 'propose now' }] },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: 'ok' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const t = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const model = { providerId: 'team-provider', model: 'fixture' }
    const lead = await leadSession(owner, 'hello', { harnessId: 'standard', model })
    const team = await started(owner, lead, { tasks: [{ ...task('一', '写一句问候', 'standard'), model }] })
    await teamIn(owner, team.id, 'returned')
    await settled(owner, lead)
    const member = team.members[0]!.sessionId!
    const proposals = async () => ((await snapshotOf(owner)).workProposals ?? []).filter(row => row.from.sessionId === member)
    // A person's round is the person's words: what the member proposes from it is not outside content.
    expect((await round(owner, team.id, [{ itemId: team.members[0]!.itemId, prompt: 'propose now' }])).status).toBe(201)
    await teamIn(owner, team.id, 'returned')
    await vi.waitFor(async () => expect(await proposals()).toHaveLength(1), WAIT)
    expect((await proposals())[0]!.external).toBeUndefined()
    await settled(owner, lead)
    expect(seen.flat()).not.toContain('send_to_members')
    expect((await dispatchSwitch(owner, team.id, true)).status).toBe(200)
    // The tools of the run that 'dispatch it' started: the run the returned results start may already have come after it.
    const from = seen.length
    await say(owner, lead, 'dispatch it')
    expect(seen[from]).toEqual(expect.arrayContaining(['list_members', 'send_to_members']))
    await vi.waitFor(() => expect(dispatchAnswer).toContain('Sent as round 3.'), WAIT)
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.rounds?.at(-1)).toMatchObject({ round: 3, by: 'agent' })
    // The agent's words reach the member as outside content: what it proposes from them is external.
    await vi.waitFor(async () => expect(await proposals()).toHaveLength(2), WAIT)
    expect((await proposals()).filter(row => row.external)).toHaveLength(1)
    expect((await returnsIn(owner, lead)).at(-1)).toContain('【一】（Latch 内置）：已完成\n交给它的要求：propose now\nok')
  })
})

describe('start page POST /teams, acceptance, diff stats, permissions, and mid-flight operations', () => {
  it(
    'creates an idle lead with members on POST /teams (我来分), includes Host diff stats and acceptance on return, and replays idempotently',
    SLOW,
    async () => {
      const seenPrompts: string[] = []
      const plugin: HarnessPlugin = {
        id: 'diff-provider',
        name: 'diff-fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'diff-provider',
            name: 'diff-fixture',
            model: 'fixture',
            async *stream({ messages, tools }) {
              const text = JSON.stringify(messages)
              seenPrompts.push(text)
              const last = messages.at(-1)
              if (last?.role === 'user' && asks(last, 'write README') && tools.some(tool => tool.name === 'write_file')) {
                yield {
                  type: 'tool-call',
                  call: {
                    id: `call-${randomUUID()}`,
                    name: 'write_file',
                    arguments: { path: 'README.md', content: '# studio\nline 2\nline 3\n' },
                  },
                }
                yield { type: 'finish', reason: 'tool-calls' }
                return
              }
              yield { type: 'text', text: 'done writing' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      }
      const t = await startTestHost({ plugins: [plugin] })
      cleanups.push(() => t.close())
      const owner = await t.enroll({ listener: 'unix' })
      const project = join(t.root, 'studio')
      await mkdir(project)
      await projectGit(project, 'init', '-q', '-b', 'main')
      await writeFile(join(project, 'README.md'), '# studio\n')
      await projectGit(project, 'add', '.')
      await projectGit(project, 'commit', '-q', '-m', 'init')
      expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
      const workspaceId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item =>
        item.path.endsWith('/studio'),
      )!.id
      const model = { providerId: 'diff-provider', model: 'fixture' }
      const requestId = randomUUID()
      const body = {
        requestId,
        lead: {
          prompt: '给项目补文档并核对改动行数',
          harnessId: 'standard',
          workspaceId,
          model,
        },
        acceptance: '必须核对 README 是否实际增加了两行',
        tasks: [
          {
            title: '写文档',
            prompt: 'write README',
            harnessId: 'standard',
            model,
            config: [{ configId: '~mode', value: 'rule' }],
          },
        ],
      }
      const created = await owner.request('teams', { method: 'POST', body })
      expect(created.status).toBe(201)
      const firstAnswer = (await created.json()) as { leadSessionId: string; team: TeamSummary }
      expect(firstAnswer.team.acceptance).toBe('必须核对 README 是否实际增加了两行')
      expect(firstAnswer.team.members[0]!.mode).toBe('rule')
      expect((await audited(t, 'task.mode.widened')).length).toBeGreaterThanOrEqual(1)

      // Replay of the same requestId returns the same lead and team; different body conflicts.
      const replay = await owner.request('teams', { method: 'POST', body })
      expect(replay.status).toBe(200)
      expect(((await replay.json()) as { leadSessionId: string; team: TeamSummary }).leadSessionId).toBe(firstAnswer.leadSessionId)
      expect(await errorOf(await owner.request('teams', { method: 'POST', body: { ...body, acceptance: '别的' } }))).toEqual({
        status: 409,
        error: 'request-conflict',
      })

      const finished = await teamIn(owner, firstAnswer.team.id, 'returned')
      expect(finished.members[0]!.diff).toEqual({ files: 1, added: 2, removed: 0 })
      const leadDetail = await settled(owner, firstAnswer.leadSessionId)
      expect(leadDetail.messages[0]).toMatchObject({ role: 'user', text: '给项目补文档并核对改动行数' })
      const [returned] = await returnsIn(owner, firstAnswer.leadSessionId)
      expect(returned).toContain('总任务（用户的话）：\n给项目补文档并核对改动行数')
      expect(returned).toContain('改动 1 个文件，+2 / -0 行')
      expect(returned).toContain('验收要求（用户的话）：\n必须核对 README 是否实际增加了两行')
      expect(seenPrompts.some(entry => entry.includes('用户开始团队时的总任务'))).toBe(true)
    },
  )

  it('keeps user message clean on 让带队 Agent 拆 while passing execution-side split guide and acceptance to proposal', SLOW, async () => {
    const seenSystem: string[] = []
    const plugin: HarnessPlugin = {
      id: 'split-provider',
      name: 'split-fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'split-provider',
          name: 'split-fixture',
          model: 'fixture',
          async *stream({ messages, tools }) {
            const sys = messages
              .filter(m => m.role === 'system')
              .map(m => m.content)
              .join('\n')
            seenSystem.push(sys)
            const last = messages.at(-1)
            if (last?.role === 'user' && tools.some(tool => tool.name === 'propose_todos') && sys.includes('propose_todos')) {
              yield {
                type: 'tool-call',
                call: {
                  id: `call-${randomUUID()}`,
                  name: 'propose_todos',
                  arguments: {
                    goal: '前后端联调',
                    items: [
                      { name: '前端', title: '改前端表单', prompt: '完成前端部分' },
                      { name: '后端', title: '改后端路由', prompt: '完成后端部分' },
                    ],
                  },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: '已给出分工方案' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const t = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const model = { providerId: 'split-provider', model: 'fixture' }
    const res = await owner.request('teams', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        lead: { prompt: '请重做登录模块', harnessId: 'standard', model },
        acceptance: '关注边界用例与错误码',
      },
    })
    expect(res.status).toBe(201)
    const { leadSessionId } = (await res.json()) as { leadSessionId: string }
    const detail = await settled(owner, leadSessionId)
    // User message stays the user's exact words, without propose_todos stuffed into it.
    expect(detail.messages[0]!.text).toBe('请重做登录模块')
    expect(seenSystem.some(sys => sys.includes('关注边界用例与错误码'))).toBe(true)
    const proposal = (await snapshotOf(owner)).workProposals?.find(row => row.from.sessionId === leadSessionId)
    expect(proposal).toMatchObject({
      teamSplit: true,
      acceptance: '关注边界用例与错误码',
      goal: '前后端联调',
    })
  })

  it(
    'supports member stop (held), acceptance edit, continue, hold/resume, steer/queue/interrupt, release, and adding members',
    SLOW,
    async () => {
      const { t, owner } = await fixture()
      const lead = await leadSession(owner)
      const team = await started(owner, lead, {
        goal: '并行排查',
        acceptance: '初版验收要求',
        tasks: [task('慢活', 'endturn', 'alpha'), task('快活', 'echo fast', 'beta')],
      })
      const [m1] = team.members.map(m => m.itemId) as [string, string]
      await vi.waitFor(async () => {
        const now = await teamOf(owner, team.id)
        expect(now.members.map(m => m.state)).toEqual(['running', 'done'])
      }, WAIT)

      // Stop m1 -> cancelled + held: even though m2 is already done, the round does NOT return while m1 is held.
      const stopRes = await owner.request(`teams/${team.id}/members/${m1}`, {
        method: 'POST',
        body: { requestId: randomUUID(), op: 'stop' },
      })
      expect(stopRes.status).toBe(200)
      const stoppedTeam = ((await stopRes.json()) as TeamAnswer).team
      expect(stoppedTeam.state).toBe('running')
      expect(stoppedTeam.members[0]).toMatchObject({ state: 'cancelled', held: true })
      await new Promise(resolve => setTimeout(resolve, 700))
      expect((await teamOf(owner, team.id)).state).toBe('running')
      expect(await returnsIn(owner, lead)).toEqual([])

      // Update acceptance in-place before return.
      const patchRes = await owner.request(`teams/${team.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), acceptance: '更新后的验收要求' },
      })
      expect(patchRes.status).toBe(200)
      expect(((await patchRes.json()) as TeamAnswer).team.acceptance).toBe('更新后的验收要求')

      // Continue m1 with an edited prompt -> clears held and runs in its existing session.
      const contRes = await owner.request(`teams/${team.id}/members/${m1}`, {
        method: 'POST',
        body: { requestId: randomUUID(), op: 'continue', prompt: 'endturn' },
      })
      expect(contRes.status).toBe(200)
      const contBody = (await contRes.json()) as TeamAnswer
      expect(contBody.team.members[0]).toMatchObject({ state: 'running' })
      expect(contBody.team.members[0]?.held).toBeUndefined()

      // Hold all working members, then resume with default prompt ("接着做"), then interrupt with final echo.
      expect((await owner.request(`teams/${team.id}/hold`, { method: 'POST', body: { requestId: randomUUID() } })).status).toBe(200)
      expect((await teamOf(owner, team.id)).members[0]).toMatchObject({ state: 'cancelled', held: true })
      const resumeRes = await owner.request(`teams/${team.id}/resume`, {
        method: 'POST',
        body: { requestId: randomUUID(), prompts: [{ itemId: m1, prompt: 'endturn' }] },
      })
      expect(resumeRes.status).toBe(200)
      await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]!.state).toBe('running'), WAIT)

      // Add a 3rd member mid-round, and interrupt m1 with a quick completion.
      const addRes = await owner.request(`teams/${team.id}/members`, {
        method: 'POST',
        body: { requestId: randomUUID(), tasks: [task('新增成员', 'echo third', 'beta')] },
      })
      expect(addRes.status).toBe(201)
      expect(((await addRes.json()) as TeamAnswer).team.members).toHaveLength(3)

      const interruptRes = await owner.request(`teams/${team.id}/members/${m1}`, {
        method: 'POST',
        body: { requestId: randomUUID(), op: 'steer', delivery: 'interrupt', prompt: 'echo recovered' },
      })
      expect(interruptRes.status).toBe(200)

      await teamIn(owner, team.id, 'returned')
      const [returned] = await returnsIn(owner, lead)
      expect(returned).toContain('echo: echo recovered')
      expect(returned).toContain('echo: echo fast')
      expect(returned).toContain('echo: echo third')
      expect(returned).toContain('验收要求（用户的话）：\n更新后的验收要求')

      expect((await audited(t, 'team.member.stopped')).length).toBe(2)
      expect((await audited(t, 'team.member.continued')).length).toBe(3)
      expect((await audited(t, 'team.member.added')).length).toBe(1)
      expect((await audited(t, 'team.acceptance.changed')).length).toBe(1)
    },
  )

  it('stops a member when the record of stopping cannot be written, and says the record is missing', SLOW, async () => {
    const { t, owner } = await fixture()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [task('慢活', 'endturn', 'alpha'), task('快活', 'echo fast', 'beta')] })
    const [m1] = team.members.map(m => m.itemId) as [string, string]
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members.map(m => m.state)).toEqual(['running', 'done']), WAIT)
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    const spy = vi
      .spyOn(t.host.security.audit, 'append')
      .mockImplementation(event =>
        event.action === 'team.member.stopped' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
      )
    cleanups.push(async () => spy.mockRestore())
    const stopped = await owner.request(`teams/${team.id}/members/${m1}`, { method: 'POST', body: { requestId: randomUUID(), op: 'stop' } })
    expect(stopped.status).toBe(200)
    expect(stopped.headers.get('x-latch-audit')).toBe('failed')
    expect(((await stopped.json()) as TeamAnswer).team.members[0]).toMatchObject({ state: 'cancelled', held: true })
  })

  it(
    'keeps a standard member chosen permission mode across agent-dispatched rounds without carrying session-wide allow_always',
    SLOW,
    async () => {
      let dispatchResult: string | undefined
      const dispatchCallId = `call-${randomUUID()}`
      const plugin: HarnessPlugin = {
        id: 'perm-provider',
        name: 'perm-fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerTool({
            name: 'risky_op',
            description: 'risky tool',
            parameters: { type: 'object', properties: {} },
            requiresApproval: true,
            async execute() {
              return { text: 'ran-without-prompt' }
            },
          })
          ctx.registerProvider({
            id: 'perm-provider',
            name: 'perm-fixture',
            model: 'fixture',
            async *stream({ messages, tools }) {
              const last = messages.at(-1)
              if (last?.role === 'tool' && last.toolCallId === dispatchCallId) dispatchResult = last.content
              if (last?.role === 'user' && asks(last, 'dispatch round 2') && tools.some(tool => tool.name === 'send_to_members')) {
                yield {
                  type: 'tool-call',
                  call: {
                    id: dispatchCallId,
                    name: 'send_to_members',
                    arguments: { sends: [{ member: 'm1', prompt: 'run risky again' }] },
                  },
                }
                yield { type: 'finish', reason: 'tool-calls' }
                return
              }
              if (last?.role === 'user' && asks(last, 'run risky') && tools.some(tool => tool.name === 'risky_op')) {
                yield { type: 'tool-call', call: { id: `call-${randomUUID()}`, name: 'risky_op', arguments: {} } }
                yield { type: 'finish', reason: 'tool-calls' }
                return
              }
              yield { type: 'text', text: 'member-finished' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      }
      const t = await startTestHost({ plugins: [plugin] })
      cleanups.push(() => t.close())
      const owner = await t.enroll({ listener: 'unix' })
      const model = { providerId: 'perm-provider', model: 'fixture' }
      const lead = await leadSession(owner, 'echo lead', { harnessId: 'standard', model })
      const team = await started(owner, lead, {
        tasks: [
          {
            title: '免问成员',
            prompt: 'run risky',
            harnessId: 'standard',
            model,
            config: [{ configId: '~mode', value: 'never' }],
          },
        ],
      })
      await teamIn(owner, team.id, 'returned')
      await returnedTo(owner, lead, 1)
      await settled(owner, lead)
      expect((await dispatchSwitch(owner, team.id, true)).status).toBe(200)
      // Agent dispatches round 2: member keeps `never` and finishes without blocking on an approval prompt.
      await say(owner, lead, 'dispatch round 2')
      await vi.waitFor(() => expect(dispatchResult).toContain('Sent as round 2.'), WAIT)
      const done = await teamIn(owner, team.id, 'returned')
      expect(done.rounds?.at(-1)).toMatchObject({ round: 2, by: 'agent', members: [{ state: 'done' }] })
    },
  )
})

describe('what each member is told it owns, and what it touched outside that', () => {
  const ITEM = (letter: string) => `itm_${letter.repeat(22)}`
  const record = (letter: string, name: string, extra: Partial<TeamRecord['members'][number]> = {}) => ({
    itemId: ITEM(letter),
    title: `${name}的任务`,
    name,
    harnessId: 'alpha',
    state: 'done' as const,
    ...extra,
  })

  it('names members apart when two tasks begin alike, keeping each name within its limit', () => {
    const alike = 'Set the only line of VERSION to exactly 1.1.0'
    expect(nameOf(alike)).toBe('Set the only lin')
    expect(distinctNames([nameOf(alike), nameOf('Set the only line of VERSION to 2.0.0'), '记录', nameOf(alike)])).toEqual([
      'Set the only lin',
      'Set the only l 2',
      '记录',
      'Set the only l 3',
    ])
    // Against the team's members: a member added later is numbered past them.
    expect(distinctNames(['接口', '调用'], ['接口', '接口 2'])).toEqual(['接口 3', '调用'])
    expect(distinctNames(['x'.repeat(TEAM_LIMITS.nameChars)], ['x'.repeat(TEAM_LIMITS.nameChars)])[0]).toHaveLength(TEAM_LIMITS.nameChars)
  })

  it('flags only files inside another member’s scope and not its own, while allowing transitive scopes on 2+ predecessor integration members', () => {
    const members = [
      record('A', '前端', { owns: ['web', 'shared/ui'] }),
      record('B', '后端', { owns: ['host'] }),
      record('C', '杂项'),
      record('D', '文档', { owns: ['docs'] }),
      record('E', '调用层', { owns: ['sdk'], after: [ITEM('B')] }),
      record('F', '集成验证', { after: [ITEM('A'), ITEM('E')] }),
    ]
    expect(outOfBoundsPaths(members[0]!, members, ['web/a.ts', 'host/b.ts', 'hostile.ts', 'host', 'shared/ui/x.ts', 'README.md'])).toEqual([
      { path: 'host/b.ts', owner: ITEM('B') },
      { path: 'host', owner: ITEM('B') },
    ])
    expect(outOfBoundsPaths(members[2]!, members, ['web/a.ts'])).toEqual([{ path: 'web/a.ts', owner: ITEM('A') }])
    // A single-predecessor member still respects other members' scopes unless included in its own `owns`.
    expect(outOfBoundsPaths(members[4]!, members, ['sdk/index.ts', 'host/b.ts'])).toEqual([{ path: 'host/b.ts', owner: ITEM('B') }])
    // An integration member waiting on 2+ predecessors (`after: [A, E]`, where E waits on B) treats A, E and B's `owns`
    // as in-bounds merge scope, while still flagging unrelated D (`docs`).
    expect(outOfBoundsPaths(members[5]!, members, ['web/a.ts', 'sdk/index.ts', 'host/b.ts', 'docs/guide.md'])).toEqual([
      { path: 'docs/guide.md', owner: ITEM('D') },
    ])
  })

  it('has 2+ coder splits add an integration member', () => {
    expect(teamSplitGuide()).toContain('集成验证成员')
    expect(teamSplitGuide(undefined, true)).toContain('集成验证成员')
  })

  it('tells the lead why a member failed, unless its session is withheld, and still fits one message', () => {
    const members = [
      record('A', '接口', { state: 'failed', sessionId: 'ses_a' }),
      record('B', '后端', { state: 'unknown', sessionId: 'ses_b' }),
      record('C', '前端', { state: 'failed', sessionId: 'ses_c' }),
    ]
    const reasons = new Map([
      [ITEM('A'), '模型返回 529'],
      [ITEM('B'), '私有的原因'],
    ])
    const text = teamReturnText({ members }, id => id, { reasons, withheld: new Set(['ses_b']) })
    expect(text).toContain(
      '【接口】（alpha）：失败了\n交给它的要求：接口的任务\n这个成员没有正常结束，没有可用的结果。\n失败原因：模型返回 529\n\n',
    )
    expect(text).not.toContain('私有的原因')
    expect(text.match(/失败原因：/gu)).toHaveLength(1)

    const full = Array.from({ length: TEAM_LIMITS.members }, (_, index) =>
      record(String.fromCharCode(65 + index), `成员${index}`, { state: 'failed', prompt: 'p'.repeat(4000), owns: ['o'.repeat(190)] }),
    )
    const long = teamReturnText({ members: full, goal: 'g'.repeat(8000), acceptance: 'a'.repeat(4000) }, () => 'H'.repeat(64), {
      reasons: new Map(full.map(one => [one.itemId, '因'.repeat(400)])),
    })
    expect(long.length).toBeLessThan(16_000)
    expect(long.match(/失败原因：因/gu)).toHaveLength(TEAM_LIMITS.members)
  })

  it('opens a file with the failure reason an unreleased build stored, saves it without, and refuses any other unknown field', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'latch-teams-file-'))
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }))
    const path = join(dataDir, 'work', 'teams.json')
    await mkdir(join(dataDir, 'work'))
    const kept = record('A', '接口', { state: 'failed', sessionId: 'ses_a' })
    const file = (member: object, extra: object = {}) =>
      JSON.stringify({
        version: 1,
        teams: [
          {
            id: `tem_${'T'.repeat(22)}`,
            leadSessionId: 'ses_lead',
            actor: { deviceId: 'dev', listener: 'unix' },
            request: { requestId: 'req_12345678', hash: 'a'.repeat(64) },
            members: [member, record('B', '后端')],
            state: 'returned',
            returnRequestId: '00000000-0000-4000-8000-000000000000',
            createdAt: '2026-12-30T10:00:00.000Z',
            updatedAt: '2026-12-30T10:05:00.000Z',
            ...extra,
          },
        ],
      })
    await writeFile(path, file({ ...kept, failureReason: 'boom' }))
    const store = await TeamStore.open(dataDir)
    expect(store.list()[0]!.members).toEqual([kept, record('B', '后端')])
    await store.update(store.list()[0]!.id, team => void (team.presetName = '改过'))
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ teams: [{ presetName: '改过', members: [kept, {}] }] })
    expect(await readFile(path, 'utf8')).not.toContain('failureReason')

    for (const refused of [file({ ...kept, other: 'x' }), file(kept, { failureReason: 'boom' }), '{"version":1}', 'null']) {
      await writeFile(path, refused)
      await expect(TeamStore.open(dataDir)).rejects.toMatchObject({ code: 'config-corrupt' })
      expect(await readFile(path, 'utf8')).toBe(refused)
    }
  })

  it('briefs a member on the team, deterministically and within bounds', () => {
    const team = {
      goal: '重做登录',
      members: [record('A', '前端', { owns: ['web'] }), record('B', '后端')],
    }
    const brief = teamMemberBrief(team, 0, id => `H-${id}`)
    expect(brief).toBe(teamMemberBrief(structuredClone(team), 0, id => `H-${id}`))
    expect(brief).toContain('总任务：重做登录')
    expect(brief).toContain('你的职责：前端 — 前端的任务')
    expect(brief).toContain('你负责的范围：web')
    expect(brief).toContain('- 后端（H-alpha）：后端的任务；负责 未指定')
    expect(teamMemberBrief({ members: team.members }, 1, id => id)).toContain('你负责的范围：没有指定，按你的任务自行判断')
    const huge = {
      goal: 'g'.repeat(4000),
      members: Array.from({ length: TEAM_LIMITS.members }, (_, index) =>
        record(String.fromCharCode(65 + index), `成员${index}`, {
          title: 't'.repeat(480),
          owns: Array.from({ length: TEAM_LIMITS.ownsPaths }, (_, path) => `${'p'.repeat(190)}/${path}`),
        }),
      ),
    }
    expect(teamMemberBrief(huge, 0, id => id).length).toBeLessThanOrEqual(6000)
  })

  it('tells the lead each scope and every out-of-scope file, and still fits one message', () => {
    const text = teamReturnText(
      {
        members: [record('A', '前端', { owns: ['web'], result: 'ok', outOfBounds: [{ path: 'host/b.ts', owner: ITEM('B') }] })],
      },
      id => id,
      { roster: [record('A', '前端'), record('B', '后端')] },
    )
    expect(text).toContain('【前端】（alpha）：已完成\n负责：web\n交给它的要求：前端的任务\n越界改动：host/b.ts（属于「后端」）\nok')
    const full = Array.from({ length: TEAM_LIMITS.members }, (_, index) =>
      record(String.fromCharCode(65 + index), `成员${index}`, {
        result: 'y'.repeat(TEAM_LIMITS.resultChars),
        owns: Array.from({ length: TEAM_LIMITS.ownsPaths }, (_, path) => `${'p'.repeat(190)}/${path}`),
        outOfBounds: Array.from({ length: TEAM_LIMITS.ownsPaths }, (_, path) => ({ path: `${'q'.repeat(500)}/${path}`, owner: ITEM('A') })),
      }),
    )
    expect(
      teamReturnText({ members: full, goal: 'g'.repeat(4000), acceptance: 'a'.repeat(4000) }, () => 'H'.repeat(64)).length,
    ).toBeLessThan(16_000)
  })

  it('refuses a scope that leaves the project, hides characters or is too long, and keeps a clean one normalised', SLOW, async () => {
    const { owner } = await fixture()
    const lead = await leadSession(owner)
    for (const owns of [
      ['/abs'],
      ['a/../b'],
      ['a\u0007b'],
      ['a\\b'],
      Array.from({ length: 21 }, (_, index) => `p${index}`),
      ['x'.repeat(201)],
    ])
      expect(await errorOf(await startTeam(owner, lead, { tasks: [{ ...task('一', 'echo one', 'alpha'), owns }] }))).toEqual({
        status: 400,
        error: 'invalid-input',
      })
    const team = await started(owner, lead, {
      tasks: [{ ...task('一', 'echo one', 'alpha'), owns: ['./src//lib/', 'src/lib', ' '] }, task('二', 'echo two', 'beta')],
    })
    expect(team.members.map(member => member.owns)).toEqual([['src/lib'], undefined])
    expect(team.members.map(member => member.prompt)).toEqual(['echo one', 'echo two'])
    await teamIn(owner, team.id, 'returned')
    const [text] = await returnsIn(owner, lead)
    expect(text).toContain('负责：src/lib')
  })

  it(
    'gives a member its brief on its first turn only, beside its prompt, and finds its edit inside another member’s scope',
    SLOW,
    async () => {
      const calls: Array<{ system: string; user: string }> = []
      const plugin: HarnessPlugin = {
        id: 'brief-provider',
        name: 'brief-fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'brief-provider',
            name: 'brief-fixture',
            model: 'fixture',
            async *stream({ messages, tools }) {
              const last = messages.at(-1)
              calls.push({
                system: messages
                  .filter(m => m.role === 'system')
                  .map(m => m.content)
                  .join('\n'),
                user: last?.role === 'user' ? JSON.stringify(last.content) : '',
              })
              if (last?.role === 'user' && asks(last, 'write README') && tools.some(tool => tool.name === 'write_file')) {
                yield {
                  type: 'tool-call',
                  call: { id: `call-${randomUUID()}`, name: 'write_file', arguments: { path: 'README.md', content: '# studio\nmore\n' } },
                }
                yield { type: 'finish', reason: 'tool-calls' }
                return
              }
              yield { type: 'text', text: 'done' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      }
      const t = await startTestHost({ plugins: [plugin] })
      cleanups.push(() => t.close())
      const owner = await t.enroll({ listener: 'unix' })
      const project = join(t.root, 'studio')
      await mkdir(project)
      await projectGit(project, 'init', '-q', '-b', 'main')
      await writeFile(join(project, 'README.md'), '# studio\n')
      await projectGit(project, 'add', '.')
      await projectGit(project, 'commit', '-q', '-m', 'init')
      expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
      const workspaceId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item =>
        item.path.endsWith('/studio'),
      )!.id
      const model = { providerId: 'brief-provider', model: 'fixture' }
      const lead = await leadSession(owner, 'lead here', { harnessId: 'standard', workspaceId, model })
      const team = await started(owner, lead, {
        goal: '补文档',
        tasks: [
          {
            title: '写文档',
            name: '文档',
            prompt: 'write README',
            harnessId: 'standard',
            model,
            owns: ['src'],
            config: [{ configId: '~mode', value: 'rule' }],
          },
          { title: '守 README', name: '守门', prompt: 'guard only', harnessId: 'standard', model, owns: ['README.md'] },
        ],
      })
      const [writer, guard] = team.members as [TeamSummary['members'][number], TeamSummary['members'][number]]
      const finished = await teamIn(owner, team.id, 'returned')
      expect(finished.members[0]!.outOfBounds).toEqual([{ path: 'README.md', owner: guard.itemId }])
      expect(finished.members[1]!.outOfBounds).toBeUndefined()
      const first = calls.find(call => call.user.includes('write README'))!
      expect(first.system).toContain('你是一个团队的成员')
      expect(first.system).toContain('总任务：补文档')
      expect(first.system).toContain('你负责的范围：src')
      expect(first.system).toMatch(/- 守门（[^）]+）：守 README；负责 README\.md/u)
      expect(first.user).not.toContain('你是一个团队的成员')
      expect((await detailOf(owner, writer.sessionId!)).messages[0]).toMatchObject({ role: 'user', text: 'write README' })
      const [returned] = await returnsIn(owner, lead)
      expect(returned).toContain('越界改动：README.md（属于「守门」）')
      await returnedTo(owner, lead, 1)

      // A later instruction is stored as the member's prompt, and its turn carries no brief.
      const more = await round(owner, team.id, [{ itemId: writer.itemId, prompt: 'just reply' }])
      expect(more.status).toBe(201)
      expect(((await more.json()) as TeamAnswer).team.members[0]!.prompt).toBe('just reply')
      await teamIn(owner, team.id, 'returned')
      expect(calls.find(call => call.user.includes('just reply'))!.system).not.toContain('你是一个团队的成员')
    },
  )

  it('takes a scope from a propose_todos item into the team, unless the person clears it', SLOW, async () => {
    const plugin: HarnessPlugin = {
      id: 'owns-provider',
      name: 'owns-fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'owns-provider',
          name: 'owns-fixture',
          model: 'fixture',
          async *stream({ messages, tools }) {
            const last = messages.at(-1)
            if (last?.role === 'user' && asks(last, 'split it') && tools.some(tool => tool.name === 'propose_todos')) {
              yield {
                type: 'tool-call',
                call: {
                  id: `call-${randomUUID()}`,
                  name: 'propose_todos',
                  arguments: {
                    goal: '拆开做',
                    items: [
                      { name: '前端', title: '改前端', prompt: '完成前端', owns: ['./web/', 'web'] },
                      { name: '后端', title: '改后端', prompt: '完成后端', owns: ['host'] },
                    ],
                  },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: 'ok' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const t = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const model = { providerId: 'owns-provider', model: 'fixture' }
    const lead = await leadSession(owner, 'split it', { harnessId: 'standard', model })
    let proposal: WorkProposalSummary | undefined
    await vi.waitFor(async () => {
      proposal = (await snapshotOf(owner)).workProposals?.find(row => row.from.sessionId === lead)
      expect(proposal).toBeDefined()
    }, WAIT)
    expect(proposal!.entries!.map(entry => entry.owns)).toEqual([['web'], ['host']])
    const team = await started(owner, lead, {
      proposal: { id: proposal!.id, baseRevision: proposal!.revision, entries: [{ index: 0 }, { index: 1, owns: [] }] },
    })
    expect(team.members.map(member => member.owns)).toEqual([['web'], undefined])
  })

  it('lets a member finish its turn on 「这一轮做完再停」, then holds it so the round waits', SLOW, async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    const plugin: HarnessPlugin = {
      id: 'gate-provider',
      name: 'gate-fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'gate-provider',
          name: 'gate-fixture',
          model: 'fixture',
          async *stream({ messages }) {
            if (JSON.stringify(messages.at(-1)).includes('slow work')) await gate
            yield { type: 'text', text: 'finished' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const t = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const model = { providerId: 'gate-provider', model: 'fixture' }
    const lead = await leadSession(owner, 'lead', { harnessId: 'standard', model })
    const team = await started(owner, lead, {
      tasks: [
        { title: '慢', prompt: 'slow work', harnessId: 'standard', model },
        { title: '快', prompt: 'quick work', harnessId: 'standard', model },
      ],
    })
    const slow = team.members[0]!.itemId
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members.map(m => m.state)).toEqual(['running', 'done']), WAIT)
    const body = { requestId: randomUUID(), op: 'stop', when: 'after-turn' }
    const stopped = await owner.request(`teams/${team.id}/members/${slow}`, { method: 'POST', body })
    expect(stopped.status).toBe(200)
    expect(((await stopped.json()) as TeamAnswer).team.members[0]).toMatchObject({ state: 'running', stopAfterTurn: true })
    expect((await owner.request(`teams/${team.id}/members/${slow}`, { method: 'POST', body })).status).toBe(200)
    expect(
      await errorOf(await owner.request(`teams/${team.id}/members/${slow}`, { method: 'POST', body: { ...body, when: 'now' } })),
    ).toEqual({
      status: 409,
      error: 'request-conflict',
    })
    expect((await audited(t, 'team.member.stopped')).map(entry => entry.detail.afterTurn)).toEqual([true])
    release()
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]).toMatchObject({ state: 'done', held: true }), WAIT)
    const held = await teamOf(owner, team.id)
    expect(held.members[0]!.stopAfterTurn).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 700))
    expect((await teamOf(owner, team.id)).state).toBe('running')
    expect(await returnsIn(owner, lead)).toEqual([])
    const go = await owner.request(`teams/${team.id}/members/${slow}`, { method: 'POST', body: { requestId: randomUUID(), op: 'release' } })
    expect(go.status).toBe(200)
    await teamIn(owner, team.id, 'returned')
  })

  it('deletes settled team records idempotently while keeping member sessions and rejecting open teams', SLOW, async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    const plugin: HarnessPlugin = {
      id: 'delete-team-provider',
      name: 'delete-team-fixture',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'delete-team-provider',
          name: 'delete-team-fixture',
          model: 'fixture',
          async *stream({ messages }) {
            if (JSON.stringify(messages.at(-1)).includes('wait-before-delete')) await gate
            yield { type: 'text', text: 'done' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const t = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const model = { providerId: 'delete-team-provider', model: 'fixture' }
    const lead = await leadSession(owner, 'lead', { harnessId: 'standard', model })
    const team = await started(owner, lead, {
      tasks: [{ title: '调研', prompt: 'wait-before-delete', harnessId: 'standard', model }],
    })
    const memberSessionId = team.members[0]!.sessionId!

    // Open team cannot be deleted until it settles or is stopped.
    expect(await errorOf(await owner.request(`teams/${team.id}`, { method: 'DELETE', body: { requestId: randomUUID() } }))).toEqual({
      status: 409,
      error: 'team-still-open',
    })

    release()
    await teamIn(owner, team.id, 'returned')
    // Member session carries teamOf before deletion.
    expect((await snapshotOf(owner)).tasks.find(task => task.id === memberSessionId)?.teamOf?.teamId).toBe(team.id)

    const deleteReq = randomUUID()
    const deleted = await owner.request(`teams/${team.id}`, { method: 'DELETE', body: { requestId: deleteReq } })
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({ deleted: true, id: team.id })

    // Replaying the same requestId succeeds idempotently; reusing it for another team conflicts; a fresh requestId 404s.
    const replayed = await owner.request(`teams/${team.id}`, { method: 'DELETE', body: { requestId: deleteReq } })
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toEqual({ deleted: true, id: team.id })
    expect(
      await errorOf(await owner.request('teams/tem_zzzzzzzzzzzzzzzzzzzzzz', { method: 'DELETE', body: { requestId: deleteReq } })),
    ).toEqual({
      status: 409,
      error: 'request-conflict',
    })
    expect(await errorOf(await owner.request(`teams/${team.id}`, { method: 'DELETE', body: { requestId: randomUUID() } }))).toEqual({
      status: 404,
      error: 'team-not-found',
    })

    // Snapshot drops the team and member teamOf linkage, while preserving the member session and lead return message.
    const snap = await snapshotOf(owner)
    expect(snap.teams?.some(row => row.id === team.id) ?? false).toBe(false)
    const memberSummary = snap.tasks.find(task => task.id === memberSessionId)
    expect(memberSummary).toBeDefined()
    expect(memberSummary?.teamOf).toBeUndefined()
    expect((await returnsIn(owner, lead)).length).toBe(1)
    expect((await audited(t, 'team.deleted')).map(entry => entry.detail.teamId)).toEqual([team.id])
  })
})
