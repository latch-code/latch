import type { PluginCatalogUpdateStatus } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { PluginAssetDescriptor } from './plugin-assets.ts'
import type { checkedPluginBundle } from './plugin-package-bundle.ts'
import { compareReleaseVersions } from './npm-source.ts'

type CatalogBundle = ReturnType<typeof checkedPluginBundle>

export function catalogUpdate(candidate: CatalogBundle, record: PluginAssetDescriptor): PluginCatalogUpdateStatus {
  const { revision, bundle } = candidate,
    version = bundle.manifest.version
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
