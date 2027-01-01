package codes.latch.android.ui

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollDispatcher
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.model.ApprovalCardItem
import codes.latch.android.model.ChangeTurnRecordItem
import codes.latch.android.model.ChangedFileItem
import codes.latch.android.model.ComposerAttachmentItem
import codes.latch.android.model.DiffLineItem
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.LiveStreamSnapshot
import codes.latch.android.model.PersonalAgentItem
import codes.latch.android.model.ProjectFileEntry
import codes.latch.android.model.QuestionCardItem
import codes.latch.android.model.QueueStatus
import codes.latch.android.model.QueuedPromptItem
import codes.latch.android.model.clearRefusal
import codes.latch.android.model.mayRun
import codes.latch.android.model.slashContext
import codes.latch.android.theme.LatchColors
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.theme.LocalReducedMotion
import codes.latch.core.AnsiSegment
import codes.latch.core.AttachmentLabel
import codes.latch.core.InlineRun
import codes.latch.core.PacedTextReveal
import codes.latch.core.ProjectedToolCall
import codes.latch.core.ProjectedTurn
import codes.latch.core.QuestionRecord
import codes.latch.core.SessionEvidence
import codes.latch.core.RichBlock
import codes.latch.core.SlashAction
import codes.latch.core.SlashDecision
import codes.latch.core.SlashMenus
import codes.latch.core.StreamingMarkdownSession
import codes.latch.core.SyntaxHighlighter
import codes.latch.core.SyntaxSpan
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/** Per-session LRU scroll memory (up to 32 sessions, in memory only; cleared when content window closes). */
object ConversationScrollMemory {
  data class SavedAnchor(val turnId: String, val offsetPx: Int)
  private val map = object : LinkedHashMap<String, SavedAnchor>(16, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, SavedAnchor>?): Boolean = size > 32
  }

  @Synchronized
  fun save(sessionId: String, anchor: SavedAnchor?) {
    if (anchor == null) map.remove(sessionId) else map[sessionId] = anchor
  }

  @Synchronized
  fun restore(sessionId: String): SavedAnchor? = map[sessionId]

  @Synchronized
  fun clear() = map.clear()
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationScreen(
  state: LatchUiState,
  liveStreamFlow: StateFlow<LiveStreamSnapshot>? = null,
  showBackButton: Boolean,
  backLabelOverride: String? = null,
  onBack: () -> Unit,
  /** The draft as the ViewModel holds it now, which `state` may not show yet. */
  draftNow: () -> String,
  onDraftChange: (String) -> Unit,
  onSendPrompt: (prompt: String, queue: Boolean, steer: Boolean) -> Unit,
  onMarkClearing: (Boolean) -> Unit = {},
  onGoalCommand: (String) -> Unit = {},
  onStartBeside: (prompt: String, harnessId: String, workspaceId: String?, worktree: Boolean) -> Unit = { _, _, _, _ -> },
  onNotice: (String) -> Unit = {},
  onFillCardPrompt: ((String) -> Unit)? = null,
  onSendCardPrompt: ((String) -> Unit)? = null,
  onCancelRun: () -> Unit,
  onToggleFollowUpMode: (Boolean) -> Unit = {},
  onUploadAttachmentUri: (Uri) -> Unit = {},
  onRemoveAttachment: (String) -> Unit = {},
  onSteerQueuedPrompt: (QueuedPromptItem) -> Unit = {},
  onResumeQueuedPrompts: () -> Unit = {},
  onClearQueuedPrompts: (scope: String) -> Unit = {},
  onMoveQueuedPrompt: (itemId: String, delta: Int) -> Unit = { _, _ -> },
  onEditQueuedPrompt: (itemId: String, newText: String, contentRevision: Int) -> Unit = { _, _, _ -> },
  onDeleteQueuedPrompt: (String) -> Unit = {},
  onLoadEarlierHistory: () -> Unit = {},
  onPrefetchEarlierHistory: () -> Unit = {},
  onRetryPendingWrite: () -> Unit,
  onAbandonPendingWrite: () -> Unit,
  onDecideApproval: (approvalId: String, decision: String, optionId: String?, note: String?) -> Unit,
  onAnswerQuestion: (question: QuestionCardItem, selections: Map<String, List<String>>, notes: Map<String, String>, decline: Boolean) -> Unit,
  onSubmitDispatchReview: (
    questionId: String,
    confirmed: Boolean,
    selectedConsultations: Set<String>,
    selectedTasks: Set<String>,
    harnessOverrides: Map<String, String>,
    worktreeOverrides: Map<String, Boolean>,
  ) -> Unit = { _, _, _, _, _, _ -> },
  onForkFromTurn: (String) -> Unit = {},
  onOpenChanges: () -> Unit,
  onSelectChangesScope: (scope: String, turnId: String?) -> Unit = { _, _ -> },
  onUndoOrRedoTurn: (turnId: String, undo: Boolean) -> Unit = { _, _ -> },
  onSelectDiffFile: (String) -> Unit,
  onOpenFiles: () -> Unit,
  onSelectProjectFile: (ProjectFileEntry) -> Unit,
  onOpenInlineFilePreview: (String) -> Unit = {},
  onCloseFilePreview: () -> Unit = {},
  onOpenSubagentSession: (String) -> Unit,
  onOpenEvidence: (String, Long, SessionEvidence) -> Unit = { _, _, _ -> },
  followButton: (@Composable () -> Unit)? = null,
  onSettledTurnComposed: (() -> Unit)? = null,
  onLiveTailComposed: ((parseMs: Double) -> Unit)? = null,
  listStateOverride: LazyListState? = null,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val session = state.selectedSession
  val sessionId = state.conversationId ?: return
  val owner = state.chatOwner
  val evidenceEnabled = state.hasAgentSources()
  val sourceIndex = remember(evidenceEnabled, state.sessions) {
    if (evidenceEnabled) state.sessions.filter { it.evidenceProject != null }.associateBy { it.id } else emptyMap()
  }
  val draft = state.drafts[sessionId].orEmpty()
  val composer = remember(sessionId) { ComposerText(draftNow, onDraftChange) }
  LaunchedEffect(composer, draft) { composer.follow() }
  val composerFocus = remember { FocusRequester() }
  val isRunning = session?.status == "running" || session?.status == "waiting-approval"
  val canEditCard = state.contentWindowOpen && session?.archived == false
  val answerPending = state.sendingAnswerId != null || state.pendingWrite != null || state.sendingPrompt || state.agentRequest != null || state.projectBusy
  val canSendCard = canEditCard && !isRunning && state.pendingWrite == null && !state.sendingPrompt && !answerPending
  val attachments = state.composerAttachments[sessionId].orEmpty()

  val effectiveLiveFlow = liveStreamFlow ?: remember(sessionId, state.liveMessageId, state.liveText, state.liveReasoning, isRunning) {
    MutableStateFlow(
      LiveStreamSnapshot(
        sessionId = sessionId,
        messageId = state.liveMessageId,
        text = state.liveText,
        reasoning = state.liveReasoning,
        isRunning = isRunning || state.liveText.isNotEmpty() || state.liveReasoning.isNotEmpty(),
      ),
    )
  }

  var findSheetOpen by rememberSaveable { mutableStateOf(false) }
  var findQuery by rememberSaveable { mutableStateOf("") }
  var changesSheetOpen by rememberSaveable { mutableStateOf(false) }
  var filesSheetOpen by rememberSaveable { mutableStateOf(false) }
  var newSessionPrompt by remember(sessionId) { mutableStateOf<String?>(null) }
  var referenceSessionSheetOpen by rememberSaveable { mutableStateOf(false) }
  var editingQueueItem by remember { mutableStateOf<QueuedPromptItem?>(null) }

  val listState = listStateOverride ?: rememberLazyListState()
  val uiScope = rememberCoroutineScope()

  // Zero-jitter scroll follow vs reading mode controller (`ConversationReader.swift` parity)
  val initialSaved = remember(sessionId) { ConversationScrollMemory.restore(sessionId) }
  var isFollowingBottom by remember(sessionId) { mutableStateOf(initialSaved == null) }
  var prePrependAnchor by remember(sessionId) { mutableStateOf<Pair<String, Int>?>(null) }

  val scrollEscapeConnection = remember(sessionId) {
    object : NestedScrollConnection {
      override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
        // Immediate 0 ms escape on finger upward scroll (`available.y > 2f` pulls older history down into view)
        if (source == NestedScrollSource.UserInput && available.y > 2f) {
          isFollowingBottom = false
        }
        return Offset.Zero
      }
    }
  }

  val voiceLauncher = rememberLauncherForActivityResult(
    ActivityResultContracts.StartActivityForResult(),
  ) { res ->
    if (res.resultCode == Activity.RESULT_OK) {
      val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
      if (!spoken.isNullOrEmpty()) {
        composer.replace(if (composer.text.isBlank()) spoken else "${composer.text} $spoken")
      }
    }
  }

  val filePickerLauncher = rememberLauncherForActivityResult(
    ActivityResultContracts.GetContent(),
  ) { uri: Uri? ->
    if (uri != null) onUploadAttachmentUri(uri)
  }

  DisposableEffect(sessionId) {
    onDispose {
      if (!isFollowingBottom) {
        val firstVis = listState.layoutInfo.visibleItemsInfo.firstOrNull()
        val keyStr = firstVis?.key as? String
        if (keyStr != null && keyStr != "live_streaming_tail") {
          ConversationScrollMemory.save(sessionId, ConversationScrollMemory.SavedAnchor(keyStr, listState.firstVisibleItemScrollOffset))
        }
      } else {
        ConversationScrollMemory.save(sessionId, null)
      }
    }
  }

  Column(
    modifier = modifier
      .fillMaxSize()
      .background(colors.canvas)
      .testTag("conversation_screen"),
  ) {
    ConversationHeader(
      state = state,
      showBackButton = showBackButton,
      backLabelOverride = backLabelOverride,
      onBack = onBack,
      onFind = { findSheetOpen = true },
      onOpenFiles = {
        onOpenFiles()
        filesSheetOpen = true
      },
      onOpenChanges = {
        onOpenChanges()
        changesSheetOpen = true
      },
      followButton = followButton,
      onRetryPendingWrite = onRetryPendingWrite,
      onAbandonPendingWrite = onAbandonPendingWrite,
    )

    val visibleTurns = remember(state.projectedTurns, findQuery) {
      val q = findQuery.trim().lowercase()
      if (q.isEmpty()) state.projectedTurns
      else state.projectedTurns.filter {
        it.userText.lowercase().contains(q) || it.assistantText.lowercase().contains(q) ||
          it.ownTurn?.words(isZh)?.lowercase()?.contains(q) == true
      }
    }
    val totalListCount = visibleTurns.size + 1 // +1 for leaf-isolated `live_streaming_tail` slot

    // Restore saved anchor or jump to latest on initial session open
    LaunchedEffect(sessionId, visibleTurns.isNotEmpty()) {
      if (visibleTurns.isEmpty()) return@LaunchedEffect
      if (initialSaved != null) {
        val idx = visibleTurns.indexOfFirst { it.id == initialSaved.turnId }
        if (idx >= 0) {
          listState.scrollToItem(idx, initialSaved.offsetPx)
          return@LaunchedEffect
        }
      }
      if (isFollowingBottom && findQuery.isBlank()) {
        listState.scrollToItem((totalListCount - 1).coerceAtLeast(0))
      }
    }

    // Follow-mode pinning when new settled turns arrive (NEVER yanks if `isFollowingBottom == false`!)
    LaunchedEffect(visibleTurns.size) {
      if (isFollowingBottom && !listState.isScrollInProgress && visibleTurns.isNotEmpty() && findQuery.isBlank()) {
        listState.scrollToItem((totalListCount - 1).coerceAtLeast(0))
      }
    }

    // The keyboard, the strips above the composer and a reply that arrives whole move the end without a new turn.
    LaunchedEffect(listState, sessionId) {
      snapshotFlow { listState.layoutInfo.viewportSize.height to listState.canScrollForward }
        .distinctUntilChanged()
        .collect { (_, hidden) ->
          if (hidden && isFollowingBottom && !listState.isScrollInProgress && findQuery.isBlank()) {
            listState.scrollToItem((listState.layoutInfo.totalItemsCount - 1).coerceAtLeast(0), Int.MAX_VALUE / 4)
          }
        }
    }

    // Sub-pixel `?before=` prepend anchor restoration (`0.0 px` visual jump!)
    LaunchedEffect(state.prependGeneration) {
      val anchor = prePrependAnchor ?: return@LaunchedEffect
      val newIdx = visibleTurns.indexOfFirst { it.id == anchor.first }
      if (newIdx >= 0) {
        listState.scrollToItem(newIdx, anchor.second)
      }
      prePrependAnchor = null
    }

    // Monitor scroll position for re-entering follow mode & triggering `?before=` earlier history pagination
    LaunchedEffect(listState, state.earlierHasMore, state.loadingEarlier) {
      snapshotFlow {
        val info = listState.layoutInfo
        val firstIdx = listState.firstVisibleItemIndex
        val firstOff = listState.firstVisibleItemScrollOffset
        val firstKey = info.visibleItemsInfo.firstOrNull()?.key as? String
        val lastVis = info.visibleItemsInfo.lastOrNull()
        val atBottom = if (lastVis == null || info.totalItemsCount <= 1) {
          true
        } else {
          lastVis.index >= info.totalItemsCount - 1 &&
            (lastVis.offset + lastVis.size - info.viewportEndOffset) <= 48
        }
         ScrollObservation(firstIdx, firstOff, firstKey, atBottom, info.totalItemsCount)
      }
        .distinctUntilChanged()
        .collect { obs ->
          if (obs.atBottom && !listState.isScrollInProgress) {
            isFollowingBottom = true
          }
          if (!isFollowingBottom && state.earlierHasMore && findQuery.isBlank()) {
            if (obs.firstIdx <= 4) {
              onPrefetchEarlierHistory()
            }
            if (obs.firstIdx <= 1 && !state.loadingEarlier && obs.firstKey != null) {
              prePrependAnchor = obs.firstKey to obs.firstOff
              onLoadEarlierHistory()
            }
          }
        }
    }

    // Message transcript: settled turns are keyed by `turn.id`, O(1) `ProjectedTurn.equals`, and pre-parsed off-main-thread!
    Box(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth()
        .nestedScroll(scrollEscapeConnection),
    ) {
      LazyColumn(
        state = listState,
        modifier = Modifier
          .fillMaxSize()
          .testTag("conversation_turn_list"),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
      ) {
        if (state.loadingEarlier) {
          item(key = "earlier_loading_spinner", contentType = "loader") {
            Box(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp), contentAlignment = Alignment.Center) {
              CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.muted)
            }
          }
        }

        items(
          items = visibleTurns,
          key = { it.id },
          contentType = { "projected_turn" },
        ) { turn ->
          ProjectedTurnRow(
            turn = turn,
            owner = owner,
            harnessId = session?.harnessId,
            modelLabel = session?.modelLabel,
            confirmedFiles = state.confirmedInlineFiles,
            isZh = isZh,
            onOpenSubagent = onOpenSubagentSession,
            onOpenFile = { path -> onOpenInlineFilePreview(path) },
            onFillPrompt = if (canEditCard) onFillCardPrompt else null,
            onSendPrompt = if (canSendCard) onSendCardPrompt else null,
            onOpenTurnChanges = {
              onSelectChangesScope("turn", turn.turnRecordId)
              changesSheetOpen = true
            },
            onForkTurn = if (turn.ownTurn != null) null else {
              { onForkFromTurn(turn.userText.ifBlank { turn.assistantText.take(200) }) }
            },
            onComposed = onSettledTurnComposed,
          )
          if (evidenceEnabled && turn.sessionEvidence.isNotEmpty()) {
            AgentSources(turn.sessionEvidence, sourceIndex, isZh) { source ->
              onOpenEvidence(sessionId, turn.contentVersion, source)
            }
          }
        }

        item(key = "live_streaming_tail", contentType = "live_tail") {
          LiveStreamingTailObserver(
            liveStreamFlow = effectiveLiveFlow,
            isUserScrolling = listState.isScrollInProgress,
            isFollowingBottom = isFollowingBottom,
            isZh = isZh,
            onKeepPinnedToBottom = {
              if (isFollowingBottom && !listState.isScrollInProgress) {
                uiScope.launch {
                  runCatching { listState.scrollToItem((totalListCount - 1).coerceAtLeast(0), Int.MAX_VALUE / 4) }
                }
              }
            },
            onLiveComposed = onLiveTailComposed,
          )
        }
      }

      if (!isFollowingBottom && visibleTurns.isNotEmpty()) {
        ReturnToLatest(Modifier.align(Alignment.BottomCenter), isZh) {
          isFollowingBottom = true
          uiScope.launch { listState.animateScrollToItem((totalListCount - 1).coerceAtLeast(0)) }
        }
      }
    }

    ConversationDecisions(
      state = state,
      sessionId = sessionId,
      answerEnabled = state.contentWindowOpen && state.pendingWrite == null && !state.sendingPrompt && !answerPending,
      onDecideApproval = onDecideApproval,
      onAnswerQuestion = onAnswerQuestion,
      onSubmitDispatchReview = onSubmitDispatchReview,
    )

    val facts = state.sessionFacts
    facts?.goal?.let { goal ->
      GoalStrip(
        goal = goal,
        mayRun = state.mayRun && session?.archived != true,
        canSend = { command ->
          state.contentWindowOpen && !state.privacyCurtainVisible && !answerPending && !facts.contextCleared &&
            sessionId !in state.stopsInFlight && state.queuedPrompts.none { it.text == command }
        },
        isZh = isZh,
        onCommand = onGoalCommand,
      )
    }

    // Window-isolated Prompt Queue (`native/android/AGENTS.md` invariant!)
    if (state.queuedPrompts.isNotEmpty()) {
      val queueWritable = (state.projectAccess?.writable ?: true) &&
        state.contentWindowOpen &&
        !state.privacyCurtainVisible &&
        state.pendingWrite == null &&
        !state.sendingPrompt &&
        state.selectedSession?.archived != true
      key(state.activeHostId, sessionId, state.contentWindowExpiresAtMs) {
        PromptQueue(
          rows = state.queuedPrompts,
          canAct = queueWritable,
          isRunning = isRunning || state.activeApprovals.isNotEmpty(),
          hasApprovals = state.activeApprovals.isNotEmpty(),
          supportsResume = state.queueResumeSupported,
          hasRunId = state.selectedSession?.runId != null,
          isZh = isZh,
          onSteerOrSend = onSteerQueuedPrompt,
          onResume = onResumeQueuedPrompts,
          onClear = onClearQueuedPrompts,
          onMove = onMoveQueuedPrompt,
          onEdit = { editingQueueItem = it },
          onDelete = onDeleteQueuedPrompt,
        )
      }
    }

    // Inline SWR `@` File / Agent Mention Popup (`MentionComposer.swift`)
    if (state.mentionCandidates.isNotEmpty()) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 12.dp, vertical = 3.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.raised)
          .border(1.dp, colors.lineStrong, RoundedCornerShape(10.dp))
          .heightIn(max = 196.dp)
          .verticalScroll(rememberScrollState())
          .testTag("mention_suggestions_menu"),
      ) {
        Text(
          text = if (isZh) "项目文件 (@)" else "Project Files (@)",
          style = MaterialTheme.typography.labelSmall,
          color = colors.muted,
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
        )
        state.mentionCandidates.take(8).forEach { entry ->
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .clickable {
                val token = if (entry.rootId.isNotEmpty()) "@${entry.rootId}:${entry.path} " else "@${entry.path} "
                composer.replace(composer.text.substringBeforeLast('@') + token)
              }
              .heightIn(min = 42.dp)
              .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text(
              text = entry.name,
              fontFamily = FontFamily.Monospace,
              fontSize = 12.sp,
              fontWeight = FontWeight.Medium,
              color = colors.contentPathInk,
              maxLines = 1,
            )
            Spacer(Modifier.width(8.dp))
            Text(
              text = entry.path,
              style = MaterialTheme.typography.bodySmall,
              color = colors.muted,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f),
            )
            if (entry.ignored) {
              Text(if (isZh) "已忽略" else "Ignored", style = MaterialTheme.typography.labelSmall, color = colors.faint)
            }
          }
        }
      }
    }

    val marked = sessionId in state.clearingSessions
    val cleared = facts?.contextCleared == true
    if (marked || cleared) ClearingStrip(engineDisplayName(session?.harnessId), cleared, isZh) { onMarkClearing(false) }

    val slash = state.slashContext(isRunning)
    val slashMenu = remember(composer.text, composer.caret, facts, state.promptTemplates, slash, isZh) {
      val caret = composer.caret
      if (caret == null || facts == null) null
      else SlashMenus.menu(composer.text, caret, facts.commands, state.promptTemplates, slash, isZh)
    }
    if (slashMenu != null) SlashSuggestions(slashMenu, session?.harnessId, isZh) { option ->
      SlashMenus.complete(slashMenu, option, composer.text)?.let {
        composer.place(it)
        composerFocus.requestFocus()
      }
    }

    // Concentric Composer (`26.dp` outer capsule, `4.dp` outer + `4.dp` inner = `8.dp` inset -> `36.dp` / `18.dp`-radius action button)
    ConcentricPromptComposer(
      composer = composer,
      focus = composerFocus,
      isRunning = isRunning,
      answerPending = answerPending,
      followUpSteerPreferred = state.followUpSteerPreferred,
      attachments = attachments,
      recipient = owner?.name ?: engineDisplayName(session?.harnessId),
      isZh = isZh,
      clearing = when {
        marked -> true
        state.clearRefusal() == null && state.mayRun && !isRunning && !answerPending -> false
        else -> null
      },
      onMarkClearing = onMarkClearing,
      onToggleFollowUpMode = onToggleFollowUpMode,
      onPickAttachment = { runCatching { filePickerLauncher.launch("*/*") } },
      onRemoveAttachment = onRemoveAttachment,
      onOpenReferenceSession = { referenceSessionSheetOpen = true },
      onOpenFilesSheet = {
        onOpenFiles()
        filesSheetOpen = true
      },
      onStartVoice = {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        }
        runCatching { voiceLauncher.launch(intent) }
      },
      onCancelRun = onCancelRun,
      onSubmit = { queue, steer ->
        when (val decision = SlashMenus.decide(composer.text, slash, isZh)) {
          SlashDecision.Send -> {
            isFollowingBottom = true
            onSendPrompt(composer.text, queue, steer)
          }
          is SlashDecision.Unavailable -> onNotice(decision.reason)
          is SlashDecision.Open -> when (decision.action) {
            SlashAction.CLEAR -> {
              onMarkClearing(true)
              composer.replace(decision.argument)
            }
            SlashAction.NEW -> newSessionPrompt = decision.argument
            SlashAction.CHANGES -> {
              composer.replace(decision.argument)
              onOpenChanges()
              changesSheetOpen = true
            }
            // Not offered here, so `decide` has refused them.
            SlashAction.SIDE_QUESTION, SlashAction.FORK, SlashAction.MODEL, SlashAction.THINKING, SlashAction.PERMISSIONS -> Unit
          }
        }
      },
    )
  }

  // Sheets & Modals
  if (findSheetOpen) {
    ConversationFindAndIndexSheet(
      turns = state.projectedTurns,
      query = findQuery,
      isZh = isZh,
      onQueryChange = { findQuery = it },
      onJumpToTurn = { turnId ->
        findSheetOpen = false
        findQuery = ""
        val idx = state.projectedTurns.indexOfFirst { it.id == turnId }
        if (idx >= 0) {
          val loaderOffset = if (state.loadingEarlier) 1 else 0
          isFollowingBottom = false
          uiScope.launch { listState.scrollToItem(idx + loaderOffset) }
        }
      },
      onDismiss = { findSheetOpen = false },
    )
  }

  if (changesSheetOpen) {
    GitChangesBottomSheet(
      scope = state.changesScope,
      turns = state.changeTurns,
      selectedTurnId = state.selectedChangeTurnId,
      files = state.changedFiles,
      selectedPath = state.selectedDiffPath,
      diffLines = state.selectedDiffLines,
      diffText = state.selectedDiffText,
      isZh = isZh,
      onSelectScope = onSelectChangesScope,
      onUndoOrRedoTurn = onUndoOrRedoTurn,
      onSelectFile = onSelectDiffFile,
      onDismiss = { changesSheetOpen = false },
    )
  }

  if (filesSheetOpen || state.previewFileContent != null || state.previewImageBytes != null) {
    ProjectFilesBottomSheet(
      entries = state.projectFiles,
      previewTitle = state.previewFileTitle,
      previewContent = state.previewFileContent,
      previewImageBytes = state.previewImageBytes,
      isZh = isZh,
      onSelectEntry = onSelectProjectFile,
      onInsertMention = { path ->
        composer.replace(if (composer.text.isBlank()) "@$path " else "${composer.text} @$path ")
        filesSheetOpen = false
        onCloseFilePreview()
      },
      onClosePreview = onCloseFilePreview,
      onDismiss = {
        filesSheetOpen = false
        onCloseFilePreview()
      },
    )
  }

  if (referenceSessionSheetOpen) {
    ModalBottomSheet(
      onDismissRequest = { referenceSessionSheetOpen = false },
      containerColor = colors.raised,
      shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
      Column(modifier = Modifier.fillMaxWidth().padding(20.dp)) {
        Text(if (isZh) "引用其他会话上下文" else "Reference Another Session", style = MaterialTheme.typography.titleMedium, color = colors.ink)
        Spacer(Modifier.height(8.dp))
        val candidates = state.sessions.filter { it.id != sessionId && !it.archived }.take(10)
        if (candidates.isEmpty()) {
          Text(if (isZh) "暂无其他可引用会话" else "No other sessions available", color = colors.muted)
        } else {
          LazyColumn(modifier = Modifier.heightIn(max = 300.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            items(candidates, key = { it.id }) { s ->
              Row(
                modifier = Modifier
                  .fillMaxWidth()
                  .clip(RoundedCornerShape(10.dp))
                  .background(colors.sunken)
                  .clickable {
                    val token = "[conversation-ref:${s.id}]"
                    composer.replace(if (composer.text.isBlank()) "$token " else "${composer.text}\n$token ")
                    referenceSessionSheetOpen = false
                  }
                  .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                EngineTile(harnessId = s.harnessId, size = 16.dp)
                Spacer(Modifier.width(8.dp))
                Column(modifier = Modifier.weight(1f)) {
                  Text(s.title, style = MaterialTheme.typography.bodyMedium, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                  Text(s.projectName, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                }
              }
            }
          }
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }

  editingQueueItem?.let { qItem ->
    var editedText by rememberSaveable(qItem.id) { mutableStateOf(qItem.text) }
    ModalBottomSheet(
      onDismissRequest = { editingQueueItem = null },
      containerColor = colors.raised,
      shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
      Column(modifier = Modifier.fillMaxWidth().padding(20.dp)) {
        Text(if (isZh) "编辑排队消息" else "Edit Queued Prompt", style = MaterialTheme.typography.titleMedium, color = colors.ink)
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
          value = editedText,
          onValueChange = { editedText = it },
          minLines = 3,
          maxLines = 8,
          shape = RoundedCornerShape(16.dp),
          modifier = Modifier.fillMaxWidth(),
        )
        if (qItem.attachmentCount > 0) {
          Spacer(Modifier.height(6.dp))
          Text(
            text = if (isZh) "保留原消息的 ${qItem.attachmentCount} 个已上传附件" else "Keeps ${qItem.attachmentCount} existing attachments",
            style = MaterialTheme.typography.bodySmall,
            color = colors.muted,
          )
        }
        Spacer(Modifier.height(12.dp))
        Button(
          onClick = {
            val txt = editedText
            editingQueueItem = null
            onEditQueuedPrompt(qItem.id, txt, qItem.contentRevision)
          },
          enabled = editedText.isNotBlank(),
          colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas),
          shape = RoundedCornerShape(999.dp),
          modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
        ) {
          Text(if (isZh) "保存修改" else "Save")
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }

  newSessionPrompt?.let { words ->
    NewSessionBottomSheet(
      state = state,
      seedWorkItem = null,
      near = session,
      initialPrompt = words.ifBlank { null },
      onDismiss = { newSessionPrompt = null },
      onCreate = { prompt, harness, workspace, worktree, _ ->
        newSessionPrompt = null
        onStartBeside(prompt, harness, workspace, worktree)
      },
    )
  }
}

private data class ScrollObservation(
  val firstIdx: Int,
  val firstOff: Int,
  val firstKey: String?,
  val atBottom: Boolean,
  val totalCount: Int,
)

/**
 * Mathematically concentric composer matching iOS `DictationInputSurface.swift` + `PromptComposer.swift`:
 * - Outer bar: `26.dp` corner radius (`colors.raised`, `1.dp` `colors.lineStrong` border).
 * - Inner controls sit at `4.dp` container padding + `4.dp` button padding = `8.dp` inset -> `36.dp` tall (`18.dp` radius)
 *   action capsule (`26 - 8 = 18` -> strictly concentric!) inside a `44.dp` hit target.
 */
@Composable
private fun ConcentricPromptComposer(
  composer: ComposerText,
  focus: FocusRequester,
  isRunning: Boolean,
  answerPending: Boolean,
  followUpSteerPreferred: Boolean,
  attachments: List<ComposerAttachmentItem>,
  recipient: String,
  isZh: Boolean,
  /** Whether the next message starts a new context. Null: that cannot be chosen now. */
  clearing: Boolean?,
  onMarkClearing: (Boolean) -> Unit,
  onToggleFollowUpMode: (Boolean) -> Unit,
  onPickAttachment: () -> Unit,
  onRemoveAttachment: (String) -> Unit,
  onOpenReferenceSession: () -> Unit,
  onOpenFilesSheet: () -> Unit,
  onStartVoice: () -> Unit,
  onCancelRun: () -> Unit,
  onSubmit: (queue: Boolean, steer: Boolean) -> Unit,
) {
  val colors = LocalLatchColors.current
  var plusMenuOpen by remember { mutableStateOf(false) }
  val draft = composer.text
  val hasContent = draft.isNotBlank() || attachments.any { it.uploadedAttachmentId != null }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .background(colors.canvas)
      .padding(horizontal = 12.dp, vertical = 6.dp),
  ) {
    // Attachment upload tray (`64.dp` tiles with progress / remove button)
    if (attachments.isNotEmpty()) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .padding(bottom = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        attachments.forEach { att ->
          Row(
            modifier = Modifier
              .clip(RoundedCornerShape(14.dp))
              .background(colors.sunken)
              .border(1.dp, if (att.error != null) colors.red else colors.line, RoundedCornerShape(14.dp))
              .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            if (att.uploadedAttachmentId == null && att.error == null) {
              CircularProgressIndicator(
                progress = { att.progressPercent / 100f },
                modifier = Modifier.size(16.dp),
                strokeWidth = 2.dp,
                color = colors.accent,
              )
            }
            Column(modifier = Modifier.widthIn(max = 140.dp)) {
              Text(att.name, style = MaterialTheme.typography.labelMedium, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
              Text(att.error ?: att.sizeLabel, style = MaterialTheme.typography.labelSmall, color = if (att.error != null) colors.red else colors.muted)
            }
            Icon(
              imageVector = Icons.Filled.Close,
              contentDescription = if (isZh) "移除附件" else "Remove",
              tint = colors.muted,
              modifier = Modifier
                .size(18.dp)
                .clickable { onRemoveAttachment(att.localId) },
            )
          }
        }
      }
    }

    // Running-turn follow-up mode toggle bar (`引导本轮` vs `排到下一轮`) placed cleanly above the input bar
    if (isRunning && hasContent) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 4.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Row(
          modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (followUpSteerPreferred) colors.accentSoft else colors.sunken)
            .border(1.dp, if (followUpSteerPreferred) colors.accent else colors.line, RoundedCornerShape(999.dp))
            .clickable { onToggleFollowUpMode(true) }
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .testTag("composer_steer_btn"),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(
            text = if (isZh) "↑ 引导本轮" else "↑ Steer now",
            style = MaterialTheme.typography.labelMedium,
            color = if (followUpSteerPreferred) colors.accentInk else colors.muted,
          )
        }
        Row(
          modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (!followUpSteerPreferred) colors.rowSelectedFill else colors.sunken)
            .border(1.dp, if (!followUpSteerPreferred) colors.ink else colors.line, RoundedCornerShape(999.dp))
            .clickable { onToggleFollowUpMode(false) }
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .testTag("composer_queue_btn"),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(
            text = if (isZh) "+ 排到下一轮" else "+ Queue next",
            style = MaterialTheme.typography.labelMedium,
            color = if (!followUpSteerPreferred) colors.ink else colors.muted,
          )
        }
        Spacer(Modifier.weight(1f))
        TextButton(
          onClick = onCancelRun,
          contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
          modifier = Modifier.heightIn(min = 32.dp),
        ) {
          Text(if (isZh) "停止本轮" else "Stop", style = MaterialTheme.typography.labelMedium, color = colors.red)
        }
      }
    }

    // Concentric 26.dp Pill-to-Card Bar
    val outerShape = RoundedCornerShape(26.dp)
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .clip(outerShape)
        .background(colors.raised)
        .border(1.dp, colors.lineStrong, outerShape)
        .padding(4.dp),
      verticalAlignment = Alignment.Bottom,
    ) {
      // Leading `+` concentric circle (`34.dp` inside `44.dp` touch target)
      Box(
        modifier = Modifier
          .size(44.dp)
          .clickable { plusMenuOpen = true }
          .testTag("composer_plus_btn"),
        contentAlignment = Alignment.Center,
      ) {
        Box(
          modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(colors.sunken),
          contentAlignment = Alignment.Center,
        ) {
          Icon(Icons.Filled.Add, contentDescription = if (isZh) "更多输入项" else "More", tint = colors.ink2, modifier = Modifier.size(18.dp))
        }

        DropdownMenu(expanded = plusMenuOpen, onDismissRequest = { plusMenuOpen = false }) {
          DropdownMenuItem(
            text = { Text(if (isZh) "添加图片或文件…" else "Attach Photo or File…") },
            onClick = {
              plusMenuOpen = false
              onPickAttachment()
            },
          )
          DropdownMenuItem(
            text = { Text(if (isZh) "@ 引用项目文件" else "@ Mention Project File") },
            modifier = Modifier.testTag("composer_mention_btn"),
            onClick = {
              plusMenuOpen = false
              onOpenFilesSheet()
            },
          )
          DropdownMenuItem(
            text = { Text(if (isZh) "引用其他会话" else "Reference Session") },
            onClick = {
              plusMenuOpen = false
              onOpenReferenceSession()
            },
          )
          DropdownMenuItem(
            text = { Text(if (isZh) "/ 插入命令" else "/ Slash Command") },
            modifier = Modifier.testTag("composer_slash_btn"),
            onClick = {
              plusMenuOpen = false
              composer.replace(if (draft.isEmpty()) "/" else "$draft /")
              focus.requestFocus()
            },
          )
          if (clearing != null) DropdownMenuItem(
            text = { Text(if (clearing) (if (isZh) "保留上下文" else "Keep context") else if (isZh) "清空上下文" else "Clear context") },
            modifier = Modifier.testTag("composer_clear_context"),
            onClick = {
              plusMenuOpen = false
              onMarkClearing(!clearing)
            },
          )
        }
      }

      // The same file and command actions stay in the plus menu when the recipient needs this space.
      val compact = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.width.toDp() < 360.dp || fontScale > 1.15f }
      if (draft.isEmpty() && !compact) {
        Row(
          modifier = Modifier.padding(bottom = 10.dp),
          horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
          Text(
            text = "/",
            fontFamily = FontFamily.Monospace,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            color = colors.muted,
            modifier = Modifier
              .clip(RoundedCornerShape(6.dp))
              .clickable {
                composer.replace("/")
                focus.requestFocus()
              }
              .padding(horizontal = 6.dp, vertical = 4.dp)
              .testTag("composer_quick_slash"),
          )
          Text(
            text = "@",
            fontFamily = FontFamily.Monospace,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            color = colors.muted,
            modifier = Modifier
              .clip(RoundedCornerShape(6.dp))
              .clickable { onOpenFilesSheet() }
              .padding(horizontal = 6.dp, vertical = 4.dp)
              .testTag("composer_quick_at"),
          )
        }
      }

      // Lightweight zero-overhead `BasicTextField`
      Box(
        modifier = Modifier
          .weight(1f)
          .padding(horizontal = 6.dp, vertical = 11.dp),
        contentAlignment = Alignment.CenterStart,
      ) {
        if (draft.isEmpty()) {
          Text(
            text = if (isZh) "回复 $recipient…" else "Reply to $recipient…",
            style = MaterialTheme.typography.bodyLarge,
            color = colors.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        BasicTextField(
          value = composer.value,
          onValueChange = composer::type,
          textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.ink),
          cursorBrush = SolidColor(colors.accent),
          maxLines = 6,
          modifier = Modifier
            .fillMaxWidth()
            .focusRequester(focus)
            .semantics { contentDescription = if (isZh) "回复 $recipient" else "Reply to $recipient" }
            .testTag("composer_input"),
        )
      }

      // Voice dictation button (`44.dp` touch target)
      Box(
        modifier = Modifier
          .size(44.dp)
          .clickable(onClick = onStartVoice)
          .testTag("composer_voice_btn"),
        contentAlignment = Alignment.Center,
      ) {
        Icon(
          imageVector = Icons.Outlined.Mic,
          contentDescription = if (isZh) "语音输入" else "Voice input",
          tint = colors.muted,
          modifier = Modifier.size(20.dp),
        )
      }

      // Concentric Trailing Action (`36.dp` capsule inside `44.dp` padded slot -> `18.dp` radius concentric with `26.dp` bar!)
      val showsStop = isRunning && (!hasContent || answerPending)
      if (showsStop) {
        Box(
          modifier = Modifier
            .size(44.dp)
            .padding(4.dp)
            .clip(CircleShape)
            .background(colors.ink)
            .clickable(onClick = onCancelRun)
            .testTag("composer_stop_btn")
            .semantics { contentDescription = if (isZh) "停止这一轮" else "Stop current run" },
          contentAlignment = Alignment.Center,
        ) {
          Icon(
            imageVector = Icons.Filled.Stop,
            contentDescription = null,
            tint = colors.canvas,
            modifier = Modifier.size(16.dp),
          )
        }
      } else {
        val sendActive = hasContent && !answerPending
        Box(
          modifier = Modifier
            .size(44.dp)
            .padding(4.dp)
            .clip(CircleShape)
            .background(if (sendActive) colors.accent else colors.bubble)
            .clickable(enabled = sendActive) {
              if (isRunning) {
                onSubmit(!followUpSteerPreferred, followUpSteerPreferred)
              } else {
                onSubmit(false, false)
              }
            }
            .testTag("composer_send_btn")
            .semantics {
              contentDescription = when {
                isRunning && followUpSteerPreferred -> "立即发送，引导本轮"
                isRunning -> "排到下一轮"
                else -> "发送消息"
              }
            },
          contentAlignment = Alignment.Center,
        ) {
          Icon(
            imageVector = Icons.Filled.ArrowUpward,
            contentDescription = null,
            tint = if (sendActive) Color.White else colors.faint,
            modifier = Modifier.size(18.dp),
          )
        }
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

private fun trimQueueConfirmSuffix(reason: String?): String? {
  var text = reason?.takeIf { it.isNotBlank() && it != "发送第一条后，后续消息将依次发送" } ?: return null
  val suffixes = listOf(
    "，请确认后继续发送", "，请核对后继续发送", "，请确认后发送", ", 请确认后发送", "，请检查后发送",
    "，请确认队列", "，请核对队列", "，请检查队列",
    "请确认后继续发送", "请核对后继续发送", "请确认后发送", "请检查后发送", "请确认队列", "请核对队列", "请检查队列",
  )
  for (suffix in suffixes) {
    if (text.endsWith(suffix)) {
      text = text.removeSuffix(suffix)
      break
    }
  }
  return text.trim(' ', '，', ',', '。', '.').takeIf { it.isNotEmpty() }
}

private data class AndroidQueueAnalysis(
  val allFreeOfDelivery: Boolean,
  val hasSteerUnknown: Boolean,
  val uncertainHead: QueuedPromptItem?,
  val droppedItems: List<QueuedPromptItem>,
  val parkedTotal: Int,
  val firstParkedReason: String?,
  val resumable: List<QueuedPromptItem>,
  val resumableIds: Set<String>,
)

/**
 * Window/host/session-isolated Prompt Queue (`QueueDrawer.tsx` & `Drawers.swift` parity + `native/android/AGENTS.md`):
 * - Collapsed by default (`prompt_queue_toggle`), showing total count and highest-priority warning status.
 * - Expanded (`prompt_queue_items`) shows a queue-level confirmation/clear action bar above Host-ordered items,
 *   row-level `"引导"` (running & steerable), `"发送"` (idle confirmed head), or `"重试"` (idle uncertain head),
 *   and `⋯` overflow (`上移`, `下移`, `编辑`, `移除`).
 */
@Composable
private fun PromptQueue(
  rows: List<QueuedPromptItem>,
  canAct: Boolean,
  isRunning: Boolean,
  hasApprovals: Boolean,
  supportsResume: Boolean,
  hasRunId: Boolean,
  isZh: Boolean,
  onSteerOrSend: (QueuedPromptItem) -> Unit,
  onResume: () -> Unit,
  onClear: (scope: String) -> Unit,
  onMove: (itemId: String, delta: Int) -> Unit,
  onEdit: (QueuedPromptItem) -> Unit,
  onDelete: (String) -> Unit,
) {
  val colors = LocalLatchColors.current
  var expanded by remember { mutableStateOf(false) }
  var confirmClearKey by remember { mutableStateOf<String?>(null) }
  val status = remember(rows) { rows.maxOf { it.status } }
  val attention = status >= QueueStatus.PAUSED
  val tint = when {
    status == QueueStatus.DROPPED -> colors.red
    attention -> colors.amber
    else -> colors.ink2
  }
  val shape = RoundedCornerShape(16.dp)
  val action = if (expanded) (if (isZh) "收起队列" else "Collapse queue") else (if (isZh) "展开队列" else "Expand queue")
  val clearKey = remember(rows) { rows.joinToString(",") { "${it.id}:${it.contentRevision}" } }
  val confirmingClear = expanded && canAct && confirmClearKey == clearKey

  val analysis = remember(rows) {
    var allFree = true
    var steerUnknown = false
    var parkedCount = 0
    var firstParkedReason: String? = null
    var prefixOpen = true
    val dropped = ArrayList<QueuedPromptItem>()
    val rawResumable = ArrayList<QueuedPromptItem>()
    for (row in rows) {
      if (row.delivery != null || row.status == QueueStatus.SENDING) {
        allFree = false
        if (row.delivery == "steer-unknown") steerUnknown = true
        prefixOpen = false
      } else if (row.status == QueueStatus.DROPPED) {
        dropped.add(row)
        prefixOpen = false
      } else if (row.status == QueueStatus.PAUSED) {
        parkedCount++
        if (firstParkedReason == null) firstParkedReason = row.reason
        if (prefixOpen) rawResumable.add(row)
      }
    }
    val effectiveResumable = if (allFree && !steerUnknown && dropped.isEmpty()) rawResumable else emptyList()
    AndroidQueueAnalysis(
      allFreeOfDelivery = allFree,
      hasSteerUnknown = steerUnknown,
      uncertainHead = rows.firstOrNull()?.takeIf { it.delivery == "uncertain" },
      droppedItems = dropped,
      parkedTotal = parkedCount,
      firstParkedReason = firstParkedReason,
      resumable = effectiveResumable,
      resumableIds = effectiveResumable.map { it.id }.toSet(),
    )
  }
  val allFreeOfDelivery = analysis.allFreeOfDelivery
  val hasSteerUnknown = analysis.hasSteerUnknown
  val uncertainHead = analysis.uncertainHead
  val droppedItems = analysis.droppedItems
  val parkedTotal = analysis.parkedTotal
  val resumable = analysis.resumable
  val resumableIds = analysis.resumableIds
  val queueHealthy = parkedTotal == 0 && droppedItems.isEmpty() && allFreeOfDelivery
  val canOrderRows = canAct && allFreeOfDelivery && rows.size > 1
  val canConfirm = canAct && supportsResume && resumable.isNotEmpty() && (!isRunning || hasRunId)
  val sharedPauseRaw = resumable.firstOrNull()?.reason ?: analysis.firstParkedReason
  val sharedCause = trimQueueConfirmSuffix(sharedPauseRaw)

  val barSummary: String? = when {
    hasSteerUnknown -> if (isZh) "追加结果未确认，请核对会话记录并移除后再继续。" else "An added message is unconfirmed. Check the conversation and remove it first."
    uncertainHead != null -> if (isZh) "第 1 条发送结果未确认，请核对会话记录后再重试或移除。" else "The first message’s delivery is unconfirmed. Check the conversation, then retry or remove."
    droppedItems.isNotEmpty() -> if (droppedItems.size == rows.size) {
      if (isZh) "全部排队消息因权限或配置变化无法发送。" else "No queued messages can be sent after permission or session changes."
    } else if (parkedTotal > 0) {
      if (isZh) "有 ${droppedItems.size} 条失效消息阻塞队列，移除后可确认恢复。" else "${droppedItems.size} unsent message(s) block the queue. Remove to confirm the rest."
    } else {
      if (isZh) "有 ${droppedItems.size} 条失效消息阻塞队列，移除后恢复正常排队。" else "${droppedItems.size} unsent message(s) block the queue. Remove to continue."
    }
    resumable.isNotEmpty() -> {
      val prefix = sharedCause?.let { "$it · " } ?: ""
      if (canConfirm) {
        if (isRunning) {
          prefix + if (isZh) {
            if (resumable.size > 1) "确认后恢复排队，本轮完成将依次自动发送" else "确认后恢复排队，本轮完成将自动发送"
          } else {
            if (resumable.size > 1) "Confirm to resume; will send in order after this turn" else "Confirm to resume; will send after this turn"
          }
        } else {
          prefix + if (isZh) {
            if (resumable.size > 1) "确认后恢复排队，下一轮完成将依次自动发送" else "确认后恢复排队，下一轮完成将自动发送"
          } else {
            if (resumable.size > 1) "Confirm to resume; will send in order after the next turn" else "Confirm to resume; will send after the next turn"
          }
        }
      } else if (canAct && !supportsResume) {
        if (isZh) "当前电脑暂不支持直接恢复排队，请等空闲时手动发送或更新应用。" else "Cannot restore a paused queue without sending on this computer. Send manually when idle or update Latch."
      } else {
        sharedCause ?: sharedPauseRaw ?: if (isZh) "排队已暂停" else "Queue paused"
      }
    }
    parkedTotal > 0 -> sharedCause ?: sharedPauseRaw ?: if (isZh) "排队已暂停" else "Queue paused"
    else -> null
  }
  val confirmLabel = if (resumable.size == 1) {
    if (isZh) "确认恢复" else "Confirm queue"
  } else {
    if (isZh) "确认全部恢复 (${resumable.size})" else "Confirm all (${resumable.size})"
  }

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
        .clickable(role = Role.Button, onClickLabel = action) {
          confirmClearKey = null
          expanded = !expanded
        }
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
        text = if (status == QueueStatus.WAITING) {
          if (isRunning) "" else (if (isZh) "下一轮后发送" else "After next turn")
        } else {
          status.label(isZh)
        },
        style = MaterialTheme.typography.labelMedium,
        color = if (attention) tint else colors.muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f),
      )
      Icon(if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, null, Modifier.size(20.dp), colors.muted)
    }
    if (expanded) {
      if (barSummary != null) {
        HorizontalDivider(color = colors.line)
        val isErrorBar = droppedItems.isNotEmpty() && !hasSteerUnknown && uncertainHead == null
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag("prompt_queue_bar"),
          verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          if (confirmingClear) {
            val hasUnknown = rows.any { it.delivery in listOf("uncertain", "steer-unknown", "sending") }
            Text(
              text = if (isZh) {
                if (hasUnknown) "确认清空全部 ${rows.size} 条（含未确认项）？" else "确认清空全部 ${rows.size} 条排队消息？"
              } else {
                if (hasUnknown) "Clear all ${rows.size} messages (including unconfirmed)?" else "Clear all ${rows.size} queued messages?"
              },
              style = MaterialTheme.typography.bodySmall,
              color = colors.ink2,
            )
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
              Box(
                modifier = Modifier
                  .clip(RoundedCornerShape(999.dp))
                  .clickable { confirmClearKey = null }
                  .padding(horizontal = 10.dp, vertical = 5.dp),
              ) {
                Text(if (isZh) "取消" else "Cancel", style = MaterialTheme.typography.labelMedium, color = colors.muted)
              }
              Spacer(Modifier.width(6.dp))
              Box(
                modifier = Modifier
                  .clip(RoundedCornerShape(999.dp))
                  .background(colors.red.copy(alpha = 0.12f))
                  .border(1.dp, colors.red.copy(alpha = 0.45f), RoundedCornerShape(999.dp))
                  .clickable {
                    confirmClearKey = null
                    onClear("all")
                  }
                  .padding(horizontal = 10.dp, vertical = 5.dp)
                  .testTag("queue_clear_confirm"),
              ) {
                Text(if (isZh) "确认清空" else "Clear all", style = MaterialTheme.typography.labelMedium, color = colors.red)
              }
            }
          } else {
            Text(
              text = barSummary,
              style = MaterialTheme.typography.bodySmall,
              color = if (isErrorBar) colors.red else colors.ink2,
            )
            if (canAct && (canConfirm || droppedItems.isNotEmpty() || rows.size > 1)) {
              Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                if (rows.size > 1 && droppedItems.size < rows.size) {
                  Box(
                    modifier = Modifier
                      .clip(RoundedCornerShape(999.dp))
                      .clickable(role = Role.Button) { confirmClearKey = clearKey }
                      .padding(horizontal = 10.dp, vertical = 5.dp)
                      .testTag("queue_clear_all"),
                  ) {
                    Text(if (isZh) "清空" else "Clear", style = MaterialTheme.typography.labelMedium, color = colors.muted)
                  }
                }
                if (droppedItems.isNotEmpty()) {
                  Box(
                    modifier = Modifier
                      .clip(RoundedCornerShape(999.dp))
                      .background(colors.sunken)
                      .border(1.dp, colors.lineStrong, RoundedCornerShape(999.dp))
                      .clickable(role = Role.Button) { onClear("dropped") }
                      .padding(horizontal = 10.dp, vertical = 5.dp)
                      .testTag("queue_clear_dropped"),
                  ) {
                    Text(
                      text = if (isZh) {
                        if (droppedItems.size == 1) "移除失效项" else "移除 ${droppedItems.size} 条失效项"
                      } else {
                        if (droppedItems.size == 1) "Remove unsent" else "Remove ${droppedItems.size} unsent"
                      },
                      style = MaterialTheme.typography.labelMedium,
                      color = colors.ink,
                    )
                  }
                }
                if (canConfirm) {
                  Box(
                    modifier = Modifier
                      .clip(RoundedCornerShape(999.dp))
                      .background(if (hasApprovals) colors.sunken else colors.accent)
                      .then(if (hasApprovals) Modifier.border(1.dp, colors.lineStrong, RoundedCornerShape(999.dp)) else Modifier)
                      .clickable(role = Role.Button) { onResume() }
                      .padding(horizontal = 12.dp, vertical = 5.dp)
                      .testTag("queue_resume_confirm"),
                  ) {
                    Text(
                      text = confirmLabel,
                      style = MaterialTheme.typography.labelMedium,
                      color = if (hasApprovals) colors.ink else Color.White,
                    )
                  }
                }
              }
            }
          }
        }
      }
      HorizontalDivider(color = colors.line)
      LazyColumn(modifier = Modifier.fillMaxWidth().heightIn(max = 184.dp).testTag("prompt_queue_items")) {
        itemsIndexed(rows, key = { _, item -> item.id }) { index, item ->
          var itemMenuOpen by remember { mutableStateOf(false) }
          val previous = rows.getOrNull(index - 1)
          val coveredByBar = barSummary != null && item.id in resumableIds &&
            (item.reason == null || item.reason == sharedPauseRaw || item.reason == "发送第一条后，后续消息将依次发送")
          val repeated = !coveredByBar && item.status == QueueStatus.PAUSED && previous?.status == item.status && previous.reason == item.reason
          val canSteerRow = canAct && isRunning && hasRunId && item.canSteer && item.delivery == null && item.status != QueueStatus.DROPPED
          val canRetryRow = canAct && !isRunning && index == 0 && item.delivery == "uncertain"
          val canSendNowRow = canAct && !isRunning && index == 0 && item.delivery == null &&
            ((queueHealthy && item.status == QueueStatus.WAITING) || (!supportsResume && item.status == QueueStatus.PAUSED))
          val editable = canAct && item.status != QueueStatus.DROPPED && item.delivery == null
          if (index > 0) HorizontalDivider(modifier = Modifier.padding(horizontal = 12.dp), color = colors.line)
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .padding(horizontal = 12.dp, vertical = 8.dp)
              .semantics {
                if (repeated || coveredByBar) stateDescription = item.reason ?: item.status.label(isZh)
              },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            Text((index + 1).toString(), style = MaterialTheme.typography.labelMedium, color = colors.muted)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
              if (item.text.isNotBlank()) {
                Text(item.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
              }
              if (item.attachmentCount > 0) {
                val count = item.attachmentCount
                val label = if (isZh) "$count 个附件" else if (count == 1) "1 attachment" else "$count attachments"
                Text(label, style = MaterialTheme.typography.bodySmall, color = colors.muted)
              }
              if (item.status != QueueStatus.WAITING && !coveredByBar && !repeated) {
                val reason = if (item.status == QueueStatus.SENDING) null else item.reason
                val color = when (item.status) {
                  QueueStatus.DROPPED -> colors.red
                  QueueStatus.SENDING -> colors.muted
                  else -> colors.amber
                }
                Text(reason ?: item.status.label(isZh), style = MaterialTheme.typography.bodySmall, color = color)
              }
            }

            if (canAct && item.status != QueueStatus.SENDING) {
              if (canSteerRow || canSendNowRow || canRetryRow) {
                Box(
                  modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.sunken)
                    .border(1.dp, colors.lineStrong, RoundedCornerShape(999.dp))
                    .clickable(role = Role.Button) { onSteerOrSend(item) }
                    .padding(horizontal = 10.dp, vertical = 5.dp)
                    .testTag("queue_primary_${item.id}"),
                ) {
                  Text(
                    text = when {
                      canSteerRow -> if (isZh) "引导" else "Steer"
                      canSendNowRow -> if (isZh) "发送" else "Send"
                      else -> if (isZh) "重试" else "Retry"
                    },
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.ink,
                  )
                }
              }

              Box {
                Text(
                  text = "⋯",
                  color = colors.muted,
                  modifier = Modifier
                    .clip(CircleShape)
                    .clickable(
                      role = Role.Button,
                      onClickLabel = if (isZh) "排队消息操作" else "Queued message actions",
                    ) { itemMenuOpen = true }
                    .semantics {
                      contentDescription = if (isZh) "排队消息操作" else "Queued message actions"
                    }
                    .padding(horizontal = 8.dp, vertical = 6.dp)
                    .testTag("queue_more_${item.id}"),
                )
                DropdownMenu(expanded = itemMenuOpen, onDismissRequest = { itemMenuOpen = false }) {
                  if (canSteerRow || canSendNowRow || canRetryRow) {
                    DropdownMenuItem(
                      text = {
                        Text(
                          when {
                            canSteerRow -> if (isZh) "立即引导本轮" else "Steer Now"
                            canSendNowRow -> if (isZh) "立即发送" else "Send Now"
                            else -> if (isZh) "重试发送" else "Retry Send"
                          },
                        )
                      },
                      onClick = {
                        itemMenuOpen = false
                        onSteerOrSend(item)
                      },
                    )
                  }
                  if (canOrderRows && index > 0) {
                    DropdownMenuItem(
                      text = { Text(if (isZh) "上移" else "Move Up") },
                      onClick = {
                        itemMenuOpen = false
                        onMove(item.id, -1)
                      },
                    )
                  }
                  if (canOrderRows && index < rows.lastIndex) {
                    DropdownMenuItem(
                      text = { Text(if (isZh) "下移" else "Move Down") },
                      onClick = {
                        itemMenuOpen = false
                        onMove(item.id, +1)
                      },
                    )
                  }
                  if (editable) {
                    DropdownMenuItem(
                      text = { Text(if (isZh) "编辑内容…" else "Edit…") },
                      onClick = {
                        itemMenuOpen = false
                        onEdit(item)
                      },
                    )
                  }
                  DropdownMenuItem(
                    text = { Text(if (isZh) "从队列移除" else "Remove", color = colors.red) },
                    onClick = {
                      itemMenuOpen = false
                      onDelete(item.id)
                    },
                  )
                }
              }
            }
          }
        }
      }
      if (barSummary == null && canAct && rows.size > 1) {
        HorizontalDivider(color = colors.line)
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
          horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          if (confirmingClear) {
            Text(
              text = if (isZh) "确认清空全部 ${rows.size} 条排队消息？" else "Clear all ${rows.size} queued messages?",
              style = MaterialTheme.typography.bodySmall,
              color = colors.ink2,
              modifier = Modifier.weight(1f),
            )
            Box(
              modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .clickable { confirmClearKey = null }
                .padding(horizontal = 10.dp, vertical = 4.dp),
            ) {
              Text(if (isZh) "取消" else "Cancel", style = MaterialTheme.typography.labelMedium, color = colors.muted)
            }
            Box(
              modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(colors.red.copy(alpha = 0.12f))
                .border(1.dp, colors.red.copy(alpha = 0.45f), RoundedCornerShape(999.dp))
                .clickable {
                  confirmClearKey = null
                  onClear("all")
                }
                .padding(horizontal = 10.dp, vertical = 4.dp)
                .testTag("queue_clear_confirm"),
            ) {
              Text(if (isZh) "确认清空" else "Clear all", style = MaterialTheme.typography.labelMedium, color = colors.red)
            }
          } else {
            Box(
              modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .clickable { confirmClearKey = clearKey }
                .padding(horizontal = 10.dp, vertical = 4.dp)
                .testTag("queue_clear_all"),
            ) {
              Text(if (isZh) "清空队列" else "Clear queue", style = MaterialTheme.typography.labelMedium, color = colors.muted)
            }
          }
        }
      }
    }
  }
}

/**
 * Renders one pre-computed `ProjectedTurn` (`TurnView.swift` parity):
 * - Zero `MarkdownParser.parseFull` or regex tokenization on the UI thread!
 * - Long user prompts (`> 600` chars) collapse cleanly with `"展开全文（共 N 字）"`.
 * - Metadata-only `AttachmentLabels` (`native/android/AGENTS.md` invariant: never auto-reads attachment bytes!).
 */
@Composable
private fun ProjectedTurnRow(
  turn: ProjectedTurn,
  owner: PersonalAgentItem?,
  harnessId: String?,
  modelLabel: String?,
  confirmedFiles: Set<String>,
  isZh: Boolean,
  onOpenSubagent: (String) -> Unit,
  onOpenFile: (String) -> Unit,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
  onOpenTurnChanges: () -> Unit,
  onForkTurn: (() -> Unit)?,
  onComposed: (() -> Unit)?,
) {
  SideEffect { onComposed?.invoke() }
  val colors = LocalLatchColors.current
  val context = LocalContext.current
  var showActions by rememberSaveable(turn.id) { mutableStateOf(false) }

  Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
    if (turn.freshContext) ClearedDivider(isZh)
    turn.ownTurn?.let { OwnTurnDivider(it, isZh) }
    // 1. User Opening Bubble (`18.dp` radius)
    if (turn.userText.isNotEmpty() || turn.userAttachments.isNotEmpty()) {
      var expandedLongPrompt by rememberSaveable(turn.id) { mutableStateOf(false) }
      val isLongPrompt = turn.userText.length > 600
      Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Column(
          verticalArrangement = Arrangement.spacedBy(8.dp),
          modifier = Modifier
            .fillMaxWidth(0.86f)
            .clip(RoundedCornerShape(18.dp))
            .background(colors.bubble)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        ) {
          if (turn.userText.isNotEmpty()) {
            val shownPrompt = if (isLongPrompt && !expandedLongPrompt) turn.userText.take(420) + "…" else turn.userText
            Text(shownPrompt, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
            if (isLongPrompt) {
              Text(
                text = if (expandedLongPrompt) (if (isZh) "收起长消息 ▴" else "Collapse ▴")
                else (if (isZh) "展开全文（共 ${turn.userText.length} 字）▾" else "Expand (${turn.userText.length} chars) ▾"),
                style = MaterialTheme.typography.labelMedium,
                color = colors.ink2,
                modifier = Modifier.clickable { expandedLongPrompt = !expandedLongPrompt }.padding(vertical = 2.dp),
              )
            }
          }
          AttachmentLabels(turn.userAttachments, isZh)
        }
      }
    }

    // 2. Steered mid-turn prompts (`已追加到本轮`)
    turn.steeredNotes.forEach { steered ->
      Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Text(
          text = when (steered.delivery) {
            "pending" -> if (isZh) "已追加，等待 Agent 读取" else "Waiting for the agent to read"
            "consumed" -> if (isZh) "Agent 已读取追加内容" else "Read by the agent"
            "not-delivered" -> if (isZh) "追加未送达，需要时请重新发送" else "Not delivered. Resend if needed."
            "unknown" -> if (isZh) "追加结果未确认，请先核对会话" else "Delivery unconfirmed. Check the conversation first."
            else -> if (isZh) "已追加到本轮" else "Steered into turn"
          },
          style = MaterialTheme.typography.labelSmall,
          color = when (steered.delivery) {
            "unknown" -> colors.amber
            "not-delivered" -> colors.red
            else -> colors.muted
          },
          modifier = Modifier.padding(bottom = 3.dp, end = 4.dp),
        )
        Column(
          verticalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier
            .fillMaxWidth(0.82f)
            .clip(RoundedCornerShape(16.dp))
            .background(colors.bubble)
            .padding(horizontal = 14.dp, vertical = 9.dp),
        ) {
          if (steered.text.isNotEmpty()) {
            Text(steered.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
          }
          AttachmentLabels(steered.attachments, isZh)
        }
      }
    }

    val hasAssistantContent = turn.assistantBlocks.isNotEmpty() || !turn.reasoning.isNullOrBlank() ||
      turn.toolCalls.isNotEmpty() || turn.uiCards.isNotEmpty() || turn.questionRecords.isNotEmpty() ||
      turn.assistantAttachments.isNotEmpty() || turn.subagentLinks.isNotEmpty()
    if (!hasAssistantContent) return@Column

    // 3. Personal chats use the same identity as the composer. The header keeps the engine visible.
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .clickable { showActions = !showActions }
        .padding(vertical = 2.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
      if (owner != null) AgentFace(hue = owner.hue, bracket = owner.bracket, eyes = owner.eyes, size = 22.dp)
      else EngineTile(harnessId = harnessId, size = 16.dp)
      Text(
        text = owner?.name ?: engineDisplayName(harnessId),
        style = MaterialTheme.typography.labelLarge,
        color = colors.ink2,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f, fill = false),
      )
      if (!modelLabel.isNullOrBlank()) {
        Text("· $modelLabel", style = MaterialTheme.typography.labelSmall, color = colors.muted, maxLines = 1,
          overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 148.dp))
      }
    }

    // 4. Collapsible Scroll-Clamped Thinking Box (full reasoning preserved, never truncated!)
    if (!turn.reasoning.isNullOrBlank()) {
      var expanded by rememberSaveable(turn.id) { mutableStateOf(false) }
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .border(0.5.dp, colors.line, RoundedCornerShape(10.dp))
          .clickable { expanded = !expanded }
          .padding(horizontal = 12.dp, vertical = 8.dp),
      ) {
        Text(
          text = if (expanded) (if (isZh) "▾ 思考过程" else "▾ Reasoning") else (if (isZh) "▸ 已完成思考" else "▸ Thought process"),
          style = MaterialTheme.typography.labelMedium,
          color = colors.muted,
        )
        if (expanded) {
          Spacer(Modifier.height(6.dp))
          Box(modifier = Modifier.fillMaxWidth().heightIn(max = 260.dp).verticalScroll(rememberScrollState())) {
            Text(turn.reasoning!!, style = MaterialTheme.typography.bodySmall, color = colors.muted)
          }
        }
      }
    }

    // 5. Grouped Tool Steps with 14-Role Shell Highlighting + 7-Color ANSI Output
    if (turn.toolCalls.isNotEmpty()) {
      ToolWorkSegmentCard(steps = turn.toolCalls, isZh = isZh, onOpenFile = onOpenFile)
    }

    for (record in turn.questionRecords) if (record.waited) key(record.messageId) { QuestionRecordView(record, isZh) }

    // 5b. Standalone Generative UI / MCP App tool cards in reading order
    if (turn.uiCards.isNotEmpty()) {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (card in turn.uiCards) {
          key(card.id) {
            ProjectedUiCardView(
              card = card,
              isZh = isZh,
              onFillPrompt = onFillPrompt,
              onSendPrompt = onSendPrompt,
              onOpenFile = onOpenFile,
            )
          }
        }
      }
    }

    // 6. Subagent links
    turn.subagentLinks.forEach { (subId, subTitle) ->
      OutlinedButton(
        onClick = { onOpenSubagent(subId) },
        modifier = Modifier.heightIn(min = 40.dp),
      ) {
        Text(
          text = if (isZh) "查看子 Agent：$subTitle" else "Inspect Subagent: $subTitle",
          color = colors.accentInk,
        )
      }
    }

    // 7. Pre-parsed Rich Markdown Blocks (keyed per block!)
    if (turn.proposedPlan) {
      Text(if (isZh) "建议计划" else "Proposed plan", style = MaterialTheme.typography.labelMedium, color = colors.muted)
    }
    if (turn.assistantBlocks.isNotEmpty()) {
      RichMarkdownBlocksView(
        blocks = turn.assistantBlocks,
        confirmedFiles = confirmedFiles,
        isZh = isZh,
        onOpenFile = onOpenFile,
        onFillPrompt = onFillPrompt,
        onSendPrompt = onSendPrompt,
      )
    }

    for (record in turn.questionRecords) if (!record.waited) key(record.messageId) { QuestionRecordView(record, isZh) }

    // 8. Metadata-only Assistant Attachments
    AttachmentLabels(turn.assistantAttachments, isZh)

    // 9. Turn Changed-Files Summary Card
    if (turn.changedFilePaths.isNotEmpty()) {
      Row(
        modifier = Modifier
          .clip(RoundedCornerShape(10.dp))
          .background(colors.contentChipWash)
          .border(1.dp, colors.line, RoundedCornerShape(10.dp))
          .clickable(onClick = onOpenTurnChanges)
          .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = if (isZh) "本轮涉及 ${turn.changedFilePaths.size} 个文件改动" else "${turn.changedFilePaths.size} files touched",
          style = MaterialTheme.typography.labelMedium,
          color = colors.contentPathInk,
        )
        Text(if (isZh) "审阅 →" else "Review →", style = MaterialTheme.typography.labelSmall, color = colors.accentInk)
      }
    }

    if (turn.outcome == "failed") {
      Text(if (isZh) "执行失败" else "Failed", style = MaterialTheme.typography.labelMedium, color = colors.red)
    } else if (turn.outcome == "stopped") {
      Text(if (isZh) "已停止" else "Stopped", style = MaterialTheme.typography.labelMedium, color = colors.muted)
    }

    // 10. Turn Action Bar (revealed on tapping author header)
    if (showActions && turn.assistantText.isNotBlank()) {
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(
          onClick = {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("reply", turn.assistantText))
            showActions = false
          },
          modifier = Modifier.heightIn(min = 36.dp),
        ) {
          Text(if (isZh) "复制回复" else "Copy", style = MaterialTheme.typography.labelMedium, color = colors.ink2)
        }
        if (onForkTurn != null) TextButton(
          onClick = {
            showActions = false
            onForkTurn()
          },
          modifier = Modifier.heightIn(min = 36.dp),
        ) {
          Text(if (isZh) "从这里分叉" else "Fork from here", style = MaterialTheme.typography.labelMedium, color = colors.accentInk)
        }
      }
    }
  }
}

/** One line for an agent's questions, which opens to what was asked and answered. */
@Composable
private fun QuestionRecordView(record: QuestionRecord, isZh: Boolean) {
  val colors = LocalLatchColors.current
  val count = record.rows.count { it.answer != null }
  val summary = when (record.state) {
    QuestionRecord.State.SKIPPED -> if (isZh) "已跳过提问" else "Questions skipped"
    QuestionRecord.State.ANSWERED -> if (isZh) { if (count == 0) "已回答提问" else "已回答 $count 题" } else if (count == 1) "1 answer" else if (count == 0) "Answered" else "$count answers"
    QuestionRecord.State.OPEN -> if (isZh) "查看 ${record.rows.size} 个问题" else if (record.rows.size == 1) "Show question" else "Show ${record.rows.size} questions"
  }
  if (record.rows.isEmpty()) {
    Text(summary, Modifier.padding(vertical = 8.dp), style = MaterialTheme.typography.labelLarge, color = colors.muted)
    return
  }
  var expanded by rememberSaveable { mutableStateOf(false) }
  TextButton(onClick = { expanded = !expanded }, contentPadding = PaddingValues(vertical = 8.dp)) {
    Text(summary, color = colors.muted)
    Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown, tint = colors.muted,
      contentDescription = if (expanded) { if (isZh) "收起" else "Collapse" } else if (isZh) "展开" else "Expand")
  }
  if (expanded) for (row in record.rows) Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
    Text(row.title, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
    val answer = row.answer
    when {
      answer != null -> Text(answer, style = MaterialTheme.typography.bodySmall, color = colors.ink2)
      record.state != QuestionRecord.State.OPEN -> Text(if (isZh) "已跳过" else "Skipped", style = MaterialTheme.typography.bodySmall, color = colors.muted)
      else -> for (option in row.options) Text("• $option", style = MaterialTheme.typography.bodySmall, color = colors.muted)
    }
  }
}

/** Metadata-only attachment chips (`native/android/AGENTS.md`: displays format, name, and size only; never auto-fetches bytes). */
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
          attachment.name,
          style = MaterialTheme.typography.bodySmall,
          color = colors.ink,
          maxLines = 1,
          overflow = TextOverflow.MiddleEllipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        Text(attachment.size, style = MaterialTheme.typography.labelSmall, color = colors.muted)
      }
    }
  }
}

@Composable
private fun ToolWorkSegmentCard(
  steps: List<ProjectedToolCall>,
  isZh: Boolean,
  onOpenFile: (String) -> Unit,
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
        text = if (expanded) (if (isZh) "收起 ▴" else "Hide ▴") else (if (isZh) "展开 ▾" else "Show ▾"),
        style = MaterialTheme.typography.labelMedium,
        color = colors.muted,
      )
    }
    if (expanded) {
      steps.forEach { st ->
        Spacer(Modifier.height(8.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
          val cmdAnnotated = remember(st.displayCommand, colors.isDark) {
            buildSyntaxAnnotatedString(st.displayCommand, st.commandSpans, colors)
          }
          Text(
            text = cmdAnnotated,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            modifier = Modifier.weight(1f),
          )
          st.filePath?.let { fp ->
            Text(
              text = fp.substringAfterLast('/'),
              style = MaterialTheme.typography.labelSmall,
              color = colors.contentPathInk,
              modifier = Modifier
                .padding(start = 6.dp)
                .clip(RoundedCornerShape(4.dp))
                .background(colors.contentChipWash)
                .clickable { onOpenFile(fp) }
                .padding(horizontal = 5.dp, vertical = 2.dp),
            )
          }
          st.shellWrapper?.let { sh ->
            Text(
              text = sh,
              style = MaterialTheme.typography.labelSmall,
              color = colors.faint,
              modifier = Modifier.padding(start = 6.dp),
            )
          }
        }
        if (st.ansiOutput.isNotEmpty()) {
          Spacer(Modifier.height(4.dp))
          val ansiAnnotated = remember(st.id, st.outputPreview.length, colors.isDark) {
            buildAnsiAnnotatedString(st.ansiOutput, colors)
          }
          Text(
            text = ansiAnnotated,
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            lineHeight = 16.sp,
            maxLines = 8,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
    }
  }
}

/**
 * Leaf-only streaming observer: collects `liveStreamFlow` INSIDE this leaf composable so `ConversationScreen`,
 * `LazyColumn`, `SettledTurnRow`s, and `PromptComposer` do **0** recompositions across 80+ streaming chunks!
 */
@Composable
private fun LiveStreamingTailObserver(
  liveStreamFlow: StateFlow<LiveStreamSnapshot>,
  isUserScrolling: Boolean,
  isFollowingBottom: Boolean,
  isZh: Boolean,
  onKeepPinnedToBottom: () -> Unit,
  onLiveComposed: ((parseMs: Double) -> Unit)?,
) {
  val live by liveStreamFlow.collectAsState()
  if (!live.isRunning && live.text.isEmpty() && live.reasoning.isEmpty()) return

  LiveStreamingReplyCard(
    liveMessageId = live.messageId,
    liveText = live.text,
    liveReasoning = live.reasoning,
    isRunning = live.isRunning,
    isUserScrolling = isUserScrolling,
    isFollowingBottom = isFollowingBottom,
    isZh = isZh,
    onKeepPinnedToBottom = onKeepPinnedToBottom,
    onLiveComposed = onLiveComposed,
  )
}

@Composable
private fun LiveStreamingReplyCard(
  liveMessageId: String?,
  liveText: String,
  liveReasoning: String,
  isRunning: Boolean,
  isUserScrolling: Boolean,
  isFollowingBottom: Boolean,
  isZh: Boolean,
  onKeepPinnedToBottom: () -> Unit,
  onLiveComposed: ((parseMs: Double) -> Unit)?,
) {
  val colors = LocalLatchColors.current
  val reducedMotion = LocalReducedMotion.current
  val pacer = remember(liveMessageId) { PacedTextReveal(targetWindowMs = 140L) }
  val streamParser = remember(liveMessageId) { StreamingMarkdownSession(liveMessageId ?: "live") }
  var shownText by remember(liveMessageId) { mutableStateOf(liveText) }

  LaunchedEffect(liveText, reducedMotion, isUserScrolling) {
    // When user is actively flinging or Reduce Motion is enabled, commit immediately without 30 Hz pacer churn!
    pacer.updateTarget(liveText, immediate = reducedMotion || isUserScrolling)
    val firstSnap = pacer.shownText()
    if (firstSnap != shownText) {
      shownText = firstSnap
      if (isFollowingBottom) onKeepPinnedToBottom()
    }
    while (!isUserScrolling && pacer.displayedLength < pacer.targetText.length) {
      delay(33L)
      pacer.step(33L)
      val nextSnap = pacer.shownText()
      if (nextSnap != shownText) {
        shownText = nextSnap
        if (isFollowingBottom) onKeepPinnedToBottom()
      }
    }
  }

  val (blocks, parseMs) = remember(shownText) {
    val t0 = System.nanoTime()
    val parsed = streamParser.parseIncremental(shownText)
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
      val reasonScroll = rememberScrollState()
      LaunchedEffect(liveReasoning.length) {
        if (!reasonScroll.isScrollInProgress) {
          reasonScroll.scrollTo(reasonScroll.maxValue)
        }
      }
      Box(
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(max = 180.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .verticalScroll(reasonScroll)
          .padding(10.dp),
      ) {
        Text(
          text = "${if (isZh) "思考中：" else "Thinking: "}$liveReasoning",
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
        )
      }
      Spacer(Modifier.height(8.dp))
    }

    if (blocks.isNotEmpty()) {
      RichMarkdownBlocksView(blocks, isZh = isZh)
    } else if (isRunning) {
      Text(
        text = if (isZh) "Agent 正在执行…" else "Agent is working…",
        style = MaterialTheme.typography.bodyMedium,
        color = colors.muted,
      )
    }
  }
}

/**
 * Draws parsed blocks. Each is kept by its content, so a complete one is not drawn again while the reply grows. Code and
 * tables are kept by their place, as the reader opened and moved them.
 */
@Composable
fun RichMarkdownBlocksView(
  blocks: List<RichBlock>,
  confirmedFiles: Set<String> = emptySet(),
  isZh: Boolean,
  onOpenFile: ((String) -> Unit)? = null,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
) {
  Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    for ((index, block) in blocks.withIndex()) {
      val place = when (block) {
        is RichBlock.CodeFence -> "code:$index"
        is RichBlock.Table -> "table:$index"
        else -> block.stableKey
      }
      key(place) {
        RichSingleBlockView(
          block = block,
          confirmedFiles = confirmedFiles,
          isZh = isZh,
          onOpenFile = onOpenFile,
          onFillPrompt = onFillPrompt,
          onSendPrompt = onSendPrompt,
        )
      }
    }
  }
}

@Composable
private fun RichSingleBlockView(
  block: RichBlock,
  confirmedFiles: Set<String>,
  isZh: Boolean,
  onOpenFile: ((String) -> Unit)?,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current

  when (block) {
    is RichBlock.Heading -> {
      val style = when (block.level) {
        1 -> MaterialTheme.typography.headlineSmall
        2 -> MaterialTheme.typography.titleMedium
        else -> MaterialTheme.typography.titleSmall
      }
      val annotated = remember(block.stableKey, colors.isDark) {
        buildInlineRunsAnnotated(block.runs, colors, confirmedFiles)
      }
      Text(annotated, style = style, color = colors.ink)
    }
    is RichBlock.Paragraph -> {
      val clickableFiles = remember(block.stableKey) {
        block.runs.mapNotNull { (it as? InlineRun.Code)?.fileCandidate }.distinct()
      }
      val matchedFiles = remember(clickableFiles, confirmedFiles) {
        if (clickableFiles.isEmpty() || confirmedFiles.isEmpty()) emptyList()
        else clickableFiles.filter { it in confirmedFiles }
      }
      val annotated = remember(block.stableKey, colors.isDark, matchedFiles) {
        buildInlineRunsAnnotated(block.runs, colors, if (matchedFiles.isEmpty()) emptySet() else confirmedFiles)
      }
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(annotated, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
        if (matchedFiles.isNotEmpty()) {
          Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
            matchedFiles.forEach { fp ->
              Text(
                text = "📄 ${fp.substringAfterLast('/')}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.contentPathInk,
                modifier = Modifier
                  .clip(RoundedCornerShape(6.dp))
                  .background(colors.contentChipWash)
                  .border(0.5.dp, colors.lineStrong, RoundedCornerShape(6.dp))
                  .clickable { onOpenFile?.invoke(fp) }
                  .padding(horizontal = 8.dp, vertical = 3.dp),
              )
            }
          }
        }
      }
    }
    is RichBlock.Quote -> {
      val annotated = remember(block.stableKey, colors.isDark) {
        buildInlineRunsAnnotated(block.runs, colors, confirmedFiles)
      }
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .padding(10.dp),
      ) {
        Box(modifier = Modifier.width(3.dp).height(22.dp).background(colors.lineStrong))
        Spacer(Modifier.width(10.dp))
        Text(annotated, style = MaterialTheme.typography.bodyMedium, color = colors.ink2)
      }
    }
    is RichBlock.BulletList -> {
      Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        block.items.forEachIndexed { idx, li ->
          val itemFiles = remember(block.stableKey, idx) {
            li.runs.mapNotNull { (it as? InlineRun.Code)?.fileCandidate }
          }
          val itemConfirmed = remember(itemFiles, confirmedFiles) {
            if (itemFiles.isEmpty() || confirmedFiles.isEmpty()) emptySet()
            else itemFiles.filterTo(HashSet()) { it in confirmedFiles }
          }
          val annotated = remember(block.stableKey, idx, colors.isDark, itemConfirmed) {
            buildInlineRunsAnnotated(li.runs, colors, itemConfirmed)
          }
          Row(modifier = Modifier.padding(start = (li.indent * 14).dp)) {
            val bullet = when (li.checked) {
              true -> "☑ "
              false -> "☐ "
              null -> "• "
            }
            Text(bullet, color = colors.muted, style = MaterialTheme.typography.bodyLarge)
            Text(annotated, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
          }
        }
      }
    }
    is RichBlock.OrderedList -> {
      Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        block.items.forEachIndexed { idx, li ->
          val itemFiles = remember(block.stableKey, idx) {
            li.runs.mapNotNull { (it as? InlineRun.Code)?.fileCandidate }
          }
          val itemConfirmed = remember(itemFiles, confirmedFiles) {
            if (itemFiles.isEmpty() || confirmedFiles.isEmpty()) emptySet()
            else itemFiles.filterTo(HashSet()) { it in confirmedFiles }
          }
          val annotated = remember(block.stableKey, idx, colors.isDark, itemConfirmed) {
            buildInlineRunsAnnotated(li.runs, colors, itemConfirmed)
          }
          Row(modifier = Modifier.padding(start = (li.indent * 14).dp)) {
            Text("${block.start + idx}. ", color = colors.muted, style = MaterialTheme.typography.bodyLarge)
            Text(annotated, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
          }
        }
      }
    }
    is RichBlock.CodeFence -> {
      // A block that grows keeps its first line. Other code in its place starts closed.
      var expanded by rememberSaveable(block.code.substringBefore('\n')) { mutableStateOf(false) }
      var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
      val scroll = remember { NestedScrollDispatcher() }
      val collapsible = block.lineCount > 18
      val shownCode = if (collapsible && !expanded) block.previewCode else block.code
      val annotatedCode = remember(block.stableKey, expanded, colors.isDark) {
        val spans = if (collapsible && !expanded) {
          block.previewSpans
        } else {
          block.fullSpans ?: SyntaxHighlighter.tokenize(block.code, block.language, cacheable = block.closed)
        }
        buildSyntaxAnnotatedString(shownCode, spans, colors)
      }

      Column(
        modifier = Modifier
          .nestedScroll(remember { object : NestedScrollConnection {} }, scroll)
          .fillMaxWidth()
          .clip(RoundedCornerShape(10.dp))
          .background(colors.sunken)
          .border(1.dp, colors.line, RoundedCornerShape(10.dp)),
      ) {
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .background(colors.raised)
            .padding(horizontal = 12.dp, vertical = 6.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(
            text = "${block.language.ifBlank { "code" }} · ${block.lineCount} ${if (isZh) "行" else "lines"}",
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
          text = annotatedCode,
          fontFamily = FontFamily.Monospace,
          fontSize = 12.5.sp,
          lineHeight = 19.sp,
          onTextLayout = { layout = it },
          modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(12.dp),
        )
        if (collapsible) {
          HorizontalDivider(color = colors.line)
          TextButton(
            onClick = {
              // The list first moves back by what closing takes away above this button, so it stays under the finger.
              layout?.takeIf { expanded && it.lineCount > 18 }?.let {
                scroll.dispatchPostScroll(Offset.Zero, Offset(0f, it.size.height - it.getLineTop(18)), NestedScrollSource.SideEffect)
              }
              expanded = !expanded
            },
            modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp),
          ) {
            Text(
              text = if (expanded) (if (isZh) "收起代码" else "Collapse") else (if (isZh) "展开全部 ${block.lineCount} 行" else "Expand all ${block.lineCount} lines"),
              color = colors.accentInk,
            )
          }
        }
      }
    }
    is RichBlock.MermaidDiagram -> {
      LayeredMermaidDiagramCard(block = block, isZh = isZh)
    }
    is RichBlock.GenerativeUi -> {
      GenerativeUiFenceCard(
        block = block,
        isZh = isZh,
        onFillPrompt = onFillPrompt,
        onSendPrompt = onSendPrompt,
        onOpenFile = onOpenFile,
      )
    }
    is RichBlock.Table -> {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .clip(RoundedCornerShape(8.dp))
          .border(1.dp, colors.line, RoundedCornerShape(8.dp)),
      ) {
        Row(modifier = Modifier.background(colors.sunken).padding(horizontal = 10.dp, vertical = 8.dp)) {
          block.headers.forEachIndexed { hIdx, hRuns ->
            val hAnn = remember(hRuns, colors.isDark) {
              buildInlineRunsAnnotated(hRuns, colors, confirmedFiles)
            }
            Text(hAnn, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall, color = colors.ink, modifier = Modifier.width(132.dp).padding(end = 8.dp))
          }
        }
        block.rows.forEachIndexed { rIdx, r ->
          HorizontalDivider(color = colors.line)
          Row(modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp)) {
            r.forEachIndexed { cIdx, cellRuns ->
              val cAnn = remember(cellRuns, colors.isDark) {
                buildInlineRunsAnnotated(cellRuns, colors, confirmedFiles)
              }
              Text(cAnn, style = MaterialTheme.typography.bodySmall, color = colors.ink2, modifier = Modifier.width(132.dp).padding(end = 8.dp))
            }
          }
        }
      }
    }
  }
}

/**
 * Multi-rank layered DAG Mermaid diagram renderer (`flowchart TD` / `flowchart LR` / `sequenceDiagram` / `stateDiagram`)
 * with horizontal & vertical rank support, edge labels, and source toggle.
 */
@Composable
private fun LayeredMermaidDiagramCard(
  block: RichBlock.MermaidDiagram,
  isZh: Boolean,
) {
  val colors = LocalLatchColors.current
  var showSource by rememberSaveable(block.stableKey) { mutableStateOf(false) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp))
      .padding(12.dp),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = "Mermaid · ${block.kind.replaceFirstChar { it.uppercase() }}",
        style = MaterialTheme.typography.labelMedium,
        color = colors.muted,
        modifier = Modifier.weight(1f),
      )
      Text(
        text = if (showSource) (if (isZh) "图形" else "Diagram") else (if (isZh) "源码" else "Source"),
        style = MaterialTheme.typography.labelMedium,
        color = colors.accentInk,
        modifier = Modifier.clickable { showSource = !showSource },
      )
    }
    Spacer(Modifier.height(10.dp))
    if (showSource) {
      Text(block.source, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = colors.ink2)
    } else if (block.horizontal) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        block.ranks.forEachIndexed { rIdx, layer ->
          Column(
            verticalArrangement = Arrangement.spacedBy(8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
          ) {
            layer.forEach { node ->
              MermaidNodeBox(node.label, colors)
            }
          }
          if (rIdx < block.ranks.lastIndex) {
            val arrowColor = colors.ink2
            Canvas(modifier = Modifier.width(34.dp).height(24.dp)) {
              val cy = size.height / 2f
              drawLine(arrowColor, Offset(4f, cy), Offset(size.width - 5f, cy), strokeWidth = 2.4f, cap = StrokeCap.Round)
              drawLine(arrowColor, Offset(size.width - 11f, cy - 6f), Offset(size.width - 4f, cy), strokeWidth = 2.4f, cap = StrokeCap.Round)
              drawLine(arrowColor, Offset(size.width - 11f, cy + 6f), Offset(size.width - 4f, cy), strokeWidth = 2.4f, cap = StrokeCap.Round)
            }
          }
        }
      }
    } else {
      Column(
        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        block.ranks.forEachIndexed { rIdx, layer ->
          Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
          ) {
            layer.forEach { node ->
              MermaidNodeBox(node.label, colors)
            }
          }
          if (rIdx < block.ranks.lastIndex) {
            val arrowColor = colors.ink2
            Canvas(modifier = Modifier.width(24.dp).height(24.dp)) {
              val cx = size.width / 2f
              drawLine(arrowColor, Offset(cx, 2f), Offset(cx, size.height - 4f), strokeWidth = 2.4f, cap = StrokeCap.Round)
              drawLine(arrowColor, Offset(cx - 6f, size.height - 10f), Offset(cx, size.height - 3f), strokeWidth = 2.4f, cap = StrokeCap.Round)
              drawLine(arrowColor, Offset(cx + 6f, size.height - 10f), Offset(cx, size.height - 3f), strokeWidth = 2.4f, cap = StrokeCap.Round)
            }
          }
        }
      }
    }
  }
}

@Composable
private fun MermaidNodeBox(label: String, colors: LatchColors) {
  Box(
    modifier = Modifier
      .widthIn(min = 96.dp, max = 210.dp)
      .clip(RoundedCornerShape(8.dp))
      .background(colors.card)
      .border(1.dp, colors.lineStrong, RoundedCornerShape(8.dp))
      .padding(horizontal = 12.dp, vertical = 8.dp),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = label,
      style = MaterialTheme.typography.labelLarge,
      color = colors.ink,
      maxLines = 2,
      overflow = TextOverflow.Ellipsis,
    )
  }
}

private fun buildInlineRunsAnnotated(
  runs: List<InlineRun>,
  colors: LatchColors,
  confirmedFiles: Set<String>,
): AnnotatedString = buildAnnotatedString {
  for (run in runs) {
    when (run) {
      is InlineRun.Plain -> append(run.text)
      is InlineRun.Bold -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = colors.ink)) {
        append(run.text)
      }
      is InlineRun.Italic -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
        append(run.text)
      }
      is InlineRun.Code -> {
        val isKnownFile = run.fileCandidate != null && run.fileCandidate in confirmedFiles
        withStyle(
          SpanStyle(
            fontFamily = FontFamily.Monospace,
            fontSize = 13.5.sp,
            background = if (isKnownFile) colors.contentChipWash else colors.codeTint,
            color = if (isKnownFile) colors.contentPathInk else colors.ink,
          ),
        ) {
          append(" ${run.text} ")
        }
      }
      is InlineRun.Link -> withStyle(SpanStyle(color = colors.accentInk, textDecoration = TextDecoration.Underline)) {
        append(run.label)
      }
    }
  }
}

private fun buildSyntaxAnnotatedString(
  code: String,
  spans: List<SyntaxSpan>,
  colors: LatchColors,
): AnnotatedString = buildAnnotatedString {
  withStyle(SpanStyle(color = colors.syntaxColor(codes.latch.core.SyntaxRole.PLAIN))) {
    append(code)
  }
  val len = code.length
  for (sp in spans) {
    val s = sp.start.coerceIn(0, len)
    val e = sp.end.coerceIn(s, len)
    if (s < e) {
      addStyle(
        SpanStyle(
          color = colors.syntaxColor(sp.role),
          fontWeight = if (sp.bold) FontWeight.SemiBold else FontWeight.Normal,
          background = when (sp.role) {
            codes.latch.core.SyntaxRole.DIFF_ADD -> colors.diffAddBg
            codes.latch.core.SyntaxRole.DIFF_REMOVE -> colors.diffRemoveBg
            else -> Color.Unspecified
          },
        ),
        start = s,
        end = e,
      )
    }
  }
}

private fun buildAnsiAnnotatedString(
  segments: List<AnsiSegment>,
  colors: LatchColors,
): AnnotatedString = buildAnnotatedString {
  for (seg in segments) {
    val base = seg.color?.let { colors.ansiColor(it) } ?: colors.ink2
    val fg = if (seg.dim) base.copy(alpha = 0.65f) else base
    withStyle(
      SpanStyle(
        color = fg,
        fontWeight = if (seg.bold) FontWeight.SemiBold else FontWeight.Normal,
      ),
    ) {
      append(seg.text)
    }
  }
}

@Composable
private fun ConversationHeader(
  state: LatchUiState,
  showBackButton: Boolean,
  backLabelOverride: String?,
  onBack: () -> Unit,
  onFind: () -> Unit,
  followButton: (@Composable () -> Unit)?,
  onOpenFiles: () -> Unit,
  onOpenChanges: () -> Unit,
  onRetryPendingWrite: () -> Unit,
  onAbandonPendingWrite: () -> Unit,
) {
  val isZh = state.isZh
  val colors = LocalLatchColors.current
  val session = state.selectedSession
  // Top bar with capped title width so action buttons are never squeezed
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .background(colors.raised)
      .padding(horizontal = 8.dp, vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (showBackButton || backLabelOverride != null) {
      TextButton(
        onClick = onBack,
        modifier = Modifier
          .heightIn(min = 44.dp)
          .testTag("conv_back_btn")
          .semantics { contentDescription = backLabelOverride ?: "返回列表" },
      ) {
        Text(backLabelOverride ?: (if (isZh) "← 返回" else "← Back"), color = colors.ink, maxLines = 1)
      }
    }
    if (state.chatOwner != null && followButton != null) {
      Row(Modifier.weight(1f)) { followButton() }
    } else if (state.chatOwner != null) {
      val label = if (isZh) "主聊天" else "Main chat"
      Text(
        text = session?.projectName?.takeIf { it.isNotBlank() }?.let { "$label · $it" } ?: label,
        style = MaterialTheme.typography.labelLarge,
        color = colors.ink2,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f).padding(horizontal = 6.dp),
      )
    } else Column(modifier = Modifier.weight(1f).padding(horizontal = 6.dp)) {
      Text(
        text = session?.title ?: (if (isZh) "会话详情" else "Conversation"),
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.SemiBold,
        color = colors.ink,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        EngineTile(harnessId = session?.harnessId, size = 13.dp)
        Text(
          text = "${engineDisplayName(session?.harnessId)} · ${session?.projectName ?: "workspace"}",
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
    TextButton(
      onClick = onFind,
      modifier = Modifier.heightIn(min = 44.dp).testTag("conv_find_btn"),
    ) {
      Text(if (isZh) "目录" else "Find", color = colors.ink2)
    }
    TextButton(
      onClick = onOpenFiles,
      modifier = Modifier.heightIn(min = 44.dp).testTag("conv_files_btn"),
    ) {
      Text(if (isZh) "文件" else "Files", color = colors.ink2)
    }
    TextButton(
      onClick = onOpenChanges,
      modifier = Modifier.heightIn(min = 44.dp).testTag("conv_changes_btn"),
    ) {
      Text(if (isZh) "改动" else "Diff", color = colors.accentInk)
    }
  }

  HorizontalDivider(color = colors.line)

  // Unknown-result write retry/abandon bar (retains original `requestId`!)
  if (state.pendingWrite?.fromAgent == true) AgentPendingWrite(state, onRetryPendingWrite, onAbandonPendingWrite)
  else state.pendingWrite?.let { pw ->
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .background(colors.amberSoft)
        .padding(horizontal = 14.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(pw.description, style = MaterialTheme.typography.bodySmall, color = colors.amber, modifier = Modifier.weight(1f))
      TextButton(onClick = onAbandonPendingWrite, enabled = !state.sendingPrompt && state.sendingAnswerId == null, modifier = Modifier.heightIn(min = 40.dp)) {
        Text(if (isZh) "放弃" else "Abandon", color = colors.muted)
      }
      Button(
        onClick = onRetryPendingWrite,
        enabled = !state.sendingPrompt && state.sendingAnswerId == null,
        colors = ButtonDefaults.buttonColors(containerColor = colors.ink, contentColor = colors.canvas),
        modifier = Modifier.heightIn(min = 40.dp),
      ) {
        Text(if (isZh) "重试原请求" else "Retry")
      }
    }
  }
}

@Composable
private fun ReturnToLatest(modifier: Modifier, isZh: Boolean, onClick: () -> Unit) {
  val colors = LocalLatchColors.current
  val shape = RoundedCornerShape(999.dp)
  Surface(
    shape = shape,
    color = colors.raised,
    shadowElevation = 3.dp,
    modifier = modifier
      .padding(bottom = 10.dp)
      .border(1.dp, colors.lineStrong, shape)
      .clickable(onClick = onClick),
  ) {
    Text(
      text = if (isZh) "↓ 回到最新" else "↓ Latest",
      style = MaterialTheme.typography.labelMedium,
      color = colors.ink,
      modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
    )
  }
}

// --- Security Drawers (Approvals, Dispatch Review & Questions) ---

@Composable
private fun ConversationDecisions(
  state: LatchUiState,
  sessionId: String,
  answerEnabled: Boolean,
  onDecideApproval: (approvalId: String, decision: String, optionId: String?, note: String?) -> Unit,
  onAnswerQuestion: (question: QuestionCardItem, selections: Map<String, List<String>>, notes: Map<String, String>, decline: Boolean) -> Unit,
  onSubmitDispatchReview: (
    questionId: String,
    confirmed: Boolean,
    selectedConsultations: Set<String>,
    selectedTasks: Set<String>,
    harnessOverrides: Map<String, String>,
    worktreeOverrides: Map<String, Boolean>,
  ) -> Unit,
) {
  val isZh = state.isZh
  val decisions = state.activeApprovals.size + state.activeQuestions.size
  val asyncDraft = rememberAsyncQuestionDraft(state, sessionId, state.activeQuestions)
  if (decisions > 0) BoxWithConstraints(Modifier.fillMaxWidth()) {
    // Leave room for the composer even when a non-blocking question arrives with the keyboard open.
    // A single form scrolls between its heading and actions. Multiple cards must all remain reachable.
    val available = (maxHeight - 80.dp).coerceAtLeast(196.dp)
    val only = state.activeQuestions.singleOrNull()
    val singleForm = decisions == 1 && only?.isDispatchReview == false &&
      maxHeight >= (if (only.asyncReply == null) 196.dp else 340.dp)
    val stack = rememberScrollState()
    Column(Modifier.heightIn(max = available).then(if (singleForm) Modifier else Modifier.verticalScroll(stack))) {
      state.activeApprovals.forEach { approval ->
        ApprovalSecurityDrawer(
          approval = approval,
          isZh = isZh,
          onDecide = { decision, optId, note -> onDecideApproval(approval.id, decision, optId, note) },
        )
      }

      state.activeQuestions.forEach { question ->
        if (question.isDispatchReview) {
          AgentDispatchSecurityDrawer(
            question = question,
            availableHarnesses = state.availableHarnesses,
            isZh = isZh,
            onSubmit = { confirmed, cIds, tIds, hMap, wMap ->
              onSubmitDispatchReview(question.id, confirmed, cIds, tIds, hMap, wMap)
            },
          )
        } else {
          key(state.activeHostId, sessionId, state.contentWindowExpiresAtMs, question.id) {
            QuestionSecurityDrawer(
              question = question, isZh = isZh,
              enabled = answerEnabled,
              asyncDraft = asyncDraft,
              onSubmit = { sel, notes, decline -> onAnswerQuestion(question, sel, notes, decline) },
            )
          }
        }
      }
    }
  }
}

@Composable
internal fun ApprovalSecurityDrawer(
  approval: ApprovalCardItem,
  isZh: Boolean,
  allow: Boolean = true,
  canNote: Boolean = true,
  ready: Boolean = true,
  onDecide: (decision: String, optionId: String?, note: String?) -> Unit,
) {
  val sec = LocalLatchColors.current.lockedForSecuritySurface()
  val once = approval.options.firstOrNull { it.kind == "allow_once" }
  val isHighRisk = approval.riskLevel == "R2"
  var noteText by rememberSaveable(approval.id) { mutableStateOf("") }
  var showRejectNote by rememberSaveable(approval.id) { mutableStateOf(false) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 6.dp)
      .clip(RoundedCornerShape(18.dp))
      .background(if (isHighRisk) sec.redSoft else sec.amberSoft)
      .border(1.5.dp, if (isHighRisk) sec.red else sec.amber, RoundedCornerShape(18.dp))
      .padding(14.dp)
      .testTag("approval_drawer_${approval.id}"),
  ) {
    Text(
      text = if (isHighRisk) (if (isZh) "高风险审批 (${approval.riskLevel})" else "Elevated Risk (${approval.riskLevel})")
      else (if (isZh) "等你审批 (${approval.riskLevel})" else "Approval Needed (${approval.riskLevel})"),
      style = MaterialTheme.typography.labelLarge,
      color = if (isHighRisk) sec.red else sec.amber,
    )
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
          .clip(RoundedCornerShape(8.dp))
          .background(sec.canvas)
          .border(1.dp, sec.lineStrong, RoundedCornerShape(8.dp))
          .padding(8.dp),
      ) {
        Text(cmd, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = sec.ink)
      }
    }
    if (showRejectNote && canNote) {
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
          onDecide("reject", null, if (showRejectNote && canNote) noteText.ifBlank { null } else null)
        },
        enabled = ready && (!showRejectNote || noteText.length <= 500),
        modifier = Modifier
          .weight(1f)
          .heightIn(min = 44.dp)
          .testTag("approval_reject_btn"),
      ) {
        Text(if (isZh) "拒绝" else "Reject", color = sec.ink)
      }
      if (canNote) TextButton(
        onClick = { showRejectNote = !showRejectNote },
        modifier = Modifier.heightIn(min = 44.dp),
      ) {
        Text(if (isZh) "说明" else "Note", color = sec.muted)
      }
      Button(
        onClick = { onDecide("approve", once?.id, null) },
        enabled = ready && allow && (approval.options.isEmpty() || once != null),
        colors = ButtonDefaults.buttonColors(
          containerColor = if (isHighRisk) sec.redSolid else sec.ink,
          contentColor = if (isHighRisk) Color.White else sec.canvas,
        ),
        modifier = Modifier
          .weight(1f)
          .heightIn(min = 44.dp)
          .testTag("approval_approve_btn"),
      ) {
        Text(once?.label ?: if (isZh) "批准执行" else "Approve")
      }
    }
  }
}

/**
 * Code Dispatch Review Drawer (`AgentDispatchDrawer.swift` parity) for `question["dispatch"]`:
 * lets the user select/deselect consultations & code tasks, override per-task Harness & Git Worktree, or cancel.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentDispatchSecurityDrawer(
  question: QuestionCardItem,
  availableHarnesses: List<String>,
  isZh: Boolean,
  onSubmit: (
    confirmed: Boolean,
    selectedConsultations: Set<String>,
    selectedTasks: Set<String>,
    harnessOverrides: Map<String, String>,
    worktreeOverrides: Map<String, Boolean>,
  ) -> Unit,
) {
  val sec = LocalLatchColors.current.lockedForSecuritySurface()
  var sheetOpen by rememberSaveable(question.id) { mutableStateOf(false) }

  Row(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 6.dp)
      .clip(RoundedCornerShape(16.dp))
      .background(sec.amberSoft)
      .border(1.5.dp, sec.amber, RoundedCornerShape(16.dp))
      .clickable { sheetOpen = true }
      .padding(14.dp)
      .testTag("dispatch_review_drawer_${question.id}"),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(if (isZh) "核对分工" else "Review Dispatch", style = MaterialTheme.typography.titleSmall, color = sec.amber)
      Text(
        text = if (isZh) "咨询 ${question.dispatchConsultations.size} 位 · 代码任务 ${question.dispatchTasks.size} 项"
        else "${question.dispatchConsultations.size} consultations · ${question.dispatchTasks.size} code tasks",
        style = MaterialTheme.typography.bodySmall,
        color = sec.ink2,
      )
    }
    Button(
      onClick = { sheetOpen = true },
      colors = ButtonDefaults.buttonColors(containerColor = sec.ink, contentColor = sec.canvas),
      modifier = Modifier.heightIn(min = 40.dp),
    ) {
      Text(if (isZh) "核对" else "Inspect")
    }
  }

  if (sheetOpen) {
    var selectedConsults by remember(question.id) { mutableStateOf(question.dispatchConsultations.map { it.id }.toSet()) }
    var selectedTasks by remember(question.id) { mutableStateOf(question.dispatchTasks.map { it.id }.toSet()) }
    val harnessOverrides = remember(question.id) {
      mutableStateMapOf<String, String>().apply {
        question.dispatchTasks.forEach { put(it.id, it.harnessId) }
      }
    }
    val worktreeOverrides = remember(question.id) {
      mutableStateMapOf<String, Boolean>().apply {
        question.dispatchTasks.forEach { put(it.id, it.worktree) }
      }
    }

    ModalBottomSheet(onDismissRequest = { sheetOpen = false }, containerColor = sec.raised, shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
      Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) {
        Text(if (isZh) "核对 Agent 派发分工" else "Confirm Delegated Dispatch", style = MaterialTheme.typography.titleMedium, color = sec.ink)
        Spacer(Modifier.height(10.dp))
        LazyColumn(modifier = Modifier.heightIn(max = 380.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
          if (question.dispatchConsultations.isNotEmpty()) {
            item {
              Text(if (isZh) "咨询协作 Agent" else "Consultations", style = MaterialTheme.typography.labelLarge, color = sec.muted)
            }
            items(question.dispatchConsultations, key = { it.id }) { c ->
              val checked = c.id in selectedConsults
              Row(
                modifier = Modifier
                  .fillMaxWidth()
                  .clip(RoundedCornerShape(12.dp))
                  .background(sec.sunken)
                  .clickable { selectedConsults = if (checked) selectedConsults - c.id else selectedConsults + c.id }
                  .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Checkbox(checked = checked, onCheckedChange = null)
                Spacer(Modifier.width(8.dp))
                Column(modifier = Modifier.weight(1f)) {
                  Text(c.agentName, style = MaterialTheme.typography.titleSmall, color = sec.ink)
                  Text(c.question, style = MaterialTheme.typography.bodySmall, color = sec.ink2)
                  Text(
                    text = if (c.mode == "own-permissions") (if (isZh) "按自身权限接单" else "Uses own permissions")
                    else (if (isZh) "仅回复文字" else "Text reply only"),
                    style = MaterialTheme.typography.labelSmall,
                    color = if (c.mode == "own-permissions") sec.amber else sec.muted,
                  )
                }
              }
            }
          }

          if (question.dispatchTasks.isNotEmpty()) {
            item {
              Text(if (isZh) "代码任务会话" else "Code Sessions", style = MaterialTheme.typography.labelLarge, color = sec.muted)
            }
            items(question.dispatchTasks, key = { it.id }) { t ->
              val checked = t.id in selectedTasks
              val chosenH = harnessOverrides[t.id] ?: t.harnessId
              val chosenWt = worktreeOverrides[t.id] ?: t.worktree
              Column(
                modifier = Modifier
                  .fillMaxWidth()
                  .clip(RoundedCornerShape(12.dp))
                  .background(sec.sunken)
                  .border(1.dp, sec.line, RoundedCornerShape(12.dp))
                  .padding(12.dp),
              ) {
                Row(
                  modifier = Modifier.fillMaxWidth().clickable { selectedTasks = if (checked) selectedTasks - t.id else selectedTasks + t.id },
                  verticalAlignment = Alignment.CenterVertically,
                ) {
                  Checkbox(checked = checked, onCheckedChange = null)
                  Spacer(Modifier.width(8.dp))
                  Column(modifier = Modifier.weight(1f)) {
                    Text(t.project, style = MaterialTheme.typography.titleSmall, color = sec.ink)
                    Text(t.goal, style = MaterialTheme.typography.bodySmall, color = sec.ink2)
                    t.roleNotes?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = sec.muted) }
                    t.warning?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = sec.amber) }
                    if (t.after.isNotEmpty()) Text((if (isZh) "依赖 " else "After ") + t.after.joinToString(), color = sec.muted)
                    val result = (t.plan?.get("returnScope") as? kotlinx.serialization.json.JsonPrimitive)?.content
                    if (result != null) Text(when (result) {
                      "summary-and-evidence" -> if (isZh) "交回摘要和证据" else "Return summary and evidence"
                      "summary" -> if (isZh) "交回摘要" else "Return summary"
                      else -> if (isZh) "不自动交回" else "No automatic return"
                    }, style = MaterialTheme.typography.labelSmall, color = sec.muted)
                  }
                }
                if (checked) {
                  Spacer(Modifier.height(8.dp))
                  Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                  ) {
                    val choices = if (t.plan == null) availableHarnesses else if (t.harnessEditable) question.dispatchHarnesses else listOf(t.harnessId)
                    choices.forEach { h ->
                      val hSel = h == chosenH
                      Row(
                        modifier = Modifier
                          .clip(RoundedCornerShape(8.dp))
                          .background(if (hSel) sec.card else Color.Transparent)
                          .border(1.dp, if (hSel) sec.ink else sec.lineStrong, RoundedCornerShape(8.dp))
                          .clickable { harnessOverrides[t.id] = h }
                          .padding(horizontal = 8.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                      ) {
                        EngineTile(harnessId = h, size = 13.dp)
                        Text(engineDisplayName(h), style = MaterialTheme.typography.labelSmall, color = sec.ink)
                      }
                    }
                  }
                  Spacer(Modifier.height(6.dp))
                  Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (isZh) "独立 Git Worktree" else "Isolated Worktree", style = MaterialTheme.typography.bodySmall, color = sec.ink2, modifier = Modifier.weight(1f))
                    Switch(checked = chosenWt, enabled = t.plan == null || t.worktreeEditable, onCheckedChange = { worktreeOverrides[t.id] = it })
                  }
                }
              }
            }
          }
        }

        val totalSelected = selectedConsults.size + selectedTasks.size
        Spacer(Modifier.height(12.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
          OutlinedButton(
            onClick = {
              sheetOpen = false
              onSubmit(false, emptySet(), emptySet(), emptyMap(), emptyMap())
            },
            modifier = Modifier.weight(1f).heightIn(min = 46.dp),
          ) {
            Text(if (isZh) "取消本次" else "Cancel", color = sec.ink)
          }
          Button(
            onClick = {
              sheetOpen = false
              onSubmit(true, selectedConsults, selectedTasks, harnessOverrides.toMap(), worktreeOverrides.toMap())
            },
            enabled = totalSelected > 0 && question.dispatchTasks.none { task ->
              task.id in selectedTasks && task.after.any { it !in selectedTasks && it !in selectedConsults }
            },
            colors = ButtonDefaults.buttonColors(containerColor = sec.ink, contentColor = sec.canvas),
            modifier = Modifier.weight(1f).heightIn(min = 46.dp),
          ) {
            Text(if (isZh) "确认 $totalSelected 项" else "Confirm ($totalSelected)")
          }
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }
}

internal class QuestionDraft(question: QuestionCardItem) {
  private val id = question.id
  private val session = question.sessionId
  fun matches(card: QuestionCardItem) = card.id == id && card.sessionId == session

  val step = mutableStateOf(0)
  val collapsed = mutableStateOf(false)
  val selected = mutableStateMapOf<String, List<String>>().apply {
    for (q in question.prompts) if (q.initialOptionIds.isNotEmpty()) put(q.id, q.initialOptionIds)
  }
  // One answer is either a choice or words, unless the words are a note beside it.
  val other = mutableStateMapOf<String, String>().apply {
    for (q in question.prompts) if (q.mayCombine || q.initialOptionIds.isEmpty()) q.initialText?.let { put(q.id, it) }
  }
}

internal fun asyncQuestionDraft(questions: List<QuestionCardItem>, held: QuestionDraft? = null): QuestionDraft? {
  if (questions.isEmpty()) return null
  val active = questions.firstOrNull { it.asyncReply != null } ?: return held
  return if (held?.matches(active) == true) held else QuestionDraft(active)
}

// A tool form can temporarily replace the async drawer. Keep one draft only in this content window.
@Composable
internal fun rememberAsyncQuestionDraft(
  state: LatchUiState,
  sessionId: String?,
  questions: List<QuestionCardItem>,
): QuestionDraft? {
  val access = state.projectAccess ?: return null
  if (sessionId == null || questions.firstOrNull()?.sessionId != sessionId || state.activeHostId != access.hostId ||
    !access.writable || !state.contentWindowOpen || state.privacyCurtainVisible ||
    state.contentWindowExpiresAtMs <= System.currentTimeMillis()) return null
  var held by remember(access, sessionId, state.contentWindowExpiresAtMs) {
    mutableStateOf(asyncQuestionDraft(questions))
  }
  val draft = asyncQuestionDraft(questions, held)
  if (draft !== held) SideEffect { held = draft }
  return draft
}

@Composable
internal fun QuestionSecurityDrawer(
  question: QuestionCardItem,
  isZh: Boolean,
  enabled: Boolean,
  asyncDraft: QuestionDraft?,
  onSubmit: (selections: Map<String, List<String>>, notes: Map<String, String>, decline: Boolean) -> Unit,
) {
  val sec = LocalLatchColors.current.lockedForSecuritySurface()
  val async = question.asyncReply != null
  val retained = asyncDraft?.takeIf { async && it.matches(question) }
  val draft = retained ?: remember(question.id) { QuestionDraft(question) }
  val editable = enabled && !question.answering && (!async || retained != null)
  var step by draft.step
  var collapsed by draft.collapsed
  val current = question.prompts.getOrNull(step)
  val hasNext = async && step < question.prompts.lastIndex
  val selectedMap = draft.selected
  val otherMap = draft.other

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 6.dp)
      .clip(RoundedCornerShape(18.dp))
      .background(sec.card)
      .border(1.5.dp, sec.amber, RoundedCornerShape(18.dp))
      .padding(14.dp)
      .testTag("question_drawer_${question.id}"),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = if (isZh) "Agent 提问" else "Agent Question",
        style = MaterialTheme.typography.labelLarge,
        color = sec.amber,
        modifier = Modifier.weight(1f),
      )
      if (async) {
        if (!collapsed && step > 0) TextButton(onClick = { step-- }) {
          Text(if (isZh) "上一题" else "Back", color = sec.ink)
        }
        Text("${step + 1}/${question.prompts.size}", style = MaterialTheme.typography.labelMedium, color = sec.muted)
        TextButton(onClick = { collapsed = !collapsed }) {
          Text(if (collapsed) { if (isZh) "展开" else "Expand" } else if (isZh) "收起" else "Collapse", color = sec.ink)
        }
      }
    }
    if (collapsed) {
      Text(current?.label.orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis, color = sec.muted)
      return@Column
    }
    Spacer(Modifier.height(4.dp))
    val status = when {
      question.answering -> if (isZh) "正在确认回答是否送达。" else "Waiting for the answer to be confirmed."
      question.asyncReply == "new-turn" -> if (isZh) "本轮已结束，提交回答将开始新一轮。" else "Submitting starts a new turn."
      async -> if (isZh) "仍在执行，提交回答会追加到本轮。" else "Work continues. Your answer will join this turn."
      question.nonBlocking -> if (isZh) "不影响当前执行，Agent 可随时撤回提问" else "Work continues. The agent can withdraw this question."
      else -> null
    }
    if (status != null) Text(status, style = MaterialTheme.typography.bodySmall, color = sec.muted)
    val scroll = key(step) { rememberScrollState() }
    Column(Modifier.weight(1f, fill = false).heightIn(max = 274.dp).verticalScroll(scroll)) {
      if (!async && question.title.isNotBlank()) Text(question.title, style = MaterialTheme.typography.titleSmall, color = sec.ink)

      val visible = if (async) listOfNotNull(current) else question.prompts
      visible.forEach { q ->
        Spacer(Modifier.height(10.dp))
        val optional = if (!q.optional) "" else if (isZh) "（选填）" else " (optional)"
        if (async || q.label != question.title || q.optional) {
          Text(q.label + optional, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = sec.ink)
        }
        val curSel = selectedMap[q.id].orEmpty()
        val problem = q.limits.problem(q.limited, curSel.size, otherMap[q.id].orEmpty(), isZh)
        val limit = problem ?: q.limits.hint(q.limited, isZh)
        // With choices it is how many to take, so it stands before them; otherwise it is about the words below.
        if (q.options.isNotEmpty() && limit != null) QuestionLimitLine(limit, problem != null, sec)
        q.options.forEach { opt ->
          val checked = opt.id in curSel
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .toggleable(value = checked, enabled = editable, role = if (q.multiple) Role.Checkbox else Role.RadioButton) {
                selectedMap[q.id] = if (q.multiple) {
                  if (checked) curSel - opt.id else curSel + opt.id
                } else if (checked) emptyList() else listOf(opt.id)
                if (!checked && !q.mayCombine) {
                  otherMap.remove(q.id)
                  if (hasNext) step++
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
        if (q.input != "options") {
          val text = otherMap[q.id].orEmpty()
          val hint = when {
            q.numeric -> buildList {
              add(if (q.input == "integer") { if (isZh) "整数" else "Integer" } else if (isZh) "数字" else "Number")
              q.minimum?.let { add("≥ " + it.toString().removeSuffix(".0")) }
              q.maximum?.let { add("≤ " + it.toString().removeSuffix(".0")) }
            }.joinToString(" · ")
            q.input == "note" && curSel.isNotEmpty() -> if (isZh) "补充说明（可选）" else "Note (optional)"
            q.options.isEmpty() -> if (isZh) "你的回答" else "Your answer"
            else -> if (isZh) "其他答案" else "Other answer"
          }
          OutlinedTextField(
            value = text,
            enabled = editable,
            onValueChange = {
              otherMap[q.id] = it
              if (it.isNotBlank() && !q.mayCombine) selectedMap.remove(q.id)
            },
            label = { Text(hint) },
            isError = !q.validText(text) || q.options.isEmpty() && problem != null,
            singleLine = q.numeric,
            maxLines = if (q.numeric) 1 else 4,
            modifier = Modifier.fillMaxWidth(),
          )
          if (!q.validText(text)) Text(
            if (text.trim().length > 2000) { if (isZh) "回答不能超过 2000 个字符" else "Limit your answer to 2,000 characters." }
            else if (isZh) "请填写符合范围的数值" else "Enter a number within the range.",
            color = sec.red, style = MaterialTheme.typography.bodySmall,
          )
          else if (q.options.isEmpty() && limit != null) QuestionLimitLine(limit, problem != null, sec)
        }
      }
    }

    Spacer(Modifier.height(12.dp))
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      if (question.canDecline) TextButton(onClick = { onSubmit(emptyMap(), emptyMap(), true) }, enabled = editable) {
        Text(if (isZh) "整组不回答" else "Decline all", color = sec.ink)
      }
      val canAdvance = current != null && current.answered(selectedMap[current.id].orEmpty(), otherMap[current.id].orEmpty())
      Button(
        enabled = editable && (if (hasNext) canAdvance else question.answers(selectedMap, otherMap) != null),
        onClick = { if (hasNext) step++ else onSubmit(selectedMap.toMap(), otherMap.toMap(), false) },
        colors = ButtonDefaults.buttonColors(containerColor = sec.ink, contentColor = sec.canvas),
        shape = RoundedCornerShape(999.dp),
        modifier = Modifier
          .weight(1f)
          .heightIn(min = 46.dp)
          .testTag("question_submit_btn"),
      ) {
        val skip = current != null && selectedMap[current.id].isNullOrEmpty() && otherMap[current.id].isNullOrBlank()
        Text(when {
          hasNext && skip -> if (isZh) "跳过" else "Skip"
          hasNext -> if (isZh) "下一题" else "Next"
          question.asyncReply == "new-turn" -> if (isZh) "发送回答" else "Send"
          else -> if (isZh) "提交回答" else "Submit Answer"
        })
      }
    }
  }
}

@Composable
private fun QuestionLimitLine(words: String, broken: Boolean, colors: LatchColors) {
  Text(words, style = MaterialTheme.typography.bodySmall, color = if (broken) colors.red else colors.muted,
    modifier = Modifier.padding(top = 2.dp).testTag("question_limit"))
}

// --- In-Conversation Search & User-Prompt Index Sheet (`ConversationFindSheet.swift`) ---

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ConversationFindAndIndexSheet(
  turns: List<ProjectedTurn>,
  query: String,
  isZh: Boolean,
  onQueryChange: (String) -> Unit,
  onJumpToTurn: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  ModalBottomSheet(
    onDismissRequest = onDismiss,
    containerColor = colors.raised,
    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
  ) {
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 10.dp)) {
      Text(if (isZh) "会话内查找与提问目录" else "Find & Turn Index", style = MaterialTheme.typography.titleMedium, color = colors.ink)
      Spacer(Modifier.height(8.dp))
      OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        placeholder = { Text(if (isZh) "筛选消息关键词…" else "Filter messages…") },
        singleLine = true,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(10.dp))
      Text(
        text = if (isZh) "轮次目录 (${turns.size})" else "Turns (${turns.size})",
        style = MaterialTheme.typography.labelMedium,
        color = colors.muted,
      )
      Spacer(Modifier.height(6.dp))
      LazyColumn(modifier = Modifier.heightIn(max = 320.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        itemsIndexed(turns, key = { _, t -> t.id }) { idx, t ->
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(10.dp))
              .background(colors.sunken)
              .clickable { onJumpToTurn(t.id) }
              .padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text("#${idx + 1}", fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = colors.muted)
            Spacer(Modifier.width(10.dp))
            Text(
              text = t.userText.ifBlank {
                listOfNotNull(t.ownTurn?.words(isZh), t.assistantText.lineSequence().firstOrNull()?.ifBlank { null }).joinToString(" · ")
              }.ifBlank { if (isZh) "附件消息" else "Attachments" },
              style = MaterialTheme.typography.bodyMedium,
              color = colors.ink,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f),
            )
          }
        }
      }
      Spacer(Modifier.height(16.dp))
    }
  }
}

// --- Multi-Scope `/changes` Review Sheet (`turn | session | uncommitted | base`) & Turn Undo/Redo ---

@Immutable
private sealed interface DiffDisplaySegment {
  data class VisibleLines(val id: String, val lines: List<DiffLineItem>) : DiffDisplaySegment
  data class FoldedContext(val id: String, val lines: List<DiffLineItem>) : DiffDisplaySegment
}

private fun foldDiffContextSegments(lines: List<DiffLineItem>, expandedGapIds: Set<String>): List<DiffDisplaySegment> {
  if (lines.size <= 32) return listOf(DiffDisplaySegment.VisibleLines("all", lines))
  val keep = BooleanArray(lines.size)
  lines.forEachIndexed { idx, line ->
    if (line.kind != "context") {
      for (k in (idx - 3).coerceAtLeast(0)..(idx + 3).coerceAtMost(lines.lastIndex)) keep[k] = true
    }
  }
  val segments = ArrayList<DiffDisplaySegment>()
  var i = 0
  while (i < lines.size) {
    val start = i
    val near = keep[i]
    while (i < lines.size && keep[i] == near) i++
    val slice = lines.subList(start, i)
    val gapId = "gap_$start"
    if (near || slice.size < 6 || gapId in expandedGapIds) {
      segments.add(DiffDisplaySegment.VisibleLines("vis_$start", slice))
    } else {
      segments.add(DiffDisplaySegment.FoldedContext(gapId, slice))
    }
  }
  return segments
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun GitChangesBottomSheet(
  scope: String,
  turns: List<ChangeTurnRecordItem>,
  selectedTurnId: String?,
  files: List<ChangedFileItem>,
  selectedPath: String?,
  diffLines: List<DiffLineItem>,
  diffText: String?,
  isZh: Boolean,
  onSelectScope: (scope: String, turnId: String?) -> Unit,
  onUndoOrRedoTurn: (turnId: String, undo: Boolean) -> Unit,
  onSelectFile: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  var expandedGaps by remember(selectedPath, scope, selectedTurnId) { mutableStateOf(emptySet<String>()) }
  val scopes = listOf(
    "turn" to (if (isZh) "本轮" else "Turn"),
    "session" to (if (isZh) "本会话" else "Session"),
    "uncommitted" to (if (isZh) "未提交" else "Working Tree"),
    "base" to (if (isZh) "基线分支" else "Base"),
  )

  ModalBottomSheet(
    onDismissRequest = onDismiss,
    containerColor = colors.raised,
    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
  ) {
    BoxWithConstraints(
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(min = 380.dp, max = 620.dp)
        .padding(horizontal = 16.dp, vertical = 10.dp)
        .testTag("git_changes_sheet"),
    ) {
      val wideSplit = maxWidth >= 560.dp
      Column(modifier = Modifier.fillMaxSize()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(
            text = if (isZh) "代码改动审阅 (/changes · ${files.size} 个文件)" else "Changes (${files.size} files)",
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
            modifier = Modifier.weight(1f),
          )
        }
        Spacer(Modifier.height(8.dp))

        // Multi-scope switcher pills
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.sunken)
            .padding(3.dp),
        ) {
          scopes.forEach { (scKey, scLabel) ->
            val sel = scope == scKey
            Box(
              modifier = Modifier
                .weight(1f)
                .clip(RoundedCornerShape(8.dp))
                .background(if (sel) colors.card else Color.Transparent)
                .clickable { onSelectScope(scKey, selectedTurnId) }
                .padding(vertical = 6.dp)
                .testTag("changes_scope_$scKey"),
              contentAlignment = Alignment.Center,
            ) {
              Text(scLabel, style = MaterialTheme.typography.labelMedium, color = if (sel) colors.ink else colors.muted)
            }
          }
        }

        // Turn selector + Undo / Redo Turn action when `turn` scope is active
        if (scope == "turn" && turns.isNotEmpty()) {
          Spacer(Modifier.height(8.dp))
          val activeTurn = turns.firstOrNull { it.id == selectedTurnId } ?: turns.last()
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            Row(
              modifier = Modifier.weight(1f).horizontalScroll(rememberScrollState()),
              horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
              turns.forEachIndexed { idx, tr ->
                val sel = tr.id == activeTurn.id
                Box(
                  modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(if (sel) colors.rowSelectedFill else colors.sunken)
                    .border(1.dp, if (sel) colors.ink else colors.line, RoundedCornerShape(8.dp))
                    .clickable { onSelectScope("turn", tr.id) }
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                ) {
                  Text(
                    text = "#${idx + 1} (+${tr.additions}/-${tr.deletions})",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (tr.undone) colors.faint else colors.ink,
                  )
                }
              }
            }
            OutlinedButton(
              onClick = { onUndoOrRedoTurn(activeTurn.id, !activeTurn.undone) },
              contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
              modifier = Modifier.heightIn(min = 36.dp).testTag("turn_undo_redo_btn"),
            ) {
              Text(
                text = if (activeTurn.undone) (if (isZh) "重做本轮" else "Redo Turn") else (if (isZh) "撤回本轮" else "Undo Turn"),
                style = MaterialTheme.typography.labelMedium,
                color = if (activeTurn.undone) colors.accentInk else colors.amber,
              )
            }
          }
        }

        Spacer(Modifier.height(8.dp))
        HorizontalDivider(color = colors.line)

        if (files.isEmpty()) {
          Box(modifier = Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
            Text(
              text = if (isZh) "该范围内没有检测到文件改动。" else "No file changes in this scope.",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.muted,
            )
          }
        } else if (wideSplit) {
          // Tablet two-column side-by-side file list + diff hunk reader
          Row(modifier = Modifier.fillMaxWidth().weight(1f)) {
            LazyColumn(modifier = Modifier.width(210.dp).fillMaxHeight().padding(top = 6.dp, end = 8.dp)) {
              items(files, key = { "${it.root}:${it.path}" }) { f ->
                val sel = f.path == selectedPath
                LatchListRowPill(
                  selected = sel,
                  onClick = { onSelectFile(f.path) },
                  cornerRadius = 8.dp,
                  modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
                ) {
                  Column(modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp)) {
                    Text("${f.status} ${f.path.substringAfterLast('/')}", style = MaterialTheme.typography.labelMedium, color = colors.ink, maxLines = 1)
                    Text("+${f.additions} / -${f.deletions}", style = MaterialTheme.typography.labelSmall, color = colors.muted)
                  }
                }
              }
            }
            VerticalDivider(color = colors.line)
            DiffHunksLazyPane(
              diffLines = diffLines,
              fallbackText = diffText,
              expandedGaps = expandedGaps,
              isZh = isZh,
              onExpandGap = { expandedGaps = expandedGaps + it },
              modifier = Modifier.weight(1f).fillMaxHeight(),
            )
          }
        } else {
          Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            files.forEach { f ->
              val sel = f.path == selectedPath
              Box(
                modifier = Modifier
                  .clip(RoundedCornerShape(8.dp))
                  .background(if (sel) colors.rowSelectedFill else colors.sunken)
                  .border(1.dp, if (sel) colors.ink else colors.line, RoundedCornerShape(8.dp))
                  .clickable { onSelectFile(f.path) }
                  .padding(horizontal = 10.dp, vertical = 7.dp),
              ) {
                Text(
                  text = "${f.status} ${f.path.substringAfterLast('/')} (+${f.additions}/-${f.deletions})",
                  style = MaterialTheme.typography.labelMedium,
                  color = colors.ink,
                )
              }
            }
          }
          HorizontalDivider(color = colors.line)
          DiffHunksLazyPane(
            diffLines = diffLines,
            fallbackText = diffText,
            expandedGaps = expandedGaps,
            isZh = isZh,
            onExpandGap = { expandedGaps = expandedGaps + it },
            modifier = Modifier.fillMaxWidth().weight(1f),
          )
        }
      }
    }
  }
}

@Composable
private fun DiffHunksLazyPane(
  diffLines: List<DiffLineItem>,
  fallbackText: String?,
  expandedGaps: Set<String>,
  isZh: Boolean,
  onExpandGap: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val effectiveLines = remember(diffLines, fallbackText) {
    if (diffLines.isNotEmpty()) diffLines
    else (fallbackText ?: "").lines().map { raw ->
      when {
        raw.startsWith("@@") -> DiffLineItem("hunk", raw)
        raw.startsWith("+") && !raw.startsWith("+++") -> DiffLineItem("add", raw.removePrefix("+"))
        raw.startsWith("-") && !raw.startsWith("---") -> DiffLineItem("remove", raw.removePrefix("-"))
        else -> DiffLineItem("context", raw.removePrefix(" "))
      }
    }
  }
  val segments = remember(effectiveLines, expandedGaps) {
    foldDiffContextSegments(effectiveLines, expandedGaps)
  }

  LazyColumn(modifier = modifier.padding(top = 4.dp)) {
    segments.forEach { seg ->
      when (seg) {
        is DiffDisplaySegment.FoldedContext -> {
          item(key = seg.id, contentType = "folded_gap") {
            Box(
              modifier = Modifier
                .fillMaxWidth()
                .background(colors.sunken)
                .clickable { onExpandGap(seg.id) }
                .padding(horizontal = 12.dp, vertical = 6.dp),
              contentAlignment = Alignment.Center,
            ) {
              Text(
                text = if (isZh) "↕ 展开 ${seg.lines.size} 行未改动代码" else "↕ Expand ${seg.lines.size} unchanged lines",
                style = MaterialTheme.typography.labelSmall,
                color = colors.accentInk,
              )
            }
          }
        }
        is DiffDisplaySegment.VisibleLines -> {
          itemsIndexed(seg.lines, key = { idx, _ -> "${seg.id}_$idx" }, contentType = { _, _ -> "diff_line" }) { _, line ->
            val bg = when (line.kind) {
              "add" -> colors.diffAddBg
              "remove" -> colors.diffRemoveBg
              "hunk" -> colors.sunken
              else -> Color.Transparent
            }
            val fg = when (line.kind) {
              "add" -> colors.diffAddInk
              "remove" -> colors.diffRemoveInk
              "hunk" -> colors.muted
              else -> colors.ink2
            }
            val prefix = when (line.kind) {
              "add" -> "+"
              "remove" -> "-"
              "hunk" -> ""
              else -> " "
            }
            Row(
              modifier = Modifier
                .fillMaxWidth()
                .background(bg)
                .padding(horizontal = 6.dp, vertical = 1.dp),
            ) {
              if (line.kind != "hunk") {
                Text(
                  text = (line.newLine ?: line.oldLine)?.toString()?.padStart(4, ' ') ?: "    ",
                  fontFamily = FontFamily.Monospace,
                  fontSize = 10.sp,
                  color = colors.faint,
                  modifier = Modifier.width(34.dp),
                )
              }
              Text(
                text = "$prefix${line.text}",
                fontFamily = FontFamily.Monospace,
                fontSize = 11.5.sp,
                lineHeight = 17.sp,
                color = fg,
              )
            }
          }
        }
      }
    }
  }
}

// --- Project Files & Zero-Temp-File Zoomable Image / Syntax Code Previewer ---

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectFilesBottomSheet(
  entries: List<ProjectFileEntry>,
  previewTitle: String?,
  previewContent: String?,
  previewImageBytes: ByteArray?,
  isZh: Boolean,
  onSelectEntry: (ProjectFileEntry) -> Unit,
  onInsertMention: (String) -> Unit,
  onClosePreview: () -> Unit,
  onDismiss: () -> Unit,
) {
  val colors = LocalLatchColors.current
  ModalBottomSheet(
    onDismissRequest = onDismiss,
    containerColor = colors.raised,
    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
  ) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(min = 340.dp, max = 580.dp)
        .padding(horizontal = 16.dp, vertical = 10.dp)
        .testTag("project_files_sheet"),
    ) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        if (previewContent != null || previewImageBytes != null) {
          TextButton(onClick = onClosePreview) {
            Text(if (isZh) "← 目录" else "← Files", color = colors.ink)
          }
        }
        Text(
          text = previewTitle ?: (if (isZh) "项目文件浏览与 @ 引用" else "Project Files"),
          style = MaterialTheme.typography.titleMedium,
          color = colors.ink,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        if (previewTitle != null) {
          TextButton(onClick = { onInsertMention(previewTitle) }) {
            Text(if (isZh) "@引用" else "@Mention", color = colors.accentInk)
          }
        }
      }
      Spacer(Modifier.height(8.dp))
      when {
        previewImageBytes != null -> {
          ZoomableInMemoryImagePreview(bytes = previewImageBytes, modifier = Modifier.fillMaxWidth().weight(1f))
        }
        previewContent != null -> {
          val ext = previewTitle?.substringAfterLast('.', "").orEmpty()
          val highlighted = remember(previewTitle, previewContent, colors.isDark) {
            val spans = SyntaxHighlighter.tokenize(previewContent, ext)
            buildSyntaxAnnotatedString(previewContent, spans, colors)
          }
          Box(
            modifier = Modifier
              .fillMaxWidth()
              .weight(1f)
              .clip(RoundedCornerShape(10.dp))
              .background(colors.sunken)
              .verticalScroll(rememberScrollState())
              .horizontalScroll(rememberScrollState())
              .padding(12.dp),
          ) {
            Text(highlighted, fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 18.sp)
          }
        }
        else -> {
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
      }
      Spacer(Modifier.height(12.dp))
    }
  }
}

/** In-memory `1x–6x` pinch-to-zoom & double-tap `2.5x` image previewer (zero temporary files written to disk!). */
@Composable
private fun ZoomableInMemoryImagePreview(
  bytes: ByteArray,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val bitmap = remember(bytes) {
    runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
  }
  var scale by remember(bytes) { mutableFloatStateOf(1f) }
  var offsetX by remember(bytes) { mutableFloatStateOf(0f) }
  var offsetY by remember(bytes) { mutableFloatStateOf(0f) }

  Box(
    modifier = modifier
      .clip(RoundedCornerShape(12.dp))
      .background(colors.sunken)
      .pointerInput(bytes) {
        detectTapGestures(
          onDoubleTap = {
            if (scale > 1.2f) {
              scale = 1f
              offsetX = 0f
              offsetY = 0f
            } else {
              scale = 2.5f
            }
          },
        )
      }
      .pointerInput(bytes) {
        detectTransformGestures { _, pan, zoom, _ ->
          val nextScale = (scale * zoom).coerceIn(1f, 6f)
          scale = nextScale
          if (nextScale <= 1.02f) {
            offsetX = 0f
            offsetY = 0f
          } else {
            offsetX += pan.x
            offsetY += pan.y
          }
        }
      },
    contentAlignment = Alignment.Center,
  ) {
    if (bitmap != null) {
      Image(
        bitmap = bitmap,
        contentDescription = null,
        modifier = Modifier
          .fillMaxSize()
          .graphicsLayer {
            scaleX = scale
            scaleY = scale
            translationX = offsetX
            translationY = offsetY
          },
      )
    } else {
      Text("无法解码图像数据", color = colors.muted)
    }
  }
}
