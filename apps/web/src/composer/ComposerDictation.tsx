import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Button, CloseGlyph, Icon, IconButton, Menu, Tooltip } from '@latch-code/ui'
import { Mic } from 'lucide-react'
import {
  DICTATION_LANGUAGES,
  DICTATION_SETTINGS_COPY,
  desktopDictationNeedsRestart,
  dictationLocale,
  dictationMicrophoneNote,
  dictationSource,
} from '../core/dictation.ts'
import { defineCopy } from '../core/i18n.ts'
import type { DictationError } from '../core/shell.ts'
import { setPreference, usePreferences } from '../preferences.ts'
import type { PromptInput } from './PromptEditor.tsx'

const COPY = defineCopy(
  {
    start: '开始听写',
    stop: '完成听写',
    done: '完成',
    cancelAction: '取消',
    hint: '点按开始或结束，按住说话，松开完成。右键设置听写语言。',
    starting: '正在启动听写…',
    recording: '正在听写…',
    listening: '听写中',
    finishing: '正在整理听写…',
    wait: '完成或取消听写后可发送',
    cancel: '取消听写',
    dismiss: '关闭听写提示',
    empty: '没有听到可识别的语音，请再试一次。',
    denied: '无法使用听写。请在系统或浏览器设置中允许麦克风和语音识别，再试一次。',
    unavailable: '当前环境或语言无法在设备上识别。可更换听写语言，或在输入框使用系统听写。',
    restartRequired: '请完全退出并重新打开 Latch，再开始听写。',
    failed: '听写中断了，请再试一次。',
    downloadable: '当前听写语言需要下载离线语言包。',
    downloading: '正在下载离线语言包…',
    downloaded: '离线语言包已下载，再点麦克风开始听写。',
    downloadFailed: '语言包下载失败，再点麦克风重试。',
    download: '下载语言包',
    deniedHere: '无法使用听写。请在系统设置中允许 Latch 使用麦克风和语音识别，再试一次。',
    openSettings: '打开系统设置',
  },
  {
    start: 'Start dictation',
    stop: 'Finish dictation',
    done: 'Done',
    cancelAction: 'Cancel',
    hint: 'Click to start or finish. Hold to talk and release to finish. Right-click to choose a language.',
    starting: 'Starting dictation…',
    recording: 'Listening…',
    listening: 'Listening',
    finishing: 'Finishing dictation…',
    wait: 'Finish or cancel dictation to send',
    cancel: 'Cancel dictation',
    dismiss: 'Dismiss dictation message',
    empty: 'No speech was recognized. Try again.',
    denied: 'Dictation needs microphone and speech recognition access. Allow access in your system or browser settings, then try again.',
    unavailable:
      'On-device recognition is unavailable for this environment or language. Choose another language or use system dictation in the input.',
    restartRequired: 'Quit Latch completely and reopen it to start dictation.',
    failed: 'Dictation was interrupted. Try again.',
    downloadable: 'This language needs an on-device speech pack.',
    downloading: 'Downloading the on-device speech pack…',
    downloaded: 'The speech pack is ready. Press the microphone to start dictation.',
    downloadFailed: 'Could not download the speech pack. Press the microphone to try again.',
    download: 'Download speech pack',
    deniedHere: 'Dictation is off. Allow Latch to use the microphone and speech recognition in System Settings, then try again.',
    openSettings: 'Open System Settings',
  },
)

type Phase = 'starting' | 'recording' | 'finishing'
type DraftAnchor = { value: string; at: number }
type Working = {
  phase: Phase
  anchor: DraftAnchor
  text?: string | undefined
  startedAt?: number | undefined
  endedAt?: number | undefined
}
type VoiceState =
  | Working
  | { message: DictationError | 'restartRequired' | 'empty' | 'downloading' | 'downloaded' | 'downloadFailed' }
  | { message: 'downloadable'; locale: string }
type Attempt = Working & {
  id: string
  input: PromptInput
  requested: boolean
  dispose?: () => void
  stopTimeout?: ReturnType<typeof setTimeout>
  frame?: number
}

const WORD_EDGE = /[\p{Script=Latin}\p{Number}_]/u

function transcriptEdit(value: string, anchor: DraftAnchor, transcript: string) {
  const at = value === anchor.value ? anchor.at : value.length
  // Recognition does not include boundaries with typed words. Leave CJK and punctuation as spoken.
  const leading = WORD_EDGE.test(value[at - 1] ?? '') && WORD_EDGE.test(transcript[0]!) ? ' ' : ''
  const trailing = WORD_EDGE.test(transcript.at(-1)!) && WORD_EDGE.test(value[at] ?? '') ? ' ' : ''
  return { at, text: leading + transcript + trailing, caret: at + leading.length + transcript.length }
}

export function useComposerDictation(inputRef: RefObject<PromptInput | null>, scope: string | undefined, enabled: boolean) {
  const [source] = useState(dictationSource)
  const [state, setState] = useState<VoiceState>()
  const button = useRef<HTMLButtonElement>(null)
  const attempt = useRef<Attempt | undefined>(undefined)
  const download = useRef<string | undefined>(undefined)
  const { dictationLanguage } = usePreferences()

  function show({ phase, anchor, text, startedAt, endedAt }: Working) {
    setState({ phase, anchor, text, startedAt, endedAt })
  }

  function finishCapture(run: Attempt) {
    if (run.phase === 'finishing') return
    run.phase = 'finishing'
    if (run.startedAt !== undefined) run.endedAt = performance.now()
  }

  function clear() {
    const run = attempt.current
    if (!run) return undefined
    attempt.current = undefined
    run.dispose?.()
    clearTimeout(run.stopTimeout)
    if (run.frame !== undefined) cancelAnimationFrame(run.frame)
    return run
  }

  function release() {
    const run = clear()
    if (run?.requested) void source?.cancel(run.id).catch(() => undefined)
    return run !== undefined
  }

  function cancel() {
    if (!release()) return false
    setState(undefined)
    return true
  }

  useLayoutEffect(() => {
    setState(undefined)
    if (scope === undefined || !enabled) return
    const visibility = () => {
      if (document.hidden) cancel()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', cancel)
    return () => {
      release()
      download.current = undefined
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', cancel)
    }
  }, [scope, enabled])

  async function start(): Promise<void> {
    const input = inputRef.current
    if (!enabled || scope === undefined || attempt.current || download.current || !input || input.disabled || document.hidden) return
    if (!source) {
      setState({ message: desktopDictationNeedsRestart() ? 'restartRequired' : 'unavailable' })
      return
    }
    const run: Attempt = {
      id: crypto.randomUUID(),
      input,
      anchor: { value: input.value, at: input.selectionEnd },
      phase: 'starting',
      requested: false,
    }
    const locale = dictationLocale(dictationLanguage)
    attempt.current = run
    show(run)
    const isCurrent = () => attempt.current === run
    const failed = (message: DictationError | 'restartRequired') => {
      if (!isCurrent()) return
      release()
      setState({ message })
    }
    try {
      const available = await source.available(locale)
      if (!isCurrent()) return
      if (available !== 'available') {
        clear()
        setState(available === 'downloadable' ? { message: available, locale } : { message: available })
        return
      }
      run.dispose = source.subscribe(event => {
        if (!isCurrent() || event.id !== run.id) return
        if (event.type === 'ready') {
          if (run.phase !== 'starting') return
          run.phase = 'recording'
          run.startedAt = performance.now()
          show(run)
        } else if (event.type === 'partial') {
          run.text = event.text.trim()
          show(run)
        } else if (event.type === 'canceled') {
          clear()
          setState(undefined)
        } else if (event.type === 'error') {
          failed(event.reason)
        } else if (event.type === 'final') {
          finishCapture(run)
          clearTimeout(run.stopTimeout)
          const transcript = event.text.trim()
          const commit = () => {
            if (!isCurrent()) return
            if (inputRef.current !== run.input || input.disabled || !input.element.isConnected || document.hidden) {
              cancel()
              return
            }
            if (transcript && input.composing) {
              run.frame = requestAnimationFrame(commit)
              return
            }
            clear()
            setState(transcript ? undefined : { message: 'empty' })
            if (!transcript) return
            const value = input.value
            const { at, text, caret } = transcriptEdit(value, run.anchor, transcript)
            input.edit(value.slice(0, at) + text + value.slice(at), { start: caret, end: caret })
            if (document.activeElement === button.current && !matchMedia('(pointer: coarse)').matches) input.focus({ preventScroll: true })
          }
          run.text = transcript
          show(run)
          commit()
        }
      })
      run.requested = true
      if (!(await source.start(run.id, locale))) failed('failed')
    } catch (error) {
      failed(desktopDictationNeedsRestart(error) ? 'restartRequired' : 'failed')
    }
  }

  async function install() {
    if (!source?.install || !state || !('message' in state) || state.message !== 'downloadable') return
    const { locale } = state
    if (locale !== dictationLocale(dictationLanguage)) {
      setState(undefined)
      return
    }
    const id = crypto.randomUUID()
    download.current = id
    setState({ message: 'downloading' })
    let installed = false
    try {
      installed = await source.install(locale)
    } catch {
      installed = false
    } finally {
      if (download.current === id) {
        download.current = undefined
        setState({ message: installed ? 'downloaded' : 'downloadFailed' })
      }
    }
  }

  function finish() {
    const run = attempt.current
    if (!run || run.phase === 'finishing') return
    if (!run.requested) {
      cancel()
      return
    }
    finishCapture(run)
    show(run)
    const failed = () => {
      if (attempt.current !== run) return
      release()
      setState({ message: 'failed' })
    }
    run.stopTimeout = setTimeout(failed, 12_000)
    void source?.stop(run.id).catch(failed)
  }

  const working = state && 'phase' in state ? state : undefined
  return {
    state,
    button,
    start,
    finish,
    cancel,
    install,
    // Only this Mac's app can open the pane; a browser's permission sits in the browser.
    openSettings: source?.openSettings ? () => void source.openSettings?.().catch(() => undefined) : undefined,
    dismiss: () => setState(undefined),
    active: () => attempt.current !== undefined,
    wait: working ? COPY.wait : undefined,
    phase: working?.phase,
    phaseLabel: working ? COPY[working.phase] : undefined,
    startedAt: working?.startedAt,
    endedAt: working?.endedAt,
    preview: (value: string) => (working?.text ? transcriptEdit(value, working.anchor, working.text) : undefined),
  }
}

type Dictation = ReturnType<typeof useComposerDictation>

const HOLD_TO_TALK_MS = 320

export function ComposerMicrophone({ dictation, disabled }: { dictation: Dictation; disabled: boolean }) {
  const { dictationLanguage } = usePreferences()
  const hold = useRef<
    | {
        pointerId: number
        pointerType: string
        x: number
        y: number
        started: boolean
        timer: ReturnType<typeof setTimeout>
      }
    | undefined
  >(undefined)
  const ignoreClick = useRef(false)
  const phase = dictation.state && 'phase' in dictation.state ? dictation.state.phase : undefined
  const finishing = phase === 'finishing'
  const clearHold = () => {
    const press = hold.current
    if (press) {
      clearTimeout(press.timer)
      hold.current = undefined
      ignoreClick.current = press.started
    }
    return press
  }
  useLayoutEffect(() => {
    if (disabled) return
    const blur = () => {
      if (clearHold()?.started) dictation.cancel()
    }
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('blur', blur)
      clearHold()
    }
  }, [disabled])

  return (
    <Menu
      label={DICTATION_SETTINGS_COPY.language}
      side="top"
      align="end"
      size="sm"
      selection
      footer={<p className="dictation-device-note">{dictationMicrophoneNote()}</p>}
      sections={() => [
        {
          id: 'dictation-language',
          items: DICTATION_LANGUAGES.map(language => ({
            id: language,
            label: DICTATION_SETTINGS_COPY.languages[language],
            checked: dictationLanguage === language,
            onSelect: () => {
              setPreference('dictationLanguage', language)
              if (!dictation.active()) dictation.dismiss()
            },
          })),
        },
      ]}
      trigger={menu => (
        <Tooltip content={finishing ? COPY.finishing : phase ? COPY.stop : COPY.hint}>
          <button
            ref={node => {
              menu.ref.current = node
              dictation.button.current = node
            }}
            type="button"
            className="composer-microphone"
            data-context-gesture=""
            aria-label={phase ? COPY.stop : COPY.start}
            aria-busy={finishing || undefined}
            aria-disabled={disabled || finishing || undefined}
            aria-expanded={phase ? undefined : menu['aria-expanded']}
            aria-keyshortcuts={phase ? undefined : 'Shift+F10'}
            data-phase={phase}
            onContextMenu={event => {
              event.preventDefault()
              if (phase || hold.current?.pointerType === 'touch') return
              if (!menu['aria-expanded']) menu.onClick()
            }}
            onKeyDown={event => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault()
                if (!phase && !menu['aria-expanded']) menu.onClick()
              } else if (event.repeat && event.key === 'Enter') event.preventDefault()
              else if (!phase) menu.onKeyDown(event)
            }}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return
              ignoreClick.current = false
              if (disabled || finishing || dictation.active() || menu['aria-expanded']) return
              event.currentTarget.setPointerCapture(event.pointerId)
              const press = {
                pointerId: event.pointerId,
                pointerType: event.pointerType,
                x: event.clientX,
                y: event.clientY,
                started: false,
                timer: setTimeout(() => {
                  press.started = true
                  void dictation.start()
                }, HOLD_TO_TALK_MS),
              }
              hold.current = press
            }}
            onPointerMove={event => {
              const press = hold.current
              if (
                press?.pointerId === event.pointerId
                && !press.started
                && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10
              ) {
                clearHold()
                ignoreClick.current = true
              }
            }}
            onPointerUp={event => {
              if (hold.current?.pointerId === event.pointerId && clearHold()?.started) dictation.finish()
            }}
            onPointerCancel={event => {
              if (hold.current?.pointerId === event.pointerId && clearHold()?.started) dictation.cancel()
            }}
            onLostPointerCapture={event => {
              if (hold.current?.pointerId === event.pointerId && clearHold()?.started) dictation.cancel()
            }}
            onClick={event => {
              if (disabled || finishing) return
              if (event.detail > 0 && ignoreClick.current) return
              if (menu['aria-expanded']) menu.onClick()
              else if (dictation.active()) dictation.finish()
              else void dictation.start()
            }}>
            {phase ? <span className="composer-voice-done">{COPY.done}</span> : <Icon icon={Mic} size={16} />}
          </button>
        </Tooltip>
      )}
    />
  )
}

export function CancelDictationButton({ dictation }: { dictation: Dictation }) {
  return (
    <Button
      className="composer-dictation-cancel"
      variant="ghost"
      size="sm"
      aria-label={COPY.cancel}
      onClick={() => {
        dictation.cancel()
        dictation.button.current?.focus({ preventScroll: true })
      }}>
      {COPY.cancelAction}
    </Button>
  )
}

function VoiceElapsed({ startedAt, endedAt }: { startedAt: number | undefined; endedAt: number | undefined }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (startedAt === undefined || endedAt !== undefined) return
    let timer: ReturnType<typeof setTimeout>
    const update = () => {
      const elapsed = Math.max(0, performance.now() - startedAt)
      setSeconds(Math.floor(elapsed / 1000))
      timer = setTimeout(update, 1000 - (elapsed % 1000))
    }
    update()
    return () => clearTimeout(timer)
  }, [startedAt, endedAt])
  if (startedAt === undefined) return null
  const shown = endedAt === undefined ? seconds : Math.floor((endedAt - startedAt) / 1000)
  return (
    <span className="composer-voice-elapsed">
      {Math.floor(shown / 60)}:{String(shown % 60).padStart(2, '0')}
    </span>
  )
}

export function ComposerVoiceToolbar({ dictation }: { dictation: Dictation }) {
  return (
    <div className="composer-voice-toolbar" data-phase={dictation.phase} aria-hidden="true">
      <Icon icon={Mic} size={14} className="composer-voice-glyph" />
      <span className="composer-voice-phase">{dictation.phase === 'recording' ? COPY.listening : dictation.phaseLabel}</span>
      <VoiceElapsed key={dictation.startedAt} startedAt={dictation.startedAt} endedAt={dictation.endedAt} />
    </div>
  )
}

export function ComposerDictationStatus({ dictation }: { dictation: Dictation }) {
  const { state } = dictation
  const message = state && 'message' in state ? state.message : undefined
  return (
    <>
      <span className="sr-only composer-dictation-live" role="status">
        {dictation.phaseLabel}
      </span>
      {message && (
        <div className="composer-dictation" data-message={message}>
          <div className="composer-dictation-state" role="status">
            {message === 'denied' && dictation.openSettings ? COPY.deniedHere : COPY[message]}
          </div>
          {message === 'denied' && dictation.openSettings && (
            <Button variant="secondary" size="sm" onClick={dictation.openSettings}>
              {COPY.openSettings}
            </Button>
          )}
          {message === 'downloadable' ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void dictation.install()
                dictation.button.current?.focus({ preventScroll: true })
              }}>
              {COPY.download}
            </Button>
          ) : (
            <IconButton
              icon={CloseGlyph}
              label={COPY.dismiss}
              size="sm"
              onClick={() => {
                dictation.dismiss()
                dictation.button.current?.focus({ preventScroll: true })
              }}
            />
          )}
        </div>
      )}
    </>
  )
}
