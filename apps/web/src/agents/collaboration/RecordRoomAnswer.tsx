import { useLayoutEffect, useState } from 'react'
import {
  looksSecret,
  PROJECT_LEDGER_TEXT_LIMIT,
  PROJECT_MULTILINE,
  type AgentRoomMessage,
  type AgentRoomSummary,
  type ProjectLedgerReceipt,
} from '@latch-code/protocol'
import { Button, Dialog } from '@latch-code/ui'
import { ArrowUpRight } from 'lucide-react'
import { escapeHiddenCharacters, VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy } from '../../core/i18n.ts'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { postLedger, useProjectLedger } from '../../shell/useProjectLedger.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { readsAgents } from '../model.ts'
import { ReviewedAction } from './ReviewedAction.tsx'
import { hasLocalPath, SHARE_TEXT } from './shareText.ts'

const C = defineCopy(
  {
    title: '记入项目决定',
    confirm: '确认记入',
    scope: '项目成员和统筹可见答复原文。不会再次发言或启动任务。',
    applies: '适用任务',
    general: '仅项目',
    linked: '关联任务将按这项决定核对交付。',
    stale: '聊天室成员、项目或答复已变化。请返回聊天室重新核对。',
    missing: '这项任务已不可用，请重新选择。',
    invalid: '项目决定限 2,400 字，请选用一条可以分享的简短答复。',
    loading: '正在核对项目决定…',
    retry: '重新核对',
    saved: '已记入项目决定',
    open: '在项目中查看',
  },
  {
    title: 'Record project decision',
    confirm: 'Record decision',
    scope: 'Project members and the coordinator can read the full reply. This won’t post again or start work.',
    applies: 'Applies to',
    general: 'Project only',
    linked: 'Delivery of this task will be checked against the decision.',
    stale: 'The room members, project or reply changed. Return to the room to check again.',
    missing: 'This task is unavailable. Choose again.',
    invalid: 'Choose a shareable reply of up to 2,400 characters.',
    loading: 'Checking project decisions…',
    retry: 'Check again',
    saved: 'Decision recorded',
    open: 'View in project',
  },
)

/** Record the saved reply by reference. No new room post, draft or Agent turn. */
export function RecordRoomAnswer({
  shell,
  room,
  answer,
  close,
}: {
  shell: ShellState
  room: AgentRoomSummary
  answer: AgentRoomMessage
  close: () => void
}) {
  const { snapshot, catalog } = shell
  const [source] = useState(() => ({
    authority: snapshotAuthority(snapshot),
    roomId: room.id,
    messageId: answer.id,
    project: room.workspaceId ?? '',
    milestone: snapshot.projectCoordinators?.find(p => p.projectId === room.workspaceId)?.milestone ?? 0,
  }))
  const { project, roomId, messageId, milestone } = source
  const [item, link] = useState('')
  const [saved, save] = useState<string>()
  const allowed =
    source.authority === snapshotAuthority(snapshot)
    && readsAgents(snapshot)
    && shell.access.scopes.has('view')
    && shell.access.scopes.has('run')
    && catalog?.features?.roomQuestionReplies
    && catalog.features.projectLedger
    && room.id === roomId
    && answer.id === messageId
  useLayoutEffect(() => {
    if (!allowed) close()
  }, [allowed, close])
  const workspace = catalog?.workspaces.find(w => w.id === project && w.id !== 'default' && !w.unavailable)
  const view = useProjectLedger(shell, project, !!allowed && !!workspace && !saved)
  if (!allowed) return null

  const current = snapshot.agentRooms?.find(r => r.id === roomId && !r.archived)
  const { plan, text } = answer
  const stale =
    !workspace
    || room.archived
    || room.workspaceId !== project
    || current?.workspaceId !== project
    || view.milestone !== milestone
    || answer.author.kind !== 'person'
    || !answer.replyToId
    || (answer.status && answer.status !== 'completed')
    || plan?.workspaceId !== project
    || (plan.mode !== 'answer' && plan.mode !== 'decision')
    || (plan.mode === 'answer'
      && (plan.audience.length !== current.memberIds.length || !current.memberIds.every(id => plan.audience.includes(id))))
  const recorded = view.value?.decisions.find(d => d.source?.roomId === roomId && d.source.messageId === messageId)
  const choices = (snapshot.items ?? []).filter(i => i.projectId === project && !i.closedAt && !i.private)
  const target = choices.find(i => i.id === item)
  const secret = looksSecret(text)
  const invalid = !text.trim() || text.length > PROJECT_LEDGER_TEXT_LIMIT || !PROJECT_MULTILINE.test(text)
  const ready = view.canWrite && !stale && !secret && !invalid && !recorded && (!item || !!target)
  const open = (id: string) => (
    <Button
      variant="primary"
      icon={ArrowUpRight}
      disabled={!view.online || !workspace}
      onClick={() => {
        close()
        shell.showProject(project, 'decision:' + id)
      }}>
      {C.open}
    </Button>
  )
  if (saved)
    return (
      <Dialog open title={C.saved} onClose={close} size="md">
        <p>
          <VisibleText text={[workspace?.name, saved].filter(Boolean).join(' · ')} />
        </p>
        {open(saved)}
      </Dialog>
    )
  const preview = (
    <>
      <strong>
        <VisibleText text={workspace?.name ?? ''} />
      </strong>
      {!secret && (
        <blockquote className="collab-quote collab-asked">
          <span>
            <VisibleText text={text} />
          </span>
        </blockquote>
      )}
    </>
  )
  return (
    <ReviewedAction<ProjectLedgerReceipt>
      shell={shell}
      close={close}
      title={C.title}
      action={C.confirm}
      valid={ready}
      note={C.scope}
      heldSummary={
        <>
          {preview}
          <VisibleText text={target?.title ?? C.general} />
        </>
      }
      receipt={undefined}
      submit={requestId => {
        if (!ready || !view.value) return Promise.resolve(undefined)
        return postLedger(shell, project, {
          kind: 'decision',
          roomId,
          messageId,
          requestId,
          baseRevision: view.value.revision,
          milestone,
          ...(item ? { workItemId: item } : {}),
        })
      }}
      done={receipt => save(receipt.id)}>
      <div className="collab-block" data-lock="">
        {preview}
        {recorded ? (
          <div className="collab-line">
            <span>
              {C.saved} · <VisibleText text={recorded.id} />
            </span>
            {open(recorded.id)}
          </div>
        ) : stale || secret || invalid ? (
          <p role="alert" className="collab-warn">
            {stale ? C.stale : secret ? SHARE_TEXT.secret : C.invalid}
          </p>
        ) : (
          <>
            {hasLocalPath(text, workspace) && <p className="collab-warn">{SHARE_TEXT.path}</p>}
            {(choices.length > 0 || item) && (
              <label className="collab-detail">
                {C.applies}
                <select className="pl-choice" value={item} onChange={e => link(e.target.value)}>
                  <option value="">{C.general}</option>
                  {item && !target && (
                    <option value={item} disabled>
                      {C.missing}
                    </option>
                  )}
                  {choices.map(i => (
                    <option key={i.id} value={i.id}>
                      {escapeHiddenCharacters(i.title)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {item
              && (target ? (
                <p className="collab-detail">{C.linked}</p>
              ) : (
                <p role="alert" className="collab-warn">
                  {C.missing}
                </p>
              ))}
            {view.error ? (
              <p role="alert">
                {view.error} <Button onClick={view.reload}>{C.retry}</Button>
              </p>
            ) : view.online && !view.value ? (
              <p role="status">{C.loading}</p>
            ) : null}
          </>
        )}
      </div>
    </ReviewedAction>
  )
}
