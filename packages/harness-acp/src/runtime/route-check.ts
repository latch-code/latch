/** What the Host hands a driver, checked and bounded: model routes, forks, prompts and the choices of a start. */
import { sha256Hex } from '@latch-code/core/node-kit'
import {
  LADDER_MODE,
  MAX_MODEL_FALLBACKS,
  MODEL_WIRES,
  modelIdKey,
  type AttachmentRef,
  type DriverTaskSummary,
  type SessionConfigOption,
} from '@latch-code/protocol'
import { AppError, type CreateTaskInput, type ModelRoute } from '@latch-code/sdk'
import { MAX_START_CHOICES } from '../catalogue.ts'
import { clip } from '../mapping.ts'
import type { GatewayModelValues, HarnessProfile } from '../profiles/types.ts'
import type { AcpRecord, StartChoice } from '../store.ts'
import type { RuntimeContext } from './context.ts'
import type { AcpTask } from './types.ts'

/** A draft's choices as a start may carry them: each option once, IDs and values as a session's `config` bounds them. */
export function checkedStartConfig(config: unknown): Array<{ configId: string; value: string }> {
  if (config === undefined) return []
  const invalid = () => new AppError(400, 'config-value-invalid', '开始前选的设置无效')
  if (!Array.isArray(config) || config.length > MAX_START_CHOICES) throw invalid()
  const seen = new Set<string>()
  return config.map((entry: unknown) => {
    const { configId, value } = (entry ?? {}) as Record<string, unknown>
    if (typeof configId !== 'string' || !configId || configId.length > 128 || typeof value !== 'string' || value.length > 1024)
      throw invalid()
    if (seen.has(configId)) throw invalid()
    seen.add(configId)
    return { configId, value }
  })
}

const WIRES = new Set<unknown>(MODEL_WIRES)
/** How many of a service's models may each name what they fall back to in one session's route. */
const MAX_ROUTE_FALLBACK_MODELS = 64

/** The value of `option` that is `model`: the same ID, else the same model under the agent's spelling of it. */
export function listedModel(option: SessionConfigOption, model: string): string | undefined {
  return (
    option.options.find(item => item.value === model)?.value
    ?? option.options.find(item => modelIdKey(item.value) === modelIdKey(model) || modelIdKey(item.name) === modelIdKey(model))?.value
  )
}

/**
 * The model choices of a session on a route: only models the gateway forwards. An agent given its model by name at
 * launch (`launch`) takes any of the service's models, whatever it lists itself; one that narrows its own list to the
 * gateway's (`providers`) keeps those of its options the service has, under its own values.
 */
export function routedOptions(
  options: SessionConfigOption[],
  served: readonly string[],
  via: 'launch' | 'providers',
  values?: GatewayModelValues,
  wire?: ModelRoute['wire'],
): SessionConfigOption[] {
  const keys = new Set(served.map(modelIdKey))
  return options.map(option => {
    if (option.category !== 'model') return option
    const kept =
      via === 'launch'
        ? served.slice(0, 500).flatMap(id => {
            const value = values?.value(id, wire) ?? id
            const reported = option.options.find(item => item.value === value)
            return values?.reportedOnly && !reported ? [] : [{ ...reported, value, name: clip(id, 200) }]
          })
        : option.options.filter(item => keys.has(modelIdKey(item.value)) || keys.has(modelIdKey(item.name)))
    return { ...option, options: kept }
  })
}

/** The variable a `launch` route's token goes in for a session speaking `wire`. */
export function tokenEnvOf(gateway: Extract<NonNullable<HarnessProfile['gateway']>, { via: 'launch' }>, wire: ModelRoute['wire']): string {
  return gateway.tokenEnvByWire?.[wire] ?? gateway.tokenEnv
}

/** The Host's route as a driver keeps it: only routing fields, each bounded. */
export function checkedRoute(route: unknown): ModelRoute | undefined {
  if (route === undefined) return undefined
  const { providerId, model, wire, upstream, origin, fallbacks } = (route ?? {}) as Record<string, unknown>
  const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max
  const invalid = () => new AppError(400, 'model-route-invalid', '模型服务的转发设置无效')
  if (
    !text(providerId, 128)
    || !text(model, 200)
    || !WIRES.has(wire)
    || (upstream !== undefined && !WIRES.has(upstream))
    || !text(origin, 300)
  )
    throw invalid()
  // 「出错时改用」 as the Host fixed it for this session: bounded, and only routing fields.
  let checked: NonNullable<ModelRoute['fallbacks']> | undefined
  if (fallbacks !== undefined) {
    if (typeof fallbacks !== 'object' || fallbacks === null || Array.isArray(fallbacks)) throw invalid()
    const entries = Object.entries(fallbacks as Record<string, unknown>)
    if (entries.length > MAX_ROUTE_FALLBACK_MODELS) throw invalid()
    checked = {}
    for (const [name, list] of entries) {
      if (!text(name, 200) || !Array.isArray(list) || list.length === 0 || list.length > MAX_MODEL_FALLBACKS) throw invalid()
      checked[name] = list.map(item => {
        const candidate = (item ?? {}) as Record<string, unknown>
        if (
          !text(candidate.providerId, 128)
          || !text(candidate.model, 200)
          || !WIRES.has(candidate.upstream)
          || !text(candidate.origin, 300)
        )
          throw invalid()
        return {
          providerId: candidate.providerId,
          model: candidate.model,
          upstream: candidate.upstream as ModelRoute['wire'],
          origin: candidate.origin,
        }
      })
    }
  }
  return {
    providerId,
    model,
    wire: wire as ModelRoute['wire'],
    origin,
    ...(upstream !== undefined ? { upstream: upstream as ModelRoute['wire'] } : {}),
    ...(checked && Object.keys(checked).length ? { fallbacks: checked } : {}),
  }
}

/** A session's route as its summary shows it: the service and model chosen, and what that model falls back to. */
export function routeSummary(route: ModelRoute): NonNullable<DriverTaskSummary['modelRoute']> {
  const fallbacks = route.fallbacks?.[route.model]
  return {
    providerId: route.providerId,
    model: route.model,
    ...(fallbacks?.length ? { fallbacks: fallbacks.map(item => ({ providerId: item.providerId, model: item.model })) } : {}),
  }
}

/** A fork's position, as a creation's payload names it. */
export function codexMemberTurnHash(memberId: string, childTurnId: string): string {
  return sha256Hex(JSON.stringify([memberId, childTurnId]))
}

/** The Host's name for a new session, when it gives one (`CreateTaskInput.title`), at most as long as its own record keeps. */
export function hostTitle(input: { title?: unknown }): string | undefined {
  return typeof input.title === 'string' && input.title.trim() ? input.title.slice(0, 120) : undefined
}

export function forkKey(fork: unknown): { taskId: unknown; upToMessageId: unknown } {
  const { taskId, upToMessageId } = (fork ?? {}) as Record<string, unknown>
  return { taskId, upToMessageId }
}

/** What is sent in place of the text record is a text record of fewer turns; twice the Host's cap on one. */
const MAX_FORK_INSTEAD = 400_000

/** The Host's fork as a driver keeps it: the source and position bounded, the text record a part of the prompt. */
export function checkedFork(fork: unknown, prompt: string): NonNullable<AcpRecord['fork']> {
  const { taskId, upToMessageId, prefixLength, instead } = (fork ?? {}) as Record<string, unknown>
  const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128
  if (
    !id(taskId)
    || !id(upToMessageId)
    || !Number.isSafeInteger(prefixLength)
    || (prefixLength as number) < 0
    || (prefixLength as number) > prompt.length
    || (instead !== undefined && (typeof instead !== 'string' || instead.length > MAX_FORK_INSTEAD))
  )
    throw new AppError(400, 'fork-invalid', '分叉的位置无效')
  return { taskId, upToMessageId, prefixLength: prefixLength as number, ...(typeof instead === 'string' ? { instead } : {}) }
}

/** A choice made in the session replaces what the draft chose for that option. True when there was one. */
export function forgetStartChoice(task: AcpTask, configId: string, mode = false): boolean {
  const chosen = task.acp.startConfig
  const matches = (choice: StartChoice) => choice.configId === configId || (mode && choice.configId === LADDER_MODE)
  if (!chosen?.some(matches)) return false
  const left = chosen.filter(choice => !matches(choice))
  if (left.length) task.acp.startConfig = left
  else delete task.acp.startConfig
  return true
}

export function assertPrompt(prompt: unknown, requestId: unknown, attachments?: AttachmentRef[]): void {
  if (typeof prompt !== 'string' || (!prompt.trim() && !attachments?.length) || prompt.length > 1_000_000)
    throw new AppError(400, 'invalid-prompt', '请输入不超过 1 MB 的任务内容')
  if (typeof requestId !== 'string' || !requestId || requestId.length > 256)
    throw new AppError(400, 'invalid-request-id', '缺少有效的请求标识')
}

/** A start's prompt, or with a seed an empty one: the seed waits for the first message. */
export function assertStart(input: CreateTaskInput): void {
  if (input.seed !== undefined) {
    if (
      typeof input.seed !== 'string'
      || !input.seed.trim()
      || input.seed.length > 1_000_000
      || input.prompt !== ''
      || input.attachments?.length
      || input.fork
    )
      throw new AppError(400, 'invalid-prompt', '请输入不超过 1 MB 的任务内容')
    assertPrompt(input.seed, input.requestId)
    return
  }
  assertPrompt(input.prompt, input.requestId, input.attachments)
}

/** A prompt that starts with one of the harness's own mode commands is never sent (`HarnessProfile.modeCommands`). */
export function assertNoModeCommand(ctx: RuntimeContext, prompt: string): void {
  const named = /^\s*\/(\S+)/u.exec(prompt)?.[1]
  if (named === undefined || !ctx.selection.profile?.modeCommands?.includes(named)) return
  throw new AppError(
    409,
    'mode-command-refused',
    `Latch 不转发 /${named}：它在 ${ctx.agent.name} 里改变权限档位，但不经 ACP 报告，Latch 记录的档位会与实际不符。`,
  )
}
