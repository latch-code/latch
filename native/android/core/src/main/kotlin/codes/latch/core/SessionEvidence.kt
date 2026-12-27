package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** Identity-only receipts. Current, readable session rows supply every title and navigation destination. */
data class SessionEvidence(
  val projectId: String,
  val sessionId: String,
  val part: String? = null,
  val updatedAt: Long? = null,
  val runId: String? = null,
) {
  fun changed(at: String, run: String?): Boolean = part != null &&
    (updatedAt != FastTime.parseIsoEpochMs(at) || (runId != null && runId != run))

  companion object {
    private const val list = "list_project_sessions"
    private const val inspect = "inspect_code_session"
    private val prefixes = listOf("", "mcp__latch-browser__", "latch-browser.", "latch-browser: ")
    private val names = prefixes.flatMap { prefix -> listOf(prefix + list to list, prefix + inspect to inspect) }.toMap()
    private val parts = setOf("summary", "changes", "recent_turns")
    private val excluded = listOf("personal", "agent", "customAgentId", "origin", "automationId", "imported", "roomOf", "reviewOf", "projectCoordinatorOf")

    fun eligible(task: JsonObject): Boolean =
      excluded.none { it in task } && listOf("agentPrivate", "generalChat", "pluginCreation").none {
        it in task && task[it] != kotlinx.serialization.json.JsonPrimitive(false)
      }

    fun collect(messages: List<JsonObject>): List<SessionEvidence> {
      var inspected = 0
      val found = linkedMapOf<Pair<String, String>, SessionEvidence>()
      for (message in messages.asReversed()) {
        if (inspected == 12) break
        if (message["role"]?.strOrNull() != "tool" || message["state"]?.strOrNull() != "completed") continue
        val tool = names[message["toolName"]?.strOrNull()] ?: continue
        if (tool == list && found.size >= 12) continue
        val output = (message["tool"] as? JsonObject)?.get("output")?.strOrNull() ?: message["text"]?.strOrNull() ?: continue
        if (output.length > 32_768) continue
        val result = try { NativeJson.decodeString(output, 32_768) as? JsonObject } catch (_: Exception) { null } ?: continue
        if (result["status"]?.strOrNull() != "ok") continue
        val project = (result["project"] as? JsonObject)?.get("id")?.strOrNull()?.takeIf { it.length in 1..256 } ?: continue
        if (tool == inspect) {
          if (result["source"]?.strOrNull() != "Host Code session: read-only inspection data") continue
          val session = result["sessionId"]?.strOrNull()?.takeIf { it.length in 1..256 } ?: continue
          val part = result["part"]?.strOrNull()?.takeIf { it in parts } ?: continue
          val at = FastTime.parseIsoEpochMs(result["updatedAt"]?.strOrNull()) ?: continue
          val run = result["runId"]?.strOrNull()
          if ("runId" in result && (run == null || run.length !in 1..256)) continue
          val key = project to session
          if (found[key]?.part == null) {
            found[key] = SessionEvidence(project, session, part, at, run)
            inspected++
          }
        } else {
          if (result["source"]?.strOrNull() != "Host Code project sessions: summary data") continue
          val sessions = result["sessions"] as? JsonArray ?: continue
          for (row in sessions.take(12)) {
            if (found.size >= 12) break
            val id = (row as? JsonObject)?.get("sessionId")?.strOrNull()?.takeIf { it.length in 1..256 } ?: continue
            found.putIfAbsent(project to id, SessionEvidence(project, id))
          }
        }
      }
      return found.values.sortedBy { it.part == null }.take(12)
    }
  }
}
