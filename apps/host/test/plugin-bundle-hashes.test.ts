import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { catalogPackages } from '../../../examples/marketplace/build.ts'
import { readCatalogFolders } from '../src/plugin-external-reader.ts'
import { checkedPluginBundle } from '../src/plugin-package-bundle.ts'

// Installed plugins keep their approvals only while these stay the same: a change to how bundles are normalised or
// hashed would ask everyone to confirm the same code again. Update a value only together with its example's contents.
const PINNED = {
  'shift-handoff': { revision: 'd6cd8eae8c77846d348f4ef875d5b30d524932841eaa42d55524eea227ad809a', executionHash: undefined },
  'release-review': {
    revision: '49bf1fce57142034065475ab0b1e5b054d549a465e6072590d27b964a3a13910',
    executionHash: '10fd39984a91ee20340971a6e1e0c220e36d5d87fccdec824b35a29abc75fb30',
  },
  'release-check': { revision: 'c6ede096af39fad487e0f208c97f8dfff7e37dacf2f106c78f0a8d37e812e18b', executionHash: undefined },
  'context-insights': {
    revision: '162dced1b52685239bec63bee046505f62acc58c077714024166d0efc8af434d',
    executionHash: '06feabb5670dfddd0aa090779b75b8ebb876676f1601fbcb834411178b78f25e',
  },
}

describe('catalog bundle hashes', () => {
  it('keep the revision and execution hash of every catalog example', () => {
    const hashes = Object.fromEntries(
      Object.entries(catalogPackages()).map(([id, bundle]) => {
        const { revision, executionHash } = checkedPluginBundle(bundle)
        return [id, { revision, executionHash }]
      }),
    )
    expect(hashes).toEqual(PINNED)
  })

  it('give the same hashes when the examples are read as a source folder catalog', async () => {
    const root = resolve('examples')
    const files = { read: (path: string) => readFile(join(root, path)).catch(() => undefined) }
    const folders = new Map(Object.keys(PINNED).map(id => [id, id]))
    const read = await readCatalogFolders(files, folders)
    expect(
      Object.fromEntries(read.map(({ bundle, revision, executionHash }) => [bundle.manifest.id, { revision, executionHash }])),
    ).toEqual(PINNED)
  })
})
