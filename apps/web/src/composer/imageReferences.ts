import { Text } from '@codemirror/state'
import type { QueuedPromptContent } from '@latch-code/protocol'
import { defineCopy, formatNumber, listText } from '../core/i18n.ts'
import type { AttachmentDraftController } from '../hooks/useAttachments.ts'
import { readReferenceExcerpts } from './referenceExcerpts.ts'

export const FIGURES = defineCopy(
  {
    label: (id: number) => `图 ${formatNumber(id)}`,
    insert: (label: string, name: string) => `引用${label} · ${name}`,
    insertTip: (label: string, name: string) => `插入「${label}」到光标处 · ${name}`,
    referencedTip: (label: string, name: string) => `已在正文中引用「${label}」· 点击再次插入 · ${name}`,
    token: (id: number, position: number) => `【图 ${id} · 随附第 ${position} 张】`,
    missing: (labels: string) => `${labels} 未关联图片`,
    missingMany: (count: number) => `${formatNumber(count)} 个图号未关联图片`,
    shifted: (label: string, position: number) => `${label} 现为第 ${formatNumber(position)} 张`,
    shiftedMany: (count: number) => `${formatNumber(count)} 张图片的顺序已变`,
    both: (missing: string, shifted: string) => `${missing}，${shifted}`,
    waiting: '正在核对图片顺序…',
    unsupported: '无法确认图片能否直接发送。请选择支持图片的模型或移除图号。',
    fix: '更新顺序',
    remove: '移除失效引用',
    repair: '移除并更新顺序',
    clear: '移除图号',
  },
  {
    label: (id: number) => `Fig. ${formatNumber(id)}`,
    insert: (label: string, name: string) => `Insert ${label} · ${name}`,
    insertTip: (label: string, name: string) => `Insert ${label} at cursor · ${name}`,
    referencedTip: (label: string, name: string) => `${label} referenced in draft · Click to insert again · ${name}`,
    token: (id: number, position: number) => `[Fig. ${id} · attached image ${position}]`,
    missing: labels => `No image linked to ${labels}`,
    missingMany: count => `${formatNumber(count)} figures have no linked image`,
    shifted: (label, position) => `${label} is now image ${formatNumber(position)}`,
    shiftedMany: count => `${formatNumber(count)} images changed position`,
    both: (missing, shifted) => `${missing}. ${shifted}`,
    waiting: 'Checking image order…',
    unsupported: 'Image delivery unconfirmed. Choose a model that supports images or remove labels.',
    fix: 'Update order',
    remove: 'Remove unlinked',
    repair: 'Remove & update',
    clear: 'Remove labels',
  },
)

/** Explicit prose, in the actual message. A model needs no knowledge of local attachment IDs. */
export function imageReferences(text: string, literal?: readonly { from: number; to: number }[]) {
  if (!/【图 |\[Fig\. /u.test(text)) return []
  const excluded = literal ?? readReferenceExcerpts(Text.of(text.split('\n'))).literal
  return [...text.matchAll(/【图 ([1-9]\d{0,8}) · 随附第 ([1-8]) 张】|\[Fig\. ([1-9]\d{0,8}) · attached image ([1-8])\]/gu)]
    .filter(m => !excluded.some(range => m.index < range.to && m.index + m[0].length > range.from))
    .map(m => ({ start: m.index, token: m[0], id: Number(m[1] ?? m[3]), position: Number(m[2] ?? m[4]) }))
}

type Marks = ReturnType<typeof imageReferences>
export interface FigureWarning {
  kind: 'missing' | 'shifted' | 'unsupported'
  message: string
}

function reconcile(text: string, marks: Marks, positionOf: (mark: Marks[number]) => number | undefined, supported = true) {
  if (!marks.length) return undefined
  const missing = new Set<number>()
  const shifted = new Map<number, string>()
  // A label can occur twice with different positions. Warn only on the exact token that would change.
  const warnings: Record<string, FigureWarning> = {}
  let next = ''
  let start = 0
  for (const mark of marks) {
    const position = supported ? positionOf(mark) : undefined
    if (position === mark.position) continue
    if (!supported) {
      warnings[mark.token] = { kind: 'unsupported', message: FIGURES.unsupported }
    } else if (!position) {
      missing.add(mark.id)
      warnings[mark.token] = { kind: 'missing', message: FIGURES.missing(FIGURES.label(mark.id)) }
    } else {
      const message = FIGURES.shifted(FIGURES.label(mark.id), position)
      shifted.set(mark.id, message)
      warnings[mark.token] = { kind: 'shifted', message }
    }
    // Never change the author's language or rewrite unrelated prose.
    const replacement = position ? mark.token.replace(/\d(?= 张】$|\]$)/u, String(position)) : ''
    next += text.slice(start, mark.start) + replacement
    start = mark.start + mark.token.length
  }
  if (!start) return undefined
  next += text.slice(start)
  if (!supported) return { warnings, next, message: FIGURES.unsupported, action: FIGURES.clear }
  // Keep the notice short even for a large pasted draft. Each chip still explains its own repair.
  const unlinked =
    missing.size > 2 ? FIGURES.missingMany(missing.size) : FIGURES.missing(listText([...missing].map(id => FIGURES.label(id))))
  const moved = shifted.size === 1 ? [...shifted.values()][0] : FIGURES.shiftedMany(shifted.size)
  return {
    message: missing.size ? (shifted.size ? FIGURES.both(unlinked, moved) : unlinked) : moved,
    action: missing.size ? (shifted.size ? FIGURES.repair : FIGURES.remove) : FIGURES.fix,
    warnings,
    next,
  }
}

export function draftFigures(text: string, tray: Pick<AttachmentDraftController, 'items' | 'lastFigure' | 'caps' | 'checking'>) {
  const marks = imageReferences(text)
  const reserved = new Set(marks.map(m => m.id))
  const images = tray.items.filter(item => item.ref?.kind === 'image')
  const figures = new Map<string, number>()
  const ready = tray.items.every(item => item.status === 'ready') && !tray.checking
  const supported = !!tray.caps?.images && !tray.caps.pending
  if (ready && supported && (images.length > 1 || marks.length)) {
    let next = tray.lastFigure
    for (const image of images) {
      while (reserved.has(next + 1)) next++
      figures.set(image.key, image.figure ?? ++next)
    }
  }
  const boundPositions = new Map<number, number>()
  for (let index = 0; index < images.length; index++) {
    const image = images[index]!
    if (image.figureBound && image.figure !== undefined) boundPositions.set(image.figure, index + 1)
  }
  const shiftedIds = new Set<number>()
  if (ready && supported) {
    for (const mark of marks) {
      const position = boundPositions.get(mark.id) ?? 0
      if (position > 0 && position !== mark.position) shiftedIds.add(mark.id)
    }
  }
  const issue =
    marks.length && !ready
      ? { message: FIGURES.waiting, warnings: undefined }
      : reconcile(text, marks, mark => boundPositions.get(mark.id) ?? 0, supported || !images.length)
  return { figures, issue, images, reserved, shiftedIds }
}

/** The queue already owns a fixed, ordered set. Newly uploaded files cannot stand in for a removed one. */
export function queuedFigureIssue(text: string, original: QueuedPromptContent, retained: QueuedPromptContent['attachments']) {
  const before = original.attachments.filter(item => item.kind === 'image')
  const figures = new Map(imageReferences(original.text).map(mark => [mark.id, before[mark.position - 1]?.id]))
  const after = retained.filter(item => item.kind === 'image')
  return reconcile(text, imageReferences(text), mark => after.findIndex(item => item.id === figures.get(mark.id)) + 1)
}
