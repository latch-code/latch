import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TEAM_PRESET_ID,
  TEAM_ROLE_ID,
  type AppSnapshot,
  type TaskDetail,
  type TeamAnswer,
  type TeamPreset,
  type TeamPresetAnswer,
  type TeamPresetList,
  type TeamSummary,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SLOW = { timeout: 60_000 }
const WAIT = { timeout: 20_000, interval: 50 }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'latch-team-presets-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const t = await startTestHost()
  cleanups.push(() => t.close().catch(() => undefined))
  const owner = await t.enroll({ listener: 'unix' })
  const defined = (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.map(h => h.id) ?? []
  for (const id of ['alpha', 'beta']) {
    if (!defined.includes(id)) {
      await owner.confirmedJson('agents', {
        body: {
          id,
          name: id === 'alpha' ? 'Alpha' : 'Beta',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_STATE: join(root, `${id}.json`), FAKE_ACP_CAPS: 'load,resume' },
        },
      })
    }
  }
  return { t, owner, root }
}

const errorOf = async (response: Response) => ({
  status: response.status,
  error: ((await response.json()) as { error: string }).error,
})

async function audited(t: TestHost, action: string): Promise<Array<{ target?: string; detail: Record<string, unknown> }>> {
  const log = await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  return log
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; target?: string; detail: Record<string, unknown> })
    .filter(entry => entry.action === action)
    .map(entry => ({ ...(entry.target ? { target: entry.target } : {}), detail: entry.detail }))
}

async function settled(device: TestDevice, sessionId: string): Promise<TaskDetail> {
  let detail: TaskDetail | undefined
  await vi.waitFor(async () => {
    detail = await device.json<TaskDetail>(`tasks/${sessionId}`)
    expect(['idle', 'failed', 'cancelled']).toContain(detail.summary.status)
  }, WAIT)
  return detail!
}

describe('Team Presets CRUD, security boundaries & audit invariants', () => {
  it('persists presets with idempotent receipts, optimistic concurrency, scope checks and clean audit records', SLOW, async () => {
    const { t, owner } = await fixture()
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })

    // Advertised in HostFeatures and omitted from snapshot when empty.
    const initialSnap = await owner.json<AppSnapshot>('snapshot')
    expect(initialSnap.catalog?.features?.teamPresets).toBe(true)
    expect(initialSnap.teamPresets ?? []).toEqual([])

    // Read-only device can list but cannot create.
    expect((await viewer.json<TeamPresetList>('team-presets')).presets).toEqual([])
    const deniedCreate = await viewer.request('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '只读设备尝试写入',
        splitWay: 'manual',
        roles: [{ name: '前端', harnessId: 'alpha' }],
      },
    })
    expect(deniedCreate.status).toBe(403)

    // Create preset with two roles and a DAG dependency.
    const createReqId = randomUUID()
    const createPayload = {
      requestId: createReqId,
      name: '全栈交付组',
      description: '前后端并行开发，审阅收尾',
      splitWay: 'agent' as const,
      lead: { harnessId: 'alpha', thinking: 'high' as const, speed: 'standard' as const },
      roles: [
        {
          id: 'rol_fe0000000001',
          name: '@前端',
          duty: '负责组件、令牌样式与键盘无障碍',
          harnessId: 'alpha',
          thinking: 'medium' as const,
          speed: 'standard' as const,
          permissionTier: 'ask' as const,
          owns: ['apps/web'],
        },
        {
          id: 'rol_qa0000000002',
          name: '审阅',
          duty: '核对接口契约与安全边界',
          harnessId: 'beta',
          thinking: 'xhigh' as const,
          speed: 'fast' as const,
          permissionTier: 'plan' as const,
          after: ['rol_fe0000000001'],
        },
      ],
      maxRunning: 2,
      notesShared: true,
      acceptance: '全部单测通过且不留未提交改动',
    }
    const createdRes = await owner.request('team-presets', { method: 'POST', body: createPayload })
    expect(createdRes.status).toBe(201)
    const { preset } = (await createdRes.json()) as TeamPresetAnswer
    expect(preset.id).toMatch(TEAM_PRESET_ID)
    expect(preset.revision).toBe(1)
    expect(preset.roles[0]?.name).toBe('前端')
    expect(preset.roles[0]?.id).toMatch(TEAM_ROLE_ID)
    expect(preset.roles[1]?.after).toEqual(['rol_fe0000000001'])
    expect(preset.notesShared).toBe(true)

    // Idempotent replay returns 200 with the exact same preset and does not duplicate audit entries.
    const replayRes = await owner.request('team-presets', { method: 'POST', body: createPayload })
    expect(replayRes.status).toBe(200)
    expect(((await replayRes.json()) as TeamPresetAnswer).preset.id).toBe(preset.id)
    expect(await audited(t, 'team.preset.saved')).toEqual([{ target: preset.id, detail: { presetId: preset.id, roles: 2, created: true } }])

    // Same requestId with different body fails with 409 request-conflict.
    const conflictReq = await owner.request('team-presets', {
      method: 'POST',
      body: { ...createPayload, name: '篡改名称' },
    })
    expect(await errorOf(conflictReq)).toEqual({ status: 409, error: 'request-conflict' })

    // Delivered in AppSnapshot across devices (including work-scoped viewer).
    expect((await viewer.json<AppSnapshot>('snapshot')).teamPresets?.map(p => p.id)).toEqual([preset.id])

    // Patch increments revision; stale baseRevision returns 409 team-preset-conflict.
    const patched = await owner.json<TeamPresetAnswer>(`team-presets/${preset.id}`, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: 1,
        name: '全栈交付组 v2',
        notesShared: false,
      },
    })
    expect(patched.preset.revision).toBe(2)
    expect(patched.preset.name).toBe('全栈交付组 v2')
    expect(patched.preset.notesShared).toBeUndefined()

    const stalePatch = await owner.request(`team-presets/${preset.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: 1, name: '过期修改' },
    })
    expect(await errorOf(stalePatch)).toEqual({ status: 409, error: 'team-preset-conflict' })

    // Delete removes preset, audits deletion, and replays idempotently.
    const delReqId = randomUUID()
    const delRes = await owner.request(`team-presets/${preset.id}`, {
      method: 'DELETE',
      body: { requestId: delReqId },
    })
    expect(delRes.status).toBe(200)
    const delReplay = await owner.request(`team-presets/${preset.id}`, {
      method: 'DELETE',
      body: { requestId: delReqId },
    })
    expect(delReplay.status).toBe(200)
    expect((await owner.json<TeamPresetList>('team-presets')).presets).toEqual([])
    expect(await audited(t, 'team.preset.deleted')).toEqual([{ target: preset.id, detail: { presetId: preset.id } }])
  })

  it('rejects secret tokens, duplicate role handles, dependency cycles and unknown strict fields', SLOW, async () => {
    const { owner } = await fixture()

    // Secret in duty -> 422 team-preset-secret.
    const fakeKey = `sk-${'a'.repeat(36)}`
    const secretRes = await owner.request('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '含密钥编制',
        splitWay: 'manual',
        roles: [{ name: '后端', duty: `调用接口时带上 Authorization: Bearer ${fakeKey}`, harnessId: 'alpha' }],
      },
    })
    expect(await errorOf(secretRes)).toEqual({ status: 422, error: 'team-preset-secret' })

    // Duplicate role names -> 400 team-role-duplicate.
    const dupRes = await owner.request('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '重复角色',
        splitWay: 'manual',
        roles: [
          { name: '前端', harnessId: 'alpha' },
          { name: '@前端', harnessId: 'beta' },
        ],
      },
    })
    expect(await errorOf(dupRes)).toEqual({ status: 400, error: 'team-role-duplicate' })

    // Cycle in `after` -> 400 team-after-invalid.
    const cycleRes = await owner.request('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '环形依赖',
        splitWay: 'manual',
        roles: [
          { id: 'rol_a00000000001', name: '甲', harnessId: 'alpha', after: ['rol_b00000000002'] },
          { id: 'rol_b00000000002', name: '乙', harnessId: 'beta', after: ['rol_a00000000001'] },
        ],
      },
    })
    expect(await errorOf(cycleRes)).toEqual({ status: 400, error: 'team-after-invalid' })

    // Unknown property rejected by strict schema -> 400.
    const extraFieldRes = await owner.request('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '多余字段',
        splitWay: 'manual',
        unexpectedField: true,
        roles: [{ name: '甲', harnessId: 'alpha' }],
      },
    })
    expect(extraFieldRes.status).toBe(400)
  })
})

describe('Team launch & split execution with Team Presets', () => {
  it('injects roleDuty into member execution context, records preset badge & notesShared, and guides Lead splits', SLOW, async () => {
    const { t, owner, root } = await fixture()

    const { preset } = await owner.json<TeamPresetAnswer>('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '双路会诊组',
        splitWay: 'manual',
        roles: [
          { id: 'rol_fe0000000001', name: '前端', duty: '始终检查深色模式对比度与焦点环', harnessId: 'alpha' },
          { id: 'rol_be0000000002', name: '后端', duty: '始终检查严格 schema 与幂等回执', harnessId: 'beta' },
        ],
        notesShared: true,
      },
    })

    // Confirm both Harnesses on this Mac first so members on alpha & beta may start.
    for (const harnessId of ['alpha', 'beta']) {
      const warmup = await owner.confirmedJson<{ sessionId: string }>('tasks', {
        body: { requestId: randomUUID(), prompt: 'echo warmup', harnessId, mode: 'agent' },
      })
      await settled(owner, warmup.sessionId)
    }

    // 1. Direct launch via POST /teams with presetId, roleId, roleDuty and notesShared.
    const created = await owner.confirmedJson<{ leadSessionId: string; team?: TeamSummary }>('teams', {
      body: {
        requestId: randomUUID(),
        lead: { prompt: 'echo 审查登录模块', harnessId: 'alpha', mode: 'agent' },
        goal: '审查登录模块',
        presetId: preset.id,
        notesShared: true,
        tasks: [
          {
            title: '查登录表单',
            prompt: 'echo 前端检查完毕',
            name: '前端',
            roleId: 'rol_fe0000000001',
            roleDuty: '始终检查深色模式对比度与焦点环',
            harnessId: 'alpha',
          },
          {
            title: '查会话接口',
            prompt: 'echo 后端检查完毕',
            name: '后端',
            roleId: 'rol_be0000000002',
            roleDuty: '始终检查严格 schema 与幂等回执',
            harnessId: 'beta',
          },
        ],
      },
    })
    expect(created.team).toBeDefined()
    const team = created.team!
    expect(team.presetId).toBe(preset.id)
    expect(team.presetName).toBe('双路会诊组')
    expect(team.notesShared).toBe(true)
    expect(team.members.map(m => ({ name: m.name, roleId: m.roleId }))).toEqual([
      { name: '前端', roleId: 'rol_fe0000000001' },
      { name: '后端', roleId: 'rol_be0000000002' },
    ])
    expect(await audited(t, 'team.notes.allowed')).toHaveLength(1)
    const startedAudits = await audited(t, 'team.started')
    expect(startedAudits[0]?.detail.presetId).toBe(preset.id)

    await vi.waitFor(async () => {
      const latest = (await owner.json<TeamAnswer>(`teams/${team.id}`)).team
      expect(latest.state).toBe('returned')
    }, WAIT)
    await settled(owner, created.leadSessionId)

    // Verify roleDuty was injected into the member's ACP execution prompt (without polluting user message text).
    const alphaState = JSON.parse(await readFile(join(root, 'alpha.json'), 'utf8')) as Record<string, unknown>
    expect(JSON.stringify(alphaState)).toContain('岗位职责与约定：始终检查深色模式对比度与焦点环')
    const feMemberSession = team.members[0]?.sessionId
    expect(feMemberSession).toBeDefined()
    const feDetail = await owner.json<TaskDetail>(`tasks/${feMemberSession!}`)
    const feUserText = feDetail.messages.find(m => m.role === 'user')?.text ?? ''
    expect(feUserText).toBe('echo 前端检查完毕')

    // 2. Lead-assisted split (`teamSplit: true, teamPresetId`) attaches preset roster guide and tags WorkProposal.teamPresetId.
    const items = [
      { title: '做前端入口', prompt: 'echo 实现前端组件', name: '前端' },
      { title: '做后端路由', prompt: 'echo 实现后端接口', name: '后端' },
    ]
    await owner.json(`tasks/${created.leadSessionId}/prompt`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: `board ${JSON.stringify({ tool: 'propose_todos', args: { goal: '实现团队编制', items } })}`,
        teamSplit: true,
        teamPresetId: preset.id,
      },
    })
    await settled(owner, created.leadSessionId)
    const snapAfterSplit = await owner.json<AppSnapshot>('snapshot')
    const proposal = snapAfterSplit.workProposals?.find(p => p.from.sessionId === created.leadSessionId)
    expect(proposal?.teamSplit).toBe(true)
    expect(proposal?.teamPresetId).toBe(preset.id)
    const alphaStateAfterSplit = JSON.parse(await readFile(join(root, 'alpha.json'), 'utf8')) as Record<string, unknown>
    expect(JSON.stringify(alphaStateAfterSplit)).toContain('用户已选定团队编制「双路会诊组」')
  })

  it('strips deleted customAgentId from Team Preset lead and roles immediately and heals persisted presets on startup', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-preset-prune-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dataDir = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    const host1 = await startTestHost({ dataDir, workspaceRoot })
    cleanups.push(() => host1.close().catch(() => undefined))
    const owner = await host1.enroll({ listener: 'unix' })

    const agentRes = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '架构师',
        description: '负责架构设计',
        harnessId: 'standard',
        mode: 'agent',
        instructions: '你是架构师',
        skills: [],
      },
    })
    const agentId = agentRes.id ?? agentRes.agent!.id

    const { preset } = await owner.json<TeamPresetAnswer>('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '绑定编制',
        splitWay: 'agent',
        lead: { customAgentId: agentId, harnessId: 'standard', thinking: 'high' },
        roles: [
          {
            id: 'rol_arch00000001',
            name: '架构',
            duty: '输出接口设计与数据契约',
            customAgentId: agentId,
            harnessId: 'standard',
            thinking: 'high',
            owns: ['packages/protocol'],
          },
        ],
      },
    })
    expect(preset.lead?.customAgentId).toBe(agentId)
    expect(preset.roles[0]?.customAgentId).toBe(agentId)

    // Deleting the bound Agent strips customAgentId from lead and roles while preserving Harness, duty, thinking, and owns.
    expect((await owner.request(`custom-agents/${agentId}`, { method: 'DELETE', body: { requestId: randomUUID() } })).status).toBe(200)
    const afterDelete = (await owner.json<TeamPresetList>('team-presets')).presets.find(p => p.id === preset.id)!
    expect(afterDelete.revision).toBeGreaterThan(preset.revision)
    expect(afterDelete.lead?.customAgentId).toBeUndefined()
    expect(afterDelete.lead?.harnessId).toBe('standard')
    expect(afterDelete.roles[0]?.customAgentId).toBeUndefined()
    expect(afterDelete.roles[0]?.duty).toBe('输出接口设计与数据契约')
    expect(afterDelete.roles[0]?.owns).toEqual(['packages/protocol'])

    // Startup healing strips any pre-existing dangling customAgentId persisted on disk.
    await host1.close()
    const presetFile = join(dataDir, 'work', 'team-presets.json')
    const persisted = JSON.parse(await readFile(presetFile, 'utf8')) as {
      version: number
      presets: Array<{ id: string; lead?: Record<string, unknown>; roles: Array<Record<string, unknown>> }>
    }
    persisted.presets[0]!.roles[0]!.customAgentId = `agt_${randomUUID()}`
    await writeFile(presetFile, JSON.stringify(persisted))

    const host2 = await startTestHost({ dataDir, workspaceRoot })
    cleanups.push(() => host2.close().catch(() => undefined))
    const owner2 = await host2.enroll({ listener: 'unix' })
    const healed = (await owner2.json<TeamPresetList>('team-presets')).presets.find(p => p.id === preset.id)!
    expect(healed.roles[0]?.customAgentId).toBeUndefined()
  })
})
