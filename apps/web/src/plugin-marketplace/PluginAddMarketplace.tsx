import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLasting, useMounted } from '../hooks/useMounted.ts'
import {
  containsSecret,
  NPM_OFFICIAL_PLUGIN_REGISTRY,
  pluginNpmRegistryAvailable as registryAvailable,
  pluginNpmRegistryDisabled as registryDisabled,
  type PluginCatalogUpdateStatus,
  type PluginNpmPreview,
  type PluginNpmStage,
  type PluginNpmRegistrySettings,
  type PluginPackageDetail,
  type PluginPackageSummary,
} from '@latch-code/protocol'
import { AlertGlyph, Button, ConfirmDialog, Icon, InlineNotice, TextField } from '@latch-code/ui'
import { ArrowLeft, FileArchive, Folder, GitBranch, Package } from 'lucide-react'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { ApiError, inlineError, newRequestId, type ApiOptions } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { withConfirmation } from '../core/confirmations.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { beforeHan, hereComputer } from '../core/securityCopy.ts'
import { Loading, SettingsFold, SettingsGroup, SettingsRow } from '../settings/common.tsx'
import { isPluginPackageReview, PluginRiskFacts } from '../settings/PluginMutationReview.tsx'
import { downloadPluginBundle, pendingPluginChange, useRemoteManagedComputerName } from '../settings/pluginAssets.ts'
import { PluginExternalMarketplace, usePluginExternalMarketplace } from './PluginExternalMarketplace.tsx'
import { pluginAddInput } from './pluginAddInput.ts'
import { PluginFallbackCover, PluginMarketIcon } from './PluginArtwork.tsx'
import {
  dataObject,
  digest,
  forgetReceipt,
  marketRequest,
  receipt,
  receiptUnsettled,
  rememberPending,
  useMarketReceipt,
  useMarketWriteScope,
} from './marketReceipts.ts'

const COPY = defineCopy(
  {
    sourceLoading: '正在读取 npm 源…',
    noSource: 'npm 源已停用。可在配置中重新启用。',
    find: '从外部来源添加插件',
    input: 'npm 包名、Git 仓库地址或文件夹路径',
    npmInput: 'npm 包名',
    findHint:
      '例如 @team/plugin@1.2.3、https://git.example.com/team/plugins.git、git@git.example.com:team/plugins.git 或 ~/Projects/plugins。',
    npmFindHint: '例如 @team/plugin@1.2.3。省略版本时查找最新稳定版。',
    inputInvalid: (computer = hereComputer()) => `输入 npm 包名、Git 仓库的 HTTPS 或 SSH 地址，或${computer}上的绝对路径。`,
    inputNpmInvalid: '输入 npm 包名，可在包名后加确切版本。',
    npmUnavailable: '当前工作台无法从 npm 添加插件。',
    configure: '配置 npm 源',
    registry: 'npm 源地址',
    optionalRegistry: 'npm 源地址（可选）',
    optionalRegistryHint: '留空使用官方源',
    sshFindHint: (computer: string) =>
      `文件夹路径和 Git 凭据都来自 ${computer}。使用 SSH 地址时，会用那台电脑的 SSH 密钥直接连接，不受 Latch 出站策略限制。`,
    sshRegistryHint: (computer: string) => `填写 HTTPS 地址。保存后，${computer} 将从这个地址下载 npm 插件。`,
    registryHint: '填写 npm 源的 HTTPS 地址，可以包含镜像的路径前缀。保存新地址时需要在这台 Mac 上确认。',
    invalidRegistry: '使用不带用户名、密码、查询参数或片段的 HTTPS 地址。',
    official: '使用 npm 官方源',
    mirror: '使用 npmmirror 镜像',
    save: '保存来源',
    disable: '停用来源',
    cancel: '取消',
    retry: '重试',
    lookup: '查找',
    back: '返回查找',
    backInstalled: '返回已安装',
    switchRegistry: '切换 npm 源',
    loading: '正在读取插件版本…',
    downloaded: '已下载的 npm 插件',
    external: '从 Git 仓库或文件夹添加的插件',
    sourceGit: 'Git',
    sourceGithub: 'GitHub',
    sourceFolder: (computer?: string) => (computer ? `${computer} 上的文件夹` : '本机文件夹'),
    sourceBundle: (computer?: string) => (computer ? `${computer} 上的插件包` : '本机插件包'),
    sourceNpm: 'npm',
    pendingCount: (count: number) => `${formatNumber(count)} 项待确认`,
    downloadedVersion: (version: string) => `已下载 v${version}`,
    installedVersion: (version: string) => `已安装 v${version}`,
    draftVersion: (version: string) => `待确认 v${version}`,
    availableVersion: (version: string) => `可更新到 v${version}`,
    current: '已是最新',
    ahead: '已保存较新版本',
    changed: '版本号相同，来源内容有改动',
    localChanges: '有本地改动',
    checkUpdate: '检查更新',
    same: '此来源没有更高版本。',
    modified: '此插件有本地修改，替换前可以先导出备份。',
    exportDraft: '导出本地草稿',
    draftChanged: '这份草稿已有变化，请重新检查更新。',
    replace: '替换本地草稿',
    replaceConfirm: '确认替换草稿',
    replaces: (version: string, name: string) =>
      `用 npm 上的 ${name} ${version} 替换当前草稿会丢弃这份草稿的本地修改。已经应用的版本会继续使用。`,
    switchSource: '切换回下载此插件时使用的 npm 源，即可检查更新。',
    conflict: (computer = hereComputer()) => `${beforeHan(computer)}上的另一份插件已使用此标识。`,
    active: '已启用',
    earlierActive: '较早版本仍在使用',
    disabled: '已停用',
    unreviewed: '待安装',
    details: '包详细信息',
    preview: '版本预览',
    identity: '安装标识',
    digest: '仓库提供的包摘要',
    savedVersion: (computer = hereComputer()) => `${beforeHan(computer)}上保存的版本`,
    install: '审阅并安装',
    stageUpdate: '审阅更新',
    reviewRelease: (version: string) => `审阅 v${version} 更新`,
    reviewLocal: '查看已有插件',
    manage: '管理',
    unknown: '暂时不知道这次操作是否完成。可重试同一请求。',
    retrySame: '重试同一请求',
  },
  {
    sourceLoading: 'Reading npm registry…',
    noSource: 'The npm registry is disabled. You can re-enable it in the registry settings.',
    find: 'Add from an external source',
    input: 'npm package name, Git repository URL, or folder path',
    npmInput: 'npm package name',
    findHint:
      'For example, @team/plugin@1.2.3, https://git.example.com/team/plugins.git, git@git.example.com:team/plugins.git, or ~/Projects/plugins.',
    npmFindHint: 'For example, @team/plugin@1.2.3. Omit the version for the latest stable release.',
    inputInvalid: (computer = hereComputer()) =>
      `Enter an npm package name, a Git repository HTTPS or SSH address, or an absolute path on ${computer}.`,
    inputNpmInvalid: 'Enter an npm package name. You can append an exact version.',
    npmUnavailable: 'This workbench can’t add plugins from npm.',
    configure: 'Configure npm registry',
    registry: 'npm registry URL',
    optionalRegistry: 'npm registry URL (optional)',
    optionalRegistryHint: 'Leave blank for the official registry',
    sshFindHint: (computer: string) =>
      `Folder paths and Git credentials are on ${computer}. SSH URLs use that computer’s SSH keys and bypass Latch’s outbound policy.`,
    sshRegistryHint: (computer: string) => `Enter an HTTPS URL. Once saved, ${computer} will download npm plugins from this registry.`,
    registryHint: 'Enter the registry’s HTTPS URL, including its path prefix if needed. Confirm a new address on this Mac.',
    invalidRegistry: 'Use an HTTPS URL without a username, password, query or fragment.',
    official: 'Use official npm registry',
    mirror: 'Use npmmirror',
    save: 'Save registry',
    disable: 'Disable registry',
    cancel: 'Cancel',
    retry: 'Retry',
    lookup: 'Find',
    back: 'Back to search',
    backInstalled: 'Back to installed plugins',
    switchRegistry: 'Switch npm registry',
    loading: 'Reading plugin release…',
    downloaded: 'Downloaded npm plugins',
    external: 'Plugins added from Git repositories or local folders',
    sourceGit: 'Git',
    sourceGithub: 'GitHub',
    sourceFolder: (computer?: string) => (computer ? `Folder on ${computer}` : 'Local folder'),
    sourceBundle: (computer?: string) => (computer ? `Bundle on ${computer}` : 'Local bundle'),
    sourceNpm: 'npm',
    pendingCount: (count: number) => `${formatNumber(count)} pending`,
    downloadedVersion: (version: string) => `Downloaded v${version}`,
    installedVersion: (version: string) => `Installed v${version}`,
    draftVersion: (version: string) => `Pending v${version}`,
    availableVersion: (version: string) => `Update to v${version} available`,
    current: 'Up to date',
    ahead: 'Newer version saved',
    changed: 'Source contents changed within this version',
    localChanges: 'Local changes',
    checkUpdate: 'Check for update',
    same: 'This source has no newer release.',
    modified: 'This plugin has local edits. Export a backup before replacing them.',
    exportDraft: 'Export local draft',
    draftChanged: 'The local draft has changed. Check for updates again.',
    replace: 'Replace local draft',
    replaceConfirm: 'Confirm draft replacement',
    replaces: (version: string, name: string) =>
      `Replacing the draft with ${name} ${version} from npm discards its local edits. The applied version stays active.`,
    switchSource: 'Switch back to the registry this plugin was downloaded from to check for updates.',
    conflict: (computer = hereComputer()) => `Another plugin on ${computer} already uses this ID.`,
    active: 'Enabled',
    earlierActive: 'Earlier version is still active',
    disabled: 'Disabled',
    unreviewed: 'Ready to install',
    details: 'Package details',
    preview: 'Version preview',
    identity: 'Plugin ID',
    digest: 'Registry package digest',
    savedVersion: (computer = hereComputer()) => `Version saved on ${computer}`,
    install: 'Review and install',
    stageUpdate: 'Review update',
    reviewRelease: (version: string) => `Review v${version} update`,
    reviewLocal: 'View local plugin',
    manage: 'Manage',
    unknown: 'The outcome is unknown. You can retry the same request.',
    retrySame: 'Retry same request',
  },
)

export interface InstalledPluginUpdateControl {
  status?: PluginCatalogUpdateStatus | undefined
  version?: string | undefined
  error?: string | undefined
  actions: ReactNode
}

interface NpmUpdateCheck {
  registry: string
  revision: string
  status: 'available' | 'current' | 'failed'
  version?: string
  preview?: PluginNpmPreview
  error?: string
}
interface Lookup {
  name: string
  registry: string
  version?: string
  pluginId?: string
}
interface RegistryChange {
  registry: string | null
  baseRegistry: string | null
  baseRevision: string
  requestId: string
}
const ROUTE = 'plugin-packages/npm'
const OFFICIAL = NPM_OFFICIAL_PLUGIN_REGISTRY
const MIRROR = 'https://registry.npmmirror.com/'

function registryAddress(input: string): string | undefined {
  try {
    const url = new URL(input)
    if (
      input.length > 512
      || !/^https:\/\/[A-Za-z0-9.[\]:-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/iu.test(input)
      || /\/\.{1,2}(?:\/|$)/u.test(input)
      || url.hostname.endsWith('.')
      || containsSecret(input)
    )
      return undefined
    return url.href.endsWith('/') ? url.href : url.href + '/'
  } catch {
    return undefined
  }
}

const registryValue = (value: unknown): boolean => typeof value === 'string' && registryAddress(value) === value
const maybeRegistry = (value: unknown): boolean => value === null || registryValue(value)

function validRegistryChange(value: unknown): value is RegistryChange {
  return (
    dataObject(value)
    && Object.keys(value).length === 4
    && receipt(value.requestId)
    && digest(value.baseRevision)
    && maybeRegistry(value.registry)
    && maybeRegistry(value.baseRegistry)
  )
}

function validStage(value: unknown): value is PluginNpmStage {
  if (!dataObject(value) || !receipt(value.requestId) || !digest(value.revision)) return false
  const { release, update } = value
  if (
    !dataObject(release)
    || Object.keys(release).length !== 4
    || !registryValue(release.registry)
    || typeof release.name !== 'string'
    || release.name.length > 214
    || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(release.name)
    || containsSecret(release.name)
    || typeof release.version !== 'string'
    || !/^[0-9][0-9A-Za-z.+-]{0,63}$/u.test(release.version)
    || containsSecret(release.version)
    || typeof release.integrity !== 'string'
    || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/u.test(release.integrity)
  )
    return false
  return update === undefined
    ? Object.keys(value).length === 3
    : Object.keys(value).length === 4
        && dataObject(update)
        && Object.keys(update).length === (update.replaceLocalDraft === true ? 4 : 3)
        && typeof update.pluginId === 'string'
        && /^[A-Za-z0-9_-]{1,64}$/u.test(update.pluginId)
        && typeof update.installId === 'string'
        && /^[A-Za-z0-9_-]{22}$/u.test(update.installId)
        && digest(update.baseRevision)
}

// A custom registry address is a user setting and stays in this tab.
const publicRelease = (input: PluginNpmStage) => input.release.registry === OFFICIAL

export function usePluginAddMarketplace({
  active,
  installedView = false,
  connected = true,
  editable,
  npmEnabled,
  externalEnabled,
  storageKey,
  sshOrigin,
  records,
  onStage,
  onManage,
  onReview,
}: {
  active: boolean
  installedView?: boolean
  connected?: boolean
  editable: boolean
  npmEnabled: boolean
  externalEnabled: boolean
  storageKey: string
  sshOrigin?: string | undefined
  records: readonly PluginPackageSummary[]
  onStage: () => void
  onManage: (id: string) => void
  /** Reviews and applies a draft just saved here, without leaving the marketplace. */
  onReview: (id: string, revision: string) => void
}) {
  const api = useApi()
  const computer = useRemoteManagedComputerName()
  const sourceKey = `${storageKey}:source`
  const stageKey = `${storageKey}:stage`
  const writeSignal = useMarketWriteScope(storageKey, editable && connected)
  const [registryState, setRegistryState] = useState<PluginNpmRegistrySettings>()
  const registry = registryState?.registry
  const [registryError, setRegistryError] = useState('')
  const [sourceRetry, setSourceRetry] = useState(0)
  const [sourcePending, setSourcePending] = useMarketReceipt(sourceKey, editable && npmEnabled, validRegistryChange)
  const [showConfiguration, setConfiguring] = useState(false)
  const configuring = showConfiguration || sourcePending !== null
  const [address, setAddress] = useState('')
  const [sourceBusy, setSourceBusy] = useState(false)
  const [sourceFailure, setSourceFailure] = useState('')
  const [searchText, setSearchText] = useState('')
  const [searchRegistry, setSearchRegistry] = useState<string>()
  const registryInput = searchRegistry ?? (registry && registry !== OFFICIAL ? registry : '')
  const wantedRegistry = registryInput.trim() ? registryAddress(registryInput.trim()) : OFFICIAL
  const needle = pluginAddInput(searchText)
  const [preview, setPreview] = useState<{ value: PluginNpmPreview; lookup: Lookup } | null>(null)
  const [lastLookup, setLastLookup] = useState<Lookup | null>(null)
  const [checkedUpdates, setCheckedUpdates] = useState<Record<string, NpmUpdateCheck>>({})
  const [loading, setLoading] = useState(false)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [lookupError, setLookupError] = useState('')
  const [stageBusy, setStageBusy] = useState(false)
  const [stagingId, setStagingId] = useState<string | null>(null)
  const [stagePending, setStagePending, pendingStore] = useMarketReceipt(
    stageKey,
    editable && npmEnabled,
    validStage,
    sshOrigin,
    publicRelease,
  )
  const [stageError, setStageError] = useState('')
  const [replacement, setReplacement] = useState<PluginNpmStage | null>(null)
  const [exporting, setExporting] = useState(false)
  const mounted = useMounted()
  const controlId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const registryTrigger = useRef('configure')
  const afterRegistry = useRef<{ lookup: Lookup; inline: boolean }>(undefined)
  const list = active ? (installedView ? 'installed' : 'add') : null
  const currentList = useRef(list)
  useLayoutEffect(() => {
    currentList.current = list
  }, [list])
  const reviewSaved = (record: PluginPackageDetail) => {
    onStage()
    if (list && currentList.current === list) onReview(record.id, record.revision)
  }
  const external = usePluginExternalMarketplace({
    active,
    connected,
    editable: editable && externalEnabled,
    sshOrigin,
    storageKey: storageKey + ':external-stage',
    onStage: reviewSaved,
  })
  const externalClear = useRef(external.clear)
  externalClear.current = external.clear
  const view = configuring ? 'registry' : preview ? 'preview' : 'browse'
  const lastView = useRef(view)
  const previewRequest = useRef<AbortController | null>(null)
  const previousInstalledView = useRef(installedView)
  // A lookup belongs to its list. Pending writes keep their original Host and device receipt across both lists.
  useLayoutEffect(() => {
    if (previousInstalledView.current === installedView) return
    previousInstalledView.current = installedView
    previewRequest.current?.abort()
    externalClear.current()
    setPreview(null)
    setLastLookup(null)
    setLoading(false)
    setCheckingId(null)
    setLookupError('')
    setStageError('')
    setReplacement(null)
    setConfiguring(false)
    afterRegistry.current = undefined
    lastView.current = 'browse'
  }, [installedView])
  useLasting(() => {
    setCheckedUpdates({})
  }, [editable, storageKey])
  useEffect(() => {
    if (active && lastView.current !== view) {
      const trigger =
        lastView.current === 'registry' ? registryTrigger.current : lastLookup?.pluginId ? 'update-' + lastLookup.pluginId : 'find'
      const target = view === 'browse' ? document.getElementById(controlId + '-' + trigger) : heading.current
      const focus = target ?? heading.current
      focus?.focus({ preventScroll: true })
    }
    lastView.current = view
  }, [active, controlId, lastLookup, view])
  useEffect(() => {
    if (!active || !connected) setReplacement(null)
  }, [active, connected])
  useEffect(() => {
    if (active && connected && editable && npmEnabled) return
    previewRequest.current?.abort()
    setLoading(false)
    setCheckingId(null)
  }, [active, connected, editable, npmEnabled])
  useLasting(() => () => previewRequest.current?.abort(), [])

  const needsRegistry = npmEnabled && (!installedView || configuring || records.some(record => record.npm && record.appliedRevision))
  useEffect(() => {
    if (!active || !editable || !needsRegistry || !connected) return
    const abort = new AbortController()
    setRegistryError('')
    void api<PluginNpmRegistrySettings>(`${ROUTE}/registry`, { signal: abort.signal }).then(
      result => {
        if (!abort.signal.aborted) {
          setRegistryState(result)
          setPreview(current => (current && registryAvailable(result, current.value.release.registry) ? current : null))
        }
      },
      cause => {
        if (!abort.signal.aborted) {
          setRegistryState(undefined)
          setRegistryError(inlineError(cause))
        }
      },
    )
    return () => abort.abort()
  }, [api, active, connected, editable, needsRegistry, sourceRetry])

  const configure = async (change: RegistryChange) => {
    const signal = writeSignal()
    if (!active || !signal || !npmEnabled || sourceBusy) return
    const request = <T,>(path: string, options?: ApiOptions) => marketRequest<T>(api, signal, path, options)
    setSourceBusy(true)
    setSourceFailure('')
    rememberPending(sourceKey, change)
    try {
      const result = await withConfirmation(
        confirmation =>
          request<PluginNpmRegistrySettings>(`${ROUTE}/registry`, {
            method: 'PUT',
            body: change,
            ...(confirmation ? { confirmation } : {}),
          }),
        { signal, api: request },
      )
      forgetReceipt(sourceKey, change.requestId)
      if (mounted.current) {
        setRegistryState(result)
        setConfiguring(false)
        setSourcePending(null)
        setSearchRegistry(undefined)
        setPreview(null)
        setLookupError('')
        setStageError('')
        const queued = afterRegistry.current
        afterRegistry.current = undefined
        if (queued?.lookup.registry === result.registry && list && currentList.current === list)
          void lookup(queued.lookup, { inline: queued.inline })
      }
    } catch (cause) {
      const uncertain = signal.aborted || receiptUnsettled(cause, sourcePending?.requestId === change.requestId)
      if (!uncertain) forgetReceipt(sourceKey, change.requestId)
      if (mounted.current) {
        setSourcePending(uncertain ? change : null)
        if (!signal.aborted) setSourceFailure(inlineError(cause))
        if (!uncertain) setSourceRetry(current => current + 1)
      }
    } finally {
      if (mounted.current) setSourceBusy(false)
    }
  }

  const lookup = async (input: Lookup, options?: { inline?: boolean; revision?: string }) => {
    if (!active || !editable || !npmEnabled || !connected) return
    const inline = options?.inline === true && input.pluginId !== undefined
    external.clear()
    previewRequest.current?.abort()
    const abort = new AbortController()
    previewRequest.current = abort
    setLastLookup(input)
    setLookupError('')
    if (!inline) setPreview(null)
    if (input.pluginId) {
      const targetId = input.pluginId
      setCheckedUpdates(current => {
        if (current[targetId]?.status !== 'failed') return current
        const next = { ...current }
        delete next[targetId]
        return next
      })
    }
    setStageError('')
    setCheckingId(input.pluginId ?? null)
    setLoading(true)
    try {
      const value = await api<PluginNpmPreview>(`${ROUTE}/preview`, {
        method: 'POST',
        body: input,
        signal: abort.signal,
        timeoutMs: 45_000,
      })
      if (!abort.signal.aborted) {
        const { installed, release } = value
        const pluginId = input.pluginId
        if (pluginId && installed && installed.id === pluginId) {
          setCheckedUpdates(current => ({
            ...current,
            [pluginId]: value.updateAvailable
              ? {
                  registry: release.registry,
                  revision: installed.revision,
                  status: 'available',
                  version: release.version,
                  preview: value,
                }
              : {
                  registry: release.registry,
                  revision: installed.revision,
                  status: 'current',
                  version: release.version,
                },
          }))
          // Keep up-to-date checks inline on the row instead of jumping away; in the installed grid, clean updates also
          // stay inline. Modified local drafts open the preview so the person can export or explicitly replace edits.
          if (!installed.modified && (inline || !value.updateAvailable)) return
        }
        setPreview({ value, lookup: input })
      }
    } catch (cause) {
      if (!abort.signal.aborted) {
        const message = inlineError(cause)
        const registryChanged = cause instanceof ApiError && cause.code === 'plugin-npm-registry-changed'
        if (input.pluginId && !registryChanged) {
          const targetId = input.pluginId
          setCheckedUpdates(current => ({
            ...current,
            [targetId]: {
              registry: input.registry,
              revision: options?.revision ?? '',
              status: 'failed',
              error: message,
            },
          }))
        } else {
          setLookupError(message)
        }
        if (registryChanged) setSourceRetry(current => current + 1)
      }
    } finally {
      if (!abort.signal.aborted) {
        setLoading(false)
        setCheckingId(null)
      }
    }
  }
  const changeRegistry = (next: string | null) => {
    if (!connected || !registryState || sourceBusy || sourcePending) return
    void configure({
      registry: next,
      baseRegistry: registryState.registry,
      baseRevision: registryState.revision,
      requestId: newRequestId(),
    })
  }

  const stage = async (input: PluginNpmStage, pluginId?: string) => {
    const signal = writeSignal()
    if (!active || !signal || !npmEnabled || stageBusy) return
    setStageBusy(true)
    setStagingId(pluginId ?? null)
    setStageError('')
    pendingStore.save(input)
    try {
      const { package: record } = await marketRequest<{ package: PluginPackageDetail }>(api, signal, `${ROUTE}/stage`, {
        method: 'POST',
        body: input,
        timeoutMs: 45_000,
      })
      pendingStore.forget(input.requestId)
      if (mounted.current) {
        setStagePending(null)
        setPreview(null)
        setSearchText('')
        setCheckedUpdates(current => {
          if (!current[record.id]) return current
          const next = { ...current }
          delete next[record.id]
          return next
        })
        reviewSaved(record)
      }
    } catch (cause) {
      const uncertain = signal.aborted || receiptUnsettled(cause, stagePending?.requestId === input.requestId)
      if (!uncertain) pendingStore.forget(input.requestId)
      if (mounted.current) {
        setStagePending(uncertain ? input : null)
        if (!signal.aborted) {
          const message = inlineError(cause)
          if (pluginId) {
            setCheckedUpdates(current => ({
              ...current,
              [pluginId]: {
                registry: input.release.registry,
                revision: input.update?.baseRevision ?? '',
                status: 'failed',
                error: message,
              },
            }))
          } else {
            setStageError(message)
          }
          if (cause instanceof ApiError && cause.code === 'plugin-npm-registry-changed') setSourceRetry(current => current + 1)
        }
      }
    } finally {
      if (mounted.current) {
        setStageBusy(false)
        setStagingId(null)
      }
    }
  }

  const locked =
    !connected || loading || stageBusy || stagePending !== null || external.loading || external.busy || external.pending !== null
  const npmRecords = useMemo(() => (npmEnabled ? records.filter(record => record.npm !== undefined) : []), [npmEnabled, records])
  const externalRecords = useMemo(
    () => (externalEnabled ? records.filter(record => record.external !== undefined) : []),
    [externalEnabled, records],
  )
  const installed = preview?.value.installed
  const manifest = preview?.value.bundle.manifest
  const release = preview?.value.release
  const review = preview && isPluginPackageReview(preview.value.review, preview.value.revision) ? preview.value.review : null
  const checkingUpdate = preview?.lookup.pluginId !== undefined
  const newerRelease = checkingUpdate && preview?.value.updateAvailable === true
  const exportDraft = async (id: string, revision: string) => {
    if (!connected) return
    setExporting(true)
    setStageError('')
    try {
      const { package: record } = await api<{ package: PluginPackageDetail }>(`plugin-packages/${encodeURIComponent(id)}`)
      if (!mounted.current) return
      if (record.revision !== revision) setStageError(COPY.draftChanged)
      else downloadPluginBundle(record.id, record.bundle)
    } catch (cause) {
      if (mounted.current) setStageError(inlineError(cause))
    } finally {
      if (mounted.current) setExporting(false)
    }
  }

  if (!editable)
    return {
      sourceBusy: false,
      browsing: true,
      controls: null,
      content: null,
      updateAction: () => null,
      updateControl: (): InstalledPluginUpdateControl | null => null,
    }
  const download = preview && review && release && registryAvailable(registryState, release.registry) && (!installed || newerRelease) && (
    <Button
      variant={installed?.modified ? 'outline' : 'primary'}
      loading={stageBusy}
      disabled={stagePending !== null}
      onClick={() => {
        const input: PluginNpmStage = {
          release,
          revision: preview.value.revision,
          requestId: newRequestId(),
          ...(installed
            ? {
                update: {
                  pluginId: installed.id,
                  baseRevision: installed.revision,
                  installId: installed.installId,
                  ...(installed.modified ? { replaceLocalDraft: true as const } : {}),
                },
              }
            : {}),
        }
        if (installed?.modified) setReplacement(input)
        else void stage(input)
      }}>
      {installed?.modified ? COPY.replace : review.baseAppliedRevision ? COPY.stageUpdate : COPY.install}
    </Button>
  )

  const browsing = !preview && !configuring && !external.found && !external.preview
  const askRegistry = (value: string, trigger = 'configure') => {
    afterRegistry.current = undefined
    registryTrigger.current = trigger
    setAddress(value)
    setSourceFailure('')
    setConfiguring(true)
  }
  const findNpm = (input: Lookup, trigger = 'find', options?: { inline?: boolean; revision?: string }) => {
    if (registryAvailable(registryState, input.registry)) void lookup(input, options)
    else {
      askRegistry(input.registry, trigger)
      afterRegistry.current = { lookup: input, inline: options?.inline === true }
      changeRegistry(input.registry)
    }
  }
  const stageNpmPreview = (item: PluginNpmPreview, pluginId: string) => {
    if (!item.installed || item.updateAvailable !== true || item.installed.modified || stagePending !== null) return
    void stage(
      {
        release: item.release,
        revision: item.revision,
        requestId: newRequestId(),
        update: {
          pluginId: item.installed.id,
          baseRevision: item.installed.revision,
          installId: item.installed.installId,
        },
      },
      pluginId,
    )
  }
  const updateControl = (record: PluginPackageSummary, disabled = false, hasDraft = false): InstalledPluginUpdateControl | null => {
    if (record.npm && npmEnabled) {
      const { name, registry: origin } = record.npm
      const current = registryAvailable(registryState, origin)
      const switchRegistry = registryState !== undefined && !current
      const rawChecked = checkedUpdates[record.id]
      const checked =
        rawChecked && rawChecked.registry === origin && (!rawChecked.revision || rawChecked.revision === record.revision)
          ? rawChecked
          : undefined
      const checkingThis = loading && checkingId === record.id
      const stagingThis = stageBusy && stagingId === record.id
      const canReview = installedView && current && checked?.status === 'available' && checked.preview !== undefined
      return {
        status: checked && checked.status !== 'failed' && current ? checked.status : undefined,
        version: checked?.version,
        error: checked?.status === 'failed' ? checked.error : undefined,
        actions: (
          <>
            <Button
              id={controlId + '-update-' + record.id}
              loading={checkingThis}
              disabled={disabled || locked || (!current && !switchRegistry)}
              onClick={() =>
                findNpm({ name, registry: origin, pluginId: record.id }, 'update-' + record.id, {
                  inline: installedView,
                  revision: record.revision,
                })
              }>
              {switchRegistry ? COPY.switchRegistry : COPY.checkUpdate}
            </Button>
            {canReview && checked.preview && (
              <Button
                variant={hasDraft ? 'outline' : 'primary'}
                loading={stagingThis}
                disabled={disabled || locked}
                aria-haspopup="dialog"
                onClick={() => stageNpmPreview(checked.preview!, record.id)}>
                {hasDraft && checked.version ? <VisibleText text={COPY.reviewRelease(checked.version)} /> : COPY.stageUpdate}
              </Button>
            )}
          </>
        ),
      }
    }
    if (record.external && externalEnabled) {
      const rawChecked = external.checkedUpdates[record.id]
      const checked = rawChecked && (!rawChecked.baseRevision || rawChecked.baseRevision === record.revision) ? rawChecked : undefined
      const checkingThis = external.loading && external.checkingId === record.id
      const stagingThis = external.busy && external.stagingId === record.id
      const canReview = installedView && checked?.status === 'available' && checked.preview !== undefined
      return {
        status: checked && checked.status !== 'failed' ? checked.status : undefined,
        version: checked?.version,
        error: checked?.status === 'failed' ? checked.error : undefined,
        actions: (
          <>
            <Button
              id={controlId + '-external-update-' + record.id}
              loading={checkingThis}
              disabled={disabled || locked}
              onClick={() => {
                setLookupError('')
                setStageError('')
                external.lookup({ pluginId: record.id }, { inline: installedView, baseRevision: record.revision })
              }}>
              {COPY.checkUpdate}
            </Button>
            {canReview && checked.preview && (
              <Button
                variant={hasDraft ? 'outline' : 'primary'}
                loading={stagingThis}
                disabled={disabled || locked}
                aria-haspopup="dialog"
                onClick={() => external.stagePreview(checked.preview!, record.id)}>
                {hasDraft && checked.version ? <VisibleText text={COPY.reviewRelease(checked.version)} /> : COPY.stageUpdate}
              </Button>
            )}
          </>
        ),
      }
    }
    return null
  }
  const updateAction = (record: PluginPackageSummary, disabled = false) => updateControl(record, disabled)?.actions ?? null
  const recordAction = (record: PluginPackageSummary) => {
    const change = pendingPluginChange(record)
    return (
      <>
        {change && (
          <Button variant="ghost" disabled={locked} onClick={() => onManage(record.id)}>
            {COPY.manage}
          </Button>
        )}
        <Button
          variant={change ? 'primary' : 'ghost'}
          data-review-return={record.id}
          aria-haspopup={change ? 'dialog' : undefined}
          disabled={locked}
          onClick={() => (change ? onReview(record.id, record.revision) : onManage(record.id))}>
          {change?.review ?? COPY.reviewLocal}
        </Button>
      </>
    )
  }
  // Shown before anything is typed, so the source can be chosen up front; a Git address or a folder hides it.
  const registryShown = npmEnabled && needle?.kind !== 'external' && !/^(?:[a-z][a-z0-9+.-]*:|[/~])/iu.test(searchText.trim())
  const canFind =
    needle?.kind === 'npm'
      ? npmEnabled && !!registryState && !!wantedRegistry && (!registryDisabled(registryState) || wantedRegistry !== OFFICIAL)
      : needle?.kind === 'external' && externalEnabled
  const controls = !installedView && browsing && (
    <div className="plugin-market-npm-content plugin-market-npm-controls" inert={!connected || undefined}>
      <h2 className="sr-only" ref={heading} tabIndex={-1}>
        {COPY.find}
      </h2>
      <form
        className="plugin-market-npm-form"
        onSubmit={event => {
          event.preventDefault()
          if (locked || !canFind || !needle) return
          if (needle.kind === 'external') {
            setLookupError('')
            setStageError('')
            external.lookup({ input: needle.input })
          } else {
            const { name, version } = needle
            if (wantedRegistry) findNpm({ name, registry: wantedRegistry, ...(version ? { version } : {}) })
          }
        }}>
        <TextField
          ref={inputRef}
          label={externalEnabled ? COPY.input : COPY.npmInput}
          placeholder="@team/plugin"
          hint={externalEnabled ? (computer ? COPY.sshFindHint(computer) : COPY.findHint) : COPY.npmFindHint}
          value={searchText}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={event => {
            setSearchText(event.target.value)
            setLookupError('')
            setStageError('')
            external.clear()
          }}
          disabled={locked}
        />
        {registryShown && (
          <TextField
            className="plugin-market-npm-registry"
            type="url"
            label={COPY.optionalRegistry}
            placeholder={OFFICIAL}
            hint={COPY.optionalRegistryHint}
            value={registryInput}
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            onChange={event => {
              setSearchRegistry(event.target.value)
              setLookupError('')
            }}
          />
        )}
        <div className="plugin-market-actions">
          <Button
            id={controlId + '-find'}
            type="submit"
            variant="primary"
            loading={(loading && checkingId === null) || (external.loading && external.checkingId === null)}
            disabled={!canFind || locked}>
            {COPY.lookup}
          </Button>
        </div>
      </form>
      {searchText.trim() && (!needle || (needle.kind === 'external' && !externalEnabled)) && (
        <p className="plugin-market-note">{externalEnabled ? COPY.inputInvalid(computer) : COPY.inputNpmInvalid}</p>
      )}
      {needle?.kind === 'npm' && !npmEnabled && <p className="plugin-market-note">{COPY.npmUnavailable}</p>}
      {registryShown && !wantedRegistry && <p className="plugin-market-note">{COPY.invalidRegistry}</p>}
      {needle?.kind === 'npm'
        && npmEnabled
        && (registryError ? (
          <InlineNotice tone="error" action={<Button onClick={() => setSourceRetry(current => current + 1)}>{COPY.retry}</Button>}>
            {registryError}
          </InlineNotice>
        ) : registry === undefined ? (
          <Loading label={COPY.sourceLoading} />
        ) : (
          <div className="plugin-asset-actions">
            {registryDisabled(registryState) && <p className="plugin-market-note">{COPY.noSource}</p>}
            <Button variant="ghost" id={controlId + '-configure'} disabled={locked} onClick={() => askRegistry(registry ?? '')}>
              {COPY.configure}
            </Button>
          </div>
        ))}
    </div>
  )

  const content = (
    <div className="plugin-market-npm-content" inert={!connected || undefined}>
      {configuring ? (
        <form
          className="settings-form plugin-market-registry-form"
          onSubmit={event => {
            event.preventDefault()
            if (!sourceBusy && !sourcePending && registry !== undefined && address.trim()) {
              const next = registryAddress(address.trim())
              if (next) changeRegistry(next)
              else setSourceFailure(COPY.invalidRegistry)
            }
          }}>
          <h2 className="plugin-market-section-title" ref={heading} tabIndex={-1}>
            {COPY.configure}
          </h2>
          <div className="plugin-asset-actions">
            <Button size="sm" disabled={sourceBusy || sourcePending !== null} onClick={() => setAddress(OFFICIAL)}>
              {COPY.official}
            </Button>
            <Button size="sm" disabled={sourceBusy || sourcePending !== null} onClick={() => setAddress(MIRROR)}>
              {COPY.mirror}
            </Button>
          </div>
          <TextField
            type="url"
            label={COPY.registry}
            placeholder="https://registry.npmjs.org/"
            hint={computer ? COPY.sshRegistryHint(computer) : COPY.registryHint}
            value={sourcePending ? (sourcePending.registry ?? '') : address}
            autoComplete="off"
            spellCheck={false}
            onChange={event => setAddress(event.target.value)}
            disabled={sourceBusy || sourcePending !== null}
          />
          <div className="plugin-asset-actions">
            <Button
              disabled={sourceBusy || sourcePending !== null}
              onClick={() => {
                setConfiguring(false)
                afterRegistry.current = undefined
              }}>
              {COPY.cancel}
            </Button>
            {!registryDisabled(registryState) && registryState && (
              <Button disabled={sourceBusy || sourcePending !== null} onClick={() => changeRegistry(null)}>
                {COPY.disable}
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              loading={sourceBusy}
              disabled={!address.trim() || registry === undefined || sourcePending !== null}>
              {COPY.save}
            </Button>
          </div>
          <InlineConfirm active={active && sourceBusy} rank={2} />
          {sourceFailure && <InlineNotice tone="error">{sourceFailure}</InlineNotice>}
          {sourcePending && (
            <InlineNotice
              tone="warn"
              action={
                <Button loading={sourceBusy} onClick={() => void configure(sourcePending)}>
                  {COPY.retrySame}
                </Button>
              }>
              {COPY.unknown}
            </InlineNotice>
          )}
        </form>
      ) : (
        <>
          {externalEnabled && (
            <PluginExternalMarketplace
              external={external}
              installedView={installedView}
              disabled={!connected || stageBusy}
              onManage={onManage}
              browseFocus={() => {
                const target =
                  external.lastLookup && 'pluginId' in external.lastLookup
                    ? controlId + '-external-update-' + external.lastLookup.pluginId
                    : undefined
                requestAnimationFrame(() => {
                  const focus = (target ? document.getElementById(target) : null) ?? inputRef.current
                  focus?.focus({ preventScroll: true })
                })
              }}
            />
          )}
          {installedView && needsRegistry && registryError && (
            <InlineNotice tone="error" action={<Button onClick={() => setSourceRetry(current => current + 1)}>{COPY.retry}</Button>}>
              {registryError}
            </InlineNotice>
          )}
          {lookupError && (
            <InlineNotice tone="error" action={lastLookup && <Button onClick={() => findNpm(lastLookup)}>{COPY.retry}</Button>}>
              {lookupError}
            </InlineNotice>
          )}
          {preview && manifest && release && (
            <>
              <header className="plugin-market-npm-preview">
                <div className="plugin-market-detail-identity">
                  {!installedView && <PluginMarketIcon id={release.name} size={24} framed />}
                  <div>
                    <p className="plugin-market-meta">{COPY.preview}</p>
                    <h2 className="plugin-market-section-title" ref={heading} tabIndex={-1}>
                      <VisibleText text={manifest.name} />
                    </h2>
                    {manifest.description && (
                      <p className="plugin-market-note">
                        <VisibleText text={manifest.description} />
                      </p>
                    )}
                  </div>
                </div>
                <Button variant="ghost" icon={ArrowLeft} disabled={stageBusy} onClick={() => setPreview(null)}>
                  {installedView ? COPY.backInstalled : COPY.back}
                </Button>
              </header>
              {!installedView && (
                <div className="plugin-market-npm-cover">
                  <PluginFallbackCover id={release.name} />
                </div>
              )}
              <PluginRiskFacts
                review={preview.value.review}
                extra={
                  installed?.version
                  && installed.version !== release.version
                  && !preview.value.review.comparison && (
                    <SettingsRow title={COPY.savedVersion(computer)} description={<VisibleText text={installed.version} />} />
                  )
                }
              />
              {installed && (
                <div className="settings-caption">
                  {installed.modified
                    ? COPY.modified
                    : !checkingUpdate
                      ? COPY.conflict(computer)
                      : !preview.value.updateAvailable
                        ? COPY.same
                        : undefined}
                </div>
              )}
              <div className="plugin-asset-actions">
                {download}
                {installed && (
                  <Button disabled={stageBusy} onClick={() => onManage(installed.id)}>
                    {COPY.reviewLocal}
                  </Button>
                )}
                {installed?.modified && (
                  <Button loading={exporting} disabled={stageBusy} onClick={() => void exportDraft(installed.id, installed.revision)}>
                    {COPY.exportDraft}
                  </Button>
                )}
              </div>
              <SettingsFold label={COPY.details}>
                <SettingsGroup>
                  <SettingsRow title={COPY.identity} description={manifest.id} />
                  <SettingsRow title={COPY.digest} description={release.integrity} />
                </SettingsGroup>
              </SettingsFold>
            </>
          )}
          {stageError && (
            <InlineNotice
              tone="error"
              action={!stagePending && lastLookup && <Button onClick={() => findNpm(lastLookup)}>{COPY.retry}</Button>}>
              {stageError}
            </InlineNotice>
          )}
          {stagePending && (
            <InlineNotice
              tone="warn"
              action={
                <Button loading={stageBusy} onClick={() => void stage(stagePending)}>
                  {COPY.retrySame}
                </Button>
              }>
              {COPY.unknown}
            </InlineNotice>
          )}
          {!installedView
            && browsing
            && npmRecords.length > 0
            && (() => {
              const pendingNpm = npmRecords.filter(record => record.revision !== record.appliedRevision).length
              return (
                <section className="plugin-source-section" aria-labelledby={controlId + '-npm-heading'}>
                  <div className="plugin-source-section-head">
                    <h3 id={controlId + '-npm-heading'}>{COPY.downloaded}</h3>
                    <span className="plugin-source-count">{formatNumber(npmRecords.length)}</span>
                    {pendingNpm > 0 && <span className="plugin-source-pending-meta">{COPY.pendingCount(pendingNpm)}</span>}
                  </div>
                  <ul className="plugin-source-list" role="list">
                    {npmRecords.map(record => {
                      const origin = record.npm!
                      const current = registryAvailable(registryState, origin.registry)
                      const rawChecked = checkedUpdates[record.id]
                      const checked =
                        rawChecked
                        && rawChecked.registry === origin.registry
                        && (!rawChecked.revision || rawChecked.revision === record.revision)
                          ? rawChecked
                          : undefined
                      const available = current && checked?.status === 'available' ? checked.version : undefined
                      const rowStatus = current && checked?.status === 'current' ? COPY.current : undefined
                      const rowError = checked?.status === 'failed' ? checked.error : undefined
                      const applied = record.appliedVersion ?? (record.revision === record.appliedRevision ? record.version : undefined)
                      const draft = record.revision !== record.appliedRevision ? record.version : undefined
                      const status = !record.appliedRevision
                        ? COPY.unreviewed
                        : !record.enabled
                          ? COPY.disabled
                          : record.revision === record.appliedRevision
                            ? COPY.active
                            : COPY.earlierActive
                      return (
                        <li
                          key={record.id}
                          className="marketplace-fact plugin-source-row"
                          data-pending={draft !== undefined || undefined}
                          data-failed={rowError !== undefined || undefined}>
                          <div className="plugin-source-body">
                            <div className="plugin-source-head">
                              <span className="plugin-source-name">
                                <VisibleText text={record.name} />
                              </span>
                              <span className="plugin-source-kind">
                                <Icon icon={Package} size={12} />
                                {COPY.sourceNpm}
                              </span>
                              <span className="plugin-market-versions plugin-source-versions">
                                {available && <strong className="plugin-source-update">{COPY.availableVersion(available)}</strong>}
                                {applied && <span>{COPY.installedVersion(applied)}</span>}
                                {draft && (
                                  <span className="plugin-source-draft" data-tone="warn">
                                    {COPY.draftVersion(draft)}
                                  </span>
                                )}
                                {origin.version !== draft && origin.version !== applied && (
                                  <span>{COPY.downloadedVersion(origin.version)}</span>
                                )}
                                {rowStatus && (
                                  <span className="plugin-market-row-status" role="status">
                                    {rowStatus}
                                  </span>
                                )}
                              </span>
                            </div>
                            <div className="plugin-source-meta">
                              <span className="plugin-source-subpath">
                                <VisibleText text={origin.name} />
                              </span>
                              <span className="plugin-source-location">
                                <VisibleText text={origin.registry} />
                              </span>
                              <span className="plugin-source-commit">{status}</span>
                            </div>
                            {!current && (
                              <p className="plugin-source-hint" data-tone="warn">
                                {COPY.switchSource}
                              </p>
                            )}
                          </div>
                          {rowError && (
                            <div className="plugin-market-row-feedback" data-tone="error" role="status">
                              <Icon icon={AlertGlyph} size={14} />
                              <span>{rowError}</span>
                            </div>
                          )}
                          <div className="marketplace-row-actions">
                            {recordAction(record)}
                            {updateAction(record)}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })()}
          {!installedView
            && browsing
            && externalRecords.length > 0
            && (() => {
              const pendingExternal = externalRecords.filter(record => record.revision !== record.appliedRevision).length
              return (
                <section className="plugin-source-section" aria-labelledby={controlId + '-external-heading'}>
                  <div className="plugin-source-section-head">
                    <h3 id={controlId + '-external-heading'}>{COPY.external}</h3>
                    <span className="plugin-source-count">{formatNumber(externalRecords.length)}</span>
                    {pendingExternal > 0 && <span className="plugin-source-pending-meta">{COPY.pendingCount(pendingExternal)}</span>}
                  </div>
                  <ul className="plugin-source-list" role="list">
                    {externalRecords.map(record => {
                      const origin = record.external
                      const source = origin?.source
                      const rawChecked = external.checkedUpdates[record.id]
                      const checked =
                        rawChecked && (!rawChecked.baseRevision || rawChecked.baseRevision === record.revision) ? rawChecked : undefined
                      const available = checked?.status === 'available' ? checked.version : undefined
                      const rowStatus =
                        checked?.status === 'current'
                          ? { text: COPY.current }
                          : checked?.status === 'older'
                            ? { text: COPY.ahead }
                            : checked?.status === 'same-version-changed'
                              ? { text: COPY.changed, tone: 'warn' as const }
                              : checked?.status === 'local-changes'
                                ? { text: COPY.localChanges, tone: 'warn' as const }
                                : undefined
                      const rowError = checked?.status === 'failed' ? checked.error : undefined
                      const applied = record.appliedVersion ?? (record.revision === record.appliedRevision ? record.version : undefined)
                      const draft = record.revision !== record.appliedRevision ? record.version : undefined
                      const kindBadge =
                        source?.kind === 'github'
                          ? { icon: GitBranch, label: COPY.sourceGithub }
                          : source?.kind === 'git'
                            ? { icon: GitBranch, label: COPY.sourceGit }
                            : source?.kind === 'local-folder'
                              ? { icon: Folder, label: COPY.sourceFolder(computer) }
                              : source?.kind === 'local-bundle'
                                ? { icon: FileArchive, label: COPY.sourceBundle(computer) }
                                : undefined
                      const location =
                        source?.kind === 'git' || source?.kind === 'github'
                          ? source.repository
                          : source?.kind === 'local-folder'
                            ? source.directory
                            : source?.kind === 'local-bundle'
                              ? source.file
                              : undefined
                      const gitRef =
                        source?.kind === 'git' || source?.kind === 'github' ? { ref: source.ref, commit: source.commit } : undefined
                      return (
                        <li
                          key={record.id}
                          className="marketplace-fact plugin-source-row"
                          data-pending={draft !== undefined || undefined}
                          data-failed={rowError !== undefined || undefined}>
                          <div className="plugin-source-body">
                            <div className="plugin-source-head">
                              <span className="plugin-source-name">
                                <VisibleText text={record.name} />
                              </span>
                              {kindBadge && (
                                <span className="plugin-source-kind">
                                  <Icon icon={kindBadge.icon} size={12} />
                                  {kindBadge.label}
                                </span>
                              )}
                              <span className="plugin-market-versions plugin-source-versions">
                                {available && <strong className="plugin-source-update">{COPY.availableVersion(available)}</strong>}
                                {applied && <span>{COPY.installedVersion(applied)}</span>}
                                {draft && (
                                  <span className="plugin-source-draft" data-tone="warn">
                                    {COPY.draftVersion(draft)}
                                  </span>
                                )}
                                {rowStatus && (
                                  <span className="plugin-market-row-status" data-tone={rowStatus.tone} role="status">
                                    {rowStatus.text}
                                  </span>
                                )}
                              </span>
                            </div>
                            {origin && (
                              <div className="plugin-source-meta">
                                {location && (
                                  <span className="plugin-source-location" title={location}>
                                    <VisibleText text={location} />
                                  </span>
                                )}
                                {origin.path && (
                                  <span className="plugin-source-subpath" title={origin.path}>
                                    <VisibleText text={origin.path} />
                                  </span>
                                )}
                                {gitRef && (
                                  <span className="plugin-source-commit" title={`${gitRef.ref} · ${gitRef.commit}`}>
                                    <VisibleText text={`${gitRef.ref} · ${gitRef.commit.slice(0, 7)}`} />
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                          {rowError && (
                            <div className="plugin-market-row-feedback" data-tone="error" role="status">
                              <Icon icon={AlertGlyph} size={14} />
                              <span>{rowError}</span>
                            </div>
                          )}
                          <div className="marketplace-row-actions">
                            {recordAction(record)}
                            {updateAction(record)}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })()}
          {active && connected && replacement && (
            <ConfirmDialog
              title={COPY.replace}
              message={COPY.replaces(replacement.release.version, replacement.release.name)}
              confirmLabel={COPY.replaceConfirm}
              danger
              onConfirm={() => stage(replacement)}
              onClose={() => setReplacement(null)}
            />
          )}
        </>
      )}
    </div>
  )
  return { sourceBusy, browsing, controls, content, updateAction, updateControl }
}
