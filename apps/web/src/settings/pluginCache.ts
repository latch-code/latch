import type {
  AppSnapshot,
  PluginCatalogCheckResult,
  PluginCatalogListEntry,
  PluginCatalogPreview,
  PluginInfo,
  PluginPackageDetail,
  PluginPackageSummary,
} from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'
import type { DeviceAccess } from '../core/permissions.ts'

/**
 * In-memory, audience-scoped read cache for plugin lists, package summaries, package details, the official catalog as the
 * Host listed and last checked it, and the catalog previews opened or pointed at.
 *
 * Keeps transitions between the marketplace, installed grid and plugin detail pages instant (0 ms first paint via
 * stale-while-revalidate) while deduplicating concurrent requests and isolating every Host / device / permission scope.
 * Lives only in process memory; switching Host, device or scope discards earlier entries immediately.
 */

const MAX_DETAILS = 24
const MAX_PREVIEWS = 16

/** The last answer to a check of the official catalog: what the Host goes by, and why a read of GitHub did not happen. */
export interface CatalogCheckMemo {
  result?: PluginCatalogCheckResult
  failed: boolean
  failure?: 'connection' | { status: number; code: string }
  /** `performance.now()` when the answer arrived. */
  at: number
}

/** The official catalog as the Host last listed it, for a device that may view it. */
export interface CatalogListMemo {
  plugins: PluginCatalogListEntry[]
  /** `performance.now()` when the answer arrived. */
  at: number
}

interface AudienceStore {
  packages?: PluginPackageSummary[]
  plugins?: PluginInfo[]
  details: Map<string, PluginPackageDetail>
  inFlightPackages?: Promise<PluginPackageSummary[]>
  inFlightPlugins?: Promise<PluginInfo[]>
  inFlightDetails: Map<string, { key: string; request: Promise<PluginPackageDetail> }>
  catalogCheck?: CatalogCheckMemo
  catalogList?: CatalogListMemo
  previews: Map<string, PluginCatalogPreview>
  inFlightPreviews: Map<string, Promise<PluginCatalogPreview>>
}

let currentAudience = ''
let store: AudienceStore = emptyStore()

function emptyStore(): AudienceStore {
  return { details: new Map(), inFlightDetails: new Map(), previews: new Map(), inFlightPreviews: new Map() }
}

function storeFor(audience: string): AudienceStore {
  if (audience !== currentAudience) {
    currentAudience = audience
    store = emptyStore()
  }
  return store
}

/** Audience key binding cached reads to one Host instance, device identity and permission scope. */
export function pluginAudienceKey(snapshot: AppSnapshot, access: DeviceAccess, remoteManaged = false): string {
  return JSON.stringify([
    snapshot.instanceId ?? '',
    snapshot.host?.hostId ?? '',
    snapshot.host?.runtime?.headless === true,
    snapshot.device.id,
    snapshot.device.status,
    snapshot.device.listener,
    snapshot.device.dataScope ?? '',
    snapshot.catalog?.features?.pluginPackages === true,
    access.local,
    access.admin,
    remoteManaged,
    [...access.scopes].toSorted(),
  ])
}

/**
 * Fingerprint of snapshot fields that change when plugins, their drafts and builds, apps, panels, skills, models or
 * Harnesses change.
 * Unrelated task streaming updates do not change this key, preventing redundant API storms during active runs.
 */
export function pluginSnapshotKey(snapshot: AppSnapshot): string {
  const apps = (snapshot.apps ?? []).map(app => `${app.pluginId}/${app.appId}:${app.revision}:${app.bundleHash ?? ''}:${app.status}`)
  const catalog = snapshot.catalog
  const panels = (catalog?.uiPanels ?? []).map(panel => `${panel.pluginId}:${panel.id}:${panel.moduleHash ?? ''}`)
  const skills = (catalog?.skills ?? []).map(skill => `${skill.pluginId}:${skill.id}`)
  const providers = (catalog?.providers ?? []).map(provider => `${provider.id}:${provider.models.length}`)
  const unusable = (catalog?.unusableProviders ?? []).map(provider => `${provider.id}:${provider.reason}`)
  const harnesses = (catalog?.harnesses ?? []).map(harness => `${harness.id}:${harness.status ?? ''}`)
  const pages = (catalog?.workspacePages ?? []).map(page => `${page.pluginId}/${page.pageId}:${page.version}`)
  return JSON.stringify([catalog?.pluginPackagesVersion, apps, panels, skills, providers, unusable, harnesses, pages])
}

export function peekPluginPackages(audience: string): PluginPackageSummary[] | undefined {
  return audience === currentAudience ? store.packages : undefined
}

export function peekPluginList(audience: string): PluginInfo[] | undefined {
  return audience === currentAudience ? store.plugins : undefined
}

export function peekPluginDetail(
  audience: string,
  id: string,
  revision?: string,
  appliedRevision?: string,
): PluginPackageDetail | undefined {
  if (audience !== currentAudience) return undefined
  const detail = store.details.get(id)
  if (!detail) return undefined
  if (revision !== undefined && detail.revision !== revision) return undefined
  if (appliedRevision !== undefined && detail.appliedRevision !== appliedRevision) return undefined
  return detail
}

function keepDetail(bucket: AudienceStore, detail: PluginPackageDetail): void {
  bucket.details.delete(detail.id)
  bucket.details.set(detail.id, detail)
  if (bucket.details.size > MAX_DETAILS) {
    const oldest = bucket.details.keys().next().value
    if (oldest !== undefined) bucket.details.delete(oldest)
  }
}

function seedPluginPackages(audience: string, packages: PluginPackageSummary[]): void {
  const bucket = storeFor(audience)
  bucket.packages = packages
  // Drop any cached detail whose saved or applied revision moved on.
  const byId = new Map(packages.map(item => [item.id, item]))
  for (const [id, detail] of bucket.details) {
    const summary = byId.get(id)
    if (!summary || summary.revision !== detail.revision || summary.appliedRevision !== detail.appliedRevision) {
      bucket.details.delete(id)
    }
  }
}

export function seedPluginList(audience: string, plugins: PluginInfo[]): void {
  storeFor(audience).plugins = plugins
}

export function seedPluginDetail(audience: string, detail: PluginPackageDetail): void {
  keepDetail(storeFor(audience), detail)
}

export function invalidatePluginCache(audience?: string, id?: string): void {
  if (audience === undefined || audience === currentAudience) {
    if (id !== undefined) {
      store.details.delete(id)
      store.inFlightDetails.delete(id)
    } else {
      store.details.clear()
      store.inFlightDetails.clear()
    }
    // A preview says what is installed here, so any change to a package makes them all doubtful. The catalog answer
    // stays: it is about the official repository, and the package list carries the fresher installation status.
    store.previews.clear()
    store.inFlightPreviews.clear()
    store.packages = undefined
    store.plugins = undefined
    store.inFlightPackages = undefined
    store.inFlightPlugins = undefined
  }
}

export function resetPluginCache(): void {
  currentAudience = ''
  store = emptyStore()
}

export async function readPluginPackages(
  api: HostApi,
  audience: string,
  options: { signal?: AbortSignal; fresh?: boolean } = {},
): Promise<PluginPackageSummary[]> {
  const bucket = storeFor(audience)
  if (!options.fresh && bucket.packages !== undefined) return bucket.packages
  if (options.fresh || !bucket.inFlightPackages) {
    const request = api<{ packages: PluginPackageSummary[] }>('plugin-packages').then(result => {
      if (bucket === store && bucket.inFlightPackages === request) seedPluginPackages(audience, result.packages)
      return result.packages
    })
    bucket.inFlightPackages = request
    void request
      .catch(() => {})
      .finally(() => {
        if (bucket.inFlightPackages === request) bucket.inFlightPackages = undefined
      })
  }
  return await withSignal(bucket.inFlightPackages, options.signal)
}

export async function readPluginList(
  api: HostApi,
  audience: string,
  options: { signal?: AbortSignal; fresh?: boolean } = {},
): Promise<PluginInfo[]> {
  const bucket = storeFor(audience)
  if (!options.fresh && bucket.plugins !== undefined) return bucket.plugins
  if (options.fresh || !bucket.inFlightPlugins) {
    const request = api<{ plugins: PluginInfo[] }>('plugins').then(result => {
      if (bucket.inFlightPlugins === request) bucket.plugins = result.plugins
      return result.plugins
    })
    bucket.inFlightPlugins = request
    void request
      .catch(() => {})
      .finally(() => {
        if (bucket.inFlightPlugins === request) bucket.inFlightPlugins = undefined
      })
  }
  return await withSignal(bucket.inFlightPlugins, options.signal)
}

export async function readPluginDetail(
  api: HostApi,
  audience: string,
  id: string,
  options: { revision?: string; appliedRevision?: string; signal?: AbortSignal; fresh?: boolean } = {},
): Promise<PluginPackageDetail> {
  const bucket = storeFor(audience)
  if (!options.fresh) {
    const cached = peekPluginDetail(audience, id, options.revision, options.appliedRevision)
    if (cached) return cached
  }
  const key = JSON.stringify([options.revision, options.appliedRevision])
  const pending = bucket.inFlightDetails.get(id)
  if (!options.fresh && pending?.key === key) return await withSignal(pending.request, options.signal)
  const request = api<{ package: PluginPackageDetail }>('plugin-packages/' + encodeURIComponent(id)).then(result => {
    if (bucket.inFlightDetails.get(id)?.request === request) keepDetail(bucket, result.package)
    return result.package
  })
  bucket.inFlightDetails.set(id, { key, request })
  void request
    .catch(() => {})
    .finally(() => {
      if (bucket.inFlightDetails.get(id)?.request === request) bucket.inFlightDetails.delete(id)
    })
  return await withSignal(request, options.signal)
}

export function peekCatalogCheck(audience: string): CatalogCheckMemo | undefined {
  return audience === currentAudience ? store.catalogCheck : undefined
}

export function seedCatalogCheck(audience: string, memo: CatalogCheckMemo): void {
  storeFor(audience).catalogCheck = memo
}

export function peekCatalogList(audience: string): CatalogListMemo | undefined {
  return audience === currentAudience ? store.catalogList : undefined
}

export function seedCatalogList(audience: string, memo: CatalogListMemo): void {
  storeFor(audience).catalogList = memo
}

export function peekCatalogPreview(audience: string, key: string): PluginCatalogPreview | undefined {
  return audience === currentAudience ? store.previews.get(key) : undefined
}

export function dropCatalogPreview(audience: string, key: string): void {
  if (audience !== currentAudience) return
  store.previews.delete(key)
  store.inFlightPreviews.delete(key)
}

/**
 * Reads one catalog preview with `load`, sharing a read already under way for the same key (a card pointed at, then
 * opened). The answer is kept unless the cache was invalidated while it was read.
 */
export async function readCatalogPreview(
  audience: string,
  key: string,
  load: () => Promise<PluginCatalogPreview>,
  signal?: AbortSignal,
): Promise<PluginCatalogPreview> {
  const bucket = storeFor(audience)
  let request = bucket.inFlightPreviews.get(key)
  if (!request) {
    const started: Promise<PluginCatalogPreview> = load().then(preview => {
      if (bucket.inFlightPreviews.get(key) === started) {
        bucket.previews.delete(key)
        bucket.previews.set(key, preview)
        if (bucket.previews.size > MAX_PREVIEWS) {
          const oldest = bucket.previews.keys().next().value
          if (oldest !== undefined) bucket.previews.delete(oldest)
        }
      }
      return preview
    })
    request = started
    bucket.inFlightPreviews.set(key, started)
    void started
      .catch(() => {})
      .finally(() => {
        if (bucket.inFlightPreviews.get(key) === started) bucket.inFlightPreviews.delete(key)
      })
  }
  return await withSignal(request, signal)
}

/** Fire-and-forget prefetch on card hover/focus so drilling into plugin detail paints at 0 ms. */
export function prefetchPluginDetail(api: HostApi, audience: string, id: string, revision?: string, appliedRevision?: string): void {
  if (peekPluginDetail(audience, id, revision, appliedRevision)) return
  void readPluginDetail(api, audience, id, {
    ...(revision !== undefined ? { revision } : {}),
    ...(appliedRevision !== undefined ? { appliedRevision } : {}),
  }).catch(() => {})
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      cause => {
        signal.removeEventListener('abort', onAbort)
        reject(cause)
      },
    )
  })
}
