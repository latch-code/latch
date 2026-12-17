package codes.latch.android.ui

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.model.ApprovalCardItem
import codes.latch.android.model.ChangedFileItem
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.ProjectFileEntry
import codes.latch.android.model.QuestionCardItem
import codes.latch.android.model.QueueStatus
import codes.latch.android.model.QueuedPromptItem
import codes.latch.android.model.SettledTurnItem
import codes.latch.android.model.ToolStepItem
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.theme.LocalReducedMotion
import codes.latch.core.AttachmentLabel
import codes.latch.core.MarkdownBlock
import codes.latch.core.MarkdownParser
import codes.latch.core.PacedTextReveal
import codes.latch.core.SlashMatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationScreen(
  state: LatchUiState,
  showBackButton: Boolean,
  onBack: () -> Unit,
  onDraftChange: (String) -> Unit,
  onSendPrompt: (prompt: String, queue: Boolean, steer: Boolean) -> Unit,
  onCancelRun: () -> Unit,
  onRetryPendingWrite: () -> Unit,
  onAbandonPendingWrite: () -> Unit,
  onDecideApproval: (approvalId: String, decision: String, optionId: String?, note: String?) -> Unit,
  onAnswerQuestion: (questionId: String, selections: Map<String, List<String>>, notes: Map<String, String>) -> Unit,
  onAskSideQuestion: (String) -> Unit,
  onOpenChanges: () -> Unit,
  onSelectDiffFile: (String) -> Unit,
  onOpenFiles: () -> Unit,
  onSelectProjectFile: (ProjectFileEntry) -> Unit,
  onOpenSubagentSession: (String) -> Unit,
  onSettledTurnComposed: (() -> Unit)? = null,
  onLiveTailComposed: ((parseMs: Double) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val session = state.selectedSession
  val sessionId = state.selectedSessionId ?: return
  val draft = state.drafts[sessionId].orEmpty()
  val isRunning = session?.status == "running" || session?.status == "waiting-approval"

  var findOpen by rememberSaveable { mutableStateOf(false) }
  var findQuery by rememberSaveable { mutableStateOf("") }
  var changesSheetOpen by rememberSaveable { mutableStateOf(false) }
  var filesSheetOpen by rememberSaveable { mutableStateOf(false) }
  var sideQuestionSheetOpen by rememberSaveable { mutableStateOf(false) }

  val listState = rememberLazyListState()
  val voiceLauncher = rememberLauncherForActivityResult(
    ActivityResultContracts.StartActivityForResult(),
  ) { res ->
    if (res.resultCode == Activity.RESULT_OK) {
      val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
      if (!spoken.isNullOrEmpty()) {
        val joined = if (draft.isBlank()) spoken else "$draft $spoken"
        onDraftChange(joined)
      }
    }
  }

  Column(
    modifier = modifier
      .fillMaxSize()
      .background(colors.canvas)
      .testTag("conversation_screen"),
  ) {
    // Top bar
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .background(colors.raised)
        .padding(horizontal = 10.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      if (showBackButton) {
        TextButton(
          onClick = onBack,
          modifier = Modifier
            .heightIn(min = 44.dp)
            .testTag("conv_back_btn")
            .semantics { contentDescription = "返回列表" },
        ) {
          Text(if (isZh) "← 返回" else "← Back", color = colors.ink)
        }
      }
      Column(modifier = Modifier.weight(1f).padding(horizontal = 6.dp)) {
        Text(
          text = session?.title ?: (if (isZh) "会话详情" else "Conversation"),
          style = MaterialTheme.typography.titleMedium,
          color = colors.ink,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        Text(
          text = "${session?.harnessId ?: "standard"} · ${session?.projectName ?: "workspace"}",
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
          maxLines = 1,
        )
      }
      TextButton(
        onClick = { findOpen = !findOpen },
        modifier = Modifier.heightIn(min = 44.dp).testTag("conv_find_btn"),
      ) {
        Text(if (isZh) "查找" else "Find", color = colors.ink2)
      }
      TextButton(
        onClick = {
          onOpenFiles()
          filesSheetOpen = true
        },
        modifier = Modifier.heightIn(min = 44.dp).testTag("conv_files_btn"),
      ) {
        Text(if (isZh) "文件" else "Files", color = colors.ink2)
      }
      TextButton(
        onClick = {
          onOpenChanges()
          changesSheetOpen = true
        },
        modifier = Modifier.heightIn(min = 44.dp).testTag("conv_changes_btn"),
      ) {
        Text(if (isZh) "改动" else "Diff", color = colors.accentInk)
      }
    }

    if (findOpen) {
      OutlinedTextField(
        value = findQuery,
        onValueChange = { findQuery = it },
        placeholder = { Text(if (isZh) "在当前会话消息中查找…" else "Find in conversation…") },
        singleLine = true,
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 6.dp),
      )
    }

    HorizontalDivider(color = colors.line)

    // Unknown-result write retry/abandon bar (retains original `requestId`!)
    state.pendingWrite?.let { pw ->
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .background(colors.amberSoft)
          .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(pw.description, style = MaterialTheme.typography.bodySmall, color = colors.amber, modifier = Modifier.weight(1f))
        TextButton(onClick = onAbandonPendingWrite, modifier = Modifier.heightIn(min = 40.dp)) {
          Text(if (isZh) "放弃" else "Abandon", color = colors.muted)
        }
        Button(
          onClick = onRetryPendingWrite,
          colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
          modifier = Modifier.heightIn(min = 40.dp),
        ) {
          Text(if (isZh) "重试原请求" else "Retry")
        }
      }
    }

    // Side-question (/btw) non-intrusive answer banner
    state.sideQuestionAnswer?.let { sq ->
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 14.dp, vertical = 6.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .border(1.dp, colors.lineStrong, RoundedCornerShape(10.dp))
          .padding(12.dp),
      ) {
        Text(if (isZh) "旁支提问 (/btw)" else "Side Question (/btw)", style = MaterialTheme.typography.labelMedium, color = colors.accentInk)
        Spacer(Modifier.height(4.dp))
        Text(sq, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
      }
    }

    val visibleTurns = remember(state.settledTurns, findQuery) {
      val q = findQuery.trim().lowercase()
      if (q.isEmpty()) state.settledTurns
      else state.settledTurns.filter { it.text.lowercase().contains(q) }
    }
    val hasLiveTail = state.liveText.isNotEmpty() || state.liveReasoning.isNotEmpty() || isRunning
    val totalListCount = visibleTurns.size + if (hasLiveTail) 1 else 0

    LaunchedEffect(sessionId, visibleTurns.size, hasLiveTail) {
      if (totalListCount > 0 && findQuery.isBlank()) {
        listState.scrollToItem(totalListCount - 1)
      }
    }

    val isNearBottom by remember {
      derivedStateOf {
        val lastVisible = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
        val total = listState.layoutInfo.totalItemsCount
        total <= 1 || lastVisible >= total - 2
      }
    }
    val uiScope = rememberCoroutineScope()

    // Message transcript: settled turns are keyed by `turn.id` and `@Immutable` so streaming NEVER recomposes them!
    Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
      LazyColumn(
        state = listState,
        modifier = Modifier
          .fillMaxSize()
          .testTag("conversation_turn_list"),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        items(visibleTurns, key = { it.id }, contentType = { it.role }) { turn ->
          SettledTurnRow(
            turn = turn,
            isZh = isZh,
            onOpenSubagent = onOpenSubagentSession,
            onComposed = onSettledTurnComposed,
          )
        }

        if (hasLiveTail) {
          item(key = "live_streaming_tail", contentType = "live_tail") {
            LiveStreamingReplyCard(
              liveMessageId = state.liveMessageId,
              liveText = state.liveText,
              liveReasoning = state.liveReasoning,
              isRunning = isRunning,
              isZh = isZh,
              onLiveComposed = onLiveTailComposed,
            )
          }
        }
      }

      if (!isNearBottom && totalListCount > 0) {
        Surface(
          shape = RoundedCornerShape(999.dp),
          color = colors.card,
          shadowElevation = 3.dp,
          modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 10.dp)
            .border(1.dp, colors.lineStrong, RoundedCornerShape(999.dp))
            .clickable {
              uiScope.launch { listState.animateScrollToItem((totalListCount - 1).coerceAtLeast(0)) }
            },
        ) {
          Text(
            text = if (isZh) "↓ 回到最新" else "↓ Latest",
            style = MaterialTheme.typography.labelMedium,
            color = colors.accentInk,
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
          )
        }
      }
    }

    // Locked Security Cards: Approvals & Agent Questions
    state.activeApprovals.forEach { approval ->
      ApprovalSecurityDrawer(
        approval = approval,
        isZh = isZh,
        onDecide = { decision, optId, note -> onDecideApproval(approval.id, decision, optId, note) },
      )
    }

    state.activeQuestions.forEach { question ->
      QuestionSecurityDrawer(
        question = question,
        isZh = isZh,
        onSubmit = { sel, notes -> onAnswerQuestion(question.id, sel, notes) },
      )
    }

    if (state.queuedPrompts.isNotEmpty()) {
      key(state.activeHostId, sessionId, state.contentWindowExpiresAtMs) {
        PromptQueue(state.queuedPrompts, isZh)
      }
    }

    // Slash command popup menu (`SlashMatcher`)
    val activeSlash = remember(draft) { SlashMatcher.token(draft, draft.length) }
    val matchedSlashCommands = remember(activeSlash, state.slashCommands) {
      if (activeSlash == null) emptyList()
      else state.slashCommands.mapNotNull { (cmd, desc) ->
        SlashMatcher.match(cmd, activeSlash.query, desc)?.let { m -> Triple(cmd, desc, m.score) }
      }.sortedBy { it.third }
    }
    if (activeSlash != null && matchedSlashCommands.isNotEmpty()) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 12.dp, vertical = 4.dp)
          .clip(RoundedCornerShape(12.dp))
          .background(colors.card)
          .border(1.dp, colors.lineStrong, RoundedCornerShape(12.dp))
          .testTag("slash_command_menu"),
      ) {
        matchedSlashCommands.take(5).forEach { (cmd, desc, _) ->
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .clickable {
                val prefix = draft.substring(0, activeSlash.start)
                val nextText = "$prefix/$cmd "
                onDraftChange(nextText)
                if (cmd == "changes") {
                  onDraftChange(prefix)
                  onOpenChanges()
                  changesSheetOpen = true
                } else if (cmd == "btw") {
                  onDraftChange(prefix)
                  sideQuestionSheetOpen = true
                }
              }
              .heightIn(min = 44.dp)
              .padding(horizontal = 14.dp, vertical = 8.dp)
              .testTag("slash_option_$cmd"),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text("/$cmd", fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold, color = colors.accentInk)
            Spacer(Modifier.width(12.dp))
            Text(desc, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1)
          }
        }
      }
    }

    HorizontalDivider(color = colors.line)

    // Composer Bar
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .background(colors.raised)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
      OutlinedTextField(
        value = draft,
        onValueChange = onDraftChange,
        placeholder = {
          Text(
            if (isZh) "输入指令，输入 / 查看命令，@ 引用文件…" else "Message Agent, / for commands, @ for files…",
            style = MaterialTheme.typography.bodyMedium,
          )
        },
        maxLines = 5,
        modifier = Modifier
          .fillMaxWidth()
          .testTag("composer_input"),
      )
      Spacer(Modifier.height(6.dp))
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        TextButton(
          onClick = { onDraftChange(if (draft.isEmpty()) "/" else "$draft /") },
          modifier = Modifier.heightIn(min = 44.dp).testTag("composer_slash_btn"),
        ) {
          Text("/", fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, color = colors.ink2)
        }
        TextButton(
          onClick = {
            onOpenFiles()
            filesSheetOpen = true
          },
          modifier = Modifier.heightIn(min = 44.dp).testTag("composer_mention_btn"),
        ) {
          Text("@", fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, color = colors.ink2)
        }
        TextButton(
          onClick = {
            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
              putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            }
            runCatching { voiceLauncher.launch(intent) }
          },
          modifier = Modifier.heightIn(min = 44.dp).testTag("composer_voice_btn"),
        ) {
          Text(if (isZh) "语音" else "Voice", color = colors.muted)
        }

        Spacer(Modifier.weight(1f))

        if (isRunning) {
          if (draft.isNotBlank()) {
            OutlinedButton(
              onClick = { onSendPrompt(draft, true, false) },
              modifier = Modifier.heightIn(min = 44.dp).testTag("composer_queue_btn"),
            ) {
              Text(if (isZh) "排队" else "Queue", color = colors.ink)
            }
            Button(
              onClick = { onSendPrompt(draft, false, true) },
              colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
              modifier = Modifier.heightIn(min = 44.dp).testTag("composer_steer_btn"),
            ) {
              Text(if (isZh) "立即发送" else "Steer")
            }
          }
          OutlinedButton(
            onClick = onCancelRun,
            modifier = Modifier.heightIn(min = 44.dp).testTag("composer_stop_btn"),
          ) {
            Text(if (isZh) "停止" else "Stop", color = colors.red)
          }
        } else {
          Button(
            onClick = {
              val action = SlashMatcher.actionOf(draft)
              when (action?.name) {
                "changes" -> {
                  onDraftChange("")
                  onOpenChanges()
                  changesSheetOpen = true
                }
                "btw" -> {
                  onDraftChange("")
                  if (action.argument.isNotBlank()) onAskSideQuestion(action.argument)
                  else sideQuestionSheetOpen = true
                }
                else -> onSendPrompt(draft, false, false)
              }
            },
            enabled = draft.isNotBlank(),
            colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
            modifier = Modifier
              .heightIn(min = 44.dp)
              .testTag("composer_send_btn")
              .semantics { contentDescription = "发送消息" },
          ) {
            Text(if (isZh) "发送" else "Send")
          }
        }
      }
    }
  }

  if (changesSheetOpen) {
    GitChangesBottomSheet(
      files = state.changedFiles,
      selectedPath = state.selectedDiffPath,
      diffText = state.selectedDiffText,
      isZh = isZh,
      onSelectFile = onSelectDiffFile,
      onDismiss = { changesSheetOpen = false },
    )
  }

  if (filesSheetOpen) {
    ProjectFilesBottomSheet(
      entries = state.projectFiles,
      previewTitle = state.previewFileTitle,
      previewContent = state.previewFileContent,
      isZh = isZh,
      onSelectEntry = { entry ->
        if (entry.isDirectory) {
          onSelectProjectFile(entry)
        } else {
          onSelectProjectFile(entry)
        }
      },
      onInsertMention = { path ->
        val next = if (draft.isBlank()) "@$path " else "$draft @$path "
        onDraftChange(next)
        filesSheetOpen = false
      },
      onDismiss = { filesSheetOpen = false },
    )
  }

  if (sideQuestionSheetOpen) {
    var questionText by rememberSaveable { mutableStateOf("") }
    ModalBottomSheet(onDismissRequest = { sideQuestionSheetOpen = false }, containerColor = colors.raised) {
      Column(modifier = Modifier.fillMaxWidth().padding(20.dp)) {
        Text(if (isZh) "旁支提问 (/btw)" else "Side Question (/btw)", style = MaterialTheme.typography.titleMedium, color = colors.ink)
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
          value = questionText,
          onValueChange = { questionText = it },
          label = { Text(if (isZh) "不打断当前主任务上下文的问题" else "Ask without polluting main session context") },
          modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        Button(
          onClick = {
            sideQuestionSheetOpen = false
            onAskSideQuestion(questionText)
          },
          enabled = questionText.isNotBlank(),
          colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) {
          Text(if (isZh) "提问" else "Ask")
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }
}

private fun QueueStatus.label(isZh: Boolean): String = when (this) {
  QueueStatus.WAITING -> if (isZh) "等待发送" else "Waiting"
  QueueStatus.SENDING -> if (isZh) "正在发送" else "Sending"
  QueueStatus.PAUSED -> if (isZh) "已暂停" else "Paused"
  QueueStatus.DROPPED -> if (isZh) "未发送" else "Not sent"
  QueueStatus.UNCERTAIN -> if (isZh) "结果未确认" else "Unconfirmed"
}

@Composable
private fun PromptQueue(rows: List<QueuedPromptItem>, isZh: Boolean) {
  val colors = LocalLatchColors.current
  var expanded by remember { mutableStateOf(false) }
  val status = remember(rows) { rows.maxOf { it.status } }
  val attention = status >= QueueStatus.PAUSED
  val tint = when {
    status == QueueStatus.DROPPED -> colors.red
    attention -> colors.amber
    else -> colors.ink2
  }
  val shape = RoundedCornerShape(14.dp)
  val action = if (expanded) (if (isZh) "收起队列" else "Collapse queue") else (if (isZh) "展开队列" else "Expand queue")
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 4.dp)
      .clip(shape)
      .background(colors.raised)
      .border(1.dp, if (attention) tint.copy(alpha = 0.45f) else colors.line, shape),
  ) {
    Row(
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      modifier = Modifier
        .fillMaxWidth()
        .testTag("prompt_queue_toggle")
        .clickable(role = Role.Button, onClickLabel = action) { expanded = !expanded }
        .semantics {
          stateDescription = if (expanded) (if (isZh) "已展开" else "Expanded") else (if (isZh) "已收起" else "Collapsed")
        }
        .heightIn(min = 48.dp)
        .padding(horizontal = 12.dp),
    ) {
      Icon(if (attention) Icons.Outlined.ErrorOutline else Icons.Outlined.Schedule, null, Modifier.size(18.dp), tint)
      Text(if (isZh) "接下来" else "Up next", style = MaterialTheme.typography.labelLarge, color = colors.ink, maxLines = 1)
      Text(
        text = rows.size.toString(),
        color = tint,
        style = MaterialTheme.typography.labelMedium,
        modifier = Modifier.background(tint.copy(alpha = 0.09f), RoundedCornerShape(12.dp)).padding(horizontal = 7.dp, vertical = 2.dp),
      )
      Text(
        text = if (status == QueueStatus.WAITING) "" else status.label(isZh),
        style = MaterialTheme.typography.labelMedium,
        color = tint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f),
      )
      Icon(if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, null, Modifier.size(20.dp), colors.muted)
    }
    if (expanded) {
      HorizontalDivider(color = colors.line)
      LazyColumn(modifier = Modifier.fillMaxWidth().heightIn(max = 164.dp).testTag("prompt_queue_items")) {
        itemsIndexed(rows, key = { _, item -> item.id }) { index, item ->
          val previous = rows.getOrNull(index - 1)
          val repeated = item.status == QueueStatus.PAUSED && previous?.status == item.status && previous.reason == item.reason
          if (index > 0) HorizontalDivider(modifier = Modifier.padding(horizontal = 12.dp), color = colors.line)
          Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp).semantics {
              if (repeated) stateDescription = item.reason ?: item.status.label(isZh)
            },
            horizontalArrangement = Arrangement.spacedBy(10.dp),
          ) {
            Text((index + 1).toString(), style = MaterialTheme.typography.labelMedium, color = colors.muted)
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
              if (item.text.isNotBlank()) {
                Text(item.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
              }
              if (item.attachmentCount > 0) {
                val count = item.attachmentCount
                val label = if (isZh) "$count 个附件" else if (count == 1) "1 attachment" else "$count attachments"
                Text(label, style = MaterialTheme.typography.bodySmall, color = colors.muted)
              }
              if (item.status != QueueStatus.WAITING && !repeated) {
                val reason = if (item.status == QueueStatus.SENDING) null else item.reason
                val color = when (item.status) {
                  QueueStatus.DROPPED -> colors.red
                  QueueStatus.SENDING -> colors.muted
                  else -> colors.amber
                }
                Text(reason ?: item.status.label(isZh), style = MaterialTheme.typography.bodySmall, color = color)
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun SettledTurnRow(
  turn: SettledTurnItem,
  isZh: Boolean,
  onOpenSubagent: (String) -> Unit,
  onComposed: (() -> Unit)?,
) {
  SideEffect { onComposed?.invoke() }
  val colors = LocalLatchColors.current

  if (turn.role == "user") {
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
      Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
          .fillMaxWidth(0.86f)
          .clip(RoundedCornerShape(14.dp))
          .background(colors.bubble)
          .border(1.dp, colors.line, RoundedCornerShape(14.dp))
          .padding(horizontal = 14.dp, vertical = 10.dp),
      ) {
        if (turn.text.isNotEmpty()) Text(turn.text, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
        AttachmentLabels(turn.attachments, isZh)
      }
    }
    return
  }

  Column(modifier = Modifier.fillMaxWidth()) {
    if (!turn.reasoning.isNullOrBlank()) {
      var expanded by rememberSaveable(turn.id) { mutableStateOf(false) }
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .clickable { expanded = !expanded }
          .padding(horizontal = 10.dp, vertical = 7.dp),
      ) {
        Text(
          text = if (expanded) (if (isZh) "▾ 思考过程" else "▾ Reasoning") else (if (isZh) "▸ 已完成思考" else "▸ Thought process"),
          style = MaterialTheme.typography.labelMedium,
          color = colors.muted,
        )
        if (expanded) {
          Spacer(Modifier.height(4.dp))
          Text(turn.reasoning, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
      }
      Spacer(Modifier.height(8.dp))
    }

    if (turn.toolSteps.isNotEmpty()) {
      ToolWorkSegmentCard(steps = turn.toolSteps, isZh = isZh)
      Spacer(Modifier.height(8.dp))
    }

    if (turn.subagentSessionId != null) {
      OutlinedButton(
        onClick = { onOpenSubagent(turn.subagentSessionId) },
        modifier = Modifier.heightIn(min = 44.dp),
      ) {
        Text(
          text = if (isZh) "查看子 Agent：${turn.subagentTitle ?: turn.subagentSessionId}" else "Inspect Subagent",
          color = colors.accentInk,
        )
      }
      Spacer(Modifier.height(6.dp))
    }

    val blocks = remember(turn.id, turn.text) { MarkdownParser.parseFull(turn.text) }
    MarkdownBlocksView(blocks = blocks, isZh = isZh)
    if (blocks.isNotEmpty() && turn.attachments.isNotEmpty()) Spacer(Modifier.height(8.dp))
    AttachmentLabels(turn.attachments, isZh)
  }
}

@Composable
private fun AttachmentLabels(attachments: List<AttachmentLabel>, isZh: Boolean) {
  if (attachments.isEmpty()) return
  val colors = LocalLatchColors.current
  Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
    attachments.forEach { attachment ->
      Row(
        modifier = Modifier
          .semantics(mergeDescendants = true) {}
          .background(colors.card, RoundedCornerShape(8.dp))
          .border(1.dp, colors.line, RoundedCornerShape(8.dp))
          .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(attachment.format ?: (if (isZh) "文件" else "File"), style = MaterialTheme.typography.labelSmall, color = colors.muted)
        Text(
          attachment.name, style = MaterialTheme.typography.bodySmall, color = colors.ink,
          maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.weight(1f, fill = false),
        )
        Text(attachment.size, style = MaterialTheme.typography.labelSmall, color = colors.muted)
      }
    }
  }
}

@Composable
private fun ToolWorkSegmentCard(
  steps: List<ToolStepItem>,
  isZh: Boolean,
) {
  val colors = LocalLatchColors.current
  var expanded by rememberSaveable { mutableStateOf(false) }
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp))
      .padding(10.dp),
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .clickable { expanded = !expanded },
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(
        text = if (isZh) "执行了 ${steps.size} 步工具调用" else "${steps.size} tool steps",
        style = MaterialTheme.typography.labelMedium,
        color = colors.ink2,
        modifier = Modifier.weight(1f),
      )
      Text(
        text = if (expanded) (if (isZh) "收起" else "Hide") else (if (isZh) "展开" else "Show"),
        style = MaterialTheme.typography.labelMedium,
        color = colors.muted,
      )
    }
    if (expanded) {
      steps.forEach { st ->
        Spacer(Modifier.height(8.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(
            text = st.displayCommand,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            color = colors.ink,
            modifier = Modifier.weight(1f),
          )
          st.shellWrapper?.let { sh ->
            Text(
              text = sh,
              style = MaterialTheme.typography.labelSmall,
              color = colors.faint,
              modifier = Modifier.padding(start = 6.dp),
            )
          }
        }
        if (st.outputPreview.isNotBlank()) {
          Spacer(Modifier.height(4.dp))
          Text(
            text = st.outputPreview.take(400),
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            color = colors.muted,
            maxLines = 6,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
    }
  }
}

@Composable
private fun LiveStreamingReplyCard(
  liveMessageId: String?,
  liveText: String,
  liveReasoning: String,
  isRunning: Boolean,
  isZh: Boolean,
  onLiveComposed: ((parseMs: Double) -> Unit)?,
) {
  val colors = LocalLatchColors.current
  val reducedMotion = LocalReducedMotion.current
  val pacer = remember(liveMessageId) { PacedTextReveal(targetWindowMs = 150L) }
  var shownText by remember(liveMessageId) { mutableStateOf(liveText) }

  LaunchedEffect(liveText, reducedMotion) {
    pacer.updateTarget(liveText, immediate = reducedMotion)
    shownText = pacer.shownText()
    while (pacer.displayedLength < pacer.targetText.length) {
      delay(33L)
      pacer.step(33L)
      shownText = pacer.shownText()
    }
  }

  val (blocks, parseMs) = remember(shownText) {
    val t0 = System.nanoTime()
    val parsed = MarkdownParser.parse(shownText, streaming = true)
    val ms = (System.nanoTime() - t0) / 1_000_000.0
    parsed to ms
  }
  SideEffect { onLiveComposed?.invoke(parseMs) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .testTag("live_streaming_card"),
  ) {
    if (liveReasoning.isNotBlank()) {
      Box(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .padding(10.dp),
      ) {
        Text(
          text = "思考中：${liveReasoning.takeLast(240)}",
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
        )
      }
      Spacer(Modifier.height(8.dp))
    }

    if (blocks.isNotEmpty()) {
      MarkdownBlocksView(blocks = blocks, isZh = isZh)
    } else if (isRunning) {
      Text(
        text = if (isZh) "Agent 正在执行…" else "Agent is working…",
        style = MaterialTheme.typography.bodyMedium,
        color = colors.accentInk,
      )
    }
  }
}

@Composable
fun MarkdownBlocksView(
  blocks: List<MarkdownBlock>,
  isZh: Boolean,
) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current

  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    blocks.forEach { block ->
      when (block) {
        is MarkdownBlock.Heading -> {
          val style = when (block.level) {
            1 -> MaterialTheme.typography.headlineSmall
            2 -> MaterialTheme.typography.titleMedium
            else -> MaterialTheme.typography.titleSmall
          }
          Text(block.text, style = style, color = colors.ink)
        }
        is MarkdownBlock.Paragraph -> {
          Text(renderInlineCodeAnnotated(block.text, colors.codeTint, colors.ink), style = MaterialTheme.typography.bodyLarge, color = colors.ink)
        }
        is MarkdownBlock.Quote -> {
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(6.dp))
              .background(colors.sunken)
              .padding(10.dp),
          ) {
            Box(modifier = Modifier.width(3.dp).height(22.dp).background(colors.lineStrong))
            Spacer(Modifier.width(10.dp))
            Text(block.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink2)
          }
        }
        is MarkdownBlock.BulletList -> {
          Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEach { li ->
              Row(modifier = Modifier.padding(start = (li.indent * 12).dp)) {
                val bullet = when (li.checked) {
                  true -> "☑ "
                  false -> "☐ "
                  null -> "• "
                }
                Text(bullet, color = colors.muted, style = MaterialTheme.typography.bodyLarge)
                Text(renderInlineCodeAnnotated(li.text, colors.codeTint, colors.ink), style = MaterialTheme.typography.bodyLarge, color = colors.ink)
              }
            }
          }
        }
        is MarkdownBlock.OrderedList -> {
          Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEachIndexed { idx, li ->
              Row(modifier = Modifier.padding(start = (li.indent * 12).dp)) {
                Text("${block.start + idx}. ", color = colors.muted, style = MaterialTheme.typography.bodyLarge)
                Text(renderInlineCodeAnnotated(li.text, colors.codeTint, colors.ink), style = MaterialTheme.typography.bodyLarge, color = colors.ink)
              }
            }
          }
        }
        is MarkdownBlock.CodeFence -> {
          val lines = remember(block.code) { block.code.lines() }
          var expanded by rememberSaveable { mutableStateOf(false) }
          val collapsible = lines.size > 18
          val shownCode = if (collapsible && !expanded) lines.take(18).joinToString("\n") else block.code

          Column(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(10.dp))
              .background(colors.sunken)
              .border(1.dp, colors.line, RoundedCornerShape(10.dp)),
          ) {
            Row(
              modifier = Modifier
                .fillMaxWidth()
                .background(colors.card)
                .padding(horizontal = 12.dp, vertical = 6.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(
                text = block.language.ifBlank { "code" },
                style = MaterialTheme.typography.labelSmall,
                color = colors.muted,
                modifier = Modifier.weight(1f),
              )
              Text(
                text = if (isZh) "复制" else "Copy",
                style = MaterialTheme.typography.labelMedium,
                color = colors.accentInk,
                modifier = Modifier.clickable {
                  val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                  cm?.setPrimaryClip(ClipData.newPlainText("code", block.code))
                },
              )
            }
            HorizontalDivider(color = colors.line)
            Text(
              text = highlightCodeBlock(shownCode, colors.isDark),
              fontFamily = FontFamily.Monospace,
              fontSize = 12.sp,
              lineHeight = 18.sp,
              modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(12.dp),
            )
            if (collapsible) {
              HorizontalDivider(color = colors.line)
              TextButton(
                onClick = { expanded = !expanded },
                modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp),
              ) {
                Text(
                  text = if (expanded) (if (isZh) "收起代码" else "Collapse") else (if (isZh) "展开全部 ${lines.size} 行" else "Expand all ${lines.size} lines"),
                  color = colors.accentInk,
                )
              }
            }
          }
        }
        is MarkdownBlock.MermaidFence -> {
          MermaidDiagramCard(block = block, isZh = isZh)
        }
        is MarkdownBlock.Table -> {
          Column(
            modifier = Modifier
              .fillMaxWidth()
              .horizontalScroll(rememberScrollState())
              .clip(RoundedCornerShape(8.dp))
              .border(1.dp, colors.line, RoundedCornerShape(8.dp)),
          ) {
            Row(modifier = Modifier.background(colors.sunken).padding(8.dp)) {
              block.headers.forEach { h ->
                Text(h, fontWeight = FontWeight.SemiBold, color = colors.ink, modifier = Modifier.width(120.dp))
              }
            }
            block.rows.forEach { r ->
              HorizontalDivider(color = colors.line)
              Row(modifier = Modifier.padding(8.dp)) {
                r.forEach { cell ->
                  Text(cell, color = colors.ink2, modifier = Modifier.width(120.dp))
                }
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun MermaidDiagramCard(
  block: MarkdownBlock.MermaidFence,
  isZh: Boolean,
) {
  val colors = LocalLatchColors.current
  var showSource by rememberSaveable { mutableStateOf(false) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp))
      .padding(12.dp),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text("Mermaid Flowchart", style = MaterialTheme.typography.labelMedium, color = colors.muted, modifier = Modifier.weight(1f))
      Text(
        text = if (showSource) (if (isZh) "图形" else "Diagram") else (if (isZh) "源码" else "Source"),
        style = MaterialTheme.typography.labelMedium,
        color = colors.accentInk,
        modifier = Modifier.clickable { showSource = !showSource },
      )
    }
    Spacer(Modifier.height(8.dp))
    if (showSource) {
      Text(block.source, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = colors.ink2)
    } else {
      val boxBg = colors.card
      val strokeColor = colors.lineStrong
      val arrowColor = colors.accent
      Column(
        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        block.nodes.forEachIndexed { idx, node ->
          Box(
            modifier = Modifier
              .fillMaxWidth(0.76f)
              .clip(RoundedCornerShape(8.dp))
              .background(boxBg)
              .border(1.dp, strokeColor, RoundedCornerShape(8.dp))
              .padding(horizontal = 12.dp, vertical = 9.dp),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = node.label,
              style = MaterialTheme.typography.labelLarge,
              color = colors.ink,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
          }
          if (idx < block.nodes.lastIndex) {
            Canvas(modifier = Modifier.width(24.dp).height(22.dp)) {
              val cx = size.width / 2f
              drawLine(
                color = arrowColor,
                start = Offset(cx, 0f),
                end = Offset(cx, size.height - 4f),
                strokeWidth = 3f,
              )
              drawLine(
                color = arrowColor,
                start = Offset(cx - 7f, size.height - 10f),
                end = Offset(cx, size.height - 2f),
                strokeWidth = 3f,
              )
              drawLine(
                color = arrowColor,
                start = Offset(cx + 7f, size.height - 10f),
                end = Offset(cx, size.height - 2f),
                strokeWidth = 3f,
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ApprovalSecurityDrawer(
  approval: ApprovalCardItem,
  isZh: Boolean,
  onDecide: (decision: String, optionId: String?, note: String?) -> Unit,
) {
  // Security approval card always locks palette (`DESIGN.md` `data-secure`)
  val sec = LocalLatchColors.current.lockedForSecuritySurface()
  val isHighRisk = approval.riskLevel == "R2"
  var noteText by rememberSaveable(approval.id) { mutableStateOf("") }
  var showRejectNote by rememberSaveable(approval.id) { mutableStateOf(false) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 6.dp)
      .clip(RoundedCornerShape(12.dp))
      .background(if (isHighRisk) sec.redSoft else sec.amberSoft)
      .border(1.5.dp, if (isHighRisk) sec.red else sec.amber, RoundedCornerShape(12.dp))
      .padding(14.dp)
      .testTag("approval_drawer_${approval.id}"),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = if (isHighRisk) (if (isZh) "高风险审批 (${approval.riskLevel})" else "Elevated Risk (${approval.riskLevel})")
        else (if (isZh) "等你审批 (${approval.riskLevel})" else "Approval Needed (${approval.riskLevel})"),
        style = MaterialTheme.typography.labelLarge,
        color = if (isHighRisk) sec.red else sec.amber,
        modifier = Modifier.weight(1f),
      )
    }
    Spacer(Modifier.height(4.dp))
    Text(approval.title, style = MaterialTheme.typography.titleSmall, color = sec.ink)
    if (approval.summary.isNotBlank()) {
      Spacer(Modifier.height(4.dp))
      Text(approval.summary, style = MaterialTheme.typography.bodySmall, color = sec.ink2)
    }
    approval.commandOrPath?.let { cmd ->
      Spacer(Modifier.height(6.dp))
      Box(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(6.dp))
          .background(sec.canvas)
          .border(1.dp, sec.lineStrong, RoundedCornerShape(6.dp))
          .padding(8.dp),
      ) {
        Text(cmd, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = sec.ink)
      }
    }
    if (showRejectNote) {
      Spacer(Modifier.height(8.dp))
      OutlinedTextField(
        value = noteText,
        onValueChange = { noteText = it },
        placeholder = { Text(if (isZh) "附带拒绝说明给 Agent（可选）" else "Rejection note (optional)") },
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
      )
    }
    Spacer(Modifier.height(10.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      OutlinedButton(
        onClick = {
          if (!showRejectNote && noteText.isBlank()) {
            onDecide("reject", null, null)
          } else {
            onDecide("reject", null, noteText.ifBlank { null })
          }
        },
        modifier = Modifier
          .weight(1f)
          .heightIn(min = 44.dp)
          .testTag("approval_reject_btn"),
      ) {
        Text(if (isZh) "拒绝" else "Reject", color = sec.ink)
      }
      TextButton(
        onClick = { showRejectNote = !showRejectNote },
        modifier = Modifier.heightIn(min = 44.dp),
      ) {
        Text(if (isZh) "备注" else "Note", color = sec.muted)
      }
      Button(
        onClick = { onDecide("approve", approval.options.firstOrNull()?.id, null) },
        colors = ButtonDefaults.buttonColors(
          containerColor = if (isHighRisk) sec.redSolid else sec.accent,
          contentColor = Color.White,
        ),
        modifier = Modifier
          .weight(1f)
          .heightIn(min = 44.dp)
          .testTag("approval_approve_btn"),
      ) {
        Text(if (isZh) "批准执行" else "Approve")
      }
    }
  }
}

@Composable
private fun QuestionSecurityDrawer(
  question: QuestionCardItem,
  isZh: Boolean,
  onSubmit: (selections: Map<String, List<String>>, notes: Map<String, String>) -> Unit,
) {
  val sec = LocalLatchColors.current.lockedForSecuritySurface()
  val selectedMap = remember(question.id) { mutableStateMapOf<String, List<String>>() }
  val otherMap = remember(question.id) { mutableStateMapOf<String, String>() }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 6.dp)
      .clip(RoundedCornerShape(12.dp))
      .background(sec.card)
      .border(1.5.dp, sec.amber, RoundedCornerShape(12.dp))
      .padding(14.dp)
      .testTag("question_drawer_${question.id}"),
  ) {
    Text(
      text = if (isZh) "Agent 提问" else "Agent Question",
      style = MaterialTheme.typography.labelLarge,
      color = sec.amber,
    )
    Spacer(Modifier.height(4.dp))
    Text(question.title, style = MaterialTheme.typography.titleSmall, color = sec.ink)

    question.prompts.forEach { q ->
      Spacer(Modifier.height(10.dp))
      Text(q.label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = sec.ink)
      val curSel = selectedMap[q.id].orEmpty()
      q.options.forEach { opt ->
        val checked = opt.id in curSel
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .clickable {
              selectedMap[q.id] = if (q.multiple) {
                if (checked) curSel - opt.id else curSel + opt.id
              } else {
                listOf(opt.id)
              }
            }
            .heightIn(min = 44.dp)
            .testTag("question_opt_${opt.id}"),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          if (q.multiple) {
            Checkbox(checked = checked, onCheckedChange = null)
          } else {
            RadioButton(selected = checked, onClick = null)
          }
          Spacer(Modifier.width(8.dp))
          Text(opt.label, style = MaterialTheme.typography.bodyMedium, color = sec.ink)
        }
      }
      OutlinedTextField(
        value = otherMap[q.id].orEmpty(),
        onValueChange = { otherMap[q.id] = it },
        placeholder = { Text(if (isZh) "补充说明（可选）" else "Other answer (optional)") },
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
      )
    }

    Spacer(Modifier.height(12.dp))
    Button(
      onClick = { onSubmit(selectedMap.toMap(), otherMap.toMap()) },
      colors = ButtonDefaults.buttonColors(containerColor = sec.accent, contentColor = Color.White),
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(min = 46.dp)
        .testTag("question_submit_btn"),
    ) {
      Text(if (isZh) "提交回答" else "Submit Answer")
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun GitChangesBottomSheet(
  files: List<ChangedFileItem>,
  selectedPath: String?,
  diffText: String?,
  isZh: Boolean,
  onSelectFile: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(min = 320.dp, max = 560.dp)
        .padding(horizontal = 16.dp, vertical = 10.dp)
        .testTag("git_changes_sheet"),
    ) {
      Text(
        text = if (isZh) "代码改动审阅 (/changes · ${files.size} 个文件)" else "Git Changes (${files.size} files)",
        style = MaterialTheme.typography.titleMedium,
        color = colors.ink,
      )
      Spacer(Modifier.height(10.dp))
      if (files.isEmpty()) {
        Text(
          text = if (isZh) "当前工作区没有未提交的 Git 改动。" else "Working tree is clean.",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.muted,
        )
      } else {
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          files.forEach { f ->
            val sel = f.path == selectedPath
            Box(
              modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .background(if (sel) colors.accentSoft else colors.sunken)
                .border(1.dp, if (sel) colors.accent else colors.line, RoundedCornerShape(8.dp))
                .clickable { onSelectFile(f.path) }
                .padding(horizontal = 10.dp, vertical = 8.dp),
            ) {
              Text(
                text = "${f.status} ${f.path.substringAfterLast('/')} (+${f.additions}/-${f.deletions})",
                style = MaterialTheme.typography.labelMedium,
                color = if (sel) colors.accentInk else colors.ink2,
              )
            }
          }
        }
        Spacer(Modifier.height(10.dp))
        HorizontalDivider(color = colors.line)
        LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f)) {
          val diffLines = (diffText ?: "").lines()
          items(diffLines) { line ->
            val bg = when {
              line.startsWith("+") && !line.startsWith("+++") -> colors.diffAddBg
              line.startsWith("-") && !line.startsWith("---") -> colors.diffRemoveBg
              else -> Color.Transparent
            }
            val fg = when {
              line.startsWith("+") && !line.startsWith("+++") -> colors.green
              line.startsWith("-") && !line.startsWith("---") -> colors.red
              else -> colors.ink2
            }
            Text(
              text = line,
              fontFamily = FontFamily.Monospace,
              fontSize = 11.sp,
              color = fg,
              modifier = Modifier
                .fillMaxWidth()
                .background(bg)
                .padding(horizontal = 6.dp, vertical = 1.dp),
            )
          }
        }
      }
      Spacer(Modifier.height(16.dp))
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectFilesBottomSheet(
  entries: List<ProjectFileEntry>,
  previewTitle: String?,
  previewContent: String?,
  isZh: Boolean,
  onSelectEntry: (ProjectFileEntry) -> Unit,
  onInsertMention: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = colors.raised) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(min = 320.dp, max = 560.dp)
        .padding(horizontal = 16.dp, vertical = 10.dp)
        .testTag("project_files_sheet"),
    ) {
      Text(
        text = previewTitle ?: (if (isZh) "项目文件浏览与 @ 引用" else "Project Files"),
        style = MaterialTheme.typography.titleMedium,
        color = colors.ink,
      )
      Spacer(Modifier.height(8.dp))
      if (previewContent != null) {
        LazyColumn(
          modifier = Modifier
            .fillMaxWidth()
            .weight(1f)
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .padding(10.dp),
        ) {
          item {
            Text(previewContent, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = colors.ink)
          }
        }
      } else {
        LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f)) {
          items(entries, key = { it.path }) { entry ->
            Row(
              modifier = Modifier
                .fillMaxWidth()
                .clickable { onSelectEntry(entry) }
                .heightIn(min = 46.dp)
                .padding(vertical = 6.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(
                text = if (entry.isDirectory) "📁 ${entry.name}/" else "📄 ${entry.name}",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
              )
              if (!entry.isDirectory) {
                TextButton(onClick = { onInsertMention(entry.path) }) {
                  Text(if (isZh) "@引用" else "@Mention", color = colors.accentInk)
                }
              }
            }
            HorizontalDivider(color = colors.line)
          }
        }
      }
      Spacer(Modifier.height(12.dp))
    }
  }
}

private fun renderInlineCodeAnnotated(text: String, codeBg: Color, codeFg: Color): AnnotatedString = buildAnnotatedString {
  var idx = 0
  while (idx < text.length) {
    val tick = text.indexOf('`', idx)
    val bold = text.indexOf("**", idx)
    val nextIsTick = tick >= 0 && (bold < 0 || tick < bold)
    val nextIsBold = bold >= 0 && (tick < 0 || bold < tick)
    if (!nextIsTick && !nextIsBold) {
      append(text.substring(idx))
      break
    }
    if (nextIsTick) {
      val end = text.indexOf('`', tick + 1)
      if (end < 0) {
        append(text.substring(idx))
        break
      }
      if (tick > idx) append(text.substring(idx, tick))
      withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg, color = codeFg)) {
        append(text.substring(tick + 1, end))
      }
      idx = end + 1
    } else {
      val end = text.indexOf("**", bold + 2)
      if (end < 0) {
        append(text.substring(idx))
        break
      }
      if (bold > idx) append(text.substring(idx, bold))
      withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = codeFg)) {
        append(text.substring(bold + 2, end))
      }
      idx = end + 2
    }
  }
}

private val CODE_KEYWORDS = setOf(
  "fun", "val", "var", "class", "object", "interface", "return", "if", "else", "when", "for", "while",
  "suspend", "import", "package", "private", "override", "const", "async", "await", "export", "function",
)

private fun highlightCodeBlock(code: String, dark: Boolean): AnnotatedString = buildAnnotatedString {
  val kwColor = if (dark) Color(0xFFC8A2F0) else Color(0xFF7C3AA8)
  val strColor = if (dark) Color(0xFF7FD6A4) else Color(0xFF16794B)
  val cmtColor = if (dark) Color(0xFF71717A) else Color(0xFF8B8B94)
  val plainColor = if (dark) Color(0xFFE4E4E7) else Color(0xFF27272A)

  val lines = code.split("\n")
  lines.forEachIndexed { lineIdx, line ->
    val trimmed = line.trimStart()
    if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
      withStyle(SpanStyle(color = cmtColor)) { append(line) }
    } else {
      var i = 0
      while (i < line.length) {
        val ch = line[i]
        if (ch == '"' || ch == '\'') {
          val end = line.indexOf(ch, i + 1).let { if (it < 0) line.length else it + 1 }
          withStyle(SpanStyle(color = strColor)) { append(line.substring(i, end)) }
          i = end
        } else if (ch.isLetter()) {
          var end = i + 1
          while (end < line.length && (line[end].isLetterOrDigit() || line[end] == '_')) end++
          val word = line.substring(i, end)
          if (word in CODE_KEYWORDS) {
            withStyle(SpanStyle(color = kwColor, fontWeight = FontWeight.Medium)) { append(word) }
          } else {
            withStyle(SpanStyle(color = plainColor)) { append(word) }
          }
          i = end
        } else {
          withStyle(SpanStyle(color = plainColor)) { append(ch) }
          i++
        }
      }
    }
    if (lineIdx < lines.lastIndex) append("\n")
  }
}
