import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AppSnapshot, PluginInfo, PluginPackageDetail, PluginPackageSummary } from '@latch-code/protocol'
import { Button, ChevronLeftGlyph, EmptyState, Switch } from '@latch-code/ui'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { Loading } from '../settings/common.tsx'
import { usePluginAssets } from '../settings/PluginAssetsSettings.tsx'
import { sshMutationScope } from './PluginMutationRecovery.tsx'
import { PluginDetailView, pluginItems } from '../settings/PluginDetailView.tsx'
import {
  canEditPluginPackages,
  packageReach,
  pluginInUseReason,
  pluginReach,
  useIsRemoteManaged,
  useRemoteManagedComputerName,
} from '../settings/pluginAssets.ts'
import {
  invalidatePluginCache,
  peekPluginDetail,
  peekPluginList,
  pluginAudienceKey,
  pluginSnapshotKey,
  readPluginList,
  seedPluginList,
} from '../settings/pluginCache.ts'

const COPY = defineCopy(
  {
    backBundled: '返回 Latch 官方',
    backInstalled: '返回已安装',
    backAdd: '返回添加插件',
    backMarket: '返回插件市场',
    loading: '正在读取插件配置…',
    notFound: '找不到这个插件',
    notFoundHint: '该插件可能已被卸载或当前设备无权查看。',
    enable: (name: string) => `启用 ${name}`,
    retry: '重试',
  },
  {
    backBundled: 'Back to Latch official',
    backInstalled: 'Back to installed',
    backAdd: 'Back to Add plugin',
    backMarket: 'Back to Plugin marketplace',
    loading: 'Loading plugin configuration…',
    notFound: 'Plugin not found',
    notFoundHint: 'This plugin may have been uninstalled or is unavailable on this device.',
    enable: (name: string) => `Turn on ${name}`,
    retry: 'Retry',
  },
)

/**
 * Full-canvas plugin configuration and management page embedded directly inside the Plugin Marketplace workspace.
 * Eliminates the old modal-over-workspace Settings jump: Back returns cleanly to the Marketplace tab with scroll
 * and focus preserved.
 */
export function MarketplacePluginDetail({
  pluginId,
  fromTab,
  connected,
  snapshot,
  access,
  records,
  updateActions,
  updateNotice,
  onBack,
  onReloadRecords,
  onChanged,
  onOpenSession,
  onOpenApp,
  onOpenProvider,
  onOpenHarness,
}: {
  pluginId: string
  fromTab: 'bundled' | 'installed' | 'add'
  connected: boolean
  snapshot: AppSnapshot
  access: DeviceAccess
  records: PluginPackageSummary[] | null
  updateActions?: ReactNode
  updateNotice?: ReactNode
  onBack: () => void
  onReloadRecords: () => void
  onChanged: () => void
  onOpenSession?: ((id: string) => void) | undefined
  onOpenApp?: ((target: { pluginId: string; appId: string }) => void) | undefined
  onOpenProvider?: ((providerId: string) => void) | undefined
  onOpenHarness?: ((agentId: string) => void) | undefined
}) {
  const api = useApi()
  useLocale()
  const isRemoteManaged = useIsRemoteManaged()
  const remoteComputer = useRemoteManagedComputerName(snapshot.hostName)
  const audience = pluginAudienceKey(snapshot, access, isRemoteManaged)
  const structureKey = pluginSnapshotKey(snapshot)
  const canEdit = canEditPluginPackages(snapshot, access, isRemoteManaged)
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(() => peekPluginList(audience) ?? null)
  const [busyToggle, setBusyToggle] = useState(false)
  const [error, setError] = useState('')
  const [manifestRead, setManifestRead] = useState<{ id: string; revision: string; detail?: PluginPackageDetail } | null>(null)
  const [readAgain, setReadAgain] = useState(0)
  const backButton = useRef<HTMLButtonElement>(null)
  const lastRead = useRef(0)
  const scroller = useRef<HTMLDivElement>(null)

  useBackLayer(true, onBack)

  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
    requestAnimationFrame(() => backButton.current?.focus({ preventScroll: true }))
  }, [pluginId])

  const loadPlugins = useCallback(async () => {
    if (!connected) return
    const read = ++lastRead.current
    try {
      const list = await readPluginList(api, audience, { fresh: true })
      if (read !== lastRead.current) return
      setPlugins(list)
      setError('')
    } catch (cause) {
      if (read !== lastRead.current) return
      setError(errorMessage(cause))
    }
  }, [api, audience, connected])

  useEffect(() => {
    void loadPlugins()
    return () => {
      lastRead.current++
    }
  }, [loadPlugins, structureKey])

  const assets = usePluginAssets({
    canEdit: canEdit && connected,
    sshScope: sshMutationScope(api, snapshot, access, canEdit && isRemoteManaged),
    audience,
    onPreview: () => {},
    onDeleted: deletedId => {
      onReloadRecords()
      if (deletedId === pluginId) onBack()
    },
    onChanged: () => {
      onReloadRecords()
      void loadPlugins()
      onChanged()
    },
  })

  const effectiveRecords = assets.records ?? records ?? []
  const items = useMemo(() => pluginItems(plugins ?? [], effectiveRecords), [effectiveRecords, plugins])
  const selected = useMemo(() => items.find(item => item.id === pluginId), [items, pluginId])
  const selectedRecord = selected?.kind === 'package' ? selected.record : undefined

  useEffect(() => {
    if (!selectedRecord || !connected) return undefined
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
  }, [audience, connected, selectedRecord?.id, selectedRecord?.revision, selectedRecord?.appliedRevision, readAgain])

  const read =
    manifestRead && manifestRead.id === selectedRecord?.id && manifestRead.revision === selectedRecord.revision
      ? manifestRead
      : selectedRecord && readAgain === 0
        ? (() => {
            const cached = peekPluginDetail(audience, selectedRecord.id, selectedRecord.revision, selectedRecord.appliedRevision)
            return cached ? { id: cached.id, revision: cached.revision, detail: cached } : null
          })()
        : null

  const toggle = async (plugin: PluginInfo) => {
    if (busyToggle || !connected) return
    setBusyToggle(true)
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
      setPlugins(next)
      onReloadRecords()
      onChanged()
    } catch (cause) {
      await loadPlugins()
      setError(errorMessage(cause))
    } finally {
      setBusyToggle(false)
    }
  }

  const backLabel =
    fromTab === 'installed'
      ? COPY.backInstalled
      : fromTab === 'add'
        ? COPY.backAdd
        : fromTab === 'bundled'
          ? COPY.backBundled
          : COPY.backMarket

  const waiting = !selected && ((canEdit && assets.records === null && records === null) || plugins === null)
  const reach = selected
    ? selected.kind === 'package'
      ? packageReach(read?.detail?.bundle.manifest, selected.record, remoteComputer)
      : pluginReach(selected.plugin, remoteComputer)
    : []
  const readFailed = selected?.kind === 'package' && read !== null && read.detail === undefined

  const switchControl = selected
    ? (() => {
        const plugin = selected.plugin
        const record = selected.kind === 'package' ? selected.record : undefined
        if (
          record
            ? !canEdit || !record.appliedRevision
            : !(access.admin || canEdit) || !plugin || plugin.managed === 'core' || plugin.editable
        )
          return undefined
        const reason = pluginInUseReason(plugin)
        return (
          <Switch
            label={COPY.enable(selected.name)}
            checked={record?.enabled ?? plugin?.enabled === true}
            disabled={!connected || busyToggle || assets.locked || reason !== undefined}
            title={reason}
            onCheckedChange={enabled => {
              if (record) assets.setEnabled(record, enabled)
              else if (plugin) void toggle(plugin)
            }}
          />
        )
      })()
    : undefined

  return (
    <div
      className="plugin-market-detail"
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || assets.locked) return
        if (event.target instanceof Element && event.target.closest('dialog, [popover], input, textarea, select')) return
        event.preventDefault()
        onBack()
      }}>
      <div className="plugin-market-detail-bar">
        <Button ref={backButton} variant="ghost" size="sm" icon={ChevronLeftGlyph} disabled={assets.locked} onClick={onBack}>
          {backLabel}
        </Button>
      </div>
      <div className="plugin-market-detail-scroll" ref={scroller} tabIndex={-1}>
        <div className="plugin-market-detail-body">
          {waiting ? (
            <Loading label={COPY.loading} />
          ) : !selected ? (
            <EmptyState
              title={COPY.notFound}
              description={COPY.notFoundHint}
              action={
                <Button variant="primary" onClick={onBack}>
                  {backLabel}
                </Button>
              }
            />
          ) : (
            <PluginDetailView
              item={selected}
              detail={read?.detail}
              snapshot={snapshot}
              access={access}
              surface="workspace"
              busy={!connected || busyToggle || assets.locked}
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
              control={switchControl}
              updateActions={updateActions}
              updateNotice={updateNotice}
              onEdit={assets.open}
              onExport={assets.exportBundle}
              onDelete={assets.remove}
              onRollback={assets.rollback}
              onApplyDraft={assets.applyDraft}
              applying={assets.applyingId === selectedRecord?.id}
              reviewError={assets.reviewErrorId === selectedRecord?.id ? assets.error : ''}
              onUpdateCreatorDraft={(id, sessionId) => {
                void assets.updateCreatorDraft(id, sessionId)
              }}
              onChanged={() => {
                assets.reload()
                onReloadRecords()
                void loadPlugins()
                onChanged()
              }}
              onOpenSession={onOpenSession}
              onOpenApp={onOpenApp}
              onOpenProvider={onOpenProvider}
              onOpenHarness={onOpenHarness}
            />
          )}
        </div>
      </div>
      {assets.dialogs}
    </div>
  )
}
