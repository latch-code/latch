/**
 * One setting of a session, written and read back: how each configuration style takes it, the modes and thinking that
 * only a new process can take, the start choice a write replaces, and 核对, which asks the agent again after a write it
 * never answered. `AgentRuntime.setConfig` decides which way a write goes.
 */
import { isDeepStrictEqual } from 'node:util'
import {
  AUTO_CONTINUE_CONFIG_ID,
  LADDER_MODE,
  modelIdKey,
  parseModelChoice,
  type ModelChoice,
  type SessionConfigOption,
} from '@latch-code/protocol'
import { AppError, type ConfigReading, type ModelRoute, type SetConfigOptions } from '@latch-code/sdk'
import { clip, modelName } from '../mapping.ts'
import type { LaunchFolders } from '../permission.ts'
import type { ProjectConfig } from '../project-config.ts'
import type { AcpRecord } from '../store.ts'
import { chooseMode, expectedMode, isModeOption, modeOption, type RuntimeContext } from './context.ts'
import { message } from './errors.ts'
import { hasUnsettledChildren } from './helpers.ts'
import { confirmedOf, gatewayThinkingAllowed, projectConfig, restoreLaunchFlag } from './launch.ts'
import type { Requests } from './requests.ts'
import { forgetStartChoice, routeSummary } from './route-check.ts'
import type { AcpState, AcpTask, Binding, Confirmed, Launch, Live } from './types.ts'

/**
 * One option's write as the session's configuration style takes it. A model choice carries the profile's
 * `modelSetMeta`. A profile that requires session-only writes must not use `session/set_model`, which may store
 * the choice in the person's own settings.
 */
export function configWrite(
  ctx: RuntimeContext,
  task: AcpTask,
  acpSessionId: string,
  option: SessionConfigOption,
  value: string,
): { method: string; params: Record<string, unknown> } {
  if (option.kind === 'boolean') {
    if (value !== 'true' && value !== 'false') throw new AppError(400, 'config-value-invalid', '布尔设置值不在可选范围内')
    if (legacySelector(task, option)) throw new AppError(501, 'not-supported', `${ctx.agent.name} 的旧版会话接口不支持修改该布尔设置。`)
    return {
      method: 'session/set_config_option',
      params: { sessionId: acpSessionId, configId: option.id, type: 'boolean', value: value === 'true' },
    }
  }
  const meta = option.category === 'model' ? ctx.selection.profile?.modelSetMeta : undefined
  if (!legacySelector(task, option))
    return {
      method: 'session/set_config_option',
      params: { sessionId: acpSessionId, configId: option.id, value, ...(meta ? { _meta: { ...meta } } : {}) },
    }
  if (meta) throw new AppError(501, 'not-supported', `${ctx.agent.name} 的旧版会话接口可能改写原来的模型默认值，不能在 Latch 中切换。`)
  return { method: 'session/set_model', params: { sessionId: acpSessionId, modelId: value } }
}

/** True when a `StartChoice` represents a permission mode selection. */
export function isStartModeChoice(
  task: AcpTask,
  choice: { configId: string; category?: string | undefined },
  modeConfigId = modeOption(task)?.id,
): boolean {
  return choice.category === 'mode' || choice.configId === LADDER_MODE || (modeConfigId !== undefined && choice.configId === modeConfigId)
}

export function legacySelector(task: AcpTask, option: SessionConfigOption): boolean {
  return task.acp.configSource === 'legacy' || task.acp.legacySelectors?.includes(option.id) === true
}

/** What writing a setting uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface ConfigWritesHost {
  readonly state: AcpState
  readonly lives: ReadonlyMap<string, Live>
  readonly lifetime: AbortController
  readonly holds: Map<string, number>
  /** A write that needs a new process owns its session through these; starting, binding and every other write read them. */
  readonly processModeChanges: Map<string, { value: string; authorize?: () => void }>
  readonly launchThinkingChanges: Map<string, { selected: { model: string; value: string }; authorize?: () => void }>
  task(id: string): AcpTask
  busy(key: string, ownsModeWrite?: boolean): boolean
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  flush(taskId?: string): Promise<void>
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
  scheduleIdle(key: string): void
  currentLaunch(project?: ProjectConfig, passed?: LaunchFolders, route?: ModelRoute, mode?: string, account?: string): Launch
  assertLaunch(
    cwd: string,
    confirmed: Confirmed,
    nextMode?: string,
    options?: { preloaded?: ProjectConfig; strictProjectConfig?: boolean },
  ): Promise<Launch>
  attach(taskId: string): Promise<Binding>
  applyMode(taskId: string, binding: Binding, option: SessionConfigOption, value: string, signal: AbortSignal): Promise<void>
  verifyMode(taskId: string, binding: Binding, signal: AbortSignal): Promise<void>
}

export class ConfigWrites {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: ConfigWritesHost,
  ) {}

  changesProcessMode(task: AcpTask, value: string): boolean {
    const processMode = this.context.selection.profile?.processMode
    if (!processMode) return false
    const only = processMode.only
    return !only || value === only || task.acp.launchMode === only || this.host.lives.get(task.summary.id)?.launchMode === only
  }

  /**
   * Records (or clears, when `value` matches `currentLive`) a deferred config choice in `task.acp.startConfig` so an
   * active or attaching turn is never interrupted or blocked with 409.
   */
  async deferChoice(
    task: AcpTask,
    entry: {
      configId: string
      value: string
      category?: SessionConfigOption['category'] | undefined
      label: string
      currentLive?: string | undefined
      isMode?: boolean | undefined
    },
    options: SetConfigOptions,
    reach: { sent: boolean },
  ): Promise<void> {
    const id = task.summary.id
    options.authorize?.()
    reach.sent = true
    const mode = entry.isMode === true || entry.category === 'mode'
    const others = (task.acp.startConfig ?? []).filter(choice =>
      mode ? !isStartModeChoice(task, choice, entry.configId) : choice.configId !== entry.configId,
    )
    if (entry.currentLive !== undefined && entry.value === entry.currentLive) {
      if (others.length) task.acp.startConfig = others
      else delete task.acp.startConfig
    } else {
      task.acp.startConfig = [
        ...others,
        {
          configId: entry.configId,
          value: entry.value,
          ...(mode ? { category: 'mode' as const } : entry.category ? { category: entry.category } : {}),
          label: entry.label,
        },
      ]
    }
    this.host.touch(task)
    this.host.mark(id)
    this.host.notify(id)
    await this.host.flush(id)
  }

  /**
   * Switches a process-level permission mode. While idle, restarts the process now and confirms the mode; while a turn,
   * approval or child is active, records the choice in `startConfig` so the next turn restarts cleanly without blocking.
   */
  async writeProcessMode(task: AcpTask, value: string, options: SetConfigOptions, reach: { sent: boolean }): Promise<void> {
    const id = task.summary.id
    const live = this.host.lives.get(id)
    if (live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', '这个 Harness 不能恢复会话，请在新会话中选择权限。')
    if (
      this.host.busy(id, true)
      || task.summary.status === 'running'
      || task.summary.status === 'waiting-approval'
      || hasUnsettledChildren(live, id)
    ) {
      const option = modeOption(task)
      return this.deferChoice(
        task,
        {
          configId: option?.id ?? LADDER_MODE,
          value,
          category: 'mode',
          label: option?.options.find(item => item.value === value)?.name ?? value,
          currentLive: option?.currentValue,
          isMode: true,
        },
        options,
        reach,
      )
    }
    const beforeConfig = structuredClone(task.config)
    this.host.processModeChanges.set(id, { value, ...(options.authorize ? { authorize: options.authorize } : {}) })
    this.host.enter(this.host.holds, id)
    try {
      options.authorize?.()
      await this.dropStartChoice(id, modeOption(task)?.id ?? LADDER_MODE, true)
      options.authorize?.()
      if (live) await live.wire.stop('stop', this.context.limits.stopGraceMs)
      options.authorize?.()
      reach.sent = true
      const binding = await this.host.attach(id)
      options.authorize?.()
      const agentMode = this.context.selection.profile?.processMode?.agentMode
      if (agentMode && modeOption(task)?.currentValue !== value) {
        const option = modeOption(task)
        if (option) await this.host.applyMode(id, binding, option, value, this.host.lifetime.signal)
      }
      if (modeOption(task)?.currentValue !== value) throw new AppError(503, 'config-outcome-unknown', '没有读到所选权限档位，请核对。')
      await this.rememberProcessMode(task, value, options)
      this.host.notify(id)
    } catch (error) {
      // A failed restart must not leave an uncommitted flag or mutated config option running for the next prompt.
      const replacement = this.host.lives.get(id)
      if (replacement && replacement !== live) await replacement.wire.stop('stop', this.context.limits.stopGraceMs)
      const restored = restoreLaunchFlag(this.context, task)
      const configChanged = !restored && !isDeepStrictEqual(task.config, beforeConfig)
      if (configChanged) task.config = beforeConfig
      if (restored || configChanged) {
        this.host.touch(task)
        this.host.mark(task.summary.id)
        this.host.notify(id)
        await this.host.flush(id).catch(() => {})
      }
      throw error
    } finally {
      this.host.processModeChanges.delete(id)
      this.host.leave(this.host.holds, id)
      this.host.scheduleIdle(id)
    }
  }

  startLaunchThinking(config?: ReadonlyArray<{ configId: string; value: string }>, routedModel?: string): AcpRecord['launchThinking'] {
    const declared = this.context.selection.profile?.launchThinking
    if (!declared) return undefined
    const known = this.host.state.catalogue?.options.find(option => option.category === 'model')
    const model = routedModel ?? config?.find(item => item.configId === (known?.id ?? 'model'))?.value ?? known?.currentValue
    const option = declared(model)
    const picked = option && config?.find(item => item.configId === option.id)?.value
    return model && picked && option.options.some(item => item.value === picked) ? { model, value: picked } : undefined
  }

  async writeLaunchThinking(
    task: AcpTask,
    option: SessionConfigOption,
    value: string,
    options: SetConfigOptions,
    reach: { sent: boolean },
  ): Promise<void> {
    const id = task.summary.id
    const live = this.host.lives.get(id)
    if (live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', '这个 Harness 不能恢复会话，请在新会话中选择思考。')
    const model =
      task.acp.startConfig?.find(item => item.category === 'model')?.value
      ?? task.config?.find(item => item.category === 'model')?.currentValue
    if (!model || !this.context.selection.profile?.launchThinking?.(model)?.options.some(item => item.value === value))
      throw new AppError(400, 'config-value-invalid', '这个模型不支持所选思考设置。')
    if (
      this.host.busy(id)
      || task.summary.status === 'running'
      || task.summary.status === 'waiting-approval'
      || hasUnsettledChildren(live, id)
    ) {
      return this.deferChoice(
        task,
        {
          configId: option.id,
          value,
          category: 'thought_level',
          label: option.options.find(item => item.value === value)?.name ?? value,
          currentLive: option.currentValue,
        },
        options,
        reach,
      )
    }
    const selected = { model, value }
    this.host.launchThinkingChanges.set(id, { selected, ...(options.authorize ? { authorize: options.authorize } : {}) })
    this.host.enter(this.host.holds, id)
    try {
      options.authorize?.()
      await this.dropStartChoice(id, option.id)
      options.authorize?.()
      if (live) await live.wire.stop('stop', this.context.limits.stopGraceMs)
      options.authorize?.()
      reach.sent = true
      const binding = await this.host.attach(id)
      options.authorize?.()
      await this.host.verifyMode(id, binding, this.host.lifetime.signal)
      if (task.config?.find(item => item.id === option.id)?.currentValue !== value)
        throw new AppError(503, 'config-outcome-unknown', '启动设置没有完成，请核对。')
      task.acp.launchThinking = selected
      this.host.touch(task)
      this.host.mark(task.summary.id)
      await this.host.flush(id)
      this.host.notify(id)
    } finally {
      this.host.launchThinkingChanges.delete(id)
      this.host.leave(this.host.holds, id)
      this.host.scheduleIdle(id)
    }
  }

  /** The service's ID of the session's model `value` on its route: the profile's encoding read back, else the value. */
  serviceModelOf(task: AcpTask, value: string): string | undefined {
    const route = task.acp.route
    if (!route) return undefined
    const gateway = this.context.selection.profile?.gateway
    if (gateway?.via === 'launch' && gateway.models) return gateway.models.id(value, route.wire)
    if (gateway?.via === 'providers') {
      const lease = this.host.lives.get(task.summary.id)?.gateway
      const key = modelIdKey(value)
      return lease?.models.find(model => modelIdKey(model) === key)
    }
    return value
  }

  /**
   * Commits deferred process-level mode or launch-thinking choices saved in `startConfig` right before the next turn
   * binds, so `ensureProcess` restarts any idle process with the new flags. Returns a rollback callback in case process
   * startup fails before binding completes.
   */
  async prepareDeferredProcessSettings(task: AcpTask): Promise<(() => Promise<void>) | undefined> {
    const chosen = task.acp.startConfig
    if (!chosen?.length) return undefined
    const modeOpt = modeOption(task)
    const pendingMode = chosen.find(choice => isStartModeChoice(task, choice, modeOpt?.id))
    const needsMode = pendingMode !== undefined && this.changesProcessMode(task, pendingMode.value)
    const launchThinkingFn = this.context.selection.profile?.launchThinking
    const model =
      chosen.find(choice => choice.category === 'model')?.value ?? task.config?.find(option => option.category === 'model')?.currentValue
    const thinkingOption = launchThinkingFn?.(model)
    const pendingThinking =
      thinkingOption && chosen.find(choice => choice.configId === thinkingOption.id || choice.category === 'thought_level')
    const needsThinking =
      model !== undefined
      && pendingThinking !== undefined
      && thinkingOption?.options.some(item => item.value === pendingThinking.value) === true
      && (task.acp.launchThinking?.model !== model || task.acp.launchThinking?.value !== pendingThinking.value)
    if (!needsMode && !needsThinking) return undefined
    const before = {
      expectedMode: task.acp.expectedMode,
      modeBefore: task.acp.modeBefore,
      launchMode: task.acp.launchMode,
      launchHash: task.acp.launchHash,
      accountBase: task.acp.accountBase,
      launchThinking: task.acp.launchThinking ? { ...task.acp.launchThinking } : undefined,
    }
    if (needsMode) await this.rememberProcessMode(task, pendingMode.value, {})
    if (needsThinking) {
      task.acp.launchThinking = { model, value: pendingThinking.value }
      this.host.touch(task)
      this.host.mark(task.summary.id)
      await this.host.flush(task.summary.id)
    }
    return async () => {
      if (before.expectedMode !== undefined) task.acp.expectedMode = before.expectedMode
      else delete task.acp.expectedMode
      if (before.modeBefore !== undefined) task.acp.modeBefore = before.modeBefore
      else delete task.acp.modeBefore
      if (before.launchMode !== undefined) task.acp.launchMode = before.launchMode
      else delete task.acp.launchMode
      if (before.launchHash !== undefined) task.acp.launchHash = before.launchHash
      else delete task.acp.launchHash
      if (before.accountBase !== undefined) task.acp.accountBase = before.accountBase
      else delete task.acp.accountBase
      if (before.launchThinking !== undefined) task.acp.launchThinking = before.launchThinking
      else delete task.acp.launchThinking
      this.host.touch(task)
      this.host.mark(task.summary.id)
      this.host.notify(task.summary.id)
      await this.host.flush(task.summary.id)
    }
  }

  async rememberProcessMode(task: AcpTask, mode: string, write?: SetConfigOptions): Promise<void> {
    const confirmed = confirmedOf(task.acp)
    const project = await projectConfig(this.context, task.acp.cwd, confirmed.folders)
    const launch = await this.host.assertLaunch(task.acp.cwd, confirmed, mode, { preloaded: project })
    const base = task.acp.account ? this.host.currentLaunch(project, confirmed.folders, confirmed.route, mode) : undefined
    write?.authorize?.()
    if (write) chooseMode(task, mode, expectedMode(this.context, task))
    if (launch.launchMode) task.acp.launchMode = launch.launchMode
    else delete task.acp.launchMode
    task.acp.launchHash = launch.hash
    if (base) task.acp.accountBase = base.hash
    this.host.touch(task)
    this.host.mark(task.summary.id)
    await this.host.flush(task.summary.id)
  }

  /**
   * A choice the agent no longer offers or does not take refuses the turn once and is dropped at once,
   * so that it is not tried again even when setting the rest of the draft fails; the session then shows what it runs on.
   */
  async dropStartChoice(taskId: string, configId: string, mode = false): Promise<void> {
    const task = this.host.task(taskId)
    if (!forgetStartChoice(task, configId, mode)) return
    this.host.touch(task)
    this.host.mark(task.summary.id)
    this.host.notify(taskId)
    await this.host.flush(taskId)
  }

  applyModel(task: AcpTask): void {
    const model = modelName(task.config)
    if (model) task.summary.model = clip(model, 200)
    // The route's summary and stored target name the model the session runs on now, which a change within the service moves.
    const route = task.acp.route
    const gateway = this.context.selection.profile?.gateway
    const value = task.config?.find(option => option.category === 'model')?.currentValue
    const lease = this.host.lives.get(task.summary.id)?.gateway
    const id = route && value !== undefined && lease ? this.serviceModelOf(task, value) : undefined
    const initialPending =
      (gateway?.via === 'providers' || gateway?.models !== undefined)
      && (!task.acp.routeModelSet || task.acp.startConfig?.some(choice => choice.category === 'model') === true)
    if (route && id !== undefined && lease?.models.includes(id) && !initialPending) {
      if (route.model !== id) route.model = id
      if (task.summary.modelRoute && task.summary.modelRoute.model !== id) {
        const bypassed = task.summary.modelRoute.bypassed
        task.summary.modelRoute = { ...routeSummary(route), ...(bypassed ? { bypassed } : {}) }
      }
    }
  }
}

/** What reading a setting back uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface ConfigReadsHost {
  readonly state: AcpState
  readonly lives: ReadonlyMap<string, Live>
  /** Sessions being read here: nothing else may reach their process meanwhile. */
  readonly checking: Set<string>
  readonly unconfirmed: ReadonlySet<string>
  readonly requests: Pick<Requests, 'openApprovals'>
  readonly configWrites: Pick<ConfigWrites, 'changesProcessMode' | 'rememberProcessMode'>
  /** `RouteMoves`, spelled out: `route-move.ts` imports this file. */
  readonly routeMoves: { readRoute(task: AcpTask, option: SessionConfigOption, choice: ModelChoice): ConfigReading }
  ready(): Promise<void>
  task(id: string): AcpTask
  busy(key: string, ownsModeWrite?: boolean): boolean
  assertUsable(task: AcpTask): void
  assertLaunch(cwd: string, confirmed: Confirmed, nextMode?: string): Promise<Launch>
  attach(taskId: string): Promise<Binding>
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  flush(taskId?: string): Promise<void>
  scheduleIdle(key: string): void
}

export class ConfigReads {
  /** How many times each session's agent has reported its options, from a response or a notification. */
  readonly configReports = new Map<string, number>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: ConfigReadsHost,
  ) {}

  async readConfig(sessionId: string, configId: string, value: string): Promise<ConfigReading> {
    await this.host.ready()
    const task = this.host.task(sessionId)
    if (configId === AUTO_CONTINUE_CONFIG_ID) {
      const currentValue = task.acp.autoContinue ? 'true' : 'false'
      return { kind: 'read', currentValue, asked: currentValue === value }
    }
    const choice = parseModelChoice(value)
    const chosen = choice && task.config?.find(option => option.id === configId && option.category === 'model')
    if (choice && chosen) return this.host.routeMoves.readRoute(task, chosen, choice)
    // A deferred next-turn choice saved in `startConfig` is already persisted on the Host.
    const isRequestedMode = task.config?.some(option => option.id === configId && isModeOption(task, option)) === true
    const deferred = task.acp.startConfig?.find(item =>
      isRequestedMode ? isStartModeChoice(task, item, configId) : item.configId === configId,
    )
    if (deferred) return { kind: 'read', currentValue: deferred.value, asked: deferred.value === value }
    // The private file records what Latch configured. It cannot prove the effective value of the agent's own overrides.
    if (task.config?.find(option => option.id === configId)?.source === 'launch') return { kind: 'unread' }
    // Opened again, the session would report the agent's defaults: neither the value asked for nor the one before it.
    if (
      this.context.selection.profile?.resumeResetsOptions
      && task.config?.some(option => option.id === configId && !isModeOption(task, option))
    )
      return { kind: 'unread' }
    if (
      this.context.selection.profile?.processMode?.unread
      && task.config?.some(option => option.id === configId && isModeOption(task, option))
      && this.host.configWrites.changesProcessMode(task, value)
    )
      return { kind: 'unread' }
    const busy = (): ConfigReading | undefined => {
      const current = this.host.state.tasks[sessionId]
      if (!current || this.host.checking.has(sessionId) || this.host.busy(sessionId) || this.host.requests.openApprovals(sessionId).length)
        return { kind: 'busy', reason: 'running' }
      if (current.summary.status === 'running' || current.summary.status === 'waiting-approval') return { kind: 'busy', reason: 'running' }
      // A subagent that went on after its turn would end with the process.
      if (hasUnsettledChildren(this.host.lives.get(sessionId), sessionId)) return { kind: 'busy', reason: 'subagents' }
      return undefined
    }
    const refused = busy()
    if (refused) return refused
    if (!task.acp.acpSessionId) return { kind: 'unread' }
    this.host.checking.add(sessionId)
    try {
      this.host.assertUsable(task)
      await this.host.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
      // Again after the wait, in the same step as the stop: a turn reserved meanwhile keeps its process.
      this.host.checking.delete(sessionId)
      const late = busy()
      this.host.checking.add(sessionId)
      if (late) return late
      const live = this.host.lives.get(sessionId)
      if (live) {
        if (live.initialized && !live.capabilities.resume && !live.capabilities.load) return { kind: 'unread' }
        // The process an unanswered change went to ends first: that change can no longer land after this reading, and
        // the next process reports what the session really runs on when it opens the session again.
        await live.wire.stop('stop', this.context.limits.stopGraceMs)
      }
      const before = this.configReports.get(sessionId) ?? 0
      await this.host.attach(sessionId)
      if ((this.configReports.get(sessionId) ?? 0) === before) return { kind: 'unread' }
      const current = this.host.state.tasks[sessionId]
      const option = current?.config?.find(item => item.id === configId)
      if (!current || !option || (isModeOption(current, option) && this.host.unconfirmed.has(sessionId))) return { kind: 'unread' }
      if (isModeOption(current, option) && this.host.configWrites.changesProcessMode(current, option.currentValue))
        await this.host.configWrites.rememberProcessMode(current, option.currentValue)
      const asked =
        option.currentValue === value || this.context.selection.profile?.configValueMatches?.(configId, value, option.currentValue) === true
      // The person chose this mode and the agent runs in it: the next turn keeps it instead of setting the old one back.
      const modeRead = asked && isModeOption(current, option) && !current.acp.drift
      const thinkingRead =
        asked
        && option.category === 'thought_level'
        && current.acp.routeThinking !== undefined
        && gatewayThinkingAllowed(this.context, current, undefined, value)
      if (modeRead || thinkingRead) {
        if (modeRead) chooseMode(current, value, current.acp.modeLimit ?? expectedMode(this.context, current))
        if (thinkingRead) current.acp.routeThinking = value
        this.host.touch(current)
        this.host.mark(current.summary.id)
        await this.host.flush(sessionId)
      }
      return { kind: 'read', currentValue: option.currentValue, asked }
    } catch (error) {
      this.context.limits.log(
        `${this.context.agent.name} 会话 ${sessionId} 读取设置失败：${clip(this.context.redact(message(error)), 200)}`,
      )
      return { kind: 'unread' }
    } finally {
      this.host.checking.delete(sessionId)
      this.host.scheduleIdle(sessionId)
    }
  }

  configReported(taskId: string): void {
    this.configReports.set(taskId, (this.configReports.get(taskId) ?? 0) + 1)
  }
}
