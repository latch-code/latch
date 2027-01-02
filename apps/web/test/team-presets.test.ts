import { describe, expect, it } from 'vitest'
import {
  parseRoleDirectives,
  teamPresetSplitGuide,
  type CustomAgentSummary,
  type HarnessInfo,
  type HostCatalog,
  type SessionConfigOption,
  type TeamPreset,
  type TeamSummary,
} from '@latch-code/protocol'
import { testHarness } from '@latch-code/testkit'
import type { TeamRow } from '../src/teams/model.ts'
import {
  applyPresetToProposalRows,
  bindPersonalAgentToRole,
  blueprintToPresetInput,
  presetToTeamRows,
  resolveRolePick,
  resolveTeamTasks,
  rowsToPresetInput,
  starterBlueprints,
  teamSummaryToPresetInput,
} from '../src/teams/presets.ts'

const option = (id: string, category: SessionConfigOption['category'], values: string[], currentValue = values[0]!) =>
  ({
    id,
    name: id,
    category,
    type: 'select',
    currentValue,
    options: values.map(value => ({ value, name: value })),
  }) as SessionConfigOption

const codexLike: HarnessInfo = {
  ...testHarness('codex', { label: 'Codex' }),
  catalogue: {
    options: [
      option('model', 'model', ['codex-pro', 'codex-fast']),
      option('effort', 'thought_level', ['low', 'medium', 'high', 'max']),
      option('service_tier', 'model_config', ['standard', 'fast']),
      option('mode', 'mode', ['ask', 'plan', 'never']),
    ],
    perModel: [],
    reportedAt: '2026-12-10T00:00:00.000Z',
    source: 'session',
  },
}

const catalog: HostCatalog = {
  features: { teamPresets: true },
  harnesses: [
    testHarness('standard', { kind: 'builtin', label: 'Latch 内置' }),
    codexLike,
    { ...testHarness('offline-cli', { label: 'Offline' }), status: 'unavailable', statusMessage: '未安装' },
  ],
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-responses',
      models: ['gpt-5.5'],
      defaultModel: 'gpt-5.5',
      modelCapabilities: { 'gpt-5.5': { thinking: ['low', 'medium', 'high'] } },
    },
  ],
  workspaces: [{ id: 'default', name: 'app', path: '/work/app' }],
  defaults: {
    harnessId: 'standard',
    mode: 'agent',
    workspaceId: 'default',
    model: { providerId: 'openai', model: 'gpt-5.5' },
  },
}

describe('parseRoleDirectives', () => {
  it('routes @角色 directives to matching roles with longest-handle precedence and shared context', () => {
    const parsed = parseRoleDirectives(
      '实现团队预设导出功能。 @前端 做导出按钮与确认弹窗 @前端审阅：核对键盘焦点与深色对比度 @后端, 补充脱敏校验接口',
      ['前端', '前端审阅', '后端', '运维'],
    )
    expect(parsed.sharedGoal).toBe('实现团队预设导出功能。')
    expect([...parsed.directed.keys()]).toEqual(['前端', '前端审阅', '后端'])
    expect(parsed.directed.get('前端')).toBe('做导出按钮与确认弹窗\n\n总任务背景：\n实现团队预设导出功能。')
    expect(parsed.directed.get('前端审阅')).toBe('核对键盘焦点与深色对比度\n\n总任务背景：\n实现团队预设导出功能。')
    expect(parsed.directed.get('后端')).toBe('补充脱敏校验接口\n\n总任务背景：\n实现团队预设导出功能。')
    expect(parsed.directed.has('运维')).toBe(false)
  })

  it('ignores @ inside email addresses or file paths and merges repeated mentions of the same role', () => {
    const plain = parseRoleDirectives('排查 dev@前端.local 与 packages/@前端/index.ts 的构建告警', ['前端', '后端'])
    expect(plain.directed.size).toBe(0)
    expect(plain.sharedGoal).toBe('排查 dev@前端.local 与 packages/@前端/index.ts 的构建告警')

    const repeated = parseRoleDirectives('@前端 先修表单校验 @后端 改返回码 @前端 再补无障碍属性', ['前端', '后端'])
    expect(repeated.sharedGoal).toBe('')
    expect(repeated.directed.get('前端')).toBe('先修表单校验\n再补无障碍属性')
    expect(repeated.directed.get('后端')).toBe('改返回码')
  })
})

describe('teamPresetSplitGuide', () => {
  it('describes fixed role slots, duties, scopes and dependency order for the Lead Agent', () => {
    const guide = teamPresetSplitGuide({
      name: '全栈交付组',
      roles: [
        { id: 'rol_fe0000000001', name: '前端', duty: '负责组件与样式', harnessId: 'standard', owns: ['apps/web'] },
        { id: 'rol_be0000000002', name: '后端', duty: '负责接口与校验', harnessId: 'codex', owns: ['apps/host'] },
        {
          id: 'rol_qa0000000003',
          name: '审阅',
          duty: '核对契约与单测',
          harnessId: 'codex',
          after: ['rol_fe0000000001', 'rol_be0000000002'],
        },
      ],
    })
    expect(guide).toContain('全栈交付组')
    expect(guide).toContain('1. 角色名 `前端`；职责：负责组件与样式；默认负责：apps/web')
    expect(guide).toContain('3. 角色名 `审阅`；职责：核对契约与单测；前置角色：在 前端、后端 之后')
  })
})

describe('resolveRolePick & preset adaptation', () => {
  const place = { projectId: 'default', access: { legacy: false, local: true } }

  it('maps portable thinking, fast speed and permission ceiling onto Harness options while clamping to device scopes', () => {
    // On Codex: xhigh maps to 'max', fast maps to 'fast', and 'never' is clamped down when the device lacks approve:high.
    const clamped = resolveRolePick(
      catalog,
      null,
      { harnessId: 'codex', thinking: 'xhigh', speed: 'fast', permissionTier: 'never' },
      place,
      new Set(['view', 'run']),
    )
    expect(clamped.harnessId).toBe('codex')
    expect(clamped.pick?.config?.effort).toBe('max')
    expect(clamped.pick?.config?.service_tier).toBe('fast')
    expect(clamped.pick?.config?.mode).not.toBe('never')

    // On Latch standard: xhigh maps to closest declared provider thinking effort ('high').
    const builtin = resolveRolePick(
      catalog,
      null,
      { harnessId: 'standard', thinking: 'xhigh', speed: 'standard', permissionTier: 'plan' },
      place,
      new Set(['view', 'run']),
    )
    expect(builtin.harnessId).toBe('standard')
    expect(builtin.pick?.model).toEqual({ providerId: 'openai', model: 'gpt-5.5', effort: 'high' })
  })

  it('never turns on Claude’s paid fast mode for a role that asks for speed', () => {
    const claude: HarnessInfo = {
      ...testHarness('claude-agent', { label: 'Claude' }),
      catalogue: {
        options: [option('model', 'model', ['sonnet']), option('fast', 'model_config', ['off', 'on'])],
        perModel: [],
        reportedAt: '2026-12-10T00:00:00.000Z',
        source: 'session',
      },
    }
    const picked = resolveRolePick(
      { ...catalog, harnesses: [...catalog.harnesses, claude] },
      null,
      { harnessId: 'claude-agent', speed: 'fast' },
      place,
      new Set(['view', 'run']),
    )
    expect(picked.harnessId).toBe('claude-agent')
    expect(picked.pick?.config?.fast).toBeUndefined()
  })

  it('falls back to a ready Harness when the saved Harness is unavailable and drops incompatible config', () => {
    const fallback = resolveRolePick(
      catalog,
      null,
      {
        harnessId: 'offline-cli',
        config: [{ configId: 'proprietary_flag', value: '1' }],
        thinking: 'medium',
      },
      place,
      new Set(['view', 'run']),
    )
    expect(fallback.harnessId).toBe('standard')
    expect(fallback.pick?.config?.proprietary_flag).toBeUndefined()
  })

  it('copies only non-private compute fields and description when binding a Personal Agent', () => {
    const agent = {
      id: 'agt_1234567890abcdef123456',
      name: '架构师',
      description: '  专注模块边界与向后兼容  ',
      avatar: { face: 'owl', tint: 'slate' },
      harnessId: 'codex',
      model: { providerId: 'openai', model: 'gpt-5.5' },
      engineOptions: { effort: 'high', service_tier: 'fast' },
      revision: 1,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    } as unknown as CustomAgentSummary
    const bound = bindPersonalAgentToRole(agent)
    expect(bound).toEqual({
      customAgentId: agent.id,
      harnessId: 'codex',
      model: { providerId: 'openai', model: 'gpt-5.5' },
      config: [
        { configId: 'effort', value: 'high' },
        { configId: 'service_tier', value: 'fast' },
      ],
      suggestedDuty: '专注模块边界与向后兼容',
    })
  })
})

describe('resolveTeamTasks & proposal slot matching', () => {
  const place = { projectId: 'default', access: { legacy: false, local: true } }
  const preset: TeamPreset = {
    id: 'tpr_1234567890abcdef123456',
    name: '全栈交付',
    splitWay: 'manual',
    roles: [
      {
        id: 'rol_fe0000000001',
        name: '前端',
        duty: '负责界面组件',
        harnessId: 'standard',
        owns: ['apps/web'],
      },
      {
        id: 'rol_be0000000002',
        name: '后端',
        duty: '负责路由与存储',
        harnessId: 'codex',
        thinking: 'high',
        speed: 'fast',
        owns: ['apps/host'],
      },
      {
        id: 'rol_qa0000000003',
        name: '审阅',
        duty: '负责安全复核',
        harnessId: 'codex',
        permissionTier: 'plan',
        after: ['rol_fe0000000001', 'rol_be0000000002'],
      },
    ],
    revision: 1,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  }

  it('broadcasts a single shared goal across active roles in preset mode, respecting skipped roles and re-indexing DAG edges', () => {
    const rows = presetToTeamRows(preset, catalog, null, place, new Set(['view', 'run']))
    const allTasks = resolveTeamTasks(rows, '审查团队预设读写链路', undefined, [], true)
    expect(allTasks?.map(t => ({ name: t.name, roleId: t.roleId, roleDuty: t.roleDuty, after: t.after }))).toEqual([
      { name: '前端', roleId: 'rol_fe0000000001', roleDuty: '负责界面组件', after: undefined },
      { name: '后端', roleId: 'rol_be0000000002', roleDuty: '负责路由与存储', after: undefined },
      { name: '审阅', roleId: 'rol_qa0000000003', roleDuty: '负责安全复核', after: [0, 1] },
    ])

    // Skip Frontend: Backend becomes index 0, Review waits only on [0].
    const withSkip = rows.map(row => (row.name === '前端' ? { ...row, skipped: true } : row))
    const partial = resolveTeamTasks(withSkip, '只查服务端接口鉴权', undefined, [], true)
    expect(partial?.map(t => ({ name: t.name, after: t.after }))).toEqual([
      { name: '后端', after: undefined },
      { name: '审阅', after: [0] },
    ])
  })

  it('dispatches only explicitly @角色 addressed roles when directives are written in the main prompt', () => {
    const rows = presetToTeamRows(preset, catalog, null, place, new Set(['view', 'run']))
    const directed = resolveTeamTasks(rows, '补齐导出功能。 @后端 增加接口校验 @审阅 核对权限范围', undefined, [], true)
    expect(directed?.map(t => ({ name: t.name, after: t.after }))).toEqual([
      { name: '后端', after: undefined },
      { name: '审阅', after: [0] },
    ])
    expect(directed?.[0]?.prompt).toContain('增加接口校验')
    expect(directed?.[0]?.prompt).toContain('补齐导出功能。')
  })

  it('matches Lead propose_todos entries onto preset role slots and round-trips presets from rows and TeamSummary', () => {
    const proposed: TeamRow[] = [
      { id: 'p1', name: '@前端', text: '做设置页入口', harnessId: 'standard' },
      { id: 'p2', name: '后端', text: '做持久化存储', harnessId: 'standard' },
      { id: 'p3', name: '审阅', text: '检查审计与边界', harnessId: 'standard' },
    ]
    const matched = applyPresetToProposalRows(proposed, preset, catalog, null, place, new Set(['view', 'run']))
    expect(matched.map(r => ({ name: r.name, roleId: r.roleId, harnessId: r.harnessId, owns: r.owns, after: r.after }))).toEqual([
      { name: '前端', roleId: 'rol_fe0000000001', harnessId: 'standard', owns: 'apps/web', after: undefined },
      { name: '后端', roleId: 'rol_be0000000002', harnessId: 'codex', owns: 'apps/host', after: undefined },
      { name: '审阅', roleId: 'rol_qa0000000003', harnessId: 'codex', owns: undefined, after: ['p1', 'p2'] },
    ])

    const savedFromRows = rowsToPresetInput(matched, catalog, null, place, {
      name: '保存的团队',
      splitWay: 'agent',
      leadHarnessId: 'standard',
      maxRunning: 2,
      notesShared: true,
    })
    expect(savedFromRows.roles.map(r => ({ id: r.id, name: r.name, after: r.after }))).toEqual([
      { id: 'rol_fe0000000001', name: '前端', after: undefined },
      { id: 'rol_be0000000002', name: '后端', after: undefined },
      { id: 'rol_qa0000000003', name: '审阅', after: ['rol_fe0000000001', 'rol_be0000000002'] },
    ])

    const summary: TeamSummary = {
      id: 'tem_1',
      leadSessionId: 'ses_1',
      state: 'returned',
      maxRunning: 2,
      notesShared: true,
      acceptance: '通过所有单测',
      members: [
        {
          itemId: 'itm_1',
          title: '前端',
          name: '前端',
          roleId: 'rol_fe0000000001',
          harnessId: 'standard',
          state: 'done',
          owns: ['apps/web'],
        },
        {
          itemId: 'itm_2',
          title: '审阅',
          name: '审阅',
          roleId: 'rol_qa0000000003',
          harnessId: 'codex',
          state: 'done',
          after: ['itm_1'],
        },
      ],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    }
    const fromTeam = teamSummaryToPresetInput(summary, '复盘编制', '从已完成卡片提取', 'standard')
    expect(fromTeam.roles).toHaveLength(2)
    expect(fromTeam.roles[1]?.after).toEqual(['rol_fe0000000001'])

    const blueprints = starterBlueprints()
    expect(blueprints).toHaveLength(3)
    const fromBp = blueprintToPresetInput(blueprints[0]!, catalog, 'standard')
    expect(fromBp.roles).toHaveLength(3)
    expect(fromBp.roles[2]?.after).toHaveLength(2)
  })
})
