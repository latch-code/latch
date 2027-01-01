import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { PanelRightOpen } from 'lucide-react'
import type { FileOpenTarget } from '@latch-code/protocol'
import { Button, CloseGlyph, IconButton, Modal } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { FileOpenContext, FilePeekContext, FolderOpenContext } from '../preview/fileContext.ts'
import { FilePreview } from './SessionPanels.tsx'
import { FileTypeIcon } from './FileTypeIcon.tsx'

const COPY = defineCopy(
  { peek: '临时查看', readOnly: '只读', open: '在文件面板中打开', close: '关闭临时查看' },
  { peek: 'Quick preview', readOnly: 'Read only', open: 'Open in file panel', close: 'Close quick preview' },
)

/** This layer never owns a tab, a draft, or a cached file handle. Opening the panel resolves the reference afresh. */
export function FilePeek({ scope, sessionId, children }: { scope?: string; sessionId: string; children: ReactNode }) {
  const open = useContext(FileOpenContext)
  const [peek, setPeek] = useState<{ scope: string; target: FileOpenTarget; returnTo?: HTMLElement | null }>()
  const restoreTo = useRef<HTMLElement | null>(null)
  const show = useCallback(
    (target: FileOpenTarget, returnTo?: HTMLElement | null) => {
      if (scope && target.sessionId === sessionId)
        setPeek(prev => ({ scope, target, returnTo: returnTo !== undefined ? returnTo : prev?.returnTo }))
    },
    [scope, sessionId],
  )
  const target = peek && peek.scope === scope && peek.target.sessionId === sessionId ? peek.target : undefined
  if (peek && !target) setPeek(undefined)
  useEffect(() => {
    if (target || !restoreTo.current) return
    const origin = restoreTo.current
    restoreTo.current = null
    if (origin.isConnected) origin.focus({ preventScroll: true })
  }, [target])
  const close = () => {
    restoreTo.current = peek?.returnTo ?? null
    setPeek(undefined)
  }
  const dismissForPanel = () => {
    restoreTo.current = null
    setPeek(undefined)
  }
  return (
    <FilePeekContext.Provider value={open && scope ? show : undefined}>
      {children}
      {open && target && (
        <Modal label={COPY.peek} variant="page" className="file-peek" onClose={close}>
          <div className="file-peek-body" tabIndex={-1} data-autofocus="">
            <FolderOpenContext.Provider value={undefined}>
              <FileOpenContext.Provider
                value={next => {
                  if ('sessionId' in next) show(next)
                }}>
                <FilePreview
                  key={JSON.stringify(target)}
                  tab={{ id: 'peek', target }}
                  local={false}
                  readOnly
                  onResolved={() => {}}
                  leadingIcon={
                    <>
                      <span className="file-peek-mode">{COPY.readOnly}</span>
                      <FileTypeIcon path={target.reference} size={16} mention />
                    </>
                  }
                  headerTrailing={
                    <>
                      <Button
                        className="file-peek-open"
                        variant="ghost"
                        icon={PanelRightOpen}
                        aria-label={COPY.open}
                        tooltip={COPY.open}
                        onClick={() => {
                          dismissForPanel()
                          open(target)
                        }}>
                        <span className="file-peek-open-label">{COPY.open}</span>
                      </Button>
                      <IconButton size="xs" icon={CloseGlyph} label={COPY.close} data-layer-close="" onClick={close} />
                    </>
                  }
                />
              </FileOpenContext.Provider>
            </FolderOpenContext.Provider>
          </div>
        </Modal>
      )}
    </FilePeekContext.Provider>
  )
}
