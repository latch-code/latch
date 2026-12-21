import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, GitBranch, FolderPlus } from 'lucide-react'
import type { RemoteBrowseEntry, RemoteBrowseResult } from '@latch-code/protocol'
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  FolderGlyph,
  FolderOpenGlyph,
  Icon,
  IconButton,
  InlineNotice,
  RefreshGlyph,
  SegmentedControl,
  Spinner,
  Tooltip,
  ChevronRightGlyph,
} from '@latch-code/ui'
import type { ShellRemoteControl } from '../core/shell.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { basename } from '../format.ts'
import { useComputers } from '../core/computers.ts'
import { useSurfaceVisibility } from '../core/attend.ts'
import { VisibleText } from './VisibleText.tsx'

const COPY = defineCopy(
  {
    titleAdd: (computer: string) => `在 ${computer} 上添加项目`,
    titleAddFolders: (name: string) => `为「${name}」添加文件夹`,
    modeBrowse: '选择目录',
    modeClone: '克隆仓库',
    modeLabel: '方式',
    pathPlaceholder: '输入远端路径，如 ~/workspace 或 /data/repo',
    pathLabel: '远端目录路径',
    goUp: '上一级目录',
    refresh: '刷新目录',
    showHidden: '显示隐藏目录',
    loading: '正在读取远端目录…',
    offline: '电脑已离线。重新连接后会自动读取目录，已填写的内容会保留。',
    slow: '读取目录比平时久。可以继续等待，或重新读取。',
    retry: '重新读取',
    readFailed: '无法读取远端目录。请检查连接后重试。',
    loadPath: '前往目录',
    add: '添加项目',
    partial: (count: number) => `已保存项目，另有 ${count} 个目录未添加。`,
    done: '完成',
    check: '未收到完整的项目结果。请先检查项目列表，再决定是否重试。',
    empty: '这个目录下没有子文件夹。',
    truncated: '目录项过多，仅显示前 500 个文件夹。可直接在上方输入路径跳转。',
    added: '已添加',
    symlink: '符号链接',
    projectNameLabel: '项目名称（可选）',
    projectNamePlaceholder: '留空则使用文件夹名',
    addCurrent: (name: string) => `添加当前目录（${name}）`,
    addSelected: (count: number) => `添加已选的 ${formatNumber(count)} 个目录`,
    adding: '添加中…',
    cancel: '取消',
    posixFallback: '这台电脑上的 Latch 版本较旧，暂仅支持浏览目录。重启或更新远端 Latch 后可直接添加项目。',
    cloneUrlLabel: 'Git 仓库地址',
    cloneUrlPlaceholder: 'https://github.com/org/repo.git 或 git@host:org/repo.git',
    cloneParentLabel: '克隆到此远端目录',
    clonePickParent: '切换目录',
    cloneSubmit: '克隆并添加',
    cloning: '正在克隆仓库…',
    cloneNeedUrl: '请输入 Git 仓库地址。',
    cloneNeedParent: '请先选择一个有效的远端父目录。',
    maxFolders: '一次最多选择 8 个文件夹。',
    selectFolder: (name: string) => `勾选 ${name}`,
    openFolder: (name: string) => `打开 ${name}`,
  },
  {
    titleAdd: (computer: string) => `Add project on ${computer}`,
    titleAddFolders: (name: string) => `Add folders to “${name}”`,
    modeBrowse: 'Browse folders',
    modeClone: 'Clone repo',
    modeLabel: 'Method',
    pathPlaceholder: 'Enter a remote path, e.g. ~/workspace or /data/repo',
    pathLabel: 'Remote directory path',
    goUp: 'Parent directory',
    refresh: 'Refresh directory',
    showHidden: 'Show hidden folders',
    loading: 'Reading remote directory…',
    offline: 'Computer offline. Your input is preserved. The folder will refresh when it reconnects.',
    slow: 'Reading this folder is taking longer than usual. You can wait or try again.',
    retry: 'Retry',
    readFailed: 'Cannot read the remote directory. Check the connection and try again.',
    loadPath: 'Go to directory',
    add: 'Add project',
    partial: (count: number) => `Project saved. ${count} folders could not be added.`,
    done: 'Done',
    check: 'The project result is incomplete. Check the project list before trying again.',
    empty: 'No subfolders in this directory.',
    truncated: 'Too many items; showing the first 500 folders. Enter a path above to jump directly.',
    added: 'Added',
    symlink: 'Symlink',
    projectNameLabel: 'Project name (optional)',
    projectNamePlaceholder: 'Defaults to the folder name',
    addCurrent: (name: string) => `Add current folder (${name})`,
    addSelected: (count: number) => `Add ${formatNumber(count)} selected`,
    adding: 'Adding…',
    cancel: 'Cancel',
    posixFallback:
      'Latch on this computer is an older version. You can browse folders here, and add projects after restarting or updating it.',
    cloneUrlLabel: 'Git repository URL',
    cloneUrlPlaceholder: 'https://github.com/org/repo.git or git@host:org/repo.git',
    cloneParentLabel: 'Clone into remote folder',
    clonePickParent: 'Change folder',
    cloneSubmit: 'Clone and add',
    cloning: 'Cloning repository…',
    cloneNeedUrl: 'Enter a Git repository URL.',
    cloneNeedParent: 'Choose a remote parent directory first.',
    maxFolders: 'Select up to 8 folders at a time.',
    selectFolder: (name: string) => `Select ${name}`,
    openFolder: (name: string) => `Open ${name}`,
  },
)

const FOLDER_LIMIT = 8

interface Crumb {
  label: string
  path: string
}

function buildCrumbs(fullPath: string): Crumb[] {
  if (!fullPath || fullPath === '/') return [{ label: '/', path: '/' }]
  const parts = fullPath.split('/').filter(Boolean)
  const crumbs: Crumb[] = [{ label: '/', path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    crumbs.push({ label: part, path: acc })
  }
  return crumbs
}

export interface RemoteFolderDialogProps {
  remote: Pick<ShellRemoteControl, 'browse' | 'addProject' | 'addProjectFolders' | 'cloneProject'>
  hostId: string
  computerName: string
  projectId?: string
  projectName?: string
  initialTab?: 'browse' | 'clone'
  onClose: () => void
  onAdded: (workspaceId: string) => void | Promise<void>
}

export function RemoteFolderDialog({
  remote,
  hostId,
  computerName,
  projectId,
  projectName,
  initialTab = 'browse',
  onClose,
  onAdded,
}: RemoteFolderDialogProps) {
  const [tab, setTab] = useState<'browse' | 'clone'>(projectId ? 'browse' : initialTab)
  const [data, setData] = useState<RemoteBrowseResult | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [requested, request] = useState<{ path?: string | undefined; showHidden: boolean }>({ showHidden: false })
  const [settled, setSettled] = useState<typeof requested>()
  const [slow, setSlow] = useState<typeof requested>()
  const [readError, setReadError] = useState('')
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [customName, setCustomName] = useState('')
  const [partial, setPartial] = useState<{ id: string; notes: string[] }>()
  const [submitting, setSubmitting] = useState(false)
  const [cloneUrl, setCloneUrl] = useState('')
  const { workspace } = useSurfaceVisibility()
  const computers = useComputers()
  const offline = !!computers && !computers.computers.some(item => item.hostId === hostId && item.state === 'online')
  const loading = offline || settled !== requested
  const showHidden = requested.showHidden
  const pathEdited = useRef(false)
  const navigate = (path?: string, hidden = showHidden) => {
    pathEdited.current = false
    setReadError('')
    setError('')
    request({ path, showHidden: hidden })
  }

  // The page may mount before the stage is visible. Only replay reads, never an add or clone.
  // Invalidate a stalled response on disconnect so it cannot replace the directory after reconnect.
  useEffect(() => {
    if (offline) {
      setSettled(undefined)
      setReadError('')
      return
    }
    if (!workspace.active || settled === requested) return
    let current = true
    const timer = setTimeout(() => setSlow(requested), 5000)
    const read = async () => {
      try {
        const res = await remote.browse({
          ...(requested.path?.trim() ? { path: requested.path.trim() } : {}),
          showHidden: requested.showHidden,
        })
        if (!current) return
        if (!res.ok) {
          setReadError(res.message || COPY.readFailed)
          return
        }
        setData(res.data)
        if (!pathEdited.current) setPathInput(res.data.path)
      } catch {
        if (current) setReadError(COPY.readFailed)
      } finally {
        clearTimeout(timer)
        if (current) setSettled(requested)
      }
    }
    void read()
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [offline, remote, requested, settled, workspace.active])

  const crumbs = useMemo(() => (data ? buildCrumbs(data.path) : []), [data])
  const posixOnly = data?.source === 'posix-fallback'

  const toggleSelect = (entry: RemoteBrowseEntry) => {
    if (entry.refusedReason) return
    setSelected(previous => {
      if (previous.includes(entry.path)) return previous.filter(item => item !== entry.path)
      if (previous.length >= FOLDER_LIMIT) {
        setError(COPY.maxFolders)
        return previous
      }
      setError('')
      return [...previous, entry.path]
    })
  }

  const submitBrowse = async () => {
    if (submitting || posixOnly || !data || loading || readError) return
    const paths = selected.length > 0 ? selected : [data.path]
    setSubmitting(true)
    setError('')
    try {
      const res = projectId
        ? await remote.addProjectFolders({ projectId, paths })
        : await remote.addProject({
            paths,
            ...(customName.trim() ? { name: customName.trim() } : {}),
          })
      if (!res.ok) {
        setError(res.message)
        return
      }
      const addedId = res.data.workspace?.id ?? res.data.added?.[0]?.workspaceId
      if (!addedId) {
        setError(res.data.refused?.[0]?.message || COPY.check)
        return
      }
      if (res.data.refused?.length) {
        setPartial({ id: addedId, notes: res.data.refused.map(item => `${item.path} · ${item.message || item.code}`) })
        return
      }
      await onAdded(addedId)
      onClose()
    } catch {
      setError(COPY.check)
    } finally {
      setSubmitting(false)
    }
  }

  const submitClone = async () => {
    if (submitting || posixOnly || loading || readError) return
    const url = cloneUrl.trim()
    const parent = data?.path
    if (!url) {
      setError(COPY.cloneNeedUrl)
      return
    }
    if (!parent) {
      setError(COPY.cloneNeedParent)
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const res = await remote.cloneProject({ url, parent })
      if (!res.ok) {
        setError(res.message)
        return
      }
      const addedId = res.data.workspace?.id ?? res.data.clone?.workspaceId
      if (!addedId) {
        setError(COPY.check)
        return
      }
      await onAdded(addedId)
      onClose()
    } catch {
      setError(COPY.check)
    } finally {
      setSubmitting(false)
    }
  }

  if (partial) {
    const finish = () => {
      void onAdded(partial.id)
      onClose()
    }
    return (
      <Dialog
        open
        size="lg"
        title={COPY.partial(partial.notes.length)}
        onClose={finish}
        footer={
          <Button variant="primary" onClick={finish}>
            {COPY.done}
          </Button>
        }>
        <ul>
          {partial.notes.map((note, index) => (
            <li key={index}>
              <VisibleText text={note} />
            </li>
          ))}
        </ul>
      </Dialog>
    )
  }
  const currentName = data ? basename(data.path) || '/' : ''
  const editPath = tab === 'browse' && !loading && pathInput.trim() !== '' && pathInput.trim() !== data?.path
  const primaryLabel =
    tab === 'clone'
      ? submitting
        ? COPY.cloning
        : COPY.cloneSubmit
      : editPath
        ? COPY.loadPath
        : submitting
          ? COPY.adding
          : selected.length > 0
            ? COPY.addSelected(selected.length)
            : currentName
              ? COPY.addCurrent(currentName)
              : COPY.add

  return (
    <Dialog
      open
      size="lg"
      className="remote-folder-dialog"
      title={projectId && projectName ? COPY.titleAddFolders(projectName) : COPY.titleAdd(computerName)}
      onClose={() => {
        if (!submitting) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={submitting} onClick={onClose}>
            {COPY.cancel}
          </Button>
          <Button
            variant="primary"
            icon={FolderPlus}
            loading={submitting}
            disabled={loading || (!editPath && (!!readError || posixOnly || !data || (tab === 'clone' && cloneUrl.trim().length === 0)))}
            onClick={() => {
              if (editPath) {
                navigate(pathInput.trim())
                return
              }
              void (tab === 'clone' ? submitClone() : submitBrowse())
            }}>
            {primaryLabel}
          </Button>
        </>
      }>
      <div className="remote-folder-body" data-remote-folder-dialog="">
        {!projectId && (
          <div className="remote-folder-mode">
            <SegmentedControl
              label={COPY.modeLabel}
              value={tab}
              disabled={submitting}
              onValueChange={next => {
                setTab(next)
                setError('')
              }}
              options={[
                { value: 'browse', label: COPY.modeBrowse },
                { value: 'clone', label: COPY.modeClone },
              ]}
            />
          </div>
        )}

        {posixOnly && <InlineNotice tone="warn">{COPY.posixFallback}</InlineNotice>}

        {tab === 'clone' ? (
          <div className="remote-clone-form">
            <label className="remote-field">
              <span className="remote-field-label">{COPY.cloneUrlLabel}</span>
              <input
                type="text"
                className="ui-input remote-mono-input"
                value={cloneUrl}
                placeholder={COPY.cloneUrlPlaceholder}
                autoFocus
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={submitting || posixOnly}
                onChange={event => setCloneUrl(event.currentTarget.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void submitClone()
                  }
                }}
              />
            </label>
            <div className="remote-field">
              <span className="remote-field-label">{COPY.cloneParentLabel}</span>
              <div className="remote-clone-parent">
                <Icon icon={FolderOpenGlyph} size={14} />
                <code className="remote-clone-parent-path">
                  <VisibleText text={data?.path ?? '…'} />
                </code>
                <Button size="xs" variant="ghost" disabled={submitting} onClick={() => setTab('browse')}>
                  {COPY.clonePickParent}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <form
              className="remote-path-bar"
              onSubmit={event => {
                event.preventDefault()
                if (!loading && pathInput.trim()) navigate(pathInput.trim())
              }}>
              <IconButton
                size="sm"
                label={COPY.goUp}
                icon={ArrowUp}
                disabled={loading || !data?.parent}
                onClick={() => {
                  if (data?.parent) navigate(data.parent)
                }}
              />
              <input
                type="text"
                className="ui-input remote-mono-input remote-path-input"
                aria-label={COPY.pathLabel}
                placeholder={COPY.pathPlaceholder}
                value={pathInput}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={event => {
                  pathEdited.current = true
                  setPathInput(event.currentTarget.value)
                }}
              />
              <IconButton size="sm" label={COPY.refresh} icon={RefreshGlyph} disabled={loading} onClick={() => navigate(data?.path)} />
            </form>

            {data && (
              <div className="remote-nav-strip">
                <div className="remote-roots" role="group" aria-label={COPY.pathLabel}>
                  {data.roots.map(root => (
                    <button
                      key={root.path}
                      type="button"
                      className="remote-root-pill"
                      data-active={data.path === root.path ? '' : undefined}
                      disabled={loading}
                      onClick={() => navigate(root.path)}>
                      {root.label}
                    </button>
                  ))}
                </div>
                <Checkbox
                  label={COPY.showHidden}
                  checked={showHidden}
                  disabled={loading}
                  onChange={event => {
                    const next = event.currentTarget.checked
                    navigate(data.path, next)
                  }}
                />
              </div>
            )}

            {crumbs.length > 0 && (
              <nav className="remote-crumbs" aria-label={COPY.pathLabel}>
                {crumbs.map((crumb, index) => (
                  <span key={crumb.path} className="remote-crumb-item">
                    {index > 0 && <Icon icon={ChevronRightGlyph} size={12} className="remote-crumb-sep" />}
                    <button
                      type="button"
                      className="remote-crumb-btn"
                      aria-current={index === crumbs.length - 1 ? 'location' : undefined}
                      disabled={loading || index === crumbs.length - 1}
                      onClick={() => navigate(crumb.path)}>
                      <VisibleText text={crumb.label} />
                    </button>
                  </span>
                ))}
              </nav>
            )}

            <div className="remote-dir-list" role="region" aria-busy={(!offline && loading) || undefined}>
              {offline ? (
                <div className="remote-dir-state" role="status">
                  {COPY.offline}
                </div>
              ) : loading && !data ? (
                <div className="remote-dir-state">
                  <Spinner size={14} />
                  <span>{COPY.loading}</span>
                </div>
              ) : data && data.entries.length === 0 ? (
                <div className="remote-dir-state">{COPY.empty}</div>
              ) : (
                <ul className="remote-dir-rows">
                  {data?.entries.map(entry => {
                    const checked = selected.includes(entry.path)
                    const refused = Boolean(entry.refusedReason)
                    const row = (
                      <li
                        key={entry.path}
                        className="remote-dir-row"
                        data-selected={checked ? '' : undefined}
                        data-refused={refused ? '' : undefined}>
                        <Checkbox
                          aria-label={COPY.selectFolder(entry.name)}
                          checked={checked}
                          aria-disabled={refused || posixOnly || undefined}
                          onChange={() => {
                            if (!refused && !posixOnly) toggleSelect(entry)
                          }}
                        />
                        <button
                          type="button"
                          className="remote-dir-open"
                          aria-label={COPY.openFolder(entry.name)}
                          aria-disabled={refused || undefined}
                          onClick={() => {
                            if (!refused) navigate(entry.path)
                          }}>
                          <Icon icon={FolderGlyph} size={16} className="remote-dir-icon" />
                          <span className="remote-dir-name">
                            <VisibleText text={entry.name} />
                          </span>
                          <span className="remote-dir-badges">
                            {entry.isGitRepo && (
                              <Badge>
                                <GitBranch size={11} aria-hidden="true" />
                                <span>Git</span>
                              </Badge>
                            )}
                            {entry.kind === 'symlink-dir' && <Badge>{COPY.symlink}</Badge>}
                            {entry.projectId && <Badge>{COPY.added}</Badge>}
                          </span>
                        </button>
                      </li>
                    )
                    return entry.refusedReason ? (
                      <Tooltip key={entry.path} content={entry.refusedReason}>
                        {row}
                      </Tooltip>
                    ) : (
                      row
                    )
                  })}
                </ul>
              )}
            </div>

            {data?.truncated && <p className="remote-dir-caption">{COPY.truncated}</p>}

            {!projectId && !posixOnly && (
              <label className="remote-field remote-name-field">
                <span className="remote-field-label">{COPY.projectNameLabel}</span>
                <input
                  type="text"
                  className="ui-input"
                  maxLength={80}
                  placeholder={COPY.projectNamePlaceholder}
                  value={customName}
                  disabled={submitting}
                  onChange={event => setCustomName(event.currentTarget.value)}
                />
              </label>
            )}
          </>
        )}

        {offline && tab === 'clone' && <InlineNotice tone="warn">{COPY.offline}</InlineNotice>}
        {!offline && (readError || (loading && slow === requested)) && (
          <InlineNotice
            tone={readError ? 'error' : 'warn'}
            action={
              <Button
                size="xs"
                disabled={submitting}
                onClick={() => {
                  setReadError('')
                  request({ ...requested })
                }}>
                {COPY.retry}
              </Button>
            }>
            {readError || COPY.slow}
          </InlineNotice>
        )}
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
      </div>
    </Dialog>
  )
}
