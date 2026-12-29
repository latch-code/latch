// @vitest-environment happy-dom
// What 交给 Agent and a message's own hand-over quote: only words of the messages, and only while the person means them.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recentSelection, useTranscriptSelection } from '../src/handoffs/transcriptSelection.ts'

const PAGE = `
  <header><button id="menu">会话操作</button></header>
  <div class="transcript" tabindex="0">
    <article data-message-id="u1"><p>为什么一直重连？</p></article>
    <article data-message-id="a1"><p>重试没有上限。</p><button id="act">交接</button></article>
    <footer>12:30</footer>
    <article data-message-id="a2"><p>每次都等 1 秒。</p></article>
    <p id="blank"></p>
  </div>
  <aside data-secure=""><p id="secure">允许执行 rm</p></aside>
  <div class="composer"><div id="input" contenteditable="true">草稿</div></div>`

let root: Root
let page: HTMLElement
const Kept = () => {
  useTranscriptSelection(true)
  return null
}
const words = (selector: string) => page.querySelector(selector)!.firstChild!
const said = (id: string) => words(`[data-message-id="${id}"] p`)
const select = (from: Node, start: number, to: Node, end: number) => document.getSelection()!.setBaseAndExtent(from, start, to, end)
/** What opening a menu or the palette does to the selection. */
const taken = () => document.getSelection()!.removeAllRanges()
const press = (selector: string) => page.querySelector(selector)!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
const key = (selector: string, init: KeyboardEventInit) =>
  page.querySelector(selector)!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }))
const kept = () => recentSelection(id => ['u1', 'a1', 'a2'].includes(id))

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  page = document.body.appendChild(document.createElement('div'))
  page.innerHTML = PAGE
  root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(Kept)))
})
afterEach(async () => {
  taken()
  await act(async () => root.unmount())
  page.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps the words of the messages for the menu or the palette that takes the selection away', () => {
  select(said('u1'), 3, said('a1'), 4)
  const text = kept()
  expect(text).toMatch(/^一直重连？[\s\S]*重试没有$/u)
  press('#menu')
  taken()
  expect(kept()).toBe(text)
  // Only for the session, or the message, those words are in.
  expect(recentSelection(id => id === 'a1')).toBeUndefined()

  select(said('a1'), 0, said('a1'), 4)
  // The palette's shortcut, pressed with the keys still in the conversation. Its search field takes the selection.
  key('.transcript', { key: 'k', metaKey: true })
  taken()
  key('#menu', { key: '交' })
  expect(kept()).toBe('重试没有')
  // A message's own button is no press on its text.
  press('#act')
  expect(kept()).toBe('重试没有')
})

it('takes nothing from outside the messages, whichever way it was drawn', () => {
  for (const outside of ['#menu', 'footer', '#secure', '#input']) {
    select(said('a1'), 0, words(outside), 2)
    expect(kept(), outside).toBeUndefined()
    select(words(outside), 1, said('a1'), 3)
    expect(kept(), outside).toBeUndefined()
  }
  // The part inside, read while the drag was still there, goes with it.
  select(said('a1'), 0, said('a1'), 3)
  select(said('a1'), 0, words('#secure'), 2)
  taken()
  expect(kept()).toBeUndefined()

  // A third press on a paragraph ends at the start of what follows the message, and has nothing of it.
  select(said('a2'), 0, page.querySelector('#blank')!, 0)
  expect(kept()).toBe('每次都等 1 秒。')
})

it('takes nothing of a security surface, nor of what one lies between', () => {
  const surface = document.createElement('p')
  surface.dataset.secure = ''
  surface.textContent = '等你审批'
  page.querySelector('[data-message-id="a1"]')!.append(surface)
  select(surface.firstChild!, 0, surface.firstChild!, 2)
  expect(kept()).toBeUndefined()
  select(said('a1'), 0, said('a2'), 2)
  expect(kept()).toBeUndefined()
  select(said('a1'), 0, said('a1'), 2)
  expect(kept()).toBe('重试')
})

it('forgets what the person cleared in the conversation', () => {
  const choose = () => {
    select(said('a1'), 0, said('a1'), 4)
    expect(kept()).toBe('重试没有')
  }
  choose()
  press('#blank')
  taken()
  press('#menu')
  expect(kept()).toBeUndefined()

  choose()
  key('.transcript', { key: 'ArrowRight' })
  taken()
  key('.transcript', { key: 'k', metaKey: true })
  expect(kept()).toBeUndefined()

  // Also when the menu had already taken the selection and was left without a choice.
  choose()
  press('#menu')
  taken()
  press('[data-message-id="u1"] p')
  expect(kept()).toBeUndefined()
})

it('keeps a selection that a press in the conversation left standing', () => {
  select(said('a1'), 0, said('a1'), 4)
  // A right click, or the finger that scrolls on.
  press('[data-message-id="a1"] p')
  press('#menu')
  taken()
  expect(kept()).toBe('重试没有')
})

it('lets go of it after a minute', () => {
  vi.useFakeTimers()
  select(said('a1'), 0, said('a1'), 4)
  taken()
  vi.advanceTimersByTime(59_000)
  expect(kept()).toBe('重试没有')
  vi.advanceTimersByTime(2_000)
  expect(kept()).toBeUndefined()
})
