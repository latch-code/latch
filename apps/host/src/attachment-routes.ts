import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  ATTACHMENT_FILE_BYTES,
  isLocalListener,
  isNativeListener,
  type AttachmentCapabilities,
  type AttachmentSelection,
  type AttachmentRef,
  type Device,
  type DeviceScope,
  type FileMetadata,
  type ListenerClass,
  type ReservedAttachments,
  type TaskDetail,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { AuditActor, AuditLog } from './audit.ts'
import { json, jsonBody } from './http-util.ts'
import { byteRange } from './files/read.ts'
import { FileReadQuota } from './files/quota.ts'
import { contentLimit } from './files/metadata.ts'
import { parseThumbnailRequest, sendThumbnail, THUMBNAIL_SOURCE_BYTES, thumbnailOf } from './files/thumbnail.ts'
import { AttachmentStore } from './attachments.ts'
import { ATTACHMENT_PARTS_PER_BULK, attachmentContext as context, type AttachmentUploads } from './attachment-uploads.ts'
const ID = /^[A-Za-z0-9_-]{22}$/u
const metadata = context.extend({
  requestId: z.string().uuid(),
  name: z.string().min(1).max(200),
  // The store says a file is too large (413 \`attachment-too-large\`), which every client takes as final.
  size: z.number().int().positive(),
  secretAcknowledged: z.boolean().optional(),
})
const reuseInput = context.extend({ requestId: z.string().uuid(), secretAcknowledged: z.boolean().optional() }).strict()
const start = context.extend({
  requestId: z.string().uuid(),
  name: z.string().min(1).max(200),
  size: z.number().int().positive(),
})
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const uploadStart = z.union([
  start.extend({ kind: z.enum(['image', 'text', 'file']), sha256: digest }),
  start.extend({ kind: z.literal('file'), partsSha256: digest }),
])
interface AttachmentCaller {
  device?: Device
  connection: { listener: ListenerClass }
}
export interface AttachmentRoutesOptions<Caller extends AttachmentCaller> {
  store: AttachmentStore
  uploads: AttachmentUploads
  now: () => number
  audit: Pick<AuditLog, 'append'>
  actorOf(caller: Caller): AuditActor
  authorize(caller: Caller, scope: DeviceScope): void
  recheck(caller: Caller, scope: DeviceScope): void
  sessionAccess(caller: Caller, id: string): Promise<TaskDetail>
  /** Checks whether `caller` may read an attachment published on a message inside an Agent Chat Room. */
  roomAccess?(caller: Caller, roomId: string, id: string): boolean
  queuedImageAccess(caller: Caller, sessionId: string, id: string, owner: string, requestId: string): Promise<boolean>
  capabilities(caller: Caller, selection: AttachmentSelection, sessionId?: string): Promise<AttachmentCapabilities>
  /** Of this device's reserved uploads, the IDs the Host proves now that no saved message or request needs. */
  unused(caller: Caller, reserved: ReturnType<AttachmentStore['reserved']>): Promise<ReadonlySet<string>>
  /** A request carrying this ID is on its way or was accepted in this run; asked again at the moment of removal. */
  busy(caller: Caller, requestId: string): boolean
  /** Counts a person's write against the device's rate (the Host's class C); throws when it is spent. */
  limit?(caller: Caller): void
  /** On a phone's bulk upload connection for this upload: four parts at once, and its part bytes are its progress. */
  bulkUpload?(caller: Caller, uploadId: string): { progress(bytes: number): void } | undefined
}
/**
 * Whether this Harness takes the file at all. One that takes files (`caps.files`: the built-in Harness and every ACP
 * agent) takes every file, natively or by its path (`attachmentDelivery`); only a plugin Harness without it is held to
 * what it declares.
 */
export function assertAttachmentCapability(ref: Pick<AttachmentRef, 'kind' | 'size'>, caps: AttachmentCapabilities): void {
  if (caps.files) return
  if (ref.kind === 'file') throw new AppError(415, 'attachment-type-unsupported', caps.reason ?? '当前 Harness 只接收图片和文字文件。')
  if (ref.kind === 'image' && !caps.images) throw new AppError(415, 'attachment-image-unsupported', caps.reason ?? '当前模型不能看图片。')
  if (ref.kind === 'text' && !caps.text)
    throw new AppError(415, 'attachment-text-unsupported', caps.reason ?? '当前 Harness 不接受文本附件。')
  if (ref.kind === 'text' && ref.size > caps.textBytes)
    throw new AppError(415, 'attachment-text-too-large', `当前 Harness 只接受 ${Math.floor(caps.textBytes / 1024)} KB 以内的文本附件。`)
}
/** How the file pane previews an attachment: by its sniffed type, never as a page. */
function previewKind(ref: AttachmentRef): FileMetadata['kind'] {
  if (ref.kind !== 'file') return ref.kind
  if (ref.mime === 'application/pdf') return 'pdf'
  if (ref.mime.startsWith('video/')) return 'video'
  if (ref.mime.startsWith('audio/')) return 'audio'
  if (ref.mime.endsWith('wordprocessingml.document')) return 'docx'
  if (ref.mime.endsWith('spreadsheetml.sheet')) return 'xlsx'
  if (ref.mime.endsWith('presentationml.presentation')) return 'pptx'
  return ref.mime.startsWith('image/') && ref.mime !== 'image/heic' ? 'image' : 'binary'
}
/** Only media a browser decodes gets its real type (a picture, a video, a sound); every document is bytes to download. */
function servedMime(ref: AttachmentRef): string {
  return ref.kind === 'image' || /^(?:video|audio)\//u.test(ref.mime) || (ref.kind === 'file' && previewKind(ref) === 'image')
    ? ref.mime
    : 'application/octet-stream'
}
export function createAttachmentRoutes<Caller extends AttachmentCaller>(options: AttachmentRoutesOptions<Caller>) {
  const releases = new Map<string, { asked: string; released: Promise<{ count: number; bytes: number }> }>()
  type PreviewEntry = NonNullable<ReturnType<AttachmentStore['get']>> & { queued?: true }
  type PreviewHandle = { device: string; id: string; until: number; claim?: { sessionId: string; requestId: string } }
  const handles = new Map<string, PreviewHandle>(),
    viewed = new Map<string, number>(),
    quota = new FileReadQuota(options.now)
  const get = async (caller: Caller, id: string, sessions?: Map<string, TaskDetail | null>): Promise<PreviewEntry> => {
    options.recheck(caller, 'view')
    const device = caller.device
    if (!device) throw new AppError(401, 'unauthorized', '请先连接设备。')
    const entry = options.store.get(id)
    if (!entry) throw new AppError(404, 'attachment-missing', '附件已过期或不存在。')
    // A prompt can appear in the transcript before the private file has finished moving into its session.
    // A reservation locates the session but never grants access by itself.
    const claim =
      entry.owner !== device.id
      && !entry.secret
      && entry.ref.width
      && entry.ref.height
      && entry.ref.size <= ATTACHMENT_FILE_BYTES
      && previewKind(entry.ref) === 'image'
        ? entry.claim
        : undefined
    const sessionId = entry.taskId ?? claim?.sessionId
    if (sessionId) {
      if (options.roomAccess && entry.taskId && sessionId.startsWith('rm_')) {
        if (!options.roomAccess(caller, sessionId, id)) throw new AppError(404, 'attachment-missing', '聊天室中没有这个附件。')
      } else {
        let detail: TaskDetail | null | undefined = sessions?.get(sessionId)
        if (detail === undefined) {
          try {
            detail = await options.sessionAccess(caller, sessionId)
            sessions?.set(sessionId, detail)
          } catch (cause) {
            if ((sessions || claim) && cause instanceof AppError && (cause.status === 403 || cause.status === 404)) {
              sessions?.set(sessionId, null)
              detail = null
            } else throw cause
          }
        }
        const published = detail?.messages.some(
          message =>
            (!claim || message.role === 'user')
            && message.attachments?.some(ref => ref.id === id && (!claim || ref.sha256 === entry.ref.sha256)),
        )
        if (!published) {
          if (entry.taskId) throw new AppError(404, 'attachment-missing', '会话中没有这个附件。')
          if (!detail || !claim || !(await options.queuedImageAccess(caller, sessionId, id, entry.owner, claim.requestId)))
            throw new AppError(404, 'attachment-missing', '附件已过期或不存在。')
          options.recheck(caller, 'view')
          return { ...entry, queued: true }
        }
      }
    } else if (entry.owner !== device.id) throw new AppError(404, 'attachment-missing', '附件已过期或不存在。')
    options.recheck(caller, 'view')
    return entry
  }
  const readHandle = async (caller: Caller, handle: PreviewHandle) => {
    const entry = await get(caller, handle.id)
    // Withdrawing a draft and queuing it again must not reactivate a handle from its previous reservation.
    if (
      handle.claim
      && (!entry.queued || entry.claim?.sessionId !== handle.claim.sessionId || entry.claim.requestId !== handle.claim.requestId)
    )
      throw new AppError(404, 'attachment-missing', '附件预览已过期，请重新打开。')
    return entry
  }
  const issueMetadata = (deviceId: string, id: string, entry: PreviewEntry, listener: ListenerClass): FileMetadata => {
    const now = options.now()
    for (const [key, value] of handles) if (value.until <= now) handles.delete(key)
    if (handles.size >= 4096) handles.delete(handles.keys().next().value!)
    const handle = randomBytes(16).toString('base64url')
    handles.set(handle, {
      device: deviceId,
      id,
      until: now + 10 * 60_000,
      ...(entry.queued && entry.claim ? { claim: entry.claim } : {}),
    })
    const kind = previewKind(entry.ref)
    const download = !entry.queued && (!isNativeListener(listener) || entry.ref.size <= ATTACHMENT_FILE_BYTES)
    const preview =
      entry.ref.size <= ATTACHMENT_FILE_BYTES
      || (download
        && (kind === 'text'
          || (!entry.secret
            && (kind === 'video'
              || kind === 'audio'
              || (kind === 'pdf' && entry.ref.size <= contentLimit('pdf', isLocalListener(listener)))))))
    return {
      handle,
      name: entry.ref.name,
      root: 'attachment',
      path: entry.ref.name,
      ext: entry.ref.name.split('.').at(-1)?.toLowerCase() ?? '',
      kind,
      mime: servedMime(entry.ref),
      size: entry.ref.size,
      mtime: 0,
      etag: `"${entry.ref.sha256.slice(0, 32)}"`,
      limit: entry.ref.size,
      secret: entry.secret,
      source: 'attachment',
      attachmentId: id,
      ...(entry.ref.width ? { width: entry.ref.width, height: entry.ref.height } : {}),
      actions: { preview, download, reveal: false, quicklook: false, open: false },
    }
  }
  return {
    async handle(req: IncomingMessage, res: ServerResponse, caller: Caller, path: string, method: string): Promise<boolean> {
      if (!path.startsWith('/link/api/attachments')) return false
      const device = caller.device
      if (!device) throw new AppError(401, 'unauthorized', '请先连接设备。')
      if (path === '/link/api/attachments/resolve' && method === 'POST') {
        options.authorize(caller, 'view')
        const input = z.strictObject({ ids: z.array(z.string().regex(ID)).min(1).max(64) }).parse(await jsonBody(req))
        const sessions = new Map<string, TaskDetail | null>()
        const resolved = new Map<string, { id: string; status: 'ok'; file: FileMetadata } | { id: string; status: 'missing' }>()
        for (const id of input.ids) {
          if (resolved.has(id)) continue
          try {
            const entry = await get(caller, id, sessions)
            resolved.set(id, { id, status: 'ok', file: issueMetadata(device.id, id, entry, caller.connection.listener) })
          } catch (cause) {
            if (cause instanceof AppError && (cause.status === 403 || cause.status === 404)) resolved.set(id, { id, status: 'missing' })
            else throw cause
          }
        }
        options.recheck(caller, 'view')
        json(res, { files: input.ids.map(id => resolved.get(id) ?? { id, status: 'missing' as const }) })
        return true
      }
      if (path === '/link/api/attachments/capabilities' && method === 'POST') {
        options.authorize(caller, 'run')
        const input = context.parse(await jsonBody(req))
        const caps = await options.capabilities(caller, input.selection, input.sessionId)
        options.recheck(caller, 'run')
        json(res, { capabilities: caps })
        return true
      }
      if (path === '/link/api/attachments/reserved' && method === 'GET') {
        options.authorize(caller, 'run')
        const reserved = options.store.reserved(device.id),
          unused = await options.unused(caller, reserved)
        options.recheck(caller, 'run')
        const releasable = reserved.filter(item => unused.has(item.id))
        const view: ReservedAttachments = {
          count: reserved.length,
          bytes: reserved.reduce((sum, item) => sum + item.size, 0),
          releasable: releasable.length,
          releasableBytes: releasable.reduce((sum, item) => sum + item.size, 0),
          items: reserved.map(item => ({ id: item.id, bytes: item.size, requestId: item.requestId, releasable: unused.has(item.id) })),
        }
        json(res, { reserved: view })
        return true
      }
      if (path === '/link/api/attachments/reserved/release' && method === 'POST') {
        options.authorize(caller, 'run')
        const input = z
          .strictObject({ requestId: z.string().uuid(), ids: z.array(z.string().regex(ID)).min(1).max(64) })
          .parse(await jsonBody(req))
        // The same request gets its first answer: a retry after a lost response releases nothing more.
        const key = `${device.id}:${input.requestId}`,
          asked = [...new Set(input.ids)].sort().join(',')
        // One release per request at a time: a copy sent meanwhile waits for the first and gets its answer.
        const earlier = releases.get(key)
        if (earlier) {
          if (earlier.asked !== asked) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的附件。')
          json(res, { released: await earlier.released })
          return true
        }
        const releasing = (async () => {
          // Only what the person was shown and confirmed, of this device's own.
          const shown = new Set(input.ids)
          const reserved = options.store.reserved(device.id).filter(item => shown.has(item.id)),
            unused = await options.unused(caller, reserved)
          options.recheck(caller, 'run')
          const proven = new Map(reserved.filter(item => unused.has(item.id)).map(item => [item.id, item.requestId]))
          return options.store.releaseReserved(device.id, proven, requestId => options.busy(caller, requestId))
        })()
        releases.set(key, { asked, released: releasing })
        let released: { count: number; bytes: number }
        try {
          released = await releasing
        } catch (error) {
          // Nothing was released, or it is not known: the same request may try again.
          if (releases.get(key)?.released === releasing) releases.delete(key)
          throw error
        }
        if (releases.size > 256) releases.delete(releases.keys().next().value!)
        // A removal is never held back by the audit: a record that cannot be written is said in the response.
        if (released.count)
          await options.audit
            .append({
              action: 'attachment.released',
              actor: options.actorOf(caller),
              target: device.id,
              detail: { requestId: input.requestId, count: released.count, bytes: released.bytes },
            })
            .catch(() => res.setHeader('x-latch-audit', 'failed'))
        json(res, { released })
        return true
      }
      const upload = /^\/link\/api\/attachments\/uploads(?:\/([A-Za-z0-9_-]{22})(?:\/(complete|parts\/(0|[1-9]\d{0,9})))?)?$/u.exec(path)
      if (upload) {
        options.authorize(caller, 'run')
        const [, uploadId, step, part] = upload
        const remote = !isLocalListener(caller.connection.listener)
        if (!uploadId && method === 'POST') {
          const input = uploadStart.parse(await jsonBody(req))
          const caps = await options.capabilities(caller, input.selection, input.sessionId)
          if ('partsSha256' in input && (!caps.largeFiles || !caps.files || input.size <= ATTACHMENT_FILE_BYTES))
            throw new AppError(413, 'attachment-too-large', '当前连接或 Agent 不支持大文件。')
          if (!caps.images && !caps.text && !caps.files)
            throw new AppError(415, 'attachments-unsupported', caps.reason ?? '当前 Harness 不接受附件。')
          // A declared `file` is checked by what its content turns out to be, at completion; a picture or text already now.
          if (input.kind !== 'file' || caps.files) assertAttachmentCapability(input, caps)
          options.recheck(caller, 'run')
          const begun = await options.uploads.begin({
            owner: device.id,
            requestId: input.requestId,
            name: input.name,
            kind: input.kind,
            size: input.size,
            ...('partsSha256' in input ? { sha256: input.partsSha256, ordered: true as const } : { sha256: input.sha256 }),
            remote,
            context: { selection: input.selection, ...(input.sessionId ? { sessionId: input.sessionId } : {}) },
          })
          options.recheck(caller, 'run')
          json(res, begun, 201)
          return true
        }
        if (uploadId && !step && method === 'GET') {
          json(res, { upload: options.uploads.status(device.id, uploadId) })
          return true
        }
        if (uploadId && !step && method === 'DELETE') {
          await options.uploads.abort(device.id, uploadId)
          json(res, { aborted: true })
          return true
        }
        if (uploadId && part !== undefined && method === 'PUT') {
          if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/octet-stream' || req.headers['content-encoding'])
            throw new AppError(415, 'attachment-invalid', '附件上传需要原始文件内容。')
          const length = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length'])
          const timer = setTimeout(() => req.destroy(), 60_000),
            bulk = options.bulkUpload?.(caller, uploadId)
          try {
            const view = await options.uploads.part({
              ...(bulk ? { limit: ATTACHMENT_PARTS_PER_BULK, progress: bulk.progress } : {}),
              owner: device.id,
              id: uploadId,
              index: Number(part),
              ...(length !== undefined && Number.isSafeInteger(length) ? { declared: length } : {}),
              stream: req,
              recheck: () => {
                if (req.aborted) throw new AppError(400, 'attachment-incomplete', '附件上传已中断。')
                options.recheck(caller, 'run')
              },
            })
            json(res, { upload: view })
          } finally {
            clearTimeout(timer)
          }
          return true
        }
        if (uploadId && step === 'complete' && method === 'POST') {
          const input = z.strictObject({ secretAcknowledged: z.boolean().optional() }).parse(await jsonBody(req))
          const ref = await options.uploads.complete({
            owner: device.id,
            id: uploadId,
            remote,
            ...(input.secretAcknowledged ? { secretAcknowledged: true } : {}),
            recheck: () => {
              options.recheck(caller, 'run')
              if (res.destroyed) throw new AppError(400, 'attachment-incomplete', '附件上传已中断。')
            },
            accept: async (ref, chosen) => {
              const current = await options.capabilities(caller, chosen.selection, chosen.sessionId)
              assertAttachmentCapability(ref, current)
            },
            // The record is written once, for the attachment the parts make: not per part.
            audit: async ref => {
              await options.audit.append({
                action: 'attachment.add',
                actor: options.actorOf(caller),
                target: ref.id,
                detail: { attachmentId: ref.id, contentHash: ref.sha256, bytes: ref.size, type: ref.kind },
              })
            },
          })
          json(res, { attachment: ref }, 201)
          return true
        }
        return false
      }
      if (path === '/link/api/attachments' && method === 'POST') {
        options.authorize(caller, 'run')
        if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/octet-stream' || req.headers['content-encoding'])
          throw new AppError(415, 'attachment-invalid', '附件上传需要原始文件内容。')
        const raw = req.headers['x-latch-attachment']
        if (typeof raw !== 'string' || raw.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(raw))
          throw new AppError(400, 'attachment-invalid', '附件元数据无效。')
        let parsed: unknown
        try {
          parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
        } catch {
          throw new AppError(400, 'attachment-invalid', '附件元数据无效。')
        }
        const input = metadata.parse(parsed),
          caps = await options.capabilities(caller, input.selection, input.sessionId)
        // Expired chunked uploads give back the room they held before this one is counted.
        await options.uploads.prune()
        if (!caps.images && !caps.text && !caps.files)
          throw new AppError(415, 'attachments-unsupported', caps.reason ?? '当前 Harness 不接受附件。')
        const timer = setTimeout(() => req.destroy(), 60_000)
        try {
          const ref = await options.store.add({
            owner: device.id,
            requestId: input.requestId,
            name: input.name,
            size: input.size,
            secretAcknowledged: input.secretAcknowledged,
            stream: req,
            recheck: () => {
              if (req.aborted) throw new AppError(400, 'attachment-incomplete', '附件上传已中断。')
              options.recheck(caller, 'run')
            },
            accept: async ref => {
              const current = await options.capabilities(caller, input.selection, input.sessionId)
              assertAttachmentCapability(ref, current)
            },
            ...(isLocalListener(caller.connection.listener)
              ? {}
              : {
                  audit: async (ref: AttachmentRef) => {
                    await options.audit.append({
                      action: 'attachment.add',
                      actor: options.actorOf(caller),
                      target: ref.id,
                      detail: { attachmentId: ref.id, contentHash: ref.sha256, bytes: ref.size, type: ref.kind },
                    })
                  },
                }),
          })
          json(res, { attachment: ref }, 201)
        } finally {
          clearTimeout(timer)
        }
        return true
      }
      const match = /^\/link\/api\/attachments\/([A-Za-z0-9_-]{22})(?:\/(resolve|content|reuse))?$/u.exec(path)
      if (!match) return false
      const id = match[1]!,
        action = match[2]
      if (method === 'DELETE' && !action) {
        options.authorize(caller, 'run')
        await options.store.remove(id, device.id, requestId => options.busy(caller, requestId))
        json(res, { removed: true })
        return true
      }
      if (method === 'POST' && action === 'reuse') {
        // 从这里编辑: an attachment of a sent message, taken again as this device's draft. Only one it may read now, as a
        // preview reads it; the Host copies the stored bytes, so nothing is read from the device or the project again.
        options.authorize(caller, 'run')
        options.limit?.(caller)
        const input = reuseInput.parse(await jsonBody(req))
        const entry = await get(caller, id)
        if (!entry.taskId) throw new AppError(404, 'attachment-missing', '附件已过期或不存在。')
        const caps = await options.capabilities(caller, input.selection, input.sessionId)
        if (!caps.images && !caps.text && !caps.files)
          throw new AppError(415, 'attachments-unsupported', caps.reason ?? '当前 Harness 不接受附件。')
        assertAttachmentCapability(entry.ref, caps)
        if (entry.ref.size > ATTACHMENT_FILE_BYTES && !caps.largeFiles)
          throw new AppError(413, 'attachment-too-large', '当前连接或 Agent 不支持大文件。')
        const ref = await options.store.copy({
          owner: device.id,
          requestId: input.requestId,
          source: entry.ref,
          ...(input.secretAcknowledged ? { secretAcknowledged: true } : {}),
          recheck: async () => {
            options.recheck(caller, 'run')
            if (res.destroyed) throw new AppError(400, 'attachment-incomplete', '附件复用已中断。')
            await get(caller, id)
          },
          accept: async ref => {
            const current = await options.capabilities(caller, input.selection, input.sessionId)
            assertAttachmentCapability(ref, current)
          },
          audit: async ref => {
            await options.audit.append({
              action: 'attachment.add',
              actor: options.actorOf(caller),
              target: ref.id,
              detail: { attachmentId: ref.id, contentHash: ref.sha256, bytes: ref.size, type: ref.kind },
            })
          },
        })
        json(res, { attachment: ref }, 201)
        return true
      }
      if (method === 'POST' && action === 'resolve') {
        options.authorize(caller, 'view')
        const entry = await get(caller, id)
        json(res, { file: issueMetadata(device.id, id, entry, caller.connection.listener) })
        return true
      }
      if ((method === 'GET' || method === 'HEAD') && action === 'content') {
        options.authorize(caller, 'view')
        const handle = handles.get(id)
        if (!handle || handle.device !== device.id || handle.until <= options.now())
          throw new AppError(404, 'attachment-missing', '附件预览已过期，请重新打开。')
        const entry = await readHandle(caller, handle),
          local = isLocalListener(caller.connection.listener),
          budget = quota.begin(device.id, local)
        const reading = new AbortController()
        const cancel = () => reading.abort()
        res.once('close', cancel)
        try {
          if (res.destroyed) return true
          const tag = `"${entry.ref.sha256.slice(0, 32)}"`
          const thumbSize = method === 'GET' && !req.headers.range ? parseThumbnailRequest(req.url) : undefined
          if (thumbSize !== undefined && previewKind(entry.ref) === 'image') {
            if (req.headers['if-match'] && req.headers['if-match'] !== tag)
              throw new AppError(412, 'attachment-changed', '附件内容已变化，请重新打开。')
            // Only extend the old 8 MiB threshold for verified, non-sensitive raster images, even on cache hits.
            if (
              entry.ref.size > THUMBNAIL_SOURCE_BYTES
              || (entry.ref.size > 8 * 1024 * 1024 && (!entry.ref.width || !entry.ref.height || entry.secret))
            ) {
              res.writeHead(415, { 'cache-control': 'no-store' })
              res.end()
              return true
            }
            const key = `${device.id}\n${entry.ref.id}`,
              now = options.now()
            for (const [seen, until] of viewed) if (until <= now) viewed.delete(seen)
            if (!local && !viewed.has(key)) {
              await options.audit.append({
                action: 'attachment.view',
                actor: options.actorOf(caller),
                target: entry.ref.id,
                detail: { attachmentId: entry.ref.id, contentHash: entry.ref.sha256, bytes: entry.ref.size, type: entry.ref.kind },
              })
              if (viewed.size >= 4096) viewed.delete(viewed.keys().next().value!)
              viewed.set(key, now + 15 * 60_000)
            }
            const thumb = await thumbnailOf({
              etag: tag,
              mime: servedMime(entry.ref),
              maxPixels: thumbSize,
              readSource: async () => {
                const reader = await options.store.reader(entry.ref, reading.signal)
                try {
                  return await reader.read(0, entry.ref.size)
                } finally {
                  await reader.close()
                }
              },
            })
            if (thumb) {
              budget.consume(thumb.length)
              await readHandle(caller, handle)
              sendThumbnail(res, thumb, tag)
              return true
            }
            res.writeHead(415, { 'cache-control': 'no-store' })
            res.end()
            return true
          }
          if (req.headers['if-match'] && req.headers['if-match'] !== tag)
            throw new AppError(412, 'attachment-changed', '附件内容已变化，请重新打开。')
          const range =
              req.headers['if-range'] && req.headers['if-range'] !== tag ? undefined : byteRange(req.headers.range, entry.ref.size),
            start = range?.start ?? 0,
            end = range?.end ?? entry.ref.size - 1
          // A read in ranges spends the bytes it asks for, as a project file's does, not the whole file each time.
          const large = entry.ref.size > ATTACHMENT_FILE_BYTES && !isNativeListener(caller.connection.listener)
          if (!large) budget.consume(method === 'HEAD' ? 0 : end - start + 1)
          // One view per device and attachment in 15 minutes, as `file.view`: a phone reads a picture in 1 MiB ranges.
          const key = `${device.id}\n${entry.ref.id}`,
            now = options.now()
          for (const [seen, until] of viewed) if (until <= now) viewed.delete(seen)
          if (!local && !viewed.has(key)) {
            await options.audit.append({
              action: 'attachment.view',
              actor: options.actorOf(caller),
              target: entry.ref.id,
              detail: { attachmentId: entry.ref.id, contentHash: entry.ref.sha256, bytes: entry.ref.size, type: entry.ref.kind },
            })
            if (viewed.size >= 4096) viewed.delete(viewed.keys().next().value!)
            viewed.set(key, now + 15 * 60_000)
          }
          options.recheck(caller, 'view')
          res.setHeader('content-type', servedMime(entry.ref))
          res.setHeader(
            'content-disposition',
            `attachment; filename*=UTF-8''${encodeURIComponent(entry.ref.name).replace(/['()*]/gu, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
          )
          res.setHeader('x-content-type-options', 'nosniff')
          res.setHeader('content-security-policy', "sandbox; default-src 'none'")
          res.setHeader('cross-origin-resource-policy', 'same-origin')
          res.setHeader('cache-control', 'private, no-store')
          res.setHeader('accept-ranges', 'bytes')
          res.setHeader('etag', tag)
          if (req.headers['if-none-match'] === tag && !req.headers.range) {
            res.writeHead(304)
            res.end()
            return true
          }
          const reader = method === 'HEAD' ? undefined : await options.store.reader(entry.ref, reading.signal)
          try {
            if (res.destroyed) return true
            res.setHeader('content-length', end - start + 1)
            if (range) res.setHeader('content-range', `bytes ${start}-${end}/${entry.ref.size}`)
            res.writeHead(range ? 206 : 200)
            if (large && reader) res.flushHeaders()
            if (!reader) {
              res.end()
              return true
            }
            const step = large ? 1024 * 1024 : 65536
            for (let offset = start; offset <= end && !res.destroyed; offset += step) {
              const length = Math.min(end + 1 - offset, step)
              if (large) {
                // Charge only bytes about to be sent. A long download waits for the next window instead of failing.
                for (let wait = budget.consumeOrWait(length); wait > 0; wait = budget.consumeOrWait(length)) {
                  await new Promise<void>(resolve => {
                    const ready = () => {
                      clearTimeout(timer)
                      res.off('close', ready)
                      resolve()
                    }
                    const timer = setTimeout(ready, wait)
                    res.once('close', ready)
                  })
                  if (res.destroyed) return true
                  await readHandle(caller, handle)
                }
              }
              const bytes = await reader.read(offset, length)
              await readHandle(caller, handle)
              if (res.destroyed) return true
              if (!res.write(bytes)) {
                const drained = await new Promise<boolean>(done => {
                  const close = () => {
                      res.off('drain', drain)
                      done(false)
                    },
                    drain = () => {
                      res.off('close', close)
                      done(true)
                    }
                  res.once('close', close)
                  res.once('drain', drain)
                })
                if (!drained) return true
              }
            }
            res.end()
          } finally {
            await reader?.close()
          }
        } catch (error) {
          if (reading.signal.aborted) return true
          if (res.headersSent) {
            res.destroy()
            return true
          }
          throw error
        } finally {
          res.off('close', cancel)
          budget.release()
        }
        return true
      }
      return false
    },
    async authorizeBulk(caller: Caller, handleId: string, etag: string): Promise<{ size: number }> {
      const device = caller.device
      if (!device) throw new AppError(401, 'unauthorized', '请先连接设备。')
      options.authorize(caller, 'view')
      const handle = handles.get(handleId)
      if (!handle || handle.device !== device.id || handle.until <= options.now())
        throw new AppError(404, 'attachment-missing', '附件预览已过期，请重新打开。')
      const entry = await readHandle(caller, handle)
      if (entry.secret) throw new AppError(403, 'file-secret', '这个文件只在执行端电脑确认后显示')
      if (entry.ref.size < 128 * 1024) throw new AppError(409, 'file-bulk-small', '这个文件可直接读取')
      if (entry.ref.size > ATTACHMENT_FILE_BYTES) throw new AppError(413, 'file-too-large', '文件超过这台设备的预览上限')
      const tag = `"${entry.ref.sha256.slice(0, 32)}"`
      if (tag !== etag) throw new AppError(412, 'attachment-changed', '附件内容已变化，请重新打开。')
      const reader = await options.store.reader(entry.ref)
      await reader.close()
      options.recheck(caller, 'view')
      return { size: entry.ref.size }
    },
  }
}
