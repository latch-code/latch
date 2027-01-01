package codes.latch.android.model

import androidx.lifecycle.viewModelScope
import codes.latch.android.security.AndroidVaultStore
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.PendingWriteRecord
import codes.latch.core.ProjectRequests
import codes.latch.core.SessionFollows
import codes.latch.core.VerificationLease
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

/** Reads and receipts stay with one computer, verification window, project and access projection. */
class ProjectController internal constructor(
  private val model: LatchAppViewModel,
  private val state: MutableStateFlow<LatchUiState>,
  private val connection: () -> LatchWorkspaceClient?,
  private val vault: AndroidVaultStore,
  private val disk: CoroutineDispatcher,
) {
  private inner class Read(val id: String, val access: ProjectAccess, val client: LatchWorkspaceClient, val lease: VerificationLease,
                           val allowRemoved: Boolean) {
    private val transport = client.epoch
    private val token = selection
    private val origin = state.value.let { Triple(it.topTab, it.projectId, it.conversationId) }
    fun permitted(): Boolean {
      val item = state.value
      return connection() === client && client.epoch === transport && client.currentLease === lease && lease.isActive() &&
        item.activeHostId == lease.hostId && item.contentWindowOpen && !item.privacyCurtainVisible && item.projectAccess == access &&
        access.deviceId == lease.deviceId && access.hostId == lease.hostId && (allowRemoved || id == "default" || item.availableProjects.any { it.first == id })
    }
    fun stayed() = permitted() && selection == token && state.value.let { Triple(it.topTab, it.projectId, it.conversationId) == origin }
    fun visible() = stayed() && state.value.projectId == id && state.value.topTab == TopTab.CODE && state.value.selectedSessionId == null
  }

  private var selection = 0L
  private var request = 0L
  private fun read(id: String, allowDefault: Boolean = false, allowRemoved: Boolean = false): Read? {
    val access = state.value.projectAccess ?: return null
    val client = connection() ?: return null
    val lease = client.currentLease ?: return null
    return Read(id, access, client, lease, allowRemoved).takeIf { it.permitted() && (ProjectRequests.valid(id) || (allowDefault && id == "default")) }
  }

  suspend fun loadPins() {
    val first = state.value
    if (first.projectPins != null || first.projectPinBusy) return
    val read = read(first.availableProjects.firstOrNull { ProjectRequests.valid(it.first) }?.first ?: return) ?: return
    try {
      val pins = withContext(disk) { vault.projectPins(read.lease) }
      if (read.permitted()) state.update { current ->
        if (current.projectPins != null || current.projectAccess != read.access) current else current.copy(projectPins = pins)
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      if (read.permitted()) model.postToast(if (first.isZh) "读不到置顶项目，请重新打开项目列表。" else "Reopen the project list to read pins.", true)
    }
  }

  fun togglePin(id: String) {
    val first = state.value
    val pins = first.projectPins ?: return
    val read = read(id) ?: return
    if (first.projectPinBusy) return
    state.update { it.copy(projectPinBusy = true) }
    model.viewModelScope.launch {
      try {
        val updated = withContext(disk) {
          val current = state.value
          if (!read.lease.isActive() || !current.contentWindowOpen || current.privacyCurtainVisible ||
            current.projectAccess != read.access || current.availableProjects.none { it.first == id })
            throw NativeException(NativeFailureCode.EXPIRED)
          vault.pinProject(read.lease, id, id !in pins)
        }
        if (read.permitted()) state.update { it.copy(projectPins = updated) }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        if (read.permitted()) model.postToast(if (first.isZh) "没能保存置顶项目，请重试。" else "Couldn't save the project pin. Try again.", true)
      } finally {
        state.update { current -> if (current.projectAccess == read.access) current.copy(projectPinBusy = false) else current }
      }
    }
  }

  fun select(id: String?) {
    if (id != null && read(id) == null) {
      model.postToast(if (state.value.isZh) "请先恢复连接并解锁。" else "Reconnect and unlock first.", true)
      return
    }
    selection++
    request++
    if (id != null) model.openSession(null)
    state.update { it.copy(projectId = id, projectDetail = null, projectRoomId = null, projectRoomQuestions = emptyList(), projectReviewId = null) }
  }

  fun review(plan: ProjectRequests.Plan?) {
    if (plan != null) {
      val current = state.value
      if (current.workProposals.none { it.review == plan } || read(plan.project)?.access?.readable != true) return
      if (current.projectId != plan.project || current.selectedSessionId != null) select(plan.project)
    }
    state.update { it.copy(projectReviewId = plan?.id) }
  }

  private fun currentPlan(plan: ProjectRequests.Plan, read: Read): Boolean =
    read.visible() && read.access.readable && (!plan.personal || read.access.full) && state.value.projectReviewId == plan.id &&
      state.value.workProposals.any { it.review == plan }

  suspend fun proposal(plan: ProjectRequests.Plan): ProjectRequests.Plan {
    val read = read(plan.project) ?: throw NativeException(NativeFailureCode.EXPIRED)
    if (!currentPlan(plan, read)) throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
    val content = withContext(Dispatchers.IO) { read.client.projectPlan(plan) }
    currentCoroutineContext().ensureActive()
    if (!currentPlan(plan, read)) throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
    return content
  }

  fun decidePlan(plan: ProjectRequests.Plan, content: ProjectRequests.Plan, selected: Set<Int>, accept: Boolean) {
    val read = read(plan.project) ?: return
    val s = state.value
    if (!currentPlan(plan, read) || s.pendingWrite != null || s.projectBusy || !read.access.writable ||
      content.copy(entries = content.entries.map { it.copy(prompt = null) }) != plan) return
    val record = try {
      content.decision(selected, accept, if (s.isZh) "待办提议处理结果待确认" else "Proposal decision unconfirmed")
    } catch (error: NativeException) { model.postToast(error.message, true); return }
    state.update { it.copy(projectReviewId = null) }
    deliver(read, record, false)
  }

  fun openRoom(room: ProjectRoom?) {
    val s = state.value
    if (room != null) {
      if (!s.projectRooms.contains(room) || read(room.projectId)?.access?.full != true) return
      if (s.projectId != room.projectId || s.selectedSessionId != null || s.topTab != TopTab.CODE) select(room.projectId)
    }
    state.update {
      it.copy(
        projectRoomId = room?.id,
        projectRoomQuestions = if (room != null && it.projectRoomId == room.id) it.projectRoomQuestions else emptyList(),
      )
    }
  }

  fun roomDraft(room: ProjectRoom, key: ProjectRequests.DraftKey, text: String) {
    if (key.room != room.id || text.length > 8_000) return
    state.update {
      if (!it.contentWindowOpen || it.privacyCurtainVisible || it.projectRoomId != room.id ||
        it.projectAccess?.full != true || it.projectRooms.none { current ->
          current.id == room.id && current.projectId == room.projectId && current.members.toSet() == room.members.toSet()
        }) return@update it
      it.copy(roomDrafts = if (text.isEmpty()) it.roomDrafts - key else it.roomDrafts + (key to text))
    }
  }

  suspend fun discussion(room: ProjectRoom, before: String?): ProjectRoomPage {
    val read = read(room.projectId) ?: throw NativeException(NativeFailureCode.EXPIRED)
    fun valid() = read.visible() && read.access.full && state.value.projectRoomId == room.id &&
      state.value.projectRooms.any { it.id == room.id && it.projectId == room.projectId }
    if (!valid()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    // Reading the page lays its replies out as well, so both stay off the main thread.
    val (result, page) = withContext(Dispatchers.IO) {
      read.client.projectRoom(room.projectId, room.id, before).let { it to ProjectRoomPage.read(it) }
    }
    currentCoroutineContext().ensureActive()
    if (!valid()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    val questions = if (before == null) {
      val roomObj = result["room"] as? JsonObject
      val attentionObj = roomObj?.get("attention") as? JsonObject
      val attentionKind = (attentionObj?.get("kind") as? JsonPrimitive)?.content ?: room.attentionKind
      val attentionSid = (attentionObj?.get("sessionId") as? JsonPrimitive)?.content ?: room.attentionSessionId
      val memberSids = (result["members"] as? JsonArray).orEmpty().mapNotNull { row ->
        ((row as? JsonObject)?.get("sessionId") as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() }
      }
      val candidateSids = if (attentionKind == "question") {
        (listOfNotNull(attentionSid?.takeIf { it.isNotBlank() }) + memberSids).distinct().take(8)
      } else emptyList()
      val loaded = mutableListOf<QuestionCardItem>()
      for (sid in candidateSids) {
        val detail = runCatching {
          withContext(Dispatchers.IO) { read.client.getTaskDetail(sid, useConditionalEtag = false).first }
        }.getOrNull() ?: continue
        currentCoroutineContext().ensureActive()
        if (!valid()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
        loaded += model.questionsOf(sid, detail["questions"] as? JsonArray).filter { !it.isDispatchReview }
      }
      state.update { if (valid()) it.copy(projectRoomQuestions = loaded) else it }
      loaded
    } else emptyList()
    return page.copy(questions = questions)
  }

  fun controlRoom(room: ProjectRoom, action: String, messageId: String? = null) {
    val read = read(room.projectId)?.takeIf { it.visible() && it.access.full && it.access.writable } ?: return
    val s = state.value
    if (s.projectBusy || s.projectRoomId != room.id || s.pendingWrite != null ||
      !s.projectRooms.any { it.id == room.id && it.projectId == room.projectId }) return
    val record = try {
      ProjectRequests.roomControl(
        read.id, room.id, action, messageId,
        if (s.isZh) "聊天室继续操作结果待确认" else "Room continue action unconfirmed",
      )
    } catch (error: NativeException) { model.postToast(error.message, true); return }
    deliver(read, record, false)
  }

  fun respond(room: ProjectRoom, targets: List<String>, mode: String, text: String, questionId: String?) {
    val read = read(room.projectId)?.takeIf { it.visible() && it.access.full && it.access.writable } ?: return
    val s = state.value
    if (!room.collaboration || s.projectBusy || s.projectRoomId != room.id || s.pendingWrite != null || !s.projectRooms.contains(room)
      || (mode == "relay" && !room.relay) || targets.any { it in room.responding }) return
    val question = if (mode == "decision" || mode == "clarify") {
      room.decisions.firstOrNull { it.id == questionId }?.id ?: return
    } else null
    val record = try {
      ProjectRequests.roomRound(read.id, room.id, room.members, targets, mode, question, text,
        if (s.isZh) "讨论室消息结果待确认" else "Room post unconfirmed")
    } catch (error: NativeException) { model.postToast(error.message, true); return }
    deliver(read, record, false)
  }

  fun post(room: ProjectRoom, target: String, text: String) {
    val read = read(room.projectId)?.takeIf { it.visible() && it.access.full && it.access.writable } ?: return
    val s = state.value
    if (s.projectBusy || s.projectRoomId != room.id || s.pendingWrite != null ||
      !s.projectRooms.contains(room) || target !in room.members || s.projectAgents.none { it.id == target }) return
    val body = buildJsonObject {
      put("requestId", UUID.randomUUID().toString())
      put("text", text.trim())
      put("targetAgentId", target)
    }
    val record = try {
      ProjectRequests.roomMessage(read.id, room.id, body, if (s.isZh) "讨论室消息结果待确认" else "Room post unconfirmed")
    } catch (error: NativeException) { model.postToast(error.message, true); return }
    deliver(read, record, false)
  }

  fun draft(id: String, text: String) {
    if (state.value.projectId != id || !state.value.contentWindowOpen || text.length > 16_000) return
    state.update {
      it.copy(projectDrafts = if (text.isEmpty()) it.projectDrafts - id else it.projectDrafts + (id to text))
    }
  }

  fun startDraft(id: String, text: String) {
    if (state.value.projectId != id || !state.value.contentWindowOpen || state.value.privacyCurtainVisible) return
    state.update {
      it.copy(projectStartDrafts = if (text.isEmpty()) it.projectStartDrafts - id else it.projectStartDrafts + (id to text))
    }
  }

  /** One verified selection owns the read cursor. A different window starts with a full read. */
  suspend fun observe(id: String) {
    val read = read(id)?.takeIf { it.visible() && it.access.readable } ?: return
    val ticket = ++request
    var previous: JsonObject? = null
    try {
      while (ticket == request && read.visible()) {
        val value = withContext(Dispatchers.IO) { read.client.projectDetail(id, previous = previous) }
        currentCoroutineContext().ensureActive()
        if (!read.visible() || ticket != request) return
        val same = previous === value
        if (!same) {
          val lead = ProjectLead.parse(value, read.access.full) ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
          val session = lead.sessionId
          val questions = session?.let { model.questionsOf(it, value["questions"] as? JsonArray) }.orEmpty()
          val approvals = session?.let { model.approvalsOf(it, value["approvals"] as? JsonArray) }.orEmpty()
          val detail = ProjectDetail.read(value, read.access, questions, approvals)
            ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
          if (!detail.matches(id, state.value.projectLeads[id])) throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
          state.update { it.copy(projectDetail = detail) }
          previous = value
        }
        val current = state.value.projectDetail?.lead ?: return
        if (!current.running) return
        delay(if (current.waiting) 1800L else if (same) 1100L else 550L)
      }
    } catch (error: NativeException) {
      if (ticket == request && read.visible()) state.update { it.copy(projectDetail = null) }
      throw error
    }
  }

  suspend fun role(id: String, agent: ProjectAgent): String {
    val read = read(id) ?: throw NativeException(NativeFailureCode.EXPIRED)
    fun allowed() = read.visible() && read.access.full && read.access.writable && state.value.projectAgents.contains(agent)
    if (!allowed()) throw NativeException(NativeFailureCode.FORBIDDEN)
    val role = withContext(Dispatchers.IO) { read.client.projectRole(id, agent.id) }
    currentCoroutineContext().ensureActive()
    if (!allowed() || role["revision"] != JsonPrimitive(agent.revision)) throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
    return (role["content"] as? JsonPrimitive)?.content ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
  }

  suspend fun history(cursor: ProjectRequests.Page): ProjectDetail {
    val read = read(cursor.project) ?: throw NativeException(NativeFailureCode.EXPIRED)
    fun current(): Boolean {
      if (!read.visible() || !read.access.readable || (cursor.personal && !read.access.full)) return false
      val s = state.value
      val detail = s.projectDetail ?: return false
      if (!detail.matches(cursor.project, s.projectLeads[cursor.project]) || detail.lead.revision != cursor.revision) return false
      val active = detail.lead
      return (active.milestone == cursor.milestone && active.sessionId == cursor.session && active.agentId == cursor.agent &&
        active.personal == cursor.personal && cursor.before != null) || detail.history.any {
        it.milestone == cursor.milestone && it.agent == cursor.agent && it.personal == cursor.personal && it.session == cursor.session
      }
    }
    if (!current()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    val result = withContext(Dispatchers.IO) { read.client.projectDetail(cursor.project, cursor) }
    currentCoroutineContext().ensureActive()
    if (!current()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    return ProjectDetail.read(result, read.access, emptyList(), emptyList()) ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
  }

  suspend fun files(id: String, location: ProjectFileLocation): ProjectFiles {
    val read = read(id)?.takeIf { it.visible() && it.access.files } ?: throw NativeException(NativeFailureCode.FORBIDDEN)
    val harness = state.value.projectLeads[id]?.harnessId ?: read.access.harness
    val result = withContext(Dispatchers.IO) {
      if (location.name != null && location.rootId != null) {
        ProjectFiles(location, preview = read.client.projectText(id, harness, location.rootId, location.dir, location.name))
      } else {
        ProjectFiles.list(location, read.client.projectDirectory(id, harness, location.rootId, location.dir))
      }
    }
    currentCoroutineContext().ensureActive()
    if (!read.visible() || (state.value.projectLeads[id]?.harnessId ?: read.access.harness) != harness)
      throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    return result
  }

  fun submit(id: String, revision: Long, action: ProjectAction) {
    val read = read(id)?.takeIf { it.visible() } ?: return
    val s = state.value
    val current = s.projectDetail ?: return
    if (s.projectBusy || s.pendingWrite != null || current.lead.revision != revision || !current.matches(id, s.projectLeads[id])) return
    if (action is ProjectAction.Bind && action.release != null && action.release !in s.projectAgents) {
      model.postToast(if (s.isZh) "角色有更新，请重新核对。" else "This role has changed. Review it again.", true)
      return
    }
    val record = try { action.request(current, read.access, s.isZh) }
    catch (error: NativeException) { model.postToast(error.message, true); return }
    if (record != null) deliver(read, record, false)
  }

  fun start(id: String, prompt: String, harness: String, tree: Boolean, itemId: String?, fromList: Boolean = false,
            forkOf: Pair<String, String>? = null) {
    val read = read(id, allowDefault = fromList)?.takeIf { fromList || it.visible() } ?: run {
      model.postToast(if (state.value.isZh) "请先恢复连接并解锁。" else "Reconnect and unlock first.", true)
      return
    }
    val current = state.value
    if (!read.access.writable || current.pendingWrite != null || prompt.isBlank() || harness !in current.availableHarnesses ||
      id in current.unavailableProjects || current.projectBusy) return
    val item = itemId?.let { key -> current.workItems.firstOrNull { it.id == key } ?: return }
    if (!fromList && item != null && (if (item.sessionIds.isEmpty()) item.projectId != id
      else current.sessions.none { it.workspaceId == id && it.id in item.sessionIds })) return
    val attachments = if (fromList && forkOf == null) current.composerAttachments["new"].orEmpty() else emptyList()
    val ids = attachments.mapNotNull { it.uploadedAttachmentId }
    if (attachments.size != ids.size) {
      model.postToast(if (current.isZh) "附件还未上传完成。" else "Finish uploading attachments first.", true)
      return
    }
    val body = buildJsonObject {
      put("requestId", UUID.randomUUID().toString())
      put("prompt", prompt.trim())
      if (ids.isNotEmpty()) put("attachmentIds", JsonArray(ids.map { JsonPrimitive(it) }))
      put("mode", "agent")
      put("harnessId", harness)
      put("workspaceId", id)
      if (tree || item?.newWorktree == true) put("worktree", tree)
      if (item != null) put("baseRevision", item.revision)
      forkOf?.let { (session, upTo) -> put("forkOf", buildJsonObject { put("taskId", session); put("upToMessageId", upTo) }) }
    }
    val record = try {
      ProjectRequests.start(id, itemId, body, if (current.isZh) "新建项目会话的结果待确认" else "Session start unconfirmed")
        .copy(fromSessionList = fromList)
    } catch (error: NativeException) { model.postToast(error.message, true); return }
    deliver(read, record, false)
  }

  fun stop(lead: ProjectLead) {
    val read = read(lead.id)?.takeIf { it.visible() && it.access.readable } ?: return
    val current = state.value
    val detail = current.projectDetail ?: return
    val target = lead.stopTarget ?: return
    if (detail.lead != lead || !detail.matches(read.id, current.projectLeads[read.id])) return
    model.sendStop(target.request(current.pendingControls))
  }

  fun decide(id: String, approval: ApprovalCardItem, decision: String, optionId: String?, note: String?) {
    val read = read(id)?.takeIf { it.visible() } ?: return
    val current = state.value
    if (current.pendingWrite != null || current.projectDetail?.approvals?.contains(approval) != true ||
      current.projectDetail.lead.sessionId != approval.sessionId ||
      (decision == "approve" && !(if (approval.advisory) read.access.writable else if (approval.riskLevel == "R2") read.access.elevated else read.access.approve))) return
    val body = buildJsonObject {
      put("requestId", UUID.randomUUID().toString())
      put("decision", if (decision == "approve") "allow" else "reject")
      optionId?.let { put("optionId", it) }
      note?.let { put("note", it) }
    }
    val record = try {
      ProjectRequests.decide(id, approval.id, body, if (current.isZh) "统筹审批结果待确认" else "Approval unconfirmed")
    } catch (error: NativeException) { model.postToast(error.message, true); return }
    deliver(read, record, false)
  }

  internal fun follow(edit: FollowEdit): Boolean {
    val current = state.value
    if (current.projectBusy || current.pendingWrite != null || !edit.valid(current)) return false
    val read = read(edit.project, allowDefault = true) ?: return false
    val record = try {
      edit.pending(if (current.isZh) "会话跟进结果待确认" else "Session follow unconfirmed")
    } catch (error: NativeException) {
      model.postToast(error.message, true)
      return false
    }
    deliver(read, record, retry = false, followEdit = edit)
    return true
  }

  internal fun retry(record: PendingWriteRecord) {
    val id = record.workspaceId ?: return
    val read = read(id, allowDefault = ProjectRequests.isStart(record) || record.path == SessionFollows.path,
      allowRemoved = record.path == SessionFollows.path) ?: return
    if (state.value.pendingWrite?.requestId != record.requestId || ProjectRequests.payload(record) == null) return
    deliver(read, record, true)
  }

  /** Persist the exact request before the send. Failure to refresh the list must not turn a receipt into another send. */
  private fun deliver(read: Read, record: PendingWriteRecord, retry: Boolean, followEdit: FollowEdit? = null) {
    val fromList = record.fromSessionList
    val hostId = read.lease.hostId
    val room = ProjectRequests.roomOf(record)
    val controlRoom = ProjectRequests.roomControlOf(record)
    val fields = ProjectRequests.payload(record) ?: return
    val requiresFull = "abandonStart" in fields || record.path.endsWith("/coordinator") &&
      (record.method == "DELETE" || "agentId" in fields || "dispatchMode" in fields)
    fun allowed(): Boolean {
      if (!read.permitted() || !read.access.writable && !ProjectRequests.isApproval(record)) return false
      if (requiresFull && !read.access.full) return false
      if (record.path == SessionFollows.path) return read.access.full && read.access.follows &&
        (if (retry) state.value.pendingWrite?.requestId == record.requestId else read.stayed() && followEdit?.valid(state.value) == true)
      if (controlRoom != null) {
        return read.access.full && state.value.projectRooms.any { it.id == controlRoom && it.projectId == read.id }
      }
      if (room == null) return read.access.readable || ProjectRequests.isStart(record)
      val plan = fields["plan"] as? JsonObject
      if (plan != null) {
        val current = state.value.projectRooms.find { it.id == room && it.projectId == read.id } ?: return false
        if (!read.access.full || !current.collaboration) return false
        // A retry must be able to read a receipt even when the question is no longer waiting.
        val audience = (plan["audience"] as JsonArray).map { (it as JsonPrimitive).content }.toSet()
        val responders = (plan["responders"] as JsonArray).map { (it as JsonPrimitive).content }
        return retry || (audience == current.members.toSet() &&
          responders.all { id -> state.value.projectAgents.any { it.id == id } } &&
          ("replyToId" !in fields || current.decisions.any { it.id == (fields["replyToId"] as JsonPrimitive).content }))
      }
      val selected = (fields["targetAgentId"] as? JsonPrimitive)?.content
      return read.access.full && state.value.projectRooms.any { it.id == room && it.projectId == read.id && selected in it.members } &&
        state.value.projectAgents.any { it.id == selected }
    }
    if (state.value.projectBusy || state.value.sendingPrompt || state.value.agentRequest != null || !allowed()) return
    state.update { it.copy(projectBusy = true) }
    model.viewModelScope.launch {
      try {
        val saved = withContext(disk) {
          if (!retry) vault.savePendingWrite(hostId, record, read.lease)
          vault.loadPendingWrites(hostId, read.lease).any {
            it.requestId == record.requestId && it.path == record.path && it.method == record.method && it.bodyJson == record.bodyJson &&
              it.fromSessionList == fromList && it.expectedProjectSessionId == record.expectedProjectSessionId
          }
        }
        if (!saved) throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE)
        if (!allowed()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
        // A first send has no known conversation yet. A snapshot can identify it before the retry.
        val expected = if (retry && record.expectedProjectSessionId == null && "milestone" in fields)
          state.value.projectLeads[read.id]?.takeIf { fields["milestone"] == JsonPrimitive(it.milestone) }?.sessionId else null
        val delivery = if (expected != null) record.copy(expectedProjectSessionId = expected) else record
        val answer = withContext(Dispatchers.IO) {
          if (retry && record.path == SessionFollows.path && read.client.followRecorded(record.requestId))
            buildJsonObject { put("recorded", true) }
          else {
            if (record.path == SessionFollows.path && !allowed()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
            read.client.submitProject(delivery)
          }
        }
        withContext(disk) { vault.removePendingWrite(hostId, record.requestId) }
        if (!read.permitted()) return@launch
        val body = fields
        val submitted = (body["prompt"] as? JsonPrimitive)?.content
        val message = (body["text"] as? JsonPrimitive)?.content
        val draftKey = room?.let { ProjectRequests.draftKey(it, body) }
        state.update {
          it.copy(
            pendingWrite = it.pendingWrite?.takeUnless { row -> row.requestId == record.requestId },
            projectStartDrafts = if (!fromList && record.path == "/link/api/tasks" && it.projectStartDrafts[read.id]?.trim() == submitted)
              it.projectStartDrafts - read.id else it.projectStartDrafts,
            roomDrafts = if (draftKey != null && it.roomDrafts[draftKey]?.trim() == message) it.roomDrafts - draftKey else it.roomDrafts,
            projectDrafts = if (room == null && record.path.endsWith("/messages") && it.projectDrafts[read.id]?.trim() == submitted) it.projectDrafts - read.id else it.projectDrafts,
            projectPulse = it.projectPulse + 1,
          )
        }
        if (ProjectRequests.isStart(record) && fromList) model.completeStarter(body)
        refreshAfterWrite(read)
        if (read.permitted() && record.path == SessionFollows.path && answer["auditMissing"] == null) {
          val zh = state.value.isZh
          model.postToast(when (fields["op"]) {
            JsonPrimitive("start") -> if (zh) "已开启本机提醒" else "Following on this device"
            JsonPrimitive("ack") -> if (zh) "提醒已读" else "Marked as read"
            else -> if (zh) "已停止跟进" else "Stopped following"
          })
        }
        if (read.permitted() && answer["auditMissing"] == JsonPrimitive(true)) {
          model.postToast(if (state.value.isZh) "项目更改已生效，但未写入审计记录。" else "Project updated. The audit record could not be saved.", true)
        }
        if (ProjectRequests.isStart(record) && read.stayed()) {
          val session = (answer["sessionId"] as? JsonPrimitive)?.content
          val current = state.value
          if (!retry && session != null && current.sessions.any { it.id == session && (it.workspaceId ?: "default") == read.id })
            model.openSession(session)
          if (answer["outside"] is JsonPrimitive && read.permitted()) {
            model.postToast(if (current.isZh) "会话已启动，但待办已满或已删除，未能关联。" else "Started separately. The task is full or was removed.", true)
          }
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        val failure = error as? NativeException
        val unknown = retry || failure == null || failure.code in setOf(
          NativeFailureCode.RESULT_UNKNOWN, NativeFailureCode.EXPIRED, NativeFailureCode.CONTEXT_CHANGED,
          NativeFailureCode.REVOKED, NativeFailureCode.FORBIDDEN,
        )
        if (!unknown) withContext(disk) { vault.removePendingWrite(hostId, record.requestId) }
        if (!read.permitted()) return@launch
        if (unknown) state.update {
          it.copy(pendingWrite = PendingWriteBanner(record.requestId, record.description, null, null, projectId = read.id))
        } else if (controlRoom != null) {
          // A refused line may already have begun or been given up: read the messages and the Host's list again.
          state.update { it.copy(projectPulse = it.projectPulse + 1) }
          refreshAfterWrite(read)
        } else if (failure.code == NativeFailureCode.CHANGED_ELSEWHERE) refreshAfterWrite(read)
        val refusal = failure?.hostMessage?.takeIf { controlRoom != null } ?: failure?.message.orEmpty()
        model.postToast(if (unknown) record.description else refusal, true)
      } finally {
        if (connection() === read.client && state.value.activeHostId == hostId)
          state.update { it.copy(projectBusy = false) }
      }
    }
  }

  private suspend fun refreshAfterWrite(read: Read) {
    try {
      val snap = withContext(Dispatchers.IO) { read.client.getSnapshot() }
      if (read.permitted()) model.applySnapshotJson(snap)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      if (read.permitted()) model.postToast(if (state.value.isZh) "已提交，等待列表刷新。" else "Submitted. Waiting for an update.")
    }
  }

  internal fun abandon(pending: PendingWriteBanner) {
    val read = pending.projectId?.let { read(it, allowDefault = true, allowRemoved = true) } ?: return
    if (state.value.projectBusy || state.value.pendingWrite != pending) return
    model.viewModelScope.launch {
      try {
        val follow = withContext(disk) {
          vault.loadPendingWrites(read.lease.hostId, read.lease).any { it.requestId == pending.requestId && it.path == SessionFollows.path }
        }
        if (!read.permitted() || state.value.pendingWrite != pending || state.value.projectBusy) return@launch
        val recorded = follow && withContext(Dispatchers.IO) { read.client.followRecorded(pending.requestId) }
        val snapshot = withContext(Dispatchers.IO) { read.client.getSnapshot() }
        if (!read.permitted() || state.value.pendingWrite != pending || state.value.projectBusy) return@launch
        if (follow) {
          model.applySnapshotJson(snapshot)
          if (recorded) model.postToast(if (state.value.isZh) "原操作已生效" else "The original request succeeded")
        }
        if (!read.permitted() || state.value.pendingWrite != pending || state.value.projectBusy) return@launch
        withContext(disk) { vault.removePendingWrite(read.lease.hostId, pending.requestId) }
        if (read.permitted()) state.update { if (it.pendingWrite == pending) it.copy(pendingWrite = null, projectPulse = it.projectPulse + 1) else it }
      } catch (error: NativeException) {
        if (read.permitted()) model.postToast(error.message, true)
      }
    }
  }
}
