import { SHELL_COPY } from './copy.ts'
import { delegatedAttention } from '../agents/DelegatedAttention.tsx'
import { agentsOverview, OVERVIEW_ROWS } from '../agents/roster.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import { AtSign, CheckCircle2, CircleAlert, Hand, MessagesSquare } from 'lucide-react'
import { readsProjectFiles } from '@latch-code/protocol'
import { errorMessage, MessageError } from '../core/api.ts'
import { notificationActionLabel, notificationDescription } from '../core/notificationCenter.ts'
import { ShellPalette } from '../palette/ShellPalette.tsx'
import { ConfirmDialog, PromptDialog } from '../components/overlays.tsx'
import { RemoteFolderDialog } from '../components/RemoteFolderDialog.tsx'
import { DeleteSessionDialog, deleteSessionToast } from '../components/DeleteSessionDialog.tsx'
import { ProjectWork } from '../agents/ProjectWork.tsx'
import { PROJECT_WORK_COPY } from '../agents/projectWork.ts'
import { Button, CloseGlyph, Dialog, Icon, IconButton, MOTION, Toast, usePresence } from '@latch-code/ui'
import { settingsSections } from '../settings/sections.ts'
import { ShortcutsOverlay } from './ShortcutsOverlay.tsx'
import { UsageSurface } from '../usage/UsageSurface.tsx'
import { ReceiptRecovery } from '../agents/collaboration/ReceiptRecovery.tsx'
import { SessionEvidence } from '../agents/collaboration/SessionEvidence.tsx'
import { LoginTerminalDialog } from '../panel/terminal/LoginTerminalDialog.tsx'
import { FillTerminalDialog } from '../panel/terminal/FillTerminalDialog.tsx'
import { RunOutputDialog } from '../panel/terminal/RunOutputDialog.tsx'
import { detachedWorkspace } from './detached.ts'
import { EditProjectDialog } from '../components/EditProjectDialog.tsx'
import { RemoveWorktreeDialog, batchRemovalWords, removalWords } from '../components/RemoveWorktreeDialog.tsx'
import { knownTags, SessionTagsDialog } from '../components/SessionTagsDialog.tsx'
import { ItemJoinDialog } from '../board/ItemPageJoin.tsx'
import { AgentHandoffDialog } from '../handoffs/AgentHandoffDialog.tsx'
import { triggerNotificationCenter } from './NotificationCenter.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { spaceOf } from '../sessions.ts'
import { listedAgentMap, readsAgents } from '../agents/model.ts'
import { defineCopy } from '../core/i18n.ts'

const TOAST_COPY = defineCopy(
  {
    dismiss: '关闭提醒',
    more: (count: number) => `+${count} 条`,
    busyRestartTitle: (computer: string) => `${computer} 上还有未结束的工作`,
    busyRestartConfirm: '强制重启远端 Latch',
    busyRestartMessage: (running: number, waiting: number, terminals: number) => {
      const parts = [
        running > 0 ? `${running} 个运行中的会话` : '',
        waiting > 0 ? `${waiting} 个需要你处理的审批` : '',
        terminals > 0 ? `${terminals} 个运行中的终端` : '',
      ].filter(Boolean)
      return `当前还有 ${parts.join('、')}。强制重启会中断这些任务，确认继续吗？`
    },
  },
  {
    dismiss: 'Dismiss notification',
    more: (count: number) => `+${count} more`,
    busyRestartTitle: (computer: string) => `${computer} still has active work`,
    busyRestartConfirm: 'Force restart remote Latch',
    busyRestartMessage: (running: number, waiting: number, terminals: number) => {
      const parts = [
        running > 0 ? `${running} running sessions` : '',
        waiting > 0 ? `${waiting} pending approvals` : '',
        terminals > 0 ? `${terminals} active terminals` : '',
      ].filter(Boolean)
      return `There are ${parts.join(', ')} still active. Force restarting will interrupt them. Continue?`
    },
  },
)

/**
 * Whether changes to the document can change what covers the composer. Those inside a conversation's transcript (a
 * reply streaming in, a row unfolding) cannot: reading the layout for them would cost a layout every frame of a reply.
 */
export function changesClearance(records: Iterable<Pick<MutationRecord, 'target'>>): boolean {
  for (const { target } of records) {
    // The document itself has no `closest`.
    const element = target as Partial<Pick<Element, 'closest'>>
    if (
      !element.closest?.('.transcript')
      && !element.closest?.('.agent-room-timeline')
      && !element.closest?.('.pj-feed')
      && !element.closest?.('.side-question-answer')
    )
      return true
  }
  return false
}

/**
 * Lifts the window's toast 12 above the composer while one is on screen and not covered, centred on it, so it never lies
 * over the model control or the send button; without one, 12 above a phone's tab bar while it shows. The toast itself is ignored when asking what covers the composer: a tall one
 * standing at its resting place would otherwise read as covering it and stay there. It tracks the composer's height, which
 * drawers and typing change while a toast shows, and a composer that appears only after the toast does.
 */
function ToastClearance({ route }: { route: ShellState['route'] }) {
  const remeasure = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const root = document.documentElement
    const composerInView = (composers: readonly HTMLElement[], toastHeight: number) =>
      composers.find(element => {
        const box = element.getBoundingClientRect()
        if (box.height === 0 || box.width === 0) return false
        // A discussion scrolls independently. Its controls can be only partly on screen.
        const pane = element.closest('.item-page-body')?.getBoundingClientRect()
        if (pane && box.top < toastHeight + 24) return false
        const start = Math.max(box.top, pane?.top ?? 0)
        const end = Math.min(box.bottom, pane?.bottom ?? window.innerHeight)
        if (start >= end) return false
        const top = document.elementsFromPoint(box.left + box.width / 2, (start + end) / 2).find(candidate => !candidate.closest('.toast'))
        return top !== undefined && (element.contains(top) || top.contains(element))
      })
    const resized = new ResizeObserver(() => {
      measure()
    })
    let watched: readonly HTMLElement[] = []
    const measure = () => {
      // A decision above the composer must also remain clickable when a different session raises a toast.
      const composers = [
        ...document.querySelectorAll<HTMLElement>(
          '.handoff-status, .agent-room-timeline-shell > .agent-room-question-feedback, .collab-decision-strip, '
            + '.collab-tools, .composer-stack, .agent-room-composer, .pj-compose, '
            + '.side-question-resume, .side-question-actions, .item-thread-post:last-child .item-thread-reply-actions, .item-thread-input',
        ),
      ]
      const notice = document.querySelector<HTMLElement>('.toast:not([data-leaving])')
      const observed = [...composers, ...document.querySelectorAll<HTMLElement>('.side-question, .item-page-main')]
      if (notice) observed.push(notice)
      if (observed.length !== watched.length || observed.some((element, index) => element !== watched[index])) {
        resized.disconnect()
        for (const element of observed) resized.observe(element)
        watched = observed
      }
      const size = notice?.getBoundingClientRect()
      const composer = composerInView(composers, size?.height ?? 0)
      if (composer) {
        const wrapper = composer.closest<HTMLElement>('.project-workspace .code-home-input')
        const box =
          wrapper && wrapper.getBoundingClientRect().top > 160 ? wrapper.getBoundingClientRect() : composer.getBoundingClientRect()
        const follow = composer.classList.contains('pj-compose') ? composer.querySelector('.pj-follow')?.getBoundingClientRect() : undefined
        const side = composer.closest('.side-question:not([data-phone])')?.getBoundingClientRect()
        const top = side && side.top >= (size?.height ?? 0) + 24 ? side.top : follow?.height ? Math.min(follow.top, box.top) : box.top
        // A reply action can be only a few characters wide. Centre the notice over
        // the thread and keep both ends on screen even when a pane is off-centre.
        const lane = composer.closest('.item-thread')?.getBoundingClientRect() ?? box
        const inset = Math.min(window.innerWidth / 2, (size?.width ?? 0) / 2 + 16)
        const center = Math.max(inset, Math.min(lane.left + lane.width / 2, window.innerWidth - inset))
        root.style.setProperty('--toast-clearance', `${window.innerHeight - top + 12}px`)
        root.style.setProperty('--toast-center', `${center}px`)
      } else {
        root.style.removeProperty('--toast-center')
        // A phone's root pages keep their tab bar (and the safe area under it) at the bottom: the toast stands above it.
        const tabs = document.querySelector<HTMLElement>('.phone-tabs')
        const bar = tabs && getComputedStyle(tabs).visibility !== 'hidden' ? tabs.getBoundingClientRect() : undefined
        if (bar && bar.height > 0) root.style.setProperty('--toast-clearance', `${window.innerHeight - bar.top + 12}px`)
        else root.style.removeProperty('--toast-clearance')
      }
    }
    measure()
    let frame = 0
    const later = () => {
      if (frame === 0)
        frame = requestAnimationFrame(() => {
          frame = 0
          measure()
        })
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.classList.contains('item-page-body')) later()
    }
    remeasure.current = later
    // Pages, dialogs and popovers that open or close change what is in view without resizing anything.
    const changed = new MutationObserver(records => {
      if (changesClearance(records)) later()
    })
    changed.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden'] })
    document.addEventListener('toggle', later, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      remeasure.current = () => {}
      changed.disconnect()
      resized.disconnect()
      document.removeEventListener('toggle', later, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', measure)
      root.style.removeProperty('--toast-clearance')
      root.style.removeProperty('--toast-center')
    }
  }, [])
  useLayoutEffect(() => {
    remeasure.current()
  }, [route])
  return null
}

// Keep the reminder for work below the fold. Suppress it only while the same request is on screen.
function useVisibleDecision(id: string | undefined, hostId: string | undefined) {
  const [row, setRow] = useState<Element | null>(null)
  const [visible, setVisible] = useState<Element | null>(null)
  useLayoutEffect(() => {
    const session = id && CSS.escape(id)
    const inbox =
      session && hostId
        ? document.querySelector(`.inbox-list [data-inbox-host="${CSS.escape(hostId)}"][data-inbox-decision~="${session}"]`)
        : null
    const next =
      inbox
      ?? (session
        ? document.querySelector(
            `.handoff-delegated [data-delegated-session="${session}"], .handoff-delegated [data-delegated-tasks~="${session}"], .agent-wb-sessions [data-work-session="${session}"]`,
          )
        : null)
    if (next !== row) setRow(next)
  })
  useLayoutEffect(() => {
    if (!row) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting ? row : null))
    observer.observe(row)
    return () => observer.disconnect()
  }, [row])
  return row !== null && row === visible
}

/** What opens over the shell: the palette, the shortcuts, dialogs and toasts. */
/**
 * The window's toast as it is on screen: taken when the controller raises it and kept until its own time has run, so a
 * mouse or focus resting on it holds it, whenever the controller lets it go. A new one replaces it with a fresh time.
 */
function useShownToast<T extends object>(toast: T | null): [{ message: T; key: number } | null, () => void] {
  const [seen, setSeen] = useState(toast)
  const [state, setState] = useState<{ shown: { message: T; key: number } | null; nextKey: number }>(() =>
    toast ? { shown: { message: toast, key: 0 }, nextKey: 1 } : { shown: null, nextKey: 0 },
  )
  if (toast !== seen) {
    setSeen(toast)
    if (toast) setState(previous => ({ shown: { message: toast, key: previous.nextKey }, nextKey: previous.nextKey + 1 }))
  }
  return [state.shown, () => setState(previous => (previous.shown === null ? previous : { ...previous, shown: null }))]
}

/**
 * A toast on its way out: the last one shown stays `leaving` for the shorter exit after it goes, also while another
 * takes its place, so it fades instead of vanishing. Without motion it goes at once.
 */
function useLeavingToast<T extends object>(toast: T | null): { toast: T | null; leaving: boolean } {
  const [last, setLast] = useState(toast)
  if (toast !== null && toast !== last) setLast(toast)
  const { present, leaving } = usePresence(toast !== null, MOTION.enterExit)
  return { toast: present ? (toast ?? last) : null, leaving }
}

export function Overlays({ shell }: { shell: ShellState }) {
  const {
    renaming,
    setRenaming,
    tagging,
    setTagging,
    deleting,
    setDeleting,
    markDeletingSession,
    markSessionDeleted,
    sessionDrafts,
    draftSessionId,
    removingWorktree,
    setRemovingWorktree,
    setToast,
    toast: raisedToast,
    setStopped,
    choose,
    approvalToast,
    attentionQueueCount,
    dismissApprovalToast,
    markNotificationRead,
    notificationsOpen,
    commandOpen,
    snapshot,
    selectedId,
    refresh,
    shortcutsOpen,
    setShortcutsOpen,
    openSettings,
    route,
    composerRef,
    access,
  } = shell
  const [heldToast, dropToast] = useShownToast(raisedToast)
  // A background computer can regain access before its permission notice is ever shown.
  const toast = heldToast?.message.untilAgentsReturn && readsAgents(snapshot) ? null : heldToast
  if (heldToast && !toast) dropToast()
  const toastTask = approvalToast?.sessionId ? snapshot.tasks.find(task => task.id === approvalToast.sessionId) : undefined
  // A visible overview decision already points to the original request. Leave the toast for work below the fold.
  const homeDelegated = approvalToast && route.entry === 'agents' ? delegatedAttention(snapshot, shell.stopping) : undefined
  const onAgentsHome =
    route.entry === 'agents'
    && route.myAgent === undefined
    && !route.topics
    && !route.schedules
    && !route.roomId
    && snapshot.customAgents !== undefined
    && approvalToast !== null
    && approvalToast.sessionId !== undefined
    && approvalToast.category === 'decision'
    && (!shell.phone || homeDelegated?.has(approvalToast.sessionId))
    && agentsOverview(snapshot.tasks, shell.stopping, homeDelegated, listedAgentMap(snapshot))
      .attention.slice(0, OVERVIEW_ROWS)
      .some(task => task.id === approvalToast.sessionId)
  // While actively watching a specific Agent chat room, suppress only notifications belonging to THAT open room.
  const toastRoomId = approvalToast?.roomId ?? toastTask?.roomOf?.roomId
  const onAgentsRoomReady =
    shell.appFocused && route.entry === 'agents' && route.roomId !== undefined && toastRoomId !== undefined && toastRoomId === route.roomId
  const inlineDecision = useVisibleDecision(approvalToast?.category === 'decision' ? approvalToast.sessionId : undefined, shell.ownHostId)
  // Plugin frames turn inert whenever `.ui-toast` shows; only interrupt a plugin frame for a decision waiting on the person.
  const onAppsNonDecision = route.entry === 'apps' && approvalToast?.category !== 'decision'
  const maskedByActionToast = toast !== null && approvalToast?.category !== 'decision'
  const shownApprovalToast =
    approvalToast
    && !notificationsOpen
    && !onAgentsHome
    && !onAgentsRoomReady
    && !inlineDecision
    && !onAppsNonDecision
    && !maskedByActionToast
      ? approvalToast
      : null
  // Each keeps its words while it fades out, an ordinary one also while a decision takes its place.
  const approval = useLeavingToast(shownApprovalToast)
  const ordinary = useLeavingToast(!shownApprovalToast && toast ? toast : null)
  const approvalTask = approval.toast?.sessionId ? snapshot.tasks.find(task => task.id === approval.toast?.sessionId) : undefined
  const approvalRoomId = approval.toast?.roomId ?? approvalTask?.roomOf?.roomId
  const approvalRoom = approvalRoomId ? snapshot.agentRooms?.find(room => room.id === approvalRoomId) : undefined
  const approvalSpace = approvalRoomId ? 'agents' : approvalTask ? spaceOf(approvalTask) : undefined
  const speakerName = approval.toast?.agentName
  const toastWords = (() => {
    const item = approval.toast
    if (!item) return ''
    if (item.kind === 'room-mention') {
      return speakerName ? SHELL_COPY.roomMentionBy(speakerName) : SHELL_COPY.roomMention
    }
    if (item.kind === 'room-ready') return SHELL_COPY.roomReady
    if (item.kind === 'room-limit') return SHELL_COPY.roomLimit
    if (approvalRoomId) {
      if (item.category === 'problem') return speakerName ? SHELL_COPY.roomFailedBy(speakerName) : SHELL_COPY.roomFailed
      if (item.category === 'decision') return speakerName ? SHELL_COPY.roomDecisionBy(speakerName) : SHELL_COPY.roomDecision
      return SHELL_COPY.roomReady
    }
    if (item.category === 'ready') {
      if (approvalSpace === 'agents') {
        const who = speakerName || (approvalTask?.personal ? item.sessionTitle || approvalTask.title : undefined)
        return who ? SHELL_COPY.agentReplied(who) : SHELL_COPY.otherTopicReady
      }
      return SHELL_COPY.otherSessionReady
    }
    if (item.category === 'problem') {
      return approvalSpace === 'agents' ? SHELL_COPY.otherTopicFailed : SHELL_COPY.otherSessionFailed
    }
    return approvalSpace === 'agents' ? SHELL_COPY.otherTopic : SHELL_COPY.otherSession
  })()
  const toastTitle = approvalRoom?.title || approval.toast?.sessionTitle || approvalTask?.title
  const toastDetail = approval.toast ? notificationDescription(approval.toast) : ''
  const hideRedundantTitle = Boolean(
    !approvalRoomId
    && approval.toast?.category === 'ready'
    && approvalSpace === 'agents'
    && toastTitle
    && toastWords.startsWith(toastTitle),
  )
  const hideRedundantDetail = Boolean(
    !approval.toast
    || toastDetail === toastWords
    || approval.toast.kind === 'room-mention'
    || approval.toast.kind === 'room-ready'
    || approval.toast.kind === 'room-limit'
    || (!approval.toast.endReason && approval.toast.kind === 'completed'),
  )
  const toastSubParts = [hideRedundantTitle ? '' : toastTitle, hideRedundantDetail ? '' : toastDetail, approval.toast?.projectName].filter(
    Boolean,
  )
  const toastSubtitle = toastSubParts.join(' · ')
  const toastExcerpt = approval.toast?.excerpt
  const toastGlyph =
    approval.toast?.kind === 'room-mention'
      ? AtSign
      : approval.toast?.kind === 'room-ready'
        ? MessagesSquare
        : approval.toast?.category === 'problem'
          ? CircleAlert
          : approval.toast?.category === 'ready'
            ? CheckCircle2
            : Hand
  const extraQueued = Math.max(0, attentionQueueCount - 1)
  const deletionListed = snapshot.tasks.some(task => task.id === deleting?.id)
  return (
    <>
      {shell.evidence && (
        <SessionEvidence key={JSON.stringify(shell.evidence)} shell={{ ...shell, ...shell.leaving }} selection={shell.evidence} />
      )}
      {shell.projectBrowserVisible && (
        <Dialog
          open
          size="xl"
          title={PROJECT_WORK_COPY.codeProjectTitle}
          className="code-project-browser"
          onClose={shell.closeProjectBrowser}>
          <ProjectWork shell={shell} />
        </Dialog>
      )}
      {commandOpen && !shell.layer && <ShellPalette shell={shell} />}
      <UsageSurface
        snapshot={snapshot}
        access={access}
        phone={shell.phone}
        offline={shell.connection === 'offline' || shell.connection === 'reconnecting'}
      />
      {/* Bound to the Host that started them, whichever workbench asked: drawn once, by the page's own shell. */}
      {!shell.layer && <LoginTerminalDialog />}
      {snapshot.catalog?.features?.terminal === true && <FillTerminalDialog {...detachedWorkspace(snapshot.catalog)} />}
      {!shell.layer && <RunOutputDialog />}
      {shortcutsOpen && (
        <ShortcutsOverlay
          spaces={shell.entries.includes('agents')}
          onClose={() => {
            setShortcutsOpen(false)
            // The dialog gives the focus back to where it was; opened from nowhere in particular, it lands in the input.
            requestAnimationFrame(() => {
              if (route.entry === 'sessions' && (document.activeElement === null || document.activeElement === document.body))
                composerRef.current?.focus({ preventScroll: true })
            })
          }}
          onSettings={
            settingsSections(snapshot, access, shell.remoteControl !== null).includes('shortcuts')
              ? () => {
                  setShortcutsOpen(false)
                  openSettings('shortcuts')
                }
              : undefined
          }
        />
      )}
      {shell.editingProject && (
        <EditProjectDialog
          key={shell.editingProject.id}
          project={shell.editingProject}
          snapshot={snapshot}
          canAddFolders={shell.canAddFolders}
          onChanged={() => {
            void refresh()
          }}
          onClose={shell.closeProjectEditor}
        />
      )}
      {shell.remoteFolderDialog && shell.remoteControl && (
        <RemoteFolderDialog
          hostId={snapshot.host.hostId}
          remote={shell.remoteControl}
          computerName={shell.computer}
          onClose={shell.closeRemoteFolderDialog}
          onAdded={shell.onRemoteFolderAdded}
        />
      )}
      {shell.remoteRestartBusy && shell.remoteControl && (
        <ConfirmDialog
          title={TOAST_COPY.busyRestartTitle(shell.computer)}
          message={TOAST_COPY.busyRestartMessage(
            shell.remoteRestartBusy.running,
            shell.remoteRestartBusy.waiting,
            shell.remoteRestartBusy.terminals,
          )}
          confirmLabel={TOAST_COPY.busyRestartConfirm}
          danger
          onClose={() => {
            shell.setRemoteRestartBusy(null)
          }}
          onConfirm={async () => {
            await shell.restartRemoteHost(true)
          }}
        />
      )}
      {renaming && (
        <PromptDialog
          title={SHELL_COPY.renameSession}
          label={SHELL_COPY.sessionName}
          initial={renaming.title}
          maxLength={120}
          onClose={() => {
            setRenaming(null)
          }}
          onSubmit={async title => {
            try {
              await shell.api<unknown>(`tasks/${encodeURIComponent(renaming.id)}`, { method: 'PATCH', body: { title } })
            } catch (cause) {
              throw new MessageError(errorMessage(cause))
            }
            await refresh()
          }}
        />
      )}
      <ItemJoinDialog shell={shell} />
      <AgentHandoffDialog shell={shell} />
      {tagging && (
        <SessionTagsDialog
          task={tagging}
          known={knownTags(snapshot.tasks)}
          phone={shell.phone}
          onClose={() => {
            setTagging(null)
          }}
          onSave={async tags => {
            try {
              await shell.api<unknown>(`tasks/${encodeURIComponent(tagging.id)}`, { method: 'PATCH', body: { tags } })
            } catch (cause) {
              throw new MessageError(errorMessage(cause))
            }
            await refresh()
          }}
        />
      )}
      {deleting && (
        <DeleteSessionDialog
          key={JSON.stringify([snapshot.host?.hostId, snapshot.device.id, deleting.id])}
          task={deleting}
          authority={JSON.stringify([snapshot.device.dataScope, [...access.scopes].toSorted()])}
          missingFromCompleteList={snapshot.tasksComplete === true && !deletionListed}
          harnesses={snapshot.catalog?.harnesses ?? []}
          defaultClean={snapshot.catalog?.worktreeCleanup?.autoCleanPristineOnDelete !== false}
          canCheckOutputs={
            snapshot.catalog?.features?.changes === true
            && access.scopes.has('run')
            && readsProjectFiles(snapshot.device.dataScope)
            && deleting.mode !== 'chat'
            && !deleting.personal
            && !(deleting.worktree?.removed && !deleting.worktrees?.some(slot => !slot.removed))
            && deletionListed
          }
          canCheckWorktrees={
            access.scopes.has('run') && readsProjectFiles(snapshot.device.dataScope) && !deleting.personal && deletionListed
          }
          onDeletingChange={active => {
            markDeletingSession(deleting.id, active)
          }}
          onClose={() => {
            setDeleting(null)
          }}
          onDeleted={async result => {
            markSessionDeleted(deleting.id)
            setStopped(previous => {
              if (!previous.has(deleting.id)) return previous
              const next = new Map(previous)
              next.delete(deleting.id)
              return next
            })
            shell.harness.forgetSession(deleting.id)
            // Still open here: the Host's own report of the deletion may have closed it already, and pressing 新会话
            // on 新会话 would start that draft over.
            if (deleting.id === draftSessionId.current) choose(null)
            // Leaving it saved its text; the session is gone, so the text goes too.
            sessionDrafts.current.remove(deleting.id)
            setToast(deleteSessionToast(result))
            await refresh()
          }}
        />
      )}
      {removingWorktree && (
        <RemoveWorktreeDialog
          target={{ kind: 'session', sessionId: removingWorktree.id }}
          title={removingWorktree.title || SHELL_COPY.untitled}
          onClose={() => {
            setRemovingWorktree(null)
          }}
          onRemoved={result => {
            setToast({ text: removalWords(result), tone: 'ok' })
            void refresh()
          }}
          onBatchRemoved={result => {
            setToast({ text: batchRemovalWords(result), tone: 'ok' })
            void refresh()
          }}
        />
      )}
      {shell.catalog?.features?.collaborationReceipts && <ReceiptRecovery shell={shell} />}
      {(approval.toast || ordinary.toast) && <ToastClearance route={route} />}
      {ordinary.toast && (
        <Toast
          key={ordinary.toast.key}
          className="toast"
          tone={ordinary.toast.message.tone === 'error' ? 'error' : 'neutral'}
          leaving={ordinary.leaving}
          onDismiss={dropToast}>
          {ordinary.toast.message.text}
        </Toast>
      )}
      {approval.toast && (
        <Toast
          key={approval.toast.eventId}
          className="toast"
          tone={approval.toast.category === 'problem' ? 'error' : 'neutral'}
          // A failure elsewhere stays until it is closed or opened, as any failure toast does; @mentions linger slightly longer.
          duration={
            approval.toast.kind === 'room-mention'
              ? 9000
              : approval.toast.category === 'ready'
                ? 7000
                : approval.toast.category === 'problem'
                  ? null
                  : 10_000
          }
          leaving={approval.leaving}
          onDismiss={() => {
            if (approval.toast) dismissApprovalToast(approval.toast.eventId)
          }}>
          <div
            className="attention-toast-content"
            data-attention-category={approval.toast.category}
            data-attention-kind={approval.toast.kind}
            data-multiline={toastSubtitle || toastExcerpt ? '' : undefined}>
            <span
              className="attention-toast-icon"
              data-category={approval.toast.category}
              data-kind={approval.toast.kind}
              aria-hidden="true">
              <Icon icon={toastGlyph} size={14} />
            </span>
            <span className="attention-toast-text">
              <span className="attention-toast-headline">{toastWords}</span>
              {toastSubtitle && <span className="attention-toast-sub">{toastSubtitle}</span>}
              {toastExcerpt && <span className="attention-toast-excerpt">{toastExcerpt}</span>}
            </span>
            <span className="attention-toast-actions">
              {extraQueued > 0 && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    dismissApprovalToast()
                    triggerNotificationCenter()
                  }}>
                  {TOAST_COPY.more(extraQueued)}
                </Button>
              )}
              <Button
                size="xs"
                variant="secondary"
                className="attention-toast-cta"
                onClick={() => {
                  if (!approval.toast) return
                  markNotificationRead(approval.toast.eventId)
                  const { sessionId, approvalId, targetId } = approval.toast
                  const roomId = approval.toast.roomId ?? approvalTask?.roomOf?.roomId
                  if (roomId && shell.entries.includes('agents')) {
                    const decision =
                      sessionId && approval.toast.category === 'decision' ? { sessionId, ...(approvalId ? { approvalId } : {}) } : undefined
                    const focusMessageId = !approvalId && targetId?.startsWith('rmsg_') ? targetId : undefined
                    shell.openAgentRoom(roomId, decision, focusMessageId)
                  } else if (sessionId && approvalId) {
                    shell.openApproval(sessionId, approvalId)
                  } else if (sessionId) {
                    choose(sessionId)
                  }
                  dismissApprovalToast(approval.toast.eventId)
                }}>
                {notificationActionLabel(approval.toast.category)}
              </Button>
              {approval.toast.category !== 'problem' && (
                <IconButton
                  size="xs"
                  label={TOAST_COPY.dismiss}
                  icon={CloseGlyph}
                  onClick={() => {
                    if (approval.toast) dismissApprovalToast(approval.toast.eventId)
                  }}
                />
              )}
            </span>
          </div>
        </Toast>
      )}
    </>
  )
}
