import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  type AppSnapshot,
  type HostCatalog,
  type ModelRef,
  type FileMention,
  type TaskDetail,
  type WorkItemStartAnswer,
  type WorktreeStart,
} from '@latch-code/protocol'
import {
  api,
  fromInput,
  ApiError,
  inlineError,
  newRequestId,
  readPending,
  submissionRequest,
  writePending,
  type PendingSubmission,
} from '../core/api.ts'
import {
  cliStartMode,
  draftStart,
  findHarness,
  harnessPicks,
  pinnedChoice,
  readChoice,
  resolveChoice,
  startChoices,
  withOwnDefault,
  withServicePick,
  writeChoice,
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
  endFlight,
  isFlightKey,
  markFlight,
  readFlight,
  readPendingReason,
  releaseStored,
  unconfirmedReason,
  writePendingReason,
  type SendingMessage,
} from '../core/sendingMessage.ts'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'

const COPY = defineCopy(
  {
    cannotStore: '无法保存待发送内容。请允许浏览器存储后重试，避免断线时重复提交。',
    pendingRestricted: '还有一条提交未确认。请在这台 Mac 上用具备完整权限的 Latch 处理后再发送。',
  },
  {
    cannotStore:
      'Could not save the outgoing message. Allow browser storage and try again to avoid sending it twice if the connection drops.',
    pendingRestricted:
      'A submission is still unconfirmed. Open Latch on the host computer with full access to resolve it before sending again.',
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

const without = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => {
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
 * Draft, composer choice and the at-most-one unconfirmed submission of this
 * device. A submission is stored before it is sent and cleared only once the
 * Host answers definitively, so a retry repeats the identical request.
 */
/** This page's unconfirmed submission, also when browser storage cannot hold it (for 设置 › 设备). */
let heldHere: PendingSubmission | null = null
export const heldSubmission = (): PendingSubmission | null => heldHere

export interface StartDisplay {
  owner: string
  choice: ComposerChoice
  catalog: HostCatalog
}

export function useSubmission({
  snapshot,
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
  snapshot: AppSnapshot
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
  onRefused?: (sessionId: string, error: unknown, resent?: Pick<PendingSubmission, 'prompt' | 'teamRequest'>) => boolean | void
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
  const deviceId = snapshot.device.id
  const catalog = snapshot.catalog
  const pendingKey = `latch.pending.${location.origin}.${deviceId}`
  const [draft, setDraft] = useState('')
  const [fork, setFork] = useState<ForkDraft | null>(null)
  const seedFork = useCallback(
    (next: ForkDraft | null) => {
      const id = next?.choice?.harnessId
      setFork(next && id && findHarness(catalog, id)?.account ? { ...next, choice: { ...next.choice, accountId: id } } : next)
    },
    [catalog],
  )
  const [held, setPending] = useState<PendingSubmission | null>(null)
  const heldRef = useRef<PendingSubmission | null>(null)
  heldRef.current = held
  const settledElsewhereRef = useRef(onSettledElsewhere)
  settledElsewhereRef.current = onSettledElsewhere
  const [loadedPendingKey, setLoadedPendingKey] = useState(pendingKey)
  const creatorAccess = useRef({ pendingKey, creatorAllowed })
  if (creatorAccess.current.pendingKey !== pendingKey || creatorAccess.current.creatorAllowed !== creatorAllowed)
    creatorAccess.current = { pendingKey, creatorAllowed }
  const creatorAccessAtRender = creatorAccess.current
  const canShowCreator = creatorAllowed && loadedPendingKey === pendingKey
  const pending = held?.pluginCreation && !canShowCreator ? null : held
  useEffect(() => {
    heldHere = held
    return () => {
      heldHere = null
    }
  }, [held])
  const [sending, setSending] = useState(false)
  const [outgoing, setSendingMessage] = useState<SendingMessage | null>(null)
  const sendingMessage = outgoing?.submission.pluginCreation && !canShowCreator ? null : outgoing
  /** Why the pending submission is still unconfirmed after this page's last try; '' before one. */
  const [pendingReason, setPendingReason] = useState('')
  /** Another window of this device is sending or retrying the pending submission now. */
  const [sendingElsewhere, setSendingElsewhere] = useState(false)
  const sendingRef = useRef(false)
  const mounted = useRef(true)
  const destination = useRef({ selectedId, creating, epoch: 0 })
  if (destination.current.selectedId !== selectedId || destination.current.creating !== creating)
    destination.current = { selectedId, creating, epoch: destination.current.epoch + 1 }
  const requestOrigins = useRef(new Map<string, { epoch: number; consumedDraft: boolean; stay: boolean; startDisplay?: StartDisplay }>())
  /** A new session started now stays in the background: the person started it from the board's 新建. */
  const stayRef = useRef(false)
  const setStay = useCallback((on: boolean) => {
    stayRef.current = on
  }, [])
  /** A new session started now is another session of this 待办 (再开一个 on its page). */
  const itemRef = useRef<{ id: string; revision: number } | null>(null)
  const setItem = useCallback((item: { id: string; revision: number } | null) => {
    itemRef.current = item
  }, [])
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      destination.current.epoch++
    }
  }, [])
  const [error, setError] = useState('')
  // The code of the refusal the error says, while it still says that one: the composer offers the next step that fits.
  const failed = useRef<{ text: string; code: string } | undefined>(undefined)
  const refuse = (cause: unknown, text = inlineError(cause)) => {
    failed.current = cause instanceof ApiError && text ? { text, code: cause.code } : undefined
    setError(text)
  }
  const [stored, setStored] = useState<Partial<ComposerChoice> | null>(() => readChoice(deviceId))
  const [draftPick, setDraftPick] = useState<DraftPick | null>(null)
  const { legacy, local } = access
  const start = useMemo(() => draftStart(catalog, stored, draftPick, { legacy, local }), [catalog, stored, draftPick, legacy, local])
  const remembered = useMemo(() => resolveChoice(catalog, start), [catalog, start])
  const borrowed = fork?.choice
  const forkSource = fork?.source
  const forked = useMemo(
    () => (borrowed ? forkedChoice(catalog, start, borrowed, forkSource) : undefined),
    [catalog, start, borrowed, forkSource],
  )
  const picked = forked?.choice ?? remembered
  let choice: ComposerChoice = creating ? { ...picked, mode: 'agent', workspaceId: 'default' } : picked
  // While locked, show the original launch options even if this computer's pin has changed.
  if (creating && pending?.pluginCreation) {
    const { harnessId, model, config } = restoredChoice(pending)
    const harness = findHarness(catalog, harnessId)
    choice = { mode: 'agent', harnessId, model, config, workspaceId: 'default' }
    if (harness?.capabilities.models.owner === 'harness' && model) choice.config = withServicePick(config, model)
  }
  /** Model switches chosen for existing sessions; sent with that session's next prompt. */
  const [overrides, setOverrides] = useState<Record<string, ModelRef>>({})
  /**
   * The draft starts in a new worktree: a choice for this draft only, so it never carries over to the next session
   * unseen, and it counts only while the draft's project can have one.
   */
  const [worktreePicked, setWorktreePicked] = useState<{ projectId: string | undefined; start: WorktreeStart } | null>(null)
  const worktreeOffered = worktreeProject(catalog, choice, fork !== null) !== undefined
  // A start point names this project's branches and worktrees: it counts only for the project it was picked in.
  const worktree = worktreeOffered && worktreePicked && worktreePicked.projectId === choice.workspaceId ? worktreePicked.start : undefined
  const setWorktree = (start: WorktreeStart | undefined) => {
    setWorktreePicked(start ? { projectId: choice.workspaceId, start } : null)
  }
  /** Sessions whose next prompt starts a new context, as chosen on this device; nothing is sent until that prompt. */
  const [clearing, setClearing] = useState<ReadonlySet<string>>(() => new Set())

  const updateChoice = (patch: Partial<ComposerChoice>) => {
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
      writeChoice(deviceId, { ...kept, mode: kept.mode ?? remembered.mode })
      return
    }
    // Keep the remembered model when a harness without host models is picked, so switching back restores it.
    const next = { ...stored, ...remembered, ...patch }
    setStored(next)
    writeChoice(deviceId, resolveChoice(catalog, next))
  }

  useEffect(() => {
    const stored = readPending(pendingKey)
    setLoadedPendingKey(pendingKey)
    // A prompt sent again was never the input's text, so it does not take the input over on a reload.
    const owner = stored && (!stored.pluginCreation || creatorAllowed) && fromInput(stored) && storedOwnsInput(stored, selectedId, creating)
    setPending(stored)
    setPendingReason(stored ? readPendingReason(pendingKey, stored.requestId) : '')
    setSendingMessage(
      stored && !stored.queue && !stored.steer
        ? { submission: stored, sessionId: stored.sessionId ?? null, state: 'unknown', startedAt: Date.now() }
        : null,
    )
    if (stored === null) return
    if (owner) {
      setDraft(stored.prompt)
      const from = stored.forkOf ?? stored.editOf
      setFork(from ? { ...from, choice: restoredChoice(stored) } : null)
      setWorktreePicked(
        stored.worktree ? { projectId: stored.workspaceId, start: stored.worktree === true ? { from: 'head' } : stored.worktree } : null,
      )
    }
    if (stored.sessionId === undefined) {
      if (!stored.forkOf && !stored.editOf && !stored.pluginCreation) {
        const restored = restoredChoice(stored)
        setStored(previous => ({ ...previous, ...restored }))
        // Under a pin too, what shows is what this unconfirmed request carries.
        setDraftPick({
          ...(stored.harnessId ? { harnessId: stored.harnessId } : {}),
          ...(stored.model ? { model: stored.model } : {}),
          ...(restored.config ? { config: restored.config } : {}),
        })
      }
    } else if (stored.model) {
      const { sessionId, model } = stored
      setOverrides(previous => ({ ...previous, [sessionId]: model }))
    }
  }, [pendingKey])

  // Another window's send or retry: no 放弃 here until it ends or its mark runs out.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      clearTimeout(timer)
      const flight = sendingRef.current ? null : readFlight(pendingKey)
      setSendingElsewhere(flight !== null)
      if (flight) timer = setTimeout(check, flight.until - Date.now() + 50)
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

  // Another window of this device settled what it sent: this one was showing that row from storage.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== pendingKey || sendingRef.current || readPending(pendingKey) !== null) return
      const previous = heldRef.current
      setPending(null)
      setSendingMessage(null)
      setPendingReason('')
      if (previous && fromInput(previous)) {
        if (mounted.current && storedOwnsInput(previous, destination.current.selectedId, destination.current.creating))
          setDraft(current => (current.trim() === previous.prompt.trim() ? '' : current))
        settledElsewhereRef.current?.(previous)
      }
    }
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
    }
  }, [pendingKey])

  /**
   * A preset chosen before it has a definition gets one now. It runs nothing, and comes before the submission is stored,
   * so a retry repeats a request the Host can accept. Saved by another window meanwhile is saved.
   */
  const saveOfferedHarness = async (): Promise<boolean> => {
    const presetId = catalog?.harnesses.find(item => item.id === choice.harnessId)?.offer?.presetId
    if (presetId === undefined) return true
    sendingRef.current = true
    setSending(true)
    setError('')
    try {
      await saveOfferedPreset(presetId)
      return true
    } catch (cause) {
      refuse(cause)
      return false
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  /**
   * Sends the draft, retries a pending submission with its own requestId, or (`resend`) sends a prompt of the open
   * session again as a new turn with a new requestId, leaving the draft alone. `followUp`: the session runs, so the draft
   * waits in the queue, or goes into the running turn when its harness takes that.
   */
  const submit = async (
    retry?: PendingSubmission,
    resend?: Pick<PendingSubmission, 'prompt' | 'teamRequest'>,
    followUp?: 'queue' | 'steer',
    attachmentIds?: string[],
    fileRefs?: FileMention[],
    pluginCreation = false,
    teamSplit?: Pick<PendingSubmission, 'acceptance' | 'autoTeam' | 'autoTeamAgents' | 'autoTeamEdits'>,
  ): Promise<boolean> => {
    if (sendingRef.current || (!retry && resend === undefined && !draft.trim() && !attachmentIds?.length)) return false
    if (resend !== undefined && (selectedId === null || !resend.prompt.trim())) return false
    if (pluginCreation && (selectedId !== null || fork || itemRef.current || fileRefs?.length || choice.mode !== 'agent')) return false
    const creatorRequest = pluginCreation || retry?.pluginCreation === true
    const creatorRequestAllowed = () =>
      !creatorRequest || (creatorAllowed && mounted.current && creatorAccess.current === creatorAccessAtRender)
    if (!creatorRequestAllowed()) return false
    if (!retry && selectedId === null && !(await saveOfferedHarness())) return false
    if (!creatorRequestAllowed()) return false
    const override = selectedId === null ? undefined : overrides[selectedId]
    const submission: PendingSubmission =
      retry
      ?? (resend !== undefined && selectedId !== null
        ? {
            requestId: newRequestId(),
            ...resend,
            sessionId: selectedId,
            resent: true,
            ...(override ? { model: override } : {}),
            ...(followUp === 'queue' ? { queue: true } : clearing.has(selectedId) ? { freshContext: true } : {}),
          }
        : undefined)
      ?? (selectedId === null
        ? {
            requestId: newRequestId(),
            prompt: draft.trim(),
            mode: choice.mode,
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
            ...(itemRef.current && !fork ? { itemId: itemRef.current.id, itemRevision: itemRef.current.revision } : {}),
            // Stored with the submission, so a start whose result stayed unknown still stays on the board after a reload.
            ...(stayRef.current ? { stay: true as const } : {}),
          }
        : {
            requestId: newRequestId(),
            prompt: draft.trim(),
            sessionId: selectedId,
            ...(override ? { model: override } : {}),
            ...(teamSplit
              ? {
                  ...(teamSplit.autoTeam ? { autoTeam: true as const } : { teamSplit: true as const }),
                  ...(teamSplit.acceptance ? { acceptance: teamSplit.acceptance } : {}),
                  ...(teamSplit.autoTeamAgents?.length ? { autoTeamAgents: teamSplit.autoTeamAgents } : {}),
                  ...(teamSplit.autoTeam && teamSplit.autoTeamEdits ? { autoTeamEdits: true as const } : {}),
                }
              : {}),
            ...(followUp === 'queue'
              ? { queue: true }
              : followUp === 'steer'
                ? { steer: true }
                : clearing.has(selectedId)
                  ? { freshContext: true }
                  : {}),
          })
    if (fileRefs?.length && !retry && resend === undefined) submission.fileRefs = fileRefs
    if (attachmentIds?.length && !retry && resend === undefined) submission.attachmentIds = attachmentIds
    // An uncertain delivery never rebinds a retry to the input currently on screen.
    const earlier = requestOrigins.current.get(submission.requestId)
    const startDisplay =
      !retry && submission.sessionId === undefined && catalog && findHarness(catalog, choice.harnessId)?.level === 'L3'
        ? { choice, catalog, owner: snapshotAuthority(snapshot) }
        : earlier?.startDisplay
    const origin = {
      ...(startDisplay ? { startDisplay } : {}),
      epoch: destination.current.epoch,
      // After a reload only the stored submission says where it came from.
      consumedDraft: earlier?.consumedDraft ?? (resend === undefined && fromInput(submission)),
      stay: earlier?.stay ?? submission.stay === true,
    }
    if (earlier && !storedOwnsInput(submission, destination.current.selectedId, destination.current.creating)) origin.epoch = earlier.epoch
    if (!retry) requestOrigins.current.clear()
    requestOrigins.current.set(submission.requestId, origin)
    // Another window of this device may have stored its own unconfirmed message meanwhile: that one is shown, and this
    // one is not sent, so the device never holds two.
    const elsewhere = readPending(pendingKey)
    if (elsewhere && elsewhere.requestId !== submission.requestId) {
      requestOrigins.current.delete(submission.requestId)
      if (elsewhere.pluginCreation && !creatorAccess.current.creatorAllowed) setError(COPY.pendingRestricted)
      setPending(elsewhere)
      setSendingMessage(
        elsewhere.queue || elsewhere.steer
          ? null
          : { submission: elsewhere, sessionId: elsewhere.sessionId ?? null, state: 'unknown', startedAt: Date.now() },
      )
      return false
    }
    try {
      writePending(pendingKey, submission)
    } catch {
      requestOrigins.current.delete(submission.requestId)
      setError(COPY.cannotStore)
      return false
    }
    sendingRef.current = true
    markFlight(pendingKey, submission.requestId)
    const flightTimer = setInterval(() => {
      if (sendingRef.current) markFlight(pendingKey, submission.requestId)
    }, FLIGHT_RENEW_MS)
    setSending(true)
    setPending(submission)
    setSendingMessage(
      submission.queue || submission.steer
        ? null
        : { submission, sessionId: submission.sessionId ?? null, state: 'sending', startedAt: Date.now() },
    )
    setError('')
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
          ...(wantsDetail ? { include: 'detail' as const } : {}),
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
      setSendingMessage(
        submission.queue || submission.steer
          ? null
          : {
              submission,
              sessionId,
              state: 'accepted',
              startedAt: Date.now(),
              ...(submission.itemId && result.outside ? { itemOutside: result.outside } : {}),
            },
      )
      const foreground =
        mounted.current && destination.current.epoch === origin.epoch && destination.current.selectedId === (submission.sessionId ?? null)
      const ownsTarget = mounted.current && storedOwnsInput(submission, destination.current.selectedId, destination.current.creating)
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
      setPending(null)
      setPendingReason('')
      // A resent prompt never came from the composer, so whatever is being drafted stays. Even if the person navigated
      // away and returned while the POST was in flight, the accepted prompt must not remain in the composer.
      if (origin.consumedDraft) {
        if (foreground) setDraft('')
        else if (ownsTarget) setDraft(previous => (previous.trim() === submission.prompt.trim() ? '' : previous))
      }
      if (submission.sessionId === undefined && foreground) setFork(null)
      if (submission.sessionId === undefined && !submission.pluginCreation) setWorktreePicked(null)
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
      endFlight(pendingKey, submission.requestId)
      sendingRef.current = false
      setSending(false)
      if (shown && waitSync) await waitSync()
      else await refresh()
      return true
    } catch (cause) {
      if (!creatorRequestAllowed()) {
        // Losing access while a write was in flight does not answer whether the Host took the original request.
        setSendingMessage(previous =>
          previous?.submission.requestId === submission.requestId ? { ...previous, state: 'unknown' } : previous,
        )
        return false
      }
      const online = typeof navigator === 'undefined' || navigator.onLine !== false
      const reason = unconfirmedReason(cause, online)
      const uncertain = reason !== null
      setSendingMessage(previous =>
        previous?.submission.requestId !== submission.requestId ? previous : uncertain ? { ...previous, state: 'unknown' } : null,
      )
      if (!uncertain) {
        requestOrigins.current.delete(submission.requestId)
        releaseStored(pendingKey, submission.requestId)
        setPending(null)
      }
      setPendingReason(reason ?? '')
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
      refuse(cause, uncertain || handled ? '' : inlineError(cause))
      return false
    } finally {
      clearInterval(flightTimer)
      endFlight(pendingKey, submission.requestId)
      sendingRef.current = false
      setSending(false)
    }
  }

  /** Lets go of the unconfirmed submission on this device, outside a send; a retry never changes its requestId. */
  const release = (submission: PendingSubmission) => {
    requestOrigins.current.delete(submission.requestId)
    setPending(current => (current?.requestId === submission.requestId ? null : current))
    setSendingMessage(previous => (previous?.submission.requestId === submission.requestId ? null : previous))
    setPendingReason('')
  }

  /**
   * 放弃这次提交: this device stops waiting for the Host's answer. The text goes back into the input when that input is on
   * screen (`restored`); otherwise the caller keeps it as that session's draft. Sending it again is a new message.
   */
  const abandon = (): { sessionId: string | null; text: string; restored: boolean } | null => {
    if (sendingRef.current || pending === null || readFlight(pendingKey)?.requestId === pending.requestId) return null
    const home = abandonSubmission(pendingKey, pending)
    release(pending)
    const restored = storedOwnsInput(pending, destination.current.selectedId, destination.current.creating)
    if (restored) setDraft(previous => (previous.trim() ? previous : home.text))
    return { ...home, restored }
  }

  /** The Host lists this submission in its session: settled as sent, as if the retry had been answered. */
  const delivered = (submission: PendingSubmission): boolean => {
    if (sendingRef.current || pending?.requestId !== submission.requestId || submission.sessionId === undefined) return false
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

  return {
    draft,
    setDraft,
    fork,
    setFork: seedFork,
    pending,
    pendingReason: pending ? pendingReason : '',
    sendingElsewhere,
    abandon,
    delivered,
    sending,
    sendingMessage,
    startingMessage:
      sendingMessage?.sessionId === null
      && sendingMessage.submission.stay !== true
      && !requestOrigins.current.get(sendingMessage.submission.requestId)?.stay
        ? sendingMessage
        : null,
    error,
    /** The Host's code for the refusal `error` says, while it says it. */
    errorCode: failed.current?.text === error ? failed.current.code : undefined,
    setError,
    choice,
    /** The draft starts in a worktree of its project, from this start point. */
    worktree,
    setWorktree,
    /** What a fork's draft could not take from its source as it was. */
    forkMissed: forked?.missed ?? [],
    updateChoice,
    /** The pin just moved, so a pick made before that says nothing about the new one. */
    forgetDraftPick: () => {
      setDraftPick(null)
    },
    submit,
    /** While on, a new session this page starts is not opened once the Host takes it (the board's 新建). */
    setStay,
    /** While set, a new session this page starts belongs to that 待办 (`POST /work/items/:id/start`), as of that revision. */
    setItem,
    /** A prompt for the open session that never sat in the input, through the same path; `queue` while it runs. */
    send: (prompt: Pick<PendingSubmission, 'prompt' | 'teamRequest'>, followUp?: 'queue') => submit(undefined, prompt, followUp),
    /** The open session's next prompt starts a new context. */
    clearing: selectedId !== null && clearing.has(selectedId),
    setClearing: (sessionId: string, on: boolean) =>
      setClearing(previous =>
        on ? (previous.has(sessionId) ? previous : new Set([...previous, sessionId])) : without(previous, sessionId),
      ),
    override: selectedId === null ? undefined : overrides[selectedId],
    setOverride: (sessionId: string, model: ModelRef | undefined) =>
      setOverrides(previous => {
        const next = { ...previous }
        if (model) next[sessionId] = model
        else delete next[sessionId]
        return next
      }),
  }
}
