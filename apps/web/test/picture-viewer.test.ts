// @vitest-environment happy-dom
import { act, createElement, Fragment, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageApi as api } from '../src/core/api.ts'
import { InlineMedia } from '../src/components/InlineMedia.tsx'
import { PictureGroup, usePictureViewer } from '../src/components/PictureViewer.tsx'
import { markImageLoaded, unmarkImageLoaded } from '../src/preview/mediaCache.ts'
import {
  fitScale,
  inReadingOrder,
  openViewer,
  returnTarget,
  stepViewer,
  swipeOutcome,
  toggleZoom,
  VIEWER_MAX_SCALE,
  zoomable,
  zoomTo,
  type ViewerPicture,
} from '../src/components/pictureViewer.ts'
import { mediaBytes } from '../src/preview/fileImages.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HANDLE = 'A'.repeat(22)
const url = (n: number) => `/link/api/files/${String(n).repeat(22).slice(0, 22)}?v=${'a'.repeat(32)}`

function picture(id: string, element: HTMLElement | null, overrides: Partial<ViewerPicture> = {}): ViewerPicture {
  return { id, url: `/link/api/files/${id.padEnd(22, 'x')}`, name: id, download: false, element: () => element, ...overrides }
}

describe('the picture viewer’s state', () => {
  it('orders a turn’s pictures as they stand on the page, whatever order they registered in', () => {
    const list = document.createElement('div')
    const [a, b, c] = [0, 1, 2].map(() => list.appendChild(document.createElement('button')))
    const ordered = inReadingOrder([picture('c', c!), picture('a', a!), picture('gone', null), picture('b', b!)])
    expect(ordered.map(item => item.id)).toEqual(['a', 'b', 'c', 'gone'])
  })

  it('opens on the pressed picture, and the same file drawn twice is one stop', () => {
    const same = { url: url(1) }
    const pictures = [picture('link', null, same), picture('markdown', null, same), picture('other', null, { url: url(2) })]
    const state = openViewer(pictures, 'markdown')!
    expect(state.pictures.map(item => item.id)).toEqual(['markdown', 'other'])
    expect(state.index).toBe(0)
    expect(state.scale).toBeUndefined()
    expect(openViewer(pictures, 'missing')).toBeUndefined()
  })

  it('steps forward and back, stays at either end, and shows each new picture fitted', () => {
    const state = { ...openViewer([picture('a', null), picture('b', null), picture('c', null)], 'a')!, scale: 2.5 }
    const second = stepViewer(state, 1)
    expect([second.index, second.scale]).toEqual([1, undefined])
    expect(stepViewer(stepViewer(second, 1), 1).index).toBe(2)
    expect(stepViewer(state, -1)).toBe(state)
  })

  it('fits without cropping and never past the natural size, and zooms only what is larger than the room', () => {
    const room = { width: 1000, height: 600 }
    expect(fitScale({ width: 2000, height: 1000 }, room)).toBe(0.5)
    expect(fitScale({ width: 800, height: 1200 }, room)).toBe(0.5)
    expect(fitScale({ width: 400, height: 300 }, room)).toBe(1)
    expect(zoomable({ width: 400, height: 300 }, room)).toBe(false)
    const state = openViewer([picture('a', null)], 'a')!
    expect(toggleZoom(state, { width: 400, height: 300 }, room)).toBe(state)
    const zoomed = toggleZoom(state, { width: 2000, height: 1000 }, room)
    expect(zoomed.scale).toBe(1)
    // Back to fit even when the room grew meanwhile.
    expect(toggleZoom(zoomed, { width: 400, height: 300 }, room).scale).toBeUndefined()
  })

  it('zooms continuously from fit to four times the picture, a small one too, and fits again at or below fit', () => {
    const room = { width: 1000, height: 600 },
      large = { width: 2000, height: 1000 },
      small = { width: 400, height: 300 }
    const state = openViewer([picture('a', null)], 'a')!
    // A pinch between fit (0.5) and the limit.
    expect(zoomTo(state, 0.75, large, room).scale).toBe(0.75)
    expect(zoomTo(state, 9, large, room).scale).toBe(VIEWER_MAX_SCALE)
    // At or below fit it is fitted, with no scale left over; the same state when nothing changes.
    expect(zoomTo({ ...state, scale: 2 }, 0.4, large, room).scale).toBeUndefined()
    expect(zoomTo(state, 0.5, large, room)).toBe(state)
    // A picture smaller than the room, which a press does not zoom, still pinches past its own size.
    expect(toggleZoom(state, small, room)).toBe(state)
    expect(zoomTo(state, 2.5, small, room).scale).toBe(2.5)
    expect(zoomTo(state, Number.NaN, small, room)).toBe(state)
  })

  it('gives focus back to the picture last shown, else to the one pressed', () => {
    const host = document.body.appendChild(document.createElement('div'))
    const [first, second] = [0, 1].map(() => host.appendChild(document.createElement('button')))
    const state = stepViewer(openViewer([picture('a', first!), picture('b', second!)], 'a')!, 1)
    expect(returnTarget(state, first!)).toBe(second)
    second!.remove()
    expect(returnTarget(state, first!)).toBe(first)
    host.remove()
  })

  it('reads a finished swipe: across steps, down closes, a short drag snaps back', () => {
    expect(swipeOutcome(-120, 10, 300)).toBe('next')
    expect(swipeOutcome(120, -10, 300)).toBe('previous')
    expect(swipeOutcome(-30, 0, 40)).toBe('next')
    expect(swipeOutcome(10, 140, 400)).toBe('close')
    expect(swipeOutcome(0, -140, 400)).toBe('none')
    expect(swipeOutcome(20, 30, 600)).toBe('none')
  })

  it('downloads only through the authorized handle it draws from', async () => {
    const asked: Array<[string, string | null]> = []
    vi.stubGlobal('fetch', async (target: string, init?: RequestInit) => {
      asked.push([target, new Headers(init?.headers).get('if-match')])
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    })
    try {
      const here = 'https://latch.test/link/'
      expect((await mediaBytes(api, `/link/api/files/${HANDLE}?v=${'b'.repeat(32)}`, here)).byteLength).toBe(3)
      await mediaBytes(api, `/link/api/attachments/${HANDLE}/content`, here)
      await expect(mediaBytes(api, 'https://evil.test/x.png', here)).rejects.toThrow()
      expect(asked).toEqual([
        [`/link/api/files/${HANDLE}`, `"${'b'.repeat(32)}"`],
        [`/link/api/attachments/${HANDLE}/content`, null],
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('pictures in a message', () => {
  let root: Root | undefined
  let host: HTMLElement | undefined
  afterEach(() => {
    act(() => root?.unmount())
    host?.remove()
    root = undefined
  })

  function mount(openInFiles: () => void) {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const media = (n: number, label: string) =>
      createElement(InlineMedia, {
        key: label,
        media: { kind: 'image', url: url(n), width: 960, height: 600, name: `${label}.png`, download: true },
        label,
        openInFiles,
      })
    act(() => root!.render(createElement(PictureGroup, null, createElement(Fragment, null, media(1, '销量图'), media(2, '趋势图')))))
    return [...host.querySelectorAll<HTMLButtonElement>('button.inline-media-open')]
  }
  const viewer = () => document.querySelector<HTMLDialogElement>('dialog.picture-viewer')

  it('keeps the attachment thumbnail until the open viewer has its own full image, even after a previous load', () => {
    const source = url(8)
    const previewUrl = source + '&variant=thumb&max=360'
    function Attachment() {
      const ref = useRef<HTMLButtonElement>(null)
      const picture = usePictureViewer({ url: source, previewUrl, name: '截图', download: true, element: () => ref.current })
      return createElement(Fragment, null, createElement('button', { ref, onClick: picture.open }, '截图'), picture.viewer)
    }
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    markImageLoaded(source)
    try {
      act(() => root!.render(createElement(Attachment)))
      const trigger = host.querySelector('button')!
      for (let open = 0; open < 2; open++) {
        act(() => trigger.click())
        const dialog = viewer()!
        expect(dialog.querySelector('.picture-viewer-preview')?.getAttribute('src')).toBe(previewUrl)
        const image = dialog.querySelector<HTMLImageElement>('.picture-viewer-image')!
        Object.defineProperties(image, { naturalWidth: { value: 1200 }, naturalHeight: { value: 800 } })
        act(() => image.dispatchEvent(new Event('load')))
        expect(dialog.querySelector('.picture-viewer-preview')).toBeNull()
        act(() => dialog.querySelector<HTMLButtonElement>('[data-layer-close]')!.click())
        expect(document.activeElement).toBe(trigger)
      }
    } finally {
      unmarkImageLoaded(source)
    }
  })

  it('gives a visible picture a load slot before six offscreen pictures with resolved handles', () => {
    let enter!: (target: Element) => void
    vi.stubGlobal(
      'IntersectionObserver',
      class extends IntersectionObserver {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(callback, options)
          enter = target => callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this)
        }
      },
    )
    try {
      host = document.body.appendChild(document.createElement('div'))
      root = createRoot(host)
      act(() =>
        root!.render(
          Array.from({ length: 7 }, (_, index) =>
            createElement(InlineMedia, {
              key: index,
              media: { kind: 'image', url: url(index), width: 100, height: 100 },
              label: String(index),
            }),
          ),
        ),
      )
      const images = [...host.querySelectorAll('img')]
      expect(images).toHaveLength(7)
      expect(images.filter(image => image.hasAttribute('src'))).toHaveLength(0)
      act(() => enter(images[6]!))
      expect(images.filter(image => image.hasAttribute('src'))).toEqual([images[6]])
      expect(images[6]!.getAttribute('loading')).toBe('eager')
      act(() => images.slice(0, 6).forEach(enter))
      expect(images.filter(image => image.hasAttribute('src'))).toHaveLength(6)
      act(() => images[6]!.dispatchEvent(new Event('load')))
      expect(images.filter(image => image.hasAttribute('src'))).toHaveLength(7)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows it large over the page instead of opening the file pane, steps, and gives focus back on close', () => {
    const openInFiles = vi.fn()
    const [first, second] = mount(openInFiles)
    expect(first!.getAttribute('aria-label')).toBe('预览图片：销量图')
    first!.focus()
    act(() => first!.click())
    expect(openInFiles).not.toHaveBeenCalled()
    const dialog = viewer()!
    expect(dialog.getAttribute('aria-label')).toBe('销量图')
    expect(dialog.querySelector('img')!.getAttribute('src')).toBe(url(1))
    expect(dialog.querySelector('.picture-viewer-count')!.textContent).toBe('1 / 2')
    expect(dialog.contains(document.activeElement)).toBe(true)
    // ← → step through the turn's pictures.
    act(() => {
      dialog.querySelector('.picture-viewer-stage')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(viewer()!.getAttribute('aria-label')).toBe('趋势图')
    expect(viewer()!.querySelector('.picture-viewer-count')!.textContent).toBe('2 / 2')
    act(() => viewer()!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    expect(viewer()).toBeNull()
    // The picture last shown takes focus back.
    expect(document.activeElement).toBe(second)
  })

  it('opens the file pane only from the viewer’s 在文件中打开, and closes the viewer', () => {
    const openInFiles = vi.fn()
    const [first] = mount(openInFiles)
    act(() => first!.click())
    act(() => viewer()!.querySelector<HTMLButtonElement>('button[aria-label="在文件中打开"]')!.click())
    expect(openInFiles).toHaveBeenCalledTimes(1)
    expect(viewer()).toBeNull()
  })

  it('restores full opacity when a vertical touch drag turns horizontal and clears settling on the next press', () => {
    const [first] = mount(() => {})
    act(() => first!.click())
    const stage = viewer()!.querySelector<HTMLDivElement>('.picture-viewer-stage')!
    const image = viewer()!.querySelector<HTMLImageElement>('.picture-viewer-image')!
    const touch = (type: string, x: number, y: number, timeStamp: number) => {
      const event = new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, pointerType: 'touch', clientX: x, clientY: y })
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      stage.dispatchEvent(event)
    }
    act(() => {
      touch('pointerdown', 100, 100, 10)
      touch('pointermove', 102, 130, 30)
    })
    expect(image.style.opacity).not.toBe('')
    act(() => {
      touch('pointermove', 180, 115, 50)
    })
    expect(image.style.opacity).toBe('')
    // Short drag snaps back into settling, and an immediate follow-up press clears data-settling at once.
    act(() => {
      touch('pointermove', 120, 115, 650)
      touch('pointerup', 120, 115, 700)
    })
    expect(image.dataset.settling).toBe('')
    act(() => {
      touch('pointerdown', 100, 100, 710)
    })
    expect(image.dataset.settling).toBeUndefined()
  })
})
