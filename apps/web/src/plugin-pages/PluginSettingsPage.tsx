import '../styles/lazy/apps.css'
import { useEffect, useRef, useState } from 'react'
import type { AppSnapshot, AppSummary } from '@latch-code/protocol'
import { Button, EmptyState, ErrorState, Loading } from '@latch-code/ui'
import type { DeviceAccess } from '../core/permissions.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { AppFrame, hostInfo, type FrameOutcome } from './AppFrame.tsx'
import { openStep, settingsFrameHeight } from './model.ts'
import { useSecureCover } from './secureCover.ts'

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
 * and bridge as under 「应用」, as tall as the page reports (within `settingsFrameHeight`'s bounds; beyond them the page
 * scrolls inside), or at a fixed height for a page that reports nothing. The settings dialog around it is its focus
 * boundary; any other dialog, secure surface or toast over it makes the frame inert.
 */
export function PluginSettingsPage({
  page,
  snapshot,
  access,
  onOpenSession,
}: {
  page: AppSummary
  snapshot: AppSnapshot
  access: DeviceAccess
  onOpenSession?: ((id: string) => void) | undefined
}) {
  useLocale()
  const surface = useRef<HTMLDivElement>(null)
  const covered = useSecureCover(surface)
  const theme = useShellTheme()
  const [attempt, setAttempt] = useState(0)
  const failures = useRef(0)
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [reported, setReported] = useState<number | undefined>(undefined)
  const version = `${page.revision}:${page.bundleHash ?? ''}:${page.status}`
  useEffect(() => {
    failures.current = 0
    setPhase('loading')
    setReported(undefined)
  }, [version])
  useEffect(() => () => clearTimeout(retry.current), [])

  const reload = () => {
    clearTimeout(retry.current)
    failures.current = 0
    setPhase('loading')
    setReported(undefined)
    setAttempt(value => value + 1)
  }
  const outcome = (result: FrameOutcome) => {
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
  }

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
          info={hostInfo(theme, true, access.scopes.has('run'), {
            local: access.local,
            harnesses: (snapshot.catalog?.harnesses ?? []).map(harness => ({ id: harness.id, name: harness.capabilities.display.label })),
          })}
          covered={covered}
          onOutcome={outcome}
          onOpenSession={id => onOpenSession?.(id)}
          onShortcut={() => {}}
          onEscape={() => {}}
          onHeight={setReported}
          local={access.local}
          terminals={snapshot.catalog?.features?.terminal === true}
        />
      </>
    )
  // Sized to the page only once it is drawn; until then, and for a page that reports nothing, the fixed height.
  const height = phase === 'ready' ? settingsFrameHeight(reported) : undefined
  return (
    <div
      ref={surface}
      className="plugin-settings-page"
      data-phase={phase}
      data-sized={height === undefined ? undefined : ''}
      data-covered={covered ? '' : undefined}
      style={height === undefined ? undefined : { height: `${height + 2}px` }}>
      {body}
    </div>
  )
}
