import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  claimSideQuestionReceipt,
  settleSideQuestionReceipt,
  sideQuestionReceipt,
  sideQuestionReceiptKey,
} from '../src/core/sideQuestionReceipts.ts'

describe('side question receipt identity', () => {
  const stored = new Map<string, string>()
  beforeEach(() => {
    stored.clear()
    vi.stubGlobal('localStorage', {
      get length() {
        return stored.size
      },
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
      key: (index: number) => [...stored.keys()][index] ?? null,
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('holds only identity until the original request settles', async () => {
    const key = sideQuestionReceiptKey('device', 'source')
    expect(await claimSideQuestionReceipt(key, 'original', false)).toBe(true)
    expect(JSON.parse(stored.get(key)!)).toEqual({ id: 'original', expiresAt: expect.any(Number) })
    expect(sideQuestionReceipt(sideQuestionReceiptKey('device', 'other-source'))).toBeUndefined()
    expect(sideQuestionReceipt(sideQuestionReceiptKey('other-device', 'source'))).toBeUndefined()

    expect(await claimSideQuestionReceipt(key, 'another', false)).toBe(false)
    expect(await claimSideQuestionReceipt(key, 'original', true)).toBe(true)
    await settleSideQuestionReceipt(key, 'another')
    expect(sideQuestionReceipt(key)).toBe('original')
    await settleSideQuestionReceipt(key, 'original')
    expect(await claimSideQuestionReceipt(key, 'original', true)).toBe(false)
    expect(await claimSideQuestionReceipt(key, 'another', false)).toBe(true)
  })
})
