/** The commands and skills a harness reports: what a draft is shown before its session, and what a session's report says. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  boundSessionCommands,
  boundSessionSkills,
  isCommandName,
  readHarnessPluginReport,
  readSessionSkills,
  type HarnessCommandCatalogue,
  type HarnessPluginReport,
  type SessionCommand,
  type SessionCommandScope,
  type SessionSkill,
} from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import { commandDirectory, commandDirectoryNow, commandScope, type CommandCache, type CommandCacheEntry } from '../command-cache.ts'
import { runPresetProgram } from '../login.ts'
import { truncateUnits } from '../mapping.ts'
import type { CommandDetails } from '../profiles/types.ts'
import type { ProjectConfig } from '../project-config.ts'
import { availableCommand, COMMAND_REPORT_LIMIT } from '../protocol.ts'
import {
  commandCall,
  commandKey,
  commandRefusal,
  refusedByWords,
  refusedCommand,
  type CommandCall,
  type ListedCommand,
  type ReportedCommand,
} from './command-policy.ts'
import type { RuntimeContext } from './context.ts'
import { isRecord } from '../wires/process.ts'
import type { AcpState, AcpTask, Binding, Confirmed, Launch, Live } from './types.ts'

/** What reading them uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface CommandReadsHost {
  readonly state: AcpState
  readonly loaded: boolean
  readonly closed: boolean
  readonly lives: ReadonlyMap<string, Live>
  readonly commandCache: CommandCache
  readonly extensionReports: CommandCache
  readonly lifetime: AbortController
  /** New sessions whose Host metadata has not settled (`extensionReportReady`): a report of one waits for it. */
  readonly pendingReportSources: ReadonlyMap<string, Promise<void>>
  now(): string
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  ready(): Promise<void>
  assertOpen(): void
  definitionNow(fresh?: boolean): string | undefined
  configHashNow(fresh?: boolean): string | undefined
  assertLaunch(
    cwd: string,
    confirmed: Confirmed,
    nextMode?: string,
    options?: { preloaded?: ProjectConfig; strictProjectConfig?: boolean },
  ): Promise<Launch>
  draftLaunch(input: Parameters<NonNullable<Bridge['launchPreview']>>[0]): Promise<{ cwd: string; launch: Launch }>
}

const COMMAND_SCOPES: ReadonlySet<unknown> = new Set<SessionCommandScope>(['project', 'user', 'plugin', 'mcp'])

/** What a wire of Latch's own says of a command beside ACP's fields. No other agent's word is taken for it. */
function wireDetails(command: Record<string, unknown>): CommandDetails {
  return {
    ...(Array.isArray(command.aliases) ? { aliases: command.aliases.filter(isCommandName) } : {}),
    ...(COMMAND_SCOPES.has(command.scope) ? { scope: command.scope as SessionCommandScope } : {}),
    ...(command.inline === true ? { inline: true as const } : {}),
  }
}

/** The entry a stored list has for a name. Hidden and refused commands are not in one, so a miss says nothing. */
function storedCommand(commands: readonly SessionCommand[] | undefined, is: (name: string) => boolean): ReportedCommand | undefined {
  const own = commands?.find(command => is(command.name))
  const known = own ?? commands?.find(command => command.aliases?.some(is))
  return known && { ...(own ? {} : { alias: true as const }), ...(known.scope ? { scope: known.scope } : {}) }
}

export class CommandReads {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: CommandReadsHost,
  ) {}

  commandCatalogueState(): { checked?: true; reportedAt?: string } | undefined {
    if (!this.host.loaded) return undefined
    const stored = this.host.state.ownCommands
    const definitionHash = this.host.definitionNow()
    if (
      !stored
      || !definitionHash
      || stored.definitionHash !== definitionHash
      || (stored.configHash ?? undefined) !== this.host.configHashNow()
    )
      return undefined
    return { checked: true, ...(stored.commands !== null ? { reportedAt: stored.reportedAt } : {}) }
  }

  private ownCommandCatalogue(definitionHash = this.host.definitionNow(true)): { catalogue: HarnessCommandCatalogue } | undefined {
    const stored = this.host.state.ownCommands
    if (
      !stored
      || !definitionHash
      || stored.definitionHash !== definitionHash
      || (stored.configHash ?? undefined) !== this.host.configHashNow(true)
      || stored.commands === null
    )
      return undefined
    return {
      catalogue: {
        commands: structuredClone(stored.commands),
        ...(stored.skills
          ? { skills: structuredClone(stored.skills), ...(stored.skillsTruncated ? { skillsTruncated: true as const } : {}) }
          : {}),
        reportedAt: stored.reportedAt,
        source: 'harness',
      },
    }
  }

  async commandCatalogue(
    input: Parameters<NonNullable<Bridge['commandCatalogue']>>[0],
  ): Promise<{ sourceSessionId?: string; catalogue: HarnessCommandCatalogue } | undefined> {
    await this.host.ready()
    this.host.assertOpen()
    if (input.ownOnly || input.cwd === undefined) return this.ownCommandCatalogue()
    const projectInput = { ...input, cwd: input.cwd }
    const { cwd, launch } = await this.host.draftLaunch(projectInput)
    const directory = await commandDirectory(cwd)
    if (!directory) return undefined
    // Directory validation yields: neither a moved command nor changed project configuration may reuse the earlier key.
    const current = await this.host.draftLaunch(projectInput)
    const currentDirectory = await commandDirectory(cwd)
    this.host.assertOpen()
    if (
      current.cwd !== cwd
      || current.launch.hash !== launch.hash
      || currentDirectory !== directory
      || this.host.definitionNow(true) !== launch.definitionHash
    )
      return undefined
    this.host.commandCache.retainDefinition(launch.definitionHash)
    const record = this.host.commandCache.read(commandScope(directory, input.workspaceId), launch.hash, launch.definitionHash)
    if (!record) return this.ownCommandCatalogue(launch.definitionHash)
    const source = this.host.state.tasks[record.sourceSessionId]
    if (
      !source?.acp.commandContext
      || source.acp.commandContext.workspaceId !== input.workspaceId
      || source.acp.launchHash !== record.launchHash
      || !isDeepStrictEqual(source.commands, record.commands)
      || !isDeepStrictEqual(source.skills, record.skills)
      || source.skillsTruncated !== record.skillsTruncated
    )
      return this.ownCommandCatalogue(launch.definitionHash)
    return {
      sourceSessionId: record.sourceSessionId,
      catalogue: {
        commands: record.commands,
        ...(record.skills ? { skills: record.skills, ...(record.skillsTruncated ? { skillsTruncated: true } : {}) } : {}),
        reportedAt: record.reportedAt,
        source: 'previous-session',
      },
    }
  }

  /**
   * The newest cached report of the current definition across folders, including plugin names, for 设置 › 扩展.
   * The report still has to match the session that supplied it. This neither starts nor probes a program.
   */
  async latestCommandReport(
    accept: (sourceSessionId: string) => boolean = () => true,
    verifySource?: (sourceSessionId: string) => Promise<boolean>,
  ): ReturnType<NonNullable<Bridge['latestCommandReport']>> {
    await this.host.ready()
    this.host.assertOpen()
    const definitionHash = this.host.definitionNow(true)
    if (!definitionHash) return undefined
    for (const record of this.host.extensionReports.reportsOf(definitionHash)) {
      const source = this.host.state.tasks[record.sourceSessionId]
      const workspaceId = this.context.options.extensionReportProject?.(record.sourceSessionId)
      if (!source?.acp.commandContext || workspaceId === undefined) continue
      const { cwd, commandContext } = source.acp
      const reportMatches = () =>
        !this.host.closed
        && this.host.state.tasks[record.sourceSessionId] === source
        && this.host.extensionReports.isCurrent(record)
        && source.acp.cwd === cwd
        && source.acp.commandContext === commandContext
        && source.acp.launchHash === record.launchHash
        && this.context.options.extensionReportProject?.(record.sourceSessionId) === workspaceId
        && accept(record.sourceSessionId)
        && isDeepStrictEqual(source.commands, record.commands)
        && isDeepStrictEqual(source.skills, record.skills)
        && source.skillsTruncated === record.skillsTruncated
        && this.host.definitionNow(true) === definitionHash
      if (!reportMatches()) continue
      const directory = await commandDirectory(cwd)
      if (directory === undefined || commandScope(directory, workspaceId) !== record.scope || !reportMatches()) continue
      if (verifySource && (!(await verifySource(record.sourceSessionId)) || !reportMatches())) continue
      return {
        sourceSessionId: record.sourceSessionId,
        workspaceId,
        ...(record.plugins ? { plugins: record.plugins } : {}),
        catalogue: {
          commands: record.commands,
          ...(record.skills ? { skills: record.skills, ...(record.skillsTruncated ? { skillsTruncated: true } : {}) } : {}),
          reportedAt: record.reportedAt,
          source: 'previous-session',
        },
        current: () => reportMatches() && commandDirectoryNow(cwd) === directory,
      }
    }
    return undefined
  }

  /**
   * What the agent's list says of a typed command. This process's own report is whole. Until it has reported, what the
   * session last listed stands, then the list read without a session: those show only what the menu does.
   */
  private listed(call: CommandCall, task: AcpTask | undefined, binding: Binding | undefined): ListedCommand {
    const policy = this.context.selection.profile?.commands
    const keys = [call.word, call.name].flatMap(name => (name === undefined ? [] : [commandKey(policy, name)]))
    const names = binding?.live.commandNames?.get(binding.acpSessionId)
    if (names) {
      const known = keys.find(key => names.has(key))
      return known === undefined ? 'absent' : names.get(known)!
    }
    const is = (name: string) => keys.includes(commandKey(policy, name))
    const stored =
      storedCommand(task?.commands, is) ?? (task?.commands ? undefined : storedCommand(this.ownCommandCatalogue()?.catalogue.commands, is))
    return stored ?? (policy?.builtinOnly ? 'absent' : 'unknown')
  }

  /**
   * Refuses a prompt that starts with a command of the harness's own that Latch does not send. Asked when a prompt
   * arrives and again right before it goes out, when this process has listed what it takes.
   */
  assertSendable(prompt: string, task?: AcpTask, binding?: Binding): void {
    const policy = this.context.selection.profile?.commands
    const call = policy?.refused && commandCall(policy, prompt)
    if (!call || !refusedCommand(policy, call.name, call.args, 'absent')) return
    let listed = this.listed(call, task, binding)
    // Before any process has said which commands a project adds, one that some project of this definition has is let
    // through to the check before sending.
    if (listed === 'unknown' && !binding) {
      const definitionHash = this.host.definitionNow()
      const is = (name: string) => commandKey(policy, name) === commandKey(policy, call.name)
      const seen = definitionHash
        ? this.host.commandCache.reportsOf(definitionHash).map(report => storedCommand(report.commands, is))
        : undefined
      listed = seen?.find(entry => entry?.scope !== undefined && !entry.alias) ?? listed
    }
    const rule = refusedCommand(policy, call.name, call.args, listed)
    if (rule) throw commandRefusal(call.word ?? call.name, rule)
  }

  /**
   * The prompt starts with a command of this session's agent: one its wire runs itself, a skill it takes by a slash, or a
   * command it listed. A path or a word the agent never named is ordinary text.
   */
  startsCommand(binding: Binding, task: AcpTask, prompt: string): boolean {
    const profile = this.context.selection.profile
    const call = commandCall(profile?.commands, prompt)
    if (!call) return false
    const { wire } = binding.live
    if ((wire.commandsWithoutContext ?? wire.idleCommands)?.has(call.name)) return true
    if (profile?.commandsWithoutContext?.includes(call.name)) return true
    if (task.skills?.some(skill => skill.invocation === `/${call.word ?? call.name}`)) return true
    return typeof this.listed(call, task, binding) !== 'string'
  }

  /**
   * The prompt is one of the harness's own commands the profile says does this: starts the conversation over without
   * saying where it goes on, or names the session.
   */
  ownCommandThat(does: 'clears' | 'renames', binding: Binding, task: AcpTask, prompt: string): boolean {
    const policy = this.context.selection.profile?.commands
    const call = policy?.[does] && commandCall(policy, prompt)
    if (!call || !policy[does]!.includes(commandKey(policy, call.name))) return false
    const listed = this.listed(call, task, binding)
    return typeof listed === 'string' ? listed === 'unknown' : !listed.scope || listed.alias === true
  }

  /** The wire carries the command out at once when it is added to a running turn: the model has nothing of it to read. */
  actsInTurn(live: Live, prompt: string): boolean {
    const name = commandCall(this.context.selection.profile?.commands, prompt)?.name
    return name !== undefined && live.wire.steerCommands?.has(name) === true
  }

  /**
   * Added to a running turn, a command would reach the model as words. It waits for a turn of its own, except one the
   * wire says the running turn takes.
   */
  waitsForTurn(binding: Binding, task: AcpTask, prompt: string): boolean {
    return !this.actsInTurn(binding.live, prompt) && this.startsCommand(binding, task, prompt)
  }

  readCommands(live: Live, reported: unknown, acpSessionId?: string): SessionCommand[] | undefined {
    if (this.host.closed || this.host.lives.get(live.key) !== live || live.wire.stopping || !Array.isArray(reported)) return undefined
    const read = this.shownCommands(reported, live.wire.idleCommands)
    if (read && acpSessionId !== undefined) (live.commandNames ??= new Map()).set(acpSessionId, read.names)
    return read?.commands
  }

  /** The commands of a report as the person is offered them, and every name in it, refused and left out ones too. */
  shownCommands(
    reported: readonly unknown[],
    idle?: ReadonlySet<string>,
  ): { commands: SessionCommand[]; names: Map<string, ReportedCommand> } | undefined {
    const profile = this.context.selection.profile
    const policy = profile?.commands
    const direct = profile?.wire !== undefined && profile.wire !== 'acp'
    const hints = profile?.commandInputHints
    const names = new Map<string, ReportedCommand>()
    const aliases = new Map<string, ReportedCommand>()
    const commands: SessionCommand[] = []
    for (const candidate of reported.slice(0, COMMAND_REPORT_LIMIT)) {
      const parsed = availableCommand.safeParse(candidate)
      if (!parsed.success || !isRecord(candidate)) continue
      const { name, description: said, input } = parsed.data
      const key = commandKey(policy, name)
      if (names.has(key)) continue
      const details = direct ? wireDetails(candidate) : profile?.readCommand?.(candidate)
      const scope = details?.scope
      const others = [...new Set(details?.aliases ?? [])].filter(
        alias => isCommandName(alias) && commandKey(policy, alias) !== key && this.context.redact(alias) === alias,
      )
      const entry: ReportedCommand = scope ? { scope } : {}
      names.set(key, entry)
      for (const alias of others) {
        const other = commandKey(policy, alias)
        if (!aliases.has(other)) aliases.set(other, { alias: true, ...entry })
      }
      if (this.context.redact(name) !== name || (!scope && policy?.hidden?.includes(key))) continue
      if (refusedCommand(policy, name, undefined, entry)) continue
      const description = said ? truncateUnits(this.context.redact(said), 1000) : ''
      const hint = input?.hint || (!scope && hints && Object.hasOwn(hints, name) ? hints[name] : undefined)
      const inputHint = hint ? truncateUnits(this.context.redact(hint), 500) : ''
      const idleOnly = idle?.has(name) || (!scope && profile?.idleCommands?.includes(name))
      // One that runs only between turns goes alone, through the harness's own request: never from inside a message. Nor
      // one a rule refuses for some of its words: only as the first word is it asked about (`assertSendable`).
      const inline = !idleOnly && details?.inline === true && !refusedByWords(policy, name, entry)
      commands.push({
        name,
        ...(description ? { description } : {}),
        ...(inputHint ? { inputHint } : {}),
        ...(idleOnly ? { idleOnly: true as const } : {}),
        ...(others.length ? { aliases: others } : {}),
        ...(scope ? { scope } : {}),
        ...(inline ? { inline: true as const } : {}),
      })
    }
    // A wholly malformed report says nothing. An actual empty list withdraws old commands.
    if (reported.length > 0 && !names.size) return undefined
    for (const { name, description } of policy?.adds ?? []) {
      const key = commandKey(policy, name)
      if (names.has(key)) continue
      names.set(key, {})
      commands.unshift({ name, description })
    }
    // A command's own name goes before another's alias.
    for (const [key, entry] of aliases) if (!names.has(key)) names.set(key, entry)
    return { commands: boundSessionCommands(commands), names }
  }

  readSkillsUpdate(
    live: Live,
    update: Record<string, unknown>,
  ): { skills?: SessionSkill[]; skillsTruncated?: true; plugins?: HarnessPluginReport } | undefined {
    if (this.host.closed || this.host.lives.get(live.key) !== live || live.wire.stopping) return undefined
    const reported = readSessionSkills(update.skills)
    const visible = reported?.flatMap(skill => {
      if (this.context.redact(skill.name) !== skill.name || this.context.redact(skill.invocation) !== skill.invocation) return []
      return [
        {
          ...skill,
          ...(skill.description === undefined ? {} : { description: truncateUnits(this.context.redact(skill.description), 1000) }),
        },
      ]
    })
    const bounded = visible ? boundSessionSkills(visible) : undefined
    const skills = bounded?.skills
    const skillsTruncated =
      skills && (update.skillsTruncated === true || bounded?.skillsTruncated || reported?.length !== skills.length)
        ? (true as const)
        : undefined
    const plugins = this.context.selection.profile?.wire === 'pi' ? readHarnessPluginReport(update.plugins) : undefined
    return {
      ...(skills !== undefined ? { skills } : {}),
      ...(skillsTruncated ? { skillsTruncated } : {}),
      ...(plugins ? { plugins } : {}),
    }
  }

  applySkillsUpdate(
    live: Live,
    task: AcpTask,
    parsed: { skills?: SessionSkill[]; skillsTruncated?: true; plugins?: HarnessPluginReport },
  ): void {
    if (parsed.skills === undefined) delete task.skills
    else task.skills = parsed.skills
    if (parsed.skillsTruncated) task.skillsTruncated = true
    else delete task.skillsTruncated
    if (this.context.selection.profile?.wire === 'pi' && live.commandCache) {
      if (parsed.plugins) live.commandCache.plugins = parsed.plugins
      else delete live.commandCache.plugins
    }
  }

  noteCommandCatalogue(live: Live, task: AcpTask): Promise<void> | undefined {
    const cache = live.commandCache
    const context = task.acp.commandContext
    if (!cache || !context || !task.commands) return
    const ordinal = ++cache.ordinal
    const order = this.host.commandCache.nextOrder()
    const reportOrder = this.host.extensionReports.nextOrder()
    const commands = structuredClone(task.commands)
    const skills = task.skills ? structuredClone(task.skills) : undefined
    const skillsTruncated = skills && task.skillsTruncated
    const plugins = cache.plugins
    const reportedAt = this.host.now()
    return (async () => {
      const ready = this.host.pendingReportSources.get(task.summary.id)
      if (ready) await ready
      const launch = await this.host.assertLaunch(task.acp.cwd, cache.confirmed, undefined, { strictProjectConfig: true })
      const directory = await commandDirectory(task.acp.cwd)
      await this.host.assertLaunch(task.acp.cwd, cache.confirmed, undefined, { strictProjectConfig: true })
      const currentDirectory = await commandDirectory(task.acp.cwd)
      if (
        this.host.closed
        || this.host.lives.get(live.key) !== live
        || live.wire.stopping
        || cache.ordinal !== ordinal
        || this.host.state.tasks[task.summary.id] !== task
        || directory !== cache.directory
        || currentDirectory !== directory
        || this.host.definitionNow(true) !== launch.definitionHash
      )
        return
      const record: CommandCacheEntry = {
        scope: commandScope(cache.directory, context.workspaceId),
        launchHash: launch.hash,
        definitionHash: launch.definitionHash,
        sourceSessionId: task.summary.id,
        reportedAt,
        order,
        commands,
        ...(skills ? { skills } : {}),
        ...(skillsTruncated ? { skillsTruncated: true } : {}),
      }
      this.host.commandCache.remember(record)
      const project = this.context.options.extensionReportProject?.(task.summary.id)
      if (project !== undefined) {
        let reportedPlugins = plugins
        const pluginCommand = this.context.selection.profile?.pluginCommand
        if (!reportedPlugins && pluginCommand) {
          const result = await runPresetProgram(this.context.agent, pluginCommand.args, {
            timeoutMs: pluginCommand.timeoutMs,
            maxOutput: 256 * 1024,
            cwd: task.acp.cwd,
            ...(pluginCommand.env ? { env: pluginCommand.env } : {}),
            signal: this.host.lifetime.signal,
          })
          if (result?.code === 0) reportedPlugins = pluginCommand.read(result.stdout)
          if (
            this.host.closed
            || this.host.lives.get(live.key) !== live
            || live.wire.stopping
            || cache.ordinal !== ordinal
            || this.host.state.tasks[task.summary.id] !== task
            || (await commandDirectory(task.acp.cwd)) !== directory
            || this.host.definitionNow(true) !== launch.definitionHash
          )
            return
          if (reportedPlugins) cache.plugins = reportedPlugins
        }
        this.host.extensionReports.retainDefinition(launch.definitionHash)
        this.host.extensionReports.remember({
          ...record,
          scope: commandScope(cache.directory, project),
          order: reportOrder,
          ...(reportedPlugins ? { plugins: reportedPlugins } : {}),
        })
      }
    })()
      .catch(() => {
        /* A suggestion cannot make a real turn fail, or revive a changed launch. */
      })
      .finally(() => {
        if (
          this.host.closed
          || this.host.lives.get(live.key) !== live
          || cache.ordinal !== ordinal
          || this.host.state.tasks[task.summary.id] !== task
        )
          return
        // Publish after the asynchronous cache check: a draft must read the new entry, or the verified miss.
        task.summary.commandsVersion = randomUUID()
        this.host.mark(task.summary.id)
        this.host.notify(task.summary.id)
      })
  }
}
