/** What an agent offered at the start of its sessions, kept per definition so a draft can choose before it starts one. */
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import {
  LADDER_MODE,
  type CatalogueRead,
  type HarnessCatalogue,
  type ModelCapabilities,
  type ModelWire,
  type ServiceModelOptions,
  type SessionConfigOption,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { clip } from './mapping.ts'
import type { HarnessProfile } from './profiles/index.ts'
import type { AcpCatalogue, AcpServiceOptions, StartChoice } from './store.ts'

/** Every catalog the Host sends carries it, and a phone reads that catalog whole, so it stays small. */
const MAX_OPTIONS = 16
const MAX_VALUES = 200
const MAX_MODELS = 32
const MAX_DESCRIPTION = 200
/** A value longer than this is not one a person picks from a list; the session itself still offers it. */
const MAX_VALUE = 256
/** A phone refuses a whole snapshot over 1 MiB, and every Harness sends one of these in it. */
const MAX_BYTES = 64 * 1024
/** At most this many choices reach a start; there are never more options than that to choose. */
export const MAX_START_CHOICES = MAX_OPTIONS

/** When a draft reads the harness's lists, and whether that read reports its modes: Codex's model list does not. */
export function catalogueReadOf(profile: Pick<HarnessProfile, 'catalogueRead'> | undefined): Pick<CatalogueRead, 'when' | 'modes'> {
  const configured = profile?.catalogueRead
  if (configured && ('codexModels' in configured || 'fromInitialize' in configured)) return { when: 'select', modes: false }
  // A command without a profile was confirmed on this Mac as the program to run; its empty session runs no turn.
  return { when: configured?.when ?? 'select', modes: true }
}

/** The options that follow the model: the agent may offer other ones for another model. */
const followsModel = (option: SessionConfigOption) => option.category === 'thought_level' || option.category === 'model_config'

/**
 * Claude's fast mode, which costs more than the plan: a person turns it on in an open session, and nothing else does.
 * So it is kept as off and not to be chosen ahead, whatever the session that reported it runs on.
 */
const PAID_FAST = { id: 'fast', off: 'off', on: 'on' } as const
const isPaidFast = (option: SessionConfigOption) =>
  option.id === PAID_FAST.id
  && option.options.some(item => item.value === PAID_FAST.on)
  && option.options.some(item => item.value === PAID_FAST.off)
const beforeSession = (option: SessionConfigOption): SessionConfigOption =>
  isPaidFast(option)
    ? {
        ...option,
        currentValue: PAID_FAST.off,
        options: option.options.map(item => (item.value === PAID_FAST.on ? { ...item, unavailable: '会话开始后可以打开' } : item)),
      }
    : option

const bounded = (options: readonly SessionConfigOption[]): SessionConfigOption[] =>
  options
    .slice(0, MAX_OPTIONS)
    .map(beforeSession)
    .map(option => ({
      ...option,
      ...(option.description ? { description: clip(option.description, MAX_DESCRIPTION) } : {}),
      options: option.options
        .filter(value => value.value.length <= MAX_VALUE)
        .slice(0, MAX_VALUES)
        .map(value => ({
          value: value.value,
          name: value.name,
          ...(value.description ? { description: clip(value.description, MAX_DESCRIPTION) } : {}),
          ...(value.unavailable ? { unavailable: clip(value.unavailable, MAX_DESCRIPTION) } : {}),
          ...(value.group ? { group: value.group } : {}),
        })),
    }))

/** The options that follow the model, filed under the model they were reported with; the newest first. */
export function withModelOptions(perModel: AcpCatalogue['perModel'], options: readonly SessionConfigOption[]): AcpCatalogue['perModel'] {
  const model = options.find(option => option.category === 'model')?.currentValue
  if (model === undefined) return perModel
  return [{ model, options: bounded(options.filter(followsModel)) }, ...perModel.filter(entry => entry.model !== model)].slice(
    0,
    MAX_MODELS,
  )
}

/**
 * The catalogue after a new session reported `options`. The mode shows `startMode`, the one Latch sets before every first
 * prompt unless the start takes the harness's own configured mode (`cliStartMode`, which a draft of a hand-started
 * session shows instead), so a draft never promises another; a definition other than the last one's starts over.
 */
export function startCatalogue(
  prior: AcpCatalogue | undefined,
  input: {
    options: readonly SessionConfigOption[]
    isMode: (option: SessionConfigOption) => boolean
    startMode: string | undefined
    /** The mode the harness's own CLI is configured to start in, when this read learned it; see `HarnessCatalogue`. */
    cliStartMode?: string | undefined
    definitionHash: string
    configHash?: string | undefined
    launchHash: string
    agentVersion?: string
    at: string
    source: AcpCatalogue['source']
  },
): AcpCatalogue {
  const sameDefinition = prior?.definitionHash === input.definitionHash && prior?.configHash === input.configHash
  const kept = sameDefinition ? prior.perModel : []
  // A start reports no settings of the harness's own: what the last read of this definition learned still stands.
  const cliStartMode = input.cliStartMode ?? (sameDefinition ? prior.cliStartMode : undefined)
  const { startMode } = input
  // A degraded `session/new` that omitted its model list must not wipe out a cached model catalogue of the same definition.
  const hasModel = input.options.some(option => option.category === 'model' && option.options.length > 0)
  const carryPriorModels =
    input.source === 'session'
    && sameDefinition
    && !hasModel
    && prior.options.some(option => option.category === 'model' && option.options.length > 0)
  const mergedInput = carryPriorModels
    ? [
        ...prior.options.filter(option => option.category === 'model' || followsModel(option)),
        ...input.options.filter(option => option.category !== 'model' && !followsModel(option)),
      ]
    : input.options
  const options = mergedInput.map(option => {
    if (!input.isMode(option) || startMode === undefined || !option.options.some(value => value.value === startMode)) return option
    const initial = { ...option, category: 'mode', currentValue: startMode }
    if (startMode !== option.currentValue) delete initial.source
    return initial
  })
  return {
    definitionHash: input.definitionHash,
    ...(input.configHash ? { configHash: input.configHash } : {}),
    launchHash: input.launchHash,
    ...(cliStartMode ? { cliStartMode } : {}),
    ...(input.agentVersion ? { agentVersion: input.agentVersion } : {}),
    options: bounded(options),
    perModel: carryPriorModels ? kept : withModelOptions(kept, input.options),
    reportedAt: input.at,
    source: carryPriorModels ? prior.source : input.source,
  }
}

/**
 * The catalogue after a harness's own model list: its settings replace their prior versions, and the other options
 * a session of this definition reported stay. `replaces` also names settings the list may withdraw.
 */
export function modelListCatalogue(
  prior: AcpCatalogue | undefined,
  input: {
    options: readonly SessionConfigOption[]
    perModel: AcpCatalogue['perModel']
    replaces?: readonly string[]
    definitionHash: string
    configHash?: string | undefined
    at: string
  },
): AcpCatalogue {
  const listedIds = new Set([...input.options.map(option => option.id), ...(input.replaces ?? [])])
  const listed = (option: SessionConfigOption) =>
    option.category === 'model' || option.category === 'thought_level' || listedIds.has(option.id)
  const sameDefinition = prior?.definitionHash === input.definitionHash && prior?.configHash === input.configHash
  const kept = sameDefinition ? prior.options.filter(option => !listed(option)) : []
  return {
    definitionHash: input.definitionHash,
    ...(input.configHash ? { configHash: input.configHash } : {}),
    launchHash: input.definitionHash,
    ...(sameDefinition && prior.agentVersion ? { agentVersion: prior.agentVersion } : {}),
    options: bounded([...input.options, ...kept]),
    perModel: input.perModel.slice(0, MAX_MODELS).map(entry => ({ model: entry.model, options: bounded(entry.options) })),
    reportedAt: input.at,
    source: 'check',
  }
}

/** Older refreshes appended the previous value after the new value for the same setting. */
function uniqueOptions(options: SessionConfigOption[]) {
  const seen = new Set<string>()
  return options.filter(option => {
    if (seen.has(option.id)) return false
    seen.add(option.id)
    return true
  })
}

/** What a draft may read of it: within its size, dropping the models seen longest ago first, or nothing. */
export function shownCatalogue(stored: AcpCatalogue): HarnessCatalogue | undefined {
  const shown: HarnessCatalogue = structuredClone({
    options: uniqueOptions(stored.options),
    perModel: stored.perModel.map(entry => ({ ...entry, options: uniqueOptions(entry.options) })),
    reportedAt: stored.reportedAt,
    source: stored.source,
    ...(stored.cliStartMode ? { cliStartMode: stored.cliStartMode } : {}),
  })
  // Measured once: the catalogue without its models, each model's options, and the commas between them.
  const sizes = shown.perModel.map(entry => Buffer.byteLength(JSON.stringify(entry)))
  let bytes = Buffer.byteLength(JSON.stringify({ ...shown, perModel: [] })) + sizes.reduce((sum, size) => sum + size, 0)
  bytes += Math.max(0, sizes.length - 1)
  while (bytes > MAX_BYTES) {
    if (!shown.perModel.length) return undefined
    shown.perModel.pop()
    bytes -= sizes.pop()! + (sizes.length ? 1 : 0)
  }
  return shown
}

/** Pairs of a service and a model whose reported options are kept; the oldest go first. */
const MAX_SERVICE_OPTIONS = 32

/**
 * What a service declared that the options of a session on one of its models can follow: the protocols on both sides
 * of the gateway and what the owner declared for that model. Computed the same way when a session reports and when a
 * draft reads, from settings only; never a key, and never sent to a client.
 */
export function serviceDeclarationHash(input: { entry: ModelWire; upstream?: ModelWire; capabilities?: ModelCapabilities }): string {
  const { entry, upstream, capabilities } = input
  return sha256Hex(
    canonicalJson({
      entry,
      upstream: upstream ?? entry,
      vision: capabilities?.vision === true,
      thinking: capabilities?.thinking ?? [],
    }),
  )
}

/**
 * The levels a session on a route may offer when the gateway decides its thinking, or undefined when the harness's own
 * list stands. On the Anthropic entry the harness names a level the gateway converts (`output_config.effort`): on a
 * converted route, or on a model whose levels were declared, only those levels can be asked for. A forwarded route
 * with nothing declared keeps the harness's own list, as the service reads the request as it came.
 */
export function gatewayThinkingLevels(input: {
  entry: ModelWire
  upstream?: ModelWire
  levels?: readonly string[]
}): readonly string[] | undefined {
  if (input.entry !== 'anthropic-messages') return undefined
  if ((input.upstream ?? input.entry) === input.entry && !input.levels?.length) return undefined
  return input.levels ?? []
}

/**
 * A harness's thinking option kept to the declared levels and its default (`fallback`). A value the model does not declare
 * (one chosen for another model) reads as the default, which is what then goes; with no level left there is nothing to
 * choose.
 */
export function declaredThinking(
  option: SessionConfigOption,
  levels: readonly string[],
  fallback: string,
): SessionConfigOption | undefined {
  const choices = option.options.filter(item => item.value === fallback || levels.includes(item.value))
  const none = choices.find(item => item.value === fallback)
  if (!none || choices.length < 2) return undefined
  const currentValue = choices.some(item => item.value === option.currentValue) ? option.currentValue : none.value
  return { ...option, options: choices, currentValue }
}

/** The kept options after a session on `entry`'s pair reported its own; the newest first. */
export function withServiceOptions(prior: readonly AcpServiceOptions[] | undefined, entry: AcpServiceOptions): AcpServiceOptions[] {
  const same = (other: AcpServiceOptions) =>
    other.definitionHash === entry.definitionHash && other.providerId === entry.providerId && other.model === entry.model
  const options = bounded(entry.options.filter(followsModel))
  return [{ ...entry, options }, ...(prior ?? []).filter(other => !same(other))].slice(0, MAX_SERVICE_OPTIONS)
}

/** Only pairs that offer a choice go to a draft: one with nothing kept shows 默认 as it would without an entry. */
export function shownServiceOptions(entries: readonly ServiceModelOptions[]): ServiceModelOptions[] | undefined {
  const shown = entries.filter(entry => entry.options.some(option => option.options.length > 1))
  if (!shown.length) return undefined
  // Every catalog goes whole to a phone: only the first pairs that fit beside the catalogue. The list's size is its
  // brackets, its pairs and the commas between them, so each pair is measured once: measuring the whole list again
  // for every pair dropped took a second on a Host with a thousand models, on every read of its Harnesses.
  let bytes = 2
  let fit = 0
  for (const entry of shown) {
    const next = bytes + Buffer.byteLength(JSON.stringify(entry)) + (fit ? 1 : 0)
    if (next > MAX_BYTES) break
    bytes = next
    fit++
  }
  return fit ? structuredClone(shown.slice(0, fit)) : undefined
}

/** A draft's choices as a session keeps them until they are set, with what the catalogue calls each. */
export function startChoices(
  config: ReadonlyArray<{ configId: string; value: string }>,
  stored: AcpCatalogue | undefined,
  /** On a model of a service: what a draft was offered for it, which names the choice before the harness's own list does. */
  routed?: readonly SessionConfigOption[],
): StartChoice[] {
  return config.map(({ configId, value }) => {
    if (configId === LADDER_MODE) return { configId, value, category: 'mode' }
    const option = routed?.find(item => item.id === configId) ?? stored?.options.find(item => item.id === configId)
    const named =
      option?.options.find(item => item.value === value)
      ?? stored?.perModel
        .flatMap(entry => entry.options)
        .find(item => item.id === configId)
        ?.options.find(item => item.value === value)
    // Whoever starts it, a saved setting or an older client included: refused, not dropped, so nobody takes it for on.
    if (configId === PAID_FAST.id && value === PAID_FAST.on && (!option || isPaidFast(option)))
      throw new AppError(400, 'config-value-invalid', '快速模式另外计费，只能在会话开始后由你打开。')
    return {
      configId,
      value,
      ...(option?.category ? { category: option.category } : {}),
      ...(named ? { label: named.name } : {}),
    }
  })
}

/** The order a start sets its choices: whose models and then the model, since what else is offered can follow them; the mode last. */
export const START_ORDER = { provider: 0, model: 1, other: 2, mode: 3 } as const
