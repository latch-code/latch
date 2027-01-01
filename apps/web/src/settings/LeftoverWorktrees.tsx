import { useCallback, useEffect, useMemo, useState } from 'react'
import { FolderGit2 } from 'lucide-react'
import type { LatchWorktree, WorkspaceInfo, WorktreeBatchRemovalResult } from '@latch-code/protocol'
import { Badge, Button, Checkbox, FilterPills, Icon, InlineNotice, Spinner, StatusWord } from '@latch-code/ui'
import { errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { RemoveWorktreeDialog, batchRemovalWords, removalWords, worktreeTierBadge } from '../components/RemoveWorktreeDialog.tsx'
import { SettingsGroup, SettingsRow } from './common.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    title: '项目工作树',
    reading: '正在读取工作树',
    retry: '重试',
    none: '没有可清理的工作树',
    detached: '分离 HEAD',
    remove: '移除…',
    filterAll: '全部',
    filterLeftover: '残留',
    filterArchived: '已归档',
    stateLeftover: '残留',
    stateArchived: '已归档',
    cleanAll: (count: number) => `一键清理空白/已合并 (${formatNumber(count)})`,
    cleaning: '正在清理…',
    includeArchived: '包含已归档会话的空白/已合并工作树',
    uncommitted: (n: number) => `${formatNumber(n)} 个未提交`,
    ignored: (n: number) => `${formatNumber(n)} 个被 Git 忽略`,
    unpushed: (n: number) => `${formatNumber(n)} 个未推送提交`,
    cleanDoneNone: '没有可安全清理的空白或已合并工作树。',
  },
  {
    title: 'Project worktrees',
    reading: 'Reading worktrees',
    retry: 'Retry',
    none: 'No worktrees to clean up',
    detached: 'Detached HEAD',
    remove: 'Remove…',
    filterAll: 'All',
    filterLeftover: 'Leftover',
    filterArchived: 'Archived',
    stateLeftover: 'Leftover',
    stateArchived: 'Archived',
    cleanAll: (count: number) => `Clean up ${formatNumber(count)} pristine/merged`,
    cleaning: 'Cleaning up…',
    includeArchived: 'Include clean worktrees of archived sessions',
    uncommitted: (n: number) => `${formatNumber(n)} uncommitted`,
    ignored: (n: number) => `${formatNumber(n)} ignored by Git`,
    unpushed: (n: number) => `${formatNumber(n)} unpushed`,
    cleanDoneNone: 'No pristine or merged worktrees available to clean up safely.',
  },
)

type Listing = { state: 'reading' } | { state: 'ready'; worktrees: LatchWorktree[] } | { state: 'failed'; message: string }
type ScopeFilter = 'all' | 'leftover' | 'archived'

const isCleanTier = (entry: LatchWorktree) => entry.tier === 'pristine' || entry.tier === 'merged-clean'

/**
 * 项目工作树治理面板: lists leftover and archived Latch worktrees across all Git folders of a single- or multi-folder
 * project, showing safety tiers, one-click batch safe cleanup, and per-worktree verified removal.
 */
export function LeftoverWorktrees({ project }: { project: WorkspaceInfo }) {
  const api = useApi()
  const [listing, setListing] = useState<Listing>({ state: 'reading' })
  const [filter, setFilter] = useState<ScopeFilter>('all')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [removing, setRemoving] = useState<LatchWorktree | null>(null)
  const [done, setDone] = useState('')
  const [cleanError, setCleanError] = useState('')

  const load = useCallback(() => {
    void api<{ worktrees: LatchWorktree[] }>(`workspaces/${encodeURIComponent(project.id)}/worktrees?inspect=1`).then(
      reply => {
        setListing({
          state: 'ready',
          worktrees: reply.worktrees.filter(entry => entry.state === 'leftover' || entry.state === 'archived'),
        })
      },
      (cause: unknown) => {
        setListing({ state: 'failed', message: errorMessage(cause) })
      },
    )
  }, [api, project.id])
  useEffect(load, [load])

  const entries = listing.state === 'ready' ? listing.worktrees : []
  const filtered = useMemo(() => (filter === 'all' ? entries : entries.filter(entry => entry.state === filter)), [entries, filter])
  const cleanEligibleCount = useMemo(
    () =>
      entries.filter(
        entry => entry.reusable && isCleanTier(entry) && (entry.state === 'leftover' || (includeArchived && entry.state === 'archived')),
      ).length,
    [entries, includeArchived],
  )
  const hasArchived = entries.some(entry => entry.state === 'archived')

  const runBatchClean = async () => {
    if (cleaning) return
    setCleaning(true)
    setCleanError('')
    setDone('')
    try {
      const result = await api<WorktreeBatchRemovalResult>(`workspaces/${encodeURIComponent(project.id)}/worktrees/cleanup`, {
        method: 'POST',
        body: {
          requestId: newRequestId(),
          mode: 'clean',
          ...(includeArchived ? { includeArchived: true } : {}),
        },
      })
      setDone(result.removedCount > 0 ? batchRemovalWords(result) : COPY.cleanDoneNone)
      load()
    } catch (cause) {
      setCleanError(errorMessage(cause))
    } finally {
      setCleaning(false)
    }
  }

  return (
    <SettingsGroup
      title={COPY.title}
      meta={
        listing.state === 'ready' && cleanEligibleCount > 0 ? (
          <Button size="xs" variant="outline" loading={cleaning} disabled={cleaning} onClick={() => void runBatchClean()}>
            {cleaning ? COPY.cleaning : COPY.cleanAll(cleanEligibleCount)}
          </Button>
        ) : undefined
      }>
      {listing.state === 'reading' && <SettingsRow title={<Spinner size={12} label={COPY.reading} />} />}
      {listing.state === 'failed' && (
        <InlineNotice
          tone="error"
          action={
            <Button size="xs" onClick={load}>
              {COPY.retry}
            </Button>
          }>
          {listing.message}
        </InlineNotice>
      )}
      {listing.state === 'ready' && entries.length > 0 && hasArchived && (
        <div className="worktree-gov-bar">
          <FilterPills
            label={COPY.title}
            value={filter}
            onValueChange={next => setFilter(next as ScopeFilter)}
            options={[
              { value: 'all', label: COPY.filterAll },
              { value: 'leftover', label: COPY.filterLeftover },
              { value: 'archived', label: COPY.filterArchived },
            ]}
          />
          <Checkbox
            checked={includeArchived}
            disabled={cleaning}
            onChange={e => setIncludeArchived(e.currentTarget.checked)}
            label={COPY.includeArchived}
          />
        </div>
      )}
      {listing.state === 'ready' && filtered.length === 0 && <SettingsRow title={COPY.none} />}
      {listing.state === 'ready'
        && filtered.map(entry => {
          const badge = entry.tier ? worktreeTierBadge(entry) : undefined
          const key = `${entry.name}:${entry.folderId ?? ''}:${entry.folderName ?? ''}`
          const titleLabel = entry.folderName ? `${entry.folderName} · ${entry.name}` : entry.name
          const stats = [
            entry.files ? COPY.uncommitted(entry.files) : '',
            entry.ignored ? COPY.ignored(entry.ignored) : '',
            entry.unpushed ? COPY.unpushed(entry.unpushed) : '',
          ].filter(Boolean)
          return (
            <SettingsRow
              key={key}
              leading={<Icon icon={FolderGit2} size={16} />}
              title={
                <span className="worktree-gov-title">
                  <VisibleText text={titleLabel} />
                  <Badge>{entry.state === 'archived' ? COPY.stateArchived : COPY.stateLeftover}</Badge>
                  {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
                </span>
              }
              description={
                <span className="worktree-gov-desc">
                  <span>{entry.branch ? <VisibleText text={entry.branch} /> : COPY.detached}</span>
                  {stats.length > 0 && <StatusWord tone="warn">{stats.join(' · ')}</StatusWord>}
                </span>
              }
              trailing={
                entry.state === 'leftover' ? (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={!entry.reusable}
                    tooltip={entry.reason}
                    onClick={() => {
                      setDone('')
                      setRemoving(entry)
                    }}>
                    {COPY.remove}
                  </Button>
                ) : entry.sessionId ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!entry.reusable}
                    tooltip={entry.reason}
                    onClick={() => {
                      setDone('')
                      setRemoving(entry)
                    }}>
                    {COPY.remove}
                  </Button>
                ) : undefined
              }
            />
          )
        })}
      {cleanError && <InlineNotice tone="error">{cleanError}</InlineNotice>}
      <span className="sr-only" role="status">
        {done}
      </span>
      {done && <SettingsRow title={done} />}
      {removing && (
        <RemoveWorktreeDialog
          target={
            removing.state === 'archived' && removing.sessionId
              ? { kind: 'session', sessionId: removing.sessionId, ...(removing.folderId ? { folderId: removing.folderId } : {}) }
              : {
                  kind: 'leftover',
                  projectId: project.id,
                  name: removing.name,
                  ...(removing.folderId ? { folderId: removing.folderId } : {}),
                }
          }
          title={removing.folderName ? `${removing.folderName} · ${removing.name}` : removing.name}
          onClose={() => {
            setRemoving(null)
          }}
          onRemoved={result => {
            setDone(removalWords(result))
            load()
          }}
        />
      )}
    </SettingsGroup>
  )
}
