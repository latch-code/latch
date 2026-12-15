package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.model.CodeSubView
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.SessionSummaryItem
import codes.latch.android.model.WorkBoardItem
import codes.latch.android.model.WorkProposalItem
import codes.latch.android.theme.LocalLatchColors

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxAndBoardScreen(
  state: LatchUiState,
  onSelectSession: (String) -> Unit,
  onSelectSubView: (CodeSubView) -> Unit,
  onSearchChange: (String) -> Unit,
  onToggleBoardLayout: () -> Unit,
  onSwitchComputer: (String) -> Unit,
  onReconnect: () -> Unit,
  onOpenAddComputer: () -> Unit,
  onCreateSession: (prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean, workItemId: String?) -> Unit,
  onTogglePin: (SessionSummaryItem) -> Unit,
  onToggleArchive: (SessionSummaryItem) -> Unit,
  onUndo: () -> Unit,
  onCreateTodo: (title: String, prompt: String, priority: String?) -> Unit,
  onToggleTodoDone: (WorkBoardItem) -> Unit,
  onResolveProposal: (WorkProposalItem, Boolean) -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var computerMenuOpen by remember { mutableStateOf(false) }
  var newSessionSheetOpen by rememberSaveable { mutableStateOf(false) }
  var newTodoSheetOpen by rememberSaveable { mutableStateOf(false) }
  var selectedWorkItemForStart by remember { mutableStateOf<WorkBoardItem?>(null) }

  Column(
    modifier = modifier
      .fillMaxSize()
      .background(colors.sidebar)
      .testTag("inbox_board_screen"),
  ) {
    // Top Header: Computer switcher + Connection pill + Quota pill + New Session (+)
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box {
        Row(
          modifier = Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(colors.card)
            .border(1.dp, colors.line, RoundedCornerShape(10.dp))
            .clickable { computerMenuOpen = true }
            .heightIn(min = 44.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag("computer_switcher_btn"),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          val dotColor = when (state.connectionState) {
            "direct", "relay" -> colors.green
            "connecting" -> colors.amber
            else -> colors.faint
          }
          Box(
            modifier = Modifier
              .size(8.dp)
              .clip(CircleShape)
              .background(dotColor),
          )
          Spacer(Modifier.width(8.dp))
          Text(
            text = state.activeDevice?.hostName ?: (if (isZh) "未连接电脑" else "Offline"),
            style = MaterialTheme.typography.titleSmall,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
          Spacer(Modifier.width(6.dp))
          val connBadge = when (state.connectionState) {
            "direct" -> if (isZh) "直连" else "LAN"
            "relay" -> if (isZh) "中继" else "Relay"
            "connecting" -> if (isZh) "连接中" else "Dialing"
            else -> if (isZh) "离线" else "Offline"
          }
          Text(connBadge, style = MaterialTheme.typography.labelMedium, color = colors.muted)
        }

        DropdownMenu(
          expanded = computerMenuOpen,
          onDismissRequest = { computerMenuOpen = false },
        ) {
          state.pairedDevices.forEach { dev ->
            DropdownMenuItem(
              text = {
                Text(
                  text = if (dev.hostId == state.activeHostId) "✓ ${dev.hostName}" else dev.hostName,
                  fontWeight = if (dev.hostId == state.activeHostId) FontWeight.SemiBold else FontWeight.Normal,
                )
              },
              onClick = {
                computerMenuOpen = false
                onSwitchComputer(dev.hostId)
              },
            )
          }
          DropdownMenuItem(
            text = { Text(if (isZh) "重新连接当前电脑" else "Reconnect") },
            onClick = {
              computerMenuOpen = false
              onReconnect()
            },
          )
          DropdownMenuItem(
            text = { Text(if (isZh) "+ 添加另一台 Mac" else "+ Pair Another Mac") },
            onClick = {
              computerMenuOpen = false
              onOpenAddComputer()
            },
          )
        }
      }

      Spacer(Modifier.weight(1f))

      state.quotaRows.firstOrNull()?.let { q ->
        val qColor = when (q.state) {
          "exhausted" -> colors.red
          "warning" -> colors.amber
          else -> colors.muted
        }
        Box(
          modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(colors.card)
            .border(1.dp, colors.line, RoundedCornerShape(8.dp))
            .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
          Text("${q.usedPercent}%", style = MaterialTheme.typography.labelMedium, color = qColor)
        }
        Spacer(Modifier.width(8.dp))
      }

      Button(
        onClick = {
          if (state.codeSubView == CodeSubView.BOARD) newTodoSheetOpen = true
          else newSessionSheetOpen = true
        },
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
        modifier = Modifier
          .heightIn(min = 44.dp)
          .testTag("new_primary_action_btn")
          .semantics {
            contentDescription = if (state.codeSubView == CodeSubView.BOARD) "新建待办" else "新建会话"
          },
      ) {
        Text(
          text = if (state.codeSubView == CodeSubView.BOARD) {
            if (isZh) "+ 待办" else "+ Todo"
          } else {
            if (isZh) "+ 新会话" else "+ New"
          },
          style = MaterialTheme.typography.labelLarge,
        )
      }
    }

    // Segmented switch: 会话 | 看板 + Search
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Row(
        modifier = Modifier
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .border(1.dp, colors.line, RoundedCornerShape(10.dp))
          .padding(3.dp),
      ) {
        SegmentPill(
          label = if (isZh) "会话" else "Sessions",
          selected = state.codeSubView == CodeSubView.SESSIONS,
          tag = "tab_sessions_pill",
          onClick = { onSelectSubView(CodeSubView.SESSIONS) },
        )
        val waitingTodos = state.workItems.count { it.column == "waiting" } + state.workProposals.size
        SegmentPill(
          label = buildString {
            append(if (isZh) "看板" else "Board")
            if (waitingTodos > 0) append(" ($waitingTodos)")
          },
          selected = state.codeSubView == CodeSubView.BOARD,
          tag = "tab_board_pill",
          onClick = { onSelectSubView(CodeSubView.BOARD) },
        )
      }

      if (state.codeSubView == CodeSubView.BOARD) {
        Spacer(Modifier.weight(1f))
        OutlinedButton(
          onClick = onToggleBoardLayout,
          contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
          modifier = Modifier
            .heightIn(min = 44.dp)
            .testTag("toggle_board_columns_btn"),
        ) {
          Text(
            text = if (state.boardMultiColumn) (if (isZh) "胶囊列表" else "List") else (if (isZh) "多列看板" else "Columns"),
            style = MaterialTheme.typography.labelMedium,
            color = colors.ink,
          )
        }
      }
    }

    OutlinedTextField(
      value = state.searchQuery,
      onValueChange = onSearchChange,
      placeholder = {
        Text(
          if (state.codeSubView == CodeSubView.BOARD) {
            if (isZh) "筛选待办或标签…" else "Filter work items…"
          } else {
            if (isZh) "搜索会话或项目…" else "Search sessions or projects…"
          },
          style = MaterialTheme.typography.bodyMedium,
        )
      },
      singleLine = true,
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 6.dp)
        .testTag("inbox_search_input"),
    )

    // 5-second Undo bar (`DESIGN.md`)
    state.undoBanner?.let { undo ->
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 4.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.card)
          .border(1.dp, colors.lineStrong, RoundedCornerShape(10.dp))
          .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(undo.message, style = MaterialTheme.typography.bodyMedium, color = colors.ink, modifier = Modifier.weight(1f))
        TextButton(onClick = onUndo, modifier = Modifier.heightIn(min = 44.dp)) {
          Text(if (isZh) "撤销" else "Undo", color = colors.accent)
        }
      }
    }

    HorizontalDivider(color = colors.line)

    if (state.codeSubView == CodeSubView.SESSIONS) {
      SessionsGroupedList(
        state = state,
        onSelectSession = onSelectSession,
        onTogglePin = onTogglePin,
        onToggleArchive = onToggleArchive,
      )
    } else {
      WorkBoardView(
        state = state,
        onToggleTodoDone = onToggleTodoDone,
        onStartFromTodo = { item ->
          selectedWorkItemForStart = item
          newSessionSheetOpen = true
        },
        onOpenLinkedSession = onSelectSession,
        onResolveProposal = onResolveProposal,
      )
    }
  }

  if (newSessionSheetOpen) {
    NewSessionBottomSheet(
      state = state,
      seedWorkItem = selectedWorkItemForStart,
      onDismiss = {
        newSessionSheetOpen = false
        selectedWorkItemForStart = null
      },
      onCreate = { prompt, harness, wsId, wt, wItemId ->
        newSessionSheetOpen = false
        selectedWorkItemForStart = null
        onCreateSession(prompt, harness, wsId, wt, wItemId)
      },
    )
  }

  if (newTodoSheetOpen) {
    NewTodoBottomSheet(
      isZh = isZh,
      onDismiss = { newTodoSheetOpen = false },
      onCreate = { title, prompt, priority ->
        newTodoSheetOpen = false
        onCreateTodo(title, prompt, priority)
      },
    )
  }
}

@Composable
private fun SegmentPill(
  label: String,
  selected: Boolean,
  tag: String,
  onClick: () -> Unit,
) {
  val colors = LocalLatchColors.current
  Box(
    modifier = Modifier
      .clip(RoundedCornerShape(8.dp))
      .background(if (selected) colors.card else Color.Transparent)
      .clickable(onClick = onClick)
      .heightIn(min = 40.dp)
      .padding(horizontal = 14.dp, vertical = 8.dp)
      .testTag(tag),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = label,
      style = MaterialTheme.typography.labelLarge,
      fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
      color = if (selected) colors.ink else colors.muted,
    )
  }
}

@Composable
private fun SessionsGroupedList(
  state: LatchUiState,
  onSelectSession: (String) -> Unit,
  onTogglePin: (SessionSummaryItem) -> Unit,
  onToggleArchive: (SessionSummaryItem) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val q = state.searchQuery.trim().lowercase()
  val visible = remember(state.sessions, q) {
    state.sessions.filter { s ->
      !s.archived &&
        s.customAgentId == null &&
        (q.isEmpty() || s.title.lowercase().contains(q) || s.projectName.lowercase().contains(q) || s.harnessId.lowercase().contains(q))
    }
  }

  val waiting = visible.filter { it.waitKind != null }
  val pinned = visible.filter { it.waitKind == null && it.pinned }
  val running = visible.filter { it.waitKind == null && !it.pinned && it.status == "running" }
  val byProject = visible
    .filter { it.waitKind == null && !it.pinned && it.status != "running" }
    .groupBy { it.projectName }

  if (visible.isEmpty()) {
    Box(modifier = Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
      Text(
        text = if (isZh) "暂无匹配的活跃会话，点右上角「+ 新会话」开始工作。" else "No active sessions yet. Tap + New to start.",
        style = MaterialTheme.typography.bodyMedium,
        color = colors.muted,
      )
    }
    return
  }

  LazyColumn(
    modifier = Modifier
      .fillMaxSize()
      .testTag("sessions_lazy_list"),
    contentPadding = PaddingValues(vertical = 8.dp),
  ) {
    if (waiting.isNotEmpty()) {
      item(key = "hdr_waiting") {
        SectionHeader(if (isZh) "等你处理 (${waiting.size})" else "Waiting on You (${waiting.size})", colors.amber)
      }
      items(waiting, key = { "w_${it.id}" }) { session ->
        SessionRowCard(session, selected = session.id == state.selectedSessionId, isZh = isZh, onSelectSession, onTogglePin, onToggleArchive)
      }
    }
    if (pinned.isNotEmpty()) {
      item(key = "hdr_pinned") {
        SectionHeader(if (isZh) "置顶" else "Pinned", colors.muted)
      }
      items(pinned, key = { "p_${it.id}" }) { session ->
        SessionRowCard(session, selected = session.id == state.selectedSessionId, isZh = isZh, onSelectSession, onTogglePin, onToggleArchive)
      }
    }
    if (running.isNotEmpty()) {
      item(key = "hdr_running") {
        SectionHeader(if (isZh) "运行中 (${running.size})" else "Running (${running.size})", colors.accentInk)
      }
      items(running, key = { "r_${it.id}" }) { session ->
        SessionRowCard(session, selected = session.id == state.selectedSessionId, isZh = isZh, onSelectSession, onTogglePin, onToggleArchive)
      }
    }
    byProject.forEach { (project, list) ->
      item(key = "hdr_proj_$project") {
        SectionHeader(project, colors.muted)
      }
      items(list, key = { "s_${it.id}" }) { session ->
        SessionRowCard(session, selected = session.id == state.selectedSessionId, isZh = isZh, onSelectSession, onTogglePin, onToggleArchive)
      }
    }
  }
}

@Composable
private fun SectionHeader(title: String, color: Color) {
  Text(
    text = title,
    style = MaterialTheme.typography.labelMedium,
    color = color,
    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
  )
}

@Composable
private fun SessionRowCard(
  session: SessionSummaryItem,
  selected: Boolean,
  isZh: Boolean,
  onSelect: (String) -> Unit,
  onTogglePin: (SessionSummaryItem) -> Unit,
  onToggleArchive: (SessionSummaryItem) -> Unit,
) {
  val colors = LocalLatchColors.current
  var menuOpen by remember { mutableStateOf(false) }
  val indent = if (session.parentTeamLeadId != null) 28.dp else 12.dp

  Row(
    modifier = Modifier
      .fillMaxWidth()
      .padding(start = indent, end = 12.dp, top = 3.dp, bottom = 3.dp)
      .clip(RoundedCornerShape(10.dp))
      .background(if (selected) colors.selectedRow else colors.card)
      .border(
        width = 1.dp,
        color = when {
          session.waitKind != null -> colors.amber.copy(alpha = 0.55f)
          selected -> colors.lineStrong
          else -> colors.line
        },
        shape = RoundedCornerShape(10.dp),
      )
      .clickable { onSelect(session.id) }
      .heightIn(min = 56.dp)
      .padding(horizontal = 12.dp, vertical = 10.dp)
      .testTag("session_row_${session.id}"),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        if (session.isTeamLead) {
          Text(
            text = "TEAM",
            style = MaterialTheme.typography.labelSmall,
            color = colors.accentInk,
            modifier = Modifier
              .clip(RoundedCornerShape(4.dp))
              .background(colors.accentSoft)
              .padding(horizontal = 5.dp, vertical = 2.dp),
          )
          Spacer(Modifier.width(6.dp))
        }
        Text(
          text = session.title,
          style = MaterialTheme.typography.titleSmall,
          color = colors.ink,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
      Spacer(Modifier.height(4.dp))
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val (badgeLabel, badgeColor, badgeBg) = when {
          session.waitKind == "approval" -> Triple(if (isZh) "待审批" else "Approval", colors.amber, colors.amberSoft)
          session.waitKind == "question" -> Triple(if (isZh) "待回答" else "Question", colors.amber, colors.amberSoft)
          session.status == "running" -> Triple(if (isZh) "运行中" else "Running", colors.accentInk, colors.accentSoft)
          session.status == "failed" -> Triple(if (isZh) "失败" else "Failed", colors.red, colors.redSoft)
          else -> Triple(session.harnessId, colors.muted, colors.sunken)
        }
        Text(
          text = badgeLabel,
          style = MaterialTheme.typography.labelMedium,
          color = badgeColor,
          modifier = Modifier
            .clip(RoundedCornerShape(5.dp))
            .background(badgeBg)
            .padding(horizontal = 6.dp, vertical = 2.dp),
        )
        Text(
          text = session.projectName,
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }

    Box {
      TextButton(
        onClick = { menuOpen = true },
        modifier = Modifier
          .size(44.dp)
          .testTag("session_more_${session.id}"),
      ) {
        Text("⋯", color = colors.muted)
      }
      DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
        DropdownMenuItem(
          text = { Text(if (session.pinned) (if (isZh) "取消置顶" else "Unpin") else (if (isZh) "置顶" else "Pin")) },
          onClick = {
            menuOpen = false
            onTogglePin(session)
          },
        )
        DropdownMenuItem(
          text = { Text(if (isZh) "归档会话" else "Archive") },
          onClick = {
            menuOpen = false
            onToggleArchive(session)
          },
        )
      }
    }
  }
}

@Composable
private fun WorkBoardView(
  state: LatchUiState,
  onToggleTodoDone: (WorkBoardItem) -> Unit,
  onStartFromTodo: (WorkBoardItem) -> Unit,
  onOpenLinkedSession: (String) -> Unit,
  onResolveProposal: (WorkProposalItem, Boolean) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var activeColumn by rememberSaveable { mutableStateOf("todo") }
  val columns = listOf(
    "waiting" to (if (isZh) "等你处理" else "Waiting"),
    "running" to (if (isZh) "进行中" else "In Progress"),
    "todo" to (if (isZh) "未开始" else "Todo"),
    "ready" to (if (isZh) "可交付" else "Deliverable"),
    "done" to (if (isZh) "已结束" else "Done"),
  )
  val q = state.searchQuery.trim().lowercase()
  val filtered = state.workItems.filter { item ->
    q.isEmpty() || item.title.lowercase().contains(q) || item.tags.any { it.lowercase().contains(q) }
  }

  Column(modifier = Modifier.fillMaxSize()) {
    // Agent Work Proposals strip
    if (state.workProposals.isNotEmpty()) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 8.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.amberSoft)
          .border(1.dp, colors.amber.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
          .padding(12.dp),
      ) {
        Text(
          text = if (isZh) "Agent 提议待办 (${state.workProposals.size})" else "Agent Proposals (${state.workProposals.size})",
          style = MaterialTheme.typography.titleSmall,
          color = colors.amber,
        )
        state.workProposals.forEach { prop ->
          Spacer(Modifier.height(8.dp))
          Row(verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
              Text(prop.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = colors.ink)
              Text(prop.summary, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 2)
            }
            TextButton(onClick = { onResolveProposal(prop, false) }, modifier = Modifier.heightIn(min = 44.dp)) {
              Text(if (isZh) "忽略" else "Dismiss", color = colors.muted)
            }
            Button(
              onClick = { onResolveProposal(prop, true) },
              colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
              modifier = Modifier.heightIn(min = 44.dp),
            ) {
              Text(if (isZh) "采纳" else "Accept")
            }
          }
        }
      }
    }

    if (state.boardMultiColumn) {
      Row(
        modifier = Modifier
          .fillMaxSize()
          .horizontalScroll(rememberScrollState())
          .padding(12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        columns.forEach { (colKey, colLabel) ->
          val colItems = filtered.filter { it.column == colKey }
          Column(
            modifier = Modifier
              .width(268.dp)
              .fillMaxHeight()
              .clip(RoundedCornerShape(12.dp))
              .background(colors.sunken)
              .border(1.dp, colors.line, RoundedCornerShape(12.dp))
              .padding(10.dp),
          ) {
            Text("$colLabel (${colItems.size})", style = MaterialTheme.typography.titleSmall, color = colors.ink)
            Spacer(Modifier.height(8.dp))
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
              items(colItems, key = { it.id }) { item ->
                WorkItemCard(item, isZh, onToggleTodoDone, onStartFromTodo, onOpenLinkedSession)
              }
            }
          }
        }
      }
    } else {
      // Mobile-optimized capsule column switcher
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .padding(horizontal = 14.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        columns.forEach { (colKey, colLabel) ->
          val count = filtered.count { it.column == colKey }
          val selected = activeColumn == colKey
          Box(
            modifier = Modifier
              .clip(RoundedCornerShape(18.dp))
              .background(if (selected) colors.ink else colors.card)
              .border(1.dp, if (selected) colors.ink else colors.line, RoundedCornerShape(18.dp))
              .clickable { activeColumn = colKey }
              .heightIn(min = 40.dp)
              .padding(horizontal = 14.dp, vertical = 8.dp)
              .testTag("board_capsule_$colKey"),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = "$colLabel $count",
              style = MaterialTheme.typography.labelLarge,
              color = if (selected) colors.canvas else colors.ink2,
            )
          }
        }
      }

      val shown = filtered.filter { it.column == activeColumn }
      LazyColumn(
        modifier = Modifier
          .fillMaxSize()
          .testTag("board_items_list"),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        if (shown.isEmpty()) {
          item {
            Text(
              text = if (isZh) "此列暂无待办事项" else "No items in this column",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.muted,
              modifier = Modifier.padding(vertical = 24.dp),
            )
          }
        }
        items(shown, key = { it.id }) { item ->
          WorkItemCard(item, isZh, onToggleTodoDone, onStartFromTodo, onOpenLinkedSession)
        }
      }
    }
  }
}

@Composable
private fun WorkItemCard(
  item: WorkBoardItem,
  isZh: Boolean,
  onToggleDone: (WorkBoardItem) -> Unit,
  onStart: (WorkBoardItem) -> Unit,
  onOpenSession: (String) -> Unit,
) {
  val colors = LocalLatchColors.current
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.card)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp))
      .padding(12.dp)
      .testTag("work_item_${item.id}"),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = item.title,
        style = MaterialTheme.typography.titleSmall,
        color = colors.ink,
        modifier = Modifier.weight(1f),
      )
      item.priority?.let { prio ->
        Text(
          text = prio.uppercase(),
          style = MaterialTheme.typography.labelSmall,
          color = if (prio == "high") colors.amber else colors.muted,
        )
      }
    }
    if (item.prompt.isNotBlank()) {
      Spacer(Modifier.height(4.dp))
      Text(item.prompt, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 2)
    }
    if (item.note.isNotBlank()) {
      Spacer(Modifier.height(4.dp))
      Text(item.note, style = MaterialTheme.typography.bodySmall, color = colors.ink2, maxLines = 2)
    }
    Spacer(Modifier.height(8.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      if (item.sessionIds.isNotEmpty()) {
        OutlinedButton(
          onClick = { onOpenSession(item.sessionIds.first()) },
          modifier = Modifier.heightIn(min = 40.dp),
        ) {
          Text(if (isZh) "打开关联会话" else "Open Session", color = colors.ink)
        }
      } else {
        OutlinedButton(
          onClick = { onStart(item) },
          modifier = Modifier.heightIn(min = 40.dp),
        ) {
          Text(if (isZh) "发起会话" else "Start Session", color = colors.accentInk)
        }
      }
      TextButton(
        onClick = { onToggleDone(item) },
        modifier = Modifier.heightIn(min = 40.dp),
      ) {
        Text(
          text = if (item.column == "done") (if (isZh) "重新打开" else "Reopen") else (if (isZh) "标记完成" else "Complete"),
          color = colors.muted,
        )
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NewSessionBottomSheet(
  state: LatchUiState,
  seedWorkItem: WorkBoardItem?,
  onDismiss: () -> Unit,
  onCreate: (prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean, workItemId: String?) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var prompt by rememberSaveable(seedWorkItem?.id) {
    mutableStateOf(seedWorkItem?.prompt?.ifBlank { seedWorkItem.title } ?: state.drafts["new"].orEmpty())
  }
  var chosenHarness by rememberSaveable { mutableStateOf(state.availableHarnesses.firstOrNull() ?: "standard") }
  var chosenWorkspace by rememberSaveable { mutableStateOf(state.availableProjects.firstOrNull()?.first) }
  var useWorktree by rememberSaveable { mutableStateOf(false) }

  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 20.dp, vertical = 12.dp),
    ) {
      Text(
        text = if (seedWorkItem != null) {
          if (isZh) "从待办启动会话" else "Start Session from Todo"
        } else {
          if (isZh) "新建会话" else "New Session"
        },
        style = MaterialTheme.typography.titleMedium,
        color = colors.ink,
      )
      Spacer(Modifier.height(12.dp))

      // Harness selector chips
      Text(if (isZh) "执行引擎 (Harness)" else "Harness", style = MaterialTheme.typography.labelMedium, color = colors.muted)
      Spacer(Modifier.height(6.dp))
      Row(
        modifier = Modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        state.availableHarnesses.forEach { hid ->
          val sel = chosenHarness == hid
          Box(
            modifier = Modifier
              .clip(RoundedCornerShape(8.dp))
              .background(if (sel) colors.accentSoft else colors.sunken)
              .border(1.dp, if (sel) colors.accent else colors.line, RoundedCornerShape(8.dp))
              .clickable { chosenHarness = hid }
              .heightIn(min = 40.dp)
              .padding(horizontal = 12.dp, vertical = 8.dp),
            contentAlignment = Alignment.Center,
          ) {
            Text(hid, color = if (sel) colors.accentInk else colors.ink2, style = MaterialTheme.typography.labelLarge)
          }
        }
      }

      if (state.availableProjects.isNotEmpty()) {
        Spacer(Modifier.height(12.dp))
        Text(if (isZh) "项目目录" else "Project", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          state.availableProjects.forEach { (pid, pname) ->
            val sel = chosenWorkspace == pid
            Box(
              modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .background(if (sel) colors.accentSoft else colors.sunken)
                .border(1.dp, if (sel) colors.accent else colors.line, RoundedCornerShape(8.dp))
                .clickable { chosenWorkspace = pid }
                .heightIn(min = 40.dp)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
              Text(pname, color = if (sel) colors.accentInk else colors.ink2, style = MaterialTheme.typography.labelLarge)
            }
          }
        }
      }

      Spacer(Modifier.height(8.dp))
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
          .clickable { useWorktree = !useWorktree }
          .heightIn(min = 44.dp),
      ) {
        Checkbox(checked = useWorktree, onCheckedChange = { useWorktree = it })
        Text(
          text = if (isZh) "在独立 Git Worktree 分支中隔离运行" else "Run in isolated Git Worktree",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
      }

      Spacer(Modifier.height(8.dp))
      OutlinedTextField(
        value = prompt,
        onValueChange = { prompt = it },
        label = { Text(if (isZh) "要交给 Agent 完成什么？" else "What should the Agent do?") },
        minLines = 3,
        maxLines = 6,
        modifier = Modifier
          .fillMaxWidth()
          .testTag("new_session_prompt_input"),
      )

      Spacer(Modifier.height(16.dp))
      Button(
        onClick = { onCreate(prompt, chosenHarness, chosenWorkspace, useWorktree, seedWorkItem?.id) },
        enabled = prompt.isNotBlank(),
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .testTag("new_session_submit_btn"),
      ) {
        Text(if (isZh) "开始执行" else "Start Session")
      }
      Spacer(Modifier.height(20.dp))
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NewTodoBottomSheet(
  isZh: Boolean,
  onDismiss: () -> Unit,
  onCreate: (title: String, prompt: String, priority: String?) -> Unit,
) {
  val colors = LocalLatchColors.current
  var title by rememberSaveable { mutableStateOf("") }
  var prompt by rememberSaveable { mutableStateOf("") }
  var priority by rememberSaveable { mutableStateOf("mid") }

  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 20.dp, vertical = 12.dp),
    ) {
      Text(if (isZh) "新建看板待办" else "New Work Item", style = MaterialTheme.typography.titleMedium, color = colors.ink)
      Spacer(Modifier.height(12.dp))
      OutlinedTextField(
        value = title,
        onValueChange = { title = it },
        label = { Text(if (isZh) "待办标题" else "Title") },
        singleLine = true,
        modifier = Modifier
          .fillMaxWidth()
          .testTag("new_todo_title_input"),
      )
      Spacer(Modifier.height(10.dp))
      OutlinedTextField(
        value = prompt,
        onValueChange = { prompt = it },
        label = { Text(if (isZh) "执行说明 / 上下文（可选）" else "Prompt / Context (Optional)") },
        minLines = 2,
        maxLines = 5,
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(10.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("high" to "高优", "mid" to "常规", "low" to "低优").forEach { (key, zhLabel) ->
          val sel = priority == key
          OutlinedButton(
            onClick = { priority = key },
            modifier = Modifier.heightIn(min = 40.dp),
          ) {
            Text(
              text = if (isZh) zhLabel else key.uppercase(),
              color = if (sel) colors.accentInk else colors.muted,
              fontWeight = if (sel) FontWeight.SemiBold else FontWeight.Normal,
            )
          }
        }
      }
      Spacer(Modifier.height(14.dp))
      Button(
        onClick = { onCreate(title, prompt, priority) },
        enabled = title.isNotBlank(),
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .testTag("new_todo_submit_btn"),
      ) {
        Text(if (isZh) "添加待办" else "Create Work Item")
      }
      Spacer(Modifier.height(20.dp))
    }
  }
}
