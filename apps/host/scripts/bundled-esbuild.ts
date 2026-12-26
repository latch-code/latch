import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { REPOSITORY_ROOT } from './host-bundle.ts'

const run = promisify(execFile)

/**
 * Linux x64 and arm64 esbuild binaries bundled into `@latch-code/cli` so headless Linux Hosts can build Format-2
 * `.ts`/`.tsx` plugin pages offline without shipping `node_modules`. Version and SHA-512 SRI digests match
 * `pnpm-lock.yaml` (`esbuild@0.28.2`).
 */
const BUNDLED_ESBUILD = {
  version: '0.28.2',
  assets: {
    arm64: {
      packageName: '@esbuild/linux-arm64',
      url: 'https://registry.npmjs.org/@esbuild/linux-arm64/-/linux-arm64-0.28.2.tgz',
      integrity: 'sha512-pW4AC0P3it8c7do9MVM4p51FzHzdM/TZrerurgRcHJ2WTa1VQ1CIq18xncfpBJw4ojkiZZrKW2yIBWBP92j6Ug==',
      binarySha256: '90bd269553d258e80b19e3ccab4f98f0831f87442a2f056510ce24fd1b425fc2',
    },
    x64: {
      packageName: '@esbuild/linux-x64',
      url: 'https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.28.2.tgz',
      integrity: 'sha512-4xTZr1FUmSoQW4XIWmit3tzQrUTZM+N3P0XV8xROKYF50XfI7xeO90+1bZvNwxIufQ9hDQVRJH5YhgPVF8A/HQ==',
      binarySha256: 'e1698a3d5c6c0798fee4fd3b5cc816651f460c63d390a7a26ea4beb0b1884100',
    },
  },
} as const

export type LinuxEsbuildArch = keyof typeof BUNDLED_ESBUILD.assets
export type FetchEsbuildArchive = (url: string) => Promise<Uint8Array>

async function defaultFetchArchive(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: 'error' })
  if (!response.ok) throw new Error(`下载 ${url} 失败：HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

// Hash the exact bytes being staged, including when reading an installed package or an existing cache.
async function verifiedBinary(path: string, arch: LinuxEsbuildArch): Promise<Buffer | undefined> {
  const bytes = await readFile(path).catch(() => undefined)
  return bytes && createHash('sha256').update(bytes).digest('hex') === BUNDLED_ESBUILD.assets[arch].binarySha256 ? bytes : undefined
}

export async function resolveWorkspaceEsbuild(): Promise<{ folder: string; main: string; version: string }> {
  const req = createRequire(join(REPOSITORY_ROOT, 'apps/host/package.json'))
  const pkgPath = await realpath(req.resolve('esbuild/package.json'))
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: unknown }
  if (pkg.version !== BUNDLED_ESBUILD.version) {
    throw new Error(`esbuild 版本为 ${String(pkg.version)}，固定值为 ${BUNDLED_ESBUILD.version}；请同步更新 bundled-esbuild.ts`)
  }
  const folder = dirname(pkgPath)
  return { folder, main: join(folder, 'lib/main.js'), version: BUNDLED_ESBUILD.version }
}

/**
 * Resolves the verified Linux `esbuild` binary for `arch`: uses the installed optional package in `node_modules` when
 * present (e.g. on Linux CI), otherwise reuses or populates the SHA-512-verified cache under `node_modules/.cache`.
 */
async function ensureBundledLinuxEsbuild(
  arch: LinuxEsbuildArch,
  options: { cacheDir?: string; fetchArchive?: FetchEsbuildArchive } = {},
): Promise<Buffer> {
  const { folder: esbuildFolder } = await resolveWorkspaceEsbuild()
  const asset = BUNDLED_ESBUILD.assets[arch]
  try {
    const localPkg = createRequire(join(esbuildFolder, 'package.json')).resolve(`${asset.packageName}/package.json`)
    const localBin = join(dirname(await realpath(localPkg)), 'bin/esbuild')
    const installed = await verifiedBinary(localBin, arch)
    if (installed) return installed
  } catch {
    // Optional dependency for the other OS/arch is not installed in node_modules; fall through to verified cache.
  }

  const cacheDir = options.cacheDir ?? join(REPOSITORY_ROOT, 'node_modules', '.cache', 'latch-esbuild')
  const directory = join(cacheDir, `${BUNDLED_ESBUILD.version}-linux-${arch}`)
  const binary = join(directory, 'esbuild')
  const cached = await verifiedBinary(binary, arch)
  if (cached) return cached

  const archive = await (options.fetchArchive ?? defaultFetchArchive)(asset.url)
  const actual = `sha512-${createHash('sha512').update(archive).digest('base64')}`
  if (actual !== asset.integrity) {
    throw new Error(`${asset.packageName} 的完整性摘要为 ${actual}，与固定值 ${asset.integrity} 不符，未使用`)
  }

  await mkdir(directory, { recursive: true })
  const staging = await mkdtemp(join(cacheDir, '.esbuild-'))
  try {
    const tgz = join(staging, 'package.tgz')
    await writeFile(tgz, archive)
    await run('tar', ['-xzf', 'package.tgz', '--strip-components=2', 'package/bin/esbuild'], {
      cwd: staging,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    })
    const extracted = join(staging, 'esbuild')
    const bytes = await verifiedBinary(extracted, arch)
    if (!bytes) throw new Error(`${asset.packageName} 解压后的二进制内容与固定摘要不符`)
    await rename(extracted, binary)
    return bytes
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function stageLinuxEsbuild(
  distDir: string,
  options: { cacheDir?: string; fetchArchive?: FetchEsbuildArchive; binaries?: Partial<Record<LinuxEsbuildArch, string>> } = {},
): Promise<{ inputs: string[] }> {
  const { main } = await resolveWorkspaceEsbuild()
  await mkdir(join(distDir, 'native'), { recursive: true })
  for (const arch of ['x64', 'arm64'] as const) {
    const source = options.binaries?.[arch]
    const bytes = source ? await verifiedBinary(source, arch) : await ensureBundledLinuxEsbuild(arch, options)
    if (!bytes) throw new Error(`Linux ${arch} esbuild 二进制内容与固定摘要不符`)
    const target = join(distDir, 'native', `esbuild-linux-${arch}`)
    await writeFile(target, bytes)
    await chmod(target, 0o755)
  }
  return { inputs: [main] }
}
