import { afterEach, describe, expect, it } from 'vitest'
import { setLocale } from '../src/core/i18n.ts'
import { ADD_FAILURE_CODES, describeAddFailure, describeFailure } from '../src/core/securityCopy.ts'

/**
 * What the desktop main process can answer an add with (computers.cjs, remote-proxy.cjs, ssh-computers.cjs and the add
 * handlers in main.cjs), apart from a cancel the person made.
 */
const MAIN_CODES = [
  'invalid-link',
  'invalid-file',
  'file-unreadable',
  'busy',
  'add-busy',
  'computers-read-only',
  'too-many-computers',
  'computer-self',
  'computer-added',
  'offline',
  'cert-error',
  'outdated',
  'wrong-host',
  'fingerprint-mismatch',
  'invitation-invalid',
  'invitation-required',
  'enrollment-expired',
  'enrollment-cancelled',
  'add-expired',
  'add-denied',
  'presence-unavailable',
  'presence-busy',
  'presence-blocked',
  'presence-cooldown',
  'rate-limited',
  'ssh-login',
  'ssh-host-key-unknown',
  'ssh-host-key-changed',
  'ssh-refused',
  'ssh-unreachable',
  'ssh-timeout',
  'ssh-latch-missing',
  'ssh-host-unavailable',
  'ssh-no-https',
  'ssh-invite-failed',
  'ssh-forward-failed',
  'ssh-target-invalid',
  'ssh-failed',
  'ssh-unsupported',
  'ssh-package',
  'ssh-runtime',
  'ssh-runtime-missing',
  'ssh-runtime-incompatible',
  'ssh-install-conflict',
  'ssh-integrity',
  'ssh-install-failed',
  'ssh-host-busy',
  'ssh-newer-version',
  'ssh-port-changed',
  'ssh-restart-required',
  'ssh-paired-offline',
  'ssh-host-unknown',
]

afterEach(() => setLocale('zh-CN'))

describe('why adding a computer did not work', () => {
  it.each(['zh-CN', 'en'] as const)('gives every code main answers with its own short label and a reason (%s)', locale => {
    setLocale(locale)
    const fallback = describeAddFailure('some-new-code').label
    const labels = new Set<string>()
    for (const code of MAIN_CODES) {
      const failure = describeAddFailure(code)
      expect(failure.label, code).not.toBe(fallback)
      expect([...failure.label].length, code).toBeLessThanOrEqual(locale === 'en' ? 24 : 12)
      expect(failure.detail, code).not.toBe('')
      expect(failure.detail, code).not.toBe(failure.label)
      labels.add(failure.label)
    }
    // Distinct causes read differently where the person would do something different.
    for (const [a, b] of [
      ['ssh-host-unavailable', 'ssh-no-https'],
      ['ssh-login', 'ssh-host-key-unknown'],
      ['ssh-host-key-unknown', 'ssh-host-key-changed'],
      ['ssh-refused', 'ssh-unreachable'],
      ['computer-self', 'computer-added'],
      ['invalid-link', 'invalid-file'],
    ])
      expect(describeAddFailure(a!).label).not.toBe(describeAddFailure(b!).label)
    expect(labels.size).toBeGreaterThan(MAIN_CODES.length - 6)
  })

  it('speaks of the computer being added, not this Mac, where the Host’s catalog speaks of this Mac', () => {
    for (const code of ['presence-unavailable', 'presence-busy', 'presence-blocked', 'presence-cooldown']) {
      expect(describeAddFailure(code).detail).not.toBe(describeFailure(0, code))
      expect(describeAddFailure(code).detail).toContain('那台电脑')
    }
    // A computer with confirmation turned off explains how to enable it or add via SSH.
    expect(describeAddFailure('presence-unavailable').detail).toMatch(/启用确认.*SSH/u)
    setLocale('en')
    expect(describeAddFailure('presence-unavailable').detail).toMatch(/Enable confirmation.*SSH/u)
  })

  it('falls back to the general sentence for a code it does not know, and has words for no code main never sends', () => {
    expect(describeAddFailure('some-new-code')).toEqual({ label: '没有添加', detail: describeFailure(0, 'some-new-code') })
    const known = new Set(MAIN_CODES)
    // computer-refused: what an older main process said for both computer-self and computer-added; add-failed: main's own unknown.
    expect(ADD_FAILURE_CODES.filter(code => !known.has(code))).toEqual(['computer-refused', 'add-failed'])
  })
})
