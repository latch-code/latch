import type { PluginCatalogUpdateStatus } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { PluginAssetDescriptor } from './plugin-assets.ts'
import { z } from 'zod'
import { checkedPluginBundle } from './plugin-package-bundle.ts'
import { compareReleaseVersions, releaseVersionSchema } from './npm-source.ts'

type CatalogBundle = ReturnType<typeof checkedPluginBundle>

export function catalogUpdate(candidate: CatalogBundle, record: PluginAssetDescriptor): PluginCatalogUpdateStatus {
  return catalogVersionStatus({ revision: candidate.revision, version: candidate.bundle.manifest.version }, record)
}

function catalogVersionStatus(
  { revision, version }: { revision: string; version: string },
  record: PluginAssetDescriptor,
): PluginCatalogUpdateStatus {
  if (!record.catalog || record.npm || record.source) return 'different-source'
  if (record.revision !== record.catalog.revision) return 'local-changes'
  if (record.revision === revision) return 'current'
  const precedence = compareReleaseVersions(version, record.catalog.version)
  if (precedence !== 1) return precedence === 0 ? 'same-version-changed' : 'older'
  if (record.appliedVersion !== undefined) {
    const applied = compareReleaseVersions(version, record.appliedVersion)
    if (applied !== 1) return applied === 0 ? 'same-version-changed' : 'older'
  }
  return 'available'
}

export function catalogUpdateError(status: Exclude<PluginCatalogUpdateStatus, 'available'>): AppError {
  switch (status) {
    case 'current':
      return new AppError(409, 'plugin-catalog-current', '这个官方版本已暂存。')
    case 'older':
      return new AppError(409, 'plugin-catalog-older', '这个官方版本没有比草稿和已应用版本更新。')
    case 'local-changes':
      return new AppError(409, 'plugin-catalog-local-changes', '草稿有本机改动，已保留。')
    case 'different-source':
      return new AppError(409, 'plugin-catalog-different-source', '这个标识已被其他来源的插件使用，已保留其草稿。')
    default:
      return new AppError(409, 'plugin-catalog-same-version-changed', '官方版本号相同但内容不同，请等待带有新版本号的发行。')
  }
}

// The desktop main process forwards the index from its independently verified official archive over host.sock.
// Keep a single bounded, short-lived snapshot. A bundle cannot name its own origin or override a newer local release.
const entry = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  version: releaseVersionSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
  commit: z.string().regex(/^(?!0+$)[a-f0-9]{40}$/u),
})
export const forwardedIndexSchema = z.strictObject({
  offlineCatalog: z
    .array(entry)
    .min(1)
    .max(64)
    .refine(list => new Set(list.map(item => item.id)).size === list.length && list.every(item => item.commit === list[0]?.commit)),
})
export const forwardedReleaseSchema = z.strictObject({ commit: entry.shape.commit, bundle: z.unknown() })

export function forwardedCatalog(local: (id: string) => { checked: CatalogBundle } | undefined) {
  let index = new Map<string, z.infer<typeof entry>>()
  let expires = 0
  function assertCurrent(item: z.infer<typeof entry>) {
    const known = local(item.id)?.checked
    if (!known || known.revision === item.revision) return
    const order = compareReleaseVersions(item.version, known.bundle.manifest.version)
    if (order !== 1) throw catalogUpdateError(order === 0 ? 'same-version-changed' : 'older')
  }
  return {
    check(items: z.infer<typeof entry>[], records: PluginAssetDescriptor[]) {
      items.forEach(assertCurrent)
      index = new Map(items.map(item => [item.id, item]))
      expires = performance.now() + 5 * 60_000
      const installed = new Map(records.map(record => [record.id, record]))
      return {
        plugins: items.map(item => {
          const record = installed.get(item.id)
          return { id: item.id, ...(record ? { updateStatus: catalogVersionStatus(item, record) } : {}) }
        }),
      }
    },
    release(id: string, content: z.infer<typeof forwardedReleaseSchema>, revision?: string) {
      const item = index.get(id)
      if (!item || performance.now() >= expires || item.commit !== content.commit || (revision && revision !== item.revision))
        throw new AppError(409, 'plugin-package-changed', '请重新检查官方目录后再试。')
      assertCurrent(item)
      const checked = checkedPluginBundle(content.bundle)
      if (checked.bundle.manifest.id !== id || checked.bundle.manifest.version !== item.version || checked.revision !== item.revision)
        throw new AppError(409, 'plugin-package-changed', '官方插件内容与已核对的目录不一致，请重新预览。')
      return { checked, commit: item.commit }
    },
  }
}
