import type { PluginCatalogListing } from '@latch-code/protocol'
import { vi } from 'vitest'
import {
  exampleOfficialPackages,
  officialGithubResponse,
  officialRepositoryFixture,
  type OfficialRepositoryPackage,
} from '@latch-code/testkit'
import type { FetchLike } from '../../src/egress.ts'

const id = 'context-insights'

interface ExtraOfficialPlugin {
  id: string
  manifest: Record<string, unknown>
  files: Array<{ path: string; content: string }>
  listing?: PluginCatalogListing
  /** A catalog entry without the copy the market shows, which no Host accepts. */
  unlisted?: true
}

const copy = (name: string) => ({ name, kind: 'Tool', summary: name, use: name, agent: name, access: name })

function snapshot(version?: string, suffix = '', extra?: ExtraOfficialPlugin) {
  const packages = exampleOfficialPackages().map(entry =>
    entry.id === id
      ? {
          ...entry,
          manifest: version ? { ...entry.manifest, version } : entry.manifest,
          files: entry.files.map(file => ({ ...file, content: file.content + suffix })),
        }
      : entry,
  )
  if (extra)
    packages.push({
      id: extra.id,
      declaration: extra.manifest.formatVersion === 2 ? 'latch-app.json' : 'latch-plugin.json',
      manifest: extra.manifest,
      files: extra.files,
      listing: extra.unlisted
        ? ({} as OfficialRepositoryPackage['listing'])
        : (extra.listing ?? { facets: ['tool'], zh: copy(extra.id), en: copy(extra.id) }),
    })
  return officialRepositoryFixture(packages)
}

/** A public GitHub main branch that starts as the examples: the catalog a test Host has kept from its last check. */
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
