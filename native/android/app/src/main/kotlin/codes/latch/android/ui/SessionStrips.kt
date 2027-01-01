package codes.latch.android.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Adjust
import androidx.compose.material.icons.outlined.Alarm
import androidx.compose.material.icons.outlined.CleaningServices
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.OwnTurnCause
import codes.latch.core.SessionGoal
import kotlinx.coroutines.delay

/** The goal the session's Harness goes on working towards: one line, with the Harness's own commands for it. */
@Composable
internal fun GoalStrip(goal: SessionGoal, mayRun: Boolean, canSend: (String) -> Boolean, isZh: Boolean, onCommand: (String) -> Unit) {
  val colors = LocalLatchColors.current
  var expanded by remember(goal.objective) { mutableStateOf(false) }
  val shape = RoundedCornerShape(16.dp)
  val (words, tint) = when (goal.status) {
    SessionGoal.Status.ACTIVE -> (if (isZh) "进行中" else "Active") to colors.ink2
    SessionGoal.Status.PAUSED -> (if (isZh) "已暂停" else "Paused") to colors.ink2
    SessionGoal.Status.BLOCKED -> (if (isZh) "需要你" else "Needs you") to colors.amber
    SessionGoal.Status.LIMITED -> (if (isZh) "已达上限" else "Limit reached") to colors.amber
    SessionGoal.Status.COMPLETE -> (if (isZh) "已完成" else "Done") to colors.green
  }
  val line = goal.line
  Column(
    Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 4.dp)
      .clip(shape)
      .background(colors.raised)
      .border(1.dp, colors.line, shape)
      .testTag("goal_strip"),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
          .weight(1f)
          .clickable(role = Role.Button, onClickLabel = if (isZh) "查看完整目标" else "Show the whole goal") { expanded = !expanded }
          .semantics(mergeDescendants = true) {
            contentDescription = (if (isZh) "目标，" else "Goal, ") + words + (if (isZh) "，" else ", ") + line
            stateDescription = if (expanded) (if (isZh) "已展开" else "Expanded") else (if (isZh) "已收起" else "Collapsed")
          }
          .heightIn(min = 48.dp)
          .padding(start = 12.dp, end = if (goal.actions.isEmpty() || !mayRun) 12.dp else 4.dp),
      ) {
        Icon(Icons.Outlined.Adjust, null, Modifier.size(18.dp), colors.muted)
        Text(line, style = MaterialTheme.typography.bodyMedium, color = colors.ink2, maxLines = 1, overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f).clearAndSetSemantics {})
        Text(words, style = MaterialTheme.typography.labelMedium, color = tint, maxLines = 1,
          modifier = Modifier.background(tint.copy(alpha = 0.09f), RoundedCornerShape(12.dp)).padding(horizontal = 7.dp, vertical = 2.dp)
            .clearAndSetSemantics {})
      }
      if (mayRun) for (action in goal.actions) {
        val (icon, label) = when (action.kind) {
          SessionGoal.Kind.PAUSE -> Icons.Outlined.Pause to (if (isZh) "暂停目标" else "Pause goal")
          SessionGoal.Kind.RESUME -> Icons.Outlined.PlayArrow to (if (isZh) "继续目标" else "Resume goal")
          SessionGoal.Kind.CLEAR -> Icons.Filled.Close to (if (isZh) "清除目标" else "Clear goal")
        }
        val ready = canSend(action.command)
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .size(44.dp)
            .clickable(enabled = ready, role = Role.Button) { onCommand(action.command) }
            .testTag("goal_${action.kind.key}"),
        ) { Icon(icon, label, Modifier.size(18.dp).alpha(if (ready) 1f else 0.45f), colors.ink2) }
      }
    }
    if (expanded) {
      HorizontalDivider(color = colors.line)
      SelectionContainer {
        Column(
          verticalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier.fillMaxWidth().heightIn(max = 180.dp).verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 10.dp).testTag("goal_details"),
        ) {
          Text(goal.objective, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
          goal.reason?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.ink2) }
        }
      }
    }
  }
}

/** The run was asked to stop and takes its time: after five seconds it can be ended at once. */
@Composable
internal fun StopNowStrip(run: String, asked: Long?, busy: Boolean, isZh: Boolean, onEnd: () -> Unit) {
  val colors = LocalLatchColors.current
  // A stop from another device is counted from when this one saw it.
  val since = remember(run) { asked ?: System.currentTimeMillis() }
  var waited by remember(run) { mutableStateOf(false) }
  LaunchedEffect(run) {
    delay(since + 5_000 - System.currentTimeMillis())
    waited = true
  }
  AnimatedVisibility(waited) {
    Row(
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.Center,
      modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp).testTag("stop_now_strip"),
    ) {
      Text(if (isZh) "正在停止 ·" else "Stopping ·", style = MaterialTheme.typography.bodyMedium, color = colors.ink2)
      TextButton(onClick = onEnd, enabled = !busy, contentPadding = PaddingValues(horizontal = 8.dp),
        modifier = Modifier.heightIn(min = 44.dp).testTag("end_run_now")) {
        Text(if (isZh) "立即结束" else "End now", color = if (busy) colors.faint else colors.red)
      }
    }
  }
}

/** What the next message does to the context: marked here and still to take back, or done already on the computer. */
@Composable
internal fun ClearingStrip(harness: String, cleared: Boolean, isZh: Boolean, onKeep: () -> Unit) {
  val colors = LocalLatchColors.current
  Row(
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 2.dp).testTag("clearing_strip"),
  ) {
    Icon(Icons.Outlined.CleaningServices, null, Modifier.size(16.dp), colors.muted)
    Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
      Text(if (isZh) "下一条消息开始新的上下文" else "The next message starts a fresh context",
        style = MaterialTheme.typography.labelLarge, color = colors.ink)
      if (cleared) Text(
        if (isZh) "上下文已经清空，$harness 看不到之前的消息，记录仍留在这里。"
        else "Context cleared. $harness no longer sees the earlier messages; they stay here.",
        style = MaterialTheme.typography.bodySmall, color = colors.muted,
      )
    }
    if (!cleared) TextButton(onClick = onKeep, modifier = Modifier.heightIn(min = 44.dp).testTag("keep_context")) {
      Text(if (isZh) "保留上下文" else "Keep context", color = colors.accentInk)
    }
  }
}

internal fun OwnTurnCause.words(isZh: Boolean): String = when (this) {
  OwnTurnCause.TIMER -> if (isZh) "定时继续" else "Continued on a timer"
  OwnTurnCause.BACKGROUND -> if (isZh) "后台任务结束后继续" else "Continued after background work"
  OwnTurnCause.GOAL -> if (isZh) "继续目标" else "Continued the goal"
  OwnTurnCause.OTHER -> if (isZh) "自行继续" else "Continued by itself"
}

/** Stands where a turn has no words of the person's: the Harness began it. */
@Composable
internal fun OwnTurnDivider(cause: OwnTurnCause, isZh: Boolean) =
  TimelineDivider(cause.words(isZh), if (cause == OwnTurnCause.TIMER) Icons.Outlined.Alarm else null)

@Composable
internal fun ClearedDivider(isZh: Boolean) =
  TimelineDivider(if (isZh) "清空了上下文" else "Context cleared", Icons.Outlined.CleaningServices)

@Composable
private fun TimelineDivider(words: String, icon: ImageVector?) {
  val colors = LocalLatchColors.current
  Row(
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    modifier = Modifier.fillMaxWidth().testTag("timeline_divider"),
  ) {
    HorizontalDivider(Modifier.weight(1f), color = colors.line)
    if (icon != null) Icon(icon, null, Modifier.size(14.dp), colors.muted)
    Text(words, style = MaterialTheme.typography.labelMedium, color = colors.muted, textAlign = TextAlign.Center)
    HorizontalDivider(Modifier.weight(1f), color = colors.line)
  }
}
