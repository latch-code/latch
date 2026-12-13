import { afterEach, describe, expect, it, vi } from 'vitest'
import { DICTATION_SETTINGS_COPY, desktopDictationNeedsRestart, dictationMicrophoneNote, dictationSource } from '../src/core/dictation.ts'
import type { DictationEvent } from '../src/core/shell.ts'

class LocalRecognition {
  static current: LocalRecognition
  static available = vi.fn(async () => 'available')
  static install = vi.fn(async () => true)

  private local = false
  get processLocally() {
    return this.local
  }
  set processLocally(value: boolean) {
    this.local = value
  }
  lang = ''
  start = vi.fn(() => {
    LocalRecognition.current = this
  })
  stop = vi.fn()
  abort = vi.fn()
  onaudiostart!: () => void
  onresult!: (event: { results: Array<{ 0: { transcript: string }; isFinal: boolean }> }) => void
  onend!: () => void
  onerror!: (event: { error: string }) => void
}

function browser(options: Record<string, unknown> = {}) {
  vi.stubGlobal('window', {
    isSecureContext: true,
    location: { protocol: 'https:' },
    webkitSpeechRecognition: LocalRecognition,
    ...options,
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('keeps the default microphone note on iPad Safari in desktop mode', () => {
  browser()
  vi.stubGlobal('navigator', { platform: 'MacIntel', maxTouchPoints: 5 })
  expect(dictationMicrophoneNote()).toBe(DICTATION_SETTINGS_COPY.microphone)

  vi.stubGlobal('navigator', { platform: 'MacIntel', maxTouchPoints: 0 })
  expect(dictationMicrophoneNote()).toBe(DICTATION_SETTINGS_COPY.microphoneMac)
})

describe('dictation sources', () => {
  it('recognizes an older preload or main process only in the local Mac desktop app', () => {
    const mac = { kind: 'electron', platform: 'darwin' }
    const missingHandler = new Error(
      "Error invoking remote method 'latch:dictation:available': Error: No handler registered for 'latch:dictation:available'",
    )
    browser({ latchShell: mac })
    expect(desktopDictationNeedsRestart()).toBe(true)
    expect(dictationSource()).toBeUndefined()

    browser({ latchShell: { ...mac, dictation: { available: vi.fn() } } })
    expect(desktopDictationNeedsRestart(missingHandler)).toBe(true)
    expect(desktopDictationNeedsRestart(new Error('IPC connection closed'))).toBe(false)
    expect(desktopDictationNeedsRestart(new Error("No handler registered for 'another:channel'"))).toBe(false)

    for (const latchShell of [undefined, { ...mac, remote: true }, { ...mac, platform: 'linux' }]) {
      browser({ latchShell })
      expect(desktopDictationNeedsRestart()).toBe(false)
      expect(desktopDictationNeedsRestart(missingHandler)).toBe(false)
    }
  })

  it('prefers the native desktop bridge and refuses to fall back in a remote Electron window', async () => {
    const native = { available: vi.fn(async () => true), start: vi.fn(async () => true) }
    browser({ latchShell: { kind: 'electron', dictation: native } })
    const source = dictationSource()!
    expect(await source.available('zh-CN')).toBe('available')
    expect(await source.start('1', 'zh-CN')).toBe(true)
    expect(native.start).toHaveBeenCalledWith('1', 'zh-CN')

    browser({ latchShell: { kind: 'electron', remote: true, dictation: native } })
    expect(dictationSource()).toBeUndefined()
    browser({ latchShell: { kind: 'electron' } })
    expect(dictationSource()).toBeUndefined()
    expect(LocalRecognition.available).not.toHaveBeenCalled()
  })

  it('refuses insecure, cloud-only and application contexts', () => {
    browser({ isSecureContext: false })
    expect(dictationSource()).toBeUndefined()
    browser({ location: { protocol: 'latch:' } })
    expect(dictationSource()).toBeUndefined()
    browser({
      SpeechRecognition: class {
        static available = LocalRecognition.available
      },
    })
    expect(dictationSource()).toBeUndefined()
    expect(LocalRecognition.available).not.toHaveBeenCalled()
  })

  it('requires local processing for queries, downloads and recognition; returns only finalized text', async () => {
    browser()
    const source = dictationSource()!
    expect(LocalRecognition.available).not.toHaveBeenCalled()
    LocalRecognition.available.mockResolvedValueOnce('downloadable')
    expect(await source.available('zh-CN')).toBe('downloadable')
    expect(LocalRecognition.available).toHaveBeenCalledWith({ langs: ['zh-CN'], processLocally: true })
    expect(await source.install?.('zh-CN')).toBe(true)
    expect(LocalRecognition.install).toHaveBeenCalledWith({ langs: ['zh-CN'], processLocally: true })
    const events: DictationEvent[] = []
    const unsubscribe = source.subscribe(event => events.push(event))
    expect(await source.start('first', 'zh-CN')).toBe(true)
    const speech = LocalRecognition.current
    expect(speech.processLocally).toBe(true)
    expect(speech.lang).toBe('zh-CN')
    speech.onaudiostart()
    speech.onresult({
      results: [
        { 0: { transcript: '检查' }, isFinal: true },
        { 0: { transcript: '网络' }, isFinal: false },
      ],
    })
    await source.stop('different')
    expect(speech.stop).not.toHaveBeenCalled()
    await source.stop('first')
    expect(speech.stop).toHaveBeenCalledOnce()
    speech.onend()
    expect(events).toEqual([
      { id: 'first', type: 'ready' },
      { id: 'first', type: 'partial', text: '检查网络' },
      { id: 'first', type: 'final', text: '检查' },
    ])

    expect(await source.start('next', 'en-US')).toBe(true)
    await source.cancel('next')
    expect(LocalRecognition.current.abort).toHaveBeenCalledOnce()
    LocalRecognition.current.onend()
    speech.onend()
    expect(events).toHaveLength(3)
    unsubscribe()
  })
})
