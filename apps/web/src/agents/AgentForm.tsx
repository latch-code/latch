import { conflictingAgentName } from './RoleTrial.tsx'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { CustomAgent, CustomAgentList, DispatchPreferences, HostCatalog } from '@latch-code/protocol'
import {
  Button,
  Checkbox,
  CheckGlyph,
  Collapse,
  FoldHeader,
  Icon,
  SwitchRow,
  Hint,
  ICON_STROKE,
  InlineNotice,
  TextAreaField,
  TextField,
  ShieldGlyph,
  TrashGlyph,
} from '@latch-code/ui'
import { HarnessTile } from '../components/BrandTile.tsx'
import { ProjectPicker } from '../components/Pickers.tsx'
import { harnessName, sharedStoreAccounts } from '../composerChoice.ts'
import { AgentDeleteDialog } from './AgentDeleteDialog.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import type { AgentSettingsQueue } from './agentSettingsQueue.ts'
import {
  agentHarnesses,
  cleanPersona,
  type ConsultationScope,
  draftOf,
  normalizedDraft,
  patchOf,
  rebaseDraft,
  saveWaits,
  type AgentDraft,
} from './model.ts'
import { PersonaStudioFields, voiceStyleLabel } from './PersonaStudio.tsx'
import { isolationBrief, supportsDelegation } from './helpers.ts'
import type { AgentWrites, WriteState } from './useAgentWrites.ts'
import { PersonalSkills, personalSkillProblem, type SkillChatSource } from './PersonalSkills.tsx'
import { HarnessSwitch, switchTargets, type ExecutionControl } from './HarnessSwitch.tsx'
import { AgentDefaults } from './AgentDefaults.tsx'
import { DispatchPreferencesSetting, dispatchPreferenceProblem, useDispatchOptions } from './DispatchPreferencesSetting.tsx'
import { GitHubSetting } from './GitHubSetting.tsx'
import { REACH_COPY, reachCleared, reachSectionShown } from './reach.ts'
import { ReachSetting } from './ReachSetting.tsx'
import { WakeSetting } from './WakeSetting.tsx'
import { WAKE_COPY, wakeLabelProblem, wakeReadiness, withWakeLabel } from './wakes.ts'
import { changedGroups, settingsTarget, type AdvancedGroup, type GroupFacts } from './settingsGroups.ts'
import { useAutoFold } from './useAutoFold.ts'
import type { ProfileSection } from './chat.ts'
import { BudgetControl, useModelSpend } from '../settings/ModelSpend.tsx'

export const DELEGATION_COPY = defineCopy(
  {
    consultBrief: '可同时咨询多位 Agent',
    consultDetail:
      '你直接发消息时，它可以联系同一台电脑上的多位 Agent。对方使用自己的模型和接单设置。咨询和代码任务一起提出时，由你逐项确认。',
    dispatchCodeBrief: '按派活设置执行',
    dispatchCodeDetail:
      '你直接发消息时，它可以新建任务、派出团队或追问已派出的任务，派出的每个任务在自己的代码会话里做。符合已授权配置的独立工作树任务可一起执行。需要确认时，你可以逐项选择。',
  },
  {
    consultBrief: 'Consult multiple Agents',
    consultDetail:
      'When you message this Agent directly, it can contact multiple Agents on this computer. Recipients use their own models and consultation settings. You review requests that combine consultations with code tasks.',
    dispatchCodeBrief: 'Uses your dispatch settings',
    dispatchCodeDetail:
      'When you message this Agent directly, it can start tasks, send teams or follow up on its own tasks. Each dispatched task runs in its own code session. Worktree tasks with the same approved settings can run together. When asked, you can choose individual items.',
  },
)

const COPY = defineCopy(
  {
    consult: '允许主动联系其他 Agent',
    consultLegacy: '当前沿用之前授权的联系范围。扩大后，它也可以联系同一台电脑上按自身权限接单的 Agent。',
    consultUpgrade: '允许联系同一台电脑上的其他 Agent',
    consultUnavailable: '当前运行方式不支持主动联系其他 Agent。',
    receive: '允许按自身权限接单',
    receiveBrief: '默认只回复文字',
    receiveDetail: '默认只回复文字。开启后，这位 Agent 接单时可以使用自己对话中的工具和权限。',
    receiveTextExternal: '这个 Harness 以你的电脑账户运行。默认只回复文字，开启后可使用对话中允许的工具。',
    receiveExternalBrief: '无法仅回复文字，开启后可使用工具',
    receiveExternal: '这个 Harness 无法保证只回复文字。开启后，它可以接单，以你的电脑账户运行并使用对话中允许的工具。',
    dispatchCode: '允许派活',
    dispatchCodeUnavailable: '当前运行方式不支持派活。',
    webSearch: '允许使用 Latch 联网搜索与读取网页',
    webSearchBrief: '搜索词发往搜索服务',
    webSearchDetail: 'Agent 可以把搜索词发给「设置 › 模型服务」中配置的搜索服务，也可以读取公开网页的正文。结果会标记为外部资料。',
    webSearchExternal: 'Agent 可以把搜索词发给 Latch 配置的搜索服务，也可以读取公开网页的正文。Harness 自带的联网工具由它自己管理。',
    openSearchSettings: '打开搜索服务设置…',
    externalProjectRead: '允许外部消息查询项目会话',
    externalProjectReadBrief: '仅返回只读状态与摘要，不含源码与密钥',
    externalProjectReadDetail:
      '开启后，从飞书等外部消息触发这位 Agent 时，可只读查询已保存项目下的代码会话状态、分支与简短摘要；不返回源码全文、文件路径细节或敏感内容。',
    effect: '何时生效',
    effectDetail: '新的记忆从下一轮对话起生效。外部 Harness 已收到的旧内容，要清空上下文才会去掉。',
    missedCount: (count: number) => `错过 ${formatNumber(count)} 次`,
    whenSaved: '保存后生效',
    nextTurn: '保存后，从下一轮对话起生效',
    nextTurnExternal: '保存后，从下一轮对话起生效。外部 Harness 已收到的旧内容，要清空上下文才会去掉。',
    chatBusy: '当前对话正在运行，现在改的模型和对话权限不会同步过去。',
    unknown: '结果未知',
    requestId: '请求编号',
    retry: '重试同一请求',
    abandon: '放弃等待',
    conflict: '已在别处修改',
    latest: '载入最新',
    notSaved: '没有保存',
    noSkills: '没有已启用的技能',
    pluginDisabled: '插件已停用',
    nameRequired: '先填名称',
    settings: (name: string) => `${name} 的设置`,
    name: '名称',
    namePrompt: '例如：资料整理',
    duty: '它是谁、做什么',
    dutyPrompt: '一句话，例如：查资料，写成一页摘要',
    instructions: '指令',
    identity: '名字与头像',
    runtime: '运行方式',
    harness: 'Harness',
    permission: '权限',
    runsOn: (name: string) => `由 ${name} 运行`,
    fixedHarness: '可在下方「模型」中切换此 Harness 的模型。',
    reuse: '照此新建',
    reuseHint: '只带入「它是谁、做什么」。另选运行方式，原 Agent 和对话保持不变。',
    saveFirst: '请先保存或放弃当前修改。',
    fixedHarnessShared: '下方「模型」可切换模型或共用会话记录的账号。',
    boundary: (label: string, detail?: string) => (detail ? ` ${label}。${detail}` : ` ${label}`),
    budget: '本月预算',
    project: '工作位置',
    home: { label: '默认文件夹', description: '没有选项目时，在这里做' },
    advanced: '高级',
    groups: {
      style: '沟通风格',
      autostart: '自动开始',
      abilities: '协作与外部能力',
      skills: '技能与 MCP',
      bounds: '工作位置与边界',
      runtime: '电脑、通知与导出',
    } satisfies Record<AdvancedGroup, string>,
    byTime: '按时间',
    skills: '技能',
    skillsUnavailable: '这个 Harness 收不到技能',
    skillsUnavailableDetail: '技能经内置加载或技能服务送达；这个 Harness 两种都不接受，所选技能不会发送。',
    tools: '可以使用',
    toolsPending: '工具列表暂不可用',
    toolsInactive: '已保留以下限制，仅在切回内置 Harness 后生效。',
    restrict: '只收紧',
    restrictDetail: '只对内置 Harness 生效：它只能调用勾选的插件的工具，不会因此获得新的能力。',
    allPlugins: '全部已启用的插件',
    conflictDetail: '这项记录已更新，请刷新后再修改。',
    boundsSummary: {
      ownPermissions: '按自身权限接单',
      listedReach: '仅名单内',
      limitedTools: '限制工具',
    },
    delete: '删除',
    cancel: '取消',
    discard: '放弃修改',
    conflictTip: '已在别处修改，载入最新后再保存',
    save: '保存',
    autoSaveIdle: '日常选项自动保存',
    autoSaving: '正在保存…',
    autoSaved: '已自动保存',
  },
  {
    consult: 'Allow this Agent to contact other Agents',
    consultLegacy:
      'This Agent still has its previous contact permissions. Expanding them also lets it contact local Agents that accept requests with their own permissions.',
    consultUpgrade: 'Allow contacting other local Agents',
    consultUnavailable: 'The current mode or Harness does not support contacting other Agents.',
    receive: 'Accept requests with this Agent’s own permissions',
    receiveBrief: 'Text-only by default',
    receiveDetail:
      'Replies are text-only by default. Turn this on to let this Agent use the tools and permissions available in its chat when another Agent asks.',
    receiveTextExternal:
      'This Harness runs under your computer account. It replies in text by default. Turn this on to allow the tools available in its chat.',
    receiveExternalBrief: 'Cannot limit to text; allows tools when on',
    receiveExternal:
      'This Harness cannot enforce a text-only reply. Turn this on to let it accept requests, run under your computer account, and use the tools allowed in its chat.',
    dispatchCode: 'Allow dispatching work',
    dispatchCodeUnavailable: 'The current mode or Harness does not support dispatching work.',
    webSearch: 'Allow Latch web search and page reading',
    webSearchBrief: 'Terms go to the search service',
    webSearchDetail:
      'The Agent can send search terms to the service in Settings › Model services and read public web pages. Results are marked as external material.',
    webSearchExternal:
      'The Agent can send search terms to the service configured in Latch and read public web pages. The Harness manages any web tools of its own.',
    openSearchSettings: 'Open search service settings…',
    externalProjectRead: 'Allow outside messages to query project sessions',
    externalProjectReadBrief: 'Read-only status and short summaries only',
    externalProjectReadDetail:
      'When enabled, outside messages (such as Lark) can read saved project Code session statuses, branches, and short summaries without exposing source code or secrets.',
    effect: 'When changes take effect',
    effectDetail: 'New memories apply from the next turn. Clear context to remove what an external Harness already received.',
    missedCount: (count: number) => `${formatNumber(count)} missed`,
    whenSaved: 'Applies after you save',
    nextTurn: 'Applies from the next turn after you save',
    nextTurnExternal: 'Applies from the next turn after you save. Clear context to remove what this external Harness already received.',
    chatBusy: 'The chat is running. Model and chat permission changes made now won’t reach it.',
    unknown: 'Outcome unknown',
    requestId: 'Request ID',
    retry: 'Retry the same request',
    abandon: 'Stop waiting',
    conflict: 'Changed elsewhere',
    latest: 'Load latest',
    notSaved: 'Changes weren’t saved',
    noSkills: 'No enabled skills',
    pluginDisabled: 'Plugin disabled',
    nameRequired: 'Enter a name first',
    settings: (name: string) => `Settings for ${name}`,
    name: 'Name',
    namePrompt: 'For example, Research Assistant',
    duty: 'Who it is, what it does',
    dutyPrompt: 'One sentence, such as “Research a topic and write a one-page summary”',
    instructions: 'Instructions',
    identity: 'Name and avatar',
    runtime: 'Runs with',
    harness: 'Harness',
    permission: 'Permissions',
    runsOn: (name: string) => `Runs on ${name}`,
    fixedHarness: 'Use Model below to change models on this Harness.',
    reuse: 'Create one like this',
    reuseHint: 'Copy only “Who it is, what it does” and choose how it runs. The original Agent and chats stay unchanged.',
    saveFirst: 'Save or discard these edits first.',
    fixedHarnessShared: 'Use Model below to switch models or accounts that share session history.',
    boundary: (label: string, detail?: string) => (detail ? ` ${label}. ${detail}` : ` ${label}`),
    budget: 'Monthly budget',
    project: 'Work location',
    home: { label: 'Default folder', description: 'Work here when no project is selected' },
    advanced: 'Advanced',
    groups: {
      style: 'Communication style',
      autostart: 'Starts by itself',
      abilities: 'Collaboration & external capabilities',
      skills: 'Skills & MCP',
      bounds: 'Work location & limits',
      runtime: 'Computer, notifications & export',
    } satisfies Record<AdvancedGroup, string>,
    byTime: 'On a schedule',
    skills: 'Skills',
    skillsUnavailable: 'This Harness cannot receive skills',
    skillsUnavailableDetail:
      'Latch sends skills through built-in loading or the skill service. This Harness supports neither, so it won’t receive selected skills.',
    tools: 'Allowed tools',
    restrict: 'Limits tool access',
    restrictDetail:
      'This applies to the built-in Harness only. Its tool access is limited to the selected plugins and their existing capabilities.',
    toolsInactive: 'These restrictions are saved. They only apply when you switch back to the built-in Harness.',
    toolsPending: 'Tool list unavailable',
    allPlugins: 'All enabled plugins',
    conflictDetail: 'This record has changed. Load the latest version before editing it.',
    boundsSummary: {
      ownPermissions: 'Own permissions',
      listedReach: 'Allowlist only',
      limitedTools: 'Limited tools',
    },
    delete: 'Delete',
    cancel: 'Cancel',
    discard: 'Discard',
    conflictTip: 'Changed elsewhere. Load the latest version before saving.',
    save: 'Save',
    autoSaveIdle: 'Routine options auto-save',
    autoSaving: 'Saving…',
    autoSaved: 'Saved automatically',
  },
)

/** 「允许派活」, and while it is on the level it dispatches at: with 对话权限, the whole of what it may do unasked. */
function DispatchSetting({
  supported,
  on,
  open,
  disabled,
  onChange,
  children,
}: {
  supported: boolean
  on: boolean
  open: boolean
  disabled: boolean
  onChange(on: boolean): void
  children: ReactNode
}) {
  return (
    <div className="agent-switch-item agent-dispatch-item">
      <SwitchRow
        className="agent-grant-dispatch"
        title={COPY.dispatchCode}
        description={
          supported ? (
            <Hint label={DELEGATION_COPY.dispatchCodeBrief}>{DELEGATION_COPY.dispatchCodeDetail}</Hint>
          ) : (
            COPY.dispatchCodeUnavailable
          )
        }
        checked={on}
        disabled={disabled}
        onCheckedChange={onChange}
      />
      <Collapse open={open} lazy className="agent-dispatch-collapse">
        {children}
      </Collapse>
    </div>
  )
}

function ConsultationSetting({
  scope,
  supported = true,
  external = false,
  canSearchWeb,
  canReadProjectSessionsExternally,
  disabled,
  onChange,
  onSearchWebChange,
  onExternalProjectReadChange,
  onManageSearch,
}: {
  scope: ConsultationScope
  supported?: boolean
  external?: boolean
  canSearchWeb: boolean
  canReadProjectSessionsExternally: boolean
  disabled: boolean
  onChange(scope: ConsultationScope): void
  onSearchWebChange(value: boolean): void
  onExternalProjectReadChange(value: boolean): void
  onManageSearch?: () => void
}) {
  const legacy = scope === 'builtin' || scope === 'legacy-dsh'
  return (
    <>
      {(supported || scope !== 'off') && (
        <div className="agent-switch-item">
          <SwitchRow
            className="agent-grant-consult"
            title={COPY.consult}
            description={
              supported ? (
                legacy ? (
                  COPY.consultLegacy
                ) : (
                  <Hint label={DELEGATION_COPY.consultBrief}>{DELEGATION_COPY.consultDetail}</Hint>
                )
              ) : (
                COPY.consultUnavailable
              )
            }
            checked={scope !== 'off'}
            disabled={disabled}
            onCheckedChange={on => onChange(on ? 'local' : 'off')}
          />
          {supported && legacy && (
            <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => onChange('local')}>
              {COPY.consultUpgrade}
            </Button>
          )}
        </div>
      )}
      {(supported || canSearchWeb) && (
        <div className="agent-switch-item">
          <SwitchRow
            title={COPY.webSearch}
            description={<Hint label={COPY.webSearchBrief}>{external ? COPY.webSearchExternal : COPY.webSearchDetail}</Hint>}
            checked={canSearchWeb}
            disabled={disabled}
            onCheckedChange={onSearchWebChange}
          />
          {canSearchWeb && onManageSearch && (
            <Button type="button" size="xs" variant="ghost" onClick={onManageSearch}>
              {COPY.openSearchSettings}
            </Button>
          )}
        </div>
      )}
      {(supported || canReadProjectSessionsExternally) && (
        <div className="agent-switch-item">
          <SwitchRow
            title={COPY.externalProjectRead}
            description={<Hint label={COPY.externalProjectReadBrief}>{COPY.externalProjectReadDetail}</Hint>}
            checked={canReadProjectSessionsExternally}
            disabled={disabled}
            onCheckedChange={onExternalProjectReadChange}
          />
        </div>
      )}
    </>
  )
}

/** When a new memory reaches the Agent's sessions, behind ⓘ. In 设置 each field that waits says so under itself. */
export function TakesEffect({ label = COPY.effect }: { label?: string }) {
  return (
    <Hint label={label} lead={false} className="agent-effect">
      {COPY.effectDetail}
    </Hint>
  )
}

/** A write's state under its form: saving, refused, changed meanwhile, or unknown with a retry of the same request. */
export function WriteNotice({
  state,
  onRetry,
  onReload,
  onAbandon,
  stacked = false,
}: {
  state: WriteState | null
  onRetry: () => void
  onReload?: () => void
  onAbandon?: () => void
  /** In a narrow editor the recovery actions replace the ordinary save row. */
  stacked?: boolean
}) {
  if (!state || !('kind' in state)) return null
  if (state.kind === 'unknown' && stacked)
    return (
      <div className="agent-write-recovery" data-lock="">
        <InlineNotice tone="warn" title={COPY.unknown}>
          <span>{state.message}</span>
          {state.write.body.requestId && (
            <details>
              <summary>{COPY.requestId}</summary>
              <span className="agent-request-id">{state.write.body.requestId}</span>
            </details>
          )}
        </InlineNotice>
        <div className="agent-form-actions">
          {onAbandon && (
            <Button variant="ghost" onClick={onAbandon}>
              {COPY.abandon}
            </Button>
          )}
          {!state.unreplayable && (
            <Button variant="outline" onClick={onRetry}>
              {COPY.retry}
            </Button>
          )}
        </div>
      </div>
    )
  if (state.kind === 'unknown')
    return (
      <InlineNotice
        tone="warn"
        title={COPY.unknown}
        action={state.unreplayable ? undefined : <Button onClick={onRetry}>{COPY.retry}</Button>}
        {...(onAbandon ? { onClose: onAbandon, closeLabel: COPY.abandon } : {})}>
        <span>{state.message}</span> <span className="agent-request-id">{state.write.body.requestId}</span>
      </InlineNotice>
    )
  if (state.kind === 'conflict')
    return (
      <InlineNotice tone="warn" title={COPY.conflict} action={onReload ? <Button onClick={onReload}>{COPY.latest}</Button> : undefined}>
        {state.message}
      </InlineNotice>
    )
  return (
    <InlineNotice tone="error" title={COPY.notSaved}>
      {state.message}
    </InlineNotice>
  )
}

function Section({
  title,
  children,
  aside,
  level = 3,
  primary = false,
}: {
  title: string
  children: ReactNode
  aside?: ReactNode
  /** 4 inside a group of 「高级」, whose own name is above it. */
  level?: 3 | 4
  /** One of the four groups of 设置's first screen. */
  primary?: boolean
}) {
  const Heading = level === 4 ? 'h4' : 'h3'
  return (
    <section className="agent-form-section" data-primary={primary ? '' : undefined}>
      <header>
        <Heading>{title}</Heading>
        {aside}
      </header>
      {children}
    </section>
  )
}

/**
 * One folded group of 「高级」. It opens by itself while something in it differs from what a new Agent starts with, stays
 * open while something in it keeps the form from saving, and opens again for a link to a setting inside.
 */
function Group({
  id,
  changed,
  problem = false,
  visit,
  meta,
  children,
}: {
  id: AdvancedGroup
  changed: ReadonlySet<AdvancedGroup>
  problem?: boolean
  /** The group a link leads into, and a key that is new for each link. */
  visit: { group?: AdvancedGroup | undefined; key: string }
  /** While shut: what is set in it, in a few words. */
  meta?: ReactNode
  children: ReactNode
}) {
  const asked = visit.group === id ? visit.key : undefined
  const [wanted, setOpen] = useAutoFold(changed.has(id), asked)
  const open = wanted || problem
  return (
    <div className="helper-fold agent-settings-group" data-settings-group={id}>
      <FoldHeader open={open} onOpenChange={setOpen} meta={!open && meta ? meta : undefined}>
        {COPY.groups[id]}
      </FoldHeader>
      {/* A link scrolls to a row inside, so the group must have its full height at once. */}
      <Collapse open={open} immediate={asked !== undefined} onReveal={() => setOpen(true)}>
        <div className="helper-more-stack">{children}</div>
      </Collapse>
    </div>
  )
}

/** 技能: the enabled skills to load. */
function SkillChoice({
  catalog,
  value,
  onChange,
  disabled,
}: {
  catalog: HostCatalog
  value: string[]
  onChange: (value: string[]) => void
  disabled: boolean
}) {
  const skills = catalog.skills ?? []
  // A chosen skill whose plugin is off now is kept, and said to be off.
  const missing = value.filter(id => !skills.some(skill => skill.id === id))
  if (!skills.length && !missing.length) return <p className="agent-form-empty">{COPY.noSkills}</p>
  return (
    <div className="agent-checks-card">
      {skills.map(skill => {
        const plugin = skill.pluginName?.trim()
        const distinct = plugin && plugin.toLowerCase() !== skill.name.trim().toLowerCase() ? plugin : undefined
        return (
          <div key={skill.id} className="agent-check-row">
            <Checkbox
              label={skill.name}
              description={distinct}
              checked={value.includes(skill.id)}
              disabled={disabled}
              onChange={event => {
                onChange(event.target.checked ? [...value, skill.id] : value.filter(id => id !== skill.id))
              }}
            />
          </div>
        )
      })}
      {missing.map(id => (
        <div key={id} className="agent-check-row">
          <Checkbox
            label={id}
            description={COPY.pluginDisabled}
            checked
            disabled={disabled}
            onChange={() => {
              onChange(value.filter(item => item !== id))
            }}
          />
        </div>
      ))}
    </div>
  )
}

export function AgentCapabilities({
  catalog,
  acceptsSkills,
  builtIn,
  plugins,
  skills,
  tools,
  disabled,
  onSkills,
  personalSkills,
  onTools,
}: {
  catalog: HostCatalog
  acceptsSkills: boolean
  builtIn: boolean
  plugins: CustomAgentList['plugins'] | undefined
  skills: string[]
  tools: string[] | undefined
  disabled: boolean
  onSkills: (skills: string[]) => void
  personalSkills?: ReactNode
  onTools: (tools: string[] | undefined) => void
}) {
  const toolPlugins = plugins?.filter(plugin => plugin.capabilities.some(item => item.startsWith('tool:'))) ?? []
  return (
    <>
      <Section
        title={COPY.skills}
        aside={!acceptsSkills ? <Hint label={COPY.skillsUnavailable}>{COPY.skillsUnavailableDetail}</Hint> : undefined}>
        <SkillChoice catalog={catalog} value={skills} disabled={disabled} onChange={onSkills} />
        {acceptsSkills && personalSkills}
      </Section>
      {builtIn && (
        <Section
          title={COPY.tools}
          aside={
            <Hint label={COPY.restrict} lead={<ShieldGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
              {COPY.restrictDetail}
            </Hint>
          }>
          {plugins === undefined ? (
            <p className="agent-form-empty">{COPY.toolsPending}</p>
          ) : (
            <div className="agent-checks-card">
              <div className="agent-check-row">
                <Checkbox
                  label={COPY.allPlugins}
                  checked={tools === undefined}
                  disabled={disabled}
                  onChange={event => {
                    onTools(event.target.checked ? undefined : toolPlugins.map(plugin => plugin.id))
                  }}
                />
              </div>
              {toolPlugins.map(plugin => (
                <div key={plugin.id} className="agent-check-row">
                  <Checkbox
                    label={plugin.name}
                    checked={tools === undefined || tools.includes(plugin.id)}
                    disabled={disabled || tools === undefined}
                    onChange={event => {
                      const current = tools ?? []
                      onTools(event.target.checked ? [...current, plugin.id] : current.filter(id => id !== plugin.id))
                    }}
                  />
                </div>
              ))}
            </div>
          )}
        </Section>
      )}
    </>
  )
}

const MANUAL_FIELDS = new Set<keyof AgentDraft>(['name', 'description', 'persona', 'instructions', 'ownSkills'])

/**
 * Edit one of 我的 Agent: discrete switches, pickers, checkboxes and radios commit immediately through `settingsQueue`
 * with optimistic UI and revision chaining, while text fields (名称, 职责, 指令, 专属技能, label text) stay in a local
 * draft and save explicitly via 保存.
 */
export function AgentForm({
  catalog,
  access,
  settingsQueue,
  execution,
  plugins,
  writes,
  disabled,
  onDeleted,
  onCancel,
  onReload,
  onManageProviders,
  onOptionsRead,
  onReuseRole,
  projectless = false,
  rooms,
  peers = [],
  chatSource,
  avatar,
  target,
  nonce = 0,
  facts,
  chatBusy = false,
  schedules,
  moreSkills,
  runtime,
}: {
  catalog: HostCatalog
  access: DeviceAccess
  /** Shared optimistic revision-chained write queue covering all Agent settings controls. */
  settingsQueue: AgentSettingsQueue
  execution: ExecutionControl
  /** A kept 通用: the Host keeps its chat out of projects, so there is no default project to choose. */
  projectless?: boolean
  /** Joined non-archived room titles for the live `身份.md` preview. */
  rooms?: readonly string[] | undefined
  peers?: readonly { id: string; name: string; workComputer?: unknown }[]
  chatSource?: SkillChatSource | undefined
  plugins: CustomAgentList['plugins']
  /** Used only for the delete confirmation dialog. */
  writes: AgentWrites
  /** Offline, read-only device, or held by an uncertain write. */
  disabled: boolean
  /** After the deletion; `notice` when its folder stayed where it was. */
  onDeleted?: (notice?: string) => void
  onCancel?: () => void
  onReload?: () => void
  onManageProviders?: (providerId?: string) => void
  onOptionsRead?: () => void | Promise<void>
  onReuseRole?: () => void
  /** The face, which saves at once when another is picked. */
  avatar?: ReactNode
  /** The setting a link asked for, and a number that changes each time one does. */
  target?: ProfileSection | undefined
  nonce?: number
  /** What the groups hold beside the definition, for which of them open by themselves. */
  facts: Omit<GroupFacts, 'harness' | 'budget'>
  /** The Agent's own chat is running, so a change of model or permission cannot follow into it. */
  chatBusy?: boolean
  /** 「自动开始」 › 「按时间」: how many tasks are scheduled and the way to them. Absent where it cannot have any. */
  schedules?: ReactNode
  /** Skill sources saved on their own (project skills, MCP), after the Agent's skills. */
  moreSkills?: ReactNode
  /** The computer, its notifications and the export. */
  runtime?: ReactNode
}) {
  const agent = settingsQueue.effectiveAgent
  const serverAgent = settingsQueue.serverAgent
  const effectiveBase = useMemo(() => draftOf(agent), [agent])
  const serverBase = useMemo(() => draftOf(serverAgent), [serverAgent])
  // The Agent's monthly budget is kept beside its definition, not in it: it saves on its own and needs no 保存 here.
  const spending = useModelSpend(catalog.features?.modelUsage === true, agent.id)
  const [manualDraft, setManualDraft] = useState<AgentDraft>(serverBase)
  const [wakeLabelDraft, setWakeLabelDraft] = useState<string | undefined>()
  const [pendingReach, setPendingReach] = useState<{ value: string[] | undefined } | undefined>()
  const [pendingDispatch, setPendingDispatch] = useState<DispatchPreferences | undefined>()
  const [copied, setCopied] = useState<{ source: string; ids: string[] }>()
  // Discard unsaved excerpts before rendering or saving under another chat or permission window.
  if (copied && copied.source !== chatSource?.key) {
    setCopied(undefined)
    setManualDraft(current => ({
      ...current,
      ownSkills:
        current.ownSkills?.filter(skill => !copied.ids.includes(skill.id) || serverBase.ownSkills?.some(saved => saved.id === skill.id))
        ?? [],
    }))
  }
  const [deleting, setDeleting] = useState(false)
  const [choosingHarness, setChoosingHarness] = useState(false)
  // 「去添加仓库」 in one group opens another; a link from outside does the same through `target`.
  const [ownVisit, setOwnVisit] = useState<{ after: number; count: number }>({ after: nonce, count: 0 })
  const form = useRef<HTMLFormElement>(null)
  // A new server revision (an auto-save, a new avatar, an edit elsewhere) keeps unsaved text/skill edits laid over the
  // new definition; only a manual field changed both here and elsewhere flags a conflict.
  const serverRevision = serverAgent.revision
  const shownServer = useRef(serverBase)
  const [conflicts, setConflicts] = useState<Array<keyof AgentDraft>>([])
  const elsewhere = conflicts.length > 0
  useEffect(() => {
    const previous = shownServer.current
    shownServer.current = serverBase
    if (previous === serverBase) return
    setManualDraft(current => {
      const rebased = rebaseDraft(previous, serverBase, current)
      const manualConflicts = rebased.conflicts.filter(field => MANUAL_FIELDS.has(field))
      if (manualConflicts.length) setConflicts(known => [...new Set([...known, ...manualConflicts])])
      return rebased.draft
    })
  }, [serverRevision])

  const draft = useMemo<AgentDraft>(() => {
    const persona = cleanPersona(manualDraft.persona)
    const { persona: _effectivePersona, ...baseWithoutPersona } = effectiveBase
    const merged: AgentDraft = {
      ...baseWithoutPersona,
      name: manualDraft.name,
      description: manualDraft.description,
      ...(persona ? { persona } : {}),
      instructions: manualDraft.instructions,
      ownSkills: manualDraft.ownSkills ?? [],
    }
    if (wakeLabelDraft !== undefined && merged.wakeOn?.issueLabel !== undefined) {
      merged.wakeOn = withWakeLabel(merged.wakeOn, wakeLabelDraft)
    }
    if (pendingReach) {
      if (pendingReach.value === undefined) delete merged.reach
      else merged.reach = pendingReach.value
    }
    if (pendingDispatch !== undefined) {
      merged.dispatchPreferences = pendingDispatch
    }
    return merged
  }, [effectiveBase, manualDraft, wakeLabelDraft, pendingReach, pendingDispatch])

  const harness = catalog.harnesses.find(item => item.id === draft.harnessId)
  const canSwitchSharedAccount = sharedStoreAccounts(catalog, harness, draft.defaultProjectId ?? 'default').length > 1
  const canReuse =
    onReuseRole
    && !projectless
    && !agent.workComputer
    && !!serverAgent.description?.trim()
    && access.scopes.has('run')
    && access.scopes.has('view')
    && agentHarnesses(catalog).some(other => other.id !== agent.harnessId)
  const canInitiateConsultation = supportsDelegation(draft.mode, draft.harnessId, harness?.skills)
  const showDispatch = !!(
    catalog.features?.agentMentions
    && !agent.workComputer
    && canInitiateConsultation
    && draft.canDispatchCode
    && access.scopes.has('run')
    && access.scopes.has('view')
  )
  const dispatchOptions = useDispatchOptions(showDispatch, access)
  // Manual baseline matches `effectiveBase` on instant fields and `serverBase` on manual fields so instant auto-saves
  // never pollute `manualChanges`, while an in-flight manual submit stays reflected on the primary Save button until settled.
  const manualBase = useMemo<AgentDraft>(() => {
    const { persona: _effectivePersona, ...baseWithoutPersona } = effectiveBase
    return {
      ...baseWithoutPersona,
      name: serverBase.name,
      description: serverBase.description,
      ...(serverBase.persona ? { persona: serverBase.persona } : {}),
      instructions: serverBase.instructions,
      ownSkills: serverBase.ownSkills ?? [],
      ...(wakeLabelDraft !== undefined && serverBase.wakeOn ? { wakeOn: serverBase.wakeOn } : {}),
      ...(pendingReach ? (serverBase.reach ? { reach: serverBase.reach } : { reach: undefined }) : {}),
      ...(pendingDispatch !== undefined
        ? serverBase.dispatchPreferences
          ? { dispatchPreferences: serverBase.dispatchPreferences }
          : { dispatchPreferences: undefined }
        : {}),
    }
  }, [effectiveBase, serverBase, wakeLabelDraft, pendingReach, pendingDispatch])
  const normalized = normalizedDraft(catalog, draft)
  const manualChanges = patchOf(manualBase, normalized)
  // An unavailable dispatch profile must not prevent an unrelated edit or switching dispatch off.
  const dispatchProblem =
    showDispatch && (manualChanges.canDispatchCode || manualChanges.dispatchPreferences)
      ? dispatchPreferenceProblem(dispatchOptions.catalog, draft.dispatchPreferences)
      : undefined
  const wakesEnabled = !agent.workComputer && catalog.features?.agentWakes === true
  const wakeProblem = wakesEnabled ? wakeLabelProblem(draft) : undefined
  const nameConflict =
    !agent.workComputer && draft.name.trim() !== serverBase.name ? conflictingAgentName(draft.name, peers, agent.id) : undefined
  const problem = draft.name.trim()
    ? (nameConflict ?? personalSkillProblem(draft.ownSkills ?? []) ?? dispatchProblem ?? wakeProblem)
    : COPY.nameRequired
  const changed = Object.keys(manualChanges).length > 0
  // Only offline, read-only, or an uncertain (`unknown`) write locks controls; normal saves never dim or block siblings.
  const locked = disabled || settingsQueue.held

  const updateManual = (patch: Partial<AgentDraft>) => {
    setManualDraft(previous => ({ ...previous, ...patch }))
  }
  const commitInstant = (next: AgentDraft) => {
    if (locked) return
    const patch = patchOf(effectiveBase, normalizedDraft(catalog, next))
    if (Object.keys(patch).length > 0) void settingsQueue.enqueue(patch)
  }
  const discardManual = () => {
    setManualDraft(serverBase)
    setConflicts([])
    setCopied(undefined)
    setWakeLabelDraft(undefined)
    setPendingReach(undefined)
    setPendingDispatch(undefined)
    settingsQueue.clearNotice()
  }
  const save = async () => {
    if (problem || locked || saveWaits(conflicts) || !changed) return
    const saved = await settingsQueue.commitManual(manualChanges)
    if (saved) {
      setConflicts([])
      setCopied(undefined)
      setWakeLabelDraft(undefined)
      setPendingReach(undefined)
      setPendingDispatch(undefined)
    }
  }
  const retry = async () => {
    const saved = await settingsQueue.retry()
    if (saved) {
      setConflicts([])
      setCopied(undefined)
      setWakeLabelDraft(undefined)
      setPendingReach(undefined)
      setPendingDispatch(undefined)
    }
  }
  const canSwitch =
    catalog.features?.agentHarnessSwitch
    && !agent.workComputer
    && access.scopes.has('run')
    && access.scopes.has('view')
    && switchTargets(catalog, effectiveBase).length > 0
  const defaults = {
    catalog,
    draft: effectiveBase,
    access,
    disabled: locked,
    onDraft: commitInstant,
    ...(onOptionsRead ? { onRead: onOptionsRead } : {}),
    ...(onManageProviders ? { onManage: onManageProviders } : {}),
  }
  const reuse = canReuse && (
    <Button
      size="xs"
      variant="outline"
      disabled={locked || changed || settingsQueue.syncing}
      title={changed ? COPY.saveFirst : COPY.reuseHint}
      onClick={onReuseRole}>
      {COPY.reuse}
    </Button>
  )
  const isolation = harness ? isolationBrief(harness) : undefined
  const builtIn = harness?.agentContext === 'private'
  const textOnlyReceive = harness?.textOnlyConsultations === true
  const externalHarness = harness?.level === 'L3'
  const receiveDetail = textOnlyReceive ? (
    <Hint label={COPY.receiveBrief}>{externalHarness ? COPY.receiveTextExternal : COPY.receiveDetail}</Hint>
  ) : (
    <Hint label={COPY.receiveExternalBrief}>{COPY.receiveExternal}</Hint>
  )
  const toolPlugins = plugins?.filter(plugin => plugin.capabilities.some(item => item.startsWith('tool:'))) ?? []
  const projectLabel = draft.defaultProjectId
    ? catalog.workspaces.find(workspace => workspace.id === draft.defaultProjectId)?.name
    : undefined
  const showReach = reachSectionShown(catalog.features, agent)
  const boundsSummary = [
    projectLabel,
    draft.useOwnPermissionsForConsultations ? COPY.boundsSummary.ownPermissions : undefined,
    showReach && draft.reach !== undefined ? COPY.boundsSummary.listedReach : undefined,
    builtIn && draft.tools !== undefined ? COPY.boundsSummary.limitedTools : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
  const budget = spending.spend?.budgets.some(item => item.scope === 'agent' && item.id === agent.id) === true
  const changedIn = changedGroups(agent, draft, { ...facts, harness, budget })
  const visit =
    ownVisit.count > 0 && ownVisit.after === nonce
      ? { group: 'abilities' as const, key: `${nonce}:${ownVisit.count}` }
      : { group: settingsTarget(target, effectiveBase)?.group, key: `${nonce}` }
  const findRepos = () => {
    setOwnVisit(last => ({ after: nonce, count: last.after === nonce ? last.count + 1 : 1 }))
    requestAnimationFrame(() => {
      const github = form.current?.querySelector<HTMLElement>('.agent-github')
      github?.scrollIntoView({ block: 'center' })
      github?.querySelector<HTMLElement>('.agent-github-add input:enabled')?.focus({ preventScroll: true })
    })
  }
  const instructionsHint = externalHarness ? COPY.nextTurnExternal : COPY.nextTurn
  return (
    <form
      ref={form}
      className="agent-form"
      aria-label={COPY.settings(agent.name)}
      onSubmit={event => {
        event.preventDefault()
        void save()
      }}>
      <div className="agent-form-body">
        <Section primary title={COPY.identity}>
          <div className="agent-form-who">
            {avatar}
            <div className="agent-form-name">
              <TextField
                label={COPY.name}
                value={draft.name}
                maxLength={80}
                placeholder={COPY.namePrompt}
                hint={COPY.whenSaved}
                disabled={locked}
                onChange={event => {
                  updateManual({ name: event.target.value })
                }}
              />
              {nameConflict && (
                <p className="collab-warn" role="alert">
                  {nameConflict}
                </p>
              )}
            </div>
          </div>
        </Section>

        <Section primary title={COPY.duty}>
          <div className="agent-form-identity">
            <TextField
              className="agent-form-duty"
              label={<span className="sr-only">{COPY.duty}</span>}
              value={draft.description}
              maxLength={200}
              placeholder={COPY.dutyPrompt}
              hint={COPY.whenSaved}
              disabled={locked}
              onChange={event => {
                updateManual({ description: event.target.value.replaceAll('\n', ' ') })
              }}
            />
            <TextAreaField
              label={COPY.instructions}
              value={draft.instructions}
              rows={4}
              maxLength={32_000}
              hint={instructionsHint}
              disabled={locked}
              onChange={event => {
                updateManual({ instructions: event.target.value })
              }}
            />
          </div>
        </Section>

        <Section primary title={COPY.runtime}>
          {canSwitch ? (
            <HarnessSwitch
              {...defaults}
              {...execution}
              owner={agent.id}
              revision={serverRevision}
              changed={changed}
              syncing={settingsQueue.syncing}
              onChoosing={setChoosingHarness}>
              {reuse}
            </HarnessSwitch>
          ) : (
            <dl className="agent-facts is-controls">
              <dt>{COPY.harness}</dt>
              <dd>
                <Hint
                  label={COPY.runsOn(harness ? harnessName(harness) : draft.harnessId)}
                  lead={harness ? <HarnessTile harness={harness} size={14} /> : undefined}>
                  {canSwitchSharedAccount ? COPY.fixedHarnessShared : COPY.fixedHarness}
                  {isolation ? COPY.boundary(isolation.label, isolation.detail) : ''}
                </Hint>
                {reuse}
              </dd>
              <AgentDefaults {...defaults} part="model" />
            </dl>
          )}
          {chatBusy && !choosingHarness && (
            <p className="agent-form-empty" role="status">
              {COPY.chatBusy}
            </p>
          )}
          <WriteNotice
            state={execution.writes.state}
            onRetry={() => {
              void execution.writes.retry<CustomAgent>().then(saved => {
                if (saved && execution.writes.state?.write.key === 'switchHarness') execution.onSaved(saved)
              })
            }}
            onAbandon={() => void execution.writes.abandonPending()}
            {...(onReload ? { onReload } : {})}
            stacked
          />
        </Section>

        <Section primary title={COPY.permission}>
          {!choosingHarness && (
            <dl className="agent-facts is-controls">
              <AgentDefaults {...defaults} part="permission" />
            </dl>
          )}
          {!agent.workComputer && catalog.features?.agentMentions && (canInitiateConsultation || draft.canDispatchCode) && (
            <div className="agent-switch-card">
              <DispatchSetting
                supported={canInitiateConsultation}
                on={!!draft.canDispatchCode}
                open={showDispatch}
                disabled={locked}
                onChange={value => {
                  setPendingDispatch(undefined)
                  commitInstant({ ...effectiveBase, canDispatchCode: value })
                }}>
                <DispatchPreferencesSetting
                  value={draft.dispatchPreferences}
                  options={dispatchOptions}
                  disabled={locked}
                  onChange={dispatchPreferences => {
                    const prob = dispatchPreferenceProblem(dispatchOptions.catalog, dispatchPreferences)
                    if (prob) {
                      setPendingDispatch(dispatchPreferences)
                    } else {
                      setPendingDispatch(undefined)
                      commitInstant({ ...effectiveBase, dispatchPreferences })
                    }
                  }}
                />
              </DispatchSetting>
            </div>
          )}
        </Section>

        <div className="agent-form-advanced">
          <h3>{COPY.advanced}</h3>
          {!projectless && !agent.workComputer && (
            <Group
              id="style"
              changed={changedIn}
              visit={visit}
              meta={changedIn.has('style') ? voiceStyleLabel(draft.persona?.style ?? 'colleague') : undefined}>
              <p className="agent-form-empty">{instructionsHint}</p>
              <PersonaStudioFields
                trialAvatar={catalog.features?.agentPersona ? (agent.avatar ?? 'unknown') : undefined}
                trialAccess={{
                  project: catalog.workspaces.find(p => p.id === draft.defaultProjectId)?.name,
                  dispatch: canInitiateConsultation && draft.canDispatchCode ? (draft.dispatchPreferences?.mode ?? 'smart') : undefined,
                  consult:
                    !canInitiateConsultation || !draft.consultation || draft.consultation === 'off'
                      ? 'off'
                      : draft.consultation === 'local'
                        ? 'local'
                        : 'limited',
                  external: !!draft.canReadProjectSessionsExternally,
                }}
                name={draft.name}
                description={draft.description}
                persona={draft.persona}
                instructions={draft.instructions}
                rooms={rooms}
                disabled={locked}
                onChange={persona => {
                  setManualDraft(previous => {
                    const { persona: _prev, ...rest } = previous
                    return persona ? { ...rest, persona } : rest
                  })
                }}
              />
            </Group>
          )}

          {!agent.workComputer && (schedules || wakesEnabled) && (
            <Group id="autostart" changed={changedIn} visit={visit} problem={wakeProblem !== undefined}>
              {schedules && (
                <Section level={4} title={COPY.byTime}>
                  {schedules}
                </Section>
              )}
              {wakesEnabled && (
                <Section level={4} title={WAKE_COPY.title} aside={<Hint label={WAKE_COPY.limitsBrief}>{WAKE_COPY.limitsDetail}</Hint>}>
                  <WakeSetting
                    agentId={agent.id}
                    draft={draft}
                    disabled={locked}
                    onChange={wakeOn => {
                      setWakeLabelDraft(undefined)
                      const { wakeOn: _prevWake, ...rest } = effectiveBase
                      commitInstant(wakeOn ? { ...rest, wakeOn } : rest)
                    }}
                    onLabelChange={label => setWakeLabelDraft(label)}
                    onTurnOnGitHub={() => commitInstant({ ...effectiveBase, canUseGitHub: true })}
                    onAddRepo={findRepos}
                  />
                </Section>
              )}
            </Group>
          )}

          {!agent.workComputer && (
            <Group id="abilities" changed={changedIn} visit={visit}>
              <div className="agent-switch-card">
                {catalog.features?.agentMentions && (
                  <ConsultationSetting
                    supported={canInitiateConsultation}
                    scope={draft.consultation ?? 'off'}
                    external={externalHarness}
                    canSearchWeb={!!draft.canSearchWeb}
                    canReadProjectSessionsExternally={!!draft.canReadProjectSessionsExternally}
                    onSearchWebChange={value => commitInstant({ ...effectiveBase, canSearchWeb: value })}
                    onExternalProjectReadChange={value => commitInstant({ ...effectiveBase, canReadProjectSessionsExternally: value })}
                    {...(onManageProviders ? { onManageSearch: onManageProviders } : {})}
                    disabled={locked}
                    onChange={scope => commitInstant({ ...effectiveBase, consultation: scope })}
                  />
                )}
                <GitHubSetting
                  wakeSetup={wakesEnabled && wakeReadiness(draft) !== 'ready'}
                  on={!!draft.canUseGitHub}
                  repos={draft.githubRepos ?? []}
                  disabled={locked}
                  onChange={value => {
                    if (!value) setWakeLabelDraft(undefined)
                    commitInstant({ ...effectiveBase, canUseGitHub: value })
                  }}
                  onReposChange={githubRepos => {
                    if (githubRepos.length === 0) setWakeLabelDraft(undefined)
                    commitInstant({ ...effectiveBase, githubRepos })
                  }}
                />
              </div>
            </Group>
          )}

          <Group id="skills" changed={changedIn} visit={visit} problem={personalSkillProblem(draft.ownSkills ?? []) !== undefined}>
            <Section
              level={4}
              title={COPY.skills}
              aside={!harness?.skills ? <Hint label={COPY.skillsUnavailable}>{COPY.skillsUnavailableDetail}</Hint> : undefined}>
              <SkillChoice
                catalog={catalog}
                value={draft.skills}
                disabled={locked}
                onChange={skills => commitInstant({ ...effectiveBase, skills })}
              />
              {Boolean(harness?.skills) && !agent.workComputer && (
                <PersonalSkills
                  key={agent.id}
                  skills={draft.ownSkills ?? []}
                  disabled={locked}
                  chatSource={chatSource}
                  copiedReplies={copied?.ids}
                  onCopyReply={id => {
                    if (chatSource) setCopied(known => ({ source: chatSource.key, ids: [...(known?.ids ?? []), id] }))
                  }}
                  onChange={ownSkills => updateManual({ ownSkills })}
                />
              )}
            </Section>
            {moreSkills}
          </Group>

          <Group
            id="bounds"
            changed={changedIn}
            visit={visit}
            meta={boundsSummary ? <span aria-hidden="true">{boundsSummary}</span> : undefined}>
            {(!projectless || catalog.features?.modelUsage) && (
              <dl className="agent-facts is-controls">
                {!projectless && (
                  <>
                    <dt>{COPY.project}</dt>
                    <dd>
                      <ProjectPicker
                        catalog={catalog}
                        defaultLocation={COPY.home}
                        harness={harness}
                        access={access}
                        value={draft.defaultProjectId ?? 'default'}
                        disabled={locked}
                        onChange={id => {
                          const { defaultProjectId: _project, ...rest } = effectiveBase
                          commitInstant(id === 'default' ? rest : { ...rest, defaultProjectId: id })
                        }}
                      />
                    </dd>
                  </>
                )}
                {catalog.features?.modelUsage && (
                  <>
                    <dt>{COPY.budget}</dt>
                    <dd>
                      <BudgetControl
                        scope="agent"
                        id={agent.id}
                        spend={spending.spend}
                        admin={access.admin}
                        disabled={disabled}
                        onChanged={spending.reload}
                      />
                    </dd>
                  </>
                )}
              </dl>
            )}
            {!agent.workComputer && catalog.features?.agentMentions && (
              <div className="agent-switch-card">
                <SwitchRow
                  title={COPY.receive}
                  description={receiveDetail}
                  checked={!!draft.useOwnPermissionsForConsultations}
                  disabled={locked}
                  onCheckedChange={value => commitInstant({ ...effectiveBase, useOwnPermissionsForConsultations: value })}
                />
              </div>
            )}
            {showReach && (
              <Section level={4} title={REACH_COPY.title} aside={<Hint label={REACH_COPY.scope}>{REACH_COPY.scopeDetail}</Hint>}>
                <ReachSetting
                  agentId={agent.id}
                  saved={agent.reach?.people}
                  value={draft.reach}
                  disabled={locked}
                  onChange={reach => {
                    if (reachCleared(agent.reach?.people, reach) > 0) {
                      setPendingReach({ value: reach })
                      return
                    }
                    setPendingReach(undefined)
                    const { reach: _reach, ...rest } = effectiveBase
                    commitInstant(reach ? { ...rest, reach } : rest)
                  }}
                />
              </Section>
            )}
            {(builtIn || draft.tools !== undefined) && (
              <Section
                level={4}
                title={COPY.tools}
                aside={
                  <Hint label={COPY.restrict} lead={<ShieldGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
                    {COPY.restrictDetail}
                  </Hint>
                }>
                {!builtIn && <p className="agent-form-empty">{COPY.toolsInactive}</p>}
                {plugins === undefined ? (
                  <p className="agent-form-empty">{COPY.toolsPending}</p>
                ) : (
                  <div className="agent-checks-card">
                    <div className="agent-check-row">
                      <Checkbox
                        label={COPY.allPlugins}
                        checked={draft.tools === undefined}
                        disabled={locked || !builtIn}
                        onChange={event => {
                          const { tools: _previous, ...rest } = effectiveBase
                          commitInstant(event.target.checked ? rest : { ...rest, tools: toolPlugins.map(plugin => plugin.id) })
                        }}
                      />
                    </div>
                    {toolPlugins.map(plugin => (
                      <div key={plugin.id} className="agent-check-row">
                        <Checkbox
                          label={plugin.name}
                          checked={draft.tools === undefined || draft.tools.includes(plugin.id)}
                          disabled={locked || !builtIn || draft.tools === undefined}
                          onChange={event => {
                            const current = effectiveBase.tools ?? []
                            const nextTools = event.target.checked ? [...current, plugin.id] : current.filter(id => id !== plugin.id)
                            commitInstant({ ...effectiveBase, tools: nextTools })
                          }}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </Section>
            )}
          </Group>

          {runtime && (
            <Group
              id="runtime"
              changed={changedIn}
              visit={visit}
              meta={facts.missed > 0 ? <span className="agent-fold-warn">{COPY.missedCount(facts.missed)}</span> : undefined}>
              {runtime}
            </Group>
          )}
        </div>
      </div>

      <div className="agent-form-footer">
        <WriteNotice state={settingsQueue.notice} onRetry={() => void retry()} {...(onReload ? { onReload } : {})} />
        {elsewhere && !(settingsQueue.notice && 'kind' in settingsQueue.notice) && (
          <InlineNotice
            tone="warn"
            title={COPY.conflict}
            action={
              <Button
                onClick={() => {
                  setConflicts([])
                  setManualDraft(serverBase)
                }}>
                {COPY.latest}
              </Button>
            }>
            {COPY.conflictDetail}
          </InlineNotice>
        )}
        <div className="agent-form-actions">
          {agent && onDeleted && (
            <Button
              variant="ghost"
              icon={TrashGlyph}
              disabled={locked || writes.saving || settingsQueue.syncing}
              onClick={() => {
                setDeleting(true)
              }}>
              {COPY.delete}
            </Button>
          )}
          <span className="agent-form-spacer" />
          {changed || onCancel ? (
            <>
              {onCancel ? (
                <Button disabled={settingsQueue.manualSaving} onClick={onCancel}>
                  {COPY.cancel}
                </Button>
              ) : (
                <Button variant="ghost" size="sm" disabled={locked || settingsQueue.manualSaving} onClick={discardManual}>
                  {COPY.discard}
                </Button>
              )}
              <Button
                type="submit"
                variant="primary"
                disabled={locked || problem !== undefined || !changed || saveWaits(conflicts)}
                loading={settingsQueue.manualSaving}
                title={saveWaits(conflicts) ? COPY.conflictTip : problem}>
                {COPY.save}
              </Button>
            </>
          ) : (
            <span
              className="agent-autosave-status"
              role="status"
              aria-live="polite"
              data-state={settingsQueue.syncing ? 'saving' : settingsQueue.justSaved ? 'saved' : 'idle'}>
              {settingsQueue.syncing ? (
                <>
                  <span className="agent-autosave-dot" aria-hidden="true" />
                  {COPY.autoSaving}
                </>
              ) : settingsQueue.justSaved ? (
                <>
                  <Icon icon={CheckGlyph} size={14} />
                  {COPY.autoSaved}
                </>
              ) : (
                COPY.autoSaveIdle
              )}
            </span>
          )}
        </div>
      </div>
      {deleting && agent && onDeleted && (
        <AgentDeleteDialog
          agent={agent}
          writes={writes}
          onClose={() => {
            setDeleting(false)
          }}
          onDeleted={onDeleted}
        />
      )}
    </form>
  )
}
