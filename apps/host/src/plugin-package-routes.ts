import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { defaultPluginNpmRegistry, pluginNpmRegistryAvailable } from '@latch-code/protocol'
import type {
  AppManifestEntry,
  PluginBuild,
  PluginCatalogCheckResult,
  PluginCatalogList,
  PluginCatalogPreview,
  PluginMarketplaceInstallation,
  PluginNpmPreview,
  PluginNpmRegistrySettings,
  PluginNpmRegistryUpdate,
  PluginPackageBundle,
  PluginPackageDetail,
  PluginPackageReview,
  PluginPackageReviewSource,
  PluginPackageSummary,
} from '@latch-code/protocol'
import { AppError, type HarnessPlugin } from '@latch-code/sdk'
import type { PluginRegistry } from '@latch-code/core'
import type { StepupMethod } from './audit.ts'
import { json, jsonBody, safeDecode } from './http-util.ts'
import {
  PluginAssets,
  pluginTrustRequestId,
  pluginApplyPayload,
  pluginEnablePayload,
  type PluginReviewBinding,
  type PluginAssetActor,
  type PluginAssetRecord,
  type PluginAssetMutation,
  type PluginAssetDescriptor,
  type PluginAssetEffect,
  actorPrincipalId,
  describePluginAsset,
  installIdOf,
  matchesNpmOrigin,
  npmUpdateIsNewer,
  officialLarkConversations,
  requireNpmOrigin,
} from './plugin-assets.ts'
import { PLUGIN_PACKAGE_BYTES, checkedPluginBundle } from './plugin-package-bundle.ts'
import { loadPluginPackage } from './plugin-packages.ts'
import { assertSamePlan, reviewWiring, type PlannedItem, type PluginWiringHooks, type WiringPlan } from './plugin-wiring.ts'
import { capabilitySet, capabilitySetHash, withinApproved } from './app-capabilities.ts'
import { buildPages, type BuildOutcome } from './app-build.ts'
import type { AppBuilds } from './app-builds.ts'
import type { DraftKind, ImportedDraft } from './app-import.ts'
import { readNpmPlugin } from './plugin-npm.ts'
import { npmPreviewSchema, npmRegistryChanged, npmRegistryUpdateSchema, npmRegistryUrl, npmStageSchema } from './npm-source.ts'
import type { FetchLike } from './egress.ts'
import type { AuthorizeGit } from './plugin-external-reader.ts'
import { catalogUpdate, forwardedCatalog, forwardedIndexSchema, forwardedReleaseSchema } from './plugin-catalog.ts'
import { createOfficialCatalog } from './plugin-official-catalog.ts'
import { pluginReviewSource, reviewPluginPackage } from './plugin-package-review.ts'
import { externalPluginRoutes } from './plugin-external-routes.ts'
import {
  applySchema,
  catalogPreviewSchema,
  catalogStageSchema,
  cliApplySchema,
  deleteSchema,
  enabledSchema,
  hash,
  requestId,
  revisionSchema,
} from './plugin-mutations.ts'

const createSchema = z.strictObject({ requestId, bundle: z.unknown() }),
  saveSchema = createSchema.extend({ baseRevision: hash })
const importSchema = z.strictObject({ requestId, sessionId: z.string().min(1).max(256), kind: z.enum(['app', 'plugin']).default('app') }),
  devSchema = z.strictObject({ requestId, dev: z.boolean() })
const catalogCheckSchema = z.strictObject({ force: z.boolean().optional() })
const forwardedPreviewSchema = catalogPreviewSchema.extend({ offlineCatalog: forwardedReleaseSchema.optional() })
const forwardedStageSchema = catalogStageSchema.extend({ offlineCatalog: forwardedReleaseSchema.optional() })
const reviewQuerySchema = z.strictObject({ operation: z.enum(['apply', 'rollback', 'enable']), revision: hash })
export interface PluginApplyConfirmation extends PluginReviewBinding {
  id: string
  name: string
  revision: string
  /** Present when the package's Host or React code is not yet trusted. */
  executionHash?: string
  installId: string
  version: string
  hostModules: number
  clientPanels: number
  contextPanels?: number
  /** With `executionHash`: the login commands its services declare, which the person may later run from a page. */
  serviceLogins?: Array<{ title: string; command: string; args: string[] }>
  /** Present when the pages ask for more than this computer approved: every page with all its capabilities. */
  apps?: AppManifestEntry[]
  capabilitiesHash?: string
  /** The plugin takes over page data that a deleted plugin with this ID kept. */
  adoptsData?: true
  /** What the apply wires (plugin-wiring.ts), one row each; `hash` binds the rows to the confirmation. */
  wiring?: { items: PlannedItem[]; hash: string }
}
/** How an apply or rollback with pages came to be trusted; recorded before it takes effect. */
export interface PluginAppTrust {
  id: string
  revision: string
  capabilitiesHash: string
  operation: 'apply' | 'rollback'
  trust: 'confirmed' | 'capabilities-approved'
  stepup?: StepupMethod
}
/** What a build records in the audit: the result and the bundles' hashes, never the source. */
export interface PluginBuildAudit {
  revision: string
  result: BuildOutcome['status']
  bundleHashes: string[]
  bytes: number
  diagnostics: number
  typeChecked: boolean
}

/** Whether a package's pages are built by the Host: an entry in `.ts` or `.tsx`, not a prebuilt `.js` module. */
export const pagesNeedBuild = (bundle: PluginPackageBundle) => (bundle.manifest.apps ?? []).some(app => /\.tsx?$/iu.test(app.entry))

interface Options<Caller> {
  assets: PluginAssets
  external: {
    fetch: FetchLike
    dataDir: string
    home: string
    protectedPaths: readonly string[]
    authorizeGit(
      req: IncomingMessage,
      caller: Caller,
      actor: PluginAssetActor,
      ...source: Parameters<AuthorizeGit>
    ): ReturnType<AuthorizeGit>
  }
  npm: {
    fetch: FetchLike
    settings(): PluginNpmRegistrySettings
    configure(req: IncomingMessage, caller: Caller, actor: PluginAssetActor, input: PluginNpmRegistryUpdate): Promise<{ audited: boolean }>
  }
  /** Page drafts' builds; without it the build routes answer 404. */
  builds?: AppBuilds
  /** Runs one build; tests give their own tools. */
  build?: (bundle: PluginPackageBundle) => Promise<BuildOutcome>
  /** Page and plugin drafts live in distinct directories. Only human-initiated imports select 'plugin'. */
  readDraft?(sessionId: string, kind: DraftKind): Promise<ImportedDraft>
  draftKinds?(sessionId: string): Promise<DraftKind[]>
  /** Records a build; a failure only marks the response. */
  auditBuild?(actor: PluginAssetActor, id: string, detail: PluginBuildAudit): Promise<boolean>
  /** A build that failed, in each page's diagnostics. */
  buildFailed?(id: string, appIds: string[], message: string): void
  /** The actor of an automatic (开发中) import and build: the device that turned it on, while it still may. */
  automatedActor?(deviceId: string): PluginAssetActor | undefined
  /** A plugin's applied pages changed: SSE `app.updated`. */
  pagesChanged?(id: string): void
  log?(text: string): void
  registry: PluginRegistry
  installedIds?: Set<string>
  authorize(caller: Caller): PluginAssetActor
  beforeEnable?(caller: Caller): Promise<void>
  isCliAdmin?(caller: Caller): boolean
  confirm(req: IncomingMessage, caller: Caller, input: PluginApplyConfirmation): Promise<StepupMethod | void>
  /** Audits a page trust decision; a failure refuses the apply. */
  appTrust?(caller: Caller, input: PluginAppTrust): Promise<void>
  /** After a plugin is deleted: removes its page data when its owner asked for it (`remove`), or only lets go of it. */
  removeData?(caller: Caller, id: string, remove: boolean): Promise<{ audited: boolean }>
  /** Whose page data the plugin's directory holds: none, this record's, or a deleted record's kept data. */
  dataClaim?(plugin: { id: string; owner: string }): Promise<'none' | 'own' | 'other'>
  /** Hands kept data to this record, once a confirmation said so. */
  adoptData?(plugin: { id: string; owner: string }): Promise<void>
  serial<T>(actor: PluginAssetActor, operation: () => Promise<T>): Promise<T>
  unmount(id: string): Promise<void>
  mount(id: string): Promise<void>
  changed(): void
  unavailableReason?(id: string): string | undefined
  /** A version of the plugin was published: its saved settings are checked against what it declares now. */
  settingsDeclared?(id: string): void
  /** The plugin was deleted: the settings of that installation go with it. */
  removeSettings?(id: string, installId: string): Promise<void>
  /** Plugin packages a new version held off on its first start (update-window.ts); turning one on or removing it releases it. */
  held?: { isHeld(id: string): boolean; release(id: string): Promise<void> }
  /** The model services and Harnesses an applied package wires (plugin-wiring.ts). */
  wiring?: PluginWiringHooks<Caller>
}

/** Constructing the object is inert. Only activate imports the approved immutable source; disposal removes that generation. */
export function installedAssetPlugin(assets: PluginAssets, record: PluginAssetRecord): HarnessPlugin {
  const bundle = record.appliedBundle
  if (!bundle) throw new AppError(409, 'plugin-package-not-applied', '请先应用这个插件。')
  // A settings change activates this same object again while the running generation still serves: both use one
  // materialized copy, so saving settings neither costs the run's import budget nor loads the modules a second time.
  interface Shared {
    path: Promise<string>
    users: number
    release: () => Promise<void>
  }
  let shared: Shared | undefined
  return {
    id: record.id,
    name: bundle.manifest.name,
    version: bundle.manifest.version,
    description: bundle.manifest.description,
    package: { formatVersion: 1 },
    ...(bundle.manifest.settings ? { settings: bundle.manifest.settings } : {}),
    async activate(context) {
      if (!shared) {
        const generation = assets.materialize(record)
        const current: Shared = {
          path: generation.then(value => value.path),
          users: 0,
          release: () =>
            generation.then(
              value => value.release(),
              () => {},
            ),
        }
        shared = current
        generation.catch(() => {
          if (shared === current) shared = undefined
        })
      }
      const current = shared
      current.users++
      context.onDispose(async () => {
        if (--current.users > 0) return
        if (shared === current) shared = undefined
        await current.release()
      })
      const plugin = await loadPluginPackage(await current.path)
      const agents = context.agents
      await plugin.activate(
        agents && officialLarkConversations(record)
          ? { ...context, agents: Object.freeze({ ...agents, larkConversationDefaults: true as const }) }
          : context,
      )
    },
  }
}

const marketplaceInstalled = (
  record: PluginAssetDescriptor,
  origin: { version: string; revision: string } | undefined,
): PluginMarketplaceInstallation => ({
  id: record.id,
  installId: installIdOf(record),
  revision: record.revision,
  ...(origin ? { version: origin.version } : {}),
  modified: !origin || origin.revision !== record.revision,
})

/**
 * Stops waiting once the client has gone, so a read nobody is waiting for gives its place in the pool back at once.
 * The work itself goes on: a catalog read that finishes later still serves the next caller.
 */
function whileConnected<T>(res: ServerResponse, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const gone = () => {
      if (!res.writableFinished) reject(new Error('Client disconnected'))
    }
    res.once('close', gone)
    work.then(
      value => {
        res.off('close', gone)
        resolve(value)
      },
      (error: unknown) => {
        res.off('close', gone)
        reject(error)
      },
    )
  })
}

export function createPluginPackageRoutes<Caller>(options: Options<Caller>) {
  const { assets, registry } = options
  const officialCatalog = createOfficialCatalog(options.external, {
    file: join(assets.directory, 'official-catalog.tar.gz'),
    ...(options.log ? { log: options.log } : {}),
  })
  const forwarded = forwardedCatalog(officialCatalog.get)
  const installedIds = options.installedIds ?? new Set<string>()
  const namespace = (id: string) => {
    if (!installedIds.has(id) && registry.state(id))
      throw new AppError(409, 'plugin-package-id-in-use', '这个标识已由启动参数或内置插件占用，请换一个插件标识。')
  }
  function summary(record: PluginAssetDescriptor): PluginPackageSummary {
    const catalog = officialCatalog.get(record.id)?.checked
    const info = installedIds.has(record.id) ? registry.info(record.id) : undefined
    const unavailableReason = options.held?.isHeld(record.id)
      ? '这个插件与更新后的 Latch 不兼容，已停用；资产仍保留，更新插件后可重新启用。'
      : record.enabled && info?.enabled !== true
        ? '插件尚未成功启用，请检查声明、标识和本地依赖。'
        : installedIds.has(record.id)
          ? options.unavailableReason?.(record.id)
          : undefined
    return {
      id: record.id,
      name: record.name,
      version: record.version,
      description: record.description,
      revision: record.revision,
      ...(record.appliedRevision ? { appliedRevision: record.appliedRevision } : {}),
      ...(record.appliedVersion ? { appliedVersion: record.appliedVersion } : {}),
      ...(record.executionHash ? { executionHash: record.executionHash } : {}),
      enabled: record.enabled && info?.enabled === true,
      trusted: record.executionHash === undefined || record.trusted.includes(record.executionHash),
      capabilities: info?.capabilities ?? [],
      ...(unavailableReason ? { unavailableReason } : {}),
      state: !record.appliedRevision ? 'draft' : record.revision === record.appliedRevision ? 'applied' : 'update-available',
      ...(record.rollbackRevisions.length ? { rollbackRevisions: record.rollbackRevisions } : {}),
      ...(record.source
        ? {
            source: {
              sessionId: record.source.sessionId,
              dev: record.source.dev,
              ...(record.source.kind ? { kind: record.source.kind } : {}),
            },
          }
        : {}),
      ...(record.npm ? { npm: record.npm } : {}),
      ...(record.catalog ? { catalog: record.catalog } : {}),
      ...(record.external ? { external: record.external } : {}),
      ...(catalog ? { catalogUpdate: { version: catalog.bundle.manifest.version, status: catalogUpdate(catalog, record) } } : {}),
    }
  }
  /** The summary with the draft's pages and its latest build, and the newest build a preview can show. */
  async function described(actor: PluginAssetActor, record: PluginAssetRecord): Promise<PluginPackageSummary> {
    const base = summary(describePluginAsset(record))
    if (actor.actor.listener === 'cli') base.installId = installIdOf(record)
    const { bundle } = record
    const pages = bundle.manifest.apps?.length ?? 0
    if (!pages) return base
    const build = options.builds && pagesNeedBuild(bundle) ? await options.builds.latest(record.id, record.revision) : undefined
    const preview = options.builds && pagesNeedBuild(bundle) ? await options.builds.latestOk(record.id) : undefined
    return {
      ...base,
      pages,
      ...(build ? { build: { ...build, diagnostics: build.diagnostics.length } } : {}),
      ...(preview ? { preview: { revision: preview.revision, modules: preview.modules } } : {}),
    }
  }
  const dataTakeover = async (bundle: PluginPackageBundle, owner: { id: string; owner: string }) =>
    bundle.manifest.apps?.some(app => app.capabilities.storage) && (await options.dataClaim?.(owner)) === 'other'
      ? (true as const)
      : undefined

  async function review(
    actor: PluginAssetActor,
    checked: ReturnType<typeof checkedPluginBundle>,
    source: PluginPackageReviewSource,
    record?: PluginAssetRecord,
    enable = false,
  ): Promise<PluginPackageReview> {
    const owner = { id: checked.bundle.manifest.id, owner: record ? installIdOf(record) : 'preview' }
    const result = reviewPluginPackage(checked, source, record, enable ? undefined : await dataTakeover(checked.bundle, owner))
    if (record) result.installId = owner.owner
    // Desktop devices see the exact path in Presence. Only the shell and the SSH review need a separate projection.
    if (!enable && actor.actor.listener === 'cli') {
      const plan = options.wiring?.plan(owner.id, checked.bundle.manifest)
      if (plan?.items.length) {
        result.wiring = reviewWiring(plan, options.external.home)
        result.confirmationRequired ||= plan.widens
      }
    }
    return result
  }
  const handleExternal = externalPluginRoutes({ assets, reader: options.external, serial: options.serial, namespace, review })

  const detail = async (actor: PluginAssetActor, record: PluginAssetRecord): Promise<PluginPackageDetail> => ({
    ...(await described(actor, record)),
    bundle: structuredClone(record.bundle),
    review: await review(
      actor,
      { bundle: record.bundle, revision: record.revision, executionHash: record.executionHash },
      pluginReviewSource(record, record.revision, true),
      record,
    ),
  })
  const keepOf = (record: PluginAssetRecord) =>
    new Set([
      record.revision,
      ...(record.appliedRevision ? [record.appliedRevision] : []),
      ...(record.history ?? []).map(item => item.revision),
    ])
  const buildTails = new Map<string, Promise<unknown>>()
  const buildRequests = new Map<string, Promise<PluginBuild>>()
  /** Builds a draft revision serialized per plugin ID; independent plugins build concurrently and already-built revisions return immediately. */
  async function buildRevision(actor: PluginAssetActor, id: string, revision: string, audit?: { failed: boolean }): Promise<PluginBuild> {
    const builds = options.builds
    if (!builds) throw new AppError(404, 'not-found', '接口不存在。')
    const record = assets.get(id)
    if (record.revision !== revision) throw new AppError(409, 'plugin-package-changed', '插件草稿已变化，请刷新后再构建。')
    if (!pagesNeedBuild(record.bundle)) throw new AppError(409, 'plugin-package-no-build', '这个插件没有要构建的页面。')
    const existing = await builds.latest(id, revision)
    if (existing?.status === 'ok') return existing
    const prev = buildTails.get(id) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(async () => {
        actor.authorize()
        const outcome = await (options.build ?? buildPages)(record.bundle)
        const audited = await options.auditBuild?.(actor, id, {
          revision,
          result: outcome.status,
          bundleHashes: outcome.modules.map(module => module.hash),
          bytes: outcome.modules.reduce((sum, module) => sum + Buffer.byteLength(module.code), 0),
          diagnostics: outcome.diagnostics.length,
          typeChecked: outcome.typeChecked,
        })
        if (audited === false && audit) audit.failed = true
        const current = assets.has(id) ? assets.get(id) : record
        const saved = await builds.record(
          id,
          revision,
          outcome,
          keepOf(current),
          new Set([current.revision, ...(current.appliedRevision ? [current.appliedRevision] : [])]),
        )
        if (outcome.status !== 'ok') {
          const first = outcome.diagnostics[0]
          const where = first?.file ? `${first.file}${first.line ? `:${first.line}:${first.column ?? 1}` : ''}  ` : ''
          options.buildFailed?.(
            id,
            (record.bundle.manifest.apps ?? []).map(app => app.id),
            `构建没通过（${outcome.diagnostics.length} 条）${first ? `：${where}${first.message}` : ''}`,
          )
        }
        options.changed()
        return saved
      })
    buildTails.set(id, run)
    void run.then(
      () => {
        if (buildTails.get(id) === run) buildTails.delete(id)
      },
      () => {
        if (buildTails.get(id) === run) buildTails.delete(id)
      },
    )
    return run
  }
  /** Apply and rollback need a successful build of the revision whose pages the Host builds. */
  async function requireBuild(id: string, revision: string, bundle: PluginPackageBundle): Promise<void> {
    if (!pagesNeedBuild(bundle)) return
    const build = await options.builds?.latest(id, revision)
    if (build?.status !== 'ok') throw new AppError(409, 'plugin-package-not-built', '请先构建这个版本，构建通过后才能应用。')
  }
  /**
   * Pages ask for capabilities; trust binds that set, not the code, because a page's frame never holds the page's
   * authority. A first apply or a wider set takes the confirmation; Host or React code keeps its per-digest one.
   */
  async function trustFor(
    req: IncomingMessage,
    caller: Caller,
    id: string,
    revision: string,
    bundle: PluginPackageBundle,
    record: { id: string; installId?: string; trusted: string[]; approvedApps?: PluginAssetRecord['approvedApps'] },
    executionHash: string | undefined,
    operation: PluginAppTrust['operation'],
    binding: PluginReviewBinding,
    recoveringAdoption = false,
  ) {
    const apps = bundle.manifest.apps ?? [],
      set = capabilitySet(bundle.manifest),
      capabilitiesHash = capabilitySetHash(set)
    const untrusted = executionHash && !record.trusted.includes(executionHash) ? executionHash : undefined
    // Data a deleted plugin with this ID kept is taken over only with a confirmation that says so.
    const owner = { id, owner: installIdOf(record) }
    const adoptsData = await dataTakeover(bundle, owner)
    const widens = apps.length > 0 && (!withinApproved(set, record.approvedApps) || (adoptsData === true && !recoveringAdoption))
    const contextPanels = bundle.manifest.panels?.filter(panel => panel.context === true).length
    const serviceLogins = (bundle.manifest.services ?? []).flatMap(service =>
      service.login ? [{ title: service.title, command: service.login.command, args: [...service.login.args] }] : [],
    )
    // What it wires is read now and confirmed with everything else: a new or changed item needs the confirmation even
    // for a package without code, and for a snapshot whose code was trusted before.
    const wiring = options.wiring?.plan(id, bundle.manifest)
    if (
      (binding.reviewedWiringHash !== undefined || (options.isCliAdmin?.(caller) && wiring?.widens))
      && binding.reviewedWiringHash !== wiring?.hash
    )
      throw new AppError(409, 'plugin-wiring-changed', '插件要接好的模型服务或 Harness 与审阅时不同，请重新审阅。')
    const stepup =
      untrusted || widens || wiring?.widens
        ? await options.confirm(req, caller, {
            id,
            name: bundle.manifest.name,
            revision,
            installId: owner.owner,
            version: bundle.manifest.version,
            ...(binding.baseAppliedRevision !== undefined ? { baseAppliedRevision: binding.baseAppliedRevision } : {}),
            ...(binding.reviewedInstallId !== undefined ? { reviewedInstallId: binding.reviewedInstallId } : {}),
            ...(untrusted ? { executionHash: untrusted } : {}),
            ...(untrusted && serviceLogins.length ? { serviceLogins } : {}),
            hostModules: bundle.manifest.host?.length ?? 0,
            clientPanels: bundle.manifest.panels?.length ?? 0,
            ...(contextPanels ? { contextPanels } : {}),
            ...(widens ? { apps, capabilitiesHash } : {}),
            ...(adoptsData ? { adoptsData } : {}),
            ...(wiring?.items.length ? { wiring: { items: wiring.items, hash: wiring.hash } } : {}),
          })
        : undefined
    if (apps.length)
      await options.appTrust?.(caller, {
        id,
        revision,
        capabilitiesHash,
        operation,
        trust: widens ? 'confirmed' : 'capabilities-approved',
        ...(widens && stepup ? { stepup } : {}),
      })
    return {
      approve: widens ? set : undefined,
      capabilitiesHash,
      adoptsData,
      wiring,
    }
  }
  /**
   * Inside the serial section, after the confirmation: the plan read again must be the one confirmed; a widening one is
   * on record before anything is wired, and records a session uses are not taken away from it.
   */
  async function wiringFor(caller: Caller, id: string, bundle: PluginPackageBundle, confirmed: WiringPlan | undefined) {
    const fresh = options.wiring?.plan(id, bundle.manifest)
    assertSamePlan(confirmed, fresh)
    if (fresh?.narrows || fresh?.widens || fresh?.remounts) await options.wiring!.assertIdle(id, fresh.wiring)
    if (fresh?.widens) await options.wiring!.audit(caller, id, fresh)
    return fresh?.wiring
  }
  /** After a change was published: the plugin's records follow it. Withdrawing is never held up by its audit. */
  async function settleWiring(res: ServerResponse, id: string): Promise<void> {
    if (!options.wiring) return
    const { audited } = await options.wiring.settle(id)
    if (!audited && !res.headersSent) res.setHeader('x-latch-audit', 'failed')
  }
  /** Swaps the registered package for the snapshot `state` holds; a failure leaves the previous one mounted. */
  const activate =
    (id: string, actor: PluginAssetActor): PluginAssetEffect =>
    async (state, commit) => {
      const record = state.packages.find(item => item.id === id)!
      // A disabled installation has no active generation. Publishing the new snapshot must never execute it.
      if (!record.enabled) {
        actor.authorize()
        await commit()
        return
      }
      await options.unmount(id)
      actor.authorize()
      try {
        await registry.replace(
          installedAssetPlugin(assets, record),
          async () => {
            actor.authorize()
            await commit()
          },
          { revision: record.appliedRevision },
        )
        installedIds.add(id)
        options.settingsDeclared?.(id)
      } catch (cause) {
        await options.mount(id)
        if (cause instanceof AppError) throw cause
        throw new AppError(502, 'plugin-package-activation-failed', '插件未能应用，旧版和草稿已保留。请检查模块声明与本地依赖。')
      }
      await options.mount(id)
    }
  const readPostPaths = new Set([
    '/link/api/plugin-packages/review',
    '/link/api/plugin-packages/catalog/check',
    '/link/api/plugin-packages/catalog/preview',
    '/link/api/plugin-packages/npm/preview',
  ])
  const readPool = { active: 0, devices: new Map<string, number>(), maxTotal: 16, maxPerDevice: 8 }
  const writePool = { active: 0, devices: new Map<string, number>(), maxTotal: 4, maxPerDevice: 2 }
  return {
    /**
     * What the official catalog lists, for any device that may view this Host: the snapshot this Host verified last, and
     * nothing about what is installed here. It reads memory only; asking GitHub stays with `catalog/check`.
     */
    async officialListing(): Promise<PluginCatalogList> {
      await officialCatalog.ready()
      return {
        plugins: officialCatalog.list().map(({ checked, listing }) => {
          const { id, name, version } = checked.bundle.manifest
          return { id, name, version, listing }
        }),
      }
    },
    /**
     * 开发中: after a turn of a draft's source session, the draft is imported and built again when `latch-app/` changed,
     * as the device that turned it on. A failed build keeps the last good preview; nothing is applied.
     */
    async devTurn(sessionId: string): Promise<void> {
      if (!options.readDraft || !options.builds) return
      let records: PluginAssetRecord[]
      try {
        records = assets.list().filter(record => record.source?.sessionId === sessionId && record.source.dev && record.source.devDevice)
      } catch {
        return
      }
      for (const record of records) {
        const actor = options.automatedActor?.(record.source!.devDevice!)
        if (!actor) {
          // The device that turned it on can no longer act here (expired, removed, no longer this Mac's admin): it stops.
          await assets.stopDev(record.source!.devDevice!).catch(() => undefined)
          options.changed()
          continue
        }
        try {
          const draft = await options.readDraft(sessionId, 'app')
          const checked = checkedPluginBundle(draft.bundle)
          if (checked.bundle.manifest.id !== record.id) {
            options.buildFailed?.(
              record.id,
              (record.bundle.manifest.apps ?? []).map(app => app.id),
              '草稿的 id 变了，开发中的自动构建已跳过。',
            )
            continue
          }
          let revision = record.revision
          if (checked.revision !== record.revision) {
            const result = await options.serial(actor, () => assets.importDraft(draft.bundle, sessionId, randomUUID(), actor))
            revision = result.record?.revision ?? revision
            options.changed()
          } else if (await options.builds.latest(record.id, revision)) continue
          await buildRevision(actor, record.id, revision)
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (cause instanceof AppError && cause.status < 500)
            options.buildFailed?.(
              record.id,
              (record.bundle.manifest.apps ?? []).map(app => app.id),
              `草稿没有导入：${message}`,
            )
          options.log?.(`插件 ${record.id} 的开发中自动构建没有完成：${message}`)
        }
      }
    },
    async handle(req: IncomingMessage, res: ServerResponse, caller: Caller, path: string, method: string): Promise<boolean> {
      if (path !== '/link/api/plugin-packages' && !path.startsWith('/link/api/plugin-packages/')) return false
      const actor = options.authorize(caller)
      const deviceId = actorPrincipalId(actor)
      const pool = method === 'GET' || method === 'HEAD' || (method === 'POST' && readPostPaths.has(path)) ? readPool : writePool
      const count = pool.devices.get(deviceId) ?? 0
      if (pool.active >= pool.maxTotal || count >= pool.maxPerDevice)
        throw new AppError(429, 'plugin-package-busy', '同时处理的插件请求过多，请稍后再试。')
      pool.active++
      pool.devices.set(deviceId, count + 1)
      try {
        // Summaries compare each record with the catalog: the kept snapshot is in memory before any of them is built.
        await officialCatalog.ready()
        /** `pages`: the plugin whose applied pages this changed (SSE `app.updated`). */
        const reply = async (result: PluginAssetMutation, status = 200, pages?: string) => {
          if (result.adoptOwner && result.record) {
            actor.authorize()
            try {
              await options.adoptData?.({ id: result.record.id, owner: result.adoptOwner })
            } catch {
              throw new AppError(503, 'plugin-package-write-unknown', '插件保存的数据尚未接好，请重试同一次修改。')
            }
          }
          const body = result.record
            ? {
                package: await detail(actor, result.record),
                ...(result.importedRevision ? { importedRevision: result.importedRevision } : {}),
              }
            : { removed: true }
          actor.authorize()
          if (!result.audited) res.setHeader('x-latch-audit', 'failed')
          options.changed()
          if (pages !== undefined) options.pagesChanged?.(pages)
          json(res, body, status)
        }
        if (
          await handleExternal(req, res, actor, path, method, reply, (...source) =>
            options.external.authorizeGit(req, caller, actor, ...source),
          )
        )
          return true
        if (method === 'POST' && path === '/link/api/plugin-packages/review') {
          const { bundle } = z.strictObject({ bundle: z.unknown() }).parse(await jsonBody(req, PLUGIN_PACKAGE_BYTES + 65536))
          const result = await review(actor, checkedPluginBundle(bundle), { kind: 'local' })
          actor.authorize()
          json(res, { review: result })
          return true
        }
        const catalogRoute = /^\/link\/api\/plugin-packages\/catalog\/(check|preview|stage)$/u.exec(path)
        if (catalogRoute) {
          if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
          const cli = options.isCliAdmin?.(caller) === true
          if (catalogRoute[1] === 'check') {
            const body = await jsonBody(req)
            if (cli && body && typeof body === 'object' && 'offlineCatalog' in body) {
              const { offlineCatalog } = forwardedIndexSchema.parse(body)
              actor.authorize()
              json(res, forwarded.check(offlineCatalog, assets.descriptors()))
              return true
            }
            const { force } = catalogCheckSchema.parse(body)
            const { releases, failure } = await whileConnected(
              res,
              officialCatalog.checkAll(() => actor.authorize(), force),
            )
            actor.authorize()
            const installed = new Map(assets.descriptors().map(record => [record.id, record]))
            json(res, {
              ...(failure ? { failure: { status: failure.status, code: failure.code } } : {}),
              plugins: releases.map(({ checked, commit, listing }) => {
                const { id, name, version } = checked.bundle.manifest
                const record = installed.get(id)
                return {
                  id,
                  name,
                  version,
                  revision: checked.revision,
                  commit,
                  ...(record ? { updateStatus: catalogUpdate(checked, record) } : {}),
                  listing,
                }
              }),
            } satisfies PluginCatalogCheckResult)
            return true
          }
          if (catalogRoute[1] === 'preview') {
            const input: z.infer<typeof forwardedPreviewSchema> = cli
              ? forwardedPreviewSchema.parse(await jsonBody(req, PLUGIN_PACKAGE_BYTES + 65536))
              : catalogPreviewSchema.parse(await jsonBody(req))
            const { pluginId } = input
            const fromDesktop = input.offlineCatalog ? forwarded.release(pluginId, input.offlineCatalog) : undefined
            // A Host that has no catalog yet reads it once for the person asking, as their own check would.
            if (!fromDesktop && !officialCatalog.list().length) {
              const { failure } = await whileConnected(
                res,
                officialCatalog.checkAll(() => actor.authorize()),
              )
              actor.authorize()
              if (failure) throw failure
            }
            const release = fromDesktop ?? officialCatalog.get(pluginId)
            if (!release) throw new AppError(404, 'plugin-catalog-not-found', '官方目录没有这个插件。')
            const { checked, commit } = release
            const record = assets.has(pluginId) ? assets.get(pluginId) : undefined
            if (!record) namespace(pluginId)
            const descriptor = record ? describePluginAsset(record) : undefined
            const status = descriptor ? catalogUpdate(checked, descriptor) : undefined
            const version = checked.bundle.manifest.version
            const result = await review(actor, checked, { kind: 'catalog', version, commit }, record)
            actor.authorize()
            json(res, {
              bundle: checked.bundle,
              review: result,
              ...(descriptor
                ? {
                    installed: marketplaceInstalled(descriptor, descriptor.catalog),
                    updateStatus: status,
                    updateAvailable: status === 'available',
                  }
                : {}),
            } satisfies PluginCatalogPreview)
            return true
          }
          const input: z.infer<typeof forwardedStageSchema> = cli
            ? forwardedStageSchema.parse(await jsonBody(req, PLUGIN_PACKAGE_BYTES + 65536))
            : catalogStageSchema.parse(await jsonBody(req))
          await options.serial(actor, async () => {
            const previous = await assets.replayCatalog(input, actor)
            if (previous) return reply(previous, 201)
            namespace(input.pluginId)
            const release = input.offlineCatalog
              ? forwarded.release(input.pluginId, input.offlineCatalog, input.revision)
              : officialCatalog.at(input.pluginId, input.revision)
            if (!release) {
              if (officialCatalog.list().length && !officialCatalog.get(input.pluginId))
                throw new AppError(404, 'plugin-catalog-not-found', '官方目录没有这个插件。')
              throw new AppError(409, 'plugin-package-changed', '官方插件内容已变化，请重新预览。')
            }
            await reply(await assets.stageCatalog(input, release.checked, actor, release.commit), 201)
          })
          return true
        }
        const npmRoute = /^\/link\/api\/plugin-packages\/npm\/(registry|preview|stage)$/u.exec(path)
        if (npmRoute) {
          const { npm } = options
          const suffix = npmRoute[1]
          if (suffix === 'registry') {
            if (method === 'PUT') {
              const input = npmRegistryUpdateSchema.parse(await jsonBody(req))
              actor.authorize()
              const result = await npm.configure(req, caller, actor, {
                ...input,
                registry: input.registry === null ? null : npmRegistryUrl(input.registry),
              })
              if (!result.audited) res.setHeader('x-latch-audit', 'failed')
            } else if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
            actor.authorize()
            json(res, npm.settings())
            return true
          }
          if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
          const guard = (address: string) => {
            const revision = npm.settings().revision
            return () => {
              actor.authorize()
              const current = npm.settings()
              if (!pluginNpmRegistryAvailable(current, address) || current.revision !== revision) throw npmRegistryChanged()
            }
          }
          if (suffix === 'preview') {
            const input = npmPreviewSchema.parse(await jsonBody(req))
            const settings = npm.settings()
            const address = input.registry ?? defaultPluginNpmRegistry(settings)
            if (!address || (settings.registry === null && !pluginNpmRegistryAvailable(settings, address)))
              throw new AppError(409, 'plugin-npm-registry-unconfigured', '请先在这台电脑上启用 npm 仓库。')
            const source = { registry: address, name: input.name }
            if (input.pluginId) requireNpmOrigin(assets.get(input.pluginId), source)
            const check = guard(address)
            const checked = await readNpmPlugin(npm.fetch, { registry: address, ...input }, check)
            const { release, revision, bundle } = checked
            const id = bundle.manifest.id
            const installedId =
              input.pluginId ?? assets.descriptors().find(record => matchesNpmOrigin(record, source) || record.id === id)?.id
            const installed = installedId ? assets.get(installedId) : undefined
            if (input.pluginId && (id !== input.pluginId || !matchesNpmOrigin(installed!, source)))
              throw new AppError(409, 'plugin-npm-source-mismatch', 'npm 新版本的插件标识或仓库与已下载版本不同。')
            if (!installed) namespace(id)
            const same = installed !== undefined && installed.id === id && matchesNpmOrigin(installed, source)
            const viewed = await review(actor, checked, { kind: 'npm', ...release }, installed)
            check()
            json(res, {
              release,
              revision,
              bundle,
              review: viewed,
              ...(installed
                ? {
                    installed: marketplaceInstalled(describePluginAsset(installed), installed.npm),
                    updateAvailable: same && npmUpdateIsNewer(release, installed.npm!, installed.appliedBundle?.manifest.version),
                  }
                : {}),
            } satisfies PluginNpmPreview)
            return true
          }
          const input = npmStageSchema.parse(await jsonBody(req))
          const replay = () => assets.replayNpm(input, actor)
          const previous = await options.serial(actor, replay)
          if (previous) {
            await reply(previous, 201)
            return true
          }
          const check = guard(input.release.registry)
          check()
          assets.checkNpmStage(input)
          const downloaded = await readNpmPlugin(npm.fetch, input.release, check, input.release.integrity)
          const result = await options.serial(actor, async () => {
            const completed = await replay()
            if (completed) return completed
            check()
            namespace(downloaded.bundle.manifest.id)
            return assets.stageNpm(input, downloaded, actor)
          })
          await reply(result, 201)
          return true
        }
        if (path === '/link/api/plugin-packages') {
          if (method === 'GET') {
            const records = assets.list()
            const packages = await Promise.all(records.map(record => described(actor, record)))
            actor.authorize()
            json(res, { packages })
            return true
          }
          if (method === 'POST') {
            const input = createSchema.parse(await jsonBody(req, PLUGIN_PACKAGE_BYTES + 65536))
            actor.authorize()
            await options.serial(actor, async () => {
              namespace(checkedPluginBundle(input.bundle).bundle.manifest.id)
              const result = await assets.save(input.bundle, input.requestId, actor)
              await reply(result, 201)
            })
            return true
          }
          throw new AppError(404, 'not-found', '接口不存在。')
        }
        if (path === '/link/api/plugin-packages/import') {
          if (method !== 'POST' || !options.readDraft) throw new AppError(404, 'not-found', '接口不存在。')
          const input = importSchema.parse(await jsonBody(req))
          const replay = () => assets.replayImport(input.sessionId, input.kind, input.requestId, actor)
          const previous = await options.serial(actor, replay)
          if (previous) {
            await reply(previous, 201)
            return true
          }
          actor.authorize()
          const draft = await options.readDraft(input.sessionId, input.kind)
          actor.authorize()
          const imported = checkedPluginBundle(draft.bundle).bundle.manifest.id
          await options.serial(actor, async () => {
            // An overlapping retry may have captured the first snapshot while this request was reading.
            const completed = await replay()
            if (completed) return reply(completed, 201)
            namespace(imported)
            await reply(await assets.importDraft(draft.bundle, input.sessionId, input.requestId, actor, input.kind), 201)
          })
          return true
        }
        if (path === '/link/api/plugin-packages/session-draft') {
          if (method !== 'GET' || !options.draftKinds) throw new AppError(404, 'not-found', '接口不存在。')
          const sessionId = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('sessionId') ?? ''
          if (!sessionId || sessionId.length > 256) throw new AppError(400, 'invalid-input', '缺少会话。')
          const kinds = await options.draftKinds(sessionId)
          const owners = assets.list().filter(record => record.source?.sessionId === sessionId)
          const kind = kinds[0] ?? 'app'
          const pluginIds: Partial<Record<DraftKind, string>> = {}
          for (const item of kinds) {
            const matching = owners.filter(record => (record.source?.kind ?? 'app') === item)
            if (matching.length === 1) pluginIds[item] = matching[0].id
          }
          actor.authorize()
          json(res, {
            present: kinds.length > 0,
            ...(pluginIds[kind] ? { pluginId: pluginIds[kind] } : {}),
            ...(kinds.includes('plugin') ? { kinds, kind, pluginIds } : {}),
          })
          return true
        }
        const bundleMatch = /^\/link\/api\/plugin-packages\/([^/]+)\/builds\/([a-f0-9]{64})\.js$/u.exec(path)
        if (bundleMatch) {
          if ((method !== 'GET' && method !== 'HEAD') || !options.builds) throw new AppError(404, 'not-found', '接口不存在。')
          // As a page's module: only the shell's own fetch takes the bytes, never a script, frame or navigation.
          const dest = req.headers['sec-fetch-dest']
          if (dest !== undefined && dest !== 'empty') throw new AppError(403, 'app-module-refused', '页面代码只交给页面框。')
          const plugin = safeDecode(bundleMatch[1]!)
          if (!/^[A-Za-z0-9_-]{1,64}$/u.test(plugin) || !assets.has(plugin))
            throw new AppError(404, 'plugin-package-not-found', '找不到这个自定义插件。')
          const bytes = await options.builds.bundle(plugin, bundleMatch[2]!)
          if (!bytes) throw new AppError(404, 'app-module-not-found', '这个构建已不可用，请重新构建。')
          actor.authorize()
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'x-content-type-options': 'nosniff',
            'content-length': String(bytes.length),
            'cache-control': 'no-store',
          })
          res.end(method === 'HEAD' ? undefined : bytes)
          return true
        }
        const match = /^\/link\/api\/plugin-packages\/([^/]+)(?:\/(apply|export|enabled|rollback|build|dev|review))?$/u.exec(path)
        if (!match) throw new AppError(404, 'not-found', '接口不存在。')
        const id = safeDecode(match[1]!),
          action = match[2]
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) throw new AppError(400, 'plugin-package-id', '插件标识无效。')
        if (method === 'GET' && action === undefined) {
          const record = assets.get(id)
          const body = { package: await detail(actor, record) }
          actor.authorize()
          json(res, body)
          return true
        }
        if (method === 'GET' && action === 'review') {
          const query = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
          const { operation, revision } = reviewQuerySchema.parse({ operation: query.get('operation'), revision: query.get('revision') })
          const record = assets.get(id)
          const bundle =
            operation === 'apply' && record.revision === revision
              ? record.bundle
              : operation === 'enable' && record.appliedRevision === revision
                ? record.appliedBundle
                : operation === 'rollback'
                  ? record.history?.find(item => item.revision === revision)?.bundle
                  : undefined
          if (!bundle) throw new AppError(409, 'plugin-package-changed', '这个待审阅版本已变化，请刷新插件。')
          const result = await review(
            actor,
            checkedPluginBundle(bundle),
            pluginReviewSource(record, revision, operation === 'apply'),
            record,
            operation === 'enable',
          )
          actor.authorize()
          json(res, { review: result })
          return true
        }
        if (method === 'GET' && action === 'build') {
          if (!options.builds) throw new AppError(404, 'not-found', '接口不存在。')
          const revision = hash.safeParse(new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('revision'))
          if (!revision.success) throw new AppError(400, 'invalid-input', '缺少版本。')
          if (!assets.has(id)) throw new AppError(404, 'plugin-package-not-found', '找不到这个自定义插件。')
          const build = await options.builds.latest(id, revision.data)
          if (!build) throw new AppError(404, 'plugin-build-not-found', '这个版本还没有构建。')
          actor.authorize()
          json(res, { build })
          return true
        }
        if (method === 'POST' && action === 'build') {
          const input = revisionSchema.parse(await jsonBody(req))
          actor.authorize()
          const key = `${deviceId}\n${input.requestId}`
          const known = buildRequests.get(key)
          const audit = { failed: false }
          const pending = known ?? buildRevision(actor, id, input.revision, audit)
          if (!known) {
            buildRequests.set(key, pending)
            if (buildRequests.size > 256) buildRequests.delete(buildRequests.keys().next().value!)
            pending.catch(() => buildRequests.delete(key))
          }
          const build = await pending
          actor.authorize()
          if (audit.failed) res.setHeader('x-latch-audit', 'failed')
          json(res, { build })
          return true
        }
        if (method === 'POST' && action === 'dev') {
          const input = devSchema.parse(await jsonBody(req))
          actor.authorize()
          await options.serial(actor, async () => reply(await assets.setDev(id, input.dev, input.requestId, actor)))
          return true
        }
        if (method === 'GET' && action === 'export') {
          const record = assets.get(id)
          actor.authorize()
          res.setHeader('content-disposition', `attachment; filename="${id}.latch-plugin.json"`)
          json(res, { bundle: record.bundle })
          return true
        }
        if (method === 'PUT' && action === undefined) {
          const input = saveSchema.parse(await jsonBody(req, PLUGIN_PACKAGE_BYTES + 65536))
          actor.authorize()
          if (
            typeof input.bundle !== 'object'
            || !input.bundle
            || !('manifest' in input.bundle)
            || typeof input.bundle.manifest !== 'object'
            || !input.bundle.manifest
            || !('id' in input.bundle.manifest)
            || input.bundle.manifest.id !== id
          )
            throw new AppError(400, 'plugin-package-id', '插件标识与编辑目标不一致。')
          await options.serial(actor, async () => reply(await assets.save(input.bundle, input.requestId, actor, input.baseRevision)))
          return true
        }
        if (method === 'POST' && action === 'apply') {
          const input = (options.isCliAdmin?.(caller) ? cliApplySchema : applySchema).parse(await jsonBody(req))
          actor.authorize()
          const handled = await options.serial(actor, async () => {
            const replay = assets.replay(id, 'apply', input.requestId, pluginApplyPayload(input.revision, input), actor)
            if (!replay) return false
            await reply(replay, 200, id)
            return true
          })
          if (handled) return true
          namespace(id)
          const candidate = assets.candidate(id, input.revision, input.requestId, actor)
          assets.checkReview(id, input)
          await requireBuild(id, input.revision, candidate.bundle)
          const trust = await trustFor(
            req,
            caller,
            id,
            input.revision,
            candidate.bundle,
            candidate,
            candidate.executionHash,
            'apply',
            input,
            assets.pendingAdoption(id, input.revision, input.requestId, actor),
          )
          actor.authorize()
          await options.serial(actor, async () => {
            const completed = assets.replay(id, 'apply', input.requestId, pluginApplyPayload(input.revision, input), actor)
            if (completed) return reply(completed, 200, id)
            const fresh = assets.candidate(id, input.revision, input.requestId, actor)
            assets.checkReview(id, input)
            if (fresh.executionHash !== candidate.executionHash || installIdOf(fresh) !== installIdOf(candidate))
              throw new AppError(409, 'plugin-package-changed', '插件可执行内容已变化，请重新检查。')
            if (fresh.executionHash) await assets.trust(id, fresh.executionHash, pluginTrustRequestId(input.requestId), actor)
            const wiring = await wiringFor(caller, id, fresh.bundle, trust.wiring)
            const result = await assets.apply(
              id,
              input.revision,
              input.requestId,
              actor,
              activate(id, actor),
              trust.approve,
              input,
              trust.adoptsData,
              wiring,
            )
            await settleWiring(res, id)
            await reply(result, 200, id)
          })
          return true
        }
        if (method === 'POST' && action === 'rollback') {
          const input = applySchema.parse(await jsonBody(req))
          actor.authorize()
          const handled = await options.serial(actor, async () => {
            const replay = assets.replay(id, 'rollback', input.requestId, pluginApplyPayload(input.revision, input), actor)
            if (!replay) return false
            await reply(replay, 200, id)
            return true
          })
          if (handled) return true
          namespace(id)
          const { bundle, record } = assets.rollbackCandidate(id, input.revision, input.requestId, actor)
          assets.checkReview(id, input)
          await requireBuild(id, input.revision, bundle)
          // Earlier snapshots were trusted when they were applied; only their pages' capabilities are compared again.
          const trust = await trustFor(
            req,
            caller,
            id,
            input.revision,
            bundle,
            record,
            undefined,
            'rollback',
            input,
            assets.pendingAdoption(id, input.revision, input.requestId, actor),
          )
          actor.authorize()
          await options.serial(actor, async () => {
            const completed = assets.replay(id, 'rollback', input.requestId, pluginApplyPayload(input.revision, input), actor)
            if (completed) return reply(completed, 200, id)
            const fresh = assets.rollbackCandidate(id, input.revision, input.requestId, actor)
            assets.checkReview(id, input)
            if (installIdOf(fresh.record) !== installIdOf(record))
              throw new AppError(409, 'plugin-package-changed', '插件安装记录已变化，请重新审阅。')
            const wiring = await wiringFor(caller, id, fresh.bundle, trust.wiring)
            const result = await assets.rollback(
              id,
              input.revision,
              input.requestId,
              actor,
              activate(id, actor),
              trust.approve,
              input,
              trust.adoptsData,
              wiring,
            )
            await settleWiring(res, id)
            await reply(result, 200, id)
          })
          return true
        }
        if (method === 'POST' && action === 'enabled') {
          const input = enabledSchema.parse(await jsonBody(req))
          if (input.enabled) await options.beforeEnable?.(caller)
          actor.authorize()
          await options.serial(actor, async () => {
            if (input.enabled) {
              const replay = assets.replay(id, 'enable', input.requestId, pluginEnablePayload(true, input), actor)
              if (replay) return reply(replay, 200, id)
              assets.checkReview(id, input)
            }
            const result = await assets.setEnabled(
              id,
              input.enabled,
              input.requestId,
              actor,
              async (state, commit) => {
                if (input.enabled) namespace(id)
                // What it wired becomes unavailable with it: not while a session uses it.
                else await options.wiring?.assertIdle(id)
                if (installedIds.has(id)) await options.unmount(id)
                actor.authorize()
                if (input.enabled) {
                  try {
                    await registry.replace(
                      installedAssetPlugin(
                        assets,
                        state.packages.find(record => record.id === id)!,
                      ),
                      async () => {
                        actor.authorize()
                        await commit()
                      },
                      { revision: state.packages.find(record => record.id === id)!.appliedRevision },
                    )
                    installedIds.add(id)
                    options.settingsDeclared?.(id)
                  } catch (cause) {
                    await options.mount(id)
                    throw cause
                  }
                  await options.mount(id)
                } else {
                  if (installedIds.has(id) && registry.state(id)) registry.retire(id)
                  await commit()
                }
              },
              input,
            )
            await settleWiring(res, id)
            await reply(result, 200, id)
          })
          await options.held?.release(id).catch(() => undefined)
          return true
        }
        if (method === 'DELETE' && action === undefined) {
          const input = deleteSchema.parse(await jsonBody(req))
          actor.authorize()
          await options.serial(actor, async () => {
            const installId = assets.publishedInstallation(id)?.owner
            const result = await assets.remove(
              id,
              input.baseRevision,
              input.requestId,
              actor,
              async (_state, commit) => {
                await options.wiring?.assertIdle(id)
                if (installedIds.has(id)) await options.unmount(id)
                actor.authorize()
                if (installedIds.has(id) && registry.state(id)) registry.retire(id, true)
                installedIds.delete(id)
                await commit()
              },
              input,
            )
            // Returning a past deletion receipt must not touch a newer installation under the same ID.
            if (result.replay && result.record) {
              actor.authorize()
              json(res, { removed: true })
              return
            }
            // Kept by default: a plugin installed again under the same ID finds its data.
            if (options.removeData && !(await options.removeData(caller, id, input.deleteData === true)).audited)
              res.setHeader('x-latch-audit', 'failed')
            await options.builds?.remove(id).catch(() => undefined)
            if (installId !== undefined && !assets.has(id)) await options.removeSettings?.(id, installId)
            await settleWiring(res, id)
            await options.held?.release(id).catch(() => undefined)
            await reply(result, 200, id)
          })
          return true
        }
        throw new AppError(404, 'not-found', '接口不存在。')
      } finally {
        pool.active--
        const remaining = pool.devices.get(deviceId)! - 1
        if (remaining === 0) pool.devices.delete(deviceId)
        else pool.devices.set(deviceId, remaining)
      }
    },
  }
}
