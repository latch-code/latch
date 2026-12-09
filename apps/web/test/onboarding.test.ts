import { describe, expect, it } from 'vitest'
import { onboardingGate, primaryShortcut, radioStep } from '../src/onboarding/gate.ts'
import { effectiveSwitches } from '../src/settings/NotificationSettings.tsx'

const desktop = { kind: 'electron' as const, onboarding: { get: async () => ({ done: false }), finish: async () => ({ done: true }) } }
const owner = { legacy: false, local: true, admin: true }
const gate = (overrides: Partial<Parameters<typeof onboardingGate>[0]> = {}) =>
  onboardingGate({ shell: desktop, access: owner, catalogLoaded: true, sessions: 0, complete: true, done: false, ...overrides })

describe('first-run flow gate', () => {
  it('shows in this Mac’s own window on a Host with no session and no record', () => {
    expect(gate()).toBe('show')
  })

  it('records without showing for a Host that already has sessions', () => {
    expect(gate({ sessions: 3 })).toBe('record')
    expect(gate({ sessions: 3, complete: false })).toBe('record')
  })

  it('does nothing once main has the record or before it is read', () => {
    expect(gate({ done: true })).toBe('none')
    expect(gate({ done: undefined })).toBe('none')
    expect(gate({ catalogLoaded: false })).toBe('none')
  })

  it('waits for a whole listing before reading no session as a new Host', () => {
    expect(gate({ complete: false })).toBe('none')
  })

  it('never shows by itself in a browser, another computer’s window or a shell with nowhere to record it', () => {
    expect(gate({ shell: null })).toBe('none')
    expect(gate({ shell: { ...desktop, remote: true } })).toBe('none')
    expect(gate({ shell: { kind: 'electron' } })).toBe('none')
  })

  it('needs a device that manages the Host here', () => {
    expect(gate({ access: { ...owner, local: false } })).toBe('none')
    expect(gate({ access: { ...owner, admin: false } })).toBe('none')
    expect(gate({ access: { ...owner, legacy: true } })).toBe('none')
  })
})

describe('first-run flow shortcut', () => {
  const key = (event: Partial<KeyboardEvent>) => ({
    key: 'Enter',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 13,
    ...event,
  })

  it('acts on one ⌘↵ on a Mac and Ctrl+↵ elsewhere', () => {
    expect(primaryShortcut(key({ metaKey: true }), true)).toBe('act')
    expect(primaryShortcut(key({ ctrlKey: true }), false)).toBe('act')
    expect(primaryShortcut(key({ ctrlKey: true }), true)).toBe('pass')
    expect(primaryShortcut(key({}), true)).toBe('pass')
  })

  it('swallows a held key and input-method composition without acting', () => {
    expect(primaryShortcut(key({ metaKey: true, repeat: true }), true)).toBe('swallow')
    expect(primaryShortcut(key({ metaKey: true, isComposing: true }), true)).toBe('swallow')
    expect(primaryShortcut(key({ metaKey: true, keyCode: 229 }), true)).toBe('swallow')
  })
})

describe('notification switches as they will act', () => {
  const view = { completion: false, approval: false, title: false, supported: true }

  it('shows all event switches on while unasked where the first background event turns them on', () => {
    expect(effectiveSwitches({ ...view, consent: 'unasked' }, true)).toEqual({
      completion: true,
      failure: true,
      approval: true,
      title: false,
      sound: true,
    })
    expect(effectiveSwitches({ ...view, consent: 'unasked', permission: 'granted' }, false)).toMatchObject({
      completion: true,
      failure: true,
      approval: true,
    })
  })

  it('shows what is stored once chosen, without permission, or where nothing is supported', () => {
    expect(effectiveSwitches({ ...view, consent: 'accepted' }, true)).toMatchObject({ completion: false, approval: false })
    expect(effectiveSwitches({ ...view, consent: 'unasked', permission: 'default' }, false)).toMatchObject({ completion: false })
    expect(effectiveSwitches({ ...view, supported: false, consent: 'unasked' }, true)).toMatchObject({ completion: false })
  })
})

describe('the Harness choices as a radio group', () => {
  it('moves with the arrow keys, wrapping, and jumps with Home and End', () => {
    expect(radioStep('ArrowDown', 0, 3)).toBe(1)
    expect(radioStep('ArrowRight', 2, 3)).toBe(0)
    expect(radioStep('ArrowUp', 0, 3)).toBe(2)
    expect(radioStep('ArrowLeft', 1, 3)).toBe(0)
    expect(radioStep('Home', 2, 3)).toBe(0)
    expect(radioStep('End', 0, 3)).toBe(2)
  })

  it('leaves other keys and an empty group alone', () => {
    expect(radioStep('Enter', 0, 3)).toBeUndefined()
    expect(radioStep('a', 0, 3)).toBeUndefined()
    expect(radioStep('ArrowDown', 0, 0)).toBeUndefined()
  })
})
