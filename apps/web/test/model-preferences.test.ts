import { afterEach, describe, expect, it, vi } from 'vitest'
import { foldModelGroup, fuzzyModelMatch, getModelPreferences, parseModelPreferences } from '../src/modelPreferences.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('local model choices', () => {
  it('matches abbreviated literal model names without interpreting regex syntax', () => {
    expect(fuzzyModelMatch('OpenAI gpt-5.1-mini', 'gpt5m')).toBe(true)
    expect(fuzzyModelMatch('Claude Sonnet 4', 'clsn4')).toBe(true)
    expect(fuzzyModelMatch('gpt-5', '.*')).toBe(false)
    expect(fuzzyModelMatch('本地模型', '本模')).toBe(true)
  })
  it('migrates absent or malformed preferences, deduplicates choices and bounds recent history', () => {
    expect(parseModelPreferences(null)).toEqual({ recent: [], hidden: [], folded: [] })
    expect(
      parseModelPreferences(
        JSON.stringify({ recent: ['a', 'a', 'b', 'c', 'd', 'e', 'f'], hidden: ['x', 1, 'x'], folded: ['p1', '', 'p1'] }),
      ),
    ).toEqual({
      recent: ['a', 'b', 'c', 'd', 'e'],
      hidden: ['x'],
      folded: ['p1'],
    })
  })
  it('persists folded provider groups in local preferences', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    })
    foldModelGroup('~service-openai', true)
    expect(getModelPreferences().folded).toContain('~service-openai')
    expect(parseModelPreferences(store.get('latch.model-preferences') ?? null).folded).toContain('~service-openai')
    foldModelGroup('~service-openai', false)
    expect(getModelPreferences().folded).not.toContain('~service-openai')
    expect(parseModelPreferences(store.get('latch.model-preferences') ?? null).folded).not.toContain('~service-openai')
  })
})
