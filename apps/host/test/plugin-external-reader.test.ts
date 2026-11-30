import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setKnownSecrets } from '@latch-code/core/node-kit'
import { serveGitHttp } from '@latch-code/testkit'
import type { FetchLike } from '../src/egress.ts'
import {
  type AuthorizeGit,
  findExternalPluginSource,
  listExternalPlugins,
  readExternalPlugin,
  refreshExternalPluginSource,
} from '../src/plugin-external-reader.ts'
import { externalSourceIdentity, parseGitRepository } from '../src/plugin-external-source.ts'

const manifest = {
  formatVersion: 1,
  id: 'handoff',
  name: 'Handoff notes',
  version: '1.0.0',
  description: 'Prepare handoff notes.',
  skills: [{ id: 'handoff', name: 'Handoff notes', description: 'Prepare handoff notes.', file: 'SKILL.md' }],
}
const catalogEntry = { id: manifest.id, folder: 'plugins/handoff', manifest: 'latch-plugin.json', files: ['SKILL.md'] }
const catalog = (...plugins: unknown[]) => JSON.stringify({ formatVersion: 1, plugins })
const bundle = { manifest, files: [{ path: 'SKILL.md', content: 'Write a short note.' }] }
const temp: string[] = []
const noNetwork = vi.fn<FetchLike>(() => Promise.reject(new Error('Local plugin reads must be offline')))

afterEach(async () => {
  await Promise.all(temp.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function write(root: string, path: string, content: string | Uint8Array) {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

async function local() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'latch-external-')))
  temp.push(home)
  const directory = join(home, 'selected')
  const dataDir = join(home, 'private-host')
  await mkdir(directory)
  await mkdir(dataDir)
  return { directory, options: { fetch: noNetwork, dataDir, home } }
}

describe('local plugin sources', () => {
  it('reads only declared source files and accepts exported bundle wrappers', async () => {
    const { directory, options } = await local()
    await write(directory, 'latch-plugin.json', JSON.stringify(manifest))
    await write(directory, 'SKILL.md', bundle.files[0].content)
    await write(directory, 'personal.txt', 'Unrelated notes')
    const found = await findExternalPluginSource('~/selected', options)
    expect(found.source).toEqual({ kind: 'local-folder', directory })
    expect(found.packages).toEqual([
      { path: '', id: manifest.id, name: manifest.name, version: manifest.version, description: manifest.description },
    ])
    const checked = await readExternalPlugin(found.source, '', options)
    expect(checked.bundle.files).toEqual(bundle.files)
    const file = await write(directory, 'export.latch-plugin.json', JSON.stringify({ bundle }))
    const exported = await findExternalPluginSource(file, options)
    expect(exported.packages).toEqual(found.packages)
    expect(await readExternalPlugin(exported.source, '', options)).toEqual(checked)
    expect(noNetwork).not.toHaveBeenCalled()
  })

  it('lists source and published entries, checks the declared files and verifies the original published bytes', async () => {
    const { directory, options } = await local()
    const nextBundle = { ...bundle, manifest: { ...manifest, id: 'published', version: '2.0.0+build.7' } }
    const published = JSON.stringify(nextBundle, null, 2) + '\n'
    const sha256 = createHash('sha256').update(published).digest('hex')
    const release = {
      id: nextBundle.manifest.id,
      name: 'Published Handoff',
      bundle: `files/${nextBundle.manifest.id}-${nextBundle.manifest.version}-${sha256}.latch-plugin.json`,
      version: nextBundle.manifest.version,
      sha256,
    }
    await write(directory, 'latch.catalog.json', catalog(catalogEntry, release))
    await write(directory, 'plugins/handoff/latch-plugin.json', JSON.stringify(manifest))
    const found = await findExternalPluginSource(directory, options)
    expect(found.packages.map(entry => [entry.path, entry.name])).toEqual([
      ['plugins/handoff', manifest.name],
      [release.bundle, release.name],
    ])
    await expect(readExternalPlugin(found.source, catalogEntry.folder, options)).rejects.toMatchObject({
      code: 'plugin-external-package-missing',
    })
    await write(directory, 'plugins/handoff/SKILL.md', 'Write a short note.')
    expect((await readExternalPlugin(found.source, catalogEntry.folder, options)).bundle.files).toEqual(bundle.files)
    await write(directory, release.bundle, published)
    expect((await readExternalPlugin(found.source, release.bundle, options)).bundle.manifest).toMatchObject({
      id: release.id,
      version: release.version,
    })
    await write(directory, release.bundle, published.trimEnd())
    await expect(readExternalPlugin(found.source, release.bundle, options)).rejects.toMatchObject({ code: 'plugin-external-integrity' })
    const renamed = { ...release, bundle: 'files/published-v2.latch-plugin.json' }
    await write(directory, renamed.bundle, published)
    await write(directory, 'latch.catalog.json', catalog(catalogEntry, renamed))
    expect((await listExternalPlugins(found.source, options)).at(-1)).toMatchObject({ path: renamed.bundle, id: release.id })
    expect((await readExternalPlugin(found.source, renamed.bundle, options)).bundle.manifest.id).toBe('published')
  })

  it('loads a standalone page with its bounded src directory', async () => {
    const { directory, options } = await local()
    await write(
      directory,
      'latch-app.json',
      JSON.stringify({
        formatVersion: 2,
        id: 'page',
        name: 'Example page',
        version: '1.0.0',
        description: '',
        requires: { appSdk: '^1' },
        apps: [{ id: 'main', title: 'Example page', entry: 'src/main.tsx', dataVersion: 1, capabilities: {} }],
      }),
    )
    await write(directory, 'src/main.tsx', "import './style.css'")
    await write(directory, 'src/style.css', ':root { color: black }')
    await write(directory, 'src/notes.txt', 'Not part of the page')
    const found = await findExternalPluginSource(directory, options)
    expect((await readExternalPlugin(found.source, '', options)).bundle.files.map(file => file.path)).toEqual([
      'src/main.tsx',
      'src/style.css',
    ])
  })

  it('rejects linked paths, protected targets and undeclared file selection', async () => {
    const { directory, options } = await local()
    const outside = await write(options.home, 'outside.md', 'Other notes')
    await write(directory, 'latch-plugin.json', JSON.stringify(manifest))
    const source = (await findExternalPluginSource(directory, options)).source
    await expect(readExternalPlugin(source, 'notes', options)).rejects.toMatchObject({ code: 'plugin-external-package-missing' })
    await symlink(outside, join(directory, 'SKILL.md'))
    await expect(readExternalPlugin(source, '', options)).rejects.toMatchObject({ code: 'plugin-external-path' })
    await rm(join(directory, 'SKILL.md'))
    await link(outside, join(directory, 'SKILL.md'))
    await expect(readExternalPlugin(source, '', options)).rejects.toMatchObject({ code: 'plugin-external-path' })
    const protectedFile = await write(directory, 'SKILL.md-copy', 'Protected domain data')
    await write(directory, 'latch-plugin.json', JSON.stringify({ ...manifest, skills: [{ ...manifest.skills[0], file: 'SKILL.md-copy' }] }))
    await expect(readExternalPlugin(source, '', { ...options, protectedPaths: [protectedFile] })).rejects.toMatchObject({
      code: 'plugin-external-path',
    })
    await symlink(directory, join(options.home, 'linked'))
    await expect(findExternalPluginSource(join(options.home, 'linked'), options)).rejects.toMatchObject({ code: 'plugin-external-path' })
    await expect(findExternalPluginSource(options.dataDir, options)).rejects.toMatchObject({ code: 'plugin-external-path' })
    await expect(findExternalPluginSource('~/selected/../selected', options)).rejects.toMatchObject({
      code: 'plugin-external-source-invalid',
    })
  })

  it('rejects traversal, duplicate paths, malformed UTF-8 and oversized files', async () => {
    const { directory, options } = await local()
    await write(directory, 'plugins/handoff/latch-plugin.json', JSON.stringify(manifest))
    for (const files of [['../notes.md'], ['notes.MD', 'NOTES.md'], ['secrets/.env'], ['latch-plugin.json']]) {
      await write(directory, 'latch.catalog.json', catalog({ ...catalogEntry, files }))
      await expect(findExternalPluginSource(directory, options)).rejects.toMatchObject({ code: 'plugin-external-content-invalid' })
    }
    await write(directory, 'latch.catalog.json', catalog(catalogEntry))
    const { source } = await findExternalPluginSource(directory, options)
    await write(directory, 'plugins/handoff/SKILL.md', Buffer.from([0xff]))
    await expect(readExternalPlugin(source, catalogEntry.folder, options)).rejects.toMatchObject({
      code: 'plugin-external-content-invalid',
    })
    await write(directory, 'plugins/handoff/SKILL.md', Buffer.alloc(1_000_001))
    await expect(readExternalPlugin(source, catalogEntry.folder, options)).rejects.toMatchObject({ code: 'plugin-external-limit' })
  })

  it('refuses embedded repositories while allowing the selected directory to be a Git checkout', async () => {
    const { directory, options } = await local()
    await write(directory, '.git', 'gitdir: selected-checkout')
    await write(directory, 'latch.catalog.json', catalog(catalogEntry))
    await write(directory, 'plugins/handoff/latch-plugin.json', JSON.stringify(manifest))
    const found = await findExternalPluginSource(directory, options)
    await write(directory, 'plugins/handoff/.git', 'gitdir: embedded-checkout')
    await expect(readExternalPlugin(found.source, catalogEntry.folder, options)).rejects.toMatchObject({ code: 'plugin-external-path' })
  })
})

const repositoryUrl = 'https://github.com/test-owner/plugin-repo'

it('reads saved GitHub sources and new GitHub shortcuts through the same standard Git transport', async () => {
  const { directory, options } = await local()
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    })
      .toString('utf8')
      .trim()
  git('init', '-b', 'main')
  await write(directory, 'latch-plugin.json', JSON.stringify(manifest))
  await write(directory, 'SKILL.md', 'Original file.')
  git('add', 'latch-plugin.json', 'SKILL.md')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'first')
  const first = git('rev-parse', 'HEAD')
  git('branch', 'feature/new', first)
  const legacy = { kind: 'github', repository: repositoryUrl, ref: 'HEAD', commit: first } as const
  const fetch = vi.fn<FetchLike>((input, init) => {
    expect(input.startsWith(repositoryUrl + '/')).toBe(true)
    expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
    expect(new Headers(init.headers).has('authorization')).toBe(false)
    return serveGitHttp(directory, new URL(input), init)
  })
  const http = { ...options, fetch }
  const authorize = vi.fn<AuthorizeGit>(async () => undefined)
  const branch = await findExternalPluginSource(`${repositoryUrl}/tree/feature/new`, http, authorize)
  expect(branch.source).toEqual({ kind: 'git', repository: repositoryUrl, ref: 'feature/new', commit: first })
  expect(authorize).toHaveBeenCalledWith(repositoryUrl, 'feature/new')
  expect(branch.packages[0]?.version).toBe('1.0.0')
  const pinned = await findExternalPluginSource(`${repositoryUrl}/tree/${first}`, http, authorize)
  expect(pinned.source).toMatchObject({ ref: first, commit: first })

  await write(directory, 'latch-plugin.json', JSON.stringify({ ...manifest, version: '2.0.0' }))
  await write(directory, 'SKILL.md', 'Updated file.')
  git('add', 'latch-plugin.json', 'SKILL.md')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'second')
  expect((await readExternalPlugin(legacy, '', http)).bundle.files[0]?.content).toBe('Original file.')
  const refreshed = await refreshExternalPluginSource(legacy, http)
  expect(refreshed).toEqual({ ...legacy, commit: git('rev-parse', 'HEAD') })
  expect((await listExternalPlugins(refreshed, http))[0]?.version).toBe('2.0.0')
})

it('keeps the selected HTTPS Git path and matches the same historical GitHub source identity', () => {
  expect(parseGitRepository('HTTPS://GIT.example.test:8443/Team/Plugin.git/')).toBe('https://git.example.test:8443/Team/Plugin.git')
  expect(parseGitRepository('https://git.example.test/Plugin')).toBe('https://git.example.test/Plugin')
  for (const url of [
    'http://git.example.test/Plugin',
    'https://git.example.test/a/../Plugin',
    'https://git.example.test:443/Plugin?skip=1',
    'https://git.example.test/Plug%2Fin',
    'https://git.example.test/Plugin#secret',
    'https://user@git.example.test/Plugin',
  ])
    expect(parseGitRepository(url)).toBeUndefined()
  const legacy = { kind: 'github', repository: repositoryUrl, ref: 'HEAD', commit: 'a'.repeat(40) } as const
  const first = { source: legacy, pluginId: manifest.id }
  const same = {
    source: { ...legacy, kind: 'git', repository: 'https://github.com/Test-Owner/Plugin-Repo.git' } as const,
    pluginId: manifest.id,
  }
  expect(externalSourceIdentity(same)).toBe(externalSourceIdentity(first))
  expect(externalSourceIdentity({ ...same, source: { ...same.source, ref: 'main' } })).not.toBe(externalSourceIdentity(first))
})

it('preserves encoded repository paths and checks decoded text before accepting them', () => {
  const project = 'https://dev.azure.com/org/My%20Project/_git/repo'
  expect(parseGitRepository(project)).toBe(project)
  expect(parseGitRepository('https://git.example.test/研发/中文.git')).toBe(
    'https://git.example.test/%E7%A0%94%E5%8F%91/%E4%B8%AD%E6%96%87.git',
  )
  for (const path of ['Name%5cfile', 'Name%252fOther', '%2E%2e/project', 'Name%E2%80%8B', 'Name%C0%AF', 'Name%00', 'Name%23fragment'])
    expect(parseGitRepository(`https://git.example.test/${path}`)).toBeUndefined()
  const secret = 'private test value'
  setKnownSecrets('external-git-test', [secret])
  try {
    expect(parseGitRepository('https://git.example.test/%70rivate%20test%20value')).toBeUndefined()
  } finally {
    setKnownSecrets('external-git-test', [])
  }
})

describe('SSH plugin sources', () => {
  const address = 'git@git.example.test:team/plugins.git'

  /**
   * A stand-in for ssh: it records its arguments and environment, then serves `served` with Git's own upload-pack, or
   * answers as a host that refuses the key or whose key is unknown.
   */
  async function sshFixture(behaviour: 'serve' | 'denied' | 'host-key' = 'serve') {
    const { directory: served, options } = await local()
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
        cwd: served,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      })
        .toString('utf8')
        .trim()
    git('init', '-b', 'main')
    await write(served, 'latch-plugin.json', JSON.stringify(manifest))
    await write(served, 'SKILL.md', 'Over SSH.')
    git('add', 'latch-plugin.json', 'SKILL.md')
    git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'first')
    const log = join(options.dataDir, 'ssh')
    const program = join(options.home, 'fake-ssh')
    const refuse = {
      serve: '',
      denied: `echo 'git@git.example.test: Permission denied (publickey).' >&2; exit 255`,
      'host-key': `echo 'Host key verification failed.' >&2; exit 255`,
    }[behaviour]
    await writeFile(
      program,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > '${log}.args'`,
        `env > '${log}.env'`,
        refuse,
        // Git's remote command is the last argument: git-upload-pack '<path>'.
        'for last; do :; done',
        `case "$last" in "git-upload-pack 'team/plugins.git'") ;; *) exit 97 ;; esac`,
        'unset GIT_DIR',
        `exec git upload-pack '${served}'`,
        '',
      ].join('\n'),
      { mode: 0o700 },
    )
    const ssh = { program, env: { PATH: process.env.PATH, SSH_AUTH_SOCK: join(options.home, 'agent.sock'), LATCH_API_KEY: 'not-for-ssh' } }
    const lines = async (suffix: string) => (await readFile(`${log}.${suffix}`, 'utf8')).trimEnd().split('\n')
    return { served, git, options: { ...options, ssh }, args: () => lines('args'), env: () => lines('env') }
  }

  it('reads with your ssh through fixed options, your agent and home, and never the outbound fetch', async () => {
    const { git, options, args, env } = await sshFixture()
    const authorize = vi.fn<AuthorizeGit>(async () => undefined)
    const found = await findExternalPluginSource(` ${address} `, options, authorize)
    expect(authorize).toHaveBeenCalledWith(address, 'HEAD')
    expect(found.source).toEqual({ kind: 'git', repository: address, ref: 'HEAD', commit: git('rev-parse', 'HEAD') })
    expect(found.packages[0]?.version).toBe('1.0.0')
    expect((await readExternalPlugin(found.source, '', options)).bundle.files[0]?.content).toBe('Over SSH.')
    const given = await args()
    for (const option of [
      'BatchMode=yes',
      'StrictHostKeyChecking=yes',
      'ForwardAgent=no',
      'ClearAllForwardings=yes',
      'PermitLocalCommand=no',
    ])
      expect(given.join(' ')).toContain(`-o ${option}`)
    expect(given.slice(-2)).toEqual(['git@git.example.test', "git-upload-pack 'team/plugins.git'"])
    const environment = await env()
    expect(environment).toContain(`SSH_AUTH_SOCK=${options.ssh.env.SSH_AUTH_SOCK}`)
    expect(environment).toContain(`HOME=${options.home}`)
    expect(environment).toContain('SSH_ASKPASS_REQUIRE=never')
    expect(environment.some(line => line.startsWith('LATCH_API_KEY='))).toBe(false)
    expect(noNetwork).not.toHaveBeenCalled()
  })

  it('gives fixed reasons for a refused key and an unknown host key, and refuses SSH without the system ssh', async () => {
    const denied = await sshFixture('denied')
    await expect(findExternalPluginSource(address, denied.options, async () => undefined)).rejects.toMatchObject({
      code: 'plugin-external-ssh-denied',
    })
    const unknown = await sshFixture('host-key')
    await expect(findExternalPluginSource(address, unknown.options, async () => undefined)).rejects.toMatchObject({
      code: 'plugin-external-ssh-host-key',
    })
    const { ssh: _, ...withoutSsh } = denied.options
    await expect(findExternalPluginSource(address, withoutSsh, async () => undefined)).rejects.toMatchObject({
      code: 'plugin-external-ssh-missing',
    })
    await expect(
      findExternalPluginSource(
        address,
        { ...denied.options, ssh: { ...denied.options.ssh, program: join(denied.options.home, 'missing') } },
        async () => undefined,
      ),
    ).rejects.toMatchObject({ code: 'plugin-external-ssh-missing' })
  })

  it('stops a fetch whose pack is larger than the transfer limit', { timeout: 60_000 }, async () => {
    const { served, git, options } = await sshFixture()
    // Each file is under the 16 MiB object limit and both under the 64 MiB expanded limit: only the pack is too large.
    await write(served, 'large-1.bin', randomBytes(9 * 1024 * 1024))
    await write(served, 'large-2.bin', randomBytes(9 * 1024 * 1024))
    git('add', 'large-1.bin', 'large-2.bin')
    git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'large')
    const source = { kind: 'git', repository: address, ref: 'HEAD', commit: git('rev-parse', 'HEAD') } as const
    await expect(readExternalPlugin(source, '', options)).rejects.toMatchObject({ code: 'plugin-external-limit' })
  })

  it('keeps an SSH address as typed and refuses option-like, traversing or secret-looking ones', () => {
    for (const value of [
      address,
      'ssh://git@git.example.test:2222/team/plugins.git',
      'git.example.test:team/plugins',
      'deploy@host-alias:插件/仓库.git',
    ])
      expect(parseGitRepository(value)).toBe(value)
    for (const value of [
      '-oProxyCommand=touch@git.example.test:team/plugins.git',
      'git@-oProxyCommand=x:team/plugins.git',
      'git@git.example.test:-u/plugins.git',
      'git@git.example.test:team/../plugins.git',
      "git@git.example.test:team/plu'gins.git",
      'git@git.example.test:team/plu gins.git',
      'git@git.example.test:team/%2e%2e/plugins.git',
      'ssh://git:password@git.example.test/team/plugins.git',
      'ssh://git@git.example.test:0/team/plugins.git',
      'name:value',
      `git@git.example.test:team/sk-${'x'.repeat(24)}.git`,
    ])
      expect(parseGitRepository(value)).toBeUndefined()
  })
})
