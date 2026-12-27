package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.model.SessionSummaryItem
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.SecurityText
import codes.latch.core.SessionEvidence

@Composable
internal fun AgentSources(
  evidence: List<SessionEvidence>,
  sessions: Map<String, SessionSummaryItem>,
  zh: Boolean,
  open: (SessionEvidence) -> Unit,
) {
  val colors = LocalLatchColors.current
  Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
    Text(if (zh) "本次会话依据" else "Sources for this reply", color = colors.ink, style = MaterialTheme.typography.labelLarge)
    var missing = false
    for (source in evidence) {
      val task = sessions[source.sessionId]
      if (task == null || task.evidenceProject != source.projectId) {
        missing = true
        continue
      }
      val changed = source.changed(task.updatedAt, task.runId)
      val label = when (source.part) {
        "changes" -> if (zh) "已查阅改动" else "Changes inspected"
        "recent_turns" -> if (zh) "已查阅最近对话" else "Recent turns inspected"
        "summary" -> if (zh) "已查阅摘要" else "Summary inspected"
        else -> if (zh) "仅列表" else "Listed only"
      }
      Row(
        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(colors.sunken)
          .clickable(role = Role.Button, onClickLabel = if (zh) "打开原会话" else "Open session") { open(source) }
          .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Text(SecurityText.escapeSecurityText(task.title), style = MaterialTheme.typography.bodyMedium,
            color = colors.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
          Text(SecurityText.escapeSecurityText(task.projectName) + " · " + label +
            if (changed) (if (zh) " · 已有更新" else " · Updated") else "",
            style = MaterialTheme.typography.bodySmall, color = if (changed) colors.amber else colors.muted)
        }
        Text("›", color = colors.muted)
      }
    }
    if (missing) Text(if (zh) "部分来源已不可用" else "Some sources are no longer available",
      style = MaterialTheme.typography.bodySmall, color = colors.muted)
  }
}
