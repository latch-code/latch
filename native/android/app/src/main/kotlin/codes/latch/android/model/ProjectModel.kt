package codes.latch.android.model

import androidx.compose.runtime.Immutable
import codes.latch.core.PendingWriteRecord
import codes.latch.core.ProjectRequests
import codes.latch.core.SecurityText
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID

private fun JsonObject.word(name: String) = (get(name) as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonObject.flag(name: String) = (get(name) as? JsonPrimitive)?.booleanOrNull == true
private fun JsonObject.count(name: String) = (get(name) as? JsonPrimitive)?.longOrNull
private fun JsonObject.rows(name: String) = (get(name) as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
private fun JsonObject.safe(name: String) = word(name)?.let(SecurityText::escapeSecurityText)

@Immutable
data class ProjectAgent(val id: String, val name: String, val revision: Long, val dispatch: Boolean)

@Immutable
data class ProjectMessage(val id: String, val text: String, val mine: Boolean, val outside: Boolean, val streaming: Boolean,
                          val returnedSessionId: String? = null)

@Immutable
data class ProjectLead(
  val id: String,
  val revision: Long,
  val milestone: Long,
  val agentId: String?,
  val name: String?,
  val personal: Boolean,
  val dispatchMode: String,
  val unavailable: Boolean,
  val sessionId: String?,
  val harnessId: String?,
  val status: String?,
  val updatedAt: String?,
  val questions: Long,
  val sharedRole: String? = null,
  val canDispatch: Boolean = false,
  val startPending: Boolean = false,
  val runId: String? = null,
) {
  val stopTarget get() = ProjectRequests.stopTarget(status, sessionId, runId)
  val waiting get() = status == "waiting-approval" || questions > 0
  val running get() = waiting || status == "running"

  companion object {
    fun parse(value: JsonObject, full: Boolean): ProjectLead? {
      val id = value.word("projectId")?.takeIf(ProjectRequests::valid) ?: return null
      val lead = value["coordinator"] as? JsonObject
      if (!full && lead?.flag("sharePersonalMemory") == true) return null
      return ProjectLead(
        id, value.count("revision")?.takeIf { it >= 0 } ?: return null, value.count("milestone")?.takeIf { it >= 0 } ?: return null,
        lead?.word("agentId"), lead?.safe("name"), lead?.flag("sharePersonalMemory") == true, lead?.word("dispatchMode") ?: "always",
        lead?.flag("unavailable") == true, lead?.word("sessionId"), lead?.word("harnessId"), lead?.word("status"),
        lead?.word("updatedAt"), lead?.count("pendingQuestions") ?: 0L, lead?.word("sharedRole"), lead?.flag("canDispatch") == true,
        lead?.flag("startPending") == true, lead?.word("runId"),
      )
    }
  }
}

@Immutable
data class ProjectAccess(
  val hostId: String,
  val deviceId: String,
  val instanceId: String,
  val full: Boolean,
  val readable: Boolean,
  val writable: Boolean,
  val files: Boolean,
  val harness: String,
  val approve: Boolean,
  val elevated: Boolean,
  val follows: Boolean = false,
) {
  companion object {
    fun parse(snapshot: JsonObject, hostId: String?): ProjectAccess? {
      val device = snapshot["device"] as? JsonObject ?: return null
      val catalog = snapshot["catalog"] as? JsonObject ?: return null
      val features = catalog["features"] as? JsonObject ?: return null
      val scopes = (device["scopes"] as? JsonArray).orEmpty()
      val range = device.word("dataScope")
      if (hostId == null || device.word("status") != "active" || JsonPrimitive("view") !in scopes) return null
      val seesFiles = range == "all" || range == "files"
      val harness = (catalog["defaults"] as? JsonObject)?.word("harnessId").orEmpty()
      return ProjectAccess(
        hostId, device.word("id") ?: return null, snapshot.word("instanceId") ?: return null, range == "all",
        seesFiles && features.flag("projectCoordinators"), JsonPrimitive("run") in scopes,
        seesFiles && features.flag("fileTree") && harness.isNotBlank(), harness,
        JsonPrimitive("approve:standard") in scopes, JsonPrimitive("approve:elevated") in scopes,
        range == "all" && JsonPrimitive("run") in scopes && features.flag("sessionFollows") && features.flag("collaborationReceipts"),
      )
    }
  }
}

@Immutable
data class ProjectDetail(
  val lead: ProjectLead,
  val messages: List<ProjectMessage>,
  val notes: List<Pair<String, String>>,
  val goal: String,
  val hasOlder: Boolean,
  val questions: List<QuestionCardItem>,
  val approvals: List<ApprovalCardItem>,
  val history: List<ProjectRequests.Page> = emptyList(),
  val older: ProjectRequests.Page? = null,
) {
  fun matches(project: String, summary: ProjectLead?): Boolean {
    if (lead.id != project) return false
    if (summary == null) return lead.revision == 0L && lead.agentId == null
    if (lead.revision > summary.revision) return true
    return lead.revision == summary.revision && lead.milestone == summary.milestone && lead.agentId == summary.agentId &&
      lead.personal == summary.personal && (summary.sessionId == null || summary.sessionId == lead.sessionId)
  }

  companion object {
    fun read(value: JsonObject, access: ProjectAccess, questions: List<QuestionCardItem>, approvals: List<ApprovalCardItem>): ProjectDetail? {
      val lead = ProjectLead.parse(value, access.full) ?: return null
      val messages = value.rows("messages").mapNotNull { row ->
        val outside = row.flag("outside")
        ProjectMessage(
          row.word("id") ?: return@mapNotNull null, row.word("text") ?: return@mapNotNull null,
          row.word("role") == "user" && !outside, outside, row.flag("streaming"), row.word("returnedSessionId").takeIf { outside },
        )
      }.distinctBy { it.id }
      val notes = value.rows("memories").mapNotNull { note ->
        (note.word("id") ?: return@mapNotNull null) to (note.word("text") ?: return@mapNotNull null)
      }
      return ProjectDetail(lead, messages, notes, value.word("goal").orEmpty(), value.flag("hasOlder"), questions, approvals,
        ProjectRequests.Page.history(value, access.full), ProjectRequests.Page.older(value))
    }
  }
}

sealed interface ProjectAction {
  data class Message(val text: String) : ProjectAction
  data class Bind(val agentId: String, val personal: Boolean, val dispatchMode: String,
                  val release: ProjectAgent? = null, val withdraw: Boolean = false) : ProjectAction
  data class Goal(val goal: String) : ProjectAction
  data class Remember(val text: String) : ProjectAction
  data class Remove(val id: String) : ProjectAction
  data object RequireConfirmation : ProjectAction
  data object Retire : ProjectAction
  data object AbandonStart : ProjectAction
  data object Unbind : ProjectAction
}

fun ProjectAction.request(detail: ProjectDetail, access: ProjectAccess, zh: Boolean): PendingWriteRecord? {
  if (!access.writable || !access.readable) return null
  val role = detail.lead
  val action = this
  if ((action is ProjectAction.Bind || action == ProjectAction.Unbind || action == ProjectAction.AbandonStart) && !access.full) return null
  if (role.startPending != (action == ProjectAction.AbandonStart)) return null
  if (role.startPending && (role.sessionId != null || role.agentId == null)) return null
  if (action == ProjectAction.RequireConfirmation &&
    (!access.full || role.agentId == null || role.dispatchMode !in setOf("smart", "defaults"))) return null
  if (action is ProjectAction.Message && (role.agentId == null || role.running || role.unavailable)) return null
  val method = when (action) {
    is ProjectAction.Bind, is ProjectAction.Goal, ProjectAction.RequireConfirmation -> "PUT"
    is ProjectAction.Remove, ProjectAction.Unbind -> "DELETE"
    else -> "POST"
  }
  val resource = when (action) {
    is ProjectAction.Message -> "coordinator/messages"
    is ProjectAction.Remove, is ProjectAction.Remember -> "memories"
    ProjectAction.Retire, ProjectAction.AbandonStart -> "coordinator/retire"
    else -> "coordinator"
  }
  val body = buildJsonObject {
    put("requestId", UUID.randomUUID().toString())
    put("baseRevision", role.revision)
    when (action) {
      is ProjectAction.Message -> { put("prompt", action.text.trim()); put("milestone", role.milestone) }
      is ProjectAction.Goal -> put("goal", action.goal.trim())
      is ProjectAction.Bind -> {
        put("agentId", action.agentId)
        put("sharePersonalMemory", action.personal)
        put("dispatchMode", action.dispatchMode)
        if (action.release != null) {
          if (action.withdraw || action.agentId != action.release.id || action.personal) return null
          put("roleRevision", action.release.revision)
        } else if (action.withdraw) put("roleRevision", JsonNull)
      }
      is ProjectAction.Remember -> put("text", action.text.trim())
      is ProjectAction.Remove -> put("id", action.id)
      ProjectAction.RequireConfirmation -> put("dispatchMode", "always")
      ProjectAction.AbandonStart -> put("abandonStart", true)
      else -> Unit
    }
  }
  return ProjectRequests.write(role.id, method, resource, body, if (zh) "项目操作结果待确认" else "Project update unconfirmed",
    expectedSessionId = if (action is ProjectAction.Message) role.sessionId else null)
}

@Immutable
data class ProjectFileLocation(val rootId: String? = null, val dir: String = "", val name: String? = null) {
  fun parent() = when {
    name != null -> copy(name = null)
    dir.isNotEmpty() -> copy(dir = dir.substringBeforeLast('/', ""))
    else -> ProjectFileLocation()
  }
}

@Immutable
data class ProjectFiles(
  val location: ProjectFileLocation,
  val entries: List<Pair<String, ProjectFileLocation>> = emptyList(),
  val preview: String? = null,
  val truncated: Boolean = false,
) {
  companion object {
    fun list(location: ProjectFileLocation, obj: JsonObject): ProjectFiles {
      val entries = if (location.rootId == null) {
        obj.rows("roots").mapNotNull { row ->
          val id = row.word("id") ?: return@mapNotNull null
          (row.safe("name") ?: id) to ProjectFileLocation(rootId = id)
        }
      } else {
        obj.rows("entries").mapNotNull { row ->
          val name = row.word("name") ?: return@mapNotNull null
          val next = when (row.word("kind")) {
            "directory" -> location.copy(dir = if (location.dir.isEmpty()) name else location.dir + "/" + name)
            "file" -> location.copy(name = name)
            else -> return@mapNotNull null
          }
          SecurityText.escapeSecurityText(name) to next
        }
      }
      return ProjectFiles(location, entries, truncated = obj.flag("truncated"))
    }
  }
}

/** Keep the exact role order and profiles from the Host. Only a selected, editable task may change its Harness. */
internal fun dispatchChoice(
  question: QuestionCardItem,
  consulted: Set<String>,
  selected: Set<String>,
  harnesses: Map<String, String>,
  worktrees: Map<String, Boolean>,
): JsonObject? {
  val tasks = question.dispatchTasks
  val peers = question.dispatchConsultations.map { it.id }
  val ids = tasks.map { it.id }
  val excluded = (peers + ids).filter { it !in selected && it !in consulted }
  if ((selected.isEmpty() && consulted.isEmpty()) || !peers.containsAll(consulted) || !ids.containsAll(selected)) return null
  val choices = tasks.map { task ->
    val source = task.plan ?: return null
    val included = task.id in selected
    if (included && task.after.any { it in excluded }) return null
    val harness = if (included && task.harnessEditable) harnesses[task.id] ?: task.harnessId else task.harnessId
    if (harness != task.harnessId && harness !in question.dispatchHarnesses) return null
    val worktree = if (included && task.worktreeEditable) worktrees[task.id] ?: task.worktree else task.worktree
    val roles = source.rows("roles")
    if (roles.isEmpty()) return null
    val projected = roles.mapIndexed { index, role ->
      val roleId = role.word("id") ?: return null
      val profile = role["profile"] as? JsonObject ?: return null
      val next = if (index == 0 && harness != task.harnessId) buildJsonObject { put("harnessId", harness) } else profile
      buildJsonObject {
        put("id", roleId)
        put("profile", next)
        if (index > 0) role.word("goal")?.let { put("goal", it) }
      }
    }
    val scope = source.word("returnScope") ?: return null
    buildJsonObject {
      put("id", task.id)
      put("worktree", worktree)
      put("returnScope", scope)
      put("roles", JsonArray(projected))
    }
  }
  return buildJsonObject {
    put("tasks", JsonArray(choices))
    if (peers.isNotEmpty()) put("consulted", JsonArray(peers.filter { it in consulted }.map { JsonPrimitive(it) }))
    if (excluded.isNotEmpty()) put("excluded", JsonArray(excluded.map { JsonPrimitive(it) }))
  }
}

@Immutable
data class ProjectRoom(
  val id: String,
  val projectId: String,
  val title: String,
  val members: List<String>,
  val revision: Long,
  val liveRevision: Long,
  val relay: Boolean,
  val active: Boolean,
  val attention: Boolean,
  val responding: Set<String> = emptySet(),
  val collaboration: Boolean = false,
  val decisions: List<ProjectRequests.RoomQuestion> = emptyList(),
  val pausedReason: String? = null,
  val relayLimit: Int = 6,
  val attentionKind: String? = null,
  val attentionSessionId: String? = null,
  val stuckAgentIds: Set<String> = emptySet(),
) {
  companion object {
    fun list(snapshot: JsonObject, access: ProjectAccess?, saved: Set<String>): List<ProjectRoom> {
      if (access?.full != true || ((snapshot["catalog"] as? JsonObject)?.get("features") as? JsonObject)?.flag("agentRooms") != true)
        return emptyList()
      val collaboration = ((snapshot["catalog"] as? JsonObject)?.get("features") as? JsonObject)?.flag("roomCollaboration") == true
      return snapshot.rows("agentRooms").mapNotNull { value ->
        val project = value.word("workspaceId")?.takeIf { it in saved && ProjectRequests.valid(it) } ?: return@mapNotNull null
        val id = value.word("id")?.takeIf(ProjectRequests::validRoom) ?: return@mapNotNull null
        if (value.flag("archived")) return@mapNotNull null
        val members = (value["memberIds"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }
        val speakers = value.rows("activeSpeakers") + listOfNotNull(value["activeSpeaker"] as? JsonObject)
        val decision = (value["decision"] as? JsonObject)?.takeIf { collaboration && it.word("id")?.let(ProjectRequests::validRoomMessage) == true }
        val attentionObj = value["attention"] as? JsonObject
        val pausedReason = value.word("pausedReason")
        ProjectRoom(
          id, project, value.safe("title") ?: return@mapNotNull null, members, value.count("revision") ?: 0L,
          value.count("liveRevision") ?: 0L, value.flag("autoRelay") && pausedReason == null,
          speakers.isNotEmpty(), attentionObj != null || decision != null,
          speakers.filter { it.word("remoteHostId") == null }.mapNotNull { it.word("agentId") }.toSet(),
          collaboration, ProjectRequests.openQuestions(decision),
          pausedReason = pausedReason,
          relayLimit = (value.count("relayLimit") ?: 6L).coerceIn(1L, 32L).toInt(),
          attentionKind = attentionObj?.word("kind"),
          attentionSessionId = attentionObj?.word("sessionId"),
          stuckAgentIds = speakers.filter { it.word("stuck") != null }.mapNotNull { it.word("agentId") }.toSet(),
        )
      }.distinctBy { it.id }
    }
  }
}

@Immutable
data class RoomPost(
  val id: String,
  val mine: Boolean,
  val by: String?,
  val text: String,
  val attachments: Int,
  val status: String?,
  val trigger: String? = null,
  val mode: String? = null,
  val kind: String = if (mine) "person" else "agent",
  val agentId: String? = null,
  val sideSessionId: String? = null,
  val relayDepth: Int = 0,
  val changedFiles: Int = 0,
) {
  val isUnsettled: Boolean
    get() = kind == "agent" && status in setOf("running", "sending", "waiting-approval", "queued")

  val isSubstantive: Boolean
    get() = kind == "agent" && status != "cancelled" &&
      ((text.trim().isNotEmpty() && text.trim() != ROOM_SILENT_REPLY_TEXT) || changedFiles > 0)
}

internal const val ROOM_SILENT_REPLY_TEXT = "（没有要补充的）"

@Immutable
sealed interface RoomDisplayEntry {
  val key: String

  @Immutable
  data class Post(val post: RoomPost, val resumableHold: Boolean = false) : RoomDisplayEntry {
    override val key: String get() = "p:${post.id}"
  }

  @Immutable
  data class Fold(
    val roundId: String,
    val stepCount: Int,
    val participantIds: List<String>,
    val participantNames: List<String>,
    val changedFiles: Int,
    val autoExpand: Boolean,
    val attentionKind: String?,
    val beforePosts: List<RoomPost>,
    val featuredPosts: List<RoomPost>,
    val afterPosts: List<RoomPost>,
  ) : RoomDisplayEntry {
    override val key: String get() = "f:$roundId"
  }
}

internal fun isResumableProjectRoomHold(posts: List<RoomPost>, index: Int): Boolean {
  val post = posts.getOrNull(index) ?: return false
  if (post.kind != "system" || post.trigger == null) return false
  for (i in (index + 1) until posts.size) {
    val later = posts[i]
    if (later.kind == "person" && later.mode != "decision") return false
    if (later.kind == "agent" && later.trigger == post.trigger && later.status != "cancelled") return false
  }
  return true
}

internal fun foldProjectRoomTimeline(
  posts: List<RoomPost>,
  questionSessionIds: Set<String> = emptySet(),
  approvalSessionIds: Set<String> = emptySet(),
  stuckAgentIds: Set<String> = emptySet(),
): List<RoomDisplayEntry> {
  if (posts.isEmpty()) return emptyList()
  val resumableIds = posts.indices.filter { isResumableProjectRoomHold(posts, it) }.map { posts[it].id }.toSet()
  if (posts.size < 2) return posts.map { RoomDisplayEntry.Post(it, it.id in resumableIds) }
  val out = mutableListOf<RoomDisplayEntry>()

  fun flushRound(roundId: String, promptId: String?, roundPosts: List<RoomPost>) {
    if (roundPosts.isEmpty()) return
    val agentPosts = roundPosts.filter { it.kind == "agent" && it.status != "cancelled" }
    if (agentPosts.size < 2) {
      roundPosts.forEach { out += RoomDisplayEntry.Post(it, it.id in resumableIds) }
      return
    }
    val hasFollowUp = agentPosts.any { it.relayDepth > 0 || (promptId != null && it.trigger != null && it.trigger != promptId) }
    val unsettled = agentPosts.filter { it.isUnsettled }
    if (unsettled.isNotEmpty() && !hasFollowUp) {
      roundPosts.forEach { out += RoomDisplayEntry.Post(it, it.id in resumableIds) }
      return
    }
    val featured = unsettled.lastOrNull() ?: agentPosts.lastOrNull { it.isSubstantive } ?: agentPosts.last()
    val foldedAgents = agentPosts.filter { it.id != featured.id }
    if (foldedAgents.isEmpty()) {
      roundPosts.forEach { out += RoomDisplayEntry.Post(it, it.id in resumableIds) }
      return
    }

    var attentionKind: String? = null
    for (m in agentPosts) {
      val sid = m.sideSessionId
      if (m.status == "waiting-approval" || (sid != null && sid in approvalSessionIds)) {
        attentionKind = "approval"
        break
      }
      if (sid != null && sid in questionSessionIds) {
        attentionKind = "question"
        break
      }
      if ((m.status == "failed" || m.status == "unknown") && attentionKind == null) {
        attentionKind = "failed"
      } else if (m.agentId != null && m.agentId in stuckAgentIds && attentionKind == null) {
        attentionKind = "stuck"
      }
    }

    val featuredIdx = roundPosts.indexOfFirst { it.id == featured.id }
    if (featuredIdx < 0) {
      roundPosts.forEach { out += RoomDisplayEntry.Post(it, it.id in resumableIds) }
      return
    }
    val beforePosts = mutableListOf<RoomPost>()
    val featuredPosts = mutableListOf<RoomPost>()
    val afterPosts = mutableListOf<RoomPost>()
    for ((idx, item) in roundPosts.withIndex()) {
      if (item.kind == "agent" && item.id != featured.id) {
        if (idx > featuredIdx) afterPosts += item else beforePosts += item
      } else {
        featuredPosts += item
      }
    }
    if (beforePosts.isEmpty() && afterPosts.isEmpty()) {
      roundPosts.forEach { out += RoomDisplayEntry.Post(it, it.id in resumableIds) }
      return
    }
    val participantIds = foldedAgents.mapNotNull { it.agentId }.distinct()
    val participantNames = foldedAgents.mapNotNull { it.by }.distinct()
    val changedFiles = foldedAgents.sumOf { it.changedFiles }
    out += RoomDisplayEntry.Fold(
      roundId = roundId,
      stepCount = foldedAgents.size,
      participantIds = participantIds,
      participantNames = participantNames,
      changedFiles = changedFiles,
      autoExpand = attentionKind != null,
      attentionKind = attentionKind,
      beforePosts = beforePosts,
      featuredPosts = featuredPosts,
      afterPosts = afterPosts,
    )
    // Any non-agent posts inside featuredPosts that are resumable system holds keep their button via Post entries if emitted after.
  }

  var currentRoundId = "head"
  var currentPromptId: String? = null
  val currentRound = mutableListOf<RoomPost>()
  for (post in posts) {
    if (post.kind == "person" && post.mode != "decision") {
      flushRound(currentRoundId, currentPromptId, currentRound)
      currentRound.clear()
      currentRoundId = post.id
      currentPromptId = post.id
      out += RoomDisplayEntry.Post(post, false)
    } else {
      currentRound += post
    }
  }
  flushRound(currentRoundId, currentPromptId, currentRound)
  return out
}

internal fun indexProjectRoomBatchAgents(posts: List<RoomPost>): Map<String, Set<String>> {
  val out = HashMap<String, MutableSet<String>>()
  for (item in posts) {
    val trigger = item.trigger
    val agentId = item.agentId
    if (item.kind == "agent" && trigger != null && agentId != null && item.status != "cancelled") {
      out.getOrPut(trigger) { HashSet() }.add(agentId)
    }
  }
  return out
}

internal fun isProjectRoomGatherPost(
  post: RoomPost,
  byId: Map<String, RoomPost>,
  batchAgentsByTrigger: Map<String, Set<String>>,
): Boolean {
  if (post.kind != "agent" || post.trigger == null) return false
  val source = byId[post.trigger] ?: return false
  if (source.kind != "agent") return false
  if (source.agentId != null && source.agentId == post.agentId) return true
  if (post.relayDepth != source.relayDepth || source.trigger == null || post.agentId == null) return false
  val peers = batchAgentsByTrigger[source.trigger] ?: return false
  return peers.size >= 2 && post.agentId in peers
}

@Immutable
data class ProjectRoomPage(
  val messages: List<RoomPost>,
  val hasOlder: Boolean,
  val questions: List<QuestionCardItem> = emptyList(),
) {
  companion object {
    fun read(value: JsonObject, questions: List<QuestionCardItem> = emptyList()): ProjectRoomPage {
      val messages = value.rows("messages").mapNotNull { row ->
        val id = row.word("id") ?: return@mapNotNull null
        val author = row["author"] as? JsonObject ?: return@mapNotNull null
        val authorKind = author.word("kind") ?: return@mapNotNull null
        val deliveryFiles = ((row["delivery"] as? JsonObject)?.count("files") ?: 0L).coerceAtLeast(0L).toInt()
        RoomPost(
          id = id,
          mine = authorKind == "person",
          by = author.safe("agentName"),
          text = row.word("text").orEmpty(),
          attachments = (row["attachments"] as? JsonArray)?.size ?: 0,
          status = row.word("status"),
          trigger = row.word("triggerMessageId")?.takeIf(ProjectRequests::validRoomMessage),
          mode = (row["plan"] as? JsonObject)?.word("mode"),
          kind = authorKind,
          agentId = author.word("agentId"),
          sideSessionId = row.word("sideSessionId"),
          relayDepth = (row.count("relayDepth") ?: 0L).coerceAtLeast(0L).toInt(),
          changedFiles = deliveryFiles,
        )
      }.distinctBy { it.id }
      return ProjectRoomPage(messages, value.flag("hasOlder") && messages.isNotEmpty(), questions)
    }
  }
}
