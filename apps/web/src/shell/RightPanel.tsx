import { closedFileName } from '../preview/useFileTabs.ts'
import { useCallback, useMemo, useRef, useState, type Ref } from 'react'
import { MOTION, usePresence } from '@latch-code/ui'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { fileContextKey } from '../preview/fileContext.ts'
import { earlierFacts, holdsOlder, readsProjectFiles } from '@latch-code/protocol'
import { ProfileSlot } from '../agents/ProfileSlot.tsx'
import { SessionPanels } from '../components/SessionPanels.tsx'
import { harnessName } from '../composerChoice.ts'
import type { useStagingWrites } from '../panel/changes/useStaging.ts'
import type { ChangesViewport } from '../panel/changes/useChangesViewport.ts'
import { AppDraftEntry } from '../plugin-pages/AppDraftEntry.tsx'
import { PluginPanelPage } from '../plugin-pages/PluginPanelPage.tsx'
import { appRef } from '../plugin-pages/model.ts'
import { FillPlace } from '../panel/terminal/fills.ts'
import {
  LazyBrowserPanel as BrowserPanel,
  LazyBrowserTabList as BrowserTabList,
  LazyChangesPanel as ChangesPanel,
  LazyDeliveryPanel as DeliveryPanel,
  LazyDevicePanel as DevicePanel,
  LazyGeneratedFilesPanel as GeneratedFilesPanel,
} from '../panel/lazyPanels.tsx'
import { errorMessage } from '../core/api.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { shellFolders } from '../core/shell.ts'
import { projectOf } from '../sessions.ts'
import { SessionFacts, SessionFolders, frozenFolders, liveFolder } from './SessionEnvironment.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { SubagentConversationPanel } from './SubagentConversationPanel.tsx'
import { SessionOverview } from './SessionOverview.tsx'
import { SessionTerminal } from './TerminalDock.tsx'
import type { PanelKey } from '../panel/panelTabs.ts'
import { currentShell } from '../core/shell.ts'
import { sessionReadOnly } from '../core/permissions.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { returnFocus } from '../core/returnFocus.ts'
import { loadOlderHistory } from '../core/sessionHistory.ts'

const COPY = defineCopy(
  {
    importedDraft: '已作为应用草稿导入',
    importedPlugin: '已导入插件文件',
  },
  {
    importedDraft: 'Imported as an app draft',
    importedPlugin: 'Plugin files imported',
  },
)

const RIGHT_PANEL_COPY = defineCopy(
  {
    revealFailed: '找不到这个文件夹，请同步后重试。',
    quoteStale: (name: string) => `${name} 已更新，引用可能过时`,
    profile: '资料',
  },
  {
    revealFailed: 'Can’t find this folder. Sync and try again.',
    quoteStale: (name: string) => `${name} changed. The quote may be out of date.`,
    profile: 'Profile',
  },
)

/** Mount once for a creator session; only the destination moves when the person opens Changes. */
export function SessionDraftEntry({ shell, creator = false }: { shell: ShellState; creator?: boolean }) {
  const { summary, submission } = shell
  if (!summary || !shell.canReviewDrafts || (creator && !shell.showCreatorDraft)) return null
  const canRepair = shell.gate.kind === 'open' && !submission.pending && !submission.sending && !shell.sessionBlock
  return (
    <AppDraftEntry
      key={`${shell.snapshot.host.hostId}:${shell.snapshot.device.id}:${summary.id}`}
      sessionId={summary.id}
      revision={`${summary.updatedAt}:${summary.status}`}
      {...(creator ? { target: shell.creatorDraftTarget } : {})}
      onImported={(id, kind) => {
        shell.setToast({
          get text() {
            return kind === 'plugin' ? COPY.importedPlugin : COPY.importedDraft
          },
          tone: 'ok',
        })
        shell.openPluginSettings(id)
      }}
      {...(canRepair
        ? {
            onRepair: (text: string) => {
              submission.setDraft(previous => (previous.trim() ? `${previous}\n\n${text}` : text))
              if (shell.pageMode) shell.setInfoPage(false)
              shell.composerRef.current?.focus()
            },
          }
        : {})}
    />
  )
}

function panelState({ workspacePanelOpen, inspectedSubagentId, panelSelected, marketplace, board, route, connection }: ShellState) {
  const panelVisible = workspacePanelOpen && !inspectedSubagentId
  return {
    panelVisible,
    inView: panelVisible && !marketplace && !board && route.entry === 'sessions',
    reviewing: panelVisible && panelSelected === 'changes',
    offline: connection === 'reconnecting' || connection === 'offline',
  }
}

/** The column and page overlap on exit. Only the active slot owns this session's review and its unsaved editors. */
export function useChangesPlace(shell: ShellState) {
  const { contextKey } = shell
  const { reviewing } = panelState(shell)
  const [mounted, setMounted] = useState<{ key: string; node: HTMLDivElement } | null>(null)
  const host = useRef<HTMLDivElement | null>(null)
  const viewport = useRef<ChangesViewport>(null)
  const expandTrigger = useRef<HTMLButtonElement>(null)
  const attach = useCallback(
    (place: HTMLDivElement | null) => {
      if (!place) return undefined
      const node = (host.current ??= document.createElement('div'))
      node.className = 'changes-place'
      if (reviewing && viewport.current) viewport.current.enter(place.parentElement!.clientWidth)
      if (node.parentElement !== place) place.append(node)
      setMounted(current => (current?.key === contextKey ? current : { key: contextKey, node }))
      return () => {
        if (node.parentElement !== place) return
        // A hidden tab has no layout box. Keep its last visible position until it can be measured again.
        if (reviewing) viewport.current?.leave()
        // A move attaches the same node in this commit. Activity also detaches refs while keeping the DOM.
        queueMicrotask(() => {
          if (node.isConnected || host.current !== node) return
          node.remove()
          host.current = null
          setMounted(null)
        })
      }
    },
    [contextKey, reviewing],
  )
  return {
    slot: <div className="changes-place" ref={attach} />,
    target: mounted?.key === contextKey ? mounted.node : null,
    viewport,
    expandTrigger,
  }
}

export function SessionChanges({
  shell,
  stagingWrites,
  viewport,
}: {
  shell: ShellState
  stagingWrites: ReturnType<typeof useStagingWrites>
  viewport: Ref<ChangesViewport>
}) {
  const {
    summary,
    current,
    canViewChanges,
    topHarness,
    access,
    snapshot,
    phone,
    changesTarget,
    catalog,
    openFile,
    choose,
    setToast,
    setChangesTotals,
    canDeliver,
    canReviewDrafts,
    showCreatorDraft,
    setCreatorDraftTarget,
    showSurface,
  } = shell
  if (!summary || !canViewChanges) return null
  const { reviewing, inView, offline } = panelState(shell)
  return (
    <ChangesPanel
      viewport={viewport}
      shown={reviewing && inView}
      summary={summary}
      messages={current?.messages ?? []}
      earlierTurns={earlierFacts(current).turns}
      hasOlderTurns={holdsOlder(current)}
      onNeedOlderTurns={() => {
        void loadOlderHistory(summary.id)
      }}
      engine={topHarness ? harnessName(topHarness) : 'Harness'}
      local={access.local}
      canRun={access.scopes.has('run')}
      stagingWrites={stagingWrites}
      canRead={readsProjectFiles(snapshot.device.dataScope)}
      canChooseComparisonBase={snapshot.device.dataScope === 'all'}
      hostName={snapshot.hostName}
      phone={phone}
      offline={offline}
      {...(changesTarget ? { target: changesTarget } : {})}
      reviewNotes={catalog?.features?.reviewNotes === true}
      gitHunks={catalog?.features?.gitHunks === true}
      canQueue={catalog?.features?.queue === true}
      notesRevision={snapshot.reviewNotes?.find(counts => counts.sessionId === summary.id)?.revision ?? 0}
      onOpenFile={file => {
        openFile({ sessionId: summary.id, reference: file.path, rootId: file.root })
      }}
      onOpenSession={choose}
      knownSession={id => snapshot.tasks.some(task => task.id === id)}
      onToast={(text, tone = 'ok') => {
        setToast({ text, tone })
      }}
      onTotals={setChangesTotals}
      {...(canDeliver ? { onDeliver: () => showSurface({ kind: 'delivery' }) } : {})}
      {...(canReviewDrafts
        ? {
            appDraft: summary.pluginCreation ? (
              showCreatorDraft && reviewing && <div data-draft-place="changes" ref={setCreatorDraftTarget} />
            ) : (
              <SessionDraftEntry shell={shell} />
            ),
          }
        : {})}
    />
  )
}

type PanelProps = { shell: ShellState; changes: ReturnType<typeof useChangesPlace> | null }

/** The session's panels: the same surfaces in the column beside the conversation and in the page over it. */
export function RightPanel({ shell, changes }: PanelProps) {
  // Keep an exiting workspace or standalone subagent reader for its transition without mounting one just to open or close a child.
  const workspace = usePresence(shell.workspacePanelOpen, shell.pageMode ? MOTION.pushExit : MOTION.panelExit)
  const lastSubagentIdRef = useRef<string | null>(null)
  if (shell.inspectedSubagentId) lastSubagentIdRef.current = shell.inspectedSubagentId
  const subagent = usePresence(Boolean(shell.inspectedSubagentId), shell.pageMode ? MOTION.pushExit : MOTION.panelExit)
  const shownSubagentId = shell.inspectedSubagentId ?? (!shell.workspacePanelOpen && subagent.leaving ? lastSubagentIdRef.current : null)
  return (
    <>
      {shownSubagentId && <SubagentConversationPanel shell={shell} id={shownSubagentId} />}
      {workspace.present && (
        <div className="session-panel-host" hidden={!!shownSubagentId}>
          <WorkspacePanel shell={shell} changes={changes} />
        </div>
      )}
    </>
  )
}

function WorkspacePanel({ shell, changes }: PanelProps) {
  const locale = useLocale()
  useShortcutBindings()
  const {
    current,
    summary,
    composerRef,
    setToast,
    catalog,
    access,
    active,
    submission,
    quoteSnapshots,
    mentionChoice,
    choose,
    gate,
    sessionBlock,
    setInfoPage,
    panelToggle,
    fileContext,
    fileTabs,
    fileExpanded,
    setFileExpanded,
    filesVisible,
    canBrowseFiles,
    contextKey,
    pageMode,
    searchFiles,
    mentionFile,
    quoteFile,
    workspaceForFiles,
    snapshot,
    canViewChanges,
    canViewOutputs,
    canDeliver,
    sessionTerminal,
    browserShell,
    browserProject,
    canBrowser,
    browserList,
    browserRequest,
    attachmentDraft,
    openChangesTab,
    showSurface,
    emptyTakesFocus,
    panelShown,
    panelSelected,
    outputsTarget,
    changesTotals,
    openFile,
    level,
    phone,
    topHarness,
  } = shell
  const { panelVisible, inView, offline } = panelState(shell)
  const profileAction = useMemo(
    () =>
      !phone && shell.profileOwner && shell.profileReadable
        ? {
            label: RIGHT_PANEL_COPY.profile,
            run: () => shell.openProfile(shell.profileOwner!),
          }
        : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `locale` refreshes translated `RIGHT_PANEL_COPY.profile`.
    [phone, shell.profileOwner, shell.profileReadable, shell.openProfile, locale],
  )
  const onPanelEscape = useCallback(() => {
    if (pageMode && !document.querySelector('dialog[open], :popover-open')) shell.closeInfoPage()
  }, [pageMode, shell.closeInfoPage])
  const renderAppPage = useCallback(
    (page: (typeof shell.sessionAppPages)[number], shown: boolean) => (
      <PluginPanelPage
        key={appRef(page)}
        page={page}
        snapshot={snapshot}
        online={!offline}
        shown={shown}
        access={access}
        onOpenSession={choose}
        onShortcut={shell.frameShortcut}
        onEscape={onPanelEscape}
        onRefresh={shell.refresh}
      />
    ),
    [snapshot, offline, access, choose, shell.frameShortcut, onPanelEscape, shell.refresh],
  )
  if (!(summary || filesVisible)) return null
  const retainedProfile = !shell.phone && shell.route.entry === 'sessions' ? shell.profileRetained : null
  if (shell.profileColumn && shell.profileShown) return <ProfileSlot owner={shell.profileShown.owner} />
  if (!shell.workspacePanelOpen && retainedProfile) return <ProfileSlot owner={retainedProfile.owner} leaving />
  const folderShell = access.local && access.admin ? shellFolders(shell.api) : null
  const project = summary ? (catalog ? projectOf(summary, catalog.workspaces) : undefined) : workspaceForFiles
  // The title row's crumb holds these facts; a session without one keeps them under the launcher.
  const noCrumb = !shell.project && (summary?.mode === 'chat' || !summary?.cwd)
  const canCompose = gate.kind === 'open' && !submission.pending && !submission.sending && sessionBlock === undefined
  /** Text for the draft, never sent from here; a page over the conversation steps aside so it can be read. */
  const compose = (text: string) => {
    submission.setDraft(previous => (previous.trim() ? `${previous}\n\n${text}` : text))
    if (pageMode) setInfoPage(false)
    composerRef.current?.focus()
  }
  const readsChanges = canViewChanges && readsProjectFiles(snapshot.device.dataScope)
  // The page pipeline is this Mac's: the desktop's admin device with all data.
  const showing = (key: PanelKey) => panelVisible && panelSelected === key
  const revealContext = (kind: 'turn' | 'tool', messageId: string) => {
    if (!summary || !access.scopes.has('view') || current?.summary.id !== summary.id) return
    if (!shell.revealContextRow(summary.id, kind, messageId)) return
    shell.showView('chat')
    if (shell.placement?.kind === 'sheet') shell.closePanel()
    else if (pageMode) shell.closeInfoPage()
  }
  return (
    <SessionPanels
      key={contextKey}
      open={panelShown.tabs}
      active={panelShown.active}
      choices={shell.panelChoiceList}
      onChoose={shell.choosePanel}
      canReadContextFiles={readsProjectFiles(snapshot.device.dataScope)}
      onRevealTurn={messageId => revealContext('turn', messageId)}
      onRevealTool={messageId => revealContext('tool', messageId)}
      onOpenContextFile={target => {
        if (target.view === 'changes' && readsChanges && target.rootId) {
          openChangesTab({ scope: 'uncommitted', file: { path: target.reference, root: target.rootId } })
        } else {
          openFile(target)
        }
      }}
      onCloseTab={shell.closePanelTabKey}
      addTrigger={shell.panelAdd}
      addShortcut={shortcutKeys('panel-add', currentShell() !== null)}
      {...(summary && shell.panelAvailable('overview')
        ? { overview: <SessionOverview key={summary.id} shell={shell} summary={summary} /> }
        : {})}
      changes={changes?.slot}
      changesRetained={!!changes?.target}
      {...(summary && canViewOutputs
        ? {
            outputs: (
              <GeneratedFilesPanel
                key={summary.id}
                sessionId={summary.id}
                messages={current?.messages ?? []}
                revision={`${summary.updatedAt}:${summary.status}`}
                shown={showing('outputs')}
                active={active}
                canRun={access.scopes.has('run') && !sessionReadOnly(summary)}
                offline={offline}
                {...(outputsTarget ? { target: outputsTarget } : {})}
                onOpenFile={file => {
                  openFile({ sessionId: summary.id, reference: file.path, rootId: file.root })
                }}
                onChanged={shell.refresh}
                onToast={(text, tone = 'ok') => {
                  setToast({ text, tone })
                }}
              />
            ),
          }
        : {})}
      {...(summary && canDeliver
        ? {
            delivery: (
              // A command it suggests goes to this session's terminal, as one in the transcript does.
              <FillPlace.Provider value={shell.canTerminal && shell.terminalTarget?.sessionId === summary.id ? summary.id : undefined}>
                <DeliveryPanel
                  key={summary.id}
                  summary={summary}
                  revision={current?.summary.id === summary.id ? current.sync?.revision : undefined}
                  open={showing('delivery')}
                  focusPr={shell.itemReturn?.target.pullRequest === true}
                  canReadFiles={readsProjectFiles(snapshot.device.dataScope)}
                  canRun={access.scopes.has('run')}
                  {...(snapshot.hostName ? { hostName: snapshot.hostName } : {})}
                  offline={offline}
                  phone={phone}
                  onOpenFile={(path, rootId) => {
                    const root = rootId ?? summary.folders?.[0]?.id
                    if (readsChanges) openChangesTab({ scope: 'uncommitted', file: { path, ...(root ? { root } : {}) } })
                    else openFile({ sessionId: summary.id, reference: path, ...(root ? { rootId: root } : {}) })
                  }}
                  onWorktreeChanged={toastText => {
                    if (toastText) setToast({ text: toastText, tone: 'ok' })
                    void shell.refresh()
                  }}
                  onCompose={canCompose ? compose : undefined}
                  sync={catalog?.features?.gitSync === true}
                  agentDraft={
                    shell.handoffs.handoffs.find(item => item.targetSessionId === summary.id && !item.contentRemoved && item.deliveryDraft)
                      ?.deliveryDraft
                  }
                />
              </FillPlace.Provider>
            ),
          }
        : {})}
      {...(summary && browserList
        ? {
            browser: (
              <BrowserTabList
                key={summary.id}
                sessionId={summary.id}
                shown={showing('browser')}
                canFill={catalog?.features?.browserInput === true}
              />
            ),
          }
        : summary && canBrowser && browserShell && browserProject
          ? {
              browser: (
                <BrowserPanel
                  key={summary.id}
                  shell={browserShell}
                  sessionId={summary.id}
                  projectId={browserProject.id}
                  deviceId={snapshot.device.id}
                  shown={showing('browser')}
                  terminals={sessionTerminal}
                  request={browserRequest}
                  onShowing={shell.trackBrowserPage}
                  onAnchors={shell.designDraft.register}
                  onCompose={canCompose ? compose : undefined}
                  onAttach={
                    canCompose && catalog?.features?.attachments === true
                      ? files => {
                          attachmentDraft.add(files)
                          composerRef.current?.focus()
                        }
                      : undefined
                  }
                />
              ),
            }
          : {})}
      {...(summary && shell.panelAvailable('device')
        ? {
            device: (
              <DevicePanel
                shown={showing('device')}
                {...(shell.deviceAgentActivity ? { agentActivity: shell.deviceAgentActivity } : {})}
                devicesRevision={shell.simulatorDevicesRevision}
                onAttach={
                  canCompose && catalog?.features?.attachments === true
                    ? files => {
                        attachmentDraft.add(files)
                        composerRef.current?.focus()
                      }
                    : undefined
                }
              />
            ),
          }
        : {})}
      browserActive={shell.browserAgentActive}
      deviceActive={shell.deviceAgentActive}
      {...(summary && shell.terminalInPanel
        ? { terminal: <SessionTerminal shell={shell} shown={showing('terminal')} place="panel" /> }
        : {})}
      {...(summary && (phone || noCrumb)
        ? {
            launcherNote: (
              <div className="crumb-body panel-facts">
                <SessionFolders summary={summary} snapshot={snapshot} local={access.local} admin={access.admin} />
                <SessionFacts summary={summary} detail={current} harness={topHarness} gate={gate} />
              </div>
            ),
          }
        : {})}
      {...(changesTotals ? { changesTotals } : {})}
      onSurface={showSurface}
      emptyTakesFocus={emptyTakesFocus}
      expanded={fileExpanded}
      expandTrigger={changes?.expandTrigger}
      onExpand={() => {
        if (showing('changes') && changes && changes.expandTrigger.current === document.activeElement)
          returnFocus(() => changes.expandTrigger.current)
        setFileExpanded(value => !value)
        setInfoPage(true)
      }}
      fileContext={canBrowseFiles && fileContext ? fileContext : undefined}
      fileRevision={JSON.stringify(summary?.folders ?? workspaceForFiles?.folders ?? workspaceForFiles?.path)}
      treeView={fileTabs.treeView}
      folderNavigation={shell.folderNavigation}
      onTreeViewChange={fileTabs.setTreeView}
      onSearchFiles={searchFiles}
      {...(folderShell && project
        ? {
            rootReveal: (rootId: string) =>
              liveFolder(project, summary && frozenFolders(summary), rootId)
                ? () => {
                    void folderShell
                      .reveal(project.id, rootId)
                      .then(result => {
                        if (result.status === 'failed') setToast({ text: RIGHT_PANEL_COPY.revealFailed, tone: 'error' })
                      })
                      .catch(cause => {
                        setToast({ text: errorMessage(cause), tone: 'error' })
                      })
                  }
                : undefined,
          }
        : {})}
      fileSearch={catalog?.features?.fileSearch === true && readsProjectFiles(snapshot.device.dataScope)}
      contentSearch={catalog?.features?.fileContentSearch === true && readsProjectFiles(snapshot.device.dataScope)}
      onMention={mentionChoice.enabled && !active && !submission.pending ? mentionFile : undefined}
      onQuote={active ? undefined : quoteFile}
      folders={workspaceForFiles?.folders}
      cwd={workspaceForFiles?.path}
      panels={access.scopes.has('view') ? (catalog?.uiPanels ?? []) : []}
      appPages={shell.sessionAppPages}
      renderAppPage={renderAppPage}
      panelsVisible={inView}
      files={fileTabs.tabs}
      activeFile={fileTabs.active}
      recentFile={
        fileTabs.recent && { name: closedFileName(fileTabs.recent, summary?.folders ?? workspaceForFiles?.folders), run: fileTabs.reopen }
      }
      {...(profileAction ? { profileAction } : {})}
      local={access.local}
      deviceId={snapshot.device.id}
      detail={access.scopes.has('view') ? current : null}
      onFileView={fileTabs.view}
      onSelectHistory={file => {
        const latest = file.entries.at(-1)
        const diffIndex = latest ? Number(latest.id.slice(latest.toolId.length + 1)) : 0
        const canPreview = Boolean(file.root) && catalog?.features?.filePreview === true
        fileTabs.open(file.target, {
          ...(latest
            ? {
                diffFocus: {
                  entryId: latest.id,
                  messageId: latest.toolId,
                  diffIndex: Number.isFinite(diffIndex) ? diffIndex : 0,
                  nonce: Date.now(),
                },
              }
            : {}),
          recordedOnly: !canPreview,
        })
      }}
      onCloseFile={id => {
        const last = fileTabs.tabs.length === 1 && panelShown.tabs.length === 0
        fileTabs.close(id, () => {
          setFileExpanded(false)
          if (last) {
            if (shell.closeLastFileToProfile()) return
            setInfoPage(false)
            if (pageMode || !shell.sessionPanelOpen) returnFocus(() => panelToggle.current)
          }
        })
      }}
      onFileResolved={(id, file) => {
        fileTabs.resolved(id, file)
        if (!fileContext) return
        const quote = quoteSnapshots.current.get(fileContextKey(fileContext) + '\n' + file.root + '\n' + file.path)
        if (quote && quote.etag !== file.etag && submission.readDraft().includes(quote.marker)) {
          setToast({ text: RIGHT_PANEL_COPY.quoteStale(file.name), tone: 'ok' })
          quote.etag = file.etag
        }
      }}
      summary={summary}
      canCompose={canCompose}
      onCompose={compose}
    />
  )
}
