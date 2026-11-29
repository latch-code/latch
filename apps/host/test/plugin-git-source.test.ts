import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveGitHttp } from '@latch-code/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { EgressDenied } from '../src/egress-denied.ts'
import { parseGitRepository } from '../src/plugin-external-source.ts'
import { gitPluginFiles, resolveGitCommit } from '../src/plugin-git-source.ts'

const REPOSITORY = 'https://git.example.test:8443/many/path/Example.git'
const source = { repository: REPOSITORY, ref: 'HEAD' }
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of cleanups.splice(0).toReversed()) await close()
})

async function repository(format: 'sha1' | 'sha256' = 'sha1', remote = REPOSITORY) {
  const directory = await mkdtemp(join(tmpdir(), 'latch-plugin-git-fixture-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Latch test', '-c', 'user.email=latch@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: directory, env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } },
    )
      .toString('utf8')
      .trim()
  git('init', '--initial-branch=main', '--template=', `--object-format=${format}`, '--quiet')
  await mkdir(join(directory, 'src'))
  await writeFile(join(directory, 'latch-plugin.json'), '{"version":"1.0.0"}\n')
  await writeFile(join(directory, 'src', 'main.ts'), 'export const version = 1\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'Initial version')
  git('tag', '-a', 'v1.0.0', '-m', 'Version one')
  const upstream = new URL(remote)
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input)
    expect(url.origin).toBe(upstream.origin)
    expect([`${upstream.pathname}/info/refs`, `${upstream.pathname}/git-upload-pack`]).toContain(url.pathname)
    expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
    expect(new Headers(init.headers).has('x-latch-git-read')).toBe(false)
    expect(new Headers(init.headers).has('authorization')).toBe(false)
    return serveGitHttp(directory, url, init)
  })
  return { directory, git, options: { fetch, dataDir: directory } }
}

it('sends the original percent escapes on Git discovery and download requests', async () => {
  const remote = 'https://git.example.test:8443/org/My%20Project/_git/%E4%B8%AD%E6%96%87.git'
  const { options, git } = await repository('sha1', remote)
  const address = parseGitRepository('https://git.example.test:8443/org/My%20Project/_git/中文.git')!
  expect(address).toBe(remote)
  const selected = { repository: address, ref: 'HEAD' }
  const commit = await resolveGitCommit(selected, options)
  expect(commit).toBe(git('rev-parse', 'HEAD'))
  const files = await gitPluginFiles({ ...selected, commit }, options)
  cleanups.push(() => files.close!())
  expect(await files.read('src/main.ts', 128)).toEqual(Buffer.from('export const version = 1\n'))
  expect(options.fetch.mock.calls.map(([url]) => url)).toEqual(
    expect.arrayContaining([`${remote}/info/refs?service=git-upload-pack`, `${remote}/git-upload-pack`]),
  )
})

it('reads the standard HTTPS Git protocol and keeps reading the exact tag and commit after HEAD moves', async () => {
  const { directory, git, options } = await repository()
  const first = git('rev-parse', 'HEAD')
  expect(await resolveGitCommit(source, options)).toBe(first)
  expect(await resolveGitCommit({ ...source, ref: 'v1.0.0' }, options)).toBe(first)
  expect(await resolveGitCommit({ ...source, ref: 'refs/tags/v1.0.0' }, options)).toBe(first)
  await writeFile(join(directory, 'src', 'main.ts'), 'export const version = 2\n')
  git('commit', '-a', '--quiet', '-m', 'New version')
  expect(await resolveGitCommit(source, options)).toBe(git('rev-parse', 'HEAD'))
  const reader = await gitPluginFiles({ ...source, commit: first }, options)
  cleanups.push(() => reader.close!())
  expect(await reader.pageFiles()).toEqual(['src/main.ts'])
  expect(await reader.read('src/main.ts', 4096)).toEqual(Buffer.from('export const version = 1\n'))
  expect(await reader.read('missing.txt', 4096)).toBeUndefined()
  await expect(reader.read('src/main.ts', 2)).rejects.toMatchObject({ code: 'plugin-external-limit' })
  await expect(reader.read('../outside', 4096)).rejects.toMatchObject({ code: 'plugin-external-path' })
  await reader.close!()
  await expect(reader.read('src/main.ts', 4096)).rejects.toMatchObject({ code: 'plugin-external-git-unreachable' })
  expect(options.fetch.mock.calls.some(([, init]) => init.method === 'POST')).toBe(true)
})

it('ignores an ancestor Git configuration when the temporary folder is inside a work tree', async () => {
  const { directory, git, options } = await repository()
  const temporary = join(directory, 'temporary')
  await mkdir(temporary)
  git('config', 'url.file:///tmp/latch-test-refused/.insteadOf', 'http://127.0.0.1')
  vi.stubEnv('TMPDIR', temporary)
  try {
    expect(await resolveGitCommit(source, options)).toBe(git('rev-parse', 'HEAD'))
  } finally {
    vi.unstubAllEnvs()
  }
})

it('verifies Git objects in a SHA-256 repository as well', async () => {
  const { git, options } = await repository('sha256')
  const commit = await resolveGitCommit(source, options)
  expect(commit).toBe(git('rev-parse', 'HEAD'))
  expect(commit).toHaveLength(64)
  const files = await gitPluginFiles({ ...source, commit }, options)
  cleanups.push(() => files.close!())
  expect(await files.read('src/main.ts', 128)).toEqual(Buffer.from('export const version = 1\n'))
})

it('refuses symlinks and refuses to parse plugin content from an oversized inflated Git object', async () => {
  const { directory, git, options } = await repository()
  await symlink('main.ts', join(directory, 'src', 'link.ts'))
  git('add', '.')
  git('commit', '--quiet', '-m', 'Link')
  const reader = await gitPluginFiles({ ...source, commit: git('rev-parse', 'HEAD') }, options)
  cleanups.push(() => reader.close!())
  await expect(reader.read('src/link.ts', 128)).rejects.toMatchObject({ code: 'plugin-external-path' })
  await expect(async () => reader.pageFiles()).rejects.toMatchObject({ code: 'plugin-external-path' })
  await writeFile(join(directory, 'compressed.txt'), Buffer.alloc(17 * 1024 * 1024, 65))
  git('add', '.')
  git('commit', '--quiet', '-m', 'Oversized object')
  await expect(gitPluginFiles({ ...source, commit: git('rev-parse', 'HEAD') }, options)).rejects.toMatchObject({
    code: 'plugin-external-limit',
  })
})

it('keeps network requests bound to the selected source and honors the Host egress error', async () => {
  const redirect = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid/repo' } }))
  await expect(resolveGitCommit(source, { fetch: redirect, dataDir: tmpdir() })).rejects.toMatchObject({
    code: 'plugin-external-git-unavailable',
  })
  expect(redirect).toHaveBeenCalledTimes(1)
  const denied = vi.fn(async () => {
    throw new TypeError('fetch failed', { cause: new EgressDenied('example.test', 'metadata', 'blocked') })
  })
  await expect(resolveGitCommit(source, { fetch: denied, dataDir: tmpdir() })).rejects.toMatchObject({ code: 'egress-denied' })
  await expect(
    resolveGitCommit({ ...source, repository: 'https://user:pass@git.example.test/repo' }, { fetch: denied, dataDir: tmpdir() }),
  ).rejects.toMatchObject({ code: 'plugin-external-source-invalid' })
  expect(denied).toHaveBeenCalledTimes(1)
})
