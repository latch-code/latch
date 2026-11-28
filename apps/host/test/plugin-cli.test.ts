import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginContext, ToolDefinition } from '@latch/sdk'
import { runPluginCli } from '../src/plugin-cli/cli.ts'
import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE } from '../src/plugin-cli/npm-packages.ts'
import { checkedBundleBytes, readExternalPlugin } from '../src/plugin-external-reader.ts'
import { loadPluginPackage } from '../src/plugin-packages.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true })
})
async function scratch(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'latch-plugin-cli-')))
  temporary.push(path)
  return path
}

async function cli(cwd: string, ...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [],
    err: string[] = []
  const code = await runPluginCli(argv, { cwd, out: line => out.push(line), err: line => err.push(line) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

/** The template's own build, with the workspace esbuild and the SDK taken from source instead of an installed package. */
async function buildProject(directory: string): Promise<void> {
  await build({
    absWorkingDir: directory,
    entryPoints: ['src/host.ts'],
    outfile: 'lib/host.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    alias: { [PLUGIN_SDK_PACKAGE]: resolve('packages/sdk/src/define.ts') },
    logLevel: 'silent',
  })
}

async function materialized(bytes: Buffer): Promise<string> {
  const { bundle } = checkedBundleBytes(bytes)
  const directory = await scratch()
  for (const file of [{ path: 'latch-plugin.json', content: JSON.stringify(bundle.manifest) }, ...bundle.files]) {
    await mkdir(dirname(join(directory, file.path)), { recursive: true })
    await writeFile(join(directory, file.path), file.content)
  }
  return directory
}

function recordingContext() {
  const tools: ToolDefinition[] = [],
    skills: string[] = []
  const context = {
    registerTool: (tool: ToolDefinition) => tools.push(tool),
    registerSkill: (skill: { id: string }) => skills.push(skill.id),
    registerClientPanel() {},
    registerUiPanel() {},
    onDispose() {},
  } as unknown as PluginContext
  return { context, tools, skills }
}

const reader = (dataDir: string) => ({
  fetch: async () => {
    throw new Error('no network')
  },
  dataDir,
})

describe('latch-plugin', () => {
  it('scaffolds a project that fails check until it is built, then checks, packs and loads', async () => {
    const root = await scratch()
    expect((await cli(root, 'init', 'Word Tools')).code).toBe(0)
    const project = join(root, 'Word Tools')
    const manifest = JSON.parse(await readFile(join(project, 'latch-plugin.json'), 'utf8'))
    expect(manifest).toMatchObject({ formatVersion: 1, id: 'word-tools', version: '0.1.0', host: ['./lib/host.mjs'] })
    const packageJson = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'))
    expect(packageJson.devDependencies).toMatchObject({
      [PLUGIN_SDK_PACKAGE]: PLUGIN_NPM_VERSION,
      [PLUGIN_CLI_PACKAGE]: PLUGIN_NPM_VERSION,
    })

    const unbuilt = await cli(project, 'check')
    expect(unbuilt.code).toBe(1)
    expect(unbuilt.err).toContain('lib/host.mjs')
    expect(unbuilt.err).toContain('npm run build')

    await buildProject(project)
    const checked = await cli(project, 'check')
    expect(checked.code).toBe(0)
    const revision = /修订 ([a-f0-9]{64})/u.exec(checked.out)![1]

    const packed = await cli(project, 'pack')
    expect(packed.code).toBe(0)
    const bytes = await readFile(join(project, 'releases/word-tools-0.1.0.latch-plugin.json'))
    expect(packed.out).toContain(`sha256 ${createHash('sha256').update(bytes).digest('hex')}`)
    expect(checkedBundleBytes(bytes).revision).toBe(revision)
    expect(JSON.parse(await readFile(join(project, 'releases/npm/package.json'), 'utf8'))).toEqual({
      name: 'latch-plugin-word-tools',
      version: '0.1.0',
      description: manifest.description,
      files: ['latch-plugin.json'],
    })
    expect((await readFile(join(project, 'releases/npm/latch-plugin.json'))).equals(bytes)).toBe(true)
    // 「导入文件…」 on this Mac reads the packed file through the same reader.
    const data = await scratch()
    expect(
      (
        await readExternalPlugin(
          { kind: 'local-bundle', file: join(project, 'releases/word-tools-0.1.0.latch-plugin.json') },
          '',
          reader(data),
        )
      ).revision,
    ).toBe(revision)

    const plugin = await loadPluginPackage(await materialized(bytes))
    const { context, tools, skills } = recordingContext()
    await plugin.activate(context)
    expect(skills).toEqual(['guide'])
    expect(tools.map(tool => tool.name)).toEqual(['word-tools_count_words'])
  })

  it('reports what the Host refuses: a secret, a build under dist/, a version that differs from package.json', async () => {
    const root = await scratch()
    await cli(root, 'init', 'p', '--id', 'probe')
    const project = join(root, 'p')
    await buildProject(project)
    await writeFile(join(project, 'SKILL.md'), `token lmg1.${'a'.repeat(43)}\n`)
    const secret = await cli(project, 'check')
    expect(secret.code).toBe(1)
    expect(secret.err).toContain('plugin-external-secret')

    await writeFile(join(project, 'SKILL.md'), 'ok\n')
    const manifest = JSON.parse(await readFile(join(project, 'latch-plugin.json'), 'utf8'))
    await mkdir(join(project, 'dist'))
    await writeFile(join(project, 'dist/host.mjs'), await readFile(join(project, 'lib/host.mjs')))
    await writeFile(join(project, 'latch-plugin.json'), JSON.stringify({ ...manifest, host: ['./dist/host.mjs'] }))
    expect((await cli(project, 'check')).code).toBe(1)

    await writeFile(join(project, 'latch-plugin.json'), JSON.stringify({ ...manifest, version: '0.2.0' }))
    const version = await cli(project, 'check')
    expect(version.code).toBe(1)
    expect(version.err).toContain('package.json 的 version')

    await writeFile(join(project, 'latch-plugin.json'), JSON.stringify({ ...manifest, id: 'not valid' }))
    expect((await cli(project, 'check')).err).toContain('latch-plugin.json id')
    expect((await cli(project, 'pack')).code).toBe(1)
  })

  it('refuses an ID the Host cannot load and a directory that is not empty', async () => {
    const root = await scratch()
    expect((await cli(root, 'init', 'a', '--id', 'bad id')).code).toBe(1)
    await mkdir(join(root, 'b'))
    await writeFile(join(root, 'b/keep.txt'), 'x')
    expect((await cli(root, 'init', 'b')).code).toBe(1)
    expect((await cli(root, 'unknown')).code).toBe(2)
  })

  it('keeps a workspace catalog in step with the packed bundles', async () => {
    const root = await scratch()
    expect((await cli(root, 'init', 'repo', '--workspace', '--id', 'notes', '--name', 'Notes')).code).toBe(0)
    const repo = join(root, 'repo'),
      project = join(repo, 'plugins/notes')
    await buildProject(project)
    expect((await cli(project, 'pack')).code).toBe(0)
    expect((await cli(repo, 'catalog', '--check')).code).toBe(1)
    expect((await cli(repo, 'catalog')).code).toBe(0)
    expect((await cli(repo, 'catalog', '--check')).code).toBe(0)
    const catalog = JSON.parse(await readFile(join(repo, 'latch.catalog.json'), 'utf8'))
    expect(catalog.plugins).toEqual([
      expect.objectContaining({
        id: 'notes',
        bundle: 'plugins/notes/releases/notes-0.1.0.latch-plugin.json',
        version: '0.1.0',
        name: 'Notes',
      }),
    ])
    // Adding this repository in Latch reads the entry, its digest included.
    const data = await scratch()
    const read = await readExternalPlugin({ kind: 'local-folder', directory: repo }, catalog.plugins[0].bundle, reader(data))
    expect(read.bundle.manifest.id).toBe('notes')

    for (const file of ['latch-plugin.json', 'package.json']) {
      const path = join(project, file)
      await writeFile(path, (await readFile(path, 'utf8')).replace('"version": "0.1.0"', '"version": "0.2.0"'))
    }
    expect((await cli(project, 'pack')).code).toBe(0)
    expect((await cli(repo, 'catalog', '--check')).code).toBe(1)
    expect((await cli(repo, 'catalog')).code).toBe(0)
    const updated = JSON.parse(await readFile(join(repo, 'latch.catalog.json'), 'utf8'))
    expect(updated.plugins).toEqual([expect.objectContaining({ id: 'notes', version: '0.2.0' })])
  })

  it('checks and packs a page project with its sources, as adding the folder in Latch reads it', async () => {
    const root = await scratch()
    const project = join(root, 'release-check')
    await cp(resolve('examples/release-check'), project, { recursive: true })
    const manifest = JSON.parse(await readFile(join(project, 'latch-app.json'), 'utf8'))
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'latch-plugin-release-check', version: manifest.version }))
    // Not a page source: stays out of the bundle, as the Host's walk of src/ leaves it out.
    await writeFile(join(project, 'src/notes.md'), 'draft\n')

    const checked = await cli(project, 'check')
    expect(checked.code, checked.err).toBe(0)
    expect(checked.out).not.toContain('执行摘要')
    const revision = /修订 ([a-f0-9]{64})/u.exec(checked.out)![1]
    const data = await scratch()
    const read = await readExternalPlugin({ kind: 'local-folder', directory: project }, '', reader(data))
    expect(read.revision).toBe(revision)
    expect(read.bundle.files.map(file => file.path)).toEqual(['src/checklist.ts', 'src/index.tsx', 'src/style.css'])

    expect((await cli(project, 'pack')).code).toBe(0)
    const bytes = await readFile(join(project, `releases/release-check-${manifest.version}.latch-plugin.json`))
    const packed = checkedBundleBytes(bytes)
    expect(packed.revision).toBe(revision)
    expect(packed.bundle.manifest).toMatchObject({ formatVersion: 2, id: 'release-check', apps: [{ entry: 'src/index.tsx' }] })
  })

  it('checks a package whose only code is a managed service script, as adding the folder in Latch reads it', async () => {
    const project = join(await scratch(), 'local-gateway')
    await mkdir(join(project, 'lib'), { recursive: true })
    await writeFile(join(project, 'lib/gateway.mjs'), 'process.exit(0)\n')
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'latch-plugin-local-gateway', version: '0.1.0' }))
    const manifest = {
      formatVersion: 1,
      id: 'local-gateway',
      name: 'Local gateway',
      version: '0.1.0',
      description: 'Runs a gateway',
      services: [
        {
          id: 'gateway',
          title: 'Gateway',
          script: './lib/gateway.mjs',
          args: ['--port', '{port}'],
          health: { path: '/healthz' },
          offers: [{ id: 'chat', name: 'Chat', kind: 'openai-compatible', path: '/v1', requiresKey: false }],
        },
      ],
    }
    await writeFile(join(project, 'latch-plugin.json'), JSON.stringify(manifest))

    const checked = await cli(project, 'check')
    expect(checked.code, checked.err).toBe(0)
    expect(checked.out).toContain('执行摘要')
    const revision = /修订 ([a-f0-9]{64})/u.exec(checked.out)![1]
    const read = await readExternalPlugin({ kind: 'local-folder', directory: project }, '', reader(await scratch()))
    expect(read.revision).toBe(revision)
    expect(read.bundle.files.map(file => file.path)).toEqual(['lib/gateway.mjs'])
  })

  it('reports what a page project lacks: a second manifest, its entry, a link under src/, a format 1 declaration', async () => {
    const root = await scratch()
    const project = join(root, 'page')
    await cp(resolve('examples/release-check'), project, { recursive: true })
    const manifest = JSON.parse(await readFile(join(project, 'latch-app.json'), 'utf8'))

    await writeFile(join(project, 'latch-plugin.json'), '{}')
    expect((await cli(project, 'check')).err).toContain('只能有一个')
    await rm(join(project, 'latch-plugin.json'))

    await writeFile(
      join(project, 'latch-app.json'),
      JSON.stringify({ ...manifest, apps: [{ ...manifest.apps[0], entry: 'src/main.tsx' }] }),
    )
    const missing = await cli(project, 'check')
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('缺少 src/main.tsx')
    expect(missing.err).not.toContain('npm run build')

    await writeFile(join(project, 'latch-app.json'), JSON.stringify({ ...manifest, formatVersion: 1 }))
    expect((await cli(project, 'check')).code).toBe(1)

    await writeFile(join(project, 'latch-app.json'), JSON.stringify(manifest))
    await symlink(join(project, 'src/style.css'), join(project, 'src/linked.css'))
    const linked = await cli(project, 'check')
    expect(linked.code).toBe(1)
    expect(linked.err).toContain('plugin-project-link')
  })
})
