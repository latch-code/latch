import '../styles/lazy/apps.css'
import { memo, useRef, useState } from 'react'
import type { AppSnapshot, AppSummary } from '@latch-code/protocol'
import { Button, EmptyState, ErrorState, InlineNotice, Loading } from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { DiagnosticsDialog } from './AppsPage.tsx'
import { AppFrame } from './AppFrame.tsx'
import { useSecureCover } from './secureCover.ts'
import { usePluginHostInfo, usePluginPageLifecycle } from './usePluginPageLifecycle.ts'

const COPY = defineCopy(
  {
    opening: '正在打开页面…',
    failed: '页面没有打开',
    reload: '重新加载',
    diagnostics: '查看诊断',
    disabled: '插件已停用',
    unbuilt: '页面还没有构建',
    migrating: '正在更新数据…',
    migrationNeeded: '数据需要更新',
    viewOnly: '这台设备只能查看',
    migrationFailed: '数据更新没成功',
    newerData: '数据比这个版本新',
    usingOld: '新版本没有打开，正在显示上一个版本',
  },
  {
    opening: 'Opening page…',
    failed: 'The page didn’t open',
    reload: 'Reload',
    diagnostics: 'View diagnostics',
    disabled: 'Plugin disabled',
    unbuilt: 'The page isn’t built yet',
    migrating: 'Updating data…',
    migrationNeeded: 'Data needs an update',
    viewOnly: 'This device is read only',
    migrationFailed: 'Data update failed',
    newerData: 'This page’s data is newer',
    usingOld: 'The new version couldn’t open. Showing the previous version.',
  },
)

/**
 * A format-2 isolated plugin page (`placement: 'panel'`) mounted inside the session right-hand sidebar: the exact same
 * opaque frame, bridge and capabilities as under 「应用」, filling the panel height cleanly.
 */
export const PluginPanelPage = memo(function PluginPanelPage({
  page,
  snapshot,
  online,
  shown,
  access,
  onOpenSession,
  onShortcut,
  onEscape,
  onRefresh,
}: {
  page: AppSummary
  snapshot: AppSnapshot
  online: boolean
  /** False while another sidebar tab is selected: keeps the frame inert and out of focus without losing state. */
  shown: boolean
  access: DeviceAccess
  onOpenSession: (sessionId: string) => void
  onShortcut: (init: KeyboardEventInit) => void
  onEscape: () => void
  onRefresh: () => Promise<void>
}) {
  useLocale()
  const surface = useRef<HTMLDivElement>(null)
  const covered = useSecureCover(surface) || !shown
  const canRun = access.scopes.has('run')
  const [diagnostics, setDiagnostics] = useState(false)
  const info = usePluginHostInfo(snapshot, online, canRun, { local: access.local })
  const { attempt, phase, lease, fallback, version, reload, outcome } = usePluginPageLifecycle({
    page,
    online,
    canRun,
    onRefresh,
  })

  let body
  if (page.status === 'disabled') body = <EmptyState title={COPY.disabled} />
  else if (page.status === 'migrating') body = <Loading variant="page" label={COPY.migrating} />
  else if (page.status === 'data-newer') body = <ErrorState title={COPY.newerData} />
  else if (!page.bundleHash) body = <EmptyState title={COPY.unbuilt} />
  else if (page.status === 'needs-migration' && !canRun) body = <EmptyState title={COPY.migrationNeeded} description={COPY.viewOnly} />
  else if (phase === 'migration-failed')
    body = (
      <ErrorState
        title={COPY.migrationFailed}
        actions={
          <Button variant="outline" onClick={() => setDiagnostics(true)}>
            {COPY.diagnostics}
          </Button>
        }
      />
    )
  else if (phase === 'failed')
    body = (
      <ErrorState
        title={COPY.failed}
        actions={
          <>
            <Button variant="primary" onClick={reload}>
              {COPY.reload}
            </Button>
            <Button variant="outline" onClick={() => setDiagnostics(true)}>
              {COPY.diagnostics}
            </Button>
          </>
        }
      />
    )
  else if (page.status === 'needs-migration')
    body = (
      <>
        <Loading variant="page" label={COPY.migrating} />
        {lease && (
          <AppFrame
            key={`migrate:${attempt}`}
            page={{ ...page, bundleHash: page.bundleHash }}
            snapshot={snapshot}
            online={online}
            info={info}
            covered={covered}
            migration={lease}
            onOutcome={outcome}
            onOpenSession={onOpenSession}
            onShortcut={onShortcut}
            onEscape={onEscape}
            local={access.local}
            terminals={snapshot.catalog?.features?.terminal === true}
          />
        )}
      </>
    )
  else
    body = (
      <>
        {phase !== 'ready' && <Loading variant="page" label={COPY.opening} />}
        <AppFrame
          key={`${version}:${attempt}`}
          page={{ ...page, bundleHash: page.bundleHash, ...(fallback ?? {}) }}
          snapshot={snapshot}
          online={online}
          info={info}
          covered={covered}
          onOutcome={outcome}
          onOpenSession={onOpenSession}
          onShortcut={onShortcut}
          onEscape={onEscape}
          local={access.local}
          terminals={snapshot.catalog?.features?.terminal === true}
        />
      </>
    )

  return (
    <div ref={surface} className="plugin-panel-page" data-phase={phase} data-covered={covered ? '' : undefined}>
      {fallback && (
        <InlineNotice
          tone="warn"
          className="plugin-panel-page-notice"
          action={
            <Button variant="ghost" size="xs" onClick={reload}>
              {COPY.reload}
            </Button>
          }>
          {COPY.usingOld}
        </InlineNotice>
      )}
      <div className="plugin-panel-page-body">{body}</div>
      {diagnostics && <DiagnosticsDialog page={page} onClose={() => setDiagnostics(false)} />}
    </div>
  )
})
