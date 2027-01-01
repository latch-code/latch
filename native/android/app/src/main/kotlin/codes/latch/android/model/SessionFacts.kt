package codes.latch.android.model

import androidx.compose.runtime.Immutable
import codes.latch.core.BackgroundWork
import codes.latch.core.SessionCommand
import codes.latch.core.SessionConfig
import codes.latch.core.SessionGoal
import codes.latch.core.SessionSkill
import codes.latch.core.SlashAction
import codes.latch.core.SlashContext
import codes.latch.core.TurnEnd
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What the open session's Harness offers and holds at this moment. A saved transcript says nothing of it. */
@Immutable
data class SessionFacts(
  /** Null: the Host has no list of commands for this session. */
  val commands: List<SessionCommand>? = null,
  val skills: List<SessionSkill> = emptyList(),
  val goal: SessionGoal? = null,
  /** The next message may start a new context. */
  val clearContext: Boolean = false,
  /** The earlier context is gone already: the next message starts a new one whether or not it asks. */
  val contextCleared: Boolean = false,
  val background: List<BackgroundWork> = emptyList(),
  /** The run was asked to stop, here or elsewhere, and has not ended. */
  val stopping: Boolean = false,
  /** How the latest turn ended, where something can lead on from it. */
  val end: TurnEnd? = null,
  val config: SessionConfig? = null,
) {
  companion object {
    fun read(detail: JsonObject, messages: List<JsonObject>) = SessionFacts(
      commands = SessionCommand.list(detail["commands"]),
      skills = SessionSkill.list(detail["skills"]),
      goal = SessionGoal.read(detail["goal"]),
      clearContext = detail["clearContext"] == JsonPrimitive(true),
      contextCleared = detail["contextCleared"] == JsonPrimitive(true),
      background = BackgroundWork.list(detail["background"]),
      stopping = (detail["activity"] as? JsonObject)?.get("phase") == JsonPrimitive("cancelling"),
      end = TurnEnd.read(detail, messages),
      config = SessionConfig.read(detail),
    )
  }
}

/** What the catalog says about `/` in the sessions of its Harnesses. */
@Immutable
data class SlashHarnesses(
  /** Latch itself enforces their permissions. In a session of any other Harness `/` is that Harness's alone. */
  val builtIn: Set<String> = emptySet(),
  /** They give no client a list of their commands. */
  val unlisted: Set<String> = emptySet(),
  /** The Host changes this when it replaces the driver or reads a new catalogue. */
  val catalogues: Map<String, String> = emptyMap(),
) {
  companion object {
    fun read(catalog: JsonArray?): SlashHarnesses {
      val builtIn = mutableSetOf<String>()
      val unlisted = mutableSetOf<String>()
      val catalogues = mutableMapOf<String, String>()
      for (harness in catalog.orEmpty().filterIsInstance<JsonObject>()) {
        val id = (harness["id"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: continue
        val permission = (harness["capabilities"] as? JsonObject)?.get("permission") as? JsonObject
        val own = permission?.get("enforcement") == JsonPrimitive("latch")
        val reports = (harness["extensionSupport"] as? JsonObject)?.get("reports") as? JsonArray
        if (own) builtIn += id
        val catalogue = harness["commandCatalogue"] as? JsonObject
        if (!own && harness["status"] == JsonPrimitive("ready") && catalogue?.get("generation") is JsonPrimitive) {
          catalogues[id] = catalogue.toString()
        }
        if (if (reports == null) own else JsonPrimitive("commands") !in reports) unlisted += id
      }
      return SlashHarnesses(builtIn, unlisted, catalogues)
    }
  }
}

/** Only the open draft holds the result. A different target or a withdrawn report invalidates it immediately. */
data class DraftCommandTarget(
  val harness: String,
  val project: String?,
  val worktree: Boolean,
  val access: ProjectAccess,
  val catalogue: String,
  val reports: Map<String, String?>,
)

internal fun LatchUiState.commandTarget(harness: String, project: String?, worktree: Boolean): DraftCommandTarget? {
  val access = projectAccess ?: return null
  val version = slashHarnesses.catalogues[harness] ?: return null
  if (access.hostId != activeHostId || !contentWindowOpen || privacyCurtainVisible ||
    connectionState != "direct" && connectionState != "relay" || project in unavailableProjects ||
    project != null && availableProjects.none { it.first == project }) return null
  val reports = if (worktree) emptyMap() else sessions.asSequence()
    .filter { it.harnessId == harness && (it.workspaceId ?: "default") == (project ?: "default") }
    .associate { it.id to it.commandsVersion }
  return DraftCommandTarget(harness, project, worktree, access, version, reports)
}

internal val LatchUiState.mayRun: Boolean get() = projectAccess?.writable ?: true

/** Why the next message of the open conversation cannot start a new context. Null: it can. */
internal fun LatchUiState.clearRefusal(): String? {
  val facts = sessionFacts ?: return if (isZh) "请先恢复连接并解锁。" else "Reconnect and unlock first."
  return when {
    facts.contextCleared -> if (isZh) "上下文已经清空" else "Context already cleared"
    !facts.clearContext -> if (isZh) "这个 Harness 尚不支持" else "This Harness does not support it yet"
    else -> null
  }
}

private val SessionSummaryItem.runs: Boolean get() = status == "running" || status == "waiting-approval"

/** The open conversation's run that was asked to stop and still runs. */
internal fun LatchUiState.stoppingRun(): String? {
  val session = selectedSession?.takeIf { it.runs } ?: return null
  val run = session.runId ?: return null
  return run.takeIf { sessionFacts?.stopping == true || pendingControls.any { it.stops(session.id, run) } }
}

/** The queued message that stopping the run would send: the first one that waits, where the run cannot take it. */
internal fun LatchUiState.interrupting(): QueuedPromptItem? {
  if (interruptedBy != null) return queuedPrompts.firstOrNull { it.id == interruptedBy }
  if ("queueInterrupt" !in features || selectedSession?.let { it.runs && it.runId != null } != true || stoppingRun() != null) return null
  return queuedPrompts.firstOrNull { it.status == QueueStatus.WAITING && it.delivery == null && it.sendAt == null }?.takeIf { !it.canSteer }
}

/** An external Harness at rest may start while the person writes. */
internal fun LatchUiState.mayWarm(): Boolean {
  val session = selectedSession ?: return false
  return "sessionWarm" in features && session.harnessId !in slashHarnesses.builtIn && !session.runs && !session.archived &&
    mayRun && contentWindowOpen && !privacyCurtainVisible
}

/** What may follow on a turn that ended, here and now. */
internal fun LatchUiState.onward(): TurnEnd.Can {
  val session = selectedSession
  val send = session?.archived == false && mayRun
  return TurnEnd.Can(
    send = send,
    fork = send && "fork" in features && chatOwner == null && session.workspaceId != null,
    later = "sendLater" in features && queuedPrompts.none { it.sendAt != null },
  )
}

/** What `/` means in the open conversation. */
internal fun LatchUiState.slashContext(running: Boolean): SlashContext {
  val session = selectedSession
  return SlashContext(
    builtIn = session?.harnessId in slashHarnesses.builtIn,
    listsCommands = session?.harnessId !in slashHarnesses.unlisted,
    canRun = mayRun,
    pending = pendingWrite != null,
    running = running,
    projectId = session?.workspaceId,
    harnessId = session?.harnessId,
    offered = setOf(SlashAction.CLEAR, SlashAction.NEW, SlashAction.CHANGES),
    reasons = buildMap {
      clearRefusal()?.let { put(SlashAction.CLEAR, it) }
      if (chatOwner != null) put(SlashAction.NEW, if (isZh) "每个 Agent 只有一条聊天" else "An agent has only one chat")
      if (session?.workspaceId == null)
        put(SlashAction.CHANGES, if (isZh) "这个动作在当前页面不可用" else "This action is unavailable here")
    },
  )
}

/** A mark for the next message holds only while that message could still start a new context. Unknown facts keep it. */
internal fun Set<String>.keptFor(sessionId: String, facts: SessionFacts?, running: Boolean): Set<String> =
  if (facts == null || !running && facts.clearContext && !facts.contextCleared) this else this - sessionId
