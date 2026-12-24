/** The commands and skills a harness reports: what a draft is shown before its session, and what a session's report says. */
import { isDeepStrictEqual } from 'node:util'
import {
  boundSessionSkills,
  readHarnessPluginReport,
  readSessionSkills,
  type HarnessCommandCatalogue,
  type HarnessPluginReport,
  type SessionCommand,
  type SessionSkill,
} from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import { commandDirectory, commandDirectoryNow, commandScope, type CommandCache } from '../command-cache.ts'
import { truncateUnits } from '../mapping.ts'
import { availableCommand, SESSION_COMMAND_LIMIT } from '../protocol.ts'
import type { RuntimeContext } from './context.ts'
import type { AcpState, AcpTask, Launch, Live } from './types.ts'

/** What reading them uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface CommandReadsHost {
  readonly state: AcpState
  readonly loaded: boolean
  readonly closed: boolean
  readonly lives: ReadonlyMap<string, Live>
  readonly commandCache: CommandCache
  readonly extensionReports: CommandCache
  ready(): Promise<void>
  assertOpen(): void
  definitionNow(fresh?: boolean): string | undefined
  draftLaunch(input: Parameters<NonNullable<Bridge['launchPreview']>>[0]): Promise<{ cwd: string; launch: Launch }>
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
    if (!stored || !definitionHash || stored.definitionHash !== definitionHash) return undefined
    return { checked: true, ...(stored.commands !== null ? { reportedAt: stored.reportedAt } : {}) }
  }

  private ownCommandCatalogue(definitionHash = this.host.definitionNow(true)): { catalogue: HarnessCommandCatalogue } | undefined {
    const stored = this.host.state.ownCommands
    if (!stored || !definitionHash || stored.definitionHash !== definitionHash || stored.commands === null) return undefined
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

  readCommands(live: Live, reported: unknown): SessionCommand[] | undefined {
    if (this.host.closed || this.host.lives.get(live.key) !== live || live.wire.stopping || !Array.isArray(reported)) return undefined
    const modeCommands = this.context.selection.profile?.modeCommands ?? []
    const commands: SessionCommand[] = []
    const seen = new Set<string>()
    // Allow room for hidden commands while bounding the work an oversized ACP report can cause.
    for (const candidate of reported.slice(0, SESSION_COMMAND_LIMIT * 2)) {
      const parsed = availableCommand.safeParse(candidate)
      if (!parsed.success || seen.has(parsed.data.name)) continue
      const command = parsed.data
      seen.add(command.name)
      if (modeCommands.includes(command.name) || this.context.redact(command.name) !== command.name) continue
      const description = command.description ? truncateUnits(this.context.redact(command.description), 1000) : ''
      const inputHint = command.input?.hint ? truncateUnits(this.context.redact(command.input.hint), 500) : ''
      commands.push({
        name: command.name,
        ...(description ? { description } : {}),
        ...(inputHint ? { inputHint } : {}),
        ...(live.wire.idleCommands?.has(command.name) ? { idleOnly: true as const } : {}),
      })
      if (commands.length === SESSION_COMMAND_LIMIT) break
    }
    // A wholly malformed report says nothing. An actual empty list withdraws old commands.
    return reported.length > 0 && !seen.size ? undefined : commands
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
}
