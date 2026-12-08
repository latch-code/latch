import { useLayoutEffect, useReducer, useRef } from 'react'

/**
 * The composer's text, held outside React state so that a keystroke renders only what reads it. Read it with `get` in
 * handlers and effects; a component that draws from it subscribes with `useDraft` or `useDraftSelect`.
 */
export interface DraftStore {
  get(): string
  set(next: string | ((previous: string) => string)): void
  subscribe(listener: () => void): () => void
}

export function createDraftStore(initial = ''): DraftStore {
  let text = initial
  const listeners = new Set<() => void>()
  return {
    get: () => text,
    set: next => {
      const value = typeof next === 'function' ? next(text) : next
      if (value === text) return
      text = value
      for (const listener of listeners) listener()
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

type Selected = string | number | boolean | null | undefined

/**
 * What a component draws from the draft; it renders again only when `select` gives another value. The render is asked
 * for with ordinary state, so it lands in the same render as state set beside the write, as it did when the text was
 * state itself.
 */
export function useDraftSelect<T extends Selected>(store: DraftStore, select: (draft: string) => T): T {
  const [, rerender] = useReducer((count: number) => count + 1, 0)
  const value = select(store.get())
  const latest = useRef({ select, value })
  useLayoutEffect(() => {
    latest.current = { select, value }
    // Written between this render and its commit.
    if (!Object.is(select(store.get()), value)) rerender()
  }, [store, select, value])
  useLayoutEffect(() => {
    const check = () => {
      if (!Object.is(latest.current.select(store.get()), latest.current.value)) rerender()
    }
    check()
    return store.subscribe(check)
  }, [store])
  return value
}

const whole = (draft: string) => draft

export function useDraft(store: DraftStore): string {
  return useDraftSelect(store, whole)
}
