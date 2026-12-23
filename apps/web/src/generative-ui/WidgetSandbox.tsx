import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { containsSecret, type LatchUiWidgetDocument, type McpAppMeta } from '@latch-code/protocol'
import { Button, InlineNotice, Loading, writeClipboard } from '@latch-code/ui'
import { Play, RotateCcw } from 'lucide-react'
import { VisibleText } from '../components/VisibleText.tsx'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { useSecureCover } from '../plugin-pages/secureCover.ts'
import { FileSandbox } from '../preview/FileSandbox.tsx'
import { openDocumentLink } from '../preview/openLink.ts'
import { isFrameEvent, type FrameCommand } from '../preview/types.ts'
import { ReplyViewport, useSeen } from '../preview/viewportGate.ts'
import { PromptConfirmation, useGenerativeUiActions } from './actionContext.tsx'
import { useWidgetPoolSlot } from './widgetPool.ts'

const COPY = defineCopy(
  {
    runWidget: '运行交互画布',
    resumeWidget: '恢复画布',
    restartWidget: '重新运行',
    resetWidget: '重置画布',
    staticPreview: '仅查看静态内容',
    hibernated: '已休眠以节省内存，点击恢复交互。',
    frozen: '交互画布长时间无响应，已停止脚本。',
    loadingWidget: '正在载入交互画布…',
    widgetTitle: '交互画布',
    stoppedWidget: '交互画布已停止运行，可重新加载、切换静态预览或查看源码。',
    shellNeedsRestart: '请重启 Latch 桌面端以运行交互画布脚本；当前可查看静态预览或源码。',
    exported: (name: string) => `已导出 ${name}`,
    macOnly: '交互脚本仅在 Mac 桌面端运行；当前可查看静态预览或源码。',
    loadingMcp: '正在载入 MCP 交互视图…',
    loadMcp: '载入 MCP 交互视图',
    legacyMcp: '旧视图无法核对来源，请在当前会话重新生成。',
    mcpLoadFailed: '无法载入该 MCP 交互视图，请重试或在当前会话重新生成。',
    renderFailed: '画布无法显示，可切换源码查看。',
    applyContext: '带入当前状态到输入框',
    copied: '已复制',
    filled: '已填入输入框',
    secretBlocked: '内容疑似包含密钥，已阻止发送。',
    readOnly: '当前只读，已复制到剪贴板。',
  },
  {
    runWidget: 'Run interactive canvas',
    resumeWidget: 'Resume canvas',
    restartWidget: 'Restart canvas',
    resetWidget: 'Reset canvas',
    staticPreview: 'Static preview only',
    hibernated: 'Paused in the background to save memory. Resume to interact.',
    frozen: 'The interactive canvas stopped responding and its scripts were terminated.',
    loadingWidget: 'Loading interactive canvas…',
    widgetTitle: 'Interactive canvas',
    stoppedWidget: 'The interactive canvas stopped. Reload it, open a static preview, or inspect the source.',
    shellNeedsRestart: 'Restart the Latch desktop app to run interactive canvas scripts. Static preview and source remain available.',
    exported: (name: string) => `Exported ${name}`,
    macOnly: 'Interactive scripts run only in Latch on this Mac. Static preview and source remain available.',
    loadingMcp: 'Loading MCP interactive view…',
    loadMcp: 'Load MCP interactive view',
    legacyMcp: 'This older view has no verified source. Generate it again in this conversation.',
    mcpLoadFailed: 'Could not load this MCP interactive view. Retry or generate it again.',
    renderFailed: 'The canvas could not be rendered. Switch to source view to inspect it.',
    applyContext: 'Use canvas state in composer',
    copied: 'Copied',
    filled: 'Filled into composer',
    secretBlocked: 'Blocked because the message looks like a secret.',
    readOnly: 'Read-only view; copied instead.',
  },
)

const WATCHDOG_INTERVAL_MS = 4_000
const WATCHDOG_TIMEOUT_MS = 5_000

const THEME_TOKEN_NAMES = [
  '--canvas',
  '--sunken',
  '--raised',
  '--card',
  '--ink',
  '--ink-2',
  '--muted',
  '--faint',
  '--line',
  '--line-strong',
  '--accent',
  '--accent-ink',
  '--accent-soft',
  '--on-accent',
  '--amber',
  '--red',
  '--green',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--font',
  '--mono',
] as const

function readThemeTokens(): Record<string, string> {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return {}
  const styles = getComputedStyle(document.documentElement)
  const out: Record<string, string> = {}
  for (const name of THEME_TOKEN_NAMES) {
    const value = styles.getPropertyValue(name).trim()
    if (value) out[name] = value
  }
  return out
}

export function WidgetSandbox({
  widget,
  mcpApp,
  mcpOutput,
  expanded = false,
  staged = false,
  expanding = false,
}: {
  widget?: LatchUiWidgetDocument
  mcpApp?: McpAppMeta
  mcpOutput?: string
  expanded?: boolean
  staged?: boolean
  expanding?: boolean
}) {
  const api = useApi()
  useLocale()
  const slotId = useId()
  const theme = useShellTheme()
  const actions = useGenerativeUiActions()
  const viewport = useContext(ReplyViewport)
  const containerRef = useRef<HTMLDivElement>(null)
  const seen = useSeen(containerRef, viewport)
  const covered = useSecureCover(containerRef)
  const slot = useWidgetPoolSlot(slotId)
  const channelRef = useRef<((cmd: FrameCommand) => void) | undefined>(undefined)
  const pingSeqRef = useRef(0)
  const pendingPingAtRef = useRef<number | null>(null)
  const lastDownloadAtRef = useRef(0)

  const [wanted, setWanted] = useState(false)
  const [staticMode, setStaticMode] = useState(false)
  const [resource, setResource] = useState<{ url: string; html?: string | null }>()
  const resourceUrl =
    mcpApp?.viewId && actions.sessionId
      ? `mcp/servers/${encodeURIComponent(mcpApp.serverId)}/ui-resource?${new URLSearchParams({ sessionId: actions.sessionId, viewId: mcpApp.viewId })}`
      : undefined
  const reading = resource?.url === resourceUrl ? resource : undefined
  const mcpHtml = reading?.html
  const mcpLoading = reading !== undefined && mcpHtml === undefined
  const [height, setHeight] = useState<number>(widget?.height ?? 120)
  const [failed, setFailed] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [frozen, setFrozen] = useState(false)
  const [resetNonce, setResetNonce] = useState(0)
  const [widgetContext, setWidgetContext] = useState<string | null>(null)
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)

  const html = widget?.html ?? mcpHtml
  const canRunScripts = actions.canRunWidgetScripts && !staticMode

  // Opening a modal creates another slot. Keep the inline source (and its state) ahead of older idle frames.
  useEffect(() => {
    if (expanding && slot.active) slot.activate()
  }, [expanding, slot.active, slot.activate])

  // A pending resource load and a static preview awaiting confirmation do not consume live slots.
  useEffect(() => {
    if (!((widget && seen) || mcpHtml) || !actions.canRunWidgetScripts || wanted) return
    setWanted(true)
    slot.activate()
  }, [widget, seen, mcpHtml, actions.canRunWidgetScripts, wanted, slot.activate])

  useEffect(() => {
    if (!mcpLoading || !resourceUrl) return
    const request = new AbortController()
    const settle = (html: string | null) => {
      if (!request.signal.aborted) setResource({ url: resourceUrl, html })
    }
    void api<{ html: string }>(resourceUrl, { signal: request.signal }).then(
      result => settle(result.html || null),
      () => settle(null),
    )
    return () => request.abort()
  }, [api, mcpLoading, resourceUrl])

  // Sync live theme tokens into an active widget iframe whenever theme changes.
  useEffect(() => {
    if (!slot.active || !canRunScripts || frozen) return
    channelRef.current?.({ type: 'theme', theme, tokens: readThemeTokens() })
  }, [theme, slot.active, canRunScripts, frozen])

  // Heartbeat watchdog: detects runaway infinite loops inside a widget script and terminates the frame cleanly.
  useEffect(() => {
    if (!wanted || !slot.active || !canRunScripts || failed || stopped || frozen) {
      pendingPingAtRef.current = null
      return undefined
    }
    const timer = setInterval(() => {
      const send = channelRef.current
      if (!send) return
      const now = Date.now()
      if (pendingPingAtRef.current !== null && now - pendingPingAtRef.current > WATCHDOG_TIMEOUT_MS) {
        pendingPingAtRef.current = null
        setFrozen(true)
        return
      }
      if (pendingPingAtRef.current === null) {
        pendingPingAtRef.current = now
        send({ type: 'ping', seq: ++pingSeqRef.current })
      }
    }, WATCHDOG_INTERVAL_MS)
    return () => {
      clearInterval(timer)
      pendingPingAtRef.current = null
    }
  }, [wanted, slot.active, canRunScripts, failed, stopped, frozen])

  const restartWidget = useCallback(() => {
    pendingPingAtRef.current = null
    setFailed(false)
    setStopped(false)
    setFrozen(false)
    setWidgetContext(null)
    setResetNonce(n => n + 1)
    slot.activate()
  }, [slot.activate])

  const bytes = useMemo(() => (html ? new TextEncoder().encode(html).buffer : undefined), [html])
  const versionKey = useMemo(
    () => `${widget?.title ?? mcpApp?.viewId ?? ''}:${html?.length ?? 0}:${canRunScripts}:${resetNonce}`,
    [widget?.title, mcpApp?.viewId, html?.length, canRunScripts, resetNonce],
  )

  const onMessage = useCallback(
    (value: unknown) => {
      if (!isFrameEvent(value)) return
      if (value.type === 'pong') {
        pendingPingAtRef.current = null
        return
      }
      if (value.type === 'error') {
        setFailed(true)
        return
      }
      if (value.type === 'link') {
        openDocumentLink(value.href)
        return
      }
      if (value.type === 'widget-height') {
        setHeight(Math.max(120, Math.min(720, value.px)))
        return
      }
      if (value.type === 'widget-context') {
        const clean = value.summary.trim()
        setWidgetContext(clean && !containsSecret(clean) ? clean : null)
        return
      }
      if (value.type === 'widget-download') {
        // The opaque sandbox already gated on iframe `userActivation.isActive`; parent cooldown prevents burst abuse.
        const now = Date.now()
        if (now - lastDownloadAtRef.current < 1000) return
        lastDownloadAtRef.current = now
        try {
          const comma = value.dataUrl.indexOf(',')
          if (comma < 0) return
          const header = value.dataUrl.slice(0, comma)
          const body = value.dataUrl.slice(comma + 1)
          let blob: Blob
          if (/;base64$/iu.test(header)) {
            const binary = atob(body)
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
            blob = new Blob([bytes], { type: 'application/octet-stream' })
          } else {
            blob = new Blob([decodeURIComponent(body)], { type: 'application/octet-stream' })
          }
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = value.filename
          anchor.rel = 'noopener'
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          setTimeout(() => URL.revokeObjectURL(url), 60_000)
          setFeedback(COPY.exported(value.filename))
        } catch {
          /* Download declined or unsupported in this environment. */
        }
        return
      }
      if (value.type === 'widget-action') {
        if (value.kind === 'copy') {
          void writeClipboard(value.text).then(
            () => setFeedback(COPY.copied),
            () => {},
          )
          return
        }
        if (containsSecret(value.text)) {
          setFeedback(COPY.secretBlocked)
          return
        }
        if (!actions.canWrite) {
          void writeClipboard(value.text).then(
            () => setFeedback(COPY.readOnly),
            () => {},
          )
          return
        }
        if (value.kind === 'fill-prompt') {
          actions.fillPrompt?.(value.text)
          setFeedback(COPY.filled)
          return
        }
        // Widget send-prompt ALWAYS requires explicit visible confirmation outside the sandbox.
        setFeedback(null)
        setPendingPrompt(existing => existing ?? value.text)
        return
      }
      if (value.type === 'mcp-call' && mcpApp?.viewId && actions.sessionId && actions.canRunWidgetScripts) {
        // A restarted frame reuses m1, m2, ... . Only the channel that made the call may receive its reply.
        const reply = channelRef.current
        if (!reply) return
        let parsedArgs: Record<string, unknown> = {}
        try {
          const decoded = JSON.parse(value.argsJson) as unknown
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) parsedArgs = decoded as Record<string, unknown>
        } catch {
          reply({ type: 'mcp-result', id: value.id, text: 'Invalid arguments', isError: true })
          return
        }
        void api<{ text: string; isError?: boolean }>(`mcp/servers/${encodeURIComponent(mcpApp.serverId)}/ui-call`, {
          method: 'POST',
          body: { sessionId: actions.sessionId, viewId: mcpApp.viewId, tool: value.tool, arguments: parsedArgs },
        }).then(
          result => {
            if (channelRef.current !== reply) return
            reply({
              type: 'mcp-result',
              id: value.id,
              text: result.text,
              ...(result.isError ? { isError: true } : {}),
            })
          },
          () => {
            if (channelRef.current !== reply) return
            reply({ type: 'mcp-result', id: value.id, text: 'MCP call refused or failed.', isError: true })
          },
        )
      }
    },
    [api, actions, mcpApp],
  )

  const onChannel = useCallback((send: ((cmd: FrameCommand) => void) | undefined) => {
    channelRef.current = send
    if (!send) pendingPingAtRef.current = null
  }, [])

  const onStopped = useCallback(() => {
    pendingPingAtRef.current = null
    setStopped(true)
  }, [])

  const frameOptions = useMemo(
    () => ({
      theme,
      tokens: readThemeTokens(),
      ...(mcpApp ? { mcpTool: mcpApp.toolName, ...(mcpOutput ? { mcpOutput: mcpOutput.slice(0, 16_384) } : {}) } : {}),
    }),
    [theme, mcpApp, mcpOutput],
  )

  return (
    <div ref={containerRef} className="genui-widget">
      {mcpApp && !mcpHtml && (
        <div className="genui-widget-gate">
          {!mcpApp.viewId ? (
            <>
              <InlineNotice tone="warn" secure={false}>
                {COPY.legacyMcp}
              </InlineNotice>
              {mcpOutput && (
                <pre className="genui-raw-source">
                  <VisibleText text={mcpOutput} />
                </pre>
              )}
            </>
          ) : mcpLoading ? (
            <Loading label={COPY.loadingMcp} />
          ) : (
            <>
              {mcpHtml === null && (
                <InlineNotice tone="error" secure={false}>
                  {COPY.mcpLoadFailed}
                </InlineNotice>
              )}
              <Button
                size="sm"
                variant="secondary"
                icon={Play}
                onClick={() => resourceUrl && setResource({ url: resourceUrl })}
                disabled={!resourceUrl}>
                {COPY.loadMcp}
              </Button>
            </>
          )}
        </div>
      )}

      {html && !actions.canRunWidgetScripts && !staticMode && (
        <div className="genui-widget-gate">
          {widget?.summary && (
            <p className="genui-widget-summary">
              <VisibleText text={widget.summary} />
            </p>
          )}
          <InlineNotice tone="neutral" secure={false}>
            {actions.widgetShellNeedsRestart ? COPY.shellNeedsRestart : COPY.macOnly}
          </InlineNotice>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setStaticMode(true)
              setWanted(true)
              slot.activate()
            }}>
            {COPY.staticPreview}
          </Button>
        </div>
      )}

      {html && wanted && !slot.active && (
        <div className="genui-widget-gate">
          {widget?.summary && (
            <p className="genui-widget-summary">
              <VisibleText text={widget.summary} />
            </p>
          )}
          <p className="genui-widget-note">{COPY.hibernated}</p>
          <Button size="sm" variant="secondary" icon={Play} onClick={() => slot.activate()}>
            {COPY.resumeWidget}
          </Button>
        </div>
      )}

      {html && !wanted && actions.canRunWidgetScripts && (
        <div className="genui-widget-gate">
          {widget?.summary && (
            <p className="genui-widget-summary">
              <VisibleText text={widget.summary} />
            </p>
          )}
          <Button
            size="sm"
            variant="secondary"
            icon={Play}
            onClick={() => {
              setWanted(true)
              slot.activate()
            }}>
            {COPY.runWidget}
          </Button>
        </div>
      )}

      {bytes && wanted && slot.active && (canRunScripts || staticMode) && (
        <>
          {frozen ? (
            <div className="genui-widget-gate">
              <InlineNotice tone="warn" secure={false}>
                {COPY.frozen}
              </InlineNotice>
              <Button size="sm" variant="secondary" icon={RotateCcw} onClick={restartWidget}>
                {COPY.restartWidget}
              </Button>
            </div>
          ) : stopped ? (
            <div className="genui-widget-gate">
              <InlineNotice tone="error" secure={false}>
                {COPY.stoppedWidget}
              </InlineNotice>
              <div className="genui-widget-gate-actions">
                <Button size="sm" variant="secondary" icon={RotateCcw} onClick={restartWidget}>
                  {COPY.restartWidget}
                </Button>
                {canRunScripts && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setStopped(false)
                      setFailed(false)
                      setStaticMode(true)
                    }}>
                    {COPY.staticPreview}
                  </Button>
                )}
              </div>
            </div>
          ) : failed ? (
            <div className="genui-widget-gate">
              <InlineNotice tone="error" secure={false}>
                {COPY.renderFailed}
              </InlineNotice>
              <Button size="sm" variant="secondary" icon={RotateCcw} onClick={restartWidget}>
                {COPY.restartWidget}
              </Button>
            </div>
          ) : (
            <>
              <div
                className="genui-widget-frame"
                style={{
                  height: expanded
                    ? '70vh'
                    : staged
                      ? 'max(420px, calc(100vh - 200px))'
                      : `${staticMode ? (widget?.height ?? 320) : height}px`,
                }}
                inert={covered || undefined}>
                <FileSandbox
                  kind={canRunScripts ? 'widget' : 'html'}
                  data={bytes}
                  versionKey={versionKey}
                  options={frameOptions}
                  onMessage={onMessage}
                  onChannel={onChannel}
                  onStopped={onStopped}
                  frameTitle={widget?.title ?? mcpApp?.title ?? COPY.widgetTitle}
                  loadingLabel={COPY.loadingWidget}
                  stoppedLabel={COPY.stoppedWidget}
                />
              </div>
              {canRunScripts && (
                <div className="genui-widget-foot">
                  {widgetContext && actions.canWrite && actions.fillPrompt && (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        actions.fillPrompt?.(widgetContext)
                        setFeedback(COPY.filled)
                      }}>
                      {COPY.applyContext}
                    </Button>
                  )}
                  <Button size="xs" variant="ghost" icon={RotateCcw} onClick={restartWidget}>
                    {COPY.resetWidget}
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {pendingPrompt && <PromptConfirmation prompt={pendingPrompt} dismiss={() => setPendingPrompt(null)} announce={setFeedback} />}
      {feedback && (
        <p className="genui-feedback" role="status" aria-live="polite">
          {feedback}
        </p>
      )}
    </div>
  )
}
