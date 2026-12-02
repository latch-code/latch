import { defineCopy } from './i18n.ts'
import { currentShell, type DictationError, type DictationEvent, type ShellDictation } from './shell.ts'

export type DictationLanguage = 'system' | 'zh-CN' | 'en-US'
export const DICTATION_LANGUAGES: readonly DictationLanguage[] = ['system', 'zh-CN', 'en-US']

export const DICTATION_SETTINGS_COPY = defineCopy(
  {
    language: '听写语言',
    languages: { system: '跟随系统', 'zh-CN': '普通话', 'en-US': '英语' },
    microphone: '听写使用系统默认麦克风。',
    microphoneMac: '听写使用系统默认麦克风。可在「系统设置 › 声音 › 输入」更改。',
  },
  {
    language: 'Dictation language',
    languages: { system: 'System', 'zh-CN': 'Mandarin', 'en-US': 'English' },
    microphone: 'Dictation uses the default microphone on this device.',
    microphoneMac: 'Dictation uses the default microphone. To change it, open System Settings › Sound › Input.',
  },
)

export function dictationLocale(language: DictationLanguage): string {
  return language === 'system' ? navigator.language || 'en-US' : language
}

export function dictationMicrophoneNote(): string {
  const shell = currentShell()
  // Desktop-mode Safari on iPad can report MacIntel, with touch points.
  const mac = shell ? shell.platform === 'darwin' : /Mac/u.test(navigator.platform) && navigator.maxTouchPoints === 0
  return mac ? DICTATION_SETTINGS_COPY.microphoneMac : DICTATION_SETTINGS_COPY.microphone
}

interface LocalRecognition {
  processLocally: boolean
  lang: string
  continuous: boolean
  interimResults: boolean
  onaudiostart: (() => void) | null
  onresult: ((event: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

type LocalRecognitionConstructor = {
  new (): LocalRecognition
  available(options: LocalRecognitionOptions): Promise<string>
  install?(options: LocalRecognitionOptions): Promise<boolean>
}

type LocalRecognitionOptions = { langs: string[]; processLocally: true }
type DictationAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable'

export interface DictationSource extends Omit<ShellDictation, 'available'> {
  available(locale: string): Promise<DictationAvailability>
  install?(locale: string): Promise<boolean>
}

export function desktopDictationNeedsRestart(error?: unknown): boolean {
  const shell = currentShell()
  if (shell?.platform !== 'darwin' || shell.remote) return false
  // A refreshed page can have an older preload, or a fresh preload with the previous main process.
  return !shell.dictation || (error instanceof Error && error.message.endsWith("No handler registered for 'latch:dictation:available'"))
}

export function dictationSource(): DictationSource | undefined {
  if (typeof window === 'undefined') return undefined
  const shell = currentShell()
  if (shell) {
    const native = shell.remote ? undefined : shell.dictation
    if (!native) return undefined
    return { ...native, available: async () => ((await native.available()) ? 'available' : 'unavailable') }
  }
  if (!window.isSecureContext || !['https:', 'http:'].includes(window.location.protocol)) return undefined
  const { SpeechRecognition, webkitSpeechRecognition } = window as Window & {
    SpeechRecognition?: LocalRecognitionConstructor
    webkitSpeechRecognition?: LocalRecognitionConstructor
  }
  const Recognition = SpeechRecognition ?? webkitSpeechRecognition
  if (!Recognition || typeof Recognition.available !== 'function' || !('processLocally' in Recognition.prototype)) return undefined
  return browserDictation(Recognition)
}

function browserError(error: string): DictationError {
  if (error === 'not-allowed') return 'denied'
  if (error === 'language-not-supported' || error === 'service-not-allowed' || error === 'network') return 'unavailable'
  return 'failed'
}

function browserDictation(Recognition: LocalRecognitionConstructor): DictationSource {
  let active: { id: string; recognition: LocalRecognition } | undefined
  const listeners = new Set<(event: DictationEvent) => void>()
  const emit = (event: DictationEvent) => {
    for (const listener of listeners) listener(event)
  }
  const options = (locale: string): LocalRecognitionOptions => ({ langs: [locale], processLocally: true })
  const install = typeof Recognition.install === 'function'
  return {
    async available(locale) {
      const status = await Recognition.available(options(locale))
      if (status === 'available' || status === 'downloading' || (status === 'downloadable' && install)) return status
      return 'unavailable'
    },
    ...(install ? { install: (locale: string) => Recognition.install!(options(locale)) } : {}),
    async start(id, locale) {
      if (active) return false
      const recognition = new Recognition()
      recognition.processLocally = true
      if (recognition.processLocally !== true) return false
      const run = { id, recognition }
      const current = () => active === run
      let finalText = ''
      const finish = (event: DictationEvent) => {
        if (!current()) return
        active = undefined
        emit(event)
      }
      recognition.lang = locale
      recognition.continuous = true
      recognition.interimResults = true
      recognition.onaudiostart = () => {
        if (current()) emit({ id, type: 'ready' })
      }
      recognition.onresult = event => {
        if (!current()) return
        const results = Array.from(event.results)
        finalText = results
          .filter(result => result.isFinal)
          .map(result => result[0].transcript)
          .join('')
        emit({ id, type: 'partial', text: results.map(result => result[0].transcript).join('') })
      }
      recognition.onerror = event => {
        if (event.error === 'no-speech') finish({ id, type: 'final', text: finalText })
        else if (event.error === 'aborted') finish({ id, type: 'canceled' })
        else finish({ id, type: 'error', reason: browserError(event.error) })
      }
      recognition.onend = () => finish({ id, type: 'final', text: finalText })
      active = run
      try {
        recognition.start()
        return true
      } catch (error) {
        if (current()) active = undefined
        throw error
      }
    },
    async stop(id) {
      if (active?.id === id) active.recognition.stop()
    },
    async cancel(id) {
      if (active?.id !== id) return
      const { recognition } = active
      active = undefined
      recognition.abort()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
