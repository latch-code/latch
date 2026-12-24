import type { IncomingMessage, ServerResponse } from 'node:http'
import { brotliDecompressSync, deflateSync, gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { canCompressPath, chooseEncoding, jsonText } from '../src/http-util.ts'
import type { TaskDetail } from '@latch-code/protocol'
import { deepFreeze } from '@latch-code/core/node-kit'
import { clearThumbnailCache, parseThumbnailRequest, thumbnailOf } from '../src/files/thumbnail.ts'
import { allTaskContent, workTaskContent } from '../src/task-content.ts'
import { taskDetailEntity, transcriptResponseEntity } from '../src/transcript-page.ts'

function fakeReq(header?: string): IncomingMessage {
  return { headers: header === undefined ? {} : { 'accept-encoding': header } } as IncomingMessage
}

function fakeResponse(url: string, acceptEncoding?: string, method = 'GET') {
  let status = 0
  let headers: Record<string, string | number> = {}
  let body: Buffer | string = ''
  const req = {
    url,
    method,
    headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding },
  } as unknown as IncomingMessage
  const res = {
    req,
    writeHead(code: number, hdrs: Record<string, string | number>) {
      status = code
      headers = { ...hdrs }
      return this
    },
    end(chunk?: Buffer | string) {
      body = chunk ?? ''
      return this
    },
  } as unknown as ServerResponse
  return {
    res,
    result: () => ({ status, headers, body }),
  }
}

/** Builds a minimal valid RGB PNG of arbitrary width × height without external tools. */
function makePng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const typeBuf = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([len, typeBuf, data, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const base = y * rowSize
    raw[base] = 0
    for (let x = 0; x < width; x++) {
      raw[base + 1 + x * 3] = (x * 7 + y * 3) & 0xff
      raw[base + 2 + x * 3] = (x * 11 + y * 5) & 0xff
      raw[base + 3 + x * 3] = (x * 13 + y * 17) & 0xff
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('HTTP response compression invariants', () => {
  it('negotiates br over gzip and respects q=0 exclusions', () => {
    expect(chooseEncoding(fakeReq(undefined))).toBeUndefined()
    expect(chooseEncoding(fakeReq('identity'))).toBeUndefined()
    expect(chooseEncoding(fakeReq('gzip, deflate'))).toBe('gzip')
    expect(chooseEncoding(fakeReq('gzip, br'))).toBe('br')
    expect(chooseEncoding(fakeReq('br;q=0, gzip;q=1'))).toBe('gzip')
    expect(chooseEncoding(fakeReq('br;q=0, gzip;q=0'))).toBeUndefined()
  })

  it('excludes auth, pairing, credential, provider and MCP routes from compression (BREACH hygiene)', () => {
    const excluded = [
      '/link/api/enrollments',
      '/link/api/enrollments/abc',
      '/link/api/enrollment-info',
      '/link/api/credentials',
      '/link/api/native/pair',
      '/link/api/native/hello',
      '/link/api/devices',
      '/link/api/devices/dev-1',
      '/link/api/providers',
      '/link/api/providers/p1',
      '/link/api/mcp',
      '/link/api/mcp/servers',
    ]
    const big = JSON.stringify({ secret: 'latch-secret-padding-'.repeat(200) })
    for (const path of excluded) {
      expect(canCompressPath(path)).toBe(false)
      const { res, result } = fakeResponse(path, 'br, gzip')
      const written = jsonText(res, big, 200)
      const out = result()
      expect(out.headers['content-encoding']).toBeUndefined()
      expect(out.body).toBe(big)
      expect(written).toBe(Buffer.byteLength(big, 'utf8'))
    }
    expect(canCompressPath('/link/api/snapshot')).toBe(true)
    expect(canCompressPath('/link/api/tasks/t1?transcript=1')).toBe(true)
    expect(canCompressPath('/link/api/tasks/t1/changes')).toBe(true)
  })

  it('property: compresses eligible >=1KiB JSON payloads losslessly for br and gzip while leaving <1KiB uncompressed', async () => {
    let seed = 0x12345678
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    const words = ['session', 'assistant', 'streaming', '工具调用', '代码改动', 'markdown', '```ts\nconst x = 1\n```', 'relay']

    const small = JSON.stringify({ ok: true, id: 's1' })
    const smallRes = fakeResponse('/link/api/snapshot', 'br, gzip')
    expect(jsonText(smallRes.res, small)).toBe(Buffer.byteLength(small, 'utf8'))
    expect(smallRes.result().headers['content-encoding']).toBeUndefined()

    for (let i = 0; i < 40; i++) {
      const count = 40 + (next() % 180)
      const items = Array.from({ length: count }, (_, idx) => ({
        id: `m-${idx}`,
        role: idx % 2 === 0 ? 'assistant' : 'tool',
        text: `${words[next() % words.length]}-${words[next() % words.length]}-${idx}`,
      }))
      const payload = JSON.stringify({ revision: i + 1, messages: items })
      const rawBytes = Buffer.byteLength(payload, 'utf8')
      const encoding = i % 2 === 0 ? 'br' : 'gzip'
      const { res, result } = fakeResponse('/link/api/tasks/s1', encoding)
      let ended!: () => void
      const done = new Promise<void>(resolve => (ended = resolve))
      const end = res.end.bind(res)
      res.end = ((chunk?: Buffer | string) => {
        end(chunk)
        ended()
        return res
      }) as typeof res.end
      const written = jsonText(res, payload, 200)
      if (rawBytes >= 8 * 1024) {
        expect(result().body).toBe('')
        expect(written).toBe(rawBytes)
        await done
      }
      const out = result()
      expect(out.status).toBe(200)
      expect(out.headers['content-encoding']).toBe(encoding)
      expect(out.headers.vary).toBe('accept-encoding')
      expect(Buffer.isBuffer(out.body)).toBe(true)
      const buf = out.body as Buffer
      if (rawBytes < 8 * 1024) {
        expect(out.headers['content-length']).toBe(buf.length)
        expect(written).toBe(buf.length)
      }
      expect(buf.length).toBeLessThan(rawBytes)
      const roundTripped = (encoding === 'br' ? brotliDecompressSync(buf) : gunzipSync(buf)).toString('utf8')
      expect(roundTripped).toBe(payload)
    }
  })
})

describe('HTTP response compression of large bodies off the event loop', () => {
  it('offloads >=8KiB JSON bodies to the thread pool and answers at once with chunked headers', async () => {
    const medium = JSON.stringify({
      messages: Array.from({ length: 240 }, (_, index) => ({ id: `m-${index}`, text: `streamed text ${index % 97} 工具调用` })),
    })
    expect(Buffer.byteLength(medium, 'utf8')).toBeGreaterThan(8 * 1024)
    expect(Buffer.byteLength(medium, 'utf8')).toBeLessThan(64 * 1024)
    const large = JSON.stringify({
      messages: Array.from({ length: 4000 }, (_, index) => ({ id: `m-${index}`, text: `streamed text ${index % 97} 工具调用` })),
    })
    expect(Buffer.byteLength(large, 'utf8')).toBeGreaterThan(64 * 1024)
    for (const payload of [medium, large]) {
      for (const encoding of ['br', 'gzip'] as const) {
        const { res, result } = fakeResponse('/link/api/tasks/s1/changes', encoding)
        let ended!: () => void
        const done = new Promise<void>(resolve => (ended = resolve))
        const end = res.end.bind(res)
        res.end = ((chunk?: Buffer) => {
          end(chunk)
          ended()
          return res
        }) as typeof res.end
        expect(jsonText(res, payload, 200)).toBe(Buffer.byteLength(payload, 'utf8'))
        // The status and headers are written before the call returns; the body is not, yet.
        expect(result().status).toBe(200)
        expect(result().headers).toEqual({
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-encoding': encoding,
          vary: 'accept-encoding',
        })
        expect(result().body).toBe('')
        await done
        const buf = result().body as Buffer
        expect((encoding === 'br' ? brotliDecompressSync(buf) : gunzipSync(buf)).toString('utf8')).toBe(payload)
      }
    }
  })

  it('writes nothing more to a response that went away while its body was compressed', async () => {
    const payload = JSON.stringify({ rows: Array.from({ length: 12_000 }, (_, index) => `row ${index}`) })
    const { res, result } = fakeResponse('/link/api/tasks/s1', 'gzip')
    Object.assign(res, { destroyed: true })
    jsonText(res, payload, 200)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(result().body).toBe('')
  })
})

describe('Host thumbnail generation invariants', () => {
  it('validates thumbnail query parameters strictly', () => {
    expect(parseThumbnailRequest('/file')).toBeUndefined()
    expect(parseThumbnailRequest('/file?variant=thumb')).toBe(960)
    expect(parseThumbnailRequest('/file?variant=thumb&max=360')).toBe(360)
    expect(parseThumbnailRequest('/file?variant=thumb&max=960')).toBe(960)
    expect(parseThumbnailRequest('/file?variant=thumb&max=1600')).toBe(1600)
    expect(parseThumbnailRequest('/file?variant=thumb&max=9999')).toBeUndefined()
    expect(parseThumbnailRequest('/file?variant=other')).toBeUndefined()
  })

  it.skipIf(process.platform !== 'darwin')(
    'generates a bounded cached JPEG thumbnail via isolated sips and rejects non-images',
    async () => {
      clearThumbnailCache()
      const png = makePng(1200, 800)
      let reads = 0
      const first = await thumbnailOf({
        etag: '"thumb-test-etag"',
        mime: 'image/png',
        maxPixels: 360,
        readSource: async () => {
          reads += 1
          return png
        },
      })
      expect(first).toBeDefined()
      expect(reads).toBe(1)
      // JPEG SOI + marker magic bytes.
      expect(first![0]).toBe(0xff)
      expect(first![1]).toBe(0xd8)
      expect(first![2]).toBe(0xff)
      expect(first!.length).toBeLessThan(png.length)

      // Second call hits in-memory LRU cache without invoking readSource again.
      const second = await thumbnailOf({
        etag: '"thumb-test-etag"',
        mime: 'image/png',
        maxPixels: 360,
        readSource: async () => {
          reads += 1
          return png
        },
      })
      expect(reads).toBe(1)
      expect(second?.equals(first!)).toBe(true)

      // Non-image bytes fail safely without crashing or caching.
      const bad = await thumbnailOf({
        etag: '"thumb-bad-etag"',
        mime: 'image/png',
        maxPixels: 360,
        readSource: async () => Buffer.from('not a png at all', 'utf8'),
      })
      expect(bad).toBeUndefined()

      // Sources over the 20 MiB remote image limit are refused without spawning sips.
      const oversized = await thumbnailOf({
        etag: '"thumb-oversized-etag"',
        mime: 'image/png',
        maxPixels: 1600,
        readSource: async () => Buffer.alloc(21 * 1024 * 1024),
      })
      expect(oversized).toBeUndefined()
    },
  )
})

describe('Host reader-v1 detail ETag invariants', () => {
  const sampleDetail = (text: string): TaskDetail => ({
    summary: {
      id: 'ses_etag',
      title: 'ETag test',
      status: 'idle',
      harnessId: 'standard',
      mode: 'agent',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
    messages: [
      { id: 'm1', role: 'user', text: 'hi', createdAt: '2026-12-07T00:00:00.000Z' },
      {
        id: 'm2',
        role: 'tool',
        toolName: 'edit_file',
        state: 'completed',
        text: '',
        tool: {
          kind: 'edit',
          diffs: [{ path: 'a.ts', oldText: 'old', newText: text }],
        },
        createdAt: '2026-12-07T00:00:01.000Z',
      },
    ],
    approvals: [],
    liveText: '',
    cursor: 1,
  })

  it('produces identical ETag across unrelated revision bumps and changes on content, instance, or scope change', () => {
    const detail = sampleDetail('new content')
    const r1 = transcriptResponseEntity(detail, allTaskContent, 'inst-a', 10, new URLSearchParams(), undefined)
    const r2 = transcriptResponseEntity(detail, allTaskContent, 'inst-a', 99, new URLSearchParams(), undefined)
    expect(r1.etag).toMatch(/^"[a-f0-9]{32}"$/u)
    expect(r2.etag).toBe(r1.etag)
    expect(JSON.parse(r1.body).sync).toEqual({ instanceId: 'inst-a', revision: 10 })
    expect(JSON.parse(r2.body).sync).toEqual({ instanceId: 'inst-a', revision: 99 })

    const diffInstance = transcriptResponseEntity(detail, allTaskContent, 'inst-b', 10, new URLSearchParams(), undefined)
    expect(diffInstance.etag).not.toBe(r1.etag)

    const diffScope = transcriptResponseEntity(detail, workTaskContent, 'inst-a', 10, new URLSearchParams(), undefined)
    expect(diffScope.etag).not.toBe(r1.etag)

    const diffContent = transcriptResponseEntity(sampleDetail('changed'), allTaskContent, 'inst-a', 10, new URLSearchParams(), undefined)
    expect(diffContent.etag).not.toBe(r1.etag)

    // Paged reads (before/row) do not emit detail ETags.
    const earlier = transcriptResponseEntity(detail, allTaskContent, 'inst-a', 10, new URLSearchParams('before=1'), undefined)
    expect(earlier.etag).toBeUndefined()
    const row = transcriptResponseEntity(detail, allTaskContent, 'inst-a', 10, new URLSearchParams('row=0'), undefined)
    expect(row.etag).toBeUndefined()

    // Full web TaskDetail entity shares the same revision-independent ETag property.
    const web1 = taskDetailEntity(allTaskContent(detail), { instanceId: 'inst-a', revision: 10 })
    const web2 = taskDetailEntity(allTaskContent(detail), { instanceId: 'inst-a', revision: 42 })
    expect(web1.etag).toMatch(/^"[a-f0-9]{32}"$/u)
    expect(web2.etag).toBe(web1.etag)
    expect(JSON.parse(web2.body).sync).toEqual({ instanceId: 'inst-a', revision: 42 })
  })

  it('gives each data scope its own body again after a revalidation, without keeping the text of what it sent', () => {
    const detail = {
      summary: { id: 's-scopes', harnessId: 'standard', title: 'T', status: 'idle', updatedAt: '2026-10-31T06:00:00.000Z' },
      messages: Array.from({ length: 40 }, (_, index) =>
        index % 2
          ? {
              id: `m${index}`,
              role: 'tool' as const,
              text: '',
              state: 'completed' as const,
              tool: {
                kind: 'edit' as const,
                locations: ['notes.txt'],
                output: `private output ${index}`,
                diffs: [{ path: 'notes.txt', oldText: '', newText: `private output ${index}` }],
              },
            }
          : { id: `m${index}`, role: 'user' as const, text: `asked ${index}` },
      ),
      approvals: [],
      liveText: '',
      cursor: 1,
    } as unknown as TaskDetail
    deepFreeze(detail.messages)
    const sync = { instanceId: 'inst-a', revision: 1 }
    const scopes = { all: allTaskContent, work: workTaskContent }
    const first = Object.entries(scopes).map(([scope, project]) => ({ scope, project, ...taskDetailEntity(project(detail), sync, scope) }))
    expect(first[0]!.etag).not.toBe(first[1]!.etag)
    for (let round = 0; round < 2; round++)
      for (const { scope, project, body, etag } of first) {
        const again = taskDetailEntity(project(detail), sync, scope)
        expect(again.etag).toBe(etag)
        expect(again.body).toBe(body)
        expect(JSON.parse(again.body)).toEqual({ ...JSON.parse(JSON.stringify(project(detail))), sync })
      }
    expect(first[0]!.body).toContain('private output')
    expect(first[1]!.body).not.toContain('private output')
    // The same rows under another scope's name are never answered from what the wider one was sent.
    expect(taskDetailEntity(workTaskContent(detail), sync, 'all').body).toBe(first[1]!.body)
  })
})
