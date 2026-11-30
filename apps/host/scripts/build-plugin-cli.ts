// `pnpm build:plugin-cli`: the publishable `latch-plugin` command in dist/npm/plugin-cli/ and its `npm pack` tarball.
// One bundled file: the CLI reads packages through the Host's own modules (apps/host/src/plugin-cli/), and everything
// they import is bundled, so the package has no dependencies.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { build } from 'esbuild'
import { parse } from 'yaml'
import { z } from 'zod'
import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION, PLUGIN_SDK_PACKAGE, PLUGIN_TOOLCHAIN } from '../src/plugin-cli/npm-packages.ts'
import { hostBundleOptions, REPOSITORY_ROOT } from './host-bundle.ts'
import { copyLicense, isMain, npmPack } from './npm-stage.ts'

const BIN = 'latch-plugin.mjs'

const README = `# ${PLUGIN_CLI_PACKAGE}

The \`latch-plugin\` command for [Latch](https://latch.codes) plugin projects. It checks with the same rules Latch applies
when it adds a plugin folder or imports a \`.latch-plugin.json\` file.

\`\`\`sh
npx ${PLUGIN_CLI_PACKAGE} init my-plugin        # or --workspace for plugins/<id>/ and npm run release
cd my-plugin && npm install && npm run build
latch-plugin types                              # src/latch-plugin.d.ts: typed settings and page method names
latch-plugin check                              # manifest, paths, sizes, secrets and the exported bundle
latch-plugin pack                               # releases/<id>-<version>.latch-plugin.json and releases/npm/
latch-plugin catalog --check                    # in a workspace: latch.catalog.json lists the packed bundles
\`\`\`

\`init --template <name>\` picks the scaffold:

| Template | What |
| --- | --- |
| \`basic\` (default) | A host module with one tool, a skill and a test |
| \`settings-page\` | A host module with a \`view\` method and the plugin's own settings page (\`placement: "settings"\`) that reads its options and calls the method |
| \`model-service\` | A managed service script that serves an OpenAI-compatible \`/v1/models\` to requests carrying the token Latch writes to \`{tokenFile}\` |
| \`cli-harness\` | A \`harnesses\` entry for a command on PATH, a \`status\` method built on \`${PLUGIN_SDK_PACKAGE}/node\`, and a settings page with a login button |

\`check\` warns, without failing, when \`src/latch-plugin.d.ts\` no longer matches the manifest. Scaffolds depend on
${PLUGIN_SDK_PACKAGE}@${PLUGIN_NPM_VERSION}. Exit codes: 0 done, 1 problems found, 2 usage error.
`

/** The toolchain a scaffold pins must be the one the repository is tested with. */
async function checkToolchain(): Promise<void> {
  const workspace = z
    .object({ catalog: z.record(z.string(), z.string()).optional() })
    .parse(parse(await readFile(join(REPOSITORY_ROOT, 'pnpm-workspace.yaml'), 'utf8')))
  for (const [name, version] of Object.entries(PLUGIN_TOOLCHAIN))
    if (workspace.catalog?.[name] !== version)
      throw new Error(`PLUGIN_TOOLCHAIN.${name} 是 ${version}，pnpm-workspace.yaml 的 catalog 是 ${workspace.catalog?.[name]}`)
}

/** Stages the package under `outRoot/plugin-cli` and packs it into `outRoot`. */
export async function stagePluginCli(outRoot: string = join(REPOSITORY_ROOT, 'dist/npm')): Promise<{ directory: string; tarball: string }> {
  await checkToolchain()
  const directory = join(outRoot, 'plugin-cli')
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  const result = await build({
    ...(await hostBundleOptions()),
    absWorkingDir: REPOSITORY_ROOT,
    entryPoints: ['apps/host/src/plugin-cli/main.ts'],
    outfile: join(directory, BIN),
    external: [],
    metafile: true,
    // Bundled CommonJS dependencies call require(); an ES module has none of its own.
    banner: {
      js: "#!/usr/bin/env node\nimport { createRequire as __latchRequire } from 'node:module'; const require = __latchRequire(import.meta.url);",
    },
    logLevel: 'warning',
  })
  const external = Object.values(result.metafile.outputs)
    .flatMap(output => output.imports)
    .filter(item => item.external && !item.path.startsWith('node:'))
    .map(item => item.path)
  if (external.length) throw new Error(`latch-plugin 仍从外部加载：${[...new Set(external)].join('、')}`)
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify(
      {
        name: PLUGIN_CLI_PACKAGE,
        version: PLUGIN_NPM_VERSION,
        description: 'Scaffold, check and pack Latch plugin projects',
        license: 'MIT',
        type: 'module',
        // No `./`: npm 11.17 calls a bin written `./latch-plugin.mjs` invalid and reports removing it when publishing
        // (0.1.1 kept it all the same); written as npm normalises it, no release has anything to correct.
        bin: { 'latch-plugin': BIN },
        files: [BIN, 'README.md', 'LICENSE'],
        engines: { node: '>=22.18' },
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
  const { directory, tarball } = await stagePluginCli()
  console.log(`${relative(process.cwd(), directory)}\n${relative(process.cwd(), tarball)}`)
}
