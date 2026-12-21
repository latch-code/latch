import type { PluginCatalogListing } from '@latch-code/protocol'
import { createHash } from 'node:crypto'
import { vi } from 'vitest'
import { officialGithubResponse } from '@latch-code/testkit'
import bundledCatalog from '../../../../examples/latch.catalog.json' with { type: 'json' }
import type { FetchLike } from '../../src/egress.ts'
import { requireBundledPlugin } from '../../src/plugin-catalog.ts'

const id = 'context-insights'

interface ExtraOfficialPlugin {
  id: string
  manifest: Record<string, unknown>
  files: Array<{ path: string; content: string }>
  listing?: PluginCatalogListing
}

function snapshot(version?: string, suffix = '', extra?: ExtraOfficialPlugin) {
  const files = new Map<string, string>()
  const catalog: Array<Record<string, unknown>> = bundledCatalog.plugins.map(entry => {
    const pluginId = entry.id
    const { manifest, files: contents } = requireBundledPlugin(pluginId).bundle
    const folder = `plugins/${pluginId}`
    const declaration = entry.manifest
    files.set(`${folder}/${declaration}`, JSON.stringify(pluginId === id && version ? { ...manifest, version } : manifest))
    for (const file of contents) files.set(`${folder}/${file.path}`, file.content + (pluginId === id ? suffix : ''))
    return { id: pluginId, folder, manifest: declaration, files: contents.map(file => file.path) }
  })
  if (extra) {
    const folder = `plugins/${extra.id}`
    const declaration = extra.manifest.formatVersion === 2 ? 'latch-app.json' : 'latch-plugin.json'
    files.set(`${folder}/${declaration}`, JSON.stringify(extra.manifest))
    for (const file of extra.files) files.set(`${folder}/${file.path}`, file.content)
    catalog.push({
      id: extra.id,
      folder,
      manifest: declaration,
      files: extra.files.map(file => file.path),
      ...(extra.listing ?? {}),
    })
  }
  files.set('latch.catalog.json', JSON.stringify({ formatVersion: 1, plugins: catalog }))
  return {
    files,
    commit: createHash('sha1')
      .update(JSON.stringify([...files]))
      .digest('hex'),
  }
}

/** A public GitHub main branch whose four bundled packages start as the Host's own bundled release. */
export function officialCatalogFixture() {
  let head = snapshot()
  const commits = new Map([[head.commit, head]])
  const fetch = vi.fn<FetchLike>(async input => {
    const pin = new URL(input).pathname.split('/').find(part => commits.has(part))
    const current = pin ? commits.get(pin)! : head
    return officialGithubResponse(input, current.commit, current.files)
  })
  return {
    fetch,
    publishContext(version: string, suffix = '') {
      head = snapshot(version, suffix)
      commits.set(head.commit, head)
      return head.commit
    },
    publishExtra(extra: ExtraOfficialPlugin, version = '9.0.0') {
      head = snapshot(version, '', extra)
      commits.set(head.commit, head)
      return head.commit
    },
  }
}
