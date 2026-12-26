import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { OFFICIAL_PLUGIN_CATALOG_REPOSITORY } from '@latch-code/protocol'
import type {
  AppSnapshot,
  PluginCatalogCheckResult,
  PluginCatalogListEntry,
  PluginCatalogPreview,
  PluginCatalogUpdateStatus,
  PluginPackageSummary,
} from '@latch-code/protocol'
import {
  Button,
  Collapse,
  Dialog,
  EmptyState,
  FoldHeader,
  Icon,
  InlineNotice,
  MOTION,
  PlusGlyph,
  RefreshGlyph,
  SearchField,
  Skeleton,
  Spinner,
  Tabs,
  usePresence,
} from '@latch-code/ui'
import { ArrowRight, LibraryBig, ListChecks, Package } from 'lucide-react'
import releasePreview from '../../../../examples/marketplace/release-check-preview.webp?url'
import { inlineError, storageScope } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { onAppUpdated } from '../core/appEvents.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { beforeHan, computerName, describeFailure, hereComputer } from '../core/securityCopy.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { Loading } from '../settings/common.tsx'
import { PluginFileViewer } from '../settings/CreatorPluginReview.tsx'
import { PluginAppliedResult, PluginRiskFacts, type AppliedPluginChange } from '../settings/PluginMutationReview.tsx'
import { canEditPluginPackages, pendingPluginChange, useIsRemoteManaged, useRemoteManagedComputerName } from '../settings/pluginAssets.ts'
import {
  invalidatePluginCache,
  peekCatalogCheck,
  peekPluginPackages,
  pluginAudienceKey,
  pluginSnapshotKey,
  prefetchPluginDetail,
  readPluginPackages,
} from '../settings/pluginCache.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import { BundledPluginPreview } from './BundledPluginPreview.tsx'
import { InstalledPluginList, type OfficialCatalogListing } from './InstalledPluginList.tsx'
import { useInstalledPluginSwitch } from './InstalledPluginSwitch.tsx'
import { MarketplacePluginDetail } from './MarketplacePluginDetail.tsx'
import type { MarketplaceTab } from './route.ts'
import { PluginMarketIcon } from './PluginArtwork.tsx'
import { usePluginAddMarketplace } from './PluginAddMarketplace.tsx'
import { usePluginInstallReview } from './PluginInstallReview.tsx'
import { PluginMutationRecovery, sshMutationScope } from './PluginMutationRecovery.tsx'
import {
  catalogPreviewKey,
  prefetchCatalogPreview,
  useOfficialPluginCheck,
  useOfficialPluginList,
  usePluginCatalog,
} from './usePluginCatalog.ts'

const COPY = defineCopy(
  {
    source: '插件来源',
    bundled: 'Latch 官方',
    officialRepo: '在 GitHub 查看此插件',
    check: '检查更新',
    checking: '正在检查官方插件目录…',
    checkFailed: (computer = hereComputer()) => `未能检查官方目录，目前显示${beforeHan(computer)}已有的版本。`,
    catalogUnread: '未能读取官方目录。',
    catalogLoading: '正在读取官方插件目录…',
    /** By the Host computer's name; without one, the computer that runs Latch. */
    catalogEmpty: (computer: string) => (computer ? `${computer} 尚未读取官方目录` : '尚未读取官方目录'),
    checkOffline: '连上工作台所在的电脑后即可检查更新。',
    checkConnection: '未收到工作台的回应，请检查连接后重试。',
    githubRateLimit: 'GitHub 暂时限制匿名读取，请稍后再点「检查更新」。',
    checked: '已检查官方目录。',
    noUpdates: '已检查官方目录，已添加的插件没有可用更新。',
    checkPluginFailed: '检查更新失败，请重试。',
    savedDraft: '已检查官方目录，已下载的版本可继续审阅。',
    available: (count: number) => `有 ${formatNumber(count)} 个官方插件可更新。`,
    officialSaved: '已保存这个官方版本，可在插件设置中管理。',
    addResults: '添加插件结果',
    introduction: '为工作台添加技能、会话面板和应用。',
    search: '搜索任务或插件',
    featured: '精选插件',
    filter: '贡献类型',
    clear: '清除搜索和筛选',
    results: (count: number) => `${formatNumber(count)} 个插件`,
    empty: '没有匹配的插件',
    use: '在哪里使用',
    agent: 'Agent 能做什么',
    access: '运行权限',
    publisher: '发布者',
    identity: '安装名称与标识',
    back: '返回',
    cancel: '取消',
    done: '完成',
    about: '能做什么与能访问什么',
    files: '文件与源码',
    review: '审阅并安装',
    reviewUpdate: '审阅更新',
    reviewVersion: '审阅插件',
    confirm: '确认',
    configureNow: '前往配置',
    openApp: (title: string) => `打开 ${title}`,
    managePlugin: '管理插件',
    manage: '查看已有插件',
    installedVersion: (version: string) => `已安装 v${version}`,
    availableVersion: (version: string) => `可更新到 v${version}`,
    detailUpToDate: '已是最新版本。',
    detailAhead: '已保存的版本比当前来源更新。',
    detailSameVersionChanged: '版本号相同，但来源内容已改动。',
    detailLocalChanges: '当前草稿有本地改动，已保留。',
    installed: '已安装',
    installedCount: (count: number) => `已安装（${formatNumber(count)}）`,
    localMatch: (computer = hereComputer()) => `${beforeHan(computer)}已有同标识插件`,
    localMatchVersion: (version: string, computer = hereComputer()) => `${beforeHan(computer)}上的同标识插件 · v${version}`,
    /** Made when read: the computer is named by the system the Latch app runs on. */
    updateStatus: (computer = hereComputer()) => ({
      current: '已保存此官方版本，可在插件设置中管理。',
      older: `${beforeHan(computer)}已保存更新的官方版本。`,
      'local-changes': '此插件有本地改动，请在插件设置中审阅。',
      'different-source': `${beforeHan(computer)}上已有插件使用此标识。`,
      'same-version-changed': '当前版本的官方内容已经改变，请在插件设置中查看已有插件。',
    }),
    uncertain: '暂时不知道这次操作是否完成。可重试同一请求。',
    retrySame: '重试同一请求',
    abandon: '放弃查询并关闭',
    keepRequest: '关闭并保留请求',
    stageHint: '下一步核对来源和权限，确认后安装。',
    updateHint: '下一步核对版本和权限，确认后更新。',
    /** Where plugins are installed, by the Host computer's name; without one, the computer that runs Latch. */
    local: (computer: string) => (computer ? `请在 ${computer} 上的 Latch 桌面端安装插件。` : '请用 Latch 桌面端安装插件。'),
    offline: '连上工作台所在的电脑后即可查找和添加插件。',
    loading: '正在读取已安装的插件…',
    bundleLoading: '正在读取插件审阅信息…',
    retry: '重试',
    create: '创建插件',
    createOffline: '连上工作台所在的电脑后即可创建插件。',
    preview: '样例项目的发布检查页面，显示逐项结果、证据和备注。',
  },
  {
    source: 'Plugin source',
    bundled: 'Latch official',
    officialRepo: 'View this plugin on GitHub',
    check: 'Check for updates',
    checking: 'Checking the official plugin catalog…',
    checkFailed: (computer = hereComputer()) => `Couldn’t check the official catalog. Showing versions already available on ${computer}.`,
    catalogUnread: 'Couldn’t read the official catalog.',
    catalogLoading: 'Reading the official plugin catalog…',
    catalogEmpty: (computer: string) =>
      computer ? `${computer} hasn’t read the official catalog yet` : 'The official catalog hasn’t been read yet',
    checkOffline: 'Connect to the computer running Latch to check for updates.',
    checkConnection: 'The workbench did not respond. Check the connection and try again.',
    githubRateLimit: 'GitHub has temporarily limited anonymous requests. Try checking again later.',
    checked: 'Official catalog checked.',
    noUpdates: 'Official catalog checked. No updates are available for your plugins.',
    checkPluginFailed: 'Update check failed. Try again.',
    savedDraft: 'Official catalog checked. A downloaded version is ready to review.',
    available: (count: number) => plural(count, { one: '{n} official plugin has an update.', other: '{n} official plugins have updates.' }),
    officialSaved: 'This official version is already saved. Manage it in plugin settings.',
    addResults: 'Add plugin results',
    introduction: 'Add skills, session panels and apps to your workbench.',
    search: 'Search by task or plugin',
    featured: 'Featured plugins',
    filter: 'Contribution type',
    clear: 'Clear search and filters',
    results: (count: number) => plural(count, { one: '{n} plugin', other: '{n} plugins' }),
    empty: 'No matching plugins',
    use: 'Where to use it',
    agent: 'What the agent gets',
    access: 'Access',
    publisher: 'Publisher',
    identity: 'Local name and ID',
    back: 'Back',
    cancel: 'Cancel',
    done: 'Done',
    about: 'What it does and can access',
    files: 'Files and source',
    review: 'Review and install',
    reviewUpdate: 'Review update',
    reviewVersion: 'Review plugin',
    confirm: 'Confirm',
    configureNow: 'Configure',
    openApp: (title: string) => `Open ${title}`,
    managePlugin: 'Manage plugin',
    manage: 'View local plugin',
    installedVersion: (version: string) => `Installed v${version}`,
    availableVersion: (version: string) => `Update to v${version} available`,
    detailUpToDate: 'Already up to date.',
    detailAhead: 'The saved version is newer than this source.',
    detailSameVersionChanged: 'Source contents changed within the same version.',
    detailLocalChanges: 'The current draft has local edits and was kept.',
    installed: 'Installed',
    installedCount: (count: number) => `Installed (${formatNumber(count)})`,
    localMatch: (computer = hereComputer()) => `Plugin with the same ID on ${computer}`,
    localMatchVersion: (version: string, computer = hereComputer()) => `Plugin with the same ID on ${computer} · v${version}`,
    updateStatus: (computer = hereComputer()) => ({
      current: 'This official version is already saved. Manage it in plugin settings.',
      older: `A newer official version is already saved on ${computer}.`,
      'local-changes': 'This plugin has local changes. Review it in plugin settings.',
      'different-source': `A local plugin already uses this ID on ${computer}.`,
      'same-version-changed': 'The official content changed within this version. View your existing plugin in settings.',
    }),
    uncertain: 'The outcome is unknown. You can retry the same request.',
    retrySame: 'Retry same request',
    abandon: 'Stop checking and close',
    keepRequest: 'Close and keep request',
    stageHint: 'Review the source and permissions before confirming installation.',
    updateHint: 'Review the version and permissions before confirming the update.',
    local: (computer: string) =>
      computer
        ? `Install plugins in the Latch desktop app on ${computer}.`
        : 'Install plugins in the Latch desktop app on the computer that runs Latch.',
    offline: 'Connect to the computer running Latch to find and add plugins.',
    loading: 'Reading local plugins…',
    bundleLoading: 'Reading plugin review…',
    retry: 'Retry',
    create: 'Create plugin',
    createOffline: 'Connect to the computer running Latch to create a plugin.',
    preview: 'A sample release check showing per-item results, evidence and notes.',
  },
)

const FACET_NAMES = defineCopy(
  { skill: '技能', panel: '会话面板', app: '应用页面', tool: '工具' },
  { skill: 'Skill', panel: 'Session panel', app: 'App page', tool: 'Tool' },
)
const FILTER_NAMES = defineCopy(
  { all: '全部', skill: '技能', panel: '会话面板', app: '应用页面', tool: '工具' },
  { all: 'All', skill: 'Skills', panel: 'Session panels', app: 'App pages', tool: 'Tools' },
)
const FACETS = ['skill', 'panel', 'app', 'tool'] as const
/** Placeholder cards while the catalog is read: about one screen of them, whatever the catalog turns out to hold. */
const LOADING_CARDS = [0, 1, 2, 3, 4, 5]
type Facet = 'all' | (typeof FACETS)[number]

function pluginFacets(entry: OfficialCatalogListing) {
  return FACETS.filter(value => entry.facets.includes(value))
}

function PluginTags({ entry }: { entry: OfficialCatalogListing }) {
  return (
    <ul className="plugin-market-tags" role="list" aria-label={COPY.filter}>
      {pluginFacets(entry).map(value => (
        <li key={value}>{FACET_NAMES[value]}</li>
      ))}
    </ul>
  )
}

function catalogStatus(record: PluginPackageSummary | undefined, previewStatus?: PluginCatalogUpdateStatus) {
  if (record && !record.catalog) return 'different-source'
  return previewStatus ?? record?.catalogUpdate?.status
}

function CatalogVersions({
  record,
  version,
  status,
}: {
  record: PluginPackageSummary | undefined
  version: string
  status: PluginCatalogUpdateStatus | undefined
}) {
  const computer = useRemoteManagedComputerName()
  const applied = record?.appliedVersion ?? (record?.revision === record?.appliedRevision ? record?.version : undefined)
  const pending = record && pendingPluginChange(record)
  const local = applied ?? record?.version
  return (
    <div className="plugin-market-versions">
      <span>{status === 'available' ? <strong>{COPY.availableVersion(version)}</strong> : `v${version}`}</span>
      {status === 'different-source' ? (
        <span>{local ? COPY.localMatchVersion(local, computer) : COPY.localMatch(computer)}</span>
      ) : (
        <>
          {record?.appliedRevision && <span>{applied ? COPY.installedVersion(applied) : COPY.installed}</span>}
          {record && pending && (
            <span>
              {pending.status} v{record.version}
            </span>
          )}
        </>
      )}
    </div>
  )
}

/**
 * An official plugin before anything is saved: what it is for, its cover, what it does and can access, its files, and — on
 * a device that may install it — the Host's risk facts for the exact catalog revision.
 */
function CatalogOverview({
  entry,
  record,
  status,
  preview,
  version,
  manifestName,
  checkControls,
  installedView,
  children,
}: {
  entry: OfficialCatalogListing
  record: PluginPackageSummary | undefined
  status: PluginCatalogUpdateStatus | undefined
  preview: PluginCatalogPreview | null
  version: string | undefined
  manifestName: string | undefined
  checkControls: ReactNode
  installedView: boolean
  children: ReactNode
}) {
  const lang = useLocale() === 'en' ? 'en' : 'zh'
  const listing = entry[lang]
  const [about, setAbout] = useState(true)
  const [files, setFiles] = useState(false)
  const aboutId = useId()
  const filesId = useId()
  const source = preview?.review.source
  const commit = source?.kind === 'catalog' ? source.commit : undefined
  return (
    <div className="plugin-market-dialog-body">
      <div className="plugin-market-dialog-identity">
        {!installedView && <PluginMarketIcon id={entry.id} size={20} bundled framed />}
        <div className="plugin-market-dialog-meta">
          <span>{COPY.publisher} · Latch</span>
          {version && <CatalogVersions record={record} version={version} status={status} />}
        </div>
      </div>
      {!installedView && (
        <>
          <PluginTags entry={entry} />
          <p className="plugin-market-dialog-summary">
            <VisibleText text={listing.summary} />
          </p>
        </>
      )}
      <a href={`${OFFICIAL_PLUGIN_CATALOG_REPOSITORY}/tree/${commit ?? 'main'}/plugins/${entry.id}`} target="_blank" rel="noreferrer">
        {COPY.officialRepo}
      </a>
      {checkControls}
      {!installedView
        && (entry.id === 'release-check' ? (
          <img className="plugin-market-detail-image" src={releasePreview} alt={COPY.preview} width={734} height={541} />
        ) : (
          <BundledPluginPreview id={entry.id} />
        ))}
      {!installedView && (
        <div className="plugin-market-dialog-fold">
          <FoldHeader open={about} onOpenChange={setAbout} aria-controls={aboutId}>
            {COPY.about}
          </FoldHeader>
          <Collapse open={about} id={aboutId}>
            <dl className="plugin-market-facts">
              <div>
                <dt>{COPY.use}</dt>
                <dd>
                  <VisibleText text={listing.use} />
                </dd>
              </div>
              <div>
                <dt>{COPY.agent}</dt>
                <dd>
                  <VisibleText text={listing.agent} />
                </dd>
              </div>
              <div>
                <dt>{COPY.access}</dt>
                <dd>
                  <VisibleText text={listing.access} />
                </dd>
              </div>
              {manifestName && (
                <div>
                  <dt>{COPY.identity}</dt>
                  <dd>
                    <VisibleText text={manifestName} /> · <code>{entry.id}</code>
                  </dd>
                </div>
              )}
            </dl>
          </Collapse>
        </div>
      )}
      {preview && (
        <div className="plugin-market-dialog-fold">
          <FoldHeader open={files} onOpenChange={setFiles} aria-controls={filesId} meta={formatNumber(preview.bundle.files.length + 1)}>
            {COPY.files}
          </FoldHeader>
          <Collapse open={files} id={filesId} lazy>
            <div className="creator-plugin-review">
              <PluginFileViewer bundle={preview.bundle} />
            </div>
          </Collapse>
        </div>
      )}
      {children}
    </div>
  )
}

export function PluginMarketplace({
  open,
  connected = true,
  snapshot,
  access,
  showBundled,
  source,
  onSourceChange,
  managingPluginId,
  onManagingPluginChange,
  onManage,
  onChanged,
  onOpenSession,
  onOpenApp,
  onOpenProvider,
  onOpenHarness,
  onCreatePlugin,
  creatorBlockedReason,
}: {
  open: boolean
  connected?: boolean
  snapshot: AppSnapshot
  access: DeviceAccess
  showBundled: boolean
  source: MarketplaceTab
  onSourceChange: (value: MarketplaceTab) => void
  /** When provided alongside `onManagingPluginChange`, plugin details render inline in the full Marketplace canvas. */
  managingPluginId?: string | null | undefined
  onManagingPluginChange?: ((id: string | null) => void) | undefined
  onManage?: ((id: string) => void) | undefined
  onChanged?: (() => void) | undefined
  onOpenSession?: ((id: string) => void) | undefined
  onOpenApp?: ((target: { pluginId: string; appId: string }) => void) | undefined
  onOpenProvider?: ((providerId: string) => void) | undefined
  onOpenHarness?: ((agentId: string) => void) | undefined
  onCreatePlugin?: (query?: string) => void
  creatorBlockedReason?: string | undefined
}) {
  const api = useApi()
  const lang = useLocale() === 'en' ? 'en' : 'zh'
  const isRemoteManaged = useIsRemoteManaged()
  const computer = useRemoteManagedComputerName(snapshot.hostName)
  const canEdit = access.scopes.has('view') && canEditPluginPackages(snapshot, access, isRemoteManaged)
  const sshScope = sshMutationScope(api, snapshot, access, canEdit && isRemoteManaged)
  const sshOrigin = sshScope ? storageScope(api) : undefined
  const npmEnabled = snapshot.catalog?.features?.pluginNpmRegistry === true
  const externalEnabled = snapshot.catalog?.features?.pluginExternalSources === true
  const canAdd = canEdit && (npmEnabled || externalEnabled)
  const showAdd = canAdd && (source === 'add' || !showBundled)
  const showTabs = canEdit && showBundled
  const showInstalled = showTabs && source === 'installed'
  const showFeatured = showBundled && !showAdd && !showInstalled
  const inWorkspaceDetail = onManagingPluginChange !== undefined
  const activeDetailId = inWorkspaceDetail && canEdit && managingPluginId ? managingPluginId : null
  const [selected, setSelected] = useState<OfficialCatalogListing | null>(null)
  // The saved draft the dialog reviews, then what was applied.
  const [review, setReview] = useState<{ id: string; revision?: string; done?: AppliedPluginChange } | null>(null)
  const [closingView, setClosingView] = useState<
    | { kind: 'overview'; entry: OfficialCatalogListing; preview: PluginCatalogPreview | null }
    | { kind: 'done'; done: AppliedPluginChange }
    | null
  >(null)
  const [query, setQuery] = useState('')
  const [facet, setFacet] = useState<Facet>('all')
  const storageKey = JSON.stringify([snapshot.host?.hostId, snapshot.device.id])
  const audience = pluginAudienceKey(snapshot, access, isRemoteManaged)
  const structureKey = pluginSnapshotKey(snapshot)
  const official = useOfficialPluginCheck(open && showBundled && !showAdd && canEdit, connected, audience)
  const checkedCatalog = canEdit ? official.check?.result : undefined
  // Nothing ships with the page: the cards are what the Host holds, shown at once, then what its check of GitHub says.
  const listed = useOfficialPluginList(open && showBundled && !showAdd && !checkedCatalog, connected, audience)
  const catalogEntries: readonly PluginCatalogListEntry[] | undefined = checkedCatalog?.plugins ?? listed.plugins
  const activeCatalog = useMemo<OfficialCatalogListing[]>(
    () => (catalogEntries ?? []).map(({ id, listing }) => ({ id, ...listing })),
    [catalogEntries],
  )
  const filters = useMemo<Facet[]>(
    () => ['all', ...FACETS.filter(value => activeCatalog.some(entry => entry.facets.includes(value)))],
    [activeCatalog],
  )
  const activeFacet: Facet = filters.includes(facet) ? facet : 'all'
  const [installationList, setInstallationList] = useState<{
    scope: string
    catalog: PluginCatalogCheckResult | undefined
    packages: PluginPackageSummary[]
  } | null>(() => {
    // A list still held was read after the last change to any package, so it is fresher than the catalog answer held
    // beside it: the page opens again on the same statuses it showed last.
    const cached = canEdit ? peekPluginPackages(audience) : undefined
    return cached ? { scope: storageKey, catalog: peekCatalogCheck(audience)?.result, packages: cached } : null
  })
  const records = canEdit && installationList?.scope === storageKey ? installationList.packages : null
  const [recordsError, setRecordsError] = useState('')
  const [retry, setRetry] = useState(0)
  const reasonId = useId()
  const titleId = useId()
  const bundledId = titleId + '-bundled'
  const installedId = titleId + '-installed'
  const addId = titleId + '-add'
  const bundledResults = useRef<HTMLElement>(null)
  const bundledPosition = useRef(0)
  const installedResults = useRef<HTMLDivElement>(null)
  const installedPosition = useRef(0)
  const addResults = useRef<HTMLDivElement>(null)
  const addPosition = useRef(0)
  const searchField = useRef<HTMLInputElement>(null)
  const dialogFor = useRef<string | undefined>(undefined)
  const detailReturnId = useRef<string | null>(null)
  useLayoutEffect(() => {
    dialogFor.current = selected?.id
  }, [selected?.id])
  useLayoutEffect(() => {
    if (open && showFeatured && !activeDetailId && bundledResults.current) bundledResults.current.scrollTop = bundledPosition.current
  }, [activeDetailId, open, showFeatured])

  useEffect(() => {
    if (!canEdit) {
      setInstallationList(null)
      setRecordsError('')
      return
    }
    if (!open || !connected) return
    const abort = new AbortController()
    setRecordsError('')
    void readPluginPackages(api, audience, { signal: abort.signal, fresh: true }).then(
      packages => {
        if (!abort.signal.aborted) setInstallationList({ scope: storageKey, catalog: checkedCatalog, packages })
      },
      cause => {
        if (!abort.signal.aborted) setRecordsError(inlineError(cause))
      },
    )
    return () => abort.abort()
  }, [api, audience, canEdit, connected, open, retry, structureKey, storageKey, checkedCatalog])

  useEffect(() => {
    if (!canEdit || !open) return undefined
    return onAppUpdated(api, () => {
      invalidatePluginCache(audience)
      setRetry(current => current + 1)
    })
  }, [api, audience, canEdit, open])

  const reloadRecords = () => {
    invalidatePluginCache(audience)
    setRetry(current => current + 1)
    onChanged?.()
  }
  const installedSwitch = useInstalledPluginSwitch({
    active: open && showInstalled && !activeDetailId,
    editable: canEdit,
    connected,
    sshOrigin,
    storageKey,
    audience,
    revision: structureKey,
    onChanged: reloadRecords,
  })
  const local = records?.find(item => item.id === selected?.id)
  const bundledView = usePluginCatalog({
    active: open && showBundled && !showAdd,
    selectedId: selected?.id,
    local,
    checkedCatalog,
    editable: canEdit,
    connected,
    sshOrigin,
    storageKey: `latch:catalog-market:${storageKey}`,
    audience,
    onStage: (id, revision) => {
      reloadRecords()
      // Only the dialog that asked moves on to the draft; a retry from the list stays on the list.
      if (dialogFor.current === id) setReview({ id, revision })
    },
  })
  const openDetail = (id: string) => {
    setSelected(null)
    setReview(null)
    if (inWorkspaceDetail) {
      detailReturnId.current = id
      onManagingPluginChange(id)
    } else {
      onManage?.(id)
    }
  }
  const addView = usePluginAddMarketplace({
    active: open && (showAdd || showInstalled || activeDetailId !== null),
    installedView: showInstalled || activeDetailId !== null,
    connected,
    editable: canAdd,
    npmEnabled,
    externalEnabled,
    sshOrigin,
    storageKey: `latch:npm-market:${storageKey}`,
    records: records ?? [],
    onStage: reloadRecords,
    onManage: openDetail,
    onReview: (id, revision) => {
      setSelected(null)
      setReview({ id, revision })
    },
  })
  // If an update check for a modified local draft opens the npm replacement preview, exit detail view so the user sees it.
  useEffect(() => {
    if (activeDetailId && !addView.browsing && onManagingPluginChange) {
      onSourceChange('installed')
      onManagingPluginChange(null)
    }
  }, [activeDetailId, addView.browsing, onManagingPluginChange, onSourceChange])

  const appPages = snapshot.catalog?.features?.appPages === 1
  const reviewRecord = records?.find(item => item.id === review?.id)
  const reviewRevisionHint = review?.revision ?? reviewRecord?.revision
  const canPrefetchReview = reviewRevisionHint !== reviewRecord?.appliedRevision
  const installReview = usePluginInstallReview({
    id: review?.id,
    scope: storageKey,
    sshScope,
    audience,
    active: open && canEdit && connected && review !== null && review.done === undefined,
    revisionHint: reviewRevisionHint,
    nameHint: reviewRecord?.name,
    canPrefetchReview,
    pageBuilds: appPages,
    onApplied: done => {
      reloadRecords()
      setReview(current => (current ? { ...current, done } : current))
    },
  })

  useLayoutEffect(() => {
    if (showAdd && !activeDetailId && addResults.current) {
      addResults.current.scrollTop = addView.browsing ? addPosition.current : 0
    }
  }, [activeDetailId, addView.browsing, showAdd])

  useLayoutEffect(() => {
    if (showInstalled && !activeDetailId && installedResults.current) {
      installedResults.current.scrollTop = addView.browsing ? installedPosition.current : 0
    }
  }, [activeDetailId, addView.browsing, showInstalled])

  const resetResults = () => {
    bundledPosition.current = 0
    if (bundledResults.current) bundledResults.current.scrollTop = 0
  }
  const recordStatus =
    canEdit
    && connected
    && records === null
    && (recordsError ? (
      <InlineNotice tone="error" action={<Button onClick={reloadRecords}>{COPY.retry}</Button>}>
        {recordsError}
      </InlineNotice>
    ) : (
      <Loading label={COPY.loading} />
    ))
  const stageNotice = bundledView.stagePending ? (
    <InlineNotice
      tone="warn"
      action={
        <Button disabled={!connected} loading={bundledView.stageBusy} onClick={bundledView.retryStage}>
          {COPY.retrySame}
        </Button>
      }>
      {COPY.uncertain}
    </InlineNotice>
  ) : (
    bundledView.stageError && <InlineNotice tone="error">{bundledView.stageError}</InlineNotice>
  )

  const search = query.trim().toLowerCase()
  const filtered = activeFacet !== 'all' || search !== ''
  const matches = useMemo(
    () =>
      activeCatalog.filter(item => {
        if (activeFacet !== 'all' && !item.facets.includes(activeFacet)) return false
        const contributionNames = pluginFacets(item).flatMap(value => [FACET_NAMES[value], FILTER_NAMES[value]])
        return [item.id, ...Object.values(item[lang]), ...contributionNames].join(' ').toLowerCase().includes(search)
      }),
    [activeCatalog, activeFacet, lang, search],
  )
  const currentSelected = selected ? (activeCatalog.find(item => item.id === selected.id) ?? selected) : null
  const preparingReview =
    connected
    && canEdit
    && !installReview.locked
    && currentSelected !== null
    && review !== null
    && review.done === undefined
    && !installReview.loaded
  const step = review
    ? review.done
      ? 'done'
      : preparingReview
        ? 'overview'
        : 'review'
    : currentSelected && currentSelected[lang]
      ? 'overview'
      : null
  const { leaving: dialogLeaving } = usePresence(open && (step === 'overview' || step === 'done'), MOTION.sheetExit)
  if (step === 'overview' && currentSelected) {
    if (closingView?.kind !== 'overview' || closingView.entry !== currentSelected || closingView.preview !== bundledView.preview) {
      setClosingView({ kind: 'overview', entry: currentSelected, preview: bundledView.preview })
    }
  } else if (step === 'done' && review?.done) {
    if (closingView?.kind !== 'done' || closingView.done !== review.done) {
      setClosingView({ kind: 'done', done: review.done })
    }
  } else if (step === 'review' && closingView !== null) {
    setClosingView(null)
  }
  const shownStep = step ?? (dialogLeaving && closingView ? closingView.kind : null)
  const shownSelected = currentSelected ?? (shownStep === 'overview' && closingView?.kind === 'overview' ? closingView.entry : null)
  const shownDone = review?.done ?? (shownStep === 'done' && closingView?.kind === 'done' ? closingView.done : undefined)
  const shownLocal = records?.find(item => item.id === shownSelected?.id)
  const catalogPreview =
    currentSelected !== null
      ? bundledView.preview
      : shownStep === 'overview' && closingView?.kind === 'overview'
        ? closingView.preview
        : null
  // After a stage, apply or removal, the package list has fresher installation status than the catalog check.
  const reread = records !== null && installationList?.catalog === checkedCatalog
  const releases = useMemo(() => {
    const recordById = new Map((records ?? []).map(item => [item.id, item]))
    const knownById = new Map((checkedCatalog?.plugins ?? []).map(item => [item.id, item]))
    const listedById = new Map((catalogEntries ?? []).map(item => [item.id, item]))
    return activeCatalog.map(entry => {
      const { id } = entry
      const record = recordById.get(id)
      const known = knownById.get(id)
      const latest = reread ? record?.catalogUpdate : undefined
      return {
        entry,
        id,
        record,
        manifestName: listedById.get(id)?.name,
        version: listedById.get(id)?.version ?? '',
        status: catalogStatus(
          record,
          reread && (!known || !record || latest?.version === known.version) ? latest?.status : known?.updateStatus,
        ),
      }
    })
  }, [activeCatalog, catalogEntries, checkedCatalog, records, reread])
  const releaseById = useMemo(() => new Map(releases.map(entry => [entry.id, entry])), [releases])
  // A card the pointer rests on, or the keyboard reaches, has its review read before it is opened. Passing over the
  // gallery reads nothing: each read takes one of this device's places in the Host's plugin read pool.
  const intent = useRef<number | undefined>(undefined)
  const forget = () => window.clearTimeout(intent.current)
  const intend = (id: string, record: PluginPackageSummary | undefined) => {
    forget()
    if (!canEdit || !connected) return
    intent.current = window.setTimeout(() => {
      prefetchCatalogPreview(api, audience, id, catalogPreviewKey(id, checkedCatalog, record))
      if (record) prefetchPluginDetail(api, audience, record.id, record.revision, record.appliedRevision)
    }, 80)
  }
  useEffect(() => () => window.clearTimeout(intent.current), [])
  const selectedRelease = shownSelected ? releaseById.get(shownSelected.id) : undefined
  const selectedInstallId = catalogPreview?.installed?.id ?? shownLocal?.id
  const status = catalogStatus(shownLocal, catalogPreview?.updateStatus ?? selectedRelease?.status)
  // Something is being waited for: the first answer about the catalog, or a check a person asked for.
  const checking = connected && official.check?.status === 'checking'
  // Only a person's own check holds the install and update actions back; an automatic one never does.
  const waitingCheck = connected && official.waiting
  const canStage = catalogPreview && status !== 'different-source' && (!catalogPreview.installed || catalogPreview.updateAvailable === true)
  // This catalog version is already saved as a draft: the dialog reviews that draft instead of saving another.
  const savedDraft =
    !canStage && status === 'current' && shownLocal?.catalog !== undefined && shownLocal.revision !== shownLocal.appliedRevision
      ? shownLocal
      : undefined
  const targetManifest = catalogPreview?.bundle.manifest
  const listing = shownSelected?.[lang]
  const canCreate = showFeatured && canEdit && access.local && onCreatePlugin !== undefined
  const createBlocked = connected ? creatorBlockedReason : COPY.createOffline
  const dialogLocked = bundledView.stageBusy || preparingReview || installReview.locked
  const checkedRecords = releases.filter(entry => entry.record?.catalog)
  const updateCount = releases.filter(release => release.status === 'available').length
  let checkStatus = ''
  let checkFailure: string | undefined
  if (official.outcome === 'failed') {
    const failure = official.check?.failure
    if (failure === 'connection') checkFailure = COPY.checkConnection
    else if (failure)
      checkFailure =
        failure.code === 'plugin-external-github-rate-limit' ? COPY.githubRateLimit : describeFailure(failure.status, failure.code)
  }
  if (!connected) checkStatus = COPY.checkOffline
  else if (checking) checkStatus = COPY.checking
  else if (official.check?.status === 'checked') {
    checkStatus = COPY.checked
    if (updateCount) checkStatus = COPY.available(updateCount)
    else if (checkedRecords.some(entry => entry.status === 'current' && entry.record?.revision !== entry.record?.appliedRevision))
      checkStatus = COPY.savedDraft
    else if (checkedRecords.length > 0 && checkedRecords.every(entry => entry.status === 'current' || entry.status === 'older'))
      checkStatus = COPY.noUpdates
  }
  const checkControls = canEdit && (
    <div className="plugin-market-check">
      <span className="plugin-market-check-status" role="status">
        {checking && !waitingCheck && <Spinner size={12} />}
        <span>{checkStatus}</span>
      </span>
      <Button icon={RefreshGlyph} disabled={!connected || waitingCheck || dialogLocked} loading={waitingCheck} onClick={official.refresh}>
        {COPY.check}
      </Button>
    </div>
  )
  // The first answer about the catalog is still on its way: the Host's own list, or, when the Host has nothing to list
  // on a device that may install, the check that reads GitHub for the first time or again after a refusal.
  const catalogLoading = connected && activeCatalog.length === 0 && (canEdit ? official.outcome === null || waitingCheck : listed.loading)
  // With a list, the last failure stays where it is while a check runs again, so retrying does not move the list.
  // Without one, the notice is all there is to show, so it carries the way to try again.
  const checkNotice = canEdit && connected && official.outcome === 'failed' && !catalogLoading && (
    <InlineNotice tone="warn" {...(activeCatalog.length ? {} : { action: <Button onClick={official.refresh}>{COPY.retry}</Button> })}>
      {[activeCatalog.length ? COPY.checkFailed(computer) : COPY.catalogUnread, checkFailure].filter(Boolean).join(' ')}
    </InlineNotice>
  )
  const closeDialog = () => {
    if (dialogLocked) return
    if (review && !selected) {
      // Staging removes the preview button that opened this review. Return to its plugin in the list.
      const results = showAdd ? addResults.current : installedResults.current
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body || !results?.isConnected) return
        const action = results.querySelector<HTMLElement>(`[data-review-return="${CSS.escape(review.id)}"]`)
        const target = action ?? results
        target.focus({ preventScroll: true })
      })
    }
    setSelected(null)
    setReview(null)
  }
  const manage = (id: string) => {
    openDetail(id)
  }
  const closeDetail = () => {
    const returnId = detailReturnId.current ?? activeDetailId
    detailReturnId.current = null
    onManagingPluginChange?.(null)
    if (returnId) {
      requestAnimationFrame(() => {
        const container = showAdd ? addResults.current : showInstalled ? installedResults.current : bundledResults.current
        const target = container?.querySelector<HTMLElement>(`[data-review-return="${CSS.escape(returnId)}"]`) ?? container
        target?.focus({ preventScroll: true })
      })
    }
  }
  const reviewName = installReview.name ?? reviewRecord?.name
  const dialogTitle =
    listing && (shownStep === 'overview' || review?.id === shownSelected?.id) ? (
      <VisibleText text={listing.name} />
    ) : shownDone ? (
      <VisibleText text={shownDone.name} />
    ) : reviewName ? (
      <VisibleText text={reviewName} />
    ) : (
      COPY.reviewVersion
    )
  const cancel = (
    <Button size="md" disabled={dialogLocked} onClick={closeDialog}>
      {COPY.cancel}
    </Button>
  )
  const installedUpToDate = Boolean(canEdit && selectedInstallId && status === 'current' && !canStage && !savedDraft)
  const selectedConfigurable = Boolean(
    (shownLocal?.pages ?? 0) > 0
    || shownLocal?.capabilities.some(
      capability =>
        capability.startsWith('setting:')
        || capability.startsWith('service:')
        || capability.startsWith('tool:')
        || capability.startsWith('provider:')
        || capability.startsWith('harness:'),
    ),
  )
  const dialogFooter =
    shownStep === 'overview' ? (
      <>
        {canEdit && selectedInstallId && !installedUpToDate && (
          <Button size="md" variant="ghost" disabled={!connected || dialogLocked} onClick={() => manage(selectedInstallId)}>
            {COPY.manage}
          </Button>
        )}
        {cancel}
        {installedUpToDate && selectedInstallId && (
          <Button size="md" variant="primary" disabled={!connected || dialogLocked} onClick={() => manage(selectedInstallId)}>
            {selectedConfigurable ? COPY.configureNow : COPY.managePlugin}
          </Button>
        )}
        {canEdit && canStage && (
          <Button
            size="md"
            variant="primary"
            loading={bundledView.stageBusy || preparingReview}
            disabled={!connected || waitingCheck || !bundledView.previewReady || bundledView.stagePending !== null || preparingReview}
            onClick={bundledView.stageSelected}>
            {shownLocal?.appliedRevision ? COPY.reviewUpdate : COPY.review}
          </Button>
        )}
        {canEdit && savedDraft && (
          <Button
            size="md"
            variant="primary"
            loading={preparingReview}
            disabled={!connected || dialogLocked}
            onClick={() => setReview({ id: savedDraft.id, revision: savedDraft.revision })}>
            {pendingPluginChange(savedDraft)?.review}
          </Button>
        )}
      </>
    ) : shownStep === 'review' && review ? (
      <>
        {installReview.feedback}
        {installReview.retrying ? (
          <Button
            size="md"
            onClick={() => {
              installReview.dismissPending()
              setSelected(null)
              setReview(null)
              reloadRecords()
            }}>
            {sshScope ? COPY.keepRequest : COPY.abandon}
          </Button>
        ) : (
          <>
            {installReview.buildFailed && (
              <Button size="md" variant="ghost" disabled={!connected || dialogLocked} onClick={() => manage(review.id)}>
                {COPY.managePlugin}
              </Button>
            )}
            {selected && (
              <Button size="md" variant="ghost" disabled={dialogLocked} onClick={() => setReview(null)}>
                {COPY.back}
              </Button>
            )}
            {cancel}
          </>
        )}
        {(installReview.retrying || !installReview.applied) && (
          <Button
            size="md"
            variant="primary"
            loading={installReview.busy || installReview.building}
            disabled={!connected || !installReview.ready}
            onClick={installReview.apply}>
            {installReview.retrying ? COPY.retrySame : (installReview.confirmLabel ?? COPY.confirm)}
          </Button>
        )}
      </>
    ) : shownStep === 'done' ? (
      <>
        {shownDone?.needsConfiguration && shownDone.id ? (
          <>
            <Button size="md" onClick={closeDialog}>
              {COPY.done}
            </Button>
            <Button size="md" variant="primary" disabled={!connected} onClick={() => manage(shownDone.id!)}>
              {COPY.configureNow}
            </Button>
          </>
        ) : shownDone?.openApp && onOpenApp ? (
          <>
            <Button size="md" onClick={closeDialog}>
              {COPY.done}
            </Button>
            <Button
              size="md"
              variant="primary"
              onClick={() => {
                const target = shownDone.openApp!
                closeDialog()
                onOpenApp(target)
              }}>
              {COPY.openApp(shownDone.openApp.title)}
            </Button>
          </>
        ) : (
          <>
            {canEdit && shownDone?.id && inWorkspaceDetail && (
              <Button size="md" variant="ghost" disabled={!connected} onClick={() => manage(shownDone.id!)}>
                {COPY.managePlugin}
              </Button>
            )}
            <Button size="md" variant="primary" onClick={closeDialog}>
              {COPY.done}
            </Button>
          </>
        )}
      </>
    ) : undefined
  const dialog = (
    <Dialog
      open={open && step !== null}
      size="xl"
      className="plugin-market-dialog"
      secure={step === 'review'}
      dismissible={!dialogLocked}
      title={dialogTitle}
      onClose={closeDialog}
      {...(shownStep === 'overview' && canEdit && canStage ? { note: shownLocal?.appliedRevision ? COPY.updateHint : COPY.stageHint } : {})}
      footer={dialogFooter}>
      {shownStep === 'overview' && shownSelected ? (
        <CatalogOverview
          key={shownSelected.id}
          entry={shownSelected}
          record={shownLocal}
          status={status}
          preview={catalogPreview}
          version={targetManifest?.version ?? selectedRelease?.version}
          manifestName={targetManifest?.name ?? selectedRelease?.manifestName}
          installedView={showInstalled}
          checkControls={
            showInstalled ? null : (
              <>
                {checkControls}
                {checkNotice}
              </>
            )
          }>
          {bundledView.previewError && (
            <InlineNotice tone="error" action={<Button onClick={bundledView.retryPreview}>{COPY.retry}</Button>}>
              {bundledView.previewError}
            </InlineNotice>
          )}
          {canEdit && connected && !catalogPreview && !bundledView.previewError && <Loading label={COPY.bundleLoading} />}
          {!canEdit && <InlineNotice>{COPY.local(computerName(snapshot.hostName, ''))}</InlineNotice>}
          {canEdit && !connected && <InlineNotice>{COPY.offline}</InlineNotice>}
          {canEdit && catalogPreview && <PluginRiskFacts review={catalogPreview.review} />}
          {canEdit
            && status
            && status !== 'available'
            && !savedDraft
            && (status !== 'current' || (connected && official.check?.status === 'checked')) && (
              <InlineNotice>
                {status === 'current' && catalogPreview?.review.source.kind === 'catalog' && catalogPreview.review.source.commit
                  ? COPY.officialSaved
                  : COPY.updateStatus(computer)[status]}
              </InlineNotice>
            )}
          {canEdit && stageNotice}
        </CatalogOverview>
      ) : shownStep === 'review' ? (
        <div className="plugin-market-dialog-body">
          {!connected && <InlineNotice>{COPY.offline}</InlineNotice>}
          {installReview.body}
        </div>
      ) : shownDone ? (
        <PluginAppliedResult change={shownDone} />
      ) : null}
    </Dialog>
  )
  const detailRecord = activeDetailId ? records?.find(item => item.id === activeDetailId) : undefined
  const detailRelease = activeDetailId ? releaseById.get(activeDetailId) : undefined
  const detailOfficial = Boolean(detailRecord?.catalog && detailRelease)
  const detailHasDraft = Boolean(detailRecord && pendingPluginChange(detailRecord))
  const detailExtraUpdate = detailRecord && !detailOfficial ? addView.updateControl(detailRecord, false, detailHasDraft) : null
  const detailUpdateActions = detailRecord ? (
    detailOfficial && detailRelease ? (
      <>
        <Button
          size="sm"
          variant="ghost"
          icon={RefreshGlyph}
          disabled={!connected || waitingCheck || dialogLocked}
          loading={waitingCheck}
          onClick={official.refresh}>
          {COPY.check}
        </Button>
        {detailRelease.status === 'available' && (
          <Button
            size="sm"
            variant="primary"
            disabled={!connected || waitingCheck || dialogLocked}
            onClick={() => setSelected(detailRelease.entry)}>
            {COPY.reviewUpdate}
          </Button>
        )}
      </>
    ) : (
      (detailExtraUpdate?.actions ?? null)
    )
  ) : null
  const detailUpdateNotice = detailExtraUpdate?.error ? (
    <InlineNotice tone="error">{detailExtraUpdate.error}</InlineNotice>
  ) : detailExtraUpdate?.status === 'available' && detailExtraUpdate.version ? (
    <InlineNotice>{COPY.availableVersion(detailExtraUpdate.version)}</InlineNotice>
  ) : detailExtraUpdate?.status === 'current' ? (
    <InlineNotice>{COPY.detailUpToDate}</InlineNotice>
  ) : detailExtraUpdate?.status === 'older' ? (
    <InlineNotice>{COPY.detailAhead}</InlineNotice>
  ) : detailExtraUpdate?.status === 'same-version-changed' ? (
    <InlineNotice tone="warn">{COPY.detailSameVersionChanged}</InlineNotice>
  ) : detailExtraUpdate?.status === 'local-changes' ? (
    <InlineNotice tone="warn">{COPY.detailLocalChanges}</InlineNotice>
  ) : detailOfficial && official.outcome === 'failed' && checkFailure ? (
    <InlineNotice tone="error">{checkFailure}</InlineNotice>
  ) : null

  if (activeDetailId) {
    return (
      <section className="plugin-market plugin-market-in-detail" aria-label={SHELL_COPY.marketplace}>
        {dialog}
        <MarketplacePluginDetail
          key={activeDetailId}
          pluginId={activeDetailId}
          fromTab={showAdd ? 'add' : showInstalled ? 'installed' : 'bundled'}
          connected={connected}
          snapshot={snapshot}
          access={access}
          records={records}
          updateActions={detailUpdateActions}
          updateNotice={detailUpdateNotice}
          onBack={closeDetail}
          onReloadRecords={reloadRecords}
          onChanged={() => onChanged?.()}
          onOpenSession={onOpenSession}
          onOpenApp={onOpenApp}
          onOpenProvider={onOpenProvider}
          onOpenHarness={onOpenHarness}
        />
      </section>
    )
  }

  return (
    <section className="plugin-market" aria-labelledby={titleId}>
      {dialog}
      <header className="plugin-market-header">
        <div className="plugin-market-heading">
          <h1 id={titleId} className="plugin-market-title">
            {showBundled ? SHELL_COPY.marketplace : SHELL_COPY.addPlugin}
          </h1>
          {canCreate && (
            <Button
              className="plugin-market-create"
              variant="outline"
              icon={PlusGlyph}
              aria-describedby={createBlocked ? reasonId : undefined}
              disabled={!!createBlocked}
              onClick={() => onCreatePlugin(query.trim() || undefined)}>
              {COPY.create}
            </Button>
          )}
        </div>
        {showBundled && <p className="plugin-market-introduction">{COPY.introduction}</p>}
        {open && connected && !review && computer && sshScope && (
          <PluginMutationRecovery key={sshScope} scope={sshScope} computer={computer} onRecovered={reloadRecords} />
        )}
        {canCreate && createBlocked && (
          <p className="plugin-market-note" id={reasonId}>
            {createBlocked}
          </p>
        )}
      </header>
      {showTabs && (
        <Tabs
          className="plugin-market-source"
          label={COPY.source}
          value={showInstalled ? 'installed' : showAdd ? 'add' : 'bundled'}
          options={[
            { value: 'bundled', label: COPY.bundled, icon: LibraryBig, id: bundledId + '-tab', controls: bundledId },
            {
              value: 'installed',
              label: records ? COPY.installedCount(records.filter(record => record.appliedRevision !== undefined).length) : COPY.installed,
              icon: ListChecks,
              id: installedId + '-tab',
              controls: installedId,
            },
            ...(canAdd ? [{ value: 'add' as const, label: SHELL_COPY.addPlugin, icon: Package, id: addId + '-tab', controls: addId }] : []),
          ]}
          onValueChange={onSourceChange}
          disabled={connected && (addView.sourceBusy || (showInstalled && installedSwitch.busy))}
        />
      )}
      <div
        className="plugin-market-panel"
        id={bundledId}
        role={showTabs ? 'tabpanel' : undefined}
        aria-labelledby={showTabs ? bundledId + '-tab' : undefined}
        hidden={!showFeatured}>
        {showFeatured && (
          <>
            <div className="plugin-market-controls">
              <SearchField
                ref={searchField}
                className="plugin-market-search"
                label={COPY.search}
                value={query}
                onValueChange={value => {
                  resetResults()
                  setQuery(value)
                }}
              />
              <div className="plugin-market-filters" role="group" aria-label={COPY.filter}>
                {filters.map(value => (
                  <button
                    type="button"
                    key={value}
                    className="plugin-market-filter"
                    aria-pressed={activeFacet === value}
                    onClick={() => {
                      resetResults()
                      setFacet(value)
                    }}>
                    {FILTER_NAMES[value]}
                  </button>
                ))}
              </div>
            </div>
            <section
              className="plugin-market-list plugin-market-scroll"
              aria-labelledby={titleId + '-featured'}
              ref={bundledResults}
              tabIndex={-1}
              onScroll={event => {
                bundledPosition.current = event.currentTarget.scrollTop
              }}>
              <div className="plugin-market-list-heading">
                <div className="plugin-market-list-title">
                  <h2 id={titleId + '-featured'}>{COPY.featured}</h2>
                  <span role="status">{filtered ? COPY.results(matches.length) : ''}</span>
                </div>
                {checkControls}
              </div>
              {checkNotice}
              {step === null && stageNotice}
              {matches.length > 0 ? (
                <ul className="plugin-market-gallery">
                  {matches.map(item => {
                    const release = releaseById.get(item.id)!
                    return (
                      <li key={item.id} className="plugin-market-card">
                        <BundledPluginPreview id={item.id} />
                        <div className="plugin-market-card-body">
                          <h3>
                            <button
                              type="button"
                              className="plugin-market-card-heading"
                              id={titleId + item.id}
                              data-review-return={item.id}
                              aria-describedby={`${titleId}${item.id}-description ${titleId}${item.id}-kind`}
                              aria-haspopup="dialog"
                              onPointerEnter={() => intend(item.id, release.record)}
                              onPointerLeave={forget}
                              onFocus={() => intend(item.id, release.record)}
                              onBlur={forget}
                              onClick={() => {
                                setReview(null)
                                setSelected(item)
                              }}>
                              <PluginMarketIcon id={item.id} size={20} bundled />
                              <span>
                                <VisibleText text={item[lang].name} />
                              </span>
                              <Icon className="plugin-market-card-arrow" icon={ArrowRight} size={16} />
                            </button>
                          </h3>
                          <p id={titleId + item.id + '-description'}>
                            <VisibleText text={item[lang].summary} />
                          </p>
                          <div className="plugin-market-card-meta" id={titleId + item.id + '-kind'}>
                            <PluginTags entry={item} />
                            <CatalogVersions record={release.record} version={release.version} status={release.status} />
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              ) : catalogLoading ? (
                <div className="plugin-market-gallery" role="status" aria-label={COPY.catalogLoading}>
                  {LOADING_CARDS.map(index => (
                    <div key={index} className="plugin-market-card" data-loading="" aria-hidden="true">
                      <div className="plugin-market-preview" />
                      <div className="plugin-market-card-body">
                        <Skeleton width="48%" height={14} />
                        <Skeleton width="92%" height={10} />
                        <Skeleton width="64%" height={10} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : activeCatalog.length === 0 ? (
                !canEdit && listed.error ? (
                  <InlineNotice tone="error" action={<Button onClick={listed.retry}>{COPY.retry}</Button>}>
                    {listed.error}
                  </InlineNotice>
                ) : checkNotice ? null : (
                  <EmptyState title={COPY.catalogEmpty(canEdit ? '' : computerName(snapshot.hostName, ''))} />
                )
              ) : (
                <EmptyState
                  title={COPY.empty}
                  action={
                    <Button
                      onClick={() => {
                        resetResults()
                        setFacet('all')
                        setQuery('')
                        searchField.current?.focus()
                      }}>
                      {COPY.clear}
                    </Button>
                  }
                />
              )}
            </section>
          </>
        )}
      </div>
      {showTabs && (
        <div
          className="plugin-market-panel"
          id={installedId}
          role="tabpanel"
          aria-labelledby={installedId + '-tab'}
          hidden={!showInstalled}>
          <div
            className="plugin-market-scroll"
            role="region"
            aria-labelledby={installedId + '-tab'}
            tabIndex={-1}
            ref={installedResults}
            onScroll={event => {
              if (showInstalled && addView.browsing) installedPosition.current = event.currentTarget.scrollTop
            }}>
            {showInstalled && (
              <div className="plugin-market-installed">
                {!connected && <InlineNotice>{COPY.checkOffline}</InlineNotice>}
                {recordStatus}
                {installedSwitch.feedback}
                {step === null && stageNotice}
                {canAdd && addView.content}
                {records && (!canAdd || addView.browsing) && (
                  <InstalledPluginList
                    records={records}
                    releases={releases}
                    lang={lang}
                    connected={connected}
                    locked={installedSwitch.locked}
                    officialStatus={waitingCheck ? 'checking' : (official.outcome ?? undefined)}
                    failure={checkFailure ?? COPY.checkPluginFailed}
                    onCheck={official.refresh}
                    switchControl={installedSwitch.control}
                    updateControl={addView.updateControl}
                    onReviewUpdate={setSelected}
                    onReviewDraft={id => setReview({ id })}
                    onManage={manage}
                    onPrefetch={record => prefetchPluginDetail(api, audience, record.id, record.revision, record.appliedRevision)}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {canAdd && (
        <div
          className="plugin-market-panel"
          role={showTabs ? 'tabpanel' : undefined}
          id={addId}
          aria-labelledby={showTabs ? addId + '-tab' : undefined}
          hidden={!showAdd}>
          {showAdd && (
            <>
              {addView.controls && <div className="plugin-market-controls plugin-market-npm">{addView.controls}</div>}
              <div
                className="plugin-market-scroll"
                ref={addResults}
                role="region"
                aria-label={COPY.addResults}
                tabIndex={-1}
                onScroll={event => {
                  if (addView.browsing) addPosition.current = event.currentTarget.scrollTop
                }}>
                <div className="plugin-market-npm">
                  {!connected && <InlineNotice>{COPY.offline}</InlineNotice>}
                  {addView.content}
                  {recordStatus}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
