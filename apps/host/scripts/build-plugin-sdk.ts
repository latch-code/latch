// `pnpm build:plugin-sdk`: the publishable plugin SDK in dist/npm/plugin-sdk/ and its `npm pack` tarball beside it.
// Declarations come from the SDK and the protocol's type sources, rewritten to relative imports so the package names
// no workspace package and has no dependencies. The runtime is the identity helpers of packages/sdk/src/define.ts, the
// platform-neutral test context (`/testing`) and the Node helpers (`/node`); `/page` is declarations only: the very text
// the Host type-checks page drafts against (APP_SDK_DTS).
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { APP_SDK_DTS } from '../src/app-sdk-types.ts'
import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE } from '../src/plugin-cli/npm-packages.ts'
import { REPOSITORY_ROOT } from './host-bundle.ts'
import { copyLicense, isMain, npmPack } from './npm-stage.ts'

const run = promisify(execFile)
const ENTRY = 'types/sdk/src/author.d.ts'
const TESTING_TYPES = 'types/sdk/src/testing.d.ts'
const NODE_TYPES = 'types/sdk/src/node/index.d.ts'
/** What `/// <reference types="@latch-code/plugin-sdk/page" />` finds; at the root, where every resolution mode looks. */
export const PAGE_TYPES = 'page.d.ts'
/** An import of a workspace package; comments may still name one. */
export const WORKSPACE_IMPORT: RegExp = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]@latch-code\//u
/** The specifiers a bundle imports, statically or dynamically, or requires. */
const SPECIFIERS = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/gu
export const importsOf = (code: string): string[] => [...code.matchAll(SPECIFIERS)].map(match => match[1]!)

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true })
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
}

async function declarations(out: string): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), 'latch-plugin-sdk-'))
  try {
    const config = join(work, 'tsconfig.json')
    await writeFile(
      config,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          lib: ['ES2023'],
          types: ['node'],
          typeRoots: [join(REPOSITORY_ROOT, 'node_modules/@types')],
          strict: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          // Map the protocol entry directly instead of through node_modules: otherwise tsc can count re-exported
          // protocol modules as external library files depending on parallel load order and omit their declarations.
          paths: { '@latch-code/protocol/types': [join(REPOSITORY_ROOT, 'packages/protocol/src/types.ts')] },
          declaration: true,
          emitDeclarationOnly: true,
          rootDir: join(REPOSITORY_ROOT, 'packages'),
          outDir: join(out, 'types'),
        },
        files: [
          join(REPOSITORY_ROOT, 'packages/sdk/src/author.ts'),
          join(REPOSITORY_ROOT, 'packages/sdk/src/testing.ts'),
          join(REPOSITORY_ROOT, 'packages/sdk/src/node/index.ts'),
          join(REPOSITORY_ROOT, 'packages/protocol/src/types.ts'),
        ],
      }),
    )
    await run(process.execPath, [join(REPOSITORY_ROOT, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: work })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  const protocol = join(out, 'types/protocol/src/types.js')
  const emitted = await files(join(out, 'types'))
  const emittedFiles = new Set(emitted.map(file => resolve(file)))
  for (const file of emitted) {
    const source = await readFile(file, 'utf8')
    let target = relative(dirname(file), protocol).split(sep).join('/')
    if (!target.startsWith('.')) target = `./${target}`
    const rewritten = source
      .replaceAll(`'@latch-code/protocol/types'`, `'${target}'`)
      .replace(/(['"])(\.{1,2}\/[^'"]*)\.ts\1/gu, '$1$2.js$1')
    if (WORKSPACE_IMPORT.test(rewritten)) throw new Error(`${relative(out, file)} 仍然引用 workspace 包`)
    if (/(['"])\.{1,2}\/[^'"]*\.ts\1/u.test(rewritten)) throw new Error(`${relative(out, file)} 仍然有 .ts 导入`)
    const specifiers = importsOf(rewritten)
    // A project type-checks the SDK without @types/node, so no declaration names one of Node's modules.
    if (specifiers.some(specifier => specifier.startsWith('node:'))) throw new Error(`${relative(out, file)} 引用了 Node 的类型`)
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue
      if (!emittedFiles.has(resolve(dirname(file), specifier.replace(/\.js$/u, '.d.ts')))) {
        throw new Error(`${relative(out, file)} 引用了未生成的声明：${specifier}`)
      }
    }
    await writeFile(file, rewritten)
  }
}

/** The runtime files, each one bundle with nothing of a workspace package left in it. */
async function runtime(out: string): Promise<void> {
  const bundles = [
    { entry: 'packages/sdk/src/define.ts', file: 'index.js', platform: 'neutral' as const, allowed: () => false },
    { entry: 'packages/sdk/src/testing.ts', file: 'testing.js', platform: 'neutral' as const, allowed: () => false },
    {
      entry: 'packages/sdk/src/node/index.ts',
      file: 'node.js',
      platform: 'node' as const,
      allowed: (name: string) => name.startsWith('node:'),
    },
  ]
  for (const { entry, file, platform, allowed } of bundles) {
    await build({
      absWorkingDir: REPOSITORY_ROOT,
      entryPoints: [entry],
      outfile: join(out, file),
      bundle: true,
      format: 'esm',
      platform,
      target: platform === 'node' ? 'node22' : 'es2022',
      tsconfig: join(REPOSITORY_ROOT, 'tsconfig.sdk.json'),
      logLevel: 'warning',
    })
    const code = await readFile(join(out, file), 'utf8')
    if (WORKSPACE_IMPORT.test(code)) throw new Error(`${file} 仍然引用 workspace 包`)
    // The identity helpers and the test context run anywhere; the Node helpers load only Node's own modules.
    const imported = importsOf(code).filter(name => !allowed(name))
    if (imported.length) throw new Error(`${file} 仍从外部加载：${[...new Set(imported)].join('、')}`)
  }
}

const README = `# ${PLUGIN_SDK_PACKAGE}

Types and helpers for writing [Latch](https://latch.codes) plugins. No dependencies.

\`\`\`ts
import { defineHostModule } from '${PLUGIN_SDK_PACKAGE}'

export default defineHostModule({
  activate(context, config) {
    context.registerTool({
      name: 'count_words',
      description: 'Count the words of a text.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      requiresApproval: false,
      async execute(args) {
        return { text: String(String(args.text).split(/\\s+/u).filter(Boolean).length) }
      },
    })
    context.registerMethod({
      name: 'status',
      access: 'view',
      async run(input, { signal }) {
        return { ok: true }
      },
    })
  },
})
\`\`\`

| Import | What |
| --- | --- |
| \`${PLUGIN_SDK_PACKAGE}\` | The author types (\`PluginContext\`, \`ToolDefinition\`, \`ModelProvider\`, \`PluginMethodDefinition\`, \`HarnessDriver\`, panels…) and \`defineHostModule\`, \`definePlugin\` |
| \`${PLUGIN_SDK_PACKAGE}/page\` | Declarations only: \`@latch-code/app-sdk\` as a plugin page sees it, and the \`.css\`, \`.png\`, \`.webp\` imports. Add \`/// <reference types="${PLUGIN_SDK_PACKAGE}/page" />\` to a page and install \`@types/react\` |
| \`${PLUGIN_SDK_PACKAGE}/testing\` | \`createTestContext({ settings, secrets, config })\`: a \`PluginContext\` that records every registration, \`call(name, input, { local, timeoutMs })\` that runs a method as the Host does, \`dispose()\` |
| \`${PLUGIN_SDK_PACKAGE}/node\` | Node only, bundled into your module: \`findCommand\`, \`runCommand\`, \`startLoopbackRelay\`, \`serveHealth\` |

- \`defineHostModule\` types a module listed under \`host\` in \`latch-plugin.json\`; \`definePlugin\` types a single-module plugin.
- \`context.settings\` reads the values a person saved for the \`settings\` your \`latch-plugin.json\` declares; \`secret(key)\` returns a secret field's value, which must stay inside the Host. \`latch-plugin types\` writes \`src/latch-plugin.d.ts\` so that \`get\` and \`secret\` accept only the declared keys and \`get\` returns each field's type; without it any key is accepted.
- \`context.registerHarnessOffer\` (or \`harnesses\` in \`latch-plugin.json\`) offers a program on this computer that speaks ACP as a Harness; the person adds it under Settings › Harness with one confirmation on that Mac, and it runs with their permissions, not in a sandbox.
- \`context.registerMethod\` gives the plugin's own pages a Host method (\`latch.plugin.call\`), only for a page whose \`plugin.methods\` lists it; \`run\` and \`admin\` calls are audited first, and a thrown \`Error\`'s message, masked, is what the page reads. With the generated \`src/latch-plugin.d.ts\`, \`latch.plugin.call\` accepts only the names your pages list.
- \`context.findCommand(name)\` finds a program the way the Host finds the commands it runs (its PATH and the person's login shell); use it in a host module rather than the \`/node\` helper's \`findCommand\`, which sees only this process's PATH.
- \`createTestContext\` checks none of Latch's security: no device scope, audit, page capability or \`via\`, no rate limit, and errors are not masked. It mirrors only how a call reaches the method (JSON input and result, the timeout's abort, a \`local\` method refusing a remote call). Try the rest in a real Latch.
- \`runCommand\` never uses a shell and kills the program's process group on timeout; \`startLoopbackRelay\` listens on 127.0.0.1 only and, given a \`token\`, answers 401 to a request without \`Authorization: Bearer <token>\` or \`x-api-key: <token>\` and strips both headers before forwarding.
- Throw a plain \`Error\`. The SDK does not export Latch's internal error class, since a bundled copy would not be the Host's.
- The declarations use \`AbortSignal\` and \`URL\`: compile with \`lib: ["ES2023", "DOM"]\` or with \`@types/node\`.
- Bundle the host module, the SDK included, into one \`.mjs\` file. \`${PLUGIN_CLI_PACKAGE}\` scaffolds (\`init --template basic|settings-page|model-service|cli-harness\`), types, checks and packs a project.
`

/** Stages the package under `outRoot/plugin-sdk` and packs it into `outRoot`. */
export async function stagePluginSdk(outRoot: string = join(REPOSITORY_ROOT, 'dist/npm')): Promise<{ directory: string; tarball: string }> {
  const directory = join(outRoot, 'plugin-sdk')
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  await declarations(directory)
  await runtime(directory)
  await writeFile(join(directory, PAGE_TYPES), APP_SDK_DTS)
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify(
      {
        name: PLUGIN_SDK_PACKAGE,
        version: PLUGIN_NPM_VERSION,
        description: 'Types and helpers for writing Latch plugins',
        license: 'MIT',
        type: 'module',
        sideEffects: false,
        exports: {
          '.': { types: `./${ENTRY}`, default: './index.js' },
          './page': { types: `./${PAGE_TYPES}` },
          './testing': { types: `./${TESTING_TYPES}`, default: './testing.js' },
          './node': { types: `./${NODE_TYPES}`, node: './node.js' },
        },
        types: `./${ENTRY}`,
        files: ['index.js', 'testing.js', 'node.js', PAGE_TYPES, 'types', 'README.md', 'LICENSE'],
      },
      null,
      2,
    ) + '\n',
  )
  await writeFile(join(directory, 'README.md'), README)
  await copyLicense(directory)
  return { directory, tarball: await npmPack(directory, outRoot) }
}

if (isMain(import.meta.url)) {
  const { directory, tarball } = await stagePluginSdk()
  console.log(`${relative(process.cwd(), directory)}\n${relative(process.cwd(), tarball)}`)
}
