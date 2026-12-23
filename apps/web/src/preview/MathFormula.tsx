import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { VisibleText } from '../components/VisibleText.tsx'
import { validMathDom } from './math.ts'

type KatexModule = typeof import('katex')
let loadedKatex: KatexModule | null = null
let pendingKatex: Promise<KatexModule> | null = null

export function preloadMathFormula(): Promise<KatexModule> {
  if (loadedKatex) return Promise.resolve(loadedKatex)
  pendingKatex ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(
    ([mod]) => {
      loadedKatex = mod
      return mod
    },
    (error: unknown) => {
      pendingKatex = null
      throw error
    },
  )
  return pendingKatex
}

function renderInto(katex: KatexModule, tex: string, block: boolean, target: HTMLElement): boolean {
  const detached = document.createElement('span')
  katex.render(tex, detached, {
    displayMode: block,
    trust: false,
    strict: 'ignore',
    maxExpand: 1000,
    maxSize: 10,
    throwOnError: false,
    output: 'htmlAndMathml',
  })
  if (!validMathDom(detached)) return false
  target.replaceChildren(...detached.childNodes)
  return true
}

export function MathFormula({ tex, block = false }: { tex: string; block?: boolean }) {
  const container = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(() => loadedKatex !== null)
  const [failed, setFailed] = useState(() => tex.length > 20_000)

  useLayoutEffect(() => {
    setFailed(tex.length > 20_000)
    if (tex.length > 20_000) return undefined
    if (loadedKatex && container.current) {
      if (!renderInto(loadedKatex, tex, block, container.current)) setFailed(true)
      else if (!ready) setReady(true)
    }
    return () => {
      container.current?.replaceChildren()
    }
  }, [tex, block, ready])

  useEffect(() => {
    if (tex.length > 20_000 || loadedKatex) return undefined
    let cancelled = false
    void preloadMathFormula()
      .then(katex => {
        if (cancelled) return
        setReady(true)
        if (container.current && !renderInto(katex, tex, block, container.current)) setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [tex, block])

  return (
    <span className={block ? 'message-math is-display' : 'message-math'}>
      {failed ? (
        <code>
          <VisibleText text={tex} />
        </code>
      ) : (
        <>
          <span ref={container} aria-label={tex} hidden={!ready || undefined} />
          {!ready && (
            <code>
              <VisibleText text={tex} />
            </code>
          )}
        </>
      )}
    </span>
  )
}
