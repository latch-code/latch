package codes.latch.android.model

import androidx.lifecycle.viewModelScope
import codes.latch.android.security.AndroidVaultStore
import codes.latch.core.AgentCommand
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.PendingWriteRecord
import codes.latch.core.PersonalAgentChats
import codes.latch.core.VerificationLease
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive

internal fun LatchUiState.agentConnected() = projectAccess?.full == true && projectAccess.hostId == activeHostId &&
  contentWindowOpen && !privacyCurtainVisible && (connectionState == "direct" || connectionState == "relay")

internal fun LatchUiState.canEditAgent() = agentConnected() && projectAccess?.writable == true && agentRequest == null &&
  !projectBusy && pendingWrite == null && !sendingPrompt && sendingAnswerId == null

/** The selected Agent, its personal chat and the active device must still be the ones that issued a read. */
internal class AgentWorkspace(
  private val model: LatchAppViewModel,
  private val state: MutableStateFlow<LatchUiState>,
  private val connection: () -> LatchWorkspaceClient?,
  private val vault: AndroidVaultStore,
  private val disk: CoroutineDispatcher,
) {
  private var profileRead = 0L
  private var selection = 0L

  fun changedSelection() {
    selection++
    profileRead++
  }

  private inner class Read(val client: LatchWorkspaceClient, val lease: VerificationLease, val access: ProjectAccess) {
    private val transport = client.epoch
    private val token = selection
    fun bound(): Boolean = connection() === client && client.epoch === transport && client.currentLease === lease && lease.isActive() &&
      state.value.agentConnected() && state.value.projectAccess == access && access.hostId == lease.hostId && access.deviceId == lease.deviceId
    fun here() = bound() && selection == token && state.value.topTab == TopTab.AGENTS
  }

  private fun read(): Read? {
    val client = connection() ?: return null
    val lease = client.currentLease ?: return null
    return Read(client, lease, state.value.projectAccess ?: return null).takeIf { it.bound() }
  }

  private suspend fun reload(read: Read): Boolean {
    val version = model.snapshotVersion
    val data = withContext(Dispatchers.IO) { read.client.getSnapshot() }
    if (!read.bound()) return false
    if (version == model.snapshotVersion) model.applySnapshotJson(data)
    return read.bound()
  }

  fun refresh() {
    val read = read() ?: return
    model.viewModelScope.launch {
      try {
        if (reload(read) && read.here()) loadProfile()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        if (read.here()) model.postToast(if (state.value.isZh) "刷新失败，请重试。" else "Could not refresh. Try again.", true)
      }
    }
  }

  fun loadProfile() {
    val read = read() ?: return
    val owner = state.value.selectedAgent ?: return
    if (!read.here() || state.value.agentDetailTab != AgentDetailTab.HOME) return
    val ticket = ++profileRead
    fun current() = ticket == profileRead && read.here() && state.value.agentDetailTab == AgentDetailTab.HOME &&
      state.value.selectedAgent?.let { it.id == owner.id && it.chatSessionId == owner.chatSessionId && it.profileVersion == owner.profileVersion } == true
    state.update { it.copy(agentProfileError = false, agentProfileLoading = true) }
    model.viewModelScope.launch {
      try {
        val (profile, proposals, dispatch) = withContext(Dispatchers.IO) { read.client.agentProfile(owner.id) }
        if (!current()) return@launch
        val data = requireNotNull(AgentProfile.read(owner, profile, proposals, dispatch, state.value.sessions, state.value.isZh))
        state.update { it.copy(agentMemories = data.memories, agentMemoryProposals = data.proposals,
          agentBatches = data.batches, agentInstructions = data.instructions, agentProfileLoading = false) }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        if (current()) state.update { it.copy(agentProfileError = true, agentProfileLoading = false, agentMemories = emptyList(),
          agentMemoryProposals = emptyList(), agentBatches = emptyList(), agentInstructions = null) }
      }
    }
  }

  private fun visible(action: AgentCommand): Boolean {
    val now = state.value
    if (now.topTab != TopTab.AGENTS) return false
    if (action is AgentCommand.Create) return action.harness in now.availableHarnesses
    val owner = now.personalAgents.firstOrNull { it.id == action.owner } ?: return false
    if (action is AgentCommand.Schedule) return now.automations.any {
      it.ownerAgentId == owner.id && it.id == action.id && it.revision == action.revision &&
        (action.enabled == null || it.enabled != action.enabled)
    }
    if (now.selectedAgentId != owner.id) return false
    if (action is AgentCommand.First) return now.agentDetailTab == AgentDetailTab.CHAT && owner.available &&
      owner.phase == PersonalAgentChats.Phase.EMPTY && action.harness == owner.harnessId
    if (now.agentDetailTab != AgentDetailTab.HOME || now.agentProfileError || now.agentProfileLoading) return false
    return when (action) {
      is AgentCommand.Remember -> true
      is AgentCommand.Remove -> now.agentMemories.any { it.id == action.memory }
      is AgentCommand.Proposal -> now.agentMemoryProposals.any { it.id == action.id }
      is AgentCommand.Batch -> action.chat == owner.chatSessionId &&
        now.agentBatches.any { it.id == action.id && it.revision == action.revision }
    }
  }

  fun send(action: AgentCommand) {
    val read = read()
    val now = state.value
    if (read == null || !now.canEditAgent() || !visible(action)) {
      model.postToast(if (now.isZh) "状态已变化，请刷新后核对。" else "Refresh and check the current state.", true)
      return
    }
    val message = if (action is AgentCommand.First) {
      if (now.isZh) "首条消息待确认，请核对主聊天。" else "First message unconfirmed. Check the chat."
    } else if (now.isZh) "Agent 操作待确认，请核对主页。" else "Action unconfirmed. Check the Agent."
    submit(read, action.pending(read.lease.deviceId, message), retry = false)
  }

  fun retry(record: PendingWriteRecord) {
    val read = read() ?: return
    if (state.value.pendingWrite?.requestId != record.requestId || state.value.agentRequest != null) return
    submit(read, record, retry = true)
  }

  private fun submit(read: Read, record: PendingWriteRecord, retry: Boolean) {
    val before = state.value
    val command = AgentCommand.recover(record, read.lease.deviceId)
    if (command == null || !read.access.writable || before.projectBusy ||
      (command.owner != null && before.personalAgents.none { it.id == command.owner })) {
      model.postToast(if (before.isZh) "原操作不可用，请先核对 Agent 和权限。" else "Check the Agent and permissions before retrying.", true)
      return
    }
    if (retry && (before.topTab != TopTab.AGENTS || (command.owner != null && command.owner != before.selectedAgentId))) {
      model.selectPersonalAgent(command.owner, if (command is AgentCommand.First) AgentDetailTab.CHAT else AgentDetailTab.HOME)
      model.postToast(if (before.isZh) "已回到原 Agent，请核对后再重试。" else "Check the original Agent before retrying.")
      return
    }
    val host = read.lease.hostId
    val request = record.requestId
    fun clear() = state.update { if (it.pendingWrite?.requestId == request) it.copy(pendingWrite = null) else it }
    state.update { it.copy(agentRequest = request) }
    model.viewModelScope.launch {
      var sent = false
      var confirmed = false
      try {
        if (!retry) {
          val saved = withContext(disk) {
            vault.savePendingWrite(host, record, read.lease)
            vault.loadPendingWrites(host, read.lease).any { it == record }
          }
          if (!saved || !read.here() || !visible(command) || state.value.pendingWrite != null) {
            withContext(disk) { vault.removePendingWrite(host, request) }
            if (read.bound()) model.postToast(if (before.isZh) "未发送，请刷新后重试。" else "Not sent. Refresh and try again.", true)
            return@launch
          }
        }
        if (!read.bound()) return@launch
        val version = model.snapshotVersion
        val result = withContext(Dispatchers.IO) {
          if (!read.bound()) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
          sent = true
          read.client.submitAgentCommand(record)
        }
        confirmed = true
        withContext(disk) { vault.removePendingWrite(host, request) }
        if (!read.bound()) return@launch
        clear()
        if (command is AgentCommand.First) {
          val key = "agent_${command.owner}"
          if (state.value.drafts[key]?.trim() == command.prompt) model.updateDraft(key, "")
          if (version == model.snapshotVersion) model.applySnapshotJson(result)
          else if (state.value.personalAgents.none { it.id == command.owner && it.chatSessionId != null }) reload(read)
        } else {
          if (command is AgentCommand.Create) state.update { it.copy(agentsCreated = it.agentsCreated + 1) }
          val stayed = read.here()
          if (!reload(read)) return@launch
          if (command is AgentCommand.Create) {
            val id = (result["id"] as? JsonPrimitive)?.content
            if (stayed && read.here() && id != null && state.value.personalAgents.any { it.id == id }) model.selectPersonalAgent(id)
          } else if (read.here()) loadProfile()
          if (read.bound()) model.postToast(if (before.isZh) "已更新" else "Updated")
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        if (confirmed) {
          if (read.bound()) model.postToast(if (before.isZh) "已提交，请刷新查看。" else "Submitted. Refresh for updates.")
          return@launch
        }
        val failure = error as? NativeException
        val unknown = retry || (sent && (failure == null || failure.code in setOf(NativeFailureCode.RESULT_UNKNOWN,
          NativeFailureCode.EXPIRED, NativeFailureCode.REVOKED, NativeFailureCode.CONTEXT_CHANGED, NativeFailureCode.FORBIDDEN)))
        if (!unknown) withContext(disk) { vault.removePendingWrite(host, request) }
        if (!read.bound()) return@launch
        if (unknown) state.update { it.copy(pendingWrite = PendingWriteBanner(request, record.description, null, null, fromAgent = true)) }
        val message = if (unknown) record.description else failure?.message ?: if (before.isZh) "未发送，请重试。" else "Not sent. Retry."
        model.postToast(message, true)
        if (failure?.code == NativeFailureCode.CHANGED_ELSEWHERE || unknown) refresh()
      } finally {
        state.update { if (it.agentRequest == request) it.copy(agentRequest = null) else it }
      }
    }
  }

  suspend fun abandon(pending: PendingWriteBanner) {
    val read = read() ?: return
    if (state.value.pendingWrite != pending || state.value.agentRequest != null) return
    state.update { it.copy(agentRequest = pending.requestId) }
    try {
      if (!reload(read) || state.value.pendingWrite != pending) return
      withContext(disk) { vault.removePendingWrite(read.lease.hostId, pending.requestId) }
      if (read.bound()) state.update { if (it.pendingWrite == pending) it.copy(pendingWrite = null) else it }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      if (read.bound()) model.postToast(if (state.value.isZh) "无法核对，已保留原操作。" else "Could not check. The request is preserved.", true)
    } finally {
      state.update { if (it.agentRequest == pending.requestId) it.copy(agentRequest = null) else it }
    }
  }
}
