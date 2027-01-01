import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  type AppSnapshot,
  type AttachmentRef,
  type HostCatalog,
  type ModelRef,
  type FileMention,
  type TaskDetail,
  type WorkItemStartAnswer,
  type WorktreeStart,
} from '@latch-code/protocol'
import {
  fromInput,
  ApiError,
  inlineError,
  newRequestId,
  readPendingMap,
  submissionRequest,
  submissionTargetKey,
  targetKeyFor,
  writePendingEntry,
  type PendingSubmission,
  type SubmissionTargetKey,
} from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { createDraftStore } from './draftStore.ts'
import {
  cliStartMode,
  draftStart,
  findHarness,
  harnessPicks,
  pinnedChoice,
  readChoice,
  readWorktreeHabit,
  resolveChoice,
  startChoices,
  withOwnDefault,
  withServicePick,
  writeChoice,
  writeWorktreeHabit,
  worktreeProject,
  type ComposerChoice,
  type DraftPick,
} from '../composerChoice.ts'
import { forkedChoice, type ForkSource } from '../forkChoice.ts'
import { withConfirmation } from '../core/confirmations.ts'
import { saveOfferedPreset } from '../core/offeredHarness.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import {
  abandonSubmission,
  confirmsSubmission,
  endFlight,
  isFlightKey,
  markFlight,
  readFlight,
  readFlights,
  readPendingReason,
  releaseStored,
  unconfirmedReason,
  writePendingReason,
  type SendingMessage,
} from '../core/sendingMessage.ts'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { peekLocalAttachmentRefs } from '../preview/mediaCache.ts'

const COPY = defineCopy(
  {
    cannotStore: '无法保存待发送内容。请允许浏览器存储后重试，避免断线时重复提交。',
    pendingRestricted: '还有一条提交未确认。请在这台 Mac 上用具备完整权限的 Latch 处理后再发送。',
    outsideSelection: '引用的文件不在所选仓库中。请勾选对应仓库，或移除文件引用后再发送。',
  },
  {
    cannotStore:
      'Could not save the outgoing message. Allow browser storage and try again to avoid sending it twice if the connection drops.',
    pendingRestricted:
      'A submission is still unconfirmed. Open Latch on the host computer with full access to resolve it before sending again.',
    outsideSelection:
      'A referenced file is outside the selected repositories. Select its repository or remove the reference before sending.',
  },
)

/**
 * A new session forked from another. `choice`: what it borrows from its source and what the person picks in the draft,
 * for this draft only; the source's engine may be one the person never picked here, so it stays out of what this device
 * remembers. `source`: what the source ran with, kept where the draft's Harness offers it.
 */
/** A fork's draft; without `upToMessageId` it is 从这里编辑 on the source's first message (`editOf`). */
export type ForkDraft = { taskId: string; upToMessageId?: string } & {
  /** The same conversation going on with another Harness, not a branch of it. */
  moved?: true
  /** With `moved`: only the note the Harness being left wrote goes across (`upToMessageId` is that reply). */
  brief?: true
  title?: string
  choice?: Partial<ComposerChoice>
  source?: ForkSource
}

/** Past the Host's own process start, session setup and steer bounds, so the Host's definitive answer arrives first. */
const SUBMISSION_TIMEOUT_MS = 150_000
const FLIGHT_RENEW_MS = 10_000

const restoredChoice = (pending: PendingSubmission): Partial<ComposerChoice> => ({
  ...(pending.mode ? { mode: pending.mode } : {}),
  ...(pending.harnessId ? { harnessId: pending.harnessId } : {}),
  ...(pending.workspaceId ? { workspaceId: pending.workspaceId } : {}),
  ...(pending.model ? { model: pending.model } : {}),
  ...(pending.config?.length ? { config: Object.fromEntries(pending.config.map(pick => [pick.configId, pick.value])) } : {}),
})

const without = <T>(set: ReadonlySet<T>, id: T): ReadonlySet<T> => {
  if (!set.has(id)) return set
  const next = new Set(set)
  next.delete(id)
  return next
}

const storedOwnsInput = (pending: PendingSubmission, selectedId: string | null, creating: boolean): boolean =>
  pending.sessionId === undefined ? selectedId === null && (pending.pluginCreation === true) === creating : selectedId === pending.sessionId

function isTaskDetail(value: unknown): value is TaskDetail {
  if (!value || typeof value !== 'object') return false
  const detail = value as Partial<TaskDetail>
  return (
    typeof detail.summary?.id === 'string'
    && Array.isArray(detail.messages)
    && Array.isArray(detail.approvals)
    && typeof detail.liveText === 'string'
  )
}

/**
 * Draft, composer choice and per-target unconfirmed submissions of this device.
 * Each session (and new-session / creator draft) holds its own submission state independently:
 * a slow or unconfirmed send in one session never locks or spins another session's composer.
 * A submission is stored before it is sent and cleared only once the Host answers definitively,
 * so a retry repeats the identical request.
 */
/** This page's unconfirmed submissions, also when browser storage cannot hold them (for 设置 › 设备). */
let heldHereMap: ReadonlyMap<string, PendingSubmission> = new Map()
export const heldSubmissions = (): PendingSubmission[] => [...heldHereMap.values()]
export const heldSubmission = (): PendingSubmission | null => heldHereMap.values().next().value ?? null

export interface StartDisplay {
  owner: string
  choice: ComposerChoice
  catalog: HostCatalog
}

export interface SubmitOriginTarget {
  stay?: true
  selectedId: string | null
  prompt: string
  conversationRefIds?: string[]
}

export function useSubmission({
  draftWorkspace,
  snapshot,
  detail,
  access,
  selectedId,
  atStart,
  creating,
  creatorAllowed,
  select,
  adoptDetail,
  refresh,
  waitSync,
  onSent,
  onRefused,
  onReleased,
  onSettledElsewhere,
  onRefusedDraft,
}: {
  draftWorkspace?: string | null | undefined
  snapshot: AppSnapshot
  detail?: TaskDetail | null
  access: Pick<DeviceAccess, 'legacy' | 'local'>
  selectedId: string | null
  /** Whether Code still has the new-session input open, including under settings or the board. */
  atStart: () => boolean
  creating: boolean
  creatorAllowed: boolean
  select: (id: string | null, initialDetail?: TaskDetail) => void
  /** Applies a fresh detail returned with an accepted prompt for the open session without another round trip. */
  adoptDetail?: (detail: TaskDetail) => boolean
  refresh: () => Promise<void>
  /** Awaits the sync already started by `select`, avoiding a second back-to-back full sync. */
  waitSync?: () => Promise<void>
  onSent: (
    sessionId: string,
    submission: PendingSubmission,
    result: { foreground: boolean; consumedDraft: boolean; startDisplay?: StartDisplay; memoryRefused?: string },
  ) => void
  /** A definitive refusal; `resent`, a prompt that never sat in the input. Return true when a dedicated recovery UI owns its explanation. */
  onRefused?: (sessionId: string, error: unknown, resent?: Pick<PendingSubmission, 'prompt' | 'teamRequest' | 'sendAt'>) => boolean | void
  /**
   * The Host says, for certain, that this submission was not delivered: the person released its attachments
   * (`attachment-released`). `restored`: its text is back in the input on screen; otherwise the caller keeps it.
   */
  onReleased?: (submission: PendingSubmission, restored: boolean) => void
  /** Another window of this device settled the stored submission; clear its local draft and uploads here too. */
  onSettledElsewhere?: (submission: PendingSubmission) => void
  /** A definitive refusal after the person navigated away from the target that owned the draft. */
  onRefusedDraft?: (submission: PendingSubmission) => void
}) {
  const api = useApi()
  const deviceId = snapshot.device.id
  const catalog = snapshot.catalog
  const pendingKey = `latch.pending.${storageScope(api)}.${deviceId}`
  const currentTarget = targetKeyFor(selectedId, creating)
  const [draftStore] = useState(createDraftStore)
  const setDraft = draftStore.set
  const [fork, setFork] = useState<ForkDraft | null>(null)
  const seedFork = useCallback(
    (next: ForkDraft | null) => {
      const id = next?.choice?.harnessId
      setFork(next && id && findHarness(catalog, id)?.account ? { ...next, choice: { ...next.choice, accountId: id } } : next)
    },
    [catalog],
  )
  const [heldByTarget, setHeldByTarget] = useState<ReadonlyMap<SubmissionTargetKey, PendingSubmission>>(() => new Map())
  const heldByTargetRef = useRef(heldByTarget)
  heldByTargetRef.current = heldByTarget
  const settledElsewhereRef = useRef(onSettledElsewhere)
  settledElsewhereRef.current = onSettledElsewhere
  const [loadedPendingKey, setLoadedPendingKey] = useState(pendingKey)
  const creatorAccess = useRef({ pendingKey, creatorAllowed })
  if (creatorAccess.current.pendingKey !== pendingKey || creatorAccess.current.creatorAllowed !== creatorAllowed)
    creatorAccess.current = { pendingKey, creatorAllowed }
  const creatorAccessAtRender = creatorAccess.current
  const canShowCreator = creatorAllowed && loadedPendingKey === pendingKey
  const visibleHeld = useCallback(
    (target: SubmissionTargetKey): PendingSubmission | null => {
      const entry = heldByTarget.get(target) ?? null
      return entry?.pluginCreation && !canShowCreator ? null : entry
    },
    [heldByTarget, canShowCreator],
  )
  const pending = visibleHeld(currentTarget)
  const allPending = useMemo(
    () => [...heldByTarget.values()].filter(item => !item.pluginCreation || canShowCreator),
    [heldByTarget, canShowCreator],
  )
  useEffect(() => {
    heldHereMap = heldByTarget
    return () => {
      heldHereMap = new Map()
    }
  }, [heldByTarget])
  const [sendingTargets, setSendingTargets] = useState<ReadonlySet<SubmissionTargetKey>>(() => new Set())
  const sending = sendingTargets.has(currentTarget)
  const [outgoingByTarget, setOutgoingByTarget] = useState<ReadonlyMap<SubmissionTargetKey, SendingMessage>>(() => new Map())
  const [acceptedBySession, setAcceptedBySession] = useState<ReadonlyMap<string, SendingMessage>>(() => new Map())
  // Later tail pages can omit the confirmed row. Retire its placeholder as soon as the Host has shown it.
  const acceptedHere = detail && acceptedBySession.get(detail.summary.id)
  useLayoutEffect(() => {
    if (!detail || !acceptedHere || !confirmsSubmission(detail, acceptedHere.submission)) return
    setAcceptedBySession(previous => {
      if (previous.get(detail.summary.id) !== acceptedHere) return previous
      const next = new Map(previous)
      next.delete(detail.summary.id)
      return next
    })
  }, [detail, acceptedHere])
  // What was shown ahead of the Host's own page goes when this device may see less: each session is read again.
  const readsPrivate = snapshot.device.dataScope === 'all'
  useEffect(() => {
    if (!readsPrivate) setAcceptedBySession(previous => (previous.size > 0 ? new Map() : previous))
  }, [readsPrivate])
  const [lastAcceptedStart, setLastAcceptedStart] = useState<SendingMessage | null>(null)
  const visibleOutgoing = useCallback(
    (target: SubmissionTargetKey, sessionId: string | null): SendingMessage | null => {
      const raw = outgoingByTarget.get(target) ?? (sessionId !== null ? acceptedBySession.get(sessionId) : undefined) ?? null
      return raw?.submission.pluginCreation && !canShowCreator ? null : raw
    },
    [outgoingByTarget, acceptedBySession, canShowCreator],
  )
  const sendingMessage = visibleOutgoing(currentTarget, selectedId)
  /** Why each unconfirmed submission is still unconfirmed after this page's last try, keyed by requestId. */
  const [reasonsByRequest, setReasonsByRequest] = useState<ReadonlyMap<string, string>>(() => new Map())
  const pendingReason = pending ? (reasonsByRequest.get(pending.requestId) ?? '') : ''
  /** Requests another window of this device is actively sending or retrying right now. */
  const [elsewhereRequests, setElsewhereRequests] = useState<ReadonlySet<string>>(() => new Set())
  const sendingElsewhere = pending !== null && elsewhereRequests.has(pending.requestId)
  const sendingTargetsRef = useRef(new Set<SubmissionTargetKey>())
  const inFlightRequestsRef = useRef(new Set<string>())
  const mounted = useRef(true)
  const destination = useRef({ selectedId, creating, epoch: 0 })
  if (destination.current.selectedId !== selectedId || destination.current.creating !== creating)
    destination.current = { selectedId, creating, epoch: destination.current.epoch + 1 }
  const requestOrigins = useRef(
    new Map<
      string,
      {
        target: SubmissionTargetKey
        epoch: number
        consumedDraft: boolean
        stay: boolean
        startDisplay?: StartDisplay
        attachments?: AttachmentRef[]
      }
    >(),
  )
  /** A new session started now stays in the background: the person started it from the board's 新建. */
  const stayRef = useRef(false)
  const setStay = useCallback((on: boolean) => {
    stayRef.current = on
  }, [])
  /** A new session started now is another session of this 待办 (再开一个 on its page). */
  const itemRef = useRef<{ id: string; revision: number; suggestedTree?: boolean } | null>(null)
  const setItem = useCallback((item: { id: string; revision: number; suggestedTree?: boolean } | null) => {
    itemRef.current = item
  }, [])
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      destination.current.epoch++
    }
  }, [])
  const [errorsByTarget, setErrorsByTarget] = useState<ReadonlyMap<SubmissionTargetKey, { text: string; code?: string }>>(() => new Map())
  const currentError = errorsByTarget.get(currentTarget)
  const error = currentError?.text ?? ''
  const errorCode = currentError?.code
  const setError = useCallback(
    (text: string, target: SubmissionTargetKey = currentTarget, code?: string) => {
      setErrorsByTarget(previous => {
        const existing = previous.get(target)
        if (!text) {
          if (!existing) return previous
          const next = new Map(previous)
          next.delete(target)
          return next
        }
        if (existing?.text === text && existing.code === code) return previous
        return new Map(previous).set(target, { text, ...(code ? { code } : {}) })
      })
    },
    [currentTarget],
  )
  const refuse = useCallback((target: SubmissionTargetKey, cause: unknown, text = inlineError(cause)) => {
    setErrorsByTarget(previous => {
      if (!text) {
        if (!previous.has(target)) return previous
        const next = new Map(previous)
        next.delete(target)
        return next
      }
      const code = cause instanceof ApiError ? cause.code : undefined
      return new Map(previous).set(target, { text, ...(code ? { code } : {}) })
    })
  }, [])
  const [stored, setStored] = useState<Partial<ComposerChoice> | null>(() => {
    const prior = readChoice(api, deviceId)
    if (draftWorkspace) return { ...prior, workspaceId: draftWorkspace, projectSkipped: draftWorkspace === 'default' }
    // Older drafts used the stored choice. Never silently discard it while their text survives.
    if (
      draftWorkspace === undefined
      && prior?.workspaceId
      && prior.workspaceId !== 'default'
      && catalog
      && !catalog.workspaces.some(row => row.id === prior.workspaceId && row.unavailable === undefined)
    ) {
      const { workspaceId: _removed, ...rest } = prior
      return rest
    }
    return prior
  })
  const [draftPick, setDraftPick] = useState<DraftPick | null>(null)
  const { legacy, local } = access
  // Before an explicit choice, remember the automatic place that was visible when work began.
  // Reading the live draft here does not subscribe the whole shell to each keystroke.
  const intended = useMemo(
    () =>
      draftWorkspace && (!stored?.workspaceId || (stored.workspaceId === 'default' && !stored.projectSkipped))
        ? { ...stored, workspaceId: draftWorkspace, projectSkipped: draftWorkspace === 'default' }
        : stored,
    [draftWorkspace, stored],
  )
  const start = useMemo(() => draftStart(catalog, intended, draftPick, { legacy, local }), [catalog, intended, draftPick, legacy, local])
  // A catalog update is not consent to send this project's draft to the next available folder.
  const missingWorkspace =
    catalog
    && intended?.workspaceId
    && intended.workspaceId !== 'default'
    && !catalog.workspaces.some(row => row.id === intended.workspaceId && row.unavailable === undefined)
      ? intended.workspaceId
      : undefined
  const remembered = useMemo(() => {
    const resolved = resolveChoice(catalog, start)
    return missingWorkspace ? { ...resolved, workspaceId: missingWorkspace, projectSkipped: false } : resolved
  }, [catalog, start, missingWorkspace])
  const borrowed = fork?.choice
  const forkSource = fork?.source
  const forked = useMemo(
    () => (borrowed ? forkedChoice(catalog, start, borrowed, forkSource) : undefined),
    [catalog, start, borrowed, forkSource],
  )
  const picked = forked?.choice ?? remembered
  const creatorPending = visibleHeld('creator')
  let choice: ComposerChoice = creating ? { ...picked, mode: 'agent', workspaceId: 'default' } : picked
  // While locked, show the original launch options even if this computer's pin has changed.
  if (creating && creatorPending?.pluginCreation) {
    const { harnessId, model, config } = restoredChoice(creatorPending)
    const harness = findHarness(catalog, harnessId)
    choice = { mode: 'agent', harnessId, model, config, workspaceId: 'default' }
    if (harness?.capabilities.models.owner === 'harness' && model) choice.config = withServicePick(config, model)
  }
  /** Model switches chosen for existing sessions; sent with that session's next prompt. */
  const [overrides, setOverrides] = useState<Record<string, ModelRef>>({})
  /**
   * The draft starts in a new worktree: picked for this draft (null when turned off), and it counts only while the
   * draft's project can have one. Without a pick, a project whose last new session on this device started in a worktree
   * starts the next one in a new worktree from the current commit too (remembered across reloads by
   * `readWorktreeHabit`); the control shows it, so it never goes unseen.
   */
  const [worktreePicked, setWorktreePicked] = useState<{ projectId: string | undefined; start: WorktreeStart | null } | null>(null)
  const [worktreeHabit, setWorktreeHabit] = useState<ReadonlySet<string>>(() => new Set(readWorktreeHabit(api, deviceId)))
  // A start point names this project's branches and worktrees: it counts only for the project it was picked in, and
  // what is remembered is only whether to use one, from the current commit.
  const worktreeStart =
    worktreePicked && worktreePicked.projectId === choice.workspaceId
      ? worktreePicked.start
      : choice.workspaceId !== undefined && worktreeHabit.has(choice.workspaceId)
        ? ({ from: 'head' } as const)
        : null
  const worktree = worktreeStart && worktreeProject(catalog, choice, fork !== null, worktreeStart) ? worktreeStart : undefined
  const setWorktree = (start: WorktreeStart | undefined) => {
    setWorktreePicked({ projectId: choice.workspaceId, start: start ?? null })
    const target = targetKeyFor(null, false)
    const refusal = errorsByTarget.get(target)
    if (refusal?.code === 'worktree-selection-changed' || refusal?.text === COPY.outsideSelection) setError('', target)
  }
  // A parked direct start keeps its own transient picks. Only the usual device preferences survive a reload.
  const parkedPicks = useRef(new Map<string, { stored: typeof stored; draft: typeof draftPick; tree: typeof worktreePicked }>())
  useLayoutEffect(() => {
    parkedPicks.current.clear()
  }, [pendingKey, snapshot.device.dataScope, snapshot.device.scopes.includes('view'), snapshot.device.scopes.includes('run')])
  const canSwitchStart = () =>
    !itemRef.current
    && !stayRef.current
    && !fork
    && !creating
    && !sendingTargetsRef.current.has('new')
    && !heldByTargetRef.current.has('new')
  const switchStart = (current: string, next: string, parked: string[]) => {
    const picks = parkedPicks.current
    const restored = picks.get(next)
    for (const id of picks.keys()) if (!parked.includes(id)) picks.delete(id)
    if (parked.includes(current)) picks.set(current, { stored, draft: draftPick, tree: worktreePicked })
    const prior = restored ? restored.stored : stored
    const updated = { ...prior, workspaceId: next, projectSkipped: next === 'default' }
    setStored(updated)
    writeChoice(api, deviceId, { ...updated, mode: updated.mode ?? remembered.mode })
    setDraftPick(restored?.draft ?? null)
    setWorktreePicked(restored?.tree ?? null)
    setError('', 'new')
  }

  /** Sessions whose next prompt starts a new context, as chosen on this device; nothing is sent until that prompt. */
  const [clearing, setClearing] = useState<ReadonlySet<string>>(() => new Set())

  const updateChoice = (patch: Partial<ComposerChoice>) => {
    if (
      patch.harnessId !== undefined
      || patch.model !== undefined
      || patch.mode !== undefined
      || patch.workspaceId !== undefined
      || patch.config !== undefined
    ) {
      setError('', creating ? 'creator' : 'new')
    }
    const target = patch.harnessId
    if (target !== undefined) {
      const account = findHarness(catalog, target)?.account
      patch = { ...patch, accountId: account ? target : undefined }
      if (account && target !== choice.harnessId && !('config' in patch)) {
        const saved = harnessPicks(choice, target)
        patch = { ...patch, ...saved, config: saved.config ?? withOwnDefault(undefined) }
      }
    }
    if (fork?.choice) {
      const forkPatch = patch
      setFork(previous => {
        if (!previous?.choice) return previous
        // A person picking another place or Harness leaves the source's mode behind, and another Harness takes what
        // maps from the source afresh: the picks made in this draft were for the one before.
        const { mode: _source, ...rest } = previous.choice
        const { config: _config, model: _model, otherPicks: _others, ...place } = rest
        const moved = forkPatch.harnessId !== undefined && forkPatch.harnessId !== previous.choice.harnessId
        const base = moved ? place : forkPatch.workspaceId || forkPatch.harnessId ? rest : previous.choice
        return { ...previous, choice: { ...base, ...forkPatch } }
      })
      // What is picked in a fork's draft is for that draft; only a Harness or project chosen in it is remembered.
      const { config: _config, model: _model, otherPicks: _others, ...remember } = patch
      if (!Object.keys(remember).length) return
      patch = remember
    }
    // A Harness's options are its own: another Harness starts on what was last picked for it, else its defaults.
    if (patch.harnessId !== undefined && patch.harnessId !== remembered.harnessId && !('config' in patch))
      patch = { ...patch, ...harnessPicks(remembered, patch.harnessId) }
    if (pinnedChoice(catalog, { legacy, local })) {
      const { harnessId, model, ...rest } = patch
      const pickedHarness = harnessId ?? remembered.harnessId
      const changesConfig = harnessId !== undefined || 'config' in rest
      if (changesConfig || model) {
        setDraftPick(previous => ({
          ...previous,
          ...(pickedHarness ? { harnessId: pickedHarness } : {}),
          ...(harnessId !== undefined ? { accountId: rest.accountId } : {}),
          ...(model ? { model } : {}),
          ...(changesConfig ? { config: rest.config } : {}),
        }))
      }
      const kept = {
        ...stored,
        ...(changesConfig && pickedHarness ? { harnessId: pickedHarness, ...harnessPicks(stored ?? {}, pickedHarness) } : {}),
        ...rest,
      }
      setStored(kept)
      writeChoice(api, deviceId, { ...kept, mode: kept.mode ?? remembered.mode })
      return
    }
    // Keep the remembered model when a harness without host models is picked, so switching back restores it.
    const next = { ...stored, ...remembered, ...patch }
    setStored(next)
    writeChoice(api, deviceId, missingWorkspace && next.workspaceId === missingWorkspace ? next : resolveChoice(catalog, next))
  }

  useEffect(() => {
    const map = readPendingMap(pendingKey) as Map<SubmissionTargetKey, PendingSubmission>
    setLoadedPendingKey(pendingKey)
    setHeldByTarget(map)
    const reasons = new Map<string, string>()
    const outgoing = new Map<SubmissionTargetKey, SendingMessage>()
    const restoredOverrides: Record<string, ModelRef> = {}
    const now = Date.now()
    for (const [slot, item] of map) {
      const reason = readPendingReason(pendingKey, item.requestId)
      if (reason) reasons.set(item.requestId, reason)
      if (!item.queue && !item.steer) {
        outgoing.set(slot, { submission: item, sessionId: item.sessionId ?? null, state: 'unknown', startedAt: now })
      }
      if (item.sessionId !== undefined && item.model) restoredOverrides[item.sessionId] = item.model
    }
    setReasonsByRequest(reasons)
    setOutgoingByTarget(outgoing)
    setAcceptedBySession(new Map())
    setLastAcceptedStart(null)
    if (Object.keys(restoredOverrides).length) setOverrides(previous => ({ ...previous, ...restoredOverrides }))
    const active = map.get(targetKeyFor(selectedId, creating))
    // A prompt sent again was never the input's text, so it does not take the input over on a reload.
    if (active && (!active.pluginCreation || creatorAllowed) && fromInput(active) && storedOwnsInput(active, selectedId, creating)) {
      setDraft(active.prompt)
      const from = active.forkOf ?? active.editOf
      setFork(from ? { ...from, choice: restoredChoice(active) } : null)
      setWorktreePicked(
        active.worktree ? { projectId: active.workspaceId, start: active.worktree === true ? { from: 'head' } : active.worktree } : null,
      )
    }
    const newPending = map.get('new')
    if (newPending && !newPending.forkOf && !newPending.editOf && !newPending.pluginCreation) {
      const restored = restoredChoice(newPending)
      setStored(previous => ({ ...previous, ...restored }))
      // Under a pin too, what shows is what this unconfirmed request carries.
      setDraftPick({
        ...(newPending.harnessId ? { harnessId: newPending.harnessId } : {}),
        ...(newPending.model ? { model: newPending.model } : {}),
        ...(restored.config ? { config: restored.config } : {}),
      })
    }
  }, [pendingKey])

  // Another window's send or retry: no 放弃 here for that specific request until it ends or its mark runs out.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      clearTimeout(timer)
      const now = Date.now()
      const flights = readFlights(pendingKey, now)
      const external = new Set<string>()
      let soonest = Infinity
      for (const [requestId, until] of flights) {
        if (inFlightRequestsRef.current.has(requestId)) continue
        external.add(requestId)
        if (until < soonest) soonest = until
      }
      setElsewhereRequests(previous => {
        if (previous.size === external.size && [...external].every(id => previous.has(id))) return previous
        return external
      })
      if (soonest < Infinity) timer = setTimeout(check, Math.max(50, soonest - now + 50))
    }
    check()
    const onStorage = (event: StorageEvent) => {
      if (isFlightKey(event.key, pendingKey)) check()
    }
    window.addEventListener('storage', onStorage)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('storage', onStorage)
    }
  }, [pendingKey])

  // Another window of this device stored or settled a target's submission: reconcile only targets not in flight here.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== pendingKey) return
      const storedMap = readPendingMap(pendingKey) as Map<SubmissionTargetKey, PendingSubmission>
      const settledElsewhere: PendingSubmission[] = []
      for (const [slot, previousItem] of heldByTargetRef.current) {
        if (sendingTargetsRef.current.has(slot)) continue
        if (storedMap.get(slot)?.requestId !== previousItem.requestId) settledElsewhere.push(previousItem)
      }
      setHeldByTarget(previous => {
        const next = new Map<SubmissionTargetKey, PendingSubmission>()
        for (const [slot, item] of previous) {
          if (sendingTargetsRef.current.has(slot)) next.set(slot, item)
        }
        for (const [slot, item] of storedMap) {
          if (!sendingTargetsRef.current.has(slot)) next.set(slot, item)
        }
        if (next.size === previous.size && [...next].every(([slot, item]) => previous.get(slot)?.requestId === item.requestId))
          return previous
        return next
      })
      setOutgoingByTarget(previous => {
        const next = new Map<SubmissionTargetKey, SendingMessage>()
        for (const [slot, message] of previous) {
          if (sendingTargetsRef.current.has(slot)) next.set(slot, message)
        }
        const now = Date.now()
        for (const [slot, item] of storedMap) {
          if (sendingTargetsRef.current.has(slot) || item.queue || item.steer) continue
          const existing = previous.get(slot)
          next.set(
            slot,
            existing && existing.submission.requestId === item.requestId
              ? existing
              : { submission: item, sessionId: item.sessionId ?? null, state: 'unknown', startedAt: now },
          )
        }
        return next
      })
      setReasonsByRequest(previous => {
        const next = new Map(previous)
        for (const [slot, item] of storedMap) {
          if (sendingTargetsRef.current.has(slot)) continue
          const reason = readPendingReason(pendingKey, item.requestId)
          if (reason) next.set(item.requestId, reason)
        }
        for (const id of [...next.keys()]) {
          if (!inFlightRequestsRef.current.has(id) && ![...storedMap.values()].some(item => item.requestId === id)) next.delete(id)
        }
        return next
      })
      for (const previousItem of settledElsewhere) {
        if (!fromInput(previousItem)) continue
        if (mounted.current && storedOwnsInput(previousItem, destination.current.selectedId, destination.current.creating))
          setDraft(current => (current.trim() === previousItem.prompt.trim() ? '' : current))
        settledElsewhereRef.current?.(previousItem)
      }
    }
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
    }
  }, [pendingKey])

  const setSendingTarget = (target: SubmissionTargetKey, active: boolean) => {
    if (active) sendingTargetsRef.current.add(target)
    else sendingTargetsRef.current.delete(target)
    setSendingTargets(previous => {
      if (active) {
        if (previous.has(target)) return previous
        const next = new Set(previous)
        next.add(target)
        return next
      }
      return without(previous, target)
    })
  }

  /**
   * A preset chosen before it has a definition gets one now. It runs nothing, and comes before the submission is stored,
   * so a retry repeats a request the Host can accept. Saved by another window meanwhile is saved.
   */
  const saveOfferedHarness = async (target: SubmissionTargetKey): Promise<boolean> => {
    const presetId = catalog?.harnesses.find(item => item.id === choice.harnessId)?.offer?.presetId
    if (presetId === undefined) return true
    setSendingTarget(target, true)
    setError('', target)
    try {
      await saveOfferedPreset(api, presetId)
      return true
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'presence-unavailable') void refresh()
      refuse(target, cause)
      return false
    } finally {
      setSendingTarget(target, false)
    }
  }

  /**
   * Sends the draft, retries a pending submission with its own requestId, or (`resend`) sends a prompt of the open
   * session again as a new turn with a new requestId, leaving the draft alone. `followUp`: the session runs, so the draft
   * waits in the queue, or goes into the running turn when its harness takes that.
   */
  const submit = async (
    retry?: PendingSubmission,
    resend?: Pick<PendingSubmission, 'prompt' | 'teamRequest' | 'sendAt'>,
    followUp?: 'queue' | 'steer',
    attachmentIds?: string[],
    fileRefs?: FileMention[],
    pluginCreation = false,
    teamSplit?: Pick<PendingSubmission, 'acceptance' | 'teamPresetId' | 'autoTeam' | 'autoTeamAgents' | 'autoTeamEdits'>,
    originTarget?: SubmitOriginTarget,
  ): Promise<boolean> => {
    const targetSessionId = retry ? (retry.sessionId ?? null) : (originTarget?.selectedId ?? selectedId)
    const targetPrompt = originTarget ? originTarget.prompt : draftStore.get()
    const target: SubmissionTargetKey = retry ? submissionTargetKey(retry) : targetKeyFor(targetSessionId, pluginCreation)
    if (sendingTargetsRef.current.has(target) || (!retry && resend === undefined && !targetPrompt.trim() && !attachmentIds?.length))
      return false
    if (resend !== undefined && (targetSessionId === null || !resend.prompt.trim())) return false
    if (!retry && targetSessionId === null && !pluginCreation && missingWorkspace && choice.workspaceId === missingWorkspace) return false
    if (
      !retry
      && targetSessionId === null
      && worktree?.from === 'selected-head'
      && fileRefs?.some(ref => !worktree.folderIds.includes(ref.root))
    ) {
      setError(COPY.outsideSelection, target)
      return false
    }
    if (
      originTarget?.conversationRefIds?.length
      && (targetSessionId !== null || fork || itemRef.current || pluginCreation || choice.mode !== 'agent')
    )
      return false
    if (pluginCreation && (targetSessionId !== null || fork || itemRef.current || fileRefs?.length || choice.mode !== 'agent')) return false
    const creatorRequest = pluginCreation || retry?.pluginCreation === true
    const creatorRequestAllowed = () =>
      !creatorRequest || (creatorAllowed && mounted.current && creatorAccess.current === creatorAccessAtRender)
    if (!creatorRequestAllowed()) return false
    if (!retry && targetSessionId === null && !(await saveOfferedHarness(target))) return false
    if (!creatorRequestAllowed()) return false
    const override = targetSessionId === null ? undefined : overrides[targetSessionId]
    const submission: PendingSubmission =
      retry
      ?? (resend !== undefined && targetSessionId !== null
        ? {
            requestId: newRequestId(),
            ...resend,
            sessionId: targetSessionId,
            resent: true,
            ...(override ? { model: override } : {}),
            ...(followUp === 'queue'
              ? { queue: true }
              : followUp === 'steer'
                ? { steer: true }
                : clearing.has(targetSessionId)
                  ? { freshContext: true }
                  : {}),
          }
        : undefined)
      ?? (targetSessionId === null
        ? {
            requestId: newRequestId(),
            prompt: targetPrompt.trim(),
            mode: choice.mode,
            ...(originTarget?.conversationRefIds?.length ? { conversationRefIds: originTarget.conversationRefIds } : {}),
            ...(pluginCreation ? { pluginCreation: true as const } : {}),
            ...(fork
              ? fork.upToMessageId
                ? {
                    forkOf: {
                      taskId: fork.taskId,
                      upToMessageId: fork.upToMessageId,
                      ...(fork.moved ? { moved: true as const } : {}),
                      ...(fork.brief ? { brief: true as const } : {}),
                    },
                  }
                : { editOf: { taskId: fork.taskId } }
              : {}),
            ...(choice.harnessId ? { harnessId: choice.harnessId } : {}),
            ...(!pluginCreation && choice.workspaceId ? { workspaceId: choice.workspaceId } : {}),
            ...startChoices(catalog, choice, fork !== null),
            // A start the person makes here, with no mode of its own picked: the Harness's own configured mode, which
            // the Host reads back itself before it starts in it.
            ...(fork === null && !pluginCreation
              ? (mode => (mode ? { startMode: mode } : {}))(cliStartMode(findHarness(catalog, choice.harnessId), choice.config))
              : {}),
            ...(!pluginCreation && worktree ? { worktree: worktree.from === 'head' ? (true as const) : worktree } : {}),
            ...(itemRef.current && !fork
              ? {
                  itemId: itemRef.current.id,
                  itemRevision: itemRef.current.revision,
                  ...(itemRef.current.suggestedTree && !worktree ? { itemProjectFolder: true as const } : {}),
                }
              : {}),
            // Stored with the submission, so a start whose result stayed unknown still stays on the board after a reload.
            ...(stayRef.current ? { stay: true as const } : {}),
          }
        : {
            requestId: newRequestId(),
            prompt: targetPrompt.trim(),
            sessionId: targetSessionId,
            ...(override ? { model: override } : {}),
            ...(teamSplit
              ? {
                  ...(teamSplit.autoTeam ? { autoTeam: true as const } : { teamSplit: true as const }),
                  ...(teamSplit.acceptance ? { acceptance: teamSplit.acceptance } : {}),
                  ...(!teamSplit.autoTeam && teamSplit.teamPresetId ? { teamPresetId: teamSplit.teamPresetId } : {}),
                  ...(teamSplit.autoTeamAgents?.length ? { autoTeamAgents: teamSplit.autoTeamAgents } : {}),
                  ...(teamSplit.autoTeam && teamSplit.autoTeamEdits ? { autoTeamEdits: true as const } : {}),
                }
              : {}),
            ...(followUp === 'queue'
              ? { queue: true }
              : followUp === 'steer'
                ? { steer: true }
                : clearing.has(targetSessionId)
                  ? { freshContext: true }
                  : {}),
          })
    if (fileRefs?.length && !retry && resend === undefined) submission.fileRefs = fileRefs
    if (attachmentIds?.length && !retry && resend === undefined) submission.attachmentIds = attachmentIds
    // An uncertain delivery never rebinds a retry to the input currently on screen.
    const earlier = requestOrigins.current.get(submission.requestId)
    const knownAttachments =
      earlier?.attachments ?? (submission.attachmentIds?.length ? peekLocalAttachmentRefs(api, submission.attachmentIds) : undefined)
    const attachments = knownAttachments?.length ? knownAttachments : undefined
    const startDisplay =
      !retry && submission.sessionId === undefined && catalog && findHarness(catalog, choice.harnessId)?.level === 'L3'
        ? { choice, catalog, owner: snapshotAuthority(snapshot) }
        : earlier?.startDisplay
    const origin = {
      target,
      ...(startDisplay ? { startDisplay } : {}),
      ...(attachments ? { attachments } : {}),
      epoch: destination.current.epoch,
      // After a reload only the stored submission says where it came from.
      consumedDraft: earlier?.consumedDraft ?? (resend === undefined && fromInput(submission)),
      stay: earlier?.stay ?? (originTarget?.stay === true || submission.stay === true),
    }
    if (earlier && !storedOwnsInput(submission, destination.current.selectedId, destination.current.creating)) origin.epoch = earlier.epoch
    requestOrigins.current.set(submission.requestId, origin)
    // Another window of this device may have stored an unconfirmed message for this same target meanwhile;
    // for new-session starts, a hidden creator submission while restricted also holds the new-session slot.
    const storedMap = readPendingMap(pendingKey) as Map<SubmissionTargetKey, PendingSubmission>
    const hiddenCreator = target === 'new' && !creatorAccess.current.creatorAllowed ? storedMap.get('creator') : undefined
    const elsewhere = hiddenCreator ?? storedMap.get(target)
    if (elsewhere && elsewhere.requestId !== submission.requestId) {
      requestOrigins.current.delete(submission.requestId)
      if (elsewhere.pluginCreation && !creatorAccess.current.creatorAllowed) setError(COPY.pendingRestricted, target)
      const elsewhereSlot = submissionTargetKey(elsewhere)
      setHeldByTarget(previous => new Map(previous).set(elsewhereSlot, elsewhere))
      if (!elsewhere.queue && !elsewhere.steer) {
        setOutgoingByTarget(previous =>
          new Map(previous).set(elsewhereSlot, {
            submission: elsewhere,
            sessionId: elsewhere.sessionId ?? null,
            state: 'unknown',
            startedAt: Date.now(),
          }),
        )
      }
      return false
    }
    try {
      writePendingEntry(pendingKey, submission)
    } catch {
      requestOrigins.current.delete(submission.requestId)
      setError(COPY.cannotStore, target)
      return false
    }
    setSendingTarget(target, true)
    inFlightRequestsRef.current.add(submission.requestId)
    markFlight(pendingKey, submission.requestId)
    const flightTimer = setInterval(() => {
      if (inFlightRequestsRef.current.has(submission.requestId)) markFlight(pendingKey, submission.requestId)
    }, FLIGHT_RENEW_MS)
    setHeldByTarget(previous => new Map(previous).set(target, submission))
    setOutgoingByTarget(previous => {
      const next = new Map(previous)
      if (submission.queue || submission.steer) next.delete(target)
      else
        next.set(target, {
          submission,
          sessionId: submission.sessionId ?? null,
          state: 'sending',
          startedAt: Date.now(),
          ...(attachments ? { attachments } : {}),
        })
      return next
    })
    setError('', target)
    try {
      const { path, body } = submissionRequest(submission)
      const wantsDetail = !submission.queue && !submission.itemId
      // A Harness saved before confirmations is confirmed on this Mac at its first start; the same request goes again.
      const result = await withConfirmation(confirmation => {
        if (!creatorRequestAllowed()) throw new Error('Creator access changed')
        return api<{
          sessionId?: string
          queued?: { id: string }
          memoryRefused?: string
          outside?: WorkItemStartAnswer['outside']
          detail?: TaskDetail
        }>(path, {
          method: 'POST',
          body,
          timeoutMs: SUBMISSION_TIMEOUT_MS,
          ...(wantsDetail ? { include: 'detail-tail' as const } : {}),
          ...(confirmation ? { confirmation } : {}),
        })
      })
      // An Agent's chat the Host had to start anew (its home moved) answers a message with the chat that took it.
      const sessionId = result.sessionId ?? submission.sessionId
      if (sessionId === undefined) throw new Error('missing session id')
      if (!creatorRequestAllowed()) {
        // The Host supplied a receipt. Settle it without restoring private content or navigating the current page.
        releaseStored(pendingKey, submission.requestId)
        release(submission)
        return false
      }
      const acceptedDetail = isTaskDetail(result.detail) && result.detail.summary.id === sessionId ? result.detail : undefined
      const accepted: SendingMessage | null =
        submission.queue || submission.steer
          ? null
          : {
              submission,
              sessionId,
              state: 'accepted',
              startedAt: Date.now(),
              ...(attachments ? { attachments } : {}),
              ...(submission.itemId && result.outside ? { itemOutside: result.outside } : {}),
            }
      setOutgoingByTarget(previous => {
        if (previous.get(target)?.submission.requestId !== submission.requestId) return previous
        const next = new Map(previous)
        next.delete(target)
        return next
      })
      if (accepted) {
        const confirmed = acceptedDetail && confirmsSubmission(acceptedDetail, submission)
        setAcceptedBySession(previous => {
          if (confirmed && !previous.has(sessionId)) return previous
          const next = new Map(previous)
          if (confirmed) next.delete(sessionId)
          else next.set(sessionId, accepted)
          while (next.size > 16) next.delete(next.keys().next().value!)
          return next
        })
        if (submission.sessionId === undefined) setLastAcceptedStart(accepted)
      }
      const stillOnTarget =
        mounted.current
        && destination.current.selectedId === (submission.sessionId ?? null)
        && (submission.sessionId !== undefined || destination.current.creating === (submission.pluginCreation === true))
      const foreground = stillOnTarget && destination.current.epoch === origin.epoch
      // Started from the board: the draft is used up as from the home's input, but the session is not opened.
      const shown = foreground && !origin.stay && (submission.sessionId !== undefined || atStart())
      if (shown) {
        if (acceptedDetail) select(sessionId, acceptedDetail)
        else select(sessionId)
      } else if (acceptedDetail && destination.current.selectedId === sessionId) adoptDetail?.(acceptedDetail)
      if (mounted.current)
        onSent(sessionId, submission, {
          foreground: shown,
          ...(origin.startDisplay ? { startDisplay: origin.startDisplay } : {}),
          consumedDraft: origin.consumedDraft,
          ...(result.memoryRefused ? { memoryRefused: result.memoryRefused } : {}),
        })
      requestOrigins.current.delete(submission.requestId)
      releaseStored(pendingKey, submission.requestId)
      setHeldByTarget(previous => {
        if (previous.get(target)?.requestId !== submission.requestId) return previous
        const next = new Map(previous)
        next.delete(target)
        return next
      })
      setReasonsByRequest(previous => {
        if (!previous.has(submission.requestId)) return previous
        const next = new Map(previous)
        next.delete(submission.requestId)
        return next
      })
      // A resent prompt never came from the composer, so whatever is being drafted stays. Even if the person navigated
      // away and returned while the POST was in flight, the accepted prompt must not remain in the composer.
      if (origin.consumedDraft) {
        if (foreground) setDraft('')
        else if (stillOnTarget) setDraft(previous => (previous.trim() === submission.prompt.trim() ? '' : previous))
      }
      if (submission.sessionId === undefined && foreground) setFork(null)
      if (submission.sessionId === undefined && !submission.pluginCreation) {
        if (submission.workspaceId !== undefined)
          setWorktreeHabit(new Set(writeWorktreeHabit(api, deviceId, submission.workspaceId, submission.worktree !== undefined)))
        setWorktreePicked(null)
      }
      // The pick went with this session, unless another was made while a slow start was waiting.
      if (submission.sessionId === undefined) setDraftPick(current => (current === draftPick ? null : current))
      if (submission.sessionId !== undefined)
        setOverrides(previous => {
          const next = { ...previous }
          delete next[sessionId]
          return next
        })
      if (submission.freshContext) setClearing(previous => without(previous, sessionId))
      clearInterval(flightTimer)
      inFlightRequestsRef.current.delete(submission.requestId)
      endFlight(pendingKey, submission.requestId)
      setSendingTarget(target, false)
      if (shown && waitSync) await waitSync()
      else await refresh()
      return true
    } catch (cause) {
      if (!creatorRequestAllowed()) {
        // Losing access while a write was in flight does not answer whether the Host took the original request.
        setOutgoingByTarget(previous => {
          const current = previous.get(target)
          if (current?.submission.requestId !== submission.requestId) return previous
          return new Map(previous).set(target, { ...current, state: 'unknown' })
        })
        return false
      }
      const online = typeof navigator === 'undefined' || navigator.onLine !== false
      const reason = unconfirmedReason(cause, online)
      const uncertain = reason !== null
      setOutgoingByTarget(previous => {
        const current = previous.get(target)
        if (current?.submission.requestId !== submission.requestId) return previous
        const next = new Map(previous)
        if (uncertain) next.set(target, { ...current, state: 'unknown' })
        else next.delete(target)
        return next
      })
      if (!uncertain) {
        requestOrigins.current.delete(submission.requestId)
        releaseStored(pendingKey, submission.requestId)
        setHeldByTarget(previous => {
          if (previous.get(target)?.requestId !== submission.requestId) return previous
          const next = new Map(previous)
          next.delete(target)
          return next
        })
      }
      setReasonsByRequest(previous => {
        if (!reason) {
          if (!previous.has(submission.requestId)) return previous
          const next = new Map(previous)
          next.delete(submission.requestId)
          return next
        }
        return new Map(previous).set(submission.requestId, reason)
      })
      // This device's own network says nothing that should outlive it: the row says so only while it lasts.
      if (uncertain && online) writePendingReason(pendingKey, submission.requestId, reason)
      const ownsTarget = mounted.current && storedOwnsInput(submission, destination.current.selectedId, destination.current.creating)
      if (uncertain && origin.consumedDraft && ownsTarget && submission.prompt)
        setDraft(previous => (previous.trim() ? previous : submission.prompt))
      if (!uncertain && cause instanceof ApiError && cause.code === 'attachment-released' && fromInput(submission)) {
        if (ownsTarget) setDraft(previous => (previous.trim() ? previous : submission.prompt))
        onReleased?.(submission, ownsTarget)
      } else if (!uncertain && origin.consumedDraft && submission.prompt) {
        if (ownsTarget) setDraft(previous => (previous.trim() ? previous : submission.prompt))
        else onRefusedDraft?.(submission)
      }
      const handled =
        !uncertain
        && submission.sessionId !== undefined
        && onRefused?.(submission.sessionId, cause, origin.consumedDraft ? undefined : submission) === true
      // The pending card owns unknown delivery and says why; it is not a confirmed failure.
      if (cause instanceof ApiError && cause.code === 'presence-unavailable') void refresh()
      refuse(target, cause, uncertain || handled ? '' : inlineError(cause))
      return false
    } finally {
      clearInterval(flightTimer)
      inFlightRequestsRef.current.delete(submission.requestId)
      endFlight(pendingKey, submission.requestId)
      setSendingTarget(target, false)
    }
  }

  /** Lets go of one unconfirmed submission on this device, outside a send; a retry never changes its requestId. */
  const release = (submission: PendingSubmission) => {
    const target = submissionTargetKey(submission)
    requestOrigins.current.delete(submission.requestId)
    setHeldByTarget(previous => {
      if (previous.get(target)?.requestId !== submission.requestId) return previous
      const next = new Map(previous)
      next.delete(target)
      return next
    })
    setOutgoingByTarget(previous => {
      if (previous.get(target)?.submission.requestId !== submission.requestId) return previous
      const next = new Map(previous)
      next.delete(target)
      return next
    })
    setReasonsByRequest(previous => {
      if (!previous.has(submission.requestId)) return previous
      const next = new Map(previous)
      next.delete(submission.requestId)
      return next
    })
  }

  /**
   * 放弃这次提交: this device stops waiting for the Host's answer for this target. The text goes back into the input
   * when that input is on screen (`restored`); otherwise the caller keeps it as that session's draft.
   */
  const abandon = (
    targetSubmission: PendingSubmission | null = pending,
  ): { sessionId: string | null; text: string; restored: boolean } | null => {
    if (targetSubmission === null) return null
    const target = submissionTargetKey(targetSubmission)
    if (sendingTargetsRef.current.has(target) || readFlight(pendingKey, Date.now(), targetSubmission.requestId) !== null) return null
    const home = abandonSubmission(pendingKey, targetSubmission)
    release(targetSubmission)
    const restored = storedOwnsInput(targetSubmission, destination.current.selectedId, destination.current.creating)
    if (restored) setDraft(previous => (previous.trim() ? previous : home.text))
    return { ...home, restored }
  }

  /** The Host lists this submission in its session: settled as sent, as if the retry had been answered. */
  const delivered = (submission: PendingSubmission): boolean => {
    const target = submissionTargetKey(submission)
    if (
      sendingTargetsRef.current.has(target)
      || heldByTarget.get(target)?.requestId !== submission.requestId
      || submission.sessionId === undefined
    )
      return false
    abandonSubmission(pendingKey, submission)
    release(submission)
    const sessionId = submission.sessionId
    if (storedOwnsInput(submission, destination.current.selectedId, destination.current.creating))
      setDraft(previous => (previous.trim() === submission.prompt.trim() ? '' : previous))
    if (submission.model)
      setOverrides(previous => {
        const next = { ...previous }
        delete next[sessionId]
        return next
      })
    if (submission.freshContext) setClearing(previous => without(previous, sessionId))
    return true
  }

  const sendingFor = useCallback((target: SubmissionTargetKey) => sendingTargets.has(target), [sendingTargets])
  const pendingFor = useCallback((target: SubmissionTargetKey) => visibleHeld(target), [visibleHeld])
  const isTargetBusy = useCallback(
    (target: SubmissionTargetKey) => sendingTargets.has(target) || visibleHeld(target) !== null,
    [sendingTargets, visibleHeld],
  )
  const reasonFor = useCallback(
    (requestId: string | undefined) => (requestId ? (reasonsByRequest.get(requestId) ?? '') : ''),
    [reasonsByRequest],
  )
  const isSendingElsewhere = useCallback(
    (requestId: string | undefined) => requestId !== undefined && elsewhereRequests.has(requestId),
    [elsewhereRequests],
  )
  const errorFor = useCallback((target: SubmissionTargetKey) => errorsByTarget.get(target)?.text ?? '', [errorsByTarget])
  const errorCodeFor = useCallback((target: SubmissionTargetKey) => errorsByTarget.get(target)?.code, [errorsByTarget])
  const homeTarget: SubmissionTargetKey = creating ? 'creator' : 'new'
  const homeOutgoing = visibleOutgoing(homeTarget, null)

  return {
    /** The input's text; components that draw from it subscribe (`useDraft`). */
    draftStore,
    /** The input's text now, for handlers and effects. */
    readDraft: draftStore.get,
    setDraft,
    fork,
    setFork: seedFork,
    pending,
    allPending,
    pendingFor,
    pendingReason,
    reasonFor,
    sendingElsewhere,
    isSendingElsewhere,
    abandon,
    delivered,
    sending,
    sendingFor,
    isTargetBusy,
    sendingMessage,
    sendingMessageForTarget: visibleOutgoing,
    acceptedStartMessage: lastAcceptedStart,
    startingMessage:
      homeOutgoing?.sessionId === null
      && homeOutgoing.submission.stay !== true
      && !requestOrigins.current.get(homeOutgoing.submission.requestId)?.stay
        ? homeOutgoing
        : null,
    error,
    /** The Host's code for the refusal `error` says, while it still says that one. */
    errorCode,
    errorFor,
    errorCodeFor,
    setError,
    choice,
    /** The draft starts in a worktree of its project, from this start point. */
    worktree,
    setWorktree,
    /** What a fork's draft could not take from its source as it was. */
    forkMissed: forked?.missed ?? [],
    updateChoice,
    canSwitchStart,
    switchStart,
    /** The pin just moved, so a pick made before that says nothing about the new one. */
    forgetDraftPick: () => {
      for (const value of parkedPicks.current.values()) value.draft = null
      setDraftPick(null)
    },
    submit,
    /** While on, a new session this page starts is not opened once the Host takes it (the board's 新建). */
    setStay,
    /** While set, a new session this page starts belongs to that 待办 (`POST /work/items/:id/start`), as of that revision. */
    setItem,
    /** A prompt for the open session that never sat in the input, through the same path; `followUp` while it runs. */
    send: (prompt: Pick<PendingSubmission, 'prompt' | 'teamRequest' | 'sendAt'>, followUp?: 'queue' | 'steer') =>
      submit(undefined, prompt, followUp),
    // Do not take the main composer's draft, one-shot model or context choices from a side conversation.
    hasNextChoice: (id: string) => !!overrides[id] || clearing.has(id),
    sendFromAside: (id: string, prompt: string) =>
      isTargetBusy(`session:${id}`) || overrides[id] || clearing.has(id)
        ? Promise.resolve(false)
        : submit(undefined, { prompt }, undefined, undefined, undefined, false, undefined, { selectedId: id, prompt, stay: true }),
    /** The open session's next prompt starts a new context. */
    clearing: selectedId !== null && clearing.has(selectedId),
    setClearing: (sessionId: string, on: boolean) =>
      setClearing(previous =>
        on ? (previous.has(sessionId) ? previous : new Set([...previous, sessionId])) : without(previous, sessionId),
      ),
    override: selectedId === null ? undefined : overrides[selectedId],
    setOverride: (sessionId: string, model: ModelRef | undefined) => {
      setError('', `session:${sessionId}`)
      setOverrides(previous => {
        const next = { ...previous }
        if (model) next[sessionId] = model
        else delete next[sessionId]
        return next
      })
    },
  }
}
