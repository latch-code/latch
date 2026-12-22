import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { PluginCatalogListing } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { writeFileAtomic } from '@latch-code/core/node-kit'
import { compareReleaseVersions } from './npm-source.ts'
import { catalogUpdateError } from './plugin-catalog.ts'
import type { ExternalPluginFiles, ExternalReaderOptions } from './plugin-external-files.ts'
import { readOfficialCatalog } from './plugin-external-reader.ts'
import { keptArchiveFiles, officialArchiveFiles } from './plugin-official-archive.ts'
import { ARCHIVE_BYTES, getOfficialArchive, resolveOfficialMain } from './plugin-official-source.ts'
import type { checkedPluginBundle } from './plugin-package-bundle.ts'

const freshFor = 5 * 60 * 1000
/** After a failed read, an automatic check answers with that failure for this long instead of asking GitHub again. */
const retryAfter = 60 * 1000

interface Release {
  checked: ReturnType<typeof checkedPluginBundle>
  commit: string
  listing: PluginCatalogListing
}

/** The catalog this Host goes by now, and why the read that was asked for did not replace it. */
export interface OfficialCatalogCheck {
  releases: Release[]
  failure?: AppError
}

export interface OfficialCatalogStore {
  /** Where the last verified archive is kept, inside a directory only this account can reach. */
  file: string
  log?(text: string): void
}

type Outcome = { kind: 'ok' } | { kind: 'failed'; error: AppError } | { kind: 'denied'; error: unknown }

/** The archive as it was kept: this account's own regular file, within the size a download may have. */
async function keptArchive(file: string): Promise<Buffer | undefined> {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined)
  if (!fd) return undefined
  try {
    const info = await fd.stat()
    const uid = process.getuid?.()
    if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077 || info.size > ARCHIVE_BYTES || (uid !== undefined && info.uid !== uid))
      return undefined
    const bytes = Buffer.alloc(info.size)
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0)
    return bytesRead === bytes.length ? bytes : undefined
  } finally {
    await fd.close()
  }
}

/**
 * Each Host keeps one complete, verified snapshot of the official repository: nothing ships with Latch. The archive it
 * came from is kept on disk, so a restarted or offline Host still lists what it verified last. Existing assets and their
 * approvals live in PluginAssets.
 */
export function createOfficialCatalog(reader: Omit<ExternalReaderOptions, 'check'>, store?: OfficialCatalogStore) {
  let releases = new Map<string, Release>()
  let head: string | undefined
  let checkedAt = -Infinity
  let failed: { error: AppError; at: number } | undefined
  let pending: Promise<Outcome> | undefined

  async function snapshot(commit: string, files: Pick<ExternalPluginFiles, 'read'>): Promise<Map<string, Release>> {
    const next = new Map<string, Release>()
    for (const { checked, listing } of await readOfficialCatalog(files)) next.set(checked.bundle.manifest.id, { checked, commit, listing })
    return next
  }

  /**
   * Reads only this Host's disk. What it finds passes the same checks as an archive from GitHub; anything else leaves the
   * Host without a catalog until the next check. The next check still asks GitHub which commit is current.
   */
  const restoring = (async () => {
    if (!store) return
    try {
      const archive = await keptArchive(store.file)
      if (!archive) return
      const { commit, files } = await keptArchiveFiles(archive)
      releases = await snapshot(commit, files)
      head = commit
    } catch {
      // Not a catalog this Host can use.
    }
  })()

  const get = (id: string): Release | undefined => releases.get(id)
  const list = (): Release[] => Array.from(releases.values())

  async function refresh(authorize: () => void) {
    const options = { ...reader, check: authorize, signal: AbortSignal.timeout(25_000) }
    const commit = await resolveOfficialMain(options)
    let next = releases
    let archive: Buffer | undefined
    if (head !== commit) {
      archive = await getOfficialArchive(commit, options)
      next = await snapshot(commit, await officialArchiveFiles(commit, archive, options))
      // A version never goes back, and never changes its content: that holds against the snapshot kept from earlier runs too.
      for (const [id, { checked }] of next) {
        const previous = releases.get(id)
        if (!previous) continue
        const change = compareReleaseVersions(checked.bundle.manifest.version, previous.checked.bundle.manifest.version)
        if (change === -1) throw catalogUpdateError('older')
        if (change === 0 && checked.revision !== previous.checked.revision) throw catalogUpdateError('same-version-changed')
      }
    }
    authorize()
    // All in one step, before anything is awaited: no caller sees this catalog together with a failure it has put right.
    releases = next
    head = commit
    checkedAt = performance.now()
    failed = undefined
    // The check has succeeded either way: a Host that could not keep the archive reads it again after a restart.
    if (store && archive)
      await writeFileAtomic(store.file, archive).catch((error: unknown) => {
        store.log?.(`官方插件目录没有保存到本机：${error instanceof Error ? error.message : String(error)}`)
      })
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
    /** Settles once the kept snapshot has been read; never rejects. */
    ready: () => restoring,
    get,
    at(id: string, revision: string): Release | undefined {
      const release = get(id)
      return release?.checked.revision === revision ? release : undefined
    },
    /** The last verified snapshot; empty on a Host that has never read the official repository. */
    list,
    /**
     * Never loses the catalog: when GitHub or the catalog's content fails, the answer is the catalog still in use with
     * that failure. Only a caller's own lost permission, or a fault in this Host, throws.
     */
    async checkAll(authorize: () => void, force = false): Promise<OfficialCatalogCheck> {
      authorize()
      await restoring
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
