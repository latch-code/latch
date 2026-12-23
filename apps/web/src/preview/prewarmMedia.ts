import type { AttachmentRef, TaskDetail } from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'
import { tileType } from '../components/AttachmentTile.tsx'
import { linkTarget, referenceText } from '../fileReference.ts'
import { mediaTypeOf, type MediaKind } from './fileImages.ts'
import { prewarmAttachments, prewarmFileMedia } from './mediaCache.ts'

/** How far back to look: replies and prompts that stand at the foot of the conversation. A turn's tool calls are many
 * and fold into one row, so they are passed over without using this up. */
const PREWARM_TAIL_MESSAGES = 12
const PREWARM_SCAN_LIMIT = 240
const PREWARM_MAX_REFS = 24
const PREWARM_MAX_ATTACHMENTS = 24
// Match Markdown `![alt](target)` and `[label](target)` outside fenced code blocks.
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/u
const MARKDOWN_LINK = /(!?)\[[^\]\n]{0,200}\]\(([^)\n]{1,1024})\)/gu

/** Extracts local media paths from Markdown text (skipping fenced code blocks and remote URLs) for eager pre-warming. */
export function extractMediaReferences(text: string): string[] {
  if (!text || (!text.includes('](') && !text.includes('!['))) return []
  const out: string[] = []
  const seen = new Set<string>()
  let fence: { marker: string } | undefined
  for (const line of text.split('\n')) {
    const fenceMatch = FENCE_LINE.exec(line)?.[1]
    if (fence) {
      if (fenceMatch && fenceMatch[0] === fence.marker[0] && fenceMatch.length >= fence.marker.length && line.trim() === fenceMatch)
        fence = undefined
      continue
    }
    if (fenceMatch && !(fenceMatch[0] === '`' && line.slice(line.indexOf(fenceMatch) + fenceMatch.length).includes('`'))) {
      fence = { marker: fenceMatch }
      continue
    }
    if (!line.includes('](')) continue
    MARKDOWN_LINK.lastIndex = 0
    for (const match of line.matchAll(MARKDOWN_LINK)) {
      const isImage = match[1] === '!'
      const rawTarget = match[2]!.trim().replace(/^<|>$/gu, '').split(/\s+/u)[0] ?? ''
      if (!rawTarget || /^https?:/iu.test(rawTarget)) continue
      let candidate: string | undefined
      if (isImage) {
        candidate = referenceText(rawTarget)
      } else {
        const parsed = linkTarget(rawTarget, '')
        if (parsed.kind === 'path' && mediaTypeOf(parsed.path) !== undefined) candidate = parsed.path
      }
      if (!candidate || seen.has(candidate)) continue
      seen.add(candidate)
      out.push(candidate)
      if (out.length >= PREWARM_MAX_REFS) return out
    }
  }
  return out
}

/**
 * Eagerly resolves the newest messages' attachments and Markdown media references in a single batched round-trip so
 * opening a hovered or selected conversation draws media on Frame 0 instead of waiting for mount + observer + resolve.
 */
export function prewarmSessionMedia(api: HostApi, detail: TaskDetail): void {
  const sessionId = detail.summary.id
  const messages = detail.messages
  if (!sessionId || messages.length === 0) return
  const start = Math.max(0, messages.length - PREWARM_SCAN_LIMIT)
  let standing = 0
  const attachments: Array<{ attachment: AttachmentRef; type: MediaKind }> = []
  const fileRefs: string[] = []
  const seenRefs = new Set<string>()

  // Scan newest-first so what sits at the bottom of the conversation warms first.
  for (let i = messages.length - 1; i >= start && standing < PREWARM_TAIL_MESSAGES; i--) {
    const message = messages[i]!
    if (message.role !== 'tool') standing++
    if (message.attachments?.length && attachments.length < PREWARM_MAX_ATTACHMENTS) {
      for (const ref of message.attachments) {
        const type = tileType(ref)
        if (type === 'image' || type === 'video' || type === 'audio') {
          attachments.push({ attachment: ref, type })
          if (attachments.length >= PREWARM_MAX_ATTACHMENTS) break
        }
      }
    }
    if (message.role === 'assistant' && message.text && fileRefs.length < PREWARM_MAX_REFS) {
      for (const path of extractMediaReferences(message.text)) {
        if (seenRefs.has(path)) continue
        seenRefs.add(path)
        fileRefs.push(path)
        if (fileRefs.length >= PREWARM_MAX_REFS) break
      }
    }
  }

  if (attachments.length > 0) prewarmAttachments(api, sessionId, attachments)
  if (fileRefs.length > 0) prewarmFileMedia(api, sessionId, fileRefs)
}
