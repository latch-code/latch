/**
 * The account a session runs as: what that account offers, a setting recorded while no process runs, and putting a move
 * to another account back when it did not complete or the Host stopped in it. `AgentRuntime.writeAccount` makes the move.
 */
import type { HarnessCatalogue, SessionConfigOption } from '@latch-code/protocol'
import type { AcpRecord } from '../store.ts'
import { accountName, type RuntimeContext } from './context.ts'
import { restGoal } from './goals.ts'
import { resolveAccountConfig } from './launch.ts'
import type { AcpState, AcpTask, Live } from './types.ts'

/** An earlier native session of the task, with the account whose store keeps it when that is not this definition. */
export function retireSession(ctx: RuntimeContext, acp: AcpRecord, sessionId: string, account: string | undefined): void {
  acp.earlierSessionIds = [...(acp.earlierSessionIds ?? []), sessionId]
  if (account !== undefined && account !== ctx.agent.id) acp.sessionAccounts = { ...acp.sessionAccounts, [sessionId]: account }
}

/** What these use of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface AccountMovesHost {
  readonly state: AcpState
  readonly lives: ReadonlyMap<string, Live>
  catalogue(): HarnessCatalogue | undefined
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  flush(taskId?: string): Promise<void>
}

export class AccountMoves {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: AccountMovesHost,
  ) {}

  /** A model ID typed for the running account's login; never one for a session on a route, whose gateway would refuse it. */
  isCustomModel(task: AcpTask, option: SessionConfigOption, value: string): boolean {
    if (task.acp.route || option.category !== 'model') return false
    return this.accountCatalogue(task.acp.account).customModels?.includes(value) === true
  }

  /** Cached options and typed models of the account a session runs as (owner or peer). */
  accountCatalogue(id: string | undefined): { catalogue?: HarnessCatalogue; customModels?: readonly string[] } {
    if (id === undefined || id === this.context.agent.id) {
      const catalogue = this.host.catalogue()
      return {
        ...(catalogue ? { catalogue } : {}),
        ...(this.host.state.customModels?.length ? { customModels: this.host.state.customModels } : {}),
      }
    }
    return this.context.limits.accounts?.catalogue?.(id) ?? {}
  }

  /**
   * Records a non-mode config change on a detached idle session (such as right after a deferred account move or idle
   * stop) without cold-starting the agent; `applyStart` applies and reads back every recorded choice before the next turn.
   */
  applyDetachedConfig(task: AcpTask, option: SessionConfigOption, value: string): boolean {
    if (option.category === 'model') {
      const { catalogue, customModels } = this.accountCatalogue(task.acp.account)
      if (!catalogue) return false
      const resolved = resolveAccountConfig(this.context, task, catalogue, value, {
        toName: accountName(this.context, task.acp.account),
        customModels,
        sameStore: true,
        leaving: false,
      })
      if (!resolved) return false
      task.config = resolved.config
      if (resolved.startConfig.length) task.acp.startConfig = resolved.startConfig
      else delete task.acp.startConfig
      return true
    }
    const stored = task.config?.find(item => item.id === option.id)
    if (stored) stored.currentValue = value
    else if (task.config) task.config = [...task.config, { ...option, currentValue: value }]
    else return false
    const others = (task.acp.startConfig ?? []).filter(choice => choice.configId !== option.id)
    const label = option.options.find(item => item.value === value)?.name ?? value
    task.acp.startConfig = [...others, { configId: option.id, value, ...(option.category ? { category: option.category } : {}), label }]
    return true
  }

  /**
   * A move to another account that did not complete: the process ends and the record is what it was. A native session
   * the target opened meanwhile goes with the task's earlier ones, in that account's store, so removing the task
   * deletes it there.
   */
  async restoreAccount(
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
      account: AcpRecord['account']
      sessionAccounts: AcpRecord['sessionAccounts']
      accountBase: AcpRecord['accountBase']
      seed: AcpRecord['seed']
      seedFrom: AcpRecord['seedFrom']
      outsideRead: AcpRecord['outsideRead']
      sessionUsage: AcpRecord['sessionUsage']
      sessionOriginUsage: AcpRecord['sessionOriginUsage']
      sessionUnmeasuredOrigin: AcpRecord['sessionUnmeasuredOrigin']
      sessionCost: AcpRecord['sessionCost']
      turnSessionTotals: AcpRecord['turnSessionTotals']
      noteSent: AcpRecord['noteSent']
      brief: AcpRecord['brief']
      plan: AcpTask['plan']
      goal: AcpTask['goal']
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
    const opened = acp.acpSessionId !== before.acpSessionId ? acp.acpSessionId : undefined
    const openedIn = acp.account
    const put = <K extends keyof AcpRecord>(key: K, value: AcpRecord[K] | undefined) => {
      if (value === undefined) delete acp[key]
      else acp[key] = value
    }
    for (const key of [
      'route',
      'launchHash',
      'definitionHash',
      'bindingHash',
      'routeModelSet',
      'routeThinking',
      'launchThinking',
      'acpSessionId',
      'earlierSessionIds',
      'account',
      'sessionAccounts',
      'accountBase',
      'seed',
      'seedFrom',
      'outsideRead',
      'sessionUsage',
      'sessionOriginUsage',
      'sessionUnmeasuredOrigin',
      'sessionCost',
      'turnSessionTotals',
      'noteSent',
      'brief',
    ] as const)
      put(key, before[key] as never)
    delete acp.accountMove
    delete acp.routeMove
    if (opened !== undefined) retireSession(this.context, acp, opened, openedIn)
    if (before.modelRoute) task.summary.modelRoute = before.modelRoute
    else delete task.summary.modelRoute
    if (before.model !== undefined) task.summary.model = before.model
    if (before.account) task.summary.account = before.account
    else delete task.summary.account
    if (before.config) task.config = before.config
    if (before.plan) task.plan = before.plan
    if (before.goal) task.goal = before.goal
    restGoal(task)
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
    // As in `restoreRoute`.
    await this.host.flush(id).catch(() => {})
    this.host.notify(id)
  }

  /**
   * An account move the Host stopped in: the session runs as the account it left, with that launch, and a native session
   * the target may have opened goes with the earlier ones. Before `unfinishedMove`, which puts a route back.
   */
  unfinishedAccountMove(task: AcpTask): void {
    const move = task.acp.accountMove
    if (!move) return
    const acp = task.acp
    const opened = acp.acpSessionId !== move.acpSessionId ? acp.acpSessionId : undefined
    const openedIn = acp.account
    if (move.account) acp.account = move.account
    else delete acp.account
    if (move.account) task.summary.account = move.account
    else delete task.summary.account
    if (move.acpSessionId) {
      acp.acpSessionId = move.acpSessionId
      if (acp.earlierSessionIds) {
        acp.earlierSessionIds = acp.earlierSessionIds.filter(item => item !== move.acpSessionId)
        if (!acp.earlierSessionIds.length) delete acp.earlierSessionIds
      }
      if (acp.sessionAccounts?.[move.acpSessionId]) {
        const { [move.acpSessionId]: _left, ...rest } = acp.sessionAccounts
        acp.sessionAccounts = rest
        if (!Object.keys(rest).length) delete acp.sessionAccounts
      }
    } else delete acp.acpSessionId
    if (opened !== undefined) retireSession(this.context, acp, opened, openedIn)
    acp.launchHash = move.launchHash
    if (move.accountBase) acp.accountBase = move.accountBase
    else delete acp.accountBase
    if (move.seed !== undefined) acp.seed = move.seed
    else delete acp.seed
    if (move.seedFrom !== undefined) acp.seedFrom = move.seedFrom
    else delete acp.seedFrom
    delete acp.accountMove
    this.host.touch(task)
  }
}
