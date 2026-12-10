import { useMemo, useState, type ReactNode } from 'react'
import type { PluginCatalogLocaleListing, PluginCatalogUpdateStatus, PluginPackageSummary } from '@latch-code/protocol'
import { Button, EmptyState } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { pendingPluginChange } from '../settings/pluginAssets.ts'
import type { InstalledPluginUpdateControl } from './PluginAddMarketplace.tsx'

const COPY = defineCopy(
  {
    installed: '已安装的插件',
    empty: '还没有已安装的插件',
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
  },
  {
    installed: 'Installed plugins',
    empty: 'No installed plugins yet',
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
}) {
  const [checkId, setCheckId] = useState<string>()
  const installed = useMemo(() => records.filter(record => record.appliedRevision !== undefined), [records])
  const releaseById = useMemo(() => new Map(releases.map(item => [item.entry.id, item])), [releases])
  if (!installed.length) return <EmptyState title={COPY.empty} />
  return (
    <ul className="plugin-installed-list" role="list" aria-label={COPY.installed}>
      {installed.map(record => {
        const isOfficial = Boolean(record.catalog)
        const release = isOfficial ? releaseById.get(record.id) : undefined
        const change = pendingPluginChange(record)
        const applied = record.appliedVersion ?? (change ? undefined : record.version)
        const name = release?.entry[lang].name ?? record.name
        const description = release?.entry[lang].summary ?? record.description
        const extraUpdate = !isOfficial ? updateControl(record, locked, !!change) : null
        const statusKind = isOfficial ? release?.status : extraUpdate?.status
        const statusVersion = isOfficial ? release?.version : extraUpdate?.version
        const statusChecked = isOfficial ? Boolean(release) && connected && officialStatus === 'checked' : extraUpdate?.status !== undefined
        const status = updateText(statusKind, statusVersion, statusChecked, !!change)
        const checking = officialStatus === 'checking' && connected
        const failed = isOfficial
          ? checkId === record.id && officialStatus === 'failed' && connected
            ? failure
            : undefined
          : extraUpdate?.error
        return (
          <li key={record.id} className="plugin-installed-card">
            <header>
              <h3>
                <VisibleText text={name} />
              </h3>
              <Button
                className="plugin-installed-manage"
                data-review-return={record.id}
                size="sm"
                variant="ghost"
                disabled={!connected || locked}
                onClick={() => onManage(record.id)}>
                {COPY.manage}
              </Button>
            </header>
            {(applied || change || status) && (
              <div className="plugin-installed-version">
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
              </div>
            )}
            {description && (
              <p className="plugin-installed-description">
                <VisibleText text={description} />
              </p>
            )}
            {record.unavailableReason && (
              <p className="plugin-market-note">
                <VisibleText text={record.unavailableReason} />
              </p>
            )}
            <footer>
              {switchControl(record, name)}
              <div className="plugin-market-actions">
                {change && (
                  <Button variant="primary" disabled={!connected || locked} aria-haspopup="dialog" onClick={() => onReviewDraft(record.id)}>
                    {change.review}
                  </Button>
                )}
                {isOfficial ? (
                  <>
                    <Button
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
              <p className="plugin-market-note" role="status">
                {failed}
              </p>
            )}
          </li>
        )
      })}
    </ul>
  )
}
