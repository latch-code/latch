import { useMemo, useState, type FormEvent } from 'react'
import { Button, Checkbox, InlineNotice, Modal, ModalHeader, TextField } from '@latch-code/ui'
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
  const [worktree, setWorktree] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const agentIdSet = useMemo(() => new Set(agents.map(a => a.id)), [agents])
  const effectiveSelected = useMemo(() => selected.filter(id => agentIdSet.has(id)), [selected, agentIdSet])
  const effectiveWorkspaceId = useMemo(
    () => (workspaceId && workspaces.some(w => w.id === workspaceId) ? workspaceId : ''),
    [workspaceId, workspaces],
  )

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
        ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId, worktree } : {}),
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
                onChange={e => setWorkspaceId(e.target.value)}>
                <option value="">{ROOM_COPY.noProject}</option>
                {workspaces.map(w => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {effectiveWorkspaceId && (
            <Checkbox
              label={ROOM_COPY.worktree}
              description={ROOM_COPY.worktreeHint}
              checked={worktree}
              onChange={e => setWorktree(e.target.checked)}
            />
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
