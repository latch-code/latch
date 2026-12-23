package codes.latch.android.model

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.Immutable
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import codes.latch.android.EditionHooks
import codes.latch.android.security.AndroidNetworkDiscovery
import codes.latch.android.security.AndroidVaultStore
import codes.latch.android.security.AppPreferencesRecord
import codes.latch.android.security.DeviceIdentityManager
import codes.latch.android.security.SeenSessionsRecord
import codes.latch.android.theme.AccentChoice
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.MotionChoice
import codes.latch.android.theme.SurfacePaletteChoice
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.core.AppliedSseCursor
import codes.latch.core.AttachmentLabel
import codes.latch.core.BoardWait
import codes.latch.core.ConversationProjectionGate
import codes.latch.core.FastTime
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.LatestFrameCoalescer
import codes.latch.core.LinkBinding
import codes.latch.core.NativeConnectionMode
import codes.latch.core.NativeDiscoveryWire
import codes.latch.core.NativeEnrollmentClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.NativeNetworkChangeFilter
import codes.latch.core.NativePathDialer
import codes.latch.core.NativePathKind
import codes.latch.core.NativeReconnectPolicy
import codes.latch.core.NativeTaskCandidate
import codes.latch.core.NativeTaskPublicationGate
import codes.latch.core.NativeTransport
import codes.latch.core.OutboxCodec
import codes.latch.core.PendingControlRecord
import codes.latch.core.PendingWriteRecord
import codes.latch.core.PreparedNativeDevice
import codes.latch.core.ProjectedToolCall
import codes.latch.core.ProjectedTurn
import codes.latch.core.SecurityText
import codes.latch.core.ShellUnwrap
import codes.latch.core.TranscriptTurnProjector
import codes.latch.core.VerificationLease
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

enum class TopTab { CODE, AGENTS, APPS, SETTINGS }
enum class CodeSubView { SESSIONS, BOARD }
enum class AgentDetailTab { CHAT, HOME }

@Immutable
data class LiveStreamSnapshot(
  val sessionId: String? = null,
  val messageId: String? = null,
  val text: String = "",
  val reasoning: String = "",
  val isRunning: Boolean = false,
)

@Immutable
data class SessionSummaryItem(
  val id: String,
  val title: String,
  val status: String, // "idle" | "running" | "waiting-approval" | "failed"
  val harnessId: String,
  val projectName: String,
  val workspaceId: String? = null,
  val updatedAt: String,
  val relativeTime: String = "",
  val pinned: Boolean,
  val archived: Boolean,
  val waitKind: String?, // "approval" | "question" | "unrecognized" | null
  val pendingQuestions: Int,
  val unread: Boolean = false,
  val phaseLabel: String? = null, // "思考" | "执行" | null
  val reviewShortcutCount: Int = 0,
  val originAppTitle: String? = null,
  val isTeamLead: Boolean = false,
  val parentTeamLeadId: String? = null,
  val teamMemberCount: Int = 0,
  val customAgentId: String? = null,
  val runId: String? = null,
  val modelLabel: String? = null,
  val permissionLevel: String? = null,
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
  val role: String,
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
data class DispatchTaskDraft(
  val id: String,
  val project: String,
  val goal: String,
  val harnessId: String,
  val worktree: Boolean,
  val selected: Boolean = true,
)

@Immutable
data class DispatchConsultationDraft(
  val id: String,
  val agentName: String,
  val question: String,
  val mode: String, // "text-only" | "own-permissions"
  val selected: Boolean = true,
)

@Immutable
data class QuestionPromptItem(
  val id: String,
  val label: String,
  val multiple: Boolean,
  val options: List<ApprovalOptionItem>,
  val input: String? = null,
  val optional: Boolean = false,
  val minimum: Double? = null,
  val maximum: Double? = null,
  val initialText: String? = null,
) {
  val numeric get() = input == "integer" || input == "number"
  val mayCombine get() = multiple || input == "note"

  fun validText(text: String): Boolean {
    val value = text.trim()
    if (value.isEmpty()) return true
    if (value.length > 2000 || input == "options") return false
    if (!numeric) return true
    if (value.any { it !in "0123456789+-.eE" }) return false
    val number = value.toDoubleOrNull()?.takeIf { it.isFinite() } ?: return false
    if (input == "integer" && (number % 1.0 != 0.0 || kotlin.math.abs(number) > 9007199254740991.0)) return false
    return (minimum == null || number >= minimum) && (maximum == null || number <= maximum)
  }

  fun answered(selected: List<String>, text: String): Boolean =
    validText(text) && (optional || selected.isNotEmpty() || text.isNotBlank()) &&
      (multiple || selected.size <= 1) && (mayCombine || selected.isEmpty() || text.isBlank())
}

@Immutable
data class QuestionCardItem(
  val id: String,
  val sessionId: String,
  val title: String,
  val prompts: List<QuestionPromptItem>,
  val canDecline: Boolean = false,
  val nonBlocking: Boolean = false,
  val dispatchConsultations: List<DispatchConsultationDraft> = emptyList(),
  val dispatchTasks: List<DispatchTaskDraft> = emptyList(),
) {
  val isDispatchReview: Boolean
    get() = dispatchConsultations.isNotEmpty() || dispatchTasks.isNotEmpty()
}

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
  val truncated: Boolean = false,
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
        truncated = row["truncated"]?.bool() == true,
      )
    }
  }
}

@Immutable
data class ComposerAttachmentItem(
  val localId: String,
  val name: String,
  val kind: String, // "image" | "file" | "text"
  val sizeLabel: String,
  val progressPercent: Int = 0, // 0..100
  val uploadedAttachmentId: String? = null,
  val error: String? = null,
)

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
  val commitsCount: Int = 0,
)

@Immutable
data class WorkProposalItem(
  val id: String,
  val title: String,
  val summary: String,
  val revision: Int,
)

@Immutable
data class AgentMemoryItem(
  val id: String,
  val text: String,
  val externalSource: Boolean = false,
  val updatedAt: String = "",
)

@Immutable
data class AgentMemoryProposalItem(
  val id: String,
  val text: String,
  val reason: String = "",
)

@Immutable
data class AgentBatchTaskRow(
  val id: String,
  val title: String,
  val status: String,
  val sessionId: String?,
  val summary: String = "",
)

@Immutable
data class AgentBatchItem(
  val id: String,
  val status: String, // "running" | "paused" | "completed" | "waiting-approval"
  val completedCount: Int,
  val totalCount: Int,
  val tasks: List<AgentBatchTaskRow>,
)

@Immutable
data class AutomationScheduleItem(
  val id: String,
  val name: String,
  val prompt: String,
  val scheduleText: String,
  val enabled: Boolean,
  val ownerAgentId: String?,
  val nextRunText: String?,
)

@Immutable
data class PersonalAgentItem(
  val id: String,
  val name: String,
  val description: String,
  val instructions: String,
  val harnessId: String,
  val hue: String,
  val bracket: String = "square",
  val eyes: String = "dot",
  val memoryCount: Int,
  val chatSessionId: String?,
  val activeCodeSessions: Int = 0,
  val status: String = "idle", // "idle" | "running" | "waiting" | "failed"
  val scheduleCount: Int = 0,
)

@Immutable
data class AppCatalogItem(
  val id: String,
  val pluginId: String = "",
  val title: String,
  val summary: String,
  val placement: String,
  val version: String = "",
  val iconName: String = "grid",
  val capabilities: List<String> = emptyList(),
  val revision: Int = 0,
)

@Immutable
data class AppInspectorDetail(
  val appId: String,
  val documentCount: Int = 0,
  val storageBytes: Long = 0L,
  val diagnosticsSummary: String? = null,
  val diagnosticsCount: Int = 0,
)

@Immutable
data class ChangeTurnRecordItem(
  val id: String,
  val label: String,
  val filesCount: Int,
  val additions: Int,
  val deletions: Int,
  val undone: Boolean,
  val state: String,
)

@Immutable
data class ChangedFileItem(
  val path: String,
  val root: String = "",
  val status: String, // "M" | "A" | "D"
  val additions: Int,
  val deletions: Int,
)

@Immutable
data class DiffLineItem(
  val kind: String, // "context" | "add" | "remove" | "hunk"
  val text: String,
  val oldLine: Int? = null,
  val newLine: Int? = null,
)

@Immutable
data class ProjectFileEntry(
  val name: String,
  val path: String,
  val rootId: String = "",
  val isDirectory: Boolean,
  val sizeBytes: Long = 0L,
  val ignored: Boolean = false,
)

@Immutable
data class QuotaMeterRow(
  val harnessId: String,
  val label: String,
  val usedPercent: Int,
  val windowText: String,
  val expiryText: String? = null,
  val state: String, // "normal" | "warning" | "exhausted"
)

@Immutable
data class PendingWriteBanner(
  val requestId: String,
  val description: String,
  val sessionId: String?,
  val promptText: String?,
  val fromCard: Boolean = false,
  val fromQuestion: Boolean = false,
)

@Immutable
data class UndoBanner(
  val message: String,
  val sessionId: String,
  val undoPinned: Boolean? = null,
  val undoArchived: Boolean? = null,
)

@Immutable
data class NotificationBellItem(
  val id: String,
  val sessionId: String?,
  val agentId: String?,
  val title: String,
  val subtitle: String,
  val tone: String, // "approval" | "question" | "failed" | "proposal"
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
  val connectionState: String = "offline", // "offline" | "connecting" | "reconnecting" | "direct" | "relay"
  val connectionModes: Map<String, NativeConnectionMode> = emptyMap(),
  val reconnectingBannerVisible: Boolean = false,
  val contentWindowOpen: Boolean = false,
  val contentWindowExpiresAtMs: Long = 0L,
  val privacyCurtainVisible: Boolean = false,
  val topTab: TopTab = TopTab.CODE,
  val codeSubView: CodeSubView = CodeSubView.SESSIONS,
  val searchQuery: String = "",
  val showArchivedSessions: Boolean = false,
  val collapsedShelves: Set<String> = emptySet(),
  val collapsedTeams: Set<String> = emptySet(),
  val boardMultiColumn: Boolean = false,
  val availableHarnesses: List<String> = listOf("standard"),
  val availableProjects: List<Pair<String, String>> = emptyList(),
  val slashCommands: List<Triple<String, String, String>> = listOf(
    Triple("changes", "查看当前会话的改动、多范围 Diff 与轮次撤回", "操作"),
    Triple("btw", "发起不打断主上下文的旁支提问", "操作"),
    Triple("model", "切换当前会话模型", "配置"),
    Triple("think", "切换思考深度档位", "配置"),
    Triple("permissions", "查看或收紧会话权限档位", "配置"),
    Triple("fork", "从已结算轮次分叉新会话", "会话"),
    Triple("clear", "清空上下文开启新一轮", "会话"),
    Triple("new", "新建会话", "会话"),
  ),
  val promptTemplates: List<Pair<String, String>> = emptyList(),
  val sessions: List<SessionSummaryItem> = emptyList(),
  val notifications: List<NotificationBellItem> = emptyList(),
  val selectedSessionId: String? = null,
  val selectedShelfId: String? = null,
  val returnToAgentId: String? = null,
  val projectedTurns: List<ProjectedTurn> = emptyList(),
  val settledTurns: List<SettledTurnItem> = emptyList(),
  val earlierStartIndex: Int = 0,
  val totalMessageCount: Int = 0,
  val loadingEarlier: Boolean = false,
  val prependGeneration: Int = 0,
  val queueRevision: Int = 0,
  val liveMessageId: String? = null,
  val liveText: String = "",
  val liveReasoning: String = "",
  val activeApprovals: List<ApprovalCardItem> = emptyList(),
  val activeQuestions: List<QuestionCardItem> = emptyList(),
  val queuedPrompts: List<QueuedPromptItem> = emptyList(),
  val composerAttachments: Map<String, List<ComposerAttachmentItem>> = emptyMap(),
  val mentionCandidates: List<ProjectFileEntry> = emptyList(),
  val mentionLoading: Boolean = false,
  val confirmedInlineFiles: Set<String> = emptySet(),
  val sideQuestionAnswer: String? = null,
  val drafts: Map<String, String> = emptyMap(),
  val followUpSteerPreferred: Boolean = true,
  val workItems: List<WorkBoardItem> = emptyList(),
  val workProposals: List<WorkProposalItem> = emptyList(),
  val personalAgents: List<PersonalAgentItem> = emptyList(),
  val selectedAgentId: String? = null,
  val agentDetailTab: AgentDetailTab = AgentDetailTab.CHAT,
  val agentMemories: List<AgentMemoryItem> = emptyList(),
  val agentMemoryProposals: List<AgentMemoryProposalItem> = emptyList(),
  val agentBatches: List<AgentBatchItem> = emptyList(),
  val automations: List<AutomationScheduleItem> = emptyList(),
  val appsCatalog: List<AppCatalogItem> = emptyList(),
  val selectedAppId: String? = null,
  val appInspector: AppInspectorDetail? = null,
  val changesScope: String = "uncommitted", // "turn" | "session" | "uncommitted" | "base"
  val selectedChangeTurnId: String? = null,
  val changeTurns: List<ChangeTurnRecordItem> = emptyList(),
  val changedFiles: List<ChangedFileItem> = emptyList(),
  val selectedDiffPath: String? = null,
  val selectedDiffText: String? = null,
  val selectedDiffLines: List<DiffLineItem> = emptyList(),
  val projectFiles: List<ProjectFileEntry> = emptyList(),
  val previewFileTitle: String? = null,
  val previewFileContent: String? = null,
  val previewImageBytes: ByteArray? = null,
  val quotaRows: List<QuotaMeterRow> = emptyList(),
  val usageRange: String = "7d",
  val usageTotalTokensText: String = "—",
  val pendingWrite: PendingWriteBanner? = null,
  val sendingCardPrompt: Boolean = false,
  val sendingAnswerId: String? = null,
  val pendingControls: List<PendingControlRecord> = emptyList(),
  val undoBanner: UndoBanner? = null,
  val toastMessage: String? = null,
  val toastIsError: Boolean = false,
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

  val activeConnectionMode: NativeConnectionMode
    get() = activeHostId?.let { connectionModes[it] } ?: NativeConnectionMode.AUTO

  // A tablet can keep the Code selection while the visible pane belongs to an Agent.
  val conversationId: String?
    get() = when (topTab) {
      TopTab.CODE -> selectedSessionId
      TopTab.AGENTS -> selectedAgent?.chatSessionId
      TopTab.APPS, TopTab.SETTINGS -> null
    }

  val selectedSession: SessionSummaryItem?
    get() = conversationId?.let { sid -> sessions.firstOrNull { it.id == sid } }

  val selectedAgent: PersonalAgentItem?
    get() = personalAgents.firstOrNull { it.id == selectedAgentId }

  val earlierHasMore: Boolean
    get() = earlierStartIndex > 0

  val isZh: Boolean get() = languageChoice == LanguageChoice.ZH_CN
}

class LatchAppViewModel(application: Application) : AndroidViewModel(application) {
  private val vaultStore = AndroidVaultStore(application.applicationContext)
  private val discovery = AndroidNetworkDiscovery(application.applicationContext)
  private val pathDialer = NativePathDialer()
  private val networkFilter = NativeNetworkChangeFilter()
  val identityManager: DeviceIdentityManager = EditionHooks.createIdentityManager(application.applicationContext)

  private val _uiState = MutableStateFlow(LatchUiState())
  val uiState: StateFlow<LatchUiState> = _uiState.asStateFlow()

  /** Leaf-isolated live streaming flow: 10-30 Hz body-only SSE deltas update ONLY this flow, never `uiState`! */
  private val _liveStreamState = MutableStateFlow(LiveStreamSnapshot())
  val liveStreamState: StateFlow<LiveStreamSnapshot> = _liveStreamState.asStateFlow()

  private var workspaceClient: LatchWorkspaceClient? = null
  private var sseJob: Job? = null
  private var reconnectJob: Job? = null
  private var idleLanUpgradeJob: Job? = null
  private var backgroundGraceJob: Job? = null
  private var undoTimerJob: Job? = null
  private var cursorFlushJob: Job? = null
  private var mentionSearchJob: Job? = null
  private var prefetchSessionsJob: Job? = null
  private var currentHostInstanceId: String = ""
  private var publicationGate: NativeTaskPublicationGate? = null
  private var streamCoalescer: LatestFrameCoalescer<NativeTaskCandidate>? = null
  private var streamCoalescerJob: Job? = null
  private var inlineFileResolveJob: Job? = null
  private var queueExpiryJob: Job? = null

  // Single-threaded IO dispatcher guarantees strict FIFO ordering for encrypted vault disk I/O off the Main thread.
  private val vaultIoDispatcher = Dispatchers.IO.limitedParallelism(1)
  private val seenSessionsCache = ConcurrentHashMap<String, SeenSessionsRecord>()
  @Volatile private var stageHydrated = false
  @Volatile private var appearanceMutated = false

  // In-memory LRU of recently read session details & earlier history pages (cleared on background/window expiry!)
  private data class EarlierPage(val before: Int, val start: Int, val messages: List<JsonObject>)
  private val earlierHistoryBySession = ConcurrentHashMap<String, List<JsonObject>>()
  private val prefetchedEarlierPage = ConcurrentHashMap<String, EarlierPage>()
  private val memoryDetails = object : LinkedHashMap<String, JsonObject>(12, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, JsonObject>?): Boolean {
      if (size <= 12 || eldest == null) return false
      earlierHistoryBySession.remove(eldest.key)
      prefetchedEarlierPage.remove(eldest.key)
      return true
    }
  }
  private val appliedCursors = ConcurrentHashMap<String, AppliedSseCursor>()
  private val backgroundGate = Semaphore(2)
  private val projectionGate = ConversationProjectionGate()

  init {
    viewModelScope.launch {
      val bootstrap = withContext(vaultIoDispatcher) {
        val prefs = vaultStore.loadPreferences()
        val devices = vaultStore.loadDevices().filterNot { it.prepared }
        val activeId = prefs.activeHostId?.takeIf { id -> devices.any { it.hostId == id } } ?: devices.firstOrNull()?.hostId
        val controls = activeId?.let { vaultStore.loadPendingControls(it) }.orEmpty()
        val cursors = activeId?.let { vaultStore.loadEventCursors(it) }.orEmpty()
        val seen = activeId?.let { vaultStore.loadSeenSessions(it) }
        val cachedSnap = activeId?.let { vaultStore.loadCachedSnapshotMetadata(it) }
        VaultBootstrap(prefs, devices, activeId, controls, cursors, seen, cachedSnap)
      }
      if (stageHydrated) return@launch
      val modes = bootstrap.prefs.connectionModes.mapValues { NativeConnectionMode.fromWire(it.value) }
      if (bootstrap.activeId != null) {
        appliedCursors.putAll(bootstrap.cursors)
        bootstrap.seen?.let { seenSessionsCache[bootstrap.activeId] = it }
      }
      _uiState.update { prev ->
        if (stageHydrated) return@update prev
        val base = prev.copy(
          pairedDevices = bootstrap.devices,
          activeHostId = bootstrap.activeId,
          connectionModes = modes,
          pendingControls = bootstrap.controls,
        )
        if (appearanceMutated) base
        else base.copy(
          biometricLockEnabled = bootstrap.prefs.biometricLockEnabled,
          themeMode = runCatching { ThemeModeChoice.valueOf(bootstrap.prefs.themeMode) }.getOrDefault(ThemeModeChoice.SYSTEM),
          surfacePalette = runCatching { SurfacePaletteChoice.valueOf(bootstrap.prefs.surfacePalette) }.getOrDefault(SurfacePaletteChoice.INK),
          accentChoice = runCatching { AccentChoice.valueOf(bootstrap.prefs.accentChoice) }.getOrDefault(AccentChoice.BLUE),
          motionChoice = runCatching { MotionChoice.valueOf(bootstrap.prefs.motionChoice) }.getOrDefault(MotionChoice.SYSTEM),
          languageChoice = runCatching { LanguageChoice.valueOf(bootstrap.prefs.languageChoice) }.getOrDefault(LanguageChoice.ZH_CN),
        )
      }
      bootstrap.cachedSnap?.let { if (!stageHydrated) applySnapshotJson(it) }
    }

    discovery.startObservingNetwork { sig ->
      if (networkFilter.observe(sig) == NativeNetworkChangeFilter.Change.CHANGED) {
        pathDialer.clearCooldowns()
        onNetworkRouteChanged(sig.usable, sig.onLocalNetwork)
      }
    }
  }

  private data class VaultBootstrap(
    val prefs: AppPreferencesRecord,
    val devices: List<PreparedNativeDevice>,
    val activeId: String?,
    val controls: List<PendingControlRecord>,
    val cursors: Map<String, AppliedSseCursor>,
    val seen: SeenSessionsRecord?,
    val cachedSnap: JsonObject?,
  )

  private fun onNetworkRouteChanged(usable: Boolean, onLocalNetwork: Boolean) {
    val client = workspaceClient
    if (_uiState.value.privacyCurtainVisible || _uiState.value.activeDevice == null) return
    if (!usable) return
    if (client == null || client.transport.isClosed) {
      triggerReconnectLoop(afterNetworkChange = true)
    } else if (
      onLocalNetwork &&
      client.transport.binding !is LinkBinding.Direct &&
      _uiState.value.activeConnectionMode == NativeConnectionMode.AUTO
    ) {
      scheduleIdleLanUpgrade(delayMs = 350L)
    }
  }

  // --- Lifecycle & Privacy Protection ---

  private fun withdrawContent(background: Boolean = false) {
    inlineFileResolveJob?.cancel()
    mentionSearchJob?.cancel()
    prefetchSessionsJob?.cancel()
    synchronized(memoryDetails) { memoryDetails.clear() }
    earlierHistoryBySession.clear()
    prefetchedEarlierPage.clear()
    publicationGate = null
    projectionGate.clear()
    _liveStreamState.value = LiveStreamSnapshot()
    _uiState.update {
      it.copy(
        privacyCurtainVisible = background || it.privacyCurtainVisible,
        contentWindowOpen = false,
        contentWindowExpiresAtMs = 0L,
        activeQuestions = emptyList(),
        activeApprovals = emptyList(),
        loadingEarlier = false,
        mentionCandidates = emptyList(),
        mentionLoading = false,
        pendingWrite = it.pendingWrite?.takeUnless { pending -> pending.fromCard || pending.fromQuestion },
        queuedPrompts = emptyList(),
        projectedTurns = emptyList(),
        settledTurns = emptyList(),
        liveText = "",
        liveReasoning = "",
        previewFileContent = null,
        previewImageBytes = null,
        selectedDiffText = null,
        selectedDiffLines = emptyList(),
      )
    }
  }

  fun onAppBackgrounded() {
    flushCursorsAsync()
    workspaceClient?.transport?.setPaddingStandby(true)
    withdrawContent(background = true)
    backgroundGraceJob?.cancel()
    backgroundGraceJob = viewModelScope.launch {
      delay(30_000L)
      disconnectCurrentWorkspace(clearWindow = true)
    }
  }

  fun onAppForegrounded(activity: FragmentActivity?) {
    backgroundGraceJob?.cancel()
    _uiState.update { it.copy(privacyCurtainVisible = false) }
    if (_uiState.value.activeDevice == null) return
    val client = workspaceClient
    client?.transport?.setPaddingStandby(false)
    if (client == null || client.transport.isClosed) {
      connectToActiveComputer(activity)
    } else {
      viewModelScope.launch {
        try {
          val lease = client.currentLease
          if (lease != null && lease.isActive()) {
            val updatedLease = withContext(Dispatchers.IO) { client.resumeVerificationWindow(lease) }
            if (!activateWindow(client, updatedLease)) return@launch
            refreshSnapshotAndSelectedSession(client)
            startEventStream(client, _uiState.value.conversationId)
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
    selectConversation { it.copy(topTab = tab) }
    if (tab == TopTab.AGENTS) {
      refreshPersonalAgents()
      refreshAutomations()
    }
    if (tab == TopTab.SETTINGS) refreshUsage(_uiState.value.usageRange)
  }

  fun selectCodeSubView(subView: CodeSubView) {
    _uiState.update { it.copy(codeSubView = subView) }
  }

  fun setSearchQuery(q: String) {
    _uiState.update { it.copy(searchQuery = q) }
  }

  fun toggleShowArchived() {
    _uiState.update { it.copy(showArchivedSessions = !it.showArchivedSessions) }
  }

  fun toggleShelfCollapsed(shelfId: String) {
    _uiState.update { st ->
      val next = if (shelfId in st.collapsedShelves) st.collapsedShelves - shelfId else st.collapsedShelves + shelfId
      st.copy(collapsedShelves = next)
    }
  }

  fun toggleTeamCollapsed(teamLeadId: String) {
    _uiState.update { st ->
      val next = if (teamLeadId in st.collapsedTeams) st.collapsedTeams - teamLeadId else st.collapsedTeams + teamLeadId
      st.copy(collapsedTeams = next)
    }
  }

  fun toggleBoardLayout() {
    _uiState.update { it.copy(boardMultiColumn = !it.boardMultiColumn) }
  }

  fun toggleFollowUpSteerMode(preferSteer: Boolean) {
    _uiState.update { it.copy(followUpSteerPreferred = preferSteer) }
  }

  fun setConnectionMode(hostId: String, mode: NativeConnectionMode, activity: FragmentActivity?) {
    _uiState.update { st ->
      st.copy(connectionModes = st.connectionModes + (hostId to mode))
    }
    persistPreferences()
    if (hostId == _uiState.value.activeHostId) {
      connectToActiveComputer(activity, manualRetry = true)
    }
  }

  fun appendCardPrompt(sessionId: String, text: String) {
    val state = _uiState.value
    if (!state.contentWindowOpen || state.conversationId != sessionId) return
    val draft = state.drafts[sessionId].orEmpty()
    val next = if (draft.isEmpty()) text else "$draft\n\n$text"
    if (next.length > 256_000) {
      postToast(if (state.isZh) "草稿过长，请先缩短草稿。" else "Shorten the draft before adding more text.", isError = true)
      return
    }
    updateDraft(sessionId, next)
    postToast(if (state.isZh) "已添加到草稿" else "Added to draft")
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
    // Inline `@` file mention search with 160 ms debounce & SWR result retention!
    val sid = _uiState.value.conversationId
    if (sid != null && sid == key) {
      val atIdx = value.lastIndexOf('@')
      val validAt = atIdx >= 0 && (atIdx == 0 || value[atIdx - 1].isWhitespace()) &&
        !value.substring(atIdx + 1).contains(' ') && !value.substring(atIdx + 1).contains('\n')
      if (validAt) {
        val mentionQuery = value.substring(atIdx + 1)
        triggerMentionFileSearch(sid, mentionQuery)
      } else if (_uiState.value.mentionCandidates.isNotEmpty() || _uiState.value.mentionLoading) {
        mentionSearchJob?.cancel()
        _uiState.update { it.copy(mentionCandidates = emptyList(), mentionLoading = false) }
      }
    }
  }

  private fun triggerMentionFileSearch(sessionId: String, query: String) {
    val client = workspaceClient ?: return
    mentionSearchJob?.cancel()
    mentionSearchJob = viewModelScope.launch {
      _uiState.update { it.copy(mentionLoading = true) }
      delay(160L)
      try {
        val obj = withContext(Dispatchers.IO) { client.searchTaskFiles(sessionId, query, limit = 16) }
        val arr = (obj["files"] as? JsonArray) ?: (obj["entries"] as? JsonArray) ?: (obj["matches"] as? JsonArray) ?: JsonArray(emptyList())
        val parsed = arr.mapNotNull { el ->
          val e = el as? JsonObject ?: return@mapNotNull null
          val relPath = e["path"]?.str() ?: return@mapNotNull null
          val name = e["name"]?.str() ?: relPath.substringAfterLast('/')
          ProjectFileEntry(
            name = name,
            path = relPath,
            rootId = e["root"]?.str() ?: e["rootId"]?.str() ?: "",
            isDirectory = e["kind"]?.str() == "directory",
            ignored = e["ignored"]?.bool() == true,
          )
        }
        if (workspaceClient === client && _uiState.value.conversationId == sessionId && _uiState.value.contentWindowOpen) {
          _uiState.update { it.copy(mentionCandidates = parsed, mentionLoading = false) }
        }
      } catch (error: CancellationException) {
        throw error
      } catch (_: Exception) {
        _uiState.update { it.copy(mentionLoading = false) }
      }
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
    appearanceMutated = true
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
    val record = AppPreferencesRecord(
      activeHostId = s.activeHostId,
      biometricLockEnabled = s.biometricLockEnabled,
      themeMode = s.themeMode.name,
      surfacePalette = s.surfacePalette.name,
      accentChoice = s.accentChoice.name,
      motionChoice = s.motionChoice.name,
      languageChoice = s.languageChoice.name,
      connectionModes = s.connectionModes.mapValues { it.value.wireValue },
    )
    viewModelScope.launch(vaultIoDispatcher) {
      vaultStore.savePreferences(record)
    }
  }

  fun postToast(message: String, isError: Boolean = false) {
    _uiState.update { it.copy(toastMessage = message, toastIsError = isError) }
  }

  fun clearToast() {
    _uiState.update { it.copy(toastMessage = null, toastIsError = false) }
  }

  // --- Pairing, Dual-Path Racing, Reconnects & Idle LAN Upgrade ---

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
              val updated = withContext(vaultIoDispatcher) { vaultStore.upsertDevice(dev) }
              _uiState.update { st -> st.copy(pairedDevices = updated.filterNot { d -> d.prepared }, activeHostId = dev.hostId) }
            },
          )
        }
        val list = withContext(vaultIoDispatcher) { vaultStore.upsertDevice(enrolled) }.filterNot { it.prepared }
        _uiState.update {
          it.copy(
            pairedDevices = list,
            activeHostId = enrolled.hostId,
            pairing = PairingUiState(inProgress = false),
            toastMessage = "已配对 ${enrolled.hostName}",
            toastIsError = false,
          )
        }
        persistPreferences()
        connectToActiveComputer(activity, manualRetry = true)
      } catch (e: CancellationException) {
        throw e
      } catch (e: Throwable) {
        withContext(vaultIoDispatcher) { identityManager.deleteIdentity(aliasPrefix) }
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
    appliedCursors.clear()
    _liveStreamState.value = LiveStreamSnapshot()
    _uiState.update {
      it.copy(
        activeHostId = hostId,
        selectedSessionId = null,
        selectedAgentId = null,
        projectedTurns = emptyList(),
        settledTurns = emptyList(),
        liveText = "",
        liveReasoning = "",
        pendingControls = emptyList(),
      )
    }
    persistPreferences()
    viewModelScope.launch {
      val (cursors, controls, seen, cachedSnap) = withContext(vaultIoDispatcher) {
        HostSwitchData(
          cursors = vaultStore.loadEventCursors(hostId),
          controls = vaultStore.loadPendingControls(hostId),
          seen = vaultStore.loadSeenSessions(hostId),
          cachedSnap = vaultStore.loadCachedSnapshotMetadata(hostId),
        )
      }
      if (_uiState.value.activeHostId != hostId) return@launch
      appliedCursors.clear()
      appliedCursors.putAll(cursors)
      seen?.let { seenSessionsCache[hostId] = it }
      _uiState.update { it.copy(pendingControls = controls) }
      cachedSnap?.let { applySnapshotJson(it) }
      connectToActiveComputer(activity, manualRetry = true)
    }
  }

  private data class HostSwitchData(
    val cursors: Map<String, AppliedSseCursor>,
    val controls: List<PendingControlRecord>,
    val seen: SeenSessionsRecord?,
    val cachedSnap: JsonObject?,
  )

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
    seenSessionsCache.remove(hostId)
    val remaining = _uiState.value.pairedDevices.filterNot { it.hostId == hostId }
    val nextHostId = remaining.firstOrNull()?.hostId
    _liveStreamState.value = LiveStreamSnapshot()
    _uiState.update {
      it.copy(
        pairedDevices = remaining,
        activeHostId = nextHostId,
        selectedSessionId = null,
        selectedAgentId = null,
        queuedPrompts = emptyList(),
        projectedTurns = emptyList(),
        settledTurns = emptyList(),
        sessions = emptyList(),
        workItems = emptyList(),
        toastMessage = "已移除本机连接资料与缓存",
        toastIsError = false,
      )
    }
    persistPreferences()
    viewModelScope.launch(vaultIoDispatcher) {
      target?.let { identityManager.deleteIdentity(it.keyAliasPrefix) }
      vaultStore.removeDevice(hostId)
    }
  }

  fun connectToActiveComputer(activity: FragmentActivity?, manualRetry: Boolean = false) {
    val device = _uiState.value.activeDevice ?: return
    reconnectJob?.cancel()
    val retainedLease = workspaceClient?.currentLease?.takeIf { it.hostId == device.hostId && it.isActive() }
    _uiState.update {
      it.copy(
        connectionState = if (retainedLease != null) "reconnecting" else "connecting",
        reconnectingBannerVisible = manualRetry,
      )
    }

    reconnectJob = viewModelScope.launch {
      // Calm 1.2s notice delay (`PhoneReconnectPresentation.noticeDelay`) so sub-second handoffs never flash a banner!
      val bannerTimer = launch {
        delay(NativeReconnectPolicy.NOTICE_DELAY_MS)
        _uiState.update { it.copy(reconnectingBannerVisible = true) }
      }
      try {
        val identity = identityManager.getOrCreateIdentity(
          aliasPrefix = device.keyAliasPrefix,
          requireBiometricForVerification = _uiState.value.biometricLockEnabled && retainedLease == null,
          activity = activity,
        )
        val winner = withContext(Dispatchers.IO) {
          dialRacedTransport(device, identity, recovering = retainedLease != null, manualRetry = manualRetry)
        }
        val client = LatchWorkspaceClient(
          profile = device,
          identity = identity,
          transport = winner.transport,
          companionDialer = {
            dialRacedTransport(device, identity, recovering = false, manualRetry = false).transport
          },
        )
        withContext(Dispatchers.IO) { client.checkRevocation() }
        bannerTimer.cancel()
        disconnectCurrentWorkspace(clearWindow = false)
        workspaceClient = client
        publicationGate?.replaceConnection()
        _uiState.update {
          it.copy(
            connectionState = winner.kind.wireLabel(),
            reconnectingBannerVisible = false,
          )
        }

        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        withContext(vaultIoDispatcher) {
          vaultStore.cacheSnapshotMetadata(device.hostId, snap)
          ensureSeenLoadedIo(device.hostId)
        }
        applySnapshotJson(snap)

        if (retainedLease != null && retainedLease.isActive()) {
          try {
            val resumed = withContext(Dispatchers.IO) { client.resumeVerificationWindow(retainedLease) }
            if (!activateWindow(client, resumed)) return@launch
            refreshSnapshotAndSelectedSession(client)
            startEventStream(client, _uiState.value.conversationId)
          } catch (_: Exception) {
            openWindowAndSync(client, activity)
          }
        } else {
          openWindowAndSync(client, activity)
        }

        // If connected via Relay in AUTO mode, schedule a quiet background check for Direct LAN upgrade!
        if (winner.kind == NativePathKind.RELAY && _uiState.value.activeConnectionMode == NativeConnectionMode.AUTO) {
          scheduleIdleLanUpgrade(delayMs = 1000L)
        }
      } catch (e: CancellationException) {
        bannerTimer.cancel()
        throw e
      } catch (e: NativeException) {
        bannerTimer.cancel()
        if (e.code == NativeFailureCode.REVOKED) {
          removePairedComputerLocally(device.hostId)
          postToast(NativeFailureCode.REVOKED.messageZh, isError = true)
        } else {
          _uiState.update { it.copy(connectionState = "offline", reconnectingBannerVisible = false) }
          if (manualRetry) postToast(e.message, isError = true)
        }
      } catch (_: Throwable) {
        bannerTimer.cancel()
        _uiState.update { it.copy(connectionState = "offline", reconnectingBannerVisible = false) }
      }
    }
  }

  private fun triggerReconnectLoop(afterNetworkChange: Boolean) {
    if (reconnectJob?.isActive == true || _uiState.value.privacyCurtainVisible) return
    val device = _uiState.value.activeDevice ?: return
    reconnectJob = viewModelScope.launch {
      var attempt = 0
      val bannerJob = launch {
        delay(NativeReconnectPolicy.NOTICE_DELAY_MS)
        _uiState.update { it.copy(reconnectingBannerVisible = true, connectionState = "reconnecting") }
      }
      while (isActive && !_uiState.value.privacyCurtainVisible) {
        val waitMs = NativeReconnectPolicy.backoffDelayMs(attempt, afterNetworkChange && attempt == 0)
        if (waitMs > 0L) delay(waitMs)
        try {
          val identity = identityManager.getOrCreateIdentity(
            aliasPrefix = device.keyAliasPrefix,
            requireBiometricForVerification = false,
            activity = null,
          )
          val retainedLease = workspaceClient?.currentLease?.takeIf { it.isActive() }
          val winner = withContext(Dispatchers.IO) {
            dialRacedTransport(device, identity, recovering = true, manualRetry = false)
          }
          val client = LatchWorkspaceClient(
            profile = device,
            identity = identity,
            transport = winner.transport,
            companionDialer = {
              dialRacedTransport(device, identity, recovering = false, manualRetry = false).transport
            },
          )
          withContext(Dispatchers.IO) { client.checkRevocation() }
          bannerJob.cancel()
          disconnectCurrentWorkspace(clearWindow = false)
          workspaceClient = client
          publicationGate?.replaceConnection()
          _uiState.update {
            it.copy(connectionState = winner.kind.wireLabel(), reconnectingBannerVisible = false)
          }
          if (retainedLease != null && retainedLease.isActive()) {
            runCatching {
              val resumed = withContext(Dispatchers.IO) { client.resumeVerificationWindow(retainedLease) }
              if (!activateWindow(client, resumed)) return@launch
            }
          }
          refreshSnapshotAndSelectedSession(client)
          startEventStream(client, _uiState.value.conversationId)
          if (winner.kind == NativePathKind.RELAY && _uiState.value.activeConnectionMode == NativeConnectionMode.AUTO) {
            scheduleIdleLanUpgrade(delayMs = 1200L)
          }
          return@launch
        } catch (e: NativeException) {
          if (e.code == NativeFailureCode.REVOKED) {
            bannerJob.cancel()
            removePairedComputerLocally(device.hostId)
            return@launch
          }
        } catch (_: CancellationException) {
          bannerJob.cancel()
          return@launch
        } catch (_: Throwable) {
        }
        attempt++
        if (attempt >= 3) {
          _uiState.update { it.copy(connectionState = "offline") }
        }
      }
      bannerJob.cancel()
    }
  }

  private fun scheduleIdleLanUpgrade(delayMs: Long) {
    idleLanUpgradeJob?.cancel()
    idleLanUpgradeJob = viewModelScope.launch(Dispatchers.IO) {
      delay(delayMs)
      val client = workspaceClient ?: return@launch
      if (client.transport.isClosed || client.transport.binding is LinkBinding.Direct) return@launch
      if (_uiState.value.activeConnectionMode != NativeConnectionMode.AUTO) return@launch
      // Wait until workspace has no active non-SSE requests or attachment uploads.
      var quietChecks = 0
      while (isActive && !client.isQuiet && quietChecks++ < 20) {
        delay(350L)
      }
      if (!client.isQuiet) return@launch
      val device = _uiState.value.activeDevice ?: return@launch
      try {
        val identity = identityManager.getOrCreateIdentity(device.keyAliasPrefix, false, null)
        val directWinner = dialRacedTransport(
          device = device,
          identity = identity,
          recovering = false,
          manualRetry = false,
          directOnly = true,
        )
        val upgraded = client.trySeamlessUpgradeToDirect(directWinner.transport)
        if (upgraded) {
          publicationGate?.replaceConnection()
          withContext(Dispatchers.Main) {
            _uiState.update { it.copy(connectionState = "direct", reconnectingBannerVisible = false) }
          }
        }
      } catch (_: Throwable) {
      }
    }
  }

  private suspend fun dialRacedTransport(
    device: PreparedNativeDevice,
    identity: codes.latch.core.NativeIdentityProvider,
    recovering: Boolean,
    manualRetry: Boolean,
    directOnly: Boolean = false,
  ): NativePathDialer.DialWinner {
    val sig = discovery.currentNetworkSignature()
    val mode = _uiState.value.connectionModes[device.hostId] ?: NativeConnectionMode.AUTO
    val book = AddressBookCodecSafe.parseOrNull(device)
    val mdns = if (mode != NativeConnectionMode.RELAY_ONLY && sig.onLocalNetwork && book?.discoveryKey != null) {
      runCatching { discovery.discoverMdnsEndpoint(book.discoveryKey, timeoutMs = 450L) }.getOrNull()
        ?.let { listOf(it.host to it.port) }.orEmpty()
    } else emptyList()

    return pathDialer.race(
      device = device,
      identity = identity,
      discoveredLan = mdns,
      mode = mode,
      onLocalNetwork = sig.onLocalNetwork,
      gatewayHashHex = sig.gatewayHashHex,
      recovering = recovering,
      manualRetry = manualRetry,
      directOnly = directOnly,
    )
  }

  private object AddressBookCodecSafe {
    fun parseOrNull(device: PreparedNativeDevice) = runCatching {
      codes.latch.core.AddressBookCodec.verifySignedAddressBook(
        token = device.signedAddressBook,
        rootSpki = device.rootSpki,
        expectedHostId = device.hostId,
        expectedDeviceId = device.deviceId,
      )
    }.getOrNull()
  }

  private suspend fun activateWindow(client: LatchWorkspaceClient, lease: VerificationLease): Boolean {
    if (workspaceClient !== client || client.currentLease !== lease || !lease.isActive() ||
      _uiState.value.privacyCurtainVisible || _uiState.value.activeHostId != lease.hostId) return false
    _uiState.update {
      it.copy(contentWindowOpen = true, contentWindowExpiresAtMs = lease.expiresAtMs)
    }
    queueExpiryJob?.cancel()
    queueExpiryJob = viewModelScope.launch {
      delay((lease.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L))
      if (_uiState.value.activeHostId == lease.hostId && _uiState.value.contentWindowExpiresAtMs == lease.expiresAtMs)
        withdrawContent()
    }
    restorePendingOutbox(client.profile.hostId, lease)
    return workspaceClient === client && client.currentLease === lease && _uiState.value.contentWindowOpen
  }

  private suspend fun openWindowAndSync(client: LatchWorkspaceClient, activity: FragmentActivity?) {
    val lease = withContext(Dispatchers.IO) { client.openVerificationWindow() }
    if (!activateWindow(client, lease)) return
    try {
      val refreshedBook = withContext(Dispatchers.IO) { client.refreshAddressBook() }
      if (refreshedBook.generation > 0) {
        withContext(vaultIoDispatcher) { vaultStore.upsertDevice(client.profile) }
      }
    } catch (_: Exception) {
    }
    runCatching {
      val tplObj = withContext(Dispatchers.IO) { client.listPromptTemplates() }
      val tpls = (tplObj["prompts"] as? JsonArray)?.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val name = o["name"]?.str() ?: return@mapNotNull null
        val desc = o["description"]?.str() ?: o["content"]?.str()?.take(48) ?: "提示词模板"
        name to desc
      }.orEmpty()
      if (tpls.isNotEmpty()) _uiState.update { it.copy(promptTemplates = tpls) }
    }
    refreshSnapshotAndSelectedSession(client)
    startEventStream(client, _uiState.value.conversationId)
  }

  private fun ensureSeenLoadedIo(hostId: String) {
    if (!seenSessionsCache.containsKey(hostId)) {
      vaultStore.loadSeenSessions(hostId)?.let { seenSessionsCache[hostId] = it }
    }
  }

  private suspend fun restorePendingOutbox(hostId: String, lease: VerificationLease) {
    val (pending, controls) = withContext(vaultIoDispatcher) {
      vaultStore.loadPendingWrites(hostId, lease).firstOrNull() to vaultStore.loadPendingControls(hostId)
    }
    _uiState.update { st ->
      if (st.activeHostId != hostId || !st.contentWindowOpen || workspaceClient?.currentLease !== lease) return@update st
      st.copy(
        pendingControls = controls,
        pendingWrite = pending?.let {
          PendingWriteBanner(
            requestId = it.requestId,
            description = it.description,
            sessionId = it.sessionId,
            promptText = it.promptPreview,
            fromCard = it.isCardPrompt,
            fromQuestion = it.isQuestionAnswer,
          )
        } ?: st.pendingWrite,
      )
    }
  }

  private suspend fun refreshSnapshotAndSelectedSession(client: LatchWorkspaceClient) {
    val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
    withContext(vaultIoDispatcher) {
      vaultStore.cacheSnapshotMetadata(client.profile.hostId, snap)
      ensureSeenLoadedIo(client.profile.hostId)
    }
    applySnapshotJson(snap)
    val selected = _uiState.value.conversationId
    if (selected != null) {
      loadSessionDetail(selected)
    }
  }

  private fun recordCursor(sessionKey: String, epoch: String, seq: Long) {
    val hostId = _uiState.value.activeHostId ?: return
    appliedCursors[sessionKey] = AppliedSseCursor(sessionKey = sessionKey, epoch = epoch, seq = seq)
    if (cursorFlushJob?.isActive != true) {
      cursorFlushJob = viewModelScope.launch(vaultIoDispatcher) {
        delay(1500L)
        val snapshot = appliedCursors.values.toList()
        if (snapshot.isNotEmpty()) vaultStore.saveEventCursors(hostId, snapshot)
      }
    }
  }

  private fun flushCursorsAsync(hostId: String? = _uiState.value.activeHostId) {
    val targetHost = hostId ?: return
    val snapshot = appliedCursors.values.toList()
    if (snapshot.isEmpty()) return
    viewModelScope.launch(vaultIoDispatcher) {
      vaultStore.saveEventCursors(targetHost, snapshot)
    }
  }

  private fun startEventStream(client: LatchWorkspaceClient, sessionId: String?) {
    if (workspaceClient !== client || _uiState.value.conversationId != sessionId) return
    sseJob?.cancel()
    streamCoalescerJob?.cancel()
    streamCoalescer?.close()
    streamCoalescer = null
    val instanceId = currentHostInstanceId
    val cursorKey = sessionId ?: "__list__"
    // Resume SSE ONLY when we have an applied cursor matching the current Host instanceId!
    val savedCursor = appliedCursors[cursorKey]?.takeIf { it.epoch == instanceId }

    if (sessionId != null) {
      val gate = publicationGate?.also { it.bind(instanceId, sessionId) }
        ?: NativeTaskPublicationGate(instanceId, sessionId).also { publicationGate = it }
      val ticket = gate.capture()
      // Event-driven 24 ms coalescer: suspends completely when idle (0% CPU wakeups) and never drops the final frame.
      val coalescer = LatestFrameCoalescer<NativeTaskCandidate>(windowMs = 24L)
      streamCoalescer = coalescer
      streamCoalescerJob = viewModelScope.launch {
        coalescer.collect { cand ->
          val accepted = gate.acceptStream(cand, ticket)
          if (accepted != null && publicationGate === gate && workspaceClient === client) {
            applyTaskDetailOffThread(accepted)
          }
        }
      }
    }
    val targetCoalescer = streamCoalescer
    sseJob = viewModelScope.launch(Dispatchers.IO) {
      try {
        client.observeEvents(
          instanceId = instanceId,
          sessionId = sessionId,
          resumeEpoch = savedCursor?.epoch,
          resumeAfter = savedCursor?.seq,
          onCursor = { ep, seq ->
            recordCursor(cursorKey, ep, seq)
          },
          onTaskCandidate = { cand ->
            targetCoalescer?.offer(cand)
          },
          onRefreshOrInvalidate = { _, payload ->
            // Skip unnecessary full /tasks/:id GET if invalidation explicitly names a different session!
            val targetId = payload?.get("sessionId")?.str() ?: payload?.get("taskId")?.str()
            try {
              val snap = client.getSnapshot()
              withContext(vaultIoDispatcher) {
                vaultStore.cacheSnapshotMetadata(client.profile.hostId, snap)
                ensureSeenLoadedIo(client.profile.hostId)
              }
              withContext(Dispatchers.Main) { applySnapshotJson(snap) }
              val curSid = _uiState.value.conversationId
              if (curSid != null && (targetId == null || targetId == curSid)) {
                loadSessionDetail(curSid)
              }
            } catch (_: Exception) {
            }
          },
        )
        // If SSE stream closed unexpectedly while client is still active, trigger calm reconnect!
        if (isActive && workspaceClient === client && !_uiState.value.privacyCurtainVisible) {
          withContext(Dispatchers.Main) { triggerReconnectLoop(afterNetworkChange = false) }
        }
      } catch (_: CancellationException) {
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.EXPIRED && workspaceClient === client && !_uiState.value.privacyCurtainVisible) {
          withContext(Dispatchers.Main) {
            runCatching { openWindowAndSync(client, null) }.onFailure { triggerReconnectLoop(false) }
          }
        } else if (workspaceClient === client && !_uiState.value.privacyCurtainVisible) {
          withContext(Dispatchers.Main) { triggerReconnectLoop(afterNetworkChange = false) }
        }
      } catch (_: Throwable) {
        if (workspaceClient === client && !_uiState.value.privacyCurtainVisible) {
          withContext(Dispatchers.Main) { triggerReconnectLoop(afterNetworkChange = false) }
        }
      }
    }
  }

  private fun disconnectCurrentWorkspace(clearWindow: Boolean) {
    sseJob?.cancel()
    streamCoalescerJob?.cancel()
    streamCoalescer?.close()
    inlineFileResolveJob?.cancel()
    idleLanUpgradeJob?.cancel()
    sseJob = null
    streamCoalescerJob = null
    streamCoalescer = null
    inlineFileResolveJob = null
    try {
      workspaceClient?.close()
    } catch (_: Exception) {
    }
    workspaceClient = null
    if (clearWindow) {
      queueExpiryJob?.cancel()
      withdrawContent()
      val hostToPurge = _uiState.value.activeHostId
      if (hostToPurge != null) {
        viewModelScope.launch(vaultIoDispatcher) {
          vaultStore.purgeBodyCaches(hostToPurge)
        }
      }
      _uiState.update {
        it.copy(
          connectionState = "offline",
          reconnectingBannerVisible = false,
        )
      }
    }
  }

  // --- Frame-0 Session Hydration, Visible Row Prefetch & `?before=` Pagination ---

  fun prefetchVisibleSessions(sessionIds: List<String>) {
    val client = workspaceClient ?: return
    val lease = client.currentLease?.takeIf { it.isActive() } ?: return
    prefetchSessionsJob?.cancel()
    prefetchSessionsJob = viewModelScope.launch(Dispatchers.IO) {
      delay(240L)
      for (sid in sessionIds.take(4)) {
        if (!isActive || synchronized(memoryDetails) { memoryDetails.containsKey(sid) }) continue
        backgroundGate.withPermit {
          runCatching {
            val (detail, _) = client.getTaskDetail(sid)
            val retained = withContext(Dispatchers.Main) {
              if (workspaceClient !== client || client.currentLease !== lease || !lease.isActive() ||
                !_uiState.value.contentWindowOpen || _uiState.value.conversationId == sid) false
              else synchronized(memoryDetails) {
                // Keep the open transcript's earlier pages while a tablet prefetches more rows in the sidebar.
                _uiState.value.conversationId?.let { memoryDetails[it] }
                memoryDetails.putIfAbsent(sid, detail) == null
              }
            }
            if (!retained) return@runCatching
            withContext(vaultIoDispatcher) {
              vaultStore.cacheTaskDetailBody(client.profile.hostId, sid, detail, lease)
            }
            // Pre-warm AST cache for last 4 messages on Default dispatcher so tap opens in 0 ms!
            val msgs = (detail["messages"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty().takeLast(6)
            withContext(Dispatchers.Default) {
              TranscriptTurnProjector.projectMessages(msgs)
            }
          }
        }
      }
    }
  }

  fun openSession(sessionId: String?, shelfId: String? = null, fromAgentId: String? = null) {
    if (sessionId != null) markSessionSeen(sessionId)
    selectConversation {
      it.copy(
        topTab = TopTab.CODE,
        selectedSessionId = sessionId,
        selectedShelfId = if (sessionId == null) null else shelfId ?: it.selectedShelfId,
        returnToAgentId = fromAgentId,
      )
    }
  }

  /** Publish the selection and withdraw the previous conversation in the same state change. */
  private fun selectConversation(change: (LatchUiState) -> LatchUiState) {
    val before = _uiState.value.conversationId
    _uiState.update { state ->
      val next = change(state)
      if (state.conversationId == next.conversationId) next else next.copy(
        activeQuestions = emptyList(),
        activeApprovals = emptyList(),
        queuedPrompts = emptyList(),
        projectedTurns = emptyList(),
        settledTurns = emptyList(),
        earlierStartIndex = 0,
        totalMessageCount = 0,
        loadingEarlier = false,
        queueRevision = 0,
        liveMessageId = null,
        liveText = "",
        liveReasoning = "",
        sideQuestionAnswer = null,
        selectedDiffPath = null,
        selectedDiffText = null,
        selectedDiffLines = emptyList(),
        previewFileTitle = null,
        previewFileContent = null,
        previewImageBytes = null,
        confirmedInlineFiles = emptySet(),
        mentionCandidates = emptyList(),
        mentionLoading = false,
      )
    }
    val sessionId = _uiState.value.conversationId
    if (before == sessionId) return
    publicationGate = null
    projectionGate.clear()
    _liveStreamState.value = LiveStreamSnapshot()
    inlineFileResolveJob?.cancel()
    mentionSearchJob?.cancel()
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    if (sessionId == null) {
      startEventStream(client, null)
      return
    }
    if (!canShowDetail(client, lease, sessionId)) return
    val gate = NativeTaskPublicationGate(currentHostInstanceId, sessionId)
    publicationGate = gate
    val previewTicket = gate.capture()
    // A delayed vault read, including A → B → A, must never override a live answer or re-enable cached cards.
    val memDetail = synchronized(memoryDetails) { memoryDetails[sessionId] }
    viewModelScope.launch {
      val cached = memDetail ?: withContext(vaultIoDispatcher) {
        vaultStore.loadCachedTaskDetailBody(client.profile.hostId, sessionId, lease)
      }
      if (cached != null && publicationGate === gate && gate.canPreview(previewTicket) && canShowDetail(client, lease, sessionId)) {
        applyTaskDetailOffThread(cached, cached = true)
      }
    }
    viewModelScope.launch {
      loadSessionDetail(sessionId)
      if (publicationGate === gate && canShowDetail(client, lease, sessionId)) startEventStream(client, sessionId)
    }
  }

  fun markSessionSeen(sessionId: String, markUnreadInstead: Boolean = false) {
    val hostId = _uiState.value.activeHostId ?: return
    val session = _uiState.value.sessions.firstOrNull { it.id == sessionId } ?: return
    val nextStamp = if (markUnreadInstead) {
      val ms = (FastTime.parseIsoEpochMs(session.updatedAt) ?: System.currentTimeMillis()) - 1000L
      Instant.ofEpochMilli(ms).toString()
    } else {
      session.updatedAt.ifBlank { Instant.now().toString() }
    }
    val updatedInMem = seenSessionsCache.compute(hostId) { _, existing ->
      val base = existing ?: SeenSessionsRecord(baselineIso = Instant.now().toString())
      base.copy(seen = base.seen + (sessionId to nextStamp))
    }!!
    viewModelScope.launch(vaultIoDispatcher) {
      val persistedBase = vaultStore.loadSeenSessions(hostId) ?: updatedInMem
      val merged = persistedBase.copy(seen = persistedBase.seen + updatedInMem.seen)
      seenSessionsCache[hostId] = merged
      vaultStore.saveSeenSessions(hostId, merged)
    }
    _uiState.update { st ->
      st.copy(
        sessions = st.sessions.map { s -> if (s.id == sessionId) s.copy(unread = markUnreadInstead) else s },
      )
    }
  }

  private fun canShowDetail(client: LatchWorkspaceClient, lease: VerificationLease, sessionId: String): Boolean {
    val state = _uiState.value
    return workspaceClient === client && client.currentLease === lease && lease.isActive() &&
      state.activeHostId == lease.hostId && state.contentWindowOpen && !state.privacyCurtainVisible &&
      state.conversationId == sessionId
  }

  private suspend fun loadSessionDetail(sessionId: String) = withContext(Dispatchers.Main.immediate) {
    val client = workspaceClient ?: return@withContext
    val lease = client.currentLease ?: return@withContext
    if (!canShowDetail(client, lease, sessionId)) return@withContext
    val gate = publicationGate?.also { it.bind(currentHostInstanceId, sessionId) }
      ?: NativeTaskPublicationGate(currentHostInstanceId, sessionId).also { publicationGate = it }
    val ticket = gate.capture()
    try {
      val candidate = withContext(Dispatchers.IO) {
        NativeTaskCandidate.fromHttp(client.getTaskDetail(sessionId).first)
      }
      if (publicationGate !== gate || !canShowDetail(client, lease, sessionId)) return@withContext
      val detail = gate.acceptHttp(candidate, ticket) ?: return@withContext
      if ((detail["summary"] as? JsonObject)?.get("status")?.str() != "running") {
        viewModelScope.launch(vaultIoDispatcher) {
          vaultStore.cacheTaskDetailBody(client.profile.hostId, sessionId, detail, lease)
        }
      }
      applyTaskDetailOffThread(detail)
    } catch (e: NativeException) {
      if (publicationGate === gate && canShowDetail(client, lease, sessionId)) postToast(e.message, isError = true)
    }
  }

  fun prefetchEarlierHistory(sessionId: String) {
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    val gate = publicationGate ?: return
    if (!canShowDetail(client, lease, sessionId)) return
    val beforeIdx = _uiState.value.earlierStartIndex
    if (beforeIdx <= 0 || prefetchedEarlierPage[sessionId]?.before == beforeIdx) return
    viewModelScope.launch(Dispatchers.IO) {
      backgroundGate.withPermit {
        runCatching {
          val page = client.getEarlierMessages(sessionId, beforeIdx)
          val msgs = (page["messages"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
          val nextStart = (page["messageWindow"] as? JsonObject)?.get("start")?.int() ?: (beforeIdx - msgs.size).coerceAtLeast(0)
          if (msgs.isNotEmpty()) {
            withContext(Dispatchers.Default) { TranscriptTurnProjector.projectMessages(msgs) }
            withContext(Dispatchers.Main) {
              if (publicationGate === gate && canShowDetail(client, lease, sessionId) && _uiState.value.earlierStartIndex == beforeIdx) {
                prefetchedEarlierPage[sessionId] = EarlierPage(beforeIdx, nextStart, msgs)
              }
            }
          }
        }
      }
    }
  }

  fun loadEarlierHistory(sessionId: String) {
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    val gate = publicationGate ?: return
    fun current() = publicationGate === gate && canShowDetail(client, lease, sessionId)
    val state = _uiState.value
    if (state.loadingEarlier || state.earlierStartIndex <= 0 || !current()) return
    val beforeIdx = state.earlierStartIndex
    _uiState.update { it.copy(loadingEarlier = true) }

    viewModelScope.launch {
      try {
        val prefetched = prefetchedEarlierPage.remove(sessionId)?.takeIf { it.before == beforeIdx }
        val (newStart, olderMsgs) = if (prefetched != null) {
          prefetched.start to prefetched.messages
        } else {
          val page = withContext(Dispatchers.IO) { client.getEarlierMessages(sessionId, beforeIdx) }
          val msgs = (page["messages"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
          val start = (page["messageWindow"] as? JsonObject)?.get("start")?.int() ?: (beforeIdx - msgs.size).coerceAtLeast(0)
          start to msgs
        }
        if (!current() || _uiState.value.earlierStartIndex != beforeIdx) return@launch
        if (olderMsgs.isEmpty()) {
          _uiState.update { it.copy(earlierStartIndex = 0) }
          return@launch
        }
        val combinedEarlier = olderMsgs + earlierHistoryBySession[sessionId].orEmpty()
        earlierHistoryBySession[sessionId] = combinedEarlier
        val latestDetail = synchronized(memoryDetails) { memoryDetails[sessionId] }
        if (latestDetail != null) {
          applyTaskDetailOffThread(latestDetail, overrideEarlierStart = newStart, bumpPrepend = true, cached = !gate.hasPublished)
        }
      } catch (error: NativeException) {
        if (current()) postToast(error.message, isError = true)
      } finally {
        if (publicationGate === gate) _uiState.update { it.copy(loadingEarlier = false) }
      }
    }
  }

  // --- Sessions, Prompts, Outbox & Window-Free Control Actions ---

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
      postToast("当前未连接电脑", isError = true)
      return
    }
    val reqId = UUID.randomUUID().toString()
    val hostId = client.profile.hostId
    val outboxRecord = PendingWriteRecord(
      requestId = reqId,
      kind = "create-session",
      method = "POST",
      path = "/link/api/tasks",
      description = "新建会话结果尚未确认，可用原请求 ID 安全重试",
      promptPreview = text,
      harnessId = harnessId,
      workspaceId = workspaceId,
    )
    val lease = client.currentLease

    viewModelScope.launch {
      withContext(vaultIoDispatcher) { vaultStore.savePendingWrite(hostId, outboxRecord, lease) }
      try {
        val uploadedIds = _uiState.value.composerAttachments["new"].orEmpty().mapNotNull { it.uploadedAttachmentId }
        val created = withContext(Dispatchers.IO) {
          client.createSession(
            prompt = text,
            harnessId = harnessId,
            workspaceId = workspaceId,
            worktree = if (worktree) true else null,
            workItemId = workItemId,
            attachmentIds = uploadedIds.ifEmpty { null },
            requestId = reqId,
          )
        }
        withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, reqId) }
        updateDraft("new", "")
        clearComposerAttachments("new")
        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        applySnapshotJson(snap)
        val newId = ((created["task"] as? JsonObject)?.get("id")?.str())
          ?: _uiState.value.sessions.firstOrNull()?.id
        if (newId != null) openSession(newId)
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.RESULT_UNKNOWN) {
          _uiState.update {
            it.copy(pendingWrite = PendingWriteBanner(reqId, outboxRecord.description, null, text))
          }
        } else {
          withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, reqId) }
          postToast(e.message, isError = true)
        }
      }
    }
  }

  fun sendSessionPrompt(
    sessionId: String,
    prompt: String,
    queue: Boolean = false,
    steer: Boolean = false,
    freshContext: Boolean = false,
    reuseRequestId: String? = null,
    fromCard: Boolean = false,
  ) {
    val text = prompt.trim()
    val state = _uiState.value
    val client = workspaceClient
    if (state.pendingWrite?.fromQuestion == true || state.sendingAnswerId != null) return
    if (fromCard && (client == null || !state.contentWindowOpen || client.profile.hostId != state.activeHostId)) {
      postToast(if (state.isZh) "请重新连接并打开会话后再发送。" else "Reconnect and reopen the session to send.", isError = true)
      return
    }
    if (client == null || (fromCard && (state.sendingCardPrompt || state.pendingWrite?.requestId != reuseRequestId))) return
    if (fromCard && reuseRequestId == null && state.conversationId != sessionId) return
    val reqId = reuseRequestId ?: UUID.randomUUID().toString()
    val hostId = client.profile.hostId
    val outboxRecord = PendingWriteRecord(
      requestId = reqId,
      kind = if (fromCard) "card-prompt" else "prompt",
      method = "POST",
      path = "/link/api/tasks/$sessionId/prompt",
      sessionId = sessionId,
      description = "发送超时，结果待确认。可用原请求 ID 安全重试，或核对后放弃。",
      promptPreview = text,
      queue = queue,
      steer = steer,
    )
    val uploadedIds = outboxRecord.promptAttachmentIds(
      state.composerAttachments[sessionId].orEmpty().mapNotNull { it.uploadedAttachmentId },
    )
    if (text.isEmpty() && uploadedIds == null) return
    val lease = client.currentLease
    if (fromCard) _uiState.update { it.copy(sendingCardPrompt = true) }

    viewModelScope.launch {
      try {
        withContext(vaultIoDispatcher) { vaultStore.savePendingWrite(hostId, outboxRecord, lease) }
        withContext(Dispatchers.IO) {
          client.sendPrompt(
            sessionId = sessionId,
            prompt = text,
            queue = queue,
            steer = steer,
            freshContext = freshContext,
            attachmentIds = uploadedIds,
            requestId = reqId,
          )
        }
        withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, reqId) }
        if (workspaceClient !== client) return@launch
        if (fromCard) {
          postToast(if (_uiState.value.isZh) "已发送" else "Sent")
        } else {
          updateDraft(sessionId, "")
          clearComposerAttachments(sessionId)
        }
        clearPendingWrite(reqId)
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.RESULT_UNKNOWN) {
          if (workspaceClient !== client || !_uiState.value.contentWindowOpen) return@launch
          _uiState.update {
            it.copy(
              pendingWrite = PendingWriteBanner(
                requestId = reqId,
                description = outboxRecord.description,
                sessionId = sessionId,
                promptText = text,
                fromCard = fromCard,
              ),
            )
          }
        } else {
          withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, reqId) }
          if (workspaceClient !== client) return@launch
          if (fromCard) clearPendingWrite(reqId)
          postToast(e.message, isError = true)
        }
      } finally {
        if (fromCard) _uiState.update { it.copy(sendingCardPrompt = false) }
      }
    }
  }

  private fun clearPendingWrite(requestId: String) {
    _uiState.update { if (it.pendingWrite?.requestId == requestId) it.copy(pendingWrite = null) else it }
  }

  fun retryPendingWrite() {
    val pending = _uiState.value.pendingWrite ?: return
    val hostId = _uiState.value.activeHostId
    val lease = workspaceClient?.currentLease
    viewModelScope.launch {
      val stored = if (hostId != null) {
        withContext(vaultIoDispatcher) {
          vaultStore.loadPendingWrites(hostId, lease).firstOrNull { it.requestId == pending.requestId }
        }
      } else null
      val storedPreview = stored?.promptPreview
      if (hostId != _uiState.value.activeHostId || _uiState.value.pendingWrite != pending) return@launch
      if (pending.fromQuestion || stored?.isQuestionAnswer == true) {
        if (stored?.questionAnswer() == null) {
          postToast(if (_uiState.value.isZh) "原回答暂不可用，请重新验证后再试。" else "The original answer is unavailable. Verify again to retry.", isError = true)
        } else sendQuestion(stored)
        return@launch
      }
      if (pending.sessionId != null) {
        val text = pending.promptText ?: storedPreview.orEmpty()
        if (pending.fromCard && text.isBlank()) {
          postToast(
            if (_uiState.value.isZh) "缺少原消息，请先核对会话记录。" else "Original message unavailable. Check the conversation first.",
            isError = true,
          )
          return@launch
        }
        sendSessionPrompt(
          sessionId = pending.sessionId,
          prompt = text,
          queue = stored?.queue == true,
          steer = stored?.steer == true,
          reuseRequestId = pending.requestId,
          fromCard = pending.fromCard || stored?.isCardPrompt == true,
        )
      } else if (stored?.kind == "create-session" && !storedPreview.isNullOrBlank()) {
        createNewSession(
          prompt = storedPreview,
          harnessId = stored.harnessId ?: "standard",
          workspaceId = stored.workspaceId,
        )
      }
    }
  }

  fun abandonPendingWrite() {
    val pending = _uiState.value.pendingWrite ?: return
    val hostId = _uiState.value.activeHostId
    val client = workspaceClient
    viewModelScope.launch {
      if (pending.fromQuestion) {
        val sessionId = pending.sessionId ?: return@launch
        if (hostId == null || client == null || _uiState.value.sendingAnswerId != null) return@launch
        try {
          val (detail, _) = withContext(Dispatchers.IO) { client.getTaskDetail(sessionId, useConditionalEtag = false) }
          if (workspaceClient !== client || _uiState.value.pendingWrite != pending || detail["summary"]?.jsonObject?.get("id")?.str() != sessionId) return@launch
          withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, pending.requestId) }
          clearPendingWrite(pending.requestId)
          if (workspaceClient === client && _uiState.value.conversationId == sessionId) loadSessionDetail(sessionId)
        } catch (e: NativeException) {
          postToast(e.message, isError = true)
        }
        return@launch
      }
      // Reconcile against Host first (`PhoneModel+Sessions.swift:542-593`) so we never duplicate an already-delivered prompt!
      var alreadyDelivered = false
      if (client != null && pending.sessionId != null) {
        runCatching {
          val (detail, _) = withContext(Dispatchers.IO) { client.getTaskDetail(pending.sessionId, useConditionalEtag = false) }
          val rec = PendingWriteRecord(
            requestId = pending.requestId,
            kind = if (pending.fromCard) "card-prompt" else "prompt",
            method = "POST",
            path = "",
            sessionId = pending.sessionId,
            description = pending.description,
            promptPreview = pending.promptText,
          )
          if (OutboxCodec.wasDeliveredOnHost(rec, detail)) {
            alreadyDelivered = true
            if (workspaceClient === client) loadSessionDetail(pending.sessionId)
          }
        }
      }
      if (hostId != null) withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, pending.requestId) }
      if (hostId != _uiState.value.activeHostId || _uiState.value.pendingWrite != pending) return@launch
      clearPendingWrite(pending.requestId)
      if (alreadyDelivered) {
        postToast("核对完成：消息已送达")
      } else if (!pending.fromCard && pending.sessionId != null && !pending.promptText.isNullOrBlank()) {
        updateDraft(pending.sessionId, pending.promptText)
        postToast("已恢复未确认草稿到输入框")
      }
    }
  }

  /** Window-free control action: works even if 10-minute verification window expired! */
  fun cancelActiveRun(sessionId: String, reuseRequestId: String? = null) {
    val client = workspaceClient ?: return
    val hostId = client.profile.hostId
    val runId = _uiState.value.sessions.firstOrNull { it.id == sessionId }?.runId
    val reqId = reuseRequestId ?: UUID.randomUUID().toString()
    val ctrl = PendingControlRecord(requestId = reqId, kind = "cancel", targetId = sessionId, runId = runId)

    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.cancelRun(sessionId, runId, requestId = reqId) }
        val nextControls = _uiState.value.pendingControls.filterNot { it.requestId == reqId }
        _uiState.update { it.copy(pendingControls = nextControls) }
        withContext(vaultIoDispatcher) { vaultStore.savePendingControls(hostId, nextControls) }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        if (e.code == NativeFailureCode.RESULT_UNKNOWN || e.code == NativeFailureCode.UNAVAILABLE) {
          val nextControls = (_uiState.value.pendingControls.filterNot { it.requestId == reqId } + ctrl).takeLast(8)
          _uiState.update { it.copy(pendingControls = nextControls) }
          withContext(vaultIoDispatcher) { vaultStore.savePendingControls(hostId, nextControls) }
          postToast("停止请求尚未收到确认，已在底部保留重试入口", isError = true)
        } else {
          postToast(e.message, isError = true)
        }
      }
    }
  }

  fun retryPendingControl(control: PendingControlRecord) {
    when (control.kind) {
      "cancel" -> cancelActiveRun(control.targetId, reuseRequestId = control.requestId)
      "reject" -> decideApproval(control.targetId, decision = "reject", reuseRequestId = control.requestId)
    }
  }

  fun dismissPendingControl(requestId: String) {
    val hostId = _uiState.value.activeHostId ?: return
    val next = _uiState.value.pendingControls.filterNot { it.requestId == requestId }
    _uiState.update { it.copy(pendingControls = next) }
    viewModelScope.launch(vaultIoDispatcher) { vaultStore.savePendingControls(hostId, next) }
  }

  fun decideApproval(
    approvalId: String,
    decision: String,
    optionId: String? = null,
    note: String? = null,
    reuseRequestId: String? = null,
  ) {
    val client = workspaceClient
    if (client == null) {
      _uiState.update { st -> st.copy(activeApprovals = st.activeApprovals.filterNot { it.id == approvalId }) }
      return
    }
    val reqId = reuseRequestId ?: UUID.randomUUID().toString()
    val hostId = client.profile.hostId
    val isPlainReject = decision == "reject" && note.isNullOrBlank()
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.resolveApproval(approvalId = approvalId, decision = decision, optionId = optionId, note = note, requestId = reqId)
        }
        val nextControls = _uiState.value.pendingControls.filterNot { it.requestId == reqId }
        _uiState.update { it.copy(pendingControls = nextControls) }
        withContext(vaultIoDispatcher) { vaultStore.savePendingControls(hostId, nextControls) }
        _uiState.value.conversationId?.let { loadSessionDetail(it) }
        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        applySnapshotJson(snap)
      } catch (e: NativeException) {
        if (isPlainReject && (e.code == NativeFailureCode.RESULT_UNKNOWN || e.code == NativeFailureCode.UNAVAILABLE)) {
          val ctrl = PendingControlRecord(requestId = reqId, kind = "reject", targetId = approvalId)
          val nextControls = (_uiState.value.pendingControls.filterNot { it.requestId == reqId } + ctrl).takeLast(8)
          _uiState.update { it.copy(pendingControls = nextControls) }
          withContext(vaultIoDispatcher) { vaultStore.savePendingControls(hostId, nextControls) }
        }
        postToast(e.message, isError = true)
      }
    }
  }

  fun submitQuestionAnswers(
    sessionId: String,
    questionId: String,
    selections: Map<String, List<String>>,
    otherNotes: Map<String, String>,
    decline: Boolean = false,
  ) {
    val client = workspaceClient ?: return
    val state = _uiState.value
    if (!state.contentWindowOpen || state.pendingWrite != null || state.conversationId != sessionId) return
    val card = state.activeQuestions.firstOrNull { it.id == questionId && it.sessionId == sessionId && !it.isDispatchReview } ?: return
    if (decline && !card.canDecline) return
    val items = if (decline) emptyList() else card.prompts.map { q ->
      if (!q.answered(selections[q.id].orEmpty(), otherNotes[q.id].orEmpty())) return
      LatchWorkspaceClient.QuestionAnswerItem(
        questionId = q.id,
        optionIds = selections[q.id].orEmpty(),
        other = otherNotes[q.id]?.takeIf { it.isNotBlank() },
      )
    }
    val requestId = UUID.randomUUID().toString()
    sendQuestion(PendingWriteRecord(
      requestId = requestId, kind = "answer-question", method = "POST", sessionId = sessionId,
      path = "/link/api/tasks/$sessionId/questions/$questionId/answer",
      bodyJson = client.questionAnswerBody(items, requestId, decline).toString(),
      description = if (state.isZh) "回答结果未确认，请核对或重试原回答。" else "Answer unconfirmed. Check the conversation or retry.",
    ))
  }

  private fun sendQuestion(record: PendingWriteRecord) {
    val client = workspaceClient ?: return
    val lease = client.currentLease?.takeIf { it.isActive() } ?: return
    val hostId = client.profile.hostId
    val sessionId = record.sessionId ?: return
    val (questionId, body) = record.questionAnswer() ?: return
    val state = _uiState.value
    if (state.activeHostId != hostId || !state.contentWindowOpen || state.sendingAnswerId != null || state.sendingCardPrompt) return
    if (state.pendingWrite != null && state.pendingWrite.requestId != record.requestId) return
    val retry = state.pendingWrite != null
    _uiState.update { it.copy(sendingAnswerId = record.requestId) }
    viewModelScope.launch {
      try {
        if (!retry) {
          val saved = withContext(vaultIoDispatcher) {
            vaultStore.savePendingWrite(hostId, record, lease)
            vaultStore.loadPendingWrites(hostId, lease).any { it.requestId == record.requestId && it.bodyJson == record.bodyJson }
          }
          if (!saved) {
            withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, record.requestId) }
            if (workspaceClient === client) postToast(
              if (state.isZh) "未能保存回答，尚未提交。请重新验证后重试。" else "Answer not saved or sent. Verify again to retry.",
              isError = true,
            )
            return@launch
          }
        }
        if (workspaceClient !== client || client.currentLease !== lease || !lease.isActive()) return@launch
        withContext(Dispatchers.IO) { client.submitQuestionAnswer(sessionId, questionId, body) }
        withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, record.requestId) }
        if (workspaceClient !== client) return@launch
        clearPendingWrite(record.requestId)
        if (_uiState.value.conversationId == sessionId) loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        val closed = e.hostErrorCode in setOf("question-answered", "question-closed", "question-not-found")
        if (!closed && (retry || e.code == NativeFailureCode.RESULT_UNKNOWN || e.code == NativeFailureCode.UNAVAILABLE)) {
          if (workspaceClient === client && _uiState.value.contentWindowOpen) {
            _uiState.update { it.copy(pendingWrite = PendingWriteBanner(record.requestId, record.description, sessionId, null, fromQuestion = true)) }
          }
        } else {
          withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, record.requestId) }
          if (workspaceClient !== client) return@launch
          clearPendingWrite(record.requestId)
          if (closed && _uiState.value.conversationId == sessionId) loadSessionDetail(sessionId)
        }
        if (workspaceClient === client) postToast(
          if (!closed) e.message else if (state.isZh) "该提问已结束，请查看会话。" else "This question has closed. Check the conversation.",
          isError = !closed,
        )
      } finally {
        _uiState.update { if (it.sendingAnswerId == record.requestId) it.copy(sendingAnswerId = null) else it }
      }
    }
  }

  fun submitDispatchReview(
    sessionId: String,
    questionId: String,
    confirmed: Boolean,
    selectedConsultationIds: Set<String>,
    selectedTaskIds: Set<String>,
    taskHarnessOverrides: Map<String, String>,
    taskWorktreeOverrides: Map<String, Boolean>,
  ) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val body = buildJsonObject {
          put("requestId", UUID.randomUUID().toString())
          if (!confirmed) {
            put("cancelled", true)
          } else {
            put("confirmed", true)
            put("consultations", buildJsonArray { selectedConsultationIds.forEach { add(JsonPrimitive(it)) } })
            put(
              "tasks",
              buildJsonArray {
                for (tid in selectedTaskIds) {
                  add(
                    buildJsonObject {
                      put("id", tid)
                      taskHarnessOverrides[tid]?.let { put("harnessId", it) }
                      taskWorktreeOverrides[tid]?.let { put("worktree", it) }
                    },
                  )
                }
              },
            )
          }
        }
        val res = withContext(Dispatchers.IO) {
          client.transport.requestJson("POST", "/link/api/tasks/$sessionId/questions/$questionId/answer", body)
        }
        if (res.status !in 200..299) {
          postToast("分工确认未能提交（${res.status}）", isError = true)
        } else {
          postToast(if (confirmed) "已确认派发分工" else "已取消本次分工")
          loadSessionDetail(sessionId)
          _uiState.value.selectedAgentId?.let { refreshAgentWorkspaceDetails(it) }
        }
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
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
        postToast(e.message, isError = true)
      }
    }
  }

  fun forkFromTurn(sessionId: String, promptSeed: String) {
    val session = _uiState.value.sessions.firstOrNull { it.id == sessionId }
    createNewSession(
      prompt = promptSeed.ifBlank { "基于上一会话继续推进" },
      harnessId = session?.harnessId ?: "standard",
      workspaceId = session?.workspaceId,
    )
  }

  // --- Interactive Prompt Queue Actions ---

  fun steerQueuedPrompt(sessionId: String, item: QueuedPromptItem) {
    if (_uiState.value.conversationId != sessionId) return
    val client = workspaceClient
    if (client == null) {
      // Stage preview support
      _uiState.update { st -> st.copy(queuedPrompts = st.queuedPrompts.filterNot { it.id == item.id }) }
      postToast("已转为立即引导本轮")
      return
    }
    val runId = _uiState.value.selectedSession?.runId
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          if (runId != null) {
            client.steerQueueItem(sessionId, item.id, runId = runId, contentRevision = item.contentRevision)
          } else {
            client.sendQueueItem(sessionId, item.id, contentRevision = item.contentRevision)
          }
        }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun moveQueuedPrompt(sessionId: String, itemId: String, delta: Int) {
    val rows = _uiState.value.queuedPrompts
    val idx = rows.indexOfFirst { it.id == itemId }
    val targetIdx = idx + delta
    if (idx < 0 || targetIdx !in rows.indices) return
    val baseOrder = rows.map { it.id }
    val reorderedRows = rows.toMutableList().apply {
      val moved = removeAt(idx)
      add(targetIdx, moved)
    }
    val newOrder = reorderedRows.map { it.id }
    // Optimistic local update for zero-lag tactile response
    _uiState.update { it.copy(queuedPrompts = reorderedRows) }

    val client = workspaceClient ?: return
    val baseRev = _uiState.value.queueRevision
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.reorderQueue(sessionId = sessionId, baseOrder = baseOrder, order = newOrder, baseRevision = baseRev)
        }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        loadSessionDetail(sessionId)
        postToast(e.message, isError = true)
      }
    }
  }

  suspend fun fetchFullQueuedPromptText(sessionId: String, item: QueuedPromptItem): Pair<String, Int> {
    val client = workspaceClient ?: return item.text to item.contentRevision
    if (!item.truncated) return item.text to item.contentRevision
    return try {
      val obj = withContext(Dispatchers.IO) { client.getQueueItemContent(sessionId, item.id) }
      val fullText = obj["text"]?.str() ?: item.text
      val rev = obj["contentRevision"]?.int() ?: item.contentRevision
      fullText to rev
    } catch (_: Exception) {
      item.text to item.contentRevision
    }
  }

  fun editQueuedPrompt(sessionId: String, itemId: String, newText: String, contentRevision: Int) {
    val trimmed = newText.trim()
    if (trimmed.isEmpty()) return
    val client = workspaceClient
    if (client == null) {
      _uiState.update { st ->
        st.copy(queuedPrompts = st.queuedPrompts.map { if (it.id == itemId) it.copy(text = trimmed, contentRevision = contentRevision + 1) else it })
      }
      postToast("已更新排队消息")
      return
    }
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.editQueueItem(sessionId, itemId, text = trimmed, contentRevision = contentRevision)
        }
        postToast("已更新排队消息")
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun deleteQueuedPrompt(sessionId: String, itemId: String) {
    _uiState.update { st -> st.copy(queuedPrompts = st.queuedPrompts.filterNot { it.id == itemId }) }
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.deleteQueueItem(sessionId, itemId) }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        loadSessionDetail(sessionId)
        postToast(e.message, isError = true)
      }
    }
  }

  // --- Composer Attachment Upload Tray ---

  fun uploadComposerAttachmentUri(draftKey: String, uri: Uri) {
    val app = getApplication<Application>()
    val client = workspaceClient
    val localId = UUID.randomUUID().toString()
    viewModelScope.launch {
      val (name, mime, bytes) = withContext(Dispatchers.IO) {
        var displayName = "attachment"
        app.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
          if (c.moveToFirst()) displayName = c.getString(0) ?: displayName
        }
        val m = app.contentResolver.getType(uri) ?: "application/octet-stream"
        val raw = app.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: ByteArray(0)
        Triple(displayName, m, raw)
      }
      if (bytes.isEmpty()) {
        postToast("无法读取所选文件内容", isError = true)
        return@launch
      }
      if (bytes.size > 32 * 1024 * 1024) {
        postToast("附件超过 32 MB 上限", isError = true)
        return@launch
      }
      val kind = when {
        mime.startsWith("image/") -> "image"
        mime.startsWith("text/") -> "text"
        else -> "file"
      }
      val sizeLabel = if (bytes.size >= 1_048_576) "${(bytes.size + 524_288) / 1_048_576} MB" else "${maxOf(1, (bytes.size + 512) / 1024)} KB"
      val initialItem = ComposerAttachmentItem(localId = localId, name = name, kind = kind, sizeLabel = sizeLabel, progressPercent = 5)
      _uiState.update { st ->
        val cur = st.composerAttachments[draftKey].orEmpty() + initialItem
        st.copy(composerAttachments = st.composerAttachments + (draftKey to cur))
      }

      if (client == null) {
        _uiState.update { st ->
          val cur = st.composerAttachments[draftKey].orEmpty().map {
            if (it.localId == localId) it.copy(progressPercent = 100, uploadedAttachmentId = "stage_$localId") else it
          }
          st.copy(composerAttachments = st.composerAttachments + (draftKey to cur))
        }
        return@launch
      }

      val session = _uiState.value.sessions.firstOrNull { it.id == draftKey }
      try {
        val uploaded = withContext(Dispatchers.IO) {
          client.uploadAttachment(
            name = name,
            kind = kind,
            bytes = bytes,
            harnessId = session?.harnessId ?: _uiState.value.availableHarnesses.firstOrNull() ?: "standard",
            workspaceId = session?.workspaceId,
            sessionId = session?.id,
            onProgress = { done, total ->
              val pct = ((done * 100L) / maxOf(1, total)).toInt().coerceIn(5, 99)
              _uiState.update { st ->
                val cur = st.composerAttachments[draftKey].orEmpty().map {
                  if (it.localId == localId) it.copy(progressPercent = pct) else it
                }
                st.copy(composerAttachments = st.composerAttachments + (draftKey to cur))
              }
            },
          )
        }
        val attId = uploaded["id"]?.str()
        _uiState.update { st ->
          val cur = st.composerAttachments[draftKey].orEmpty().map {
            if (it.localId == localId) it.copy(progressPercent = 100, uploadedAttachmentId = attId) else it
          }
          st.copy(composerAttachments = st.composerAttachments + (draftKey to cur))
        }
      } catch (e: NativeException) {
        _uiState.update { st ->
          val cur = st.composerAttachments[draftKey].orEmpty().map {
            if (it.localId == localId) it.copy(error = e.message) else it
          }
          st.copy(composerAttachments = st.composerAttachments + (draftKey to cur))
        }
      }
    }
  }

  fun removeComposerAttachment(draftKey: String, localId: String) {
    _uiState.update { st ->
      val cur = st.composerAttachments[draftKey].orEmpty().filterNot { it.localId == localId }
      st.copy(composerAttachments = st.composerAttachments + (draftKey to cur))
    }
  }

  private fun clearComposerAttachments(draftKey: String) {
    _uiState.update { st ->
      if (!st.composerAttachments.containsKey(draftKey)) st
      else st.copy(composerAttachments = st.composerAttachments - draftKey)
    }
  }

  // --- Session Metadata Mutations (Pin, Archive, Rename, Delete) ---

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
        postToast(e.message, isError = true)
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
        postToast(e.message, isError = true)
      }
    }
  }

  fun renameSession(sessionId: String, newTitle: String) {
    val trimmed = newTitle.trim()
    if (trimmed.isEmpty()) return
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.patchSessionMeta(sessionId, title = trimmed) }
        refreshSnapshotAndSelectedSession(client)
        postToast("已更新会话标题")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun deleteSessionPermanently(sessionId: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.deleteSession(sessionId) }
        if (_uiState.value.selectedSessionId == sessionId && _uiState.value.topTab == TopTab.CODE) openSession(null)
        refreshSnapshotAndSelectedSession(client)
        postToast("已删除会话")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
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

  // --- Work Board, Personal Agents Workbench, Apps Inspector, Files & Multi-Scope `/changes` ---

  fun createTodoItem(title: String, prompt: String, priority: String?) {
    val client = workspaceClient ?: return
    if (title.isBlank()) return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.createWorkItem(title = title.trim(), prompt = prompt.trim().ifEmpty { null }, priority = priority)
        }
        refreshSnapshotAndSelectedSession(client)
        postToast("已创建待办")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun updateWorkItemDetails(item: WorkBoardItem, title: String, prompt: String, note: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.patchWorkItem(
            itemId = item.id,
            baseRevision = item.revision,
            title = title.trim().ifEmpty { item.title },
            prompt = prompt.trim(),
            note = note.trim(),
          )
        }
        refreshSnapshotAndSelectedSession(client)
        postToast("已保存待办")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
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
        postToast(e.message, isError = true)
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
        postToast(e.message, isError = true)
      }
    }
  }

  // --- Personal Agents (`我的 Agent` Workbench, In-Place Chat, Batches, Memories & Schedules) ---

  fun refreshPersonalAgents() {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val listObj = withContext(Dispatchers.IO) { client.listPersonalAgents() }
        val agents = parseAgentsList(listObj, _uiState.value.sessions, _uiState.value.automations)
        if (workspaceClient === client) selectConversation { it.copy(personalAgents = agents) }
      } catch (_: Exception) {
      }
    }
  }

  fun refreshAutomations() {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      runCatching {
        val obj = withContext(Dispatchers.IO) { client.listAutomations() }
        val list = (obj["automations"] as? JsonArray)?.mapNotNull { el ->
          val a = el as? JsonObject ?: return@mapNotNull null
          val id = a["id"]?.str() ?: return@mapNotNull null
          AutomationScheduleItem(
            id = id,
            name = a["name"]?.str() ?: "定时任务",
            prompt = a["prompt"]?.str() ?: "",
            scheduleText = (a["schedule"] as? JsonObject)?.get("label")?.str() ?: a["cron"]?.str() ?: "定时执行",
            enabled = a["enabled"]?.bool() != false,
            ownerAgentId = a["customAgentId"]?.str(),
            nextRunText = a["nextRunAt"]?.str()?.let { FastTime.relativeLabel(it) },
          )
        }.orEmpty()
        _uiState.update { it.copy(automations = list) }
      }
    }
  }

  fun selectPersonalAgent(agentId: String?, initialTab: AgentDetailTab = AgentDetailTab.CHAT) {
    selectConversation {
      it.copy(
        topTab = TopTab.AGENTS,
        selectedAgentId = agentId,
        agentDetailTab = initialTab,
        agentMemories = if (agentId == null) emptyList() else it.agentMemories,
        agentMemoryProposals = if (agentId == null) emptyList() else it.agentMemoryProposals,
        agentBatches = if (agentId == null) emptyList() else it.agentBatches,
      )
    }
    if (agentId != null) refreshAgentWorkspaceDetails(agentId)
  }

  fun setAgentDetailTab(tab: AgentDetailTab) {
    _uiState.update { it.copy(agentDetailTab = tab) }
    _uiState.value.selectedAgentId?.let { refreshAgentWorkspaceDetails(it) }
  }

  fun refreshAgentWorkspaceDetails(agentId: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      runCatching {
        val detail = withContext(Dispatchers.IO) { client.getPersonalAgentDetail(agentId) }
        val memories = (detail["memories"] as? JsonArray)?.mapNotNull { el ->
          val m = el as? JsonObject ?: return@mapNotNull null
          val mid = m["id"]?.str() ?: return@mapNotNull null
          AgentMemoryItem(
            id = mid,
            text = m["text"]?.str() ?: m["content"]?.str() ?: "",
            externalSource = m["source"]?.str() == "external" || m["external"]?.bool() == true,
            updatedAt = FastTime.relativeLabel(m["updatedAt"]?.str()),
          )
        }.orEmpty()
        val proposals = (detail["proposals"] as? JsonArray)?.mapNotNull { el ->
          val p = el as? JsonObject ?: return@mapNotNull null
          val pid = p["id"]?.str() ?: return@mapNotNull null
          AgentMemoryProposalItem(pid, p["text"]?.str() ?: "", p["reason"]?.str() ?: "")
        }.orEmpty()
        _uiState.update { it.copy(agentMemories = memories, agentMemoryProposals = proposals) }
      }
      runCatching {
        val bObj = withContext(Dispatchers.IO) { client.listAgentBatches(agentId) }
        val batches = (bObj["batches"] as? JsonArray)?.mapNotNull { el ->
          val b = el as? JsonObject ?: return@mapNotNull null
          val bid = b["id"]?.str() ?: return@mapNotNull null
          val tasks = (b["tasks"] as? JsonArray)?.mapNotNull { tel ->
            val t = tel as? JsonObject ?: return@mapNotNull null
            AgentBatchTaskRow(
              id = t["id"]?.str() ?: "",
              title = t["title"]?.str() ?: t["goal"]?.str() ?: "派发任务",
              status = t["status"]?.str() ?: "running",
              sessionId = t["sessionId"]?.str() ?: t["taskId"]?.str(),
              summary = t["summary"]?.str() ?: "",
            )
          }.orEmpty()
          val doneCount = tasks.count { it.status == "completed" || it.status == "done" || it.status == "idle" }
          AgentBatchItem(
            id = bid,
            status = b["status"]?.str() ?: "running",
            completedCount = doneCount,
            totalCount = tasks.size.coerceAtLeast(1),
            tasks = tasks,
          )
        }.orEmpty()
        _uiState.update { it.copy(agentBatches = batches) }
      }
    }
  }

  fun createPersonalAgent(name: String, description: String, instructions: String, harnessId: String, hue: String = "pine") {
    val client = workspaceClient ?: return
    if (name.isBlank()) return
    viewModelScope.launch {
      try {
        val created = withContext(Dispatchers.IO) {
          client.createPersonalAgent(
            name = name.trim(),
            description = description.trim().ifEmpty { null },
            instructions = instructions.trim().ifEmpty { "先给结论，保持清晰简洁。" },
            harnessId = harnessId,
          )
        }
        refreshPersonalAgents()
        val newId = (created["agent"] as? JsonObject)?.get("id")?.str() ?: created["id"]?.str()
        postToast("已创建 Agent「${name.trim()}」")
        if (newId != null) selectPersonalAgent(newId)
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun sendPersonalAgentPrompt(agent: PersonalAgentItem, prompt: String) {
    val text = prompt.trim()
    if (text.isEmpty()) return
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val res = withContext(Dispatchers.IO) {
          client.startOrSendAgentChat(
            agentId = agent.id,
            harnessId = agent.harnessId,
            prompt = text,
            existingSessionId = agent.chatSessionId,
          )
        }
        if (workspaceClient !== client) return@launch
        if (_uiState.value.drafts["agent_${agent.id}"]?.trim() == text) updateDraft("agent_${agent.id}", "")
        val snap = withContext(Dispatchers.IO) { client.getSnapshot() }
        if (workspaceClient !== client) return@launch
        applySnapshotJson(snap)
        refreshPersonalAgents()
        val sid = (res["task"] as? JsonObject)?.get("id")?.str() ?: agent.chatSessionId
        if (sid != null) {
          selectConversation { st ->
            st.copy(
              personalAgents = st.personalAgents.map { if (it.id == agent.id) it.copy(chatSessionId = sid) else it },
            )
          }
        }
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun openDelegatedSessionFromAgent(agentId: String, sessionId: String) {
    openSession(sessionId, fromAgentId = agentId)
  }

  fun returnToOriginAgent(agentId: String) {
    selectConversation {
      it.copy(
        topTab = TopTab.AGENTS,
        selectedAgentId = agentId,
        agentDetailTab = AgentDetailTab.CHAT,
        selectedSessionId = null,
        selectedShelfId = null,
        returnToAgentId = null,
      )
    }
    refreshAgentWorkspaceDetails(agentId)
  }

  fun addAgentMemory(agentId: String, text: String) {
    val client = workspaceClient ?: return
    if (text.isBlank()) return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.createAgentMemory(agentId, text.trim()) }
        refreshAgentWorkspaceDetails(agentId)
        refreshPersonalAgents()
        postToast("已添加记忆")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun removeAgentMemory(agentId: String, memoryId: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.deleteAgentMemory(agentId, memoryId) }
        refreshAgentWorkspaceDetails(agentId)
        refreshPersonalAgents()
        postToast("已移除记忆")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun actOnAgentMemoryProposal(agentId: String, proposalId: String, save: Boolean) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.decideMemoryProposal(agentId, proposalId, save = save) }
        refreshAgentWorkspaceDetails(agentId)
        refreshPersonalAgents()
        postToast(if (save) "已记入 Agent 记忆" else "已忽略提议")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun controlBatch(agentId: String, batchId: String, action: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.controlAgentBatch(agentId, batchId, action) }
        refreshAgentWorkspaceDetails(agentId)
        postToast("已更新分工状态")
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun toggleAutomation(schedule: AutomationScheduleItem) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.setAutomationEnabled(schedule.id, !schedule.enabled) }
        refreshAutomations()
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun triggerAutomationNow(schedule: AutomationScheduleItem) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.runAutomationNow(schedule.id) }
        postToast("已触发「${schedule.name}」执行")
        refreshAutomations()
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  // --- Apps Companion Inspector ---

  fun openAppInspector(app: AppCatalogItem?) {
    if (app == null) {
      _uiState.update { it.copy(selectedAppId = null, appInspector = null) }
      return
    }
    _uiState.update { it.copy(selectedAppId = app.id, appInspector = AppInspectorDetail(appId = app.id)) }
    val client = workspaceClient ?: return
    if (app.pluginId.isBlank()) return
    viewModelScope.launch {
      var docCount = 0
      var bytes = 0L
      var diagSummary: String? = null
      var diagCount = 0
      runCatching {
        val st = withContext(Dispatchers.IO) { client.getAppDataStatus(app.pluginId, app.id, app.revision) }
        docCount = st["documents"]?.int() ?: st["count"]?.int() ?: 0
        bytes = st["bytes"]?.long() ?: 0L
      }
      runCatching {
        val dg = withContext(Dispatchers.IO) { client.getAppDiagnostics(app.pluginId, app.id, app.revision) }
        val errs = (dg["errors"] as? JsonArray) ?: (dg["entries"] as? JsonArray)
        diagCount = errs?.size ?: 0
        diagSummary = (errs?.firstOrNull() as? JsonObject)?.get("message")?.str()
      }
      _uiState.update {
        it.copy(
          appInspector = AppInspectorDetail(
            appId = app.id,
            documentCount = docCount,
            storageBytes = bytes,
            diagnosticsSummary = diagSummary,
            diagnosticsCount = diagCount,
          ),
        )
      }
    }
  }

  // --- Multi-Scope `/changes` Review (`turn | session | uncommitted | base`) & Turn Undo/Redo ---

  fun loadChangesForSession(
    sessionId: String,
    scope: String? = null,
    turnId: String? = null,
  ) {
    val client = workspaceClient ?: return
    val chosenScope = scope ?: _uiState.value.changesScope
    _uiState.update { it.copy(changesScope = chosenScope, selectedChangeTurnId = turnId ?: it.selectedChangeTurnId) }
    viewModelScope.launch {
      // Load turn records list in parallel when supported
      runCatching {
        val tObj = withContext(Dispatchers.IO) { client.getChangeTurns(sessionId) }
        val turns = (tObj["turns"] as? JsonArray)?.mapNotNull { el ->
          val t = el as? JsonObject ?: return@mapNotNull null
          val tid = t["id"]?.str() ?: return@mapNotNull null
          ChangeTurnRecordItem(
            id = tid,
            label = t["title"]?.str() ?: "轮次 ${tid.takeLast(6)}",
            filesCount = t["files"]?.int() ?: 0,
            additions = t["added"]?.int() ?: t["additions"]?.int() ?: 0,
            deletions = t["removed"]?.int() ?: t["deletions"]?.int() ?: 0,
            undone = t["undone"]?.bool() == true,
            state = t["state"]?.str() ?: "done",
          )
        }.orEmpty()
        _uiState.update { st ->
          val effTurn = turnId ?: st.selectedChangeTurnId ?: turns.lastOrNull()?.id
          st.copy(changeTurns = turns, selectedChangeTurnId = effTurn)
        }
      }

      try {
        val effectiveTurn = if (chosenScope == "turn") (turnId ?: _uiState.value.selectedChangeTurnId) else null
        val obj = withContext(Dispatchers.IO) {
          client.getTaskChanges(sessionId, scope = chosenScope, turnId = effectiveTurn)
        }
        val filesArr = (obj["files"] as? JsonArray) ?: (obj["changes"] as? JsonArray) ?: JsonArray(emptyList())
        val items = filesArr.mapNotNull { el ->
          val f = el as? JsonObject ?: return@mapNotNull null
          val p = f["path"]?.str() ?: return@mapNotNull null
          ChangedFileItem(
            path = p,
            root = f["root"]?.str() ?: "",
            status = f["status"]?.str() ?: "M",
            additions = f["additions"]?.int() ?: f["added"]?.int() ?: 0,
            deletions = f["deletions"]?.int() ?: f["removed"]?.int() ?: 0,
          )
        }
        _uiState.update { it.copy(changedFiles = items) }
        val first = items.firstOrNull()
        if (first != null) {
          loadFileDiff(sessionId, first.path, root = first.root)
        } else {
          _uiState.update { it.copy(selectedDiffPath = null, selectedDiffText = null, selectedDiffLines = emptyList()) }
        }
      } catch (_: Exception) {
        _uiState.update { it.copy(changedFiles = emptyList(), selectedDiffPath = null, selectedDiffText = null, selectedDiffLines = emptyList()) }
      }
    }
  }

  fun loadFileDiff(sessionId: String, path: String, root: String? = null) {
    val client = workspaceClient ?: return
    val scope = _uiState.value.changesScope
    val turnId = if (scope == "turn") _uiState.value.selectedChangeTurnId else null
    val effectiveRoot = root ?: _uiState.value.changedFiles.firstOrNull { it.path == path }?.root
    viewModelScope.launch {
      try {
        val obj = withContext(Dispatchers.IO) {
          client.getFileDiff(sessionId = sessionId, filePath = path, scope = scope, turnId = turnId, root = effectiveRoot)
        }
        val (patch, parsedLines) = withContext(Dispatchers.Default) {
          parseDiffHunks(obj)
        }
        _uiState.update { it.copy(selectedDiffPath = path, selectedDiffText = patch, selectedDiffLines = parsedLines) }
      } catch (e: NativeException) {
        _uiState.update { it.copy(selectedDiffPath = path, selectedDiffText = e.message, selectedDiffLines = emptyList()) }
      }
    }
  }

  fun undoOrRedoTurn(sessionId: String, turnId: String, undo: Boolean) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          if (undo) client.undoTurn(sessionId, turnId) else client.redoTurn(sessionId, turnId)
        }
        postToast(if (undo) "已撤回该轮文件改动" else "已重做该轮文件改动")
        loadChangesForSession(sessionId, scope = _uiState.value.changesScope, turnId = turnId)
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  private fun parseDiffHunks(obj: JsonObject): Pair<String, List<DiffLineItem>> {
    val hunks = obj["hunks"] as? JsonArray
    if (!hunks.isNullOrEmpty()) {
      val linesOut = ArrayList<DiffLineItem>()
      val patchText = buildString {
        hunks.forEachIndexed { idx, hEl ->
          val h = hEl as? JsonObject ?: return@forEachIndexed
          if (idx > 0) append('\n')
          val os = h["oldStart"]?.int() ?: 1
          val ol = h["oldLines"]?.int() ?: 0
          val ns = h["newStart"]?.int() ?: 1
          val nl = h["newLines"]?.int() ?: 0
          val hdr = "@@ -$os,$ol +$ns,$nl @@"
          append(hdr).append('\n')
          linesOut.add(DiffLineItem(kind = "hunk", text = hdr))
          var oldCursor = os
          var newCursor = ns
          (h["lines"] as? JsonArray)?.forEach { lEl ->
            val l = lEl as? JsonObject ?: return@forEach
            val kind = l["kind"]?.str() ?: "context"
            val txt = l["text"]?.str().orEmpty()
            val oNum = l["oldLine"]?.int() ?: if (kind != "add") oldCursor++ else null
            val nNum = l["newLine"]?.int() ?: if (kind != "remove") newCursor++ else null
            val prefix = when (kind) {
              "add" -> "+"
              "remove" -> "-"
              else -> " "
            }
            append(prefix).append(txt).append('\n')
            linesOut.add(DiffLineItem(kind = kind, text = txt, oldLine = oNum, newLine = nNum))
          }
        }
      }.trimEnd()
      return patchText to linesOut
    }
    val raw = obj["patch"]?.str() ?: obj["diff"]?.str() ?: ""
    val fallbackLines = raw.lines().map { line ->
      when {
        line.startsWith("@@") -> DiffLineItem("hunk", line)
        line.startsWith("+") && !line.startsWith("+++") -> DiffLineItem("add", line.removePrefix("+"))
        line.startsWith("-") && !line.startsWith("---") -> DiffLineItem("remove", line.removePrefix("-"))
        else -> DiffLineItem("context", line.removePrefix(" "))
      }
    }
    return raw to fallbackLines
  }

  // --- Project Files & Explicit Bounded Preview (Never Auto-Reads Transcript Attachment Bytes!) ---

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
        _uiState.update { it.copy(projectFiles = parsed, previewFileTitle = null, previewFileContent = null, previewImageBytes = null) }
      } catch (e: NativeException) {
        postToast(e.message, isError = true)
      }
    }
  }

  fun closeFilePreview() {
    _uiState.update { it.copy(previewFileTitle = null, previewFileContent = null, previewImageBytes = null) }
  }

  fun openProjectFilePreview(sessionId: String, referencePath: String) {
    val client = workspaceClient ?: return
    viewModelScope.launch {
      try {
        val resolved = withContext(Dispatchers.IO) { client.resolveTaskFile(sessionId, referencePath) }
        val first = resolved["files"]?.jsonArray?.firstOrNull()?.jsonObject ?: return@launch
        val refusal = first["refusal"]?.str() ?: first["status"]?.str()?.takeIf { it != "ok" }
        if (refusal != null && first["file"] == null) {
          _uiState.update { it.copy(previewFileTitle = referencePath, previewFileContent = "Host 拒绝打开该文件：$refusal", previewImageBytes = null) }
          return@launch
        }
        val fileObj = first["file"]?.jsonObject ?: return@launch
        val handle = fileObj["handle"]?.str() ?: return@launch
        val etag = fileObj["etag"]?.str() ?: return@launch
        val mime = fileObj["mime"]?.str().orEmpty()
        val isImage = mime.startsWith("image/") || referencePath.lowercase().endsWith(".png") ||
          referencePath.lowercase().endsWith(".jpg") || referencePath.lowercase().endsWith(".jpeg") ||
          referencePath.lowercase().endsWith(".webp")
        val maxLen = if (isImage) 2_097_152 else 262_144
        val size = (fileObj["size"]?.int() ?: 0).coerceIn(1, maxLen)
        val bytes = withContext(Dispatchers.IO) {
          client.readFileRange(handle = handle, etag = etag, offset = 0L, length = size, explicitOpen = true)
        }
        if (isImage) {
          _uiState.update { it.copy(previewFileTitle = referencePath, previewImageBytes = bytes, previewFileContent = null) }
        } else {
          _uiState.update { it.copy(previewFileTitle = referencePath, previewFileContent = bytes.decodeToString(), previewImageBytes = null) }
        }
      } catch (e: NativeException) {
        _uiState.update { it.copy(previewFileTitle = referencePath, previewFileContent = e.message, previewImageBytes = null) }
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

  // --- Single-Pass Snapshot & Leaf-Isolated Streaming Detail Projection ---

  fun hydrateStageState(transform: (LatchUiState) -> LatchUiState) {
    stageHydrated = true
    _uiState.update { prev ->
      val next = transform(prev)
      val projected = if (next.settledTurns !== prev.settledTurns && next.settledTurns.isNotEmpty() && next.projectedTurns.isEmpty()) {
        next.settledTurns.map { st ->
          TranscriptTurnProjector.fromSimpleTurn(
            id = st.id,
            role = st.role,
            text = st.text,
            reasoning = st.reasoning,
            toolCalls = st.toolSteps.map { ts ->
              ProjectedToolCall(
                id = ts.id,
                name = ts.name,
                displayCommand = ts.displayCommand,
                commandSpans = codes.latch.core.SyntaxHighlighter.tokenizeShell(ts.displayCommand),
                shellWrapper = ts.shellWrapper,
                status = ts.status,
                outputPreview = ts.outputPreview,
                ansiOutput = codes.latch.core.AnsiParser.parse(ts.outputPreview),
                filePath = ts.filePath,
              )
            },
            attachments = st.attachments,
          )
        }
      } else next.projectedTurns
      val finalState = if (projected !== next.projectedTurns) next.copy(projectedTurns = projected) else next
      _liveStreamState.value = LiveStreamSnapshot(
        sessionId = finalState.conversationId,
        messageId = finalState.liveMessageId,
        text = finalState.liveText,
        reasoning = finalState.liveReasoning,
        isRunning = finalState.selectedSession?.status == "running" || finalState.liveText.isNotEmpty(),
      )
      finalState
    }
  }

  /** Fast leaf-only stage stream update used by `StreamBench` so settled turns & top-level screen skip 100% of recompositions! */
  fun updateLiveStreamOnly(sessionId: String, messageId: String, liveText: String, liveReasoning: String = "", isRunning: Boolean = true) {
    _liveStreamState.value = LiveStreamSnapshot(
      sessionId = sessionId,
      messageId = messageId,
      text = liveText,
      reasoning = liveReasoning,
      isRunning = isRunning,
    )
  }

  fun applySnapshotJson(snapshot: JsonObject) {
    snapshot["instanceId"]?.str()?.let { currentHostInstanceId = it }
    val nowMs = System.currentTimeMillis()
    val hostId = _uiState.value.activeHostId
    val seenRecord = hostId?.let { seenSessionsCache[it] }
    val baselineMs = FastTime.parseIsoEpochMs(seenRecord?.baselineIso) ?: nowMs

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

    val apps = (catalog?.get("apps") as? JsonArray)?.mapNotNull { el ->
      val a = el as? JsonObject ?: return@mapNotNull null
      val id = a["id"]?.str() ?: return@mapNotNull null
      AppCatalogItem(
        id = id,
        pluginId = a["pluginId"]?.str() ?: id.substringBefore(':'),
        title = a["title"]?.str() ?: a["name"]?.str() ?: id,
        summary = a["description"]?.str() ?: "已安装在 Mac 上的应用扩展面板",
        placement = a["placement"]?.str() ?: "apps",
        version = a["version"]?.str() ?: "",
        iconName = a["icon"]?.str() ?: "grid",
        capabilities = (a["capabilities"] as? JsonArray)?.mapNotNull { it.str() }.orEmpty(),
        revision = a["revision"]?.int() ?: 0,
      )
    }.orEmpty()
    val appTitleById = apps.associate { it.id to it.title }

    val globalApprovals = (snapshot["approvals"] as? JsonArray)?.mapNotNull { el ->
      (el as? JsonObject)?.get("taskId")?.str() ?: (el as? JsonObject)?.get("sessionId")?.str()
    }?.toSet().orEmpty()

    val rawTasks = (snapshot["tasks"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
    val memberCountByLead = HashMap<String, Int>()
    for (t in rawTasks) {
      val lead = t["teamLeadId"]?.str()
      if (lead != null) memberCountByLead[lead] = (memberCountByLead[lead] ?: 0) + 1
    }

    val notifications = ArrayList<NotificationBellItem>()
    val tasks = rawTasks.mapNotNull { t ->
      val id = t["id"]?.str() ?: return@mapNotNull null
      val hasAppr = id in globalApprovals || (t["pendingApprovals"]?.int() ?: 0) > 0
      val wsId = t["workspaceId"]?.str() ?: t["projectId"]?.str()
      val updatedAt = t["updatedAt"]?.str() ?: ""
      val updatedMs = FastTime.parseIsoEpochMs(updatedAt) ?: 0L
      val seenMs = seenRecord?.seen?.get(id)?.let(FastTime::parseIsoEpochMs) ?: baselineMs
      val unread = id != _uiState.value.conversationId && updatedMs > seenMs
      val status = t["status"]?.str() ?: "idle"
      val liveObj = t["live"] as? JsonObject
      val activity = liveObj?.get("activity")?.str()
      val phase = when {
        status != "running" -> null
        activity == "thinking" -> "思考"
        activity == "tool" || activity == "executing" -> "执行"
        activity == "starting" -> "启动"
        else -> "运行中"
      }
      val waitKind = BoardWait.waitKindOf(t, hasApproval = hasAppr)
      val title = t["title"]?.str()?.ifBlank { "新会话" } ?: "新会话"
      val customAgentId = t["customAgentId"]?.str() ?: (t["agent"] as? JsonObject)?.get("customAgentId")?.str()
      val originAppId = (t["origin"] as? JsonObject)?.get("app")?.str()

      if (waitKind != null || status == "failed") {
        notifications.add(
          NotificationBellItem(
            id = "notif_$id",
            sessionId = id,
            agentId = customAgentId,
            title = title,
            subtitle = when (waitKind) {
              "approval" -> "等你批准操作"
              "question" -> "等你回答提问"
              else -> if (status == "failed") "运行失败" else "等你处理"
            },
            tone = waitKind ?: "failed",
          ),
        )
      }

      SessionSummaryItem(
        id = id,
        title = title,
        status = status,
        harnessId = t["harnessId"]?.str() ?: "standard",
        projectName = (wsId?.let { projectMap[it] }) ?: t["projectName"]?.str() ?: "对话",
        workspaceId = wsId,
        updatedAt = updatedAt,
        relativeTime = FastTime.relativeLabel(updatedAt, nowMs),
        pinned = t["pinned"]?.bool() == true,
        archived = t["archived"]?.bool() == true,
        waitKind = waitKind,
        pendingQuestions = t["pendingQuestions"]?.int() ?: 0,
        unread = unread,
        phaseLabel = phase,
        reviewShortcutCount = if (status == "idle" && unread) (t["changedFiles"]?.int() ?: 0) else 0,
        originAppTitle = originAppId?.let { appTitleById[it] ?: it },
        isTeamLead = (t["team"] != null && t["teamLeadId"] == null) || (memberCountByLead[id] ?: 0) > 0,
        parentTeamLeadId = t["teamLeadId"]?.str(),
        teamMemberCount = memberCountByLead[id] ?: 0,
        customAgentId = customAgentId,
        runId = t["runId"]?.str() ?: liveObj?.get("runId")?.str(),
        modelLabel = (t["model"] as? JsonObject)?.get("model")?.str(),
        permissionLevel = t["level"]?.str() ?: t["permissionLevel"]?.str(),
      )
    }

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
        commitsCount = (w["commits"] as? JsonArray)?.size ?: 0,
      )
    }.orEmpty()

    val proposals = (snapshot["proposals"] as? JsonArray)?.mapNotNull { el ->
      val p = el as? JsonObject ?: return@mapNotNull null
      val id = p["id"]?.str() ?: return@mapNotNull null
      if (p["status"]?.str() != null && p["status"]?.str() != "pending") return@mapNotNull null
      val title = p["title"]?.str() ?: "Agent 提议待办"
      notifications.add(
        NotificationBellItem("prop_$id", null, null, title, "来自会话的待办建议", "proposal"),
      )
      WorkProposalItem(
        id = id,
        title = title,
        summary = p["summary"]?.str() ?: p["prompt"]?.str() ?: "来自会话的待办建议",
        revision = p["revision"]?.int() ?: 1,
      )
    }.orEmpty()

    val quotas = (catalog?.get("harnesses") as? JsonArray)?.mapNotNull { el ->
      val h = el as? JsonObject ?: return@mapNotNull null
      val hid = h["id"]?.str() ?: return@mapNotNull null
      val q = h["quota"] as? JsonObject ?: return@mapNotNull null
      val pct = (q["usedPercent"]?.double() ?: q["percent"]?.double() ?: 0.0).toInt().coerceIn(0, 100)
      val resetRaw = q["resetAt"]?.str()
      val resetText = resetRaw?.let { FastTime.relativeLabel(it, nowMs).ifEmpty { it } } ?: (q["window"]?.str() ?: "5h 窗口")
      val expiryRaw = q["expiresAt"]?.str() ?: q["subscriptionExpiresAt"]?.str()
      val expiryText = expiryRaw?.take(10)?.let { "订阅至 $it" }
      QuotaMeterRow(
        harnessId = hid,
        label = h["name"]?.str() ?: hid,
        usedPercent = pct,
        windowText = if (resetRaw != null && !resetRaw.contains("重置")) "重置：$resetText" else resetText,
        expiryText = expiryText,
        state = when {
          pct >= 100 -> "exhausted"
          pct >= 80 -> "warning"
          else -> "normal"
        },
      )
    }.orEmpty()

    val agentsFromSnap = (snapshot["customAgents"] as? JsonArray)?.let { arr ->
      arr.mapNotNull { parseSingleAgent(it as? JsonObject, tasks, _uiState.value.automations) }
    }

    selectConversation { prev ->
      prev.copy(
        availableHarnesses = harnesses,
        availableProjects = projects,
        sessions = tasks,
        notifications = notifications,
        workItems = workItems,
        workProposals = proposals,
        quotaRows = if (quotas.isNotEmpty()) quotas else prev.quotaRows,
        appsCatalog = apps,
        personalAgents = agentsFromSnap ?: prev.personalAgents,
      )
    }
  }

  private suspend fun applyTaskDetailOffThread(
    detail: JsonObject,
    overrideEarlierStart: Int? = null,
    bumpPrepend: Boolean = false,
    cached: Boolean = false,
  ) {
    val visibleClient = workspaceClient ?: return
    val lease = visibleClient.currentLease ?: return
    val summaryObj = detail["summary"] as? JsonObject
    val sid = summaryObj?.get("id")?.str() ?: return
    if (!canShowDetail(visibleClient, lease, sid)) return
    if (!cached) synchronized(memoryDetails) { memoryDetails[sid] = detail }
    val status = summaryObj["status"]?.str() ?: "idle"
    val isRunning = status == "running" || status == "waiting-approval"
    val liveMsgId = detail["liveMessageId"]?.str()
    val liveTxt = detail["liveText"]?.str() ?: ""
    val liveReas = detail["liveReasoning"]?.str() ?: ""

    val rawMessagesArr = (detail["messages"] as? JsonArray) ?: (detail["rows"] as? JsonArray) ?: JsonArray(emptyList())
    val apprArr = if (cached) null else detail["approvals"] as? JsonArray
    val questArr = if (cached) null else detail["questions"] as? JsonArray
    val queueArr = if (cached) null else detail["queue"] as? JsonArray

    // Always update the leaf-only liveStreamState immediately so streaming text updates at 30 Hz with 0 UI lag!
    _liveStreamState.value = LiveStreamSnapshot(
      sessionId = sid,
      messageId = liveMsgId,
      text = liveTxt,
      reasoning = liveReas,
      isRunning = isRunning || liveTxt.isNotEmpty() || liveReas.isNotEmpty(),
    )

    // A cached transcript can paint immediately. Only a live detail may re-enable its decision cards.
    val ticket = projectionGate.begin(detail, force = bumpPrepend, cached = cached) ?: return

    val prevProjected = _uiState.value.projectedTurns
    val earlier = earlierHistoryBySession[sid].orEmpty()

    val projected = try {
      withContext(Dispatchers.Default) {
        val tailObjs = rawMessagesArr.mapNotNull { it as? JsonObject }
        val allMessages = if (earlier.isEmpty()) tailObjs else earlier + tailObjs
        TranscriptTurnProjector.projectMessages(allMessages, previousTurns = prevProjected)
      }
    } catch (error: CancellationException) {
      if (projectionGate.isCurrent(ticket)) projectionGate.clear()
      throw error
    }

    if (!projectionGate.isCurrent(ticket) || !canShowDetail(visibleClient, lease, sid)) return
    val msgWindow = detail["messageWindow"] as? JsonObject
    val winStart = overrideEarlierStart ?: (msgWindow?.get("start")?.int()?.let { (it - earlier.size).coerceAtLeast(0) } ?: 0)
    val winTotal = msgWindow?.get("total")?.int() ?: (earlier.size + rawMessagesArr.size)
    val queueRev = detail["queueRevision"]?.int() ?: _uiState.value.queueRevision

    val approvals = apprArr?.mapNotNull { el ->
      val a = el as? JsonObject ?: return@mapNotNull null
      if (a["status"]?.str() != null && a["status"]?.str() != "pending") return@mapNotNull null
      val aid = a["id"]?.str() ?: return@mapNotNull null
      val rawTitle = a["title"]?.str() ?: a["tool"]?.str() ?: "需要你的审批"
      val rawSummary = a["reason"]?.str() ?: a["description"]?.str() ?: ""
      val rawCmd = a["command"]?.str() ?: a["path"]?.str()
      val opts = (a["options"] as? JsonArray)?.mapNotNull { oel ->
        val oo = oel as? JsonObject ?: return@mapNotNull null
        val oid = oo["id"]?.str() ?: return@mapNotNull null
        ApprovalOptionItem(oid, SecurityText.escapeSecurityText(oo["label"]?.str() ?: oid))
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

    val questions = questArr?.mapNotNull { el ->
      val q = el as? JsonObject ?: return@mapNotNull null
      if (q["state"]?.str() != null && q["state"]?.str() != "pending") return@mapNotNull null
      val qid = q["id"]?.str() ?: return@mapNotNull null
      val dispatchObj = q["dispatch"] as? JsonObject
      val consultations = (dispatchObj?.get("consultations") as? JsonArray)?.mapNotNull { cel ->
        val co = cel as? JsonObject ?: return@mapNotNull null
        val cid = co["id"]?.str() ?: return@mapNotNull null
        DispatchConsultationDraft(
          id = cid,
          agentName = SecurityText.escapeSecurityText(co["name"]?.str() ?: "协作 Agent"),
          question = SecurityText.escapeSecurityText(co["question"]?.str() ?: ""),
          mode = co["mode"]?.str() ?: "text-only",
        )
      }.orEmpty()
      val dTasks = (dispatchObj?.get("tasks") as? JsonArray)?.mapNotNull { tel ->
        val to = tel as? JsonObject ?: return@mapNotNull null
        val tid = to["id"]?.str() ?: return@mapNotNull null
        DispatchTaskDraft(
          id = tid,
          project = SecurityText.escapeSecurityText(to["project"]?.str() ?: "工作区"),
          goal = SecurityText.escapeSecurityText(to["goal"]?.str() ?: ""),
          harnessId = to["harnessId"]?.str() ?: "standard",
          worktree = to["worktree"]?.bool() != false,
        )
      }.orEmpty()

      val inputObj = (q["input"] as? JsonObject) ?: q
      val title = SecurityText.escapeSecurityText(
        inputObj["prompt"]?.str() ?: if (consultations.isNotEmpty() || dTasks.isNotEmpty()) "核对 Agent 派发分工" else "Agent 需要你的确认",
      )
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
        QuestionPromptItem(
          iid, ilabel, mult, opts, input = io["input"]?.str(), optional = io["optional"]?.bool() == true,
          minimum = io["minimum"]?.double(), maximum = io["maximum"]?.double(),
          initialText = io["initialText"]?.str()?.takeIf { it.length <= 2000 && io["input"]?.str() != "options" },
        )
      }.orEmpty()
      QuestionCardItem(
        id = qid,
        sessionId = sid,
        title = title,
        prompts = qItems,
        canDecline = q["canDecline"]?.bool() == true,
        nonBlocking = q["nonBlocking"]?.bool() == true,
        dispatchConsultations = consultations,
        dispatchTasks = dTasks,
      )
    }.orEmpty()

    val queue = queueArr?.mapNotNull { el ->
      QueuedPromptItem.fromJson(el as? JsonObject ?: return@mapNotNull null)
    }.orEmpty()

    _uiState.update { prev ->
      val updatedSessions = if (cached) prev.sessions else prev.sessions.map { s ->
        if (s.id == sid) {
          s.copy(
            status = status,
            title = summaryObj["title"]?.str()?.ifBlank { s.title } ?: s.title,
            waitKind = BoardWait.waitKindOf(summaryObj, hasApproval = approvals.isNotEmpty()),
            runId = summaryObj["runId"]?.str() ?: (summaryObj["live"] as? JsonObject)?.get("runId")?.str(),
          )
        } else s
      }

      prev.copy(
        sessions = updatedSessions,
        projectedTurns = projected,
        earlierStartIndex = winStart,
        totalMessageCount = winTotal,
        prependGeneration = if (bumpPrepend) prev.prependGeneration + 1 else prev.prependGeneration,
        queueRevision = queueRev,
        liveMessageId = liveMsgId,
        liveText = _liveStreamState.value.text,
        liveReasoning = _liveStreamState.value.reasoning,
        activeApprovals = approvals,
        activeQuestions = questions,
        queuedPrompts = when {
          prev.privacyCurtainVisible || !prev.contentWindowOpen || prev.contentWindowExpiresAtMs <= System.currentTimeMillis() -> emptyList()
          prev.conversationId != sid -> emptyList()
          else -> queue
        },
      )
    }

    // Asynchronously resolve up to 24 inline code file candidates with bounded concurrency (`Semaphore(6)`).
    val client = workspaceClient
    if (client != null && !isRunning) {
      val candidates = projected.takeLast(4).flatMap { it.assistantFileCandidates }.distinct().take(24)
        .filterNot { it in _uiState.value.confirmedInlineFiles }
      if (candidates.isNotEmpty()) {
        inlineFileResolveJob?.cancel()
        inlineFileResolveJob = viewModelScope.launch(Dispatchers.IO) {
          backgroundGate.withPermit {
            val resolveSem = Semaphore(6)
            val confirmed = coroutineScope {
              candidates.map { path ->
                async {
                  resolveSem.withPermit {
                    runCatching {
                      val res = client.resolveTaskFile(sid, path)
                      val ok = res["files"]?.jsonArray?.firstOrNull()?.jsonObject?.get("file") != null
                      if (ok) path else null
                    }.getOrNull()
                  }
                }
              }.awaitAll().filterNotNull()
            }
            if (confirmed.isNotEmpty() && workspaceClient === client && _uiState.value.conversationId == sid) {
              _uiState.update { it.copy(confirmedInlineFiles = it.confirmedInlineFiles + confirmed) }
            }
          }
        }
      }
    }
  }

  private fun parseAgentsList(
    obj: JsonObject,
    sessions: List<SessionSummaryItem>,
    schedules: List<AutomationScheduleItem>,
  ): List<PersonalAgentItem> {
    val result = ArrayList<PersonalAgentItem>()
    (obj["general"] as? JsonObject)?.let { g ->
      parseSingleAgent(g, sessions, schedules)?.let(result::add)
    }
    (obj["agents"] as? JsonArray)?.forEach { el ->
      parseSingleAgent(el as? JsonObject, sessions, schedules)?.let(result::add)
    }
    return result
  }

  private fun parseSingleAgent(
    a: JsonObject?,
    sessions: List<SessionSummaryItem>,
    schedules: List<AutomationScheduleItem>,
  ): PersonalAgentItem? {
    if (a == null) return null
    val id = a["id"]?.str() ?: return null
    val avatar = a["avatar"] as? JsonObject
    val hue = avatar?.get("hue")?.str() ?: "pine"
    val bracket = avatar?.get("bracket")?.str() ?: "square"
    val eyes = avatar?.get("eyes")?.str() ?: "dot"
    val chatSid = a["sessionId"]?.str() ?: a["chatSessionId"]?.str()
    val agentSessions = sessions.filter { it.customAgentId == id }
    val activeCodeCount = agentSessions.count { it.id != chatSid && !it.archived }
    val status = when {
      agentSessions.any { it.waitKind != null } -> "waiting"
      agentSessions.any { it.status == "running" } -> "running"
      agentSessions.any { it.status == "failed" } -> "failed"
      else -> "idle"
    }
    val schedCount = schedules.count { it.ownerAgentId == id && it.enabled }
    return PersonalAgentItem(
      id = id,
      name = a["name"]?.str() ?: id,
      description = a["description"]?.str() ?: "",
      instructions = a["instructions"]?.str() ?: "",
      harnessId = a["harnessId"]?.str() ?: "standard",
      hue = hue,
      bracket = bracket,
      eyes = eyes,
      memoryCount = a["memoryCount"]?.int() ?: 0,
      chatSessionId = chatSid,
      activeCodeSessions = activeCodeCount,
      status = status,
      scheduleCount = schedCount,
    )
  }

  override fun onCleared() {
    discovery.stopObservingNetwork()
    val hostId = _uiState.value.activeHostId
    val cursorsToFlush = appliedCursors.values.toList()
    if (hostId != null && cursorsToFlush.isNotEmpty()) {
      CoroutineScope(SupervisorJob() + vaultIoDispatcher).launch {
        vaultStore.saveEventCursors(hostId, cursorsToFlush)
      }
    }
    disconnectCurrentWorkspace(clearWindow = false)
    super.onCleared()
  }
}

private fun JsonElement.str(): String? = (this as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
private fun JsonElement.bool(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
private fun JsonElement.int(): Int? = (this as? JsonPrimitive)?.intOrNull
private fun JsonElement.long(): Long? = (this as? JsonPrimitive)?.longOrNull
private fun JsonElement.double(): Double? = (this as? JsonPrimitive)?.doubleOrNull
