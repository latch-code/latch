import { useMemo, useState, type FormEvent } from 'react'
import { FolderGit2 } from 'lucide-react'
import { Button, FolderGlyph, Icon, InlineNotice, Modal, ModalHeader, TextField } from '@latch-code/ui'
import { projectGitFolderCount } from '../../composerChoice.ts'
import { errorMessage } from '../../core/api.ts'
import { useComputers } from '../../core/computers.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { RoomRemoteBadge } from './RoomRichCards.tsx'
import { AGENT_ROOM_LIMITS, computerBadgeOf, createAgentRoom, ROOM_COPY, roomAgentsOf, roomHarnessLabel } from './roomsModel.ts'

export function AgentRoomCreateDialog({
  shell,
  onClose,
  onCreated,
}: {
  shell: ShellState
  onClose: () => void
  onCreated: (roomId: string) => void
}) {
  const computers = useComputers()
  const agents = useMemo(() => roomAgentsOf(shell.snapshot), [shell.snapshot])
  const workspaces = useMemo(() => (shell.catalog?.workspaces ?? []).filter(w => w.id !== 'default'), [shell.catalog?.workspaces])
  const [selected, setSelected] = useState<string[]>(() => agents.slice(0, Math.min(2, agents.length)).map(a => a.id))
  const [title, setTitle] = useState('')
  const [workspaceId, setWorkspaceId] = useState('')
  const [worktree, setWorktree] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const agentIdSet = useMemo(() => new Set(agents.map(a => a.id)), [agents])
  const effectiveSelected = useMemo(() => selected.filter(id => agentIdSet.has(id)), [selected, agentIdSet])
  const effectiveWorkspaceId = useMemo(
    () => (workspaceId && workspaces.some(w => w.id === workspaceId) ? workspaceId : ''),
    [workspaceId, workspaces],
  )
  const selectedWorkspace = useMemo(() => workspaces.find(w => w.id === effectiveWorkspaceId), [workspaces, effectiveWorkspaceId])
  const gitFolderCount = useMemo(() => projectGitFolderCount(selectedWorkspace), [selectedWorkspace])
  const totalFolderCount = selectedWorkspace?.folders?.length ?? (selectedWorkspace ? 1 : 0)
  const nonGitFolderCount = Math.max(0, totalFolderCount - gitFolderCount)
  const canUseWorktree = gitFolderCount > 0

  const toggleAgent = (id: string) => {
    setSelected(current => {
      const live = current.filter(item => agentIdSet.has(item))
      if (live.includes(id)) return live.length > 1 ? live.filter(item => item !== id) : live
      if (live.length >= AGENT_ROOM_LIMITS.members) return live
      return [...live, id]
    })
  }

  const autoTitle = useMemo(() => {
    const names = effectiveSelected.map(id => agents.find(a => a.id === id)?.name).filter((name): name is string => Boolean(name))
    return names.length ? names.slice(0, 3).join('、') : '新聊天室'
  }, [effectiveSelected, agents])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!effectiveSelected.length) return
    setSaving(true)
    setError('')
    try {
      const created = await createAgentRoom({
        title: title.trim() || autoTitle,
        ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId, worktree: canUseWorktree && worktree } : {}),
        memberIds: effectiveSelected,
        autoRelay: true,
        relayLimit: AGENT_ROOM_LIMITS.relayLimitDefault,
      })
      await shell.refresh()
      onCreated(created.room.room.id)
    } catch (cause) {
      setError(errorMessage(cause))
      setSaving(false)
    }
  }

  const close = () => {
    if (!saving) onClose()
  }

  return (
    <Modal label={ROOM_COPY.newRoomTitle} variant={shell.phone ? 'sheet' : 'dialog'} size="md" dismissible={!saving} onClose={close}>
      <ModalHeader title={ROOM_COPY.newRoomTitle} onClose={close} />
      <form className="agent-room-create-form" onSubmit={e => void submit(e)}>
        <div className="ui-modal-body agent-room-create-body">
          <div className="ui-field">
            <span className="ui-field-label">{ROOM_COPY.members}</span>
            <p className="ui-field-hint">{ROOM_COPY.membersHint}</p>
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
                    onClick={() => toggleAgent(agent.id)}>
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
            </div>
          </div>

          <TextField
            label={ROOM_COPY.roomName}
            placeholder={autoTitle}
            value={title}
            maxLength={AGENT_ROOM_LIMITS.titleChars}
            autoFocus
            onChange={e => setTitle(e.target.value)}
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
                onChange={e => {
                  const nextId = e.target.value
                  setWorkspaceId(nextId)
                  const nextWs = workspaces.find(w => w.id === nextId)
                  if (!projectGitFolderCount(nextWs)) setWorktree(false)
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
                  className="worktree-mode-card"
                  onClick={() => setWorktree(false)}>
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
                  disabled={!canUseWorktree}
                  className="worktree-mode-card"
                  onClick={() => setWorktree(true)}>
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
          <Button type="button" size="md" disabled={saving} onClick={close}>
            {ROOM_COPY.cancel}
          </Button>
          <Button type="submit" size="md" variant="primary" disabled={saving || effectiveSelected.length === 0} loading={saving}>
            {saving ? ROOM_COPY.creating : ROOM_COPY.create}
          </Button>
        </footer>
      </form>
    </Modal>
  )
}
