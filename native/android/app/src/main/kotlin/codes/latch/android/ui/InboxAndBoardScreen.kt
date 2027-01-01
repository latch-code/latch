package codes.latch.android.ui

import androidx.compose.foundation.Canvas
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.model.CodeSubView
import codes.latch.android.model.DraftCommandTarget
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.NotificationBellItem
import codes.latch.android.model.SessionSummaryItem
import codes.latch.android.model.WorkBoardItem
import codes.latch.android.model.WorkProposalItem
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.BackgroundWork
import codes.latch.core.DraftCommands
import codes.latch.core.NativeConnectionMode
import codes.latch.core.PendingControlRecord
import codes.latch.core.SlashMatcher

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxAndBoardScreen(
  state: LatchUiState,
  onSelectSession: (sessionId: String, shelfId: String?) -> Unit,
  onSelectSubView: (CodeSubView) -> Unit,
  onSelectProject: (String) -> Unit,
  onPinProject: (String) -> Unit,
  onSearchChange: (String) -> Unit,
  onToggleBoardLayout: () -> Unit,
  onSwitchComputer: (String) -> Unit,
  onReconnect: () -> Unit,
  onSwitchToRelayPreferred: () -> Unit = {},
  onOpenAddComputer: () -> Unit,
  onCreateSession: (prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean, workItemId: String?) -> Unit,
  readDraftCommands: suspend (DraftCommandTarget) -> DraftCommands? = { null },
  onTogglePin: (SessionSummaryItem) -> Unit,
  onToggleArchive: (SessionSummaryItem) -> Unit,
  onRenameSession: (String, String) -> Unit = { _, _ -> },
  onDeleteSession: (String) -> Unit = {},
  onMarkUnread: (String) -> Unit = {},
  onToggleShowArchived: () -> Unit = {},
  onToggleShelfCollapsed: (String) -> Unit = {},
  onToggleTeamCollapsed: (String) -> Unit = {},
  onPrefetchSessions: (List<String>) -> Unit = {},
  onRetryPendingControl: (PendingControlRecord) -> Unit = {},
  onDismissPendingControl: (String) -> Unit = {},
  onOpenAgentFromNotification: (String) -> Unit = {},
  onUndo: () -> Unit,
  onCreateTodo: (title: String, prompt: String, priority: String?) -> Unit,
  onUpdateTodo: (WorkBoardItem, String, String, String) -> Unit = { _, _, _, _ -> },
  onToggleTodoDone: (WorkBoardItem) -> Unit,
  onResolveProposal: (WorkProposalItem, Boolean) -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var computerMenuOpen by remember { mutableStateOf(false) }
  var notificationsSheetOpen by rememberSaveable { mutableStateOf(false) }
  var newSessionSheetOpen by rememberSaveable { mutableStateOf(false) }
  var newTodoSheetOpen by rememberSaveable { mutableStateOf(false) }
  var selectedWorkItemForStart by remember { mutableStateOf<WorkBoardItem?>(null) }
  var inspectedWorkItem by remember { mutableStateOf<WorkBoardItem?>(null) }
  var renameTarget by remember { mutableStateOf<SessionSummaryItem?>(null) }
  var deleteTarget by remember { mutableStateOf<SessionSummaryItem?>(null) }

  Column(
    modifier = modifier
      .fillMaxSize()
      .background(colors.canvas)
      .testTag("inbox_board_screen"),
  ) {
    // 1. Top Header: Computer switcher + Quota pill + Notification Bell + Monochrome Primary Action
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(modifier = Modifier.weight(1f, fill = false)) {
        Row(
          modifier = Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(colors.sunken)
            .border(1.dp, colors.line, RoundedCornerShape(10.dp))
            .clickable { computerMenuOpen = true }
            .heightIn(min = 44.dp)
            .padding(horizontal = 11.dp, vertical = 7.dp)
            .testTag("computer_switcher_btn"),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          val dotColor = when (state.connectionState) {
            "direct", "relay" -> colors.green
            "connecting", "reconnecting" -> colors.amber
            else -> colors.faint
          }
          Box(
            modifier = Modifier
              .size(7.dp)
              .clip(CircleShape)
              .background(dotColor),
          )
          Spacer(Modifier.width(7.dp))
          Text(
            text = state.activeDevice?.hostName ?: (if (isZh) "未连接电脑" else "Offline"),
            style = MaterialTheme.typography.labelLarge,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          Spacer(Modifier.width(6.dp))
          val connBadge = when (state.connectionState) {
            "direct" -> if (isZh) "直连" else "LAN"
            "relay" -> if (isZh) "中继" else "Relay"
            "connecting", "reconnecting" -> if (isZh) "连接中" else "Dialing"
            else -> if (isZh) "离线" else "Offline"
          }
          Text(
            text = connBadge,
            style = MaterialTheme.typography.labelSmall,
            color = colors.muted,
            maxLines = 1,
            softWrap = false,
          )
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
                  color = colors.ink,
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
        Row(
          modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(1.dp, colors.line, RoundedCornerShape(8.dp))
            .padding(horizontal = 8.dp, vertical = 6.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
          EngineTile(harnessId = q.harnessId, size = 13.dp)
          Text("${q.usedPercent}%", style = MaterialTheme.typography.labelMedium, color = qColor)
        }
        Spacer(Modifier.width(6.dp))
      }

      // Notification Center Bell with Dark-Mode High-Contrast Badge (`22f7ea21`)
      val notifCount = state.notifications.size
      val notifTone = when {
        state.notifications.any { it.tone == "failed" } -> BadgeTone.RED_PROBLEM
        state.notifications.any { it.tone == "approval" || it.tone == "question" } -> BadgeTone.AMBER_DECISION
        else -> BadgeTone.NEUTRAL_INK
      }
      Box(
        modifier = Modifier
          .size(44.dp)
          .clip(CircleShape)
          .clickable { notificationsSheetOpen = true }
          .testTag("notification_bell_btn"),
        contentAlignment = Alignment.Center,
      ) {
        Icon(
          imageVector = Icons.Outlined.Notifications,
          contentDescription = if (isZh) "待处理通知" else "Notifications",
          tint = colors.ink2,
          modifier = Modifier.size(21.dp),
        )
        if (notifCount > 0) {
          HighContrastCountBadge(
            count = notifCount,
            tone = notifTone,
            modifier = Modifier.align(Alignment.TopEnd).padding(top = 5.dp, end = 4.dp),
          )
        }
      }

      Spacer(Modifier.width(4.dp))

      // Monochrome editorial primary button (`PhoneActions.swift`: `ink` fill + `canvas` text)
      Button(
        onClick = {
          if (state.codeSubView == CodeSubView.BOARD) newTodoSheetOpen = true
          else newSessionSheetOpen = true
        },
        colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas),
        shape = RoundedCornerShape(999.dp),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
        modifier = Modifier
          .heightIn(min = 40.dp)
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

    // 2. Calm Reconnecting / Offline Banner (hidden during <1.2 s handoffs!)
    if (state.reconnectingBannerVisible && (state.connectionState == "reconnecting" || state.connectionState == "connecting")) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 3.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.amberSoft)
          .border(1.dp, colors.amber.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
          .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(
          text = if (isZh) "正在重连 ${state.activeDevice?.hostName ?: "Mac"}…" else "Reconnecting…",
          style = MaterialTheme.typography.bodySmall,
          color = colors.amber,
          modifier = Modifier.weight(1f),
        )
        if (state.activeConnectionMode == NativeConnectionMode.AUTO) {
          TextButton(onClick = onSwitchToRelayPreferred, modifier = Modifier.heightIn(min = 36.dp)) {
            Text(if (isZh) "改用中继" else "Use Relay", style = MaterialTheme.typography.labelMedium, color = colors.ink)
          }
        }
        TextButton(onClick = onReconnect, modifier = Modifier.heightIn(min = 36.dp)) {
          Text(if (isZh) "立即重试" else "Retry", style = MaterialTheme.typography.labelMedium, color = colors.accentInk)
        }
      }
    }

    // 3. Dedicated Full-Width Segmented Switch: 会话 | 看板 (zero bold-jump!)
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Row(
        modifier = Modifier
          .weight(1f)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .border(1.dp, colors.line, RoundedCornerShape(10.dp))
          .padding(3.dp),
      ) {
        SegmentPill(
          label = if (isZh) "会话" else "Sessions",
          selected = state.codeSubView == CodeSubView.SESSIONS,
          tag = "tab_sessions_pill",
          modifier = Modifier.weight(1f),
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
          modifier = Modifier.weight(1f),
          onClick = { onSelectSubView(CodeSubView.BOARD) },
        )
      }

      if (state.codeSubView == CodeSubView.BOARD) {
        OutlinedButton(
          onClick = onToggleBoardLayout,
          contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
          modifier = Modifier
            .heightIn(min = 40.dp)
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
            if (isZh) "搜索会话、项目或引擎…" else "Search sessions or projects…"
          },
          style = MaterialTheme.typography.bodyMedium,
        )
      },
      singleLine = true,
      shape = RoundedCornerShape(12.dp),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 5.dp)
        .testTag("inbox_search_input"),
    )

    // 5-second Undo bar (`DESIGN.md`)
    state.undoBanner?.let { undo ->
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 4.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.raised)
          .border(1.dp, colors.lineStrong, RoundedCornerShape(10.dp))
          .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(undo.message, style = MaterialTheme.typography.bodyMedium, color = colors.ink, modifier = Modifier.weight(1f))
        TextButton(onClick = onUndo, modifier = Modifier.heightIn(min = 40.dp)) {
          Text(if (isZh) "撤销" else "Undo", color = colors.accentInk)
        }
      }
    }

    // Window-free Pending Control Bar (`cancel` / `reject` awaiting Host receipt)
    state.pendingControls.firstOrNull { it.requestId !in state.stopsInFlight }?.let { ctrl ->
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 4.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.amberSoft)
          .border(1.dp, colors.amber.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
          .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(
          text = if (ctrl.kind == "cancel") {
            if (isZh) "停止会话尚未收到确认" else "Stop request unconfirmed"
          } else {
            if (isZh) "拒绝审批尚未收到确认" else "Rejection unconfirmed"
          },
          style = MaterialTheme.typography.bodySmall,
          color = colors.amber,
          modifier = Modifier.weight(1f),
        )
        TextButton(onClick = { onDismissPendingControl(ctrl.requestId) }, modifier = Modifier.heightIn(min = 36.dp)) {
          Text(if (isZh) "忽略" else "Dismiss", color = colors.muted)
        }
        TextButton(onClick = { onRetryPendingControl(ctrl) }, modifier = Modifier.heightIn(min = 36.dp)) {
          Text(if (isZh) "重试" else "Retry", color = colors.accentInk)
        }
      }
    }

    HorizontalDivider(color = colors.line)

    if (state.codeSubView == CodeSubView.SESSIONS) {
      SessionsGroupedList(
        state = state,
        onSelectSession = onSelectSession,
        onSelectProject = onSelectProject,
        onPinProject = onPinProject,
        onTogglePin = onTogglePin,
        onToggleArchive = onToggleArchive,
        onRequestRename = { renameTarget = it },
        onRequestDelete = { deleteTarget = it },
        onMarkUnread = onMarkUnread,
        onToggleShowArchived = onToggleShowArchived,
        onToggleShelfCollapsed = onToggleShelfCollapsed,
        onToggleTeamCollapsed = onToggleTeamCollapsed,
        onPrefetchSessions = onPrefetchSessions,
      )
    } else {
      WorkBoardView(
        state = state,
        onToggleTodoDone = onToggleTodoDone,
        onInspectTodo = { inspectedWorkItem = it },
        onStartFromTodo = { item ->
          selectedWorkItemForStart = item
          newSessionSheetOpen = true
        },
        onOpenLinkedSession = { sid -> onSelectSession(sid, null) },
        onResolveProposal = onResolveProposal,
      )
    }
  }

  if (notificationsSheetOpen) {
    NotificationCenterBottomSheet(
      items = state.notifications,
      isZh = isZh,
      onOpenItem = { item ->
        notificationsSheetOpen = false
        if (item.projectId != null) onSelectProject(item.projectId)
        else if (item.agentId != null) onOpenAgentFromNotification(item.agentId)
        else if (item.sessionId != null) onSelectSession(item.sessionId, "waiting")
        else onSelectSubView(CodeSubView.BOARD)
      },
      onDismiss = { notificationsSheetOpen = false },
    )
  }

  if (newSessionSheetOpen) {
    NewSessionBottomSheet(
      state = state,
      seedWorkItem = selectedWorkItemForStart,
      readDraftCommands = readDraftCommands,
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

  inspectedWorkItem?.let { item ->
    WorkItemDetailBottomSheet(
      item = item,
      isZh = isZh,
      onSave = { title, prompt, note ->
        inspectedWorkItem = null
        onUpdateTodo(item, title, prompt, note)
      },
      onStartSession = {
        inspectedWorkItem = null
        selectedWorkItemForStart = item
        newSessionSheetOpen = true
      },
      onOpenSession = { sid ->
        inspectedWorkItem = null
        onSelectSession(sid, null)
      },
      onToggleDone = {
        inspectedWorkItem = null
        onToggleTodoDone(item)
      },
      onDismiss = { inspectedWorkItem = null },
    )
  }

  renameTarget?.let { target ->
    var titleText by rememberSaveable(target.id) { mutableStateOf(target.title) }
    AlertDialog(
      onDismissRequest = { renameTarget = null },
      title = { Text(if (isZh) "重命名会话" else "Rename Session") },
      text = {
        OutlinedTextField(
          value = titleText,
          onValueChange = { titleText = it },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
      },
      confirmButton = {
        TextButton(
          onClick = {
            val next = titleText.trim()
            renameTarget = null
            if (next.isNotEmpty()) onRenameSession(target.id, next)
          },
        ) {
          Text(if (isZh) "保存" else "Save")
        }
      },
      dismissButton = {
        TextButton(onClick = { renameTarget = null }) {
          Text(if (isZh) "取消" else "Cancel")
        }
      },
    )
  }

  deleteTarget?.let { target ->
    val sec = colors.lockedForSecuritySurface()
    AlertDialog(
      onDismissRequest = { deleteTarget = null },
      title = { Text(if (isZh) "删除会话？" else "Delete Session?", color = sec.ink) },
      text = {
        Text(
          text = if (isZh) "将从已连接 Mac 上永久移除「${target.title}」的 Latch 会话记录。" else "Permanently delete \"${target.title}\" on your Mac.",
          color = sec.ink2,
        )
      },
      confirmButton = {
        TextButton(
          onClick = {
            val id = target.id
            deleteTarget = null
            onDeleteSession(id)
          },
        ) {
          Text(if (isZh) "删除" else "Delete", color = sec.red)
        }
      },
      dismissButton = {
        TextButton(onClick = { deleteTarget = null }) {
          Text(if (isZh) "取消" else "Cancel", color = sec.muted)
        }
      },
    )
  }
}

@Composable
private fun SegmentPill(
  label: String,
  selected: Boolean,
  tag: String,
  modifier: Modifier = Modifier,
  onClick: () -> Unit,
) {
  val colors = LocalLatchColors.current
  Box(
    modifier = modifier
      .clip(RoundedCornerShape(8.dp))
      .background(if (selected) colors.card else Color.Transparent)
      .then(
        if (selected) Modifier.border(0.5.dp, colors.lineStrong, RoundedCornerShape(8.dp)) else Modifier,
      )
      .clickable(onClick = onClick)
      .heightIn(min = 38.dp)
      .padding(horizontal = 12.dp, vertical = 7.dp)
      .testTag(tag),
    contentAlignment = Alignment.Center,
  ) {
    // Selection-invariant FontWeight.Medium so toggling tabs never shifts glyph widths!
    Text(
      text = label,
      style = MaterialTheme.typography.labelLarge,
      fontWeight = FontWeight.Medium,
      color = if (selected) colors.ink else colors.muted,
    )
  }
}

@Immutable
private data class ShelfRowEntry(
  val shelfId: String,
  val session: SessionSummaryItem,
  val isTeamChild: Boolean = false,
  val isLastTeamChild: Boolean = false,
)

@Immutable
private data class InboxShelfModel(
  val id: String,
  val title: String,
  val accentHeader: Boolean = false,
  val amberHeader: Boolean = false,
  val collapsible: Boolean = false,
  val count: Int,
  val rows: List<ShelfRowEntry>,
  val projectId: String? = null,
)

private fun buildInboxShelves(
  sessions: List<SessionSummaryItem>,
  projects: List<Pair<String, String>>,
  query: String,
  showArchived: Boolean,
  collapsedTeams: Set<String>,
  isZh: Boolean,
): Pair<List<InboxShelfModel>, Int> {
  val q = query.trim().lowercase()
  val archivedTotal = sessions.count { it.archived && it.customAgentId == null }
  val eligible = sessions.filter { s ->
    s.archived == showArchived &&
      s.customAgentId == null &&
      (q.isEmpty() || s.title.lowercase().contains(q) || s.projectName.lowercase().contains(q) || s.harnessId.lowercase().contains(q))
  }
  if (eligible.isEmpty() && (projects.isEmpty() || showArchived)) return emptyList<InboxShelfModel>() to archivedTotal

  val membersByLead = eligible.filter { it.parentTeamLeadId != null }.groupBy { it.parentTeamLeadId!! }
  val leadIdsInList = eligible.map { it.id }.toSet()

  fun expandWithTeamChildren(shelfId: String, roots: List<SessionSummaryItem>): List<ShelfRowEntry> {
    val out = ArrayList<ShelfRowEntry>(roots.size + 4)
    for (root in roots) {
      if (root.parentTeamLeadId != null && root.parentTeamLeadId in leadIdsInList) continue
      out.add(ShelfRowEntry(shelfId = shelfId, session = root))
      val children = membersByLead[root.id].orEmpty()
      if (children.isNotEmpty() && root.id !in collapsedTeams) {
        children.forEachIndexed { idx, child ->
          out.add(
            ShelfRowEntry(
              shelfId = shelfId,
              session = child,
              isTeamChild = true,
              isLastTeamChild = idx == children.lastIndex,
            ),
          )
        }
      }
    }
    return out
  }

  if (showArchived) {
    val rows = expandWithTeamChildren("archived", eligible)
    return listOf(
      InboxShelfModel(
        id = "archived",
        title = if (isZh) "已归档会话" else "Archived",
        count = rows.size,
        rows = rows,
      ),
    ) to archivedTotal
  }

  val shelves = ArrayList<InboxShelfModel>()
  val waiting = eligible.filter { it.waitKind != null }
  if (waiting.isNotEmpty()) {
    val rows = expandWithTeamChildren("waiting", waiting)
    shelves.add(
      InboxShelfModel(
        id = "waiting",
        title = if (isZh) "等你处理" else "Waiting on You",
        amberHeader = true,
        count = waiting.size,
        rows = rows,
      ),
    )
  }

  val pinned = eligible.filter { it.waitKind == null && it.pinned }
  if (pinned.isNotEmpty()) {
    val rows = expandWithTeamChildren("pinned", pinned)
    shelves.add(
      InboxShelfModel(
        id = "pinned",
        title = if (isZh) "置顶" else "Pinned",
        collapsible = true,
        count = pinned.size,
        rows = rows,
      ),
    )
  }

  val running = eligible.filter { it.waitKind == null && !it.pinned && it.status == "running" }
  if (running.isNotEmpty()) {
    val rows = expandWithTeamChildren("running", running)
    shelves.add(
      InboxShelfModel(
        id = "running",
        title = if (isZh) "运行中" else "Running",
        accentHeader = true,
        count = running.size,
        rows = rows,
      ),
    )
  }

  val rest = eligible.filter { it.waitKind == null && !it.pinned && it.status != "running" }
  val unassignedLabel = if (isZh) "对话" else "Conversations"
  val saved = projects.filter { it.first != "default" }.distinctBy { it.first }
  val grouped = rest.groupBy { it.workspaceId?.takeUnless { id -> id == "default" } }
  val known = saved.mapTo(HashSet()) { it.first }
  for ((projectId, name) in saved) {
    val list = grouped[projectId].orEmpty()
    if (list.isEmpty() && (showArchived || (q.isNotEmpty() && !name.lowercase().contains(q)))) continue
    val shelfId = "project:" + projectId
    shelves.add(InboxShelfModel(
      id = shelfId, title = name, projectId = projectId, collapsible = list.isNotEmpty(), count = list.size,
      rows = expandWithTeamChildren(shelfId, list),
    ))
  }
  for ((projectId, list) in grouped) {
    if (projectId != null && projectId in known) continue
    val name = if (projectId == null) unassignedLabel else list.first().projectName
    val shelfId = "unlisted:" + (projectId ?: "default")
    shelves.add(InboxShelfModel(
      id = shelfId, title = name, collapsible = true, count = list.size, rows = expandWithTeamChildren(shelfId, list),
    ))
  }
  return shelves to archivedTotal
}

@Composable
private fun SessionsGroupedList(
  state: LatchUiState,
  onSelectProject: (String) -> Unit,
  onPinProject: (String) -> Unit,
  onSelectSession: (String, String?) -> Unit,
  onTogglePin: (SessionSummaryItem) -> Unit,
  onToggleArchive: (SessionSummaryItem) -> Unit,
  onRequestRename: (SessionSummaryItem) -> Unit,
  onRequestDelete: (SessionSummaryItem) -> Unit,
  onMarkUnread: (String) -> Unit,
  onToggleShowArchived: () -> Unit,
  onToggleShelfCollapsed: (String) -> Unit,
  onToggleTeamCollapsed: (String) -> Unit,
  onPrefetchSessions: (List<String>) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val (shelves, archivedCount) = remember(
    state.sessions,
    state.availableProjects,
    state.searchQuery,
    state.showArchivedSessions,
    state.collapsedTeams,
    isZh,
  ) {
    buildInboxShelves(
      sessions = state.sessions,
      projects = state.availableProjects,
      query = state.searchQuery,
      showArchived = state.showArchivedSessions,
      collapsedTeams = state.collapsedTeams,
      isZh = isZh,
    )
  }

  val pinnedProjects = remember(state.projectPins, state.availableProjects) {
    val names = state.availableProjects.toMap()
    state.projectPins.orEmpty().mapNotNull { id -> names[id]?.let { id to it } }
  }
  val listState = rememberLazyListState()
  val topVisibleSessionIds by remember(shelves) {
    derivedStateOf {
      shelves.flatMap { it.rows }.map { it.session.id }.distinct().take(4)
    }
  }
  LaunchedEffect(topVisibleSessionIds, state.contentWindowOpen) {
    if (state.contentWindowOpen && topVisibleSessionIds.isNotEmpty()) {
      onPrefetchSessions(topVisibleSessionIds)
    }
  }

  if (shelves.isEmpty()) {
    Column(
      modifier = Modifier.fillMaxSize().padding(32.dp),
      verticalArrangement = Arrangement.Center,
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      Text(
        text = if (state.showArchivedSessions) {
          if (isZh) "暂无已归档会话" else "No archived sessions"
        } else {
          if (isZh) "暂无匹配的活跃会话，点右上角「+ 新会话」开始编码。" else "No active sessions yet. Tap + New to start."
        },
        style = MaterialTheme.typography.bodyMedium,
        color = colors.muted,
      )
      if (state.showArchivedSessions || archivedCount > 0) {
        Spacer(Modifier.height(12.dp))
        OutlinedButton(onClick = onToggleShowArchived) {
          Text(
            text = if (state.showArchivedSessions) (if (isZh) "返回活跃会话" else "Back to Active")
            else (if (isZh) "查看已归档 ($archivedCount)" else "Archived ($archivedCount)"),
            color = colors.ink,
          )
        }
      }
    }
    return
  }

  LazyColumn(
    state = listState,
    modifier = Modifier
      .fillMaxSize()
      .testTag("sessions_lazy_list"),
    contentPadding = PaddingValues(vertical = 6.dp),
  ) {
    val filtering = state.searchQuery.isNotBlank()
    val pinIndex = if (shelves.firstOrNull()?.id == "waiting") 1 else 0
    shelves.forEachIndexed { index, shelf ->
      if (!filtering && !state.showArchivedSessions && pinnedProjects.isNotEmpty() && index == pinIndex) {
        item(key = "project_shortcuts") {
          ProjectShortcuts(pinnedProjects, state.projectId, isZh, onSelectProject)
        }
      }
      val collapsed = !filtering && shelf.collapsible && shelf.id in state.collapsedShelves
      item(key = "hdr_${shelf.id}", contentType = "shelf_header") {
        val hdrColor = when {
          shelf.amberHeader -> colors.amber
          shelf.accentHeader -> colors.accentInk
          else -> colors.muted
        }
        ShelfHeaderRow(
          title = shelf.title,
          count = shelf.count,
          color = hdrColor,
          collapsible = shelf.collapsible && !filtering,
          collapsed = collapsed,
          onToggle = { onToggleShelfCollapsed(shelf.id) },
          onOpen = shelf.projectId?.let { id -> { onSelectProject(id) } },
          onPin = shelf.projectId?.takeIf { state.projectPins != null }?.let { id -> { onPinProject(id) } },
          pinned = shelf.projectId in state.projectPins.orEmpty(),
          pinEnabled = !state.projectPinBusy && state.connectionState in listOf("direct", "relay"),
          waiting = state.projectLeads[shelf.projectId]?.waiting == true,
          current = shelf.projectId != null && shelf.projectId == state.projectId,
          isZh = isZh,
        )
      }
      if (!collapsed) {
        items(
          items = shelf.rows,
          key = { "${it.shelfId}_${it.session.id}" },
          contentType = { "session_row" },
        ) { entry ->
          val isSelected = state.projectId == null && entry.session.id == state.selectedSessionId &&
            (state.selectedShelfId == null || state.selectedShelfId == entry.shelfId)
          SessionRowCard(
            entry = entry,
            selected = isSelected,
            teamCollapsed = entry.session.id in state.collapsedTeams,
            isZh = isZh,
            onSelect = { sid -> onSelectSession(sid, entry.shelfId) },
            onToggleTeam = { onToggleTeamCollapsed(entry.session.id) },
            onTogglePin = onTogglePin,
            onToggleArchive = onToggleArchive,
            onRequestRename = onRequestRename,
            onRequestDelete = onRequestDelete,
            onMarkUnread = onMarkUnread,
          )
        }
      }
    }

    if (archivedCount > 0 || state.showArchivedSessions) {
      item(key = "footer_archived_switch") {
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp),
          horizontalArrangement = Arrangement.Center,
        ) {
          TextButton(onClick = onToggleShowArchived, modifier = Modifier.heightIn(min = 40.dp)) {
            Text(
              text = if (state.showArchivedSessions) (if (isZh) "← 返回当前会话" else "← Active Sessions")
              else (if (isZh) "已归档会话 ($archivedCount)" else "Archived ($archivedCount)"),
              style = MaterialTheme.typography.labelLarge,
              color = colors.muted,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun ProjectShortcuts(projects: List<Pair<String, String>>, current: String?, isZh: Boolean, open: (String) -> Unit) {
  val colors = LocalLatchColors.current
  Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 6.dp)) {
    Text(if (isZh) "置顶项目" else "Pinned projects", color = colors.muted, style = MaterialTheme.typography.labelMedium,
      modifier = Modifier.padding(start = 16.dp, bottom = 4.dp))
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      for ((id, title) in projects) {
        Row(
          Modifier.clip(RoundedCornerShape(12.dp)).background(if (current == id) colors.rowSelectedFill else colors.sunken)
            .clickable { open(id) }.semantics { selected = current == id; contentDescription = (if (isZh) "打开置顶项目 " else "Open pinned project ") + title }
            .heightIn(min = 48.dp).padding(horizontal = 12.dp),
          verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          ProjectPin(true, colors.ink)
          Text(title, style = MaterialTheme.typography.titleSmall, color = colors.ink, maxLines = 1,
            overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 180.dp))
        }
      }
    }
  }
}

@Composable
private fun ProjectPin(pinned: Boolean, color: Color) {
  Canvas(Modifier.size(18.dp)) {
    val u = size.minDimension / 18f
    val pin = Path().apply {
      moveTo(4.5f*u, 2*u); lineTo(13.5f*u, 2*u); lineTo(12*u, 4*u); lineTo(12*u, 8*u)
      lineTo(15*u, 11.5f*u); lineTo(3*u, 11.5f*u); lineTo(6*u, 8*u); lineTo(6*u, 4*u); close()
    }
    if (pinned) drawPath(pin, color)
    drawPath(pin, color, style = Stroke(1.3f*u))
    drawLine(color, Offset(9*u, 12*u), Offset(9*u, 16*u), 1.4f*u, cap = StrokeCap.Round)
  }
}

@Composable
private fun ShelfHeaderRow(
  title: String,
  count: Int,
  color: Color,
  collapsible: Boolean,
  collapsed: Boolean,
  onToggle: () -> Unit,
  onOpen: (() -> Unit)? = null,
  onPin: (() -> Unit)? = null,
  pinned: Boolean = false,
  pinEnabled: Boolean = false,
  waiting: Boolean = false,
  current: Boolean = false,
  isZh: Boolean = true,
) {
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .then(if (current) Modifier.padding(horizontal = 8.dp).clip(RoundedCornerShape(12.dp))
        .background(LocalLatchColors.current.rowSelectedFill) else Modifier)
      .then(if (collapsible && onOpen == null) Modifier.clickable(onClick = onToggle) else Modifier)
      .padding(horizontal = if (onOpen != null && collapsible) 4.dp else 16.dp, vertical = if (onOpen == null) 6.dp else 0.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (collapsible) {
      Icon(
        imageVector = if (collapsed) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Filled.KeyboardArrowDown,
        contentDescription = if (onOpen == null) null else if (isZh) (if (collapsed) "展开" else "折叠") + title else (if (collapsed) "Expand " else "Collapse ") + title,
        tint = color,
        modifier = if (onOpen != null) Modifier.size(48.dp).clickable(onClick = onToggle).padding(14.dp) else Modifier.size(16.dp),
      )
      Spacer(Modifier.width(3.dp))
    }
    Row(
      modifier = Modifier.weight(1f).then(if (onOpen != null) Modifier.clickable(onClick = onOpen)
        .heightIn(min = 48.dp).semantics {
          selected = current
          contentDescription = (if (isZh) "打开项目 " else "Open project ") + title
        } else Modifier),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(
        text = if (onOpen == null) "$title ($count)" else title,
        style = if (onOpen == null) MaterialTheme.typography.labelMedium else MaterialTheme.typography.titleSmall,
        color = if (onOpen == null) color else LocalLatchColors.current.ink,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f, fill = false),
      )
      if (onOpen != null) Text(
        text = if (waiting) (if (isZh) "等你处理" else "Action")
          else if (isZh) "$count 个会话" else if (count == 1) "1 session" else "$count sessions",
        style = MaterialTheme.typography.labelSmall, color = if (waiting) LocalLatchColors.current.amber else color,
        modifier = Modifier.padding(horizontal = 8.dp),
      )
    }
    if (onPin != null) {
      val action = if (isZh) (if (pinned) "取消置顶项目 " else "置顶项目 ") else if (pinned) "Unpin project " else "Pin project "
      IconButton(onClick = onPin, enabled = pinEnabled, modifier = Modifier.size(48.dp).semantics { contentDescription = action + title }) {
        val palette = LocalLatchColors.current
        ProjectPin(pinned, if (!pinEnabled) palette.faint else if (pinned) palette.ink else palette.muted)
      }
    }
  }
}

@Composable
private fun SessionRowCard(
  entry: ShelfRowEntry,
  selected: Boolean,
  teamCollapsed: Boolean,
  isZh: Boolean,
  onSelect: (String) -> Unit,
  onToggleTeam: () -> Unit,
  onTogglePin: (SessionSummaryItem) -> Unit,
  onToggleArchive: (SessionSummaryItem) -> Unit,
  onRequestRename: (SessionSummaryItem) -> Unit,
  onRequestDelete: (SessionSummaryItem) -> Unit,
  onMarkUnread: (String) -> Unit,
) {
  val session = entry.session
  val colors = LocalLatchColors.current
  var menuOpen by remember { mutableStateOf(false) }
  val needsAttention = session.waitKind != null || session.status == "failed"

  Row(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 8.dp, vertical = 2.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    // Team hierarchy curved branch connector (`TeamBranch` in `InboxView.swift:608-641`)
    if (entry.isTeamChild) {
      val branchColor = colors.lineStrong
      Canvas(modifier = Modifier.width(24.dp).height(52.dp)) {
        val x = size.width * 0.45f
        val midY = size.height * 0.5f
        drawLine(
          color = branchColor,
          start = Offset(x, 0f),
          end = Offset(x, if (entry.isLastTeamChild) midY - 6f else size.height),
          strokeWidth = 1.4.dp.toPx(),
          cap = StrokeCap.Round,
        )
        val curve = Path().apply {
          moveTo(x, midY - 6f)
          quadraticTo(x, midY, size.width - 2f, midY)
        }
        drawPath(curve, branchColor, style = Stroke(width = 1.4.dp.toPx(), cap = StrokeCap.Round))
      }
    }

    LatchListRowPill(
      selected = selected,
      onClick = { onSelect(session.id) },
      cornerRadius = 12.dp,
      attentionBorder = if (session.waitKind != null) colors.amber.copy(alpha = 0.45f) else null,
      modifier = Modifier
        .weight(1f)
        .heightIn(min = 56.dp)
        .testTag("session_row_${session.id}"),
    ) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(start = 12.dp, end = 6.dp, top = 9.dp, bottom = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        // Bundled engine brand mark + optional unread accent dot
        Box(modifier = Modifier.size(24.dp), contentAlignment = Alignment.Center) {
          EngineTile(harnessId = session.harnessId, size = 18.dp)
          if (session.unread && session.waitKind == null) {
            Box(
              modifier = Modifier
                .align(Alignment.TopEnd)
                .size(7.dp)
                .clip(CircleShape)
                .background(colors.accent),
            )
          }
        }

        Spacer(Modifier.width(10.dp))

        Column(modifier = Modifier.weight(1f)) {
          Row(verticalAlignment = Alignment.CenterVertically) {
            // Selection-invariant font weight: depends ONLY on `needsAttention || session.unread`, NEVER on `selected`!
            Text(
              text = session.title,
              style = MaterialTheme.typography.bodyMedium,
              fontWeight = if (needsAttention || session.unread) FontWeight.Medium else FontWeight.Normal,
              color = colors.ink,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f),
            )
            if (session.background > 0) Icon(Icons.Outlined.Layers, BackgroundWork.words(session.background, isZh),
              Modifier.padding(start = 6.dp).size(14.dp), colors.muted)
            if (session.relativeTime.isNotEmpty()) {
              Spacer(Modifier.width(6.dp))
              Text(
                text = session.relativeTime,
                style = MaterialTheme.typography.labelSmall,
                color = colors.faint,
              )
            }
          }
          Spacer(Modifier.height(3.dp))
          Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            val statusBadge: Triple<String, Color, Color>? = when {
              session.waitKind == "approval" -> Triple(if (isZh) "待审批" else "Approval", colors.amber, colors.amberSoft)
              session.waitKind == "question" -> Triple(if (isZh) "待回答" else "Question", colors.amber, colors.amberSoft)
              session.status == "running" -> Triple(session.phaseLabel ?: (if (isZh) "运行中" else "Running"), colors.accentInk, colors.accentSoft)
              session.status == "failed" -> Triple(if (isZh) "失败" else "Failed", colors.red, colors.redSoft)
              session.reviewShortcutCount > 0 -> Triple(
                if (isZh) "复核 ${session.reviewShortcutCount} 处改动" else "Review ${session.reviewShortcutCount}",
                colors.accentInk,
                colors.contentChipWash,
              )
              else -> null
            }
            if (statusBadge != null) {
              Text(
                text = statusBadge.first,
                style = MaterialTheme.typography.labelMedium,
                color = statusBadge.second,
                modifier = Modifier
                  .clip(RoundedCornerShape(5.dp))
                  .background(statusBadge.third)
                  .padding(horizontal = 6.dp, vertical = 1.dp),
              )
            }
            Text(
              text = "${engineDisplayName(session.harnessId)} · ${session.projectName}",
              style = MaterialTheme.typography.bodySmall,
              color = colors.muted,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f, fill = false),
            )
            session.originAppTitle?.let { appName ->
              Text(
                text = if (isZh) "来自 $appName" else "via $appName",
                style = MaterialTheme.typography.labelSmall,
                color = colors.faint,
                maxLines = 1,
              )
            }
            if (session.isTeamLead && session.teamMemberCount > 0) {
              Row(
                modifier = Modifier
                  .clip(RoundedCornerShape(999.dp))
                  .background(colors.sunken)
                  .border(0.5.dp, colors.lineStrong, RoundedCornerShape(999.dp))
                  .clickable { onToggleTeam() }
                  .padding(horizontal = 7.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text(
                  text = "${session.teamMemberCount} ${if (isZh) "成员" else "members"}",
                  style = MaterialTheme.typography.labelSmall,
                  color = colors.ink2,
                )
                Icon(
                  imageVector = if (teamCollapsed) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Filled.KeyboardArrowDown,
                  contentDescription = null,
                  tint = colors.muted,
                  modifier = Modifier.size(13.dp),
                )
              }
            }
          }
        }

        Box {
          TextButton(
            onClick = { menuOpen = true },
            modifier = Modifier
              .size(40.dp)
              .testTag("session_more_${session.id}"),
          ) {
            Text("⋯", color = colors.muted)
          }
          DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            DropdownMenuItem(
              text = { Text(if (session.pinned) (if (isZh) "取消置顶" else "Unpin") else (if (isZh) "置顶会话" else "Pin")) },
              onClick = {
                menuOpen = false
                onTogglePin(session)
              },
            )
            DropdownMenuItem(
              text = { Text(if (isZh) "重命名…" else "Rename…") },
              onClick = {
                menuOpen = false
                onRequestRename(session)
              },
            )
            if (!session.unread) {
              DropdownMenuItem(
                text = { Text(if (isZh) "标为未读" else "Mark Unread") },
                onClick = {
                  menuOpen = false
                  onMarkUnread(session.id)
                },
              )
            }
            DropdownMenuItem(
              text = { Text(if (session.archived) (if (isZh) "取消归档" else "Unarchive") else (if (isZh) "归档会话" else "Archive")) },
              onClick = {
                menuOpen = false
                onToggleArchive(session)
              },
            )
            DropdownMenuItem(
              text = { Text(if (isZh) "删除会话" else "Delete", color = colors.red) },
              onClick = {
                menuOpen = false
                onRequestDelete(session)
              },
            )
          }
        }
      }
    }
  }
}

@Composable
private fun WorkBoardView(
  state: LatchUiState,
  onToggleTodoDone: (WorkBoardItem) -> Unit,
  onInspectTodo: (WorkBoardItem) -> Unit,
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
  val filtered = remember(state.workItems, q) {
    state.workItems.filter { item ->
      q.isEmpty() || item.title.lowercase().contains(q) || item.tags.any { it.lowercase().contains(q) }
    }
  }

  Column(modifier = Modifier.fillMaxSize()) {
    if (state.workProposals.isNotEmpty()) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 8.dp)
          .clip(RoundedCornerShape(12.dp))
          .background(colors.amberSoft)
          .heightIn(max = 224.dp)
          .verticalScroll(rememberScrollState())
          .border(1.dp, colors.amber.copy(alpha = 0.45f), RoundedCornerShape(12.dp))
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
            if (prop.review != null) {
              TextButton(onClick = { onResolveProposal(prop, true) }) {
                Text(if (isZh) "审阅" else "Review")
              }
              return@Row
            }
            TextButton(onClick = { onResolveProposal(prop, false) }, modifier = Modifier.heightIn(min = 40.dp)) {
              Text(if (isZh) "忽略" else "Dismiss", color = colors.muted)
            }
            Button(
              onClick = { onResolveProposal(prop, true) },
              colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas),
              modifier = Modifier.heightIn(min = 40.dp),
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
              .width(272.dp)
              .fillMaxHeight()
              .clip(RoundedCornerShape(14.dp))
              .background(colors.sunken)
              .border(1.dp, colors.line, RoundedCornerShape(14.dp))
              .padding(10.dp),
          ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
              Text(colLabel, style = MaterialTheme.typography.titleSmall, color = colors.ink, modifier = Modifier.weight(1f))
              Text(colItems.size.toString(), style = MaterialTheme.typography.labelMedium, color = colors.muted)
            }
            Spacer(Modifier.height(8.dp))
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
              items(colItems, key = { it.id }) { item ->
                WorkItemCard(item, isZh, onInspectTodo, onToggleTodoDone, onStartFromTodo, onOpenLinkedSession)
              }
            }
          }
        }
      }
    } else {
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
              .background(if (selected) colors.ink else colors.sunken)
              .border(1.dp, if (selected) colors.ink else colors.line, RoundedCornerShape(18.dp))
              .clickable { activeColumn = colKey }
              .heightIn(min = 38.dp)
              .padding(horizontal = 14.dp, vertical = 7.dp)
              .testTag("board_capsule_$colKey"),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = "$colLabel $count",
              style = MaterialTheme.typography.labelLarge,
              fontWeight = FontWeight.Medium,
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
          WorkItemCard(item, isZh, onInspectTodo, onToggleTodoDone, onStartFromTodo, onOpenLinkedSession)
        }
      }
    }
  }
}

@Composable
private fun WorkItemCard(
  item: WorkBoardItem,
  isZh: Boolean,
  onInspect: (WorkBoardItem) -> Unit,
  onToggleDone: (WorkBoardItem) -> Unit,
  onStart: (WorkBoardItem) -> Unit,
  onOpenSession: (String) -> Unit,
) {
  val colors = LocalLatchColors.current
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(12.dp))
      .background(colors.raised)
      .border(1.dp, colors.line, RoundedCornerShape(12.dp))
      .clickable { onInspect(item) }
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
    if (item.tags.isNotEmpty() || item.commitsCount > 0) {
      Spacer(Modifier.height(6.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        item.tags.take(3).forEach { tag ->
          Text(
            text = "#$tag",
            style = MaterialTheme.typography.labelSmall,
            color = colors.muted,
            modifier = Modifier
              .clip(RoundedCornerShape(4.dp))
              .background(colors.sunken)
              .padding(horizontal = 6.dp, vertical = 2.dp),
          )
        }
        if (item.commitsCount > 0) {
          Text(
            text = "${item.commitsCount} commits",
            style = MaterialTheme.typography.labelSmall,
            color = colors.accentInk,
          )
        }
      }
    }
    Spacer(Modifier.height(8.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      if (item.sessionIds.isNotEmpty()) {
        OutlinedButton(
          onClick = { onOpenSession(item.sessionIds.first()) },
          modifier = Modifier.heightIn(min = 38.dp),
        ) {
          Text(if (isZh) "打开会话 (${item.sessionIds.size})" else "Open Session", color = colors.ink)
        }
      } else {
        OutlinedButton(
          onClick = { onStart(item) },
          modifier = Modifier.heightIn(min = 38.dp),
        ) {
          Text(if (isZh) "发起会话" else "Start Session", color = colors.accentInk)
        }
      }
      TextButton(
        onClick = { onToggleDone(item) },
        modifier = Modifier.heightIn(min = 38.dp),
      ) {
        Text(
          text = if (item.column == "done") (if (isZh) "重新打开" else "Reopen") else (if (isZh) "标记完成" else "Mark Done"),
          color = colors.muted,
        )
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NotificationCenterBottomSheet(
  items: List<NotificationBellItem>,
  isZh: Boolean,
  onOpenItem: (NotificationBellItem) -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised, shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) {
      Text(
        text = if (isZh) "待处理通知 (${items.size})" else "Notifications (${items.size})",
        style = MaterialTheme.typography.titleMedium,
        color = colors.ink,
      )
      Spacer(Modifier.height(10.dp))
      if (items.isEmpty()) {
        Text(
          text = if (isZh) "当前没有等待审批、提问或失败的会话。" else "All caught up — nothing waiting on you.",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.muted,
          modifier = Modifier.padding(vertical = 20.dp),
        )
      } else {
        LazyColumn(
          modifier = Modifier.heightIn(max = 380.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          items(items, key = { it.id }) { item ->
            val toneColor = if (item.tone == "failed") colors.red else colors.amber
            Row(
              modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.sunken)
                .border(1.dp, toneColor.copy(alpha = 0.4f), RoundedCornerShape(12.dp))
                .clickable { onOpenItem(item) }
                .padding(12.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(toneColor))
              Spacer(Modifier.width(10.dp))
              Column(modifier = Modifier.weight(1f)) {
                Text(item.title, style = MaterialTheme.typography.titleSmall, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(item.subtitle, style = MaterialTheme.typography.bodySmall, color = toneColor)
              }
              Text(if (isZh) "查看 →" else "Open →", style = MaterialTheme.typography.labelMedium, color = colors.ink2)
            }
          }
        }
      }
      Spacer(Modifier.height(16.dp))
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkItemDetailBottomSheet(
  item: WorkBoardItem,
  isZh: Boolean,
  onSave: (title: String, prompt: String, note: String) -> Unit,
  onStartSession: () -> Unit,
  onOpenSession: (String) -> Unit,
  onToggleDone: () -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  var title by rememberSaveable(item.id) { mutableStateOf(item.title) }
  var prompt by rememberSaveable(item.id) { mutableStateOf(item.prompt) }
  var note by rememberSaveable(item.id) { mutableStateOf(item.note) }

  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised, shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) {
      Text(if (isZh) "待办详情与证据" else "Work Item Detail", style = MaterialTheme.typography.titleMedium, color = colors.ink)
      Spacer(Modifier.height(10.dp))
      OutlinedTextField(
        value = title,
        onValueChange = { title = it },
        label = { Text(if (isZh) "标题" else "Title") },
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(8.dp))
      OutlinedTextField(
        value = prompt,
        onValueChange = { prompt = it },
        label = { Text(if (isZh) "执行说明 / Prompt" else "Prompt") },
        minLines = 2,
        maxLines = 4,
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(8.dp))
      OutlinedTextField(
        value = note,
        onValueChange = { note = it },
        label = { Text(if (isZh) "进展备注 / 验收证据" else "Notes & Evidence") },
        minLines = 2,
        maxLines = 4,
        modifier = Modifier.fillMaxWidth(),
      )
      if (item.sessionIds.isNotEmpty()) {
        Spacer(Modifier.height(10.dp))
        Text(
          text = if (isZh) "关联会话 (${item.sessionIds.size})" else "Linked Sessions (${item.sessionIds.size})",
          style = MaterialTheme.typography.labelMedium,
          color = colors.muted,
        )
        Spacer(Modifier.height(4.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          item.sessionIds.take(3).forEachIndexed { idx, sid ->
            OutlinedButton(onClick = { onOpenSession(sid) }, modifier = Modifier.heightIn(min = 38.dp)) {
              Text(if (isZh) "会话 #${idx + 1}" else "Session #${idx + 1}", color = colors.accentInk)
            }
          }
        }
      }
      Spacer(Modifier.height(14.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = onStartSession, modifier = Modifier.weight(1f).heightIn(min = 44.dp)) {
          Text(if (isZh) "新开会话" else "Start Session", color = colors.ink)
        }
        OutlinedButton(onClick = onToggleDone, modifier = Modifier.heightIn(min = 44.dp)) {
          Text(if (item.column == "done") (if (isZh) "重开" else "Reopen") else (if (isZh) "完成" else "Done"), color = colors.muted)
        }
        Button(
          onClick = { onSave(title, prompt, note) },
          colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas),
          modifier = Modifier.weight(1f).heightIn(min = 44.dp),
        ) {
          Text(if (isZh) "保存" else "Save")
        }
      }
      Spacer(Modifier.height(16.dp))
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun NewSessionBottomSheet(
  state: LatchUiState,
  seedWorkItem: WorkBoardItem?,
  initialProjectId: String? = null,
  /** A session to start beside: its project and Harness are chosen first. */
  near: SessionSummaryItem? = null,
  initialPrompt: String? = null,
  readDraftCommands: (suspend (DraftCommandTarget) -> DraftCommands?)? = null,
  onPrompt: ((String) -> Unit)? = null,
  onDismiss: () -> Unit,
  onCreate: (prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean, workItemId: String?) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var field by remember(seedWorkItem?.id, initialProjectId, state.activeHostId) {
    val text = seedWorkItem?.prompt?.ifBlank { seedWorkItem.title } ?: initialPrompt ?: if (initialProjectId != null) "" else state.drafts["new"].orEmpty()
    mutableStateOf(TextFieldValue(text, TextRange(text.length)))
  }
  val prompt = field.text
  fun edit(next: TextFieldValue) {
    if (field.text != next.text) onPrompt?.invoke(next.text)
    field = next
  }
  var selectedHarness by rememberSaveable(state.activeHostId, initialProjectId, near?.id) {
    mutableStateOf(listOf(near?.harnessId, state.projectAccess?.harness).firstOrNull { it in state.availableHarnesses }
      ?: state.availableHarnesses.firstOrNull() ?: "standard")
  }
  var selectedWorkspaceId by rememberSaveable(state.activeHostId, initialProjectId, seedWorkItem?.id, near?.id) {
    mutableStateOf(initialProjectId ?: seedWorkItem?.projectId ?: near?.workspaceId ?: state.availableProjects.firstOrNull()?.first)
  }
  val missingProject = selectedWorkspaceId in state.unavailableProjects ||
    (selectedWorkspaceId != null && state.availableProjects.none { it.first == selectedWorkspaceId })
  val treeAvailable = !missingProject && selectedWorkspaceId != null && selectedWorkspaceId != "default"
  var useWorktree by rememberSaveable(state.activeHostId, initialProjectId, seedWorkItem?.id, selectedWorkspaceId) {
    mutableStateOf(treeAvailable && seedWorkItem?.newWorktree == true)
  }

  ModalBottomSheet(
    onDismissRequest = onDismiss, containerColor = colors.raised,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
  ) {
    val scroll = rememberScrollState()
    var editing by remember { mutableStateOf(false) }
    val viewport = with(LocalDensity.current) { scroll.viewportSize.toDp() }
    val compact = viewport > 0.dp && viewport < 400.dp
    val menuHeight = if (compact) (viewport - 150.dp).coerceIn(84.dp, 216.dp) else 216.dp
    val completing = readDraftCommands != null && !missingProject && field.selection.collapsed &&
      field.composition == null && SlashMatcher.token(field.text, field.selection.start) != null
    // Keep the prompt and submit button in view as the keyboard and command list resize the sheet.
    LaunchedEffect(editing, completing, scroll.maxValue) {
      if (editing || completing) scroll.scrollTo(scroll.maxValue)
    }
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .imePadding()
        .verticalScroll(scroll)
        .padding(horizontal = 20.dp, vertical = 12.dp),
    ) {
      Text(
        text = if (seedWorkItem != null) {
          if (isZh) "从待办发起会话：${seedWorkItem.title}" else "Start from Todo: ${seedWorkItem.title}"
        } else {
          if (isZh) "新建编码会话" else "New Coding Session"
        },
        style = MaterialTheme.typography.titleMedium,
        color = colors.ink,
      )
      Spacer(Modifier.height(12.dp))

      Text(if (isZh) "执行引擎 (Harness)" else "Harness", style = MaterialTheme.typography.labelMedium, color = colors.muted)
      Spacer(Modifier.height(6.dp))
      Row(
        modifier = Modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        state.availableHarnesses.forEach { h ->
          val sel = h == selectedHarness
          Row(
            modifier = Modifier
              .clip(RoundedCornerShape(10.dp))
              .background(if (sel) colors.rowSelectedFill else colors.sunken)
              .border(1.dp, if (sel) colors.ink else colors.line, RoundedCornerShape(10.dp))
              .clickable { selectedHarness = h }
              .heightIn(min = 40.dp)
              .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            EngineTile(harnessId = h, size = 16.dp)
            Text(engineDisplayName(h), style = MaterialTheme.typography.labelLarge, color = colors.ink)
          }
        }
      }

      if (state.availableProjects.isNotEmpty()) {
        Spacer(Modifier.height(10.dp))
        Text(if (isZh) "项目目录" else "Workspace", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          state.availableProjects.filter { initialProjectId == null || it.first == initialProjectId }.forEach { (id, name) ->
            val sel = id == selectedWorkspaceId
            Box(
              modifier = Modifier
                .clip(RoundedCornerShape(10.dp))
                .background(if (sel) colors.rowSelectedFill else colors.sunken)
                .border(1.dp, if (sel) colors.ink else colors.line, RoundedCornerShape(10.dp))
                .clickable { selectedWorkspaceId = id }
                .heightIn(min = 38.dp)
                .padding(horizontal = 12.dp, vertical = 7.dp),
              contentAlignment = Alignment.Center,
            ) {
              Text(name, style = MaterialTheme.typography.labelLarge, color = colors.ink)
            }
          }
        }
      }

      if (missingProject) {
        Text(
          if (initialProjectId != null) {
            if (isZh) "项目目录暂不可用，请在电脑上检查文件夹。" else "Project folder unavailable. Check the folder on the computer."
          } else if (isZh) "原项目已移除或暂不可用，请重新选择项目。" else "The original project is unavailable. Choose another project.",
          style = MaterialTheme.typography.bodySmall, color = colors.amber, modifier = Modifier.padding(top = 6.dp),
        )
      }
      Spacer(Modifier.height(10.dp))
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .clickable(enabled = treeAvailable) { useWorktree = !useWorktree }
          .heightIn(min = 44.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Checkbox(checked = useWorktree, enabled = treeAvailable, onCheckedChange = { useWorktree = it })
        Spacer(Modifier.width(6.dp))
        Text(
          text = if (isZh) "在新的 Git 工作树中运行" else "Use a new Git worktree",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
      }

      Spacer(Modifier.height(8.dp))
      if (completing) {
        DraftSlashSuggestions(state, field, selectedHarness, selectedWorkspaceId, useWorktree, menuHeight, readDraftCommands, ::edit)
      }
      OutlinedTextField(
        value = field,
        onValueChange = ::edit,
        label = { Text(if (isZh) "任务描述或第一条指令" else "Prompt") },
        minLines = if (compact) 1 else 3,
        maxLines = if (compact) 3 else 6,
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier
          .fillMaxWidth()
          .onFocusChanged { editing = it.isFocused }
          .testTag("new_session_prompt_input"),
      )

      Spacer(Modifier.height(if (compact) 8.dp else 14.dp))
      Button(
        onClick = { onCreate(prompt, selectedHarness, selectedWorkspaceId, useWorktree, seedWorkItem?.id) },
        enabled = prompt.isNotBlank() && !state.projectBusy && state.pendingWrite == null && selectedHarness in state.availableHarnesses &&
          !missingProject,
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        shape = RoundedCornerShape(999.dp),
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .testTag("new_session_submit_btn"),
      ) {
        Text(if (isZh) "开始会话" else "Start Session")
      }
      Spacer(Modifier.height(if (compact) 4.dp else 16.dp))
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

  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised, shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 20.dp, vertical = 12.dp),
    ) {
      Text(if (isZh) "新建看板待办" else "New Work Item", style = MaterialTheme.typography.titleMedium, color = colors.ink)
      Spacer(Modifier.height(10.dp))
      OutlinedTextField(
        value = title,
        onValueChange = { title = it },
        label = { Text(if (isZh) "待办标题" else "Title") },
        singleLine = true,
        modifier = Modifier.fillMaxWidth().testTag("new_todo_title_input"),
      )
      Spacer(Modifier.height(8.dp))
      OutlinedTextField(
        value = prompt,
        onValueChange = { prompt = it },
        label = { Text(if (isZh) "详细说明 / Agent 执行提示（可选）" else "Prompt (optional)") },
        minLines = 2,
        maxLines = 4,
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(8.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("high" to "高优", "mid" to "常规", "low" to "低优").forEach { (k, zh) ->
          val sel = priority == k
          OutlinedButton(
            onClick = { priority = k },
            modifier = Modifier.heightIn(min = 40.dp),
          ) {
            Text(if (isZh) zh else k.uppercase(), color = if (sel) colors.accentInk else colors.muted)
          }
        }
      }
      Spacer(Modifier.height(14.dp))
      Button(
        onClick = { onCreate(title, prompt, priority) },
        enabled = title.isNotBlank(),
        colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas),
        shape = RoundedCornerShape(999.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("new_todo_submit_btn"),
      ) {
        Text(if (isZh) "创建待办" else "Create")
      }
      Spacer(Modifier.height(16.dp))
    }
  }
}
