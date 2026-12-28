import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CustomAgent, CustomAgentDetail, CustomAgentPatch } from '@latch-code/protocol'
import { newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useLasting, useMounted } from '../hooks/useMounted.ts'
import { writeOutcome } from './model.ts'
import { mergeSavedAgent } from './useAgentData.ts'
import type { AgentWrite, WriteState } from './useAgentWrites.ts'

/** Fields accepted by `PATCH custom-agents/:id` excluding transport envelope fields. */
export type SettingsPatch = Omit<CustomAgentPatch, 'requestId' | 'baseRevision'>

/**
 * Applies a pending or in-flight settings patch onto an Agent record so switches, pickers, checkboxes and radios reflect
 * the user's intent on Frame 0 with zero rubber-band snap-back while PATCH requests drain in order.
 */
export function applySettingsPatch(agent: CustomAgentDetail['agent'], patch: SettingsPatch | undefined): CustomAgentDetail['agent'] {
  if (!patch || Object.keys(patch).length === 0) return agent
  const next: Record<string, unknown> = { ...agent }
  for (const [key, value] of Object.entries(patch) as Array<[keyof SettingsPatch, unknown]>) {
    if (value === undefined) continue
    if (key === 'keepAwakeForSchedules') {
      if (value === true) next.keepAwakeForSchedules = true
      else delete next.keepAwakeForSchedules
      continue
    }
    if (key === 'generalFacts') {
      if (value === false) next.generalFactsOff = true
      else delete next.generalFactsOff
      continue
    }
    if (key === 'reach') {
      if (value === null) {
        delete next.reach
      } else {
        const ids = (value as { mode: 'listed'; people: string[] }).people
        const kept = (agent.reach?.people ?? []).filter(person => ids.includes(person.id))
        next.reach = { mode: 'listed', people: kept }
      }
      continue
    }
    if (key === 'githubRepos') {
      const repos = value as string[]
      if (repos.length > 0) next.githubRepos = repos
      else delete next.githubRepos
      continue
    }
    if (key === 'ownSkills') {
      const ownSkills = value as CustomAgent['ownSkills']
      if (ownSkills && ownSkills.length > 0) next.ownSkills = ownSkills
      else delete next.ownSkills
      continue
    }
    if (value === null) {
      delete next[key]
      continue
    }
    next[key] = value
  }
  const skills = Array.isArray(next.skills) ? next.skills.length : 0
  const ownSkills = Array.isArray(next.ownSkills) ? next.ownSkills.length : 0
  next.skillCount = skills + ownSkills
  return next as unknown as CustomAgentDetail['agent']
}

/** Merges a newly queued settings patch on top of an already-queued patch. */
export function mergeSettingsPatches(base: SettingsPatch | undefined, next: SettingsPatch): SettingsPatch {
  if (!base) return { ...next }
  return { ...base, ...next }
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * Checks whether an external revision update modified any of the same fields carried by `patch`.
 * Disjoint external updates (such as an avatar change on another device while toggling a switch here) can safely replay
 * against the fresh revision without bothering the user or snapping switches back.
 */
export function samePatchFieldsChangedExternally(
  before: CustomAgentDetail['agent'],
  fresh: CustomAgentDetail['agent'],
  patch: SettingsPatch,
): boolean {
  // Defaults and consultation permission belong to the Harness the editor saw. Never replay them onto a different one.
  if (
    before.harnessId !== fresh.harnessId
    && ('mode' in patch || 'model' in patch || 'engineOptions' in patch || 'useOwnPermissionsForConsultations' in patch)
  )
    return true
  for (const key of Object.keys(patch) as Array<keyof SettingsPatch>) {
    if (key === 'generalFacts') {
      if (Boolean(before.generalFactsOff) !== Boolean(fresh.generalFactsOff)) return true
      continue
    }
    const beforeVal = before[key as keyof CustomAgentDetail['agent']]
    const freshVal = fresh[key as keyof CustomAgentDetail['agent']]
    if (!sameValue(beforeVal, freshVal)) return true
  }
  return false
}

type PatchSource = 'auto' | 'manual'

interface QueuedEntry {
  patch: SettingsPatch
  source: PatchSource
  resolvers: Array<(saved: CustomAgent | undefined) => void>
}

interface InFlightEntry {
  write: AgentWrite
  patch: SettingsPatch
  source: PatchSource
  baseAgent: CustomAgentDetail['agent']
  resolvers: Array<(saved: CustomAgent | undefined) => void>
}

export interface AgentSettingsQueue {
  /** Authoritative server record overlaid with any in-flight and queued optimistic patches. */
  effectiveAgent: CustomAgentDetail['agent']
  /** Latest authoritative server record (without optimistic overlays); used as manual draft rebase base. */
  serverAgent: CustomAgentDetail['agent']
  /** True only while an explicit manual 「保存」 submit is in flight. */
  manualSaving: boolean
  /** True while any auto or manual settings patch is in flight or queued. Never disables sibling controls. */
  syncing: boolean
  /** Briefly true right after an auto-save batch finishes cleanly. */
  justSaved: boolean
  /** True only when a write's outcome is uncertain (`unknown`) and awaiting explicit retry. */
  held: boolean
  /** Current error, conflict, or uncertain-write notice for the unified settings footer. */
  notice: WriteState | null
  /** Commits an instant discrete control change (switch, checkbox, picker, radio, chip) optimistically without locking siblings. */
  enqueue: (patch: SettingsPatch) => Promise<CustomAgent | undefined>
  /** Commits explicit manual draft changes (name, description, instructions, personal skills, label text) through the same revision chain. */
  commitManual: (patch: SettingsPatch) => Promise<CustomAgent | undefined>
  /** Retries an uncertain (`unknown`) write using the exact same `requestId` and payload. */
  retry: () => Promise<CustomAgent | undefined>
  /** Clears a refusal or conflict notice (keeps an uncertain write held). */
  clearNotice: () => void
  /** Resets notices and timers (e.g. on manual reload). */
  reset: () => void
}

const JUST_SAVED_MS = 2200

/**
 * Unified, optimistic, revision-chained PATCH queue for an Agent's Settings view.
 *
 * Eliminates mutual exclusion, full-page dimming flashes, dropped clicks, lost updates, and stale-revision `409`
 * conflicts across `AgentForm`, `ComputerSection`, `NotificationSection`, and `AgentWorkComputerField`:
 * - Instant discrete controls apply optimistically on Frame 0 and coalesce while a prior PATCH is on the wire.
 * - Each completed PATCH immediately advances the local revision chain before the next coalesced PATCH fires.
 * - Disjoint `409 agent-changed` conflicts on auto-saved toggles re-fetch and replay once silently.
 * - Uncertain (`unknown`) network outcomes preserve the exact `requestId` for idempotent retry.
 */
export function useAgentSettingsQueue({
  agent,
  disabled,
  onAdopt,
  onAdoptDetail,
  onDrained,
  onConflictReload,
}: {
  agent: CustomAgentDetail['agent']
  disabled: boolean
  onAdopt: (saved: CustomAgent, patch: SettingsPatch) => void | Promise<void>
  onAdoptDetail: (detail: CustomAgentDetail) => void
  onDrained: (latestSaved: CustomAgent, accumulatedPatch: SettingsPatch) => void
  onConflictReload: () => void
}): AgentSettingsQueue {
  const api = useApi()
  const [serverAgent, setServerAgent] = useState<CustomAgentDetail['agent']>(agent)
  const serverRef = useRef<CustomAgentDetail['agent']>(agent)
  const [inFlightPatch, setInFlightPatch] = useState<SettingsPatch | undefined>()
  const [queuedPatch, setQueuedPatch] = useState<SettingsPatch | undefined>()
  const [manualSaving, setManualSaving] = useState(false)
  const [notice, setNotice] = useState<WriteState | null>(null)
  const [justSaved, setJustSaved] = useState(false)

  const inFlightRef = useRef<InFlightEntry | null>(null)
  const queuedRef = useRef<QueuedEntry | null>(null)
  const heldEntryRef = useRef<InFlightEntry | null>(null)
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const mounted = useMounted()
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const callbacksRef = useRef({ onAdopt, onAdoptDetail, onDrained, onConflictReload })
  callbacksRef.current = { onAdopt, onAdoptDetail, onDrained, onConflictReload }

  useLasting(() => () => clearTimeout(savedTimerRef.current), [])

  // Keep serverRef synchronized with newer authoritative props without mutating refs during a discarded render.
  const latestServer =
    agent.id !== serverAgent.id
    || agent.revision > serverAgent.revision
    || (agent.revision === serverAgent.revision && agent.updatedAt !== serverAgent.updatedAt)
    || (agent.revision === serverAgent.revision
      && (agent.available !== serverAgent.available || agent.unavailableReason !== serverAgent.unavailableReason))
      ? agent
      : serverAgent
  serverRef.current = latestServer

  useEffect(() => {
    if (agent.id !== serverAgent.id) {
      inFlightRef.current = null
      queuedRef.current = null
      heldEntryRef.current = null
      setServerAgent(agent)
      setInFlightPatch(undefined)
      setQueuedPatch(undefined)
      setManualSaving(false)
      setNotice(null)
      setJustSaved(false)
      return
    }
    if (latestServer !== serverAgent) setServerAgent(latestServer)
  }, [agent, latestServer, serverAgent])

  const flashJustSaved = useCallback(() => {
    clearTimeout(savedTimerRef.current)
    if (!mounted.current) return
    setJustSaved(true)
    savedTimerRef.current = setTimeout(() => {
      if (mounted.current) setJustSaved(false)
    }, JUST_SAVED_MS)
  }, [])

  const applySavedLocally = useCallback((saved: CustomAgent): CustomAgentDetail['agent'] => {
    const base = serverRef.current
    const syntheticDetail: CustomAgentDetail = { agent: base, memories: [], memoryChanges: [], sessions: [] }
    const merged = mergeSavedAgent(syntheticDetail, saved).agent
    serverRef.current = merged
    if (mounted.current) setServerAgent(merged)
    return merged
  }, [])

  const flush = useCallback(async () => {
    if (inFlightRef.current || heldEntryRef.current) return
    let latestSaved: CustomAgent | undefined
    let accumulatedPatch: SettingsPatch | undefined
    while (queuedRef.current && !heldEntryRef.current && mounted.current) {
      const next = queuedRef.current
      queuedRef.current = null
      if (mounted.current) setQueuedPatch(undefined)

      const baseAgent = serverRef.current
      const path = `custom-agents/${encodeURIComponent(baseAgent.id)}`
      const write: AgentWrite = {
        key: `agent:${baseAgent.id}`,
        path,
        method: 'PATCH',
        body: { ...next.patch, baseRevision: baseAgent.revision, requestId: newRequestId() },
      }
      const entry: InFlightEntry = {
        write,
        patch: next.patch,
        source: next.source,
        baseAgent,
        resolvers: next.resolvers,
      }
      inFlightRef.current = entry
      if (mounted.current) {
        setInFlightPatch(entry.patch)
        if (entry.source === 'manual') setManualSaving(true)
        setNotice(prev => (prev && 'kind' in prev && prev.kind === 'unknown' ? prev : null))
        setJustSaved(false)
      }

      const execute = async (attemptWrite: AgentWrite, retriedConflict: boolean): Promise<CustomAgent | undefined> => {
        try {
          return await api<CustomAgent>(attemptWrite.path, { method: 'PATCH', body: attemptWrite.body })
        } catch (error) {
          const outcome = writeOutcome(error)
          // Auto-saved toggles silently rebase and replay once when another device modified a disjoint field.
          if (outcome.kind === 'conflict' && entry.source === 'auto' && !retriedConflict) {
            try {
              const fresh = await api<CustomAgentDetail>(path)
              if (!mounted.current || fresh.agent.id !== baseAgent.id) return undefined
              serverRef.current = fresh.agent
              setServerAgent(fresh.agent)
              callbacksRef.current.onAdoptDetail(fresh)
              if (!samePatchFieldsChangedExternally(baseAgent, fresh.agent, entry.patch)) {
                const replayWrite: AgentWrite = {
                  ...attemptWrite,
                  body: { ...entry.patch, baseRevision: fresh.agent.revision, requestId: newRequestId() },
                }
                entry.write = replayWrite
                entry.baseAgent = fresh.agent
                return await execute(replayWrite, true)
              }
            } catch {
              // Fall through to standard conflict reporting.
            }
          }
          throw error
        }
      }

      try {
        const saved = await execute(entry.write, false)
        if (!mounted.current) return
        inFlightRef.current = null
        setInFlightPatch(undefined)
        if (entry.source === 'manual') setManualSaving(false)
        if (saved) {
          applySavedLocally(saved)
          latestSaved = saved
          accumulatedPatch = mergeSettingsPatches(accumulatedPatch, entry.patch)
          void callbacksRef.current.onAdopt(saved, entry.patch)
          for (const resolve of entry.resolvers) resolve(saved)
        } else {
          for (const resolve of entry.resolvers) resolve(undefined)
        }
      } catch (error) {
        if (!mounted.current) return
        const outcome = writeOutcome(error)
        inFlightRef.current = null
        if (entry.source === 'manual') setManualSaving(false)
        if (outcome.kind === 'unknown') {
          const pendingResolvers = entry.resolvers
          entry.resolvers = []
          heldEntryRef.current = entry
          setNotice({ write: entry.write, ...outcome })
          for (const resolve of pendingResolvers) resolve(undefined)
          // Keep queued items untouched so they drain once the user confirms via retry.
          return
        }
        // Roll back the failed optimistic patch; drop queued items only on hard conflict so stale updates don't clobber.
        setInFlightPatch(undefined)
        setNotice({ write: entry.write, ...outcome })
        for (const resolve of entry.resolvers) resolve(undefined)
        if (outcome.kind === 'conflict') {
          const takeQueued = (): QueuedEntry | null => {
            const current = queuedRef.current
            queuedRef.current = null
            return current
          }
          const dropped = takeQueued()
          if (dropped) {
            setQueuedPatch(undefined)
            for (const resolve of dropped.resolvers) resolve(undefined)
          }
          callbacksRef.current.onConflictReload()
          return
        }
      }
    }
    if (latestSaved && accumulatedPatch && mounted.current) {
      callbacksRef.current.onDrained(latestSaved, accumulatedPatch)
      flashJustSaved()
    }
  }, [api, applySavedLocally, flashJustSaved])

  const submit = useCallback(
    (patch: SettingsPatch, source: PatchSource): Promise<CustomAgent | undefined> => {
      if (disabledRef.current || heldEntryRef.current || Object.keys(patch).length === 0) return Promise.resolve(undefined)
      return new Promise<CustomAgent | undefined>(resolve => {
        if (queuedRef.current) {
          queuedRef.current = {
            patch: mergeSettingsPatches(queuedRef.current.patch, patch),
            source: queuedRef.current.source === 'manual' || source === 'manual' ? 'manual' : 'auto',
            resolvers: [...queuedRef.current.resolvers, resolve],
          }
        } else {
          queuedRef.current = { patch: { ...patch }, source, resolvers: [resolve] }
        }
        setQueuedPatch(queuedRef.current.patch)
        void flush()
      })
    },
    [flush],
  )

  const enqueue = useCallback((patch: SettingsPatch) => submit(patch, 'auto'), [submit])
  const commitManual = useCallback((patch: SettingsPatch) => submit(patch, 'manual'), [submit])

  const retry = useCallback(async (): Promise<CustomAgent | undefined> => {
    const heldEntry = heldEntryRef.current
    if (!heldEntry || inFlightRef.current) return undefined
    inFlightRef.current = heldEntry
    if (heldEntry.source === 'manual') setManualSaving(true)
    setNotice({ write: heldEntry.write, phase: 'saving' })
    try {
      const saved = await api<CustomAgent>(heldEntry.write.path, { method: 'PATCH', body: heldEntry.write.body })
      if (!mounted.current) return undefined
      inFlightRef.current = null
      heldEntryRef.current = null
      setInFlightPatch(undefined)
      if (heldEntry.source === 'manual') setManualSaving(false)
      setNotice(null)
      applySavedLocally(saved)
      void callbacksRef.current.onAdopt(saved, heldEntry.patch)
      for (const resolve of heldEntry.resolvers) resolve(saved)
      if (queuedRef.current) {
        void flush()
      } else {
        callbacksRef.current.onDrained(saved, heldEntry.patch)
        flashJustSaved()
      }
      return saved
    } catch (error) {
      if (!mounted.current) return undefined
      const outcome = writeOutcome(error)
      inFlightRef.current = null
      if (heldEntry.source === 'manual') setManualSaving(false)
      if (outcome.kind === 'unknown') {
        setNotice({ write: heldEntry.write, ...outcome })
        return undefined
      }
      heldEntryRef.current = null
      setInFlightPatch(undefined)
      setNotice({ write: heldEntry.write, ...outcome })
      for (const resolve of heldEntry.resolvers) resolve(undefined)
      if (outcome.kind === 'conflict') callbacksRef.current.onConflictReload()
      return undefined
    }
  }, [api, applySavedLocally, flashJustSaved, flush])

  const clearNotice = useCallback(() => {
    setNotice(previous => (previous && 'kind' in previous && previous.kind === 'unknown' ? previous : null))
  }, [])

  const reset = useCallback(() => {
    if (heldEntryRef.current) return
    clearTimeout(savedTimerRef.current)
    setNotice(null)
    setJustSaved(false)
  }, [])

  const effectiveAgent = useMemo(
    () => applySettingsPatch(applySettingsPatch(latestServer, inFlightPatch), queuedPatch),
    [latestServer, inFlightPatch, queuedPatch],
  )
  const held = notice !== null && 'kind' in notice && notice.kind === 'unknown'
  const syncing = inFlightPatch !== undefined || queuedPatch !== undefined

  return {
    effectiveAgent,
    serverAgent: latestServer,
    manualSaving,
    syncing,
    justSaved,
    held,
    notice,
    enqueue,
    commitManual,
    retry,
    clearNotice,
    reset,
  }
}
