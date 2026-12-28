import { useState } from 'react'
import type { AgentHome as Home } from '@latch-code/protocol'
import { Button, Hint, InlineNotice, FolderOpenGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { currentShell, revealLabel, shellFolders } from '../core/shell.ts'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    title: '默认文件夹',
    folder: '没有选项目时在这里做',
    purpose: '它默认在这个文件夹里干活，文件夹不提供隔离。选了项目时，那条对话在项目里做；删除 Agent 时，你选择先导出再删除，或永久删除。',
    failed: '工作位置无法确认，请同步后重试。',
    pending: '下次发消息时建立',
    refused: '工作文件夹不可用，原文件已保留',
  },
  {
    title: 'Default folder',
    folder: 'Used when no project is selected',
    purpose:
      'The Agent works here by default. The folder offers no isolation. Chats with a project run in that project. When you delete the Agent, you choose to export the folder first or delete it for good.',
    failed: 'The work location couldn’t be confirmed. Sync and try again.',
    pending: 'Set up with the next message',
    refused: 'Work folder unavailable; files kept',
  },
)

/** What the row says: the Host sets the home up itself, so a home not there yet is only waiting for the next message. */
function homeLabel(home: Home | undefined): string {
  if (home?.state === 'pending') return COPY.pending
  if (home?.state === 'refused') return COPY.refused
  if (home?.state === 'ready') return COPY.folder
  return home?.reason ?? COPY.folder
}

export function AgentHome({ home, local, admin }: { home: Home | undefined; local: boolean; admin: boolean }) {
  const api = useApi()
  const [failure, setFailure] = useState<{ unverified: true } | { cause: unknown }>()
  const [busy, setBusy] = useState(false)
  const folders = local && admin ? shellFolders(api) : null
  const error = failure && ('unverified' in failure ? COPY.failed : errorMessage(failure.cause))
  return (
    <section className="agent-form-section">
      <h3>{COPY.title}</h3>
      <Hint label={homeLabel(home)}>
        {home?.path && (
          <>
            <VisibleText text={home.path} />
            <br />
          </>
        )}
        {COPY.purpose}
      </Hint>
      {folders?.revealAgentHome && home && (
        <Button
          variant="ghost"
          size="sm"
          icon={FolderOpenGlyph}
          disabled={!home.available || busy}
          loading={busy}
          onClick={() => {
            setBusy(true)
            setFailure(undefined)
            void folders.revealAgentHome!(home.owner)
              .then(result => {
                if (result.status === 'failed') setFailure({ unverified: true })
              })
              .catch(cause => setFailure({ cause }))
              .finally(() => setBusy(false))
          }}>
          {revealLabel(currentShell()?.platform)}
        </Button>
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </section>
  )
}
