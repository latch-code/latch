import type { HostApi } from './api.ts'

/** The Host an event came from, or the one a listener shows. */
export type HostSource = Pick<HostApi, 'scope'>

/** Passes what one Host says on to the places that show that Host, never to those of another computer. */
export function hostEvents<T>(): {
  on(host: HostSource, listener: (value: T) => void): () => void
  emit(host: HostSource, value: T): void
} {
  const places = new Set<{ scope: string; listener: (value: T) => void }>()
  return {
    on(host, listener) {
      const place = { scope: host.scope, listener }
      places.add(place)
      return () => {
        places.delete(place)
      }
    },
    emit(host, value) {
      for (const place of [...places]) if (place.scope === host.scope) place.listener(value)
    },
  }
}
