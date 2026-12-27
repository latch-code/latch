import { useState } from 'react'
import { Button, Dialog, Icon, InlineNotice } from '@latch-code/ui'
import { ChevronRight, MessageSquare, Plus } from 'lucide-react'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy } from '../../core/i18n.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { findAgent } from '../model.ts'
import { AgentRoomCreateDialog } from '../rooms/AgentRoomCreateDialog.tsx'
import type { ReviewExcerpt } from './evidence.ts'
import { RoomExchange, EXCHANGE_COPY as C } from './RoomExchange.tsx'

const COPY = defineCopy(
  {
    newRoom: '新建聊天室',
    next: '下一步可以删改摘录，再决定谁来回应。',
    trim: '先摘取了开头 1,200 个字符，请核对后再发。',
    other: '独立讨论',
    close: '取消',
    otherProject: '其他项目',
    missing: '聊天室暂时不可用，请重新选择。',
    retry: '刷新',
  },
  {
    newRoom: 'Create a room',
    next: 'Edit the excerpt and choose who responds in the next step.',
    trim: 'Only the first 1,200 characters are included. Review them before sending.',
    other: 'Independent room',
    close: 'Cancel',
    otherProject: 'Other project',
    missing: 'This room is unavailable. Choose a room again.',
    retry: 'Refresh',
  },
)

export function ShareToRoom({ shell, excerpt, close }: { shell: ShellState; excerpt: ReviewExcerpt; close: () => void }) {
  const [roomId, choose] = useState<string>()
  const [creating, create] = useState(false)
  const { projectId } = excerpt
  const rooms = (shell.snapshot.agentRooms ?? [])
    .filter(r => !r.archived)
    .toSorted((a, b) => Number(b.workspaceId === projectId) - Number(a.workspaceId === projectId) || b.updatedAt.localeCompare(a.updatedAt))
  const selected = rooms.find(r => r.id === roomId)
  if (creating)
    return (
      <AgentRoomCreateDialog
        shell={shell}
        {...(projectId && projectId !== 'default' ? { initialWorkspaceId: projectId } : {})}
        onClose={() => create(false)}
        onCreated={id => {
          create(false)
          choose(id)
          void shell.refresh()
        }}
      />
    )
  const characters = Array.from(excerpt.text)
  if (selected)
    return (
      <RoomExchange
        shell={shell}
        room={selected}
        close={() => choose(undefined)}
        origin={{ kind: 'share', ...excerpt, text: characters.slice(0, 1200).join('') }}
        onPosted={msg => {
          close()
          shell.openAgentRoom(selected.id, undefined, msg.id)
        }}
      />
    )
  return (
    <Dialog
      open
      title={C.pick}
      size="md"
      className="collab-dialog"
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {COPY.close}
          </Button>
          <Button variant="outline" icon={Plus} onClick={() => create(true)}>
            {COPY.newRoom}
          </Button>
        </>
      }>
      <div className="collab-stack">
        <div className="collab-block">
          <strong>{COPY.next}</strong>
          <p className="collab-detail">
            {C.caution} {characters.length > 1200 && !excerpt.sourceStale ? COPY.trim : ''}
          </p>
        </div>
        {excerpt.sourceStale && <InlineNotice tone="warn">{C.staleHelp}</InlineNotice>}
        {roomId && (
          <InlineNotice tone="warn">
            {COPY.missing}
            <Button size="sm" variant="ghost" onClick={() => void shell.refresh()}>
              {COPY.retry}
            </Button>
          </InlineNotice>
        )}
        <div className="collab-block">
          {rooms.map(room => {
            const project = shell.catalog?.workspaces.find(p => p.id === room.workspaceId)
            return (
              <button key={room.id} type="button" className="collab-member-row" onClick={() => choose(room.id)}>
                <Icon icon={MessageSquare} size={16} />
                <span>
                  <strong>
                    <VisibleText text={room.title} />
                  </strong>
                  <small>
                    <VisibleText
                      text={[
                        project?.name ?? (room.workspaceId ? COPY.otherProject : COPY.other),
                        room.memberIds.map(id => findAgent(shell.snapshot, id)?.name ?? C.other).join('、'),
                      ].join(' · ')}
                    />
                  </small>
                </span>
                <Icon icon={ChevronRight} size={16} />
              </button>
            )
          })}
        </div>
      </div>
    </Dialog>
  )
}
