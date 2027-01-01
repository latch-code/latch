import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import type { ModelRef, ProviderKind, SessionConfigOption } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import type { ConfigUnknownState } from './Composer.tsx'
import { currentShell } from '../core/shell.ts'
import { COMPOSER_CONTROLS, shortcutCaps, shortcutKeys, type ComposerControl } from '../workbenchShortcuts.ts'

export const REASONING_COPY = defineCopy(
  {
    unknown: '上次切换的结果未知，请先核对。',
    defaultModel: '默认模型',
    defaultLevel: '默认',
    decides: (harness: string) => `由 ${harness} 决定`,
    noLevels: '这个模型没有思考档位',
    harnessDefault: (harness: string) => `用 ${harness} 的默认值`,
    serviceDefault: '用模型服务的默认值',
    resetTo: (name: string) => `撤销切换，继续使用 ${name}`,
    reset: '撤销切换',
  },
  {
    unknown: 'The previous switch has an unknown outcome. Check it first.',
    defaultModel: 'Default model',
    defaultLevel: 'Default',
    decides: (harness: string) => `Chosen by ${harness}`,
    noLevels: 'This model has no thinking levels',
    harnessDefault: (harness: string) => `Use the default from ${harness}`,
    serviceDefault: 'Use the model service default',
    resetTo: (name: string) => `Undo switch and keep using ${name}`,
    reset: 'Undo switch',
  },
)

export interface SessionConfigFeedback {
  kind: 'failed' | 'unknown'
  message: string
  /** The option the change was for: only its control says 结果未知. Older feedback names none and marks every control. */
  configId?: string
  /** What was asked for, in the Harness's own name for the value. */
  valueName?: string
  /** When the change was sent (ms). */
  at?: number
  /** 核对 is asking the Host. */
  checking?: boolean
  /** 核对 could not settle it in a way that may not change on its own: 放弃这次结果 is offered. */
  abandonable?: boolean
}

/** Whether this feedback belongs to a control showing these options. */
export function feedbackFor(feedback: SessionConfigFeedback | undefined, ids: readonly (string | undefined)[]): boolean {
  if (!feedback) return false
  return feedback.configId === undefined || ids.includes(feedback.configId)
}

/** The bar above the input while the open session's config change is unknown. */
export function configUnknownBar(
  feedback: SessionConfigFeedback | undefined,
  harness: string,
  check: () => Promise<void>,
  retry: () => Promise<void>,
  abandon?: () => void,
): ConfigUnknownState | undefined {
  if (feedback?.kind !== 'unknown' || feedback.at === undefined || feedback.valueName === undefined) return undefined
  return {
    what: feedback.valueName,
    harness,
    at: feedback.at,
    checking: feedback.checking === true,
    onCheck: () => {
      void check()
    },
    onRetry: () => {
      void retry()
    },
    ...(feedback.abandonable && abandon ? { onAbandon: abandon } : {}),
  }
}

export interface AgentConfigState {
  busy: string | null
  disabled?: boolean
  feedback?: SessionConfigFeedback
}

/**
 * Categories are Agent-provided semantic metadata; IDs and model names cannot establish a reasoning capability. The model
 * and thinking are separate controls, each taking the first option of its category; the model's menu holds the other
 * model settings.
 */
export function agentModelControls(config: readonly SessionConfigOption[]): {
  model?: SessionConfigOption
  thinking?: SessionConfigOption
  related: SessionConfigOption[]
} {
  const model = config.find(option => option.category === 'model')
  const thinking = config.find(option => option.category === 'thought_level')
  return {
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    // With neither reported, the model's other settings stay under the composer's 「⋯」.
    related: model || thinking ? config.filter(option => option.category === 'model_config') : [],
  }
}

/**
 * The model menu's few words on a model the Harness has not told Latch of. Nothing when it reported one, and nothing
 * before a start: the menu then shows what will be used, 默认模型.
 */
export function unreportedModelNote(harness: string, started: boolean, config: readonly SessionConfigOption[]): string | undefined {
  if (!started) return undefined
  return config.some(option => option.category === 'model') ? undefined : REASONING_COPY.decides(harness)
}

/**
 * What the thinking column's lone 默认 means while the Harness has told Latch of no levels, on hover of that row and of
 * the chip. Nothing when it reported them, and nothing before a start: the menu then shows what will be used, 默认. `perModel`: the Harness reports them for every model that
 * has them (`models.thinkingPerModel`), so none means the model has none.
 */
export function unreportedThinkingNote(
  harness: string,
  started: boolean,
  config: readonly SessionConfigOption[],
  perModel = false,
): string | undefined {
  if (!started) return undefined
  if (config.some(option => option.category === 'thought_level')) return undefined
  return perModel && config.some(option => option.category === 'model') ? REASONING_COPY.noLevels : REASONING_COPY.harnessDefault(harness)
}

const THINKING_WORDS = defineCopy<Readonly<Record<string, string>>>(
  { none: '不思考', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' },
  { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' },
)

/** A thinking level in words; a level Latch has no word for shows as sent. */
export const thinkingWord = (level: string): string => THINKING_WORDS[level] ?? level

const OPENAI_SETS = [
  ['low', 'medium', 'high'],
  ['minimal', 'low', 'medium', 'high'],
  ['low', 'medium', 'high', 'xhigh'],
  ['none', 'low', 'medium', 'high', 'xhigh'],
  ['low', 'medium', 'high', 'xhigh', 'max'],
  ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
] as const

/**
 * The level sets offered when declaring what a model accepts, by protocol: `reasoning_effort` for Chat Completions,
 * `reasoning.effort` for Responses and `output_config.effort` for the Messages API. Which one a model takes is the service's to say, so nothing is preselected.
 */
export const THINKING_SETS: Readonly<Record<ProviderKind, ReadonlyArray<readonly string[]>>> = {
  'openai-compatible': OPENAI_SETS,
  'openai-responses': OPENAI_SETS,
  anthropic: [
    ['low', 'medium', 'high'],
    ['low', 'medium', 'high', 'max'],
    ['low', 'medium', 'high', 'xhigh', 'max'],
  ],
}

/** A built-in model with its thinking level, as the switch notice says it. */
export const modelWords = (model: ModelRef): string => (model.effort ? `${model.model} · ${thinkingWord(model.effort)}` : model.model)

/** The same model of the same service, whatever level of thinking goes with it. */
export const sameModelId = (a: ModelRef | undefined, b: ModelRef | undefined): boolean =>
  a?.providerId === b?.providerId && a?.model === b?.model

/** Undoing a built-in switch that applies from the next message, in the model's and the thinking's menu alike. */
export const resetModelLabel = (current: ModelRef | undefined) =>
  current ? REASONING_COPY.resetTo(modelWords(current)) : REASONING_COPY.reset

export const thinkingSetText = (levels: readonly string[]): string => levels.map(thinkingWord).join(' · ')

/**
 * What the composer's 「⋯」 holds: every option no other control shows, so one the Latch does not recognise stays
 * reachable. An agent's model control already holds its related options, the thinking control its level and the 权限
 * chip the mode.
 */
export function composerOptions(config: readonly SessionConfigOption[], hostModels: boolean): SessionConfigOption[] {
  const held = hostModels ? [] : agentModelControls(config).related
  return config.filter(
    option =>
      !held.includes(option)
      && option.category !== 'model'
      && option.category !== 'thought_level'
      && option.category !== 'mode'
      && option.id !== 'mode',
  )
}

/** Keep the Agent's order and wire values, with only duplicate IDs removed for an unambiguous control. */
export function agentConfigValues(option: SessionConfigOption): SessionConfigOption['options'] {
  const seen = new Set<string>()
  return option.options.filter(item => {
    if (seen.has(item.value)) return false
    seen.add(item.value)
    return true
  })
}

export type Headed<T> = T & { group?: string }
export const itemHeading = (item: { group?: string }) => (item.group ? { group: escapeHiddenCharacters(item.group) } : {})

/** One list as runs under the Harness's own headings, in its order. An ID is stable, since a folded heading is kept by it. */
export function headedRuns<T extends { group?: string }>(items: readonly T[]): Array<{ id: string; label?: string; options: T[] }> {
  const runs: Array<{ id: string; label?: string; options: T[] }> = []
  const seen = new Map<string, number>()
  let last: string | undefined
  for (const item of items) {
    const label = item.group ?? ''
    if (label !== last) {
      const times = seen.get(label) ?? 0
      seen.set(label, times + 1)
      runs.push({ id: times ? `${label}\u0000${times}` : label, ...(label ? { label } : {}), options: [] })
      last = label
    }
    runs.at(-1)!.options.push(item)
  }
  return runs.length ? runs : [{ id: '', options: [] }]
}

/** The values as a `ValuePicker` takes them: under headings only where the Harness gave any. */
export const pickerValues = <T extends { group?: string }>(options: T[]) =>
  options.some(item => item.group) ? { groups: headedRuns(options) } : { options }

/** The name of the model a Harness reported among its options, as its model menu shows it. */
export function ownModelName(config: readonly SessionConfigOption[] | undefined): string | undefined {
  const option = config?.find(item => item.category === 'model')
  return option ? agentConfigLabel(option) : undefined
}

export function agentConfigLabel(option: SessionConfigOption): string {
  return option.options.find(item => item.value === option.currentValue)?.name ?? option.currentValue
}

/**
 * The options as the panel draws them while a pick of its own is written: the value picked stands in for the one the
 * Harness reported, until the Host answers (it refreshes the session before the write ends, so the reported value is
 * current by then, or the failure is said). Only a value the option offers: a move to another model source is a switch
 * of the session, and is drawn as one.
 */
export function withPicked(
  config: readonly SessionConfigOption[],
  picked: { configId: string; value: string } | undefined,
  busy: string | null,
): readonly SessionConfigOption[] {
  if (!picked || busy !== picked.configId) return config
  return config.map(option =>
    option.id === picked.configId && option.options.some(item => item.value === picked.value)
      ? { ...option, currentValue: picked.value }
      : option,
  )
}

/** A write the panel shows nothing of: its own pick, among what the option offers, answered within `SLOW_WRITE_MS`. */
export function calmWrite(state: AgentConfigState, picked: boolean, slow: boolean): boolean {
  return state.busy !== null && picked && !slow && state.feedback?.kind !== 'unknown' && state.disabled !== true
}

export function agentConfigBlocked(state: AgentConfigState): boolean {
  return state.disabled === true || state.busy !== null || state.feedback?.kind === 'unknown'
}

/** A choice is an intent, never an optimistic update of the authoritative value. */
export function agentConfigChoice(
  config: readonly SessionConfigOption[],
  configId: string,
  value: string,
  state: AgentConfigState,
  recorded?: Readonly<Record<string, string>>,
): { configId: string; value: string } | undefined {
  if (agentConfigBlocked(state)) return undefined
  const option = config.find(item => item.id === configId)
  const raw = recorded?.[configId]
  return option
    && (option.currentValue !== value || option.source === 'launch' || (raw !== undefined && raw !== value))
    && option.options.some(item => item.value === value)
    ? { configId, value }
    : undefined
}

/**
 * The keys that open one of the composer's four controls, as its menu's title shows them: only in the desktop app,
 * whose keys are settled; a browser's are not drawn (J14).
 */
export function controlKeyCaps(control: ComposerControl): string[] | undefined {
  if (currentShell() === null) return undefined
  const keys = shortcutKeys('controls', true)
  const first = keys === null ? undefined : shortcutCaps(keys)[0]
  if (!first?.caps.length) return undefined
  return [...first.caps.slice(0, -1), String(COMPOSER_CONTROLS.indexOf(control) + 1)]
}
