package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Block
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.theme.LatchColors
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.AnsiParser
import codes.latch.core.AnsiSegment
import codes.latch.core.OutputPreview
import codes.latch.core.ProjectedToolCall
import codes.latch.core.ToolState
import codes.latch.core.ToolTime
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/** What a closed card still says of its steps: the rest was done, or stopped by somebody. */
private val TOLD_STATES = setOf(ToolState.RUNNING, ToolState.WAITING, ToolState.FAILED, ToolState.INTERRUPTED, ToolState.UNKNOWN)

@Composable
internal fun ToolWorkSegmentCard(
  steps: List<ProjectedToolCall>,
  isZh: Boolean,
  onOpenFile: (String) -> Unit,
  onOpened: () -> Unit,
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
        .clickable {
          expanded = !expanded
          if (expanded) onOpened()
        },
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Text(
        text = if (isZh) "执行了 ${steps.size} 步工具调用" else "${steps.size} tool steps",
        style = MaterialTheme.typography.labelMedium,
        color = colors.ink2,
        modifier = Modifier.weight(1f),
      )
      if (!expanded) {
        steps.groupingBy { it.state }.eachCount().filterKeys { it in TOLD_STATES }.forEach { (state, count) ->
          ToolStateMark(state, if (count == 1) "" else "$count", state.words(isZh))
        }
      }
      Text(
        text = if (expanded) (if (isZh) "收起 ▴" else "Hide ▴") else (if (isZh) "展开 ▾" else "Show ▾"),
        style = MaterialTheme.typography.labelMedium,
        color = colors.muted,
      )
    }
    if (expanded) {
      steps.forEach { step -> key(step.id) { ToolRow(step, isZh, onOpenFile, onOpened) } }
    }
  }
}

@Composable
private fun ToolRow(step: ProjectedToolCall, isZh: Boolean, onOpenFile: (String) -> Unit, onOpened: () -> Unit) {
  val colors = LocalLatchColors.current
  var open by rememberSaveable { mutableStateOf(false) }

  Row(modifier = Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
    val command = remember(step.displayCommand, colors.isDark) {
      buildSyntaxAnnotatedString(step.displayCommand, step.commandSpans, colors)
    }
    Text(
      text = command,
      fontFamily = FontFamily.Monospace,
      fontSize = 12.sp,
      modifier = Modifier.weight(1f),
    )
    step.filePath?.let { fp ->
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
    step.shellWrapper?.let { sh ->
      Text(
        text = sh,
        style = MaterialTheme.typography.labelSmall,
        color = colors.faint,
        modifier = Modifier.padding(start = 6.dp),
      )
    }
  }
  val time = step.time?.let { toolTime(it, isZh) }
  val state = step.state.takeIf { it != ToolState.COMPLETED }
  if (state != null || time != null || open) {
    Row(modifier = Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
      Box(modifier = Modifier.weight(1f)) { ToolStateMark(step.state, listOfNotNull(state?.words(isZh), time).joinToString(" · ")) }
      if (open) {
        Text(
          text = if (isZh) "收起" else "Show less",
          style = MaterialTheme.typography.labelMedium,
          color = colors.accentInk,
          modifier = Modifier.clickable { open = false }.padding(vertical = 4.dp),
        )
      }
    }
  }
  if (step.output.isNotBlank()) {
    ToolOutput(step.output, open, isZh) {
      open = true
      onOpened()
    }
  }
}

/** The glyph of a state and its words; a call that is done has no glyph. */
@Composable
private fun ToolStateMark(state: ToolState, words: String, description: String = "") {
  val colors = LocalLatchColors.current
  val (icon, color) = when (state) {
    ToolState.FAILED -> Icons.Filled.Close to colors.red
    ToolState.INTERRUPTED, ToolState.UNKNOWN -> Icons.Outlined.ErrorOutline to colors.amber
    ToolState.CANCELLED, ToolState.REJECTED, ToolState.BLOCKED -> Icons.Outlined.Block to colors.muted
    ToolState.EXPIRED, ToolState.QUEUED, ToolState.WAITING -> Icons.Outlined.Schedule to colors.muted
    ToolState.RUNNING, ToolState.COMPLETED -> null to colors.muted
  }
  Row(
    modifier = Modifier.semantics(mergeDescendants = true) { if (description.isNotEmpty()) contentDescription = description },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    if (state == ToolState.RUNNING) CircularProgressIndicator(modifier = Modifier.size(10.dp), strokeWidth = 1.5.dp, color = color)
    icon?.let { Icon(it, contentDescription = null, tint = color, modifier = Modifier.size(13.dp)) }
    if (words.isNotEmpty()) Text(words, style = MaterialTheme.typography.labelSmall, color = color)
  }
}

@Composable
private fun toolTime(time: ToolTime, isZh: Boolean): String? {
  var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
  if (time.end == null) {
    LaunchedEffect(Unit) {
      while (true) {
        now = System.currentTimeMillis()
        delay(1_000)
      }
    }
  }
  return time.words(now, isZh)
}

private val OutputStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 11.sp, lineHeight = 16.sp)

/** The beginning and the end of an output, a line to a row; opened, all of it, wrapped and to be selected. */
@Composable
private fun ToolOutput(output: String, open: Boolean, isZh: Boolean, onOpen: () -> Unit) {
  val colors = LocalLatchColors.current
  val whole by produceState<AnnotatedString?>(null, output, open, colors.isDark) {
    value = if (open) withContext(Dispatchers.Default) { buildAnsiAnnotatedString(AnsiParser.parse(output), colors) } else null
  }
  val all = whole
  if (open && all != null) {
    SelectionContainer { Text(all, style = OutputStyle, modifier = Modifier.padding(top = 4.dp)) }
    return
  }
  val (head, hidden, tail) = remember(output) { OutputPreview.of(output) }
  Column(modifier = Modifier.padding(top = 4.dp).fillMaxWidth().clickable(onClick = onOpen)) {
    OutputLines(head)
    if (hidden > 0) {
      Text(
        text = if (isZh) "$hidden 行已收起" else "$hidden lines collapsed",
        style = MaterialTheme.typography.labelSmall,
        color = colors.muted,
      )
      OutputLines(tail)
    }
  }
}

@Composable
private fun OutputLines(lines: String) {
  val colors = LocalLatchColors.current
  val text = remember(lines, colors.isDark) { buildAnsiAnnotatedString(AnsiParser.parse(lines), colors) }
  Text(text, style = OutputStyle, softWrap = false)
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
