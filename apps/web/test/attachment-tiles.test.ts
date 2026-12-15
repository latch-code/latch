import { describe, expect, it } from 'vitest'
import type { AttachmentCapabilities } from '@latch-code/protocol'
import { draftDocumentKind, durationText, isMarkdownFile, nameParts, tileType } from '../src/components/AttachmentTile.tsx'
import { canPreviewDraft, decodePreviewBytes } from '../src/composer/AttachmentDrafts.tsx'
import { addRefusal, attachmentLimits, deliveryHint, shrinkLimit } from '../src/hooks/useAttachments.ts'

const MB = 1024 * 1024
/** Codex and pi, once started: pictures natively, everything else by its path. */
const codex: AttachmentCapabilities = {
  images: true,
  text: false,
  textBytes: 256 * 1024,
  files: true,
  fileBytes: 10 * MB,
  imageBytes: 5 * MB,
}

describe('every file goes, and the composer says how only when it is not native', () => {
  it('accepts large files only when the Host advertises them, without raising inline limits or decoding large pictures', () => {
    const caps: AttachmentCapabilities = { ...codex, fileBytes: 50 * MB, largeFiles: true }
    const recording = { name: 'screen.MOV', size: 5 * 1024 * MB, type: 'video/quicktime' }
    expect(addRefusal(recording, caps)).toBeUndefined()
    expect(attachmentLimits(caps)).toBe('每条 8 个')
    expect(addRefusal(recording, { ...caps, largeFiles: undefined })).toContain('超过 50 MB')
    expect(addRefusal(recording, { ...caps, files: false })).toContain('超过 5 MB')
    expect(addRefusal({ ...recording, size: 0 }, caps)).toBe('空文件不能添加。')
    const photo = { name: 'photo.png', type: 'image/png', size: 50 * MB }
    expect(shrinkLimit(photo, caps)).toBe(5 * MB)
    expect(shrinkLimit({ ...photo, size: photo.size + 1 }, caps)).toBeUndefined()
    expect(deliveryHint({ kind: 'file', size: recording.size }, caps)).toBe('以文件交给 Agent')
  })
  it('adds any type and refuses only what is too large for this connection', () => {
    for (const name of ['a.pdf', 'a.mp4', 'a.mov', 'a.mp3', 'a.zip', 'a.docx', 'a.HEIC', 'a.bin'])
      expect(addRefusal({ name, size: 2048 }, codex)).toBeUndefined()
    expect(addRefusal({ name: 'big.bin', size: 20 * MB }, codex)).toBe(
      '「big.bin」超过 10 MB，没有添加。可以添加：每个文件 10 MB 内 · 每条 8 个。',
    )
    expect(attachmentLimits(codex)).toBe('每个文件 10 MB 内 · 每条 8 个')
    // An agent not started yet takes files too.
    expect(
      addRefusal({ name: 'a.png', size: 70 }, { images: false, text: false, textBytes: 0, files: true, pending: true }),
    ).toBeUndefined()
  })
  it('hints “as a file” on hover only for what goes by its path', () => {
    expect(deliveryHint({ kind: 'image', size: 10 }, codex)).toBeUndefined()
    expect(deliveryHint({ kind: 'text', size: 10 }, codex)).toBe('以文件交给 Agent')
    expect(deliveryHint({ kind: 'file', size: 10 }, codex)).toBe('以文件交给 Agent')
    expect(deliveryHint({ kind: 'image', size: 10 }, { ...codex, images: false })).toBe('以文件交给 Agent')
    expect(deliveryHint({ kind: 'text', size: 300 * 1024 }, { ...codex, text: true })).toBe('以文件交给 Agent')
    expect(deliveryHint({ kind: 'text', size: 10 }, { ...codex, text: true })).toBeUndefined()
    // An agent lets a client upload larger text; past 256 KiB it is still read from the file.
    expect(deliveryHint({ kind: 'text', size: 300 * 1024 }, { ...codex, text: true, textBytes: 25 * MB })).toBe('以文件交给 Agent')
    // Not known before the agent starts, nor on an older Host: nothing said.
    expect(deliveryHint({ kind: 'file', size: 10 }, { ...codex, pending: true })).toBeUndefined()
    expect(deliveryHint({ kind: 'file', size: 10 }, { images: true, text: true, textBytes: 1 })).toBeUndefined()
    expect(deliveryHint(undefined, codex)).toBeUndefined()
  })
})

describe('what a tile shows', () => {
  it('keeps large media off the tile and previews only kinds with a bounded draft reader', () => {
    const movie = { name: 'big.mov', kind: 'file' as const, mime: 'video/quicktime', size: 50 * MB + 1, status: 'ready' as const }
    expect(tileType({ ...movie, size: 50 * MB })).toBe('video')
    expect(tileType(movie)).toBe('file')
    expect(canPreviewDraft(movie)).toBe(true)
    expect(canPreviewDraft({ ...movie, status: 'uploading' })).toBe(false)
    expect(canPreviewDraft({ ...movie, status: 'confirm' })).toBe(false)
    const picture = { ...movie, name: 'photo.png', mime: 'image/png' }
    expect(tileType(picture)).toBe('file')
    expect(canPreviewDraft(picture)).toBe(false)
    expect(canPreviewDraft({ ...movie, name: 'report.pdf', mime: 'application/pdf' })).toBe(false)
    expect(canPreviewDraft({ ...movie, name: 'large.csv', kind: 'text', mime: 'text/plain' })).toBe(true)
  })
  it('draws media a browser decodes and types the rest, by the Host’s kind before the name', () => {
    expect(tileType({ name: 'a.png', kind: 'image', mime: 'image/png' })).toBe('image')
    expect(tileType({ name: 'a.heic', kind: 'file', mime: 'image/heic' })).toBe('file')
    expect(tileType({ name: 'a.mov', kind: 'file', mime: 'video/quicktime' })).toBe('video')
    expect(tileType({ name: 'a.m4a', kind: 'file', mime: 'audio/mp4' })).toBe('audio')
    expect(tileType({ name: 'a.pdf', kind: 'file', mime: 'application/pdf' })).toBe('pdf')
    expect(tileType({ name: 'a.zip', kind: 'file', mime: 'application/zip' })).toBe('archive')
    expect(tileType({ name: 'a.xlsx', kind: 'file', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })).toBe(
      'sheet',
    )
    expect(tileType({ name: 'a.csv', kind: 'text', mime: 'text/plain' })).toBe('sheet')
    expect(tileType({ name: 'notes.md', kind: 'text', mime: 'text/plain' })).toBe('text')
    // A browser calls .ts MPEG-TS video: it is source.
    expect(tileType({ name: 'main.ts', mime: 'video/mp2t' })).toBe('code')
    expect(tileType({ name: 'a.bin', kind: 'file', mime: 'application/octet-stream' })).toBe('file')
  })
  it('cuts a long name in its middle and keeps its end, and says a length as a clock', () => {
    expect(nameParts('季度报告-2026 年第三季度经营分析（最终版本）.pdf')).toEqual({
      head: '季度报告-2026 年第三季度经营分析（最终版',
      tail: '本）.pdf',
    })
    expect(nameParts('a.png')).toEqual({ head: 'a.png', tail: '' })
    expect(durationText(2.4)).toBe('0:02')
    expect(durationText(3723)).toBe('1:02:03')
  })
  it('recognises Markdown and document drafts that open in the stage preview, while holding binary docs back on secret review', () => {
    expect(isMarkdownFile({ name: 'notes.md', mime: 'text/plain' })).toBe(true)
    expect(isMarkdownFile({ name: 'README.markdown' })).toBe(true)
    expect(isMarkdownFile({ name: 'doc.txt', mime: 'text/markdown; charset=utf-8' })).toBe(true)
    expect(isMarkdownFile({ name: 'notes.txt', mime: 'text/plain' })).toBe(false)

    expect(draftDocumentKind({ name: 'report.pdf', size: 1024 })).toBe('pdf')
    expect(draftDocumentKind({ name: 'data.csv', size: 1024 })).toBe('csv')
    expect(draftDocumentKind({ name: 'sheet.xlsx', size: 1024 })).toBe('xlsx')
    expect(draftDocumentKind({ name: 'legacy.doc', size: 1024 })).toBeUndefined()
    expect(draftDocumentKind({ name: 'huge.docx', size: 60 * MB })).toBeUndefined()

    expect(canPreviewDraft({ name: 'notes.md', size: 120, status: 'ready' })).toBe(true)
    expect(canPreviewDraft({ name: 'report.pdf', size: 120, status: 'ready' })).toBe(true)
    expect(canPreviewDraft({ name: 'report.pdf', size: 120, status: 'confirm' })).toBe(false)
    expect(canPreviewDraft({ name: 'data.csv', size: 120, status: 'confirm' })).toBe(true)
    expect(canPreviewDraft({ name: 'archive.zip', size: 120, status: 'ready' })).toBe(false)
    expect(canPreviewDraft({ name: 'notes.md', size: 120, status: 'uploading' })).toBe(false)
  })
  it('decodes UTF-16 BOM text and drops a trailing split UTF-8 character on truncated previews', () => {
    const utf16le = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2d, 0x4e]).buffer
    expect(decodePreviewBytes(utf16le)).toBe('a中')

    const full = new TextEncoder().encode('你好世界')
    const split = full.slice(0, full.length - 1).buffer
    expect(decodePreviewBytes(split, true)).toBe('你好世')
  })
})
