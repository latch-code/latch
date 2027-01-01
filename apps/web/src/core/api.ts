import { MODEL_EFFORT, NOT_ACCEPTED_5XX, TEAM_LIMITS, isFileReference, type FileMention } from '@latch-code/protocol'
import {
  ATTACHMENT_FILE_BYTES,
  ATTACHMENT_LARGE_PART_BYTES,
  isAttachmentRef,
  type AttachmentRef,
  type AttachmentUpload,
  type AttachmentUploadView,
} from '@latch-code/protocol'
import type { ApiFailure, ModelRef, TaskMode, WorktreeStart } from '@latch-code/protocol'
import { defineCopy } from './i18n.ts'
import { describeFailure } from './securityCopy.ts'
import { readStorage } from './storageKeys.ts'
import { conversationIdsIn, isConversationRefIds } from './conversationReferences.ts'
import { hostApiUrl, isHostId, storageScope, type HostRef, type HostTarget } from './apiHost.ts'

export { storageScope, type HostRef, type HostTarget }

const COPY = defineCopy(
  {
    timeout: '请求超时；Latch 可能仍在处理，请同步状态后确认结果。',
    avatarInvalid: '图片不可用。',
    avatarResponse: '上传响应无效，请重试。',
    avatarInterrupted: '上传连接中断，Mac 可能已经保存。',
    attachmentSize: '附件大小不可用。',
    attachmentMetadata: '附件元数据过长。',
    attachmentRetry: '附件上传响应无效，请重试。',
    attachmentInterrupted: '附件上传连接中断，请重试。',
    uploadCancelled: '上传已取消',
    attachmentResponse: '附件上传响应无效。',
    fileRange: '文件读取范围不可用。',
    noAnswer: (computer?: string) => (computer ? `连不上 ${computer} 上的 Latch` : '连不上 Latch'),
    cancelled: '已取消',
    pageError: '页面出错了。刷新页面后再试一次。',
  },
  {
    timeout: 'The request timed out. Latch may still be processing it. Sync to check the outcome.',
    avatarInvalid: 'Image unavailable.',
    avatarResponse: 'Invalid upload response. Try again.',
    avatarInterrupted: 'The upload disconnected. Latch may already have saved it.',
    attachmentSize: 'The attachment size is unavailable.',
    attachmentMetadata: 'The attachment metadata is too long.',
    attachmentRetry: 'Invalid attachment upload response. Try again.',
    attachmentInterrupted: 'The attachment upload disconnected. Try again.',
    uploadCancelled: 'Upload cancelled',
    attachmentResponse: 'Invalid attachment upload response.',
    fileRange: 'The file range is unavailable.',
    noAnswer: (computer?: string) => (computer ? `Can’t reach Latch on ${computer}` : 'Can’t reach Latch'),
    cancelled: 'Cancelled',
    pageError: 'Something went wrong on this page. Reload it and try again.',
  },
)

/**
 * An explicit server rejection; network errors remain distinguishable. `details` carries the rest of the error body;
 * `hostMessage` is the body's own `message`, for `describeFailure` to weigh when the message is read.
 */
export class ApiError extends Error {
  readonly details: Readonly<Partial<ApiFailure>>
  /** The Host that answered: `null` for the page's own. What follows a refusal (a confirmation's ticket) goes there too. */
  host: HostTarget = null
  constructor(
    readonly status: number,
    readonly code: string,
    message: string | (() => string),
    details: Partial<ApiFailure> = {},
    readonly hostMessage?: string,
  ) {
    super(typeof message === 'string' ? message : undefined)
    if (typeof message === 'function') Object.defineProperty(this, 'message', { configurable: true, get: message })
    this.name = 'ApiError'
    this.details = details
  }
}

export class ApiTimeoutError extends Error {
  constructor() {
    super()
    Object.defineProperty(this, 'message', { configurable: true, get: () => COPY.timeout })
    this.name = 'ApiTimeoutError'
  }
}

/**
 * A request that got no answer at all: fetch itself failed (the Host stopped, the network is down, or the desktop app's
 * proxy gave up on the connection). Unlike a bug in the page, this really is the connection.
 */
export class NoAnswerError extends Error {
  /** The Host that did not answer: `null` for the page's own. */
  host: HostTarget = null
  constructor(options?: ErrorOptions) {
    super('No answer', options)
    this.name = 'NoAnswerError'
  }
}

/**
 * A failure decided in this page with a message for the user, such as a local
 * confirmation that was denied. `definitive`: the request was not executed.
 * `handled`: the message is already on screen (e.g. in the confirmation dialog).
 */
export class ClientError extends Error {
  constructor(
    message: string | (() => string),
    readonly reason: string,
    readonly options: { definitive?: boolean; handled?: boolean } = {},
  ) {
    super(typeof message === 'string' ? message : undefined)
    if (typeof message === 'function') Object.defineProperty(this, 'message', { configurable: true, get: message })
    this.name = 'ClientError'
  }
  get definitive(): boolean {
    return this.options.definitive ?? true
  }
  get handled(): boolean {
    return this.options.handled ?? false
  }
}

/**
 * Text written for the person, thrown by the page itself (a refusal, an invalid answer, a dialog's own reason): shown as
 * it is, never as 「页面出错了」. Whether a write behind it ran stays as unknown as for any error that is not the Host's.
 * `pnpm lint` keeps `new Error` in apps/web/src to ASCII literals (scripts/oxlint-rules.ts).
 */
export class MessageError extends ClientError {
  constructor(message: string | (() => string), options?: ErrorOptions) {
    super(message, 'message', { definitive: false })
    this.name = 'MessageError'
    if (options && 'cause' in options) this.cause = options.cause
  }
}

/**
 * Hooks the session layer installs: `renew` rotates an expiring credential
 * (resolving false when it cannot), `unauthorized` reports any other 401 so the
 * app can return to enrollment even when the failing call was not the snapshot.
 */
export interface AuthHooks {
  renew?: () => Promise<boolean>
  unauthorized?: (error: ApiError) => void
}
const authHooks: AuthHooks = {}
export function setAuthHooks(hooks: AuthHooks): () => void {
  Object.assign(authHooks, hooks)
  return () => {
    if (authHooks.renew === hooks.renew) delete authHooks.renew
    if (authHooks.unauthorized === hooks.unauthorized) delete authHooks.unauthorized
  }
}

export interface ApiOptions {
  method?: string
  body?: object
  signal?: AbortSignal
  /** Zero for a cancellable operation that may take as long as a complete file verification. */
  timeoutMs?: number
  /** A consumed local confirmation (`x-latch-confirmation`) for a request the Host asked to confirm. */
  confirmation?: string
  /** Optional inline projection requested from the Host (`x-latch-include`). */
  include?: 'detail' | 'detail-tail'
  /** Renewal requests themselves, and retries after a renewal, must not trigger another renewal. */
  noRenew?: boolean
  /** Internal: the one automatic retry after `429 rate-limited` has been used. */
  rateRetried?: boolean
  /** Only the status matters (a renewal's cookie arrives with the headers), so a 2xx body is not read. */
  discardBody?: boolean
  /** Reads the headers of a 2xx response, for example `x-latch-audit` on a change that lowered permissions. */
  onHeaders?: (headers: Headers) => void
  /** Adjudicated file bytes use the same authentication, abort and renewal path as JSON. */
  response?: 'bytes'
  range?: { start: number; end?: number }
  ifMatch?: string
  /** Conditional GET entity tag (`If-None-Match`); paired with `allowNotModified` to handle `304 Not Modified`. */
  ifNoneMatch?: string
  /** Accept `304 Not Modified` as a non-error response (returning `undefined`) and report status/headers via `onMeta`. */
  allowNotModified?: boolean
  /** Reports response status and headers for conditional caching (`ETag`, `304 Not Modified`). */
  onMeta?: (meta: { status: number; headers: Headers }) => void
}

const MAX_AUTOMATIC_WAIT_SECONDS = 5
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

async function failureOf(response: Response, signal?: AbortSignal): Promise<ApiError> {
  let failure: Partial<ApiFailure> = {}
  try {
    failure = (await response.json()) as Partial<ApiFailure>
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    /* Non-JSON proxy failures use the HTTP status below. */
  }
  const code = typeof failure.error === 'string' ? failure.error : 'request-failed'
  const { error: _code, message, ...details } = failure
  const status = response.status
  // Read on display, so the words follow the page's language; only describeFailure decides whether the Host's show.
  const host = typeof message === 'string' ? message.slice(0, 4096) : undefined
  return new ApiError(status, code, () => describeFailure(status, code, host === undefined ? {} : { host }, details), details, host)
}

async function requestApi<T>(
  target: HostTarget,
  path: string,
  options: ApiOptions,
  allowNotModified: boolean,
): Promise<{ status: number; data: T; headers: Headers }> {
  // The page's credential and its renewal belong to the page's own Host; another computer's are main's.
  const own = target === null
  const controller = new AbortController()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (options.confirmation !== undefined) headers['x-latch-confirmation'] = options.confirmation
  if (options.include !== undefined) headers['x-latch-include'] = options.include
  if (options.range) headers.Range = `bytes=${options.range.start}-${options.range.end ?? ''}`
  if (options.ifMatch) headers['if-match'] = options.ifMatch
  if (options.ifNoneMatch) headers['if-none-match'] = options.ifNoneMatch
  // Checked before anything is sent, so what the page got wrong (a header that is not Latin-1, a body that cannot be
  // serialised) throws here as the page's own error, never as a request without an answer.
  // The constructor rejects any value fetch would, before anything is sent.
  // oxlint-disable-next-line no-new
  new Headers(headers)
  const init: RequestInit = {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: controller.signal,
  }
  const forwardAbort = () => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) forwardAbort()
  else options.signal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = options.timeoutMs === 0 ? undefined : setTimeout(() => controller.abort(new ApiTimeoutError()), options.timeoutMs ?? 15_000)
  let failure: ApiError | undefined
  // A throw from the caller's own onHeaders is the page's, not the connection's.
  let inCaller = false
  try {
    const response = await fetch(hostApiUrl(target, path), init)
    if (allowNotModified && response.status === 304) {
      inCaller = true
      options.onHeaders?.(response.headers)
      inCaller = false
      void response.body?.cancel().catch(() => {})
      return { status: 304, data: undefined as T, headers: response.headers }
    }
    if (!response.ok) failure = await failureOf(response, controller.signal)
    else {
      inCaller = true
      options.onHeaders?.(response.headers)
      inCaller = false
      if (response.status === 204 || options.discardBody) {
        void response.body?.cancel().catch(() => {})
        return { status: response.status, data: undefined as T, headers: response.headers }
      }
      const data = (options.response === 'bytes' ? await response.arrayBuffer() : await response.json()) as T
      return { status: response.status, data, headers: response.headers }
    }
  } catch (error) {
    if (controller.signal.reason instanceof ApiTimeoutError) throw controller.signal.reason
    // fetch and reading a truncated/cut body reject with TypeError or SyntaxError; the answer never arrived whole.
    if ((error instanceof TypeError || error instanceof SyntaxError) && !controller.signal.aborted && !inCaller)
      throw Object.assign(new NoAnswerError({ cause: error }), { host: target })
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forwardAbort)
  }
  if (failure === undefined) throw new Error('unreachable')
  failure.host = target
  if (own && failure.status === 401 && failure.code === 'renewal-required' && !options.noRenew && authHooks.renew) {
    if (await authHooks.renew().catch(() => false)) {
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
      return requestApi<T>(target, path, { ...options, noRenew: true }, allowNotModified)
    }
  }
  if (own && failure.status === 401 && failure.code !== 'renewal-required') authHooks.unauthorized?.(failure)
  // A refused request was not executed, so one automatic retry after a short wait is safe.
  const wait = failure.details.retryAfter
  if (
    failure.status === 429
    && failure.code === 'rate-limited'
    && typeof wait === 'number'
    && wait <= MAX_AUTOMATIC_WAIT_SECONDS
    && !options.signal?.aborted
    && !options.rateRetried
  ) {
    await pause(Math.max(0, wait) * 1000, options.signal)
    return requestApi<T>(target, path, { ...options, rateRetried: true }, allowNotModified)
  }
  throw failure
}

/** Cookie-authenticated API (the desktop shell adds its own header). Credentials never enter a URL or browser storage. */
async function callApi<T>(target: HostTarget, path: string, options: ApiOptions = {}): Promise<T> {
  const result = await requestApi<T>(target, path, options, options.allowNotModified === true)
  options.onMeta?.({ status: result.status, headers: result.headers })
  return result.data
}

type AvatarOptions = { onProgress?: (loaded: number, total: number) => void; retried?: boolean }

/**
 * One Host's API, bound when it is made. A component reads the one of its place in the tree with `useApi()`; a plain
 * function takes it as its first argument. Nothing reads a "current computer" at call time, so a request started for
 * one computer finishes on that computer whatever the person opens next.
 */
export interface HostApi extends HostRef {
  <T>(path: string, options?: ApiOptions): Promise<T>
  /** Another computer in the desktop app's unified shell; `null` for the Host this page was served by. */
  readonly hostId: string | null
  /** The Host this page was served by: only there do this page's native bridges and its own credential apply. */
  readonly own: boolean
  /** Keeps one computer's cached answers apart from another's: empty for the page's own Host, `<hostId>:` otherwise. */
  readonly scope: string
  /** The address of `path` for an element that loads it itself. `download` marks a file saved to disk. */
  url(path: string, options?: { download?: boolean }): string
  uploadAttachment(file: Blob, metadata: AttachmentUpload, options?: UploadOptions): Promise<AttachmentRef>
  uploadAgentAvatar<T>(
    agentId: string,
    picture: Blob,
    request: { requestId: string; baseRevision: number },
    options?: AvatarOptions,
  ): Promise<T>
  fileBytes(handle: string, start?: number, end?: number, signal?: AbortSignal, etag?: string, source?: 'attachment'): Promise<ArrayBuffer>
}

function createHostApi(target: HostTarget): HostApi {
  const call = <T>(path: string, options?: ApiOptions) => callApi<T>(target, path, options)
  return Object.freeze(
    Object.assign(call, {
      hostId: target,
      own: target === null,
      scope: target === null ? '' : `${target}:`,
      url: (path: string, options?: { download?: boolean }) => hostApiUrl(target, path, options),
      uploadAttachment: (file: Blob, metadata: AttachmentUpload, options: UploadOptions = {}) =>
        uploadAttachment(target, file, metadata, options),
      uploadAgentAvatar: <T>(
        agentId: string,
        picture: Blob,
        request: { requestId: string; baseRevision: number },
        options: AvatarOptions = {},
      ) => uploadAgentAvatar<T>(target, agentId, picture, request, options),
      fileBytes: (handle: string, start?: number, end?: number, signal?: AbortSignal, etag?: string, source?: 'attachment') =>
        fileBytes(target, handle, start, end, signal, etag, source),
    }),
  )
}

/**
 * The Host this page was served by. For what belongs to the page itself whichever computer is on screen: signing in,
 * renewal, this device's appearance and shortcuts, and the places that set a subtree's Host. Feature code takes its
 * Host from `useApi()` or an argument instead.
 */
export const pageApi: HostApi = createHostApi(null)

/** The API of the Host a failure came from, for what continues that same request. */
export const apiOf = (target: HostTarget): HostApi => (target === null ? pageApi : hostApi(target))

const remoteApis = new Map<string, HostApi>()
/** Another computer's API in the desktop app's unified shell; one stable object per computer. */
export function hostApi(hostId: string): HostApi {
  if (!isHostId(hostId)) throw new TypeError('Invalid host')
  let made = remoteApis.get(hostId)
  if (!made) {
    made = createHostApi(hostId)
    remoteApis.set(hostId, made)
  }
  return made
}

/**
 * An Agent's picture, as raw bytes with its progress: `requestId` and the revision the person saw go beside it, so a
 * retry of a result that stayed unknown is the same request with the same Blob. Answers the Host's reply as it is.
 */
async function uploadAgentAvatar<T>(
  target: HostTarget,
  agentId: string,
  picture: Blob,
  request: { requestId: string; baseRevision: number },
  options: AvatarOptions = {},
): Promise<T> {
  if (!/^agt_[a-f0-9-]{36}$/u.test(agentId) || picture.size <= 0) throw new ClientError(() => COPY.avatarInvalid, 'agent-avatar-invalid')
  const own = target === null
  const query = new URLSearchParams({ requestId: request.requestId, baseRevision: String(request.baseRevision) })
  const response = await new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', hostApiUrl(target, `custom-agents/${agentId}/avatar-image?${query.toString()}`))
    xhr.withCredentials = true
    xhr.timeout = 60_000
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.setRequestHeader('accept', 'application/json')
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) options.onProgress?.(Math.min(event.loaded, picture.size), picture.size)
    }
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status > 599 || xhr.responseText.length > 1024 * 1024) {
        reject(new ClientError(() => COPY.avatarResponse, 'agent-avatar-response', { definitive: false }))
        return
      }
      resolve(new Response(xhr.responseText, { status: xhr.status, headers: { 'content-type': 'application/json' } }))
    }
    xhr.onerror = () => {
      reject(new ClientError(() => COPY.avatarInterrupted, 'agent-avatar-upload', { definitive: false }))
    }
    xhr.ontimeout = () => {
      reject(new ApiTimeoutError())
    }
    xhr.send(picture)
  })
  if (response.ok) return (await response.json()) as T
  const failure = await failureOf(response)
  if (
    own
    && !options.retried
    && failure.status === 401
    && failure.code === 'renewal-required'
    && (await authHooks.renew?.().catch(() => false))
  )
    return uploadAgentAvatar<T>(target, agentId, picture, request, { ...options, retried: true })
  if (own && failure.status === 401 && failure.code !== 'renewal-required') authHooks.unauthorized?.(failure)
  throw failure
}

interface UploadOptions {
  signal?: AbortSignal
  onProgress?: (loaded: number, total: number) => void
  onUploadId?: (id: string) => void
}
const manifests = new WeakMap<Blob, string>()

/** WebCrypto needs its input in memory. Hash one part at a time, then 32 bytes per part, once per immutable Blob. */
async function partsDigest(file: Blob, options: UploadOptions): Promise<string> {
  const known = manifests.get(file)
  if (known) return known
  const bytes = ATTACHMENT_LARGE_PART_BYTES
  const digests = new Uint8Array(Math.ceil(file.size / bytes) * 32)
  for (let offset = 0; offset < file.size; offset += bytes) {
    options.signal?.throwIfAborted()
    const part = await file.slice(offset, offset + bytes).arrayBuffer()
    digests.set(new Uint8Array(await crypto.subtle.digest('SHA-256', part)), (offset / bytes) * 32)
    options.onProgress?.((offset + part.byteLength) * 0.1, file.size)
  }
  const digest = await crypto.subtle.digest('SHA-256', digests)
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  manifests.set(file, hex)
  return hex
}

function invalidUpload() {
  return new ClientError(() => COPY.attachmentResponse, 'attachment-response', { definitive: false })
}

async function uploadLargeFile(target: HostTarget, file: Blob, metadata: AttachmentUpload, options: UploadOptions): Promise<AttachmentRef> {
  const { secretAcknowledged, ...start } = metadata
  const { signal } = options
  const partsSha256 = await partsDigest(file, options)
  signal?.throwIfAborted()
  const result = await callApi<{ upload?: AttachmentUploadView; attachment?: AttachmentRef }>(target, 'attachments/uploads', {
    method: 'POST',
    body: { ...start, kind: 'file', partsSha256 },
    signal,
  })
  const checked = (ref: unknown) => {
    if (!isAttachmentRef(ref) || ref.size !== file.size) throw invalidUpload()
    return ref
  }
  if (result.attachment) return checked(result.attachment)
  const state = result.upload
  const bytes = ATTACHMENT_LARGE_PART_BYTES,
    count = Math.ceil(file.size / bytes)
  if (
    !state
    || typeof state.id !== 'string'
    || !/^[A-Za-z0-9_-]{22}$/u.test(state.id)
    || state.requestId !== metadata.requestId
    || state.size !== file.size
    || state.parts !== count
    || state.partBytes !== bytes
    || (state.next !== null && (!Number.isSafeInteger(state.next) || state.next < 0 || state.next >= count))
  )
    throw invalidUpload()
  if (state.attachment) return checked(state.attachment)
  options.onUploadId?.(state.id)
  const base = `attachments/uploads/${state.id}`
  const progress = (sent: number) => options.onProgress?.(file.size * 0.1 + sent * 0.89, file.size)
  progress(Math.min(file.size, (state.next ?? count) * bytes))
  for (let index = state.next ?? count; index < count; index++) {
    signal?.throwIfAborted()
    const offset = index * bytes
    const part = file.slice(offset, offset + bytes)
    const answer = await uploadBody(target, part, `${base}/parts/${index}`, undefined, {
      signal,
      onProgress: loaded => progress(offset + loaded),
    })
    const { upload } = (await answer.json()) as { upload?: AttachmentUploadView }
    if (upload?.id !== state.id || upload.next !== (index + 1 < count ? index + 1 : null)) throw invalidUpload()
  }
  const done = await callApi<{ attachment: unknown }>(target, `${base}/complete`, {
    method: 'POST',
    body: { secretAcknowledged },
    signal,
    timeoutMs: 0,
  })
  return checked(done.attachment)
}

/** Raw upload keeps file bytes out of JSON; every retry carries the same immutable Blob and requestId. */
async function uploadAttachment(
  target: HostTarget,
  file: Blob,
  metadata: AttachmentUpload,
  options: UploadOptions = {},
): Promise<AttachmentRef> {
  if (metadata.size !== file.size || file.size <= 0 || !Number.isSafeInteger(file.size))
    throw new ClientError(() => COPY.attachmentSize, 'attachment-too-large')
  if (file.size > ATTACHMENT_FILE_BYTES) return uploadLargeFile(target, file, metadata, options)
  const bytes = new TextEncoder().encode(JSON.stringify(metadata)),
    header = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/u, '')
  if (header.length > 4096) throw new ClientError(() => COPY.attachmentMetadata, 'attachment-invalid')
  const response = await uploadBody(target, file, 'attachments', header, options)
  const value = (await response.json()) as { attachment?: unknown }
  if (!isAttachmentRef(value.attachment)) throw invalidUpload()
  return value.attachment
}

async function uploadBody(
  target: HostTarget,
  file: Blob,
  path: string,
  header: string | undefined,
  options: UploadOptions,
  retried = false,
): Promise<Response> {
  const own = target === null
  const response = await new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest(),
      abort = () => xhr.abort()
    const cleanup = () => options.signal?.removeEventListener('abort', abort)
    xhr.open(header ? 'POST' : 'PUT', hostApiUrl(target, path))
    xhr.withCredentials = true
    xhr.timeout = 60_000
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    if (header) xhr.setRequestHeader('x-latch-attachment', header)
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) options.onProgress?.(Math.min(event.loaded, file.size), file.size)
    }
    xhr.onload = () => {
      cleanup()
      if (xhr.status < 200 || xhr.status > 599 || xhr.responseText.length > 65_536) {
        reject(new ClientError(() => COPY.attachmentRetry, 'attachment-response', { definitive: false }))
        return
      }
      resolve(new Response(xhr.responseText, { status: xhr.status, headers: { 'content-type': 'application/json' } }))
    }
    xhr.onerror = () => {
      cleanup()
      reject(new ClientError(() => COPY.attachmentInterrupted, 'attachment-upload', { definitive: false }))
    }
    xhr.ontimeout = () => {
      cleanup()
      reject(new ApiTimeoutError())
    }
    xhr.onabort = () => {
      cleanup()
      reject(new DOMException(COPY.uploadCancelled, 'AbortError'))
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) {
      cleanup()
      reject(new DOMException(COPY.uploadCancelled, 'AbortError'))
      return
    }
    xhr.send(file)
  })
  if (response.ok) return response
  const failure = await failureOf(response)
  if (
    !retried
    && !options.signal?.aborted
    && ((failure.status === 409 && failure.code === 'upload-retry')
      || (own && failure.status === 401 && failure.code === 'renewal-required' && (await authHooks.renew?.().catch(() => false))))
  )
    return uploadBody(target, file, path, header, options, true)
  if (own && failure.status === 401 && failure.code !== 'renewal-required') authHooks.unauthorized?.(failure)
  throw failure
}

function fileBytes(
  target: HostTarget,
  handle: string,
  start?: number,
  end?: number,
  signal?: AbortSignal,
  etag?: string,
  source?: 'attachment',
): Promise<ArrayBuffer> {
  if (
    !/^[A-Za-z0-9_-]{22}$/u.test(handle)
    || (start !== undefined && (!Number.isSafeInteger(start) || start < 0))
    || (end !== undefined && (!Number.isSafeInteger(end) || end < (start ?? 0)))
  )
    return Promise.reject(new ClientError(() => COPY.fileRange, 'file-range'))
  return callApi<ArrayBuffer>(target, source === 'attachment' ? `attachments/${handle}/content` : `files/${handle}`, {
    response: 'bytes',
    ...(etag && /^"[a-f0-9]{32}"$/u.test(etag) ? { ifMatch: etag } : {}),
    timeoutMs: source === 'attachment' ? 90_000 : 60_000,
    ...(start !== undefined || end !== undefined ? { range: { start: start ?? 0, ...(end === undefined ? {} : { end }) } } : {}),
    ...(signal ? { signal } : {}),
  })
}

/** Each Host as `computerLabel` names it, by `HostApi.scope`; the shell of that Host sets it once the snapshot says. */
const computers = new Map<string, string>()
export function setErrorComputer(api: HostRef, label: string): void {
  computers.set(api.own || api.hostId === null ? '' : `${api.hostId}:`, label)
}

const logged = new WeakSet<object>()

/**
 * What a failure says, never blaming the network for anything but a request without an answer: the Host's and the
 * page's own messages as they are, 「连不上 … 上的 Latch」 for no answer, and for anything else (a bug in this page)
 * one plain sentence that says to reload, with its name and stack in the console only, since nothing is reported anywhere.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof NoAnswerError) return COPY.noAnswer(computers.get(error.host === null ? '' : `${error.host}:`))
  // The desktop app answers for another computer that does not: as without an answer, the words say which one.
  if (error instanceof ApiError && error.code === 'host-unavailable' && error.host !== null) {
    const computer = computers.get(`${error.host}:`)
    if (computer) return COPY.noAnswer(computer)
  }
  if (error instanceof ApiError || error instanceof ApiTimeoutError || error instanceof ClientError) return error.message
  const name = error instanceof Error || error instanceof DOMException ? error.name : ''
  if (name === 'ClipboardError') return (error as Error).message
  if (name === 'AbortError') return COPY.cancelled
  if (error !== null && typeof error === 'object' && !logged.has(error)) {
    logged.add(error)
    console.error('[Latch] 页面出错', error)
  } else if (error === null || typeof error !== 'object') console.error('[Latch] 页面出错', error)
  return COPY.pageError
}

/**
 * A change that reduces permissions still applies when the Host cannot write its audit log; the Host then answers
 * `x-latch-audit: failed`, and the page says so with the catalog text.
 */
export const auditFailed = (headers: Headers) => headers.get('x-latch-audit') === 'failed'

/** Inline text for a failure, or '' when the message is already shown elsewhere (the confirmation dialog). */
export function inlineError(error: unknown): string {
  return error instanceof ClientError && error.handled ? '' : errorMessage(error)
}

/**
 * A write whose outcome is unknown: retry it with the same requestId instead of assuming failure. A 5xx whose code says
 * the Host accepted nothing (`NOT_ACCEPTED_5XX`, such as a Harness that could not start) is a definite failure.
 */
export function isUncertain(error: unknown): boolean {
  if (error instanceof ClientError) return !error.definitive
  if (!(error instanceof ApiError)) return true
  return error.code === 'steer-unknown' || error.status === 408 || (error.status >= 500 && !NOT_ACCEPTED_5XX.has(error.code))
}

/** The exact request a device sent, kept until the Host confirms it so a retry repeats it verbatim. */
export interface PendingSubmission {
  requestId: string
  prompt: string
  sessionId?: string
  mode?: TaskMode
  harnessId?: string
  model?: ModelRef
  workspaceId?: string
  /** The new session writes plugins in its own folder. */
  pluginCreation?: true
  /** `moved`: the same conversation going on with another Harness. */
  forkOf?: { taskId: string; upToMessageId: string; moved?: true; brief?: true }
  /** 从这里编辑 on a session's first message: the Host makes the new session from that session (`editOf`). */
  editOf?: { taskId: string }
  queue?: true
  /** With `queue`, in a session at rest: the Host sends it once this time has come. */
  sendAt?: string
  /** This session's team panel asked the Harness to delegate this turn. */
  teamRequest?: true
  /** This turn asks the session's agent to propose a team split (`propose_todos`) with an execution-side guide. */
  teamSplit?: true
  /** Saved Team Preset (`tpr_…`) active on a `teamSplit` turn. */
  teamPresetId?: string
  /** This request authorizes the lead to form one team from its proposed roster. */
  autoTeam?: true
  autoTeamAgents?: string[]
  autoTeamEdits?: true
  /** Optional acceptance criteria (`验收要求`) for drafting or starting the team. */
  acceptance?: string
  /** Into the running turn when its harness takes that, queued otherwise. */
  steer?: true
  /** This turn starts a new context in the session. */
  freshContext?: true
  fileRefs?: FileMention[]
  /** Selected draft grants, fixed together with the first message and its request ID. */
  conversationRefIds?: string[]
  attachmentIds?: string[]
  /** A new session's picks from the Harness's own options. */
  config?: Array<{ configId: string; value: string }>
  /**
   * The mode the draft showed as the Harness's own configured one, with no mode picked in `config`: the Host reads those
   * settings back itself and starts in it only if they still say the same (`cliStartMode`).
   */
  startMode?: string
  /** A new session on the Harness's own default model, chosen as such: the project's 默认模型 does not replace it. */
  ownModel?: true
  /** A new session starts in a worktree of its project: `true` from the folder's HEAD, or another start point. */
  worktree?: true | WorktreeStart
  /** A new session of one of 我的 Agent (a delegation); the Host fills what the request leaves out from the Agent. */
  customAgentId?: string
  /** An earlier prompt sent again (重试): it never came from the input, so delivering it leaves the session's draft. */
  resent?: true
  /** A new session of this 待办 (再开一个): `POST /work/items/:id/start`, whose requests the Host keeps apart from `POST /tasks`. */
  itemId?: string
  /** With `itemId`: the 待办's revision the person saw when sending (`baseRevision`); another is 409 `item-changed`. */
  itemRevision?: number
  /** A deliberate override of the worktree suggested by a task. Older pending starts omit it. */
  itemProjectFolder?: true
  /** A new session started from the board's 新建: once the Host takes it, the page stays on the board. Never sent. */
  stay?: true
}

/** The submission took the input's text, attachments and file references; a prompt sent again (`resent`) took none. */
export const fromInput = (submission: Pick<PendingSubmission, 'resent'>): boolean => submission.resent !== true

/** A stored start point, as the Host accepts it; anything else is dropped. */
function worktreeStartOf(value: unknown): true | WorktreeStart | undefined {
  if (value === true) return true
  if (typeof value !== 'object' || value === null) return undefined
  const item = value as Record<string, unknown>
  const text = (field: unknown) => typeof field === 'string' && field.length > 0 && field.length <= 200
  if (item.from === 'head') return { from: 'head' }
  if (item.from === 'selected-head') {
    const { folderIds, selectionKey } = item
    if (
      !Array.isArray(folderIds)
      || !folderIds.length
      || folderIds.length > 8
      || !folderIds.every((id): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/u.test(id))
      || new Set(folderIds).size !== folderIds.length
      || typeof selectionKey !== 'string'
      || !/^[a-f0-9]{64}$/u.test(selectionKey)
    )
      return undefined
    return { from: 'selected-head', folderIds, selectionKey }
  }
  if (
    item.from === 'pr'
    && typeof item.repository === 'string'
    && item.repository.length > 0
    && item.repository.length <= 512
    && typeof item.commit === 'string'
    && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(item.commit)
    && typeof item.number === 'number'
    && Number.isInteger(item.number)
    && item.number > 0
    && item.number < 1_000_000_000
    && typeof item.proof === 'string'
    && /^[0-9a-f]{64}$/u.test(item.proof)
  )
    return { from: 'pr', number: item.number, repository: item.repository, commit: item.commit, proof: item.proof }
  if (item.from === 'commit' && text(item.ref)) return { from: 'commit', ref: item.ref as string }
  if (item.from === 'branch' && text(item.branch)) return { from: 'branch', branch: item.branch as string }
  if (item.from === 'reuse' && typeof item.name === 'string' && /^\d{8}-[0-9a-f]{4}$/u.test(item.name))
    return { from: 'reuse', name: item.name }
  return undefined
}

function modelRef(value: unknown): ModelRef | undefined {
  if (typeof value !== 'object' || value === null) return
  const item = value as Record<string, unknown>
  return typeof item.providerId === 'string' && typeof item.model === 'string'
    ? {
        providerId: item.providerId,
        model: item.model,
        ...(typeof item.effort === 'string' && MODEL_EFFORT.test(item.effort) ? { effort: item.effort } : {}),
      }
    : undefined
}

/** Logical composer/session slot that owns a submission's draft, retry state, and flight lock. */
export type SubmissionTargetKey = 'new' | 'creator' | `session:${string}`

export function submissionTargetKey(submission: Pick<PendingSubmission, 'sessionId' | 'pluginCreation'>): SubmissionTargetKey {
  if (submission.sessionId !== undefined) return `session:${submission.sessionId}`
  return submission.pluginCreation ? 'creator' : 'new'
}

export function targetKeyFor(selectedId: string | null, creating: boolean): SubmissionTargetKey {
  if (selectedId !== null) return `session:${selectedId}`
  return creating ? 'creator' : 'new'
}

const MAX_PENDING_SUBMISSIONS = 64

function parsePendingSubmission(value: unknown): PendingSubmission | null {
  if (typeof value !== 'object' || value === null) return null
  const item = value as Record<string, unknown>
  if (typeof item.requestId !== 'string' || typeof item.prompt !== 'string') return null
  // An assistant's message cannot be sent again: sent without it, it would start an ordinary session.
  if (item.assistantId !== undefined) return null
  for (const field of ['sessionId', 'harnessId', 'workspaceId', 'customAgentId'] as const)
    if (item[field] !== undefined && typeof item[field] !== 'string') return null
  if (item.itemProjectFolder !== undefined && (item.itemProjectFolder !== true || item.itemId === undefined || item.worktree !== undefined))
    return null
  // A start of a 待办 sent anywhere else would open a session outside it: dropped rather than retried as `POST /tasks`.
  if (
    item.itemId !== undefined
    && (typeof item.itemId !== 'string'
      || !/^itm_[A-Za-z0-9_-]{22}$/u.test(item.itemId)
      || typeof item.itemRevision !== 'number'
      || !Number.isInteger(item.itemRevision)
      || item.itemRevision < 1
      || item.sessionId !== undefined
      || item.forkOf !== undefined
      || item.editOf !== undefined
      || item.customAgentId !== undefined)
  )
    return null
  if (item.mode !== undefined && item.mode !== 'chat' && item.mode !== 'agent') return null
  if (
    item.pluginCreation !== undefined
    && (item.pluginCreation !== true
      || item.mode !== 'agent'
      || item.sessionId !== undefined
      || item.workspaceId !== undefined
      || item.forkOf !== undefined
      || item.editOf !== undefined
      || item.worktree !== undefined
      || item.fileRefs !== undefined
      || item.customAgentId !== undefined
      || item.itemId !== undefined)
  )
    return null
  if (item.model !== undefined && modelRef(item.model) === undefined) return null
  if (item.queue !== undefined && item.queue !== true) return null
  if (item.teamRequest !== undefined && (item.teamRequest !== true || typeof item.sessionId !== 'string' || item.steer)) return null
  if (item.teamSplit !== undefined && (item.teamSplit !== true || typeof item.sessionId !== 'string' || item.steer)) return null
  if (
    item.autoTeam !== undefined
    && (item.autoTeam !== true
      || item.teamSplit
      || item.teamRequest
      || item.steer
      || item.queue
      || item.attachmentIds
      || item.fileRefs
      || item.pluginCreation
      || item.forkOf
      || item.editOf
      || item.itemId)
  )
    return null
  if (
    item.autoTeamAgents !== undefined
    && (item.autoTeam !== true
      || !Array.isArray(item.autoTeamAgents)
      || item.autoTeamAgents.length === 0
      || item.autoTeamAgents.length > TEAM_LIMITS.autoMembers
      || !item.autoTeamAgents.every(id => typeof id === 'string' && id.length > 0)
      || new Set(item.autoTeamAgents).size !== item.autoTeamAgents.length)
  )
    return null
  if (item.autoTeamEdits !== undefined && (item.autoTeam !== true || item.autoTeamEdits !== true)) return null
  if (item.acceptance !== undefined && (typeof item.acceptance !== 'string' || (item.teamSplit !== true && item.autoTeam !== true)))
    return null
  if (item.teamPresetId !== undefined && (typeof item.teamPresetId !== 'string' || item.teamSplit !== true)) return null
  if (item.stay !== undefined && (item.stay !== true || item.sessionId !== undefined)) return null
  if (item.steer !== undefined && item.steer !== true) return null
  if (item.sendAt !== undefined && (typeof item.sendAt !== 'string' || Number.isNaN(Date.parse(item.sendAt)) || item.queue !== true))
    return null
  if (item.resent !== undefined && (item.resent !== true || typeof item.sessionId !== 'string')) return null
  if (item.freshContext !== undefined && (item.freshContext !== true || typeof item.sessionId !== 'string')) return null
  if (item.worktree !== undefined && (worktreeStartOf(item.worktree) === undefined || item.sessionId !== undefined)) return null
  const fork = item.forkOf as { taskId?: unknown; upToMessageId?: unknown; moved?: unknown; brief?: unknown } | undefined
  if (fork !== undefined && (!fork || typeof fork.taskId !== 'string' || typeof fork.upToMessageId !== 'string')) return null
  if (fork?.moved !== undefined && fork.moved !== true) return null
  if (fork?.brief !== undefined && (fork.brief !== true || fork.moved !== true)) return null
  const edit = item.editOf as { taskId?: unknown } | undefined
  if (edit !== undefined && (!edit || typeof edit.taskId !== 'string' || fork !== undefined)) return null
  if (
    item.attachmentIds !== undefined
    && (!Array.isArray(item.attachmentIds)
      || item.attachmentIds.length > 8
      || !item.attachmentIds.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/u.test(id)))
  )
    return null
  if (item.fileRefs !== undefined && (!Array.isArray(item.fileRefs) || item.fileRefs.length > 32 || !item.fileRefs.every(isFileReference)))
    return null
  if (item.conversationRefIds !== undefined) {
    const refs = item.conversationRefIds
    if (
      !isConversationRefIds(refs)
      || item.mode !== 'agent'
      || item.sessionId !== undefined
      || item.pluginCreation
      || item.itemId !== undefined
      || item.customAgentId !== undefined
      || fork
      || edit
      || item.autoTeam
    )
      return null
    const markers = new Set(conversationIdsIn(item.prompt))
    if (refs.some(id => !markers.has(id))) return null
  }
  if (
    item.config !== undefined
    && (!Array.isArray(item.config)
      || item.config.length > 16
      || !item.config.every(
        (pick: unknown) =>
          typeof pick === 'object'
          && pick !== null
          && typeof (pick as Record<string, unknown>).configId === 'string'
          && typeof (pick as Record<string, unknown>).value === 'string',
      ))
  )
    return null
  const model = modelRef(item.model)
  const autoTeamAgents = item.autoTeamAgents as string[] | undefined
  return {
    requestId: item.requestId,
    prompt: item.prompt,
    ...(item.pluginCreation === true ? { pluginCreation: true } : {}),
    ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
    ...(item.mode === 'chat' || item.mode === 'agent' ? { mode: item.mode } : {}),
    ...(typeof item.harnessId === 'string' ? { harnessId: item.harnessId } : {}),
    ...(typeof item.workspaceId === 'string' ? { workspaceId: item.workspaceId } : {}),
    ...(typeof item.customAgentId === 'string' && item.sessionId === undefined ? { customAgentId: item.customAgentId } : {}),
    ...(typeof item.itemId === 'string' ? { itemId: item.itemId, itemRevision: item.itemRevision as number } : {}),
    ...(item.itemProjectFolder === true ? { itemProjectFolder: true as const } : {}),
    ...(model ? { model } : {}),
    ...(item.queue === true ? { queue: true as const } : {}),
    ...(typeof item.sendAt === 'string' ? { sendAt: item.sendAt } : {}),
    ...(item.teamRequest === true ? { teamRequest: true } : {}),
    ...(item.teamSplit === true ? { teamSplit: true as const } : {}),
    ...(typeof item.teamPresetId === 'string' ? { teamPresetId: item.teamPresetId } : {}),
    ...(item.autoTeam === true ? { autoTeam: true as const, ...(autoTeamAgents ? { autoTeamAgents } : {}) } : {}),
    ...(item.autoTeamEdits === true ? { autoTeamEdits: true as const } : {}),
    ...(typeof item.acceptance === 'string' ? { acceptance: item.acceptance } : {}),
    ...(item.stay === true ? { stay: true as const } : {}),
    ...(item.steer === true ? { steer: true as const } : {}),
    ...(item.resent === true ? { resent: true as const } : {}),
    ...(item.freshContext === true ? { freshContext: true as const } : {}),
    ...(item.ownModel === true && item.sessionId === undefined ? { ownModel: true as const } : {}),
    ...(worktreeStartOf(item.worktree) ? { worktree: worktreeStartOf(item.worktree)! } : {}),
    ...(fork
      ? {
          forkOf: {
            taskId: fork.taskId as string,
            upToMessageId: fork.upToMessageId as string,
            ...(fork.moved ? { moved: true as const } : {}),
            ...(fork.brief ? { brief: true as const } : {}),
          },
        }
      : {}),
    ...(edit ? { editOf: { taskId: edit.taskId as string } } : {}),
    ...(Array.isArray(item.fileRefs) ? { fileRefs: item.fileRefs as FileMention[] } : {}),
    ...(item.conversationRefIds !== undefined ? { conversationRefIds: item.conversationRefIds as string[] } : {}),
    ...(Array.isArray(item.attachmentIds) ? { attachmentIds: item.attachmentIds as string[] } : {}),
    ...(Array.isArray(item.config)
      ? { config: (item.config as Array<{ configId: string; value: string }>).map(({ configId, value }) => ({ configId, value })) }
      : {}),
    ...(typeof item.startMode === 'string' && item.startMode ? { startMode: item.startMode } : {}),
  }
}

/** Reads every stored pending submission for this device, keyed by its target (or customAgentId for delegations). */
export function readPendingMap(
  key: string,
  slotOf: (submission: PendingSubmission) => string = submissionTargetKey,
): Map<string, PendingSubmission> {
  const result = new Map<string, PendingSubmission>()
  try {
    const value: unknown = JSON.parse(readStorage('localStorage', key) ?? 'null')
    if (typeof value !== 'object' || value === null) return result
    const record = value as Record<string, unknown>
    if (record.version === 2 && typeof record.items === 'object' && record.items !== null && !Array.isArray(record.items)) {
      for (const entry of Object.values(record.items as Record<string, unknown>)) {
        const parsed = parsePendingSubmission(entry)
        if (!parsed) continue
        result.set(slotOf(parsed), parsed)
        if (result.size >= MAX_PENDING_SUBMISSIONS) break
      }
      return result
    }
    const single = parsePendingSubmission(value)
    if (single) result.set(slotOf(single), single)
  } catch {
    /* Corrupted storage reads as empty. */
  }
  return result
}

function writePendingMap(key: string, entries: ReadonlyMap<string, PendingSubmission>): void {
  if (entries.size === 0) {
    localStorage.removeItem(key)
    return
  }
  if (entries.size === 1) {
    const only = entries.values().next().value!
    localStorage.setItem(key, JSON.stringify(only))
    return
  }
  const items: Record<string, PendingSubmission> = {}
  let count = 0
  for (const [slot, submission] of entries) {
    items[slot] = submission
    if (++count >= MAX_PENDING_SUBMISSIONS) break
  }
  localStorage.setItem(key, JSON.stringify({ version: 2, items }))
}

export function writePendingEntry(
  key: string,
  submission: PendingSubmission,
  slotOf: (submission: PendingSubmission) => string = submissionTargetKey,
): void {
  const entries = readPendingMap(key, slotOf)
  entries.set(slotOf(submission), submission)
  writePendingMap(key, entries)
}

export function removePendingEntry(
  key: string,
  requestId: string,
  slotOf: (submission: PendingSubmission) => string = submissionTargetKey,
): void {
  const entries = readPendingMap(key, slotOf)
  let changed = false
  for (const [slot, submission] of entries) {
    if (submission.requestId === requestId) {
      entries.delete(slot)
      changed = true
    }
  }
  if (changed) writePendingMap(key, entries)
}

export function readPending(key: string): PendingSubmission | null {
  return readPendingMap(key).values().next().value ?? null
}

export function writePending(key: string, value: PendingSubmission | null): void {
  if (value === null) localStorage.removeItem(key)
  else localStorage.setItem(key, JSON.stringify(value))
}

/** Maps a stored submission to its HTTP request; optional fields are sent only when chosen. */
export function submissionRequest(submission: PendingSubmission): { path: string; body: Record<string, unknown> } {
  const { requestId, prompt, model } = submission
  const autoTeam = submission.autoTeam
    ? {
        autoTeam: true,
        ...(submission.autoTeamAgents?.length ? { autoTeamAgents: submission.autoTeamAgents } : {}),
        ...(submission.autoTeamEdits ? { autoTeamEdits: true } : {}),
      }
    : {}
  const attachments = {
    ...(submission.attachmentIds?.length ? { attachmentIds: submission.attachmentIds } : {}),
    ...(submission.fileRefs?.length ? { fileRefs: submission.fileRefs } : {}),
  }
  if (submission.sessionId !== undefined) {
    return {
      path: `tasks/${encodeURIComponent(submission.sessionId)}/prompt`,
      body: {
        prompt,
        requestId,
        ...(model ? { model } : {}),
        ...(submission.queue ? { queue: true } : {}),
        ...(submission.sendAt ? { sendAt: submission.sendAt } : {}),
        ...(submission.teamRequest ? { teamRequest: true } : {}),
        ...(submission.teamSplit ? { teamSplit: true } : {}),
        ...(submission.teamPresetId ? { teamPresetId: submission.teamPresetId } : {}),
        ...autoTeam,
        ...(submission.acceptance ? { acceptance: submission.acceptance } : {}),
        ...(submission.steer ? { steer: true } : {}),
        ...(submission.freshContext ? { freshContext: true } : {}),
        ...attachments,
      },
    }
  }
  if (submission.itemId !== undefined) {
    // The 待办's start takes `POST /tasks`'s choices, never a fork or an Agent.
    return {
      path: `work/items/${encodeURIComponent(submission.itemId)}/start`,
      body: {
        prompt,
        requestId,
        baseRevision: submission.itemRevision,
        mode: submission.mode ?? 'agent',
        ...attachments,
        ...(submission.harnessId ? { harnessId: submission.harnessId } : {}),
        ...(model ? { model } : {}),
        ...(submission.workspaceId ? { workspaceId: submission.workspaceId } : {}),
        ...(submission.config?.length ? { config: submission.config } : {}),
        ...(submission.ownModel && !model ? { ownModel: true } : {}),
        ...(submission.worktree ? { worktree: submission.worktree } : submission.itemProjectFolder ? { worktree: false } : {}),
      },
    }
  }
  return {
    path: 'tasks',
    body: {
      prompt,
      requestId,
      ...(submission.conversationRefIds?.length ? { conversationRefIds: submission.conversationRefIds } : {}),
      ...(submission.pluginCreation ? { pluginCreation: true } : {}),
      ...autoTeam,
      ...(submission.autoTeam && submission.acceptance ? { acceptance: submission.acceptance } : {}),
      mode: submission.mode ?? 'agent',
      ...attachments,
      ...(submission.harnessId ? { harnessId: submission.harnessId } : {}),
      ...(model ? { model } : {}),
      ...(submission.workspaceId ? { workspaceId: submission.workspaceId } : {}),
      ...(submission.forkOf ? { forkOf: submission.forkOf } : {}),
      ...(submission.editOf ? { editOf: submission.editOf } : {}),
      ...(submission.config?.length ? { config: submission.config } : {}),
      ...(submission.startMode ? { startMode: submission.startMode } : {}),
      ...(submission.ownModel && !model ? { ownModel: true } : {}),
      ...(submission.worktree ? { worktree: submission.worktree } : {}),
      ...(submission.customAgentId ? { customAgentId: submission.customAgentId } : {}),
    },
  }
}

/** Works on a trusted LAN's HTTP origin as well as HTTPS. */
export function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
