import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { MarketGlyph } from '../shell/railGlyphs.tsx'

import { Button, ICON_STROKE, IconButton, InlineNotice, ChevronLeftGlyph, HistoryGlyph, PlusGlyph, OfflineGlyph } from '@latch-code/ui'
import { storageScope } from '../core/apiHost.ts'
import { sharedKey } from '../core/computers.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { useApi } from '../core/hostScope.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useBackLayer } from '../hooks/backStack.ts'
import { useRowPrefetch } from '../hooks/useRowPrefetch.ts'
import { SettingsHostBar } from '../settings/SettingsHostBar.tsx'
import type { ShellRoute } from '../shell/routes.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { NavTop, shellSidebarLinks, shellSpaces, ShellNewAgent, ShellNavFoot } from '../shell/SpaceNav.tsx'
import { WorkbenchComputer } from '../shell/WorkbenchNav.tsx'
import { AgentsSpaceList } from './AgentsSpaceList.tsx'
import { askDelegateFocus } from './delegateFocus.ts'
import { BotWords } from './BotWords.tsx'
import { useAgentList } from './useAgentData.ts'
import { HelperCreate } from './HelperCreate.tsx'
import { AgentImport } from './AgentTransfer.tsx'
import { AgentChat } from './AgentChat.tsx'
import { AgentWorkbench } from './AgentWorkbench.tsx'
import { AgentsHome } from './AgentsHome.tsx'
import { AgentTopics, hasAgentTopics } from './AgentTopics.tsx'
import { AgentSchedules } from './AgentSchedules.tsx'
import { AgentRoomView } from './rooms/LazyAgentRoom.tsx'
import { findAgent, listedAgents, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { AGENT_SPACE_COPY as COPY } from './spaceCopy.ts'
import { useAgentWrites } from './useAgentWrites.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import { unreachableWords } from './connection.ts'

/**
 * The left of 我的 Agent on wide windows: the sidebar's own top (the switch, 总览, 新建 Agent, 搜索, 更多), the roster
 * and the shared foot.
 */
function AgentsNav({ shell }: { shell: ShellState }) {
  const navRef = useRef<HTMLDivElement>(null)
  useRowPrefetch(navRef, shell.prefetchSession, !shell.phone)
  return (
    <div ref={navRef} className="sidebar-body agents-nav-body agents-sidebar" data-space="agents">
      <NavTop
        snapshot={shell.snapshot}
        spaces={shellSpaces(shell)}
        links={shellSidebarLinks(shell)}
        primary={<ShellNewAgent shell={shell} compact size="sm" className="sidebar-compact-action is-primary" aboveList />}
        onSearch={shell.openSearch}
        drawer={false}
        computerAtFoot
      />
      <AgentsSpaceList shell={shell} />
      {/* The computer stands at the foot, where the sidebar beside a topic has it, so nothing moves between the two. */}
      <div className="sidebar-work-computer">
        <WorkbenchComputer shell={shell} />
      </div>
      <ShellNavFoot shell={shell} />
    </div>
  )
}

const overview: ShellRoute = { entry: 'agents' }

/**
 * 我的 Agent. On desktop (>= 1024px) AppShell keeps the single persistent sidebar in column 1 and AgentsPage renders only
 * the work panel (staying mounted after first visit for zero-jank Code ⇄ 我的 Agent switching). On tablets it keeps the
 * inline roster beside the work panel; on phones the roster is the root page with pushed sections over it.
 */
export const AgentsPage = memo(
  function AgentsPage({ shell, active = true }: { shell: ShellState; active?: boolean }) {
    const api = useApi()
    const registry = useHostRegistry()
    const { snapshot, route, phone, drawerMode, connection, titleSlot } = shell
    // Preserve the last visited 我的 Agent sub-route while hidden so switching to Code and back never unmounts live views,
    // but drop hidden routes whose target Agent or Room has since been deleted so they unmount cleanly instead of staying stale.
    const page = route.myAgent || route.topics || route.schedules || route.roomId ? route : overview
    const [remembered, remember] = useState(page)
    let shownRoute = remembered
    if (active && route.entry === 'agents') {
      shownRoute = page
    } else if (!active && snapshot.customAgents !== undefined) {
      const deadRoom =
        remembered.roomId !== undefined && !(snapshot.agentRooms ?? []).some(room => room.id === remembered.roomId && !room.archived)
      const deadAgent = remembered.myAgent !== undefined && remembered.myAgent.id !== 'new' && !findAgent(snapshot, remembered.myAgent.id)
      if (deadRoom || deadAgent) shownRoute = overview
    }
    if (shownRoute !== remembered) remember(shownRoute)
    // A write waits for the Host, not only for the network: reconnecting holds it as offline does.
    const unreachable = unreachableWords(connection, snapshot.hostName)
    const offline = unreachable !== undefined
    const target = shownRoute.myAgent
    const id = target?.id
    const role =
      id === 'new' && target?.roleFrom && readsAgents(snapshot) && shell.access.scopes.has('view')
        ? findAgent(snapshot, target.roleFrom)
        : undefined
    const { read: creationList } = useAgentList(snapshot, active && id === 'new')
    const chat = id !== undefined && id !== 'new'
    // 导入 is the creation page's other way in: from a file instead of the two steps. It has no route of its own and closes
    // when the creation page does.
    const [importing, setImporting] = useState(false)
    useEffect(() => {
      if (id !== 'new') setImporting(false)
    }, [id])
    const allComputers = registry?.computers ?? []
    // An Agent is made on the computer whose workbench this is; another computer's creation page is its own.
    const createHostId = shell.ownHostId ?? snapshot.host?.hostId
    const creating = importing ? COPY.importAgent : COPY.newAgent
    const topics = id === undefined && shownRoute.topics === true
    const schedules = id === undefined && !topics && shownRoute.schedules === true
    const roomId = id === undefined && !topics && !schedules ? shownRoute.roomId : undefined
    const roomSummary = roomId ? snapshot.agentRooms?.find(room => room.id === roomId) : undefined
    const home = id === undefined && !topics && !schedules && roomId === undefined
    const locked = !readsAgents(snapshot)
    const refreshShell = shell.refresh
    const writes = useAgentWrites(
      useCallback(() => void refreshShell(), [refreshShell]),
      {
        origin: storageScope(api),
        deviceId: snapshot.device.id,
        allowed: snapshot.device.dataScope === 'all' && shell.access.scopes.has('view') && shell.access.scopes.has('run'),
      },
    )
    const back = () => {
      if (writes.saving || writes.held) return
      writes.clear()
      if (shell.onTrail) shell.returnToProjectWork()
      else if (role && !role.workComputer) shell.openMyAgent({ id: role.id, tab: 'settings' })
      else shell.setRoute({ entry: 'agents' })
    }
    const pushed = phone && !home
    useBackLayer(active && pushed && !shell.board, back)
    const escape = (event: KeyboardEvent<HTMLElement>) => {
      if (!active || event.key !== 'Escape' || !phone || !pushed || event.defaultPrevented) return
      if (event.target instanceof Element && event.target.closest('dialog, [popover]')) return
      back()
    }
    const canCreate = shell.access.scopes.has('run') && !locked
    const allTopics = phone && !locked && hasAgentTopics(shell) && (
      <Button variant="ghost" className="agents-root-topics" icon={HistoryGlyph} onClick={() => shell.openAgentTopics()}>
        {COPY.allTopics}
      </Button>
    )
    return (
      <section
        aria-label={COPY.myAgents}
        className="settings-page agents-page"
        data-entry="agents"
        data-view={home ? 'home' : roomId ? 'room' : topics ? 'topics' : schedules ? 'schedules' : chat ? 'chat' : 'new'}
        data-chat={chat || roomId ? '' : undefined}
        hidden={!active || undefined}
        aria-hidden={!active || shell.board || undefined}
        inert={!active || shell.board || undefined}
        onKeyDown={escape}>
        {!locked && id !== 'new' && writes.held && writes.state?.write.key === 'agent:new' && (
          <InlineNotice
            tone="warn"
            title={COPY.createUnknown}
            action={<Button onClick={() => shell.openMyAgent({ id: 'new' })}>{COPY.continueCreate}</Button>}>
            {COPY.originalRequest}
          </InlineNotice>
        )}
        {active
          && !phone
          && titleSlot
          && id === 'new'
          && createPortal(
            <div className="agents-crumb">
              <span className="titlebar-page-title">{creating}</span>
              {offline && (
                <span className="agents-offline">
                  <OfflineGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                  {unreachable}
                </span>
              )}
            </div>,
            titleSlot,
          )}
        <div className="settings-layout" data-level={phone ? (pushed ? 'section' : 'root') : undefined}>
          {!phone && drawerMode && (
            <div className="settings-nav-pane">
              <AgentsNav shell={shell} />
            </div>
          )}
          {/* Keep the same overview, its draft and its focused row across the phone breakpoint. */}
          {(home || phone) && (
            <section
              className={phone ? 'settings-nav-pane' : 'settings-panel'}
              aria-label={phone ? undefined : COPY.overview}
              inert={pushed || undefined}>
              {phone && (
                <header className="settings-bar">
                  {shell.canBrowseMarketplace ? (
                    <IconButton
                      size="lg"
                      label={SHELL_COPY.marketplace}
                      icon={MarketGlyph}
                      data-marketplace-nav=""
                      onClick={shell.openMarketplace}
                    />
                  ) : (
                    <span />
                  )}
                  <h2>{COPY.myAgents}</h2>
                  {offline ? (
                    <span className="agents-offline" title={unreachable}>
                      <OfflineGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                      {COPY.offline}
                    </span>
                  ) : (
                    canCreate && (
                      <IconButton
                        size="lg"
                        label={COPY.newAgent}
                        icon={PlusGlyph}
                        onClick={() => {
                          shell.openMyAgent({ id: 'new' })
                        }}
                      />
                    )
                  )}
                </header>
              )}
              {home && (!phone || !locked) ? (
                <AgentsHome shell={shell} active={active} compact={phone} footer={allTopics} />
              ) : (
                <div className="settings-scroll">
                  <div className="settings-content agents-root">
                    <AgentsSpaceList shell={shell} page />
                    {allTopics}
                  </div>
                </div>
              )}
            </section>
          )}
          {(!home || phone) && (
            <section
              className={chat || roomId ? 'settings-panel agent-chat-panel' : 'settings-panel'}
              aria-label={
                roomId
                  ? (roomSummary?.title ?? '聊天室')
                  : chat
                    ? (findAgent(snapshot, id)?.name ?? 'Agent')
                    : topics
                      ? COPY.allTopics
                      : schedules
                        ? SHELL_COPY.schedules
                        : home
                          ? COPY.overview
                          : creating
              }
              aria-hidden={(phone && !pushed) || undefined}
              inert={(phone && !pushed) || undefined}>
              {roomId
                && (!phone || pushed)
                && (!locked && shell.access.scopes.has('view') ? (
                  <AgentRoomView
                    key={JSON.stringify([snapshotAuthority(snapshot), roomId])}
                    shell={shell}
                    roomId={roomId}
                    active={active}
                    onBack={back}
                  />
                ) : (
                  <LockedAgents />
                ))}
              {chat
                && (!phone || pushed)
                && (target?.tab === 'home' ? (
                  <AgentWorkbench key={`home:${id}`} shell={shell} owner={id} onBack={back} />
                ) : (
                  <AgentChat key={JSON.stringify([shell.firstChatDraftScope, id])} shell={shell} owner={id} onBack={back} />
                ))}
              {topics && <AgentTopics shell={shell} onBack={back} />}
              {schedules && <AgentSchedules shell={shell} onBack={back} />}
              {id === 'new' && (
                <>
                  {phone && (
                    <header className="settings-bar">
                      <IconButton label={COPY.back} icon={ChevronLeftGlyph} onClick={back} />
                      <h2>{creating}</h2>
                    </header>
                  )}
                  <div className="settings-scroll">
                    <div className="settings-content agents-content settings-enter">
                      {locked && <LockedAgents />}
                      {!locked && importing && (
                        <AgentImport
                          writes={writes}
                          offline={offline}
                          unreachable={unreachable}
                          onImported={agent => {
                            writes.clear()
                            shell.adoptAgent(agent)
                            void shell.refresh()
                            shell.setRoute({ entry: 'agents', myAgent: { id: agent.id } })
                          }}
                          onCancel={() => {
                            if (writes.saving || writes.held) return
                            writes.clear()
                            setImporting(false)
                          }}
                        />
                      )}
                      {!locked && !importing && (
                        <div className="agent-page">
                          <div className="agents-create-head">
                            {!phone && <h1 className="settings-title">{COPY.newAgent}</h1>}
                            <Button
                              size="sm"
                              variant="outline"
                              className="agents-import"
                              disabled={offline || writes.saving || writes.held}
                              onClick={() => {
                                writes.clear()
                                setImporting(true)
                              }}>
                              {COPY.importFile}
                            </Button>
                          </div>
                          {registry && allComputers.length > 1 && createHostId && (
                            <SettingsHostBar
                              computers={allComputers}
                              selectedHostId={createHostId}
                              onSelect={nextHostId => {
                                if (writes.saving || writes.held) return
                                writes.clear()
                                shell.navigateComputer(nextHostId, { kind: 'new-agent' })
                              }}
                            />
                          )}
                          {!target?.roleFrom && !target?.template && <BotWords fold />}
                          {target?.roleFrom && (!role?.description.trim() || role.workComputer) && !writes.held && !writes.saving ? (
                            <InlineNotice action={<Button onClick={back}>{COPY.back}</Button>}>{COPY.roleUnavailable}</InlineNotice>
                          ) : snapshot.catalog ? (
                            <HelperCreate
                              initialTemplate={target?.roleFrom ? undefined : target?.template}
                              initialRole={
                                role && !role.workComputer
                                  ? { name: role.name, description: role.description, harnessId: role.harnessId }
                                  : undefined
                              }
                              key={`${snapshot.host?.hostId ?? ''}:${snapshot.device.id}:${target?.template ?? ''}:${target?.roleFrom ?? ''}`}
                              catalog={snapshot.catalog}
                              hostName={snapshot.hostName}
                              access={shell.access}
                              agents={listedAgents(snapshot) ?? []}
                              plugins={creationList.state === 'ready' ? creationList.value.plugins : undefined}
                              writes={writes}
                              onOptionsRead={() => shell.refresh()}
                              disabled={offline || locked}
                              onCreated={agent => {
                                writes.clear()
                                shell.adoptAgent(agent)
                                void shell.refresh()
                                askDelegateFocus()
                                shell.setRoute({ entry: 'agents', myAgent: { id: agent.id } })
                              }}
                              onCancel={back}
                              {...(shell.owner || shell.remoteControl
                                ? {
                                    onSettings: () => shell.openSettings('engines', { targetHostId: createHostId }),
                                    onManageProviders: () => shell.openSettings('providers', { targetHostId: createHostId }),
                                  }
                                : {})}
                            />
                          ) : null}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </section>
          )}
        </div>
      </section>
    )
  },
  (prev, next) =>
    !prev.active
    && !next.active
    && prev.shell.snapshot.device === next.shell.snapshot.device
    && prev.shell.snapshot.instanceId === next.shell.snapshot.instanceId
    && prev.shell.snapshot.customAgents === next.shell.snapshot.customAgents
    && prev.shell.snapshot.generalAgent === next.shell.snapshot.generalAgent
    && prev.shell.snapshot.agentRooms === next.shell.snapshot.agentRooms
    && sharedKey(prev.shell.desktopComputers?.computers) === sharedKey(next.shell.desktopComputers?.computers),
)
