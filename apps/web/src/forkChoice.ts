import type { HarnessInfo, HostCatalog, ModelRef, ModeTier, PermissionTier, SessionConfigOption, TaskDetail } from '@latch-code/protocol'
import { thinkingWord } from './composer/modelReasoning.ts'
import { TIER_ORDER } from './composer/permission.ts'
import {
  draftConfig,
  findHarness,
  harnessName,
  harnessPicks,
  offers,
  resolveChoice,
  servicePick,
  thinkingLevels,
  validModel,
  withServicePick,
  type ComposerChoice,
} from './composerChoice.ts'
import { defineCopy, formatList } from './core/i18n.ts'
import { MODE_COPY } from './core/securityCopy.ts'

/** The first user message sent to a fork when the editor is empty. */
export const FORK_CONTINUATION_PROMPT = '请接着这个会话继续。'

/** What a fork's draft says it could not take from its source. The source's names stay as they were. */
const FORK_COPY = defineCopy(
  {
    model: (name: string) => `模型「${name}」`,
    thinking: (name: string) => `思考「${name}」`,
    permission: (name: string) => `权限「${name}」`,
    list: (items: readonly string[]) => (items.length > 2 ? `${items.slice(0, -1).join('、')}与${items.at(-1)}` : items.join('与')),
    /** What a fork's draft could not take from its source's model and thinking level. */
    lost: (items: string, harness: string) => `没有沿用来源会话的${items}：${harness} 在这里不能选。`,
    /** What it can take only once the Harness's options are read, whether that read is running, failed or not asked for. */
    pending: (items: string, harness: string) => `来源会话的${items}要等读到 ${harness} 的选项后才能沿用。`,
  },
  {
    model: name => `model “${name}”`,
    thinking: name => `thinking “${name}”`,
    permission: name => `permissions “${name}”`,
    list: items => formatList(items),
    lost: (items, harness) => `Didn’t keep the source session’s ${items}: ${harness} can’t choose them here.`,
    pending: (items, harness) => `The source session’s ${items} carry over once ${harness}’s options are read.`,
  },
)

/** One of the source's own options when it was forked: its ID there, the value and that value's name. */
interface SourcePick {
  id: string
  value: string
  name: string
}

/**
 * What the source session ran with when it was forked, for its draft to keep where the draft's Harness offers the same.
 * `service`: a model of a saved service, the built-in Harness's with its thinking level or the one Latch forwarded the
 * Harness's requests to. `mode.tier`: Latch's word for the mode, when it knows the mode.
 */
export interface ForkSource {
  harnessId: string
  service?: ModelRef
  model?: SourcePick
  thinking?: SourcePick
  mode?: SourcePick & { tier?: PermissionTier }
  /** The Harness moved the source's mode itself and Latch held it to none, so there is no row to keep. */
  modeDrifted?: true
  /** The source only chatted: it neither read nor wrote files, which no row of a Harness that works on files matches. */
  chat?: true
}

function sourcePick(option: SessionConfigOption | undefined, value: string | undefined): SourcePick | undefined {
  if (!option || value === undefined) return undefined
  return { id: option.id, value, name: option.options.find(item => item.value === value)?.name ?? value }
}

const categoryOption = (config: readonly SessionConfigOption[] | undefined, category: string) =>
  config?.find(item => item.category === category)

function reported(config: readonly SessionConfigOption[] | undefined, category: string): SourcePick | undefined {
  const option = categoryOption(config, category)
  return sourcePick(option, option?.currentValue)
}

export function forkSource(detail: TaskDetail, harness: Pick<HarnessInfo, 'permission'> | undefined): ForkSource {
  const { summary } = detail
  const route = summary.modelRoute
  const builtin = summary.providerId !== undefined && summary.model !== undefined
  const service = builtin
    ? { providerId: summary.providerId!, model: summary.model!, ...(summary.effort ? { effort: summary.effort } : {}) }
    : route && { providerId: route.providerId, model: route.model }
  const model = builtin ? undefined : reported(detail.config, 'model')
  const rawThinking = builtin ? undefined : reported(detail.config, 'thought_level')
  // Codex's gateway default (`~default`) sends no effort override, matching a built-in session with no `effort`.
  const thinking = rawThinking?.value === '~default' ? undefined : rawThinking
  // A session that only chats has no mode, so it has no row to keep.
  const modeOption = summary.mode === 'chat' ? undefined : categoryOption(detail.config, 'mode')
  // The mode Latch holds the session to is the one the person chose; the reported one can be a mode the agent moved
  // into by itself, or one Latch could not confirm.
  const drifted = summary.permissionDrift === true || detail.permission?.drift !== undefined
  const mode = sourcePick(modeOption, detail.permission?.expectedMode ?? (drifted ? undefined : modeOption?.currentValue))
  const tier = mode && (detail.permission?.modeTiers ?? harness?.permission?.modeTiers)?.[mode.value]?.tier
  return {
    harnessId: summary.harnessId,
    ...(service ? { service } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(mode ? { mode: { ...mode, ...(tier ? { tier } : {}) } } : {}),
    ...(modeOption && !mode && drifted ? { modeDrifted: true as const } : {}),
    ...(summary.mode === 'chat' ? { chat: true as const } : {}),
  }
}

/**
 * The row for a tier: the same tier, else the widest stricter one, else the strictest there is. `name` is Latch's word
 * for the tier, since it is said beside another Harness's row, never the Harness's own name for the mode.
 */
export function tierRow(
  option: SessionConfigOption,
  tiers: Readonly<Record<string, ModeTier>>,
  tier: PermissionTier,
): { value: string; tier: PermissionTier; name: string } | undefined {
  const rows = option.options.flatMap(item => {
    const known = tiers[item.value]
    return known ? [{ value: item.value, tier: known.tier, name: MODE_COPY.tierTitles[known.tier] }] : []
  })
  const stricter = rows.filter(row => TIER_ORDER[row.tier] <= TIER_ORDER[tier])
  if (stricter.length) return stricter.reduce((found, row) => (TIER_ORDER[row.tier] > TIER_ORDER[found.tier] ? row : found))
  return rows.length ? rows.reduce((found, row) => (TIER_ORDER[row.tier] < TIER_ORDER[found.tier] ? row : found)) : undefined
}

interface Carried {
  config?: Record<string, string>
  model?: ModelRef
  /** The source's model and thinking level where the draft could not take them. */
  lost: string[]
  /** What the draft can take only once the Harness's options are read: until then nothing is known of them. */
  pending?: string[]
  /**
   * What the draft says when it could not keep the source's row as it was. `optionId`: the option a pick in the draft
   * replaces it with, unknown until the Harness's options are read.
   */
  permission?: { optionId?: string; line: string }
}

/** The source's model, thinking level and mode onto a draft that resolved to `base`. */
function carry(catalog: HostCatalog, base: ComposerChoice, source: ForkSource): Carried {
  const harness = base.harnessId === undefined ? undefined : findHarness(catalog, base.harnessId)
  if (!harness) return { config: base.config, model: base.model, lost: [] }
  const same = harness.id === source.harnessId
  const lost: string[] = []
  const service = source.service && { providerId: source.service.providerId, model: source.service.model }
  const modelWords = source.service?.model ?? source.model?.name
  const thinkingValue = source.thinking?.value ?? source.service?.effort
  const thinkingWords = source.thinking?.name ?? (source.service?.effort ? thinkingWord(source.service.effort) : undefined)
  if (harness.capabilities.models.owner === 'latch') {
    let model = service && validModel(catalog, service)
    if (!model && modelWords !== undefined) lost.push(FORK_COPY.model(modelWords))
    model ??= base.model
    if (thinkingValue !== undefined) {
      if (model && thinkingLevels(catalog, model).includes(thinkingValue)) model = { ...model, effort: thinkingValue }
      else lost.push(FORK_COPY.thinking(String(thinkingWords)))
    }
    return { config: base.config, ...(model ? { model } : {}), lost }
  }
  let config: Record<string, string> = { ...base.config }
  const unread = draftConfig(harness, config) === undefined
  const pending: string[] = []
  // The same Harness names its options as the source did; another one is matched by what each option is.
  const find = (category: string, pick: SourcePick | undefined) => {
    const shown = draftConfig(harness, config)?.config ?? []
    return (same && pick && shown.find(option => option.id === pick.id)) || shown.find(option => option.category === category)
  }
  const modelOption = find('model', source.model)
  const routed = service !== undefined && servicePick(catalog, harness, withServicePick(config, service, modelOption?.id)) !== undefined
  if (routed) config = withServicePick(config, service, modelOption?.id)!
  else if (source.model && modelOption && offers(modelOption, source.model.value))
    config = { ...withServicePick(config, undefined), [modelOption.id]: source.model.value }
  else if (unread && source.model) pending.push(FORK_COPY.model(String(modelWords)))
  else if (modelWords !== undefined) lost.push(FORK_COPY.model(modelWords))
  if (thinkingValue !== undefined) {
    // On a service's model, `find` reads `HarnessInfo.serviceOptions` via `draftConfig` once `withServicePick` is applied.
    const option = find('thought_level', source.thinking)
    if (option && offers(option, thinkingValue)) config[option.id] = thinkingValue
    else if (unread && !routed) pending.push(FORK_COPY.thinking(String(thinkingWords)))
    else lost.push(FORK_COPY.thinking(String(thinkingWords)))
  }
  let permission: Carried['permission']
  const from = source.mode
  // What a fork keeps compares two Harnesses, so it is said in Latch's five words, not in either one's own names.
  const was = from && (from.tier ? MODE_COPY.tierTitles[from.tier] : from.name)
  const rows = base.mode !== 'chat' && harness.level === 'L3'
  // A Harness whose profile lists no rows (pi, one Latch cannot read back) has none to carry the source's onto.
  const hasRows = harness.permission === undefined || harness.permission.modeTiers !== undefined
  if (rows && unread && hasRows && was !== undefined) pending.push(FORK_COPY.permission(was))
  const option = rows ? find('mode', from) : undefined
  if (option) {
    const exact = same && from && offers(option, from.value) ? from.value : undefined
    const tiers = harness.permission?.modeTiers
    const row = exact === undefined && from?.tier && tiers ? tierRow(option, tiers, from.tier) : undefined
    const name = harnessName(harness)
    if (exact !== undefined) config[option.id] = exact
    else if (row) {
      config[option.id] = row.value
      if (row.tier !== from!.tier)
        permission = {
          optionId: option.id,
          line: MODE_COPY.forkOtherRow(was!, name, row.name, TIER_ORDER[row.tier] < TIER_ORDER[from!.tier!]),
        }
    } else {
      // A source with no row of its own, or one this Harness has no word for, starts where a new session does.
      delete config[option.id]
      if (was !== undefined) permission = { optionId: option.id, line: MODE_COPY.forkNoRow(was, name) }
      else if (source.modeDrifted) permission = { optionId: option.id, line: MODE_COPY.forkDrifted(name) }
      else if (source.chat) permission = { optionId: option.id, line: MODE_COPY.forkFromChat(name) }
    }
  } else if (rows && source.chat) permission = { line: MODE_COPY.forkFromChat(harnessName(harness)) }
  return { config, lost, ...(pending.length ? { pending } : {}), ...(permission ? { permission } : {}) }
}

const lostLine = (items: readonly string[], harness: string) => FORK_COPY.lost(FORK_COPY.list(items), harness)
const pendingLine = (items: readonly string[], harness: string) => FORK_COPY.pending(FORK_COPY.list(items), harness)

/** A fork's draft, and what it says it could not take from its source. */
export interface ForkedChoice {
  choice: ComposerChoice
  missed: string[]
}

/**
 * A fork's draft: the source's Harness, project and mode while the Harness has that mode, and the source's model,
 * thinking level and permission row where the Harness offers them. The row is the widest one no wider than the source's,
 * else the Harness's strictest, which the draft then names. What the person picks in the draft comes last. Without a
 * source, the Harness's own picks on this device.
 */
export function forkedChoice(
  catalog: HostCatalog | undefined,
  start: Partial<ComposerChoice> | null,
  borrowed: Partial<ComposerChoice>,
  source?: ForkSource,
): ForkedChoice {
  const { config: picked, model: pickedModel, ...place } = borrowed
  const own = place.harnessId !== undefined && place.harnessId !== start?.harnessId ? harnessPicks(start ?? {}, place.harnessId) : {}
  const stored = { ...start, ...place, ...own }
  const withMode = (choice: ComposerChoice): ComposerChoice => {
    const harness = findHarness(catalog, choice.harnessId)
    return place.mode && harness?.modes.includes(place.mode) ? { ...choice, mode: place.mode } : choice
  }
  const base = withMode(resolveChoice(catalog, stored))
  if (!catalog || (!source && picked === undefined && pickedModel === undefined)) return { choice: base, missed: [] }
  const carried = source ? carry(catalog, base, source) : { config: base.config, model: base.model, lost: [] }
  const config = picked ?? carried.config
  const model = pickedModel ?? carried.model
  const choice = withMode(
    resolveChoice(catalog, {
      ...stored,
      ...(base.harnessId ? { harnessId: base.harnessId } : {}),
      config,
      model,
    }),
  )
  const harness = findHarness(catalog, choice.harnessId)
  const missed = carried.lost.length && harness ? [lostLine(carried.lost, harnessName(harness))] : []
  if (carried.pending && harness) missed.push(pendingLine(carried.pending, harnessName(harness)))
  const row = carried.permission
  // A row the person picked in the draft is theirs, and what the draft said about the source's no longer applies.
  if (row && (picked === undefined || row.optionId === undefined || picked[row.optionId] === carried.config?.[row.optionId]))
    missed.push(row.line)
  return { choice, missed }
}
