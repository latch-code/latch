import { useMemo, useState, type FormEvent } from 'react'
import { FolderGit2 } from 'lucide-react'
import { Button, FolderGlyph, Icon, InlineNotice, Modal, ModalHeader, Switch, TextField } from '@latch-code/ui'
import { projectGitFolderCount } from '../../composerChoice.ts'
import { useComputers } from '../../core/computers.ts'
import { useApi } from '../../core/hostScope.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { RemoteAgentAvatar } from '../ComputerAgents.tsx'
import { RoomRemoteBadge } from './RoomRichCards.tsx'
import {
  closeRoomCreateDialog,
  discardFrozenRoomCreateAttempt,
  submitRoomCreate,
  updateRoomCreateDraft,
  useRoomCreateDraft,
} from './roomCreateStore.ts'
import { AGENT_ROOM_LIMITS, computerBadgeOf, directRemoteRoomAgentsOf, ROOM_COPY, roomAgentsOf, roomHarnessLabel } from './roomsModel.ts'

export function AgentRoomCreateDialog({
  shell,
  initialWorkspaceId,
  onClose,
  onCreated,
}: {
  shell: ShellState
  initialWorkspaceId?: string
  onClose: () => void
  onCreated: (roomId: string) => void
}) {
  const api = useApi()
  const computers = useComputers()
  const draft = useRoomCreateDraft(shell.snapshot, initialWorkspaceId)
  const [discardId, setDiscardId] = useState<string>()
  const confirmingDiscard = draft.frozenAttempt && draft.frozenAttempt.requestId === discardId
  const agents = useMemo(() => roomAgentsOf(shell.snapshot), [shell.snapshot])
  const directRemotes = useMemo(
    () => directRemoteRoomAgentsOf(shell.snapshot, computers?.computers),
    [shell.snapshot, computers?.computers],
  )
  const workspaces = useMemo(() => (shell.catalog?.workspaces ?? []).filter(w => w.id !== 'default'), [shell.catalog?.workspaces])

  const { title, workspaceId, worktree, syncRemoteReplies, saving, error, resolvedProxyIds, frozenAttempt } = draft
  const selected = useMemo(() => draft.selected ?? agents.slice(0, Math.min(2, agents.length)).map(a => a.id), [draft.selected, agents])

  const directRemoteByKey = useMemo(() => new Map(directRemotes.map(item => [item.key, item] as const)), [directRemotes])
  const validPickSet = useMemo(
    () =>
      new Set([
        ...agents.map(a => a.id),
        ...directRemotes.filter(r => r.deliverable).map(r => r.key),
        ...resolvedProxyIds,
        ...(frozenAttempt?.memberIds ?? []),
      ]),
    [agents, directRemotes, resolvedProxyIds, frozenAttempt],
  )
  const effectiveSelected = useMemo(
    () => (frozenAttempt ? frozenAttempt.memberIds : selected.filter(id => validPickSet.has(id))),
    [frozenAttempt, selected, validPickSet],
  )
  const hasRemoteSelected = useMemo(
    () =>
      effectiveSelected.some(
        id => directRemoteByKey.has(id) || resolvedProxyIds.has(id) || Boolean(agents.find(a => a.id === id)?.workComputer),
      ),
    [effectiveSelected, directRemoteByKey, resolvedProxyIds, agents],
  )
  const effectiveWorkspaceId = useMemo(
    () => (workspaceId && workspaces.some(w => w.id === workspaceId) ? workspaceId : ''),
    [workspaceId, workspaces],
  )
  const selectedWorkspace = useMemo(() => workspaces.find(w => w.id === effectiveWorkspaceId), [workspaces, effectiveWorkspaceId])
  const gitFolderCount = useMemo(() => projectGitFolderCount(selectedWorkspace), [selectedWorkspace])
  const totalFolderCount = selectedWorkspace?.folders?.length ?? (selectedWorkspace ? 1 : 0)
  const nonGitFolderCount = Math.max(0, totalFolderCount - gitFolderCount)
  const canUseWorktree = gitFolderCount > 0
  const inputsLocked = saving || frozenAttempt !== null

  const togglePick = (id: string) => {
    if (inputsLocked) return
    const live = selected.filter(item => validPickSet.has(item))
    let next: string[]
    if (live.includes(id)) next = live.length > 1 ? live.filter(item => item !== id) : live
    else if (live.length >= AGENT_ROOM_LIMITS.members) next = live
    else next = [...live, id]
    updateRoomCreateDraft(api, { selected: next })
  }

  const selectedNames = useMemo(
    () =>
      effectiveSelected
        .map(id => agents.find(a => a.id === id)?.name ?? directRemoteByKey.get(id)?.agent.name)
        .filter((name): name is string => Boolean(name)),
    [effectiveSelected, agents, directRemoteByKey],
  )
  const autoTitle = selectedNames.length ? selectedNames.slice(0, 3).join('、') : '新聊天室'
  // With one member there is no one else who could answer, so nothing to explain.
  const firstName = selectedNames.length > 1 ? selectedNames[0] : undefined

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (confirmingDiscard || (!frozenAttempt && !effectiveSelected.length)) return
    const outcome = await submitRoomCreate(api, {
      snapshot: shell.snapshot,
      effectiveSelected,
      directRemoteByKey,
      title,
      autoTitle,
      workspaceId: effectiveWorkspaceId,
      worktree: canUseWorktree && worktree,
      hasRemoteSelected,
      syncRemoteReplies,
      refresh: shell.refresh,
    })
    if (outcome.ok) onCreated(outcome.roomId)
  }

  const close = () => {
    if (saving) return
    closeRoomCreateDialog(api)
    onClose()
  }

  return (
    <Modal label={ROOM_COPY.newRoomTitle} variant={shell.phone ? 'sheet' : 'dialog'} size="md" dismissible={!saving} onClose={close}>
      <ModalHeader title={ROOM_COPY.newRoomTitle} onClose={close} />
      <form className="agent-room-create-form" onSubmit={e => void submit(e)}>
        <div className="ui-modal-body agent-room-create-body">
          {frozenAttempt && !saving && (
            <InlineNotice tone="warn">
              {confirmingDiscard
                ? ROOM_COPY.discardCreateWarning
                : draft.needsAccess
                  ? ROOM_COPY.retryCreateAccess
                  : ROOM_COPY.frozenCreateNotice}
            </InlineNotice>
          )}
          <div className="ui-field">
            <span className="ui-field-label">{ROOM_COPY.members}</span>
            <p className="ui-field-hint">
              {effectiveSelected.length >= AGENT_ROOM_LIMITS.members
                ? ROOM_COPY.roomFull(AGENT_ROOM_LIMITS.members)
                : ROOM_COPY.membersHint}
            </p>
            {firstName && (
              <p className="ui-field-hint">
                <VisibleText text={ROOM_COPY.firstReplies(firstName)} />
              </p>
            )}
            <div className="agent-room-member-grid">
              {agents.map(agent => {
                const picked = effectiveSelected.includes(agent.id)
                const remoteBadge = agent.workComputer ? computerBadgeOf(agent.workComputer.hostId, computers?.computers) : undefined
                const hLabel = roomHarnessLabel(shell.catalog, agent.harnessId)
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className="agent-room-member-pick"
                    data-hue={agent.avatar.hue}
                    aria-pressed={picked}
                    disabled={inputsLocked || (!picked && effectiveSelected.length >= AGENT_ROOM_LIMITS.members)}
                    onClick={() => togglePick(agent.id)}>
                    <AgentAvatar avatar={agent.avatar} size={24} />
                    <span className="agent-room-member-pick-text">
                      <span className="agent-room-member-pick-name">
                        <VisibleText text={agent.name} />
                      </span>
                      {remoteBadge ? (
                        <RoomRemoteBadge badge={remoteBadge} />
                      ) : (
                        <span className="agent-room-member-pick-meta">{hLabel}</span>
                      )}
                    </span>
                  </button>
                )
              })}
              {directRemotes.map(item => {
                const picked = effectiveSelected.includes(item.key)
                const badge = computerBadgeOf(item.hostId, computers?.computers)
                return (
                  <button
                    key={item.key}
                    type="button"
                    className="agent-room-member-pick"
                    data-remote-pick={`${item.hostId}:${item.agent.id}`}
                    data-hue={item.agent.avatar?.hue ?? 'slate'}
                    aria-pressed={picked}
                    disabled={inputsLocked || !item.deliverable || (!picked && effectiveSelected.length >= AGENT_ROOM_LIMITS.members)}
                    title={item.reason}
                    onClick={() => {
                      if (!inputsLocked && item.deliverable) togglePick(item.key)
                    }}>
                    <RemoteAgentAvatar agent={item.agent} size={24} state="idle" />
                    <span className="agent-room-member-pick-text">
                      <span className="agent-room-member-pick-name">
                        <VisibleText text={item.agent.name} />
                      </span>
                      {item.reason ? (
                        <span className="agent-room-member-pick-meta">{item.reason}</span>
                      ) : (
                        badge && <RoomRemoteBadge badge={badge} />
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {hasRemoteSelected && (
            <div className="ui-field">
              <div className="agent-room-sync-toggle-row">
                <span className="agent-room-sync-toggle-text">
                  <span className="ui-field-label">{ROOM_COPY.syncRemoteRepliesLabel}</span>
                  <span className="ui-field-hint">{ROOM_COPY.syncRemoteRepliesHint}</span>
                </span>
                <Switch
                  label={ROOM_COPY.syncRemoteRepliesLabel}
                  checked={syncRemoteReplies}
                  disabled={inputsLocked}
                  onCheckedChange={checked => updateRoomCreateDraft(api, { syncRemoteReplies: checked })}
                />
              </div>
            </div>
          )}

          <TextField
            label={ROOM_COPY.roomName}
            placeholder={autoTitle}
            value={title}
            maxLength={AGENT_ROOM_LIMITS.titleChars}
            disabled={inputsLocked}
            autoFocus
            onChange={e => updateRoomCreateDraft(api, { title: e.target.value })}
          />

          {workspaces.length > 0 && (
            <div className="ui-field">
              <label className="ui-field-label" htmlFor="agent-room-project">
                {ROOM_COPY.project}
              </label>
              <select
                id="agent-room-project"
                className="ui-input"
                value={effectiveWorkspaceId}
                disabled={inputsLocked}
                onChange={e => {
                  const nextId = e.target.value
                  const nextWs = workspaces.find(w => w.id === nextId)
                  updateRoomCreateDraft(api, {
                    workspaceId: nextId,
                    ...(!projectGitFolderCount(nextWs) ? { worktree: false } : {}),
                  })
                }}>
                <option value="">{ROOM_COPY.noProject}</option>
                {workspaces.map(w => {
                  const count = projectGitFolderCount(w)
                  return (
                    <option key={w.id} value={w.id}>
                      {w.name}
                      {count > 1 ? ` · ${ROOM_COPY.roomWorktreesCount(count)}` : ''}
                    </option>
                  )
                })}
              </select>
            </div>
          )}

          {effectiveWorkspaceId && (
            <div className="ui-field">
              <span className="ui-field-label">{ROOM_COPY.worktreeModeLabel}</span>
              <div className="worktree-mode-cards" role="radiogroup" aria-label={ROOM_COPY.worktreeModeLabel}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={!worktree || !canUseWorktree}
                  disabled={inputsLocked}
                  className="worktree-mode-card"
                  onClick={() => updateRoomCreateDraft(api, { worktree: false })}>
                  <span className="worktree-mode-card-head">
                    <Icon icon={FolderGlyph} size={14} />
                    <strong>{ROOM_COPY.worktreeModeShared}</strong>
                  </span>
                  <span className="worktree-mode-card-desc">{ROOM_COPY.worktreeModeSharedHint}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={worktree && canUseWorktree}
                  disabled={inputsLocked || !canUseWorktree}
                  className="worktree-mode-card"
                  onClick={() => updateRoomCreateDraft(api, { worktree: true })}>
                  <span className="worktree-mode-card-head">
                    <Icon icon={FolderGit2} size={14} />
                    <strong>{ROOM_COPY.worktreeModeIsolated}</strong>
                    {gitFolderCount > 1 && <span className="worktree-mode-badge">{ROOM_COPY.roomWorktreesCount(gitFolderCount)}</span>}
                  </span>
                  <span className="worktree-mode-card-desc">
                    {!canUseWorktree
                      ? ROOM_COPY.worktreeModeUnavailable
                      : gitFolderCount > 1
                        ? ROOM_COPY.worktreeModeIsolatedMulti(gitFolderCount, nonGitFolderCount)
                        : ROOM_COPY.worktreeModeIsolatedSingle}
                  </span>
                </button>
              </div>
            </div>
          )}

          {error && <InlineNotice tone="error">{error}</InlineNotice>}
        </div>

        <footer className="ui-modal-footer">
          {confirmingDiscard ? (
            <>
              <Button type="button" size="md" onClick={() => setDiscardId(undefined)}>
                {ROOM_COPY.cancel}
              </Button>
              <Button type="button" size="md" variant="danger" onClick={() => discardFrozenRoomCreateAttempt(api, shell.snapshot)}>
                {ROOM_COPY.confirmDiscardCreate}
              </Button>
            </>
          ) : (
            <>
              {frozenAttempt && !saving && (
                <Button type="button" size="md" variant="ghost" onClick={() => setDiscardId(frozenAttempt.requestId)}>
                  {ROOM_COPY.discardCreateAttempt}
                </Button>
              )}
              <Button type="button" size="md" disabled={saving} onClick={close}>
                {frozenAttempt && !saving ? ROOM_COPY.checkCreateLater : ROOM_COPY.cancel}
              </Button>
              <Button
                type="submit"
                size="md"
                variant="primary"
                disabled={saving || (!frozenAttempt && effectiveSelected.length === 0)}
                loading={saving}>
                {saving ? ROOM_COPY.creating : frozenAttempt ? ROOM_COPY.retryCreateSameRequest : ROOM_COPY.create}
              </Button>
            </>
          )}
        </footer>
      </form>
    </Modal>
  )
}
