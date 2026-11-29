import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE, PLUGIN_TOOLCHAIN } from './npm-packages.ts'
import { pluginTypes, TYPES_FILE } from './types.ts'

export interface ProjectNames {
  id: string
  name: string
  /** The npm package name `pack` writes into npm/package.json. */
  npmName: string
}

/** What `latch-plugin init --template <name>` scaffolds; `basic` without the flag. */
export const TEMPLATES = ['basic', 'settings-page', 'model-service', 'cli-harness'] as const
export type TemplateName = (typeof TEMPLATES)[number]
export const isTemplate = (name: string): name is TemplateName => (TEMPLATES as readonly string[]).includes(name)

/** Where the template builds its host module. Not under dist/, build/ or node_modules/: the Host skips those in sources. */
const HOST_OUTPUT = 'lib/host.mjs'
const SERVICE_OUTPUT = 'lib/server.mjs'
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const PAGE_TYPES = `/// <reference types="${PLUGIN_SDK_PACKAGE}/page" />`

/** A directory name turned into a plugin ID: lowercase letters, digits and hyphens, at most 64 characters. */
export function projectId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '')
    .slice(0, 64)
    .replace(/[-_]+$/u, '')
}

export const npmNameFor = (id: string) => `latch-plugin-${id.toLowerCase().replace(/_/gu, '-')}`

/** The basic template's manifest; `init` checks the ID and name with it, whatever the template. */
export function pluginManifest({ id, name }: ProjectNames) {
  return {
    formatVersion: 1 as const,
    id,
    name,
    version: '0.1.0',
    description: `${name}：统计一段文字的字数，并附带一份使用说明。`,
    host: [`./${HOST_OUTPUT}`],
    skills: [{ id: 'guide', name: `${name} 使用说明`, description: '什么时候调用字数统计工具。', file: 'SKILL.md' }],
  }
}

interface Template {
  manifest: Record<string, unknown>
  /** The files besides package.json, latch-plugin.json, the generated types, README.md and .gitignore. */
  files: Record<string, string>
  build: string
  /** tsconfig.json's include and the extra compiler options. */
  include: string[]
  compilerOptions?: Record<string, unknown>
  devDependencies?: Record<string, string>
  readme: string
}

const HOST_BUILD = (entry: string) => `esbuild ${entry} --bundle --platform=node --format=esm --target=node22 --outfile=${HOST_OUTPUT}`
const PAGE_COMPILER_OPTIONS = { jsx: 'react-jsx', lib: ['ES2023', 'DOM', 'DOM.Iterable'] }

function basic(names: ProjectNames): Template {
  const tool = `${names.id.slice(0, 52)}_count_words`
  return {
    manifest: pluginManifest(names),
    build: HOST_BUILD('src/host.ts'),
    include: ['src'],
    files: {
      'src/host.ts': `import { defineHostModule } from '${PLUGIN_SDK_PACKAGE}'

export function countWords(text: string): number {
  return text.split(/\\s+/u).filter(Boolean).length
}

export default defineHostModule({
  activate(context) {
    context.registerTool({
      name: '${tool}',
      title: '统计字数',
      description: 'Count the words of a text.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'The text to count.' } },
        required: ['text'],
        additionalProperties: false,
      },
      requiresApproval: false,
      async execute(args) {
        if (typeof args.text !== 'string') throw new Error('text must be a string')
        return { text: String(countWords(args.text)) }
      },
    })
  },
})
`,
      'SKILL.md': `# ${names.name} 使用说明

需要知道一段文字有多少个词时，调用 \`${tool}\`，把原文放在 \`text\` 里。结果是一个整数。
`,
      'test/host.test.ts': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTestContext } from '${PLUGIN_SDK_PACKAGE}/testing'
import plugin, { countWords } from '../src/host.ts'

test('counts the words of a text', () => {
  assert.equal(countWords(' one two  three '), 3)
})

test('registers the tool', async () => {
  const context = createTestContext()
  await plugin.activate(context, context.config)
  assert.deepEqual(context.tools.map(tool => tool.name), ['${tool}'])
  const result = await context.tools[0]!.execute(
    { text: 'a b' },
    { sessionId: 'test', callId: 'test', workspaceRoot: process.cwd(), signal: AbortSignal.timeout(5000) },
  )
  assert.equal(result.text, '2')
})
`,
    },
    readme: `一个工具与一份技能：\`src/host.ts\` 注册工具，\`SKILL.md\` 告诉 Agent 什么时候用它。`,
  }
}

function settingsPage(names: ProjectNames): Template {
  return {
    manifest: {
      formatVersion: 2,
      id: names.id,
      name: names.name,
      version: '0.1.0',
      description: `${names.name}：插件自己的设置页，读取选项并调用插件的 Host 方法。`,
      requires: { appSdk: '^1' },
      host: [`./${HOST_OUTPUT}`],
      settings: [
        { key: 'greeting', title: '问候语', type: 'text', default: '你好' },
        {
          key: 'style',
          title: '风格',
          type: 'select',
          options: [
            { value: 'short', label: '简短' },
            { value: 'full', label: '完整' },
          ],
          default: 'short',
        },
        { key: 'apiToken', title: '访问令牌', type: 'secret', description: '只在这台电脑上填写，页面拿不到它的值。' },
      ],
      apps: [
        {
          id: 'settings',
          title: '设置',
          icon: 'settings',
          entry: 'src/settings.tsx',
          placement: 'settings',
          dataVersion: 1,
          capabilities: { 'plugin.methods': ['view'], 'plugin.settings': 'write' },
        },
      ],
    },
    build: HOST_BUILD('host/host.ts'),
    include: ['host', 'src'],
    compilerOptions: PAGE_COMPILER_OPTIONS,
    devDependencies: { '@types/react': PLUGIN_TOOLCHAIN['@types/react'] },
    files: {
      'host/host.ts': `import { defineHostModule } from '${PLUGIN_SDK_PACKAGE}'

/** What the settings page shows. Never a secret's value: the page only learns whether one is set. */
export interface Greeting {
  text: string
  tokenSet: boolean
}

export function greet(greeting: string, style: 'short' | 'full', name: string): string {
  const who = name.trim() || '朋友'
  return style === 'full' ? \`\${greeting}，\${who}。今天也顺利。\` : \`\${greeting}，\${who}\`
}

export default defineHostModule({
  activate(context) {
    // Typed by src/latch-plugin.d.ts (latch-plugin types): a saved change activates the module again with new values.
    const greeting = context.settings.get('greeting')
    const style = context.settings.get('style')
    const tokenSet = context.settings.secret('apiToken') !== undefined
    context.registerMethod({
      name: 'view',
      access: 'view',
      local: false,
      async run(input): Promise<Greeting> {
        const name = typeof input === 'object' && input !== null && 'name' in input && typeof input.name === 'string' ? input.name : ''
        if (name.length > 80) throw new Error('名字太长了')
        return { text: greet(greeting, style, name), tokenSet }
      },
    })
  },
})
`,
      'src/settings.tsx': `${PAGE_TYPES}
import { useEffect, useState } from 'react'
import { AppBridgeError, defineApp, type AppPluginSettings, type PageProps } from '@latch-code/app-sdk'

const STYLES = [
  { value: 'short', label: '简短' },
  { value: 'full', label: '完整' },
]

function failure(cause: unknown): string {
  return cause instanceof AppBridgeError ? cause.message : '出错了'
}

function Settings({ latch, ui }: PageProps) {
  const [settings, setSettings] = useState<AppPluginSettings>()
  const [name, setName] = useState('')
  const [reply, setReply] = useState('')
  const [error, setError] = useState('')
  const writable = latch.host.info().canRun

  useEffect(() => {
    latch.plugin.settings.get().then(setSettings, cause => setError(failure(cause)))
  }, [])

  async function preview() {
    try {
      const result = await latch.plugin.call<{ text: string; tokenSet: boolean }>('view', { name })
      setReply(result.tokenSet ? result.text : \`\${result.text}（还没有访问令牌）\`)
      setError('')
    } catch (cause) {
      setError(failure(cause))
    }
  }

  async function setStyle(style: string) {
    if (!settings) return
    try {
      // Saving activates the Host module again; the next call reads the new value.
      setSettings(await latch.plugin.settings.set({ style }, settings.revision))
    } catch (cause) {
      setError(failure(cause))
      setSettings(await latch.plugin.settings.get())
    }
  }

  if (!settings) return error ? <ui.Notice tone="error">{error}</ui.Notice> : <ui.Loading label="读取选项" />
  const style = String(settings.values.style ?? settings.fields.find(field => field.key === 'style')?.default ?? 'short')
  return (
    <ui.Group title="问候">
      <ui.Segmented label="风格" value={style} options={STYLES} onChange={value => void setStyle(value)} disabled={!writable} />
      <ui.Row title="访问令牌" description={settings.secrets.apiToken?.set ? '已设置' : '未设置'}>
        <ui.Button size="sm" variant="outline" onClick={() => void latch.plugin.settings.edit('apiToken')}>
          修改
        </ui.Button>
      </ui.Row>
      <ui.TextField label="名字" value={name} onChange={setName} maxLength={80} />
      <ui.Button variant="primary" onClick={() => void preview()}>
        预览
      </ui.Button>
      {reply ? <ui.Row title={reply} /> : null}
      {error ? <ui.Notice tone="error">{error}</ui.Notice> : null}
    </ui.Group>
  )
}

export default defineApp({ page: Settings })
`,
      'test/host.test.ts': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTestContext } from '${PLUGIN_SDK_PACKAGE}/testing'
import plugin from '../host/host.ts'

test('the view method greets with the saved options', async () => {
  const context = createTestContext({ settings: { greeting: 'Hello', style: 'full' }, secrets: { apiToken: 'example-not-a-token' } })
  await plugin.activate(context, context.config)
  assert.deepEqual(await context.call('view', { name: 'Ada' }, { local: false }), { text: 'Hello，Ada。今天也顺利。', tokenSet: true })
  await assert.rejects(context.call('view', { name: 'x'.repeat(81) }), { code: 'failed', message: '名字太长了' })
})
`,
    },
    readme: `一个设置页：\`host/host.ts\` 注册 \`view\` 方法并读取选项，\`src/settings.tsx\` 是 \`placement: "settings"\` 的页面，显示在「设置 › 插件」这个插件的详情顶部。页面用 \`latch.plugin.settings\` 读写普通选项、打开访问令牌的编辑框，用 \`latch.plugin.call('view')\` 调用方法；能力写在清单的 \`plugin.methods\` 与 \`plugin.settings\`。包里只带页面的入口文件，页面要写在这一个文件里；Host 模块的源码放在 \`host/\`，不放进 \`src/\`。`,
  }
}

function modelService(names: ProjectNames): Template {
  return {
    manifest: {
      formatVersion: 1,
      id: names.id,
      name: names.name,
      version: '0.1.0',
      description: `${names.name}：在这台电脑上运行一个 OpenAI 兼容的本机模型服务示例。`,
      services: [
        {
          id: 'models',
          title: '本机模型服务',
          script: `./${SERVICE_OUTPUT}`,
          args: ['--port', '{port}', '--token-file', '{tokenFile}'],
          health: { path: '/healthz' },
          offers: [{ id: 'local', name: names.name.slice(0, 80), kind: 'openai-compatible', path: '/v1' }],
        },
      ],
    },
    build: `esbuild service/server.ts --bundle --platform=node --format=esm --target=node22 --outfile=${SERVICE_OUTPUT}`,
    include: ['service', 'src'],
    compilerOptions: { types: ['node'] },
    devDependencies: { '@types/node': PLUGIN_TOOLCHAIN['@types/node'] },
    files: {
      'service/models.ts': `import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'

/** The models the service answers with: replace them with what your server really runs. */
export const MODELS = [{ id: 'example-small', object: 'model', created: 0, owned_by: 'example' }]

const digest = (text: string) => createHash('sha256').update(text).digest()

/** An OpenAI-compatible server that answers \`GET /v1/models\` to requests carrying \`token\`; \`/healthz\` needs none. */
export function modelServer(token: string): Server {
  const expected = digest(token)
  return createServer((req, res) => {
    req.resume()
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    }
    if (path === '/healthz') return send(200, { ok: true })
    const header = req.headers.authorization ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    // Compared in constant time, so the answer's timing does not tell how much of a guess was right.
    if (!timingSafeEqual(digest(given), expected)) return send(401, { error: { message: 'unauthorized', type: 'invalid_request_error' } })
    if (req.method === 'GET' && path === '/v1/models') return send(200, { object: 'list', data: MODELS })
    send(404, { error: { message: 'not found', type: 'invalid_request_error' } })
  })
}
`,
      'service/server.ts': `// The managed service Latch starts: \`node lib/server.mjs --port <port> --token-file <file>\` (see latch-plugin.json).
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { modelServer } from './models.ts'

const { values } = parseArgs({ options: { port: { type: 'string' }, 'token-file': { type: 'string' } } })
const port = Number(values.port)
const file = values['token-file']
if (!Number.isInteger(port) || port <= 0 || !file) {
  console.error('usage: server.mjs --port <port> --token-file <file>')
  process.exit(2)
}
// The token is read from the file Latch wrote, never taken from an argument or a variable, and never logged.
const token = readFileSync(file, 'utf8').trim()
if (!token) {
  console.error('the token file is empty')
  process.exit(2)
}
const server = modelServer(token)
server.listen(port, '127.0.0.1')
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`,
      'test/models.test.ts': `import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { modelServer } from '../service/models.ts'

test('lists the models only to a request with the token', async () => {
  const server = modelServer('example-not-a-token')
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = \`http://127.0.0.1:\${(server.address() as AddressInfo).port}\`
  try {
    assert.equal((await fetch(\`\${base}/healthz\`)).status, 200)
    assert.equal((await fetch(\`\${base}/v1/models\`)).status, 401)
    assert.equal((await fetch(\`\${base}/v1/models\`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
    const listed = await fetch(\`\${base}/v1/models\`, { headers: { authorization: 'Bearer example-not-a-token' } })
    assert.equal(listed.status, 200)
    assert.equal((await listed.json()).data[0].id, 'example-small')
  } finally {
    server.close()
  }
})
`,
    },
    readme: `一个托管服务：Latch 用自己的 Node 运行 \`${SERVICE_OUTPUT}\`，传入端口与令牌文件（\`{port}\`、\`{tokenFile}\`），轮询 \`/healthz\`，并把 \`/v1\` 作为「插件提供」的模型服务交给人添加。服务只回答带这个令牌的请求。\`service/models.ts\` 只回答 \`GET /v1/models\`，接上真正的模型时在这里补上 \`/v1/chat/completions\`。`,
  }
}

function cliHarness(names: ProjectNames): Template {
  return {
    manifest: {
      formatVersion: 2,
      id: names.id,
      name: names.name,
      version: '0.1.0',
      description: `${names.name}：把这台电脑上的 example-agent 提供为 Harness，并在设置页显示安装状态与登录。`,
      requires: { appSdk: '^1' },
      host: [`./${HOST_OUTPUT}`],
      harnesses: [
        {
          id: 'example',
          name: 'Example Agent',
          description: 'example-agent 的 ACP 模式',
          command: 'example-agent',
          args: ['acp'],
          login: { args: ['login'] },
          install: '先安装 example-agent 并确认它在 PATH 上，再回到这里添加。',
        },
      ],
      apps: [
        {
          id: 'settings',
          title: '设置',
          icon: 'terminal',
          entry: 'src/settings.tsx',
          placement: 'settings',
          dataVersion: 1,
          capabilities: { 'plugin.methods': ['status'], 'plugin.settings': 'write' },
        },
      ],
    },
    build: HOST_BUILD('host/host.ts'),
    include: ['host', 'src'],
    compilerOptions: PAGE_COMPILER_OPTIONS,
    devDependencies: { '@types/react': PLUGIN_TOOLCHAIN['@types/react'] },
    files: {
      'host/host.ts': `import { defineHostModule } from '${PLUGIN_SDK_PACKAGE}'
import { runCommand } from '${PLUGIN_SDK_PACKAGE}/node'

export const COMMAND = 'example-agent'

/** Whether the program is installed and the version it reports; never its path, which names the person's folders. */
export interface AgentStatus {
  installed: boolean
  version?: string
}

/** \`find\` is \`context.findCommand\`: the Host's own lookup, which also sees the person's login-shell PATH. */
export async function agentStatus(find: (name: string) => string | undefined, signal?: AbortSignal): Promise<AgentStatus> {
  const path = find(COMMAND)
  if (!path) return { installed: false }
  const result = await runCommand(path, ['--version'], { timeoutMs: 5000, maxOutputBytes: 4096, ...(signal ? { signal } : {}) })
  const version = result.code === 0 ? result.stdout.trim().split('\\n')[0]?.slice(0, 80) : undefined
  return version ? { installed: true, version } : { installed: true }
}

export default defineHostModule({
  activate(context) {
    context.registerMethod({
      name: 'status',
      access: 'view',
      timeoutMs: 10_000,
      run: (_input, { signal }) => agentStatus(name => context.findCommand(name), signal),
    })
  },
})
`,
      'src/settings.tsx': `${PAGE_TYPES}
import { useEffect, useState } from 'react'
import { AppBridgeError, defineApp, type AppPluginStatus, type PageProps } from '@latch-code/app-sdk'

/** The \`id\` of the \`harnesses\` entry in latch-plugin.json. */
const HARNESS = 'example'

function Settings({ latch, ui }: PageProps) {
  const [agent, setAgent] = useState<{ installed: boolean; version?: string }>()
  const [status, setStatus] = useState<AppPluginStatus>()
  const [error, setError] = useState('')

  async function refresh() {
    try {
      const [own, plugin] = await Promise.all([latch.plugin.call<{ installed: boolean; version?: string }>('status'), latch.plugin.status()])
      setAgent(own)
      setStatus(plugin)
      setError('')
    } catch (cause) {
      setError(cause instanceof AppBridgeError ? cause.message : '出错了')
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function login() {
    try {
      await latch.plugin.login({ harness: HARNESS })
    } catch (cause) {
      setError(cause instanceof AppBridgeError ? cause.message : '出错了')
    }
  }

  if (!agent || !status) return error ? <ui.Notice tone="error">{error}</ui.Notice> : <ui.Loading label="检查 example-agent" />
  const added = status.harnessOffers.find(offer => offer.id === HARNESS)?.added ?? false
  return (
    <ui.Group title="Example Agent" action={<ui.Button size="sm" variant="ghost" onClick={() => void refresh()}>刷新</ui.Button>}>
      <ui.Row title="example-agent" description={agent.version}>
        <ui.Status tone={agent.installed ? 'ok' : 'warn'}>{agent.installed ? '已安装' : '未安装'}</ui.Status>
      </ui.Row>
      <ui.Row title="Harness" description={added ? '已在 设置 › Harness 添加' : '在 设置 › Harness 的「插件提供」里添加'}>
        <ui.Button variant="primary" disabled={!added} onClick={() => void login()}>
          登录
        </ui.Button>
      </ui.Row>
      {error ? <ui.Notice tone="error">{error}</ui.Notice> : null}
    </ui.Group>
  )
}

export default defineApp({ page: Settings })
`,
      'test/host.test.ts': `import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTestContext } from '${PLUGIN_SDK_PACKAGE}/testing'
import plugin, { COMMAND } from '../host/host.ts'

test('reports whether the Host finds the program and the version it prints', async () => {
  const missing = createTestContext()
  await plugin.activate(missing, missing.config)
  assert.deepEqual(await missing.call('status'), { installed: false })
  const folder = await mkdtemp(join(tmpdir(), 'example-agent-'))
  try {
    await writeFile(join(folder, COMMAND), '#!/bin/sh\\necho "example-agent 1.2.3"\\n')
    await chmod(join(folder, COMMAND), 0o755)
    const found = createTestContext({ commands: { [COMMAND]: join(folder, COMMAND) } })
    await plugin.activate(found, found.config)
    assert.deepEqual(await found.call('status'), { installed: true, version: 'example-agent 1.2.3' })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
`,
    },
    readme: `一个 Harness 提供：清单的 \`harnesses\` 把这台电脑上的 \`example-agent acp\` 交给人在「设置 › Harness」添加（添加时在这台 Mac 上确认一次，它以你的账户权限运行，不是沙箱）。\`host/host.ts\` 的 \`status\` 方法用 \`context.findCommand\`（和 Host 一样找命令）与 \`${PLUGIN_SDK_PACKAGE}/node\` 的 \`runCommand\` 查安装与版本；设置页显示它，并在添加后用 \`latch.plugin.login({ harness })\` 打开登录。把 \`example-agent\` 换成真正的命令。`,
  }
}

function template(name: TemplateName, names: ProjectNames): Template {
  switch (name) {
    case 'basic':
      return basic(names)
    case 'settings-page':
      return settingsPage(names)
    case 'model-service':
      return modelService(names)
    case 'cli-harness':
      return cliHarness(names)
  }
}

/** The manifest a template writes, before any build. */
export const templateManifest = (name: TemplateName, names: ProjectNames): Record<string, unknown> => template(name, names).manifest

/** The files of a single-plugin project, by relative path. */
export function pluginProject(names: ProjectNames, name: TemplateName = 'basic'): Record<string, string> {
  const chosen = template(name, names)
  return {
    'package.json': json({
      name: names.npmName,
      version: '0.1.0',
      // The project itself is never published: `pack` writes the publishable package to releases/npm/.
      private: true,
      type: 'module',
      license: 'MIT',
      scripts: {
        build: chosen.build,
        typecheck: 'tsc -p .',
        test: 'node --test "test/**/*.test.ts"',
        types: 'latch-plugin types',
        check: 'latch-plugin check',
        pack: 'latch-plugin pack',
      },
      devDependencies: {
        [PLUGIN_CLI_PACKAGE]: PLUGIN_NPM_VERSION,
        [PLUGIN_SDK_PACKAGE]: PLUGIN_NPM_VERSION,
        esbuild: PLUGIN_TOOLCHAIN.esbuild,
        typescript: PLUGIN_TOOLCHAIN.typescript,
        ...chosen.devDependencies,
      },
    }),
    'tsconfig.json': json({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        // DOM for AbortSignal and URL in the SDK's types without @types/node; add it when the module uses node: imports.
        lib: ['ES2023', 'DOM'],
        types: [],
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        erasableSyntaxOnly: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        ...chosen.compilerOptions,
      },
      include: chosen.include,
    }),
    'latch-plugin.json': json(chosen.manifest),
    [TYPES_FILE]: pluginTypes(chosen.manifest),
    ...chosen.files,
    'README.md': `# ${names.name}

Latch 插件 \`${names.id}\`（模板 \`${name}\`）。${chosen.readme}

\`\`\`sh
npm install
npm run build      # ${chosen.build.split(' ')[1]} → ${chosen.build.split('--outfile=')[1]}
npm test           # node --test，Node 24 直接运行 .ts；${PLUGIN_SDK_PACKAGE}/testing 记录注册并按 Host 的方式调用方法
npm run typecheck
npm run types      # 改了 latch-plugin.json 的 settings 或页面的 plugin.methods 后重新生成 ${TYPES_FILE}
npm run check      # 用 Latch 的规则检查清单、路径、大小、密钥与导出包
npm run pack       # releases/${names.id}-<版本>.latch-plugin.json 与 releases/npm/
\`\`\`

开发时用 \`pnpm start -- --data-dir <临时目录> --workspace <项目目录> --port 0 --plugin <本目录> --plugin-watch\` 启动 Latch，改动并重新构建后自动重新加载。

在 Latch 的「设置 › 插件 › 导入文件…」选择 \`releases/\` 里的 \`.latch-plugin.json\`；发布到 npm 时在 \`releases/npm/\` 运行 \`npm publish --ignore-scripts\`。抛出普通的 \`Error\`，不要依赖 Latch 内部的错误类。\`${PLUGIN_SDK_PACKAGE}/testing\` 不检查 Latch 的权限、审计与页面能力，这些要在真正的 Latch 里试。
`,
    '.gitignore': 'node_modules/\nlib/\nreleases/npm/\n',
  }
}

/** A repository of several plugins: plugins/<id>/ projects, built and packed together, listed in latch.catalog.json. */
export function workspaceProject(names: ProjectNames, name: TemplateName = 'basic'): Record<string, string> {
  const plugin = Object.fromEntries(
    Object.entries(pluginProject(names, name))
      .filter(([path]) => path !== '.gitignore')
      .map(([path, content]) => [`plugins/${names.id}/${path}`, content]),
  )
  return {
    'package.json': json({
      name: `${names.npmName}-workspace`,
      private: true,
      type: 'module',
      workspaces: ['plugins/*'],
      scripts: {
        build: 'npm run build --workspaces',
        test: 'npm test --workspaces',
        check: 'npm run check --workspaces',
        pack: 'npm run pack --workspaces',
        catalog: 'latch-plugin catalog',
        release: 'npm run build && npm run check && npm run pack && latch-plugin catalog',
      },
      devDependencies: { [PLUGIN_CLI_PACKAGE]: PLUGIN_NPM_VERSION },
    }),
    'README.md': `# Latch 插件

每个插件在 \`plugins/<id>/\`。\`npm run release\` 构建、检查并打包全部插件，再把 \`plugins/*/releases/\` 里的包写进 \`latch.catalog.json\`。提交 \`latch.catalog.json\` 与 \`releases/\` 后，在 Latch 的「添加插件」输入这个仓库的 GitHub 地址即可逐个审阅安装。\`npm run catalog -- --check\` 在清单过期时失败。
`,
    '.gitignore': 'node_modules/\nplugins/*/lib/\nplugins/*/releases/npm/\n',
    ...plugin,
  }
}
