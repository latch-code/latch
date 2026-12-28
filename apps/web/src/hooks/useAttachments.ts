import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  ATTACHMENT_EMBEDDED_TEXT_BYTES,
  ATTACHMENT_FILE_BYTES,
  attachmentDelivery,
  type AttachmentCapabilities,
  type AttachmentRef,
  type AttachmentSelection,
} from '@latch-code/protocol'
import { type HostApi, ApiError, ApiTimeoutError, errorMessage, MessageError, newRequestId, NoAnswerError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { tileType } from '../components/AttachmentTile.tsx'
import { formatSize } from '../format.ts'
import { attachmentCapsCache } from '../core/sessionCache.ts'
import { clearLocalAttachments, forgetDraftFilePreview, releasePublishedDraftFile, rememberLocalAttachment } from '../preview/mediaCache.ts'
import { looksLikeImage, SHRINK_INPUT_BYTES, ShrinkRefusal, shrinkImage } from './imageShrink.ts'
import { useLasting } from './useMounted.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    badReply: '附件响应无效。',
    imageLimit: (value1: string) => `图片 ${value1} 内`,
    textLimit: (value1: string) => `文字文件 ${value1} 内`,
    eight: '每条 8 个',
    fileLimit: (value1: string) => `每个文件 ${value1} 内`,
    empty: '空文件不能添加。',
    unsupported: '这个 Harness 不接收附件。',
    tooLarge: (value1: string, value2: string, value3: string) => `「${value1}」超过 ${value2}，没有添加。${value3}`,
    accepted: (limits: string) => `可以添加：${limits}。`,
    cancelled: '已取消，可以重试。',
    uploadCancelled: '上传已取消，可以重试。',
    limit: '每条消息最多添加 8 个附件。',
    refused: '有附件不能发送，请移除后再发送。',
    notReady: '附件尚未准备好。请重试失败的文件，或移除后发送。',
    notAccepted: '当前 Harness 不接受这些附件。请移除附件或更换模型。',
    byPath: '以文件交给 Agent',
  },
  {
    badReply: 'The attachment response was invalid.',
    imageLimit: (value1: string) => `Images up to ${value1}`,
    textLimit: (value1: string) => `Text files up to ${value1}`,
    eight: '8 per message',
    fileLimit: (value1: string) => `Files up to ${value1}`,
    empty: 'Empty files cannot be added.',
    unsupported: 'This Harness does not accept attachments.',
    tooLarge: (value1: string, value2: string, value3: string) => `“${value1}” exceeds ${value2} and was not added.${value3}`,
    accepted: (limits: string) => ` You can add ${limits}.`,
    cancelled: 'Cancelled. You can retry.',
    uploadCancelled: 'Upload cancelled. You can retry.',
    limit: 'Add up to 8 attachments per message.',
    refused: 'Some attachments cannot be sent. Remove them before sending.',
    notReady: 'Attachments are not ready. Retry the failed files or remove them and send.',
    notAccepted: 'The current Harness does not accept these attachments. Remove them or choose another model.',
    byPath: 'Given to the agent as a file',
  },
)

export interface DraftAttachment {
  key: string
  /** Local label chosen in the input. Independent of the file name and the current upload position. */
  figure?: number
  /** Suggested labels alone do not bind restored or pasted text to this attachment. */
  figureBound?: boolean
  file: File
  requestId: string
  /** Unfinished parts belong to this draft, including while it waits for retry or secret confirmation. */
  uploadId?: string
  secretAcknowledged?: true
  pastedText?: string
  ref?: AttachmentRef
  /** `refused`: the Host will not take this file as it is (type, size, capability); trying again cannot help. */
  status: 'uploading' | 'ready' | 'failed' | 'refused' | 'confirm'
  progress: number
  error?: string
  /** An image over the image limit: shrunk on this device before it is uploaded. */
  shrink?: true
  /** The original's size once `file` is its shrunk copy. */
  shrunkFrom?: number
  /**
   * 从这里编辑: the Host copies a sent attachment into this device's draft. Large files keep only a named placeholder here.
   */
  source?: AttachmentRef
}
/** The size of what goes: the copy's, before its bytes are read back. */
export const draftSize = (item: DraftAttachment): number => item.ref?.size ?? item.source?.size ?? item.file.size

/** Only read a copy back for preview if the tile can use its bytes. */
async function reuseAttachment(
  api: HostApi,
  source: AttachmentRef,
  body: { requestId: string; selection: AttachmentSelection; sessionId?: string; secretAcknowledged?: true },
  signal: AbortSignal,
): Promise<{ ref: AttachmentRef; file: File }> {
  const { attachment: ref } = await api<{ attachment: AttachmentRef }>(`attachments/${encodeURIComponent(source.id)}/reuse`, {
    method: 'POST',
    body,
    signal,
    ...(source.size > ATTACHMENT_FILE_BYTES ? { timeoutMs: 0 } : {}),
  })
  if (ref.size > ATTACHMENT_FILE_BYTES) return { ref, file: new File([], ref.name, { type: ref.mime }) }
  const { file } = await api<{ file: { handle?: unknown } }>(`attachments/${encodeURIComponent(ref.id)}/resolve`, {
    method: 'POST',
    signal,
  })
  if (typeof file?.handle !== 'string') throw new MessageError(COPY.badReply)
  const bytes = await api<ArrayBuffer>(`attachments/${encodeURIComponent(file.handle)}/content`, {
    response: 'bytes',
    signal,
    timeoutMs: 60_000,
  })
  return { ref, file: new File([bytes], ref.name, { type: ref.mime }) }
}

/** As the Host's per-device limit on uploads received at once. */
const UPLOADS_AT_ONCE = 2
const IMAGE_BYTES = 5 * 1024 * 1024
const FILE_BYTES = ATTACHMENT_FILE_BYTES
/**
 * Answers that hold for this file however often it is sent: its type, its size, or what the Harness takes. By code, not
 * status: `attachment-incomplete` is a 400 that a retry fixes.
 */
const REFUSED = new Set([
  'attachment-invalid',
  'attachment-too-large',
  'attachment-type-unsupported',
  'attachment-image-unsupported',
  'attachment-image-invalid',
  'attachment-text-invalid',
  'attachment-text-unsupported',
  'attachment-text-too-large',
  'attachments-unsupported',
])
/** Whether the Host refused this file for good, so only removing it helps. */
export const refusedUpload = (cause: unknown): boolean => cause instanceof ApiError && REFUSED.has(cause.code)

export const sizeText = (bytes: number): string =>
  bytes >= 1024 ** 3
    ? formatSize(bytes)
    : bytes >= 1024 * 1024
      ? `${Math.round(bytes / 1024 / 1024)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`

/**
 * The quiet word on a tile that goes to the agent as a saved file rather than as a picture or text it is shown; none
 * for the usual case, or while the Host has not said what it takes.
 */
export function deliveryHint(
  ref: Pick<AttachmentRef, 'kind' | 'size'> | undefined,
  caps: AttachmentCapabilities | undefined,
): string | undefined {
  if (!ref || !caps?.files || caps.pending) return undefined
  // Text is embedded only up to the embed limit, whatever a Harness lets a client upload.
  return attachmentDelivery(ref, { ...caps, textBytes: Math.min(caps.textBytes, ATTACHMENT_EMBEDDED_TEXT_BYTES) }) === 'path'
    ? COPY.byPath
    : undefined
}

/** The limits the Host states for what this composer may attach, in a short line; empty when nothing can be attached. */
export function attachmentLimits(caps: AttachmentCapabilities | undefined): string {
  if (!caps || (!caps.images && !caps.text && !caps.files)) return ''
  if (caps.files) return caps.largeFiles ? COPY.eight : [COPY.fileLimit(sizeText(caps.fileBytes ?? FILE_BYTES)), COPY.eight].join(' · ')
  const file = caps.fileBytes ?? FILE_BYTES
  return [
    caps.images ? COPY.imageLimit(sizeText(Math.min(caps.imageBytes ?? IMAGE_BYTES, file))) : '',
    caps.text ? COPY.textLimit(sizeText(Math.min(caps.textBytes, file))) : '',
    COPY.eight,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** The largest file the Host could take under these capabilities; undefined while they are not known. */
function largestAccepted(caps: AttachmentCapabilities | undefined): number | undefined {
  if (!caps) return undefined
  const file = caps.fileBytes ?? FILE_BYTES
  if (caps.files) return caps.largeFiles ? Number.MAX_SAFE_INTEGER : file
  return Math.min(file, Math.max(caps.images ? (caps.imageBytes ?? IMAGE_BYTES) : 0, caps.text ? caps.textBytes : 0))
}

/** The image limit this connection states, when an image over it can be shrunk instead of refused. */
export function shrinkLimit(
  file: { name: string; size: number; type?: string },
  caps: AttachmentCapabilities | undefined,
): number | undefined {
  if (!caps?.images || !looksLikeImage(file) || file.size > SHRINK_INPUT_BYTES) return undefined
  if (caps.files && caps.largeFiles && file.size > FILE_BYTES) return undefined
  const limit = Math.min(caps.imageBytes ?? IMAGE_BYTES, caps.fileBytes ?? FILE_BYTES)
  return file.size > limit ? limit : undefined
}

/**
 * Why this file is not added before it is uploaded: empty, a Harness that takes no attachments at all, or larger than
 * anything it takes. Undefined when the Host decides.
 */
export function addRefusal(
  file: { name: string; size: number; type?: string },
  caps: AttachmentCapabilities | undefined,
): string | undefined {
  if (!file.size) return COPY.empty
  if (caps && !caps.images && !caps.text && !caps.files) return caps.reason ?? COPY.unsupported
  if (shrinkLimit(file, caps) !== undefined) return undefined
  const largest = largestAccepted(caps)
  if (largest !== undefined && file.size > largest) {
    const limits = attachmentLimits(caps)
    return COPY.tooLarge(file.name, sizeText(largest), limits ? COPY.accepted(limits) : '')
  }
  return undefined
}

interface CapabilityReadFailure {
  text: string
  noAnswer: boolean
}

/** A connection notice covers unanswered capability reads. An attempted attachment operation owns its own feedback. */
export function attachmentDraftError(
  operationError: string,
  readFailure: CapabilityReadFailure | undefined,
  connectionReported: boolean,
): string {
  if (operationError) return operationError
  if (!readFailure || (connectionReported && readFailure.noAnswer)) return ''
  return readFailure.text
}

interface SharedAttachmentTray {
  /** The Host its uploads went to: they are released there. */
  api: HostApi
  items: DraftAttachment[]
  jobs: Map<string, { controller: AbortController; promise: Promise<void> }>
  generation: number
  lastFigure: number
  error: string
  listeners: Set<(cleared?: boolean) => void>
}

const MAX_SHARED_TRAYS = 64
/** By `api.scope` + tray key. */
const sharedTrays = new Map<string, SharedAttachmentTray>()

function createTray(api: HostApi): SharedAttachmentTray {
  return { api, items: [], jobs: new Map(), generation: 0, lastFigure: 0, error: '', listeners: new Set() }
}

function getSharedTray(api: HostApi, trayKey: string): SharedAttachmentTray {
  const key = api.scope + trayKey
  let tray = sharedTrays.get(key)
  if (!tray) {
    tray = createTray(api)
    sharedTrays.set(key, tray)
    while (sharedTrays.size > MAX_SHARED_TRAYS) {
      const oldestKey = [...sharedTrays.keys()].find(candidate => {
        const entry = sharedTrays.get(candidate)
        return candidate !== key && entry && entry.listeners.size === 0 && entry.jobs.size === 0
      })
      if (!oldestKey) break
      const oldest = sharedTrays.get(oldestKey)!
      for (const item of oldest.items) releaseParts(oldest.api, item.uploadId)
      sharedTrays.delete(oldestKey)
    }
  }
  return tray
}

function notifyTray(tray: SharedAttachmentTray, cleared = false): void {
  for (const listener of tray.listeners) listener(cleared)
}

function rememberUploadedRef(api: HostApi, ref: AttachmentRef, file: File, secret: boolean): void {
  const type = tileType(ref)
  rememberLocalAttachment(api, ref, file, {
    drawable: type === 'image' || type === 'video' || type === 'audio',
    image: type === 'image',
    secret,
  })
}

function releaseParts(api: HostApi, uploadId: string | undefined): void {
  if (uploadId) void api(`attachments/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {})
}

function resetTray(tray: SharedAttachmentTray, published = false, deleteParts = true): void {
  tray.generation++
  tray.lastFigure = 0
  for (const job of tray.jobs.values()) job.controller.abort()
  tray.jobs.clear()
  for (const item of tray.items) {
    if (deleteParts) releaseParts(tray.api, item.uploadId)
    if (published) {
      releasePublishedDraftFile(item.file)
    } else {
      forgetDraftFilePreview(tray.api, item.file, item.ref?.id)
      if (item.ref) void tray.api(`attachments/${item.ref.id}`, { method: 'DELETE' }).catch(() => {})
    }
  }
  tray.items = []
  tray.error = ''
  notifyTray(tray, true)
}

/** A compact text-only composer cannot consume files from the full chat's tray. */
export function hasAttachmentTray(api: HostApi, trayKey: string): boolean {
  const tray = sharedTrays.get(api.scope + trayKey)
  return !!(tray?.items.length || tray?.jobs.size)
}

/** Clears one tray whose uploads were handed to a submission (the Host owns them now; no DELETE). */
export function clearAttachmentTray(api: HostApi, trayKey: string): void {
  const tray = sharedTrays.get(api.scope + trayKey)
  if (!tray) return
  resetTray(tray, true)
  if (tray.listeners.size === 0) sharedTrays.delete(api.scope + trayKey)
}

/** Marks uploaded items in one tray as released on the Host so they can only be removed. */
export function markAttachmentTrayReleased(api: HostApi, trayKey: string, text: string): void {
  const tray = sharedTrays.get(api.scope + trayKey)
  if (!tray) return
  tray.items = tray.items.map(item => (item.ref ? { ...item, status: 'refused' as const, error: text } : item))
  notifyTray(tray)
}

/** Discards one session/composer tray and releases its unsent Host uploads (e.g. when a session is deleted). */
export function discardAttachmentTray(api: HostApi, trayKey: string): void {
  const tray = sharedTrays.get(api.scope + trayKey)
  if (!tray) return
  resetTray(tray, false)
  if (tray.listeners.size === 0) sharedTrays.delete(api.scope + trayKey)
}

/** Removes any `session:<id>` trays whose session is no longer present in `liveSessionIds`. */
export function pruneSessionAttachmentTrays(api: HostApi, liveSessionIds: ReadonlySet<string>): void {
  const prefix = `${api.scope}session:`
  for (const key of [...sharedTrays.keys()]) {
    if (!key.startsWith(prefix) || key === `${prefix}none`) continue
    const id = key.slice(prefix.length)
    if (!liveSessionIds.has(id)) discardAttachmentTray(api, `session:${id}`)
  }
}

/** Clears every remembered draft attachment tray (on device switch, revocation, logout, or test teardown). */
export function clearAllAttachmentTrays(deleteRemote = false): void {
  for (const tray of sharedTrays.values()) resetTray(tray, !deleteRemote, deleteRemote)
  sharedTrays.clear()
  clearLocalAttachments()
}

/** Files remain immutable for a request ID; the Host is the authority for type and capability checks. */
export function useAttachments({
  enabled,
  selection,
  sessionId,
  trayKey,
  ephemeral,
  locked,
  revision = '',
  connectionReported = false,
  heldBack,
  heldRefs = false,
  retainedCount = 0,
}: {
  enabled: boolean
  selection: AttachmentSelection
  sessionId?: string
  /** Stable key for preserving unsent drafts across session/view switches. Defaults to `sessionId ?? 'new'`. */
  trayKey?: string
  /**
   * Gives this instance a tray of its own, which goes with it (the editor of a queued message): what it uploaded is
   * released on the Host, unless this says that a save on its way may have taken the files.
   */
  ephemeral?: RefObject<boolean>
  locked: boolean
  /** Changes when what the Harness takes may have changed (it started, or was tested): capabilities are read again. */
  revision?: string
  /** The composer already shows the interruption and its connection retry. */
  connectionReported?: boolean
  /** Why what is attached cannot go with the message being written now, said before sending. */
  heldBack?: string
  /** File references in the text, which `heldBack` also holds back. */
  heldRefs?: boolean
  /** Files already held by the queue count towards the same per-message limit as new uploads. */
  retainedCount?: number
}) {
  const api = useApi()
  const resolvedKey = trayKey ?? (sessionId ? `session:${sessionId}` : 'new')
  const ephemeralTray = useRef<SharedAttachmentTray | null>(null)
  if (ephemeral && !ephemeralTray.current) ephemeralTray.current = createTray(api)
  const activeTray = (): SharedAttachmentTray => (ephemeral ? ephemeralTray.current! : getSharedTray(api, resolvedKey))
  const trayRef = useRef<SharedAttachmentTray>(activeTray())
  const tray = activeTray()
  if (trayRef.current !== tray) trayRef.current = tray

  const [, setTick] = useState(0)
  const items = tray.items
  const error = tray.error
  const [capsState, setCaps] = useState<AttachmentCapabilities>()
  const caps = capsState ?? attachmentCapsCache.get(api.scope + JSON.stringify({ selection, ...(sessionId ? { sessionId } : {}) }))
  const [checking, setChecking] = useState(false)
  /** Why the button does nothing, shown when it is pressed (there is no hover on a touch screen). */
  const [note, setNote] = useState('')
  const [noteDetail, setNoteDetail] = useState('')
  const [readFailure, setReadFailure] = useState<CapabilityReadFailure>()
  const [preparing, setPreparing] = useState(false)
  // The Host takes two uploads from a device at a time: the rest wait their turn here rather than being refused.
  const slots = useRef({ active: 0, waiting: [] as Array<() => void> })
  const inTurn = async <T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> => {
    const pool = slots.current
    if (pool.active < UPLOADS_AT_ONCE) pool.active++
    else await new Promise<void>(resolve => pool.waiting.push(resolve))
    try {
      signal.throwIfAborted()
      return await send()
    } finally {
      const next = pool.waiting.shift()
      if (next) next()
      else pool.active--
    }
  }
  const update = (target: SharedAttachmentTray, change: (previous: DraftAttachment[]) => DraftAttachment[]) => {
    target.items = change(target.items)
    notifyTray(target)
  }
  const setError = (text: string, target = trayRef.current) => {
    if (target.error === text) return
    target.error = text
    notifyTray(target)
  }
  const context = JSON.stringify({ selection, ...(sessionId ? { sessionId } : {}) })
  const preparedFor = useRef<SharedAttachmentTray>(undefined)
  useLayoutEffect(() => {
    const current = activeTray()
    trayRef.current = current
    const listener = (cleared?: boolean) => {
      if (cleared) {
        setPreparing(false)
        setNote('')
      }
      setTick(value => value + 1)
    }
    current.listeners.add(listener)
    // The same one back on stage is still preparing what it was.
    if (preparedFor.current !== current) {
      preparedFor.current = current
      setPreparing(false)
      setNote('')
    }
    setTick(value => value + 1)
    return () => {
      current.listeners.delete(listener)
    }
  }, [resolvedKey, ephemeral, api])
  // One that only rests off stage keeps its files, and those on their way arrive.
  useLasting(
    () => () => {
      if (ephemeral && ephemeralTray.current) resetTray(ephemeralTray.current, ephemeral.current)
    },
    [ephemeral],
  )
  const capsKey = api.scope + context
  const known = useRef(capsKey)
  useEffect(() => {
    // Capabilities and any refusal belong to the selection they were read for; seed from warm cache when returning.
    const warm = attachmentCapsCache.get(capsKey)
    if (known.current !== capsKey) {
      setCaps(warm)
      setReadFailure(undefined)
    } else if (warm && capsState === undefined) {
      setCaps(warm)
    }
    known.current = capsKey
    setNote('')
    const read = enabled && !connectionReported
    setChecking(read && warm === undefined)
    if (!read) {
      if (connectionReported) setReadFailure(previous => (previous?.noAnswer ? undefined : previous))
      return
    }

    const controller = new AbortController()
    void api<{ capabilities: AttachmentCapabilities }>('attachments/capabilities', {
      method: 'POST',
      body: JSON.parse(context) as object,
      signal: controller.signal,
    })
      .then(result => {
        if (controller.signal.aborted) return
        attachmentCapsCache.set(capsKey, result.capabilities)
        setCaps(result.capabilities)
        setReadFailure(undefined)
      })
      .catch(cause => {
        if (controller.signal.aborted) return
        attachmentCapsCache.delete(capsKey)
        setCaps(undefined)
        setReadFailure({ text: errorMessage(cause), noAnswer: cause instanceof NoAnswerError || cause instanceof ApiTimeoutError })
      })
      .finally(() => {
        if (!controller.signal.aborted) setChecking(false)
      })
    return () => controller.abort()
  }, [enabled, context, revision, connectionReported, api])
  const start = (key: string, acknowledged = false, target = trayRef.current) => {
    const item = target.items.find(item => item.key === key)
    if (!item || target.jobs.has(key)) return
    const acknowledgedSecret = acknowledged || item.secretAcknowledged === true
    const controller = new AbortController(),
      current = target.generation
    if (item.source) {
      update(target, items =>
        items.map(entry =>
          entry.key === key
            ? {
                ...entry,
                ...(acknowledged ? { secretAcknowledged: true as const } : {}),
                status: 'uploading',
                error: undefined,
                progress: 0,
              }
            : entry,
        ),
      )
      const source = item.source
      const promise = inTurn(controller.signal, () =>
        reuseAttachment(
          api,
          source,
          {
            requestId: item.requestId,
            selection,
            ...(sessionId ? { sessionId } : {}),
            ...(acknowledged || item.secretAcknowledged ? { secretAcknowledged: true as const } : {}),
          },
          controller.signal,
        ),
      )
        .then(({ ref, file }) => {
          if (!target.items.some(entry => entry.key === key)) {
            void api(`attachments/${ref.id}`, { method: 'DELETE' }).catch(() => {})
            return
          }
          if (current !== target.generation) return
          rememberUploadedRef(api, ref, file, acknowledgedSecret)
          update(target, items => items.map(entry => (entry.key === key ? { ...entry, ref, file, status: 'ready', progress: 1 } : entry)))
        })
        .catch(cause => {
          if (current !== target.generation) return
          const confirm = cause instanceof ApiError && cause.code === 'attachment-secret'
          // The sent one is gone, or this device may no longer read it: only removing helps.
          const gone = cause instanceof ApiError && (cause.code === 'attachment-missing' || cause.status === 403)
          update(target, items =>
            items.map(entry =>
              entry.key === key
                ? {
                    ...entry,
                    status: confirm ? 'confirm' : gone || refusedUpload(cause) ? 'refused' : 'failed',
                    error: controller.signal.aborted ? COPY.cancelled : errorMessage(cause),
                  }
                : entry,
            ),
          )
        })
        .finally(() => {
          if (target.jobs.get(key)?.controller === controller) target.jobs.delete(key)
        })
      target.jobs.set(key, { controller, promise })
      return
    }
    const limit = item.shrink && shrinkLimit(item.file, caps)
    if (limit) {
      update(target, items =>
        items.map(entry => (entry.key === key ? { ...entry, status: 'uploading', error: undefined, progress: 0 } : entry)),
      )
      const promise = shrinkImage(item.file, limit, controller.signal, sizeText(limit)).then(
        file => {
          if (current !== target.generation || target.jobs.get(key)?.controller !== controller) return
          target.jobs.delete(key)
          forgetDraftFilePreview(api, item.file)
          update(target, items =>
            items.map(entry => (entry.key === key ? { ...entry, file, shrink: undefined, shrunkFrom: item.file.size } : entry)),
          )
          start(key, acknowledged, target)
          return target.jobs.get(key)?.promise
        },
        cause => {
          if (target.jobs.get(key)?.controller === controller) target.jobs.delete(key)
          if (current !== target.generation) return
          // Resizing an animated or unsupported image can lose data. Send the original as a file when possible.
          if (cause instanceof ShrinkRefusal && caps?.files && caps.largeFiles && !controller.signal.aborted) {
            update(target, items => items.map(entry => (entry.key === key ? { ...entry, shrink: undefined } : entry)))
            start(key, acknowledged, target)
            return target.jobs.get(key)?.promise
          }
          update(target, items =>
            items.map(entry =>
              entry.key === key
                ? cause instanceof ShrinkRefusal
                  ? { ...entry, status: 'refused', error: cause.message }
                  : { ...entry, status: 'failed', error: controller.signal.aborted ? COPY.cancelled : errorMessage(cause) }
                : entry,
            ),
          )
        },
      )
      target.jobs.set(key, { controller, promise })
      return
    }
    update(target, items =>
      items.map(entry =>
        entry.key === key
          ? {
              ...entry,
              ...(acknowledgedSecret ? { secretAcknowledged: true as const } : {}),
              status: 'uploading',
              error: undefined,
              progress: 0,
            }
          : entry,
      ),
    )
    const promise = inTurn(controller.signal, () =>
      api.uploadAttachment(
        item.file,
        {
          requestId: item.requestId,
          name: item.file.name,
          size: item.file.size,
          selection,
          ...(sessionId ? { sessionId } : {}),
          ...(acknowledgedSecret ? { secretAcknowledged: true } : {}),
        },
        {
          signal: controller.signal,
          onUploadId: uploadId => {
            const entry = target.items.find(entry => entry.key === key)
            if (!entry) {
              // The user removed it while the Host was starting the upload.
              releaseParts(api, uploadId)
              return
            }
            // Cancel keeps the file for retry. An older job must never replace the retry's upload.
            if (entry.ref || (current !== target.generation && entry.uploadId)) return
            update(target, items => items.map(entry => (entry.key === key ? { ...entry, uploadId } : entry)))
          },
          onProgress: (loaded, total) => {
            if (current === target.generation)
              update(target, items => items.map(entry => (entry.key === key ? { ...entry, progress: total ? loaded / total : 0 } : entry)))
          },
        },
      ),
    )
      .then(ref => {
        const entryItem = target.items.find(entry => entry.key === key)
        if (!entryItem) {
          void api(`attachments/${ref.id}`, { method: 'DELETE' }).catch(() => {})
          return
        }
        if (current !== target.generation) return
        rememberUploadedRef(api, ref, entryItem.file, acknowledgedSecret)
        update(target, items =>
          items.map(entry => (entry.key === key ? { ...entry, uploadId: undefined, ref, status: 'ready', progress: 1 } : entry)),
        )
      })
      .catch(cause => {
        if (current !== target.generation) return
        const confirm = cause instanceof ApiError && cause.code === 'attachment-secret'
        const refused = !controller.signal.aborted && refusedUpload(cause)
        update(target, items =>
          items.map(entry =>
            entry.key === key
              ? {
                  ...entry,
                  status: confirm ? 'confirm' : refused ? 'refused' : 'failed',
                  error: controller.signal.aborted ? COPY.uploadCancelled : errorMessage(cause),
                }
              : entry,
          ),
        )
      })
      .finally(() => {
        if (target.jobs.get(key)?.controller === controller) target.jobs.delete(key)
      })
    target.jobs.set(key, { controller, promise })
  }
  const canAdd = enabled && !locked && !preparing
  const add = (files: File[], pastedText?: string) => {
    const target = trayRef.current
    if (!canAdd || !files.length) return
    if (retainedCount + target.items.length + files.length > 8) {
      setError(COPY.limit, target)
      return
    }
    const accepted: DraftAttachment[] = []
    setNote('')
    setError('', target)
    for (const file of files) {
      const refusal = addRefusal(file, caps)
      if (refusal) {
        setError(refusal, target)
        continue
      }
      accepted.push({
        key: crypto.randomUUID(),
        requestId: newRequestId(),
        file,
        status: 'uploading',
        progress: 0,
        ...(shrinkLimit(file, caps) === undefined ? {} : { shrink: true as const }),
        ...(pastedText === undefined ? {} : { pastedText }),
      })
    }
    update(target, items => [...items, ...accepted])
    for (const item of accepted) start(item.key, false, target)
  }
  /** 从这里编辑: a sent message's attachments, copied by the Host as drafts of this device. */
  const reuse = (refs: readonly AttachmentRef[]) => {
    const target = trayRef.current
    if (!enabled || locked || !refs.length) return
    const room = Math.max(0, 8 - target.items.length)
    const accepted: DraftAttachment[] = refs.slice(0, room).map(ref => ({
      key: crypto.randomUUID(),
      requestId: newRequestId(),
      file: new File([], ref.name, { type: ref.mime }),
      source: ref,
      status: 'uploading',
      progress: 0,
    }))
    if (refs.length > room) setError(COPY.limit, target)
    else setError('', target)
    update(target, items => [...items, ...accepted])
    for (const item of accepted) start(item.key, false, target)
  }
  /** The Host released these uploads: each row says so and can only be removed. */
  const markReleased = (text: string) =>
    update(trayRef.current, items => items.map(item => (item.ref ? { ...item, status: 'refused' as const, error: text } : item)))
  const remove = (key: string) => {
    const target = trayRef.current
    const item = target.items.find(item => item.key === key)
    target.jobs.get(key)?.controller.abort()
    target.jobs.delete(key)
    releaseParts(api, item?.uploadId)
    if (item) forgetDraftFilePreview(api, item.file, item.ref?.id)
    if (item?.ref) void api(`attachments/${item.ref.id}`, { method: 'DELETE' }).catch(() => {})
    setError('', target)
    update(target, items => items.filter(item => item.key !== key))
  }
  /**
   * Puts `file` in the place of the item `key`, such as an annotated copy of a picture. The item is given up only once
   * the new file is known to be accepted, so a refusal leaves the row as it was and says why; false then.
   */
  const replace = (key: string, file: File): boolean => {
    const target = trayRef.current
    const index = target.items.findIndex(item => item.key === key)
    if (!canAdd || index < 0) return false
    const refusal = addRefusal(file, caps)
    if (refusal) {
      setError(refusal, target)
      return false
    }
    const next: DraftAttachment = {
      key: crypto.randomUUID(),
      ...(target.items[index]!.figure ? { figure: target.items[index]!.figure, figureBound: target.items[index]!.figureBound } : {}),
      requestId: newRequestId(),
      file,
      status: 'uploading',
      progress: 0,
      ...(shrinkLimit(file, caps) === undefined ? {} : { shrink: true as const }),
    }
    remove(key)
    setNote('')
    update(target, items => [...items.slice(0, index), next, ...items.slice(index)])
    start(next.key, false, target)
    return true
  }
  const validateReady = (target: SharedAttachmentTray): string[] | undefined => {
    if (target.items.some(item => item.status === 'refused')) {
      setError(COPY.refused, target)
      return
    }
    if (target.items.some(item => item.status !== 'ready' || !item.ref)) {
      setError(COPY.notReady, target)
      return
    }
    // A Harness that takes files takes every one, natively or by its path; an older one only what it names.
    if (
      !caps?.files
      && target.items.some(item =>
        item.ref?.kind === 'image' ? !caps?.images : item.ref?.kind === 'file' || !caps?.text || draftSize(item) > caps.textBytes,
      )
    ) {
      setError(caps?.reason ?? COPY.notAccepted, target)
      return
    }
    return target.items.map(item => item.ref!.id)
  }
  /** Synchronous fast path when no upload is in flight, avoiding an extra async render tick on ordinary sends. */
  const readyIds = (): string[] | 'wait' | undefined => {
    const target = trayRef.current
    if (preparing) return undefined
    if (target.jobs.size > 0) return 'wait'
    setError('', target)
    return validateReady(target)
  }
  const wait = async (): Promise<string[] | undefined> => {
    const target = trayRef.current
    if (preparing) return
    const current = target.generation
    setError('', target)
    if (target.jobs.size > 0) {
      setPreparing(true)
      try {
        await Promise.all([...target.jobs.values()].map(job => job.promise))
      } finally {
        if (current === target.generation) setPreparing(false)
      }
      if (current !== target.generation) return
    }
    return validateReady(target)
  }
  return {
    items,
    lastFigure: tray.lastFigure,
    releaseFigures: (kept: ReadonlySet<number>) => {
      const expired = (item: DraftAttachment) => item.figureBound && item.figure && !kept.has(item.figure)
      if (tray !== trayRef.current || items !== tray.items || !items.some(expired)) return
      update(tray, current => current.map(item => (expired(item) ? { ...item, figureBound: false } : item)))
    },
    bindFigures: (figures: ReadonlyMap<string, number>, selected: string) => {
      if (tray !== trayRef.current || items !== tray.items || !canAdd) return false
      tray.lastFigure = Math.max(tray.lastFigure, ...figures.values())
      update(tray, current =>
        current.map(item => {
          const figure = figures.get(item.key)
          return figure ? { ...item, figure, figureBound: item.key === selected || item.figureBound } : item
        }),
      )
      return true
    },
    canAdd,
    trayKey: resolvedKey,
    caps,
    checking,
    note,
    /** What `note` leaves out, behind its Hint. */
    noteDetail: note ? noteDetail : '',
    /** Pressing the button when nothing can be attached: says why, in place, with any detail behind a Hint. */
    explain: (reason: string, detail = '') => {
      setNote(reason)
      setNoteDetail(detail)
    },
    heldBack: heldBack && (items.length > 0 || heldRefs) ? heldBack : undefined,
    error: attachmentDraftError(error, readFailure, connectionReported),
    dismissError: error ? () => setError('', tray) : undefined,
    preparing,
    add,
    reuse,
    remove,
    replace,
    retry: (key: string, acknowledged = false) => start(key, acknowledged),
    markReleased,
    readyIds,
    wait,
    cancel: () => {
      const target = trayRef.current
      target.generation++
      for (const job of target.jobs.values()) job.controller.abort()
      target.jobs.clear()
      update(target, items =>
        items.map(item => (item.status === 'uploading' ? { ...item, status: 'failed', error: COPY.uploadCancelled } : item)),
      )
      setPreparing(false)
    },
    /** Its files went with a message: the Host owns them now. */
    clear: () => resetTray(trayRef.current, true),
    setError: (text: string) => setError(text),
  }
}
export type AttachmentDraftController = ReturnType<typeof useAttachments>
