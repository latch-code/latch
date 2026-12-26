import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Upload } from 'lucide-react'
import {
  PLUGIN_MARKETPLACE_PAGE,
  type AppSnapshot,
  type PluginInfo,
  type PluginPackageBundle,
  type PluginPackageDetail,
} from '@latch-code/protocol'
import { Button, ChevronRightGlyph, EmptyState, Icon, InlineNotice, PlusGlyph, Switch } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { computerName } from '../core/securityCopy.ts'
import { PluginMarketIcon } from '../plugin-marketplace/PluginArtwork.tsx'
import { PluginMarketplace } from '../plugin-marketplace/PluginMarketplace.tsx'
import { PluginMutationRecovery, sshMutationScope } from '../plugin-marketplace/PluginMutationRecovery.tsx'
import { isAppleMobile, marketplaceAvailable, type MarketplaceTab } from '../plugin-marketplace/route.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import { Loading, SettingsGroup } from './common.tsx'
import { LarkAutoReplySettings } from './LarkAutoReplySettings.tsx'
import { readDenied } from './modelSettingsReads.ts'
import { SettingsDialogs, SettingsPages } from './navigation.tsx'
import { usePluginAssets } from './PluginAssetsSettings.tsx'
import { PluginDetailView, pluginItems, type PluginItem } from './PluginDetailView.tsx'
import {
  invalidatePluginCache,
  peekPluginDetail,
  peekPluginList,
  pluginAudienceKey,
  pluginSnapshotKey,
  prefetchPluginDetail,
  readPluginList,
  seedPluginList,
} from './pluginCache.ts'
import {
  canEditPluginPackages,
  packageReach,
  pluginInUseReason,
  pluginReach,
  useIsRemoteManaged,
  useRemoteManagedComputerName,
} from './pluginAssets.ts'
import { useSectionRead } from './sectionMemory.ts'

export { pluginItems }

const COPY = defineCopy(
  {
    list: '插件',
    details: '查看详情',
    browseMarketplace: '浏览插件市场',
    add: '添加插件…',
    create: '创建插件…',
    importFile: '导入文件…',
    newTool: '新建工具',
    finishChange: '请先完成当前的插件更改。',
    loading: '正在读取插件…',
    retry: '重试',
    empty: '这台 Mac 还没有可管理的插件',
    emptyHost: (host: string) => `${host} 还没有可管理的插件`,
    enable: (name: string) => `启用 ${name}`,
    editOnHost: (host: string) => `在 ${host} 上修改`,
  },
  {
    list: 'Plugins',
    details: 'View details',
    browseMarketplace: 'Browse Plugin Marketplace',
    add: 'Add plugin…',
    create: 'Create plugin…',
    importFile: 'Import file…',
    newTool: 'New tool',
    finishChange: 'Finish the current plugin change first.',
    loading: 'Loading plugins…',
    retry: 'Retry',
    empty: 'No plugins to manage on this Mac',
    emptyHost: (host: string) => `No plugins to manage on ${host}`,
    enable: (name: string) => `Turn on ${name}`,
    editOnHost: (host: string) => `Edit on ${host}`,
  },
)

function PluginCard({
  item,
  onSelect,
  onPrefetch,
  control,
}: {
  item: PluginItem
  onSelect: (key: string) => void
  onPrefetch?: (() => void) | undefined
  control: ReactNode
}) {
  const titleId = useId()
  const record = item.kind === 'package' ? item.record : undefined
  const enabled = record?.enabled ?? item.plugin?.enabled
  const version =
    record?.appliedRevision && record.revision !== record.appliedRevision
      ? record.appliedVersion
      : (record?.version ?? item.plugin?.version)
  return (
    <li className="plugin-setting-card">
      <button
        type="button"
        className="plugin-nav-row"
        aria-labelledby={titleId + ' ' + titleId + '-action'}
        onMouseEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={() => onSelect(item.key)}>
        <span className="plugin-nav-heading">
          <span className="plugin-nav-title-group">
            <PluginMarketIcon id={item.id} size={16} bundled={Boolean(record?.catalog)} framed />
            <span className="plugin-nav-name" id={titleId}>
              <VisibleText text={item.name} />
            </span>
          </span>
          {version && (
            <span className="plugin-nav-version">
              <VisibleText text={'v' + version} />
            </span>
          )}
        </span>
        {item.description && (
          <span className="plugin-nav-description">
            <VisibleText text={item.description} />
          </span>
        )}
        <span className="plugin-nav-link" id={titleId + '-action'}>
          {COPY.details}
          <Icon icon={ChevronRightGlyph} size={12} />
        </span>
      </button>
      <div className="plugin-setting-footer">
        <span className="plugin-nav-state" data-enabled={enabled || undefined} data-attention={item.attention || undefined}>
          {item.state}
        </span>
        {control}
      </div>
    </li>
  )
}

export function PluginsSettings({
  snapshot,
  access,
  onChanged,
  onOpenSession,
  onOpenApp,
  onOpenProvider,
  onOpenHarness,
  initialPluginId,
  initialPluginBundle,
  onMarketplace,
  onAddPlugin,
  onCreatePlugin,
  creatorBlockedReason,
}: {
  snapshot: AppSnapshot
  access: DeviceAccess
  onChanged: () => void
  onOpenSession?: (id: string) => void
  onOpenApp?: (target: { pluginId: string; appId: string }) => void
  onOpenProvider?: (providerId: string) => void
  onOpenHarness?: (agentId: string) => void
  initialPluginId?: string
  initialPluginBundle?: PluginPackageBundle | undefined
  onMarketplace?: () => void
  onAddPlugin?: () => void
  onCreatePlugin?: (query?: string) => void
  creatorBlockedReason?: string | undefined
}) {
  const api = useApi()
  useLocale()
  const reasonId = useId()
  const isRemoteManaged = useIsRemoteManaged()
  const targetComputer = useRemoteManagedComputerName(snapshot.hostName)
  const audience = pluginAudienceKey(snapshot, access, isRemoteManaged)
  const structureKey = pluginSnapshotKey(snapshot)
  const [sectionPlugins, setSectionPlugins] = useSectionRead('plugins')
  const plugins = sectionPlugins ?? peekPluginList(audience) ?? null
  const [chosen, setChosen] = useState<string | null>(initialPluginId ? `package:${initialPluginId}` : null)
  const [inlineMarket, setInlineMarket] = useState<MarketplaceTab | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [manifestRead, setManifestRead] = useState<{ id: string; revision: string; detail?: PluginPackageDetail } | null>(null)
  const [readAgain, setReadAgain] = useState(0)
  const lastRead = useRef(0)

  const load = useCallback(async () => {
    const read = ++lastRead.current
    try {
      const list = await readPluginList(api, audience, { fresh: true })
      if (read !== lastRead.current) return
      setSectionPlugins(list)
      setError('')
    } catch (cause) {
      if (read !== lastRead.current) return
      setError(errorMessage(cause))
      if (readDenied(cause)) setSectionPlugins(null)
    }
  }, [api, audience, setSectionPlugins])

  useEffect(() => {
    void load()
    return () => {
      lastRead.current++
    }
  }, [load, structureKey])

  const canEdit = canEditPluginPackages(snapshot, access, isRemoteManaged)
  const sshScope = sshMutationScope(api, snapshot, access, canEdit && isRemoteManaged)
  const canBrowse = marketplaceAvailable(snapshot, navigator)
  const canInlineAdd =
    canEdit && (snapshot.catalog?.features?.pluginNpmRegistry === true || snapshot.catalog?.features?.pluginExternalSources === true)
  if (inlineMarket !== null && (!canEdit || !(inlineMarket === 'add' ? canInlineAdd : canBrowse))) setInlineMarket(null)
  const assets = usePluginAssets({
    canEdit,
    sshScope,
    audience,
    initialBundle: initialPluginBundle,
    onPreview: id => {
      setInlineMarket(null)
      setChosen(`package:${id}`)
    },
    onDeleted: id => {
      setChosen(current => (current === `package:${id}` ? null : current))
    },
    onChanged: () => {
      void load()
      onChanged()
    },
  })

  // Refresh the package list immediately when structural plugin/app fields change (avoiding storms during chat streaming).
  const reload = assets.reload
  const lastStructure = useRef(structureKey)
  useEffect(() => {
    // usePluginAssets loads on mount and on a new audience.
    if (canEdit && structureKey !== lastStructure.current) reload()
    lastStructure.current = structureKey
  }, [structureKey, canEdit])
  const appPages = snapshot.catalog?.features?.appPages === 1

  // The switch moving is the feedback; only a failure is said.
  const toggle = async (plugin: PluginInfo) => {
    if (busy !== null) return
    setBusy(plugin.id)
    setError('')
    try {
      const next = (
        await api<{ plugins: PluginInfo[] }>(`plugins/${encodeURIComponent(plugin.id)}`, {
          method: 'POST',
          body: { enabled: !plugin.enabled },
        })
      ).plugins
      lastRead.current++
      invalidatePluginCache(audience, plugin.id)
      seedPluginList(audience, next)
      setSectionPlugins(next)
      onChanged()
    } catch (cause) {
      await load()
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const visiblePlugins = useMemo(
    () =>
      isAppleMobile(navigator)
        ? (plugins ?? []).filter(plugin => !plugin.builtIn || plugin.id !== PLUGIN_MARKETPLACE_PAGE.pluginId)
        : (plugins ?? []),
    [plugins],
  )
  const packageRecords = canEdit ? assets.records : null
  const items = useMemo(() => pluginItems(visiblePlugins, packageRecords ?? []), [visiblePlugins, packageRecords])
  const selected = useMemo(() => {
    if (!chosen) return undefined
    const direct = items.find(item => item.key === chosen)
    if (direct) return direct
    // Fallback when initialPluginId names a non-package plugin (e.g., --plugin or built-in).
    if (chosen.startsWith('package:')) {
      const rawId = chosen.slice('package:'.length)
      if (!canEdit || assets.records !== null) return items.find(item => item.id === rawId)
    }
    return undefined
  }, [assets.records, canEdit, chosen, items])
  const selectedRecord = selected?.kind === 'package' ? selected.record : undefined

  useEffect(() => {
    if (!selectedRecord) return undefined
    const cached =
      readAgain === 0 ? peekPluginDetail(audience, selectedRecord.id, selectedRecord.revision, selectedRecord.appliedRevision) : undefined
    if (cached) {
      setManifestRead({ id: cached.id, revision: cached.revision, detail: cached })
      return undefined
    }
    let live = true
    const { id, revision } = selectedRecord
    assets.read(selectedRecord).then(
      detail => {
        if (live) setManifestRead({ id, revision: detail.revision, detail })
      },
      () => {
        if (live) setManifestRead({ id, revision })
      },
    )
    return () => {
      live = false
    }
    // Reads again when the saved content changes; `assets` is new each render.
  }, [audience, selectedRecord?.id, selectedRecord?.revision, selectedRecord?.appliedRevision, readAgain])

  const read =
    manifestRead && manifestRead.id === selectedRecord?.id && manifestRead.revision === selectedRecord.revision
      ? manifestRead
      : selectedRecord && readAgain === 0
        ? (() => {
            const cached = peekPluginDetail(audience, selectedRecord.id, selectedRecord.revision, selectedRecord.appliedRevision)
            return cached ? { id: cached.id, revision: cached.revision, detail: cached } : null
          })()
        : null
  const reach = selected
    ? selected.kind === 'package'
      ? packageReach(read?.detail?.bundle.manifest, selected.record, targetComputer)
      : pluginReach(selected.plugin, targetComputer)
    : []
  const readFailed = selected?.kind === 'package' && read !== null && read.detail === undefined

  // An unresolved asset write can block both the package list and its details. Recovery needs neither read.
  const recovered = () => {
    invalidatePluginCache(audience)
    assets.retry()
    void load()
    onChanged()
  }
  const recovery = canEdit && targetComputer && (plugins === null || !selected) && inlineMarket === null && (
    <>
      {sshScope && !assets.locked && (
        <PluginMutationRecovery key={sshScope} scope={sshScope} computer={targetComputer} onRecovered={recovered} />
      )}
      <LarkAutoReplySettings
        snapshot={snapshot}
        access={access}
        computer={targetComputer}
        disabled={busy !== null || assets.locked}
        onRecovered={recovered}
      />
    </>
  )

  // Wait for package records before rendering the grid when opening directly to a specific plugin, preventing a flash.
  const waitingForTarget = chosen !== null && !selected && canEdit && assets.records === null && !assets.error
  if (plugins === null || waitingForTarget) {
    return (
      <>
        {recovery}
        {error ? <InlineNotice tone="error">{error}</InlineNotice> : <Loading label={COPY.loading} />}
      </>
    )
  }

  const installBlocked = assets.locked ? COPY.finishChange : undefined
  const createBlocked = creatorBlockedReason ?? installBlocked
  const openMarket = canBrowse ? (onMarketplace ?? (canEdit ? () => setInlineMarket('bundled') : undefined)) : undefined
  const openAdd = onAddPlugin ?? (canInlineAdd ? () => setInlineMarket('add') : undefined)
  const switchFor = (item: PluginItem) => {
    const plugin = item.plugin
    const record = item.kind === 'package' ? item.record : undefined
    if (
      record ? !canEdit || !record.appliedRevision : !(access.admin || canEdit) || !plugin || plugin.managed === 'core' || plugin.editable
    )
      return undefined
    const reason = pluginInUseReason(plugin)
    return (
      <Switch
        label={COPY.enable(item.name)}
        checked={record?.enabled ?? plugin?.enabled === true}
        disabled={busy !== null || assets.locked || reason !== undefined}
        title={reason}
        onCheckedChange={enabled => {
          if (record) assets.setEnabled(record, enabled)
          else if (plugin) void toggle(plugin)
        }}
      />
    )
  }

  const detail = selected && (
    <PluginDetailView
      item={selected}
      detail={read?.detail}
      snapshot={snapshot}
      access={access}
      surface="settings"
      busy={busy !== null || assets.locked}
      error={error}
      reach={reach}
      {...(readFailed
        ? {
            onRetryReach: () => {
              setManifestRead(null)
              setReadAgain(count => count + 1)
            },
          }
        : {})}
      canEdit={canEdit}
      status={assets.pageStatus}
      control={switchFor(selected)}
      onEdit={assets.open}
      onExport={assets.exportBundle}
      onDelete={assets.remove}
      onRollback={assets.rollback}
      onApplyDraft={assets.applyDraft}
      applying={assets.applyingId === selectedRecord?.id}
      reviewError={assets.reviewErrorId === selectedRecord?.id ? assets.error : ''}
      onUpdateCreatorDraft={(id, sessionId) => {
        void assets.updateCreatorDraft(id, sessionId).then(updated => {
          if (updated) setChosen(`package:${updated.id}`)
        })
      }}
      onChanged={() => {
        assets.reload()
        void load()
        onChanged()
      }}
      {...(openMarket ? { onMarketplace: openMarket } : {})}
      {...(onOpenSession ? { onOpenSession } : {})}
      {...(onOpenApp ? { onOpenApp } : {})}
      {...(onOpenProvider ? { onOpenProvider } : {})}
      {...(onOpenHarness ? { onOpenHarness } : {})}
    />
  )

  const inlineMarketContent = inlineMarket !== null && (
    <PluginMarketplace
      open
      snapshot={snapshot}
      access={access}
      showBundled={canBrowse}
      source={inlineMarket}
      onSourceChange={setInlineMarket}
      onManage={id => {
        setInlineMarket(null)
        setChosen(`package:${id}`)
      }}
      onChanged={() => {
        assets.reload()
        void load()
        onChanged()
      }}
      {...(onOpenSession ? { onOpenSession } : {})}
      {...(onOpenApp ? { onOpenApp } : {})}
      {...(onOpenProvider ? { onOpenProvider } : {})}
      {...(onOpenHarness ? { onOpenHarness } : {})}
    />
  )

  const assetsError = !assets.locked && assets.error && (
    <InlineNotice
      tone="error"
      action={
        <Button variant="ghost" onClick={assets.retry}>
          {COPY.retry}
        </Button>
      }>
      {assets.error}
    </InlineNotice>
  )

  return (
    <>
      <SettingsPages
        main={
          <>
            {recovery}
            {error && !selected && <InlineNotice tone="error">{error}</InlineNotice>}
            {assetsError}
            {!selected && assets.pageStatus}
            {(canEdit || openMarket) && (
              <SettingsGroup bare>
                <div className="plugin-asset-actions">
                  {canEdit && openAdd && (
                    <Button variant="primary" icon={PlusGlyph} disabled={assets.locked} onClick={openAdd}>
                      {COPY.add}
                    </Button>
                  )}
                  {canEdit && access.local && onCreatePlugin && (
                    <Button
                      variant={openAdd ? 'outline' : 'primary'}
                      disabled={assets.locked || !!createBlocked}
                      aria-describedby={createBlocked ? reasonId : undefined}
                      onClick={() => onCreatePlugin()}>
                      {COPY.create}
                    </Button>
                  )}
                  {canEdit && (
                    <Button icon={Upload} disabled={assets.locked} onClick={assets.importFile}>
                      {COPY.importFile}
                    </Button>
                  )}
                  {canEdit && (
                    <Button variant="ghost" disabled={assets.locked} onClick={assets.newTool}>
                      {COPY.newTool}
                    </Button>
                  )}
                  {openMarket && (
                    <Button variant="ghost" disabled={assets.locked} onClick={openMarket}>
                      {COPY.browseMarketplace}
                    </Button>
                  )}
                </div>
                {canEdit && access.local && onCreatePlugin && createBlocked && (
                  <p className="settings-caption" id={reasonId}>
                    {createBlocked}
                  </p>
                )}
              </SettingsGroup>
            )}
            {!canEdit && appPages && <p className="settings-empty">{COPY.editOnHost(computerName(snapshot.hostName))}</p>}
            {items.length > 0 ? (
              <ul className="plugin-setting-grid" role="list" aria-label={COPY.list}>
                {items.map(item => (
                  <PluginCard
                    key={item.key}
                    item={item}
                    onSelect={setChosen}
                    onPrefetch={
                      item.kind === 'package'
                        ? () => prefetchPluginDetail(api, audience, item.record.id, item.record.revision, item.record.appliedRevision)
                        : undefined
                    }
                    control={switchFor(item)}
                  />
                ))}
              </ul>
            ) : (
              <EmptyState title={isRemoteManaged ? COPY.emptyHost(computerName(snapshot.hostName)) : COPY.empty} />
            )}
          </>
        }
        levels={
          inlineMarket !== null
            ? [
                ...(selected
                  ? [
                      {
                        key: selected.key,
                        title: selected.name,
                        onBack: () => {
                          setChosen(null)
                        },
                        content: detail,
                      },
                    ]
                  : []),
                {
                  key: 'marketplace',
                  title: canBrowse ? SHELL_COPY.marketplace : SHELL_COPY.addPlugin,
                  onBack: () => {
                    setInlineMarket(null)
                  },
                  content: inlineMarketContent,
                },
              ]
            : selected
              ? [
                  {
                    key: selected.key,
                    title: selected.name,
                    onBack: () => {
                      setChosen(null)
                    },
                    content: detail,
                  },
                ]
              : []
        }
      />
      <SettingsDialogs>{assets.dialogs}</SettingsDialogs>
    </>
  )
}
