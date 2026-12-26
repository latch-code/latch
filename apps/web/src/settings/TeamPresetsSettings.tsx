import { useMemo, useState } from 'react'
import {
  BUILTIN_MODES,
  TEAM_PRESET_LIMITS,
  TEAM_ROLE_SPEEDS,
  TEAM_ROLE_THINKING,
  type AppSnapshot,
  type CustomAgentSummary,
  type HostCatalog,
  type PermissionTier,
  type TeamPreset,
  type TeamPresetCreate,
  type TeamPresetLead,
  type TeamPresetRoleInput,
  type TeamPresetSplitWay,
  type TeamRoleSpeed,
  type TeamRoleThinking,
} from '@latch-code/protocol'
import {
  Button,
  CloseGlyph,
  ICON_STROKE,
  IconButton,
  InlineNotice,
  Menu,
  PlusGlyph,
  SegmentedControl,
  Switch,
  TextAreaField,
  TextField,
  TrashGlyph,
  ValuePicker,
} from '@latch-code/ui'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { listedAgents } from '../agents/model.ts'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { ComposerPermission } from '../composer/ComposerPermission.tsx'
import { readOnSelect, readsOnPermission } from '../composer/harnessCatalogue.tsx'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { MODE_ICONS } from '../composer/PermissionList.tsx'
import { findHarness, readChoice } from '../composerChoice.ts'
import { newRequestId } from '../core/api.ts'
import { harnessName } from '../core/harnessName.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { computerName, MODE_COPY } from '../core/securityCopy.ts'
import { TEAM_COPY } from '../teams/copy.ts'
import { autoPickHarnesses, memberChoice, memberPermissionView, memberStart, withPick } from '../teams/memberModel.ts'
import { nextHarness, ownsOf, wouldCircle } from '../teams/model.ts'
import { OwnsPick, ScopeOverlapNotice } from '../teams/OwnsPick.tsx'
import {
  bindPersonalAgentToRole,
  blueprintToPresetInput,
  configEntriesOf,
  configRecordOf,
  PRESET_WORDS,
  resolveRolePick,
  starterBlueprints,
  useTeamPresetWrites,
  type TeamStarterBlueprint,
} from '../teams/presets.ts'
import { SectionHeading, SettingsGroup } from './common.tsx'
import { SettingsPages, type SettingsLevel } from './navigation.tsx'

const TIER_ICONS: Record<PermissionTier, keyof typeof MODE_ICONS> = {
  plan: 'eye',
  ask: 'shield',
  rule: 'list-checks',
  model: 'scale',
  never: 'shield-alert',
}

const COPY = defineCopy(
  {
    title: '团队编制',
    subtitle: '配置好团队角色职责，为每个角色绑定 Agent 与思考强度、速率和权限边界，日常直接按角色循环派发任务。',
    newPreset: '新建编制',
    savedHeading: '已保存的团队编制',
    emptySaved: '还没有保存团队编制。可以直接从下方模板一键创建，或在任意团队分工面板点击「存为团队编制」。',
    templatesHeading: '常用团队模板',
    useTemplate: '以此创建',
    edit: '编辑',
    duplicate: '复制一份',
    copySuffix: '（副本）',
    deletePreset: '删除',
    createTitle: '新建团队编制',
    editTitle: (name: string) => `编辑 · ${name}`,
    nameLabel: '编制名称',
    namePlaceholder: '例如：全栈功能交付组',
    descLabel: '一句话说明（选填）',
    descPlaceholder: '例如：前后端独立工作树并行，完成后触发高思考安全审阅',
    wayLabel: '默认派发方式',
    wayAgent: '带队按角色派活',
    wayManual: '按角色直派',
    leadHeading: '带队统筹配置',
    rolesHeading: (count: number) => `团队角色（${formatNumber(count)} / ${formatNumber(TEAM_PRESET_LIMITS.roles)}）`,
    addRole: '添加角色',
    removeRole: (name: string) => `移除角色 ${name}`,
    roleHandleLabel: '角色呼号（发任务时用 @呼号 直接点名）',
    roleHandlePlaceholder: '例如：前端',
    dutyLabel: '角色职责与工作约定',
    dutyPlaceholder: '说明这个角色专注什么、遵循哪些规范、输出什么结论（每次运行自动注入执行侧，不占任务正文）',
    bindAgent: '绑定 Agent',
    personalAgentsSection: '我的 Agent（复用模型与算力配置，隔离私聊记忆）',
    harnessesSection: '直接绑定 Harness',
    thinkingLabel: '思考强度',
    speedLabel: '速率档位',
    permissionLabel: '权限档位',
    permissionDefault: '跟随默认权限',
    pacingHeading: '团队速率与协作约定',
    notesSharedLabel: '默认开启成员互通说明',
    notesSharedHint: '成员改了对外接口或遇到阻塞时，可用 team_note 直接通知相关角色。',
    acceptanceLabel: '默认验收标准（选填）',
    acceptancePlaceholder: '结果交回时由带队逐条核对的要求，如：通过类型检查与单测，不留未提交文件',
    save: '保存编制',
    create: '创建编制',
    cancel: '取消',
    readOnly: '当前设备仅可查看团队编制；如需新建或修改，请使用具备运行权限的设备。',
    computeNote: '当角色所选模型或 Harness 支持对应思考档位与快速通道时自动匹配生效；不支持时保持该模型默认设置。',
    roleSummaryCount: (count: number) => `${formatNumber(count)} 个角色`,
  },
  {
    title: 'Team presets',
    subtitle:
      'Configure role responsibilities once—bind each role to an Agent, thinking effort, speed, and scope—then dispatch tasks by role.',
    newPreset: 'New preset',
    savedHeading: 'Saved team presets',
    emptySaved: 'No saved team presets yet. Start from a template below or save any team from the composer.',
    templatesHeading: 'Starter templates',
    useTemplate: 'Create from template',
    edit: 'Edit',
    duplicate: 'Duplicate',
    copySuffix: ' (copy)',
    deletePreset: 'Delete',
    createTitle: 'New team preset',
    editTitle: (name: string) => `Edit · ${name}`,
    nameLabel: 'Preset name',
    namePlaceholder: 'e.g. Full-stack delivery',
    descLabel: 'Description (optional)',
    descPlaceholder: 'e.g. Parallel frontend & backend worktrees followed by high-thinking security review',
    wayLabel: 'Default dispatch',
    wayAgent: 'Lead assigns roles',
    wayManual: 'Direct by role',
    leadHeading: 'Lead role configuration',
    rolesHeading: (count: number) => `Team roles (${formatNumber(count)} / ${formatNumber(TEAM_PRESET_LIMITS.roles)})`,
    addRole: 'Add role',
    removeRole: (name: string) => `Remove role ${name}`,
    roleHandleLabel: 'Role handle (address via @handle)',
    roleHandlePlaceholder: 'e.g. Frontend',
    dutyLabel: 'Standing role duty & conventions',
    dutyPlaceholder: 'What this role owns and how it works (injected on the execution side on every run)',
    bindAgent: 'Bind Agent',
    personalAgentsSection: 'My Agents (inherits model & compute, isolates private memories)',
    harnessesSection: 'Bind Harness directly',
    thinkingLabel: 'Thinking effort',
    speedLabel: 'Speed tier',
    permissionLabel: 'Permission mode',
    permissionDefault: 'Default permission',
    pacingHeading: 'Team pacing & collaboration',
    notesSharedLabel: 'Share member notes by default',
    notesSharedHint: 'Let roles pass interface changes, decisions, and blockers via team_note.',
    acceptanceLabel: 'Default acceptance criteria (optional)',
    acceptancePlaceholder: 'Criteria the lead checks when results return',
    save: 'Save preset',
    create: 'Create preset',
    cancel: 'Cancel',
    readOnly: 'This device has read-only access to team presets.',
    computeNote: 'Thinking effort and fast speed apply automatically whenever supported by the bound model or Harness.',
    roleSummaryCount: (count: number) => `${formatNumber(count)} ${count === 1 ? 'role' : 'roles'}`,
  },
)

interface RoleDraft extends Omit<TeamPresetRoleInput, 'id'> {
  id: string
}

interface PresetDraft {
  editingId?: string
  baseRevision?: number
  name: string
  description: string
  splitWay: TeamPresetSplitWay
  lead: TeamPresetLead
  roles: RoleDraft[]
  maxRunning?: number
  notesShared: boolean
  acceptance: string
}

const makeRoleId = () =>
  `rol_${newRequestId()
    .replace(/[^A-Za-z0-9]/gu, '')
    .slice(0, 12)
    .padEnd(12, '0')}`

function emptyDraft(catalog: HostCatalog): PresetDraft {
  const ready = autoPickHarnesses(catalog)
  const leadHarness = ready[0]?.id ?? catalog.harnesses[0]?.id ?? 'standard'
  const first = makeRoleId()
  const second = makeRoleId()
  const secondHarness = nextHarness([{ harnessId: leadHarness }], ready, leadHarness) ?? leadHarness
  return {
    name: '',
    description: '',
    splitWay: 'agent',
    lead: { harnessId: leadHarness, thinking: 'high', speed: 'standard' },
    roles: [
      { id: first, name: '实现', duty: '', harnessId: leadHarness, thinking: 'medium', speed: 'standard', permissionTier: 'ask' },
      {
        id: second,
        name: '审阅',
        duty: '',
        harnessId: secondHarness,
        thinking: 'high',
        speed: 'standard',
        permissionTier: 'plan',
        after: [first],
      },
    ],
    maxRunning: 2,
    notesShared: true,
    acceptance: '',
  }
}

function presetToDraft(preset: TeamPreset, copyAsNew = false, liveAgentIds?: ReadonlySet<string>): PresetDraft {
  const readyLead = structuredClone(preset.lead ?? { harnessId: preset.roles[0]?.harnessId ?? 'standard' })
  if (liveAgentIds && readyLead.customAgentId && !liveAgentIds.has(readyLead.customAgentId)) {
    delete readyLead.customAgentId
  }
  return {
    ...(!copyAsNew ? { editingId: preset.id, baseRevision: preset.revision } : {}),
    name: copyAsNew ? `${preset.name}${COPY.copySuffix}`.slice(0, TEAM_PRESET_LIMITS.nameChars) : preset.name,
    description: preset.description ?? '',
    splitWay: preset.splitWay,
    lead: readyLead,
    roles: preset.roles.map(role => {
      const cloned = { ...structuredClone(role), id: role.id }
      if (liveAgentIds && cloned.customAgentId && !liveAgentIds.has(cloned.customAgentId)) {
        delete cloned.customAgentId
      }
      return cloned
    }),
    ...(preset.maxRunning ? { maxRunning: preset.maxRunning } : {}),
    notesShared: preset.notesShared === true,
    acceptance: preset.acceptance ?? '',
  }
}

function blueprintToDraft(bp: TeamStarterBlueprint, catalog: HostCatalog): PresetDraft {
  const input = blueprintToPresetInput(bp, catalog)
  return {
    name: input.name,
    description: input.description ?? '',
    splitWay: input.splitWay,
    lead: input.lead ?? { harnessId: input.roles[0]?.harnessId ?? 'standard', thinking: 'high', speed: 'standard' },
    roles: input.roles.map(role => ({ ...role, id: role.id ?? makeRoleId() })),
    ...(input.maxRunning ? { maxRunning: input.maxRunning } : {}),
    notesShared: input.notesShared === true,
    acceptance: input.acceptance ?? '',
  }
}

function RoleAgentBindingMenu({
  harnessId,
  customAgentId,
  catalog,
  personalAgents,
  disabled,
  onBindAgent,
  onBindHarness,
}: {
  harnessId: string
  customAgentId?: string | undefined
  catalog: HostCatalog
  personalAgents: readonly CustomAgentSummary[]
  disabled: boolean
  onBindAgent: (agent: CustomAgentSummary) => void
  onBindHarness: (harnessId: string) => void
}) {
  const boundAgent = customAgentId ? personalAgents.find(agent => agent.id === customAgentId) : undefined
  const harness = findHarness(catalog, harnessId)
  const readyIds = new Set(autoPickHarnesses(catalog).map(item => item.id))

  return (
    <Menu
      label={COPY.bindAgent}
      selection
      sections={[
        ...(personalAgents.length > 0
          ? [
              {
                id: 'personal-agents',
                label: COPY.personalAgentsSection,
                items: personalAgents.map(agent => {
                  const agentHarness = findHarness(catalog, agent.harnessId)
                  return {
                    id: `agent:${agent.id}`,
                    label: agent.name,
                    media: <AgentAvatar avatar={agent.avatar} size={16} still />,
                    meta: <span className="team-menu-state">{agentHarness ? harnessName(agentHarness) : agent.harnessId}</span>,
                    checked: boundAgent?.id === agent.id,
                    ...(agent.workComputer ? { disabledReason: agent.unavailableReason ?? '位于其他电脑' } : {}),
                    onSelect: () => onBindAgent(agent),
                  }
                }),
              },
            ]
          : []),
        {
          id: 'harnesses',
          label: COPY.harnessesSection,
          items: catalog.harnesses.map(item => ({
            id: `harness:${item.id}`,
            label: harnessName(item),
            media: <HarnessTile harness={item} size={16} />,
            checked: !boundAgent && item.id === harnessId,
            ...(!readyIds.has(item.id) ? { disabledReason: item.statusMessage ?? TEAM_COPY.noHarness } : {}),
            onSelect: () => onBindHarness(item.id),
          })),
        },
      ]}
      trigger={props => (
        <Button {...props} size="xs" variant="outline" className="team-role-bind-btn" disabled={disabled}>
          {boundAgent ? (
            <AgentAvatar avatar={boundAgent.avatar} size={16} still />
          ) : harness ? (
            <HarnessTile harness={harness} size={16} />
          ) : (
            <MarkTile mark={undefined} size={16} />
          )}
          <span>
            <VisibleText
              text={
                boundAgent
                  ? `${boundAgent.name} · ${harness ? harnessName(harness) : harnessId}`
                  : harness
                    ? harnessName(harness)
                    : harnessId
              }
            />
          </span>
        </Button>
      )}
    />
  )
}

function RoleWaitMenu({
  role,
  roles,
  index,
  disabled,
  onChange,
}: {
  role: RoleDraft
  roles: readonly RoleDraft[]
  index: number
  disabled: boolean
  onChange: (after: string[] | undefined) => void
}) {
  const validIds = new Set(roles.map(item => item.id))
  const after = (role.after ?? []).filter(id => validIds.has(id) && id !== role.id)
  const labelText = after
    .flatMap(id => {
      const target = roles.find(item => item.id === id)
      return target ? [`@${target.name || '?'}`] : []
    })
    .join('、')
  const toggle = (id: string) => {
    const next = after.includes(id) ? after.filter(item => item !== id) : [...after, id]
    onChange(next.length ? next : undefined)
  }
  return (
    <Menu
      label={TEAM_COPY.waitLabel(index + 1)}
      selection
      sections={[
        {
          id: 'after',
          items: [
            { id: 'none', label: TEAM_COPY.waitNone, checked: after.length === 0, onSelect: () => onChange(undefined) },
            ...roles.flatMap((other, at) =>
              other.id === role.id
                ? []
                : [
                    {
                      id: other.id,
                      label: `${at + 1} · @${other.name || `${at + 1}`}`,
                      checked: after.includes(other.id),
                      ...(wouldCircle(roles, role.id, other.id) ? { disabledReason: TEAM_COPY.waitCircle } : {}),
                      onSelect: () => toggle(other.id),
                    },
                  ],
            ),
          ],
        },
      ]}
      trigger={props => (
        <Button
          {...props}
          size="xs"
          variant="ghost"
          className="team-task-wait"
          data-set={after.length ? '' : undefined}
          disabled={disabled}>
          <span className="team-task-chip-text">{after.length ? TEAM_COPY.afterRows(labelText) : TEAM_COPY.afterPick}</span>
        </Button>
      )}
    />
  )
}

function PresetEditor({
  draft,
  onChange,
  catalog,
  personalAgents,
  personalAgentsKnown,
  access,
  deviceId,
  computer,
  writes,
  onRefresh,
  onManageModels,
  onCancel,
  onDone,
}: {
  draft: PresetDraft
  onChange: (next: PresetDraft) => void
  catalog: HostCatalog
  personalAgents: readonly CustomAgentSummary[]
  personalAgentsKnown: boolean
  access: DeviceAccess
  deviceId: string
  computer?: string | undefined
  writes: ReturnType<typeof useTeamPresetWrites>
  onRefresh: () => void | Promise<void>
  onManageModels?: ((providerId?: string) => void) | undefined
  onCancel: () => void
  onDone: () => void
}) {
  const api = useApi()
  const saving = writes.status.state === 'saving'
  const unknown = writes.status.state === 'unknown'
  const locked = saving || unknown || !access.scopes.has('run')
  const remembered = useMemo(() => readChoice(api, deviceId), [api, deviceId])
  const place = { access }

  const updateRole = (roleId: string, patch: Partial<RoleDraft>) => {
    writes.clearError()
    onChange({
      ...draft,
      roles: draft.roles.map(role => (role.id === roleId ? { ...role, ...patch } : role)),
    })
  }

  const removeRole = (roleId: string) => {
    writes.clearError()
    onChange({
      ...draft,
      roles: draft.roles
        .filter(role => role.id !== roleId)
        .map(role => (role.after?.includes(roleId) ? { ...role, after: role.after.filter(id => id !== roleId) } : role)),
    })
  }

  const addRole = () => {
    if (draft.roles.length >= TEAM_PRESET_LIMITS.roles) return
    writes.clearError()
    const ready = autoPickHarnesses(catalog)
    const harnessId = nextHarness(draft.roles, ready, draft.lead.harnessId) ?? draft.lead.harnessId
    onChange({
      ...draft,
      roles: [
        ...draft.roles,
        {
          id: makeRoleId(),
          name: `角色${draft.roles.length + 1}`,
          duty: '',
          harnessId,
          thinking: 'medium',
          speed: 'standard',
          permissionTier: 'ask',
        },
      ],
    })
  }

  const roleNames = draft.roles.map(r => r.name.replace(/^@+/u, '').trim())
  const duplicateNames = new Set(roleNames).size !== roleNames.length
  const canSubmit =
    Boolean(draft.name.trim())
    && draft.roles.length >= 1
    && draft.roles.every(r => Boolean(r.name.replace(/^@+/u, '').trim()) && Boolean(r.harnessId))
    && !duplicateNames

  const submit = async () => {
    if ((!canSubmit && !unknown) || saving) return
    if (unknown) {
      const retried = await writes.retry()
      if (retried) onDone()
      return
    }
    const liveAgentIds = personalAgentsKnown ? new Set(personalAgents.map(a => a.id)) : undefined
    const leadPayload: TeamPresetLead =
      liveAgentIds && draft.lead.customAgentId && !liveAgentIds.has(draft.lead.customAgentId)
        ? (({ customAgentId: _removed, ...rest }) => rest)(draft.lead)
        : draft.lead
    const payload: Omit<TeamPresetCreate, 'requestId'> = {
      name: draft.name.trim(),
      ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
      splitWay: draft.splitWay,
      lead: leadPayload,
      roles: draft.roles.map(role => {
        const keepAgent = role.customAgentId && (!liveAgentIds || liveAgentIds.has(role.customAgentId))
        return {
          id: role.id,
          name: role.name.replace(/^@+/u, '').trim(),
          ...(role.duty?.trim() ? { duty: role.duty.trim() } : {}),
          ...(keepAgent ? { customAgentId: role.customAgentId } : {}),
          harnessId: role.harnessId,
          ...(role.model ? { model: role.model } : {}),
          ...(role.config?.length ? { config: role.config } : {}),
          ...(role.ownModel ? { ownModel: true as const } : {}),
          ...(role.thinking ? { thinking: role.thinking } : {}),
          ...(role.speed ? { speed: role.speed } : {}),
          ...(role.permissionTier ? { permissionTier: role.permissionTier } : {}),
          ...(role.owns?.length ? { owns: role.owns } : {}),
          ...(role.after?.length ? { after: role.after } : {}),
        }
      }),
      ...(draft.maxRunning ? { maxRunning: draft.maxRunning } : {}),
      ...(draft.acceptance.trim() ? { acceptance: draft.acceptance.trim() } : {}),
      ...(draft.notesShared ? { notesShared: true } : {}),
    }
    const saved =
      draft.editingId && draft.baseRevision !== undefined
        ? await writes.patch(draft.editingId, {
            baseRevision: draft.baseRevision,
            ...payload,
            description: payload.description ?? null,
            maxRunning: payload.maxRunning ?? null,
            acceptance: payload.acceptance ?? null,
            notesShared: draft.notesShared,
          })
        : await writes.create(payload)
    if (saved) onDone()
  }

  const leadChoice = useMemo(() => {
    const resolved = resolveRolePick(catalog, remembered, draft.lead, place, access.scopes)
    const base = memberChoice(catalog, remembered, resolved.harnessId, place)
    return base ? withPick(catalog, base, resolved.pick) : undefined
  }, [catalog, remembered, draft.lead, access])

  return (
    <form
      className="team-preset-editor"
      onSubmit={event => {
        event.preventDefault()
        void submit()
      }}>
      <SectionHeading title={draft.editingId ? COPY.editTitle(draft.name || COPY.title) : COPY.createTitle} />

      <SettingsGroup bare>
        <div className="team-preset-editor-card">
          <TextField
            label={COPY.nameLabel}
            placeholder={COPY.namePlaceholder}
            value={draft.name}
            maxLength={TEAM_PRESET_LIMITS.nameChars}
            disabled={locked}
            onChange={event => {
              writes.clearError()
              onChange({ ...draft, name: event.target.value })
            }}
          />
          <TextField
            label={COPY.descLabel}
            placeholder={COPY.descPlaceholder}
            value={draft.description}
            maxLength={TEAM_PRESET_LIMITS.descriptionChars}
            disabled={locked}
            onChange={event => {
              writes.clearError()
              onChange({ ...draft, description: event.target.value })
            }}
          />
          <div className="team-preset-way-row">
            <span className="team-preset-field-label">{COPY.wayLabel}</span>
            <SegmentedControl<TeamPresetSplitWay>
              size="xs"
              label={COPY.wayLabel}
              value={draft.splitWay}
              disabled={locked}
              options={[
                { value: 'agent', label: COPY.wayAgent },
                { value: 'manual', label: COPY.wayManual },
              ]}
              onValueChange={splitWay => onChange({ ...draft, splitWay })}
            />
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title={COPY.leadHeading} bare>
        <div className="team-preset-editor-card team-preset-lead-card">
          <div className="team-role-compute-bar">
            <RoleAgentBindingMenu
              harnessId={draft.lead.harnessId}
              customAgentId={draft.lead.customAgentId}
              catalog={catalog}
              personalAgents={personalAgents}
              disabled={locked}
              onBindAgent={agent => {
                const bound = bindPersonalAgentToRole(agent)
                onChange({
                  ...draft,
                  lead: {
                    ...draft.lead,
                    customAgentId: bound.customAgentId,
                    harnessId: bound.harnessId,
                    ...(bound.model ? { model: bound.model } : {}),
                    ...(bound.config ? { config: bound.config } : {}),
                  },
                })
              }}
              onBindHarness={harnessId => {
                const { customAgentId: _a, model: _m, config: _c, ...rest } = draft.lead
                onChange({ ...draft, lead: { ...rest, harnessId } })
              }}
            />
            {leadChoice && (
              <span className="team-agent-model">
                <DraftModelControl
                  withLevel
                  catalog={catalog}
                  choice={leadChoice}
                  access={access}
                  disabled={locked}
                  onManageModels={onManageModels}
                  onRead={() => void Promise.resolve(onRefresh())}
                  computer={computer}
                  onChoice={patch => {
                    const nextChoice = { ...leadChoice, ...patch }
                    const started = memberStart(catalog, nextChoice)
                    onChange({
                      ...draft,
                      lead: {
                        ...draft.lead,
                        ...(started.model ? { model: started.model } : { model: undefined }),
                        ...(started.config ? { config: started.config } : { config: undefined }),
                        ...(started.ownModel ? { ownModel: true as const } : { ownModel: undefined }),
                      },
                    })
                  }}
                />
              </span>
            )}
            <ValuePicker<string>
              label={COPY.thinkingLabel}
              value={draft.lead.thinking ?? 'default'}
              size="xs"
              width="sm"
              disabled={locked}
              options={[
                { value: 'default', label: PRESET_WORDS.thinkingLabels.default },
                ...TEAM_ROLE_THINKING.map(level => ({ value: level, label: PRESET_WORDS.thinkingLabels[level] })),
              ]}
              onValueChange={val => {
                const thinking = val === 'default' ? undefined : (val as TeamRoleThinking)
                const { thinking: _prev, ...rest } = draft.lead
                onChange({ ...draft, lead: { ...rest, ...(thinking ? { thinking } : {}) } })
              }}
            />
            <ValuePicker<TeamRoleSpeed>
              label={COPY.speedLabel}
              value={draft.lead.speed ?? 'standard'}
              size="xs"
              width="sm"
              disabled={locked}
              options={TEAM_ROLE_SPEEDS.map(s => ({ value: s, label: PRESET_WORDS.speedLabels[s] }))}
              onValueChange={speed => onChange({ ...draft, lead: { ...draft.lead, speed } })}
            />
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title={COPY.rolesHeading(draft.roles.length)} caption={COPY.computeNote} bare>
        <div className="team-preset-roles-stack">
          {draft.roles.map((role, index) => {
            const base = memberChoice(catalog, remembered, role.harnessId, place)
            const currentPick = {
              ...(role.model ? { model: role.model } : {}),
              ...(role.config ? { config: configRecordOf(role.config) } : {}),
            }
            const choice = base ? withPick(catalog, base, currentPick) : undefined
            const harness = findHarness(catalog, role.harnessId)
            const permView = choice ? memberPermissionView(catalog, choice, access) : undefined

            return (
              <div key={role.id} className="team-preset-role-card">
                <div className="team-preset-role-head">
                  <span className="team-task-num" aria-hidden="true">
                    {index + 1}
                  </span>
                  <label className="team-role-handle-box">
                    <span className="team-role-at" aria-hidden="true">
                      @
                    </span>
                    <input
                      type="text"
                      className="team-role-handle-input"
                      aria-label={COPY.roleHandleLabel}
                      placeholder={COPY.roleHandlePlaceholder}
                      value={role.name}
                      maxLength={TEAM_PRESET_LIMITS.roleNameChars}
                      disabled={locked}
                      onChange={event => updateRole(role.id, { name: event.target.value.replace(/^@+/u, '') })}
                    />
                  </label>
                  <OwnsPick
                    value={role.owns?.join(' ')}
                    position={index + 1}
                    locked={locked}
                    files={undefined}
                    onChange={ownsText => {
                      const parsed = ownsOf(ownsText)
                      updateRole(role.id, { owns: parsed.length ? parsed : undefined })
                    }}
                  />
                  {draft.roles.length > 1 && (
                    <RoleWaitMenu
                      role={role}
                      roles={draft.roles}
                      index={index}
                      disabled={locked}
                      onChange={after => updateRole(role.id, { after })}
                    />
                  )}
                  {draft.roles.length > 1 && (
                    <span className="team-task-end">
                      <IconButton
                        size="xs"
                        icon={CloseGlyph}
                        label={COPY.removeRole(role.name || String(index + 1))}
                        disabled={locked}
                        onClick={() => removeRole(role.id)}
                      />
                    </span>
                  )}
                </div>

                <TextAreaField
                  label={COPY.dutyLabel}
                  placeholder={COPY.dutyPlaceholder}
                  rows={2}
                  maxLength={TEAM_PRESET_LIMITS.dutyChars}
                  value={role.duty ?? ''}
                  disabled={locked}
                  onChange={event => updateRole(role.id, { duty: event.target.value })}
                />

                <div className="team-role-compute-bar">
                  <RoleAgentBindingMenu
                    harnessId={role.harnessId}
                    customAgentId={role.customAgentId}
                    catalog={catalog}
                    personalAgents={personalAgents}
                    disabled={locked}
                    onBindAgent={agent => {
                      const bound = bindPersonalAgentToRole(agent)
                      updateRole(role.id, {
                        customAgentId: bound.customAgentId,
                        harnessId: bound.harnessId,
                        model: bound.model,
                        config: bound.config,
                        ...(!role.duty?.trim() && bound.suggestedDuty ? { duty: bound.suggestedDuty } : {}),
                      })
                    }}
                    onBindHarness={harnessId => {
                      updateRole(role.id, {
                        customAgentId: undefined,
                        harnessId,
                        model: undefined,
                        config: undefined,
                      })
                    }}
                  />
                  {choice && (
                    <span className="team-agent-model">
                      <DraftModelControl
                        withLevel
                        catalog={catalog}
                        choice={choice}
                        access={access}
                        disabled={locked}
                        onManageModels={onManageModels}
                        onRead={() => void Promise.resolve(onRefresh())}
                        computer={computer}
                        onChoice={patch => {
                          const next = { ...choice, ...patch }
                          const started = memberStart(catalog, next)
                          updateRole(role.id, {
                            model: started.model,
                            config: started.config,
                            ownModel: started.ownModel,
                          })
                        }}
                      />
                    </span>
                  )}
                  <ValuePicker<string>
                    label={COPY.thinkingLabel}
                    value={role.thinking ?? 'default'}
                    size="xs"
                    width="sm"
                    disabled={locked}
                    options={[
                      { value: 'default', label: PRESET_WORDS.thinkingLabels.default },
                      ...TEAM_ROLE_THINKING.map(level => ({ value: level, label: PRESET_WORDS.thinkingLabels[level] })),
                    ]}
                    onValueChange={val => updateRole(role.id, { thinking: val === 'default' ? undefined : (val as TeamRoleThinking) })}
                  />
                  <ValuePicker<TeamRoleSpeed>
                    label={COPY.speedLabel}
                    value={role.speed ?? 'standard'}
                    size="xs"
                    width="sm"
                    disabled={locked}
                    options={TEAM_ROLE_SPEEDS.map(s => ({ value: s, label: PRESET_WORDS.speedLabels[s] }))}
                    onValueChange={speed => updateRole(role.id, { speed })}
                  />
                  <ValuePicker<string>
                    label={COPY.permissionLabel}
                    value={role.permissionTier ?? 'default'}
                    size="xs"
                    width="md"
                    disabled={locked}
                    options={[
                      { value: 'default', label: COPY.permissionDefault },
                      ...BUILTIN_MODES.map(tier => {
                        const Glyph = MODE_ICONS[TIER_ICONS[tier]]
                        return {
                          value: tier,
                          label: MODE_COPY.tierTitles[tier],
                          media: <Glyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />,
                        }
                      }),
                    ]}
                    onValueChange={val => updateRole(role.id, { permissionTier: val === 'default' ? undefined : (val as PermissionTier) })}
                  />
                  {choice && permView && (
                    <span className="team-member-permission">
                      <ComposerPermission
                        permission={{
                          view: permView,
                          onChoose: value => {
                            const optionId = permView.option?.id ?? '~mode'
                            const record = { ...configRecordOf(role.config), [optionId]: value }
                            updateRole(role.id, { config: configEntriesOf(record) })
                          },
                          ...(!locked
                            ? {
                                onOpen: () => {
                                  if (readsOnPermission(api, harness, access))
                                    readOnSelect(api, harness, () => Promise.resolve(onRefresh()))
                                },
                              }
                            : {}),
                        }}
                      />
                    </span>
                  )}
                </div>
              </div>
            )
          })}
          {draft.maxRunning !== 1 && (
            <ScopeOverlapNotice
              rows={draft.roles.map(role => ({ id: role.id, after: role.after, owns: role.owns?.join(' '), name: role.name }))}
            />
          )}
          <div>
            <Button
              size="sm"
              variant="outline"
              icon={PlusGlyph}
              disabled={locked || draft.roles.length >= TEAM_PRESET_LIMITS.roles}
              onClick={addRole}>
              {COPY.addRole}
            </Button>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title={COPY.pacingHeading} bare>
        <div className="team-preset-editor-card">
          <div className="team-preset-way-row">
            <span className="team-preset-field-label">{TEAM_COPY.maxRunning}</span>
            <ValuePicker<string>
              label={TEAM_COPY.maxRunning}
              value={String(draft.maxRunning ?? 0)}
              size="xs"
              width="md"
              disabled={locked}
              options={[0, 1, 2, 3, 4].map(count => ({
                value: String(count),
                label: count ? TEAM_COPY.maxRunningCount(count) : TEAM_COPY.maxRunningAny,
              }))}
              onValueChange={val => {
                const parsed = Number(val)
                const { maxRunning: _prev, ...rest } = draft
                onChange({ ...rest, ...(parsed > 0 ? { maxRunning: parsed } : {}) })
              }}
            />
          </div>
          <div className="team-preset-switch-row">
            <div>
              <div className="team-preset-field-label">{COPY.notesSharedLabel}</div>
              <p className="team-preset-field-hint">{COPY.notesSharedHint}</p>
            </div>
            <Switch
              checked={draft.notesShared}
              disabled={locked}
              aria-label={COPY.notesSharedLabel}
              onCheckedChange={notesShared => onChange({ ...draft, notesShared })}
            />
          </div>
          <TextAreaField
            label={COPY.acceptanceLabel}
            placeholder={COPY.acceptancePlaceholder}
            rows={2}
            maxLength={TEAM_PRESET_LIMITS.acceptanceChars}
            value={draft.acceptance}
            disabled={locked}
            onChange={event => onChange({ ...draft, acceptance: event.target.value })}
          />
        </div>
      </SettingsGroup>

      {writes.status.state === 'error' && <InlineNotice tone="error">{writes.status.reason}</InlineNotice>}
      {writes.status.state === 'unknown' && (
        <InlineNotice
          tone="warn"
          action={
            <>
              <Button size="xs" variant="ghost" onClick={writes.abandon}>
                {TEAM_COPY.giveUp}
              </Button>
              <Button size="xs" variant="outline" onClick={() => void submit()}>
                {TEAM_COPY.retry}
              </Button>
            </>
          }>
          {writes.status.reason || TEAM_COPY.unanswered}
        </InlineNotice>
      )}

      <div className="team-preset-editor-actions">
        <Button size="sm" variant="ghost" disabled={saving || unknown} onClick={onCancel}>
          {COPY.cancel}
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={!canSubmit && !unknown} loading={saving}>
          {draft.editingId ? COPY.save : COPY.create}
        </Button>
      </div>
    </form>
  )
}

export function TeamPresetsSettings({
  snapshot,
  access,
  onChanged,
  onManageModels,
}: {
  snapshot: AppSnapshot
  access: DeviceAccess
  onChanged: () => void | Promise<void>
  onManageModels?: ((providerId?: string) => void) | undefined
}) {
  useLocale()
  const catalog = snapshot.catalog
  const presets = snapshot.teamPresets ?? []
  const personalAgentsList = useMemo(() => listedAgents(snapshot), [snapshot])
  const personalAgentsKnown = personalAgentsList !== undefined
  const personalAgents = useMemo(() => personalAgentsList ?? [], [personalAgentsList])
  const liveAgentIds = useMemo(
    () => (personalAgentsKnown ? new Set(personalAgents.map(a => a.id)) : undefined),
    [personalAgentsKnown, personalAgents],
  )
  const canEdit = access.scopes.has('run')
  const [draft, setDraft] = useState<PresetDraft | null>(null)
  const writes = useTeamPresetWrites(onChanged)
  const blueprints = starterBlueprints()
  const computer = access.local ? undefined : computerName(snapshot.hostName)

  if (!catalog) return null

  const levels: SettingsLevel[] = draft
    ? [
        {
          key: draft.editingId ?? 'new-preset',
          title: draft.editingId ? COPY.editTitle(draft.name || COPY.title) : COPY.createTitle,
          onBack: () => {
            if (writes.status.state === 'saving' || writes.status.state === 'unknown') return
            writes.clearError()
            setDraft(null)
          },
          content: (
            <PresetEditor
              draft={draft}
              onChange={setDraft}
              catalog={catalog}
              personalAgents={personalAgents}
              personalAgentsKnown={personalAgentsKnown}
              access={access}
              deviceId={snapshot.device.id}
              computer={computer}
              writes={writes}
              onRefresh={onChanged}
              onManageModels={onManageModels}
              onCancel={() => {
                if (writes.status.state === 'saving' || writes.status.state === 'unknown') return
                writes.clearError()
                setDraft(null)
              }}
              onDone={() => setDraft(null)}
            />
          ),
        },
      ]
    : []

  const main = (
    <div className="team-presets-page">
      <div className="team-presets-intro">
        <p className="team-presets-lead">{COPY.subtitle}</p>
        {canEdit && (
          <Button
            size="sm"
            variant="outline"
            icon={PlusGlyph}
            disabled={presets.length >= TEAM_PRESET_LIMITS.presets}
            onClick={() => {
              writes.clearError()
              setDraft(emptyDraft(catalog))
            }}>
            {COPY.newPreset}
          </Button>
        )}
      </div>

      {!canEdit && <InlineNotice tone="neutral">{COPY.readOnly}</InlineNotice>}
      {writes.status.state === 'error' && !draft && <InlineNotice tone="error">{writes.status.reason}</InlineNotice>}

      <SettingsGroup title={COPY.savedHeading} bare>
        {presets.length === 0 ? (
          <div className="team-preset-empty">{COPY.emptySaved}</div>
        ) : (
          <div className="team-preset-cards">
            {presets.map(preset => (
              <article key={preset.id} className="team-preset-card">
                <div className="team-preset-card-head">
                  <div className="team-preset-card-title-row">
                    <h3 className="team-preset-card-title">
                      <VisibleText text={preset.name} />
                    </h3>
                    <span className="team-preset-badge">{preset.splitWay === 'agent' ? COPY.wayAgent : COPY.wayManual}</span>
                    {preset.maxRunning && (
                      <span className="team-preset-badge">
                        {TEAM_COPY.maxRunning} · {TEAM_COPY.maxRunningCount(preset.maxRunning)}
                      </span>
                    )}
                  </div>
                  {canEdit && (
                    <div className="team-preset-card-actions">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          writes.clearError()
                          setDraft(presetToDraft(preset, false, liveAgentIds))
                        }}>
                        {COPY.edit}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={presets.length >= TEAM_PRESET_LIMITS.presets}
                        onClick={() => {
                          writes.clearError()
                          setDraft(presetToDraft(preset, true, liveAgentIds))
                        }}>
                        {COPY.duplicate}
                      </Button>
                      <IconButton
                        size="xs"
                        icon={TrashGlyph}
                        label={`${COPY.deletePreset} ${preset.name}`}
                        disabled={writes.status.state === 'saving'}
                        onClick={() => void writes.remove(preset.id)}
                      />
                    </div>
                  )}
                </div>
                {preset.description && (
                  <p className="team-preset-card-desc">
                    <VisibleText text={preset.description} />
                  </p>
                )}
                <div className="team-preset-card-roles">
                  {preset.roles.map(role => {
                    const boundAgent = role.customAgentId ? personalAgents.find(a => a.id === role.customAgentId) : undefined
                    const harness = findHarness(catalog, role.harnessId)
                    const afterNames = (role.after ?? [])
                      .flatMap(depId => {
                        const dep = preset.roles.find(r => r.id === depId)
                        return dep ? [`@${dep.name}`] : []
                      })
                      .join('、')
                    return (
                      <span key={role.id} className="team-preset-role-pill">
                        {boundAgent ? (
                          <AgentAvatar avatar={boundAgent.avatar} size={14} still />
                        ) : harness ? (
                          <HarnessTile harness={harness} size={14} />
                        ) : null}
                        <strong className="team-preset-role-name">@{role.name}</strong>
                        {role.thinking && <span className="team-role-meta">{PRESET_WORDS.thinkingShort[role.thinking]}</span>}
                        {role.speed === 'fast' && <span className="team-role-meta">{PRESET_WORDS.speedShort.fast}</span>}
                        {role.permissionTier === 'plan' && <span className="team-role-meta">{MODE_COPY.tierTitles.plan}</span>}
                        {afterNames && <span className="team-role-meta">{TEAM_COPY.afterRows(afterNames)}</span>}
                      </span>
                    )
                  })}
                </div>
              </article>
            ))}
          </div>
        )}
      </SettingsGroup>

      {canEdit && (
        <SettingsGroup title={COPY.templatesHeading} bare>
          <div className="team-preset-cards">
            {blueprints.map(bp => (
              <article key={bp.id} className="team-preset-card is-template">
                <div className="team-preset-card-head">
                  <div className="team-preset-card-title-row">
                    <h3 className="team-preset-card-title">{bp.name}</h3>
                    <span className="team-preset-badge">{bp.tagline}</span>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={presets.length >= TEAM_PRESET_LIMITS.presets}
                    onClick={() => {
                      writes.clearError()
                      setDraft(blueprintToDraft(bp, catalog))
                    }}>
                    {COPY.useTemplate}
                  </Button>
                </div>
                <p className="team-preset-card-desc">{bp.description}</p>
              </article>
            ))}
          </div>
        </SettingsGroup>
      )}
    </div>
  )

  return <SettingsPages main={main} levels={levels} />
}
