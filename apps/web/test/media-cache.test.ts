import { createElement, Fragment } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentRef, FileMetadata } from '@latch-code/protocol'
import { pageApi as api } from '../src/core/api.ts'
import { createStreamingMarkdown } from '../src/markdown/renderBlocks.tsx'
import { peekDiagramCache, storeDiagramCache, updateDiagramSize } from '../src/preview/diagramCache.ts'
import { mediaBytes, thumbnailUrlFor, trustedMediaUrl } from '../src/preview/fileImages.ts'
import {
  bindMediaAuthority,
  clearPlainFileMedia,
  forgetSessionMedia,
  isImageLoaded,
  markImageLoaded,
  peekAttachmentMedia,
  peekFileMedia,
  peekVideoFrame,
  preloadImage,
  rememberVideoFrame,
  resetMediaCaches,
  resolveAttachmentMedia,
  resolveFileMediaCached,
} from '../src/preview/mediaCache.ts'
import { extractMediaReferences } from '../src/preview/prewarmMedia.ts'

const HERE = 'https://mac.example/link/'
const HANDLE_A = 'A'.repeat(22)
const HANDLE_B = 'B'.repeat(22)
const ETAG_A = `"${'a'.repeat(32)}"`
const ETAG_B = `"${'b'.repeat(32)}"`

function imageMeta(overrides: Partial<FileMetadata> = {}): FileMetadata {
  return {
    handle: HANDLE_A,
    name: 'chart.png',
    root: 'primary',
    path: 'out/chart.png',
    ext: 'png',
    kind: 'image',
    mime: 'image/png',
    size: 512 * 1024,
    mtime: 1,
    etag: ETAG_A,
    limit: 10 * 1024 * 1024,
    secret: false,
    width: 1920,
    height: 1080,
    actions: { preview: true, download: true, reveal: false, quicklook: false, open: false },
    ...overrides,
  }
}

function attachmentRef(id: string, overrides: Partial<AttachmentRef> = {}): AttachmentRef {
  return {
    id,
    kind: 'image',
    name: 'shot.png',
    mime: 'image/png',
    size: 512 * 1024,
    sha256: 'c'.repeat(64),
    width: 1920,
    height: 1080,
    ...overrides,
  }
}

describe('thumbnail URLs and media URL validation', () => {
  it('accepts strict thumbnail query parameters and rejects arbitrary queries', () => {
    const fileUrl = `/link/api/files/${HANDLE_A}?v=${'a'.repeat(32)}`
    const attUrl = `/link/api/attachments/${HANDLE_A}/content`
    expect(trustedMediaUrl(`${fileUrl}&variant=thumb&max=360`, HERE)).toBe(true)
    expect(trustedMediaUrl(`${fileUrl}&variant=thumb&max=960`, HERE)).toBe(true)
    expect(trustedMediaUrl(`${fileUrl}&variant=thumb&max=1600`, HERE)).toBe(true)
    expect(trustedMediaUrl(`${attUrl}?variant=thumb&max=360`, HERE)).toBe(true)
    expect(trustedMediaUrl(`${fileUrl}&variant=thumb&max=500`, HERE)).toBe(false)
    expect(trustedMediaUrl(`${attUrl}?variant=thumb&max=360&extra=1`, HERE)).toBe(false)
    expect(trustedMediaUrl(`${attUrl}?foo=bar`, HERE)).toBe(false)
  })

  it('requests thumbnails only for large non-GIF images within the Host source cap', () => {
    const fileUrl = `/link/api/files/${HANDLE_A}?v=${'a'.repeat(32)}`
    const attUrl = `/link/api/attachments/${HANDLE_A}/content`
    // Large retina screenshot -> thumbnail
    expect(thumbnailUrlFor(fileUrl, { mime: 'image/png', size: 400_000, width: 1920, height: 1080, max: 360 })).toBe(
      `${fileUrl}&variant=thumb&max=360`,
    )
    expect(thumbnailUrlFor(attUrl, { mime: 'image/jpeg', size: 300_000, width: 1600, height: 900, max: 360 })).toBe(
      `${attUrl}?variant=thumb&max=360`,
    )
    // Small 640x400 image -> serve directly (no sips overhead)
    expect(thumbnailUrlFor(attUrl, { mime: 'image/png', size: 30_000, width: 640, height: 400, max: 360 })).toBeUndefined()
    // Animated GIF -> serve directly so animation is preserved
    expect(thumbnailUrlFor(attUrl, { mime: 'image/gif', size: 500_000, width: 1200, height: 800, max: 360 })).toBeUndefined()
    expect(thumbnailUrlFor(fileUrl, { name: 'demo.gif', size: 500_000, width: 1200, height: 800, max: 360 })).toBeUndefined()
    // Source larger than Host's 8 MiB thumbnail limit -> serve directly
    expect(thumbnailUrlFor(attUrl, { mime: 'image/png', size: 9 * 1024 * 1024, width: 4000, height: 3000, max: 360 })).toBeUndefined()
  })

  it('reads original full bytes via mediaBytes even when handed a thumbnail URL', async () => {
    const requested: Array<{ url: string; ifMatch: string | null }> = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      requested.push({ url, ifMatch: headers.get('if-match') })
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    })
    try {
      const bytes = await mediaBytes(api, `/link/api/files/${HANDLE_A}?v=${'a'.repeat(32)}&variant=thumb&max=360`, HERE)
      expect(bytes.byteLength).toBe(3)
      expect(requested).toEqual([{ url: `/link/api/files/${HANDLE_A}`, ifMatch: ETAG_A }])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('authority-bound media cache and micro-batching', () => {
  beforeEach(() => {
    resetMediaCaches()
    bindMediaAuthority('auth-1')
  })
  afterEach(() => {
    resetMediaCaches()
    vi.unstubAllGlobals()
  })

  it('micro-batches concurrent file media resolves into one Host request and serves cache hits synchronously', async () => {
    const calls: Array<{ url: string; paths: string[] }> = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { paths: string[] }
      calls.push({ url, paths: body.paths })
      return new Response(
        JSON.stringify({
          files: body.paths.map(path =>
            path.endsWith('a.png')
              ? { input: path, status: 'ok', file: imageMeta({ handle: HANDLE_A, etag: ETAG_A, path, name: 'a.png' }) }
              : { input: path, status: 'ok', file: imageMeta({ handle: HANDLE_B, etag: ETAG_B, path, name: 'b.png' }) },
          ),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const [first, second, duplicate] = await Promise.all([
      resolveFileMediaCached(api, 'session-1', 'out/a.png', undefined),
      resolveFileMediaCached(api, 'session-1', 'out/b.png', undefined),
      resolveFileMediaCached(api, 'session-1', 'out/a.png', undefined),
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.paths).toEqual(['out/a.png', 'out/b.png'])
    expect(first.url).toBe(`/link/api/files/${HANDLE_A}?v=${'a'.repeat(32)}`)
    expect(second.url).toBe(`/link/api/files/${HANDLE_B}?v=${'b'.repeat(32)}`)
    expect(duplicate).toEqual(first)
    expect(peekFileMedia(api, 'session-1', 'out/a.png')).toEqual(first)

    // Cache hit makes no additional network call.
    const again = await resolveFileMediaCached(api, 'session-1', 'out/a.png', undefined)
    expect(again).toEqual(first)
    expect(calls).toHaveLength(1)

    // Forced renewal bypasses cache and asks the Host directly.
    await resolveFileMediaCached(api, 'session-1', 'out/a.png', undefined, undefined, { force: true })
    expect(calls).toHaveLength(2)
  })

  it('isolates caller aborts within a shared batch', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      await gate
      const body = JSON.parse(String(init?.body)) as { paths: string[] }
      return new Response(
        JSON.stringify({
          files: body.paths.map(path => ({ input: path, status: 'ok', file: imageMeta({ path }) })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const abortA = new AbortController()
    const callerA = resolveFileMediaCached(api, 'session-1', 'out/a.png', undefined, abortA.signal)
    const callerB = resolveFileMediaCached(api, 'session-1', 'out/b.png', undefined)
    abortA.abort()
    release()

    await expect(callerA).rejects.toThrow()
    const resultB = await callerB
    expect(resultB.kind).toBe('image')
  })

  it('batches attachment resolves through POST attachments/resolve and generates thumbUrl for large images', async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      return new Response(
        JSON.stringify({
          files: [
            {
              id: HANDLE_A,
              status: 'ok',
              file: imageMeta({ handle: HANDLE_A, source: 'attachment', attachmentId: HANDLE_A, size: 500_000, width: 1920, height: 1080 }),
            },
            {
              id: HANDLE_B,
              status: 'ok',
              file: imageMeta({ handle: HANDLE_B, source: 'attachment', attachmentId: HANDLE_B, size: 20_000, width: 640, height: 400 }),
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const attA = attachmentRef(HANDLE_A, { size: 500_000, width: 1920, height: 1080 })
    const attB = attachmentRef(HANDLE_B, { size: 20_000, width: 640, height: 400 })
    const [resA, resB] = await Promise.all([
      resolveAttachmentMedia(api, 'session-1', attA, 'image'),
      resolveAttachmentMedia(api, 'session-1', attB, 'image'),
    ])

    expect(calls).toEqual([{ url: '/link/api/attachments/resolve', body: { ids: [HANDLE_A, HANDLE_B] } }])
    expect(resA.url).toBe(`/link/api/attachments/${HANDLE_A}/content`)
    expect(resA.thumbUrl).toBe(`/link/api/attachments/${HANDLE_A}/content?variant=thumb&max=360`)
    expect(resB.url).toBe(`/link/api/attachments/${HANDLE_B}/content`)
    expect(resB.thumbUrl).toBeUndefined()
    expect(peekAttachmentMedia(api, 'session-1', HANDLE_A, attA.sha256)).toEqual(resA)
  })

  it('purges every in-memory cache immediately on authority change, sign-out, or session removal', async () => {
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { paths?: string[] }
      return new Response(
        JSON.stringify({
          files: (body.paths ?? []).map(path =>
            path === 'out/missing.png' ? { input: path, status: 'missing' } : { input: path, status: 'ok', file: imageMeta({ path }) },
          ),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    await resolveFileMediaCached(api, 'session-1', 'out/a.png', undefined)
    await resolveFileMediaCached(api, 'session-1', 'out/missing.png', undefined).catch(() => undefined)
    await resolveFileMediaCached(api, 'session-2', 'out/b.png', undefined)
    markImageLoaded(`/link/api/files/${HANDLE_A}?v=${'a'.repeat(32)}`)
    storeDiagramCache('mermaid', 'light', 'graph TD; A-->B', { svg: '<svg/>' })
    updateDiagramSize('mermaid', 'light', 'graph TD; A-->B', { width: 320, height: 180 })

    expect(peekFileMedia(api, 'session-1', 'out/a.png')).toBeDefined()
    expect(peekFileMedia(api, 'session-1', 'out/missing.png')).toBe('plain')
    expect(peekDiagramCache('mermaid', 'light', 'graph TD; A-->B')?.size).toEqual({ width: 320, height: 180 })

    // Turn settle drops only negative misses for that session.
    clearPlainFileMedia('session-1')
    expect(peekFileMedia(api, 'session-1', 'out/missing.png')).toBeUndefined()
    expect(peekFileMedia(api, 'session-1', 'out/a.png')).toBeDefined()

    // Forgetting session-1 keeps session-2 intact.
    forgetSessionMedia('session-1')
    expect(peekFileMedia(api, 'session-1', 'out/a.png')).toBeUndefined()
    expect(peekFileMedia(api, 'session-2', 'out/b.png')).toBeDefined()

    // Authority change wipes everything including diagrams and loaded image state.
    bindMediaAuthority('auth-2')
    expect(peekFileMedia(api, 'session-2', 'out/b.png')).toBeUndefined()
    expect(isImageLoaded(`/link/api/files/${HANDLE_A}?v=${'a'.repeat(32)}`)).toBe(false)
    expect(peekDiagramCache('mermaid', 'light', 'graph TD; A-->B')).toBeUndefined()
  })

  it('keeps what a video tile drew only for media a session holds, and drops it with that session or authority', async () => {
    // One attachment at a time is resolved by its own address.
    vi.stubGlobal('fetch', async (url: string) => {
      const id = /attachments\/([^/]+)\/resolve$/u.exec(url)![1]!
      const file = imageMeta({
        handle: id,
        source: 'attachment',
        attachmentId: id,
        name: 'clip.webm',
        ext: 'webm',
        kind: 'video',
        mime: 'video/webm',
      })
      return new Response(JSON.stringify({ file }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const clip = (id: string) => attachmentRef(id, { name: 'clip.webm', mime: 'video/webm' })
    const one = await resolveAttachmentMedia(api, 'session-1', clip(HANDLE_A), 'video')
    const two = await resolveAttachmentMedia(api, 'session-2', clip(HANDLE_B), 'video')
    const drawn = { duration: 12.5, videoWidth: 0, videoHeight: 0 } as HTMLVideoElement
    const stray = `/link/api/attachments/${'C'.repeat(22)}/content`
    for (const url of [one.url, two.url, stray]) rememberVideoFrame(url, drawn)
    expect(peekVideoFrame(one.url)).toEqual({ sessionId: 'session-1', duration: 12.5 })
    // A URL no cache holds for a session has nothing to go with, so nothing of it is kept.
    expect(peekVideoFrame(stray)).toBeUndefined()

    forgetSessionMedia('session-1')
    expect(peekVideoFrame(one.url)).toBeUndefined()
    expect(peekVideoFrame(two.url)?.duration).toBe(12.5)
    bindMediaAuthority('auth-2')
    expect(peekVideoFrame(two.url)).toBeUndefined()
  })

  it('retries a single missing image once and keeps editor previews out of the published message cache', async () => {
    const ref = attachmentRef(HANDLE_A)
    const original = imageMeta({ source: 'attachment', attachmentId: ref.id })
    const read = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: 'attachment-missing' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ file: original }))
      .mockResolvedValueOnce(Response.json({ file: { ...original, handle: HANDLE_B } }))
    vi.stubGlobal('fetch', read)
    const queued = await resolveAttachmentMedia(api, 'session-1', ref, 'image', undefined, { queued: true })
    expect(queued.url).toContain(HANDLE_A)
    expect(peekAttachmentMedia(api, 'session-1', ref.id, ref.sha256)).toBeUndefined()
    const sent = await resolveAttachmentMedia(api, 'session-1', ref, 'image')
    expect(sent.url).toContain(HANDLE_B)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('does not retry an explicit denial or an image miss after the editor is closed', async () => {
    const ref = attachmentRef(HANDLE_A)
    const controller = new AbortController()
    const read = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: 'scope-required' }, { status: 403 }))
      .mockImplementationOnce(() => {
        controller.abort()
        return Response.json({ error: 'attachment-missing' }, { status: 404 })
      })
    vi.stubGlobal('fetch', read)
    await expect(resolveAttachmentMedia(api, 'session-1', ref, 'image')).rejects.toMatchObject({ status: 403 })
    await expect(resolveAttachmentMedia(api, 'session-1', ref, 'image', controller.signal, { queued: true })).rejects.toMatchObject({
      name: 'AbortError',
    })
    await new Promise<void>(resolve => setTimeout(resolve, 300))
    expect(read).toHaveBeenCalledTimes(2)
  })
})

describe('session media pre-warming and streaming block settlement', () => {
  it('extracts local media paths while ignoring remote URLs, non-media links, and fenced code blocks', () => {
    const markdown = [
      'Here are the results:',
      '![chart](out/chart.png)',
      'Video: [demo](out/clip.webm) and doc [readme](README.md)',
      'External: ![web](https://example.com/pic.png)',
      '```markdown',
      '![ignored](out/inside-code.png)',
      '```',
      'Audio: [voice](audio/note.mp3)',
    ].join('\n')
    expect(extractMediaReferences(markdown)).toEqual(['out/chart.png', 'out/clip.webm', 'audio/note.mp3'])
  })

  it('marks earlier streaming blocks as settled without re-parsing them when a following block starts', () => {
    const parse = vi.fn((text: string) => createElement('p', null, text))
    const wrapped: Array<{ source: string; settled: boolean }> = []
    const render = createStreamingMarkdown(parse, (source, child, index, settled) => {
      if (source) wrapped.push({ source, settled })
      return createElement(Fragment, { key: index }, child)
    })

    void render('![a](out/a.png)', true)
    expect(wrapped).toEqual([{ source: '![a](out/a.png)', settled: false }])

    wrapped.length = 0
    parse.mockClear()
    void render('![a](out/a.png)\n\nNext paragraph', true)
    // First block is now settled and re-wrapped without re-parsing; only the new tail is parsed.
    expect(parse.mock.calls.map(call => call[0])).toEqual(['![a](out/a.png)\n\n', 'Next paragraph'])
    expect(wrapped).toEqual([
      { source: '![a](out/a.png)\n\n', settled: true },
      { source: 'Next paragraph', settled: false },
    ])
  })

  it('deduplicates image preloads, awaits off-thread decode, bounds concurrency, and drops stale authority preloads', async () => {
    interface FakeImg {
      src: string
      decoding: string
      onload: (() => void) | null
      onerror: (() => void) | null
      decode: () => Promise<void>
      resolveDecode: () => void
      removeAttribute: (name: string) => void
    }
    const created: FakeImg[] = []
    class MockImage implements FakeImg {
      src = ''
      decoding = 'auto'
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      resolveDecode!: () => void
      private decoded = new Promise<void>(resolve => {
        this.resolveDecode = resolve
      })
      constructor() {
        created.push(this)
      }
      decode(): Promise<void> {
        return this.decoded
      }
      removeAttribute(name: string): void {
        if (name === 'src') this.src = ''
      }
    }
    vi.stubGlobal('Image', MockImage)
    try {
      resetMediaCaches()
      bindMediaAuthority('auth-a')
      const u1 = `/link/api/files/${HANDLE_A}?v=${'1'.repeat(32)}`
      const u2 = `/link/api/files/${HANDLE_A}?v=${'2'.repeat(32)}`
      const u3 = `/link/api/files/${HANDLE_A}?v=${'3'.repeat(32)}`

      // Duplicate preload requests for the same URL reuse one in-flight Image.
      preloadImage(u1)
      preloadImage(u1)
      expect(created).toHaveLength(1)

      // Exceeding the 2-slot preload cap cancels the oldest in-flight preload.
      preloadImage(u2)
      preloadImage(u3)
      expect(created).toHaveLength(3)
      expect(created[0]!.src).toBe('')

      // Marks loaded only after decode() settles.
      created[1]!.onload?.()
      expect(isImageLoaded(u2)).toBe(false)
      created[1]!.resolveDecode()
      await Promise.resolve()
      expect(isImageLoaded(u2)).toBe(true)

      // Authority switch cancels in-flight u3 and ignores its decode completion.
      bindMediaAuthority('auth-b')
      expect(created[2]!.src).toBe('')
      created[2]!.resolveDecode()
      await Promise.resolve()
      expect(isImageLoaded(u3)).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      resetMediaCaches()
    }
  })
})
