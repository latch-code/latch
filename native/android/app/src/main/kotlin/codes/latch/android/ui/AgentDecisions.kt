package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.PersonalAgentItem
import codes.latch.android.model.agentConnected
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.PersonalAgentChats

@Composable
internal fun AgentConfirm(zh: Boolean, title: String, explanation: String, action: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
  val colors = LocalLatchColors.current
  AlertDialog(
    onDismissRequest = onDismiss,
    containerColor = colors.raised,
    title = { Text(title, color = colors.ink, style = MaterialTheme.typography.titleMedium) },
    text = { Text(explanation, modifier = Modifier.verticalScroll(rememberScrollState()), color = colors.ink2) },
    dismissButton = { TextButton(onClick = onDismiss) { Text(if (zh) "取消" else "Cancel", color = colors.muted) } },
    confirmButton = { TextButton(onClick = { onDismiss(); onConfirm() }) { Text(action, color = colors.accentInk) } },
  )
}

@Composable
internal fun AgentPendingWrite(state: LatchUiState, retry: () -> Unit, abandon: () -> Unit) {
  val pending = state.pendingWrite?.takeIf { it.fromAgent } ?: return
  val zh = state.isZh
  val colors = LocalLatchColors.current
  val ready = state.agentConnected() && state.agentRequest == null
  var ask by remember(pending.requestId, state.projectAccess) { mutableStateOf(false) }
  Column(Modifier.fillMaxWidth().background(colors.amberSoft).padding(start = 16.dp, top = 10.dp, end = 10.dp)) {
    Text(pending.description, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
      TextButton(onClick = { ask = true }, enabled = ready) { Text(if (zh) "放弃重试" else "Stop retrying") }
      TextButton(onClick = retry, enabled = ready && state.projectAccess?.writable == true) {
        Text(if (zh) "重试原请求" else "Retry original request")
      }
    }
  }
  if (ask && ready) AgentConfirm(zh, if (zh) "已核对原操作？" else "Checked the original request?",
    if (zh) "放弃后将清除本机重试记录。已送达的消息和已生效的操作会保留。" else "This clears the local retry. Delivered messages and applied changes remain.",
    if (zh) "放弃重试" else "Stop retrying", { ask = false }, abandon)
}

@Composable
internal fun AgentChatNotice(state: LatchUiState, agent: PersonalAgentItem, refresh: () -> Unit, modifier: Modifier) {
  val zh = state.isZh
  val colors = LocalLatchColors.current
  val text = when {
    !state.agentConnected() -> if (zh) "重新连接并解锁后即可查看主聊天。" else "Reconnect and unlock to view this chat."
    state.agentRequest != null -> if (zh) "正在核对原操作…" else "Checking the request…"
    agent.phase == PersonalAgentChats.Phase.STARTING -> if (zh) "正在确认首条消息，请稍后刷新。" else "Confirming the first message. Refresh shortly."
    agent.phase == PersonalAgentChats.Phase.UNCONFIRMED -> if (zh) "尚未核对主聊天。刷新后再继续。" else "Chat not yet verified. Refresh to continue."
    !agent.available -> agent.unavailable.ifBlank { if (zh) "当前引擎不可用。" else "This engine is unavailable." }
    state.pendingWrite != null -> if (zh) "请先核对待确认的操作。" else "Check the pending request first."
    state.projectAccess?.writable != true -> if (zh) "此设备只能查看对话。" else "View only on this device."
    else -> if (zh) "请等上一次操作完成。" else "Waiting for the previous action."
  }
  Column(modifier.verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.Center,
    horizontalAlignment = Alignment.CenterHorizontally) {
    Text(text, color = colors.ink2, style = MaterialTheme.typography.bodyMedium)
    if (state.agentConnected() && state.agentRequest == null) TextButton(onClick = refresh) { Text(if (zh) "刷新" else "Refresh") }
  }
}
