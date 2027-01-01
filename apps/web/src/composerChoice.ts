import {
  AGENT_PRESETS,
  LADDER_MODE,
  MODEL_EFFORT,
  modelIdKey,
  pairRoute,
  type AgentPreset,
  type AppSnapshot,
  type HarnessCatalogue,
  type HarnessInfo,
  type HostCatalog,
  type ModelRef,
  type ProviderSummary,
  type ServiceModelOptions,
  type SessionConfigOption,
  type StartChoiceView,
  type TaskMode,
  type TaskSummary,
  type WorkspaceInfo,
  type WorktreeStart,
} from '@latch-code/protocol'
import { HARNESS_MARKS, presetOf } from './brands.ts'
import { storageScope, type HostRef } from './core/apiHost.ts'
import type { DeviceAccess } from './core/permissions.ts'
import { harnessName } from './core/harnessName.ts'
import { defineCopy, formatNumber, plural } from './core/i18n.ts'
import { heldBackService } from './core/providerSetup.ts'
import { storageGet, storageSet } from './preferences.ts'
import { projectOf } from './sessions.ts'

const COMPOSER_WORDS = defineCopy(
  {
    permissions: '权限',
    upgrade: '需要升级',
    previousService: '原来选择的模型服务暂不可用。',
    services: '打开模型服务',
  },
  {
    permissions: 'Permission',
    upgrade: 'Update required',
    previousService: 'The previously selected model service is unavailable.',
    services: 'Open model services',
  },
)

const formatCount = (count: number) => formatNumber(count)

const CHOICE_COPY = defineCopy(
  {
    /** Words beside a model ID a person typed, in every list that shows one. */
    typedModel: '自己填写',
    readsAndRuns: '读写文件、运行命令',
    filesOnly: '只读写文件，不运行命令',
    folderLimit: (max: number, count: number) => `最多 ${max} 个文件夹，这个项目有 ${count} 个`,
    selectedLimit: (name: string, max: number, count: number) => `已选 ${count} 个仓库，${name} 最多使用 ${max} 个。请减少勾选的仓库。`,
    newFolder: '在一个新的空文件夹里开始',
    chatsOnly: (name: string) => `${name} 只回复文字，不读写文件`,
    startsInNewFolder: (name: string) => `${name} 在一个新的空文件夹里开始`,
    oldHost: 'Latch 服务较旧，不能在这里连接模型服务。',
    oldHostHint: '更新 Latch 并重新启动后再添加。',
    executionDown: '当前模型接口不可用，请检查模型插件状态。',
    noHarness: '没有可用的 Harness。',
    missingProject: '原项目已移除或暂时不可用。请重新选择发送目标。',
    accountUnavailable: '原来选择的账号已停用或移除。请重新选择 Harness。',
    harnessDown: (name: string) => `${name} 暂不可用。`,
    projectTooBig: (count: number, name: string, max: number) => `这个项目有 ${count} 个文件夹，${name} 最多使用 ${max} 个。`,
    noUsableService: (message: string) => `还没有可用的模型服务。${message}`,
    openServices: '打开模型服务',
    noService: '还没有模型服务。',
  },
  {
    typedModel: 'Entered by you',
    readsAndRuns: 'Reads and writes files, runs commands',
    filesOnly: 'Reads and writes files, no commands',
    folderLimit: (max, count) =>
      `At most ${plural(max, { one: '{n} folder', other: '{n} folders' })}; this project has ${formatCount(count)}`,
    selectedLimit: (name, max, count) =>
      `${formatCount(count)} repositories selected. ${name} can use up to ${formatCount(max)}. Select fewer repositories.`,
    newFolder: 'Starts in a new empty folder',
    chatsOnly: name => `${name} replies with text only, no files`,
    startsInNewFolder: name => `${name} starts in a new empty folder`,
    oldHost: 'The Latch service is too old to connect a model service here.',
    oldHostHint: 'Update Latch and restart it, then add one.',
    executionDown: 'The model interface is unavailable. Check the model plugin.',
    noHarness: 'No Harness available.',
    missingProject: 'The original project is unavailable. Choose a destination before sending.',
    accountUnavailable: 'The selected account was disabled or removed. Choose a Harness to continue.',
    harnessDown: name => `${name} is unavailable.`,
    projectTooBig: (count, name, max) =>
      `This project has ${plural(count, { one: '{n} folder', other: '{n} folders' })}; ${name} uses at most ${formatCount(max)}.`,
    noUsableService: message => `No usable model service yet. ${message}`,
    openServices: 'Open model services',
    noService: 'No model service yet.',
  },
)

/** A pin is this computer's own, so whether this page is on it decides whether a pin applies. */
type PinAccess = Pick<DeviceAccess, 'legacy' | 'local'>

/**
 * What a new session will run on. Fields beyond `mode` exist only when the Host sends a catalog; `harnessId` is absent
 * only when nothing can start from this device. `projectSkipped`: 不选项目 was picked, as opposed to no project chosen yet.
 */
export interface ComposerChoice {
  mode: TaskMode
  harnessId?: string
  /** Keeps an explicitly selected account blocked if its definition disappears. */
  accountId?: string
  workspaceId?: string
  model?: ModelRef
  projectSkipped?: boolean
  /** Picks from the Harness's own options (`HarnessInfo.catalogue`), by option ID; each one it still offers. */
  config?: Record<string, string>
  /** The picks last made for other Harnesses, by Harness ID: each is that Harness's start again once it is chosen. */
  otherPicks?: Record<string, Record<string, string>>
}

/** Another Harness is chosen: the picks made for this one are kept, and that one's own come back. */
export function harnessPicks(
  choice: Pick<ComposerChoice, 'harnessId' | 'config' | 'otherPicks'>,
  harnessId: string,
): Pick<ComposerChoice, 'config' | 'otherPicks'> {
  const others = { ...choice.otherPicks, ...(choice.harnessId && choice.config ? { [choice.harnessId]: choice.config } : {}) }
  const { [harnessId]: own, ...rest } = others
  return { config: own, otherPicks: Object.keys(rest).length ? rest : undefined }
}

/** What a draft shows of a Harness's own options: the list its last session offered, with this draft's picks in it. */
export interface DraftConfig {
  config: SessionConfigOption[]
  /** The picked model is not the one thinking was reported for, so its levels are known only once it starts. */
  thinkingUnknown: boolean
  reportedAt: string
  source: HarnessCatalogue['source'] | ServiceModelOptions['source']
}

/** The model option with the IDs a person typed for this Harness after what it lists. */
export function withTypedModels(config: readonly SessionConfigOption[], typed: readonly string[] | undefined): SessionConfigOption[] {
  if (!typed?.length) return [...config]
  return config.map(option => {
    if (option.category !== 'model') return option
    const extra = typed.filter(model => !option.options.some(item => item.value === model))
    return extra.length
      ? {
          ...option,
          options: [...option.options, ...extra.map(model => ({ value: model, name: model, description: CHOICE_COPY.typedModel }))],
        }
      : option
  })
}

const followsModel = (option: SessionConfigOption) => option.category === 'thought_level' || option.category === 'model_config'
export const offers = (option: SessionConfigOption | undefined, value: string | undefined) =>
  value !== undefined && option?.options.some(item => item.value === value) === true

/** With the picks applied: each one the option still offers. */
const picked = (options: readonly SessionConfigOption[], picks: Record<string, string> | undefined) =>
  options.map(option => (offers(option, picks?.[option.id]) ? { ...option, currentValue: picks![option.id]! } : structuredClone(option)))

/**
 * The draft's options as a session lists them. The model goes first, since what else is offered can follow it: for a
 * model other than the default, the options a session on that model reported, or none when no session ran on it yet.
 * On a model of a service, what follows the model is what the Host knows of that pair (`HarnessInfo.serviceOptions`),
 * or nothing: its default.
 */
export function draftConfig(
  harness: Pick<HarnessInfo, 'catalogue' | 'customModels' | 'serviceOptions'> | undefined,
  picks: Record<string, string> | undefined,
): DraftConfig | undefined {
  const catalogue = harness?.catalogue
  const service = pickedService(picks)
  const known = service && harness?.serviceOptions?.find(entry => entry.providerId === service.providerId && entry.model === service.model)
  if (!catalogue?.options.length && !known) return undefined
  const listed = withTypedModels(catalogue?.options ?? [], harness?.customModels)
  if (service)
    return {
      config: picked([...listed.filter(option => !followsModel(option)), ...(known?.options ?? [])], picks),
      thinkingUnknown: false,
      reportedAt: catalogue?.reportedAt ?? '',
      source: known?.source ?? catalogue!.source,
    }
  const modelOption = listed.find(option => option.category === 'model')
  const model = modelOption && offers(modelOption, picks?.[modelOption.id]) ? picks![modelOption.id]! : modelOption?.currentValue
  const other = modelOption !== undefined && model !== modelOption.currentValue
  const reported = other ? catalogue!.perModel.find(entry => entry.model === model)?.options : undefined
  const options = listed.flatMap(option => {
    if (option === modelOption) return [{ ...option, currentValue: model! }]
    if (other && followsModel(option)) return []
    return [option]
  })
  return {
    config: picked([...options, ...(reported ?? [])], picks),
    // A session or read on that model said what it offers, thinking or none.
    thinkingUnknown: other && reported === undefined,
    reportedAt: catalogue!.reportedAt,
    source: catalogue!.source,
  }
}

/**
 * Drops model-following picks (`thought_level`, `model_config`) that no longer apply after switching models: options
 * the newly chosen model is known not to offer, or all model-following picks when switching to a model whose options
 * have not been read yet. Leaves untouched drafts whose model did not change or whose Harness has no catalogue yet.
 */
export function cleanModelPicks(
  harness: Pick<HarnessInfo, 'catalogue' | 'customModels' | 'serviceOptions'> | undefined,
  picks: Record<string, string> | undefined,
  modelChanged: boolean,
): Record<string, string> | undefined {
  if (!picks || !modelChanged) return picks
  const followingIds = new Set<string>()
  for (const option of harness?.catalogue?.options ?? []) {
    if (followsModel(option)) followingIds.add(option.id)
  }
  for (const entry of harness?.catalogue?.perModel ?? []) {
    for (const option of entry.options) {
      if (followsModel(option)) followingIds.add(option.id)
    }
  }
  for (const entry of harness?.serviceOptions ?? []) {
    for (const option of entry.options) {
      if (followsModel(option)) followingIds.add(option.id)
    }
  }
  // Fast path: skip `draftConfig` (and its `structuredClone`s) when `picks` holds no model-following keys at all.
  if (!followingIds.size || !Object.keys(picks).some(key => followingIds.has(key))) return picks
  const known = draftConfig(harness, picks)
  if (!known) return picks
  const next: Record<string, string> = {}
  let dropped = false
  for (const [key, value] of Object.entries(picks)) {
    if (!followingIds.has(key)) {
      next[key] = value
      continue
    }
    if (
      !known.thinkingUnknown
      && offers(
        known.config.find(option => option.id === key),
        value,
      )
    ) {
      next[key] = value
    } else {
      dropped = true
    }
  }
  return dropped ? next : picks
}

/**
 * The modes Latch knows a Harness has, as a draft offers them before anything it reported has a mode: a list it read
 * without one, or none at all. The pick is kept as `LADDER_MODE`; the start sets it as whatever mode the agent reports.
 */
export function ladderMode(
  harness: (Pick<HarnessInfo, 'permission'> & { id?: string }) | undefined,
  picks: Record<string, string> | undefined,
): SessionConfigOption | undefined {
  const declared = harness?.permission
  const modes = declared?.modes
  if (!modes?.length || !declared?.startMode) return undefined
  const picked = (harness?.id === 'standard' ? picks?.mode : undefined) ?? picks?.[LADDER_MODE]
  return {
    id: LADDER_MODE,
    name: COMPOSER_WORDS.permissions,
    category: 'mode',
    currentValue: picked !== undefined && modes.includes(picked) ? picked : declared.startMode,
    options: modes.map(value => ({ value, name: value })),
  }
}

/** The draft's options with the declared modes when what it knows has none. */
export function withLadderMode(
  harness: (Pick<HarnessInfo, 'permission'> & { id?: string }) | undefined,
  config: readonly SessionConfigOption[] | undefined,
  picks: Record<string, string> | undefined,
): SessionConfigOption[] | undefined {
  const reported = config?.find(option => option.category === 'mode')
  if (reported) {
    if (harness?.id === 'standard' && picks?.mode !== undefined) {
      const currentValue = offers(reported, picks.mode) ? picks.mode : (harness.permission?.startMode ?? reported.currentValue)
      return config!.map(option => (option === reported ? { ...option, currentValue } : option))
    }
    const early = picks?.[LADDER_MODE]
    return config!.map(option =>
      option === reported && !offers(option, picks?.[option.id]) && offers(option, early) ? { ...option, currentValue: early! } : option,
    )
  }
  const ladder = ladderMode(harness, picks)
  return ladder ? [...(config ?? []), ladder] : config && [...config]
}

/**
 * The mode the Harness's own CLI is configured to start in, when this draft would start in it: Latch read one, the draft
 * picked no mode of its own, and the Harness offers it. The start names it (`startMode`) and the draft shows it; the
 * Host reads those settings back itself before a session starts in it, and takes it for no unattended run.
 */
export function cliStartMode(
  harness: Pick<HarnessInfo, 'catalogue' | 'customModels' | 'permission'> | undefined,
  picks: Record<string, string> | undefined,
): string | undefined {
  const configured = harness?.catalogue?.cliStartMode
  if (!configured) return undefined
  const shown = withLadderMode(harness, draftConfig(harness, picks)?.config, picks) ?? []
  const mode = shown.find(option => option.category === 'mode')
  if (!mode || picks?.[LADDER_MODE] !== undefined || picks?.[mode.id] !== undefined) return undefined
  return offers(mode, configured) ? configured : undefined
}

/** A draft's options with the Harness's own configured mode (`cliStartMode`) shown as the one it will start in. */
export function withCliStartMode(
  configured: string | undefined,
  config: readonly SessionConfigOption[] | undefined,
): SessionConfigOption[] | undefined {
  if (configured === undefined || !config) return config as SessionConfigOption[] | undefined
  return config.map(option => (option.category === 'mode' && offers(option, configured) ? { ...option, currentValue: configured } : option))
}

/** True when a `StartChoiceView` targets the session's permission mode option. */
export function isModeStartChoice(choice: StartChoiceView, config?: readonly SessionConfigOption[]): boolean {
  return (
    choice.category === 'mode'
    || choice.configId === LADDER_MODE
    || (config?.some(option => option.category === 'mode' && option.id === choice.configId) ?? false)
  )
}

/**
 * A session's options with what the Host still holds of its start (`TaskDetail.startChoices`) in place of what the agent
 * reported, since the next send sets those first. A mode picked from the profile's ladder (`LADDER_MODE`) is the reported mode's.
 */
export function withStartChoices(
  config: readonly SessionConfigOption[],
  choices: readonly StartChoiceView[] | undefined,
): SessionConfigOption[] {
  if (!choices?.length) return config as SessionConfigOption[]
  return config.map(option => {
    const choice =
      choices.find(item => item.configId === option.id)
      ?? (option.category === 'mode' ? choices.find(item => isModeStartChoice(item)) : undefined)
    if (!choice || !offers(option, choice.value)) return option
    if (option.category === 'mode' && option.source === 'launch' && choice.value !== option.currentValue) {
      const { source: _source, ...rest } = option
      return { ...rest, currentValue: choice.value }
    }
    return { ...option, currentValue: choice.value }
  })
}

/**
 * The same start as a draft's picks, over what the agent reported (`reported`): the choices the next send sets first win.
 * A pending mode replaces the reported one, and a mode the Host took from the Harness's own settings (`cliStartMode`) is
 * left out, so the draft's faces show it as that setting, as they did before the send.
 */
export function startPicks(
  harness: Pick<HarnessInfo, 'catalogue'> | undefined,
  choices: readonly StartChoiceView[],
  reported: readonly SessionConfigOption[] = [],
): Record<string, string> {
  const configured = harness?.catalogue?.cliStartMode
  const reportedMode = reported.find(option => option.category === 'mode')
  const modeIds = new Set([LADDER_MODE, harness?.catalogue?.options.find(option => option.category === 'mode')?.id, reportedMode?.id])
  const isMode = (choice: StartChoiceView) => modeIds.has(choice.configId) || choice.category === 'mode'
  const modePending = choices.some(isMode)
  return Object.fromEntries([
    ...reported.filter(option => !(modePending && option === reportedMode)).map(option => [option.id, option.currentValue] as const),
    ...choices
      .filter(choice => configured === undefined || choice.value !== configured || !isMode(choice))
      .map(choice => [choice.configId, choice.value] as const),
  ])
}

/** The picks a start carries: only what the person chose, and only what the list still offers. */
export function startConfig(
  harness: (Pick<HarnessInfo, 'catalogue' | 'customModels' | 'permission' | 'serviceOptions'> & { id?: string }) | undefined,
  picks: Record<string, string> | undefined,
) {
  const shown = withLadderMode(harness, draftConfig(harness, picks)?.config, picks) ?? []
  const mode = shown.find(option => option.category === 'mode')
  if (harness?.id === 'standard' && picks?.mode !== undefined)
    return offers(mode, picks.mode) ? [{ configId: 'mode', value: picks.mode }] : []
  return Object.entries(picks ?? {}).flatMap(([configId, value]) => {
    if (configId === LADDER_MODE && mode?.id !== LADDER_MODE) {
      // A catalogue arriving after a choice must not replace it with the Harness's default.
      if (mode && offers(mode, picks?.[mode.id])) return []
      return offers(ladderMode(harness, picks), value) ? [{ configId, value }] : []
    }
    return offers(
      shown.find(option => option.id === configId),
      value,
    )
      ? [{ configId, value }]
      : []
  })
}

/**
 * What a new session's start carries of a draft beside its Harness and place: a service's model (it replaces the
 * Harness's own model pick), Latch 内置's model, the Harness's own default chosen as such, and its own picks. A fork's
 * Harness keeps what it maps from the source, so only a pick of the default marks `ownModel` there.
 */
export function startChoices(
  catalog: HostCatalog | undefined,
  choice: Pick<ComposerChoice, 'harnessId' | 'model' | 'config'>,
  fork = false,
): { model?: ModelRef; ownModel?: true; config?: Array<{ configId: string; value: string }> } {
  const harness = findHarness(catalog, choice.harnessId)
  const service = servicePick(catalog, harness, choice.config)
  const picks = startConfig(harness, choice.config).filter(
    pick => !service || harness?.catalogue?.options.find(option => option.id === pick.configId)?.category !== 'model',
  )
  return {
    ...(service ? { model: service } : choice.model ? { model: choice.model } : {}),
    ...(!service && (pickedOwnDefault(choice.config) || (!fork && harness?.capabilities.models.owner === 'harness'))
      ? { ownModel: true as const }
      : {}),
    ...(picks.length ? { config: picks } : {}),
  }
}

export { harnessName } from './core/harnessName.ts'

/**
 * A draft's pick of a model from a saved service instead of the Harness's own, kept among its picks so that it is that
 * Harness's alone. Never an option an agent offers: agents' option IDs do not start with `~`.
 */
const SERVICE_PICK = '~service'
/** In the same place: the person chose the Harness's own default model, which no service model, a project's 默认模型 included, replaces. */
const OWN_DEFAULT = '~own'

/** The service model the picks name, as picked: whether Latch can still forward it is `servicePick`'s to say. */
function pickedService(picks: Record<string, string> | undefined): { providerId: string; model: string } | undefined {
  const value = picks?.[SERVICE_PICK]
  if (!value || value === OWN_DEFAULT) return undefined
  const [providerId = '', model = ''] = value.split('\u0000')
  return providerId && model ? { providerId, model } : undefined
}

/** Whether the picks say the Harness's own default model was chosen. */
export const pickedOwnDefault = (picks: Record<string, string> | undefined): boolean => picks?.[SERVICE_PICK] === OWN_DEFAULT

/** The picks with the Harness's own default chosen: no service model, and none of its own models either. */
export function withOwnDefault(picks: Record<string, string> | undefined, modelOptionId?: string): Record<string, string> {
  const { [SERVICE_PICK]: _service, ...rest } = picks ?? {}
  if (modelOptionId) delete rest[modelOptionId]
  return { ...rest, [SERVICE_PICK]: OWN_DEFAULT }
}

/** The models a service offers a session: its list, else its default. */
export const serviceModels = (provider: Pick<ProviderSummary, 'models' | 'defaultModel'>): string[] =>
  provider.models.length ? provider.models : [provider.defaultModel]

/**
 * Maps a session's Harness-reported model option `value` (which may carry a Harness gateway prefix such as `latch/` or
 * `latch-gateway/`, or a vendor/date variant) back to the active service's declared model ID for route refreshes.
 */
export function resolveRouteServiceModel(
  catalog: HostCatalog | undefined,
  route: NonNullable<TaskSummary['modelRoute']>,
  option: SessionConfigOption | undefined,
  value: string,
): string {
  const provider = findProvider(catalog, route.providerId)
  const models = provider ? serviceModels(provider) : []
  if (value === option?.currentValue && (!models.length || models.includes(route.model))) return route.model
  if (!models.length) return value === option?.currentValue ? route.model : value
  const exact = models.find(model => model === value)
  if (exact !== undefined) return exact
  const item = option?.options.find(candidate => candidate.value === value)
  if (item) {
    const byName = models.find(model => model === item.name)
    if (byName !== undefined) return byName
  }
  const byPrefix = models.find(model => value.endsWith(`/${model}`))
  if (byPrefix !== undefined) return byPrefix
  const valueKey = modelIdKey(value)
  const nameKey = item ? modelIdKey(item.name) : undefined
  const byKey = models.find(model => {
    const key = modelIdKey(model)
    return key === valueKey || (nameKey !== undefined && key === nameKey)
  })
  if (byKey !== undefined) return byKey
  return value === option?.currentValue ? route.model : value
}

/** The service model a draft picked for a Harness with its own models, while Latch can still forward that pair. */
export function servicePick(
  catalog: HostCatalog | undefined,
  harness: Pick<HarnessInfo, 'capabilities'> | undefined,
  picks: Record<string, string> | undefined,
): ModelRef | undefined {
  const value = picks?.[SERVICE_PICK]
  if (!value || !harness || harness.capabilities.models.owner === 'latch') return undefined
  const [providerId = '', model = ''] = value.split('\u0000')
  const provider = findProvider(catalog, providerId)
  if (!provider) return undefined
  const route = pairRoute(harness.capabilities, provider)
  if (route.kind !== 'passthrough' && route.kind !== 'translate') return undefined
  return serviceModels(provider).includes(model) ? { providerId, model } : undefined
}

/**
 * The Harness whose own login a draft depends on: none once a model of a service is picked, since those requests go
 * through Latch with the service's key and the Harness's login is not used.
 */
export function loginHarness<T extends Pick<HarnessInfo, 'capabilities' | 'status'>>(
  catalog: HostCatalog | undefined,
  harness: T | undefined,
  picks: Record<string, string> | undefined,
): T | undefined {
  return harness?.status === 'ready' && !servicePick(catalog, harness, picks) ? harness : undefined
}

/** The picks with `model` as the service pick, or without one; the Harness's own model pick goes with a service pick. */
export function withServicePick(
  picks: Record<string, string> | undefined,
  model: ModelRef | undefined,
  modelOptionId?: string,
): Record<string, string> | undefined {
  const { [SERVICE_PICK]: _service, ...rest } = picks ?? {}
  if (model && modelOptionId) delete rest[modelOptionId]
  const next = model ? { ...rest, [SERVICE_PICK]: `${model.providerId}\u0000${model.model}` } : rest
  return Object.keys(next).length ? next : undefined
}

/** The Harness Latch itself enforces: it has a row of its own in settings. Only the Host can make this true of one. */
export const builtinHarness = (catalog: HostCatalog | undefined): HarnessInfo | undefined =>
  catalog?.harnesses.find(harness => harness.capabilities.permission.enforcement === 'latch')

/** The same model with the same thinking level: a different level is a switch like a different model. */
export const sameModel = (a: ModelRef | undefined, b: ModelRef | undefined) =>
  a?.providerId === b?.providerId && a?.model === b?.model && a?.effort === b?.effort

/** The thinking levels the owner declared for a model of a service; none when nothing was declared. */
export function thinkingLevels(catalog: HostCatalog, model: ModelRef | undefined): readonly string[] {
  return (model && findProvider(catalog, model.providerId)?.modelCapabilities?.[model.model]?.thinking) ?? []
}

/** Another model keeps the thinking level when it declares that level too; otherwise it starts on its own default. */
export function switchModel(catalog: HostCatalog, from: ModelRef | undefined, to: Omit<ModelRef, 'effort'>): ModelRef {
  const effort = from?.effort
  return effort && thinkingLevels(catalog, to).includes(effort) ? { ...to, effort } : { providerId: to.providerId, model: to.model }
}

export function findHarness(catalog: HostCatalog | undefined, id: string | undefined): HarnessInfo | undefined {
  return catalog?.harnesses.find(harness => harness.id === (id ?? catalog.defaults.harnessId))
}

/** One engine a new session can run on here. */
export interface EngineEntry {
  harness: HarnessInfo
  label: string
  /** What it can do, in the Harness menu. */
  line: string
  /** Why it cannot be picked: this project has more folders than it uses, or its command needs an upgrade. */
  disabledReason?: string
}

/** Its command is known to be too old: listed greyed with 需要升级, never picked anew. */
export const needsUpgrade = (harness: Pick<HarnessInfo, 'status' | 'statusReason'>): boolean =>
  harness.status === 'unavailable' && harness.statusReason === 'outdated'

/** Presets in their fixed order, then anything else; what cannot run commands last. */
function harnessRank(harness: HarnessInfo): number {
  if (!harness.capabilities.tools.shell) return AGENT_PRESETS.length + 1
  const preset = AGENT_PRESETS.findIndex(item => item.id === harness.capabilities.display.mark)
  return preset < 0 ? AGENT_PRESETS.length : preset
}

/**
 * The engines a new session can run on, in a fixed order with the built-in one last. What is not installed is not
 * offered; one whose command is too old is listed greyed with 需要升级, so a draft that chose it keeps it.
 */
export function engineEntries(catalog: HostCatalog, workspaceId?: string, selectedCount?: number): EngineEntry[] {
  const project = catalog.workspaces.find(item => item.id === workspaceId)
  return catalog.harnesses
    .filter(harness => harness.status === 'ready' || needsUpgrade(harness))
    .toSorted((a, b) => harnessRank(a) - harnessRank(b) || Number(!!a.account) - Number(!!b.account))
    .map(harness => {
      if (needsUpgrade(harness)) return { harness, label: harnessName(harness), line: '', disabledReason: COMPOSER_WORDS.upgrade }
      const disabledReason = harnessFolderLimit(project, harness, selectedCount, 'menu')
      return {
        harness,
        label: harnessName(harness),
        line: harness.capabilities.tools.shell ? (harness.statusMessage ?? CHOICE_COPY.readsAndRuns) : CHOICE_COPY.filesOnly,
        ...(disabledReason ? { disabledReason } : {}),
      }
    })
}

/**
 * The new-session Harness menu: a preset with another usable account is one row, standing for the account already
 * chosen or else its default, because an account is chosen with its model in the model panel. Its words are the brand;
 * the trigger still names the chosen account.
 */
export function harnessMenuEntries(entries: readonly EngineEntry[], chosenId: string | undefined): EngineEntry[] {
  const grouped = new Set(entries.flatMap(entry => (entry.harness.account && !entry.disabledReason ? [entry.harness.presetId ?? ''] : [])))
  grouped.delete('')
  const listed = new Set<string>()
  return entries.flatMap(entry => {
    const preset = entry.harness.presetId
    if (preset === undefined || !grouped.has(preset)) return [entry]
    if (listed.has(preset)) return []
    listed.add(preset)
    const members = entries.filter(item => item.harness.presetId === preset)
    const chosen =
      members.find(item => item.harness.id === chosenId)
      ?? members.find(item => !item.harness.account && !item.disabledReason)
      ?? members.find(item => !item.disabledReason)
      ?? entry
    return [{ ...chosen, label: AGENT_PRESETS.find(item => item.id === preset)?.name ?? chosen.label }]
  })
}

/** Agent presets the Host knows that no added agent was made from yet. */
export function presetsToAdd(catalog: HostCatalog | undefined): AgentPreset[] {
  const added = new Set(
    (catalog?.harnesses ?? []).filter(harness => !harness.account).map(harness => harness.presetId ?? harness.capabilities.display.mark),
  )
  return AGENT_PRESETS.filter(preset => !added.has(preset.id))
}

/** The saved project a new session opened from `task` starts in: the one the task ran in, when it can still start. */
export function projectFor(catalog: HostCatalog | undefined, task: TaskSummary | undefined): string | undefined {
  if (!catalog || !task) return undefined
  const saved = projectOf(task, catalog.workspaces)
  const start = catalog.workspaces.find(project => project.id === 'default')
  const legacyStart =
    task.workspaceId === undefined && (task.cwd === undefined || task.cwd === start?.path || task.cwd.startsWith(`${start?.path}/`))
  const project = saved ?? (task.workspaceId === 'default' || legacyStart ? start : undefined)
  return project && project.unavailable === undefined ? project.id : undefined
}

export function findProvider(catalog: HostCatalog | undefined, id: string | undefined): ProviderSummary | undefined {
  return id === undefined ? undefined : catalog?.providers.find(provider => provider.id === id)
}

export function validModel(catalog: HostCatalog, ref: ModelRef | undefined): ModelRef | undefined {
  if (!ref) return
  const provider = findProvider(catalog, ref.providerId)
  if (!provider || !(provider.models.length ? provider.models : [provider.defaultModel]).includes(ref.model)) return undefined
  // A level the owner has since taken away falls back to the model's default rather than failing the send.
  return ref.effort && !thinkingLevels(catalog, ref).includes(ref.effort) ? { providerId: ref.providerId, model: ref.model } : ref
}

/** Saved workspaces a new session may use; one the Host disabled for this run shows only in settings. */
export function startableWorkspaces(catalog: HostCatalog): WorkspaceInfo[] {
  return catalog.workspaces.filter(workspace => workspace.unavailable === undefined)
}

/** The first configured model, preferring the Host default. */
export function defaultModel(catalog: HostCatalog): ModelRef | undefined {
  const preferred = validModel(catalog, catalog.defaults.model)
  if (preferred) return preferred
  const provider = catalog.providers.find(item => item.defaultModel || item.models.length)
  return provider ? { providerId: provider.id, model: provider.defaultModel || provider.models[0]! } : undefined
}

/** The engine and model a pick in a draft can change. */
export type DraftPick = Partial<Pick<ComposerChoice, 'harnessId' | 'accountId' | 'model' | 'config'>>

/**
 * Where every new session starts on the Host computer, when it set one. Other devices cannot see or take back a pin,
 * so each of them carries on from its own last choice.
 */
export function pinnedChoice(catalog: HostCatalog | undefined, access?: PinAccess): DraftPick | undefined {
  if (!catalog?.defaults.pinned || !access || access.legacy || !access.local) return undefined
  return { harnessId: catalog.defaults.harnessId, ...(catalog.defaults.model ? { model: catalog.defaults.model } : {}) }
}

/**
 * What a draft resolves from. A pin stands in for what the device remembers, and a pick in the draft stands in for the pin
 * until the session starts; that pick is never remembered, so a reload or the next draft is back at the pin.
 */
export function draftStart(
  catalog: HostCatalog | undefined,
  memory: Partial<ComposerChoice> | null,
  pick: DraftPick | null,
  access?: PinAccess,
): Partial<ComposerChoice> | null {
  const pin = pinnedChoice(catalog, access)
  const harnessId = pick?.harnessId ?? pin?.harnessId
  const base =
    harnessId && harnessId !== memory?.harnessId
      ? { ...memory, ...pin, ...harnessPicks(memory ?? {}, harnessId), harnessId }
      : pin
        ? { ...memory, ...pin }
        : memory
  const project = projectStart(catalog, base, pick)
  const choice = pin || project || pick ? { ...base, ...project, ...pick } : memory
  const gateway = catalog?.defaults.gateway
  if (!catalog || gateway === undefined || project?.config || pick?.config) return choice
  const resolved = resolveChoice(catalog, choice)
  const harness = findHarness(catalog, resolved.harnessId)
  if (!harness || harness.id !== catalog.defaults.harnessId || harness.capabilities.models.owner === 'latch') return choice
  const modelOption = draftConfig(harness, resolved.config)?.config.find(option => option.category === 'model')
  if (
    !pin
    && (servicePick(catalog, harness, resolved.config)
      || pickedOwnDefault(resolved.config)
      || (modelOption && resolved.config?.[modelOption.id] !== undefined))
  )
    return choice
  const config = gateway ? withServicePick(resolved.config, gateway, modelOption?.id) : withOwnDefault(resolved.config, modelOption?.id)
  return { ...resolved, config }
}

/**
 * The project's 默认模型 for the draft `stored` resolves to, while that model can be used now. It stands in only where
 * nothing was picked: a model this device picked, on Latch 内置 or for a Harness with its own models, is remembered and
 * comes first, as it did before projects had a default.
 */
export function projectDefault(catalog: HostCatalog | undefined, stored: Partial<ComposerChoice> | null): ModelRef | undefined {
  if (!catalog) return undefined
  const { workspaceId } = resolveChoice(catalog, stored)
  return validModel(catalog, catalog.workspaces.find(workspace => workspace.id === workspaceId)?.defaultModel)
}

function projectStart(
  catalog: HostCatalog | undefined,
  base: Partial<ComposerChoice> | null,
  pick: DraftPick | null,
): Partial<ComposerChoice> | undefined {
  const model = pick?.model ? undefined : projectDefault(catalog, base)
  if (!catalog || !model) return undefined
  const resolved = resolveChoice(catalog, { ...base, ...pick })
  const harness = findHarness(catalog, resolved.harnessId)
  if (!harness) return undefined
  // Latch 内置: only a device that has no model of its own yet.
  if (harness.capabilities.models.owner === 'latch') return validModel(catalog, base?.model) ? undefined : { model }
  // A Harness with its own models: only while nothing was picked for it, and Latch can forward the pair.
  const modelOption = draftConfig(harness, resolved.config)?.config.find(option => option.category === 'model')
  if (
    pickedOwnDefault(resolved.config)
    || servicePick(catalog, harness, resolved.config)
    || (modelOption && resolved.config?.[modelOption.id] !== undefined)
  )
    return undefined
  const config = withServicePick(resolved.config, { providerId: model.providerId, model: model.model }, modelOption?.id)
  return servicePick(catalog, harness, config) ? { harnessId: harness.id, config: config! } : undefined
}

/**
 * What 设为新会话默认 writes (`PUT preferences`): the Harness, with the model only on Latch 内置, since a Harness with its
 * own models is pinned alone; null takes the pin back and leaves the Host's fallback Harness as it is.
 */
export function pinDefaults(
  pin: { harness: Pick<HarnessInfo, 'id' | 'capabilities'>; model?: ModelRef | undefined } | null,
): { harnessId: string; model?: ModelRef; pinned: true } | { pinned: false } {
  if (!pin) return { pinned: false }
  const { harness, model } = pin
  return { harnessId: harness.id, ...(harness.capabilities.models.owner === 'latch' && model ? { model } : {}), pinned: true }
}

/** The value of 「上次所用」 in 设置 › Harness › 新会话默认. */
export const LAST_USED = '~last'

/** 设置 › Harness › 新会话默认: the pin 设为新会话默认 writes, read the way a draft on the Host computer reads it. */
export interface DefaultHarnessChoice {
  /** `LAST_USED` or the pinned Harness's ID. */
  value: string
  /** What can be pinned: saved Harnesses that can start now. */
  options: EngineEntry[]
  /** The pinned Harness while it or its model cannot start, so the pin is not applied. */
  unavailable?: { id: string; label: string }
  /** What a new session here starts on now: the pin, or this device's last choice while there is none to apply. */
  now?: string
  /** What schedules and sessions created through the API without a Harness run on (`defaults.harnessId`). */
  fallback?: string
}

export function defaultHarnessChoice(
  catalog: HostCatalog,
  memory: Partial<ComposerChoice> | null,
  access: PinAccess,
): DefaultHarnessChoice {
  const label = (id: string) => {
    const harness = findHarness(catalog, id)
    return harness ? harnessName(harness) : id
  }
  const options = engineEntries(catalog).filter(entry => entry.harness.status === 'ready' && !entry.harness.offer && !entry.disabledReason)
  const pinned = catalog.defaults.pinned ? catalog.defaults.harnessId : undefined
  const held = catalog.defaults.pinnedUnavailable
  const now = resolveChoice(catalog, draftStart(catalog, memory, null, access)).harnessId
  return {
    value: pinned ?? held ?? LAST_USED,
    options,
    ...(held !== undefined && !pinned ? { unavailable: { id: held, label: label(held) } } : {}),
    ...(now !== undefined ? { now: label(now) } : {}),
    fallback: label(catalog.defaults.harnessId),
  }
}

/** Whether the draft shows exactly the pinned start. An engine with its own models is the engine alone. */
export function isPinnedChoice(
  catalog: HostCatalog,
  harness: Pick<HarnessInfo, 'id' | 'capabilities'>,
  model: ModelRef | undefined,
): boolean {
  const pinned = pinnedChoice(catalog, { legacy: false, local: true })
  if (pinned?.harnessId !== harness.id) return false
  return (
    harness.capabilities.models.owner !== 'latch' || (model !== undefined && pinned.model !== undefined && sameModel(model, pinned.model))
  )
}

/**
 * The mode follows from where the session runs, and nobody picks it. With no project and no folder the owner set, a
 * harness that can chat does: Latch 内置 cannot run commands, so a new empty folder would give it nothing to work on.
 * One that cannot chat gets that folder from the Host.
 */
function startMode(catalog: HostCatalog, harness: HarnessInfo | undefined, workspaceId: string | undefined): TaskMode {
  const modes = harness?.modes.length ? harness.modes : (['chat', 'agent'] as TaskMode[])
  const noFolder = catalog.sessionFolders === true && (workspaceId ?? 'default') === 'default'
  if (noFolder && modes.includes('chat')) return 'chat'
  return modes.includes('agent') ? 'agent' : modes[0]!
}

/**
 * What 不选项目 will do for this Harness, where the Host has no folder set: one kind of sentence for both kinds, the
 * Harness and what it does.
 */
export function noProjectLine(harness: Pick<HarnessInfo, 'modes' | 'capabilities'> | undefined): string {
  if (!harness) return CHOICE_COPY.newFolder
  return harness.modes.includes('chat') ? CHOICE_COPY.chatsOnly(harnessName(harness)) : CHOICE_COPY.startsInNewFolder(harnessName(harness))
}

// A fork or pending request can still name a bound account after the Host has removed its catalogue entry.
const BOUND_ACCOUNT_ID = /^(?:account-[0-9a-f]{24}|cursor-key-[0-9a-f]{8}-[0-9a-f-]{27})$/u

/** Reconcile remembered choices with the catalogue and keep a missing selected account blocked. */
export function resolveChoice(catalog: HostCatalog | undefined, stored: Partial<ComposerChoice> | null): ComposerChoice {
  if (!catalog) return { mode: stored?.mode ?? 'agent' }
  const entries = engineEntries(catalog)
  const usable = entries.filter(entry => entry.harness.status === 'ready').map(entry => entry.harness)
  // This device's last engine, otherwise the first it can start. Nothing is asked: the first send says what will run. One
  // found too old after it was chosen stays chosen: the person picked it, and the input says what to upgrade.
  const selected = entries.find(entry => entry.harness.id === stored?.harnessId)?.harness
  const id = stored?.harnessId
  const missingAccount = !selected && id && (stored?.accountId === id || BOUND_ACCOUNT_ID.test(id)) ? id : undefined
  const harness = selected ?? (missingAccount ? undefined : (usable.find(item => !item.account) ?? usable[0]))
  const workspaces = startableWorkspaces(catalog)
  const named =
    workspaces.find(item => item.id === stored?.workspaceId)
    ?? workspaces.find(item => item.id === catalog.defaults.workspaceId)
    ?? workspaces[0]
  // With the Host's own start directory, 'default' means no folder was picked yet, and a saved project is a better guess.
  const skipped = stored?.projectSkipped === true
  const workspace =
    named?.id === 'default' && !skipped && catalog.sessionFolders ? (workspaces.find(item => item.id !== 'default') ?? named) : named
  const model = harness?.capabilities.models.owner === 'latch' ? (validModel(catalog, stored?.model) ?? defaultModel(catalog)) : undefined
  // Picks belong to the Harness they were made for, and only what it still offers stays picked.
  const own = harness && (harness.id === stored?.harnessId ? stored?.config : stored?.otherPicks?.[harness.id])
  const service = servicePick(catalog, harness, own)
  const picks = harness ? startConfig(harness, own) : []
  // Chosen, not merely absent: it stays through a repair of the picks, as a service pick does.
  const ownDefault = !service && harness?.capabilities.models.owner !== 'latch' && (harness?.account || pickedOwnDefault(own))
  // A remembered Harness that cannot start now keeps its picks for when it can.
  const away = stored?.harnessId && stored.harnessId !== harness?.id && stored.config ? { [stored.harnessId]: stored.config } : {}
  const others = Object.entries({ ...stored?.otherPicks, ...away }).filter(([id]) => id !== harness?.id)
  return {
    mode: startMode(catalog, harness, workspace?.id),
    ...(harness
      ? { harnessId: harness.id, ...(harness.account ? { accountId: harness.id } : {}) }
      : missingAccount
        ? { harnessId: missingAccount, accountId: missingAccount, ...(stored?.config ? { config: stored.config } : {}) }
        : {}),
    ...(workspace ? { workspaceId: workspace.id } : {}),
    ...(model ? { model } : {}),
    ...(picks.length || service || ownDefault
      ? {
          config: ownDefault
            ? withOwnDefault(Object.fromEntries(picks.map(pick => [pick.configId, pick.value])))
            : withServicePick(Object.fromEntries(picks.map(pick => [pick.configId, pick.value])), service)!,
        }
      : {}),
    ...(others.length ? { otherPicks: Object.fromEntries(others) } : {}),
    ...(skipped && workspace?.id === 'default' ? { projectSkipped: true } : {}),
  }
}

/** How many usable Git repository folders a saved project currently has, as read by the Host. */
export function projectGitFolderCount(project: WorkspaceInfo | undefined): number {
  if (!project || project.unavailable) return 0
  if (project.folders?.length) {
    const withBranch = project.folders.filter(folder => !folder.unavailable && folder.branch !== undefined).length
    if (withBranch > 0) return withBranch
    return project.folders.length === 1 && project.branch !== undefined ? 1 : 0
  }
  return project.branch !== undefined ? 1 : 0
}

/**
 * The project a new session could start in a new worktree (or multi-repo bundle) of: a saved project with at least one
 * Git repository folder whose branch the Host read, for a session that reads and writes files and is not a fork.
 */
export function worktreeProject(
  catalog: HostCatalog | undefined,
  choice: ComposerChoice,
  forking: boolean,
  start?: WorktreeStart | null,
): WorkspaceInfo | undefined {
  if (!catalog || forking || choice.mode !== 'agent' || choice.workspaceId === undefined || choice.workspaceId === 'default')
    return undefined
  const project = catalog.workspaces.find(item => item.id === choice.workspaceId)
  // A temporary loss of branch metadata must not turn an explicit selection into a start in the source folders.
  return project && (start?.from === 'selected-head' || projectGitFolderCount(project) > 0) ? project : undefined
}

/**
 * Nothing on this computer can run a session yet, so the page says what to install. Only where a definition can be saved
 * and a service added; a service that is saved but held back has its own way out.
 */
export function nothingInstalled(
  block: StartBlock | null,
  catalog: HostCatalog | undefined,
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin'>,
): boolean {
  if (block?.kind !== 'model-required' || block.action !== undefined || !catalog || access.legacy || !access.local || !access.admin)
    return false
  return !engineEntries(catalog).some(entry => entry.harness.status === 'ready' && entry.harness.capabilities.tools.shell)
}

/**
 * The first open on this Mac (J9): nothing records one, so it is this Mac's app with no session yet, where something
 * that runs commands was found. The page then lists what was found before the input. With nothing found the install
 * card (`nothingInstalled`) speaks instead; the two never show together.
 */
export function listsFoundHarnesses(
  catalog: HostCatalog | undefined,
  sessions: number,
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin'>,
): boolean {
  if (!catalog || sessions > 0 || access.legacy || !access.local || !access.admin) return false
  return engineEntries(catalog).some(entry => entry.harness.status === 'ready' && entry.harness.capabilities.tools.shell)
}

/**
 * `hint` and `action`: what the setup card says to do and its button, when a configured service is held back rather than
 * missing (its address is not confirmed, or it has no key), so the card does not ask for another service.
 */
export type StartBlock =
  | { kind: 'project-required'; message: string }
  | { kind: 'harness-unavailable'; message: string }
  | { kind: 'model-required'; message: string; hint?: string; action?: string; settable?: false }

/** The Host checks the number of roots that will actually join this session. */
export function harnessFolderLimit(
  project: WorkspaceInfo | undefined,
  harness: HarnessInfo | undefined,
  selectedCount?: number,
  display: 'menu' | 'start' = 'start',
): string | undefined {
  const count = selectedCount ?? project?.folders?.length ?? 1
  const max = harness?.projectFolders?.access === 'all' ? harness.projectFolders.max : undefined
  if (!harness || max === undefined || count <= max) return undefined
  if (selectedCount !== undefined) return CHOICE_COPY.selectedLimit(harnessName(harness), max, count)
  return display === 'menu' ? CHOICE_COPY.folderLimit(max, count) : CHOICE_COPY.projectTooBig(count, harnessName(harness), max)
}

/** Why a new session cannot start with this choice, or null when it can. */
export function startBlock(snapshot: AppSnapshot, choice: ComposerChoice, selectedRepositories?: readonly string[]): StartBlock | null {
  const catalog = snapshot.catalog
  if (!catalog) {
    // A Host from before the catalog has no model-service pages to send anyone to.
    if (snapshot.execution?.modelConfigurationRequired)
      return {
        kind: 'model-required',
        message: CHOICE_COPY.oldHost,
        hint: CHOICE_COPY.oldHostHint,
        settable: false,
      }
    if (snapshot.execution?.ready === false) return { kind: 'harness-unavailable', message: CHOICE_COPY.executionDown }
    return null
  }
  if (
    choice.workspaceId
    && choice.workspaceId !== 'default'
    && !catalog.workspaces.some(row => row.id === choice.workspaceId && row.unavailable === undefined)
  )
    return { kind: 'project-required', message: CHOICE_COPY.missingProject }
  const harness = catalog.harnesses.find(item => item.id === choice.harnessId)
  if (!harness) {
    const builtin = builtinHarness(catalog)
    return {
      kind: 'harness-unavailable',
      message:
        choice.accountId && choice.harnessId === choice.accountId
          ? CHOICE_COPY.accountUnavailable
          : builtin?.status === 'unavailable' && builtin.statusMessage
            ? builtin.statusMessage
            : CHOICE_COPY.noHarness,
    }
  }
  if (harness.status !== 'ready')
    return { kind: 'harness-unavailable', message: harness.statusMessage || CHOICE_COPY.harnessDown(harnessName(harness)) }
  if (choice.mode !== 'chat') {
    const project = catalog.workspaces.find(item => item.id === choice.workspaceId)
    if (project?.unavailable) return { kind: 'harness-unavailable', message: project.unavailable }
    const limit = harnessFolderLimit(project, harness, selectedRepositories?.length)
    if (limit) return { kind: 'harness-unavailable', message: limit }
  }
  if (harness.capabilities.models.owner === 'latch' && !choice.model) {
    const held = heldBackService(catalog, snapshot.hostName)
    return held
      ? { kind: 'model-required', message: CHOICE_COPY.noUsableService(held.message), hint: held.hint, action: CHOICE_COPY.openServices }
      : { kind: 'model-required', message: CHOICE_COPY.noService }
  }
  if (
    catalog.defaults.gatewayUnavailable
    && catalog.defaults.harnessId === harness.id
    && !servicePick(catalog, harness, choice.config)
    && !pickedOwnDefault(choice.config)
    && !startConfig(harness, choice.config).some(pick =>
      harness.catalogue?.options.some(option => option.id === pick.configId && option.category === 'model'),
    )
  )
    return { kind: 'model-required', message: COMPOSER_WORDS.previousService, action: COMPOSER_WORDS.services }
  return null
}

export function sessionHarness(catalog: HostCatalog | undefined, summary: TaskSummary | undefined): HarnessInfo | undefined {
  return summary && catalog?.harnesses.find(harness => harness.id === summary.harnessId)
}

/**
 * The account a session runs as: another definition of its preset after a switch (`TaskSummary.account`), else the one
 * that owns it. What names the session's Harness, its limits and its model list follow this; capabilities stay the owner's.
 */
export function runningHarness(catalog: HostCatalog | undefined, summary: TaskSummary | undefined): HarnessInfo | undefined {
  const running = summary?.account && catalog?.harnesses.find(harness => harness.id === summary.account)
  return running || sessionHarness(catalog, summary)
}

/**
 * The harness a session runs on, for its row: the catalog's facts, or, for one no longer listed (a removed agent), its ID
 * and the icon of the preset that ID was made from. A row describes the session, not the agent's state now, so its tile
 * never draws whether the harness is currently usable.
 */
export interface TaskHarness {
  id: string
  label: string
  mark?: string | undefined
}
export function taskHarness(snapshot: Pick<AppSnapshot, 'catalog'>, task: TaskSummary): TaskHarness {
  const known = runningHarness(snapshot.catalog, task)
  return known
    ? { id: known.id, label: harnessName(known), mark: known.capabilities.display.mark }
    : { id: task.harnessId, label: task.harnessId, mark: task.harnessId ? presetOf(task.harnessId, HARNESS_MARKS) : undefined }
}

/**
 * Whether a session owned by `owner` can move to `other` in place: another account of the same preset, on a Harness
 * that switches accounts within a session. Such accounts are offered in the model panel, not as 「换到 X 继续」.
 */
function switchesInPlace(owner: HarnessInfo | undefined, other: HarnessInfo): boolean {
  return owner?.capabilities.models.accountSwitch === true && owner.presetId !== undefined && other.presetId === owner.presetId
}

/**
 * The other Harnesses a session can go on with (「换到 X 继续」): ready ones other than its own and the account it runs
 * as. Another account it can switch to in place is chosen in the model panel instead.
 */
export function moveTargets(catalog: HostCatalog, summary: TaskSummary, owner: HarnessInfo | undefined): HarnessInfo[] {
  return catalog.harnesses.filter(
    harness =>
      harness.id !== summary.harnessId && harness.id !== summary.account && harness.status === 'ready' && !switchesInPlace(owner, harness),
  )
}

/**
 * The accounts a session can run as, in the model panel: ready definitions of the owner's preset, the one it runs as
 * first. Empty when the Harness does not switch accounts in a session or there is no other.
 */
export function sessionAccounts(
  catalog: HostCatalog | undefined,
  owner: HarnessInfo | undefined,
  running: HarnessInfo | undefined,
): HarnessInfo[] {
  if (!catalog || !owner || !running || owner.capabilities.models.accountSwitch !== true || !owner.presetId) return []
  // A preset only on offer is not saved yet, and the Host moves a session only to a saved, enabled definition.
  const others = catalog.harnesses.filter(
    harness => harness.id !== running.id && harness.status === 'ready' && !harness.offer && switchesInPlace(owner, harness),
  )
  return others.length ? [running, ...others] : []
}

/**
 * Ready saved accounts of the same preset that share `harness`'s session store (`sessionStore`), for personal Agent
 * settings where switching accounts must stay on one native session store. Includes `harness` itself even when
 * currently unavailable so a person can move an Agent off a disabled account onto another ready shared account.
 */
export function sharedStoreAccounts(
  catalog: HostCatalog | undefined,
  harness: HarnessInfo | undefined,
  workspaceId?: string,
): HarnessInfo[] {
  if (!catalog || !harness?.presetId || !harness.sessionStore) return []
  const entries = workspaceId !== undefined ? engineEntries(catalog, workspaceId) : engineEntries(catalog)
  const ready = entries
    .filter(
      entry =>
        !entry.disabledReason
        && entry.harness.status === 'ready'
        && !entry.harness.offer
        && entry.harness.presetId === harness.presetId
        && entry.harness.capabilities.models.accountSwitch === true
        && entry.harness.sessionStore === harness.sessionStore,
    )
    .map(entry => entry.harness)
  const accounts = ready.some(item => item.id === harness.id) ? ready : [harness, ...ready]
  return accounts.length > 1 && accounts.some(item => item.account) ? accounts : []
}

/**
 * Whether replies come from the built-in demo model: a harness on Host models whose
 * provider is a demo provider. Agents and real providers are never labelled demo,
 * even on a Host started in demo mode. Without a catalog the Host-wide flag decides.
 */
export function usesDemoModel(snapshot: AppSnapshot, harnessId: string | undefined, providerId: string | undefined): boolean {
  const catalog = snapshot.catalog
  if (!catalog) return snapshot.demo
  if (findHarness(catalog, harnessId)?.capabilities.models.owner !== 'latch') return false
  return findProvider(catalog, providerId ?? catalog.defaults.model?.providerId)?.kind === 'demo'
}

export function sessionModel(summary: TaskSummary | undefined): ModelRef | undefined {
  return summary?.providerId && summary.model
    ? { providerId: summary.providerId, model: summary.model, ...(summary.effort ? { effort: summary.effort } : {}) }
    : undefined
}

const choiceKey = (api: HostRef, deviceId: string) => `latch.composer.${storageScope(api)}.${deviceId}`

export function readChoice(api: HostRef, deviceId: string): Partial<ComposerChoice> | null {
  try {
    const value: unknown = JSON.parse(storageGet(choiceKey(api, deviceId)) ?? 'null')
    if (typeof value !== 'object' || value === null) return null
    const item = value as Record<string, unknown>
    const model = item.model as Record<string, unknown> | undefined
    return {
      ...(item.mode === 'chat' || item.mode === 'agent' ? { mode: item.mode } : {}),
      ...(typeof item.harnessId === 'string' ? { harnessId: item.harnessId } : {}),
      ...(typeof item.accountId === 'string' && item.accountId === item.harnessId ? { accountId: item.accountId } : {}),
      ...(typeof item.workspaceId === 'string' ? { workspaceId: item.workspaceId } : {}),
      ...(model && typeof model.providerId === 'string' && typeof model.model === 'string'
        ? {
            model: {
              providerId: model.providerId,
              model: model.model,
              ...(typeof model.effort === 'string' && MODEL_EFFORT.test(model.effort) ? { effort: model.effort } : {}),
            },
          }
        : {}),
      ...(item.projectSkipped === true ? { projectSkipped: true } : {}),
      ...(configRecord(item.config) ? { config: configRecord(item.config)! } : {}),
      ...(otherPicks(item.otherPicks) ? { otherPicks: otherPicks(item.otherPicks)! } : {}),
    }
  } catch {
    return null
  }
}

/** Picks as stored: a few strings by option ID, nothing else. */
function configRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0].length <= 128 && entry[1].length <= 1024,
  )
  return entries.length && entries.length <= 16 ? Object.fromEntries(entries) : undefined
}

/** Other Harnesses' picks as stored: a few records by Harness ID. */
function otherPicks(value: unknown): Record<string, Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>).flatMap(([id, picks]) => {
    const record = id.length <= 128 ? configRecord(picks) : undefined
    return record ? [[id, record] as const] : []
  })
  return entries.length && entries.length <= 16 ? Object.fromEntries(entries) : undefined
}

export function writeChoice(api: HostRef, deviceId: string, choice: ComposerChoice): void {
  storageSet(choiceKey(api, deviceId), JSON.stringify(choice))
}

const worktreeHabitKey = (api: HostRef, deviceId: string) => `latch.worktree-habit.${storageScope(api)}.${deviceId}`
/** Projects remembered at most; the oldest choice goes first. */
const WORKTREE_HABITS = 64

/**
 * The projects (by ID) whose last new session on this device started in a new worktree: only whether to use one, never
 * the start point, which names that project's branches. Unreadable or malformed storage remembers none.
 */
export function readWorktreeHabit(api: HostRef, deviceId: string): string[] {
  try {
    const value: unknown = JSON.parse(storageGet(worktreeHabitKey(api, deviceId)) ?? 'null')
    if (typeof value !== 'object' || value === null || (value as { version?: unknown }).version !== 1) return []
    const projects = (value as { projects?: unknown }).projects
    return Array.isArray(projects)
      ? projects.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(-WORKTREE_HABITS)
      : []
  } catch {
    return []
  }
}

/** Remembers whether the project's last new session started in a new worktree; returns the projects now remembered. */
export function writeWorktreeHabit(api: HostRef, deviceId: string, projectId: string, worktree: boolean): string[] {
  const projects = readWorktreeHabit(api, deviceId).filter(id => id !== projectId)
  if (worktree && projectId.length <= 128) projects.push(projectId)
  const kept = projects.slice(-WORKTREE_HABITS)
  storageSet(worktreeHabitKey(api, deviceId), kept.length ? JSON.stringify({ version: 1, projects: kept }) : null)
  return kept
}
