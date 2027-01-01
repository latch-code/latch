import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TEAM_LIMITS,
  type AppSnapshot,
  type TaskDetail,
  type TeamAnswer,
  type TeamSummary,
  type WorkProposalSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { AppError, type HarnessPlugin } from '@latch-code/sdk'
import { RESTARTED_QUEUED } from '../src/routes/team-queue.ts'
import { checkedAfter, predecessorHandoff, queuedPlan, teamMemberBrief, waitState, type TeamRecord } from '../src/teams.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SLOW = { timeout: 60_000 }
const WAIT = { timeout: 20_000, interval: 50 }
const run = promisify(execFile)
const ITEM = (letter: string) => `itm_${letter.repeat(22)}`
const MODEL = { providerId: 'queue-provider', model: 'fixture' }

async function projectGit(cwd: string, ...args: string[]): Promise<void> {
  await run('git', ['-c', `core.hooksPath=${devNull}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull },
  })
}

/**
 * A Host whose Standard model answers by the prompt: `gate:<name>` waits for `open(name)`, `fail` throws, `write:<path>`
 * writes that file once, `propose` proposes `proposal`; any other replies `did <prompt>`. Each call's system text is kept.
 */
async function queueHost(options: { directories?: { dataDir: string; workspaceRoot: string }; proposal?: unknown[] } = {}) {
  const calls: Array<{ system: string; user: string }> = []
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>()
  const gate = (name: string) => {
    let entry = gates.get(name)
    if (!entry) {
      let open!: () => void
      const promise = new Promise<void>(resolve => (open = resolve))
      entry = { promise, open }
      gates.set(name, entry)
    }
    return entry
  }
  const plugin: HarnessPlugin = {
    id: 'queue-provider',
    name: 'queue-fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'queue-provider',
        name: 'queue-fixture',
        model: 'fixture',
        async *stream({ messages, tools, signal }) {
          const last = messages.at(-1)
          const user = last?.role === 'user' ? JSON.stringify(last.content) : ''
          calls.push({
            system: messages
              .filter(message => message.role === 'system')
              .map(message => message.content)
              .join('\n'),
            user,
          })
          const asked = /"([^"]*)"/u.exec(user)?.[1] ?? ''
          const gated = /gate:(\w+)/u.exec(user)?.[1]
          // A stop ends the wait, as a real model's request is cut off.
          if (gated)
            await Promise.race([
              gate(gated).promise,
              new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
            ])
          if (user.includes('fail_secret')) throw new Error(`boom Bearer sk-${'1'.repeat(24)}`)
          if (user.includes('fail')) throw new Error('boom')
          const write = /write:([\w.]+)/u.exec(user)?.[1]
          if (write && tools.some(tool => tool.name === 'write_file')) {
            yield {
              type: 'tool-call',
              call: { id: `call-${randomUUID()}`, name: 'write_file', arguments: { path: write, content: 'notes\n' } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (user.includes('propose') && tools.some(tool => tool.name === 'propose_todos')) {
            yield {
              type: 'tool-call',
              call: { id: `call-${randomUUID()}`, name: 'propose_todos', arguments: { goal: '分两步', items: options.proposal ?? [] } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: last?.role === 'user' ? `did ${asked}` : 'done' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const t = await startTestHost({ plugins: [plugin], ...options.directories })
  cleanups.push(() => t.close().catch(() => undefined))
  const owner = await t.enroll({ listener: 'unix' })
  return { t, owner, calls, open: (name: string) => gate(name).open() }
}

const detailOf = (device: TestDevice, sessionId: string) => device.json<TaskDetail>(`tasks/${sessionId}`)
const snapshotOf = (device: TestDevice) => device.json<AppSnapshot>('snapshot')
const errorOf = async (response: Response) => ({ status: response.status, error: ((await response.json()) as { error: string }).error })

async function leadSession(owner: TestDevice, prompt = 'lead', body: Record<string, unknown> = {}): Promise<string> {
  const response = await owner.confirmed('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), prompt, harnessId: 'standard', model: MODEL, mode: 'agent', ...body },
  })
  expect(response.status).toBe(201)
  const { sessionId } = (await response.json()) as { sessionId: string }
  await vi.waitFor(async () => expect(['idle', 'failed']).toContain((await detailOf(owner, sessionId)).summary.status), WAIT)
  return sessionId
}

const member = (title: string, prompt: string, extra: Record<string, unknown> = {}) => ({
  title,
  name: title,
  prompt,
  harnessId: 'standard',
  model: MODEL,
  ...extra,
})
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
const states = async (device: TestDevice, id: string) => (await teamOf(device, id)).members.map(one => one.state)
const act = (device: TestDevice, teamId: string, itemId: string, body: Record<string, unknown>) =>
  device.request(`teams/${teamId}/members/${itemId}`, { method: 'POST', body: { requestId: randomUUID(), ...body } })

async function audited(t: TestHost, action: string): Promise<Array<{ detail: Record<string, unknown> }>> {
  const log = await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  return log
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
    .filter(entry => entry.action === action)
}

describe('whom a member waits for', () => {
  it('takes positions of the same list, never itself, twice or in a circle', () => {
    expect(checkedAfter([undefined, [0], [1, 0]])).toEqual([undefined, [0], [0, 1]])
    for (const bad of [[[0]], [[1], [0]], [undefined, [3]], [undefined, [0, 0]], [[1], [2], [0]]])
      expect(() => checkedAfter(bad)).toThrow(AppError)
    expect(queuedPlan([undefined, [0], undefined, undefined], 2)).toEqual([false, true, false, true])
    expect(queuedPlan([undefined, undefined], undefined)).toEqual([false, false])
    expect(queuedPlan([undefined], 2, 2)).toEqual([true])
  })

  it('is ready once every one it waits for is done and not held, and blocked once one ended otherwise', () => {
    const waiting = { after: [ITEM('A'), ITEM('B')] }
    const of = (a: string, b: string, held = false) => [
      { itemId: ITEM('A'), state: a as 'done', ...(held ? { held: true as const } : {}) },
      { itemId: ITEM('B'), state: b as 'done' },
    ]
    expect(waitState(waiting, of('done', 'done'))).toBe('ready')
    expect(waitState(waiting, of('done', 'running'))).toBe('waiting')
    expect(waitState(waiting, of('done', 'done', true))).toBe('waiting')
    expect(waitState(waiting, of('cancelled', 'done', true))).toBe('waiting')
    expect(waitState(waiting, of('failed', 'running'))).toBe('blocked')
    expect(waitState(waiting, of('done', 'unstarted'))).toBe('blocked')
    expect(waitState({ after: [ITEM('Z')] }, of('done', 'done'))).toBe('blocked')
  })

  it('briefs on the order, asks each member to commit in its own tree, and hands over Host facts', () => {
    const team: Pick<TeamRecord, 'members'> = {
      members: [
        { itemId: ITEM('A'), title: '定接口', name: '接口', harnessId: 'standard', state: 'running' },
        { itemId: ITEM('B'), title: '用接口', name: '调用', harnessId: 'standard', state: 'queued', after: [ITEM('A')] },
      ],
    }
    const first = teamMemberBrief(team, 0, id => id, { ownTree: true })
    expect(first).toContain('有先后的按顺序开始')
    expect(first).toContain('「调用」要等你做完，并从你的分支开始：结束前把改动提交到你的分支（git commit）')
    expect(first).toContain('- 调用（standard）：用接口；负责 未指定；等「接口」')
    expect(teamMemberBrief(team, 0, id => id)).not.toContain('git commit')
    expect(teamMemberBrief(team, 1, id => id, { ownTree: true })).toContain('你在「接口」做完之后开始')
    // Nobody waits for it: it commits too, for the check before the return.
    expect(teamMemberBrief(team, 1, id => id, { ownTree: true })).toContain(
      '结束前把改动提交到你的分支（git commit），不要留下未提交的文件：结果交回前 Latch 会把各成员的分支试合并，找出冲突。',
    )
    expect(teamMemberBrief(team, 1, id => id)).not.toContain('git commit')

    const handoff = predecessorHandoff(
      [
        {
          name: '接口',
          harness: 'Standard',
          branch: 'latch/20261128-abcd',
          files: ['a.ts', 'evil\nname.ts', ...Array.from({ length: 40 }, (_, index) => `f${index}.ts`)],
          uncommitted: 2,
          result: 'API 定好了',
        },
        { name: '私有', harness: 'Standard', files: [], withheld: true },
      ],
      { branch: 'latch/20261128-abcd' },
    )
    expect(handoff).toContain('不是用户的话')
    expect(handoff).toContain('你的工作树从「接口」的分支 latch/20261128-abcd 开出')
    expect(handoff).toContain('evil name.ts')
    expect(handoff).toContain(`等 42 个`)
    expect(handoff).toContain('还有 2 个未提交的文件')
    expect(handoff).toContain('它的结论：\nAPI 定好了')
    expect(handoff).toContain('它的会话是私有的，结论没有带过来。')
    const long = predecessorHandoff(
      Array.from({ length: TEAM_LIMITS.members - 1 }, (_, index) => ({
        name: `m${index}`,
        harness: 'H',
        files: Array.from({ length: 30 }, (_, file) => `${'x'.repeat(300)}${file}`),
        result: 'y'.repeat(TEAM_LIMITS.resultChars),
      })),
      {},
    )
    expect(long.length).toBeLessThanOrEqual(6000)
  })
})

describe('a member that waits for another', () => {
  it('is queued, then started with its handoff once the one it waits for is done, and the team returns once', SLOW, async () => {
    const { t, owner, calls, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [member('接口', 'gate:api make api'), member('调用', 'use api', { after: [0] })],
    })
    const [api, user] = team.members as [TeamSummary['members'][number], TeamSummary['members'][number]]
    expect(user).toMatchObject({ state: 'queued', after: [api.itemId] })
    expect(user.sessionId).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(await states(owner, team.id)).toEqual(['running', 'queued'])
    open('api')
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.members.map(one => one.state)).toEqual(['done', 'done'])
    const call = calls.find(one => one.user.includes('use api'))!
    expect(call.system).toContain('你在「接口」做完之后开始')
    expect(call.system).toContain('下面是你等的成员留下的交付')
    expect(call.system).toContain('它的结论：\ndid gate:api make api')
    expect(call.user).not.toContain('交付')
    expect((await audited(t, 'team.member.started')).map(entry => entry.detail)).toEqual([
      { teamId: team.id, itemId: user.itemId, by: 'dependency' },
    ])
    const detail = await detailOf(owner, lead)
    expect(detail.messages.filter(message => message.role === 'user' && message.text.includes('【调用】'))).toHaveLength(1)
  })

  it('hands over only Host facts of a private member it waited for, never its conclusion', SLOW, async () => {
    const { t, owner, calls, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [member('私有', 'gate:secret private work'), member('后', 'after it', { after: [0] })],
    })
    const secret = team.members[0]!.sessionId!
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]!.state).toBe('running'), WAIT)
    const original = t.host.bridge.agentPrivate.bind(t.host.bridge)
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === secret || original(id))
    open('secret')
    await teamIn(owner, team.id, 'returned')
    const call = calls.find(one => one.user.includes('after it'))!
    expect(call.system).toContain('【私有】')
    expect(call.system).toContain('它的会话是私有的，结论没有带过来。')
    expect(call.system).not.toContain('did gate:secret')
  })

  it('stays queued while the one it waits for is stopped and held, and starts once that one is continued and done', SLOW, async () => {
    const { owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('前', 'gate:slow first'), member('后', 'then', { after: [0] })] })
    const [first] = team.members.map(one => one.itemId) as [string, string]
    expect((await act(owner, team.id, first, { op: 'stop' })).status).toBe(200)
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]).toMatchObject({ state: 'cancelled', held: true }), WAIT)
    await new Promise(resolve => setTimeout(resolve, 700))
    expect((await teamOf(owner, team.id)).members[1]).toMatchObject({ state: 'queued' })
    expect((await teamOf(owner, team.id)).members[1]!.held).toBeUndefined()
    open('slow')
    expect((await act(owner, team.id, first, { op: 'continue', prompt: 'quick again' })).status).toBe(200)
    expect((await teamIn(owner, team.id, 'returned')).members.map(one => one.state)).toEqual(['done', 'done'])
  })

  it('is held when the one it waits for fails; the person starts one now and lets the other go', SLOW, async () => {
    const { t, owner, calls } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [member('前', 'fail first'), member('甲', 'next one', { after: [0] }), member('乙', 'other one', { after: [0] })],
    })
    const [, a, b] = team.members.map(one => one.itemId) as [string, string, string]
    await vi.waitFor(async () => {
      const now = await teamOf(owner, team.id)
      expect(now.members.map(one => [one.state, one.held])).toEqual([
        ['failed', undefined],
        ['queued', true],
        ['queued', true],
      ])
    }, WAIT)
    expect((await teamOf(owner, team.id)).members[1]!.refusal).toContain('「前」')
    await vi.waitFor(async () => {
      const notices = (await snapshotOf(owner)).notifications?.items ?? []
      expect(notices.some(item => item.active && item.teamId === team.id && item.kind === 'stuck')).toBe(true)
    }, WAIT)
    expect(await errorOf(await act(owner, team.id, a, { op: 'steer', prompt: 'hi' }))).toEqual({ status: 409, error: 'team-member-queued' })
    const now = await act(owner, team.id, a, { op: 'start-now' })
    expect(now.status).toBe(200)
    // It may have finished already by the time the answer is read.
    const begun = ((await now.json()) as TeamAnswer).team.members[1]!
    expect(begun.sessionId).toEqual(expect.any(String))
    expect(['running', 'done']).toContain(begun.state)
    expect(await errorOf(await act(owner, team.id, a, { op: 'start-now' }))).toEqual({ status: 409, error: 'team-member-started' })
    const go = await act(owner, team.id, b, { op: 'release' })
    expect(go.status).toBe(200)
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.members.map(one => one.state)).toEqual(['failed', 'done', 'unstarted'])
    expect(done.members[2]!.refusal).toContain('不再等它')
    expect(calls.find(one => one.user.includes('next one'))!.system).toContain('【前】')
    expect((await audited(t, 'team.member.started')).map(entry => entry.detail.by)).toEqual(['person'])
  })

  it('is held, not started, when the device that queued it is gone or the record cannot be written', SLOW, async () => {
    const { t, owner, open } = await queueHost()
    const phone = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'] })
    const lead = await leadSession(owner)
    const team = await started(phone, lead, { tasks: [member('前', 'gate:one first'), member('后', 'then', { after: [0] })] })
    expect((await owner.request(`devices/${phone.id}`, { method: 'DELETE', body: {} })).status).toBe(200)
    open('one')
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[1]).toMatchObject({ state: 'queued', held: true }), WAIT)
    expect((await teamOf(owner, team.id)).members[1]!.refusal).toContain('排它的设备已被移除')

    const other = await leadSession(owner, 'second lead')
    const second = await started(owner, other, { tasks: [member('前', 'gate:two first'), member('后', 'then', { after: [0] })] })
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    vi.spyOn(t.host.security.audit, 'append').mockImplementation(event =>
      event.action === 'team.member.started' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
    open('two')
    await vi.waitFor(async () => expect((await teamOf(owner, second.id)).members[1]).toMatchObject({ state: 'queued', held: true }), WAIT)
    await new Promise(resolve => setTimeout(resolve, 700))
    const held = await teamOf(owner, second.id)
    expect(held.members[1]).toMatchObject({ state: 'queued', held: true, refusal: expect.stringContaining('审计记录') })
    expect(held.members[1]!.sessionId).toBeUndefined()
    expect(await audited(t, 'team.member.started')).toEqual([])
  })

  it('ends unstarted when the team is stopped, so the team is kept', SLOW, async () => {
    const { owner } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('前', 'gate:never first'), member('后', 'then', { after: [0] })] })
    const stopped = await owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })
    expect(stopped.status).toBe(200)
    const kept = await teamIn(owner, team.id, 'kept')
    expect(kept.members[1]).toMatchObject({ state: 'unstarted', refusal: expect.stringContaining('团队停止了') })
    expect(kept.members[1]!.sessionId).toBeUndefined()
  })

  it('goes back in the queue on 全部继续 once held, as the device that continued it', SLOW, async () => {
    const { owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('前', 'gate:hold first'), member('后', 'then', { after: [0] })] })
    expect((await owner.request(`teams/${team.id}/hold`, { method: 'POST', body: { requestId: randomUUID() } })).status).toBe(200)
    await vi.waitFor(async () => {
      const now = await teamOf(owner, team.id)
      expect(now.members.map(one => [one.state, one.held])).toEqual([
        ['cancelled', true],
        ['queued', true],
      ])
    }, WAIT)
    open('hold')
    const resumed = await owner.request(`teams/${team.id}/resume`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompts: [{ itemId: team.members[1]!.itemId, prompt: 'then, edited' }] },
    })
    expect(resumed.status).toBe(200)
    expect(((await resumed.json()) as TeamAnswer).team.members).toMatchObject([
      { state: 'cancelled', held: true },
      { state: 'queued', prompt: 'then, edited' },
    ])
    expect((await owner.request(`teams/${team.id}/resume`, { method: 'POST', body: { requestId: randomUUID() } })).status).toBe(200)
    expect((await teamIn(owner, team.id, 'returned')).members.map(one => one.state)).toEqual(['done', 'done'])
  })

  it('does not start a member whose one it waits for was stopped after its turn, until that one is let go', SLOW, async () => {
    const { owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('前', 'gate:turn first'), member('后', 'then', { after: [0] })] })
    const first = team.members[0]!.itemId
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]!.state).toBe('running'), WAIT)
    expect((await act(owner, team.id, first, { op: 'stop', when: 'after-turn' })).status).toBe(200)
    open('turn')
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[0]).toMatchObject({ state: 'done', held: true }), WAIT)
    await new Promise(resolve => setTimeout(resolve, 700))
    expect((await teamOf(owner, team.id)).members[1]).toMatchObject({ state: 'queued' })
    expect((await teamOf(owner, team.id)).members[1]!.held).toBeUndefined()
    expect((await act(owner, team.id, first, { op: 'release' })).status).toBe(200)
    expect((await teamIn(owner, team.id, 'returned')).members.map(one => one.state)).toEqual(['done', 'done'])
  })

  it('starts nothing on 「现在开始」 when the record cannot be written', SLOW, async () => {
    const { t, owner } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('前', 'gate:never first'), member('后', 'then', { after: [0] })] })
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    vi.spyOn(t.host.security.audit, 'append').mockImplementation(event =>
      event.action === 'team.member.started' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
    expect(await errorOf(await act(owner, team.id, team.members[1]!.itemId, { op: 'start-now' }))).toEqual({
      status: 503,
      error: 'audit-unavailable',
    })
    const now = await teamOf(owner, team.id)
    expect(now.members[1]).toMatchObject({ state: 'queued' })
    expect(now.members[1]!.sessionId).toBeUndefined()
  })

  it('ends a member the Host was starting unstarted when the team is stopped meanwhile, so the team is kept', SLOW, async () => {
    const { t, owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('前', 'gate:one first'), member('后', 'then', { after: [0] })] })
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    vi.spyOn(t.host.security.audit, 'append').mockImplementation(async event => {
      if (event.action === 'team.member.started') await held
      return append(event)
    })
    open('one')
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[1]!.state).toBe('starting'), WAIT)
    const stopping = owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).state).toBe('stopping'), WAIT)
    release()
    expect((await stopping).status).toBe(200)
    const kept = await teamIn(owner, team.id, 'kept')
    expect(kept.members[1]).toMatchObject({ state: 'unstarted', refusal: expect.stringContaining('团队停止了') })
    expect(kept.members[1]!.sessionId).toBeUndefined()
  })

  it('adds members that wait for one the team has, or for one added with them, and under maxRunning', SLOW, async () => {
    const { owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { maxRunning: 2, tasks: [member('一', 'gate:one first')] })
    const first = team.members[0]!.itemId
    const add = (tasks: unknown[]) =>
      owner.request(`teams/${team.id}/members`, { method: 'POST', body: { requestId: randomUUID(), tasks } })
    expect((await add([member('环', 'x', { after: [0] })])).status).toBe(400)
    expect((await add([member('外', 'x', { after: [`itm_${'Z'.repeat(22)}`] })])).status).toBe(400)
    const added = await add([member('二', 'gate:two second'), member('三', 'third', { after: [first, 0] }), member('四', 'fourth')])
    expect(added.status).toBe(201)
    const now = ((await added.json()) as TeamAnswer).team
    expect(now.members.map(one => one.state)).toEqual(['running', 'running', 'queued', 'queued'])
    expect(now.members[2]!.after).toEqual([first, now.members[1]!.itemId])
    open('one')
    // 四 waits for room only: it starts once 一 is done; 三 waits for 二 as well.
    await vi.waitFor(async () => expect(await states(owner, team.id)).toEqual(['done', 'running', 'queued', 'running']), WAIT)
    open('two')
    expect((await teamIn(owner, team.id, 'returned')).members.map(one => one.state)).toEqual(['done', 'done', 'done', 'done'])
  })

  it('refuses a list whose members wait for themselves, in a circle or for nobody in it, before anything starts', SLOW, async () => {
    const { owner } = await queueHost()
    const lead = await leadSession(owner)
    for (const after of [
      [[0], undefined],
      [[1], [0]],
      [undefined, [4]],
    ]) {
      const response = await startTeam(owner, lead, {
        tasks: [member('甲', 'a', after[0] ? { after: after[0] } : {}), member('乙', 'b', after[1] ? { after: after[1] } : {})],
      })
      expect(response.status).toBe(400)
    }
    const before = (await snapshotOf(owner)).tasks.length
    const created = await owner.request('teams', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        lead: { prompt: 'lead', harnessId: 'standard', model: MODEL },
        tasks: [member('甲', 'a', { after: [1] }), member('乙', 'b', { after: [0] })],
      },
    })
    expect(await errorOf(created)).toEqual({ status: 400, error: 'team-after-invalid' })
    expect((await snapshotOf(owner)).tasks.length).toBe(before)
  })

  it('starts members in turn under maxRunning', SLOW, async () => {
    const { owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      maxRunning: 1,
      tasks: [member('一', 'gate:one first'), member('二', 'gate:two second'), member('三', 'third')],
    })
    expect(team.maxRunning).toBe(1)
    expect(team.members.map(one => one.state)).toEqual(['running', 'queued', 'queued'])
    open('one')
    await vi.waitFor(async () => expect(await states(owner, team.id)).toEqual(['done', 'running', 'queued']), WAIT)
    open('two')
    expect((await teamIn(owner, team.id, 'returned')).members.map(one => one.state)).toEqual(['done', 'done', 'done'])
  })

  it('holds queued members after a restart instead of starting them', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-team-queue-'))
    // A Host that is closing may still finish its last write there.
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(directories.workspaceRoot, { recursive: true })
    const first = await queueHost({ directories })
    const lead = await leadSession(first.owner)
    const team = await started(first.owner, lead, { maxRunning: 1, tasks: [member('一', 'gate:never first'), member('二', 'second')] })
    expect(team.members.map(one => one.state)).toEqual(['running', 'queued'])
    await first.t.host.close()

    const again = await queueHost({ directories })
    await vi.waitFor(async () => {
      const now = await teamOf(again.owner, team.id)
      expect(now.members[0]!.state).toBe('unknown')
      expect(now.members[1]).toMatchObject({ state: 'queued', held: true, refusal: RESTARTED_QUEUED })
    }, WAIT)
    await new Promise(resolve => setTimeout(resolve, 700))
    expect((await teamOf(again.owner, team.id)).members[1]!.sessionId).toBeUndefined()
  })

  it('takes whom a proposed item waits for by its name, and refuses one waiting for an item left out', SLOW, async () => {
    const { owner } = await queueHost({
      proposal: [
        { name: '接口', title: '定接口', prompt: 'make api' },
        { name: '调用', title: '用接口', prompt: 'use api', after: ['接口'] },
      ],
    })
    const lead = await leadSession(owner, 'propose')
    let proposal: WorkProposalSummary | undefined
    await vi.waitFor(async () => {
      proposal = (await snapshotOf(owner)).workProposals?.find(row => row.from.sessionId === lead)
      expect(proposal?.entries).toHaveLength(2)
    }, WAIT)
    expect(proposal!.entries!.map(entry => entry.after)).toEqual([undefined, ['接口']])
    const alone = await startTeam(owner, lead, {
      proposal: { id: proposal!.id, baseRevision: proposal!.revision, entries: [{ index: 1 }] },
    })
    expect(await errorOf(alone)).toEqual({ status: 400, error: 'team-after-invalid' })
    const team = await started(owner, lead, { proposal: { id: proposal!.id, baseRevision: proposal!.revision } })
    expect(team.members[1]).toMatchObject({ state: 'queued', after: [team.members[0]!.itemId] })
    await teamIn(owner, team.id, 'returned')
  })

  it('settles blocked downstream members unstarted and returns sanitized failure reasons on a self-dispatching team', SLOW, async () => {
    const { t, owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [
        member('接口', 'gate:fail_api fail_secret'),
        member('好的', 'parallel ok'),
        member('调用', 'use api', { after: [0] }),
        member('集成验证', 'merge and check', { after: [1, 2] }),
      ],
    })
    expect((await owner.request(`teams/${team.id}`, { method: 'PATCH', body: { agentDispatch: true } })).status).toBe(200)
    open('fail_api')
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.members.map(one => [one.state, one.held])).toEqual([
      ['failed', undefined],
      ['done', undefined],
      ['unstarted', undefined],
      ['unstarted', undefined],
    ])
    // Read when the results go back: neither the record nor a device holds it.
    expect(done.members[0]).not.toHaveProperty('failureReason')
    expect(await readFile(join(t.dataDir, 'work', 'teams.json'), 'utf8')).not.toMatch(/failureReason|boom/u)
    expect(done.members[2]!.refusal).toContain('「接口」未正常完成')
    expect(done.members[3]!.refusal).toContain('「调用」未正常完成')
    const detail = await detailOf(owner, lead)
    const returnedMsg = detail.messages.find(message => message.role === 'user' && message.text.includes('【集成验证】'))
    expect(returnedMsg?.text).toMatch(/失败原因：.*boom/u)
    expect(returnedMsg?.text).toContain('「接口」未正常完成')
    expect(returnedMsg?.text).toContain('「调用」未正常完成')
    expect(returnedMsg?.text).not.toContain('1'.repeat(24))
  })
})

describe('why a member failed, told to the lead', () => {
  const returnOf = async (owner: TestDevice, lead: string) =>
    (await detailOf(owner, lead)).messages
      .filter(message => message.role === 'user' && message.text.includes('【坏的】'))
      .map(({ text }) => text)
  const directories = async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-team-failure-'))
    // A Host that is closing may still finish its last write there.
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    const made = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(made.workspaceRoot, { recursive: true })
    return made
  }

  it('is still there after the Host restarted between the failure and the return', SLOW, async () => {
    const where = await directories()
    const first = await queueHost({ directories: where })
    const lead = await leadSession(first.owner)
    const team = await started(first.owner, lead, { tasks: [member('坏的', 'fail_secret'), member('没做完的', 'gate:never')] })
    await vi.waitFor(async () => expect(await states(first.owner, team.id)).toEqual(['failed', 'running']), WAIT)
    await first.t.host.close()

    const again = await queueHost({ directories: where })
    await teamIn(again.owner, team.id, 'returned')
    const returns = await returnOf(again.owner, lead)
    expect(returns).toHaveLength(1)
    expect(returns[0]).toMatch(/【坏的】[^【]*失败原因：.*boom/u)
    expect(returns[0]).not.toContain('1'.repeat(24))
  })

  it('goes in the same words on every try, also after a restart between two', SLOW, async () => {
    const where = await directories()
    const first = await queueHost({ directories: where })
    const lead = await leadSession(first.owner)
    const prompts: string[] = []
    const hub = first.t.host.bridge
    const prompt = hub.prompt.bind(hub)
    vi.spyOn(hub, 'prompt').mockImplementation(async (sessionId, text, ...rest) => {
      if (sessionId !== lead) return prompt(sessionId, text, ...rest)
      prompts.push(text)
      throw new AppError(503, 'harness-unavailable', 'not now')
    })
    const team = await started(first.owner, lead, { tasks: [member('坏的', 'fail_secret')] })
    await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(0), WAIT)
    // The member's session cannot be read any more: a later try says what the first said.
    const detail = hub.detail.bind(hub)
    vi.spyOn(hub, 'detail').mockImplementation(async id => {
      if (id === team.members[0]!.sessionId) throw new Error('unreadable')
      return detail(id)
    })
    const tried = prompts.length
    await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(tried + 1), WAIT)
    expect(prompts[0]).toMatch(/失败原因：.*boom/u)
    expect(new Set(prompts).size).toBe(1)
    await first.t.host.close()

    const again = await queueHost({ directories: where })
    await teamIn(again.owner, team.id, 'returned')
    expect(await returnOf(again.owner, lead)).toEqual([prompts[0]])
  })

  it('is left out, and holds nothing back, when the member’s session cannot be read', SLOW, async () => {
    const { t, owner, open } = await queueHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, { tasks: [member('坏的', 'fail'), member('好的', 'gate:good fine')] })
    await vi.waitFor(async () => expect(await states(owner, team.id)).toEqual(['failed', 'running']), WAIT)
    const detail = t.host.bridge.detail.bind(t.host.bridge)
    vi.spyOn(t.host.bridge, 'detail').mockImplementation(async id => {
      if (id === team.members[0]!.sessionId) throw new Error('unreadable')
      return detail(id)
    })
    open('good')
    await teamIn(owner, team.id, 'returned')
    const [text] = await returnOf(owner, lead)
    expect(text).toContain('这个成员没有正常结束，没有可用的结果。')
    expect(text).not.toContain('失败原因：')
  })
})

describe('a waiting member in a project of worktrees', () => {
  it('is not started over uncommitted work, and starts from the branch of the one it waited for once committed', SLOW, async () => {
    const { t, owner, calls } = await queueHost()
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
    const lead = await leadSession(owner, 'lead', { workspaceId })
    const team = await started(owner, lead, {
      tasks: [
        member('笔记', 'write:notes.md now', { config: [{ configId: '~mode', value: 'rule' }] }),
        member('读笔记', 'read notes', { after: [0] }),
      ],
    })
    const [writer, reader] = team.members as [TeamSummary['members'][number], TeamSummary['members'][number]]
    await vi.waitFor(async () => {
      const now = await teamOf(owner, team.id)
      expect(now.members[0]!.state).toBe('done')
      expect(now.members[1]).toMatchObject({ state: 'queued', held: true, refusal: expect.stringContaining('1 个未提交的文件') })
    }, WAIT)
    expect(calls.find(one => one.user.includes('write:notes.md'))!.system).toContain('git commit')
    const tasks = (await snapshotOf(owner)).tasks
    const writerTask = tasks.find(row => row.id === writer.sessionId)!
    await projectGit(writerTask.cwd!, 'add', 'notes.md')
    await projectGit(writerTask.cwd!, 'commit', '-q', '-m', 'notes')

    expect((await act(owner, team.id, reader.itemId, { op: 'start-now' })).status).toBe(200)
    const after = await teamOf(owner, team.id)
    const readerTask = (await snapshotOf(owner)).tasks.find(row => row.id === after.members[1]!.sessionId)!
    expect(readerTask.worktree?.branch).toMatch(/^latch\//u)
    expect(readerTask.worktree?.branch).not.toBe(writerTask.worktree?.branch)
    await access(join(readerTask.cwd!, 'notes.md'))
    await vi.waitFor(
      () => expect(calls.find(one => one.user.includes('read notes'))?.system).toContain(`分支 ${writerTask.worktree!.branch} 开出`),
      WAIT,
    )
    // What it started from is not its own work: it changed nothing.
    const finished = await teamIn(owner, team.id, 'returned')
    expect(finished.members[1]!.diff?.files ?? 0).toBe(0)
    expect(finished.members[0]!.diff?.files).toBe(1)
  })
})
