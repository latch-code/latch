import { useCallback, useContext, useState, type ReactNode } from 'react'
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
  const [peek, setPeek] = useState<{ scope: string; target: FileOpenTarget }>()
  const show = useCallback(
    (target: FileOpenTarget) => {
      if (scope && target.sessionId === sessionId) setPeek({ scope, target })
    },
    [scope, sessionId],
  )
  const target = peek && peek.scope === scope && peek.target.sessionId === sessionId ? peek.target : undefined
  if (peek && !target) setPeek(undefined)
  const close = () => setPeek(undefined)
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
                          close()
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
