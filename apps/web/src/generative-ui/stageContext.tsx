import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import type { LatchUiDocument, McpAppMeta } from '@latch-code/protocol'

export interface StageArtifact {
  /** Message ID, plus the fence offset for Markdown. Stable across transcript virtualization. */
  instanceId: string
  messageAt?: string
  /** Logical artifact key: semantic `document.id`, or `instanceId` when unversioned. */
  key: string
  title: string
  subtitle?: string
  badge: string
  document?: LatchUiDocument
  mcpApp?: McpAppMeta
  mcpOutput?: string
  rawSource?: string
}

export interface GenerativeUiStageContextValue {
  /** True when rendered inside a surface that provides a side-by-side Split Stage. */
  available: boolean
  /** Currently pinned logical artifact key, or null when the stage is closed. */
  pinnedKey: string | null
  /** Ordered revisions for the currently pinned artifact (oldest -> newest). */
  activeVersions: readonly StageArtifact[]
  /** Zero-based index into `activeVersions` currently displayed in the stage. */
  activeVersionIndex: number
  /** Active revision currently shown in the stage, if any. */
  activeEntry: StageArtifact | null
  registerArtifact: (artifact: StageArtifact) => void
  pin: (artifact: StageArtifact) => void
  unpin: () => void
  selectVersion: (index: number) => void
}

const NOOP_STAGE: GenerativeUiStageContextValue = {
  available: false,
  pinnedKey: null,
  activeVersions: [],
  activeVersionIndex: 0,
  activeEntry: null,
  registerArtifact: () => {},
  pin: () => {},
  unpin: () => {},
  selectVersion: () => {},
}

export const GenerativeUiStageContext = createContext<GenerativeUiStageContextValue>(NOOP_STAGE)

export function useGenerativeUiStage(): GenerativeUiStageContextValue {
  return useContext(GenerativeUiStageContext)
}

function sameArtifact(a: StageArtifact, b: StageArtifact): boolean {
  return (
    a.instanceId === b.instanceId
    && a.messageAt === b.messageAt
    && a.key === b.key
    && a.title === b.title
    && a.subtitle === b.subtitle
    && a.badge === b.badge
    && a.document === b.document
    && a.mcpApp === b.mcpApp
    && a.mcpOutput === b.mcpOutput
    && a.rawSource === b.rawSource
  )
}

interface StageState {
  scope: string | undefined
  versions: ReadonlyMap<string, readonly StageArtifact[]>
  pinnedKey: string | null
  selectedId: string | null
}

const EMPTY: readonly StageArtifact[] = []
const emptyStage = (scope: string | undefined): StageState => ({ scope, versions: new Map(), pinnedKey: null, selectedId: null })

/** Backfilling older transcript rows must neither duplicate a version nor move the selected revision. */
function register(state: StageState, artifact: StageArtifact, pin = false): StageState {
  const existing = state.versions.get(artifact.key) ?? EMPTY
  const index = existing.findIndex(item => item.instanceId === artifact.instanceId)
  const unchanged = index >= 0 && sameArtifact(existing[index]!, artifact)
  if (unchanged && !pin) return state

  let versions = state.versions
  let newest = false
  if (!unchanged) {
    const updated = [...existing]
    if (index >= 0) updated[index] = artifact
    else {
      const at = artifact.messageAt ? Date.parse(artifact.messageAt) : undefined
      const before = at === undefined ? -1 : updated.findIndex(item => item.messageAt && Date.parse(item.messageAt) > at)
      if (before < 0) {
        updated.push(artifact)
        newest = true
      } else updated.splice(before, 0, artifact)
    }
    versions = new Map(versions).set(artifact.key, updated)
  }
  return {
    scope: state.scope,
    versions,
    pinnedKey: pin ? artifact.key : state.pinnedKey,
    selectedId: pin || (newest && state.pinnedKey === artifact.key) ? artifact.instanceId : state.selectedId,
  }
}

/**
 * `scope` names the conversation. Another one starts with nothing registered or pinned, in the tree that is there: a key
 * here would remake the transcript and the message input on every switch, and once more when a new session is confirmed.
 */
export function GenerativeUiStageProvider({ scope, children }: { scope?: string; children: ReactNode }) {
  const [state, setState] = useState<StageState>(() => emptyStage(scope))
  if (state.scope !== scope) setState(emptyStage(scope))
  // Bound to the scope, so a card that stays on screen across a change registers again.
  const add = useCallback(
    (artifact: StageArtifact, pinned: boolean) => setState(prev => (prev.scope === scope ? register(prev, artifact, pinned) : prev)),
    [scope],
  )
  const registerArtifact = useCallback((artifact: StageArtifact) => add(artifact, false), [add])
  const pin = useCallback((artifact: StageArtifact) => add(artifact, true), [add])
  const unpin = useCallback(() => setState(prev => ({ ...prev, pinnedKey: null, selectedId: null })), [])
  const selectVersion = useCallback(
    (index: number) =>
      setState(prev => {
        const entry = prev.pinnedKey && prev.versions.get(prev.pinnedKey)?.[index]
        return entry ? { ...prev, selectedId: entry.instanceId } : prev
      }),
    [],
  )
  const { pinnedKey, selectedId } = state
  const activeVersions = pinnedKey ? (state.versions.get(pinnedKey) ?? EMPTY) : EMPTY
  const activeVersionIndex = Math.max(
    0,
    activeVersions.findIndex(entry => entry.instanceId === selectedId),
  )
  const value = useMemo<GenerativeUiStageContextValue>(
    () => ({
      available: true,
      pinnedKey,
      activeVersions,
      activeVersionIndex,
      activeEntry: activeVersions[activeVersionIndex] ?? null,
      registerArtifact,
      pin,
      unpin,
      selectVersion,
    }),
    [pinnedKey, activeVersions, activeVersionIndex, registerArtifact, pin, unpin, selectVersion],
  )
  return <GenerativeUiStageContext.Provider value={value}>{children}</GenerativeUiStageContext.Provider>
}
