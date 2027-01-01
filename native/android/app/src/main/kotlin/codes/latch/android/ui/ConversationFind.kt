package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.ProjectedTurn
import codes.latch.core.TurnFinder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** The turns that hold [query], searched off the main thread. Only the newest search is taken. */
@Composable
internal fun rememberFoundTurns(sessionId: String, turns: List<ProjectedTurn>, query: String, isZh: Boolean): List<ProjectedTurn> {
  val word = query.trim().lowercase()
  val finder = remember(isZh) { TurnFinder { it.ownTurn?.words(isZh) } }
  var found by remember(sessionId) { mutableStateOf(turns) }
  LaunchedEffect(sessionId, finder, turns, word) {
    found = if (word.isEmpty()) turns else withContext(Dispatchers.Default) { finder.find(turns, word) }
  }
  return if (word.isEmpty()) turns else found
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ConversationFindAndIndexSheet(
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
