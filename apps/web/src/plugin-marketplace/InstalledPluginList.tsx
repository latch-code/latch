import { useMemo, useState, type ReactNode } from 'react'
import type { PluginCatalogLocaleListing, PluginCatalogUpdateStatus, PluginPackageSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, EmptyState, Icon, SearchField } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { pendingPluginChange } from '../settings/pluginAssets.ts'
import { PluginMarketIcon } from './PluginArtwork.tsx'
import type { InstalledPluginUpdateControl } from './PluginAddMarketplace.tsx'

const COPY = defineCopy(
  {
    installed: '已安装的插件',
    empty: '还没有已安装的插件',
    noMatch: '没有匹配的已安装插件',
    clearFilter: '清除筛选',
    search: '筛选已安装的插件',
    installedVersion: (version: string) => `已安装 v${version}`,
    availableVersion: (version: string) => `可更新到 v${version}`,
    current: '已是最新',
    ahead: '已安装较新版本',
    changed: '版本号相同，来源内容有改动',
    modified: '有本地改动',
    check: '检查更新',
    reviewRelease: (version: string) => `审阅 v${version} 更新`,
    reviewUpdate: '审阅更新',
    manage: '管理',
    configure: '配置',
    sourceOfficial: '官方',
    sourceNpm: 'npm',
    sourceGit: 'Git',
    sourceLocal: '本机',
    sourceCustom: '自定义',
    count: (shown: number, total: number) => `${formatNumber(shown)} / ${formatNumber(total)} 个插件`,
  },
  {
    installed: 'Installed plugins',
    empty: 'No installed plugins yet',
    noMatch: 'No matching installed plugins',
    clearFilter: 'Clear filter',
    search: 'Filter installed plugins',
    installedVersion: (version: string) => `Installed v${version}`,
    availableVersion: (version: string) => `Update to v${version} available`,
    current: 'Up to date',
    ahead: 'Newer version installed',
    changed: 'Source contents changed within this version',
    modified: 'Local changes',
    check: 'Check for updates',
    reviewRelease: (version: string) => `Review v${version} update`,
    reviewUpdate: 'Review update',
    manage: 'Manage',
    configure: 'Configure',
    sourceOfficial: 'Official',
    sourceNpm: 'npm',
    sourceGit: 'Git',
    sourceLocal: 'Local',
    sourceCustom: 'Custom',
    count: (shown: number, total: number) => `${formatNumber(shown)} of ${formatNumber(total)} plugins`,
  },
)

export interface OfficialCatalogListing {
  id: string
  facets: readonly string[]
  zh: PluginCatalogLocaleListing
  en: PluginCatalogLocaleListing
  remoteListing?: boolean
}

interface OfficialRelease {
  entry: OfficialCatalogListing
  version: string
  status: PluginCatalogUpdateStatus | undefined
}

function updateText(status: PluginCatalogUpdateStatus | undefined, version: string | undefined, checked: boolean, hasDraft: boolean) {
  switch (status) {
    case 'available':
      return version ? COPY.availableVersion(version) : undefined
    case 'current':
      return checked && !hasDraft ? COPY.current : undefined
    case 'older':
      return checked ? COPY.ahead : undefined
    case 'same-version-changed':
      return COPY.changed
    case 'local-changes':
      return COPY.modified
  }
  return undefined
}

function sourceBadge(record: PluginPackageSummary): string {
  if (record.catalog) return COPY.sourceOfficial
  if (record.npm) return COPY.sourceNpm
  if (record.external) {
    return record.external.source.kind === 'git' || record.external.source.kind === 'github' ? COPY.sourceGit : COPY.sourceLocal
  }
  return COPY.sourceCustom
}

/** Whether the plugin exposes user-facing configuration (settings page, options, services, tools, models or Harnesses). */
function isConfigurable(record: PluginPackageSummary): boolean {
  if ((record.pages ?? 0) > 0) return true
  return record.capabilities.some(capability => {
    const kind = capability.split(':')[0]
    return (
      kind === 'setting'
      || kind === 'service'
      || kind === 'model-service'
      || kind === 'harness-offer'
      || kind === 'tool'
      || kind === 'provider'
      || kind === 'harness'
    )
  })
}

export function InstalledPluginList({
  records,
  releases,
  lang,
  connected,
  locked,
  officialStatus,
  failure,
  onCheck,
  updateControl,
  switchControl,
  onReviewUpdate,
  onReviewDraft,
  onManage,
  onPrefetch,
}: {
  records: PluginPackageSummary[]
  releases: OfficialRelease[]
  lang: 'en' | 'zh'
  connected: boolean
  locked: boolean
  officialStatus: 'checking' | 'checked' | 'failed' | undefined
  failure: string
  onCheck: () => void
  updateControl: (record: PluginPackageSummary, disabled: boolean, hasDraft: boolean) => InstalledPluginUpdateControl | null
  switchControl: (record: PluginPackageSummary, name: string) => ReactNode
  onReviewUpdate: (entry: OfficialCatalogListing) => void
  onReviewDraft: (id: string) => void
  onManage: (id: string) => void
  onPrefetch?: ((record: PluginPackageSummary) => void) | undefined
}) {
  const [checkId, setCheckId] = useState<string>()
  const [filter, setFilter] = useState('')
  const installed = useMemo(() => records.filter(record => record.appliedRevision !== undefined), [records])
  const releaseById = useMemo(() => new Map(releases.map(item => [item.entry.id, item])), [releases])
  const query = filter.trim().toLowerCase()
  const shown = useMemo(() => {
    if (!query) return installed
    return installed.filter(record => {
      const release = record.catalog ? releaseById.get(record.id) : undefined
      const haystack = [
        record.id,
        record.name,
        record.description,
        release?.entry[lang].name ?? '',
        release?.entry[lang].summary ?? '',
        sourceBadge(record),
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [installed, lang, query, releaseById])

  if (!installed.length) return <EmptyState title={COPY.empty} />
  return (
    <div className="plugin-installed-section">
      {installed.length > 3 && (
        <div className="plugin-installed-toolbar">
          <SearchField className="plugin-market-search" label={COPY.search} value={filter} onValueChange={setFilter} />
          {query && <span className="plugin-installed-count">{COPY.count(shown.length, installed.length)}</span>}
        </div>
      )}
      {shown.length === 0 ? (
        <EmptyState title={COPY.noMatch} action={<Button onClick={() => setFilter('')}>{COPY.clearFilter}</Button>} />
      ) : (
        <ul className="plugin-installed-list" role="list" aria-label={COPY.installed}>
          {shown.map(record => {
            const isOfficial = Boolean(record.catalog)
            const release = isOfficial ? releaseById.get(record.id) : undefined
            const change = pendingPluginChange(record)
            const applied = record.appliedVersion ?? (change ? undefined : record.version)
            const name = release?.entry[lang].name ?? record.name
            const description = release?.entry[lang].summary ?? record.description
            const extraUpdate = !isOfficial ? updateControl(record, locked, !!change) : null
            const statusKind = isOfficial ? release?.status : extraUpdate?.status
            const statusVersion = isOfficial ? release?.version : extraUpdate?.version
            const statusChecked = isOfficial
              ? Boolean(release) && connected && officialStatus === 'checked'
              : extraUpdate?.status !== undefined
            const status = updateText(statusKind, statusVersion, statusChecked, !!change)
            const checking = officialStatus === 'checking' && connected
            const failed = isOfficial
              ? checkId === record.id && officialStatus === 'failed' && connected
                ? failure
                : undefined
              : extraUpdate?.error
            const configurable = isConfigurable(record)
            const prefetch = onPrefetch ? () => onPrefetch(record) : undefined
            return (
              <li
                key={record.id}
                className="plugin-installed-card"
                data-disabled={!record.enabled || undefined}
                data-attention={record.unavailableReason !== undefined || undefined}
                onMouseEnter={prefetch}>
                <header className="plugin-installed-header">
                  <button
                    type="button"
                    className="plugin-installed-open"
                    disabled={!connected || locked}
                    onFocus={prefetch}
                    onClick={() => onManage(record.id)}>
                    <PluginMarketIcon id={record.id} size={20} bundled={isOfficial} framed />
                    <span className="plugin-installed-title-block">
                      <span className="plugin-installed-title-row">
                        <h3>
                          <VisibleText text={name} />
                        </h3>
                        <span className="plugin-installed-source-pill">{sourceBadge(record)}</span>
                      </span>
                      {(applied || change || status) && (
                        <span className="plugin-installed-version">
                          {applied && (
                            <span>
                              <VisibleText text={COPY.installedVersion(applied)} />
                            </span>
                          )}
                          {change && (
                            <span>
                              <VisibleText text={`${change.status} v${record.version}`} />
                            </span>
                          )}
                          {status && (
                            <span className="plugin-installed-status" role="status" data-update={statusKind === 'available' || undefined}>
                              {status}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                  </button>
                  <Button
                    className="plugin-installed-manage"
                    data-review-return={record.id}
                    size="sm"
                    variant={configurable ? 'outline' : 'ghost'}
                    disabled={!connected || locked}
                    onFocus={prefetch}
                    onClick={() => onManage(record.id)}>
                    {configurable ? COPY.configure : COPY.manage}
                    <Icon icon={ChevronRightGlyph} size={12} />
                  </Button>
                </header>
                {description && (
                  <p className="plugin-installed-description">
                    <VisibleText text={description} />
                  </p>
                )}
                {record.unavailableReason && (
                  <p className="plugin-market-note" data-tone="warn">
                    <VisibleText text={record.unavailableReason} />
                  </p>
                )}
                <footer>
                  {switchControl(record, name)}
                  <div className="plugin-market-actions">
                    {change && (
                      <Button
                        variant="primary"
                        disabled={!connected || locked}
                        aria-haspopup="dialog"
                        onClick={() => onReviewDraft(record.id)}>
                        {change.review}
                      </Button>
                    )}
                    {isOfficial ? (
                      <>
                        <Button
                          variant="ghost"
                          disabled={!connected || checking || locked}
                          loading={checking && checkId === record.id}
                          onClick={() => {
                            setCheckId(record.id)
                            onCheck()
                          }}>
                          {COPY.check}
                        </Button>
                        {release?.status === 'available' && (
                          <Button
                            variant={change ? 'outline' : 'primary'}
                            disabled={!connected || checking || locked}
                            aria-haspopup="dialog"
                            onClick={() => onReviewUpdate(release.entry)}>
                            {change ? <VisibleText text={COPY.reviewRelease(release.version)} /> : COPY.reviewUpdate}
                          </Button>
                        )}
                      </>
                    ) : (
                      extraUpdate?.actions
                    )}
                  </div>
                </footer>
                {failed && (
                  <p className="plugin-market-note" data-tone="error" role="status">
                    {failed}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
