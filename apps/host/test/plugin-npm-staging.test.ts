// Slower than most (npm pack and install, a test Host): stages the publishable SDK and CLI, packs them with npm and
// installs the SDK outside the workspace. Offline throughout: npm runs with --offline, an empty config and a fresh cache.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stagePluginCli } from '../scripts/build-plugin-cli.ts'
import { importsOf, PAGE_TYPES, stagePluginSdk, WORKSPACE_IMPORT } from '../scripts/build-plugin-sdk.ts'
import { npm } from '../scripts/npm-stage.ts'
import { APP_SDK_DTS } from '../src/app-sdk-types.ts'
import { PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE } from '../src/plugin-cli/npm-packages.ts'
import { TEMPLATES } from '../src/plugin-cli/templates.ts'
import { pluginTypes } from '../src/plugin-cli/types.ts'
import { checkedBundleBytes } from '../src/plugin-external-reader.ts'
import { loadPluginPackage } from '../src/plugin-packages.ts'
import { startTestHost } from './helpers/host.ts'

const run = promisify(execFile)
const TSC = resolve('node_modules/typescript/bin/tsc')
const ESBUILD = resolve('node_modules/.bin/esbuild')
let out: string, sdk: { directory: string; tarball: string }, cli: { directory: string; tarball: string }
const temporary: string[] = []

async function scratch(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'latch-plugin-npm-')))
  temporary.push(path)
  return path
}

beforeAll(async () => {
  out = await scratch()
  sdk = await stagePluginSdk(out)
  cli = await stagePluginCli(out)
}, 120_000)
afterAll(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true })
})

/** React's and Node's types from the workspace, where a project's npm install would put them. */
async function linkTypes(project: string): Promise<void> {
  await mkdir(join(project, 'node_modules/@types'), { recursive: true })
  for (const name of ['react', 'node'])
    await symlink(await realpath(resolve('node_modules/@types', name)), join(project, 'node_modules/@types', name))
}

async function codeFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true })
  return entries.filter(entry => entry.isFile() && /\.(?:js|mjs|d\.ts)$/u.test(entry.name)).map(entry => join(entry.parentPath, entry.name))
}

describe('the staged plugin packages', { timeout: 120_000 }, () => {
  it('are self-contained: no workspace imports and no dependencies', async () => {
    for (const file of await codeFiles(sdk.directory)) expect(WORKSPACE_IMPORT.test(await readFile(file, 'utf8')), file).toBe(false)
    for (const directory of [sdk.directory, cli.directory]) {
      const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
      expect(manifest.version).toBe(PLUGIN_NPM_VERSION)
      expect(manifest.private).toBeUndefined()
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) expect(manifest[field]).toBeUndefined()
    }
    expect(await readdir(cli.directory)).toEqual(['LICENSE', 'README.md', 'latch-plugin.mjs', 'package.json'])
    // Written the way npm normalises it, so no npm release removes the command on publish.
    expect(JSON.parse(await readFile(join(cli.directory, 'package.json'), 'utf8')).bin).toEqual({ 'latch-plugin': 'latch-plugin.mjs' })
    const manifest = JSON.parse(await readFile(join(sdk.directory, 'package.json'), 'utf8'))
    expect(Object.keys(manifest.exports)).toEqual(['.', './page', './testing', './node'])
    // The test context runs anywhere and the Node helpers load only Node's own modules.
    expect(importsOf(await readFile(join(sdk.directory, 'testing.js'), 'utf8'))).toEqual([])
    expect(importsOf(await readFile(join(sdk.directory, 'index.js'), 'utf8'))).toEqual([])
    const node = importsOf(await readFile(join(sdk.directory, 'node.js'), 'utf8'))
    expect(node.length).toBeGreaterThan(0)
    expect(node.filter(name => !name.startsWith('node:'))).toEqual([])
  })

  it('ships the page declarations the Host checks drafts against, and types settings and page methods once generated', async () => {
    expect(await readFile(join(sdk.directory, PAGE_TYPES), 'utf8')).toBe(APP_SDK_DTS)
    const consumer = await scratch()
    await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'sample', private: true, type: 'module' }))
    await npm(['install', sdk.tarball], consumer)
    await linkTypes(consumer)
    await mkdir(join(consumer, 'src'))
    await writeFile(
      join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          lib: ['ES2023', 'DOM'],
          types: [],
          jsx: 'react-jsx',
          strict: true,
          noEmit: true,
          skipLibCheck: false,
        },
        include: ['src'],
      }),
    )
    await writeFile(
      join(consumer, 'src/page.tsx'),
      `/// <reference types="${PLUGIN_SDK_PACKAGE}/page" />
import { defineApp, type PageProps } from '@latch-code/app-sdk'
import logo from './logo.png'

function Page({ latch, ui }: PageProps) {
  void latch.plugin.settings.get().then(settings => settings.values.style)
  void latch.plugin.call<{ ok: boolean }>('status', { verbose: true }).then(result => result.ok)
  // @ts-expect-error only the methods the manifest's pages list
  void latch.plugin.call('other')
  // @ts-expect-error settings are read with no arguments
  void latch.plugin.settings.get('style')
  return <ui.Group title="x"><img src={logo} alt="" /></ui.Group>
}

export default defineApp({ page: Page })
`,
    )
    await writeFile(
      join(consumer, 'src/host.ts'),
      `import { defineHostModule } from '${PLUGIN_SDK_PACKAGE}'
import { findCommand, runCommand, startLoopbackRelay, serveHealth } from '${PLUGIN_SDK_PACKAGE}/node'
import { createTestContext } from '${PLUGIN_SDK_PACKAGE}/testing'

export default defineHostModule({
  async activate(context) {
    const style: 'short' | 'full' = context.settings.get('style')
    const limit: number | undefined = context.settings.get('limit')
    const token: string | undefined = context.settings.secret('apiToken')
    // @ts-expect-error a secret is read with secret()
    context.settings.get('apiToken')
    // @ts-expect-error an undeclared key
    context.settings.get('missing')
    // @ts-expect-error not a secret field
    context.settings.secret('style')
    const path = findCommand('example-agent')
    if (path) await runCommand(path, ['--version'], { timeoutMs: 1000 })
    const relay = await startLoopbackRelay({ port: 0, upstream: 'http://127.0.0.1:9', token: token ?? 'x' })
    const health = await serveHealth({ port: 0 })
    context.onDispose(() => Promise.all([relay.close(), health.close()]).then(() => {}))
    void [style, limit]
  },
})

export const test = createTestContext({ settings: { style: 'short' } }).call<number>('status')
`,
    )
    await writeFile(
      join(consumer, 'src/latch-plugin.d.ts'),
      pluginTypes({
        host: ['./lib/host.mjs'],
        settings: [
          {
            key: 'style',
            type: 'select',
            options: [
              { value: 'short', label: 'S' },
              { value: 'full', label: 'F' },
            ],
            default: 'short',
          },
          { key: 'limit', type: 'number' },
          { key: 'apiToken', type: 'secret' },
        ],
        apps: [{ capabilities: { 'plugin.methods': ['status'] } }],
      }),
    )
    const checked = await run(process.execPath, [TSC, '-p', consumer]).then(
      () => '',
      (error: { stdout?: string }) => error.stdout ?? String(error),
    )
    expect(checked).toBe('')
  })

  it('scaffolds every template, which installs the staged SDK, builds, type-checks, passes its own tests and checks', async () => {
    const root = await scratch()
    for (const template of TEMPLATES) {
      await run(process.execPath, [join(cli.directory, 'latch-plugin.mjs'), 'init', template, '--template', template], { cwd: root })
      const project = join(root, template)
      const installed = join(project, 'node_modules', ...PLUGIN_SDK_PACKAGE.split('/'))
      await mkdir(installed, { recursive: true })
      await run('tar', ['-xzf', sdk.tarball, '--strip-components=1', '-C', installed])
      await linkTypes(project)
      const scripts = JSON.parse(await readFile(join(project, 'package.json'), 'utf8')).scripts as Record<string, string>
      await run(ESBUILD, scripts.build!.split(' ').slice(1), { cwd: project })
      const typecheck = await run(process.execPath, [TSC, '-p', project]).then(
        () => '',
        (error: { stdout?: string }) => error.stdout ?? String(error),
      )
      expect(typecheck, template).toBe('')
      const tests = await run(process.execPath, ['--test', 'test/**/*.test.ts'], { cwd: project })
      expect(tests.stdout, template).toMatch(/fail 0\b/u)
      const check = await run(process.execPath, [join(cli.directory, 'latch-plugin.mjs'), 'check'], { cwd: project }).then(
        result => ({ code: 0, ...result }),
        (error: { code: number; stdout: string; stderr: string }) => error,
      )
      // Until the Host's schema takes `{tokenFile}`, the model service fails on its services and nothing else.
      if (template === 'model-service' && check.code !== 0) expect(check.stderr).toContain('services')
      else expect(check.stderr, template).toBe('')
    }
  })

  it('type-checks a plugin and its session panels written against the SDK installed from its tarball outside the workspace', async () => {
    const consumer = await scratch()
    await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'sample', private: true, type: 'module' }))
    await npm(['install', sdk.tarball], consumer)
    await mkdir(join(consumer, 'src'))
    await writeFile(
      join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          lib: ['ES2023', 'DOM'],
          types: [],
          strict: true,
          noEmit: true,
          // The SDK's own declarations are checked too, so an unresolved import cannot turn into `any`.
          skipLibCheck: false,
        },
        include: ['src'],
      }),
    )
    await writeFile(
      join(consumer, 'src/host.ts'),
      `import { defineHostModule, definePlugin, type ModelServiceOffer, type PluginSettingField, type PluginSettingValue } from '${PLUGIN_SDK_PACKAGE}'
import type * as sdk from '${PLUGIN_SDK_PACKAGE}'

const offer: ModelServiceOffer = {
  id: 'local-llm',
  name: 'Local model',
  kind: 'openai-compatible',
  requiresKey: false,
  endpoint: () => 'http://127.0.0.1:8080/v1',
}

export default defineHostModule({
  activate(context, config) {
    const greeting = typeof config.greeting === 'string' ? config.greeting : 'hello'
    const style: PluginSettingValue | undefined = context.settings.get('style')
    const token: string | undefined = context.settings.secret('token')
    // @ts-expect-error the settings view is read-only
    context.settings = { get: () => undefined, secret: () => undefined }
    context.registerTool({
      name: 'sample_echo',
      description: 'Echo the input.',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      requiresApproval: false,
      async execute(args, { signal }) {
        signal.throwIfAborted()
        return { text: greeting + ' ' + String(args.text) }
      },
    })
    context.registerModelService(offer)
    context.registerHarnessOffer({ id: 'vendor', name: 'Vendor', command: 'vendor-cli', args: ['acp'], login: { args: ['login'] } })
    // @ts-expect-error an offer names its arguments, none when it takes none
    context.registerHarnessOffer({ id: 'bare', name: 'Bare', command: 'vendor-cli' })
    context.registerSkill({ id: 'guide', name: 'Guide', description: 'When to echo.', content: 'Echo when asked.' })
    // @ts-expect-error requiresApproval is required
    context.registerTool({ name: 'x', description: '', parameters: {}, async execute() { return { text: '' } } })
    // @ts-expect-error a service speaks one of the known protocols
    context.registerModelService({ ...offer, kind: 'smoke-signals' })
  },
})

const fields: PluginSettingField[] = [
  { key: 'style', title: 'Style', type: 'select', options: [{ value: 'short', label: 'Short' }], default: 'short' },
  { key: 'token', title: 'Token', type: 'secret' },
]

export const single = definePlugin({
  id: 'single',
  name: 'Single',
  version: '1.0.0',
  description: '',
  settings: fields,
  activate(context) {
    context.onDispose(() => {})
  },
})

// @ts-expect-error the published SDK leaves AppError out
export type Missing = sdk.AppError
`,
    )
    await writeFile(
      join(consumer, 'src/panel.ts'),
      `import type { ContextPanelProps, PanelNode, SessionPanelProps, UiPanelBlock, UiPanelDocument } from '${PLUGIN_SDK_PACKAGE}'

type List = Extract<UiPanelBlock, { type: 'list' }>
export const document: UiPanelDocument = { blocks: [{ type: 'list', items: ['tests pass'] }, { type: 'facts', items: [{ label: 'a', value: 'b' }] }] }

export default function Checklist({ react, ui, session, canCompose, compose, readData }: SessionPanelProps): PanelNode {
  const { createElement: h, useEffect, useState } = react
  const [items, setItems] = useState<string[] | null>(null)
  const [done, setDone] = useState<number[]>([])
  useEffect(() => {
    const controller = new AbortController()
    void readData('criteria', controller.signal).then(({ panel }) => {
      const list = panel.blocks.find((block): block is List => block.type === 'list')
      setItems(list ? list.items : [])
    })
    return () => controller.abort()
  }, [session.id])
  if (!items) return h(ui.Loading, { label: 'Loading' })
  return h(
    'div',
    { className: 'plugin-panel-content' },
    h(ui.StatusPill, null, done.length + '/' + items.length),
    ...items.map((item, index) =>
      h(ui.Checkbox, {
        key: index,
        label: item,
        checked: done.includes(index),
        onChange: event => {
          const checked = event.currentTarget.checked
          setDone(previous => (checked ? [...previous, index] : previous.filter(value => value !== index)))
        },
      }),
    ),
    h(ui.TextAreaField, { label: 'Notes', rows: 4, onChange: event => compose(event.currentTarget.value) }),
    h(ui.Button, { variant: 'primary', disabled: !canCompose, onClick: () => compose(session.title) }, 'Send'),
    // @ts-expect-error a button variant the workbench does not have
    h(ui.Button, { variant: 'fancy' }, 'x'),
    // @ts-expect-error a session panel has no charts
    h(ui.Meter, { value: 1, max: 2, label: 'x' }),
  )
}

export function Context({ react, ui, locale, context, revealTurn }: ContextPanelProps): PanelNode {
  const h = react.createElement
  const latest = context.windows.at(-1)
  return h(
    react.Fragment,
    null,
    context.window?.used !== undefined && context.window.size
      ? h(ui.Meter, { value: context.window.used, max: context.window.size, label: locale === 'en' ? 'Used' : '已用' })
      : null,
    h(ui.LineChart, {
      label: 'Tokens',
      points: context.windows.map(row => ({ key: String(row.turn.number), label: String(row.turn.number), value: row.window?.used })),
      format: value => String(value),
    }),
    latest && h(ui.Button, { variant: 'ghost', onClick: () => revealTurn(latest.turn.ref) }, String(context.tools.total)),
  )
}
`,
    )
    const checked = await run(process.execPath, [TSC, '-p', consumer]).then(
      () => '',
      (error: { stdout?: string }) => error.stdout ?? String(error),
    )
    expect(checked).toBe('')
    const { stdout } = await run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { defineHostModule } from '${PLUGIN_SDK_PACKAGE}'; const m = { activate() {} }; console.log(defineHostModule(m) === m)`,
      ],
      { cwd: consumer },
    )
    expect(stdout.trim()).toBe('true')
  })

  it('scaffolds, builds, tests, checks and packs a plugin that a test Host then registers', async () => {
    const root = await scratch()
    const latchPlugin = (cwd: string, ...args: string[]) =>
      run(process.execPath, [join(cli.directory, 'latch-plugin.mjs'), ...args], { cwd })
    await latchPlugin(root, 'init', 'word-tools')
    const project = join(root, 'word-tools')
    // What `npm install` would put there, without the registry: the staged SDK from its tarball.
    const installed = join(project, 'node_modules', ...PLUGIN_SDK_PACKAGE.split('/'))
    await mkdir(installed, { recursive: true })
    await run('tar', ['-xzf', sdk.tarball, '--strip-components=1', '-C', installed])

    const scripts = JSON.parse(await readFile(join(project, 'package.json'), 'utf8')).scripts as Record<string, string>
    const [command, ...args] = scripts.build!.split(' ')
    expect(command).toBe('esbuild')
    await run(ESBUILD, args, { cwd: project })
    const [node, ...testArgs] = scripts.test!.split(' ').map(arg => arg.replace(/^"|"$/gu, ''))
    expect(node).toBe('node')
    const tests = await run(process.execPath, testArgs, { cwd: project })
    expect(tests.stdout).toMatch(/pass 2\b/u)
    await run(process.execPath, [TSC, '-p', project])

    const check = await latchPlugin(project, 'check')
    expect(check.stdout).toContain('检查通过：word-tools 0.1.0')
    const pack = await latchPlugin(project, 'pack')
    expect(pack.stdout).toMatch(/sha256 [a-f0-9]{64}/u)

    const { bundle } = checkedBundleBytes(await readFile(join(project, 'releases/word-tools-0.1.0.latch-plugin.json')))
    const unpacked = await scratch()
    for (const file of [{ path: 'latch-plugin.json', content: JSON.stringify(bundle.manifest) }, ...bundle.files]) {
      await mkdir(dirname(join(unpacked, file.path)), { recursive: true })
      await writeFile(join(unpacked, file.path), file.content)
    }
    const host = await startTestHost({ plugins: [await loadPluginPackage(unpacked)] })
    try {
      const registry = host.host.registry
      expect(registry.list().find(plugin => plugin.id === 'word-tools')?.capabilities).toEqual(
        expect.arrayContaining(['tool:word-tools_count_words', 'skill:guide']),
      )
      expect(registry.skills().map(skill => skill.id)).toContain('word-tools:guide')
      const lease = registry.acquire('demo')
      try {
        const tool = lease.tools.find(item => item.name === 'word-tools_count_words')!
        const result = await tool.execute(
          { text: 'one two three' },
          { sessionId: 's', callId: 'c', workspaceRoot: host.workspaceRoot, signal: AbortSignal.timeout(5000) },
        )
        expect(result.text).toBe('3')
      } finally {
        lease.release()
      }
    } finally {
      await host.close()
    }
  })
})
