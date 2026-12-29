import { crc32, deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { GITHUB_AVATAR_MAX_BYTES, GitHubAvatarCache, sniffAvatarMime } from '../src/github-avatars.ts'

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const kind = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([kind, data])) >>> 0, 0)
  return Buffer.concat([length, kind, data, crc])
}

function makePng(width: number, height: number, rgb: readonly [number, number, number] = [48, 128, 224]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    for (let x = 0; x < width; x++) {
      const at = y * stride + 1 + x * 3
      raw[at] = rgb[0]
      raw[at + 1] = rgb[1]
      raw[at + 2] = rgb[2]
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

/** Minimal valid JPEG header containing SOF0 dimensions (`width x height`). */
function makeJpegHeader(width: number, height: number): Buffer {
  const buf = Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01, // components
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ])
  return buf
}

describe('GitHubAvatarCache', () => {
  it('sniffs PNG, JPEG, WebP and GIF strictly from magic bytes and rejects non-raster content', () => {
    expect(sniffAvatarMime(makePng(16, 16))).toBe('image/png')
    expect(sniffAvatarMime(makeJpegHeader(64, 64))).toBe('image/jpeg')
    expect(sniffAvatarMime(Buffer.from('GIF89a\x10\x00\x10\x00\x00\x00\x00', 'latin1'))).toBe('image/gif')
    expect(sniffAvatarMime(Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8L', 'latin1'))).toBe('image/webp')
    expect(sniffAvatarMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeUndefined()
    expect(sniffAvatarMime(Buffer.from('<html>not an image</html>'))).toBeUndefined()
  })

  it('warms admitted github.com logins, obeys scope visibility, awaits in-flight warm, and never fetches on read', async () => {
    const png = makePng(32, 32)
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const fetcher = vi.fn(async (url: string) => {
      expect(url).toBe('https://avatars.githubusercontent.com/Nirvana-Jie?s=64')
      await gate
      // Intentionally report a wrong content-type; the cache must trust magic bytes only.
      return new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'text/html' } })
    })
    let now = 1_000_000
    const cache = new GitHubAvatarCache(fetcher, () => now)
    try {
      // Unadmitted login returns undefined and triggers zero outbound requests.
      expect(await cache.read('Nirvana-Jie', 'all', new AbortController().signal)).toBeUndefined()
      expect(fetcher).not.toHaveBeenCalled()

      // Non-github.com hosts are ignored.
      cache.warm('Nirvana-Jie', 'all', 'ghe.example.test')
      expect(fetcher).not.toHaveBeenCalled()

      // Admit under `all` scope and warm.
      cache.warm('Nirvana-Jie', 'all')
      expect(fetcher).toHaveBeenCalledTimes(1)

      // A `files` caller must not observe an `all`-only admitted login.
      expect(cache.visibleTo('nirvana-jie', 'files')).toBe(false)
      expect(await cache.read('nirvana-jie', 'files', new AbortController().signal)).toBeUndefined()

      // An `all` caller awaits the in-flight warm without starting a second fetch.
      const pendingRead = cache.read('nirvana-jie', 'all', new AbortController().signal)
      release()
      const avatar = await pendingRead
      expect(avatar?.mime).toBe('image/png')
      expect(avatar?.bytes.equals(png)).toBe(true)
      expect(avatar?.etag).toMatch(/^"[a-f0-9]{32}"$/u)
      expect(fetcher).toHaveBeenCalledTimes(1)

      // Subsequent reads hit memory with zero additional outbound fetches.
      const cached = await cache.read('NIRVANA-JIE', 'all', new AbortController().signal)
      expect(cached?.etag).toBe(avatar?.etag)
      expect(fetcher).toHaveBeenCalledTimes(1)

      // Upgrading admission to `files` makes the cached avatar visible to `files` devices without re-fetching.
      cache.warm('Nirvana-Jie', 'files')
      expect(cache.visibleTo('Nirvana-Jie', 'files')).toBe(true)
      expect((await cache.read('Nirvana-Jie', 'files', new AbortController().signal))?.etag).toBe(avatar?.etag)
      expect(fetcher).toHaveBeenCalledTimes(1)

      // Past TTL, `read()` returns undefined and still never initiates an outbound fetch.
      now += 7 * 60 * 60_000
      expect(await cache.read('Nirvana-Jie', 'all', new AbortController().signal)).toBeUndefined()
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally {
      cache.close()
    }
  })

  it('follows redirects only within avatars*.githubusercontent.com and rejects unsafe hosts, SVG, oversized bodies, or huge dimensions', async () => {
    const jpeg = makeJpegHeader(64, 64)
    const fetcher = vi.fn(async (url: string) => {
      if (url === 'https://avatars.githubusercontent.com/redirect-ok?s=64') {
        return new Response(null, { status: 302, headers: { location: 'https://avatars0.githubusercontent.com/u/42?s=64&v=4' } })
      }
      if (url === 'https://avatars0.githubusercontent.com/u/42?s=64&v=4') {
        return new Response(new Uint8Array(jpeg), { status: 200, headers: { 'content-type': 'image/jpeg' } })
      }
      if (url === 'https://avatars.githubusercontent.com/redirect-evil?s=64') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/avatar.png' } })
      }
      if (url === 'https://avatars.githubusercontent.com/redirect-raw?s=64') {
        return new Response(null, { status: 302, headers: { location: 'https://raw.githubusercontent.com/a/b/main/x.png' } })
      }
      if (url === 'https://avatars.githubusercontent.com/svg-user?s=64') {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
      }
      if (url === 'https://avatars.githubusercontent.com/huge-body?s=64') {
        return new Response(new Uint8Array(GITHUB_AVATAR_MAX_BYTES + 1), { status: 200 })
      }
      if (url === 'https://avatars.githubusercontent.com/huge-dims?s=64') {
        return new Response(new Uint8Array(makeJpegHeader(4096, 4096)), { status: 200 })
      }
      return new Response(null, { status: 404 })
    })
    const cache = new GitHubAvatarCache(fetcher)
    try {
      for (const name of ['redirect-ok', 'redirect-evil', 'redirect-raw', 'svg-user', 'huge-body', 'huge-dims']) {
        cache.warm(name, 'all')
      }
      const ok = await cache.read('redirect-ok', 'all', new AbortController().signal)
      expect(ok?.mime).toBe('image/jpeg')
      expect(await cache.read('redirect-evil', 'all', new AbortController().signal)).toBeUndefined()
      expect(await cache.read('redirect-raw', 'all', new AbortController().signal)).toBeUndefined()
      expect(await cache.read('svg-user', 'all', new AbortController().signal)).toBeUndefined()
      expect(await cache.read('huge-body', 'all', new AbortController().signal)).toBeUndefined()
      expect(await cache.read('huge-dims', 'all', new AbortController().signal)).toBeUndefined()
      expect(fetcher.mock.calls.some(([url]) => url.includes('evil.example') || url.includes('raw.githubusercontent.com'))).toBe(false)
    } finally {
      cache.close()
    }
  })

  it('aborts in-flight fetches on close and clears cached entries', async () => {
    let aborted = false
    const fetcher = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        }),
    )
    const cache = new GitHubAvatarCache(fetcher)
    cache.warm('octocat', 'all')
    const reading = cache.read('octocat', 'all', new AbortController().signal)
    cache.close()
    expect(await reading).toBeUndefined()
    expect(aborted).toBe(true)
  })

  it('bounds memory via LRU eviction and caps concurrent outbound fetches under burst warming', async () => {
    const png = makePng(16, 16)
    let active = 0
    let maxActive = 0
    const fetcher = vi.fn(async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      return new Response(new Uint8Array(png), { status: 200 })
    })
    const cache = new GitHubAvatarCache(fetcher)
    try {
      // Burst-warm 140 logins (> 128 LRU cap); queue stays bounded and concurrency never exceeds 2.
      for (let i = 0; i < 40; i++) cache.warm(`user-${i}`, 'all')
      const settled = await Promise.all(Array.from({ length: 40 }, (_, i) => cache.read(`user-${i}`, 'all', new AbortController().signal)))
      expect(settled.filter(Boolean)).toHaveLength(40)
      expect(maxActive).toBeLessThanOrEqual(2)
      expect(fetcher).toHaveBeenCalledTimes(40)

      // Fill past the 128-entry LRU cap so the oldest login (`user-0`) is evicted.
      for (let i = 40; i < 140; i++) {
        cache.warm(`user-${i}`, 'all')
        await cache.read(`user-${i}`, 'all', new AbortController().signal)
      }
      expect(cache.visibleTo('user-0', 'all')).toBe(false)
      expect(cache.visibleTo('user-139', 'all')).toBe(true)
    } finally {
      cache.close()
    }
  })
})
