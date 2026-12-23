import { useEffect, useState } from 'react'
import { EmptyState, InlineNotice, Loading, Modal, ModalHeader } from '@latch-code/ui'
import type { AppDiagnostic, AppSummary } from '@latch-code/protocol'
import { inlineError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { appRef } from './model.ts'

const COPY = defineCopy(
  {
    diagnostics: '诊断',
    reading: '正在读取…',
    noDiagnostics: '没有诊断',
    diagnosticsFor: (title: string) => `${title} 的诊断`,
  },
  {
    diagnostics: 'Diagnostics',
    reading: 'Reading…',
    noDiagnostics: 'No diagnostics',
    diagnosticsFor: (title: string) => `Diagnostics for ${title}`,
  },
)

const SOURCE_LABEL = defineCopy<Record<AppDiagnostic['source'], string>>(
  { build: '构建', runtime: '运行', handshake: '打开', bridge: '能力', migration: '数据' },
  { build: 'Build', runtime: 'Run', handshake: 'Open', bridge: 'Capabilities', migration: 'Data' },
)

/** The page's last diagnostics, newest first, as the Host keeps them (redacted, at most 2 KiB each). */
export function DiagnosticsDialog({ page, onClose }: { page: AppSummary; onClose: () => void }) {
  const api = useApi()
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'ready'; items: AppDiagnostic[] } | { kind: 'failed'; message: string }>(
    {
      kind: 'loading',
    },
  )
  useEffect(() => {
    let live = true
    void api<{ diagnostics: AppDiagnostic[] }>(
      `apps/${encodeURIComponent(page.pluginId)}/diagnostics?app=${encodeURIComponent(appRef(page))}&revision=${page.revision}`,
    ).then(
      result => {
        if (live) setState({ kind: 'ready', items: result.diagnostics.toReversed() })
      },
      (cause: unknown) => {
        if (live) setState({ kind: 'failed', message: inlineError(cause) })
      },
    )
    return () => {
      live = false
    }
  }, [api, page.pluginId, page.appId, page.revision])
  return (
    <Modal label={COPY.diagnosticsFor(page.title)} onClose={onClose} className="app-diagnostics">
      <ModalHeader title={COPY.diagnostics} onClose={onClose} />
      <div className="app-diagnostics-body">
        {state.kind === 'loading' && <Loading label={COPY.reading} />}
        {state.kind === 'failed' && <InlineNotice tone="error">{state.message}</InlineNotice>}
        {state.kind === 'ready' && state.items.length === 0 && <EmptyState title={COPY.noDiagnostics} />}
        {state.kind === 'ready' && state.items.length > 0 && (
          <ol className="app-diagnostics-list">
            {state.items.map(item => (
              <li key={item.id}>
                <span className="app-diagnostics-meta">
                  <span>{SOURCE_LABEL[item.source]}</span>
                  {item.code && <code>{item.code}</code>}
                  <time dateTime={item.at}>{new Date(item.at).toLocaleString('zh-CN', { hour12: false })}</time>
                </span>
                <span className="app-diagnostics-message">{item.message}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Modal>
  )
}
