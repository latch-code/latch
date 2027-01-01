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
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.ProjectAgent
import codes.latch.android.model.ProjectRoom
import codes.latch.android.model.ProjectRoomPage
import codes.latch.android.model.RoomPost
import codes.latch.android.model.RoomRow
import codes.latch.android.model.foldRoom
import codes.latch.android.model.indexProjectRoomBatchAgents
import codes.latch.android.model.isProjectRoomGatherPost
import codes.latch.android.model.roomPlace
import codes.latch.android.model.roomRows
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.SecurityText
import codes.latch.core.ProjectRequests
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first

@Composable
internal fun ProjectRoomRow(room: ProjectRoom, state: LatchUiState, open: (ProjectRoom) -> Unit) {
  val colors = LocalLatchColors.current
  Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(colors.sunken)
    .clickable(role = Role.Button) { open(room) }.heightIn(min = 56.dp).padding(14.dp),
    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
    Icon(Icons.Outlined.Forum, null, tint = if (room.attention) colors.amber else colors.ink)
    Column(Modifier.weight(1f)) {
      Text(room.title, maxLines = 2, overflow = TextOverflow.Ellipsis, color = colors.ink, fontWeight = FontWeight.Medium)
      val project = state.availableProjects.firstOrNull { it.first == room.projectId }?.second
      if (project != null) Text(SecurityText.escapeSecurityText(project), maxLines = 1, overflow = TextOverflow.Ellipsis,
        style = MaterialTheme.typography.bodySmall, color = colors.muted)
    }
    val held = room.attentionKind == "limit" && room.decisions.isEmpty()
    if (held) Text(if (state.isZh) "等你继续" else "Waiting to continue", color = colors.amber)
    else if (room.attention) Text(if (state.isZh) "等你处理" else "Needs you", color = colors.amber)
    else if (room.active) Text(if (state.isZh) "正在回复" else "Replying", color = colors.muted)
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProjectRoomList(state: LatchUiState, rooms: List<ProjectRoom>, onDismiss: () -> Unit, open: (ProjectRoom) -> Unit) {
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = LocalLatchColors.current.raised) {
    LazyColumn(contentPadding = PaddingValues(18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      item { Text(if (state.isZh) "项目讨论室" else "Project discussions", style = MaterialTheme.typography.titleLarge) }
      items(rooms, key = { it.id }) { room -> ProjectRoomRow(room, state, open) }
    }
  }
}

/** A quiet line at the start edge marks an opened step at its own place. */
private fun Modifier.stepLine(color: Color): Modifier = drawBehind {
  val width = 2.dp.toPx()
  drawRect(color, topLeft = Offset(if (layoutDirection == LayoutDirection.Ltr) 0f else size.width - width, 0f), size = Size(width, size.height))
}.padding(start = 12.dp)

@Composable
private fun RoomFoldRow(row: RoomRow.Fold, recipients: List<ProjectAgent>, zh: Boolean, toggle: () -> Unit) {
  val colors = LocalLatchColors.current
  val fold = row.fold
  val names = fold.speakers.mapNotNull { speaker -> speaker.name ?: recipients.firstOrNull { it.id == speaker.id }?.name }
  val steps = if (zh) "经过 ${fold.steps} 步协作" else "${fold.steps} collaboration steps"
  Row(
    Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp))
      .toggleable(value = row.open, role = Role.Button) { toggle() }
      .semantics {
        stateDescription = if (row.open) (if (zh) "已展开" else "Expanded") else if (zh) "已收起" else "Collapsed"
      }
      .heightIn(min = 48.dp)
      .padding(horizontal = 12.dp, vertical = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      if (names.isEmpty()) steps else steps + " · " + names.joinToString(if (zh) "、" else ", "),
      modifier = Modifier.weight(1f),
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      color = colors.ink2,
      style = MaterialTheme.typography.labelLarge,
    )
    if (fold.files > 0) Text(
      if (zh) "${fold.files} 个文件" else "${fold.files}f",
      color = colors.muted,
      style = MaterialTheme.typography.labelSmall,
    )
    Text(
      if (row.open) (if (zh) "收起过程" else "Hide steps") else if (zh) "查看过程" else "Show steps",
      color = colors.muted,
      style = MaterialTheme.typography.labelMedium,
    )
  }
}

@Composable
private fun RoomNote(post: RoomPost, zh: Boolean, resume: (() -> Unit)?, enabled: Boolean) {
  val colors = LocalLatchColors.current
  Row(
    Modifier.fillMaxWidth().padding(vertical = 4.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(post.text, modifier = Modifier.weight(1f, fill = false), color = colors.muted, style = MaterialTheme.typography.bodySmall)
    if (resume != null) TextButton(enabled = enabled, onClick = resume) {
      Text(if (zh) "继续" else "Continue", color = if (enabled) colors.accentInk else colors.muted)
    }
  }
}

/** Where an unfinished reply has got to. The Host writes what its member is doing in Chinese only. */
internal fun roomProgress(post: RoomPost, zh: Boolean): String? = when {
  !post.open -> null
  zh && post.activity != null -> post.activity
  post.waiting -> if (zh) "等你处理" else "Needs you"
  post.remote == "prepared" -> if (zh) "待发送" else "Not sent yet"
  post.remote == "offline" -> if (zh) "工作电脑离线" else "Computer offline"
  post.remote == "unknown" -> if (zh) "未确认送达" else "Delivery unconfirmed"
  post.words.isEmpty() -> if (zh) "正在回复…" else "Replying…"
  else -> null
}

@Composable
private fun RoomMessage(post: RoomPost, sources: Map<String, RoomPost>, batchAgentsByTrigger: Map<String, Set<String>>, zh: Boolean) {
  val colors = LocalLatchColors.current
  Box(Modifier.fillMaxWidth(), contentAlignment = if (post.mine) Alignment.CenterEnd else Alignment.CenterStart) {
    Column(if (post.mine) Modifier.padding(start = 44.dp).clip(RoundedCornerShape(16.dp)).background(colors.sunken).padding(12.dp) else Modifier,
      verticalArrangement = Arrangement.spacedBy(4.dp)) {
      if (!post.mine) {
        val source = sources[post.trigger]?.takeUnless { it.mine || it.kind == "system" }
        val person = post.by ?: (if (zh) "聊天室" else "Chat room")
        val header = when {
          source == null -> person
          isProjectRoomGatherPost(post, sources, batchAgentsByTrigger) ->
            if (zh) "$person · 收拢同批结论" else "$person · Round summary"
          source.by != null -> if (zh) "$person · 接 ${source.by} 的发言" else "$person · After ${source.by}"
          else -> person
        }
        Text(header, color = colors.ink, style = MaterialTheme.typography.labelLarge)
      } else if (post.mode == "decision" || post.mode == "clarify") {
        Text(if (post.mode == "decision") (if (zh) "已记录决定" else "Decision recorded") else (if (zh) "追问" else "Follow-up"),
          color = colors.muted, style = MaterialTheme.typography.labelMedium)
      }
      if (post.blocks.isNotEmpty()) RichMarkdownBlocksView(post.blocks, isZh = zh)
      if (post.changedFiles > 0) Text(
        if (zh) "修改了 ${post.changedFiles} 个文件" else "Changed ${post.changedFiles} files",
        color = colors.muted,
        style = MaterialTheme.typography.bodySmall,
      )
      if (post.attachments > 0) Text(if (zh) "${post.attachments} 个附件" else "${post.attachments} attachments", color = colors.muted)
      if (post.status == "failed") {
        Text(post.error?.takeUnless { it in post.words } ?: if (zh) "回复失败" else "Reply failed", color = colors.red)
      }
      roomProgress(post, zh)?.let {
        Text(it, color = if (post.waiting) colors.amber else colors.muted, style = MaterialTheme.typography.bodySmall)
      }
    }
  }
}

/** Whoever is at the end of a room stays there as replies come in and grow. Anyone else keeps the line they read. */
private class RoomReader(private val list: LazyListState) {
  private var rows = emptyList<RoomRow>()
  private var pressed = false
  private var sent: String? = null

  /** What the next layout has to show. The list's own size can still change before it. */
  private var end = false
  private var top = 0
  private var space: Constraints? = null

  /** The height of what is above the list. Measured before the list is. */
  var above = 0

  /** The row of the question being answered, when the page has it. It stays in sight over the keyboard, and then the end is not followed. */
  var asked: String? = null

  /** What the reader opens or closes stays where it is, even at the very end. */
  fun press() {
    pressed = true
  }

  /** Has to come before the list lays out [rows]. Only until then does it know whether the reader was at the end. */
  fun keep(rows: List<RoomRow>, mine: RoomPost?) {
    val spoke = mine != null && mine.id != sent
    if (mine != null) sent = mine.id
    this.rows = rows
    end = spoke || !pressed && asked == null && !list.canScrollForward
    pressed = false
    place(0)
  }

  /** The list's own edges move as well, as with the keyboard. That leaves the reader where they were too. */
  fun window(gap: Dp) = Modifier.layout { measurable, constraints ->
    val edge = above + gap.roundToPx()
    val moved = if (space == null) 0 else edge - top
    if (moved != 0 || constraints != space) Snapshot.withoutReadObservation {
      val question = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == asked }
      val row = rows.indexOfFirst { it.key == asked }
      end = end || asked == null && !list.canScrollForward
      if (question != null && row >= 0 && !end) {
        list.requestScrollToItem(row, -minOf(question.offset - moved, maxOf(0, constraints.maxHeight - question.size)))
      } else if (end || moved != 0) place(moved)
    }
    end = false
    top = edge
    space = constraints
    val placeable = measurable.measure(constraints)
    layout(placeable.width, placeable.height) { placeable.place(0, 0) }
  }

  private fun place(moved: Int) {
    if (rows.isEmpty()) return
    if (end) return list.requestScrollToItem(rows.lastIndex, Int.MAX_VALUE / 4)
    roomPlace(rows, list.layoutInfo.visibleItemsInfo.map { it.key to it.offset }, moved)?.let { (row, offset) -> list.requestScrollToItem(row, -offset) }
  }
}

/** Older pages stay separate from the live tail. The room, draft and selected addressee all belong to this project window. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProjectRoomSheet(
  state: LatchUiState,
  model: LatchAppViewModel,
  room: ProjectRoom,
  load: suspend (ProjectRoom, String?) -> ProjectRoomPage = model.projects::discussion,
) {
  val access = state.projectAccess ?: return
  if (!access.full || !state.contentWindowOpen || state.privacyCurtainVisible || state.projectId != room.projectId) return
  val zh = state.isZh
  val colors = LocalLatchColors.current
  val key = room.id
  val latest by rememberUpdatedState(room)
  val pulse by rememberUpdatedState(state.projectPulse)
  val close = { model.projects.openRoom(null) }
  val recipients = remember(state.projectAgents, room.members) { state.projectAgents.filter { it.id in room.members } }
  var target by remember(key, access, room.members) { mutableStateOf(recipients.singleOrNull()?.id) }
  var mode by remember(key, access) { mutableStateOf("single") }
  var selected by remember(key, access, room.members) { mutableStateOf(emptyList<String>()) }
  var pinnedQuestion by remember(key, access) { mutableStateOf<String?>(null) }
  val addressing = mode == "clarify" || mode == "decision"
  val question = room.decisions.firstOrNull { it.id == pinnedQuestion } ?: room.decisions.firstOrNull()
  val questionChanged = addressing && (pinnedQuestion == null || pinnedQuestion != question?.id)
  val multiple = mode == "parallel" || mode == "relay"
  val decision = mode == "decision"
  val responders = when {
    decision -> emptyList()
    multiple -> selected
    else -> listOfNotNull(target)
  }
  var before by remember(key, access) { mutableStateOf<String?>(null) }
  var attempt by remember(key) { mutableStateOf(0) }
  var error by remember(key, access) { mutableStateOf(false) }
  var page by remember(key, access, before) { mutableStateOf<ProjectRoomPage?>(null) }
  val list = rememberLazyListState()
  val draftKey = ProjectRequests.draftKey(room.id, mode, pinnedQuestion)
  val draft = state.roomDrafts[draftKey].orEmpty()
  var interrupt by remember(key, access, target, draft) { mutableStateOf(false) }
  val first = page?.messages?.firstOrNull()?.id
  val pending = state.pendingWrite
  var submitted by remember(key, access) { mutableStateOf(false) }
  // Only a settled write clears the submitted draft. Preserve the chosen plan when the result is unknown or failed.
  LaunchedEffect(key, access, pending, state.projectBusy, draft) {
    if (submitted && pending == null && !state.projectBusy) {
      if (draft.isEmpty()) {
        mode = "single"
        pinnedQuestion = null
        selected = emptyList()
        target = recipients.singleOrNull()?.id
      }
      submitted = false
    }
  }
  LaunchedEffect(access, key, before, attempt, state.connectionState) {
    snapshotFlow { if (before == null) latest to pulse else null }.conflate().collect {
      try {
        page = load(latest, before)
        error = false
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        page = null
        error = true
      }
    }
  }
  val posts = page?.messages.orEmpty()
  val roomQuestions = if (before == null) page?.questions.orEmpty() else emptyList()
  var opened by remember(key, access) { mutableStateOf(emptySet<String>()) }
  val folding = remember(posts) { foldRoom(posts) }
  val rows = remember(posts, folding, opened) { roomRows(posts, folding, opened) }
  val shown by rememberUpdatedState(rows)
  val sources = remember(posts) { posts.associateBy { it.id } }
  val batchAgentsByTrigger = remember(posts) { indexProjectRoomBatchAgents(posts) }
  if (interrupt) {
    val name = recipients.firstOrNull { it.id == target }?.name.orEmpty()
    AlertDialog(
      onDismissRequest = { interrupt = false },
      title = { Text(if (zh) "打断当前回复？" else "Interrupt the reply?") },
      text = { Text(if (zh) "$name 还在回复。现在发送会打断这次回复，已写出的内容会保留。" else
        "$name is replying. Sending now stops that reply. Text already written will remain in the discussion.") },
      confirmButton = {
        TextButton(enabled = pending == null && !state.projectBusy && name.isNotBlank(), onClick = {
          interrupt = false
          target?.let { model.projects.post(room, it, draft) }
        }) { Text(if (zh) "打断并发送" else "Interrupt and send") }
      },
      dismissButton = { TextButton(onClick = { interrupt = false }) { Text(if (zh) "继续等待" else "Keep waiting") } },
    )
  }
  val reader = remember(key, list) { RoomReader(list) }
  DisposableEffect(reader, rows, room.held) {
    reader.keep(rows, posts.lastOrNull { it.mine })
    onDispose {}
  }
  ModalBottomSheet(onDismissRequest = close, containerColor = colors.raised, dragHandle = null,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
    val composing = WindowInsets.ime.getBottom(LocalDensity.current) > 0 && before == null
    val gap = if (composing) 4.dp else 8.dp
    val asked = pinnedQuestion.takeIf { composing && addressing }
    SideEffect { reader.asked = rows.firstOrNull { it is RoomRow.Post && it.post.id == asked }?.key }
    LaunchedEffect(asked) {
      if (asked != null && posts.any { it.id == asked }) {
        // Also while no round holds it. One that takes it in later is open then.
        opened = opened + asked
        list.scrollToItem(snapshotFlow { shown.indexOfFirst { it is RoomRow.Post && it.post.id == asked } }.first { it >= 0 })
      }
    }
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val adjust = {
      focus.clearFocus()
      keyboard?.hide()
      Unit
    }
    Column(Modifier.fillMaxWidth().fillMaxHeight(0.95f).statusBarsPadding().imePadding().padding(horizontal = 16.dp, vertical = 8.dp),
      verticalArrangement = Arrangement.spacedBy(gap)) {
      Column(Modifier.onSizeChanged { reader.above = it.height }, verticalArrangement = Arrangement.spacedBy(gap)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(room.title, modifier = Modifier.weight(1f, fill = false), style = if (composing) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge,
              maxLines = if (composing) 1 else 2, overflow = TextOverflow.Ellipsis, color = colors.ink)
            if (room.active && before == null && !composing) Text(if (zh) "正在回复…" else "Replying…", color = colors.muted, style = MaterialTheme.typography.labelMedium)
          }
          if (composing) TextButton(onClick = adjust) {
            Text(if (zh) "调整回应" else "Edit response", color = colors.accentInk)
          } else TextButton(onClick = close) { Text(if (zh) "回到项目" else "Project", color = colors.ink) }
        }
        if (!composing && (page?.hasOlder == true || before != null)) Row(verticalAlignment = Alignment.CenterVertically) {
          if (page?.hasOlder == true && first != null) TextButton(onClick = { before = first }) {
            Text(if (zh) "更早的消息" else "Earlier messages")
          }
          if (before != null) TextButton(onClick = { before = null }) { Text(if (zh) "回到最新" else "Latest") }
        }
        if (error) TextButton(onClick = { attempt++ }) {
          Text(if (zh) "暂时读不到讨论，点按重试" else "Discussion unavailable. Retry")
        }
      }
      // A failed read takes the messages away for a while. Without the list they come back where the reader was.
      if (error && rows.isEmpty()) Spacer(Modifier.weight(1f))
      else LazyColumn(Modifier.weight(1f).fillMaxWidth().then(reader.window(gap)), state = list, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        if (rows.isEmpty()) item {
          Text(if (page == null) (if (zh) "正在读取…" else "Loading…") else if (zh) "还没有消息" else "No messages yet", color = colors.muted)
        }
        items(rows, key = { it.key }, contentType = { it is RoomRow.Fold }) { row ->
          when (row) {
            is RoomRow.Fold -> RoomFoldRow(row, recipients, zh) {
              reader.press()
              opened = if (row.open) opened - row.fold.messages.toSet() else opened + row.fold.messages
            }
            is RoomRow.Post -> Box(if (row.step) Modifier.fillMaxWidth().stepLine(colors.lineStrong) else Modifier.fillMaxWidth()) {
              if (row.post.kind == "system") RoomNote(
                row.post,
                zh,
                resume = if (access.writable && row.post.id in room.held) {
                  { model.projects.controlRoom(room, "resume", row.post.id) }
                } else null,
                enabled = pending == null && !state.projectBusy,
              ) else RoomMessage(row.post, sources, batchAgentsByTrigger, zh)
            }
          }
        }
      }
      if (!composing && before == null && room.pausedReason == "relay-limit") {
        Row(
          Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.amberSoft)
            .border(1.dp, colors.amber, RoundedCornerShape(12.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
          horizontalArrangement = Arrangement.spacedBy(10.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(Modifier.weight(1f)) {
            Text(
              if (zh) "Agent 已连续回应 ${room.relayLimit} 轮" else "Agents replied ${room.relayLimit} turns in a row",
              color = colors.ink,
              style = MaterialTheme.typography.labelLarge,
            )
            Text(
              if (zh) "已暂停自动回应，发消息或点右侧继续。" else "Paused to prevent loops. Send a message or continue.",
              color = colors.ink2,
              style = MaterialTheme.typography.bodySmall,
            )
          }
          if (access.writable) {
            Button(
              enabled = pending == null && !state.projectBusy,
              onClick = { model.projects.controlRoom(room, "continue-limit") },
            ) {
              Text(if (zh) "继续" else "Continue")
            }
          }
        }
      }
      if (!composing && before == null && roomQuestions.isNotEmpty()) {
        for (q in roomQuestions) {
          val asyncDraft = rememberAsyncQuestionDraft(state, q.sessionId, roomQuestions.filter { it.sessionId == q.sessionId })
          QuestionSecurityDrawer(
            question = q,
            isZh = zh,
            enabled = access.writable && pending == null && !state.projectBusy && state.sendingAnswerId == null,
            asyncDraft = asyncDraft,
            onSubmit = { selections, notes, decline ->
              model.submitQuestionAnswers(q.sessionId, q, selections, notes, decline)
            },
          )
        }
      }
      if (pending != null) {
        TextButton(onClick = close) { Text(if (zh) "回到项目核对上一次提交" else "Check the previous request in the project") }
      } else if (access.writable && before == null && !error && page != null) {
        if (composing) {
          val who = responders.mapNotNull { id -> recipients.firstOrNull { it.id == id }?.name }
            .joinToString(if (mode == "relay") " → " else " · ")
          val by = recipients.firstOrNull { it.id == question?.asker }?.name.orEmpty()
          val description = when {
            questionChanged -> if (zh) "原问题已变化，请重新选择。" else "Question changed. Select again."
            decision -> if (zh) "只记录给 $by 的决定 · " + question?.preview.orEmpty() else "Record only · $by · " + question?.preview.orEmpty()
            multiple && responders.size < 2 || !decision && who.isBlank() -> if (zh) "点「调整回应」选择成员" else "Edit response to choose members"
            mode == "clarify" -> if (zh) "追问 $who · " + question?.preview.orEmpty() else "Ask $who · " + question?.preview.orEmpty()
            mode == "relay" -> if (zh) "接力 · $who" else "In order · $who"
            mode == "parallel" -> if (zh) "并行 · $who" else "Parallel · $who"
            else -> if (zh) "请 $who 回应" else "Ask $who"
          }
          Text((if (zh) "全室可见 · " else "Visible to all · ") + description, modifier = Modifier.fillMaxWidth()
            .clickable(role = Role.Button, onClick = adjust).padding(vertical = 4.dp), maxLines = 3,
            overflow = TextOverflow.Ellipsis, color = if (questionChanged || addressing) colors.amber else colors.ink2,
            style = MaterialTheme.typography.bodyMedium)
        } else if (room.collaboration) {
          if (questionChanged || question != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
              val by = recipients.firstOrNull { it.id == question?.asker }?.name
              val prompt = listOfNotNull(by, if (zh) "等你决定" else "Your decision", question?.preview).joinToString(" · ")
              Text(if (questionChanged) {
                if (zh) "原问题已变化，请重新选择回应方式。" else "The question changed. Choose how to respond again."
              } else prompt, modifier = Modifier.weight(1f), maxLines = 3, overflow = TextOverflow.Ellipsis,
                color = colors.amber, style = MaterialTheme.typography.bodyMedium)
              if (room.decisions.size > 1 && question != null && !questionChanged) {
                val index = room.decisions.indexOf(question)
                TextButton(enabled = !state.projectBusy, onClick = {
                  val next = room.decisions[(index + 1) % room.decisions.size]
                  pinnedQuestion = next.id
                  if (mode == "clarify") target = recipients.firstOrNull { it.id == next.asker }?.id
                }) {
                  Text((if (zh) "下一条" else "Next") + " " + (index + 1) + "/" + room.decisions.size)
                }
              }
            }
          }
          val modes = buildList {
            add("single" to if (zh) "只问一位" else "One")
            if (question != null) {
              add("clarify" to if (zh) "先追问" else "Ask first")
              add("decision" to if (zh) "回复决定" else "Decide")
            }
            if (recipients.size >= 2) {
              add("parallel" to if (zh) "同时回应" else "Parallel")
              if (room.relay) add("relay" to if (zh) "依次接力" else "In order")
            }
          }
          FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for ((value, label) in modes) {
              val picked = mode == value && !questionChanged
              val caption = if (!zh || modes.size < 4) label else when (value) {
                "single" -> "单人"
                "parallel" -> "并行"
                "relay" -> "接力"
                "decision" -> "决定"
                else -> "追问"
              }
              Box(Modifier.clip(RoundedCornerShape(12.dp))
                .background(if (picked) colors.rowSelectedFill else colors.raised)
                .selectable(selected = picked, role = Role.RadioButton, onClick = {
                  mode = value
                  pinnedQuestion = question?.id
                  if (value == "clarify") target = recipients.find { it.id == question?.asker }?.id
                }).heightIn(min = 48.dp).widthIn(min = 48.dp).padding(horizontal = 8.dp),
                contentAlignment = Alignment.Center) {
                Text((if (picked) "✓ " else "") + caption, color = colors.ink, style = MaterialTheme.typography.labelLarge)
              }
            }
          }
        }
        if (recipients.isEmpty() && !decision) {
          Text(if (zh) "暂无可回应的本机成员。" else "No available members on this computer.", color = colors.muted)
        } else {
          if (!composing) Text(if (room.collaboration) when {
            decision -> if (zh) "全室可见。只记录决定，不派发或批准写入。" else "Visible to all. No execution or approval."
            mode == "clarify" -> if (zh) "全室可见，追问后原问题仍待你决定。" else "Visible to all. Your decision remains open."
            mode == "relay" && !room.relay -> if (zh) "接力已暂停，请重新选择方式。" else "Handoffs paused. Choose another mode."
            multiple -> (if (zh) "全室可见 · " else "Visible to all · ") + (if (selected.size < 2) {
              if (zh) "请至少选两位成员" else "Select at least two members"
            } else selected.mapNotNull { id -> recipients.firstOrNull { it.id == id }?.name }.joinToString(if (mode == "relay") " → " else " · "))
            else -> if (zh) "全室可见，只有选中的成员会回应。" else "Everyone sees the message. Only the selected member responds."
          } else if (room.relay) (if (zh) "自动回应已开启，其他成员可能继续回复。" else "Other members may reply automatically.")
            else if (zh) "选择回应成员。消息对讨论室可见。" else "Choose a responder. Everyone in the room sees the message.",
            color = colors.muted, style = MaterialTheme.typography.bodySmall)
          if (!composing && !decision) Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((id, name) in recipients) {
              val picked = id in responders
              Box(Modifier.clip(RoundedCornerShape(18.dp)).background(if (picked) colors.rowSelectedFill else colors.sunken)
                .selectable(selected = picked, role = if (multiple) Role.Checkbox else Role.RadioButton, onClick = {
                  if (multiple) selected = if (picked) selected - id else selected + id else target = id
                }).heightIn(min = 44.dp).padding(horizontal = 16.dp), contentAlignment = Alignment.Center) {
                Text((if (picked && mode == "relay") (selected.indexOf(id) + 1).toString() + "  " else if (picked) "✓ " else "") + name, color = colors.ink)
              }
            }
          }
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(draft, { model.projects.roomDraft(room, draftKey, it) }, modifier = Modifier.weight(1f), maxLines = if (composing) 2 else 5,
              placeholder = { Text(when {
                decision -> if (zh) "写下决定" else "Record a decision"
                mode == "clarify" -> if (zh) "先问清楚" else "Ask a follow-up"
                else -> if (zh) "发到聊天室" else "Send to room"
              }) }, shape = RoundedCornerShape(18.dp))
            Button(onClick = {
              if (mode == "single" && target in room.responding) interrupt = true
              else if (room.collaboration) {
                submitted = true
                model.projects.respond(room, responders, mode, draft, pinnedQuestion)
              }
              else if (mode == "single") target?.let { model.projects.post(room, it, draft) }
            }, enabled = !state.projectBusy && draft.isNotBlank() && !questionChanged &&
              (mode == "single" || room.collaboration) && (mode != "relay" || room.relay) &&
              (decision || (responders.size >= (if (multiple) 2 else 1) &&
                responders.all { id -> recipients.any { it.id == id } && (mode == "single" || id !in room.responding) }))) {
              Text(if (decision) (if (zh) "只记录" else "Record") else if (zh) "发送" else "Send")
            }
          }
        }
      }
    }
  }
}
