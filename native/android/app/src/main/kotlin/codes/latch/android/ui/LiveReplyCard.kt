package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import codes.latch.android.model.LiveStreamSnapshot
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.theme.LocalReducedMotion
import codes.latch.core.LiveReply
import codes.latch.core.LiveText
import codes.latch.core.RichBlock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * Leaf-only streaming observer: collects `liveStreamFlow` INSIDE this leaf composable so `ConversationScreen`,
 * `LazyColumn`, `SettledTurnRow`s, and `PromptComposer` do **0** recompositions across 80+ streaming chunks!
 */
@Composable
internal fun LiveStreamingTailObserver(
  liveStreamFlow: StateFlow<LiveStreamSnapshot>,
  isUserScrolling: Boolean,
  isFollowingBottom: Boolean,
  isZh: Boolean,
  onKeepPinnedToBottom: () -> Unit,
  onLiveComposed: ((parseMs: Double) -> Unit)?,
  onOpened: () -> Unit,
  openedCode: MutableMap<String, String>,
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
    onOpened = onOpened,
    openedCode = openedCode,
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
  onOpened: () -> Unit,
  openedCode: MutableMap<String, String>,
) {
  val colors = LocalLatchColors.current
  val reducedMotion = LocalReducedMotion.current
  val target = LiveText(liveText, atOnce = reducedMotion || isUserScrolling)
  val texts = remember(liveMessageId) { MutableStateFlow(target) }
  var blocks by remember(liveMessageId) { mutableStateOf(emptyList<RichBlock>()) }
  var readMs by remember { mutableDoubleStateOf(0.0) }
  val pin by rememberUpdatedState(if (isFollowingBottom) onKeepPinnedToBottom else null)
  LaunchedEffect(texts) {
    LiveReply(liveMessageId ?: "live").follow(texts) { read, ms ->
      blocks = read
      readMs = ms
      pin?.invoke()
    }
  }
  SideEffect {
    texts.value = target
    onLiveComposed?.invoke(readMs)
  }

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
      RichMarkdownBlocksView(blocks, isZh = isZh, onOpened = onOpened, openedCode = openedCode)
    } else if (isRunning && liveText.isEmpty()) {
      Text(
        text = if (isZh) "Agent 正在执行…" else "Agent is working…",
        style = MaterialTheme.typography.bodyMedium,
        color = colors.muted,
      )
    }
  }
}
