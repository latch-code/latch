import { useEffect, useRef, useState } from 'react'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import type {
  AppSnapshot,
  AppSummary,
  PluginBuild,
  PluginBuildDiagnostic,
  PluginPackageDetail,
  PluginPackageSummary,
} from '@latch-code/protocol'
import { Button, Hint, Icon, InlineNotice, Switch, CheckGlyph, RefreshGlyph } from '@latch-code/ui'
import { inlineError, isUncertain, newRequestId, type ApiOptions } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { PLUGIN_REACH_COPY } from '../core/securityCopy.ts'
import { withConfirmation } from '../core/confirmations.ts'
import { handDraft } from '../core/draftHandoff.ts'
import { AppFrame, hostInfo } from '../plugin-pages/AppFrame.tsx'
import { isStandaloneApp } from '../plugin-pages/model.ts'
import { useSecureCover } from '../plugin-pages/secureCover.ts'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { useMounted } from '../hooks/useMounted.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { pendingPluginChange } from './pluginAssets.ts'

const COPY = defineCopy(
  {
    draft: '准备文件',
    build: '构建',
    preview: '预览',
    apply: '确认',
    newApp: '应用页面',
    settingsApp: '插件设置页',
    inDevelopment: '开发中',
    progress: '进度',
    sourceSession: '来自会话',
    deletedSession: '已删除的会话',
    refreshSession: '从会话更新',
    buildTimedOut: '构建超时',
    buildFailed: '构建没通过',
    noCredentials: '无凭据',
    previewScope: '预览不连接 Latch、不读密钥、不开会话；数据只在这一页里。',
    sample: '样例预览',
    previousSample: '上次构建成功的样例预览',
    previewNoSessions: '预览里不会开会话',
    previewNoPlugin: '预览不调用本机插件或服务，安装后即可使用',
    applied: '已安装',
    open: '打开',
    retrySame: '重试同一请求',
    unknown: '结果尚未确认。',
    builtInBuilder: '用 Latch 自带的工具构建',
    buildScope: '构建只读导入时的快照，不运行草稿里的代码。',
    approveOnMac: '页面权限',
    approveScope: '首次安装或增加页面权限时，需要在这台 Mac 上确认。安装后可从侧栏打开。',
    discard: '丢弃',
    returnToAgent: '交回 Agent',
    rebuild: '重新构建',
    appId: (id: string) => `应用页面 ${id}`,
    allDiagnostics: (count: number) => `全部 ${formatNumber(count)} 条`,
    previewFailed: (message: string) => `预览没有打开：${message}`,
  },
  {
    draft: 'Prepare files',
    build: 'Build',
    preview: 'Preview',
    apply: 'Confirm',
    newApp: 'App page',
    settingsApp: 'Plugin settings page',
    inDevelopment: 'In development',
    progress: 'Progress',
    sourceSession: 'From session',
    deletedSession: 'Deleted session',
    refreshSession: 'Refresh from session',
    buildTimedOut: 'Build timed out',
    buildFailed: 'Build failed',
    noCredentials: 'No credentials',
    previewScope: 'The preview stays on this page. It cannot connect to Latch, read secrets or start sessions.',
    sample: 'Sample preview',
    previousSample: 'Sample preview from the last successful build',
    previewNoSessions: 'The preview cannot start sessions',
    previewNoPlugin: 'The preview does not call local plugin methods or services. Install to use them.',
    applied: 'Installed',
    open: 'Open',
    retrySame: 'Retry same request',
    unknown: 'Result unknown.',
    builtInBuilder: 'Build with Latch tools',
    buildScope: 'The builder reads the imported snapshot. Draft code does not run during the build.',
    approveOnMac: 'Page permissions',
    approveScope: 'Installing a page or adding permissions requires confirmation on this Mac. Open the installed page from the sidebar.',
    discard: 'Discard',
    returnToAgent: 'Hand back to Agent',
    rebuild: 'Rebuild',
    appId: (id: string) => `App page ${id}`,
    allDiagnostics: (count: number) => plural(count, { one: 'All {n} diagnostic', other: 'All {n} diagnostics' }),
    previewFailed: (message: string) => `Couldn’t open the preview. ${message}`,
  },
)

export type AppPhase = 'draft' | 'building' | 'build-failed' | 'preview' | 'confirm' | 'applied'
const PHASES = ['draft', 'build', 'preview', 'apply'] as const
const AT: Record<AppPhase, number> = { draft: 0, building: 1, 'build-failed': 1, preview: 2, confirm: 3, applied: 4 }

/** Which step of the installation the imported page has reached. */
export function appPhase(record: PluginPackageSummary, busy: 'build' | 'apply' | null): AppPhase {
  if (busy === 'apply') return 'confirm'
  if (busy === 'build') return 'building'
  if (record.state === 'applied') return 'applied'
  if (!record.build) return 'draft'
  return record.build.status === 'ok' ? 'preview' : 'build-failed'
}

/** Each step's mark: done, now, failed, or waiting for this Mac. */
export function phaseMarks(phase: AppPhase): Array<'done' | 'now' | 'fail' | 'wait' | ''> {
  const at = AT[phase]
  return PHASES.map((_, index) => {
    if (phase === 'build-failed' && index === 1) return 'fail'
    if (phase === 'confirm' && index === 3) return 'wait'
    return index < at ? 'done' : index === at ? 'now' : ''
  })
}

/** A diagnostic as one line: `file:line:col  message`. */
export const diagnosticLine = (item: PluginBuildDiagnostic) =>
  `${item.file ? `${item.file}${item.line ? `:${item.line}:${item.column ?? 1}` : ''}  ` : ''}${item.message}`

/** What 交回 Agent puts in the source session's draft; it is never sent from here. */
export function handBackText(diagnostics: readonly PluginBuildDiagnostic[]): string {
  const lines = diagnostics.slice(0, 30).map(diagnosticLine)
  return `Latch 构建 latch-app/ 没通过（${diagnostics.length} 条）。请按下面的诊断修改，只改 latch-app/ 里的文件：\n\n\`\`\`\n${lines.join('\n')}${diagnostics.length > lines.length ? `\n…另有 ${diagnostics.length - lines.length} 条` : ''}\n\`\`\``
}

const route = (id: string) => 'plugin-packages/' + encodeURIComponent(id)

interface Pending {
  kind: 'build' | 'dev' | 'import' | 'discard'
  path: string
  options: ApiOptions
}

/**
 * One draft imported from a session: its four steps, the build's diagnostics, the preview (same frame and bundle, no
 * credentials) and 应用. Every write keeps its request ID; an unknown result is retried with the same request.
 */
export function AppDraftCard({
  record,
  snapshot,
  sshComputer,
  onChanged,
  onReview,
  applying,
  reviewLocked,
  onOpenSession,
  onOpenApp,
}: {
  record: PluginPackageSummary
  snapshot: AppSnapshot
  sshComputer: string | undefined
  onChanged: () => void
  onReview: () => void
  applying: boolean
  reviewLocked: boolean
  onOpenSession?: (id: string) => void
  onOpenApp?: (target: { pluginId: string; appId: string }) => void
}) {
  const api = useApi()
  const [busy, setBusy] = useState<Pending['kind'] | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<PluginPackageDetail | null>(null)
  const [diagnostics, setDiagnostics] = useState<{ revision: string; items: PluginBuildDiagnostic[] } | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [notice, setNotice] = useState('')
  const previewSurface = useRef<HTMLDivElement>(null)
  const covered = useSecureCover(previewSurface)
  const theme = useShellTheme()
  const alive = useMounted()
  // The manifest (page titles, preview samples) of the draft revision.
  useEffect(() => {
    let live = true
    void api<{ package: PluginPackageDetail }>(route(record.id)).then(
      value => {
        if (live) setDetail(value.package)
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [api, record.id, record.revision])
  const build = record.build
  // A failed build's own lines, for the card and 交回 Agent.
  useEffect(() => {
    if (!build || build.diagnostics === 0) {
      setDiagnostics(null)
      return undefined
    }
    let live = true
    void api<{ build: PluginBuild }>(`${route(record.id)}/build?revision=${build.revision}`).then(
      value => {
        if (live) setDiagnostics({ revision: value.build.revision, items: value.build.diagnostics })
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [api, record.id, build?.id])

  const perform = async (change: Pending) => {
    if (busy || (pending && pending !== change)) return
    setBusy(change.kind)
    setPending(change)
    setError('')
    try {
      await withConfirmation(confirmation => api(change.path, { ...change.options, ...(confirmation ? { confirmation } : {}) }))
      if (alive.current) setPending(null)
      onChanged()
    } catch (cause) {
      if (alive.current) {
        if (!isUncertain(cause)) setPending(null)
        setError(inlineError(cause))
      }
    } finally {
      if (alive.current) setBusy(null)
    }
  }
  const phase = appPhase(record, applying ? 'apply' : busy === 'build' ? 'build' : null)
  const locked = busy !== null || pending !== null || reviewLocked
  const marks = phaseMarks(phase)
  const source = record.source
  const sessionTitle = source ? snapshot.tasks.find(task => task.id === source.sessionId)?.title : undefined
  const manifest = detail?.revision === record.revision ? detail.bundle.manifest : undefined
  const app = manifest?.apps?.find(item => item.placement !== 'settings') ?? manifest?.apps?.[0]
  const settingsOnly = Boolean(manifest?.apps?.length) && manifest!.apps!.every(item => item.placement === 'settings')
  const preview = record.preview?.modules.find(module => module.appId === (app?.id ?? record.preview?.modules[0]?.appId))
  const failed = phase === 'build-failed'
  const lines = diagnostics?.revision === build?.revision ? (diagnostics?.items ?? []) : []
  const reimport = () => {
    if (!source || sshComputer) return
    void perform({
      kind: 'import',
      path: 'plugin-packages/import',
      options: { method: 'POST', body: { requestId: newRequestId(), sessionId: source.sessionId } },
    })
  }
  const applied = record.appliedRevision !== undefined
  const pagePreview =
    preview && app
      ? ({
          pluginId: record.id,
          appId: preview.appId,
          title: app.title,
          pluginName: record.name,
          version: record.version,
          revision: record.preview!.revision,
          capabilities: app.capabilities,
          dataVersion: app.dataVersion,
          status: 'ready',
          bundleHash: preview.bundleHash,
        } satisfies AppSummary & { bundleHash: string })
      : undefined

  return (
    <section className="new-app-card" aria-label={COPY.appId(record.id)} data-phase={phase}>
      <header className="new-app-head">
        <h3>{settingsOnly ? COPY.settingsApp : COPY.newApp}</h3>
        <span className="new-app-id">{record.id}</span>
        <span className="new-app-spacer" />
        {source && !sshComputer && <span className="new-app-dev">{COPY.inDevelopment}</span>}
        {source && !sshComputer && (
          <Switch
            label={COPY.inDevelopment}
            checked={source.dev}
            disabled={locked}
            onCheckedChange={dev => {
              void perform({
                kind: 'dev',
                path: `${route(record.id)}/dev`,
                options: { method: 'POST', body: { requestId: newRequestId(), dev } },
              })
            }}
          />
        )}
      </header>
      <ol className="new-app-phases" aria-label={COPY.progress}>
        {PHASES.map((step, index) => (
          <li
            key={step}
            data-s={marks[index] || undefined}
            aria-current={marks[index] === 'now' || marks[index] === 'wait' ? 'step' : undefined}>
            <i aria-hidden="true" />
            <span>{COPY[step]}</span>
          </li>
        ))}
      </ol>
      {source && (
        <div className="new-app-source">
          <Icon icon={AgentsGlyph} size={14} />
          <span>{COPY.sourceSession}</span>
          {onOpenSession && sessionTitle ? (
            <Button variant="ghost" size="xs" onClick={() => onOpenSession(source.sessionId)}>
              {sessionTitle.length > 32 ? `${sessionTitle.slice(0, 31)}…` : sessionTitle}
            </Button>
          ) : (
            <span>{sessionTitle ?? COPY.deletedSession}</span>
          )}
          {!sshComputer && sessionTitle && (
            <Button variant="ghost" size="xs" icon={RefreshGlyph} disabled={locked} onClick={reimport}>
              {COPY.refreshSession}
            </Button>
          )}
        </div>
      )}
      {(failed || (lines.length > 0 && phase !== 'applied')) && (
        <InlineNotice tone="error" title={build?.status === 'timeout' ? COPY.buildTimedOut : COPY.buildFailed} className="new-app-failure">
          {lines.length > 0 && (
            <pre className="new-app-diagnostics">{(showAll ? lines : lines.slice(0, 5)).map(diagnosticLine).join('\n')}</pre>
          )}
          {lines.length > 5 && !showAll && (
            <Button variant="ghost" size="xs" onClick={() => setShowAll(true)}>
              {COPY.allDiagnostics(lines.length)}
            </Button>
          )}
        </InlineNotice>
      )}
      {pagePreview && phase !== 'applied' && (
        <div className="new-app-preview">
          <div className="new-app-preview-label">
            <span className="new-app-tag">
              {failed || record.preview?.revision !== record.revision ? COPY.previousSample : COPY.sample}
            </span>
            <Hint label={COPY.noCredentials}>{COPY.previewScope}</Hint>
          </div>
          <div ref={previewSurface} className="new-app-preview-frame">
            <AppFrame
              key={`${pagePreview.revision}:${pagePreview.bundleHash}`}
              page={pagePreview}
              snapshot={snapshot}
              online
              info={hostInfo(theme, true, false, { preview: true })}
              covered={covered}
              onOutcome={outcome => {
                if (outcome.kind === 'failed') setNotice(COPY.previewFailed(outcome.message))
              }}
              onOpenSession={() => {}}
              onShortcut={() => {}}
              onEscape={() => {}}
              preview={{
                moduleUrl: `${route(record.id)}/builds/${pagePreview.bundleHash}.js`,
                ...(app?.preview?.tasks ? { tasks: app.preview.tasks } : {}),
                ...(manifest?.settings ? { settings: manifest.settings } : {}),
                onPreviewOnly: reason => setNotice(reason === 'plugin' ? COPY.previewNoPlugin : COPY.previewNoSessions),
              }}
            />
          </div>
          {notice && <p className="new-app-notice">{notice}</p>}
        </div>
      )}
      {phase === 'applied' && (
        <div className="new-app-applied">
          <Icon icon={CheckGlyph} size={16} />
          <strong>{COPY.applied}</strong>
          <span className="new-app-meta">{`· ${record.id} ${record.version}`}</span>
          <span className="new-app-spacer" />
          {app && isStandaloneApp(app) && onOpenApp && record.enabled && (
            <Button variant="ghost" onClick={() => onOpenApp({ pluginId: record.id, appId: app.id })}>
              {COPY.open}
            </Button>
          )}
        </div>
      )}

      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {pending && !busy && (
        <InlineNotice tone="warn" action={<Button onClick={() => void perform(pending)}>{COPY.retrySame}</Button>}>
          {COPY.unknown}
        </InlineNotice>
      )}
      {phase !== 'applied' && phase !== 'confirm' && (
        <footer className="new-app-foot">
          {phase === 'building' && <Hint label={COPY.builtInBuilder}>{COPY.buildScope}</Hint>}
          {phase === 'preview' && (
            <Hint label={COPY.approveOnMac}>{sshComputer ? PLUGIN_REACH_COPY.confirmSsh(sshComputer) : COPY.approveScope}</Hint>
          )}
          <span className="new-app-spacer" />
          {!applied && (phase === 'draft' || failed) && (
            <Button
              variant="ghost"
              disabled={locked}
              onClick={() => {
                void perform({
                  kind: 'discard',
                  path: route(record.id),
                  options: { method: 'DELETE', body: { requestId: newRequestId(), baseRevision: record.revision } },
                })
              }}>
              {COPY.discard}
            </Button>
          )}
          {failed && !sshComputer && source && sessionTitle && onOpenSession && lines.length > 0 ? (
            <Button
              variant="primary"
              disabled={locked}
              onClick={() => {
                handDraft(source.sessionId, handBackText(lines))
                onOpenSession(source.sessionId)
              }}>
              {COPY.returnToAgent}
            </Button>
          ) : phase === 'preview' ? (
            <Button variant="primary" disabled={locked} onClick={onReview}>
              {pendingPluginChange(record)?.review ?? COPY.apply}
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={phase === 'building'}
              disabled={locked}
              onClick={() => {
                void perform({
                  kind: 'build',
                  path: `${route(record.id)}/build`,
                  options: { method: 'POST', timeoutMs: 90_000, body: { requestId: newRequestId(), revision: record.revision } },
                })
              }}>
              {failed ? COPY.rebuild : COPY.build}
            </Button>
          )}
        </footer>
      )}
    </section>
  )
}
