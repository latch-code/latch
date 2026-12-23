import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppHostInfo, AppMigrationLease, AppSnapshot, AppSummary } from '@latch-code/protocol'
import { newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { useLasting, useMounted } from '../hooks/useMounted.ts'
import { hostInfo, reportDiagnostic, type FrameOutcome } from './AppFrame.tsx'
import { appRef, fallbackVersion, openStep, type PageVersion } from './model.ts'

export type PluginPagePhase = 'loading' | 'ready' | 'failed' | 'migrating' | 'migration-failed'

/**
 * Memoizes `AppHostInfo` by its primitive fields and harness identity key so streaming session updates do not allocate
 * fresh harness arrays or trigger redundant `hostChanged` notifications across isolated frames.
 */
export function usePluginHostInfo(
  snapshot: AppSnapshot,
  online: boolean,
  canRun: boolean,
  options: { local?: boolean; preview?: boolean } = {},
): AppHostInfo {
  const theme = useShellTheme()
  const rawHarnesses = snapshot.catalog?.harnesses
  const harnessesKey = rawHarnesses?.map(harness => `${harness.id}\0${harness.capabilities.display.label}`).join('\n') ?? ''
  const harnesses = useMemo(
    () => (rawHarnesses ?? []).map(harness => ({ id: harness.id, name: harness.capabilities.display.label })),
    [harnessesKey],
  )
  const local = options.local === true
  const preview = options.preview === true
  return useMemo(
    () => hostInfo(theme, online, canRun, { local, harnesses, ...(preview ? { preview: true } : {}) }),
    [theme, online, canRun, local, preview, harnesses],
  )
}

/**
 * Shared lifecycle state machine for full format-2 plugin pages (`AppsPage` and `PluginPanelPage`): manages load
 * retries, rollback to the last drawn version when an update fails to open, and single-lease data migration.
 */
export function usePluginPageLifecycle({
  page,
  online,
  canRun,
  onRefresh,
}: {
  page: AppSummary
  online: boolean
  canRun: boolean
  onRefresh: () => Promise<void>
}) {
  const api = useApi()
  const [attempt, setAttempt] = useState(0)
  const failures = useRef(0)
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [phase, setPhase] = useState<PluginPagePhase>('loading')
  const [lease, setLease] = useState<AppMigrationLease | undefined>()
  const lastDrawn = useRef<PageVersion | null>(null)
  const [fallback, setFallback] = useState<PageVersion | null>(null)
  const version = `${page.revision}:${page.bundleHash ?? ''}:${page.status}`

  const latest = useRef({ page, online, lease, fallback, onRefresh })
  latest.current = { page, online, lease, fallback, onRefresh }

  useLasting(() => {
    failures.current = 0
    setPhase('loading')
    setLease(undefined)
    setFallback(null)
  }, [version])
  useLasting(() => () => clearTimeout(retry.current), [])

  const asked = useRef('')
  const alive = useMounted()
  useEffect(() => {
    const ask = `${version}:${attempt}`
    if (page.status !== 'needs-migration' || !canRun || !online || !page.bundleHash || asked.current === ask) return
    asked.current = ask
    setPhase('migrating')
    void api<AppMigrationLease>(`apps/${encodeURIComponent(page.pluginId)}/data/migrate/lease`, {
      method: 'POST',
      body: { via: { app: appRef(page), revision: page.revision } },
    }).then(
      granted => {
        if (alive.current && asked.current === ask) setLease(granted)
      },
      () => {
        if (alive.current && asked.current === ask) setPhase('migration-failed')
      },
    )
  }, [api, version, attempt, page.status, canRun, online, page.bundleHash])

  const reload = useCallback(() => {
    clearTimeout(retry.current)
    setFallback(null)
    failures.current = 0
    setPhase('loading')
    setLease(undefined)
    setAttempt(value => value + 1)
  }, [])

  const commitMigration = useCallback(
    async (documents: Array<{ scope: string; key: string; value: unknown }>) => {
      const current = latest.current
      if (!current.lease) return
      try {
        await api(`apps/${encodeURIComponent(current.page.pluginId)}/data/migrate`, {
          method: 'POST',
          timeoutMs: 60_000,
          body: {
            via: { app: appRef(current.page), revision: current.page.revision },
            requestId: newRequestId(),
            lease: current.lease.lease,
            fromGeneration: current.lease.fromGeneration,
            toVersion: current.lease.toVersion,
            documents,
          },
        })
        if (!alive.current) return
        setLease(undefined)
        await current.onRefresh()
      } catch {
        if (alive.current) setPhase('migration-failed')
      }
    },
    [api],
  )

  const outcome = useCallback(
    (result: FrameOutcome) => {
      const current = latest.current
      if (result.kind === 'ready') {
        if (!current.fallback && current.page.bundleHash) {
          lastDrawn.current = { revision: current.page.revision, bundleHash: current.page.bundleHash }
        }
        setPhase('ready')
        return
      }
      if (result.kind === 'migrated') {
        void commitMigration(result.documents)
        return
      }
      if (result.kind === 'migrate-failed') {
        reportDiagnostic(api, current.page, 'runtime', `数据更新失败：${result.message}`)
        setPhase('migration-failed')
        return
      }
      const back = fallbackVersion(lastDrawn.current, current.page, current.fallback !== null)
      if (back && result.kind === 'failed') {
        if (current.online) reportDiagnostic(api, current.page, result.source, `新版本没有打开，回到上一个版本：${result.message}`)
        setFallback(back)
        failures.current = 0
        setPhase('loading')
        setAttempt(value => value + 1)
        return
      }
      const step = openStep(failures.current, 'failed')
      failures.current = step.failures
      if (step.next === 'give-up') setPhase('failed')
      else {
        setPhase('loading')
        retry.current = setTimeout(() => {
          setAttempt(value => value + 1)
        }, 600)
      }
    },
    [api, commitMigration],
  )

  return {
    attempt,
    phase,
    lease,
    fallback,
    version,
    reload,
    outcome,
  }
}
