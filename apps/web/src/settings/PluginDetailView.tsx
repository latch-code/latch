import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, Trash2 } from 'lucide-react'
import {
  PLUGIN_MARKETPLACE_PAGE,
  type AppSnapshot,
  type AppSummary,
  type PluginInfo,
  type PluginPackageDetail,
  type PluginPackageReviewSource,
  type PluginPackageSummary,
} from '@latch-code/protocol'
import { Button, InlineNotice, StatusPill } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { inlineError } from '../core/api.ts'
import { currentLocale, defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import { hostView, type DeviceAccess } from '../core/permissions.ts'
import { DiagnosticsDialog } from '../plugin-pages/AppsPage.tsx'
import { PluginSettingsPage } from '../plugin-pages/PluginSettingsPage.tsx'
import { appRef, isStandaloneApp, settingsPage } from '../plugin-pages/model.ts'
import { PluginMarketIcon } from '../plugin-marketplace/PluginArtwork.tsx'
import { SettingsFold, SettingsGroup, SettingsRow } from './common.tsx'
import { CreatorPluginReview, PluginFileDisclosure } from './CreatorPluginReview.tsx'
import { LarkAutoReplySettings } from './LarkAutoReplySettings.tsx'
import { NavigationContext } from './navigation.tsx'
import { AppDraftCard } from './NewAppCard.tsx'
import { packageState, PluginReachGroup } from './PluginAssetsSettings.tsx'
import { isInstalledPluginReview, isPluginPackageReview, PluginSourceText } from './PluginMutationReview.tsx'
import { PluginProvidesGroup } from './PluginProvidesGroup.tsx'
import { PluginServicesGroup } from './PluginServicesGroup.tsx'
import { PluginSettingsGroup } from './PluginSettingsGroup.tsx'
import { PluginToolTrustGroup } from './PluginToolTrustGroup.tsx'
import { needsPageBuild, pendingPluginChange, pluginInUseReason, useRemoteManagedComputerName, type PluginReach } from './pluginAssets.ts'
import { pluginSnapshotKey } from './pluginCache.ts'

const COPY = defineCopy(
  {
    tools: '工具',
    skills: '技能',
    connections: '连接',
    modelService: '模型服务',
    modelAdapter: '模型接入',
    hostedService: '托管服务',
    harnessDriver: 'Harness 驱动',
    harnessOffer: 'Harness',
    ui: '面板',
    data: '数据面板',
    workbenchPage: '工作台页面',
    otherKind: '其他',
    pageSurface: '页面 · 侧栏入口',
    panelPageSurface: '页面 · 会话侧栏',
    settingsPageTitle: '插件设置',
    rawOptions: '原始选项（高级）',
    maintenance: '信息与维护',
    alwaysOn: '始终开启',
    on: '已开启',
    off: '未开启',
    version: '版本',
    source: '来源',
    bundled: '随 Latch 提供',
    launchPlugin: '随工作台启动加载',
    draftVersion: '待确认版本',
    appliedVersion: '已安装版本',
    catalogUpdate: '精选目录有可下载的新版',
    reviewVersion: '前往插件市场',
    provides: '包含',
    content: '内容',
    editOnMac: '在 Mac 上的 Latch 里编辑',
    edit: '编辑…',
    export: '导出插件',
    exportScope: '导出当前保存的清单与文件。包内不含运行数据或批准记录。',
    uninstall: '卸载',
    rollback: '回退',
    diagnostics: '诊断',
    open: '打开',
    openPage: (title: string) => `打开 ${title}`,
    enable: (name: string) => `启用 ${name}`,
    rollBackTo: (version: string) => `回退到 ${version}`,
    installedDraftSummary: (applied: string, draft: string) => `已安装 v${applied} · 待确认 v${draft}`,
  },
  {
    tools: 'Tools',
    skills: 'Skills',
    connections: 'Connections',
    modelService: 'Model services',
    modelAdapter: 'Model adapters',
    hostedService: 'Managed services',
    harnessDriver: 'Harness drivers',
    harnessOffer: 'Harnesses',
    ui: 'Panels',
    data: 'Data panels',
    workbenchPage: 'Workbench pages',
    otherKind: 'Other',
    pageSurface: 'Page · Available in the sidebar',
    panelPageSurface: 'Page · Available in session panels',
    settingsPageTitle: 'Plugin settings',
    rawOptions: 'Raw options (advanced)',
    maintenance: 'Info & maintenance',
    alwaysOn: 'Always on',
    on: 'On',
    off: 'Off',
    version: 'Version',
    source: 'Source',
    bundled: 'Shipped with Latch',
    launchPlugin: 'Loaded at workbench startup',
    draftVersion: 'Version to review',
    appliedVersion: 'Installed version',
    catalogUpdate: 'A newer catalog version is available',
    reviewVersion: 'Open Plugin Marketplace',
    provides: 'Includes',
    content: 'Content',
    editOnMac: 'Edit in Latch on the Mac',
    edit: 'Edit…',
    export: 'Export plugin',
    exportScope: 'Export the saved manifest and files. Runtime data and approvals are excluded.',
    uninstall: 'Uninstall',
    rollback: 'Roll back',
    diagnostics: 'Diagnostics',
    open: 'Open',
    openPage: (title: string) => `Open ${title}`,
    enable: (name: string) => `Turn on ${name}`,
    rollBackTo: (version: string) => `Roll back to ${version}`,
    installedDraftSummary: (applied: string, draft: string) => `Installed v${applied} · Pending v${draft}`,
  },
)

/**
 * Every kind a plugin's capability list names (`PluginInfo.capabilities`, from the registry and the Host), by the word the
 * detail's 「包含」 row shows. `ui-context` marks a panel that already counts under `ui`, so it is not counted again.
 */
const CAPABILITY_LABELS = {
  provider: 'modelAdapter',
  'model-service': 'modelService',
  service: 'hostedService',
  harness: 'harnessDriver',
  'harness-offer': 'harnessOffer',
  tool: 'tools',
  skill: 'skills',
  ui: 'ui',
  data: 'data',
  transport: 'connections',
  workspace: 'workbenchPage',
  'ui-context': null,
} as const satisfies Record<string, keyof typeof COPY | null>

const kindsOf = (capabilities: readonly string[]) => capabilities.map(capability => capability.split(':')[0])

const BUILTIN_NAMES: Readonly<Record<string, { name: string; englishName: string; description: string; englishDescription: string }>> = {
  [PLUGIN_MARKETPLACE_PAGE.pluginId]: {
    name: '插件市场',
    englishName: 'Plugin Marketplace',
    description: '浏览 Latch 官方插件，并从此电脑批准的 npm 源查看和下载插件。',
    englishDescription: 'Browse Latch official plugins and preview or download plugins from this computer’s approved npm source.',
  },
  'user-questions': {
    name: '向你提问',
    englishName: 'Questions for you',
    description: '内置 Agent 的选择题与多题向导；回答仅交回当前会话。',
    englishDescription: 'Multiple-choice questions from the built-in Agent. Answers go only to the current session.',
  },
  browser: {
    name: '浏览器',
    englishName: 'Browser',
    description: '内置 Agent 经这台 Mac 的 Latch 桌面端操作「浏览器」页签：只在本机地址上。',
    englishDescription: 'The built-in Agent can use the Browser tab in the Latch desktop app on this Mac, on local addresses only.',
  },
  device: {
    name: '设备',
    englishName: 'Devices',
    description:
      '内置 Agent 经 xcrun simctl 与 devicectl 查看和操作这台 Mac 上的 iOS 模拟器；点按与按键只给完全访问的外部 Harness 会话，不启动或关闭设备。',
    englishDescription:
      'Access this Mac’s iOS simulators through xcrun simctl and devicectl. Only external Harness sessions with full access can tap or press keys. These tools leave device power unchanged.',
  },
  'workspace-files': {
    name: '项目文件',
    englishName: 'Project files',
    description: '列出、读取和编辑项目各文件夹中的文件；每次写入需要审批，Latch 服务的私有数据不可访问。',
    englishDescription:
      'List, read, and edit files in project folders. Each write requires approval. Private Latch data on this computer stays inaccessible.',
  },
  'safe-tools': {
    name: '安全文件工具',
    englishName: 'Safe file tools',
    description: '需要审批的报告写入，以及固定 30 秒的可取消任务；文件只能写入 Latch 服务的 artifacts 目录。',
    englishDescription:
      'Write reports with approval and run a cancellable 30-second task. Files can only be written to the artifacts folder on this computer.',
  },
  demo: {
    name: '确定性演示模型',
    englishName: 'Deterministic demo model',
    description: '无需 API Key；通过真实工具、审批与文件产物验证执行流程。用量为演示值。',
    englishDescription: 'Try a workflow with real tools, approvals, and files without an API key. Usage figures are simulated.',
  },
}

function builtInCopy(plugin: PluginInfo) {
  if (currentLocale() !== 'en' || !(plugin.builtIn || plugin.managed === 'core') || !Object.hasOwn(BUILTIN_NAMES, plugin.id))
    return undefined
  const words = BUILTIN_NAMES[plugin.id]
  return words?.name === plugin.name ? words : undefined
}

/** What a plugin includes, as readable words with counts: never its internal kinds. */
function pluginProvidesSummary(capabilities: readonly string[]): string {
  const counts = new Map<keyof typeof COPY, number>()
  for (const kind of kindsOf(capabilities)) {
    if (!kind) continue
    const label: keyof typeof COPY | null = Object.hasOwn(CAPABILITY_LABELS, kind)
      ? CAPABILITY_LABELS[kind as keyof typeof CAPABILITY_LABELS]
      : 'otherKind'
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts].map(([label, count]) => `${COPY[label] as string} ${formatNumber(count)}`).join(' · ')
}

export type PluginItem = { key: string; id: string; name: string; description: string; state: string; attention: boolean } & (
  | { kind: 'plugin'; plugin: PluginInfo }
  | { kind: 'package'; record: PluginPackageSummary; plugin?: PluginInfo }
)

/** What 设置 › 模型服务 and 设置 › Harness already list. A person's own package offering either is still a plugin. */
function managedElsewhere(plugin: PluginInfo): boolean {
  if (plugin.managed === 'provider' || plugin.managed === 'agent') return true
  return plugin.managed === 'core' && kindsOf(plugin.capabilities).some(kind => kind === 'harness' || kind === 'provider')
}

function pluginState(plugin: PluginInfo): string {
  if (plugin.managed === 'core') return COPY.alwaysOn
  return plugin.enabled ? COPY.on : COPY.off
}

export function pluginItems(plugins: readonly PluginInfo[], records: readonly PluginPackageSummary[]): PluginItem[] {
  const owned = new Map(records.map(record => [record.id, record]))
  const pluginById = new Map(plugins.map(item => [item.id, item]))
  return [
    ...records.map((record): PluginItem => {
      const plugin = pluginById.get(record.id)
      return {
        key: `package:${record.id}`,
        id: record.id,
        kind: 'package',
        record,
        ...(plugin ? { plugin } : {}),
        name: record.name,
        description: record.description,
        state: packageState(record),
        attention: record.unavailableReason !== undefined,
      }
    }),
    ...plugins
      .filter(plugin => !owned.has(plugin.id) && !managedElsewhere(plugin))
      .map((plugin): PluginItem => {
        const words = builtInCopy(plugin)
        return {
          key: `plugin:${plugin.id}`,
          id: plugin.id,
          kind: 'plugin',
          plugin,
          name: words?.englishName ?? plugin.name,
          description: words && words.description === plugin.description ? words.englishDescription : plugin.description,
          state: pluginState(plugin),
          attention: false,
        }
      }),
  ]
}

/**
 * Unified plugin detail and configuration view, shared by the full-canvas Plugin Marketplace workspace and
 * 设置 › 插件. Keeps user-facing configuration front and center (custom settings page, tool permissions,
 * wired model/Harness links), folds raw/developer sections out of the way when redundant, and surfaces direct
 * update and uninstall controls without sending the user through the code editor.
 */
export function PluginDetailView({
  item,
  detail,
  snapshot,
  access,
  surface = 'settings',
  busy,
  error,
  reach,
  onRetryReach,
  canEdit,
  status,
  control,
  updateActions,
  updateNotice,
  onEdit,
  onExport,
  onDelete,
  onRollback,
  onApplyDraft,
  applying,
  reviewError,
  onUpdateCreatorDraft,
  onChanged,
  onMarketplace,
  onOpenSession,
  onOpenApp,
  onOpenProvider,
  onOpenHarness,
}: {
  item: PluginItem
  detail?: PluginPackageDetail | undefined
  snapshot: AppSnapshot
  access: DeviceAccess
  /** `workspace` fills the full Marketplace canvas; `settings` adapts to the Settings modal & phone bar. */
  surface?: 'workspace' | 'settings'
  busy: boolean
  error: string
  reach: PluginReach[]
  onRetryReach?: (() => void) | undefined
  canEdit: boolean
  /** A package change under way or with an unknown result. */
  status: ReactNode
  /** Enable/disable switch for this plugin, when toggleable. */
  control: ReactNode
  /** Optional inline update-check / review-update buttons (in workspace mode). */
  updateActions?: ReactNode
  /** Optional update status or error message beside the hero. */
  updateNotice?: ReactNode
  onEdit: (record: PluginPackageSummary) => void
  onExport: (id: string) => Promise<void>
  onDelete?: ((record: PluginPackageSummary) => void) | undefined
  onRollback?: ((record: PluginPackageSummary, revision: string) => void) | undefined
  onApplyDraft?: ((record: PluginPackageSummary) => void) | undefined
  applying?: boolean
  reviewError?: string
  onUpdateCreatorDraft?: ((id: string, sessionId: string) => void) | undefined
  onChanged: () => void
  onMarketplace?: (() => void) | undefined
  onOpenSession?: ((id: string) => void) | undefined
  onOpenApp?: ((target: { pluginId: string; appId: string }) => void) | undefined
  onOpenProvider?: ((providerId: string) => void) | undefined
  onOpenHarness?: ((agentId: string) => void) | undefined
}) {
  useLocale()
  const [diagnostics, setDiagnostics] = useState<AppSummary | null>(null)
  const [exportError, setExportError] = useState('')
  const { phone } = useContext(NavigationContext)
  const plugin = item.plugin
  const record = item.kind === 'package' ? item.record : undefined
  const pluginId = item.id
  const sshComputer = useRemoteManagedComputerName(snapshot.hostName)
  const larkInstallation =
    record?.id === 'lark'
    && record.appliedRevision
    && detail?.id === record.id
    && detail.appliedRevision === record.appliedRevision
    && isInstalledPluginReview(detail.review, record.revision)
      ? { installId: detail.review.installId, appliedRevision: record.appliedRevision }
      : undefined
  const version = record?.version ?? plugin?.version
  const hasDraft = record !== undefined && record.revision !== record.appliedRevision
  const appliedVersion = record?.appliedVersion ?? (record?.appliedRevision ? plugin?.version : undefined)
  const updateVersion = record?.catalogUpdate?.status === 'available' ? record.catalogUpdate.version : undefined
  const capabilities = record?.capabilities ?? plugin?.capabilities ?? []
  const appPages = snapshot.catalog?.features?.appPages === 1
  const allPages = (snapshot.apps ?? []).filter(page => page.pluginId === pluginId)
  const standalonePages = allPages.filter(page => isStandaloneApp(page))
  const panelPages = allPages.filter(page => page.placement === 'panel')
  const ownPage = settingsPage(snapshot, pluginId)
  const source: PluginPackageReviewSource | undefined =
    detail && isPluginPackageReview(detail.review, detail.revision) ? detail.review.source : undefined

  const pendingChange = record ? pendingPluginChange(record) : undefined
  const isCreatorPlugin = record?.source?.kind === 'plugin'
  const isCreatorApp = Boolean(record?.source && record.source.kind !== 'plugin')
  const showAppDraftCard = Boolean(
    canEdit && appPages && record && (isCreatorApp || (needsPageBuild(detail?.bundle.manifest) && record.state !== 'applied')),
  )
  const showCreatorReview = Boolean(canEdit && record && detail && (isCreatorPlugin || (pendingChange && !showAppDraftCard)))
  const inUseReason = pluginInUseReason(plugin)
  const enabled = record?.enabled ?? plugin?.enabled === true
  const summaryText = pluginProvidesSummary(capabilities)
  const primaryStandalone = enabled ? standalonePages[0] : undefined
  const showHeading = surface === 'workspace' || !phone
  const HeadingTag = surface === 'workspace' ? 'h1' : 'h2'
  // Structural plugin/catalog changes refresh immediately; raw snapshot revisions from chat streaming coalesce so open
  // plugin views never hammer the Host while an unrelated conversation streams.
  const structureKey = pluginSnapshotKey(snapshot)
  const [serviceRevision, setServiceRevision] = useState<string>(() => `${structureKey}:${snapshot.revision ?? 0}`)
  const lastServiceSync = useRef(0)
  useEffect(() => {
    const next = `${structureKey}:${snapshot.revision ?? 0}`
    const now = Date.now()
    if (!serviceRevision.startsWith(`${structureKey}:`) || now - lastServiceSync.current >= 2_500) {
      lastServiceSync.current = now
      setServiceRevision(next)
      return undefined
    }
    const timer = window.setTimeout(
      () => {
        lastServiceSync.current = Date.now()
        setServiceRevision(next)
      },
      2_500 - (now - lastServiceSync.current),
    )
    return () => window.clearTimeout(timer)
  }, [structureKey, snapshot.revision])

  return (
    <div className="plugin-detail-view" data-surface={surface}>
      <header className="plugin-detail-hero">
        <div className="plugin-detail-hero-main">
          <PluginMarketIcon id={pluginId} size={24} bundled={Boolean(record?.catalog)} framed />
          <div className="plugin-detail-hero-text">
            <div className="plugin-detail-hero-title-row">
              {showHeading && (
                <HeadingTag className="plugin-detail-title">
                  <VisibleText text={item.name} />
                </HeadingTag>
              )}
              <StatusPill tone={item.attention ? 'warn' : 'neutral'}>{item.state}</StatusPill>
              {appliedVersion && hasDraft && version ? (
                <span className="plugin-detail-version">
                  <VisibleText text={COPY.installedDraftSummary(appliedVersion, version)} />
                </span>
              ) : (
                version && (
                  <span className="plugin-detail-version">
                    <VisibleText text={'v' + version} />
                  </span>
                )
              )}
            </div>
            {item.description && (
              <p className="plugin-description">
                <VisibleText text={item.description} />
              </p>
            )}
            {summaryText && <p className="plugin-detail-capabilities">{summaryText}</p>}
          </div>
          {control && <div className="plugin-detail-switch">{control}</div>}
        </div>
        {(updateActions || (primaryStandalone && onOpenApp)) && (
          <div className="plugin-detail-hero-actions">
            {primaryStandalone && onOpenApp && (
              <Button
                variant={ownPage ? 'outline' : 'primary'}
                size="sm"
                icon={ExternalLink}
                onClick={() => onOpenApp({ pluginId: primaryStandalone.pluginId, appId: primaryStandalone.appId })}>
                {COPY.openPage(primaryStandalone.title)}
              </Button>
            )}
            {updateActions}
          </div>
        )}
        {inUseReason && <p className="plugin-detail-in-use">{inUseReason}</p>}
      </header>

      {updateNotice}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {exportError && <InlineNotice tone="error">{exportError}</InlineNotice>}
      {record?.unavailableReason && <InlineNotice tone="error">{record.unavailableReason}</InlineNotice>}
      {status}

      {showCreatorReview && record && detail && (
        <CreatorPluginReview
          key={record.id}
          record={record}
          bundle={detail.bundle}
          locked={busy}
          error={reviewError ?? ''}
          {...(onApplyDraft && !(appPages && needsPageBuild(detail.bundle.manifest)) ? { onApply: () => onApplyDraft(record) } : {})}
          {...(isCreatorPlugin && access.local && onUpdateCreatorDraft
            ? {
                onUpdate: () => onUpdateCreatorDraft(record.id, record.source!.sessionId),
                ...(onOpenSession && snapshot.tasks.some(task => task.id === record.source?.sessionId)
                  ? { onOpenSession: () => onOpenSession(record.source!.sessionId) }
                  : {}),
              }
            : {})}
        />
      )}

      {showAppDraftCard && record && (
        <AppDraftCard
          key={record.id}
          record={record}
          snapshot={snapshot}
          sshComputer={sshComputer}
          applying={applying === true}
          reviewLocked={busy}
          onReview={() => onApplyDraft?.(record)}
          onChanged={onChanged}
          {...(onOpenSession ? { onOpenSession } : {})}
          {...(onOpenApp ? { onOpenApp } : {})}
        />
      )}

      {ownPage && (
        <section className="plugin-detail-settings-section" aria-label={ownPage.title || COPY.settingsPageTitle}>
          <div className="plugin-detail-settings-head">
            <h3 className="plugin-detail-section-label">
              <VisibleText text={ownPage.title || COPY.settingsPageTitle} />
            </h3>
            <Button variant="ghost" size="xs" onClick={() => setDiagnostics(ownPage)}>
              {COPY.diagnostics}
            </Button>
          </div>
          <PluginSettingsPage
            key={appRef(ownPage)}
            page={ownPage}
            snapshot={snapshot}
            access={access}
            canEdit={canEdit}
            onOpenSession={onOpenSession}
          />
        </section>
      )}

      {(access.admin || canEdit) && (
        <>
          {canEdit && sshComputer && item.id === 'lark' && (
            <LarkAutoReplySettings
              snapshot={snapshot}
              access={access}
              installation={larkInstallation}
              computer={sshComputer}
              disabled={busy}
              onRecovered={() => {
                onRetryReach?.()
                onChanged()
              }}
            />
          )}
          {plugin?.toolTrust && snapshot.catalog?.features?.pluginToolTrust && (
            <PluginToolTrustGroup
              key={`tool-trust:${plugin.id}`}
              pluginId={plugin.id}
              local={access.local || canEdit}
              presence={hostView(snapshot)?.presence}
              revision={structureKey}
              disabled={busy}
              onChanged={onChanged}
            />
          )}
          {plugin && (
            <PluginProvidesGroup
              key={`provides:${plugin.id}`}
              pluginId={plugin.id}
              revision={serviceRevision}
              onOpenProvider={onOpenProvider}
              onOpenHarness={onOpenHarness}
            />
          )}
          {plugin?.settings
            && (ownPage ? (
              <SettingsFold label={COPY.rawOptions} lazy>
                <PluginSettingsGroup key={plugin.id} pluginId={plugin.id} local={access.local || canEdit} disabled={busy} />
              </SettingsFold>
            ) : (
              <PluginSettingsGroup key={plugin.id} pluginId={plugin.id} local={access.local || canEdit} disabled={busy} />
            ))}
          {plugin?.services && (
            <PluginServicesGroup
              key={`services:${plugin.id}`}
              pluginId={plugin.id}
              local={access.local || canEdit}
              logs={access.device?.dataScope === 'all'}
              revision={serviceRevision}
              disabled={busy}
              collapsible={Boolean(ownPage)}
            />
          )}
        </>
      )}

      <SettingsGroup title={COPY.maintenance}>
        {appliedVersion && hasDraft && (
          <SettingsRow
            title={COPY.appliedVersion}
            trailing={
              <span className="settings-row-value">
                <VisibleText text={appliedVersion} />
              </span>
            }
          />
        )}
        {version && (
          <SettingsRow
            title={hasDraft ? COPY.draftVersion : record ? COPY.appliedVersion : COPY.version}
            trailing={
              <span className="settings-row-value">
                <VisibleText text={version} />
              </span>
            }
          />
        )}
        {source ? (
          <SettingsRow className="marketplace-fact" title={COPY.source} description={<PluginSourceText source={source} />} />
        ) : (
          plugin
          && !record
          && !plugin.editable && <SettingsRow title={COPY.source} description={plugin.builtIn ? COPY.bundled : COPY.launchPlugin} />
        )}
        {updateVersion && onMarketplace && !updateActions && (
          <SettingsRow
            title={COPY.catalogUpdate}
            description={<VisibleText text={updateVersion} />}
            trailing={
              <Button disabled={busy} onClick={onMarketplace}>
                {COPY.reviewVersion}
              </Button>
            }
          />
        )}
        {capabilities.length > 0 && (
          <SettingsRow title={COPY.provides} trailing={<span className="settings-row-value">{summaryText}</span>} />
        )}
        {standalonePages.map(page => (
          <SettingsRow
            key={page.appId}
            title={page.title}
            description={COPY.pageSurface}
            trailing={
              <div className="plugin-asset-actions">
                {enabled && onOpenApp && (
                  <Button size="sm" onClick={() => onOpenApp({ pluginId: page.pluginId, appId: page.appId })}>
                    {COPY.open}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setDiagnostics(page)}>
                  {COPY.diagnostics}
                </Button>
              </div>
            }
          />
        ))}
        {panelPages.map(page => (
          <SettingsRow
            key={page.appId}
            title={page.title}
            description={COPY.panelPageSurface}
            trailing={
              <div className="plugin-asset-actions">
                <Button size="sm" variant="ghost" onClick={() => setDiagnostics(page)}>
                  {COPY.diagnostics}
                </Button>
              </div>
            }
          />
        ))}
        {record && canEdit && onRollback && record.rollbackRevisions?.[0] && (
          <SettingsRow
            title={COPY.rollback}
            trailing={
              <Button disabled={busy} onClick={() => onRollback(record, record.rollbackRevisions![0]!.revision)}>
                {COPY.rollBackTo(record.rollbackRevisions[0].version)}
              </Button>
            }
          />
        )}
        {plugin?.editable && !record && <SettingsRow title={COPY.content} description={COPY.editOnMac} />}
        {record && canEdit && (
          <SettingsRow
            title={COPY.content}
            trailing={
              <div className="plugin-asset-actions">
                <Button disabled={busy} onClick={() => onEdit(record)}>
                  {COPY.edit}
                </Button>
                <Button
                  disabled={busy}
                  title={COPY.exportScope}
                  onClick={() => {
                    setExportError('')
                    void onExport(record.id).catch(cause => setExportError(inlineError(cause)))
                  }}>
                  {COPY.export}
                </Button>
                {onDelete && (
                  <Button variant="ghost" className="plugin-detail-danger" icon={Trash2} disabled={busy} onClick={() => onDelete(record)}>
                    {COPY.uninstall}
                  </Button>
                )}
              </div>
            }
          />
        )}
      </SettingsGroup>

      {canEdit && record && detail && !showCreatorReview && <PluginFileDisclosure key={record.revision} bundle={detail.bundle} />}

      {diagnostics && <DiagnosticsDialog page={diagnostics} onClose={() => setDiagnostics(null)} />}
      <PluginReachGroup reach={reach} {...(onRetryReach ? { onRetryRead: onRetryReach } : {})} />
    </div>
  )
}
