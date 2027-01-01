/** Passes on that a person's login of a definition is over, to whoever runs processes that read the one before it. */
const listeners = new Set<(definitionId: string) => void>()

export function onLoginFinished(listener: (definitionId: string) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function loginFinished(definitionId: string): void {
  for (const listener of listeners) listener(definitionId)
}
