package codes.latch.android.model

import codes.latch.core.FastTime
import codes.latch.core.PersonalAgentChats
import codes.latch.core.ProjectRequests
import codes.latch.core.SecurityText
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

private fun JsonObject.word(key: String) = (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonObject.text(key: String) = SecurityText.escapeSecurityText(word(key).orEmpty())
private fun JsonObject.rows(key: String) = (get(key) as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
private fun JsonObject.revision() = (get("revision") as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull?.takeIf { it > 0 }
private fun JsonObject.flag(key: String) = get(key) == JsonPrimitive(true)

internal data class AgentProjection(val agents: List<PersonalAgentItem>, val schedules: List<AutomationScheduleItem>) {
  companion object {
    private val daysZh = listOf("周日", "周一", "周二", "周三", "周四", "周五", "周六")
    private val daysEn = listOf("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")

    private fun schedule(row: JsonObject, zh: Boolean): AutomationScheduleItem? {
      val schedule = row["schedule"] as? JsonObject ?: return null
      val time = schedule.text("time")
      val label = when (schedule.word("kind")) {
        "interval" -> {
          val hours = (schedule["hours"] as? JsonPrimitive)?.longOrNull ?: return null
          if (zh) "每 $hours 小时" else "Every $hours h"
        }
        "daily" -> if (zh) "每天" else "Daily"
        "weekdays" -> if (zh) "工作日" else "Weekdays"
        "weekly" -> {
          val day = (schedule["day"] as? JsonPrimitive)?.longOrNull?.toInt() ?: return null
          (if (zh) daysZh else daysEn).getOrNull(day) ?: return null
        }
        else -> return null
      }
      return AutomationScheduleItem(row.word("id") ?: return null, row.text("name"), "", "$label $time",
        row.flag("enabled"), row.word("customAgentId"), row.word("nextRunAt")?.let { FastTime.relativeLabel(it, isZh = zh) },
        revision = row.revision() ?: return null)
    }

    fun read(snapshot: JsonObject, access: ProjectAccess?, sessions: List<SessionSummaryItem>, zh: Boolean): AgentProjection {
      if (access?.full != true) return AgentProjection(emptyList(), emptyList())
      val slots = PersonalAgentChats.slots(snapshot)
      val schedules = snapshot.rows("automations").mapNotNull { schedule(it, zh) }
      val scheduleCounts = schedules.filter { it.enabled }.groupingBy { it.ownerAgentId }.eachCount()
      val topics = sessions.filter { it.customAgentId != null }.groupBy { it.customAgentId }
      val open = sessions.filterNot { it.archived }.associateBy { it.id }
      val targetsByChat = snapshot.rows("handoffs").filter {
        it.flag("agentDispatched") && it.word("status") in setOf("started", "returned")
      }
        .groupBy { it.word("sourceSessionId") }
      val summaries = listOfNotNull(snapshot["generalAgent"] as? JsonObject) + snapshot.rows("customAgents")
      val agents = summaries.mapNotNull { a ->
        val id = a.word("id")?.takeIf(ProjectRequests::validAgent) ?: return@mapNotNull null
        val avatar = a["avatar"] as? JsonObject
        val proposals = (snapshot["agentProposals"] as? JsonObject)?.get(id) as? JsonObject
        val slot = slots[id]
        val own = topics[id].orEmpty().filterNot { it.archived }
        val dispatched = slot?.sessionId?.let { chat ->
          targetsByChat[chat].orEmpty().mapNotNull { it.word("targetSessionId") }
            .filterTo(mutableSetOf()) { target -> open[target]?.let { it.customAgentId == null && it.evidenceProject != null } == true }
        }.orEmpty()
        val active = own + dispatched.mapNotNull(open::get)
        val status = when {
          active.any { it.waitKind != null } -> "waiting"
          active.any { it.status == "running" } -> "running"
          active.any { it.status == "failed" } -> "failed"
          else -> "idle"
        }
        PersonalAgentItem(
          id = id, name = a.text("name"), description = a.text("description"), instructions = "",
          harnessId = a.word("harnessId") ?: return@mapNotNull null,
          hue = avatar?.word("hue") ?: "pine", bracket = avatar?.word("bracket") ?: "round",
          eyes = avatar?.word("eyes") ?: "dot", memoryCount = (a["memoryCount"] as? JsonPrimitive)?.longOrNull?.toInt() ?: 0,
          chatSessionId = slot?.sessionId, activeCodeSessions = dispatched.size, dispatched = dispatched,
          status = status, scheduleCount = scheduleCounts[id] ?: 0,
          phase = slot?.phase ?: PersonalAgentChats.Phase.UNCONFIRMED,
          available = a.flag("available"), unavailable = a.text("unavailableReason"),
          profileVersion = listOf(a["profileRevision"], a["memoryStamp"], a["memoryCount"], a["revision"],
            proposals?.get("suggestions"), proposals?.get("pending"), proposals?.get("at")).joinToString("/"),
        )
      }
      return AgentProjection(agents, schedules.filter { row -> agents.any { it.id == row.ownerAgentId } })
    }
  }
}

internal data class AgentProfile(
  val instructions: String, val memories: List<AgentMemoryItem>, val proposals: List<AgentMemoryProposalItem>, val batches: List<AgentBatchItem>,
) {
  companion object {
    fun read(owner: PersonalAgentItem, detail: JsonObject, suggestions: JsonObject, dispatch: JsonObject,
             sessions: List<SessionSummaryItem>, zh: Boolean): AgentProfile? {
      val profile = detail["agent"] as? JsonObject ?: return null
      if (profile.word("id") != owner.id || detail["memories"] !is JsonArray ||
        suggestions["proposals"] !is JsonArray || dispatch["batches"] !is JsonArray) return null
      val memories = detail.rows("memories").mapNotNull { row ->
        val external = listOf("source", "imported").any { (row[it] as? JsonObject)?.flag("external") == true }
        val source = row["source"] as? JsonObject
        AgentMemoryItem(row.word("id") ?: return@mapNotNull null, row.text("content"), external,
          FastTime.relativeLabel(row.word("updatedAt"), isZh = zh),
          inferred = source?.word("origin") == "agent" && source.flag("automatic"))
      }
      // A schedule or skill requires its own change preview. Never present it as a memory.
      val proposals = suggestions.rows("proposals").mapNotNull { row ->
        if ("kind" in row || row.word("state") != "pending") return@mapNotNull null
        AgentMemoryProposalItem(row.word("id") ?: return@mapNotNull null, row.text("content"), row.text("reason"), row.flag("external"))
      }
      val visible = sessions.asSequence().filter { !it.archived && it.customAgentId == null && it.evidenceProject != null }.map { it.id }.toHashSet()
      val batches = dispatch.rows("batches").mapNotNull { batch ->
        if (owner.chatSessionId == null || batch.word("sourceAgentId") != owner.id ||
          batch.word("sourceSessionId") != owner.chatSessionId) return@mapNotNull null
        val tasks = batch.rows("items").mapNotNull task@{ row ->
          AgentBatchTaskRow(
            row.word("id") ?: return@task null, row.text("name").ifBlank { row.text("goal") }, row.word("status") ?: return@task null,
            row.word("targetSessionId")?.takeIf { it in visible && row.word("kind") == "code" }, row.text("summary"),
          )
        }
        if (tasks.isEmpty()) return@mapNotNull null
        val status = when {
          batch.flag("stopping") -> "stopping"
          tasks.all { it.status in setOf("completed", "returned", "failed", "cancelled", "blocked") } -> "settled"
          batch.flag("paused") -> "paused"
          else -> "running"
        }
        AgentBatchItem(batch.word("id") ?: return@mapNotNull null, status,
          tasks.count { it.status == "completed" || it.status == "returned" }, tasks.size, tasks, batch.revision() ?: return@mapNotNull null)
      }
      return AgentProfile(profile.text("instructions"), memories, proposals, batches)
    }
  }
}

/** A second device may have opened this chat while the person was typing. Keep their draft unsent. */
internal fun agentDrafts(prev: LatchUiState, next: List<PersonalAgentItem>, same: Boolean): Map<String, String> {
  if (prev.drafts.isEmpty()) return prev.drafts
  val result = LinkedHashMap(prev.drafts)
  if (!same) {
    result.keys.removeAll { key -> key.startsWith("agent_") || key in prev.retainedPrivateDraftIds }
  } else {
    for (chatId in prev.retainedPrivateDraftIds) {
      if (next.none { it.chatSessionId == chatId }) result.remove(chatId)
    }
    if (prev.personalAgents.isEmpty()) {
      result.keys.removeAll { key -> key.startsWith("agent_") && next.none { "agent_${it.id}" == key } }
      for (current in next) {
        val chat = current.chatSessionId ?: continue
        val key = "agent_${current.id}"
        if (prev.agentRequest == null && prev.pendingWrite?.fromAgent != true && chat !in result) {
          result.remove(key)?.let { result[chat] = it }
        }
      }
    }
  }
  for (agent in prev.personalAgents) {
    val current = if (same) next.find { it.id == agent.id } else null
    val key = "agent_${agent.id}"
    if (current == null) {
      result.remove(key)
      agent.chatSessionId?.let(result::remove)
      continue
    }
    val chat = current.chatSessionId ?: continue
    if (agent.chatSessionId == null && prev.agentRequest == null && prev.pendingWrite?.fromAgent != true && chat !in result) {
      result.remove(key)?.let { result[chat] = it }
    }
  }
  return if (result == prev.drafts) prev.drafts else result
}

internal fun LatchUiState.afterSessionSend(send: codes.latch.core.SessionSend, submitted: String): LatchUiState {
  val clearing = if (send.freshContext) clearingSessions - send.session else clearingSessions
  if (send.card) return copy(clearingSessions = clearing)
  val files = composerAttachments[send.session].orEmpty()
  val remaining = files.filterNot { it.uploadedAttachmentId in send.attachments }
  return copy(
    clearingSessions = clearing,
    drafts = if (drafts[send.session]?.trim() == submitted) drafts - send.session else drafts,
    composerAttachments = when {
      remaining.size == files.size -> composerAttachments
      remaining.isEmpty() -> composerAttachments - send.session
      else -> composerAttachments + (send.session to remaining)
    },
  )
}
