import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readGitLayout } from '../src/branch-reader.ts'
import { GitIndexCache, matchesIndexStat, parseGitIndex } from '../src/changes/git-index.ts'
import { BlobIdCache, gitPairs, streamBlobId } from '../src/changes/git-scope.ts'
import { GitReader, findGit } from '../src/changes/git.ts'

const git = findGit()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function directory(prefix = 'latch-git-index-') {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}

async function repository() {
  const root = await directory()
  const run = (...args: string[]) =>
    execFileSync(git!, ['-c', 'user.name=Latch', '-c', 'user.email=latch@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: 'pipe',
    })
  run('init', '-q')
  return { root, run }
}

/** Shifts `.git/index` mtime strictly ahead of all tracked files so entries are not racily clean. */
async function advanceIndexMtime(root: string, secondsAhead = 10) {
  const future = new Date(Date.now() + secondsAhead * 1000)
  await utimes(join(root, '.git', 'index'), future, future)
}

function sha1Blob(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

function sha256Blob(bytes: Buffer): string {
  return createHash('sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

describe.skipIf(!git)('.git/index binary parser and cold-cache fast path', () => {
  for (const version of [2, 3, 4] as const) {
    it(`parses .git/index v${version} and short-circuits stat-clean tracked files with zero file opens`, async () => {
      const { root, run } = await repository()
      await mkdir(join(root, 'src', 'nested', 'deep'), { recursive: true })
      const files: Array<[string, string]> = [
        ['README.md', '# hello\n'],
        ['src/nested/deep/alpha.ts', 'export const alpha = 1\n'],
        ['src/nested/deep/beta.ts', 'export const beta = 2\n'],
        ['src/nested/deep/gamma-file-with-longer-name.ts', 'export const gamma = 3\n'],
        ['empty.txt', ''],
      ]
      for (const [rel, text] of files) await writeFile(join(root, rel), text)
      run('update-index', '--index-version', String(version))
      run('add', '-A')
      run('commit', '-qm', 'init')
      if (version === 3) {
        // Git only writes v3 on disk when at least one entry uses extended flags (such as intent-to-add).
        await writeFile(join(root, 'intent.txt'), 'pending\n')
        run('add', '-N', 'intent.txt')
      }
      await advanceIndexMtime(root)

      const indexCache = new GitIndexCache()
      const parsed = await indexCache.read(join(root, '.git'), 'sha1')
      expect(parsed).toBeDefined()
      expect(parsed!.version).toBe(version)
      for (const [rel, text] of files) {
        expect(parsed!.entries.get(rel)?.oid).toBe(sha1Blob(Buffer.from(text)))
      }
      if (version === 3) expect(parsed!.entries.has('intent.txt')).toBe(false)

      // Cold BlobIdCache: zero calls to BlobIdCache.of for every stat-clean tracked file.
      const ids = new BlobIdCache()
      const hashSpy = vi.spyOn(ids, 'of')
      const scope = await gitPairs([{ id: 'main', path: root }], 'uncommitted', {
        reader: new GitReader({ binary: git! }),
        ids,
        gitIndex: indexCache,
        entryLimit: 1000,
        hashLimit: 1024 * 1024,
      })
      if (version === 3) {
        expect(scope.pairs.map(pair => pair.path)).toEqual(['intent.txt'])
        expect(hashSpy).toHaveBeenCalledTimes(1)
        expect(hashSpy.mock.calls[0]![0]).toBe(join(root, 'intent.txt'))
      } else {
        expect(scope.pairs).toEqual([])
        expect(hashSpy).not.toHaveBeenCalled()
      }

      // Modifying one file falls back to hashing ONLY that modified file.
      await writeFile(join(root, 'src/nested/deep/beta.ts'), 'export const beta = 999\n')
      const afterEdit = await gitPairs([{ id: 'main', path: root }], 'uncommitted', {
        reader: new GitReader({ binary: git! }),
        ids: new BlobIdCache(),
        gitIndex: indexCache,
        entryLimit: 1000,
        hashLimit: 1024 * 1024,
      })
      expect(afterEdit.pairs.map(pair => pair.path)).toEqual(
        version === 3 ? ['src/nested/deep/beta.ts', 'intent.txt'] : ['src/nested/deep/beta.ts'],
      )
    })
  }

  it('detects racily-clean same-size modifications when file mtime is not strictly older than .git/index', async () => {
    const { root, run } = await repository()
    const file = join(root, 'racy.txt')
    await writeFile(file, 'one\n')
    run('add', '-A')
    run('commit', '-qm', 'init')
    const indexCache = new GitIndexCache()
    const parsedBefore = await indexCache.read(join(root, '.git'), 'sha1')
    const entry = parsedBefore!.entries.get('racy.txt')!

    // Overwrite with same byte length and pin both file & .git/index to the exact same second so it is racily clean.
    const sameSec = new Date(entry.mtimeSec * 1000)
    await writeFile(file, 'two\n')
    await utimes(file, sameSec, sameSec)
    await utimes(join(root, '.git', 'index'), sameSec, sameSec)

    const scope = await gitPairs([{ id: 'main', path: root }], 'uncommitted', {
      reader: new GitReader({ binary: git! }),
      ids: new BlobIdCache(),
      gitIndex: new GitIndexCache(),
      entryLimit: 1000,
      hashLimit: 1024 * 1024,
    })
    expect(scope.pairs.map(pair => pair.path)).toEqual(['racy.txt'])
  })

  it('refuses symlinked .git/index, split-index extension, assume-valid, conflicted, and smudged zero-size entries', async () => {
    const { root, run } = await repository()
    await writeFile(join(root, 'a.txt'), 'hello\n')
    run('add', '-A')
    run('commit', '-qm', 'init')

    // Symlinked .git/index is rejected without following the link.
    const fakeGitDir = await directory('latch-fake-gitdir-')
    await symlink(join(root, '.git', 'index'), join(fakeGitDir, 'index'))
    expect(await new GitIndexCache().read(fakeGitDir, 'sha1')).toBeUndefined()

    // Synthetic v2 buffer with a split-index (`link`) extension returns undefined so callers fall back safely.
    const header = Buffer.alloc(12)
    header.write('DIRC', 0, 'latin1')
    header.writeUInt32BE(2, 4)
    header.writeUInt32BE(0, 8)
    const linkExt = Buffer.alloc(8)
    linkExt.write('link', 0, 'latin1')
    linkExt.writeUInt32BE(0, 4)
    const trailer = Buffer.alloc(20)
    expect(parseGitIndex(Buffer.concat([header, linkExt, trailer]), 'sha1', 1000n)).toBeUndefined()

    // Racy-smudged entry (fileSize = 0 with a non-empty blob OID) never matches stat fast-path.
    const fakeStats = {
      isFile: () => true,
      isSymbolicLink: () => false,
      size: 0n,
      ino: 123n,
      dev: 1n,
      mtimeNs: 10_000_000_000n,
      ctimeNs: 10_000_000_000n,
    } as unknown as Parameters<typeof matchesIndexStat>[1]
    expect(
      matchesIndexStat(
        {
          ctimeSec: 10,
          ctimeNsec: 0,
          mtimeSec: 10,
          mtimeNsec: 0,
          dev: 1,
          ino: 123,
          mode: 0o100644,
          fileSize: 0,
          oid: 'a'.repeat(40),
        },
        fakeStats,
        20_000_000_000n,
        'sha1',
      ),
    ).toBe(false)

    // assume-valid entry is skipped by parser so changes are still checked safely.
    run('update-index', '--assume-unchanged', 'a.txt')
    const parsedAssume = await new GitIndexCache().read(join(root, '.git'), 'sha1')
    expect(parsedAssume?.entries.has('a.txt')).toBe(false)

    // Work-tree symlink replacing a tracked file is ignored safely (never followed or matched via index fast-path).
    run('update-index', '--no-assume-unchanged', 'a.txt')
    await advanceIndexMtime(root)
    const outside = join(await directory('latch-outside-'), 'secret.txt')
    await writeFile(outside, 'secret\n')
    await rm(join(root, 'a.txt'))
    await symlink(outside, join(root, 'a.txt'))
    const symScope = await gitPairs([{ id: 'main', path: root }], 'uncommitted', {
      reader: new GitReader({ binary: git! }),
      ids: new BlobIdCache(),
      gitIndex: new GitIndexCache(),
      entryLimit: 1000,
      hashLimit: 1024 * 1024,
    })
    expect(symScope.pairs).toEqual([])
  })

  it('stream-hashes multi-chunk files (>64 KiB) identically for both sha1 and sha256', async () => {
    const dir = await directory()
    const file = join(dir, 'large.bin')
    const payload = Buffer.alloc(210_000)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff
    await writeFile(file, payload)

    const handle = await open(file, constants.O_RDONLY)
    try {
      expect(await streamBlobId(handle, payload.length, 'sha1')).toBe(sha1Blob(payload))
      expect(await streamBlobId(handle, payload.length, 'sha256')).toBe(sha256Blob(payload))
    } finally {
      await handle.close()
    }

    const ids = new BlobIdCache()
    const info = await (await import('node:fs/promises')).lstat(file, { bigint: true })
    expect(await ids.of(file, info, 'sha1', 1024 * 1024)).toBe(sha1Blob(payload))
    expect(await ids.of(file, info, 'sha256', 1024 * 1024)).toBe(sha256Blob(payload))
  })

  it('deduplicates concurrent GitReader.index() calls and validates cached listings against .git/index and root stats', async () => {
    const { root, run } = await repository()
    await writeFile(join(root, 'a.txt'), 'one\n')
    run('add', '-A')
    run('commit', '-qm', 'init')
    const layout = (await readGitLayout(root))!
    const reader = new GitReader({ binary: git! })
    const runSpy = vi.spyOn(reader, 'run')

    // 5 concurrent index() calls share one in-flight `git ls-files` process.
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => reader.index(layout, 1000)))
    expect(runSpy).toHaveBeenCalledTimes(1)
    for (const listing of concurrent) expect([...listing!.tracked]).toEqual(['a.txt'])

    // Subsequent sequential call hits stat-validated cache without spawning git.
    const cached = await reader.index(layout, 1000)
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect([...cached!.tracked]).toEqual(['a.txt'])

    // Explicit `fresh: true` bypasses the short-TTL cache.
    await reader.index(layout, 1000, { fresh: true })
    expect(runSpy).toHaveBeenCalledTimes(2)

    // Adding an untracked file in root invalidates the root dir stat signature immediately.
    await writeFile(join(root, 'brand-new.txt'), 'hello\n')
    const afterAdd = await reader.index(layout, 1000)
    expect(runSpy).toHaveBeenCalledTimes(3)
    expect([...afterAdd!.untracked]).toContain('brand-new.txt')

    // invalidateIndex() drops cached entries cleanly.
    reader.invalidateIndex(layout.gitdir)
    await reader.index(layout, 1000)
    expect(runSpy).toHaveBeenCalledTimes(4)
  })
})
