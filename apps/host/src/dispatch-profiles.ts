import { MODE_CONFIG_ID } from '@latch-code/core'
import {
  BUILTIN_MODE_TIERS,
  LADDER_MODE,
  MODEL_EFFORT,
  modelIdKey,
  pairRoute,
  type DeviceScope,
  type DispatchCatalog,
  type DispatchChoice,
  type DispatchHarness,
  type DispatchModel,
  type DispatchProfile,
  type HarnessInfo,
  type ModeTier,
  type ModelRef,
  type ProviderSummary,
  type SessionConfigOption,
  type TeamPresetLead,
  type TeamRoleSlot,
  type TeamStartConfig,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { looksSecret } from './custom-agents.ts'
import { HARNESS_ID, PROJECT_ID } from './work-items.ts'

type Role = TeamPresetLead | TeamRoleSlot
type Permission = NonNullable<DispatchProfile['permission']>
type Start = { model?: ModelRef; config?: TeamStartConfig; ownModel?: true }
type Options = readonly SessionConfigOption[]
type Model = {
  choice: DispatchModel
  service?: ModelRef
  pick?: TeamStartConfig[number]
  options: Options
}

const permissionLabels = { ask: '先问你', plan: '只看不改', rule: '允许常规编辑' }
const serviceId = ({ providerId, model }: ModelRef) => JSON.stringify(['service', providerId, model])
const ownId = (pick?: TeamStartConfig[number]) => JSON.stringify(pick ? ['own', pick.configId, pick.value] : ['own'])
const unavailable = () => new AppError(409, 'dispatch-profile-unavailable', '派活设置已不可用，请重新选择运行方式、模型和权限。')
const usable = (value: string) => !!value && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value) && !looksSecret(value)
const available = (item: SessionConfigOption['options'][number]) => !item.unavailable && usable(item.value)
// A reported model or thinking option must never be interpretable as a permission override.
const selectable = (option: SessionConfigOption) =>
  option.id.length <= 128 && usable(option.id) && option.id !== MODE_CONFIG_ID && !option.id.startsWith('~')
const thinking = (options: Options) => options.find(option => option.category === 'thought_level' && selectable(option))
/** Claude's fast mode (`fast`: `on` / `off`) costs more than the plan: only a person in the session turns it on, never a dispatch. */
const paidFast = (option: SessionConfigOption) => option.id === 'fast' && option.options.some(item => item.value === 'on')
const speeds = (options: Options) =>
  options.find(
    option =>
      ['speed', 'fast', 'service_tier'].includes(option.id)
      && (!option.category || option.category === 'model_config')
      && !paidFast(option),
  )

function effortChoices(options: Options): DispatchChoice[] {
  return (thinking(options)?.options ?? [])
    .filter(item => available(item) && item.value.length <= 256 && item.value !== '~default')
    .map(item => ({ id: item.value, label: usable(item.name) ? item.name : item.value }))
}

function permissions(harness: HarnessInfo, mayEdit: boolean) {
  const result = new Map<Permission, string>()
  const reported = harness.catalogue?.options.find(option => option.category === 'mode')
  const builtin = harness.capabilities.models.owner === 'latch'
  const modes = builtin ? Object.keys(BUILTIN_MODE_TIERS) : (harness.permission?.modes ?? [])
  const tiers: Readonly<Record<string, ModeTier>> | undefined = builtin ? BUILTIN_MODE_TIERS : harness.permission?.modeTiers
  for (const value of modes) {
    if (!builtin && harness.permission?.readback !== 'mode') continue
    if (reported && !reported.options.some(item => item.value === value && available(item))) continue
    const tier = tiers?.[value]?.tier
    if ((tier === 'plan' || tier === 'ask' || (tier === 'rule' && mayEdit)) && !result.has(tier)) result.set(tier, value)
  }
  return result
}

function modelChoices(harness: HarnessInfo, providers: readonly ProviderSummary[], selected?: ReadonlySet<string>) {
  const result = new Map<string, Model>()
  const { models } = harness.capabilities
  const catalogue = harness.catalogue
  const own = catalogue?.options.find(option => option.category === 'model' && selectable(option))
  const known = new Set<string>()
  function add(choice: DispatchChoice, options: Options, start: Pick<Model, 'service' | 'pick'>, efforts = effortChoices(options)) {
    if (choice.id.length > 1024 || !usable(choice.id) || !usable(choice.label)) return
    result.set(choice.id, { choice: { ...choice, ...(efforts.length ? { efforts } : {}) }, options, ...start })
  }
  if (models.owner === 'harness') {
    add({ id: ownId(), label: '使用 Harness 自有默认模型' }, catalogue?.options ?? [], {})
    if (own && catalogue) {
      const listed = new Set(own.options.map(item => item.value))
      const byModel = new Map(catalogue.perModel.map(item => [item.model, item.options]))
      const extra = (harness.customModels ?? []).filter(value => !listed.has(value))
      for (const item of [...own.options, ...extra.map(value => ({ value, name: value }))]) {
        if (item.value.length > 1024) continue
        const pick = { configId: own.id, value: item.value }
        const id = ownId(pick)
        if (selected && !selected.has(id) && !models.knownOnly) continue
        if (!available(item)) continue
        if (models.knownOnly) {
          known.add(modelIdKey(item.value))
          known.add(modelIdKey(item.name))
          if (selected && !selected.has(id)) continue
        }
        const options = item.value === own.currentValue ? catalogue.options : byModel.get(item.value)
        add({ id, label: item.name || item.value }, options ?? [], { pick })
      }
    }
  }
  const byService = new Map(harness.serviceOptions?.map(item => [serviceId(item), item.options]))
  for (const provider of providers) {
    const route = pairRoute(harness.capabilities, provider)
    if (route.kind !== 'direct' && route.kind !== 'passthrough' && route.kind !== 'translate') continue
    if (!PROJECT_ID.test(provider.id)) continue
    for (const model of provider.models) {
      const service = { providerId: provider.id, model }
      const id = serviceId(service)
      if (selected && !selected.has(id)) continue
      if (!usable(model) || model.length > 200 || (models.knownOnly && !known.has(modelIdKey(model)))) continue
      const choice = { id, label: `${provider.name} · ${model}` }
      if (models.owner === 'latch') {
        const levels = provider.modelCapabilities?.[model]?.thinking ?? []
        add(
          choice,
          [],
          { service },
          levels.filter(level => MODEL_EFFORT.test(level)).map(id => ({ id, label: id })),
        )
      } else {
        add(choice, byService.get(choice.id) ?? [], { service })
      }
    }
  }
  return result
}

/** The caller supplies only trusted, confirmed drivers and currently usable providers. Rebuild at execution time. */
export function buildDispatchProfiles(input: {
  harnesses: readonly HarnessInfo[]
  providers: readonly ProviderSummary[]
  defaultHarnessId: string
  defaultModel?: (harness: HarnessInfo) => ModelRef | undefined
  scopes: readonly DeviceScope[]
  /** During a recheck only re-materialize the choices in this answer, plus the effective default. */
  selected?: readonly DispatchProfile[]
}) {
  const mayEdit = input.scopes.includes('approve:standard')
  const engines = new Map<
    string,
    {
      harness: HarnessInfo
      options: Map<string, Model>
      modes: Map<Permission, string>
      initial?: Model
      fallback?: ModelRef
    }
  >()
  const harnesses: DispatchHarness[] = []
  for (const harness of input.harnesses) {
    if (!HARNESS_ID.test(harness.id) || harness.status !== 'ready' || !harness.modes.includes('agent') || harness.offer) continue
    const builtin = harness.capabilities.models.owner === 'latch'
    if (builtin ? harness.level !== 'L1' : !harness.editable) continue
    // Only the verified ladder can describe a CLI default. A profile with a wider starting mode is not dispatchable.
    const start = harness.permission?.startMode
    if (!builtin && start) {
      const tier = harness.permission?.modeTiers?.[start]?.tier
      if (tier !== 'ask' && tier !== 'plan') continue
    }
    const picks = input.selected?.filter(p => p.harnessId === harness.id)
    if (picks && !picks.length) continue
    const fallback = input.defaultModel?.(harness)
    const selected = picks && new Set(picks.flatMap(p => (p.modelId ? [p.modelId] : [])))
    if (fallback) selected?.add(serviceId(fallback))
    const options = modelChoices(harness, input.providers, selected)
    if (!options.size) continue
    const modes = permissions(harness, mayEdit)
    const initial = options.get(fallback ? serviceId(fallback) : ownId())
    engines.set(harness.id, { harness, options, modes, ...(initial ? { initial } : {}), ...(fallback ? { fallback } : {}) })
    harnesses.push({
      id: harness.id,
      label: harness.capabilities.display.label,
      ...(initial?.service ? { defaultModelLabel: initial.service.model } : {}),
      models: Array.from(options.values(), item => item.choice),
      permissions: Array.from(modes.keys(), id => ({ id, label: permissionLabels[id] })),
      ...(initial?.choice.efforts ? { efforts: initial.choice.efforts } : {}),
    })
  }
  const catalog: DispatchCatalog = { harnesses, defaultHarnessId: input.defaultHarnessId }

  function resolve(profile: DispatchProfile, role?: Role): Start {
    const engine = engines.get(profile.harnessId)
    if (!engine) throw unavailable()
    const { harness, options, modes, initial, fallback } = engine
    const builtin = harness.capabilities.models.owner === 'latch'
    const selected = profile.modelId === undefined ? initial : options.get(profile.modelId)
    if (!selected && (profile.modelId !== undefined || fallback)) throw unavailable()
    const config: TeamStartConfig = []
    if (selected?.pick) config.push({ ...selected.pick })
    if (profile.effort !== undefined) {
      if (!selected?.choice.efforts?.some(item => item.id === profile.effort)) throw unavailable()
      if (!builtin) {
        const option = thinking(selected.options)
        if (!option) throw unavailable()
        config.push({ configId: option.id, value: profile.effort })
      }
    }
    if (role) addSpeed(config, role, harness.id, selected?.options ?? [])
    if (profile.permission !== undefined) {
      if (profile.permission === 'rule' && !mayEdit)
        throw new AppError(403, 'scope-required', '这台设备需要有批准常规操作的权限才能允许常规编辑。')
      const value = modes.get(profile.permission)
      if (!value) throw unavailable()
      config.push({ configId: builtin ? MODE_CONFIG_ID : LADDER_MODE, value })
    }
    if (new Set(config.map(pick => pick.configId)).size !== config.length) throw unavailable()
    const start: Start = config.length ? { config } : {}
    if (profile.modelId === undefined && !config.length && !profile.effort) return start
    if (selected?.service) {
      const effort = profile.effort ?? (profile.modelId === undefined ? fallback?.effort : undefined)
      start.model = { ...selected.service, ...(builtin && effort ? { effort } : {}) }
    } else if (profile.modelId !== undefined) start.ownModel = true
    return start
  }

  /** Preserve concrete stale picks so the review can request a replacement. A portable hint is used only where supported. */
  function fromPreset(role: Role, harnessId: string): DispatchProfile {
    const engine = engines.get(harnessId)
    const profile: DispatchProfile = { harnessId }
    const same = role.harnessId === harnessId
    const config = same ? role.config : undefined
    const listed = engine?.harness.catalogue?.options
    const modelOption = listed?.find(option => option.category === 'model')
    const own = config?.find(item => item.configId === (modelOption?.id ?? 'model'))
    if (same && role.model) profile.modelId = serviceId(role.model)
    else if (own || (same && role.ownModel)) profile.modelId = ownId(own)
    if (profile.modelId && (profile.modelId.length > 1024 || !usable(profile.modelId))) profile.modelId = 'unavailable'
    const model = profile.modelId === undefined ? engine?.initial : engine?.options.get(profile.modelId)
    const thought = thinking(model?.options ?? [])
    const picked = config?.find(item => item.configId === thought?.id || ['thinking', 'reasoning_effort'].includes(item.configId))
    const effort =
      (same ? role.model?.effort : undefined)
      ?? picked?.value
      ?? model?.choice.efforts?.find(item => item.id.toLowerCase() === role.thinking)?.id
    if (effort !== undefined && effort !== '~default') profile.effort = effort.length <= 256 && usable(effort) ? effort : 'unavailable'
    const mode = listed?.find(option => option.category === 'mode')
    const pickedMode = config?.find(item => item.configId === mode?.id || item.configId === MODE_CONFIG_ID || item.configId === LADDER_MODE)
    const tiers = engine?.harness.permission?.modeTiers
    const tier = role.permissionTier ?? (pickedMode && (harnessId === 'standard' ? pickedMode.value : tiers?.[pickedMode.value]?.tier))
    if (tier === 'plan' || tier === 'ask' || tier === 'rule') profile.permission = tier
    else if (pickedMode && !tier) throw unavailable()
    return profile
  }
  /** What every offered choice would start, which its ID and label in the catalogue need not tell. For comparing only. */
  const starts = () =>
    Array.from(engines, ([id, { options, modes, initial, fallback }]) => ({
      id,
      models: Array.from(options, ([model, item]) => [model, item.service ?? null, item.pick ?? null, thinking(item.options)?.id ?? null]),
      modes: [...modes],
      initial: initial?.choice.id ?? null,
      fallback: fallback ?? null,
    }))
  return { catalog, resolve, fromPreset, starts }
}

function addSpeed(config: TeamStartConfig, role: Role, harnessId: string, options: Options) {
  const speed = speeds(options)
  if (!speed) return
  const raw = role.harnessId === harnessId && role.config?.find(item => item.configId === speed.id)
  if (!raw && !role.speed) return
  const wanted = role.speed === 'fast' ? ['fast', 'priority', 'true', 'on', '1'] : ['standard', 'normal', 'default', 'false', 'off', '0']
  const value = speed.options.find(item => available(item) && (raw ? item.value === raw.value : wanted.includes(item.value.toLowerCase())))
  if (value) config.push({ configId: speed.id, value: value.value })
}
