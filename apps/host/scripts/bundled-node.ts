import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { REPOSITORY_ROOT } from './host-bundle.ts'

const run = promisify(execFile)

/**
 * The Node.js that Latch.app carries to run its Host, so a Mac needs none installed. The version equals `.node-version`.
 * Each SHA-256 is the one https://nodejs.org/dist/v<version>/SHASUMS256.txt lists for the archive (read over HTTPS on
 * 2026-11-30; the arm64 archive was downloaded and hashed as well). Bumping the version means replacing both.
 */
export const BUNDLED_NODE = {
  version: '24.22.1',
  assets: {
    arm64: { file: 'node-v24.22.1-darwin-arm64.tar.gz', sha256: '89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7' },
    x64: { file: 'node-v24.22.1-darwin-x64.tar.gz', sha256: 'd132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035' },
  },
} as const

export type FetchArchive = (url: string) => Promise<Uint8Array>

async function fetchArchive(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000), redirect: 'error' })
  if (!response.ok) throw new Error(`下载 ${url} 失败：HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/**
 * Returns the official `bin/node` and its LICENSE for this architecture, downloading the release archive when the cache
 * has no copy. An archive whose SHA-256 differs from the pinned value is rejected before anything is written; only the
 * two files leave the archive (no npm, no headers).
 */
export async function ensureBundledNode(
  options: { cacheDir?: string; arch?: string; fetchArchive?: FetchArchive } = {},
): Promise<{ node: string; license: string; version: string }> {
  const arch = options.arch ?? process.arch
  if (arch !== 'arm64' && arch !== 'x64') throw new Error(`没有为 ${arch} 固定的 Node.js`)
  const pinned = (await readFile(join(REPOSITORY_ROOT, '.node-version'), 'utf8')).trim()
  if (pinned !== BUNDLED_NODE.version)
    throw new Error(`.node-version 是 ${pinned}，随应用分发的 Node.js 固定为 ${BUNDLED_NODE.version}；请一并更新`)
  const asset = BUNDLED_NODE.assets[arch]
  const cacheDir = options.cacheDir ?? join(REPOSITORY_ROOT, 'node_modules', '.cache', 'latch-node')
  const directory = join(cacheDir, `${BUNDLED_NODE.version}-${arch}`)
  const result = { node: join(directory, 'node'), license: join(directory, 'LICENSE'), version: BUNDLED_NODE.version }
  const marker = join(directory, 'sha256')
  // The marker is written last, so a directory with it holds both files of the verified archive.
  if (
    (await readFile(marker, 'utf8').catch(() => '')) === asset.sha256
    && (await access(result.node).then(
      () => true,
      () => false,
    ))
  )
    return result

  const archive = await (options.fetchArchive ?? fetchArchive)(`https://nodejs.org/dist/v${BUNDLED_NODE.version}/${asset.file}`)
  const actual = createHash('sha256').update(archive).digest('hex')
  if (actual !== asset.sha256) throw new Error(`${asset.file} 的 SHA-256 为 ${actual}，与固定值 ${asset.sha256} 不符，未使用`)
  await mkdir(cacheDir, { recursive: true })
  const staging = await mkdtemp(join(cacheDir, '.node-'))
  try {
    const top = asset.file.replace(/\.tar\.gz$/u, '')
    await writeFile(join(staging, asset.file), archive)
    await run('/usr/bin/tar', ['-xzf', asset.file, '--strip-components', '1', `${top}/LICENSE`], { cwd: staging, env: {} })
    await run('/usr/bin/tar', ['-xzf', asset.file, '--strip-components', '2', `${top}/bin/node`], { cwd: staging, env: {} })
    await rm(join(staging, asset.file))
    await writeFile(join(staging, 'sha256'), asset.sha256)
    await rm(directory, { recursive: true, force: true })
    await rename(staging, directory)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return result
}
