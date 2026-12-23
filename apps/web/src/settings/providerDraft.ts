import type { ProviderKind, ProviderPreset } from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'

/**
 * The add form of a model service as it was when 查看会话 left settings for the session holding its confirmation back.
 * Kept in this page's memory only, never stored: it is handed back once, to the same preset's form of the same Host,
 * and dropped after ten minutes. It may hold a key that was typed, exactly as the form did.
 */
export interface ProviderDraft {
  preset: ProviderPreset
  name: string
  kind: ProviderKind
  baseURL: string
  apiKey: string
  models: string[]
  defaultModel: string
}

const LIFETIME = 10 * 60_000
let kept: { scope: string; draft: ProviderDraft } | null = null
let expiry: ReturnType<typeof setTimeout> | undefined

export function keepProviderDraft(api: HostApi, draft: ProviderDraft): void {
  kept = { scope: api.scope, draft: { ...draft, models: [...draft.models] } }
  clearTimeout(expiry)
  expiry = setTimeout(dropProviderDraft, LIFETIME)
}

/** The kept draft, for this preset when one is named. */
export function peekProviderDraft(api: HostApi, presetId?: string): ProviderDraft | undefined {
  return kept && kept.scope === api.scope && (presetId === undefined || kept.draft.preset.id === presetId) ? kept.draft : undefined
}

export function dropProviderDraft(): void {
  kept = null
  clearTimeout(expiry)
}
