package codes.latch.android

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Apps
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.TopTab
import codes.latch.android.model.followOwner
import codes.latch.android.ui.AgentFollowButton
import codes.latch.android.theme.LatchTheme
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.ui.AppsCatalogScreen
import codes.latch.android.ui.ConversationScreen
import codes.latch.android.ui.InboxAndBoardScreen
import codes.latch.android.ui.ProjectWorkspaceScreen
import codes.latch.android.ui.LatchFloatingToast
import codes.latch.android.ui.PairingScreen
import codes.latch.android.ui.PersonalAgentsScreen
import codes.latch.android.ui.SettingsScreen
import codes.latch.core.NativeConnectionMode
import codes.latch.core.PairingCodec

class MainActivity : FragmentActivity() {
  private val viewModel: LatchAppViewModel by viewModels()
  private var latestIntent by mutableStateOf<Intent?>(null)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Production builds unconditionally set FLAG_SECURE so recent-apps switcher snapshots never leak private session text.
    if (EditionHooks.isProductEdition) {
      window.setFlags(
        WindowManager.LayoutParams.FLAG_SECURE,
        WindowManager.LayoutParams.FLAG_SECURE,
      )
    }
    enableEdgeToEdge()
    latestIntent = intent
    handleIncomingDeepLink(intent)

    setContent {
      val state by viewModel.uiState.collectAsState()
      val lifecycleOwner = LocalLifecycleOwner.current

      DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
          when (event) {
            Lifecycle.Event.ON_START -> viewModel.onAppForegrounded(this@MainActivity)
            Lifecycle.Event.ON_STOP -> viewModel.onAppBackgrounded()
            else -> Unit
          }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
      }

      LatchTheme(
        mode = state.themeMode,
        surface = state.surfacePalette,
        accent = state.accentChoice,
        motion = state.motionChoice,
      ) {
        val dark = LocalLatchColors.current.isDark
        DisposableEffect(dark) {
          val bars = WindowCompat.getInsetsController(window, window.decorView)
          bars.isAppearanceLightStatusBars = !dark
          bars.isAppearanceLightNavigationBars = !dark
          onDispose {}
        }
        Box(
          modifier = Modifier
            .fillMaxSize()
            .background(LocalLatchColors.current.canvas)
            .safeDrawingPadding(),
        ) {
          val overridden = EditionHooks.OverrideRootIfActive(latestIntent, viewModel)
          if (!overridden) {
            LatchAdaptiveRoot(
              state = state,
              viewModel = viewModel,
              activity = this@MainActivity,
            )
          }
          if (state.privacyCurtainVisible) {
            PrivacyCurtainOverlay(isZh = state.isZh)
          }
        }
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    latestIntent = intent
    handleIncomingDeepLink(intent)
  }

  private fun handleIncomingDeepLink(intent: Intent?) {
    val dataStr = intent?.dataString ?: return
    // Deep links carry non-secret navigation only; pairing QR payloads are handled only if valid LATCHPAIR2. fragment.
    val fragment = intent.data?.fragment
    if (fragment != null && PairingCodec.recognizes("LATCHPAIR2.${fragment.removePrefix("2.")}")) {
      viewModel.pairWithQrPayload(
        payload = "LATCHPAIR2.${fragment.removePrefix("2.")}",
        deviceName = android.os.Build.MODEL ?: "Android",
        activity = this,
      )
    } else if (dataStr.startsWith("latch://session/")) {
      val sid = dataStr.removePrefix("latch://session/").trim('/')
      if (sid.isNotEmpty()) viewModel.openSession(sid)
    }
  }
}

@Composable
fun LatchAdaptiveRoot(
  state: LatchUiState,
  viewModel: LatchAppViewModel,
  activity: FragmentActivity?,
) {
  var addComputerModalOpen by rememberSaveable { mutableStateOf(false) }

  if (state.pairedDevices.isEmpty() || addComputerModalOpen) {
    Box(modifier = Modifier.fillMaxSize()) {
      PairingScreen(
        pairingState = state.pairing,
        isZh = state.isZh,
        onSubmitPayload = { payload, devName ->
          addComputerModalOpen = false
          viewModel.pairWithQrPayload(payload, devName, activity)
        },
        onCancelModal = if (state.pairedDevices.isNotEmpty()) ({ addComputerModalOpen = false }) else null,
      )
      LatchFloatingToast(
        message = state.toastMessage,
        isError = state.toastIsError,
        onDismiss = viewModel::clearToast,
        modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 24.dp),
      )
    }
    return
  }

  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val agentLabel = if (isZh) "Agent 与聊天室" else "Agents & chats"
  val tabs = listOf(
    TopTab.CODE to (if (isZh) "项目" else "Projects"),
    TopTab.AGENTS to (if (isZh) "协作" else "Agents"),
    TopTab.APPS to (if (isZh) "应用" else "Apps"),
    TopTab.SETTINGS to (if (isZh) "设置" else "Settings"),
  ).filter { (tab, _) -> tab != TopTab.APPS || state.appsCatalog.isNotEmpty() || state.topTab == tab }

  BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
    val isTabletWide = maxWidth >= 600.dp

    if (!isTabletWide && state.topTab == TopTab.CODE && state.selectedSessionId != null) {
      BackHandler {
        val ret = state.returnToAgentId
        if (ret != null) viewModel.returnToOriginAgent(ret) else viewModel.openSession(null)
      }
    }

    val hideBottomNav = !isTabletWide && (
      (state.topTab == TopTab.CODE && state.selectedSessionId != null) ||
        (state.topTab == TopTab.AGENTS && state.selectedAgentId != null)
      )

    Box(modifier = Modifier.fillMaxSize()) {
      Scaffold(
        containerColor = colors.canvas,
        bottomBar = {
          if (!hideBottomNav && !isTabletWide) {
            NavigationBar(containerColor = colors.raised) {
              tabs.forEach { (tab, label) ->
                NavigationBarItem(
                  selected = state.topTab == tab,
                  onClick = { viewModel.selectTopTab(tab) },
                  icon = { Icon(tabGlyph(tab), contentDescription = agentLabel.takeIf { tab == TopTab.AGENTS }) },
                  label = { Text(label, maxLines = 1) },
                  colors = NavigationBarItemDefaults.colors(
                    selectedIconColor = colors.ink,
                    selectedTextColor = colors.ink,
                    indicatorColor = colors.rowSelectedSurface,
                    unselectedIconColor = colors.muted,
                    unselectedTextColor = colors.muted,
                  ),
                  modifier = Modifier.testTag("nav_tab_${tab.name.lowercase()}"),
                )
              }
            }
          }
        },
      ) { innerPadding ->
        Row(
          modifier = Modifier
            .fillMaxSize()
            .padding(innerPadding),
        ) {
          if (isTabletWide) {
            NavigationRail(containerColor = colors.sidebar) {
              tabs.forEach { (tab, label) ->
                NavigationRailItem(
                  selected = state.topTab == tab,
                  onClick = { viewModel.selectTopTab(tab) },
                  icon = { Icon(tabGlyph(tab), contentDescription = agentLabel.takeIf { tab == TopTab.AGENTS }) },
                  label = { Text(label, maxLines = 1) },
                  colors = NavigationRailItemDefaults.colors(
                    selectedIconColor = colors.ink,
                    selectedTextColor = colors.ink,
                    indicatorColor = colors.rowSelectedSurface,
                    unselectedIconColor = colors.muted,
                    unselectedTextColor = colors.muted,
                  ),
                  modifier = Modifier.testTag("rail_tab_${tab.name.lowercase()}"),
                )
              }
            }
            VerticalDivider(color = colors.line)
          }

          when (state.topTab) {
            TopTab.CODE -> {
              if (isTabletWide) {
                WiredInboxPane(
                  state = state,
                  viewModel = viewModel,
                  activity = activity,
                  onOpenAddComputer = { addComputerModalOpen = true },
                  modifier = Modifier.width(340.dp).fillMaxHeight(),
                )
                VerticalDivider(color = colors.line)
                val sid = state.selectedSessionId
                if (sid != null) {
                  ConversationPane(
                    sessionId = sid,
                    state = state,
                    viewModel = viewModel,
                    showBackButton = false,
                    modifier = Modifier.weight(1f).fillMaxHeight(),
                  )
                } else if (state.projectId != null) {
                  ProjectWorkspaceScreen(state, viewModel, Modifier.weight(1f).fillMaxHeight())
                } else {
                  Box(
                    modifier = Modifier.weight(1f).fillMaxHeight().background(colors.canvas),
                    contentAlignment = Alignment.Center,
                  ) {
                    Text(
                      text = if (isZh) "从左侧选择一条会话，或新建会话开始编码" else "Select or start a session",
                      color = colors.muted,
                    )
                  }
                }
              } else {
                val sid = state.selectedSessionId
                if (sid != null) {
                  ConversationPane(
                    sessionId = sid,
                    state = state,
                    viewModel = viewModel,
                    showBackButton = true,
                    modifier = Modifier.fillMaxSize(),
                  )
                } else if (state.projectId != null) {
                  ProjectWorkspaceScreen(state, viewModel, Modifier.fillMaxSize())
                } else {
                  WiredInboxPane(
                    state = state,
                    viewModel = viewModel,
                    activity = activity,
                    onOpenAddComputer = { addComputerModalOpen = true },
                    modifier = Modifier.fillMaxSize(),
                  )
                }
              }
            }

            TopTab.AGENTS -> PersonalAgentsScreen(
              state = state,
              onSelectAgent = viewModel::selectPersonalAgent,
              onOpenRoom = viewModel.projects::openRoom,
              onSetDetailTab = viewModel::setAgentDetailTab,
              onRefresh = viewModel::refreshPersonalAgents,
              onRetry = viewModel::retryPendingWrite,
              onAbandon = viewModel::abandonPendingWrite,
              onCreateAgent = viewModel::createPersonalAgent,
              onSendAgentPrompt = viewModel::sendPersonalAgentPrompt,
              onUpdateDraft = viewModel::updateDraft,
              onOpenDelegatedSession = viewModel::openDelegatedSessionFromAgent,
              onAddMemory = viewModel::addAgentMemory,
              onRemoveMemory = viewModel::removeAgentMemory,
              onDecideMemoryProposal = viewModel::actOnAgentMemoryProposal,
              onControlBatch = viewModel::controlBatch,
              onToggleAutomation = viewModel::toggleAutomation,
              onTriggerAutomationNow = viewModel::triggerAutomationNow,
              agentChatContent = { agent ->
                val chatSid = agent.chatSessionId
                if (chatSid != null) {
                  ConversationPane(
                    sessionId = chatSid,
                    state = state,
                    viewModel = viewModel,
                    showBackButton = false,
                    modifier = Modifier.fillMaxSize(),
                  )
                }
              },
              modifier = Modifier.weight(1f).fillMaxHeight(),
            )

            TopTab.APPS -> AppsCatalogScreen(
              state = state,
              onInspectApp = viewModel::openAppInspector,
              onOpenOriginatedSession = { sid -> viewModel.openSession(sid) },
            )

            TopTab.SETTINGS -> SettingsScreen(
              state = state,
              onSelectUsageRange = viewModel::refreshUsage,
              onSetConnectionMode = { hid, mode -> viewModel.setConnectionMode(hid, mode, activity) },
              onOpenAddComputer = { addComputerModalOpen = true },
              onReconnectComputer = { viewModel.connectToActiveComputer(activity, manualRetry = true) },
              onRemoveComputer = viewModel::removePairedComputerLocally,
              onUpdateAppearance = viewModel::updateAppearance,
            )
          }
        }
      }

      // Calm 1.8s floating capsule toast replacing Material's heavy 4s Snackbar
      LatchFloatingToast(
        message = state.toastMessage,
        isError = state.toastIsError,
        onDismiss = viewModel::clearToast,
        modifier = Modifier
          .align(Alignment.BottomCenter)
          .padding(bottom = if (hideBottomNav || isTabletWide) 24.dp else 88.dp),
      )
    }
  }
}

@Composable
private fun WiredInboxPane(
  state: LatchUiState,
  viewModel: LatchAppViewModel,
  activity: FragmentActivity?,
  onOpenAddComputer: () -> Unit,
  modifier: Modifier = Modifier,
) {
  LaunchedEffect(state.projectAccess, state.contentWindowOpen, state.connectionState, state.privacyCurtainVisible, state.availableProjects.isNotEmpty()) {
    if (state.contentWindowOpen && !state.privacyCurtainVisible) viewModel.projects.loadPins()
  }
  InboxAndBoardScreen(
    state = state,
    onSelectSession = { sid, shelfId -> viewModel.openSession(sid, shelfId) },
    onSelectProject = viewModel.projects::select,
    onPinProject = viewModel.projects::togglePin,
    onSelectSubView = viewModel::selectCodeSubView,
    onSearchChange = viewModel::setSearchQuery,
    onToggleBoardLayout = viewModel::toggleBoardLayout,
    onSwitchComputer = { viewModel.switchComputer(it, activity) },
    onReconnect = { viewModel.connectToActiveComputer(activity, manualRetry = true) },
    onSwitchToRelayPreferred = {
      state.activeHostId?.let { hid ->
        viewModel.setConnectionMode(hid, NativeConnectionMode.RELAY_PREFERRED, activity)
      }
    },
    onOpenAddComputer = onOpenAddComputer,
    onCreateSession = viewModel::createNewSession,
    readDraftCommands = viewModel::readDraftCommands,
    onTogglePin = viewModel::togglePinSession,
    onToggleArchive = viewModel::archiveSession,
    onRenameSession = viewModel::renameSession,
    onDeleteSession = viewModel::deleteSessionPermanently,
    onMarkUnread = { sid -> viewModel.markSessionSeen(sid, markUnreadInstead = true) },
    onToggleShowArchived = viewModel::toggleShowArchived,
    onToggleShelfCollapsed = viewModel::toggleShelfCollapsed,
    onToggleTeamCollapsed = viewModel::toggleTeamCollapsed,
    onPrefetchSessions = viewModel::prefetchVisibleSessions,
    onRetryPendingControl = viewModel::retryPendingControl,
    onDismissPendingControl = viewModel::dismissPendingControl,
    onOpenAgentFromNotification = { aid ->
      viewModel.selectTopTab(TopTab.AGENTS)
      viewModel.selectPersonalAgent(aid)
    },
    onUndo = viewModel::performUndo,
    onCreateTodo = viewModel::createTodoItem,
    onUpdateTodo = viewModel::updateWorkItemDetails,
    onToggleTodoDone = viewModel::toggleWorkItemClosed,
    onResolveProposal = viewModel::actOnWorkProposal,
    modifier = modifier,
  )
}

@Composable
private fun ConversationPane(
  sessionId: String,
  state: LatchUiState,
  viewModel: LatchAppViewModel,
  showBackButton: Boolean,
  modifier: Modifier = Modifier,
) {
  val returnAgentId = state.returnToAgentId
  val follows = state.followOwner()
  ConversationScreen(
    state = state,
    liveStreamFlow = viewModel.liveStreamState,
    showBackButton = showBackButton,
    backLabelOverride = if (returnAgentId != null) (if (state.isZh) "← 返回 Agent" else "← Agent") else null,
    onBack = {
      if (returnAgentId != null) viewModel.returnToOriginAgent(returnAgentId)
      else viewModel.openSession(null)
    },
    draftNow = { viewModel.uiState.value.drafts[sessionId].orEmpty() },
    onDraftChange = { viewModel.updateDraft(sessionId, it) },
    onSendPrompt = { text, queue, steer -> viewModel.sendSessionPrompt(sessionId, text, queue, steer) },
    onMarkClearing = { on -> viewModel.markClearing(sessionId, on) },
    onGoalCommand = { command -> viewModel.sendGoalCommand(sessionId, command) },
    onStartBeside = { prompt, harness, workspace, worktree -> viewModel.startBeside(sessionId, prompt, harness, workspace, worktree) },
    onEndRunNow = { run -> viewModel.endRunNow(sessionId, run) },
    onInterruptWith = { item -> viewModel.interruptWithQueuedPrompt(sessionId, item) },
    onStartTyping = { viewModel.warmSession(sessionId) },
    onMoveToBackground = { message, settled -> viewModel.moveCommandToBackground(sessionId, message, settled) },
    onStopBackground = { work -> viewModel.stopBackground(sessionId, work) },
    onSendOnward = { text, at -> viewModel.sendOnward(sessionId, text, at) },
    onChooseConfig = { id, value -> viewModel.chooseSessionConfig(sessionId, id, value) },
    readDraftCommands = viewModel::readDraftCommands,
    onContinueElsewhere = { upTo, prompt, harness, workspace, worktree ->
      viewModel.continueElsewhere(sessionId, upTo, prompt, harness, workspace, worktree)
    },
    onNotice = { words -> viewModel.postToast(words, isError = true) },
    onFillCardPrompt = { text -> viewModel.appendCardPrompt(sessionId, text) },
    onSendCardPrompt = { text -> viewModel.sendSessionPrompt(sessionId, text, fromCard = true) },
    onCancelRun = { viewModel.cancelActiveRun(sessionId) },
    onToggleFollowUpMode = viewModel::toggleFollowUpSteerMode,
    onUploadAttachmentUri = { uri -> viewModel.uploadComposerAttachmentUri(sessionId, uri) },
    onRemoveAttachment = { lid -> viewModel.removeComposerAttachment(sessionId, lid) },
    onSteerQueuedPrompt = { item -> viewModel.steerQueuedPrompt(sessionId, item) },
    onResumeQueuedPrompts = { viewModel.resumeQueuedPrompts(sessionId) },
    onClearQueuedPrompts = { scope -> viewModel.clearQueuedPrompts(sessionId, scope) },
    onMoveQueuedPrompt = { itemId, delta -> viewModel.moveQueuedPrompt(sessionId, itemId, delta) },
    onEditQueuedPrompt = { itemId, txt, rev -> viewModel.editQueuedPrompt(sessionId, itemId, txt, rev) },
    onDeleteQueuedPrompt = { itemId -> viewModel.deleteQueuedPrompt(sessionId, itemId) },
    onLoadEarlierHistory = { viewModel.loadEarlierHistory(sessionId) },
    onPrefetchEarlierHistory = { viewModel.prefetchEarlierHistory(sessionId) },
    onRetryPendingWrite = viewModel::retryPendingWrite,
    onAbandonPendingWrite = viewModel::abandonPendingWrite,
    onDecideApproval = viewModel::decideApproval,
    onAnswerQuestion = { card, sel, notes, decline -> viewModel.submitQuestionAnswers(sessionId, card, sel, notes, decline) },
    onSubmitDispatchReview = { qid, ok, cIds, tIds, hOv, wOv ->
      viewModel.submitDispatchReview(sessionId, qid, ok, cIds, tIds, hOv, wOv)
    },
    onForkFromTurn = { seed -> viewModel.forkFromTurn(sessionId, seed) },
    onOpenChanges = { viewModel.loadChangesForSession(sessionId) },
    onSelectChangesScope = { scope, turnId -> viewModel.loadChangesForSession(sessionId, scope = scope, turnId = turnId) },
    onUndoOrRedoTurn = { turnId, undo -> viewModel.undoOrRedoTurn(sessionId, turnId, undo) },
    onSelectDiffFile = { path -> viewModel.loadFileDiff(sessionId, path) },
    onOpenFiles = { viewModel.loadProjectFiles(sessionId) },
    onSelectProjectFile = { entry ->
      if (entry.isDirectory) viewModel.loadProjectFiles(sessionId, entry.path)
      else viewModel.openProjectFilePreview(sessionId, entry.path)
    },
    onOpenInlineFilePreview = { path -> viewModel.openProjectFilePreview(sessionId, path) },
    onCloseFilePreview = viewModel::closeFilePreview,
    onOpenSubagentSession = { childSid -> viewModel.openSession(childSid) },
    onOpenEvidence = viewModel::openSessionEvidence,
    followButton = if (follows == null) null else { { AgentFollowButton(state, follows, viewModel) } },
    modifier = modifier,
  )
}

@Composable
private fun PrivacyCurtainOverlay(isZh: Boolean) {
  val colors = LocalLatchColors.current.lockedForSecuritySurface()
  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.canvas),
    contentAlignment = Alignment.Center,
  ) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
      Text("Latch", style = androidx.compose.material3.MaterialTheme.typography.headlineSmall, color = colors.ink)
      Text(
        text = if (isZh) "已隐藏会话正文以保护隐私" else "Session content hidden in background",
        style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
        color = colors.muted,
      )
    }
  }
}

private fun tabGlyph(tab: TopTab) = when (tab) {
  TopTab.CODE -> Icons.Outlined.Folder
  TopTab.AGENTS -> Icons.Outlined.Forum
  TopTab.APPS -> Icons.Outlined.Apps
  TopTab.SETTINGS -> Icons.Outlined.Settings
}
