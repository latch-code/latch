package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.Alarm
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.People
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.BackgroundWork
import kotlinx.coroutines.delay

private val BackgroundWork.Kind.icon
  get() = when (this) {
    BackgroundWork.Kind.COMMAND -> Icons.Outlined.Terminal
    BackgroundWork.Kind.AGENT -> Icons.Outlined.People
    BackgroundWork.Kind.TASK -> Icons.Outlined.Layers
    BackgroundWork.Kind.TIMER -> Icons.Outlined.Alarm
  }

/** What goes on in the background of the session, as one line above the goal. Only the Harness's own list takes one away. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BackgroundStrip(work: List<BackgroundWork>, stops: Set<String>, isZh: Boolean, onStop: ((String) -> Unit)?) {
  val colors = LocalLatchColors.current
  var open by remember { mutableStateOf(false) }
  val only = work.singleOrNull()
  val shape = RoundedCornerShape(16.dp)
  Row(
    verticalAlignment = Alignment.CenterVertically,
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 4.dp)
      .clip(shape)
      .background(colors.raised)
      .border(1.dp, colors.line, shape)
      .testTag("background_strip"),
  ) {
    Row(
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      modifier = Modifier
        .weight(1f)
        .clickable(role = Role.Button, onClickLabel = if (isZh) "查看后台" else "Show the background") { open = true }
        .heightIn(min = 48.dp)
        .padding(horizontal = 12.dp),
    ) {
      Icon((only?.kind ?: BackgroundWork.Kind.TASK).icon, null, Modifier.size(18.dp), colors.muted)
      Text(only?.label ?: BackgroundWork.words(work.size, isZh), style = MaterialTheme.typography.bodyMedium, color = colors.ink2,
        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
      if (only != null) WorkClock(only) else Icon(Icons.Filled.KeyboardArrowDown, null, Modifier.size(20.dp), colors.muted)
    }
    if (only != null) StopWork(only, stops, isZh, onStop)
  }
  if (open) ModalBottomSheet(
    onDismissRequest = { open = false },
    containerColor = colors.raised,
    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
  ) {
    Text(if (isZh) "后台" else "Background", style = MaterialTheme.typography.titleMedium, color = colors.ink,
      modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
    LazyColumn(Modifier.testTag("background_list"), contentPadding = PaddingValues(bottom = 20.dp)) {
      items(work, key = { it.id }) { item ->
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(10.dp),
          modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = 20.dp, end = 12.dp),
        ) {
          Icon(item.kind.icon, null, Modifier.size(18.dp), colors.muted)
          Text(item.label, style = MaterialTheme.typography.bodyMedium, color = colors.ink, modifier = Modifier.weight(1f).padding(vertical = 8.dp))
          WorkClock(item)
          StopWork(item, stops, isZh, onStop)
        }
        HorizontalDivider(Modifier.padding(horizontal = 20.dp), color = colors.line)
      }
    }
  }
}

@Composable
private fun WorkClock(item: BackgroundWork) {
  var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
  val words = item.clock(now) ?: return
  LaunchedEffect(Unit) {
    while (true) {
      delay(1000 - System.currentTimeMillis() % 1000)
      now = System.currentTimeMillis()
    }
  }
  Text(words, style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"), color = LocalLatchColors.current.muted, maxLines = 1)
}

@Composable
private fun StopWork(item: BackgroundWork, stops: Set<String>, isZh: Boolean, onStop: ((String) -> Unit)?) {
  if (onStop == null || !item.stoppable) return
  val colors = LocalLatchColors.current
  val stopping = item.stopping || item.id in stops
  val label = if (!stopping) (if (isZh) "停止 ${item.label}" else "Stop ${item.label}") else if (isZh) "正在停止…" else "Stopping…"
  Box(
    contentAlignment = Alignment.Center,
    modifier = Modifier
      .size(48.dp)
      .clickable(enabled = !stopping, role = Role.Button) { onStop(item.id) }
      .semantics { contentDescription = label }
      .testTag("background_stop_${item.id}"),
  ) {
    if (stopping) CircularProgressIndicator(Modifier.size(16.dp), colors.muted, strokeWidth = 2.dp)
    else Icon(Icons.Filled.Stop, null, Modifier.size(18.dp), colors.ink2)
  }
}
