/**
 * The agent's sessions from before Latch: listing them, loading one for a preview on a process held for it, and
 * recording a Latch session bound to it. pi's are read from its own files, with no pi process.
 */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import type { Message } from '@latch-code/protocol'
import {
  AppError,
  type ExternalSessionAdopt,
  type ExternalSessionList,
  type ExternalSessionLoad,
  type ExternalSessionPlace,
} from '@latch-code/sdk'
import { claudeConfigDir } from '../claude-store.ts'
import { resolveCommand } from '../command.ts'
import { agentEnvironment } from '../environment.ts'
import {
  adoptedMessages,
  captured,
  captureUpdate,
  historyNotSupported,
  historyVersionUnchecked,
  isBusy,
  LIST_MAX,
  LIST_MS,
  LOAD_MS,
  newCapture,
  rowGranted,
  sessionBusy,
  sessionGranted,
  sessionUnlisted,
} from '../history.ts'
import { clip, foldConfig, modelName } from '../mapping.ts'
import type { LaunchFolders } from '../permission.ts'
import { listPiSessions, readPiHeader, readPiSession, type PiPlace } from '../pi-store.ts'
import type { HistoryImportRule } from '../profiles/types.ts'
import type { ProjectConfig } from '../project-config.ts'
import { RPC, RpcError, sessionList, sessionState } from '../protocol.ts'
import { RequestTimeout } from '../wires/process.ts'
import { harnessName, hiddenConfig, latchMarks, type RuntimeContext } from './context.ts'
import { outsideProject, scopeUnavailable } from './errors.ts'
import { assertLoadSafe, confirmedLaunch, foldersUnsupported, projectConfig, projectConfigChanged, scopeOf } from './launch.ts'
import type { LoadedRows } from './loaded-rows.ts'
import { makeTemporaryDirectory, removeTemporaryDirectory, tmpRoot } from './tmp-dirs.ts'
import {
  TASK_ID,
  type AcpState,
  type AcpTask,
  type Adopted,
  type Confirmed,
  type ExternalLoad,
  type Launch,
  type Live,
  type Scope,
} from './types.ts'

/** What earlier sessions use of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface ExternalSessionsHost {
  readonly state: AcpState
  readonly rows: Pick<LoadedRows, 'using'>
  readonly lives: ReadonlyMap<string, Live>
  readonly holds: Map<string, number>
  readonly lifetime: AbortController
  now(): string
  ready(): Promise<void>
  assertOpen(): void
  currentLaunch(project?: ProjectConfig, passed?: LaunchFolders): Launch
  ensureProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live>
  discardProcess(key: string): Promise<void>
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
  publicError(error: unknown, live: Live | undefined): AppError
  commitImport(task: AcpTask): Promise<void>
}

export class ExternalSessions {
  /** Earlier agent sessions loaded for a preview, by load ID, each on a process held for it. */
  private readonly external = new Map<string, ExternalLoad>()
  /** Adoptions in progress, by the session ID the Host chose. */
  private readonly adopting = new Map<string, { agentSessionId: string; promise: Promise<Adopted> }>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: ExternalSessionsHost,
  ) {}

  private assertHistoryImport(): void {
    const profile = this.context.selection.profile
    // pi's wire answers no session/list or session/load: Latch reads pi's files, only where the Host lets it. Claude's
    // direct wire reads Claude's store only where the Host lets it.
    if (
      !profile?.historyImport
      || (profile.wire === 'pi' && !this.piPlace())
      || (profile.wire === 'claude' && !this.context.limits.claudeStore)
    )
      throw historyNotSupported(this.context.agent.name)
  }

  /**
   * What pi reads its agent directory and session store from in a process Latch starts (`agentEnvironment`), with the
   * home the start script named; undefined in a Host that may not read CLI stores, or for another wire.
   */
  piPlace(): PiPlace | undefined {
    const home = this.context.limits.cliStore?.home
    const uid = process.getuid?.()
    if (this.context.selection.profile?.wire !== 'pi' || !home || uid === undefined) return undefined
    const env = agentEnvironment({
      resolvedCommand: resolveCommand(this.context.agent.command) ?? this.context.agent.command,
      profile: this.context.profile,
      definitionEnv: this.context.agent.env,
      account: this.context.agent,
      sessionTmpDir: tmpRoot(this.context),
    })
    return { env, home, uid }
  }

  /** pi's sessions in the projects the Host lists, from Latch's own reads of pi's files: no pi process runs. */
  private async listPiExternal(place: PiPlace): Promise<ExternalSessionList> {
    const roots = (this.context.options.projects?.() ?? []).flatMap(project => (project.folders[0] ? [project.folders[0].path] : []))
    const listed = await listPiSessions(place, roots, LIST_MAX)
    return {
      sessions: listed.sessions.map(row => ({
        agentSessionId: row.path,
        cwd: row.cwd,
        ...(row.title ? { title: clip(this.context.redact(row.title.replace(/\s+/gu, ' ').trim()), 200) } : {}),
        updatedAt: row.updatedAt,
      })),
      truncated: listed.truncated,
    }
  }

  /**
   * One pi session read from its file for its preview, without pi: the file must be pi's, of this folder, and the
   * replay is what pi's branch holds. Opening it in pi waits for the session's first turn, after its adoption.
   */
  private async loadPiExternal(place: PiPlace, input: ExternalSessionPlace): Promise<ExternalSessionLoad> {
    const { real: cwd, scope } = await this.externalScope(input)
    const read = await readPiHeader(input.agentSessionId, place.uid)
    if (!read || resolve(read.cwd) !== resolve(input.cwd)) throw sessionUnlisted(harnessName(this.context))
    const replay = await readPiSession(input.agentSessionId, place.uid, read.cwd)
    if (!replay)
      throw new AppError(409, 'history-session-changed', `${harnessName(this.context)} 的这个会话文件读不懂或太大，Latch 没有加载。`)
    const launch = this.host.currentLaunch(await projectConfig(this.context, cwd, scope.passed), scope.passed)
    const capture = newCapture(input.agentSessionId)
    for (const item of replay.updates) captureUpdate(capture, item.update, item.at, this.context.redact)
    const loadId = `load-${randomUUID()}`
    const load: ExternalSessionLoad = {
      loadId,
      ...captured(capture, this.host.now(), this.context.redact),
      ...(replay.model ? { model: clip(this.context.redact(replay.model), 200) } : {}),
      useUnknown: true,
    }
    this.external.set(loadId, { key: `history-${loadId}`, place: structuredClone(input), scope, launch, load })
    return structuredClone(load)
  }

  /** The profile's own conditions on bringing sessions in, when it has any. */
  historyRule(): HistoryImportRule | undefined {
    const rule = this.context.selection.profile?.historyImport
    return typeof rule === 'object' ? rule : undefined
  }

  /** A process that may list and load: it advertises both, in a version the profile's rule covers. */
  private assertHistoryProcess(live: Live): void {
    if (!live.capabilities.list || !live.capabilities.load) throw historyNotSupported(this.context.agent.name)
    const rule = this.historyRule()
    if (rule?.version !== undefined && !(live.agentVersion && new RegExp(rule.version, 'u').test(live.agentVersion)))
      throw historyVersionUnchecked(this.context.agent.name, live.agentVersion && clip(this.context.redact(live.agentVersion), 64))
  }

  /**
   * For a harness whose load stores the folders it is given as the session's own grants: the session's row read again,
   * by its directory, on the process about to load it. Refused when it holds grants or is not listed any more, so the
   * load that follows changes nothing the session stores.
   */
  private async assertUngranted(live: Live, place: ExternalSessionPlace): Promise<void> {
    if (this.historyRule()?.grants !== 'refuse') return
    const deadline = Date.now() + LIST_MS
    let cursor: string | undefined
    for (let seen = 0, pages = 0; seen < LIST_MAX && pages < LIST_MAX; pages++) {
      const left = deadline - Date.now()
      if (left <= 0) break
      const page = sessionList.safeParse(
        await live.wire.request(
          'session/list',
          { cwd: place.cwd, ...(cursor ? { cursor } : {}) },
          Math.min(left, this.context.limits.requestTimeoutMs),
          this.host.lifetime.signal,
        ),
      )
      if (!page.success) throw new AppError(502, 'agent-protocol', `${this.context.agent.name} 的会话列表无效`)
      const row = page.data.sessions.find(item => item.sessionId === place.agentSessionId)
      if (row) {
        if (rowGranted(row.additionalDirectories)) throw sessionGranted(harnessName(this.context))
        return
      }
      seen += page.data.sessions.length
      if (!page.data.nextCursor || cursor === page.data.nextCursor) break
      cursor = page.data.nextCursor
    }
    throw sessionUnlisted(harnessName(this.context))
  }

  /** The agent's sessions with what it reports of them, from a process in a private empty folder that only lists. */
  async listExternalSessions(): Promise<ExternalSessionList> {
    await this.host.ready()
    this.host.assertOpen()
    this.assertHistoryImport()
    const pi = this.piPlace()
    if (pi) return this.listPiExternal(pi)
    const key = `history-list-${randomUUID()}`
    const cwd = await makeTemporaryDirectory(this.context, 'history-')
    try {
      const launch = this.host.currentLaunch(await projectConfig(this.context, cwd))
      const live = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.host.enter(this.host.holds, key)
      try {
        this.assertHistoryProcess(live)
        const skipGranted = this.historyRule()?.grants === 'refuse'
        const deadline = Date.now() + LIST_MS
        const sessions: ExternalSessionList['sessions'] = []
        const withheld: NonNullable<ExternalSessionList['withheld']> = []
        let cursor: string | undefined
        let truncated = false
        // Even pages containing only unreadable rows must not let a broken cursor spin until the deadline.
        for (let pages = 1; ; pages++) {
          const left = deadline - Date.now()
          if (left <= 0) {
            truncated = true
            break
          }
          let result: unknown
          try {
            // No `cwd`: an agent may match it exactly, and the Host filters by the project's folders itself.
            result = await live.wire.request(
              'session/list',
              cursor ? { cursor } : {},
              Math.min(left, this.context.limits.requestTimeoutMs),
              this.host.lifetime.signal,
            )
          } catch (error) {
            if (error instanceof RequestTimeout && sessions.length) {
              truncated = true
              break
            }
            throw error
          }
          const page = sessionList.safeParse(result)
          if (!page.success) throw new AppError(502, 'agent-protocol', `${this.context.agent.name} 的会话列表无效`)
          for (const row of page.data.sessions) {
            if (sessions.length >= LIST_MAX) {
              truncated = true
              break
            }
            // Not offered: loading it would rewrite the grants it stores.
            if (skipGranted && rowGranted(row.additionalDirectories)) {
              if (withheld.length < LIST_MAX) withheld.push({ cwd: row.cwd })
              continue
            }
            sessions.push({
              agentSessionId: row.sessionId,
              cwd: row.cwd,
              ...(row.title ? { title: clip(this.context.redact(row.title), 200) } : {}),
              ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
            })
          }
          if (!page.data.nextCursor) break
          if (sessions.length >= LIST_MAX || pages >= LIST_MAX || page.data.nextCursor === cursor) {
            truncated = true
            break
          }
          cursor = page.data.nextCursor
        }
        return { sessions, truncated, ...(withheld.length ? { withheld } : {}) }
      } catch (error) {
        throw this.host.publicError(error, live)
      } finally {
        this.host.leave(this.host.holds, key)
      }
    } finally {
      await this.host.discardProcess(key)
      await removeTemporaryDirectory(this.context, cwd).catch(() => {})
    }
  }

  /**
   * Where an earlier session may be loaded: its directory at or below the primary folder of a project the Host lists,
   * with the project's other folders as a new session of that project would pass them.
   */
  private async externalScope(place: ExternalSessionPlace): Promise<{ cwd: string; real: string; scope: Scope }> {
    if (typeof place.cwd !== 'string' || !isAbsolute(place.cwd) || place.cwd.includes('\0')) throw outsideProject()
    const project = this.context.options.projects?.().find(item => item.id === place.workspaceId)
    const primary = project?.folders[0]
    if (!project || !primary) throw scopeUnavailable()
    const scope = (await scopeOf(this.context, place, primary.path)) ?? {
      workspaceId: project.id,
      folders: [{ id: primary.id, path: primary.path }],
    }
    const root = await realpath(primary.path).catch(() => undefined)
    const real = await realpath(place.cwd).catch(() => undefined)
    if (!root || !real || (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))) throw outsideProject()
    return { cwd: place.cwd, real, scope }
  }

  /**
   * Loads an earlier session of the agent and keeps its replay, on a process of its own in the session's directory. The
   * project configuration there is checked as for any start; nothing is prompted, so no tool runs. A refusal because the
   * session is open elsewhere is `history-session-busy`, never retried and never taken over.
   */
  async loadExternalSession(place: ExternalSessionPlace): Promise<ExternalSessionLoad> {
    await this.host.ready()
    this.host.assertOpen()
    this.assertHistoryImport()
    const pi = this.piPlace()
    if (pi) return this.loadPiExternal(pi, place)
    // The checked real path, never one through a link: the agent works where the check looked.
    const { real: cwd, scope } = await this.externalScope(place)
    const launch = this.host.currentLaunch(await projectConfig(this.context, cwd, scope.passed), scope.passed)
    const loadId = `load-${randomUUID()}`
    const key = `history-${loadId}`
    this.host.enter(this.host.holds, key)
    try {
      const live = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.assertHistoryProcess(live)
      if (scope.passed?.via === 'acp' && !live.capabilities.additionalDirectories) throw foldersUnsupported(this.context, true)
      try {
        await this.assertUngranted(live, place)
      } catch (error) {
        throw this.host.publicError(error, live)
      }
      await assertLoadSafe(this.context, place.agentSessionId)
      const capture = newCapture(place.agentSessionId)
      live.capture = capture
      let result: unknown
      try {
        result = await live.wire.request(
          'session/load',
          {
            sessionId: place.agentSessionId,
            cwd,
            mcpServers: [],
            ...(scope.passed?.via === 'acp' ? { additionalDirectories: [...scope.passed.paths] } : {}),
          },
          LOAD_MS,
          this.host.lifetime.signal,
        )
      } catch (error) {
        if (error instanceof RpcError && error.code !== RPC.authRequired && error.code !== RPC.notFound && isBusy(error.message))
          throw sessionBusy(harnessName(this.context))
        throw this.host.publicError(error, live)
      } finally {
        live.capture = undefined
      }
      const state = sessionState.safeParse(result)
      const folded = state.success ? foldConfig(state.data, latchMarks(this.context), hiddenConfig(this.context)) : undefined
      const model = modelName(folded?.options)
      const load: ExternalSessionLoad = {
        loadId,
        ...captured(capture, this.host.now(), this.context.redact),
        ...(model ? { model: clip(this.context.redact(model), 200) } : {}),
        ...(this.historyRule()?.useUnknown ? { useUnknown: true as const } : {}),
      }
      this.external.set(loadId, { key, place: structuredClone(place), scope, launch, load })
      return structuredClone(load)
    } catch (error) {
      this.host.leave(this.host.holds, key)
      await this.host.discardProcess(key)
      throw error
    }
  }

  /** Closes a load: `session/close` when the agent offers it, then its process stops. */
  async closeExternalSession(loadId: string): Promise<void> {
    const entry = this.external.get(loadId)
    if (!entry) return
    this.external.delete(loadId)
    const live = this.host.lives.get(entry.key)
    if (live?.initialized && !live.wire.stopping && live.capabilities.close)
      await live.wire
        .request('session/close', { sessionId: entry.place.agentSessionId }, Math.min(this.context.limits.requestTimeoutMs, 10_000))
        .catch(() => {})
    this.host.leave(this.host.holds, entry.key)
    await this.host.discardProcess(entry.key)
  }

  /**
   * The store the adapter lists from. ACP does not name it, so definitions running the same command (by its real path,
   * through links) count as one: they read the same store unless their environment points elsewhere, and then a second
   * import is refused, never doubled. A reinstall to another path is another key.
   */
  historyStore(): string {
    // Claude keeps its sessions in its configuration directory, which the adapter and the direct wire read alike: one
    // store for both routes, wherever the variable that names it comes from (as `agentEnvironment` takes it).
    // An account that keeps its history in the default account's home reads that store: one key with it, so a session
    // of either is never listed as the other's, nor brought in twice.
    const shared = this.context.agent.sharedSessions
    if (this.context.selection.profile?.presetId === 'claude-agent') {
      if (shared) return `claude-config:${sha256Hex(shared.home)}`
      if (this.context.agent.accountDirectory !== undefined) return `claude-config:${sha256Hex(this.context.agent.accountDirectory)}`
      let place = claudeConfigDir(homedir())
      try {
        place = realpathSync(place)
      } catch {
        /* A directory not made yet keeps its name. */
      }
      return `claude-config:${sha256Hex(place)}`
    }
    if (this.context.agent.accountDirectory !== undefined && !shared)
      return `acp-account:${sha256Hex(canonicalJson([this.context.agent.presetId, this.context.agent.accountDirectory]))}`
    const command = resolveCommand(this.context.agent.command) ?? this.context.agent.command
    let resolved = command
    try {
      resolved = realpathSync(command)
    } catch {
      /* A command not found now keeps its name. */
    }
    return `acp-command:${sha256Hex(resolved)}`
  }

  /** The agent's sessions behind this driver's own sessions, past and present; not those brought in. */
  agentSessionIds(): string[] {
    return Object.values(this.host.state.tasks).flatMap(task =>
      [...(task.acp.earlierSessionIds ?? []), ...(task.acp.acpSessionId ? [task.acp.acpSessionId] : [])].filter(
        id => id !== task.acp.imported?.agentSessionId,
      ),
    )
  }

  /**
   * Records a session bound to the agent's earlier session, with the replay as its history. Its next turn resumes that
   * session (or loads it, discarding the replay) as for any session whose process ended, and sets Latch's expected mode
   * and reads it back before the prompt: the session's own mode is not carried over.
   */
  async adoptExternalSession(input: ExternalSessionAdopt): Promise<Adopted> {
    await this.host.ready()
    this.assertHistoryImport()
    if (typeof input.sessionId !== 'string' || !TASK_ID.test(input.sessionId)) throw new AppError(400, 'invalid-input', '会话标识无效。')
    const pending = this.adopting.get(input.sessionId)
    if (pending) {
      if (pending.agentSessionId !== input.agentSessionId) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      return pending.promise
    }
    const existing = this.host.state.tasks[input.sessionId]
    if (existing) {
      if (existing.acp.imported?.agentSessionId !== input.agentSessionId)
        throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      return this.host.rows.using(input.sessionId, () => ({
        sessionId: input.sessionId,
        launchHash: existing.acp.launchHash!,
        messageCount: existing.messages.filter(message => message.imported).length,
        droppedBefore: 0,
      }))
    }
    const promise = this.adoptOnce(input).finally(() => this.adopting.delete(input.sessionId))
    this.adopting.set(input.sessionId, { agentSessionId: input.agentSessionId, promise })
    return promise
  }

  private async adoptOnce(input: ExternalSessionAdopt): Promise<Adopted> {
    this.host.assertOpen()
    let entry = input.loadId ? this.external.get(input.loadId) : undefined
    if (entry && (entry.place.agentSessionId !== input.agentSessionId || entry.place.cwd !== input.cwd)) entry = undefined
    if (!entry) {
      const load = await this.loadExternalSession(input)
      entry = this.external.get(load.loadId)!
    }
    try {
      // Checked again now: a preview's folders and configuration say nothing about this moment.
      // The session works in the checked real path from now on, so a link swapped later cannot move it.
      const { real, scope } = await this.externalScope(input)
      const cwd = real
      // pi runs a session in the folder its file names, whatever folder it was started in: they must be the same.
      const pi = this.piPlace()
      if (pi) {
        const read = await readPiHeader(input.agentSessionId, pi.uid)
        if (!read || (await realpath(read.cwd).catch(() => undefined)) !== cwd) throw sessionUnlisted(harnessName(this.context))
      }
      const launch = this.host.currentLaunch(await projectConfig(this.context, cwd, scope.passed), scope.passed)
      if (launch.hash !== entry.launch.hash) throw projectConfigChanged(this.context)
      this.host.assertOpen()
      if (this.host.state.tasks[input.sessionId]) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同任务内容')
      // One Latch session per agent session: neither one Latch started nor one brought in already.
      if (
        Object.values(this.host.state.tasks).some(
          task =>
            task.acp.acpSessionId === input.agentSessionId
            || task.acp.earlierSessionIds?.includes(input.agentSessionId)
            || task.acp.imported?.agentSessionId === input.agentSessionId,
        )
      )
        throw new AppError(409, 'history-already-imported', '这个会话已经在 Latch 里了。')
      const kept = adoptedMessages(entry.load.messages, entry.load.droppedBefore)
      const at = this.host.now()
      const messages: Message[] = [
        ...(kept.droppedBefore
          ? [
              {
                id: randomUUID(),
                role: 'system' as const,
                text: `更早的 ${kept.droppedBefore} 条消息只在 ${harnessName(this.context)} 里。`,
                imported: true as const,
                createdAt: at,
              },
            ]
          : []),
        ...kept.messages,
      ]
      // The agent holds the session while a load has it open: its own process lets go before the session is recorded.
      await this.closeExternalSession(entry.load.loadId)
      this.host.assertOpen()
      await this.host.commitImport({
        summary: {
          id: input.sessionId,
          title: clip(input.title.replace(/\s+/gu, ' ').trim() || harnessName(this.context), 80),
          status: 'idle',
          updatedAt: at,
          createdAt: at,
          cwd,
          mode: 'agent',
          workspaceId: scope.workspaceId,
          folders: scope.folders.map(({ id, path }) => ({ id, path })),
          ...(scope.passed ? { folderAccess: 'all' as const } : {}),
          // The model the agent's session reports on load (Codex's thread), shown before the first turn.
          ...(entry.load.model ? { model: entry.load.model } : {}),
        },
        messages,
        revision: 1,
        acp: {
          acpSessionId: input.agentSessionId,
          cwd,
          turnSeq: 0,
          launchHash: launch.hash,
          definitionHash: launch.definitionHash,
          bindingHash: launch.bindingHash,
          deletable: false,
          ...(this.context.selection.profile ? { profilePresetId: this.context.selection.profile.presetId } : {}),
          ...(scope.passed ? { folders: [...scope.passed.paths], folderVia: scope.passed.via } : {}),
          imported: { agentSessionId: input.agentSessionId, cwd: real },
          sessionUnmeasuredOrigin: true,
        },
      })
      return { sessionId: input.sessionId, launchHash: launch.hash, messageCount: kept.messages.length, droppedBefore: kept.droppedBefore }
    } finally {
      await this.closeExternalSession(entry.load.loadId)
    }
  }
}
