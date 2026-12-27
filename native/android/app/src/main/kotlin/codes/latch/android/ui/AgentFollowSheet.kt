package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.model.FollowEdit
import codes.latch.android.model.FollowOwner
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.SessionSummaryItem
import codes.latch.android.model.followSource
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.SecurityText
import codes.latch.core.SessionFollow

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AgentFollowButton(state: LatchUiState, owner: FollowOwner, model: LatchAppViewModel) {
  val zh = state.isZh
  val colors = LocalLatchColors.current
  val rows = remember(state.sessionFollows, owner) {
    state.sessionFollows.filter { it.agentId == owner.agent }.sortedByDescending { it.notices.isNotEmpty() }
  }
  val unread = rows.sumOf { it.notices.size }
  var open by remember(owner) { mutableStateOf(false) }
  TextButton(onClick = { open = true }) {
    Text((if (zh) "跟进" else "Follows") + if (unread == 0) "" else " · $unread",
      color = if (unread > 0) colors.amber else colors.accentInk, maxLines = 1, overflow = TextOverflow.Ellipsis)
  }
  if (!open) return
  ModalBottomSheet(onDismissRequest = { open = false }, containerColor = colors.raised,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
    FollowSheet(state, owner, rows, { open = false }, { edit ->
      if (model.projects.follow(edit)) open = false
    }) { row, session ->
      model.openFollowedSession(owner, row, session)
      open = false
    }
  }
}

@Composable
private fun FollowSheet(
  state: LatchUiState,
  owner: FollowOwner,
  rows: List<SessionFollow>,
  close: () -> Unit,
  submit: (FollowEdit) -> Unit,
  open: (SessionFollow, String) -> Unit,
) {
  val zh = state.isZh
  val colors = LocalLatchColors.current
  val index = remember(state.sessions) { state.sessions.filter { !it.archived && it.evidenceProject != null }.associateBy { it.id } }
  val cited = remember(state.projectedTurns) { state.projectedTurns.lastOrNull { it.sessionEvidence.isNotEmpty() }?.sessionEvidence.orEmpty() }
  var search by remember { mutableStateOf("") }
  val choices = remember(index, rows, search, cited, state.unavailableProjects) {
    val followed = rows.filterNot { it.finished }.flatMap { it.sessions }.toSet()
    val query = search.trim()
    index.values.filter { it.id !in followed && it.followSource() != null && it.evidenceProject !in state.unavailableProjects &&
      (it.title.contains(query, true) || it.projectName.contains(query, true)) }
      .sortedByDescending { task -> cited.any { it.sessionId == task.id && it.projectId == task.evidenceProject } }
  }
  var draft by remember(owner) { mutableStateOf<FollowEdit?>(null) }
  val edit = draft
  val writable = !state.projectBusy && state.pendingWrite == null
  Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 18.dp)) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Column(Modifier.weight(1f)) {
        Text(when (edit) {
          is FollowEdit.Start -> if (zh) "跟进这条会话" else "Follow this session"
          is FollowEdit.Change -> if (zh) "停止跟进" else "Stop following"
          null -> if (zh) "会话跟进" else "Session follows"
        }, style = MaterialTheme.typography.titleLarge, color = colors.ink, fontWeight = FontWeight.SemiBold)
        Text(state.chatOwner?.name.orEmpty(), style = MaterialTheme.typography.bodySmall, color = colors.muted,
          maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
      TextButton(onClick = { if (edit != null) draft = null else close() }) {
        Text(if (edit != null) (if (zh) "返回" else "Back") else (if (zh) "完成" else "Done"), color = colors.accentInk)
      }
    }
    LazyColumn(Modifier.padding(vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
      if (state.pendingWrite != null) item {
        Text(if (zh) "先回到主聊天核对上次操作。" else "Check the previous request in the main chat first.", color = colors.amber)
      }
      if (edit != null && !edit.valid(state)) item {
        Text(if (zh) "会话或跟进状态已变化，请返回重新选择。" else "The session or follow changed. Go back and select again.", color = colors.amber)
      } else if (edit is FollowEdit.Start) item {
        FollowOptions(edit, index.getValue(edit.source.sessionId), zh, writable, submit)
      } else if (edit is FollowEdit.Change) item {
        FollowSummary(edit.row, index, zh)
        Text(if (zh) "停止后，本机将移除这组提醒，原会话和正在执行的任务不受影响。"
          else "This removes these alerts from this device. Sessions and running tasks will continue.", color = colors.ink2,
          style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(vertical = 14.dp))
        Button(onClick = { submit(edit) }, enabled = writable, modifier = Modifier.fillMaxWidth(),
          colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas)) {
          Text(if (zh) "确认停止跟进" else "Stop following")
        }
      } else if (edit == null) {
        items(rows, key = { it.id }) { row ->
          Column(verticalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(14.dp)).background(colors.sunken).padding(12.dp)) {
            FollowSummary(row, index, zh)
            row.notices.forEach { notice ->
              val source = index[notice.sessionId]?.takeIf { it.evidenceProject == row.projectId }
              if (source != null) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f).clickable(role = Role.Button,
                  onClickLabel = if (zh) "打开会话" else "Open session") { open(row, source.id) }.heightIn(min = 48.dp),
                  verticalArrangement = Arrangement.Center) {
                  val name = if (notice.kind == "attention") (if (zh) "等你处理" else "Needs you") else (if (zh) "新结果" else "New result")
                  Text(name + (if (zh) " · 打开会话" else " · Open session"), color = colors.accentInk, style = MaterialTheme.typography.labelLarge)
                  val info = if (row.sessions.size > 1) SecurityText.escapeSecurityText(source.title) else ""
                  val changed = if (source.runId != notice.runId) (if (zh) "已有更新" else "Later activity") else ""
                  if (info.isNotBlank() || changed.isNotBlank()) Text(listOf(info, changed).filter { it.isNotBlank() }.joinToString(" · "),
                    color = colors.muted, style = MaterialTheme.typography.bodySmall)
                }
                TextButton(enabled = writable, onClick = { submit(FollowEdit.Change(owner, row, notice)) }) {
                  Text(if (zh) "标为已读" else "Mark read", color = colors.ink2)
                }
              }
            }
            if (!row.finished) TextButton(onClick = { draft = FollowEdit.Change(owner, row, null) }, enabled = writable) {
              Text(if (zh) "停止跟进" else "Stop following", color = colors.ink2)
            }
          }
        }
        item {
          Text(if (zh) "选择一条 Code 会话" else "Choose a Code session", color = colors.ink, style = MaterialTheme.typography.titleSmall)
          Text(if (zh) "只提醒这台设备，不会派发任务或转发对话。" else "Alerts stay on this device. No tasks are sent and no chat is forwarded.",
            style = MaterialTheme.typography.bodySmall, color = colors.muted, modifier = Modifier.padding(top = 6.dp))
        }
        if (index.size > 5) item {
          OutlinedTextField(search, { search = it }, singleLine = true, modifier = Modifier.fillMaxWidth(),
            label = { Text(if (zh) "搜索会话或项目" else "Find a session or project") })
        }
        if (choices.isEmpty()) item {
          Text(if (zh) "没有其他可跟进的会话。" else "No other eligible sessions.", color = colors.muted, style = MaterialTheme.typography.bodyMedium)
        }
        items(choices, key = { "session-" + it.id }) { task ->
          FollowTask(task, Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(colors.sunken)
            .clickable(enabled = writable, role = Role.Button) {
              val project = task.evidenceProject ?: return@clickable
              val source = task.followSource() ?: return@clickable
              draft = FollowEdit.Start(owner, project, source, "both", "once")
            }.padding(12.dp), true)
        }
      }
    }
  }
}

@Composable
private fun FollowTask(task: SessionSummaryItem, modifier: Modifier = Modifier, next: Boolean = false) {
  val colors = LocalLatchColors.current
  Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(SecurityText.escapeSecurityText(task.title), color = colors.ink, style = MaterialTheme.typography.titleSmall)
      Text(SecurityText.escapeSecurityText(task.projectName), color = colors.muted, style = MaterialTheme.typography.bodySmall)
    }
    if (next) Text("›", color = colors.accentInk)
  }
}

private fun eventLabels(zh: Boolean) = linkedMapOf("result" to if (zh) "新结果" else "Results",
  "attention" to if (zh) "等我处理" else "Needs me", "both" to if (zh) "两者都要" else "Both")
private fun durationLabels(zh: Boolean) = linkedMapOf("once" to if (zh) "仅下一次" else "Next time",
  "manual" to if (zh) "直到我停止" else "Until stopped")

@Composable
private fun FollowSummary(row: SessionFollow, index: Map<String, SessionSummaryItem>, zh: Boolean) {
  val colors = LocalLatchColors.current
  for (id in row.sessions) index[id]?.takeIf { it.evidenceProject == row.projectId }?.let { FollowTask(it) }
  val duration = if (row.finished) (if (zh) "已结束" else "Ended")
    else durationLabels(zh)[row.duration] ?: (if (zh) "直到待办完成" else "Until the task closes")
  val types = if (row.events == "both") (if (zh) "新结果和等我处理的事项" else "Results and requests for me") else eventLabels(zh).getValue(row.events)
  Text("$types · $duration", color = colors.muted, style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun FollowOptions(edit: FollowEdit.Start, task: SessionSummaryItem, zh: Boolean, writable: Boolean, submit: (FollowEdit) -> Unit) {
  val colors = LocalLatchColors.current
  var event by remember(edit) { mutableStateOf(edit.events) }
  var duration by remember(edit) { mutableStateOf(edit.duration) }
  Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
    FollowTask(task, Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(colors.sunken).padding(12.dp))
    FollowChoice(if (zh) "什么变化需要提醒" else "Notify me about", eventLabels(zh), event) { event = it }
    FollowChoice(if (zh) "提醒多久" else "Duration", durationLabels(zh), duration) { duration = it }
    Text(if (zh) "只在本机提醒你。不会转发会话、唤醒 Agent 或批准操作。"
      else "Only this device receives alerts. No chat is shared, no agent runs, and no action is approved.",
      style = MaterialTheme.typography.bodyMedium, color = colors.ink2)
    Button(modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = writable, onClick = {
      submit(FollowEdit.Start(edit.owner, edit.project, edit.source, event, duration))
    }, colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas)) {
      Text(if (zh) "开启本机提醒" else "Follow on this device")
    }
  }
}

@Composable
private fun FollowChoice(title: String, choices: Map<String, String>, value: String, select: (String) -> Unit) {
  val colors = LocalLatchColors.current
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(title, style = MaterialTheme.typography.labelLarge, color = colors.ink)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      for ((id, label) in choices) {
        val active = value == id
        Row(modifier = Modifier.weight(1f).clip(RoundedCornerShape(12.dp))
          .background(if (active) colors.accentSoft else colors.sunken).semantics { selected = active }
          .clickable(role = Role.RadioButton) { select(id) }.heightIn(min = 48.dp).padding(6.dp),
          horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
          Text((if (active) "✓ " else "") + label, style = MaterialTheme.typography.labelLarge,
            color = if (active) colors.accentInk else colors.ink2)
        }
      }
    }
  }
}
