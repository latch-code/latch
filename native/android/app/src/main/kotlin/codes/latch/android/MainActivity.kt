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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.TopTab
import codes.latch.android.theme.LatchTheme
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.ui.AppsCatalogScreen
import codes.latch.android.ui.ConversationScreen
import codes.latch.android.ui.InboxAndBoardScreen
import codes.latch.android.ui.PairingScreen
import codes.latch.android.ui.PersonalAgentsScreen
import codes.latch.android.ui.SettingsScreen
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
  val snackbarHostState = remember { SnackbarHostState() }

  LaunchedEffect(state.toastMessage) {
    val msg = state.toastMessage ?: return@LaunchedEffect
    snackbarHostState.showSnackbar(msg)
    viewModel.clearToast()
  }

  if (state.pairedDevices.isEmpty() || addComputerModalOpen) {
    PairingScreen(
      pairingState = state.pairing,
      isZh = state.isZh,
      onSubmitPayload = { payload, devName ->
        addComputerModalOpen = false
        viewModel.pairWithQrPayload(payload, devName, activity)
      },
      onCancelModal = if (state.pairedDevices.isNotEmpty()) ({ addComputerModalOpen = false }) else null,
    )
    return
  }

  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val tabs = listOf(
    TopTab.CODE to (if (isZh) "代码" else "Code"),
    TopTab.AGENTS to (if (isZh) "我的 Agent" else "Agents"),
    TopTab.APPS to (if (isZh) "应用" else "Apps"),
    TopTab.SETTINGS to (if (isZh) "设置" else "Settings"),
  )

  BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
    val isTabletWide = maxWidth >= 600.dp

    if (!isTabletWide && state.topTab == TopTab.CODE && state.selectedSessionId != null) {
      BackHandler { viewModel.openSession(null) }
    }

    Scaffold(
      containerColor = colors.canvas,
      snackbarHost = { SnackbarHost(snackbarHostState) },
      bottomBar = {
        if (!isTabletWide && !(state.topTab == TopTab.CODE && state.selectedSessionId != null)) {
          NavigationBar(containerColor = colors.raised) {
            tabs.forEach { (tab, label) ->
              NavigationBarItem(
                selected = state.topTab == tab,
                onClick = { viewModel.selectTopTab(tab) },
                icon = { Text(tabGlyph(tab)) },
                label = { Text(label) },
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
                icon = { Text(tabGlyph(tab)) },
                label = { Text(label) },
                modifier = Modifier.testTag("rail_tab_${tab.name.lowercase()}"),
              )
            }
          }
          VerticalDivider(color = colors.line)
        }

        when (state.topTab) {
          TopTab.CODE -> {
            if (isTabletWide) {
              // Two-pane split master-detail layout for Tablet & Foldable >= 600dp
              InboxAndBoardScreen(
                state = state,
                onSelectSession = viewModel::openSession,
                onSelectSubView = viewModel::selectCodeSubView,
                onSearchChange = viewModel::setSearchQuery,
                onToggleBoardLayout = viewModel::toggleBoardLayout,
                onSwitchComputer = { viewModel.switchComputer(it, activity) },
                onReconnect = { viewModel.connectToActiveComputer(activity) },
                onOpenAddComputer = { addComputerModalOpen = true },
                onCreateSession = viewModel::createNewSession,
                onTogglePin = viewModel::togglePinSession,
                onToggleArchive = viewModel::archiveSession,
                onUndo = viewModel::performUndo,
                onCreateTodo = viewModel::createTodoItem,
                onToggleTodoDone = viewModel::toggleWorkItemClosed,
                onResolveProposal = viewModel::actOnWorkProposal,
                modifier = Modifier.width(340.dp).fillMaxHeight(),
              )
              VerticalDivider(color = colors.line)
              if (state.selectedSessionId != null) {
                ConversationPane(
                  state = state,
                  viewModel = viewModel,
                  showBackButton = false,
                  modifier = Modifier.weight(1f).fillMaxHeight(),
                )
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
              if (state.selectedSessionId != null) {
                ConversationPane(
                  state = state,
                  viewModel = viewModel,
                  showBackButton = true,
                  modifier = Modifier.fillMaxSize(),
                )
              } else {
                InboxAndBoardScreen(
                  state = state,
                  onSelectSession = viewModel::openSession,
                  onSelectSubView = viewModel::selectCodeSubView,
                  onSearchChange = viewModel::setSearchQuery,
                  onToggleBoardLayout = viewModel::toggleBoardLayout,
                  onSwitchComputer = { viewModel.switchComputer(it, activity) },
                  onReconnect = { viewModel.connectToActiveComputer(activity) },
                  onOpenAddComputer = { addComputerModalOpen = true },
                  onCreateSession = viewModel::createNewSession,
                  onTogglePin = viewModel::togglePinSession,
                  onToggleArchive = viewModel::archiveSession,
                  onUndo = viewModel::performUndo,
                  onCreateTodo = viewModel::createTodoItem,
                  onToggleTodoDone = viewModel::toggleWorkItemClosed,
                  onResolveProposal = viewModel::actOnWorkProposal,
                  modifier = Modifier.fillMaxSize(),
                )
              }
            }
          }
          TopTab.AGENTS -> PersonalAgentsScreen(
            state = state,
            onCreateAgent = viewModel::createPersonalAgent,
            onStartAgentChat = viewModel::openAgentConversation,
          )
          TopTab.APPS -> AppsCatalogScreen(state = state)
          TopTab.SETTINGS -> SettingsScreen(
            state = state,
            onSelectUsageRange = viewModel::refreshUsage,
            onOpenAddComputer = { addComputerModalOpen = true },
            onReconnectComputer = { viewModel.connectToActiveComputer(activity) },
            onRemoveComputer = viewModel::removePairedComputerLocally,
            onUpdateAppearance = viewModel::updateAppearance,
          )
        }
      }
    }
  }
}

@Composable
private fun ConversationPane(
  state: LatchUiState,
  viewModel: LatchAppViewModel,
  showBackButton: Boolean,
  modifier: Modifier = Modifier,
) {
  val sid = state.selectedSessionId ?: return
  ConversationScreen(
    state = state,
    showBackButton = showBackButton,
    onBack = { viewModel.openSession(null) },
    onDraftChange = { viewModel.updateDraft(sid, it) },
    onSendPrompt = { text, queue, steer -> viewModel.sendSessionPrompt(sid, text, queue, steer) },
    onCancelRun = { viewModel.cancelActiveRun(sid) },
    onRetryPendingWrite = viewModel::retryPendingWrite,
    onAbandonPendingWrite = viewModel::abandonPendingWrite,
    onDecideApproval = viewModel::decideApproval,
    onAnswerQuestion = { qid, sel, notes -> viewModel.submitQuestionAnswers(sid, qid, sel, notes) },
    onAskSideQuestion = { q -> viewModel.askSideQuestion(sid, q) },
    onOpenChanges = { viewModel.loadChangesForSession(sid) },
    onSelectDiffFile = { path -> viewModel.loadFileDiff(sid, path) },
    onOpenFiles = { viewModel.loadProjectFiles(sid) },
    onSelectProjectFile = { entry ->
      if (entry.isDirectory) viewModel.loadProjectFiles(sid, entry.path)
      else viewModel.openProjectFilePreview(sid, entry.path)
    },
    onOpenSubagentSession = viewModel::openSession,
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

private fun tabGlyph(tab: TopTab): String = when (tab) {
  TopTab.CODE -> "⌘"
  TopTab.AGENTS -> "◈"
  TopTab.APPS -> "⊞"
  TopTab.SETTINGS -> "⚙"
}
