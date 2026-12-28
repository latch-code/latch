import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AppSnapshot, HostUiMode } from '@latch-code/protocol'
import {
  Button,
  ButtonLink,
  CopyButton,
  Hint,
  Icon,
  IconButton,
  Popover,
  RefreshGlyph,
  Spinner,
  TerminalGlyph,
  useLayerClose,
  useLayerOpen,
} from '@latch-code/ui'
import { errorMessage, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import {
  PAGE_BUILD,
  buildStatus,
  buildStatusWords,
  harnessUpdateItems,
  oldHostWords,
  readServedBuild,
  shortBuild,
  type BuildStatus,
  type HarnessUpdateItem,
} from '../core/build.ts'
import { useShellUpdates } from '../core/shellUpdates.ts'
import { UPDATE_COPY, releasePage, type UpdateActions } from '../core/appUpdate.ts'
import { currentShell } from '../core/shell.ts'
import type { UpdateView } from '../core/shell.ts'
import { AppUpdate } from './AppUpdate.tsx'
import { MarkTile } from '../components/BrandTile.tsx'
import { fillRefusal } from '../panel/terminal/fill.ts'
import { DetachedPlace } from '../panel/terminal/fills.ts'
import { commandRuns, useCommandRuns, type CommandRuns, type RunPlace } from '../panel/terminal/runs.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { detachedWorkspace } from './detached.ts'
import { defineCopy } from '../core/i18n.ts'
import { useDelayedFlag } from '../hooks/useSteady.ts'

const COPY = defineCopy(
  {
    check: '检查更新',
    checking: '正在检查',
    current: '已是最新',
    build: (build: string) => `构建 ${build}`,
    development: '开发运行',
    noBuild: '无构建号',
    failed: '未能检查',
    page: '有新版页面',
    reload: '重新载入',
    updateVersion: (version: string) => `Latch ${version} 可更新`,
    update: 'Latch 有更新',
    view: '查看',
    confirm: '确认',
    restartHelp: '怎么重启',
    restart: '重启 Latch',
    harnesses: 'Harness',
    manage: '设置',
    needsUpgrade: '需要升级',
    needsConfirm: '需要确认',
    programMoved: '命令找到了另一个程序',
    copyUpdate: '复制升级命令',
    openHarness: (name: string) => `在设置中打开 ${name}`,
    run: '更新',
    runOne: (name: string) => `更新 ${name}`,
    running: '正在更新',
    runAll: '全部更新',
    notRun: '没有开始更新',
    notUpdated: '未能更新',
    viewOutput: '查看输出',
  },
  {
    check: 'Check for updates',
    checking: 'Checking…',
    current: 'Up to date',
    build: (build: string) => `Build ${build}`,
    development: 'Development build',
    noBuild: 'No build number',
    failed: 'Couldn’t check for updates',
    page: 'New page version',
    reload: 'Reload',
    updateVersion: (version: string) => `Latch ${version} available`,
    update: 'Latch update available',
    view: 'View',
    confirm: 'Confirm',
    restartHelp: 'How to restart',
    restart: 'Restart Latch',
    harnesses: 'Harnesses',
    manage: 'Settings',
    needsUpgrade: 'Update required',
    needsConfirm: 'Needs confirmation',
    programMoved: 'Command points to a different binary',
    copyUpdate: 'Copy update command',
    openHarness: (name: string) => `Open ${name} in Settings`,
    run: 'Update',
    runOne: (name: string) => `Update ${name}`,
    running: 'Updating',
    runAll: 'Update all',
    notRun: 'Didn’t start the update',
    notUpdated: 'Didn’t update',
    viewOutput: 'View output',
  },
)

/**
 * The served build and external Harness updates, read once per page/Host and again on every click, shared by every
 * 检查更新 on the page (the sidebar's foot in both places, the rail and the top bar), so one read answers all of them.
 */
let state: { served: string | null | undefined; checking: boolean; harnessChecking: boolean } = {
  served: undefined,
  checking: false,
  harnessChecking: false,
}
let readOnce = false
const readHarnessHosts = new Set<string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function set(next: Partial<typeof state>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

async function checkHarnesses(api: HostApi, recheck: boolean, refresh: () => Promise<unknown>) {
  await api(recheck ? 'agents' : 'agents?recheck=0')
  // Background startup check (`recheck=0`) only reads cached Harness state; avoid triggering a duplicate full snapshot sync.
  if (recheck) await refresh()
}

async function recheck(options?: {
  alsoApp?: (() => Promise<unknown>) | undefined
  harnesses?: { api: HostApi; recheck: boolean; refresh: () => Promise<unknown> } | undefined
}) {
  if (state.checking || state.harnessChecking) return
  set({ checking: true, harnessChecking: Boolean(options?.harnesses) })
  const [served] = await Promise.all([
    readServedBuild(),
    options?.alsoApp?.().catch(() => {}),
    options?.harnesses
      ? checkHarnesses(options.harnesses.api, options.harnesses.recheck, options.harnesses.refresh).catch(() => {})
      : undefined,
  ])
  set({ served, checking: false, harnessChecking: false })
}

let afterRunChecks = 0

/**
 * After an update ran: read the Harnesses again even while another check is out, so this one is never dropped. Resolves
 * with the keys the Host still lists as needing an update, from its own answer rather than the page's next render.
 * A moved binary did change on disk and now needs confirmation rather than retry output.
 */
async function recheckAfterRun(api: HostApi, refresh: () => Promise<unknown>, keys: readonly string[]): Promise<readonly string[]> {
  afterRunChecks++
  set({ harnessChecking: true })
  try {
    await api('agents')
    const snapshot = await api<AppSnapshot>('snapshot')
    const left = new Set(
      harnessUpdateItems(snapshot.catalog?.harnesses)
        .filter(item => item.kind !== 'moved')
        .map(item => item.id),
    )
    await refresh()
    return keys.filter(key => left.has(key))
  } finally {
    afterRunChecks--
    if (afterRunChecks === 0) set({ harnessChecking: false })
  }
}

async function recheckHarnessesOnce(api: HostApi, refresh: () => Promise<unknown>) {
  if (state.checking || state.harnessChecking) return
  set({ harnessChecking: true })
  await checkHarnesses(api, false, refresh).catch(() => {})
  set({ harnessChecking: false })
}

/** 重启 Latch as the banner and the update popover offer it: main's own rules decide, and its refusal is the toast. */
export function restartLatch(shell: Pick<ShellState, 'lifecycle' | 'setToast'>) {
  void shell.lifecycle.restartHost().then(message => {
    if (message) shell.setToast({ text: message, tone: 'error' })
  })
}

/**
 * 检查更新: a refresh glyph that compares this page's build with the one the Host serves now and the one it started
 * beside, asks the desktop app's own updater, and for an admin device also checks saved external Harnesses. Spinning
 * while it checks, an amber dot when something newer or actionable is ready; the click checks again and opens what can
 * be done about it, under each action's own rules.
 */
function UpdateCheck({
  hostId,
  hostBuild,
  apiVersion,
  uiMode,
  remote = false,
  computer,
  headless = false,
  canRemoteRestart = false,
  harnesses,
  editableHarnesses = false,
  refresh,
  runPlace,
  restart,
  openAbout,
  openHarnesses,
  openAgent,
  tipSide,
}: {
  hostId?: string | undefined
  /** `AppSnapshot.build`: the page that was beside the Host when it started. */
  hostBuild: string | undefined
  apiVersion?: number | undefined
  uiMode?: HostUiMode | undefined
  remote?: boolean | undefined
  /** The computer's name for the old-Host words (`computerLabel`). */
  computer: string
  headless?: boolean | undefined
  canRemoteRestart?: boolean | undefined
  harnesses: readonly HarnessUpdateItem[]
  /** At least one saved, enabled external Harness can be checked by this admin device. */
  editableHarnesses?: boolean | undefined
  refresh?: (() => Promise<unknown>) | undefined
  /** The project whose terminals run 「更新」. */
  runPlace?: RunPlace | undefined
  /** Only the Latch app on that Mac restarts its Host. */
  restart?: (() => void) | undefined
  /** Settings › 关于, where the desktop app's own update moves on. */
  openAbout?: (() => void) | undefined
  /** Settings › Harness, where every external Harness is managed. */
  openHarnesses?: (() => void) | undefined
  /** Settings › Harness › `<id>`, for confirming a moved binary or inspecting a Harness. */
  openAgent?: ((id: string) => void) | undefined
  tipSide?: 'top' | 'bottom' | 'right' | undefined
}) {
  const api = useApi()
  const { served, checking, harnessChecking } = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  )
  const updates = useShellUpdates()
  const view = updates.view
  const app =
    view && view.state !== 'unsupported' ? { state: view.state, version: view.release?.version, failed: view.failure?.stage } : null
  useEffect(() => {
    const canAskHarnesses = Boolean(editableHarnesses && refresh && hostId && !readHarnessHosts.has(hostId))
    if (!readOnce) {
      readOnce = true
      if (canAskHarnesses && hostId) readHarnessHosts.add(hostId)
      void recheck({
        harnesses: canAskHarnesses && refresh ? { api, recheck: false, refresh } : undefined,
      })
      return
    }
    if (canAskHarnesses && hostId && refresh) {
      readHarnessHosts.add(hostId)
      void recheckHarnessesOnce(api, refresh)
    }
  }, [api, editableHarnesses, hostId, refresh])
  const status = buildStatus({ page: PAGE_BUILD, host: hostBuild, served, checking, harnessChecking, app, apiVersion, uiMode, remote })
  const words = buildStatusWords(status, harnesses)
  // The check every page load makes answers at once: only one that takes a while turns the glyph.
  const slowCheck = useDelayedFlag(status.kind === 'checking', 300)
  return (
    <Popover
      label={COPY.check}
      side="auto"
      align="end"
      size={harnesses.length > 0 || status.kind === 'app' ? 'md' : 'sm'}
      onOpenChange={open => {
        // While an update is running, keep its rows and 「查看输出」 reachable instead of probing binaries mid-upgrade.
        if (open && !commandRuns.anyRunning(api))
          void recheck({
            alsoApp: app ? () => updates.check() : undefined,
            harnesses: editableHarnesses && refresh ? { api, recheck: true, refresh } : undefined,
          })
      }}
      trigger={props => (
        <IconButton
          {...props}
          className="update-check"
          label={COPY.check}
          icon={RefreshGlyph}
          tipSide={tipSide}
          tooltip={words.tooltip}
          busy={slowCheck}
          {...(words.dot ? { badge: <span className="icon-dot" /> } : {})}
        />
      )}>
      <UpdateCheckBody
        status={status}
        appUpdate={view && app ? { view, actions: updates } : undefined}
        computer={computer}
        headless={headless}
        canRemoteRestart={canRemoteRestart}
        harnesses={harnesses}
        refresh={refresh}
        runPlace={runPlace}
        restart={restart}
        openAbout={openAbout}
        openHarnesses={openHarnesses}
        openAgent={openAgent}
      />
    </Popover>
  )
}

type RunnableItem = Exclude<HarnessUpdateItem, { kind: 'moved' }> & { command: string }

/** A row 「更新」 can run: a command the Host derived from the preset and install layout, typed in whole as one line. */
function runnable(item: HarnessUpdateItem): item is RunnableItem {
  return item.kind !== 'moved' && item.command !== undefined && fillRefusal(item.command) === undefined
}

/** The commands as one line, each once: two definitions of one program share its update command. */
function updateLine(items: readonly RunnableItem[]): string {
  return [...new Set(items.map(item => item.command))].join('; ')
}

/**
 * Asks the Host to run its own derived update commands in one new Latch terminal of the default project, out of view,
 * one after another (so a failed one does not keep the rest from running), then reads the Harnesses again: a row that
 * updated goes, one that did not says so and keeps the output.
 */
function runUpdates(
  api: HostApi,
  runs: CommandRuns,
  place: RunPlace,
  items: readonly RunnableItem[],
  refresh: (() => Promise<unknown>) | undefined,
): Promise<void> {
  const keys = items.map(item => item.id)
  return runs.run(api, {
    place,
    title: items.map(item => item.name).join(', '),
    keys,
    onFinished: async started => (refresh ? recheckAfterRun(api, refresh, started) : started),
  })
}

/** 「更新」 or 「全部更新」: busy from the press until the command is over, and the reason when it did not start. */
function RunButton({
  label,
  name,
  command,
  busy,
  start,
}: {
  label: string
  name: string
  /** The exact line it runs, shown on hover before the press. */
  command: string
  busy: boolean
  start: () => Promise<void>
}) {
  const [failed, setFailed] = useState<string>()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return (
    <>
      <Button
        size="xs"
        aria-label={name}
        loading={busy}
        loadingLabel={COPY.running}
        tooltip={failed ?? command}
        onClick={() => {
          setFailed(undefined)
          start().catch((cause: unknown) => {
            if (mounted.current) setFailed(errorMessage(cause) || COPY.notRun)
          })
        }}>
        {label}
      </Button>
      {failed && (
        <span className="update-check-run-failed" role="status">
          {COPY.notRun}
        </span>
      )}
    </>
  )
}

/** A row's 「更新」: busy from the press until the Harnesses were read again, then its output if it did not update. */
interface RowRun {
  command: string
  busy: boolean
  failed: boolean
  /** A terminal holds the run: 「查看输出」 shows it. */
  viewable: boolean
  view: () => void
  start: () => Promise<void>
}

function HarnessUpdateRow({
  item,
  openAgent,
  run,
}: {
  item: HarnessUpdateItem
  openAgent?: ((id: string) => void) | undefined
  /** Present where this device may run the row's command in a Latch terminal. */
  run?: RowRun | undefined
}) {
  const close = useLayerClose()
  const flag = run?.failed
    ? COPY.notUpdated
    : item.kind === 'outdated'
      ? COPY.needsUpgrade
      : item.kind === 'moved'
        ? COPY.needsConfirm
        : undefined
  const meta = item.kind === 'outdated' ? item.need : item.kind === 'moved' ? COPY.programMoved : `${item.current} → ${item.latest}`
  const text = (
    <>
      <span className="update-check-item-head">
        <span className="update-check-title">
          <VisibleText text={item.name} />
        </span>
        {flag && (
          <span className="update-check-flag" data-failed={run?.failed ? 'true' : undefined}>
            {flag}
          </span>
        )}
      </span>
      <span className="update-check-meta">{meta}</span>
    </>
  )
  return (
    <div className="update-check-item">
      <MarkTile mark={item.mark} cold={item.kind !== 'update'} size={16} />
      {openAgent ? (
        <button
          type="button"
          className="update-check-item-main"
          aria-label={COPY.openHarness(item.name)}
          onClick={() => {
            close()
            openAgent(item.id)
          }}>
          {text}
        </button>
      ) : (
        <div className="update-check-item-main">{text}</div>
      )}
      {item.kind !== 'moved' && item.command ? (
        <span className="command-actions">
          {/* Beside 「更新」 the copy waits for hover or focus; where nothing runs here, it is the action. */}
          <span className="update-check-copy" data-quiet={run ? 'true' : undefined}>
            <CopyButton text={item.command} label={COPY.copyUpdate} size="xs" />
          </span>
          {run?.viewable && (
            <IconButton
              size="xs"
              icon={TerminalGlyph}
              label={COPY.viewOutput}
              onClick={() => {
                close()
                run.view()
              }}
            />
          )}
          {run && <RunButton label={COPY.run} name={COPY.runOne(item.name)} command={run.command} busy={run.busy} start={run.start} />}
        </span>
      ) : openAgent ? (
        <Button
          size="xs"
          onClick={() => {
            close()
            openAgent(item.id)
          }}>
          {item.kind === 'moved' ? COPY.confirm : COPY.view}
        </Button>
      ) : null}
    </div>
  )
}

/** What was found, for Latch itself and any actionable external Harnesses. */
export function UpdateCheckBody({
  status,
  appUpdate,
  computer,
  headless = false,
  canRemoteRestart = false,
  harnesses = [],
  refresh,
  runPlace,
  restart,
  openAbout,
  openHarnesses,
  openAgent,
}: {
  status: BuildStatus
  /** The desktop app's updater, where this is the Latch app of a signed release: its release is moved on right here. */
  appUpdate?: { view: UpdateView; actions: Pick<UpdateActions, 'check' | 'download' | 'install' | 'cancelWaiting'> } | undefined
  computer: string
  headless?: boolean | undefined
  canRemoteRestart?: boolean | undefined
  harnesses?: readonly HarnessUpdateItem[] | undefined
  /** Reads the Host's catalog again, after an update ran. */
  refresh?: (() => Promise<unknown>) | undefined
  /** The project whose terminals run 「更新」, out of view. */
  runPlace?: RunPlace | undefined
  restart?: (() => void) | undefined
  openAbout?: (() => void) | undefined
  openHarnesses?: (() => void) | undefined
  openAgent?: ((id: string) => void) | undefined
}) {
  const close = useLayerClose()
  // Only where this Mac's desktop has Latch's terminals (the devices the Host lets use them); elsewhere only copy.
  const place = useContext(DetachedPlace) === undefined ? undefined : runPlace
  const runs = useCommandRuns()
  const api = useApi()
  const ready = place === undefined ? [] : harnesses.filter(runnable)
  const all = ready.length >= 2 ? ready : undefined
  const runOf = (item: HarnessUpdateItem): RowRun | undefined =>
    place !== undefined && runnable(item)
      ? {
          command: item.command,
          busy: runs.running(api, item.id),
          failed: runs.failed(api, item.id),
          viewable: runs.viewable(api, item.id),
          view: () => runs.reveal(api, item.id),
          start: () => runUpdates(api, runs, place, [item], refresh),
        }
      : undefined
  const layerOpen = useLayerOpen()
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!layerOpen || !bodyRef.current) return
    const popover = bodyRef.current.closest<HTMLElement>('.ui-popover')
    if (!popover || popover.contains(document.activeElement)) return
    const control = popover.querySelector<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
    )
    ;(control ?? popover).focus({ preventScroll: true })
  }, [layerOpen, status.kind, harnesses.length, appUpdate?.view.state])
  const row = (
    title: string,
    meta?: string,
    action?: { label: string; run: () => void },
    withRef = true,
    link?: { label: string; href: string },
  ) => (
    <div ref={withRef ? bodyRef : undefined} className="update-check-body" role="status">
      <span className="update-check-text">
        <span className="update-check-title">{title}</span>
        {meta && <span className="update-check-meta">{meta}</span>}
      </span>
      {link && (
        <ButtonLink size="xs" variant="ghost" href={link.href} target="_blank" rel="noreferrer">
          {link.label}
        </ButtonLink>
      )}
      {action && (
        <Button
          size="xs"
          onClick={() => {
            close()
            action.run()
          }}>
          {action.label}
        </Button>
      )}
    </div>
  )
  const stacked = harnesses.length > 0
  const latch = (() => {
    switch (status.kind) {
      case 'checking':
        return (
          <div ref={stacked ? undefined : bodyRef} className="update-check-body" role="status">
            <Spinner size={14} />
            <span className="update-check-title">{COPY.checking}</span>
          </div>
        )
      case 'current':
        // The version this app runs was a release: what it changed is one click away, on its public page.
        return row(
          COPY.current,
          COPY.build(shortBuild(status.build)),
          undefined,
          !stacked,
          appUpdate ? { label: UPDATE_COPY.changelog, href: releasePage(appUpdate.view.appVersion) } : undefined,
        )
      case 'dev':
        return row(COPY.development, COPY.noBuild, undefined, !stacked)
      case 'failed':
        return row(COPY.failed, COPY.build(shortBuild(status.build)), undefined, !stacked)
      case 'page':
        return row(
          COPY.page,
          undefined,
          {
            label: COPY.reload,
            run: () => {
              window.location.reload()
            },
          },
          !stacked,
        )
      case 'app':
        if (appUpdate)
          return (
            <AppUpdate view={appUpdate.view} actions={appUpdate.actions} openAbout={openAbout} rootRef={stacked ? undefined : bodyRef} />
          )
        return row(
          status.version ? COPY.updateVersion(status.version) : COPY.update,
          undefined,
          openAbout ? { label: COPY.view, run: openAbout } : undefined,
          !stacked,
        )
      case 'host': {
        const words = oldHostWords(computer, Boolean(restart) && !canRemoteRestart, { headless, canRemoteRestart })
        return (
          <div ref={stacked ? undefined : bodyRef} className="update-check-body" role="status">
            <span className="update-check-text">
              <span className="update-check-title">{words.title}</span>
              {!restart && (
                <Hint inline lead={<Icon icon={RefreshGlyph} size={12} />} label={words.label} moreLabel={COPY.restartHelp}>
                  {words.detail}
                </Hint>
              )}
            </span>
            {restart && (
              <Button
                size="xs"
                onClick={() => {
                  close()
                  restart()
                }}>
                {COPY.restart}
              </Button>
            )}
          </div>
        )
      }
    }
  })()
  if (!stacked) return latch
  return (
    <div ref={bodyRef} className="update-check-stack">
      {latch}
      <div className="update-check-harnesses" role="region" aria-label={COPY.harnesses}>
        <div className="update-check-section-head">
          <span className="update-check-section-title">{COPY.harnesses}</span>
          <span className="update-check-section-actions">
            {openHarnesses && (
              <button
                type="button"
                className="update-check-link"
                onClick={() => {
                  close()
                  openHarnesses()
                }}>
                {COPY.manage}
              </button>
            )}
            {all && place !== undefined && (
              <RunButton
                label={COPY.runAll}
                name={COPY.runAll}
                command={updateLine(all)}
                busy={all.some(item => runs.running(api, item.id))}
                start={() => runUpdates(api, runs, place, all, refresh)}
              />
            )}
          </span>
        </div>
        <div className="update-check-list">
          {harnesses.map(item => (
            <HarnessUpdateRow key={item.id} item={item} openAgent={openAgent} run={runOf(item)} />
          ))}
        </div>
      </div>
    </div>
  )
}

/** 检查更新 as the shell draws it, wherever its foot, rail or top bar is. */
export function ShellUpdateCheck({ shell, tipSide }: { shell: ShellState; tipSide?: 'top' | 'bottom' | 'right' | undefined }) {
  const canManageHarnesses = shell.entries.includes('settings') && shell.access.admin && shell.snapshot.catalog !== undefined
  const catalogHarnesses = shell.snapshot.catalog?.harnesses
  const harnesses = harnessUpdateItems(catalogHarnesses, canManageHarnesses)
  const editableHarnesses = Boolean(canManageHarnesses && catalogHarnesses?.some(item => item.editable))
  const catalog = shell.snapshot.catalog
  const listed =
    canManageHarnesses && catalogHarnesses
      ? harnesses
          .filter(item => item.kind !== 'moved')
          .map(item => item.id)
          .join('\n')
      : undefined
  // A failed run whose Harness a later check no longer lists did update after all: its kept terminal goes.
  useEffect(() => {
    if (listed !== undefined) commandRuns.settle(shell.api, listed ? listed.split('\n') : [])
  }, [shell.api, listed])
  return (
    <UpdateCheck
      hostId={shell.snapshot.instanceId}
      hostBuild={shell.snapshot.build}
      apiVersion={shell.snapshot.apiVersion}
      uiMode={shell.snapshot.uiMode}
      remote={Boolean(currentShell()?.remote)}
      computer={shell.computer}
      headless={shell.headless}
      canRemoteRestart={shell.remoteControl !== null}
      harnesses={harnesses}
      editableHarnesses={editableHarnesses}
      refresh={shell.refresh}
      runPlace={catalog ? detachedWorkspace(catalog) : undefined}
      restart={shell.shellHost ? () => restartLatch(shell) : shell.remoteControl ? () => void shell.restartRemoteHost() : undefined}
      openAbout={() => shell.openSettings('about')}
      openHarnesses={canManageHarnesses ? () => shell.openSettings('engines') : undefined}
      openAgent={canManageHarnesses ? id => shell.openAgentPage({ kind: 'agent', id }) : undefined}
      tipSide={tipSide}
    />
  )
}
