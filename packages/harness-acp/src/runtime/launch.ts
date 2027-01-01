/**
 * What a process of a session is launched with (its folders, project configuration, account, gateway route, mode and
 * thinking level) and the launch on record it is checked against.
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { writeFilesAtomic } from '@latch-code/core/node-kit'
import { LADDER_MODE, type HarnessCatalogue, type SessionConfigOption } from '@latch-code/protocol'
import { AppError, type CreateTaskInput, type ModelGatewayLease, type ModelRoute, type ProjectFolder } from '@latch-code/sdk'
import { gatewayThinkingLevels } from '../catalogue.ts'
import { CODEX_TIER_ID } from '../codex-models.ts'
import { resolveCommand } from '../command.ts'
import { fnmMultishellLink } from '../fnm-path.ts'
import { accountEnvironment, agentEnvironment, assertAccountWorkspace, inheritedValues, programPaths } from '../environment.ts'
import { buildGatewayCatalog } from '../gateway-catalog.ts'
import { clip } from '../mapping.ts'
import { classifyMode, launchHash, selectProfile, type LaunchFolders, type LaunchRoute } from '../permission.ts'
import type { GatewayPlace, HarnessProfile } from '../profiles/types.ts'
import { fingerprintProjectConfig, type ProjectConfig } from '../project-config.ts'
import { providersList } from '../protocol.ts'
import type { AcpRecord, StartChoice } from '../store.ts'
import type { AccountBindingRecord } from '../types.ts'
import type { AgentWire } from '../wires/types.ts'
import { expectedMode, harnessName, isModeOption, modeOption as modeOptionOf, type RuntimeContext } from './context.ts'
import { scopeUnavailable } from './errors.ts'
import { isObject } from './helpers.ts'
import { tokenEnvOf } from './route-check.ts'
import { assertPrivateDirectory, makePrivateDirectory, tmpDirFor, tmpRoot } from './tmp-dirs.ts'
import type { AcpTask, Confirmed, Launch, Live, Scope } from './types.ts'

/** How the folders a launch passes are compared: in order, with how they are passed. */
export function foldersKey(folders: LaunchFolders | undefined): string {
  return folders?.paths.length ? JSON.stringify([folders.via, folders.paths]) : ''
}

/** The folders a session's stored launch passes, as `Confirmed` carries them. */
export function storedFolders(acp: AcpRecord): LaunchFolders | undefined {
  return acp.folderVia && acp.folders?.length ? { via: acp.folderVia, paths: [...acp.folders] } : undefined
}

/**
 * The record a process started from `launch` is checked against. Taken whole from the launch: a part left out is
 * computed again without it, and the fingerprint no longer matches.
 */
export function confirmedLaunch(launch: Launch): Confirmed {
  return {
    launchHash: launch.hash,
    definitionHash: launch.definitionHash,
    bindingHash: launch.bindingHash,
    ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
    ...(launch.folders ? { folders: launch.folders } : {}),
    ...(launch.route ? { route: launch.route } : {}),
    ...(launch.account ? { account: launch.account } : {}),
  }
}

/** The launch on record for a session, from its stored record. */
export function confirmedOf(acp: AcpRecord): Confirmed {
  const folders = storedFolders(acp)
  return {
    launchHash: acp.launchHash,
    definitionHash: acp.definitionHash,
    ...(acp.bindingHash ? { bindingHash: acp.bindingHash } : {}),
    ...(acp.launchMode ? { launchMode: acp.launchMode } : {}),
    ...(folders ? { folders } : {}),
    ...(acp.route ? { route: acp.route } : {}),
    ...(acp.account ? { account: acp.account } : {}),
  }
}

export async function workspace(ctx: RuntimeContext, input: string | undefined): Promise<string> {
  const target = input ?? ctx.workspaceRoot
  if (typeof target !== 'string' || !isAbsolute(target)) throw new AppError(400, 'workspace-unavailable', '工作目录必须是 已添加的项目目录')
  const real = await realpath(target).catch(() => undefined)
  const roots = (ctx.options.workspaces?.() ?? [ctx.workspaceRoot]).map(root => resolve(root))
  if (real) for (const root of roots) if ((await realpath(root).catch(() => undefined)) === real) return root
  throw new AppError(400, 'workspace-unavailable', '工作目录不是 已添加的项目目录，或目录已不存在')
}

/**
 * Whether a session may still work where it started. One that recorded folders needs its project in `projects()`
 * with each of them (same ID and real path, and for the folders the agent receives the real path it was given); a
 * different primary folder now does not matter. One without folders needs its directory among `workspaces()`.
 */
async function matchProjectFolderPath(
  project: { folders: ReadonlyArray<ProjectFolder>; worktreePaths?: Readonly<Record<string, readonly string[]>> },
  listed: ProjectFolder,
  path: string,
): Promise<{ real: string; resolved: string } | undefined> {
  const real = await realpath(path).catch(() => undefined)
  if (!real) return undefined
  const listedReal = await realpath(listed.path).catch(() => undefined)
  if (listedReal && real === listedReal) return { real, resolved: resolve(listed.path) }
  const allowed = project.worktreePaths?.[listed.id]
  if (!allowed?.length) return undefined
  for (const candidate of allowed) {
    const candidateReal = await realpath(candidate).catch(() => undefined)
    if (candidateReal && real === candidateReal) return { real, resolved: resolve(candidate) }
  }
  return undefined
}

export async function stillListed(ctx: RuntimeContext, task: Pick<AcpTask, 'summary' | 'acp'>): Promise<boolean> {
  const { workspaceId, folders } = task.summary
  // A session brought in works in a directory at or below the primary folder: it must still be the one it was then.
  const imported = task.acp.imported
  if (imported) {
    const real = await realpath(task.acp.cwd).catch(() => undefined)
    const root = folders?.[0] && (await realpath(folders[0].path).catch(() => undefined))
    if (!real || !root || real !== imported.cwd || (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)))
      return false
  }
  if (folders === undefined)
    return workspace(ctx, task.acp.cwd).then(
      () => true,
      () => false,
    )
  const project = workspaceId === undefined ? undefined : ctx.options.projects?.().find(item => item.id === workspaceId)
  if (!project || !folders.length) return false
  const passed = task.acp.folders ?? []
  for (const [index, folder] of folders.entries()) {
    const listed = project.folders.find(item => item.id === folder.id)
    const matched = listed && (await matchProjectFolderPath(project, listed, folder.path))
    if (!matched) return false
    if (index > 0 && task.acp.folderVia !== undefined && passed[index - 1] !== matched.real) return false
  }
  return true
}

/**
 * The project a new session records, for a harness that takes a project's folders. `workspaceId` must name a project
 * in `projects()` whose primary folder (or one of its Host-authorized worktree paths) is at `cwd`; `folders[0]` must
 * be that folder and every folder one of the project's (same ID and real path or Host-authorized worktree path).
 * Undefined when the input names no project or the profile takes no folders.
 */
export async function scopeOf(
  ctx: RuntimeContext,
  input: { workspaceId?: unknown; folders?: unknown; startFolderId?: unknown },
  cwd: string,
): Promise<Scope | undefined> {
  const take = ctx.selection.profile?.folders
  if (!take || (input.workspaceId === undefined && input.folders === undefined)) return undefined
  const requested = input.folders
  if (typeof input.workspaceId !== 'string' || !Array.isArray(requested) || !requested.length || requested.length > 64)
    throw scopeUnavailable()
  const project = ctx.options.projects?.().find(item => item.id === input.workspaceId)
  if (!project?.folders.length) throw scopeUnavailable()
  let startListed: ProjectFolder | undefined
  let primaryMatch: { real: string; resolved: string } | undefined
  if (typeof input.startFolderId === 'string') {
    const explicit = project.folders.find(item => item.id === input.startFolderId)
    if (explicit) {
      primaryMatch = await matchProjectFolderPath(project, explicit, cwd)
      if (primaryMatch) startListed = explicit
    }
  } else {
    primaryMatch = await matchProjectFolderPath(project, project.folders[0]!, cwd)
    if (primaryMatch) {
      startListed = project.folders[0]!
    } else {
      const firstId = isObject(requested[0]) ? (requested[0] as { id?: unknown }).id : undefined
      const candidate = typeof firstId === 'string' ? project.folders.find(item => item.id === firstId) : undefined
      const allowed = candidate ? project.worktreePaths?.[candidate.id] : undefined
      if (candidate && allowed?.length) {
        const real = await realpath(cwd).catch(() => undefined)
        if (real) {
          for (const path of allowed) {
            const candidateReal = await realpath(path).catch(() => undefined)
            if (candidateReal && real === candidateReal) {
              primaryMatch = { real, resolved: resolve(path) }
              startListed = candidate
              break
            }
          }
        }
      }
    }
  }
  if (!startListed || !primaryMatch) throw scopeUnavailable()
  const primary = primaryMatch.real
  const folders: ProjectFolder[] = []
  const paths: string[] = []
  for (const [index, folder] of (requested as unknown[]).entries()) {
    const { id, path } = (isObject(folder) ? folder : {}) as { id?: unknown; path?: unknown }
    if (typeof id !== 'string' || typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw scopeUnavailable()
    const listed = project.folders.find(item => item.id === id)
    if (!listed || folders.some(item => item.id === id) || (index === 0 && listed !== startListed)) throw scopeUnavailable()
    const matched = await matchProjectFolderPath(project, listed, path)
    if (!matched) throw scopeUnavailable()
    if (index === 0) {
      folders.push({ id, path: cwd })
      continue
    }
    // ACP asks clients to leave out the session directory and repeats; folders of one project never are either.
    if (matched.real === primary || paths.includes(matched.real)) throw scopeUnavailable()
    folders.push({ id, path: matched.resolved })
    paths.push(matched.real)
  }
  if (take.via === 'args') {
    if (paths.length > take.maxExtra)
      throw new AppError(
        409,
        'harness-folder-limit',
        `${ctx.agent.name} 最多使用 ${take.maxExtra + 1} 个文件夹，这个项目有 ${folders.length} 个，会话没有开始`,
      )
    // The harness splits the value on commas, so such a path would name other directories.
    if (paths.some(path => path.includes(',')))
      throw new AppError(400, 'workspace-folder-chars', '文件夹路径不能包含逗号、* 或 ?：部分 Agent 会把它们当作分隔符或通配符。')
  }
  return { workspaceId: project.id, folders, ...(paths.length ? { passed: { via: take.via, paths } } : {}) }
}

export function projectConfigChanged(ctx: RuntimeContext): AppError {
  return new AppError(409, 'project-config-changed', `项目中的 ${harnessName(ctx)} 配置与会话启动时不同，该会话不能继续。请新建会话。`)
}

/**
 * The configuration the profile names, found from `cwd` and from each folder in `passed` upwards; undefined when the
 * profile names none. With other folders the profile's own folder configuration counts in all of them.
 */
export async function projectConfig(ctx: RuntimeContext, cwd: string, passed?: LaunchFolders): Promise<ProjectConfig | undefined> {
  assertAccountWorkspace(ctx.agent, cwd, passed?.paths)
  const profile = ctx.selection.profile
  const names = new Set(profile?.projectConfigPaths ?? [])
  if (passed && profile?.folders?.via === 'acp') for (const name of profile.folders.configPaths) names.add(name)
  if (!names.size) return undefined
  return fingerprintProjectConfig(passed ? [cwd, ...passed.paths] : cwd, [...names], profile?.projectConfigManaged)
}

export function foldersUnsupported(ctx: RuntimeContext, starting: boolean): AppError {
  const name = ctx.agent.name
  return new AppError(
    409,
    'agent-folders-unsupported',
    starting
      ? `${name} 的当前版本没有声明支持多个文件夹，会话没有开始。请更新它，或使用只有一个文件夹的项目。`
      : `${name} 的当前版本没有声明支持多个文件夹，本轮没有发送。请更新它，或在只有一个文件夹的项目中新建会话。`,
  )
}

/** Arguments that pass the other folders, after the definition's own. */
export function folderArgs(ctx: RuntimeContext, passed: LaunchFolders | undefined): string[] {
  const take = ctx.selection.profile?.folders
  if (passed?.via !== 'args' || take?.via !== 'args') return []
  return passed.paths.flatMap(path => [take.flag, path])
}

/** The fingerprint of one definition's launch: the program, its arguments and variables, its profile, and the session's own parts. */
export function launchOf(
  ctx: RuntimeContext,
  command: string,
  args: readonly string[],
  selection: ReturnType<typeof selectProfile>,
  project?: ProjectConfig,
  passed?: LaunchFolders,
  route?: ModelRoute,
  mode?: string,
  account?: AccountBindingRecord,
  migratedMultishell?: { fromDir: string; toDir: string; liveCommand?: string },
  definitionEnvOverride?: Readonly<Record<string, string>>,
): Launch {
  const profile = selection.profile?.permission
  const currentPrograms = programPaths(profile)
  const programs = migratedMultishell
    ? Object.fromEntries(
        Object.entries(currentPrograms).map(([key, value]) => [
          key,
          dirname(value) === migratedMultishell.toDir ? join(migratedMultishell.fromDir, basename(value)) : value,
        ]),
      )
    : currentPrograms
  const definitionEnv = definitionEnvOverride ?? ctx.agent.env
  const coreDefinition = {
    resolvedCommand: command,
    args: [...args],
    definitionEnv,
    accountDirectory: ctx.agent.accountDirectory,
    ...(ctx.agent.sharedSessions ? { sharedSessions: ctx.agent.sharedSessions } : {}),
    ...(selection.profile ? { presetId: selection.profile.presetId } : {}),
  }
  const bindingHash = launchHash({ ...coreDefinition, profileVersion: 1 })
  const definition = {
    ...coreDefinition,
    profileVersion: selection.profile?.version ?? 1,
    ...(profile?.inheritEnv ? { inheritEnv: profile.inheritEnv } : {}),
    programs,
    ...runningCode(ctx, command, selection.profile, migratedMultishell?.liveCommand),
  }
  const definitionHash = launchHash(definition)
  const routed = launchRoute(ctx, route, selection)
  const processMode = selection.profile?.processMode
  const chosen = mode ?? profile?.expectedMode
  const launchMode = processMode && (!processMode.only || chosen === processMode.only) ? chosen : undefined
  // Another account is the session's, not the definition's: only the launch counts it.
  const hash =
    project?.digest || passed || routed || launchMode || account
      ? launchHash({
          ...definition,
          ...(project?.digest ? { projectConfig: project.digest } : {}),
          ...(passed ? { folders: passed } : {}),
          ...(routed ? { route: routed } : {}),
          ...(launchMode ? { launchMode } : {}),
          ...(account
            ? {
                account: {
                  id: account.id,
                  ...(account.accountDirectory !== undefined ? { accountDirectory: account.accountDirectory } : {}),
                  ...(account.sharedSessions ? { sharedSessions: account.sharedSessions } : {}),
                },
              }
            : {}),
        })
      : definitionHash
  return {
    command,
    hash,
    definitionHash,
    bindingHash,
    ...(launchMode ? { launchMode } : {}),
    ...(passed ? { folders: passed } : {}),
    ...(route ? { route } : {}),
    ...(account ? { account: account.id } : {}),
  }
}

/**
 * Checks whether a legacy session stored before `bindingHash` existed was confirmed on the exact same core execution
 * identity (`resolvedCommand`, `args`, `definitionEnv`, `accountDirectory`, `sharedSessions`, `presetId`), differing
 * only in Host `profileVersion` or CLI self-update `runningCode`.
 */
export function matchesLegacyCompatibleLaunch(
  ctx: RuntimeContext,
  command: string,
  args: readonly string[],
  selection: ReturnType<typeof selectProfile>,
  confirmed: Confirmed,
  project?: ProjectConfig,
  account?: AccountBindingRecord,
  options?: { strictFullHash?: boolean },
): boolean {
  const recorded = confirmed.definitionHash ?? confirmed.launchHash
  if (!recorded) return false
  const profile = selection.profile?.permission
  const programs = programPaths(profile)
  const currentVersion = selection.profile?.version ?? 1
  const code = runningCode(ctx, command, selection.profile)
  const codeVariants = code.runningCode ? [code, {}] : [{}]
  const coreDefinition = {
    resolvedCommand: command,
    args: [...args],
    definitionEnv: ctx.agent.env,
    accountDirectory: ctx.agent.accountDirectory,
    ...(ctx.agent.sharedSessions ? { sharedSessions: ctx.agent.sharedSessions } : {}),
    ...(selection.profile ? { presetId: selection.profile.presetId } : {}),
  }
  const routed = launchRoute(ctx, confirmed.route, selection)
  const processMode = selection.profile?.processMode
  const chosen = confirmed.launchMode ?? profile?.expectedMode
  const launchMode = processMode && (!processMode.only || chosen === processMode.only) ? chosen : undefined
  const hasSessionParts = Boolean(project?.digest || confirmed.folders || routed || launchMode || account)
  for (let version = currentVersion; version >= 1; version--) {
    for (const codePart of codeVariants) {
      const candidate = {
        ...coreDefinition,
        profileVersion: version,
        ...(profile?.inheritEnv ? { inheritEnv: profile.inheritEnv } : {}),
        programs,
        ...codePart,
      }
      const defHash = launchHash(candidate)
      const fullHash = hasSessionParts
        ? launchHash({
            ...candidate,
            ...(project?.digest ? { projectConfig: project.digest } : {}),
            ...(confirmed.folders ? { folders: confirmed.folders } : {}),
            ...(routed ? { route: routed } : {}),
            ...(launchMode ? { launchMode } : {}),
            ...(account
              ? {
                  account: {
                    id: account.id,
                    ...(account.accountDirectory !== undefined ? { accountDirectory: account.accountDirectory } : {}),
                    ...(account.sharedSessions ? { sharedSessions: account.sharedSessions } : {}),
                  },
                }
              : {}),
          })
        : defHash
      if (options?.strictFullHash) {
        if (fullHash === confirmed.launchHash) return true
        continue
      }
      if (defHash === recorded) return true
      if (confirmed.definitionHash === undefined && hasSessionParts && fullHash === confirmed.launchHash) return true
    }
  }
  return false
}

/** A Host-side record must come from the same account as the process which wrote it. */
export function storeEnvironment(ctx: RuntimeContext, account?: AccountBindingRecord): Record<string, string> {
  const binding = account ?? ctx.agent
  return binding.accountDirectory === undefined ? inheritedValues(ctx.profile) : accountEnvironment(binding)
}

/**
 * For a program that may run another version it downloaded itself (`selfUpdates`): the Host's digest of that, which a
 * silent update changes. Nothing when it runs itself, so the fingerprint is the one it always was.
 */
function runningCode(
  ctx: RuntimeContext,
  command: string,
  profile: HarnessProfile | undefined,
  fallbackCommand?: string,
): { runningCode?: string } {
  const read = ctx.limits.storeAccess?.launchCode
  if (!profile?.selfUpdates || !read) return {}
  const inherited = storeEnvironment(ctx)
  for (const candidate of [command, ...(fallbackCommand && fallbackCommand !== command ? [fallbackCommand] : [])]) {
    try {
      const code = read({ presetId: profile.presetId, command: candidate, inherited })
      if (code) return { runningCode: code }
    } catch {
      // Try fallback when the migrated multishell directory was cleaned up.
    }
  }
  return {}
}

/** What a launch on `route` records of it, or a refusal when this harness cannot be pointed at the gateway that way. */
function launchRoute(ctx: RuntimeContext, route: ModelRoute | undefined, selection = ctx.selection): LaunchRoute | undefined {
  if (!route) return undefined
  const gateway = selection.profile?.gateway
  if (!gateway?.wires.includes(route.wire))
    throw new AppError(400, 'model-route-unsupported', `${ctx.agent.name} 不能经 Latch 使用这个模型服务`)
  const base = {
    providerId: route.providerId,
    origin: route.origin,
    wire: route.wire,
    ...(route.upstream ? { upstream: route.upstream } : {}),
    // Where else the session's requests may go is part of what it launches; without any the fingerprint is unchanged.
    ...(route.fallbacks ? { fallbacks: route.fallbacks } : {}),
  }
  if (gateway.via === 'providers') return { ...base, via: 'providers', names: [gateway.providerId, gateway.apiType] }
  return {
    ...base,
    via: 'launch',
    names: [tokenEnvOf(gateway, route.wire), ...gateway.envNames].sort(),
    templates: { ...gateway.templates },
  }
}

export function assertConfirmed(confirmed: Confirmed): asserts confirmed is Confirmed & { launchHash: string } {
  if (!confirmed.launchHash) throw new AppError(409, 'l3-confirmation-missing', '此会话创建于安全升级之前，不能继续。请新建会话。')
}

/**
 * The launch of the definition this one was moved from (`AgentRecord.migratedFrom`), computed as that definition
 * computed it: its adapter's command and arguments, its profile, and the same project configuration, folders, route
 * and mode. Undefined when this definition was not moved, or the earlier one cannot be computed now.
 */
export function earlierLaunch(
  ctx: RuntimeContext,
  project?: ProjectConfig,
  passed?: LaunchFolders,
  route?: ModelRoute,
  mode?: string,
  account?: AccountBindingRecord,
): Launch | undefined {
  const from = ctx.agent.migratedFrom
  if (!from) return undefined
  const command = from.confirmedCommand ?? resolveCommand(from.command)
  if (!command) return undefined
  const { migratedFrom: _moved, confirmedCommand: _confirmed, ...rest } = ctx.agent
  const multishell =
    from.confirmedCommand && ctx.agent.confirmedCommand && fnmMultishellLink(dirname(from.confirmedCommand))
      ? {
          fromDir: dirname(from.confirmedCommand),
          toDir: dirname(ctx.agent.confirmedCommand),
          liveCommand: ctx.agent.confirmedCommand,
        }
      : undefined
  try {
    return launchOf(
      ctx,
      command,
      from.args,
      selectProfile({ ...rest, command: from.command, args: [...from.args], ...(from.env ? { env: { ...from.env } } : {}) }),
      project,
      passed,
      route,
      mode,
      account,
      multishell,
      from.env,
    )
  } catch {
    return undefined
  }
}

/** The environment a Claude session of this definition gets, as far as where Claude keeps its store goes. */
export function claudeEnvironment(ctx: RuntimeContext, key: string, account?: AccountBindingRecord): Record<string, string> {
  const command = resolveCommand(ctx.agent.command) ?? ctx.agent.command
  return agentEnvironment({
    resolvedCommand: command,
    ...(ctx.profile ? { profile: ctx.profile } : {}),
    definitionEnv: ctx.agent.env,
    account: account ?? ctx.agent,
    sessionTmpDir: tmpDirFor(ctx, key),
  })
}

/**
 * Before a profile's `session/load` that may go on with a turn stopped on a tool confirmation (`loadResumesTurn`): the
 * Host's read of the harness's record must say nothing is left, since the harness would go on with that turn by itself,
 * one nobody sent in this session. Without the read, or with any doubt, the session is not opened.
 */
export async function assertLoadSafe(ctx: RuntimeContext, sessionId: string): Promise<void> {
  const profile = ctx.selection.profile
  if (!profile?.loadResumesTurn) return
  const read = ctx.limits.storeAccess?.resumeState
  const name = ctx.agent.name
  if (!read)
    throw new AppError(
      409,
      'harness-resume-unchecked',
      `Latch 读不到 ${name} 自己的会话记录，不能确认重新打开这个会话不会让它自己接着运行，所以没有打开它。清空上下文后可以在这里接着发，或新建会话。`,
    )
  const state = await read({ presetId: profile.presetId, sessionId, inherited: storeEnvironment(ctx) }).catch(() => 'blocked' as const)
  if (state !== 'clear')
    throw new AppError(
      409,
      'harness-resume-pending-tool',
      `${name} 的这个会话停在一次工具确认上，重新打开会让它不等你发送就接着那一轮。Latch 没有打开它；清空上下文后可以在这里接着发，或在 ${name} 里结束那一轮。`,
    )
}

/**
 * What a `launch` route gives the process: its variables with the token under `tokenEnv`, its arguments, and its files
 * written 0600 by rename into the session's private directory. The profile never sees the token, and nothing it wrote
 * may hold one: a file, an argument or another variable that does is refused before anything starts.
 */
export async function deliverGateway(
  ctx: RuntimeContext,
  lease: ModelGatewayLease,
  route: ModelRoute,
  sessionTmpDir: string,
  thinking?: AcpRecord['launchThinking'],
): Promise<{ env: Record<string, string>; args: string[]; sessionMeta?: Record<string, unknown> } | undefined> {
  const gateway = ctx.selection.profile?.gateway
  if (gateway?.via !== 'launch') return undefined
  const directory = join(sessionTmpDir, 'gateway')
  const budget = gateway.runtimeBudget?.(ctx.agent.env)
  const place: GatewayPlace = {
    baseURL: lease.baseURL,
    models: lease.models.map(id => ({ id, ...(lease.modelCapabilities?.[id] ? { capabilities: lease.modelCapabilities[id] } : {}) })),
    ...(budget ? { budget } : {}),
    ...(thinking ? { thinking } : {}),
    file: name => {
      if (!/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(name)) throw new Error(`invalid gateway file name ${clip(name, 64)}`)
      return join(directory, name)
    },
  }
  let catalog: string | undefined
  if (gateway.catalog) {
    const { build, file } = gateway.catalog
    await assertPrivateDirectory(ctx, tmpRoot(ctx), '会话临时根目录')
    await assertPrivateDirectory(ctx, sessionTmpDir, '会话临时目录')
    await makePrivateDirectory(ctx, directory, '网关配置目录')
    catalog = await buildGatewayCatalog(ctx.agent, place.file(file), stdout => build(stdout, place, route))
  }
  const launch = gateway.deliver(place, route, catalog)
  const env = launch.env ?? {}
  const args = launch.args ?? []
  const files = Object.entries(launch.files ?? {})
  const named = new Set(gateway.envNames)
  const holds = (text: string) => text.includes(lease.token) || text.includes('lmg1.')
  if (
    Object.keys(env).some(name => !named.has(name))
    || [...Object.values(env), ...args, ...files.flatMap(([name, text]) => [name, text])].some(holds)
    || (launch.sessionMeta !== undefined && holds(JSON.stringify(launch.sessionMeta)))
  )
    throw new AppError(500, 'model-route-refused', `${ctx.agent.name} 的转发设置会把凭据写进参数或文件，Latch 没有启动它。`)
  if (files.length) {
    await assertPrivateDirectory(ctx, tmpRoot(ctx), '会话临时根目录')
    await assertPrivateDirectory(ctx, sessionTmpDir, '会话临时目录')
    await makePrivateDirectory(ctx, directory, '网关配置目录')
    await writeFilesAtomic(
      files.map(([name, data]) => ({ path: join(directory, name), data })),
      { durable: false },
    )
  }
  return {
    env: { ...env, [tokenEnvOf(gateway, route.wire)]: lease.token },
    args,
    ...(launch.sessionMeta ? { sessionMeta: launch.sessionMeta } : {}),
  }
}

/**
 * Points an agent that takes ACP `providers/*` at the gateway, the token in a header that goes nowhere else. One that
 * does not advertise it, or lists no such provider, is refused rather than left on its own login.
 */
export async function setProvider(
  ctx: RuntimeContext,
  wire: AgentWire,
  advertised: boolean,
  lease: ModelGatewayLease,
  signal?: AbortSignal,
): Promise<void> {
  const gateway = ctx.selection.profile?.gateway
  if (gateway?.via !== 'providers') return
  const refuse = (why: string) => new AppError(409, 'model-route-refused', `${ctx.agent.name} ${why}，不能经 Latch 使用这个模型服务。`)
  if (!advertised) throw refuse('这个版本不接受 Latch 设置模型服务')
  const listed = providersList.safeParse(await wire.request('providers/list', {}, ctx.limits.configTimeoutMs, signal))
  const slot = listed.success ? listed.data.providers.find(item => item.providerId === gateway.providerId) : undefined
  if (!slot?.supported.includes(gateway.apiType)) throw refuse('没有可以设置的模型服务')
  await wire.request(
    'providers/set',
    {
      providerId: gateway.providerId,
      apiType: gateway.apiType,
      baseUrl: lease.baseURL,
      headers: { authorization: `Bearer ${lease.token}` },
    },
    ctx.limits.configTimeoutMs,
    signal,
  )
}

/** The variables a `launch` route sets, the token's among them, without their values, for what a launch shows. */
export function gatewayNames(ctx: RuntimeContext, wire: ModelRoute['wire']): Record<string, string> {
  const gateway = ctx.selection.profile?.gateway
  return gateway?.via === 'launch' ? Object.fromEntries([tokenEnvOf(gateway, wire), ...gateway.envNames].map(name => [name, ''])) : {}
}

/** The routed model and its levels when the gateway decides what thinking goes to it (`gatewayThinkingLevels`). */
export function governedThinking(
  ctx: RuntimeContext,
  task: AcpTask,
  modelValue: string | undefined,
  lease: ModelGatewayLease | undefined,
): { model: string; levels: readonly string[]; fallback: string } | undefined {
  const route = task.acp.route
  const gateway = ctx.selection.profile?.gateway
  if (!route || !lease || gateway?.via !== 'launch' || !gateway.defaultThinking) return undefined
  const named = modelValue === undefined ? route.model : gateway.models ? gateway.models.id(modelValue, route.wire) : modelValue
  const model = named && lease.models.includes(named) ? named : undefined
  if (!model) return undefined
  const levels = gatewayThinkingLevels({
    entry: route.wire,
    ...(route.upstream ? { upstream: route.upstream } : {}),
    ...(lease.modelCapabilities?.[model]?.thinking ? { levels: lease.modelCapabilities[model]!.thinking } : {}),
  })
  return levels ? { model, levels, fallback: gateway.defaultThinking } : undefined
}

/**
 * Tells the gateway what the person chose for the model, so that 默认 sends no level of the harness's own: anything
 * else is a level the model declares. A lease that refuses (closed, or its service changed) leaves the gateway as it
 * was; the next turn's lease is told again when the session reports.
 */
export function noteGatewayThinking(
  lease: ModelGatewayLease | undefined,
  governed: { model: string; fallback: string },
  value: string | undefined,
): void {
  try {
    lease?.setThinking?.(governed.model, value === undefined || value === governed.fallback ? null : value)
  } catch {
    // The control offers only declared levels; a lease that went away is renewed with the next process.
  }
}

export function gatewayThinkingAllowed(ctx: RuntimeContext, task: AcpTask, value?: string | null, level?: string): boolean {
  const route = task.acp.route
  const gateway = ctx.selection.profile?.gateway
  if (!route || gateway?.via !== 'launch' || !gateway.thinkingAllowed) return true
  if (value === null) return false
  const current = value ?? task.config?.find(option => option.category === 'model')?.currentValue
  const model = current && gateway.models ? gateway.models.id(current, route.wire) : current
  if (current !== undefined && model === undefined) return false
  if (!model && task.acp.routeModelSet) return false
  return gateway.thinkingAllowed(model ?? route.model, route.wire, level)
}

export function assertGatewayThinking(ctx: RuntimeContext, task: AcpTask, value?: string, thinking?: string): void {
  const retained = thinking ?? task.acp.routeThinking ?? task.config?.find(option => option.category === 'thought_level')?.currentValue
  if (gatewayThinkingAllowed(ctx, task, value, retained)) return
  if (retained && retained !== 'off' && retained !== 'default')
    throw new AppError(
      409,
      'gateway-thinking-unsupported',
      `${ctx.agent.name} 无法把已记录的思考档位「${clip(ctx.redact(retained), 64)}」应用到这个服务模型。请重新选择有效档位或支持它的模型，也可新建会话。`,
    )
}

export function withProcessMode(
  ctx: RuntimeContext,
  live: Live | undefined,
  sessionId: string | undefined,
  options: SessionConfigOption[],
): SessionConfigOption[] {
  const { processMode, hiddenModes } = ctx.selection.profile ?? {}
  if (hiddenModes)
    return options.map(option =>
      option.category === 'mode' || option.id === 'mode'
        ? { ...option, options: option.options.filter(item => !hiddenModes.includes(item.value)) }
        : option,
    )
  if (!processMode) return options
  const { fromMode } = processMode
  if (fromMode)
    return options.map(option => (option.category === 'mode' || option.id === 'mode' ? fromMode(option, live?.launchMode) : option))
  const value = sessionId && live?.processModes?.get(sessionId)
  const other = options.filter(option => option.category !== 'mode' && option.id !== 'mode')
  return value
    ? [
        ...other,
        {
          id: 'mode',
          name: '权限',
          category: 'mode',
          currentValue: value,
          options: (ctx.profile?.modeLadder ?? []).map(mode => ({ value: mode, name: mode })),
        },
      ]
    : other
}

export function withLaunchThinking(
  ctx: RuntimeContext,
  options: SessionConfigOption[],
  selected?: AcpRecord['launchThinking'],
): SessionConfigOption[] {
  if (options.some(option => option.category === 'thought_level' && option.source !== 'launch')) return options
  const remaining = options.filter(option => option.category !== 'thought_level' || option.source !== 'launch')
  const model = remaining.find(option => option.category === 'model')?.currentValue
  const thinking = ctx.selection.profile?.launchThinking?.(model, selected)
  return thinking ? [...remaining, thinking] : remaining
}

export function startProcessMode(ctx: RuntimeContext, config?: ReadonlyArray<{ configId: string; value: string }>): string | undefined {
  const processMode = ctx.selection.profile?.processMode
  if (!processMode) return undefined
  const chosen = config?.find(item => item.configId === LADDER_MODE || item.configId === 'mode')?.value ?? ctx.profile?.expectedMode
  if (processMode.only && chosen !== processMode.only) return undefined
  if (!chosen || !ctx.profile?.modeLadder?.includes(chosen)) throw new AppError(400, 'config-value-invalid', '权限档位不在可选范围内。')
  return chosen
}

/**
 * A harness that never asks (`approvals: 'none'`, the Cursor SDK route) starts only in a mode of its own: a session
 * that asks for any other (a draft or fork carrying another route's 「先问你」) is refused, never run unasked on a mode
 * that stands in for it.
 */
export function assertAskableMode(ctx: RuntimeContext, config: ReadonlyArray<{ configId: string; value: string }>): void {
  const ladder = ctx.profile?.modeLadder
  // A ladder without tiers only orders the harness's own modes: it may have others, and none of them says it asks.
  if (ctx.profile?.approvals !== 'none' || !ladder || !ctx.profile.modeTiers) return
  const asked = config.find(item => item.configId === LADDER_MODE || item.configId === 'mode')?.value
  if (asked !== undefined && !ladder.includes(asked) && ctx.profile.modeTiers[asked]?.tier !== 'never')
    throw new AppError(
      409,
      'permission-ask-unavailable',
      `${ctx.agent.name} 在这条路线上不会逐次问你，没有「${clip(asked, 64)}」这一档；请从它自己的档位里选。`,
    )
}

/**
 * The start's choices with the mode the Host read back from the harness's own settings (`cliStartMode`): from here it
 * is the session's chosen mode, set and read back as a draft's own pick is. A draft that picked a mode keeps it.
 */
export function withCliStartMode(input: CreateTaskInput): CreateTaskInput {
  const mode = input.cliStartMode
  if (mode === undefined) return input
  const picked = input.config?.find(item => item.configId === LADDER_MODE || item.configId === 'mode')
  // A draft that picked a mode of its own outranks the harness's settings, and nothing is recorded for them. The Host
  // carries the configured mode as that pick as well, so the same mode in both is still the harness's own.
  if (picked && picked.value !== mode) {
    const { cliStartMode: _configured, ...rest } = input
    return rest
  }
  return picked ? input : { ...input, config: [...(input.config ?? []), { configId: LADDER_MODE, value: mode }] }
}

/**
 * A start in the mode the harness's own settings name, when that is wider than the strictest mode of the profile that
 * asks: on record with the device that started it before the session exists, as a draft's own widening is.
 */
export async function auditCliStartMode(ctx: RuntimeContext, input: CreateTaskInput, sessionId: string): Promise<void> {
  const mode = input.cliStartMode
  if (mode === undefined || classifyMode(ctx.profile, ctx.profile?.expectedMode, mode) !== 'wider') return
  if (!ctx.options.modeWidened) throw new AppError(400, 'config-unsupported', '这个会话开始前只能选权限档位。')
  await ctx.options.modeWidened({ sessionId, mode, requestId: input.requestId, source: 'cli-default' })
}

export function restoreLaunchFlag(ctx: RuntimeContext, task: AcpTask): boolean {
  const flag = ctx.selection.profile?.processMode?.only
  const option = modeOptionOf(task)
  if (!flag || !option) return false
  if (task.acp.launchMode === flag) {
    if (option.currentValue === flag && option.source === 'launch') return false
    option.currentValue = flag
    option.source = 'launch'
  } else {
    if (option.currentValue !== flag && option.source !== 'launch') return false
    const ordinary = expectedMode(ctx, task)
    if (ordinary === undefined) return false
    option.currentValue = ordinary
    delete option.source
  }
  return true
}

/**
 * Builds the session's next option list and `startConfig` from an account's cached catalogue for `wantedModel`,
 * keeping the session's existing permission mode. Returns undefined when the catalogue lacks the model's dependent
 * options (or when `wantedModel` is a typed custom model), so the caller falls back to attaching the process.
 */
export function resolveAccountConfig(
  ctx: RuntimeContext,
  task: AcpTask,
  catalogue: HarnessCatalogue,
  wantedModel: string,
  context: { toName: string; customModels?: readonly string[]; sameStore: boolean; leaving: boolean },
): { config: SessionConfigOption[]; startConfig: StartChoice[] } | undefined {
  const baseModel = catalogue.options.find(item => item.category === 'model')
  if (!baseModel) return undefined
  const chosenModel = wantedModel || baseModel.currentValue
  if (!baseModel.options.some(item => item.value === chosenModel)) {
    if (wantedModel && !context.customModels?.includes(wantedModel))
      throw new AppError(400, 'config-value-invalid', `${context.toName} 没有这个模型。`)
    return undefined
  }
  const followsModel = (opt: SessionConfigOption) => opt.category === 'thought_level' || opt.category === 'model_config'
  const other = chosenModel !== baseModel.currentValue
  const perEntry = catalogue.perModel.find(entry => entry.model === chosenModel)
  let dependent: SessionConfigOption[]
  if (!other) {
    dependent = structuredClone(catalogue.options.filter(followsModel))
  } else if (perEntry !== undefined) {
    dependent = structuredClone(perEntry.options)
  } else if (catalogue.source === 'check' && ctx.selection.profile?.wire === 'codex') {
    dependent = []
  } else {
    return undefined
  }
  const priorStart = (task.acp.startConfig ?? []).filter(item => item.category !== 'model' && item.configId !== baseModel.id)
  const priorValues = new Map<string, { value: string; explicit: boolean }>()
  for (const current of task.config ?? []) {
    if (current.category === 'model' || isModeOption(task, current)) continue
    priorValues.set(current.id, { value: current.currentValue, explicit: !context.sameStore && !context.leaving })
  }
  for (const item of priorStart) {
    if (item.category === 'mode') continue
    priorValues.set(item.configId, { value: item.value, explicit: true })
  }
  const startChoices: StartChoice[] = []
  for (const item of priorStart) {
    if (item.category === 'mode') startChoices.push(item)
  }
  startChoices.push({
    configId: baseModel.id,
    value: chosenModel,
    category: 'model',
    label: baseModel.options.find(item => item.value === chosenModel)?.name ?? chosenModel,
  })
  for (const option of dependent) {
    const prior = priorValues.get(option.id)
    const offered = prior !== undefined && option.options.some(item => item.value === prior.value)
    if (offered) option.currentValue = prior.value
    // Keep the displayed thinking level in `startConfig` so the next turn matches what the panel shows; speed is
    // written only when explicitly picked so unpicked turns keep the account's own thread setting.
    const shouldCarry =
      option.category === 'thought_level' || (offered && (prior.explicit || (option.id === CODEX_TIER_ID && prior.value !== 'default')))
    if (shouldCarry) {
      startChoices.push({
        configId: option.id,
        value: option.currentValue,
        ...(option.category ? { category: option.category } : {}),
        label: option.options.find(item => item.value === option.currentValue)?.name ?? option.currentValue,
      })
    }
  }
  const modeOption = modeOptionOf(task)
  const extras = catalogue.options
    .filter(item => item !== baseModel && !followsModel(item) && item.category !== 'mode' && item.id !== 'mode')
    .map(item => structuredClone(item))
  const modelOption: SessionConfigOption = { ...structuredClone(baseModel), currentValue: chosenModel }
  const config = [...(modeOption ? [structuredClone(modeOption)] : []), modelOption, ...dependent, ...extras]
  return { config, startConfig: startChoices }
}
