import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AttachmentRef, TaskDetail } from '@latch-code/protocol'
import type { AttachmentContent, HarnessPlugin, ModelMessage } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { clearThumbnailCache, modelImage } from '../src/files/thumbnail.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
beforeEach(clearThumbnailCache)
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})
const mac = process.platform === 'darwin'

/** A PNG of one colour. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, sum])
  }
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0])
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((1 + width * 3) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
/** The frame header of a JPEG holds its height and width. */
function jpegSize(bytes: Buffer): { width: number; height: number } {
  for (let at = 2; at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2))
    if (bytes[at + 1]! >= 0xc0 && bytes[at + 1]! <= 0xc2) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) }
  throw new Error('no frame header')
}

async function fixture() {
  const seen: ModelMessage[][] = []
  const plugin: HarnessPlugin = {
    id: 'seeing-fixture',
    name: 'fixture',
    version: '1',
    description: '',
    activate: ctx =>
      ctx.registerProvider({
        id: 'seeing',
        name: 'fixture',
        model: 'visual',
        modelCapabilities: { visual: { vision: true } },
        async *stream({ messages }) {
          seen.push(structuredClone(messages))
          yield { type: 'text', text: 'seen' }
          yield { type: 'finish', reason: 'stop' }
        },
      }),
  }
  const host = await startTestHost({ plugins: [plugin] })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const builtIn = { harnessId: 'standard', model: { providerId: 'seeing', model: 'visual' } }
  const send = async (bytes: Buffer, selection: { harnessId: string; model?: object } = builtIn) => {
    const metadata = { requestId: randomUUID(), name: '截图', size: bytes.length, selection }
    const { attachment } = await owner.json<{ attachment: AttachmentRef }>('attachments', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-latch-attachment': Buffer.from(JSON.stringify(metadata)).toString('base64url'),
      },
      rawBody: bytes,
    })
    const response = await owner.request('tasks', {
      body: { prompt: 'look', requestId: randomUUID(), ...selection, attachmentIds: [attachment.id] },
    })
    return { attachment, response }
  }
  const sent = (): AttachmentContent | undefined => seen.at(-1)?.findLast(message => message.role === 'user')?.attachments?.[0]
  const settled = async (response: Response) => {
    const { sessionId } = (await response.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle'))
    return owner.json<TaskDetail>(`tasks/${sessionId}`)
  }
  return { owner, send, sent, seen, settled }
}

it('passes a picture within the limits on byte for byte', async () => {
  const { send, sent, settled } = await fixture()
  const bytes = png(2000, 20)
  await settled((await send(bytes)).response)
  expect(sent()).toEqual({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') })
})

it.runIf(mac)('hands on a smaller picture in place of a large one, whose original stays in the session', async () => {
  const { send, sent, settled } = await fixture()
  const { attachment, response } = await send(png(4864, 2524))
  const detail = await settled(response)
  const content = sent()
  if (content?.type !== 'image') throw new Error('no picture was sent')
  expect(content.mimeType).toBe('image/jpeg')
  expect(content.data.length).toBeLessThanOrEqual(4.5 * 1024 * 1024)
  expect(jpegSize(Buffer.from(content.data, 'base64'))).toEqual({ width: 2000, height: 1038 })
  expect(detail.messages[0]?.attachments).toEqual([attachment])
  expect(attachment).toMatchObject({ mime: 'image/png', width: 4864, height: 2524 })
})

it.runIf(mac)('hands an external Harness the smaller picture as well', async () => {
  const { owner, send, settled } = await fixture()
  const root = await mkdtemp(join(tmpdir(), 'latch-pictures-'))
  try {
    const log = join(root, 'agent.log')
    const agent = { id: 'pictures', name: 'pictures', command: process.execPath, args: [FAKE_ACP_AGENT] }
    await owner.confirmedJson('agents', { body: { ...agent, env: { FAKE_ACP_CAPS: 'images', FAKE_ACP_LOG: log } } })
    await settled((await send(png(4864, 2524), { harnessId: 'pictures' })).response)
    const entries = (await readFile(log, 'utf8')).trim().split('\n')
    const blocks = entries
      .map(line => JSON.parse(line) as { event: string; blocks?: unknown[] })
      .find(entry => entry.event === 'prompt-blocks')
    expect(blocks?.blocks).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A GIF with no picture in it: unreadable on a Mac, and elsewhere there is nothing to make it smaller with.
const unreadable = (width: number) => {
  const size = Buffer.alloc(4)
  size.writeUInt16LE(width, 0)
  size.writeUInt16LE(30, 2)
  return Buffer.concat([Buffer.from('GIF89a'), size, Buffer.alloc(3)])
}

it('passes a picture it cannot make smaller on as it is, up to what no service takes', async () => {
  const { send, sent, seen, settled } = await fixture()
  const { response } = await send(unreadable(8001))
  expect(response.status).toBe(413)
  const refusal = (await response.json()) as { error: string; message: string }
  expect(refusal.error).toBe('attachment-too-large')
  expect(refusal.message).toContain('8000')
  expect(seen).toEqual([])
  const bytes = unreadable(4000)
  await settled((await send(bytes)).response)
  expect(sent()).toEqual({ type: 'image', mimeType: 'image/gif', data: bytes.toString('base64') })
})

it.runIf(mac)('makes a picture smaller once, also for the later steps and turns that send it again', async () => {
  const source = png(3000, 40)
  const ref: AttachmentRef = {
    id: 'A'.repeat(22),
    name: 'a.png',
    mime: 'image/png',
    kind: 'image',
    size: source.length,
    sha256: 'a'.repeat(64),
    width: 3000,
    height: 40,
  }
  const read = vi.fn(async () => source)
  const first = await modelImage(ref, read)
  expect(await modelImage(ref, read)).toBe(first)
  expect(read).toHaveBeenCalledTimes(1)
})
