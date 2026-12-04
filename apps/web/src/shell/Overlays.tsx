import { SHELL_COPY } from './copy.ts'
import { agentsOverview, OVERVIEW_ROWS } from '../agents/roster.ts'
import { useLayoutEffect, useState } from 'react'
import { readsProjectFiles } from '@latch-code/protocol'
import { api, errorMessage, MessageError } from '../core/api.ts'
import { ShellPalette } from '../palette/ShellPalette.tsx'
import { PromptDialog } from '../components/overlays.tsx'
import { toolRowId } from '../conversation.ts'
import { DeleteSessionDialog } from '../components/DeleteSessionDialog.tsx'
import { Button, Toast } from '@latch-code/ui'
import { settingsSections } from '../settings/SettingsPage.tsx'
import { ShortcutsOverlay } from './ShortcutsOverlay.tsx'
import { UsageSurface } from '../usage/UsageSurface.tsx'
import { LoginTerminalDialog } from '../panel/terminal/LoginTerminalDialog.tsx'
import { FillTerminalDialog } from '../panel/terminal/FillTerminalDialog.tsx'
import { EditProjectDialog } from '../components/EditProjectDialog.tsx'
import { RemoveWorktreeDialog, removalWords } from '../components/RemoveWorktreeDialog.tsx'
import { knownTags, SessionTagsDialog } from '../components/SessionTagsDialog.tsx'
import { ItemJoinDialog } from '../board/ItemPageJoin.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { spaceOf } from '../sessions.ts'
import { canDelegate } from '../agents/model.ts'

/**
 * Lifts the window's toast 12 above the composer while one is on screen and not covered, centred on it, so it never lies
 * over the model control or the send button; without one, 12 above a phone's tab bar while it shows. The toast itself is ignored when asking what covers the composer: a tall one
 * standing at its resting place would otherwise read as covering it and stay there. It tracks the composer's height, which
 * drawers and typing change while a toast shows, and a composer that appears only after the toast does.
 */
function ToastClearance() {
  useLayoutEffect(() => {
    const root = document.documentElement
    const composerInView = (composers: readonly HTMLElement[]) =>
      composers.find(element => {
        const box = element.getBoundingClientRect()
        if (box.height === 0) return false
        const top = document
          .elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          .find(candidate => !candidate.closest('.toast'))
        return top !== undefined && (element.contains(top) || top.contains(element))
      })
    const resized = new ResizeObserver(() => {
      measure()
    })
    let watched: readonly HTMLElement[] = []
    const measure = () => {
      const composers = [...document.querySelectorAll<HTMLElement>('.composer-stack')]
      if (composers.length !== watched.length || composers.some((element, index) => element !== watched[index])) {
        resized.disconnect()
        for (const element of composers) resized.observe(element)
        watched = composers
      }
      const composer = composerInView(composers)
      if (composer) {
        const box = composer.getBoundingClientRect()
        root.style.setProperty('--toast-clearance', `${window.innerHeight - box.top + 12}px`)
        root.style.setProperty('--toast-center', `${box.left + box.width / 2}px`)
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
    // Pages and dialogs that open or close change what is in view without resizing anything.
    const changed = new MutationObserver(() => {
      if (frame === 0)
        frame = requestAnimationFrame(() => {
          frame = 0
          measure()
        })
    })
    changed.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      changed.disconnect()
      resized.disconnect()
      window.removeEventListener('resize', measure)
      root.style.removeProperty('--toast-clearance')
      root.style.removeProperty('--toast-center')
    }
  }, [])
  return null
}

/** What opens over the shell: the palette, the shortcuts, dialogs and toasts. */
/**
 * The window's toast as it is on screen: taken when the controller raises it and kept until its own time has run, so a
 * mouse or focus resting on it holds it, whenever the controller lets it go. A new one replaces it with a fresh time.
 */
function useShownToast<T extends object>(toast: T | null): [{ message: T; key: number } | null, () => void] {
  const [seen, setSeen] = useState(toast)
  const [shown, setShown] = useState<{ message: T; key: number } | null>(toast ? { message: toast, key: 0 } : null)
  if (toast !== seen) {
    setSeen(toast)
    if (toast) setShown(previous => ({ message: toast, key: (previous?.key ?? 0) + 1 }))
  }
  return [shown, () => setShown(null)]
}

export function Overlays({ shell }: { shell: ShellState }) {
  const {
    renaming,
    setRenaming,
    tagging,
    setTagging,
    deleting,
    setDeleting,
    sessionDrafts,
    draftSessionId,
    removingWorktree,
    setRemovingWorktree,
    setToast,
    toast: raisedToast,
    setStopped,
    reading,
    choose,
    approvalToast,
    setApprovalToast,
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
  const [toast, dropToast] = useShownToast(raisedToast)
  // A 总览 already shows what waits in its own place as a card: Code's home for Code's sessions, 我的 Agent's for its topics.
  const toastTask = approvalToast ? snapshot.tasks.find(task => task.id === approvalToast.sessionId) : undefined
  const toastSpace = toastTask ? spaceOf(toastTask) : undefined
  // Only a card that is really in sight stands in for the toast: on a wide window's 总览, among the rows drawn before
  // 「还有 N 件」, and not while the Host withholds the list of Agents.
  const onAgentsHome =
    route.entry === 'agents'
    && route.myAgent === undefined
    && !route.topics
    && !shell.phone
    && snapshot.customAgents !== undefined
    && approvalToast !== null
    && (approvalToast.category === 'ready'
      || agentsOverview(snapshot.tasks, shell.stopping)
        .attention.slice(0, OVERVIEW_ROWS)
        .some(task => task.id === approvalToast.sessionId))
  // Plugin frames turn inert whenever `.ui-toast` shows; only interrupt a plugin frame for a decision waiting on the person.
  const onAppsNonDecision = route.entry === 'apps' && approvalToast?.category !== 'decision'
  const maskedByActionToast = toast !== null && approvalToast?.category !== 'decision'
  const shownApprovalToast =
    approvalToast && !shell.board && !(onAgentsHome && toastSpace === 'agents') && !onAppsNonDecision && !maskedByActionToast
      ? approvalToast
      : null
  const toastWords =
    shownApprovalToast?.category === 'ready'
      ? toastSpace === 'agents'
        ? SHELL_COPY.otherTopicReady
        : SHELL_COPY.otherSessionReady
      : shownApprovalToast?.category === 'problem'
        ? toastSpace === 'agents'
          ? SHELL_COPY.otherTopicFailed
          : SHELL_COPY.otherSessionFailed
        : toastSpace === 'agents'
          ? SHELL_COPY.otherTopic
          : SHELL_COPY.otherSession
  const deletionListed = snapshot.tasks.some(task => task.id === deleting?.id)
  return (
    <>
      {commandOpen && <ShellPalette shell={shell} />}
      <UsageSurface
        snapshot={snapshot}
        access={access}
        phone={shell.phone}
        offline={shell.connection === 'offline' || shell.connection === 'reconnecting'}
      />
      {snapshot.catalog?.features?.terminal === true && <LoginTerminalDialog />}
      {snapshot.catalog?.features?.terminal === true && <FillTerminalDialog {...detachedWorkspace(snapshot.catalog)} />}
      {shortcutsOpen && (
        <ShortcutsOverlay
          spaces={shell.entries.includes('agents')}
          delegate={canDelegate(shell.snapshot, shell.access)}
          onClose={() => {
            setShortcutsOpen(false)
            // The dialog gives the focus back to where it was; opened from nowhere in particular, it lands in the input.
            requestAnimationFrame(() => {
              if (route.entry === 'sessions' && (document.activeElement === null || document.activeElement === document.body))
                composerRef.current?.focus({ preventScroll: true })
            })
          }}
          onSettings={
            settingsSections(snapshot, access).includes('shortcuts')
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
              await api<unknown>(`tasks/${encodeURIComponent(renaming.id)}`, { method: 'PATCH', body: { title } })
            } catch (cause) {
              throw new MessageError(errorMessage(cause))
            }
            await refresh()
          }}
        />
      )}
      <ItemJoinDialog shell={shell} />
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
              await api<unknown>(`tasks/${encodeURIComponent(tagging.id)}`, { method: 'PATCH', body: { tags } })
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
          canCheckOutputs={
            snapshot.catalog?.features?.changes === true
            && access.scopes.has('run')
            && readsProjectFiles(snapshot.device.dataScope)
            && deleting.mode !== 'chat'
            && !deleting.personal
            && !deleting.worktree?.removed
            && deletionListed
          }
          onClose={() => {
            setDeleting(null)
          }}
          onDeleted={async () => {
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
        />
      )}
      {(shownApprovalToast || toast) && <ToastClearance />}
      {shownApprovalToast && (
        <Toast className="toast" duration={null}>
          <span>{toastWords}</span>
          <Button
            variant="ghost"
            onClick={() => {
              choose(shownApprovalToast.sessionId)
              const target = shownApprovalToast.approvalId
                ? snapshot.approvals.find(item => item.id === shownApprovalToast.approvalId)
                : undefined
              if (target) reading.show(target.sessionId, toolRowId(target))
              setApprovalToast(null)
            }}>
            {SHELL_COPY.view}
          </Button>
        </Toast>
      )}
      {!shownApprovalToast && toast && (
        <Toast
          key={toast.key}
          className="toast"
          tone={toast.message.tone === 'error' ? 'error' : 'neutral'}
          {...(toast.message.tone === 'error' ? {} : { duration: 3500 })}
          onDismiss={dropToast}>
          {toast.message.text}
        </Toast>
      )}
    </>
  )
}

/** The project a command typed in outside any session goes to: the Host's default one. */
function detachedWorkspace(catalog: NonNullable<ShellState['snapshot']['catalog']>): { workspaceId: string; unavailable?: string } {
  const workspaceId = catalog.defaults.workspaceId ?? 'default'
  const workspace = catalog.workspaces.find(item => item.id === workspaceId)
  const unavailable = workspace ? workspace.unavailable : SHELL_COPY.defaultFolderMissing
  return { workspaceId, ...(unavailable ? { unavailable } : {}) }
}
