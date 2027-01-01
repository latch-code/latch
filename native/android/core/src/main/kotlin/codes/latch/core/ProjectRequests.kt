package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.longOrNull
import java.util.UUID

/** Only exact, typed workspace routes may be retried. A request on an old computer never becomes a session prompt. */
object ProjectRequests {
  private val idPattern = Regex("[a-z0-9][a-z0-9_-]{0,63}")
  private val rolePattern = Regex("general|agt_[a-f0-9-]{36}")
  fun validAgent(id: String): Boolean = rolePattern.matches(id)
  fun valid(id: String): Boolean = id != "default" && idPattern.matches(id)
  /** Folder availability carries a reason, unlike the coordinator's boolean flag. */
  fun unavailableProjects(workspaces: JsonArray?): Set<String> = workspaces.orEmpty().mapNotNullTo(mutableSetOf()) { value ->
    val row = value as? JsonObject ?: return@mapNotNullTo null
    row["id"]?.strOrNull()?.takeIf { row["unavailable"] != null && row["unavailable"] != JsonNull }
  }

  /** This computer's encrypted shortcuts contain no names or locations. Resolve them against a live catalog. */
  fun pins(vault: EncryptedVault, deviceId: String): List<String> {
    val bytes = vault.read("project-pins") ?: return emptyList()
    val row = NativeJson.decode(bytes) as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    if (row["device"]?.strOrNull() != deviceId) return emptyList()
    val ids = row["projects"] as? JsonArray ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    if (ids.size > 128) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return ids.mapNotNull { it.strOrNull()?.takeIf(::valid) }.distinct()
  }

  fun pin(vault: EncryptedVault, lease: VerificationLease, project: String, enabled: Boolean): List<String> {
    if (!valid(project)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val previous = pins(vault, lease.deviceId)
    val rest = previous.filterNot { it == project }
    val next = if (enabled) (listOf(project) + rest).take(128) else rest
    if (!lease.isActive()) throw NativeException(NativeFailureCode.EXPIRED)
    if (previous != next) vault.write("project-pins", NativeJson.encode(buildJsonObject {
      put("device", lease.deviceId)
      put("projects", JsonArray(next.map { JsonPrimitive(it) }))
    }))
    return next
  }

  fun base(id: String): String {
    if (!valid(id)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return "/link/api/workspaces/" + id
  }

  @ConsistentCopyVisibility
  data class StopTarget internal constructor(val session: String, val run: String) {
    fun pending(controls: List<PendingControlRecord>): PendingControlRecord? =
      controls.firstOrNull { it.kind == "cancel" && it.targetId == session && it.runId == run }

    fun request(controls: List<PendingControlRecord>): PendingControlRecord =
      pending(controls) ?: PendingControlRecord(UUID.randomUUID().toString(), "cancel", session, run)
  }

  private val mention = Regex("#((?:itm_|task[-_]|ses[-_])[A-Za-z0-9_-]+)")
  /** Links only open cards already offered by this project's live board. Never infer a return from text. */
  data class References(val text: String, val ids: List<String>)

  fun references(text: String, outside: Boolean, returned: String?, visible: Set<String>): References {
    if (outside) return References(text, listOfNotNull(returned?.takeIf { it in visible }))
    if ('#' !in text || visible.isEmpty()) return References(text, emptyList())
    val ids = mutableListOf<String>()
    val shown = mention.replace(text) { match ->
      val id = match.groupValues[1]
      if (id !in visible || (ids.size >= 8 && id !in ids)) return@replace match.value
      if (id !in ids) ids.add(id)
      "#" + (ids.indexOf(id) + 1)
    }
    return References(shown, ids)
  }

  private val sessionKey = Regex("[A-Za-z0-9_-]{1,160}")
  private val runKey = Regex("[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}")
  fun stopTarget(status: String?, session: String?, run: String?): StopTarget? {
    if (status != "running" && status != "waiting-approval") return null
    return if (session != null && run != null && sessionKey.matches(session) && runKey.matches(run)) StopTarget(session, run) else null
  }

  private val validator = Regex("\"pj-[a-f0-9]{32}-[a-f0-9]{32}\"")
  internal fun tag(value: JsonObject?): String? = value?.get("readTag")?.strOrNull()?.takeIf(validator::matches)

  fun resolved(previous: JsonObject?, incoming: JsonObject): JsonObject {
    if (incoming["progress"] != JsonPrimitive(true)) return incoming
    fun reject(): Nothing = throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
    val old = previous ?: reject()
    val current = tag(incoming) ?: reject()
    val lead = incoming["coordinator"] as? JsonObject ?: reject()
    val prior = old["coordinator"] as? JsonObject ?: reject()
    val rows = old["messages"] as? JsonArray ?: reject()
    val tail = incoming["messages"] as? JsonArray ?: reject()
    if (tag(old)?.take(36) != current.take(36) ||
      listOf("projectId", "revision", "milestone").any { incoming[it] != old[it] } ||
      lead["sessionId"]?.strOrNull().isNullOrBlank() ||
      listOf("sessionId", "runId", "agentId", "sharePersonalMemory").any { lead[it] != prior[it] } ||
      tail.size > 1 || tail.any {
        it !is JsonObject || it["streaming"] != JsonPrimitive(true) || it["role"] != JsonPrimitive("assistant")
      }) reject()
    val settled = if ((rows.lastOrNull() as? JsonObject)?.get("streaming") == JsonPrimitive(true)) rows.dropLast(1) else rows
    return JsonObject(old + mapOf("readTag" to JsonPrimitive(current), "coordinator" to lead, "messages" to JsonArray(settled + tail)))
  }

  /** A cursor is useful only in the same project, revision and conversation. It never authorizes a write. */
  data class Page(
    val project: String,
    val revision: Long,
    val milestone: Long,
    val session: String,
    val agent: String,
    val personal: Boolean,
    val retiredAt: String?,
    val before: String? = null,
    val end: Long? = null,
  ) {
    internal fun query(id: String): String {
      if (id != project || !valid(project) || milestone <= 0L || revision < 0L ||
        (before != null && !before.matches(Regex("[0-9A-Za-z_-]{1,256}"))) ||
        (end != null && (before == null || end <= 0L))) throw NativeException(NativeFailureCode.INVALID_RECORD)
      return "?milestone=$milestone" + (before?.let { "&before=$it" } ?: "") + (end?.let { "&end=$it" } ?: "")
    }

    fun matches(detail: JsonObject): Boolean {
      val lead = detail["coordinator"] as? JsonObject ?: return false
      return JsonPrimitive(project) == detail["projectId"] && JsonPrimitive(revision) == detail["revision"] &&
        JsonPrimitive(milestone) == detail["milestone"] && JsonPrimitive(agent) == lead["agentId"] &&
        JsonPrimitive(session) == lead["sessionId"] && JsonPrimitive(personal) == lead["sharePersonalMemory"]
    }

    companion object {
      private fun source(detail: JsonObject, prior: JsonObject? = null): Page? {
        val lead = prior ?: detail["coordinator"] as? JsonObject ?: return null
        return Page(
          detail["projectId"]?.strOrNull()?.takeIf(::valid) ?: return null,
          (detail["revision"] as? JsonPrimitive)?.longOrNull ?: return null,
          ((prior ?: detail)["milestone"] as? JsonPrimitive)?.longOrNull?.takeIf { it > 0 } ?: return null,
          lead["sessionId"]?.strOrNull() ?: return null, lead["agentId"]?.strOrNull() ?: return null,
          (lead["sharePersonalMemory"] as? JsonPrimitive)?.booleanOrNull ?: return null,
          prior?.get("retiredAt")?.strOrNull(),
        )
      }

      fun history(detail: JsonObject, full: Boolean): List<Page> {
        val current = (detail["milestone"] as? JsonPrimitive)?.longOrNull ?: return emptyList()
        return (detail["history"] as? JsonArray).orEmpty().asReversed().mapNotNull { row ->
          source(detail, row as? JsonObject ?: return@mapNotNull null)?.takeIf { it.milestone < current && (full || !it.personal) }
        }
      }

      fun older(detail: JsonObject): Page? {
        if (detail["hasOlder"] != JsonPrimitive(true)) return null
        val first = (detail["messages"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return null
        if (first["streaming"] == JsonPrimitive(true)) return null
        return source(detail)?.copy(
          before = first["id"]?.strOrNull() ?: return null,
          end = (detail["olderEnd"] as? JsonPrimitive)?.longOrNull,
        )
      }
    }
  }

  fun write(project: String, method: String, resource: String, body: JsonObject, description: String,
            expectedSessionId: String? = null): PendingWriteRecord {
    val record = PendingWriteRecord(
      requestId = body["requestId"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD),
      kind = "project", method = method, path = base(project) + "/" + resource, workspaceId = project,
      expectedProjectSessionId = expectedSessionId,
      bodyJson = body.toString(), description = description,
    )
    if (payload(record) == null) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return record
  }

  fun start(project: String, item: String?, body: JsonObject, description: String): PendingWriteRecord =
    checked(project, if (item == null) "/link/api/tasks" else "/link/api/work/items/" + item + "/start", body, description)

  private val roomId = Regex("rm_[A-Za-z0-9_-]{22}")
  /** An acknowledgement is never a follow-up prompt, even on the same question. */
  data class DraftKey(val room: String, val question: String? = null, val decision: Boolean = false)

  fun draftKey(room: String, mode: String?, pinned: String?): DraftKey =
    if (mode == "decision" || mode == "clarify") DraftKey(room, pinned, mode == "decision") else DraftKey(room)

  fun draftKey(room: String, payload: JsonObject): DraftKey = draftKey(room,
    (payload["plan"] as? JsonObject)?.get("mode")?.strOrNull(), payload["replyToId"]?.strOrNull())

  fun validRoom(id: String): Boolean = roomId.matches(id)
  private val messageId = Regex("rmsg_[A-Za-z0-9_-]{16,32}")
  fun validRoomMessage(id: String): Boolean = messageId.matches(id)

  data class RoomQuestion(val id: String, val asker: String?, val preview: String?)

  /** Only the Host's unresolved set is addressable. A quoted question mark in text has no effect. */
  fun openQuestions(decision: JsonObject?): List<RoomQuestion> {
    fun read(row: JsonObject): RoomQuestion? {
      val id = row["id"]?.strOrNull()?.takeIf(::validRoomMessage) ?: return null
      return RoomQuestion(id, row["authorAgentId"]?.strOrNull()?.takeIf(::validAgent),
        row["preview"]?.strOrNull()?.take(160)?.let(SecurityText::escapeSecurityText))
    }
    val current = decision?.let(::read) ?: return emptyList()
    val others = (decision["earlier"] as? JsonArray).orEmpty().take(7)
      .mapNotNull { (it as? JsonObject)?.let(::read) }
    return (listOf(current) + others).distinctBy { it.id }
  }

  /** Pinned room membership and responder order travel in the same encrypted request as the question. */
  fun roomRound(project: String, room: String, audience: List<String>, responders: List<String>, mode: String,
    questionId: String?, text: String, description: String): PendingWriteRecord {
    val fields = buildJsonObject {
      put("requestId", UUID.randomUUID().toString())
      put("text", text.trim())
      if (questionId != null) put("replyToId", questionId)
      put("plan", buildJsonObject {
        put("workspaceId", project)
        put("mode", mode)
        put("audience", JsonArray(audience.map { JsonPrimitive(it) }))
        put("responders", JsonArray(responders.map { JsonPrimitive(it) }))
      })
    }
    return roomMessage(project, room, fields, description)
  }

  private fun validRound(body: JsonObject, project: String): Boolean {
    val plan = body["plan"] as? JsonObject ?: return false
    if (plan.keys != setOf("workspaceId", "mode", "audience", "responders") || plan["workspaceId"]?.strOrNull() != project) return false
    fun ids(field: String): List<String>? {
      val raw = plan[field] as? JsonArray ?: return null
      if (raw.size > 8) return null
      val ids = raw.map { it.strOrNull()?.takeIf(::validAgent) ?: return null }
      return ids.takeIf { it.distinct().size == it.size }
    }
    val audience = ids("audience") ?: return false
    val selected = ids("responders") ?: return false
    if (audience.isEmpty() || !audience.containsAll(selected)) return false
    val mode = plan["mode"]?.strOrNull()
    val needsQuestion = mode == "decision" || mode == "clarify"
    val required = setOf("requestId", "text", "plan", "expectedWorkspaceId")
    if (needsQuestion) {
      if (body.keys != required + "replyToId" || body["replyToId"]?.strOrNull()?.let(::validRoomMessage) != true) return false
    } else if (body.keys != required) return false
    return when (mode) {
      "decision" -> selected.isEmpty()
      "single", "clarify" -> selected.size == 1
      "relay", "parallel" -> selected.size >= 2
      else -> false
    }
  }
  fun roomOf(record: PendingWriteRecord): String? = record.path.removePrefix("/link/api/agent-rooms/")
    .removeSuffix("/messages").takeIf { validRoom(it) && record.path == "/link/api/agent-rooms/$it/messages" }

  fun roomControlOf(record: PendingWriteRecord): String? = record.path.removePrefix("/link/api/agent-rooms/")
    .removeSuffix("/control").takeIf { validRoom(it) && record.path == "/link/api/agent-rooms/$it/control" }

  fun roomMessage(project: String, room: String, body: JsonObject, description: String): PendingWriteRecord {
    if (!validRoom(room)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return checked(project, "/link/api/agent-rooms/$room/messages", JsonObject(body + ("expectedWorkspaceId" to JsonPrimitive(project))), description)
  }

  fun roomControl(project: String, room: String, action: String, messageId: String?, description: String): PendingWriteRecord {
    if (!validRoom(room) || action !in setOf("continue-limit", "resume") || (messageId != null && !validRoomMessage(messageId)))
      throw NativeException(NativeFailureCode.INVALID_RECORD)
    val body = buildJsonObject {
      put("requestId", UUID.randomUUID().toString())
      put("action", action)
      if (messageId != null) put("messageId", messageId)
    }
    return checked(project, "/link/api/agent-rooms/$room/control", body, description)
  }

  private val planId = Regex("wpp_[a-zA-Z0-9_-]{22}")
  private val planWrite = Regex("/link/api/work/proposals/(wpp_[a-zA-Z0-9_-]{22})/(accept|dismiss)")

  data class PlanEntry(val index: Int, val title: String, val prompt: String?, val harness: String?)
  /** Entries keep their Host indexes. A review in one project never selects the other parts of a split. */
  data class Plan(val id: String, val project: String, val revision: Long, val title: String, val external: Boolean,
                  val personal: Boolean, val entries: List<PlanEntry>) {
    internal val path: String
      get() {
        if (!planId.matches(id) || !valid(project)) throw NativeException(NativeFailureCode.INVALID_RECORD)
        return "/link/api/work/proposals/" + id
      }

    internal fun verify(response: JsonObject): Plan {
      val plan = (response["proposal"] as? JsonObject)?.let { plans(it, setOf(project), true).singleOrNull() }
      if (plan == null || plan.entries.any { it.prompt == null } || plan.copy(entries = plan.entries.map { it.copy(prompt = null) }) != this)
        throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
      return plan
    }

    fun decision(indexes: Set<Int>, accept: Boolean, description: String): PendingWriteRecord {
      val chosen = entries.filter { it.index in indexes }
      if (chosen.isEmpty() || chosen.size != indexes.size || chosen.any { it.prompt == null })
        throw NativeException(NativeFailureCode.INVALID_RECORD)
      val body = buildJsonObject {
        put("requestId", UUID.randomUUID().toString())
        put("baseRevision", revision)
        put("expectedWorkspaceId", project)
        put("entries", JsonArray(chosen.map { entry ->
          if (accept) buildJsonObject { put("index", entry.index) } else JsonPrimitive(entry.index)
        }))
      }
      return checked(project, path + if (accept) "/accept" else "/dismiss", body, description)
    }
  }

  fun plans(row: JsonObject, projects: Set<String>, full: Boolean): List<Plan> {
    val id = row["id"]?.strOrNull()?.takeIf(planId::matches) ?: return emptyList()
    val revision = (row["revision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull?.takeIf { it > 0 } ?: return emptyList()
    val personal = row["private"] == JsonPrimitive(true)
    if (row["kind"]?.strOrNull() != "todo" || (personal && !full)) return emptyList()
    val entries = row["entries"] as? JsonArray ?: return emptyList()
    if (entries.size !in 1..8) return emptyList()
    val selected = entries.mapIndexedNotNull { index, item ->
      val entry = item as? JsonObject ?: return@mapIndexedNotNull null
      if (entry["state"]?.strOrNull() != "pending" || entry["index"] != JsonPrimitive(index)) return@mapIndexedNotNull null
      val project = entry["projectId"]?.strOrNull()?.takeIf { valid(it) && it in projects } ?: return@mapIndexedNotNull null
      val title = entry["title"]?.strOrNull() ?: return@mapIndexedNotNull null
      project to PlanEntry(index, title, entry["prompt"]?.strOrNull(), entry["harnessId"]?.strOrNull())
    }
    return selected.groupBy({ it.first }, { it.second }).map { (project, group) ->
      Plan(id, project, revision, row["goal"]?.strOrNull() ?: group.first().title, row["external"] == JsonPrimitive(true), personal, group)
    }
  }

  fun planOf(record: PendingWriteRecord): String? = planWrite.matchEntire(record.path)?.groupValues?.get(1)

  private fun indexes(path: String, body: JsonObject): List<Int>? {
    val rows = body["entries"] as? JsonArray ?: return null
    if (rows.size !in 1..8) return null
    val selected = rows.map { value ->
      val number = if (path.endsWith("/accept")) {
        if (value !is JsonObject || value.keys != setOf("index")) return null
        value["index"]
      } else value
      (number as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull?.takeIf { it in 0..7 }?.toInt() ?: return null
    }
    return selected.takeIf { it.distinct().size == it.size }
  }

  internal fun decided(record: PendingWriteRecord, body: JsonObject, response: JsonObject): Boolean {
    val row = response["proposal"] as? JsonObject ?: return false
    if (row["id"]?.strOrNull() != planOf(record) || row["kind"]?.strOrNull() != "todo") return false
    val entries = row["entries"] as? JsonArray ?: return false
    val state = if (record.path.endsWith("/accept")) "accepted" else "dismissed"
    return indexes(record.path, body)?.all { index ->
      val entry = entries.getOrNull(index) as? JsonObject
      entry?.get("index") == JsonPrimitive(index) && entry["state"]?.strOrNull() == state
    } == true
  }

  fun decide(project: String, approval: String, body: JsonObject, description: String): PendingWriteRecord =
    checked(project, "/link/api/approvals/" + approval, body, description)

  private fun checked(project: String, path: String, body: JsonObject, description: String): PendingWriteRecord {
    val record = PendingWriteRecord(
      requestId = body["requestId"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD),
      kind = "project", method = "POST", path = path, workspaceId = project, bodyJson = body.toString(), description = description,
    )
    if (payload(record) == null) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return record
  }

  fun isStart(record: PendingWriteRecord) = record.path == "/link/api/tasks" || record.path.matches(Regex("/link/api/work/items/itm_[a-zA-Z0-9_-]{22}/start"))
  fun isApproval(record: PendingWriteRecord) = record.path.matches(Regex("/link/api/approvals/[a-zA-Z0-9_-]{1,160}"))

  /** Only the original conversation and an advancing revision prove a coordinator write. Recovering a
   * previously accepted first message can leave the project revision unchanged. */
  fun confirmsWrite(record: PendingWriteRecord, body: JsonObject, response: JsonObject): Boolean {
    if (response["requestId"] != JsonPrimitive(record.requestId) ||
      ("auditMissing" in response && response["auditMissing"] != JsonPrimitive(true))) return false
    if ("prompt" in body) {
      val id = response["sessionId"]?.strOrNull()?.takeIf { it.isNotBlank() } ?: return false
      return body["milestone"] != null && response["milestone"] == body["milestone"] &&
        (record.expectedProjectSessionId == null || id == record.expectedProjectSessionId)
    }
    val base = (body["baseRevision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: return false
    val revision = (response["revision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: return false
    return revision <= 9_007_199_254_740_991L && (revision > base || (body["abandonStart"] == JsonPrimitive(true) && revision == base))
  }

  fun payload(record: PendingWriteRecord): JsonObject? {
    val project = record.workspaceId ?: return null
    if (record.kind != "project" || (!valid(project) && !(project == "default" && (isStart(record) || record.path == SessionFollows.path))) ||
      record.sessionId != null || record.bodyJson == null) return null
    if (record.expectedProjectSessionId != null && (record.expectedProjectSessionId.isBlank() || !valid(project) ||
      record.method != "POST" || record.path != base(project) + "/coordinator/messages")) return null
    if (runCatching { UUID.fromString(record.requestId).toString() }.getOrNull() != record.requestId) return null
    val body = runCatching { NativeJson.decodeString(record.bodyJson) as? JsonObject }.getOrNull() ?: return null
    if (body["requestId"]?.strOrNull() != record.requestId) return null
    if (record.path == SessionFollows.path)
      return body.takeIf { record.method == "POST" && !record.fromSessionList && SessionFollows.valid(it, project) }
    if (record.method == "POST" && isStart(record)) {
      if (body["workspaceId"]?.strOrNull() != project || body["mode"]?.strOrNull() != "agent" ||
        body["harnessId"]?.strOrNull().isNullOrBlank() || body["prompt"]?.strOrNull().isNullOrBlank() ||
        ("worktree" in body && ((body["worktree"] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull == null ||
          (record.path == "/link/api/tasks" && body["worktree"] != JsonPrimitive(true))))
      ) return null
      val item = record.path != "/link/api/tasks"
      val revision = (body["baseRevision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
      if (if (item) revision == null || revision < 1 else "baseRevision" in body) return null
      if ("attachmentIds" in body) {
        val ids = body["attachmentIds"] as? JsonArray ?: return null
        if (ids.isEmpty() || ids.any { it.strOrNull()?.matches(Regex("[a-zA-Z0-9_-]{1,160}")) != true }) return null
      }
      if ("forkOf" in body) {
        val fork = body["forkOf"] as? JsonObject ?: return null
        if (item || fork.keys != setOf("taskId", "upToMessageId") || fork.values.any { it.strOrNull().isNullOrBlank() }) return null
      }
      return body.takeIf { it.keys.all { k -> k in setOf("requestId", "mode", "harnessId", "workspaceId", "worktree", "baseRevision", "prompt", "attachmentIds", "forkOf") } }
    }
    if (record.method == "POST" && roomOf(record) != null) {
      val text = body["text"]?.strOrNull() ?: return null
      if (text.isBlank() || text.length > 8_000 || body["expectedWorkspaceId"]?.strOrNull() != project) return null
      if ("plan" in body) return body.takeIf { validRound(it, project) }
      return body.takeIf { it["targetAgentId"]?.strOrNull()?.let(::validAgent) == true &&
        it.keys == setOf("requestId", "text", "targetAgentId", "expectedWorkspaceId") }
    }
    if (record.method == "POST" && roomControlOf(record) != null) {
      val action = body["action"]?.strOrNull() ?: return null
      if (action !in setOf("continue-limit", "resume")) return null
      if ("messageId" in body && body["messageId"]?.strOrNull()?.let(::validRoomMessage) != true) return null
      return body.takeIf { it.keys.all { k -> k in setOf("requestId", "action", "messageId") } }
    }
    if (record.method == "POST" && planOf(record) != null) {
      val revision = (body["baseRevision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: return null
      return body.takeIf { revision > 0 && body["expectedWorkspaceId"]?.strOrNull() == project && indexes(record.path, body) != null &&
        it.keys == setOf("requestId", "baseRevision", "expectedWorkspaceId", "entries") }
    }
    if (record.method == "POST" && isApproval(record)) {
      if (body["decision"]?.strOrNull() !in setOf("allow", "reject")) return null
      return body.takeIf { it.keys.all { k -> k in setOf("requestId", "decision", "optionId", "note") } }
    }
    if (!valid(project)) return null
    val path = base(project) + "/"
    if (!record.path.startsWith(path) || ((body["baseRevision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: -1L) < 0L) return null
    val fields = body.keys - setOf("requestId", "baseRevision")
    val allowed = when (record.method + " " + record.path.removePrefix(path)) {
      "POST coordinator/messages" -> fields == setOf("prompt", "milestone") &&
        ((body["milestone"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: 0L) > 0L &&
        body["prompt"]?.strOrNull()?.let { it.isNotBlank() && it.length <= 16_000 } == true
      "PUT coordinator" -> if (fields == setOf("goal")) (body["goal"]?.strOrNull()?.length ?: 241) <= 240
        else if (fields == setOf("dispatchMode")) body["dispatchMode"] == JsonPrimitive("always")
        else (fields - "roleRevision") == setOf("agentId", "sharePersonalMemory", "dispatchMode") &&
          body["agentId"]?.strOrNull()?.let(::validAgent) == true &&
          ("roleRevision" !in body || (body["sharePersonalMemory"] == JsonPrimitive(false) &&
            (body["roleRevision"] == JsonNull ||
             ((body["roleRevision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: 0L) > 0))) &&
          (body["sharePersonalMemory"] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull != null &&
          body["dispatchMode"]?.strOrNull() in setOf("always", "smart", "defaults")
      "POST coordinator/retire" -> fields.isEmpty() || fields == setOf("abandonStart") && body["abandonStart"] == JsonPrimitive(true)
      "DELETE coordinator" -> fields.isEmpty()
      "POST memories" -> fields == setOf("text") && body["text"]?.strOrNull()?.let { it.isNotBlank() && it.length <= 4096 } == true
      "DELETE memories" -> fields == setOf("id") && runCatching { UUID.fromString(body["id"]?.strOrNull()).toString() }.isSuccess
      else -> false
    }
    return body.takeIf { allowed }
  }

  /** No project conversations or backing rows in the offline metadata snapshot. */
  private val privateCollections = setOf(
    "projectCoordinators", "agentRooms", "sessionFollows", "workProposals",
    "handoffs", "agentChats", "customAgents", "generalAgent", "agentProposals", "agentReach", "agentResults", "automations",
  )

  fun withoutProjectBodies(snapshot: JsonObject): JsonObject {
    val tasks = snapshot["tasks"] as? JsonArray
    val safe = tasks?.filterNot { row ->
      val task = row as? JsonObject ?: return@filterNot true
      (task["projectCoordinatorOf"] ?: JsonNull) != JsonNull || (task["roomOf"] ?: JsonNull) != JsonNull ||
        (task["reviewOf"] ?: JsonNull) != JsonNull || task["agentPrivate"] == JsonPrimitive(true) || PersonalAgentChats.owner(task) != null
    }
    if (privateCollections.none { it in snapshot } && tasks?.size == safe?.size) return snapshot
    val result = snapshot.toMutableMap()
    result.keys.removeAll(privateCollections)
    if (safe != null) result["tasks"] = JsonArray(safe)
    return JsonObject(result)
  }
}
