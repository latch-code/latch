import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE, PLUGIN_TOOLCHAIN } from './npm-packages.ts'

export interface ProjectNames {
  id: string
  name: string
  /** The npm package name `pack` writes into npm/package.json. */
  npmName: string
}

/** Where the template builds its host module. Not under dist/, build/ or node_modules/: the Host skips those in sources. */
const HOST_OUTPUT = 'lib/host.mjs'
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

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

const devDependencies = {
  [PLUGIN_CLI_PACKAGE]: PLUGIN_NPM_VERSION,
  [PLUGIN_SDK_PACKAGE]: PLUGIN_NPM_VERSION,
  esbuild: PLUGIN_TOOLCHAIN.esbuild,
  typescript: PLUGIN_TOOLCHAIN.typescript,
}

/** The files of a single-plugin project, by relative path. */
export function pluginProject(names: ProjectNames): Record<string, string> {
  const tool = `${names.id.slice(0, 52)}_count_words`
  return {
    'package.json': json({
      name: names.npmName,
      version: '0.1.0',
      // The project itself is never published: `pack` writes the publishable package to releases/npm/.
      private: true,
      type: 'module',
      license: 'MIT',
      scripts: {
        build: `esbuild src/host.ts --bundle --platform=node --format=esm --target=node22 --outfile=${HOST_OUTPUT}`,
        typecheck: 'tsc -p .',
        test: 'node --test "test/**/*.test.ts"',
        check: 'latch-plugin check',
        pack: 'latch-plugin pack',
      },
      devDependencies,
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
      },
      include: ['src'],
    }),
    'latch-plugin.json': json(pluginManifest(names)),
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
import plugin, { countWords } from '../src/host.ts'

test('counts the words of a text', () => {
  assert.equal(countWords(' one two  three '), 3)
})

test('registers the tool', async () => {
  const tools: Array<{ name: string; execute(args: Record<string, unknown>): Promise<{ text: string }> }> = []
  await plugin.activate({ registerTool: (tool: (typeof tools)[number]) => tools.push(tool) } as never, {})
  assert.equal(tools.length, 1)
  assert.equal((await tools[0]!.execute({ text: 'a b' })).text, '2')
})
`,
    'README.md': `# ${names.name}

Latch 插件 \`${names.id}\`。

\`\`\`sh
npm install
npm run build      # src/host.ts → ${HOST_OUTPUT}
npm test           # node --test，Node 24 直接运行 .ts
npm run typecheck
npm run check      # 用 Latch 的规则检查清单、路径、大小、密钥与导出包
npm run pack       # releases/${names.id}-<版本>.latch-plugin.json 与 releases/npm/
\`\`\`

开发时用 \`pnpm start -- --data-dir <临时目录> --workspace <项目目录> --port 0 --plugin <本目录> --plugin-watch\` 启动 Latch，改动并重新构建后自动重新加载。

在 Latch 的「设置 › 插件 › 导入文件…」选择 \`releases/\` 里的 \`.latch-plugin.json\`；发布到 npm 时在 \`releases/npm/\` 运行 \`npm publish --ignore-scripts\`。抛出普通的 \`Error\`，不要依赖 Latch 内部的错误类。
`,
    '.gitignore': 'node_modules/\nlib/\nreleases/npm/\n',
  }
}

/** A repository of several plugins: plugins/<id>/ projects, built and packed together, listed in latch.catalog.json. */
export function workspaceProject(names: ProjectNames): Record<string, string> {
  const plugin = Object.fromEntries(
    Object.entries(pluginProject(names))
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
