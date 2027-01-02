import { useLayoutEffect, useRef, type RefObject } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  Annotation,
  type ChangeSpec,
  type Extension,
} from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, placeholder as placeholderText, type DecorationSet } from '@codemirror/view'
import { history, historyKeymap, insertNewline, isolateHistory, standardKeymap } from '@codemirror/commands'
import type { FileMention } from '@latch-code/protocol'
import { escapeSecurityText } from '@latch-code/protocol'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { fencedParts } from '../conversation/fencedParts.ts'
import { webLinks } from '../webLinks.ts'
import { chipIcon, chipLabel, chipSpokenText, chipTip, PromptChipTooltip } from './PromptChip.tsx'
import { promptChips, type PromptCatalogue, type PromptChip } from './prompt-tokens.ts'
import { pendingReferences } from './referenceCompletion.ts'
import { terminalExcerptField } from './terminalExcerptDecorations.tsx'
import { browserExcerpts, referenceExcerptField } from './referenceExcerptDecorations.tsx'

/**
 * The message input as the rest of the page holds it: the draft, its selection in text offsets, focus, and an edit that
 * is one step of the input's own undo (what the @ and slash menus put in).
 */
export interface PromptInput {
  readonly element: HTMLElement
  readonly value: string
  readonly selectionStart: number
  readonly selectionEnd: number
  readonly disabled: boolean
  readonly composing: boolean
  focus(options?: FocusOptions): void
  setSelectionRange(start: number, end: number): void
  edit(value: string, selection?: { start: number; end: number }): void
  insertText(text: string): boolean
}

const inputs = new WeakMap<EditorView, PromptInput>()
/** Each chip's React root and last rendered tooltip metadata; reused in place across caret and catalogue updates. */
const glyphs = new WeakMap<HTMLElement, { root: Root; tip: string; hint: string }>()

/** The prompt input drawn at or inside `element`, for code that finds the input in the page rather than by its ref. */
export function promptInputOf(element: Element | null | undefined): PromptInput | undefined {
  if (!element) return undefined
  const editor = element.closest('.cm-editor') ?? element.querySelector('.cm-editor')
  const view = editor instanceof HTMLElement ? EditorView.findFromDOM(editor) : null
  return view ? inputs.get(view) : undefined
}

interface ChipSource {
  catalogue: PromptCatalogue
  refs: readonly FileMention[]
  /** What a command takes, shown after it while nothing follows. */
  hint?: string | undefined
  openReference?: ((token: string) => void) | undefined
}

// CodeMirror keeps the initial extension as long as the editor exists. Chips need labels, never the
// command handlers that close over the full shell (including the previous session's history).
function chipSource(
  { catalogue, refs, hint, openReference }: Pick<PromptEditorProps, 'catalogue' | 'refs' | 'hint' | 'openReference'>,
  invokeOpenReference: (token: string) => void,
): ChipSource {
  const actions = catalogue.actions?.map(({ name, description, inputHint }) => ({
    name,
    ...(description ? { description } : {}),
    ...(inputHint ? { inputHint } : {}),
  }))
  return {
    catalogue: { ...catalogue, actions },
    refs: refs ?? [],
    hint,
    openReference: openReference ? invokeOpenReference : undefined,
  }
}

function initialSource(source: ChipSource) {
  return sourceField.init(() => source)
}

const setSource = StateEffect.define<ChipSource>()
const sourceField = StateField.define<ChipSource>({
  create: () => ({ catalogue: {}, refs: [] }),
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setSource)) return effect.value
    return value
  },
})

/** A change that came from the draft outside the input (a restore, a send, another device's words), not from typing. */
const outside = Annotation.define<boolean>()

class ChipWidget extends WidgetType {
  constructor(
    readonly chip: PromptChip,
    readonly token: string,
    readonly selected: boolean,
    readonly openReference?: ((token: string) => void) | undefined,
  ) {
    super()
  }
  private sameContent(other: ChipWidget): boolean {
    return (
      Boolean(other.openReference) === Boolean(this.openReference)
      && other.token === this.token
      && other.chip.kind === this.chip.kind
      && (other.chip.kind === 'image' ? other.chip.figureIssue : undefined)
        === (this.chip.kind === 'image' ? this.chip.figureIssue : undefined)
      && (other.chip.kind === 'command' ? other.chip.inputHint : undefined)
        === (this.chip.kind === 'command' ? this.chip.inputHint : undefined)
      && chipLabel(other.chip) === chipLabel(this.chip)
      && chipTip(other.chip) === chipTip(this.chip)
    )
  }
  private renderGlyph(root: Root, chip: HTMLElement): void {
    root.render(
      <>
        {chipIcon(this.chip)}
        <PromptChipTooltip anchor={chip} chip={this.chip} token={this.token} />
      </>,
    )
  }
  override eq(other: ChipWidget): boolean {
    return other.openReference === this.openReference && other.selected === this.selected && this.sameContent(other)
  }
  override updateDOM(dom: HTMLElement): boolean {
    if (dom instanceof HTMLButtonElement !== Boolean(this.openReference)) return false
    if (dom.dataset.kind !== this.chip.kind) return false
    const entry = glyphs.get(dom)
    if (!entry) return false
    const label = dom.querySelector('.prompt-chip-label')
    const spoken = dom.querySelector('.prompt-chip-token')
    if (label?.textContent !== chipLabel(this.chip) || spoken?.textContent !== chipSpokenText(this.chip, this.token)) return false
    const issue = this.chip.kind === 'image' ? this.chip.figureIssue : undefined
    if ((dom.dataset.figureIssue ?? undefined) !== issue) return false
    if (dom instanceof HTMLButtonElement) dom.onclick = () => this.openReference?.(this.token)
    if (this.selected) dom.dataset.selected = ''
    else delete dom.dataset.selected
    const nextTip = chipTip(this.chip)
    const nextHint = this.chip.kind === 'command' ? (this.chip.inputHint ?? '') : ''
    if (entry.tip !== nextTip || entry.hint !== nextHint) {
      entry.tip = nextTip
      entry.hint = nextHint
      if (nextHint) dom.dataset.hint = nextHint
      else delete dom.dataset.hint
      if (issue) dom.setAttribute('aria-label', nextTip)
      this.renderGlyph(entry.root, dom)
    }
    return true
  }
  toDOM(): HTMLElement {
    const chip = document.createElement(this.openReference ? 'button' : 'span')
    if (chip instanceof HTMLButtonElement) {
      chip.type = 'button'
      chip.onclick = () => this.openReference?.(this.token)
    }
    chip.className = 'prompt-chip'
    chip.dataset.kind = this.chip.kind
    const hint = this.chip.kind === 'command' ? (this.chip.inputHint ?? '') : ''
    if (hint) chip.dataset.hint = hint
    if (this.selected) chip.dataset.selected = ''
    const tip = chipTip(this.chip)
    if (this.chip.kind === 'image' && this.chip.figureIssue) {
      chip.dataset.figureIssue = this.chip.figureIssue
      chip.setAttribute('role', 'img')
      chip.setAttribute('aria-label', tip)
    }
    const icon = document.createElement('span')
    icon.className = 'prompt-chip-icon'
    icon.setAttribute('aria-hidden', 'true')
    const label = document.createElement('span')
    label.className = 'prompt-chip-label'
    label.setAttribute('aria-hidden', 'true')
    label.textContent = chipLabel(this.chip)
    const spoken = document.createElement('span')
    spoken.className = 'prompt-chip-token'
    spoken.textContent = chipSpokenText(this.chip, this.token)
    chip.append(icon, label, spoken)
    // The glyph box keeps its size from the start, so the line does not move when React draws into it;
    // the hover tooltip portals to document.body only while open, adding no DOM inside the editor.
    const root = createRoot(icon)
    this.renderGlyph(root, chip)
    glyphs.set(chip, { root, tip, hint })
    return chip
  }
  override destroy(dom: HTMLElement): void {
    const entry = glyphs.get(dom)
    glyphs.delete(dom)
    if (entry) queueMicrotask(() => entry.root.unmount())
  }
  /** A press on a chip puts the caret beside it, as on text. */
  override ignoreEvent(): boolean {
    return !!this.openReference
  }
}

class HintWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }
  override eq(other: HintWidget): boolean {
    return other.text === this.text
  }
  toDOM(): HTMLElement {
    const hint = document.createElement('span')
    hint.className = 'composer-command-hint'
    hint.setAttribute('aria-hidden', 'true')
    hint.textContent = escapeSecurityText(this.text)
    return hint
  }
}

interface DictationPreview {
  at: number
  text: string
}

class DictationWidget extends WidgetType {
  constructor(readonly preview: DictationPreview) {
    super()
  }
  override eq(other: DictationWidget): boolean {
    return other.preview.text === this.preview.text
  }
  override get lineBreaks(): number {
    return this.preview.text.split('\n').length - 1
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'composer-dictation-preview'
    span.setAttribute('aria-hidden', 'true')
    span.append(document.createTextNode(escapeHiddenCharacters(this.preview.text)))
    return span
  }
  override updateDOM(dom: HTMLElement): boolean {
    const text = dom.firstChild
    if (!(text instanceof Text)) return false
    const { from, to, insert } = difference(text.data, escapeHiddenCharacters(this.preview.text))
    text.replaceData(from, to - from, insert)
    return true
  }
}

const setDictationPreview = StateEffect.define<DictationPreview | undefined>()
const dictationPreviewField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setDictationPreview)) continue
      const preview = effect.value
      return preview
        ? Decoration.set(Decoration.widget({ widget: new DictationWidget(preview), side: 1 }).range(preview.at))
        : Decoration.none
    }
    return value.map(transaction.changes)
  },
  provide: field => EditorView.decorations.from(field),
})

/** A word still being typed can grow past an exact catalogue match such as @name or /short. */
const typingToken = StateField.define<{ start: number; end: number } | null>({
  create: () => null,
  update(previous, transaction) {
    const { head, empty } = transaction.newSelection.main
    if (!empty) return null
    if (!transaction.docChanged) return head === previous?.end ? previous : null
    const deleting = transaction.isUserEvent('delete')
    if (!transaction.isUserEvent('input.type') && !(deleting && previous)) return null
    const line = transaction.newDoc.lineAt(head)
    const word = /(?:^|\s)([@$/／]\S*)$/u.exec(line.text.slice(0, head - line.from))?.[1]
    if (!word) return null
    const start = head - word.length
    // Removing the pending query and its separator can leave the caret against an earlier, committed chip.
    if (deleting && previous && start !== transaction.changes.mapPos(previous.start)) return null
    return { start, end: head }
  },
})

/** The draft's chips: one replaced range per token, which the same set makes atomic for the caret and deletion. */
function chipDecorations(state: EditorState): DecorationSet {
  const { catalogue, refs, openReference } = state.field(sourceField)
  const text = state.doc.toString()
  const { from, to } = state.selection.main
  const typing = state.field(typingToken)
  const { excerpts: references, dispatches } = state.field(referenceExcerptField)
  const excerpts = [...state.field(terminalExcerptField).excerpts, ...references, ...dispatches]
  return Decoration.set(
    promptChips(text, catalogue, refs, state.field(referenceExcerptField).literal)
      .filter(chip => chip.end !== typing?.end || chip.start !== typing.start || chip.kind === 'quote' || chip.kind === 'conversation')
      .filter(chip =>
        chip.kind === 'element'
          ? references.some(block => block.title.kind === 'element' && chip.start === block.from && chip.end === block.to)
          : !excerpts.some(block => chip.start < block.to && chip.end > block.from),
      )
      .map(chip =>
        Decoration.replace({
          widget: new ChipWidget(
            chip,
            text.slice(chip.start, chip.end),
            from < to && from <= chip.start && to >= chip.end,
            chip.kind === 'conversation' ? openReference : undefined,
          ),
        }).range(chip.start, chip.end),
      ),
  )
}

const chipField = StateField.define<DecorationSet>({
  create: chipDecorations,
  update(value, transaction) {
    if (transaction.docChanged || transaction.effects.some(effect => effect.is(setSource))) return chipDecorations(transaction.state)
    if (!transaction.selection) return value
    if (transaction.startState.field(typingToken) !== transaction.state.field(typingToken)) return chipDecorations(transaction.state)
    // Collapsed caret movement never changes a chip's selected state; skip re-scanning the draft.
    if (value.size && (!transaction.startState.selection.main.empty || !transaction.state.selection.main.empty))
      return chipDecorations(transaction.state)
    return value
  },
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
})

/** Add the separator the wire format needs when a person's edit would attach new prose to an intact reference. */
const keepChipBoundaries = EditorState.transactionFilter.of(transaction => {
  if (
    !transaction.docChanged
    || transaction.isUserEvent('input.complete')
    || !(transaction.isUserEvent('input') || transaction.isUserEvent('delete'))
  )
    return transaction
  const chips = transaction.startState.field(chipField)
  const { dispatches } = transaction.startState.field(referenceExcerptField)
  const separators: ChangeSpec[] = []
  transaction.changes.iterChangedRanges((from, to, newFrom, newTo) => {
    let before = '',
      after = ''
    chips.between(from, to, (start, end, decoration) => {
      const widget = decoration.spec.widget
      if (!(widget instanceof ChipWidget)) return
      if (widget.chip.kind === 'image') return
      const quote = widget.chip.kind === 'quote'
      if (end === from) {
        const next = transaction.newDoc.sliceString(newFrom, newFrom + 3)
        if (quote) {
          if (!widget.token.endsWith('\n\n') && next && (!next.startsWith('\n') || next.startsWith('\n> '))) before = '\n\n'
        } else if (/^\S/u.test(next)) before = ' '
      }
      if (start === to && newTo > 0) {
        const previous = transaction.newDoc.sliceString(newTo - 1, newTo)
        if (quote && previous !== '\n') after = '\n'
        // Harness commands and /skill:name only have meaning at the head of a message.
        else if (!quote && !/^[/／]/u.test(widget.token) && /\S/u.test(previous)) after = ' '
      }
    })
    for (const block of dispatches) {
      if (block.to === from && newFrom < transaction.newDoc.length && transaction.newDoc.lineAt(newFrom).to !== newFrom) before = '\n'
      if (block.from === to && newTo > 0 && transaction.newDoc.lineAt(newTo).from !== newTo) after = '\n'
    }
    if (before && after && newFrom === newTo) {
      separators.push({ from: newFrom, insert: before === ' ' ? after : before })
    } else {
      if (before) separators.push({ from: newFrom, insert: before })
      if (after) separators.push({ from: newTo, insert: after })
    }
  })
  return separators.length ? [transaction, { changes: separators, sequential: true }] : transaction
})

/** Completion reads editable text at a single caret, outside already-rendered chips and source excerpts. */
function completionCaret(state: EditorState): number | null {
  const { head, empty } = state.selection.main
  if (!empty || state.field(pendingReferences).some(item => item.from < head && head <= item.to)) return null
  const quoted = (excerpt: { from: number; to: number }) => excerpt.from < head && head <= excerpt.to
  if (state.field(terminalExcerptField).excerpts.some(quoted) || state.field(referenceExcerptField).literal.some(quoted)) return null
  let caret: number | null = head
  state.field(chipField).between(head, head, (from, to) => {
    if (from < head && head <= to) caret = null
  })
  return caret
}

const urlMark = Decoration.mark({ class: 'prompt-url' })
const urlHighlights = EditorView.decorations.compute(['doc'], state => {
  const text = state.doc.toString()
  if (!text.includes('://')) return Decoration.none
  const prose = text.includes('```') ? fencedParts(text).filter(part => part.kind === 'text') : [{ text, from: 0 }]
  return Decoration.set(prose.flatMap(part => webLinks(part.text).map(link => urlMark.range(part.from + link.start, part.from + link.end))))
})

const hintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    if (!transaction.docChanged && !transaction.effects.some(effect => effect.is(setSource))) return value
    const hint = transaction.state.field(sourceField).hint
    if (!hint) return value.size ? Decoration.none : value
    return Decoration.set(Decoration.widget({ widget: new HintWidget(hint), side: 1 }).range(transaction.state.doc.length))
  },
  provide: field => EditorView.decorations.from(field),
})

/**
 * CodeMirror's own look stands down: the page's type, colours and padding (set as custom properties on
 * `.composer-input` in composer.css) and the platform's caret and selection, since no selection layer is drawn.
 * While content fits within `--prompt-max-height`, both axes clip so CSS height transitions never establish a
 * transient scroll container; `[data-scrollable]` enables vertical scrolling together with inline-end padding
 * compensation for `--ui-scrollbar-gutter` so line wrapping stays fixed across the scroll threshold.
 */
const look = EditorView.theme({
  '&': { color: 'inherit', fontSize: 'inherit', lineHeight: 'inherit' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: 'inherit',
    overflowX: 'clip',
    overflowY: 'clip',
    maxHeight: 'var(--prompt-max-height, 232px)',
  },
  '.cm-scroller[data-scrollable]': {
    overflowX: 'hidden',
    overflowY: 'auto',
  },
  '.cm-content': {
    padding: 'var(--prompt-padding, 16px 16px 8px)',
    minHeight: 'var(--prompt-min-height, auto)',
    caretColor: 'var(--ink)',
  },
  '.cm-scroller[data-scrollable] > .cm-content': {
    paddingInlineEnd: 'max(0px, calc(var(--prompt-padding-end, var(--sp-16, 16px)) - var(--ui-scrollbar-gutter, 0px)))',
  },
  '.cm-line': { padding: 'var(--prompt-line-padding, 0)' },
  '.cm-placeholder': { color: 'var(--muted)' },
})

const keys = keymap.of([
  { key: 'Enter', run: insertNewline, shift: insertNewline },
  { key: 'Alt-Enter', run: insertNewline },
  ...historyKeymap,
  ...standardKeymap.filter(binding => binding.key !== 'Enter'),
])

interface HeightFit {
  height: number
  scrollable: boolean
}

/**
 * The input grows with its lines up to its maximum and then scrolls. The scroller's height is set from the content's,
 * so it can move over the motion token (composer.css) instead of jumping; under reduced motion it jumps. Scrolling is
 * only enabled once content truly exceeds `maxHeight`, preventing transient scrollbars and text reflow mid-transition.
 */
function fitHeight(view: EditorView) {
  view.requestMeasure({
    key: fitHeight,
    read: (): HeightFit | null => {
      const contentHeight = view.contentDOM.getBoundingClientRect().height
      if (!(contentHeight > 0)) return null
      const max = Number.parseFloat(getComputedStyle(view.scrollDOM).maxHeight)
      const hasMax = Number.isFinite(max) && max > 0
      // Require > 1px overflow so fractional maxHeight values (e.g. 24dvh) never flip scrollable without a real scrollbar.
      const scrollable = hasMax && contentHeight > max + 1
      // Ceil just below integer boundaries so fractional zoom/font metrics never clip a subpixel under overflow: clip.
      const natural = Math.ceil(contentHeight - 0.05)
      const height = hasMax ? Math.min(natural, max) : natural
      return { height, scrollable }
    },
    write: measured => {
      if (!measured) return
      const { scrollDOM } = view
      const { height, scrollable } = measured
      const next = `${height}px`
      if (scrollDOM.style.height !== next) scrollDOM.style.height = next
      const hadScrollable = scrollDOM.hasAttribute('data-scrollable')
      if (scrollable !== hadScrollable) {
        if (scrollable) scrollDOM.setAttribute('data-scrollable', '')
        else scrollDOM.removeAttribute('data-scrollable')
      }
      if (!scrollable && scrollDOM.scrollTop !== 0) scrollDOM.scrollTop = 0
    },
  })
}

/** The smallest change that turns `from` into `to`, so the caret outside it stays where it was. */
function difference(from: string, to: string) {
  let start = 0
  while (start < from.length && start < to.length && from[start] === to[start]) start++
  let end = 0
  while (end < from.length - start && end < to.length - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) }
}

function insertText(view: EditorView, text: string): boolean {
  if (view.state.readOnly) return false
  if (text) {
    view.dispatch(view.state.replaceSelection(text), {
      scrollIntoView: true,
      userEvent: 'input.paste',
      annotations: isolateHistory.of('full'),
    })
  }
  return true
}

interface Attributes {
  label: string
  autocomplete?: 'list' | undefined
  controls?: string | undefined
  activeDescendant?: string | undefined
}

export interface PromptEditorProps {
  inputRef: RefObject<PromptInput | null>
  value: string
  /** Every change the person makes, with the caret after it. */
  onChange(value: string, completionCaret: number | null): void
  /** Completion eligibility at mount, on selection changes and when the reference catalogue changes. */
  onCaret?(completionCaret: number | null, value: string): void
  catalogue: PromptCatalogue
  refs?: readonly FileMention[] | undefined
  hint?: string | undefined
  dictationPreview?: DictationPreview | undefined
  attributes: Attributes
  placeholder: string
  disabled: boolean
  /** Runs before the editor's own keys (menus, send, Esc); true when it took the key. */
  onKeyDown?(event: KeyboardEvent): boolean
  openReference?: ((token: string) => void) | undefined
  /** Runs before the editor's own paste; true when it took the clipboard (files go to attachments). */
  onPaste?(event: ClipboardEvent): boolean
}

/**
 * The message input: a CodeMirror view whose document is the draft itself. Known tokens are drawn as chips (replaced
 * ranges computed from the text, never stored), and the same ranges are atomic, so arrows, Backspace, Delete and a
 * selection take a chip whole while the draft stays the text the Host reads.
 */
export function PromptEditor(props: PromptEditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const inputHandle = useRef<PromptInput | null>(null)
  const latest = useRef(props)
  latest.current = props
  const compartments = useRef({
    attributes: new Compartment(),
    editable: new Compartment(),
    placeholder: new Compartment(),
    history: new Compartment(),
  })
  const invokeOpenReference = useRef((token: string) => {
    latest.current.openReference?.(token)
  })
  const applied = useRef<{ attributes: Attributes; disabled: boolean; placeholder: string; source: SourceSnapshot }>({
    attributes: { ...props.attributes },
    disabled: props.disabled,
    placeholder: props.placeholder,
    source: sourceSnapshot(props),
  })
  const appliedPreview = useRef<DictationPreview | undefined>(undefined)

  useLayoutEffect(() => {
    const parent = host.current
    if (!parent) return undefined
    let disposed = false
    const { attributes, editable, placeholder, history: undo } = compartments.current
    const initial = latest.current
    // The ClipboardEvent has the text but no modifiers. A keyboard paste arrives before the keys are released.
    let plainPaste = false
    let desktopPasteUntil = 0
    const clearPlainPaste = () => {
      plainPaste = false
    }
    const clearPaste = () => {
      clearPlainPaste()
      desktopPasteUntil = 0
    }
    const editor: EditorView = new EditorView({
      parent,
      state: EditorState.create({
        doc: initial.value,
        selection: { anchor: initial.value.length },
        extensions: [
          initialSource(chipSource(initial, invokeOpenReference.current)),
          browserExcerpts.compute([sourceField], state => state.field(sourceField).catalogue.browserAnchors),
          terminalExcerptField,
          referenceExcerptField,
          typingToken,
          chipField,
          pendingReferences,
          keepChipBoundaries,
          urlHighlights,
          hintField,
          dictationPreviewField,
          undo.of(history()),
          EditorView.lineWrapping,
          look,
          attributes.of(contentAttributes(initial.attributes)),
          editable.of(editability(initial.disabled)),
          placeholder.of(placeholderText(initial.placeholder)),
          EditorView.domEventObservers({ blur: clearPaste, contextmenu: clearPaste, pointerdown: clearPaste }),
          Prec.highest(
            EditorView.domEventHandlers({
              keydown: event => {
                const handled = latest.current.onKeyDown?.(event) ?? false
                if (handled || event.defaultPrevented) clearPlainPaste()
                return handled
              },
              paste: (event, activeView) => {
                const text = plainPaste || desktopPasteUntil > performance.now() ? event.clipboardData?.getData('text/plain') : undefined
                clearPaste()
                if (activeView.state.readOnly) return true
                return text ? insertText(activeView, text) : (latest.current.onPaste?.(event) ?? false)
              },
              // Files dropped here go to the attachments (the form's own drop handler); their bytes never become text.
              drop: event => {
                if (![...(event.dataTransfer?.types ?? [])].includes('Files')) return false
                event.preventDefault()
                return true
              },
            }),
          ),
          keys,
          EditorView.updateListener.of(update => {
            if (update.heightChanged || update.geometryChanged) fitHeight(update.view)
            const external = update.transactions.some(transaction => transaction.annotation(outside))
            if (update.docChanged && !external) latest.current.onChange(update.state.doc.toString(), completionCaret(update.state))
            else if (update.docChanged || update.selectionSet || update.state.field(chipField) !== update.startState.field(chipField)) {
              latest.current.onCaret?.(completionCaret(update.state), update.state.doc.toString())
            }
          }),
        ],
      }),
    })
    // CodeMirror suppresses the first key after compositionend in WebKit. Observe the modifier here without
    // handling the key, so IME confirmation still follows CodeMirror's path and the paste remains a single edit.
    const rememberPaste = (event: KeyboardEvent) => {
      clearPaste()
      plainPaste =
        event.shiftKey
        && event.metaKey !== event.ctrlKey
        && !event.defaultPrevented
        && !event.isComposing
        && !editor.compositionStarted
        && event.keyCode !== 229
        && (!event.altKey || event.metaKey)
        && (event.key.toLowerCase() === 'v' || (event.altKey && event.metaKey && event.code === 'KeyV'))
    }
    const onPlainPaste = () => {
      // Expire the menu's intent if native paste does not produce an event (for example, with an empty clipboard).
      desktopPasteUntil = performance.now() + 500
    }
    // Viewport height changes update dvh-based `--prompt-max-height` without changing the inline `height` of `.cm-scroller`.
    const onWindowResize = () => fitHeight(editor)
    editor.contentDOM.addEventListener('keydown', rememberPaste, true)
    editor.contentDOM.addEventListener('keyup', clearPlainPaste, true)
    editor.contentDOM.addEventListener('latch:plain-paste', onPlainPaste)
    window.addEventListener('resize', onWindowResize, { passive: true })
    applied.current = {
      attributes: { ...initial.attributes },
      disabled: initial.disabled,
      placeholder: initial.placeholder,
      source: sourceSnapshot(initial),
    }
    const input: PromptInput = {
      get element() {
        return editor.contentDOM
      },
      get value() {
        return editor.state.doc.toString()
      },
      get selectionStart() {
        return editor.state.selection.main.from
      },
      get selectionEnd() {
        return editor.state.selection.main.to
      },
      get disabled() {
        return editor.state.readOnly
      },
      get composing() {
        return editor.compositionStarted
      },
      focus: () => editor.focus(),
      setSelectionRange(start, end) {
        const length = editor.state.doc.length
        editor.dispatch({ selection: { anchor: Math.min(start, length), head: Math.min(end, length) }, scrollIntoView: true })
      },
      edit(value, selection) {
        const change = difference(editor.state.doc.toString(), value)
        const caret = selection ?? { start: change.from + change.insert.length, end: change.from + change.insert.length }
        editor.dispatch({
          changes: change,
          selection: { anchor: Math.min(caret.start, value.length), head: Math.min(caret.end, value.length) },
          scrollIntoView: true,
          userEvent: 'input.complete',
          // Its own step of undo: never joined with the typing just before it or the deleting just after.
          annotations: isolateHistory.of('full'),
        })
      },
      insertText: text => insertText(editor, text),
    }
    fitHeight(editor)
    // Once the face has loaded the lines may wrap elsewhere. (A test DOM may have no font set.)
    void document.fonts?.ready.then(() => {
      if (!disposed) fitHeight(editor)
    })
    inputs.set(editor, input)
    view.current = editor
    inputHandle.current = input
    latest.current.inputRef.current = input
    latest.current.onCaret?.(completionCaret(editor.state), editor.state.doc.toString())
    return () => {
      disposed = true
      if (latest.current.inputRef.current === input) latest.current.inputRef.current = null
      inputHandle.current = null
      view.current = null
      editor.contentDOM.removeEventListener('keydown', rememberPaste, true)
      editor.contentDOM.removeEventListener('keyup', clearPlainPaste, true)
      editor.contentDOM.removeEventListener('latch:plain-paste', onPlainPaste)
      window.removeEventListener('resize', onWindowResize)
      editor.destroy()
    }
  }, [])

  // Keep `inputRef` pointing at the live editor if a parent switches refs without unmounting the composer.
  useLayoutEffect(() => {
    const input = inputHandle.current
    if (!input) return undefined
    const target = props.inputRef
    target.current = input
    return () => {
      if (target.current === input) target.current = null
    }
  }, [props.inputRef])

  // The draft changed outside the input: the change is applied where it differs, so a caret elsewhere stays, and the
  // input's undo starts again, so ⌘Z never brings back a sent message or another session's draft.
  useLayoutEffect(() => {
    const editor = view.current
    if (!editor || editor.state.doc.toString() === props.value) return
    const { history: undo } = compartments.current
    // Into an empty input (a recalled or restored message) the caret goes to the end, as a textarea's would; text put in
    // where the caret stands (a Latch action completing its own word) leaves the caret after it. Elsewhere it stays.
    const change = difference(editor.state.doc.toString(), props.value)
    const { main } = editor.state.selection
    const caret =
      editor.state.doc.length === 0
        ? props.value.length
        : main.empty && main.head >= change.from && main.head <= change.to
          ? change.from + change.insert.length
          : undefined
    // Two states clear the old history field. Publish them as one view update so a sent draft
    // cannot be undone and plugins never see a partially reset input.
    const cleared = editor.state.update({
      changes: change,
      ...(caret === undefined ? {} : { selection: { anchor: caret } }),
      effects: undo.reconfigure([]),
      annotations: [outside.of(true), Transaction.addToHistory.of(false)],
    })
    const restored = cleared.state.update({ effects: undo.reconfigure(history()), annotations: outside.of(true) })
    editor.update([cleared, restored])
  }, [props.value])

  const {
    attributes: propAttributes,
    disabled: propDisabled,
    placeholder: propPlaceholder,
    catalogue: propCatalogue,
    refs: propRefs,
    hint: propHint,
    openReference: propOpenReference,
  } = props

  useLayoutEffect(() => {
    const editor = view.current
    if (!editor) return
    const { attributes, editable, placeholder } = compartments.current
    const done = applied.current
    const effects: StateEffect<unknown>[] = []
    const attributesChanged = !attributesEqual(done.attributes, propAttributes)
    if (attributesChanged) effects.push(attributes.reconfigure(contentAttributes(propAttributes)))
    if (propDisabled !== done.disabled) effects.push(editable.reconfigure(editability(propDisabled)))
    if (propPlaceholder !== done.placeholder) effects.push(placeholder.reconfigure(placeholderText(propPlaceholder)))
    const nextSourceInput = { catalogue: propCatalogue, refs: propRefs, hint: propHint, openReference: propOpenReference }
    const nextSource = sourceSnapshot(nextSourceInput)
    const sourceChanged = !sameSource(done.source, nextSource)
    if (sourceChanged) effects.push(setSource.of(chipSource(nextSourceInput, invokeOpenReference.current)))
    // Always advance the snapshot to the latest structurally-equal references so future renders hit O(1) pointer checks
    // and never pin stale catalogue arrays or closures from earlier renders.
    applied.current = {
      attributes: attributesChanged ? { ...propAttributes } : done.attributes,
      disabled: propDisabled,
      placeholder: propPlaceholder,
      source: nextSource,
    }
    if (!effects.length) return
    editor.dispatch({ effects })
  }, [propAttributes, propDisabled, propPlaceholder, propCatalogue, propRefs, propHint, propOpenReference])

  useLayoutEffect(() => {
    const editor = view.current
    if (!editor) return
    const update = () => {
      const preview = latest.current.dictationPreview
      const previous = appliedPreview.current
      if (preview?.at === previous?.at && preview?.text === previous?.text) return
      if (editor.compositionStarted) return
      appliedPreview.current = preview
      editor.dispatch({ effects: setDictationPreview.of(preview) })
      fitHeight(editor)
    }
    update()
    // CodeMirror processes the last IME input before we redraw the decoration.
    let frame: number | undefined
    const compositionEnd = () => {
      frame = requestAnimationFrame(update)
    }
    editor.contentDOM.addEventListener('compositionend', compositionEnd)
    return () => {
      editor.contentDOM.removeEventListener('compositionend', compositionEnd)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [props.dictationPreview?.at, props.dictationPreview?.text])

  return <div ref={host} className="prompt-editor" />
}

interface SourceSnapshot {
  commands: PromptCatalogue['commands']
  skills: PromptCatalogue['skills']
  actions: PromptCatalogue['actions']
  members: PromptCatalogue['members']
  figureIssues: PromptCatalogue['figureIssues']
  browserAnchors: PromptCatalogue['browserAnchors']
  refs: PromptEditorProps['refs']
  hint: PromptEditorProps['hint']
  hasOpenReference: boolean
}

function sourceSnapshot({
  catalogue,
  refs,
  hint,
  openReference,
}: Pick<PromptEditorProps, 'catalogue' | 'refs' | 'hint' | 'openReference'>): SourceSnapshot {
  return {
    commands: catalogue.commands,
    skills: catalogue.skills,
    actions: catalogue.actions,
    members: catalogue.members,
    figureIssues: catalogue.figureIssues,
    browserAnchors: catalogue.browserAnchors,
    refs,
    hint,
    hasOpenReference: Boolean(openReference),
  }
}

function attributesEqual(a: Attributes, b: Attributes): boolean {
  return a.label === b.label && a.autocomplete === b.autocomplete && a.controls === b.controls && a.activeDescendant === b.activeDescendant
}

function sameList<T>(a: readonly T[] | undefined, b: readonly T[] | undefined, eq: (x: T, y: T) => boolean): boolean {
  if (a === b) return true
  const aLen = a?.length ?? 0
  const bLen = b?.length ?? 0
  if (aLen !== bLen) return false
  for (let i = 0; i < aLen; i++) {
    if (!eq(a![i]!, b![i]!)) return false
  }
  return true
}

function sameFigureIssues(a: PromptCatalogue['figureIssues'], b: PromptCatalogue['figureIssues']): boolean {
  if (a === b) return true
  const aKeys = a ? Object.keys(a) : []
  const bKeys = b ? Object.keys(b) : []
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    const left = a![key]
    const right = b?.[key]
    if (!left || !right || left.kind !== right.kind || left.message !== right.message) return false
  }
  return true
}

/** What decides the chips, without the members' marks (new elements on every render) beyond what they say. */
function sameSource(a: SourceSnapshot, b: SourceSnapshot): boolean {
  return (
    a.hint === b.hint
    && a.hasOpenReference === b.hasOpenReference
    && sameList(
      a.commands,
      b.commands,
      (x, y) => x.name === y.name && x.description === y.description && x.inputHint === y.inputHint && x.inline === y.inline,
    )
    && sameList(a.skills, b.skills, (x, y) => x.invocation === y.invocation && x.name === y.name && x.description === y.description)
    && sameList(a.actions, b.actions, (x, y) => x.name === y.name && x.description === y.description && x.inputHint === y.inputHint)
    && sameList(a.members, b.members, (x, y) => x.token === y.token && x.name === y.name && x.title === y.title)
    && sameFigureIssues(a.figureIssues, b.figureIssues)
    && sameList(a.browserAnchors, b.browserAnchors, (x, y) => x.text === y.text && x.label === y.label && x.hasNote === y.hasNote)
    && sameList(a.refs, b.refs, (x, y) => x.root === y.root && x.path === y.path && x.directory === y.directory)
  )
}

/**
 * A prose field, not a code editor: spelling, autocorrect and capitalisation as a textarea has them, and the combobox
 * attributes of the @ and slash lists.
 */
function contentAttributes(attributes: Attributes): Extension {
  return EditorView.contentAttributes.of({
    'aria-label': attributes.label,
    'aria-multiline': 'true',
    spellcheck: 'true',
    autocorrect: 'on',
    autocapitalize: 'sentences',
    translate: 'yes',
    ...(attributes.autocomplete ? { 'aria-autocomplete': attributes.autocomplete } : {}),
    ...(attributes.controls ? { 'aria-controls': attributes.controls } : {}),
    ...(attributes.activeDescendant ? { 'aria-activedescendant': attributes.activeDescendant } : {}),
  })
}

function editability(disabled: boolean): Extension {
  return [
    EditorView.editable.of(!disabled),
    EditorState.readOnly.of(disabled),
    ...(disabled ? [EditorView.contentAttributes.of({ 'aria-disabled': 'true' })] : []),
  ]
}
