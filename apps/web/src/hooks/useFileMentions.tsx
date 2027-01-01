import { mentionMarker } from '../fileMentions.ts'
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode, type RefObject } from 'react'
import type { FileMention, HostCatalog, TaskSummary, WorktreeStart } from '@latch-code/protocol'
import { ChevronRightGlyph, Hint, Icon, Kbd, MessageGlyph, Spinner, Suggest, Tooltip } from '@latch-code/ui'
import { runningHarness } from '../composerChoice.ts'
import { SuggestionFilters, suggestionFilterKey } from '../composer/SuggestionFilters.tsx'
import { conversationDate } from '../format.ts'
import { useHostNow } from '../core/hostClock.ts'
import { harnessName } from '../core/harnessName.ts'
import { activeConversationMention, conversationSources, matchingConversations, type ConversationTarget } from './conversationMentions.ts'
import { MAX_LISTED_FILES, useMentionFileSearch } from './useMentionFileSearch.ts'
import { FileTypeIcon } from '../components/FileTypeIcon.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { currentLocale, defineCopy } from '../core/i18n.ts'
import { useStableCallback } from './useStableCallback.ts'
import type { PromptInput } from '../composer/PromptEditor.tsx'

const COPY = defineCopy(
  {
    limit: '每条消息最多引用 32 个文件或目录。',
    noAccess: '这台设备看不到项目文件',
    grantAccess: '在 Mac 的 设置 › 设备 里为这台设备开启「可以看项目文件」。',
    chooseProject: '先选择一个项目，再引用其中的文件。',
    finding: '正在查找文件…',
    findingBeside: '正在查找…',
    noMatches: '没有匹配的文件',
    mention: '引用项目文件',
    files: '文件',
    all: '全部',
    filters: '引用类型',
    sessions: '会话',
    untitled: '未命名会话',
    noSessions: '没有匹配的会话',
    noReferences: '没有匹配项',
    scope: '选中会话后，本轮可按需读取已结束的问答，不含工具输出。',
    sessionMenu: '引用会话',
    mixed: '引用会话或文件',
    moreSessions: '继续输入可缩小范围',
    mentionMembers: '提到成员或文件',
    ignored: '已忽略',
    more: '已达搜索上限，继续输入可缩小范围',
    shownFiles: (count: number) => `已显示前 ${count} 个文件，继续输入可缩小范围`,
    continueSearch: '继续查找文件',
    retrySearch: '重新查找文件',
    enterDirectory: '进入目录',
    enterHint: ' 进入',
    complete: ' 补全',
    choose: ' 选择',
  },
  {
    limit: 'Mention up to 32 files or folders per message.',
    noAccess: 'This device cannot view project files',
    grantAccess: 'Allow this device to view project files in Settings › Devices on the Mac.',
    chooseProject: 'Choose a project first to mention its files.',
    finding: 'Finding files…',
    findingBeside: 'Finding…',
    noMatches: 'No matching files',
    mention: 'Mention project files',
    files: 'Files',
    all: 'All',
    filters: 'Reference type',
    sessions: 'Conversations',
    untitled: 'Untitled conversation',
    noSessions: 'No matching conversations',
    noReferences: 'No matches',
    scope: 'Selecting a conversation allows this turn to read settled messages on demand, excluding tool outputs.',
    sessionMenu: 'Reference a conversation',
    mixed: 'Reference a conversation or file',
    moreSessions: 'Keep typing to narrow the results',
    mentionMembers: 'Mention members or files',
    ignored: 'Ignored',
    more: 'Search limit reached. Type to narrow down.',
    shownFiles: (count: number) => `Showing the first ${count} files. Type to narrow down.`,
    continueSearch: 'Find more files',
    retrySearch: 'Retry file search',
    enterDirectory: 'Open folder',
    enterHint: ' to open',
    complete: ' to complete',
    choose: ' to choose',
  },
)

export interface ConversationMentions {
  tasks: readonly TaskSummary[]
  target: ConversationTarget
  catalog?: HostCatalog | undefined
  onChoose(task: TaskSummary, start: number, end: number): void
}

type MentionFilter = 'all' | 'sessions' | 'files' | 'members'
interface MentionFilterOption {
  value: MentionFilter
  label: string
  hint?: string
}

export interface FileMentionChoice {
  enabled: boolean
  /** @ would find files, but this device's data scope does not let it list them: the menu says so. */
  hidden?: true
  sessionId?: string
  workspaceId?: string
  worktree?: Extract<WorktreeStart, { from: 'selected-head' }>
  harnessId: string
  refs: FileMention[]
  onRefs(refs: FileMention[]): void
}

/**
 * Members of the team the open session leads, listed above the files after `@`: choosing one puts its `token` in the
 * draft, where it stays text. One that cannot take work now is listed, not chosen, with `disabled` as the reason on hover.
 */
export interface MentionMembers {
  label: string
  /** A personal chat keeps its selected recipient separately from the text. */
  onChoose?(id: string): void
  owner?: string | undefined
  empty?: string
  items: ReadonlyArray<{
    id: string
    token: string
    /** What the member is called, the list's line; `title`, its task, is found by a search too. */
    name: string
    title: string
    media: ReactNode
    description?: ReactNode
    source?: ReactNode
    disabled?: string
    /** An action uses the typed search but leaves the rest of the draft in place. */
    onChoose?: () => void
  }>
}

const NO_FILES: ReturnType<typeof useMentionFileSearch>['files'] = []

/** Members a query after `@` finds: by name, task or token, case-insensitively; all of them with nothing typed. */
export function matchingMembers<T extends { name?: string; title: string; token: string }>(items: readonly T[], query: string): T[] {
  const words = query.trim().toLocaleLowerCase()
  if (!words) return [...items]
  return items.filter(
    item =>
      (item.name ?? '').toLocaleLowerCase().includes(words)
      || item.title.toLocaleLowerCase().includes(words)
      || item.token.slice(1).toLocaleLowerCase().includes(words),
  )
}

export function activeFileMention(draft: string, caret: number): { start: number; end: number; query: string } | undefined {
  const before = draft.slice(0, caret),
    match = /(?:^|\s)@([^\s@]*)$/u.exec(before)
  if (!match) return
  return { start: caret - match[1]!.length - 1, end: caret, query: match[1]! }
}
/** A personal Agent can follow Chinese prose directly. An email and punctuation after a name close the picker. */
export function activeAgentMention(draft: string, caret: number) {
  const match = /(?:^|[^a-zA-Z0-9._%+@＠-])[@＠]([^\s\p{P}]{0,80})$/u.exec(draft.slice(0, caret))
  if (!match) return undefined
  return { start: caret - match[1]!.length - 1, end: caret, query: match[1]! }
}
/** The chosen row: with a query the first file, with none nothing until an arrow key says so; none while files load. */
export function mentionActive(input: {
  count: number
  loading: boolean
  query: string
  selected?: { query: string; index: number }
  initial?: number
}): number {
  const { count, loading, query, selected } = input
  if (loading || !count) return -1
  return selected?.query === query && selected.index < count ? selected.index : query ? (input.initial ?? 0) : -1
}

/**
 * What a key does while the `@` list is open, by the slash menu's rules: Esc closes; the arrows move and wrap; Tab and
 * Enter take the chosen file; with no row chosen they keep their own meaning (`pass`), except while results for a typed
 * query are still on their way (`wait`), so Enter does not send a half-written reference.
 */
export function mentionKey(input: {
  key: string
  shift: boolean
  count: number
  loading: boolean
  query: string
  active: number
  hasNextPage?: boolean
  activeDirectory?: boolean
  atTokenEnd?: boolean
}): { do: 'close' | 'wait' | 'pass' } | { do: 'move' | 'choose' | 'drill'; index: number } {
  const { key, shift, count, loading, query, active } = input
  if (key === 'Escape') return { do: 'close' }
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    if (!count || loading) return { do: 'pass' }
    if (input.hasNextPage && key === 'ArrowDown' && active === count - 1) return { do: 'choose', index: active }
    if (input.hasNextPage && key === 'ArrowUp' && active <= 0 && count > 1) return { do: 'move', index: count - 2 }
    const step = key === 'ArrowDown' ? 1 : -1
    return { do: 'move', index: active < 0 ? (step > 0 ? 0 : count - 1) : (active + step + count) % count }
  }
  if (key === 'ArrowRight' && !shift) {
    if (input.activeDirectory && input.atTokenEnd !== false && !loading && active >= 0 && active < count)
      return { do: 'drill', index: active }
    return { do: 'pass' }
  }
  if ((key !== 'Enter' && key !== 'Tab') || shift) return { do: 'pass' }
  if (loading && query) return { do: 'wait' }
  if (active >= 0 && active < count) {
    if (key === 'Tab' && input.activeDirectory) return { do: 'drill', index: active }
    return { do: 'choose', index: active }
  }
  return { do: 'pass' }
}

/**
 * `@` in the input: project files from the Host, in the same suggestion list as the slash menu and with its keys. Tab
 * completes and Enter chooses (both put the file's marker in the draft), Esc closes, the arrows move and wrap, and with
 * nothing typed after `@` no row is selected until an arrow is pressed. Nothing answers while an input method composes.
 */
export function useFileMentions(
  draft: string,
  caret: number | null,
  onDraft: (text: string, selection?: { start: number; end: number }) => void,
  textarea: RefObject<PromptInput | null>,
  choice: FileMentionChoice | undefined,
  anchorRef: RefObject<HTMLElement | null>,
  members?: MentionMembers,
  conversations?: ConversationMentions,
) {
  const id = useId()
  const [selectionError, setSelectionError] = useState(''),
    [selected, setSelected] = useState<{ query: string; key: string }>(),
    [category, setCategory] = useState<MentionFilter>('all'),
    [dismissed, setDismissed] = useState<string>()
  // The toolbar opens only people. Typing @ combines people, conversations and project files.
  const [picker, setPicker] = useState<{
    owner: string
    at: number
    inserted?: { before: string; after: string; original: string; selection: { start: number; end: number } }
  }>()
  const sessionToken = conversations && caret !== null ? activeConversationMention(draft, caret) : undefined
  const fileToken = caret === null || sessionToken?.only ? undefined : activeFileMention(draft, caret)
  const memberToken =
    (members?.onChoose || members?.items.some(item => item.onChoose)) && caret !== null ? activeAgentMention(draft, caret) : fileToken
  const token = sessionToken ?? memberToken ?? fileToken
  const scope = choice?.sessionId ?? choice?.workspaceId
  const query = token?.query ?? ''
  const inPicker = !!memberToken && !!picker && picker.owner === members?.owner && picker.at === memberToken.start
  const available = !!token && dismissed !== draft
  const hasFiles = available && !inPicker && !!fileToken && !!choice?.enabled
  const hasSessions = available && !inPicker && !!sessionToken
  const hasMembers = available && !!memberToken && !!members?.items.length
  const filters: MentionFilterOption[] = []
  if (hasSessions) filters.push({ value: 'sessions', label: COPY.sessions, hint: '@@' })
  if (hasFiles) filters.push({ value: 'files', label: COPY.files })
  if (hasMembers && members) filters.push({ value: 'members', label: members.label })
  if (filters.length > 1) filters.unshift({ value: 'all', label: COPY.all })
  const filter = filters.some(item => item.value === category) ? category : 'all'
  const filesOpen = hasFiles && (filter === 'all' || filter === 'files')
  const sessionsOpen = hasSessions && (filter === 'all' || filter === 'sessions')
  const membersOpen = available && !!members && !!memberToken && (filter === 'all' || filter === 'members')
  const people =
    members && membersOpen
      ? matchingMembers(fileToken || members.onChoose ? members.items : members.items.filter(item => item.onChoose), query)
      : []
  const choosable = people.filter(item => !item.disabled)
  const memberSearch = !!(membersOpen && (members?.empty || filter === 'members'))
  const tasks = sessionsOpen ? conversations?.tasks : undefined
  const target = sessionsOpen ? conversations?.target : undefined
  const catalog = sessionsOpen ? conversations?.catalog : undefined
  const untitled = COPY.untitled
  const sources = useMemo(
    () => (tasks && target ? conversationSources(tasks, target, catalog?.workspaces ?? [], untitled) : []),
    [tasks, target, catalog?.workspaces, untitled],
  )
  const focusedSessions = filter === 'sessions' || !!sessionToken?.only || (!filesOpen && !hasMembers)
  const limit = focusedSessions ? 24 : 3
  const matches = useMemo(() => matchingConversations(sources, query, limit + 1), [sources, query, limit])
  const rows = matches.slice(0, limit)
  const hiddenOpen = !!(available && !inPicker && choice?.hidden && fileToken && !people.length && !rows.length && filter === 'all')
  const open = filesOpen || people.length > 0 || memberSearch || (sessionsOpen && !hiddenOpen)
  const selectFilter = (next: MentionFilter) => {
    setCategory(next)
    setSelected(undefined)
    textarea.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    setDismissed(previous => (previous === draft ? previous : undefined))
  }, [draft])
  useEffect(() => {
    setCategory('all')
  }, [token?.start, sessionToken?.only, scope, conversations?.target.id, inPicker])
  const { files, loading, error, truncated, nextCursor, emptyPages, readMore } = useMentionFileSearch(
    filesOpen && choice && scope
      ? choice.sessionId
        ? { kind: 'session', sessionId: choice.sessionId }
        : { kind: 'workspace', workspaceId: scope, harnessId: choice.harnessId }
      : undefined,
    query,
    { directories: true, worktree: choice?.worktree },
  )
  useEffect(() => {
    setSelected(undefined)
    setSelectionError('')
  }, [filesOpen, scope, choice?.sessionId, choice?.harnessId, query, filter, conversations?.target.id, token?.start])
  // A different group ahead of the files can remount the sentinel without changing the page cursor.
  const moreRow = useCallback(
    (row: HTMLSpanElement | null) => {
      if (!row || !nextCursor || loading || error || selectionError || emptyPages >= 2) return
      const observer = new IntersectionObserver(
        entries => {
          if (entries.some(entry => entry.isIntersecting)) readMore(nextCursor)
        },
        { root: row.closest('[role="listbox"]'), rootMargin: '0px 0px 64px' },
      )
      observer.observe(row)
      return () => observer.disconnect()
    },
    [nextCursor, loading, error, selectionError, emptyPages, readMore],
  )
  const listedFiles = filesOpen && scope && !selectionError ? files : NO_FILES
  const fileAction = !!(filesOpen && scope && !selectionError && (nextCursor || error))
  const firstFile = choosable.length + rows.length
  const candidateCount = firstFile + listedFiles.length
  const keys = [
    ...choosable.map(item => 'member:' + item.id),
    ...rows.map(({ task }) => 'session:' + task.id),
    ...listedFiles.map(file => (file.directory ? 'dir:' : 'file:') + file.root + ':' + file.path),
  ]
  if (fileAction) keys.push('more')
  const count = keys.length
  const selectRow = (index: number) => {
    const key = keys[index]
    if (key && (selected?.query !== query || selected.key !== key)) setSelected({ query, key })
  }
  // A file lookup in progress must never turn Enter into a grant. Explicit navigation stays attached to the same row.
  const waiting = loading && !candidateCount
  const initial = choosable.length ? 0 : listedFiles.length ? firstFile : loading || fileAction || selectionError || people.length ? -1 : 0
  const active =
    open && (candidateCount || selected?.query === query)
      ? mentionActive({
          count,
          loading: waiting,
          query,
          initial,
          ...(selected ? { selected: { query: selected.query, index: keys.indexOf(selected.key) } } : {}),
        })
      : -1
  const openPeople = () => {
    const field = textarea.current
    if (!field || !members?.owner) return
    if (inPicker && open) {
      dismiss()
      field.focus({ preventScroll: true })
      return
    }
    const start = field.selectionStart
    const end = field.selectionEnd
    const existing = start === end && start === caret ? activeAgentMention(draft, start) : undefined
    setSelected(undefined)
    setDismissed(undefined)
    if (existing) {
      setPicker({ owner: members.owner, at: existing.start })
    } else {
      // The editor excludes quoted text, chips and selections from inline completion. Keep its search outside that content.
      const separateLine = caret === null && draft.length > 0
      const before = separateLine ? '' : draft.slice(0, start)
      const marker = before && !/\s$/u.test(before) ? ' @' : '@'
      const after = separateLine ? '\n' + draft : draft.slice(start)
      const next = before + marker + after
      const to = before.length + marker.length
      setPicker({ owner: members.owner, at: to - 1, inserted: { before, after, original: draft, selection: { start, end } } })
      onDraft(next, { start: to, end: to })
    }
    requestAnimationFrame(() => field.focus({ preventScroll: true }))
  }
  // A toolbar search is temporary. Leave the prose and selection it was opened over intact.
  const inserted =
    inPicker && picker.inserted && draft.startsWith(picker.inserted.before) && draft.slice(memberToken.end) === picker.inserted.after
      ? picker.inserted
      : undefined
  const restoreSearch = () => {
    if (!inserted) return
    onDraft(inserted.original, inserted.selection)
  }
  const dismiss = () => {
    restoreSearch()
    setPicker(undefined)
    setDismissed(draft)
  }
  const chooseMember = (item: MentionMembers['items'][number]) => {
    if (!token || item.disabled) return
    setPicker(undefined)
    members?.onChoose?.(item.id)
    if (inserted) restoreSearch()
    else {
      const marker = members?.onChoose || item.onChoose ? '' : `${item.token} `
      const next = `${draft.slice(0, token.start)}${marker}${draft.slice(token.end)}`
      const caret = token.start + marker.length
      onDraft(next, { start: caret, end: caret })
    }
    setDismissed(undefined)
    if (item.onChoose) item.onChoose()
    else requestAnimationFrame(() => textarea.current?.focus())
  }
  const chooseEntry = (index: number) => {
    if (index < choosable.length) chooseMember(choosable[index]!)
    else if (index < firstFile && token && conversations) {
      setDismissed(draft)
      conversations.onChoose(rows[index - choosable.length]!.task, token.start, token.end)
    } else if (fileAction && index === candidateCount) readMore(nextCursor)
    else {
      const file = listedFiles[index - firstFile]
      if (file) choose(file)
    }
  }
  const severalRoots = new Set(files.map(file => file.root)).size > 1
  const activeFile = active >= firstFile && active < candidateCount ? listedFiles[active - firstFile] : undefined
  const activeDirectory = activeFile?.directory === true
  const atTokenEnd = !token || token.end >= draft.length || /\s/u.test(draft[token.end]!)
  const drill = (file: FileMention) => {
    if (!token) return
    const colon = query.indexOf(':')
    const rootScoped = severalRoots || (colon > 0 && query.slice(0, colon).toLowerCase() === file.root.toLowerCase())
    const completed = rootScoped ? `@${file.root}:${file.path}/` : `@${file.path}/`
    const nextCaret = token.start + completed.length
    onDraft(`${draft.slice(0, token.start)}${completed}${draft.slice(token.end)}`, { start: nextCaret, end: nextCaret })
    setDismissed(undefined)
    requestAnimationFrame(() => textarea.current?.focus({ preventScroll: true }))
  }
  const drillEntry = (index: number) => {
    const file = index >= firstFile && index < candidateCount ? listedFiles[index - firstFile] : undefined
    if (file?.directory) drill(file)
  }
  const choose = (file: FileMention) => {
    if (!choice || !token) return
    const exists = choice.refs.some(ref => ref.root === file.root && ref.path === file.path)
    if (!exists && choice.refs.length >= 32) {
      setSelectionError(COPY.limit)
      return
    }
    const marker = `${mentionMarker(file)} `
    const caret = token.start + marker.length
    const entry: FileMention = file.directory ? { root: file.root, path: file.path, directory: true } : { root: file.root, path: file.path }
    // The reference first, so the marker is a chip as soon as it is in the text.
    choice.onRefs([...choice.refs.filter(ref => ref.root !== file.root || ref.path !== file.path), entry])
    onDraft(`${draft.slice(0, token.start)}${marker}${draft.slice(token.end)}`, { start: caret, end: caret })
    setDismissed(undefined)
    requestAnimationFrame(() => textarea.current?.focus())
  }
  const keydown = (event: KeyboardEvent) => {
    if (open && suggestionFilterKey(event, filters, selectFilter)) return true
    if ((!open && !hiddenOpen) || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return false
    // A device that cannot list files only has the note to close.
    const action = open
      ? mentionKey({
          key: event.key,
          shift: event.shiftKey,
          count,
          loading: waiting,
          query,
          active,
          hasNextPage: fileAction && !!nextCursor,
          activeDirectory,
          atTokenEnd,
        })
      : event.key === 'Escape'
        ? ({ do: 'close' } as const)
        : ({ do: 'pass' } as const)
    if (action.do === 'pass') {
      const pending = sessionsOpen && query && loading && event.key === 'Tab'
      const unfinished = (inPicker || (sessionsOpen && (query || sessionToken?.only))) && event.key === 'Enter'
      if ((pending || unfinished) && !event.shiftKey) {
        event.preventDefault()
        return true
      }
      if (inPicker && event.key === 'Tab') dismiss()
      return false
    }
    event.preventDefault()
    event.stopPropagation()
    if (action.do === 'close') dismiss()
    else if (action.do === 'move') selectRow(action.index)
    else if (action.do === 'drill') drillEntry(action.index)
    else if (action.do === 'choose') chooseEntry(action.index)
    return true
  }
  const optionId = (index: number) => `${id}-${index}`
  const shown = open || hiddenOpen
  const limitMessage = files.length >= MAX_LISTED_FILES ? COPY.shownFiles(files.length) : COPY.more
  const fileStatus = hiddenOpen ? (
    <Hint label={COPY.noAccess}>{COPY.grantAccess}</Hint>
  ) : !scope ? (
    COPY.chooseProject
  ) : selectionError || error ? (
    <span data-tone="error">{selectionError || error}</span>
  ) : loading ? (
    <span className="mention-finding">
      <Spinner size={12} />
      {people.length ? COPY.findingBeside : COPY.finding}
    </span>
  ) : truncated ? (
    limitMessage
  ) : (
    COPY.noMatches
  )
  const memberOnly = memberSearch && !filesOpen && !sessionsOpen
  const sessionOnly = sessionsOpen && !filesOpen && !membersOpen && !hiddenOpen
  const label = memberOnly
    ? members!.label
    : people.length
      ? COPY.mentionMembers
      : sessionOnly
        ? COPY.sessionMenu
        : rows.length
          ? COPY.mixed
          : COPY.mention
  const hostTime = useHostNow()
  const now = rows.length ? new Date(hostTime) : undefined
  const drillInto = useStableCallback(drill)
  // Moving the highlight keeps every row that does not change.
  const fileItems = useMemo(
    () =>
      listedFiles.map((file, fileIndex) => {
        const index = firstFile + fileIndex
        const folder = file.path.slice(0, Math.max(0, file.path.length - file.name.length - 1))
        const source = [file.ignored ? COPY.ignored : '', severalRoots ? file.root : ''].filter(Boolean).join(' · ')
        return {
          id: optionId(index),
          media: <FileTypeIcon path={file.path} directory={file.directory} size={16} mention />,
          label: <VisibleText text={file.directory ? `${file.name}/` : file.name} />,
          description: folder ? <VisibleText text={folder} /> : '',
          ...(source ? { source: <VisibleText text={source} /> } : {}),
          ...(file.directory
            ? {
                action: {
                  label: COPY.enterDirectory,
                  icon: <Icon icon={ChevronRightGlyph} size={14} />,
                  onAction: () => drillInto(file),
                },
              }
            : {}),
        }
      }),
    [listedFiles, firstFile, severalRoots, id, drillInto, currentLocale()],
  )
  const suggestions = (
    <Suggest
      frosted={!hiddenOpen}
      id={id}
      label={label}
      header={
        <>
          <SuggestionFilters label={COPY.filters} options={filters} value={filter} onChange={selectFilter} />
          {!!rows.length && <div className="mention-session-scope">{COPY.scope}</div>}
        </>
      }
      listKey={filter + ':' + query}
      open={shown}
      anchorRef={anchorRef}
      activeId={active >= 0 ? optionId(active) : undefined}
      onActiveChange={option => selectRow(Number(option.slice(id.length + 1)))}
      onChoose={option => {
        const index = Number(option.slice(id.length + 1))
        if (Number.isInteger(index)) chooseEntry(index)
      }}
      onDismiss={dismiss}
      groups={[
        ...(people.length && members
          ? [
              {
                id: 'members',
                label: members.label,
                items: people.map(item => {
                  const at = choosable.indexOf(item)
                  return {
                    id: at >= 0 ? optionId(at) : `${id}-off-${item.id}`,
                    media: item.media,
                    label: (
                      <Tooltip content={item.disabled}>
                        <span className="mention-member" tabIndex={item.disabled ? -1 : undefined}>
                          <VisibleText text={item.name} />
                        </span>
                      </Tooltip>
                    ),
                    ...(item.description ? { description: item.description } : {}),
                    ...(item.source ? { source: item.source } : {}),
                    ...(item.disabled ? { disabled: true } : {}),
                  }
                }),
              },
            ]
          : []),
        ...(rows.length
          ? [
              {
                id: 'sessions',
                label: COPY.sessions,
                items: rows.map(({ task, project }, index) => {
                  const harness = runningHarness(catalog, task)
                  const detail = [project, harness ? harnessName(harness) : task.harnessId].filter(Boolean).join(' · ')
                  return {
                    id: optionId(choosable.length + index),
                    media: <MessageGlyph size={16} aria-hidden="true" />,
                    label: (
                      <span className="mention-session">
                        <VisibleText text={task.title || COPY.untitled} />
                      </span>
                    ),
                    description: <VisibleText text={detail} />,
                    source: <time dateTime={task.updatedAt}>{conversationDate(task.updatedAt, now!)}</time>,
                  }
                }),
              },
            ]
          : []),
        ...(focusedSessions && matches.length > limit ? [{ id: 'session-limit', items: [], empty: COPY.moreSessions }] : []),
        {
          id: 'files',
          ...(people.length || rows.length ? { label: COPY.files } : {}),
          // Beside the members, a search under way or one that failed is said under 文件; no match shows no files.
          ...((people.length || rows.length) && filesOpen && scope && !fileAction && (selectionError || loading)
            ? { empty: fileStatus }
            : {}),
          items: fileItems,
        },
        ...(fileAction
          ? [
              {
                id: 'more',
                items: [
                  {
                    id: optionId(candidateCount),
                    label: <span ref={moreRow}>{loading ? COPY.finding : error ? COPY.retrySearch : COPY.continueSearch}</span>,
                    ...(error ? { description: <span data-tone="error">{error}</span> } : {}),
                  },
                ],
              },
            ]
          : listedFiles.length && truncated
            ? [{ id: 'more', items: [], empty: <span role="status">{limitMessage}</span> }]
            : []),
      ]}
      empty={
        hiddenOpen || (filesOpen && (loading || error || selectionError || !sessionsOpen || !scope))
          ? fileStatus
          : memberOnly
            ? (members?.empty ?? COPY.noReferences)
            : sessionOnly
              ? COPY.noSessions
              : COPY.noReferences
      }
      footer={
        hiddenOpen ? undefined : (
          <>
            <span>
              <Kbd>↑↓</Kbd>
            </span>
            <span>
              <Kbd>Tab</Kbd>
              {activeDirectory && atTokenEnd && (
                <>
                  {' / '}
                  <Kbd>→</Kbd>
                </>
              )}
              {activeDirectory ? COPY.enterHint : COPY.complete}
            </span>
            <span>
              <Kbd>⏎</Kbd>
              {COPY.choose}
            </span>
            <Kbd>Esc</Kbd>
          </>
        )
      }
    />
  )
  const menu = memberSearch ? <div className="composer-peer-suggestions">{suggestions}</div> : suggestions
  return {
    menu,
    keydown,
    openPeople,
    pickingPerson: inPicker && open,
    open,
    listId: id,
    activeId: active >= 0 ? optionId(active) : undefined,
  }
}
