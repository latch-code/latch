// @vitest-environment happy-dom
import { act, createElement, type Dispatch, type SetStateAction } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import type { McpServersResponse } from '@latch-code/protocol'
import { SettingsNavigationProvider } from '../src/settings/navigation.tsx'
import { SectionMemory, useSectionRead } from '../src/settings/sectionMemory.ts'
import { sharedModelReads, sharedSectionMemory } from '../src/settings/SettingsPage.tsx'
import { bindAllAuthorities } from '../src/core/authorityRegistry.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Set = Dispatch<SetStateAction<McpServersResponse | null>>
const read = (revision: number): McpServersResponse => ({ servers: [], revision })

let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  unmount = undefined
})

/** One section reading `mcp`, under the memory given; what it shows and its setter come back. */
function mount() {
  const container = document.createElement('div')
  const root = createRoot(container)
  let set!: Set
  const Probe = () => {
    const [value, setValue] = useSectionRead('mcp')
    set = setValue
    return createElement('p', null, value ? `kept ${value.revision}` : 'nothing yet')
  }
  const draw = (memory: SectionMemory) =>
    act(() => {
      root.render(
        createElement(
          SettingsNavigationProvider,
          { value: { phone: false, section: '', layers: null, setDepth: () => {}, memory } },
          createElement(Probe),
        ),
      )
    })
  unmount = () => act(() => root.unmount())
  return {
    draw,
    set: (value: SetStateAction<McpServersResponse | null>) => act(() => set(value)),
    setter: () => set,
    text: () => container.textContent,
  }
}

it('drops what an open section read for an earlier audience, and keeps the next read only in the new memory', () => {
  const before = new SectionMemory('audience-a')
  const section = mount()
  section.draw(before)
  const early = section.setter()
  section.set(read(1))
  expect(before.get('mcp')?.revision).toBe(1)

  // The audience changed while the section stayed open: its old list goes at once and is not carried over.
  const after = new SectionMemory('audience-b')
  section.draw(after)
  expect(section.text()).toBe('nothing yet')
  expect(after.get('mcp')).toBeUndefined()

  // A late answer to the read made for the earlier audience does not land.
  act(() => early(read(9)))
  expect(section.text()).toBe('nothing yet')
  expect(after.get('mcp')).toBeUndefined()

  // Its next read shows and is kept there; the old memory is left as it was.
  section.set(read(2))
  expect(section.text()).toBe('kept 2')
  expect(after.get('mcp')?.revision).toBe(2)
  expect(before.get('mcp')?.revision).toBe(1)
})

it('takes a kept list away when the section clears it, as a denied read does', () => {
  const memory = new SectionMemory('audience-a')
  memory.keep('mcp', read(3))
  const section = mount()
  section.draw(memory)
  expect(section.text()).toBe('kept 3')
  section.set(null)
  expect(section.text()).toBe('nothing yet')
  expect(memory.get('mcp')).toBeUndefined()
})

it('reuses authority-scoped settings caches across reopenings and purges them synchronously when authority changes', () => {
  bindAllAuthorities('auth-1')
  const memory = sharedSectionMemory('aud-1')
  const modelReads = sharedModelReads('aud-1')
  memory.keep('mcp', read(7))
  expect(sharedSectionMemory('aud-1')).toBe(memory)
  expect(sharedSectionMemory('aud-1').get('mcp')?.revision).toBe(7)
  expect(sharedModelReads('aud-1')).toBe(modelReads)

  // Authority change or sign-out clears every retained settings cache immediately.
  bindAllAuthorities('auth-2')
  expect(sharedSectionMemory('aud-1')).not.toBe(memory)
  expect(sharedSectionMemory('aud-1').get('mcp')).toBeUndefined()
  expect(sharedModelReads('aud-1')).not.toBe(modelReads)
  bindAllAuthorities(null)
})
