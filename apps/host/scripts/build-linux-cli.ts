// The Linux distribution is the pure headless Host Server and its management CLI. It is built from
// entry points, never a desktop archive or a copy of the repository. Static workspace UI lives on
// the Mac Desktop (or an optional bundled build when `includeWeb: true` is requested). All installs can run offline.
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { basename, join, relative } from 'node:path'
import { build } from 'esbuild'
import { z } from 'zod'
import { buildNativeTls } from '@latch-code/link-client/build-native-tls'
import { resolveWorkspaceEsbuild, stageLinuxEsbuild, type FetchEsbuildArchive, type LinuxEsbuildArch } from './bundled-esbuild.ts'
import { hostBundleOptions, REPOSITORY_ROOT } from './host-bundle.ts'
import { copyBundledLicenses, copyLicense, isMain, npmPack } from './npm-stage.ts'

const NAME = '@latch-code/cli'
const MANIFEST = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u),
  license: z.string(),
  engines: z.object({ node: z.string() }),
})
const LAUNCHER = `#!/bin/sh
set -eu
unset NODE_OPTIONS NODE_PATH
here=$(readlink -f -- "$0")
root=$(dirname -- "$(dirname -- "$here")")
if [ -x "$root/runtime/bin/node" ]; then
  PATH="$root/runtime/bin:$PATH"
  export PATH
elif [ -f "$root/.latch-node-bin" ] && [ ! -L "$root/.latch-node-bin" ]; then
  IFS= read -r latch_node_bin < "$root/.latch-node-bin" || latch_node_bin=""
  if [ -n "$latch_node_bin" ] && [ -x "$latch_node_bin/node" ]; then
    PATH="$latch_node_bin:$PATH"
    export PATH
  fi
fi
exec node --disable-sigusr1 "$root/dist/latch.js" "$@"
`

export interface StageLinuxCliOptions {
  /** Bundle static web assets into `dist/web` (disabled by default: Linux runs as a pure headless Host Server). */
  includeWeb?: boolean
  webDir?: string
  esbuildCacheDir?: string
  fetchEsbuildArchive?: FetchEsbuildArchive
  esbuildBinaries?: Partial<Record<LinuxEsbuildArch, string>>
}

export async function stageLinuxCli(outRoot: string = join(REPOSITORY_ROOT, 'dist/npm'), options: StageLinuxCliOptions | string = {}) {
  const normalized: StageLinuxCliOptions = typeof options === 'string' ? { includeWeb: true, webDir: options } : options
  const includeWeb = normalized.includeWeb === true
  const web = normalized.webDir ?? join(REPOSITORY_ROOT, 'dist/web')
  const root = MANIFEST.parse(JSON.parse(await readFile(join(REPOSITORY_ROOT, 'package.json'), 'utf8')))
  const directory = join(outRoot, 'linux-cli')
  const dist = join(directory, 'dist')
  const manifest = join(outRoot, 'linux.json')
  await rm(directory, { recursive: true, force: true })
  await mkdir(join(directory, 'bin'), { recursive: true })
  const marker = 'data-latch-distribution="source"'
  let index: string | undefined
  if (includeWeb) {
    index = await readFile(join(web, 'index.html'), 'utf8')
    if (!index.includes(marker)) throw new Error('请先运行 pnpm build:web 构建工作区页面。')
  }
  const built = await build({
    ...(await hostBundleOptions({ packaged: true })),
    absWorkingDir: REPOSITORY_ROOT,
    entryPoints: {
      start: 'apps/host/scripts/start.ts',
      latch: 'apps/host/scripts/latch.ts',
      'core/plugins': 'src/plugin-sdk.ts',
      'core/harness': 'src/harness-sdk.ts',
    },
    splitting: true,
    chunkNames: 'shared-[hash]',
    outdir: dist,
    metafile: true,
    sourcemap: false,
    logLevel: 'warning',
  })
  const external = Object.values(built.metafile.outputs)
    .flatMap(output => output.imports)
    .filter(item => item.external && !isBuiltin(item.path))
    .map(item => item.path)
  if (external.length) throw new Error(`Linux Host 仍依赖外部模块 ${[...new Set(external)].join('、')}`)
  const workspaceEsbuild = await resolveWorkspaceEsbuild()
  const esbuildApiBuilt = await build({
    absWorkingDir: REPOSITORY_ROOT,
    entryPoints: { 'esbuild-api': workspaceEsbuild.main },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: join(dist, 'esbuild-api.cjs'),
    metafile: true,
    sourcemap: false,
    logLevel: 'warning',
    logOverride: { 'require-resolve-not-external': 'silent' },
  })
  const stagedEsbuild = await stageLinuxEsbuild(dist, {
    ...(normalized.esbuildCacheDir ? { cacheDir: normalized.esbuildCacheDir } : {}),
    ...(normalized.fetchEsbuildArchive ? { fetchArchive: normalized.fetchEsbuildArchive } : {}),
    ...(normalized.esbuildBinaries ? { binaries: normalized.esbuildBinaries } : {}),
  })
  await copyBundledLicenses(
    [...Object.keys(built.metafile.inputs), ...Object.keys(esbuildApiBuilt.metafile.inputs), ...stagedEsbuild.inputs],
    directory,
  )
  await copyLicense(directory)
  if (includeWeb && index !== undefined) {
    await cp(web, join(dist, 'web'), { recursive: true })
    await writeFile(join(dist, 'web/index.html'), index.replace(marker, 'data-latch-distribution="installed"'))
  }
  for (const linuxArch of ['x64', 'arm64'] as const) {
    await buildNativeTls({ output: join(dist, 'native', `latch-native-tls-${linuxArch}`), linuxArch, go: process.env.LATCH_RELAY_GO })
  }
  await writeFile(join(directory, 'bin/latch'), LAUNCHER, { mode: 0o755 })
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify(
      {
        name: NAME,
        ...root,
        description: 'Latch headless Linux Host Server and management CLI',
        type: 'module',
        os: ['linux'],
        cpu: ['arm64', 'x64'],
        bin: { latch: 'bin/latch' },
        exports: {
          './plugin-sdk': './dist/core/plugins.js',
          './harness-sdk': './dist/core/harness.js',
          './package.json': './package.json',
        },
        publishConfig: { access: 'public' },
        files: ['dist', 'bin/latch', 'licenses', 'LICENSE', 'README.md'],
      },
      null,
      2,
    ) + '\n',
  )
  await writeFile(
    join(directory, 'README.md'),
    `# Latch for Linux

The pure headless Latch Host Server and management CLI for x64 and arm64 Linux.
Requires Node.js ${root.engines.node}. Workspace UI is served locally by Latch Desktop on your Mac.
Sessions, project files and CLI configuration stay on this computer.

\`\`\`sh
npm install --global --ignore-scripts ${NAME}@${root.version}
latch host serve --daemon     # 或前台运行：latch host serve
latch host doctor             # 检查运行环境、Harness、服务与目录权限
latch status
latch --help
\`\`\`

Use the SSH address in Latch on your Mac to connect. No public port, browser or desktop app is needed on Linux.
Run commands as the same user as your projects. Install and sign in to any agent CLIs separately.
To upgrade, wait until work is idle, install the desired version, then run \`latch host restart\`.
\`latch host stop\` leaves your data in place. See [Latch](https://latch.codes) for more information.
`,
  )
  const tarball = await npmPack(directory, outRoot)
  const filename = basename(tarball)
  const bytes = await readFile(tarball)
  await writeFile(
    manifest,
    JSON.stringify({
      name: NAME,
      version: root.version,
      uiMode: includeWeb ? 'bundled' : 'headless',
      filename,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }) + '\n',
  )
  return { directory, tarball, filename, manifest }
}

if (isMain(import.meta.url)) {
  const includeWeb = process.argv.includes('--with-web')
  const { directory, tarball } = await stageLinuxCli(undefined, { includeWeb })
  console.log(`${relative(process.cwd(), directory)}\n${relative(process.cwd(), tarball)}`)
}
