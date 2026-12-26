// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { returnFocus } from '../src/core/returnFocus.ts'
import { focusOverviewDraft } from '../src/shell/spaces.ts'

let frames: Array<() => void> = []
const nextFrame = () => {
  for (const frame of frames.splice(0)) frame()
}

beforeEach(() => {
  frames = []
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frames.push(frame))
  document.body.innerHTML = '<button id="opener"></button><textarea></textarea><aside><button id="close"></button></aside>'
})
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const element = (selector: string) => document.querySelector<HTMLElement>(selector)!

it.each([
  ['is gone', () => element('aside').remove()],
  ['is still there, hidden', () => (element('aside').hidden = true)],
])('gives focus back to the opener when what was closed %s', (_, close) => {
  element('#close').focus()
  returnFocus(() => element('#opener'))
  close()
  nextFrame()
  expect(document.activeElement).toBe(element('#opener'))
})

it('leaves focus where the person put it before the next frame', () => {
  element('#close').focus()
  returnFocus(() => element('#opener'))
  element('aside').remove()
  element('textarea').focus()
  nextFrame()
  expect(document.activeElement).toBe(element('textarea'))
})

it('focuses only the active computer’s available Agent overview draft and preserves the selection', () => {
  const frame = document.body.appendChild(document.createElement('div'))
  frame.className = 'app-shell'
  const editor = '<section class="agents-page" data-view="home"><textarea data-agent-overview-draft>未完成的草稿</textarea></section>'
  frame.innerHTML = `<div class="app-shell">${editor}</div>${editor}`
  const fields = frame.querySelectorAll('textarea')
  const remote = fields[0]!
  const local = fields[1]!
  remote.checkVisibility = () => true
  local.checkVisibility = () => true
  local.setSelectionRange(1, 3)
  const opener = element('#opener')
  opener.focus()
  const page = local.closest('section')!
  for (const attribute of ['inert', 'hidden', 'aria-hidden']) {
    page.setAttribute(attribute, 'true')
    expect(focusOverviewDraft(frame)).toBe(false)
    page.removeAttribute(attribute)
  }
  page.dataset.view = 'chat'
  expect(focusOverviewDraft(frame)).toBe(false)
  page.dataset.view = 'home'
  local.readOnly = true
  expect(focusOverviewDraft(frame)).toBe(false)
  local.readOnly = false
  local.disabled = true
  expect(focusOverviewDraft(frame)).toBe(false)
  local.disabled = false
  local.checkVisibility = () => false
  expect(focusOverviewDraft(frame)).toBe(false)
  expect(document.activeElement).toBe(opener)
  local.checkVisibility = () => true
  expect(focusOverviewDraft(frame)).toBe(true)
  expect(document.activeElement).toBe(local)
  expect(local.value).toBe('未完成的草稿')
  expect([local.selectionStart, local.selectionEnd]).toEqual([1, 3])
})
