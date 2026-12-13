import { z } from 'zod'
import { CODEX_FALLBACK_INSTRUCTIONS } from './codex-fallback.ts'
import { ROUTE_CONTEXT_DEFAULT, routeContextTokens } from './route-window.ts'

/** The context window a routed session tells Codex for an ordinary model when neither the person nor the service gave one. */
export const CODEX_ROUTE_CONTEXT = ROUTE_CONTEXT_DEFAULT
/** Entries added for a service's models: each repeats the instructions, so a long list is cut to the first ones. */
const MAX_ADDED = 32

const bundled = z.object({ models: z.array(z.looseObject({ slug: z.string().min(1).max(256) })).max(512) })
/** Reasoning effort names Codex's catalog schema accepts since 0.167; newer binaries add more in their bundled entries. */
const BASELINE_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const

/**
 * Codex's bundled model catalog (`codex debug models --bundled`) with an entry for each of the service's models it does
 * not know, the session's own first. Codex holds a model it has no entry for to 272,000 tokens whatever the thread
 * says, and a catalog replaces the bundled one, so the bundled entries are kept as they are. An added entry is Codex's
 * own fallback (instructions, tools, truncation) with the window the person or the service gave, else
 * Latch's default for the ID (`routeContextTokens`: 1M for a 1M variant, else 512K), its declared thinking levels
 * intersected with what this Codex binary's catalog schema knows, and client tool search on.
 * Undefined: the output is not a catalog, or nothing is to add.
 */
export function codexRouteCatalog(
  stdout: string,
  models: ReadonlyArray<{ id: string; contextTokens?: number; thinking?: readonly string[] }>,
  first: string,
): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  const read = bundled.safeParse(parsed)
  if (!read.success) return undefined
  const known = new Set(read.data.models.map(model => model.slug))
  const acceptedEfforts = new Set<string>(BASELINE_EFFORTS)
  for (const model of read.data.models) {
    if (!Array.isArray(model.supported_reasoning_levels)) continue
    for (const item of model.supported_reasoning_levels) {
      if (item && typeof item === 'object' && typeof (item as { effort?: unknown }).effort === 'string') {
        acceptedEfforts.add((item as { effort: string }).effort)
      }
    }
  }
  const added = [...models]
    .sort((a, b) => Number(b.id === first) - Number(a.id === first))
    .filter(model => !known.has(model.id))
    .slice(0, MAX_ADDED)
    .map(model => {
      const window = routeContextTokens(model.id, model.contextTokens)
      const reasoningLevels = (model.thinking ?? [])
        .filter(level => acceptedEfforts.has(level))
        .map(effort => ({ effort, description: effort }))
      return {
        slug: model.id,
        display_name: model.id,
        supported_reasoning_levels: reasoningLevels,
        shell_type: 'default',
        visibility: 'none',
        supported_in_api: true,
        priority: 99,
        base_instructions: CODEX_FALLBACK_INSTRUCTIONS,
        support_verbosity: false,
        truncation_policy: { mode: 'bytes', limit: 10_000 },
        context_window: window,
        max_context_window: window,
        effective_context_window_percent: 95,
        experimental_supported_tools: [],
        // Deferred tools (MCP servers, multi-agent) stay out of each request behind Codex's client tool search, which the
        // gateway offers a service as a plain function: some services refuse a request with hundreds of functions.
        supports_search_tool: true,
      }
    })
  if (!added.length) return undefined
  return JSON.stringify({ models: [...read.data.models, ...added] })
}
