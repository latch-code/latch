// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { returnFocus } from '../src/core/returnFocus.ts'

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
