import type { PluginCatalogListing } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { compareReleaseVersions } from './npm-source.ts'
import { bundledPluginIds, catalogUpdateError, getBundledPlugin, requireBundledPlugin } from './plugin-catalog.ts'
import type { ExternalReaderOptions } from './plugin-external-files.ts'
import { readOfficialCatalog } from './plugin-external-reader.ts'
import { officialArchiveFiles } from './plugin-official-archive.ts'
import { getOfficialArchive, resolveOfficialMain } from './plugin-official-source.ts'

const freshFor = 5 * 60 * 1000
/** After a failed read, an automatic check answers with that failure for this long instead of asking GitHub again. */
const retryAfter = 60 * 1000

interface Release {
  checked: ReturnType<typeof requireBundledPlugin>
  commit?: string
  listing?: PluginCatalogListing
}

/** The catalog this Host goes by now, and why the read that was asked for did not replace it. */
export interface OfficialCatalogCheck {
  releases: Release[]
  failure?: AppError
}

type Outcome = { kind: 'ok' } | { kind: 'failed'; error: AppError } | { kind: 'denied'; error: unknown }

/** Each Host keeps one complete, verified snapshot. Existing assets and their approvals live in PluginAssets. */
export function createOfficialCatalog(reader: Omit<ExternalReaderOptions, 'check'>) {
  let releases = new Map<string, Release>()
  let head: string | undefined
  let checkedAt = -Infinity
  let failed: { error: AppError; at: number } | undefined
  let pending: Promise<Outcome> | undefined

  function get(id: string): Release | undefined {
    const cached = releases.get(id)
    if (cached) return cached
    const bundled = getBundledPlugin(id)
    return bundled ? { checked: bundled } : undefined
  }

  /** The last verified snapshot, or the bundled copies before the first one: what `get` answers from. */
  function list(): Release[] {
    return releases.size ? Array.from(releases.values()) : bundledPluginIds().map(id => ({ checked: requireBundledPlugin(id) }))
  }

  async function refresh(authorize: () => void) {
    const options = { ...reader, check: authorize, signal: AbortSignal.timeout(25_000) }
    const commit = await resolveOfficialMain(options)
    if (head !== commit) {
      const files = await officialArchiveFiles(commit, await getOfficialArchive(commit, options), options)
      const required = new Set(bundledPluginIds())
      const next = new Map<string, Release>()
      for (const { checked, listing } of await readOfficialCatalog(files, required)) {
        const { id, version } = checked.bundle.manifest
        const bundled = getBundledPlugin(id)
        const precedence = bundled ? compareReleaseVersions(version, bundled.bundle.manifest.version) : 1
        if (bundled && precedence === 0 && checked.revision !== bundled.revision) throw catalogUpdateError('same-version-changed')
        const previous = releases.get(id)
        if (previous?.commit) {
          const change = compareReleaseVersions(version, previous.checked.bundle.manifest.version)
          if (change === -1) throw catalogUpdateError('older')
          if (change === 0 && checked.revision !== previous.checked.revision) throw catalogUpdateError('same-version-changed')
        }
        next.set(id, bundled && precedence === -1 ? { checked: bundled } : { checked, commit, ...(listing ? { listing } : {}) })
      }
      authorize()
      releases = next
      head = commit
    }
    authorize()
    checkedAt = performance.now()
  }

  /** One read of GitHub under the permission of whoever started it. A refusal of that permission is theirs alone. */
  async function attempt(authorize: () => void): Promise<Outcome> {
    let denied: { error: unknown } | undefined
    try {
      await refresh(() => {
        try {
          authorize()
        } catch (error) {
          denied ??= { error }
          throw error
        }
      })
      failed = undefined
      return { kind: 'ok' }
    } catch (error) {
      if (denied) return { kind: 'denied', error: denied.error }
      // Anything that is not an answer about GitHub or the catalog's content is a fault here, not a failed check.
      if (!(error instanceof AppError)) throw error
      failed = { error, at: performance.now() }
      return { kind: 'failed', error }
    }
  }

  /** Callers that arrive together share one read. */
  async function read(authorize: () => void): Promise<AppError | undefined> {
    for (;;) {
      const started = pending === undefined
      const running = (pending ??= attempt(authorize).finally(() => {
        pending = undefined
      }))
      const outcome = await running
      if (outcome.kind === 'ok') return undefined
      if (outcome.kind === 'failed') return outcome.error
      if (started) throw outcome.error
      // The caller who started that read lost its permission. This one reads again under its own.
    }
  }

  return {
    get,
    at(id: string, revision: string): Release | undefined {
      const release = get(id)
      return release?.checked.revision === revision ? release : undefined
    },
    /**
     * Never loses the catalog: when GitHub or the catalog's content fails, the answer is the catalog still in use with
     * that failure. Only a caller's own lost permission, or a fault in this Host, throws.
     */
    async checkAll(authorize: () => void, force = false): Promise<OfficialCatalogCheck> {
      authorize()
      const now = performance.now()
      // A person's own 「检查更新」 always asks GitHub. An automatic check does not repeat a read that has just failed.
      if (!force && failed && now - failed.at < retryAfter) return { releases: list(), failure: failed.error }
      // A failure that no read has cleared still stands: the snapshot verified before it is not an answer to it.
      if (force || failed || now - checkedAt >= freshFor) {
        const failure = await read(authorize)
        authorize()
        if (failure) return { releases: list(), failure }
      }
      authorize()
      return { releases: list() }
    },
  }
}
