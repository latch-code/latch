package codes.latch.android.model

import androidx.compose.runtime.Immutable
import codes.latch.core.BackgroundWork
import codes.latch.core.SessionCommand
import codes.latch.core.SessionGoal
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
  val goal: SessionGoal? = null,
  /** The next message may start a new context. */
  val clearContext: Boolean = false,
  /** The earlier context is gone already: the next message starts a new one whether or not it asks. */
  val contextCleared: Boolean = false,
  val background: List<BackgroundWork> = emptyList(),
  /** How the latest turn ended, where something can lead on from it. */
  val end: TurnEnd? = null,
) {
  companion object {
    fun read(detail: JsonObject, messages: List<JsonObject>) = SessionFacts(
      commands = SessionCommand.list(detail["commands"]),
      goal = SessionGoal.read(detail["goal"]),
      clearContext = detail["clearContext"] == JsonPrimitive(true),
      contextCleared = detail["contextCleared"] == JsonPrimitive(true),
      background = BackgroundWork.list(detail["background"]),
      end = TurnEnd.read(detail, messages),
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
) {
  companion object {
    fun read(catalog: JsonArray?): SlashHarnesses {
      val builtIn = mutableSetOf<String>()
      val unlisted = mutableSetOf<String>()
      for (harness in catalog.orEmpty().filterIsInstance<JsonObject>()) {
        val id = (harness["id"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: continue
        val permission = (harness["capabilities"] as? JsonObject)?.get("permission") as? JsonObject
        val own = permission?.get("enforcement") == JsonPrimitive("latch")
        val reports = (harness["extensionSupport"] as? JsonObject)?.get("reports") as? JsonArray
        if (own) builtIn += id
        if (if (reports == null) own else JsonPrimitive("commands") !in reports) unlisted += id
      }
      return SlashHarnesses(builtIn, unlisted)
    }
  }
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
