// @vitest-environment happy-dom
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorView } from '@codemirror/view'
import type { FileMention, SessionSkill } from '@latch-code/protocol'
import { PromptEditor, promptInputOf, type PromptEditorProps, type PromptInput } from '../src/composer/PromptEditor.tsx'
import type { PromptCatalogue } from '../src/composer/prompt-tokens.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
if (!('showPopover' in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { showPopover: vi.fn(), hidePopover: vi.fn() })

const catalogue: PromptCatalogue = {
  commands: [{ name: 'compact', description: '压缩上下文', inputHint: '[重点]' }],
  skills: [{ name: 'lark-apps', invocation: '$lark-apps', description: '飞书应用' }] satisfies SessionSkill[],
  members: [
    { token: '@输出-1', name: '输出一', title: '列出改动' },
    { token: '@输出-4', name: '输出四', title: '核对接口' },
  ],
}
/** ⌘ on a Mac, Ctrl elsewhere, as CodeMirror reads `Mod`. */
const mod = /Mac/u.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
const refs: FileMention[] = [{ root: 'default', path: 'src/vitest.browser.config.ts' }]

let root: Root | undefined
let host: HTMLElement | undefined
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = undefined
})

/** The editor as the composer mounts it, its draft held outside like the composer's `draft` state. */
function mount(initial: string, overrides: Partial<PromptEditorProps> = {}) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const inputRef = createRef<PromptInput>()
  const state = { draft: initial, changes: [] as string[] }
  const props = (extra: Partial<PromptEditorProps> = {}): PromptEditorProps => ({
    inputRef,
    value: state.draft,
    onChange: value => {
      state.draft = value
      state.changes.push(value)
    },
    catalogue,
    refs,
    attributes: { label: '继续对话' },
    placeholder: '输入消息',
    disabled: false,
    ...overrides,
    ...extra,
  })
  const render = (extra: Partial<PromptEditorProps> = {}) => act(() => root!.render(createElement(PromptEditor, props(extra))))
  render()
  const view = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
  const chips = () =>
    [...host!.querySelectorAll<HTMLElement>('.prompt-chip')].map(chip => [
      chip.dataset.kind,
      chip.querySelector('.prompt-chip-label')!.textContent,
    ])
  const key = (pressed: string, init: KeyboardEventInit = {}, type = 'keydown') =>
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent(type, { key: pressed, bubbles: true, cancelable: true, ...init }))
    })
  const paste = (text: string, file?: File) => {
    const data = new DataTransfer()
    if (text) data.setData('text/plain', text)
    if (file) data.items.add(file)
    act(() => {
      view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
  }
  return { state, view, input: () => inputRef.current!, chips, key, paste, render }
}

describe('dispatch cards in the prompt editor', () => {
  const verify = '请先核对所选项目和执行方式，如有不符请先问我。完成后汇总结果和证据，等我确认交付。'
  const solo = ['请在项目 "收银台" (checkout) 派出一个代码会话。', '任务目标\n修复重复扣款', verify].join('\n\n')
  const team = [
    '请在项目 "收银台" (checkout) 按团队编制 "审阅组" (tpr_abcdefghijklmnopqrstuv) 派发任务，保留全部角色和前置依赖。',
    '任务目标\n请 @输出-1 核对支付流程',
    '验收要求\n覆盖超时重试',
    verify,
  ].join('\n\n')

  it.each([
    ['solo', solo],
    ['team', team],
  ])('keeps the %s instructions intact behind one card and removes them in one undoable edit', (_, draft) => {
    const { view, input, chips, key } = mount(draft)
    const cards = () => view.contentDOM.querySelectorAll('.dispatch-draft-card')
    expect(cards()).toHaveLength(1)
    expect(view.contentDOM.textContent).toContain('收银台')
    expect(view.contentDOM.textContent).not.toContain('请在项目')
    expect(view.contentDOM.textContent).not.toContain('tpr_')
    expect(chips()).toEqual([])
    expect(input().value).toBe(draft)
    act(() => input().setSelectionRange(draft.length, draft.length))
    key('Backspace')
    expect(input().value).toBe('')
    expect(cards()).toHaveLength(0)
    key('z', mod)
    expect(input().value).toBe(draft)
    expect(cards()).toHaveLength(1)
    act(() => input().setSelectionRange(0, 0))
    key('Delete')
    expect(input().value).toBe('')
  })

  it('keeps typing on both sides outside the card and treats a member name inside as literal text', () => {
    const { view, input, chips } = mount(team)
    const type = (text: string) => act(() => view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' }))
    type('补充')
    act(() => input().setSelectionRange(0, 0))
    type('前文')
    expect(input().value.split(/\n+/u)).toEqual(['前文', ...team.split(/\n+/u), '补充'])
    expect(input().value).toContain(team)
    expect(view.contentDOM.querySelectorAll('.dispatch-draft-card')).toHaveLength(1)
    expect(chips()).toEqual([])
  })

  it.each([
    ['similar prose', solo.replace('派出一个代码会话。', '派出一个代码会话？')],
    ['incomplete draft', solo.slice(0, -verify.length)],
    ['fenced example', ['```text', solo, '```'].join('\n')],
  ])('leaves a %s as ordinary editable text', (_, text) => {
    const { view, input } = mount(text)
    expect(view.contentDOM.querySelector('.dispatch-draft-card')).toBeNull()
    expect(view.contentDOM.textContent).toContain('请在项目')
    expect(input().value).toBe(text)
  })
})

describe('the prompt editor', () => {
  it('colours a web address as editable text, preserving code and undo', () => {
    const address = 'https://example.com/sets/42'
    const text = ['查看 ' + address + '。', '```text', address, '```'].join('\n')
    const { view, input, key } = mount(text)
    const highlights = () => [...view.contentDOM.querySelectorAll('.prompt-url')].map(mark => mark.textContent)
    expect(highlights()).toEqual([address])
    expect(view.contentDOM.querySelector('a')).toBeNull()
    act(() => input().setSelectionRange(text.indexOf('。'), text.indexOf('。')))
    key('Backspace')
    expect(highlights()).toEqual([address.slice(0, -1)])
    expect(input().value).toBe(text.replace('42。', '4。'))
    key('z', mod)
    expect(input().value).toBe(text)
  })

  it('keeps a terminal error editable with its indentation and literal tokens, while hiding its Markdown delimiters', () => {
    const draft = [
      '请用 $lark-apps 检查',
      '终端 1 · 最近报错',
      '```text',
      'TypeError: $lark-apps',
      '    at render (app.ts:5:2)',
      '```',
      '再试一次',
    ].join('\n')
    const { view, input, state, render, key, chips } = mount(draft)
    expect(view.contentDOM.querySelector('.terminal-excerpt-heading')?.textContent).toBe('终端 1 · 最近报错')
    expect(view.contentDOM.querySelector('.terminal-excerpt-detail')?.textContent).toBe('    at render (app.ts:5:2)')
    expect(view.contentDOM.textContent).not.toContain('```')
    expect(chips()).toEqual([['skill', 'lark-apps']])
    expect(input().value).toBe(draft)
    const index = draft.indexOf('render')
    act(() => view.dispatch({ changes: { from: index, to: index + 6, insert: 'load' }, userEvent: 'input.type' }))
    expect(input().value).toBe(draft.replace('render', 'load'))
    key('z', mod)
    expect(input().value).toBe(draft)
    state.draft = '另一个草稿'
    render()
    expect(view.contentDOM.querySelector('.terminal-excerpt')).toBeNull()
  })

  it('removes only the chosen terminal block after preceding edits and restores it with one undo', () => {
    const excerpt = '终端 1\n```text\nfirst output\n```\n'
    const { view, input, key } = mount(excerpt + '说明\n' + excerpt + '结尾')
    act(() => view.dispatch({ changes: { from: 0, insert: '前言\n' } }))
    const before = input().value
    const buttons = view.contentDOM.querySelectorAll<HTMLButtonElement>('button.terminal-excerpt-remove')
    expect(buttons).toHaveLength(2)
    act(() => buttons[1]!.click())
    expect(input().value).toBe('前言\n' + excerpt + '说明\n结尾')
    key('z', mod)
    expect(input().value).toBe(before)
  })

  it('renders SSH and named-computer terminal excerpts as terminal cards with prompt/URL tokens and literal @/$ text', () => {
    const draft = [
      'SSH · devbox-gpu · 终端 2',
      '```text',
      'zengwenjie.paq@n37-028-098:~/Workspaces/ml-trainer$ npm run dev $lark-apps',
      '  VITE v6.2.0  ready in 148 ms',
      '  ➜  Local:   http://localhost:5173/',
      '  Authorization: Bearer [已隐藏]',
      '```',
    ].join('\n')
    const { view, input, chips } = mount(draft)
    expect(view.contentDOM.querySelector('.terminal-excerpt-heading')?.textContent).toBe('SSH · devbox-gpu · 终端 2')
    expect(view.contentDOM.querySelector('.terminal-excerpt-user')?.textContent).toBe('zengwenjie.paq@n37-028-098')
    expect(view.contentDOM.querySelector('.terminal-excerpt-cwd')?.textContent).toBe('~/Workspaces/ml-trainer')
    expect(view.contentDOM.querySelector('.terminal-excerpt-addr')?.textContent).toBe('http://localhost:5173/')
    expect(view.contentDOM.querySelector('.terminal-excerpt-redacted')?.textContent).toBe('[已隐藏]')
    // Indented non-stack CLI output must stay normal ink rather than dimming as a stack detail line.
    expect(view.contentDOM.querySelector('.terminal-excerpt-detail')).toBeNull()
    // Neither `zengwenjie.paq@n37-028-098` nor `$lark-apps` inside the SSH terminal output turns into a prompt chip.
    expect(chips()).toEqual([])
    expect(view.contentDOM.textContent).not.toContain('```')
    expect(input().value).toBe(draft)
  })

  it('holds the draft as its document and draws every kind of token as a chip, in Chinese and over lines', () => {
    const text = '/compact 看看 @src 和 @default:src/vitest.browser.config.ts\n请 @输出-1 @输出-4 用 $lark-apps 检查\n\n结尾 $lark-apps。'
    const { view, input, chips } = mount(text)
    expect(view.state.doc.toString()).toBe(text)
    expect(input().value).toBe(text)
    expect(chips()).toEqual([
      ['command', 'compact'],
      ['file', 'vitest.browser.config.ts'],
      ['member', '输出一'],
      ['member', '输出四'],
      ['skill', 'lark-apps'],
    ])
    const commandChip = host!.querySelector<HTMLElement>('.prompt-chip[data-kind="command"]')!
    expect(commandChip.hasAttribute('title')).toBe(false)
    expect(commandChip.querySelector('svg.prompt-chip-slash')).not.toBeNull()
    const file = host!.querySelector<HTMLElement>('.prompt-chip[data-kind="file"]')!
    expect(file.hasAttribute('title')).toBe(false)
    // Assistive technology reads the token as written; the name it shows is decoration.
    expect(file.querySelector('.prompt-chip-token')!.textContent).toBe('@default:src/vitest.browser.config.ts')
    expect(file.querySelector('.prompt-chip-label')!.getAttribute('aria-hidden')).toBe('true')
    vi.useFakeTimers()
    try {
      act(() => {
        commandChip.dispatchEvent(new PointerEvent('pointerenter', { clientX: 24, clientY: 24, pointerType: 'mouse' }))
        vi.advanceTimersByTime(450)
      })
      const tip = document.body.querySelector<HTMLElement>('.ui-tooltip[data-variant="preview"]')
      expect(tip?.querySelector('.prompt-chip-card-code')?.textContent).toBe('/compact')
      expect(tip?.querySelector('.prompt-chip-card-hint')?.textContent).toBe('[重点]')
      expect(tip?.querySelector('.prompt-chip-card-body')?.textContent).toBe('压缩上下文')
      // The portaled card never enters the editor's own document text.
      expect(view.contentDOM.textContent).not.toContain('压缩上下文')
      act(() => {
        commandChip.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }))
        vi.advanceTimersByTime(250)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(view.contentDOM.getAttribute('role')).toBe('textbox')
    expect(view.contentDOM.getAttribute('aria-label')).toBe('继续对话')
    expect(view.contentDOM.getAttribute('aria-multiline')).toBe('true')
    expect(view.contentDOM.getAttribute('spellcheck')).toBe('true')
    expect(view.contentDOM.getAttribute('autocorrect')).toBe('on')
  })

  it('draws a chip once the catalogue arrives after the text', () => {
    const { chips, render } = mount('请用 $lark-apps 写', { catalogue: {}, refs: [] })
    expect(chips()).toEqual([])
    render({ catalogue, refs })
    expect(chips()).toEqual([['skill', 'lark-apps']])
  })

  it('takes a chip whole with Backspace and Delete, and one undo brings it back', () => {
    const text = '请用 $lark-apps 写'
    const end = text.indexOf(' 写')
    const { view, state, key, chips } = mount(text)
    act(() => view.dispatch({ selection: { anchor: end } }))
    key('Backspace')
    expect(state.draft).toBe('请用  写')
    expect(chips()).toEqual([])
    key('z', mod)
    expect(state.draft).toBe(text)
    expect(chips()).toEqual([['skill', 'lark-apps']])
    act(() => view.dispatch({ selection: { anchor: text.indexOf('$') } }))
    key('Delete')
    expect(state.draft).toBe('请用  写')
  })

  it('keeps new words outside an applied chip even before its trailing space', () => {
    const onCaret = vi.fn()
    const { view, chips, input, key } = mount('前言 @输出-4 后文', { onCaret })
    const type = (text: string) => act(() => view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' }))
    act(() => input().setSelectionRange(8, 8))
    expect(onCaret).toHaveBeenLastCalledWith(null, '前言 @输出-4 后文')
    type('1')
    type('1')
    expect(input().value).toBe('前言 @输出-4 11 后文')
    expect(input().selectionStart).toBe(11)
    expect(chips()).toEqual([['member', '输出四']])
    act(() => input().setSelectionRange(3, 3))
    type('左')
    expect(input().value).toBe('前言 左 @输出-4 11 后文')
    key('z', mod)
    expect(input().value).toBe('前言 @输出-4 11 后文')
  })

  it.each([
    ['@输出-4', '1', 'member'],
    ['/compact', 'ly', 'command'],
    ['$lark-apps', '-next', 'skill'],
  ])('lets a typed exact %s extend until it is committed', (short, tail, kind) => {
    const longer = short + tail
    const defs = {
      ...catalogue,
      ...(kind === 'member' ? { members: [...catalogue.members!, { token: longer, name: longer, title: longer }] } : {}),
      ...(kind === 'command' ? { commands: [...catalogue.commands!, { name: longer.slice(1) }] } : {}),
      ...(kind === 'skill' ? { skills: [...catalogue.skills!, { invocation: longer, name: longer.slice(1) }] } : {}),
    }
    const { view, chips, input } = mount('', { catalogue: defs })
    const type = (value: string) => act(() => view.dispatch(view.state.replaceSelection(value), { userEvent: 'input.type' }))
    type(short)
    expect(chips()).toEqual([])
    type(tail)
    expect(input().value).toBe(longer)
    expect(chips()).toEqual([])
    type(' ')
    expect(chips().map(chip => chip[0])).toEqual([kind])
  })

  it('keeps an applied member committed when backspacing over its following words and separator', () => {
    const { view, chips, input, key } = mount('@输出-4 ')
    act(() => view.dispatch(view.state.replaceSelection('@下'), { userEvent: 'input.type' }))
    for (let i = 0; i < 3; i++) key('Backspace')
    expect(input().value).toBe('@输出-4')
    expect(chips()).toEqual([['member', '输出四']])
  })

  it('treats pasted tokens as committed and keeps an older chip when a pending query is deleted in one edit', () => {
    const { view, chips, input } = mount('')
    act(() => input().insertText('@输出-4'))
    expect(chips()).toEqual([['member', '输出四']])
    act(() => view.dispatch(view.state.replaceSelection(' @下'), { userEvent: 'input.type' }))
    act(() => view.dispatch({ changes: { from: 5, to: 8 }, selection: { anchor: 5 }, userEvent: 'delete.backward' }))
    expect(input().value).toBe('@输出-4')
    expect(chips()).toEqual([['member', '输出四']])
  })

  it('publishes a completion caret only outside a committed chip, a selection and a quoted source', () => {
    const source = '[引用回复 s/m@0]\n> 回复\n\n终端 1\n```text\n@查询 /a\n```'
    const onCaret = vi.fn()
    const { input } = mount(source, { onCaret })
    expect(onCaret).toHaveBeenLastCalledWith(null, source)
    act(() => input().setSelectionRange(0, 0))
    expect(onCaret).toHaveBeenLastCalledWith(0, source)
    act(() => input().setSelectionRange(0, 3))
    expect(onCaret).toHaveBeenLastCalledWith(null, source)
    const afterQuery = source.indexOf(' /a')
    act(() => input().setSelectionRange(afterQuery, afterQuery))
    expect(onCaret).toHaveBeenLastCalledWith(null, source)
  })

  it('keeps a multiline reply quote in one chip and removes its wire text in one edit from either side', () => {
    const prefix = '前文\n\n'
    const wire = '[引用回复 session/message@4]\n> 原句 $lark-apps\n> 第二行 @输出-1\n\n'
    const suffix = '我想问'
    const { view, input, chips, key } = mount(prefix + wire + suffix)
    const label = '原句 $lark-apps 第二行 @输出-1'
    expect(chips()).toEqual([['quote', label]])
    expect(view.contentDOM.textContent).not.toMatch(/引用回复|> 原句/u)
    expect(view.contentDOM.querySelector('.prompt-chip')?.hasAttribute('title')).toBe(false)
    expect(view.contentDOM.querySelector('.prompt-chip-token')?.textContent).toBe('引用原句\n原句 $lark-apps\n第二行 @输出-1')
    act(() => input().setSelectionRange(prefix.length + wire.length, prefix.length + wire.length))
    key('Backspace')
    expect(input().value).toBe(prefix + suffix)
    key('z', mod)
    expect(input().value).toBe(prefix + wire + suffix)
    expect(chips()).toEqual([['quote', label]])
    act(() => input().setSelectionRange(prefix.length, prefix.length))
    key('Delete')
    expect(input().value).toBe(prefix + suffix)
  })

  it('keeps typing on either side of a restored quote outside its original words', () => {
    const wire = '[引用回复 session/message@4]\n> 原句'
    const { view, input, chips, key } = mount(wire)
    const type = (value: string) => act(() => view.dispatch(view.state.replaceSelection(value), { userEvent: 'input.type' }))
    type('后')
    expect(input().value).toBe(wire + '\n\n后')
    expect(chips()).toEqual([['quote', '原句']])
    key('z', mod)
    expect(input().value).toBe(wire)
    act(() => input().setSelectionRange(0, 0))
    type('前')
    type('文')
    expect(input().value).toBe('前文\n' + wire)
    expect(chips()).toEqual([['quote', '原句']])
  })

  it('keeps the quoted passage intact when deleting a legacy line break or pasting more quoted prose beside it', () => {
    const prefix = '前文\n'
    const wire = '[引用回复 session/message@4]\n> 原句'
    const { view, input, chips, key } = mount(prefix + wire + '\n后文')
    act(() => input().setSelectionRange(prefix.length, prefix.length))
    key('Backspace')
    expect(input().value).toBe(prefix + wire + '\n后文')
    const end = prefix.length + wire.length
    act(() => input().setSelectionRange(end, end))
    key('Delete')
    expect(input().value).toBe(prefix + wire + '\n\n后文')
    key('z', mod)
    expect(input().value).toBe(prefix + wire + '\n后文')
    act(() => input().setSelectionRange(end, end))
    act(() => view.dispatch(view.state.replaceSelection('\n> 另一项'), { userEvent: 'input.paste' }))
    expect(input().value).toBe(prefix + wire + '\n\n\n> 另一项\n后文')
    expect(chips()).toEqual([['quote', '原句']])
  })

  it('applies a draft changed outside without making it a step of undo', () => {
    const { view, state, input, render } = mount('first')
    act(() => view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' }))
    expect(state.draft).toBe('first!')
    // Another session's draft (or the next one after a send): undo has nothing of the earlier text to bring back.
    state.draft = 'first! from elsewhere'
    render()
    expect(input().value).toBe('first! from elsewhere')
    expect(state.changes).toEqual(['first!'])
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ...mod, bubbles: true, cancelable: true }))
    expect(input().value).toBe('first! from elsewhere')
    act(() => view.dispatch({ changes: { from: 0, insert: 'new ' }, userEvent: 'input.type' }))
    expect(input().value).toBe('new first! from elsewhere')
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ...mod, bubbles: true, cancelable: true }))
    })
    expect(input().value).toBe('first! from elsewhere')
    state.draft = ''
    render()
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ...mod, bubbles: true, cancelable: true }))
    })
    expect(input().value).toBe('')
  })

  it('puts the caret after a draft that fills an empty input, as ↑ recalls the last message', () => {
    const { state, input, render } = mount('')
    state.draft = '上一条消息'
    render()
    expect(input().selectionStart).toBe('上一条消息'.length)
  })

  it('leaves the caret after text put in where it stands, and elsewhere where it was', () => {
    const { state, input, render, view } = mount('/bt')
    act(() => view.dispatch({ selection: { anchor: 3 } }))
    state.draft = '/btw '
    render()
    expect(input().selectionStart).toBe(5)
    act(() => view.dispatch({ selection: { anchor: 1 } }))
    state.draft = '/btw 追加'
    render()
    expect(input().selectionStart).toBe(1)
  })

  it('puts a menu edit in with its caret, as one step of undo', () => {
    const { input, state, chips } = mount('请 @输')
    act(() => input().edit('请 @输出-1 ', { start: 8, end: 8 }))
    expect(state.draft).toBe('请 @输出-1 ')
    expect(input().selectionStart).toBe(8)
    expect(chips()).toEqual([['member', '输出一']])
    // An explicit replacement can choose an item whose token starts with the old one.
    act(() => input().edit('请 @输出-11 '))
    expect(input().value).toBe('请 @输出-11 ')
  })

  it.each([{ metaKey: true }, { ctrlKey: true }, { metaKey: true, altKey: true, code: 'KeyV', key: '◊' }])(
    'pastes long plain text inline with %o and undoes it in one step',
    shortcut => {
      const onPaste = vi.fn(() => true)
      const { state, view, input, key, paste } = mount('before item after', { onPaste })
      act(() => {
        view.dispatch({ changes: { from: 0, insert: '>' }, userEvent: 'input.type' })
        input().setSelectionRange(8, 12)
      })
      const text = '日志\r\n'.repeat(1024)
      key('V', { ...shortcut, shiftKey: true })
      paste(text)
      expect(state.draft).toBe(`>before ${text.replaceAll('\r\n', '\n')} after`)
      expect(input().selectionStart).toBe(8 + text.replaceAll('\r\n', '\n').length)
      expect(input().selectionEnd).toBe(input().selectionStart)
      expect(onPaste).not.toHaveBeenCalled()
      key('z', mod)
      expect(state.draft).toBe('>before item after')
      expect([input().selectionStart, input().selectionEnd]).toEqual([8, 12])
      key('z', mod)
      expect(state.draft).toBe('before item after')
    },
  )

  it('leaves file-only and ordinary pastes to attachments after a plain-text shortcut', () => {
    const onPaste = vi.fn(() => true)
    const { state, view, key, paste } = mount('draft', { onPaste })
    const shortcut = { ...mod, shiftKey: true }
    key('V', shortcut)
    const file = new File(['image bytes'], 'shot.png', { type: 'image/png' })
    paste('', file)
    paste('log '.repeat(1024))
    key('V', shortcut)
    key('V', shortcut, 'keyup')
    paste('log '.repeat(1024))
    key('V', shortcut)
    act(() => {
      view.contentDOM.dispatchEvent(new FocusEvent('blur'))
    })
    paste('log '.repeat(1024))
    expect(onPaste).toHaveBeenCalledTimes(4)
    expect(state.changes).toEqual([])
  })

  it('does not retain a plain-paste intention when the IME or another binding owns the shortcut', () => {
    const onPaste = vi.fn(() => true)
    const { state, key, paste, render } = mount('draft', { onPaste })
    const shortcut = { ...mod, shiftKey: true }
    key('V', { ...shortcut, isComposing: true })
    paste('during composition')
    key('V', { ...shortcut, keyCode: 229 })
    paste('IME key')
    render({ onKeyDown: () => true })
    key('V', shortcut)
    paste('claimed by another binding')
    expect(onPaste).toHaveBeenCalledTimes(3)
    expect(state.changes).toEqual([])
  })

  it('does not change the draft or add attachments from a paste while the editor is closed to edits', () => {
    const onPaste = vi.fn(() => true)
    const { state, input, key, paste } = mount('draft', { disabled: true, onPaste })
    key('V', { ...mod, shiftKey: true })
    paste('log '.repeat(1024))
    paste('file only')
    expect(input().insertText('restored')).toBe(false)
    expect(onPaste).not.toHaveBeenCalled()
    expect(state.changes).toEqual([])
  })

  it('never turns a dropped file into text, and leaves the drop to the attachments', () => {
    const { view, state } = mount('hi @输出-1 ')
    const outer = vi.fn((event: Event) => event.type)
    host!.addEventListener('drop', outer)
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' }))
    const drop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(drop, 'dataTransfer', { value: data })
    act(() => {
      view.contentDOM.dispatchEvent(drop)
    })
    expect(outer).toHaveBeenCalledTimes(1)
    expect(drop.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('hi @输出-1 ')
    expect(state.changes).toEqual([])
  })

  it('gives its keys to the composer first and is found from the page', () => {
    const onKeyDown = vi.fn((event: KeyboardEvent) => {
      if (event.key !== 'Enter') return false
      event.preventDefault()
      return true
    })
    const { state, key } = mount('send me', { onKeyDown })
    key('Enter')
    expect(onKeyDown).toHaveBeenCalled()
    expect(state.draft).toBe('send me')
    expect(promptInputOf(host!.querySelector('.cm-content'))?.value).toBe('send me')
  })

  it('clips below max-height, enables scrolling only past max-height, resets scrollTop, and refits on window resize', () => {
    let contentHeight = 48
    const flushFrames: FrameRequestCallback[] = []
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      flushFrames.push(callback)
      return flushFrames.length
    })
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const flush = () => {
      while (flushFrames.length) {
        const next = flushFrames.shift()!
        next(performance.now())
      }
    }
    try {
      const { view } = mount('')
      view.scrollDOM.style.maxHeight = '232px'
      vi.spyOn(view.contentDOM, 'getBoundingClientRect').mockImplementation(() => ({
        height: contentHeight,
        width: 600,
        top: 0,
        left: 0,
        right: 600,
        bottom: contentHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }))

      // 1-line -> 2-line growth stays clipped (no scrollable attribute).
      contentHeight = 72
      act(() => {
        view.dispatch({ changes: { from: 0, insert: '第一行\n第二行' }, userEvent: 'input.paste' })
        flush()
      })
      expect(view.scrollDOM.style.height).toBe('72px')
      expect(view.scrollDOM.hasAttribute('data-scrollable')).toBe(false)
      expect(view.scrollDOM.scrollTop).toBe(0)

      // Crossing maxHeight turns scrolling on and caps height at maxHeight.
      contentHeight = 264
      act(() => {
        view.dispatch({ changes: { from: view.state.doc.length, insert: '\n'.repeat(10) }, userEvent: 'input.paste' })
        flush()
      })
      expect(view.scrollDOM.style.height).toBe('232px')
      expect(view.scrollDOM.hasAttribute('data-scrollable')).toBe(true)

      // Shrinking back below maxHeight exits scrollable mode and clears any prior scrollTop.
      view.scrollDOM.scrollTop = 32
      contentHeight = 72
      act(() => {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '回退两行' }, userEvent: 'delete' })
        flush()
      })
      expect(view.scrollDOM.style.height).toBe('72px')
      expect(view.scrollDOM.hasAttribute('data-scrollable')).toBe(false)
      expect(view.scrollDOM.scrollTop).toBe(0)

      // A viewport height shrink clamps maxHeight (e.g. 24dvh); expanding the window again refits height and exits scrolling.
      contentHeight = 192
      view.scrollDOM.style.maxHeight = '144px'
      act(() => {
        window.dispatchEvent(new Event('resize'))
        flush()
      })
      expect(view.scrollDOM.style.height).toBe('144px')
      expect(view.scrollDOM.hasAttribute('data-scrollable')).toBe(true)

      view.scrollDOM.style.maxHeight = '232px'
      act(() => {
        window.dispatchEvent(new Event('resize'))
        flush()
      })
      expect(view.scrollDOM.style.height).toBe('192px')
      expect(view.scrollDOM.hasAttribute('data-scrollable')).toBe(false)
    } finally {
      raf.mockRestore()
      cancelRaf.mockRestore()
    }
  })

  it('keeps conversation chip DOM intact across parent re-renders with new callback closures and invokes the latest handler', () => {
    const token = '[conversation-ref:12345678-1234-1234-1234-1234567890ab] 历史会话 · read_conversation_reference'
    const first = vi.fn()
    const second = vi.fn()
    const { view, render } = mount(`看看 ${token}`, { openReference: first })
    const button = view.contentDOM.querySelector<HTMLButtonElement>('button.prompt-chip[data-kind="conversation"]')
    expect(button).not.toBeNull()

    const dispatch = vi.spyOn(view, 'dispatch')
    // Re-render with fresh wrapper objects and a new openReference closure, matching Composer renders on every keystroke.
    render({
      openReference: second,
      catalogue: {
        commands: catalogue.commands?.map(item => ({ ...item })),
        skills: catalogue.skills?.map(item => ({ ...item })),
        members: catalogue.members?.map(item => ({ ...item })),
      },
      refs: refs.map(ref => ({ ...ref })),
      attributes: { label: '继续对话' },
    })
    expect(dispatch).not.toHaveBeenCalled()
    expect(view.contentDOM.querySelector('button.prompt-chip[data-kind="conversation"]')).toBe(button)

    button!.click()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith(token)

    // Removing openReference cleanly downgrades the interactive button to a static span.
    render({ openReference: undefined })
    expect(view.contentDOM.querySelector('button.prompt-chip[data-kind="conversation"]')).toBeNull()
    expect(view.contentDOM.querySelector('span.prompt-chip[data-kind="conversation"]')).not.toBeNull()
  })

  it('updates chip selection state and async catalogue descriptions in place without recreating chip DOM, and handles large multi-chip drafts quickly', () => {
    const { view, input, render } = mount('/compact 请用 $lark-apps 检查 @输出-1 ')
    const commandNode = view.contentDOM.querySelector<HTMLElement>('.prompt-chip[data-kind="command"]')!
    const skillNode = view.contentDOM.querySelector<HTMLElement>('.prompt-chip[data-kind="skill"]')!
    expect(commandNode.hasAttribute('data-selected')).toBe(false)

    act(() => input().setSelectionRange(0, input().value.length))
    expect(view.contentDOM.querySelector('.prompt-chip[data-kind="command"]')).toBe(commandNode)
    expect(view.contentDOM.querySelector('.prompt-chip[data-kind="skill"]')).toBe(skillNode)
    expect(commandNode.hasAttribute('data-selected')).toBe(true)
    expect(skillNode.hasAttribute('data-selected')).toBe(true)

    act(() => input().setSelectionRange(0, 0))
    expect(view.contentDOM.querySelector('.prompt-chip[data-kind="command"]')).toBe(commandNode)
    expect(commandNode.hasAttribute('data-selected')).toBe(false)

    // When a Harness refreshes command description/inputHint asynchronously, the chip DOM stays in place while its hover card updates.
    render({
      catalogue: {
        ...catalogue,
        commands: [{ name: 'compact', description: '最新更新的摘要说明', inputHint: '[摘要焦点]' }],
      },
    })
    expect(view.contentDOM.querySelector('.prompt-chip[data-kind="command"]')).toBe(commandNode)
    expect(commandNode.dataset.hint).toBe('[摘要焦点]')
    vi.useFakeTimers()
    try {
      act(() => {
        commandNode.dispatchEvent(new PointerEvent('pointerenter', { clientX: 48, clientY: 48, pointerType: 'mouse' }))
        vi.advanceTimersByTime(450)
      })
      const tip = document.body.querySelector('.ui-tooltip[data-variant="preview"]')
      expect(tip?.querySelector('.prompt-chip-card-hint')?.textContent).toBe('[摘要焦点]')
      expect(tip?.querySelector('.prompt-chip-card-body')?.textContent).toBe('最新更新的摘要说明')
      act(() => {
        commandNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
    } finally {
      vi.useRealTimers()
    }

    // Stress-test a 120-chip draft + 40 caret/typing transactions to verify sub-frame update throughput.
    const largeDraft = '/compact ' + Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? '$lark-apps' : '@输出-1')).join(' ') + ' 结尾'
    const t0 = performance.now()
    act(() => input().edit(largeDraft))
    expect(view.contentDOM.querySelectorAll('.prompt-chip')).toHaveLength(121)
    for (let i = 0; i < 40; i++) {
      act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: 'a' }, userEvent: 'input.type' }))
    }
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(1500)
  })
})
