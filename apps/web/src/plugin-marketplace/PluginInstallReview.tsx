import { useEffect, useState, type ReactNode } from 'react'
import type { PluginBuild, PluginBuildDiagnostic, PluginPackageDetail } from '@latch-code/protocol'
import { Button, CheckGlyph, Icon, InlineNotice } from '@latch-code/ui'
import { inlineError, newRequestId, type ApiOptions } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { ConfirmationError, withConfirmation } from '../core/confirmations.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useMounted } from '../hooks/useMounted.ts'
import { Loading } from '../settings/common.tsx'
import { PluginFileDisclosure } from '../settings/CreatorPluginReview.tsx'
import { diagnosticLine } from '../settings/NewAppCard.tsx'
import { PluginReachGroup } from '../settings/PluginAssetsSettings.tsx'
import { invalidatePluginCache, peekPluginDetail, seedPluginDetail } from '../settings/pluginCache.ts'
import {
  isPluginPackageReview,
  PluginMutationReviewBody,
  PluginWriteFeedback,
  reviewedPluginChange,
  reviewedPluginMutation,
  usePluginMutationReview,
  type AppliedPluginChange,
  type PluginMutationTarget,
} from '../settings/PluginMutationReview.tsx'
import { needsPageBuild, packageReach, pendingPluginChange, useRemoteManagedComputerName } from '../settings/pluginAssets.ts'
import { isStandaloneApp } from '../plugin-pages/model.ts'
import { marketRequest, receiptUnsettled, useMarketWriteScope } from './marketReceipts.ts'
import { withMutationReceipt } from './PluginMutationRecovery.tsx'

const COPY = defineCopy(
  {
    loading: '正在读取待审阅版本…',
    retry: '重试',
    applied: '此版本已安装。',
    building: '正在构建页面，构建完成后即可确认…',
    buildReady: '页面构建已通过。',
    buildTimedOut: '构建超时，请重试。',
    buildFailed: '页面构建没通过',
    rebuild: '重新构建',
    allDiagnostics: (count: number) => `全部 ${formatNumber(count)} 条`,
    unknown: '尚未收到操作结果。可重试同一请求，或放弃查询。已提交的操作仍可能完成，可在连接后查看插件状态。',
  },
  {
    loading: 'Reading the version to review…',
    retry: 'Retry',
    applied: 'This version is installed.',
    building: 'Building pages before confirmation…',
    buildReady: 'Pages built successfully.',
    buildTimedOut: 'Build timed out. Try again.',
    buildFailed: 'Page build failed',
    rebuild: 'Rebuild',
    allDiagnostics: (count: number) => plural(count, { one: 'All {n} diagnostic', other: 'All {n} diagnostics' }),
    unknown:
      'The result is unknown. Retry the same request or stop checking. The operation may still complete. Reconnect to check the plugin’s status.',
  },
)

type Request = { path: string; options: ApiOptions }
type Read = { id: string; round: number; detail?: PluginPackageDetail; error?: string }
type BuildState =
  | { key: string; kind: 'building' }
  | { key: string; kind: 'ok'; build: PluginBuild }
  | { key: string; kind: 'failed'; build?: PluginBuild; error?: string }

function appliedSummary(detail: PluginPackageDetail, kind: AppliedPluginChange['kind']): AppliedPluginChange {
  const manifest = detail.bundle.manifest
  const apps = manifest.apps ?? []
  const hasSettingsPage = apps.some(app => app.placement === 'settings')
  const standaloneApp = apps.find(app => isStandaloneApp(app))
  const needsConfiguration =
    hasSettingsPage
    || (manifest.settings?.length ?? 0) > 0
    || (manifest.services?.length ?? 0) > 0
    || (manifest.harnesses?.length ?? 0) > 0
    || (manifest.modelServices?.length ?? 0) > 0
  return {
    id: detail.id,
    name: detail.name,
    version: detail.version,
    kind,
    ...(needsConfiguration ? { needsConfiguration: true } : {}),
    ...(standaloneApp ? { openApp: { pluginId: detail.id, appId: standaloneApp.id, title: standaloneApp.title } } : {}),
  }
}

/**
 * The saved draft of one package, in the marketplace's dialog: where its code runs, every file with its source, and the
 * Host's review of that exact revision. When a format-2 package carries TS/TSX pages, the Host sandbox builder runs
 * automatically right here so installation finishes in one seamless dialog without redirecting to plugin settings.
 */
export function usePluginInstallReview({
  id,
  active,
  revisionHint,
  scope,
  sshScope,
  audience,
  nameHint,
  canPrefetchReview = true,
  pageBuilds,
  onApplied,
}: {
  id: string | undefined
  active: boolean
  scope: string
  sshScope?: string | undefined
  /** Optional cache audience key for 0 ms detail hits and invalidation on apply. */
  audience?: string | undefined
  /** The revision the package list or stage last reported: a different one reads the draft again. */
  revisionHint: string | undefined
  nameHint?: string | undefined
  /** Whether the apply review can start alongside the draft read before the manifest arrives. */
  canPrefetchReview?: boolean | undefined
  /** The Host builds pages (format 2): TS/TSX entries build automatically before apply. */
  pageBuilds: boolean
  onApplied: (applied: AppliedPluginChange) => void
}) {
  const api = useApi()
  const remoteComputer = useRemoteManagedComputerName()
  const mounted = useMounted()
  const key = JSON.stringify([scope, id])
  const writeSignal = useMarketWriteScope(key, active)
  const [read, setRead] = useState<Read | null>(null)
  const [readAgain, setReadAgain] = useState(0)
  const [buildState, setBuildState] = useState<BuildState | null>(null)
  const [buildRetry, setBuildRetry] = useState(0)
  const [showAllDiagnostics, setShowAllDiagnostics] = useState(false)
  // Each outcome belongs to one package: another package starts clean.
  const [sent, setSent] = useState<{ key: string; request: Request; shown: AppliedPluginChange } | null>(null)
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const cachedDetail =
    active && audience && id !== undefined && revisionHint !== undefined && readAgain === 0
      ? peekPluginDetail(audience, id, revisionHint)
      : undefined
  const currentDetail = read && read.id === id && read.round === readAgain ? read.detail : cachedDetail
  const alreadyRead =
    active && id !== undefined && currentDetail !== undefined && revisionHint !== undefined && currentDetail.revision === revisionHint

  useEffect(() => {
    if (!active || id === undefined) {
      setRead(null)
      setFailure(null)
      return undefined
    }
    if (alreadyRead) return undefined
    setRead(previous => (previous?.id === id && previous.detail ? previous : null))
    const abort = new AbortController()
    void api<{ package: PluginPackageDetail }>('plugin-packages/' + encodeURIComponent(id), { signal: abort.signal }).then(
      value => {
        if (!abort.signal.aborted) {
          if (audience) seedPluginDetail(audience, value.package)
          setRead({ id, round: readAgain, detail: value.package })
        }
      },
      cause => {
        if (!abort.signal.aborted) setRead({ id, round: readAgain, error: inlineError(cause) })
      },
    )
    return () => abort.abort()
  }, [api, active, alreadyRead, audience, id, revisionHint, readAgain])

  const pending = sent?.key === key ? sent : null
  const error = failure && failure.id === id ? failure.message : ''
  const detail = (read && read.id === id ? read.detail : undefined) ?? cachedDetail
  const readError = read && read.id === id ? read.error : undefined
  const pageBuild = pageBuilds && needsPageBuild(detail?.bundle.manifest)
  const applied = detail !== undefined && detail.revision === detail.appliedRevision
  const buildKey = detail ? `${scope}:${detail.id}:${detail.revision}` : ''
  const prebuiltOk = pageBuild && detail !== undefined && detail.build?.revision === detail.revision && detail.build.status === 'ok'
  const currentBuild = buildState && buildState.key === buildKey ? buildState : null

  // Automatically compile TS/TSX page entries inside the Host sandbox so the user can confirm right here.
  useEffect(() => {
    if (!active || !detail || !pageBuild || applied || prebuiltOk) return undefined
    if (currentBuild?.kind === 'ok') return undefined
    const abort = new AbortController()
    setShowAllDiagnostics(false)
    setBuildState({ key: buildKey, kind: 'building' })
    void api<{ build: PluginBuild }>(`plugin-packages/${encodeURIComponent(detail.id)}/build`, {
      method: 'POST',
      timeoutMs: 90_000,
      signal: abort.signal,
      body: { requestId: newRequestId(), revision: detail.revision },
    }).then(
      value => {
        if (abort.signal.aborted) return
        if (value.build.status === 'ok') {
          setBuildState({ key: buildKey, kind: 'ok', build: value.build })
        } else {
          setBuildState({ key: buildKey, kind: 'failed', build: value.build })
        }
      },
      cause => {
        if (!abort.signal.aborted) setBuildState({ key: buildKey, kind: 'failed', error: inlineError(cause) })
      },
    )
    return () => abort.abort()
  }, [api, active, applied, buildKey, buildRetry, detail?.id, detail?.revision, pageBuild, prebuiltOk])

  const target: PluginMutationTarget | null = detail
    ? !applied
      ? { id: detail.id, name: detail.name, operation: 'apply', revision: detail.revision }
      : null
    : id !== undefined && revisionHint !== undefined && !readError && canPrefetchReview
      ? { id, name: nameHint ?? id, operation: 'apply', revision: revisionHint }
      : null
  const mutation = usePluginMutationReview(active ? target : null)

  const building = pageBuild && !applied && !prebuiltOk && (currentBuild === null || currentBuild.kind === 'building')
  const buildFailed = pageBuild && !applied && !prebuiltOk && currentBuild?.kind === 'failed'
  const buildReady = !pageBuild || prebuiltOk || currentBuild?.kind === 'ok'

  const send = async (packageId: string, request: Request, shown: AppliedPluginChange) => {
    const signal = writeSignal()
    if (!signal || busy) return
    setBusy(true)
    setFailure(null)
    setSent({ key, request, shown })
    try {
      const scopedApi = <T,>(path: string, options?: ApiOptions) => marketRequest<T>(api, signal, path, options)
      await withMutationReceipt(sshScope, request, pending?.request === request, () =>
        withConfirmation(confirmation => scopedApi(request.path, { ...request.options, ...(confirmation ? { confirmation } : {}) }), {
          signal,
          api: scopedApi,
        }),
      )
      invalidatePluginCache(audience, packageId)
      if (mounted.current) {
        setSent(null)
        onApplied(shown)
      }
    } catch (cause) {
      if (mounted.current && !signal.aborted) {
        if (!receiptUnsettled(cause, pending?.request === request)) {
          setSent(null)
          // A confirmation that did not pass, or could not start, says nothing about the revision: the review stays.
          if (!(cause instanceof ConfirmationError)) {
            // The Host refused this revision as reviewed: show what it holds now.
            invalidatePluginCache(audience, packageId)
            setReadAgain(count => count + 1)
            mutation.retry()
          }
        }
        setFailure({ id: packageId, message: inlineError(cause) })
      }
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const change = mutation.review ? reviewedPluginChange(mutation.review) : detail && pendingPluginChange(detail)
  const ready = target !== null && mutation.review !== null && currentDetail !== undefined && buildReady
  const apply = () => {
    if (pending && id) {
      void send(id, pending.request, pending.shown)
      return
    }
    if (!ready || !target || !detail || !mutation.review || !change) return
    void send(detail.id, reviewedPluginMutation(target, mutation.review), appliedSummary(detail, change.kind))
  }

  const diagnostics: readonly PluginBuildDiagnostic[] = currentBuild?.kind === 'failed' ? (currentBuild.build?.diagnostics ?? []) : []
  const buildNotice =
    !applied && pageBuild ? (
      building ? (
        <div className="plugin-review-build-status" role="status">
          <Loading label={COPY.building} />
        </div>
      ) : buildFailed ? (
        <InlineNotice
          tone="error"
          title={currentBuild?.build?.status === 'timeout' ? COPY.buildTimedOut : COPY.buildFailed}
          action={
            <Button size="sm" onClick={() => setBuildRetry(count => count + 1)}>
              {COPY.rebuild}
            </Button>
          }>
          {currentBuild?.error}
          {diagnostics.length > 0 && (
            <>
              <pre className="new-app-diagnostics">
                {(showAllDiagnostics ? diagnostics : diagnostics.slice(0, 5)).map(diagnosticLine).join('\n')}
              </pre>
              {diagnostics.length > 5 && !showAllDiagnostics && (
                <Button variant="ghost" size="xs" onClick={() => setShowAllDiagnostics(true)}>
                  {COPY.allDiagnostics(diagnostics.length)}
                </Button>
              )}
            </>
          )}
        </InlineNotice>
      ) : (
        <div className="plugin-review-build-status" role="status">
          <Icon icon={CheckGlyph} size={14} />
          <span>{COPY.buildReady}</span>
        </div>
      )
    ) : null

  const feedback = (
    <PluginWriteFeedback
      busy={busy}
      failure={error}
      uncertain={pending !== null}
      unknownMessage={COPY.unknown}
      replacesInstalled={!!mutation.review?.baseAppliedRevision}
    />
  )
  const body: ReactNode = (
    <div className="plugin-install-review">
      {readError ? (
        <InlineNotice tone="error" action={<Button onClick={() => setReadAgain(count => count + 1)}>{COPY.retry}</Button>}>
          {readError}
        </InlineNotice>
      ) : !detail ? (
        <Loading label={COPY.loading} />
      ) : (
        <>
          <PluginReachGroup reach={packageReach(detail.bundle.manifest, detail, remoteComputer)} />
          {buildNotice}
          {applied ? (
            <p className="settings-caption">{COPY.applied}</p>
          ) : (
            <PluginMutationReviewBody
              submitting={!busy && pending !== null}
              review={mutation.review}
              fallback={isPluginPackageReview(detail.review, detail.revision) ? detail.review : undefined}
              error={mutation.error}
              onRetry={mutation.retry}
            />
          )}
          <PluginFileDisclosure key={detail.revision} bundle={detail.bundle} />
        </>
      )}
    </div>
  )

  return {
    body,
    feedback,
    loaded: detail !== undefined || readError !== undefined,
    name: detail?.name,
    version: detail?.version,
    /** Whether a TS/TSX page is still compiling in the sandbox builder. */
    building,
    /** Whether the sandbox build failed or timed out for this revision. */
    buildFailed,
    applied,
    /** Apply has the Host's review and any required build of the revision shown, or an unknown result to send again. */
    ready: ready || pending !== null,
    confirmLabel: change?.confirm,
    retrying: pending !== null && !busy,
    busy,
    locked: busy || pending !== null,
    dismissPending: () => {
      if (pending && !busy) setSent(null)
    },
    apply,
  }
}
