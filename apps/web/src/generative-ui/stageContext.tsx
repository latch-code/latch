import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { LatchUiDocument, McpAppMeta } from '@latch-code/protocol'

export interface StageArtifact {
  /** Unique identity of the inline card instance that registered this artifact. */
  instanceId: string
  /** Logical artifact key: semantic `document.id`, or `instanceId` when unversioned. */
  key: string
  /** True when the artifact declares a stable semantic `id` supporting v1 -> v2 live updates. */
  versioned: boolean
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
    && a.key === b.key
    && a.versioned === b.versioned
    && a.title === b.title
    && a.subtitle === b.subtitle
    && a.badge === b.badge
    && a.document === b.document
    && a.mcpApp === b.mcpApp
    && a.mcpOutput === b.mcpOutput
    && a.rawSource === b.rawSource
  )
}

/**
 * Provides a Split Interactive Stage for a conversation or room.
 * Artifacts that share a stable `document.id` accumulate revisions (`v1`, `v2`, ...) and auto-advance when pinned so
 * the docked side pane updates live across follow-up turns without losing history.
 */
export function GenerativeUiStageProvider({ children }: { children: ReactNode }) {
  const [versionsByKey, setVersionsByKey] = useState<ReadonlyMap<string, StageArtifact[]>>(() => new Map())
  const [pinnedKey, setPinnedKey] = useState<string | null>(null)
  const [selectedVersion, setSelectedVersion] = useState<number>(0)
  const pinnedKeyRef = useRef<string | null>(null)
  pinnedKeyRef.current = pinnedKey

  const registerArtifact = useCallback((artifact: StageArtifact) => {
    let advanceToIndex: number | undefined
    setVersionsByKey(prev => {
      const existing = prev.get(artifact.key)
      if (!existing) {
        const next = new Map(prev)
        next.set(artifact.key, [artifact])
        return next
      }
      const idx = existing.findIndex(item => item.instanceId === artifact.instanceId)
      if (idx >= 0) {
        if (sameArtifact(existing[idx]!, artifact)) return prev
        const updated = existing.slice()
        updated[idx] = artifact
        const next = new Map(prev)
        next.set(artifact.key, updated)
        return next
      }
      const updated = artifact.versioned ? [...existing, artifact] : [artifact]
      if (pinnedKeyRef.current === artifact.key) advanceToIndex = updated.length - 1
      const next = new Map(prev)
      next.set(artifact.key, updated)
      return next
    })
    if (advanceToIndex !== undefined) setSelectedVersion(advanceToIndex)
  }, [])

  const pin = useCallback((artifact: StageArtifact) => {
    let targetIndex = 0
    setVersionsByKey(prev => {
      const existing = prev.get(artifact.key)
      if (!existing) {
        const next = new Map(prev)
        next.set(artifact.key, [artifact])
        targetIndex = 0
        return next
      }
      const idx = existing.findIndex(item => item.instanceId === artifact.instanceId)
      if (idx >= 0) {
        targetIndex = idx
        if (sameArtifact(existing[idx]!, artifact)) return prev
        const updated = existing.slice()
        updated[idx] = artifact
        const next = new Map(prev)
        next.set(artifact.key, updated)
        return next
      }
      const updated = artifact.versioned ? [...existing, artifact] : [artifact]
      targetIndex = updated.length - 1
      const next = new Map(prev)
      next.set(artifact.key, updated)
      return next
    })
    setPinnedKey(artifact.key)
    setSelectedVersion(targetIndex)
  }, [])

  const unpin = useCallback(() => {
    setPinnedKey(null)
  }, [])

  const activeVersions = useMemo<readonly StageArtifact[]>(() => {
    if (!pinnedKey) return []
    return versionsByKey.get(pinnedKey) ?? []
  }, [pinnedKey, versionsByKey])

  const clampedIndex = activeVersions.length > 0 ? Math.max(0, Math.min(selectedVersion, activeVersions.length - 1)) : 0
  const activeEntry = activeVersions[clampedIndex] ?? null

  useEffect(() => {
    if (pinnedKey && activeVersions.length > 0 && selectedVersion >= activeVersions.length) {
      setSelectedVersion(activeVersions.length - 1)
    }
  }, [pinnedKey, activeVersions.length, selectedVersion])

  const value = useMemo<GenerativeUiStageContextValue>(
    () => ({
      available: true,
      pinnedKey,
      activeVersions,
      activeVersionIndex: clampedIndex,
      activeEntry,
      registerArtifact,
      pin,
      unpin,
      selectVersion: setSelectedVersion,
    }),
    [pinnedKey, activeVersions, clampedIndex, activeEntry, registerArtifact, pin, unpin],
  )

  return <GenerativeUiStageContext.Provider value={value}>{children}</GenerativeUiStageContext.Provider>
}
