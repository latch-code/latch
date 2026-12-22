import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import catalog from '../../../examples/latch.catalog.json' with { type: 'json' }
import { catalogPackages } from '../../../examples/marketplace/build.ts'

const officialRepo = 'latch-code/plugin-market'

function tarEntry(path: string, type: '0' | '5' | 'g', text = ''): Buffer {
  const header = Buffer.alloc(512)
  const bytes = Buffer.from(text)
  const split = Buffer.byteLength(path) > 100 ? path.lastIndexOf('/', path.length - 2) : -1
  const name = path.slice(split + 1)
  const prefix = split < 0 ? '' : path.slice(0, split)
  if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error('Fixture path does not fit a ustar header')
  header.write(name, 0, 100)
  header.write(prefix, 345, 155)
  header.write(type === '5' ? '0000775' : '0000664', 100)
  header.write(bytes.length.toString(8).padStart(11, '0'), 124)
  header.fill(32, 148, 156)
  header.write(type, 156)
  header.write('ustar', 257)
  header.write('00', 263)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148)
  return Buffer.concat([header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)])
}

/** A commit tarball in the GitHub codeload format, including Git's global PAX commit comment and explicit directories. */
export function gitArchiveFixture(commit: string, files: ReadonlyMap<string, string>): Buffer {
  const prefix = `plugin-market-${commit}`
  const directories = new Set([prefix])
  for (const path of files.keys()) {
    const parts = path.split('/')
    let parent = prefix
    for (const part of parts.slice(0, -1)) {
      parent += '/' + part
      directories.add(parent)
    }
  }
  const blocks = [tarEntry('pax_global_header', 'g', `52 comment=${commit}\n`)]
  for (const path of directories) blocks.push(tarEntry(path + '/', '5'))
  for (const [path, content] of files) blocks.push(tarEntry(`${prefix}/${path}`, '0', content))
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

const pkt = (line: string) => (4 + Buffer.byteLength(line)).toString(16).padStart(4, '0') + line

/** Read-only public Git advertisement and pinned archive for one snapshot. */
export function officialGithubResponse(input: string, commit: string, files: ReadonlyMap<string, string>): Response {
  if (input === `https://github.com/${officialRepo}.git/info/refs?service=git-upload-pack`) {
    const refs = [
      pkt('# service=git-upload-pack\n'),
      '0000',
      pkt(`${commit} HEAD\0multi_ack thin-pack symref=HEAD:refs/heads/main\n`),
      pkt(`${commit} refs/heads/main\n`),
      '0000',
    ].join('')
    return new Response(refs, { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } })
  }
  if (input === `https://codeload.github.com/${officialRepo}/tar.gz/${commit}`) {
    return new Response(Uint8Array.from(gitArchiveFixture(commit, files)), { headers: { 'content-type': 'application/x-gzip' } })
  }
  return new Response(null, { status: 404 })
}

/** One package of an official repository: its declaration, the files it names and the copy its catalog entry shows. */
export interface OfficialRepositoryPackage {
  id: string
  /** `latch-plugin.json` or `latch-app.json`. */
  declaration: string
  manifest: Record<string, unknown>
  files: Array<{ path: string; content: string }>
  listing: { facets: string[]; zh: Record<string, string>; en: Record<string, string> }
}

export interface OfficialRepositoryFixture {
  commit: string
  files: Map<string, string>
}

/** The packages of this repository's examples, with the listing copy their catalog entries carry. */
export function exampleOfficialPackages(): OfficialRepositoryPackage[] {
  const packages = catalogPackages()
  return catalog.plugins.map(({ id, manifest: declaration, facets, zh, en }) => {
    const { manifest, files } = packages[id]!
    return { id, declaration, manifest, files, listing: { facets, zh, en } }
  })
}

/** An official repository holding `packages` under `plugins/<id>/`, its catalog, and a commit that names exactly this content. */
export function officialRepositoryFixture(packages = exampleOfficialPackages()): OfficialRepositoryFixture {
  const files = new Map<string, string>()
  const plugins = packages.map(({ id, declaration, manifest, files: contents, listing }) => {
    const folder = `plugins/${id}`
    files.set(`${folder}/${declaration}`, JSON.stringify(manifest))
    for (const file of contents) files.set(`${folder}/${file.path}`, file.content)
    return { id, folder, manifest: declaration, files: contents.map(file => file.path), ...listing }
  })
  files.set('latch.catalog.json', JSON.stringify({ formatVersion: 1, plugins }))
  return {
    files,
    commit: createHash('sha1')
      .update(JSON.stringify([...files]))
      .digest('hex'),
  }
}

let examples: Buffer | undefined

/**
 * Leaves the archive of `repository` (the examples, by default) where a Host keeps the catalog it verified last, so the
 * Host starts as one that has read the official repository before. An archive already there stays.
 */
export async function keepOfficialCatalog(dataDir: string, repository?: OfficialRepositoryFixture): Promise<void> {
  const archive = repository
    ? gitArchiveFixture(repository.commit, repository.files)
    : (examples ??= (({ commit, files }) => gitArchiveFixture(commit, files))(officialRepositoryFixture()))
  const directory = join(dataDir, 'plugin-packages')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'official-catalog.tar.gz'), archive, { flag: 'wx', mode: 0o600 }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error
  })
}
