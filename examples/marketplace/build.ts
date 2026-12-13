// The website and workbench use this at build time. Read the declared files as bytes of a package, never as modules.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type catalogSource from '../latch.catalog.json'

export type SourceCatalog = typeof catalogSource
export type SourceCatalogEntry = SourceCatalog['plugins'][number]
export interface SourceCatalogPackage {
  manifest: { id: string; version: string } & Record<string, unknown>
  files: { path: string; content: string }[]
}

function readSourceFile(root: string, file: string): string {
  const parts = file.split('/')
  if (!parts.every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(part))) throw new Error('Invalid catalog file')
  let path = root
  for (const part of parts.slice(0, -1)) {
    path = join(path, part)
    if (!lstatSync(path).isDirectory()) throw new Error('Invalid catalog source directory')
  }
  path = join(path, parts.at(-1)!)
  const before = lstatSync(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || realpathSync(path) !== path) throw new Error('Invalid catalog source file')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino || realpathSync(path) !== path) {
      throw new Error('Catalog source file changed while opening')
    }
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function catalogPackages(repository = fileURLToPath(new URL('../../', import.meta.url))) {
  const root = realpathSync(repository)
  const catalog = JSON.parse(readSourceFile(root, 'examples/latch.catalog.json')) as SourceCatalog
  return Object.fromEntries(
    catalog.plugins.map(entry => {
      if (!/^[a-z0-9-]+$/u.test(entry.folder)) throw new Error('Invalid catalog folder')
      const read = (file: string) => {
        if (typeof file !== 'string') throw new Error('Invalid catalog file')
        return readSourceFile(root, `examples/${entry.folder}/${file}`)
      }
      const manifest = JSON.parse(read(entry.manifest)) as SourceCatalogPackage['manifest']
      if (manifest.id !== entry.id || typeof manifest.version !== 'string') throw new Error('Catalog identity mismatch: ' + entry.id)
      return [entry.id, { manifest, files: entry.files.map(path => ({ path, content: read(path) })) }]
    }),
  )
}

const LISTING_FIELDS = ['name', 'kind', 'summary', 'use', 'agent', 'access'] as const
const FACETS = new Set(['skill', 'panel', 'app', 'tool'])

function validMarketEntry(entry: SourceCatalogEntry): void {
  if (!/^[a-z0-9-]{1,64}$/u.test(entry.id) || entry.folder !== `plugins/${entry.id}`) throw new Error('Invalid catalog folder')
  if (
    !Array.isArray(entry.facets)
    || entry.facets.length === 0
    || new Set(entry.facets).size !== entry.facets.length
    || !entry.facets.every(facet => typeof facet === 'string' && FACETS.has(facet))
  )
    throw new Error('Invalid catalog facets: ' + entry.id)
  for (const lang of ['en', 'zh'] as const) {
    const listing = entry[lang] as Record<string, unknown> | undefined
    if (
      !listing
      || typeof listing !== 'object'
      || LISTING_FIELDS.some(field => typeof listing[field] !== 'string' || !(listing[field] as string).trim())
    )
      throw new Error(`Invalid ${lang} catalog listing: ${entry.id}`)
  }
}

export function marketCatalog(marketDirectory: string): {
  plugins: SourceCatalogEntry[]
  packages: Record<string, SourceCatalogPackage>
} {
  if (!lstatSync(marketDirectory).isDirectory()) throw new Error('Invalid catalog source directory')
  const root = realpathSync(marketDirectory)
  const catalog = JSON.parse(readSourceFile(root, 'latch.catalog.json')) as SourceCatalog
  const seen = new Set<string>()
  const packages = Object.fromEntries(
    catalog.plugins.map(entry => {
      validMarketEntry(entry)
      if (seen.has(entry.id)) throw new Error('Duplicate catalog id: ' + entry.id)
      seen.add(entry.id)
      const read = (file: string) => {
        if (typeof file !== 'string') throw new Error('Invalid catalog file')
        return readSourceFile(root, `${entry.folder}/${file}`)
      }
      const manifest = JSON.parse(read(entry.manifest)) as SourceCatalogPackage['manifest']
      if (manifest.id !== entry.id || typeof manifest.version !== 'string') throw new Error('Catalog identity mismatch: ' + entry.id)
      return [entry.id, { manifest, files: entry.files.map(path => ({ path, content: read(path) })) }]
    }),
  )
  return { plugins: catalog.plugins, packages }
}

export function siteCatalog(options: { marketDirectory?: string | undefined; repository?: string | undefined } = {}): {
  plugins: SourceCatalogEntry[]
  packages: Record<string, SourceCatalogPackage>
} {
  const configured = options.marketDirectory ?? process.env.SITE_PLUGIN_MARKET
  if (configured) return marketCatalog(configured)
  const sibling = fileURLToPath(new URL('../../../plugin-market', import.meta.url))
  if (existsSync(join(sibling, 'latch.catalog.json'))) return marketCatalog(sibling)
  const repository = options.repository ?? fileURLToPath(new URL('../../', import.meta.url))
  const root = realpathSync(repository)
  const catalog = JSON.parse(readSourceFile(root, 'examples/latch.catalog.json')) as SourceCatalog
  return { plugins: catalog.plugins, packages: catalogPackages(repository) }
}
