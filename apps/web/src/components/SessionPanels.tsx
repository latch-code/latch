import type { FilePreview as FilePreviewBody } from '../preview/FilePreview.tsx'
import { deferredComponent } from './DeferredContent.tsx'
import { FileHistoryPreview } from '../preview/FileHistoryPreview.tsx'
import {
  fileHistories,
  outsideFileHistories,
  recordedFileHistory,
  recordedFileHistoryForPath,
  type FileHistory,
} from '../preview/fileHistory.ts'
import type { FileTab } from '../preview/useFileTabs.ts'
import type { FileContext, FileMetadata, FileMention, FileOpenTarget } from '@latch-code/protocol'
import { FileTree } from '../preview/FileTree.tsx'
import { fileContextKey } from '../preview/fileContext.ts'
import type { FileQuote } from '../preview/quote.ts'
import type { FileTreeView } from '../preview/treeFiles.ts'
import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  earlierFacts,
  escapeSecurityText,
  isUiPanelDocument,
  opensTurn,
  type AppSummary,
  type TaskDetail,
  type TaskSummary,
  type UiPanelBlock,
  type UiPanelDocument,
  type UiPanelInfo,
} from '@latch-code/protocol'
import { Maximize2, Minimize2 } from 'lucide-react'
import { Button, IconButton, InlineNotice, Loading, PanelTabs, type PanelTab } from '@latch-code/ui'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { VisibleText } from './VisibleText.tsx'
import { ClientPluginPanel } from './ClientPluginPanel.tsx'
import { PanelAddMenu, PanelEmpty, type ProfilePanelAction, type ReopenFile } from '../panel/PanelChoices.tsx'
import { isBundledContextPanel, panelFace, type PanelChoice, type PanelKey } from '../panel/panelTabs.ts'
import { referenceIcon } from '../fileReference.ts'
import { SessionContextPanel } from '../panel/SessionContextPanel.tsx'
import { useSessionContext } from '../panel/sessionContext.ts'
import { appRef, offersPanelApp } from '../plugin-pages/model.ts'
import { useWholeHistory } from '../core/sessionHistory.ts'
import { filterEditTurnMessages } from '../panel/changes/uncoveredPaths.ts'

/** The preview stack (editors, documents, sheets) loads on first use; the shell warms it when idle. */
export const FilePreview = deferredComponent<Parameters<typeof FilePreviewBody>[0]>(
  () => import('../preview/FilePreview.tsx').then(module => ({ default: module.FilePreview })),
  () => COPY.filePreview,
  (props, body) => (
    <section className="file-preview">
      {props.headerTrailing && (
        <header className="file-preview-head" onDoubleClick={props.onHeaderDoubleClick}>
          {props.leadingIcon && <span className="file-preview-leading">{props.leadingIcon}</span>}
          <span className="file-crumbs" />
          <span className="file-preview-trailing">{props.headerTrailing}</span>
        </header>
      )}
      {body}
    </section>
  ),
)

const COPY = defineCopy(
  {
    closeTab: (name: string) => `关闭${name}`,
    closeFile: (name: string) => `关闭 ${name}`,
    tabs: '会话面板',
    restore: '还原',
    fill: '铺满',
    overview: '会话概要',
    providedBy: (plugin: string) => `由 ${plugin} 提供`,
    table: '面板表格',
    unsupported: '扩展面板返回了不支持的内容。',
    refresh: '刷新',
    empty: '这个会话暂时没有面板内容。',
    retry: '重试',
    loading: '正在读取扩展面板…',
    filePreview: '文件预览',
  },
  {
    closeTab: (name: string) => `Close ${name}`,
    closeFile: (name: string) => `Close ${name}`,
    tabs: 'Session panels',
    restore: 'Restore panel size',
    fill: 'Expand panel',
    overview: 'Session overview',
    providedBy: (plugin: string) => `Provided by ${plugin}`,
    table: 'Panel table',
    unsupported: 'The extension panel returned unsupported content.',
    refresh: 'Refresh',
    empty: 'There is no panel content for this session yet.',
    retry: 'Retry',
    loading: 'Loading extension panel…',
    filePreview: 'file preview',
  },
)

/** What the panel shows: one of its tabs, an opened file, or nothing (the choices). */
export type PanelSurface =
  | { kind: 'empty' }
  | { kind: 'overview' }
  | { kind: 'context' }
  | { kind: 'changes' }
  | { kind: 'outputs' }
  | { kind: 'delivery' }
  | { kind: 'browser' }
  | { kind: 'device' }
  | { kind: 'terminal' }
  | { kind: 'files' }
  | { kind: 'file'; id: string }
  | { kind: 'plugin'; id: string }
  | { kind: 'app'; id: string }

export function surfaceKey(surface: PanelSurface): PanelKey | undefined {
  if (surface.kind === 'empty' || surface.kind === 'file') return undefined
  if (surface.kind === 'plugin') return `plugin:${surface.id}`
  if (surface.kind === 'app') return `app:${surface.id}`
  return surface.kind
}

export function surfaceOf(key: PanelKey): PanelSurface {
  if (key.startsWith('plugin:')) return { kind: 'plugin', id: key.slice(7) }
  if (key.startsWith('app:')) return { kind: 'app', id: key.slice(4) }
  return { kind: key } as PanelSurface
}

export function offersPluginPanel(panel: UiPanelInfo, session: TaskSummary): boolean {
  const isAgentSession = Boolean(session.personal || session.agent || session.generalChat || session.roomOf)
  return (
    (isBundledContextPanel(panel) || !isAgentSession || session.pluginIds?.includes(panel.pluginId) === true)
    && (panel.harnessIds === undefined || panel.harnessIds.includes(session.harnessId))
  )
}

/** Mounted once first shown, then kept (hidden) while another tab shows, so it keeps its place and streams. */
function useStarted(showing: boolean): boolean {
  const [started, setStarted] = useState(showing)
  useEffect(() => {
    if (showing) setStarted(true)
  }, [showing])
  return started || showing
}

/**
 * The right panel: a strip of the tabs opened here (概要, 改动, 文件, 浏览器, 终端, 交付, plugin panels), then the opened
 * files, then 「+」 with everything else this session can open. With no tab open it shows those choices.
 */
export const SessionPanels = memo(function SessionPanels({
  integratedFiles = false,
  open = [],
  active,
  choices,
  onChoose,
  onCloseTab,
  addTrigger,
  addShortcut,
  panels = [],
  appPages = [],
  renderAppPage,
  panelsVisible = true,
  summary,
  canCompose = false,
  onCompose = () => {},
  files = [],
  activeFile,
  recentFile,
  profileAction,
  onCloseFile,
  onFileResolved,
  onExpand,
  expandTrigger,
  expanded,
  local = false,
  deviceId,
  detail,
  canReadContextFiles = false,
  onRevealTurn,
  onRevealTool,
  onOpenContextFile,
  onFileView,
  onSelectHistory,
  fileContext,
  fileRevision,
  treeView,
  onTreeViewChange,
  folderNavigation,
  onSurface,
  onSearchFiles,
  rootReveal,
  fileSearch = false,
  contentSearch = false,
  onMention,
  onQuote,
  folders,
  cwd,
  changes,
  changesRetained = false,
  outputs,
  changesTotals,
  delivery,
  browser,
  browserActive = false,
  device,
  deviceActive = false,
  terminal,
  launcherNote,
  emptyTakesFocus,
  overview,
}: {
  /** The tabs open here, in order; only those this session can show. */
  open?: readonly PanelKey[]
  /** The enclosing project tab already names the tree. Open files still get their own strip. */
  integratedFiles?: boolean
  /** The selected one; an active file stands over it. */
  active?: PanelKey | undefined
  /** What 「+」 and the empty panel offer; without it there is no 「+」. */
  choices?: readonly PanelChoice[]
  onChoose?(key: PanelKey): void
  /** Makes the tabs closable. */
  onCloseTab?(key: PanelKey): void
  addTrigger?: RefObject<HTMLButtonElement | null>
  addShortcut?: string | null
  overview?: ReactNode
  emptyTakesFocus?(): boolean
  /** A phone's only home for the folders and facts held by the title row's popover elsewhere. */
  launcherNote?: ReactNode
  changes?: ReactNode
  /** An already opened review moves with the panel even when another tab is selected. */
  changesRetained?: boolean
  outputs?: ReactNode
  delivery?: ReactNode
  /** The desktop app's own window on this Mac: the browser; elsewhere a read-only list of its tabs. */
  browser?: ReactNode
  /** True while the Agent is actively driving a browser tab of this session. */
  browserActive?: boolean
  /** This Mac's simulators (设备), only on the desktop app with what the terminal needs. */
  device?: ReactNode
  /** True while the Agent is actively driving a simulator for this session. */
  deviceActive?: boolean
  /** The session's terminals, when they live here rather than in the dock. */
  terminal?: ReactNode
  /** The number on the tab, only while another tab is showing. */
  changesTotals?: { add: number; del: number; files: number }
  files?: FileTab[]
  activeFile?: FileTab
  recentFile?: ReopenFile
  profileAction?: ProfilePanelAction
  onSurface?(surface: PanelSurface): void
  onCloseFile?(id: string): void
  onFileResolved?(id: string, file: FileMetadata): void
  onExpand?(): void
  expandTrigger?: RefObject<HTMLButtonElement | null> | undefined
  expanded?: boolean
  local?: boolean
  deviceId?: string
  detail?: TaskDetail | null
  canReadContextFiles?: boolean
  onRevealTurn?: (messageId: string) => void
  onRevealTool?: (messageId: string) => void
  onOpenContextFile?: (target: FileOpenTarget) => void
  onFileView?(id: string, view: 'preview' | 'changes'): void
  onSelectHistory?(file: FileHistory): void
  panels?: UiPanelInfo[]
  /** Format-2 isolated pages (`placement: 'panel'`) eligible for the session sidebar. */
  appPages?: AppSummary[]
  renderAppPage?(page: AppSummary, shown: boolean): ReactNode
  panelsVisible?: boolean
  fileContext?: FileContext
  fileRevision?: string
  treeView?: FileTreeView
  folderNavigation?: number
  onTreeViewChange?(view: FileTreeView): void
  onSearchFiles?(): void
  rootReveal?(rootId: string): (() => void) | undefined
  fileSearch?: boolean
  /** 搜索内容 in the files panel (`features.fileContentSearch` and a data scope that reads project files). */
  contentSearch?: boolean
  onMention?(mention: FileMention): void
  onQuote?(quote: FileQuote): void
  folders?: Array<{ id: string; path: string }>
  cwd?: string
  summary?: TaskSummary
  canCompose?: boolean
  onCompose?: (text: string) => void
}) {
  const id = useId()
  const api = useApi()
  // A panel with a module is code that runs as this page. Another computer's are left to its own window: its sessions
  // get the built-in context view here, and its panels the Host draws itself.
  const eligible = summary ? panels.filter(panel => offersPluginPanel(panel, summary) && (api.own || !panel.moduleHash)) : []
  const bundledContext = eligible.find(panel => isBundledContextPanel(panel))
  const offered = eligible.filter(panel => panel !== bundledContext)
  const offeredApps = summary && renderAppPage ? appPages.filter(page => offersPanelApp(page, summary)) : []
  const content = (key: PanelKey): boolean =>
    key === 'context'
      ? !!summary
      : key === 'overview'
        ? !!overview
        : key === 'changes'
          ? !!changes
          : key === 'outputs'
            ? !!outputs
            : key === 'delivery'
              ? !!delivery
              : key === 'browser'
                ? !!browser
                : key === 'device'
                  ? !!device
                  : key === 'terminal'
                    ? !!terminal
                    : key === 'files'
                      ? !!fileContext
                      : key.startsWith('app:')
                        ? offeredApps.some(page => `app:${appRef(page)}` === key)
                        : offered.some(panel => `plugin:${panel.id}` === key)
  const tabsOpen = open.filter(content)
  const selected = activeFile ? undefined : active !== undefined && tabsOpen.includes(active) ? active : tabsOpen[0]
  const showing = (key: PanelKey) => selected === key
  // Keep each opened `placement: 'panel'` frame mounted across tab switches until its tab closes.
  const [startedApps, setStartedApps] = useState<string[]>(() => (selected?.startsWith('app:') ? [selected.slice(4)] : []))
  useEffect(() => {
    const openAppIds = new Set(tabsOpen.filter(key => key.startsWith('app:')).map(key => key.slice(4)))
    const activeAppId = selected?.startsWith('app:') ? selected.slice(4) : undefined
    setStartedApps(previous => {
      const kept = previous.filter(ref => openAppIds.has(ref))
      if (activeAppId && openAppIds.has(activeAppId) && !kept.includes(activeAppId)) kept.push(activeAppId)
      return kept.length === previous.length && kept.every((ref, index) => ref === previous[index]) ? previous : kept
    })
  }, [tabsOpen.join('\0'), selected])
  const mountedApps = offeredApps.filter(page => {
    const ref = appRef(page)
    return tabsOpen.includes(`app:${ref}`) && (startedApps.includes(ref) || selected === `app:${ref}`)
  })
  const changesStarted = useStarted(showing('changes') || (changesRetained && tabsOpen.includes('changes')))
  const outputsStarted = useStarted(showing('outputs'))
  const deliveryStarted = useStarted(showing('delivery'))
  const browserStarted = useStarted(showing('browser'))
  const deviceStarted = useStarted(showing('device'))
  const terminalStarted = useStarted(showing('terminal'))
  const treeStarted = useStarted(showing('files'))
  // A file's history is the whole session's edits, and the context panel counts the whole session's turns and tools.
  useWholeHistory(
    detail,
    (activeFile !== undefined
      && 'sessionId' in activeFile.target
      && activeFile.target.sessionId === detail?.summary.id
      && (earlierFacts(detail).steps > 0 || earlierFacts(detail).outputs === true))
      || (showing('context') && panelsVisible !== false),
  )
  // Only parse tool call histories when a file preview tab is actually open, memoized against edit-bearing messages so
  // live assistant text streaming does not re-walk the session's tool history every frame.
  const editMessagesRef = useRef<readonly TaskDetail['messages'][number][]>([])
  const editMessages = detail ? (editMessagesRef.current = filterEditTurnMessages(detail.messages, editMessagesRef.current)) : undefined
  const historyFoldersKey = detail ? JSON.stringify([detail.summary.id, detail.summary.folders ?? null, detail.summary.cwd ?? null]) : ''
  const historyDetail = useMemo(
    () => (detail && editMessages ? { summary: detail.summary, messages: editMessages as TaskDetail['messages'] } : undefined),
    [historyFoldersKey, editMessages],
  )
  const histories = useMemo(
    () => (activeFile && historyDetail ? fileHistories(historyDetail) : []),
    [activeFile !== undefined, historyDetail],
  )
  const allHistories = useMemo(
    () =>
      activeFile?.target.view === 'changes' && historyDetail
        ? [...histories, ...outsideFileHistories(historyDetail, histories)]
        : histories,
    [activeFile?.target.view, histories, historyDetail],
  )
  const observedFiles = useMemo(() => {
    const turnStart = Math.max(0, detail?.messages.findLastIndex(opensTurn) ?? 0)
    return detail?.fileChanges?.files ?? detail?.messages.slice(turnStart).flatMap(message => message.outputs ?? []) ?? []
  }, [detail?.fileChanges?.files, detail?.messages])
  const treeRevision = useMemo(
    () =>
      JSON.stringify([
        fileRevision,
        summary?.runId,
        summary?.status,
        // The folder's branch moved: its files are another branch's now.
        summary?.branch,
        observedFiles.map(file => [file.root, file.path, file.change]),
      ]),
    [fileRevision, summary?.runId, summary?.status, summary?.branch, observedFiles],
  )
  const history = useMemo(
    () =>
      activeFile
        ? (histories.find(item => item.path === activeFile.target.reference && item.root === activeFile.target.rootId)
          ?? (detail && activeFile.diffFocus
            ? recordedFileHistory(detail, activeFile.diffFocus.messageId, activeFile.diffFocus.diffIndex)?.history
            : undefined)
          ?? (detail && activeFile.target.view === 'changes' && !activeFile.target.rootId
            ? recordedFileHistoryForPath(detail, activeFile.target.reference)?.history
            : undefined))
        : undefined,
    [activeFile, histories, detail],
  )
  const plugin = showing('context')
    ? bundledContext
    : selected?.startsWith('plugin:')
      ? offered.find(panel => `plugin:${panel.id}` === selected)
      : undefined
  const clientView =
    plugin?.moduleHash && summary && (!plugin.context || panelsVisible) ? (
      <ClientPluginPanel
        key={`${plugin.id}:${plugin.moduleHash}:${summary.id}:${plugin.context === true}`}
        panel={plugin}
        summary={summary}
        canCompose={canCompose}
        onCompose={onCompose}
        detail={detail ?? undefined}
        official={plugin === bundledContext}
        canReadFiles={canReadContextFiles}
        onRevealTurn={onRevealTurn}
        onRevealTool={onRevealTool}
        onRevealFile={onOpenContextFile}
      />
    ) : null
  const empty = !activeFile && selected === undefined
  const closable = (name: string) => (onCloseTab ? { closeLabel: COPY.closeTab(name) } : {})
  const tabs: Array<PanelTab<string>> = [
    ...tabsOpen.map(key => {
      const panel = key.startsWith('plugin:') ? offered.find(item => `plugin:${item.id}` === key) : undefined
      const appPage = key.startsWith('app:') ? offeredApps.find(item => `app:${appRef(item)}` === key) : undefined
      const face = panelFace(key, panel ? escapeSecurityText(panel.title) : appPage ? escapeSecurityText(appPage.title) : '', appPage?.icon)
      const label = face.label
      return {
        value: key,
        label,
        icon: face.icon,
        controls: id,
        ...closable(label),
        ...(key === 'changes' && !showing('changes') && changesTotals?.files
          ? { stat: { added: changesTotals.add, removed: changesTotals.del } }
          : {}),
        ...((key === 'browser' && browserActive && !showing('browser')) || (key === 'device' && deviceActive && !showing('device'))
          ? { fresh: true }
          : {}),
      }
    }),
    ...files.map(tab => {
      const name = escapeSecurityText(tab.file?.name ?? tab.target.reference.split(/[\\/]/u).at(-1) ?? tab.target.reference)
      return {
        value: `file:${tab.id}`,
        label: name,
        icon: referenceIcon(name),
        controls: id,
        closeLabel: COPY.closeFile(name),
        ...(tab.fresh ? { fresh: true } : {}),
      }
    }),
  ]
  const value = activeFile ? `file:${activeFile.id}` : (selected ?? '')
  const choose = (key: PanelKey) => onChoose?.(key)
  const showingApp = selected !== undefined && selected.startsWith('app:')
  const inBody =
    !showing('changes')
    && !showing('outputs')
    && !showing('delivery')
    && !showing('browser')
    && !showing('device')
    && !showing('terminal')
    && !showing('files')
    && !showingApp
  return (
    <div className="session-panels">
      {(!integratedFiles || tabs.length !== 1 || !showing('files')) && (
        <PanelTabs
          label={COPY.tabs}
          className="session-panel-strip"
          value={value}
          tabs={tabs}
          onValueChange={next => onSurface?.(next.startsWith('file:') ? { kind: 'file', id: next.slice(5) } : surfaceOf(next as PanelKey))}
          onClose={next => {
            if (next.startsWith('file:')) onCloseFile?.(next.slice(5))
            else onCloseTab?.(next as PanelKey)
          }}
          {...(((choices && choices.length > 0) || recentFile || profileAction) && onChoose
            ? {
                add: (
                  <PanelAddMenu
                    recent={recentFile}
                    profile={profileAction}
                    choices={choices ?? []}
                    onChoose={choose}
                    trigger={addTrigger}
                    shortcut={addShortcut}
                  />
                ),
              }
            : {})}
          actions={
            !empty && onExpand ? (
              <IconButton
                ref={expandTrigger}
                size="xs"
                icon={expanded ? Minimize2 : Maximize2}
                label={expanded ? COPY.restore : COPY.fill}
                onClick={onExpand}
              />
            ) : undefined
          }
        />
      )}
      {changes && changesStarted && (
        <div className="session-panel-changes" hidden={!showing('changes')}>
          {changes}
        </div>
      )}
      {outputs && outputsStarted && (
        <div className="session-panel-changes" hidden={!showing('outputs')}>
          {outputs}
        </div>
      )}
      {delivery && deliveryStarted && (
        <div className="session-panel-changes" hidden={!showing('delivery')}>
          {delivery}
        </div>
      )}
      {browser && browserStarted && (
        <div className="session-panel-changes" hidden={!showing('browser')}>
          {browser}
        </div>
      )}
      {device && deviceStarted && (
        <div className="session-panel-changes" hidden={!showing('device')}>
          {device}
        </div>
      )}
      {terminal && terminalStarted && (
        <div className="session-panel-changes session-panel-terminal" hidden={!showing('terminal')}>
          {terminal}
        </div>
      )}
      {fileContext && treeStarted && (
        <div className="session-file-tree" hidden={!showing('files')}>
          <FileTree
            key={`${fileContextKey(fileContext)}:${fileRevision ?? ''}:${folderNavigation ?? 0}`}
            context={fileContext}
            local={local}
            folders={summary?.folders ?? folders}
            cwd={summary?.cwd ?? cwd}
            fileChanges={observedFiles}
            revision={treeRevision}
            initialView={treeView}
            onViewChange={onTreeViewChange}
            {...(fileSearch ? { onSearch: () => onSearchFiles?.() } : {})}
            contentSearch={contentSearch}
            {...(rootReveal ? { rootReveal } : {})}
            onMention={onMention}
          />
        </div>
      )}
      {mountedApps.map(page => {
        const ref = appRef(page)
        const visible = showing(`app:${ref}`)
        return (
          <div key={ref} className="session-panel-app" role="tabpanel" hidden={!visible} aria-label={page.title}>
            {renderAppPage?.(page, visible && panelsVisible)}
          </div>
        )
      })}
      <div
        className="session-panel-body"
        hidden={!inBody}
        role={empty ? undefined : 'tabpanel'}
        id={id}
        aria-label={
          empty
            ? undefined
            : (activeFile?.file?.name
              ?? (showing('context') ? panelFace('context').label : plugin?.title)
              ?? (showing('overview') ? COPY.overview : undefined))
        }>
        {activeFile?.target.view === 'changes' ? (
          <FileHistoryPreview
            history={history}
            histories={allHistories}
            expanded={expanded}
            name={activeFile.target.reference.split(/[\\/]/u).at(-1) ?? activeFile.target.reference}
            {...(activeFile.diffFocus ? { focus: activeFile.diffFocus } : {})}
            {...(activeFile.recordedOnly ? {} : { onPreview: () => onFileView?.(activeFile.id, 'preview') })}
            {...(onSelectHistory ? { onSelectHistory } : {})}
            onExpand={() => onExpand?.()}
            {...(onRevealTool ? { onRevealTool } : {})}
          />
        ) : activeFile ? (
          <FilePreview
            key={activeFile.id}
            tab={activeFile}
            local={local}
            deviceId={deviceId}
            browsable={!!fileContext}
            onHistory={history ? () => onFileView?.(activeFile.id, 'changes') : undefined}
            folders={summary?.folders ?? folders}
            cwd={summary?.cwd ?? cwd}
            onResolved={file => onFileResolved?.(activeFile.id, file)}
            onMention={onMention}
            onQuote={canCompose ? onQuote : undefined}
            running={summary?.status === 'running' || summary?.status === 'waiting-approval'}
          />
        ) : showing('context') && summary && panelsVisible !== false ? (
          bundledContext ? (
            clientView
          ) : detail?.summary.id === summary.id ? (
            <BuiltInContextPanel
              key={summary.id}
              detail={detail}
              canReadFiles={canReadContextFiles}
              onRevealTurn={onRevealTurn}
              onRevealTool={onRevealTool}
              onRevealFile={onOpenContextFile}
            />
          ) : (
            <SessionContextPanel />
          )
        ) : plugin?.moduleHash && summary ? (
          <section className="plugin-panel" aria-label={plugin.title}>
            <p className="plugin-panel-caption">
              <VisibleText text={COPY.providedBy(plugin.pluginName)} />
            </p>
            {clientView}
          </section>
        ) : plugin && summary ? (
          <PluginPanel key={plugin.id} panel={plugin} summary={summary} />
        ) : showing('overview') ? (
          overview
        ) : empty ? (
          <PanelEmpty
            recent={recentFile}
            profile={profileAction}
            choices={choices ?? []}
            onChoose={choose}
            {...(emptyTakesFocus ? { takesFocus: emptyTakesFocus } : {})}>
            {launcherNote}
          </PanelEmpty>
        ) : null}
      </div>
    </div>
  )
})

function BuiltInContextPanel({
  detail,
  canReadFiles,
  onRevealTurn,
  onRevealTool,
  onRevealFile,
}: {
  detail: TaskDetail
  canReadFiles: boolean
  onRevealTurn: ((messageId: string) => void) | undefined
  onRevealTool: ((messageId: string) => void) | undefined
  onRevealFile: ((target: FileOpenTarget) => void) | undefined
}) {
  const bridge = useSessionContext(detail, onRevealTurn, onRevealTool, {
    official: true,
    canReadFiles,
    onRevealFile,
  })
  return <SessionContextPanel {...bridge} />
}

function BlockContent({ block }: { block: UiPanelBlock }) {
  switch (block.type) {
    case 'text':
      return (
        <p className="plugin-panel-text">
          <VisibleText text={block.text} />
        </p>
      )
    case 'code':
      return (
        <div className="plugin-panel-code">
          {block.language && (
            <span className="plugin-panel-caption">
              <VisibleText text={block.language} />
            </span>
          )}
          <pre>
            <code>
              <VisibleText text={block.text} />
            </code>
          </pre>
        </div>
      )
    case 'list':
      return (
        <ul>
          {block.items.map((item, index) => (
            <li key={index}>
              <VisibleText text={item} />
            </li>
          ))}
        </ul>
      )
    case 'facts':
      return (
        <dl>
          {block.items.map((item, index) => (
            <div key={index}>
              <dt>
                <VisibleText text={item.label} />
              </dt>
              <dd>
                <VisibleText text={item.value} />
              </dd>
            </div>
          ))}
        </dl>
      )
    case 'table':
      return (
        <div className="plugin-panel-table" role="region" aria-label={COPY.table}>
          <table>
            <thead>
              <tr>
                {block.columns.map((column, index) => (
                  <th key={index} scope="col">
                    <VisibleText text={column} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, at) => (
                    <td key={at}>
                      <VisibleText text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

/** A response belongs to its panel and session. Refreshing keeps the shown content in place without jumping to a spinner. */
function PluginPanel({ panel, summary }: { panel: UiPanelInfo; summary: TaskSummary }) {
  const api = useApi()
  const [retry, setRetry] = useState(0)
  const identityKey = JSON.stringify([panel.id, summary.id])
  const fetchKey = JSON.stringify([panel.id, summary.id, summary.runId, summary.status, summary.title, retry])
  const [result, setResult] = useState<{
    identityKey: string
    fetchKey: string
    document?: UiPanelDocument
    error?: 'unsupported' | { cause: unknown }
  } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void api<{ panel: unknown }>(`tasks/${encodeURIComponent(summary.id)}/ui-panels/${encodeURIComponent(panel.id)}`, {
      signal: controller.signal,
    })
      .then(data => {
        if (controller.signal.aborted) return
        setResult(
          isUiPanelDocument(data.panel) ? { identityKey, fetchKey, document: data.panel } : { identityKey, fetchKey, error: 'unsupported' },
        )
      })
      .catch(cause => {
        if (!controller.signal.aborted) setResult({ identityKey, fetchKey, error: { cause } })
      })
    return () => {
      controller.abort()
    }
  }, [identityKey, fetchKey, panel.id, summary.id, api])
  const current = result?.identityKey === identityKey ? result : null
  const hasContent = Boolean(current?.document && current.document.blocks.length > 0)
  const refreshing = hasContent && current !== null && current.fetchKey !== fetchKey
  const showing = hasContent || current?.fetchKey === fetchKey ? current : null
  return (
    <section className="plugin-panel" aria-label={panel.title}>
      <header className="plugin-panel-head">
        <div>
          <h2>
            <VisibleText text={panel.title} />
          </h2>
          <p className="plugin-panel-caption">
            <VisibleText text={COPY.providedBy(panel.pluginName)} />
          </p>
        </div>
        <Button size="xs" variant="ghost" loading={refreshing} onClick={() => setRetry(value => value + 1)}>
          {COPY.refresh}
        </Button>
      </header>
      {panel.description && (
        <p className="plugin-panel-description">
          <VisibleText text={panel.description} />
        </p>
      )}
      {showing?.document ? (
        <div className="plugin-panel-content">
          {showing.document.blocks.map((block, index) => (
            <BlockContent key={index} block={block} />
          ))}
          {showing.document.blocks.length === 0 && <p className="plugin-panel-caption">{COPY.empty}</p>}
        </div>
      ) : showing?.error ? (
        <InlineNotice
          tone="error"
          action={
            <Button size="xs" onClick={() => setRetry(value => value + 1)}>
              {COPY.retry}
            </Button>
          }>
          {showing.error === 'unsupported' ? COPY.unsupported : errorMessage(showing.error.cause)}
        </InlineNotice>
      ) : (
        <Loading label={COPY.loading} />
      )}
    </section>
  )
}
