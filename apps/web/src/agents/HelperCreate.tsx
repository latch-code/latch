import { useViewport } from '../breakpoints.ts'
import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'

import {
  newAgentPowers,
  type AgentAvatar as AvatarValue,
  type AgentPersona,
  type AgentTemplateId,
  type CustomAgent,
  type CustomAgentSummary,
  type CustomAgentList,
  type DispatchPreferences,
  type HarnessInfo,
  type HelperAbility,
  type HostCatalog,
  type ModelRef,
} from '@latch-code/protocol'
import {
  Button,
  CheckGlyph,
  ChevronDownGlyph,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  ConfirmDialog,
  Collapse,
  FilterPills,
  FoldHeader,
  Hint,
  InlineNotice,
  ICON_STROKE,
  Popover,
  SearchGlyph,
  StatusWord,
  SwitchRow,
  TextAreaField,
  TextField,
  Tooltip,
  useLayerClose,
  useLayerOpen,
  FileGlyph,
  HistoryGlyph,
  MessageGlyph,
  PinGlyph,
  PluginsGlyph,
  TerminalGlyph,
  WarningGlyph,
  type IconComponent,
} from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { HarnessTile } from '../components/BrandTile.tsx'
import { ModelPicker, ProjectPicker } from '../components/Pickers.tsx'
import { harnessName } from '../composerChoice.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { computerLabel, computerName } from '../core/securityCopy.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import type { AgentCreationToken } from '../core/agentCreation.ts'
import { conflictingAgentName } from './RoleTrial.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { PersonalSkills, personalSkillProblem } from './PersonalSkills.tsx'
import { AgentCapabilities, DELEGATION_COPY, WriteNotice } from './AgentForm.tsx'
import { DraftAvatarPicker } from './AvatarPicker.tsx'
import { GitHubSetting } from './GitHubSetting.tsx'
import {
  ABILITY_WORDS,
  HELPER_NAME_LIMIT,
  firstFace,
  helperCandidates,
  helperCardLine,
  helperMode,
  isolationBrief,
  suggestedHelperName,
  supportsDelegation,
  type HelperCandidate,
} from './helpers.ts'
import { agentDefaultChoice, cleanPersona, usesHostModels, withAgentDefaultChoice, type AgentDraft } from './model.ts'
import { PersonaStudioFields, voiceStyleLabel } from './PersonaStudio.tsx'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { LEVEL_COPY } from './dispatchLevels.ts'
import { BeforeActing } from './parts.tsx'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { TermText } from './Term.tsx'
import {
  TEMPLATE_FILTERS,
  agentTemplates,
  dispatchLevelLabel,
  findAgentTemplate,
  templateAvatar,
  templateFilterLabel,
  templatePreviewRows,
  templatesIn,
  type AgentTemplate,
  type TemplateFilter,
} from './templates.ts'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'

const COPY = defineCopy(
  {
    abilities: '能做的事',
    unasked: '不先问你',
    waiting: (count: number) => `还有 ${formatNumber(count)} 位没准备好`,
    notReady: '没准备好',
    harnessSettings: '设置 › Harness',
    deviceBlocked: '这台设备已不能继续创建 Agent。',
    check: '确认创建结果',
    checking: '正在确认创建结果…',
    cancel: '取消',
    stopWaiting: '放弃这次创建的等待',
    abandonTitle: '放弃等待创建结果？',
    abandonDetail: (computer: string) =>
      `${computer} 可能已经创建了这个 Agent。这里只放下此设备保存的待确认请求，不会撤销创建；再次创建会是另一个请求。`,
    abandon: '放弃等待',
    choose: '运行方式',
    fixedHint: '建好后不可更换',
    switchHint: '创建后可在设置中更换',
    reused: (name: string) => `沿用「${name}」的「它是谁、做什么」。原来的对话、指令、记忆、技能和权限不会复制。`,
    original: '原 Agent 使用',
    suggested: '建议名字',
    selectRuntime: '选择运行方式',
    reuseName: '给新 Agent 起名',
    candidates: '候选',
    harnessFilterPlaceholder: '筛选 Harness…',
    harnessFilterLabel: '筛选 Harness',
    harnessFilterEmpty: '没有匹配的 Harness',
    harnessFilterClear: '显示全部',
    identitySetup: '沟通风格与工作指令',
    reviewOptions: '调整模型与权限',
    createTemplate: '创建并开始对话',
    onComputer: (computer: string) => `在 ${computer} 上运行`,
    permissions: '创建后的权限',
    chosenPowersLead: '已选择',
    dispatchMode: (level: string) => `派活 · ${level}`,
    nextStep: '下一步',
    prevStep: '上一步',
    createNow: '直接创建',
    runtimeSection: '运行与工作环境',
    powerHint: '按需调整',
    unnamedAgent: '未命名 Agent',
    fillNameAction: '去填写名字',
    empty: '还没有能运行 Agent 的 Harness',
    reselect: '原先选的 Harness 暂不可用，请重新选择。',
    nameRequired: '先给它起个名字',
    boundary: (label: string, detail?: string) => (detail ? `${label}。${detail}` : label),
    name: '名字',
    namePrompt: '给它起个名字',
    duty: '它是谁、做什么',
    dutyPrompt: '一句话，例如：查资料，写成一页摘要',
    instructions: '指令',
    instructionsPrompt: '可选：补充它的工作习惯、输出格式或边界要求',
    cloudEntry: '添加其他电脑上的 Agent',
    entryBrief: '用那台电脑上的配置',
    entryIdentity: '名字和职责显示在这台电脑的名单里。新派的活使用那台电脑上所选 Agent 的配置。',
    localStandby: '选回这台电脑后，新派的活会使用 Latch 内置和这里的模型设置。',
    more: '更多',
    model: '用的模型',
    useDefault: '用默认',
    beforeActing: '对话权限',
    workspace: '工作位置',
    ownFolder: '它的默认文件夹',
    ownFolderDetail: '不是隔离：它仍能读写这台电脑上别处的文件。选了项目，第一次对话就在项目里做。',
    create: '创建',
    templatesTitle: '从角色模板开始',
    templatesBack: '返回模板列表',
    replaceTitle: '替换已编辑的内容？',
    replaceDetail: (name: string) => `「${name}」将替换当前名字、职责、头像、风格、指令和能力选择。创建前仍然可以调整。`,
    blankDetail: '名字、职责、风格和指令会清空，能力恢复默认，关注的仓库也会清空。',
    replace: '替换内容',
    templatesHint: '填好职责、指令与能力，套用后可随时修改',
    templatesBrowse: '选择模板',
    templatesSwitch: '换模板',
    templatesApplied: (name: string) => `已套用：${name}`,
    templatesUse: '用这个模板',
    templatesFilter: '模板类别',
    templatesPreviewInstructions: '指令预览',
    templatesClear: '改用空白',
    powerSection: '核心能力',
    defaultPowersLead: '默认已开启',
    capCode: '派活与组队',
    capConsult: '联系其他 Agent',
    capWeb: '联网与网页',
    capGitHub: 'GitHub 只读',
    dispatchCode: '允许派活',
    consultLocal: '允许主动联系其他 Agent',
    webSearch: '允许联网搜索与读取网页',
    webSearchBrief: '结果标为外部资料',
    webSearchDetail: '可使用「设置 › 模型服务」中配置的搜索服务并读取公开网页正文。',
    scheduleHint: (name: string) => `「${name}」需在创建后单独确认。`,
    dispatchLevel: (level: string) => `派活权限：${level}（创建后可在设置里改）`,
  },
  {
    abilities: 'Capabilities',
    unasked: 'Acts without asking',
    waiting: (count: number) => plural(count, { one: '{n} Harness isn’t ready', other: '{n} Harnesses aren’t ready' }),
    notReady: 'Not ready',
    harnessSettings: 'Settings › Harness',
    deviceBlocked: 'This device can no longer create an Agent.',
    check: 'Check creation',
    checking: 'Checking whether the Agent was created…',
    cancel: 'Cancel',
    stopWaiting: 'Stop waiting for this creation request',
    abandonTitle: 'Stop waiting for the creation result?',
    abandonDetail: (computer: string) =>
      `${computer} may already have created the Agent. This clears the pending request on this device. It does not undo creation. Creating again sends a new request.`,
    abandon: 'Stop waiting',
    choose: 'Runs with',
    fixedHint: 'Fixed after creation',
    switchHint: 'Change later in settings',
    reused: (name: string) =>
      `Reuse who “${name}” is and what it does. Chats, instructions, memory, skills and permissions stay with the original Agent.`,
    original: 'Original',
    suggested: 'Suggested name',
    selectRuntime: 'Choose a Harness',
    reuseName: 'Name the new Agent',
    candidates: 'Available Harnesses',
    harnessFilterPlaceholder: 'Filter Harnesses…',
    harnessFilterLabel: 'Filter Harnesses',
    harnessFilterEmpty: 'No matching Harnesses',
    harnessFilterClear: 'Show all',
    identitySetup: 'Voice and instructions',
    reviewOptions: 'Model and permissions',
    createTemplate: 'Create and start chatting',
    onComputer: (computer: string) => `Runs on ${computer}`,
    permissions: 'Permissions after creation',
    chosenPowersLead: 'Selected',
    dispatchMode: (level: string) => `Dispatch · ${level}`,
    nextStep: 'Next',
    prevStep: 'Back',
    createNow: 'Create now',
    runtimeSection: 'Runtime & workspace',
    powerHint: 'Choose what to enable',
    unnamedAgent: 'Untitled Agent',
    fillNameAction: 'Add a name',
    empty: 'No Harness can run an Agent yet',
    reselect: 'Your selected Harness is unavailable. Choose another one.',
    nameRequired: 'Give your Agent a name first',
    boundary: (label: string, detail?: string) => (detail ? `${label}. ${detail}` : label),
    name: 'Name',
    namePrompt: 'Give your Agent a name',
    duty: 'Who it is and what it does',
    dutyPrompt: 'One sentence, such as “Research a topic and write a one-page summary”',
    instructions: 'Instructions',
    instructionsPrompt: 'Optional: how it works, output format, or boundaries',
    cloudEntry: 'Add an Agent from another computer',
    entryBrief: 'Uses that computer’s setup',
    entryIdentity: 'The name and role appear in this computer’s list. New work uses the settings of the Agent chosen there.',
    localStandby: 'Switching back uses the built-in Harness and this computer’s model settings.',
    more: 'More',
    model: 'Model',
    useDefault: 'Use default',
    beforeActing: 'Chat permission',
    workspace: 'Work location',
    ownFolder: 'Its default folder',
    ownFolderDetail: 'The Agent can still read and write files elsewhere on this computer. Choose a project to start its first chat there.',
    create: 'Create',
    templatesTitle: 'Start from a role template',
    templatesBack: 'Back to templates',
    replaceTitle: 'Replace your edits?',
    replaceDetail: (name: string) =>
      `“${name}” will replace the name, role, avatar, voice, instructions and capabilities. You can edit them before creating.`,
    blankDetail: 'Clear the name, role, voice, instructions and watched repositories. Reset capabilities to their defaults.',
    replace: 'Replace edits',
    templatesHint: 'Fills in role, instructions, and capabilities — editable after applying',
    templatesBrowse: 'Choose template',
    templatesSwitch: 'Switch',
    templatesApplied: (name: string) => `Template: ${name}`,
    templatesUse: 'Use this template',
    templatesFilter: 'Template category',
    templatesPreviewInstructions: 'Instructions preview',
    templatesClear: 'Start blank',
    powerSection: 'Core capabilities',
    defaultPowersLead: 'Enabled by default',
    capCode: 'Code & team dispatch',
    capConsult: 'Contact local Agents',
    capWeb: 'Web search & read',
    capGitHub: 'GitHub read-only',
    dispatchCode: 'Allow dispatching work',
    consultLocal: 'Allow contacting other Agents',
    webSearch: 'Allow web search and page reading',
    webSearchBrief: 'Marked as external material',
    webSearchDetail: 'Uses the search service configured in Settings › Model services and reads public web pages.',
    scheduleHint: (name: string) => `Confirm “${name}” separately after creating this Agent.`,
    dispatchLevel: (level: string) => `Dispatch permission: ${level} (change it in settings after creating)`,
  },
)

const ABILITY_ICONS: Record<HelperAbility, IconComponent> = {
  files: FileGlyph,
  commands: TerminalGlyph,
  mcp: PluginsGlyph,
  ask: MessageGlyph,
  memory: PinGlyph,
  schedule: HistoryGlyph,
}

/** What it really does, as short tags: an icon and two or three words, only for what it can do. */
function Abilities({ candidate }: { candidate: HelperCandidate }) {
  if (!candidate.abilities.length) return null
  return (
    <ul className="helper-abilities" aria-label={COPY.abilities}>
      {candidate.abilities.map(ability => {
        const Glyph = ABILITY_ICONS[ability]
        return (
          <li key={ability} className="helper-ability">
            <Glyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
            {ABILITY_WORDS[ability]}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * One candidate: its engine tile and name (with an amber 不先问你 beside the name where it acts without asking first),
 * its one line and what it does. Selectable in place on the single-page creation form.
 */
function CandidateCard({
  candidate,
  original,
  selected,
  disabled,
  onChoose,
}: {
  candidate: HelperCandidate
  original: boolean
  selected: boolean
  disabled: boolean
  onChoose: () => void
}) {
  const name = harnessName(candidate.harness)
  const line = helperCardLine(candidate)
  return (
    <li>
      <Button
        variant="ghost"
        className="helper-card"
        data-selected={selected ? '' : undefined}
        aria-pressed={selected}
        disabled={disabled}
        aria-label={name}
        aria-description={original ? COPY.original : undefined}
        onClick={onChoose}>
        <span className="helper-card-head">
          <span className="helper-card-brand" aria-hidden="true">
            <HarnessTile harness={candidate.harness} size={16} />
          </span>
          <span className="helper-card-name">
            <span className="helper-card-title">{name}</span>
            {original && <StatusWord tone="neutral">{COPY.original}</StatusWord>}
            {candidate.unasked && (
              <StatusWord tone="warn" className="helper-unasked">
                {COPY.unasked}
              </StatusWord>
            )}
          </span>
          {selected && (
            <span className="helper-card-check" aria-hidden="true">
              <CheckGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
            </span>
          )}
        </span>
        {line && (
          <span className="helper-card-line" title={line}>
            {line}
          </span>
        )}
        <Abilities candidate={candidate} />
      </Button>
    </li>
  )
}

/** The Harnesses that cannot be anyone's helper yet, greyed, each with its reason; never a card one could pick. */
function Waiting({ waiting, onSettings }: { waiting: ReturnType<typeof helperCandidates>['waiting']; onSettings?: () => void }) {
  const [open, setOpen] = useState(false)
  if (!waiting.length) return null
  return (
    <div className="helper-waiting">
      <FoldHeader open={open} onOpenChange={setOpen}>
        {COPY.waiting(waiting.length)}
      </FoldHeader>
      <Collapse open={open}>
        <div className="helper-waiting-body">
          <ul className="helper-cards" aria-label={COPY.notReady}>
            {waiting.map(item => (
              <li key={item.harness.id} className="helper-card" data-waiting="">
                <HarnessTile harness={item.harness} size={20} />
                <span className="helper-card-text">
                  <span className="helper-card-name">{harnessName(item.harness)}</span>
                  {item.detail ? (
                    <Hint label={item.words} lead={<WarningGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
                      {item.detail}
                    </Hint>
                  ) : (
                    <span className="helper-card-line">{item.words}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {onSettings && (
            <Button size="sm" variant="ghost" onClick={onSettings}>
              {COPY.harnessSettings}
            </Button>
          )}
        </div>
      </Collapse>
    </div>
  )
}

/** What the new helper will be: everything the form holds, sent once at 创建. */
interface HelperDraft {
  harnessId: string
  avatar: AvatarValue
  name: string
  description: string
  persona?: AgentPersona
  instructions: string
  skills?: string[]
  ownSkills?: CustomAgent['ownSkills']
  tools?: string[]
  model?: ModelRef
  engineOptions?: Record<string, string>
  defaultProjectId?: string
  canDispatchCode?: boolean
  canConsultLocal?: boolean
  canSearchWeb?: boolean
  canUseGitHub?: boolean
  githubRepos?: string[]
  /** A template's dispatch-confirmation mode; absent, the Agent keeps the built-in default. */
  dispatchMode?: DispatchPreferences['mode']
  /** The template the draft was made from, on a Host that keeps it. */
  templateId?: AgentTemplateId
}

/** What a blank page starts with, as an Agent made in the phone app. The request names each: to the Host, absent is off. */
const BLANK = newAgentPowers({ id: 'standard' }, 'agent')
const DEFAULT_OPEN_POWERS = {
  canDispatchCode: BLANK.canDispatchCode === true,
  canConsultLocal: BLANK.canConsultLocalAgents === true,
  canSearchWeb: BLANK.canSearchWeb === true,
  canUseGitHub: BLANK.canUseGitHub === true,
} as const

/**
 * The request 创建 sends: the initial Harness and what the person wrote; nothing the Harness cannot use. The switches are
 * always named, off ones as `false`: the Host fills in its defaults only for a request that says nothing about them.
 */
export function helperRequest(
  harness: Pick<HarnessInfo, 'id' | 'modes' | 'capabilities' | 'skills' | 'agentContext'>,
  draft: HelperDraft,
  workComputer?: CustomAgentSummary['workComputer'],
) {
  const mode = helperMode(harness)
  const canDelegateTools = !workComputer && supportsDelegation(mode, harness.id, harness.skills)
  const consults = canDelegateTools && draft.canConsultLocal === true
  const github = !workComputer && mode === 'agent' && draft.canUseGitHub === true
  const repos = github ? (draft.githubRepos ?? []) : []
  const persona = !workComputer ? cleanPersona(draft.persona) : undefined
  return {
    ...(workComputer ? { workComputer } : {}),
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...(persona ? { persona } : {}),
    instructions: draft.instructions,
    harnessId: harness.id,
    mode,
    skills: harness.skills ? (draft.skills ?? []) : [],
    ...(!workComputer && harness.skills && draft.ownSkills?.length ? { ownSkills: draft.ownSkills } : {}),
    ...(harness.agentContext === 'private' && draft.tools !== undefined ? { tools: draft.tools } : {}),
    avatar: draft.avatar,
    ...(draft.model ? { model: draft.model } : {}),
    ...(draft.engineOptions && Object.keys(draft.engineOptions).length ? { engineOptions: draft.engineOptions } : {}),
    ...(draft.defaultProjectId ? { defaultProjectId: draft.defaultProjectId } : {}),
    ...(!workComputer && draft.templateId ? { templateId: draft.templateId } : {}),
    // An Agent that works on another computer has no switches here: that computer's own apply.
    ...(workComputer
      ? {}
      : {
          canDispatchCode: canDelegateTools && draft.canDispatchCode === true,
          canConsultAgents: consults,
          ...(consults ? { canConsultLocalAgents: true } : {}),
          canSearchWeb: canDelegateTools && draft.canSearchWeb === true,
          canUseGitHub: github,
        }),
    ...(canDelegateTools && draft.canDispatchCode && draft.dispatchMode ? { dispatchPreferences: { mode: draft.dispatchMode } } : {}),
    ...(repos.length ? { githubRepos: repos } : {}),
  }
}

/**
 * The gallery: a category filter, the templates of that category, and what the chosen one gives. Pointing at or moving to
 * a template only previews it; 「用这个模板」 is the one action that fills the form. The list is one tab stop (↑/↓ move), so
 * Tab reaches that button without changing the preview.
 */
export function TemplateGalleryPanel({
  templates,
  selected,
  disabled,
  onPick,
  onClear,
}: {
  templates: readonly AgentTemplate[]
  selected: string | undefined
  disabled: boolean
  onPick: (template: AgentTemplate) => void
  onClear: () => void
}) {
  const closeLayer = useLayerClose()
  const [filter, setFilter] = useState<TemplateFilter>('all')
  const [previewId, setPreviewId] = useState<string>(() => selected ?? templates[0]?.id ?? '')
  const items = useRef(new Map<string, HTMLButtonElement>())
  const phone = useViewport() === 'phone'
  const [showPreview, setShowPreview] = useState(false)
  const back = useRef<HTMLButtonElement>(null)
  const focusRow = useRef(false)
  // Keep the selection, but skip mounting all previews and avatars while the desktop popover is closed.
  const open = useLayerOpen()
  if (showPreview && (open === false || !phone)) setShowPreview(false)
  useLayoutEffect(() => {
    if (open === false || !phone) return
    if (showPreview) back.current?.focus()
    else if (focusRow.current) {
      focusRow.current = false
      items.current.get(previewId)?.focus()
    }
  }, [open, phone, showPreview, previewId])
  if (open === false) return null
  const visible = templatesIn(filter, templates)
  const preview = visible.find(item => item.id === previewId) ?? visible[0]
  const returnToList = () => {
    focusRow.current = true
    setShowPreview(false)
  }
  const move = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return
    const index = visible.findIndex(item => items.current.get(item.id) === event.target)
    const steps: Partial<Record<string, number>> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: visible.length - 1 }
    const next = steps[event.key]
    const target = next === undefined ? undefined : visible[next]
    if (!target) return
    event.preventDefault()
    setPreviewId(target.id)
    items.current.get(target.id)?.focus()
  }
  return (
    <div
      className="helper-tpl-gallery"
      data-previewing={phone && showPreview ? '' : undefined}
      data-own-escape={phone && showPreview ? '' : undefined}
      onKeyDown={event => {
        if (phone && showPreview && event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          event.stopPropagation()
          returnToList()
        }
      }}>
      {phone && showPreview && (
        <Button size="sm" ref={back} variant="ghost" className="helper-tpl-back" icon={ChevronLeftGlyph} onClick={returnToList}>
          {COPY.templatesBack}
        </Button>
      )}
      <FilterPills
        className="helper-tpl-filter"
        label={COPY.templatesFilter}
        value={filter}
        options={TEMPLATE_FILTERS.map(value => ({ value, label: templateFilterLabel(value) }))}
        onValueChange={setFilter}
      />
      <ul className="helper-tpl-nav" data-layer-scroll="" aria-label={COPY.templatesTitle} onKeyDown={move}>
        {visible.map(template => {
          const active = template.id === selected
          const focused = template.id === preview?.id
          return (
            <li key={template.id}>
              <button
                ref={element => {
                  if (element) items.current.set(template.id, element)
                  else items.current.delete(template.id)
                }}
                type="button"
                className="helper-tpl-item"
                data-template-id={template.id}
                data-preview={!phone && focused ? '' : undefined}
                aria-pressed={active}
                tabIndex={focused ? 0 : -1}
                disabled={disabled}
                onMouseEnter={() => {
                  if (!phone) setPreviewId(template.id)
                }}
                onFocus={() => setPreviewId(template.id)}
                onClick={() => {
                  setPreviewId(template.id)
                  if (phone) setShowPreview(true)
                }}>
                <AgentAvatar avatar={templateAvatar(template)} size={phone ? 32 : 28} still />
                <span className="helper-tpl-item-text">
                  <span className="helper-tpl-item-name">{template.name}</span>
                  <span className="helper-tpl-item-sub">{template.tagline}</span>
                </span>
                {phone && !active && <ChevronRightGlyph size={14} aria-hidden="true" />}
                {active && (
                  <span className="helper-tpl-item-check" aria-hidden="true">
                    <CheckGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      {preview && (!phone || showPreview) && (
        <div className="helper-tpl-detail" data-template-preview={preview.id}>
          <div className="helper-tpl-detail-body" key={preview.id} data-layer-scroll="">
            <div className="helper-tpl-detail-head">
              <AgentAvatar avatar={templateAvatar(preview)} size={32} />
              <div className="helper-tpl-detail-title">
                <h4>{preview.name}</h4>
                <p>{preview.tagline}</p>
                {preview.persona.voice && (
                  <p className="helper-tpl-persona-line">
                    {preview.persona.style && <span className="agent-persona-badge">{voiceStyleLabel(preview.persona.style)}</span>}
                    <span>{preview.persona.voice}</span>
                  </p>
                )}
              </div>
            </div>
            <dl className="helper-tpl-rows">
              {templatePreviewRows(preview).map(row => (
                <div key={row.id} className="helper-tpl-row" data-row={row.id}>
                  <dt>{row.label}</dt>
                  <dd>
                    <span>{row.id === 'can' ? <TermText text={row.value} /> : row.value}</span>
                    {row.note && <span className="helper-tpl-row-note">{row.note}</span>}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="helper-tpl-preview-block">
              <span className="helper-tpl-preview-label">{COPY.templatesPreviewInstructions}</span>
              <pre className="helper-tpl-instructions">{preview.instructions}</pre>
            </div>
          </div>
          <div className="helper-tpl-detail-foot">
            {preview.id === selected ? (
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => {
                  onClear()
                  closeLayer?.()
                }}>
                {COPY.templatesClear}
              </Button>
            ) : (
              <Button
                size="xs"
                variant="primary"
                disabled={disabled}
                data-template-use={preview.id}
                onClick={() => {
                  onPick(preview)
                  closeLayer?.()
                }}>
                {COPY.templatesUse}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function TemplatePicker({
  selected,
  disabled,
  onPick,
  onClear,
}: {
  selected: string | undefined
  disabled: boolean
  onPick: (template: AgentTemplate) => void
  onClear: () => void
}) {
  const templates = agentTemplates()
  const current = templates.find(item => item.id === selected)
  return (
    <section className="helper-template-bar" data-applied={current ? '' : undefined} aria-label={COPY.templatesTitle}>
      {current ? (
        <>
          <div className="helper-template-bar-main">
            <AgentAvatar avatar={templateAvatar(current)} size={22} />
            <span className="helper-template-bar-title">{COPY.templatesApplied(current.name)}</span>
          </div>
          <div className="helper-template-bar-actions">
            <Popover
              label={COPY.templatesTitle}
              size="xl"
              frosted
              side="bottom"
              align="end"
              trigger={props => (
                <Button {...props} size="xs" variant="ghost" disabled={disabled} className="helper-template-trigger">
                  <span>{COPY.templatesSwitch}</span>
                  <ChevronDownGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                </Button>
              )}>
              <TemplateGalleryPanel templates={templates} selected={selected} disabled={disabled} onPick={onPick} onClear={onClear} />
            </Popover>
            <Button size="xs" variant="ghost" disabled={disabled} onClick={onClear}>
              {COPY.templatesClear}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="helper-template-bar-main">
            <span className="helper-template-faces" aria-hidden="true">
              {templates.slice(0, 3).map(template => (
                <span key={template.id} className="helper-template-face">
                  <AgentAvatar avatar={templateAvatar(template)} size={18} />
                </span>
              ))}
            </span>
            <span className="helper-template-bar-copy">
              <span className="helper-template-bar-title">{COPY.templatesTitle}</span>
              <span className="helper-template-bar-hint">{COPY.templatesHint}</span>
            </span>
          </div>
          <div className="helper-template-bar-actions">
            <Popover
              label={COPY.templatesTitle}
              size="xl"
              frosted
              side="bottom"
              align="end"
              trigger={props => (
                <Button {...props} size="xs" variant="outline" disabled={disabled} className="helper-template-trigger">
                  <span>{COPY.templatesBrowse}</span>
                  <ChevronDownGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                </Button>
              )}>
              <TemplateGalleryPanel templates={templates} selected={selected} disabled={disabled} onPick={onPick} onClear={onClear} />
            </Popover>
          </div>
        </>
      )}
    </section>
  )
}

function makeInitialDraft(
  candidate: HelperCandidate | undefined,
  agents: readonly CustomAgentSummary[],
  starting: AgentTemplate | undefined,
): Omit<HelperDraft, 'name' | 'description'> | null {
  if (!candidate) return null
  return {
    harnessId: candidate.harness.id,
    ...DEFAULT_OPEN_POWERS,
    ...(starting ? templateFill(starting) : { avatar: firstFace(candidate.card, agents), instructions: '' }),
  }
}

/**
 * What a template fills in besides the name and duty. Its dispatch mode is there only when the template names one. An
 * ability the template does not name stays off, so the Agent is created with what the preview's 「能做」 said and no
 * more; the form still lets the person switch any of them on.
 */
export function templateFill(template: AgentTemplate) {
  const avatar: AvatarValue = templateAvatar(template)
  return {
    avatar,
    persona: template.persona,
    instructions: template.instructions,
    canConsultLocal: true,
    canDispatchCode: template.capabilities.canDispatchCode === true,
    canSearchWeb: template.capabilities.canSearchWeb === true,
    canUseGitHub: template.capabilities.canUseGitHub === true,
    ...(template.dispatchMode ? { dispatchMode: template.dispatchMode } : {}),
  }
}

/** The draft without a template's dispatch mode: `undefined` may not stand in for an absent key. */
function withoutDispatchMode<T extends { dispatchMode?: DispatchPreferences['mode'] }>(draft: T): Omit<T, 'dispatchMode'> {
  const { dispatchMode: _dropped, ...rest } = draft
  return rest
}

/**
 * Create from the selected template or a blank draft. Show the effective permissions and destination before saving.
 * Optional model, workspace, skill and permission controls edit the same draft.
 */
export function HelperCreate({
  catalog,
  access,
  agents,
  plugins,
  writes,
  disabled,
  onCreated,
  onCancel,
  onSettings,
  onManageProviders,
  onOptionsRead,
  workComputer,
  initialTemplate,
  initialRole,
  hostName,
}: {
  catalog: HostCatalog
  /** The Host computer's own name (`snapshot.hostName`), for sentences about where something happened. */
  hostName?: string
  access: DeviceAccess
  /** The Agents there are, for a hue none of them wears. */
  agents: readonly CustomAgentSummary[]
  plugins?: CustomAgentList['plugins'] | undefined
  writes: AgentWrites
  disabled: boolean
  onCreated: (agent: CustomAgent) => void
  onCancel: () => void
  /** Opens 设置 › Harness, on a device that may change it. */
  onSettings?: () => void
  onManageProviders?: (providerId?: string) => void
  /** After the chosen Harness's lists were read: brings the catalog that carries them. */
  onOptionsRead?: () => void | Promise<void>
  workComputer?: CustomAgentSummary['workComputer']
  /** Pre-fills the creation form from a template when opened via a quick-start template card. */
  initialTemplate?: string | undefined
  initialRole?: Pick<CustomAgentSummary, 'name' | 'description' | 'harnessId'> | undefined
}) {
  const { ready, waiting } = helperCandidates(catalog)
  const starting = findAgentTemplate(initialTemplate)
  const [templateId, setTemplateId] = useState<string | undefined>(() => starting?.id)
  const [name, setName] = useState(() => starting?.name ?? '')
  const [description, setDescription] = useState(() => starting?.description ?? initialRole?.description ?? '')
  const [reusing, setReusing] = useState(starting ? undefined : initialRole)
  const [editedName, setEditedName] = useState(false)
  const [draft, setDraft] = useState<Omit<HelperDraft, 'name' | 'description'> | null>(() =>
    reusing
      ? {
          harnessId: '',
          avatar: firstFace(undefined, agents),
          instructions: '',
          canConsultLocal: false,
          canDispatchCode: false,
          canSearchWeb: false,
          canUseGitHub: false,
        }
      : makeInitialDraft(ready[0], agents, starting),
  )
  const [requestedStep, setStep] = useState<1 | 2>(1)
  const [customize, setCustomize] = useState(false)
  const [editedPowers, setEditedPowers] = useState(false)
  const editedIdentity = useRef(false)
  const [replacement, setReplacement] = useState<AgentTemplate | 'blank'>()
  const [harnessQuery, setHarnessQuery] = useState('')
  const [abandon, setAbandon] = useState<AgentCreationToken>()
  const formRef = useRef<HTMLFormElement>(null)
  const cardsFrameRef = useRef<HTMLDivElement>(null)
  const baseInstructionsHeightRef = useRef<number | null>(null)
  const state = writeFor(writes.state, 'agent:new')
  const hadCreation = useRef(false)
  if (state) hadCreation.current = true

  const goToStep = (next: 1 | 2, focusName = false) => {
    setStep(next)
    formRef.current?.closest('.settings-scroll')?.scrollTo({ top: 0 })
    if (focusName) {
      requestAnimationFrame(() => {
        formRef.current?.querySelector<HTMLInputElement>('.helper-who-name input')?.focus()
      })
    }
  }

  useEffect(() => {
    if (!draft && ready[0]) {
      setDraft(makeInitialDraft(ready[0], agents, findAgentTemplate(templateId)))
    }
  }, [draft, ready, agents, templateId])

  useEffect(() => {
    if (hadCreation.current && !writes.held && !writes.saving && state === null) {
      setReusing(undefined)
      setReplacement(undefined)
      editedIdentity.current = false
      setTemplateId(undefined)
      setName('')
      setDescription('')
      setDraft(makeInitialDraft(ready[0], agents, undefined))
      setStep(1)
      setCustomize(false)
      setEditedPowers(false)
      setHarnessQuery('')
      hadCreation.current = false
    }
  }, [writes.held, writes.saving, state, ready, agents])

  const applyTemplate = (template: AgentTemplate) => {
    editedIdentity.current = false
    setCustomize(false)
    setEditedPowers(false)
    setTemplateId(template.id)
    setName(template.name)
    setDescription(template.description)
    setDraft(previous =>
      previous ? { ...withoutDispatchMode(previous), ...templateFill(template) } : makeInitialDraft(ready[0], agents, template),
    )
  }

  const clearTemplate = () => {
    editedIdentity.current = false
    setCustomize(false)
    setEditedPowers(false)
    setTemplateId(undefined)
    setName('')
    setDescription('')
    setDraft(previous => {
      if (!previous) return makeInitialDraft(ready[0], agents, undefined)
      const { persona: _persona, ...rest } = withoutDispatchMode(previous)
      return {
        ...rest,
        instructions: '',
        ...DEFAULT_OPEN_POWERS,
        githubRepos: [],
      }
    })
  }

  const changeTemplate = (next: AgentTemplate | 'blank') => {
    if (editedIdentity.current || editedPowers || (next === 'blank' && draft?.githubRepos?.length)) setReplacement(next)
    else if (next === 'blank') clearTemplate()
    else applyTemplate(next)
  }
  const locked = disabled || writes.saving || writes.held
  // Never transfer a draft's choices to a different one after a refresh.
  const selected = draft && ready.find(item => item.harness.id === draft.harnessId)
  const chosen = selected ?? (!draft || workComputer ? ready[0] : undefined)
  const selecting = reusing && !draft?.harnessId
  const reselect = !chosen && !selecting && ready.length > 0
  const step = chosen ? requestedStep : 1
  const activeTemplate = findAgentTemplate(templateId)

  // Size Step 1's Harness list to the viewport's resting space without clamping the outer form height, so dragging the
  // instructions textarea taller always scrolls the page smoothly downward instead of squeezing the section above it.
  const hasWriteNotice = state !== null
  const chosenUnasked = Boolean(chosen?.unasked)
  useLayoutEffect(() => {
    if (step !== 1 || workComputer || writes.creationAvailable === false || ((writes.held || writes.saving) && hasWriteNotice)) return
    const form = formRef.current
    const frame = cardsFrameRef.current
    if (!form || !frame) return
    const scroll = form.closest<HTMLElement>('.settings-scroll')
    const content = form.closest<HTMLElement>('.agents-content')
    if (!scroll || !content) return
    const updateFrameMax = () => {
      const tall = window.innerWidth >= 768 && window.innerHeight >= 760
      if (!tall) {
        frame.style.removeProperty('--helper-cards-max')
        return
      }
      const textarea = form.querySelector<HTMLTextAreaElement>('.helper-instructions-field textarea')
      if (textarea && !textarea.style.height && textarea.offsetHeight > 0) {
        baseInstructionsHeightRef.current = textarea.offsetHeight
      }
      const extraTextarea =
        textarea && textarea.style.height && baseInstructionsHeightRef.current !== null
          ? Math.max(0, textarea.offsetHeight - baseInstructionsHeightRef.current)
          : 0
      const personaDetails = form.querySelector<HTMLElement>('.agent-persona-details')
      const extraPersona = personaDetails ? personaDetails.offsetHeight : 0
      const chromeHeight = Math.ceil(
        content.getBoundingClientRect().height - frame.getBoundingClientRect().height - extraTextarea - extraPersona,
      )
      const available = Math.floor(scroll.clientHeight - chromeHeight)
      frame.style.setProperty('--helper-cards-max', `${Math.max(140, available)}px`)
    }
    updateFrameMax()
    const observer = new ResizeObserver(updateFrameMax)
    observer.observe(scroll)
    window.addEventListener('resize', updateFrameMax)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateFrameMax)
      frame.style.removeProperty('--helper-cards-max')
    }
  }, [
    step,
    workComputer,
    writes.creationAvailable,
    writes.held,
    writes.saving,
    hasWriteNotice,
    ready.length,
    templateId,
    customize,
    chosen?.harness.id,
    chosenUnasked,
  ])
  const update = (patch: Partial<Omit<HelperDraft, 'name' | 'description'>>) => {
    if ('canDispatchCode' in patch || 'canConsultLocal' in patch || 'canSearchWeb' in patch || 'canUseGitHub' in patch)
      setEditedPowers(true)
    setDraft(previous => {
      const base = previous ?? makeInitialDraft(chosen, agents, activeTemplate)
      return base ? { ...base, ...patch } : previous
    })
  }
  const choose = (candidate: HelperCandidate) => {
    if (reusing && !editedName) setName(suggestedHelperName(reusing.name, harnessName(candidate.harness), agents))
    setStep(1)
    setDraft(previous => ({
      ...(previous?.skills ? { skills: previous.skills } : {}),
      ...(previous?.ownSkills ? { ownSkills: previous.ownSkills } : {}),
      ...(previous?.tools ? { tools: previous.tools } : {}),
      ...(previous?.persona ? { persona: previous.persona } : {}),
      instructions: previous?.instructions ?? '',
      harnessId: candidate.harness.id,
      avatar: previous?.avatar ?? firstFace(candidate.card, agents),
      ...(previous?.defaultProjectId ? { defaultProjectId: previous.defaultProjectId } : {}),
      ...(previous?.harnessId === candidate.harness.id && previous.model ? { model: previous.model } : {}),
      ...(previous?.harnessId === candidate.harness.id && previous.engineOptions ? { engineOptions: previous.engineOptions } : {}),
      canDispatchCode: previous?.canDispatchCode ?? true,
      canConsultLocal: previous?.canConsultLocal ?? true,
      canSearchWeb: previous?.canSearchWeb ?? true,
      canUseGitHub: previous?.canUseGitHub ?? true,
      ...(previous?.githubRepos ? { githubRepos: previous.githubRepos } : {}),
      ...(previous?.dispatchMode ? { dispatchMode: previous.dispatchMode } : {}),
    }))
  }

  if (writes.creationAvailable === false) return <InlineNotice>{COPY.deviceBlocked}</InlineNotice>
  if ((writes.held || writes.saving) && state) {
    return (
      <div className="helper-create agent-form" aria-label={AGENT_SPACE_COPY.newAgent} role="form">
        <h2 className="agent-profile-heading">{COPY.check}</h2>
        {writes.saving && <InlineNotice>{COPY.checking}</InlineNotice>}
        <WriteNotice state={state} onRetry={() => void writes.retry<CustomAgent>().then(saved => saved && onCreated(saved))} />
        <div className="agent-form-actions">
          <span className="agent-form-spacer" />
          <Button disabled>{COPY.cancel}</Button>
          {writes.held && writes.abandon && 'creationToken' in state && state.creationToken && (
            <Button onClick={() => setAbandon(state.creationToken)}>{COPY.stopWaiting}</Button>
          )}
        </div>
        {abandon && 'creationToken' in state && state.creationToken?.record === abandon.record && (
          <ConfirmDialog
            title={COPY.abandonTitle}
            message={COPY.abandonDetail(computerName(hostName))}
            confirmLabel={COPY.abandon}
            onClose={() => setAbandon(undefined)}
            onConfirm={async () => {
              if (await writes.abandon?.(abandon)) {
                setReusing(undefined)
                setName('')
                setDescription('')
                setDraft(makeInitialDraft(ready[0], agents, undefined))
              }
            }}
          />
        )}
      </div>
    )
  }

  const activeAvatar = draft?.avatar ?? (activeTemplate ? templateAvatar(activeTemplate) : firstFace(chosen?.card, agents))
  const DutyField = activeTemplate || reusing ? TextAreaField : TextField
  const conflict = !workComputer ? conflictingAgentName(name, agents) : undefined
  const identity = (
    <div className="helper-who">
      <DraftAvatarPicker
        avatar={activeAvatar}
        name={name.trim()}
        onPick={avatar => {
          editedIdentity.current = true
          update({ avatar })
        }}
      />
      <div className="helper-who-fields">
        <TextField
          className="helper-who-name"
          label={COPY.name}
          value={name}
          maxLength={HELPER_NAME_LIMIT}
          placeholder={reusing ? COPY.reuseName : COPY.namePrompt}
          required
          disabled={locked}
          onChange={event => {
            editedIdentity.current = true
            setEditedName(true)
            setName(event.target.value)
          }}
        />
        {conflict && (
          <p className="collab-warn" role="alert">
            {conflict}
          </p>
        )}
        <DutyField
          className="helper-who-duty"
          label={COPY.duty}
          value={description}
          maxLength={200}
          placeholder={COPY.dutyPrompt}
          disabled={locked}
          onChange={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
            editedIdentity.current = true
            setDescription(event.target.value.replaceAll('\n', ' '))
          }}
        />
      </div>
    </div>
  )

  if (workComputer) {
    const createEntry = async () => {
      if (locked || !name.trim()) return
      const body =
        chosen && draft
          ? helperRequest(chosen.harness, { ...draft, name, description }, workComputer)
          : {
              name: name.trim(),
              description: description.trim(),
              instructions: '',
              skills: [],
              harnessId: 'standard',
              mode: 'agent',
              workComputer,
            }
      const saved = await writes.run<CustomAgent>('agent:new', 'custom-agents', 'POST', body)
      if (saved) onCreated(saved)
    }
    return (
      <form
        className="helper-create agent-form"
        aria-label={AGENT_SPACE_COPY.newAgent}
        onSubmit={event => {
          event.preventDefault()
          void createEntry()
        }}>
        <h2 className="agent-profile-heading">{COPY.cloudEntry}</h2>
        <Hint label={COPY.entryBrief} className="agent-profile-quiet">
          {COPY.entryIdentity}
          {!chosen && (
            <>
              <br />
              {COPY.localStandby}
            </>
          )}
        </Hint>
        {identity}
        <WriteNotice state={state} onRetry={() => void writes.retry<CustomAgent>().then(saved => saved && onCreated(saved))} />
        <div className="agent-form-actions">
          <span className="agent-form-spacer" />
          <Button onClick={onCancel} disabled={locked}>
            {COPY.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={locked || !name.trim()}>
            {COPY.create}
          </Button>
        </div>
      </form>
    )
  }

  const effectiveDraft: Omit<HelperDraft, 'name' | 'description'> = draft ?? {
    harnessId: chosen?.harness.id ?? 'standard',
    avatar: activeAvatar,
    instructions: '',
    ...DEFAULT_OPEN_POWERS,
  }
  const harness = chosen?.harness
  const problem = !harness
    ? selecting
      ? COPY.selectRuntime
      : reselect
        ? COPY.reselect
        : COPY.empty
    : !name.trim()
      ? COPY.nameRequired
      : conflict
        ? conflict
        : harness.skills
          ? personalSkillProblem(effectiveDraft.ownSkills ?? [])
          : undefined
  const isolation = harness ? isolationBrief(harness) : undefined
  const defaults: AgentDraft | undefined = harness
    ? {
        name,
        description,
        instructions: effectiveDraft.instructions,
        harnessId: harness.id,
        mode: helperMode(harness),
        skills: [],
        ...(effectiveDraft.model ? { model: effectiveDraft.model } : {}),
        ...(effectiveDraft.engineOptions ? { engineOptions: effectiveDraft.engineOptions } : {}),
        ...(effectiveDraft.defaultProjectId ? { defaultProjectId: effectiveDraft.defaultProjectId } : {}),
      }
    : undefined

  const canDelegateTools = Boolean(harness && supportsDelegation(helperMode(harness), harness.id, harness.skills))
  const enabledCaps = [
    ...(canDelegateTools && effectiveDraft.canDispatchCode ? [COPY.capCode] : []),
    ...(canDelegateTools && effectiveDraft.canConsultLocal ? [COPY.capConsult] : []),
    ...(canDelegateTools && effectiveDraft.canSearchWeb ? [COPY.capWeb] : []),
    ...(harness && helperMode(harness) === 'agent' && effectiveDraft.canUseGitHub ? [COPY.capGitHub] : []),
  ]

  const dispatchMode = canDelegateTools && effectiveDraft.canDispatchCode ? (effectiveDraft.dispatchMode ?? 'smart') : undefined
  const chooseLabel = reusing ? COPY.selectRuntime : COPY.choose
  const trimmedQuery = harnessQuery.trim().toLowerCase()
  const filteredReady = trimmedQuery
    ? ready.filter(candidate => {
        const label = harnessName(candidate.harness).toLowerCase()
        const line = (helperCardLine(candidate) ?? '').toLowerCase()
        return label.includes(trimmedQuery) || line.includes(trimmedQuery) || candidate.harness.id.toLowerCase().includes(trimmedQuery)
      })
    : ready

  const create = async () => {
    if (!harness || problem || locked) return
    const saved = await writes.run<CustomAgent>(
      'agent:new',
      'custom-agents',
      'POST',
      helperRequest(
        harness,
        {
          ...effectiveDraft,
          harnessId: harness.id,
          name,
          description,
          ...(activeTemplate && catalog.features?.agentTemplateId ? { templateId: activeTemplate.id } : {}),
        },
        workComputer,
      ),
    )
    if (saved) onCreated(saved)
  }

  const customFields = (
    <>
      <PersonaStudioFields
        trialAvatar={catalog.features?.agentPersona && !workComputer ? activeAvatar : undefined}
        trialAccess={{
          project: catalog.workspaces.find(p => p.id === effectiveDraft.defaultProjectId)?.name,
          dispatch: dispatchMode,
          consult: canDelegateTools && effectiveDraft.canConsultLocal ? 'local' : 'off',
          external: false,
        }}
        compact
        name={name}
        description={description}
        persona={effectiveDraft.persona}
        instructions={effectiveDraft.instructions}
        disabled={locked}
        onChange={persona => {
          editedIdentity.current = true
          setDraft(previous => {
            const base = previous ?? effectiveDraft
            const { persona: _prev, ...rest } = base
            return persona ? { ...rest, persona } : rest
          })
        }}
      />

      <TextAreaField
        className="helper-instructions-field"
        label={COPY.instructions}
        value={effectiveDraft.instructions}
        placeholder={COPY.instructionsPrompt}
        rows={2}
        maxLength={32_000}
        disabled={locked}
        onChange={event => {
          editedIdentity.current = true
          update({ instructions: event.target.value })
        }}
      />
    </>
  )
  const savingNow = state !== null && 'phase' in state && state.phase === 'saving'

  return (
    <form
      ref={formRef}
      className="helper-create agent-form"
      data-step={step}
      data-template={activeTemplate?.id}
      aria-label={AGENT_SPACE_COPY.newAgent}
      noValidate
      onSubmit={event => {
        event.preventDefault()
        if (step === 1) {
          if (harness) goToStep(2)
          return
        }
        void create()
      }}>
      {step === 1 && (
        <div className="helper-step-body">
          {reusing ? (
            <span className="agent-profile-quiet helper-reuse">{COPY.reused(escapeHiddenCharacters(reusing.name))}</span>
          ) : (
            <TemplatePicker selected={templateId} disabled={locked} onPick={changeTemplate} onClear={() => changeTemplate('blank')} />
          )}
          {replacement && !locked && (
            <ConfirmDialog
              title={COPY.replaceTitle}
              message={replacement === 'blank' ? COPY.blankDetail : COPY.replaceDetail(replacement.name)}
              confirmLabel={replacement === 'blank' ? COPY.templatesClear : COPY.replace}
              onClose={() => setReplacement(undefined)}
              onConfirm={async () => {
                if (replacement === 'blank') clearTemplate()
                else applyTemplate(replacement)
              }}
            />
          )}
          {identity}

          <section className="agent-form-section helper-engine-section" aria-label={chooseLabel}>
            <header className="helper-engine-head">
              <div className="helper-engine-title-group">
                <h2 className="agent-profile-heading">{chooseLabel}</h2>
                {harness && ready.length > 4 && <span className="helper-selected-pill">{harnessName(harness)}</span>}
              </div>
              <div className="helper-engine-meta">
                {ready.length > 6 && (
                  <label className="helper-harness-filter">
                    <SearchGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                    <input
                      type="search"
                      value={harnessQuery}
                      placeholder={COPY.harnessFilterPlaceholder}
                      aria-label={COPY.harnessFilterLabel}
                      disabled={locked}
                      onChange={event => setHarnessQuery(event.target.value)}
                    />
                  </label>
                )}
                <span className="agent-profile-quiet">{catalog.features?.agentHarnessSwitch ? COPY.switchHint : COPY.fixedHint}</span>
              </div>
            </header>
            {reselect && <InlineNotice>{COPY.reselect}</InlineNotice>}
            {ready.length ? (
              <div
                ref={cardsFrameRef}
                className="helper-cards-frame"
                data-single={ready.length === 1 ? '' : undefined}
                data-compact={ready.length <= 2 ? '' : undefined}>
                {filteredReady.length ? (
                  <ul className="helper-cards is-selectable" aria-label={COPY.candidates}>
                    {filteredReady.map(candidate => (
                      <CandidateCard
                        key={candidate.harness.id}
                        candidate={candidate}
                        original={reusing?.harnessId === candidate.harness.id}
                        selected={candidate.harness.id === harness?.id}
                        disabled={locked}
                        onChoose={() => {
                          choose(candidate)
                        }}
                      />
                    ))}
                  </ul>
                ) : (
                  <div className="helper-cards-empty">
                    <span>{COPY.harnessFilterEmpty}</span>
                    <Button size="xs" variant="ghost" onClick={() => setHarnessQuery('')}>
                      {COPY.harnessFilterClear}
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <p className="agent-form-empty">{COPY.empty}</p>
            )}
            <div className="helper-engine-foot">
              {isolation && chosen?.unasked && (
                <Hint
                  className="helper-isolation agent-permission-note is-warn"
                  label={COPY.unasked}
                  lead={<WarningGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
                  {COPY.boundary(isolation.label, isolation.detail)}
                </Hint>
              )}
              {isolation && !chosen?.unasked && (
                <Tooltip content={COPY.boundary(isolation.label, isolation.detail)}>
                  <span className="helper-chosen-name agent-profile-quiet" tabIndex={0}>
                    {isolation.label}
                  </span>
                </Tooltip>
              )}
              <Waiting waiting={waiting} {...(onSettings ? { onSettings } : {})} />
            </div>
          </section>

          {activeTemplate ? (
            <div className="helper-template-details">
              <FoldHeader open={customize} onOpenChange={setCustomize} meta={voiceStyleLabel(effectiveDraft.persona?.style ?? 'colleague')}>
                {COPY.identitySetup}
              </FoldHeader>
              {customize && <div className="helper-template-edit">{customFields}</div>}
            </div>
          ) : (
            customFields
          )}

          {harness && (
            <div className="helper-defaults-bar" role="group" aria-label={COPY.permissions}>
              {reusing && !editedName && !!name && (
                <span className="helper-reuse" role="status">
                  <span className="helper-defaults-lead">{COPY.suggested}</span> <VisibleText text={name} />
                </span>
              )}
              <div className="helper-review-scope">
                <span>{COPY.onComputer(computerLabel(access.local, hostName))}</span>
                <BeforeActing harness={harness} mode={helperMode(harness)} choice={effectiveDraft.engineOptions} scopes={access.scopes} />
                {dispatchMode && (
                  <Hint label={COPY.dispatchMode(LEVEL_COPY.levels[dispatchMode].title)}>
                    {LEVEL_COPY.levels[dispatchMode].description}
                  </Hint>
                )}
              </div>
              {enabledCaps.length > 0 && (
                <div className="helper-defaults-pills">
                  <span className="helper-defaults-lead">{editedPowers ? COPY.chosenPowersLead : COPY.defaultPowersLead}</span>
                  <span>{enabledCaps.join(' · ')}</span>
                </div>
              )}
              {activeTemplate?.suggestedSchedule && (
                <span className="agent-profile-quiet">{COPY.scheduleHint(activeTemplate.suggestedSchedule.name)}</span>
              )}
            </div>
          )}

          <WriteNotice state={state} onRetry={() => void writes.retry<CustomAgent>().then(saved => saved && onCreated(saved))} />
          <div className="agent-form-actions helper-step-actions">
            <Button disabled={writes.saving || writes.held} onClick={onCancel}>
              {COPY.cancel}
            </Button>
            <span className="agent-form-spacer" />
            <Button type="button" variant="outline" disabled={locked || !harness} className="helper-next-btn" onClick={() => goToStep(2)}>
              <span>{activeTemplate || reusing ? COPY.reviewOptions : COPY.nextStep}</span>
              {!activeTemplate && !reusing && (
                <ChevronRightGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
              )}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={locked || problem !== undefined}
              loading={savingNow}
              title={problem}
              onClick={() => void create()}>
              {activeTemplate ? COPY.createTemplate : COPY.createNow}
            </Button>
          </div>
        </div>
      )}

      {step === 2 && harness && defaults && (
        <div className="helper-step-body">
          <div className="helper-step2-summary">
            <div className="helper-step2-who">
              <AgentAvatar avatar={activeAvatar} size={32} />
              <div className="helper-step2-who-text">
                <div className="helper-step2-who-row">
                  <strong className={name.trim() ? 'helper-step2-name' : 'helper-step2-name is-empty'}>
                    {name.trim() || COPY.unnamedAgent}
                  </strong>
                  {!name.trim() && (
                    <Button size="xs" variant="ghost" disabled={locked} onClick={() => goToStep(1, true)}>
                      {COPY.fillNameAction}
                    </Button>
                  )}
                </div>
                {description.trim() && <span className="helper-step2-duty">{description.trim()}</span>}
              </div>
            </div>
            <span className="helper-step2-engine">
              <HarnessTile harness={harness} size={16} />
              <span>{harnessName(harness)}</span>
            </span>
          </div>

          {(canDelegateTools && effectiveDraft.canDispatchCode && effectiveDraft.dispatchMode) || activeTemplate?.suggestedSchedule ? (
            <div className="helper-step2-notes">
              {canDelegateTools && effectiveDraft.canDispatchCode && effectiveDraft.dispatchMode && (
                <span className="agent-profile-quiet" data-dispatch-level={effectiveDraft.dispatchMode}>
                  {COPY.dispatchLevel(dispatchLevelLabel(effectiveDraft.dispatchMode))}
                </span>
              )}
              {activeTemplate?.suggestedSchedule && (
                <span className="agent-profile-quiet">{COPY.scheduleHint(activeTemplate.suggestedSchedule.name)}</span>
              )}
            </div>
          ) : null}

          <section className="agent-form-section helper-runtime-section" aria-label={COPY.runtimeSection}>
            <header className="helper-step-card-head">
              <h3>{COPY.runtimeSection}</h3>
            </header>
            <dl className="agent-facts is-controls">
              <dt>{COPY.model}</dt>
              <dd>
                {usesHostModels(harness) ? (
                  <>
                    <ModelPicker
                      catalog={catalog}
                      value={effectiveDraft.model}
                      access={access}
                      disabled={locked}
                      {...(onManageProviders ? { onManage: onManageProviders } : {})}
                      onChange={model => {
                        update({ model: { providerId: model.providerId, model: model.model } })
                      }}
                    />
                    {effectiveDraft.model && (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={locked}
                        onClick={() => {
                          setDraft(previous => {
                            if (!previous) return previous
                            const { model: _model, ...rest } = previous
                            return rest
                          })
                        }}>
                        {COPY.useDefault}
                      </Button>
                    )}
                  </>
                ) : (
                  <DraftModelControl
                    withLevel
                    catalog={catalog}
                    choice={agentDefaultChoice(catalog, defaults)}
                    onChoice={patch => {
                      const next = withAgentDefaultChoice(catalog, defaults, patch)
                      setDraft(previous => {
                        const base = previous ?? effectiveDraft
                        const { model: _model, engineOptions: _options, ...rest } = base
                        return {
                          ...rest,
                          ...(next.model ? { model: next.model } : {}),
                          ...(next.engineOptions ? { engineOptions: next.engineOptions } : {}),
                        }
                      })
                    }}
                    access={access}
                    disabled={locked}
                    {...(onOptionsRead ? { onRead: onOptionsRead } : {})}
                    {...(onManageProviders ? { onManageModels: onManageProviders } : {})}
                  />
                )}
              </dd>
              <dt>{COPY.beforeActing}</dt>
              <dd>
                <BeforeActing
                  harness={harness}
                  mode={helperMode(harness)}
                  choice={effectiveDraft.engineOptions}
                  scopes={access.scopes}
                  disabled={locked}
                  onChoose={(option, value) => {
                    update({ engineOptions: { ...effectiveDraft.engineOptions, [option.id]: value } })
                  }}
                />
              </dd>
              <dt>{COPY.workspace}</dt>
              <dd>
                {!effectiveDraft.defaultProjectId && <Hint label={COPY.ownFolder}>{COPY.ownFolderDetail}</Hint>}
                <ProjectPicker
                  catalog={catalog}
                  harness={harness}
                  access={access}
                  value={effectiveDraft.defaultProjectId ?? 'default'}
                  disabled={locked}
                  onChange={id => {
                    setDraft(previous => {
                      const base = previous ?? effectiveDraft
                      const { defaultProjectId: _project, ...rest } = base
                      return id === 'default' ? rest : { ...rest, defaultProjectId: id }
                    })
                  }}
                />
              </dd>
            </dl>
          </section>

          {helperMode(harness) === 'agent' && (
            <section className="agent-form-section helper-power-section" aria-label={COPY.powerSection}>
              <header className="helper-step-card-head">
                <h3>{COPY.powerSection}</h3>
                <span className="agent-profile-quiet">{COPY.powerHint}</span>
              </header>
              <div className="agent-switch-card">
                {canDelegateTools && (
                  <>
                    <SwitchRow
                      title={COPY.dispatchCode}
                      description={<Hint label={DELEGATION_COPY.dispatchCodeBrief}>{DELEGATION_COPY.dispatchCodeDetail}</Hint>}
                      checked={Boolean(effectiveDraft.canDispatchCode)}
                      disabled={locked}
                      onCheckedChange={value => update({ canDispatchCode: value })}
                    />
                    <SwitchRow
                      title={COPY.consultLocal}
                      description={<Hint label={DELEGATION_COPY.consultBrief}>{DELEGATION_COPY.consultDetail}</Hint>}
                      checked={Boolean(effectiveDraft.canConsultLocal)}
                      disabled={locked}
                      onCheckedChange={value => update({ canConsultLocal: value })}
                    />
                    <SwitchRow
                      title={COPY.webSearch}
                      description={<Hint label={COPY.webSearchBrief}>{COPY.webSearchDetail}</Hint>}
                      checked={Boolean(effectiveDraft.canSearchWeb)}
                      disabled={locked}
                      onCheckedChange={value => update({ canSearchWeb: value })}
                    />
                  </>
                )}
                <GitHubSetting
                  on={Boolean(effectiveDraft.canUseGitHub)}
                  repos={effectiveDraft.githubRepos ?? []}
                  disabled={locked}
                  onChange={value => update({ canUseGitHub: value })}
                  onReposChange={githubRepos => update({ githubRepos })}
                />
              </div>
            </section>
          )}

          {(harness.skills || harness.agentContext === 'private') && (
            <AgentCapabilities
              catalog={catalog}
              acceptsSkills={Boolean(harness.skills)}
              builtIn={harness.agentContext === 'private'}
              plugins={plugins}
              skills={effectiveDraft.skills ?? []}
              tools={effectiveDraft.tools}
              disabled={locked}
              onSkills={skills => update({ skills })}
              personalSkills={
                <PersonalSkills skills={effectiveDraft.ownSkills ?? []} disabled={locked} onChange={ownSkills => update({ ownSkills })} />
              }
              onTools={tools => {
                const { tools: _previous, ...rest } = effectiveDraft
                setDraft(tools === undefined ? rest : { ...rest, tools })
              }}
            />
          )}

          <WriteNotice state={state} onRetry={() => void writes.retry<CustomAgent>().then(saved => saved && onCreated(saved))} />
          <div className="agent-form-actions helper-step-actions">
            <Button variant="outline" icon={ChevronLeftGlyph} disabled={locked} onClick={() => goToStep(1)}>
              {COPY.prevStep}
            </Button>
            <span className="agent-form-spacer" />
            <Button disabled={writes.saving || writes.held} onClick={onCancel}>
              {COPY.cancel}
            </Button>
            <Button type="submit" variant="primary" disabled={locked || problem !== undefined} loading={savingNow} title={problem}>
              {COPY.create}
            </Button>
          </div>
        </div>
      )}
    </form>
  )
}
