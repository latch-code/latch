// `pnpm build:plugin-sdk`: the publishable plugin SDK in dist/npm/plugin-sdk/ and its `npm pack` tarball beside it.
// Declarations come from the SDK and the protocol's type sources, rewritten to relative imports so the package names
// no workspace package and has no dependencies; the runtime is the identity helpers of packages/sdk/src/define.ts.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE } from '../src/plugin-cli/npm-packages.ts'
import { REPOSITORY_ROOT } from './host-bundle.ts'
import { copyLicense, isMain, npmPack } from './npm-stage.ts'

const run = promisify(execFile)
const ENTRY = 'types/sdk/src/author.d.ts'
/** An import of a workspace package; comments may still name one. */
export const WORKSPACE_IMPORT: RegExp = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]@latch\//u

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
          declaration: true,
          emitDeclarationOnly: true,
          rootDir: join(REPOSITORY_ROOT, 'packages'),
          outDir: join(out, 'types'),
        },
        files: [join(REPOSITORY_ROOT, 'packages/sdk/src/author.ts'), join(REPOSITORY_ROOT, 'packages/protocol/src/types.ts')],
      }),
    )
    await run(process.execPath, [join(REPOSITORY_ROOT, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: work })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  const protocol = join(out, 'types/protocol/src/types.js')
  for (const file of await files(join(out, 'types'))) {
    const source = await readFile(file, 'utf8')
    let target = relative(dirname(file), protocol).split(sep).join('/')
    if (!target.startsWith('.')) target = `./${target}`
    const rewritten = source.replaceAll(`'@latch/protocol/types'`, `'${target}'`).replace(/(['"])(\.{1,2}\/[^'"]*)\.ts\1/gu, '$1$2.js$1')
    if (WORKSPACE_IMPORT.test(rewritten)) throw new Error(`${relative(out, file)} 仍然引用 workspace 包`)
    if (/(['"])\.{1,2}\/[^'"]*\.ts\1/u.test(rewritten)) throw new Error(`${relative(out, file)} 仍然有 .ts 导入`)
    await writeFile(file, rewritten)
  }
}

const README = `# ${PLUGIN_SDK_PACKAGE}

Types and identity helpers for writing [Latch](https://latch.codes) plugins.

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
  },
})
\`\`\`

- \`defineHostModule\` types a module listed under \`host\` in \`latch-plugin.json\`; \`definePlugin\` types a single-module plugin.
- \`context.settings\` reads the values a person saved for the \`settings\` your \`latch-plugin.json\` declares; \`secret(key)\` returns a secret field's value, which must stay inside the Host.
- \`context.registerHarnessOffer\` (or \`harnesses\` in \`latch-plugin.json\`) offers a program on this computer that speaks ACP as a Harness; the person adds it under Settings › Harness with one confirmation on that Mac, and it runs with their permissions, not in a sandbox.
- \`context.registerMethod\` gives the plugin's own pages a Host method (\`latch.plugin.call\`), only for a page whose \`plugin.methods\` lists it; \`run\` and \`admin\` calls are audited first, and a thrown \`Error\`'s message, masked, is what the page reads.
- Throw a plain \`Error\`. The SDK does not export Latch's internal error class, since a bundled copy would not be the Host's.
- The declarations use \`AbortSignal\` and \`URL\`: compile with \`lib: ["ES2023", "DOM"]\` or with \`@types/node\`.
- Bundle the host module, the SDK included, into one \`.mjs\` file. \`${PLUGIN_CLI_PACKAGE}\` scaffolds, checks and packs a project.
`

/** Stages the package under `outRoot/plugin-sdk` and packs it into `outRoot`. */
export async function stagePluginSdk(outRoot: string = join(REPOSITORY_ROOT, 'dist/npm')): Promise<{ directory: string; tarball: string }> {
  const directory = join(outRoot, 'plugin-sdk')
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  await declarations(directory)
  await build({
    absWorkingDir: REPOSITORY_ROOT,
    entryPoints: ['packages/sdk/src/define.ts'],
    outfile: join(directory, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    tsconfig: join(REPOSITORY_ROOT, 'tsconfig.sdk.json'),
    logLevel: 'warning',
  })
  if (WORKSPACE_IMPORT.test(await readFile(join(directory, 'index.js'), 'utf8'))) throw new Error('index.js 仍然引用 workspace 包')
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify(
      {
        name: PLUGIN_SDK_PACKAGE,
        version: PLUGIN_NPM_VERSION,
        description: 'Types and identity helpers for writing Latch plugins',
        license: 'MIT',
        type: 'module',
        sideEffects: false,
        exports: { '.': { types: `./${ENTRY}`, default: './index.js' } },
        types: `./${ENTRY}`,
        files: ['index.js', 'types', 'README.md', 'LICENSE'],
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
