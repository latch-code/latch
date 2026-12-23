import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Badge, CloseGlyph, CodeGlyph, EyeGlyph, IconButton, Modal, ModalHeader, UI_COPY, useCopy } from '@latch-code/ui'
import { Maximize2 } from 'lucide-react'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { DeclarativeRenderer } from './DeclarativeRenderer.tsx'
import { useGenerativeUiStage } from './stageContext.tsx'
import { WidgetSandbox } from './WidgetSandbox.tsx'

const COPY = defineCopy(
  {
    stageLabel: '侧边交互视图',
    showSource: '查看源码',
    showView: '查看视图',
    copySource: '复制源码',
    expand: '全屏查看',
    close: '关闭侧边视图',
    versionLabel: (n: number) => `版本 ${n}`,
    versions: '视图版本',
  },
  {
    stageLabel: 'Side interactive stage',
    showSource: 'View source',
    showView: 'Show view',
    copySource: 'Copy source',
    expand: 'Expand view',
    close: 'Close side stage',
    versionLabel: (n: number) => `Version ${n}`,
    versions: 'Artifact versions',
  },
)

/**
 * Side-by-side Split Interactive Stage docked beside the conversation transcript.
 * Stays mounted alongside the composer so the user can iterate with the agent on the left while inspecting or
 * manipulating a pinned declarative view or interactive widget on the right.
 */
export function GenerativeUiStage() {
  useLocale()
  const stage = useGenerativeUiStage()
  const [showSource, setShowSource] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const { state: copyState, copy } = useCopy()

  const active = stage.activeEntry
  useLasting(() => {
    setShowSource(false)
    setExpanded(false)
  }, [active?.key])

  if (!active) return null

  const renderContent = (isExpanded: boolean) => {
    if (showSource && active.rawSource) {
      return (
        <pre className="genui-raw-source" tabIndex={0}>
          <code>
            <VisibleText text={active.rawSource} />
          </code>
        </pre>
      )
    }
    if (active.document?.kind === 'declarative') {
      return <DeclarativeRenderer key={active.instanceId} document={active.document} />
    }
    if (active.document?.kind === 'widget') {
      return (
        <WidgetSandbox
          key={active.instanceId}
          widget={active.document}
          expanded={isExpanded}
          expanding={expanded && !isExpanded}
          staged={!isExpanded}
        />
      )
    }
    if (active.mcpApp) {
      return (
        <WidgetSandbox
          key={active.instanceId}
          mcpApp={active.mcpApp}
          mcpOutput={active.mcpOutput}
          expanded={isExpanded}
          expanding={expanded && !isExpanded}
          staged={!isExpanded}
        />
      )
    }
    return null
  }

  return (
    <aside className="genui-stage" aria-label={COPY.stageLabel} data-genui-stage="">
      <header className="genui-stage-head">
        <div className="genui-stage-heading">
          <div className="genui-card-title-row">
            <span className="genui-card-title">
              <VisibleText text={active.title} />
            </span>
            <Badge tone="neutral">{active.badge}</Badge>
          </div>
          {active.subtitle && (
            <p className="genui-card-subtitle">
              <VisibleText text={active.subtitle} />
            </p>
          )}
        </div>
        <div className="genui-card-tools">
          {copyState !== 'idle' && (
            <span className="genui-copy-note" role="status">
              {copyState === 'copied' ? UI_COPY.copied : UI_COPY.copyUnavailable}
            </span>
          )}
          {active.rawSource && (
            <IconButton
              round
              label={showSource ? COPY.showView : COPY.showSource}
              icon={showSource ? EyeGlyph : CodeGlyph}
              onClick={() => setShowSource(v => !v)}
            />
          )}
          <IconButton round label={COPY.expand} icon={Maximize2} aria-haspopup="dialog" onClick={() => setExpanded(true)} />
          <IconButton round label={COPY.close} icon={CloseGlyph} onClick={stage.unpin} />
        </div>
      </header>
      {stage.activeVersions.length > 1 && (
        <div className="genui-stage-versions" role="group" aria-label={COPY.versions}>
          {stage.activeVersions.map((entry, idx) => (
            <button
              key={entry.instanceId}
              type="button"
              className="genui-version-pill"
              aria-pressed={idx === stage.activeVersionIndex}
              aria-label={COPY.versionLabel(idx + 1)}
              onClick={() => stage.selectVersion(idx)}>
              v{idx + 1}
            </button>
          ))}
          {active.rawSource && (
            <button type="button" className="genui-version-copy" onClick={() => void copy(active.rawSource!)}>
              {COPY.copySource}
            </button>
          )}
        </div>
      )}
      <div className="genui-stage-body">{renderContent(false)}</div>
      {expanded
        && createPortal(
          <Modal label={active.title} onClose={() => setExpanded(false)} className="genui-modal">
            <ModalHeader title={active.title} onClose={() => setExpanded(false)} />
            <div className="genui-modal-body">{renderContent(true)}</div>
          </Modal>,
          window.document.body,
        )}
    </aside>
  )
}
