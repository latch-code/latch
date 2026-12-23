import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CloseGlyph,
  CopyGlyph,
  DownloadGlyph,
  FolderOpenGlyph,
  IconButton,
  Menu,
  Modal,
  MOTION,
  Toast,
  type MenuItem,
} from '@latch-code/ui'
import type { HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { pictureBlob, pngBlob } from '../preview/fileImages.ts'
import { invalidateMediaUrl, markImageLoaded, preloadImage, unmarkImageLoaded } from '../preview/mediaCache.ts'
import {
  fitScale,
  inReadingOrder,
  openViewer,
  returnTarget,
  stepViewer,
  swipeOutcome,
  toggleZoom,
  zoomable,
  zoomedIn,
  zoomTo,
  type Room,
  type ViewerPicture,
  type ViewerState,
} from './pictureViewer.ts'

const COPY = defineCopy(
  {
    picture: '图片',
    openInFiles: '在文件中打开',
    download: '下载',
    downloadFailed: '下载失败',
    copyPicture: '复制图片',
    savePicture: '保存图片',
    copyFailed: '没能复制图片',
    saveFailed: '没能保存图片',
    close: '关闭',
    previous: '上一张',
    next: '下一张',
    unavailable: '图片暂时无法显示，请关闭后重试。',
  },
  {
    picture: 'Picture',
    openInFiles: 'Open in Files',
    download: 'Download',
    downloadFailed: 'Download failed',
    copyPicture: 'Copy image',
    savePicture: 'Save image',
    copyFailed: 'Could not copy the image',
    saveFailed: 'Could not save the image',
    close: 'Close',
    previous: 'Previous',
    next: 'Next',
    unavailable: 'Could not display this picture. Close and try again.',
  },
)

/** What a picture's own menu needs: where its bytes are, its name, and whether the Host lets this device take it. */
type MenuPicture = Pick<ViewerPicture, 'url' | 'name' | 'fileName' | 'download'>

/** Saves the picture under its own name, read through the handle it is drawn from. */
async function savePicture(api: HostApi, picture: MenuPicture, signal?: AbortSignal): Promise<void> {
  const blob = await pictureBlob(api, picture.url, location.href, signal)
  if (signal?.aborted) return
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = picture.fileName ?? picture.name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** Whether this page may put a picture on the clipboard at all. */
function copiesPictures(): boolean {
  return typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function'
}

/** Puts the picture on the clipboard as PNG. The bytes are read inside the press, so the browser keeps its permission. */
function copyPicture(api: HostApi, picture: MenuPicture): Promise<void> {
  const png = pictureBlob(api, picture.url, location.href).then(pngBlob)
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}

/**
 * 复制图片 and 保存图片 on a picture's context gesture (a right click, a press and hold, the menu key), where the Host
 * lets this device take the file. A failure says so for a moment; what worked shows nothing, as the browser's own does.
 */
function PictureMenu({
  picture,
  target,
  portal = false,
}: {
  picture: MenuPicture
  target: () => HTMLElement | null
  /** On the page: in the body, since a picture may stand inside a paragraph. In the viewer: inside its dialog. */
  portal?: boolean
}) {
  const api = useApi()
  const [failed, setFailed] = useState<string>()
  const items: MenuItem[] = []
  if (picture.download && copiesPictures())
    items.push({
      id: 'copy',
      label: COPY.copyPicture,
      icon: CopyGlyph,
      onSelect: () => {
        copyPicture(api, picture).catch(() => setFailed(COPY.copyFailed))
      },
    })
  if (picture.download)
    items.push({
      id: 'save',
      label: COPY.savePicture,
      icon: DownloadGlyph,
      onSelect: () => {
        savePicture(api, picture).catch(() => setFailed(COPY.saveFailed))
      },
    })
  const menu = (
    <>
      <Menu label={COPY.picture} context={() => target()} sections={[{ id: 'picture', items }]} />
      {failed && (
        <Toast tone="error" placement="bottom" onDismiss={() => setFailed(undefined)}>
          {failed}
        </Toast>
      )}
    </>
  )
  if (!portal) return menu
  // Drawn on a server (a static render of a reply) there is no page to put it on, nor anyone to ask for it.
  return typeof document === 'undefined' ? null : createPortal(menu, document.body)
}

interface PictureRegistry {
  register: (id: string, get: () => ViewerPicture | undefined) => () => void
  open: (id: string) => void
  /** A picture's handle was renewed: the open viewer draws from the new one. */
  changed: () => void
}

const Registry = createContext<PictureRegistry | null>(null)

/**
 * The pictures of one turn or message, and the one viewer they share: pressing any of them opens it on that picture,
 * with ← → stepping through the others in reading order.
 */
function useViewerGroup(): { registry: PictureRegistry; viewer: ReactNode } {
  const entries = useRef(new Map<string, () => ViewerPicture | undefined>())
  const [state, setState] = useState<ViewerState>()
  const [revision, setRevision] = useState(0)
  const latest = useRef(state)
  useLayoutEffect(() => {
    latest.current = state
  })
  const pressed = useRef<HTMLElement | null>(null)
  const focusBack = useRef<HTMLElement | null>(null)
  const registry = useMemo<PictureRegistry>(
    () => ({
      register: (id, get) => {
        entries.current.set(id, get)
        return () => {
          entries.current.delete(id)
        }
      },
      open: id => {
        const pictures = [...entries.current.values()].flatMap(get => get() ?? [])
        const next = openViewer(inReadingOrder(pictures), id)
        if (!next) return
        pressed.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        setState(next)
      },
      changed: () => {
        if (latest.current) setRevision(value => value + 1)
      },
    }),
    [],
  )
  const close = useCallback((then?: () => void) => {
    const current = latest.current
    if (!current) return
    // A picture redrawn while the viewer was open (its handle renewed) is a new element for the same file.
    const shown = current.pictures[current.index]
    const redrawn = [...entries.current.values()]
      .map(get => get())
      .find(picture => picture?.url === shown?.url && picture.element()?.isConnected)
      ?.element()
    focusBack.current = shown?.element()?.isConnected ? shown.element() : (redrawn ?? returnTarget(current, pressed.current))
    setState(undefined)
    then?.()
  }, [])
  // After the dialog gave focus back to what opened it: the picture last shown, which may be another one.
  useEffect(() => {
    if (state || !focusBack.current) return
    const target = focusBack.current
    focusBack.current = null
    if (target.isConnected) {
      target.focus({ preventScroll: true })
      // Reveal the last picture in its strip without moving the transcript (or the page).
      const strip = target.closest<HTMLElement>('.message-attachments[data-strip]')
      if (strip) {
        const frame = strip.getBoundingClientRect()
        const tile = target.getBoundingClientRect()
        if (tile.left < frame.left || tile.right > frame.right) strip.scrollLeft += tile.left - frame.left + (tile.width - frame.width) / 2
      }
    }
  }, [state])
  // The pictures as they are now: a handle renewed while the viewer is open replaces the one it opened with.
  const live = useCallback((picture: ViewerPicture) => entries.current.get(picture.id)?.() ?? picture, [])
  const viewer = state
    ? createPortal(<Viewer state={state} live={live} revision={revision} onChange={setState} onClose={close} />, document.body)
    : null
  return { registry, viewer }
}

/** The pictures inside share one viewer; a group inside another takes its own pictures out of the outer one. */
export function PictureGroup({ children }: { children: ReactNode }) {
  const { registry, viewer } = useViewerGroup()
  return (
    <Registry.Provider value={registry}>
      {children}
      {viewer}
    </Registry.Provider>
  )
}

/** Whether a picture here already has a group to join. */
export function useInPictureGroup(): boolean {
  return useContext(Registry) !== null
}

/** A file requested on demand, outside the pictures already drawn in the conversation. */
export function PicturePreview({ picture, onClose }: { picture: Omit<ViewerPicture, 'id'>; onClose: () => void }) {
  const id = useId()
  const [state, setState] = useState<ViewerState>(() => ({ pictures: [{ ...picture, id }], index: 0 }))
  return (
    <Viewer
      state={state}
      live={() => ({ ...picture, id })}
      revision={0}
      onChange={setState}
      onClose={then => {
        onClose()
        then?.()
      }}
    />
  )
}

/**
 * A picture's place in its group's viewer: `open` shows it large. Without a group around it the picture has a viewer
 * of its own, which the caller renders (`viewer`, beside the picture, never inside its button), as it does `menu`: the
 * picture's own 复制图片 and 保存图片 on its context gesture.
 */
export function usePictureViewer(picture: Omit<ViewerPicture, 'id'> | undefined): {
  open: () => void
  viewer: ReactNode
  menu: ReactNode
} {
  const id = useId()
  const outer = useContext(Registry)
  const own = useViewerGroup()
  const registry = outer ?? own.registry
  const latest = useRef(picture)
  useLayoutEffect(() => {
    const before = latest.current?.url
    latest.current = picture
    if (before !== undefined && picture && before !== picture.url) registry.changed()
  })
  const present = picture !== undefined
  useEffect(() => {
    if (!present) return undefined
    return registry.register(id, () => (latest.current ? { ...latest.current, id } : undefined))
  }, [registry, id, present])
  const open = useCallback(() => registry.open(id), [registry, id])
  const menu = picture ? <PictureMenu picture={picture} target={() => latest.current?.element() ?? null} portal /> : null
  return { open, viewer: outer ? null : own.viewer, menu }
}

/** The room the picture may take: the stage inside its margins. */
function roomOf(stage: HTMLElement): Room {
  const style = getComputedStyle(stage)
  return {
    width: stage.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
    height: stage.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom),
  }
}

interface Gesture {
  id: number
  touch: boolean
  onImage: boolean
  x: number
  y: number
  time: number
  left: number
  top: number
  moved: boolean
}

/**
 * The picture large over the whole window, which dims behind it: fitted to the room inside the margins, never cropped,
 * with no frame round it. It zooms on from there: a pinch (fingers or a trackpad) or + and − to any scale up to
 * `VIEWER_MAX_SCALE`× its own size, 0 back to fit. Only icons stay on the dim: 在文件中打开, 下载 and 关闭 at
 * the top right (clear of a desktop window's own buttons at the top left) and, with several pictures, the steps and the
 * count in a pill at the bottom. A press on the picture shows it at 100% where it was pressed (drag or scroll to look
 * around) and another fits it again; on touch that is a double tap, a swipe steps, and a drag down closes. Esc, 关闭 or a
 * press beside the picture closes it.
 */
function Viewer({
  state,
  live,
  revision,
  onChange,
  onClose,
}: {
  state: ViewerState
  live: (picture: ViewerPicture) => ViewerPicture
  /** Bumped when a picture's handle was renewed. */
  revision: number
  onChange: (next: ViewerState) => void
  onClose: (then?: () => void) => void
}) {
  const picture = live(state.pictures[state.index]!)
  // A lapsed handle: the picture in the message is asked to renew it once, then the viewer loads again.
  const [renewed, setRenewed] = useState<{ id: string; url: string; again: boolean }>()
  const [failed, setFailed] = useState<string>()
  const again = renewed?.id === picture.id && renewed.url === picture.url && renewed.again
  const drawing = `${picture.url}\n${revision}\n${again}`
  const count = state.pictures.length
  const stage = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const [room, setRoom] = useState<Room>()
  const [natural, setNatural] = useState<{ drawing: string; width: number; height: number }>()
  const api = useApi()
  const [download, setDownload] = useState<{ url: string; state: 'running' | 'failed' }>()
  const gesture = useRef<Gesture | null>(null)
  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null)
  const lastTouch = useRef(false)
  const dragged = useRef(false)
  // Where the press began: with the pointer captured, the click that follows is aimed at the stage, wherever it was.
  const pressedImage = useRef(false)
  const anchor = useRef<{ fx: number; fy: number; cx: number; cy: number } | null>(null)
  // Fingers on the stage, where each is now; two make a pinch around the point between them.
  const fingers = useRef(new Map<number, { x: number; y: number }>())
  const pinch = useRef<{ distance: number; scale: number; fx: number; fy: number } | null>(null)
  const controller = useRef<AbortController | null>(null)
  const settleTimer = useRef<number | undefined>(undefined)
  const renewTimer = useRef<number | undefined>(undefined)
  const initialId = useRef(picture.id)
  const paintedPreview = useRef<string | undefined>(undefined)

  const size =
    natural?.drawing === drawing ? natural : picture.width && picture.height ? { width: picture.width, height: picture.height } : undefined
  const fit = size && room ? fitScale(size, room) : undefined
  const zoomed = zoomedIn(state)
  const drawn = state.scale ?? fit
  const canZoom = !!size && !!room && zoomable(size, room)
  // What a wheel listener outside React's render reads.
  const latest = useRef({ state, size, room })
  useLayoutEffect(() => {
    latest.current = { state, size, room }
  })

  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return undefined
    const measure = () => {
      const next = roomOf(element)
      setRoom(prev => (prev && prev.width === next.width && prev.height === next.height ? prev : next))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLasting(
    () => () => {
      controller.current?.abort()
      if (settleTimer.current !== undefined) window.clearTimeout(settleTimer.current)
      if (renewTimer.current !== undefined) window.clearTimeout(renewTimer.current)
    },
    [],
  )
  // A preloaded URL may have been evicted. Only this element can confirm the full picture is ready to replace the thumbnail.
  useLayoutEffect(() => {
    const element = image.current
    if (element?.complete && element.naturalWidth > 0 && element.naturalHeight > 0) {
      markImageLoaded(picture.url)
      setNatural({ drawing, width: element.naturalWidth, height: element.naturalHeight })
    } else setNatural(undefined)
  }, [drawing, picture.url])
  // Prioritize the selected picture. Rapidly skipped pictures never start speculative reads.
  useEffect(() => {
    if (natural?.drawing !== drawing) return
    const next = state.pictures[state.index + 1]
    const prev = state.pictures[state.index - 1]
    if (next) preloadImage(live(next).url)
    if (prev) preloadImage(live(prev).url)
  }, [state.pictures, state.index, live, natural?.drawing, drawing])

  // A new scale keeps the point it was asked about under the pointer or between the fingers; without one, the middle.
  useLayoutEffect(() => {
    const element = stage.current,
      img = image.current
    const at = anchor.current
    anchor.current = null
    if (!element || !img || !zoomed) return
    const box = img.getBoundingClientRect()
    if (at) {
      element.scrollLeft += box.left + at.fx * box.width - at.cx
      element.scrollTop += box.top + at.fy * box.height - at.cy
    } else {
      const view = element.getBoundingClientRect()
      element.scrollLeft += box.left + box.width / 2 - (view.left + view.width / 2)
      element.scrollTop += box.top + box.height / 2 - (view.top + view.height / 2)
    }
  }, [state.scale, state.index, zoomed, size?.width, size?.height])

  /** Remembers which point of the picture is under (cx, cy), for the next scale to keep it there. */
  const anchorAt = (cx: number, cy: number) => {
    const box = image.current?.getBoundingClientRect()
    if (box && box.width > 0 && box.height > 0)
      anchor.current = { fx: (cx - box.left) / box.width, fy: (cy - box.top) / box.height, cx, cy }
  }
  const step = (delta: 1 | -1) => {
    const next = stepViewer(state, delta)
    if (next !== state) onChange(next)
  }
  // A press or a double tap: 100% and back to fit, for a picture larger than the room.
  const zoomAt = (clientX: number, clientY: number) => {
    if (!size || !room) return
    const next = toggleZoom(state, size, room)
    if (next === state) return
    if (!zoomed) anchorAt(clientX, clientY)
    onChange(next)
  }
  // A pinch on a trackpad, or a key: any scale between fit and the limit, around (cx, cy).
  const scaleBy = (factor: number, cx: number, cy: number) => {
    const { state: now, size: measured, room: space } = latest.current
    if (!measured || !space) return
    const from = now.scale ?? fitScale(measured, space)
    const next = zoomTo(now, from * factor, measured, space)
    if (next === now) return
    anchorAt(cx, cy)
    onChange(next)
  }
  const middle = () => {
    const view = stage.current?.getBoundingClientRect()
    return view ? { x: view.left + view.width / 2, y: view.top + view.height / 2 } : { x: 0, y: 0 }
  }
  // A trackpad pinch arrives as a wheel with ctrlKey; it must not zoom the page behind. A plain wheel scrolls.
  const scaleByRef = useRef(scaleBy)
  useLayoutEffect(() => {
    scaleByRef.current = scaleBy
  })
  useEffect(() => {
    const element = stage.current
    if (!element) return undefined
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      scaleByRef.current(Math.exp(-event.deltaY / 100), event.clientX, event.clientY)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])
  const clearSettling = () => {
    if (settleTimer.current !== undefined) {
      window.clearTimeout(settleTimer.current)
      settleTimer.current = undefined
    }
    if (image.current) delete image.current.dataset.settling
  }
  const settle = () => {
    const element = image.current
    if (!element) return
    clearSettling()
    element.dataset.settling = ''
    element.style.removeProperty('transform')
    element.style.removeProperty('opacity')
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = undefined
      delete element.dataset.settling
    }, MOTION.micro)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    clearSettling()
    const touch = event.pointerType !== 'mouse'
    lastTouch.current = touch
    dragged.current = false
    if (touch) {
      fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // The gesture still works while the finger stays over the stage.
      }
      // A second finger: the swipe or pan ends and a pinch begins, around the point between the two.
      if (fingers.current.size === 2) {
        const [a, b] = [...fingers.current.values()] as [{ x: number; y: number }, { x: number; y: number }]
        const box = image.current?.getBoundingClientRect()
        gesture.current = null
        lastTap.current = null
        image.current?.style.removeProperty('transform')
        image.current?.style.removeProperty('opacity')
        if (box && box.width > 0 && box.height > 0 && drawn !== undefined)
          pinch.current = {
            distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
            scale: drawn,
            fx: ((a.x + b.x) / 2 - box.left) / box.width,
            fy: ((a.y + b.y) / 2 - box.top) / box.height,
          }
        return
      }
      if (fingers.current.size > 2) return
    }
    pressedImage.current = event.target === image.current
    const element = stage.current!
    gesture.current = {
      id: event.pointerId,
      touch,
      onImage: event.target === image.current,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      left: element.scrollLeft,
      top: element.scrollTop,
      moved: false,
    }
    // A mouse drags the zoomed picture; a finger swipes at fit and pans when zoomed (captured above).
    if (zoomed && !touch) {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // The gesture still works while the pointer stays over the stage.
      }
    }
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (fingers.current.has(event.pointerId)) fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const pinching = pinch.current
    if (pinching && fingers.current.size >= 2) {
      const [a, b] = [...fingers.current.values()] as [{ x: number; y: number }, { x: number; y: number }]
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      const { state: now, size: measured, room: space } = latest.current
      if (!measured || !space) return
      const next = zoomTo(now, (pinching.scale * Math.hypot(a.x - b.x, a.y - b.y)) / pinching.distance, measured, space)
      const at = { fx: pinching.fx, fy: pinching.fy, cx: mid.x, cy: mid.y }
      if (next !== now) {
        anchor.current = at
        onChange(next)
      } else if (zoomedIn(now) && stage.current && image.current) {
        // The same scale (at a limit): the fingers still move the picture with them.
        const box = image.current.getBoundingClientRect()
        stage.current.scrollLeft += box.left + at.fx * box.width - at.cx
        stage.current.scrollTop += box.top + at.fy * box.height - at.cy
      }
      return
    }
    const current = gesture.current
    if (!current || current.id !== event.pointerId) return
    const dx = event.clientX - current.x,
      dy = event.clientY - current.y
    if (!current.moved && Math.hypot(dx, dy) > 6) current.moved = true
    if (!current.moved) return
    if (zoomed) {
      stage.current!.scrollTo(current.left - dx, current.top - dy)
    } else if (current.touch && image.current) {
      const across = Math.abs(dx) > Math.abs(dy)
      const down = Math.max(0, dy)
      image.current.style.transform = across ? `translateX(${dx}px)` : `translateY(${down}px)`
      if (across) image.current.style.removeProperty('opacity')
      else image.current.style.opacity = String(Math.max(0.4, 1 - down / 400))
    }
  }
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    fingers.current.delete(event.pointerId)
    if (pinch.current) {
      if (fingers.current.size < 2) {
        pinch.current = null
        // The finger left on the glass carries on as a pan, never as a tap or a swipe.
        const rest = [...fingers.current.entries()][0]
        gesture.current =
          rest && stage.current
            ? {
                id: rest[0],
                touch: true,
                onImage: false,
                x: rest[1].x,
                y: rest[1].y,
                time: event.timeStamp,
                left: stage.current.scrollLeft,
                top: stage.current.scrollTop,
                moved: true,
              }
            : null
      }
      return
    }
    const current = gesture.current
    gesture.current = null
    if (!current || current.id !== event.pointerId) return
    if (!current.touch) {
      dragged.current = current.moved
      return
    }
    if (current.moved) {
      if (zoomed) return
      const outcome = swipeOutcome(event.clientX - current.x, event.clientY - current.y, event.timeStamp - current.time)
      if (outcome === 'close') onClose()
      else if ((outcome === 'next' && state.index < count - 1) || (outcome === 'previous' && state.index > 0)) {
        image.current?.style.removeProperty('transform')
        image.current?.style.removeProperty('opacity')
        step(outcome === 'next' ? 1 : -1)
      } else settle()
      return
    }
    // A tap: twice on the picture toggles 100% (or back to fit from any zoom), once beside it closes.
    if (!current.onImage) {
      onClose()
      return
    }
    const previous = lastTap.current
    if (previous && event.timeStamp - previous.time < 320 && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 32) {
      lastTap.current = null
      zoomAt(event.clientX, event.clientY)
    } else lastTap.current = { time: event.timeStamp, x: event.clientX, y: event.clientY }
  }
  const onPointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    fingers.current.delete(event.pointerId)
    if (fingers.current.size < 2) pinch.current = null
    gesture.current = null
    if (!zoomed) settle()
  }
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    // A touch was handled when it ended; a mouse drag is not a press.
    if (lastTouch.current || dragged.current) {
      dragged.current = false
      return
    }
    const onImage = pressedImage.current || event.target === image.current
    pressedImage.current = false
    if (onImage) zoomAt(event.clientX, event.clientY)
    else if (event.target === event.currentTarget) onClose()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The viewer's keys are its own: nothing behind it (a running turn, a side panel) hears them.
    if (event.key === 'Escape') event.stopPropagation()
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !zoomed && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      event.stopPropagation()
      step(event.key === 'ArrowRight' ? 1 : -1)
    }
    // + and − zoom around the middle of the window, 0 fits the picture again.
    if (!event.altKey && !event.ctrlKey && (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '0')) {
      event.preventDefault()
      event.stopPropagation()
      const at = middle()
      if (event.key === '0') {
        if (zoomed) onChange({ pictures: state.pictures, index: state.index })
      } else scaleBy(event.key === '-' ? 0.8 : 1.25, at.x, at.y)
    }
  }
  const save = async () => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setDownload({ url: picture.url, state: 'running' })
    try {
      await savePicture(api, picture, current.signal)
      if (!current.signal.aborted) setDownload(undefined)
    } catch {
      if (!current.signal.aborted) setDownload({ url: picture.url, state: 'failed' })
    }
  }
  const saving = download?.url === picture.url ? download.state : undefined
  const shown = size && drawn !== undefined ? { width: size.width * drawn, height: size.height * drawn } : undefined
  const showPreview = natural?.drawing !== drawing && failed !== drawing && !!picture.previewUrl && picture.previewUrl !== picture.url
  useEffect(() => {
    if (showPreview) paintedPreview.current = drawing
  }, [showPreview, drawing])
  const initialPicture = picture.id === initialId.current

  return (
    <Modal label={picture.name} variant="dialog" onClose={() => onClose()} className="picture-viewer">
      {/* Clicks and keys stop here: the turn behind the viewer must not take them as its own. */}
      <div className="picture-viewer-frame" onClick={event => event.stopPropagation()} onKeyDown={onKeyDown}>
        <div
          ref={stage}
          className="picture-viewer-stage"
          tabIndex={-1}
          data-autofocus=""
          data-steps={count > 1 ? '' : undefined}
          data-zoom={zoomed ? 'actual' : canZoom ? 'fit' : undefined}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onClick={onClick}>
          {showPreview && (
            <img
              className="picture-viewer-preview"
              data-entering={initialPicture ? '' : undefined}
              src={picture.previewUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              style={shown ? { width: shown.width, height: shown.height } : undefined}
            />
          )}
          {failed === drawing && (
            <span className="media-preview-error" role="alert">
              {COPY.unavailable}
            </span>
          )}
          <img
            key={drawing}
            hidden={failed === drawing}
            ref={image}
            className="picture-viewer-image"
            data-entering={initialPicture && !showPreview && paintedPreview.current !== drawing ? '' : undefined}
            data-pending-preview={showPreview ? '' : undefined}
            src={picture.url}
            alt={picture.name}
            draggable={false}
            fetchPriority="high"
            decoding={showPreview ? 'async' : 'sync'}
            style={shown ? { width: shown.width, height: shown.height } : undefined}
            onError={() => {
              unmarkImageLoaded(picture.url)
              invalidateMediaUrl(picture.url)
              if (renewed?.id === picture.id || !picture.renew) {
                setFailed(drawing)
                return
              }
              picture.renew()
              setRenewed({ id: picture.id, url: picture.url, again: false })
              if (renewTimer.current !== undefined) window.clearTimeout(renewTimer.current)
              renewTimer.current = window.setTimeout(() => {
                renewTimer.current = undefined
                setRenewed(current => (current?.id === picture.id ? { ...current, again: true } : current))
              }, 1500)
            }}
            onLoad={event => {
              const { naturalWidth, naturalHeight } = event.currentTarget
              if (naturalWidth > 0 && naturalHeight > 0) {
                markImageLoaded(picture.url)
                setNatural({ drawing, width: naturalWidth, height: naturalHeight })
              }
            }}
          />
        </div>
        <div className="picture-viewer-actions">
          {picture.openInFiles && (
            <IconButton label={COPY.openInFiles} icon={FolderOpenGlyph} size="md" onClick={() => onClose(picture.openInFiles)} />
          )}
          {picture.download && (
            <IconButton
              label={COPY.download}
              icon={DownloadGlyph}
              size="md"
              busy={saving === 'running'}
              {...(saving === 'failed' ? { tooltip: COPY.downloadFailed } : {})}
              onClick={() => void save()}
            />
          )}
          <IconButton label={COPY.close} icon={CloseGlyph} size="md" data-layer-close="" onClick={() => onClose()} />
        </div>
        {count > 1 && (
          <div className="picture-viewer-steps">
            <IconButton label={COPY.previous} icon={ChevronLeftGlyph} size="sm" disabled={state.index === 0} onClick={() => step(-1)} />
            <span className="picture-viewer-count" aria-live="polite" aria-atomic="true">
              {state.index + 1} / {count}
            </span>
            <IconButton label={COPY.next} icon={ChevronRightGlyph} size="sm" disabled={state.index === count - 1} onClick={() => step(1)} />
          </div>
        )}
      </div>
      {/* Inside the dialog: everything outside a modal is inert, a menu too. Keyed to the picture drawn, so it follows a
       * redrawn one. */}
      <PictureMenu key={drawing} picture={picture} target={() => image.current} />
    </Modal>
  )
}
