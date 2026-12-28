import { collaborationReceipts } from './collaboration-receipts.ts'
import { createSessionFollowRoutes, type FollowDeps } from './session-follows.ts'
import { createAgentLoginRoutes, type AgentLoginDeps, type AgentLoginRoutes } from './agent-login.ts'
import { createAgentRoomRoutes, type AgentRoomRouteDeps, type AgentRoomRoutes } from './agent-rooms.ts'
import { createAgentUpdateRoutes, type AgentUpdateDeps } from './agent-update.ts'
import { createAgentRoutes, type AgentRouteDeps } from './agents.ts'
import { createAppRoutes, type AppPluginDeps, type AppRouteDeps, type AppRoutes } from './apps.ts'
import { createAutomationRoutes, type AutomationRouteDeps } from './automations.ts'
import { createBranchRoutes, type BranchRouteDeps } from './branches.ts'
import { createGovernanceRoutes, type GovernanceDeps } from './project-governance.ts'
import { createLedgerRoutes, type LedgerDeps } from './project-ledger.ts'
import { createCoordinatorRoutes, type CoordinatorDeps } from './project-coordinators.ts'
import { createBrowserRoutes, type BrowserRouteDeps } from './browser.ts'
import { createChangeRoutes, type ChangeRoutes } from './changes.ts'
import { createCliAdminRoutes, type CliAdminRouteDeps } from './cli-admin.ts'
import { createCustomizationRoutes, type CustomizationRouteDeps, type CustomizationRoutes } from './customization.ts'
import { createDataRoutes, type DataRouteDeps } from './data.ts'
import { createDeviceRoutes, type DeviceRouteDeps } from './devices.ts'
import { createHandoffRoutes, type HandoffRouteDeps } from './handoffs.ts'
import { createGitRoutes, type GitRouteOptions } from './git.ts'
import { createHistoryRoutes, type HistoryRouteDeps } from './history.ts'
import { createMcpRoutes, type McpRouteDeps } from './mcp.ts'
import { createNativeRoutes, type NativeRouteDeps, type NativeRoutes } from './native.ts'
import { createPluginServiceRoutes, type PluginServiceRouteDeps } from './plugin-services.ts'
import { createPluginSettingsRoutes, type PluginSettingsRouteDeps } from './plugin-settings.ts'
import { RouteRegistry, type RouteContext, type SerialDomain } from './registry.ts'
import { createReviewNoteRoutes, type ReviewNoteRouteDeps } from './review-notes.ts'
import { createSessionReviewRoutes, type SessionReviewRouteDeps } from './session-reviews.ts'
import { createShortcutRoutes, type ShortcutRouteDeps } from './shortcuts.ts'
import { createSimulatorRoutes } from './simulators.ts'
import type { Simulators } from '../simulators.ts'
import type { SimulatorControl } from '../simulator-control.ts'
import type { SimulatorLive } from '../simulator-live.ts'
import { createWorkItemRoutes, type WorkItemRouteDeps } from './work-items.ts'
import { createWorkThreadRoutes, type WorkThreadRouteDeps, type WorkThreadRoutes } from './work-threads.ts'
import { createWorkProposalRoutes, type WorkProposalRouteDeps, type WorkProposalRoutes } from './work-proposals.ts'
import { createTeamPresetRoutes, type TeamPresetRouteDeps } from './team-presets.ts'
import { createTeamRoutes, type TeamRouteDeps, type TeamRoutes } from './teams.ts'
import { createTerminalRoutes, type TerminalRoutes, type TerminalSessionResume, type TerminalWorkspaceOperation } from './terminal.ts'
import type { TerminalService } from '../terminal/service.ts'

export interface RouteDeps {
  native: NativeRouteDeps
  devices: Omit<DeviceRouteDeps, 'deviceView'>
  terminals: TerminalService
  terminalWorkspaceOperation: TerminalWorkspaceOperation
  terminalResume?: TerminalSessionResume
  agents: AgentRouteDeps
  agentRooms: AgentRoomRouteDeps
  agentLogin: AgentLoginDeps
  agentUpdate: Pick<AgentUpdateDeps, 'updateCommand'>
  automations: AutomationRouteDeps
  handoffs: HandoffRouteDeps
  workItems: WorkItemRouteDeps
  workThreads: WorkThreadRouteDeps
  workProposals: WorkProposalRouteDeps
  teams: TeamRouteDeps
  teamPresets: TeamPresetRouteDeps
  history: HistoryRouteDeps
  reviewNotes: ReviewNoteRouteDeps
  sessionReviews: SessionReviewRouteDeps
  git?: GitRouteOptions
  branches: BranchRouteDeps
  sessionFollows: FollowDeps
  projectGovernance: GovernanceDeps
  projectLedger: LedgerDeps
  projectCoordinators: CoordinatorDeps
  apps: AppRouteDeps
  browser: BrowserRouteDeps
  simulators: {
    simulators: Simulators
    live: SimulatorLive
    control: SimulatorControl
    activeCodeSessions?: () => string[]
  }
  mcp: McpRouteDeps
  customization: CustomizationRouteDeps
  shortcuts: ShortcutRouteDeps
  data: DataRouteDeps
  pluginSettings: PluginSettingsRouteDeps
  pluginServices: PluginServiceRouteDeps
  cliAdmin: CliAdminRouteDeps
  /** What a page reads of its own plugin besides its options and services: status, the Harness from its offer, a login. */
  pluginPages: Pick<AppPluginDeps, 'status' | 'offerAgent' | 'serviceLogin'>
}

/**
 * Every route module, in the order `handleApi` asks them. The native module comes first, so its connection checks run
 * before any other module sees a request.
 */
export function createRoutes(
  context: RouteContext,
  deps: RouteDeps,
): {
  native: NativeRoutes
  terminal: TerminalRoutes
  agentLogin: AgentLoginRoutes
  agentRooms: AgentRoomRoutes
  apps: AppRoutes
  changes: ChangeRoutes
  customization: CustomizationRoutes
  workProposals: WorkProposalRoutes
  workThreads: WorkThreadRoutes
  teams: TeamRoutes
  pluginAdminRoutes: RouteRegistry
  routes: RouteRegistry
} {
  const scoped = (domain: SerialDomain): RouteContext => ({
    ...context,
    serial: (caller, scope, operation) => context.serialIn(domain, caller, scope, operation),
  })
  const native = createNativeRoutes(context, { ...deps.native, terminals: deps.terminals })
  const terminal = createTerminalRoutes(context, deps.terminals, deps.terminalWorkspaceOperation, deps.terminalResume)
  const agentLogin = createAgentLoginRoutes(context, { ...deps.agentLogin, terminals: deps.terminals })
  const ledger = createLedgerRoutes(context, deps.projectLedger)
  const agentRooms = createAgentRoomRoutes(context, { ...deps.agentRooms, projectDecisions: ledger })
  const agentUpdate = createAgentUpdateRoutes(context, {
    updateCommand: deps.agentUpdate.updateCommand,
    terminals: deps.terminals,
    inWorkspace: deps.terminalWorkspaceOperation,
  })
  const pluginSettings = createPluginSettingsRoutes(scoped('plugins'), deps.pluginSettings)
  const pluginServices = createPluginServiceRoutes(scoped('plugins'), deps.pluginServices)
  const apps = createAppRoutes(context, {
    ...deps.apps,
    plugin: {
      ...deps.pluginPages,
      describeSettings: id => pluginSettings.describe(id),
      updateSettings: (caller, id, body, res) => pluginSettings.update(caller, id, body, res),
      restartService: (caller, id, serviceId, requestId) => pluginServices.act(caller, id, serviceId, 'restart', requestId),
      openLogin: (caller, target, terminal) => agentLogin.openLogin(caller, target, terminal),
    },
  })
  const changes = createChangeRoutes(context)
  const customization = createCustomizationRoutes(scoped('customization'), deps.customization)
  const workProposals = createWorkProposalRoutes(context, deps.workProposals)
  const workThreads = createWorkThreadRoutes(context, deps.workThreads)
  const workItems = createWorkItemRoutes(context, { ...deps.workItems, postAttention: workThreads.attention })
  const teams = createTeamRoutes(context, deps.teams, { itemRoutes: workItems, proposals: workProposals, changes })
  const simulators = createSimulatorRoutes(
    context,
    deps.simulators.simulators,
    deps.simulators.live,
    deps.simulators.control,
    deps.simulators.activeCodeSessions ? { activeCodeSessions: deps.simulators.activeCodeSessions } : {},
  )
  return {
    native,
    terminal,
    agentLogin,
    agentRooms,
    apps,
    changes,
    customization,
    workProposals,
    workThreads,
    teams,
    pluginAdminRoutes: new RouteRegistry([apps, pluginSettings, pluginServices]),
    routes: new RouteRegistry([
      native,
      createDeviceRoutes(scoped('devices'), {
        ...deps.devices,
        deviceView: device => {
          const view = native.deviceView(device)
          // 设置 › 设备 says whether this phone gets lock-screen reminders from this Host.
          return view.native && deps.devices.pushSubscribed?.(device.id)
            ? { ...view, native: { ...view.native, lockScreenPush: true } }
            : view
        },
        endDisallowedStreams() {
          deps.devices.endDisallowedStreams()
          simulators.endDisallowedStreams()
        },
      }),
      changes,
      createReviewNoteRoutes(context, deps.reviewNotes),
      createSessionReviewRoutes(context, deps.sessionReviews, changes),
      createGitRoutes(context, deps.git),
      createBranchRoutes(context, deps.branches),
      createSessionFollowRoutes(context, deps.sessionFollows),
      collaborationReceipts(context, {
        rooms: deps.agentRooms.store,
        work: deps.workItems.store,
        follows: deps.sessionFollows.store,
        reviews: deps.sessionReviews.store,
      }),
      createGovernanceRoutes(scoped('workspaces'), deps.projectGovernance),
      ledger.routes,
      createCoordinatorRoutes(context, deps.projectCoordinators),
      terminal,
      createBrowserRoutes(context, deps.browser),
      simulators,
      createMcpRoutes(scoped('mcp'), deps.mcp),
      createAgentRoutes(context, deps.agents),
      agentRooms,
      agentLogin,
      agentUpdate,
      createAutomationRoutes(context, deps.automations),
      createHandoffRoutes(context, deps.handoffs),
      // Before the 待办's own routes, which answer every other path under them.
      workThreads,
      workItems.module,
      workProposals.module,
      // `POST /tasks/:id/team` is answered here, before the Host's own session routes.
      teams.module,
      createTeamPresetRoutes(context, deps.teamPresets),
      createHistoryRoutes(context, deps.history),
      customization,
      createShortcutRoutes(context, deps.shortcuts),
      createDataRoutes(context, deps.data),
      pluginSettings,
      pluginServices,
      apps,
      createCliAdminRoutes(context, deps.cliAdmin),
    ]),
  }
}
