package codes.latch.android.model

import androidx.compose.runtime.Immutable
import codes.latch.core.PendingWriteRecord
import codes.latch.core.ProjectRequests
import codes.latch.core.RichBlock
import codes.latch.core.RichMarkdownEngine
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
                          val returnedSessionId: String? = null, private val tail: Boolean = false) {
  /** Its beginning is missing. */
  internal val cut: Boolean
    get() = tail || text.length > SHOWN

  /** Only the coordinator's own replies are laid out. What you wrote, outside material and the end of an over-long reply stay as written. */
  internal fun blocks(): List<RichBlock> = when {
    mine || outside || cut -> emptyList()
    streaming -> RichMarkdownEngine.parseGrowing(text, id)
    else -> RichMarkdownEngine.parseSettled(text, id)
  }

  internal companion object {
    const val SHOWN = 64_000
  }
}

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
      val firstCut = value.count("olderEnd") != null
      val messages = value.rows("messages").mapIndexedNotNull { index, row ->
        val outside = row.flag("outside")
        val text = row.word("text") ?: return@mapIndexedNotNull null
        val streaming = row.flag("streaming")
        ProjectMessage(
          row.word("id") ?: return@mapIndexedNotNull null, text,
          row.word("role") == "user" && !outside, outside, streaming, row.word("returnedSessionId").takeIf { outside },
          // The Host puts "…" before a growing reply it cut, and leaves at least 4,000 characters. A shorter one begins with its own.
          tail = index == 0 && firstCut || streaming && text.length >= 4_000 && text.startsWith("…"),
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
  /** Stop lines the Host can still continue. It alone decides which ones carry a button. */
  val held: Set<String> = emptySet(),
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
        val held = (value["held"] as? JsonArray).orEmpty().takeLast(64)
          .mapNotNull { row -> (row as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf(ProjectRequests::validRoomMessage) }.toSet()
        // A Host that lists `held` sends `relay-limit` only for older clients.
        val pausedReason = value.word("pausedReason")?.takeUnless { it == "relay-limit" && held.isNotEmpty() }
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
          held = held,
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
  val relayDepth: Int = 0,
  val changedFiles: Int = 0,
  val letter: String? = null,
  /** Where a member on another computer has got to. Such a message has no `status` of its own. */
  val remote: String? = null,
  val hasUi: Boolean = false,
  val error: String? = null,
  /** What its member is doing, in the Host's words. */
  val activity: String? = null,
  val waiting: Boolean = false,
) {
  /** What it says. The Host fills a turn that failed without a word with a stand-in, and the reason says more. */
  internal val words: String
    get() = if (status == "failed" && error != null && text.startsWith("（本轮未完成")) "" else text

  internal val open: Boolean
    get() = if (remote != null) remote in OPEN_REMOTE else status in OPEN_LOCAL

  /**
   * [words] laid out: a reply as on a conversation page, your own only where they hold complete code. Made with the page,
   * before it shows, so a row is measured once.
   */
  internal val blocks: List<RichBlock> = when {
    kind == "system" || words.isEmpty() -> emptyList()
    mine -> RichMarkdownEngine.parseTyped(words, id)
    open -> RichMarkdownEngine.parseGrowing(words, id)
    else -> RichMarkdownEngine.parseSettled(words, id)
  }

  internal val cancelled: Boolean
    get() = (remote ?: status) == "cancelled"

  internal val completed: Boolean
    get() = (remote ?: status) == "completed"

  internal val saysSomething: Boolean
    get() = hasUi || changedFiles > 0 || text.trim().let { it.isNotEmpty() && it !in ROOM_NEUTRAL_REPLIES }

  /** The attempts made for one message at one depth. Without a trigger there is nothing to compare. */
  internal val batch: RoomBatch?
    get() = if (kind == "agent" && trigger != null) RoomBatch(trigger, relayDepth) else null
}

internal data class RoomBatch(val trigger: String, val depth: Int)

private val OPEN_LOCAL = setOf("sending", "running", "waiting-approval")
private val OPEN_REMOTE = setOf("prepared", "offline", "unknown", "running", "waiting-approval")

/** `ROOM_NO_REPLY_TEXT` and `ROOM_EMPTY_REPLY_TEXT` of the protocol: the Host's lines for a turn without words. */
private val ROOM_NEUTRAL_REPLIES = setOf("（没有要补充的）", "（本轮已完成，无文字输出）")

@Immutable
data class RoomSpeaker(val id: String, val name: String?)

/** One round's messages that somebody took over, in order. `steps`, `speakers` and `files` leave out cancelled ones. */
@Immutable
data class RoomFold(val round: String, val messages: List<String>, val steps: Int, val speakers: List<RoomSpeaker>, val files: Int)

@Immutable
data class RoomFolding(val folds: List<RoomFold>, val hidden: Set<String>)

/** Every client folds a room by `packages/testkit/vectors/room-fold-v1.json`: a pure function of the messages. */
internal fun foldRoom(posts: List<RoomPost>): RoomFolding {
  val at = HashMap<String, Int>(posts.size * 2)
  posts.forEachIndexed { index, post -> at[post.id] = index }
  val folds = ArrayList<RoomFold>()
  val hidden = HashSet<String>()
  // What later member messages began, in any round: a stop line may be continued after another question.
  val begun = HashSet<String>()
  val begunBatches = HashSet<RoomBatch>()
  var end = posts.size
  for (index in posts.indices.reversed()) {
    val post = posts[index]
    val trigger = post.trigger
    val source = trigger?.let(at::get)?.let(posts::get)?.batch
    if (trigger != null) {
      if (post.kind == "agent" && !post.cancelled) {
        begun += trigger
        if (source != null) begunBatches += source
      } else if (post.kind == "system" && post.letter == "handoff" && (trigger in begun || source in begunBatches)) {
        hidden += post.id
      }
    }
    val asked = post.kind == "person" && post.mode != "decision"
    if (asked || index == 0) {
      foldRound(if (asked) post.id else "head", posts, index until end, at)?.let(folds::add)
      end = index
    }
  }
  folds.reverse()
  return RoomFolding(folds, hidden)
}

private fun foldRound(round: String, posts: List<RoomPost>, range: IntRange, at: Map<String, Int>): RoomFold? {
  val retried = HashSet<Pair<String, RoomBatch>>()
  val takenOver = HashSet<RoomBatch>()
  val folded = ArrayList<RoomPost>()
  var found = false
  for (index in range.reversed()) {
    val post = posts[index]
    if (post.kind != "agent" || post.open) continue
    val batch = post.batch
    val attempt = if (batch != null && post.agentId != null) post.agentId to batch else null
    val step = batch in takenOver || attempt in retried
    found = found || step
    if (step || post.completed && !post.saysSomething) folded += post
    if (step || post.completed && post.saysSomething)
      post.trigger?.let(at::get)?.takeIf { it in range }?.let { posts[it].batch }?.let(takenOver::add)
    if (attempt != null && !post.cancelled) retried += attempt
  }
  if (!found) return null
  folded.reverse()
  val counted = folded.filterNot { it.cancelled }
  return RoomFold(
    round = round,
    messages = folded.map { it.id },
    steps = counted.size,
    speakers = counted.mapNotNull { post -> post.agentId?.let { RoomSpeaker(it, post.by) } }.distinctBy { it.id },
    files = counted.sumOf { it.changedFiles },
  )
}

@Immutable
sealed interface RoomRow {
  val key: String

  /** The key is the message's own, so a round that folds, opens or closes never replaces it. */
  @Immutable
  data class Post(val post: RoomPost, val step: Boolean) : RoomRow {
    override val key: String get() = "p:${post.id}"
  }

  @Immutable
  data class Fold(val fold: RoomFold, val open: Boolean) : RoomRow {
    override val key: String get() = "f:${fold.round}"
  }
}

/**
 * The rows on screen. [opened] holds the folded messages of the rounds the reader opened rather than round IDs: a page is
 * short, so the round that `head` stands for changes while the reader looks at it.
 */
internal fun roomRows(posts: List<RoomPost>, folding: RoomFolding, opened: Set<String>): List<RoomRow> {
  val folds = HashMap<String, RoomRow.Fold>()
  for (fold in folding.folds) {
    val row = RoomRow.Fold(fold, fold.messages.any(opened::contains))
    fold.messages.forEach { folds[it] = row }
  }
  return buildList {
    for (post in posts) {
      if (post.id in folding.hidden) continue
      val row = folds[post.id]
      if (row != null && row.fold.messages.first() == post.id) add(row)
      if (row == null || row.open) add(RoomRow.Post(post, step = row != null))
    }
  }
}

/**
 * The row and its top where the list has to stand for its new [rows], from what was [seen] down the page before and how far
 * the list itself [moved] down since. Null where it stays by itself, because it did not move and its first row is still there.
 * A folded message leaves its place to its round's row, in sight.
 */
internal fun roomPlace(rows: List<RoomRow>, seen: List<Pair<Any, Int>>, moved: Int = 0): Pair<Int, Int>? {
  for ((key, top) in seen) {
    val row = rows.indexOfFirst { it.key == key }
    if (row >= 0) return if (moved == 0 && key == seen.first().first) null else row to top - moved
    val fold = rows.indexOfFirst { it is RoomRow.Fold && it.fold.messages.any { id -> "p:$id" == key } }
    if (fold >= 0) return fold to maxOf(0, top - moved)
  }
  return null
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
    fun read(value: JsonObject): ProjectRoomPage {
      // The message of a member on this computer stays `running` while it waits. Only the room's speakers tell.
      val waiting = (value["room"] as? JsonObject)?.rows("activeSpeakers").orEmpty()
        .filter { it.flag("waitingApproval") }.mapNotNull { it.word("messageId") }.toSet()
      val messages = value.rows("messages").mapNotNull { row ->
        val id = row.word("id") ?: return@mapNotNull null
        val author = row["author"] as? JsonObject ?: return@mapNotNull null
        val authorKind = author.word("kind") ?: return@mapNotNull null
        val deliveryFiles = ((row["delivery"] as? JsonObject)?.count("files") ?: 0L).coerceAtLeast(0L).toInt()
        val remote = (row["remote"] as? JsonObject)?.word("status")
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
          relayDepth = (row.count("relayDepth") ?: 0L).coerceAtLeast(0L).toInt(),
          changedFiles = deliveryFiles,
          letter = row.word("letter"),
          remote = remote,
          hasUi = row.flag("hasUi"),
          error = row.safe("error")?.takeIf(String::isNotEmpty),
          activity = row.safe("liveActivity")?.takeIf(String::isNotEmpty),
          waiting = id in waiting || remote == "waiting-approval",
        )
      }.distinctBy { it.id }
      return ProjectRoomPage(messages, value.flag("hasOlder") && messages.isNotEmpty())
    }
  }
}
