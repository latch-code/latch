// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useTallBubble } from '../src/hooks/useTallBubble.ts'

/** What happened to the page, in order: a prompt put on it, or its height read. */
let log: string[]
let drawn: boolean
let resized: (target: Element, height: number) => void
let host: HTMLElement
let root: ReturnType<typeof createRoot>

function Prompt({ name, height, resize }: { name: string; height: number; resize?: boolean }) {
  const bubble = useRef<HTMLDivElement>(null)
  const tall = useTallBubble(bubble, false, name, undefined, resize ? 'resize' : 'commit')
  useLayoutEffect(() => {
    Object.defineProperty(bubble.current!, 'scrollHeight', {
      configurable: true,
      get() {
        log.push(`read ${name}`)
        return height
      },
    })
    bubble.current!.checkVisibility = () => drawn
    log.push(`put ${name}`)
  }, [name, height])
  return createElement('div', { ref: bubble, id: name, 'data-clamped': tall || undefined })
}
const show = (...prompts: Array<[name: string, height: number]>) =>
  act(async () => root.render(prompts.map(([name, height]) => createElement(Prompt, { key: name, name, height }))))
const clamped = () => [...host.querySelectorAll('[data-clamped]')].map(element => element.id)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resized = (target, height) =>
          callback([{ target, contentRect: { height } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  log = []
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

it('reads the prompts of a commit together, once all of them are on the page', async () => {
  drawn = true
  await show(['short', 40], ['long', 900])
  expect(log).toEqual(['put short', 'put long', 'read short', 'read long'])
  expect(clamped()).toEqual(['long'])
})

it('lets the first resize measure a new message before paint, but rechecks edits with the same clamped height', async () => {
  drawn = true
  await act(async () => root.render(createElement(Prompt, { name: 'new', height: 450, resize: true })))
  expect(log).toEqual(['put new'])
  await act(async () => resized(host.firstElementChild!, 450))
  expect(clamped()).toEqual(['new'])
  await act(async () => root.render(createElement(Prompt, { name: 'edited', height: 176, resize: true })))
  expect(clamped()).toEqual([])
  expect(log).toEqual(['put new', 'read new', 'put edited', 'read edited'])
})

it('leaves a prompt the browser skips unread until it is drawn, and cuts it in that same frame', async () => {
  drawn = false
  await show(['long', 900])
  expect(log).toEqual(['put long'])
  expect(clamped()).toEqual([])

  const prompt = host.querySelector('#long')!
  // No act: whoever scrolls must not see one uncut frame, so the cut is on the page as the observer's call returns.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
  resized(prompt, 176)
  expect(clamped()).toEqual(['long'])
  // Skipped again, it reports no height; that says nothing about its words.
  resized(prompt, 0)
  expect(clamped()).toEqual(['long'])
})

it('keeps a fractional clamp stable and skips the layout read when the prompt fits after widening', async () => {
  drawn = true
  await show(['zoomed', 960])
  expect(clamped()).toEqual(['zoomed'])

  const prompt = host.querySelector('#zoomed')!
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
  resized(prompt, 175.984375)
  expect(clamped()).toEqual(['zoomed'])
  resized(prompt, 175.96875)
  expect(clamped()).toEqual(['zoomed'])

  log = []
  resized(prompt, 96)
  expect(clamped()).toEqual([])
  expect(log).toEqual([])
})
