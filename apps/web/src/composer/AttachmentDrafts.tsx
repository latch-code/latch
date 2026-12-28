import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react'
import { ATTACHMENT_FILE_BYTES, type AttachmentRef, type FileMetadata, type FileMention } from '@latch-code/protocol'
import {
  Button,
  ConfirmDialog,
  Hint,
  Icon,
  IconButton,
  InlineNotice,
  Loading,
  Menu as UiMenu,
  Modal,
  TextAreaField,
  CodeGlyph,
  FileGlyph,
  MoreGlyph,
  PlusGlyph,
  CheckGlyph,
  CloseGlyph,
} from '@latch-code/ui'
import { ArrowUpDown, PenLine } from 'lucide-react'
import { ImagePinAnnotateModal } from './ImagePinAnnotate.tsx'
import { FIGURES, type draftFigures } from './imageReferences.ts'
import { DraftContext } from './DraftContext.tsx'
import { deliveryHint, draftSize, type AttachmentDraftController, type DraftAttachment } from '../hooks/useAttachments.ts'
import { AttachmentTile, draftDocumentKind, extOf, isMarkdownFile, tileType } from '../components/AttachmentTile.tsx'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { FileSession } from '../components/FileChip.tsx'
import { MediaPreview } from '../components/MediaPreview.tsx'
import { MessageAttachment } from '../components/MessageAttachments.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { formatSize } from '../format.ts'
import { PictureGroup, usePictureViewer } from '../components/PictureViewer.tsx'
import { Menu, type MenuSection } from '../components/overlays.tsx'
import type { DocumentPreview as DocumentPreviewBody } from '../preview/DocumentPreview.tsx'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { FileOpenContext } from '../preview/fileContext.ts'
import { FileSandbox } from '../preview/FileSandbox.tsx'
import { HighlightedCode } from '../preview/HighlightedCode.tsx'
import { languageForPath } from '../preview/highlight-protocol.ts'
import { MarkdownPreview } from '../preview/MarkdownPreview.tsx'
import { ViewerActionsProvider, useViewerActionsHost } from '../preview/viewerActions.tsx'
import { acquireDraftFilePreview } from '../preview/mediaCache.ts'

const PREVIEW_TEXT_BYTES = 256 * 1024

const COPY = defineCopy(
  {
    folderSettings: '文件夹请在 设置 › 项目 中添加。',
    checking: '正在确认能否添加附件…',
    unavailable: '暂时不能添加文件。',
    choose: '选择附件',
    more: '更多',
    addMenu: '添加文件…',
    add: '添加文件',
    pending: '等待这次提交完成',
    pastedText: '粘贴的文字',
    restoreText: '放回输入框',
    save: '保存附件',
    pastedCount: (count: number) => `已粘贴 ${formatNumber(count)} 字`,
    originalImage: (size: string) => `原图 ${size}`,
    shrinking: '缩小中',
    retrieving: '取回中',
    shrunk: (size: string) => `已缩小 · ${size}`,
    review: '确认内容…',
    retry: '重试上传',
    remove: (name: string) => `移除附件 ${name}`,
    annotate: (name: string) => `标注图片 ${name}`,
    annotateShort: '标注',
    dismissError: '关闭附件提示',
    attachments: '消息附件',
    possibleSecret: '这个附件可能包含密钥',
    confirmDetail: '确认后，附件内容会随消息发送给当前模型服务或 Harness。请先检查内容。',
    confirm: '确认添加',
    source: '源码',
    moreActions: '预览选项',
    reading: '正在读取内容…',
    readFailed: '无法读取这个附件的内容。',
    truncatedText: '文件较大，仅显示前 256 KB。',
    close: '关闭',
    document: '文档预览',
  },
  {
    folderSettings: 'Add folders in Settings › Projects.',
    checking: 'Checking whether you can add attachments…',
    unavailable: 'Files cannot be added right now.',
    choose: 'Choose attachments',
    more: 'More',
    addMenu: 'Add files…',
    add: 'Add files',
    pending: 'Wait for this submission',
    pastedText: 'Pasted text',
    restoreText: 'Return to input',
    save: 'Save attachment',
    pastedCount: (count: number) => plural(count, { one: 'Pasted {n} character', other: 'Pasted {n} characters' }),
    originalImage: (size: string) => `Original image ${size}`,
    shrinking: 'Resizing',
    retrieving: 'Retrieving',
    shrunk: (size: string) => `Resized · ${size}`,
    review: 'Review content…',
    retry: 'Retry upload',
    remove: (name: string) => `Remove attachment ${name}`,
    annotate: (name: string) => `Annotate image ${name}`,
    annotateShort: 'Annotate',
    dismissError: 'Dismiss attachment notice',
    attachments: 'Message attachments',
    possibleSecret: 'This attachment may contain secrets',
    confirmDetail:
      'After you confirm, the attachment goes to the current model service or Harness with your message. Review its contents first.',
    confirm: 'Confirm attachment',
    source: 'Source',
    moreActions: 'Preview options',
    reading: 'Reading…',
    readFailed: 'Could not read this attachment.',
    truncatedText: 'Large file · Showing the first 256 KB.',
    close: 'Close',
    document: 'document preview',
  },
)

/** Documents and sheets load on first use; the shell warms them when idle. */
export const DocumentPreview = deferredComponent<Parameters<typeof DocumentPreviewBody>[0]>(
  () => import('../preview/DocumentPreview.tsx').then(module => ({ default: module.DocumentPreview })),
  () => COPY.document,
)

const uploadBytes = (value: number) =>
  value < 1024
    ? `${Math.round(value)} B`
    : value < 1024 * 1024
      ? `${(value / 1024).toFixed(1)} KB`
      : `${(value / 1024 / 1024).toFixed(1)} MB`

export function decodePreviewBytes(bytes: ArrayBuffer, truncated = false): string {
  const head = new Uint8Array(bytes)
  const encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le' : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : 'utf-8'
  const decoded = new TextDecoder(encoding).decode(bytes)
  // Slicing raw UTF-8 at 256 KiB can split a multi-byte character at the cut, leaving one trailing U+FFFD.
  return truncated && encoding === 'utf-8' && decoded.endsWith('\ufffd') ? decoded.slice(0, -1) : decoded
}

/** Whether a draft tile opens a preview: media, text, code, Markdown, CSV and Office/PDF documents. */
export function canPreviewDraft(input: {
  name: string
  mime?: string
  kind?: AttachmentRef['kind']
  size: number
  pastedText?: string
  status: DraftAttachment['status']
}): boolean {
  if (input.status !== 'ready' && input.status !== 'confirm') return false
  // Local media plays only on demand. Text uses the bounded slice in DraftPreview.
  if (input.size > ATTACHMENT_FILE_BYTES) {
    if (input.kind === 'text' && input.pastedText === undefined) return true
    return input.status === 'ready' && input.kind === 'file' && /^(?:audio|video)\//u.test(input.mime ?? '')
  }
  if (input.pastedText !== undefined) return true
  const type = tileType(input)
  if (['image', 'video', 'audio', 'text', 'code'].includes(type)) return true
  const doc = draftDocumentKind(input)
  if (!doc) return false
  return input.status === 'ready' || doc === 'csv'
}

/** A paste into the input: files become attachments, and so does a long text, as a file; the rest is the input's. */
export function pasteAttachments(event: ClipboardEvent, controller: AttachmentDraftController) {
  if (!event.clipboardData) return
  const files = [...event.clipboardData.files]
  if (files.length) {
    event.preventDefault()
    controller.add(files)
    return
  }
  const text = event.clipboardData.getData('text/plain')
  if (text.length > 2000) {
    event.preventDefault()
    controller.add([new File([text], 'pasted-text.txt', { type: 'text/plain' })], text)
  }
}
export interface AttachmentReceiver {
  controller: AttachmentDraftController
  queued: boolean
}
export const AttachmentDropTarget = createContext<RefObject<AttachmentReceiver | null> | undefined>(undefined)

export function dropAttachments(event: DragEvent, controller: AttachmentDraftController | undefined) {
  if (![...event.dataTransfer.types].includes('Files')) return
  event.preventDefault()
  event.stopPropagation()
  if (!controller?.canAdd) return
  if ([...event.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    controller.setError(COPY.folderSettings)
    return
  }
  controller.add([...event.dataTransfer.files])
}
/** Why the button adds nothing now, or undefined when it can. */
export function attachmentBlock(controller: AttachmentDraftController): string | undefined {
  if (controller.caps?.images || controller.caps?.text || controller.caps?.files) return undefined
  if (controller.caps?.reason) return controller.caps.reason
  return controller.checking ? COPY.checking : COPY.unavailable
}

export function AttachmentButton({
  controller,
  disabled = false,
  sections,
}: {
  controller: AttachmentDraftController
  disabled?: boolean
  sections?: MenuSection[]
}) {
  const input = useRef<HTMLInputElement>(null)
  const blocked = attachmentBlock(controller)
  const pick = () => {
    if (blocked !== undefined) controller.explain(blocked, controller.caps?.reason === blocked ? controller.caps.reasonDetail : undefined)
    else input.current?.click()
  }
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label={COPY.choose}
        onChange={event => {
          controller.add([...(event.target.files ?? [])])
          event.target.value = ''
        }}
      />
      {/* Not disabled when it cannot add: pressing it says why, where a touch screen has no hover to tell. */}
      {sections ? (
        <Menu
          label={COPY.more}
          placement="top-start"
          sections={() => [
            {
              id: 'attachments',
              items: [
                {
                  id: 'attach',
                  label: COPY.addMenu,
                  description: blocked,
                  leading: <Icon icon={FileGlyph} size={14} />,
                  onSelect: pick,
                },
              ],
            },
            ...sections,
          ]}
          trigger={props => <IconButton {...props} icon={PlusGlyph} label={COPY.more} disabled={disabled} className="attachment-button" />}
        />
      ) : (
        <IconButton
          icon={PlusGlyph}
          label={COPY.add}
          className="attachment-button"
          data-unavailable={blocked !== undefined && !disabled ? '' : undefined}
          disabled={disabled}
          tooltip={disabled ? COPY.pending : (blocked ?? COPY.add)}
          onClick={pick}
        />
      )}
    </>
  )
}

/**
 * Every composer preview shares the dimmed window stage (`picture-viewer`): media stands frameless in the middle, and
 * documents, Markdown, code and pasted text float as a clean reading sheet without a dialog header frame behind them.
 */
function DraftPreview({
  item,
  onClose,
  onReplace,
  onRestore,
  locked,
}: {
  item: DraftAttachment
  onClose(): void
  onReplace(text: string): void
  onRestore(text: string): void
  locked: boolean
}) {
  const mime = item.ref?.mime || item.file.type
  const type =
    item.ref?.kind === 'text' && item.ref.size > ATTACHMENT_FILE_BYTES
      ? 'text'
      : tileType({ name: item.file.name, mime, ...(item.ref ? { kind: item.ref.kind } : {}) })
  const media = type === 'video' || type === 'audio'
  const pasted = item.pastedText !== undefined
  // A file flagged for secrets stays plain text and never enters a sandboxed frame or worker.
  const sensitive = item.status === 'confirm' || item.secretAcknowledged === true
  const docKind =
    !pasted && !media && !sensitive && item.status === 'ready' && item.file.size <= ATTACHMENT_FILE_BYTES
      ? draftDocumentKind({ name: item.file.name, mime, size: item.file.size })
      : undefined
  const markdown = !pasted && !media && !docKind && isMarkdownFile({ name: item.file.name, mime })

  const [text, setText] = useState<string | undefined>(item.pastedText)
  const [readFailed, setReadFailed] = useState(false)
  const [sourceMode, setSourceMode] = useState(false)
  const pressedStage = useRef(false)
  const viewer = useViewerActionsHost()

  useEffect(() => {
    setSourceMode(false)
  }, [item.key])

  useEffect(() => {
    if (item.pastedText !== undefined) {
      setText(item.pastedText)
      setReadFailed(false)
      return
    }
    if (media || docKind !== undefined) return
    let cancelled = false
    setText(undefined)
    setReadFailed(false)
    void item.file
      .slice(0, PREVIEW_TEXT_BYTES)
      .arrayBuffer()
      .then(
        bytes => {
          if (!cancelled) setText(decodePreviewBytes(bytes, item.file.size > PREVIEW_TEXT_BYTES))
        },
        () => {
          if (!cancelled) setReadFailed(true)
        },
      )
    return () => {
      cancelled = true
    }
  }, [item.file, item.pastedText, media, docKind])

  const docFile = useMemo<FileMetadata | undefined>(
    () =>
      docKind
        ? {
            handle: item.key,
            name: item.file.name,
            root: 'attachment',
            path: item.file.name,
            ext: extOf(item.file.name),
            kind: docKind,
            mime: mime || 'application/octet-stream',
            size: item.file.size,
            mtime: item.file.lastModified || 0,
            etag: `"${item.ref?.sha256.slice(0, 32) ?? item.key}"`,
            limit: item.file.size,
            secret: false,
            source: 'attachment',
            attachmentId: item.ref?.id ?? item.key,
            actions: { preview: true, download: false, reveal: false, quicklook: false, open: false },
          }
        : undefined,
    [docKind, item.file, item.key, item.ref, mime],
  )

  const readLocal = useCallback(
    async (start?: number, end?: number, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      const begin = start ?? 0
      const finish = end === undefined ? item.file.size : Math.min(item.file.size, end + 1)
      const bytes = await item.file.slice(begin, finish).arrayBuffer()
      signal?.throwIfAborted()
      return bytes
    },
    [item.file],
  )

  const onStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pressedStage.current = event.target === event.currentTarget
  }
  const onStageClick = (event: MouseEvent<HTMLDivElement>) => {
    if (pressedStage.current && event.target === event.currentTarget) onClose()
    pressedStage.current = false
  }

  const label = pasted ? COPY.pastedText : item.file.name
  const truncated = !pasted && !media && !docFile && item.file.size > PREVIEW_TEXT_BYTES
  const sourceToggle =
    viewer.source ?? (markdown && !sensitive ? { showing: sourceMode, onToggle: () => setSourceMode(value => !value) } : null)

  if (media) {
    const url = acquireDraftFilePreview(item.file)
    return url ? <MediaPreview media={{ kind: type, url }} name={label} onClose={onClose} /> : null
  }

  return (
    <Modal label={label} variant="dialog" onClose={onClose} className="picture-viewer attachment-preview">
      <div
        className="picture-viewer-frame"
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === 'Escape') event.stopPropagation()
        }}>
        <div
          className="picture-viewer-stage attachment-preview-stage"
          data-sheet=""
          onPointerDown={onStagePointerDown}
          onClick={onStageClick}>
          <div
            className="attachment-preview-sheet"
            data-document={docFile ? '' : undefined}
            data-pasted={pasted ? '' : undefined}
            {...(pasted ? {} : { tabIndex: -1, 'data-autofocus': '' })}>
            {pasted ? (
              <>
                <div className="attachment-preview-body">
                  <TextAreaField
                    label={COPY.pastedText}
                    value={text ?? ''}
                    maxLength={PREVIEW_TEXT_BYTES}
                    onChange={event => setText(event.target.value)}
                  />
                </div>
                <footer className="ui-modal-footer attachment-preview-footer">
                  <Button disabled={locked} onClick={() => onRestore(text ?? '')}>
                    {COPY.restoreText}
                  </Button>
                  <Button disabled={locked} variant="primary" onClick={() => onReplace(text ?? '')}>
                    {COPY.save}
                  </Button>
                </footer>
              </>
            ) : docFile ? (
              <ViewerActionsProvider value={viewer.value}>
                <DocumentPreview file={docFile} versionKey={item.key} read={readLocal} renderFrame={input => <FileSandbox {...input} />} />
              </ViewerActionsProvider>
            ) : (
              <div className="attachment-preview-body">
                {truncated && (
                  <p className="attachment-preview-note" role="status">
                    {COPY.truncatedText}
                  </p>
                )}
                {readFailed ? (
                  <InlineNotice tone="error">{COPY.readFailed}</InlineNotice>
                ) : text === undefined ? (
                  <Loading label={COPY.reading} />
                ) : markdown && !sensitive && !sourceMode ? (
                  <div className="attachment-preview-markdown">
                    <FileSession.Provider value={undefined}>
                      <FileOpenContext.Provider value={undefined}>
                        <MarkdownPreview text={text} path={item.file.name} renderFrame={input => <FileSandbox {...input} />} />
                      </FileOpenContext.Provider>
                    </FileSession.Provider>
                  </div>
                ) : (
                  <pre className="attachment-preview-code">
                    <code>
                      <HighlightedCode code={text} language={languageForPath(item.file.name)} enabled={!sensitive} />
                    </code>
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="picture-viewer-actions">
          {sourceToggle && (
            <IconButton label={COPY.source} icon={CodeGlyph} size="md" pressed={sourceToggle.showing} onClick={sourceToggle.onToggle} />
          )}
          {viewer.menu.length > 0 && (
            <UiMenu
              label={COPY.moreActions}
              align="end"
              sections={[{ id: 'renderer', items: [...viewer.menu] }]}
              trigger={props => <IconButton {...props} label={COPY.moreActions} icon={MoreGlyph} size="md" />}
            />
          )}
          <IconButton label={COPY.close} icon={CloseGlyph} size="md" data-layer-close="" onClick={onClose} />
        </div>
      </div>
    </Modal>
  )
}

function RemoveAttachment({ name, locked, onRemove }: { name: string; locked: boolean; onRemove(): void }) {
  // A toolbar icon button grows on touch screens; this button sits in the corner of a 64px tile.
  return (
    <button
      type="button"
      className="attachment-remove"
      aria-label={COPY.remove(name)}
      title={COPY.remove(name)}
      disabled={locked}
      onClick={onRemove}>
      <Icon icon={CloseGlyph} size={12} />
    </button>
  )
}

/**
 * A compact tile of the file itself: a picture, a video's first frame with its play mark and length, a sound's length,
 * else its type and extension; the name under it, cut in the middle, and a round × on its corner. Progress and a
 * failure are on the tile; a failure says why under it, with what to do.
 */
function DraftAttachmentCard({
  item,
  controller,
  locked,
  onPreview,
  onConfirm,
  onAnnotate,
  reference,
}: {
  item: DraftAttachment
  controller: AttachmentDraftController
  locked: boolean
  onPreview(): void
  onConfirm(): void
  onAnnotate?(): void
  reference?: { id: number; position: number; referenced: boolean; shifted: boolean; insert(): void } | undefined
}) {
  const name = item.pastedText === undefined ? item.file.name : COPY.pastedCount(item.pastedText.length)
  const mime = item.ref?.mime || item.file.type
  const bytes = draftSize(item)
  const large = bytes > ATTACHMENT_FILE_BYTES
  const type = tileType({ name: item.file.name, mime, size: bytes, ...(item.ref ? { kind: item.ref.kind } : {}) })
  const drawn = type === 'image' || type === 'video' || type === 'audio'
  const previewUrl = drawn && item.file.size > 0 ? acquireDraftFilePreview(item.file) : undefined
  const failed = item.status === 'failed' || item.status === 'refused'
  const opens =
    (!large || (!item.source && (!item.secretAcknowledged || item.ref?.kind === 'text')))
    && canPreviewDraft({
      name: item.file.name,
      mime,
      ...(item.ref ? { kind: item.ref.kind } : {}),
      size: bytes,
      ...(item.pastedText === undefined ? {} : { pastedText: item.pastedText }),
      status: item.status,
    })
  // A picture is looked at large the same way as one in a message (its own file, so nothing to download); the rest open
  // on the same dimmed stage in the composer's own preview.
  const face = useRef<HTMLButtonElement>(null)
  const picture = usePictureViewer(
    type === 'image' && opens && previewUrl
      ? { url: previewUrl, name: item.file.name, download: false, element: () => face.current }
      : undefined,
  )
  const size = large ? formatSize(bytes) : uploadBytes(bytes)
  const hint = deliveryHint(item.ref, controller.caps)
  const title = [
    name,
    item.shrunkFrom === undefined ? size : `${COPY.shrunk(size)} · ${COPY.originalImage(uploadBytes(item.shrunkFrom))}`,
    hint,
  ]
    .filter(Boolean)
    .join(' · ')
  const state =
    item.status === 'uploading' ? (
      <span className="attachment-state" role="status">
        {item.shrink
          ? COPY.shrinking
          : item.source
            ? COPY.retrieving
            : large
              ? `${Math.floor(item.progress * 100)}% · ${size}`
              : `${uploadBytes(item.file.size * item.progress)} / ${uploadBytes(item.file.size)}`}
      </span>
    ) : failed ? (
      <span className="attachment-state" role="status">
        {item.error}
      </span>
    ) : item.status === 'ready' ? (
      <span
        className="attachment-state"
        role="status"
        title={item.shrunkFrom === undefined ? undefined : COPY.originalImage(uploadBytes(item.shrunkFrom))}>
        {item.shrunkFrom === undefined ? size : COPY.shrunk(size)}
      </span>
    ) : null
  return (
    <div
      className="attachment-draft"
      data-state={item.status}
      data-figure={reference?.id}
      data-referenced={reference?.referenced ? '' : undefined}
      data-kind={type === 'image' ? 'image' : 'file'}
      data-delivery={hint ? 'path' : undefined}>
      <AttachmentTile
        ref={face}
        name={name}
        type={type}
        caption={large ? size : undefined}
        {...(previewUrl ? { src: previewUrl } : {})}
        {...(item.status === 'uploading' ? (item.shrink || item.source ? { busy: true } : { progress: item.progress }) : {})}
        failed={failed}
        title={title}
        label={name}
        disabled={locked}
        {...(opens ? { onOpen: type === 'image' && previewUrl ? picture.open : onPreview } : {})}
        corner={
          <>
            {reference && (
              <span className="attachment-figure-index" aria-hidden="true">
                {formatNumber(reference.id)}
              </span>
            )}
            <RemoveAttachment name={item.file.name} locked={locked} onRemove={() => controller.remove(item.key)} />
            {type === 'image'
              && item.status === 'ready'
              && !item.secretAcknowledged
              && previewUrl
              && item.file.size > 0
              && /^(?:image\/(?:png|jpe?g|webp))$/iu.test(mime || '')
              && onAnnotate && (
                <button
                  type="button"
                  className="attachment-annotate"
                  aria-label={COPY.annotate(item.file.name)}
                  title={COPY.annotateShort}
                  disabled={locked}
                  onClick={onAnnotate}>
                  <Icon icon={PenLine} size={12} />
                </button>
              )}
          </>
        }
      />
      {state}
      {reference && (
        <Button
          size="xs"
          variant="ghost"
          icon={reference.shifted ? ArrowUpDown : reference.referenced ? CheckGlyph : PlusGlyph}
          className="attachment-figure"
          data-referenced={reference.referenced ? '' : undefined}
          data-shifted={reference.shifted ? '' : undefined}
          aria-label={FIGURES.insert(FIGURES.label(reference.id), item.file.name)}
          tooltip={(() => {
            const safeName = escapeHiddenCharacters(item.file.name)
            return reference.shifted
              ? `${FIGURES.shifted(FIGURES.label(reference.id), reference.position)} · ${safeName}`
              : reference.referenced
                ? FIGURES.referencedTip(FIGURES.label(reference.id), safeName)
                : FIGURES.insertTip(FIGURES.label(reference.id), safeName)
          })()}
          disabled={locked}
          onMouseDown={event => {
            // Keep the editor focused on primary mouse press so the reference inserts cleanly at the live caret.
            if (!locked && event.button === 0) event.preventDefault()
          }}
          onClick={reference.insert}>
          {FIGURES.label(reference.id)}
        </Button>
      )}
      {picture.viewer}
      {picture.menu}
      {(item.status === 'failed' || item.status === 'confirm') && (
        <Button
          className="attachment-retry"
          size="xs"
          disabled={locked}
          onClick={() => (item.status === 'confirm' ? onConfirm() : controller.retry(item.key))}>
          {item.status === 'confirm' ? COPY.review : COPY.retry}
        </Button>
      )}
    </div>
  )
}

export function AttachmentDrafts({
  controller,
  locked,
  figures,
  onRepairFigures,
  draft,
  fileRefs,
  onRestore,
  onAppendNotes,
  queued,
}: {
  controller: AttachmentDraftController
  locked: boolean
  figures?: ReturnType<typeof draftFigures> | undefined
  onRepairFigures?(next: string): void
  draft?: string
  fileRefs?: readonly FileMention[] | undefined
  onRestore(text: string): boolean
  onAppendNotes?(notesText: string): void
  queued?: { sessionId: string; refs: AttachmentRef[]; remove(id: string): void }
}) {
  const [preview, setPreview] = useState<string>(),
    [confirm, setConfirm] = useState<string>(),
    [annotating, setAnnotating] = useState<string>()
  const figureIssue = figures?.issue
  const item = controller.items.find(item => item.key === preview)
  const annotatingItem = controller.items.find(entry => entry.key === annotating)
  const annotatingUrl = annotatingItem && annotatingItem.file.size > 0 ? acquireDraftFilePreview(annotatingItem.file) : undefined
  // Register the tray actually mounted in this column, including during a queue edit.
  const target = useContext(AttachmentDropTarget)
  useImperativeHandle(locked || !controller.canAdd ? undefined : target, () => ({ controller, queued: !!queued }), [controller, queued])
  return (
    <>
      {figureIssue && (
        <InlineNotice
          tone="warn"
          action={
            onRepairFigures
            && 'next' in figureIssue && (
              <Button size="xs" disabled={locked} onClick={() => onRepairFigures?.(figureIssue.next)}>
                {figureIssue.action}
              </Button>
            )
          }>
          {figureIssue.message}
        </InlineNotice>
      )}
      {controller.error && (
        <InlineNotice tone="error" onClose={controller.dismissError} closeLabel={COPY.dismissError}>
          {controller.error}
        </InlineNotice>
      )}
      {controller.note && !controller.error && (
        <InlineNotice>
          {/* The notice draws its own glyph: the Hint adds only its label and tooltip. */}
          {controller.noteDetail ? <Hint label={controller.note}>{controller.noteDetail}</Hint> : controller.note}
        </InlineNotice>
      )}
      {controller.heldBack && <InlineNotice tone="warn">{controller.heldBack}</InlineNotice>}
      {(controller.items.length > 0 || !!queued?.refs.length) && (
        <div className="attachment-drafts" aria-label={COPY.attachments}>
          <PictureGroup>
            {queued?.refs.map(ref => (
              <MessageAttachment
                key={ref.id}
                queued
                attachment={ref}
                sessionId={queued.sessionId}
                corner={<RemoveAttachment name={ref.name} locked={locked} onRemove={() => queued.remove(ref.id)} />}
              />
            ))}
            {controller.items.map(item => {
              const id = figures?.figures.get(item.key)
              const position = figures ? figures.images.indexOf(item) + 1 : 0
              return (
                <DraftAttachmentCard
                  key={item.key}
                  item={item}
                  controller={controller}
                  locked={locked}
                  reference={
                    id && figures
                      ? {
                          id,
                          position,
                          referenced: Boolean(item.figureBound) && figures.reserved.has(id),
                          shifted: Boolean(item.figureBound) && figures.shiftedIds.has(id),
                          insert: () => {
                            if (onRestore(FIGURES.token(id, position))) controller.bindFigures(figures.figures, item.key)
                          },
                        }
                      : undefined
                  }
                  onPreview={() => setPreview(item.key)}
                  onConfirm={() => setConfirm(item.key)}
                  onAnnotate={() => setAnnotating(item.key)}
                />
              )
            })}
          </PictureGroup>
        </div>
      )}
      {draft !== undefined && <DraftContext key={controller.trayKey} controller={controller} draft={draft} files={fileRefs ?? []} />}
      {item && (
        <DraftPreview
          key={item.key}
          item={item}
          locked={locked || !controller.canAdd}
          onClose={() => setPreview(undefined)}
          onReplace={text => {
            controller.remove(item.key)
            controller.add([new File([text], 'pasted-text.txt', { type: 'text/plain' })], text)
            setPreview(undefined)
          }}
          onRestore={text => {
            if (!onRestore(text)) return
            controller.remove(item.key)
            setPreview(undefined)
          }}
        />
      )}
      {annotatingItem && annotatingUrl && (
        <ImagePinAnnotateModal
          key={annotatingItem.key}
          file={annotatingItem.file}
          previewUrl={annotatingUrl}
          onClose={() => setAnnotating(undefined)}
          onApply={(annotatedFile, notesText) => {
            // The annotated copy takes the picture's place in the row. Refused, the original and the dialog both stay.
            if (!controller.replace(annotatingItem.key, annotatedFile)) return false
            setAnnotating(undefined)
            if (notesText) {
              if (onAppendNotes) onAppendNotes(notesText)
              else onRestore(notesText)
            }
            return true
          }}
        />
      )}
      {confirm && (
        <ConfirmDialog
          title={COPY.possibleSecret}
          message={COPY.confirmDetail}
          confirmLabel={COPY.confirm}
          onClose={() => setConfirm(undefined)}
          onConfirm={async () => {
            controller.retry(confirm, true)
          }}
        />
      )}
    </>
  )
}
