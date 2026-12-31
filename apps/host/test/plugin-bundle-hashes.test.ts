import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { catalogPackages } from '../../../examples/marketplace/build.ts'
import { readCatalogFolders } from '../src/plugin-external-reader.ts'
import { checkedPluginBundle } from '../src/plugin-package-bundle.ts'

// Installed plugins keep their approvals only while these stay the same: a change to how bundles are normalised or
// hashed would ask everyone to confirm the same code again. Update a value only together with its example's contents.
const PINNED = {
  'shift-handoff': { revision: 'add5469eff96526c0a6eec2dcc02c659fc9560c65dd43a9bf530d249377cfa4c', executionHash: undefined },
  'release-review': {
    revision: '2d6440e0319f63ba11031855a111c4e50ee8e4fb1a4a272449a70c6fef8dbb0d',
    executionHash: 'a28f25c1802930bfe14eff2d37365ab40ebf136f29b6c16d5ce34691a5f28fe2',
  },
  'release-check': { revision: '83c29323556bae99b8d0b4a0cf8ad4a409105c43eff68c8be512f3b5b98c3f36', executionHash: undefined },
  'context-insights': {
    revision: 'b056aa7c223218c61c2645080e3a745105ec52d5c1f6558dcfb3d7a8b3e495e9',
    executionHash: 'cb0ab26061e8bd79dfd32025ad59f04eff4c890b734ee82bb9b10807ad09d3bd',
  },
  lark: {
    revision: '15675b9de30f7a7c4a10b4cf002446381608f2c13d619f731f9ea5b933e86aad',
    executionHash: '1309119a0781fa0fc4f21eeaa1ce12aecc896fdea1da344683f1a7c1675086d3',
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
