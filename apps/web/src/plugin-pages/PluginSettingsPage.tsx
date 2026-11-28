import { useEffect, useRef, useState } from 'react'
import type { AppSnapshot, AppSummary } from '@latch/protocol'
import { Button, EmptyState, ErrorState, Loading } from '@latch/ui'
import type { DeviceAccess } from '../core/permissions.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { AppFrame, hostInfo, type FrameOutcome } from './AppFrame.tsx'
import { openStep } from './model.ts'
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
 * and bridge as under 「应用」, at a fixed height with the page scrolling inside. The settings dialog around it is its
 * focus boundary; any other dialog, secure surface or toast over it makes the frame inert.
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
  const version = `${page.revision}:${page.bundleHash ?? ''}:${page.status}`
  useEffect(() => {
    failures.current = 0
    setPhase('loading')
  }, [version])
  useEffect(() => () => clearTimeout(retry.current), [])

  const reload = () => {
    clearTimeout(retry.current)
    failures.current = 0
    setPhase('loading')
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
            harnesses: (snapshot.catalog?.harnesses ?? []).map(harness => ({ id: harness.id, name: harness.capabilities.display.label })),
          })}
          covered={covered}
          onOutcome={outcome}
          onOpenSession={id => onOpenSession?.(id)}
          onShortcut={() => {}}
          onEscape={() => {}}
          local={access.local}
          terminals={snapshot.catalog?.features?.terminal === true}
        />
      </>
    )
  return (
    <div ref={surface} className="plugin-settings-page" data-phase={phase} data-covered={covered ? '' : undefined}>
      {body}
    </div>
  )
}
