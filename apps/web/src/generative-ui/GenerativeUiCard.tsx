import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { parseLatchUiStreaming, peekLatchUiTitle, type LatchUiDocument, type McpAppMeta, type Message } from '@latch-code/protocol'
import {
  Badge,
  CodeGlyph,
  EyeGlyph,
  IconButton,
  InlineNotice,
  Menu,
  Modal,
  ModalHeader,
  MoreGlyph,
  PanelRightGlyph,
  Spinner,
  UI_COPY,
  useCopy,
  type MenuItem,
} from '@latch-code/ui'
import { Maximize2 } from 'lucide-react'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { parseLatchUiCached } from './cache.ts'
import { DeclarativeRenderer } from './DeclarativeRenderer.tsx'
import { useGenerativeUiStage, type StageArtifact } from './stageContext.tsx'
import { WidgetSandbox } from './WidgetSandbox.tsx'

const COPY = defineCopy(
  {
    uiBadge: '交互视图',
    widgetBadge: '交互画布',
    mcpBadge: (name: string) => `MCP · ${name}`,
    generating: '正在生成交互视图…',
    generatingWidget: '正在生成交互画布…',
    updating: '更新中',
    actions: '视图操作',
    showSource: '查看源码',
    showView: '查看视图',
    copySource: '复制源码',
    pinStage: '停靠右侧',
    unpinStage: '取消停靠',
    expand: '展开视图',
    invalid: '交互视图格式无效，已显示原始源码。',
    defaultTitle: '交互视图',
  },
  {
    uiBadge: 'Interactive view',
    widgetBadge: 'Interactive canvas',
    mcpBadge: (name: string) => `MCP · ${name}`,
    generating: 'Generating interactive view…',
    generatingWidget: 'Generating interactive canvas…',
    updating: 'Updating',
    actions: 'View actions',
    showSource: 'View source',
    showView: 'Show view',
    copySource: 'Copy source',
    pinStage: 'Dock to side',
    unpinStage: 'Close side dock',
    expand: 'Expand view',
    invalid: 'Invalid interactive view format. Showing raw source.',
    defaultTitle: 'Interactive view',
  },
)

const STREAM_THROTTLE_MS = 80

/** Throttles progressive streaming parses so completed blocks appear live at ~12fps without CPU spikes. */
function useStreamingDocument(language: string, source: string, closed: boolean) {
  const [sampled, setSampled] = useState(source)
  const lastAt = useRef(0)

  useEffect(() => {
    if (closed) {
      setSampled(source)
      return undefined
    }
    const now = performance.now()
    const wait = STREAM_THROTTLE_MS - (now - lastAt.current)
    if (wait <= 0) {
      lastAt.current = now
      setSampled(source)
      return undefined
    }
    const timer = setTimeout(() => {
      lastAt.current = performance.now()
      setSampled(source)
    }, wait)
    return () => clearTimeout(timer)
  }, [source, closed])

  const input = closed ? source : sampled
  return useMemo(() => {
    if (closed) return { closed: true as const, parsed: parseLatchUiCached(language, input) }
    const streaming = parseLatchUiStreaming(language, input)
    return { closed: false as const, streaming, title: streaming.title ?? peekLatchUiTitle(language, input), input }
  }, [language, input, closed])
}

/**
 * Renders a fenced `latch-ui` or `latch-widget` block inside `<MessageContent>`.
 * Keeps a stable component identity across streaming updates so local reactive state (sliders, tabs, filters) never
 * resets when later blocks stream in.
 */
export const GenerativeUiFence = memo(function GenerativeUiFence({
  language,
  source,
  closed,
  revisionId,
  messageAt,
}: {
  revisionId?: string
  messageAt?: string
  language: string
  source: string
  closed: boolean
}) {
  useLocale()
  const state = useStreamingDocument(language, source, closed)
  const isWidgetFence = language.toLowerCase() === 'latch-widget'

  if (!state.closed) {
    const partialDoc = state.streaming.document
    const title = state.title
    if (partialDoc) {
      return <GenerativeUiCard document={partialDoc} rawSource={state.input} streaming revisionId={revisionId} messageAt={messageAt} />
    }
    return (
      <section className="genui-card is-streaming" aria-busy="true">
        <div className="genui-card-head">
          <span className="genui-card-title">
            <Spinner size={14} />
            <VisibleText text={title ?? (isWidgetFence ? COPY.generatingWidget : COPY.generating)} />
          </span>
          <Badge tone="neutral">{isWidgetFence ? COPY.widgetBadge : COPY.uiBadge}</Badge>
        </div>
        <div className="genui-streaming-skeleton" aria-hidden="true">
          <div className="genui-skeleton-row ui-skeleton" />
          <div className="genui-skeleton-row is-short ui-skeleton" />
        </div>
      </section>
    )
  }

  if (!state.parsed.ok) {
    return (
      <section className="genui-card is-error">
        <InlineNotice tone="warn" secure={false}>
          {COPY.invalid}
        </InlineNotice>
        <pre className="genui-raw-source" tabIndex={0}>
          <code>
            <VisibleText text={source} />
          </code>
        </pre>
      </section>
    )
  }

  return <GenerativeUiCard document={state.parsed.document} rawSource={source} revisionId={revisionId} messageAt={messageAt} />
})

/** Renders a standalone tool row carrying `ToolDetail.ui` (from `render_ui`) or `ToolDetail.mcpApp` (SEP-1865). */
export const GenerativeUiToolRow = memo(function GenerativeUiToolRow({ message }: { message: Message }) {
  const ui = message.tool?.ui
  const mcpApp = message.tool?.mcpApp
  const raw = useMemo(() => (ui ? JSON.stringify(ui, null, 2) : undefined), [ui])
  if (ui) return <GenerativeUiCard document={ui} rawSource={raw} revisionId={message.id} messageAt={message.createdAt} />
  if (mcpApp)
    return <GenerativeUiCard revisionId={message.id} messageAt={message.createdAt} mcpApp={mcpApp} mcpOutput={message.tool?.output} />
  return null
})

export function GenerativeUiCard({
  document,
  mcpApp,
  mcpOutput,
  rawSource,
  revisionId,
  messageAt,
  streaming = false,
}: {
  document?: LatchUiDocument
  mcpApp?: McpAppMeta
  mcpOutput?: string
  rawSource?: string
  revisionId?: string
  messageAt?: string
  streaming?: boolean
}) {
  useLocale()
  const localId = useId()
  const instanceId = revisionId ?? localId
  const stage = useGenerativeUiStage()
  const [showSource, setShowSource] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const { state: copyState, copy } = useCopy()

  const title = document?.title ?? mcpApp?.title ?? mcpApp?.toolName ?? COPY.defaultTitle
  const subtitle = document?.kind === 'declarative' ? document.subtitle : undefined
  const badgeLabel = mcpApp ? COPY.mcpBadge(mcpApp.serverName) : document?.kind === 'widget' ? COPY.widgetBadge : COPY.uiBadge

  const semanticId = document?.id
  const artifactKey = semanticId ? `doc:${semanticId}` : `card:${instanceId}`
  const stageArtifact = useMemo<StageArtifact>(
    () => ({
      instanceId,
      messageAt,
      key: artifactKey,
      title,
      ...(subtitle ? { subtitle } : {}),
      badge: badgeLabel,
      ...(document ? { document } : {}),
      ...(mcpApp ? { mcpApp } : {}),
      ...(mcpOutput !== undefined ? { mcpOutput } : {}),
      ...(rawSource !== undefined ? { rawSource } : {}),
    }),
    [instanceId, messageAt, artifactKey, title, subtitle, badgeLabel, document, mcpApp, mcpOutput, rawSource],
  )

  // Keep versioned artifacts registered in the Split Stage so follow-up turns sharing `document.id` auto-advance.
  useEffect(() => {
    if (!stage.available || streaming) return
    if (semanticId || stage.pinnedKey === artifactKey) {
      stage.registerArtifact(stageArtifact)
    }
  }, [stage.available, stage.pinnedKey, stage.registerArtifact, streaming, semanticId, artifactKey, stageArtifact])

  const isPinned = stage.available && stage.pinnedKey === artifactKey

  const menuItems: MenuItem[] = []
  if (rawSource) {
    menuItems.push({
      id: 'source',
      icon: showSource ? EyeGlyph : CodeGlyph,
      label: showSource ? COPY.showView : COPY.showSource,
      onSelect: () => setShowSource(v => !v),
    })
    menuItems.push({
      id: 'copy',
      icon: CodeGlyph,
      label: COPY.copySource,
      onSelect: () => void copy(rawSource),
    })
  }

  const body = (isExpanded: boolean) => {
    if (showSource && rawSource) {
      return (
        <pre className="genui-raw-source" tabIndex={0}>
          <code>
            <VisibleText text={rawSource} />
          </code>
        </pre>
      )
    }
    if (document?.kind === 'declarative') {
      return <DeclarativeRenderer document={document} />
    }
    if (document?.kind === 'widget') {
      return <WidgetSandbox widget={document} expanded={isExpanded} expanding={expanded && !isExpanded} />
    }
    if (mcpApp) {
      return <WidgetSandbox mcpApp={mcpApp} mcpOutput={mcpOutput} expanded={isExpanded} expanding={expanded && !isExpanded} />
    }
    return null
  }

  return (
    <section className={`genui-card${streaming ? ' is-streaming' : ''}${isPinned ? ' is-pinned' : ''}`} aria-busy={streaming || undefined}>
      <header className="genui-card-head">
        <div className="genui-card-heading">
          <div className="genui-card-title-row">
            <span className="genui-card-title">
              <VisibleText text={title} />
            </span>
            <Badge tone="neutral">{badgeLabel}</Badge>
            {streaming && (
              <span className="genui-streaming-pill" role="status">
                <Spinner size={12} />
                {COPY.updating}
              </span>
            )}
          </div>
          {subtitle && (
            <p className="genui-card-subtitle">
              <VisibleText text={subtitle} />
            </p>
          )}
        </div>
        <div className="genui-card-tools">
          {copyState !== 'idle' && (
            <span className="genui-copy-note" role="status">
              {copyState === 'copied' ? UI_COPY.copied : UI_COPY.copyUnavailable}
            </span>
          )}
          {menuItems.length > 0 && (
            <Menu
              label={COPY.actions}
              align="end"
              sections={[{ id: 'genui', items: menuItems }]}
              trigger={props => <IconButton {...props} round label={COPY.actions} icon={MoreGlyph} />}
            />
          )}
          {!streaming && stage.available && (
            <IconButton
              round
              className="genui-pin-btn"
              label={isPinned ? COPY.unpinStage : COPY.pinStage}
              icon={PanelRightGlyph}
              pressed={isPinned}
              onClick={() => (isPinned ? stage.unpin() : stage.pin(stageArtifact))}
            />
          )}
          {!streaming && <IconButton round label={COPY.expand} icon={Maximize2} aria-haspopup="dialog" onClick={() => setExpanded(true)} />}
        </div>
      </header>
      <div className="genui-card-body">{body(false)}</div>
      {expanded
        && createPortal(
          <Modal label={title} onClose={() => setExpanded(false)} className="genui-modal">
            <ModalHeader title={title} onClose={() => setExpanded(false)} />
            <div className="genui-modal-body">{body(true)}</div>
          </Modal>,
          window.document.body,
        )}
    </section>
  )
}
