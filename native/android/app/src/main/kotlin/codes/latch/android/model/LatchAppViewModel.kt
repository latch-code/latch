package codes.latch.android.model

import android.app.Application
import androidx.compose.runtime.Immutable
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import codes.latch.android.EditionHooks
import codes.latch.android.security.AndroidNetworkDiscovery
import codes.latch.android.security.AndroidVaultStore
import codes.latch.android.security.AppPreferencesRecord
import codes.latch.android.security.DeviceIdentityManager
import codes.latch.android.theme.AccentChoice
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.MotionChoice
import codes.latch.android.theme.SurfacePaletteChoice
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.core.AddressBookCodec
import codes.latch.core.AttachmentLabel
import codes.latch.core.BoardWait
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.LinkBinding
import codes.latch.core.NativeEnrollmentClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.NativeTaskCandidate
import codes.latch.core.NativeTaskPublicationGate
import codes.latch.core.NativeTransport
import codes.latch.core.NativeWireCrypto
import codes.latch.core.PreparedNativeDevice
import codes.latch.core.SecurityText
import codes.latch.core.ShellUnwrap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.UUID

enum class TopTab { CODE, AGENTS, APPS, SETTINGS }
enum class CodeSubView { SESSIONS, BOARD }

@Immutable
data class SessionSummaryItem(
  val id: String,
  val title: String,
  val status: String, // "idle" | "running" | "waiting-approval" | "failed"
  val harnessId: String,
  val projectName: String,
  val updatedAt: String,
  val pinned: Boolean,
  val archived: Boolean,
  val waitKind: String?, // "approval" | "question" | "unrecognized" | null
  val pendingQuestions: Int,
  val isTeamLead: Boolean = false,
  val parentTeamLeadId: String? = null,
  val customAgentId: String? = null,
  val runId: String? = null,
)

@Immutable
data class ToolStepItem(
  val id: String,
  val name: String,
  val displayCommand: String,
  val shellWrapper: String?,
  val status: String,
  val outputPreview: String,
  val filePath: String? = null,
)

@Immutable
data class SettledTurnItem(
  val id: String,
  val role: String, // "user" | "assistant" | "system"
  val text: String,
  val reasoning: String? = null,
  val timestamp: String? = null,
  val toolSteps: List<ToolStepItem> = emptyList(),
  val subagentSessionId: String? = null,
  val subagentTitle: String? = null,
  val attachments: List<AttachmentLabel> = emptyList(),
)

@Immutable
data class ApprovalOptionItem(
  val id: String,
  val label: String,
)

@Immutable
data class ApprovalCardItem(
  val id: String,
  val sessionId: String,
  val title: String,
  val summary: String,
  val riskLevel: String, // "R0" | "R1" | "R2"
  val riskReason: String?,
  val commandOrPath: String?,
  val options: List<ApprovalOptionItem>,
)

@Immutable
data class QuestionPromptItem(
  val id: String,
  val label: String,
  val multiple: Boolean,
  val options: List<ApprovalOptionItem>,
)

@Immutable
data class QuestionCardItem(
  val id: String,
  val sessionId: String,
  val title: String,
  val prompts: List<QuestionPromptItem>,
)

/** Order is the priority of the single status shown when the queue is collapsed. */
enum class QueueStatus { WAITING, SENDING, PAUSED, DROPPED, UNCERTAIN }

@Immutable
data class QueuedPromptItem(
  val id: String,
  val text: String,
  val contentRevision: Int = 0,
  val status: QueueStatus = QueueStatus.WAITING,
  val reason: String? = null,
  val attachmentCount: Int = 0,
) {
  companion object {
    fun fromJson(row: JsonObject): QueuedPromptItem? {
      val id = row["id"]?.str() ?: return null
      val status = when {
        row["delivery"]?.str() in listOf("uncertain", "steer-unknown") -> QueueStatus.UNCERTAIN
        row["state"]?.str() == "dropped" -> QueueStatus.DROPPED
        row["state"]?.str() == "parked" -> QueueStatus.PAUSED
        row["delivery"]?.str() == "sending" -> QueueStatus.SENDING
        else -> QueueStatus.WAITING
      }
      return QueuedPromptItem(
        id = id,
        text = row["text"]?.str() ?: row["prompt"]?.str() ?: "",
        contentRevision = row["contentRevision"]?.int() ?: 0,
        status = status,
        reason = row["reason"]?.str()?.takeIf { it.isNotBlank() }?.let { SecurityText.escapeSecurityText(it) },
        attachmentCount = row["attachmentCount"]?.int()?.coerceAtLeast(0) ?: 0,
      )
    }
  }
}

@Immutable
data class WorkBoardItem(
  val id: String,
  val title: String,
  val prompt: String,
  val note: String,
  val column: String, // "waiting" | "running" | "todo" | "ready" | "done"
  val priority: String?,
  val revision: Int,
  val sessionIds: List<String>,
  val tags: List<String>,
)

@Immutable
data class WorkProposalItem(
  val id: String,
  val title: String,
  val summary: String,
  val revision: Int,
)

@Immutable
data class PersonalAgentItem(
  val id: String,
  val name: String,
  val description: String,
  val instructions: String,
  val harnessId: String,
  val hue: String,
  val memoryCount: Int,
  val chatSessionId: String?,
)

@Immutable
data class AppCatalogItem(
  val id: String,
  val title: String,
  val summary: String,
  val placement: String,
)

@Immutable
data class ChangedFileItem(
  val path: String,
  val status: String, // "M" | "A" | "D"
  val additions: Int,
  val deletions: Int,
)

@Immutable
data class ProjectFileEntry(
  val name: String,
  val path: String,
  val isDirectory: Boolean,
  val sizeBytes: Long = 0L,
)

@Immutable
data class QuotaMeterRow(
  val harnessId: String,
  val label: String,
  val usedPercent: Int,
  val windowText: String,
  val state: String, // "normal" | "warning" | "exhausted"
)

@Immutable
data class PendingWriteBanner(
  val requestId: String,
  val description: String,
  val sessionId: String?,
  val promptText: String?,
)

@Immutable
data class UndoBanner(
  val message: String,
  val sessionId: String,
  val undoPinned: Boolean? = null,
  val undoArchived: Boolean? = null,
)

@Immutable
data class PairingUiState(
  val inProgress: Boolean = false,
  val comparisonCode: String? = null,
  val statusMessage: String? = null,
  val errorMessage: String? = null,
)

@Immutable
data class LatchUiState(
  val pairedDevices: List<PreparedNativeDevice> = emptyList(),
  val activeHostId: String? = null,
  val connectionState: String = "offline", // "offline" | "connecting" | "direct" | "relay"
  val contentWindowOpen: Boolean = false,
  val contentWindowExpiresAtMs: Long = 0L,
  val privacyCurtainVisible: Boolean = false,
  val topTab: TopTab = TopTab.CODE,
  val codeSubView: CodeSubView = CodeSubView.SESSIONS,
  val searchQuery: String = "",
  val boardMultiColumn: Boolean = false,
  val availableHarnesses: List<String> = listOf("standard"),
  val availableProjects: List<Pair<String, String>> = emptyList(), // id to name
  val slashCommands: List<Pair<String, String>> = listOf(
    "changes" to "查看当前会话的 Git 改动与 Diff",
    "btw" to "发起不干扰主上下文的旁支提问",
    "model" to "切换当前会话模型",
    "think" to "切换思考深度",
    "permissions" to "查看或调整会话权限档位",
    "fork" to "从当前轮次分叉新会话",
    "clear" to "清空上下文开启新一轮",
    "new" to "新建会话",
  ),
  val sessions: List<SessionSummaryItem> = emptyList(),
  val selectedSessionId: String? = null,
  val settledTurns: List<SettledTurnItem> = emptyList(),
  val liveMessageId: String? = null,
  val liveText: String = "",
  val liveReasoning: String = "",
  val activeApprovals: List<ApprovalCardItem> = emptyList(),
  val activeQuestions: List<QuestionCardItem> = emptyList(),
  val queuedPrompts: List<QueuedPromptItem> = emptyList(),
  val sideQuestionAnswer: String? = null,
  val drafts: Map<String, String> = emptyMap(),
  val workItems: List<WorkBoardItem> = emptyList(),
  val workProposals: List<WorkProposalItem> = emptyList(),
  val personalAgents: List<PersonalAgentItem> = emptyList(),
  val selectedAgentId: String? = null,
  val appsCatalog: List<AppCatalogItem> = emptyList(),
  val changedFiles: List<ChangedFileItem> = emptyList(),
  val selectedDiffPath: String? = null,
  val selectedDiffText: String? = null,
  val projectFiles: List<ProjectFileEntry> = emptyList(),
  val previewFileTitle: String? = null,
  val previewFileContent: String? = null,
  val quotaRows: List<QuotaMeterRow> = emptyList(),
  val usageRange: String = "7d",
  val usageTotalTokensText: String = "—",
  val pendingWrite: PendingWriteBanner? = null,
  val undoBanner: UndoBanner? = null,
  val toastMessage: String? = null,
  val pairing: PairingUiState = PairingUiState(),
  // Preferences
  val biometricLockEnabled: Boolean = false,
  val themeMode: ThemeModeChoice = ThemeModeChoice.SYSTEM,
  val surfacePalette: SurfacePaletteChoice = SurfacePaletteChoice.INK,
  val accentChoice: AccentChoice = AccentChoice.BLUE,
  val motionChoice: MotionChoice = MotionChoice.SYSTEM,
  val languageChoice: LanguageChoice = LanguageChoice.ZH_CN,
) {
  val activeDevice: PreparedNativeDevice?
    get() = pairedDevices.firstOrNull { it.hostId == activeHostId } ?: pairedDevices.firstOrNull()

  val selectedSession: SessionSummaryItem?
    get() = sessions.firstOrNull { it.id == selectedSessionId }

  val isZh: Boolean get() = languageChoice == LanguageChoice.ZH_CN
}

class LatchAppViewModel(application: Application) : AndroidViewModel(application) {
  private val vaultStore = AndroidVaultStore(application.applicationContext)
  private val discovery = AndroidNetworkDiscovery(application.applicationContext)
  val identityManager: DeviceIdentityManager = EditionHooks.createIdentityManager(application.applicationContext)

  private val _uiState = MutableStateFlow(LatchUiState())
  val uiState: StateFlow<LatchUiState> = _uiState.asStateFlow()

  private var workspaceClient: LatchWorkspaceClient? = null
  private var sseJob: Job? = null
  private var backgroundGraceJob: Job? = null
  private var undoTimerJob: Job? = null
  private var currentHostInstanceId: String = ""
  private var publicationGate: NativeTaskPublicationGate? = null
  private var latestStreamCandidate: NativeTaskCandidate? = null
  private var streamCoalescerJob: Job? = null
  private var queueExpiryJob: Job? = null

  init {
    val prefs = vaultStore.loadPreferences()
    val devices = vaultStore.loadDevices().filterNot { it.prepared }
    val activeId = prefs.activeHostId?.takeIf { id -> devices.any { it.hostId == id } } ?: devices.firstOrNull()?.hostId
    _uiState.update {
      it.copy(
        pairedDevices = devices,
        activeHostId = activeId,
        biometricLockEnabled = prefs.biometricLockEnabled,
        themeMode = runCatching { ThemeModeChoice.valueOf(prefs.themeMode) }.getOrDefault(ThemeModeChoice.SYSTEM),
        surfacePalette = runCatching { SurfacePaletteChoice.valueOf(prefs.surfacePalette) }.getOrDefault(SurfacePaletteChoice.INK),
        accentChoice = runCatching { AccentChoice.valueOf(prefs.accentChoice) }.getOrDefault(AccentChoice.BLUE),
        motionChoice = runCatching { MotionChoice.valueOf(prefs.motionChoice) }.getOrDefault(MotionChoice.SYSTEM),
        languageChoice = runCatching { LanguageChoice.valueOf(prefs.languageChoice) }.getOrDefault(LanguageChoice.ZH_CN),
      )
    }
    if (activeId != null) {
      vaultStore.loadCachedSnapshotMetadata(activeId)?.let { applySnapshotJson(it) }
    }
  }

  // --- Lifecycle & Privacy Protection ---

  fun onAppBackgrounded() {
    // Immediate withdrawal of private conversation body & preview on backgrounding (`native/android/AGENTS.md`)
    _uiState.update {
      it.copy(
        privacyCurtainVisible = true,
        queuedPrompts = emptyList(),
        settledTurns = emptyList(),
        liveText = "",
        liveReasoning = "",
        previewFileContent = null,
        selectedDiffText = null,
      )
    }
    backgroundGraceJob?.cancel()
    backgroundGraceJob = viewModelScope.launch {
      delay(30_000L)
      disconnectCurrentWorkspace(clearWindow = true)
    }
  }

  fun onAppForegrounded(activity: FragmentActivity?) {
    backgroundGraceJob?.cancel()
    _uiState.update { it.copy(privacyCurtainVisible = false) }
    val active = _uiState.value.activeDevice ?: return
    val client = workspaceClient
    if (client == null || client.transport.isClosed) {
      connectToActiveComputer(activity)
    } else {
      viewModelScope.launch {
        try {
          val lease = client.currentLease
          if (lease != null && lease.isActive()) {
            client.resumeVerificationWindow(lease)
            refreshSnapshotAndSelectedSession(client)
          } else {
            openWindowAndSync(client, activity)
          }
        } catch (_: Exception) {
          connectToActiveComputer(activity)
        }
      }
    }
  }

  // --- Navigation & Preferences ---

  fun selectTopTab(tab: TopTab) {
    _uiState.update { it.copy(topTab = tab) }
    if (tab == TopTab.AGENTS) refreshPersonalAgents()
    if (tab == TopTab.SETTINGS) refreshUsage(_uiState.value.usageRange)
  }

  fun selectCodeSubView(subView: CodeSubView) {
    _uiState.update { it.copy(codeSubView = subView) }
  }

  fun setSearchQuery(q: String) {
    _uiState.update { it.copy(searchQuery = q) }
  }

  fun toggleBoardLayout() {
    _uiState.update { it.copy(boardMultiColumn = !it.boardMultiColumn) }
  }

  fun updateDraft(key: String, value: String) {
    if (value.length > 256_000) return
    _uiState.update { state ->
      val next = LinkedHashMap(state.drafts)
      if (value.isEmpty()) next.remove(key) else next[key] = value
      while (next.size > 20) {
        val oldest = next.keys.first()
        if (oldest == key) break
        next.remove(oldest)
      }
      state.copy(drafts = next)
    }
  }

  fun updateAppearance(
    themeMode: ThemeModeChoice = _uiState.value.themeMode,
    surface: SurfacePaletteChoice = _uiState.value.surfacePalette,
    accent: AccentChoice = _uiState.value.accentChoice,
    motion: MotionChoice = _uiState.value.motionChoice,
    language: LanguageChoice = _uiState.value.languageChoice,
    biometric: Boolean = _uiState.value.biometricLockEnabled,
  ) {
    _uiState.update {
      it.copy(
        themeMode = themeMode,
        surfacePalette = surface,
        accentChoice = accent,
        motionChoice = motion,
        languageChoice = language,
        biometricLockEnabled = biometric,
      )
    }
    persistPreferences()
  }

  private fun persistPreferences() {
    val s = _uiState.value
    vaultStore.savePreferences(
      AppPreferencesRecord(
        activeHostId = s.activeHostId,
        biometricLockEnabled = s.biometricLockEnabled,
        themeMode = s.themeMode.name,
        surfacePalette = s.surfacePalette.name,
        accentChoice = s.accentChoice.name,
        motionChoice = s.motionChoice.name,
        languageChoice = s.languageChoice.name,
      ),
    )
  }

  fun clearToast() {
    _uiState.update { it.copy(toastMessage = null) }
  }

  // --- Pairing & Connection ---

  fun pairWithQrPayload(
    payload: String,
    deviceName: String,
    activity: FragmentActivity?,
    allowLoopback: Boolean = !EditionHooks.isProductEdition,
    fallbackGatewayHashHex: String? = null,
  ) {
    val trimmed = payload.trim()
    if (trimmed.isEmpty()) {
      _uiState.update { it.copy(pairing = PairingUiState(errorMessage = "未检测到有效的配对二维码内容")) }
      return
    }
    val aliasPrefix = "dev_" + UUID.randomUUID().toString().replace("-", "").take(16)
    _uiState.update {
      it.copy(pairing = PairingUiState(inProgress = true, statusMessage = "正在连接 Mac 验证设备身份…"))
    }
    viewModelScope.launch {
      try {
        val identity = identityManager.getOrCreateIdentity(
          aliasPrefix = aliasPrefix,
          requireBiometricForVerification = _uiState.value.biometricLockEnabled,
          activity = activity,
        )
        val gwHash = withContext(Dispatchers.IO) { discovery.computeActiveGatewayHashHex() } ?: fallbackGatewayHashHex
        val enrolled = withContext(Dispatchers.IO) {
          NativeEnrollmentClient.pairWithQrPayload(
            payloadText = trimmed,
            deviceName = deviceName.ifBlank { "Latch Android" },
            keyAliasPrefix = aliasPrefix,
            identity = identity,
            gatewayHashHex = gwHash,
            allowLoopback = allowLoopback,
            onConfirming = { code ->
              _uiState.update { st ->
                st.copy(
                  pairing = st.pairing.copy(
                    comparisonCode = code,
                    statusMessage = if (code != null) "请在 Mac 系统确认窗口核对以下六位配对码并批准" else "请在 Mac 上确认添加此设备",
                  ),
                )
              }
            },
            onPersistPrepared = { dev ->
              val updated = vaultStore.upsertDevice(dev)
              _uiState.update { st -> st.copy(pairedDevices = updated.filterNot { d -> d.prepared }, activeHostId = dev.hostId) }
            },
          )
        }
        val list = vaultStore.upsertDevice(enrolled).filterNot { it.prepared }
        _uiState.update {
          it.copy(
            pairedDevices = list,
            activeHostId = enrolled.hostId,
            pairing = PairingUiState(inProgress = false),
            toastMessage = "已配对 ${enrolled.hostName}",
          )
        }
        persistPreferences()
        connectToActiveComputer(activity)
      } catch (e: CancellationException) {
        throw e
      } catch (e: Throwable) {
        identityManager.deleteIdentity(aliasPrefix)
        val msg = (e as? NativeException)?.message ?: e.message ?: "配对未能完成"
        _uiState.update {
          it.copy(pairing = PairingUiState(inProgress = false, errorMessage = msg))
        }
      }
    }
  }

  fun switchComputer(hostId: String, activity: FragmentActivity?) {
    if (_uiState.value.activeHostId == hostId && workspaceClient != null) return
    disconnectCurrentWorkspace(clearWindow = true)
    _uiState.update {
      it.copy(
        activeHostId = hostId,
        selectedSessionId = null,
        settledTurns = emptyList(),
        liveText = "",
        liveReasoning = "",
      )
    }
    persistPreferences()
    connectToActiveComputer(activity)
  }

  fun removePairedComputerLocally(hostId: String) {
    val target = _uiState.value.pairedDevices.firstOrNull { it.hostId == hostId }
    if (_uiState.value.activeHostId == hostId) {
      viewModelScope.launch(Dispatchers.IO) {
        try {
          workspaceClient?.transport?.requestJson("DELETE", "/link/api/devices/current")
        } catch (_: Exception) {
        }
      }
      disconnectCurrentWorkspace(clearWindow = true)
    }
    target?.let { identityManager.deleteIdentity(it.keyAliasPrefix) }
    val remaining = vaultStore.removeDevice(hostId).filterNot { it.prepared }
    val nextHostId = remaining.firstOrNull()?.hostId
    _uiState.update {
      it.copy(
        pairedDevices = remaining,
        activeHostId = nextHostId,
        selectedSessionId = null,
        queuedPrompts = emptyList(),
        settledTurns = emptyList(),
        sessions = emptyList(),
        workItems = emptyList(),
        toastMessage = "已从本机移除连接资料与缓存",
      )
    }
    persistPreferences()
  }

  fun connectToActiveComputer(activity: FragmentActivity?) {
    val device = _uiState.value.activeDevice ?: return
    _uiState.update { it.copy(connectionState = "connecting") }
    viewModelScope.launch {
      try {
        val identity = identityManager.getOrCreateIdentity(
          aliasPrefix = device.keyAliasPrefix,
          requireBiometricForVerification = _uiState.value.biometricLockEnabled,
          activity = activity,
        )
        val (transport, kind) = withContext(Dispatchers.IO) {
          dialBestTransport(device, identity)
        }
        val client = LatchWorkspaceClient(
          profile = device,
          identity = identity,
          transport = transport,
          companionDialer = {
            dialBestTransport(device, identity).first
          },
        )
        withContext(Dispatchers.IO) { client.checkRevocation() }
        disconnectCurrentWorkspace(clearWindow = false)
        workspaceClient = client
        _uiState.update { it.copy(connectionState = kind) }

        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        vaultStore.cacheSnapshotMetadata(device.hostId, snap)
        applySnapshotJson(snap)

        openWindowAndSync(client, activity)
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.REVOKED) {
          removePairedComputerLocally(device.hostId)
          _uiState.update { it.copy(toastMessage = NativeFailureCode.REVOKED.messageZh) }
        } else {
          _uiState.update { it.copy(connectionState = "offline", toastMessage = e.message) }
        }
      } catch (e: Throwable) {
        _uiState.update { it.copy(connectionState = "offline") }
      }
    }
  }

  private suspend fun openWindowAndSync(client: LatchWorkspaceClient, activity: FragmentActivity?) {
    val lease = withContext(Dispatchers.IO) { client.openVerificationWindow() }
    _uiState.update {
      it.copy(contentWindowOpen = true, contentWindowExpiresAtMs = lease.expiresAtMs, queuedPrompts = emptyList())
    }
    queueExpiryJob?.cancel()
    queueExpiryJob = viewModelScope.launch {
      delay((lease.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L))
      _uiState.update { it.copy(queuedPrompts = emptyList()) }
    }
    try {
      val refreshedBook = withContext(Dispatchers.IO) { client.refreshAddressBook() }
      if (refreshedBook.generation > 0) {
        vaultStore.upsertDevice(client.profile)
      }
    } catch (_: Exception) {
    }
    refreshSnapshotAndSelectedSession(client)
    startEventStream(client, _uiState.value.selectedSessionId)
  }

  private fun dialBestTransport(
    device: PreparedNativeDevice,
    identity: codes.latch.core.NativeIdentityProvider,
  ): Pair<NativeTransport, String> {
    val book = AddressBookCodec.verifySignedAddressBook(
      token = device.signedAddressBook,
      rootSpki = device.rootSpki,
      expectedHostId = device.hostId,
      expectedDeviceId = device.deviceId,
    )
    // 1. Try direct LAN addresses first (including pairing endpoint fallback when Host bound loopback/bridge)
    val candidates = ArrayList<Pair<String, Int>>()
    for (lan in book.lan) candidates.add(lan.address to lan.port)
    if (device.fallbackDirectHost != null && device.fallbackDirectPort != null) {
      val fb = device.fallbackDirectHost!! to device.fallbackDirectPort!!
      if (fb !in candidates) candidates.add(fb)
    }
    for ((host, port) in candidates) {
      try {
        val t = NativeTransport.connectDirect(
          host = host,
          port = port,
          rootSpki = device.rootSpki,
          knockKey = device.knockKey,
          identity = identity,
          connectTimeoutMs = 2200,
        )
        return t to "direct"
      } catch (_: Throwable) {
      }
    }
    // 2. Fallback to signed relays
    for (relay in AddressBookCodec.orderRelays(book)) {
      try {
        val t = NativeTransport.connectRelay(
          relay = relay,
          bookExpiresAtMs = book.expiresAt,
          rootSpki = device.rootSpki,
          knockKey = device.knockKey,
          identity = identity,
        )
        return t to "relay"
      } catch (_: Throwable) {
      }
    }
    throw NativeException(NativeFailureCode.UNAVAILABLE)
  }

  private suspend fun refreshSnapshotAndSelectedSession(client: LatchWorkspaceClient) {
    val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
    vaultStore.cacheSnapshotMetadata(client.profile.hostId, snap)
    applySnapshotJson(snap)
    val selected = _uiState.value.selectedSessionId
    if (selected != null) {
      loadSessionDetail(selected)
    }
  }

  private fun startEventStream(client: LatchWorkspaceClient, sessionId: String?) {
    sseJob?.cancel()
    streamCoalescerJob?.cancel()
    val instanceId = currentHostInstanceId
    if (sessionId != null) {
      val gate = publicationGate?.also { it.bind(instanceId, sessionId) }
        ?: NativeTaskPublicationGate(instanceId, sessionId).also { publicationGate = it }
      val ticket = gate.capture()
      // 24 ms frame coalescer so bursty SSE deltas never flood Compose state!
      streamCoalescerJob = viewModelScope.launch {
        while (isActive) {
          delay(24L)
          val cand = latestStreamCandidate
          if (cand != null) {
            latestStreamCandidate = null
            val accepted = gate.acceptStream(cand, ticket)
            if (accepted != null) {
              applyTaskDetailJson(accepted)
            }
          }
        }
      }
    }
    sseJob = viewModelScope.launch(Dispatchers.IO) {
      try {
        client.observeEvents(
          instanceId = instanceId,
          sessionId = sessionId,
          onTaskCandidate = { cand ->
            latestStreamCandidate = cand
          },
          onRefreshOrInvalidate = { _, _ ->
            try {
              val snap = client.getSnapshot()
              withContext(Dispatchers.Main) { applySnapshotJson(snap) }
            } catch (_: Exception) {
            }
          },
        )
      } catch (_: CancellationException) {
      } catch (_: Throwable) {
      }
    }
  }

  private fun disconnectCurrentWorkspace(clearWindow: Boolean) {
    sseJob?.cancel()
    streamCoalescerJob?.cancel()
    sseJob = null
    streamCoalescerJob = null
    try {
      workspaceClient?.close()
    } catch (_: Exception) {
    }
    workspaceClient = null
    if (clearWindow) {
      queueExpiryJob?.cancel()
      _uiState.value.activeHostId?.let { vaultStore.purgeBodyCaches(it) }
      _uiState.update {
        it.copy(
          connectionState = "offline",
          contentWindowOpen = false,
          contentWindowExpiresAtMs = 0L,
          queuedPrompts = emptyList(),
        )
      }
    }
  }

  // --- Sessions, Streaming & Actions ---

  fun openSession(sessionId: String?) {
    _uiState.update {
      it.copy(
        selectedSessionId = sessionId,
        queuedPrompts = if (sessionId != null && sessionId == it.selectedSessionId) it.queuedPrompts else emptyList(),
        settledTurns = if (sessionId == null) emptyList() else it.settledTurns,
        liveText = if (sessionId == null) "" else it.liveText,
        liveReasoning = if (sessionId == null) "" else it.liveReasoning,
        sideQuestionAnswer = null,
        selectedDiffPath = null,
        selectedDiffText = null,
        previewFileTitle = null,
        previewFileContent = null,
      )
    }
    val client = workspaceClient ?: return
    if (sessionId != null) {
      viewModelScope.launch {
        loadSessionDetail(sessionId)
        if (workspaceClient === client && _uiState.value.selectedSessionId == sessionId) startEventStream(client, sessionId)
      }
    } else {
      startEventStream(client, null)
    }
  }

  private suspend fun loadSessionDetail(sessionId: String) {
    val client = workspaceClient ?: return
    try {
      val (detail, _) = withContext(Dispatchers.IO) { client.getTaskDetail(sessionId) }
      if (workspaceClient !== client || _uiState.value.selectedSessionId != sessionId) return
      client.currentLease?.let { lease ->
        vaultStore.cacheTaskDetailBody(client.profile.hostId, sessionId, detail, lease)
      }
      val gate = publicationGate?.also { it.bind(currentHostInstanceId, sessionId) }
        ?: NativeTaskPublicationGate(currentHostInstanceId, sessionId).also { publicationGate = it }
      applyTaskDetailJson(detail)
      gate.capture()
    } catch (e: NativeException) {
      _uiState.update { it.copy(toastMessage = e.message) }
    }
  }

  fun createNewSession(
    prompt: String,
    harnessId: String,
    workspaceId: String? = null,
    worktree: Boolean = false,
    workItemId: String? = null,
  ) {
    val text = prompt.trim()
    if (text.isEmpty()) return
    val client = workspaceClient
    if (client == null) {
      _uiState.update { it.copy(toastMessage = "当前未连接电脑") }
      return
    }
    val reqId = UUID.randomUUID().toString()
    viewModelScope.launch {
      try {
        val created = withContext(Dispatchers.IO) {
          client.createSession(
            prompt = text,
            harnessId = harnessId,
            workspaceId = workspaceId,
            worktree = if (worktree) true else null,
            workItemId = workItemId,
            requestId = reqId,
          )
        }
        updateDraft("new", "")
        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        applySnapshotJson(snap)
        val newId = ((created["task"] as? JsonObject)?.get("id")?.str())
          ?: _uiState.value.sessions.firstOrNull()?.id
        if (newId != null) openSession(newId)
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.RESULT_UNKNOWN) {
          _uiState.update {
            it.copy(pendingWrite = PendingWriteBanner(reqId, "新建会话结果尚未确认", null, text))
          }
        } else {
          _uiState.update { it.copy(toastMessage = e.message) }
        }
      }
    }
  }

  fun sendSessionPrompt(
    sessionId: String,
    prompt: String,
    queue: Boolean = false,
    steer: Boolean = false,
    reuseRequestId: String? = null,
  ) {
    val text = prompt.trim()
    if (text.isEmpty()) return
    val client = workspaceClient ?: return
    val reqId = reuseRequestId ?: UUID.randomUUID().toString()
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.sendPrompt(
            sessionId = sessionId,
            prompt = text,
            queue = queue,
            steer = steer,
            requestId = reqId,
          )
        }
        updateDraft(sessionId, "")
        _uiState.update { it.copy(pendingWrite = null) }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.RESULT_UNKNOWN) {
          _uiState.update {
            it.copy(
              pendingWrite = PendingWriteBanner(
                requestId = reqId,
                description = "发送超时，结果未知。你可以用原请求 ID 安全重试，或放弃等待。",
                sessionId = sessionId,
                promptText = text,
              ),
            )
          }
        } else {
          _uiState.update { it.copy(toastMessage = e.message) }
        }
      }
    }
  }

  fun retryPendingWrite() {
    val pending = _uiState.value.pendingWrite ?: return
    if (pending.sessionId != null && pending.promptText != null) {
      sendSessionPrompt(
        sessionId = pending.sessionId,
        prompt = pending.promptText,
        reuseRequestId = pending.requestId,
      )
    }
  }

  fun abandonPendingWrite() {
    _uiState.update { it.copy(pendingWrite = null) }
  }

  fun cancelActiveRun(sessionId: String) {
    val client = workspaceClient ?: return
    val runId = _uiState.value.selectedSession?.runId
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.cancelRun(sessionId, runId) }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun decideApproval(approvalId: String, decision: String, optionId: String? = null, note: String? = null) {
    val client = workspaceClient
    if (client == null) {
      // Offline / Screens stage preview update
      _uiState.update { st -> st.copy(activeApprovals = st.activeApprovals.filterNot { it.id == approvalId }) }
      return
    }
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.resolveApproval(approvalId = approvalId, decision = decision, optionId = optionId, note = note)
        }
        _uiState.value.selectedSessionId?.let { loadSessionDetail(it) }
        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        applySnapshotJson(snap)
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun submitQuestionAnswers(
    sessionId: String,
    questionId: String,
    selections: Map<String, List<String>>,
    otherNotes: Map<String, String>,
  ) {
    val client = workspaceClient
    if (client == null) {
      _uiState.update { st -> st.copy(activeQuestions = st.activeQuestions.filterNot { it.id == questionId }) }
      return
    }
    val card = _uiState.value.activeQuestions.firstOrNull { it.id == questionId } ?: return
    val items = card.prompts.map { q ->
      LatchWorkspaceClient.QuestionAnswerItem(
        questionId = q.id,
        optionIds = selections[q.id].orEmpty(),
        other = otherNotes[q.id]?.takeIf { it.isNotBlank() },
      )
    }
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.answerQuestion(sessionId, questionId, items) }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun askSideQuestion(sessionId: String, question: String) {
    val client = workspaceClient ?: return
    if (question.isBlank()) return
    viewModelScope.launch {
      try {
        val res = withContext(Dispatchers.IO) { client.askSideQuestion(sessionId, question.trim()) }
        val ans = res["question"]?.jsonObject?.get("answer")?.str() ?: "已提交旁支提问，正在后台生成回答…"
        _uiState.update { it.copy(sideQuestionAnswer = ans) }
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun togglePinSession(session: SessionSummaryItem) {
    val client = workspaceClient ?: return
    val nextPinned = !session.pinned
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.patchSessionMeta(session.id, pinned = nextPinned) }
        refreshSnapshotAndSelectedSession(client)
        postUndoBanner(
          UndoBanner(
            message = if (nextPinned) "已置顶「${session.title}」" else "已取消置顶",
            sessionId = session.id,
            undoPinned = session.pinned,
          ),
        )
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun archiveSession(session: SessionSummaryItem) {
    val client = workspaceClient ?: return
    val nextArchived = !session.archived
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.patchSessionMeta(session.id, archived = nextArchived) }
        refreshSnapshotAndSelectedSession(client)
        postUndoBanner(
          UndoBanner(
            message = if (nextArchived) "已归档「${session.title}」" else "已恢复会话",
            sessionId = session.id,
            undoArchived = session.archived,
          ),
        )
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun performUndo() {
    val banner = _uiState.value.undoBanner ?: return
    val client = workspaceClient ?: return
    _uiState.update { it.copy(undoBanner = null) }
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.patchSessionMeta(
            sessionId = banner.sessionId,
            pinned = banner.undoPinned,
            archived = banner.undoArchived,
          )
        }
        refreshSnapshotAndSelectedSession(client)
      } catch (_: Exception) {
      }
    }
  }

  private fun postUndoBanner(banner: UndoBanner) {
    undoTimerJob?.cancel()
    _uiState.update { it.copy(undoBanner = banner) }
    undoTimerJob = viewModelScope.launch {
      delay(5_000L)
      _uiState.update { if (it.undoBanner == banner) it.copy(undoBanner = null) else it }
    }
  }

  // --- Work Board, Personal Agents, Files & Git Changes ---

  fun createTodoItem(title: String, prompt: String, priority: String?) {
    val client = workspaceClient ?: return
    if (title.isBlank()) return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.createWorkItem(title = title.trim(), prompt = prompt.trim().ifEmpty { null }, priority = priority)
        }
        refreshSnapshotAndSelectedSession(client)
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun toggleWorkItemClosed(item: WorkBoardItem) {
    val client = workspaceClient ?: return
    val closeNow = item.column != "done"
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.patchWorkItem(item.id, baseRevision = item.revision, closed = closeNow)
        }
        refreshSnapshotAndSelectedSession(client)
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun actOnWorkProposal(proposal: WorkProposalItem, accept: Boolean) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.resolveWorkProposal(
            proposalId = proposal.id,
            action = if (accept) "accept" else "dismiss",
            baseRevision = proposal.revision,
          )
        }
        refreshSnapshotAndSelectedSession(client)
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun refreshPersonalAgents() {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val listObj = withContext(Dispatchers.IO) { client.listPersonalAgents() }
        val agents = parseAgentsList(listObj)
        _uiState.update { it.copy(personalAgents = agents) }
      } catch (_: Exception) {
      }
    }
  }

  fun createPersonalAgent(name: String, description: String, instructions: String, harnessId: String) {
    val client = workspaceClient ?: return
    if (name.isBlank()) return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.createPersonalAgent(
            name = name.trim(),
            description = description.trim().ifEmpty { null },
            instructions = instructions.trim().ifEmpty { "先给结论，保持清晰简洁。" },
            harnessId = harnessId,
          )
        }
        refreshPersonalAgents()
        _uiState.update { it.copy(toastMessage = "已创建 Agent「${name.trim()}」") }
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun openAgentConversation(agent: PersonalAgentItem, initialPrompt: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      if (agent.chatSessionId != null && initialPrompt.isBlank()) {
        _uiState.update { it.copy(topTab = TopTab.CODE) }
        openSession(agent.chatSessionId)
        return@launch
      }
      if (initialPrompt.isBlank()) return@launch
      try {
        val res = withContext(Dispatchers.IO) {
          client.startOrSendAgentChat(
            agentId = agent.id,
            harnessId = agent.harnessId,
            prompt = initialPrompt.trim(),
            existingSessionId = agent.chatSessionId,
          )
        }
        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        applySnapshotJson(snap)
        val sid = (res["task"] as? JsonObject)?.get("id")?.str() ?: agent.chatSessionId
        if (sid != null) {
          _uiState.update { it.copy(topTab = TopTab.CODE) }
          openSession(sid)
        }
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun loadChangesForSession(sessionId: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val obj = withContext(Dispatchers.IO) { client.getTaskChanges(sessionId) }
        val filesArr = (obj["files"] as? JsonArray) ?: (obj["changes"] as? JsonArray) ?: JsonArray(emptyList())
        val items = filesArr.mapNotNull { el ->
          val f = el as? JsonObject ?: return@mapNotNull null
          val p = f["path"]?.str() ?: return@mapNotNull null
          ChangedFileItem(
            path = p,
            status = f["status"]?.str() ?: "M",
            additions = f["additions"]?.int() ?: 0,
            deletions = f["deletions"]?.int() ?: 0,
          )
        }
        _uiState.update { it.copy(changedFiles = items) }
        items.firstOrNull()?.let { loadFileDiff(sessionId, it.path) }
      } catch (_: Exception) {
        _uiState.update { it.copy(changedFiles = emptyList()) }
      }
    }
  }

  fun loadFileDiff(sessionId: String, path: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val obj = withContext(Dispatchers.IO) { client.getFileDiff(sessionId, path) }
        val hunks = obj["hunks"] as? JsonArray
        val patch = when {
          !hunks.isNullOrEmpty() -> buildString {
            hunks.forEachIndexed { idx, hEl ->
              val h = hEl as? JsonObject ?: return@forEachIndexed
              if (idx > 0) append('\n')
              val os = h["oldStart"]?.int() ?: 1
              val ol = h["oldLines"]?.int() ?: 0
              val ns = h["newStart"]?.int() ?: 1
              val nl = h["newLines"]?.int() ?: 0
              append("@@ -$os,$ol +$ns,$nl @@\n")
              (h["lines"] as? JsonArray)?.forEach { lEl ->
                val l = lEl as? JsonObject ?: return@forEach
                val prefix = when (l["kind"]?.str()) {
                  "add" -> "+"
                  "remove" -> "-"
                  else -> " "
                }
                append(prefix).append(l["text"]?.str().orEmpty()).append('\n')
              }
            }
          }.trimEnd()
          else -> obj["patch"]?.str() ?: obj["diff"]?.str() ?: ""
        }
        _uiState.update { it.copy(selectedDiffPath = path, selectedDiffText = patch) }
      } catch (e: NativeException) {
        _uiState.update { it.copy(selectedDiffPath = path, selectedDiffText = e.message) }
      }
    }
  }

  fun loadProjectFiles(sessionId: String, directory: String? = null) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val obj = withContext(Dispatchers.IO) { client.listTaskFiles(sessionId, directory = directory) }
        val entriesArr = (obj["entries"] as? JsonArray) ?: (obj["files"] as? JsonArray) ?: JsonArray(emptyList())
        val parsed = entriesArr.mapNotNull { el ->
          val e = el as? JsonObject ?: return@mapNotNull null
          val name = e["name"]?.str() ?: e["path"]?.str()?.substringAfterLast('/') ?: return@mapNotNull null
          val relPath = e["path"]?.str() ?: if (directory.isNullOrEmpty()) name else "$directory/$name"
          val isDir = e["kind"]?.str() == "directory" || e["directory"]?.bool() == true || e["type"]?.str() == "directory"
          ProjectFileEntry(
            name = name,
            path = relPath,
            isDirectory = isDir,
            sizeBytes = e["size"]?.long() ?: 0L,
          )
        }
        _uiState.update { it.copy(projectFiles = parsed) }
      } catch (e: NativeException) {
        _uiState.update { it.copy(toastMessage = e.message) }
      }
    }
  }

  fun openProjectFilePreview(sessionId: String, referencePath: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val resolved = withContext(Dispatchers.IO) { client.resolveTaskFile(sessionId, referencePath) }
        val first = resolved["files"]?.jsonArray?.firstOrNull()?.jsonObject ?: return@launch
        val refusal = first["refusal"]?.str() ?: first["status"]?.str()?.takeIf { it != "ok" }
        if (refusal != null && first["file"] == null) {
          _uiState.update { it.copy(previewFileTitle = referencePath, previewFileContent = "Host 拒绝打开该文件：$refusal") }
          return@launch
        }
        val fileObj = first["file"]?.jsonObject ?: return@launch
        val handle = fileObj["handle"]?.str() ?: return@launch
        val etag = fileObj["etag"]?.str() ?: return@launch
        val size = (fileObj["size"]?.int() ?: 0).coerceIn(1, 262_144)
        val bytes = withContext(Dispatchers.IO) {
          client.readFileRange(handle = handle, etag = etag, offset = 0L, length = size, explicitOpen = true)
        }
        _uiState.update {
          it.copy(previewFileTitle = referencePath, previewFileContent = bytes.decodeToString())
        }
      } catch (e: NativeException) {
        _uiState.update { it.copy(previewFileTitle = referencePath, previewFileContent = e.message) }
      }
    }
  }

  fun refreshUsage(range: String) {
    _uiState.update { it.copy(usageRange = range) }
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val obj = withContext(Dispatchers.IO) { client.getUsageRollup(range) }
        val total = obj["totalTokens"]?.long() ?: obj["totals"]?.jsonObject?.get("tokens")?.long()
        if (total != null) {
          _uiState.update { it.copy(usageTotalTokensText = "%,d tokens".format(total)) }
        }
      } catch (_: Exception) {
      }
    }
  }

  // --- JSON Projection & Hydration (used by live Host AND Screens/StreamBench) ---

  fun hydrateStageState(transform: (LatchUiState) -> LatchUiState) {
    _uiState.update(transform)
  }

  fun applySnapshotJson(snapshot: JsonObject) {
    snapshot["instanceId"]?.str()?.let { currentHostInstanceId = it }
    val catalog = snapshot["catalog"] as? JsonObject
    val harnesses = (catalog?.get("harnesses") as? JsonArray)?.mapNotNull { el ->
      (el as? JsonObject)?.get("id")?.str()
    }?.ifEmpty { listOf("standard") } ?: listOf("standard")

    val projects = ((snapshot["workspaces"] as? JsonArray) ?: (catalog?.get("workspaces") as? JsonArray))
      ?.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val id = o["id"]?.str() ?: return@mapNotNull null
        val name = o["name"]?.str() ?: id
        id to name
      }.orEmpty()
    val projectMap = projects.toMap()

    val globalApprovals = (snapshot["approvals"] as? JsonArray)?.mapNotNull { el ->
      (el as? JsonObject)?.get("taskId")?.str() ?: (el as? JsonObject)?.get("sessionId")?.str()
    }?.toSet().orEmpty()

    val tasks = (snapshot["tasks"] as? JsonArray)?.mapNotNull { el ->
      val t = el as? JsonObject ?: return@mapNotNull null
      val id = t["id"]?.str() ?: return@mapNotNull null
      val hasAppr = id in globalApprovals || (t["pendingApprovals"]?.int() ?: 0) > 0
      val wsId = t["workspaceId"]?.str() ?: t["projectId"]?.str()
      SessionSummaryItem(
        id = id,
        title = t["title"]?.str()?.ifBlank { "新会话" } ?: "新会话",
        status = t["status"]?.str() ?: "idle",
        harnessId = t["harnessId"]?.str() ?: "standard",
        projectName = (wsId?.let { projectMap[it] }) ?: t["projectName"]?.str() ?: "默认工作区",
        updatedAt = t["updatedAt"]?.str() ?: "",
        pinned = t["pinned"]?.bool() == true,
        archived = t["archived"]?.bool() == true,
        waitKind = BoardWait.waitKindOf(t, hasApproval = hasAppr),
        pendingQuestions = t["pendingQuestions"]?.int() ?: 0,
        isTeamLead = t["team"] != null && t["teamLeadId"] == null,
        parentTeamLeadId = t["teamLeadId"]?.str(),
        customAgentId = t["customAgentId"]?.str(),
        runId = t["runId"]?.str() ?: (t["live"] as? JsonObject)?.get("runId")?.str(),
      )
    }.orEmpty()

    val workItems = (snapshot["items"] as? JsonArray)?.mapNotNull { el ->
      val w = el as? JsonObject ?: return@mapNotNull null
      val id = w["id"]?.str() ?: return@mapNotNull null
      val boardGroup = (w["board"] as? JsonObject)?.get("group")?.str()
      val closed = w["closed"]?.bool() == true
      val col = when {
        closed || boardGroup == "done" -> "done"
        boardGroup in setOf("waiting", "running", "todo", "ready") -> boardGroup!!
        else -> "todo"
      }
      WorkBoardItem(
        id = id,
        title = w["title"]?.str() ?: "待办",
        prompt = w["prompt"]?.str() ?: "",
        note = w["note"]?.str() ?: "",
        column = col,
        priority = w["priority"]?.str(),
        revision = w["revision"]?.int() ?: 1,
        sessionIds = (w["sessionIds"] as? JsonArray)?.mapNotNull { it.str() }.orEmpty(),
        tags = (w["tags"] as? JsonArray)?.mapNotNull { it.str() }.orEmpty(),
      )
    }.orEmpty()

    val proposals = (snapshot["proposals"] as? JsonArray)?.mapNotNull { el ->
      val p = el as? JsonObject ?: return@mapNotNull null
      val id = p["id"]?.str() ?: return@mapNotNull null
      if (p["status"]?.str() != null && p["status"]?.str() != "pending") return@mapNotNull null
      WorkProposalItem(
        id = id,
        title = p["title"]?.str() ?: "Agent 提议待办",
        summary = p["summary"]?.str() ?: p["prompt"]?.str() ?: "来自会话的待办建议",
        revision = p["revision"]?.int() ?: 1,
      )
    }.orEmpty()

    val quotas = (catalog?.get("harnesses") as? JsonArray)?.mapNotNull { el ->
      val h = el as? JsonObject ?: return@mapNotNull null
      val hid = h["id"]?.str() ?: return@mapNotNull null
      val q = h["quota"] as? JsonObject ?: return@mapNotNull null
      val pct = (q["usedPercent"]?.double() ?: q["percent"]?.double() ?: 0.0).toInt().coerceIn(0, 100)
      QuotaMeterRow(
        harnessId = hid,
        label = h["name"]?.str() ?: hid,
        usedPercent = pct,
        windowText = q["resetAt"]?.str() ?: "5h 窗口",
        state = when {
          pct >= 100 -> "exhausted"
          pct >= 80 -> "warning"
          else -> "normal"
        },
      )
    }.orEmpty()

    val apps = (catalog?.get("apps") as? JsonArray)?.mapNotNull { el ->
      val a = el as? JsonObject ?: return@mapNotNull null
      val id = a["id"]?.str() ?: return@mapNotNull null
      AppCatalogItem(
        id = id,
        title = a["title"]?.str() ?: a["name"]?.str() ?: id,
        summary = a["description"]?.str() ?: "已安装在 Host 上的应用面板",
        placement = a["placement"]?.str() ?: "apps",
      )
    }.orEmpty()

    val agentsFromSnap = (snapshot["customAgents"] as? JsonArray)?.let { arr ->
      arr.mapNotNull { parseSingleAgent(it as? JsonObject) }
    }

    _uiState.update { prev ->
      prev.copy(
        availableHarnesses = harnesses,
        availableProjects = projects,
        sessions = tasks,
        workItems = workItems,
        workProposals = proposals,
        quotaRows = if (quotas.isNotEmpty()) quotas else prev.quotaRows,
        appsCatalog = apps,
        personalAgents = agentsFromSnap ?: prev.personalAgents,
      )
    }
  }

  fun applyTaskDetailJson(detail: JsonObject) {
    val summaryObj = detail["summary"] as? JsonObject
    val sid = summaryObj?.get("id")?.str() ?: _uiState.value.selectedSessionId ?: ""

    val rawMessages = (detail["messages"] as? JsonArray) ?: (detail["rows"] as? JsonArray) ?: JsonArray(emptyList())
    // Preserve previous SettledTurnItem instances by ID & content equality so Compose LazyColumn skips recomposing unchanged history!
    val previousById = _uiState.value.settledTurns.associateBy { it.id }
    val nextTurns = ArrayList<SettledTurnItem>(rawMessages.size)

    for (el in rawMessages) {
      val m = el as? JsonObject ?: continue
      val id = m["id"]?.str() ?: continue
      val rawRole = m["role"]?.str() ?: "assistant"
      val role = if (rawRole == "tool") "assistant" else rawRole
      val rawText = m["text"]?.str() ?: m["content"]?.str() ?: ""
      val reasoning = m["reasoning"]?.str()
      val ts = m["createdAt"]?.str() ?: m["timestamp"]?.str()
      val singleToolObj = m["tool"] as? JsonObject
      val toolsArr = (m["toolCalls"] as? JsonArray) ?: (m["steps"] as? JsonArray)
      val tools = when {
        toolsArr != null -> toolsArr.mapNotNull { tel ->
          val to = tel as? JsonObject ?: return@mapNotNull null
          val tid = to["id"]?.str() ?: UUID.randomUUID().toString()
          val tname = to["name"]?.str() ?: to["tool"]?.str() ?: "tool"
          val rawCmd = to["command"]?.str() ?: to["title"]?.str() ?: tname
          val unwrapped = ShellUnwrap.unwrap(rawCmd)
          ToolStepItem(
            id = tid,
            name = tname,
            displayCommand = unwrapped.command,
            shellWrapper = unwrapped.shell,
            status = to["status"]?.str() ?: "done",
            outputPreview = (to["output"]?.str() ?: to["result"]?.str() ?: "").take(2000),
            filePath = to["path"]?.str(),
          )
        }
        rawRole == "tool" || singleToolObj != null -> {
          val tname = singleToolObj?.get("name")?.str() ?: "tool"
          if (tname == "ask_user") continue
          val rawCmd = singleToolObj?.get("command")?.str() ?: singleToolObj?.get("title")?.str() ?: tname
          val unwrapped = ShellUnwrap.unwrap(rawCmd)
          listOf(
            ToolStepItem(
              id = singleToolObj?.get("id")?.str() ?: id,
              name = tname,
              displayCommand = unwrapped.command,
              shellWrapper = unwrapped.shell,
              status = singleToolObj?.get("status")?.str() ?: "done",
              outputPreview = rawText.take(2000),
              filePath = singleToolObj?.get("path")?.str(),
            ),
          )
        }
        else -> emptyList()
      }
      val text = if (rawRole == "tool" || (tools.isNotEmpty() && (rawText.trim() == "{}" || rawText.trim().startsWith("{\n  \"prompt\"")))) "" else rawText
      val attachments = AttachmentLabel.fromMessage(m)
      if (role == "assistant" && text.isBlank() && reasoning.isNullOrBlank() && tools.isEmpty() && attachments.isEmpty()) continue
      val subId = m["subagentSessionId"]?.str()
      val subTitle = m["subagentTitle"]?.str()

      val prev = previousById[id]
      if (
        prev != null &&
        prev.role == role &&
        prev.text == text &&
        prev.reasoning == reasoning &&
        prev.toolSteps == tools &&
        prev.attachments == attachments
      ) {
        nextTurns.add(prev)
      } else {
        nextTurns.add(
          SettledTurnItem(
            id = id,
            role = role,
            text = text,
            reasoning = reasoning,
            timestamp = ts,
            toolSteps = tools,
            subagentSessionId = subId,
            subagentTitle = subTitle,
            attachments = attachments,
          ),
        )
      }
    }

    val approvals = (detail["approvals"] as? JsonArray)?.mapNotNull { el ->
      val a = el as? JsonObject ?: return@mapNotNull null
      if (a["status"]?.str() != null && a["status"]?.str() != "pending") return@mapNotNull null
      val aid = a["id"]?.str() ?: return@mapNotNull null
      val rawTitle = a["title"]?.str() ?: a["tool"]?.str() ?: "需要你的审批"
      val rawSummary = a["reason"]?.str() ?: a["description"]?.str() ?: ""
      val rawCmd = a["command"]?.str() ?: a["path"]?.str()
      val opts = (a["options"] as? JsonArray)?.mapNotNull { oel ->
        val oo = oel as? JsonObject ?: return@mapNotNull null
        val oid = oo["id"]?.str() ?: return@mapNotNull null
        val olabel = oo["label"]?.str() ?: oid
        ApprovalOptionItem(oid, SecurityText.escapeSecurityText(olabel))
      }.orEmpty()
      ApprovalCardItem(
        id = aid,
        sessionId = sid,
        title = SecurityText.escapeSecurityText(rawTitle),
        summary = SecurityText.escapeSecurityText(rawSummary),
        riskLevel = a["risk"]?.str() ?: a["riskLevel"]?.str() ?: "R1",
        riskReason = a["riskReason"]?.str()?.let(SecurityText::escapeSecurityText),
        commandOrPath = rawCmd?.let(SecurityText::escapeSecurityText),
        options = opts,
      )
    }.orEmpty()

    val questions = (detail["questions"] as? JsonArray)?.mapNotNull { el ->
      val q = el as? JsonObject ?: return@mapNotNull null
      if (q["state"]?.str() != null && q["state"]?.str() != "pending") return@mapNotNull null
      val qid = q["id"]?.str() ?: return@mapNotNull null
      val inputObj = (q["input"] as? JsonObject) ?: q
      val title = SecurityText.escapeSecurityText(inputObj["prompt"]?.str() ?: "Agent 需要你的确认")
      val qItems = (inputObj["questions"] as? JsonArray)?.mapNotNull { iel ->
        val io = iel as? JsonObject ?: return@mapNotNull null
        val iid = io["id"]?.str() ?: return@mapNotNull null
        val ilabel = SecurityText.escapeSecurityText(io["label"]?.str() ?: iid)
        val mult = io["multiple"]?.bool() == true
        val opts = (io["options"] as? JsonArray)?.mapNotNull { oel ->
          val oo = oel as? JsonObject ?: return@mapNotNull null
          val oid = oo["id"]?.str() ?: return@mapNotNull null
          ApprovalOptionItem(oid, SecurityText.escapeSecurityText(oo["label"]?.str() ?: oid))
        }.orEmpty()
        QuestionPromptItem(iid, ilabel, mult, opts)
      }.orEmpty()
      QuestionCardItem(id = qid, sessionId = sid, title = title, prompts = qItems)
    }.orEmpty()

    val queue = (detail["queue"] as? JsonArray)?.mapNotNull { el ->
      QueuedPromptItem.fromJson(el as? JsonObject ?: return@mapNotNull null)
    }.orEmpty()

    val liveMsgId = detail["liveMessageId"]?.str()
    val liveTxt = detail["liveText"]?.str() ?: ""
    val liveReas = detail["liveReasoning"]?.str() ?: ""

    _uiState.update { prev ->
      val updatedSessions = if (summaryObj != null) {
        val status = summaryObj["status"]?.str() ?: "idle"
        prev.sessions.map { s ->
          if (s.id == sid) {
            s.copy(
              status = status,
              title = summaryObj["title"]?.str()?.ifBlank { s.title } ?: s.title,
              waitKind = BoardWait.waitKindOf(summaryObj, hasApproval = approvals.isNotEmpty()),
              runId = summaryObj["runId"]?.str() ?: s.runId,
            )
          } else s
        }
      } else prev.sessions

      prev.copy(
        sessions = updatedSessions,
        settledTurns = nextTurns,
        liveMessageId = liveMsgId,
        liveText = liveTxt,
        liveReasoning = liveReas,
        activeApprovals = approvals,
        activeQuestions = questions,
        queuedPrompts = when {
          prev.privacyCurtainVisible || !prev.contentWindowOpen || prev.contentWindowExpiresAtMs <= System.currentTimeMillis() -> emptyList()
          prev.selectedSessionId != sid -> prev.queuedPrompts
          else -> queue
        },
      )
    }
  }

  private fun parseAgentsList(obj: JsonObject): List<PersonalAgentItem> {
    val result = ArrayList<PersonalAgentItem>()
    (obj["general"] as? JsonObject)?.let { g ->
      parseSingleAgent(g)?.let(result::add)
    }
    (obj["agents"] as? JsonArray)?.forEach { el ->
      parseSingleAgent(el as? JsonObject)?.let(result::add)
    }
    return result
  }

  private fun parseSingleAgent(a: JsonObject?): PersonalAgentItem? {
    if (a == null) return null
    val id = a["id"]?.str() ?: return null
    val hue = ((a["avatar"] as? JsonObject)?.get("hue")?.str()) ?: "ink"
    return PersonalAgentItem(
      id = id,
      name = a["name"]?.str() ?: id,
      description = a["description"]?.str() ?: "",
      instructions = a["instructions"]?.str() ?: "",
      harnessId = a["harnessId"]?.str() ?: "standard",
      hue = hue,
      memoryCount = a["memoryCount"]?.int() ?: 0,
      chatSessionId = a["sessionId"]?.str() ?: a["chatSessionId"]?.str(),
    )
  }

  override fun onCleared() {
    disconnectCurrentWorkspace(clearWindow = false)
    super.onCleared()
  }
}

private fun JsonElement.str(): String? = (this as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
private fun JsonElement.bool(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
private fun JsonElement.int(): Int? = (this as? JsonPrimitive)?.intOrNull
private fun JsonElement.long(): Long? = (this as? JsonPrimitive)?.longOrNull
private fun JsonElement.double(): Double? = (this as? JsonPrimitive)?.doubleOrNull
