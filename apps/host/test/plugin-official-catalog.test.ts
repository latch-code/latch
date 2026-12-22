import { chmod, link, lstat, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { FetchLike } from '../src/egress.ts'
import { createOfficialCatalog } from '../src/plugin-official-catalog.ts'
import { officialCatalogFixture } from './helpers/official-catalog.ts'

const id = 'context-insights'
const authorize = () => {}
const refs = 'https://github.com/latch-code/plugin-market.git/info/refs?service=git-upload-pack'
const codeload = 'https://codeload.github.com/latch-code/plugin-market/tar.gz/'

const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })))
})
/** Where a Host keeps the archive it verified last: a private folder of its own. */
async function keptFile() {
  const folder = await mkdtemp(join(tmpdir(), 'lt-catalog-'))
  folders.push(folder)
  return join(folder, 'official-catalog.tar.gz')
}

it('reads the whole catalog in one anonymous, commit-pinned read and rechecks only main when it has not changed', async () => {
  const github = officialCatalogFixture()
  const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' })
  // Nothing ships with the Host: before its first read it lists nothing.
  await catalog.ready()
  expect(catalog.list()).toEqual([])
  expect(catalog.get(id)).toBeUndefined()
  const commit = github.publishContext('9.0.0')
  const [snapshot, same] = await Promise.all([catalog.checkAll(authorize), catalog.checkAll(authorize)])
  expect(snapshot).toEqual(same)
  expect(snapshot.failure).toBeUndefined()
  expect(snapshot.releases).toHaveLength(5)
  const candidate = catalog.get(id)!
  expect(candidate).toMatchObject({ commit, checked: { bundle: { manifest: { id, version: '9.0.0' } } } })
  expect(candidate.listing.zh.name).toBe('上下文')
  expect(snapshot.releases.every(release => release.commit === commit)).toBe(true)
  expect(catalog.get('not-in-market')).toBeUndefined()
  expect(catalog.at(id, 'f'.repeat(64))).toBeUndefined()
  expect(catalog.at(id, candidate.checked.revision)).toEqual(candidate)
  const calls = github.fetch.mock.calls
  // The whole catalog is two requests: where main is, then that commit's archive, which holds every file.
  expect(calls.map(([url]) => url)).toEqual([refs, codeload + commit])
  for (const [, init] of calls) {
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' })
    expect(new Headers(init.headers).has('authorization')).toBe(false)
  }
  const count = calls.length
  await catalog.checkAll(authorize)
  expect(calls).toHaveLength(count)
  await catalog.checkAll(authorize, true)
  expect(calls.slice(count).map(([url]) => url)).toEqual([refs])
  const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 6 * 60 * 1000)
  try {
    const newer = github.publishContext('9.1.0')
    await catalog.checkAll(authorize)
    expect(catalog.get(id)?.commit).toBe(newer)
  } finally {
    clock.mockRestore()
  }
})

it('reads the advertised commit even when main moves between discovery and archive download', async () => {
  const github = officialCatalogFixture()
  const first = github.publishContext('9.0.0')
  let next: string | undefined
  const fetch: FetchLike = async (url, init) => {
    const response = await github.fetch(url, init)
    if (url === refs && !next) next = github.publishContext('9.1.0')
    return response
  }
  const catalog = createOfficialCatalog({ fetch, dataDir: '' })
  const { releases } = await catalog.checkAll(authorize)
  expect(releases.every(release => release.commit === first)).toBe(true)
  expect(catalog.get(id)?.checked.bundle.manifest.version).toBe('9.0.0')
  expect(github.fetch.mock.calls.some(([url]) => url.includes(next!))).toBe(false)
  await catalog.checkAll(authorize, true)
  expect(catalog.get(id)).toMatchObject({ commit: next, checked: { bundle: { manifest: { version: '9.1.0' } } } })
})

it.each(['archive corruption', 'revoked permission'])(
  'retains the complete last good catalog on %s while a new commit is read',
  async failure => {
    const github = officialCatalogFixture()
    github.publishContext('9.0.0')
    let rejectReading = false
    let permitted = true
    const fetch: FetchLike = async (url, init) => {
      const response = await github.fetch(url, init)
      if (!rejectReading || !url.startsWith(codeload)) return response
      if (failure === 'revoked permission') permitted = false
      else {
        const bytes = new Uint8Array(await response.arrayBuffer())
        const middle = bytes.length >> 1
        bytes[middle] = bytes[middle]! ^ 1
        return new Response(bytes)
      }
      return response
    }
    const catalog = createOfficialCatalog({ fetch, dataDir: '' })
    const good = (await catalog.checkAll(authorize)).releases
    github.publishContext('9.1.0')
    rejectReading = true
    const checking = catalog.checkAll(() => {
      if (!permitted) throw new Error('Permission revoked')
    }, true)
    if (failure === 'revoked permission') await expect(checking).rejects.toThrow('Permission revoked')
    else await expect(checking).resolves.toMatchObject({ releases: good, failure: { code: 'plugin-external-github-invalid' } })
    for (const release of good) expect(catalog.get(release.checked.bundle.manifest.id)).toEqual(release)
  },
)

it('keeps the last good snapshot on read failures, same-version changes and remote downgrades', async () => {
  const github = officialCatalogFixture()
  const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' })
  github.fetch.mockRejectedValueOnce(new Error('offline'))
  // Before the first verified read there is no catalog to go by: the failed check says so with an empty one.
  const offline = await catalog.checkAll(authorize, true)
  expect(offline.failure).toMatchObject({ status: 502, code: 'plugin-external-github-unreachable' })
  expect(offline.releases).toEqual([])
  expect(catalog.get(id)).toBeUndefined()
  github.publishContext('9.0.0')
  const good = (await catalog.checkAll(authorize, true)).releases
  const candidate = catalog.get(id)
  github.publishContext('9.0.0', '\n// A second build with the same version.')
  await expect(catalog.checkAll(authorize, true)).resolves.toMatchObject({
    releases: good,
    failure: { code: 'plugin-catalog-same-version-changed' },
  })
  for (const release of good) expect(catalog.get(release.checked.bundle.manifest.id)).toEqual(release)
  github.publishContext('8.0.0')
  await expect(catalog.checkAll(authorize, true)).resolves.toMatchObject({ failure: { code: 'plugin-catalog-older' } })
  expect(catalog.get(id)).toEqual(candidate)
})

it('rechecks permission even when serving a cached result', async () => {
  const github = officialCatalogFixture()
  const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' })
  await catalog.checkAll(authorize)
  const asked = github.fetch.mock.calls.length
  const denied = vi.fn(() => {
    throw new Error('Permission revoked')
  })
  await expect(catalog.checkAll(denied)).rejects.toThrow('Permission revoked')
  expect(github.fetch).toHaveBeenCalledTimes(asked)
})

it('keeps the verified archive, lists it after a restart without asking GitHub, and holds later reads to it', async () => {
  const github = officialCatalogFixture()
  const file = await keptFile()
  const first = createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file })
  const commit = github.publishContext('9.0.0')
  const checked = await first.checkAll(authorize)
  expect((await stat(file)).mode & 0o777).toBe(0o600)

  // A restarted Host reads its own disk only, and what it lists is what it had verified.
  const asked = github.fetch.mock.calls.length
  const restarted = createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file })
  await restarted.ready()
  expect(github.fetch).toHaveBeenCalledTimes(asked)
  expect(restarted.list()).toEqual(checked.releases)
  expect(restarted.get(id)).toMatchObject({ commit, checked: { bundle: { manifest: { version: '9.0.0' } } } })
  // Its first check still asks where main is, and reads no archive while main has not moved.
  expect((await restarted.checkAll(authorize)).failure).toBeUndefined()
  expect(github.fetch.mock.calls.slice(asked).map(([url]) => url)).toEqual([refs])

  // A version does not go back across a restart either, and the archive kept stays the verified one.
  const kept = await readFile(file)
  github.publishContext('8.0.0')
  const later = createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file })
  await expect(later.checkAll(authorize)).resolves.toMatchObject({ releases: checked.releases, failure: { code: 'plugin-catalog-older' } })
  expect((await readFile(file)).equals(kept)).toBe(true)
  const newer = github.publishContext('9.1.0')
  expect((await later.checkAll(authorize, true)).failure).toBeUndefined()
  const reopened = createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file })
  await reopened.ready()
  expect(reopened.get(id)).toMatchObject({ commit: newer, checked: { bundle: { manifest: { version: '9.1.0' } } } })
})

it.each(['not an archive', 'a cut-off archive', 'an archive others can read', 'a symbolic link', 'a file with a second name'] as const)(
  'starts without a catalog when the kept file is %s, and replaces it at the next check',
  async kind => {
    const github = officialCatalogFixture()
    const file = await keptFile()
    const commit = github.publishContext('9.0.0')
    await createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file }).checkAll(authorize)
    const good = await readFile(file)
    if (kind === 'not an archive') await writeFile(file, 'not a catalog')
    else if (kind === 'a cut-off archive') await writeFile(file, good.subarray(0, good.length >> 1))
    else if (kind === 'an archive others can read') await chmod(file, 0o644)
    else if (kind === 'a symbolic link') {
      await rename(file, `${file}.elsewhere`)
      await symlink(`${file}.elsewhere`, file)
    } else await link(file, `${file}.elsewhere`)

    const asked = github.fetch.mock.calls.length
    const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file })
    await catalog.ready()
    expect(catalog.list()).toEqual([])
    expect(github.fetch).toHaveBeenCalledTimes(asked)
    expect((await catalog.checkAll(authorize)).releases).toHaveLength(5)
    expect(github.fetch.mock.calls.slice(asked).map(([url]) => url)).toEqual([refs, codeload + commit])
    expect((await readFile(file)).equals(good)).toBe(true)
    const kept = await lstat(file)
    expect([kept.isFile(), kept.nlink, kept.mode & 0o777]).toEqual([true, 1, 0o600])
  },
)

it('never answers with a new catalog and the failure it has just put right, even while the archive is being kept', async () => {
  const github = officialCatalogFixture()
  const commit = github.publishContext('9.0.0')
  let refuse = true
  const fetch: FetchLike = async (url, init) =>
    refuse ? new Response(null, { status: 429, headers: { 'retry-after': '1' } }) : github.fetch(url, init)
  const catalog = createOfficialCatalog({ fetch, dataDir: '' }, { file: await keptFile() })
  expect((await catalog.checkAll(authorize)).failure).toMatchObject({ code: 'plugin-external-github-rate-limit' })

  refuse = false
  let done = false
  const forced = catalog.checkAll(authorize, true).finally(() => {
    done = true
  })
  // Automatic checks answer from memory, so one lands on every turn of the event loop, the ones that write the file included.
  let early = 0
  while (!done) {
    const { releases, failure } = await catalog.checkAll(authorize)
    if (releases.some(release => release.commit === commit)) {
      expect(failure).toBeUndefined()
      if (!done) early++
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  expect((await forced).failure).toBeUndefined()
  expect(early).toBeGreaterThan(0)
})

it('answers a check that verified the catalog even when the archive could not be kept', async () => {
  const github = officialCatalogFixture()
  const log = vi.fn()
  const file = join(await keptFile(), 'missing-folder', 'official-catalog.tar.gz')
  const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' }, { file, log })
  const checked = await catalog.checkAll(authorize)
  expect(checked.failure).toBeUndefined()
  expect(checked.releases).toHaveLength(5)
  expect(log).toHaveBeenCalledTimes(1)
})

it('lists every plugin of plugin-market with its bilingual listing copy and refuses a catalog that leaves one out', async () => {
  const github = officialCatalogFixture()
  const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' })
  const listing = {
    facets: ['skill'] as const,
    zh: {
      name: '飞书协作',
      kind: '技能',
      summary: '在对话里使用官方协作技能。',
      use: '在我的 Agent 中选用该技能。',
      agent: '获得结构化协作说明。',
      access: '只包含文本技能。',
    },
    en: {
      name: 'Lark workflow',
      kind: 'Skill',
      summary: 'Use the official workflow skill in a conversation.',
      use: 'Select the skill in a Personal Agent.',
      agent: 'Receives structured workflow instructions.',
      access: 'Text instructions only.',
    },
  }
  const extraManifest = {
    formatVersion: 1,
    id: 'extra-workflow',
    name: '团队协作',
    version: '1.0.0',
    description: '官方扩展插件。',
    skills: [{ id: 'workflow', name: '团队协作', description: '协作说明。', file: 'SKILL.md' }],
  }
  expect(catalog.get('extra-workflow')).toBeUndefined()
  const commit = github.publishExtra({
    id: 'extra-workflow',
    manifest: extraManifest,
    files: [{ path: 'SKILL.md', content: '# Extra\n\nFollow the workflow.\n' }],
    listing: { ...listing, facets: [...listing.facets] },
  })
  const { releases } = await catalog.checkAll(authorize, true)
  expect(releases).toHaveLength(6)
  const extra = catalog.get('extra-workflow')!
  expect(extra).toMatchObject({
    commit,
    listing: { facets: ['skill'], zh: { name: '飞书协作' }, en: { name: 'Lark workflow' } },
    checked: { bundle: { manifest: { id: 'extra-workflow', version: '1.0.0' } } },
  })
  expect(catalog.at('extra-workflow', extra.checked.revision)).toEqual(extra)

  github.publishExtra({
    id: 'unlisted-plugin',
    manifest: { ...extraManifest, id: 'unlisted-plugin' },
    files: [{ path: 'SKILL.md', content: '# Unlisted\n' }],
    unlisted: true,
  })
  await expect(catalog.checkAll(authorize, true)).resolves.toMatchObject({ failure: { code: 'plugin-external-content-invalid' } })
  expect(catalog.get('extra-workflow')).toEqual(extra)
})

it('does not ask GitHub again right after a failed check unless a person asks', async () => {
  const github = officialCatalogFixture()
  const catalog = createOfficialCatalog({ fetch: github.fetch, dataDir: '' })
  github.fetch.mockRejectedValueOnce(new Error('offline'))
  const first = await catalog.checkAll(authorize)
  expect(first.failure).toMatchObject({ code: 'plugin-external-github-unreachable' })
  const asked = github.fetch.mock.calls.length
  // The automatic check of the next page that opens gets the same answer without a request.
  expect(await catalog.checkAll(authorize)).toEqual(first)
  expect(github.fetch).toHaveBeenCalledTimes(asked)
  const clock = vi.spyOn(performance, 'now')
  try {
    clock.mockReturnValue(performance.now() + 61_000)
    const later = await catalog.checkAll(authorize)
    expect(later.failure).toBeUndefined()
    expect(github.fetch.mock.calls.length).toBeGreaterThan(asked)
  } finally {
    clock.mockRestore()
  }
  // After a verified read, a refused 「检查更新」 is reported to the pages that open in the next minute too.
  const verified = github.fetch.mock.calls.length
  github.fetch.mockRejectedValueOnce(new Error('offline'))
  expect((await catalog.checkAll(authorize, true)).failure).toMatchObject({ code: 'plugin-external-github-unreachable' })
  expect((await catalog.checkAll(authorize)).failure).toMatchObject({ code: 'plugin-external-github-unreachable' })
  expect(github.fetch).toHaveBeenCalledTimes(verified + 1)
  // Once that minute has passed the next page asks GitHub again: the read verified a moment earlier does not stand in
  // for an answer to the one that failed.
  const afterRefusal = vi.spyOn(performance, 'now')
  try {
    afterRefusal.mockReturnValue(performance.now() + 61_000)
    github.fetch.mockRejectedValueOnce(new Error('offline'))
    expect((await catalog.checkAll(authorize)).failure).toMatchObject({ code: 'plugin-external-github-unreachable' })
    expect(github.fetch).toHaveBeenCalledTimes(verified + 2)
  } finally {
    afterRefusal.mockRestore()
  }
  expect((await catalog.checkAll(authorize, true)).failure).toBeUndefined()
  expect((await catalog.checkAll(authorize)).failure).toBeUndefined()
})

it('lets a caller read under its own permission when the caller it joined loses theirs', async () => {
  const github = officialCatalogFixture()
  const commit = github.publishContext('9.0.0')
  let permitted = true
  let release: (() => void) | undefined
  const fetch: FetchLike = async (url, init) => {
    // Hold the first read of main until the caller that started it has lost its permission.
    if (url === refs && !release) await new Promise<void>(resolve => (release = resolve))
    return github.fetch(url, init)
  }
  const catalog = createOfficialCatalog({ fetch, dataDir: '' })
  const revoked = catalog.checkAll(() => {
    if (!permitted) throw new Error('Permission revoked')
  })
  const joined = catalog.checkAll(authorize)
  await vi.waitFor(() => expect(release).toBeDefined())
  permitted = false
  release!()
  await expect(revoked).rejects.toThrow('Permission revoked')
  await expect(joined).resolves.toMatchObject({ releases: expect.arrayContaining([expect.objectContaining({ commit })]) })
})
