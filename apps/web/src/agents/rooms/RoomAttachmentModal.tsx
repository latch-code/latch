import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { Maximize2, Minimize2 } from 'lucide-react'
import type { ContextFileOpenTarget, FileOpenTarget } from '@latch-code/protocol'
import { CloseGlyph, IconButton, Modal, ResizeHandle, type ResizePhase } from '@latch-code/ui'
import { FileTypeIcon } from '../../components/FileTypeIcon.tsx'
import { FilePreview } from '../../components/SessionPanels.tsx'
import { hostApi } from '../../core/api.ts'
import { isHostId } from '../../core/apiHost.ts'
import { HostScope, useApi } from '../../core/hostScope.tsx'
import { storageGet, storageSet } from '../../preferences.ts'
import { FileOpenContext, FolderOpenContext } from '../../preview/fileContext.ts'
import { clampRoomPreviewSize, parseRoomPreviewSize, ROOM_COPY, roomPreviewBounds, type RoomPreviewSize } from './roomsModel.ts'

const ROOM_PREVIEW_SIZE_KEY = 'latch.agentRoomPreviewSize'

type BoxHandleId = 'w' | 'n' | 'nw' | 'ne' | 'sw' | 'se'

const BOX_HANDLES: ReadonlyArray<{ id: BoxHandleId; dx: -1 | 0 | 1; dy: -1 | 0 | 1; kind: 'edge' | 'corner' }> = [
  { id: 'w', dx: -1, dy: 0, kind: 'edge' },
  { id: 'n', dx: 0, dy: -1, kind: 'edge' },
  { id: 'nw', dx: -1, dy: -1, kind: 'corner' },
  { id: 'ne', dx: 1, dy: -1, kind: 'corner' },
  { id: 'sw', dx: -1, dy: 1, kind: 'corner' },
  { id: 'se', dx: 1, dy: 1, kind: 'corner' },
]

function readViewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1440, height: 900 }
  return { width: window.innerWidth, height: window.innerHeight }
}

/**
 * In-place modal preview for room attachments and Agent-generated files. Unifies window controls directly into
 * FilePreview's breadcrumb header so the path is never repeated across two stacked bars, while supporting symmetric
 * 8-way edge/corner resizing, double-click reset, and per-device size persistence.
 */
export function RoomAttachmentModal({
  attachment,
  phone,
  local,
  deviceId,
  onOpenAttachment,
  onClose,
}: {
  attachment: { target: FileOpenTarget; hostId?: string }
  phone: boolean
  local: boolean
  deviceId: string
  onOpenAttachment: (target: ContextFileOpenTarget, hostId?: string) => void
  onClose: () => void
}) {
  const api = useApi()
  const frameRef = useRef<HTMLDivElement>(null)
  const [storedSize, setStoredSize] = useState<RoomPreviewSize | undefined>(() => parseRoomPreviewSize(storageGet(ROOM_PREVIEW_SIZE_KEY)))
  const [expanded, setExpanded] = useState(false)
  const [viewport, setViewport] = useState(readViewport)
  const [draggingHandle, setDraggingHandle] = useState<BoxHandleId | null>(null)

  const liveSizeRef = useRef<RoomPreviewSize | null>(null)
  const dragRafRef = useRef(0)
  const widthOriginRef = useRef<number | null>(null)
  const heightOriginRef = useRef<number | null>(null)
  const boxDragRef = useRef<{
    id: BoxHandleId
    pointer: number
    startX: number
    startY: number
    fromWidth: number
    fromHeight: number
    dx: -1 | 0 | 1
    dy: -1 | 0 | 1
    last: RoomPreviewSize
    cleanup?: () => void
  } | null>(null)

  useEffect(() => {
    const sync = () => {
      const next = readViewport()
      setViewport(prev => (prev.width === next.width && prev.height === next.height ? prev : next))
    }
    window.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('resize', sync)
    return () => {
      window.removeEventListener('resize', sync)
      window.visualViewport?.removeEventListener('resize', sync)
    }
  }, [])

  const bounds = roomPreviewBounds(viewport.width, viewport.height)
  const baseSize = clampRoomPreviewSize(storedSize, viewport.width, viewport.height)
  const activeSize = expanded ? { width: bounds.maxWidth, height: bounds.maxHeight } : baseSize
  const isMaximized = expanded || (activeSize.width >= bounds.maxWidth - 2 && activeSize.height >= bounds.maxHeight - 2)

  const writeDialogSize = (size: RoomPreviewSize | null) => {
    const dialog = frameRef.current?.closest('dialog')
    if (!dialog) return
    if (!size) {
      dialog.style.removeProperty('--room-preview-width')
      dialog.style.removeProperty('--room-preview-height')
      return
    }
    dialog.style.setProperty('--room-preview-width', `${size.width}px`)
    dialog.style.setProperty('--room-preview-height', `${size.height}px`)
  }

  useLayoutEffect(() => {
    if (phone) {
      writeDialogSize(null)
      return
    }
    writeDialogSize(liveSizeRef.current ?? activeSize)
  }, [phone, activeSize.width, activeSize.height])

  const commitSize = (next: RoomPreviewSize) => {
    cancelAnimationFrame(dragRafRef.current)
    dragRafRef.current = 0
    liveSizeRef.current = null
    writeDialogSize(next)
    setExpanded(false)
    setStoredSize(next)
    storageSet(ROOM_PREVIEW_SIZE_KEY, JSON.stringify(next))
  }

  const commitRef = useRef(commitSize)
  commitRef.current = commitSize

  useEffect(() => {
    if (!phone) return
    const current = boxDragRef.current
    if (!current) return
    boxDragRef.current = null
    current.cleanup?.()
    setDraggingHandle(null)
    delete document.documentElement.dataset.resizing
    commitRef.current(current.last)
  }, [phone])

  useEffect(
    () => () => {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = 0
      const current = boxDragRef.current
      if (!current) return
      boxDragRef.current = null
      current.cleanup?.()
      delete document.documentElement.dataset.resizing
      commitRef.current(current.last)
    },
    [],
  )

  const scheduleLiveSize = (next: RoomPreviewSize) => {
    liveSizeRef.current = next
    if (!dragRafRef.current) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = 0
        if (liveSizeRef.current) writeDialogSize(liveSizeRef.current)
      })
    }
  }

  const resetSize = () => {
    cancelAnimationFrame(dragRafRef.current)
    dragRafRef.current = 0
    liveSizeRef.current = null
    widthOriginRef.current = null
    heightOriginRef.current = null
    setExpanded(false)
    setStoredSize(undefined)
    storageSet(ROOM_PREVIEW_SIZE_KEY, null)
  }

  const toggleExpand = () => {
    if (phone) return
    if (expanded) {
      setExpanded(false)
    } else if (isMaximized) {
      resetSize()
    } else {
      setExpanded(true)
    }
  }

  const handleWidthResize = (raw: number, phase: ResizePhase) => {
    const origin = widthOriginRef.current
    const targetWidth = origin !== null ? origin + (raw - origin) * 2 : raw
    const next = clampRoomPreviewSize(
      { width: targetWidth, height: liveSizeRef.current?.height ?? activeSize.height },
      viewport.width,
      viewport.height,
    )
    if (phase === 'drag') {
      scheduleLiveSize(next)
      return
    }
    widthOriginRef.current = null
    commitSize(next)
  }

  const handleHeightResize = (raw: number, phase: ResizePhase) => {
    const origin = heightOriginRef.current
    const targetHeight = origin !== null ? origin + (raw - origin) * 2 : raw
    const next = clampRoomPreviewSize(
      { width: liveSizeRef.current?.width ?? activeSize.width, height: targetHeight },
      viewport.width,
      viewport.height,
    )
    if (phase === 'drag') {
      scheduleLiveSize(next)
      return
    }
    heightOriginRef.current = null
    commitSize(next)
  }

  const finishBoxDrag = (size: RoomPreviewSize, target?: HTMLDivElement | null) => {
    const current = boxDragRef.current
    if (!current) return
    boxDragRef.current = null
    current.cleanup?.()
    if (target) {
      try {
        if (target.hasPointerCapture?.(current.pointer)) target.releasePointerCapture(current.pointer)
      } catch {
        // Ignore release errors when the pointer is already inactive.
      }
    }
    setDraggingHandle(null)
    delete document.documentElement.dataset.resizing
    commitSize(size)
  }

  const computeBoxSize = (clientX: number, clientY: number): RoomPreviewSize => {
    const current = boxDragRef.current
    if (!current) return activeSize
    const width = current.dx === 0 ? current.fromWidth : current.fromWidth + (clientX - current.startX) * current.dx * 2
    const height = current.dy === 0 ? current.fromHeight : current.fromHeight + (clientY - current.startY) * current.dy * 2
    return clampRoomPreviewSize({ width, height }, viewport.width, viewport.height)
  }

  const endBoxDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = boxDragRef.current
    if (!current || current.pointer !== event.pointerId) return
    const size = event.type === 'pointerup' ? computeBoxSize(event.clientX, event.clientY) : current.last
    finishBoxDrag(size, event.currentTarget)
  }

  const windowActions = (
    <>
      {!phone && (
        <IconButton
          size="xs"
          icon={isMaximized ? Minimize2 : Maximize2}
          label={isMaximized ? ROOM_COPY.restorePreview : ROOM_COPY.expandPreview}
          onClick={toggleExpand}
        />
      )}
      <IconButton size="xs" icon={CloseGlyph} label={ROOM_COPY.closePanel} data-layer-close="" onClick={onClose} />
    </>
  )

  return (
    <Modal label={attachment.target.reference} variant="page" className="agent-room-attachment-modal" onClose={onClose}>
      <div ref={frameRef} className="agent-room-attachment-modal-frame">
        <div className="agent-room-attachment-modal-body" tabIndex={-1} data-autofocus="">
          <HostScope api={attachment.hostId && isHostId(attachment.hostId) ? hostApi(attachment.hostId) : api}>
            <FolderOpenContext.Provider value={undefined}>
              <FileOpenContext.Provider
                value={attachment.target.attachmentId ? undefined : nextTarget => onOpenAttachment(nextTarget, attachment.hostId)}>
                <FilePreview
                  key={JSON.stringify(attachment)}
                  tab={{ id: 'room-preview', target: attachment.target }}
                  readOnly
                  rootLabel={ROOM_COPY.roomFiles}
                  leadingIcon={<FileTypeIcon path={attachment.target.reference} size={16} mention />}
                  headerTrailing={windowActions}
                  onHeaderDoubleClick={event => {
                    if (phone || (event.target instanceof Element && event.target.closest('button,a,input'))) return
                    toggleExpand()
                  }}
                  local={!attachment.hostId && local}
                  deviceId={deviceId}
                  onResolved={() => {}}
                />
              </FileOpenContext.Provider>
            </FolderOpenContext.Provider>
          </HostScope>
        </div>
      </div>

      {!phone && (
        <>
          <ResizeHandle
            className="agent-room-preview-resize-e"
            label={ROOM_COPY.previewWidth}
            orientation="vertical"
            edge="end"
            value={activeSize.width}
            min={bounds.minWidth}
            max={bounds.maxWidth}
            onDragStart={() => {
              widthOriginRef.current = activeSize.width
            }}
            onResize={handleWidthResize}
            onReset={resetSize}
          />
          <ResizeHandle
            className="agent-room-preview-resize-s"
            label={ROOM_COPY.previewHeight}
            orientation="horizontal"
            edge="end"
            value={activeSize.height}
            min={bounds.minHeight}
            max={bounds.maxHeight}
            onDragStart={() => {
              heightOriginRef.current = activeSize.height
            }}
            onResize={handleHeightResize}
            onReset={resetSize}
          />
          {BOX_HANDLES.map(handle => (
            <div
              key={handle.id}
              aria-hidden="true"
              className={
                handle.kind === 'edge'
                  ? `agent-room-preview-edge agent-room-preview-edge-${handle.id}`
                  : `agent-room-preview-corner agent-room-preview-corner-${handle.id}`
              }
              data-dragging={draggingHandle === handle.id ? '' : undefined}
              onDoubleClick={resetSize}
              onPointerDown={event => {
                if (event.isPrimary === false || event.button !== 0 || boxDragRef.current) return
                event.preventDefault()
                event.stopPropagation()
                const target = event.currentTarget
                try {
                  target.setPointerCapture(event.pointerId)
                } catch {
                  // Synthetic or already-inactive pointers may reject capture.
                }
                const from = liveSizeRef.current ?? activeSize
                const onBlur = () => {
                  const active = boxDragRef.current
                  if (!active) return
                  finishBoxDrag(active.last, target)
                }
                window.addEventListener('blur', onBlur)
                boxDragRef.current = {
                  id: handle.id,
                  pointer: event.pointerId,
                  startX: event.clientX,
                  startY: event.clientY,
                  fromWidth: from.width,
                  fromHeight: from.height,
                  dx: handle.dx,
                  dy: handle.dy,
                  last: from,
                  cleanup: () => window.removeEventListener('blur', onBlur),
                }
                document.documentElement.dataset.resizing = handle.id === 'n' ? 'horizontal' : handle.id
                setDraggingHandle(handle.id)
              }}
              onPointerMove={event => {
                if (boxDragRef.current?.pointer !== event.pointerId) return
                const next = computeBoxSize(event.clientX, event.clientY)
                boxDragRef.current.last = next
                scheduleLiveSize(next)
              }}
              onPointerUp={endBoxDrag}
              onPointerCancel={endBoxDrag}
              onLostPointerCapture={endBoxDrag}
            />
          ))}
        </>
      )}
    </Modal>
  )
}
