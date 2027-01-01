/**
 * Moving an idle session to a model of another service, or between a service and the harness's own login: the process
 * ends, a new one starts on the new route, and a move that does not complete, or that the Host stopped in, is put back.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { onModelChoice, type ModelChoice, type SessionConfigOption } from '@latch-code/protocol'
import { AppError, type ConfigReading, type ConfigRefusal, type ModelRoute, type SetConfigOptions } from '@latch-code/sdk'
import { clip } from '../mapping.ts'
import type { LaunchFolders } from '../permission.ts'
import type { ProjectConfig } from '../project-config.ts'
import type { AcpRecord } from '../store.ts'
import type { AccountMoves } from './account-move.ts'
import type { ConfigWrites } from './config-writes.ts'
import type { RuntimeContext } from './context.ts'
import { message } from './errors.ts'
import { hasUnsettledChildren } from './helpers.ts'
import { confirmedOf, projectConfig, storedFolders } from './launch.ts'
import { checkedRoute, routeSummary } from './route-check.ts'
import type { AcpState, AcpTask, Binding, Confirmed, Launch, Live } from './types.ts'

/** What a move uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface RouteMovesHost {
  readonly state: AcpState
  readonly lives: ReadonlyMap<string, Live>
  readonly holds: Map<string, number>
  /** A move owns its session through this until it settles; starting, binding and every other write read it. */
  readonly routeChanges: Map<string, { authorize?: () => void; carry?: true; done: Promise<void> }>
  readonly configWrites: Pick<ConfigWrites, 'serviceModelOf' | 'applyModel'>
  readonly accountMoves: Pick<AccountMoves, 'isCustomModel'>
  now(): string
  task(id: string): AcpTask
  assertUsable(task: AcpTask): void
  /** These two are synchronous: `writeRoute` reserves the session in the same step as they are asked. */
  assertNotChecking(sessionId: string): void
  busy(key: string): boolean
  assertWorkspace(task: AcpTask): Promise<void>
  assertLaunch(cwd: string, confirmed: Confirmed): Promise<Launch>
  currentLaunch(project?: ProjectConfig, passed?: LaunchFolders, route?: ModelRoute, mode?: string, account?: string): Launch
  attach(taskId: string): Promise<Binding>
  publicError(error: unknown, live: Live | undefined): AppError
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId?: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  flush(taskId?: string): Promise<void>
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
  scheduleIdle(key: string): void
}

export class RouteMoves {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: RouteMovesHost,
    /** Marks an error as one that certainly did not apply; `runtime.ts` keeps it, with its own writes. */
    private readonly refusedConfig: (error: unknown, outcome: ConfigRefusal) => unknown,
  ) {}

  /**
   * Moves an idle session to a model of another service, or between a service and the harness's own login. The route is
   * fixed for a process (its token, variables, arguments and files), so the process ends, its token with it, and a new
   * one starts on the new route and resumes the same session; its model is then set and read back as a draft's is. A
   * move that does not complete leaves the session on its previous route: the new process ends, and the next one starts
   * on the old route with the old model set again.
   */
  async writeRoute(
    task: AcpTask,
    option: SessionConfigOption,
    choice: ModelChoice,
    options: SetConfigOptions,
    reach: { sent: boolean },
  ): Promise<void> {
    const id = task.summary.id
    const name = this.context.agent.name
    const gateway = this.context.selection.profile?.gateway
    if (!gateway) throw new AppError(409, 'model-route-locked', `${name} 只用它自己的模型。`)
    const from = task.acp.route
    const target = choice.kind === 'service' ? checkedRoute(options.route) : undefined
    if (choice.kind === 'service' && (target?.providerId !== choice.providerId || target.model !== choice.model))
      throw new AppError(400, 'model-route-invalid', '模型服务的转发设置无效')
    if (choice.kind === 'own' && !from) throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    if (gateway.sessionBoundToRoute && (from === undefined) !== (target === undefined))
      throw new AppError(
        409,
        'model-route-locked',
        from
          ? `${name} 的会话开始时经 Latch，不能换到它自己的登录。新开一个会话用它自己的模型。`
          : `${name} 的会话开始时用它自己的登录，不能换到经 Latch 的模型服务。新开一个会话用这个服务。`,
      )
    this.host.assertUsable(task)
    if (
      onModelChoice(choice, task.summary.modelRoute, option.currentValue)
      && (choice.kind !== 'service' || isDeepStrictEqual(from, target))
    )
      return
    await this.host.assertLaunch(task.acp.cwd, confirmedOf(task.acp))
    await this.host.assertWorkspace(task)
    // What the next process launches, the new route in its fingerprint; refused here when the harness cannot take it.
    const folders = storedFolders(task.acp)
    const project = await projectConfig(this.context, task.acp.cwd, folders)
    const launch = this.host.currentLaunch(project, folders, target, task.acp.launchMode, task.acp.account)
    // A session running as another account keeps the owner's launch beside it (`accountBase`).
    const base = task.acp.account ? this.host.currentLaunch(project, folders, target, task.acp.launchMode) : undefined
    // From here to the reservation below nothing awaits: a turn that began meanwhile is seen, and none can begin after.
    this.host.assertNotChecking(id)
    const live = this.host.lives.get(id)
    if (
      this.host.busy(id)
      || task.summary.status === 'running'
      || task.summary.status === 'waiting-approval'
      || hasUnsettledChildren(live, id)
    )
      throw new AppError(409, 'task-running', '会话空闲后才能换到这个模型。')
    if (live?.initialized && !live.capabilities.resume && !live.capabilities.load)
      throw new AppError(409, 'harness-session-lost', `${name} 不能恢复会话，在新会话中选这个模型。`)
    const own = choice.kind === 'own' ? (this.host.state.catalogue?.options.find(item => item.category === 'model') ?? option) : undefined
    if (own && choice.kind === 'own' && choice.value && !own.options.some(item => item.value === choice.value))
      if (!this.host.accountMoves.isCustomModel(task, own, choice.value))
        throw new AppError(400, 'config-value-invalid', '设置值不在可选范围内')
    const before = {
      route: task.acp.route,
      launchHash: task.acp.launchHash,
      definitionHash: task.acp.definitionHash,
      bindingHash: task.acp.bindingHash,
      routeModelSet: task.acp.routeModelSet,
      routeThinking: task.acp.routeThinking,
      launchThinking: task.acp.launchThinking,
      startConfig: task.acp.startConfig,
      modelRoute: task.summary.modelRoute,
      model: task.summary.model,
      config: task.config,
      acpSessionId: task.acp.acpSessionId,
      earlierSessionIds: task.acp.earlierSessionIds,
      accountBase: task.acp.accountBase,
    }
    // Between the harness's login and a service, one that resumes a session only where it began carries it instead.
    const carry = gateway.carriesAcrossLogin === true && (from === undefined) !== (target === undefined)
    let settled!: () => void
    const done = new Promise<void>(resolve => {
      settled = resolve
    })
    this.host.routeChanges.set(id, {
      ...(options.authorize ? { authorize: options.authorize } : {}),
      ...(carry ? { carry: true as const } : {}),
      done,
    })
    this.host.enter(this.host.holds, id)
    let moved = false
    try {
      options.authorize?.()
      if (live) {
        await live.wire.stop('stop', this.context.limits.stopGraceMs)
        // The token of the route being left ends with its process, and certainly before the next one is issued.
        live.gateway?.close()
      }
      options.authorize?.()
      moved = true
      const acp = task.acp
      // The route left, in the same write as the new one: a Host that stops before the move is done goes back to it.
      const leftModel = before.config?.find(item => item.category === 'model')?.currentValue
      acp.routeMove = {
        ...(before.route ? { route: before.route } : {}),
        launchHash: before.launchHash!,
        ...(before.routeModelSet ? { routeModelSet: true as const } : {}),
        ...(leftModel !== undefined ? { model: leftModel.slice(0, 1024) } : {}),
        ...(before.modelRoute ? { serviceModel: before.modelRoute.model } : {}),
      }
      if (target) acp.route = target
      else delete acp.route
      acp.definitionHash ??= launch.definitionHash
      acp.bindingHash ??= launch.bindingHash
      acp.launchHash = launch.hash
      if (base) acp.accountBase = base.hash
      delete acp.routeModelSet
      delete acp.routeThinking
      delete acp.launchThinking
      // A choice left from before is for the route being left; thinking follows the new model's own default.
      const kept = (acp.startConfig ?? []).filter(
        item => item.category !== 'model' && item.category !== 'thought_level' && item.configId !== option.id,
      )
      const ownChoice =
        own && choice.kind === 'own' && choice.value
          ? [
              {
                configId: own.id,
                value: choice.value,
                category: 'model' as const,
                label: own.options.find(item => item.value === choice.value)?.name ?? choice.value,
              },
            ]
          : []
      if (kept.length + ownChoice.length) acp.startConfig = [...kept, ...ownChoice]
      else delete acp.startConfig
      this.host.mark(id)
      reach.sent = true
      await this.host.attach(id)
      options.authorize?.()
      const current = this.host.task(id)
      const now = current.config?.find(item => item.category === 'model')
      // On its own default, a session that still reports the service's model did not reach the harness's own login.
      const leftValue = before.config?.find(item => item.category === 'model')?.currentValue
      const landed = target
        ? now === undefined || this.host.configWrites.serviceModelOf(current, now.currentValue) === target.model
        : choice.kind !== 'own' || (choice.value ? now?.currentValue === choice.value : now === undefined || now.currentValue !== leftValue)
      if (!landed) throw new AppError(409, 'model-unverified', `${name} 没有换到所选模型。`)
      if (target) current.summary.modelRoute = routeSummary(current.acp.route ?? target)
      else delete current.summary.modelRoute
      this.host.configWrites.applyModel(current)
      const shown = target
        ? (current.acp.route?.model ?? target.model)
        : (now?.options.find(item => item.value === now.currentValue)?.name ?? now?.currentValue)
      const service = target && options.routeName ? ` · ${clip(this.context.redact(options.routeName), 64)}` : ''
      current.messages.push({
        id: randomUUID(),
        role: 'system',
        text: `模型改为 ${clip(this.context.redact(shown ?? '默认模型'), 200)}${target ? ` · 经 Latch${service}` : ''}`,
        createdAt: this.host.now(),
      })
      delete current.acp.routeMove
      this.host.touch(current)
      this.host.mark(current.summary.id)
      await this.host.flush()
      this.host.notify(id)
    } catch (error) {
      if (!moved) throw error
      const restored = await this.restoreRoute(id, before, option.id).then(
        () => true,
        (failure: unknown) => {
          this.context.limits.log(`${name} 会话 ${id} 没能退回原来的模型：${clip(this.context.redact(message(failure)), 200)}`)
          return false
        },
      )
      // Back on the previous route, the move certainly did not apply; not back, what the session runs on is unknown.
      if (!restored) throw new AppError(503, 'config-outcome-unknown', `${name} 换模型没有完成，也没能退回原来的模型，请核对。`)
      throw this.refusedConfig(error instanceof AppError ? error : this.host.publicError(error, this.host.lives.get(id)), 'refused')
    } finally {
      this.host.routeChanges.delete(id)
      this.host.leave(this.host.holds, id)
      this.host.scheduleIdle(id)
      settled()
    }
  }

  /**
   * A move that did not complete: the process on the new route ends, and the session's record is the old route's again,
   * with its model set again before the next prompt, since the new process may have changed what the agent keeps.
   */
  private async restoreRoute(
    id: string,
    before: {
      route: AcpRecord['route']
      launchHash: AcpRecord['launchHash']
      definitionHash: AcpRecord['definitionHash']
      bindingHash: AcpRecord['bindingHash']
      routeModelSet: AcpRecord['routeModelSet']
      routeThinking: AcpRecord['routeThinking']
      launchThinking: AcpRecord['launchThinking']
      startConfig: AcpRecord['startConfig']
      modelRoute: AcpTask['summary']['modelRoute']
      model: AcpTask['summary']['model']
      config: AcpTask['config']
      acpSessionId: AcpRecord['acpSessionId']
      earlierSessionIds: AcpRecord['earlierSessionIds']
      accountBase: AcpRecord['accountBase']
    },
    modelId: string,
  ): Promise<void> {
    const live = this.host.lives.get(id)
    if (live) {
      await live.wire.stop('stop', this.context.limits.stopGraceMs)
      live.gateway?.close()
    }
    const task = this.host.state.tasks[id]
    if (!task) return
    const acp = task.acp
    const put = <K extends keyof AcpRecord>(key: K, value: AcpRecord[K] | undefined) => {
      if (value === undefined) delete acp[key]
      else acp[key] = value
    }
    put('route', before.route)
    put('accountBase', before.accountBase)
    put('launchHash', before.launchHash)
    put('definitionHash', before.definitionHash)
    put('bindingHash', before.bindingHash)
    put('routeModelSet', before.routeModelSet)
    put('routeThinking', before.routeThinking)
    put('launchThinking', before.launchThinking)
    delete acp.routeMove
    // A session carried onto the new route is the agent's new one: the old one is the session's again, the new one goes
    // with the session's earlier ones.
    if (acp.acpSessionId !== before.acpSessionId) {
      const carried = acp.acpSessionId
      put('acpSessionId', before.acpSessionId)
      const earlier = (before.earlierSessionIds ?? []).concat(carried ? [carried] : [])
      put('earlierSessionIds', earlier.length ? earlier : undefined)
    }
    if (before.modelRoute) task.summary.modelRoute = before.modelRoute
    else delete task.summary.modelRoute
    if (before.model !== undefined) task.summary.model = before.model
    if (before.config) task.config = before.config
    const previous = before.config?.find(item => item.category === 'model')
    const others = (before.startConfig ?? []).filter(item => item.configId !== modelId)
    acp.startConfig = previous
      ? [
          ...others,
          {
            configId: previous.id,
            value: previous.currentValue,
            category: 'model',
            label: previous.options.find(item => item.value === previous.currentValue)?.name ?? previous.currentValue,
          },
        ]
      : others
    if (!acp.startConfig.length) delete acp.startConfig
    this.host.touch(task)
    this.host.mark(task.summary.id)
    await this.host.flush()
    this.host.notify(id)
  }

  /**
   * A move the Host stopped in: the session is on the route it left, with that route's fingerprint, and its model is set
   * again before the next prompt. A session carried onto another provider has no such record (`routeMove` went with it).
   */
  unfinishedMove(task: AcpTask): void {
    const move = task.acp.routeMove
    if (!move) return
    const acp = task.acp
    if (move.route) acp.route = move.route
    else delete acp.route
    acp.launchHash = move.launchHash
    if (move.routeModelSet) acp.routeModelSet = true
    else delete acp.routeModelSet
    delete acp.routeThinking
    if (move.route) task.summary.modelRoute = routeSummary({ ...move.route, model: move.serviceModel ?? move.route.model })
    else delete task.summary.modelRoute
    const option = task.config?.find(item => item.category === 'model')
    const others = (acp.startConfig ?? []).filter(item => item.category !== 'model')
    acp.startConfig =
      option && move.model !== undefined ? [...others, { configId: option.id, value: move.model, category: 'model' }] : others
    if (!acp.startConfig.length) delete acp.startConfig
    delete acp.routeMove
    this.host.touch(task)
  }

  /** What the session runs on now, from Latch's record of its route and the model the agent last reported. */
  readRoute(task: AcpTask, option: SessionConfigOption, choice: ModelChoice): ConfigReading {
    const id = task.summary.id
    if (this.host.routeChanges.has(id)) return { kind: 'busy', reason: 'running' }
    // A move recorded but not read back yet (the Host stopped during it): the next turn sets and reads the model first.
    if (
      (task.acp.route && !task.acp.routeModelSet)
      || (choice.kind === 'own'
        && !task.acp.route
        && task.acp.startConfig?.some(item => item.category === 'model' && item.value === choice.value))
    )
      return { kind: 'unread' }
    const asked = onModelChoice(choice, task.summary.modelRoute, option.currentValue)
    return { kind: 'read', currentValue: option.currentValue, asked }
  }
}
