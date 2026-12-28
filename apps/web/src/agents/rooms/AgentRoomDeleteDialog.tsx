import { useEffect, useMemo, useState } from 'react'
import { FolderGit2 } from 'lucide-react'
import type { AgentRoomWorktreesSummary } from '@latch-code/protocol'
import { Badge, Button, Checkbox, Icon, InlineNotice, Modal, ModalHeader, Skeleton, StatusWord } from '@latch-code/ui'
import { errorMessage } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy, formatNumber, plural } from '../../core/i18n.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { worktreeTierBadge } from '../../components/RemoveWorktreeDialog.tsx'
import { deleteAgentRoom, fetchAgentRoomWorktrees, ROOM_COPY } from './roomsModel.ts'

const COPY = defineCopy(
  {
    loadingWorktrees: '正在检查聊天室成员的工作树…',
    sectionTitle: (count: number) => `成员工作树处置（共 ${formatNumber(count)} 个）`,
    modeClean: '清理空白与已合并工作树（推荐）',
    modeCleanDesc: (clean: number, kept: number) =>
      kept > 0
        ? `自动释放 ${formatNumber(clean)} 个无改动/已合并工作树；保留其余 ${formatNumber(kept)} 个有改动或未合并提交的仓库作为残留工作树。`
        : `自动释放全部 ${formatNumber(clean)} 个无改动/已合并工作树，不留磁盘残留。`,
    modeKeep: '保留全部工作树',
    modeKeepDesc: '仅删除聊天室，成员工作树保留为项目残留项，稍后可在项目设置中沿用或清理。',
    modeSelected: '逐项自主选择',
    modeSelectedDesc: '按「成员 · 仓库」精细勾选要释放或丢弃的工作树。',
    confirmDirty: (files: number, ignored: number) =>
      files && ignored
        ? `确认丢弃 ${formatNumber(files)} 个未提交与 ${formatNumber(ignored)} 个被忽略文件`
        : files
          ? `确认丢弃 ${formatNumber(files)} 个未提交文件`
          : `确认丢弃 ${formatNumber(ignored)} 个被忽略文件`,
    deleteBranch: '删已合并/空白分支',
    deleting: '正在删除…',
    deleteConfirm: '删除聊天室',
    deleteWithClean: (count: number) => `删除并释放 ${formatNumber(count)} 个工作树`,
    busyHint: '运行中或有终端占用，将保留',
  },
  {
    loadingWorktrees: 'Checking member worktrees…',
    sectionTitle: (count: number) => `Member worktrees (${formatNumber(count)})`,
    modeClean: 'Clean up pristine & merged worktrees (Recommended)',
    modeCleanDesc: (clean: number, kept: number) =>
      kept > 0
        ? `Automatically release ${formatNumber(clean)} clean worktrees and keep ${formatNumber(kept)} dirty or unmerged ones as project leftovers.`
        : `Automatically release all ${formatNumber(clean)} clean worktrees.`,
    modeKeep: 'Keep all worktrees',
    modeKeepDesc: 'Delete the room only; worktrees remain in project settings for reuse or later cleanup.',
    modeSelected: 'Choose individually',
    modeSelectedDesc: 'Pick exact member repositories to release or discard.',
    confirmDirty: (files: number, ignored: number) =>
      files && ignored
        ? `Discard ${formatNumber(files)} uncommitted & ${formatNumber(ignored)} ignored files`
        : files
          ? `Discard ${formatNumber(files)} uncommitted files`
          : `Discard ${formatNumber(ignored)} ignored files`,
    deleteBranch: 'Delete merged branch',
    deleting: 'Deleting…',
    deleteConfirm: 'Delete chat room',
    deleteWithClean: (count: number) => `Delete & release ${plural(count, { one: '{n} worktree', other: '{n} worktrees' })}`,
    busyHint: 'Busy — will be kept',
  },
)

export function AgentRoomDeleteDialog({
  roomId,
  roomTitle,
  phone,
  defaultClean = true,
  onClose,
  onDeleted,
}: {
  roomId: string
  roomTitle: string
  phone: boolean
  defaultClean?: boolean
  onClose: () => void
  onDeleted: (summaryText?: string) => Promise<void>
}) {
  const api = useApi()
  const [summary, setSummary] = useState<AgentRoomWorktreesSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [mode, setMode] = useState<'clean' | 'keep' | 'selected'>(defaultClean ? 'clean' : 'keep')
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())
  const [discardKeys, setDiscardKeys] = useState<Set<string>>(() => new Set())
  const [branchKeys, setBranchKeys] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void fetchAgentRoomWorktrees(api, roomId)
      .then(data => {
        if (cancelled) return
        setSummary(data)
        const initSelected = new Set<string>()
        const initBranches = new Set<string>()
        for (const slot of data.slots) {
          const key = `${slot.sessionId}\0${slot.folderId}`
          if (!slot.busy && (slot.tier === 'pristine' || slot.tier === 'merged-clean')) {
            initSelected.add(key)
          }
          if (slot.ownBranch && slot.merged !== undefined) initBranches.add(key)
        }
        setSelectedKeys(initSelected)
        setBranchKeys(initBranches)
        if (data.summary.pristine + data.summary.mergedClean === 0 && data.summary.total > 0) {
          setMode('keep')
        }
      })
      .catch(() => {
        if (!cancelled) setSummary(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, roomId])

  const cleanTotal = (summary?.summary.pristine ?? 0) + (summary?.summary.mergedClean ?? 0)
  const keptOnClean = Math.max(0, (summary?.summary.total ?? 0) - cleanTotal)

  const selectedReady = useMemo(() => {
    if (mode !== 'selected' || !summary) return true
    for (const slot of summary.slots) {
      const key = `${slot.sessionId}\0${slot.folderId}`
      if (!selectedKeys.has(key)) continue
      if (slot.busy || slot.tier === 'blocked') return false
      if (slot.tier === 'dirty' && !discardKeys.has(key)) return false
    }
    return true
  }, [mode, summary, selectedKeys, discardKeys])

  const releaseCount = mode === 'keep' ? 0 : mode === 'clean' ? cleanTotal : selectedKeys.size

  const confirm = async () => {
    if (busy || !selectedReady) return
    setBusy(true)
    setError('')
    try {
      const picks =
        mode === 'selected' && summary
          ? summary.slots
              .filter(slot => selectedKeys.has(`${slot.sessionId}\0${slot.folderId}`))
              .map(slot => {
                const key = `${slot.sessionId}\0${slot.folderId}`
                const totalDiscard = slot.files + slot.ignored
                return {
                  sessionId: slot.sessionId,
                  folderId: slot.folderId,
                  ...(totalDiscard > 0 ? { discard: totalDiscard, digest: slot.digest } : {}),
                  deleteBranch: Boolean(slot.ownBranch && slot.merged !== undefined && branchKeys.has(key)),
                }
              })
          : undefined
      const result = await deleteAgentRoom(api, roomId, {
        worktreeRelease: mode,
        ...(picks ? { slots: picks } : {}),
      })
      const released = result.worktrees?.removedCount ?? 0
      await onDeleted(released > 0 ? `${ROOM_COPY.roomDeleted} · 已释放 ${formatNumber(released)} 个工作树` : undefined)
      onClose()
    } catch (cause) {
      setError(errorMessage(cause))
      setBusy(false)
    }
  }

  return (
    <Modal
      label={ROOM_COPY.deleteRoomTitle(roomTitle)}
      variant={phone ? 'sheet' : 'dialog'}
      size={summary && summary.slots.length > 0 ? 'md' : undefined}
      dismissible={!busy}
      onClose={() => {
        if (!busy) onClose()
      }}
      className="confirm-dialog">
      <ModalHeader title={ROOM_COPY.deleteRoomTitle(roomTitle)} {...(!busy ? { onClose } : {})} />
      <div className="ui-modal-body">
        <p className="ui-confirm-message">{ROOM_COPY.deleteRoomMessage}</p>

        {loading && (
          <div className="worktree-loading-skeleton">
            <p className="outputs-confirm-note">{COPY.loadingWorktrees}</p>
            <Skeleton width="76%" height={14} />
          </div>
        )}

        {!loading && summary && summary.slots.length > 0 && (
          <div className="worktree-delete-section">
            <span className="worktree-delete-heading">{COPY.sectionTitle(summary.summary.total)}</span>
            <div className="worktree-choice-group" role="radiogroup" aria-label={COPY.sectionTitle(summary.summary.total)}>
              {cleanTotal > 0 && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'clean'}
                  disabled={busy}
                  className="worktree-choice-card"
                  onClick={() => setMode('clean')}>
                  <strong>{COPY.modeClean}</strong>
                  <span>{COPY.modeCleanDesc(cleanTotal, keptOnClean)}</span>
                </button>
              )}
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'keep'}
                disabled={busy}
                className="worktree-choice-card"
                onClick={() => setMode('keep')}>
                <strong>{COPY.modeKeep}</strong>
                <span>{COPY.modeKeepDesc}</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'selected'}
                disabled={busy}
                className="worktree-choice-card"
                onClick={() => setMode('selected')}>
                <strong>{COPY.modeSelected}</strong>
                <span>{COPY.modeSelectedDesc}</span>
              </button>
            </div>

            {mode === 'selected' && (
              <div className="worktree-bundle-list">
                {summary.slots.map(slot => {
                  const key = `${slot.sessionId}\0${slot.folderId}`
                  const isPicked = selectedKeys.has(key)
                  const blocked = Boolean(slot.busy || slot.tier === 'blocked')
                  const badge = worktreeTierBadge(slot.tier)
                  return (
                    <div
                      key={key}
                      className="worktree-bundle-card"
                      data-selected={isPicked ? '' : undefined}
                      data-blocked={blocked ? '' : undefined}>
                      <div className="worktree-bundle-card-head">
                        <Checkbox
                          checked={isPicked}
                          disabled={busy || blocked}
                          onChange={() => {
                            setSelectedKeys(prev => {
                              const next = new Set(prev)
                              if (next.has(key)) next.delete(key)
                              else next.add(key)
                              return next
                            })
                          }}
                          label={
                            <span className="worktree-bundle-card-title">
                              <Icon icon={FolderGit2} size={14} />
                              <VisibleText text={`${slot.agentName} · ${slot.folderName}`} />
                            </span>
                          }
                        />
                        <Badge tone={badge.tone}>{badge.label}</Badge>
                      </div>
                      <div className="worktree-bundle-card-meta">
                        {slot.branch && (
                          <span className="worktree-bundle-branch">
                            <VisibleText text={slot.branch} />
                          </span>
                        )}
                        {slot.busy && <StatusWord tone="warn">{COPY.busyHint}</StatusWord>}
                      </div>
                      {isPicked && !blocked && (
                        <div className="worktree-bundle-card-options">
                          {slot.ownBranch && slot.merged !== undefined && (
                            <Checkbox
                              checked={branchKeys.has(key)}
                              disabled={busy}
                              onChange={() => {
                                setBranchKeys(prev => {
                                  const next = new Set(prev)
                                  if (next.has(key)) next.delete(key)
                                  else next.add(key)
                                  return next
                                })
                              }}
                              label={COPY.deleteBranch}
                            />
                          )}
                          {slot.tier === 'dirty' && (
                            <Checkbox
                              checked={discardKeys.has(key)}
                              disabled={busy}
                              onChange={() => {
                                setDiscardKeys(prev => {
                                  const next = new Set(prev)
                                  if (next.has(key)) next.delete(key)
                                  else next.add(key)
                                  return next
                                })
                              }}
                              label={COPY.confirmDirty(slot.files, slot.ignored)}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {error && <InlineNotice tone="error">{error}</InlineNotice>}
      </div>
      <footer className="ui-modal-footer">
        <Button size="md" disabled={busy} onClick={onClose}>
          {ROOM_COPY.cancel}
        </Button>
        <Button size="md" variant="destroy" disabled={busy || !selectedReady} loading={busy} onClick={() => void confirm()}>
          {busy ? COPY.deleting : releaseCount > 0 ? COPY.deleteWithClean(releaseCount) : COPY.deleteConfirm}
        </Button>
      </footer>
    </Modal>
  )
}
