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
import codes.latch.core.AgentCommand
import codes.latch.core.PersonalAgentChats
import codes.latch.core.SessionSend
import codes.latch.core.AppliedSseCursor
import codes.latch.core.AttachmentLabel
import codes.latch.core.BoardWait
import codes.latch.core.BackgroundWork
import codes.latch.core.ConversationProjectionGate
import codes.latch.core.SessionEvidence
import codes.latch.core.SessionFollow
import codes.latch.core.SessionFollows
import codes.latch.core.FastTime
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.LatestFrameCoalescer
import codes.latch.core.LinkBinding
import codes.latch.core.NativeConnectionMode
import codes.latch.core.NativeDiscoveryWire
import codes.latch.core.NativeEnrollmentClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.NativeHostRefusal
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
import codes.latch.core.ConfigChange
import codes.latch.core.DraftCommands
import codes.latch.core.PreparedNativeDevice
import codes.latch.core.ProjectedToolCall
import codes.latch.core.ProjectRequests
import codes.latch.core.ProjectedTurn
import codes.latch.core.PromptTemplate
import codes.latch.core.QuestionLimits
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
  val boardGroup: String? = null,
  val evidenceProject: String? = null,
  /** What its Harness still goes on with while it is at rest. */
  val background: Int = 0,
  val commandsVersion: String? = null,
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
  val kind: String? = null,
  /** What the Agent says of choosing it. */
  val warning: String? = null,
) {
  companion object {
    fun fromJson(option: JsonObject): ApprovalOptionItem? {
      val id = option["id"]?.str() ?: return null
      return ApprovalOptionItem(id, SecurityText.escapeSecurityText(option["label"]?.str() ?: id), option["kind"]?.str(),
        option["warning"]?.str()?.trim()?.take(300)?.takeIf { it.isNotEmpty() }?.let(SecurityText::escapeSecurityText))
    }
  }
}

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
  val advisory: Boolean = false,
)

@Immutable
data class DispatchTaskDraft(
  val id: String,
  val project: String,
  val goal: String,
  val harnessId: String,
  val worktree: Boolean,
  val selected: Boolean = true,
  val plan: JsonObject? = null,
  val roleNotes: String? = null,
  val warning: String? = null,
  val worktreeEditable: Boolean = false,
  val harnessEditable: Boolean = false,
  val after: List<String> = emptyList(),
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
  /** What the agent proposes: the card opens with it, and only a press sends it. */
  val initialOptionIds: List<String> = emptyList(),
  val limits: QuestionLimits = QuestionLimits(),
) {
  val numeric get() = input == "integer" || input == "number"
  val mayCombine get() = multiple || input == "note"
  val limited get() = QuestionLimits.Field(multiple, options.size, input)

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
      (multiple || selected.size <= 1) && (mayCombine || selected.isEmpty() || text.isBlank()) &&
      limits.problem(limited, selected.size, text, isZh = true) == null
}

@Immutable
data class QuestionCardItem(
  val id: String,
  val sessionId: String,
  val title: String,
  val prompts: List<QuestionPromptItem>,
  val canDecline: Boolean = false,
  val nonBlocking: Boolean = false,
  val asyncReply: String? = null,
  val answering: Boolean = false,
  val dispatchConsultations: List<DispatchConsultationDraft> = emptyList(),
  val dispatchTasks: List<DispatchTaskDraft> = emptyList(),
  val dispatchHarnesses: List<String> = emptyList(),
) {
  val isDispatchReview: Boolean
    get() = dispatchConsultations.isNotEmpty() || dispatchTasks.isNotEmpty()

  fun answers(selections: Map<String, List<String>>, otherNotes: Map<String, String>): List<LatchWorkspaceClient.QuestionAnswerItem>? {
    if (answering) return null
    val items = prompts.mapNotNull { q ->
      val picked = selections[q.id].orEmpty()
      val other = otherNotes[q.id]?.trim()?.takeIf { it.isNotEmpty() }
      if (!q.answered(picked, other.orEmpty())) return null
      if (asyncReply != null && picked.isEmpty() && other == null) return@mapNotNull null
      LatchWorkspaceClient.QuestionAnswerItem(questionId = q.id, optionIds = picked, other = other)
    }
    return items.takeIf { it.isNotEmpty() }
  }
}

/** Order is the priority of the single status shown when the queue is collapsed. */
enum class QueueStatus { WAITING, SENDING, PAUSED, DROPPED, UNCERTAIN }

@Immutable
data class QueuedPromptItem(
  val id: String,
  val text: String,
  val contentRevision: Int = 0,
  val status: QueueStatus = QueueStatus.WAITING,
  val delivery: String? = null,
  val canSteer: Boolean = false,
  val reason: String? = null,
  val attachmentCount: Int = 0,
  val truncated: Boolean = false,
  /** It waits for this time, not for a turn, and has no place in the order. */
  val sendAt: Long? = null,
) {
  companion object {
    fun fromJson(row: JsonObject): QueuedPromptItem? {
      val id = row["id"]?.str() ?: return null
      val delivery = row["delivery"]?.str()?.takeIf { it.isNotBlank() }
      val status = when {
        delivery in listOf("uncertain", "steer-unknown") -> QueueStatus.UNCERTAIN
        row["state"]?.str() == "dropped" -> QueueStatus.DROPPED
        row["state"]?.str() == "parked" -> QueueStatus.PAUSED
        delivery == "sending" -> QueueStatus.SENDING
        else -> QueueStatus.WAITING
      }
      return QueuedPromptItem(
        id = id,
        text = row["text"]?.str() ?: row["prompt"]?.str() ?: "",
        contentRevision = row["contentRevision"]?.int() ?: 0,
        status = status,
        delivery = delivery,
        canSteer = row["canSteer"]?.bool() == true,
        reason = row["reason"]?.str()?.takeIf { it.isNotBlank() }?.let { SecurityText.escapeSecurityText(it) },
        attachmentCount = row["attachmentCount"]?.int()?.coerceAtLeast(0) ?: 0,
        truncated = row["truncated"]?.bool() == true,
        sendAt = FastTime.parseIsoEpochMs(row["sendAt"]?.str()),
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
  val projectId: String? = null,
  val newWorktree: Boolean = false,
)

@Immutable
data class WorkProposalItem(
  val id: String,
  val title: String,
  val summary: String,
  val revision: Int,
  val review: ProjectRequests.Plan? = null,
)

@Immutable
data class AgentMemoryItem(
  val id: String,
  val text: String,
  val externalSource: Boolean = false,
  val updatedAt: String = "",
  val inferred: Boolean = false,
)

@Immutable
data class AgentMemoryProposalItem(
  val id: String,
  val text: String,
  val reason: String = "",
  val external: Boolean = false,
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
  val revision: Long = 0,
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
  val revision: Long = 0,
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
  val phase: PersonalAgentChats.Phase = if (chatSessionId == null) PersonalAgentChats.Phase.UNCONFIRMED else PersonalAgentChats.Phase.READY,
  val available: Boolean = true,
  val unavailable: String = "",
  val profileVersion: String = "",
  val dispatched: Set<String> = emptySet(),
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
  val fromAgent: Boolean = false,
  val projectId: String? = null,
  val fromConfig: Boolean = false,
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
  val projectId: String? = null,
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
  val projectAccess: ProjectAccess? = null,
  val projectPins: List<String>? = null,
  val projectPinBusy: Boolean = false,
  val projectLeads: Map<String, ProjectLead> = emptyMap(),
  val projectRooms: List<ProjectRoom> = emptyList(),
  val sessionFollows: List<SessionFollow> = emptyList(),
  val projectRoomId: String? = null,
  val projectRoomQuestions: List<QuestionCardItem> = emptyList(),
  val projectReviewId: String? = null,
  val roomDrafts: Map<ProjectRequests.DraftKey, String> = emptyMap(),
  val projectId: String? = null,
  val projectDetail: ProjectDetail? = null,
  val projectBusy: Boolean = false,
  val projectPulse: Long = 0,
  val projectDrafts: Map<String, String> = emptyMap(),
  val projectStartDrafts: Map<String, String> = emptyMap(),
  val unavailableProjects: Set<String> = emptySet(),
  val projectAgents: List<ProjectAgent> = emptyList(),
  val slashHarnesses: SlashHarnesses = SlashHarnesses(),
  val promptTemplates: List<PromptTemplate> = emptyList(),
  /** Of the open conversation; null until a live record of it has come. */
  val sessionFacts: SessionFacts? = null,
  val accountNames: Map<String, String> = emptyMap(),
  val configFlight: ConfigChange? = null,
  /** Background work whose stop is on its way, or was taken and is not yet in the Harness's list. */
  val backgroundStops: Set<String> = emptySet(),
  /** The queued message whose interrupt is on its way. */
  val interruptedBy: String? = null,
  /** The queued message that an interrupt did not send, since the run did not end cleanly. */
  val unsentAfterInterrupt: String? = null,
  /** Sessions whose next message starts a new context. Nothing of it has reached the Host. */
  val clearingSessions: Set<String> = emptySet(),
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
  val queueResumeSupported: Boolean = false,
  /** What this computer's Host can do, by the names of `catalog.features`. */
  val features: Set<String> = emptySet(),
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
  val drafts: Map<String, String> = emptyMap(),
  internal val retainedPrivateDraftIds: Set<String> = emptySet(),
  val followUpSteerPreferred: Boolean = true,
  val workItems: List<WorkBoardItem> = emptyList(),
  val workProposals: List<WorkProposalItem> = emptyList(),
  val personalAgents: List<PersonalAgentItem> = emptyList(),
  val selectedAgentId: String? = null,
  val agentDetailTab: AgentDetailTab = AgentDetailTab.CHAT,
  val agentRequest: String? = null,
  val agentsCreated: Long = 0,
  val agentProfileError: Boolean = false,
  val agentProfileLoading: Boolean = false,
  val agentInstructions: String? = null,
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
  val sendingPromptId: String? = null,
  val sendingAnswerId: String? = null,
  val pendingControls: List<PendingControlRecord> = emptyList(),
  val stopsInFlight: Map<String, String> = emptyMap(),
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

  val chatOwner: PersonalAgentItem?
    get() = if (topTab == TopTab.AGENTS && agentDetailTab == AgentDetailTab.CHAT)
      selectedAgent?.takeIf { it.chatSessionId != null } else null

  fun hasAgentSources(): Boolean = chatOwner != null && contentWindowOpen && !privacyCurtainVisible &&
    projectAccess?.full == true && projectAccess.hostId == activeHostId && (connectionState == "direct" || connectionState == "relay")

  val sendingPrompt: Boolean get() = sendingPromptId != null || configFlight != null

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
  private var templatesJob: Job? = null
  /** The window and the version `promptTemplates` was last read for. */
  private var templatesRead: Pair<VerificationLease, String?>? = null
  private var prefetchSessionsJob: Job? = null
  private var currentHostInstanceId: String = ""
  private var publicationGate: NativeTaskPublicationGate? = null
  private var streamCoalescer: LatestFrameCoalescer<NativeTaskCandidate>? = null
  private var streamCoalescerJob: Job? = null
  private var inlineFileResolveJob: Job? = null
  private var queueExpiryJob: Job? = null

  // Single-threaded IO dispatcher guarantees strict FIFO ordering for encrypted vault disk I/O off the Main thread.
  private val vaultIoDispatcher = Dispatchers.IO.limitedParallelism(1)
  val projects = ProjectController(this, _uiState, { workspaceClient }, vaultStore, vaultIoDispatcher)
  private val agents = AgentWorkspace(this, _uiState, { workspaceClient }, vaultStore, vaultIoDispatcher)
  private val settings = SessionSettings(this, _uiState, { workspaceClient }, vaultStore, vaultIoDispatcher, ::loadSessionDetail)
  internal var snapshotVersion = 0L
    private set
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

  /** Reads the vault once. Before that no computer is known. */
  private val vaultRead: Job

  init {
    vaultRead = viewModelScope.launch {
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
    if (stageHydrated) return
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
    agents.changedSelection()
    inlineFileResolveJob?.cancel()
    mentionSearchJob?.cancel()
    templatesJob?.cancel()
    templatesRead = null
    prefetchSessionsJob?.cancel()
    synchronized(memoryDetails) { memoryDetails.clear() }
    earlierHistoryBySession.clear()
    prefetchedEarlierPage.clear()
    publicationGate = null
    projectionGate.clear()
    _liveStreamState.value = LiveStreamSnapshot()
    _uiState.update {
      val privateDraftIds = it.retainedPrivateDraftIds + it.personalAgents.mapNotNull { row -> row.chatSessionId }
      it.copy(
        privacyCurtainVisible = background || it.privacyCurtainVisible,
        contentWindowOpen = false,
        contentWindowExpiresAtMs = 0L,
        projectAccess = null, projectPins = null, projectPinBusy = false, projectLeads = emptyMap(), projectRooms = emptyList(), sessionFollows = emptyList(), projectRoomId = null, projectRoomQuestions = emptyList(), projectReviewId = null, workProposals = emptyList(), roomDrafts = if (background) it.roomDrafts else emptyMap(), projectId = null, projectDetail = null,
        projectBusy = false, projectDrafts = if (background) it.projectDrafts else emptyMap(), projectStartDrafts = if (background) it.projectStartDrafts else emptyMap(), unavailableProjects = emptySet(), projectAgents = emptyList(),
        notifications = it.notifications.filter { row -> row.projectId == null && row.agentId == null },
        agentMemories = emptyList(), agentMemoryProposals = emptyList(), agentBatches = emptyList(),
        personalAgents = emptyList(), automations = emptyList(), agentInstructions = null, agentRequest = null,
        agentProfileLoading = false, agentProfileError = false,
        sessionFacts = null, backgroundStops = emptySet(), unsentAfterInterrupt = null, promptTemplates = emptyList(),
        drafts = if (background) it.drafts else it.drafts.filterKeys { id -> !id.startsWith("agent_") && id !in privateDraftIds },
        retainedPrivateDraftIds = if (background) privateDraftIds else emptySet(),
        activeQuestions = emptyList(),
        activeApprovals = emptyList(),
        loadingEarlier = false,
        mentionCandidates = emptyList(),
        mentionLoading = false,
        pendingWrite = null, sendingPromptId = null, configFlight = null, accountNames = emptyMap(),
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
    if (stageHydrated) return
    if (vaultRead.isActive) {
      // A cold start is in front before the vault is read. The computer in it is connected to once it is.
      viewModelScope.launch {
        vaultRead.join()
        if (!stageHydrated && workspaceClient == null && !_uiState.value.privacyCurtainVisible) connectToActiveComputer(activity)
      }
      return
    }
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
    if (tab == TopTab.AGENTS) agents.refresh()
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
        configFlight = null, accountNames = emptyMap(), sessionFacts = null,
        projectId = null, projectAccess = null, projectPins = null, projectPinBusy = false, projectDetail = null, projectLeads = emptyMap(), projectRooms = emptyList(), sessionFollows = emptyList(), projectRoomId = null, projectRoomQuestions = emptyList(), projectReviewId = null, workProposals = emptyList(), roomDrafts = emptyMap(), projectAgents = emptyList(),
        projectDrafts = emptyMap(), projectStartDrafts = emptyMap(), unavailableProjects = emptySet(), projectBusy = false, pendingWrite = null,
        availableProjects = emptyList(), sessions = emptyList(), workItems = emptyList(), notifications = emptyList(),
        selectedSessionId = null,
        selectedAgentId = null,
        clearingSessions = emptySet(),
        projectedTurns = emptyList(),
        settledTurns = emptyList(),
        liveText = "",
        liveReasoning = "",
        pendingControls = emptyList(), stopsInFlight = emptyMap(),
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
        clearingSessions = emptySet(),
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
        if (workspaceClient !== client) return@launch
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
      var activeLease = lease
      while (true) {
        val nowMs = System.currentTimeMillis()
        val remainingMs = activeLease.expiresAtMs - nowMs
        if (remainingMs <= 0L) break
        val leadMs = 150_000L
        if (!_uiState.value.biometricLockEnabled && remainingMs > 10_000L) {
          if (remainingMs > leadMs) {
            delay((remainingMs - leadMs).coerceAtLeast(5_000L))
            continue
          }
          val canSign = {
            workspaceClient === client &&
              !client.transport.isClosed &&
              !_uiState.value.privacyCurtainVisible &&
              !_uiState.value.biometricLockEnabled &&
              _uiState.value.activeHostId == activeLease.hostId
          }
          if (canSign()) {
            val renewed = try {
              withContext(Dispatchers.IO) { client.renewVerificationWindow(activeLease, canSign) }
            } catch (cancelled: CancellationException) {
              throw cancelled
            } catch (_: Exception) {
              null
            }
            if (renewed != null && renewed.expiresAtMs > activeLease.expiresAtMs) {
              activeLease = renewed
              _uiState.update { state ->
                if (state.activeHostId == renewed.hostId && state.contentWindowOpen) {
                  state.copy(contentWindowExpiresAtMs = renewed.expiresAtMs)
                } else state
              }
              continue
            }
          }
        }
        delay((activeLease.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L))
        break
      }
      if (_uiState.value.activeHostId == activeLease.hostId && _uiState.value.contentWindowExpiresAtMs == activeLease.expiresAtMs)
        withdrawContent()
    }
    restorePendingOutbox(client.profile.hostId, lease)
    return workspaceClient === client && client.currentLease === lease && _uiState.value.contentWindowOpen
  }

  /** The prompts saved on the computer, for the `/` menu: read once in each window, and again when they change there. */
  private fun loadPromptTemplates(version: String?) {
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    val wanted = lease to version
    if (!_uiState.value.contentWindowOpen || templatesRead == wanted) return
    templatesRead = wanted
    templatesJob?.cancel()
    templatesJob = viewModelScope.launch {
      val templates = try {
        withContext(Dispatchers.IO) { PromptTemplate.list(client.listPromptTemplates()["templates"]) }
      } catch (_: NativeException) {
        // The next snapshot tries again.
        if (templatesRead == wanted) templatesRead = null
        return@launch
      }
      if (workspaceClient === client && client.currentLease === lease && lease.isActive())
        _uiState.update { if (it.contentWindowOpen) it.copy(promptTemplates = templates) else it }
    }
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
            fromAgent = it.kind == AgentCommand.kind,
            fromConfig = it.kind == ConfigChange.KIND,
            projectId = it.workspaceId?.takeIf { _ -> it.kind == "project" },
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
    if (workspaceClient !== client) return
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
              withContext(Dispatchers.Main) { if (workspaceClient === client) applySnapshotJson(snap) }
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
    val initial = _uiState.value
    val before = initial.conversationId
    fun differentOwner(a: LatchUiState, b: LatchUiState): Boolean = a.topTab != b.topTab || a.selectedAgentId != b.selectedAgentId ||
      a.agentDetailTab != b.agentDetailTab || a.projectAccess != b.projectAccess ||
      a.selectedAgent?.chatSessionId != b.selectedAgent?.chatSessionId || a.selectedAgent?.profileVersion != b.selectedAgent?.profileVersion
    _uiState.update { state ->
      val changed = change(state)
      val next = if (!differentOwner(state, changed)) changed else changed.copy(
        agentMemories = emptyList(), agentMemoryProposals = emptyList(), agentBatches = emptyList(), agentInstructions = null,
        agentProfileError = false, agentProfileLoading = false,
      )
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
        sessionFacts = null,
        backgroundStops = emptySet(),
        unsentAfterInterrupt = null,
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
    if (differentOwner(initial, _uiState.value)) {
      agents.changedSelection()
      agents.loadProfile()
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
    if (prompt.isNotBlank()) projects.start(workspaceId ?: "default", prompt, harnessId, worktree, workItemId, fromList = true)
  }

  /** `/new` in a conversation. Until a session has started with them, the words wait in the draft of the next new one. */
  fun startBeside(sessionId: String, prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean) {
    val drafts = _uiState.value.drafts
    // Other words may wait there already. Then the typed line stays in the conversation.
    if (drafts["new"].isNullOrBlank() || drafts[sessionId]?.trim() == "/new") {
      updateDraft("new", prompt)
      updateDraft(sessionId, "")
    }
    createNewSession(prompt, harnessId, workspaceId, worktree)
  }

  /** A new session that takes this conversation along, up to one of its messages. */
  fun continueElsewhere(sessionId: String, upTo: String, prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean) {
    if (prompt.isNotBlank())
      projects.start(workspaceId ?: "default", prompt, harnessId, worktree, null, fromList = true, forkOf = sessionId to upTo)
  }

  internal fun completeStarter(body: JsonObject) {
    val state = _uiState.value
    if (state.drafts["new"]?.trim() == body["prompt"]?.str()) updateDraft("new", "")
    val attachments = state.composerAttachments["new"].orEmpty()
    val sent = (body["attachmentIds"] as? JsonArray).orEmpty().mapNotNull { it.str() }
    if (sent.isNotEmpty() && attachments.map { it.uploadedAttachmentId } == sent) clearComposerAttachments("new")
  }

  fun sendSessionPrompt(
    sessionId: String,
    prompt: String,
    queue: Boolean = false,
    steer: Boolean = false,
    freshContext: Boolean = !queue && !steer && sessionId in _uiState.value.clearingSessions,
    fromCard: Boolean = false,
    sendAt: Long? = null,
  ) {
    val now = _uiState.value
    if (now.conversationId != sessionId || now.pendingWrite != null) return
    val uploaded = now.composerAttachments[sessionId].orEmpty().mapNotNull { it.uploadedAttachmentId }
    val send = SessionSend.capture(sessionId, fromCard, queue, steer, freshContext, uploaded, sendAt?.let { Instant.ofEpochMilli(it).toString() })
    if (prompt.isBlank() && send.attachments.isEmpty()) return
    sendSessionRecord(send.pending(prompt.trim(),
      if (now.isZh) "消息待确认，请先核对原会话。" else "Message unconfirmed. Check the original session."), false)
  }

  /** 清空上下文 marks the next message, 保留上下文 takes it back. Nothing reaches the Host before that message does. */
  fun markClearing(sessionId: String, on: Boolean) {
    _uiState.update { state ->
      val marked = on && state.conversationId == sessionId && state.clearRefusal() == null
      state.copy(clearingSessions = if (marked) state.clearingSessions + sessionId else state.clearingSessions - sessionId)
    }
  }

  /** A press on the goal: the Harness's own command as a message. The draft and a marked next message are left alone. */
  fun sendGoalCommand(sessionId: String, command: String) {
    val state = _uiState.value
    if (state.sessionFacts?.goal?.actions.orEmpty().none { it.command == command }) return
    val running = state.selectedSession?.status in setOf("running", "waiting-approval")
    // Into the run when there is one: the Host queues what has to wait for its end.
    sendSessionPrompt(sessionId, command, steer = running, freshContext = false, fromCard = true)
  }

  /** A way on from the turn that ended: now, or at a time. The draft and a marked next message are left alone. */
  fun sendOnward(sessionId: String, text: String, at: Long?) =
    sendSessionPrompt(sessionId, text, queue = at != null, freshContext = false, fromCard = true, sendAt = at)

  private fun sendSessionRecord(record: PendingWriteRecord, retry: Boolean) {
    val now = _uiState.value
    val send = SessionSend.restore(record) ?: return
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    if (now.sendingPrompt || now.sendingAnswerId != null || now.agentRequest != null || now.projectBusy ||
      now.pendingWrite?.requestId != (if (retry) send.request else null)) return
    if (now.conversationId != send.session) {
      if (retry && now.sessions.any { it.id == send.session } && now.contentWindowOpen && !now.privacyCurtainVisible) {
        val agent = now.personalAgents.firstOrNull { it.chatSessionId == send.session }
        if (agent != null) selectPersonalAgent(agent.id) else openSession(send.session)
        postToast(if (now.isZh) "已打开原会话，请核对后重试。" else "Check the original session before retrying.")
      }
      return
    }
    val text = record.promptPreview ?: return
    val hostId = client.profile.hostId
    val connection = client.epoch
    fun active(): Boolean = workspaceClient === client && client.currentLease === lease && lease.isActive() &&
      _uiState.value.let { it.activeHostId == hostId && it.contentWindowOpen && !it.privacyCurtainVisible && it.sendingPromptId == send.request }
    _uiState.update { it.copy(sendingPromptId = send.request) }
    viewModelScope.launch {
      var dispatched = false
      try {
        val durable = withContext(vaultIoDispatcher) {
          (retry || vaultStore.savePendingWrite(hostId, record, lease)) && vaultStore.loadPendingWrites(hostId, lease).any { it == record }
        }
        if (!durable) throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE)
        val response = withContext(Dispatchers.IO) {
          if (!active() || client.epoch !== connection || _uiState.value.conversationId != send.session)
            throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
          dispatched = true
          client.sendPrompt(sessionId = send.session, prompt = text, queue = send.queue, steer = send.steer,
            freshContext = send.freshContext, attachmentIds = send.attachments.ifEmpty { null },
            sendAt = send.sendAt, requestId = send.request)
        }
        if (!send.confirms(response)) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
        withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, send.request) }
        if (!active()) return@launch
        _uiState.update { it.afterSessionSend(send, text) }
        if (send.card && send.sendAt == null) postToast(if (now.isZh) "已发送" else "Sent")
        clearPendingWrite(send.request)
        if (_uiState.value.conversationId == send.session) loadSessionDetail(send.session)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        val failure = error as? NativeException
        val unknown = retry || dispatched && (failure == null || failure.code in setOf(NativeFailureCode.RESULT_UNKNOWN,
          NativeFailureCode.CONTEXT_CHANGED, NativeFailureCode.EXPIRED, NativeFailureCode.REVOKED, NativeFailureCode.FORBIDDEN))
        if (!unknown) withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, send.request) }
        if (!active()) return@launch
        if (unknown) _uiState.update {
          it.copy(pendingWrite = PendingWriteBanner(send.request, record.description, send.session, text, fromCard = send.card))
        }
        val message = if (unknown) record.description else failure?.message ?: if (now.isZh) "未发送，请重试。" else "Not sent. Try again."
        postToast(message, true)
      } finally {
        _uiState.update { if (it.sendingPromptId == send.request) it.copy(sendingPromptId = null) else it }
      }
    }
  }

  private fun clearPendingWrite(requestId: String) {
    _uiState.update { if (it.pendingWrite?.requestId == requestId) it.copy(pendingWrite = null) else it }
  }

  fun chooseSessionConfig(sessionId: String, id: String, value: String) = settings.choose(sessionId, id, value)

  suspend fun readDraftCommands(target: DraftCommandTarget): DraftCommands? {
    val client = workspaceClient ?: return null
    val lease = client.currentLease ?: return null
    val epoch = client.epoch
    fun current() = workspaceClient === client && client.epoch === epoch && lease.isActive() &&
      client.currentLease?.windowToken == lease.windowToken && lease.hostId == target.access.hostId && lease.deviceId == target.access.deviceId &&
      _uiState.value.commandTarget(target.harness, target.project, target.worktree) == target
    if (!current()) return null
    val result = withContext(Dispatchers.IO) { client.draftCommands(target.harness, target.project, target.worktree) }
    return result.takeIf { current() }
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
      if (hostId != _uiState.value.activeHostId || _uiState.value.pendingWrite != pending) return@launch
      if (pending.fromConfig || stored?.kind == ConfigChange.KIND) {
        settings.resolve(pending, stored, abandon = false)
        return@launch
      }
      if (pending.fromAgent || stored?.kind == AgentCommand.kind) {
        if (stored != null && stored.kind == AgentCommand.kind) agents.retry(stored)
        else postToast(if (_uiState.value.isZh) "请重新验证后核对原操作。" else "Verify again to check the original request.", true)
        return@launch
      }
      if (pending.projectId != null || stored?.kind == "project") {
        if (stored != null && stored.kind == "project" && stored.workspaceId == pending.projectId) projects.retry(stored)
        else postToast("请重新验证后查看原请求。", isError = true)
        return@launch
      }
      if (pending.fromQuestion || stored?.isQuestionAnswer == true) {
        if (stored?.questionAnswer() == null) {
          postToast(if (_uiState.value.isZh) "原回答暂不可用，请重新验证后再试。" else "The original answer is unavailable. Verify again to retry.", isError = true)
        } else sendQuestion(stored)
        return@launch
      }
      if (pending.sessionId != null) {
        if (stored == null || stored.sessionId != pending.sessionId || SessionSend.restore(stored) == null) {
          postToast(if (_uiState.value.isZh) "原消息不完整，请先核对会话，不会使用新草稿或附件。" else
            "Original message unavailable. Check the session. New drafts and attachments are preserved.", true)
        } else sendSessionRecord(stored, true)
      } else if (stored?.kind == "create-session") {
        // Older records only kept a preview, omitting the worktree and attachment IDs.
        postToast(if (_uiState.value.isZh) "旧版未保存完整请求。请核对会话列表后放弃这次重试。" else
          "An earlier version only saved a preview. Check the session list before dismissing this request.", true)
      }
    }
  }

  fun abandonPendingWrite() {
    val pending = _uiState.value.pendingWrite ?: return
    if (_uiState.value.sendingPrompt) return
    val hostId = _uiState.value.activeHostId
    val client = workspaceClient
    viewModelScope.launch {
      if (pending.fromConfig) {
        val lease = client?.currentLease ?: return@launch
        val stored = withContext(vaultIoDispatcher) {
          vaultStore.loadPendingWrites(lease.hostId, lease).firstOrNull { it.requestId == pending.requestId }
        }
        if (workspaceClient === client && client.currentLease === lease) settings.resolve(pending, stored, abandon = true)
        return@launch
      }
      if (pending.fromAgent) {
        agents.abandon(pending)
        return@launch
      }
      if (pending.projectId != null) {
        projects.abandon(pending)
        return@launch
      }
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
      if (pending.sessionId != null) {
        val lease = client?.currentLease ?: return@launch
        try {
          val (detail, _) = withContext(Dispatchers.IO) { client.getTaskDetail(pending.sessionId, useConditionalEtag = false) }
          if (workspaceClient !== client || client.currentLease !== lease || !lease.isActive() ||
            _uiState.value.pendingWrite != pending || detail["summary"]?.jsonObject?.get("id")?.str() != pending.sessionId) return@launch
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
            if (_uiState.value.conversationId == pending.sessionId) loadSessionDetail(pending.sessionId)
          }
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          if (workspaceClient === client) postToast(if (_uiState.value.isZh) "无法核对，已保留重试。" else "Could not check. Retry preserved.", true)
          return@launch
        }
      }
      if (hostId != null) withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, pending.requestId) }
      if (hostId != _uiState.value.activeHostId || _uiState.value.pendingWrite != pending) return@launch
      clearPendingWrite(pending.requestId)
      if (alreadyDelivered) {
        postToast("核对完成：消息已送达")
      } else if (!pending.fromCard && pending.sessionId != null && !pending.promptText.isNullOrBlank() && _uiState.value.drafts[pending.sessionId].isNullOrEmpty()) {
        updateDraft(pending.sessionId, pending.promptText)
        postToast("已恢复未确认草稿到输入框")
      }
    }
  }

  /** Window-free controls name the displayed run. An uncertain stop must never be retargeted to a newer one. */
  fun cancelActiveRun(sessionId: String) {
    val current = _uiState.value
    val runId = current.sessions.firstOrNull { it.id == sessionId }?.runId
    sendStop(PendingControlRecord.stop(current.pendingControls, sessionId, runId))
  }

  /** Ends the run that already stops. The stop before it goes on waiting for its own answer. */
  fun endRunNow(sessionId: String, runId: String) =
    sendStop(PendingControlRecord.stop(_uiState.value.pendingControls, sessionId, runId, force = true))

  private val warmed = HashMap<String, Long>()

  /** Nobody waits for it, and nothing says how it went. */
  fun warmSession(sessionId: String) {
    val client = workspaceClient ?: return
    val now = System.currentTimeMillis()
    if (_uiState.value.conversationId != sessionId || !_uiState.value.mayWarm() || now - (warmed[sessionId] ?: 0) < 60_000) return
    warmed[sessionId] = now
    viewModelScope.launch(Dispatchers.IO) {
      try { client.warmSession(sessionId) } catch (_: NativeException) { }
    }
  }

  internal fun sendStop(control: PendingControlRecord) {
    val client = workspaceClient ?: return
    val hostId = client.profile.hostId
    val session = control.targetId
    val id = control.requestId
    val current = _uiState.value
    if (control.kind != "cancel" || current.activeHostId != hostId || id in current.stopsInFlight) return
    // Another run on the same session may need to stop while this reply is still in flight.
    val flight = UUID.randomUUID().toString()
    val retry = control in current.pendingControls
    val recorded = if (retry) current.pendingControls else current.pendingControls + control
    _uiState.update { it.copy(stopsInFlight = it.stopsInFlight + (id to flight), pendingControls = recorded) }
    fun bound() = client === workspaceClient && _uiState.value.activeHostId == hostId && _uiState.value.stopsInFlight[id] == flight
    viewModelScope.launch {
      try {
        // Keep the original computer's request if it is disconnected before the answer arrives.
        if (!retry) withContext(vaultIoDispatcher) { vaultStore.savePendingControls(hostId, recorded) }
        if (!bound()) return@launch
        val answer = withContext(Dispatchers.IO) { client.cancelRun(session, control.runId, control.force, requestId = id) }
        if (!bound()) return@launch
        if (!control.confirmsStop(answer)) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
        dismissPendingControl(id)
        if (_uiState.value.projectDetail?.lead?.sessionId == session) {
          _uiState.update { it.copy(projectPulse = it.projectPulse + 1) }
        } else if (_uiState.value.conversationId == session) {
          loadSessionDetail(session)
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        if (!bound()) return@launch
        val failure = error as? NativeException
        if (retry || failure == null || failure.code == NativeFailureCode.RESULT_UNKNOWN || failure.code == NativeFailureCode.UNAVAILABLE) {
          postToast(if (_uiState.value.isZh) "停止结果未确认，可以用原请求重试" else "Stop unconfirmed. Retry the original request.", isError = true)
        } else {
          dismissPendingControl(id)
          postToast(failure.message, isError = true)
        }
      } finally {
        _uiState.update { state ->
          if (state.activeHostId == hostId && state.stopsInFlight[id] == flight) state.copy(stopsInFlight = state.stopsInFlight - id) else state
        }
      }
    }
  }

  fun stopBackground(sessionId: String, workId: String) {
    val client = workspaceClient ?: return
    if (_uiState.value.conversationId != sessionId || workId in _uiState.value.backgroundStops) return
    _uiState.update { it.copy(backgroundStops = it.backgroundStops + workId) }
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.stopBackground(sessionId, workId) }
      } catch (error: NativeException) {
        // Refused or unanswered, it can be pressed again.
        _uiState.update { it.copy(backgroundStops = it.backgroundStops - workId) }
        if (workspaceClient === client) postToast(said(error), isError = true)
      }
    }
  }

  /** `settled` once the Host answered: the button may be pressed again then. */
  fun moveCommandToBackground(sessionId: String, messageId: String, settled: () -> Unit) {
    val client = workspaceClient ?: return settled()
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.moveCommandToBackground(sessionId, messageId) }
      } catch (error: NativeException) {
        if (workspaceClient === client) postToast(said(error), isError = true)
      } finally {
        settled()
      }
    }
  }

  private fun said(error: NativeException): String = NativeHostRefusal.spoken(error.hostErrorCode, _uiState.value.isZh) ?: error.message

  fun retryPendingControl(control: PendingControlRecord) {
    if (control !in _uiState.value.pendingControls) return
    when (control.kind) {
      "cancel" -> sendStop(control)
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
        if (workspaceClient === client) applySnapshotJson(snap)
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

  private fun activeProjectQuestions(state: LatchUiState, sessionId: String): List<QuestionCardItem> {
    val id = state.projectId ?: return emptyList()
    if (state.topTab != TopTab.CODE || state.selectedSessionId != null || !state.contentWindowOpen ||
      state.privacyCurtainVisible || state.projectAccess?.writable != true) return emptyList()
    val roomId = state.projectRoomId
    if (roomId != null && state.projectAccess.full && state.projectRooms.any { it.id == roomId && it.projectId == id }) {
      val roomCards = state.projectRoomQuestions.filter { it.sessionId == sessionId }
      if (roomCards.isNotEmpty()) return roomCards
    }
    val detail = state.projectDetail ?: return emptyList()
    if (detail.lead.sessionId != sessionId || !detail.matches(id, state.projectLeads[id])) return emptyList()
    return detail.questions
  }

  fun submitQuestionAnswers(
    sessionId: String,
    displayed: QuestionCardItem,
    selections: Map<String, List<String>>,
    otherNotes: Map<String, String>,
    decline: Boolean = false,
  ) {
    val client = workspaceClient ?: return
    val state = _uiState.value
    if (!state.contentWindowOpen || state.pendingWrite != null) return
    val cards = if (state.conversationId == sessionId) state.activeQuestions else activeProjectQuestions(state, sessionId)
    val questionId = displayed.id
    val card = cards.firstOrNull { it.id == questionId && it.sessionId == sessionId && !it.isDispatchReview } ?: return
    // Never reinterpret a tap drawn for a previous run as consent to start another.
    if (displayed != card) {
      postToast(if (state.isZh) "提问已更新，请核对后重新提交。" else "Question updated. Review your answers and submit again.", true)
      return
    }
    if (card.answering || (card.asyncReply != null && state.projectAccess?.writable != true)) return
    if (decline && !card.canDecline) return
    val items = if (decline) emptyList() else card.answers(selections, otherNotes) ?: return
    val requestId = UUID.randomUUID().toString()
    sendQuestion(PendingWriteRecord(
      requestId = requestId, kind = "answer-question", method = "POST", sessionId = sessionId,
      path = "/link/api/tasks/$sessionId/questions/$questionId/answer",
      bodyJson = client.questionAnswerBody(items, requestId, decline, card.asyncReply).toString(),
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
    if (state.activeHostId != hostId || !state.contentWindowOpen || state.sendingAnswerId != null || state.sendingPrompt) return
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
        else if (activeProjectQuestions(_uiState.value, sessionId).isNotEmpty()) {
          _uiState.update { it.copy(projectPulse = it.projectPulse + 1) }
        }
      } catch (e: NativeException) {
        val closed = e.hostErrorCode in setOf("question-answered", "question-closed", "question-not-found")
        val changed = e.httpStatus == 409 && e.hostErrorCode == "question-target-changed"
        val answering = e.httpStatus == 409 && e.hostErrorCode == "question-answering"
        val invalid = e.httpStatus == 400 && e.hostErrorCode == "question-invalid"
        if (!closed && !changed && !answering && (retry || e.hostErrorCode == "steer-unknown" || e.code == NativeFailureCode.RESULT_UNKNOWN ||
            (e.code == NativeFailureCode.UNAVAILABLE && !invalid))) {
          if (workspaceClient === client && _uiState.value.contentWindowOpen) {
            _uiState.update { it.copy(pendingWrite = PendingWriteBanner(record.requestId, record.description, sessionId, null, fromQuestion = true)) }
          }
        } else {
          withContext(vaultIoDispatcher) { vaultStore.removePendingWrite(hostId, record.requestId) }
          if (workspaceClient !== client) return@launch
          clearPendingWrite(record.requestId)
          if ((closed || changed || answering) && _uiState.value.conversationId == sessionId) loadSessionDetail(sessionId)
        }
        if (workspaceClient === client) postToast(
          when {
            answering -> if (state.isZh) "另一份回答正在提交，请等候确认。" else "Another answer is being submitted."
            changed -> if (state.isZh) "执行状态已变化，请核对后重新提交回答。" else "Run changed. Review your answers and submit again."
            closed -> if (state.isZh) "该提问已结束，请查看会话。" else "This question has closed. Check the conversation."
            invalid -> if (state.isZh) "请检查回答并移除可能的密钥后重新提交。" else "Check your answer and remove any credentials before submitting."
            else -> e.message
          },
          isError = !closed && !answering,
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
    val state = _uiState.value
    if (!state.contentWindowOpen || state.pendingWrite != null || state.sendingAnswerId != null) return
    val cards = if (state.conversationId == sessionId) state.activeQuestions else activeProjectQuestions(state, sessionId)
    val card = cards.singleOrNull { it.id == questionId && it.sessionId == sessionId && it.isDispatchReview } ?: return
    val dispatch = if (!confirmed) null else dispatchChoice(card, selectedConsultationIds, selectedTaskIds, taskHarnessOverrides, taskWorktreeOverrides)
    if (confirmed && dispatch == null) {
      postToast(if (state.isZh) "请核对角色、项目和任务依赖。" else "Check the roles, project and task dependencies.", true)
      return
    }
    val requestId = UUID.randomUUID().toString()
    val answer = LatchWorkspaceClient.QuestionAnswerItem("dispatch", listOf(if (confirmed) "confirm" else "cancel"))
    val base = client.questionAnswerBody(listOf(answer), requestId, false)
    val body = if (dispatch != null) JsonObject(base + ("dispatch" to dispatch)) else base
    sendQuestion(PendingWriteRecord(
      requestId = requestId, kind = "answer-question", method = "POST", sessionId = sessionId,
      path = "/link/api/tasks/$sessionId/questions/$questionId/answer", bodyJson = body.toString(),
      description = if (state.isZh) "派发结果待确认，重试原请求。" else "Dispatch unconfirmed. Retry the same request.",
    ))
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
    val state = _uiState.value
    val session = state.selectedSession
    val isRunning = session?.status in setOf("running", "waiting-approval") || state.activeApprovals.isNotEmpty()
    val client = workspaceClient
    if (client == null) {
      // Stage preview support
      _uiState.update { st -> st.copy(queuedPrompts = st.queuedPrompts.filterNot { it.id == item.id }) }
      postToast(if (isRunning) "已转为立即引导本轮" else "已发送排队首条消息")
      return
    }
    if (state.projectAccess?.writable == false || !state.contentWindowOpen || state.privacyCurtainVisible || session?.archived == true) return
    val runId = session?.runId
    if (isRunning && runId == null) return
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          if (isRunning) {
            client.steerQueueItem(sessionId, item.id, runId = runId!!, contentRevision = item.contentRevision)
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

  /** 打断并发送: the run stops and this message goes next. */
  fun interruptWithQueuedPrompt(sessionId: String, item: QueuedPromptItem) {
    val client = workspaceClient ?: return
    val state = _uiState.value
    val runId = state.selectedSession?.runId ?: return
    if (state.conversationId != sessionId || state.interruptedBy != null || state.interrupting()?.id != item.id || !state.mayRun) return
    _uiState.update { it.copy(interruptedBy = item.id, unsentAfterInterrupt = null) }
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { client.interruptWithQueueItem(sessionId, item.id, runId, item.contentRevision) }
      } catch (error: NativeException) {
        if (workspaceClient !== client || _uiState.value.conversationId != sessionId) return@launch
        if (error.hostErrorCode == "queue-run-unsettled") _uiState.update { it.copy(unsentAfterInterrupt = item.id) }
        else postToast(said(error), isError = true)
      } finally {
        _uiState.update { it.copy(interruptedBy = null) }
      }
      if (workspaceClient === client && _uiState.value.conversationId == sessionId) loadSessionDetail(sessionId)
    }
  }

  fun resumeQueuedPrompts(sessionId: String) {
    if (_uiState.value.conversationId != sessionId) return
    val state = _uiState.value
    if (state.projectAccess?.writable == false || !state.contentWindowOpen || state.privacyCurtainVisible || state.selectedSession?.archived == true) return
    val rows = state.queuedPrompts
    if (rows.any { it.delivery != null || it.status == QueueStatus.DROPPED }) return
    val isRunning = state.selectedSession?.status in setOf("running", "waiting-approval") || state.activeApprovals.isNotEmpty()
    val resumable = ArrayList<QueuedPromptItem>()
    for (row in rows) {
      if (row.delivery != null || row.status == QueueStatus.DROPPED || row.status == QueueStatus.SENDING) break
      if (row.status == QueueStatus.WAITING) continue
      if (row.status == QueueStatus.PAUSED) resumable.add(row)
    }
    if (resumable.isEmpty()) return
    val runId = state.selectedSession?.runId
    val client = workspaceClient
    if (client == null) {
      // Stage preview support: confirming always restores the paused items to normal waiting state without sending early.
      val ids = resumable.map { it.id }.toSet()
      _uiState.update { st ->
        st.copy(
          queuedPrompts = st.queuedPrompts.map { if (it.id in ids) it.copy(status = QueueStatus.WAITING, reason = null) else it },
        )
      }
      postToast("已恢复正常排队")
      return
    }
    val supportsResume = state.queueResumeSupported
    if (!supportsResume) return
    if (isRunning && runId == null) return
    val rev = state.queueRevision
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          client.resumeQueue(
            sessionId = sessionId,
            orderRevision = rev,
            items = resumable.map { it.id to it.contentRevision },
            mode = "arm",
            runId = if (isRunning) runId else null,
          )
        }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        loadSessionDetail(sessionId)
        postToast(e.message, isError = true)
      }
    }
  }

  fun clearQueuedPrompts(sessionId: String, scope: String) {
    if (_uiState.value.conversationId != sessionId) return
    val state = _uiState.value
    val targets = if (scope == "dropped") {
      state.queuedPrompts.filter { it.status == QueueStatus.DROPPED }
    } else {
      state.queuedPrompts
    }
    if (targets.isEmpty()) return
    val ids = targets.map { it.id }
    val idSet = ids.toSet()
    _uiState.update { st -> st.copy(queuedPrompts = st.queuedPrompts.filterNot { it.id in idSet }) }
    val client = workspaceClient ?: return
    val rev = state.queueRevision
    val supportsResume = state.queueResumeSupported
    viewModelScope.launch {
      try {
        val unknownRemoved = withContext(Dispatchers.IO) {
          if (supportsResume) {
            val res = client.clearQueue(sessionId = sessionId, orderRevision = rev, scope = scope, ids = ids)
            (res["deliveryUnknownCount"]?.int() ?: 0) > 0
          } else {
            for (id in ids) client.deleteQueueItem(sessionId, id)
            targets.any { it.delivery in listOf("uncertain", "steer-unknown", "sending") }
          }
        }
        if (unknownRemoved) {
          postToast("排队项已移除；此前的发送结果仍未确认，请核对会话记录。")
        }
        loadSessionDetail(sessionId)
      } catch (e: NativeException) {
        loadSessionDetail(sessionId)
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
    if (proposal.review != null) {
      projects.review(proposal.review)
      return
    }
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

  fun refreshPersonalAgents() = agents.refresh()

  fun selectPersonalAgent(agentId: String?, initialTab: AgentDetailTab = AgentDetailTab.CHAT) {
    if (agentId != null && _uiState.value.personalAgents.none { it.id == agentId }) return
    selectConversation { it.copy(topTab = TopTab.AGENTS, selectedAgentId = agentId, agentDetailTab = initialTab) }
  }

  fun setAgentDetailTab(tab: AgentDetailTab) {
    selectConversation { it.copy(agentDetailTab = tab) }
  }

  fun createPersonalAgent(name: String, description: String, instructions: String, harnessId: String, hue: String, bracket: String, eyes: String) {
    if (name.isBlank()) return
    agents.send(AgentCommand.Create(name.trim(), instructions.trim().ifEmpty { "先给结论，保持清晰简洁。" }, description.trim(), harnessId, hue, bracket, eyes))
  }

  fun sendPersonalAgentPrompt(agent: PersonalAgentItem, prompt: String) {
    if (prompt.isBlank() || agent.phase != PersonalAgentChats.Phase.EMPTY) return
    agents.send(AgentCommand.First(agent.id, agent.harnessId, prompt.trim()))
  }

  fun openSessionEvidence(origin: String, version: Long, source: SessionEvidence) {
    val current = _uiState.value
    val agent = current.selectedAgentId ?: return
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    if (current.conversationId != origin || !current.hasAgentSources() || !canShowDetail(client, lease, origin) ||
      current.projectAccess?.deviceId != lease.deviceId ||
      current.projectedTurns.none { it.contentVersion == version && source in it.sessionEvidence } ||
      current.sessions.none { it.id == source.sessionId && it.evidenceProject == source.projectId }) return
    openSession(source.sessionId, fromAgentId = agent)
  }

  internal fun openFollowedSession(owner: FollowOwner, row: SessionFollow, session: String) {
    val state = _uiState.value
    val client = workspaceClient ?: return
    val lease = client.currentLease ?: return
    if (state.followOwner() != owner || row.agentId != owner.agent || row !in state.sessionFollows || session !in row.sessions ||
      !canShowDetail(client, lease, owner.chat) || owner.access.deviceId != lease.deviceId ||
      state.sessions.none { it.id == session && !it.archived && it.evidenceProject == row.projectId }) return
    openSession(session, fromAgentId = owner.agent)
  }

  fun openDelegatedSessionFromAgent(agentId: String, sessionId: String) {
    val current = _uiState.value
    if (!current.agentConnected() || current.selectedAgentId != agentId || current.topTab != TopTab.AGENTS ||
      current.sessions.none { it.id == sessionId && !it.archived && (current.selectedAgent?.dispatched?.contains(it.id) == true ||
        current.agentBatches.any { batch -> batch.tasks.any { row -> row.sessionId == sessionId } }) }) return
    openSession(sessionId, fromAgentId = agentId)
  }

  fun returnToOriginAgent(agentId: String) {
    if (_uiState.value.personalAgents.none { it.id == agentId }) return
    selectConversation {
      it.copy(
        topTab = TopTab.AGENTS,
        selectedAgentId = agentId,
        agentDetailTab = if (it.selectedAgentId == agentId) it.agentDetailTab else AgentDetailTab.CHAT,
        selectedSessionId = null,
        selectedShelfId = null,
        returnToAgentId = null,
      )
    }
  }

  fun addAgentMemory(agentId: String, text: String) {
    if (text.isNotBlank()) agents.send(AgentCommand.Remember(agentId, text.trim()))
  }

  fun removeAgentMemory(agentId: String, memoryId: String) = agents.send(AgentCommand.Remove(agentId, memoryId))

  fun actOnAgentMemoryProposal(agentId: String, proposalId: String, save: Boolean) =
    agents.send(AgentCommand.Proposal(agentId, proposalId, save))

  fun controlBatch(agentId: String, batch: AgentBatchItem, action: String) {
    val chat = _uiState.value.selectedAgent?.chatSessionId ?: return
    agents.send(AgentCommand.Batch(agentId, chat, batch.id, batch.revision, action))
  }

  fun toggleAutomation(schedule: AutomationScheduleItem) {
    val owner = schedule.ownerAgentId ?: return
    agents.send(AgentCommand.Schedule(owner, schedule.id, schedule.revision, !schedule.enabled))
  }

  fun triggerAutomationNow(schedule: AutomationScheduleItem) {
    val owner = schedule.ownerAgentId ?: return
    agents.send(AgentCommand.Schedule(owner, schedule.id, schedule.revision, null))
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
                state = codes.latch.core.ToolState.reported(ts.status),
                output = ts.outputPreview,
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
    snapshotVersion++
    snapshot["instanceId"]?.str()?.let { currentHostInstanceId = it }
    val nowMs = System.currentTimeMillis()
    val hostId = _uiState.value.activeHostId
    val seenRecord = hostId?.let { seenSessionsCache[it] }
    val baselineMs = FastTime.parseIsoEpochMs(seenRecord?.baselineIso) ?: nowMs

    val catalog = snapshot["catalog"] as? JsonObject
    val harnesses = (catalog?.get("harnesses") as? JsonArray)?.mapNotNull { el ->
      (el as? JsonObject)?.get("id")?.str()
    }?.ifEmpty { listOf("standard") } ?: listOf("standard")
    val slashHarnesses = SlashHarnesses.read(catalog?.get("harnesses") as? JsonArray)
    val accountNames = (catalog?.get("harnesses") as? JsonArray).orEmpty().filterIsInstance<JsonObject>().mapNotNull { item ->
      val id = item["id"]?.str() ?: return@mapNotNull null
      id to (item["name"]?.str()?.takeIf { it.isNotBlank() } ?: id)
    }.toMap()
    loadPromptTemplates(version = catalog?.get("promptTemplatesVersion")?.str())

    val workspaces = (catalog?.get("workspaces") as? JsonArray) ?: (snapshot["workspaces"] as? JsonArray)
    val projects = workspaces
      ?.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val id = o["id"]?.str() ?: return@mapNotNull null
        val name = o["name"]?.str() ?: id
        id to name
      }.orEmpty()
    val projectMap = projects.toMap()
    val unavailableProjects = ProjectRequests.unavailableProjects(workspaces)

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

    val features = catalog?.get("features") as? JsonObject
    val lookup = features?.get("projectSessionLookup")?.bool() == true
    val supported = features?.filterValues { it.bool() == true }?.keys.orEmpty()
    val rawTasks = (snapshot["tasks"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
    val memberCountByLead = HashMap<String, Int>()
    for (t in rawTasks) {
      val lead = t["teamLeadId"]?.str()
      if (lead != null) memberCountByLead[lead] = (memberCountByLead[lead] ?: 0) + 1
    }

    val notifications = ArrayList<NotificationBellItem>()
    val tasks = rawTasks.mapNotNull { t ->
      if (t["projectCoordinatorOf"] is JsonObject) return@mapNotNull null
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
      val customAgentId = PersonalAgentChats.owner(t)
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
        boardGroup = (t["board"] as? JsonObject)?.takeIf { it["card"]?.bool() == true }?.get("group")?.str(),
        evidenceProject = (wsId ?: "default").takeIf { lookup && it in projectMap && SessionEvidence.eligible(t) },
        background = BackgroundWork.count(t),
        commandsVersion = t["commandsVersion"]?.str(),
      )
    }

    val workItems = (snapshot["items"] as? JsonArray)?.mapNotNull { el ->
      val w = el as? JsonObject ?: return@mapNotNull null
      val id = w["id"]?.str() ?: return@mapNotNull null
      val boardGroup = (w["board"] as? JsonObject)?.get("group")?.str()
      val closed = w["closed"]?.bool() == true
      val col = when {
        closed || boardGroup == "done" -> "done"
        boardGroup == "attention" -> "waiting"
        boardGroup == "deliver" -> "ready"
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
        projectId = w["projectId"]?.str(),
        newWorktree = w["worktree"]?.str() == "new",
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

    val access = ProjectAccess.parse(snapshot, hostId)?.takeIf {
      val state = _uiState.value
      state.contentWindowOpen && !state.privacyCurtainVisible &&
        workspaceClient?.currentLease?.deviceId == it.deviceId
    }
    val roster = AgentProjection.read(snapshot, access, tasks, _uiState.value.isZh)
    val leads = if (access?.readable == true) (snapshot["projectCoordinators"] as? JsonArray).orEmpty()
      .mapNotNull { (it as? JsonObject)?.let { row -> ProjectLead.parse(row, access.full) } }
      .filter { it.id in projectMap }.associateBy { it.id } else emptyMap()
    val roles = if (access?.full == true) ((snapshot["customAgents"] as? JsonArray).orEmpty() + listOfNotNull(snapshot["generalAgent"]))
      .filterIsInstance<JsonObject>().mapNotNull { agent ->
        val id = agent["id"]?.str() ?: return@mapNotNull null
        if (agent["available"]?.bool() != true || agent["workComputer"] is JsonObject) return@mapNotNull null
        ProjectAgent(id, SecurityText.escapeSecurityText(agent["name"]?.str() ?: id),
          agent["revision"]?.long() ?: return@mapNotNull null, agent["canDispatchCode"]?.bool() == true)
      }.distinctBy { it.id } else emptyList()
    val rooms = ProjectRoom.list(snapshot, access, projectMap.keys)
    val follows = if (access?.follows == true) SessionFollows.visible(snapshot, roles.map { it.id }.toSet(),
      tasks.mapNotNull { row -> row.evidenceProject?.takeIf { !row.archived }?.let { row.id to it } }.toMap()) else emptyList()
    val reviews = if (access?.readable == true) (snapshot["workProposals"] as? JsonArray).orEmpty()
      .filterIsInstance<JsonObject>().flatMap { ProjectRequests.plans(it, projectMap.keys, access.full) }.map { plan ->
        WorkProposalItem(plan.id, SecurityText.escapeSecurityText(plan.title),
          SecurityText.escapeSecurityText(projectMap[plan.project].orEmpty()), plan.revision.toInt(), plan)
      } else emptyList()
    for (lead in leads.values) {
      if (lead.waiting) notifications.add(NotificationBellItem(
        id = "project-" + lead.id, sessionId = null, agentId = null, projectId = lead.id, title = projectMap.getValue(lead.id),
        subtitle = if (_uiState.value.isZh) "统筹等你处理" else "Coordinator needs you", tone = if (lead.questions > 0) "question" else "approval",
      ))
    }
    selectConversation { prev ->
      val same = prev.projectAccess == access && access != null
      val projectId = prev.projectId?.takeIf { same && it in projectMap }
      val projectDetail = prev.projectDetail?.takeIf { projectId != null && it.matches(projectId, leads[projectId]) }
      val kept = if (same) prev.projectDrafts.filterKeys { id ->
        id in projectMap && leads[id]?.milestone == prev.projectLeads[id]?.milestone
      } else emptyMap()
      val nextProjectRoomId = prev.projectRoomId?.takeIf { key -> same && rooms.any { it.projectId == projectId && it.id == key } }
      prev.copy(
        projectAccess = access, projectId = projectId, projectDetail = projectDetail, projectLeads = leads,
        projectPins = prev.projectPins.takeIf { same }, projectPinBusy = same && prev.projectPinBusy,
        projectAgents = roles, projectDrafts = kept, projectBusy = same && prev.projectBusy,
        projectRooms = rooms, sessionFollows = follows,
        projectRoomId = nextProjectRoomId,
        projectRoomQuestions = if (nextProjectRoomId != null && nextProjectRoomId == prev.projectRoomId) prev.projectRoomQuestions else emptyList(),
        roomDrafts = if (!same || rooms.isEmpty()) emptyMap() else prev.roomDrafts.filterKeys { key ->
          val current = rooms.find { it.id == key.room }
          val prior = prev.projectRooms.find { it.id == key.room }
          current != null && prior != null && current.projectId == prior.projectId &&
            current.members.toSet() == prior.members.toSet() &&
            (key.question == null || current.decisions.any { it.id == key.question } || key.room == prev.projectRoomId)
        },
        projectStartDrafts = if (same) prev.projectStartDrafts.filterKeys { it in projectMap } else emptyMap(),
        unavailableProjects = unavailableProjects,
        availableHarnesses = harnesses,
        slashHarnesses = slashHarnesses,
        accountNames = if (access != null && prev.contentWindowOpen && !prev.privacyCurtainVisible) accountNames else emptyMap(),
        availableProjects = projects,
        queueResumeSupported = "queueResume" in supported,
        features = supported,
        sessions = tasks,
        notifications = notifications,
        workItems = workItems,
        workProposals = proposals + reviews,
        projectReviewId = prev.projectReviewId?.takeIf { key ->
          same && reviews.any { it.id == key && it.review?.project == projectId }
        },
        quotaRows = if (quotas.isNotEmpty()) quotas else prev.quotaRows,
        appsCatalog = apps,
        personalAgents = roster.agents, automations = roster.schedules,
        selectedAgentId = prev.selectedAgentId?.takeIf { key -> roster.agents.any { it.id == key } },
        returnToAgentId = prev.returnToAgentId?.takeIf { key -> roster.agents.any { it.id == key } },
        drafts = agentDrafts(prev, roster.agents, same && access.full),
        retainedPrivateDraftIds = emptySet(),
      )
    }
  }

  internal fun approvalsOf(sid: String, apprArr: JsonArray?) = apprArr?.mapNotNull { el ->
      val a = el as? JsonObject ?: return@mapNotNull null
      if (a["status"]?.str() != null && a["status"]?.str() != "pending") return@mapNotNull null
      val aid = a["id"]?.str() ?: return@mapNotNull null
      val tool = a["tool"] as? JsonObject
      val rawTitle = tool?.get("title")?.str() ?: a["title"]?.str() ?: a["toolName"]?.str() ?: a["tool"]?.str() ?: "需要你的审批"
      val rawSummary = a["reason"]?.str() ?: a["description"]?.str() ?: ""
      val rawCmd = tool?.get("command")?.str() ?: tool?.get("path")?.str() ?: a["command"]?.str() ?: a["path"]?.str()
        ?: a["arguments"]?.str() ?: a["plan"]?.str()
      val opts = (a["options"] as? JsonArray)?.mapNotNull { (it as? JsonObject)?.let(ApprovalOptionItem::fromJson) }.orEmpty()
      ApprovalCardItem(
        id = aid,
        sessionId = sid,
        title = SecurityText.escapeSecurityText(rawTitle),
        summary = SecurityText.escapeSecurityText(rawSummary),
        riskLevel = a["risk"]?.str() ?: a["riskLevel"]?.str() ?: "R1",
        riskReason = a["riskReason"]?.str()?.let(SecurityText::escapeSecurityText),
        commandOrPath = rawCmd?.let(SecurityText::escapeSecurityText),
        advisory = a["advisory"]?.bool() == true,
        options = opts,
      )
    }.orEmpty()

  internal fun questionsOf(sid: String, questArr: JsonArray?) = questArr?.mapNotNull { el ->
      val q = el as? JsonObject ?: return@mapNotNull null
      // Keep the same drawer mounted while a competing answer is in flight.
      val asyncReply = q["asyncReply"]?.str()?.takeIf { it.isNotBlank() }
      val state = q["state"]?.str()
      val answering = asyncReply != null && state == "answering"
      if (state != null && state != "pending" && !answering) return@mapNotNull null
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
        val roles = (to["roles"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
        val base = roles.firstOrNull()?.get("profile") as? JsonObject
        val edits = to["continuation"]?.bool() != true && to["team"] == null
        DispatchTaskDraft(
          id = tid,
          project = SecurityText.escapeSecurityText(to["project"]?.str() ?: "工作区"),
          goal = SecurityText.escapeSecurityText(to["goal"]?.str() ?: ""),
          harnessId = base?.get("harnessId")?.str() ?: to["harnessId"]?.str() ?: "standard",
          worktree = to["worktree"]?.bool() == true,
          plan = to,
          worktreeEditable = edits && to["worktreeSupported"]?.bool() == true,
          harnessEditable = edits && roles.size == 1,
          after = (to["after"] as? JsonArray).orEmpty().mapNotNull { it.str() },
          warning = to["continuationWarning"]?.str()?.let(SecurityText::escapeSecurityText),
          roleNotes = roles.joinToString("\n") { role ->
            val profile = (role["profile"] as? JsonObject).orEmpty()
            listOfNotNull(role["name"]?.str(), profile["harnessId"]?.str(), profile["modelId"]?.str(),
              profile["permission"]?.str(), role["goal"]?.str()).joinToString(" · ") { SecurityText.escapeSecurityText(it) }
          },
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
        val proposed = (io["initialOptionIds"] as? JsonArray).orEmpty().mapNotNull { it.str() }
          .filter { id -> opts.any { it.id == id } }.distinct()
        QuestionPromptItem(
          iid, ilabel, mult, opts, input = io["input"]?.str(), optional = io["optional"]?.bool() == true,
          minimum = io["minimum"]?.double(), maximum = io["maximum"]?.double(),
          initialText = io["initialText"]?.str()?.takeIf { it.length <= 2000 && io["input"]?.str() != "options" },
          initialOptionIds = if (mult) proposed else proposed.take(1),
          limits = QuestionLimits.read(io),
        )
      }.orEmpty()
      QuestionCardItem(
        id = qid,
        sessionId = sid,
        title = title,
        prompts = qItems,
        canDecline = q["canDecline"]?.bool() == true,
        nonBlocking = q["nonBlocking"]?.bool() == true,
        asyncReply = asyncReply,
        answering = answering,
        dispatchConsultations = consultations,
        dispatchTasks = dTasks,
        dispatchHarnesses = ((dispatchObj?.get("catalog") as? JsonObject)?.get("harnesses") as? JsonArray)
          .orEmpty().filterIsInstance<JsonObject>().mapNotNull { it["id"]?.str() },
      )
    }.orEmpty()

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

    val (projected, facts) = try {
      withContext(Dispatchers.Default) {
        val tailObjs = rawMessagesArr.mapNotNull { it as? JsonObject }
        val allMessages = if (earlier.isEmpty()) tailObjs else earlier + tailObjs
        TranscriptTurnProjector.projectMessages(allMessages, previousTurns = prevProjected) to
          if (cached) null else SessionFacts.read(detail, allMessages)
      }
    } catch (error: CancellationException) {
      if (projectionGate.isCurrent(ticket)) projectionGate.clear()
      throw error
    }

    if (!projectionGate.isCurrent(ticket) || !canShowDetail(visibleClient, lease, sid)) return
    val msgWindow = detail["messageWindow"] as? JsonObject
    val winStart = overrideEarlierStart ?: (msgWindow?.get("start")?.int()?.let { (it - earlier.size).coerceAtLeast(0) } ?: 0)
    val winTotal = msgWindow?.get("total")?.int() ?: (earlier.size + rawMessagesArr.size)
    val queueRev = (queueArr?.firstOrNull() as? JsonObject)?.get("orderRevision")?.int()
      ?: detail["queueRevision"]?.int()
      ?: 0

    val approvals = approvalsOf(sid, apprArr)
    val questions = questionsOf(sid, questArr)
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
            background = BackgroundWork.count(summaryObj),
          )
        } else s
      }

      val shown = prev.contentWindowOpen && !prev.privacyCurtainVisible &&
        prev.contentWindowExpiresAtMs > System.currentTimeMillis() && prev.conversationId == sid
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
        queuedPrompts = if (shown) queue else emptyList(),
        sessionFacts = facts.takeIf { shown },
        // Once the list says that it stops, the list says the rest too.
        backgroundStops = prev.backgroundStops - facts?.background.orEmpty().filter { it.stopping }.map { it.id }.toSet(),
        clearingSessions = prev.clearingSessions.keptFor(sid, facts, isRunning),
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
