/**
 * What a new session of this definition offers (models, options, service models, what a prompt may carry), kept with the
 * sessions: what they reported of it, and the reads that open an empty session or list it without one.
 */
import { randomUUID } from 'node:crypto'
import type {
  CatalogueRead,
  HarnessCatalogue,
  HarnessOwnMcp,
  ModelCapabilities,
  ServiceModelOptions,
  SessionConfigOption,
} from '@latch-code/protocol'
import { AppError, type ModelGatewayLease, type ModelRoute, type ServiceDeclaration } from '@latch-code/sdk'
import { z } from 'zod'
import {
  catalogueReadOf,
  declaredThinking,
  gatewayThinkingLevels,
  modelListCatalogue,
  serviceDeclarationHash,
  shownCatalogue,
  shownServiceOptions,
  startCatalogue,
  withModelOptions,
  withServiceOptions,
} from '../catalogue.ts'
import {
  CODEX_COLLABORATION_ID,
  CODEX_EFFORT_ID,
  CODEX_TIER_ID,
  codexOptions,
  GATEWAY_DEFAULT_EFFORT,
  gatewayEffortOption,
  readCodexModels,
  type CodexModels,
} from '../codex-models.ts'
import { agentEnvironment } from '../environment.ts'
import { clip, configFromOptions, foldConfig } from '../mapping.ts'
import type { ProjectConfig } from '../project-config.ts'
import { configUpdate, sessionState } from '../protocol.ts'
import { hooksReport } from '../wires/codex-hooks.ts'
import { CODEX_COMMANDS, TURN_COMMANDS as CODEX_TURN_COMMANDS } from '../wires/codex-commands.ts'
import { isRecord } from '../wires/process.ts'
import type { CommandReads } from './commands.ts'
import { hiddenConfig, isModeOption, latchMarks, type RuntimeContext } from './context.ts'
import { deleteMethod, deleteParams, removeOwnSessions, type SessionCleanup } from './forget.ts'
import { confirmedLaunch, projectConfig, withLaunchThinking, withProcessMode } from './launch.ts'
import type { OwnMcpReads } from './own-mcp.ts'
import { listedModel } from './route-check.ts'
import { makeTemporaryDirectory, prepareTmpDir, removeTemporaryDirectory } from './tmp-dirs.ts'
import {
  MAX_CUSTOM_MODEL,
  MAX_CUSTOM_MODELS,
  READ_TIMEOUT_MS,
  type AcpState,
  type AcpTask,
  type Confirmed,
  type Launch,
  type Live,
} from './types.ts'
import type { WritePump } from './write-pump.ts'

/** What the catalogue uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface CatalogueReadsHost {
  readonly state: AcpState
  readonly loaded: boolean
  readonly lifetime: AbortController
  readonly holds: Map<string, number>
  readonly writePump: Pick<WritePump, 'markMeta' | 'headerUnwritten'>
  readonly ownMcpReads: Pick<OwnMcpReads, 'reportsOwnMcp' | 'noteOwnMcp'>
  readonly commandReads: Pick<CommandReads, 'readCommands' | 'shownCommands'>
  readonly sessionCleanup: Pick<SessionCleanup, 'deleteByCommand'>
  now(): string
  ready(): Promise<void>
  assertOpen(): void
  notify(sessionId?: string): void
  flush(taskId?: string): Promise<void>
  definitionNow(fresh?: boolean): string | undefined
  configHashNow(fresh?: boolean): string | undefined
  onCatalogueUpdated(): void
  currentLaunch(project?: ProjectConfig): Launch
  ensureProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live>
  discardProcess(key: string): Promise<void>
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
  publicError(error: unknown, live: Live | undefined): AppError
  observeOwnLogin(live: Live | undefined, status: 'authenticated' | 'unauthenticated', notify?: boolean): void
  reportsLogin(live: Live): boolean
  cliStartMode(cwd: string): Promise<{ mode: string; wider: boolean } | undefined>
  ownMcp(): HarnessOwnMcp | undefined
  commandCatalogueState(): { checked?: true; reportedAt?: string } | undefined
}

export class CatalogueReads {
  /** Sessions whose options on a service model were kept already (`noteServiceOptions`). */
  private readonly servicesNoted = new WeakSet<AcpTask>()
  /** The catalogue read in progress; every request while it runs shares it. */
  private reading?: Promise<{ ran: boolean }>
  private readingModel?: string
  private readingNow = false
  /** Models a read was asked for, by definition: a selection reads each once, even when that read failed. */
  private readonly modelReads = new Set<string>()
  private shownCache?: { stored: NonNullable<AcpState['catalogue']>; perModelRef: unknown; value: HarnessCatalogue | undefined }

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: CatalogueReadsHost,
  ) {}

  private matchesCurrent(stored: { definitionHash: string; configHash?: string } | undefined, fresh = false): boolean {
    if (!stored) return false
    const definitionHash = this.host.definitionNow(fresh)
    if (!definitionHash || stored.definitionHash !== definitionHash) return false
    return (stored.configHash ?? undefined) === this.host.configHashNow(fresh)
  }

  catalogue(): HarnessCatalogue | undefined {
    const stored = this.host.state.catalogue
    if (!this.host.loaded || !this.matchesCurrent(stored)) return undefined
    if (this.shownCache?.stored !== stored || this.shownCache?.perModelRef !== stored!.perModel) {
      this.shownCache = { stored: stored!, perModelRef: stored!.perModel, value: shownCatalogue(stored!) }
    }
    return this.shownCache.value ? structuredClone(this.shownCache.value) : undefined
  }

  serviceOptions(services: readonly ServiceDeclaration[]): ServiceModelOptions[] {
    if (!this.host.loaded) return []
    const definitionHash = this.host.definitionNow()
    const kept = definitionHash ? (this.host.state.serviceOptions ?? []).filter(entry => entry.definitionHash === definitionHash) : []
    return (
      shownServiceOptions(
        services.flatMap(service =>
          service.models.flatMap((model): ServiceModelOptions[] => {
            const capabilities = service.modelCapabilities?.[model]
            const declared = this.declaredServiceOptions(service, model)
            if (declared) return [{ providerId: service.providerId, model, options: declared, source: 'declared' }]
            // Nothing kept for this definition: no model of any service has options to show, so none is hashed.
            if (!kept.length) return []
            const declarationHash = serviceDeclarationHash({
              entry: service.entry,
              upstream: service.upstream,
              ...(capabilities ? { capabilities } : {}),
            })
            const found = kept.find(
              entry => entry.providerId === service.providerId && entry.model === model && entry.declarationHash === declarationHash,
            )
            if (!found) return []
            // Kept before the levels were filtered, or reported on another of its levels: a draft is offered what a session is.
            const fallback =
              this.context.selection.profile?.gateway?.via === 'launch' ? this.context.selection.profile.gateway.defaultThinking : undefined
            const levels = gatewayThinkingLevels({
              entry: service.entry,
              ...(service.upstream ? { upstream: service.upstream } : {}),
              ...(capabilities?.thinking ? { levels: capabilities.thinking } : {}),
            })
            const options = structuredClone(found.options).flatMap(option =>
              fallback && levels && option.category === 'thought_level' ? (declaredThinking(option, levels, fallback) ?? []) : [option],
            )
            return [{ providerId: service.providerId, model, options, source: 'session' }]
          }),
        ),
      ) ?? []
    )
  }

  /**
   * What a session on this model of the service offers that follows from the declaration alone: Codex's own wire offers
   * thinking as the service's declared levels (`gatewayEffortOption`) on the Responses entry, where the gateway sets it.
   */
  private declaredServiceOptions(service: ServiceDeclaration, model: string): SessionConfigOption[] | undefined {
    if (this.context.selection.profile?.wire !== 'codex' || service.entry !== 'responses') return undefined
    const thinking = gatewayEffortOption(service.modelCapabilities?.[model]?.thinking)
    return thinking ? [thinking] : undefined
  }

  /**
   * What a start on a route names its choices by: what a session on that pair last reported, and on Codex's own wire its
   * thinking, whose levels only the lease knows yet. Naming only: the session's own answer decides what applies.
   */
  routedOptions(route: ModelRoute): SessionConfigOption[] {
    const definitionHash = this.host.definitionNow()
    const kept =
      this.host.state.serviceOptions?.find(
        entry => entry.definitionHash === definitionHash && entry.providerId === route.providerId && entry.model === route.model,
      )?.options ?? []
    const thinking =
      this.context.selection.profile?.wire === 'codex' && route.wire === 'responses'
        ? [{ id: CODEX_EFFORT_ID, name: '思考', category: 'thought_level', currentValue: GATEWAY_DEFAULT_EFFORT, options: [] }]
        : []
    return [...thinking, ...kept]
  }

  /**
   * What a new session on a model of a service reported that follows the model, for drafts on the same pair: once per
   * session, from the first report on the route's own model, before the draft's other choices or the person's change it.
   */
  /** The context window the person declared for the routed model the session runs now, if they declared one. */
  declaredContext(task: AcpTask, live: Live): number | undefined {
    return this.routedCapabilities(task, live)?.contextTokens
  }

  /** What the person declared for the routed model the session runs now, if anything. */
  routedCapabilities(task: AcpTask, live: Live): ModelCapabilities | undefined {
    const route = task.acp.route
    const lease = live.gateway
    if (!route || !lease?.modelCapabilities) return undefined
    const gateway = this.context.selection.profile?.gateway
    const current = task.config?.find(item => item.category === 'model')?.currentValue
    const valueOf = (id: string) => (gateway?.via === 'launch' && gateway.models ? gateway.models.value(id, route.wire) : id)
    const model = (current === undefined ? undefined : lease.models.find(id => id === current || valueOf(id) === current)) ?? route.model
    return lease.modelCapabilities[model]
  }

  noteServiceOptions(task: AcpTask, options: SessionConfigOption[], lease: ModelGatewayLease | undefined): void {
    const route = task.acp.route
    const definitionHash = task.acp.definitionHash ?? task.acp.launchHash
    if (!route || !lease || !definitionHash || this.servicesNoted.has(task)) return
    // Only what it reported on the route's own model: an agent that opens on another and is switched after
    // (`routeModel`) reported that one's options.
    const option = options.find(item => item.category === 'model')
    const gateway = this.context.selection.profile?.gateway
    const expected =
      option === undefined
        ? undefined
        : gateway?.via === 'providers'
          ? listedModel(option, route.model)
          : gateway?.via === 'launch' && gateway.models
            ? gateway.models.value(route.model, route.wire)
            : route.model
    if (option && option.currentValue !== expected) return
    this.servicesNoted.add(task)
    const capabilities = lease.modelCapabilities?.[route.model]
    this.host.state.serviceOptions = withServiceOptions(this.host.state.serviceOptions, {
      definitionHash,
      providerId: route.providerId,
      model: route.model,
      declarationHash: serviceDeclarationHash({
        entry: route.wire,
        ...(route.upstream ? { upstream: route.upstream } : {}),
        ...(capabilities ? { capabilities } : {}),
      }),
      options,
      reportedAt: this.host.now(),
    })
    this.host.writePump.headerUnwritten = true
  }

  promptCapabilities(): { images: boolean; text: boolean } | undefined {
    const known = this.host.state.promptCapabilities
    if (!this.host.loaded || !known || known.definitionHash !== this.host.definitionNow()) return undefined
    return { images: known.images, text: known.embeddedContext }
  }

  catalogueRead(): CatalogueRead | undefined {
    if (!this.host.loaded) return undefined
    const last = this.host.state.catalogueRead
    const current = this.matchesCurrent(last) ? last : undefined
    return {
      ...catalogueReadOf(this.context.selection.profile),
      ...(this.readingNow ? { running: true as const } : {}),
      ...(current
        ? {
            last: {
              at: current.at,
              ok: current.ok,
              ...(current.message ? { message: current.message } : {}),
              ...(current.code === 'agent-auth-required' ? { loginRequired: true as const } : {}),
            },
          }
        : {}),
    }
  }

  /**
   * Reads what a new session would offer without running a turn, and keeps it as the catalogue. Never on a timer: a
   * draft's selection asks with `auto`, which reads a `select` harness missing its catalogue or a first check for
   * its own commands, only if it may launch now; a person asks without it to replace the list. The last read keeps
   * failures, so a selection does not try again.
   */
  readCatalogue(options: { auto: boolean; model?: string; before?: () => Promise<void> }): Promise<{ ran: boolean }> {
    if (this.reading) {
      if (this.readingModel === options.model) return this.reading
      // A model picked while the initial list or another model is being read needs its own result, in sequence.
      return this.reading.then(
        () => this.readCatalogue(options),
        () => this.readCatalogue(options),
      )
    }
    this.readingModel = options.model
    if (options.model !== undefined) return this.readModelOptions(options.model, options)
    const reading = (async () => {
      await this.host.ready()
      this.host.assertOpen()
      this.host.definitionNow(true)
      this.host.configHashNow(true)
      if (options.auto) {
        const read = this.catalogueRead()
        if (read?.when !== 'select' || read.last?.ok === false) return { ran: false }
        const missingCommands = this.context.selection.profile?.wire !== 'cursor' && this.host.commandCatalogueState()?.checked !== true
        if (!missingCommands && (read.last || this.catalogue())) return { ran: false }
        // A selection never runs a definition this Mac has not confirmed, or one whose command now names another
        // program; a person who asks is told why.
        try {
          this.host.currentLaunch()
        } catch {
          return { ran: false }
        }
      }
      const { definitionHash } = this.host.currentLaunch()
      const configHash = this.host.configHashNow(true)
      await options.before?.()
      this.readingNow = true
      this.host.notify()
      let failure: { message: string; code: string } | undefined
      let observedAuth = false
      try {
        observedAuth = await this.readOnce(definitionHash, configHash)
      } catch (error) {
        const shown = this.host.publicError(error, undefined)
        failure = { message: clip(shown.message, 300), code: shown.code }
      }
      if (this.host.definitionNow(true) === definitionHash && this.host.configHashNow(true) === configHash) {
        this.host.state.catalogueRead = {
          definitionHash,
          ...(configHash ? { configHash } : {}),
          at: this.host.now(),
          ok: !failure,
          ...failure,
        }
        if (failure?.code === 'agent-auth-required') this.host.observeOwnLogin(undefined, 'unauthenticated', false)
        else if (!failure && observedAuth) this.host.observeOwnLogin(undefined, 'authenticated', false)
        this.host.writePump.markMeta()
        await this.host.flush()
      }
      return { ran: true }
    })().finally(() => {
      if (this.reading === reading) this.reading = undefined
      this.readingNow = false
      this.host.notify()
    })
    this.reading = reading
    return reading
  }

  /**
   * What the harness offers for one model of its list, such as thinking: the empty session of a read is switched to it,
   * which runs no turn and calls no model, and its answer is kept with the catalogue's other models. Only an ACP harness
   * whose list came from such a session; Codex's list already holds every model. With `auto`, only a `select` harness,
   * for a model nothing is known of yet, once per definition, and only one it may launch now.
   */
  private readModelOptions(model: string, options: { auto: boolean; before?: () => Promise<void> }): Promise<{ ran: boolean }> {
    const reading = (async () => {
      await this.host.ready()
      this.host.assertOpen()
      this.host.definitionNow(true)
      this.host.configHashNow(true)
      const stored = this.host.state.catalogue
      const configured = this.context.selection.profile?.catalogueRead
      const listed = this.catalogue()
      const option = listed?.options.find(item => item.category === 'model')
      if (
        !stored
        || !this.matchesCurrent(stored)
        || !option
        || (configured && ('codexModels' in configured || 'fromInitialize' in configured))
        || this.context.selection.profile?.wire === 'codex'
      )
        throw new AppError(409, 'catalogue-model-unsupported', `${this.context.agent.name} 不能在开始前读取这个模型的选项。`)
      if (!option.options.some(item => item.value === model) && !this.host.state.customModels?.includes(model))
        throw new AppError(400, 'catalogue-model-unknown', `${this.context.agent.name} 没有列出这个模型。`)
      const tried = `${stored.definitionHash}\n${stored.configHash ?? ''}\n${model}`
      if (options.auto) {
        if (catalogueReadOf(this.context.selection.profile).when !== 'select') return { ran: false }
        if (model === option.currentValue || stored.perModel.some(entry => entry.model === model) || this.modelReads.has(tried))
          return { ran: false }
        try {
          this.host.currentLaunch()
        } catch {
          return { ran: false }
        }
      }
      this.modelReads.add(tried)
      if (this.modelReads.size > 256) this.modelReads.delete(this.modelReads.values().next().value!)
      const { definitionHash } = this.host.currentLaunch()
      const configHash = this.host.configHashNow(true)
      await options.before?.()
      this.readingNow = true
      this.host.notify()
      try {
        await this.readOnce(definitionHash, configHash, model)
      } catch (error) {
        throw this.host.publicError(error, undefined)
      }
      return { ran: true }
    })().finally(() => {
      if (this.reading === reading) this.reading = undefined
      this.readingNow = false
      this.host.notify()
    })
    this.reading = reading
    return reading
  }

  /** One read in a private empty folder that is removed afterwards, with the process started for it. */
  private async readOnce(definitionHash: string, configHash: string | undefined, model?: string): Promise<boolean> {
    const key = `catalogue-${randomUUID()}`
    const cwd = await makeTemporaryDirectory(this.context, 'catalogue-')
    let sessionId: string | undefined
    let observedAuth = false
    try {
      const configured = this.context.selection.profile?.catalogueRead
      if (configured && 'codexModels' in configured) {
        const direct = this.context.selection.profile?.wire === 'codex'
        const initial = this.host.state.catalogue
        let published: AcpState['catalogue']
        const publish = (models: CodexModels) => {
          // Speed is offered only where the session's wire sends it, never on the adapter.
          const listed = codexOptions(models, direct)
          if (!listed.options.length) throw new AppError(502, 'catalogue-empty', `${this.context.agent.name} 没有列出可选的模型。`)
          // A real session can have reported a newer list while the remaining replies were in flight.
          if (this.host.state.catalogue !== (published ?? initial) || !this.matchesCurrent({ definitionHash, configHash }, true)) return
          const at = this.host.now()
          published = modelListCatalogue(this.host.state.catalogue, {
            ...listed,
            definitionHash,
            configHash,
            at,
            ...(direct ? { replaces: [CODEX_TIER_ID, CODEX_COLLABORATION_ID] } : {}),
          })
          this.host.state.catalogue = published
          this.host.state.ownCommands = {
            definitionHash,
            ...(configHash ? { configHash } : {}),
            reportedAt: at,
            commands: (direct && this.host.commandReads.shownCommands(CODEX_COMMANDS, CODEX_TURN_COMMANDS)?.commands) || null,
          }
          this.host.onCatalogueUpdated()
        }
        const listed = await this.readCodexModels(key, cwd, configured.codexModels, models => {
          if (this.matchesCurrent(initial)) return
          publish(models)
          if (published) this.host.notify()
        })
        if (!published || listed.collaboration) publish(listed)
        const { own } = listed
        // Before any session: its MCP servers by name and its hooks, from the same read, starting none of them. What a
        // session or a 读取 reported stays.
        if (
          own
          && this.host.ownMcpReads.reportsOwnMcp()
          && this.matchesCurrent({ definitionHash, configHash }, true)
          && !this.host.ownMcp()?.last
        )
          this.host.ownMcpReads.noteOwnMcp(
            { servers: own.servers, namesOnly: true, ...(own.truncated ? { truncated: true } : {}), ...hooksReport(own.hooks) },
            'read',
          )
        return false
      }
      const launch = this.host.currentLaunch(await projectConfig(this.context, cwd))
      const live = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
      if (configured && 'fromInitialize' in configured) {
        // The process opened no session: its answer to initialize is the list.
        const listed = configured.fromInitialize(live.startMeta)
        const commands =
          isRecord(live.startMeta) && live.startMeta.availableCommands !== undefined
            ? this.host.commandReads.readCommands(live, live.startMeta.availableCommands)
            : undefined
        const at = this.host.now()
        this.host.state.ownCommands = {
          definitionHash: launch.definitionHash,
          ...(configHash ? { configHash } : {}),
          reportedAt: at,
          commands: commands ?? null,
        }
        if (!listed?.options.length) throw new AppError(502, 'catalogue-empty', `${this.context.agent.name} 没有列出可选的模型。`)
        this.host.state.catalogue = modelListCatalogue(this.host.state.catalogue, {
          ...listed,
          definitionHash: launch.definitionHash,
          configHash,
          at,
        })
        this.host.onCatalogueUpdated()
        return false
      }
      this.host.enter(this.host.holds, key)
      let result: unknown
      let switched: SessionConfigOption[] | undefined
      let openingCommands: Live['openingCommands']
      try {
        if (model === undefined) {
          openingCommands = { reports: new Map() }
          live.openingCommands = openingCommands
        }
        // No MCP servers and no prompt: the session exists only to say what it offers.
        result = await live.wire.request('session/new', { cwd, mcpServers: [] }, this.readTimeout(), this.host.lifetime.signal)
        const created = sessionState.safeParse(result)
        sessionId = created.data?.sessionId
        observedAuth = Boolean(sessionId && this.context.selection.profile?.sessionAuth && !this.host.reportsLogin(live))
        try {
          if (model !== undefined) switched = await this.switchReadModel(live, sessionId, result, model)
          else if (
            sessionId
            && openingCommands
            && !openingCommands.reports.has(sessionId)
            && created.data?.availableCommands === undefined
            && this.context.selection.profile?.presetId !== 'dsh'
            && this.context.selection.profile?.wire !== 'cursor'
          ) {
            // Several ACP adapters push `available_commands_update` on the next turn of the event loop after `session/new`.
            const signal = this.host.lifetime.signal
            await new Promise<void>(resolve => {
              const timer = setTimeout(done, 250)
              function done() {
                clearTimeout(timer)
                signal.removeEventListener('abort', done)
                if (openingCommands) delete openingCommands.onReport
                resolve()
              }
              if (openingCommands!.reports.has(sessionId!) || signal.aborted) {
                done()
                return
              }
              openingCommands!.onReport = reportedId => {
                if (reportedId === sessionId) done()
              }
              signal.addEventListener('abort', done, { once: true })
            })
          }
        } finally {
          delete live.openingCommands
          const end = live.capabilities.delete ? deleteMethod(this.context) : live.capabilities.close ? 'session/close' : undefined
          if (sessionId && end)
            await live.wire
              .request(end, deleteParams(this.context, end, sessionId, cwd), Math.min(this.readTimeout(), 10_000))
              .catch(() => {})
        }
      } catch (error) {
        throw this.host.publicError(error, live)
      } finally {
        delete live.openingCommands
        this.host.leave(this.host.holds, key)
      }
      if (model !== undefined) {
        const stored = this.host.state.catalogue
        if (!switched || stored?.definitionHash !== launch.definitionHash || (stored.configHash ?? undefined) !== configHash)
          return observedAuth
        stored.perModel = withModelOptions(stored.perModel, withLaunchThinking(this.context, switched))
        // What the model offers is known now, even when it offers nothing that follows it.
        if (!stored.perModel.some(entry => entry.model === model)) return observedAuth
        this.host.onCatalogueUpdated()
        this.host.writePump.markMeta()
        await this.host.flush()
        return observedAuth
      }
      const parsed = sessionState.safeParse(result)
      const commands =
        (sessionId ? openingCommands?.reports.get(sessionId) : undefined)
        ?? (parsed.success && parsed.data.availableCommands !== undefined
          ? this.host.commandReads.readCommands(live, parsed.data.availableCommands)
          : undefined)
      const openingSkills = sessionId ? openingCommands?.skills?.get(sessionId) : undefined
      const at = this.host.now()
      this.host.state.ownCommands = {
        definitionHash: launch.definitionHash,
        ...(configHash ? { configHash } : {}),
        reportedAt: at,
        commands: commands ?? null,
        ...(openingSkills?.skills
          ? { skills: openingSkills.skills, ...(openingSkills.skillsTruncated ? { skillsTruncated: true as const } : {}) }
          : {}),
      }
      const folded = parsed.success ? foldConfig(parsed.data, latchMarks(this.context), hiddenConfig(this.context)) : undefined
      if (!folded?.options.length) throw new AppError(502, 'catalogue-empty', `${this.context.agent.name} 没有报告可选的模型和设置。`)
      // Read in this empty folder, so no project's own settings widen what a draft is told it will start in.
      const ownStartMode = await this.host.cliStartMode(cwd)
      this.host.state.catalogue = this.withWirePerModel(
        startCatalogue(this.host.state.catalogue, {
          options: withLaunchThinking(this.context, withProcessMode(this.context, live, parsed.data?.sessionId, folded.options)),
          isMode: option => option.category === 'mode' || (folded.source === 'legacy' && option.id === 'mode'),
          startMode: this.context.profile?.expectedMode,
          ...(ownStartMode ? { cliStartMode: ownStartMode.mode } : {}),
          definitionHash: launch.definitionHash,
          configHash,
          launchHash: launch.hash,
          ...(live.agentVersion ? { agentVersion: live.agentVersion } : {}),
          at,
          source: 'check',
        }),
        result,
      )
      this.host.onCatalogueUpdated()
      return observedAuth
    } finally {
      await this.host.discardProcess(key)
      // A harness that cannot delete one over ACP keeps even this empty session in its history: remove it after exit.
      if (sessionId) {
        await removeOwnSessions(this.context, [sessionId], cwd).catch(() => {})
        await this.host.sessionCleanup.deleteByCommand([sessionId], undefined, true).catch(() => {})
      }
      await removeTemporaryDirectory(this.context, cwd).catch(() => {})
    }
  }

  /**
   * The empty session of a read switched to `model`, and the options the agent answers with; undefined when it did not
   * switch. A legacy agent's `session/set_model` answers with nothing to read, so it is not asked.
   */
  private async switchReadModel(
    live: Live,
    sessionId: string | undefined,
    created: unknown,
    model: string,
  ): Promise<SessionConfigOption[] | undefined> {
    const parsed = sessionState.safeParse(created)
    const folded = parsed.success ? foldConfig(parsed.data, latchMarks(this.context), hiddenConfig(this.context)) : undefined
    const option =
      folded?.source === 'legacy' || folded?.legacySelectors?.includes('model')
        ? undefined
        : folded?.options.find(item => item.category === 'model')
    if (!sessionId || !option) throw new AppError(502, 'catalogue-empty', `${this.context.agent.name} 不能在开始前换模型。`)
    if (option.currentValue === model) return folded!.options
    const answer = await live.wire.request(
      'session/set_config_option',
      {
        sessionId,
        configId: option.id,
        value: model,
        ...(this.context.selection.profile?.modelSetMeta ? { _meta: { ...this.context.selection.profile.modelSetMeta } } : {}),
      },
      this.readTimeout(),
      this.host.lifetime.signal,
    )
    const options = configUpdate.safeParse(answer)
    const now = options.success
      ? configFromOptions(options.data.configOptions, latchMarks(this.context), hiddenConfig(this.context))
      : undefined
    return now?.find(item => item.category === 'model')?.currentValue === model ? now : undefined
  }

  /** Codex's list from its app-server, with the environment and program its sessions get. */
  private async readCodexModels(
    key: string,
    cwd: string,
    args: readonly string[],
    onModels: (listed: CodexModels) => void,
  ): Promise<CodexModels> {
    const { command } = this.host.currentLaunch()
    const materializedEnv = await this.context.selection.profile?.materialize?.({ dataDir: this.context.options.dataDir })
    const env = agentEnvironment({
      resolvedCommand: command,
      profile: this.context.profile,
      materializedEnv,
      definitionEnv: this.context.agent.env,
      account: this.context.agent,
      sessionTmpDir: await prepareTmpDir(this.context, key),
    })
    this.host.assertOpen()
    return readCodexModels(
      { command, args: [...this.context.agent.args, ...args], cwd, env, redact: this.context.redact },
      {
        timeoutMs: this.readTimeout(),
        signal: this.host.lifetime.signal,
        own: this.host.ownMcpReads.reportsOwnMcp() && !this.host.ownMcp()?.last,
        collaboration: this.context.selection.profile?.wire === 'codex',
        onModels,
      },
    ).catch((error: unknown) => {
      throw this.host.publicError(error, undefined)
    })
  }

  private readTimeout(): number {
    const configured = this.context.selection.profile?.catalogueRead
    const profileMs = configured && 'when' in configured ? configured.timeoutMs : undefined
    const target = profileMs ? Math.min(profileMs, this.context.limits.sessionSetupTimeoutMs) : READ_TIMEOUT_MS
    return Math.min(this.context.limits.requestTimeoutMs, target)
  }

  customModels(): string[] {
    return this.host.loaded ? [...(this.host.state.customModels ?? [])] : []
  }

  async setCustomModels(models: readonly string[]): Promise<void> {
    await this.host.ready()
    const kept: string[] = []
    for (const entry of models) {
      const model = typeof entry === 'string' ? entry.trim() : ''
      if (!model || model.length > MAX_CUSTOM_MODEL || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(model))
        throw new AppError(400, 'model-id-invalid', `模型 ID 不能为空，不能换行，最多 ${MAX_CUSTOM_MODEL} 个字符。`)
      if (!kept.includes(model)) kept.push(model)
    }
    if (kept.length > MAX_CUSTOM_MODELS) throw new AppError(400, 'model-id-invalid', `最多填写 ${MAX_CUSTOM_MODELS} 个模型 ID。`)
    if (kept.length) this.host.state.customModels = kept
    else delete this.host.state.customModels
    this.host.writePump.markMeta()
    await this.host.flush()
    this.host.notify()
  }

  /** Kept for the attach button: a session's start answers what only 测试启动 answered before. */
  learnPromptCapabilities(capabilities: { images: boolean; embeddedContext: boolean }): void {
    const definitionHash = this.host.definitionNow(true)
    if (!definitionHash) return
    const known = this.host.state.promptCapabilities
    if (
      known?.definitionHash === definitionHash
      && known.images === capabilities.images
      && known.embeddedContext === capabilities.embeddedContext
    )
      return
    this.host.state.promptCapabilities = {
      definitionHash,
      images: capabilities.images,
      embeddedContext: capabilities.embeddedContext,
      at: this.host.now(),
    }
    this.host.writePump.markMeta()
    this.host.notify()
  }

  /** What a new session of this definition offered, for drafts; the definition it ran is the one it is kept under. */
  noteStartCatalogue(task: AcpTask, options: SessionConfigOption[], result?: unknown, configHash = this.host.configHashNow(true)): void {
    const definitionHash = task.acp.definitionHash ?? task.acp.launchHash
    if (!definitionHash || !task.acp.launchHash) return
    this.host.state.catalogue = this.withWirePerModel(
      startCatalogue(this.host.state.catalogue, {
        options,
        isMode: option => isModeOption(task, option),
        startMode: this.context.profile?.expectedMode,
        definitionHash,
        configHash,
        launchHash: task.acp.launchHash,
        ...(task.acp.agentVersion ? { agentVersion: task.acp.agentVersion } : {}),
        at: this.host.now(),
        source: 'session',
      }),
      result,
    )
    this.host.onCatalogueUpdated()
    this.host.writePump.headerUnwritten = true
  }

  /** Per-model options reported up front by Latch's own wires, so switching models or accounts needs no extra process. */
  private withWirePerModel(catalogue: ReturnType<typeof startCatalogue>, result: unknown): ReturnType<typeof startCatalogue> {
    const wire = this.context.selection.profile?.wire
    if (wire !== 'claude' && wire !== 'codex') return catalogue
    const parsed = z
      .object({
        _meta: z.object({
          latch: z.object({
            perModel: z.array(z.object({ model: z.string().min(1).max(256), options: z.array(z.unknown()).max(16) })).max(32),
          }),
        }),
      })
      .safeParse(result)
    if (!parsed.success) return catalogue
    let perModel = catalogue.perModel
    const current = catalogue.options.find(option => option.category === 'model')?.currentValue
    for (const entry of parsed.data._meta.latch.perModel) {
      if (entry.model === current) continue
      const modelOption: SessionConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: entry.model,
        options: [{ value: entry.model, name: entry.model }],
      }
      perModel = withModelOptions(perModel, [modelOption, ...withLaunchThinking(this.context, configFromOptions(entry.options))])
    }
    return { ...catalogue, perModel }
  }

  /** Thinking and the like as offered for the model a session runs on, so a draft that picks that model can show them. */
  noteModelOptions(task: AcpTask, options: SessionConfigOption[], configHash = this.host.configHashNow()): void {
    const stored = this.host.state.catalogue
    if (
      !stored
      || stored.definitionHash !== (task.acp.definitionHash ?? task.acp.launchHash)
      || (stored.configHash ?? undefined) !== configHash
    )
      return
    const perModel = withModelOptions(stored.perModel, options)
    if (perModel === stored.perModel) return
    stored.perModel = perModel
    this.host.onCatalogueUpdated()
    this.host.writePump.headerUnwritten = true
  }
}
