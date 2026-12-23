// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDrawer } from '../src/hooks/useDrawer.ts'

let sidebar: HTMLElement
let drawer: ReturnType<typeof useDrawer>
/** Whether the list was out of reach as each commit was about to be painted. */
let painted: boolean[]
let root: ReturnType<typeof createRoot>

function Shell({ enabled, shut }: { enabled: boolean; shut: boolean }) {
  const navigation = useRef<HTMLElement>(sidebar)
  drawer = useDrawer({ enabled, navigation, inertWhenOpen: [], shut })
  useLayoutEffect(() => {
    painted.push(sidebar.inert)
  })
  return null
}
const show = (props: { enabled?: boolean; shut?: boolean }) =>
  act(async () => root.render(createElement(Shell, { enabled: false, shut: false, ...props })))
const sliding = () => {
  const slide = { resolve: () => {}, reject: (_reason: unknown) => {} }
  const finished = new Promise<void>((resolve, reject) => Object.assign(slide, { resolve, reject }))
  sidebar.getAnimations = () => [{ finished } as unknown as Animation]
  return slide
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  painted = []
  sidebar = document.createElement('nav')
  sidebar.getAnimations = () => []
  document.body.append(sidebar)
  root = createRoot(document.createElement('div'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  sidebar.remove()
  vi.unstubAllGlobals()
})

describe('the column on a wide layout', () => {
  it('is out of reach once its slide has ended, and at once when nothing slides', async () => {
    await show({})
    const slide = sliding()
    await show({ shut: true })
    expect(sidebar.inert).toBe(false)
    await act(async () => slide.resolve())
    expect(sidebar.inert).toBe(true)

    sidebar.getAnimations = () => []
    await show({})
    await show({ shut: true })
    expect(painted).toEqual([false, false, false, true])
  })

  it('is within reach in the frame that shows it, and stays so when an earlier slide ends late', async () => {
    await show({})
    const slide = sliding()
    await show({ shut: true })
    await show({})
    await act(async () => slide.reject(new DOMException('', 'AbortError')))
    expect(sidebar.inert).toBe(false)
    expect(painted.at(-1)).toBe(false)
  })
})

it('keeps a closed drawer out of reach, and puts it within reach in the frame that opens it', async () => {
  await show({ enabled: true })
  expect(painted).toEqual([true])
  await act(async () => drawer.show())
  expect(painted).toEqual([true, false])
  await act(async () => drawer.setOpen(false))
  expect(painted).toEqual([true, false, true])
})
