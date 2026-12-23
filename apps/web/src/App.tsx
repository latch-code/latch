import { lazy, Suspense, useEffect, useLayoutEffect, useReducer, useState, type FunctionComponent } from 'react'
import { followSystemTheme } from '@latch-code/ui'
import { applyAppearance, applyTheme, usePreferences } from './preferences.ts'
import { customization } from './core/customBoot.ts'
import { CustomizationActionsContext, CustomizationWrites, useCustomizationActions, useCustomizationStatus } from './core/customization.ts'
import { defineCopy, resolveLocale, setLocale, useLocale } from './core/i18n.ts'
import { deviceAccess } from './core/permissions.ts'
import { pageApi } from './core/api.ts'
import { computerLabel } from './core/securityCopy.ts'
import { currentShell } from './core/shell.ts'
import { shortcutBindings, useShortcutBindings } from './core/shortcutBindings.ts'
import { snapshotAuthority, useHarness } from './core/useHarness.ts'
import { bindAllAuthorities } from './core/authorityRegistry.ts'
import { ConnectScreen, CrashScreen, EnrollmentPage } from './components/EnrollmentPage.tsx'
import { pendingInvitation } from './core/enrollment.ts'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { SafeModeBanner } from './components/SafeModeBanner.tsx'
import { aboutAppearance } from './hooks/aboutAppearance.ts'
import type { AuthenticatedShell as AuthenticatedShellView } from './shell/AuthenticatedShell.tsx'

type ShellComponent = FunctionComponent<Parameters<typeof AuthenticatedShellView>[0]>
let loadedShell: ShellComponent | undefined
let loadingShell: Promise<{ default: ShellComponent }> | undefined

function fetchAuthenticatedShell(): Promise<{ default: ShellComponent }> {
  loadingShell ??= import('./shell/AuthenticatedShell.tsx').then(
    module => {
      loadedShell = module.AuthenticatedShell
      return { default: module.AuthenticatedShell }
    },
    (cause: unknown) => {
      loadingShell = undefined
      throw cause
    },
  )
  return loadingShell
}

const LazyAuthenticatedShell = lazy(fetchAuthenticatedShell)

function BootAuthenticatedShell(props: Parameters<typeof AuthenticatedShellView>[0]) {
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  useLayoutEffect(() => {
    if (loadedShell || !loadingShell) return undefined
    let active = true
    const done = () => {
      if (active) redraw()
    }
    loadingShell.then(done, done)
    return () => {
      active = false
    }
  }, [])
  if (loadedShell) {
    const Ready = loadedShell
    return <Ready {...props} />
  }
  return (
    <Suspense fallback={<ConnectScreen error="" onRetry={noop} />}>
      <LazyAuthenticatedShell {...props} />
    </Suspense>
  )
}

const noop = () => {}

const COPY = defineCopy(
  { description: 'Latch：在桌面和手机之间接续的 Agent 工作台，自由组合 Harness、模型与项目。' },
  { description: 'Latch is an Agent workbench for desktop and phone. Choose your Harness, model, and project.' },
)

/** Composition root: theme, authority from the Host, then enrollment or the workspace shell. */
export function App({ startAtHome = false }: { startAtHome?: boolean } = {}) {
  const harness = useHarness(startAtHome)
  const preferences = usePreferences()
  const { theme, motion, density, palette, accent, floatingMaterial } = preferences
  const locale = useLocale()
  useLayoutEffect(() => {
    const apply = () => setLocale(resolveLocale(preferences.locale))
    apply()
    if (preferences.locale !== 'system') return
    window.addEventListener('languagechange', apply)
    return () => window.removeEventListener('languagechange', apply)
  }, [preferences.locale])
  useLayoutEffect(() => {
    const description = document.querySelector<HTMLMetaElement>('meta[name="description"]')
    if (description) description.content = COPY.description
    const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')
    if (manifest) manifest.href = locale === 'en' ? '/link/manifest.en.webmanifest' : '/link/manifest.webmanifest'
    currentShell()?.locale?.set(preferences.locale, locale)
  }, [preferences.locale, locale])
  useLayoutEffect(() => {
    applyTheme(theme)
  }, [theme])
  useLayoutEffect(() => {
    applyAppearance({ motion, density, palette, accent, floatingMaterial })
    const about = currentShell()?.about
    if (!about) return undefined
    const publish = () => {
      const appearance = aboutAppearance()
      if (appearance) about.setAppearance(appearance)
    }
    publish()
    if (theme !== 'system') return undefined
    const media = matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', publish)
    return () => media.removeEventListener('change', publish)
  }, [motion, density, palette, accent, floatingMaterial, theme])
  // The Host's customisation: every snapshot hands it to the boot module, which shows it or keeps this device on the default.
  const custom = useCustomizationStatus()
  const accentPreview = custom.preview !== null && custom.preview.appearance.accentHue !== custom.host?.doc.appearance.accentHue
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-host-accent-preview', accentPreview)
  }, [accentPreview])
  const snapshot = harness.snapshot
  // Synchronously purge in-memory media, attachment, diagram, highlight, transcript, and SWR caches before children render under a new authority or sign-out.
  const authority = snapshot ? snapshotAuthority(snapshot) : null
  bindAllAuthorities(authority)
  const [writes] = useState(() => new CustomizationWrites())
  const identity = snapshot ? { hostId: snapshot.host.hostId, deviceId: snapshot.device.id } : null
  const writer = useCustomizationActions(writes, identity)
  useLayoutEffect(() => {
    if (snapshot) customization().hostState(snapshot.customization, snapshot.host.hostId)
  }, [snapshot])
  useEffect(() => {
    customization().markRendered()
    if (!pendingInvitation()) void fetchAuthenticatedShell().catch(() => undefined)
  }, [])
  // This device's key bindings, read again from each Host and device it connects as.
  const hostId = snapshot?.host.hostId
  const deviceId = snapshot?.device.id
  const shortcutsFeature = snapshot?.catalog?.features?.shortcuts === true
  useEffect(() => {
    void shortcutBindings.load(hostId !== undefined && deviceId !== undefined ? { hostId, deviceId } : null, shortcutsFeature)
  }, [hostId, deviceId, shortcutsFeature])
  // The desktop app's menu bar shows and answers Code and 我的 Agent with this window's keys for them.
  const bindings = useShortcutBindings()
  useEffect(() => {
    const keys = shortcutBindings.effective()
    currentShell()?.spaces?.setKeys?.({
      code: keys.get('space-code') ?? null,
      agents: keys.get('space-agents') ?? null,
      terminal: keys.get('terminal') ?? null,
      pastePlainTextConflict: [...keys.values()].includes('Mod+Shift+KeyV'),
    })
  }, [bindings])
  const safe = custom.safe !== null
  useLayoutEffect(() => {
    if (safe) document.documentElement.dataset.safeMode = ''
    else delete document.documentElement.dataset.safeMode
  }, [safe])
  // A flip of the system's light or dark preference switches the colours at once too.
  useEffect(() => followSystemTheme(), [])
  // While waiting for the first snapshot in the desktop shell, treat an actively starting/restarting Host as connecting.
  const [shellStarting, setShellStarting] = useState(false)
  const answered = harness.snapshot !== null || harness.auth !== null
  useEffect(() => {
    if (answered) {
      setShellStarting(false)
      return undefined
    }
    const lifecycle = currentShell()?.lifecycle
    if (!lifecycle) return undefined
    let active = true
    const apply = (status: string) => {
      if (active) setShellStarting(status === 'starting' || status === 'restarting')
    }
    void Promise.resolve(lifecycle.get?.())
      .then(result => {
        if (result && result.ok) apply(result.lifecycle.host.status)
      })
      .catch(() => {})
    const stop = lifecycle.subscribe?.(next => apply(next.host.status))
    return () => {
      active = false
      stop?.()
    }
  }, [answered])
  const page =
    harness.snapshot !== null ? (
      <ErrorBoundary
        key={JSON.stringify([harness.snapshot.host?.hostId, harness.snapshot.device.id])}
        resetKey={harness.selectedId}
        fallback={reset => (
          <CrashScreen
            onNewSession={() => {
              harness.select(null)
              reset()
            }}
          />
        )}>
        <BootAuthenticatedShell harness={harness} snapshot={harness.snapshot} />
      </ErrorBoundary>
    ) : harness.auth !== null ? (
      <EnrollmentPage key={harness.auth.reason} auth={harness.auth} onEnrolled={harness.confirmEnrollment} />
    ) : (
      <ConnectScreen
        error={harness.loading || shellStarting ? '' : harness.error}
        onRetry={() => {
          void harness.resync()
        }}
      />
    )
  const access = snapshot ? deviceAccess(snapshot, currentShell(), pageApi) : null
  return (
    <CustomizationActionsContext value={writer}>
      {safe && (
        <SafeModeBanner
          admin={access?.admin === true}
          computer={computerLabel(access?.local === true, snapshot?.hostName)}
          baseRevision={snapshot?.customization?.revision}
          writer={writer}
          onChanged={() => {
            void harness.resync()
          }}
        />
      )}
      {page}
    </CustomizationActionsContext>
  )
}
