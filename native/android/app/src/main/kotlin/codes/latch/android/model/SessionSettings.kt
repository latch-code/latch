package codes.latch.android.model

import androidx.lifecycle.viewModelScope
import codes.latch.android.security.AndroidVaultStore
import codes.latch.core.ConfigChange
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.NativeHostRefusal
import codes.latch.core.PendingWriteRecord
import codes.latch.core.SessionConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Only a live, matching detail may supply a menu. A view-only device may inspect its values. */
internal fun LatchUiState.shownConfig(): SessionConfig? {
  if (!contentWindowOpen || privacyCurtainVisible || "configReceipts" !in features) return null
  val session = selectedSession ?: return null
  return sessionFacts?.config?.takeIf { it.session == session.id && it.harness == session.harnessId }
}

internal fun LatchUiState.canConfigure(config: SessionConfig, control: SessionConfig.Control, row: SessionConfig.Row): Boolean {
  val access = projectAccess ?: return false
  return activeHostId == access.hostId && (connectionState == "direct" || connectionState == "relay") && selectedSession?.archived == false &&
    config.allows(control, row, access.writable, access.approve, access.elevated)
}

internal fun LatchUiState.offers(change: ConfigChange): Boolean {
  val config = shownConfig()?.takeIf { it.session == change.session } ?: return false
  val control = config.controls.singleOrNull { it.id == change.id } ?: return false
  val row = control.rows.singleOrNull { it.value == change.value } ?: return false
  return canConfigure(config, control, row)
}

internal fun configRefusal(code: String?, zh: Boolean): String = when (code) {
  "config-not-found", "config-value-invalid", "config-unsupported" ->
    if (zh) "这个选项已不可用，请刷新后重新选择。" else "This option is no longer available. Refresh and choose again."
  "task-running", "config-check-running", "harness-busy" ->
    if (zh) "请等会话空闲后再改。" else "Wait until the session is idle and try again."
  "permission-drift" -> if (zh) "这个会话报告的权限模式超出了预期，为了安全换个新会话继续" else
    "This session reported a wider permission mode than expected. Continue in a new session."
  "project-config-changed" -> if (zh) "项目里的 Harness 配置变了，为了安全换个新会话继续" else
    "The project’s Harness configuration changed. Continue in a new session."
  "forbidden", "insufficient-scope" -> if (zh) "这台设备没有修改这项设置的权限。" else "This device cannot change this setting."
  "terminal-open" -> if (zh) "这个会话还有终端在运行，请先在 Mac 上关闭终端" else "Close this session’s terminal on your Mac first."
  else -> if (zh) "设置未生效，请核对会话后重新选择。" else "The setting was not applied. Check the session and choose again."
}

/** One writer alongside the prompt outbox. A replay always uses the saved body and its original request ID. */
internal class SessionSettings(
  private val model: LatchAppViewModel,
  private val state: MutableStateFlow<LatchUiState>,
  private val connection: () -> LatchWorkspaceClient?,
  private val vault: AndroidVaultStore,
  private val disk: CoroutineDispatcher,
  private val refresh: suspend (String) -> Unit,
) {
  fun choose(session: String, id: String, value: String) {
    val now = state.value
    val change = now.shownConfig()?.takeIf { it.session == session }?.choose(id, value) ?: return
    if (now.pendingWrite != null || !now.offers(change)) return
    val description = if (now.isZh) "设置结果未知，请先核对。" else "Setting unconfirmed. Check the original request."
    submit(change, change.pending(description), retry = false, abandon = false)
  }

  fun resolve(pending: PendingWriteBanner, stored: PendingWriteRecord?, abandon: Boolean) {
    val now = state.value
    if (now.pendingWrite != pending || !now.contentWindowOpen || now.privacyCurtainVisible) return
    val change = stored?.let(ConfigChange::restore)
    if (change == null || change.request != pending.requestId || change.session != pending.sessionId) {
      model.postToast(if (now.isZh) "原设置暂不可用，请重新验证后核对。" else "Verify again to check the original setting.", true)
      return
    }
    if (now.conversationId != change.session && !abandon) {
      val agent = now.personalAgents.firstOrNull { it.chatSessionId == change.session }
      if (agent != null) model.selectPersonalAgent(agent.id) else if (now.sessions.any { it.id == change.session }) model.openSession(change.session)
      model.postToast(if (now.isZh) "请在原会话核对设置。" else "Check the setting in the original session.")
      return
    }
    submit(change, stored, retry = true, abandon = abandon)
  }

  private fun submit(change: ConfigChange, record: PendingWriteRecord, retry: Boolean, abandon: Boolean) {
    val now = state.value
    if (now.sendingPrompt || now.sendingAnswerId != null || now.agentRequest != null || now.projectBusy ||
      now.pendingWrite?.requestId != (if (retry) change.request else null)) return
    val client = connection() ?: return
    val lease = client.currentLease ?: return
    val host = lease.hostId
    val epoch = client.epoch
    fun bound() = connection() === client && client.currentLease?.let {
      it.isActive() && it.windowToken == lease.windowToken && it.appOpenId == lease.appOpenId
    } == true && state.value.let {
      it.activeHostId == host && it.contentWindowOpen && !it.privacyCurtainVisible && it.projectAccess?.deviceId == lease.deviceId
    }
    if (!bound()) return
    state.update { it.copy(configFlight = change) }
    model.viewModelScope.launch {
      var sent = false
      var settled = false
      try {
        val saved = withContext(disk) {
          (retry || vault.savePendingWrite(host, record, lease)) && vault.loadPendingWrites(host, lease).any { it == record }
        }
        if (!saved) throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE)
        if (!bound() || client.epoch !== epoch) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
        val receipt = if (retry) client.configReceipt(change, !abandon && "configCheck" in now.features && now.projectAccess?.writable == true) else null
        if (receipt == "pending") {
          if (bound()) model.postToast(if (now.isZh) "正在保存设置，请稍后再核对。" else "Still saving. Check again in a moment.")
          return@launch
        }
        if (receipt == "failed" && bound()) model.postToast(configRefusal("config-request-failed", now.isZh), true)
        if (!abandon && (receipt == null || receipt == "unknown")) {
          if (!bound() || client.epoch !== epoch || !state.value.offers(change)) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
          sent = true
          client.setSessionConfig(change)
        }
        settled = true
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        val failure = error as? NativeException
        // A transport failure or a refusal to re-authorize an old write cannot settle its original result.
        settled = if (retry) failure?.hostErrorCode == "config-request-failed" else !sent ||
          failure?.httpStatus?.let { NativeHostRefusal.refusedBeforeAccepting(it, failure.hostErrorCode) } == true
        if (bound()) {
          val message = when {
            !settled -> record.description
            failure?.code == NativeFailureCode.STORAGE_UNAVAILABLE -> if (now.isZh) "无法保存原请求，未修改设置。" else "Could not save the request. No setting was changed."
            else -> configRefusal(failure?.hostErrorCode, now.isZh)
          }
          model.postToast(message, true)
        }
      } finally {
        if (settled) withContext(disk) { vault.removePendingWrite(host, change.request) }
        if (bound() && state.value.configFlight === change) {
          state.update {
            it.copy(pendingWrite = if (settled) null else PendingWriteBanner(change.request, record.description, change.session, null, fromConfig = true))
          }
          if (state.value.conversationId == change.session) refresh(change.session)
        }
        state.update { if (it.configFlight === change) it.copy(configFlight = null) else it }
      }
    }
  }
}
