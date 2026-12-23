import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Link2, MessageSquareQuote, TextSearch } from 'lucide-react'
import {
  isFileDirectoryListing,
  type FileChange,
  type FileContext,
  type FileDirectoryListing,
  type FileMention,
} from '@latch-code/protocol'
import {
  Button,
  Icon,
  IconButton,
  InlineNotice,
  Kbd,
  keyGlyphs,
  Loading,
  Menu,
  Tooltip,
  useCopy,
  type MenuItem,
  CodeGlyph,
  CopyGlyph,
  MoreGlyph,
  ExternalGlyph,
  EyeGlyph,
  FolderGlyph,
  FolderOpenGlyph,
  RefreshGlyph,
  SearchGlyph,
} from '@latch-code/ui'
import { errorMessage, MessageError, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { fileTreeCache } from '../core/sessionCache.ts'
import { fileRefusalText } from '../core/securityCopy.ts'
import { currentShell, revealLabel, shellFiles } from '../core/shell.ts'
import { referenceIcon } from '../fileReference.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { editorLabel, openInEditor, useEditors } from '../components/OpenInEditor.tsx'
import { FileOpenContext, fileContextBody, fileContextKey, fileRoute, targetIn } from './fileContext.ts'
import {
  readTreeFile,
  soleFolder,
  treeChanges,
  treeFullPath,
  treeKey as branchKey,
  treeLocation,
  TREE_BRANCH_LIMIT as CACHE_LIMIT,
  type FileTreeView,
} from './treeFiles.ts'
import { rowOf } from '../components/overlays.tsx'
import { ContentSearch } from './ContentSearch.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    showMore: (name: string) => `显示更多 · ${name}`,
    manyFolders: '展开的目录较多。收起暂时不用的目录，或搜索文件名。',
    closeFolders: '收起一些目录后重试。',
    invalidFolder: '文件夹响应无效，请重试。',
    invalidFiles: '项目文件响应无效。',
    missingFolder: '找不到这个文件所属的冻结文件夹，请重新同步会话。',
    cannotOpen: '当前桌面端无法这样打开这个文件。',
    busy: '上一个文件操作还没有完成，请稍后重试。',
    currentAction: '请等待当前文件操作完成。',
    copyPath: '复制路径',
    quote: '引用到对话',
    copyRelative: '复制相对路径',
    defaultApp: '用默认应用打开',
    quickLook: '快速查看',
    files: '项目文件',
    search: '搜索文件',
    searchContents: '搜索内容',
    options: '文件显示选项',
    hidden: '显示隐藏项',
    hiddenInfo: '也列出点开头的文件和生成目录',
    refresh: '刷新文件树',
    loading: '正在读取项目文件…',
    updating: '正在更新已展开的文件夹',
    checking: '正在核对文件',
    retry: '重试',
    folder: '项目文件夹',
    changedInfo: '本轮运行期间有变化，也可能包含其他程序的改动。',
    changed: '本轮运行期间有变化',
    symlink: '符号链接',
    actions: (value1: string | number) => `${value1} 文件操作`,
    reading: (value1: string | number) => `正在读取 ${value1}…`,
    empty: '空文件夹',
    partial: '此目录只显示部分内容，可搜索文件名缩小范围。',
    noFolders: '这个项目没有可用的文件夹。',
    limit: '先显示 1,000 行。收起一些目录，或搜索文件名。',
    copied: '已复制路径',
    cannotCopy: '复制不可用',
  },
  {
    showMore: (name: string) => `Show more · ${name}`,
    manyFolders: 'Too many folders open. Collapse some, or search by file name.',
    closeFolders: 'Collapse some folders and try again.',
    invalidFolder: 'Invalid folder response. Try again.',
    invalidFiles: 'Invalid project files response.',
    missingFolder: 'Can’t find this file’s frozen folder. Sync the session again.',
    cannotOpen: 'This desktop app can’t open the file this way.',
    busy: 'The last file action hasn’t finished. Try again shortly.',
    currentAction: 'Wait for the current file action to finish.',
    copyPath: 'Copy path',
    quote: 'Quote in chat',
    copyRelative: 'Copy relative path',
    defaultApp: 'Open in default app',
    quickLook: 'Quick Look',
    files: 'Project files',
    search: 'Search files',
    searchContents: 'Search contents',
    options: 'File view options',
    hidden: 'Show hidden items',
    hiddenInfo: 'Also list dotfiles and generated folders',
    refresh: 'Refresh file tree',
    loading: 'Reading project files…',
    updating: 'Updating open folders',
    checking: 'Checking file',
    retry: 'Retry',
    folder: 'Project folder',
    changedInfo: 'Changed during this run, possibly by other programs too.',
    changed: 'Changed during this run',
    symlink: 'Symlink',
    actions: (value1: string | number) => `File actions for ${value1}`,
    reading: (value1: string | number) => `Reading ${value1}…`,
    empty: 'Empty folder',
    partial: 'Only part of this folder is shown. Search by file name to narrow it down.',
    noFolders: 'This project has no available folders.',
    limit: 'Showing the first 1,000 rows. Collapse some folders or search by file name.',
    copied: 'Path copied',
    cannotCopy: 'Can’t copy',
  },
)

type Branch = { listing?: FileDirectoryListing; loading?: boolean; error?: string; shown: number }
type TreeRow = {
  key: string
  parent?: string
  root: string
  path: string
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
  depth: number
  /** The folders this row stands for when single children read as one row, outermost first. */
  chain?: string[]
}
const PAGE_SIZE = 100

/** Lazily reads one directory. Collapsed branches never issue recursive requests. */
export const FileTree = memo(function FileTree({
  context,
  onSearch,
  contentSearch = false,
  onMention,
  local = false,
  folders,
  cwd,
  fileChanges = [],
  revision,
  initialView,
  onViewChange,
  rootReveal,
}: {
  context: FileContext
  /** Opens ⌘P; absent on a device that cannot search. */
  onSearch?(): void
  /** 搜索内容 (⇧⌘F while the panel has focus): only where the Host offers it and this device may search. */
  contentSearch?: boolean
  /** The folder itself, through the desktop shell's folder bridge; absent elsewhere. */
  /** The action for a root that can be shown in the file manager as the folder this tree is listing. */
  rootReveal?(rootId: string): (() => void) | undefined
  onMention?(mention: FileMention): void
  local?: boolean
  folders?: readonly { id: string; path: string }[]
  cwd?: string
  fileChanges?: readonly FileChange[]
  /** Changes only when a Host-observed file set or run generation changes, never for each streamed text chunk. */
  revision?: string | number
  initialView?: FileTreeView
  onViewChange?(view: FileTreeView): void
}) {
  const api = useApi()
  const open = useContext(FileOpenContext)
  const copy = useCopy()
  const editors = useEditors()
  const contextKey = fileContextKey(context)
  const [showHidden, setShowHidden] = useState(initialView?.showHidden ?? false)
  // A session's id is unique across computers and the cache forgets by it; a project's is not.
  const treeCacheKey = `${context.kind === 'session' ? '' : api.scope}${contextKey}\0${showHidden ? '1' : '0'}`
  const initialCachedTree = fileTreeCache.get(treeCacheKey)
  const [roots, setRoots] = useState<FileDirectoryListing['roots']>(() => initialCachedTree?.roots ?? [])
  const [branches, setBranches] = useState<Record<string, Branch>>(() => initialCachedTree?.branches ?? {})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    if (initialView?.expanded?.length) return new Set(initialView.expanded)
    const first = initialCachedTree?.roots[0]
    return first ? new Set([branchKey(first.id, '')]) : new Set()
  })
  const [selected, setSelected] = useState<string | undefined>(initialView?.selected)
  const reveal = useRef(initialView?.reveal && initialView.selected ? treeLocation(initialView.selected) : undefined)
  /** 搜索内容 stands in for the tree while open; the tree keeps what it had expanded. `count` refocuses the field. */
  const [contentOpen, setContentOpen] = useState<{ count: number } | null>(null)
  const changedView = useRef(onViewChange)
  changedView.current = onViewChange
  useEffect(() => {
    changedView.current?.({ expanded: [...expanded].slice(0, CACHE_LIMIT), selected, showHidden })
  }, [expanded, selected, showHidden])
  const [loading, setLoading] = useState(() => initialCachedTree === undefined),
    [refreshing, setRefreshing] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [generation, setGeneration] = useState(0)
  const tree = useRef<HTMLDivElement>(null)
  const controllers = useRef(new Map<string, AbortController>())
  const readTail = useRef(Promise.resolve())
  const loadedBranches = useRef(
    new Set<string>(initialCachedTree ? Object.entries(initialCachedTree.branches).flatMap(([k, b]) => (b.listing ? [k] : [])) : []),
  )
  const openBranches = useRef(expanded)
  openBranches.current = expanded
  const contextRef = useRef(context)
  contextRef.current = context
  const lastContext = useRef<{ api: HostApi; key: string; showHidden: boolean } | undefined>(undefined)
  const nativeLocal = useRef(local)
  nativeLocal.current = local
  const action = useRef<AbortController | undefined>(undefined)
  const [acting, setActing] = useState(false)
  const changes = treeChanges(fileChanges)
  useEffect(
    () => () => {
      action.current?.abort()
      action.current = undefined
      setActing(false)
    },
    [api, contextKey, local],
  )
  const load = useCallback(
    async (root: string, path: string) => {
      const key = branchKey(root, path)
      if (controllers.current.has(key)) return
      if (
        !loadedBranches.current.has(key)
        && [...loadedBranches.current].filter(id => openBranches.current.has(id)).length >= CACHE_LIMIT
      ) {
        setNotice(COPY.manyFolders)
        return
      }
      const controller = new AbortController()
      controllers.current.set(key, controller)
      setBranches(previous => {
        const existing = previous[key]
        // Revalidating an already-listed branch stays silent in place instead of inserting a loading row above its children.
        if (existing?.listing && !existing.error && !existing.loading && Object.keys(previous).length < CACHE_LIMIT) return previous
        const next = { ...previous }
        for (const cached of Object.keys(next)) {
          if (Object.keys(next).length < CACHE_LIMIT) break
          if (!openBranches.current.has(cached) && !controllers.current.has(cached)) {
            delete next[cached]
            loadedBranches.current.delete(cached)
          }
        }
        next[key] = { ...next[key], loading: !next[key]?.listing, error: '', shown: next[key]?.shown ?? PAGE_SIZE }
        return next
      })
      const preceding = readTail.current
      let release!: () => void
      readTail.current = new Promise<void>(resolve => {
        release = resolve
      })
      try {
        await preceding
        if (controller.signal.aborted) return
        if (
          !loadedBranches.current.has(key)
          && [...loadedBranches.current].filter(id => openBranches.current.has(id)).length >= CACHE_LIMIT
        ) {
          setNotice(COPY.manyFolders)
          setBranches(previous => ({ ...previous, [key]: { shown: PAGE_SIZE, error: COPY.closeFolders } }))
          return
        }
        const params = new URLSearchParams({
          ...fileContextBody(contextRef.current),
          rootId: root,
          dir: path,
          showHidden: String(showHidden),
        })
        const result = await api<unknown>(`${fileRoute(contextRef.current, 'list')}?${params}`, { signal: controller.signal })
        if (
          !isFileDirectoryListing(result)
          || fileContextKey(result.context) !== contextKey
          || result.rootId !== root
          || result.dir !== path
        )
          throw new MessageError(COPY.invalidFolder)
        if (!controller.signal.aborted) {
          loadedBranches.current.add(key)
          const target = reveal.current
          const prefix = path ? `${path}/` : ''
          const child = target?.root === root && target.path.startsWith(prefix) ? target.path.slice(prefix.length).split('/')[0] : undefined
          const index = child ? result.entries.findIndex(entry => entry.name === child) : -1
          if (child && index < 0 && !result.truncated && !showHidden) setShowHidden(true)
          setBranches(previous => ({
            ...previous,
            [key]: { listing: result, shown: Math.max(previous[key]?.shown ?? PAGE_SIZE, index + 1) },
          }))
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setBranches(previous => ({
            ...previous,
            [key]: { loading: false, error: errorMessage(cause), shown: PAGE_SIZE },
          }))
      } finally {
        release()
        if (controllers.current.get(key) === controller) controllers.current.delete(key)
      }
    },
    [api, contextKey, showHidden],
  )
  useEffect(() => {
    if (!roots.length) return
    const cleanBranches: Record<string, Branch> = {}
    for (const [key, branch] of Object.entries(branches)) {
      if (branch.listing) cleanBranches[key] = { listing: branch.listing, shown: branch.shown }
    }
    if (Object.keys(cleanBranches).length > 0) fileTreeCache.set(treeCacheKey, { roots, branches: cleanBranches })
  }, [treeCacheKey, roots, branches])
  useEffect(() => {
    const controller = new AbortController()
    const priorExpanded = [...openBranches.current]
    const reset =
      lastContext.current?.api !== api || lastContext.current.key !== contextKey || lastContext.current.showHidden !== showHidden
    lastContext.current = { api, key: contextKey, showHidden }
    const warm = reset ? fileTreeCache.get(treeCacheKey) : undefined
    if (reset && !warm) setLoading(true)
    else {
      setLoading(false)
      setRefreshing(true)
    }
    setError('')
    setNotice('')
    if (reset) {
      if (warm) {
        setRoots(warm.roots)
        setBranches(warm.branches)
        loadedBranches.current = new Set(Object.entries(warm.branches).flatMap(([k, b]) => (b.listing ? [k] : [])))
      } else {
        setRoots([])
        setBranches({})
        loadedBranches.current.clear()
      }
    }
    const params = new URLSearchParams(fileContextBody(contextRef.current))
    void api<unknown>(`${fileRoute(contextRef.current, 'list')}?${params}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return
        if (!isFileDirectoryListing(result) || fileContextKey(result.context) !== contextKey) throw new MessageError(COPY.invalidFiles)
        setRoots(result.roots)
        const first = result.roots[0]
        if (first) {
          const available = new Set(result.roots.map(root => root.id))
          const preferred = reset && !warm ? priorExpanded : [...openBranches.current]
          const opened = (preferred.length ? preferred : [branchKey(first.id, '')]).flatMap(key => {
            const location = treeLocation(key)
            return location && available.has(location.root) ? [location] : []
          })
          if (!opened.length) opened.push({ root: first.id, path: '' })
          setExpanded(new Set(opened.map(location => branchKey(location.root, location.path))))
          setBranches(previous => {
            const entries = Object.entries(previous)
            const kept = entries.filter(([key]) => {
              const location = treeLocation(key)
              return location && available.has(location.root)
            })
            return kept.length === entries.length ? previous : Object.fromEntries(kept)
          })
          for (const location of opened) void load(location.root, location.path)
        }
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          fileTreeCache.delete(treeCacheKey)
          setRoots([])
          setBranches({})
          loadedBranches.current.clear()
          setError(errorMessage(cause))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false)
          setRefreshing(false)
        }
      })
    return () => {
      controller.abort()
      for (const request of controllers.current.values()) request.abort()
      controllers.current.clear()
    }
  }, [api, contextKey, treeCacheKey, generation, showHidden, revision])
  // A folder whose only entry is a folder reads as one row, so opening one opens the rest of the run.
  useEffect(() => {
    for (const key of expanded) {
      const location = treeLocation(key)
      const only = soleFolder(branches[key]?.listing)
      if (!location || !only || location.path === '') continue
      const child = branchKey(location.root, `${location.path}/${only}`)
      if (expanded.has(child)) continue
      setExpanded(previous => new Set(previous).add(child))
      if (!branches[child]?.listing) void load(location.root, `${location.path}/${only}`)
    }
  }, [branches, expanded, load])
  const fileAction = async (row: TreeRow, kind: 'copy' | 'reveal' | 'open' | 'quickLook' | 'editor') => {
    if (action.current || !local) return
    const controller = new AbortController()
    action.current = controller
    setActing(true)
    setNotice('')
    try {
      const file = await readTreeFile(api, context, { root: row.root, path: row.path }, controller.signal)
      if (!nativeLocal.current || fileContextKey(contextRef.current) !== contextKey) return
      if (kind === 'copy') {
        const path = treeFullPath(file, folders, cwd)
        if (!path) throw new MessageError(COPY.missingFolder)
        await copy.copy(path)
      } else {
        const shell = shellFiles(api)
        const allowed =
          kind === 'reveal'
            ? file.actions.reveal
            : kind === 'open'
              ? file.actions.open
              : kind === 'editor'
                ? file.actions.editor === true
                : file.actions.quicklook
        if (!shell || shell.protocolVersion !== 2 || !allowed) throw new MessageError(COPY.cannotOpen)
        const owner = context.kind === 'session' ? context.sessionId : { workspaceId: context.workspaceId, harnessId: context.harnessId }
        const result =
          kind === 'editor' ? await openInEditor(api, owner, { handle: file.handle }) : await shell[kind](owner, { handle: file.handle })
        if (result.status === 'canceled') return
        if (result.status === 'busy') throw new MessageError(COPY.busy)
        if (result.status === 'refused' || result.status === 'failed') throw new MessageError(fileRefusalText(result.code))
      }
    } catch (cause) {
      if (!controller.signal.aborted) setNotice(errorMessage(cause))
    } finally {
      if (action.current === controller) {
        action.current = undefined
        setActing(false)
      }
    }
  }
  const { rows, clipped, byKey } = useMemo(() => {
    const nextRows: TreeRow[] = []
    let nextClipped = false
    const append = (first: TreeRow) => {
      if (nextRows.length >= 1000) {
        nextClipped = true
        return
      }
      let row = first
      if (row.kind === 'directory' && row.depth > 0)
        for (
          let only = soleFolder(branches[row.key]?.listing);
          only && expanded.has(row.key);
          only = soleFolder(branches[row.key]?.listing)
        ) {
          const path = `${row.path}/${only}`
          row = {
            ...row,
            key: branchKey(row.root, path),
            path,
            name: `${row.name}/${only}`,
            chain: [...(row.chain ?? [row.key]), branchKey(row.root, path)],
          }
        }
      nextRows.push(row)
      if (!expanded.has(row.key) || row.depth >= 32) return
      const branch = branches[row.key]
      for (const entry of branch?.listing?.entries.slice(0, branch.shown) ?? []) {
        const path = row.path ? `${row.path}/${entry.name}` : entry.name
        append({
          key: branchKey(row.root, path),
          parent: row.key,
          root: row.root,
          path,
          name: entry.name,
          kind: entry.kind,
          depth: row.depth + 1,
        })
      }
    }
    for (const root of roots) append({ key: branchKey(root.id, ''), root: root.id, path: '', name: root.name, kind: 'directory', depth: 0 })
    return { rows: nextRows, clipped: nextClipped, byKey: new Map(nextRows.map(row => [row.key, row])) }
  }, [roots, branches, expanded])
  // The selection can name a folder a merged row has since absorbed.
  const current = rows.find(row => row.key === selected || (selected !== undefined && row.chain?.includes(selected)))?.key
  useEffect(() => {
    if (loading || !current || !reveal.current || selected !== branchKey(reveal.current.root, reveal.current.path)) return
    tree.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
    reveal.current = undefined
  }, [current, selected, loading])
  const focusRow = (key: string) => {
    setSelected(key)
    requestAnimationFrame(() =>
      Array.from(tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])
        .find(item => item.dataset.treeKey === key)
        ?.focus(),
    )
  }
  const toggle = (row: TreeRow, value = !expanded.has(row.key)) => {
    if (row.kind !== 'directory') return
    if (!value) setNotice('')
    // A run closes into its first folder, so the row's place in the tab order has to follow it there.
    if (!value && row.chain?.[0]) setSelected(row.chain[0])
    setExpanded(previous => {
      const next = new Set(previous)
      if (value) next.add(row.key)
      else for (const key of row.chain ?? [row.key]) next.delete(key)
      return next
    })
    if (value && !branches[row.key]?.listing) void load(row.root, row.path)
  }
  const activate = (row: TreeRow) => {
    setSelected(row.key)
    if (row.kind === 'directory') toggle(row)
    else if (row.kind === 'file') open?.(targetIn(context, row.path, row.root))
  }
  const keydown = (event: KeyboardEvent<HTMLDivElement>, row: TreeRow) => {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return
    const index = rows.findIndex(item => item.key === row.key)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      focusRow(rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]!.key)
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      focusRow(rows[event.key === 'Home' ? 0 : rows.length - 1]!.key)
    } else if (event.key === 'ArrowRight' && row.kind === 'directory') {
      event.preventDefault()
      if (!expanded.has(row.key)) toggle(row, true)
      else if (rows[index + 1]?.parent === row.key) focusRow(rows[index + 1]!.key)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (expanded.has(row.key)) toggle(row, false)
      else if (row.parent) focusRow(row.parent)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activate(row)
    }
  }
  const busy = acting ? { disabledReason: COPY.currentAction } : {}
  const rootItems = (row: TreeRow): MenuItem[] => {
    const path = folders?.length ? folders.find(folder => folder.id === row.root)?.path : cwd
    const reveal = rootReveal?.(row.root)
    return [
      ...(path
        ? [
            {
              id: 'copy',
              label: COPY.copyPath,
              icon: CopyGlyph,
              onSelect: () => {
                void copy.copy(path)
              },
            },
          ]
        : []),
      ...(reveal ? [{ id: 'reveal', label: revealLabel(currentShell()?.platform), icon: FolderOpenGlyph, onSelect: reveal }] : []),
    ]
  }
  const editorText = editorLabel(editors)
  const fileItems = (row: TreeRow): MenuItem[] => {
    const full = local ? treeFullPath({ root: row.root, path: row.path }, folders, cwd) : undefined
    const native = local && shellFiles(api)?.protocolVersion === 2
    return [
      ...(onMention
        ? [
            {
              id: 'quote',
              label: COPY.quote,
              icon: MessageSquareQuote,
              onSelect: () => {
                onMention({ root: row.root, path: row.path })
              },
            },
          ]
        : []),
      full
        ? { id: 'copy', label: COPY.copyPath, icon: CopyGlyph, ...busy, onSelect: () => void fileAction(row, 'copy') }
        : {
            id: 'copy',
            label: COPY.copyPath,
            icon: CopyGlyph,
            onSelect: () => {
              void copy.copy(row.path)
            },
          },
      ...(full
        ? [
            {
              id: 'copy-relative',
              label: COPY.copyRelative,
              icon: CopyGlyph,
              onSelect: () => {
                void copy.copy(row.path)
              },
            },
          ]
        : []),
      ...(native
        ? [
            {
              id: 'reveal',
              label: revealLabel(currentShell()?.platform),
              icon: FolderOpenGlyph,
              ...busy,
              onSelect: () => void fileAction(row, 'reveal'),
            },
            { id: 'open', label: COPY.defaultApp, icon: ExternalGlyph, ...busy, onSelect: () => void fileAction(row, 'open') },
            { id: 'quicklook', label: COPY.quickLook, icon: EyeGlyph, ...busy, onSelect: () => void fileAction(row, 'quickLook') },
            ...(editorText
              ? [{ id: 'editor', label: editorText, icon: CodeGlyph, ...busy, onSelect: () => void fileAction(row, 'editor') }]
              : []),
          ]
        : []),
    ]
  }
  const openContent = () => {
    setContentOpen(previous => ({ count: (previous?.count ?? 0) + 1 }))
  }
  const panelKeys = (event: KeyboardEvent<HTMLElement>) => {
    if (!contentSearch || event.code !== 'KeyF' || !event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    event.stopPropagation()
    openContent()
  }
  if (contentSearch && contentOpen)
    return (
      <section className="file-tree" aria-label={COPY.files} onKeyDown={panelKeys}>
        <ContentSearch
          key={contextKey}
          context={context}
          focus={contentOpen.count}
          onClose={() => {
            setContentOpen(null)
            requestAnimationFrame(() => tree.current?.querySelector<HTMLElement>('[tabindex="0"], [role="treeitem"]')?.focus())
          }}
        />
      </section>
    )
  return (
    <section className="file-tree" aria-label={COPY.files} onKeyDown={panelKeys}>
      <header className="file-tree-head">
        {onSearch ? (
          <button type="button" className="file-tree-search" aria-label={COPY.search} onClick={onSearch}>
            <Icon icon={SearchGlyph} size={14} />
            <span>{COPY.search}</span>
            <Kbd keys="mod+p" />
          </button>
        ) : (
          <span className="file-tree-search-gap" />
        )}
        {contentSearch && (
          <IconButton size="xs" label={COPY.searchContents} icon={TextSearch} shortcut={keyGlyphs('shift+mod+f')} onClick={openContent} />
        )}
        <Menu
          label={COPY.options}
          align="end"
          trigger={props => <IconButton {...props} size="xs" label={COPY.options} icon={MoreGlyph} />}
          sections={[
            {
              id: 'view',
              items: [
                {
                  id: 'hidden',
                  label: COPY.hidden,
                  description: COPY.hiddenInfo,
                  checked: showHidden,
                  onSelect: () => setShowHidden(value => !value),
                },
                { id: 'refresh', label: COPY.refresh, icon: RefreshGlyph, onSelect: () => setGeneration(value => value + 1) },
              ],
            },
          ]}
        />
      </header>
      {notice && <InlineNotice>{notice}</InlineNotice>}
      {loading && <Loading label={COPY.loading} />}
      <span className="sr-only" role="status">
        {refreshing ? COPY.updating : acting ? COPY.checking : ''}
      </span>
      {error && (
        <InlineNotice
          tone="error"
          action={
            <Button size="xs" onClick={() => setGeneration(value => value + 1)}>
              {COPY.retry}
            </Button>
          }>
          {error}
        </InlineNotice>
      )}
      {!loading && !error && (
        <div ref={tree} className="file-tree-items" role="tree" aria-label={COPY.folder}>
          {rows.map((row, index) => {
            const branch = branches[row.key],
              isExpanded = expanded.has(row.key),
              folder = row.kind === 'directory'
            const next = rows[index + 1]
            const closing: TreeRow[] = []
            let ancestor: TreeRow | undefined = row
            while (ancestor) {
              const followed =
                next
                && next.root === ancestor.root
                && next.depth > ancestor.depth
                && (ancestor.path === '' || next.path.startsWith(`${ancestor.path}/`))
              if (expanded.has(ancestor.key) && !followed) closing.push(ancestor)
              ancestor = ancestor.parent ? byKey.get(ancestor.parent) : undefined
            }
            return (
              // A run's key grows as it opens; the element has to survive that or focus falls out of the tree.
              <div key={row.chain?.[0] ?? row.key} className="file-tree-node">
                <div
                  role="treeitem"
                  aria-label={row.name}
                  aria-level={row.depth + 1}
                  aria-expanded={folder ? isExpanded : undefined}
                  aria-selected={current === row.key}
                  aria-disabled={row.kind === 'symlink' || row.kind === 'other' || undefined}
                  data-tree-key={row.key}
                  data-kind={row.kind}
                  data-expanded={isExpanded ? '' : undefined}
                  className="file-tree-row"
                  style={{ '--tree-depth': row.depth } as CSSProperties}
                  tabIndex={current === row.key || (!current && index === 0) ? 0 : -1}
                  onFocus={() => setSelected(row.key)}
                  onClick={() => activate(row)}
                  onKeyDown={event => keydown(event, row)}>
                  <Icon
                    icon={folder ? (isExpanded ? FolderOpenGlyph : FolderGlyph) : row.kind === 'symlink' ? Link2 : referenceIcon(row.name)}
                    size={14}
                  />
                  <span className="file-tree-name">
                    <VisibleText text={row.name} />
                  </span>
                  {row.kind === 'file' && changes.has(row.key) && (
                    <Tooltip content={COPY.changedInfo}>
                      <span className="file-tree-change" aria-label={COPY.changed} />
                    </Tooltip>
                  )}
                  {row.kind === 'symlink' && <small>{COPY.symlink}</small>}
                  {(row.kind === 'file' || row.path === '') && (
                    <div onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
                      <Menu
                        label={COPY.actions(row.name)}
                        align="end"
                        context={rowOf('.file-tree-row')}
                        trigger={props => <IconButton {...props} label={COPY.actions(row.name)} size="xs" icon={MoreGlyph} />}
                        sections={() => [
                          {
                            id: 'file',
                            items: row.path === '' ? rootItems(row) : fileItems(row),
                          },
                        ]}
                      />
                    </div>
                  )}
                </div>
                {folder && isExpanded && branch?.loading && !branch.listing && (
                  <div className="file-tree-message">
                    <Loading label={COPY.reading(row.name)} />
                  </div>
                )}
                {folder && isExpanded && branch?.error && (
                  <InlineNotice
                    tone="error"
                    action={
                      <Button
                        size="xs"
                        onClick={() => {
                          void load(row.root, row.path)
                        }}>
                        {COPY.retry}
                      </Button>
                    }>
                    {branch.error}
                  </InlineNotice>
                )}
                {folder && isExpanded && branch?.listing?.entries.length === 0 && <p className="file-tree-message">{COPY.empty}</p>}
                {closing.map(item => {
                  const current = branches[item.key]
                  if (!current?.listing) return null
                  return current.listing.entries.length > current.shown ? (
                    <Button
                      key={item.key}
                      size="xs"
                      variant="ghost"
                      className="file-tree-more"
                      onClick={() =>
                        setBranches(previous => ({ ...previous, [item.key]: { ...previous[item.key]!, shown: current.shown + PAGE_SIZE } }))
                      }>
                      {COPY.showMore(item.name)}
                    </Button>
                  ) : current.listing.truncated ? (
                    <p key={item.key} className="file-tree-message">
                      {COPY.partial}
                    </p>
                  ) : null
                })}
              </div>
            )
          })}
          {!rows.length && <p className="file-tree-message">{COPY.noFolders}</p>}
        </div>
      )}
      {clipped && <p className="file-tree-message">{COPY.limit}</p>}
      <span role="status" className="sr-only">
        {copy.state === 'copied' ? COPY.copied : copy.state === 'failed' ? COPY.cannotCopy : ''}
      </span>
    </section>
  )
})
