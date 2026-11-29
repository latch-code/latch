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
    revision: '1d4cc2ba7de91ae0161907fb94263e4622d5842a3ee20c0a68737c52a780dbfe',
    executionHash: '42308c4da22209a9ed259422f5c0dd93f6fbea4606af4b21a1225a202e958d70',
  },
  'release-check': { revision: '69eb998cfca8531f7be41488c6472c061a12e6c824337c3410a85668179b9b54', executionHash: undefined },
  'context-insights': {
    revision: 'bcce4ce80765d646f1e4642d6285b7d7c564f430cdfa1ae153702f33172a84b6',
    executionHash: 'd5993634b1b335955376cfc58adc9980f4307ab9719a94b032051e8efbcfe61b',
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
