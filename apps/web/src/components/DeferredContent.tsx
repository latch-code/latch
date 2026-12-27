import { lazy, Suspense, useEffect, useLayoutEffect, useReducer, useState, type FunctionComponent, type ReactNode } from 'react'
import { Button, InlineNotice, Loading } from '@latch-code/ui'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { PAGE_BUILD, readServedBuild } from '../core/build.ts'
import { defineCopy } from '../core/i18n.ts'

/** Mount on the first visit and retain until the parent unmounts. Only this boundary remembers the visit. */
export function AfterFirstVisit({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active)
  if (active && !visited) setVisited(true)
  return visited ? children : null
}

const COPY = defineCopy(
  {
    retry: '重试加载',
    reload: '重新载入',
    changed: (label: string) => `页面版本已更新，请重新载入后打开${label}。`,
    failed: (label: string) => `无法加载${label}，当前会话和草稿仍保留。`,
    loading: (label: string) => `正在加载${label}…`,
  },
  {
    retry: 'Retry',
    reload: 'Reload',
    changed: (label: string) => `The page version has changed. Reload to open ${label}.`,
    failed: (label: string) => `Could not load ${label}. Your session and draft are still here.`,
    loading: (label: string) => `Loading ${label}…`,
  },
)

class ModuleLoadError extends Error {}

function DeferredFailure({ label, importFailed, retry }: { label: string; importFailed: boolean; retry: () => void }) {
  const [served, setServed] = useState<string | null>(null)
  const pageChanged = importFailed && served !== null && served !== PAGE_BUILD
  useEffect(() => {
    if (!importFailed || !PAGE_BUILD) return undefined
    let current = true
    void readServedBuild().then(build => {
      if (current) setServed(build)
    })
    return () => {
      current = false
    }
  }, [importFailed])
  return (
    <InlineNotice
      tone={pageChanged ? 'warn' : 'error'}
      action={
        pageChanged ? (
          <Button size="xs" onClick={() => window.location.reload()}>
            {COPY.reload}
          </Button>
        ) : (
          <Button size="xs" onClick={retry}>
            {COPY.retry}
          </Button>
        )
      }>
      {pageChanged ? COPY.changed(label) : COPY.failed(label)}
    </InlineNotice>
  )
}

/** A deferred body that can be fetched before it is shown: `preload` starts the download and never throws. */
export type DeferredComponent<P extends object> = FunctionComponent<P> & { preload: () => void }

/** Wraps an already-bundled synchronous component in the `DeferredComponent` interface with zero Suspense overhead. */
export function eagerComponent<P extends object>(Component: FunctionComponent<P>): DeferredComponent<P> {
  return Object.assign((props: P) => <Component {...props} />, {
    preload: () => {},
  })
}

/**
 * Fetches deferred bodies once the page is idle, so the first time one is opened it draws at once. Returns the cleanup for
 * an effect.
 */
export function preloadWhenIdle(...bodies: Array<{ preload: () => void }>): () => void {
  const warm = () => {
    for (const body of bodies) body.preload()
  }
  if (typeof window.requestIdleCallback !== 'function') {
    const timer = window.setTimeout(warm, 200)
    return () => window.clearTimeout(timer)
  }
  const handle = window.requestIdleCallback(warm, { timeout: 2000 })
  return () => window.cancelIdleCallback(handle)
}

/** Keep the already-open shell and its focus; only an optional body waits or fails. */
export function deferredComponent<P extends object>(
  load: () => Promise<{ default: FunctionComponent<P> }>,
  label: string | (() => string),
  frame?: (props: P, body: ReactNode) => ReactNode,
): DeferredComponent<P> {
  // One download serves the preload and the first render; once it is in, the body renders without suspending at all.
  let loading: Promise<{ default: FunctionComponent<P> }> | undefined
  let Loaded: FunctionComponent<P> | undefined
  function loadModule() {
    loading ??= load().then(
      module => {
        Loaded = module.default
        return module
      },
      (cause: unknown) => {
        // A later try downloads again; only a failed import can be explained by an asset from a different build.
        loading = undefined
        throw new ModuleLoadError('Optional module could not be loaded', { cause })
      },
    )
    return loading
  }
  let InitialContent = lazy(loadModule)
  function DeferredContent(props: P) {
    const [Content, replace] = useState<FunctionComponent<P>>(() => Loaded ?? InitialContent)
    // Shown once, a fallback stays for 300 ms however soon the code is in, unless an update of our own draws again.
    const [, draw] = useReducer((drawn: number) => drawn + 1, 0)
    useLayoutEffect(() => {
      if (Content === Loaded || !loading) return undefined
      let current = true
      const settled = () => {
        if (current) draw()
      }
      loading.then(settled, settled)
      return () => {
        current = false
      }
    }, [Content])
    const title = typeof label === 'function' ? label() : label
    const wrap = (body: ReactNode) => (frame ? frame(props, body) : body)
    return (
      <ErrorBoundary
        resetKey={Content}
        fallback={(_reset, cause) =>
          wrap(
            <DeferredFailure
              label={title}
              importFailed={cause instanceof ModuleLoadError}
              retry={() => {
                InitialContent = lazy(loadModule)
                replace(() => InitialContent)
              }}
            />,
          )
        }>
        <Suspense fallback={wrap(<Loading label={COPY.loading(title)} />)}>
          <Content {...props} />
        </Suspense>
      </ErrorBoundary>
    )
  }
  return Object.assign(DeferredContent, {
    preload: () => {
      void loadModule().catch(() => undefined)
    },
  })
}
