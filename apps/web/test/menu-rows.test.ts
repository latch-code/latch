// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, type FunctionComponent } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { SuggestProps } from '@latch-code/ui'
import { SlashCommands, useSlashCommands } from '../src/composer/SlashCommands.tsx'
import { pageApi } from '../src/core/api.ts'
import { useFileMentions } from '../src/hooks/useFileMentions.tsx'

const shown = vi.hoisted(() => ({ props: [] as SuggestProps[] }))
vi.mock('@latch-code/ui', async original => ({
  ...(await original<typeof import('@latch-code/ui')>()),
  Suggest: (props: SuggestProps) => {
    shown.props.push(props)
    return null
  },
}))
vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))

interface Menu {
  keydown: (event: KeyboardEvent) => unknown
}
/** Presses ↓ twice in the menu `Probe` shows, and expects the second to keep each of its `count` rows as it was. */
async function keepsRows(Probe: FunctionComponent<{ shows: (menu: Menu) => void }>, count: number) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let menu!: Menu
  try {
    await act(async () => root.render(createElement(Probe, { shows: current => void (menu = current) })))
    const press = () => act(async () => void menu.keydown(new KeyboardEvent('keydown', { key: 'ArrowDown' })))
    await press()
    const before = shown.props.at(-1)!
    await press()
    const after = shown.props.at(-1)!
    expect(after.activeId).not.toBe(before.activeId)
    const items = after.groups.flatMap(group => group.items)
    expect(items).toHaveLength(count)
    expect(items.every((item, index) => item === before.groups.flatMap(group => group.items)[index])).toBe(true)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
}

it('keeps every one of 200 commands as it is while an arrow moves the highlight', async () => {
  const commands = Array.from({ length: 200 }, (_, index) => ({ name: `command-${index}`, description: 'Does something' }))
  const media = createElement('span')
  await keepsRows(({ shows }) => {
    const menu = useSlashCommands({ draft: '/', caret: 1, commands, enabled: true, harnessMedia: media, onDraft: () => {} })
    useLayoutEffect(() => shows(menu))
    return createElement(SlashCommands, { menu, anchorRef: { current: null } })
  }, 200)
})

it('keeps every listed file as it is while an arrow moves the highlight', async () => {
  const files = Array.from({ length: 12 }, (_, index) => ({
    root: 'main',
    path: `src/${index}`,
    name: `${index}`,
    ...(index % 2 && { directory: true }),
  }))
  vi.mocked(pageApi).mockResolvedValue({ files, truncated: false })
  const none = { current: null }
  await keepsRows(({ shows }) => {
    const choice = { enabled: true, workspaceId: 'work', harnessId: 'standard', refs: [], onRefs: () => {} }
    const menu = useFileMentions('@', 1, () => {}, none, choice, none)
    useLayoutEffect(() => shows(menu))
    return menu.menu
  }, 12)
})
