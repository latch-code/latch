import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { AppSnapshot, AppSummary } from '@latch-code/protocol'
import { Button, EmptyState, ErrorState, Loading } from '@latch-code/ui'
import { useApi } from '../core/hostScope.tsx'
import { useIsRemoteManaged } from '../settings/pluginAssets.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { AppFrame, type FrameOutcome } from './AppFrame.tsx'
import { appRef, openStep, settingsFrameHeight } from './model.ts'
import { useSecureCover } from './secureCover.ts'
import { usePluginHostInfo } from './usePluginPageLifecycle.ts'

/** Last measured frame height per settings page in this tab, so reopening avoids a vertical jump. */
const rememberedHeights = new Map<string, number>()

const NOOP = () => {}

const COPY = defineCopy(
  {
    opening: '正在打开…',
    failed: '页面没有打开',
    reload: '重新加载',
    unbuilt: '页面还没有构建',
    migration: '数据需要更新',
  },
  {
    opening: 'Opening…',
    failed: 'The page didn’t open',
    reload: 'Reload',
    unbuilt: 'The page isn’t built yet',
    migration: 'Data needs an update',
  },
)

/**
 * A plugin's own settings page (`placement: 'settings'`) at the top of its detail in 设置 › 插件: the same opaque frame
 * and bridge as under 「应用」, seamlessly integrated without an extra outer frame border, sized to the page's reported
 * height (within `settingsFrameHeight`'s bounds; beyond them the page scrolls inside), or at its remembered / default
 * height until drawn. The settings dialog around it is its focus boundary; any other dialog, secure surface or toast
 * over it makes the frame inert.
 */
export const PluginSettingsPage = memo(function PluginSettingsPage({
  page,
  snapshot,
  access,
  canEdit = false,
  onOpenSession,
}: {
  page: AppSummary
  snapshot: AppSnapshot
  access: DeviceAccess
  canEdit?: boolean
  onOpenSession?: ((id: string) => void) | undefined
}) {
  useLocale()
  const surface = useRef<HTMLDivElement>(null)
  const covered = useSecureCover(surface)
  const sshSettings = useIsRemoteManaged() && canEdit && page.placement === 'settings'
  const local = access.local || sshSettings
  const info = usePluginHostInfo(snapshot, true, access.scopes.has('run'), { local })
  const [attempt, setAttempt] = useState(0)
  const failures = useRef(0)
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const [reported, setReported] = useState<number | undefined>(undefined)
  const ref = useApi().scope + appRef(page)
  const version = `${page.revision}:${page.bundleHash ?? ''}:${page.status}`
  const onOpenSessionRef = useRef(onOpenSession)
  onOpenSessionRef.current = onOpenSession
  const handleOpenSession = useCallback((id: string) => {
    onOpenSessionRef.current?.(id)
  }, [])
  const handleHeight = useCallback(
    (px: number) => {
      const bounded = settingsFrameHeight(px)
      if (bounded !== undefined) {
        rememberedHeights.set(ref, bounded)
        // Apply immediately when visible so frame resize lands without waiting an extra React commit frame.
        if (phaseRef.current === 'ready' && surface.current) surface.current.style.height = `${bounded}px`
      }
      setReported(px)
    },
    [ref],
  )
  useEffect(() => {
    failures.current = 0
    setPhase('loading')
    setReported(undefined)
  }, [version])
  useEffect(() => () => clearTimeout(retry.current), [])

  const reload = useCallback(() => {
    clearTimeout(retry.current)
    failures.current = 0
    setPhase('loading')
    setReported(undefined)
    setAttempt(value => value + 1)
  }, [])
  const outcome = useCallback((result: FrameOutcome) => {
    if (result.kind === 'ready') {
      setPhase('ready')
      return
    }
    if (result.kind !== 'failed') return
    const step = openStep(failures.current, 'failed')
    failures.current = step.failures
    if (step.next === 'give-up') setPhase('failed')
    else {
      setPhase('loading')
      setReported(undefined)
      retry.current = setTimeout(() => setAttempt(value => value + 1), 600)
    }
  }, [])

  let body
  if (!page.bundleHash) body = <EmptyState title={COPY.unbuilt} />
  // Migrating the plugin's data runs from its page under 「应用」 or another page of it; here only the state is said.
  else if (page.status !== 'ready') body = <EmptyState title={COPY.migration} />
  else if (phase === 'failed')
    body = (
      <ErrorState
        title={COPY.failed}
        actions={
          <Button variant="primary" onClick={reload}>
            {COPY.reload}
          </Button>
        }
      />
    )
  else
    body = (
      <>
        {phase !== 'ready' && <Loading variant="page" label={COPY.opening} />}
        <AppFrame
          key={`${version}:${attempt}`}
          page={{ ...page, bundleHash: page.bundleHash }}
          snapshot={snapshot}
          online
          info={info}
          covered={covered}
          onOutcome={outcome}
          onOpenSession={handleOpenSession}
          onShortcut={NOOP}
          onEscape={NOOP}
          onHeight={handleHeight}
          local={local}
          sshSettings={sshSettings}
          terminals={snapshot.catalog?.features?.terminal === true}
        />
      </>
    )
  // Sized to the page once drawn; hold any previously measured height until the new height arrives to avoid layout jump.
  const measuredHeight = phase === 'ready' ? settingsFrameHeight(reported) : undefined
  const height = measuredHeight ?? (phase !== 'failed' ? rememberedHeights.get(ref) : undefined)
  return (
    <div
      ref={surface}
      className="plugin-settings-page"
      data-phase={phase}
      data-sized={measuredHeight === undefined ? undefined : ''}
      data-covered={covered ? '' : undefined}
      style={height === undefined ? undefined : { height: `${height}px` }}>
      {body}
    </div>
  )
})
