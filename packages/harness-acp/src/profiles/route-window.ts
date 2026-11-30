/** The window of a routed model whose service names none: a long-context model's when its ID says it is one. */
export const ROUTE_CONTEXT_DEFAULT = 512_000
export const ROUTE_CONTEXT_LONG = 1_000_000
// `[1m]`, `-1m`, `_1m`, `.1m` or ` 1m` as a word of the ID, the way services name their 1M variants.
const MARKS_LONG = /(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/iu

/** The window a Harness is told for a routed model: what its service declared, else 1M for a 1M variant, else 512K. */
export function routeContextTokens(id: string, declared?: number): number {
  return declared ?? (MARKS_LONG.test(id) ? ROUTE_CONTEXT_LONG : ROUTE_CONTEXT_DEFAULT)
}
