/**
 * What becomes of the agent's own copy of a session Latch deletes: asked of the agent, its command, its store or its
 * record, each only where the harness and the Host allow it. It runs in the background, once Latch's record is gone.
 */
import { randomUUID } from 'node:crypto'
import { lstat, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { ModelRoute } from '@latch-code/sdk'
import { ClaudeStore } from '../claude-store.ts'
import { resolveCommand } from '../command.ts'
import { accountEnvironment } from '../environment.ts'
import { loginShellValues } from '../login-shell.ts'
import { runPresetProgram } from '../login.ts'
import { clip } from '../mapping.ts'
import type { LaunchFolders } from '../permission.ts'
import type { ProjectConfig } from '../project-config.ts'
import { RPC, RpcError } from '../protocol.ts'
import type { AccountBindingRecord, AgentRecord } from '../types.ts'
import type { RuntimeContext } from './context.ts'
import { message } from './errors.ts'
import { claudeEnvironment, confirmedLaunch, projectConfig, storeEnvironment } from './launch.ts'
import { makeTemporaryDirectory, removeTemporaryDirectory, tmpDirFor } from './tmp-dirs.ts'
import type { Confirmed, Launch, Live } from './types.ts'

/** Claude's direct wire, allowed to read its store: it deletes a session's record in a reader process, not in `claude`. */
export function deletesWithoutStart(ctx: RuntimeContext): boolean {
  return ctx.selection.profile?.wire === 'claude' && ctx.limits.claudeStore
}

/**
 * The harness's own folder of each of these sessions, once its process is gone (`HarnessProfile.sessionFolders`): only a
 * plain directory named by the ID right below the root, whose record names the session's folder.
 */
async function removeSessionFolders(ctx: RuntimeContext, ids: readonly string[], cwd: string): Promise<void> {
  const folders = ctx.selection.profile?.sessionFolders
  if (!folders || !ids.length) return
  const home = process.env.HOME || loginShellValues().HOME
  const root = folders.root({ ...(home ? { HOME: home } : {}), ...ctx.agent.env, ...accountEnvironment(ctx.agent) })
  if (!root || !isAbsolute(root)) return
  const realRoot = await realpath(root).catch(() => undefined)
  if (!realRoot) return
  for (const id of ids) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(id)) continue
    const folder = join(realRoot, id)
    const stats = await lstat(folder).catch(() => undefined)
    if (!stats?.isDirectory() || (await realpath(folder).catch(() => undefined)) !== folder) continue
    if (!(await folders.owns(folder, cwd).catch(() => false))) continue
    await rm(folder, { recursive: true, force: true })
    ctx.limits.log(`已删除 ${ctx.agent.name} 为这个 Latch 会话保存的会话文件夹。`)
  }
}

/** ACP's delete, or the harness's own where it offers that instead (`HarnessProfile.deleteMethod`). */
export function deleteMethod(ctx: RuntimeContext): string {
  return ctx.selection.profile?.deleteMethod ?? 'session/delete'
}

function recordForAccount(ctx: RuntimeContext, binding: AccountBindingRecord | undefined): AgentRecord {
  if (!binding) return ctx.agent
  const { accountDirectory: _dir, sharedSessions: _shared, ...rest } = ctx.agent
  return {
    ...rest,
    id: binding.id,
    name: binding.name,
    presetId: binding.presetId,
    ...(binding.accountDirectory !== undefined ? { accountDirectory: binding.accountDirectory } : {}),
    ...(binding.sharedSessions !== undefined ? { sharedSessions: binding.sharedSessions } : {}),
  }
}

/** What a delete request carries: the session, and the folder it was opened in for a harness that wants it (Qwen Code). */
export function deleteParams(ctx: RuntimeContext, method: string, sessionId: string, cwd: string | undefined): Record<string, string> {
  return method !== 'session/delete' && ctx.selection.profile?.deleteWithFolder && cwd !== undefined ? { sessionId, cwd } : { sessionId }
}

/** The subagent sessions of these, from the harness's record (`childSessionsInRecord`); none without the Host's read. */
async function childSessions(ctx: RuntimeContext, sessionIds: readonly string[]): Promise<string[]> {
  const profile = ctx.selection.profile
  const read = ctx.limits.storeAccess?.childSessions
  if (!profile?.childSessionsInRecord || !read || !sessionIds.length) return []
  return read({ presetId: profile.presetId, sessionIds, inherited: storeEnvironment(ctx) }).catch(() => [])
}

/** The record of sessions Latch opened, removed by the Host for a harness that cannot delete one (`removesOwnSessions`). */
export async function removeOwnSessions(ctx: RuntimeContext, sessionIds: readonly string[], cwd: string): Promise<void> {
  const profile = ctx.selection.profile
  const remove = ctx.limits.storeAccess?.removeSession
  const command = ctx.agent.confirmedCommand ?? resolveCommand(ctx.agent.command)
  if (!profile?.removesOwnSessions || !remove || !command) return
  const inherited = storeEnvironment(ctx)
  for (const sessionId of sessionIds) await remove({ presetId: profile.presetId, sessionId, cwd, command, inherited }).catch(() => false)
}

/** What cleaning up uses of the runtime. */
interface SessionCleanupHost {
  readonly lives: ReadonlyMap<string, Live>
  readonly spawning: ReadonlyMap<string, Promise<Live>>
  readonly holds: Map<string, number>
  assertLaunch(cwd: string, confirmed: Confirmed): Promise<Launch>
  bindingOf(id: string | undefined): AccountBindingRecord | undefined
  currentLaunch(project?: ProjectConfig, passed?: LaunchFolders, route?: ModelRoute, mode?: string, account?: string): Launch
  ensureProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live>
  discardProcess(key: string): Promise<void>
  holdIdle(live: Live): void
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
}

export class SessionCleanup {
  /** Background cleanup of removed tasks: session/delete, process stop, temporary directory. */
  readonly forgetting = new Map<string, Promise<void>>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: SessionCleanupHost,
  ) {}

  /**
   * Cleans up after a removed task in the background: asks the agent to delete its sessions when it offers that,
   * starting a process only for the launch on record and only in a project the Host still lists, then stops
   * the process and removes its TMPDIR. Otherwise, or after a failure, only the agent's own copy is left behind.
   */
  forget(
    key: string,
    allSessionIds: readonly string[],
    cwd: string,
    deletable: boolean,
    confirmed: Confirmed,
    listed: () => Promise<boolean>,
    privately = false,
    accountOf: (sessionId: string) => string | undefined = () => confirmed.account,
  ): void {
    const profile = this.context.selection.profile
    const own = (id: string | undefined) => (id === this.context.agent.id ? undefined : id)
    let acpSessionIds = allSessionIds
    const elsewhere = new Map<string, string[]>()
    for (const id of allSessionIds) {
      const account = own(accountOf(id))
      if (account === own(confirmed.account)) continue
      // The owner's sessions in a task now running as another account: deleted as the owner, not by its process.
      const group = account ?? this.context.agent.id
      elsewhere.set(group, [...(elsewhere.get(group) ?? []), id])
    }
    const work: Promise<void> = (async () => {
      try {
        await this.host.spawning.get(key)?.catch(() => undefined)
        let live = this.host.lives.get(key)
        if (live && (!live.initialized || live.wire.stopping)) {
          await live.wire.exited
          live = undefined
        }
        for (const [account, ids] of elsewhere) await this.forgetIn(key, account, ids, cwd, privately).catch(() => {})
        acpSessionIds = acpSessionIds.filter(id => own(accountOf(id)) === own(confirmed.account))
        if (!acpSessionIds.length) return
        for (const id of acpSessionIds) {
          live?.sessions.delete(id)
          live?.latchMcp?.delete(id)
        }
        // Claude's direct wire deletes in a reader process with the session's environment, nothing of the project's
        // runs: no launch fingerprint, project or command is needed for it.
        if (!live && deletesWithoutStart(this.context)) {
          const store = new ClaudeStore(claudeEnvironment(this.context, key, this.host.bindingOf(own(confirmed.account))))
          for (const id of acpSessionIds) {
            if ((await store.busy(id).catch(() => ({ busy: true }))).busy) continue
            await store.delete(id, cwd).catch(() => {})
          }
          return
        }
        if (!live?.capabilities.delete && privately) {
          if (live) await live.wire.stop('stop', this.context.limits.stopGraceMs).catch(() => {})
          await this.deletePrivately(acpSessionIds, own(confirmed.account))
          return
        }
        if (this.context.selection.profile?.deleteCommand) {
          if (live) await live.wire.stop('stop', this.context.limits.stopGraceMs).catch(() => {})
          if (deletable) await this.deleteByCommand(acpSessionIds, own(confirmed.account))
          return
        }
        // Removed from the record after the process is gone, below; no process is started for it.
        if (this.context.selection.profile?.removesOwnSessions) return
        if (
          live
            ? !live.capabilities.delete
            : !deletable
              || !(await this.host.assertLaunch(cwd, confirmed).then(
                () => true,
                () => false,
              ))
        )
          return
        // Agents can run code from their working directory, and the other folders they receive, at start-up; a project
        // the owner removed, or one that lost a session's folder, gets none. Claude's direct wire starts nothing to delete.
        if (!live && !deletesWithoutStart(this.context) && !(await listed())) {
          this.context.limits.log(
            `已删除 ${this.context.agent.name} 会话在 Latch 中的记录。该会话使用的文件夹已不在 Host 的项目列表中，未启动 ${this.context.agent.name} 删除它自己保存的会话副本。`,
          )
          return
        }
        const target = live ?? (await this.host.ensureProcess(key, cwd, confirmed))
        for (const id of acpSessionIds) {
          target.sessions.delete(id)
          target.latchMcp?.delete(id)
        }
        if (!target.capabilities.delete) return
        this.host.holdIdle(target)
        // Its subagents' sessions, which deleting the parent leaves, first: the parent is what links them.
        const children = await childSessions(this.context, acpSessionIds)
        await this.deleteAgentSessions(target, [...children, ...acpSessionIds], cwd)
      } catch {
        /* Best effort. */
      } finally {
        const live = this.host.lives.get(key)
        if (live) await live.wire.stop('stop', this.context.limits.stopGraceMs).catch(() => {})
        await removeTemporaryDirectory(this.context, tmpDirFor(this.context, key)).catch(() => {})
        await removeSessionFolders(this.context, allSessionIds, cwd).catch(() => {})
        if (this.context.selection.profile?.removesOwnSessions) await removeOwnSessions(this.context, allSessionIds, cwd).catch(() => {})
      }
    })().finally(() => {
      if (this.forgetting.get(key) === work) this.forgetting.delete(key)
    })
    this.forgetting.set(key, work)
  }

  /** `session/delete` for each, in the order given; one the agent refuses is said in the Host's log, the rest go on. */
  private async deleteAgentSessions(target: Live, ids: readonly string[], cwd?: string): Promise<void> {
    for (const id of ids)
      await target.wire
        .request(
          deleteMethod(this.context),
          deleteParams(this.context, deleteMethod(this.context), id, cwd),
          Math.min(this.context.limits.requestTimeoutMs, 10_000),
        )
        .catch((error: unknown) => {
          // Gone already, which is what was asked for.
          if (error instanceof RpcError && error.code === RPC.notFound) return
          const said = clip(this.context.redact(message(error)), 300)
          this.context.limits.log(
            `已删除 ${this.context.agent.name} 会话在 Latch 中的记录；${this.context.agent.name} 自己保存的一份会话副本没有删除：${said}`,
          )
        })
  }

  /**
   * Native sessions of a removed task kept in another account's store (`AcpRecord.sessionAccounts`), deleted there as
   * that account: by Claude's store reader, or by a Codex process of that account in a private empty folder. An account
   * the Host no longer offers keeps them.
   */
  private async forgetIn(key: string, account: string, ids: readonly string[], cwd: string, privately: boolean): Promise<void> {
    let binding: AccountBindingRecord | undefined
    try {
      binding = this.host.bindingOf(account)
    } catch {
      this.context.limits.log(
        `已删除 ${this.context.agent.name} 会话在 Latch 中的记录；它在另一个账号里的会话副本没有删除，因为那个账号已不可用。`,
      )
      return
    }
    if (deletesWithoutStart(this.context)) {
      const store = new ClaudeStore(claudeEnvironment(this.context, key, binding))
      for (const id of ids) {
        if ((await store.busy(id).catch(() => ({ busy: true }))).busy) continue
        await store.delete(id, cwd).catch(() => {})
      }
      return
    }
    if (this.context.selection.profile?.deleteCommand) {
      await this.deleteByCommand(ids, binding?.id)
      return
    }
    if (privately) await this.deletePrivately(ids, binding?.id)
  }

  /** Deletes sessions through `HarnessProfile.deleteCommand` in `tmpdir()`, without starting an ACP process in `cwd`. */
  async deleteByCommand(ids: readonly string[], accountId?: string, quiet = false): Promise<void> {
    const command = this.context.selection.profile?.deleteCommand
    if (!command || !ids.length) return
    const record = recordForAccount(this.context, this.host.bindingOf(accountId))
    for (const id of ids) {
      const args = command.args(id)
      if (!args) continue
      const result = await runPresetProgram(record, args, {
        timeoutMs: command.timeoutMs,
        maxOutput: 16 * 1024,
        ...(command.env ? { env: command.env } : {}),
      })
      if (!quiet && result && result.code !== 0) {
        this.context.limits.log(
          `已删除 ${this.context.agent.name} 会话在 Latch 中的记录；${this.context.agent.name} 自己保存的一份会话副本没有删除。`,
        )
      }
    }
  }

  /** The agent's sessions deleted by a process of the current definition in a private empty folder, then stopped. */
  private async deletePrivately(ids: readonly string[], account?: string): Promise<void> {
    const key = `delete-${randomUUID()}`
    const cwd = await makeTemporaryDirectory(this.context, 'delete-')
    try {
      const launch = this.host.currentLaunch(await projectConfig(this.context, cwd), undefined, undefined, undefined, account)
      const live = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
      if (!live.capabilities.delete) return
      this.host.enter(this.host.holds, key)
      try {
        await this.deleteAgentSessions(live, ids)
      } finally {
        this.host.leave(this.host.holds, key)
      }
    } finally {
      await this.host.discardProcess(key)
      await removeTemporaryDirectory(this.context, cwd).catch(() => {})
    }
  }
}
