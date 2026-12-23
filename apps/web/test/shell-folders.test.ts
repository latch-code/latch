import { afterEach, describe, expect, it, vi } from 'vitest'
import { shellFolders } from '../src/core/shell.ts'
import { escapeIsLeftover, overlayDismissed } from '../src/escapeGrace.ts'
import { conversationInFront } from '../src/shell/conversationShown.ts'
import { fakeHostApi } from './host-api.ts'

const api = fakeHostApi()

afterEach(() => vi.unstubAllGlobals())
describe('desktop folder protocol compatibility', () => {
  it('requires the signed folder protocol even when an older shell already has folder methods', () => {
    const folders = { pick: vi.fn(), drop: vi.fn(), reveal: vi.fn() }
    vi.stubGlobal('window', { latchShell: { kind: 'electron', folders } })
    expect(shellFolders(api)).toBeNull()
    const signed = { ...folders, protocolVersion: 1 }
    vi.stubGlobal('window', { latchShell: { kind: 'electron', folders: signed } })
    expect(shellFolders(api)).toBe(signed)
    vi.stubGlobal('window', { latchShell: { kind: 'electron', folders: { ...signed, reveal: undefined } } })
    expect(shellFolders(api)).toBeNull()
  })
})

describe('conversation visibility and overlay Esc grace', () => {
  it('shows the open conversation only in 对话 with nothing over it, never while 看板 is in front', () => {
    const shown = { entry: 'sessions', selectedId: 's1', start: false, board: false, settings: false, panelPage: false, phoneReview: false }
    expect(conversationInFront(shown)).toBe(true)
    expect(conversationInFront({ ...shown, board: true })).toBe(false)
    expect(conversationInFront({ ...shown, start: true })).toBe(false)
    expect(conversationInFront({ ...shown, settings: true })).toBe(false)
    expect(conversationInFront({ ...shown, panelPage: true })).toBe(false)
    expect(conversationInFront({ ...shown, phoneReview: true })).toBe(false)
    expect(conversationInFront({ ...shown, entry: 'agents' })).toBe(false)
    expect(conversationInFront({ ...shown, selectedId: null })).toBe(false)
  })

  it('holds back Esc presses right after an overlay closes and never counts a held key', () => {
    overlayDismissed(1000)
    expect(escapeIsLeftover({ repeat: false }, 1200)).toBe(true)
    expect(escapeIsLeftover({ repeat: false }, 1600)).toBe(true)
    expect(escapeIsLeftover({ repeat: false }, 2000)).toBe(true)
    expect(escapeIsLeftover({ repeat: false }, 2600)).toBe(false)
    overlayDismissed(0)
    expect(escapeIsLeftover({ repeat: true }, 10_000)).toBe(true)
    expect(escapeIsLeftover({ repeat: false }, 10_000)).toBe(false)
  })
})
