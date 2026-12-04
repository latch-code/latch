export const WEB_SEARCH_PRESET_IDS = ['tavily', 'brave', 'exa', 'searxng'] as const
export type WebSearchPresetId = (typeof WEB_SEARCH_PRESET_IDS)[number]

export interface WebSearchPreset {
  id: WebSearchPresetId
  name: string
  /** Fixed HTTPS endpoint for hosted presets; empty for self-hosted SearXNG. */
  baseURL: string
  requiresKey: boolean
}

export const WEB_SEARCH_PRESETS: readonly WebSearchPreset[] = [
  { id: 'tavily', name: 'Tavily', baseURL: 'https://api.tavily.com/search', requiresKey: true },
  { id: 'brave', name: 'Brave Search', baseURL: 'https://api.search.brave.com/res/v1/web/search', requiresKey: true },
  { id: 'exa', name: 'Exa', baseURL: 'https://api.exa.ai/search', requiresKey: true },
  { id: 'searxng', name: 'SearXNG（自建或自定义）', baseURL: '', requiresKey: false },
]

export function findWebSearchPreset(id: string | undefined): WebSearchPreset | undefined {
  return WEB_SEARCH_PRESETS.find(preset => preset.id === id)
}

/** Public view returned to devices: never carries the API key. */
export interface WebSearchSettingsView {
  enabled: boolean
  presetId: WebSearchPresetId
  baseURL: string
  hasKey: boolean
  destination: 'preset' | 'confirmed' | 'unconfirmed'
  presets: readonly WebSearchPreset[]
}

export interface WebSearchSettingsUpdate {
  requestId: string
  enabled: boolean
  presetId: WebSearchPresetId
  baseURL: string
  /** Omit to keep an existing key bound to the same address; empty string clears the saved key. */
  apiKey?: string
}

export interface BrowserOriginGrantUpdate {
  requestId: string
  origin: string
  allowed: boolean
}
