package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.UUID

/** No cached titles or message bodies. Always resolve the whole set against the current device's snapshot. */
data class SessionFollow(
  val id: String,
  val agentId: String,
  val projectId: String,
  val sessions: List<String>,
  val events: String,
  val duration: String,
  val finished: Boolean,
  val notices: List<Notice>,
) {
  data class Notice(val id: String, val sessionId: String, val runId: String, val kind: String, val at: String)
}

data class FollowSource(val sessionId: String, val updatedAt: String, val runId: String)

object SessionFollows {
  const val path = "/link/api/agent-context/follows"
  private val opaque = Regex("[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}")
  private val events = setOf("attention", "result", "both")
  private val durations = setOf("once", "manual")

  private fun uuid(s: String?): String? = s?.takeIf { runCatching { UUID.fromString(it).toString() }.getOrNull() == it }
  private fun time(s: String?): String? = s?.takeIf { it.length <= 40 && runCatching { Instant.parse(it) }.isSuccess }
  private fun JsonObject.word(key: String) = get(key)?.strOrNull()?.takeIf(opaque::matches)
  private fun project(s: String) = s == "default" || ProjectRequests.valid(s)

  fun visible(snapshot: JsonObject, agentIds: Set<String>, sessionProjects: Map<String, String>): List<SessionFollow> {
    val rows = snapshot["sessionFollows"] as? JsonArray ?: return emptyList()
    if (rows.size > 32) return emptyList()
    val unique = mutableSetOf<String>()
    return rows.mapNotNull { element ->
      val row = element as? JsonObject ?: return@mapNotNull null
      val id = uuid(row.word("id")) ?: return@mapNotNull null
      val owner = row.word("agentId")?.takeIf { it in agentIds && ProjectRequests.validAgent(it) } ?: return@mapNotNull null
      val projectId = row.word("projectId")?.takeIf(::project) ?: return@mapNotNull null
      val sessions = row["sessionIds"] as? JsonArray ?: return@mapNotNull null
      if (sessions.size !in 1..16 || "finished" in row && row["finished"] != JsonPrimitive(true)) return@mapNotNull null
      val ids = sessions.map { it.strOrNull()?.takeIf { s -> opaque.matches(s) && sessionProjects[s] == projectId } ?: return@mapNotNull null }
      val policy = row.word("events")?.takeIf { it in events } ?: return@mapNotNull null
      val duration = row.word("duration")?.takeIf { it in durations || it == "task" } ?: return@mapNotNull null
      if (ids.distinct().size != ids.size || (ids.size > 1 || duration == "task") && row.word("itemId") == null) return@mapNotNull null
      val changes = row["notices"] as? JsonArray ?: return@mapNotNull null
      if (changes.size > ids.size * 2) return@mapNotNull null
      val notices = changes.map { value ->
        val n = value as? JsonObject ?: return@mapNotNull null
        SessionFollow.Notice(
          uuid(n.word("id")) ?: return@mapNotNull null,
          n.word("sessionId")?.takeIf { it in ids } ?: return@mapNotNull null,
          n.word("runId") ?: return@mapNotNull null,
          n.word("kind")?.takeIf { it == "result" || it == "attention" } ?: return@mapNotNull null,
          time(n.word("at")) ?: return@mapNotNull null,
        )
      }
      if (notices.distinctBy { it.id }.size != notices.size || !unique.add(id)) return emptyList()
      SessionFollow(id, owner, projectId, ids, policy, duration, "finished" in row, notices)
    }
  }

  fun start(agent: String, project: String, source: FollowSource, event: String, duration: String, description: String) =
    record(project, description, buildJsonObject {
      put("op", "start"); put("agentId", agent); put("projectId", project)
      put("events", event); put("duration", duration)
      put("sources", JsonArray(listOf(buildJsonObject {
        put("sessionId", source.sessionId); put("updatedAt", source.updatedAt); put("runId", source.runId)
      })))
    })

  fun change(row: SessionFollow, notice: SessionFollow.Notice?, description: String): PendingWriteRecord {
    if (notice != null && notice !in row.notices) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return record(row.projectId, description, buildJsonObject {
      put("id", row.id)
      put("op", if (notice == null) "stop" else "ack")
      if (notice != null) put("noticeId", notice.id)
    })
  }

  private fun record(project: String, description: String, fields: JsonObject): PendingWriteRecord {
    val id = UUID.randomUUID().toString()
    val body = JsonObject(fields + ("requestId" to JsonPrimitive(id)))
    val result = PendingWriteRecord(requestId = id, kind = "project", method = "POST", path = path,
      workspaceId = project, bodyJson = body.toString(), description = description)
    if (ProjectRequests.payload(result) == null) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return result
  }

  fun single(body: JsonObject): FollowSource? {
    val row = (body["sources"] as? JsonArray)?.singleOrNull() as? JsonObject ?: return null
    if (row.size != 3) return null
    return FollowSource(row.word("sessionId") ?: return null, time(row.word("updatedAt")) ?: return null, row.word("runId") ?: return null)
  }

  internal fun valid(body: JsonObject, projectId: String): Boolean = project(projectId) && when (body.word("op")) {
    "start" -> body.size == 7 && body.word("projectId") == projectId && body.word("agentId")?.let(ProjectRequests::validAgent) == true &&
      body.word("events") in events && body.word("duration") in durations && single(body) != null
    "stop" -> body.size == 3 && uuid(body.word("id")) != null
    "ack" -> body.size == 4 && uuid(body.word("id")) != null && uuid(body.word("noticeId")) != null
    else -> false
  }

  fun confirms(body: JsonObject, answer: JsonObject): Boolean =
    uuid(body.word("requestId")) != null && answer["requestId"] == body["requestId"] && uuid(answer.word("id")) != null &&
      (body["id"] == null || body["id"] == answer["id"]) && ("auditMissing" !in answer || answer["auditMissing"] == JsonPrimitive(true))
}
