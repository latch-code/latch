import { Facet, StateField, type Text, type Range } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { createRoot, type Root } from 'react-dom/client'
import {
  ArrowLeftRight,
  FileText,
  GitPullRequest,
  History,
  ListChecks,
  MessagesSquare,
  MousePointer2,
  Network,
  NotebookText,
  SquareTerminal,
  Workflow,
} from 'lucide-react'
import { Icon } from '@latch-code/ui'
import { escapeSecurityText } from '@latch-code/protocol'
import { currentLocale } from '../core/i18n.ts'
import { referenceIcon } from '../fileReference.ts'
import { matchedBrowserAnchors, readReferenceExcerpts, type Heading } from './referenceExcerpts.ts'
import { dispatchDraft, type DispatchDraft } from './dispatchDraft.ts'
import { DispatchDraftCard } from './DispatchDraftCard.tsx'

const icons = {
  console: SquareTerminal,
  network: Network,
  element: MousePointer2,
  hook: Workflow,
  check: ListChecks,
  comment: GitPullRequest,
  file: FileText,
  handoff: ArrowLeftRight,
  board: NotebookText,
  side: MessagesSquare,
  agent: MessagesSquare,
  carried: History,
}
const headingIcons = new WeakMap<HTMLElement, Root>()

class ReferenceHeading extends WidgetType {
  constructor(readonly value: Heading) {
    super()
  }
  override eq(other: ReferenceHeading) {
    return this.value.kind === other.value.kind && this.value.text === other.value.text && this.value.tip === other.value.tip
  }
  toDOM() {
    const label = document.createElement('span')
    label.className = 'reference-excerpt-heading'
    if (this.value.tip) label.title = escapeSecurityText(this.value.tip)
    const icon = document.createElement('span')
    icon.setAttribute('aria-hidden', 'true')
    const root = createRoot(icon)
    root.render(<Icon icon={this.value.filePath ? referenceIcon(this.value.filePath) : icons[this.value.kind]} size={14} />)
    headingIcons.set(label, root)
    label.append(icon, escapeSecurityText(this.value.text))
    return label
  }
  override destroy(dom: HTMLElement) {
    const root = headingIcons.get(dom)
    headingIcons.delete(dom)
    if (root) queueMicrotask(() => root.unmount())
  }
}

const cardRoots = new WeakMap<HTMLElement, Root>()

class DispatchWidget extends WidgetType {
  constructor(readonly draft: DispatchDraft) {
    super()
  }
  override eq(other: DispatchWidget) {
    return dispatchDraft(this.draft) === dispatchDraft(other.draft)
  }
  toDOM(view: EditorView) {
    const host = document.createElement('span')
    host.className = 'dispatch-draft-widget'
    const root = createRoot(host)
    cardRoots.set(host, root)
    const replace = (insert: string) => {
      if (view.state.readOnly || !view.contentDOM.contains(host)) return
      // A neighbouring edit can move a retained widget. Resolve its current location before replacing it.
      const start = view.posAtDOM(host)
      const block = view.state.field(referenceExcerptField).dispatches.find(item => item.from === start)
      if (!block || dispatchDraft(block.draft) !== dispatchDraft(this.draft)) return
      let { from, to } = block
      if (!insert) {
        if (to < view.state.doc.length) to++
        else if (from > 0) from--
      }
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
        annotations: isolateHistory.of('full'),
        userEvent: 'input.complete',
        scrollIntoView: true,
      })
      // The edit dialog can still own focus until the widget unmounts.
      if (!insert) view.focus()
      else
        requestAnimationFrame(() => {
          if (view.dom.isConnected && (document.activeElement === document.body || host.contains(document.activeElement))) view.focus()
        })
    }
    root.render(<DispatchDraftCard draft={this.draft} replace={replace} />)
    return host
  }
  override destroy(host: HTMLElement) {
    const root = cardRoots.get(host)
    cardRoots.delete(host)
    if (root) queueMicrotask(() => root.unmount())
  }
}

const conceal = Decoration.replace({})
/** The editor only compresses complete browser excerpts inserted into this draft. Pasted content stays inspectable. */
export const browserExcerpts = Facet.define<
  readonly { text: string; hasNote?: boolean }[] | undefined,
  readonly { text: string; hasNote?: boolean }[] | undefined
>({
  combine: inputs => inputs[0],
})
function excerptDecorations(doc: Text, anchors: readonly { text: string; hasNote?: boolean }[] | undefined) {
  const ranges: Range<Decoration>[] = [],
    atoms: Range<Decoration>[] = []
  const { excerpts, literal, dispatches } = readReferenceExcerpts(doc)
  const collapsed = new Map(matchedBrowserAnchors(doc, anchors, excerpts).map(match => [match.from, match.anchor]))
  for (const { from, to, draft } of dispatches) {
    atoms.push(Decoration.replace({ widget: new DispatchWidget(draft) }).range(from, to))
  }
  for (const { firstLine: index, lastLine: end, format, title } of excerpts) {
    const line = doc.line(index)
    const element = collapsed.get(line.from)
    if (element) {
      // Keep the fenced block intact when sent. In the editor the note sits beside its chip.
      const fence = doc.line(end)
      if (
        element.hasNote
        && end + 2 <= doc.lines
        && !doc.line(end + 1).length
        && doc.line(end + 2).length
        && !excerpts.some(block => block.firstLine === end + 2)
      ) {
        atoms.push(conceal.range(fence.to, doc.line(end + 2).from))
      }
      continue
    }
    if (format === 'quoted') {
      for (let n = index + 1; n <= end; n++) {
        const body = doc.line(n)
        if (title.kind === 'file' && n === end) {
          ranges.push(Decoration.line({ class: 'reference-excerpt-stamp' }).range(body.from))
        } else {
          atoms.push(conceal.range(body.from, body.from + (body.text === '>' ? 1 : 2)))
          ranges.push(Decoration.line({ class: 'reference-excerpt-body' }).range(body.from))
        }
      }
    } else if (format === 'fenced') {
      const opening = doc.line(index + 2),
        close = end
      atoms.push(conceal.range(line.to, opening.to), conceal.range(doc.line(close - 1).to, doc.line(close).to))
      for (let n = index + 3; n < end; n++) {
        ranges.push(
          Decoration.line({ class: title.kind === 'comment' ? 'reference-excerpt-body' : 'reference-excerpt-log' }).range(doc.line(n).from),
        )
      }
    }
    atoms.push(Decoration.replace({ widget: new ReferenceHeading(title) }).range(line.from, line.to))
    ranges.push(Decoration.line({ class: 'reference-excerpt-title', attributes: { 'data-source': title.kind } }).range(line.from))
  }
  return {
    excerpts,
    anchors,
    literal,
    dispatches,
    ranges: Decoration.set(ranges, true),
    atoms: Decoration.set(atoms, true),
    locale: currentLocale(),
  }
}

export const referenceExcerptField = StateField.define({
  create: state => excerptDecorations(state.doc, state.facet(browserExcerpts)),
  update: (value, transaction) => {
    const anchors = transaction.state.facet(browserExcerpts)
    return transaction.docChanged || value.anchors !== anchors || value.locale !== currentLocale()
      ? excerptDecorations(transaction.newDoc, anchors)
      : value
  },
  provide: field => [
    EditorView.decorations.from(field, value => value.ranges),
    EditorView.decorations.from(field, value => value.atoms),
    EditorView.atomicRanges.of(view => view.state.field(field).atoms),
  ],
})
