package codes.latch.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.automirrored.outlined.ListAlt
import androidx.compose.material.icons.outlined.PendingActions
import androidx.compose.material.icons.outlined.PlayCircleOutline
import androidx.compose.material.icons.outlined.TaskAlt
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import codes.latch.android.model.CodeSubView
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.ProjectAction
import codes.latch.android.model.ProjectAgent
import codes.latch.android.model.ProjectDetail
import codes.latch.android.model.ProjectMessage
import codes.latch.android.model.ProjectFileLocation
import codes.latch.core.ProjectRequests
import codes.latch.android.model.ProjectFiles
import codes.latch.android.model.WorkBoardItem
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.SecurityText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest

private enum class ProjectTab { CHAT, TASKS, FILES }
private data class ProjectCard(val title: String, val group: String, val item: WorkBoardItem? = null,
                               val session: String? = null, val plan: ProjectRequests.Plan? = null)

private fun projectCards(state: LatchUiState, id: String): List<ProjectCard> {
  val sessions = state.sessions.filter { it.workspaceId == id }
  val memberIds = sessions.mapTo(HashSet()) { it.id }
  val groups = state.workItems.filter {
    if (it.sessionIds.isEmpty()) it.projectId == id else it.sessionIds.any(memberIds::contains)
  }
  val grouped = groups.flatMapTo(HashSet()) { it.sessionIds }
  val plans = state.workProposals.mapNotNull { it.review }.filter { it.project == id }
  return plans.map { ProjectCard(it.title, "todo", plan = it) } +
    groups.map { ProjectCard(it.title, it.column, item = it) } + sessions.mapNotNull {
    if (it.archived || it.id in grouped || it.boardGroup == null) return@mapNotNull null
    val group = when (it.boardGroup) {
      "attention" -> "waiting"
      "deliver" -> "ready"
      else -> it.boardGroup
    }
    ProjectCard(it.title, group, session = it.id)
  }
}

@Composable
fun ProjectWorkspaceScreen(state: LatchUiState, model: LatchAppViewModel, modifier: Modifier = Modifier) {
  val id = state.projectId ?: return
  val access = state.projectAccess ?: return
  if (!state.contentWindowOpen || state.privacyCurtainVisible || state.activeHostId != access.hostId) return
  val zh = state.isZh
  val c = LocalLatchColors.current
  val name = state.availableProjects.firstOrNull { it.first == id }?.second ?: return
  val summary = state.projectLeads[id]
  val detail = state.projectDetail?.takeIf { it.matches(id, summary) }
  val lead = detail?.lead ?: summary
  val rooms = remember(id, state.projectRooms) { state.projectRooms.filter { it.projectId == id } }
  var discussions by remember(id, access) { mutableStateOf(false) }
  val cards = remember(id, state.sessions, state.workItems, state.workProposals) { projectCards(state, id) }
  val waiting = cards.count { it.group == "waiting" }
  val links = remember(id, cards, state.sessions) {
    val members = state.sessions.filter { it.workspaceId == id }.associateBy { it.id }
    buildMap {
      for (card in cards) {
        card.session?.let { put(it, card) }
        card.item?.let { item ->
          put(item.id, card)
          for (key in item.sessionIds) members[key]?.let { put(key, ProjectCard(it.title, item.column, session = key)) }
        }
      }
    }
  }
  val writable = access.writable && !state.projectBusy && state.pendingWrite == null
  val available = id !in state.unavailableProjects
  val canStart = available && writable
  val direct = state.projectStartDrafts[id].orEmpty()
  val tabs = if (access.files) ProjectTab.entries else listOf(ProjectTab.CHAT, ProjectTab.TASKS)
  var tab by remember(id, access) { mutableStateOf(ProjectTab.CHAT) }
  val taskList = remember(id, access) { LazyListState() }
  val reader = remember(id, access, lead?.milestone) { ProjectReader() }
  val kept = rememberSaveableStateHolder()
  var settings by remember(id, access) { mutableStateOf(false) }
  var reading by remember(id, access, detail?.lead?.revision) { mutableStateOf<ProjectRequests.Page?>(null) }
  var start by remember(id, access) { mutableStateOf(false) }
  var seed by remember(id, access) { mutableStateOf<WorkBoardItem?>(null) }
  var inspect by remember(id, access) { mutableStateOf<String?>(null) }
  var error by remember(id, access) { mutableStateOf<String?>(null) }
  var abandon by remember(id, access) { mutableStateOf(false) }
  var attempt by remember(id, access) { mutableStateOf(0) }
  val close = { model.projects.select(null) }
  val openCard: (ProjectCard) -> Unit = { row ->
    if (row.plan != null) model.projects.review(row.plan)
    else if (row.item != null) inspect = row.item.id else model.openSession(row.session)
  }
  BackHandler { if (tab != ProjectTab.CHAT) tab = ProjectTab.CHAT else close() }
  val proposal = state.workProposals.firstOrNull { it.id == state.projectReviewId && it.review?.project == id }?.review
  if (proposal != null) {
    LaunchedEffect(proposal.id) { tab = ProjectTab.TASKS }
    ProjectPlanReview(model, proposal, writable, zh)
  }
  val stamp = if (summary?.status == "running") summary.copy(updatedAt = null) else summary
  LaunchedEffect(id, access, stamp, state.projectPulse, state.connectionState, attempt) {
    if (!access.readable) return@LaunchedEffect
    error = null
    try {
      model.projects.observe(id)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (cause: Exception) {
      error = if ((cause as? NativeException)?.code == NativeFailureCode.FORBIDDEN) {
        if (zh) "本期统筹需要全部数据权限。" else "This conversation requires full data access."
      } else if (zh) "未能读取项目，请重新连接后重试。" else "Unable to read project. Reconnect and retry."
    }
  }
  Column(modifier.fillMaxSize().background(c.canvas).imePadding().testTag("project_workspace")) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      IconButton(onClick = close) {
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, if (zh) "返回项目列表" else "Back to projects", tint = c.ink)
      }
      Text(SecurityText.escapeSecurityText(name), style = MaterialTheme.typography.titleMedium, color = c.ink,
        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
      if (rooms.isNotEmpty() && access.full) IconButton(onClick = {
        if (rooms.size == 1) model.projects.openRoom(rooms.single()) else discussions = true
      }) { Icon(Icons.Outlined.Forum, if (zh) "项目讨论室" else "Project discussions", tint = c.ink) }
      if (detail != null) IconButton(onClick = { settings = true }) {
        Icon(Icons.Outlined.Tune, if (zh) "统筹设置" else "Coordinator settings", tint = c.ink)
      }
      if (access.writable) IconButton(onClick = { start = true }, enabled = canStart) {
        Icon(Icons.Outlined.Add, if (zh) "新建项目会话" else "New project session", tint = if (canStart) c.ink else c.muted)
      }
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp).clip(RoundedCornerShape(15.dp))
      .background(c.sunken).padding(3.dp)) {
      for (entry in tabs) {
        val selected = entry == tab
        val label = when (entry) {
          ProjectTab.CHAT -> if (lead?.agentId == null) (if (zh) "开始" else "Start") else (if (zh) "统筹对话" else "Chat")
          ProjectTab.TASKS -> (if (zh) "任务 " else "Tasks ") + cards.size
          ProjectTab.FILES -> if (zh) "文件" else "Files"
        }
        Box(Modifier.weight(1f).clip(RoundedCornerShape(12.dp)).background(if (selected) c.raised else c.sunken)
          .selectable(selected = selected, role = Role.Tab, onClick = { tab = entry }).semantics {
            if (entry == ProjectTab.TASKS) {
              stateDescription = if (zh) "共 ${cards.size} 项任务，${waiting} 项等你处理" else "${cards.size} tasks, ${waiting} need attention"
            }
          }.heightIn(min = 44.dp).testTag("project_tab_" + entry.name.lowercase()),
          contentAlignment = Alignment.Center) {
          Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label, color = if (selected) c.ink else c.muted,
              style = MaterialTheme.typography.labelLarge, fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal)
            if (entry == ProjectTab.TASKS && waiting > 0) Box(Modifier.size(6.dp).background(c.amber, RoundedCornerShape(50)))
          }
        }
      }
    }
    if (state.pendingWrite != null) {
      Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(state.pendingWrite.description, color = c.amber, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
        TextButton(onClick = model::retryPendingWrite, enabled = !state.projectBusy) { Text(if (zh) "原号重试" else "Retry") }
        TextButton(onClick = { abandon = true }, enabled = !state.projectBusy) { Text(if (zh) "放弃" else "Dismiss") }
      }
    }
    when (tab) {
      ProjectTab.CHAT -> {
        if (access.readable && detail == null && error == null && summary != null) {
          Text(if (zh) "正在读取项目…" else "Loading project…", color = c.muted, modifier = Modifier.padding(20.dp))
        } else if (error != null || detail == null || lead?.agentId == null) {
          Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
              Icon(Icons.Outlined.FolderOpen, null, tint = c.ink)
              Text(if (zh) "新建项目会话" else "New project session", style = MaterialTheme.typography.titleLarge, color = c.ink)
            }
            if (error != null) {
              Text(error.orEmpty(), color = c.amber)
              TextButton(onClick = { attempt++ }) { Text(if (zh) "重新读取" else "Retry") }
            }
            if (available && access.writable) {
              OutlinedTextField(value = direct, onValueChange = { model.projects.startDraft(id, it) }, enabled = canStart,
                placeholder = { Text(if (zh) "在这个项目里要做什么？" else "What would you like to do here?") },
                minLines = 3, maxLines = 6, shape = RoundedCornerShape(18.dp),
                modifier = Modifier.fillMaxWidth().testTag("project_direct_prompt"))
              Row(verticalAlignment = Alignment.CenterVertically) {
                Text(if (zh) "下一步确认会话设置" else "Review settings next", color = c.muted,
                  style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                Button(onClick = { start = true }, enabled = canStart) { Text(if (zh) "继续" else "Continue") }
              }
            } else Text(if (!available) (if (zh) "项目目录暂不可用。" else "Project folder unavailable.")
                else if (zh) "这台设备没有发起会话的权限。" else "This device cannot start a session.", color = c.muted)
            HorizontalDivider(color = c.line)
            if (detail != null && access.full) {
              Row(Modifier.fillMaxWidth().clickable(enabled = canStart, role = Role.Button) { settings = true }.heightIn(min = 52.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                  Text(if (zh) "指定统筹 Agent" else "Choose a coordinator", style = MaterialTheme.typography.titleMedium, color = c.ink)
                  Text(if (zh) "可选。跟进目标、任务和项目记忆。" else "Optional. Track goals, tasks and project notes.",
                    color = c.muted, style = MaterialTheme.typography.bodySmall)
                }
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = c.muted)
              }
            }
            if (cards.isNotEmpty()) TextButton(onClick = { tab = ProjectTab.TASKS }) {
              Text(if (zh) "查看 ${cards.size} 项任务" else "View ${cards.size} tasks")
            }
          }
        } else kept.SaveableStateProvider("$id:${lead.milestone}") {
          ProjectDiscussion(state, model, detail, waiting, reader, links, openCard,
            history = { reading = it }, showTasks = { tab = ProjectTab.TASKS })
        }
      }
      ProjectTab.TASKS -> LazyColumn(Modifier.fillMaxSize(), state = taskList, contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((group, title) in listOf("waiting" to (if (zh) "等你处理" else "Needs you"), "running" to (if (zh) "进行中" else "Running"),
          "ready" to (if (zh) "可交付" else "Ready"), "todo" to (if (zh) "未开始" else "To do"), "done" to (if (zh) "已结束" else "Done"))) {
          val rows = cards.filter { it.group == group }
          if (rows.isNotEmpty()) {
            item { Text(title + " · " + rows.size, style = MaterialTheme.typography.labelLarge, color = if (group == "waiting") c.amber else c.muted,
              modifier = Modifier.padding(vertical = 8.dp)) }
            items(rows, key = { it.plan?.id ?: it.item?.id ?: it.session!! }) { row ->
              Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(c.sunken)
                .clickable(role = Role.Button) { openCard(row) }.heightIn(min = 56.dp).padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                val icon = when (group) {
                  "waiting" -> Icons.Outlined.PendingActions
                  "running" -> Icons.Outlined.PlayCircleOutline
                  "ready" -> Icons.Outlined.TaskAlt
                  "todo" -> Icons.AutoMirrored.Outlined.ListAlt
                  else -> Icons.Outlined.CheckCircle
                }
                Icon(icon, null, tint = if (group == "waiting") c.amber else c.muted, modifier = Modifier.size(20.dp))
                Text(SecurityText.escapeSecurityText(row.title), modifier = Modifier.weight(1f).padding(horizontal = 12.dp),
                  color = c.ink, maxLines = 3, overflow = TextOverflow.Ellipsis)
                if (row.plan != null) Text(if (zh) "提议" else "Proposal", color = c.muted, style = MaterialTheme.typography.labelMedium)
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = c.muted)
              }
            }
          }
        }
        if (cards.isEmpty()) item { Text(if (zh) "这个项目还没有任务。" else "No tasks here yet.", color = c.muted) }
        item {
          TextButton(onClick = { close(); model.selectCodeSubView(CodeSubView.BOARD) }) { Text(if (zh) "全局看板" else "All projects") }
        }
      }
      ProjectTab.FILES -> if (access.files) ProjectFilesPage(id, model, zh, lead?.harnessId ?: access.harness)
    }
  }
  if (discussions && rooms.isNotEmpty() && access.full) ProjectRoomList(state, rooms, onDismiss = { discussions = false }) { room ->
    discussions = false
    model.projects.openRoom(room)
  }
  if (state.projectRoomId != null && access.full) {
    rooms.firstOrNull { it.id == state.projectRoomId }?.let { room -> ProjectRoomSheet(state, model, room) }
  }
  if (start) {
    NewSessionBottomSheet(state, seed, initialProjectId = id, initialPrompt = direct,
      readDraftCommands = model::readDraftCommands,
      onPrompt = if (seed != null) null else ({ text: String -> model.projects.startDraft(id, text) }),
      onDismiss = { start = false; seed = null },
      onCreate = { prompt, harness, workspace, tree, item ->
        if (workspace == id && canStart) {
          model.projects.start(id, prompt, harness, tree, item)
          start = false
          seed = null
        }
      })
  }
  val item = state.workItems.firstOrNull { it.id == inspect }
  if (item != null && cards.any { it.item?.id == item.id }) {
    WorkItemDetailBottomSheet(item, zh, onSave = { title, prompt, note ->
      if (writable) model.updateWorkItemDetails(item, title, prompt, note)
      inspect = null
    }, onStartSession = { inspect = null; seed = item; start = true }, onOpenSession = { inspect = null; model.openSession(it) },
      onToggleDone = { if (writable) model.toggleWorkItemClosed(item); inspect = null }, onDismiss = { inspect = null })
  }
  reading?.let { page -> if (detail != null) ProjectHistory(state, model, page) { reading = null } }
  if (settings && detail != null) ProjectSettings(state, model, detail, writable, onDismiss = { settings = false },
    history = { settings = false; reading = it }) {
    model.projects.submit(id, detail.lead.revision, it)
    settings = false
  }
  if (abandon) AlertDialog(
    onDismissRequest = { abandon = false },
    title = { Text(if (zh) "放弃重试？" else "Stop retrying?") },
    text = { Text(if (zh) "电脑上已经接受的操作仍然有效。" else "This does not undo work already accepted by the computer.") },
    confirmButton = { TextButton(onClick = { model.abandonPendingWrite(); abandon = false }) { Text(if (zh) "放弃重试" else "Stop retrying") } },
    dismissButton = { TextButton(onClick = { abandon = false }) { Text(if (zh) "取消" else "Cancel") } },
  )
}

@Composable
private fun ProjectSpoken(message: ProjectMessage, zh: Boolean) {
  val c = LocalLatchColors.current
  Box(Modifier.fillMaxWidth(), contentAlignment = if (message.mine) Alignment.CenterEnd else Alignment.CenterStart) {
    Column(if (message.mine) Modifier.padding(start = 40.dp).clip(RoundedCornerShape(16.dp)).background(c.sunken).padding(14.dp) else Modifier) {
      if (message.outside) Text(if (zh) "交回的外部资料" else "Returned external material", color = c.muted,
        style = MaterialTheme.typography.labelMedium)
      if (message.cut) Text(if (zh) "较长的消息仅显示末尾" else "Showing the end of a long message", color = c.muted)
      val blocks = remember(message) { message.blocks() }
      if (blocks.isNotEmpty()) RichMarkdownBlocksView(blocks, isZh = zh)
      else Text(message.text.takeLast(ProjectMessage.SHOWN).dropWhile { it.isLowSurrogate() }, color = c.ink, style = MaterialTheme.typography.bodyLarge)
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectHistory(
  state: LatchUiState, model: LatchAppViewModel, origin: ProjectRequests.Page, dismiss: () -> Unit,
) {
  val c = LocalLatchColors.current
  val zh = state.isZh
  var trail by remember(origin) { mutableStateOf(listOf(origin)) }
  var attempt by remember(origin) { mutableStateOf(0) }
  val cursor = trail.last()
  var page by remember(cursor) { mutableStateOf<ProjectDetail?>(null) }
  var failed by remember(cursor) { mutableStateOf(false) }
  val list = remember(cursor) { LazyListState() }
  LaunchedEffect(cursor, attempt, state.connectionState) {
    page = null
    failed = false
    try {
      page = model.projects.history(cursor)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      failed = true
    }
  }
  ModalBottomSheet(onDismissRequest = dismiss, containerColor = c.raised,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp), verticalAlignment = Alignment.CenterVertically) {
      Text(if (zh) "第 " + cursor.milestone + " 期 · 只读" else "Milestone " + cursor.milestone + " · Read only",
        color = c.ink, modifier = Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
      TextButton(onClick = dismiss) { Text(if (zh) "回到项目" else "Back to project") }
    }
    val visible = page
    LazyColumn(Modifier.fillMaxWidth().fillMaxHeight(.80f), state = list, contentPadding = PaddingValues(16.dp),
      verticalArrangement = Arrangement.spacedBy(16.dp)) {
      if (failed) {
        item {
          Text(if (zh) "读取失败。请重试或返回查看最新状态。" else "Could not load this page. Retry or check the project.", color = c.red)
          TextButton(onClick = { attempt++ }) { Text(if (zh) "重试" else "Retry") }
        }
      } else if (visible == null) {
        item { Text(if (zh) "正在读取对话…" else "Loading conversation…", color = c.muted) }
      } else {
        val older = visible.older
        if (older != null && older != cursor) item {
          TextButton(onClick = { trail = trail + older }) { Text(if (zh) "查看更早的消息" else "View earlier messages") }
        }
        if (visible.messages.isEmpty()) item { Text(if (zh) "本期没有消息。" else "No messages in this milestone.", color = c.muted) }
        items(visible.messages, key = { it.id }) { message -> ProjectSpoken(message, zh) }
      }
      if (trail.size > 1) item {
        TextButton(onClick = { trail = trail.dropLast(1) }) { Text(if (zh) "查看较新的消息" else "View newer messages") }
      }
    }
  }
}

private fun projectLocation(state: LatchUiState, id: String): String {
  val project = state.availableProjects.firstOrNull { it.first == id }?.second
  val host = state.pairedDevices.firstOrNull { it.hostId == state.activeHostId }?.hostName
  return listOfNotNull(host, project).joinToString(" · ") { SecurityText.escapeSecurityText(it) }
}

@Composable
private fun ProjectStartCheck(state: LatchUiState, detail: ProjectDetail, submit: () -> Unit) {
  val c = LocalLatchColors.current
  val zh = state.isZh
  val lead = detail.lead
  var reviewing by remember(lead.id, lead.revision, state.projectAccess) { mutableStateOf(false) }
  OutlinedButton(onClick = { reviewing = true }, modifier = Modifier.padding(top = 8.dp)) {
    Text(if (zh) "核对首条消息" else "Review first message", color = c.ink)
  }
  if (!reviewing) return
  val consequence = if (zh) "已接收就恢复原对话，查不清时保持原状。只有确认未启动时才会放弃原消息，保留项目目标和记忆。"
    else "Restore a confirmed conversation. Leave inconclusive records untouched. Discard only an unstarted message, keeping the goal and memories."
  val warning = if (!state.projectDrafts[lead.id].isNullOrEmpty()) {
    if (zh) "换期后会清除未发送的统筹草稿。" else "A new milestone clears the unsent coordinator draft."
  } else null
  AlertDialog(
    onDismissRequest = { reviewing = false }, containerColor = c.raised, tonalElevation = 0.dp,
    title = { Text(if (zh) "若尚未启动，放弃原消息并开启新一期？" else "Discard the message and start a new milestone if it never started?", color = c.ink) },
    text = { Text(listOfNotNull(projectLocation(state, lead.id), consequence, warning).joinToString("\n\n"), color = c.ink2) },
    confirmButton = { TextButton(onClick = { reviewing = false; submit() }) { Text(if (zh) "核对并处理" else "Check and resolve", color = c.accentInk) } },
    dismissButton = { TextButton(onClick = { reviewing = false }) { Text(if (zh) "取消" else "Cancel", color = c.ink2) } },
  )
}

/** Kept with the project, not the visible tab. Whoever is at the end stays there as replies grow. What the reader scrolls to or opens stays put. */
private class ProjectReader {
  val list = LazyListState()
  var away by mutableStateOf(false)
    private set
  private var last = 0
  private var space: Constraints? = null

  /** Has to come before the list lays out what is new. Only until then does it know whether the reader was at the end. */
  fun keep(last: Int) {
    this.last = last
    if (!list.canScrollForward) latest()
  }

  fun latest() = list.requestScrollToItem(last)

  /** The keyboard and the rows below the list take space from it. */
  fun window() = Modifier.layout { measurable, constraints ->
    if (constraints != space) Snapshot.withoutReadObservation { if (!list.canScrollForward) latest() }
    space = constraints
    val placeable = measurable.measure(constraints)
    layout(placeable.width, placeable.height) { placeable.place(0, 0) }
  }

  /** Away only once it lasts. Closing something scrolls before it shrinks, and the notice of a card first has to come into sight. */
  suspend fun watch() = snapshotFlow { list.canScrollForward }.collectLatest { more ->
    if (more) delay(400)
    away = more
  }
}

@Composable
private fun ProjectDiscussion(
  state: LatchUiState, model: LatchAppViewModel, detail: ProjectDetail, waiting: Int, reader: ProjectReader,
  links: Map<String, ProjectCard>, openCard: (ProjectCard) -> Unit,
  history: (ProjectRequests.Page) -> Unit, showTasks: () -> Unit,
) {
  val c = LocalLatchColors.current
  val zh = state.isZh
  val lead = detail.lead
  val id = lead.id
  val access = state.projectAccess ?: return
  val text = state.projectDrafts[id].orEmpty()
  val writable = access.writable && !state.projectBusy && state.pendingWrite == null && !lead.startPending && id !in state.unavailableProjects
  val asyncDraft = rememberAsyncQuestionDraft(state, lead.sessionId, detail.questions)
  val rows = detail.messages
  // Counts every row there can be. Past the last one the list takes the last one.
  SideEffect { reader.keep(rows.size + detail.approvals.size + detail.questions.size + 2) }
  LaunchedEffect(reader) { reader.watch() }
  Column(Modifier.fillMaxSize()) {
    LazyColumn(Modifier.weight(1f).fillMaxWidth().then(reader.window()).testTag("project_feed"), state = reader.list,
      contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
      item {
        Text(lead.name.orEmpty() + "  ·  " + (if (zh) "第 " + lead.milestone + " 期" else "Milestone " + lead.milestone),
          color = c.ink, style = MaterialTheme.typography.titleMedium)
        if (detail.goal.isNotEmpty()) Text(detail.goal, color = c.ink2, modifier = Modifier.padding(top = 8.dp))
        if (lead.startPending) {
          Text(if (zh) "首条消息还没确认，请在原设备重试。无法重试时，可在有全部数据和运行权限的设备上核对。"
            else "Retry the unconfirmed first message on the original device. If you cannot, review it on a device with full data and run access.",
            color = c.amber, modifier = Modifier.padding(top = 12.dp))
          if (access.full && access.writable && state.pendingWrite == null && !state.projectBusy) {
            ProjectStartCheck(state, detail) { model.projects.submit(id, lead.revision, ProjectAction.AbandonStart) }
          }
        } else if (rows.isEmpty()) Text(if (zh) "当前有什么目标或需要你决定的事？" else "What would you like to get done?",
          color = c.muted, modifier = Modifier.padding(top = 12.dp))
        detail.older?.let { cursor ->
          TextButton(onClick = { history(cursor) }) { Text(if (zh) "查看更早的消息" else "View earlier messages") }
        }
      }
      items(rows, key = { it.id }) { message ->
        val linked = remember(message, links) {
          if (message.mine) ProjectRequests.References(message.text, emptyList())
          else ProjectRequests.references(message.text, message.outside, message.returnedSessionId, links.keys)
        }
        Column {
          ProjectSpoken(message.copy(text = linked.text), zh)
          for ((index, key) in linked.ids.withIndex()) {
            val card = links[key] ?: continue
            val prefix = if (message.outside) "" else "#${index + 1}  "
            TextButton(onClick = { openCard(card) }, modifier = Modifier.heightIn(min = 48.dp)) {
              Text(prefix + SecurityText.escapeSecurityText(card.title), maxLines = 2, overflow = TextOverflow.Ellipsis,
                color = c.ink, modifier = Modifier.weight(1f, fill = false))
              Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, if (zh) "查看任务" else "Open task", tint = c.muted)
            }
          }
        }
      }
      when (lead.status) {
        "running" -> item { Text(if (zh) "统筹正在处理…" else "Working…", color = c.muted) }
        "cancelled" -> item { Text(if (zh) "这一轮已停止。" else "This run stopped.", color = c.muted) }
        "failed" -> item { Text(if (zh) "这一轮执行失败。请检查模型或运行状态后重试。" else "This run failed. Check the model or runtime before retrying.", color = c.red) }
        "interrupted" -> item { Text(if (zh) "这一轮意外中断。请核对已有结果，再决定是否继续。" else "This run was interrupted. Review its results before continuing.", color = c.amber) }
      }
      val session = lead.sessionId
      if (session != null) {
        items(detail.approvals, key = { it.id }) { approval ->
          val mayApprove = if (approval.advisory) access.writable else if (approval.riskLevel == "R2") access.elevated else access.approve
          ApprovalSecurityDrawer(approval, zh, allow = mayApprove, canNote = access.writable, ready = !state.projectBusy && state.pendingWrite == null) { decision, option, note ->
            model.projects.decide(id, approval, decision, option, note)
          }
          if (!mayApprove) Text(if (zh) "请在有审批权限的设备上允许此操作。" else "Allow on a device with approval access.", color = c.amber)
        }
        items(detail.questions, key = { it.id }) { question ->
          if (question.isDispatchReview && writable && state.sendingAnswerId == null) {
            AgentDispatchSecurityDrawer(question, state.availableHarnesses, zh) { confirm, peers, tasks, harness, tree ->
              model.submitDispatchReview(session, question.id, confirm, peers, tasks, harness, tree)
            }
          } else if (!question.isDispatchReview) {
            Box(Modifier.heightIn(max = 400.dp)) {
              QuestionSecurityDrawer(question, zh, writable && state.sendingAnswerId == null, asyncDraft) { choices, other, decline ->
                model.submitQuestionAnswers(session, question, choices, other, decline)
              }
            }
          } else Text(if (zh) "分工等待确认" else "Dispatch needs review", color = c.amber)
        }
      }
      // A last message can be taller than the viewport. Target its end even when only its text changes.
      item { Box(Modifier.size(1.dp)) }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp)) {
      if (waiting > 0 || reader.away) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        if (waiting > 0) TextButton(onClick = showTasks) {
          Text(if (zh) "$waiting 项等你处理" else if (waiting == 1) "1 needs you" else "$waiting need you", color = c.amber)
        }
        if (reader.away) TextButton(onClick = reader::latest, modifier = Modifier.testTag("project_latest")) {
          Text(if (zh) "回到最新" else "Latest", color = c.ink)
        }
      }
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
          text, onValueChange = { model.projects.draft(id, it) }, modifier = Modifier.weight(1f).testTag("project_prompt"),
          enabled = writable, maxLines = 5, shape = RoundedCornerShape(18.dp),
          placeholder = {
            Text(if (access.writable) { if (zh) "发给项目统筹" else "Message coordinator" }
              else if (zh) "这台设备没有发送消息的权限" else "This device cannot send messages")
          },
        )
        val stop = lead.stopTarget
        if (stop != null) {
          val pending = stop.pending(state.pendingControls)
          val stopping = pending != null && pending.requestId in state.stopsInFlight
          OutlinedButton(onClick = { model.projects.stop(lead) }, enabled = !stopping, modifier = Modifier.testTag("project_stop")) {
            Text(when {
              stopping -> if (zh) "正在停止" else "Stopping…"
              pending != null -> if (zh) "核对停止结果" else "Check stop"
              else -> if (zh) "停止" else "Stop"
            })
          }
        } else {
          Button(onClick = {
            reader.latest()
            model.projects.submit(id, lead.revision, ProjectAction.Message(text))
          },
            enabled = writable && !lead.running && !lead.unavailable && text.isNotBlank() && text.length <= 16_000,
            colors = ButtonDefaults.buttonColors(containerColor = c.ink, contentColor = c.canvas)) {
            Text(if (zh) "发送" else "Send")
          }
        }
      }
      val dispatchNotice = when (lead.dispatchMode) {
        "smart" -> if (zh) "熟悉的任务可直接派发" else "Familiar tasks may start without review"
        "defaults" -> if (zh) "按默认设置直接派发" else "Tasks may start with default settings"
        else -> null
      }
      if (id in state.unavailableProjects) {
        Text(if (zh) "项目目录暂不可用，请在电脑上检查文件夹。" else "Project folder unavailable. Check the folder on the computer.",
          color = c.amber, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(top = 6.dp))
      } else if (lead.canDispatch && !lead.unavailable && dispatchNotice != null) {
        Text(dispatchNotice, color = c.amber, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(top = 6.dp))
      }
      Text(when {
        lead.unavailable -> if (zh) "统筹暂不可用，请检查角色。" else "Coordinator unavailable. Check the selected agent."
        lead.personal -> if (zh) "个人记忆 · 仅全部数据设备可见" else "Personal memory · Full access only"
        lead.sharedRole == "changed" -> if (zh) "角色有更新，核对前仅使用项目记忆" else "Role changed · Project memory only until reviewed"
        lead.sharedRole == "current" -> if (zh) "项目记忆和角色指令 · 有文件权限的设备可见" else "Project and role · Files access required"
        else -> if (zh) "项目记忆 · 有文件权限的设备可见" else "Project memory · Files access required"
      }, color = if (lead.personal || lead.sharedRole == "changed") c.amber else c.muted,
        style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(top = 6.dp))
    }
  }
}

@Composable
private fun ProjectFilesPage(id: String, model: LatchAppViewModel, zh: Boolean, harness: String) {
  val colors = LocalLatchColors.current
  var where by remember(id, harness) { mutableStateOf(ProjectFileLocation()) }
  var page by remember(id, harness, where) { mutableStateOf<ProjectFiles?>(null) }
  var error by remember(id, harness, where) { mutableStateOf(false) }
  var attempt by remember { mutableStateOf(0) }
  val back = { where = where.parent() }
  BackHandler(enabled = where.rootId != null, onBack = back)
  LaunchedEffect(id, harness, where, attempt) {
    error = false
    try { page = model.projects.files(id, where) }
    catch (cancelled: CancellationException) { throw cancelled }
    catch (_: Exception) { error = true }
  }
  Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
    if (where.rootId != null) IconButton(onClick = back) {
      Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, if (zh) "上一级" else "Parent", tint = colors.ink)
    }
    val title = where.name ?: where.dir.ifEmpty { if (zh) "项目文件" else "Project files" }
    Text(SecurityText.escapeSecurityText(title), color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
    TextButton(onClick = { attempt++ }) { Text(if (zh) "刷新" else "Refresh") }
  }
  val loaded = page
  if (error) Text(if (zh) "无法读取。仅预览不超过 1 MiB 的 UTF-8 文本。" else "Unable to read. Previews support UTF-8 files up to 1 MiB.",
    color = colors.muted, modifier = Modifier.padding(18.dp))
  else if (loaded == null) Text(if (zh) "正在读取…" else "Loading…", color = colors.muted, modifier = Modifier.padding(18.dp))
  else if (loaded.preview != null) {
    val lines = remember(loaded) { loaded.preview.lineSequence().flatMap { line ->
      if (line.length < 8_192) sequenceOf(line) else line.chunked(8_192).asSequence()
    }.toList() }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp)) {
      items(lines.size) { n -> Text(lines[n], color = colors.ink, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall) }
    }
  } else LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(14.dp)) {
    items(loaded.entries) { (name, target) ->
      Row(Modifier.fillMaxWidth().clickable { where = target }.heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(name, color = colors.ink, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (target.name == null) Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = colors.muted)
      }
      HorizontalDivider(color = colors.line)
    }
    if (loaded.entries.isEmpty()) item { Text(if (zh) "空文件夹" else "Empty folder", color = colors.muted) }
    if (loaded.truncated) item { Text(if (zh) "仅显示部分文件" else "Some entries omitted", color = colors.muted) }
  }
}

@Composable
private fun ProjectRoleReview(
  model: LatchAppViewModel, id: String, choice: ProjectAgent, shared: String?, edit: Boolean, zh: Boolean,
  release: Boolean?, setRelease: (Boolean?) -> Unit,
) {
  val c = LocalLatchColors.current
  var review by remember(id, choice) { mutableStateOf(false) }
  var role by remember(id, choice) { mutableStateOf<String?>(null) }
  var failed by remember(id, choice) { mutableStateOf(false) }
  var retry by remember(id, choice) { mutableStateOf(0) }
  val checked = release ?: (shared == "current")
  val status = when {
    release == true -> if (zh) "保存后共享" else "Shared on save"
    release == false -> if (zh) "保存后停止" else "Withdraw on save"
    shared == "changed" -> if (zh) "已更新，请核对" else "Changes to review"
    shared == "current" -> if (zh) "本期已共享" else "Shared"
    else -> if (zh) "未共享" else "Not shared"
  }
  Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).clickable(enabled = edit) { review = !review }
    .heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(if (zh) "角色指令与技能" else "Role and skills", color = c.ink, modifier = Modifier.weight(1f))
    Text(status, color = if (shared == "changed") c.amber else c.muted, style = MaterialTheme.typography.bodySmall)
    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.rotate(if (review) 90f else 0f), tint = c.muted)
  }
  if (!review) return
  LaunchedEffect(id, choice, retry) {
    failed = false
    try {
      role = model.projects.role(id, choice)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      failed = true
    }
  }
  val content = role
  when {
    failed -> TextButton(onClick = { retry++ }) { Text(if (zh) "暂时无法核对，点此重试" else "Review unavailable. Retry") }
    content == null -> Text(if (zh) "正在读取…" else "Loading…", color = c.muted)
    else -> {
      if (content.isEmpty()) Text(if (zh) "没有附加指令或技能。" else "No additional instructions or skills.", color = c.muted)
      else {
        Text(SecurityText.escapeSecurityText(content), color = c.ink, modifier = Modifier.fillMaxWidth()
          .background(c.sunken, RoundedCornerShape(10.dp)).padding(12.dp))
        Text(if (zh) "统筹可在回复和派发时引用以上内容。更新后需要重新核对。" else
          "The coordinator can use this material in replies and assignments. Changes require a new review.",
          color = c.muted, style = MaterialTheme.typography.bodySmall)
      }
      if (content.isNotEmpty() || checked) Row(verticalAlignment = Alignment.CenterVertically) {
        Text(if (zh) "允许本项目使用以上内容" else "Share with this project", color = c.ink, modifier = Modifier.weight(1f))
        Switch(checked = checked, enabled = edit && (checked || content.isNotEmpty()), onCheckedChange = {
          setRelease(if (it == (shared == "current")) null else it)
        })
      }
    }
  }
}

@Composable
private fun ProjectDispatchRule(mode: String, zh: Boolean) {
  val c = LocalLatchColors.current
  val words = when (mode) {
    "smart" -> if (zh) "确认过一次后，同项目、同配置的其他任务也可能直接派发。提交、推送和合并仍由你操作。"
      else "After one review, other tasks with the same project and settings may start directly. You still commit, push and merge."
    "defaults" -> if (zh) "使用默认设置时可直接派发。团队分工和放宽编辑权限仍会先问你。提交、推送和合并仍由你操作。"
      else "Work can start with default settings. Teams and broader edit permissions still need review. You still commit, push and merge."
    else -> if (zh) "每次派发和追问前，都要等你确认任务卡。" else "Every task and follow-up waits for you to confirm the task card."
  }
  Text(words, style = MaterialTheme.typography.bodySmall, color = if (mode == "always") c.muted else c.amber)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectSettings(
  state: LatchUiState, model: LatchAppViewModel, detail: ProjectDetail, writable: Boolean, onDismiss: () -> Unit, history: (ProjectRequests.Page) -> Unit, save: (ProjectAction) -> Unit,
) {
  val c = LocalLatchColors.current
  val zh = state.isZh
  val lead = detail.lead
  val full = state.projectAccess?.full == true
  val location = projectLocation(state, lead.id)
  val revision = remember(lead.id) { lead.revision }
  val current = writable && revision == lead.revision
  val edit = current && !lead.startPending
  var agent by remember { mutableStateOf(lead.agentId) }
  var personal by remember { mutableStateOf(lead.personal) }
  var mode by remember { mutableStateOf(lead.dispatchMode) }
  val selected = state.projectAgents.firstOrNull { it.id == agent }
  var release by remember(selected, personal) { mutableStateOf<Boolean?>(null) }
  var goal by remember { mutableStateOf(detail.goal) }
  var note by remember { mutableStateOf("") }
  var ask by remember(selected, personal) { mutableStateOf<Pair<ProjectAction, String>?>(null) }
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = c.raised, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(horizontal = 20.dp, vertical = 10.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)) {
      Text(if (zh) "项目统筹与记忆" else "Coordinator and memory", style = MaterialTheme.typography.titleLarge, color = c.ink)
      if (location.isNotEmpty()) Text(location, style = MaterialTheme.typography.bodyMedium, color = c.ink2)
      if (lead.revision != revision) Text(if (zh) "项目已更新，请重新打开后核对。" else "Project changed. Reopen to check.", color = c.amber)
      if (lead.startPending) {
        Text(if (zh) "首条消息还没确认，请先在原设备重试。无法重试时，有全部数据和运行权限的设备可以核对。"
          else "Retry on the original device or review this with full data and run access.", color = c.amber)
        if (full && current) ProjectStartCheck(state, detail) { save(ProjectAction.AbandonStart) }
      } else if (full) {
        val available = lead.id !in state.unavailableProjects
        val canEditDispatch = available && state.projectAgents.any { it.id == lead.agentId && it.dispatch }
        if (!canEditDispatch && lead.agentId != null && lead.dispatchMode in setOf("smart", "defaults")) {
          Text(if (zh) "当前统筹恢复可用后，仍可能直接派发任务。" else "The coordinator may dispatch tasks automatically when available again.",
            color = c.amber, style = MaterialTheme.typography.bodySmall)
          OutlinedButton(enabled = edit, onClick = {
            ask = ProjectAction.RequireConfirmation to if (zh) "当前统筹每次派发和追问前，都要等你确认任务卡。其他设置保持不变。"
              else "Every task and follow-up will wait for your confirmation. Other settings stay unchanged."
          }) { Text(if (zh) "恢复每次确认" else "Always ask before dispatch") }
        }
        for ((key, name) in state.projectAgents) {
          Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(if (agent == key) c.rowSelectedFill else c.sunken)
            .selectable(selected = agent == key, enabled = edit, role = Role.RadioButton, onClick = {
              if (agent != key) {
                agent = key
                personal = key == lead.agentId && lead.personal
                mode = if (key == lead.agentId) lead.dispatchMode else "always"
              }
            }).heightIn(min = 48.dp).padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(name, modifier = Modifier.weight(1f), color = c.ink)
            if (agent == key) Text("✓", color = c.accentInk)
          }
        }
        if (state.projectAgents.isEmpty()) {
          val hint = if (lead.agentId != null) {
            if (zh) "统筹暂不可用。请在电脑上检查当前 Agent 的运行配置和模型设置，恢复后再试。"
            else "Coordinator unavailable. Check the agent’s engine and model settings on the computer, then try again."
          } else if (zh) "请先创建可用的本机 Agent。" else "Create an available local agent first."
          Text(hint, color = c.muted, style = MaterialTheme.typography.bodyMedium)
        }
        if (selected != null) Row(verticalAlignment = Alignment.CenterVertically) {
          Text(if (zh) "读取个人跨项目记忆" else "Include personal memory", color = c.ink, modifier = Modifier.weight(1f))
          Switch(checked = personal, enabled = edit, onCheckedChange = { personal = it })
        }
        val usesPersonal = if (selected == null) lead.personal else personal
        val visibility = if (usesPersonal) (if (zh) "读取个人记忆，仅全部数据设备可见。" else "Personal memory requires full data access.")
          else if (zh) "独立项目记忆，有文件权限的设备可见。" else "Project memory is visible to devices with file access."
        if (selected != null || lead.agentId != null) {
          Text(visibility, color = if (usesPersonal) c.amber else c.muted, style = MaterialTheme.typography.bodySmall)
        }
        if (!personal && selected != null) {
          ProjectRoleReview(model, lead.id, selected, lead.sharedRole.takeIf { selected.id == lead.agentId }, edit, zh, release) { release = it }
        }
        if (available && selected?.dispatch == true) {
          Text(if (zh) "派发前确认" else "Before dispatch", color = c.ink, style = MaterialTheme.typography.titleSmall)
          Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for ((value, label) in listOf("always" to (if (zh) "每次确认" else "Always ask"),
              "smart" to (if (zh) "按需确认" else "As needed"), "defaults" to (if (zh) "按默认派发" else "Use defaults"))) {
              Box(Modifier.clip(RoundedCornerShape(12.dp)).background(if (mode == value) c.rowSelectedFill else c.sunken)
                .selectable(selected = mode == value, enabled = edit, role = Role.RadioButton, onClick = { mode = value })
                .heightIn(min = 44.dp).padding(horizontal = 12.dp), contentAlignment = Alignment.Center) {
                Text((if (mode == value) "✓ " else "") + label, color = c.ink, style = MaterialTheme.typography.labelLarge)
              }
            }
          }
          ProjectDispatchRule(mode, zh)
        }
        if (selected != null) Button(onClick = {
          val publication = when (release) {
            true -> if (zh) " 已核对的角色指令与技能将用于项目。" else " Share the reviewed role and skills."
            false -> if (zh) " 将停止共享角色指令与技能。" else " Withdraw this version."
            else -> ""
          }
          ask = ProjectAction.Bind(selected.id, personal, mode, selected.takeIf { release == true }, release == false) to
            (visibility + publication +
            (if (zh) " 更换角色、共享版本或记忆范围会新开一期。" else " Changing the agent, version or scope starts a new milestone.") +
            (if (mode == "always") "" else if (zh) " 部分任务可直接执行。" else " Some tasks may run without asking."))
        }, enabled = edit && (selected.id != lead.agentId || personal != lead.personal || mode != lead.dispatchMode || release != null)) {
          Text(if (zh) "保存统筹设置" else "Save coordinator")
        }
        HorizontalDivider(color = c.line)
      } else if (lead.canDispatch) {
        Text(if (zh) "派发前确认" else "Before dispatch", color = c.ink, style = MaterialTheme.typography.titleSmall)
        ProjectDispatchRule(lead.dispatchMode, zh)
        Text(if (zh) "请在有全部数据和运行权限的设备上修改。" else "To edit, use a device with full data and run access.",
          color = c.muted, style = MaterialTheme.typography.bodySmall)
      }
      OutlinedTextField(value = goal, onValueChange = { if (it.length <= 240) goal = it }, modifier = Modifier.fillMaxWidth(),
        enabled = edit, label = { Text(if (zh) "当前目标" else "Goal") }, maxLines = 4)
      TextButton(onClick = { save(ProjectAction.Goal(goal)) }, enabled = edit && goal != detail.goal) {
        Text(if (zh) "保存目标" else "Save goal")
      }
      Text(if (zh) "项目记忆" else "Project memory", style = MaterialTheme.typography.titleMedium, color = c.ink)
      for ((id, body) in detail.notes) Row(verticalAlignment = Alignment.CenterVertically) {
        Text(body, color = c.ink2, modifier = Modifier.weight(1f))
        TextButton(enabled = edit, onClick = {
          ask = ProjectAction.Remove(id) to if (zh) "移除后不再用于新消息，已有对话保留原文。" else "Past messages will keep this text."
        }) { Text(if (zh) "移除" else "Remove") }
      }
      OutlinedTextField(note, onValueChange = { if (it.length <= 4096) note = it }, modifier = Modifier.fillMaxWidth(),
        enabled = edit, label = { Text(if (zh) "新约定" else "New note") }, maxLines = 5)
      TextButton(onClick = { save(ProjectAction.Remember(note)) }, enabled = edit && note.isNotBlank()) { Text(if (zh) "加入记忆" else "Add memory") }
      if (detail.history.isNotEmpty()) {
        Text(if (zh) "往期对话 · 只读" else "Past conversations · Read only", style = MaterialTheme.typography.titleMedium, color = c.ink)
        for (page in detail.history) TextButton(onClick = { history(page) }, enabled = lead.revision == revision) {
          Text((if (zh) "第 " + page.milestone + " 期" else "Milestone " + page.milestone) + " · " + page.retiredAt.orEmpty().take(10) +
            if (page.personal) (if (zh) " · 个人记忆" else " · Personal memory") else "")
        }
      }
      if (lead.agentId != null && !lead.startPending) {
        OutlinedButton(enabled = edit, onClick = {
          ask = ProjectAction.Retire to if (zh) "已有任务继续运行。原对话和迟到结果留在上一期。" else "Tasks keep running. Previous results stay with the previous milestone."
        }) { Text(if (zh) "新开一期" else "New milestone") }
        if (full) TextButton(enabled = edit, onClick = {
          ask = ProjectAction.Unbind to if (zh) "解绑后原对话归档，保留任务和会话。" else "Archive this conversation and keep tasks and sessions."
        }) { Text(if (zh) "解除统筹" else "Unlink coordinator", color = c.red) }
      }
    }
  }
  ask?.let { (action, consequence) ->
    AlertDialog(onDismissRequest = { ask = null }, containerColor = c.raised, tonalElevation = 0.dp,
      title = { Text(if (zh) "确认更改" else "Confirm change", color = c.ink) },
      text = {
        val changesChat = action is ProjectAction.Retire || action is ProjectAction.Unbind ||
          (action is ProjectAction.Bind && (agent != lead.agentId || personal != lead.personal || release != null))
        val warning = if (changesChat && !state.projectDrafts[lead.id].isNullOrEmpty()) {
          if (zh) "未发送的统筹草稿会被清除。" else "The unsent coordinator draft will be cleared."
        } else null
        Text(listOfNotNull(location.takeIf { it.isNotEmpty() }, consequence, warning).joinToString("\n\n"), color = c.ink2)
      },
      confirmButton = { TextButton(enabled = edit,
        onClick = { ask = null; save(action) }) { Text(if (zh) "确认" else "Confirm") } },
      dismissButton = { TextButton(onClick = { ask = null }) { Text(if (zh) "取消" else "Cancel") } })
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectPlanReview(model: LatchAppViewModel, plan: ProjectRequests.Plan, writable: Boolean, zh: Boolean) {
  val c = LocalLatchColors.current
  var content by remember(plan) { mutableStateOf<ProjectRequests.Plan?>(null) }
  var selected by remember(plan) { mutableStateOf(plan.entries.map { it.index }.toSet()) }
  var failed by remember(plan) { mutableStateOf(false) }
  var attempt by remember(plan) { mutableStateOf(0) }
  LaunchedEffect(plan, attempt) {
    failed = false
    try { content = model.projects.proposal(plan) }
    catch (cancelled: CancellationException) { throw cancelled }
    catch (_: Exception) { failed = true }
  }
  ModalBottomSheet(onDismissRequest = { model.projects.review(null) }, containerColor = c.raised,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
      Text(if (zh) "审阅项目提议" else "Review project proposal", color = c.ink, style = MaterialTheme.typography.titleLarge)
      val value = content
      if (failed) {
        Text(if (zh) "提议已变化或暂不可用，请重试。" else "The proposal changed or is unavailable. Try again.", color = c.amber)
        TextButton(onClick = { attempt++ }) { Text(if (zh) "重试" else "Retry") }
      } else if (value == null) {
        Text(if (zh) "正在读取提议…" else "Loading proposal…", color = c.muted)
      } else {
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
          Text(SecurityText.escapeSecurityText(value.title), style = MaterialTheme.typography.titleMedium, color = c.ink)
          if (value.external) Text(if (zh) "来自外部资料" else "Includes external material", color = c.amber)
          for (entry in value.entries) {
            val chosen = entry.index in selected
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(c.sunken)
              .selectable(selected = chosen, enabled = writable, role = Role.Checkbox, onClick = {
                selected = if (chosen) selected - entry.index else selected + entry.index
              }).padding(12.dp), verticalAlignment = Alignment.Top) {
              Checkbox(checked = chosen, enabled = writable, onCheckedChange = null)
              Column(Modifier.padding(start = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(SecurityText.escapeSecurityText(entry.title), color = c.ink, fontWeight = FontWeight.Medium)
                entry.harness?.let { Text(SecurityText.escapeSecurityText(it), color = c.muted, style = MaterialTheme.typography.labelSmall) }
                Text(SecurityText.escapeSecurityText(entry.prompt.orEmpty()), color = c.ink2)
              }
            }
          }
        }
        if (writable) {
          Text(if (zh) "接受后保存为未开始的待办。只处理本项目勾选的条目。" else
            "Accepted items stay unstarted. Only selected entries in this project are affected.", color = c.ink2)
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(enabled = selected.isNotEmpty(), onClick = { model.projects.decidePlan(plan, value, selected, false) }) {
              Text(if (zh) "忽略所选" else "Dismiss selected")
            }
            Button(enabled = selected.isNotEmpty(), onClick = { model.projects.decidePlan(plan, value, selected, true) }) {
              Text((if (zh) "接受 " else "Accept ") + selected.size)
            }
          }
        }
      }
    }
  }
}
