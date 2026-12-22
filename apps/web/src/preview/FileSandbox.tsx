import { useEffect, useMemo, useRef, useState } from 'react'
import { InlineNotice, Loading } from '@latch-code/ui'
import { currentShell, shellFrameUrl } from '../core/shell.ts'
import { isFrameCommand, isFrameEvent, type FrameInput } from './types.ts'
import { currentLocale, defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    stopped: '文档预览已停止，请关闭后重新打开。',
    showing: '正在显示文档…',
    preview: '文档预览',
  },
  {
    stopped: 'The preview stopped. Close and reopen it.',
    showing: 'Showing document…',
    preview: 'Document preview',
  },
)

/** Untrusted document bytes have no access to Host objects or trusted demand-package React panels. */
export function FileSandbox({
  kind,
  data,
  versionKey,
  options,
  onMessage,
  onChannel,
  onStopped,
  frameTitle,
  loadingLabel,
  stoppedLabel,
  canvas,
  focusOnReady,
}: FrameInput) {
  const frame = useRef<HTMLIFrameElement>(null)
  const locale = useLocale()
  const notesPort = useRef<MessagePort>(undefined)
  useEffect(() => {
    notesPort.current?.postMessage({ type: 'language', locale })
  }, [locale])
  const latest = useRef({ onMessage, onChannel, onStopped, options })
  latest.current = { onMessage, onChannel, onStopped, options }
  const [stopped, setStopped] = useState(false)
  const [ready, setReady] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState<{ width: number; height: number }>()
  // Only what this frame was opened for: an update to the file must not take the keyboard from the composer.
  const focusWhenShown = useRef(focusOnReady === true)
  useEffect(() => {
    if (!ready || !focusWhenShown.current) return
    focusWhenShown.current = false
    frame.current?.focus()
  }, [ready])
  const fitted = canvas !== undefined
  useEffect(() => {
    const element = box.current
    if (!fitted || !element) return undefined
    const observer = new ResizeObserver(() => {
      setRoom({ width: element.clientWidth, height: element.clientHeight })
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [fitted])
  const scale = canvas && room ? Math.min(room.width / canvas.width, room.height / canvas.height) : 0
  // Widgets receive live theme token updates over MessagePort, so theme switches must not tear down widget state.
  const themeReloadKey = kind === 'widget' ? undefined : options?.theme
  const nonce = useMemo(() => crypto.randomUUID().replaceAll('-', ''), [kind, data, versionKey, themeReloadKey, options?.showChanges])
  const name =
    kind === 'html' || kind === 'html-script' || kind === 'widget' ? kind : kind === 'mermaid' || kind === 'svg' ? 'diagram' : 'office'
  const src = currentShell()
    ? `${shellFrameUrl('preview', `${name}.html`)}#nonce=${nonce}`
    : `/link/preview-frame/${name}.html#nonce=${nonce}`
  useEffect(() => {
    setStopped(false)
    setReady(false)
    let disposed = false,
      initialized = false,
      loaded = false
    const channel = new MessageChannel()
    const fail = () => {
      if (disposed) return
      disposed = true
      clearTimeout(timer)
      channel.port1.close()
      channel.port2.close()
      notesPort.current = undefined
      latest.current.onChannel?.(undefined)
      setStopped(true)
      latest.current.onStopped?.()
    }
    const timer = setTimeout(fail, 15_000)
    const receive = (event: MessageEvent<unknown>) => {
      const value = event.data
      if (
        disposed
        || initialized
        || event.source !== frame.current?.contentWindow
        || event.origin !== 'null'
        || !value
        || typeof value !== 'object'
        || Array.isArray(value)
      )
        return
      const message = value as Record<string, unknown>
      if (Object.keys(message).length !== 3 || message.type !== 'ready' || message.protocol !== 1 || message.nonce !== nonce) return
      initialized = true
      const currentOptions = latest.current.options
      const buffer = data.slice(0)
      const safeOptions = {
        theme: currentOptions?.theme === 'dark' ? 'dark' : 'light',
        ...(kind === 'pptx' ? { locale: currentLocale() } : {}),
        showChanges: currentOptions?.showChanges === true,
        ...(Number.isInteger(currentOptions?.pageIndex)
        && Number(currentOptions?.pageIndex) >= 0
        && Number(currentOptions?.pageIndex) <= 9999
          ? { pageIndex: currentOptions!.pageIndex }
          : {}),
        fit: currentOptions?.fit !== false,
        ...(Number.isInteger(currentOptions?.zoomPercent)
        && Number(currentOptions?.zoomPercent) >= 10
        && Number(currentOptions?.zoomPercent) <= 400
          ? { zoomPercent: currentOptions!.zoomPercent }
          : {}),
        ...(kind === 'widget' && currentOptions?.tokens && typeof currentOptions.tokens === 'object'
          ? { tokens: currentOptions.tokens }
          : {}),
        ...(kind === 'widget' && typeof currentOptions?.mcpTool === 'string' ? { mcpTool: currentOptions.mcpTool } : {}),
        ...(kind === 'widget' && typeof currentOptions?.mcpOutput === 'string' ? { mcpOutput: currentOptions.mcpOutput } : {}),
      }
      channel.port1.onmessage = message => {
        if (disposed) return
        if (!isFrameEvent(message.data)) {
          fail()
          return
        }
        const value = message.data
        if (value.type === 'rendered' || value.type === 'diagram' || value.type === 'html') {
          // A page's scripts run after its first report and can hang, so only the last one ends the watch.
          if (value.type !== 'html' || value.settled) clearTimeout(timer)
          if (kind !== 'widget' || (value.type === 'html' && value.settled)) setReady(true)
        }
        if (value.type === 'error') clearTimeout(timer)
        latest.current.onMessage?.(value, { versionKey, data })
      }
      channel.port1.onmessageerror = fail
      channel.port1.start()
      if (kind === 'pptx') notesPort.current = channel.port1
      latest.current.onChannel?.(command => {
        if (!disposed && isFrameCommand(command)) channel.port1.postMessage(command)
      })
      frame.current!.contentWindow!.postMessage({ type: 'init', protocol: 1, nonce, kind, data: buffer, options: safeOptions }, '*', [
        channel.port2,
        buffer,
      ])
    }
    const load = () => {
      if (loaded) fail()
      else loaded = true
    }
    const element = frame.current
    // Attach listeners before navigating the iframe so fast cached bootstraps (like 16 KiB `widget.html`) can never
    // post `ready` before `receive` is listening.
    window.addEventListener('message', receive)
    element?.addEventListener('load', load)
    if (element) element.src = src
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('message', receive)
      element?.removeEventListener('load', load)
      channel.port1.close()
      channel.port2.close()
      notesPort.current = undefined
      latest.current.onChannel?.(undefined)
    }
  }, [kind, data, nonce, src, versionKey, themeReloadKey, options?.showChanges])
  return (
    <div ref={box} className={canvas ? 'file-sandbox fitted' : 'file-sandbox'} onClick={canvas ? () => frame.current?.focus() : undefined}>
      {stopped ? (
        <InlineNotice tone="error">{stoppedLabel ?? COPY.stopped}</InlineNotice>
      ) : (
        <>
          {!ready && <Loading label={loadingLabel ?? COPY.showing} />}
          <iframe
            key={nonce}
            inert={kind === 'widget' && !ready ? true : undefined}
            ref={frame}
            title={frameTitle ?? COPY.preview}
            // The frame keeps a real viewport, so its own layout, pointer targets and resize events all stay true.
            style={
              canvas && room
                ? {
                    width: canvas.width,
                    height: canvas.height,
                    transform: `translate(${(room.width - canvas.width * scale) / 2}px, ${(room.height - canvas.height * scale) / 2}px) scale(${scale})`,
                  }
                : undefined
            }
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
          />
        </>
      )}
    </div>
  )
}
